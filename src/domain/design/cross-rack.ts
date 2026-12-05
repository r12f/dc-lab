import type { Library } from '../library/library';
import { isRepeatable } from '../device/categories';
import { findGroup, parsePortRef } from '../device/ports';
import { pruneGroupSettingsMap, prunePortSettingsMap, validPortGroupCounts, validPortGroups } from '../device/port-settings';
import { portLegs, type PortLeg } from '../ports/legs';
import { compatibleCableAssemblies } from './cabling';
import { trimCableRunForMedia } from './connectors';
import type { CableEndpoint, CableRun, Placement, RackDesign } from './types';
import { resolvePlacedPort } from './optics';
import { findPlacementInstance, isUnmountedPlacementInstance, placementInstanceLabel } from './placement';
import { placedDevice } from './sizing';

/** Stable key of a connector endpoint ("p1|osfp/3|2"). */
export function endpointKey(ep: CableEndpoint): string {
  return `${ep.placementId}|${ep.portRef}|${ep.connector ?? ''}`;
}

/** Resolved physical cable legs of one port on a placed device, or undefined when the placement/port does not exist. */
export function resolvedPortLegs(
  lib: Library,
  design: RackDesign,
  placementId: string,
  portRef: string,
): PortLeg[] | undefined {
  if (!portRef) return undefined;
  const p = findPlacementInstance(lib, design, placementId);
  const d = p && placedDevice(lib, design, p);
  const ref = parsePortRef(portRef);
  const g = d && ref && ref.index >= 1 ? findGroup(d, ref.groupId) : undefined;
  if (!p || !d || !ref || !g || ref.index > g.count) return undefined;
  return portLegs(g, resolvePlacedPort(lib, d, p, portRef));
}

/**
 * True when `ep` references an existing placement and (when `ep.portRef` is specified) a port that still exists on the
 * device definition (or when `deviceId` itself is unknown in `lib`, preserving raw loaded endpoints until resolved).
 */
export function isEndpointPortPresent(lib: Library, design: RackDesign, ep: CableEndpoint): boolean {
  const p = findPlacementInstance(lib, design, ep.placementId);
  if (!p) return false;
  if (!ep.portRef) return true;
  const d = placedDevice(lib, design, p);
  if (!d) return true;
  const legs = resolvedPortLegs(lib, design, ep.placementId, ep.portRef);
  return !!legs && legs.length > 0;
}

/** True when neither side of `run` had all of its specified endpoints removed by a device/placement edit. */
export function hasLiveRunEndpoints(lib: Library, design: RackDesign, run: CableRun): boolean {
  if (run.from.length > 0 && !run.from.some((ep) => isEndpointPortPresent(lib, design, ep))) return false;
  if (run.to.length > 0 && !run.to.some((ep) => isEndpointPortPresent(lib, design, ep))) return false;
  return true;
}

/**
 * Adapts an endpoint's `connector` index to the port's current leg structure on single-leg transitions
 * (`undefined` empty cage <-> `1` single-connector transceiver / fiber port; `undefined` -> `1` on multi-leg ports).
 * Explicit `connector > 1` values are kept as-is on in-rack runs so `cableIssues` can flag `port has 1 connector(s)`.
 */
export function canonicalEndpoint(lib: Library, design: RackDesign, ep: CableEndpoint): CableEndpoint {
  if (!ep.portRef) return ep;
  const legs = resolvedPortLegs(lib, design, ep.placementId, ep.portRef);
  if (!legs || !legs.length) return ep;
  if (legs.length === 1 && (ep.connector === undefined || ep.connector === 1)) {
    const want = legs[0].index;
    if (ep.connector === want) return ep;
    return want === undefined
      ? { placementId: ep.placementId, portRef: ep.portRef }
      : { placementId: ep.placementId, portRef: ep.portRef, connector: want };
  }
  if (legs.length > 1 && ep.connector === undefined) {
    return { placementId: ep.placementId, portRef: ep.portRef, connector: 1 };
  }
  return ep;
}

