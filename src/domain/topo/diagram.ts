import { analyzeGroupPartitions, type GroupPartitionModel } from './partitions';
import { hasMappedEndKeys, isSelfInstanceLink, keyVars, type Topology, type VGroup, type VirtualTopo, type VLink } from './virtual';
import { parseYaml, type YamlValue } from './yaml';
import {
  drawnValues,
  matchKeyTemplate,
  numericRangeWithGaps,
  numericSpanWithGaps,
  parseKeyTemplate,
  pick,
  renderKeyTemplate,
  sliceTopo,
  templatesShareSkeleton,
  withGaps,
  withNumericRangeGaps,
  withNumericSpanGaps,
  type ParsedKeyTemplate,
  type Slice,
} from './slice';
import { portLayout, portUse } from './ports';

/** What the diagram shows. */
export interface DiagramOptions {
  /**
   * Partition keys a group box is split by, outer first (`plane>su`: one box per plane, inside it one per su), by
   * group name. '' = none; missing = the default (see shownNesting).
   */
  partition: Record<string, string>;
  /** Show each group's port grids. */
  ports: boolean;
}

/** Per-topology view state, saved with the topology: moved and collapsed group boxes. */
export interface DiagramView {
  /** Group name -> offset from its laid-out position. */
  offsets?: Record<string, { dx: number; dy: number }>;
  /** Groups drawn as their header only. */
  collapsed?: string[];
}

export const DEFAULT_OPTIONS: DiagramOptions = { partition: {}, ports: true };

/** Layout metrics (SVG units). */
export const M = {
  pad: 24, gapX: 40, gapY: 120, head: 44, minW: 720, ruleRoom: 40,
  /** Extra header line (the device type). */
  headLine: 16,
  /** Height of one rule (two text lines and a gap). */
  ruleH: 40,
  dev: { w: 34, h: 20 }, gap: 6, ellipsis: 16, set: { head: 18, pad: 6, minW: 64 },
  /** Port grid: cell size, room for the summary and column numbers, room for lane letters. */
  grid: { cell: 7, head: 24, left: 12 },
} as const;

/** Minimum X/Y coordinate (SVG units) for moved or dragged group boxes inside the diagram canvas. */
export const BOX_MIN_XY = 4;

/** A drawn device: label, and the partition key values and 1-based `<key>.index` positions that place it. */
export interface DevBox {
  label: string;
  title: string;
  x: number;
  y: number;
  w: number;
  h: number;
  values: Record<string, string>;
  /** 1-based `<key>.index` within each partition key's set. */
  indices?: Record<string, number>;
  /** 0-based member index in `0 .. group.count - 1` when resolved. */
  memberIdx?: number;
  /** Position inside its innermost drawn set (`1..size` on multi-device sets, `1` on 1-device sets). */
  index?: number;
}
/** A drawn set (or the group body): nested sets or a row of devices, with ellipses for skipped values. */
export interface SetBox { label: string; x: number; y: number; w: number; h: number; sets: SetBox[]; devices: DevBox[]; ellipses: { x: number; y: number }[] }
export interface PortCell {
  port: string; col: number; row: number;
  /** Pool of this edge holding the port. */
  pool?: string;
  /** Pool on the opposite edge holding it; `otherUsed` when a link spec uses it there (drawn grey). */
  other?: string;
  otherUsed?: boolean;
  /** Link spec using the port. */
  link?: number;
}
/** Every port of one device on one edge of its group box (pools linking up on top, the rest at the bottom). */
export interface PortGrid {
  side: 'top' | 'bottom';
  cols: string[];
  rows: string[];
  cells: PortCell[];
  pools: { name: string; ports: number; used: number; slots: number }[];
  x: number; y: number; w: number; h: number;
}
export interface GroupBox {
  group: VGroup;
  tier: number;
  x: number; y: number; w: number; h: number;
  /** Laid-out coordinates before applying `DiagramView.offsets`. */
  baseX?: number; baseY?: number;
  /** Partition keys the box is split by, outer first (empty = none). */
  nesting: string[];
  caption: string;
  /** Device type of the members, as the Devices module names it (shown under the title). */
  device?: string;
  /** Header height: the title, the device type when set, the caption. */
  head: number;
  /** Drawn as its header only: no sets, devices or port grids; links end on the box edge. */
  collapsed: boolean;
  grids: PortGrid[];
  body: SetBox;
}
/** A line of a link spec: device to device, or to a collapsed group's box edge (`bundle`: stands for all its lines; `arcY`: cubic control Y for intra-group arcs). */
export interface LinkLine { link: number; from: [number, number]; to: [number, number]; bundle?: boolean; arcY?: number }
/** Where a link spec's rule text goes: right-aligned in the gap between its two tiers. */
export interface RuleAnchor { link: number; x: number; y: number }
export interface TopoDiagram { width: number; height: number; boxes: GroupBox[]; lines: LinkLine[]; rules: RuleAnchor[] }

const fmt = (n: number) => (Number.isInteger(n) ? n.toLocaleString('en-US') : n.toFixed(1));
const rowW = (xs: { w: number }[], gap: number) => xs.reduce((s, x) => s + x.w, 0) + Math.max(0, xs.length - 1) * gap;

/** Tier of each group: one above the highest group linking into it (from -> to). */
function tiers(v: VirtualTopo): Map<string, number> {
  const tier = new Map(v.groups.map((g) => [g.name, 0]));
  for (let i = 0; i < v.groups.length; i++) {
    let changed = false;
    for (const l of v.links) {
      if (l.from.group === l.to.group || !tier.has(l.from.group) || !tier.has(l.to.group)) continue;
      const want = tier.get(l.from.group)! + 1;
      if (tier.get(l.to.group)! < want) { tier.set(l.to.group, want); changed = true; }
    }
    if (!changed) break;
  }
  return tier;
}

/** Nestings a group can be drawn with: each valid key, and each valid ordered pair `outer>inner`. */
export function nestingChoices(g: VGroup): string[] {
  const model = analyzeGroupPartitions(g);
  if (!model) return [];
  const keys = model.partitions.map((p) => p.key);
  return [...keys, ...keys.flatMap((a) => keys.filter((b) => model.canNestInDiagram(a, b)).map((b) => `${a}>${b}`))];
}

