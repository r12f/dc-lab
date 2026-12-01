import type { Partition, Problem, VGroup } from './virtual';

const MAX_EXPANDED_SIZES_KEYS = 1_000_000;
const RANGE_TOKEN_RE = /^(\d+)-(\d+)$/;
const HALF_RANGE_RE = /^\d+-$|^-\d+$/;

export type PartitionGroupInput = Pick<VGroup, 'count' | 'partitions'>;

export interface EqualAnalyzedPartition {
  readonly kind: 'equal';
  readonly partition: Partition;
  readonly index: number;
  readonly key: string;
  readonly parentKey?: string;
  readonly ancestorKeys: readonly string[];
  readonly scopeKeys: readonly string[];
  readonly count: number;
  /** Contiguous member count of one set of this partition (`>= 1`). */
  readonly stride: number;
  /** Contiguous member count of the enclosing parent set (`group.count` when flat). */
  readonly period: number;
  readonly bucketMax: number;
}

export interface IntervalAnalyzedPartition {
  readonly kind: 'intervals';
  readonly partition: Partition;
  readonly index: number;
  readonly key: string;
  readonly parentKey?: string;
  readonly ancestorKeys: readonly string[];
  readonly scopeKeys: readonly string[];
  readonly count: number;
  /** Sorted interval start offsets (`starts[0] === 0`, `starts.length >= 1`). */
  readonly starts: Int32Array;
  /** Sorted exclusive interval end offsets (`ends[i] > starts[i]`, `ends[last] === group.count`). */
  readonly ends: Int32Array;
  /** Partition value string for each interval `0 .. starts.length - 1`. */
  readonly values: readonly string[];
  /** Distinct ordered values declared by this partition (`Object.keys(sizes)` or `'1'..String(count)`). */
  readonly domainValues: readonly string[];
  /** Fast lookup from value string -> interval index when this partition has a single root occurrence per value. */
  readonly singleIntervalByValue?: ReadonlyMap<string, number>;
  /** True iff every declared value in `domainValues` has the same positive member total across the group. */
  readonly uniformValueTotal: boolean;
  readonly bucketMax: number;
}

export type AnalyzedPartition = EqualAnalyzedPartition | IntervalAnalyzedPartition;

export interface MemberPartitionCoord {
  readonly deviceIndex: number;
  readonly setIndex: number;
  readonly setDeviceIndex: number;
  readonly partitionValues: Record<string, string>;
  readonly partitionIndices: Record<string, number>;
}

export interface NestedFlatSpan {
  /** Present when inner values form a contiguous 1-based integer span `rangeStart .. rangeEnd`. */
  readonly rangeStart?: number;
  readonly rangeEnd?: number;
  /** Explicit inner value list when `inner` uses uneven/named intervals. */
  readonly values?: readonly string[];
}

type LeafLayout =
  | {
      readonly kind: 'uniform';
      readonly leafSize: number;
      readonly setCount: number;
      readonly maxSetDeviceIndex: number;
    }
  | {
      readonly kind: 'periodic';
      readonly period: number;
      readonly cutsInPeriod: Int32Array;
      readonly setCount: number;
      readonly maxSetDeviceIndex: number;
    }
  | {
      readonly kind: 'explicit';
      readonly starts: Int32Array;
      readonly ends: Int32Array;
      readonly setCount: number;
      readonly maxSetDeviceIndex: number;
    };

export interface GroupPartitionModel {
  readonly total: number;
  readonly partitions: readonly AnalyzedPartition[];
  readonly byKey: ReadonlyMap<string, AnalyzedPartition>;
  readonly allEqual: boolean;
  readonly leafLayout: LeafLayout;
  readonly setCount: number;
  readonly maxSetDeviceIndex: number;
  /** Value of `partKey` at 0-based `memberIdx` (`0 <= memberIdx < total`). */
  valueAt(partKey: string, memberIdx: number): string | undefined;
  /** 1-based `<partKey>.index` at 0-based `memberIdx` (`0 <= memberIdx < total`). */
  indexAt(partKey: string, memberIdx: number): number | undefined;
  /** Leaf `(setIndex, setDeviceIndex)` (both 1-based) at 0-based `memberIdx`. */
  leafPositionAt(memberIdx: number): { setIndex: number; setDeviceIndex: number };
  /** Full coordinate record at 0-based `memberIdx`. */
  coordAt(memberIdx: number): MemberPartitionCoord;
  /** True iff all distinct keys in `keys` exist in `byKey` and lie on one root-to-leaf `per` chain. */
  areOnSingleChain(keys: readonly string[]): boolean;
  /** True iff `outerKey` and `innerKey` are not on a single `per` chain and every cut of `outerKey` is a cut of `innerKey`. */
  flatNestsInside(outerKey: string, innerKey: string): boolean;
  /** True iff `outerKey > innerKey` is a valid 2-level diagram split (same `per` chain, or `innerKey` flat-nests inside `outerKey`). */
  canNestInDiagram(outerKey: string, innerKey: string): boolean;
  /** When `flatNestsInside(outerKey, innerKey)` holds, returns the exact `innerKey` values contained inside `outerKey = outerVal`. */
  nestedInnerValues(outerKey: string, outerVal: string, innerKey: string): NestedFlatSpan | undefined;
  /** Exact number of group members matching every `partKey -> value` entry in `coords`. */
  countMatchingSubset(coords: Readonly<Record<string, string>>): number;
  /**
   * 0-based `memberIdx` (`0 <= memberIdx < total`) of the `ordinal`-th (`1`-based, `ordinal >= 1`) group member
   * matching every `partKey -> value` entry in `coords`, or `undefined` when out of range or no member matches.
   */
  nthMatchingMember(coords: Readonly<Record<string, string>>, ordinal: number): number | undefined;
}

function gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

function lcm(a: number, b: number): number {
  if (a <= 0 || b <= 0) return 0;
  return (a / gcd(a, b)) * b;
}

