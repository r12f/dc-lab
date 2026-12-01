import { analyzeGroupPartitions } from './partitions';
import { keyVars, type VGroup, type VirtualTopo } from './virtual';

/**
 * Which values of each partition key the diagram draws. A diagram is a slice of the topology: every level shows
 * at most MAX_SHOWN values (first, second, last) and every drawn link must have both ends drawn.
 */

/** Most values drawn per level (sets or devices): the first two, an ellipsis, the last. */
export const MAX_SHOWN = 3;

/** One key's drawn values, and the full order they come from (the ellipses mark the gaps in it). */
export interface KeySlice {
  values: string[];
  order: string[];
  /** Optional `1..N` numeric domain length so `drawnValues` computes gaps in `O(1)` without materializing `1..N`. */
  rangeCount?: number;
  /** True when `values` was selected by an explicit `topo[].map`. */
  fromMap?: boolean;
}
/** Group name -> key -> slice. Keys without an entry are drawn as first, second, ..., last of all values. */
export type Slice = Map<string, Map<string, KeySlice>>;

/** First two and last. */
export function pick(xs: readonly string[]): string[] {
  return xs.length > MAX_SHOWN ? [...xs.slice(0, MAX_SHOWN - 1), xs[xs.length - 1]] : [...xs];
}

/** `pick(['1', ..., String(count)])` in `O(1)` without allocating `1..count`. */
export function pickNumericRange(count: number): string[] {
  const n = Math.max(0, Math.trunc(count));
  if (n <= MAX_SHOWN) {
    const out: string[] = [];
    for (let i = 1; i <= n; i++) out.push(String(i));
    return out;
  }
  const out: string[] = [];
  for (let i = 1; i < MAX_SHOWN; i++) out.push(String(i));
  out.push(String(n));
  return out;
}

/** `withGaps(values, ['1', ..., String(count)])` in `O(values.length)` without allocating `1..count`. */
export function withNumericRangeGaps(values: string[], count: number): (string | null)[] {
  const len = Math.max(0, Math.trunc(count));
  const out: (string | null)[] = [];
  let prev = -1;
  for (const x of values) {
    const parsed = Number(x);
    const i = Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= len && String(parsed) === x
      ? parsed - 1
      : prev + 1;
    if (i !== prev + 1) out.push(null);
    out.push(x);
    prev = i;
  }
  if (values.length && prev < len - 1) out.push(null);
  return out;
}

/** `withGaps(pick(['1', ..., String(count)]), ['1', ..., String(count)])` in `O(1)`. */
export function numericRangeWithGaps(count: number): (string | null)[] {
  return withNumericRangeGaps(pickNumericRange(count), count);
}

/** `pick([String(start), ..., String(end)])` in `O(1)` without allocating `start..end`. */
export function pickNumericSpan(start: number, end: number): string[] {
  const s = Math.trunc(start);
  const e = Math.trunc(end);
  if (e < s) return [];
  const len = e - s + 1;
  if (len <= MAX_SHOWN) {
    const out: string[] = [];
    for (let i = s; i <= e; i++) out.push(String(i));
    return out;
  }
  const out: string[] = [];
  for (let i = 0; i < MAX_SHOWN - 1; i++) out.push(String(s + i));
  out.push(String(e));
  return out;
}

/** `withGaps(values, [String(start), ..., String(end)])` in `O(values.length)` without allocating `start..end`. */
export function withNumericSpanGaps(values: readonly string[], start: number, end: number): (string | null)[] {
  const s = Math.trunc(start);
  const e = Math.trunc(end);
  if (e < s) return [];
  const len = e - s + 1;
  const out: (string | null)[] = [];
  let prev = -1;
  for (const x of values) {
    const parsed = Number(x);
    const i = Number.isSafeInteger(parsed) && parsed >= s && parsed <= e && String(parsed) === x
      ? parsed - s
      : prev + 1;
    if (i !== prev + 1) out.push(null);
    out.push(x);
    prev = i;
  }
  if (values.length && prev < len - 1) out.push(null);
  return out;
}

