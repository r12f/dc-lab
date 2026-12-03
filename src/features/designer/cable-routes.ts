import type { Library } from '../../domain/library/library';
import type { CableEndpoint, CableRoute, CableRun, Placement, RackDesign } from '../../domain/design/types';
import type { PortFace } from '../../domain/device/types';
import { cableGroupsOnFace, findGroup, parsePortRef } from '../../domain/device/ports';
import { onFace } from '../../domain/rack/side-elements';
import type { RackTemplate } from '../../domain/rack/types';
import type { RackGeometry, Rect } from '../../drawing/rack-geometry';
import { placementRect } from './placed-device';
import { deviceFaceSeenFrom } from '../../domain/design/cable-assign';
import {
  findPlacementInstance,
  isFullDepth,
  isUnmountedPlacementInstance,
  resolveBasePlacement,
} from '../../domain/design/placement';
import { placedDevice, sizedDevice } from '../../domain/design/sizing';

/** Lane pitch in the cable channel: at most LANE_MAX, at least LANE_MIN (the channel widens to keep it). */
export const LANE_MAX = 6;
export const LANE_MIN = 2.5;

/**
 * A link on the elevation: every cable run joining the same physical device instances on the same side channel, drawn
 * as one line. A plain cable joins one device pair (including stacked copies of a repeatable placement); a same-device
 * loopback / hairpin forms a U-loop on that device; a breakout (e.g. a shuffle to 4 switches) joins all the devices it
 * touches. Runs on the left and on the right channel are separate links (they are separate bundles).
 */
export interface CableLink {
  /** Sorted physical placement instance ids joined, `|`-separated, then the route and the faces. */
  key: string;
  placementIds: string[];
  route: CableRoute;
  /** Rack faces its ends are on; drawn on those faces only (empty = unknown, drawn on both). */
  faces: PortFace[];
  runs: CableRun[];
}

/**
 * Rack face a cable end is on: its port group's face, flipped for a rear-mounted device; a device in a rear-only
 * side element open to one face only (PDU bay: rear) is on that face. Undefined when unknown (no port picked) or for other side elements
 * (reachable from both faces).
 */
export function endpointFace(lib: Library, design: RackDesign, ep: CableEndpoint): PortFace | undefined {
  const p = findPlacementInstance(lib, design, ep.placementId) ?? resolveBasePlacement(design, ep.placementId);
  if (!p) return undefined;
  if (p.mount.kind === 'side') {
    const id = p.mount.elementId;
    const el = lib.racks.get(design.templateId)?.sideElements.find((e) => e.id === id);
    return !el || el.faces === 'both' ? undefined : onFace(el, 'front') ? 'front' : 'rear';
  }
  const d = lib.devices.get(p.deviceId);
  const ref = parsePortRef(ep.portRef);
  const g = d && ref && findGroup(d, ref.groupId);
  if (!g) return undefined;
  return p.mount.face === 'rear' ? (g.face === 'front' ? 'rear' : 'front') : g.face;
}

/** Groups the design's cable runs into links: one per set of physical device instances joined, side channel and faces. */
export function cableLinks(lib: Library, design: RackDesign): CableLink[] {
  const byKey = new Map<string, CableLink>();
  for (const run of design.cables) {
    const ids = [...new Set([...run.from, ...run.to].map((e) => e.placementId).filter(Boolean))].sort();
    if (ids.length === 0) continue;
    const faces = [...new Set([...run.from, ...run.to].map((e) => endpointFace(lib, design, e)).filter((f): f is PortFace => !!f))].sort();
    const key = `${ids.join('|')}#${run.route}#${faces.join('+')}`;
    let link = byKey.get(key);
    if (!link) { link = { key, placementIds: ids, route: run.route, faces, runs: [] }; byKey.set(key, link); }
    link.runs.push(run);
  }
  return [...byKey.values()];
}

/** True when the link is drawn on rack face `face`: one of its ends is on it (or its faces are unknown). */
export const linkOnFace = (link: CableLink, face: PortFace) => link.faces.length === 0 || link.faces.includes(face);

/** Channel width that keeps every lane at least LANE_MIN apart: the busiest side channel of either face decides. */
export function cableGutter(lib: Library, design: RackDesign, base: number): number {
  const links = cableLinks(lib, design);
  const n = Math.max(0, ...(['front', 'rear'] as const).flatMap((f) =>
    (['left', 'right'] as const).map((s) => links.filter((l) => l.route === s && linkOnFace(l, f)).length)));
  return Math.max(base, 10 + n * LANE_MIN);
}

export interface RoutedLink {
  link: CableLink;
  /** Spine in the lane first, then one stub per device end. */
  paths: [number, number][][];
}

function exitX(p: Placement, r: Rect, geo: RackGeometry, route: CableRoute): number {
  if (p.mount.kind === 'side') {
    // Side devices exit toward the rack body.
    const leftOfBody = r.x + r.w / 2 < geo.originX;
    return leftOfBody ? r.x + r.w : r.x;
  }
  return route === 'left' ? r.x : r.x + r.w;
}

