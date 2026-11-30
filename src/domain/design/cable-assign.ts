import type { Library } from '../library/library';
import type { PortFace } from '../device/types';
import { cableGroupsOnFace, findGroup, formatPortRef, PSU_GROUP_ID } from '../device/ports';
import { endpointLegs } from './connectors';
import { canonicalEndpoint, crossRackKeys, endpointKey, hasLiveRunEndpoints, isEndpointPortPresent, resolvedPortLegs } from './cross-rack';
import { isUnmountedPlacement } from './placement';
import { placedDevice } from './sizing';
import { estimateLengthM } from './cabling';
import type { CableEndpoint, CableRoute, CableRun, Placement, RackDesign } from './types';
import type { CableMedia } from '../optics/types';
import { connectorsMate, genderFits } from '../optics/connectors';
import { isDirectAttach } from '../optics/cable-types';
import { directAttachEndFits, fiberTypeFor } from '../ports/optic-match';
import type { PortLeg } from '../ports/legs';

export { endpointKey };

/** Device face whose ports are seen from rack face `face`: a rear-mounted device shows its rear ports at the front. */
export function deviceFaceSeenFrom(placement: Placement, face: PortFace): PortFace {
  if (placement.mount.kind === 'rack' && placement.mount.face === 'rear') return face === 'front' ? 'rear' : 'front';
  return face;
}

/** Every cable connector (leg) of a placement visible from a rack face, in faceplate order. Ports without a cable connector give one port-level endpoint. */
export function placementConnectors(lib: Library, design: RackDesign, placement: Placement, face: PortFace): CableEndpoint[] {
  const device = lib.devices.get(placement.deviceId);
  if (!device) return [];
  const out: CableEndpoint[] = [];
  for (const g of cableGroupsOnFace(device, deviceFaceSeenFrom(placement, face))) {
    for (let i = 1; i <= g.count; i++) {
      const portRef = formatPortRef({ groupId: g.id, index: i });
      const legs = endpointLegs(lib, design, placement.id, portRef);
      if (!legs) out.push({ placementId: placement.id, portRef });
      else for (let c = 1; c <= legs.count; c++) out.push({ placementId: placement.id, portRef, connector: c });
    }
  }
  return out;
}

