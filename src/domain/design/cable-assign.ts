import type { Library } from '../library/library';
import type { PortFace } from '../device/types';
import { cableGroupsOnFace, findGroup, formatPortRef, PSU_GROUP_ID } from '../device/ports';
import { onFace } from '../rack/side-elements';
import { endpointLegs } from './connectors';
import { canonicalEndpoint, crossRackKeys, endpointKey, hasLiveRunEndpoints, isEndpointPortPresent, resolvedPortLegs } from './cross-rack';
import { expandPlacements, isUnmountedPlacementInstance, placementInstanceLabel } from './placement';
import { placedDevice } from './sizing';
import { compatibleCableAssemblies, estimateLengthM } from './cabling';
import { memoByDesign } from './memo';
import type { CableEndpoint, CableRoute, CableRun, Placement, RackDesign } from './types';
import type { CableMedia } from '../optics/types';
import { endFits, type PortLeg } from '../ports/legs';

export { endFits, endpointKey };

const BOTH_PORT_FACES: readonly PortFace[] = ['front', 'rear'];
const FRONT_ONLY_FACES: readonly PortFace[] = ['front'];
const REAR_ONLY_FACES: readonly PortFace[] = ['rear'];
const NO_PORT_FACES: readonly PortFace[] = [];

/** Device face whose ports are seen from rack face `face`: a rear-mounted device shows its rear ports at the front. */
export function deviceFaceSeenFrom(placement: Placement, face: PortFace): PortFace {
  if (placement.mount.kind === 'rack' && placement.mount.face === 'rear') return face === 'front' ? 'rear' : 'front';
  return face;
}

/**
 * Device face(s) whose cable port groups are exposed on rack face `face`:
 * - Rack-mounted device: `[deviceFaceSeenFrom(placement, face)]` (rear-mounted flips front/rear).
 * - Side-mounted device in a `Front + rear` (`faces: 'both'`) side element: `[face]`.
 * - Side-mounted device in a single-face (`faces: 'front' | 'rear'`) side element: `['front', 'rear']` on that face,
 *   and `[]` on the opposite face where the side element does not exist.
 */
export function placementGroupFacesOnRackFace(
  lib: Library,
  design: RackDesign,
  placement: Placement,
  face: PortFace,
): readonly PortFace[] {
  if (placement.mount.kind === 'side') {
    const rack = lib.racks.get(design.templateId);
    if (!rack) return face === 'front' ? FRONT_ONLY_FACES : REAR_ONLY_FACES;
    const mount = placement.mount;
    const el = rack.sideElements.find((e) => e.id === mount.elementId);
    if (!el || !onFace(el, face)) return NO_PORT_FACES;
    return el.faces === 'both' ? (face === 'front' ? FRONT_ONLY_FACES : REAR_ONLY_FACES) : BOTH_PORT_FACES;
  }
  return deviceFaceSeenFrom(placement, face) === 'front' ? FRONT_ONLY_FACES : REAR_ONLY_FACES;
}

/** Every cable connector (leg) of a placement visible from a rack face, in faceplate order. Ports without a cable connector give one port-level endpoint. */
export function placementConnectors(lib: Library, design: RackDesign, placement: Placement, face: PortFace): CableEndpoint[] {
  const device = lib.devices.get(placement.deviceId);
  if (!device) return [];
  const out: CableEndpoint[] = [];
  for (const df of placementGroupFacesOnRackFace(lib, design, placement, face)) {
    for (const g of cableGroupsOnFace(device, df)) {
      for (let i = 1; i <= g.count; i++) {
        const portRef = formatPortRef({ groupId: g.id, index: i });
        const legs = endpointLegs(lib, design, placement.id, portRef);
        if (!legs) out.push({ placementId: placement.id, portRef });
        else for (let c = 1; c <= legs.count; c++) out.push({ placementId: placement.id, portRef, connector: c });
      }
    }
  }
  return out;
}