/** Updates a group's chosen partition split (`su`, `su>plane`) when one of its partition keys is renamed. */
export function renamePartitionInOptions(o: DiagramOptions, group: string, from: string, to: string): DiagramOptions {
  const cur = Object.hasOwn(o.partition, group) ? o.partition[group] : undefined;
  if (!cur) return o;
  const next = cur.split('>').map((k) => (k === from ? to : k)).join('>');
  return next === cur ? o : { ...o, partition: { ...o.partition, [group]: next } };
}

const TOP_LEVEL_TOPO_KEYS = new Set([
  'topology',
  'version',
  'dc',
  'device_set_groups',
  'topo',
  'device_labels',
  'mapping',
]);

function isYamlRecord(v: YamlValue | undefined): v is { [k: string]: YamlValue } {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function isValidOffset(v: unknown): v is { dx: number; dy: number } {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const { dx, dy } = v as { dx?: unknown; dy?: unknown };
  return (
    typeof dx === 'number' &&
    typeof dy === 'number' &&
    Number.isFinite(dx) &&
    Number.isFinite(dy) &&
    (dx !== 0 || dy !== 0)
  );
}

/**
 * Extracts group names from an already-parsed topology YAML root value, or `undefined` when `device_set_groups` is
 * absent/invalid (unless `treatMissingAsEmpty` is true and the document has only recognized top-level topology keys
 * or is empty).
 */
export function groupNamesFromYamlValue(
  doc: YamlValue | undefined,
  treatMissingAsEmpty = false,
): string[] | undefined {
  if (doc === undefined || doc === null) return treatMissingAsEmpty ? [] : undefined;
  if (!isYamlRecord(doc)) return undefined;
  if (!Object.hasOwn(doc, 'device_set_groups')) {
    if (treatMissingAsEmpty && Object.keys(doc).every((k) => TOP_LEVEL_TOPO_KEYS.has(k))) {
      return [];
    }
    return undefined;
  }
  const dsg = doc.device_set_groups;
  if (dsg === undefined || dsg === null) return [];
  if (!isYamlRecord(dsg)) return undefined;
  return Object.keys(dsg);
}

/**
 * Group names defined in `src`'s `device_set_groups` map, or `undefined` when `src` does not parse with a valid
 * `device_set_groups` section (so temporary YAML syntax or key typos never wipe saved view state mid-edit).
 */
export function parseTopoGroupNames(src: string, treatMissingAsEmpty = false): string[] | undefined {
  let doc: YamlValue;
  try {
    doc = parseYaml(src);
  } catch {
    return undefined;
  }
  return groupNamesFromYamlValue(doc, treatMissingAsEmpty);
}

/**
 * Normalizes a `DiagramView` (filtering to `allowedGroups` when provided, dropping zero offsets and duplicate
 * `collapsed` entries, and returning `undefined` when nothing remains moved or collapsed).
 * Preserves the input `view` reference when effective contents are unchanged.
 */
export function pruneDiagramView(
  view: DiagramView | undefined,
  allowedGroups?: ReadonlySet<string>,
): DiagramView | undefined {
  if (!view) return undefined;

  const rawOffsets =
    view.offsets && typeof view.offsets === 'object' && !Array.isArray(view.offsets) ? view.offsets : undefined;
  let offsetsChanged = view.offsets !== undefined && rawOffsets === undefined;
  const nextOffsets: Record<string, { dx: number; dy: number }> = {};
  let offsetCount = 0;
  if (rawOffsets) {
    for (const [k, off] of Object.entries(rawOffsets)) {
      if ((allowedGroups && !allowedGroups.has(k)) || !isValidOffset(off)) {
        offsetsChanged = true;
        continue;
      }
      nextOffsets[k] = off;
      offsetCount += 1;
    }
    if (offsetCount === 0) offsetsChanged = true;
  }

  const rawCollapsed = Array.isArray(view.collapsed) ? view.collapsed : undefined;
  let collapsedChanged = view.collapsed !== undefined && rawCollapsed === undefined;
  const nextCollapsed: string[] = [];
  if (rawCollapsed) {
    const seen = new Set<string>();
    for (const k of rawCollapsed) {
      if (typeof k !== 'string' || seen.has(k) || (allowedGroups && !allowedGroups.has(k))) {
        collapsedChanged = true;
        continue;
      }
      seen.add(k);
      nextCollapsed.push(k);
    }
    if (nextCollapsed.length === 0) collapsedChanged = true;
  }

  if (offsetCount === 0 && nextCollapsed.length === 0) {
    return undefined;
  }

  const extraViewKeys = Object.keys(view).some((k) => k !== 'offsets' && k !== 'collapsed');
  if (!offsetsChanged && !collapsedChanged && !extraViewKeys) {
    return view;
  }

  return {
    ...(offsetCount > 0 ? { offsets: offsetsChanged ? nextOffsets : rawOffsets! } : {}),
    ...(nextCollapsed.length > 0 ? { collapsed: collapsedChanged ? nextCollapsed : rawCollapsed! } : {}),
  };
}

function renameGroupInView(view: DiagramView | undefined, from: string, to: string): DiagramView | undefined {
  if (!view || from === to) return view;
  const rawOffsets =
    view.offsets && typeof view.offsets === 'object' && !Array.isArray(view.offsets) ? view.offsets : undefined;
  let nextOffsets = rawOffsets;
  if (rawOffsets && (Object.hasOwn(rawOffsets, from) || Object.hasOwn(rawOffsets, to))) {
    nextOffsets = {};
    for (const [k, v] of Object.entries(rawOffsets)) {
      if (k === to) continue;
      nextOffsets[k === from ? to : k] = v;
    }
  }
  const rawCollapsed = Array.isArray(view.collapsed) ? view.collapsed : undefined;
  let nextCollapsed = rawCollapsed;
  if (rawCollapsed && (rawCollapsed.includes(from) || rawCollapsed.includes(to))) {
    nextCollapsed = rawCollapsed.filter((k) => k !== to).map((k) => (k === from ? to : k));
  }
  if (nextOffsets === rawOffsets && nextCollapsed === rawCollapsed) return view;
  return {
    ...(nextOffsets ? { offsets: nextOffsets } : {}),
    ...(nextCollapsed ? { collapsed: nextCollapsed } : {}),
  };
}

/**
 * Reconciles a topology's `DiagramView` across group renames and deletions in `source`, omitting `view` (`undefined`)
 * once no live group remains moved or collapsed.
 */
export function reconcileDiagramView(
  view: DiagramView | undefined,
  source: string,
  renamed?: { from: string; to: string },
  prevSource?: string,
): DiagramView | undefined {
  if (!view) return undefined;
  const afterRename = renamed ? renameGroupInView(view, renamed.from, renamed.to) : view;
  const hadGroups = prevSource !== undefined && parseTopoGroupNames(prevSource) !== undefined;
  const liveGroups = parseTopoGroupNames(source, hadGroups);
  return pruneDiagramView(afterRename, liveGroups ? new Set(liveGroups) : undefined);
}

/** Structural equality for normalized `DiagramView` values. */
export function diagramViewsEqual(a: DiagramView | undefined, b: DiagramView | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const aCol = a.collapsed ?? [];
  const bCol = b.collapsed ?? [];
  if (aCol.length !== bCol.length) return false;
  for (let i = 0; i < aCol.length; i++) {
    if (aCol[i] !== bCol[i]) return false;
  }
  const aOff = a.offsets;
  const bOff = b.offsets;
  if (aOff === bOff) return true;
  const aKeys = aOff ? Object.keys(aOff) : [];
  const bKeys = bOff ? Object.keys(bOff) : [];
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (!bOff || !Object.hasOwn(bOff, k)) return false;
    const va = aOff![k];
    const vb = bOff[k];
    if (va.dx !== vb.dx || va.dy !== vb.dy) return false;
  }
  return true;
}

