import { computeRackMetrics, type RackMetrics } from '../design/metrics';
import { expandPlacements, isUnmountedPlacement, isUnmountedPlacementInstance, unitSystemProblem } from '../design/placement';
import { placedDevice } from '../design/sizing';
import type { Placement, RackDesign } from '../design/types';
import type { Library } from '../library/library';
import { FLOOR_TILE_MM, footprintTiles } from '../rack/side-elements';
import { rackRole } from '../rack/types';
import { estimateTopoBom } from '../topo/bom';
import { isItRackDesign, topoHardware } from '../topo/hardware';
import { isSelfInstanceLink, keyVars, type VEnd, type VGroup, type VirtualTopo, type VLink } from '../topo/virtual';
import { rackLabel } from './assign';
import { computeFloorPlan, type FloorPlan } from './floor-plan';
import { tileWidthOf, type DesignLookup } from './tiles';
import {
  LAYOUT_SCHEMA,
  type Aisle,
  type CableTray,
  type DcLayout,
  type Door,
  type RackAssignment,
  type Row,
} from './types';

export interface DcFloorplanSpec {
  id?: string;
  rowBlocks?: number;
  rowsPerBlock?: number;
  tilesPerRow?: number;
  rowPowerKw?: number;
}

export interface EffectiveDcFloorplanSpec {
  id?: string;
  rowBlocks: number;
  rowsPerBlock: number;
  tilesPerRow: number;
  rowPowerKw: number;
}

export type LabelMatchClause = Record<string, string | string[]>;

export interface SynthesizedDeviceLabelValue {
  value: string;
  match: LabelMatchClause | LabelMatchClause[];
}

export interface SynthesizedDeviceLabel {
  name: string;
  values: SynthesizedDeviceLabelValue[];
}

export interface SynthesizedMappingMember {
  select: Record<string, string>;
  set_keys?: Record<string, string>;
}

export interface SynthesizedMappingOrder {
  by: string;
  dir?: string;
}

export interface SynthesizedGroupMapping {
  group: string;
  members: SynthesizedMappingMember[];
  order?: SynthesizedMappingOrder[];
}

export interface GroupRackPlan {
  group: string;
  role: string;
  deviceType?: string;
  deviceCount: number;
  designId?: string;
  designName?: string;
  sharedDesign: boolean;
  coLocatedGroups: string[];
  slotsPerRack: number;
  rackCount: number;
  totalSlots: number;
  spareSlots: number;
  tileWidth: number;
}

export interface CableLengthStats {
  /** Weighted count of cross-rack physical cables (or logical links when a link has no cable media). */
  crossRackCables: number;
  /** Weighted count of co-located intra-rack cables (`rackA === rackB`). */
  inRackCables: number;
  /** Total physical routed length (m) summed across all cross-rack cables. */
  totalCrossRackLengthM: number;
  /** Weighted average physical length (m) across cross-rack cables (`0` when `crossRackCables === 0`). */
  averageCrossRackLengthM: number;
  minCrossRackLengthM: number;
  maxCrossRackLengthM: number;
}

export interface SynthesizeDcLayoutOptions {
  topo: VirtualTopo;
  rackDesigns: readonly RackDesign[];
  lib: Library;
  layoutId?: string;
  layoutName?: string;
  dcSpec?: DcFloorplanSpec;
  groupRackDesignOverrides?: Record<string, string>;
}

export interface SynthesizedDcLayoutResult {
  layout: DcLayout;
  effectiveDcSpec: EffectiveDcFloorplanSpec;
  groupPlans: GroupRackPlan[];
  deviceLabels: SynthesizedDeviceLabel[];
  mapping: SynthesizedGroupMapping[];
  cableStats: CableLengthStats;
  averageCableLengthM: number;
  warnings: string[];
}

const AISLE_WIDTH_MM = 1200;
const CROSS_AISLE_WIDTH_MM = 1800;
const AISLE_TRAY_WIDTH_MM = 600;
const FLOATING_TRAY_WIDTH_MM = 300;
const ROOM_PAD_X_MM = 3000;
const ROOM_PAD_Y_MM = 2000;
const DOOR_WIDTH_MM = 1200;
const CROSS_SLACK_M = 1;
const CROSS_ROUND_M = 0.5;
const EPS = 1e-9;

// ---------------------------------------------------------------------------
// 1. Tiering & Group -> RackDesign resolution
// ---------------------------------------------------------------------------

