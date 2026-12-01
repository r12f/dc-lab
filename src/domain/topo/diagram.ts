import { analyzeGroupPartitions, type GroupPartitionModel } from './partitions';
import { isSelfInstanceLink, keyVars, type VGroup, type VirtualTopo, type VLink } from './virtual';
import { drawnValues, numericRangeWithGaps, numericSpanWithGaps, pick, sliceTopo, withGaps, withNumericSpanGaps, type Slice } from './slice';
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

/** A drawn device: label, and the key values that place it (`index`: its number inside its innermost set). */
export interface DevBox { label: string; title: string; x: number; y: number; w: number; h: number; values: Record<string, string>; index?: number }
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
  /** Partition keys the box is split by, outer first (empty = none). */
  nesting: string[];
  caption: string;
  /** Device type of the members, as the Devices module names it (shown under the title). */
  device?: string;
  /** Header height: the title, the device type when set, the split. */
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

const linkKey = (key?: string) => keyVars(key ?? '')[0];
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
  const cur = o.partition[group];
  if (!cur) return o;
  const next = cur.split('>').map((k) => (k === from ? to : k)).join('>');
  return next === cur ? o : { ...o, partition: { ...o.partition, [group]: next } };
}

/**
 * The nesting shown for a group: the option when valid; else at most two keys, in this order: the key a mapped
 * link uses on the group (the planes that pair up), the key it is reached by from below, the key it reaches up with.
 * A flat finer partition is nested inside a coarser one when it nests exactly (`su>rack`); otherwise only the chosen split is drawn.
 */
