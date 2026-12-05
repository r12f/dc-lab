import { cablePowerWPerEnd } from '../items/variants';
import { traitsOf } from '../device/categories';
import { bomItem } from './bom-items';
import { memoByDesign } from './memo';
import type { DeviceDefinition } from '../device/types';
import type { Library } from '../library/library';
import { allPortRefs, findGroup, parsePortRef } from '../device/ports';
import { findProfile } from '../device/breakout';
import { resolvePort, withSetting, type ResolvedPort } from '../device/port-settings';
import type { Placement, RackDesign } from './types';
import { compatibleWiredLegsByPort } from './cabling';
import { isUnmountedPlacement } from './placement';
import { placedDevice, repeatCount } from './sizing';
import { isDirectAttach } from '../optics/cable-types';
import type { CableMedia } from '../optics/types';
import { cableConnector, cablesPerPort, isEnginePort, portCableEndCount, portCableFits, portCableMatchedSide } from '../ports/optic-match';

/** Effective setting of one port of a placed device (instance > profile). */
export function resolvePlacedPort(lib: Library, device: DeviceDefinition, placement: Placement, portRef: string): ResolvedPort | undefined {
  const ref = parsePortRef(portRef);
  return resolvePort(lib, device, portRef, findProfile(device, placement.breakoutProfileId), {
    port: placement.portSettings[portRef],
    group: ref ? placement.groupSettings[ref.groupId] : undefined,
  });
}

export type PortCableEndKind = 'a' | 'b' | 'sym' | 'passive';

export interface PortCableSidePlugs {
  /** Unwired plugs on Side A of an asymmetric port-attached cable. */
  aPlugs: number;
  /** Unwired plugs on Side B of an asymmetric port-attached cable. */
  bPlugs: number;
  /** Unwired plugs on a symmetric port-attached cable (`ends.a` and `ends.b` interchangeable). */
  symPlugs: number;
  /** Legacy/fallback unwired 1:1 cables when `CableMedia` is absent. */
  passiveCables: number;
}

export function emptyPortCableSidePlugs(): PortCableSidePlugs {
  return { aPlugs: 0, bPlugs: 0, symPlugs: 0, passiveCables: 0 };
}

export function addPortCableSideEnd(target: PortCableSidePlugs, endKind: PortCableEndKind, count: number): void {
  if (count <= 0) return;
  if (endKind === 'a') target.aPlugs += count;
  else if (endKind === 'b') target.bPlugs += count;
  else if (endKind === 'sym') target.symPlugs += count;
  else target.passiveCables += count;
}

export function mergePortCableSidePlugs(target: PortCableSidePlugs, add: PortCableSidePlugs, scale = 1): void {
  target.aPlugs += add.aPlugs * scale;
  target.bPlugs += add.bPlugs * scale;
  target.symPlugs += add.symPlugs * scale;
  target.passiveCables += add.passiveCables * scale;
}

export function subtractPortCableSidePlugs(base: PortCableSidePlugs, sub: PortCableSidePlugs | undefined): PortCableSidePlugs {
  if (!sub) return { ...base };
  return {
    aPlugs: Math.max(0, base.aPlugs - sub.aPlugs),
    bPlugs: Math.max(0, base.bPlugs - sub.bPlugs),
    symPlugs: Math.max(0, base.symPlugs - sub.symPlugs),
    passiveCables: Math.max(0, base.passiveCables - sub.passiveCables),
  };
}

export function hasPortCableUsage(usage: PortCableSidePlugs): boolean {
  return usage.aPlugs > 0 || usage.bPlugs > 0 || usage.symPlugs > 0 || usage.passiveCables > 0;
}

/**
 * True when a port-attached cable spans multiple device lines (`groupCount >= 2`) and its physical cable assemblies
 * pair asymmetric ends (`aPlugs` with `bPlugs`) or pool multi-plug ends (`count > 1`) across those device lines.
 */
export function isSharedPortCable(
  media: CableMedia | undefined,
  totalUsage: PortCableSidePlugs,
  groupCount: number,
): boolean {
  if (groupCount < 2) return false;
  const aCount = Math.max(1, media?.ends.a.count ?? 1);
  const bCount = Math.max(1, media?.ends.b.count ?? 1);
  if (totalUsage.aPlugs > 0 && totalUsage.bPlugs > 0) return true;
  if (totalUsage.aPlugs > 0 && aCount > 1) return true;
  if (totalUsage.bPlugs > 0 && bCount > 1) return true;
  if (totalUsage.symPlugs > 0 && Math.min(aCount, bCount) > 1) return true;
  return false;
}

/**
 * Resolves total purchasable cable count (`qty`) and active plug wattage (`unitW`, `totalW`) from raw unwired
 * port-attached usage, pairing Side-A trunk plugs with Side-B breakout plugs (`max(aPlugs / aCount, bPlugs / bCount)`)
 * so asymmetric breakout cables selected on both sides are not double-billed.
 */
