import type { Library } from '../library/library';
import type { CableEndpoint, Placement, RackDesign } from '../design/types';
import type { CableMedia } from '../optics/types';
import { isDirectAttach, isFiber, isFiberShuffle } from '../optics/cable-types';
import { defaultFibers } from '../optics/connectors';
import { fiberMap } from '../optics/fiber-map';
import { minEndpointReach, type EndpointReachLimit, type PortLeg } from '../ports/legs';
import { directAttachPlugGbps } from '../ports/optic-match';
import { cablePowerWPerEnd } from '../items/variants';
import { bomItem } from '../design/bom-items';
import { isBusbarFedDevice } from '../design/metrics';
import { addPortCableSideEnd, designPortCableUsage, emptyPortCableSidePlugs, unwiredPortCableLegs, type PortCableSidePlugs } from '../design/optics';
import { endFits, endpointKey, endpointLeg, usedConnectors } from '../design/cable-assign';
import { canonicalEndpoint, crossRackKeys, reconcileCrossRack } from '../design/cross-rack';
import { basePlacementId, expandPlacements, isUnmountedPlacement, isUnmountedPlacementInstance, placementInstanceLabel, resolveBasePlacement } from '../design/placement';
import { placedDevice } from '../design/sizing';
import { unitsIn } from '../units';
import { cableGroupsOnFace, drawOrder, parsePortRef } from '../device/ports';
import type { PortGroup } from '../device/types';
import {
  buildRowMaps,
  coloOfRow,
  isDcLayout,
  type Colo,
  type CrossRackCable,
  type CrossRackEnd,
  type DcLayout,
  type RackAssignment,
} from './types';
import { newColo } from './factory';
import { displayRackLabel } from './assign';
import { bandOfPlan, computeFloorPlan, tileRect, trayRect, trayRunsEastWest, type FloorPlan } from './floor-plan';
import { tileWidthOf, type DesignLookup } from './tiles';

/** Key of a cross-rack end, unique in the layout. */
export const crossEndKey = (e: CrossRackEnd) => `${e.assignmentId}#${endpointKey(e)}`;

/** Ends of every valid cross-rack cable in the layout (`pruneCrossCables` applied when `designs` is given), by key -> cable id. */
export function usedCrossEnds(layout: DcLayout, designs?: DesignLookup, lib?: Library): Map<string, string> {
  const src = designs ? pruneCrossCables(designs, layout, lib) : layout;
  const m = new Map<string, string>();
  for (const c of src.crossCables ?? []) for (const e of [...c.from, ...c.to]) m.set(crossEndKey(e), c.id);
  return m;
}

export interface CrossPortGroup {
  group: PortGroup;
  /** Port index -> its cross-rack connectors (1-based leg numbers; undefined = port-level). */
  ports: Map<number, (number | undefined)[]>;
}

export interface CrossFace {
  face: 'front' | 'rear';
  /** Every cable port group of the face, in drawing order (left to right), so the face reads like the faceplate. */
  groups: CrossPortGroup[];
}

export interface CrossDevice {
  placement: Placement;
  /** Faces with at least one cross-rack connector. */
  faces: CrossFace[];
}

/**
 * Cross-rack connectors of a design, laid out like its cabling view: rack devices top to bottom, then side
 * devices; each device's port groups in drawing order (mirrored faces right to left). Devices without a
 * cross-rack connector are left out.
 */
export function crossRackLayout(lib: Library, design: RackDesign): CrossDevice[] {
  const marks = reconcileCrossRack(lib, design);
  if (!marks.length) return [];
  const rack = lib.racks.get(design.templateId);
  const top = (p: Placement) => {
    if (p.mount.kind !== 'rack') return -Infinity;
    const d = placedDevice(lib, design, p);
    return p.mount.position + (d && rack ? Math.max(1, unitsIn(d.height, rack.unitSystem)) : 1) - 1;
  };
  const out: CrossDevice[] = [];
  for (const p of [...expandPlacements(lib, design)].sort((a, b) => top(b) - top(a))) {
    if (isUnmountedPlacementInstance(lib, design, p.id)) continue;
    const mine = marks.filter((m) => m.placementId === p.id);
    const device = mine.length ? placedDevice(lib, design, p) : undefined;
    if (!device) continue;
    const faces: CrossFace[] = [];
    for (const face of ['front', 'rear'] as const) {
      const groups: CrossPortGroup[] = [];
      for (const g of drawOrder(cableGroupsOnFace(device, face))) {
        const ports = new Map<number, (number | undefined)[]>();
        for (const m of mine) {
          const r = parsePortRef(m.portRef);
          if (r?.groupId !== g.id) continue;
          const list = ports.get(r.index) ?? [];
          list.push(m.connector);
          ports.set(r.index, list.sort((a, b) => (a ?? 0) - (b ?? 0)));
        }
        groups.push({ group: g, ports });
      }
      if (groups.some((g) => g.ports.size)) faces.push({ face, groups });
    }
    if (faces.length) out.push({ placement: p, faces });
  }
  return out;
}

const toEndpoint = (e: CrossRackEnd): CableEndpoint => ({ placementId: e.placementId, portRef: e.portRef, connector: e.connector });

export interface CrossPlan {
  cables: Omit<CrossRackCable, 'id'>[];
  error?: string;
}

function gcd(a: number, b: number): number {
  let x = Math.abs(Math.trunc(a));
  let y = Math.abs(Math.trunc(b));
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1;
}

/**
 * Cables over the selected cross-rack connectors: A ends taken the cable's A count at a time, B ends its B count
 * at a time, paired in order; tried reversed when the cable's A end fits the B side.
 */
export function planCrossCables(
  lib: Library, designs: DesignLookup, layout: DcLayout, a: CrossRackEnd[], b: CrossRackEnd[], mediaId: string,
): CrossPlan {
  if (!a.length || !b.length) return { cables: [], error: 'Select connectors on both sides' };
  const aRacks = new Set(a.map((e) => e.assignmentId));
  const bRacks = new Set(b.map((e) => e.assignmentId));
  if (aRacks.size > 1 || bRacks.size > 1) return { cables: [], error: 'Each side must belong to a single rack' };
  if ([...aRacks][0] === [...bRacks][0]) {
    return { cables: [], error: 'Cross-rack cables must connect two different racks' };
  }
  const assignmentById = new Map(layout.assignments.map((x) => [x.id, x]));
  const canonEnd = (e: CrossRackEnd): CrossRackEnd => {
    const rack = assignmentById.get(e.assignmentId);
    const d = rack && designs(rack.designId);
    if (!d) return e;
    const c = canonicalEndpoint(lib, d, toEndpoint(e));
    if (c.connector === e.connector) return e;
    return c.connector === undefined
      ? { assignmentId: e.assignmentId, placementId: e.placementId, portRef: e.portRef }
      : { assignmentId: e.assignmentId, placementId: e.placementId, portRef: e.portRef, connector: c.connector };
  };
  const normA = a.map(canonEnd);
  const normB = b.map(canonEnd);
  const seenKeys = new Set<string>();
  for (const e of [...normA, ...normB]) {
    const k = crossEndKey(e);
    if (seenKeys.has(k)) return { cables: [], error: 'Duplicate connector in selection' };
    seenKeys.add(k);
  }
  const media = lib.cableMedia.get(mediaId);
  if (!media) return { cables: [], error: 'Pick a cable' };
  const used = usedCrossEnds(layout, designs, lib);
  const taken = [...normA, ...normB].find((e) => used.has(crossEndKey(e)));
  if (taken) return { cables: [], error: `${taken.portRef}${taken.connector ? `.${taken.connector}` : ''} already has a cable` };
  const fit = (side: 'a' | 'b', ends: CrossRackEnd[]) => ends.every((e) => endFitsCross(lib, designs, layout, media, side, e, assignmentById));
  const build = (x: CrossRackEnd[], y: CrossRackEnd[], xLabel: 'A' | 'B', yLabel: 'A' | 'B'): CrossPlan => {
    const na = media.ends.a.count;
    const nb = media.ends.b.count;
    // Multi-connector straight trunks (`na > 1 && nb > 1`, non-shuffle) may land on fewer connectors than one cable's
    // ends with the other legs staying spare when A/B counts match the trunk's end-connector ratio (16 ports per side on
    // a 20-leg trunk, or 8 MMC-16 + 16 MPO-8 on a 10x20 trunk) or when the aggregated trunk end (`min(na, nb)`) is fully
    // populated on an asymmetric-connector trunk while breakout legs stay spare (10 MMC-16 + 16 MPO-8 on a 10x20 trunk).
    if (x.length <= na && y.length <= nb) {
      if (x.length === na && y.length === nb) {
        return { cables: [{ mediaId, from: x, to: y }] };
      }
      if (!isFiberShuffle(media) && na > 1 && nb > 1) {
        const fullAggregatedTrunkEnd =
          media.ends.a.connector !== media.ends.b.connector &&
          ((na < nb && x.length === na) || (nb < na && y.length === nb));
        if (x.length * nb === y.length * na || fullAggregatedTrunkEnd) {
          return { cables: [{ mediaId, from: x, to: y }] };
        }
        const aLen = xLabel === 'A' ? x.length : y.length;
        const bLen = xLabel === 'A' ? y.length : x.length;
        if (na === nb) {
          return { cables: [], error: `${aLen} connector(s) on A but ${bLen} on B` };
        }
        const g = gcd(na, nb);
        const aRatio = (xLabel === 'A' ? na : nb) / g;
        const bRatio = (xLabel === 'A' ? nb : na) / g;
        return {
          cables: [],
          error: `${aLen} connector(s) on A but ${bLen} on B (${aRatio}:${bRatio} cable)`,
        };
      }
    }
    if (x.length % na) return { cables: [], error: `${x.length} ${xLabel} connectors is not a multiple of ${na} (cable A end)` };
    if (y.length % nb) return { cables: [], error: `${y.length} ${yLabel} connectors is not a multiple of ${nb} (cable B end)` };
    if (x.length / na !== y.length / nb) {
      const aCables = xLabel === 'A' ? x.length / na : y.length / nb;
      const bCables = xLabel === 'A' ? y.length / nb : x.length / na;
      return { cables: [], error: `${aCables} cable(s) on A but ${bCables} on B` };
    }
    const cables = Array.from({ length: x.length / na }, (_, i) => ({
      mediaId, from: x.slice(i * na, i * na + na), to: y.slice(i * nb, i * nb + nb),
    }));
    return { cables };
  };
  const fitsForward = fit('a', a) && fit('b', b);
  const fitsReverse = fit('a', b) && fit('b', a);
  if (fitsForward) {
    const p = build(a, b, 'A', 'B');
    if (!p.error || !fitsReverse) return p;
    const rev = build(b, a, 'B', 'A');
    if (!rev.error) return rev;
    return p;
  }
  if (fitsReverse) return build(b, a, 'B', 'A');
  return { cables: [], error: `${media.name} does not fit the selected connectors` };
}

