import { parseYaml, YamlError, type YamlValue } from './yaml';
import type { DiagramView } from './diagram';
import type { TopoBomSettings } from './bom';

export const TOPOLOGY_SCHEMA = 'dc-lab/topology@1';

/** A topology file kept in the project: its YAML source (spec/10-topology-compiler.md). */
export interface Topology {
  schema?: typeof TOPOLOGY_SCHEMA;
  id: string;
  name: string;
  source: string;
  /** Diagram view: moved and collapsed group boxes. */
  view?: DiagramView;
  /** Items bought for the estimated BOM's lines. */
  bom?: TopoBomSettings;
}

export type GroupRowPosition = 'center' | 'ends';

/**
 * A partition key: `count` sets of `size` devices, size derived (the group's count ÷ count; inside each set of the
 * `per` keys ÷ their counts too), or uneven `sizes` per value (size 0).
 */
export interface Partition { key: string; count: number; size: number; sizes?: Record<string, number>; /** Shape holds inside each set of these keys. */ per?: string[] }
export interface VGroup {
  name: string;
  role: string;
  count: number;
  /** Optional device ID template (`"{dc.id}-{group.role}-{device.index:3}"`). */
  idFormat?: string;
  partitions: Partition[];
  /**
   * Device type of every member: an item type id of the Devices module. A pool port's number is its device port:
   * `fe1` = port 1 of port group `fe`; any other prefix counts the data ports in order (`etp12b` = data port 12,
   * lane b of its breakout).
   */
  deviceType?: string;
  /** Optional Rack Designer template binding (`RackDesign.id`); multiple groups may share one multi-tier rack design. */
  rackDesign?: string;
  /** Optional intra-row placement preference: middle-of-row (`'center'`, default when omitted) or symmetric row ends (`'ends'`). */
  rowPosition?: GroupRowPosition;
  /** Pool name -> optic type in its ports' cages (Optics module id), when set. */
  poolOptics: Record<string, string>;
  /** Pool name -> number of ports. */
  pools: Record<string, number>;
  /** Pool name -> ports per top-level list entry (a pool listed as several entries, e.g. one per peer slot). */
  poolSlots: Record<string, number[]>;
  /** Pool name -> its port names, in pool order. */
  poolNames: Record<string, string[]>;
}
export interface VEnd { group: string; key?: string; ports: string; filters: Record<string, string> }
export interface VLink {
  /** Position of the spec in the file's `topo` list. */
  index: number;
  name: string;
  from: VEnd;
  to: VEnd;
  pattern: 'mesh' | 'round-robin';
  perPair: number;
  map: { from: string[]; to: string }[];
  /** Cable type joining both ends of the link (Optics & Cables module id), when set. */
  cable?: string;
  /** Links the spec generates, from partition sizes (undefined when it cannot be derived). */
  links?: number;
  /** Instance pairs (from instances that find a peer). */
  pairs?: number;
  /** Devices in one from / to instance (after filters). */
  fromSize?: number;
  toSize?: number;
  /** From instances per to instance (map fan-in; 1 without a map). */
  fanIn?: number;
  /** Ports one from / to device uses for this spec. */
  fromPorts?: number;
  toPorts?: number;
}
export interface DcSpec {
  id?: string;
  rowBlocks?: number;
  rowsPerBlock?: number;
  tilesPerRow?: number;
  rowPowerKw?: number;
}
export interface Problem { line?: number; message: string }
export interface VirtualTopo {
  name: string;
  dc?: DcSpec;
  groups: VGroup[];
  links: VLink[];
  problems: Problem[];
}

type Obj = { [k: string]: YamlValue };
const isObj = (v: YamlValue | undefined): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: YamlValue | undefined) => (v === undefined || v === null ? undefined : String(v));
const num = (v: YamlValue | undefined) => (typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : undefined);
const posInt = (v: YamlValue | undefined): number | undefined => {
  if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 1 ? v : undefined;
  if (typeof v === 'string' && /^\d+$/.test(v.trim())) {
    const n = Number(v.trim());
    return Number.isSafeInteger(n) && n >= 1 ? n : undefined;
  }
  return undefined;
};
const posNum = (v: YamlValue | undefined): number | undefined => {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? v : undefined;
  if (typeof v === 'string' && /^\d+(\.\d+)?$/.test(v.trim())) {
    const n = Number(v.trim());
    return Number.isFinite(n) && n > 0 ? n : undefined;
  }
  return undefined;
};

