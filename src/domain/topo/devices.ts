import type { Partition, Problem, VGroup, VirtualTopo } from './virtual';

export const DEFAULT_ID_FORMAT = '{group.id}-{device.index}';

const MAX_PAD_WIDTH = 256;
const TOKEN_NAME_RE = /^[\w.-]+$/;
const WIDTH_SPEC_RE = /^\d+$/;
const DIGITS_ONLY_RE = /^\d+$/;

export type DeviceGroupInput = VGroup & {
  idFormat?: string;
};

export interface TopoContextInput extends Pick<VirtualTopo, 'name'> {
  dc?: { id?: string };
}

export interface DeviceTopoInput extends TopoContextInput {
  groups: readonly DeviceGroupInput[];
}

export interface TopoDevice {
  id: string;
  groupId: string;
  role: string;
  deviceIndex: number;
  setIndex: number;
  setDeviceIndex: number;
  partitionValues: Record<string, string>;
  partitionIndices: Record<string, number>;
}

export interface DeviceIdContext {
  dcId?: string;
  topologyId?: string;
  groupId: string;
  role: string;
  deviceIndex: number;
  setIndex: number;
  setDeviceIndex: number;
  partitionValues: Readonly<Record<string, string>>;
  partitionIndices: Readonly<Record<string, number>>;
}

export interface IdVariableHint {
  token: string;
  description: string;
  example: string;
}

export interface IdPreview {
  first?: string;
  last?: string;
  count: number;
}

type TemplateSegment =
  | { kind: 'literal'; text: string }
  | { kind: 'token'; raw: string; name: string; width?: number }
  | { kind: 'invalid'; raw: string; reason: string };

interface LeafCoord {
  deviceIndex: number;
  setIndex: number;
  setDeviceIndex: number;
  partitionValues: Record<string, string>;
  partitionIndices: Record<string, number>;
}

interface ValidatedPartitions {
  byKey: Map<string, Partition>;
  derivedSizes: Map<string, number>;
  scopeKeysByPartition: Map<string, string[]>;
}

interface GroupLayoutSummary {
  valid: boolean;
  count: number;
  setCount: number;
  maxSetDeviceIndex: number;
  bucketMax: Map<string, number>;
  first?: LeafCoord;
  last?: LeafCoord;
  byKey: Map<string, Partition>;
  scopeKeysByPartition: Map<string, string[]>;
}