function endFitsCross(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
  media: CableMedia,
  side: 'a' | 'b',
  e: CrossRackEnd,
  assignmentById?: ReadonlyMap<string, RackAssignment>,
) {
  const a = assignmentById ? assignmentById.get(e.assignmentId) : layout.assignments.find((x) => x.id === e.assignmentId);
  const design = a && designs(a.designId);
  if (!design) return false;
  if (isUnmountedPlacementInstance(lib, design, e.placementId)) return false;
  return endFits(media, side, endpointLeg(lib, design, toEndpoint(e)));
}

export interface CrossCableOrientation {
  readonly fromSide: 'a' | 'b';
  readonly toSide: 'a' | 'b';
}

const DEFAULT_CROSS_ORIENTATION: CrossCableOrientation = { fromSide: 'a', toSide: 'b' };
const REVERSE_CROSS_ORIENTATION: CrossCableOrientation = { fromSide: 'b', toSide: 'a' };

function crossCableEndsDiffer(media: CableMedia): boolean {
  return (
    media.ends.a.count !== media.ends.b.count ||
    media.ends.a.connector !== media.ends.b.connector ||
    media.ends.a.gender !== media.ends.b.gender ||
    media.ends.a.fibers !== media.ends.b.fibers ||
    (isDirectAttach(media.type) && directAttachPlugGbps(media, 'a') !== directAttachPlugGbps(media, 'b'))
  );
}

function resolveCrossCableOrientation(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
  c: Pick<CrossRackCable, 'mediaId' | 'from' | 'to'>,
  assignmentById?: ReadonlyMap<string, RackAssignment>,
): CrossCableOrientation | undefined {
  const media = lib.cableMedia.get(c.mediaId);
  if (!media || !c.from.length || !c.to.length) return undefined;
  const sideFits = (side: 'a' | 'b', ends: readonly CrossRackEnd[]) =>
    ends.length <= media.ends[side].count &&
    ends.every((e) => endFitsCross(lib, designs, layout, media, side, e, assignmentById));
  if (sideFits('a', c.from) && sideFits('b', c.to)) return DEFAULT_CROSS_ORIENTATION;
  if (crossCableEndsDiffer(media) && sideFits('b', c.from) && sideFits('a', c.to)) {
    return REVERSE_CROSS_ORIENTATION;
  }
  return undefined;
}

/** Resolved `(fromSide, toSide)` cable-end orientation of a cross-rack cable (`a -> b` by default, `b -> a` when only reverse fits). */
export function crossCableEndOrientation(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
  c: Pick<CrossRackCable, 'mediaId' | 'from' | 'to'>,
  assignmentById?: ReadonlyMap<string, RackAssignment>,
): CrossCableOrientation {
  return resolveCrossCableOrientation(lib, designs, layout, c, assignmentById) ?? DEFAULT_CROSS_ORIENTATION;
}

