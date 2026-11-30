import { keyVars, type VEnd, type VGroup, type VLink, type VirtualTopo } from './virtual';

/** One concrete member-to-member port pair expanded from a virtual topology link spec. */
export interface RawPortPair {
  readonly fromMemberIdx: number;
  readonly fromPoolPort: string;
  readonly toMemberIdx: number;
  readonly toPoolPort: string;
}

interface GroupMember {
  readonly memberIdx: number;
  readonly values: Readonly<Record<string, string>>;
  readonly indices: Readonly<Record<string, number>>;
}

/** Decompose `g.count` members across `g.partitions` into partition values and 1-based within-set indices. */
function decomposeGroupMembers(g: VGroup): GroupMember[] {
  if (!Number.isInteger(g.count) || g.count <= 0) return [];
  if (!g.partitions.length) {
    return Array.from({ length: g.count }, (_, memberIdx) => ({ memberIdx, values: {}, indices: {} }));
  }

  const rawValues: Record<string, string>[] = [];
  const walk = (depth: number, subCount: number, acc: Record<string, string>): boolean => {
    if (!Number.isInteger(subCount) || subCount < 0) return false;
    if (depth === g.partitions.length) {
      for (let i = 0; i < subCount; i++) rawValues.push({ ...acc });
      return true;
    }
    const p = g.partitions[depth];
    if (p.sizes) {
      const entries = Object.entries(p.sizes);
      const totalSizes = entries.reduce((sum, [, sz]) => sum + sz, 0);
      if (totalSizes <= 0 || totalSizes !== g.count) return false;
      for (const [val, sz] of entries) {
        const childCount = depth === 0 ? sz : (sz * subCount) / totalSizes;
        if (!walk(depth + 1, childCount, { ...acc, [p.key]: val })) return false;
      }
      return true;
    }
    if (!Number.isInteger(p.count) || p.count <= 0) return false;
    const childCount = subCount / p.count;
    for (let i = 1; i <= p.count; i++) {
      if (!walk(depth + 1, childCount, { ...acc, [p.key]: String(i) })) return false;
    }
    return true;
  };

  if (!walk(0, g.count, {}) || rawValues.length !== g.count) {
    return Array.from({ length: g.count }, (_, memberIdx) => ({ memberIdx, values: {}, indices: {} }));
  }

  const bucketCounts = new Map<string, number>();
  return rawValues.map((values, memberIdx) => {
    const indices: Record<string, number> = {};
    for (const p of g.partitions) {
      const scopeParts = p.per?.length ? p.per.map((pk) => values[pk] ?? '') : [];
      const bucketKey = `${p.key}\u0000${scopeParts.join('\u0000')}\u0000${values[p.key] ?? ''}`;
      const nextIdx = (bucketCounts.get(bucketKey) ?? 0) + 1;
      bucketCounts.set(bucketKey, nextIdx);
      indices[p.key] = nextIdx;
    }
    return { memberIdx, values, indices };
  });
}

function matchesFilterExpr(val: string, expr: string): boolean {
  return expr.split(',').some((rawPart) => {
    const part = rawPart.trim();
    if (!part) return false;
    const range = /^(\d+)-(\d+)$/.exec(part);
    if (range) {
      if (!/^\d+$/.test(val)) return false;
      const num = Number(val);
      return num >= Number(range[1]) && num <= Number(range[2]);
    }
    return part === val;
  });
}

function passesFilters(member: GroupMember, filters: Readonly<Record<string, string>>): boolean {
  for (const [k, expr] of Object.entries(filters)) {
    const val = k.endsWith('.index')
      ? (member.indices[k.slice(0, -6)] !== undefined ? String(member.indices[k.slice(0, -6)]) : undefined)
      : member.values[k];
    if (val === undefined || !matchesFilterExpr(val, expr)) return false;
  }
  return true;
}