const usedConnectorsByDesign = memoByDesign((lib: Library, design: RackDesign): Map<string, string> => {
  const used = new Map<string, string>();
  let unboundRunIds: Set<string> | undefined;
  for (const c of design.cables) {
    if (!hasLiveRunEndpoints(lib, design, c)) continue;
    for (const ep of [...c.from, ...c.to]) {
      if (!ep.portRef) {
        (unboundRunIds ??= new Set()).add(c.id);
        continue;
      }
      if (!isEndpointPortPresent(lib, design, ep)) continue;
      used.set(endpointKey(canonicalEndpoint(lib, design, ep)), c.id);
    }
  }
  if (unboundRunIds) {
    for (const asm of compatibleCableAssemblies(lib, design)) {
      if (!unboundRunIds.has(asm.runId)) continue;
      for (const ep of [...asm.from, ...asm.to]) {
        if (!ep.portRef || !isEndpointPortPresent(lib, design, ep)) continue;
        const k = endpointKey(canonicalEndpoint(lib, design, ep));
        if (!used.has(k)) used.set(k, asm.runId);
      }
    }
  }
  return used;
});

/** endpointKey -> run id for every connector already used by a run (including resolved `Port: any` assemblies when `lib` is supplied). */
export function usedConnectors(design: RackDesign, lib?: Library): Map<string, string> {
  if (lib) return usedConnectorsByDesign(lib, design);
  const used = new Map<string, string>();
  for (const c of design.cables) {
    for (const ep of [...c.from, ...c.to]) {
      if (!ep.portRef) continue;
      used.set(endpointKey(ep), c.id);
    }
  }
  return used;
}

/**
 * Splits a connector selection into A and B ends, grouping each placement's selected connectors in first-seen
 * placement order:
 * - 1 placement: split in halves (first half A).
 * - 2 placements: first placement A, second placement B.
 * - >= 3 placements: partitions into two sides by uniform semantic trait (port role, connector, device category,
 *   deviceId, or port group) or clean contiguous placement cuts (`|A| === |B|`, `1 vs K-1`, `K-1 vs 1`, etc.),
 *   preferring splits for which at least one cable in `lib` fits.
 */