export function portCableQuantityAndPower(
  media: CableMedia | undefined,
  usage: PortCableSidePlugs,
  perEndW: number,
): { qty: number; plugs: number; unitW: number; totalW?: number } {
  const aPlugs = Math.max(0, usage.aPlugs);
  const bPlugs = Math.max(0, usage.bPlugs);
  const symPlugs = Math.max(0, usage.symPlugs);
  const passiveCables = Math.max(0, usage.passiveCables);
  const aCount = Math.max(1, media?.ends.a.count ?? 1);
  const bCount = Math.max(1, media?.ends.b.count ?? 1);
  const symCount = Math.max(1, Math.min(aCount, bCount));
  const rawCables = Math.max(aPlugs / aCount, bPlugs / bCount) + symPlugs / symCount + passiveCables;
  const qty = rawCables > 1e-9 ? Math.ceil(rawCables - 1e-9) : 0;
  const plugs = aPlugs + bPlugs + symPlugs;
  const exactTotalW = plugs * perEndW;
  if (qty <= 0 || exactTotalW === 0) {
    return { qty, plugs, unitW: 0 };
  }
  const roundedUnitW = Math.round((exactTotalW / qty) * 100) / 100;
  return Math.abs(roundedUnitW * qty - exactTotalW) < 1e-9
    ? { qty, plugs, unitW: roundedUnitW }
    : { qty, plugs, unitW: roundedUnitW, totalW: exactTotalW };
}

export interface PortItemCounts {
  optics: Map<string, number>;
  /** Unwired cable count per cableId (may be fractional per port for breakout DACs, e.g. 0.5 per 200G leg of a 2x200G DAC). */
  cables: Map<string, number>;
  /** Unwired physical plug count per cableId (for per-plug active cable power). */
  cablePlugs: Map<string, number>;
  /** Per-side unwired usage per cableId (separating asymmetric breakout ends from symmetric and passive cables). */
  cableUsage: Map<string, PortCableSidePlugs>;
}

function unwiredPortCableShare(
  lib: Library,
  r: ResolvedPort,
  copies: number,
  wiredLegs: number,
): { unwiredPlugs: number; cablesPerPlug: number; endKind: PortCableEndKind } {
  const media = r.cableId ? lib.cableMedia.get(r.cableId) : undefined;
  const legsPerCopy = !r.optic && media && isDirectAttach(media.type) ? 1 : cablesPerPort(r.group, r.optic);
  const unwiredPlugs = Math.max(0, copies * legsPerCopy - wiredLegs);
  if (!media) {
    return { unwiredPlugs, cablesPerPlug: 1, endKind: 'passive' };
  }
  const endKind = portCableMatchedSide(media, r.group, r.optic, r.reach, r.mode);
  const cablesPerPlug = 1 / portCableEndCount(media, r.group, r.optic, r.reach, r.mode);
  return { unwiredPlugs, cablesPerPlug, endKind };
}

function wiredLegsByPort(lib: Library, design: RackDesign | undefined, placementId: string): ReadonlyMap<string, number> {
  return compatibleWiredLegsByPort(lib, design, placementId);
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
  const cableUsage = new Map<string, PortCableSidePlugs>();
  const copies = repeatCount(device, placement.repeat, placement.mount);
  const wired = wiredLegsByPort(lib, design, placement.id);
  for (const ref of allPortRefs(device)) {
    const r = resolvePlacedPort(lib, device, placement, ref);
    if (r?.optic) optics.set(r.optic.id, (optics.get(r.optic.id) ?? 0) + copies);
    if (r?.cableId) {
      const { unwiredPlugs, cablesPerPlug, endKind } = unwiredPortCableShare(lib, r, copies, wired.get(ref) ?? 0);
      if (unwiredPlugs > 0) {
        cables.set(r.cableId, (cables.get(r.cableId) ?? 0) + unwiredPlugs * cablesPerPlug);
        cablePlugs.set(r.cableId, (cablePlugs.get(r.cableId) ?? 0) + unwiredPlugs);
        let u = cableUsage.get(r.cableId);
        if (!u) {
          u = emptyPortCableSidePlugs();
          cableUsage.set(r.cableId, u);
        }
        addPortCableSideEnd(u, endKind, unwiredPlugs);
      }
    }
  }
  return { optics, cables, cablePlugs, cableUsage };
}

/** Raw unrounded port-attached cable usage across all mounted non-reserved placements of `design`. */
export const designPortCableUsage = memoByDesign((lib: Library, design: RackDesign): Map<string, PortCableSidePlugs> => {
  const out = new Map<string, PortCableSidePlugs>();
  for (const p of design.placements) {
    if (isUnmountedPlacement(lib, design, p)) continue;
    const d = placedDevice(lib, design, p);
    if (!d || traitsOf(d.category).filler === 'reserved') continue;
    for (const [cableId, u] of portItemCounts(lib, d, p, design).cableUsage) {
      let cur = out.get(cableId);
      if (!cur) {
        cur = emptyPortCableSidePlugs();
        out.set(cableId, cur);
      }
      mergePortCableSidePlugs(cur, u);
    }
  }
  return out;
});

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
): { cableId: string; unwired: number; unwiredPlugs: number; cablesPerPlug: number; endKind: PortCableEndKind } | undefined {
  const p = design.placements.find((x) => x.id === placementId);
  const dev = p && placedDevice(lib, design, p);
  if (!p || !dev) return undefined;
  const resolved = resolvePlacedPort(lib, dev, p, portRef);
  if (!resolved?.cableId) return undefined;
  const copies = repeatCount(dev, p.repeat, p.mount);
  const wired = wiredLegsByPort(lib, design, p.id).get(portRef) ?? 0;
  const { unwiredPlugs, cablesPerPlug, endKind } = unwiredPortCableShare(lib, resolved, copies, wired);
  return unwiredPlugs > 0
    ? { cableId: resolved.cableId, unwired: unwiredPlugs * cablesPerPlug, unwiredPlugs, cablesPerPlug, endKind }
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
