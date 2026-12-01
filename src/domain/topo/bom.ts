import type { Library } from '../library/library';
import { lineTotalW, type BomLine } from '../bom/types';
import { bomColumns, SI_HEADER, type BomColumn } from '../bom/columns';
import { formatValue, valueOf } from '../properties/properties';
import type { PropertyDef, PropertyValue } from '../properties/types';
import type { ItemVariant } from '../items/types';
import { findProfile } from '../device/breakout';
import { traitsOf } from '../device/categories';
import { resolvePort } from '../device/port-settings';
import { cableAssemblyPowerW, opticPowerW, variantLabel, withItemSpecs } from '../items/variants';
import {
  canResolvePoolPorts,
  cageOf,
  dataPorts,
  isTopoGroupDevice,
  planLinkCables,
  poolSpeeds,
  resolveEffectivePoolOptic,
  topoHardware,
  type GroupHardware,
} from './hardware';
import { portUse } from './ports';
import { linkPoolDemands, maxPoolNeed, portNumber, type VGroup, type VLink, type VirtualTopo } from './virtual';
import { parseYaml, type YamlValue } from './yaml';

/**
 * Procurement picks of a topology's estimated BOM, saved with the topology (`Topology.bom`). The hardware itself
 * (device types, pool optics and link cables) is in the YAML.
 */
export interface TopoBomSettings {
  /**
   * Procurement SKU picks:
   * - `<itemTypeId>` -> `ItemVariant.id` for devices and optics in `Device BOM` (and legacy fallback for cables);
   * - `link:<linkName>` -> `ItemVariant.id` for per-link cable picks in `Link BOM`.
   * Absent = Generic item.
   */
  items?: Record<string, string>;
}

/** Key in `TopoBomSettings.items` for a per-link cable SKU pick (`link:<linkName>`, or `link:<linkName>#<n>` for duplicate link names). */
export function linkPickKey(linkName: string, occurrence = 0): string {
  return occurrence > 0 ? `link:${linkName}#${occurrence + 1}` : `link:${linkName}`;
}

/** Distinct `TopoBomSettings.items` pick keys for `names` in YAML order (`link:<name>` for the first occurrence, disambiguated on duplicates). */
export function topoLinkPickKeys(names: readonly string[]): string[] {
  const counts = new Map<string, number>();
  const used = new Set<string>();
  return names.map((name) => {
    let occ = counts.get(name) ?? 0;
    let key = linkPickKey(name, occ);
    while (used.has(key)) {
      occ += 1;
      key = linkPickKey(name, occ);
    }
    counts.set(name, occ + 1);
    used.add(key);
    return key;
  });
}

function sameNameMultiset(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const counts = new Map<string, number>();
  for (const x of a) counts.set(x, (counts.get(x) ?? 0) + 1);
  for (const y of b) {
    const n = counts.get(y);
    if (!n) return false;
    if (n === 1) counts.delete(y);
    else counts.set(y, n - 1);
  }
  return counts.size === 0;
}

/**
 * Updates one pick in `TopoBomSettings.items`, migrating any legacy shared `items[cableId]` pick onto sibling links
 * when a per-link `link:<name>` cable pick is edited (returning `undefined` when all picks are Generic).
 */
export function withTopoBomPick(
  topo: VirtualTopo,
  items: Record<string, string> | undefined,
  key: string,
  itemId: string | undefined,
  cableId?: string,
): Record<string, string> | undefined {
  const next: Record<string, string> = { ...items };
  if (cableId && key.startsWith('link:') && Object.hasOwn(next, cableId)) {
    const legacyId = next[cableId];
    const pickKeys = topoLinkPickKeys(topo.links.map((l) => l.name));
    topo.links.forEach((l, idx) => {
      const lk = pickKeys[idx]!;
      if (l.cable === cableId && lk !== key && !Object.hasOwn(next, lk)) {
        next[lk] = legacyId;
      }
    });
    delete next[cableId];
  }
  if (itemId) next[key] = itemId;
  else delete next[key];
  return Object.keys(next).length ? next : undefined;
}