/** Normalizes a `Topology`'s `view` against its YAML `device_set_groups`, omitting `view` when empty. */
export function normalizeTopology(t: Topology, prevSource?: string): Topology {
  const nextView = reconcileDiagramView(
    t.view,
    t.source,
    undefined,
    typeof prevSource === 'string' ? prevSource : undefined,
  );
  if (nextView === undefined) {
    if (!Object.hasOwn(t, 'view')) return t;
    const { view: _prevView, ...rest } = t;
    void _prevView;
    return rest;
  }
  return nextView === t.view ? t : { ...t, view: nextView };
}

/**
 * Clamps a dragged group box's live position `(box.x + rawDx, box.y + rawDy)` inside the diagram's top-left
 * boundary (`x >= BOX_MIN_XY`, `y >= BOX_MIN_XY`).
 */
export function clampGroupBoxPosition(
  box: Pick<GroupBox, 'x' | 'y'>,
  rawDx: number,
  rawDy: number,
): { x: number; y: number } {
  return {
    x: Math.max(BOX_MIN_XY, box.x + rawDx),
    y: Math.max(BOX_MIN_XY, box.y + rawDy),
  };
}

/**
 * Commits a completed drag delta `(rawDx, rawDy)` (SVG units) on `box` into `view`, clamping the stored offset at
 * `BOX_MIN_XY` relative to `box`'s laid-out `(baseX, baseY)` position so travel past the top/left edge never
 * accumulates negative debt, and returning `undefined` when `box`'s clamped position did not change.
 */
export function commitGroupBoxDrag(
  view: DiagramView,
  box: Pick<GroupBox, 'group' | 'x' | 'y' | 'baseX' | 'baseY'>,
  rawDx: number,
  rawDy: number,
): DiagramView | undefined {
  const name = box.group.name;
  const fallbackOff = view.offsets && Object.hasOwn(view.offsets, name) ? view.offsets[name] : undefined;
  const baseX = box.baseX ?? (box.x - (fallbackOff?.dx ?? 0));
  const baseY = box.baseY ?? (box.y - (fallbackOff?.dy ?? 0));
  const { x: targetX, y: targetY } = clampGroupBoxPosition(box, rawDx, rawDy);
  const minDx = Math.floor(BOX_MIN_XY - baseX);
  const minDy = Math.floor(BOX_MIN_XY - baseY);
  const nextDx = targetX <= BOX_MIN_XY ? minDx : Math.max(minDx, Math.round(targetX - baseX));
  const nextDy = targetY <= BOX_MIN_XY ? minDy : Math.max(minDy, Math.round(targetY - baseY));
  const committedX = Math.max(BOX_MIN_XY, baseX + nextDx);
  const committedY = Math.max(BOX_MIN_XY, baseY + nextDy);
  if (committedX === box.x && committedY === box.y) {
    return undefined;
  }
  const nextOffsets: Record<string, { dx: number; dy: number }> = {};
  if (view.offsets) {
    for (const [k, v] of Object.entries(view.offsets)) {
      if (k !== name) nextOffsets[k] = v;
    }
  }
  if (nextDx !== 0 || nextDy !== 0) {
    nextOffsets[name] = { dx: nextDx, dy: nextDy };
  }
  const { offsets: _prevOffsets, ...rest } = view;
  void _prevOffsets;
  return Object.keys(nextOffsets).length > 0 ? { ...rest, offsets: nextOffsets } : rest;
}

/** Prunes per-group partition split overrides not present in `allowedGroups` (preserving reference when unchanged). */
export function prunePartitionOverrides(
  partition: Record<string, string>,
  allowedGroups?: ReadonlySet<string>,
): Record<string, string> {
  if (!allowedGroups) return partition;
  const entries = Object.entries(partition);
  if (entries.length === 0) return partition;
  let changed = false;
  const next: Record<string, string> = {};
  for (const [k, v] of entries) {
    if (!allowedGroups.has(k)) {
      changed = true;
      continue;
    }
    next[k] = v;
  }
  return changed ? next : partition;
}