export function splitSelection(
  selection: CableEndpoint[],
  lib?: Library,
  design?: RackDesign,
): { a: CableEndpoint[]; b: CableEndpoint[] } {
  if (selection.length === 0) return { a: [], b: [] };

  const order: string[] = [];
  const byPlacement = new Map<string, CableEndpoint[]>();
  for (const ep of selection) {
    let list = byPlacement.get(ep.placementId);
    if (!list) {
      list = [];
      byPlacement.set(ep.placementId, list);
      order.push(ep.placementId);
    }
    list.push(ep);
  }

  if (order.length === 1) {
    const half = Math.ceil(selection.length / 2);
    return { a: selection.slice(0, half), b: selection.slice(half) };
  }
  if (order.length === 2) {
    return {
      a: byPlacement.get(order[0])!,
      b: byPlacement.get(order[1])!,
    };
  }

  const partitionByIds = (aSet: ReadonlySet<string>) => ({
    a: order.filter((id) => aSet.has(id)).flatMap((id) => byPlacement.get(id)!),
    b: order.filter((id) => !aSet.has(id)).flatMap((id) => byPlacement.get(id)!),
  });

  const hasPhysicallyFittingCable = (cand: { a: CableEndpoint[]; b: CableEndpoint[] }) =>
    cand.a.length > 0 &&
    cand.b.length > 0 &&
    !!lib &&
    !!design &&
    applicableCables(lib, design, cand.a, cand.b).length > 0;

  const hasCleanCablePlan = (cand: { a: CableEndpoint[]; b: CableEndpoint[] }) =>
    hasPhysicallyFittingCable(cand) &&
    lib!.cableMedia.items().some((m) => !planCable(lib!, design!, cand.a, cand.b, m.id, 'left').error);

  const uniformOf = (eps: CableEndpoint[], fn: (ep: CableEndpoint) => string | undefined): string | undefined => {
    const vals = new Set<string>();
    for (const ep of eps) {
      const v = fn(ep);
      if (!v) return undefined;
      vals.add(v);
      if (vals.size > 1) return undefined;
    }
    return [...vals][0];
  };

  const twoWayByTrait = (traitOf: (pid: string, eps: CableEndpoint[]) => string | undefined) => {
    const traits = new Map<string, string>();
    for (const pid of order) {
      const t = traitOf(pid, byPlacement.get(pid)!);
      if (!t) return undefined;
      traits.set(pid, t);
    }
    const distinct = new Set(traits.values());
    if (distinct.size !== 2) return undefined;
    const firstTrait = traits.get(order[0])!;
    return partitionByIds(new Set(order.filter((pid) => traits.get(pid) === firstTrait)));
  };

  const placementById = design
    ? new Map((lib ? expandPlacements(lib, design) : design.placements).map((p) => [p.id, p]))
    : undefined;
  const traitCandidates: { a: CableEndpoint[]; b: CableEndpoint[] }[] = [];
  if (lib && design && placementById) {
    const byRole = twoWayByTrait((pid, eps) => {
      const p = placementById.get(pid);
      const dev = p ? placedDevice(lib, design, p) : undefined;
      return uniformOf(eps, (ep) => {
        const gid = ep.portRef.split('/')[0];
        if (gid === PSU_GROUP_ID) return 'inlet';
        return dev ? findGroup(dev, gid)?.role : undefined;
      });
    });
    if (byRole) traitCandidates.push(byRole);

    const byConnector = twoWayByTrait((_pid, eps) =>
      uniformOf(eps, (ep) => endpointLeg(lib, design, ep)?.connector),
    );
    if (byConnector) traitCandidates.push(byConnector);

    const byCategory = twoWayByTrait((pid) => {
      const p = placementById.get(pid);
      return p ? lib.devices.get(p.deviceId)?.category : undefined;
    });
    if (byCategory) traitCandidates.push(byCategory);

    const byDeviceId = twoWayByTrait((pid) => placementById.get(pid)?.deviceId);
    if (byDeviceId) traitCandidates.push(byDeviceId);
  } else {
    const byPortGroup = twoWayByTrait((_pid, eps) =>
      uniformOf(eps, (ep) => ep.portRef.split('/')[0]),
    );
    if (byPortGroup) traitCandidates.push(byPortGroup);
  }

  for (const cand of traitCandidates) {
    if (hasCleanCablePlan(cand)) return cand;
  }

  const distinctDeviceIds = placementById
    ? new Set(order.map((pid) => placementById.get(pid)?.deviceId).filter((id): id is string => !!id))
    : undefined;
  const isCleanCut = (m: number) => {
    if (!placementById || !distinctDeviceIds || distinctDeviceIds.size < 2) return true;
    const aDevs = new Set(order.slice(0, m).map((pid) => placementById.get(pid)?.deviceId));
    return order.slice(m).every((pid) => !aDevs.has(placementById.get(pid)?.deviceId));
  };

  const total = selection.length;
  const contiguousCut = (m: number) => partitionByIds(new Set(order.slice(0, m)));
  const cutIndices = Array.from({ length: order.length - 1 }, (_, i) => i + 1);
  let prefixCount = 0;
  const prefixCounts = new Map<number, number>();
  for (let m = 1; m < order.length; m++) {
    prefixCount += byPlacement.get(order[m - 1])!.length;
    prefixCounts.set(m, prefixCount);
  }

  const equalCut = cutIndices.find((m) => prefixCounts.get(m)! * 2 === total && isCleanCut(m));
  if (equalCut !== undefined) {
    const eqCand = contiguousCut(equalCut);
    if (hasCleanCablePlan(eqCand) || traitCandidates.length === 0) return eqCand;
  }

  if (lib && design) {
    const rankedCuts = cutIndices
      .filter(isCleanCut)
      .sort((x, y) => {
        const score = (m: number) => (m === 1 || m === order.length - 1 ? 0 : Math.abs(prefixCounts.get(m)! * 2 - total));
        return score(x) - score(y);
      });
    for (const m of rankedCuts) {
      const cand = contiguousCut(m);
      if (hasCleanCablePlan(cand)) return cand;
    }
  }

  for (const cand of traitCandidates) {
    if (hasPhysicallyFittingCable(cand)) return cand;
  }
  if (traitCandidates.length > 0) return traitCandidates[0];
  const anyEqualCut = cutIndices.find((m) => prefixCounts.get(m)! * 2 === total);
  if (anyEqualCut !== undefined) return contiguousCut(anyEqualCut);
  return contiguousCut(Math.ceil(order.length / 2));
}

export interface AssignmentPlan {
  runs: Omit<CableRun, 'id'>[];
  error?: string;
}