function rackCrossLegs(
  lib: Library,
  designs: DesignLookup,
  assignmentById: ReadonlyMap<string, RackAssignment>,
  rackId: string,
): PortLeg[] {
  const rack = assignmentById.get(rackId);
  const design = rack && designs(rack.designId);
  if (!rack || !design) return [];
  const seen = new Set<string>();
  const out: PortLeg[] = [];
  for (const m of reconcileCrossRack(lib, design)) {
    if (isUnmountedPlacementInstance(lib, design, m.placementId)) continue;
    const leg = endpointLeg(lib, design, m);
    if (!leg) continue;
    const sig = `${leg.connector}\0${leg.cableGender ?? ''}\0${leg.portGbps}\0${leg.reach ?? ''}\0${leg.fiberType ?? ''}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    out.push(leg);
  }
  return out;
}

/**
 * Cables whose physical ends fit the selected cross-rack connectors — or, on a side where no connectors are
 * selected yet, the cross-rack connectors available on that side's rack (`sides`). Keeps physically compatible
 * cables selectable even when `planCrossCables` rejects the assignment due to count/fanout mismatch or an
 * already-cabled connector so `CrossCablingPanel` can surface `plan.error`.
 */
export function applicableCrossCables(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
  a: CrossRackEnd[],
  b: CrossRackEnd[],
  sides?: { a?: string; b?: string },
): CableMedia[] {
  const all = lib.cableMedia.items();
  if (!a.length && !b.length && !sides?.a && !sides?.b) return sides !== undefined ? [] : all;
  const assignmentById = new Map(layout.assignments.map((x) => [x.id, x]));
  const aRacks = a.length ? new Set(a.map((e) => e.assignmentId)) : sides?.a ? new Set([sides.a]) : undefined;
  const bRacks = b.length ? new Set(b.map((e) => e.assignmentId)) : sides?.b ? new Set([sides.b]) : undefined;
  if ((aRacks && aRacks.size > 1) || (bRacks && bRacks.size > 1)) return [];
  if (aRacks?.size === 1 && bRacks?.size === 1 && [...aRacks][0] === [...bRacks][0]) return [];
  const sidePredicate = (
    ends: CrossRackEnd[],
    rackId: string | undefined,
  ): ((m: CableMedia, endSide: 'a' | 'b') => boolean) | undefined => {
    if (ends.length) {
      return (m, endSide) => ends.every((e) => endFitsCross(lib, designs, layout, m, endSide, e, assignmentById));
    }
    if (rackId !== undefined) {
      const legs = rackCrossLegs(lib, designs, assignmentById, rackId);
      return (m, endSide) => legs.some((l) => endFits(m, endSide, l));
    }
    return undefined;
  };
  const predA = sidePredicate(a, sides?.a);
  const predB = sidePredicate(b, sides?.b);
  if (predA && predB) {
    return all.filter((m) => (predA(m, 'a') && predB(m, 'b')) || (predB(m, 'a') && predA(m, 'b')));
  }
  const pred = predA ?? predB;
  return pred ? all.filter((m) => pred(m, 'a') || pred(m, 'b')) : [];
}

/** Fibers of one cable: its stated fiber count, else its connected fiber count across A and B ends (0 on non-fiber cables). */
export function cableFibers(media: CableMedia | undefined): number {
  if (!media) return 0;
  if (media.fiberCount !== undefined) return media.fiberCount;
  if (media.type !== undefined && !isFiber(media.type)) return 0;
  const endTotal = (e: CableMedia['ends']['a'] | undefined) =>
    e ? e.count * (e.fibers ?? defaultFibers(e.connector) ?? 0) : 0;
  const a = media.ends?.a;
  const b = media.ends?.b;
  const totalA = endTotal(a);
  const totalB = endTotal(b);
  if (!a || !b || !totalA || !totalB) return totalA || totalB;
  return fiberMap({ ...media, type: media.type ?? 'fiber-sm', mapping: media.mapping ?? 'straight' }).links.length;
}

// ------------------------------------------------------------------------------------------------ routing

export interface Pt { x: number; y: number }

export type FloorPlanInput = FloorPlan | ReadonlyMap<string, FloorPlan>;

function isFloorPlanMap(input: FloorPlanInput): input is ReadonlyMap<string, FloorPlan> {
  return !('rects' in input);
}

function getColoFloorPlan(
  colo: Colo,
  input: FloorPlanInput | undefined,
  localCache: Map<string, FloorPlan>,
): FloorPlan {
  if (input) {
    if (isFloorPlanMap(input)) {
      const hit = input.get(colo.id);
      if (hit) return hit;
    } else if (colo.rows.every((r) => input.rects.has(r.id))) {
      return input;
    }
  }
  let cached = localCache.get(colo.id);
  if (!cached) {
    cached = computeFloorPlan(colo);
    localCache.set(colo.id, cached);
  }
  return cached;
}

/** Footprint of a rack inside its colo's room plan (mm). */
export function rackRect(
  lib: Library,
  designs: DesignLookup,
  src: Colo | DcLayout,
  plan: FloorPlan,
  a: RackAssignment,
) {
  const row = isDcLayout(src)
    ? coloOfRow(src, a.rowId)?.rows.find((r) => r.id === a.rowId)
    : src.rows.find((r) => r.id === a.rowId);
  const rect = plan.rects.get(a.rowId);
  if (!row || !rect) return undefined;
  return tileRect(rect, row, a.startTile, tileWidthOf(lib, designs(a.designId)));
}

/** Centre of a rack inside its colo's room plan (mm). */
export function rackCenter(
  lib: Library,
  designs: DesignLookup,
  src: Colo | DcLayout,
  plan: FloorPlan,
  a: RackAssignment,
): Pt | undefined {
  const r = rackRect(lib, designs, src, plan, a);
  return r && { x: r.x + r.widthMm / 2, y: r.y + r.depthMm / 2 };
}

/** Footprint of a rack on the overall DC plan (`colo.x, colo.y` + in-room position, mm). */
export function dcRackRect(
  lib: Library,
  designs: DesignLookup,
  colo: Colo,
  plan: FloorPlan,
  a: RackAssignment,
) {
  const r = rackRect(lib, designs, colo, plan, a);
  return r && { x: colo.x + r.x, y: colo.y + r.y, widthMm: r.widthMm, depthMm: r.depthMm };
}

/** Centre of a rack on the overall DC plan (`colo.x, colo.y` + in-room centre, mm). */
export function dcRackCenter(
  lib: Library,
  designs: DesignLookup,
  colo: Colo,
  plan: FloorPlan,
  a: RackAssignment,
): Pt | undefined {
  const r = dcRackRect(lib, designs, colo, plan, a);
  return r && { x: r.x + r.widthMm / 2, y: r.y + r.depthMm / 2 };
}

type Box = { x: number; y: number; widthMm: number; depthMm: number };
const inside = (b: Box, p: Pt) => p.x > b.x + 1e-6 && p.x < b.x + b.widthMm - 1e-6 && p.y > b.y + 1e-6 && p.y < b.y + b.depthMm - 1e-6;

/** Cuts the start of a path (which begins inside `box`) where it leaves the box. */
export function clipStart(points: Pt[], box: Box): Pt[] {
  for (let i = 1; i < points.length; i++) {
    if (inside(box, points[i])) continue;
    const a = points[i - 1];
    const b = points[i];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    let p: Pt = b;
    if (dx === 0) {
      p = { x: a.x, y: Math.min(Math.max(dy > 0 ? box.y + box.depthMm : box.y, Math.min(a.y, b.y)), Math.max(a.y, b.y)) };
    } else if (dy === 0) {
      p = { x: Math.min(Math.max(dx > 0 ? box.x + box.widthMm : box.x, Math.min(a.x, b.x)), Math.max(a.x, b.x)), y: a.y };
    } else {
      const wallX = dx > 0 ? box.x + box.widthMm : box.x;
      const wallY = dy > 0 ? box.y + box.depthMm : box.y;
      const tx = (wallX - a.x) / dx;
      const ty = (wallY - a.y) / dy;
      const t = Math.max(0, Math.min(tx, ty, 1));
      p = {
        x: t === tx ? wallX : Math.round(a.x + dx * t),
        y: t === ty ? wallY : Math.round(a.y + dy * t),
      };
    }
    return [p, ...points.slice(i)];
  }
  return points;
}

interface Seg { a: Pt; b: Pt; floating?: boolean; blocks?: readonly number[] }

/** Centre line of each data tray (power trays carry no data cables). */
function trayLines(colo: Colo, plan: FloorPlan): Seg[] {
  const out: Seg[] = [];
  for (const t of colo.trays) {
    if (t.kind !== 'data') continue;
    const r = trayRect(plan, t);
    if (!r) continue;
    const floating = !!t.floating;
    const band = !floating ? bandOfPlan(plan, t.overId) : undefined;
    const blocks = band ? (band.cross ? [band.block, band.block + 1] : [band.block]) : undefined;
    if (trayRunsEastWest(plan, t)) {
      out.push({ a: { x: r.x, y: r.y + r.depthMm / 2 }, b: { x: r.x + r.widthMm, y: r.y + r.depthMm / 2 }, floating, blocks });
    } else {
      // An aisle tray ending at a cross aisle runs on into it, to the cross aisle's centre line, so it meets a tray
      // laid along that cross aisle (the tray drawn in the aisle stops at the block edge).
      let y0 = r.y;
      let y1 = r.y + r.depthMm;
      for (const c of plan.bands) {
        if (!c.cross) continue;
        const mid = c.rect.y + c.rect.depthMm / 2;
        if (Math.abs(c.rect.y + c.rect.depthMm - y0) < 1) y0 = mid;
        if (Math.abs(c.rect.y - y1) < 1) y1 = mid;
      }
      out.push({ a: { x: r.x + r.widthMm / 2, y: y0 }, b: { x: r.x + r.widthMm / 2, y: y1 }, floating, blocks });
    }
  }
  return out;
}

const clamp = (v: number, lo: number, hi: number) => Math.max(Math.min(lo, hi), Math.min(Math.max(lo, hi), v));
const dist = (p: Pt, q: Pt) => Math.abs(p.x - q.x) + Math.abs(p.y - q.y);

/** Nearest point of a horizontal / vertical segment to `p`. */
function project(s: Seg, p: Pt): Pt {
  return { x: clamp(p.x, s.a.x, s.b.x), y: clamp(p.y, s.a.y, s.b.y) };
}

/** Crossing point of two segments (one horizontal, one vertical), or undefined. */
function cross(s: Seg, t: Seg): Pt | undefined {
  const sh = s.a.y === s.b.y;
  const th = t.a.y === t.b.y;
  if (sh === th) return undefined;
  const [h, v] = sh ? [s, t] : [t, s];
  const x = v.a.x;
  const y = h.a.y;
  const inH = x >= Math.min(h.a.x, h.b.x) - 1e-6 && x <= Math.max(h.a.x, h.b.x) + 1e-6;
  const inV = y >= Math.min(v.a.y, v.b.y) - 1e-6 && y <= Math.max(v.a.y, v.b.y) + 1e-6;
  return inH && inV ? { x, y } : undefined;
}

function routeBetweenPoints(colo: Colo, plan: FloorPlan, from: Pt, to: Pt): { points: Pt[]; viaTray: boolean } {
  const lines = trayLines(colo, plan);
  if (!lines.length) return { points: [from, to], viaTray: false };
  const pointBlock = (p: Pt): number => {
    if (plan.blocks.length <= 1) return 0;
    let best = 0;
    let bestDist = Infinity;
    plan.blocks.forEach((b, i) => {
      const d = Math.max(b.y - p.y, 0, p.y - (b.y + b.depthMm));
      if (d < bestDist) { bestDist = d; best = i; }
    });
    return best;
  };
  // A rack enters the nearest tray along an aisle in its row block or adjacent cross aisle (a floating tray only when there is none).
  const near = (p: Pt) => {
    const blk = pointBlock(p);
    return lines
      .map((s, i) => ({ i, q: project(s, p), f: s.floating ? 1 : 0, ok: !s.blocks || s.blocks.includes(blk) }))
      .filter((x) => x.ok)
      .sort((u, v) => u.f - v.f || dist(u.q, p) - dist(v.q, p))[0];
  };
  const ea = near(from);
  const eb = near(to);
  if (!ea || !eb) return { points: [from, to], viaTray: false };
  // Nodes per tray: crossings with other trays plus the entry points on it.
  const nodes: Pt[] = [];
  const onLine: number[][] = lines.map(() => []);
  const add = (p: Pt, ...ls: number[]) => { const id = nodes.length; nodes.push(p); for (const l of ls) onLine[l].push(id); return id; };
  for (let i = 0; i < lines.length; i++) {
    for (let j = i + 1; j < lines.length; j++) {
      const c = cross(lines[i], lines[j]);
      if (c) add(c, i, j);
    }
  }
  const na = add(ea.q, ea.i);
  const nb = add(eb.q, eb.i);
  const adj: { to: number; w: number }[][] = nodes.map(() => []);
  onLine.forEach((ids, l) => {
    const s = lines[l];
    const along = (p: Pt) => (s.a.y === s.b.y ? p.x : p.y);
    const sorted = [...ids].sort((u, v) => along(nodes[u]) - along(nodes[v]));
    for (let k = 1; k < sorted.length; k++) {
      const u = sorted[k - 1];
      const v = sorted[k];
      const w = dist(nodes[u], nodes[v]);
      adj[u].push({ to: v, w });
      adj[v].push({ to: u, w });
    }
  });
  const d = nodes.map(() => Infinity);
  const prev = nodes.map(() => -1);
  const done = nodes.map(() => false);
  d[na] = 0;
  for (;;) {
    let u = -1;
    for (let k = 0; k < nodes.length; k++) if (!done[k] && d[k] < Infinity && (u < 0 || d[k] < d[u])) u = k;
    if (u < 0 || u === nb) break;
    done[u] = true;
    for (const e of adj[u]) if (d[u] + e.w < d[e.to]) { d[e.to] = d[u] + e.w; prev[e.to] = u; }
  }
  if (d[nb] === Infinity) return { points: [from, to], viaTray: false };
  const path: Pt[] = [];
  for (let k = nb; k >= 0; k = prev[k]) path.unshift(nodes[k]);
  // Rack to tray: one leg along x or y (an L when the tray is diagonal from the rack centre).
  const leg = (r: Pt, q: Pt): Pt[] => (r.x === q.x || r.y === q.y ? [] : [{ x: q.x, y: r.y }]);
  return { points: [from, ...leg(from, path[0]), ...path, ...leg(to, path[path.length - 1]).reverse(), to], viaTray: true };
}

/**
 * Path of a cable between two racks in the same colo: from rack A straight to the nearest point of the nearest aisle
 * data tray (a floating tray only when there is no aisle tray), along trays (switching trays only where they cross) to
 * the tray point nearest rack B, then to rack B. Shortest by length (Dijkstra over tray crossings and the two entry
 * points). Straight line when the racks share no tray network.
 */
export function crossRoute(src: Colo | DcLayout, plan: FloorPlan, from: Pt, to: Pt): Pt[] {
  const colo = isDcLayout(src) ? (src.colos[0] ?? newColo()) : src;
  return routeBetweenPoints(colo, plan, from, to).points;
}

export interface CrossTrace {
  /** Sorted pair of assignment ids. */
  key: string;
  a: RackAssignment;
  b: RackAssignment;
  /** Defined when `a` and `b` belong to the same colo (points are in that colo's room coordinates); `undefined` across colos. */
  coloId?: string;
  points: Pt[];
  /** Estimated cable length (m) for this rack pair. */
  lengthM: number;
  cables: number;
  fibers: number;
  /** True when at least one cable on this pair exceeds its `maxLengthM` or endpoint optical `reachM`. */
  hasOverLength?: boolean;
  /** True when the racks are in different rows of the same colo and share no connected data tray route. */
  unrouted?: boolean;
}

/** Slack added to every cross-rack cable (service loop, both ends) and the length step (m). */
const CROSS_SLACK_M = 1;
const CROSS_ROUND_M = 0.5;

function clippedRackPairRoute(
  lib: Library,
  designs: DesignLookup,
  colo: Colo,
  plan: FloorPlan,
  a: RackAssignment,
  b: RackAssignment,
): { points: Pt[]; unrouted: boolean } | undefined {
  const ra = rackRect(lib, designs, colo, plan, a);
  const rb = rackRect(lib, designs, colo, plan, b);
  if (!ra || !rb) return undefined;
  const mid = (r: Box) => ({ x: r.x + r.widthMm / 2, y: r.y + r.depthMm / 2 });
  // Routed centre to centre, then cut at each rack's edge: the first / last leg is straight from the centre, so
  // the cut lands on the midpoint of the edge facing the route and the line never covers the rack label.
  const { points: full, viaTray } = routeBetweenPoints(colo, plan, mid(ra), mid(rb));
  const points = clipStart(clipStart(full, ra).reverse(), rb).reverse();
  return { points, unrouted: a.rowId !== b.rowId && !viaTray };
}

function rackHeightMm(lib: Library, designs: DesignLookup, r: RackAssignment): number {
  const d = designs(r.designId);
  return (d && lib.racks.get(d.templateId)?.heightMm) ?? 0;
}

function pairPointsLengthM(lib: Library, designs: DesignLookup, a: RackAssignment, b: RackAssignment, points: Pt[]): number {
  let mm = 0;
  for (let i = 1; i < points.length; i++) mm += Math.abs(points[i].x - points[i - 1].x) + Math.abs(points[i].y - points[i - 1].y);
  mm += rackHeightMm(lib, designs, a) + rackHeightMm(lib, designs, b);
  return Math.ceil((mm / 1000 + CROSS_SLACK_M) / CROSS_ROUND_M) * CROSS_ROUND_M;
}

interface ResolvedPairRoute {
  coloId?: string;
  points: Pt[];
  lengthM: number;
  unrouted: boolean;
}

function resolvePairRoute(
  lib: Library,
  designs: DesignLookup,
  coloByRowId: ReadonlyMap<string, Colo>,
  plans: FloorPlanInput | undefined,
  localCache: Map<string, FloorPlan>,
  a: RackAssignment,
  b: RackAssignment,
): ResolvedPairRoute | undefined {
  const coloA = coloByRowId.get(a.rowId);
  const coloB = coloByRowId.get(b.rowId);
  if (!coloA || !coloB) return undefined;
  if (coloA.id === coloB.id) {
    const planA = getColoFloorPlan(coloA, plans, localCache);
    const route = clippedRackPairRoute(lib, designs, coloA, planA, a, b);
    if (!route) return undefined;
    return {
      coloId: coloA.id,
      points: route.points,
      lengthM: pairPointsLengthM(lib, designs, a, b, route.points),
      unrouted: route.unrouted,
    };
  }
  const planA = getColoFloorPlan(coloA, plans, localCache);
  const planB = getColoFloorPlan(coloB, plans, localCache);
  const ca = dcRackCenter(lib, designs, coloA, planA, a);
  const cb = dcRackCenter(lib, designs, coloB, planB, b);
  if (!ca || !cb) return undefined;
  const points: Pt[] = ca.x === cb.x || ca.y === cb.y ? [ca, cb] : [ca, { x: cb.x, y: ca.y }, cb];
  return {
    coloId: undefined,
    points,
    lengthM: pairPointsLengthM(lib, designs, a, b, points),
    unrouted: false,
  };
}

/** True when `rackIdA` and `rackIdB` are in different colos, in the same row, or connected via data cable trays in their colo. */
export function hasRackPairTrayRoute(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
  rackIdA: string,
  rackIdB: string,
  plans?: FloorPlanInput,
): boolean {
  if (!rackIdA || !rackIdB || rackIdA === rackIdB) return true;
  const a = layout.assignments.find((r) => r.id === rackIdA);
  const b = layout.assignments.find((r) => r.id === rackIdB);
  if (!a || !b || a.rowId === b.rowId) return true;
  const { coloByRowId } = buildRowMaps(layout);
  const route = resolvePairRoute(lib, designs, coloByRowId, plans, new Map(), a, b);
  return route ? !route.unrouted : true;
}

/**
 * Estimated cable length (m) between two rack assignments, or `undefined` when either rack is missing:
 * - same colo: both rack heights + tray route on the colo plan + 1 m slack, rounded up to 0.5 m;
 * - different colos: both rack heights + Manhattan distance between the two racks' centres on the DC plan + 1 m slack,
 *   rounded up to 0.5 m.
 */
export function estimateRackPairLengthM(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
  rackIdA: string,
  rackIdB: string,
  plans?: FloorPlanInput,
): number | undefined {
  if (!rackIdA || !rackIdB || rackIdA === rackIdB) return undefined;
  const [x, y] = [rackIdA, rackIdB].sort();
  const a = layout.assignments.find((r) => r.id === x);
  const b = layout.assignments.find((r) => r.id === y);
  if (!a || !b) return undefined;
  const { coloByRowId } = buildRowMaps(layout);
  return resolvePairRoute(lib, designs, coloByRowId, plans, new Map(), a, b)?.lengthM;
}

/** Tightest optical reach limit (`reachM > 0`) among cross-rack endpoints in `layout`, if any. */
export function crossEndsReachLimit(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
  ends: readonly CrossRackEnd[],
  assignmentById?: ReadonlyMap<string, RackAssignment>,
): EndpointReachLimit | undefined {
  const legs: (PortLeg | undefined)[] = [];
  for (const e of ends) {
    const rack = assignmentById ? assignmentById.get(e.assignmentId) : layout.assignments.find((x) => x.id === e.assignmentId);
    const d = rack && designs(rack.designId);
    if (d) legs.push(endpointLeg(lib, d, e));
  }
  return minEndpointReach(legs);
}

/** One trace per rack pair with cross-rack cables between them (all cables of the pair aggregated). */
export function crossTraces(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
  plans?: FloorPlanInput,
  alreadyPruned = false,
): CrossTrace[] {
  const byPair = new Map<string, CrossTrace>();
  const pruned = alreadyPruned ? layout : pruneCrossCables(designs, layout, lib);
  const cables = pruned.crossCables ?? [];
  if (!cables.length) return [];
  const assignmentById = new Map(pruned.assignments.map((r) => [r.id, r]));
  const { coloByRowId } = buildRowMaps(pruned);
  const localPlans = new Map<string, FloorPlan>();
  // Cables whose ends lost their cross-rack mark (or rack / device) or no longer fit the port are not drawn.
  for (const c of cables) {
    const ia = c.from[0]?.assignmentId;
    const ib = c.to[0]?.assignmentId;
    if (!ia || !ib || ia === ib) continue;
    const [x, y] = [ia, ib].sort();
    const key = `${x}|${y}`;
    let t = byPair.get(key);
    if (!t) {
      const a = assignmentById.get(x);
      const b = assignmentById.get(y);
      const route = a && b ? resolvePairRoute(lib, designs, coloByRowId, plans, localPlans, a, b) : undefined;
      if (!a || !b || !route) continue;
      t = {
        key,
        a,
        b,
        ...(route.coloId !== undefined ? { coloId: route.coloId } : {}),
        points: route.points,
        lengthM: route.lengthM,
        cables: 0,
        fibers: 0,
        ...(route.unrouted ? { unrouted: true } : {}),
      };
      byPair.set(key, t);
    }
    const media = lib.cableMedia.get(c.mediaId);
    const len = t.lengthM;
    const reachLim = media && !isDirectAttach(media.type) && media.type !== 'power'
      ? crossEndsReachLimit(lib, designs, pruned, [...c.from, ...c.to], assignmentById)
      : undefined;
    if ((media?.maxLengthM && len > media.maxLengthM) || (reachLim && len > reachLim.reachM)) {
      t.hasOverLength = true;
    }
    t.cables += 1;
    t.fibers += cableFibers(media);
  }
  return [...byPair.values()];
}

/**
 * Drops cross-rack cables whose racks or placed devices are gone, whose ends are no longer marked cross-rack or
 * collide with in-rack cables, whose ends do not span two distinct racks without duplicate endpoints, or (when `lib`
 * is supplied) whose cable media no longer physically fits the configured ports or connector counts in either
 * orientation (`A -> B` or `B -> A`).
 */
export function pruneCrossCables(designs: DesignLookup, layout: DcLayout, lib?: Library): DcLayout {
  if (!layout.crossCables?.length) return layout;
  const assignmentById = new Map(layout.assignments.map((x) => [x.id, x]));
  const designMarks = new Map<RackDesign, Set<string>>();
  const designInRack = new Map<RackDesign, Map<string, string>>();
  const marksOf = (d: RackDesign) => {
    let s = designMarks.get(d);
    if (!s) { s = crossRackKeys(d, lib); designMarks.set(d, s); }
    return s;
  };
  const inRackOf = (d: RackDesign) => {
    let m = designInRack.get(d);
    if (!m) { m = usedConnectors(d, lib); designInRack.set(d, m); }
    return m;
  };
  const normalizeEnd = (e: CrossRackEnd): CrossRackEnd | undefined => {
    const a = assignmentById.get(e.assignmentId);
    const d = a && designs(a.designId);
    if (!d) return undefined;
    const src = resolveBasePlacement(d, e.placementId);
    if (!src) return undefined;
    if (lib) {
      if (!lib.devices.get(src.deviceId)) return undefined;
      if (lib.racks.get(d.templateId) ? isUnmountedPlacementInstance(lib, d, e.placementId) : placementInstanceLabel(d, e.placementId) === undefined) {
        return undefined;
      }
    } else if (placementInstanceLabel(d, e.placementId) === undefined) {
      return undefined;
    }
    const canon = lib ? canonicalEndpoint(lib, d, toEndpoint(e)) : toEndpoint(e);
    const key = endpointKey(canon);
    if (!marksOf(d).has(key) || inRackOf(d).has(key)) return undefined;
    if (canon.connector === e.connector) return e;
    return canon.connector === undefined
      ? { assignmentId: e.assignmentId, placementId: e.placementId, portRef: e.portRef }
      : { assignmentId: e.assignmentId, placementId: e.placementId, portRef: e.portRef, connector: canon.connector };
  };
  const claimedEnds = new Set<string>();
  let changed = false;
  const kept: CrossRackCable[] = [];
  for (const c of layout.crossCables) {
    if (!c.from.length || !c.to.length) { changed = true; continue; }
    const ia = c.from[0].assignmentId;
    const ib = c.to[0].assignmentId;
    if (!ia || !ib || ia === ib) { changed = true; continue; }
    if (!c.from.every((e) => e.assignmentId === ia) || !c.to.every((e) => e.assignmentId === ib)) { changed = true; continue; }
    const normFrom: CrossRackEnd[] = [];
    const normTo: CrossRackEnd[] = [];
    const cableKeys = new Set<string>();
    let valid = true;
    for (const [src, dst] of [[c.from, normFrom], [c.to, normTo]] as const) {
      for (const e of src) {
        const ne = normalizeEnd(e);
        if (!ne) { valid = false; break; }
        const k = crossEndKey(ne);
        if (cableKeys.has(k) || claimedEnds.has(k)) { valid = false; break; }
        cableKeys.add(k);
        dst.push(ne);
      }
      if (!valid) break;
    }
    if (!valid) { changed = true; continue; }
    if (lib) {
      if (!resolveCrossCableOrientation(lib, designs, layout, { mediaId: c.mediaId, from: normFrom, to: normTo }, assignmentById)) {
        changed = true;
        continue;
      }
    }
    for (const k of cableKeys) claimedEnds.add(k);
    const endsChanged = normFrom.some((e, i) => e !== c.from[i]) || normTo.some((e, i) => e !== c.to[i]);
    if (endsChanged) changed = true;
    kept.push(endsChanged ? { ...c, from: normFrom, to: normTo } : c);
  }
  return changed ? { ...layout, crossCables: kept } : layout;
}

/** Item bought for cross-rack cables of one type and length: the DC BOM pick (length key, then type), else Generic. */
export function crossCableItem(lib: Library, layout: DcLayout, mediaId: string, pickKey: string) {
  for (const k of [pickKey, mediaId]) {
    const v = lib.variants.get(layout.bomItems?.[k] ?? '');
    if (v && v.itemId === mediaId) return v;
  }
  return lib.variants.defaultOf(mediaId);
}

function busbarPlacementSetOf(lib: Library, design: RackDesign): ReadonlySet<string> {
  const hasRack = Boolean(lib.racks.get(design.templateId));
  const ids = new Set<string>();
  for (const p of design.placements) {
    if (hasRack && isUnmountedPlacement(lib, design, p)) continue;
    const d = placedDevice(lib, design, p);
    if (d && isBusbarFedDevice(d)) ids.add(p.id);
  }
  return ids;
}

/**
 * Unwired port-attached cable legs (`portcable:<cableId>`) replaced by routed cross-rack cables on each assignment
 * (`assignmentId -> (cableId -> legCount)`). Shared by `buildDcBom` and `crossCablePowerByAssignment` so cross-rack
 * runs never double-count port-level `cableId` settings in BOM quantities or watts.
 */
function crossWiredPortUsage(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
  alreadyPruned = false,
  precomputedLengths?: Map<string, number>,
): {
  cables: Map<string, Map<string, number>>;
  plugs: Map<string, Map<string, number>>;
  busbarPlugs: Map<string, Map<string, number>>;
  sideUsage: Map<string, Map<string, PortCableSidePlugs>>;
} {
  const pruned = alreadyPruned ? layout : pruneCrossCables(designs, layout, lib);
  const cross = pruned.crossCables ?? [];
  const cablesOut = new Map<string, Map<string, number>>();
  const plugsOut = new Map<string, Map<string, number>>();
  const busbarPlugsOut = new Map<string, Map<string, number>>();
  const sideOut = new Map<string, Map<string, PortCableSidePlugs>>();
  if (!cross.length) return { cables: cablesOut, plugs: plugsOut, busbarPlugs: busbarPlugsOut, sideUsage: sideOut };
  const assignmentById = new Map<string, RackAssignment>();
  const designHasPortCables = new Map<string, boolean>();
  let anyPortCables = false;
  for (const a of pruned.assignments) {
    assignmentById.set(a.id, a);
    let has = designHasPortCables.get(a.designId);
    if (has === undefined) {
      const d = designs(a.designId);
      has = Boolean(d && designPortCableUsage(lib, d).size > 0);
      designHasPortCables.set(a.designId, has);
    }
    if (has) anyPortCables = true;
  }
  if (!anyPortCables) return { cables: cablesOut, plugs: plugsOut, busbarPlugs: busbarPlugsOut, sideUsage: sideOut };
  const lengths = precomputedLengths ?? crossPairLengths(lib, designs, pruned);
  const byAssignmentPort = new Map<string, Map<string, number>>();
  for (const c of cross) {
    if (!lengths.has(crossPairKey(c)) || !lib.cableMedia.get(c.mediaId)) continue;
    for (const e of [...c.from, ...c.to]) {
      if (!e.portRef) continue;
      const a = assignmentById.get(e.assignmentId);
      if (!a || !designHasPortCables.get(a.designId)) continue;
      let ports = byAssignmentPort.get(e.assignmentId);
      if (!ports) {
        ports = new Map<string, number>();
        byAssignmentPort.set(e.assignmentId, ports);
      }
      const pk = `${basePlacementId(e.placementId)}#${e.portRef}`;
      ports.set(pk, (ports.get(pk) ?? 0) + 1);
    }
  }
  const legCache = new Map<string, Map<string, ReturnType<typeof unwiredPortCableLegs>>>();
  const busbarSetCache = new Map<string, ReadonlySet<string>>();
  for (const [assignmentId, ports] of byAssignmentPort) {
    const a = assignmentById.get(assignmentId);
    const design = a && designs(a.designId);
    if (!a || !design) continue;
    let perDesignLegs = legCache.get(a.designId);
    if (!perDesignLegs) {
      perDesignLegs = new Map();
      legCache.set(a.designId, perDesignLegs);
    }
    let busbarIds = busbarSetCache.get(a.designId);
    if (!busbarIds) {
      busbarIds = busbarPlacementSetOf(lib, design);
      busbarSetCache.set(a.designId, busbarIds);
    }
    const byCable = new Map<string, number>();
    const byPlug = new Map<string, number>();
    const byBusbarPlug = new Map<string, number>();
    const bySide = new Map<string, PortCableSidePlugs>();
    for (const [pk, crossLegs] of ports) {
      const sep = pk.indexOf('#');
      const baseId = pk.slice(0, sep);
      let info = perDesignLegs.get(pk);
      if (info === undefined && !perDesignLegs.has(pk)) {
        info = unwiredPortCableLegs(lib, design, baseId, pk.slice(sep + 1));
        perDesignLegs.set(pk, info);
      }
      if (!info) continue;
      const replacedPlugs = Math.min(info.unwiredPlugs, crossLegs);
      const replacedCables = replacedPlugs * info.cablesPerPlug;
      if (replacedCables > 0) byCable.set(info.cableId, (byCable.get(info.cableId) ?? 0) + replacedCables);
      if (replacedPlugs > 0) {
        byPlug.set(info.cableId, (byPlug.get(info.cableId) ?? 0) + replacedPlugs);
        if (busbarIds.has(baseId)) {
          byBusbarPlug.set(info.cableId, (byBusbarPlug.get(info.cableId) ?? 0) + replacedPlugs);
        }
        let u = bySide.get(info.cableId);
        if (!u) {
          u = emptyPortCableSidePlugs();
          bySide.set(info.cableId, u);
        }
        addPortCableSideEnd(u, info.endKind, replacedPlugs);
      }
    }
    if (byCable.size) cablesOut.set(assignmentId, byCable);
    if (byPlug.size) plugsOut.set(assignmentId, byPlug);
    if (byBusbarPlug.size) busbarPlugsOut.set(assignmentId, byBusbarPlug);
    if (bySide.size) sideOut.set(assignmentId, bySide);
  }
  return { cables: cablesOut, plugs: plugsOut, busbarPlugs: busbarPlugsOut, sideUsage: sideOut };
}