function hasOwn(record: Readonly<Record<string, unknown>>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function resolveDcId(topo?: TopoContextInput): string {
  const dcId = topo?.dc?.id;
  if (dcId !== undefined && dcId.trim().length > 0) return dcId;
  return topo?.name ?? '';
}

function effectiveIdFormat(idFormat: string | undefined): string {
  return idFormat !== undefined && idFormat.trim().length > 0 ? idFormat : DEFAULT_ID_FORMAT;
}

function isDeviceIdContext(value: unknown): value is DeviceIdContext {
  return typeof value === 'object' && value !== null && 'groupId' in value && 'deviceIndex' in value;
}

function parseIdTemplate(template: string): TemplateSegment[] {
  const segments: TemplateSegment[] = [];
  let cursor = 0;

  while (cursor < template.length) {
    const nextOpen = template.indexOf('{', cursor);
    const nextClose = template.indexOf('}', cursor);

    if (nextClose !== -1 && (nextOpen === -1 || nextClose < nextOpen)) {
      if (nextClose > cursor) {
        segments.push({ kind: 'literal', text: template.slice(cursor, nextClose) });
      }
      segments.push({
        kind: 'invalid',
        raw: '}',
        reason: `has unmatched "}"`,
      });
      cursor = nextClose + 1;
      continue;
    }

    if (nextOpen === -1) {
      segments.push({ kind: 'literal', text: template.slice(cursor) });
      break;
    }

    if (nextOpen > cursor) {
      segments.push({ kind: 'literal', text: template.slice(cursor, nextOpen) });
    }

    const closeIdx = template.indexOf('}', nextOpen + 1);
    const nestedOpen = template.indexOf('{', nextOpen + 1);

    if (closeIdx === -1) {
      segments.push({
        kind: 'invalid',
        raw: template.slice(nextOpen),
        reason: `has unclosed "{"`,
      });
      break;
    }

    if (nestedOpen !== -1 && nestedOpen < closeIdx) {
      segments.push({
        kind: 'invalid',
        raw: template.slice(nextOpen, nestedOpen),
        reason: `has unclosed "{"`,
      });
      cursor = nestedOpen;
      continue;
    }

    const raw = template.slice(nextOpen, closeIdx + 1);
    const inner = template.slice(nextOpen + 1, closeIdx);
    cursor = closeIdx + 1;

    if (inner.trim().length === 0) {
      segments.push({
        kind: 'invalid',
        raw,
        reason: `has empty "{}" placeholder`,
      });
      continue;
    }

    const colonIdx = inner.indexOf(':');
    if (colonIdx === -1) {
      if (!TOKEN_NAME_RE.test(inner)) {
        segments.push({
          kind: 'invalid',
          raw,
          reason: `has malformed placeholder "${raw}"`,
        });
      } else {
        segments.push({ kind: 'token', raw, name: inner });
      }
      continue;
    }

    const name = inner.slice(0, colonIdx);
    const widthSpec = inner.slice(colonIdx + 1);
    if (name.length === 0 || !TOKEN_NAME_RE.test(name)) {
      segments.push({
        kind: 'invalid',
        raw,
        reason: `has malformed placeholder "${raw}"`,
      });
      continue;
    }

    const parsedWidth = WIDTH_SPEC_RE.test(widthSpec) ? Number(widthSpec) : NaN;
    if (!Number.isSafeInteger(parsedWidth) || parsedWidth < 1 || parsedWidth > MAX_PAD_WIDTH) {
      segments.push({
        kind: 'invalid',
        raw,
        reason: `has invalid :width specifier ":${widthSpec}" in "${raw}" (expected a positive integer)`,
      });
      continue;
    }

    segments.push({ kind: 'token', raw, name, width: parsedWidth });
  }

  return segments;
}

function partitionCount(p: Partition): number {
  return p.sizes ? Object.keys(p.sizes).length : p.count;
}

function hasPerCycle(partitions: readonly Partition[], byKey: ReadonlyMap<string, Partition>): boolean {
  const state = new Map<string, 'visiting' | 'done'>();

  const visit = (key: string): boolean => {
    const cur = state.get(key);
    if (cur === 'visiting') return true;
    if (cur === 'done') return false;
    state.set(key, 'visiting');
    const part = byKey.get(key);
    for (const dep of part?.per ?? []) {
      if (!byKey.has(dep) || visit(dep)) return true;
    }
    state.set(key, 'done');
    return false;
  };

  for (const p of partitions) {
    if (visit(p.key)) return true;
  }
  return false;
}

function transitivePerKeys(p: Partition, byKey: ReadonlyMap<string, Partition>): string[] {
  const ordered: string[] = [];
  const seen = new Set<string>();
  const collect = (part: Partition): void => {
    for (const depKey of part.per ?? []) {
      const dep = byKey.get(depKey);
      if (!dep || seen.has(depKey)) continue;
      collect(dep);
      if (!seen.has(depKey)) {
        seen.add(depKey);
        ordered.push(depKey);
      }
    }
  };
  collect(p);
  return ordered;
}

function derivedEqualSize(
  totalCount: number,
  p: Partition,
  byKey: ReadonlyMap<string, Partition>,
  deps: readonly string[] = p.per ?? [],
): number | undefined {
  if (!Number.isInteger(p.count) || p.count < 1) return undefined;
  let outer = 1;
  for (const k of deps) {
    const dep = byKey.get(k);
    if (!dep) return undefined;
    const depCount = partitionCount(dep);
    if (!Number.isInteger(depCount) || depCount < 1) return undefined;
    outer *= depCount;
  }
  const size = totalCount / outer / p.count;
  return Number.isInteger(size) && size >= 1 ? size : undefined;
}

function validatePartitions(total: number, partitions: readonly Partition[]): ValidatedPartitions | undefined {
  const byKey = new Map<string, Partition>();
  for (const p of partitions) {
    if (!p.key || byKey.has(p.key)) return undefined;
    byKey.set(p.key, p);
  }
  if (hasPerCycle(partitions, byKey)) return undefined;

  const derivedSizes = new Map<string, number>();
  for (const p of partitions) {
    if (p.sizes) {
      const entries = Object.entries(p.sizes);
      if (entries.length === 0) return undefined;
      let sum = 0;
      for (const [k, v] of entries) {
        if (!k || !Number.isInteger(v) || v < 0) return undefined;
        sum += v;
      }
      let outer = 1;
      for (const depKey of p.per ?? []) {
        const dep = byKey.get(depKey);
        if (!dep) return undefined;
        const depCount = partitionCount(dep);
        if (!Number.isInteger(depCount) || depCount < 1) return undefined;
        outer *= depCount;
      }
      const expectedSum = total / outer;
      if (!Number.isInteger(expectedSum) || sum !== expectedSum) return undefined;
    } else {
      const directDerived = derivedEqualSize(total, p, byKey, p.per ?? []);
      const transDerived = derivedEqualSize(total, p, byKey, transitivePerKeys(p, byKey));
      const derived = transDerived ?? directDerived;
      if (derived === undefined || directDerived === undefined) return undefined;
      if (p.size !== 0 && (!Number.isInteger(p.size) || (p.size !== directDerived && p.size !== transDerived))) {
        return undefined;
      }
      derivedSizes.set(p.key, transDerived ?? directDerived);
    }
  }

  const scopeKeysByPartition = new Map<string, string[]>(
    partitions.map((p) => [p.key, [...transitivePerKeys(p, byKey), p.key]]),
  );
  return { byKey, derivedSizes, scopeKeysByPartition };
}

function makeStepSizeFn(
  total: number,
  byKey: ReadonlyMap<string, Partition>,
  derivedSizes: ReadonlyMap<string, number>,
): (p: Partition, value: string, outerKey: string | undefined, outerSize: number) => number {
  return (p: Partition, value: string, outerKey: string | undefined, outerSize: number): number => {
    if (!outerKey) {
      if (p.sizes) return hasOwn(p.sizes, value) ? p.sizes[value] : 0;
      return p.per?.length ? outerSize / p.count : (derivedSizes.get(p.key) ?? 0);
    }
    if (p.sizes) {
      const rawVal = hasOwn(p.sizes, value) ? p.sizes[value] : 0;
      if (p.per?.length) {
        let outer = 1;
        for (const depKey of transitivePerKeys(p, byKey)) {
          const dep = byKey.get(depKey);
          if (dep) outer *= partitionCount(dep);
        }
        const perScopeTotal = total / outer;
        return perScopeTotal > 0 ? (outerSize * rawVal) / perScopeTotal : NaN;
      }
      return (outerSize * rawVal) / total;
    }
    return p.count > 0 ? outerSize / p.count : NaN;
  };
}

/**
 * Computes exact partition ranges (`setCount`, `maxSetDeviceIndex`, `bucketMax`) and `first`/`last` leaf coordinates
 * in `O(|partitions|)` for equal-sized partitions (and `O(#leafSets × |partitions|)` for uneven `sizes`) without
 * materializing `group.count` `LeafCoord` or `TopoDevice` objects.
 */
function analyzeGroupLayout(group: Pick<VGroup, 'count' | 'partitions'>): GroupLayoutSummary {
  const emptyByKey = new Map<string, Partition>();
  for (const p of group.partitions) {
    if (p.key && !emptyByKey.has(p.key)) emptyByKey.set(p.key, p);
  }
  const invalid: GroupLayoutSummary = {
    valid: false,
    count: 0,
    setCount: 1,
    maxSetDeviceIndex: 1,
    bucketMax: new Map(),
    byKey: emptyByKey,
    scopeKeysByPartition: new Map(),
  };

  const total = group.count;
  if (!Number.isInteger(total) || total <= 0) return invalid;

  const partitions = group.partitions;
  if (partitions.length === 0) {
    return {
      valid: true,
      count: total,
      setCount: 1,
      maxSetDeviceIndex: total,
      bucketMax: new Map(),
      first: {
        deviceIndex: 1,
        setIndex: 1,
        setDeviceIndex: 1,
        partitionValues: {},
        partitionIndices: {},
      },
      last: {
        deviceIndex: total,
        setIndex: 1,
        setDeviceIndex: total,
        partitionValues: {},
        partitionIndices: {},
      },
      byKey: emptyByKey,
      scopeKeysByPartition: new Map(),
    };
  }

  const validated = validatePartitions(total, partitions);
  if (!validated) return invalid;
  const { byKey, derivedSizes, scopeKeysByPartition } = validated;
  const stepSize = makeStepSizeFn(total, byKey, derivedSizes);

  // Fast O(|partitions|) exact path when all partitions are equal-sized (`!p.sizes`).
  if (partitions.every((p) => !p.sizes)) {
    let curSize = total;
    let outerKey: string | undefined;
    for (const p of partitions) {
      const nextSize = stepSize(p, '1', outerKey, curSize);
      if (!Number.isInteger(nextSize) || nextSize < 1 || nextSize * p.count !== curSize) {
        return invalid;
      }
      curSize = nextSize;
      outerKey = p.key;
    }

    const leafSize = curSize;
    const setCount = total / leafSize;
    const bucketMax = new Map<string, number>();
    const firstValues: Record<string, string> = {};
    const firstIndices: Record<string, number> = {};
    const lastValues: Record<string, string> = {};
    const lastIndices: Record<string, number> = {};

    for (const p of partitions) {
      const scopeKeys = scopeKeysByPartition.get(p.key) ?? [p.key];
      let scopeProd = 1;
      for (const k of scopeKeys) {
        const dep = byKey.get(k);
        if (dep) scopeProd *= dep.count;
      }
      const bMax = total / scopeProd;
      bucketMax.set(p.key, bMax);
      firstValues[p.key] = '1';
      firstIndices[p.key] = 1;
      lastValues[p.key] = String(p.count);
      lastIndices[p.key] = bMax;
    }

    return {
      valid: true,
      count: total,
      setCount,
      maxSetDeviceIndex: leafSize,
      bucketMax,
      first: {
        deviceIndex: 1,
        setIndex: 1,
        setDeviceIndex: 1,
        partitionValues: firstValues,
        partitionIndices: firstIndices,
      },
      last: {
        deviceIndex: total,
        setIndex: setCount,
        setDeviceIndex: leafSize,
        partitionValues: lastValues,
        partitionIndices: lastIndices,
      },
      byKey,
      scopeKeysByPartition,
    };
  }

  // Uneven `sizes` path: recurse over leaf sets, advancing counters by `currentSize` in O(1) per leaf set.
  let deviceIndex = 0;
  let setIndex = 0;
  let maxSetDeviceIndex = 1;
  let valid = true;
  let first: LeafCoord | undefined;
  let last: LeafCoord | undefined;
  const counters = new Map<string, number>();
  const bucketMax = new Map<string, number>();

  const walkSummary = (
    level: number,
    outerKey: string | undefined,
    currentSize: number,
    values: Record<string, string>,
  ): void => {
    if (!valid) return;
    if (level === partitions.length) {
      if (!Number.isInteger(currentSize) || currentSize < 0) {
        valid = false;
        return;
      }
      if (currentSize === 0) return;
      setIndex += 1;
      if (currentSize > maxSetDeviceIndex) maxSetDeviceIndex = currentSize;

      const firstIndices: Record<string, number> = {};
      const lastIndices: Record<string, number> = {};
      for (const p of partitions) {
        const scopeKeys = scopeKeysByPartition.get(p.key) ?? [p.key];
        const scopeParts = scopeKeys.map((k) => `${k}=${values[k] ?? ''}`);
        const bucketKey = `${p.key}\u0000${scopeParts.join('\u0000')}`;
        const prev = counters.get(bucketKey) ?? 0;
        const end = prev + currentSize;
        counters.set(bucketKey, end);
        firstIndices[p.key] = prev + 1;
        lastIndices[p.key] = end;
        if (end > (bucketMax.get(p.key) ?? 0)) {
          bucketMax.set(p.key, end);
        }
      }

      if (!first) {
        first = {
          deviceIndex: deviceIndex + 1,
          setIndex,
          setDeviceIndex: 1,
          partitionValues: { ...values },
          partitionIndices: firstIndices,
        };
      }
      last = {
        deviceIndex: deviceIndex + currentSize,
        setIndex,
        setDeviceIndex: currentSize,
        partitionValues: { ...values },
        partitionIndices: lastIndices,
      };
      deviceIndex += currentSize;
      return;
    }

    const p = partitions[level];
    const keys = p.sizes
      ? Object.keys(p.sizes)
      : Array.from({ length: p.count }, (_, idx) => String(idx + 1));

    let sliceSum = 0;
    for (const val of keys) {
      const nextSize = stepSize(p, val, outerKey, currentSize);
      if (!Number.isInteger(nextSize) || nextSize < 0) {
        valid = false;
        return;
      }
      sliceSum += nextSize;
      walkSummary(level + 1, p.key, nextSize, { ...values, [p.key]: val });
      if (!valid) return;
    }
    if (sliceSum !== currentSize) {
      valid = false;
    }
  };

  walkSummary(0, undefined, total, {});
  if (!valid || deviceIndex !== total || !first || !last) return invalid;

  return {
    valid: true,
    count: total,
    setCount: setIndex,
    maxSetDeviceIndex,
    bucketMax,
    first,
    last,
    byKey,
    scopeKeysByPartition,
  };
}

/**
 * Decomposes `group.count` devices top-down across `group.partitions` in declaration order,
 * matching `diagram.ts:setSize` for equal `count`, uneven `sizes` in key order, and nested `per` keys.
 * Returns `[]` cleanly when `count` or partition sizes are non-positive or non-integer.
 */
function decomposeGroup(group: Pick<VGroup, 'count' | 'partitions'>): LeafCoord[] {
  const total = group.count;
  if (!Number.isInteger(total) || total <= 0) return [];

  const partitions = group.partitions;
  if (partitions.length === 0) {
    return Array.from({ length: total }, (_, idx) => ({
      deviceIndex: idx + 1,
      setIndex: 1,
      setDeviceIndex: idx + 1,
      partitionValues: {},
      partitionIndices: {},
    }));
  }

  const validated = validatePartitions(total, partitions);
  if (!validated) return [];
  const { byKey, derivedSizes, scopeKeysByPartition } = validated;
  const stepSize = makeStepSizeFn(total, byKey, derivedSizes);

  const rawCoords: Omit<LeafCoord, 'partitionIndices'>[] = [];
  let deviceIndex = 0;
  let setIndex = 0;
  let valid = true;

  const walk = (level: number, outerKey: string | undefined, currentSize: number, values: Record<string, string>): void => {
    if (!valid) return;
    if (level === partitions.length) {
      if (!Number.isInteger(currentSize) || currentSize < 0) {
        valid = false;
        return;
      }
      if (currentSize === 0) return;
      setIndex += 1;
      for (let pos = 1; pos <= currentSize; pos += 1) {
        deviceIndex += 1;
        rawCoords.push({
          deviceIndex,
          setIndex,
          setDeviceIndex: pos,
          partitionValues: { ...values },
        });
      }
      return;
    }

    const p = partitions[level];
    const keys = p.sizes
      ? Object.keys(p.sizes)
      : Array.from({ length: p.count }, (_, idx) => String(idx + 1));

    let sliceSum = 0;
    for (const val of keys) {
      const nextSize = stepSize(p, val, outerKey, currentSize);
      if (!Number.isInteger(nextSize) || nextSize < 0) {
        valid = false;
        return;
      }
      sliceSum += nextSize;
      walk(level + 1, p.key, nextSize, { ...values, [p.key]: val });
      if (!valid) return;
    }
    if (sliceSum !== currentSize) {
      valid = false;
    }
  };

  walk(0, undefined, total, {});
  if (!valid || rawCoords.length !== total) return [];

  const counters = new Map<string, number>();
  return rawCoords.map((coord) => {
    const partitionIndices: Record<string, number> = {};
    for (const p of partitions) {
      const scopeKeys = scopeKeysByPartition.get(p.key) ?? [p.key];
      const scopeParts = scopeKeys.map((k) => `${k}=${coord.partitionValues[k] ?? ''}`);
      const bucketKey = `${p.key}\u0000${scopeParts.join('\u0000')}`;
      const next = (counters.get(bucketKey) ?? 0) + 1;
      counters.set(bucketKey, next);
      partitionIndices[p.key] = next;
    }
    return { ...coord, partitionIndices };
  });
}

function lookupTokenValue(name: string, ctx: DeviceIdContext, topo?: TopoContextInput): string | undefined {
  switch (name) {
    case 'dc.id':
      return ctx.dcId !== undefined ? ctx.dcId : resolveDcId(topo);
    case 'topology.id':
      return ctx.topologyId !== undefined ? ctx.topologyId : (topo?.name ?? '');
    case 'group.id':
      return ctx.groupId;
    case 'group.role':
      return ctx.role;
    case 'device.index':
      return String(ctx.deviceIndex);
    case 'set.index':
      return String(ctx.setIndex);
    case 'set.device.index':
      return String(ctx.setDeviceIndex);
    default: {
      if (hasOwn(ctx.partitionValues, name)) {
        return ctx.partitionValues[name];
      }
      if (name.endsWith('.index')) {
        const key = name.slice(0, -6);
        if (hasOwn(ctx.partitionIndices, key)) {
          return String(ctx.partitionIndices[key]);
        }
      }
      return undefined;
    }
  }
}

function renderParsedSegments(
  segments: readonly TemplateSegment[],
  ctx: DeviceIdContext,
  topo?: TopoContextInput,
): string {
  let out = '';
  for (const seg of segments) {
    if (seg.kind === 'literal') {
      out += seg.text;
    } else if (seg.kind === 'invalid') {
      out += seg.raw;
    } else {
      const resolved = lookupTokenValue(seg.name, ctx, topo);
      if (resolved === undefined) {
        out += seg.raw;
      } else {
        out += seg.width !== undefined ? resolved.padStart(seg.width, '0') : resolved;
      }
    }
  }
  return out;
}

export function formatDeviceId(
  template: string | undefined,
  device: DeviceIdContext,
  topo?: TopoContextInput,
): string;
export function formatDeviceId(
  device: DeviceIdContext,
  template?: string,
  topo?: TopoContextInput,
): string;
export function formatDeviceId(
  first: string | DeviceIdContext | undefined,
  second?: DeviceIdContext | string,
  topo?: TopoContextInput,
): string {
  let ctx: DeviceIdContext;
  let rawTemplate: string | undefined;
  if (isDeviceIdContext(first)) {
    ctx = first;
    rawTemplate = typeof second === 'string' ? second : undefined;
  } else {
    if (!isDeviceIdContext(second)) return '';
    ctx = second;
    rawTemplate = first;
  }

  const segments = parseIdTemplate(effectiveIdFormat(rawTemplate));
  return renderParsedSegments(segments, ctx, topo);
}

export function buildGroupDevices(group: DeviceGroupInput, topo: TopoContextInput = { name: '' }): TopoDevice[] {
  const coords = decomposeGroup(group);
  if (coords.length === 0) return [];

  const dcId = resolveDcId(topo);
  const topologyId = topo.name;
  const segments = parseIdTemplate(effectiveIdFormat(group.idFormat));

  return coords.map((coord) => {
    const id = renderParsedSegments(segments, {
      dcId,
      topologyId,
      groupId: group.name,
      role: group.role,
      deviceIndex: coord.deviceIndex,
      setIndex: coord.setIndex,
      setDeviceIndex: coord.setDeviceIndex,
      partitionValues: coord.partitionValues,
      partitionIndices: coord.partitionIndices,
    }, topo);

    return {
      id,
      groupId: group.name,
      role: group.role,
      deviceIndex: coord.deviceIndex,
      setIndex: coord.setIndex,
      setDeviceIndex: coord.setDeviceIndex,
      partitionValues: coord.partitionValues,
      partitionIndices: coord.partitionIndices,
    };
  });
}

export function buildTopoDevices(topo: DeviceTopoInput): TopoDevice[] {
  return topo.groups.flatMap((group) => buildGroupDevices(group, topo));
}

export function topoDeviceIdMap(topo: DeviceTopoInput): Map<string, string[]> {
  return new Map(topo.groups.map((group) => [group.name, buildGroupDevices(group, topo).map((d) => d.id)]));
}

/**
 * Compile an `O(|partitions|)` per-member device ID formatter (`memberIdx -> string`) for `group` without allocating
 * `group.count` `LeafCoord` / `TopoDevice` objects on equal-sized partitions; falls back to `${group.name}-${memberIdx + 1}`
 * when partitions are invalid, out of range, or render empty (matching `expandTopoConnections`).
 */
export function createGroupDeviceIdFormatter(
  group: DeviceGroupInput,
  topo: TopoContextInput = { name: '' },
): (memberIdx: number) => string {
  const total = group.count;
  const fallback = (memberIdx: number): string => `${group.name}-${memberIdx + 1}`;
  if (!Number.isInteger(total) || total <= 0) return fallback;

  const dcId = resolveDcId(topo);
  const topologyId = topo.name;
  const segments = parseIdTemplate(effectiveIdFormat(group.idFormat));
  const partitions = group.partitions;

  if (partitions.length === 0) {
    const emptyRecord: Readonly<Record<string, never>> = {};
    return (memberIdx: number): string => {
      if (memberIdx < 0 || memberIdx >= total) return fallback(memberIdx);
      const oneBased = memberIdx + 1;
      const rendered = renderParsedSegments(
        segments,
        {
          dcId,
          topologyId,
          groupId: group.name,
          role: group.role,
          deviceIndex: oneBased,
          setIndex: 1,
          setDeviceIndex: oneBased,
          partitionValues: emptyRecord,
          partitionIndices: emptyRecord,
        },
        topo,
      );
      return rendered || fallback(memberIdx);
    };
  }

  const validated = validatePartitions(total, partitions);
  if (!validated) return fallback;

  if (partitions.every((p) => !p.sizes)) {
    const { byKey, derivedSizes, scopeKeysByPartition } = validated;
    const stepSize = makeStepSizeFn(total, byKey, derivedSizes);
    const k = partitions.length;
    const strides = new Int32Array(k);
    const counts = new Int32Array(k);
    let curSize = total;
    let outerKey: string | undefined;
    for (let d = 0; d < k; d++) {
      const p = partitions[d];
      const nextSize = stepSize(p, '1', outerKey, curSize);
      if (!Number.isInteger(nextSize) || nextSize < 1 || nextSize * p.count !== curSize) {
        return fallback;
      }
      strides[d] = nextSize;
      counts[d] = p.count;
      curSize = nextSize;
      outerKey = p.key;
    }
    const leafSize = curSize;
    const freeDimsByPart: Int32Array[] = partitions.map((p) => {
      const scope = new Set(scopeKeysByPartition.get(p.key) ?? [p.key]);
      const free: number[] = [];
      for (let m = 0; m < k; m++) {
        if (!scope.has(partitions[m].key)) free.push(m);
      }
      return Int32Array.from(free);
    });

    const valIdxScratch = new Int32Array(k);
    return (memberIdx: number): string => {
      if (memberIdx < 0 || memberIdx >= total) return fallback(memberIdx);
      const posInLeaf = memberIdx % leafSize;
      const setIndex = Math.floor(memberIdx / leafSize) + 1;
      const setDeviceIndex = posInLeaf + 1;
      for (let d = 0; d < k; d++) {
        valIdxScratch[d] = Math.floor(memberIdx / strides[d]) % counts[d];
      }

      let out = '';
      for (const seg of segments) {
        if (seg.kind === 'literal') {
          out += seg.text;
        } else if (seg.kind === 'invalid') {
          out += seg.raw;
        } else {
          let resolved: string | undefined;
          switch (seg.name) {
            case 'dc.id':
              resolved = dcId;
              break;
            case 'topology.id':
              resolved = topologyId;
              break;
            case 'group.id':
              resolved = group.name;
              break;
            case 'group.role':
              resolved = group.role;
              break;
            case 'device.index':
              resolved = String(memberIdx + 1);
              break;
            case 'set.index':
              resolved = String(setIndex);
              break;
            case 'set.device.index':
              resolved = String(setDeviceIndex);
              break;
            default: {
              const pPos = partitions.findIndex((p) => p.key === seg.name);
              if (pPos >= 0) {
                resolved = String(valIdxScratch[pPos] + 1);
              } else if (seg.name.endsWith('.index')) {
                const baseKey = seg.name.slice(0, -6);
                const idxPos = partitions.findIndex((p) => p.key === baseKey);
                if (idxPos >= 0) {
                  const freeDims = freeDimsByPart[idxPos];
                  let rank = 0;
                  for (let f = 0; f < freeDims.length; f++) {
                    const dim = freeDims[f];
                    rank = rank * counts[dim] + valIdxScratch[dim];
                  }
                  rank = rank * leafSize + posInLeaf;
                  resolved = String(rank + 1);
                }
              }
              break;
            }
          }
          if (resolved === undefined) {
            out += seg.raw;
          } else {
            out += seg.width !== undefined ? resolved.padStart(seg.width, '0') : resolved;
          }
        }
      }
      return out || fallback(memberIdx);
    };
  }

  const coords = decomposeGroup(group);
  if (coords.length === 0) return fallback;
  return (memberIdx: number): string => {
    const coord = coords[memberIdx];
    if (!coord) return fallback(memberIdx);
    const rendered = renderParsedSegments(
      segments,
      {
        dcId,
        topologyId,
        groupId: group.name,
        role: group.role,
        deviceIndex: coord.deviceIndex,
        setIndex: coord.setIndex,
        setDeviceIndex: coord.setDeviceIndex,
        partitionValues: coord.partitionValues,
        partitionIndices: coord.partitionIndices,
      },
      topo,
    );
    return rendered || fallback(memberIdx);
  };
}

/** Format a single 0-based `memberIdx` device ID in `group` without building the full `TopoDevice[]` list. */
export function formatGroupDeviceId(
  group: DeviceGroupInput,
  topo: TopoContextInput | undefined,
  memberIdx: number,
): string {
  return createGroupDeviceIdFormatter(group, topo)(memberIdx);
}

function formatRangeExample(max: number): string {
  if (!Number.isInteger(max) || max <= 1) return '1';
  return `1..${max}`;
}

export function supportedIdVariables(
  group: Pick<VGroup, 'name' | 'role' | 'count' | 'partitions'>,
  topo?: TopoContextInput,
): IdVariableHint[] {
  const dcExample = resolveDcId(topo) || 'dc1';
  const topoExample = topo?.name || 'topology';
  const layout = analyzeGroupLayout(group);

  const setCount = layout.valid ? layout.setCount : 1;
  const maxSetDeviceIndex = layout.valid ? layout.maxSetDeviceIndex : 1;
  const byKey = layout.byKey;

  const hints: IdVariableHint[] = [
    { token: '{dc.id}', description: 'DC id', example: dcExample },
    { token: '{topology.id}', description: 'Topology id', example: topoExample },
    { token: '{group.id}', description: 'Group id', example: group.name || 'group' },
    { token: '{group.role}', description: 'Device role', example: group.role || 'device' },
    { token: '{device.index}', description: 'Device index in group', example: formatRangeExample(group.count) },
    { token: '{set.index}', description: 'Leaf partition set index', example: formatRangeExample(setCount) },
    { token: '{set.device.index}', description: 'Device index in leaf set', example: formatRangeExample(maxSetDeviceIndex) },
  ];

  for (const p of group.partitions) {
    if (!p.key) continue;
    let valueExample: string;
    if (p.sizes) {
      const keys = Object.keys(p.sizes);
      valueExample = keys.length === 0
        ? '1'
        : keys.length <= 3
          ? keys.join(', ')
          : `${keys[0]}, ${keys[1]}, …, ${keys[keys.length - 1]}`;
    } else {
      valueExample = formatRangeExample(p.count);
    }

    let bucketMax = 1;
    if (layout.valid) {
      bucketMax = layout.bucketMax.get(p.key) ?? 1;
    } else if (p.sizes) {
      bucketMax = Math.max(1, ...Object.values(p.sizes));
    } else {
      bucketMax = (p.size > 0 && Number.isInteger(p.size) ? p.size : derivedEqualSize(group.count, p, byKey)) ?? 1;
    }

    hints.push(
      {
        token: `{${p.key}}`,
        description: `Partition ${p.key} value`,
        example: valueExample,
      },
      {
        token: `{${p.key}.index}`,
        description: `Device index in ${p.key} set`,
        example: formatRangeExample(bucketMax),
      },
    );
  }

  return hints;
}

/**
 * Precomputes a group's `first` and `last` leaf coordinates once so live `id_format` keystroke previews evaluate
 * any candidate template in `O(|segments|)` with zero `TopoDevice` or `LeafCoord` allocations per keystroke.
 */
export function createGroupIdPreviewer(
  group: Pick<VGroup, 'name' | 'role' | 'count' | 'partitions'>,
  topo?: TopoContextInput,
): (idFormat?: string) => IdPreview {
  const layout = analyzeGroupLayout(group);
  if (!layout.valid || !layout.first || !layout.last) {
    const empty: IdPreview = { count: 0 };
    return () => empty;
  }
  const firstCoord = layout.first;
  const lastCoord = layout.last;
  const totalCount = layout.count;
  const dcId = resolveDcId(topo);
  const topologyId = topo?.name ?? '';
  const firstCtx: DeviceIdContext = {
    dcId,
    topologyId,
    groupId: group.name,
    role: group.role,
    deviceIndex: firstCoord.deviceIndex,
    setIndex: firstCoord.setIndex,
    setDeviceIndex: firstCoord.setDeviceIndex,
    partitionValues: firstCoord.partitionValues,
    partitionIndices: firstCoord.partitionIndices,
  };
  const lastCtx: DeviceIdContext = {
    dcId,
    topologyId,
    groupId: group.name,
    role: group.role,
    deviceIndex: lastCoord.deviceIndex,
    setIndex: lastCoord.setIndex,
    setDeviceIndex: lastCoord.setDeviceIndex,
    partitionValues: lastCoord.partitionValues,
    partitionIndices: lastCoord.partitionIndices,
  };
  return (idFormat?: string): IdPreview => {
    const segments = parseIdTemplate(effectiveIdFormat(idFormat));
    return {
      first: renderParsedSegments(segments, firstCtx, topo),
      last: renderParsedSegments(segments, lastCtx, topo),
      count: totalCount,
    };
  };
}

export function previewGroupIds(devices: readonly Pick<TopoDevice, 'id'>[]): IdPreview;
export function previewGroupIds(group: DeviceGroupInput, topo?: TopoContextInput): IdPreview;
export function previewGroupIds(
  firstArg: readonly Pick<TopoDevice, 'id'>[] | DeviceGroupInput,
  topo?: TopoContextInput,
): IdPreview {
  if (Array.isArray(firstArg)) {
    if (firstArg.length === 0) return { count: 0 };
    return {
      first: firstArg[0].id,
      last: firstArg[firstArg.length - 1].id,
      count: firstArg.length,
    };
  }
  const group = firstArg as DeviceGroupInput;
  return createGroupIdPreviewer(group, topo)(group.idFormat);
}

function allowedTokenNamesForGroup(group: Pick<VGroup, 'partitions'>): Set<string> {
  const names = new Set<string>([
    'dc.id',
    'topology.id',
    'group.id',
    'group.role',
    'device.index',
    'set.index',
    'set.device.index',
  ]);
  for (const p of group.partitions) {
    if (!p.key) continue;
    names.add(p.key);
    names.add(`${p.key}.index`);
  }
  return names;
}

interface VarTokenSpec {
  name: string;
  width?: number;
  digitsOnly: boolean;
  fixedLen: boolean;
}

interface SimplifiedTemplate {
  /** Literal segments interleaved with `vars` (`literals.length === vars.length + 1`). */
  literals: string[];
  vars: VarTokenSpec[];
  prefix: string;
  suffix: string;
  allDigits: boolean;
  nonDigitSignature: string;
}

function varTokenDomainInfo(
  name: string,
  width: number | undefined,
  layout: GroupLayoutSummary,
): { digitsOnly: boolean; fixedLen: boolean } {
  const numericInfo = (maxVal: number): { digitsOnly: boolean; fixedLen: boolean } => {
    const maxLen = String(Math.max(1, maxVal)).length;
    const fixedLen = width !== undefined ? maxLen <= width : maxVal <= 9;
    return { digitsOnly: true, fixedLen };
  };

  if (name === 'device.index') return numericInfo(layout.count);
  if (name === 'set.index') return numericInfo(layout.setCount);
  if (name === 'set.device.index') return numericInfo(layout.maxSetDeviceIndex);
  if (name.endsWith('.index')) {
    const pk = name.slice(0, -6);
    return numericInfo(layout.bucketMax.get(pk) ?? 1);
  }
  const p = layout.byKey.get(name);
  if (!p) return { digitsOnly: false, fixedLen: false };
  if (!p.sizes) return numericInfo(p.count);

  const activeKeys = Object.entries(p.sizes)
    .filter(([, sz]) => sz > 0)
    .map(([k]) => (width !== undefined ? k.padStart(width, '0') : k));
  if (activeKeys.length === 0) return { digitsOnly: true, fixedLen: true };
  const digitsOnly = activeKeys.every((k) => k.length > 0 && DIGITS_ONLY_RE.test(k));
  const firstLen = activeKeys[0].length;
  const fixedLen = activeKeys.every((k) => k.length === firstLen);
  return { digitsOnly, fixedLen };
}

function simplifyTemplateForGroup(
  segments: readonly TemplateSegment[],
  group: DeviceGroupInput,
  topo: TopoContextInput,
  layout: GroupLayoutSummary,
): SimplifiedTemplate {
  const dcVal = resolveDcId(topo);
  const topoVal = topo.name ?? '';
  const literals: string[] = [''];
  const vars: VarTokenSpec[] = [];

  const appendLiteral = (txt: string): void => {
    literals[literals.length - 1] += txt;
  };

  for (const seg of segments) {
    if (seg.kind === 'literal') {
      appendLiteral(seg.text);
      continue;
    }
    if (seg.kind !== 'token') continue;
    let constVal: string | undefined;
    if (seg.name === 'dc.id') constVal = dcVal;
    else if (seg.name === 'topology.id') constVal = topoVal;
    else if (seg.name === 'group.id') constVal = group.name;
    else if (seg.name === 'group.role') constVal = group.role;

    if (constVal !== undefined) {
      appendLiteral(seg.width !== undefined ? constVal.padStart(seg.width, '0') : constVal);
    } else {
      const dom = varTokenDomainInfo(seg.name, seg.width, layout);
      vars.push({ name: seg.name, width: seg.width, ...dom });
      literals.push('');
    }
  }

  const allDigits = vars.every((v) => v.digitsOnly);
  const nonDigitChunks = allDigits
    ? literals.flatMap((lit) => lit.match(/\D+/g) ?? [])
    : [];

  return {
    literals,
    vars,
    prefix: literals[0],
    suffix: literals[literals.length - 1],
    allDigits,
    nonDigitSignature: nonDigitChunks.join('\u0000'),
  };
}

function isGroupTemplateProvablyUnique(
  simplified: SimplifiedTemplate,
  group: DeviceGroupInput,
  layout: GroupLayoutSummary,
): boolean {
  if (!layout.valid || layout.count <= 1) return true;
  if (simplified.vars.length === 0) return false;

  // Condition U1: tuple -> rendered string is injective (no boundary shift between adjacent variable tokens).
  for (let i = 0; i < simplified.vars.length - 1; i += 1) {
    const v = simplified.vars[i];
    const between = simplified.literals[i + 1];
    const separated = v.fixedLen || (v.digitsOnly && between.length > 0 && /^\D/.test(between));
    if (!separated) return false;
  }

  // Condition U2: variable token set uniquely identifies every device in `group`.
  const tokenSet = new Set(simplified.vars.map((v) => v.name));
  if (tokenSet.has('device.index')) return true;
  if (tokenSet.has('set.index') && (layout.maxSetDeviceIndex <= 1 || tokenSet.has('set.device.index'))) {
    return true;
  }
  if (
    group.partitions.length > 0 &&
    group.partitions.every((p) => tokenSet.has(p.key)) &&
    (layout.maxSetDeviceIndex <= 1 || tokenSet.has('set.device.index'))
  ) {
    return true;
  }
  for (const p of group.partitions) {
    if (!tokenSet.has(`${p.key}.index`)) continue;
    const scopeKeys = layout.scopeKeysByPartition.get(p.key) ?? [p.key];
    if (scopeKeys.every((k) => tokenSet.has(k))) return true;
  }
  return false;
}

function canTemplatesCollide(a: SimplifiedTemplate, b: SimplifiedTemplate): boolean {
  if (a.vars.length === 0 && b.vars.length === 0) {
    return a.prefix === b.prefix;
  }
  const minPrefix = Math.min(a.prefix.length, b.prefix.length);
  if (a.prefix.slice(0, minPrefix) !== b.prefix.slice(0, minPrefix)) return false;

  const minSuffix = Math.min(a.suffix.length, b.suffix.length);
  if (minSuffix > 0 && a.suffix.slice(-minSuffix) !== b.suffix.slice(-minSuffix)) return false;

  if (a.allDigits && b.allDigits && a.nonDigitSignature !== b.nonDigitSignature) {
    return false;
  }
  return true;
}

export function deviceIdProblems(topo: DeviceTopoInput): Problem[] {
  const problems: Problem[] = [];
  const analyzedGroups: {
    group: DeviceGroupInput;
    layout: GroupLayoutSummary;
    simplified: SimplifiedTemplate;
    cachedUniqueIds?: Set<string>;
  }[] = [];

  for (const group of topo.groups) {
    const rawFormat = effectiveIdFormat(group.idFormat);
    const segments = parseIdTemplate(rawFormat);
    const allowed = allowedTokenNamesForGroup(group);
    const reportedUnknown = new Set<string>();
    let groupHasFormatError = false;

    for (const seg of segments) {
      if (seg.kind === 'invalid') {
        problems.push({ message: `group ${group.name}: id_format "${rawFormat}" ${seg.reason}` });
        groupHasFormatError = true;
      } else if (seg.kind === 'token' && !allowed.has(seg.name) && !reportedUnknown.has(seg.name)) {
        reportedUnknown.add(seg.name);
        problems.push({ message: `group ${group.name}: id_format "${rawFormat}" uses unknown variable "{${seg.name}}"` });
        groupHasFormatError = true;
      }
    }

    if (groupHasFormatError) continue;

    const layout = analyzeGroupLayout(group);
    if (!layout.valid || layout.count === 0) continue;

    const simplified = simplifyTemplateForGroup(segments, group, topo, layout);
    let cachedUniqueIds: Set<string> | undefined;

    if (simplified.vars.length === 0) {
      const constId = simplified.prefix;
      cachedUniqueIds = new Set([constId]);
      if (layout.count > 1) {
        problems.push({
          message: `group ${group.name}: duplicate device id "${constId}"`,
        });
      }
    } else if (!isGroupTemplateProvablyUnique(simplified, group, layout)) {
      const devices = buildGroupDevices(group, topo);
      const counts = new Map<string, number>();
      for (const dev of devices) {
        counts.set(dev.id, (counts.get(dev.id) ?? 0) + 1);
      }
      cachedUniqueIds = new Set(counts.keys());
      const intraDups = [...counts.entries()].filter(([, n]) => n > 1).map(([id]) => id);
      if (intraDups.length > 0) {
        const extra = intraDups.length > 1 ? ` (and ${intraDups.length - 1} more)` : '';
        problems.push({
          message: `group ${group.name}: duplicate device id "${intraDups[0]}"${extra}`,
        });
      }
    }

    analyzedGroups.push({ group, layout, simplified, cachedUniqueIds });
  }

  // Only materialize unique ID sets for groups whose literal prefixes/suffixes/non-digit skeletons can overlap.
  const needsCrossCheck = new Uint8Array(analyzedGroups.length);
  for (let i = 0; i < analyzedGroups.length; i += 1) {
    for (let j = i + 1; j < analyzedGroups.length; j += 1) {
      if (canTemplatesCollide(analyzedGroups[i].simplified, analyzedGroups[j].simplified)) {
        needsCrossCheck[i] = 1;
        needsCrossCheck[j] = 1;
      }
    }
  }

  const groupsById = new Map<string, string[]>();
  for (let i = 0; i < analyzedGroups.length; i += 1) {
    if (!needsCrossCheck[i]) continue;
    const entry = analyzedGroups[i];
    const uniqueInGroup =
      entry.cachedUniqueIds ?? new Set(buildGroupDevices(entry.group, topo).map((d) => d.id));
    for (const id of uniqueInGroup) {
      const owners = groupsById.get(id);
      if (owners) owners.push(entry.group.name);
      else groupsById.set(id, [entry.group.name]);
    }
  }

  const crossGroupBuckets = new Map<string, { groups: string[]; ids: string[] }>();
  for (const [id, owners] of groupsById) {
    if (owners.length < 2) continue;
    const key = owners.join('\u0000');
    const bucket = crossGroupBuckets.get(key);
    if (bucket) bucket.ids.push(id);
    else crossGroupBuckets.set(key, { groups: owners, ids: [id] });
  }

  for (const { groups, ids } of crossGroupBuckets.values()) {
    const extra = ids.length > 1 ? ` (and ${ids.length - 1} more)` : '';
    problems.push({
      message: `duplicate device id "${ids[0]}" across groups ${groups.join(', ')}${extra}`,
    });
  }

  return problems;
}