/** Reconciles per-group partition split overrides (`Groups ▾`) across group renames and deletions in `source`. */
export function reconcilePartitionOverrides(
  partition: Record<string, string>,
  source: string,
  renamed?: { from: string; to: string },
  prevSource?: string,
): Record<string, string> {
  let cur = partition;
  if (renamed && renamed.from !== renamed.to) {
    if (Object.hasOwn(cur, renamed.from) || Object.hasOwn(cur, renamed.to)) {
      const next: Record<string, string> = {};
      for (const [k, v] of Object.entries(cur)) {
        if (k === renamed.to) continue;
        next[k === renamed.from ? renamed.to : k] = v;
      }
      cur = next;
    }
  }
  if (Object.keys(cur).length === 0) return cur;
  const hadGroups = prevSource !== undefined && parseTopoGroupNames(prevSource) !== undefined;
  const liveGroups = parseTopoGroupNames(source, hadGroups);
  return prunePartitionOverrides(cur, liveGroups ? new Set(liveGroups) : undefined);
}

/** Reconciles `DiagramOptions` (`Groups ▾` partition split overrides) across group renames and deletions in `source`. */
export function reconcileDiagramOptions(
  options: DiagramOptions,
  source: string,
  renamed?: { from: string; to: string },
  prevSource?: string,
): DiagramOptions {
  const nextPartition = reconcilePartitionOverrides(options.partition, source, renamed, prevSource);
  return nextPartition === options.partition ? options : { ...options, partition: nextPartition };
}

/**
 * The nesting shown for a group: the option when valid; else at most two keys, in this order: the key a mapped
 * link uses on the group (the planes that pair up), the key it is reached by from below, the key it reaches up with.
 * A flat finer partition is nested inside a coarser one when it nests exactly (`su>rack`); otherwise only the chosen split is drawn.
 */
export function shownNesting(g: VGroup, o: DiagramOptions, v: VirtualTopo): string {
  const choices = nestingChoices(g);
  const p = Object.hasOwn(o.partition, g.name) ? o.partition[g.name] : undefined;
  if (p !== undefined) {
    if (p === '' || choices.includes(p)) return p;
    const outerChoice = p.split('>')[0];
    if (outerChoice && choices.includes(outerChoice)) return outerChoice;
  }
  const model = analyzeGroupPartitions(g);
  if (!model || !choices.length) return '';

  const keys: string[] = [];
  const add = (key?: string) => {
    for (const raw of keyVars(key ?? '')) {
      const k = raw.endsWith('.index') ? raw.slice(0, -6) : raw;
      if (model.byKey.has(k) && !keys.includes(k)) keys.push(k);
    }
  };
  const links = v.links.filter((l) => l.from.group !== l.to.group);
  for (const l of links) if (l.map.length && hasMappedEndKeys(l)) { if (l.from.group === g.name) add(l.from.key); if (l.to.group === g.name) add(l.to.key); }
  for (const l of links) if (l.to.group === g.name) add(l.to.key);
  for (const l of links) if (l.from.group === g.name) add(l.from.key);
  for (const l of v.links) if (l.from.group === g.name && l.to.group === g.name) { add(l.from.key); add(l.to.key); }

  const primary = keys.length ? keys.slice(0, 2) : [model.partitions[0].key];
  if (primary.length === 2) {
    const [k0, k1] = primary;
    if (model.canNestInDiagram(k0, k1)) return `${k0}>${k1}`;
    if (model.canNestInDiagram(k1, k0)) return `${k1}>${k0}`;
    return k0;
  }

  const [k0] = primary;
  const outerPart = model.byKey.get(k0);
  if (outerPart) {
    const finer = model.partitions.find(
      (cand) => cand.key !== k0 && cand.count > outerPart.count && model.flatNestsInside(k0, cand.key),
    );
    if (finer) return `${k0}>${finer.key}`;
  }
  return k0;
}

/** Places a row of items (devices or sets) and ellipses left to right, and sizes the box to it. */
function placeRow(box: SetBox, items: ({ w: number; h: number; x: number } | null)[]): void {
  let x = 0;
  const h = Math.max(M.dev.h, ...items.map((it) => it?.h ?? 0));
  for (const it of items) {
    if (!it) { box.ellipses.push({ x: x + M.ellipsis / 2, y: h / 2 + 4 }); x += M.ellipsis + M.gap; continue; }
    it.x = x; x += it.w + M.gap;
  }
  box.w = Math.max(0, x - M.gap); box.h = h;
}

function drawnForLevel(
  slice: Slice,
  g: VGroup,
  model: GroupPartitionModel | undefined,
  outer: string | undefined,
  values: Readonly<Record<string, string>>,
  key: string,
): (string | null)[] {
  if (outer !== undefined && model?.flatNestsInside(outer, key)) {
    const outerVal = values[outer];
    const span = outerVal !== undefined ? model.nestedInnerValues(outer, outerVal, key) : undefined;
    if (span) {
      const s = slice.get(g.name)?.get(key);
      if (s?.fromMap) {
        const subVals = (s.outerKey === outer ? s.byOuter?.get(outerVal!)?.values : undefined) ?? s.values;
        if (span.rangeStart !== undefined && span.rangeEnd !== undefined) {
          const rs = span.rangeStart;
          const re = span.rangeEnd;
          const inSpan = subVals.filter(
            (v) => /^\d+$/.test(v) && Number(v) >= rs && Number(v) <= re && String(Number(v)) === v,
          );
          if (inSpan.length) return withNumericSpanGaps(pick(inSpan), rs, re);
        } else if (span.values) {
          const set = new Set(span.values);
          const inSpan = subVals.filter((v) => set.has(v));
          if (inSpan.length) return withGaps(pick(inSpan), span.values);
        }
      }
      if (span.rangeStart !== undefined && span.rangeEnd !== undefined) {
        return numericSpanWithGaps(span.rangeStart, span.rangeEnd);
      }
      const sv = span.values ?? [];
      return withGaps(pick(sv), sv);
    }
  }
  if (outer !== undefined) {
    const outerVal = values[outer];
    const s = outerVal !== undefined ? slice.get(g.name)?.get(key) : undefined;
    const sub = s?.outerKey === outer ? s.byOuter?.get(outerVal!) : undefined;
    if (sub && sub.values.length > 0) {
      return sub.rangeCount !== undefined
        ? withNumericRangeGaps(sub.values, sub.rangeCount)
        : withGaps(sub.values, sub.order);
    }
  }
  return drawnValues(slice, g, key);
}