export function crossWiredPortCablesByAssignment(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
): Map<string, Map<string, number>> {
  return crossWiredPortUsage(lib, designs, layout).cables;
}

export function crossWiredPortSideUsageByAssignment(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
  alreadyPruned = false,
  precomputedLengths?: Map<string, number>,
): Map<string, Map<string, PortCableSidePlugs>> {
  return crossWiredPortUsage(lib, designs, layout, alreadyPruned, precomputedLengths).sideUsage;
}

export interface CrossCablePowerDelta {
  totalW: number;
  busbarW: number;
  cordW: number;
}

/**
 * Active plug power delta (W) contributed by cross-rack cables (`AEC` / `AOC`) in each rack assignment, split between
 * DC busbar-fed endpoints (`busbarW`) and AC cord-fed endpoints (`cordW`), subtracting any port-attached cable power
 * already counted by `computeRackMetrics` on those ports.
 */
export function crossCablePowerSplitByAssignment(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
): Map<string, CrossCablePowerDelta> {
  const pruned = pruneCrossCables(designs, layout, lib);
  const cables = pruned.crossCables ?? [];
  const out = new Map<string, CrossCablePowerDelta>();
  if (!cables.length) return out;
  const lengths = crossPairLengths(lib, designs, pruned);
  const assignmentById = new Map(pruned.assignments.map((x) => [x.id, x]));
  const busbarSetCache = new Map<string, ReadonlySet<string>>();
  const isBusbarEnd = (e: CrossRackEnd): boolean => {
    const a = assignmentById.get(e.assignmentId);
    if (!a) return false;
    let set = busbarSetCache.get(a.designId);
    if (!set) {
      const d = designs(a.designId);
      set = d ? busbarPlacementSetOf(lib, d) : new Set();
      busbarSetCache.set(a.designId, set);
    }
    return set.has(basePlacementId(e.placementId));
  };
  const addDelta = (assignmentId: string, totalDeltaW: number, busbarDeltaW: number) => {
    let cur = out.get(assignmentId);
    if (!cur) {
      cur = { totalW: 0, busbarW: 0, cordW: 0 };
      out.set(assignmentId, cur);
    }
    cur.totalW += totalDeltaW;
    cur.busbarW += busbarDeltaW;
    cur.cordW = cur.totalW - cur.busbarW;
  };
  for (const c of cables) {
    const len = lengths.get(crossPairKey(c));
    if (len === undefined) continue;
    const media = lib.cableMedia.get(c.mediaId);
    if (!media) continue;
    const item = crossCableItem(lib, layout, c.mediaId, `${c.mediaId}@${len}`);
    const perEndW = cablePowerWPerEnd(item, media);
    if (!perEndW) continue;
    const addSide = (ends: CrossRackEnd[], sideCount: number) => {
      if (!ends.length) return;
      const sideEndW = (perEndW * sideCount) / ends.length;
      for (const e of ends) {
        addDelta(e.assignmentId, sideEndW, isBusbarEnd(e) ? sideEndW : 0);
      }
    };
    const orient =
      media.ends.a.count !== media.ends.b.count
        ? crossCableEndOrientation(lib, designs, pruned, c, assignmentById)
        : DEFAULT_CROSS_ORIENTATION;
    addSide(c.from, media.ends[orient.fromSide].count);
    addSide(c.to, media.ends[orient.toSide].count);
  }
  const usage = crossWiredPortUsage(lib, designs, pruned, true, lengths);
  for (const [assignmentId, byPlug] of usage.plugs) {
    const a = assignmentById.get(assignmentId);
    const design = a && designs(a.designId);
    if (!design) continue;
    const byBusbarPlug = usage.busbarPlugs.get(assignmentId);
    let subtractTotalW = 0;
    let subtractBusbarW = 0;
    for (const [cableId, plugs] of byPlug) {
      const perPlugW = cablePowerWPerEnd(bomItem(lib, design, cableId), lib.cableMedia.get(cableId));
      if (!perPlugW) continue;
      subtractTotalW += perPlugW * plugs;
      const busbarPlugs = byBusbarPlug?.get(cableId) ?? 0;
      if (busbarPlugs) subtractBusbarW += perPlugW * busbarPlugs;
    }
    if (subtractTotalW !== 0 || subtractBusbarW !== 0) {
      addDelta(assignmentId, -subtractTotalW, -subtractBusbarW);
    }
  }
  for (const [assignmentId, cur] of out) {
    if (cur.totalW === 0 && cur.busbarW === 0 && cur.cordW === 0) {
      out.delete(assignmentId);
    }
  }
  return out;
}

