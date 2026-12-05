import type { Library } from '../library/library';
import { lineTotalW, type BomLine } from '../bom/types';
import { bomColumns, isBuiltinBomColumn, SI_HEADER, type BomColumn } from '../bom/columns';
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
  resolveGroupPortOverlaps,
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

export type TopoLinkEditHint =
  | { readonly kind?: 'rename'; readonly from: string; readonly to: string; readonly index?: number }
  | { readonly kind: 'delete'; readonly indices: readonly number[] }
  | { readonly kind: 'insert'; readonly indices: readonly number[] };

interface ParsedTopoLink {
  readonly index: number;
  readonly explicitName?: string;
  readonly effectiveName: string;
  readonly pickKey: string;
  readonly fromGroup: string;
  readonly fromPorts: string;
  readonly fromKey: string;
  readonly toGroup: string;
  readonly toPorts: string;
  readonly toKey: string;
  readonly patternKey: string;
  readonly mapKey: string;
  readonly cableKey: string;
  readonly bodyKey: string;
  readonly fullKey: string;
}

function canonicalYaml(v: YamlValue | undefined): string {
  if (v === undefined || v === null) return '';
  if (Array.isArray(v)) return `[${v.map((item) => canonicalYaml(item)).join(',')}]`;
  if (typeof v === 'object') {
    const keys = Object.keys(v).sort();
    return `{${keys
      .filter((k) => v[k] !== undefined && v[k] !== null)
      .map((k) => `${JSON.stringify(k)}:${canonicalYaml(v[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(String(v).trim());
}

function scalarField(v: YamlValue | undefined): string {
  return v === undefined || v === null || typeof v === 'object' ? '' : String(v).trim();
}

function parseTopoLinks(src: string): ParsedTopoLink[] | undefined {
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

  const rawEntries: Omit<ParsedTopoLink, 'pickKey'>[] = [];
  for (let i = 0; i < rawTopo.length; i += 1) {
    const entry = rawTopo[i];
    if (!isYamlMap(entry) || !isYamlMap(entry.from) || !isYamlMap(entry.to)) {
      return undefined;
    }
    const explicitName = scalarField(entry.name) || undefined;
    const effectiveName = explicitName ?? `link ${i + 1}`;
    const fromGroup = scalarField(entry.from.group);
    const fromPorts = scalarField(entry.from.ports);
    const fromKey = canonicalYaml(entry.from);
    const toGroup = scalarField(entry.to.group);
    const toPorts = scalarField(entry.to.ports);
    const toKey = canonicalYaml(entry.to);
    const patternKey = canonicalYaml(entry.pattern);
    const mapKey = canonicalYaml(entry.map);
    const cableKey = scalarField(entry.cable);
    const bodyKey = `${fromKey}\u0000${toKey}\u0000${patternKey}\u0000${mapKey}\u0000${cableKey}`;
    const fullKey = `${explicitName ?? ''}\u0000${bodyKey}`;
    rawEntries.push({
      index: i,
      ...(explicitName !== undefined ? { explicitName } : {}),
      effectiveName,
      fromGroup,
      fromPorts,
      fromKey,
      toGroup,
      toPorts,
      toKey,
      patternKey,
      mapKey,
      cableKey,
      bodyKey,
      fullKey,
    });
  }

  const pickKeys = topoLinkPickKeys(rawEntries.map((e) => e.effectiveName));
  return rawEntries.map((e, idx) => ({ ...e, pickKey: pickKeys[idx]! }));
}

/**
 * Link names of `doc.topo` in YAML order (matching `parseVirtual`'s `link <n>` fallback), or `undefined` when `src`
 * does not parse cleanly with complete `from`/`to` link objects (so mid-typing edits never discard `link:<name>` picks).
 */
export function parseTopoLinkNames(src: string): string[] | undefined {
  return parseTopoLinks(src)?.map((l) => l.effectiveName);
}

function partialBodyScore(p: ParsedTopoLink, n: ParsedTopoLink): number {
  let s = 0;
  if (p.fromKey === n.fromKey) s += 800;
  else if (p.fromGroup && p.fromGroup === n.fromGroup) s += 250;
  else if (p.fromPorts && p.fromPorts === n.fromPorts) s += 100;

  if (p.toKey === n.toKey) s += 800;
  else if (p.toGroup && p.toGroup === n.toGroup) s += 250;
  else if (p.toPorts && p.toPorts === n.toPorts) s += 100;

  if (p.patternKey === n.patternKey) s += 200;
  if (p.mapKey && p.mapKey === n.mapKey) s += 150;
  if (p.cableKey && p.cableKey === n.cableKey) s += 300;
  return s;
}

function linkSimilarity(
  p: ParsedTopoLink,
  n: ParsedTopoLink,
  sameLength: boolean,
  renameHint?: { from: string; to: string },
): number {
  if (p.fullKey === n.fullKey) return 10_000;
  if (
    renameHint &&
    renameHint.from !== renameHint.to &&
    p.effectiveName === renameHint.from &&
    n.effectiveName === renameHint.to
  ) {
    return 9_500;
  }
  if (p.bodyKey === n.bodyKey) return 8_000;
  if (p.explicitName !== undefined && p.explicitName === n.explicitName) {
    return 5_000 + partialBodyScore(p, n);
  }
  if (p.fromKey === n.fromKey && p.toKey === n.toKey) {
    const base = p.explicitName === n.explicitName ? 3_500 : 2_500;
    return (
      base +
      (p.patternKey === n.patternKey ? 200 : 0) +
      (p.mapKey && p.mapKey === n.mapKey ? 150 : 0) +
      (p.cableKey && p.cableKey === n.cableKey ? 300 : 0)
    );
  }
  if (sameLength && p.explicitName === undefined && n.explicitName === undefined) {
    const oneEndMatches = p.fromKey === n.fromKey || p.toKey === n.toKey;
    const portsMatch = Boolean(p.fromPorts && p.fromPorts === n.fromPorts && p.toPorts && p.toPorts === n.toPorts);
    const groupsMatch = Boolean(p.fromGroup && p.fromGroup === n.fromGroup && p.toGroup && p.toGroup === n.toGroup);
    const sameIdxRelated =
      p.index === n.index &&
      Boolean(
        (p.fromGroup && p.fromGroup === n.fromGroup) ||
          (p.toGroup && p.toGroup === n.toGroup) ||
          (p.fromPorts && p.fromPorts === n.fromPorts) ||
          (p.toPorts && p.toPorts === n.toPorts) ||
          (p.cableKey && p.cableKey === n.cableKey),
      );
    if (oneEndMatches || portsMatch || groupsMatch || sameIdxRelated) {
      return 1_000 + partialBodyScore(p, n) + (p.index === n.index ? 100 : 0);
    }
  }
  return 0;
}

function maxWeightMatching(weights: readonly (readonly number[])[]): [number, number][] {
  const m = weights.length;
  const n = m > 0 ? weights[0]!.length : 0;
  if (m === 0 || n === 0) return [];

  const transposed = m > n;
  const rows = transposed ? n : m;
  const cols = transposed ? m : n;

  const u = new Float64Array(rows + 1);
  const v = new Float64Array(cols + 1);
  const p = new Int32Array(cols + 1);
  const way = new Int32Array(cols + 1);
  const minv = new Float64Array(cols + 1);
  const used = new Uint8Array(cols + 1);

  for (let i = 1; i <= rows; i += 1) {
    p[0] = i;
    let j0 = 0;
    minv.fill(Infinity);
    used.fill(0);
    do {
      used[j0] = 1;
      const i0 = p[j0]!;
      let delta = Infinity;
      let j1 = 0;
      for (let j = 1; j <= cols; j += 1) {
        if (used[j]) continue;
        const w = transposed ? weights[j - 1]![i0 - 1]! : weights[i0 - 1]![j - 1]!;
        const cur = -w - u[i0]! - v[j]!;
        if (cur < minv[j]!) {
          minv[j] = cur;
          way[j] = j0;
        }
        if (minv[j]! < delta) {
          delta = minv[j]!;
          j1 = j;
        }
      }
      for (let j = 0; j <= cols; j += 1) {
        if (used[j]) {
          u[p[j]!] += delta;
          v[j] -= delta;
        } else {
          minv[j] -= delta;
        }
      }
      j0 = j1;
    } while (p[j0] !== 0);

    do {
      const j1 = way[j0]!;
      p[j0] = p[j1]!;
      j0 = j1;
    } while (j0 !== 0);
  }

  const pairs: [number, number][] = [];
  for (let j = 1; j <= cols; j += 1) {
    const i = p[j]!;
    if (i === 0) continue;
    const prevIdx = transposed ? j - 1 : i - 1;
    const nextIdx = transposed ? i - 1 : j - 1;
    if (weights[prevIdx]![nextIdx]! > 0) {
      pairs.push([prevIdx, nextIdx]);
    }
  }
  pairs.sort((a, b) => a[0] - b[0]);
  return pairs;
}

function matchWindow(
  prev: readonly ParsedTopoLink[],
  next: readonly ParsedTopoLink[],
  sameLength: boolean,
  renameHint?: { from: string; to: string },
): [number, number][] {
  const m = prev.length;
  const n = next.length;
  if (m === 0 || n === 0) return [];

  const maxDim = Math.max(m, n) + 1;
  const simScale = 4 * maxDim * maxDim * maxDim;
  const sims: number[][] = [];
  const weights: number[][] = [];

  for (let i = 0; i < m; i += 1) {
    const p = prev[i]!;
    const simRow: number[] = [];
    const wRow: number[] = [];
    for (let j = 0; j < n; j += 1) {
      const sim = linkSimilarity(p, next[j]!, sameLength, renameHint);
      simRow.push(sim);
      if (sim <= 0) {
        wRow.push(0);
      } else {
        const alignDist = Math.min(Math.abs(i - j), Math.abs(m - i - (n - j)));
        const posBonus = ((maxDim - alignDist) * 2 + (i === j ? 1 : 0)) * maxDim + (maxDim - 1 - j);
        wRow.push(sim * simScale + posBonus);
      }
    }
    sims.push(simRow);
    weights.push(wRow);
  }

  const pairs = maxWeightMatching(weights);

  // Eliminate equal-similarity crossings so identical or tied links keep their relative YAML order.
  let swapped = true;
  while (swapped) {
    swapped = false;
    for (let a = 0; a < pairs.length; a += 1) {
      for (let b = a + 1; b < pairs.length; b += 1) {
        const [i1, j1] = pairs[a]!;
        const [i2, j2] = pairs[b]!;
        if (j1 > j2) {
          const curSim = sims[i1]![j1]! + sims[i2]![j2]!;
          const uncrossedSim = sims[i1]![j2]! + sims[i2]![j1]!;
          if (uncrossedSim >= curSim && sims[i1]![j2]! > 0 && sims[i2]![j1]! > 0) {
            pairs[a] = [i1, j2];
            pairs[b] = [i2, j1];
            swapped = true;
          }
        }
      }
    }
  }

  return pairs;
}

function matchTopoLinks(
  prev: readonly ParsedTopoLink[],
  next: readonly ParsedTopoLink[],
  hint?: TopoLinkEditHint,
): [number, number][] {
  if (prev.length === 0 || next.length === 0) return [];

  if (!hint && prev.length === next.length && prev.every((p, i) => p.fullKey === next[i]!.fullKey)) {
    return prev.map((_, i): [number, number] => [i, i]);
  }

  if (hint?.kind === 'delete') {
    const deleted = new Set(hint.indices.filter((idx) => idx >= 0 && idx < prev.length));
    if (deleted.size > 0 && prev.length - deleted.size === next.length) {
      const pairs: [number, number][] = [];
      let nextIdx = 0;
      for (let i = 0; i < prev.length; i += 1) {
        if (deleted.has(i)) continue;
        pairs.push([i, nextIdx]);
        nextIdx += 1;
      }
      return pairs;
    }
  }

  if (hint?.kind === 'insert') {
    const inserted = new Set(hint.indices.filter((idx) => idx >= 0 && idx < next.length));
    if (inserted.size > 0 && prev.length + inserted.size === next.length) {
      const pairs: [number, number][] = [];
      let prevIdx = 0;
      for (let j = 0; j < next.length; j += 1) {
        if (inserted.has(j)) continue;
        pairs.push([prevIdx, j]);
        prevIdx += 1;
      }
      return pairs;
    }
  }

  const renameHint =
    hint && (!hint.kind || hint.kind === 'rename') ? { from: hint.from, to: hint.to, index: hint.index } : undefined;
  if (
    renameHint &&
    renameHint.index !== undefined &&
    prev.length === next.length &&
    renameHint.index >= 0 &&
    renameHint.index < prev.length
  ) {
    return prev.map((_, i): [number, number] => [i, i]);
  }

  const sameLength = prev.length === next.length;
  if (Math.max(prev.length, next.length) > 128) {
    let prefix = 0;
    while (prefix < prev.length && prefix < next.length && prev[prefix]!.fullKey === next[prefix]!.fullKey) {
      prefix += 1;
    }
    let suffix = 0;
    while (
      suffix < prev.length - prefix &&
      suffix < next.length - prefix &&
      prev[prev.length - 1 - suffix]!.fullKey === next[next.length - 1 - suffix]!.fullKey
    ) {
      suffix += 1;
    }
    const prefixPairs: [number, number][] = Array.from({ length: prefix }, (_, i) => [i, i]);
    const suffixPairs: [number, number][] = Array.from({ length: suffix }, (_, k) => [
      prev.length - suffix + k,
      next.length - suffix + k,
    ]);
    const midPrev = prev.slice(prefix, prev.length - suffix);
    const midNext = next.slice(prefix, next.length - suffix);
    const midPairs =
      Math.max(midPrev.length, midNext.length) <= 128
        ? matchWindow(midPrev, midNext, sameLength, renameHint).map(
            ([pi, nj]): [number, number] => [prefix + pi, prefix + nj],
          )
        : [];
    return [...prefixPairs, ...midPairs, ...suffixPairs];
  }

  return matchWindow(prev, next, sameLength, renameHint);
}

/**
 * Reconciles `TopoBomSettings.items` across topology source edits:
 * - Carries per-link picks across Link inspector edits, renames, reorderings, insertions, and deletions
 *   (including unnamed `link <n>` links and disambiguated duplicate link names);
 * - Preserves picks untouched when `nextSource` is temporarily unparseable or incomplete while typing;
 * - Prunes orphaned `link:*` keys when links (or groups owning them) are deleted so newly added links start at `Generic`.
 */
export function reconcileTopoBomItems(
  prevSource: string,
  nextSource: string,
  items: Record<string, string> | undefined,
  linkEdit?: TopoLinkEditHint,
): Record<string, string> | undefined {
  if (!items || Object.keys(items).length === 0) return undefined;

  const next: Record<string, string> = { ...items };
  const prevLinks = parseTopoLinks(prevSource);
  const nextLinks = parseTopoLinks(nextSource);
  const renameHint =
    linkEdit && (!linkEdit.kind || linkEdit.kind === 'rename') ? linkEdit : undefined;

  if (!nextLinks) {
    if (renameHint && renameHint.from !== renameHint.to) {
      const oldKey =
        prevLinks && renameHint.index !== undefined && prevLinks[renameHint.index]
          ? prevLinks[renameHint.index]!.pickKey
          : linkPickKey(renameHint.from);
      const newKey = linkPickKey(renameHint.to);
      if (Object.hasOwn(next, oldKey)) {
        next[newKey] = next[oldKey];
        delete next[oldKey];
      }
    }
    return Object.keys(next).length ? next : undefined;
  }

  if (prevLinks) {
    const prevLinkPicks = prevLinks.map((l) => (Object.hasOwn(next, l.pickKey) ? next[l.pickKey] : undefined));
    for (const k of Object.keys(next)) {
      if (k.startsWith('link:')) {
        delete next[k];
      }
    }
    for (const [prevIdx, nextIdx] of matchTopoLinks(prevLinks, nextLinks, linkEdit)) {
      const picked = prevLinkPicks[prevIdx];
      if (picked !== undefined) {
        next[nextLinks[nextIdx]!.pickKey] = picked;
      }
    }
    return Object.keys(next).length ? next : undefined;
  }

  if (renameHint && renameHint.from !== renameHint.to) {
    const oldKey = linkPickKey(renameHint.from);
    const newKey = linkPickKey(renameHint.to);
    if (Object.hasOwn(next, oldKey)) {
      next[newKey] = next[oldKey];
      if (!nextLinks.some((l) => l.effectiveName === renameHint.from)) {
        delete next[oldKey];
      }
    }
  }

  const activeLinkKeys = new Set(nextLinks.map((l) => l.pickKey));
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
  const overlapState = resolveGroupPortOverlaps(lib, g, hw);
  const poolInputs = Object.entries(g.poolNames).map(([pool, names]) => {
    const usedCount = use.used.get(pool) ?? 0;
    const used = names.slice(0, usedCount);
    const uses = v.links.flatMap((l) => linkPoolDemands(l, byName).filter((d) => d.group === g.name && d.pool === pool));
    const need = Math.round(maxPoolNeed(g, uses, byName));
    const portsResolve = canResolvePoolPorts(lib, g, pool, hw);
    const validOptic = portsResolve ? resolveEffectivePoolOptic(lib, g, pool, hw) : undefined;
    const collidingSlots = overlapState.collidingSlotsByPool.get(pool);
    const usedCages: string[] = [];
    if (portsResolve) {
      const seenInPool = new Set<string>();
      for (let s = 0; s < used.length; s++) {
        if (collidingSlots?.has(s)) continue;
        const c = cageKey(g, hw, data, used[s]);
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
  const cols = bomColumns(defs)
    .filter((c) => !isBuiltinBomColumn(c, 'si', SI_HEADER))
    .map((c) => (isBuiltinBomColumn(c, 'qty', 'Qty') ? { ...c, cell: (l: BomLine) => fmt(l.qty) } : c));
  const qty = cols.findIndex((c) => isBuiltinBomColumn(c, 'qty', 'Qty')) + 1;
  const total = cols.findIndex((c) => isBuiltinBomColumn(c, 'total-w', 'Total W'));
  return [
    ...cols.slice(0, qty),
    { key: 'derivation', header: 'Derivation', cell: (l) => l.notes.join('; ') },
    ...cols.slice(qty, total),
    { key: 'power-pcs', header: POWER_PCS_HEADER, numeric: true, power: true, cell: (l) => (l.unitW ? l.unitW : '') },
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
        if (isBuiltinBomColumn(c, 'qty', 'Qty')) return l.qty;
        if (c.power) return isBuiltinBomColumn(c, 'total-w', 'Total W') ? lineTotalW(l) : l.unitW;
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