/** Expands one pool entry: `etp{1-2}{a-c}`, `x{1,7}`, zero-padded ranges keep their width. */
export function expandPorts(pat: string): string[] {
  const m = /\{([^}]*)\}/.exec(pat);
  if (!m) return [pat];
  const items: string[] = [];
  for (const part of m[1].split(',')) {
    const r = /^([^-]+)-([^-]+)$/.exec(part);
    if (r && /^\d+$/.test(r[1]) && /^\d+$/.test(r[2])) {
      const w = r[1].startsWith('0') ? r[1].length : 0;
      for (let i = Number(r[1]); i <= Number(r[2]); i++) items.push(String(i).padStart(w, '0'));
    } else if (r && r[1].length === 1 && r[2].length === 1) {
      for (let c = r[1].charCodeAt(0); c <= r[2].charCodeAt(0); c++) items.push(String.fromCharCode(c));
    } else items.push(part);
  }
  return items.flatMap((it) => expandPorts(pat.slice(0, m.index) + it + pat.slice(m.index + m[0].length)));
}

/** Keys of the optional top-level `dc` map. */
export const DC_KEYS = ['id', 'row_blocks', 'rows_per_block', 'tiles_per_row', 'row_power_kw'];
/** Keys of a device set group, in the order the file writes them. */
export const GROUP_KEYS = ['role', 'count', 'id_format', 'partitions', 'device_type', 'rack_design', 'row_position', 'ports'];
/** Keys of a partition: equal sets (`count`, a set's size derived) or uneven `sizes`. */
export const PARTITION_KEYS = ['key', 'count', 'sizes', 'per'];
/** Keys of a pool written as a map. */
export const POOL_KEYS = ['ports', 'optic'];
/** Keys of a link spec, in the order the file writes them. */
export const LINK_KEYS = ['name', 'from', 'to', 'pattern', 'map', 'cable'];

/** The keys of a map its schema does not define, as a problem (`<where> takes a, b, not x`). */
function extraKeys(where: string, m: Obj, keys: string[]): Problem[] {
  const extra = Object.keys(m).filter((k) => !keys.includes(k));
  return extra.length ? [{ message: `${where} takes ${keys.join(', ')}, not ${extra.join(', ')}` }] : [];
}

/** A pool port's prefix, number and lane: `etp12c` = etp, port 12, lane c (index 2); `fe1` = fe, port 1, no lane. */
export function portNumber(name: string): { prefix: string; n: number; lane?: number } | undefined {
  const m = /^(.*?)(\d+)([a-z])?$/.exec(name);
  return m ? { prefix: m[1], n: Number(m[2]), ...(m[3] ? { lane: m[3].charCodeAt(0) - 97 } : {}) } : undefined;
}

/** A pool: a string or (nested) list of entries, in order. */
export function poolPorts(v: YamlValue | undefined): string[] {
  if (typeof v === 'string') return expandPorts(v);
  if (Array.isArray(v)) return v.flatMap(poolPorts);
  return [];
}

/** Numbers in a filter range: "1-15", "3", "1-3,7". */
function rangeSize(v: string): number | undefined {
  let n = 0;
  for (const part of v.split(',')) {
    const r = /^(\d+)-(\d+)$/.exec(part.trim());
    if (r) n += Number(r[2]) - Number(r[1]) + 1;
    else if (/^\d+$/.test(part.trim())) n += 1;
    else return undefined;
  }
  return n;
}

/** Variables of a key template: "${su}.${plane}" -> [su, plane]. */
export function keyVars(key: string): string[] {
  return [...key.matchAll(/\$\{([\w.-]+)\}/g)].map((m) => m[1]);
}