/** Upper-bound binary search: index `i` such that `starts[i] <= target < ends[i]` (given contiguous non-empty intervals). */
export function findIntervalIndex(starts: Int32Array, target: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (starts[mid] <= target) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function hasBoundaryCut(ends: Int32Array, pos: number): boolean {
  if (pos === 0) return true;
  let lo = 0;
  let hi = ends.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const v = ends[mid];
    if (v === pos) return true;
    if (v < pos) lo = mid + 1;
    else hi = mid - 1;
  }
  return false;
}

function parsePositiveSafeInt(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 1 ? v : undefined;
  if (typeof v === 'string' && /^\d+$/.test(v.trim())) {
    const n = Number(v.trim());
    return Number.isSafeInteger(n) && n >= 1 ? n : undefined;
  }
  return undefined;
}

/**
 * Expands and validates a raw YAML `sizes` map (`"1-511": 252`, `"1-3,7": 54`, `east: 54`) into individual
 * `value -> count` entries in key order, reporting reversed ranges, overlaps, malformed keys, and non-positive counts.
 */
export function expandSizesMap(
  groupName: string,
  partKey: string,
  rawSizes: Readonly<Record<string, unknown>>,
): { sizes?: Record<string, number>; problems: Problem[] } {
  const problems: Problem[] = [];
  const entries = Object.entries(rawSizes);
  if (entries.length === 0) {
    problems.push({ message: `group ${groupName}: partition ${partKey}: sizes must not be empty` });
    return { problems };
  }

  const expanded: Record<string, number> = {};
  const originByVal = new Map<string, string>();
  let totalExpandedKeys = 0;
  let hasError = false;

  for (const [rawKey, rawVal] of entries) {
    const sz = parsePositiveSafeInt(rawVal);
    if (sz === undefined) {
      problems.push({
        message: `group ${groupName}: partition ${partKey}: sizes "${rawKey}" must be a positive integer (>= 1)`,
      });
      hasError = true;
    }

    const trimmedKey = rawKey.trim();
    if (!trimmedKey) {
      problems.push({ message: `group ${groupName}: partition ${partKey}: sizes has an empty key` });
      hasError = true;
      continue;
    }

    const parts = rawKey.split(',');
    const expandedKeysForEntry: string[] = [];
    let entryKeyValid = true;

    for (const rawPart of parts) {
      const tok = rawPart.trim();
      if (!tok) {
        problems.push({
          message: `group ${groupName}: partition ${partKey}: sizes key "${rawKey}" has an empty entry`,
        });
        entryKeyValid = false;
        hasError = true;
        break;
      }

      const rangeMatch = RANGE_TOKEN_RE.exec(tok);
      if (rangeMatch) {
        const lo = Number(rangeMatch[1]);
        const hi = Number(rangeMatch[2]);
        if (!Number.isSafeInteger(lo) || !Number.isSafeInteger(hi)) {
          problems.push({
            message: `group ${groupName}: partition ${partKey}: sizes range "${tok}" is out of range`,
          });
          entryKeyValid = false;
          hasError = true;
          continue;
        }
        if (lo > hi) {
          problems.push({
            message: `group ${groupName}: partition ${partKey}: sizes range "${tok}" is reversed`,
          });
          entryKeyValid = false;
          hasError = true;
          continue;
        }
        const spanLen = hi - lo + 1;
        if (totalExpandedKeys + spanLen > MAX_EXPANDED_SIZES_KEYS) {
          problems.push({
            message: `group ${groupName}: partition ${partKey}: sizes range "${tok}" exceeds ${MAX_EXPANDED_SIZES_KEYS.toLocaleString('en-US')} values`,
          });
          entryKeyValid = false;
          hasError = true;
          continue;
        }
        totalExpandedKeys += spanLen;
        const padWidth = rangeMatch[1].length > 1 && rangeMatch[1].startsWith('0') ? rangeMatch[1].length : 0;
        for (let n = lo; n <= hi; n++) {
          expandedKeysForEntry.push(padWidth ? String(n).padStart(padWidth, '0') : String(n));
        }
      } else if (HALF_RANGE_RE.test(tok)) {
        problems.push({
          message: `group ${groupName}: partition ${partKey}: sizes range "${tok}" is malformed`,
        });
        entryKeyValid = false;
        hasError = true;
      } else {
        totalExpandedKeys += 1;
        expandedKeysForEntry.push(tok);
      }
    }

    if (!entryKeyValid) continue;

    let reportedOverlap = false;
    for (const val of expandedKeysForEntry) {
      const prevOrigin = originByVal.get(val);
      if (prevOrigin !== undefined) {
        if (!reportedOverlap) {
          problems.push({
            message:
              prevOrigin === rawKey
                ? `group ${groupName}: partition ${partKey}: sizes key "${rawKey}" repeats value "${val}"`
                : `group ${groupName}: partition ${partKey}: sizes value "${val}" overlaps across "${prevOrigin}" and "${rawKey}"`,
          });
          reportedOverlap = true;
        }
        hasError = true;
      } else {
        originByVal.set(val, rawKey);
        if (sz !== undefined) {
          expanded[val] = sz;
        }
      }
    }
  }

  return hasError ? { problems } : { sizes: expanded, problems };
}

/** Ordered ancestor keys (root first, excluding `key` itself) along single-parent `per` links, stopping on cycles/missing keys. */
export function ancestorKeysOfPartition(partitions: readonly Partition[], key: string): string[] {
  const byKey = new Map<string, Partition>();
  for (const p of partitions) {
    if (p.key && !byKey.has(p.key)) byKey.set(p.key, p);
  }
  const rev: string[] = [];
  const seen = new Set<string>([key]);
  let cur = byKey.get(key)?.per;
  while (cur) {
    if (seen.has(cur)) break;
    const parent = byKey.get(cur);
    if (!parent) break;
    seen.add(cur);
    rev.push(cur);
    cur = parent.per;
  }
  rev.reverse();
  return rev;
}

/**
 * Validates `per` links and derives `p.size` / divisibility / `sizes` sum problems for `partitions` in `parseVirtual`.
 * Mutates `p.size` on equal-sized partitions in place (matching `parseVirtual` convention) and returns all problems found.
 */