function computeGroupTiers(topo: VirtualTopo): Map<string, number> {
  const tier = new Map(topo.groups.map((g) => [g.name, 0]));
  for (let pass = 0; pass < topo.groups.length; pass++) {
    let changed = false;
    for (const l of topo.links) {
      if (l.from.group === l.to.group) continue;
      const tf = tier.get(l.from.group);
      const tt = tier.get(l.to.group);
      if (tf === undefined || tt === undefined) continue;
      if (tt < tf + 1) {
        tier.set(l.to.group, tf + 1);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return tier;
}

function tokenizeIdentifier(s: string): Set<string> {
  return new Set((s.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter(Boolean));
}

function roleSynonyms(role: string): string[] {
  const r = role.toLowerCase();
  if (r === 'tor') return ['tor', 't0'];
  if (r === 'leaf') return ['leaf'];
  if (r === 'spine') return ['spine'];
  if (r === 'server') return ['server', 'compute', 'gpu', 'srv', 'node'];
  return [r];
}

function rackMountedPlacementsOf(lib: Library, design: RackDesign, deviceType: string): Placement[] {
  return expandPlacements(lib, design)
    .filter((p) => p.mount.kind === 'rack' && !isUnmountedPlacementInstance(lib, design, p.id) && p.deviceId === deviceType)
    .sort((a, b) => (b.mount.kind === 'rack' ? b.mount.position : 0) - (a.mount.kind === 'rack' ? a.mount.position : 0));
}

function scoreCandidateDesign(
  lib: Library,
  group: VGroup,
  design: RackDesign,
  allGroupNames: ReadonlySet<string>,
  matchedProfileId?: string,
): number {
  let score = 0;
  const gName = group.name.toLowerCase();
  const gRole = group.role.toLowerCase();
  const abbr = design.abbr.trim().toLowerCase();
  const tokens = new Set([
    ...tokenizeIdentifier(design.id),
    ...tokenizeIdentifier(design.name),
    ...tokenizeIdentifier(design.abbr),
  ]);

  if (abbr === gName) score += 1000;
  if (tokens.has(gName)) score += 500;

  for (const otherName of allGroupNames) {
    if (otherName === gName) continue;
    if (abbr === otherName || tokens.has(otherName)) {
      score -= 400;
    }
  }

  if (abbr === gRole) score += 120;
  for (const syn of roleSynonyms(gRole)) {
    if (tokens.has(syn)) {
      score += 50;
      break;
    }
  }

  if (matchedProfileId && group.deviceType) {
    const matchingBreakout = design.placements.some(
      (p) =>
        p.mount.kind === 'rack' &&
        !isUnmountedPlacement(lib, design, p) &&
        p.deviceId === group.deviceType &&
        p.breakoutProfileId === matchedProfileId,
    );
    if (matchingBreakout) score += 25;
  }

  return score;
}

interface ResolvedGroupSlotSlice {
  group: VGroup;
  tier: number;
  uPositions: number[];
}

interface DesignBundle {
  design: RackDesign;
  metrics: RackMetrics;
  tileWidth: number;
  heightMm: number;
  needsCdu: boolean;
  needsPower: boolean;
  rackCount: number;
  groups: ResolvedGroupSlotSlice[];
}

function designNeedsLiquidCdu(lib: Library, design: RackDesign, metrics: RackMetrics): boolean {
  if (metrics.maxW <= 0) return false;
  if (metrics.coolingCapacityKw >= metrics.maxW / 1000 - EPS) return false;
  if (metrics.coolingCapacityKw > 0) return true;
  const tpl = lib.racks.get(design.templateId);
  if (tpl && (tpl.kind === 'mgx' || tpl.sideElements.some((e) => /manifold/i.test(e.id) || /manifold/i.test(e.name)))) {
    return true;
  }
  for (const p of design.placements) {
    if (isUnmountedPlacement(lib, design, p)) continue;
    if (p.deviceId === 'leak-tray' || /(^|-)lc(-|$)/i.test(p.deviceId)) return true;
    const dev = lib.devices.get(p.deviceId);
    if (dev && /liquid[- ]cooled/i.test(dev.name)) return true;
  }
  return false;
}

function designNeedsPowerSidecar(lib: Library, design: RackDesign, metrics: RackMetrics): boolean {
  if (metrics.maxW <= 0) return false;
  if (metrics.supplyCapacityW >= metrics.maxW - EPS) return false;
  let hasBusbarDevice = false;
  for (const p of design.placements) {
    if (isUnmountedPlacement(lib, design, p)) continue;
    const dev = placedDevice(lib, design, p);
    if (!dev || dev.power.maxW <= 0) continue;
    if (dev.psus?.inlet === 'Busbar') {
      hasBusbarDevice = true;
      break;
    }
  }
  return hasBusbarDevice;
}

/**
 * Allocates `totalSlots` across `groups` (already ordered high-tier to low-tier) so every group with `count > 0`
 * receives `>= 1` slot and `max_i ceil(count_i / slots_i)` is minimized.
 */
function allocateSharedSlots(groups: readonly VGroup[], totalSlots: number): number[] {
  const n = groups.length;
  if (n === 1) return [totalSlots];
  const alloc: number[] = groups.map((g) => (g.count > 0 ? 1 : 0));
  let used = alloc.reduce((a, b) => a + b, 0);
  if (used === 0) {
    alloc[0] = totalSlots;
    return alloc;
  }
  while (used < totalSlots) {
    let bestIdx = 0;
    let bestRacks = -1;
    let bestExact = -1;
    for (let i = 0; i < n; i++) {
      if (alloc[i] === 0) continue;
      const racks = Math.ceil(groups[i].count / alloc[i]);
      const exact = groups[i].count / alloc[i];
      if (racks > bestRacks || (racks === bestRacks && exact > bestExact)) {
        bestRacks = racks;
        bestExact = exact;
        bestIdx = i;
      }
    }
    alloc[bestIdx] += 1;
    used += 1;
  }
  return alloc;
}

// ---------------------------------------------------------------------------
// 2. Logical racks & compressed partition / link graph
// ---------------------------------------------------------------------------

interface LogicalRackGroupSlice {
  group: VGroup;
  memberStart: number;
  memberEnd: number;
  uAllAssigned: number[];
}

interface LogicalRack {
  idx: number;
  bundleIdx: number;
  design: RackDesign;
  tileWidth: number;
  heightMm: number;
  typicalW: number;
  maxW: number;
  needsCdu: boolean;
  needsPower: boolean;
  maxTier: number;
  minTier: number;
  slices: LogicalRackGroupSlice[];
  /** Primary pod cluster id (`-1` when unassigned or global hub). */
  podId: number;
  isGlobalHub: boolean;
}

interface MemberRun {
  rackIdx: number;
  memberStart: number;
  count: number;
  values: Readonly<Record<string, string>>;
  /** `indices[k]` of `memberStart`; subsequent members in the same run increment `indices[k]` by `+1`. */
  startIndices: Readonly<Record<string, number>>;
}

function buildGroupMemberRuns(
  group: VGroup,
  firstRackIdx: number,
  slotsPerRack: number,
): MemberRun[] {
  if (!Number.isInteger(group.count) || group.count <= 0 || slotsPerRack <= 0) return [];

  // Build partition blocks (contiguous members sharing identical `values`).
  interface PartBlock {
    count: number;
    values: Readonly<Record<string, string>>;
  }
  const blocks: PartBlock[] = [];
  if (!group.partitions.length) {
    blocks.push({ count: group.count, values: {} });
  } else {
    const walk = (depth: number, subCount: number, acc: Record<string, string>): boolean => {
      if (!Number.isInteger(subCount) || subCount < 0) return false;
      if (depth === group.partitions.length) {
        if (subCount > 0) blocks.push({ count: subCount, values: { ...acc } });
        return true;
      }
      const p = group.partitions[depth];
      if (p.sizes) {
        const entries = Object.entries(p.sizes);
        const totalSizes = entries.reduce((s, [, sz]) => s + sz, 0);
        if (totalSizes <= 0 || totalSizes !== group.count) return false;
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
    const totalBuilt = walk(0, group.count, {}) ? blocks.reduce((s, b) => s + b.count, 0) : -1;
    if (totalBuilt !== group.count) {
      blocks.length = 0;
      blocks.push({ count: group.count, values: {} });
    }
  }

  // Split partition blocks along physical rack boundaries (`slotsPerRack`) so every `MemberRun` sits in 1 rack.
  const bucketCounters = new Map<string, number>();
  const runs: MemberRun[] = [];
  let memberCursor = 0;

  for (const blk of blocks) {
    let rem = blk.count;
    const bucketKeys: { key: string; bucket: string }[] = group.partitions.map((p) => {
      const scopeParts = p.per?.length ? p.per.map((pk) => blk.values[pk] ?? '') : [];
      return {
        key: p.key,
        bucket: `${p.key}\u0000${scopeParts.join('\u0000')}\u0000${blk.values[p.key] ?? ''}`,
      };
    });

    while (rem > 0) {
      const rackOffset = Math.floor(memberCursor / slotsPerRack);
      const offsetInRack = memberCursor % slotsPerRack;
      const take = Math.min(rem, slotsPerRack - offsetInRack);

      const startIndices: Record<string, number> = {};
      for (const bk of bucketKeys) {
        const cur = bucketCounters.get(bk.bucket) ?? 0;
        startIndices[bk.key] = cur + 1;
        bucketCounters.set(bk.bucket, cur + take);
      }

      runs.push({
        rackIdx: firstRackIdx + rackOffset,
        memberStart: memberCursor,
        count: take,
        values: blk.values,
        startIndices,
      });

      memberCursor += take;
      rem -= take;
    }
  }

  return runs;
}

function parseFilterSpec(expr: string): ((val: string) => boolean) {
  const parts = expr.split(',').map((p) => p.trim()).filter(Boolean);
  const matchers = parts.map((part) => {
    const r = /^(\d+)-(\d+)$/.exec(part);
    if (r) {
      const lo = Number(r[1]);
      const hi = Number(r[2]);
      return (val: string) => /^\d+$/.test(val) && Number(val) >= lo && Number(val) <= hi;
    }
    return (val: string) => val === part;
  });
  return (val: string) => matchers.some((fn) => fn(val));
}

interface InstanceSlice {
  /** Rack -> device count in this instance (for fast O(racks) mesh expansion). */
  rackCounts: Map<number, number>;
  /** Exact ordered rackIdx per member in this instance (only built when needed for `round-robin`). */
  memberRacks?: number[];
}

function groupRunsIntoInstances(
  runs: readonly MemberRun[],
  end: VEnd,
  needOrderedMembers: boolean,
): Map<string, InstanceSlice> {
  const filterEntries = Object.entries(end.filters).map(([k, expr]) => ({
    k,
    isIndex: k.endsWith('.index'),
    baseKey: k.endsWith('.index') ? k.slice(0, -6) : k,
    match: parseFilterSpec(expr),
  }));
  const vars = end.key ? keyVars(end.key) : [];
  const hasIndexInKey = vars.some((v) => v.endsWith('.index'));
  const hasIndexFilter = filterEntries.some((f) => f.isIndex);

  const out = new Map<string, InstanceSlice>();
  const addCount = (instKey: string, rackIdx: number, count: number) => {
    if (count <= 0) return;
    let slice = out.get(instKey);
    if (!slice) {
      slice = { rackCounts: new Map(), ...(needOrderedMembers ? { memberRacks: [] } : {}) };
      out.set(instKey, slice);
    }
    slice.rackCounts.set(rackIdx, (slice.rackCounts.get(rackIdx) ?? 0) + count);
    if (slice.memberRacks) {
      for (let i = 0; i < count; i++) slice.memberRacks.push(rackIdx);
    }
  };

  const singleSimpleVar =
    end.key && vars.length === 1 && !hasIndexInKey && end.key === `\${${vars[0]}}`
      ? vars[0]
      : undefined;

  const evalKey = (values: Readonly<Record<string, string>>, indices: Readonly<Record<string, number>>, offset: number): string | undefined => {
    if (!end.key) return '';
    if (singleSimpleVar !== undefined) return values[singleSimpleVar];
    if (!vars.length) return undefined;
    let missing = false;
    const rendered = end.key.replace(/\$\{([\w.-]+)\}/g, (_m, varName: string) => {
      if (varName.endsWith('.index')) {
        const base = varName.slice(0, -6);
        const startIdx = indices[base];
        if (startIdx === undefined) {
          missing = true;
          return '';
        }
        return String(startIdx + offset);
      }
      const val = values[varName];
      if (val === undefined) {
        missing = true;
        return '';
      }
      return val;
    });
    return missing ? undefined : rendered;
  };

  for (const run of runs) {
    // Non-index filters apply uniformly to the entire run.
    let nonIndexOk = true;
    for (const f of filterEntries) {
      if (f.isIndex) continue;
      const val = run.values[f.baseKey];
      if (val === undefined || !f.match(val)) {
        nonIndexOk = false;
        break;
      }
    }
    if (!nonIndexOk) continue;

    if (!hasIndexFilter && !hasIndexInKey) {
      const k = evalKey(run.values, run.startIndices, 0);
      if (k !== undefined) addCount(k, run.rackIdx, run.count);
      continue;
    }

    for (let offset = 0; offset < run.count; offset++) {
      let ok = true;
      for (const f of filterEntries) {
        if (!f.isIndex) continue;
        const startIdx = run.startIndices[f.baseKey];
        if (startIdx === undefined || !f.match(String(startIdx + offset))) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      const k = evalKey(run.values, run.startIndices, offset);
      if (k !== undefined) addCount(k, run.rackIdx, 1);
    }
  }

  return out;
}

function pairInstanceSlices(
  link: VLink,
  fromInstances: ReadonlyMap<string, InstanceSlice>,
  toInstances: ReadonlyMap<string, InstanceSlice>,
): [InstanceSlice, InstanceSlice][] {
  const pairs: [InstanceSlice, InstanceSlice][] = [];
  if (link.map.length > 0) {
    for (const entry of link.map) {
      const toSlice = link.to.key ? toInstances.get(entry.to) : toInstances.get('');
      if (!toSlice) continue;
      for (const fk of entry.from) {
        const fromSlice = link.from.key ? fromInstances.get(fk) : fromInstances.get('');
        if (fromSlice) pairs.push([fromSlice, toSlice]);
      }
    }
    return pairs;
  }

  if (link.from.key && link.to.key) {
    for (const [k, fromSlice] of fromInstances) {
      const toSlice = toInstances.get(k);
      if (toSlice) pairs.push([fromSlice, toSlice]);
    }
    return pairs;
  }

  if (link.from.key && !link.to.key) {
    const allTo = toInstances.get('');
    if (!allTo) return pairs;
    for (const [, fromSlice] of fromInstances) pairs.push([fromSlice, allTo]);
    return pairs;
  }

  const allFrom = fromInstances.get('');
  if (!allFrom) return pairs;
  if (link.to.key) {
    if (link.pattern === 'round-robin') {
      for (const [, toSlice] of toInstances) pairs.push([allFrom, toSlice]);
      return pairs;
    }
    const mergedRackCounts = new Map<number, number>();
    const mergedMembers: number[] | undefined = allFrom.memberRacks ? [] : undefined;
    for (const [, ts] of toInstances) {
      for (const [r, c] of ts.rackCounts) mergedRackCounts.set(r, (mergedRackCounts.get(r) ?? 0) + c);
      if (mergedMembers && ts.memberRacks) mergedMembers.push(...ts.memberRacks);
    }
    if (mergedRackCounts.size) {
      pairs.push([allFrom, { rackCounts: mergedRackCounts, memberRacks: mergedMembers }]);
    }
    return pairs;
  }

  const allTo = toInstances.get('');
  if (allTo) pairs.push([allFrom, allTo]);
  return pairs;
}

interface RackGraph {
  readonly vertexCount: number;
  readonly edgeU: Int32Array;
  readonly edgeV: Int32Array;
  readonly edgeW: Float64Array;
  readonly edgeCount: number;
  readonly adjHead: Int32Array;
  readonly adjNext: Int32Array;
  readonly adjTo: Int32Array;
  readonly adjW: Float64Array;
  readonly inRackCables: number;
}

class EdgeCollector {
  u: Int32Array;
  v: Int32Array;
  w: Float64Array;
  len = 0;
  inRackCables = 0;

  constructor(initialCap = 4096) {
    const cap = Math.max(256, initialCap);
    this.u = new Int32Array(cap);
    this.v = new Int32Array(cap);
    this.w = new Float64Array(cap);
  }

  add(a: number, b: number, weight: number): void {
    if (weight <= 0) return;
    if (a === b) {
      this.inRackCables += weight;
      return;
    }
    const lo = a < b ? a : b;
    const hi = a < b ? b : a;
    if (this.len === this.u.length) {
      const nextCap = this.u.length * 2;
      const nu = new Int32Array(nextCap);
      const nv = new Int32Array(nextCap);
      const nw = new Float64Array(nextCap);
      nu.set(this.u);
      nv.set(this.v);
      nw.set(this.w);
      this.u = nu;
      this.v = nv;
      this.w = nw;
    }
    this.u[this.len] = lo;
    this.v[this.len] = hi;
    this.w[this.len] = weight;
    this.len += 1;
  }

  build(vertexCount: number, needAdjacency: boolean): RackGraph {
    if (vertexCount === 0 || this.len === 0) {
      return {
        vertexCount,
        edgeU: new Int32Array(0),
        edgeV: new Int32Array(0),
        edgeW: new Float64Array(0),
        edgeCount: 0,
        adjHead: new Int32Array(needAdjacency ? vertexCount : 0).fill(-1),
        adjNext: new Int32Array(0),
        adjTo: new Int32Array(0),
        adjW: new Float64Array(0),
        inRackCables: this.inRackCables,
      };
    }

    if (!needAdjacency) {
      return {
        vertexCount,
        edgeU: this.u.subarray(0, this.len),
        edgeV: this.v.subarray(0, this.len),
        edgeW: this.w.subarray(0, this.len),
        edgeCount: this.len,
        adjHead: new Int32Array(0),
        adjNext: new Int32Array(0),
        adjTo: new Int32Array(0),
        adjW: new Float64Array(0),
        inRackCables: this.inRackCables,
      };
    }

    // Bucket raw edges by `lo` to deduplicate parallel edges in O(V + rawLen) without Map/string overhead.
    const counts = new Int32Array(vertexCount);
    for (let i = 0; i < this.len; i++) counts[this.u[i]] += 1;
    const offsets = new Int32Array(vertexCount + 1);
    for (let u = 0; u < vertexCount; u++) offsets[u + 1] = offsets[u] + counts[u];
    const cursor = offsets.slice();
    const sortedV = new Int32Array(this.len);
    const sortedW = new Float64Array(this.len);
    for (let i = 0; i < this.len; i++) {
      const pos = cursor[this.u[i]]++;
      sortedV[pos] = this.v[i];
      sortedW[pos] = this.w[i];
    }

    const dedupU = new Int32Array(this.len);
    const dedupV = new Int32Array(this.len);
    const dedupW = new Float64Array(this.len);
    const stamp = new Int32Array(vertexCount).fill(-1);
    const slotOf = new Int32Array(vertexCount);
    let uniqueLen = 0;

    for (let u = 0; u < vertexCount; u++) {
      const start = offsets[u];
      const end = offsets[u + 1];
      for (let i = start; i < end; i++) {
        const v = sortedV[i];
        const w = sortedW[i];
        if (stamp[v] === u) {
          dedupW[slotOf[v]] += w;
        } else {
          stamp[v] = u;
          slotOf[v] = uniqueLen;
          dedupU[uniqueLen] = u;
          dedupV[uniqueLen] = v;
          dedupW[uniqueLen] = w;
          uniqueLen += 1;
        }
      }
    }

    const edgeU = dedupU.subarray(0, uniqueLen);
    const edgeV = dedupV.subarray(0, uniqueLen);
    const edgeW = dedupW.subarray(0, uniqueLen);

    const adjHead = new Int32Array(vertexCount).fill(-1);
    const adjNext = new Int32Array(uniqueLen * 2);
    const adjTo = new Int32Array(uniqueLen * 2);
    const adjW = new Float64Array(uniqueLen * 2);
    let ptr = 0;
    const addDir = (a: number, b: number, w: number) => {
      adjTo[ptr] = b;
      adjW[ptr] = w;
      adjNext[ptr] = adjHead[a];
      adjHead[a] = ptr;
      ptr += 1;
    };
    for (let i = 0; i < uniqueLen; i++) {
      addDir(edgeU[i], edgeV[i], edgeW[i]);
      addDir(edgeV[i], edgeU[i], edgeW[i]);
    }

    return {
      vertexCount,
      edgeU,
      edgeV,
      edgeW,
      edgeCount: uniqueLen,
      adjHead,
      adjNext,
      adjTo,
      adjW,
      inRackCables: this.inRackCables,
    };
  }
}

function buildRackGraph(
  lib: Library,
  topo: VirtualTopo,
  hw: ReturnType<typeof topoHardware>,
  runsByGroup: ReadonlyMap<string, readonly MemberRun[]>,
  vertexCount: number,
): RackGraph {
  const bom = estimateTopoBom(lib, topo, {}, hw);
  const cablesPerLogicalLink = new Map<number, number>();
  for (const row of bom.cableBom) {
    const linkSpec = topo.links.find((l) => l.name === row.link && l.links === row.links);
    if (linkSpec && row.links !== undefined && row.links > 0 && row.qty !== undefined && row.qty > 0) {
      cablesPerLogicalLink.set(linkSpec.index, row.qty / row.links);
    }
  }

  const collector = new EdgeCollector(vertexCount > 1024 ? Math.max(vertexCount * 64, 1_048_576) : 4096);
  for (const link of topo.links) {
    const fromRuns = runsByGroup.get(link.from.group);
    const toRuns = runsByGroup.get(link.to.group);
    if (!fromRuns?.length || !toRuns?.length) continue;

    const unitWeight = (link.perPair || 1) * (cablesPerLogicalLink.get(link.index) ?? 1);
    const isRR = link.pattern === 'round-robin';
    const selfMesh = !isRR && link.from.group === link.to.group && isSelfInstanceLink(link);

    const fromInst = groupRunsIntoInstances(fromRuns, link.from, isRR);
    const toInst = groupRunsIntoInstances(toRuns, link.to, isRR);
    const paired = pairInstanceSlices(link, fromInst, toInst);

    for (const [fSlice, tSlice] of paired) {
      if (isRR) {
        const fMembers = fSlice.memberRacks ?? [];
        const tMembers = tSlice.memberRacks ?? [];
        if (!tMembers.length) continue;
        for (let i = 0; i < fMembers.length; i++) {
          collector.add(fMembers[i], tMembers[i % tMembers.length], unitWeight);
        }
        continue;
      }

      if (selfMesh) {
        const entries = [...fSlice.rackCounts.entries()];
        for (let i = 0; i < entries.length; i++) {
          const [ra, ca] = entries[i];
          if (ca > 1) collector.add(ra, ra, ((ca * (ca - 1)) / 2) * unitWeight);
          for (let j = i + 1; j < entries.length; j++) {
            const [rb, cb] = entries[j];
            collector.add(ra, rb, ca * cb * unitWeight);
          }
        }
        continue;
      }

      const tLen = tSlice.rackCounts.size;
      const tRacks = new Int32Array(tLen);
      const tCounts = new Float64Array(tLen);
      let ti = 0;
      for (const [rb, cb] of tSlice.rackCounts) {
        tRacks[ti] = rb;
        tCounts[ti] = cb;
        ti += 1;
      }
      for (const [ra, ca] of fSlice.rackCounts) {
        const caW = ca * unitWeight;
        for (let j = 0; j < ti; j++) {
          collector.add(ra, tRacks[j], caW * tCounts[j]);
        }
      }
    }
  }

  return collector.build(vertexCount, vertexCount <= 240);
}

// ---------------------------------------------------------------------------
// 3. Pod locality vs Global Hub classification + Hall Sizing + 2D Placement
// ---------------------------------------------------------------------------

function classifyPodsAndHubs(
  racks: LogicalRack[],
  runsByGroup: ReadonlyMap<string, readonly MemberRun[]>,
  graph: RackGraph,
): number {
  if (!racks.length) return 0;

  // Seed tier-0 racks with their majority outermost partition value (if any); otherwise pod 0.
  const podIdByKey = new Map<string, number>();
  const getPodId = (k: string) => {
    let id = podIdByKey.get(k);
    if (id === undefined) {
      id = podIdByKey.size;
      podIdByKey.set(k, id);
    }
    return id;
  };

  // Accumulate member counts per (rackIdx, outermostPartitionValue) for bottom-tier groups in O(runs).
  const rackPodVotes = new Map<number, Map<string, number>>();
  for (const [groupName, runs] of runsByGroup) {
    if (!runs.length) continue;
    const firstRack = racks[runs[0].rackIdx];
    if (!firstRack || firstRack.minTier !== 0) continue;
    const sl = firstRack.slices.find((s) => s.group.name === groupName);
    if (!sl || sl.group.partitions.length === 0) continue;
    const p0Key = sl.group.partitions[0].key;
    for (const run of runs) {
      const val = run.values[p0Key];
      if (val === undefined) continue;
      let m = rackPodVotes.get(run.rackIdx);
      if (!m) {
        m = new Map();
        rackPodVotes.set(run.rackIdx, m);
      }
      m.set(val, (m.get(val) ?? 0) + run.count);
    }
  }

  let hasPartitionedBasePods = false;
  for (const r of racks) {
    if (r.minTier !== 0) continue;
    const votes = rackPodVotes.get(r.idx);
    if (votes && votes.size > 0) {
      hasPartitionedBasePods = true;
      let bestVal = '';
      let bestCount = -1;
      for (const [val, cnt] of votes) {
        if (cnt > bestCount) {
          bestCount = cnt;
          bestVal = val;
        }
      }
      r.podId = getPodId(bestVal);
    } else {
      r.podId = getPodId('__pod0__');
    }
  }

  const basePodCount = Math.max(1, podIdByKey.size);

  // Propagate pod affinity bottom-up by tier using raw `edgeU/edgeV/edgeW` in a single O(E) sweep per tier:
  // - When `basePodCount === 1` (e.g. pure Spine/Leaf without pod partitions), every rack with `minTier > 0`
  //   is a global hub (placed in the 2D hall centre).
  // - When `basePodCount > 1`, a higher-tier rack whose downward link weight concentrates `>= 80%` on a single
  //   pod joins that pod (e.g. per-SU T0 racks); otherwise it is a cross-pod global hub (e.g. T1/T2 spine racks).
  const nRacks = racks.length;
  const minTierOf = new Int32Array(nRacks);
  const podIdOf = new Int32Array(nRacks);
  let maxTier = 0;
  for (let i = 0; i < nRacks; i++) {
    const r = racks[i];
    minTierOf[i] = r.minTier;
    podIdOf[i] = r.podId;
    if (r.maxTier > maxTier) maxTier = r.maxTier;
  }

  for (let t = 1; t <= maxTier; t++) {
    if (!hasPartitionedBasePods || basePodCount === 1) {
      for (let i = 0; i < nRacks; i++) {
        if (minTierOf[i] === t) {
          racks[i].isGlobalHub = true;
          racks[i].podId = -1;
          podIdOf[i] = -1;
        }
      }
      continue;
    }

    // Two-pass Boyer-Moore heavy-hitter check in flat typed arrays (zero Map allocations):
    // any pod carrying `>= 80%` (> 50%) of a rack's downward link weight is guaranteed to survive pass 1 as `candPod[r]`.
    const candPod = new Int32Array(nRacks).fill(-1);
    const candDiff = new Float64Array(nRacks);
    const totalDownByRack = new Float64Array(nRacks);

    const votePass1 = (hiIdx: number, loPod: number, w: number) => {
      totalDownByRack[hiIdx] += w;
      if (candPod[hiIdx] === loPod) {
        candDiff[hiIdx] += w;
      } else if (candDiff[hiIdx] <= w) {
        candPod[hiIdx] = loPod;
        candDiff[hiIdx] = w - candDiff[hiIdx];
      } else {
        candDiff[hiIdx] -= w;
      }
    };

    const { edgeU, edgeV, edgeW, edgeCount } = graph;
    for (let e = 0; e < edgeCount; e++) {
      const u = edgeU[e];
      const v = edgeV[e];
      const tu = minTierOf[u];
      const tv = minTierOf[v];
      if (tu === t && tv < t && podIdOf[v] >= 0) {
        votePass1(u, podIdOf[v], edgeW[e]);
      } else if (tv === t && tu < t && podIdOf[u] >= 0) {
        votePass1(v, podIdOf[u], edgeW[e]);
      }
    }

    const candExactW = new Float64Array(nRacks);
    for (let e = 0; e < edgeCount; e++) {
      const u = edgeU[e];
      const v = edgeV[e];
      const tu = minTierOf[u];
      const tv = minTierOf[v];
      if (tu === t && tv < t && podIdOf[v] === candPod[u]) {
        candExactW[u] += edgeW[e];
      } else if (tv === t && tu < t && podIdOf[u] === candPod[v]) {
        candExactW[v] += edgeW[e];
      }
    }

    for (let i = 0; i < nRacks; i++) {
      if (minTierOf[i] !== t) continue;
      const r = racks[i];
      const totalDownW = totalDownByRack[i];
      if (totalDownW <= 0 || candPod[i] < 0) {
        r.isGlobalHub = true;
        r.podId = -1;
        podIdOf[i] = -1;
        continue;
      }
      if (candExactW[i] / totalDownW >= 0.8) {
        r.podId = candPod[i];
        r.isGlobalHub = false;
        podIdOf[i] = candPod[i];
      } else {
        r.isGlobalHub = true;
        r.podId = -1;
        podIdOf[i] = -1;
      }
    }
  }

  return basePodCount;
}

/**
 * Builds the 1D pod-interleaved sequence of non-hub racks + ordered global-hub racks:
 * - Within each pod `p`, pod-local switch racks (`minTier > 0`) are interleaved right at the midpoint of pod `p`'s
 *   interior base-tier racks so intra-pod cables (e.g. `server <-> t0`) stay within a few tiles;
 * - Boundary racks shared between pod `p` and `p + 1` stay at the exact seam between pod `p` and pod `p + 1`.
 */
function buildPodAndHubSequences(
  racks: readonly LogicalRack[],
  podCount: number,
  runsByGroup: ReadonlyMap<string, readonly MemberRun[]>,
): { podSequence: LogicalRack[]; hubSequence: LogicalRack[] } {
  const hubSequence = racks
    .filter((r) => r.isGlobalHub)
    .sort((a, b) => b.maxTier - a.maxTier || a.idx - b.idx);

  // Detect racks whose base-tier members straddle two adjacent pods (`su = p` then `su = p + 1`) in O(runs).
  const straddlesNextPod = new Set<number>();
  for (const [groupName, runs] of runsByGroup) {
    if (!runs.length) continue;
    const firstRack = racks[runs[0].rackIdx];
    if (!firstRack || firstRack.isGlobalHub || firstRack.minTier !== 0) continue;
    const sl = firstRack.slices.find((s) => s.group.name === groupName);
    if (!sl || !sl.group.partitions.length) continue;
    let prevRackIdx = -1;
    for (const run of runs) {
      if (run.rackIdx === prevRackIdx) straddlesNextPod.add(run.rackIdx);
      prevRackIdx = run.rackIdx;
    }
  }

  const byPodBase = new Map<number, LogicalRack[]>();
  const byPodSwitch = new Map<number, LogicalRack[]>();
  for (const r of racks) {
    if (r.isGlobalHub) continue;
    const pid = Math.max(0, r.podId);
    const target = r.minTier === 0 ? byPodBase : byPodSwitch;
    let list = target.get(pid);
    if (!list) {
      list = [];
      target.set(pid, list);
    }
    list.push(r);
  }

  const podSequence: LogicalRack[] = [];
  const totalPods = Math.max(podCount, ...byPodBase.keys(), ...byPodSwitch.keys()) + 1;
  for (let pid = 0; pid < totalPods; pid++) {
    const base = (byPodBase.get(pid) ?? []).sort((a, b) => a.idx - b.idx);
    const sw = (byPodSwitch.get(pid) ?? []).sort((a, b) => a.idx - b.idx);
    if (!base.length && !sw.length) continue;

    // Keep any straddling seam rack at the leading/trailing edge where its group member index naturally sits.
    const leadingSeam: LogicalRack[] = [];
    const trailingSeam: LogicalRack[] = [];
    const interior: LogicalRack[] = [];
    for (let i = 0; i < base.length; i++) {
      const r = base[i];
      if (i === 0 && straddlesNextPod.has(r.idx) && pid > 0) leadingSeam.push(r);
      else if (i === base.length - 1 && straddlesNextPod.has(r.idx)) trailingSeam.push(r);
      else interior.push(r);
    }

    const mid = Math.floor(interior.length / 2);
    podSequence.push(
      ...leadingSeam,
      ...interior.slice(0, mid),
      ...sw,
      ...interior.slice(mid),
      ...trailingSeam,
    );
  }

  return { podSequence, hubSequence };
}

interface InfraSidecarSpec {
  cduDesign?: RackDesign;
  cduCapKw: number;
  cduTiles: number;
  cduTypicalW: number;
  powerDesign?: RackDesign;
  powerCapKw: number;
  powerTiles: number;
  powerTypicalW: number;
}

function resolveInfraSidecars(lib: Library, rackDesigns: readonly RackDesign[]): InfraSidecarSpec {
  let cduDesign: RackDesign | undefined;
  let cduCapKw = 0;
  let cduTiles = 1;
  let cduTypicalW = 0;

  let powerDesign: RackDesign | undefined;
  let powerCapKw = 0;
  let powerTiles = 1;
  let powerTypicalW = 0;

  for (const d of rackDesigns) {
    const tpl = lib.racks.get(d.templateId);
    if (!tpl) continue;
    const role = rackRole(tpl.kind);
    const m = computeRackMetrics(lib, d);
    if (role === 'cdu' && m.coolingCapacityKw > cduCapKw) {
      cduDesign = d;
      cduCapKw = m.coolingCapacityKw;
      cduTiles = tileWidthOf(lib, d);
      cduTypicalW = m.typicalW;
    } else if (role === 'power' && m.supplyCapacityW / 1000 > powerCapKw) {
      powerDesign = d;
      powerCapKw = m.supplyCapacityW / 1000;
      powerTiles = tileWidthOf(lib, d);
      powerTypicalW = m.typicalW;
    }
  }

  return {
    cduDesign,
    cduCapKw,
    cduTiles,
    cduTypicalW,
    powerDesign,
    powerCapKw,
    powerTiles,
    powerTypicalW,
  };
}

interface RowAccumulator {
  itRacks: LogicalRack[];
  itTiles: number;
  itTypicalW: number;
  liquidMaxKw: number;
  powerMaxKw: number;
}

function emptyRowAcc(): RowAccumulator {
  return { itRacks: [], itTiles: 0, itTypicalW: 0, liquidMaxKw: 0, powerMaxKw: 0 };
}

function sidecarCountsForRow(
  liquidMaxKw: number,
  powerMaxKw: number,
  sidecars: InfraSidecarSpec,
): { cduCount: number; powerCount: number } {
  const cduCount = sidecars.cduDesign && sidecars.cduCapKw > 0 && liquidMaxKw > 0
    ? Math.ceil((liquidMaxKw - EPS) / sidecars.cduCapKw)
    : 0;
  const powerCount = sidecars.powerDesign && sidecars.powerCapKw > 0 && powerMaxKw > 0
    ? Math.ceil((powerMaxKw - EPS) / sidecars.powerCapKw)
    : 0;
  return { cduCount, powerCount };
}

function canFitRackInRow(
  acc: RowAccumulator,
  rack: LogicalRack,
  tilesPerRow: number,
  rowPowerW: number,
  sidecars: InfraSidecarSpec,
): boolean {
  const nextItTiles = acc.itTiles + rack.tileWidth;
  const nextLiquidKw = acc.liquidMaxKw + (rack.needsCdu ? rack.maxW / 1000 : 0);
  const nextPowerKw = acc.powerMaxKw + (rack.needsPower ? rack.maxW / 1000 : 0);
  const { cduCount, powerCount } = sidecarCountsForRow(nextLiquidKw, nextPowerKw, sidecars);
  const totalTiles = nextItTiles + cduCount * sidecars.cduTiles + powerCount * sidecars.powerTiles;
  const totalW = acc.itTypicalW + rack.typicalW + cduCount * sidecars.cduTypicalW + powerCount * sidecars.powerTypicalW;

  // Always allow at least 1 IT rack in an empty row when budgets were explicitly constrained by user overrides
  // (the overflow warning will report the budget violation).
  if (acc.itRacks.length === 0) return true;
  return totalTiles <= tilesPerRow + EPS && totalW <= rowPowerW + EPS;
}

function pushRackToRow(acc: RowAccumulator, rack: LogicalRack): void {
  acc.itRacks.push(rack);
  acc.itTiles += rack.tileWidth;
  acc.itTypicalW += rack.typicalW;
  if (rack.needsCdu) acc.liquidMaxKw += rack.maxW / 1000;
  if (rack.needsPower) acc.powerMaxKw += rack.maxW / 1000;
}

function countRowsRequired(
  sequences: readonly (readonly LogicalRack[])[],
  tilesPerRow: number,
  rowPowerKw: number,
  sidecars: InfraSidecarSpec,
): number {
  const rowPowerW = rowPowerKw * 1000;
  let rows = 0;
  for (const seq of sequences) {
    if (!seq.length) continue;
    let acc = emptyRowAcc();
    rows += 1;
    for (const r of seq) {
      if (!canFitRackInRow(acc, r, tilesPerRow, rowPowerW, sidecars)) {
        acc = emptyRowAcc();
        rows += 1;
      }
      pushRackToRow(acc, r);
    }
  }
  return Math.max(1, rows);
}

function extractRawDcSpec(topo: VirtualTopo, override?: DcFloorplanSpec): DcFloorplanSpec {
  const raw = (topo.dc ?? {}) as Record<string, unknown>;
  const posInt = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v >= 1 ? v : undefined);
  const posNum = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined);
  return {
    id: override?.id ?? (typeof raw.id === 'string' && raw.id ? raw.id : undefined),
    rowBlocks: override?.rowBlocks ?? posInt(raw.rowBlocks ?? raw.row_blocks),
    rowsPerBlock: override?.rowsPerBlock ?? posInt(raw.rowsPerBlock ?? raw.rows_per_block),
    tilesPerRow: override?.tilesPerRow ?? posInt(raw.tilesPerRow ?? raw.tiles_per_row),
    rowPowerKw: override?.rowPowerKw ?? posNum(raw.rowPowerKw ?? raw.row_power_kw),
  };
}

function deriveEffectiveDcSpec(
  rawSpec: DcFloorplanSpec,
  podSequence: readonly LogicalRack[],
  hubSequence: readonly LogicalRack[],
  sidecars: InfraSidecarSpec,
): EffectiveDcFloorplanSpec {
  const allRacks = [...podSequence, ...hubSequence];
  if (!allRacks.length) {
    return {
      ...(rawSpec.id ? { id: rawSpec.id } : {}),
      rowBlocks: rawSpec.rowBlocks ?? 1,
      rowsPerBlock: rawSpec.rowsPerBlock ?? 2,
      tilesPerRow: rawSpec.tilesPerRow ?? 12,
      rowPowerKw: rawSpec.rowPowerKw ?? 400,
    };
  }

  let estTotalTiles = 0;
  let minSingleUnitTiles = 2;
  let maxKwPerEffectiveTile = 0;
  let maxSingleUnitKw = 0;

  for (const r of allRacks) {
    const cduFrac = r.needsCdu && sidecars.cduDesign && sidecars.cduCapKw > 0
      ? ((r.maxW / 1000) / sidecars.cduCapKw) * sidecars.cduTiles
      : 0;
    const pwrFrac = r.needsPower && sidecars.powerDesign && sidecars.powerCapKw > 0
      ? ((r.maxW / 1000) / sidecars.powerCapKw) * sidecars.powerTiles
      : 0;
    const effTiles = r.tileWidth + cduFrac + pwrFrac;
    estTotalTiles += effTiles;

    const singleCdu = r.needsCdu && sidecars.cduDesign && sidecars.cduCapKw > 0
      ? Math.ceil((r.maxW / 1000) / sidecars.cduCapKw) * sidecars.cduTiles
      : 0;
    const singlePwr = r.needsPower && sidecars.powerDesign && sidecars.powerCapKw > 0
      ? Math.ceil((r.maxW / 1000) / sidecars.powerCapKw) * sidecars.powerTiles
      : 0;
    minSingleUnitTiles = Math.max(minSingleUnitTiles, Math.ceil(r.tileWidth + singleCdu + singlePwr));

    const singleKw = (r.typicalW + (singleCdu / (sidecars.cduTiles || 1)) * sidecars.cduTypicalW) / 1000;
    maxSingleUnitKw = Math.max(maxSingleUnitKw, singleKw);
    if (effTiles > 0) {
      maxKwPerEffectiveTile = Math.max(maxKwPerEffectiveTile, (r.typicalW / 1000) / effTiles);
    }
  }

  let tilesPerRow = rawSpec.tilesPerRow;
  if (tilesPerRow === undefined) {
    if (estTotalTiles <= 24) {
      tilesPerRow = Math.max(minSingleUnitTiles, Math.min(16, Math.max(8, Math.ceil(estTotalTiles / 2) + 2)));
    } else if (estTotalTiles <= 400) {
      tilesPerRow = Math.max(minSingleUnitTiles, 24);
    } else if (estTotalTiles <= 2400) {
      tilesPerRow = Math.max(minSingleUnitTiles, 32);
    } else {
      tilesPerRow = Math.max(minSingleUnitTiles, 48);
    }
  }

  const rowPowerKw = rawSpec.rowPowerKw ?? Math.max(
    400,
    Math.ceil((Math.max(maxSingleUnitKw, maxKwPerEffectiveTile * tilesPerRow) * 1.1) / 50) * 50,
  );

  // Exact minimum rows needed when packing pod and hub sequences cleanly.
  const minRowsNeeded = countRowsRequired([podSequence, hubSequence], tilesPerRow, rowPowerKw, sidecars);

  let rowBlocks = rawSpec.rowBlocks;
  let rowsPerBlock = rawSpec.rowsPerBlock;

  if (rowBlocks === undefined && rowsPerBlock === undefined) {
    if (minRowsNeeded <= 6) {
      rowBlocks = 1;
      rowsPerBlock = Math.max(minRowsNeeded, minRowsNeeded >= 2 ? minRowsNeeded : 1);
    } else {
      // Balance east-west width (~2400 mm per row+aisle) against north-south depth (tilesPerRow*600 + 1800 per block).
      const aspectRatio = (tilesPerRow * FLOOR_TILE_MM + CROSS_AISLE_WIDTH_MM) / 2400;
      rowBlocks = Math.max(1, Math.round(Math.sqrt(minRowsNeeded / Math.max(1, aspectRatio))));
      rowsPerBlock = Math.max(2, Math.ceil(minRowsNeeded / rowBlocks));
    }
  } else if (rowBlocks !== undefined && rowsPerBlock === undefined) {
    rowsPerBlock = Math.max(1, Math.ceil(minRowsNeeded / rowBlocks));
  } else if (rowBlocks === undefined && rowsPerBlock !== undefined) {
    rowBlocks = Math.max(1, Math.ceil(minRowsNeeded / rowsPerBlock));
  }

  return {
    ...(rawSpec.id ? { id: rawSpec.id } : {}),
    rowBlocks: rowBlocks!,
    rowsPerBlock: rowsPerBlock!,
    tilesPerRow,
    rowPowerKw,
  };
}

// ---------------------------------------------------------------------------
// 4. Fast O(1)-per-pair physical tray-routed cable length & 2-opt swap refinement
// ---------------------------------------------------------------------------

interface PhysicalSlotCoord {
  assignmentIdx: number;
  rowId: string;
  rowIdx: number;
  startTile: number;
  trayX: number;
  legFromRackEdgeMm: number;
  centerY: number;
}

function pairRoutedLengthM(
  sa: PhysicalSlotCoord,
  haMm: number,
  sb: PhysicalSlotCoord,
  hbMm: number,
  horizTrayYs: Float64Array,
): number {
  let planMm: number;
  if (Math.abs(sa.trayX - sb.trayX) < 1e-6) {
    planMm = sa.legFromRackEdgeMm + sb.legFromRackEdgeMm + Math.abs(sa.centerY - sb.centerY);
  } else {
    const ya = sa.centerY;
    const yb = sb.centerY;
    const loY = ya < yb ? ya : yb;
    const hiY = ya < yb ? yb : ya;
    const n = horizTrayYs.length;
    let bestVert: number;
    if (n === 0) {
      bestVert = hiY - loY;
    } else {
      let lo = 0;
      let hi = n;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (horizTrayYs[mid] < loY) lo = mid + 1;
        else hi = mid;
      }
      if (lo < n && horizTrayYs[lo] <= hiY) {
        bestVert = hiY - loY;
      } else {
        bestVert = Infinity;
        if (lo < n) {
          const yh = horizTrayYs[lo];
          bestVert = Math.abs(ya - yh) + Math.abs(yb - yh);
        }
        if (lo > 0) {
          const yh = horizTrayYs[lo - 1];
          const d = Math.abs(ya - yh) + Math.abs(yb - yh);
          if (d < bestVert) bestVert = d;
        }
      }
    }
    planMm = sa.legFromRackEdgeMm + sb.legFromRackEdgeMm + Math.abs(sa.trayX - sb.trayX) + bestVert;
  }
  const totalMm = planMm + haMm + hbMm;
  return Math.ceil((totalMm / 1000 + CROSS_SLACK_M) / CROSS_ROUND_M) * CROSS_ROUND_M;
}

function refineRackPlacementBySwaps(
  racks: readonly LogicalRack[],
  slotOfRack: PhysicalSlotCoord[],
  rowTypicalW: Float64Array,
  rowBudgetW: number,
  graph: RackGraph,
  horizTrayYs: Float64Array,
): void {
  const n = racks.length;
  if (n < 2 || n > 240 || graph.edgeCount === 0) return;

  const incidentDelta = (u: number, candSlotU: PhysicalSlotCoord, ignoreNb: number): number => {
    const curSlotU = slotOfRack[u];
    const hu = racks[u].heightMm;
    let delta = 0;
    for (let e = graph.adjHead[u]; e >= 0; e = graph.adjNext[e]) {
      const nb = graph.adjTo[e];
      if (nb === ignoreNb) continue;
      const w = graph.adjW[e];
      const snb = slotOfRack[nb];
      const hnb = racks[nb].heightMm;
      const before = pairRoutedLengthM(curSlotU, hu, snb, hnb, horizTrayYs);
      const after = pairRoutedLengthM(candSlotU, hu, snb, hnb, horizTrayYs);
      delta += w * (after - before);
    }
    return delta;
  };

  for (let pass = 0; pass < 3; pass++) {
    let improved = false;
    for (let i = 0; i < n; i++) {
      const ri = racks[i];
      for (let j = i + 1; j < n; j++) {
        const rj = racks[j];
        if (
          Math.abs(ri.tileWidth - rj.tileWidth) > EPS ||
          ri.needsCdu !== rj.needsCdu ||
          ri.needsPower !== rj.needsPower ||
          ((ri.needsCdu || ri.needsPower) && Math.abs(ri.maxW - rj.maxW) > EPS)
        ) {
          continue;
        }
        const si = slotOfRack[i];
        const sj = slotOfRack[j];
        if (si.rowIdx !== sj.rowIdx) {
          const nextWi = rowTypicalW[si.rowIdx] - ri.typicalW + rj.typicalW;
          const nextWj = rowTypicalW[sj.rowIdx] - rj.typicalW + ri.typicalW;
          if (
            (nextWi > rowBudgetW + EPS && nextWi > rowTypicalW[si.rowIdx] + EPS) ||
            (nextWj > rowBudgetW + EPS && nextWj > rowTypicalW[sj.rowIdx] + EPS)
          ) {
            continue;
          }
        }

        const gain = incidentDelta(i, sj, j) + incidentDelta(j, si, i);
        if (gain < -1e-6) {
          if (si.rowIdx !== sj.rowIdx) {
            rowTypicalW[si.rowIdx] = rowTypicalW[si.rowIdx] - ri.typicalW + rj.typicalW;
            rowTypicalW[sj.rowIdx] = rowTypicalW[sj.rowIdx] - rj.typicalW + ri.typicalW;
          }
          slotOfRack[i] = sj;
          slotOfRack[j] = si;
          improved = true;
        }
      }
    }
    if (!improved) break;
  }
}

function computeCableLengthStatsFromGraph(
  racks: readonly LogicalRack[],
  slotOfRack: readonly PhysicalSlotCoord[],
  graph: RackGraph,
  horizTrayYs: Float64Array,
): CableLengthStats {
  let crossRackCables = 0;
  let totalCrossRackLengthM = 0;
  let minCrossRackLengthM = Infinity;
  let maxCrossRackLengthM = 0;

  const nRacks = racks.length;
  const trayXOf = new Float64Array(nRacks);
  const centerYOf = new Float64Array(nRacks);
  const padMmOf = new Float64Array(nRacks);
  for (let i = 0; i < nRacks; i++) {
    const s = slotOfRack[i];
    trayXOf[i] = s.trayX;
    centerYOf[i] = s.centerY;
    padMmOf[i] = s.legFromRackEdgeMm + racks[i].heightMm;
  }

  const { edgeU, edgeV, edgeW, edgeCount } = graph;
  const nHoriz = horizTrayYs.length;
  for (let e = 0; e < edgeCount; e++) {
    const u = edgeU[e];
    const v = edgeV[e];
    const w = edgeW[e];
    const txA = trayXOf[u];
    const txB = trayXOf[v];
    const ya = centerYOf[u];
    const yb = centerYOf[v];
    const dx = Math.abs(txA - txB);
    let planVertAndDx: number;
    if (dx < 1e-6) {
      planVertAndDx = Math.abs(ya - yb);
    } else {
      const loY = ya < yb ? ya : yb;
      const hiY = ya < yb ? yb : ya;
      let bestVert: number;
      if (nHoriz === 0) {
        bestVert = hiY - loY;
      } else {
        let lo = 0;
        let hi = nHoriz;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (horizTrayYs[mid] < loY) lo = mid + 1;
          else hi = mid;
        }
        if (lo < nHoriz && horizTrayYs[lo] <= hiY) {
          bestVert = hiY - loY;
        } else {
          bestVert = Infinity;
          if (lo < nHoriz) {
            const yh = horizTrayYs[lo];
            bestVert = Math.abs(ya - yh) + Math.abs(yb - yh);
          }
          if (lo > 0) {
            const yh = horizTrayYs[lo - 1];
            const d = Math.abs(ya - yh) + Math.abs(yb - yh);
            if (d < bestVert) bestVert = d;
          }
        }
      }
      planVertAndDx = dx + bestVert;
    }
    const totalMm = planVertAndDx + padMmOf[u] + padMmOf[v];
    const lenM = Math.ceil((totalMm / 1000 + CROSS_SLACK_M) / CROSS_ROUND_M) * CROSS_ROUND_M;
    crossRackCables += w;
    totalCrossRackLengthM += w * lenM;
    if (lenM < minCrossRackLengthM) minCrossRackLengthM = lenM;
    if (lenM > maxCrossRackLengthM) maxCrossRackLengthM = lenM;
  }

  const averageCrossRackLengthM = crossRackCables > 0 ? totalCrossRackLengthM / crossRackCables : 0;
  return {
    crossRackCables,
    inRackCables: graph.inRackCables,
    totalCrossRackLengthM,
    averageCrossRackLengthM,
    minCrossRackLengthM: crossRackCables > 0 ? minCrossRackLengthM : 0,
    maxCrossRackLengthM: crossRackCables > 0 ? maxCrossRackLengthM : 0,
  };
}

// ---------------------------------------------------------------------------
// 5. `device_labels` & `mapping` synthesis (`spec/10-topology-compiler.md`)
// ---------------------------------------------------------------------------

function sanitizeLabelIdentifier(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_]/g, '_').replace(/^(\d)/, '_$1');
  return cleaned || 'group';
}

function uRangesAvoidingExcluded(usedDesc: readonly number[], excludedSameCatOrRole: readonly number[]): string[] {
  if (!usedDesc.length) return [];
  const asc = [...usedDesc].sort((a, b) => a - b);
  const excl = [...excludedSameCatOrRole].sort((a, b) => a - b);

  const ranges: [number, number][] = [];
  let lo = asc[0];
  let hi = asc[0];
  for (let i = 1; i < asc.length; i++) {
    const next = asc[i];
    const hasExcludedBetween = excl.some((x) => x > hi && x < next);
    if (hasExcludedBetween) {
      ranges.push([lo, hi]);
      lo = next;
      hi = next;
    } else {
      hi = next;
    }
  }
  ranges.push([lo, hi]);

  // Emit ranges top-down (high U to low U) so multi-range clauses preserve descending U order.
  return ranges
    .reverse()
    .map(([a, b]) => (a === b ? String(a) : `{${a}-${b}}`));
}

interface ParsedRackLabel {
  rowName: string;
  tileNum: number;
  padWidth: number;
}

function parseStandardRackLabel(label: string): ParsedRackLabel | undefined {
  const m = /^(R\d+)-(\d+)$/.exec(label);
  if (!m) return undefined;
  return { rowName: m[1], tileNum: Number(m[2]), padWidth: m[2].length };
}

interface SlotRunSpec {
  location: string;
  /** Empty = full rack (no excluded same-category/role device in the rack); non-empty = exact U pattern(s). */
  uPatterns: string[];
}

function compressSlotRunsToMatch(
  runs: readonly SlotRunSpec[],
  rowDirByRowName: ReadonlyMap<string, 'asc' | 'desc'>,
): LabelMatchClause | LabelMatchClause[] {
  if (!runs.length) return { location: '__none__' };

  const clauses: LabelMatchClause[] = [];
  let i = 0;
  while (i < runs.length) {
    const cur = runs[i];
    if (cur.uPatterns.length > 0) {
      for (const uPat of cur.uPatterns) {
        clauses.push({ location: cur.location, u: uPat });
      }
      i += 1;
      continue;
    }

    // Try compressing consecutive full racks in the same row whose tile step (+1 or -1) matches `row_dir`.
    const parsed = parseStandardRackLabel(cur.location);
    const dir = parsed && rowDirByRowName.get(parsed.rowName);
    const wantStep = dir === 'desc' ? -1 : 1;
    let endIdx = i;
    if (parsed && dir) {
      while (endIdx + 1 < runs.length && runs[endIdx + 1].uPatterns.length === 0) {
        const prevP = parseStandardRackLabel(runs[endIdx].location);
        const nextP = parseStandardRackLabel(runs[endIdx + 1].location);
        if (
          !prevP ||
          !nextP ||
          nextP.rowName !== parsed.rowName ||
          nextP.padWidth !== parsed.padWidth ||
          nextP.tileNum - prevP.tileNum !== wantStep
        ) {
          break;
        }
        endIdx += 1;
      }
    }

    if (endIdx > i && parsed) {
      const endP = parseStandardRackLabel(runs[endIdx].location)!;
      const lo = Math.min(parsed.tileNum, endP.tileNum);
      const hi = Math.max(parsed.tileNum, endP.tileNum);
      const loStr = String(lo).padStart(parsed.padWidth, '0');
      const hiStr = String(hi).padStart(parsed.padWidth, '0');
      clauses.push({ location: `${parsed.rowName}-{${loStr}-${hiStr}}` });
      i = endIdx + 1;
    } else {
      clauses.push({ location: cur.location });
      i += 1;
    }
  }

  // Collapse pure `{ location: ... }` runs into `{ location: [...] }` when there are no `u:` clauses.
  if (clauses.every((c) => Object.keys(c).length === 1 && typeof c.location === 'string')) {
    const locs = clauses.map((c) => c.location as string);
    return { location: locs.length === 1 ? locs[0] : locs };
  }
  return clauses.length === 1 ? clauses[0] : clauses;
}

function synthesizeLabelsAndMapping(
  lib: Library,
  topo: VirtualTopo,
  bundles: readonly DesignBundle[],
  racks: readonly LogicalRack[],
  assignmentLabelOfRack: readonly string[],
  runsByGroup: ReadonlyMap<string, readonly MemberRun[]>,
  rowDirByRowName: ReadonlyMap<string, 'asc' | 'desc'>,
): { deviceLabels: SynthesizedDeviceLabel[]; mapping: SynthesizedGroupMapping[] } {
  const deviceLabels: SynthesizedDeviceLabel[] = [];
  const mapping: SynthesizedGroupMapping[] = [];

  const mappedGroups = topo.groups.filter((g) => runsByGroup.has(g.name) && (runsByGroup.get(g.name)?.length ?? 0) > 0);
  if (!mappedGroups.length) return { deviceLabels, mapping };

  // Emit `row_dir` whenever any serpentine descending row is present among the layout's rows.
  const ascRows: string[] = [];
  const descRows: string[] = [];
  for (const [rowName, dir] of rowDirByRowName) {
    if (dir === 'desc') descRows.push(rowName);
    else ascRows.push(rowName);
  }
  const emitRowDir = descRows.length > 0;
  if (emitRowDir) {
    const formatRowPattern = (names: readonly string[]): string | string[] => {
      if (names.length === 1) return `${names[0]}-*`;
      const suffixes = names.map((n) => (n.startsWith('R') ? n.slice(1) : undefined));
      if (suffixes.every((s): s is string => !!s && /^\d+$/.test(s))) {
        return `R{r:${suffixes.join('|')}}-*`;
      }
      return names.map((n) => `${n}-*`);
    };
    const values: SynthesizedDeviceLabelValue[] = [];
    if (ascRows.length) values.push({ value: 'asc', match: { location: formatRowPattern(ascRows) } });
    if (descRows.length) values.push({ value: 'desc', match: { location: formatRowPattern(descRows) } });
    deviceLabels.push({ name: 'row_dir', values });
  }

  // Track used label names so every emitted label is globally unique (`row_dir` reserved).
  const usedLabelNames = new Set<string>(emitRowDir ? ['row_dir'] : []);
  const countOuterKeyUsers = new Map<string, number>();
  for (const g of mappedGroups) {
    if (g.partitions.length > 0) {
      const k = g.partitions[0].key;
      countOuterKeyUsers.set(k, (countOuterKeyUsers.get(k) ?? 0) + 1);
    }
  }

  const pickUniqueLabelName = (preferred: string): string => {
    let base = sanitizeLabelIdentifier(preferred);
    if (!usedLabelNames.has(base)) {
      usedLabelNames.add(base);
      return base;
    }
    let idx = 2;
    while (usedLabelNames.has(`${base}_${idx}`)) idx += 1;
    const chosen = `${base}_${idx}`;
    usedLabelNames.add(chosen);
    return chosen;
  };

  // Precompute all rack-mounted placement U positions by category in each bundle's design (memoized per RackDesign).
  const byCategoryCache = new Map<RackDesign, Map<string, number[]>>();
  const allCategoryUPositionsByBundle = bundles.map((b) => {
    let byCat = byCategoryCache.get(b.design);
    if (!byCat) {
      byCat = new Map<string, number[]>();
      for (const p of expandPlacements(lib, b.design)) {
        if (p.mount.kind !== 'rack' || isUnmountedPlacementInstance(lib, b.design, p.id)) continue;
        const dev = lib.devices.get(p.deviceId);
        const cat = dev?.category ?? p.deviceId;
        const list = byCat.get(cat) ?? [];
        list.push(p.mount.position);
        byCat.set(cat, list);
      }
      byCategoryCache.set(b.design, byCat);
    }
    return byCat;
  });

  for (const group of mappedGroups) {
    const runs = runsByGroup.get(group.name)!;
    const firstRack = racks[runs[0].rackIdx];
    const bundleIdx = firstRack.bundleIdx;
    const sliceIdx = firstRack.slices.findIndex((s) => s.group.name === group.name);
    const allPositions = firstRack.slices[sliceIdx].uAllAssigned;
    const targetDev = group.deviceType ? lib.devices.get(group.deviceType) : undefined;
    const targetCat = targetDev?.category ?? group.deviceType ?? '';

    const allSameCatInRack = allCategoryUPositionsByBundle[bundleIdx]?.get(targetCat) ?? allPositions;
    const fullRackHasNoExcluded = allSameCatInRack.length === allPositions.length;
    const emptyUPatterns: string[] = [];
    const uPatternCache = new Map<number, string[]>();

    const buildSlotRun = (rackIdx: number, localOffsetStart: number, takeCount: number): SlotRunSpec => {
      const loc = assignmentLabelOfRack[rackIdx];
      if (fullRackHasNoExcluded && localOffsetStart === 0 && takeCount === allPositions.length) {
        return { location: loc, uPatterns: emptyUPatterns };
      }
      const cacheKey = localOffsetStart * 4096 + takeCount;
      let uPatterns = uPatternCache.get(cacheKey);
      if (!uPatterns) {
        const usedPositions = allPositions.slice(localOffsetStart, localOffsetStart + takeCount);
        const usedSet = new Set(usedPositions);
        const excluded = allSameCatInRack.filter((u) => !usedSet.has(u));
        uPatterns = excluded.length === 0 ? emptyUPatterns : uRangesAvoidingExcluded(usedPositions, excluded);
        uPatternCache.set(cacheKey, uPatterns);
      }
      return { location: loc, uPatterns };
    };

    if (group.partitions.length === 0) {
      const labelName = pickUniqueLabelName(`${group.name}_slot`);
      const slotRuns: SlotRunSpec[] = [];
      for (const run of runs) {
        const slice = racks[run.rackIdx].slices[sliceIdx];
        const localOffset = run.memberStart - slice.memberStart;
        slotRuns.push(buildSlotRun(run.rackIdx, localOffset, run.count));
      }
      deviceLabels.push({
        name: labelName,
        values: [{ value: '1', match: compressSlotRunsToMatch(slotRuns, rowDirByRowName) }],
      });
      const order: SynthesizedMappingOrder[] = [
        { by: `${labelName}.entry` },
        ...(emitRowDir ? [{ by: 'location', dir: '${label.row_dir}' }] : [{ by: 'location' }]),
        { by: 'u', dir: 'desc' },
      ];
      mapping.push({
        group: group.name,
        members: [{ select: { [labelName]: '*' } }],
        order,
      });
      continue;
    }

    // Partitioned group: build primary label for `p0` and check whether inner partitions derive from `${set.K.index}`.
    const p0 = group.partitions[0];
    const outerPreferredName = (countOuterKeyUsers.get(p0.key) ?? 0) === 1
      ? p0.key
      : `${group.name}_${p0.key}`;
    const outerLabelName = pickUniqueLabelName(outerPreferredName);

    const buildLabelValuesForKey = (partKey: string): SynthesizedDeviceLabelValue[] => {
      const byVal = new Map<string, SlotRunSpec[]>();
      for (const run of runs) {
        const val = run.values[partKey] ?? '1';
        const slice = racks[run.rackIdx].slices[sliceIdx];
        const localOffset = run.memberStart - slice.memberStart;
        const sr = buildSlotRun(run.rackIdx, localOffset, run.count);
        let list = byVal.get(val);
        if (!list) {
          list = [];
          byVal.set(val, list);
        }
        list.push(sr);
      }
      return [...byVal.entries()].map(([value, srList]) => ({
        value,
        match: compressSlotRunsToMatch(srList, rowDirByRowName),
      }));
    };

    deviceLabels.push({
      name: outerLabelName,
      values: buildLabelValuesForKey(p0.key),
    });

    const setKeys: Record<string, string> = {
      [p0.key]: `\${label.${outerLabelName}}`,
    };
    const selectClause: Record<string, string> = {
      [outerLabelName]: '*',
    };
    const extraOrderLabels: string[] = [];

    for (let pi = 1; pi < group.partitions.length; pi++) {
      const part = group.partitions[pi];
      // Check if `part.key` equals `String(indices[parentKey])` across every member of `group`.
      let matchedParentKey: string | undefined;
      for (let pj = pi - 1; pj >= 0; pj--) {
        const candParent = group.partitions[pj].key;
        const exactSetIndex = runs.every((run) => {
          const startIdx = run.startIndices[candParent];
          if (startIdx === undefined) return false;
          // `run.values[part.key]` is constant across `run`; so `run.count` must be 1 for it to track an incrementing index.
          return run.count === 1 && run.values[part.key] === String(startIdx);
        });
        if (exactSetIndex) {
          matchedParentKey = candParent;
          break;
        }
      }

      if (matchedParentKey) {
        setKeys[part.key] = `\${set.${matchedParentKey}.index}`;
      } else {
        const innerLabelName = pickUniqueLabelName(`${group.name}_${part.key}`);
        deviceLabels.push({
          name: innerLabelName,
          values: buildLabelValuesForKey(part.key),
        });
        setKeys[part.key] = `\${label.${innerLabelName}}`;
        selectClause[innerLabelName] = '*';
        extraOrderLabels.push(innerLabelName);
      }
    }

    const order: SynthesizedMappingOrder[] = [
      { by: outerLabelName },
      ...extraOrderLabels.map((ln) => ({ by: ln })),
      { by: `${outerLabelName}.entry` },
      ...(emitRowDir ? [{ by: 'location', dir: '${label.row_dir}' }] : [{ by: 'location' }]),
      { by: 'u', dir: 'desc' },
    ];

    mapping.push({
      group: group.name,
      members: [{ select: selectClause, set_keys: setKeys }],
      order,
    });
  }

  return { deviceLabels, mapping };
}

// ---------------------------------------------------------------------------
// 6. Spec-compliant `device_labels` + `mapping` evaluator (verification helper)
// ---------------------------------------------------------------------------

export interface EvaluatedPhysicalDevice {
  assignmentId: string;
  placementId: string;
  deviceId: string;
  category: string;
  role: string;
  location: string;
  u: number;
  labels: Record<string, string>;
  labelValueOrder: Record<string, number>;
  labelEntryOrder: Record<string, number>;
}

export interface EvaluatedGroupMember {
  device: EvaluatedPhysicalDevice;
  keys: Record<string, string>;
}

export interface PhysicalMappingEvaluation {
  devices: EvaluatedPhysicalDevice[];
  byGroup: Map<string, EvaluatedGroupMember[]>;
  problems: string[];
}

function compileSpecPattern(pattern: string): (input: string) => Record<string, string> | undefined {
  // Expand numeric brace ranges `{01-14}` / `{8-32}` first when there is no `:` capture specifier.
  let regexSrc = '^';
  const rangeChecks: { groupName: string; lo: number; hi: number; padLen: number }[] = [];
  let rangeIdx = 0;

  let pos = 0;
  while (pos < pattern.length) {
    const ch = pattern[pos];
    if (ch === '*') {
      regexSrc += '.*';
      pos += 1;
      continue;
    }
    if (ch === '?') {
      regexSrc += '.';
      pos += 1;
      continue;
    }
    if (ch === '{') {
      const close = pattern.indexOf('}', pos + 1);
      if (close > pos) {
        const body = pattern.slice(pos + 1, close);
        const colon = body.indexOf(':');
        if (colon >= 0) {
          const name = body.slice(0, colon);
          const spec = body.slice(colon + 1);
          if (/^\d+$/.test(spec)) {
            regexSrc += `(?<${name}>\\d{${Number(spec)}})`;
          } else if (spec === 'AA') {
            regexSrc += `(?<${name}>[A-Z]{2})`;
          } else if (spec === '#') {
            regexSrc += `(?<${name}>[1-9]\\d*|0)`;
          } else if (spec.includes('|')) {
            const alts = spec.split('|').map((a) => a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
            regexSrc += `(?<${name}>${alts})`;
          } else {
            regexSrc += `(?<${name}>[A-Za-z0-9]+)`;
          }
          pos = close + 1;
          continue;
        }
        const numRange = /^(\d+)-(\d+)$/.exec(body);
        if (numRange) {
          const gName = `__rng${rangeIdx++}`;
          const padLen = numRange[1].startsWith('0') && numRange[1].length > 1 ? numRange[1].length : 0;
          regexSrc += padLen > 0 ? `(?<${gName}>\\d{${padLen}})` : `(?<${gName}>\\d+)`;
          rangeChecks.push({ groupName: gName, lo: Number(numRange[1]), hi: Number(numRange[2]), padLen });
          pos = close + 1;
          continue;
        }
        if (/^[A-Za-z0-9_]+$/.test(body)) {
          regexSrc += `(?<${body}>[A-Za-z0-9]+)`;
          pos = close + 1;
          continue;
        }
      }
    }
    regexSrc += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    pos += 1;
  }
  regexSrc += '$';
  const re = new RegExp(regexSrc);

  return (input: string) => {
    const m = re.exec(input);
    if (!m) return undefined;
    const groups = m.groups ?? {};
    for (const rc of rangeChecks) {
      const raw = groups[rc.groupName];
      if (raw === undefined) return undefined;
      const n = Number(raw);
      if (n < rc.lo || n > rc.hi) return undefined;
    }
    const captures: Record<string, string> = {};
    for (const [k, v] of Object.entries(groups)) {
      if (!k.startsWith('__rng') && v !== undefined) captures[k] = v;
    }
    return captures;
  };
}

function roleMatchesPhysicalDevice(groupRole: string, dev: EvaluatedPhysicalDevice): boolean {
  if (dev.role === groupRole) return true;
  const r = groupRole.toLowerCase();
  if ((r === 'tor' || r === 'leaf' || r === 'spine' || r === 'switch') && dev.category === 'switch') return true;
  if ((r === 'server' || r === 'compute' || r === 'gpu') && dev.category === 'server') return true;
  return dev.category === r;
}

/**
 * Evaluates `device_labels` and `mapping` (`spec/10-topology-compiler.md`) against every rack-mounted physical
 * device in `layout.assignments`, verifying member counts, partition sizes, and collision-free group assignment.
 */
export function evaluatePhysicalTopoMapping(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
  topo: VirtualTopo,
  deviceLabels: readonly SynthesizedDeviceLabel[],
  mapping: readonly SynthesizedGroupMapping[],
  options?: { dcCode?: string },
): PhysicalMappingEvaluation {
  const dcCode = options?.dcCode ?? topo.dc?.id ?? '';
  const devices: EvaluatedPhysicalDevice[] = [];

  const mountedByDesign = new Map<
    RackDesign,
    { placementId: string; deviceId: string; category: string; u: number }[] | null
  >();

  for (const a of layout.assignments) {
    const design = designs(a.designId);
    if (!design) continue;
    let mounted = mountedByDesign.get(design);
    if (mounted === undefined) {
      const tpl = lib.racks.get(design.templateId);
      if (!tpl || rackRole(tpl.kind) !== 'it') {
        mounted = null;
      } else {
        mounted = [];
        for (const p of expandPlacements(lib, design)) {
          if (p.mount.kind !== 'rack' || isUnmountedPlacementInstance(lib, design, p.id)) continue;
          const dev = lib.devices.get(p.deviceId);
          mounted.push({
            placementId: p.id,
            deviceId: p.deviceId,
            category: dev?.category ?? 'other',
            u: p.mount.position,
          });
        }
      }
      mountedByDesign.set(design, mounted);
    }
    if (!mounted) continue;
    for (const mp of mounted) {
      devices.push({
        assignmentId: a.id,
        placementId: mp.placementId,
        deviceId: mp.deviceId,
        category: mp.category,
        role: mp.category,
        location: a.label,
        u: mp.u,
        labels: {},
        labelValueOrder: {},
        labelEntryOrder: {},
      });
    }
  }

  const patternCache = new Map<string, (s: string) => Record<string, string> | undefined>();
  const getMatcher = (pat: string) => {
    let fn = patternCache.get(pat);
    if (!fn) {
      fn = compileSpecPattern(pat);
      patternCache.set(pat, fn);
    }
    return fn;
  };

  const getField = (d: EvaluatedPhysicalDevice, field: string): string | undefined => {
    if (field === 'role') return d.role;
    if (field === 'location') return d.location;
    if (field === 'u') return String(d.u);
    if (field === 'dc_code') return dcCode;
    return d.labels[field];
  };

  const matchSingleClause = (
    d: EvaluatedPhysicalDevice,
    clause: LabelMatchClause,
  ): { captures: Record<string, string>; listEntryIdx: number } | undefined => {
    const captures: Record<string, string> = {};
    let listEntryIdx = 0;
    for (const [field, patOrList] of Object.entries(clause)) {
      const actual = getField(d, field);
      if (actual === undefined) return undefined;
      if (Array.isArray(patOrList)) {
        let matchedIdx = -1;
        for (let i = 0; i < patOrList.length; i++) {
          const cap = getMatcher(patOrList[i])(actual);
          if (cap) {
            Object.assign(captures, cap);
            matchedIdx = i;
            break;
          }
        }
        if (matchedIdx < 0) return undefined;
        listEntryIdx = matchedIdx;
      } else {
        const cap = getMatcher(patOrList)(actual);
        if (!cap) return undefined;
        Object.assign(captures, cap);
      }
    }
    return { captures, listEntryIdx };
  };

  // Index physical devices by `location` so exact / brace-range location clauses evaluate in O(matched racks).
  const devicesByLocation = new Map<string, EvaluatedPhysicalDevice[]>();
  for (const dev of devices) {
    let list = devicesByLocation.get(dev.location);
    if (!list) {
      list = [];
      devicesByLocation.set(dev.location, list);
    }
    list.push(dev);
  }
  const allLocations = [...devicesByLocation.keys()];

  const expandExactLocationPattern = (pat: string): string[] | undefined => {
    if (pat.includes('*') || pat.includes('?') || pat.includes(':')) return undefined;
    const brace = /^([^{}]*)\{(\d+)-(\d+)\}([^{}]*)$/.exec(pat);
    if (!brace) return pat.includes('{') ? undefined : [pat];
    const lo = Number(brace[2]);
    const hi = Number(brace[3]);
    if (hi < lo || hi - lo > 256) return undefined;
    const pad = brace[2].startsWith('0') && brace[2].length > 1 ? brace[2].length : 0;
    const out: string[] = [];
    for (let n = lo; n <= hi; n++) {
      out.push(`${brace[1]}${String(n).padStart(pad, '0')}${brace[4]}`);
    }
    return out;
  };

  // Evaluate `device_labels` in order for every physical device, matching `location` once per rack.
  const devicesWithLabel = new Map<string, EvaluatedPhysicalDevice[]>();
  for (const labelDef of deviceLabels) {
    const labeledHere: EvaluatedPhysicalDevice[] = [];
    for (let vIdx = 0; vIdx < labelDef.values.length; vIdx++) {
      const vDef = labelDef.values[vIdx];
      const hasTemplateVar = vDef.value.includes('${');
      const clauses = Array.isArray(vDef.match) ? vDef.match : [vDef.match];

      for (let cIdx = 0; cIdx < clauses.length; cIdx++) {
        const clause = clauses[cIdx];
        const clauseKeys = Object.keys(clause);
        const locationOnly = clauseKeys.length === 1 && clause.location !== undefined && !hasTemplateVar;
        const locSpec = clause.location;

        if (locationOnly && typeof locSpec === 'string') {
          const exactLocs = expandExactLocationPattern(locSpec);
          const matchedLocs = exactLocs ?? allLocations.filter((loc) => !!getMatcher(locSpec)(loc));
          const entryOrder = Array.isArray(vDef.match) ? cIdx : 0;
          for (const loc of matchedLocs) {
            const bucket = devicesByLocation.get(loc);
            if (!bucket) continue;
            for (const dev of bucket) {
              if (Object.hasOwn(dev.labels, labelDef.name)) continue;
              dev.labels[labelDef.name] = vDef.value;
              dev.labelValueOrder[labelDef.name] = vIdx;
              dev.labelEntryOrder[labelDef.name] = entryOrder;
              labeledHere.push(dev);
            }
          }
          continue;
        }

        if (locationOnly && Array.isArray(locSpec)) {
          for (let pIdx = 0; pIdx < locSpec.length; pIdx++) {
            const pat = locSpec[pIdx];
            const exactLocs = expandExactLocationPattern(pat);
            const matchedLocs = exactLocs ?? allLocations.filter((loc) => !!getMatcher(pat)(loc));
            const entryOrder = Array.isArray(vDef.match) ? cIdx : pIdx;
            for (const loc of matchedLocs) {
              const bucket = devicesByLocation.get(loc);
              if (!bucket) continue;
              for (const dev of bucket) {
                if (Object.hasOwn(dev.labels, labelDef.name)) continue;
                dev.labels[labelDef.name] = vDef.value;
                dev.labelValueOrder[labelDef.name] = vIdx;
                dev.labelEntryOrder[labelDef.name] = entryOrder;
                labeledHere.push(dev);
              }
            }
          }
          continue;
        }

        let candidateDevs: EvaluatedPhysicalDevice[] | undefined;
        if (typeof locSpec === 'string') {
          const exactLocs = expandExactLocationPattern(locSpec);
          const matchedLocs = exactLocs ?? allLocations.filter((loc) => !!getMatcher(locSpec)(loc));
          candidateDevs = [];
          for (const loc of matchedLocs) {
            const bucket = devicesByLocation.get(loc);
            if (bucket) candidateDevs.push(...bucket);
          }
        } else if (Array.isArray(locSpec)) {
          const candidateSet = new Set<EvaluatedPhysicalDevice>();
          for (const pat of locSpec) {
            const exactLocs = expandExactLocationPattern(pat);
            const matchedLocs = exactLocs ?? allLocations.filter((loc) => !!getMatcher(pat)(loc));
            for (const loc of matchedLocs) {
              const bucket = devicesByLocation.get(loc);
              if (bucket) for (const d of bucket) candidateSet.add(d);
            }
          }
          candidateDevs = [...candidateSet];
        }

        const pool = candidateDevs ?? devices;
        for (const dev of pool) {
          if (Object.hasOwn(dev.labels, labelDef.name)) continue;
          const res = matchSingleClause(dev, clause);
          if (!res) continue;
          const entryOrder = Array.isArray(vDef.match) ? cIdx : res.listEntryIdx;
          const rendered = hasTemplateVar
            ? vDef.value.replace(/\$\{([\w.-]+)\}/g, (_m, name: string) => {
                if (res.captures[name] !== undefined) return res.captures[name];
                return getField(dev, name) ?? '';
              })
            : vDef.value;
          dev.labels[labelDef.name] = rendered;
          dev.labelValueOrder[labelDef.name] = vIdx;
          dev.labelEntryOrder[labelDef.name] = entryOrder;
          labeledHere.push(dev);
        }
      }
    }
    devicesWithLabel.set(labelDef.name, labeledHere);
  }

  const problems: string[] = [];
  const byGroup = new Map<string, EvaluatedGroupMember[]>();
  const claimedDeviceKeys = new Map<string, string>();

  for (const mEntry of mapping) {
    const vGroup = topo.groups.find((g) => g.name === mEntry.group);
    if (!vGroup) {
      problems.push(`mapping references unknown group "${mEntry.group}"`);
      continue;
    }

    const selected: { dev: EvaluatedPhysicalDevice; rawSetKeys?: Record<string, string> }[] = [];
    const seenInGroup = new Set<string>();

    for (const batch of mEntry.members) {
      const selectKeys = Object.keys(batch.select);
      const seedPool = selectKeys.length > 0
        ? (devicesWithLabel.get(selectKeys[0]) ?? [])
        : devices;
      for (const dev of seedPool) {
        if (!roleMatchesPhysicalDevice(vGroup.role, dev)) continue;
        if (vGroup.deviceType && dev.deviceId !== vGroup.deviceType && dev.role !== vGroup.role) continue;
        let allHold = true;
        for (const [lbl, pat] of Object.entries(batch.select)) {
          const val = dev.labels[lbl];
          if (val === undefined) {
            allHold = false;
            break;
          }
          if (pat !== '*' && !getMatcher(pat)(val)) {
            allHold = false;
            break;
          }
        }
        if (!allHold) continue;
        const devKey = `${dev.assignmentId}#${dev.placementId}`;
        if (seenInGroup.has(devKey)) continue;
        seenInGroup.add(devKey);
        selected.push({ dev, rawSetKeys: batch.set_keys });
      }
    }

    const orderRules = mEntry.order ?? [{ by: 'location' }, { by: 'u', dir: 'desc' }];
    selected.sort((a, b) => {
      for (const rule of orderRules) {
        const rawDir = rule.dir ?? 'asc';
        const resolveDir = (d: EvaluatedPhysicalDevice) => {
          const m = /^\$\{label\.([\w.-]+)\}$/.exec(rawDir);
          const v = m ? d.labels[m[1]] : rawDir;
          return v === 'desc' ? -1 : 1;
        };
        const dirSign = resolveDir(a.dev);
        let cmp = 0;
        if (rule.by === 'u') {
          cmp = a.dev.u - b.dev.u;
        } else if (rule.by === 'location') {
          cmp = a.dev.location < b.dev.location ? -1 : a.dev.location > b.dev.location ? 1 : 0;
        } else if (rule.by.endsWith('.entry')) {
          const lbl = rule.by.slice(0, -6);
          cmp = (a.dev.labelEntryOrder[lbl] ?? 0) - (b.dev.labelEntryOrder[lbl] ?? 0);
        } else {
          cmp = (a.dev.labelValueOrder[rule.by] ?? 0) - (b.dev.labelValueOrder[rule.by] ?? 0);
        }
        if (cmp !== 0) return cmp * dirSign;
      }
      return 0;
    });

    // Evaluate `set_keys` (first `${label.X}` / literals, then `${set.K.index}` in member order).
    const bucketCounts = new Map<string, number>();
    const evaluatedMembers: EvaluatedGroupMember[] = selected.map(({ dev, rawSetKeys }) => {
      const keys: Record<string, string> = {};
      if (rawSetKeys) {
        for (const [pk, tmpl] of Object.entries(rawSetKeys)) {
          if (tmpl.includes('${set.')) continue;
          keys[pk] = tmpl.replace(/\$\{label\.([\w.-]+)\}/g, (_m, ln: string) => dev.labels[ln] ?? '');
        }
        for (const [pk, tmpl] of Object.entries(rawSetKeys)) {
          if (!tmpl.includes('${set.')) continue;
          keys[pk] = tmpl.replace(/\$\{set\.([\w.-]+)\.index\}/g, (_m, parentKey: string) => {
            const pDef = vGroup.partitions.find((x) => x.key === parentKey);
            const scope = pDef?.per?.length ? pDef.per.map((sk) => keys[sk] ?? '').join('\u0000') : '';
            const bKey = `${parentKey}\u0000${scope}\u0000${keys[parentKey] ?? ''}`;
            const next = (bucketCounts.get(bKey) ?? 0) + 1;
            bucketCounts.set(bKey, next);
            return String(next);
          });
        }
      }
      const devKey = `${dev.assignmentId}#${dev.placementId}`;
      const priorGroup = claimedDeviceKeys.get(devKey);
      if (priorGroup && priorGroup !== vGroup.name) {
        problems.push(`Physical device ${dev.location} U${dev.u} claimed by both "${priorGroup}" and "${vGroup.name}"`);
      }
      claimedDeviceKeys.set(devKey, vGroup.name);
      return { device: dev, keys };
    });

    if (evaluatedMembers.length !== vGroup.count) {
      problems.push(`Group "${vGroup.name}": expected ${vGroup.count} devices, mapped ${evaluatedMembers.length}`);
    }

    for (const p of vGroup.partitions) {
      const valCounts = new Map<string, number>();
      for (const m of evaluatedMembers) {
        const kv = m.keys[p.key];
        if (kv === undefined || kv === '') {
          problems.push(`Group "${vGroup.name}": missing partition key "${p.key}" on ${m.device.location} U${m.device.u}`);
          continue;
        }
        valCounts.set(kv, (valCounts.get(kv) ?? 0) + 1);
      }
      if (p.sizes) {
        for (const [val, expectedSz] of Object.entries(p.sizes)) {
          const actualSz = valCounts.get(val) ?? 0;
          if (actualSz !== expectedSz) {
            problems.push(`Group "${vGroup.name}" partition "${p.key}"[${val}]: expected ${expectedSz}, got ${actualSz}`);
          }
        }
      } else if (valCounts.size !== p.count) {
        problems.push(`Group "${vGroup.name}" partition "${p.key}": expected ${p.count} sets, got ${valCounts.size}`);
      } else {
        const expectedPerVal = vGroup.count / p.count;
        for (const [val, cnt] of valCounts) {
          if (cnt !== expectedPerVal) {
            problems.push(`Group "${vGroup.name}" partition "${p.key}"[${val}]: expected ${expectedPerVal}, got ${cnt}`);
          }
        }
      }
    }

    byGroup.set(vGroup.name, evaluatedMembers);
  }

  return { devices, byGroup, problems };
}

// ---------------------------------------------------------------------------
// 7. Main Synthesizer Entry Point
// ---------------------------------------------------------------------------

export function synthesizeDcLayoutFromTopo(options: SynthesizeDcLayoutOptions): SynthesizedDcLayoutResult {
  const { topo, rackDesigns, lib } = options;
  const warnings: string[] = [];
  const tiers = computeGroupTiers(topo);
  const hw = topoHardware(lib, topo);
  const allGroupNames = new Set(topo.groups.map((g) => g.name.toLowerCase()));
  const designById = new Map(rackDesigns.map((d) => [d.id, d]));

  // 1. Resolve each VGroup -> target RackDesign.
  const matchedDesignOfGroup = new Map<string, RackDesign>();
  for (const g of topo.groups) {
    const explicitId =
      options.groupRackDesignOverrides?.[g.name] ??
      (g as VGroup & { rackDesign?: string }).rackDesign;

    if (explicitId) {
      const explicit = designById.get(explicitId);
      if (!explicit) {
        warnings.push(`Group "${g.name}": rack_design "${explicitId}" was not found in project rack designs.`);
        continue;
      }
      if (!lib.racks.get(explicit.templateId)) {
        warnings.push(`Group "${g.name}": rack design "${explicit.name}" (${explicit.id}) references unknown rack template "${explicit.templateId}".`);
        continue;
      }
      if (!isItRackDesign(lib, explicit)) {
        const tplKind = lib.racks.get(explicit.templateId)?.kind ?? 'non-IT';
        warnings.push(`Group "${g.name}": rack design "${explicit.name}" (${explicit.id}) uses an infrastructure (${tplKind}) rack template instead of an IT rack template.`);
        continue;
      }
      if (!g.deviceType) {
        warnings.push(`Group "${g.name}" (${g.role}, ${g.count} devices) has no device_type; cannot resolve placements in "${explicit.name}".`);
        continue;
      }
      const explicitDev = lib.devices.get(g.deviceType);
      const explicitTpl = lib.racks.get(explicit.templateId)!;
      if (explicitDev && unitSystemProblem(explicitDev, explicitTpl)) {
        warnings.push(
          `Group "${g.name}": rack design "${explicit.name}" (${explicit.id}) uses a ${explicitTpl.unitSystem} rack template, which does not fit ${explicitDev.height.system} device "${g.deviceType}".`,
        );
        continue;
      }
      if (rackMountedPlacementsOf(lib, explicit, g.deviceType).length === 0) {
        warnings.push(`Group "${g.name}": rack design "${explicit.name}" (${explicit.id}) has 0 rack-mounted "${g.deviceType}" placements.`);
        continue;
      }
      matchedDesignOfGroup.set(g.name, explicit);
      continue;
    }

    if (!g.deviceType) {
      warnings.push(`Group "${g.name}" (${g.role}, ${g.count} devices) has no device_type; skipped from layout synthesis.`);
      continue;
    }

    const targetDev = lib.devices.get(g.deviceType);
    const candidates = rackDesigns.filter((d) => {
      if (!isItRackDesign(lib, d)) return false;
      const tpl = lib.racks.get(d.templateId);
      if (targetDev && tpl && unitSystemProblem(targetDev, tpl)) return false;
      return rackMountedPlacementsOf(lib, d, g.deviceType!).length > 0;
    });
    if (!candidates.length) {
      const unitMismatchMatch = targetDev
        ? rackDesigns.find((d) => {
            if (!isItRackDesign(lib, d)) return false;
            const tpl = lib.racks.get(d.templateId);
            return Boolean(
              tpl &&
                unitSystemProblem(targetDev, tpl) &&
                d.placements.some((p) => p.mount.kind === 'rack' && p.deviceId === g.deviceType),
            );
          })
        : undefined;
      const nonItMatch = rackDesigns.find(
        (d) => !isItRackDesign(lib, d) && rackMountedPlacementsOf(lib, d, g.deviceType!).length > 0,
      );
      if (unitMismatchMatch) {
        const tplSys = lib.racks.get(unitMismatchMatch.templateId)?.unitSystem ?? 'incompatible';
        warnings.push(
          `Group "${g.name}" (${g.count} × ${g.deviceType}): rack design "${unitMismatchMatch.name}" uses a ${tplSys} rack template, which does not fit ${targetDev!.height.system} device "${g.deviceType}".`,
        );
      } else if (nonItMatch) {
        const tplKind = lib.racks.get(nonItMatch.templateId)?.kind ?? 'non-IT';
        warnings.push(
          `Group "${g.name}" (${g.count} × ${g.deviceType}): rack design "${nonItMatch.name}" uses an infrastructure (${tplKind}) rack template; select an IT rack template for "${g.deviceType}".`,
        );
      } else {
        warnings.push(`Group "${g.name}" (${g.count} × ${g.deviceType}): no Rack Design contains rack-mounted "${g.deviceType}" placements.`);
      }
      continue;
    }

    const profileId = hw.get(g.name)?.profile?.id;
    let best = candidates[0];
    let bestScore = scoreCandidateDesign(lib, g, best, allGroupNames, profileId);
    for (let i = 1; i < candidates.length; i++) {
      const s = scoreCandidateDesign(lib, g, candidates[i], allGroupNames, profileId);
      if (s > bestScore) {
        bestScore = s;
        best = candidates[i];
      }
    }
    matchedDesignOfGroup.set(g.name, best);
  }

  // 2. Pack groups sharing a RackDesign into DesignBundles (supporting co-located distinct or shared deviceTypes).
  const groupsByDesignId = new Map<string, VGroup[]>();
  for (const g of topo.groups) {
    const d = matchedDesignOfGroup.get(g.name);
    if (!d) continue;
    let list = groupsByDesignId.get(d.id);
    if (!list) {
      list = [];
      groupsByDesignId.set(d.id, list);
    }
    list.push(g);
  }

  const bundles: DesignBundle[] = [];
  const bundleOfGroup = new Map<string, DesignBundle>();
  const sliceOfGroup = new Map<string, ResolvedGroupSlotSlice>();

  for (const [designId, coGroups] of groupsByDesignId) {
    const design = designById.get(designId)!;
    const metrics = computeRackMetrics(lib, design);
    const tileWidth = tileWidthOf(lib, design);
    const tpl = lib.racks.get(design.templateId);
    const heightMm = tpl?.heightMm ?? 2200;

    // Sub-group co-located groups by `deviceType`.
    const byDevType = new Map<string, VGroup[]>();
    for (const g of coGroups) {
      const dt = g.deviceType!;
      const list = byDevType.get(dt) ?? [];
      list.push(g);
      byDevType.set(dt, list);
    }

    const slices: ResolvedGroupSlotSlice[] = [];
    const separateOverflowGroups: { group: VGroup; allPositions: number[] }[] = [];

    for (const [dt, dtGroups] of byDevType) {
      const allPositions = rackMountedPlacementsOf(lib, design, dt).map((p) =>
        p.mount.kind === 'rack' ? p.mount.position : 1,
      );
      if (dtGroups.length === 1) {
        const g = dtGroups[0];
        slices.push({ group: g, tier: tiers.get(g.name) ?? 0, uPositions: allPositions });
        continue;
      }

      const ordered = [...dtGroups].sort(
        (a, b) => (tiers.get(b.name) ?? 0) - (tiers.get(a.name) ?? 0),
      );
      const activeCount = ordered.filter((g) => g.count > 0).length;
      if (allPositions.length < activeCount) {
        warnings.push(
          `Rack design "${design.name}" has only ${allPositions.length} "${dt}" slot(s) for ${activeCount} co-located groups (${ordered.map((g) => g.name).join(', ')}); placing excess groups in dedicated racks of "${design.name}".`,
        );
        slices.push({ group: ordered[0], tier: tiers.get(ordered[0].name) ?? 0, uPositions: allPositions });
        for (let k = 1; k < ordered.length; k++) {
          separateOverflowGroups.push({ group: ordered[k], allPositions });
        }
        continue;
      }

      const counts = allocateSharedSlots(ordered, allPositions.length);
      let cursor = 0;
      for (let k = 0; k < ordered.length; k++) {
        const take = counts[k];
        const subPositions = allPositions.slice(cursor, cursor + take);
        cursor += take;
        slices.push({
          group: ordered[k],
          tier: tiers.get(ordered[k].name) ?? 0,
          uPositions: subPositions,
        });
      }
    }

    const rackCount = slices.reduce((maxR, sl) => {
      if (sl.group.count <= 0 || sl.uPositions.length === 0) return maxR;
      return Math.max(maxR, Math.ceil(sl.group.count / sl.uPositions.length));
    }, 0);

    const bundle: DesignBundle = {
      design,
      metrics,
      tileWidth,
      heightMm,
      needsCdu: designNeedsLiquidCdu(lib, design, metrics),
      needsPower: designNeedsPowerSidecar(lib, design, metrics),
      rackCount,
      groups: slices,
    };
    bundles.push(bundle);
    for (const sl of slices) {
      bundleOfGroup.set(sl.group.name, bundle);
      sliceOfGroup.set(sl.group.name, sl);
    }

    for (const ov of separateOverflowGroups) {
      const ovSlice: ResolvedGroupSlotSlice = {
        group: ov.group,
        tier: tiers.get(ov.group.name) ?? 0,
        uPositions: ov.allPositions,
      };
      const ovRacks = ov.group.count > 0 ? Math.ceil(ov.group.count / ov.allPositions.length) : 0;
      const ovBundle: DesignBundle = {
        design,
        metrics,
        tileWidth,
        heightMm,
        needsCdu: designNeedsLiquidCdu(lib, design, metrics),
        needsPower: designNeedsPowerSidecar(lib, design, metrics),
        rackCount: ovRacks,
        groups: [ovSlice],
      };
      bundles.push(ovBundle);
      bundleOfGroup.set(ov.group.name, ovBundle);
      sliceOfGroup.set(ov.group.name, ovSlice);
    }
  }

  // Build `GroupRackPlan[]` and emit spare-slot warnings.
  const groupPlans: GroupRackPlan[] = topo.groups.map((g) => {
    const bundle = bundleOfGroup.get(g.name);
    const slice = sliceOfGroup.get(g.name);
    if (!bundle || !slice) {
      return {
        group: g.name,
        role: g.role,
        deviceType: g.deviceType,
        deviceCount: g.count,
        sharedDesign: false,
        coLocatedGroups: [g.name],
        slotsPerRack: 0,
        rackCount: 0,
        totalSlots: 0,
        spareSlots: 0,
        tileWidth: 0,
      };
    }
    const coLocatedGroups = bundle.groups.map((x) => x.group.name);
    const slotsPerRack = slice.uPositions.length;
    const totalSlots = bundle.rackCount * slotsPerRack;
    const spareSlots = Math.max(0, totalSlots - g.count);
    if (spareSlots > 0) {
      warnings.push(
        `Group "${g.name}": ${bundle.rackCount} × "${bundle.design.name}" places ${totalSlots} "${g.deviceType}" devices for ${g.count} required (${spareSlots} unused spare ${spareSlots === 1 ? 'device' : 'devices'}).`,
      );
    }
    return {
      group: g.name,
      role: g.role,
      deviceType: g.deviceType,
      deviceCount: g.count,
      designId: bundle.design.id,
      designName: bundle.design.name,
      sharedDesign: coLocatedGroups.length > 1,
      coLocatedGroups,
      slotsPerRack,
      rackCount: bundle.rackCount,
      totalSlots,
      spareSlots,
      tileWidth: bundle.tileWidth,
    };
  });

  // 3. Instantiate LogicalRacks and build compressed member runs + RackGraph.
  const logicalRacks: LogicalRack[] = [];
  const runsByGroup = new Map<string, MemberRun[]>();

  bundles.forEach((bundle, bundleIdx) => {
    const firstRackIdx = logicalRacks.length;
    for (const sl of bundle.groups) {
      runsByGroup.set(
        sl.group.name,
        buildGroupMemberRuns(sl.group, firstRackIdx, sl.uPositions.length),
      );
    }
    const maxTier = bundle.groups.reduce((m, s) => Math.max(m, s.tier), 0);
    const minTier = bundle.groups.reduce((m, s) => Math.min(m, s.tier), maxTier);
    for (let k = 0; k < bundle.rackCount; k++) {
      const slices: LogicalRackGroupSlice[] = bundle.groups.map((sl) => {
        const cap = sl.uPositions.length;
        const memberStart = Math.min(sl.group.count, k * cap);
        const memberEnd = Math.min(sl.group.count, (k + 1) * cap);
        return {
          group: sl.group,
          memberStart,
          memberEnd,
          uAllAssigned: sl.uPositions,
        };
      });
      logicalRacks.push({
        idx: logicalRacks.length,
        bundleIdx,
        design: bundle.design,
        tileWidth: bundle.tileWidth,
        heightMm: bundle.heightMm,
        typicalW: bundle.metrics.typicalW,
        maxW: bundle.metrics.maxW,
        needsCdu: bundle.needsCdu,
        needsPower: bundle.needsPower,
        maxTier,
        minTier,
        slices,
        podId: 0,
        isGlobalHub: false,
      });
    }
  });

  const graph = buildRackGraph(lib, topo, hw, runsByGroup, logicalRacks.length);
  const podCount = classifyPodsAndHubs(logicalRacks, runsByGroup, graph);
  const { podSequence, hubSequence } = buildPodAndHubSequences(logicalRacks, podCount, runsByGroup);

  // 4. Derive EffectiveDcFloorplanSpec and pack rows with 2D centre-anchored hubs + serpentine pods.
  const sidecars = resolveInfraSidecars(lib, rackDesigns);
  const rawSpec = extractRawDcSpec(topo, options.dcSpec);
  const effectiveDcSpec = deriveEffectiveDcSpec(rawSpec, podSequence, hubSequence, sidecars);

  const rowPowerW = effectiveDcSpec.rowPowerKw * 1000;
  let rowBlocks = effectiveDcSpec.rowBlocks;
  const rowsPerBlock = effectiveDcSpec.rowsPerBlock;
  const tilesPerRow = effectiveDcSpec.tilesPerRow;

  // Check single-rack budget violations against explicit constraints.
  for (const b of bundles) {
    if (b.rackCount === 0) continue;
    if (b.tileWidth > tilesPerRow + EPS) {
      warnings.push(
        `Hall capacity overflow: rack design "${b.design.name}" requires ${b.tileWidth} tiles wide, exceeding tiles_per_row (${tilesPerRow}).`,
      );
    }
    if (b.metrics.typicalW > rowPowerW + EPS) {
      warnings.push(
        `Hall capacity overflow: rack design "${b.design.name}" draws ${(b.metrics.typicalW / 1000).toFixed(1)} kW typical, exceeding row_power_kw (${effectiveDcSpec.rowPowerKw} kW).`,
      );
    }
  }

  // Partition ordered racks into row chunks respecting `(tilesPerRow, rowPowerKw)` + sidecars.
  const packIntoRowChunks = (seq: readonly LogicalRack[]): RowAccumulator[] => {
    const chunks: RowAccumulator[] = [];
    let cur = emptyRowAcc();
    for (const r of seq) {
      if (!canFitRackInRow(cur, r, tilesPerRow, rowPowerW, sidecars)) {
        chunks.push(cur);
        cur = emptyRowAcc();
      }
      pushRackToRow(cur, r);
    }
    if (cur.itRacks.length > 0) chunks.push(cur);
    return chunks;
  };

  let plannedTotalRows = rowBlocks * rowsPerBlock;
  let finalRowOrderedRacks: { racks: LogicalRack[]; dir: 'asc' | 'desc' }[] = [];

  if (plannedTotalRows <= 2 && podSequence.length > 0 && hubSequence.length > 0) {
    // Small 1–2 row hall: split hub racks across active rows and centre them at each row's Y-midpoint.
    const combinedCount = countRowsRequired([[...podSequence, ...hubSequence]], tilesPerRow, effectiveDcSpec.rowPowerKw, sidecars);
    if (combinedCount > plannedTotalRows) {
      warnings.push(
        `Hall capacity overflow: topology requires ${combinedCount} rows at ${tilesPerRow} tiles/row and ${effectiveDcSpec.rowPowerKw} kW/row, exceeding ${rowBlocks} × ${rowsPerBlock} = ${plannedTotalRows} configured row(s); expanded row blocks to place all racks.`,
      );
      rowBlocks = Math.ceil(combinedCount / rowsPerBlock);
      plannedTotalRows = rowBlocks * rowsPerBlock;
    }
    const targetRows = Math.min(plannedTotalRows, Math.max(1, combinedCount));
    const podQueue = [...podSequence];
    const hubQueue = [...hubSequence];
    for (let rIdx = 0; rIdx < plannedTotalRows; rIdx++) {
      const remRows = Math.max(1, targetRows - rIdx);
      const hubsHere = rIdx < targetRows ? hubQueue.splice(0, Math.ceil(hubQueue.length / remRows)) : [];
      const acc = emptyRowAcc();
      for (const h of hubsHere) pushRackToRow(acc, h);
      const podsHere: LogicalRack[] = [];
      while (podQueue.length > 0 && canFitRackInRow(acc, podQueue[0], tilesPerRow, rowPowerW, sidecars)) {
        const nextPod = podQueue.shift()!;
        pushRackToRow(acc, nextPod);
        podsHere.push(nextPod);
      }
      const half = Math.floor(podsHere.length / 2);
      const centered = [...podsHere.slice(0, half), ...hubsHere, ...podsHere.slice(half)];
      finalRowOrderedRacks.push({ racks: centered, dir: rIdx % 2 === 0 ? 'asc' : 'desc' });
    }
    while (podQueue.length > 0 || hubQueue.length > 0) {
      const acc = emptyRowAcc();
      while (hubQueue.length > 0 && canFitRackInRow(acc, hubQueue[0], tilesPerRow, rowPowerW, sidecars)) {
        pushRackToRow(acc, hubQueue.shift()!);
      }
      while (podQueue.length > 0 && canFitRackInRow(acc, podQueue[0], tilesPerRow, rowPowerW, sidecars)) {
        pushRackToRow(acc, podQueue.shift()!);
      }
      finalRowOrderedRacks.push({ racks: acc.itRacks, dir: finalRowOrderedRacks.length % 2 === 0 ? 'asc' : 'desc' });
      rowBlocks = Math.ceil(finalRowOrderedRacks.length / rowsPerBlock);
      plannedTotalRows = rowBlocks * rowsPerBlock;
    }
  } else {
    const hubChunks = packIntoRowChunks(hubSequence);
    // Try topping off the last hub chunk symmetrically with pod racks if room remains.
    let podHead = 0;
    let lastHubPodPrefix: LogicalRack[] = [];
    let lastHubPodSuffix: LogicalRack[] = [];
    if (hubChunks.length > 0 && podSequence.length > 0) {
      const lastHub = hubChunks[hubChunks.length - 1];
      const coreHubs = [...lastHub.itRacks];
      const borrowed: LogicalRack[] = [];
      while (podHead < podSequence.length && canFitRackInRow(lastHub, podSequence[podHead], tilesPerRow, rowPowerW, sidecars)) {
        const p = podSequence[podHead++];
        pushRackToRow(lastHub, p);
        borrowed.push(p);
      }
      if (borrowed.length > 0) {
        const half = Math.floor(borrowed.length / 2);
        lastHubPodPrefix = borrowed.slice(0, half);
        lastHubPodSuffix = borrowed.slice(half);
        lastHub.itRacks = [...lastHubPodPrefix, ...coreHubs, ...lastHubPodSuffix];
      }
    }

    const podChunks = packIntoRowChunks(podHead > 0 ? podSequence.slice(podHead) : podSequence);
    const totalChunks = hubChunks.length + podChunks.length;
    if (totalChunks > plannedTotalRows) {
      warnings.push(
        `Hall capacity overflow: topology requires ${totalChunks} rows at ${tilesPerRow} tiles/row and ${effectiveDcSpec.rowPowerKw} kW/row, exceeding ${rowBlocks} × ${rowsPerBlock} = ${plannedTotalRows} configured row(s); expanded row blocks to place all racks.`,
      );
      rowBlocks = Math.ceil(totalChunks / rowsPerBlock);
      plannedTotalRows = rowBlocks * rowsPerBlock;
    }

    // Assign `hubChunks` to the rows closest to the 2D geometric centre of the `(rowBlocks × rowsPerBlock)` hall.
    const blockPitchEst = tilesPerRow * FLOOR_TILE_MM + CROSS_AISLE_WIDTH_MM;
    const colPitchEst = 2400;
    const centerBlock = (rowBlocks - 1) / 2;
    const centerCol = (rowsPerBlock - 1) / 2;
    const rowIndicesByCentrality = Array.from({ length: plannedTotalRows }, (_, idx) => idx).sort((a, b) => {
      const ba = Math.floor(a / rowsPerBlock);
      const ca = a % rowsPerBlock;
      const bb = Math.floor(b / rowsPerBlock);
      const cb = b % rowsPerBlock;
      const da = Math.abs(ba - centerBlock) * blockPitchEst + Math.abs(ca - centerCol) * colPitchEst;
      const db = Math.abs(bb - centerBlock) * blockPitchEst + Math.abs(cb - centerCol) * colPitchEst;
      return da - db || a - b;
    });

    const hubRowMap = new Map<number, LogicalRack[]>();
    for (let i = 0; i < hubChunks.length; i++) {
      hubRowMap.set(rowIndicesByCentrality[i], hubChunks[i].itRacks);
    }

    // Serpentine row traversal order across non-hub rows: alternate `asc` / `desc` along consecutive pod rows.
    finalRowOrderedRacks = new Array(plannedTotalRows);
    let podIdx = 0;
    let snakeFlip = false;
    for (let b = 0; b < rowBlocks; b++) {
      // Serpentine across blocks too: even blocks traverse west -> east, odd blocks traverse east -> west.
      const cols = Array.from({ length: rowsPerBlock }, (_, c) => (b % 2 === 0 ? c : rowsPerBlock - 1 - c));
      for (const c of cols) {
        const rIdx = b * rowsPerBlock + c;
        if (hubRowMap.has(rIdx)) {
          finalRowOrderedRacks[rIdx] = { racks: hubRowMap.get(rIdx)!, dir: 'asc' };
          continue;
        }
        const chunk = podIdx < podChunks.length ? podChunks[podIdx++].itRacks : [];
        const dir: 'asc' | 'desc' = snakeFlip ? 'desc' : 'asc';
        if (chunk.length > 0) snakeFlip = !snakeFlip;
        finalRowOrderedRacks[rIdx] = { racks: chunk, dir };
      }
    }
  }

  // 5. Materialize `DcLayout` rows, hot/cold aisles, cross-aisles, overhead data trays, doors, and assignments.
  const rowTileDepthMm = Math.max(
    1200,
    ...bundles.map((b) => {
      const tpl = lib.racks.get(b.design.templateId);
      return tpl ? footprintTiles(tpl).deep * FLOOR_TILE_MM : 1200;
    }),
  );

  const rows: Row[] = [];
  const aisles: Aisle[] = [];
  const sequence: string[] = [];
  const trays: CableTray[] = [];
  const rowPad = Math.max(2, String(plannedTotalRows).length);

  let aisleSeq = 1;
  let traySeq = 1;
  const blockFirstBandIds: string[] = [];
  const blockLastBandIds: string[] = [];

  const lengthwiseAisleIds: string[] = [];
  const crossAisleIds: string[] = [];

  for (let b = 0; b < rowBlocks; b++) {
    let firstBand = '';
    let lastBand = '';
    const openAisle = (kind: 'cold' | 'hot'): Aisle => {
      const a: Aisle = { id: `aisle-${aisleSeq++}`, kind, widthMm: AISLE_WIDTH_MM };
      aisles.push(a);
      sequence.push(a.id);
      lengthwiseAisleIds.push(a.id);
      if (!firstBand) firstBand = a.id;
      lastBand = a.id;
      return a;
    };

    // Leading cold aisle on the west side of the block; rows alternate `west` / `east` frontFacing so adjacent
    // rows share cold intake and hot exhaust aisles cleanly.
    openAisle('cold');
    for (let c = 0; c < rowsPerBlock; c++) {
      const globalRowIdx = b * rowsPerBlock + c;
      const rowName = `R${String(globalRowIdx + 1).padStart(rowPad, '0')}`;
      const rowTileCount = Math.max(
        tilesPerRow,
        Math.ceil(
          finalRowOrderedRacks[globalRowIdx].racks.reduce((s, r) => s + r.tileWidth, 0),
        ),
      );
      const row: Row = {
        id: `row-${globalRowIdx + 1}`,
        name: rowName,
        tileCount: Math.max(2, rowTileCount),
        tileWidthMm: FLOOR_TILE_MM,
        tileDepthMm: rowTileDepthMm,
        powerBudgetKw: effectiveDcSpec.rowPowerKw,
        frontFacing: c % 2 === 0 ? 'west' : 'east',
      };
      rows.push(row);
      sequence.push(row.id);
      lastBand = row.id;

      openAisle(c % 2 === 0 ? 'hot' : 'cold');
    }

    blockFirstBandIds.push(firstBand);
    blockLastBandIds.push(lastBand);

    if (b < rowBlocks - 1) {
      const cross: Aisle = {
        id: `cross-${b + 1}`,
        kind: 'cold',
        widthMm: CROSS_AISLE_WIDTH_MM,
        cross: true,
      };
      aisles.push(cross);
      sequence.push(cross.id);
      crossAisleIds.push(cross.id);
    }
  }

  // Order lengthwise aisle trays before cross-aisle trays so `crossRoute` breaks equidistant end-tile ties in
  // favour of the aisle beside the rack's row (`spec/04-dc-layout.md`).
  for (const id of lengthwiseAisleIds) {
    trays.push({ id: `tray-${traySeq++}`, kind: 'data', overId: id, widthMm: AISLE_TRAY_WIDTH_MM });
  }
  for (const id of crossAisleIds) {
    trays.push({ id: `tray-${traySeq++}`, kind: 'data', overId: id, widthMm: AISLE_TRAY_WIDTH_MM });
  }

  const maxRowTiles = rows.reduce((m, r) => Math.max(m, r.tileCount), tilesPerRow);
  const blockWidthMm = rowsPerBlock * rowTileDepthMm + (rowsPerBlock + 1) * AISLE_WIDTH_MM;
  const blockDepthMm = Math.max(1200, maxRowTiles * FLOOR_TILE_MM);
  const totalDepthMm = rowBlocks * blockDepthMm + Math.max(0, rowBlocks - 1) * CROSS_AISLE_WIDTH_MM;

  const whitespace = {
    x: ROOM_PAD_X_MM,
    y: ROOM_PAD_Y_MM,
    widthMm: Math.max(2400, blockWidthMm),
    depthMm: Math.max(2400, totalDepthMm),
  };
  const room = {
    widthMm: whitespace.widthMm + ROOM_PAD_X_MM * 2,
    depthMm: whitespace.depthMm + ROOM_PAD_Y_MM * 2,
  };

  // Add cross-row floating data trays so cross-row traces route over trays (essential when `rowBlocks === 1`,
  // and eliminates long north/south intra-block detours on multi-block halls).
  for (let b = 0; b < rowBlocks; b++) {
    const blockY = whitespace.y + b * (blockDepthMm + CROSS_AISLE_WIDTH_MM);
    const fractions = rowBlocks === 1 && blockDepthMm >= 3600 ? [0.25, 0.5, 0.75] : [0.5];
    for (const frac of fractions) {
      const y = Math.round(blockY + Math.max(0, blockDepthMm * frac - FLOATING_TRAY_WIDTH_MM / 2));
      trays.push({
        id: `tray-${traySeq++}`,
        kind: 'data',
        widthMm: FLOATING_TRAY_WIDTH_MM,
        floating: true,
        fromId: blockFirstBandIds[b],
        toId: blockLastBandIds[b],
        y,
      });
    }
  }

  const entryDoor: Door = {
    id: 'door-1',
    name: 'Entry',
    wall: 'south',
    offsetMm: Math.max(0, Math.round((room.widthMm - DOOR_WIDTH_MM) / 2)),
    widthMm: DOOR_WIDTH_MM,
    kind: 'entry',
    swing: 'in',
  };

  const baseLayout: DcLayout = {
    schema: LAYOUT_SCHEMA,
    id: options.layoutId ?? 'layout-1',
    name: (options.layoutName ?? topo.name).trim() || 'Generated layout',
    room,
    whitespace,
    facilities: [],
    rows,
    aisles,
    sequence,
    trays,
    assignments: [],
    doors: [entryDoor],
  };

  const plan: FloorPlan = computeFloorPlan(baseLayout);

  // Place IT racks + evenly interleaved CDU / Power sidecars in each row, recording physical coordinates.
  const assignments: RackAssignment[] = [];
  const usedRackLabels = new Set<string>();
  const allocUniqueRackLabel = (rowName: string, startTile: number): string => {
    const base = rackLabel(rowName, startTile);
    if (!usedRackLabels.has(base)) {
      usedRackLabels.add(base);
      return base;
    }
    let suffix = 97;
    while (usedRackLabels.has(`${base}${String.fromCharCode(suffix)}`)) suffix += 1;
    const next = `${base}${String.fromCharCode(suffix)}`;
    usedRackLabels.add(next);
    return next;
  };

  const slotOfRack: PhysicalSlotCoord[] = new Array(logicalRacks.length);
  const rowTypicalW = new Float64Array(rows.length);
  const rowDirByRowName = new Map<string, 'asc' | 'desc'>();
  let rackSeq = 1;

  for (let rIdx = 0; rIdx < rows.length; rIdx++) {
    const row = rows[rIdx];
    const rowSpec = finalRowOrderedRacks[rIdx];
    rowDirByRowName.set(row.name, rowSpec.dir);
    const orderedNorthToSouth = rowSpec.dir === 'desc' ? [...rowSpec.racks].reverse() : rowSpec.racks;
    if (!orderedNorthToSouth.length) continue;

    let liquidMaxKw = 0;
    let powerMaxKw = 0;
    let liquidItCount = 0;
    let powerItCount = 0;
    for (const r of orderedNorthToSouth) {
      if (r.needsCdu) {
        liquidMaxKw += r.maxW / 1000;
        liquidItCount += 1;
      }
      if (r.needsPower) {
        powerMaxKw += r.maxW / 1000;
        powerItCount += 1;
      }
    }
    const { cduCount, powerCount } = sidecarCountsForRow(liquidMaxKw, powerMaxKw, sidecars);

    // Build interleaved item list (`it` | `cdu` | `power`) along north -> south.
    type RowItem =
      | { kind: 'it'; rack: LogicalRack }
      | { kind: 'cdu' }
      | { kind: 'power' };
    const items: RowItem[] = [];
    let cduPlaced = 0;
    let pwrPlaced = 0;
    let liqSeen = 0;
    let pwrSeen = 0;

    for (const r of orderedNorthToSouth) {
      items.push({ kind: 'it', rack: r });
      if (r.needsCdu && cduCount > 0) {
        liqSeen += 1;
        const target = Math.round((liqSeen * cduCount) / Math.max(1, liquidItCount));
        while (cduPlaced < target) {
          items.push({ kind: 'cdu' });
          cduPlaced += 1;
        }
      }
      if (r.needsPower && powerCount > 0) {
        pwrSeen += 1;
        const target = Math.round((pwrSeen * powerCount) / Math.max(1, powerItCount));
        while (pwrPlaced < target) {
          items.push({ kind: 'power' });
          pwrPlaced += 1;
        }
      }
    }
    while (cduPlaced < cduCount) {
      items.push({ kind: 'cdu' });
      cduPlaced += 1;
    }
    while (pwrPlaced < powerCount) {
      items.push({ kind: 'power' });
      pwrPlaced += 1;
    }

    // Grow `row.tileCount` if needed so no rack + sidecar overflows the row.
    const rowNeededTiles = items.reduce((sum, it) => {
      if (it.kind === 'it') return sum + it.rack.tileWidth;
      if (it.kind === 'cdu') return sum + sidecars.cduTiles;
      return sum + sidecars.powerTiles;
    }, 0);
    if (rowNeededTiles > row.tileCount) {
      row.tileCount = Math.ceil(rowNeededTiles);
    }

    const rowRect = plan.rects.get(row.id)!;
    // Nearest lengthwise aisle tray sits on the west side of `row` (`x = rowRect.x - AISLE_WIDTH_MM / 2`).
    const trayX = rowRect.x - AISLE_WIDTH_MM / 2;
    const legFromRackEdgeMm = AISLE_WIDTH_MM / 2;

    const rowLiquidItAssignmentIds: string[] = [];
    const rowPowerItAssignmentIds: string[] = [];
    const rowCduAssignments: RackAssignment[] = [];
    const rowPowerAssignments: RackAssignment[] = [];

    let tileCursor = 0;
    for (const it of items) {
      const startTile = Math.round(tileCursor * 2) / 2;
      if (it.kind === 'it') {
        const id = `r-${rackSeq++}`;
        const label = allocUniqueRackLabel(row.name, startTile);
        const assignmentIdx = assignments.length;
        assignments.push({
          id,
          rowId: row.id,
          startTile,
          designId: it.rack.design.id,
          label,
        });
        if (it.rack.needsCdu) rowLiquidItAssignmentIds.push(id);
        if (it.rack.needsPower) rowPowerItAssignmentIds.push(id);
        rowTypicalW[rIdx] += it.rack.typicalW;

        slotOfRack[it.rack.idx] = {
          assignmentIdx,
          rowId: row.id,
          rowIdx: rIdx,
          startTile,
          trayX,
          legFromRackEdgeMm,
          centerY: rowRect.y + (startTile + it.rack.tileWidth / 2) * row.tileWidthMm,
        };
        tileCursor += it.rack.tileWidth;
      } else if (it.kind === 'cdu' && sidecars.cduDesign) {
        const id = `r-${rackSeq++}`;
        const label = allocUniqueRackLabel(row.name, startTile);
        const a: RackAssignment = {
          id,
          rowId: row.id,
          startTile,
          designId: sidecars.cduDesign.id,
          label,
        };
        assignments.push(a);
        rowCduAssignments.push(a);
        rowTypicalW[rIdx] += sidecars.cduTypicalW;
        tileCursor += sidecars.cduTiles;
      } else if (it.kind === 'power' && sidecars.powerDesign) {
        const id = `r-${rackSeq++}`;
        const label = allocUniqueRackLabel(row.name, startTile);
        const a: RackAssignment = {
          id,
          rowId: row.id,
          startTile,
          designId: sidecars.powerDesign.id,
          label,
        };
        assignments.push(a);
        rowPowerAssignments.push(a);
        rowTypicalW[rIdx] += sidecars.powerTypicalW;
        tileCursor += sidecars.powerTiles;
      }
    }

    // Pool all sidecars in the row into one balanced `InfraGroup` with O(row) total `serves` entries:
    // the first sidecar lists all target IT racks of the row, and remaining sidecars link to `targetItIds[0]`.
    const linkSidecarsForRow = (infraList: RackAssignment[], targetItIds: readonly string[]) => {
      if (!infraList.length || !targetItIds.length) return;
      infraList[0].serves = [...targetItIds];
      const anchor = [targetItIds[0]];
      for (let sIdx = 1; sIdx < infraList.length; sIdx++) {
        infraList[sIdx].serves = anchor;
      }
    };
    linkSidecarsForRow(rowCduAssignments, rowLiquidItAssignmentIds);
    linkSidecarsForRow(rowPowerAssignments, rowPowerItAssignmentIds);
  }

  // Recompute whitespace/room depth if any row grew its `tileCount`.
  const finalMaxTiles = rows.reduce((m, r) => Math.max(m, r.tileCount), tilesPerRow);
  if (finalMaxTiles > maxRowTiles) {
    const grownBlockDepth = finalMaxTiles * FLOOR_TILE_MM;
    baseLayout.whitespace.depthMm = rowBlocks * grownBlockDepth + Math.max(0, rowBlocks - 1) * CROSS_AISLE_WIDTH_MM;
    baseLayout.room.depthMm = baseLayout.whitespace.depthMm + ROOM_PAD_Y_MM * 2;
  }

  const finalPlan = computeFloorPlan(baseLayout);
  const crossBandYById = new Map<string, number>();
  for (const b of finalPlan.bands) {
    if (b.cross) crossBandYById.set(b.id, b.rect.y + b.rect.depthMm / 2);
  }
  const horizTrayYsList: number[] = [];
  for (const t of trays) {
    if (t.floating && t.y !== undefined) {
      horizTrayYsList.push(t.y + t.widthMm / 2);
    } else if (t.overId) {
      const cy = crossBandYById.get(t.overId);
      if (cy !== undefined) horizTrayYsList.push(cy);
    }
  }
  const horizTrayYs = new Float64Array(horizTrayYsList);
  horizTrayYs.sort();

  // 6. Run fast pairwise swap refinement (`V <= 240`) and synchronize `assignments` `designId` + `serves`.
  refineRackPlacementBySwaps(logicalRacks, slotOfRack, rowTypicalW, rowPowerW, graph, horizTrayYs);
  for (let i = 0; i < logicalRacks.length; i++) {
    const slot = slotOfRack[i];
    assignments[slot.assignmentIdx].designId = logicalRacks[i].design.id;
  }

  const layout: DcLayout = {
    ...baseLayout,
    assignments,
  };

  // 7. Compute cable length stats and synthesize `device_labels` + `mapping` from final rack locations.
  const cableStats = computeCableLengthStatsFromGraph(logicalRacks, slotOfRack, graph, horizTrayYs);
  const assignmentLabelOfRack = logicalRacks.map((r) => assignments[slotOfRack[r.idx].assignmentIdx].label);
  const { deviceLabels, mapping } = synthesizeLabelsAndMapping(
    lib,
    topo,
    bundles,
    logicalRacks,
    assignmentLabelOfRack,
    runsByGroup,
    rowDirByRowName,
  );

  return {
    layout,
    effectiveDcSpec,
    groupPlans,
    deviceLabels,
    mapping,
    cableStats,
    averageCableLengthM: cableStats.averageCrossRackLengthM,
    warnings,
  };
}
