import { analyzeGroupPartitions, type EqualAnalyzedPartition, type MemberPartitionCoord } from './partitions';
import type { Partition, Problem, VGroup } from './virtual';

export const DEFAULT_ID_FORMAT = '{group.id}-{device.index}';

const MAX_PAD_WIDTH = 256;
const TOKEN_NAME_RE = /^[\w.-]+$/;
const WIDTH_SPEC_RE = /^\d+$/;
const DIGITS_ONLY_RE = /^\d+$/;

export type DeviceGroupInput = VGroup & {
  idFormat?: string;
};

export interface TopoContextInput {
  id?: string;
  name?: string;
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

type LeafCoord = MemberPartitionCoord;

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

function resolveTopologyId(topo?: TopoContextInput): string {
  return topo?.id ?? '';
}

function resolveDcId(topo?: TopoContextInput): string {
  const dcId = topo?.dc?.id;
  if (dcId !== undefined && dcId.trim().length > 0) return dcId;
  return resolveTopologyId(topo);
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

/**
 * Computes exact partition ranges (`setCount`, `maxSetDeviceIndex`, `bucketMax`) and `first`/`last` leaf coordinates
 * via the shared partition-forest model (`analyzeGroupPartitions`) without materializing `group.count` `TopoDevice` objects.
 */
function analyzeGroupLayout(group: Pick<VGroup, 'count' | 'partitions'>): GroupLayoutSummary {
  const byKey = new Map<string, Partition>();
  for (const p of group.partitions) {
    if (p.key && !byKey.has(p.key)) byKey.set(p.key, p);
  }
  const model = analyzeGroupPartitions(group);
  if (!model) {
    return {
      valid: false,
      count: 0,
      setCount: 1,
      maxSetDeviceIndex: 1,
      bucketMax: new Map(),
      byKey,
      scopeKeysByPartition: new Map(),
    };
  }

  const bucketMax = new Map<string, number>();
  const scopeKeysByPartition = new Map<string, string[]>();
  for (const ap of model.partitions) {
    bucketMax.set(ap.key, ap.bucketMax);
    scopeKeysByPartition.set(ap.key, [...ap.scopeKeys]);
  }

  return {
    valid: true,
    count: model.total,
    setCount: model.setCount,
    maxSetDeviceIndex: model.maxSetDeviceIndex,
    bucketMax,
    first: model.coordAt(0),
    last: model.coordAt(model.total - 1),
    byKey,
    scopeKeysByPartition,
  };
}

/**
 * Decomposes `group.count` devices across `group.partitions` using the shared partition-forest model (`partitions.ts`).
 * Returns `[]` cleanly when `count` or partition sizes are non-positive or invalid.
 */
function decomposeGroup(group: Pick<VGroup, 'count' | 'partitions'>): LeafCoord[] {
  const model = analyzeGroupPartitions(group);
  if (!model) return [];
  return Array.from({ length: model.total }, (_, m) => model.coordAt(m));
}

function lookupTokenValue(name: string, ctx: DeviceIdContext, topo?: TopoContextInput): string | undefined {
  switch (name) {
    case 'dc.id':
      return ctx.dcId !== undefined ? ctx.dcId : resolveDcId(topo);
    case 'topology.id':
      return ctx.topologyId !== undefined ? ctx.topologyId : resolveTopologyId(topo);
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

export function buildGroupDevices(group: DeviceGroupInput, topo: TopoContextInput = {}): TopoDevice[] {
  const coords = decomposeGroup(group);
  if (coords.length === 0) return [];

  const dcId = resolveDcId(topo);
  const topologyId = resolveTopologyId(topo);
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
  topo: TopoContextInput = {},
): (memberIdx: number) => string {
  const total = group.count;
  const fallback = (memberIdx: number): string => `${group.name}-${memberIdx + 1}`;
  if (!Number.isInteger(total) || total <= 0) return fallback;

  const dcId = resolveDcId(topo);
  const topologyId = resolveTopologyId(topo);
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

  const model = analyzeGroupPartitions(group);
  if (!model) return fallback;

  if (model.allEqual && model.leafLayout.kind === 'uniform') {
    const equalParts = model.partitions as readonly EqualAnalyzedPartition[];
    const k = equalParts.length;
    const strides = new Int32Array(k);
    const counts = new Int32Array(k);
    for (let d = 0; d < k; d++) {
      strides[d] = equalParts[d].stride;
      counts[d] = equalParts[d].count;
    }
    const leafSize = model.leafLayout.leafSize;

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
                  resolved = String((memberIdx % strides[idxPos]) + 1);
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

  return (memberIdx: number): string => {
    if (memberIdx < 0 || memberIdx >= total) return fallback(memberIdx);
    const coord = model.coordAt(memberIdx);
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
  const topoExample = resolveTopologyId(topo) || 'topology';
  const layout = analyzeGroupLayout(group);

  const setCount = layout.valid ? layout.setCount : 1;
  const maxSetDeviceIndex = layout.valid ? layout.maxSetDeviceIndex : 1;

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

    let bucketMax: number;
    if (layout.valid) {
      bucketMax = layout.bucketMax.get(p.key) ?? 1;
    } else if (p.sizes) {
      bucketMax = Math.max(1, ...Object.values(p.sizes));
    } else {
      bucketMax = p.size > 0 && Number.isInteger(p.size) ? p.size : 1;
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
  const topologyId = resolveTopologyId(topo);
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
  const topoVal = resolveTopologyId(topo);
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