function planOrientedAssignments(
  lib: Library,
  design: RackDesign,
  fromEnds: CableEndpoint[],
  toEnds: CableEndpoint[],
  media: CableMedia,
  route: CableRoute | 'auto',
  fromLabel: 'A' | 'B',
  toLabel: 'A' | 'B',
): AssignmentPlan {
  if (fromEnds.length === 0 || toEnds.length === 0) return { runs: [], error: 'Select connectors on both ends' };
  const normFrom = fromEnds.map((e) => canonicalEndpoint(lib, design, e));
  const normTo = toEnds.map((e) => canonicalEndpoint(lib, design, e));
  const uiOrdered = fromLabel === 'A' ? [...normFrom, ...normTo] : [...normTo, ...normFrom];
  if (lib.racks.get(design.templateId)) {
    const unmountedEnd = uiOrdered.find((e) => isUnmountedPlacementInstance(lib, design, e.placementId));
    if (unmountedEnd) {
      const lbl = placementInstanceLabel(design, unmountedEnd.placementId);
      return { runs: [], error: `${lbl ?? unmountedEnd.placementId} is unmounted` };
    }
  }
  const used = usedConnectors(design, lib);
  const taken = uiOrdered.find((e) => used.has(endpointKey(e)));
  if (taken) return { runs: [], error: `${taken.portRef}${taken.connector ? `.${taken.connector}` : ''} is already connected` };
  const cross = crossRackKeys(design, lib);
  const out = uiOrdered.find((e) => cross.has(endpointKey(e)));
  if (out) return { runs: [], error: `${out.portRef}${out.connector ? `.${out.connector}` : ''} is a cross-rack port` };
  const na = media.ends.a.count;
  const nb = media.ends.b.count;
  if (fromEnds.length % na !== 0) {
    return { runs: [], error: `${fromEnds.length} ${fromLabel} connectors is not a multiple of ${na} (cable A end)` };
  }
  if (toEnds.length % nb !== 0) {
    return { runs: [], error: `${toEnds.length} ${toLabel} connectors is not a multiple of ${nb} (cable B end)` };
  }
  if (fromEnds.length / na !== toEnds.length / nb) {
    const aCables = fromLabel === 'A' ? fromEnds.length / na : toEnds.length / nb;
    const bCables = fromLabel === 'A' ? toEnds.length / nb : fromEnds.length / na;
    return { runs: [], error: `${aCables} cable(s) on A but ${bCables} on B` };
  }
  const runs: Omit<CableRun, 'id'>[] = [];
  for (let i = 0; i < normFrom.length / na; i++) {
    const from = normFrom.slice(i * na, i * na + na);
    const to = normTo.slice(i * nb, i * nb + nb);
    const side = route === 'auto' ? shorterRoute(lib, design, from, to) : route;
    runs.push({ from, to, route: side, mediaId: media.id, quantity: 1 });
  }
  return { runs };
}

/**
 * Repeats one cable over the selected connectors: A ends taken `ends.a.count` at a time, B ends
 * `ends.b.count` at a time, paired in order (A1..A10 + B1..B10 with a duplex cable = 10 runs).
 * Route `auto` picks the side giving the shorter estimate per run.
 */
export function planAssignments(
  lib: Library, design: RackDesign, a: CableEndpoint[], b: CableEndpoint[], mediaId: string, route: CableRoute | 'auto',
): AssignmentPlan {
  const media = lib.cableMedia.get(mediaId);
  if (!media) return { runs: [], error: 'Pick a cable' };
  return planOrientedAssignments(lib, design, a, b, media, route, 'A', 'B');
}

/** Leg of an endpoint (the physical connector and what runs on it). */
export function endpointLeg(lib: Library, design: RackDesign, ep: CableEndpoint): PortLeg | undefined {
  const legs = resolvedPortLegs(lib, design, ep.placementId, ep.portRef);
  return legs ? (ep.connector ? legs[ep.connector - 1] : legs[0]) : undefined;
}

export interface CablePlan extends AssignmentPlan {
  /** True when the cable runs B→A over the selection (its A end on the selection's B side). */
  reversed?: boolean;
}

/**
 * Plan for one cable over the selection: tried as A→B, then reversed (e.g. an MPO→4xLC breakout selected
 * LC side first). Errors when the cable's ends do not fit the selected connectors.
 */