function evaluateInstanceKey(member: GroupMember, keyTemplate: string): string | undefined {
  const vars = keyVars(keyTemplate);
  if (!vars.length) return undefined;
  let missing = false;
  const rendered = keyTemplate.replace(/\$\{([\w.-]+)\}/g, (_match, varName: string) => {
    if (varName.endsWith('.index')) {
      const idx = member.indices[varName.slice(0, -6)];
      if (idx === undefined) {
        missing = true;
        return '';
      }
      return String(idx);
    }
    const val = member.values[varName];
    if (val === undefined) {
      missing = true;
      return '';
    }
    return val;
  });
  return missing ? undefined : rendered;
}

function groupIntoInstances(members: readonly GroupMember[], end: VEnd): Map<string, GroupMember[]> {
  const filtered = members.filter((m) => passesFilters(m, end.filters));
  const instances = new Map<string, GroupMember[]>();
  if (!end.key) {
    if (filtered.length) instances.set('', filtered);
    return instances;
  }
  for (const m of filtered) {
    const k = evaluateInstanceKey(m, end.key);
    if (k === undefined) continue;
    const list = instances.get(k);
    if (list) list.push(m);
    else instances.set(k, [m]);
  }
  return instances;
}

function pairInstances(
  link: VLink,
  fromInstances: ReadonlyMap<string, GroupMember[]>,
  toInstances: ReadonlyMap<string, GroupMember[]>,
): [GroupMember[], GroupMember[]][] {
  const pairs: [GroupMember[], GroupMember[]][] = [];
  if (link.map.length > 0) {
    for (const entry of link.map) {
      const toDevs = link.to.key ? toInstances.get(entry.to) : toInstances.get('');
      if (!toDevs?.length) continue;
      for (const fromKey of entry.from) {
        const fromDevs = link.from.key ? fromInstances.get(fromKey) : fromInstances.get('');
        if (fromDevs?.length) pairs.push([fromDevs, toDevs]);
      }
    }
    return pairs;
  }

  if (link.from.key && link.to.key) {
    for (const [k, fromDevs] of fromInstances) {
      const toDevs = toInstances.get(k);
      if (fromDevs.length && toDevs?.length) pairs.push([fromDevs, toDevs]);
    }
    return pairs;
  }

  if (link.from.key && !link.to.key) {
    const allTo = toInstances.get('');
    if (!allTo?.length) return pairs;
    for (const [, fromDevs] of fromInstances) {
      if (fromDevs.length) pairs.push([fromDevs, allTo]);
    }
    return pairs;
  }

  const allFrom = fromInstances.get('');
  if (!allFrom?.length) return pairs;
  if (link.to.key) {
    if (link.pattern === 'round-robin') {
      for (const [, toDevs] of toInstances) {
        if (toDevs.length) pairs.push([allFrom, toDevs]);
      }
      return pairs;
    }
    const allTo = [...toInstances.values()].flat().sort((a, b) => a.memberIdx - b.memberIdx);
    if (allTo.length) pairs.push([allFrom, allTo]);
    return pairs;
  }
  const allTo = toInstances.get('');
  if (allTo?.length) pairs.push([allFrom, allTo]);
  return pairs;
}

/**
 * Expand `links` in `topo` order against `groups`, advancing per-device pool port cursors sequentially across links.
 */
