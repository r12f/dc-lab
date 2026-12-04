import type { Library } from '../../domain/library/library';
import type { CableEndpoint, CableRoute, CableRun, Placement, RackDesign } from '../../domain/design/types';
import type { PortFace } from '../../domain/device/types';
import { cableGroupsOnFace, findGroup, formatPortRef, parsePortRef, powerInletGroup } from '../../domain/device/ports';
import { onFace } from '../../domain/rack/side-elements';
import type { RackTemplate } from '../../domain/rack/types';
import { rackGeometry, type RackGeometry, type Rect, type SideElementBox } from '../../drawing/rack-geometry';
import { placementRect } from './placed-device';
import { deviceFaceSeenFrom, endFits } from '../../domain/design/cable-assign';
import { cableRunEndOrientation, compatibleCableAssemblies, type ResolvedCableAssembly } from '../../domain/design/cabling';
import { deviceShown, isUnfiltered, runShown, type ViewFilter } from '../../domain/design/device-filter';
import { resolvePlacedPort } from '../../domain/design/optics';
import {
  findPlacementInstance,
  isFullDepth,
  isUnmountedPlacementInstance,
  resolveBasePlacement,
} from '../../domain/design/placement';
import { placedDevice, sizedDevice } from '../../domain/design/sizing';
import { portLegs } from '../../domain/ports/legs';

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

function rackFaceOfGroup(placement: Placement, groupFace: PortFace): PortFace {
  return placement.mount.kind === 'rack' && placement.mount.face === 'rear'
    ? groupFace === 'front'
      ? 'rear'
      : 'front'
    : groupFace;
}

/**
 * Rack face a cable end is on: its port group's face (or sole cable-port face when `portRef` is unbound), flipped for a
 * rear-mounted device; a device in a single-face side element (PDU bay: rear; patch-panel holder: front) is on that
 * face, while a `both`-face side element (sidepod) uses the port group's face. Undefined when unknown (unbound on a
 * dual-face device without run context, or missing placement / side element / port group).
 */
export function endpointFace(lib: Library, design: RackDesign, ep: CableEndpoint): PortFace | undefined {
  const p = findPlacementInstance(lib, design, ep.placementId) ?? resolveBasePlacement(design, ep.placementId);
  if (!p) return undefined;
  if (p.mount.kind === 'side') {
    const id = p.mount.elementId;
    const el = lib.racks.get(design.templateId)?.sideElements.find((e) => e.id === id);
    if (!el) return undefined;
    if (el.faces !== 'both') return onFace(el, 'front') ? 'front' : 'rear';
  }
  const d = placedDevice(lib, design, p);
  if (!d) return undefined;
  if (!ep.portRef) {
    const nonLaserFaces = new Set(
      [...d.ports.filter((g) => g.role !== 'laser'), ...(powerInletGroup(d) ? [powerInletGroup(d)!] : [])].map((g) =>
        rackFaceOfGroup(p, g.face),
      ),
    );
    return nonLaserFaces.size === 1 ? [...nonLaserFaces][0] : undefined;
  }
  const ref = parsePortRef(ep.portRef);
  const g = ref ? findGroup(d, ref.groupId) : undefined;
  if (!g) return undefined;
  return rackFaceOfGroup(p, g.face);
}