/**
 * Active plug power delta (W) contributed by cross-rack cables (`AEC` / `AOC`) in each rack assignment
 * (`assignmentId -> watts`), using the item picked in the DC BOM (`<mediaId>@<lengthM>`, falling back to `<mediaId>`,
 * else Generic) and subtracting any port-attached cable power already counted by `computeRackMetrics` on those ports.
 */
export function crossCablePowerByAssignment(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const [id, delta] of crossCablePowerSplitByAssignment(lib, designs, layout)) {
    if (delta.totalW !== 0) out.set(id, delta.totalW);
  }
  return out;
}

export interface TraceBundle {
  /** Run of a horizontal / vertical line shared by several traces. */
  a: Pt;
  b: Pt;
  /** Keys of the traces drawn over it. */
  keys: string[];
}

/**
 * Where traces overlap: every maximal run of the plan that two or more traces share, with the traces on it. Traces are
 * drawn on top of each other (no lanes); the bundle count is shown on the run instead.
 */
export function traceBundles(traces: { key: string; points: Pt[] }[]): TraceBundle[] {
  const r = (v: number) => Math.round(v * 1000) / 1000;
  // line -> trace key -> intervals along it
  const lines = new Map<string, { horizontal: boolean; at: number; spans: { key: string; lo: number; hi: number }[] }>();
  for (const t of traces) {
    for (let i = 1; i < t.points.length; i++) {
      const p = t.points[i - 1];
      const q = t.points[i];
      if (r(p.y) === r(q.y) && r(p.x) !== r(q.x)) {
        const k = `h${r(p.y)}`;
        const l = lines.get(k) ?? { horizontal: true, at: r(p.y), spans: [] };
        l.spans.push({ key: t.key, lo: r(Math.min(p.x, q.x)), hi: r(Math.max(p.x, q.x)) });
        lines.set(k, l);
      } else if (r(p.x) === r(q.x) && r(p.y) !== r(q.y)) {
        const k = `v${r(p.x)}`;
        const l = lines.get(k) ?? { horizontal: false, at: r(p.x), spans: [] };
        l.spans.push({ key: t.key, lo: r(Math.min(p.y, q.y)), hi: r(Math.max(p.y, q.y)) });
        lines.set(k, l);
      }
    }
  }
  const out: TraceBundle[] = [];
  for (const l of lines.values()) {
    const cuts = [...new Set(l.spans.flatMap((x) => [x.lo, x.hi]))].sort((x, y) => x - y);
    let run: { lo: number; hi: number; keys: string[] } | undefined;
    const flush = () => {
      if (run && run.keys.length > 1) {
        const pt = (v: number) => (l.horizontal ? { x: v, y: l.at } : { x: l.at, y: v });
        out.push({ a: pt(run.lo), b: pt(run.hi), keys: run.keys });
      }
      run = undefined;
    };
    for (let i = 1; i < cuts.length; i++) {
      const lo = cuts[i - 1];
      const hi = cuts[i];
      const keys = [...new Set(l.spans.filter((x) => x.lo <= lo && x.hi >= hi).map((x) => x.key))].sort();
      if (run && run.hi === lo && run.keys.join('|') === keys.join('|')) run.hi = hi;
      else { flush(); run = { lo, hi, keys }; }
    }
    flush();
  }
  return out;
}