export function expandVirtualLinks(
  groups: readonly VGroup[],
  links: readonly VLink[],
): Map<VLink, RawPortPair[]> {
  const groupByName = new Map(groups.map((g) => [g.name, g]));
  const membersByGroup = new Map(groups.map((g) => [g.name, decomposeGroupMembers(g)]));
  const portCursors = new Map<string, Map<string, number>[]>();
  for (const g of groups) {
    portCursors.set(
      g.name,
      Array.from({ length: Math.max(0, g.count) }, () => new Map<string, number>()),
    );
  }

  const nextPoolPort = (group: VGroup, memberIdx: number, pool: string): string => {
    const devCursors = portCursors.get(group.name)?.[memberIdx];
    const names = group.poolNames[pool] ?? [];
    if (!devCursors) return '';
    const at = devCursors.get(pool) ?? 0;
    devCursors.set(pool, at + 1);
    return at < names.length ? names[at] : '';
  };

  const out = new Map<VLink, RawPortPair[]>();

  for (const link of links) {
    const fromGroup = groupByName.get(link.from.group);
    const toGroup = groupByName.get(link.to.group);
    if (!fromGroup || !toGroup || link.perPair <= 0) {
      out.set(link, []);
      continue;
    }

    const fromMembers = membersByGroup.get(fromGroup.name) ?? [];
    const toMembers = membersByGroup.get(toGroup.name) ?? [];
    const fromInstances = groupIntoInstances(fromMembers, link.from);
    const toInstances = groupIntoInstances(toMembers, link.to);
    const instancePairs = pairInstances(link, fromInstances, toInstances);
    if (!instancePairs.length) {
      out.set(link, []);
      continue;
    }

    const sameGroup = fromGroup.name === toGroup.name;
    const linkPairs: RawPortPair[] = [];

    const emitPair = (fromDev: GroupMember, toDev: GroupMember): void => {
      for (let k = 0; k < link.perPair; k++) {
        linkPairs.push({
          fromMemberIdx: fromDev.memberIdx,
          fromPoolPort: nextPoolPort(fromGroup, fromDev.memberIdx, link.from.ports),
          toMemberIdx: toDev.memberIdx,
          toPoolPort: nextPoolPort(toGroup, toDev.memberIdx, link.to.ports),
        });
      }
    };

    const rrCursor = new Map<GroupMember[], number>();
    for (const [fromDevs, toDevs] of instancePairs) {
      if (!toDevs.length) continue;
      const sameInstance =
        sameGroup &&
        fromDevs.length === toDevs.length &&
        fromDevs.every((d, idx) => d.memberIdx === toDevs[idx].memberIdx);
      switch (link.pattern) {
        case 'mesh': {
          for (const fromDev of fromDevs) {
            for (const toDev of toDevs) {
              if (sameInstance && toDev.memberIdx <= fromDev.memberIdx) continue;
              if (sameGroup && toDev.memberIdx === fromDev.memberIdx) continue;
              emitPair(fromDev, toDev);
            }
          }
          break;
        }
        case 'round-robin': {
          if (sameInstance) {
            if (toDevs.length > 1) {
              for (let i = 0; i < fromDevs.length; i++) {
                emitPair(fromDevs[i], toDevs[(i + 1) % toDevs.length]);
              }
            }
          } else {
            let rrAt = rrCursor.get(toDevs) ?? 0;
            for (let i = 0; i < fromDevs.length; i++, rrAt++) {
              let peer = toDevs[rrAt % toDevs.length];
              if (sameGroup && peer.memberIdx === fromDevs[i].memberIdx && toDevs.length > 1) {
                peer = toDevs[(rrAt + 1) % toDevs.length];
              }
              emitPair(fromDevs[i], peer);
            }
            rrCursor.set(toDevs, rrAt);
          }
          break;
        }
        default: {
          const _exhaustive: never = link.pattern;
          void _exhaustive;
        }
      }
    }

    out.set(link, linkPairs);
  }

  return out;
}

/** Expand a single `link` in the context of `virtual` (preserving shared-pool cursor offsets from earlier links). */
export function expandVirtualLink(virtual: VirtualTopo, link: VLink): RawPortPair[] {
  if (virtual.links[link.index] === link) {
    return expandVirtualLinks(virtual.groups, virtual.links).get(link) ?? [];
  }
  const effectiveLinks =
    link.index >= 0 && link.index < virtual.links.length
      ? virtual.links.map((l, i) => (i === link.index ? link : l))
      : [link];
  return expandVirtualLinks(virtual.groups, effectiveLinks).get(link) ?? [];
}

/** Compact paired-instance member slice (`fromDevs` and `toDevs` 0-based member indices). */
export interface LinkInstanceSlice {
  readonly fromDevs: Int32Array;
  readonly toDevs: Int32Array;
  readonly sameInstance: boolean;
}

interface EqualPartitionAccessor {
  readonly total: number;
  readonly keys: readonly string[];
  readonly strides: Int32Array;
  readonly counts: Int32Array;
  readonly leafSize: number;
  readonly freeDimsByPart: readonly Int32Array[];
}

