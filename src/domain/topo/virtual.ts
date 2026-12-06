import { parseYaml, YamlError, type YamlValue } from './yaml';
import { planLinkInstanceSlices } from './expand';
import { analyzeGroupPartitions, expandSizesMap, validateGroupPartitions } from './partitions';
import {
  setTopologyBom,
  setTopologyName,
  setTopologySchema,
  setTopologyView,
  TOPOLOGY_SCHEMA,
  topologyBom,
  topologyName,
  topologyView,
  type Topology,
} from './source';

export {
  setTopologyBom,
  setTopologyName,
  setTopologySchema,
  setTopologyView,
  TOPOLOGY_SCHEMA,
  topologyBom,
  topologyName,
  topologyView,
  type Topology,
};

export type GroupRowPosition = 'center' | 'ends';

/**
 * A partition key: `count` equal sets of `size` devices (whole-group flat split when `per` is unset, or inside each
 * set of parent key `per`), or uneven `sizes` per value (`size === 0`).
 */
export interface Partition {
  key: string;
  count: number;
  size: number;
  sizes?: Record<string, number>;
  /** Single parent partition key whose sets this partition splits. */
  per?: string;
  /** Set when the partition entry failed syntax / `per` / `sizes` validation. */
  invalid?: boolean;
}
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
  /** True when every member of `from` / `to` uses `fromPorts` / `toPorts` on this spec; false when an upper bound (`≤`). */
  fromPortsExact?: boolean;
  toPortsExact?: boolean;
}
export interface DcSpec {
  id?: string;
  coloRows?: number;
  coloColumns?: number;
  coloPowerKw?: number;
  rowBlocks?: number;
  rowsPerBlock?: number;
  tilesPerRow?: number;
  rowPowerKw?: number;
}
export interface Problem { line?: number; message: string }
export interface VirtualTopo {
  id: string;
  name: string;
  dc?: DcSpec;
  groups: VGroup[];
  links: VLink[];
  problems: Problem[];
}

type Obj = { [k: string]: YamlValue };
const isObj = (v: YamlValue | undefined): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: YamlValue | undefined) => (v === undefined || v === null ? undefined : String(v));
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

/** Top-level keys of a topology file, in the order the file writes them. */
export const TOP_KEYS = [
  'schema',
  'name',
  'dc',
  'scope',
  'device_set_groups',
  'topo',
  'device_labels',
  'mapping',
  'view',
  'bom',
];
/** Keys of the optional top-level `dc` map. */
export const DC_KEYS = [
  'id',
  'colo_rows',
  'colo_columns',
  'colo_power_kw',
  'row_blocks',
  'rows_per_block',
  'tiles_per_row',
  'row_power_kw',
];
/** Keys of a device set group, in the order the file writes them. */
export const GROUP_KEYS = ['role', 'count', 'id_format', 'partitions', 'device_type', 'rack_design', 'row_position', 'ports'];
/** Keys of a partition: equal sets (`count`, a set's size derived) or uneven `sizes`. */
export const PARTITION_KEYS = ['key', 'count', 'sizes', 'per'];
/** Keys of a pool written as a map. */
export const POOL_KEYS = ['ports', 'optic'];
/** Keys of a link spec, in the order the file writes them. */
export const LINK_KEYS = ['name', 'from', 'to', 'pattern', 'map', 'cable'];
/** Keys of a link spec's `from` / `to` end, in the order the file writes them. */
export const END_KEYS = ['group', 'key', 'ports', 'filters'];
/** Keys of a link spec's `pattern` map. */
export const PATTERN_KEYS = ['type', 'per_pair'];
/** Keys of a link spec's `map[]` entry. */
export const MAP_KEYS = ['from', 'to'];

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

export interface GroupPortCandidate {
  readonly groupId: string;
  readonly prefix: string;
  readonly n: number;
  readonly lane?: number;
}

export type GroupPortMatch =
  | { readonly kind: 'group'; readonly groupId: string; readonly prefix: string; readonly n: number; readonly lane?: number }
  | { readonly kind: 'ambiguous'; readonly candidates: readonly GroupPortCandidate[] }
  | { readonly kind: 'fallback'; readonly parsed: { prefix: string; n: number; lane?: number } }
  | { readonly kind: 'none' };

/**
 * Matches a pool port name against a device's port group ids before falling back to generic `portNumber`:
 * delimited `<groupId><sep><n>[lane]` (`/`, `.`, `_`, `-`) and undelimited `<groupId><n>[lane]` (including ids ending
 * in a digit such as `qsfp28` or `fc2`). Multiple positive matches report `'ambiguous'` rather than guessing.
 */
export function matchPoolPort(
  name: string,
  groupIds: { has(id: string): boolean; keys(): IterableIterator<string> },
): GroupPortMatch {
  const fallback = portNumber(name);
  const candidates: GroupPortCandidate[] = [];

  if (fallback && fallback.prefix) {
    const last = fallback.prefix.charCodeAt(fallback.prefix.length - 1);
    if (last === 47 || last === 46 || last === 95 || last === 45) {
      const stripped = fallback.prefix.replace(/[/._-]+$/, '');
      if (stripped && groupIds.has(stripped)) {
        candidates.push({
          groupId: stripped,
          prefix: fallback.prefix,
          n: fallback.n,
          ...(fallback.lane !== undefined ? { lane: fallback.lane } : {}),
        });
      }
    }
  }

  for (const id of groupIds.keys()) {
    if (!id || !name.startsWith(id)) continue;
    const rest = name.slice(id.length);
    const m = /^(\d+)([a-z])?$/.exec(rest);
    if (!m) continue;
    const n = Number(m[1]);
    const lane = m[2] ? m[2].charCodeAt(0) - 97 : undefined;
    candidates.push({
      groupId: id,
      prefix: id,
      n,
      ...(lane !== undefined ? { lane } : {}),
    });
  }

  const toGroup = (c: GroupPortCandidate): GroupPortMatch => ({
    kind: 'group',
    groupId: c.groupId,
    prefix: c.prefix,
    n: c.n,
    ...(c.lane !== undefined ? { lane: c.lane } : {}),
  });

  if (candidates.length === 1) return toGroup(candidates[0]);
  if (candidates.length > 1) {
    const positive = candidates.filter((c) => c.n >= 1);
    if (positive.length > 1) return { kind: 'ambiguous', candidates: positive };
    return toGroup(positive[0] ?? candidates[0]);
  }
  if (fallback) return { kind: 'fallback', parsed: fallback };
  return { kind: 'none' };
}

/** A pool: a string or (nested) list of entries, in order. */
export function poolPorts(v: YamlValue | undefined): string[] {
  if (typeof v === 'string') return expandPorts(v);
  if (Array.isArray(v)) return v.flatMap(poolPorts);
  return [];
}

/** Variables of a key template: "${su}.${plane}" -> [su, plane]. */
export function keyVars(key: string): string[] {
  return [...key.matchAll(/\$\{([\w.-]+)\}/g)].map((m) => m[1]);
}