/**
 * Estimated length (m) of every cable between a rack pair: up from each rack top (rack height at both ends), along the
 * trace's tray route in the same colo or Manhattan distance between rack centres across colos, plus slack, rounded up
 * to 0.5 m. Keyed by trace key.
 */
export function crossPairLengths(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
  plans?: FloorPlanInput,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const t of crossTraces(lib, designs, layout, plans)) {
    out.set(t.key, t.lengthM);
  }
  return out;
}

/** Warnings for cross-rack cables lacking a connected tray route across rows (within a colo) or exceeding `maxLengthM` / endpoint optical `reachM`. */
export function crossCableWarnings(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
  plans?: FloorPlanInput,
): string[] {
  const pruned = pruneCrossCables(designs, layout, lib);
  const cables = pruned.crossCables ?? [];
  if (!cables.length) return [];
  const traces = crossTraces(lib, designs, pruned, plans, true);
  const assignmentById = new Map(pruned.assignments.map((x) => [x.id, x]));
  const { rowById, coloByRowId } = buildRowMaps(pruned);
  const pairLabelCache = new Map<string, readonly [string, string]>();
  const getPairLabels = (pairKey: string): readonly [string, string] => {
    const cached = pairLabelCache.get(pairKey);
    if (cached) return cached;
    const [ia, ib] = pairKey.split('|');
    const aObj = assignmentById.get(ia);
    const bObj = assignmentById.get(ib);
    const rawA = aObj ? displayRackLabel(aObj, rowById.get(aObj.rowId), coloByRowId.get(aObj.rowId)) : ia;
    const rawB = bObj ? displayRackLabel(bObj, rowById.get(bObj.rowId), coloByRowId.get(bObj.rowId)) : ib;
    const pair: readonly [string, string] =
      rawA.localeCompare(rawB, undefined, { numeric: true }) <= 0 ? [rawA, rawB] : [rawB, rawA];
    pairLabelCache.set(pairKey, pair);
    return pair;
  };
  const lengths = new Map<string, number>();
  const out: string[] = [];
  for (const t of traces) {
    lengths.set(t.key, t.lengthM);
    if (t.unrouted) {
      const [aLabel, bLabel] = getPairLabels(t.key);
      out.push(`${aLabel} ↔ ${bLabel}: no connected data tray route (${t.cables} cable${t.cables === 1 ? '' : 's'}, ${t.lengthM} m direct fallback)`);
    }
  }
  const byGroup = new Map<string, { pairKey: string; mediaName: string; len: number; detail: string; count: number }>();
  const addWarn = (gk: string, pairKey: string, mediaName: string, len: number, detail: string) => {
    const existing = byGroup.get(gk);
    if (existing) existing.count += 1;
    else byGroup.set(gk, { pairKey, mediaName, len, detail, count: 1 });
  };
  for (const c of cables) {
    const media = lib.cableMedia.get(c.mediaId);
    if (!media) continue;
    const pairKey = crossPairKey(c);
    const len = lengths.get(pairKey);
    if (len === undefined) continue;
    if (media.maxLengthM && len > media.maxLengthM) {
      addWarn(`${pairKey}\0max\0${media.id}`, pairKey, media.name, len, `exceeds max ${media.maxLengthM} m`);
    }
    if (!isDirectAttach(media.type) && media.type !== 'power') {
      const reachLim = crossEndsReachLimit(lib, designs, pruned, [...c.from, ...c.to], assignmentById);
      if (reachLim && len > reachLim.reachM) {
        addWarn(
          `${pairKey}\0reach\0${media.id}\0${reachLim.opticName}\0${reachLim.reachM}`,
          pairKey,
          media.name,
          len,
          `exceeds ${reachLim.opticName} max reach ${reachLim.reachM} m`,
        );
      }
    }
  }
  for (const g of byGroup.values()) {
    const [aLabel, bLabel] = getPairLabels(g.pairKey);
    const prefix = g.count > 1 ? `${g.count}× ${g.mediaName}` : g.mediaName;
    out.push(`${aLabel} ↔ ${bLabel}: ${prefix} length ${g.len} m ${g.detail}`);
  }
  return out;
}