function tryBuildEqualPartitionAccessor(g: VGroup): EqualPartitionAccessor | undefined {
  if (!Number.isInteger(g.count) || g.count <= 0) return undefined;
  if (g.partitions.some((p) => !!p.sizes)) return undefined;
  const k = g.partitions.length;
  const strides = new Int32Array(k);
  const counts = new Int32Array(k);
  let subCount = g.count;
  for (let d = 0; d < k; d++) {
    const c = g.partitions[d].count;
    if (!Number.isInteger(c) || c <= 0 || subCount % c !== 0) return undefined;
    subCount = subCount / c;
    strides[d] = subCount;
    counts[d] = c;
  }
  const leafSize = subCount;
  const keys = g.partitions.map((p) => p.key);
  const freeDimsByPart = g.partitions.map((p) => {
    const scope = new Set<string>([...(p.per ?? []), p.key]);
    const free: number[] = [];
    for (let m = 0; m < k; m++) {
      if (!scope.has(keys[m])) free.push(m);
    }
    return Int32Array.from(free);
  });
  return { total: g.count, keys, strides, counts, leafSize, freeDimsByPart };
}

function groupIntoInstancesCompact(g: VGroup, end: VEnd): Map<string, Int32Array> {
  const out = new Map<string, Int32Array>();
  if (!Number.isInteger(g.count) || g.count <= 0) return out;

  const filterEntries = Object.entries(end.filters);
  if (filterEntries.length === 0 && !end.key) {
    const all = new Int32Array(g.count);
    for (let i = 0; i < g.count; i++) all[i] = i;
    out.set('', all);
    return out;
  }

  const acc = tryBuildEqualPartitionAccessor(g);
  if (acc) {
    const k = acc.keys.length;
    // Fast single-partition `${key}` bucketing with no filters (the standard rail/pod slice case):
    const singleKeyMatch = filterEntries.length === 0 && end.key ? /^\$\{([\w.-]+)\}$/.exec(end.key) : null;
    if (singleKeyMatch) {
      const varName = singleKeyMatch[1];
      const pIdx = acc.keys.indexOf(varName);
      if (pIdx >= 0) {
        const c = acc.counts[pIdx];
        const bucketLen = acc.total / c;
        const buckets: Int32Array[] = Array.from({ length: c }, () => new Int32Array(bucketLen));
        const fillPos = new Int32Array(c);
        const stride = acc.strides[pIdx];
        for (let m = 0; m < acc.total; m++) {
          const b = Math.floor(m / stride) % c;
          buckets[b][fillPos[b]++] = m;
        }
        for (let b = 0; b < c; b++) {
          out.set(String(b + 1), buckets[b]);
        }
        return out;
      }
    }

    const valIdxScratch = new Int32Array(k);
    const getCoordProp = (memberIdx: number, prop: string): string | undefined => {
      if (prop.endsWith('.index')) {
        const base = prop.slice(0, -6);
        const idxPos = acc.keys.indexOf(base);
        if (idxPos < 0) return undefined;
        const freeDims = acc.freeDimsByPart[idxPos];
        let rank = 0;
        for (let f = 0; f < freeDims.length; f++) {
          const dim = freeDims[f];
          rank = rank * acc.counts[dim] + valIdxScratch[dim];
        }
        rank = rank * acc.leafSize + (memberIdx % acc.leafSize);
        return String(rank + 1);
      }
      const pPos = acc.keys.indexOf(prop);
      return pPos >= 0 ? String(valIdxScratch[pPos] + 1) : undefined;
    };

    const vars = end.key ? keyVars(end.key) : [];
    const buckets = new Map<string, number[]>();
    for (let m = 0; m < acc.total; m++) {
      for (let d = 0; d < k; d++) {
        valIdxScratch[d] = Math.floor(m / acc.strides[d]) % acc.counts[d];
      }
      let ok = true;
      for (let f = 0; f < filterEntries.length; f++) {
        const [fk, expr] = filterEntries[f];
        const val = getCoordProp(m, fk);
        if (val === undefined || !matchesFilterExpr(val, expr)) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;

      let instKey = '';
      if (end.key) {
        if (!vars.length) continue;
        let missing = false;
        instKey = end.key.replace(/\$\{([\w.-]+)\}/g, (_match, varName: string) => {
          const v = getCoordProp(m, varName);
          if (v === undefined) {
            missing = true;
            return '';
          }
          return v;
        });
        if (missing) continue;
      }
      const list = buckets.get(instKey);
      if (list) list.push(m);
      else buckets.set(instKey, [m]);
    }
    for (const [instKey, list] of buckets) {
      out.set(instKey, Int32Array.from(list));
    }
    return out;
  }

  // Uneven `sizes` or invalid-partition fallback using exact `decomposeGroupMembers`:
  const members = decomposeGroupMembers(g);
  const raw = groupIntoInstances(members, end);
  for (const [instKey, list] of raw) {
    const arr = new Int32Array(list.length);
    for (let i = 0; i < list.length; i++) arr[i] = list[i].memberIdx;
    out.set(instKey, arr);
  }
  return out;
}

function pairInstancesCompact(
  link: VLink,
  fromInstances: ReadonlyMap<string, Int32Array>,
  toInstances: ReadonlyMap<string, Int32Array>,
): [Int32Array, Int32Array][] {
  const pairs: [Int32Array, Int32Array][] = [];
  if (link.map.length > 0) {
    for (const entry of link.map) {
      const toDevs = link.to.key ? toInstances.get(entry.to) : toInstances.get('');
      if (!toDevs?.length) continue;
      for (const fromKey of entry.from) {
        const fromDevs = link.from.key ? fromInstances.get(fromKey) : fromInstances.get('');
        if (fromDevs?.length) pairs.push([fromDevs, toDevs]);
      }
    }
    return pairs;
  }

  if (link.from.key && link.to.key) {
    for (const [k, fromDevs] of fromInstances) {
      const toDevs = toInstances.get(k);
      if (fromDevs.length && toDevs?.length) pairs.push([fromDevs, toDevs]);
    }
    return pairs;
  }

  if (link.from.key && !link.to.key) {
    const allTo = toInstances.get('');
    if (!allTo?.length) return pairs;
    for (const [, fromDevs] of fromInstances) {
      if (fromDevs.length) pairs.push([fromDevs, allTo]);
    }
    return pairs;
  }

  const allFrom = fromInstances.get('');
  if (!allFrom?.length) return pairs;
  if (link.to.key) {
    if (link.pattern === 'round-robin') {
      for (const [, toDevs] of toInstances) {
        if (toDevs.length) pairs.push([allFrom, toDevs]);
      }
      return pairs;
    }
    let totalTo = 0;
    for (const arr of toInstances.values()) totalTo += arr.length;
    if (totalTo > 0) {
      const merged = new Int32Array(totalTo);
      let off = 0;
      for (const arr of toInstances.values()) {
        merged.set(arr, off);
        off += arr.length;
      }
      merged.sort();
      pairs.push([allFrom, merged]);
    }
    return pairs;
  }
  const allTo = toInstances.get('');
  if (allTo?.length) pairs.push([allFrom, allTo]);
  return pairs;
}

/** Build compact `[fromDevs, toDevs]` `Int32Array` paired-instance slices for `link` without allocating `RawPortPair[]`. */
export function planLinkInstanceSlices(
  groupByName: ReadonlyMap<string, VGroup>,
  link: VLink,
): LinkInstanceSlice[] {
  const fromGroup = groupByName.get(link.from.group);
  const toGroup = groupByName.get(link.to.group);
  if (!fromGroup || !toGroup || link.perPair <= 0) return [];

  const fromInstances = groupIntoInstancesCompact(fromGroup, link.from);
  const toInstances = groupIntoInstancesCompact(toGroup, link.to);
  const paired = pairInstancesCompact(link, fromInstances, toInstances);
  if (!paired.length) return [];

  const sameGroup = fromGroup.name === toGroup.name;
  const slices: LinkInstanceSlice[] = [];
  for (const [fromDevs, toDevs] of paired) {
    if (!toDevs.length) continue;
    let sameInstance = false;
    if (sameGroup && fromDevs.length === toDevs.length) {
      sameInstance = true;
      for (let i = 0; i < fromDevs.length; i++) {
        if (fromDevs[i] !== toDevs[i]) {
          sameInstance = false;
          break;
        }
      }
    }
    slices.push({ fromDevs, toDevs, sameInstance });
  }
  return slices;
}

/** Exact number of logical connections generated by one `LinkInstanceSlice`. */
export function countSliceConnections(
  link: VLink,
  sameGroup: boolean,
  slice: LinkInstanceSlice,
): number {
  const { fromDevs, toDevs, sameInstance } = slice;
  if (!fromDevs.length || !toDevs.length || link.perPair <= 0) return 0;
  if (link.pattern === 'mesh') {
    if (sameInstance) {
      return ((fromDevs.length * (fromDevs.length - 1)) / 2) * link.perPair;
    }
    if (!sameGroup) {
      return fromDevs.length * toDevs.length * link.perPair;
    }
    let pairs = 0;
    for (let i = 0; i < fromDevs.length; i++) {
      const fm = fromDevs[i];
      for (let j = 0; j < toDevs.length; j++) {
        if (toDevs[j] !== fm) pairs += 1;
      }
    }
    return pairs * link.perPair;
  }
  if (sameInstance) {
    return toDevs.length > 1 ? fromDevs.length * link.perPair : 0;
  }
  if (!sameGroup || toDevs.length > 1) {
    return fromDevs.length * link.perPair;
  }
  // `sameGroup && toDevs.length === 1`: self-pair `peer === fromDevs[i]` still emits in `expandVirtualLinks`!
  return fromDevs.length * link.perPair;
}

/**
 * Fill flat typed arrays (`fromMembers`, `fromSlots`, `toMembers`, `toSlots` starting at `offset`) for one slice,
 * advancing `cursorA` / `cursorB` and `rrCursor` identically to `expandVirtualLinks`. Returns the next write offset.
 */
export function emitSliceIntoArrays(
  link: VLink,
  sameGroup: boolean,
  slice: LinkInstanceSlice,
  cursorA: Int32Array,
  cursorB: Int32Array,
  rrCursor: Map<Int32Array, number>,
  fromMembers: Int32Array,
  fromSlots: Int32Array,
  toMembers: Int32Array,
  toSlots: Int32Array,
  offset: number,
): number {
  const { fromDevs, toDevs, sameInstance } = slice;
  const perPair = link.perPair;
  let w = offset;

  const emitPair = (fm: number, tm: number): void => {
    for (let k = 0; k < perPair; k++) {
      fromMembers[w] = fm;
      fromSlots[w] = cursorA[fm]++;
      toMembers[w] = tm;
      toSlots[w] = cursorB[tm]++;
      w++;
    }
  };

  if (link.pattern === 'mesh') {
    for (let i = 0; i < fromDevs.length; i++) {
      const fm = fromDevs[i];
      for (let j = 0; j < toDevs.length; j++) {
        const tm = toDevs[j];
        if (sameInstance && tm <= fm) continue;
        if (sameGroup && tm === fm) continue;
        emitPair(fm, tm);
      }
    }
    return w;
  }

  if (sameInstance) {
    if (toDevs.length > 1) {
      for (let i = 0; i < fromDevs.length; i++) {
        emitPair(fromDevs[i], toDevs[(i + 1) % toDevs.length]);
      }
    }
    return w;
  }

  let rrAt = rrCursor.get(toDevs) ?? 0;
  for (let i = 0; i < fromDevs.length; i++, rrAt++) {
    let peer = toDevs[rrAt % toDevs.length];
    if (sameGroup && peer === fromDevs[i] && toDevs.length > 1) {
      peer = toDevs[(rrAt + 1) % toDevs.length];
    }
    emitPair(fromDevs[i], peer);
  }
  rrCursor.set(toDevs, rrAt);
  return w;
}