function unresolvedEndpointFaces(
  lib: Library,
  design: RackDesign,
  run: CableRun,
  ep: CableEndpoint,
  cableSide: 'a' | 'b',
): PortFace[] {
  const p = findPlacementInstance(lib, design, ep.placementId) ?? resolveBasePlacement(design, ep.placementId);
  if (!p) return [];
  if (p.mount.kind === 'side') {
    const id = p.mount.elementId;
    const el = lib.racks.get(design.templateId)?.sideElements.find((e) => e.id === id);
    if (!el) return [];
    if (el.faces !== 'both') return [onFace(el, 'front') ? 'front' : 'rear'];
  }
  const d = placedDevice(lib, design, p);
  if (!d) return [];
  if (ep.portRef) {
    const ref = parsePortRef(ep.portRef);
    const g = ref ? findGroup(d, ref.groupId) : undefined;
    if (g) return [rackFaceOfGroup(p, g.face)];
  }
  const allGroups = [
    ...d.ports.filter((g) => g.role !== 'laser'),
    ...(powerInletGroup(d) ? [powerInletGroup(d)!] : []),
  ];
  const media = lib.cableMedia.get(run.mediaId);
  if (!ep.portRef && media) {
    const matchingFacesForSide = (side: 'a' | 'b'): PortFace[] => {
      const faces = new Set<PortFace>();
      for (const g of allGroups) {
        if (faces.size === 2) break;
        for (let i = 1; i <= g.count; i++) {
          const portRef = formatPortRef({ groupId: g.id, index: i });
          const legs = portLegs(g, resolvePlacedPort(lib, d, p, portRef));
          if (legs.some((leg) => endFits(media, side, leg))) {
            faces.add(rackFaceOfGroup(p, g.face));
            break;
          }
        }
      }
      return [...faces];
    };
    const primary = matchingFacesForSide(cableSide);
    if (primary.length > 0) return primary;
    const alt = matchingFacesForSide(cableSide === 'a' ? 'b' : 'a');
    if (alt.length > 0) return alt;

    const roleGroups = allGroups.filter((g) =>
      media.type === 'power'
        ? g.role === 'inlet' || g.role === 'outlet'
        : g.role !== 'inlet' && g.role !== 'outlet',
    );
    if (roleGroups.length > 0) {
      return [...new Set(roleGroups.map((g) => rackFaceOfGroup(p, g.face)))];
    }
  }
  if (allGroups.length > 0) {
    return [...new Set(allGroups.map((g) => rackFaceOfGroup(p, g.face)))];
  }
  return p.mount.kind === 'rack' ? [p.mount.face] : ['front', 'rear'];
}

/** Groups the design's cable runs into links: one per set of physical device instances joined, side channel and faces. */
export function cableLinks(lib: Library, design: RackDesign, filter?: ViewFilter): CableLink[] {
  const filtered = Boolean(filter && !isUnfiltered(filter));
  const shownRuns = filtered ? design.cables.filter((c) => runShown(lib, c, filter!)) : design.cables;
  if (shownRuns.length === 0) return [];

  let assembliesByRunId: Map<string, ResolvedCableAssembly[]> | undefined;
  if (shownRuns.some((r) => r.from.some((e) => !e.portRef) || r.to.some((e) => !e.portRef))) {
    assembliesByRunId = new Map();
    for (const asm of compatibleCableAssemblies(lib, design)) {
      let list = assembliesByRunId.get(asm.runId);
      if (!list) {
        list = [];
        assembliesByRunId.set(asm.runId, list);
      }
      list.push(asm);
    }
  }

  const byKey = new Map<string, CableLink>();
  for (const run of shownRuns) {
    const rawAsms = assembliesByRunId?.get(run.id);
    const asms =
      rawAsms && filtered
        ? rawAsms.filter((asm) => [...asm.from, ...asm.to].every((e) => deviceShown(e.placementId, filter!)))
        : rawAsms;
    if (rawAsms && rawAsms.length > 0 && (!asms || asms.length === 0)) continue;

    let ids: string[];
    let faces: PortFace[];
    if (asms && asms.length > 0) {
      const resolvedEps = asms.flatMap((asm) => [...asm.from, ...asm.to]);
      ids = [...new Set(resolvedEps.map((e) => e.placementId).filter(Boolean))].sort();
      faces = [
        ...new Set(
          resolvedEps
            .map((e) => endpointFace(lib, design, e))
            .filter((f): f is PortFace => !!f),
        ),
      ].sort();
    } else {
      const rawEps = [...run.from, ...run.to];
      ids = [...new Set(rawEps.map((e) => e.placementId).filter(Boolean))].sort();
      const hasUnboundOrUnknownPort = rawEps.some((e) => {
        if (!e.portRef) return true;
        const p = findPlacementInstance(lib, design, e.placementId) ?? resolveBasePlacement(design, e.placementId);
        return !!p && !endpointFace(lib, design, e);
      });
      if (hasUnboundOrUnknownPort) {
        const orient = cableRunEndOrientation(lib, design, run);
        faces = [
          ...new Set([
            ...run.from.flatMap((e) => unresolvedEndpointFaces(lib, design, run, e, orient.fromSide)),
            ...run.to.flatMap((e) => unresolvedEndpointFaces(lib, design, run, e, orient.toSide)),
          ]),
        ].sort();
      } else {
        faces = [
          ...new Set(
            rawEps
              .map((e) => endpointFace(lib, design, e))
              .filter((f): f is PortFace => !!f),
          ),
        ].sort();
      }
    }
    if (ids.length === 0) continue;
    const key = `${ids.join('|')}#${run.route}#${faces.join('+')}`;
    let link = byKey.get(key);
    if (!link) {
      link = { key, placementIds: ids, route: run.route, faces, runs: [] };
      byKey.set(key, link);
    }
    link.runs.push(run);
  }
  return [...byKey.values()];
}