/** `withGaps(pick([String(start), ..., String(end)]), [String(start), ..., String(end)])` in `O(1)`. */
export function numericSpanWithGaps(start: number, end: number): (string | null)[] {
  return withNumericSpanGaps(pickNumericSpan(start, end), start, end);
}

function makeNumericKeySlice(count: number): KeySlice {
  const len = Math.max(0, Math.trunc(count));
  const values = pickNumericRange(len);
  let cachedOrder: string[] | undefined;
  return {
    values,
    rangeCount: len,
    get order(): string[] {
      cachedOrder ??= Array.from({ length: len }, (_, i) => String(i + 1));
      return cachedOrder;
    },
  };
}

/** Values in `order` with null wherever values of it are skipped (before, between, after). */
export function withGaps(values: readonly string[], order: readonly string[]): (string | null)[] {
  const at = new Map(order.map((x, i) => [x, i]));
  const out: (string | null)[] = [];
  let prev = -1;
  for (const x of values) {
    const i = at.get(x) ?? prev + 1;
    if (i !== prev + 1) out.push(null);
    out.push(x);
    prev = i;
  }
  if (values.length && prev < order.length - 1) out.push(null);
  return out;
}

/** All values of a partition key: named sets, else 1..count. */
export function allValues(g: VGroup, key: string): string[] {
  const p = g.partitions.find((x) => x.key === key);
  if (!p) return [];
  return p.sizes ? Object.keys(p.sizes) : Array.from({ length: p.count }, (_, i) => String(i + 1));
}

/** Drawn values of a key: the slice's, else first, second, last of all values; with nulls for the gaps. */
export function drawnValues(slice: Slice, g: VGroup, key: string): (string | null)[] {
  const s = slice.get(g.name)?.get(key);
  if (s) {
    return s.rangeCount !== undefined ? withNumericRangeGaps(s.values, s.rangeCount) : withGaps(s.values, s.order);
  }
  const p = g.partitions.find((x) => x.key === key);
  if (!p) return [];
  if (!p.sizes) return numericRangeWithGaps(p.count);
  const all = Object.keys(p.sizes);
  return withGaps(pick(all), all);
}

function flatOuterKeyForInner(g: VGroup, keys: readonly string[] | undefined, innerKey: string): string | undefined {
  if (!keys || keys.length < 2 || keys[1] !== innerKey) return undefined;
  const outerKey = keys[0];
  return analyzeGroupPartitions(g)?.flatNestsInside(outerKey, innerKey) ? outerKey : undefined;
}

function collectFlatInnerDrawnValues(slice: Slice, g: VGroup, outerKey: string, innerKey: string): string[] {
  const model = analyzeGroupPartitions(g);
  if (!model) return [];
  const outerDrawn = drawnValues(slice, g, outerKey).filter((x): x is string => x !== null);
  const out: string[] = [];
  for (const ov of outerDrawn) {
    const span = model.nestedInnerValues(outerKey, ov, innerKey);
    if (!span) continue;
    if (span.rangeStart !== undefined && span.rangeEnd !== undefined) {
      out.push(...pickNumericSpan(span.rangeStart, span.rangeEnd));
    } else if (span.values) {
      out.push(...pick(span.values));
    }
  }
  return out;
}

function slicePeerFromCandidates(peerGroup: VGroup, peerKey: string, candidates: readonly string[]): KeySlice | undefined {
  const pb = peerGroup.partitions.find((x) => x.key === peerKey);
  if (!pb) return undefined;
  if (!pb.sizes) {
    const len = Math.max(0, Math.trunc(pb.count));
    const valid = candidates.filter((v) => {
      if (!/^\d+$/.test(v)) return false;
      const n = Number(v);
      return Number.isSafeInteger(n) && n >= 1 && n <= len && String(n) === v;
    });
    const values = pick(valid);
    let cachedOrder: string[] | undefined;
    return {
      values,
      rangeCount: len,
      get order(): string[] {
        cachedOrder ??= Array.from({ length: len }, (_, i) => String(i + 1));
        return cachedOrder;
      },
    };
  }
  const order = Object.keys(pb.sizes);
  const inPeer = new Set(order);
  const valid = candidates.filter((v) => inPeer.has(v));
  return { values: pick(valid), order };
}