/**
 * Primary y where a cable leaves a device toward the channel: near its top edge
 * (unit numbers sit at `y + unitPx - 5`, so the stub across the rail stays above them).
 */
function primaryExitY(r: Rect): number {
  return r.y + Math.min(4, r.h / 2);
}

/**
 * Return y for a loopback / hairpin returning to the same unit footprint: sits in the clear lower band of the top unit
 * cell (below the rail unit number baseline at `y + unitPx - 5`), keeping `span < unitPx` so same-device loops always
 * take the innermost lane without crossing peer links.
 */
function returnExitY(r: Rect, geo: RackGeometry): number {
  const y1 = primaryExitY(r);
  const maxOffset = Math.min(geo.unitPx - 2.5, r.h - Math.min(2.5, r.h / 4));
  return r.y + Math.max(y1 - r.y + 2, maxOffset);
}

function instanceBox(
  lib: Library,
  design: RackDesign,
  rack: RackTemplate,
  geo: RackGeometry,
  id: string,
  face?: PortFace,
): { inst: Placement; rect: Rect } | undefined {
  if (isUnmountedPlacementInstance(lib, design, id)) return undefined;
  const inst = findPlacementInstance(lib, design, id);
  const raw = inst && lib.devices.get(inst.deviceId);
  if (!inst || !raw) return undefined;
  if (face) {
    if (inst.mount.kind === 'side') {
      const el = rack.sideElements.find((e) => e.id === (inst.mount as { elementId: string }).elementId);
      if (!el || !onFace(el, face)) return undefined;
    } else if (inst.mount.face !== face) {
      const d = placedDevice(lib, design, inst);
      if (!d || !(isFullDepth(d, rack) || cableGroupsOnFace(d, deviceFaceSeenFrom(inst, face)).length > 0)) {
        return undefined;
      }
    }
  }
  const rect = placementRect(inst, sizedDevice(raw, rack, inst.repeat), rack, geo);
  return rect.w === 0 ? undefined : { inst, rect };
}

/**
 * Polylines for every link drawn on `face` (all when omitted): any end on that face puts the link there. A device
 * not drawn on the face (e.g. a PDU in a rear-only bay seen from the front) gets no stub. One stub per device end into
 * the link's lane in the cable channel outside the rails (unit numbers stay visible), and a spine joining them.
 * Per side, lanes are assigned by vertical span (longest link outermost) so nested links never cross.
 */
export function routeCables(lib: Library, design: RackDesign, rack: RackTemplate, geo: RackGeometry, face?: PortFace): RoutedLink[] {
  const placed = cableLinks(lib, design).filter((l) => !face || linkOnFace(l, face)).map((link) => {
    let ends: [number, number][];
    if (link.placementIds.length === 1) {
      if (!link.runs.some((run) => run.from.length + run.to.length >= 2)) return undefined;
      const box = instanceBox(lib, design, rack, geo, link.placementIds[0]!, face);
      if (!box) return undefined;
      const x = exitX(box.inst, box.rect, geo, link.route);
      ends = [
        [x, primaryExitY(box.rect)],
        [x, returnExitY(box.rect, geo)],
      ];
    } else {
      const boxes = link.placementIds
        .map((id) => instanceBox(lib, design, rack, geo, id, face))
        .filter((b): b is NonNullable<typeof b> => !!b);
      // A device not drawn on this face (e.g. a PDU in a rear-only bay) leaves no end; a multi-device link needs two.
      if (boxes.length < 2) return undefined;
      ends = boxes.map((b) => [exitX(b.inst, b.rect, geo, link.route), primaryExitY(b.rect)]);
      if (ends.length === 2 && ends[0]![0] === ends[1]![0] && ends[0]![1] === ends[1]![1]) {
        ends = [ends[0]!, [ends[1]![0], returnExitY(boxes[1]!.rect, geo)]];
      }
    }
    const ys = ends.map((p) => p[1]);
    return { link, ends, span: Math.max(...ys) - Math.min(...ys) };
  }).filter((x): x is NonNullable<typeof x> => !!x);

  const out: RoutedLink[] = [];
  for (const side of ['left', 'right'] as const) {
    const links = placed.filter((x) => x.link.route === side).sort((a, b) => a.span - b.span); // shortest = innermost
    const room = Math.max(6, geo.gutter - 6);
    const step = Math.min(LANE_MAX, room / Math.max(1, links.length));
    // Outer edge of the frame (outside the rails and their unit numbers).
    const frameEdge = side === 'left' ? geo.originX : geo.originX + geo.railW * 2 + geo.bodyW;
    links.forEach(({ link, ends }, i) => {
      const off = 4 + i * step;
      const lane = side === 'left' ? frameEdge - off : frameEdge + off;
      const ys = ends.map((p) => p[1]);
      const spine: [number, number][] = [[lane, Math.min(...ys)], [lane, Math.max(...ys)]];
      out.push({ link, paths: [spine, ...ends.map((p): [number, number][] => [p, [lane, p[1]]])] });
    });
  }
  return out;
}