/** Parses the virtual part (device_set_groups + topo) of a topology file. */
export function parseVirtual(source: string): VirtualTopo {
  const problems: Problem[] = [];
  let doc: YamlValue;
  try {
    doc = parseYaml(source);
  } catch (e) {
    return { name: '', groups: [], links: [], problems: [{ line: e instanceof YamlError ? e.line : undefined, message: (e as Error).message }] };
  }
  if (!isObj(doc)) return { name: '', groups: [], links: [], problems: [{ message: 'The file must be a map (topology, device_set_groups, topo, ...).' }] };
  let dc: DcSpec | undefined;
  if (doc.dc !== undefined) {
    if (!isObj(doc.dc)) problems.push({ message: 'dc: must be a map' });
    else {
      problems.push(...extraKeys('dc', doc.dc, DC_KEYS));
      const dcId = str(doc.dc.id);
      const readPosInt = (key: 'row_blocks' | 'rows_per_block' | 'tiles_per_row'): number | undefined => {
        const raw = doc.dc && isObj(doc.dc) ? doc.dc[key] : undefined;
        if (raw === undefined) return undefined;
        const parsed = posInt(raw);
        if (parsed === undefined) {
          problems.push({ message: `dc.${key}: must be a positive integer (>= 1)` });
        }
        return parsed;
      };
      const rowBlocks = readPosInt('row_blocks');
      const rowsPerBlock = readPosInt('rows_per_block');
      const tilesPerRow = readPosInt('tiles_per_row');
      let rowPowerKw: number | undefined;
      if (doc.dc.row_power_kw !== undefined) {
        rowPowerKw = posNum(doc.dc.row_power_kw);
        if (rowPowerKw === undefined) {
          problems.push({ message: 'dc.row_power_kw: must be a positive number (> 0)' });
        }
      }
      dc = {
        ...(dcId !== undefined ? { id: dcId } : {}),
        ...(rowBlocks !== undefined ? { rowBlocks } : {}),
        ...(rowsPerBlock !== undefined ? { rowsPerBlock } : {}),
        ...(tilesPerRow !== undefined ? { tilesPerRow } : {}),
        ...(rowPowerKw !== undefined ? { rowPowerKw } : {}),
      };
    }
  }
  const groups: VGroup[] = [];
  const dsg = doc.device_set_groups;
  if (!isObj(dsg)) problems.push({ message: 'device_set_groups: missing or not a map' });
  else for (const [name, g] of Object.entries(dsg)) {
    if (!isObj(g)) { problems.push({ message: `group ${name}: not a map` }); continue; }
    problems.push(...extraKeys(`group ${name}`, g, GROUP_KEYS));
    const rawCount = g.count;
    const count = posInt(rawCount);
    if (rawCount === undefined || rawCount === null) {
      problems.push({ message: `group ${name}: count missing` });
    } else if (count === undefined) {
      problems.push({ message: `group ${name}: count must be a positive integer (>= 1)` });
    }
    if (!str(g.role)) problems.push({ message: `group ${name}: role missing` });
    const partitions: Partition[] = [];
    for (const p of Array.isArray(g.partitions) ? g.partitions : []) {
      if (!isObj(p) || !str(p.key)) { problems.push({ message: `group ${name}: partition needs a key` }); continue; }
      problems.push(...extraKeys(`group ${name}: partition ${p.key}`, p, PARTITION_KEYS));
      if (isObj(p.sizes)) {
        const sizes = Object.fromEntries(Object.entries(p.sizes).map(([k, v]) => [k, num(v) ?? 0]));
        const total = Object.values(sizes).reduce((a, b) => a + b, 0);
        if (count !== undefined && total !== count) problems.push({ message: `group ${name}: partition ${p.key} sizes add up to ${total}, count is ${count}` });
        partitions.push({ key: String(p.key), count: Object.keys(sizes).length, size: 0, sizes });
        continue;
      }
      if (p.count === undefined || p.count === null) {
        problems.push({ message: `group ${name}: partition ${p.key} needs a count (or sizes)` });
        continue;
      }
      const c = posInt(p.count);
      if (c === undefined) {
        problems.push({ message: `group ${name}: partition ${p.key} count must be a positive integer (>= 1)` });
        continue;
      }
      const per = Array.isArray(p.per) ? p.per.map(String) : [];
      partitions.push({ key: String(p.key), count: c, size: 0, ...(per.length ? { per } : {}) });
    }
    // A set's size follows from the group's count (inside each set of the `per` keys, from theirs).
    for (const p of partitions) {
      if (p.sizes) continue;
      const outer = (p.per ?? []).reduce((n, k) => n * (partitions.find((x) => x.key === k)?.count || 1), 1);
      const devices = (count ?? 0) / outer;
      p.size = devices / p.count;
      if (count !== undefined && !Number.isInteger(p.size)) {
        problems.push({ message: `group ${name}: partition ${p.key}: ${devices} devices${outer === 1 ? '' : ` per ${p.per!.join(' x ')} set`} do not split into ${p.count} equal sets (give sizes)` });
      }
    }
    const pools: Record<string, number> = {};
    const poolSlots: Record<string, number[]> = {};
    const poolNames: Record<string, string[]> = {};
    const poolOptics: Record<string, string> = {};
    if (isObj(g.ports)) for (const [k, raw] of Object.entries(g.ports)) {
      // A pool is its ports, or a map of its ports with the optic they take.
      let v: YamlValue | undefined = raw;
      if (isObj(raw)) {
        v = raw.ports;
        if (v === undefined) problems.push({ message: `group ${name}: pool ${k} has no ports` });
        problems.push(...extraKeys(`group ${name}: pool ${k}`, raw, POOL_KEYS));
        const optic = str(raw.optic);
        if (optic) poolOptics[k] = optic;
      }
      poolNames[k] = poolPorts(v);
      pools[k] = poolNames[k].length;
      if (Array.isArray(v) && v.length > 1) poolSlots[k] = v.map((e) => poolPorts(e).length);
    }
    const deviceType = str(g.device_type);
    const idFormat = str(g.id_format);
    let rackDesign: string | undefined;
    if (g.rack_design !== undefined) {
      if (g.rack_design === null) {
        problems.push({ message: `group ${name}: rack_design must not be empty` });
      } else if (typeof g.rack_design === 'object') {
        problems.push({ message: `group ${name}: rack_design must be a string` });
      } else {
        const trimmedRackDesign = String(g.rack_design).trim();
        if (!trimmedRackDesign) {
          problems.push({ message: `group ${name}: rack_design must not be empty` });
        } else {
          rackDesign = trimmedRackDesign;
        }
      }
    }
    let rowPosition: GroupRowPosition | undefined;
    if (g.row_position !== undefined) {
      const trimmedRowPosition = typeof g.row_position === 'string' ? g.row_position.trim() : '';
      if (trimmedRowPosition === 'center' || trimmedRowPosition === 'ends') {
        rowPosition = trimmedRowPosition;
      } else {
        problems.push({ message: `group ${name}: row_position must be "center" or "ends"` });
      }
    }
    groups.push({
      name, role: str(g.role) ?? '', count: count ?? 0, ...(idFormat ? { idFormat } : {}), partitions,
      ...(deviceType ? { deviceType } : {}), ...(rackDesign ? { rackDesign } : {}), ...(rowPosition ? { rowPosition } : {}),
      poolOptics, pools, poolSlots, poolNames,
    });
  }
  const byName = new Map(groups.map((g) => [g.name, g]));
  const links: VLink[] = [];
  const seenLinkNames = new Set<string>();
  const topo = doc.topo;
  if (topo !== undefined && !Array.isArray(topo)) problems.push({ message: 'topo: must be a list' });
  for (const [index, t] of (Array.isArray(topo) ? topo : []).entries()) {
    if (!isObj(t)) continue;
    const rawName = str(t.name);
    const trimmedName = rawName?.trim();
    if (rawName !== undefined && !trimmedName) {
      problems.push({ message: `link ${index + 1}: name must not be empty` });
    }
    const name = trimmedName ? trimmedName : `link ${index + 1}`;
    if (seenLinkNames.has(name)) {
      problems.push({ message: `topo: duplicate link name "${name}"` });
    } else {
      seenLinkNames.add(name);
    }
    problems.push(...extraKeys(name, t, LINK_KEYS));
    const end = (v: YamlValue | undefined, side: string): VEnd | undefined => {
      if (!isObj(v)) { problems.push({ message: `${name}: ${side} missing` }); return undefined; }
      const group = str(v.group) ?? '';
      const g = byName.get(group);
      if (!g) problems.push({ message: `${name}: ${side} group "${group}" is not defined` });
      const ports = str(v.ports) ?? '';
      if (g && !(ports in g.pools)) problems.push({ message: `${name}: ${side} group ${group} has no port pool "${ports}"` });
      const key = str(v.key);
      if (key !== undefined && !keyVars(key).length) problems.push({ message: `${name}: ${side} key "${key}" has no \${variable}` });
      for (const k of key ? keyVars(key) : []) {
        if (g && !g.partitions.some((p) => p.key === k)) problems.push({ message: `${name}: ${side} key uses \${${k}}, not a partition key of ${group}` });
      }
      const filters: Record<string, string> = {};
      if (isObj(v.filters)) for (const [k, fv] of Object.entries(v.filters)) {
        filters[k] = String(fv);
        const base = k.endsWith('.index') ? k.slice(0, -6) : k;
        if (g && !g.partitions.some((p) => p.key === base)) problems.push({ message: `${name}: ${side} filter ${k}: ${base} is not a partition key of ${group}` });
      }
      return { group, key, ports, filters };
    };
    const from = end(t.from, 'from'); const to = end(t.to, 'to');
    const pt = isObj(t.pattern) ? t.pattern : {};
    const type = str(pt.type);
    if (type !== 'mesh' && type !== 'round-robin') problems.push({ message: `${name}: pattern type must be mesh or round-robin` });
    let perPair = 1;
    if (pt.per_pair !== undefined && pt.per_pair !== null) {
      const parsedPerPair = posInt(pt.per_pair);
      if (parsedPerPair === undefined) {
        problems.push({ message: `${name}: pattern per_pair must be a positive integer (>= 1)` });
      } else {
        perPair = parsedPerPair;
      }
    }
    const map = (Array.isArray(t.map) ? t.map : []).filter(isObj).map((m) => ({
      from: (Array.isArray(m.from) ? m.from : [m.from]).map((x) => String(x)), to: String(m.to),
    }));
    for (const m of Array.isArray(t.map) ? t.map : []) {
      if (isObj(m) && (typeof m.to !== 'string' || (Array.isArray(m.from) && m.from.some((x) => typeof x !== 'string')))) {
        problems.push({ message: `${name}: map values must be strings ("1", not 1)` }); break;
      }
    }
    if (!from || !to) continue;
    const cable = str(t.cable);
    const link: VLink = {
      index, name, from, to, pattern: type === 'round-robin' ? 'round-robin' : 'mesh', perPair, map,
      ...(cable ? { cable } : {}),
    };
    Object.assign(link, linkCount(link, byName));
    links.push(link);
  }
  for (const l of links) {
    const ga = byName.get(l.from.group); const gb = byName.get(l.to.group);
    const a = ga && instances(ga, l.from); const b = gb && instances(gb, l.to);
    if (!ga || !gb || !a || !b) continue;
    l.fromPorts = devicePorts(l, 'from', a, b);
    l.fromSize = a.size;
    l.toPorts = devicePorts(l, 'to', a, b);
    l.toSize = b.size;
    l.fanIn = pairingShape(l, a, b).fanIn;
    for (const d of linkPoolDemands(l, byName)) {
      const g = byName.get(d.group);
      if (!g || !(d.pool in g.pools)) continue;
      const have = g.pools[d.pool];
      if (d.ports > have) {
        problems.push({ message: `${l.name}: each ${g.name} device needs ${d.ports} ports, pool ${d.pool} has ${have}` });
      }
    }
  }
  // Cumulative pool check across multiple links sharing the same (group, pool).
  for (const g of groups) {
    for (const [pool, have] of Object.entries(g.pools)) {
      const uses = links.flatMap((l) => linkPoolDemands(l, byName).filter((d) => d.group === g.name && d.pool === pool));
      const distinctLinkIndices = new Set(uses.map((u) => u.linkIndex));
      if (distinctLinkIndices.size < 2) continue;
      if (uses.some((u) => u.ports > have)) continue;
      const need = maxPoolNeed(g, uses);
      if (need > have) {
        const seenIdx = new Set<number>();
        const linkLabels: string[] = [];
        for (const u of uses) {
          if (seenIdx.has(u.linkIndex)) continue;
          seenIdx.add(u.linkIndex);
          linkLabels.push(u.linkName);
        }
        problems.push({
          message: `group ${g.name}: pool ${pool} needs ${need} ports per device across ${linkLabels.join(', ')}, pool ${pool} has ${have}`,
        });
      }
    }
  }
  return { name: str(doc.topology) ?? '', ...(dc ? { dc } : {}), groups, links, problems };
}

