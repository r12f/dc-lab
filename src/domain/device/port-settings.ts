import type { BreakoutProfile, DeviceDefinition, PortGroup, PortSetting } from './types';
import type { Library } from '../library/library';
import type { OpticDefinition } from '../optics/types';
import { PSU_GROUP_ID, findGroup, parsePortRef, powerInletGroup, supportsBreakoutModes, supportsProfileSettings, withPassThrough } from './ports';
import { isModeAllowed, nativeMode } from './breakout';
import { ROLE_TRAITS } from './roles';
import { isEnginePort, pickOptic, portCableFits } from '../ports/optic-match';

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
  const group = ref && ref.index >= 1 ? findGroup(device, ref.groupId) : undefined;
  if (!ref || !group || ref.index > group.count) return undefined;
  const layers = [instance?.port, instance?.group, profile?.overrides[portRef], profile?.groupDefaults[group.id]];
  const hasBreakout = supportsBreakoutModes(group) && !group.passThroughOf;
  const mode = hasBreakout
    ? (layers.map((l) => l?.mode).find((m): m is string => !!m && isModeAllowed(group, m)) ?? nativeMode(group))
    : nativeMode(group);
  const reach = hasBreakout ? (pick(layers, 'reach') || undefined) : undefined;
  const opticId = hasBreakout || group.role === 'laser' ? (pick(layers, 'opticId') || undefined) : undefined;
  const optic = isEnginePort(group) ? undefined : pickOptic(lib, group, mode, reach, opticId);
  const effectiveReach = group.role === 'laser' ? undefined : reach ?? optic?.reach;
  const rawCableId = ROLE_TRAITS[group.role].pluggable ? (pick(layers, 'cableId') || undefined) : undefined;
  const cableMedia = rawCableId ? lib.cableMedia.get(rawCableId) : undefined;
  const cableId = cableMedia && portCableFits(group, cableMedia, optic, effectiveReach, mode) ? rawCableId : undefined;
  return {
    group,
    mode,
    reach: effectiveReach,
    optic,
    autoOptic: !!optic && optic.id !== opticId,
    cableId,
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

/** Valid groupId -> PortGroup map for a device (including derived pass-through twins and cordable PSU inlets). */
export function validPortGroups(device: DeviceDefinition): Map<string, PortGroup> {
  const expanded = withPassThrough(device);
  const groups = new Map<string, PortGroup>();
  for (const g of expanded.ports) groups.set(g.id, g);
  const inlets = powerInletGroup(expanded);
  if (inlets) groups.set(PSU_GROUP_ID, inlets);
  return groups;
}

/** Valid groupId -> port count map for a device (including derived pass-through twins and cordable PSU inlets). */
export function validPortGroupCounts(device: DeviceDefinition): Map<string, number> {
  const counts = new Map<string, number>();
  for (const [id, g] of validPortGroups(device)) counts.set(id, g.count);
  return counts;
}

function cleanSettingForGroup(group: PortGroup | undefined, s: PortSetting, forProfile = false): PortSetting {
  if (!group) return s;
  if (forProfile && !supportsProfileSettings(group)) return {};
  if (group.role === 'laser') {
    if (s.mode === undefined && s.reach === undefined && (!forProfile || s.cableId === undefined)) return s;
    const { mode: _m, reach: _r, cableId: _c, ...rest } = s;
    void _m; void _r;
    return forProfile ? rest : (_c !== undefined ? { ...rest, cableId: _c } : rest);
  }
  if (!supportsBreakoutModes(group)) {
    if (s.mode === undefined && s.reach === undefined && s.opticId === undefined) return s;
    const { mode: _m, reach: _r, opticId: _o, ...rest } = s;
    void _m; void _r; void _o;
    return rest;
  }
  let next = s;
  if (next.mode !== undefined && !isModeAllowed(group, next.mode)) {
    const { mode: _m, ...rest } = next;
    void _m;
    next = rest;
  }
  if (group.opticalEngine) {
    if (next.opticId !== undefined) {
      const { opticId: _o, ...rest } = next;
      void _o;
      next = rest;
    }
    if (next.reach && !(group.reaches ?? []).includes(next.reach)) {
      const { reach: _r, ...rest } = next;
      void _r;
      next = rest;
    }
  }
  return next;
}

/** Prunes entries in a `groupId -> PortSetting` map whose group no longer exists on `counts` or whose setting is empty. */
export function pruneGroupSettingsMap(
  map: Record<string, PortSetting>,
  counts: ReadonlyMap<string, number>,
  groups?: ReadonlyMap<string, PortGroup>,
  forProfile = false,
): { next: Record<string, PortSetting>; changed: boolean } {
  let changed = false;
  const next: Record<string, PortSetting> = {};
  for (const [k, raw] of Object.entries(map)) {
    if (!counts.has(k)) {
      changed = true;
      continue;
    }
    const s = groups ? cleanSettingForGroup(groups.get(k), raw, forProfile) : raw;
    if (s !== raw) changed = true;
    if (Object.keys(s).length === 0) {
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
  groups?: ReadonlyMap<string, PortGroup>,
  forProfile = false,
): { next: Record<string, PortSetting>; changed: boolean } {
  let changed = false;
  const next: Record<string, PortSetting> = {};
  for (const [k, raw] of Object.entries(map)) {
    const ref = parsePortRef(k);
    const max = ref ? counts.get(ref.groupId) : undefined;
    if (!ref || max === undefined || ref.index < 1 || ref.index > max) {
      changed = true;
      continue;
    }
    const s = groups ? cleanSettingForGroup(groups.get(ref.groupId), raw, forProfile) : raw;
    if (s !== raw) changed = true;
    if (Object.keys(s).length === 0) {
      changed = true;
      continue;
    }
    next[k] = s;
  }
  return { next: changed ? next : map, changed };
}

/** Prunes `groupDefaults` and per-port `overrides` on `device.breakoutProfiles` after port groups are edited, shrunk, or removed. */
export function pruneDeviceProfileSettings(device: DeviceDefinition, enforceModes = true): DeviceDefinition {
  if (!device.breakoutProfiles.length) return device;
  const groups = enforceModes ? validPortGroups(device) : undefined;
  const counts = validPortGroupCounts(device);
  let profilesChanged = false;
  const breakoutProfiles = device.breakoutProfiles.map((bp) => {
    const gd = pruneGroupSettingsMap(bp.groupDefaults, counts, groups, true);
    const ov = prunePortSettingsMap(bp.overrides, counts, groups, true);
    if (!gd.changed && !ov.changed) return bp;
    profilesChanged = true;
    return { ...bp, groupDefaults: gd.next, overrides: ov.next };
  });
  return profilesChanged ? { ...device, breakoutProfiles } : device;
}
