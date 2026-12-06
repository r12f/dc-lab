import { analyzeGroupPartitions, type GroupPartitionModel } from './partitions';
import type { VGroup, VirtualTopo } from './virtual';

/**
 * Which values of each partition key the diagram draws. A diagram is a slice of the topology: every level shows
 * at most MAX_SHOWN values (first, second, last) and every drawn link must have both ends drawn.
 */

/** Most values drawn per level (sets or devices): the first two, an ellipsis, the last. */
export const MAX_SHOWN = 3;

/** Conditional inner slice for a single outer partition value on multi-variable mapped links. */
export interface KeySubSlice {
  values: string[];
  order: string[];
  /** Optional `1..N` numeric domain length so gap markers compute in `O(1)` without materializing `1..N`. */
  rangeCount?: number;
}

/** One key's drawn values, and the full order they come from (the ellipses mark the gaps in it). */
export interface KeySlice extends KeySubSlice {
  /** True when `values` was selected by an explicit `topo[].map`. */
  fromMap?: boolean;
  /** Outer partition key when `byOuter` holds conditional inner slices per outer value. */
  outerKey?: string;
  /** Conditional inner slices keyed by `outerKey`'s value. */
  byOuter?: ReadonlyMap<string, KeySubSlice>;
}

/** Group name -> key -> slice. Keys without an entry are drawn as first, second, ..., last of all values. */
export type Slice = Map<string, Map<string, KeySlice>>;

/** One `${...}` variable token inside a link end `key` template. */
export interface KeyVarRef {
  /** Raw token name inside `${...}` (e.g. `'su'` or `'plane.index'`). */
  readonly raw: string;
  /** Underlying partition key name (e.g. `'su'` or `'plane'`). */
  readonly partKey: string;
  /** True when `raw` ends with `'.index'`. */
  readonly isIndex: boolean;
}

/** Parsed structure of a link end `key` template (`literals[0] + vars[0] + literals[1] + ... + literals[m]`). */
export interface ParsedKeyTemplate {
  readonly raw: string;
  readonly literals: readonly string[];
  readonly vars: readonly KeyVarRef[];
  /** Distinct non-`.index` partition keys in template appearance order. */
  readonly partKeys: readonly string[];
  /** Minimum character count required after `literals[i + 1]` before `literals[m]` (`length === vars.length`). */
  readonly minRemAfterSep: readonly number[];
}

/** Parse a link end `key` template into its literal segments and `${...}` variable references. */
export function parseKeyTemplate(keyTemplate: string | undefined): ParsedKeyTemplate | undefined {
  if (!keyTemplate) return undefined;
  const vars: KeyVarRef[] = [];
  const literals: string[] = [];
  const partKeys: string[] = [];
  let lastIdx = 0;
  for (const m of keyTemplate.matchAll(/\$\{([\w.-]+)\}/g)) {
    const idx = m.index ?? 0;
    literals.push(keyTemplate.slice(lastIdx, idx));
    const raw = m[1];
    const isIndex = raw.endsWith('.index');
    const partKey = isIndex ? raw.slice(0, -6) : raw;
    vars.push({ raw, partKey, isIndex });
    if (!isIndex && !partKeys.includes(partKey)) {
      partKeys.push(partKey);
    }
    lastIdx = idx + m[0].length;
  }
  if (vars.length === 0) return undefined;
  literals.push(keyTemplate.slice(lastIdx));

  const mLen = vars.length;
  const minRemAfterSep = new Array<number>(mLen).fill(0);
  if (mLen >= 2) {
    minRemAfterSep[mLen - 2] = 1;
    for (let i = mLen - 3; i >= 0; i--) {
      minRemAfterSep[i] = 1 + literals[i + 2].length + minRemAfterSep[i + 1];
    }
  }
  return { raw: keyTemplate, literals, vars, partKeys, minRemAfterSep };
}

/** True iff `a` and `b` have the same variable arity and identical surrounding/inter-token literal segments. */
export function templatesShareSkeleton(a: ParsedKeyTemplate, b: ParsedKeyTemplate): boolean {
  if (a.vars.length !== b.vars.length) return false;
  for (let i = 0; i < a.literals.length; i++) {
    if (a.literals[i] !== b.literals[i]) return false;
  }
  return true;
}