/** Instances of an end: how many, devices per instance (mean), and devices in the largest instance. */
interface Inst { n: number; size: number; max: number }

function instances(g: VGroup, e: VEnd): Inst | undefined {
  const vars = e.key ? keyVars(e.key) : [];
  let n = 1;
  for (const v of vars) {
    const p = g.partitions.find((x) => x.key === v);
    if (!p) return undefined;
    n *= p.count;
  }
  let size = g.count / n;
  // Uneven sets (`sizes`): the largest one bounds the ports a device needs.
  let max = size;
  for (const v of vars) {
    const p = g.partitions.find((x) => x.key === v)!;
    if (p.sizes && vars.length === 1) max = Math.max(...Object.values(p.sizes));
  }
  for (const [k, v] of Object.entries(e.filters)) {
    const p = g.partitions.find((x) => x.key === (k.endsWith('.index') ? k.slice(0, -6) : k));
    if (!p) return undefined;
    if (k.endsWith('.index')) {
      const r = rangeSize(v);
      if (r === undefined || !p.size) return undefined;
      size = (size * r) / p.size;
      max = (max * r) / p.size;
    } else {
      const share = p.sizes ? (p.sizes[v] ?? 0) / g.count : 1 / p.count;
      if (vars.includes(p.key)) { n = Math.max(1, n / p.count); } else { size *= share; max *= share; }
    }
  }
  return { n, size, max };
}