export function validateGroupPartitions(
  groupName: string,
  groupCount: number | undefined,
  partitions: Partition[],
  definedKeysInOrder: readonly string[],
): Problem[] {
  const problems: Problem[] = [];
  const defIndex = new Map<string, number>();
  definedKeysInOrder.forEach((k, idx) => {
    if (!defIndex.has(k)) defIndex.set(k, idx);
  });
  const partByKey = new Map<string, Partition>();
  for (const p of partitions) {
    partByKey.set(p.key, p);
  }

  // 1. Validate `per` references: unknown keys, cycles, and forward references (`per` must be written above `p`).
  const invalidPerKeys = new Set<string>();
  const cycleState = new Map<string, 'visiting' | 'done'>();
  const inCycle = new Set<string>();

  const detectCycle = (k: string): boolean => {
    const st = cycleState.get(k);
    if (st === 'visiting') return true;
    if (st === 'done') return false;
    cycleState.set(k, 'visiting');
    const p = partByKey.get(k);
    let cyc = false;
    if (p?.per && partByKey.has(p.per)) {
      if (detectCycle(p.per)) {
        cyc = true;
        inCycle.add(k);
      }
    }
    cycleState.set(k, 'done');
    return cyc;
  };
  for (const p of partitions) detectCycle(p.key);

  for (const p of partitions) {
    if (p.invalid) {
      invalidPerKeys.add(p.key);
      continue;
    }
    if (!p.per) continue;
    const myIdx = defIndex.get(p.key) ?? -1;
    const parentIdx = defIndex.get(p.per);
    if (parentIdx === undefined) {
      problems.push({
        message: `group ${groupName}: partition ${p.key}: per "${p.per}" is not a partition key of ${groupName}`,
      });
      invalidPerKeys.add(p.key);
    } else if (p.per === p.key || inCycle.has(p.key)) {
      problems.push({
        message: `group ${groupName}: partition ${p.key}: per "${p.per}" forms a cycle`,
      });
      invalidPerKeys.add(p.key);
    } else if (parentIdx > myIdx) {
      problems.push({
        message: `group ${groupName}: partition ${p.key}: per "${p.per}" must name a partition written above it`,
      });
      invalidPerKeys.add(p.key);
    } else if (!partByKey.has(p.per)) {
      // Parent key was defined above, but the parent entry itself failed earlier validation.
      invalidPerKeys.add(p.key);
    }
  }

  if (groupCount === undefined) {
    return problems;
  }

  // 2. Validate set sizes top-down along the validated forest in declaration order.
  //    `distinctSizesByKey` holds the distinct positive integer set sizes produced by each valid partition.
  const distinctSizesByKey = new Map<string, readonly number[]>();
  const totalSetsByKey = new Map<string, number>();

  for (const p of partitions) {
    if (invalidPerKeys.has(p.key)) continue;
    let parentSizes: readonly number[];
    let parentTotalSets: number;
    if (p.per) {
      const ps = distinctSizesByKey.get(p.per);
      const pt = totalSetsByKey.get(p.per);
      if (!ps || pt === undefined) {
        // Parent partition already reported a problem; skip cascading size errors.
        continue;
      }
      parentSizes = ps;
      parentTotalSets = pt;
    } else {
      parentSizes = [groupCount];
      parentTotalSets = 1;
    }

    if (p.sizes) {
      const vals = Object.values(p.sizes);
      const sum = vals.reduce((a, b) => a + b, 0);
      if (!p.per) {
        if (sum !== groupCount) {
          problems.push({
            message: `group ${groupName}: partition ${p.key} sizes add up to ${sum}, count is ${groupCount}`,
          });
          continue;
        }
      } else {
        const mismatch = parentSizes.find((sz) => sz !== sum);
        if (mismatch !== undefined) {
          problems.push({
            message: `group ${groupName}: partition ${p.key} sizes add up to ${sum}, each ${p.per} set has ${mismatch} devices`,
          });
          continue;
        }
      }
      const nonZeroSizes = [...new Set(vals.filter((v) => v > 0))];
      distinctSizesByKey.set(p.key, nonZeroSizes);
      totalSetsByKey.set(p.key, parentTotalSets * vals.length);
      continue;
    }

    const totalSets = parentTotalSets * p.count;
    p.size = groupCount / totalSets;
    const badParentSize = parentSizes.find((sz) => !Number.isInteger(sz / p.count) || sz / p.count < 1);
    if (badParentSize !== undefined) {
      problems.push({
        message: `group ${groupName}: partition ${p.key}: ${badParentSize} devices${p.per ? ` per ${p.per} set` : ''} do not split into ${p.count} equal sets (give sizes)`,
      });
      continue;
    }
    distinctSizesByKey.set(p.key, [...new Set(parentSizes.map((sz) => sz / p.count))]);
    totalSetsByKey.set(p.key, totalSets);
  }

  return problems;
}

interface PartitionSnapshot {
  readonly key: string;
  readonly count: number;
  readonly size: number;
  readonly per?: string;
  readonly sizes?: Record<string, number>;
  readonly invalid?: boolean;
}

interface CachedModelEntry {
  readonly count: number;
  readonly partRefs: readonly Partition[];
  readonly snapshots: readonly PartitionSnapshot[];
  readonly model: GroupPartitionModel | undefined;
}

const modelCache = new WeakMap< object, CachedModelEntry >();

function matchesCache(group: PartitionGroupInput, entry: CachedModelEntry): boolean {
  if (group.count !== entry.count) return false;
  const parts = group.partitions;
  if (parts.length !== entry.partRefs.length) return false;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    const snap = entry.snapshots[i];
    if (
      p !== entry.partRefs[i] ||
      p.key !== snap.key ||
      p.count !== snap.count ||
      p.size !== snap.size ||
      p.per !== snap.per ||
      p.sizes !== snap.sizes ||
      p.invalid !== snap.invalid
    ) {
      return false;
    }
  }
  return true;
}