/** endpointKey -> run id for every connector already used by a run. */
export function usedConnectors(design: RackDesign, lib?: Library): Map<string, string> {
  const used = new Map<string, string>();
  for (const c of design.cables) {
    if (lib && !hasLiveRunEndpoints(lib, design, c)) continue;
    for (const ep of [...c.from, ...c.to]) {
      if (!ep.portRef) continue;
      if (lib && !isEndpointPortPresent(lib, design, ep)) continue;
      used.set(endpointKey(lib ? canonicalEndpoint(lib, design, ep) : ep), c.id);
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

  const fitsAny = (cand: { a: CableEndpoint[]; b: CableEndpoint[] }) =>
    cand.a.length > 0 &&
    cand.b.length > 0 &&
    !!lib &&
    !!design &&
    applicableCables(lib, design, cand.a, cand.b).length > 0;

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

  const placementById = design ? new Map(design.placements.map((p) => [p.id, p])) : undefined;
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
    if (fitsAny(cand)) return cand;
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
    if (fitsAny(eqCand) || traitCandidates.length === 0) return eqCand;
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
      if (fitsAny(cand)) return cand;
    }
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
  if (a.length === 0 || b.length === 0) return { runs: [], error: 'Select connectors on both ends' };
  const na = media.ends.a.count;
  const nb = media.ends.b.count;
  if (a.length % na !== 0) return { runs: [], error: `${a.length} A connectors is not a multiple of ${na} (cable A end)` };
  if (b.length % nb !== 0) return { runs: [], error: `${b.length} B connectors is not a multiple of ${nb} (cable B end)` };
  if (a.length / na !== b.length / nb) {
    return { runs: [], error: `${a.length / na} cable(s) on A but ${b.length / nb} on B` };
  }
  const normA = a.map((e) => canonicalEndpoint(lib, design, e));
  const normB = b.map((e) => canonicalEndpoint(lib, design, e));
  if (lib.racks.get(design.templateId)) {
    const placementById = new Map(design.placements.map((p) => [p.id, p]));
    const unmountedEnd = [...normA, ...normB].find((e) => {
      const p = placementById.get(e.placementId);
      return !p || isUnmountedPlacement(lib, design, p);
    });
    if (unmountedEnd) {
      const p = placementById.get(unmountedEnd.placementId);
      return { runs: [], error: `${p?.label ?? unmountedEnd.placementId} is unmounted` };
    }
  }
  const used = usedConnectors(design, lib);
  const taken = [...normA, ...normB].find((e) => used.has(endpointKey(e)));
  if (taken) return { runs: [], error: `${taken.portRef}${taken.connector ? `.${taken.connector}` : ''} is already connected` };
  const cross = crossRackKeys(design, lib);
  const out = [...normA, ...normB].find((e) => cross.has(endpointKey(e)));
  if (out) return { runs: [], error: `${out.portRef}${out.connector ? `.${out.connector}` : ''} is a cross-rack port` };
  const runs: Omit<CableRun, 'id'>[] = [];
  for (let i = 0; i < normA.length / na; i++) {
    const from = normA.slice(i * na, i * na + na);
    const to = normB.slice(i * nb, i * nb + nb);
    const side = route === 'auto' ? shorterRoute(lib, design, from, to) : route;
    runs.push({ from, to, route: side, mediaId, quantity: 1 });
  }
  return { runs };
}

/** Leg of an endpoint (the physical connector and what runs on it). */
export function endpointLeg(lib: Library, design: RackDesign, ep: CableEndpoint): PortLeg | undefined {
  const legs = resolvedPortLegs(lib, design, ep.placementId, ep.portRef);
  return legs ? (ep.connector ? legs[ep.connector - 1] : legs[0]) : undefined;
}

/** True when a cable end fits a leg: connector/cage mates; fiber type matches the reach; direct-attach per-plug speed matches. */
export function endFits(media: CableMedia, side: 'a' | 'b', leg: PortLeg | undefined): boolean {
  if (!leg) return false;
  const end = media.ends[side];
  if (!genderFits(end.gender, leg.cableGender, end.connector)) return false;
  if (isDirectAttach(media.type)) return directAttachEndFits(media, side, leg.connector, leg.portGbps);
  if (!connectorsMate(end.connector, leg.connector)) return false;
  const fiber = fiberTypeFor(leg.reach);
  return (!fiber || !media.type.startsWith('fiber') || media.type === fiber)
    && (!leg.fiberType || !media.type.startsWith('fiber') || media.type === leg.fiberType);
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
  if (fits(a, b)) {
    const p = planAssignments(lib, design, a, b, mediaId, route);
    if (!p.error || !fits(b, a)) return p;
  }
  if (fits(b, a)) {
    const p = planAssignments(lib, design, b, a, mediaId, route);
    return { ...p, reversed: true };
  }
  return { runs: [], error: `${media.name} does not fit the selected connectors` };
}

/** Cables that can be assigned over the selection (all cables when nothing is selected). */
export function applicableCables(lib: Library, design: RackDesign, a: CableEndpoint[], b: CableEndpoint[]): CableMedia[] {
  const all = lib.cableMedia.items();
  if (a.length === 0 && b.length === 0) return all;
  // One end selected so far (e.g. a PSU inlet): cables with an end that fits it, so the list never goes empty
  // before the other end is picked.
  if (a.length === 0 || b.length === 0) {
    const legs = [...a, ...b].map((e) => endpointLeg(lib, design, e));
    return all.filter((m) => (['a', 'b'] as const).some((s) => legs.every((l) => endFits(m, s, l))));
  }
  return all.filter((m) => !planCable(lib, design, a, b, m.id, 'left').error);
}

function shorterRoute(lib: Library, design: RackDesign, from: CableEndpoint[], to: CableEndpoint[]): CableRoute {
  const l = estimateLengthM(lib, design, { from, to, route: 'left' }) ?? Infinity;
  const r = estimateLengthM(lib, design, { from, to, route: 'right' }) ?? Infinity;
  return r < l ? 'right' : 'left';
}