interface PairingShape {
  pairs: number;
  fanIn: number;
  fanOut: number;
}

function pairingShape(l: VLink, a: Inst, b: Inst): PairingShape {
  if (l.map.length > 0) {
    const byTo = new Map<string, number>();
    const byFrom = new Map<string, number>();
    let pairs = 0;
    for (const m of l.map) {
      const toKey = l.to.key ? m.to : '';
      byTo.set(toKey, (byTo.get(toKey) ?? 0) + m.from.length);
      for (const fk of m.from) {
        const fromKey = l.from.key ? fk : '';
        byFrom.set(fromKey, (byFrom.get(fromKey) ?? 0) + 1);
        pairs++;
      }
    }
    return {
      pairs,
      fanIn: Math.max(1, ...byTo.values()),
      fanOut: Math.max(1, ...byFrom.values()),
    };
  }
  if (l.from.key && l.to.key) return { pairs: Math.min(a.n, b.n), fanIn: 1, fanOut: 1 };
  if (l.from.key && !l.to.key) return { pairs: a.n, fanIn: a.n, fanOut: 1 };
  if (!l.from.key && l.to.key) return { pairs: b.n, fanIn: 1, fanOut: b.n };
  return { pairs: 1, fanIn: 1, fanOut: 1 };
}

function sameFilters(a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>): boolean {
  const ak = Object.keys(a);
  if (ak.length !== Object.keys(b).length) return false;
  return ak.every((k) => Object.hasOwn(b, k) && a[k] === b[k]);
}

