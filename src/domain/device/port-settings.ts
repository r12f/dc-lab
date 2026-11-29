import type { BreakoutProfile, DeviceDefinition, PortGroup, PortSetting } from './types';
import type { Library } from '../library/library';
import type { OpticDefinition } from '../optics/types';
import { PSU_GROUP_ID, findGroup, parsePortRef, powerInletGroup, withPassThrough } from './ports';
import { isModeAllowed, nativeMode } from './breakout';
import { isEnginePort, pickOptic } from '../ports/optic-match';

export interface ResolvedPort {
  group: PortGroup;
  mode: string;
  /** Reach class in use (from the setting, or from the pinned module). */
  reach?: string;
  /** Module plugged in (cages only): pinned, or auto-picked from speed + reach. */
  optic?: OpticDefinition;
  /** True when `optic` was auto-picked rather than pinned. */
  autoOptic: boolean;
  cableId?: string;
}

/** Instance-level settings (Rack Designer placement) layered over the profile. */
export interface InstanceSettings {
  port?: PortSetting;
  group?: PortSetting;
}

function pick<K extends keyof PortSetting>(layers: (PortSetting | undefined)[], key: K): PortSetting[K] | undefined {
  for (const l of layers) if (l && l[key] !== undefined) return l[key];
  return undefined;
}

/**
 * Resolves the effective setting of one port. Each field resolves independently:
 * instance port > instance group > profile port > profile group > native / none.
 * An empty string means "explicitly none". The module is pinned (`opticId`) or auto-picked
 * from cage + speed + reach.
 */
export function resolvePort(
  lib: Library,
  device: DeviceDefinition,
  portRef: string,
  profile?: BreakoutProfile,
  instance?: InstanceSettings,
): ResolvedPort | undefined {
  const ref = parsePortRef(portRef);
  const group = ref && findGroup(device, ref.groupId);
  if (!group) return undefined;
  const layers = [instance?.port, instance?.group, profile?.overrides[portRef], profile?.groupDefaults[group.id]];
  const mode = layers.map((l) => l?.mode).find((m): m is string => !!m && isModeAllowed(group, m)) ?? nativeMode(group);
  const reach = pick(layers, 'reach') || undefined;
  const opticId = pick(layers, 'opticId') || undefined;
  const optic = isEnginePort(group) ? undefined : pickOptic(lib, group, mode, reach, opticId);
  return {
    group,
    mode,
    reach: group.role === 'laser' ? undefined : reach ?? optic?.reach,
    optic,
    autoOptic: !!optic && optic.id !== opticId,
    cableId: pick(layers, 'cableId') || undefined,
  };
}

/** Returns `map` with `key` set to `setting`, or removed when the setting is empty. */
export function withSetting(map: Record<string, PortSetting>, key: string, setting: PortSetting): Record<string, PortSetting> {
  const cleaned = Object.fromEntries(Object.entries(setting).filter(([, v]) => v !== undefined)) as PortSetting;
  const next = { ...map };
  if (Object.keys(cleaned).length === 0) delete next[key];
  else next[key] = cleaned;
  return next;
}

/** Valid groupId -> port count map for a device (including derived pass-through twins and cordable PSU inlets). */
export function validPortGroupCounts(device: DeviceDefinition): Map<string, number> {
  const expanded = withPassThrough(device);
  const counts = new Map<string, number>();
  for (const g of expanded.ports) counts.set(g.id, g.count);
  const inlets = powerInletGroup(expanded);
  if (inlets) counts.set(PSU_GROUP_ID, inlets.count);
  return counts;
}

/** Prunes entries in a `groupId -> PortSetting` map whose group no longer exists on `counts` or whose setting is empty. */
export function pruneGroupSettingsMap(
  map: Record<string, PortSetting>,
  counts: ReadonlyMap<string, number>,
): { next: Record<string, PortSetting>; changed: boolean } {
  let changed = false;
  const next: Record<string, PortSetting> = {};
  for (const [k, s] of Object.entries(map)) {
    if (!counts.has(k) || Object.keys(s).length === 0) {
      changed = true;
      continue;
    }
    next[k] = s;
  }
  return { next: changed ? next : map, changed };
}

/** Prunes entries in a `portRef -> PortSetting` map whose group/index no longer exists on `counts` or whose setting is empty. */
export function prunePortSettingsMap(
  map: Record<string, PortSetting>,
  counts: ReadonlyMap<string, number>,
): { next: Record<string, PortSetting>; changed: boolean } {
  let changed = false;
  const next: Record<string, PortSetting> = {};
  for (const [k, s] of Object.entries(map)) {
    const ref = parsePortRef(k);
    const max = ref ? counts.get(ref.groupId) : undefined;
    if (!ref || max === undefined || ref.index < 1 || ref.index > max || Object.keys(s).length === 0) {
      changed = true;
      continue;
    }
    next[k] = s;
  }
  return { next: changed ? next : map, changed };
}

/** Prunes `groupDefaults` and per-port `overrides` on `device.breakoutProfiles` after port groups are shrunk or removed. */
export function pruneDeviceProfileSettings(device: DeviceDefinition): DeviceDefinition {
  if (!device.breakoutProfiles.length) return device;
  const counts = validPortGroupCounts(device);
  let profilesChanged = false;
  const breakoutProfiles = device.breakoutProfiles.map((bp) => {
    const gd = pruneGroupSettingsMap(bp.groupDefaults, counts);
    const ov = prunePortSettingsMap(bp.overrides, counts);
    if (!gd.changed && !ov.changed) return bp;
    profilesChanged = true;
    return { ...bp, groupDefaults: gd.next, overrides: ov.next };
  });
  return profilesChanged ? { ...device, breakoutProfiles } : device;
}