/** True when the link is drawn on rack face `face`: one of its ends is on it (or its faces are unknown). */
export const linkOnFace = (link: CableLink, face: PortFace) => link.faces.length === 0 || link.faces.includes(face);

/** Channel width that keeps every lane at least LANE_MIN apart: the busiest side channel of either face decides. */
export function cableGutter(lib: Library, design: RackDesign, base: number, filter?: ViewFilter): number {
  const links = cableLinks(lib, design, filter);
  const n = Math.max(0, ...(['front', 'rear'] as const).flatMap((f) =>
    (['left', 'right'] as const).map((s) => links.filter((l) => l.route === s && linkOnFace(l, f)).length)));
  return Math.max(base, 10 + n * LANE_MIN);
}

export interface RoutedLink {
  link: CableLink;
  /** Spine in the lane first, then one stub per device end. */
  paths: [number, number][][];
}

export interface ElevationBypassPadding {
  readonly topBand: number;
  readonly bottomBand: number;
  readonly riserGapsByFace: Record<PortFace, ReadonlyMap<string, number>>;
}

type BypassDir = 'top' | 'bottom';

interface EndpointSideDetour {
  readonly box: SideElementBox;
  readonly gapLeft: number;
  readonly gapRight: number;
  readonly dir: BypassDir;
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

function sideDetourFor(
  p: Placement,
  exitY: number,
  geo: RackGeometry,
  route: CableRoute,
): EndpointSideDetour | undefined {
  if (p.mount.kind !== 'side') return undefined;
  const elementId = p.mount.elementId;
  const sBox = geo.sideBoxes.find((b) => b.element.id === elementId);
  if (!sBox) return undefined;
  const frameRight = geo.originX + geo.railW * 2 + geo.bodyW;
  const leftGutterOuter = geo.originX - geo.gutter;
  const rightGutterOuter = frameRight + geo.gutter;

  let gapLeft: number;
  let gapRight: number;
  let hasInnerBox: boolean;
  if (sBox.element.side === 'left') {
    gapLeft = sBox.x + sBox.w;
    const inner = geo.sideBoxes.filter((b) => b.element.side === 'left' && b.x >= gapLeft - 1e-6 && b !== sBox);
    hasInnerBox = inner.length > 0;
    gapRight = hasInnerBox ? Math.min(...inner.map((b) => b.x)) : leftGutterOuter;
  } else {
    gapRight = sBox.x;
    const inner = geo.sideBoxes.filter((b) => b.element.side === 'right' && b.x + b.w <= gapRight + 1e-6 && b !== sBox);
    hasInnerBox = inner.length > 0;
    gapLeft = hasInnerBox ? Math.max(...inner.map((b) => b.x + b.w)) : rightGutterOuter;
  }

  if (sBox.element.side === route && !hasInnerBox) return undefined;
  const dir: BypassDir = exitY - geo.originY <= geo.originY + geo.bodyH - exitY ? 'top' : 'bottom';
  return { box: sBox, gapLeft, gapRight, dir };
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

interface PlacedEndpoint {
  readonly inst: Placement;
  readonly exit: [number, number];
  readonly detour?: EndpointSideDetour;
}

interface PreparedLink {
  readonly link: CableLink;
  readonly endpoints: readonly PlacedEndpoint[];
  /** When all endpoints are detoured inside the same side element, route locally in its riser gap. */
  readonly localElementId?: string;
}

function prepareLinksOnFace(
  lib: Library,
  design: RackDesign,
  rack: RackTemplate,
  geo: RackGeometry,
  face?: PortFace,
  filter?: ViewFilter,
): PreparedLink[] {
  return cableLinks(lib, design, filter)
    .filter((l) => !face || linkOnFace(l, face))
    .map((link): PreparedLink | undefined => {
      let endpoints: PlacedEndpoint[];
      if (link.placementIds.length === 1) {
        if (!link.runs.some((run) => run.from.length + run.to.length >= 2)) return undefined;
        const box = instanceBox(lib, design, rack, geo, link.placementIds[0]!, face);
        if (!box) return undefined;
        const x = exitX(box.inst, box.rect, geo, link.route);
        const y1 = primaryExitY(box.rect);
        const y2 = returnExitY(box.rect, geo);
        const detour = sideDetourFor(box.inst, y1, geo, link.route);
        endpoints = [
          { inst: box.inst, exit: [x, y1], detour },
          { inst: box.inst, exit: [x, y2], detour },
        ];
      } else {
        const boxes = link.placementIds
          .map((id) => instanceBox(lib, design, rack, geo, id, face))
          .filter((b): b is NonNullable<typeof b> => !!b);
        // A device not drawn on this face (e.g. a PDU in a rear-only bay) leaves no end; a multi-device link needs two.
        if (boxes.length < 2) return undefined;
        const rawExits: [number, number][] = boxes.map((b) => [
          exitX(b.inst, b.rect, geo, link.route),
          primaryExitY(b.rect),
        ]);
        if (
          rawExits.length === 2 &&
          rawExits[0]![0] === rawExits[1]![0] &&
          rawExits[0]![1] === rawExits[1]![1]
        ) {
          rawExits[1] = [rawExits[1]![0], returnExitY(boxes[1]!.rect, geo)];
        }
        endpoints = boxes.map((b, idx) => {
          const exit = rawExits[idx]!;
          return {
            inst: b.inst,
            exit,
            detour: sideDetourFor(b.inst, exit[1], geo, link.route),
          };
        });
      }

      const detours = endpoints.map((e) => e.detour);
      const firstElementId = detours[0]?.box.element.id;
      const allSameBlockedSideElement =
        firstElementId !== undefined && detours.every((d) => d !== undefined && d.box.element.id === firstElementId);

      return {
        link,
        endpoints,
        ...(allSameBlockedSideElement ? { localElementId: firstElementId } : {}),
      };
    })
    .filter((x): x is PreparedLink => x !== undefined);
}

function bandExtraForCount(count: number): number {
  if (count <= 0) return 0;
  return Math.ceil(Math.max(10 + count * LANE_MIN, Math.min(26, 8 + count * 4.5)));
}

/**
 * Computes extra top/bottom bypass band height and per-side-element inward riser gap widths needed on `RackElevation`
 * so detoured side-device links keep at least `LANE_MIN` spacing without touching bay borders, labels, or rail numbers.
 * Returns zero extra space when no link requires a detour.
 */
export function elevationBypassPadding(
  lib: Library,
  design: RackDesign,
  rack: RackTemplate,
  gutter: number,
  filter?: ViewFilter,
  faces: readonly PortFace[] = ['front', 'rear'],
): ElevationBypassPadding {
  let topCount = 0;
  let bottomCount = 0;
  const riserGapsByFace: Record<PortFace, ReadonlyMap<string, number>> = {
    front: new Map(),
    rear: new Map(),
  };

  for (const face of faces) {
    const faceRack: RackTemplate = { ...rack, sideElements: rack.sideElements.filter((e) => onFace(e, face)) };
    if (faceRack.sideElements.length === 0) continue;
    const probeGeo = rackGeometry(faceRack, gutter);

    const prepared = prepareLinksOnFace(lib, design, rack, probeGeo, face, filter);
    let faceTop = 0;
    let faceBottom = 0;
    const countsByEl = new Map<string, number>();

    for (const item of prepared) {
      if (item.localElementId !== undefined) {
        countsByEl.set(item.localElementId, (countsByEl.get(item.localElementId) ?? 0) + 1);
        continue;
      }
      let usesTop = false;
      let usesBottom = false;
      const seenEls = new Set<string>();
      for (const ep of item.endpoints) {
        if (!ep.detour) continue;
        if (ep.detour.dir === 'top') usesTop = true;
        else usesBottom = true;
        seenEls.add(ep.detour.box.element.id);
      }
      if (usesTop) faceTop++;
      if (usesBottom) faceBottom++;
      for (const elId of seenEls) {
        countsByEl.set(elId, (countsByEl.get(elId) ?? 0) + 1);
      }
    }

    topCount = Math.max(topCount, faceTop);
    bottomCount = Math.max(bottomCount, faceBottom);
    const gaps = new Map<string, number>();
    for (const [elId, k] of countsByEl) {
      gaps.set(elId, Math.ceil(Math.max(12, 10 + k * LANE_MIN)));
    }
    riserGapsByFace[face] = gaps;
  }

  return {
    topBand: bandExtraForCount(topCount),
    bottomBand: bandExtraForCount(bottomCount),
    riserGapsByFace,
  };
}

function assignRiserCoordinates(
  gapLeft: number,
  gapRight: number,
  side: 'left' | 'right',
  count: number,
): number[] {
  if (count <= 0) return [];
  if (count === 1) return [(gapLeft + gapRight) / 2];
  const gapW = Math.max(0, gapRight - gapLeft);
  const pad = Math.min(4, Math.max(0.8, gapW * 0.22));
  const usable = Math.max(0, gapW - 2 * pad);
  const step = Math.min(LANE_MAX, usable / (count - 1));
  const span = (count - 1) * step;
  const startLeft = (gapLeft + gapRight - span) / 2;
  // Ordered from the side element's exit edge outward toward the rack body.
  return Array.from({ length: count }, (_, i) =>
    side === 'left' ? startLeft + i * step : startLeft + span - i * step,
  );
}

/**
 * Polylines for every link drawn on `face` (all when omitted): any end on that face puts the link there. A device
 * not drawn on the face (e.g. a PDU in a rear-only bay seen from the front) gets no stub. One stub per device end into
 * the link's lane in the cable channel outside the rails (unit numbers stay visible), and a spine joining them.
 * Side-mounted endpoints separated from the chosen channel by an inner bay or the rack frame rise in the gap next to
 * their own bay and cross in the clear band above or below the bays and rails, never across devices or RU numbers.
 * Per side, lanes are assigned by vertical span (longest link outermost) so nested links never cross.
 */
export function routeCables(
  lib: Library,
  design: RackDesign,
  rack: RackTemplate,
  geo: RackGeometry,
  face?: PortFace,
  filter?: ViewFilter,
): RoutedLink[] {
  const prepared = prepareLinksOnFace(lib, design, rack, geo, face, filter);
  if (prepared.length === 0) return [];

  // 1. Assign main left/right gutter `lane` x for every link that is not purely local to one side element.
  const topApproxY = geo.originY - 17;
  const botApproxY = geo.originY + geo.bodyH + 10;
  const laneByKey = new Map<string, number>();

  for (const side of ['left', 'right'] as const) {
    const channelLinks = prepared
      .filter((p) => p.localElementId === undefined && p.link.route === side)
      .map((p) => {
        const approxYs = p.endpoints.map((ep) =>
          ep.detour ? (ep.detour.dir === 'top' ? topApproxY : botApproxY) : ep.exit[1],
        );
        const approxSpan = Math.max(...approxYs) - Math.min(...approxYs);
        const detours = p.endpoints.flatMap((ep) => (ep.detour ? [ep.detour] : []));
        const fromOuter = detours.length > 0 && detours.every((d) => d.box.element.side === side);
        return { p, approxSpan, fromOuter };
      })
      .sort((a, b) => a.approxSpan - b.approxSpan || Number(a.fromOuter) - Number(b.fromOuter));

    const room = Math.max(6, geo.gutter - 6);
    const step = Math.min(LANE_MAX, room / Math.max(1, channelLinks.length));
    const frameEdge = side === 'left' ? geo.originX : geo.originX + geo.railW * 2 + geo.bodyW;
    channelLinks.forEach(({ p }, i) => {
      const off = 4 + i * step;
      const lane = side === 'left' ? frameEdge - off : frameEdge + off;
      laneByKey.set(p.link.key, lane);
    });
  }

  // 2. Assign horizontal bypass `y` lanes in the top band (above side element names) and bottom band (above footer).
  const bypassYByKey = new Map<string, { top?: number; bottom?: number }>();
  for (const dir of ['top', 'bottom'] as const) {
    const candidates = prepared
      .filter((p) => p.localElementId === undefined && p.endpoints.some((ep) => ep.detour?.dir === dir))
      .map((p) => {
        const lane = laneByKey.get(p.link.key)!;
        const dirMids = p.endpoints
          .filter((ep) => ep.detour?.dir === dir)
          .map((ep) => (ep.detour!.gapLeft + ep.detour!.gapRight) / 2);
        const hasOtherAnchor = p.endpoints.some((ep) => !ep.detour || ep.detour.dir !== dir);
        const xs = hasOtherAnchor ? [...dirMids, lane] : [Math.min(Math.max(...dirMids), Math.max(Math.min(...dirMids), lane)), ...dirMids];
        const minX = Math.min(...xs);
        const maxX = Math.max(...xs);
        const minExitDist = Math.min(
          ...p.endpoints
            .filter((ep) => ep.detour?.dir === dir)
            .map((ep) => (dir === 'top' ? ep.exit[1] - geo.originY : geo.originY + geo.bodyH - ep.exit[1])),
        );
        return { p, hSpan: maxX - minX, minExitDist };
      })
      // Shortest horizontal span innermost (closest to rack); when spans tie, farther exit sits inner so nearer exit turns outside it cleanly.
      .sort((a, b) => a.hSpan - b.hSpan || b.minExitDist - a.minExitDist);

    if (candidates.length === 0) continue;
    if (dir === 'top') {
      const topMinY = 38;
      const topMaxY = Math.max(topMinY, geo.originY - 17);
      const room = Math.max(0, topMaxY - topMinY);
      const step = candidates.length > 1 ? Math.min(LANE_MAX, room / (candidates.length - 1)) : 0;
      const baseY = Math.min(topMaxY, Math.max(topMinY + (candidates.length - 1) * step, topMaxY - 2));
      candidates.forEach(({ p }, idx) => {
        const cur = bypassYByKey.get(p.link.key) ?? {};
        bypassYByKey.set(p.link.key, { ...cur, top: baseY - idx * step });
      });
    } else {
      const botMinY = geo.originY + geo.bodyH + 10;
      const botMaxY = Math.max(botMinY, geo.height - 19);
      const room = Math.max(0, botMaxY - botMinY);
      const step = candidates.length > 1 ? Math.min(LANE_MAX, room / (candidates.length - 1)) : 0;
      const baseY = Math.max(botMinY, Math.min(botMaxY - (candidates.length - 1) * step, botMinY + 2));
      candidates.forEach(({ p }, idx) => {
        const cur = bypassYByKey.get(p.link.key) ?? {};
        bypassYByKey.set(p.link.key, { ...cur, bottom: baseY + idx * step });
      });
    }
  }

  // 3. Assign vertical `riserX` lanes inside each blocked side element's inward gap.
  // Keyed by `${link.key}|${elementId}`.
  const riserXByKey = new Map<string, number>();
  const risersByEl = new Map<
    string,
    {
      box: SideElementBox;
      gapLeft: number;
      gapRight: number;
      items: {
        linkKey: string;
        kind: 'local' | 'top' | 'bottom' | 'both';
        localSpan: number;
        nearDist: number;
        outerRank: number;
      }[];
    }
  >();

  for (const p of prepared) {
    if (p.localElementId !== undefined) {
      const d = p.endpoints[0]!.detour!;
      let group = risersByEl.get(p.localElementId);
      if (!group) {
        group = { box: d.box, gapLeft: d.gapLeft, gapRight: d.gapRight, items: [] };
        risersByEl.set(p.localElementId, group);
      }
      const ys = p.endpoints.map((e) => e.exit[1]);
      group.items.push({
        linkKey: p.link.key,
        kind: 'local',
        localSpan: Math.max(...ys) - Math.min(...ys),
        nearDist: 0,
        outerRank: 0,
      });
      continue;
    }

    const byEl = new Map<string, PlacedEndpoint[]>();
    for (const ep of p.endpoints) {
      if (!ep.detour) continue;
      const elId = ep.detour.box.element.id;
      let list = byEl.get(elId);
      if (!list) {
        list = [];
        byEl.set(elId, list);
      }
      list.push(ep);
    }

    const byp = bypassYByKey.get(p.link.key);
    for (const [elId, eps] of byEl) {
      const d = eps[0]!.detour!;
      let group = risersByEl.get(elId);
      if (!group) {
        group = { box: d.box, gapLeft: d.gapLeft, gapRight: d.gapRight, items: [] };
        risersByEl.set(elId, group);
      }
      const dirs = new Set(eps.map((e) => e.detour!.dir));
      const kind = dirs.size === 2 ? 'both' : dirs.has('top') ? 'top' : 'bottom';
      const nearDist = Math.min(
        ...eps.map((e) =>
          e.detour!.dir === 'top' ? e.exit[1] - geo.originY : geo.originY + geo.bodyH - e.exit[1],
        ),
      );
      // Smaller top y (higher up) or larger bottom y (lower down) is more outer => should sit closer to the side box.
      const outerRank =
        kind === 'top'
          ? (byp?.top ?? geo.originY)
          : kind === 'bottom'
            ? -(byp?.bottom ?? geo.originY + geo.bodyH)
            : (byp?.top ?? geo.originY) - (byp?.bottom ?? 0);
      group.items.push({
        linkKey: p.link.key,
        kind,
        localSpan: 0,
        nearDist,
        outerRank,
      });
    }
  }

  for (const [elId, group] of risersByEl) {
    // Closest to `sBox` first: local U-loops/intra-pod links (shortest first), then bypass risers ordered so
    // endpoints nearer the top/bottom edge and outer bypass lanes turn closest to `sBox` without crossing inner risers.
    const sorted = [...group.items].sort((a, b) => {
      if ((a.kind === 'local') !== (b.kind === 'local')) return a.kind === 'local' ? -1 : 1;
      if (a.kind === 'local' && b.kind === 'local') return a.localSpan - b.localSpan;
      return a.nearDist - b.nearDist || a.outerRank - b.outerRank;
    });
    const coords = assignRiserCoordinates(group.gapLeft, group.gapRight, group.box.element.side, sorted.length);
    sorted.forEach((item, idx) => {
      riserXByKey.set(`${item.linkKey}|${elId}`, coords[idx]!);
    });
  }

  // 4. Emit `[spine, ...stubs]` in channel order (`left` then `right`) so existing link order invariants hold.
  const routedByKey = new Map<string, RoutedLink>();
  for (const p of prepared) {
    if (p.localElementId !== undefined) {
      const rx = riserXByKey.get(`${p.link.key}|${p.localElementId}`)!;
      const ys = p.endpoints.map((e) => e.exit[1]);
      const spine: [number, number][] = [
        [rx, Math.min(...ys)],
        [rx, Math.max(...ys)],
      ];
      const stubs: [number, number][][] = p.endpoints.map((e) => [e.exit, [rx, e.exit[1]]]);
      routedByKey.set(p.link.key, { link: p.link, paths: [spine, ...stubs] });
      continue;
    }

    const lane = laneByKey.get(p.link.key)!;
    const byp = bypassYByKey.get(p.link.key);
    const hasDirect = p.endpoints.some((e) => !e.detour);
    const hasTop = p.endpoints.some((e) => e.detour?.dir === 'top');
    const hasBottom = p.endpoints.some((e) => e.detour?.dir === 'bottom');
    const singleBandOnly = !hasDirect && !(hasTop && hasBottom);

    let anchorX = lane;
    if (singleBandOnly) {
      const rxs = p.endpoints.map((e) => riserXByKey.get(`${p.link.key}|${e.detour!.box.element.id}`)!);
      const minRx = Math.min(...rxs);
      const maxRx = Math.max(...rxs);
      anchorX = Math.min(maxRx, Math.max(minRx, lane));
    }

    const entryYs: number[] = [];
    const routedRiserDirs = new Set<string>();
    const stubs: [number, number][][] = p.endpoints.map((ep) => {
      if (!ep.detour) {
        entryYs.push(ep.exit[1]);
        return [ep.exit, [anchorX, ep.exit[1]]];
      }
      const elId = ep.detour.box.element.id;
      const rx = riserXByKey.get(`${p.link.key}|${elId}`)!;
      const by = ep.detour.dir === 'top' ? byp!.top! : byp!.bottom!;
      entryYs.push(by);
      const riserDirKey = `${elId}|${ep.detour.dir}`;
      if (routedRiserDirs.has(riserDirKey)) {
        // Another endpoint of the same link in the same bay already carries the riser-to-bypass leg;
        // find the farthest exit among siblings sharing `(elId, dir)` so the primary stub spans the full riser.
        return [ep.exit, [rx, ep.exit[1]]];
      }
      routedRiserDirs.add(riserDirKey);
      const siblings = p.endpoints.filter(
        (o) => o.detour?.box.element.id === elId && o.detour.dir === ep.detour!.dir,
      );
      if (siblings.length > 1) {
        const farY =
          ep.detour.dir === 'top'
            ? Math.max(...siblings.map((s) => s.exit[1]))
            : Math.min(...siblings.map((s) => s.exit[1]));
        if (farY !== ep.exit[1]) {
          return [ep.exit, [rx, ep.exit[1]], [rx, farY], [rx, by], [anchorX, by]];
        }
      }
      return [ep.exit, [rx, ep.exit[1]], [rx, by], [anchorX, by]];
    });

    const spine: [number, number][] = [
      [anchorX, Math.min(...entryYs)],
      [anchorX, Math.max(...entryYs)],
    ];
    routedByKey.set(p.link.key, { link: p.link, paths: [spine, ...stubs] });
  }

  const out: RoutedLink[] = [];
  for (const side of ['left', 'right'] as const) {
    for (const p of prepared) {
      if (p.link.route !== side) continue;
      const r = routedByKey.get(p.link.key);
      if (r) out.push(r);
    }
  }
  return out;
}