/** Pair key of a cross-rack cable (same as its trace). */
export const crossPairKey = (c: CrossRackCable) => [c.from[0]?.assignmentId, c.to[0]?.assignmentId].sort().join('|');

export interface ColoPairTrace {
  /** Ordered pair key `<coloA.id>|<coloB.id>`. */
  key: string;
  a: Colo;
  b: Colo;
  /** Polyline points in DC plan coordinates (mm). */
  points: Pt[];
  cables: number;
  fibers: number;
  rackPairs: number;
  minLengthM: number;
  maxLengthM: number;
  hasOverLength?: boolean;
}

function segmentHitsBoxInterior(p0: Pt, p1: Pt, box: Box): boolean {
  const xMin = box.x + 1;
  const xMax = box.x + box.widthMm - 1;
  const yMin = box.y + 1;
  const yMax = box.y + box.depthMm - 1;
  if (xMin >= xMax || yMin >= yMax) return false;
  const dx = p1.x - p0.x;
  const dy = p1.y - p0.y;
  let t0 = 0;
  let t1 = 1;
  const checks: readonly [number, number][] = [
    [-dx, p0.x - xMin],
    [dx, xMax - p0.x],
    [-dy, p0.y - yMin],
    [dy, yMax - p0.y],
  ];
  for (const [p, q] of checks) {
    if (Math.abs(p) < 1e-9) {
      if (q < 0) return false;
      continue;
    }
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
  }
  return t0 <= t1;
}

