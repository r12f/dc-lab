import { cablePowerWPerEnd } from '../items/variants';
import { bomItem } from './bom-items';
import type { DeviceDefinition } from '../device/types';
import type { Library } from '../library/library';
import { allPortRefs, findGroup, parsePortRef } from '../device/ports';
import { findProfile } from '../device/breakout';
import { resolvePort, withSetting, type ResolvedPort } from '../device/port-settings';
import type { Placement, RackDesign } from './types';
import { basePlacementId, findPlacementInstance, isUnmountedPlacement, isUnmountedPlacementInstance } from './placement';
import { placedDevice, repeatCount } from './sizing';
import { isDirectAttach } from '../optics/cable-types';
import { cableConnector, cablesPerPort, directAttachEndCount, isEnginePort, portCableFits } from '../ports/optic-match';

/** Effective setting of one port of a placed device (instance > profile). */
export function resolvePlacedPort(lib: Library, device: DeviceDefinition, placement: Placement, portRef: string): ResolvedPort | undefined {
  const ref = parsePortRef(portRef);
  return resolvePort(lib, device, portRef, findProfile(device, placement.breakoutProfileId), {
    port: placement.portSettings[portRef],
    group: ref ? placement.groupSettings[ref.groupId] : undefined,
  });
}

export interface PortItemCounts {
  optics: Map<string, number>;
  /** Unwired cable count per cableId (may be fractional per port for breakout DACs, e.g. 0.5 per 200G leg of a 2x200G DAC). */
  cables: Map<string, number>;
  /** Unwired physical plug count per cableId (for per-plug active cable power). */
  cablePlugs: Map<string, number>;
}

function unwiredPortCableShare(
  lib: Library,
  r: ResolvedPort,
  copies: number,
  wiredLegs: number,
): { unwiredPlugs: number; cablesPerPlug: number } {
  const media = r.cableId ? lib.cableMedia.get(r.cableId) : undefined;
  if (!r.optic && media && isDirectAttach(media.type)) {
    const unwiredPlugs = Math.max(0, copies - wiredLegs);
    const cablesPerPlug = 1 / directAttachEndCount(media, r.group, r.mode);
    return { unwiredPlugs, cablesPerPlug };
  }
  const unwiredPlugs = Math.max(0, copies * cablesPerPort(r.group, r.optic) - wiredLegs);
  return { unwiredPlugs, cablesPerPlug: 1 };
}

function wiredLegsByPort(lib: Library, design: RackDesign | undefined, placementId: string): Map<string, number> {
  const counts = new Map<string, number>();
  if (!design) return counts;
  const unmountedIds = new Set(design.placements.filter((p) => isUnmountedPlacement(lib, design, p)).map((p) => p.id));
  for (const run of design.cables) {
    if (
      [...run.from, ...run.to].some(
        (ep) =>
          unmountedIds.has(basePlacementId(ep.placementId)) ||
          isUnmountedPlacementInstance(lib, design, ep.placementId),
      )
    ) {
      continue;
    }
    for (const ep of [...run.from, ...run.to]) {
      if (
        basePlacementId(ep.placementId) === placementId &&
        ep.portRef &&
        findPlacementInstance(lib, design, ep.placementId)
      ) {
        counts.set(ep.portRef, (counts.get(ep.portRef) ?? 0) + run.quantity);
      }
    }
  }
  return counts;
}

/**
 * Optic module and port-attached cable counts over every port of the placement (scaled by `repeatCount` when a
 * repeatable device stacks `n` copies). When `design` is supplied, legs already wired by `design.cables` are
 * excluded from port-attached `cables` so cabled runs are not double-counted in the BOM or rack power metrics.
 */
export function portItemCounts(
  lib: Library,
  device: DeviceDefinition,
  placement: Placement,
  design?: RackDesign,
): PortItemCounts {
  const optics = new Map<string, number>();
  const cables = new Map<string, number>();
  const cablePlugs = new Map<string, number>();
  const copies = repeatCount(device, placement.repeat);
  const wired = wiredLegsByPort(lib, design, placement.id);
  for (const ref of allPortRefs(device)) {
    const r = resolvePlacedPort(lib, device, placement, ref);
    if (r?.optic) optics.set(r.optic.id, (optics.get(r.optic.id) ?? 0) + copies);
    if (r?.cableId) {
      const { unwiredPlugs, cablesPerPlug } = unwiredPortCableShare(lib, r, copies, wired.get(ref) ?? 0);
      if (unwiredPlugs > 0) {
        cables.set(r.cableId, (cables.get(r.cableId) ?? 0) + unwiredPlugs * cablesPerPlug);
        cablePlugs.set(r.cableId, (cablePlugs.get(r.cableId) ?? 0) + unwiredPlugs);
      }
    }
  }
  return { optics, cables, cablePlugs };
}

/** Power drawn by active direct-attach cable ends (AEC retimers, AOC optics) plugged into the placement's ports. */
export function activeCableW(lib: Library, design: RackDesign, device: DeviceDefinition, placement: Placement): number {
  let w = 0;
  for (const [cableId, n] of portItemCounts(lib, device, placement, design).cablePlugs) {
    w += cablePowerWPerEnd(bomItem(lib, design, cableId), lib.cableMedia.get(cableId)) * n;
  }
  return w;
}