function isYamlMap(v: YamlValue | undefined): v is { [k: string]: YamlValue } {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Link names of `doc.topo` in YAML order (matching `parseVirtual`'s `link <n>` fallback), or `undefined` when `src`
 * does not parse cleanly with complete `from`/`to` link objects (so mid-typing edits never discard `link:<name>` picks).
 */
export function parseTopoLinkNames(src: string): string[] | undefined {
  let doc: YamlValue;
  try {
    doc = parseYaml(src);
  } catch {
    return undefined;
  }
  if (doc === undefined || doc === null) return [];
  if (!isYamlMap(doc)) return undefined;
  const rawTopo = doc.topo;
  if (rawTopo === undefined || rawTopo === null) return [];
  if (!Array.isArray(rawTopo)) return undefined;
  const names: string[] = [];
  for (let i = 0; i < rawTopo.length; i += 1) {
    const entry = rawTopo[i];
    if (!isYamlMap(entry) || !isYamlMap(entry.from) || !isYamlMap(entry.to)) {
      return undefined;
    }
    const rawName = entry.name === undefined || entry.name === null ? undefined : String(entry.name).trim();
    names.push(rawName ? rawName : `link ${i + 1}`);
  }
  return names;
}

/**
 * Reconciles `TopoBomSettings.items` across topology source edits:
 * - Carries per-link picks across Link inspector renames or in-place YAML `name:` edits (including disambiguated duplicate names);
 * - Preserves picks untouched when `nextSource` is temporarily unparseable or incomplete while typing;
 * - Prunes orphaned `link:*` keys when links (or groups owning them) are deleted so newly added links start at `Generic`.
 */
export function reconcileTopoBomItems(
  prevSource: string,
  nextSource: string,
  items: Record<string, string> | undefined,
  explicitRename?: { from: string; to: string; index?: number },
): Record<string, string> | undefined {
  if (!items || Object.keys(items).length === 0) return undefined;

  const next: Record<string, string> = { ...items };
  const prevNames = parseTopoLinkNames(prevSource);
  const nextNames = parseTopoLinkNames(nextSource);
  const prevKeys = prevNames ? topoLinkPickKeys(prevNames) : undefined;
  const nextKeys = nextNames ? topoLinkPickKeys(nextNames) : undefined;

  if (!nextNames || !nextKeys) {
    if (explicitRename && explicitRename.from !== explicitRename.to) {
      const oldKey =
        prevKeys && explicitRename.index !== undefined && prevKeys[explicitRename.index]
          ? prevKeys[explicitRename.index]!
          : linkPickKey(explicitRename.from);
      const newKey = linkPickKey(explicitRename.to);
      if (Object.hasOwn(next, oldKey)) {
        next[newKey] = next[oldKey];
        delete next[oldKey];
      }
    }
    return Object.keys(next).length ? next : undefined;
  }

  if (prevNames && prevKeys && prevKeys.length === nextKeys.length) {
    if (!sameNameMultiset(prevNames, nextNames)) {
      const snapshot: Record<string, string> = { ...next };
      for (const pk of prevKeys) {
        delete next[pk];
      }
      for (let i = 0; i < prevKeys.length; i += 1) {
        const pk = prevKeys[i]!;
        const nk = nextKeys[i]!;
        if (Object.hasOwn(snapshot, pk)) {
          next[nk] = snapshot[pk];
        }
      }
    }
  } else if (explicitRename && explicitRename.from !== explicitRename.to) {
    const oldKey = linkPickKey(explicitRename.from);
    const newKey = linkPickKey(explicitRename.to);
    if (Object.hasOwn(next, oldKey)) {
      next[newKey] = next[oldKey];
      if (!nextNames.includes(explicitRename.from)) {
        delete next[oldKey];
      }
    }
  }

  const activeLinkKeys = new Set(nextKeys);
  for (const k of Object.keys(next)) {
    if (k.startsWith('link:') && !activeLinkKeys.has(k)) {
      delete next[k];
    }
  }

  return Object.keys(next).length ? next : undefined;
}

/** One pool of a group as the estimate counts it: per device (the port grid's fill), then over the group. */
export interface PoolEstimate {
  pool: string;
  /** Ports one device uses. */
  ports: number;
  /** Speed of the pool's ports on the device type (one speed). */
  speedGbps?: number;
  /** Device ports (cages) those ports sit in (`etp3a`, `etp3b`: one); shared cages belong to the first pool with a valid effective optic (or first using pool when none has one). */
  cages: number;
  /** Every device of the group uses exactly `ports`; false = an upper bound (uneven sets, filtered ends). */
  exact: boolean;
  /** The pool's optic in those cages: per device, and over the group. */
  optics: { opticId: string; perDevice: number; total: number }[];
}

export interface LaserEstimate {
  groupId: string;
  opticId: string;
  perDevice: number;
  total: number;
}

export interface GroupEstimate {
  group: VGroup;
  /** Device type of the members, when set and in the library. */
  deviceId?: string;
  /** Name of the breakout profile matched to the group's ports (none fits: undefined). */
  profileName?: string;
  pools: PoolEstimate[];
  /** External laser source (`role: 'laser'`, e.g. ELSFP) modules populated by the matched breakout profile. */
  lasers?: LaserEstimate[];
}

/** Cables of one link spec: one cable type joining both ends. */
export interface CableEstimate {
  link: VLink;
  cableId: string;
  /** Links one cable carries (oriented end connectors x lanes each holds); < 1 = a link takes several cables. */
  perCable: number;
  qty: number;
  /** Set when active receptacle count (`usedReceptacles / endCount`) exceeds `Math.ceil(links / perCable)`. */
  receptacleBound?: { count: number; endCount: number };
}

/** One link spec's row in the per-link `Link BOM` (one entry per `VLink` in `virtual.links` order). */
export interface CableBomRow {
  /** Position of the link spec in the YAML `topo` list (`VLink.index`). */
  linkIndex: number;
  link: string;
  fromGroup: string;
  fromRole: string;
  fromDeviceType?: string;
  fromPool: string;
  fromMode: string;
  fromOpticId?: string;
  toGroup: string;
  toRole: string;
  toDeviceType?: string;
  toPool: string;
  toMode: string;
  toOpticId?: string;
  links?: number;
  cableId?: string;
  pickKey?: string;
  itemId?: string;
  vendorModel: string;
  properties?: Record<string, PropertyValue>;
  perCable?: number;
  qty: number;
  derivation: string;
  unitW: number;
  totalW: number;
}

export interface TopoBom {
  groups: GroupEstimate[];
  cables: CableEstimate[];
  cableBom: CableBomRow[];
  /** `Device BOM` lines: one line per device type and optic type (groups without a device type: one line each). */
  lines: BomLine[];
  /** Links over every link spec whose count is known. */
  links: number;
}

export const CABLE_BOM_CSV_HEADERS = [
  'Link',
  'From Group',
  'From Role',
  'From Device Type',
  'From Pool',
  'From Mode',
  'From Optic',
  'To Group',
  'To Role',
  'To Device Type',
  'To Pool',
  'To Mode',
  'To Optic',
  'Links',
  'Cable',
  'Vendor / Model (PN)',
  'Qty',
  'Derivation',
  'Power/pcs',
  'Total W',
] as const;

const fmt = (n: number) => n.toLocaleString('en-US');

function getPickedId(items: Record<string, string> | undefined, key: string): string | undefined {
  return items && Object.hasOwn(items, key) ? items[key] : undefined;
}

/** The item bought for an item type: the topology's pick when it is of that type, else the type's Generic item. */
function itemFor(lib: Library, s: TopoBomSettings, typeId: string): ItemVariant | undefined {
  const picked = lib.variants.get(getPickedId(s.items, typeId));
  return picked && picked.itemId === typeId ? picked : lib.variants.defaultOf(typeId);
}

/**
 * The cable item bought for one link spec: resolves `s.items['link:<linkName>']` first (ignoring stale picks whose
 * `itemId !== cableId`), falling back to `s.items[cableId]` and finally `cableId`'s Generic item.
 */
function linkCableItemFor(
  lib: Library,
  s: TopoBomSettings,
  pickKey: string,
  cableId: string,
): ItemVariant | undefined {
  const perLink = lib.variants.get(getPickedId(s.items, pickKey));
  if (perLink && perLink.itemId === cableId) return perLink;
  const legacy = lib.variants.get(getPickedId(s.items, cableId));
  if (legacy && legacy.itemId === cableId) return legacy;
  return lib.variants.defaultOf(cableId);
}

/**
 * Whether every device of the group uses exactly `ports` of the pool: the ports all devices would use at that rate
 * equal the ports the link specs take (each link takes one port at each end).
 */
function poolExact(v: VirtualTopo, g: VGroup, pool: string, ports: number): boolean {
  let taken = 0;
  for (const l of v.links) {
    for (const e of [l.from, l.to]) {
      if (e.group !== g.name || e.ports !== pool) continue;
      if (l.links === undefined) return false;
      taken += l.links;
    }
  }
  return taken === g.count * ports;
}

/** The cage a pool port sits in: its device port on `hw.device`, or (when no `device_type` is configured) its name without the lane. */
function cageKey(
  g: VGroup,
  hw: GroupHardware,
  data: ReturnType<typeof dataPorts> | undefined,
  name: string,
): string | undefined {
  if (!g.deviceType) {
    const p = portNumber(name);
    return p && `${p.prefix}${p.n}`;
  }
  const resolved = hw.ports.get(name)?.cage;
  if (resolved) return resolved;
  if (!hw.device || !data) return undefined;
  return cageOf(hw.device, data, name)?.ref;
}

/** Pools of a group in pool order: the ports one device uses, the cages they sit in, the optic in them. */
function estimateGroup(
  lib: Library,
  v: VirtualTopo,
  g: VGroup,
  hw: GroupHardware,
  byName: ReadonlyMap<string, VGroup>,
): GroupEstimate {
  const use = portUse(g, v);
  const validDevice = hw.device && isTopoGroupDevice(hw.device) ? hw.device : undefined;
  const data = validDevice ? dataPorts(validDevice) : undefined;
  const poolInputs = Object.entries(g.poolNames).map(([pool, names]) => {
    const used = names.filter((p) => use.owner.has(p));
    const uses = v.links.flatMap((l) => linkPoolDemands(l, byName).filter((d) => d.group === g.name && d.pool === pool));
    const need = Math.round(maxPoolNeed(g, uses, byName));
    const portsResolve = canResolvePoolPorts(lib, g, pool, hw);
    const validOptic = portsResolve ? resolveEffectivePoolOptic(lib, g, pool, hw) : undefined;
    const usedCages: string[] = [];
    if (portsResolve) {
      const seenInPool = new Set<string>();
      for (const p of used) {
        const c = cageKey(g, hw, data, p);
        if (c === undefined || seenInPool.has(c)) continue;
        seenInPool.add(c);
        usedCages.push(c);
      }
    }
    return { pool, used, need, usedCages, validOptic };
  });

  // Shared cages belong to the first pool with a valid effective transceiver (explicit or inherited from a shared cage)
  // so an earlier pool with no valid optic (`not set` or incompatible) never drops a shared cage's transceiver; when no
  // sharing pool has a valid optic, the cage still counts once on the first pool using it.
  const cagesWithValidOptic = new Set<string>();
  for (const { usedCages, validOptic } of poolInputs) {
    if (!validOptic) continue;
    for (const c of usedCages) cagesWithValidOptic.add(c);
  }

  const counted = new Set<string>();
  const pools = poolInputs.map(({ pool, used, need, usedCages, validOptic }): PoolEstimate => {
    let cages = 0;
    for (const c of usedCages) {
      if (counted.has(c)) continue;
      if (!validOptic && cagesWithValidOptic.has(c)) continue;
      counted.add(c);
      cages++;
    }
    const speeds = poolSpeeds(g, hw, pool);
    return {
      pool,
      ports: used.length,
      ...(speeds.length === 1 ? { speedGbps: speeds[0] } : {}),
      cages,
      exact: used.length === need && poolExact(v, g, pool, used.length),
      optics: validOptic && cages ? [{ opticId: validOptic.id, perDevice: cages, total: cages * g.count }] : [],
    };
  });
  const lasers: LaserEstimate[] = [];
  const device = hw.device;
  if (device && g.count > 0 && device.ports.some((p) => p.role === 'laser')) {
    const activeProfile =
      hw.profile ?? (Object.keys(g.poolNames).length === 0 ? findProfile(device, device.defaultProfileId) : undefined);
    if (activeProfile) {
      for (const lg of device.ports) {
        if (lg.role !== 'laser') continue;
        const perOptic = new Map<string, number>();
        for (let i = 1; i <= lg.count; i++) {
          const r = resolvePort(lib, device, `${lg.id}/${i}`, activeProfile);
          if (r?.optic) perOptic.set(r.optic.id, (perOptic.get(r.optic.id) ?? 0) + 1);
        }
        for (const [opticId, perDevice] of perOptic) {
          lasers.push({ groupId: lg.id, opticId, perDevice, total: perDevice * g.count });
        }
      }
    }
  }
  return {
    group: g,
    deviceId: hw.device?.id,
    profileName: hw.profile?.name,
    pools,
    ...(lasers.length ? { lasers } : {}),
  };
}

function poolMode(g: VGroup | undefined, ghw: GroupHardware | undefined, pool: string): string {
  if (!g || !ghw) return '';
  const modes = [...new Set((g.poolNames[pool] ?? []).map((n) => ghw.ports.get(n)?.mode).filter((m): m is string => !!m))];
  return modes.join('/');
}

/**
 * Cables per link spec: computed from `link.cable` using oriented end connector counts, `fanout / cablesPerPort`,
 * and physical receptacle component packing (`planLinkCables`).
 */
function estimateCables(lib: Library, v: VirtualTopo, hw: ReadonlyMap<string, GroupHardware>): CableEstimate[] {
  const byName = new Map(v.groups.map((g) => [g.name, g]));
  const out: CableEstimate[] = [];
  for (const l of v.links) {
    if (l.links === undefined || !l.cable) continue;
    const cable = lib.cableMedia.get(l.cable);
    if (!cable) continue;
    const planned = planLinkCables(lib, v, l, cable, hw, byName);
    if (!planned) continue;
    out.push({
      link: l,
      cableId: cable.id,
      perCable: planned.perCable,
      qty: planned.qty,
      ...(planned.receptacleBound ? { receptacleBound: planned.receptacleBound } : {}),
    });
  }
  return out;
}

/** How a cable quantity follows from the links (or active receptacles on partially populated pods). */
function cableDerivation(c: CableEstimate): string {
  if (c.receptacleBound) {
    const { count, endCount } = c.receptacleBound;
    return `${c.link.name} ${fmt(count)} receptacles${endCount > 1 ? ` ÷ ${fmt(endCount)}` : ''}`;
  }
  const per = c.perCable === 1 ? '' : c.perCable > 1 ? ` ÷ ${fmt(c.perCable)}` : ` × ${fmt(1 / c.perCable)}`;
  return `${c.link.name} ${fmt(c.link.links ?? 0)}${per}`;
}

function buildCableBom(
  lib: Library,
  v: VirtualTopo,
  hw: ReadonlyMap<string, GroupHardware>,
  cables: readonly CableEstimate[],
  s: TopoBomSettings,
): CableBomRow[] {
  const byName = new Map(v.groups.map((g) => [g.name, g]));
  const estByLinkIdx = new Map(cables.map((c) => [c.link.index, c]));
  const pickKeys = topoLinkPickKeys(v.links.map((l) => l.name));

  return v.links.map((l, rowIdx): CableBomRow => {
    const ga = byName.get(l.from.group);
    const gb = byName.get(l.to.group);
    const fromOpticId =
      ga?.poolOptics[l.from.ports] ??
      (ga ? resolveEffectivePoolOptic(lib, ga, l.from.ports, hw.get(l.from.group))?.id : undefined);
    const toOpticId =
      gb?.poolOptics[l.to.ports] ??
      (gb ? resolveEffectivePoolOptic(lib, gb, l.to.ports, hw.get(l.to.group))?.id : undefined);
    const est = estByLinkIdx.get(l.index);
    const media = l.cable ? lib.cableMedia.get(l.cable) : undefined;
    const pickKey = pickKeys[rowIdx]!;
    const it = media ? linkCableItemFor(lib, s, pickKey, media.id) : undefined;
    const unitW = cableAssemblyPowerW(it, media);
    const qty = est?.qty ?? 0;

    return {
      linkIndex: l.index,
      link: l.name,
      fromGroup: l.from.group,
      fromRole: ga?.role ?? '',
      ...(ga?.deviceType ? { fromDeviceType: ga.deviceType } : {}),
      fromPool: l.from.ports,
      fromMode: poolMode(ga, hw.get(l.from.group), l.from.ports),
      ...(fromOpticId ? { fromOpticId } : {}),
      toGroup: l.to.group,
      toRole: gb?.role ?? '',
      ...(gb?.deviceType ? { toDeviceType: gb.deviceType } : {}),
      toPool: l.to.ports,
      toMode: poolMode(gb, hw.get(l.to.group), l.to.ports),
      ...(toOpticId ? { toOpticId } : {}),
      ...(l.links !== undefined ? { links: l.links } : {}),
      ...(l.cable ? { cableId: l.cable } : {}),
      ...(media ? { pickKey } : {}),
      ...(it ? { itemId: it.id } : {}),
      vendorModel: media ? variantLabel(it) : '',
      ...(it?.properties ? { properties: it.properties } : {}),
      ...(est ? { perCable: est.perCable } : {}),
      qty,
      derivation: est ? cableDerivation(est) : '',
      unitW,
      totalW: unitW * qty,
    };
  });
}

/**
 * Estimated BOM of a virtual topology:
 * - `lines` (`Device BOM`): each group's devices as its `device_type` and each pool's optic in every cage its used
 *   ports sit in, merged by item type with derivation notes (`t0 512 + t1 256`);
 * - `cableBom` (`Link BOM`): one row per `topo:` link spec in `virtual.links` order, with per-link `Vendor / Model (PN)`
 *   (`link:<linkName>`, falling back to `items[cableId]`).
 * Housings, trunks, racks and power distribution need the physical layout and are not estimated.
 */
export function estimateTopoBom(
  lib: Library,
  v: VirtualTopo,
  s: TopoBomSettings,
  hw: ReadonlyMap<string, GroupHardware> = topoHardware(lib, v),
): TopoBom {
  const byName = new Map(v.groups.map((g) => [g.name, g]));
  const groups = v.groups.map((g) => estimateGroup(lib, v, g, hw.get(g.name)!, byName));
  const cables = estimateCables(lib, v, hw);
  const cableBom = buildCableBom(lib, v, hw, cables, s);
  const lines: BomLine[] = [];
  const merged = new Map<string, { line: BomLine; parts: string[] }>();
  const add = (line: BomLine, qty: number, part: string) => {
    let m = merged.get(line.key);
    if (!m) { m = { line, parts: [] }; merged.set(line.key, m); lines.push(line); }
    m.line.qty += qty;
    m.parts.push(part);
  };
  for (const { group: g, deviceId } of groups) {
    const d = lib.devices.get(deviceId);
    if (!d) {
      add({ key: `group:${g.name}`, kind: 'device', item: `${g.role || g.name} (no device type)`, category: '', vendorModel: '', qty: 0, unitW: 0, notes: [] },
        g.count, `${g.name} ${fmt(g.count)}`);
      continue;
    }
    const it = itemFor(lib, s, d.id);
    add({ key: `device:${d.id}`, kind: 'device', item: d.name, category: traitsOf(d.category).label, itemTypeId: d.id, pickKey: d.id,
      itemId: it?.id, vendorModel: variantLabel(it), qty: 0, unitW: withItemSpecs(d, it).power.typicalW, notes: [], properties: it?.properties },
    g.count, `${g.name} ${fmt(g.count)}`);
  }
  for (const { group: g, pools, lasers } of groups) {
    for (const p of pools) {
      for (const { opticId, perDevice, total } of p.optics) {
        const o = lib.optics.get(opticId)!;
        const it = itemFor(lib, s, o.id);
        add({ key: `optic:${o.id}`, kind: 'optic', item: o.name, category: 'Optic', itemTypeId: o.id, pickKey: o.id, itemId: it?.id,
          vendorModel: variantLabel(it), qty: 0, unitW: opticPowerW(it, o), notes: [], properties: it?.properties },
        total, `${g.name} ${p.pool} ${fmt(g.count)} × ${p.exact ? '' : '≤'}${fmt(perDevice)}`);
      }
    }
    for (const { groupId, opticId, perDevice, total } of lasers ?? []) {
      const o = lib.optics.get(opticId);
      if (!o || total <= 0) continue;
      const it = itemFor(lib, s, o.id);
      add({ key: `optic:${o.id}`, kind: 'optic', item: o.name, category: 'Optic', itemTypeId: o.id, pickKey: o.id, itemId: it?.id,
        vendorModel: variantLabel(it), qty: 0, unitW: opticPowerW(it, o), notes: [], properties: it?.properties },
      total, `${g.name} ${groupId} ${fmt(g.count)} × ${fmt(perDevice)}`);
    }
  }
  for (const { line, parts } of merged.values()) line.notes = [parts.join(' + ')];
  return { groups, cables, cableBom, lines, links: v.links.reduce((n, l) => n + (l.links ?? 0), 0) };
}

function escapeCsvCell(v: string | number): string {
  const s = String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Custom properties shown as columns in `Link BOM` and `Export Link BOM CSV` (`showInBom` + `appliesTo: 'cable'`). */
export function cableBomPropertyDefs(defs: readonly PropertyDef[]): PropertyDef[] {
  return defs.filter((d) => d.showInBom && d.appliesTo.includes('cable'));
}

/** Export per-link `CableBomRow` entries as RFC-4180 CSV, including `Show in BOM` cable custom properties. */
export function cableBomToCsv(
  lib: Library,
  rows: readonly CableBomRow[],
  defs: readonly PropertyDef[] = [],
): string {
  const cableProps = cableBomPropertyDefs(defs);
  const pnIdx = CABLE_BOM_CSV_HEADERS.indexOf('Vendor / Model (PN)') + 1;
  const headers = [
    ...CABLE_BOM_CSV_HEADERS.slice(0, pnIdx),
    ...cableProps.map((d) => d.name),
    ...CABLE_BOM_CSV_HEADERS.slice(pnIdx),
  ];
  const out: string[] = [headers.map(escapeCsvCell).join(',')];
  for (const r of rows) {
    const fromDevName = r.fromDeviceType ? (lib.devices.get(r.fromDeviceType)?.name ?? r.fromDeviceType) : '';
    const fromOpticName = r.fromOpticId ? (lib.optics.get(r.fromOpticId)?.name ?? r.fromOpticId) : '';
    const toDevName = r.toDeviceType ? (lib.devices.get(r.toDeviceType)?.name ?? r.toDeviceType) : '';
    const toOpticName = r.toOpticId ? (lib.optics.get(r.toOpticId)?.name ?? r.toOpticId) : '';
    const cableName = r.cableId ? (lib.cableMedia.get(r.cableId)?.name ?? r.cableId) : '';
    const propCells = cableProps.map((d) => (r.cableId ? formatValue(d, valueOf(r, d)) : ''));
    out.push(
      [
        r.link,
        r.fromGroup,
        r.fromRole,
        fromDevName,
        r.fromPool,
        r.fromMode,
        fromOpticName,
        r.toGroup,
        r.toRole,
        toDevName,
        r.toPool,
        r.toMode,
        toOpticName,
        r.links ?? '',
        cableName,
        r.vendorModel,
        ...propCells,
        r.qty,
        r.derivation,
        r.unitW,
        r.totalW,
      ]
        .map(escapeCsvCell)
        .join(','),
    );
  }
  return out.join('\n');
}

/** Header of the per-item power column (typical W of one piece, from the picked item). */
export const POWER_PCS_HEADER = 'Power/pcs';

/**
 * Columns of the estimated BOM: the rack BOM's without "SI may adjust", Qty with thousands separators (topology
 * quantities run to tens of thousands), the derivation after Qty, and Power/pcs before Total W (Qty x Power/pcs).
 */
export function topoBomColumns(defs: readonly PropertyDef[]): BomColumn[] {
  const cols = bomColumns(defs).filter((c) => c.header !== SI_HEADER)
    .map((c) => (c.header === 'Qty' ? { ...c, cell: (l: BomLine) => fmt(l.qty) } : c));
  const qty = cols.findIndex((c) => c.header === 'Qty') + 1;
  const total = cols.findIndex((c) => c.header === 'Total W');
  return [
    ...cols.slice(0, qty),
    { header: 'Derivation', cell: (l) => l.notes.join('; ') },
    ...cols.slice(qty, total),
    { header: POWER_PCS_HEADER, numeric: true, power: true, cell: (l) => (l.unitW ? l.unitW : '') },
    ...cols.slice(total),
  ];
}

/** Export `Device BOM` lines as RFC-4180 CSV matching `topoBomColumns` (plain numeric `Qty`, `Power/pcs`, `Total W`). */
export function deviceBomToCsv(lines: readonly BomLine[], defs: readonly PropertyDef[] = []): string {
  const cols = topoBomColumns(defs);
  const rows: (string | number)[][] = [
    cols.map((c) => c.header),
    ...lines.map((l) =>
      cols.map((c) => {
        if (c.header === 'Qty') return l.qty;
        if (c.power) return c.header === 'Total W' ? lineTotalW(l) : l.unitW;
        return c.cell(l);
      }),
    ),
  ];
  return rows.map((r) => r.map(escapeCsvCell).join(',')).join('\n');
}

/**
 * Build unified topology procurement lines (`Device BOM` devices + optics followed by `Link BOM` cables):
 * - Merges valid cabled links (`r.cableId` with `r.qty > 0`) sharing `(r.cableId, resolvedItemId)` while keeping
 *   distinct vendor SKUs (`ItemVariant`s) of the same `CableMedia` on separate lines;
 * - Emits `<linkName> (no cable)` placeholder rows for unconfigured links (`!r.cableId` and `r.links > 0`);
 * - Omits incompatible/unknown cable rows whose `qty === 0`.
 */
export function buildUnifiedTopoBomLines(lib: Library, bom: Pick<TopoBom, 'lines' | 'cableBom'>): BomLine[] {
  const out: BomLine[] = [...bom.lines];
  const skuCountByCable = new Map<string, Set<string>>();
  for (const r of bom.cableBom) {
    if (!r.cableId || r.qty <= 0) continue;
    const resolvedItemId = r.itemId ?? lib.variants.defaultOf(r.cableId)?.id ?? '';
    let skus = skuCountByCable.get(r.cableId);
    if (!skus) {
      skus = new Set();
      skuCountByCable.set(r.cableId, skus);
    }
    skus.add(resolvedItemId);
  }

  const mergedCables = new Map<string, { line: BomLine; parts: string[] }>();
  for (const r of bom.cableBom) {
    if (!r.cableId) {
      if (r.links !== undefined && r.links > 0) {
        out.push({
          key: `link:${r.linkIndex}:${r.link}`,
          kind: 'cable',
          item: `${r.link} (no cable)`,
          category: 'Cable',
          vendorModel: '',
          qty: r.links,
          unitW: 0,
          notes: [`${r.link} ${fmt(r.links)}`],
        });
      }
      continue;
    }
    if (r.qty <= 0) continue;

    const resolvedItemId = r.itemId ?? lib.variants.defaultOf(r.cableId)?.id ?? '';
    const compoundKey = `${r.cableId}\u0000${resolvedItemId}`;
    let entry = mergedCables.get(compoundKey);
    if (!entry) {
      const multiSku = (skuCountByCable.get(r.cableId)?.size ?? 0) > 1;
      const line: BomLine = {
        key: multiSku && resolvedItemId ? `cable:${r.cableId}#${resolvedItemId}` : `cable:${r.cableId}`,
        kind: 'cable',
        item: lib.cableMedia.get(r.cableId)?.name ?? r.cableId,
        category: 'Cable',
        itemTypeId: r.cableId,
        ...(resolvedItemId ? { itemId: resolvedItemId } : {}),
        vendorModel: r.vendorModel,
        qty: 0,
        unitW: r.unitW,
        notes: [],
        ...(r.properties ? { properties: r.properties } : {}),
      };
      entry = { line, parts: [] };
      mergedCables.set(compoundKey, entry);
      out.push(line);
    }
    entry.line.qty += r.qty;
    if (r.derivation) entry.parts.push(r.derivation);
  }

  for (const { line, parts } of mergedCables.values()) {
    line.notes = parts.length ? [parts.join(' + ')] : [];
  }
  return out;
}

/** Export unified topology BOM (`Device BOM` + `Link BOM`) as RFC-4180 CSV (`<filename>-bom.csv`). */
export function unifiedTopoBomToCsv(
  lib: Library,
  bom: Pick<TopoBom, 'lines' | 'cableBom'>,
  defs: readonly PropertyDef[] = [],
): string {
  return deviceBomToCsv(buildUnifiedTopoBomLines(lib, bom), defs);
}