function routeColoPairPoints(a: Colo, b: Colo, allColos: readonly Colo[], detourSlot: { count: number }): Pt[] {
  const boxA: Box = { x: a.x, y: a.y, widthMm: a.room.widthMm, depthMm: a.room.depthMm };
  const boxB: Box = { x: b.x, y: b.y, widthMm: b.room.widthMm, depthMm: b.room.depthMm };
  const centerA: Pt = { x: boxA.x + boxA.widthMm / 2, y: boxA.y + boxA.depthMm / 2 };
  const centerB: Pt = { x: boxB.x + boxB.widthMm / 2, y: boxB.y + boxB.depthMm / 2 };
  const direct = clipStart(clipStart([centerA, centerB], boxA).reverse(), boxB).reverse();
  const p0 = direct[0] ?? centerA;
  const p1 = direct[direct.length - 1] ?? centerB;
  const blocked = allColos.some(
    (other) =>
      other.id !== a.id &&
      other.id !== b.id &&
      segmentHitsBoxInterior(p0, p1, { x: other.x, y: other.y, widthMm: other.room.widthMm, depthMm: other.room.depthMm }),
  );
  if (!blocked) return [p0, p1];

  const lane = detourSlot.count++;
  if (Math.abs(centerB.x - centerA.x) >= Math.abs(centerB.y - centerA.y)) {
    const xLo = Math.min(boxA.x, boxB.x);
    const xHi = Math.max(boxA.x + boxA.widthMm, boxB.x + boxB.widthMm);
    let minY = Math.min(boxA.y, boxB.y);
    for (const c of allColos) {
      if (c.x < xHi && c.x + c.room.widthMm > xLo && c.y < minY) minY = c.y;
    }
    const corridorY = minY - 900 - lane * 550;
    return [
      { x: centerA.x, y: boxA.y },
      { x: centerA.x, y: corridorY },
      { x: centerB.x, y: corridorY },
      { x: centerB.x, y: boxB.y },
    ];
  }
  const yLo = Math.min(boxA.y, boxB.y);
  const yHi = Math.max(boxA.y + boxA.depthMm, boxB.y + boxB.depthMm);
  let minX = Math.min(boxA.x, boxB.x);
  for (const c of allColos) {
    if (c.y < yHi && c.y + c.room.depthMm > yLo && c.x < minX) minX = c.x;
  }
  const corridorX = minX - 900 - lane * 550;
  return [
    { x: boxA.x, y: centerA.y },
    { x: corridorX, y: centerA.y },
    { x: corridorX, y: centerB.y },
    { x: boxB.x, y: centerB.y },
  ];
}

/**
 * Aggregated cross-colo cable lines for the DC plan: one `ColoPairTrace` per colo pair that has at least one valid
 * cross-colo cable between racks in the two colos.
 */
export function coloPairTraces(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
  plans?: FloorPlanInput,
): ColoPairTrace[] {
  if (layout.colos.length < 2 || !layout.crossCables?.length) return [];
  const traces = crossTraces(lib, designs, layout, plans);
  const crossColo = traces.filter((t) => t.coloId === undefined);
  if (!crossColo.length) return [];

  const { coloByRowId } = buildRowMaps(layout);
  const coloIndex = new Map(layout.colos.map((c, idx) => [c.id, idx]));
  const byPair = new Map<string, Omit<ColoPairTrace, 'points'>>();

  for (const t of crossColo) {
    const ca = coloByRowId.get(t.a.rowId);
    const cb = coloByRowId.get(t.b.rowId);
    if (!ca || !cb || ca.id === cb.id) continue;
    const [first, second] = (coloIndex.get(ca.id) ?? 0) <= (coloIndex.get(cb.id) ?? 0) ? [ca, cb] : [cb, ca];
    const key = `${first.id}|${second.id}`;
    let cur = byPair.get(key);
    if (!cur) {
      cur = {
        key,
        a: first,
        b: second,
        cables: 0,
        fibers: 0,
        rackPairs: 0,
        minLengthM: t.lengthM,
        maxLengthM: t.lengthM,
      };
      byPair.set(key, cur);
    }
    cur.cables += t.cables;
    cur.fibers += t.fibers;
    cur.rackPairs += 1;
    if (t.lengthM < cur.minLengthM) cur.minLengthM = t.lengthM;
    if (t.lengthM > cur.maxLengthM) cur.maxLengthM = t.lengthM;
    if (t.hasOverLength) cur.hasOverLength = true;
  }

  const detourSlot = { count: 0 };
  return [...byPair.values()].map((entry) => ({
    ...entry,
    points: routeColoPairPoints(entry.a, entry.b, layout.colos, detourSlot),
  }));
}