function mergeSortedCutArrays(total: number, endArrays: readonly Int32Array[]): { starts: Int32Array; ends: Int32Array; maxLen: number } {
  if (endArrays.length === 0) {
    return {
      starts: Int32Array.of(0),
      ends: Int32Array.of(total),
      maxLen: total,
    };
  }
  if (endArrays.length === 1) {
    const ends = endArrays[0];
    const starts = new Int32Array(ends.length);
    let maxLen = ends[0];
    for (let i = 1; i < ends.length; i++) {
      starts[i] = ends[i - 1];
      const len = ends[i] - starts[i];
      if (len > maxLen) maxLen = len;
    }
    return { starts, ends, maxLen };
  }

  // K-way merge over already sorted positive end-offset arrays (`ends[i][last] === total`).
  const cursors = new Int32Array(endArrays.length);
  const mergedEnds: number[] = [];
  let prevEnd = 0;
  let maxLen = 1;

  while (prevEnd < total) {
    let minEnd = total;
    for (let a = 0; a < endArrays.length; a++) {
      const arr = endArrays[a];
      let c = cursors[a];
      while (c < arr.length && arr[c] <= prevEnd) c++;
      cursors[a] = c;
      if (c < arr.length && arr[c] < minEnd) {
        minEnd = arr[c];
      }
    }
    const len = minEnd - prevEnd;
    if (len > maxLen) maxLen = len;
    mergedEnds.push(minEnd);
    prevEnd = minEnd;
  }

  const n = mergedEnds.length;
  const starts = new Int32Array(n);
  const ends = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    starts[i] = i === 0 ? 0 : mergedEnds[i - 1];
    ends[i] = mergedEnds[i];
  }
  return { starts, ends, maxLen };
}

function buildEqualIntervalsArray(total: number, stride: number): Int32Array {
  const n = total / stride;
  const ends = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    ends[i] = (i + 1) * stride;
  }
  return ends;
}

function buildLeafLayout(total: number, analyzed: readonly AnalyzedPartition[], hasChildren: ReadonlySet<string>): LeafLayout {
  if (analyzed.length === 0) {
    return { kind: 'uniform', leafSize: total, setCount: 1, maxSetDeviceIndex: total };
  }

  const leaves = analyzed.filter((p) => !hasChildren.has(p.key));
  if (leaves.every((p): p is EqualAnalyzedPartition => p.kind === 'equal')) {
    let minStride = leaves[0].stride;
    for (let i = 1; i < leaves.length; i++) {
      if (leaves[i].stride < minStride) minStride = leaves[i].stride;
    }
    if (leaves.every((p) => p.stride % minStride === 0)) {
      return {
        kind: 'uniform',
        leafSize: minStride,
        setCount: total / minStride,
        maxSetDeviceIndex: minStride,
      };
    }

    let period = leaves[0].stride;
    for (let i = 1; i < leaves.length; i++) {
      period = lcm(period, leaves[i].stride);
    }
    if (period <= 262_144) {
      const cutSet = new Set<number>();
      for (const leaf of leaves) {
        for (let pos = 0; pos < period; pos += leaf.stride) {
          cutSet.add(pos);
        }
      }
      const sorted = [...cutSet].sort((a, b) => a - b);
      const cutsInPeriod = Int32Array.from(sorted);
      let maxGap = 1;
      for (let i = 0; i < cutsInPeriod.length; i++) {
        const next = i + 1 < cutsInPeriod.length ? cutsInPeriod[i + 1] : period;
        const gap = next - cutsInPeriod[i];
        if (gap > maxGap) maxGap = gap;
      }
      return {
        kind: 'periodic',
        period,
        cutsInPeriod,
        setCount: (total / period) * cutsInPeriod.length,
        maxSetDeviceIndex: maxGap,
      };
    }
  }

  const endArrays = leaves.map((leaf) =>
    leaf.kind === 'intervals' ? leaf.ends : buildEqualIntervalsArray(total, leaf.stride),
  );
  const { starts, ends, maxLen } = mergeSortedCutArrays(total, endArrays);
  return {
    kind: 'explicit',
    starts,
    ends,
    setCount: starts.length,
    maxSetDeviceIndex: maxLen,
  };
}