/** True when `from` and `to` pair each member instance of the same group with itself. */
export function isSelfInstanceLink(l: Pick<VLink, 'from' | 'to' | 'map'>): boolean {
  return (
    l.from.group === l.to.group &&
    !l.map.length &&
    (l.from.key ?? '') === (l.to.key ?? '') &&
    sameFilters(l.from.filters, l.to.filters)
  );
}

function matchesFilterValue(val: string, expr: string): boolean {
  return expr.split(',').some((raw) => {
    const part = raw.trim();
    if (!part) return false;
    const r = /^(\d+)-(\d+)$/.exec(part);
    if (r) return /^\d+$/.test(val) && Number(val) >= Number(r[1]) && Number(val) <= Number(r[2]);
    return part === val;
  });
}

function filterKeyDomain(g: VGroup, fk: string): string[] | undefined {
  const isIdx = fk.endsWith('.index');
  const base = isIdx ? fk.slice(0, -6) : fk;
  const p = g.partitions.find((x) => x.key === base);
  if (!p) return undefined;
  if (isIdx) {
    const n = Math.max(0, Math.round(p.size));
    return n > 0 ? Array.from({ length: n }, (_, i) => String(i + 1)) : undefined;
  }
  if (p.sizes) return Object.keys(p.sizes);
  return p.count > 0 ? Array.from({ length: p.count }, (_, i) => String(i + 1)) : undefined;
}