function inRackConnectorKeys(
  lib: Library | undefined,
  design: RackDesign,
  includeUnbound = false,
): Set<string> {
  const keys = new Set<string>();
  let unboundRunIds: Set<string> | undefined;
  for (const c of design.cables) {
    if (lib && !hasLiveRunEndpoints(lib, design, c)) continue;
    for (const ep of [...c.from, ...c.to]) {
      if (!ep.portRef) {
        (unboundRunIds ??= new Set()).add(c.id);
        continue;
      }
      if (lib && !isEndpointPortPresent(lib, design, ep)) continue;
      keys.add(endpointKey(lib ? canonicalEndpoint(lib, design, ep) : ep));
    }
  }
  if (lib && includeUnbound && unboundRunIds) {
    for (const asm of compatibleCableAssemblies(lib, design)) {
      if (!unboundRunIds.has(asm.runId)) continue;
      for (const ep of [...asm.from, ...asm.to]) {
        if (!ep.portRef || !isEndpointPortPresent(lib, design, ep)) continue;
        keys.add(endpointKey(canonicalEndpoint(lib, design, ep)));
      }
    }
  }
  return keys;
}

/**
 * Reconciles `design.crossRack` against each port's current legs and in-rack `design.cables`:
 * - Port-level (`connector: undefined`) <-> single-leg optic (`connector: 1`) marks follow `Module Type` / `Speed` changes.
 * - A port-level mark on a port switched to a multi-leg optic expands to its free legs; shrinking `2` legs -> `1` leg
 *   keeps leg `1` when leg `1` (or the whole port) was marked and drops vanished higher legs.
 * - Any connector carrying an in-rack cable is excluded so a port never carries both in-rack and cross-rack cables.
 */
export function reconcileCrossRack(lib: Library, design: RackDesign): CableEndpoint[] {
  const current = design.crossRack ?? [];
  if (!current.length) return current;
  const inRack = inRackConnectorKeys(lib, design);
  const byPort = new Map<string, { placementId: string; portRef: string; marks: CableEndpoint[] }>();
  for (const m of current) {
    if (!m.portRef) continue;
    const pk = `${m.placementId}|${m.portRef}`;
    let entry = byPort.get(pk);
    if (!entry) {
      entry = { placementId: m.placementId, portRef: m.portRef, marks: [] };
      byPort.set(pk, entry);
    }
    entry.marks.push(m);
  }
  const out: CableEndpoint[] = [];
  const seen = new Set<string>();
  const push = (ep: CableEndpoint) => {
    const k = endpointKey(ep);
    if (seen.has(k) || inRack.has(k)) return;
    seen.add(k);
    out.push(ep);
  };
  for (const { placementId, portRef, marks } of byPort.values()) {
    const legs = resolvedPortLegs(lib, design, placementId, portRef);
    if (!legs || !legs.length) continue;
    const validEps: CableEndpoint[] = legs.map((l) =>
      l.index !== undefined ? { placementId, portRef, connector: l.index } : { placementId, portRef },
    );
    if (validEps.length === 1) {
      if (marks.some((m) => m.connector === undefined || m.connector === 1)) push(validEps[0]);
    } else if (marks.some((m) => m.connector === undefined)) {
      validEps.forEach(push);
    } else {
      for (const ep of validEps) {
        if (marks.some((m) => m.connector === ep.connector)) push(ep);
      }
    }
  }
  if (
    out.length === current.length &&
    out.every((ep, i) => ep.placementId === current[i].placementId && ep.portRef === current[i].portRef && ep.connector === current[i].connector)
  ) {
    return current;
  }
  return out;
}

/**
 * Prunes orphaned `breakoutProfileId` (when a breakout profile was deleted or reset to built-in profiles) and stale
 * `portSettings` / `groupSettings` keys (when ports or port groups were shrunk or removed) on one placement.
 * Unknown `deviceId` placements are returned unchanged so synthetic unit-test fixtures survive.
 */
function reconcilePlacement(lib: Library, design: RackDesign, p: Placement): Placement {
  const raw = lib.devices.get(p.deviceId);
  const d = placedDevice(lib, design, p);
  if (!raw || !d) return p;
  const nextRepeat =
    p.repeat !== undefined && p.repeat > 1 && p.mount.kind === 'rack' && isRepeatable(raw)
      ? p.repeat
      : undefined;
  const nextProfileId =
    p.breakoutProfileId !== undefined && d.breakoutProfiles.some((bp) => bp.id === p.breakoutProfileId)
      ? p.breakoutProfileId
      : undefined;
  const counts = validPortGroupCounts(d);
  const groups = validPortGroups(d);
  const gs = pruneGroupSettingsMap(p.groupSettings, counts, groups);
  const ps = prunePortSettingsMap(p.portSettings, counts, groups);
  if (nextRepeat === p.repeat && nextProfileId === p.breakoutProfileId && !gs.changed && !ps.changed) return p;
  const { repeat: _prevRepeat, breakoutProfileId: _prevProfile, ...rest } = p;
  void _prevRepeat;
  void _prevProfile;
  return {
    ...rest,
    ...(nextRepeat !== undefined ? { repeat: nextRepeat } : {}),
    ...(nextProfileId !== undefined ? { breakoutProfileId: nextProfileId } : {}),
    groupSettings: gs.next,
    portSettings: ps.next,
  };
}