function pairedKeyVars(keyA?: string, keyB?: string): [string, string][] {
  if (!keyA || !keyB) return [];
  const varsA = keyVars(keyA);
  const varsB = keyVars(keyB);
  if (!varsA.length || varsA.length !== varsB.length) return [];
  const litsA = keyA.split(/\$\{[\w.-]+\}/);
  const litsB = keyB.split(/\$\{[\w.-]+\}/);
  if (litsA.length !== litsB.length || !litsA.every((lit, i) => lit === litsB[i])) return [];
  return varsA.map((va, i) => [va, varsB[i]]);
}

function slicePartitionAgainstIndex(
  peerGroup: VGroup,
  peerKey: string,
  indexGroup: VGroup,
  indexVar: string,
): KeySlice | undefined {
  const baseKey = indexVar.slice(0, -6);
  const ap = analyzeGroupPartitions(indexGroup)?.byKey.get(baseKey);
  if (!ap || ap.bucketMax <= 0) return undefined;
  const maxIdx = ap.bucketMax;
  const pb = peerGroup.partitions.find((x) => x.key === peerKey);
  if (!pb) return undefined;
  if (!pb.sizes) {
    if (pb.count <= maxIdx) return undefined;
    return slicePeerFromCandidates(peerGroup, peerKey, pickNumericRange(maxIdx));
  }
  const order = Object.keys(pb.sizes);
  const valid = order.filter((v) => {
    if (!/^\d+$/.test(v)) return false;
    const n = Number(v);
    return Number.isSafeInteger(n) && n >= 1 && n <= maxIdx && String(n) === v;
  });
  if (valid.length === order.length) return undefined;
  return { values: pick(valid), order };
}

/**
 * Slice of a topology for the drawn nesting of each group.
 * - A mapped link: the first, second and last of its to values; for each, the first, second and last from values
 *   mapping onto it, in map order (so the ellipses fall between and inside the map groups).
 * - A keyed link without a map: the same values on both ends (copied from a side already sliced, else the first,
 *   second and last values both ends have).
 */