/**
 * One level of a group box: a set box `<key> <value> · <n> dev` per drawn value of `keys[0]`, each holding the next
 * level; past the last key, the set's devices labelled by their number in the set.
 */
function buildLevel(
  g: VGroup,
  keys: string[],
  outer: string | undefined,
  size: number,
  values: Record<string, string>,
  slice: Slice,
  model: GroupPartitionModel | undefined,
): SetBox {
  const box: SetBox = { label: '', x: 0, y: 0, w: 0, h: 0, sets: [], devices: [], ellipses: [] };
  const dev = (label: string, title: string, subsetValues: Record<string, string>, ordInSubset: number): DevBox => {
    const memberIdx = model ? model.nthMatchingMember(subsetValues, ordInSubset) : ordInSubset - 1;
    const coord = model && memberIdx !== undefined ? model.coordAt(memberIdx) : undefined;
    return {
      label,
      title,
      x: 0,
      y: 0,
      w: M.dev.w,
      h: M.dev.h,
      values: coord ? coord.partitionValues : subsetValues,
      indices: coord ? coord.partitionIndices : {},
      ...(memberIdx !== undefined && memberIdx >= 0 && memberIdx < g.count ? { memberIdx } : {}),
      index: ordInSubset,
    };
  };
  const [key, ...rest] = keys;
  if (!key) {
    const n = Math.max(0, Math.round(size));
    const items = numericRangeWithGaps(n).map((i) => (i === null ? null : dev(i, `device ${i} of ${n}`, values, Number(i))));
    box.devices = items.filter((x): x is DevBox => !!x);
    placeRow(box, items);
    return box;
  }
  const drawn = drawnForLevel(slice, g, model, outer, values, key);
  const part = g.partitions.find((x) => x.key === key);
  const subSize = (val: string): number =>
    model
      ? model.countMatchingSubset({ ...values, [key]: val })
      : part?.sizes
        ? (Object.hasOwn(part.sizes, val) ? part.sizes[val] : 0)
        : (part?.size ?? 0);
  const items = drawn.map((val) => {
    if (val === null) return null;
    const n = subSize(val);
    const inner = buildLevel(g, rest, key, n, { ...values, [key]: val }, slice, model);
    inner.x = M.set.pad; inner.y = M.set.head;
    const label = `${key} ${val} · ${fmt(n)} dev`;
    const w = Math.max(inner.w + 2 * M.set.pad, Math.ceil(label.length * 6.2) + 2 * M.set.pad, M.set.minW);
    return { label, x: 0, y: 0, w, h: M.set.head + inner.h + M.set.pad, sets: [inner], devices: [], ellipses: [] } as SetBox;
  });
  box.sets = items.filter((x): x is SetBox => !!x);
  placeRow(box, items);
  return box;
}

function groupCaption(group: VGroup, keys: readonly string[], model: GroupPartitionModel | undefined): string {
  if (!keys.length) return 'devices';
  return keys
    .map((k, idx) => {
      const p = group.partitions.find((x) => x.key === k)!;
      if (p.sizes) return k;
      if (!model || p.count <= 0) {
        return !p.per && p.count > 0 && Number.isSafeInteger(p.size) && p.size >= 1 ? `${k} ${p.count} x ${p.size}` : k;
      }
      let perSet: number | undefined;
      if (idx === 0 || model.flatNestsInside(keys[0], k)) {
        perSet = group.count / p.count;
      } else {
        const outerAp = model.byKey.get(keys[0]);
        if (outerAp && (outerAp.kind === 'equal' || outerAp.uniformValueTotal) && outerAp.count > 0) {
          perSet = group.count / (outerAp.count * p.count);
        }
      }
      return perSet !== undefined && Number.isSafeInteger(perSet) && perSet >= 1 ? `${k} ${p.count} x ${perSet}` : k;
    })
    .join(' › ');
}

/** Every device box of a group, absolute. */
export function groupDevices(b: GroupBox): DevBox[] {
  const out: DevBox[] = [];
  const walk = (s: SetBox, ox: number, oy: number) => {
    const x = ox + s.x; const y = oy + s.y;
    for (const d of s.devices) out.push({ ...d, x: x + d.x, y: y + d.y });
    for (const c of s.sets) walk(c, x, y);
  };
  walk(b.body, b.x, b.y);
  return out;
}

/** Port grids of a group: pools facing up on top, the rest at the bottom; both the same layout. */
function portGrids(g: VGroup, v: VirtualTopo, facesUp: (pool: string) => boolean): PortGrid[] {
  if (!Object.keys(g.pools).length) return [];
  const layout = portLayout(g);
  const use = portUse(g, v);
  const grids: PortGrid[] = [];
  for (const side of ['top', 'bottom'] as const) {
    const names = Object.keys(g.pools).filter((n) => facesUp(n) === (side === 'top'));
    if (!names.length) continue;
    const mine = new Set(names);
    grids.push({
      side, cols: layout.cols, rows: layout.rows,
      cells: layout.cells.map((c) => {
        const pool = use.pool.get(c.port);
        if (pool && mine.has(pool)) return { ...c, pool, link: use.owner.get(c.port) };
        return { ...c, other: pool, otherUsed: use.owner.has(c.port) };
      }),
      pools: names.map((n) => ({ name: n, ports: g.pools[n], used: use.used.get(n) ?? 0, slots: g.poolSlots[n]?.length ?? 1 })),
      x: 0, y: 0, w: M.grid.left + layout.cols.length * M.grid.cell, h: M.grid.head + layout.rows.length * M.grid.cell,
    });
  }
  return grids;
}

/**
 * Tiered diagram of a virtual topology, drawn as a slice (see slice.ts): each group box is split by at most two
 * partition keys and shows its port grids; each link spec draws device-to-device lines between the drawn devices.
 * `devices`: group name -> its device type's name, shown in the box header.
 */