export function planCable(lib: Library, design: RackDesign, a: CableEndpoint[], b: CableEndpoint[], mediaId: string, route: CableRoute | 'auto'): CablePlan {
  const media = lib.cableMedia.get(mediaId);
  if (!media) return { runs: [], error: 'Pick a cable' };
  const fits = (x: CableEndpoint[], y: CableEndpoint[]) =>
    x.every((e) => endFits(media, 'a', endpointLeg(lib, design, e))) && y.every((e) => endFits(media, 'b', endpointLeg(lib, design, e)));
  const fitsForward = fits(a, b);
  const fitsReverse = fits(b, a);
  if (fitsForward) {
    const p = planOrientedAssignments(lib, design, a, b, media, route, 'A', 'B');
    if (!p.error || !fitsReverse) return p;
    const rev = planOrientedAssignments(lib, design, b, a, media, route, 'B', 'A');
    if (!rev.error) return { ...rev, reversed: true };
    return p;
  }
  if (fitsReverse) {
    const rev = planOrientedAssignments(lib, design, b, a, media, route, 'B', 'A');
    return { ...rev, reversed: true };
  }
  return { runs: [], error: `${media.name} does not fit the selected connectors` };
}

/**
 * Cables whose physical ends fit the selected connectors (all cables when nothing is selected).
 * Keeps physically compatible cables selectable even when `planCable` rejects the assignment due to
 * count/fanout mismatch, an already-connected port, or a cross-rack port so the UI can surface `plan.error`.
 */
export function applicableCables(lib: Library, design: RackDesign, a: CableEndpoint[], b: CableEndpoint[]): CableMedia[] {
  const all = lib.cableMedia.items();
  if (a.length === 0 && b.length === 0) return all;
  if (
    lib.racks.get(design.templateId) &&
    [...a, ...b].some((e) => isUnmountedPlacementInstance(lib, design, e.placementId))
  ) {
    return [];
  }
  // One end selected so far (e.g. a PSU inlet): cables with an end that fits it, so the list never goes empty
  // before the other end is picked.
  if (a.length === 0 || b.length === 0) {
    const legs = [...a, ...b].map((e) => endpointLeg(lib, design, e));
    return all.filter((m) => (['a', 'b'] as const).some((s) => legs.every((l) => endFits(m, s, l))));
  }
  const legsA = a.map((e) => endpointLeg(lib, design, e));
  const legsB = b.map((e) => endpointLeg(lib, design, e));
  return all.filter(
    (m) =>
      (legsA.every((l) => endFits(m, 'a', l)) && legsB.every((l) => endFits(m, 'b', l))) ||
      (legsB.every((l) => endFits(m, 'a', l)) && legsA.every((l) => endFits(m, 'b', l))),
  );
}

/**
 * Picks the active cable in a cabling picker: honors an explicit user `mediaId` when it remains in `cables`,
 * prefers in-length candidates when `withinLength` is supplied, and when auto-picking across two selected sides
 * prefers a 1:1 cable that plans cleanly, then any cable that plans cleanly, then a 1:1 cable (so alphabetical
 * multi-connector shuffles or short direct-attach cables do not shadow fitting patch/optical cords).
 */
export function pickDefaultCable<P extends { error?: string }>(
  cables: readonly CableMedia[],
  mediaId: string,
  bothSidesSelected: boolean,
  planOf: (m: CableMedia) => P,
  withinLength?: (m: CableMedia) => boolean,
): CableMedia | undefined {
  if (mediaId) {
    const explicit = cables.find((c) => c.id === mediaId);
    if (explicit) return explicit;
  }
  const fitsLen = withinLength ?? (() => true);
  if (!bothSidesSelected) return cables.find(fitsLen) ?? cables[0];
  const isOneToOne = (c: CableMedia) => c.ends.a.count === 1 && c.ends.b.count === 1;
  return (
    cables.find((c) => isOneToOne(c) && fitsLen(c) && !planOf(c).error) ??
    cables.find((c) => fitsLen(c) && !planOf(c).error) ??
    cables.find((c) => isOneToOne(c) && !planOf(c).error) ??
    cables.find((c) => !planOf(c).error) ??
    cables.find((c) => isOneToOne(c) && fitsLen(c)) ??
    cables.find(isOneToOne) ??
    cables.find(fitsLen) ??
    cables[0]
  );
}

function shorterRoute(lib: Library, design: RackDesign, from: CableEndpoint[], to: CableEndpoint[]): CableRoute {
  const l = estimateLengthM(lib, design, { from, to, route: 'left' }) ?? Infinity;
  const r = estimateLengthM(lib, design, { from, to, route: 'right' }) ?? Infinity;
  return r < l ? 'right' : 'left';
}