export function sliceTopo(v: VirtualTopo, nesting: Map<string, string[]>): Slice {
  const slice: Slice = new Map(v.groups.map((g) => [g.name, new Map()]));
  const group = new Map(v.groups.map((g) => [g.name, g]));
  const drawn = (g: string, k: string) => !!nesting.get(g)?.includes(k);
  const singleKeyVar = (tmpl?: string): string | undefined => {
    const m = /^\$\{([\w.-]+)\}$/.exec(tmpl?.trim() ?? '');
    return m ? m[1] : undefined;
  };
  for (const l of v.links) {
    if (!l.map.length || l.from.group === l.to.group) continue;
    if (!l.from.key || !keyVars(l.from.key).length) continue;
    const kb = singleKeyVar(l.to.key);
    if (!kb || !drawn(l.to.group, kb)) continue;
    const to = slice.get(l.to.group)!; const from = slice.get(l.from.group)!;
    const targets = [...new Set(l.map.map((m) => m.to))];
    if (!to.has(kb)) to.set(kb, { values: pick(targets), order: targets, fromMap: true });
    const ka = singleKeyVar(l.from.key);
    if (ka && !from.has(ka) && drawn(l.from.group, ka)) {
      const tv = to.get(kb)!.values;
      from.set(ka, { values: tv.flatMap((t) => pick(l.map.filter((m) => m.to === t).flatMap((m) => m.from))), order: l.map.flatMap((m) => m.from), fromMap: true });
    }
  }
  // Same values on both ends of keyed links; repeat until nothing changes (chains of links).
  for (let changed = true; changed;) {
    changed = false;
    for (const l of v.links) {
      if (l.map.length || l.from.group === l.to.group) continue;
      const ga = group.get(l.from.group);
      const gb = group.get(l.to.group);
      if (!ga || !gb) continue;
      const a = slice.get(l.from.group)!; const b = slice.get(l.to.group)!;
      for (const [ka, kb] of pairedKeyVars(l.from.key, l.to.key)) {
        if (ka.endsWith('.index') && !kb.endsWith('.index')) {
          if (!b.has(kb) && drawn(gb.name, kb) && !flatOuterKeyForInner(gb, nesting.get(gb.name), kb)) {
            const s = slicePartitionAgainstIndex(gb, kb, ga, ka);
            if (s) { b.set(kb, s); changed = true; }
          }
          continue;
        }
        if (kb.endsWith('.index') && !ka.endsWith('.index')) {
          if (!a.has(ka) && drawn(ga.name, ka) && !flatOuterKeyForInner(ga, nesting.get(ga.name), ka)) {
            const s = slicePartitionAgainstIndex(ga, ka, gb, kb);
            if (s) { a.set(ka, s); changed = true; }
          }
          continue;
        }
        if (ka.endsWith('.index') || kb.endsWith('.index')) continue;
        if (!drawn(ga.name, ka) || !drawn(gb.name, kb)) continue;
        const flatOuterA = flatOuterKeyForInner(ga, nesting.get(ga.name), ka);
        const flatOuterB = flatOuterKeyForInner(gb, nesting.get(gb.name), kb);
        if (flatOuterA || flatOuterB) continue;

        if (a.has(ka) && b.has(kb)) continue;
        if (a.has(ka)) b.set(kb, a.get(ka)!);
        else if (b.has(kb)) a.set(ka, b.get(kb)!);
        else {
          const pa = ga.partitions.find((x) => x.key === ka);
          const pb = gb.partitions.find((x) => x.key === kb);
          if (pa && !pa.sizes && pb && !pb.sizes) {
            const shared = makeNumericKeySlice(Math.min(pa.count, pb.count));
            a.set(ka, shared);
            b.set(kb, shared);
          } else {
            const inB = new Set(allValues(gb, kb));
            const common = allValues(ga, ka).filter((x) => inB.has(x));
            a.set(ka, { values: pick(common), order: common });
            b.set(kb, a.get(ka)!);
          }
        }
        changed = true;
      }
    }
    if (!changed) {
      // Align peer groups against flat-nested inner partitions (e.g. `server` `su > rack` linked to `tor` `rack`).
      for (const l of v.links) {
        if (l.map.length || l.from.group === l.to.group) continue;
        const ga = group.get(l.from.group);
        const gb = group.get(l.to.group);
        if (!ga || !gb) continue;
        const a = slice.get(l.from.group)!; const b = slice.get(l.to.group)!;
        for (const [ka, kb] of pairedKeyVars(l.from.key, l.to.key)) {
          if (ka.endsWith('.index') || kb.endsWith('.index')) continue;
          if (!drawn(ga.name, ka) || !drawn(gb.name, kb)) continue;
          const flatOuterA = flatOuterKeyForInner(ga, nesting.get(ga.name), ka);
          const flatOuterB = flatOuterKeyForInner(gb, nesting.get(gb.name), kb);
          if (flatOuterA && !flatOuterB && !b.has(kb)) {
            const s = slicePeerFromCandidates(gb, kb, collectFlatInnerDrawnValues(slice, ga, flatOuterA, ka));
            if (s) { b.set(kb, s); changed = true; }
          } else if (flatOuterB && !flatOuterA && !a.has(ka)) {
            const s = slicePeerFromCandidates(ga, ka, collectFlatInnerDrawnValues(slice, gb, flatOuterB, kb));
            if (s) { a.set(ka, s); changed = true; }
          }
        }
      }
    }
  }
  return slice;
}
