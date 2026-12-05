import { uniqueId } from '../ids';
import { mappingColon, parseInlineYaml, parseYaml, withoutComment, type YamlValue } from './yaml';
import { flowYaml, renameYamlKey, setYamlIn, type EditOptions, type YamlPath } from './yaml-edit';
import { scanTopLevelEntries } from './source';
import { DC_KEYS, GROUP_KEYS, LINK_KEYS, PARTITION_KEYS, POOL_KEYS, TOP_KEYS } from './virtual';

export { GROUP_KEYS, LINK_KEYS, TOP_KEYS };

/**
 * Edits of a topology file the Topo Builder makes for its panels: each rewrites only the lines it changes (see
 * yaml-edit.ts) and keeps references in step (a renamed group or pool is renamed in the link specs using it).
 */

type Obj = { [k: string]: YamlValue };
const isObj = (v: YamlValue | undefined): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const scalarStr = (v: YamlValue | undefined): string =>
  v === undefined || v === null || typeof v === 'object' ? '' : String(v);

export type DcField =
  | 'id'
  | 'colo_rows'
  | 'colo_columns'
  | 'colo_power_kw'
  | 'row_blocks'
  | 'rows_per_block'
  | 'tiles_per_row'
  | 'row_power_kw';

export type LabelMatchClause = Record<string, string | string[]>;

export interface GeneratedDeviceLabel {
  name: string;
  values: {
    value: string;
    match: LabelMatchClause | LabelMatchClause[];
  }[];
}

export interface GeneratedGroupMapping {
  group: string;
  members: {
    select: Record<string, string>;
    set_keys?: Record<string, string>;
  }[];
  order?: {
    by: string;
    dir?: string;
  }[];
}

export interface PhysicalTopoSections {
  deviceLabels?: readonly GeneratedDeviceLabel[];
  mapping?: readonly GeneratedGroupMapping[];
}

/** The parsed file as a map (empty when it is not one). */
export function topoDoc(src: string): Obj {
  const d = parseYaml(src);
  return isObj(d) ? d : {};
}
const groupsOf = (d: Obj): Obj => (isObj(d.device_set_groups) ? d.device_set_groups : {});
const linksOf = (d: Obj): YamlValue[] => (Array.isArray(d.topo) ? d.topo : []);
const mappingOf = (d: Obj): YamlValue[] => (Array.isArray(d.mapping) ? d.mapping : []);
const SIDES = ['from', 'to'] as const;

export const DC_EDIT_ORDER = [...TOP_KEYS, ...DC_KEYS];