function buildGroupPartitionModelUncached(group: PartitionGroupInput): GroupPartitionModel | undefined {
  const total = group.count;
  if (!Number.isSafeInteger(total) || total <= 0) return undefined;

  const rawPartitions = group.partitions;
  const indexByKey = new Map<string, number>();
  for (let i = 0; i < rawPartitions.length; i++) {
    const p = rawPartitions[i];
    if (p.invalid || !p.key || indexByKey.has(p.key)) return undefined;
    indexByKey.set(p.key, i);
  }

  // Every `per` must reference a partition strictly above it (`parentIdx < i`), which also guarantees acyclicity.
  const hasChildren = new Set<string>();
  for (let i = 0; i < rawPartitions.length; i++) {
    const p = rawPartitions[i];
    if (p.per !== undefined) {
      const parentIdx = indexByKey.get(p.per);
      if (parentIdx === undefined || parentIdx >= i) return undefined;
      hasChildren.add(p.per);
    }
  }

  const analyzed: AnalyzedPartition[] = [];
  const byKey = new Map<string, AnalyzedPartition>();

  for (let i = 0; i < rawPartitions.length; i++) {
    const p = rawPartitions[i];
    const parent = p.per ? byKey.get(p.per) : undefined;
    if (p.per && !parent) return undefined;

    const ancestorKeys = parent ? parent.scopeKeys : [];
    const scopeKeys = [...ancestorKeys, p.key];

    if (!p.sizes) {
      if (!Number.isSafeInteger(p.count) || p.count < 1) return undefined;
      if (!parent || parent.kind === 'equal') {
        const parentStride = parent ? parent.stride : total;
        if (parentStride % p.count !== 0) return undefined;
        const stride = parentStride / p.count;
        if (stride < 1) return undefined;
        if (p.size !== 0 && (!Number.isSafeInteger(p.size) || p.size !== stride)) {
          return undefined;
        }
        const entry: EqualAnalyzedPartition = {
          kind: 'equal',
          partition: p,
          index: i,
          key: p.key,
          ...(p.per ? { parentKey: p.per } : {}),
          ancestorKeys,
          scopeKeys,
          count: p.count,
          stride,
          period: parentStride,
          bucketMax: stride,
        };
        analyzed.push(entry);
        byKey.set(p.key, entry);
        continue;
      }

      // Equal `count` inside an `intervals` parent (e.g. `pod: { a: 54, b: 18 }`, `rack: { count: 3, per: pod }`).
      const pCount = p.count;
      const expectedMean = total / (parent.starts.length * pCount);
      if (p.size !== 0 && (!Number.isFinite(p.size) || Math.abs(p.size - expectedMean) > 1e-9)) {
        return undefined;
      }
      const totalSub = parent.starts.length * pCount;
      const starts = new Int32Array(totalSub);
      const ends = new Int32Array(totalSub);
      const values: string[] = new Array(totalSub);
      const domainValues = Array.from({ length: pCount }, (_, idx) => String(idx + 1));
      let outIdx = 0;
      let bucketMax = 1;
      for (let j = 0; j < parent.starts.length; j++) {
        const pStart = parent.starts[j];
        const pLen = parent.ends[j] - pStart;
        if (pLen % pCount !== 0) return undefined;
        const subLen = pLen / pCount;
        if (subLen < 1) return undefined;
        if (subLen > bucketMax) bucketMax = subLen;
        for (let c = 0; c < pCount; c++) {
          starts[outIdx] = pStart + c * subLen;
          ends[outIdx] = pStart + (c + 1) * subLen;
          values[outIdx] = domainValues[c];
          outIdx++;
        }
      }
      const entry: IntervalAnalyzedPartition = {
        kind: 'intervals',
        partition: p,
        index: i,
        key: p.key,
        ...(p.per ? { parentKey: p.per } : {}),
        ancestorKeys,
        scopeKeys,
        count: pCount,
        starts,
        ends,
        values,
        domainValues,
        uniformValueTotal: true,
        bucketMax,
      };
      analyzed.push(entry);
      byKey.set(p.key, entry);
      continue;
    }

    // Uneven `sizes` partition (`!p.per` or `p.per` set).
    // Note: synthetic in-memory fixtures may carry `0`-sized entries (`{ east: 4, empty: 0, west: 6 }`); skip 0-length
    // intervals in `[starts, ends]` so `findIntervalIndex` always lands on a positive-length interval.
    const rawEntries = Object.entries(p.sizes);
    if (rawEntries.length === 0) return undefined;
    let sum = 0;
    let positiveCount = 0;
    let maxEntry = 1;
    let minEntry = Infinity;
    const domainValues: string[] = [];
    for (const [k, v] of rawEntries) {
      if (!k || !Number.isSafeInteger(v) || v < 0) return undefined;
      domainValues.push(k);
      sum += v;
      if (v > 0) {
        positiveCount++;
        if (v > maxEntry) maxEntry = v;
      }
      if (v < minEntry) minEntry = v;
    }
    if (sum <= 0 || positiveCount === 0) return undefined;
    const uniformValueTotal = minEntry === maxEntry;

    if (!parent) {
      if (sum !== total) return undefined;
      const starts = new Int32Array(positiveCount);
      const ends = new Int32Array(positiveCount);
      const values: string[] = new Array(positiveCount);
      const singleIntervalByValue = new Map<string, number>();
      let cursor = 0;
      let outIdx = 0;
      for (const [k, v] of rawEntries) {
        if (v === 0) continue;
        starts[outIdx] = cursor;
        cursor += v;
        ends[outIdx] = cursor;
        values[outIdx] = k;
        singleIntervalByValue.set(k, outIdx);
        outIdx++;
      }
      const entry: IntervalAnalyzedPartition = {
        kind: 'intervals',
        partition: p,
        index: i,
        key: p.key,
        ancestorKeys,
        scopeKeys,
        count: rawEntries.length,
        starts,
        ends,
        values,
        domainValues,
        singleIntervalByValue,
        uniformValueTotal,
        bucketMax: maxEntry,
      };
      analyzed.push(entry);
      byKey.set(p.key, entry);
    } else if (parent.kind === 'equal') {
      if (sum !== parent.stride) return undefined;
      const parentCount = total / parent.stride;
      const totalSub = parentCount * positiveCount;
      const starts = new Int32Array(totalSub);
      const ends = new Int32Array(totalSub);
      const values: string[] = new Array(totalSub);
      let outIdx = 0;
      for (let m = 0; m < parentCount; m++) {
        let cursor = m * parent.stride;
        for (const [k, v] of rawEntries) {
          if (v === 0) continue;
          starts[outIdx] = cursor;
          cursor += v;
          ends[outIdx] = cursor;
          values[outIdx] = k;
          outIdx++;
        }
      }
      const entry: IntervalAnalyzedPartition = {
        kind: 'intervals',
        partition: p,
        index: i,
        key: p.key,
        parentKey: p.per,
        ancestorKeys,
        scopeKeys,
        count: rawEntries.length,
        starts,
        ends,
        values,
        domainValues,
        uniformValueTotal,
        bucketMax: maxEntry,
      };
      analyzed.push(entry);
      byKey.set(p.key, entry);
    } else {
      for (let j = 0; j < parent.starts.length; j++) {
        if (parent.ends[j] - parent.starts[j] !== sum) return undefined;
      }
      const totalSub = parent.starts.length * positiveCount;
      const starts = new Int32Array(totalSub);
      const ends = new Int32Array(totalSub);
      const values: string[] = new Array(totalSub);
      let outIdx = 0;
      for (let j = 0; j < parent.starts.length; j++) {
        let cursor = parent.starts[j];
        for (const [k, v] of rawEntries) {
          if (v === 0) continue;
          starts[outIdx] = cursor;
          cursor += v;
          ends[outIdx] = cursor;
          values[outIdx] = k;
          outIdx++;
        }
      }
      const entry: IntervalAnalyzedPartition = {
        kind: 'intervals',
        partition: p,
        index: i,
        key: p.key,
        parentKey: p.per,
        ancestorKeys,
        scopeKeys,
        count: rawEntries.length,
        starts,
        ends,
        values,
        domainValues,
        uniformValueTotal,
        bucketMax: maxEntry,
      };
      analyzed.push(entry);
      byKey.set(p.key, entry);
    }
  }

  const allEqual = analyzed.every((p) => p.kind === 'equal');
  const leafLayout = buildLeafLayout(total, analyzed, hasChildren);

  const valueAt = (partKey: string, memberIdx: number): string | undefined => {
    const p = byKey.get(partKey);
    if (!p || memberIdx < 0 || memberIdx >= total) return undefined;
    if (p.kind === 'equal') {
      return String((Math.floor(memberIdx / p.stride) % p.count) + 1);
    }
    const idx = findIntervalIndex(p.starts, memberIdx);
    return p.values[idx];
  };

  const indexAt = (partKey: string, memberIdx: number): number | undefined => {
    const p = byKey.get(partKey);
    if (!p || memberIdx < 0 || memberIdx >= total) return undefined;
    if (p.kind === 'equal') {
      return (memberIdx % p.stride) + 1;
    }
    const idx = findIntervalIndex(p.starts, memberIdx);
    return memberIdx - p.starts[idx] + 1;
  };

  const leafPositionAt = (memberIdx: number): { setIndex: number; setDeviceIndex: number } => {
    if (leafLayout.kind === 'uniform') {
      return {
        setIndex: Math.floor(memberIdx / leafLayout.leafSize) + 1,
        setDeviceIndex: (memberIdx % leafLayout.leafSize) + 1,
      };
    }
    if (leafLayout.kind === 'periodic') {
      const q = Math.floor(memberIdx / leafLayout.period);
      const r = memberIdx % leafLayout.period;
      const idx = findIntervalIndex(leafLayout.cutsInPeriod, r);
      return {
        setIndex: q * leafLayout.cutsInPeriod.length + idx + 1,
        setDeviceIndex: r - leafLayout.cutsInPeriod[idx] + 1,
      };
    }
    const idx = findIntervalIndex(leafLayout.starts, memberIdx);
    return {
      setIndex: idx + 1,
      setDeviceIndex: memberIdx - leafLayout.starts[idx] + 1,
    };
  };

  const coordAt = (memberIdx: number): MemberPartitionCoord => {
    const { setIndex, setDeviceIndex } = leafPositionAt(memberIdx);
    const partitionValues: Record<string, string> = {};
    const partitionIndices: Record<string, number> = {};
    for (let i = 0; i < analyzed.length; i++) {
      const p = analyzed[i];
      if (p.kind === 'equal') {
        partitionValues[p.key] = String((Math.floor(memberIdx / p.stride) % p.count) + 1);
        partitionIndices[p.key] = (memberIdx % p.stride) + 1;
      } else {
        const j = findIntervalIndex(p.starts, memberIdx);
        partitionValues[p.key] = p.values[j];
        partitionIndices[p.key] = memberIdx - p.starts[j] + 1;
      }
    }
    return {
      deviceIndex: memberIdx + 1,
      setIndex,
      setDeviceIndex,
      partitionValues,
      partitionIndices,
    };
  };

  const areOnSingleChain = (keys: readonly string[]): boolean => {
    const unique: AnalyzedPartition[] = [];
    const seen = new Set<string>();
    for (const k of keys) {
      if (seen.has(k)) continue;
      const p = byKey.get(k);
      if (!p) return false;
      seen.add(k);
      unique.push(p);
    }
    if (unique.length <= 1) return true;
    unique.sort((a, b) => a.scopeKeys.length - b.scopeKeys.length);
    for (let i = 0; i < unique.length - 1; i++) {
      const anc = unique[i];
      const desc = unique[i + 1];
      if (!desc.ancestorKeys.includes(anc.key)) return false;
    }
    return true;
  };

  const flatNestsCache = new Map<string, boolean>();
  const flatNestsInside = (outerKey: string, innerKey: string): boolean => {
    if (outerKey === innerKey) return false;
    const cacheKey = `${outerKey}\u0000${innerKey}`;
    const cached = flatNestsCache.get(cacheKey);
    if (cached !== undefined) return cached;

    const compute = (): boolean => {
      const outer = byKey.get(outerKey);
      const inner = byKey.get(innerKey);
      if (!outer || !inner) return false;
      if (areOnSingleChain([outerKey, innerKey])) return false;
      // Flat nesting requires `outer` and `inner` to split the same parent scope (both whole-group roots, or same parent).
      if ((outer.parentKey ?? '') !== (inner.parentKey ?? '')) return false;

      if (outer.kind === 'equal' && inner.kind === 'equal') {
        return outer.stride >= inner.stride && outer.stride % inner.stride === 0;
      }
      if (outer.kind === 'intervals' && inner.kind === 'equal') {
        for (let i = 0; i < outer.ends.length; i++) {
          const len = outer.ends[i] - outer.starts[i];
          if (len < inner.stride || outer.ends[i] % inner.stride !== 0) return false;
        }
        return true;
      }
      if (outer.kind === 'equal' && inner.kind === 'intervals') {
        const nOuter = total / outer.stride;
        for (let i = 1; i <= nOuter; i++) {
          if (!hasBoundaryCut(inner.ends, i * outer.stride)) return false;
        }
        return true;
      }
      if (outer.kind === 'intervals' && inner.kind === 'intervals') {
        for (let i = 0; i < outer.ends.length; i++) {
          if (!hasBoundaryCut(inner.ends, outer.ends[i])) return false;
        }
        return true;
      }
      return false;
    };

    const res = compute();
    flatNestsCache.set(cacheKey, res);
    return res;
  };

  const canNestInDiagram = (outerKey: string, innerKey: string): boolean => {
    if (outerKey === innerKey) return false;
    if (!byKey.has(outerKey) || !byKey.has(innerKey)) return false;
    return areOnSingleChain([outerKey, innerKey]) || flatNestsInside(outerKey, innerKey);
  };

  const resolveSingleOuterSpan = (outer: AnalyzedPartition, outerVal: string): [number, number] | undefined => {
    if (outer.kind === 'equal') {
      if (!/^\d+$/.test(outerVal)) return undefined;
      const idx = Number(outerVal) - 1;
      if (!Number.isSafeInteger(idx) || idx < 0 || idx >= outer.count) return undefined;
      // Within the first parent period `[0, outer.period)`, `outer = outerVal` sits at `[idx * stride, (idx + 1) * stride)`.
      const start = idx * outer.stride;
      return [start, start + outer.stride];
    }
    if (outer.singleIntervalByValue) {
      const idx = outer.singleIntervalByValue.get(outerVal);
      if (idx === undefined) return undefined;
      return [outer.starts[idx], outer.ends[idx]];
    }
    const idx = outer.values.indexOf(outerVal);
    if (idx < 0) return undefined;
    return [outer.starts[idx], outer.ends[idx]];
  };

  const nestedInnerValues = (outerKey: string, outerVal: string, innerKey: string): NestedFlatSpan | undefined => {
    if (!flatNestsInside(outerKey, innerKey)) return undefined;
    const outer = byKey.get(outerKey)!;
    const inner = byKey.get(innerKey)!;
    const span = resolveSingleOuterSpan(outer, outerVal);
    if (!span) return undefined;
    const [aStart, aEnd] = span;

    if (inner.kind === 'equal') {
      const relStart = aStart % inner.period;
      const firstIdx = Math.floor(relStart / inner.stride);
      const count = (aEnd - aStart) / inner.stride;
      return {
        rangeStart: firstIdx + 1,
        rangeEnd: firstIdx + count,
      };
    }

    const iStart = findIntervalIndex(inner.starts, aStart);
    const iEndExcl = findIntervalIndex(inner.starts, aEnd - 1) + 1;
    return {
      values: inner.values.slice(iStart, iEndExcl),
    };
  };

  const isValidValueForPartition = (p: AnalyzedPartition, val: string): boolean => {
    if (p.kind === 'equal') {
      if (!/^\d+$/.test(val)) return false;
      const n = Number(val);
      return Number.isSafeInteger(n) && n >= 1 && n <= p.count && String(n) === val;
    }
    return p.partition.sizes ? Object.hasOwn(p.partition.sizes, val) : p.domainValues.includes(val);
  };

  const countMatchingSubset = (coords: Readonly<Record<string, string>>): number => {
    const entries = Object.entries(coords);
    if (entries.length === 0) return total;
    const keys = entries.map(([k]) => k);
    for (const [k, v] of entries) {
      const p = byKey.get(k);
      if (!p || !isValidValueForPartition(p, v)) return 0;
    }

    // Fast O(1) path on equal-sized chains (handles 131k+ topologies in O(1)).
    if (allEqual && areOnSingleChain(keys)) {
      let div = 1;
      for (const k of keys) {
        div *= byKey.get(k)!.count;
      }
      return total / div;
    }

    // Fast O(1) path for 2-level nested flat splits (`su > rack`).
    if (entries.length === 2) {
      const [[k1, v1], [k2, v2]] = entries;
      const pair = flatNestsInside(k1, k2)
        ? ([k1, v1, k2, v2] as const)
        : flatNestsInside(k2, k1)
          ? ([k2, v2, k1, v1] as const)
          : undefined;
      if (pair) {
        const [ok, ov, ik, iv] = pair;
        const innerSpan = nestedInnerValues(ok, ov, ik);
        if (!innerSpan) return 0;
        const inside =
          innerSpan.rangeStart !== undefined && innerSpan.rangeEnd !== undefined
            ? /^\d+$/.test(iv) &&
              Number(iv) >= innerSpan.rangeStart &&
              Number(iv) <= innerSpan.rangeEnd &&
              String(Number(iv)) === iv
            : innerSpan.values?.includes(iv) ?? false;
        if (!inside) return 0;
        const outerP = byKey.get(ok)!;
        const innerP = byKey.get(ik)!;
        // Number of parent repetitions across the whole group (`1` when both are whole-group roots).
        const parentReps = outerP.parentKey ? countMatchingSubset({}) / (outerP.kind === 'equal' ? outerP.period : total) : 1;
        if (innerP.kind === 'equal') {
          return innerP.stride * parentReps;
        }
        if (innerP.singleIntervalByValue) {
          const j = innerP.singleIntervalByValue.get(iv);
          return j === undefined ? 0 : innerP.ends[j] - innerP.starts[j];
        }
      }
    }

    // Exact single-key count on a root `intervals` partition (`sizes` without `per`).
    if (entries.length === 1) {
      const [k, v] = entries[0];
      const p = byKey.get(k)!;
      if (p.kind === 'intervals' && p.singleIntervalByValue) {
        const j = p.singleIntervalByValue.get(v);
        return j === undefined ? 0 : p.ends[j] - p.starts[j];
      }
    }

    // General exact summation over leaf sets (`explicit`, `periodic`, or `uniform`).
    if (leafLayout.kind === 'explicit') {
      let sum = 0;
      for (let s = 0; s < leafLayout.starts.length; s++) {
        const m = leafLayout.starts[s];
        let match = true;
        for (let e = 0; e < entries.length; e++) {
          if (valueAt(entries[e][0], m) !== entries[e][1]) {
            match = false;
            break;
          }
        }
        if (match) sum += leafLayout.ends[s] - m;
      }
      return sum;
    }

    const step = leafLayout.kind === 'uniform' ? leafLayout.leafSize : 1;
    let sum = 0;
    for (let m = 0; m < total; m += step) {
      let match = true;
      for (let e = 0; e < entries.length; e++) {
        if (valueAt(entries[e][0], m) !== entries[e][1]) {
          match = false;
          break;
        }
      }
      if (match) sum += step;
    }
    return sum;
  };

  const nthMatchingSingleKey = (key: string, val: string, z: number): number | undefined => {
    const p = byKey.get(key);
    if (!p || !isValidValueForPartition(p, val)) return undefined;
    if (p.kind === 'equal') {
      const idx = Number(val) - 1;
      const totalMatches = (total / p.period) * p.stride;
      if (z >= totalMatches) return undefined;
      const periodRep = Math.floor(z / p.stride);
      const offset = z % p.stride;
      return periodRep * p.period + idx * p.stride + offset;
    }
    if (p.singleIntervalByValue) {
      const j = p.singleIntervalByValue.get(val);
      if (j === undefined) return undefined;
      const start = p.starts[j];
      const len = p.ends[j] - start;
      return z < len ? start + z : undefined;
    }
    let rem = z;
    for (let j = 0; j < p.starts.length; j++) {
      if (p.values[j] !== val) continue;
      const len = p.ends[j] - p.starts[j];
      if (rem < len) return p.starts[j] + rem;
      rem -= len;
    }
    return undefined;
  };

  const nthMatchingMember = (coords: Readonly<Record<string, string>>, ordinal: number): number | undefined => {
    if (!Number.isSafeInteger(ordinal) || ordinal < 1) return undefined;
    const z = ordinal - 1;
    const entries = Object.entries(coords);
    if (entries.length === 0) {
      return z < total ? z : undefined;
    }
    for (const [k, v] of entries) {
      const p = byKey.get(k);
      if (!p || !isValidValueForPartition(p, v)) return undefined;
    }

    if (entries.length === 1) {
      const [[k0, v0]] = entries;
      return nthMatchingSingleKey(k0, v0, z);
    }

    if (entries.length === 2) {
      const [[k1, v1], [k2, v2]] = entries;
      const p1 = byKey.get(k1)!;
      const p2 = byKey.get(k2)!;
      if (p1.kind === 'equal' && p2.kind === 'equal' && areOnSingleChain([k1, k2])) {
        const [coarse, vCoarse, fine, vFine] =
          p1.scopeKeys.length < p2.scopeKeys.length
            ? ([p1, v1, p2, v2] as const)
            : ([p2, v2, p1, v1] as const);
        const idxCoarse = Number(vCoarse) - 1;
        const idxFine = Number(vFine) - 1;
        const innerPeriodsPerCoarse = coarse.stride / fine.period;
        const membersPerCoarse = innerPeriodsPerCoarse * fine.stride;
        const totalMatches = (total / coarse.period) * membersPerCoarse;
        if (z >= totalMatches) return undefined;
        const coarseRep = Math.floor(z / membersPerCoarse);
        const remInCoarse = z % membersPerCoarse;
        const finePeriodRep = Math.floor(remInCoarse / fine.stride);
        const offsetInFine = remInCoarse % fine.stride;
        return (
          coarseRep * coarse.period +
          idxCoarse * coarse.stride +
          finePeriodRep * fine.period +
          idxFine * fine.stride +
          offsetInFine
        );
      }

      const flatPair = flatNestsInside(k1, k2)
        ? ([k1, v1, k2, v2] as const)
        : flatNestsInside(k2, k1)
          ? ([k2, v2, k1, v1] as const)
          : undefined;
      if (flatPair) {
        const [ok, ov, ik, iv] = flatPair;
        const innerSpan = nestedInnerValues(ok, ov, ik);
        if (!innerSpan) return undefined;
        const inside =
          innerSpan.rangeStart !== undefined && innerSpan.rangeEnd !== undefined
            ? /^\d+$/.test(iv) &&
              Number(iv) >= innerSpan.rangeStart &&
              Number(iv) <= innerSpan.rangeEnd &&
              String(Number(iv)) === iv
            : innerSpan.values?.includes(iv) ?? false;
        if (!inside) return undefined;
        return nthMatchingSingleKey(ik, iv, z);
      }
    }

    if (leafLayout.kind === 'explicit') {
      let rem = z;
      for (let s = 0; s < leafLayout.starts.length; s++) {
        const m = leafLayout.starts[s];
        let match = true;
        for (let e = 0; e < entries.length; e++) {
          if (valueAt(entries[e][0], m) !== entries[e][1]) {
            match = false;
            break;
          }
        }
        if (!match) continue;
        const len = leafLayout.ends[s] - m;
        if (rem < len) return m + rem;
        rem -= len;
      }
      return undefined;
    }

    if (leafLayout.kind === 'periodic') {
      const { period, cutsInPeriod } = leafLayout;
      const reps = total / period;
      let rem = z;
      for (let q = 0; q < reps; q++) {
        const base = q * period;
        for (let c = 0; c < cutsInPeriod.length; c++) {
          const cStart = cutsInPeriod[c];
          const cEnd = c + 1 < cutsInPeriod.length ? cutsInPeriod[c + 1] : period;
          const m = base + cStart;
          let match = true;
          for (let e = 0; e < entries.length; e++) {
            if (valueAt(entries[e][0], m) !== entries[e][1]) {
              match = false;
              break;
            }
          }
          if (!match) continue;
          const len = cEnd - cStart;
          if (rem < len) return m + rem;
          rem -= len;
        }
      }
      return undefined;
    }

    const step = leafLayout.leafSize;
    let rem = z;
    for (let m = 0; m < total; m += step) {
      let match = true;
      for (let e = 0; e < entries.length; e++) {
        if (valueAt(entries[e][0], m) !== entries[e][1]) {
          match = false;
          break;
        }
      }
      if (!match) continue;
      if (rem < step) return m + rem;
      rem -= step;
    }
    return undefined;
  };

  return {
    total,
    partitions: analyzed,
    byKey,
    allEqual,
    leafLayout,
    setCount: leafLayout.setCount,
    maxSetDeviceIndex: leafLayout.maxSetDeviceIndex,
    valueAt,
    indexAt,
    leafPositionAt,
    coordAt,
    areOnSingleChain,
    flatNestsInside,
    canNestInDiagram,
    nestedInnerValues,
    countMatchingSubset,
    nthMatchingMember,
  };
}

/**
 * Memoized partition-forest analyzer shared across `virtual.ts`, `devices.ts`, `expand.ts`, `diagram.ts`, `slice.ts`,
 * `hardware.ts`, and `from-topo.ts`. Returns `undefined` when `group.count` or any partition is invalid.
 */
export function analyzeGroupPartitions(group: PartitionGroupInput): GroupPartitionModel | undefined {
  const existing = modelCache.get(group);
  if (existing && matchesCache(group, existing)) {
    return existing.model;
  }
  const model = buildGroupPartitionModelUncached(group);
  modelCache.set(group, {
    count: group.count,
    partRefs: [...group.partitions],
    snapshots: group.partitions.map((p) => ({
      key: p.key,
      count: p.count,
      size: p.size,
      per: p.per,
      sizes: p.sizes,
      invalid: p.invalid,
    })),
    model,
  });
  return model;
}