/** Render a `ParsedKeyTemplate` when every variable token has a known string value. */
export function renderKeyTemplate(tpl: ParsedKeyTemplate, valuesByRaw: readonly string[]): string {
  let out = tpl.literals[0];
  for (let i = 0; i < tpl.vars.length; i++) {
    out += valuesByRaw[i] + tpl.literals[i + 1];
  }
  return out;
}

function isValidVarToken(
  g: VGroup | undefined,
  model: GroupPartitionModel | undefined,
  v: KeyVarRef,
  tok: string,
): boolean {
  if (!tok.length) return false;
  if (!g) return true;
  const p = g.partitions.find((x) => x.key === v.partKey);
  if (!p || p.invalid) return true;
  if (v.isIndex) {
    if (!/^\d+$/.test(tok)) return false;
    const n = Number(tok);
    if (!Number.isSafeInteger(n) || n < 1 || String(n) !== tok) return false;
    const ap = model?.byKey.get(p.key);
    const maxIdx = ap
      ? ap.bucketMax
      : p.sizes
        ? Math.max(1, ...Object.values(p.sizes))
        : Math.max(1, Math.round(p.size || g.count));
    return n <= maxIdx;
  }
  if (p.sizes) return Object.hasOwn(p.sizes, tok);
  if (!/^\d+$/.test(tok)) return false;
  const n = Number(tok);
  return Number.isSafeInteger(n) && n >= 1 && n <= p.count && String(n) === tok;
}

/**
 * Match a concrete rendered instance key (e.g. `"1.4"` in `topo[].map`) against `tpl`, validating each variable
 * capture against `g`'s partition domain when available. Returns `rawVar -> capturedValue`, or `undefined` on mismatch.
 */
export function matchKeyTemplate(
  tpl: ParsedKeyTemplate,
  value: string,
  g?: VGroup,
  model?: GroupPartitionModel,
): Record<string, string> | undefined {
  const mLen = tpl.vars.length;
  const prefix = tpl.literals[0];
  const suffix = tpl.literals[mLen];
  if (value.length < prefix.length + suffix.length + mLen) return undefined;
  if (!value.startsWith(prefix) || !value.endsWith(suffix)) return undefined;

  const endLimit = value.length - suffix.length;
  const out: Record<string, string> = {};

  const step = (varIdx: number, pos: number): boolean => {
    const v = tpl.vars[varIdx];
    if (varIdx === mLen - 1) {
      const tok = value.slice(pos, endLimit);
      if (!isValidVarToken(g, model, v, tok)) return false;
      if (Object.hasOwn(out, v.raw) && out[v.raw] !== tok) return false;
      out[v.raw] = tok;
      return true;
    }

    const sep = tpl.literals[varIdx + 1];
    const minRem = tpl.minRemAfterSep[varIdx];
    if (sep.length > 0) {
      let idx = value.indexOf(sep, pos + 1);
      while (idx >= 0 && idx + sep.length + minRem <= endLimit) {
        const tok = value.slice(pos, idx);
        if (isValidVarToken(g, model, v, tok) && (!Object.hasOwn(out, v.raw) || out[v.raw] === tok)) {
          const had = Object.hasOwn(out, v.raw);
          out[v.raw] = tok;
          if (step(varIdx + 1, idx + sep.length)) return true;
          if (!had) delete out[v.raw];
        }
        idx = value.indexOf(sep, idx + 1);
      }
      return false;
    }

    for (let split = pos + 1; split + minRem <= endLimit; split++) {
      const tok = value.slice(pos, split);
      if (isValidVarToken(g, model, v, tok) && (!Object.hasOwn(out, v.raw) || out[v.raw] === tok)) {
        const had = Object.hasOwn(out, v.raw);
        out[v.raw] = tok;
        if (step(varIdx + 1, split)) return true;
        if (!had) delete out[v.raw];
      }
    }
    return false;
  };

  return step(0, prefix.length) ? out : undefined;
}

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