/**
 * Reconciles placement profile/port overrides, in-rack `cables` (pruning endpoints on removed ports/PSUs and dropping
 * runs that lost an entire end), and `crossRack` marks after device, profile, port, optic, or cable edits.
 */
export function reconcileDesignPorts(lib: Library, design: RackDesign): RackDesign {
  let placementsChanged = false;
  const nextPlacements = design.placements.map((p) => {
    const next = reconcilePlacement(lib, design, p);
    if (next !== p) placementsChanged = true;
    return next;
  });
  const base = placementsChanged ? { ...design, placements: nextPlacements } : design;

  let cablesChanged = false;
  const mapEnds = (eps: CableEndpoint[]): CableEndpoint[] => {
    let endChanged = false;
    const next: CableEndpoint[] = [];
    for (const ep of eps) {
      if (!isEndpointPortPresent(lib, base, ep)) {
        endChanged = true;
        continue;
      }
      const c = canonicalEndpoint(lib, base, ep);
      if (c !== ep) endChanged = true;
      next.push(c);
    }
    if (endChanged) cablesChanged = true;
    return endChanged ? next : eps;
  };
  const nextCables: CableRun[] = [];
  for (const run of base.cables) {
    const mappedFrom = mapEnds(run.from);
    const mappedTo = mapEnds(run.to);
    const mappedRun =
      mappedFrom === run.from && mappedTo === run.to ? run : { ...run, from: mappedFrom, to: mappedTo };
    const { from, to } = trimCableRunForMedia(lib, base, mappedRun);
    if (from !== mappedFrom || to !== mappedTo) cablesChanged = true;
    if ((run.from.length > 0 && from.length === 0) || (run.to.length > 0 && to.length === 0)) {
      cablesChanged = true;
      continue;
    }
    nextCables.push(from === run.from && to === run.to ? run : { ...run, from, to });
  }
  const withCables = cablesChanged ? { ...base, cables: nextCables } : base;
  const nextCross = reconcileCrossRack(lib, withCables);
  if (nextCross === withCables.crossRack || (nextCross.length === 0 && !withCables.crossRack)) {
    return withCables;
  }
  return { ...withCables, crossRack: nextCross };
}

/** endpointKey set of the design's cross-rack connectors (reconciled against `lib` when supplied). */
export function crossRackKeys(design: RackDesign, lib?: Library): Set<string> {
  const marks = lib ? reconcileCrossRack(lib, design) : (design.crossRack ?? []);
  return new Set(marks.map(endpointKey));
}

export interface CrossRackChange {
  crossRack: CableEndpoint[];
  error?: string;
}

/**
 * Toggles the cross-rack mark on the selected connectors: when every selected connector is already marked, the
 * marks are removed; otherwise all of them become marked. A connector with an in-rack cable cannot be marked.
 */
export function toggleCrossRack(design: RackDesign, selection: CableEndpoint[], lib?: Library): CrossRackChange {
  const current = lib ? reconcileCrossRack(lib, design) : (design.crossRack ?? []);
  if (!selection.length) return { crossRack: current, error: 'Select connectors first' };
  const normSel = lib ? selection.map((e) => canonicalEndpoint(lib, design, e)) : selection;
  const marked = new Set(current.map(endpointKey));
  const keys = normSel.map(endpointKey);
  if (keys.every((k) => marked.has(k))) return { crossRack: current.filter((e) => !keys.includes(endpointKey(e))) };
  if (lib && lib.racks.get(design.templateId)) {
    const unmountedEnd = normSel.find((e) => isUnmountedPlacementInstance(lib, design, e.placementId));
    if (unmountedEnd) {
      const lbl = placementInstanceLabel(design, unmountedEnd.placementId);
      return { crossRack: current, error: `${lbl ?? unmountedEnd.placementId} is unmounted` };
    }
  }
  const used = inRackConnectorKeys(lib, design, true);
  const cabled = normSel.find((e) => used.has(endpointKey(e)));
  if (cabled) return { crossRack: current, error: `${cabled.portRef}${cabled.connector ? `.${cabled.connector}` : ''} has an in-rack cable` };
  const add = normSel.filter((e) => !marked.has(endpointKey(e))).map((e) => ({ ...e }));
  return { crossRack: [...current, ...add] };
}