function normalizeDcFieldValue(field: DcField, value: string | number | undefined): string | number | undefined {
  if (value === undefined) return undefined;
  if (field === 'id') {
    const trimmed = String(value).trim();
    return trimmed || undefined;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Sets (or removes when blank/undefined) a field of the top-level `dc` map (`id`, `colo_rows`, `colo_columns`,
 * `colo_power_kw`, `row_blocks`, `rows_per_block`, `tiles_per_row`, `row_power_kw`), removing `dc:` altogether when all keys become empty.
 */
export function setDcField(src: string, field: DcField, value: string | number | undefined): string {
  const normalized = normalizeDcFieldValue(field, value);
  const dc = topoDoc(src).dc;
  if (normalized === undefined) {
    if (dc === undefined) return src;
    if (!isObj(dc)) return setYamlIn(src, ['dc'], undefined, { order: TOP_KEYS });
    const restKeys = Object.keys(dc).filter((k) => k !== field);
    if (restKeys.length === 0) {
      return setYamlIn(src, ['dc'], undefined, { order: TOP_KEYS });
    }
    if (!Object.hasOwn(dc, field)) return src;
    return setYamlIn(src, ['dc', field], undefined, { order: DC_EDIT_ORDER });
  }
  const out = setYamlIn(src, ['dc', field], normalized, { order: DC_EDIT_ORDER });
  if (isObj(dc) && !Object.hasOwn(dc, field) && out.split(/\r?\n/).length === src.split(/\r?\n/).length) {
    const nextDc = topoDoc(out).dc;
    if (isObj(nextDc)) {
      const keys = Object.keys(nextDc);
      const rank = (k: string) => {
        const idx = DC_KEYS.indexOf(k);
        return idx < 0 ? Infinity : idx;
      };
      const outOfOrder = keys.some((k, i) => i > 0 && rank(k) < rank(keys[i - 1]));
      if (outOfOrder) {
        const ordered: Obj = {};
        for (const k of [...keys].sort((a, b) => rank(a) - rank(b))) {
          ordered[k] = nextDc[k];
        }
        return setYamlIn(src, ['dc'], ordered, { order: TOP_KEYS, depth: 0 });
      }
    }
  }
  return out;
}

/** Sets (or removes when blank/undefined) the top-level `dc.id` of a topology file. */
export function setDcId(src: string, id: string | undefined): string {
  return setDcField(src, 'id', id);
}

export type PartitionSizesEntries = readonly (readonly [string, number])[];

export type PartitionSplitEdit =
  | { readonly kind: 'count'; readonly count: number }
  | { readonly kind: 'sizes'; readonly entries: PartitionSizesEntries };

const PLAIN_MAP_KEY_RE = /^[A-Za-z_][\w-]*(\.[A-Za-z_][\w-]*)*$/;
const LOOKS_TYPED_SCALAR_RE = /^(true|false|null|~|[-+]?\d+(\.\d+)?)$/;

function formatMapKey(k: string): string {
  return PLAIN_MAP_KEY_RE.test(k) && !LOOKS_TYPED_SCALAR_RE.test(k)
    ? k
    : `"${k.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function formatSizesFlowMap(entries: PartitionSizesEntries): string {
  return entries.length
    ? `{ ${entries.map(([k, v]) => `${formatMapKey(k)}: ${flowYaml(v, true)}`).join(', ')} }`
    : '{}';
}

function uniqueSentinel(src: string, base = '__DCLAB_SIZES_PLACEHOLDER__'): string {
  let s = base;
  while (src.includes(s)) s += '_';
  return s;
}

function replaceTokenLiteral(src: string, token: string, replacement: string): string {
  const quoted = `"${token}"`;
  const quotedIdx = src.indexOf(quoted);
  if (quotedIdx >= 0) {
    return src.slice(0, quotedIdx) + replacement + src.slice(quotedIdx + quoted.length);
  }
  const plainIdx = src.indexOf(token);
  if (plainIdx >= 0) {
    return src.slice(0, plainIdx) + replacement + src.slice(plainIdx + token.length);
  }
  return src;
}

function parseFlowMapEntries(rawSpan: string): [string, YamlValue][] | undefined {
  const joined = rawSpan
    .split(/\r?\n/)
    .map((ln) => withoutComment(ln).trim())
    .filter(Boolean)
    .join(' ');
  if (!joined.startsWith('{') || !joined.endsWith('}')) return undefined;
  const inner = joined.slice(1, -1).trim();
  if (!inner) return [];
  const parts: string[] = [];
  let start = 0;
  let q: string | undefined;
  let d = 0;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (q) {
      if (c === q && inner[i - 1] !== '\\') q = undefined;
      continue;
    }
    if (c === '"' || c === "'") q = c;
    else if (c === '{' || c === '[') d++;
    else if (c === '}' || c === ']') d--;
    else if (c === ',' && d === 0) {
      parts.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(inner.slice(start));
  const out: [string, YamlValue][] = [];
  for (const part of parts) {
    const t = part.trim();
    if (!t) continue;
    const col = mappingColon(t);
    if (col < 0) return undefined;
    const k = parseInlineYaml(t.slice(0, col));
    if (k === null || typeof k === 'object') return undefined;
    const v = parseInlineYaml(t.slice(col + 1));
    out.push([String(k), v]);
  }
  return out;
}

function parseBlockMapEntries(rawSpan: string): [string, YamlValue][] | undefined {
  const out: [string, YamlValue][] = [];
  let baseIndent: number | undefined;
  for (const rawLine of rawSpan.split(/\r?\n/)) {
    const stripped = withoutComment(rawLine).replace(/\s+$/, '');
    const t = stripped.trim();
    if (!t) continue;
    const indent = stripped.length - stripped.trimStart().length;
    if (baseIndent === undefined) baseIndent = indent;
    if (indent !== baseIndent) return undefined;
    const col = mappingColon(t);
    if (col < 0) return undefined;
    const k = parseInlineYaml(t.slice(0, col));
    if (k === null || typeof k === 'object') return undefined;
    const after = t.slice(col + 1).trim();
    const v = after ? parseInlineYaml(after) : null;
    out.push([String(k), v]);
  }
  return out;
}

/**
 * Reads `device_set_groups[group].partitions[index].sizes` entries in exact source-written order
 * (avoiding JavaScript `Object.entries` reordering of numeric `"512"` vs range `"1-511"` keys).
 */
export function readPartitionSizesEntries(src: string, group: string, index: number): [string, YamlValue][] | undefined {
  let d: Obj;
  try {
    d = topoDoc(src);
  } catch {
    return undefined;
  }
  const g = groupsOf(d)[group];
  const parts = isObj(g) && Array.isArray(g.partitions) ? g.partitions : [];
  const target = parts[index];
  if (!isObj(target) || !isObj(target.sizes)) return undefined;
  const expectedCount = Object.keys(target.sizes).length;
  if (expectedCount === 0) return [];
  try {
    const sentinel = uniqueSentinel(src);
    const probe = setYamlIn(src, ['device_set_groups', group, 'partitions', index, 'sizes'], sentinel);
    const srcLines = src.split(/\r?\n/);
    const probeLines = probe.split(/\r?\n/);
    const lineIdx = probeLines.findIndex((l) => l.includes(sentinel));
    if (lineIdx >= 0) {
      if (probeLines.length === srcLines.length) {
        const pLine = probeLines[lineIdx];
        const sLine = srcLines[lineIdx];
        const col = pLine.indexOf(sentinel);
        const suffixLen = pLine.length - (col + sentinel.length);
        const rawSpan = sLine.slice(col, sLine.length - suffixLen);
        const parsed = parseFlowMapEntries(rawSpan);
        if (parsed && parsed.length === expectedCount) return parsed;
      } else if (probeLines.length < srcLines.length) {
        const spanLines = srcLines.slice(lineIdx, lineIdx + (srcLines.length - probeLines.length) + 1);
        const firstStripped = withoutComment(spanLines[0]).trim();
        let parsed: [string, YamlValue][] | undefined;
        if (firstStripped.endsWith(':')) {
          parsed = parseBlockMapEntries(spanLines.slice(1).join('\n'));
        } else {
          const openBrace = spanLines[0].indexOf('{');
          const lastLine = spanLines[spanLines.length - 1];
          const closeBrace = withoutComment(lastLine).lastIndexOf('}');
          if (openBrace >= 0 && closeBrace >= 0) {
            const flowSlice = [
              spanLines[0].slice(openBrace),
              ...spanLines.slice(1, -1),
              lastLine.slice(0, closeBrace + 1),
            ].join('\n');
            parsed = parseFlowMapEntries(flowSlice);
          }
        }
        if (parsed && parsed.length === expectedCount) return parsed;
      }
    }
  } catch {
    // Fall back to `Object.entries` if probing fails.
  }
  return Object.entries(target.sizes);
}

/** Writes `sizes` on `device_set_groups[group].partitions[index]` as a flow map in exact `entries` order. */
export function setPartitionSizes(src: string, group: string, index: number, entries: PartitionSizesEntries): string {
  const sentinel = uniqueSentinel(src);
  const out = setGroupField(src, group, ['partitions', index, 'sizes'], sentinel);
  return replaceTokenLiteral(out, sentinel, formatSizesFlowMap(entries));
}

function normalizePartitionPerForWrite(per: YamlValue | undefined): YamlValue | undefined {
  if (per === undefined || per === null) return undefined;
  if (Array.isArray(per)) {
    if (per.length === 0) return undefined;
    if (per.length === 1) return scalarStr(per[0]).trim() || undefined;
    return per;
  }
  if (typeof per === 'string') return per.trim() || undefined;
  return per;
}

/**
 * Switches `device_set_groups[group].partitions[index]` between equal (`count`) and uneven (`sizes`) splits,
 * removing the opposite key while keeping `PARTITION_KEYS` order (`key`, `count` | `sizes`, `per`), comments,
 * and exact `entries` order on `sizes`.
 */
export function setPartitionSplit(src: string, group: string, index: number, split: PartitionSplitEdit): string {
  const d = topoDoc(src);
  const g = groupsOf(d)[group];
  const parts = isObj(g) && Array.isArray(g.partitions) ? g.partitions : [];
  const target = parts[index];
  if (!isObj(target)) return src;

  const editOrder = [...GROUP_KEYS, ...PARTITION_KEYS];
  const probeKey = uniqueSentinel(src, '__dclab_part_kind__');
  const probed = setYamlIn(
    src,
    ['device_set_groups', group, 'partitions', index, probeKey],
    1,
    { order: [...editOrder, probeKey] },
  );
  const isBlockItem = probed.split(/\r?\n/).length === src.split(/\r?\n/).length + 1;
  const normPer = normalizePartitionPerForWrite(target.per);

  if (isBlockItem) {
    let out = src;
    if (Array.isArray(target.per) && typeof normPer === 'string') {
      out = setGroupField(out, group, ['partitions', index, 'per'], normPer);
    }
    if (split.kind === 'count') {
      if (Object.hasOwn(target, 'sizes')) {
        out = setGroupField(out, group, ['partitions', index, 'sizes'], undefined);
      }
      return setGroupField(out, group, ['partitions', index, 'count'], split.count);
    }
    if (Object.hasOwn(target, 'count')) {
      out = setGroupField(out, group, ['partitions', index, 'count'], undefined);
    }
    if (Object.hasOwn(target, 'sizes')) {
      out = setGroupField(out, group, ['partitions', index, 'sizes'], undefined);
    }
    return setPartitionSizes(out, group, index, split.entries);
  }

  const sentinel = uniqueSentinel(src);
  const nextItem: Obj = {};
  if (Object.hasOwn(target, 'key')) nextItem.key = target.key;
  if (split.kind === 'count') {
    nextItem.count = split.count;
  } else {
    nextItem.sizes = sentinel;
  }
  if (normPer !== undefined) {
    nextItem.per = normPer;
  }
  for (const [k, v] of Object.entries(target)) {
    if (k === 'key' || k === 'count' || k === 'sizes' || k === 'per') continue;
    nextItem[k] = v;
  }
  const out = setYamlIn(src, ['device_set_groups', group, 'partitions', index], nextItem, { order: editOrder });
  return split.kind === 'sizes' ? replaceTokenLiteral(out, sentinel, formatSizesFlowMap(split.entries)) : out;
}

/** Sets (undefined: removes) a field of a device set group. */
export function setGroupField(src: string, group: string, path: YamlPath, value: YamlValue | undefined, opts: EditOptions = {}): string {
  let nextVal = value;
  if (path.length === 1 && (path[0] === 'rack_design' || path[0] === 'row_position') && typeof value === 'string') {
    nextVal = value.trim() || undefined;
  } else if (path.length === 3 && path[0] === 'partitions' && path[2] === 'per') {
    if (Array.isArray(value)) {
      nextVal = value.length === 1 ? scalarStr(value[0]).trim() || undefined : value.length === 0 ? undefined : value;
    } else if (typeof value === 'string') {
      nextVal = value.trim() || undefined;
    }
  }
  const editOrder =
    path[0] === 'partitions' ? [...GROUP_KEYS, ...PARTITION_KEYS] : [...GROUP_KEYS, ...POOL_KEYS];
  if (path.length === 2 && path[0] === 'partitions' && path[1] === 0 && nextVal !== undefined) {
    const g = groupsOf(topoDoc(src))[group];
    const curParts = isObj(g) && Array.isArray(g.partitions) ? g.partitions : undefined;
    if (!curParts || curParts.length === 0) {
      return setYamlIn(src, ['device_set_groups', group, 'partitions'], [nextVal], { order: editOrder, ...opts });
    }
  }
  // Clearing the last extra key of a pool map collapses `{ ports: X }` back to `X`.
  if (path.length === 3 && path[0] === 'ports' && typeof path[1] === 'string' && nextVal === undefined) {
    const g = groupsOf(topoDoc(src))[group];
    const rawPool = isObj(g) && isObj(g.ports) ? g.ports[path[1]] : undefined;
    if (isObj(rawPool) && rawPool.ports !== undefined) {
      const restKeys = Object.keys(rawPool).filter((k) => k !== path[2]);
      if (restKeys.length === 1 && restKeys[0] === 'ports') {
        return setYamlIn(src, ['device_set_groups', group, 'ports', path[1]], rawPool.ports, { order: editOrder, ...opts });
      }
    }
  }
  return setYamlIn(src, ['device_set_groups', group, ...path], nextVal, { order: editOrder, ...opts });
}

/** Keys of a link spec's `from` / `to` end, in the order the file writes them. */
export const END_KEYS = ['group', 'key', 'ports', 'filters'];

const LINK_EDIT_ORDER = [...LINK_KEYS, ...END_KEYS];

function normalizeFilterMap(raw: Obj): Obj {
  const out: Obj = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined || v === null) continue;
    out[k] = typeof v === 'object' ? v : String(v);
  }
  return out;
}

function normalizeMapEntry(raw: YamlValue): YamlValue {
  if (!isObj(raw)) return raw;
  const rawFrom = Array.isArray(raw.from) ? raw.from : raw.from === undefined || raw.from === null ? [] : [raw.from];
  const rawTo = raw.to === undefined || raw.to === null ? '' : String(raw.to);
  return {
    from: rawFrom.map((x) => String(x)),
    to: rawTo,
  };
}

/** Sets (undefined: removes) a field of the link spec at `index` of the `topo` list. */
export function setLinkField(src: string, index: number, path: YamlPath, value: YamlValue | undefined): string {
  // `from.filters` / `to.filters`: always written as a flow map; removing the last entry removes `filters`.
  if ((path[0] === 'from' || path[0] === 'to') && path[1] === 'filters') {
    const side = path[0];
    const linkObj = linksOf(topoDoc(src))[index];
    const endObj = isObj(linkObj) && isObj(linkObj[side]) ? linkObj[side] : undefined;
    const curFilters = endObj && isObj(endObj.filters) ? endObj.filters : undefined;
    const withoutFilters = curFilters
      ? setYamlIn(src, ['topo', index, side, 'filters'], undefined, { order: LINK_EDIT_ORDER })
      : src;
    const hasBlockFilters = Boolean(
      curFilters && src.split('\n').length - withoutFilters.split('\n').length >= 2,
    );
    if (path.length === 2) {
      const norm = isObj(value) ? normalizeFilterMap(value) : undefined;
      if (value === undefined || (norm !== undefined && Object.keys(norm).length === 0)) {
        if (!endObj || !Object.hasOwn(endObj, 'filters')) return src;
        return withoutFilters;
      }
      const base = hasBlockFilters ? withoutFilters : src;
      return setYamlIn(base, ['topo', index, side, 'filters'], norm ?? value, { order: LINK_EDIT_ORDER, depth: 0 });
    }
    if (path.length === 3 && typeof path[2] === 'string') {
      const filterKey = path[2];
      if (value === undefined) {
        if (!curFilters || !Object.hasOwn(curFilters, filterKey)) return src;
        const restKeys = Object.keys(curFilters).filter((k) => k !== filterKey);
        if (restKeys.length === 0) {
          return withoutFilters;
        }
        if (hasBlockFilters) {
          const nextMap = normalizeFilterMap(
            Object.fromEntries(Object.entries(curFilters).filter(([k]) => k !== filterKey)),
          );
          return setYamlIn(withoutFilters, ['topo', index, side, 'filters'], nextMap, { order: LINK_EDIT_ORDER, depth: 0 });
        }
        return setYamlIn(src, ['topo', index, side, 'filters', filterKey], undefined, { order: LINK_EDIT_ORDER });
      }
      const scalarVal = typeof value === 'object' ? value : String(value);
      if (!curFilters || Object.keys(curFilters).length === 0) {
        return setYamlIn(src, ['topo', index, side, 'filters'], { [filterKey]: scalarVal }, { order: LINK_EDIT_ORDER, depth: 0 });
      }
      if (hasBlockFilters) {
        const nextMap = normalizeFilterMap({ ...curFilters, [filterKey]: scalarVal });
        return setYamlIn(withoutFilters, ['topo', index, side, 'filters'], nextMap, { order: LINK_EDIT_ORDER, depth: 0 });
      }
      return setYamlIn(src, ['topo', index, side, 'filters', filterKey], scalarVal, { order: LINK_EDIT_ORDER, depth: 0 });
    }
  }

  // `map`: values always written as YAML strings (`["1", "5"]`, `"1"`); removing the last row removes `map`.
  if (path[0] === 'map') {
    const linkObj = linksOf(topoDoc(src))[index];
    const curMap = isObj(linkObj) && Array.isArray(linkObj.map) ? linkObj.map : undefined;
    if (path.length === 1) {
      if (value === undefined || (Array.isArray(value) && value.length === 0)) {
        if (!isObj(linkObj) || !Object.hasOwn(linkObj, 'map')) return src;
        return setYamlIn(src, ['topo', index, 'map'], undefined, { order: LINK_EDIT_ORDER });
      }
      const normList = Array.isArray(value) ? value.map(normalizeMapEntry) : value;
      return setYamlIn(src, ['topo', index, 'map'], normList, { order: LINK_EDIT_ORDER });
    }
    if (path.length === 2 && typeof path[1] === 'number') {
      const rowIdx = path[1];
      if (value === undefined) {
        if (!curMap || rowIdx < 0 || rowIdx >= curMap.length) return src;
        if (curMap.length <= 1) {
          return setYamlIn(src, ['topo', index, 'map'], undefined, { order: LINK_EDIT_ORDER });
        }
        return setYamlIn(src, ['topo', index, 'map', rowIdx], undefined, { order: LINK_EDIT_ORDER });
      }
      const normEntry = normalizeMapEntry(value);
      if ((!curMap || curMap.length === 0) && rowIdx === 0) {
        return setYamlIn(src, ['topo', index, 'map'], [normEntry], { order: LINK_EDIT_ORDER });
      }
      return setYamlIn(src, ['topo', index, 'map', rowIdx], normEntry, { order: LINK_EDIT_ORDER, depth: 0 });
    }
    if (path.length === 3 && typeof path[1] === 'number' && path[2] === 'from') {
      const normFrom = value === undefined ? undefined : (Array.isArray(value) ? value : [value]).map((x) => String(x));
      return setYamlIn(src, ['topo', index, 'map', path[1], 'from'], normFrom, { order: LINK_EDIT_ORDER, depth: 0 });
    }
    if (path.length === 3 && typeof path[1] === 'number' && path[2] === 'to') {
      const normTo = value === undefined ? undefined : String(value);
      return setYamlIn(src, ['topo', index, 'map', path[1], 'to'], normTo, { order: LINK_EDIT_ORDER, depth: 0 });
    }
  }

  return setYamlIn(src, ['topo', index, ...path], value, { order: LINK_EDIT_ORDER });
}

function formatDeviceLabelsBlock(deviceLabels: readonly GeneratedDeviceLabel[]): string[] {
  if (deviceLabels.length === 0) return ['device_labels: []'];
  const out: string[] = ['device_labels:'];
  deviceLabels.forEach((lbl, idx) => {
    if (idx > 0) out.push('');
    out.push(`  - name: ${flowYaml(lbl.name)}`);
    if (lbl.values.length === 0) {
      out.push('    values: []');
      return;
    }
    out.push('    values:');
    for (const v of lbl.values) {
      out.push(`      - ${flowYaml({ value: v.value, match: v.match as unknown as YamlValue })}`);
    }
  });
  return out;
}

function formatMappingBlock(mapping: readonly GeneratedGroupMapping[]): string[] {
  if (mapping.length === 0) return ['mapping: []'];
  const out: string[] = ['mapping:'];
  mapping.forEach((entry, idx) => {
    if (idx > 0) out.push('');
    out.push(`  - group: ${flowYaml(entry.group)}`);
    if (entry.members.length === 0) {
      out.push('    members: []');
    } else {
      out.push('    members:');
      for (const m of entry.members) {
        const item: Obj = {
          select: m.select,
          ...(m.set_keys !== undefined ? { set_keys: m.set_keys } : {}),
        };
        out.push(`      - ${flowYaml(item)}`);
      }
    }
    if (entry.order !== undefined) {
      const orderItems = entry.order.map((o) => ({
        by: o.by,
        ...(o.dir !== undefined ? { dir: o.dir } : {}),
      }));
      out.push(`    order: ${flowYaml(orderItems)}`);
    }
  });
  return out;
}

/**
 * Writes or replaces top-level `device_labels:` and `mapping:` in a topology YAML document in clean,
 * idiomatic YAML while preserving all existing comments, blank lines, formatting above them, and any
 * trailing `view:` / `bom:` blocks at the end of the file.
 * Passing `undefined` for `deviceLabels` or `mapping` removes that section if present.
 */
export function setPhysicalTopoSections(src: string, sections: PhysicalTopoSections): string {
  const eol = src.includes('\r\n') ? '\r\n' : '\n';
  const hadTrailingNewline = src.length === 0 || src.endsWith('\n');

  // Preserve any trailing `view:` and `bom:` blocks verbatim at the end of the source.
  const trailingScan = scanTopLevelEntries(src);
  const firstTailEntry = trailingScan.entries.find((e) => e.key === 'view' || e.key === 'bom');
  const tailSuffix = firstTailEntry ? src.slice(firstTailEntry.blockStart) : '';
  let base = firstTailEntry ? src.slice(0, firstTailEntry.blockStart) : src;

  const cur = topoDoc(base);
  if (Object.hasOwn(cur, 'mapping')) {
    base = setYamlIn(base, ['mapping'], undefined, { order: TOP_KEYS });
  }
  if (Object.hasOwn(topoDoc(base), 'device_labels')) {
    base = setYamlIn(base, ['device_labels'], undefined, { order: TOP_KEYS });
  }

  const lines = base.length ? base.split(/\r?\n/) : [];
  while (lines.length > 0 && !lines[lines.length - 1].trim()) {
    lines.pop();
  }

  const blocks: string[][] = [];
  if (sections.deviceLabels !== undefined) {
    blocks.push(formatDeviceLabelsBlock(sections.deviceLabels));
  }
  if (sections.mapping !== undefined) {
    blocks.push(formatMappingBlock(sections.mapping));
  }

  for (const blk of blocks) {
    if (lines.length > 0) lines.push('');
    lines.push(...blk);
  }

  if (tailSuffix) {
    const head = lines.length > 0 ? `${lines.join(eol)}${eol}` : '';
    return `${head}${tailSuffix}`;
  }

  if (hadTrailingNewline && lines.length > 0) {
    lines.push('');
  }
  return lines.join(eol);
}

/** A group name not in the file yet. */
export function newGroupName(src: string, base = 'group'): string {
  return uniqueId(base, Object.keys(groupsOf(topoDoc(src))));
}

/** Adds a device set group after the others (created when the file has none). */
export function addGroup(src: string, name: string, group: Obj): string {
  const any = Object.keys(groupsOf(topoDoc(src))).length > 0;
  return setYamlIn(src, ['device_set_groups', name], group, { order: TOP_KEYS, depth: 2, gap: any });
}

/** Renames a group, and every link end and mapping entry naming it. */
export function renameGroup(src: string, from: string, to: string): string {
  let out = renameYamlKey(src, ['device_set_groups', from], to);
  const d = topoDoc(out);
  linksOf(d).forEach((t, i) => {
    for (const side of SIDES) if (isObj(t) && isObj(t[side]) && t[side].group === from) out = setYamlIn(out, ['topo', i, side, 'group'], to);
  });
  mappingOf(d).forEach((m, i) => { if (isObj(m) && m.group === from) out = setYamlIn(out, ['mapping', i, 'group'], to); });
  return out;
}

/** Link specs (indexes in `topo`) with an end in a group. */
export function linksOfGroup(src: string, group: string): number[] {
  return linksOf(topoDoc(src)).flatMap((t, i) => (isObj(t) && SIDES.some((s) => isObj(t[s]) && t[s].group === group) ? [i] : []));
}

/** Removes a group with the link specs and mapping entries naming it. */
export function deleteGroup(src: string, name: string): string {
  const d = topoDoc(src);
  let out = src;
  for (const i of linksOfGroup(src, name).reverse()) out = setYamlIn(out, ['topo', i], undefined);
  const maps = mappingOf(d).flatMap((m, i) => (isObj(m) && m.group === name ? [i] : []));
  for (const i of maps.reverse()) out = setYamlIn(out, ['mapping', i], undefined);
  return setYamlIn(out, ['device_set_groups', name], undefined);
}

const BUILTIN_ID_TOKENS = new Set([
  'dc.id',
  'topology.id',
  'group.id',
  'group.role',
  'device.index',
  'set.index',
  'set.device.index',
]);

function renameIdFormatVar(fmt: string, from: string, to: string): string {
  return fmt.replace(/\{([^{}]+)\}/g, (raw, inner: string) => {
    const colon = inner.indexOf(':');
    const name = colon < 0 ? inner : inner.slice(0, colon);
    const suffix = colon < 0 ? '' : inner.slice(colon);
    if (BUILTIN_ID_TOKENS.has(name)) return raw;
    if (name === from) return `{${to}${suffix}}`;
    if (name === `${from}.index`) return `{${to}.index${suffix}}`;
    return raw;
  });
}

function renameKeyTemplateVar(key: string, from: string, to: string): string {
  return key.replace(/\$\{([\w.-]+)\}/g, (raw, name: string) => {
    if (name === from) return `\${${to}}`;
    if (name === `${from}.index`) return `\${${to}.index}`;
    return raw;
  });
}

function renameSetIndexVar(val: string, from: string, to: string): string {
  return val.replace(/\$\{([\w.-]+)\}/g, (raw, name: string) => (name === `set.${from}.index` ? `\${set.${to}.index}` : raw));
}

/**
 * Renames a group's partition key at `index`, keeping references to that group's partition consistent across
 * sibling `per` lists, the group's `id_format` template, link ends (`key` and `filters`), and `mapping` `set_keys`.
 */
export function renamePartition(src: string, group: string, index: number, to: string): string {
  if (!to) return src;
  const d0 = topoDoc(src);
  const g0 = groupsOf(d0)[group];
  const parts0 = isObj(g0) && Array.isArray(g0.partitions) ? g0.partitions : [];
  const target = parts0[index];
  if (!isObj(target)) return src;
  const from = scalarStr(target.key).trim();
  if (from === to) return src;
  if (parts0.some((p, j) => j !== index && isObj(p) && scalarStr(p.key).trim() === to)) return src;

  let out = setYamlIn(src, ['device_set_groups', group, 'partitions', index, 'key'], to, { order: PARTITION_KEYS });
  if (Array.isArray(target.per) && target.per.length === 1) {
    const singlePer = scalarStr(target.per[0]).trim();
    if (singlePer) {
      out = setYamlIn(out, ['device_set_groups', group, 'partitions', index, 'per'], singlePer, { order: PARTITION_KEYS });
    }
  }
  if (!from) return out;

  // Sibling `per` dependencies (rewriting 1-item `[su]` lists to scalar form) and `id_format` on the same group.
  const g1 = groupsOf(topoDoc(out))[group];
  if (isObj(g1)) {
    if (Array.isArray(g1.partitions)) {
      g1.partitions.forEach((p, j) => {
        if (j === index || !isObj(p)) return;
        if (Array.isArray(p.per)) {
          if (p.per.length === 1) {
            if (scalarStr(p.per[0]).trim() === from) {
              out = setYamlIn(out, ['device_set_groups', group, 'partitions', j, 'per'], to, { order: PARTITION_KEYS });
            }
          } else {
            p.per.forEach((dep, m) => {
              if (scalarStr(dep).trim() === from) {
                out = setYamlIn(out, ['device_set_groups', group, 'partitions', j, 'per', m], to);
              }
            });
          }
        } else if (scalarStr(p.per).trim() === from) {
          out = setYamlIn(out, ['device_set_groups', group, 'partitions', j, 'per'], to, { order: PARTITION_KEYS });
        }
      });
    }
    const rawFmt = scalarStr(g1.id_format);
    if (rawFmt) {
      const nextFmt = renameIdFormatVar(rawFmt, from, to);
      if (nextFmt !== rawFmt) out = setGroupField(out, group, ['id_format'], nextFmt);
    }
  }

  // Link ends targeting `group`: `key` templates and `filters` (`<key>` and `<key>.index`).
  linksOf(topoDoc(out)).forEach((t, i) => {
    for (const side of SIDES) {
      const end = isObj(t) ? t[side] : undefined;
      if (!isObj(end) || scalarStr(end.group) !== group) continue;
      const rawKey = scalarStr(end.key);
      if (rawKey) {
        const nextKey = renameKeyTemplateVar(rawKey, from, to);
        if (nextKey !== rawKey) out = setYamlIn(out, ['topo', i, side, 'key'], nextKey);
      }
      if (isObj(end.filters)) {
        for (const fk of Object.keys(end.filters)) {
          if (fk === from && !(to in end.filters)) {
            out = renameYamlKey(out, ['topo', i, side, 'filters', fk], to);
          } else if (fk === `${from}.index` && !(`${to}.index` in end.filters)) {
            out = renameYamlKey(out, ['topo', i, side, 'filters', fk], `${to}.index`);
          }
        }
      }
    }
  });

  // Mapping entries targeting `group`: `set_keys` map keys and `${set.<key>.index}` value references.
  mappingOf(topoDoc(out)).forEach((m, mi) => {
    if (!isObj(m) || scalarStr(m.group) !== group || !Array.isArray(m.members)) return;
    m.members.forEach((batch, bi) => {
      if (!isObj(batch) || !isObj(batch.set_keys)) return;
      for (const [sk, sv] of Object.entries(batch.set_keys)) {
        const rawSv = scalarStr(sv);
        if (rawSv) {
          const nextSv = renameSetIndexVar(rawSv, from, to);
          if (nextSv !== rawSv) out = setYamlIn(out, ['mapping', mi, 'members', bi, 'set_keys', sk], nextSv);
        }
      }
      const refreshed = mappingOf(topoDoc(out))[mi];
      const refreshedBatch = isObj(refreshed) && Array.isArray(refreshed.members) ? refreshed.members[bi] : undefined;
      if (isObj(refreshedBatch) && isObj(refreshedBatch.set_keys) && from in refreshedBatch.set_keys && !(to in refreshedBatch.set_keys)) {
        out = renameYamlKey(out, ['mapping', mi, 'members', bi, 'set_keys', from], to);
      }
    });
  });

  return out;
}

/** Renames a group's port pool, and the link ends using it. */
export function renamePool(src: string, group: string, from: string, to: string): string {
  let out = renameYamlKey(src, ['device_set_groups', group, 'ports', from], to);
  linksOf(topoDoc(out)).forEach((t, i) => {
    for (const side of SIDES) {
      const end = isObj(t) ? t[side] : undefined;
      if (isObj(end) && end.group === group && end.ports === from) out = setYamlIn(out, ['topo', i, side, 'ports'], to);
    }
  });
  return out;
}

/** A link spec name not in the file yet (avoiding both explicit `name` entries and default `link <n>` names). */
export function newLinkName(src: string, base = 'link'): string {
  const taken = linksOf(topoDoc(src)).flatMap((t, i) => {
    const def = `link ${i + 1}`;
    if (!isObj(t)) return [def];
    const explicit = t.name !== undefined && t.name !== null && typeof t.name !== 'object' ? String(t.name).trim() : '';
    return explicit && explicit !== def ? [explicit, def] : [def];
  });
  return uniqueId(base, taken);
}

/** Appends a link spec to `topo` (created when missing); returns the source and the spec's index. */
export function addLink(src: string, link: Obj): { source: string; index: number } {
  const n = linksOf(topoDoc(src)).length;
  return { source: setYamlIn(src, ['topo', n], link, { order: TOP_KEYS, depth: 1, gap: n > 0 }), index: n };
}

/** Removes the link spec at `index` of `topo`. */
export function deleteLink(src: string, index: number): string {
  return setYamlIn(src, ['topo', index], undefined);
}

const FALLBACK_RACK_DESIGN_LINE_RE =
  /^((?:[^"'#]|"[^"\\]*(?:\\.[^"\\]*)*"|'[^']*')*?(?:^|[{,\s])(?:"rack_design"|'rack_design'|rack_design)\s*:\s*)("([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'|([^,#}\]\s]+))(.*)$/;

function rewriteRackDesignMatchField(
  src: string,
  basePath: YamlPath,
  clause: YamlValue | undefined,
  from: string,
  to: string,
): string {
  if (!isObj(clause) || !Object.hasOwn(clause, 'rack_design')) return src;
  let out = src;
  const raw = clause.rack_design;
  if (Array.isArray(raw)) {
    raw.forEach((item, idx) => {
      if (scalarStr(item).trim() === from) {
        out = setYamlIn(out, [...basePath, 'rack_design', idx], to);
      }
    });
  } else if (scalarStr(raw).trim() === from) {
    out = setYamlIn(out, [...basePath, 'rack_design'], to);
  }
  return out;
}

/**
 * Losslessly rewrites every reference to rack design `from` -> `to` in a topology YAML source
 * (`device_set_groups.<group>.rack_design`, plus any `rack_design` entries in `device_labels` or `mapping`),
 * preserving all comments, blank lines, and surrounding formatting.
 */
export function renameRackDesignInTopo(src: string, from: string, to: string): string {
  if (!from || !to || from === to || !src.includes(from)) return src;
  try {
    const parsed = parseYaml(src);
    if (!isObj(parsed)) return src;
    let out = src;

    for (const [group, g] of Object.entries(groupsOf(parsed))) {
      if (isObj(g) && scalarStr(g.rack_design).trim() === from) {
        out = setGroupField(out, group, ['rack_design'], to);
      }
    }

    const d1 = topoDoc(out);
    if (Array.isArray(d1.device_labels)) {
      d1.device_labels.forEach((lbl, li) => {
        if (!isObj(lbl) || !Array.isArray(lbl.values)) return;
        const isRackDesignLabel = scalarStr(lbl.name).trim() === 'rack_design';
        lbl.values.forEach((val, vi) => {
          if (!isObj(val)) return;
          if (isRackDesignLabel && scalarStr(val.value).trim() === from) {
            out = setYamlIn(out, ['device_labels', li, 'values', vi, 'value'], to);
          }
          if (Array.isArray(val.match)) {
            val.match.forEach((cl, ci) => {
              out = rewriteRackDesignMatchField(
                out,
                ['device_labels', li, 'values', vi, 'match', ci],
                cl,
                from,
                to,
              );
            });
          } else {
            out = rewriteRackDesignMatchField(
              out,
              ['device_labels', li, 'values', vi, 'match'],
              val.match,
              from,
              to,
            );
          }
        });
      });
    }

    const d2 = topoDoc(out);
    mappingOf(d2).forEach((m, mi) => {
      if (!isObj(m)) return;
      if (scalarStr(m.rack_design).trim() === from) {
        out = setYamlIn(out, ['mapping', mi, 'rack_design'], to);
      }
      if (!Array.isArray(m.members)) return;
      m.members.forEach((batch, bi) => {
        if (!isObj(batch)) return;
        if (scalarStr(batch.rack_design).trim() === from) {
          out = setYamlIn(out, ['mapping', mi, 'members', bi, 'rack_design'], to);
        }
        out = rewriteRackDesignMatchField(
          out,
          ['mapping', mi, 'members', bi, 'select'],
          batch.select,
          from,
          to,
        );
      });
    });

    return out;
  } catch {
    const eol = src.includes('\r\n') ? '\r\n' : '\n';
    let changed = false;
    const nextLines = src.split(/\r?\n/).map((rawLine) => {
      const noComment = withoutComment(rawLine);
      if (!noComment.includes(from)) return rawLine;
      const commentSuffix = rawLine.slice(noComment.length);
      const m = FALLBACK_RACK_DESIGN_LINE_RE.exec(noComment);
      if (!m) return rawLine;
      const val = (m[3] ?? m[4] ?? m[5] ?? '').trim();
      if (val !== from) return rawLine;
      changed = true;
      const rawToken = m[2] ?? '';
      const nextToken = rawToken.startsWith('"')
        ? `"${to}"`
        : rawToken.startsWith("'")
          ? `'${to}'`
          : to;
      return `${m[1]}${nextToken}${m[6]}${commentSuffix}`;
    });
    return changed ? nextLines.join(eol) : src;
  }
}