export function layoutDiagram(v: VirtualTopo, o: DiagramOptions = DEFAULT_OPTIONS, view: DiagramView = {}, devices: Record<string, string> = {}): TopoDiagram {
  const collapsed = new Set(view.collapsed ?? []);
  const tier = tiers(v);
  const nesting = new Map(v.groups.map((g) => { const s = shownNesting(g, o, v); return [g.name, s ? s.split('>') : []]; }));
  // A pool faces up when it links to a higher tier (equal tiers: the from end).
  const up = new Set<string>();
  for (const l of v.links) {
    if (l.from.group === l.to.group) continue;
    const fromLow = (tier.get(l.to.group) ?? 0) >= (tier.get(l.from.group) ?? 0);
    up.add(fromLow ? `${l.from.group}\u0000${l.from.ports}` : `${l.to.group}\u0000${l.to.ports}`);
  }
  const slice = sliceTopo(v, nesting);
  const models = new Map(v.groups.map((group) => [group.name, analyzeGroupPartitions(group)]));
  const boxes: GroupBox[] = v.groups.map((group) => {
    const keys = nesting.get(group.name)!;
    const folded = collapsed.has(group.name);
    const model = models.get(group.name);
    const body = folded ? { label: '', x: 0, y: 0, w: 0, h: 0, sets: [], devices: [], ellipses: [] } : buildLevel(group, keys, undefined, group.count, {}, slice, model);
    const caption = groupCaption(group, keys, model);
    const grids = o.ports && !folded ? portGrids(group, v, (pool) => up.has(`${group.name}\u0000${pool}`)) : [];
    const top = grids.find((q) => q.side === 'top'); const bottom = grids.find((q) => q.side === 'bottom');
    const device = Object.hasOwn(devices, group.name) ? devices[group.name] : undefined;
    const head = M.head + (device ? M.headLine : 0);
    const w = Math.max(body.w + 24, group.name.length * 9 + 200, caption.length * 6.4 + 24, (device?.length ?? 0) * 7 + 40, ...grids.map((q) => q.w + 24));
    body.y = head + (top ? top.h + 8 : 0);
    body.x = (w - body.w) / 2;
    if (top) { top.x = (w - top.w) / 2; top.y = head; }
    if (bottom) { bottom.x = (w - bottom.w) / 2; bottom.y = body.y + body.h + 8; }
    const h = folded ? head : body.y + body.h + 12 + (bottom ? bottom.h + 4 : 0);
    return { group, tier: tier.get(group.name) ?? 0, x: 0, y: 0, w, h, nesting: keys, caption, ...(device ? { device } : {}), head, collapsed: folded, grids, body };
  });
  // Tiers top-down, each centred on the widest.
  const top = Math.max(0, ...boxes.map((b) => b.tier));
  const rows = Array.from({ length: top + 1 }, (_, i) => boxes.filter((b) => b.tier === top - i));
  const widest = Math.max(0, ...rows.map((t) => rowW(t, M.gapX)));
  const width = M.pad * 2 + Math.max(widest, M.minW) + M.ruleRoom;
  let y = M.pad;
  for (const t of rows) {
    let x = M.pad + (widest - rowW(t, M.gapX)) / 2;
    for (const b of t) { b.x = x; b.y = y; b.baseX = x; b.baseY = y; x += b.w + M.gapX; }
    y += Math.max(0, ...t.map((b) => b.h)) + M.gapY;
  }
  // Moved boxes: their offset, kept inside the drawing's top-left corner (the drawing grows right / down).
  const hasOffset = (name: string) => Boolean(view.offsets && Object.hasOwn(view.offsets, name));
  for (const b of boxes) {
    const off = hasOffset(b.group.name) ? view.offsets![b.group.name] : undefined;
    if (off) { b.x = Math.max(BOX_MIN_XY, b.x + off.dx); b.y = Math.max(BOX_MIN_XY, b.y + off.dy); }
  }
  const at = new Map(boxes.map((b) => [b.group.name, b]));
  const endCtxByGroup = new Map<string, EndDevicesContext>(
    boxes.map((b) => [
      b.group.name,
      {
        group: b.group,
        nesting: b.nesting,
        model: models.get(b.group.name),
        devs: groupDevices(b),
      },
    ]),
  );
  const lines: LinkLine[] = [];
  const rules: RuleAnchor[] = [];
  const bottomSelfRules = new Map<string, RuleAnchor[]>();
  v.links.forEach((l, li) => {
    const a = at.get(l.from.group); const b = at.get(l.to.group);
    if (!a || !b) return;
    if (a === b) {
      if (a.collapsed) {
        const edgeY = a.y + a.h;
        const peakY = edgeY + 22;
        lines.push({ link: li, bundle: true, from: [a.x + a.w / 2 - 18, edgeY], to: [a.x + a.w / 2 + 18, edgeY], arcY: edgeY + (peakY - edgeY) / 0.75 });
      } else {
        const selfCtx = endCtxByGroup.get(a.group.name)!;
        for (const [da, db] of devicePairs(l, selfCtx, selfCtx, true)) {
          const x1 = da.x + da.w / 2;
          const x2 = db.x + db.w / 2;
          const y1 = da.y + da.h;
          const y2 = db.y + db.h;
          const baseY = Math.max(y1, y2);
          const peakY = a.y + a.h + 14 + Math.min(26, Math.abs(x2 - x1) * 0.14);
          lines.push({ link: li, from: [x1, y1], to: [x2, y2], arcY: baseY + (peakY - baseY) / 0.75 });
        }
      }
      const lowerRow = !hasOffset(a.group.name)
        ? boxes.filter((x) => x.tier === a.tier - 1 && !hasOffset(x.group.name))
        : [];
      if (lowerRow.length > 0) {
        rules.push({ link: li, x: width - M.pad, y: (a.y + a.h + lowerRow[0].y) / 2 });
      } else {
        const list = bottomSelfRules.get(a.group.name) ?? [];
        const r: RuleAnchor = { link: li, x: width - M.pad, y: a.y + a.h + 28 + list.length * M.ruleH };
        list.push(r);
        bottomSelfRules.set(a.group.name, list);
      }
      return;
    }
    const aBelow = b.y + b.h / 2 < a.y + a.h / 2;
    if (a.collapsed || b.collapsed) {
      // One line for the spec, between box edges (a collapsed group has no devices to end on).
      lines.push({ link: li, bundle: true, from: [a.x + a.w / 2, aBelow ? a.y : a.y + a.h], to: [b.x + b.w / 2, aBelow ? b.y + b.h : b.y] });
    } else {
      for (const [da, db] of devicePairs(l, endCtxByGroup.get(a.group.name)!, endCtxByGroup.get(b.group.name)!)) {
        lines.push({ link: li, from: [da.x + da.w / 2, aBelow ? da.y : da.y + da.h], to: [db.x + db.w / 2, aBelow ? db.y + db.h : db.y] });
      }
    }
    const [lo, hi] = aBelow ? [a, b] : [b, a];
    rules.push({ link: li, x: width - M.pad, y: (hi.y + hi.h + lo.y) / 2 });
  });
  // Rules sharing a tier gap stack, centred on it.
  const byGap = new Map<number, RuleAnchor[]>();
  for (const r of rules) byGap.set(r.y, [...(byGap.get(r.y) ?? []), r]);
  for (const [y0, rs] of byGap) rs.forEach((r, i) => { r.y = y0 + (i - (rs.length - 1) / 2) * M.ruleH; });
  for (const list of bottomSelfRules.values()) rules.push(...list);
  rules.sort((a, b) => a.link - b.link);
  // The drawing grows to hold moved boxes, intra-group arcs, and bottom rule labels.
  const right = Math.max(width, ...boxes.map((b) => b.x + b.w + M.pad + M.ruleRoom));
  const arcBottom = Math.max(
    0,
    ...lines.map((p) => (p.arcY !== undefined ? 0.25 * Math.max(p.from[1], p.to[1]) + 0.75 * p.arcY + M.pad : 0)),
  );
  const ruleBottom = Math.max(0, ...rules.map((r) => r.y + 18 + M.pad));
  const bottomEdge = Math.max(y - M.gapY + M.pad, ...boxes.map((b) => b.y + b.h + M.pad), arcBottom, ruleBottom);
  for (const r of rules) r.x = right - M.pad;
  return { width: right, height: Math.max(M.pad * 2, bottomEdge), boxes, lines, rules };
}