function makeNumericKeySliceForValues(values: string[], count: number): KeySlice {
  const len = Math.max(0, Math.trunc(count));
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

function makeNumericKeySlice(count: number): KeySlice {
  const len = Math.max(0, Math.trunc(count));
  return makeNumericKeySliceForValues(pickNumericRange(len), len);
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

function uniqueStrings(xs: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const x of xs) {
    if (x !== undefined && !seen.has(x)) {
      seen.add(x);
      out.push(x);
    }
  }
  return out;
}

function buildMapSubSlice(
  g: VGroup,
  partKey: string,
  rawValues: readonly string[],
  rawCandidates: readonly string[],
): KeySubSlice {
  const values = uniqueStrings(rawValues);
  const mappedOrder = uniqueStrings(rawCandidates);
  const p = g.partitions.find((x) => x.key === partKey);
  if (!p) {
    return { values, order: mappedOrder };
  }

  if (!p.sizes) {
    const len = Math.max(0, Math.trunc(p.count));
    let strictlyIncreasing = true;
    let prev = 0;
    for (const tok of mappedOrder) {
      if (!/^\d+$/.test(tok)) {
        strictlyIncreasing = false;
        break;
      }
      const n = Number(tok);
      if (!Number.isSafeInteger(n) || n <= prev || n > len || String(n) !== tok) {
        strictlyIncreasing = false;
        break;
      }
      prev = n;
    }
    if (strictlyIncreasing) {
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
    if (mappedOrder.length >= len) {
      return { values, order: mappedOrder };
    }
    const seen = new Set(mappedOrder);
    const order = [...mappedOrder];
    if (len <= 1024) {
      for (let i = 1; i <= len; i++) {
        const s = String(i);
        if (!seen.has(s)) order.push(s);
      }
    } else {
      for (let i = 1; i <= len; i++) {
        const s = String(i);
        if (!seen.has(s)) {
          order.push(s);
          break;
        }
      }
    }
    return { values, order };
  }

  const domain = Object.keys(p.sizes);
  const posByKey = new Map(domain.map((k, idx) => [k, idx]));
  let strictlyIncreasing = true;
  let prevIdx = -1;
  for (const tok of mappedOrder) {
    const idx = posByKey.get(tok);
    if (idx === undefined || idx <= prevIdx) {
      strictlyIncreasing = false;
      break;
    }
    prevIdx = idx;
  }
  if (strictlyIncreasing) {
    return { values, order: domain };
  }
  const seen = new Set(mappedOrder);
  return { values, order: [...mappedOrder, ...domain.filter((k) => !seen.has(k))] };
}

function buildMapKeySlice(
  g: VGroup,
  partKey: string,
  rawValues: readonly string[],
  rawCandidates: readonly string[],
  fromMap = true,
): KeySlice {
  const base = buildMapSubSlice(g, partKey, rawValues, rawCandidates);
  let cachedOrder: string[] | undefined;
  return {
    values: base.values,
    ...(base.rangeCount !== undefined ? { rangeCount: base.rangeCount } : {}),
    ...(fromMap ? { fromMap: true } : {}),
    get order(): string[] {
      cachedOrder ??= base.order;
      return cachedOrder;
    },
  };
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
    if (!values.length) return undefined;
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
  const values = pick(valid);
  if (!values.length) return undefined;
  return { values, order };
}

function canShareKeySliceDirectly(src: KeySlice, dstGroup: VGroup, dstKey: string): boolean {
  if (src.byOuter) return false;
  const p = dstGroup.partitions.find((x) => x.key === dstKey);
  if (!p) return false;
  if (!p.sizes) {
    const len = Math.max(0, Math.trunc(p.count));
    if (src.rangeCount !== undefined) return src.rangeCount === len;
    return src.values.every((v) => {
      if (!/^\d+$/.test(v)) return false;
      const n = Number(v);
      return Number.isSafeInteger(n) && n >= 1 && n <= len && String(n) === v;
    });
  }
  const sizes = p.sizes;
  return src.values.every((v) => Object.hasOwn(sizes, v));
}

function propagateSliceToPeer(src: KeySlice, dstMap: Map<string, KeySlice>, dstGroup: VGroup, dstKey: string): boolean {
  if (canShareKeySliceDirectly(src, dstGroup, dstKey)) {
    dstMap.set(dstKey, src);
    return true;
  }
  const adapted = slicePeerFromCandidates(dstGroup, dstKey, src.values);
  if (!adapted) return false;
  dstMap.set(dstKey, adapted);
  return true;
}

interface TargetMapBucket {
  readonly toRaw: string;
  readonly toVars: Record<string, string>;
  readonly fromMatches: Record<string, string>[];
}

function applyPairMapSlice(
  slice: Slice,
  nesting: Map<string, string[]>,
  ga: VGroup,
  gb: VGroup,
  fromTpl: ParsedKeyTemplate | undefined,
  toTpl: ParsedKeyTemplate | undefined,
  targetGroups: readonly TargetMapBucket[],
  allFromMatchesInOrder: readonly Record<string, string>[],
  fromMap: boolean,
): boolean {
  if (!targetGroups.length) return false;
  const drawnToKeys = (nesting.get(gb.name) ?? []).filter((k) => toTpl?.partKeys.includes(k) ?? false);
  if (toTpl && drawnToKeys.length === 0) return false;

  let changed = false;
  const toSlice = slice.get(gb.name)!;
  let activeTargets: readonly TargetMapBucket[] = targetGroups;

  if (drawnToKeys.length === 1) {
    const [kb0] = drawnToKeys;
    if (!toSlice.has(kb0)) {
      const cand0 = targetGroups.map((tg) => tg.toVars[kb0]);
      const picked0 = pick(uniqueStrings(cand0));
      if (picked0.length > 0) {
        toSlice.set(kb0, buildMapKeySlice(gb, kb0, picked0, cand0, fromMap));
        changed = true;
      }
    }
    const vals0 = toSlice.get(kb0)?.values ?? [];
    if (toTpl && toTpl.partKeys.length > 1) {
      activeTargets = vals0.flatMap((v0) => pickTargets(targetGroups.filter((tg) => tg.toVars[kb0] === v0)));
    } else {
      const set0 = new Set(vals0);
      activeTargets = targetGroups.filter((tg) => set0.has(tg.toVars[kb0]));
    }
  } else if (drawnToKeys.length >= 2) {
    const [kb0, kb1] = drawnToKeys;
    if (!toSlice.has(kb0)) {
      const cand0 = targetGroups.map((tg) => tg.toVars[kb0]);
      const picked0 = pick(uniqueStrings(cand0));
      if (picked0.length > 0) {
        toSlice.set(kb0, buildMapKeySlice(gb, kb0, picked0, cand0, fromMap));
        changed = true;
      }
    }
    const vals0 = toSlice.get(kb0)?.values ?? [];
    if (!toSlice.has(kb1)) {
      const byOuter = new Map<string, KeySubSlice>();
      for (const v0 of vals0) {
        const cand1 = targetGroups.filter((tg) => tg.toVars[kb0] === v0).map((tg) => tg.toVars[kb1]);
        const picked1 = pick(uniqueStrings(cand1));
        if (picked1.length > 0) {
          byOuter.set(v0, buildMapSubSlice(gb, kb1, picked1, cand1));
        }
      }
      const allPicked1 = uniqueStrings(vals0.flatMap((v0) => byOuter.get(v0)?.values ?? []));
      const allCand1 = targetGroups.map((tg) => tg.toVars[kb1]);
      if (allPicked1.length > 0) {
        const base = buildMapKeySlice(gb, kb1, allPicked1, allCand1, fromMap);
        toSlice.set(kb1, {
          values: base.values,
          ...(base.rangeCount !== undefined ? { rangeCount: base.rangeCount } : {}),
          ...(fromMap ? { fromMap: true } : {}),
          outerKey: kb0,
          byOuter,
          get order(): string[] {
            return base.order;
          },
        });
        changed = true;
      }
    }
    const vals0Set = new Set(vals0);
    const kb1Slice = toSlice.get(kb1);
    activeTargets = targetGroups.filter((tg) => {
      const v0 = tg.toVars[kb0];
      if (!vals0Set.has(v0)) return false;
      const innerVals = (kb1Slice?.outerKey === kb0 ? kb1Slice.byOuter?.get(v0)?.values : undefined) ?? kb1Slice?.values ?? [];
      return innerVals.includes(tg.toVars[kb1]);
    });
  }

  const drawnFromKeys = (nesting.get(ga.name) ?? []).filter((k) => fromTpl?.partKeys.includes(k) ?? false);
  const fromSlice = slice.get(ga.name)!;
  if (drawnFromKeys.length >= 1) {
    const ka0 = drawnFromKeys[0];
    if (!fromSlice.has(ka0)) {
      const picked0 = uniqueStrings(
        activeTargets.flatMap((tg) => pick(uniqueStrings(tg.fromMatches.map((fm) => fm[ka0])))),
      );
      const allCand0 = allFromMatchesInOrder.map((fm) => fm[ka0]);
      if (picked0.length > 0) {
        fromSlice.set(ka0, buildMapKeySlice(ga, ka0, picked0, allCand0, fromMap));
        changed = true;
      }
    }
  }
  if (drawnFromKeys.length >= 2) {
    const [ka0, ka1] = drawnFromKeys;
    if (!fromSlice.has(ka1)) {
      const vals0 = fromSlice.get(ka0)?.values ?? [];
      const byOuter = new Map<string, KeySubSlice>();
      for (const v0 of vals0) {
        const picked1 = uniqueStrings(
          activeTargets.flatMap((tg) =>
            pick(uniqueStrings(tg.fromMatches.filter((fm) => fm[ka0] === v0).map((fm) => fm[ka1]))),
          ),
        );
        const allCand1ForV0 = allFromMatchesInOrder.filter((fm) => fm[ka0] === v0).map((fm) => fm[ka1]);
        if (picked1.length > 0) {
          byOuter.set(v0, buildMapSubSlice(ga, ka1, picked1, allCand1ForV0));
        }
      }
      const allPicked1 = uniqueStrings(vals0.flatMap((v0) => byOuter.get(v0)?.values ?? []));
      const allCand1 = allFromMatchesInOrder.map((fm) => fm[ka1]);
      if (allPicked1.length > 0) {
        const base = buildMapKeySlice(ga, ka1, allPicked1, allCand1, fromMap);
        fromSlice.set(ka1, {
          values: base.values,
          ...(base.rangeCount !== undefined ? { rangeCount: base.rangeCount } : {}),
          ...(fromMap ? { fromMap: true } : {}),
          outerKey: ka0,
          byOuter,
          get order(): string[] {
            return base.order;
          },
        });
        changed = true;
      }
    }
  }
  return changed;
}

function pickTargets<T>(xs: readonly T[]): T[] {
  return xs.length > MAX_SHOWN ? [...xs.slice(0, MAX_SHOWN - 1), xs[xs.length - 1]] : [...xs];
}

function enumerateTemplateStringsBounded(
  g: VGroup,
  model: GroupPartitionModel | undefined,
  tpl: ParsedKeyTemplate,
  maxItems = 4096,
): string[] | undefined {
  if (tpl.vars.some((v) => v.isIndex)) return undefined;
  const domains: string[][] = [];
  let prod = 1;
  for (const pk of tpl.partKeys) {
    const p = g.partitions.find((x) => x.key === pk);
    if (!p || p.invalid) return undefined;
    const cnt = p.sizes ? Object.keys(p.sizes).length : p.count;
    if (cnt <= 0 || prod * cnt > maxItems) return undefined;
    prod *= cnt;
    domains.push(allValues(g, pk));
  }
  const out: string[] = [];
  const chosen: Record<string, string> = {};
  const walk = (idx: number): void => {
    if (idx === tpl.partKeys.length) {
      if (!model || model.countMatchingSubset(chosen) > 0) {
        out.push(renderKeyTemplate(tpl, tpl.vars.map((v) => chosen[v.partKey])));
      }
      return;
    }
    const pk = tpl.partKeys[idx];
    for (const val of domains[idx]) {
      chosen[pk] = val;
      walk(idx + 1);
    }
  };
  walk(0);
  return out;
}

function slicePartitionAgainstIndex(
  peerGroup: VGroup,
  peerKey: string,
  indexModel: GroupPartitionModel | undefined,
  indexPartKey: string,
): KeySlice | undefined {
  const ap = indexModel?.byKey.get(indexPartKey);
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
  if (!valid.length || valid.length === order.length) return undefined;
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
  const models = new Map<string, GroupPartitionModel | undefined>();
  const getModel = (g: VGroup): GroupPartitionModel | undefined => {
    if (!models.has(g.name)) models.set(g.name, analyzeGroupPartitions(g));
    return models.get(g.name);
  };
  const drawn = (g: string, k: string) => !!nesting.get(g)?.includes(k);

  for (const l of v.links) {
    if (!l.map.length || l.from.group === l.to.group) continue;
    const ga = group.get(l.from.group);
    const gb = group.get(l.to.group);
    if (!ga || !gb) continue;
    const fromTpl = parseKeyTemplate(l.from.key);
    const toTpl = parseKeyTemplate(l.to.key);
    if (!fromTpl || !toTpl) continue;

    const modelA = getModel(ga);
    const modelB = getModel(gb);
    const targetByRaw = new Map<string, TargetMapBucket>();
    const allFromMatchesInOrder: Record<string, string>[] = [];

    for (const m of l.map) {
      const toRaw = m.to;
      const toVars = matchKeyTemplate(toTpl, m.to, gb, modelB);
      if (!toVars) continue;
      let bucket = targetByRaw.get(toRaw);
      if (!bucket) {
        bucket = { toRaw, toVars, fromMatches: [] };
        targetByRaw.set(toRaw, bucket);
      }
      for (const fk of m.from) {
        const fv = matchKeyTemplate(fromTpl, fk, ga, modelA);
        if (!fv) continue;
        bucket.fromMatches.push(fv);
        allFromMatchesInOrder.push(fv);
      }
    }

    applyPairMapSlice(
      slice,
      nesting,
      ga,
      gb,
      fromTpl,
      toTpl,
      [...targetByRaw.values()],
      allFromMatchesInOrder,
      true,
    );
  }

  // Same values on both ends of keyed links; repeat until nothing changes (chains of links).
  for (let changed = true; changed;) {
    changed = false;
    for (const l of v.links) {
      if (l.map.length || l.from.group === l.to.group) continue;
      const ga = group.get(l.from.group);
      const gb = group.get(l.to.group);
      if (!ga || !gb) continue;
      const fromTpl = parseKeyTemplate(l.from.key);
      const toTpl = parseKeyTemplate(l.to.key);
      if (!fromTpl || !toTpl) continue;

      if (templatesShareSkeleton(fromTpl, toTpl)) {
        const a = slice.get(ga.name)!;
        const b = slice.get(gb.name)!;
        for (let slot = 0; slot < fromTpl.vars.length; slot++) {
          const va = fromTpl.vars[slot];
          const vb = toTpl.vars[slot];
          if (va.isIndex && vb.isIndex) continue;
          if (va.isIndex && !vb.isIndex) {
            const kb = vb.partKey;
            if (!b.has(kb) && drawn(gb.name, kb) && !flatOuterKeyForInner(gb, nesting.get(gb.name), kb)) {
              const s = slicePartitionAgainstIndex(gb, kb, getModel(ga), va.partKey);
              if (s) {
                b.set(kb, s);
                changed = true;
              }
            }
            continue;
          }
          if (!va.isIndex && vb.isIndex) {
            const ka = va.partKey;
            if (!a.has(ka) && drawn(ga.name, ka) && !flatOuterKeyForInner(ga, nesting.get(ga.name), ka)) {
              const s = slicePartitionAgainstIndex(ga, ka, getModel(gb), vb.partKey);
              if (s) {
                a.set(ka, s);
                changed = true;
              }
            }
            continue;
          }
          const ka = va.partKey;
          const kb = vb.partKey;
          if (!drawn(ga.name, ka) || !drawn(gb.name, kb)) continue;
          const flatOuterA = flatOuterKeyForInner(ga, nesting.get(ga.name), ka);
          const flatOuterB = flatOuterKeyForInner(gb, nesting.get(gb.name), kb);
          if (flatOuterA || flatOuterB) continue;

          if (a.has(ka) && b.has(kb)) continue;
          if (a.has(ka)) {
            if (propagateSliceToPeer(a.get(ka)!, b, gb, kb)) changed = true;
          } else if (b.has(kb)) {
            if (propagateSliceToPeer(b.get(kb)!, a, ga, ka)) changed = true;
          } else {
            const pa = ga.partitions.find((x) => x.key === ka);
            const pb = gb.partitions.find((x) => x.key === kb);
            if (pa && !pa.sizes && pb && !pb.sizes) {
              const commonCount = Math.min(pa.count, pb.count);
              if (pa.count === pb.count) {
                const shared = makeNumericKeySlice(commonCount);
                a.set(ka, shared);
                b.set(kb, shared);
              } else {
                const values = pickNumericRange(commonCount);
                a.set(ka, makeNumericKeySliceForValues(values, pa.count));
                b.set(kb, makeNumericKeySliceForValues(values, pb.count));
              }
              changed = true;
            } else {
              const orderA = allValues(ga, ka);
              const orderB = allValues(gb, kb);
              const inB = new Set(orderB);
              const common = orderA.filter((x) => inB.has(x));
              if (common.length > 0) {
                const values = pick(common);
                a.set(ka, { values, order: orderA });
                b.set(kb, { values, order: orderB });
                changed = true;
              }
            }
          }
        }
      } else {
        const modelA = getModel(ga);
        const modelB = getModel(gb);
        const cands =
          enumerateTemplateStringsBounded(gb, modelB, toTpl) ??
          enumerateTemplateStringsBounded(ga, modelA, fromTpl);
        if (cands) {
          const targetBuckets: TargetMapBucket[] = [];
          const fromMatches: Record<string, string>[] = [];
          for (const raw of cands) {
            const fv = matchKeyTemplate(fromTpl, raw, ga, modelA);
            const tv = matchKeyTemplate(toTpl, raw, gb, modelB);
            if (!fv || !tv) continue;
            targetBuckets.push({ toRaw: raw, toVars: tv, fromMatches: [fv] });
            fromMatches.push(fv);
          }
          if (applyPairMapSlice(slice, nesting, ga, gb, fromTpl, toTpl, targetBuckets, fromMatches, false)) {
            changed = true;
          }
        }
      }
    }

    if (!changed) {
      // Align peer groups against flat-nested inner partitions (e.g. `server` `su > rack` linked to `tor` `rack`).
      for (const l of v.links) {
        if (l.map.length || l.from.group === l.to.group) continue;
        const ga = group.get(l.from.group);
        const gb = group.get(l.to.group);
        if (!ga || !gb) continue;
        const fromTpl = parseKeyTemplate(l.from.key);
        const toTpl = parseKeyTemplate(l.to.key);
        if (!fromTpl || !toTpl || !templatesShareSkeleton(fromTpl, toTpl)) continue;

        const a = slice.get(ga.name)!;
        const b = slice.get(gb.name)!;
        for (let slot = 0; slot < fromTpl.vars.length; slot++) {
          const va = fromTpl.vars[slot];
          const vb = toTpl.vars[slot];
          if (va.isIndex || vb.isIndex) continue;
          const ka = va.partKey;
          const kb = vb.partKey;
          if (!drawn(ga.name, ka) || !drawn(gb.name, kb)) continue;
          const flatOuterA = flatOuterKeyForInner(ga, nesting.get(ga.name), ka);
          const flatOuterB = flatOuterKeyForInner(gb, nesting.get(gb.name), kb);
          if (flatOuterA && !flatOuterB && !b.has(kb)) {
            const s = slicePeerFromCandidates(gb, kb, collectFlatInnerDrawnValues(slice, ga, flatOuterA, ka));
            if (s) {
              b.set(kb, s);
              changed = true;
            }
          } else if (flatOuterB && !flatOuterA && !a.has(ka)) {
            const s = slicePeerFromCandidates(ga, ka, collectFlatInnerDrawnValues(slice, gb, flatOuterB, kb));
            if (s) {
              a.set(ka, s);
              changed = true;
            }
          }
        }
      }
    }
  }
  return slice;
}