/** Parses the virtual part (device_set_groups + topo) of a topology file. */
export function parseVirtual(source: string, id = ''): VirtualTopo {
  const problems: Problem[] = [];
  let doc: YamlValue;
  try {
    doc = parseYaml(source);
  } catch (e) {
    return { id, name: '', groups: [], links: [], problems: [{ line: e instanceof YamlError ? e.line : undefined, message: (e as Error).message }] };
  }
  if (!isObj(doc)) return { id, name: '', groups: [], links: [], problems: [{ message: 'The file must be a map (schema, name, device_set_groups, topo, ...).' }] };
  problems.push(...extraKeys('file', doc, TOP_KEYS));
  if (doc.schema !== undefined && doc.schema !== TOPOLOGY_SCHEMA) {
    const got = doc.schema === null || typeof doc.schema !== 'object' ? String(doc.schema) : JSON.stringify(doc.schema);
    problems.push({ message: `schema: expected "${TOPOLOGY_SCHEMA}", got "${got}"` });
  }
  if (doc.name !== undefined && doc.name !== null && typeof doc.name === 'object') {
    problems.push({ message: 'name: must be a string' });
  }
  const parsedName = doc.name === undefined || doc.name === null || typeof doc.name === 'object' ? '' : String(doc.name);
  let dc: DcSpec | undefined;
  if (doc.dc !== undefined) {
    if (!isObj(doc.dc)) problems.push({ message: 'dc: must be a map' });
    else {
      const extraDcKeys = Object.keys(doc.dc).filter((k) => k !== 'colos' && !DC_KEYS.includes(k));
      if (extraDcKeys.length) {
        problems.push({ message: `dc takes ${DC_KEYS.join(', ')}, not ${extraDcKeys.join(', ')}` });
      }
      if (Object.hasOwn(doc.dc, 'colos')) {
        problems.push({ message: 'dc.colos was replaced by colo_rows × colo_columns' });
      }
      const dcId = Object.hasOwn(doc.dc, 'id') ? str(doc.dc.id) : undefined;
      const readPosInt = (
        key: 'colo_rows' | 'colo_columns' | 'row_blocks' | 'rows_per_block' | 'tiles_per_row',
      ): number | undefined => {
        const raw = doc.dc && isObj(doc.dc) && Object.hasOwn(doc.dc, key) ? doc.dc[key] : undefined;
        if (raw === undefined) return undefined;
        const parsed = posInt(raw);
        if (parsed === undefined) {
          problems.push({ message: `dc.${key}: must be a positive integer (>= 1)` });
        }
        return parsed;
      };
      const readPosNum = (key: 'colo_power_kw' | 'row_power_kw'): number | undefined => {
        const raw = doc.dc && isObj(doc.dc) && Object.hasOwn(doc.dc, key) ? doc.dc[key] : undefined;
        if (raw === undefined) return undefined;
        const parsed = posNum(raw);
        if (parsed === undefined) {
          problems.push({ message: `dc.${key}: must be a positive number (> 0)` });
        }
        return parsed;
      };
      const hasColoRows = Object.hasOwn(doc.dc, 'colo_rows') && doc.dc.colo_rows !== undefined;
      const hasColoColumns = Object.hasOwn(doc.dc, 'colo_columns') && doc.dc.colo_columns !== undefined;
      const coloRows = readPosInt('colo_rows');
      const coloColumns = readPosInt('colo_columns');
      if (hasColoRows !== hasColoColumns) {
        problems.push({ message: 'dc.colo_rows and dc.colo_columns go together' });
      }
      const coloPowerKw = readPosNum('colo_power_kw');
      const rowBlocks = readPosInt('row_blocks');
      const rowsPerBlock = readPosInt('rows_per_block');
      const tilesPerRow = readPosInt('tiles_per_row');
      const rowPowerKw = readPosNum('row_power_kw');
      dc = {
        ...(dcId !== undefined ? { id: dcId } : {}),
        ...(coloRows !== undefined ? { coloRows } : {}),
        ...(coloColumns !== undefined ? { coloColumns } : {}),
        ...(coloPowerKw !== undefined ? { coloPowerKw } : {}),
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
    const seenPartKeys = new Set<string>();
    const definedPartKeys: string[] = [];
    if (g.partitions !== undefined && g.partitions !== null && !Array.isArray(g.partitions)) {
      problems.push({ message: `group ${name}: partitions must be a list` });
    }
    for (const p of Array.isArray(g.partitions) ? g.partitions : []) {
      const rawKey = isObj(p) && typeof p.key !== 'object' ? str(p.key)?.trim() : undefined;
      if (!isObj(p) || !rawKey) {
        problems.push({ message: `group ${name}: partition needs a key` });
        continue;
      }
      problems.push(...extraKeys(`group ${name}: partition ${rawKey}`, p, PARTITION_KEYS));
      if (seenPartKeys.has(rawKey)) {
        problems.push({ message: `group ${name}: duplicate partition key "${rawKey}"` });
        continue;
      }
      seenPartKeys.add(rawKey);
      definedPartKeys.push(rawKey);

      let per: string | undefined;
      let perInvalid = false;
      if (p.per !== undefined && p.per !== null) {
        if (Array.isArray(p.per)) {
          if (p.per.length >= 2) {
            problems.push({
              message: `group ${name}: partition ${rawKey}: per takes one parent key; nest partitions as a chain instead`,
            });
            perInvalid = true;
          } else if (p.per.length === 0) {
            problems.push({ message: `group ${name}: partition ${rawKey}: per must name a parent partition key` });
            perInvalid = true;
          } else {
            const first = p.per[0];
            const parsedPer = first === undefined || first === null || typeof first === 'object' ? '' : String(first).trim();
            if (!parsedPer) {
              problems.push({ message: `group ${name}: partition ${rawKey}: per must name a parent partition key` });
              perInvalid = true;
            } else {
              per = parsedPer;
            }
          }
        } else if (typeof p.per === 'object') {
          problems.push({ message: `group ${name}: partition ${rawKey}: per must be a parent partition key` });
          perInvalid = true;
        } else {
          const parsedPer = String(p.per).trim();
          if (!parsedPer) {
            problems.push({ message: `group ${name}: partition ${rawKey}: per must not be empty` });
            perInvalid = true;
          } else {
            per = parsedPer;
          }
        }
      }

      if (p.sizes !== undefined && p.sizes !== null) {
        if (p.count !== undefined && p.count !== null) {
          problems.push({ message: `group ${name}: partition ${rawKey}: give count or sizes, not both` });
          partitions.push({ key: rawKey, count: 0, size: 0, ...(per ? { per } : {}), invalid: true });
          continue;
        }
        if (!isObj(p.sizes)) {
          problems.push({
            message: Array.isArray(p.sizes)
              ? `group ${name}: partition ${rawKey}: sizes must be a map, not a list`
              : `group ${name}: partition ${rawKey}: sizes must be a map`,
          });
          partitions.push({ key: rawKey, count: 0, size: 0, ...(per ? { per } : {}), invalid: true });
          continue;
        }
        const expanded = expandSizesMap(name, rawKey, p.sizes);
        problems.push(...expanded.problems);
        if (!expanded.sizes) {
          partitions.push({ key: rawKey, count: 0, size: 0, ...(per ? { per } : {}), invalid: true });
          continue;
        }
        partitions.push({
          key: rawKey,
          count: Object.keys(expanded.sizes).length,
          size: 0,
          sizes: expanded.sizes,
          ...(per ? { per } : {}),
          ...(perInvalid ? { invalid: true } : {}),
        });
        continue;
      }

      if (p.count === undefined || p.count === null) {
        problems.push({ message: `group ${name}: partition ${rawKey} needs a count (or sizes)` });
        partitions.push({ key: rawKey, count: 0, size: 0, ...(per ? { per } : {}), invalid: true });
        continue;
      }
      const c = posInt(p.count);
      if (c === undefined) {
        problems.push({ message: `group ${name}: partition ${rawKey} count must be a positive integer (>= 1)` });
        partitions.push({ key: rawKey, count: 0, size: 0, ...(per ? { per } : {}), invalid: true });
        continue;
      }
      partitions.push({
        key: rawKey,
        count: c,
        size: 0,
        ...(per ? { per } : {}),
        ...(perInvalid ? { invalid: true } : {}),
      });
    }
    problems.push(...validateGroupPartitions(name, count, partitions, definedPartKeys));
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
  const invalidMapLinks = new Set<VLink>();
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
        const base = k.endsWith('.index') ? k.slice(0, -6) : k;
        if (g && !g.partitions.some((p) => p.key === base)) problems.push({ message: `${name}: ${side} key uses \${${k}}, not a partition key of ${group}` });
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
    if (t.map !== undefined && t.map !== null && !Array.isArray(t.map)) {
      problems.push({ message: `${name}: map must be a list` });
    }
    const rawMapEntries = Array.isArray(t.map) ? t.map : [];
    const map = rawMapEntries.filter(isObj).map((m) => ({
      from: (Array.isArray(m.from) ? m.from : [m.from]).map((x) => String(x)), to: String(m.to),
    }));
    for (const m of rawMapEntries) {
      if (!isObj(m)) {
        problems.push({ message: `${name}: map entries must be maps ({ from, to })` }); break;
      }
      if (
        typeof m.to !== 'string' ||
        (Array.isArray(m.from) ? m.from.some((x) => typeof x !== 'string') : typeof m.from !== 'string')
      ) {
        problems.push({ message: `${name}: map values must be strings ("1", not 1)` }); break;
      }
    }
    if (rawMapEntries.length > 0 && from && to) {
      const hasFromKey = Boolean(from.key && from.key.trim().length > 0);
      const hasToKey = Boolean(to.key && to.key.trim().length > 0);
      if (!hasFromKey && !hasToKey) {
        problems.push({ message: `${name}: map requires from.key and to.key` });
      } else if (!hasFromKey) {
        problems.push({ message: `${name}: map requires from.key and to.key (from.key is not set)` });
      } else if (!hasToKey) {
        problems.push({ message: `${name}: map requires from.key and to.key (to.key is not set)` });
      }
    }
    if (!from || !to) continue;
    const cable = str(t.cable);
    const link: VLink = {
      index, name, from, to, pattern: type === 'round-robin' ? 'round-robin' : 'mesh', perPair, map,
      ...(cable ? { cable } : {}),
    };
    if (t.map !== undefined && t.map !== null && (!Array.isArray(t.map) || rawMapEntries.length > map.length)) {
      invalidMapLinks.add(link);
    }
    links.push(link);
  }
  for (const l of links) {
    const ga = byName.get(l.from.group); const gb = byName.get(l.to.group);
    if (!ga || !gb) continue;
    const sizing = evaluateLinkSizing(l, ga, gb, byName, invalidMapLinks.has(l));
    if (!sizing) continue;
    l.pairs = sizing.pairs;
    l.links = sizing.links;
    l.fromSize = sizing.fromSize;
    l.toSize = sizing.toSize;
    l.fanIn = sizing.fanIn;
    l.fromPorts = sizing.fromPorts;
    l.toPorts = sizing.toPorts;
    l.fromPortsExact = sizing.fromPortsExact;
    l.toPortsExact = sizing.toPortsExact;
    if (sizing.sharedIntraPoolPorts !== undefined) {
      sharedIntraPortsCache.set(l, sizing.sharedIntraPoolPorts);
    }
    if (sizing.problems?.length) {
      problems.push(...sizing.problems);
    }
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
      const uses = links.flatMap((l) =>
        linkPoolDemands(l, byName).filter((d) => d.group === g.name && d.pool === pool),
      );
      const distinctLinkIndices = new Set(uses.map((u) => u.linkIndex));
      if (distinctLinkIndices.size < 2) continue;
      if (uses.some((u) => u.ports > have)) continue;
      const need = maxPoolNeed(g, uses, byName);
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
  return { id, name: parsedName, ...(dc ? { dc } : {}), groups, links, problems };
}

interface UniformKeySpec {
  readonly literals: readonly string[];
  readonly counts: readonly number[];
}

/** Instances of an end: how many, devices per instance (mean), and devices in the largest instance. */
interface Inst {
  n: number;
  size: number;
  max: number;
  /** Present on the O(1) uniform equal-sized single-chain path (`!byKey`). */
  keySpec?: UniformKeySpec;
  /** Exact `instanceKey -> deviceCount` map when uneven `sizes`, `filters`, `.index`, or multi-root keys are present. */
  byKey?: ReadonlyMap<string, number>;
}

function hasUniformKey(spec: UniformKeySpec, key: string): boolean {
  const { literals, counts } = spec;
  const prefix = literals[0];
  const suffix = literals[literals.length - 1];
  if (!key.startsWith(prefix) || !key.endsWith(suffix)) return false;
  if (key.length < prefix.length + suffix.length) return false;
  let rem = key.slice(prefix.length, key.length - suffix.length);
  for (let i = 0; i < counts.length; i++) {
    let tok: string;
    if (i < counts.length - 1) {
      const sep = literals[i + 1];
      const idx = rem.indexOf(sep);
      if (idx < 0) return false;
      tok = rem.slice(0, idx);
      rem = rem.slice(idx + sep.length);
    } else {
      tok = rem;
    }
    if (!/^\d+$/.test(tok)) return false;
    const n = Number(tok);
    if (!Number.isSafeInteger(n) || n < 1 || n > counts[i] || String(n) !== tok) return false;
  }
  return true;
}

function resolveInstanceSize(inst: Inst, keyed: boolean, key: string): number {
  if (inst.byKey) return inst.byKey.get(key) ?? 0;
  if (!keyed) return key === '' ? inst.size : 0;
  if (inst.keySpec) return hasUniformKey(inst.keySpec, key) ? inst.size : 0;
  return 0;
}

function instances(g: VGroup, e: VEnd): Inst | undefined {
  const vars = e.key ? keyVars(e.key) : [];
  if (e.key !== undefined && vars.length === 0) return undefined;
  for (const v of vars) {
    const base = v.endsWith('.index') ? v.slice(0, -6) : v;
    const p = g.partitions.find((x) => x.key === base);
    if (!p || p.invalid) return undefined;
  }
  const filterEntries = Object.entries(e.filters);
  for (const [k] of filterEntries) {
    const base = k.endsWith('.index') ? k.slice(0, -6) : k;
    const p = g.partitions.find((x) => x.key === base);
    if (!p || p.invalid) return undefined;
  }

  if (!e.key && filterEntries.length === 0) {
    if (g.count <= 0) return { n: 1, size: 0, max: 0 };
    if (g.partitions.length > 0 && !analyzeGroupPartitions(g)) return undefined;
    return { n: 1, size: g.count, max: g.count };
  }

  const model = analyzeGroupPartitions(g);
  if (!model) return undefined;

  // O(1) uniform path: equal-sized partitions along a single `per` chain with no filters and distinct separated vars.
  if (
    e.key &&
    filterEntries.length === 0 &&
    model.allEqual &&
    !vars.some((v) => v.endsWith('.index')) &&
    new Set(vars).size === vars.length &&
    model.areOnSingleChain(vars)
  ) {
    const literals = e.key.split(/\$\{[\w.-]+\}/);
    const separated =
      literals.length === vars.length + 1 &&
      literals.slice(1, -1).every((lit) => /\D/.test(lit));
    if (separated) {
      const counts = vars.map((v) => model.byKey.get(v)!.count);
      const n = counts.reduce((acc, c) => acc * c, 1);
      const size = model.total / n;
      return { n, size, max: size, keySpec: { literals, counts } };
    }
  }

  const usesIndex =
    vars.some((v) => v.endsWith('.index')) ||
    filterEntries.some(([k]) => k.endsWith('.index'));

  const byKey = new Map<string, number>();
  const getProp = (m: number, prop: string): string | undefined => {
    if (prop.endsWith('.index')) {
      const idx = model.indexAt(prop.slice(0, -6), m);
      return idx === undefined ? undefined : String(idx);
    }
    return model.valueAt(prop, m);
  };

  const addSpan = (m: number, weight: number): void => {
    for (let f = 0; f < filterEntries.length; f++) {
      const [fk, expr] = filterEntries[f];
      const val = getProp(m, fk);
      if (val === undefined || !matchesFilterValue(val, expr)) return;
    }
    let instKey = '';
    if (e.key) {
      let missing = false;
      instKey = e.key.replace(/\$\{([\w.-]+)\}/g, (_match, varName: string) => {
        const val = getProp(m, varName);
        if (val === undefined) {
          missing = true;
          return '';
        }
        return val;
      });
      if (missing) return;
    }
    byKey.set(instKey, (byKey.get(instKey) ?? 0) + weight);
  };

  if (!usesIndex) {
    const { leafLayout } = model;
    if (leafLayout.kind === 'explicit') {
      for (let s = 0; s < leafLayout.starts.length; s++) {
        const start = leafLayout.starts[s];
        addSpan(start, leafLayout.ends[s] - start);
      }
    } else if (leafLayout.kind === 'uniform') {
      const step = leafLayout.leafSize;
      for (let m = 0; m < model.total; m += step) {
        addSpan(m, step);
      }
    } else {
      const { period, cutsInPeriod } = leafLayout;
      const reps = model.total / period;
      for (let q = 0; q < reps; q++) {
        const base = q * period;
        for (let c = 0; c < cutsInPeriod.length; c++) {
          const cStart = cutsInPeriod[c];
          const cEnd = c + 1 < cutsInPeriod.length ? cutsInPeriod[c + 1] : period;
          addSpan(base + cStart, cEnd - cStart);
        }
      }
    }
  } else {
    for (let m = 0; m < model.total; m++) {
      addSpan(m, 1);
    }
  }

  if (!e.key) {
    const cnt = byKey.get('') ?? 0;
    return { n: 1, size: cnt, max: cnt, byKey };
  }
  if (byKey.size === 0) {
    return { n: 0, size: 0, max: 0, byKey };
  }
  let totalMatched = 0;
  let max = 0;
  for (const cnt of byKey.values()) {
    totalMatched += cnt;
    if (cnt > max) max = cnt;
  }
  return { n: byKey.size, size: totalMatched / byKey.size, max, byKey };
}

const MAX_MEMBER_SCAN_DEVICES = 262_144;

function totalMatchedDevices(inst: Inst): number {
  if (inst.byKey) {
    let sum = 0;
    for (const cnt of inst.byKey.values()) sum += cnt;
    return sum;
  }
  return Math.round(inst.n * inst.size);
}

function countMatchingUniformKeys(specA: UniformKeySpec, specB: UniformKeySpec): number {
  if (
    specA.literals.length === specB.literals.length &&
    specA.literals.every((lit, i) => lit === specB.literals[i])
  ) {
    let pairs = 1;
    for (let i = 0; i < specA.counts.length; i++) {
      pairs *= Math.min(specA.counts[i], specB.counts[i]);
    }
    return pairs;
  }
  const pA = specA.literals[0];
  const pB = specB.literals[0];
  if (!pA.startsWith(pB) && !pB.startsWith(pA)) return 0;
  const sA = specA.literals[specA.literals.length - 1];
  const sB = specB.literals[specB.literals.length - 1];
  if (!sA.endsWith(sB) && !sB.endsWith(sA)) return 0;

  const totalA = specA.counts.reduce((acc, c) => acc * c, 1);
  const totalB = specB.counts.reduce((acc, c) => acc * c, 1);
  const [iterSpec, testSpec, iterTotal] =
    totalA <= totalB ? [specA, specB, totalA] : [specB, specA, totalB];
  if (iterTotal <= 0) return 0;
  if (iterTotal > MAX_MEMBER_SCAN_DEVICES) return Math.min(totalA, totalB);

  let matches = 0;
  const parts: string[] = new Array(iterSpec.counts.length * 2 + 1);
  for (let i = 0; i < iterSpec.literals.length; i++) {
    parts[i * 2] = iterSpec.literals[i];
  }
  const walk = (depth: number): void => {
    if (depth === iterSpec.counts.length) {
      if (hasUniformKey(testSpec, parts.join(''))) matches++;
      return;
    }
    const limit = iterSpec.counts[depth];
    const slot = depth * 2 + 1;
    for (let v = 1; v <= limit; v++) {
      parts[slot] = String(v);
      walk(depth + 1);
    }
  };
  walk(0);
  return matches;
}

interface MeasuredMemberPorts {
  readonly pairs: number;
  readonly links: number;
  readonly fromCounts: Int32Array;
  readonly toCounts: Int32Array;
}

function measureLinkMemberPorts(
  groups: ReadonlyMap<string, VGroup>,
  link: VLink,
): MeasuredMemberPorts | undefined {
  const ga = groups.get(link.from.group);
  const gb = groups.get(link.to.group);
  if (!ga || !gb) return undefined;
  const fromCounts = new Int32Array(Math.max(0, ga.count));
  const toCounts = new Int32Array(Math.max(0, gb.count));
  if (link.perPair <= 0 || ga.count <= 0 || gb.count <= 0) {
    return { pairs: 0, links: 0, fromCounts, toCounts };
  }
  const slices = planLinkInstanceSlices(groups, link);
  if (!slices.length) {
    return { pairs: 0, links: 0, fromCounts, toCounts };
  }
  const sameGroup = ga.name === gb.name;
  const perPair = link.perPair;
  let links = 0;
  const rrCursor = new Map<Int32Array, number>();

  for (const { fromDevs, toDevs, sameInstance } of slices) {
    if (!fromDevs.length || !toDevs.length) continue;
    if (link.pattern === 'mesh') {
      if (sameInstance) {
        for (let i = 0; i < fromDevs.length; i++) {
          const fm = fromDevs[i];
          for (let j = 0; j < toDevs.length; j++) {
            const tm = toDevs[j];
            if (tm <= fm) continue;
            fromCounts[fm] += perPair;
            toCounts[tm] += perPair;
            links += perPair;
          }
        }
      } else if (!sameGroup) {
        const fAdd = toDevs.length * perPair;
        const tAdd = fromDevs.length * perPair;
        for (let i = 0; i < fromDevs.length; i++) fromCounts[fromDevs[i]] += fAdd;
        for (let j = 0; j < toDevs.length; j++) toCounts[toDevs[j]] += tAdd;
        links += fromDevs.length * fAdd;
      } else {
        for (let i = 0; i < fromDevs.length; i++) {
          const fm = fromDevs[i];
          for (let j = 0; j < toDevs.length; j++) {
            const tm = toDevs[j];
            if (tm === fm) continue;
            fromCounts[fm] += perPair;
            toCounts[tm] += perPair;
            links += perPair;
          }
        }
      }
    } else if (sameInstance) {
      if (toDevs.length > 1) {
        for (let i = 0; i < fromDevs.length; i++) {
          fromCounts[fromDevs[i]] += perPair;
          toCounts[toDevs[(i + 1) % toDevs.length]] += perPair;
          links += perPair;
        }
      }
    } else {
      let rrAt = rrCursor.get(toDevs) ?? 0;
      for (let i = 0; i < fromDevs.length; i++, rrAt++) {
        let peer = toDevs[rrAt % toDevs.length];
        if (sameGroup && peer === fromDevs[i] && toDevs.length > 1) {
          peer = toDevs[(rrAt + 1) % toDevs.length];
        }
        fromCounts[fromDevs[i]] += perPair;
        toCounts[peer] += perPair;
        links += perPair;
      }
      rrCursor.set(toDevs, rrAt);
    }
  }

  return { pairs: slices.length, links, fromCounts, toCounts };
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
  const model = analyzeGroupPartitions(g);
  const ap = model?.byKey.get(base);
  if (ap) {
    if (isIdx) {
      return ap.bucketMax > 0 ? Array.from({ length: ap.bucketMax }, (_, i) => String(i + 1)) : undefined;
    }
    return ap.kind === 'intervals'
      ? [...ap.domainValues]
      : Array.from({ length: ap.count }, (_, i) => String(i + 1));
  }
  const p = g.partitions.find((x) => x.key === base);
  if (!p || p.invalid) return undefined;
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
  /** True when every member of `group` uses `ports` from `pool` on this link. */
  exact?: boolean;
  /** Source `VLink` reference, enabling exact multi-link per-member cumulative summation. */
  link?: VLink;
}

const sharedIntraPortsCache = new WeakMap<VLink, number>();

/** Per-(group, pool) port demands of a link spec, accounting for undirected intra-group meshes and single-pool rings. */
export function linkPoolDemands(
  l: VLink,
  groups?: ReadonlyMap<string, VGroup>,
): PoolDemand[] {
  const out: PoolDemand[] = [];
  if (l.fromPorts === undefined || l.toPorts === undefined) return out;
  if (l.from.group === l.to.group && l.from.ports === l.to.ports) {
    const g = groups?.get(l.from.group);
    let ports = sharedIntraPortsCache.get(l);
    if (ports === undefined) {
      if (isSelfInstanceLink(l) && l.pattern === 'mesh') {
        ports = l.fromPorts;
      } else if (g && disjointSameGroupEnds(g, l)) {
        ports = Math.max(l.fromPorts, l.toPorts);
      } else if (groups && g && g.count > 0 && g.count <= MAX_MEMBER_SCAN_DEVICES) {
        const measured = measureLinkMemberPorts(groups, l);
        if (measured) {
          let maxCombined = 0;
          for (let m = 0; m < g.count; m++) {
            const c = measured.fromCounts[m] + measured.toCounts[m];
            if (c > maxCombined) maxCombined = c;
          }
          ports = maxCombined;
          sharedIntraPortsCache.set(l, ports);
        }
      }
      ports ??= l.fromPorts + l.toPorts;
    }
    const exact =
      g !== undefined && l.links !== undefined
        ? g.count <= 0 || 2 * l.links === g.count * ports
        : undefined;
    return [{
      linkIndex: l.index,
      linkName: l.name,
      group: l.from.group,
      pool: l.from.ports,
      ports,
      filters: sameFilters(l.from.filters, l.to.filters) ? l.from.filters : {},
      ...(exact !== undefined ? { exact } : {}),
      link: l,
    }];
  }
  return [
    {
      linkIndex: l.index,
      linkName: l.name,
      group: l.from.group,
      pool: l.from.ports,
      ports: l.fromPorts,
      filters: l.from.filters,
      ...(l.fromPortsExact !== undefined ? { exact: l.fromPortsExact } : {}),
      link: l,
    },
    {
      linkIndex: l.index,
      linkName: l.name,
      group: l.to.group,
      pool: l.to.ports,
      ports: l.toPorts,
      filters: l.to.filters,
      ...(l.toPortsExact !== undefined ? { exact: l.toPortsExact } : {}),
      link: l,
    },
  ];
}

function addLinkMemberPoolDemand(
  groups: ReadonlyMap<string, VGroup>,
  l: VLink,
  groupName: string,
  pool: string,
  memberTotals: Int32Array,
): boolean {
  const matchFrom = l.from.group === groupName && l.from.ports === pool;
  const matchTo = l.to.group === groupName && l.to.ports === pool;
  if (!matchFrom && !matchTo) return true;

  if (matchFrom && !matchTo && l.fromPortsExact && l.fromPorts !== undefined) {
    const add = Math.round(l.fromPorts);
    if (add !== 0) {
      for (let m = 0; m < memberTotals.length; m++) memberTotals[m] += add;
    }
    return true;
  }
  if (matchTo && !matchFrom && l.toPortsExact && l.toPorts !== undefined) {
    const add = Math.round(l.toPorts);
    if (add !== 0) {
      for (let m = 0; m < memberTotals.length; m++) memberTotals[m] += add;
    }
    return true;
  }

  const measured = measureLinkMemberPorts(groups, l);
  if (!measured) return false;
  if (matchFrom) {
    for (let m = 0; m < memberTotals.length; m++) memberTotals[m] += measured.fromCounts[m];
  }
  if (matchTo) {
    for (let m = 0; m < memberTotals.length; m++) memberTotals[m] += measured.toCounts[m];
  }
  return true;
}

/** Worst-case cumulative ports needed on a single member of `g` across `uses` (respecting uneven sets, `map`, and `filters`). */
export function maxPoolNeed(
  g: VGroup,
  uses: readonly PoolDemand[],
  groups?: ReadonlyMap<string, VGroup>,
): number {
  if (!uses.length) return 0;
  if (uses.length === 1) return uses[0].ports;
  if (uses.every((u) => u.exact === true)) {
    return uses.reduce((s, u) => s + u.ports, 0);
  }
  if (
    groups &&
    g.count > 0 &&
    g.count <= MAX_MEMBER_SCAN_DEVICES &&
    uses.every((u) => u.link !== undefined)
  ) {
    const pool = uses[0].pool;
    const memberTotals = new Int32Array(g.count);
    const seenLinkIdx = new Set<number>();
    let ok = true;
    for (const u of uses) {
      const l = u.link!;
      if (seenLinkIdx.has(l.index)) continue;
      seenLinkIdx.add(l.index);
      if (!addLinkMemberPoolDemand(groups, l, g.name, pool, memberTotals)) {
        ok = false;
        break;
      }
    }
    if (ok) {
      let best = 0;
      for (let m = 0; m < memberTotals.length; m++) {
        if (memberTotals[m] > best) best = memberTotals[m];
      }
      return best;
    }
  }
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

function pairLinkCount(l: VLink, szA: number, szB: number, sameInst: boolean): number {
  if (szA <= 0 || szB <= 0) return 0;
  if (l.pattern === 'mesh') {
    return (sameInst ? (szA * Math.max(0, szA - 1)) / 2 : szA * szB) * l.perPair;
  }
  return (sameInst ? (szA > 1 ? szA : 0) : szA) * l.perPair;
}

const MAX_INLINE_UNMATCHED_KEYS = 4;
const MAX_PREVIEW_UNMATCHED_KEYS = 3;

interface UnmatchedKeysSummary {
  readonly count: number;
  readonly samples: readonly string[];
  readonly last?: string;
}

function sameUniformLiterals(specA: UniformKeySpec, specB: UniformKeySpec): boolean {
  return (
    specA.literals.length === specB.literals.length &&
    specA.literals.every((lit, i) => lit === specB.literals[i])
  );
}

function renderUniformTuple(spec: UniformKeySpec, tuple: readonly number[]): string {
  let out = spec.literals[0];
  for (let i = 0; i < tuple.length; i++) {
    out += String(tuple[i]) + spec.literals[i + 1];
  }
  return out;
}

function stepUniformTuple(tuple: number[], counts: readonly number[]): boolean {
  for (let i = tuple.length - 1; i >= 0; i--) {
    if (tuple[i] < counts[i]) {
      tuple[i]++;
      for (let j = i + 1; j < tuple.length; j++) tuple[j] = 1;
      return true;
    }
  }
  return false;
}

function stepUniformTupleBackward(tuple: number[], counts: readonly number[]): boolean {
  for (let i = tuple.length - 1; i >= 0; i--) {
    if (tuple[i] > 1) {
      tuple[i]--;
      for (let j = i + 1; j < tuple.length; j++) tuple[j] = counts[j];
      return true;
    }
  }
  return false;
}

function sampleUniformKeys(spec: UniformKeySpec, limit: number): string[] {
  const out: string[] = [];
  const tuple = spec.counts.map(() => 1);
  while (out.length < limit) {
    out.push(renderUniformTuple(spec, tuple));
    if (!stepUniformTuple(tuple, spec.counts)) break;
  }
  return out;
}

function collectUnmatchedKeys(src: Inst, peerAll: Inst): UnmatchedKeysSummary | undefined {
  if (src.n <= 0) return undefined;

  if (src.byKey) {
    let count = 0;
    const samples: string[] = [];
    let last: string | undefined;
    for (const [k, sz] of src.byKey) {
      if (sz <= 0) continue;
      if (resolveInstanceSize(peerAll, true, k) > 0) continue;
      count++;
      if (samples.length < MAX_INLINE_UNMATCHED_KEYS) samples.push(k);
      last = k;
    }
    return count > 0 ? { count, samples, ...(last !== undefined ? { last } : {}) } : undefined;
  }

  const specA = src.keySpec;
  if (!specA) return undefined;

  if (peerAll.keySpec) {
    const specB = peerAll.keySpec;
    if (sameUniformLiterals(specA, specB)) {
      let matched = 1;
      let rightmostExceed = -1;
      for (let i = 0; i < specA.counts.length; i++) {
        matched *= Math.min(specA.counts[i], specB.counts[i]);
        if (specA.counts[i] > specB.counts[i]) rightmostExceed = i;
      }
      const count = src.n - matched;
      if (count <= 0) return undefined;

      const need = count <= MAX_INLINE_UNMATCHED_KEYS ? count : MAX_PREVIEW_UNMATCHED_KEYS;
      const samples: string[] = [];
      const tuple = specA.counts.map(() => 1);
      while (samples.length < need) {
        let isMatched = true;
        for (let i = 0; i < tuple.length; i++) {
          if (tuple[i] > specB.counts[i]) {
            isMatched = false;
            break;
          }
        }
        if (isMatched) {
          tuple[rightmostExceed] = specB.counts[rightmostExceed] + 1;
          for (let j = rightmostExceed + 1; j < tuple.length; j++) tuple[j] = 1;
        }
        samples.push(renderUniformTuple(specA, tuple));
        if (!stepUniformTuple(tuple, specA.counts)) break;
      }
      const last = renderUniformTuple(specA, specA.counts);
      return { count, samples, last };
    }

    const pA = specA.literals[0];
    const pB = specB.literals[0];
    const sA = specA.literals[specA.literals.length - 1];
    const sB = specB.literals[specB.literals.length - 1];
    if ((!pA.startsWith(pB) && !pB.startsWith(pA)) || (!sA.endsWith(sB) && !sB.endsWith(sA))) {
      const need = src.n <= MAX_INLINE_UNMATCHED_KEYS ? src.n : MAX_PREVIEW_UNMATCHED_KEYS;
      return {
        count: src.n,
        samples: sampleUniformKeys(specA, need),
        last: renderUniformTuple(specA, specA.counts),
      };
    }

    if (src.n <= MAX_MEMBER_SCAN_DEVICES) {
      let count = 0;
      const samples: string[] = [];
      let last: string | undefined;
      const tuple = specA.counts.map(() => 1);
      for (;;) {
        const k = renderUniformTuple(specA, tuple);
        if (!hasUniformKey(specB, k)) {
          count++;
          if (samples.length < MAX_INLINE_UNMATCHED_KEYS) samples.push(k);
          last = k;
        }
        if (!stepUniformTuple(tuple, specA.counts)) break;
      }
      return count > 0 ? { count, samples, ...(last !== undefined ? { last } : {}) } : undefined;
    }

    const matched = countMatchingUniformKeys(specA, specB);
    const count = src.n - matched;
    if (count <= 0) return undefined;
    const samples: string[] = [];
    const fwd = specA.counts.map(() => 1);
    for (let steps = 0; steps < MAX_MEMBER_SCAN_DEVICES && samples.length < MAX_PREVIEW_UNMATCHED_KEYS; steps++) {
      const k = renderUniformTuple(specA, fwd);
      if (!hasUniformKey(specB, k)) samples.push(k);
      if (!stepUniformTuple(fwd, specA.counts)) break;
    }
    let last: string | undefined;
    const bwd = [...specA.counts];
    for (let steps = 0; steps < MAX_MEMBER_SCAN_DEVICES; steps++) {
      const k = renderUniformTuple(specA, bwd);
      if (!hasUniformKey(specB, k)) {
        last = k;
        break;
      }
      if (!stepUniformTupleBackward(bwd, specA.counts)) break;
    }
    return { count, samples, ...(last !== undefined ? { last } : {}) };
  }

  if (peerAll.byKey) {
    let matched = 0;
    for (const [k, sz] of peerAll.byKey) {
      if (sz > 0 && hasUniformKey(specA, k)) matched++;
    }
    const count = src.n - matched;
    if (count <= 0) return undefined;

    const need = count <= MAX_INLINE_UNMATCHED_KEYS ? count : MAX_PREVIEW_UNMATCHED_KEYS;
    const samples: string[] = [];
    const fwd = specA.counts.map(() => 1);
    while (samples.length < need) {
      const k = renderUniformTuple(specA, fwd);
      if ((peerAll.byKey.get(k) ?? 0) <= 0) samples.push(k);
      if (!stepUniformTuple(fwd, specA.counts)) break;
    }
    let last: string | undefined;
    if (count > MAX_INLINE_UNMATCHED_KEYS) {
      const bwd = [...specA.counts];
      for (;;) {
        const k = renderUniformTuple(specA, bwd);
        if ((peerAll.byKey.get(k) ?? 0) <= 0) {
          last = k;
          break;
        }
        if (!stepUniformTupleBackward(bwd, specA.counts)) break;
      }
    }
    return { count, samples, ...(last !== undefined ? { last } : {}) };
  }

  return undefined;
}

function linkKeyLabel(key: string): string {
  const single = /^\$\{([\w.-]+)\}$/.exec(key);
  return single ? single[1] : `key "${key}"`;
}

function formatUnmatchedKeys(summary: UnmatchedKeysSummary): string {
  if (summary.count <= MAX_INLINE_UNMATCHED_KEYS) {
    return summary.samples.join(', ');
  }
  const head = summary.samples.slice(0, MAX_PREVIEW_UNMATCHED_KEYS).join(', ');
  const tail = summary.last !== undefined ? `, …, ${summary.last}` : ', …';
  return `${head}${tail} (${summary.count.toLocaleString('en-US')} values)`;
}

function unmatchedKeyProblems(
  l: VLink,
  ga: VGroup,
  gb: VGroup,
  a: Inst,
  b: Inst,
): Problem[] {
  if (!l.from.key || !l.to.key || l.map.length > 0 || isSelfInstanceLink(l)) return [];
  const aAll = Object.keys(l.from.filters).length > 0 ? instances(ga, { ...l.from, filters: {} }) : a;
  const bAll = Object.keys(l.to.filters).length > 0 ? instances(gb, { ...l.to, filters: {} }) : b;
  const out: Problem[] = [];
  if (bAll) {
    const missingFrom = collectUnmatchedKeys(a, bAll);
    if (missingFrom) {
      out.push({
        message: `${l.name}: ${ga.name} has no matching ${gb.name} instance for ${linkKeyLabel(l.from.key)} ${formatUnmatchedKeys(missingFrom)}`,
      });
    }
  }
  if (aAll) {
    const missingTo = collectUnmatchedKeys(b, aAll);
    if (missingTo) {
      out.push({
        message: `${l.name}: ${gb.name} has no matching ${ga.name} instance for ${linkKeyLabel(l.to.key)} ${formatUnmatchedKeys(missingTo)}`,
      });
    }
  }
  return out;
}

interface LinkSizing {
  readonly pairs: number;
  readonly links: number;
  readonly fanIn: number;
  readonly fromSize: number;
  readonly toSize: number;
  readonly fromPorts: number;
  readonly toPorts: number;
  readonly fromPortsExact: boolean;
  readonly toPortsExact: boolean;
  readonly sharedIntraPoolPorts?: number;
  readonly problems?: readonly Problem[];
}

/** True when both `from.key` and `to.key` contain at least one `${variable}` token required by `map`. */
export function hasMappedEndKeys(l: Pick<VLink, 'from' | 'to'>): boolean {
  return keyVars(l.from.key ?? '').length > 0 && keyVars(l.to.key ?? '').length > 0;
}

/** Nominal maximum `from` fan-in per `to` target declared in `l.map`. */
export function mapDisplayFanIn(l: Pick<VLink, 'map'>): number {
  const byTo = new Map<string, number>();
  for (const m of l.map) {
    byTo.set(m.to, (byTo.get(m.to) ?? 0) + m.from.length);
  }
  return Math.max(1, ...byTo.values());
}

/**
 * Evaluates exact `links`, `pairs`, `fanIn`, and per-device `fromPorts` / `toPorts` across concrete paired instances
 * (aligned 1:1 with `expandVirtualLinks` across uneven `sizes`, `map` fan-in/fan-out, and `filters`, while staying O(1)
 * on uniform equal-sized partition chains).
 */
function evaluateLinkSizing(
  l: VLink,
  ga: VGroup,
  gb: VGroup,
  groups: ReadonlyMap<string, VGroup>,
  invalidMap = false,
): LinkSizing | undefined {
  if (l.map.length > 0 && !hasMappedEndKeys(l)) return undefined;
  const a = instances(ga, l.from);
  const b = instances(gb, l.to);
  if (!a || !b) return undefined;

  const keyProblems = invalidMap ? [] : unmatchedKeyProblems(l, ga, gb, a, b);
  const withProblems = (sizing: LinkSizing): LinkSizing =>
    keyProblems.length > 0 ? { ...sizing, problems: keyProblems } : sizing;

  const fromSize = a.size;
  const toSize = b.size;
  const perPair = l.perPair;

  // 1. Intra-group self-instance link (`mesh` or `round-robin` peer ring within each instance).
  if (isSelfInstanceLink(l)) {
    const samePool = l.from.ports === l.to.ports;
    if (a.n <= 0 || a.size <= 0 || perPair <= 0) {
      return {
        pairs: 0,
        links: 0,
        fanIn: 1,
        fromSize,
        toSize,
        fromPorts: 0,
        toPorts: 0,
        fromPortsExact: true,
        toPortsExact: true,
        ...(samePool ? { sharedIntraPoolPorts: 0 } : {}),
      };
    }
    let links = 0;
    if (a.byKey) {
      for (const sz of a.byKey.values()) {
        if (sz > 0) links += pairLinkCount(l, sz, sz, true);
      }
    } else {
      links = a.n * pairLinkCount(l, a.size, a.size, true);
    }
    links = Math.round(links);
    const fromPorts =
      l.pattern === 'mesh'
        ? Math.ceil(Math.max(0, a.max - 1)) * perPair
        : (a.max > 1 ? 1 : 0) * perPair;
    const toPorts = fromPorts;
    const sharedIntraPoolPorts = samePool
      ? l.pattern === 'mesh'
        ? fromPorts
        : fromPorts + toPorts
      : undefined;
    const sharedExact =
      sharedIntraPoolPorts !== undefined &&
      (ga.count <= 0 || 2 * links === ga.count * sharedIntraPoolPorts);
    return {
      pairs: a.n,
      links,
      fanIn: 1,
      fromSize,
      toSize,
      fromPorts,
      toPorts,
      fromPortsExact: samePool ? sharedExact : ga.count <= 0 || links === ga.count * fromPorts,
      toPortsExact: samePool ? sharedExact : gb.count <= 0 || links === gb.count * toPorts,
      ...(sharedIntraPoolPorts !== undefined ? { sharedIntraPoolPorts } : {}),
    };
  }

  // 2. Non-self intra-group link (e.g. mapped cross-plane or asymmetric filters on `ga === gb`):
  //    exact per-member scan handles self-collision avoidance (`tm !== fm`) and shared-pool overlap.
  if (ga.name === gb.name && ga.count > 0 && ga.count <= MAX_MEMBER_SCAN_DEVICES) {
    const measured = measureLinkMemberPorts(groups, l);
    if (measured) {
      let fromPorts = 0;
      let toPorts = 0;
      let sharedMax = 0;
      const samePool = l.from.ports === l.to.ports;
      for (let m = 0; m < ga.count; m++) {
        const fc = measured.fromCounts[m];
        const tc = measured.toCounts[m];
        if (fc > fromPorts) fromPorts = fc;
        if (tc > toPorts) toPorts = tc;
        if (samePool && fc + tc > sharedMax) sharedMax = fc + tc;
      }
      const links = measured.links;
      const fanIn = l.map.length > 0 ? mapDisplayFanIn(l) : l.from.key && !l.to.key ? a.n : 1;
      return withProblems({
        pairs: measured.pairs,
        links,
        fanIn,
        fromSize,
        toSize,
        fromPorts,
        toPorts,
        fromPortsExact: ga.count <= 0 || links === ga.count * fromPorts,
        toPortsExact: gb.count <= 0 || links === gb.count * toPorts,
        ...(samePool ? { sharedIntraPoolPorts: sharedMax } : {}),
      });
    }
  }

  // 3. Explicit `map`: evaluate each paired `(fromKey, toKey)` against actual instance sizes.
  if (l.map.length > 0) {
    const byFromPorts = new Map<string, number>();
    const fromPeersByTo = new Map<string, number>();
    const matchedFanInByTo = new Map<string, number>();
    let pairs = 0;
    let links = 0;
    for (const m of l.map) {
      const toKey = m.to;
      const szB = resolveInstanceSize(b, true, toKey);
      if (szB <= 0) continue;
      for (const fk of m.from) {
        const szA = resolveInstanceSize(a, true, fk);
        if (szA <= 0) continue;
        pairs++;
        matchedFanInByTo.set(toKey, (matchedFanInByTo.get(toKey) ?? 0) + 1);
        const addFrom = (l.pattern === 'mesh' ? szB : 1) * perPair;
        byFromPorts.set(fk, (byFromPorts.get(fk) ?? 0) + addFrom);
        fromPeersByTo.set(toKey, (fromPeersByTo.get(toKey) ?? 0) + szA);
        links += (l.pattern === 'mesh' ? szA * szB : szA) * perPair;
      }
    }
    let fromPorts = 0;
    for (const p of byFromPorts.values()) {
      if (p > fromPorts) fromPorts = p;
    }
    let toPorts = 0;
    for (const [toKey, totalFrom] of fromPeersByTo) {
      const szB = resolveInstanceSize(b, true, toKey);
      const p = (l.pattern === 'mesh' ? totalFrom : Math.ceil(totalFrom / szB)) * perPair;
      if (p > toPorts) toPorts = p;
    }
    const fanIn = matchedFanInByTo.size > 0
      ? Math.max(1, ...matchedFanInByTo.values())
      : mapDisplayFanIn(l);
    links = Math.round(links);
    const samePoolIntra = ga.name === gb.name && l.from.ports === l.to.ports
      ? (disjointSameGroupEnds(ga, l) ? Math.max(fromPorts, toPorts) : fromPorts + toPorts)
      : undefined;
    return {
      pairs,
      links,
      fanIn,
      fromSize,
      toSize,
      fromPorts,
      toPorts,
      fromPortsExact: ga.count <= 0 || links === ga.count * fromPorts,
      toPortsExact: gb.count <= 0 || links === gb.count * toPorts,
      ...(samePoolIntra !== undefined ? { sharedIntraPoolPorts: samePoolIntra } : {}),
    };
  }

  // 4. Keyed `from` <-> Keyed `to` (equal instance keys).
  if (l.from.key && l.to.key) {
    let pairs = 0;
    let links = 0;
    let fromPorts = 0;
    let toPorts = 0;

    if (a.keySpec && b.keySpec) {
      pairs = countMatchingUniformKeys(a.keySpec, b.keySpec);
      if (pairs > 0 && a.size > 0 && b.size > 0) {
        links = pairs * (l.pattern === 'mesh' ? a.size * b.size : a.size) * perPair;
        fromPorts = (l.pattern === 'mesh' ? b.size : 1) * perPair;
        toPorts = (l.pattern === 'mesh' ? a.size : Math.ceil(a.size / b.size)) * perPair;
      }
    } else if (a.byKey || b.byKey) {
      const iterMap = a.byKey && (!b.byKey || a.byKey.size <= b.byKey.size) ? a.byKey : b.byKey!;
      for (const [k] of iterMap) {
        const szA = resolveInstanceSize(a, true, k);
        const szB = resolveInstanceSize(b, true, k);
        if (szA <= 0 || szB <= 0) continue;
        pairs++;
        links += (l.pattern === 'mesh' ? szA * szB : szA) * perPair;
        const fp = (l.pattern === 'mesh' ? szB : 1) * perPair;
        const tp = (l.pattern === 'mesh' ? szA : Math.ceil(szA / szB)) * perPair;
        if (fp > fromPorts) fromPorts = fp;
        if (tp > toPorts) toPorts = tp;
      }
    } else {
      pairs = Math.min(a.n, b.n);
      if (pairs > 0 && a.size > 0 && b.size > 0) {
        links = pairs * (l.pattern === 'mesh' ? a.size * b.size : a.size) * perPair;
        fromPorts = (l.pattern === 'mesh' ? b.size : 1) * perPair;
        toPorts = (l.pattern === 'mesh' ? a.size : Math.ceil(a.size / b.size)) * perPair;
      }
    }

    links = Math.round(links);
    const samePoolIntra = ga.name === gb.name && l.from.ports === l.to.ports
      ? (disjointSameGroupEnds(ga, l) ? Math.max(fromPorts, toPorts) : fromPorts + toPorts)
      : undefined;
    return withProblems({
      pairs,
      links,
      fanIn: 1,
      fromSize,
      toSize,
      fromPorts,
      toPorts,
      fromPortsExact: ga.count <= 0 || links === ga.count * fromPorts,
      toPortsExact: gb.count <= 0 || links === gb.count * toPorts,
      ...(samePoolIntra !== undefined ? { sharedIntraPoolPorts: samePoolIntra } : {}),
    });
  }

  // 5. Keyed `from` -> Unkeyed `to` (all matched `from` instances share the single `to` pool).
  if (l.from.key && !l.to.key) {
    const totalFrom = totalMatchedDevices(a);
    const szB = resolveInstanceSize(b, false, '');
    const fanIn = a.n;
    if (a.n <= 0 || totalFrom <= 0 || szB <= 0) {
      return {
        pairs: 0,
        links: 0,
        fanIn,
        fromSize,
        toSize,
        fromPorts: 0,
        toPorts: 0,
        fromPortsExact: true,
        toPortsExact: true,
      };
    }
    const pairs = a.n;
    const links = Math.round((l.pattern === 'mesh' ? totalFrom * szB : totalFrom) * perPair);
    const fromPorts = (l.pattern === 'mesh' ? szB : 1) * perPair;
    const toPorts = (l.pattern === 'mesh' ? totalFrom : Math.ceil(totalFrom / szB)) * perPair;
    return {
      pairs,
      links,
      fanIn,
      fromSize,
      toSize,
      fromPorts,
      toPorts,
      fromPortsExact: ga.count <= 0 || links === ga.count * fromPorts,
      toPortsExact: gb.count <= 0 || links === gb.count * toPorts,
    };
  }

  // 6. Unkeyed `from` -> Keyed `to` (`mesh` merges all `to` instances; `round-robin` visits each `to` instance).
  if (!l.from.key && l.to.key) {
    const szA = resolveInstanceSize(a, false, '');
    const totalTo = totalMatchedDevices(b);
    if (szA <= 0 || b.n <= 0 || totalTo <= 0) {
      return {
        pairs: 0,
        links: 0,
        fanIn: 1,
        fromSize,
        toSize,
        fromPorts: 0,
        toPorts: 0,
        fromPortsExact: true,
        toPortsExact: true,
      };
    }
    const pairs = b.n;
    let links: number;
    let fromPorts: number;
    let toPorts: number;
    if (l.pattern === 'mesh') {
      links = Math.round(szA * totalTo * perPair);
      fromPorts = totalTo * perPair;
      toPorts = szA * perPair;
    } else {
      links = Math.round(b.n * szA * perPair);
      fromPorts = b.n * perPair;
      let minSzB = b.size;
      if (b.byKey) {
        minSzB = Infinity;
        for (const cnt of b.byKey.values()) {
          if (cnt > 0 && cnt < minSzB) minSzB = cnt;
        }
      }
      toPorts = Math.ceil(szA / minSzB) * perPair;
    }
    return {
      pairs,
      links,
      fanIn: 1,
      fromSize,
      toSize,
      fromPorts,
      toPorts,
      fromPortsExact: ga.count <= 0 || links === ga.count * fromPorts,
      toPortsExact: gb.count <= 0 || links === gb.count * toPorts,
    };
  }

  // 7. Unkeyed `from` <-> Unkeyed `to`.
  const szA = resolveInstanceSize(a, false, '');
  const szB = resolveInstanceSize(b, false, '');
  if (szA <= 0 || szB <= 0) {
    return {
      pairs: 0,
      links: 0,
      fanIn: 1,
      fromSize,
      toSize,
      fromPorts: 0,
      toPorts: 0,
      fromPortsExact: true,
      toPortsExact: true,
    };
  }
  const links = Math.round((l.pattern === 'mesh' ? szA * szB : szA) * perPair);
  const fromPorts = (l.pattern === 'mesh' ? szB : 1) * perPair;
  const toPorts = (l.pattern === 'mesh' ? szA : Math.ceil(szA / szB)) * perPair;
  return {
    pairs: 1,
    links,
    fanIn: 1,
    fromSize,
    toSize,
    fromPorts,
    toPorts,
    fromPortsExact: ga.count <= 0 || links === ga.count * fromPorts,
    toPortsExact: gb.count <= 0 || links === gb.count * toPorts,
  };
}