interface EndDevicesContext {
  readonly group: VGroup;
  readonly nesting: readonly string[];
  readonly model: GroupPartitionModel | undefined;
  readonly devs: readonly DevBox[];
}

function resolveDevToken(ctx: EndDevicesContext, d: DevBox, rawVar: string): string | undefined {
  if (!rawVar.endsWith('.index')) {
    return Object.hasOwn(d.values, rawVar) ? d.values[rawVar] : undefined;
  }
  const partKey = rawVar.slice(0, -6);
  if (d.indices !== undefined && Object.hasOwn(d.indices, partKey)) {
    return String(d.indices[partKey]);
  }
  const { nesting, model } = ctx;
  if (!model && nesting.length > 0 && nesting[nesting.length - 1] === partKey && d.index !== undefined) {
    return String(d.index);
  }
  return undefined;
}

function matchesFilterExpr(val: string, expr: string): boolean {
  return expr.split(',').some((rawPart) => {
    const part = rawPart.trim();
    if (!part) return false;
    const r = /^(\d+)-(\d+)$/.exec(part);
    if (r) {
      return /^\d+$/.test(val) && Number(val) >= Number(r[1]) && Number(val) <= Number(r[2]);
    }
    return part === val;
  });
}

/** Whether a device passes an end's filters: `<key>.index` by its 1-based position in `<key>`, else by its `<key>` value. */
function passes(ctx: EndDevicesContext, d: DevBox, filters: Record<string, string>): boolean {
  for (const [k, f] of Object.entries(filters)) {
    const val = resolveDevToken(ctx, d, k);
    if (val === undefined) {
      if (!ctx.model) continue;
      return false;
    }
    if (!matchesFilterExpr(val, f)) return false;
  }
  return true;
}

interface ResolvedDevTokens {
  readonly dev: DevBox;
  readonly tokens: readonly (string | undefined)[];
  readonly hasAny: boolean;
  readonly allKnown: boolean;
  readonly rendered?: string;
}

function buildDevTokenEntries(
  ctx: EndDevicesContext,
  devs: readonly DevBox[],
  tpl: ParsedKeyTemplate | undefined,
): ResolvedDevTokens[] {
  return devs.map((dev) => {
    if (!tpl) return { dev, tokens: [], hasAny: false, allKnown: false };
    const tokens = tpl.vars.map((v) => resolveDevToken(ctx, dev, v.raw));
    const hasAny = tokens.some((t) => t !== undefined);
    const allKnown = tokens.every((t): t is string => t !== undefined);
    return {
      dev,
      tokens,
      hasAny,
      allKnown,
      ...(allKnown ? { rendered: renderKeyTemplate(tpl, tokens as readonly string[]) } : {}),
    };
  });
}

function matchesTemplateBinding(
  tpl: ParsedKeyTemplate | undefined,
  tokens: readonly (string | undefined)[],
  hasAny: boolean,
  binding: Readonly<Record<string, string>>,
): boolean {
  if (!tpl || !hasAny) return true;
  for (let i = 0; i < tpl.vars.length; i++) {
    const tok = tokens[i];
    if (tok !== undefined && tok !== binding[tpl.vars[i].raw]) return false;
  }
  return true;
}

/**
 * Drawn device pairs of a link spec: a from device pairs with the drawn to devices whose evaluated key value it maps
 * to (`map`, else equal key; unkeyed ends form a single instance): all of them for mesh, the next in turn for
 * round-robin.
 */