/** opticId -> count for every port of the placement. */
export function opticCounts(lib: Library, device: DeviceDefinition, placement: Placement): Map<string, number> {
  return portItemCounts(lib, device, placement).optics;
}

/** Port-attached cable id and remaining unwired leg/cable share (after in-rack `design.cables`) for one placed port. */
export function unwiredPortCableLegs(
  lib: Library,
  design: RackDesign,
  placementId: string,
  portRef: string,
): { cableId: string; unwired: number; unwiredPlugs: number; cablesPerPlug: number } | undefined {
  const p = design.placements.find((x) => x.id === placementId);
  const dev = p && placedDevice(lib, design, p);
  if (!p || !dev) return undefined;
  const resolved = resolvePlacedPort(lib, dev, p, portRef);
  if (!resolved?.cableId) return undefined;
  const copies = repeatCount(dev, p.repeat);
  const wired = wiredLegsByPort(lib, design, p.id).get(portRef) ?? 0;
  const { unwiredPlugs, cablesPerPlug } = unwiredPortCableShare(lib, resolved, copies, wired);
  return unwiredPlugs > 0
    ? { cableId: resolved.cableId, unwired: unwiredPlugs * cablesPerPlug, unwiredPlugs, cablesPerPlug }
    : undefined;
}

function portTargetSummary(eff: ResolvedPort): string {
  const conn = isEnginePort(eff.group)
    ? eff.group.formFactor
    : eff.optic?.fiberConnector || cableConnector(eff.group, undefined, eff.reach) || eff.group.formFactor;
  return eff.reach ? `${conn} (${eff.reach})` : conn;
}

/**
 * Strips explicit non-empty `cableId` overrides in `placement.groupSettings` and `placement.portSettings`
 * that no longer fit the placement's resolved port configuration (preserving `""` explicit "none" overrides).
 */
export function pruneIncompatiblePlacementCables(
  lib: Library,
  device: DeviceDefinition,
  placement: Placement,
): Placement {
  let groupSettings = placement.groupSettings;
  let groupChanged = false;
  const noPortsPlacement = { ...placement, portSettings: {} };
  for (const [groupId, gs] of Object.entries(placement.groupSettings)) {
    if (!gs.cableId) continue;
    const group = findGroup(device, groupId);
    if (!group || group.count < 1) continue;
    const eff = resolvePlacedPort(lib, device, noPortsPlacement, `${groupId}/1`);
    const media = lib.cableMedia.get(gs.cableId);
    if (!eff || !media || !portCableFits(group, media, eff.optic, eff.reach, eff.mode)) {
      groupSettings = withSetting(groupSettings, groupId, { ...gs, cableId: undefined });
      groupChanged = true;
    }
  }

  const afterGroups = groupChanged ? { ...placement, groupSettings } : placement;
  let portSettings = placement.portSettings;
  let portChanged = false;
  for (const [portRef, ps] of Object.entries(placement.portSettings)) {
    if (!ps.cableId) continue;
    const eff = resolvePlacedPort(lib, device, afterGroups, portRef);
    const media = lib.cableMedia.get(ps.cableId);
    if (!eff || !media || !portCableFits(eff.group, media, eff.optic, eff.reach, eff.mode)) {
      portSettings = withSetting(portSettings, portRef, { ...ps, cableId: undefined });
      portChanged = true;
    }
  }

  if (!groupChanged && !portChanged) return placement;
  return {
    ...placement,
    ...(groupChanged ? { groupSettings } : {}),
    ...(portChanged ? { portSettings } : {}),
  };
}

/**
 * Diagnostics for explicit `groupSettings` / `portSettings` `cableId` overrides on `placement` that reference
 * an unknown cable or a cable incompatible with the group/port's resolved connector, speed, fiber type, or gender.
 */
export function placementPortCableProblems(
  lib: Library,
  device: DeviceDefinition,
  placement: Placement,
): string[] {
  const out: string[] = [];
  const noPortsPlacement = { ...placement, portSettings: {} };
  for (const [groupId, gs] of Object.entries(placement.groupSettings)) {
    if (!gs.cableId) continue;
    const group = findGroup(device, groupId);
    if (!group || group.count < 1) continue;
    const eff = resolvePlacedPort(lib, device, noPortsPlacement, `${groupId}/1`);
    if (!eff) continue;
    const media = lib.cableMedia.get(gs.cableId);
    if (!media) {
      out.push(`${group.label}: unknown cable "${gs.cableId}"`);
    } else if (!portCableFits(group, media, eff.optic, eff.reach, eff.mode)) {
      out.push(`${group.label}: cable "${media.name}" is incompatible with ${portTargetSummary(eff)}`);
    }
  }
  for (const [portRef, ps] of Object.entries(placement.portSettings)) {
    if (!ps.cableId) continue;
    const eff = resolvePlacedPort(lib, device, placement, portRef);
    if (!eff) continue;
    const media = lib.cableMedia.get(ps.cableId);
    if (!media) {
      out.push(`${portRef}: unknown cable "${ps.cableId}"`);
    } else if (!portCableFits(eff.group, media, eff.optic, eff.reach, eff.mode)) {
      out.push(`${portRef}: cable "${media.name}" is incompatible with ${portTargetSummary(eff)}`);
    }
  }
  return out;
}