function disjointSameGroupEnds(g: VGroup, l: VLink): boolean {
  if (l.from.group !== l.to.group) return false;
  if (l.map.length > 0 && l.from.key && l.to.key && l.from.key === l.to.key) {
    const fromKeys = new Set(l.map.flatMap((m) => m.from));
    if (l.map.every((m) => !fromKeys.has(m.to))) return true;
  }
  for (const k of Object.keys(l.from.filters)) {
    if (!Object.hasOwn(l.to.filters, k)) continue;
    const dom = filterKeyDomain(g, k);
    if (dom && !dom.some((v) => matchesFilterValue(v, l.from.filters[k]) && matchesFilterValue(v, l.to.filters[k]))) {
      return true;
    }
  }
  return false;
}

/** Per-(group, pool) port demand of one link spec on a single device. */
export interface PoolDemand {
  linkIndex: number;
  linkName: string;
  group: string;
  pool: string;
  ports: number;
  filters: Record<string, string>;
}

/** Per-(group, pool) port demands of a link spec, accounting for undirected intra-group meshes and single-pool rings. */
export function linkPoolDemands(l: VLink, groups?: ReadonlyMap<string, VGroup>): PoolDemand[] {
  const out: PoolDemand[] = [];
  if (l.fromPorts === undefined || l.toPorts === undefined) return out;
  if (l.from.group === l.to.group && l.from.ports === l.to.ports) {
    if (isSelfInstanceLink(l) && l.pattern === 'mesh') {
      return [{ linkIndex: l.index, linkName: l.name, group: l.from.group, pool: l.from.ports, ports: l.fromPorts, filters: l.from.filters }];
    }
    const g = groups?.get(l.from.group);
    if (g && disjointSameGroupEnds(g, l)) {
      return [
        { linkIndex: l.index, linkName: l.name, group: l.from.group, pool: l.from.ports, ports: l.fromPorts, filters: l.from.filters },
        { linkIndex: l.index, linkName: l.name, group: l.to.group, pool: l.to.ports, ports: l.toPorts, filters: l.to.filters },
      ];
    }
    return [{
      linkIndex: l.index,
      linkName: l.name,
      group: l.from.group,
      pool: l.from.ports,
      ports: l.fromPorts + l.toPorts,
      filters: sameFilters(l.from.filters, l.to.filters) ? l.from.filters : {},
    }];
  }
  return [
    { linkIndex: l.index, linkName: l.name, group: l.from.group, pool: l.from.ports, ports: l.fromPorts, filters: l.from.filters },
    { linkIndex: l.index, linkName: l.name, group: l.to.group, pool: l.to.ports, ports: l.toPorts, filters: l.to.filters },
  ];
}