function devicePairs(
  l: VLink,
  aCtx: EndDevicesContext,
  bCtx: EndDevicesContext,
  sameGroup = false,
): [DevBox, DevBox][] {
  if (l.perPair <= 0) return [];
  const fromTpl = parseKeyTemplate(l.from.key);
  const toTpl = parseKeyTemplate(l.to.key);
  const froms = aCtx.devs.filter((d) => passes(aCtx, d, l.from.filters));
  const tos = bCtx.devs.filter((d) => passes(bCtx, d, l.to.filters));
  if (!froms.length || !tos.length) return [];

  const fromEntries = buildDevTokenEntries(aCtx, froms, fromTpl);
  const toEntries = buildDevTokenEntries(bCtx, tos, toTpl);
  const sameInst = sameGroup && isSelfInstanceLink(l);
  const idxOf = sameGroup ? new Map(bCtx.devs.map((d, i) => [d, i])) : undefined;
  const out: [DevBox, DevBox][] = [];

  if (!fromTpl && toTpl && l.pattern === 'round-robin' && !l.map.length) {
    const byTarget = new Map<string, DevBox[]>();
    for (const yEntry of toEntries) {
      const bv = yEntry.allKnown
        ? yEntry.rendered!
        : yEntry.hasAny
          ? yEntry.tokens.map((t) => t ?? '*').join('\u0000')
          : '';
      const bucket = byTarget.get(bv);
      if (bucket) bucket.push(yEntry.dev);
      else byTarget.set(bv, [yEntry.dev]);
    }
    for (const ys of byTarget.values()) {
      froms.forEach((x, i) => {
        let y = ys[i % ys.length];
        if (sameGroup && y === x && ys.length > 1) y = ys[(i + 1) % ys.length];
        if (!sameGroup || y !== x) out.push([x, y]);
      });
    }
    return out;
  }

  const rrAt = new Map<string, number>();

  if (l.map.length > 0) {
    if (!fromTpl || !toTpl) return out;
    interface TargetEntry {
      readonly targetKey: string;
      readonly toBinding: Record<string, string>;
      readonly fromBindings: Record<string, string>[];
      readonly ys: DevBox[];
    }
    const targetByKey = new Map<string, TargetEntry>();
    for (const m of l.map) {
      const targetKey = m.to;
      let te = targetByKey.get(targetKey);
      if (!te) {
        const toBinding = matchKeyTemplate(toTpl, m.to, bCtx.group, bCtx.model);
        if (!toBinding) continue;
        const ys = toEntries
          .filter((ye) =>
            ye.allKnown ? ye.rendered === m.to : matchesTemplateBinding(toTpl, ye.tokens, ye.hasAny, toBinding),
          )
          .map((ye) => ye.dev);
        te = { targetKey, toBinding, fromBindings: [], ys };
        targetByKey.set(targetKey, te);
      }
      for (const fk of m.from) {
        const fb = matchKeyTemplate(fromTpl, fk, aCtx.group, aCtx.model);
        if (fb) te.fromBindings.push(fb);
      }
    }
    const targetEntries = [...targetByKey.values()].filter((te) => te.fromBindings.length > 0);
    if (!targetEntries.length) return out;

    for (const xe of fromEntries) {
      const matched =
        !xe.hasAny
          ? targetEntries
          : targetEntries.filter((te) =>
              te.fromBindings.some((fb) => matchesTemplateBinding(fromTpl, xe.tokens, true, fb)),
            );
      if (!matched.length) continue;

      if (l.pattern === 'mesh') {
        const ys =
          matched.length === 1
            ? matched[0].ys
            : (() => {
                const inAny = new Set<DevBox>();
                for (const te of matched) {
                  for (const y of te.ys) inAny.add(y);
                }
                return tos.filter((y) => inAny.has(y));
              })();
        const xi = idxOf?.get(xe.dev) ?? -1;
        for (const y of ys) {
          const yi = idxOf?.get(y) ?? -1;
          if (sameInst && yi <= xi) continue;
          if (sameGroup && y === xe.dev) continue;
          out.push([xe.dev, y]);
        }
      } else {
        for (const te of matched) {
          const { ys, targetKey } = te;
          if (!ys.length) continue;
          const at = rrAt.get(targetKey) ?? 0;
          let y = ys[at % ys.length];
          if (sameGroup && y === xe.dev && ys.length > 1) y = ys[(at + 1) % ys.length];
          if (!sameGroup || y !== xe.dev) out.push([xe.dev, y]);
          rrAt.set(targetKey, at + 1);
        }
      }
    }
    return out;
  }

  const sameSkeleton = Boolean(fromTpl && toTpl && templatesShareSkeleton(fromTpl, toTpl));
  const toPosMap = new Map(tos.map((d, i) => [d, i]));

  const unmappedPairMatches = (xe: ResolvedDevTokens, ye: ResolvedDevTokens): boolean => {
    if (!fromTpl || !toTpl || !xe.hasAny || !ye.hasAny) return true;
    if (xe.allKnown && ye.allKnown) return xe.rendered === ye.rendered;
    if (sameSkeleton) {
      for (let i = 0; i < fromTpl.vars.length; i++) {
        const av = xe.tokens[i];
        const bv = ye.tokens[i];
        if (av !== undefined && bv !== undefined && av !== bv) return false;
      }
      return true;
    }
    if (xe.allKnown) {
      const bFromA = matchKeyTemplate(toTpl, xe.rendered!, bCtx.group, bCtx.model);
      return bFromA ? matchesTemplateBinding(toTpl, ye.tokens, true, bFromA) : false;
    }
    if (ye.allKnown) {
      const aFromB = matchKeyTemplate(fromTpl, ye.rendered!, aCtx.group, aCtx.model);
      return aFromB ? matchesTemplateBinding(fromTpl, xe.tokens, true, aFromB) : false;
    }
    return true;
  };

  for (const xe of fromEntries) {
    const ys: DevBox[] = [];
    for (const ye of toEntries) {
      if (unmappedPairMatches(xe, ye)) ys.push(ye.dev);
    }
    if (!ys.length) continue;
    if (l.pattern === 'mesh') {
      const xi = idxOf?.get(xe.dev) ?? -1;
      for (const y of ys) {
        const yi = idxOf?.get(y) ?? -1;
        if (sameInst && yi <= xi) continue;
        if (sameGroup && y === xe.dev) continue;
        out.push([xe.dev, y]);
      }
    } else if (sameInst) {
      if (ys.length > 1) {
        const pos = ys.indexOf(xe.dev);
        if (pos >= 0) out.push([xe.dev, ys[(pos + 1) % ys.length]]);
      }
    } else {
      const targetKey = toTpl ? ys.map((y) => toPosMap.get(y)).join(',') : '';
      const at = rrAt.get(targetKey) ?? 0;
      let y = ys[at % ys.length];
      if (sameGroup && y === xe.dev && ys.length > 1) y = ys[(at + 1) % ys.length];
      if (!sameGroup || y !== xe.dev) out.push([xe.dev, y]);
      rrAt.set(targetKey, at + 1);
    }
  }
  return out;
}