export function shownNesting(g: VGroup, o: DiagramOptions, v: VirtualTopo): string {
  const choices = nestingChoices(g);
  const p = o.partition[g.name];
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
  for (const l of links) if (l.map.length) { if (l.from.group === g.name) add(l.from.key); if (l.to.group === g.name) add(l.to.key); }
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
        if (span.rangeStart !== undefined && span.rangeEnd !== undefined) {
          const rs = span.rangeStart;
          const re = span.rangeEnd;
          const inSpan = s.values.filter(
            (v) => /^\d+$/.test(v) && Number(v) >= rs && Number(v) <= re && String(Number(v)) === v,
          );
          if (inSpan.length) return withNumericSpanGaps(pick(inSpan), rs, re);
        } else if (span.values) {
          const set = new Set(span.values);
          const inSpan = s.values.filter((v) => set.has(v));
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
  return drawnValues(slice, g, key);
}

/**
 * One level of a group box: a set per drawn value of `keys[0]`, each holding the next level. A level whose sets hold
 * one device draws them as devices labelled by the value; past the last key, the set's devices by their number.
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
  const dev = (label: string, title: string, vals: Record<string, string>, index?: number): DevBox =>
    ({ label, title, x: 0, y: 0, w: M.dev.w, h: M.dev.h, values: vals, index });
  const [key, ...rest] = keys;
  if (!key) {
    const n = Math.max(0, Math.round(size));
    const items = numericRangeWithGaps(n).map((i) => (i === null ? null : dev(i, `device ${i} of ${n}`, values, Number(i))));
    box.devices = items.filter((x): x is DevBox => !!x);
    placeRow(box, items);
    return box;
  }
  const drawn = drawnForLevel(slice, g, model, outer, values, key);
  const subSize = (val: string): number => (model ? model.countMatchingSubset({ ...values, [key]: val }) : 0);
  const ap = model?.byKey.get(key);
  const nonNull = drawn.filter((x): x is string => x !== null);
  const allSingleDevice = ap
    ? nonNull.every((val) => Math.round(subSize(val)) === 1) &&
      (ap.kind === 'equal' ||
        ap.bucketMax === 1 ||
        ap.domainValues.every((val) => Math.round(subSize(val)) === 1))
    : true;
  if (!rest.length && allSingleDevice) {
    const items = drawn.map((val) => (val === null ? null : dev(val, `${key} ${val}`, { ...values, [key]: val })));
    box.devices = items.filter((x): x is DevBox => !!x);
    placeRow(box, items);
    return box;
  }
  const items = drawn.map((val) => {
    if (val === null) return null;
    const n = subSize(val);
    const inner = buildLevel(g, rest, key, n, { ...values, [key]: val }, slice, model);
    inner.x = M.set.pad; inner.y = M.set.head;
    return { label: `${key} ${val} · ${fmt(n)} dev`, x: 0, y: 0, w: Math.max(inner.w + 2 * M.set.pad, M.set.minW), h: M.set.head + inner.h + M.set.pad, sets: [inner], devices: [], ellipses: [] } as SetBox;
  });
  box.sets = items.filter((x): x is SetBox => !!x);
  placeRow(box, items);
  return box;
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
  const boxes: GroupBox[] = v.groups.map((group) => {
    const keys = nesting.get(group.name)!;
    const folded = collapsed.has(group.name);
    const model = analyzeGroupPartitions(group);
    const body = folded ? { label: '', x: 0, y: 0, w: 0, h: 0, sets: [], devices: [], ellipses: [] } : buildLevel(group, keys, undefined, group.count, {}, slice, model);
    const caption = keys.length
      ? keys.map((k) => { const p = group.partitions.find((x) => x.key === k)!; return p.sizes ? k : `${k} ${p.count} x ${p.size}`; }).join(' › ')
      : 'devices';
    const grids = o.ports && !folded ? portGrids(group, v, (pool) => up.has(`${group.name}\u0000${pool}`)) : [];
    const top = grids.find((q) => q.side === 'top'); const bottom = grids.find((q) => q.side === 'bottom');
    const device = devices[group.name];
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
    for (const b of t) { b.x = x; b.y = y; x += b.w + M.gapX; }
    y += Math.max(0, ...t.map((b) => b.h)) + M.gapY;
  }
  // Moved boxes: their offset, kept inside the drawing's top-left corner (the drawing grows right / down).
  for (const b of boxes) {
    const off = view.offsets?.[b.group.name];
    if (off) { b.x = Math.max(4, b.x + off.dx); b.y = Math.max(4, b.y + off.dy); }
  }
  const at = new Map(boxes.map((b) => [b.group.name, b]));
  const devs = new Map(boxes.map((b) => [b.group.name, groupDevices(b)]));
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
        for (const [da, db] of devicePairs(l, devs.get(a.group.name)!, devs.get(a.group.name)!, true)) {
          const x1 = da.x + da.w / 2;
          const x2 = db.x + db.w / 2;
          const y1 = da.y + da.h;
          const y2 = db.y + db.h;
          const baseY = Math.max(y1, y2);
          const peakY = a.y + a.h + 14 + Math.min(26, Math.abs(x2 - x1) * 0.14);
          lines.push({ link: li, from: [x1, y1], to: [x2, y2], arcY: baseY + (peakY - baseY) / 0.75 });
        }
      }
      const lowerRow = !view.offsets?.[a.group.name]
        ? boxes.filter((x) => x.tier === a.tier - 1 && !view.offsets?.[x.group.name])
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
      for (const [da, db] of devicePairs(l, devs.get(a.group.name)!, devs.get(b.group.name)!)) {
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

/** Whether a device passes an end's filters: `key.index` by its number in its set, else by its key value. */
function passes(d: DevBox, filters: Record<string, string>): boolean {
  for (const [k, f] of Object.entries(filters)) {
    const val = k.endsWith('.index') ? (d.index === undefined ? undefined : String(d.index)) : d.values[k];
    if (val === undefined) continue;
    const ok = f.split(',').some((part) => {
      const r = /^(\d+)-(\d+)$/.exec(part.trim());
      return r ? Number(val) >= Number(r[1]) && Number(val) <= Number(r[2]) : part.trim() === val;
    });
    if (!ok) return false;
  }
  return true;
}

/**
 * Drawn device pairs of a link spec: a from device pairs with the drawn to devices whose key value it maps to
 * (`map`, else the same value; ends without a drawn key pair with all): all of them for mesh, the next in turn for
 * round-robin.
 */
function devicePairs(l: VLink, from: DevBox[], to: DevBox[], sameGroup = false): [DevBox, DevBox][] {
  const ka = linkKey(l.from.key); const kb = linkKey(l.to.key);
  const peer = (val: string) => (l.map.length ? l.map.find((m) => m.from.includes(val))?.to : val);
  const froms = from.filter((d) => passes(d, l.from.filters));
  const tos = to.filter((d) => passes(d, l.to.filters));
  const sameInst = sameGroup && isSelfInstanceLink(l);
  const idxOf = sameGroup ? new Map(to.map((d, i) => [d, i])) : undefined;
  const out: [DevBox, DevBox][] = [];
  if (!ka && kb && l.pattern === 'round-robin' && !l.map.length) {
    const byTarget = new Map<string, DevBox[]>();
    for (const y of tos) {
      const bv = y.values[kb] ?? '';
      const bucket = byTarget.get(bv);
      if (bucket) bucket.push(y);
      else byTarget.set(bv, [y]);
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
  for (const x of froms) {
    const av = ka ? x.values[ka] : undefined;
    const pv = av === undefined ? undefined : peer(av);
    if (av !== undefined && pv === undefined) continue;
    const ys = tos.filter((y) => { const bv = kb ? y.values[kb] : undefined; return pv === undefined || bv === undefined || bv === pv; });
    if (!ys.length) continue;
    if (l.pattern === 'mesh') {
      const xi = idxOf?.get(x) ?? -1;
      for (const y of ys) {
        const yi = idxOf?.get(y) ?? -1;
        if (sameInst && yi <= xi) continue;
        if (sameGroup && y === x) continue;
        out.push([x, y]);
      }
    } else if (sameInst) {
      if (ys.length > 1) {
        const pos = ys.indexOf(x);
        if (pos >= 0) out.push([x, ys[(pos + 1) % ys.length]]);
      }
    } else {
      const targetKey = kb ? (pv ?? '') : '';
      const at = rrAt.get(targetKey) ?? 0;
      let y = ys[at % ys.length];
      if (sameGroup && y === x && ys.length > 1) y = ys[(at + 1) % ys.length];
      if (!sameGroup || y !== x) out.push([x, y]);
      rrAt.set(targetKey, at + 1);
    }
  }
  return out;
}