/** Worst-case cumulative ports needed on a single member of `g` across `uses` (respecting disjoint `filters`). */
export function maxPoolNeed(g: VGroup, uses: readonly PoolDemand[]): number {
  if (!uses.length) return 0;
  const fKeys = [...new Set(uses.flatMap((u) => Object.keys(u.filters)))];
  if (!fKeys.length) return uses.reduce((s, u) => s + u.ports, 0);
  const domains: { key: string; reps: string[] }[] = [];
  for (const fk of fKeys) {
    const dom = filterKeyDomain(g, fk);
    if (!dom?.length) continue;
    const seenMasks = new Set<string>();
    const reps: string[] = [];
    for (const val of dom) {
      const mask = uses.map((u) => (!Object.hasOwn(u.filters, fk) || matchesFilterValue(val, u.filters[fk]) ? '1' : '0')).join('');
      if (!seenMasks.has(mask)) {
        seenMasks.add(mask);
        reps.push(val);
      }
    }
    domains.push({ key: fk, reps });
  }
  if (!domains.length) return uses.reduce((s, u) => s + u.ports, 0);
  let best = 0;
  const chosen: Record<string, string> = {};
  const search = (idx: number) => {
    if (idx === domains.length) {
      let sum = 0;
      for (const u of uses) {
        const ok = domains.every(({ key }) => !Object.hasOwn(u.filters, key) || matchesFilterValue(chosen[key], u.filters[key]));
        if (ok) sum += u.ports;
      }
      if (sum > best) best = sum;
      return;
    }
    const { key, reps } = domains[idx];
    for (const val of reps) {
      chosen[key] = val;
      search(idx + 1);
    }
  };
  search(0);
  return best;
}

/** Ports one device of a side needs: its peers times per_pair. */
function devicePorts(l: VLink, side: 'from' | 'to', a: Inst, b: Inst): number {
  const { pairs, fanIn, fanOut } = pairingShape(l, a, b);
  if (pairs <= 0 || a.size <= 0 || b.size <= 0) return 0;
  if (isSelfInstanceLink(l)) {
    if (l.pattern === 'mesh') return Math.ceil(Math.max(0, a.max - 1)) * l.perPair;
    return a.max > 1 ? l.perPair : 0;
  }
  // An unkeyed end without a map pairs with every instance of the keyed end (`n * size` total filtered peers);
  // otherwise an uneven split's largest set (`max`) bounds per-device ports.
  const toPeersOfFrom = !l.from.key && l.to.key && !l.map.length ? b.n * b.size : b.max * fanOut;
  const fromPeersOfTo = l.from.key && !l.to.key && !l.map.length ? a.n * a.size : a.max * fanIn;
  if (l.pattern === 'mesh') return Math.ceil(side === 'from' ? toPeersOfFrom : fromPeersOfTo) * l.perPair;
  return (side === 'from' ? fanOut : Math.ceil(fromPeersOfTo / b.size)) * l.perPair;
}

function linkCount(l: VLink, groups: Map<string, VGroup>): Pick<VLink, 'links' | 'pairs'> {
  const ga = groups.get(l.from.group); const gb = groups.get(l.to.group);
  if (!ga || !gb) return {};
  const a = instances(ga, l.from); const b = instances(gb, l.to);
  if (!a || !b) return {};
  const { pairs } = pairingShape(l, a, b);
  const same = isSelfInstanceLink(l);
  const per = l.pattern === 'mesh'
    ? (same ? (a.size * Math.max(0, a.size - 1)) / 2 : a.size * b.size)
    : (same ? (a.size > 1 ? a.size : 0) : a.size);
  return { pairs, links: Math.round(pairs * per * l.perPair) };
}
