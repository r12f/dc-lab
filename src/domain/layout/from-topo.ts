import { computeRackMetrics, type RackMetrics } from '../design/metrics';
import { expandPlacements, isUnmountedPlacement, isUnmountedPlacementInstance, unitSystemProblem } from '../design/placement';
import { placedDevice } from '../design/sizing';
import type { Placement, RackDesign } from '../design/types';
import type { Library } from '../library/library';
import { FLOOR_TILE_MM as IMPORTED_FLOOR_TILE_MM, footprintTiles } from '../rack/side-elements';
const FLOOR_TILE_MM = +IMPORTED_FLOOR_TILE_MM;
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
  const nParts = group.partitions.length;
  const blocks: PartBlock[] = [];
  if (nParts === 0) {
    blocks.push({ count: group.count, values: {} });
  } else {
    let maxIdx = 0;
    for (let d = 0; d < nParts; d++) {
      const c = group.partitions[d].count;
      if (c && c > maxIdx) maxIdx = c;
    }
    const numStr = new Array<string>(maxIdx + 1);
    for (let i = 1; i <= maxIdx; i++) numStr[i] = String(i);

    const curAcc: Record<string, string> = {};
    const walk = (depth: number, subCount: number): boolean => {
      if (!Number.isInteger(subCount) || subCount < 0) return false;
      if (depth === nParts) {
        if (subCount > 0) blocks.push({ count: subCount, values: { ...curAcc } });
        return true;
      }
      const p = group.partitions[depth];
      const pKey = p.key;
      if (p.sizes) {
        const entries = Object.entries(p.sizes);
        let totalSizes = 0;
        for (let i = 0; i < entries.length; i++) totalSizes += entries[i][1];
        if (totalSizes <= 0 || totalSizes !== group.count) return false;
        for (let i = 0; i < entries.length; i++) {
          const [val, sz] = entries[i];
          const childCount = depth === 0 ? sz : (sz * subCount) / totalSizes;
          curAcc[pKey] = val;
          if (!walk(depth + 1, childCount)) return false;
        }
        return true;
      }
      if (!Number.isInteger(p.count) || p.count <= 0) return false;
      const childCount = subCount / p.count;
      for (let i = 1; i <= p.count; i++) {
        curAcc[pKey] = numStr[i];
        if (!walk(depth + 1, childCount)) return false;
      }
      return true;
    };
    let totalBuilt = 0;
    if (walk(0, group.count)) {
      for (let i = 0; i < blocks.length; i++) totalBuilt += blocks[i].count;
    } else {
      totalBuilt = -1;
    }
    if (totalBuilt !== group.count) {
      blocks.length = 0;
      blocks.push({ count: group.count, values: {} });
    }
  }

  // Split partition blocks along physical rack boundaries (`slotsPerRack`) so every `MemberRun` sits in 1 rack.
  const bucketCounters = new Map<string, number>();
  const runs: MemberRun[] = [];
  let memberCursor = 0;
  const bucketScratch = new Array<string>(nParts);

  for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
    const blk = blocks[bIdx];
    let rem = blk.count;
    for (let d = 0; d < nParts; d++) {
      const p = group.partitions[d];
      const per = p.per;
      if (per && per.length > 0) {
        let scope = blk.values[per[0]] ?? '';
        for (let k = 1; k < per.length; k++) scope += '\u0000' + (blk.values[per[k]] ?? '');
        bucketScratch[d] = `${p.key}\u0000${scope}\u0000${blk.values[p.key] ?? ''}`;
      } else {
        bucketScratch[d] = `${p.key}\u0000\u0000${blk.values[p.key] ?? ''}`;
      }
    }

    while (rem > 0) {
      const rackOffset = Math.floor(memberCursor / slotsPerRack);
      const offsetInRack = memberCursor - rackOffset * slotsPerRack;
      const take = rem < slotsPerRack - offsetInRack ? rem : slotsPerRack - offsetInRack;

      const startIndices: Record<string, number> = {};
      for (let d = 0; d < nParts; d++) {
        const bKey = bucketScratch[d];
        const cur = bucketCounters.get(bKey) ?? 0;
        startIndices[group.partitions[d].key] = cur + 1;
        bucketCounters.set(bKey, cur + take);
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

interface MeshBiclique {
  readonly racksA: Int32Array;
  readonly multA: Float32Array;
  readonly sumMultA: number;
  readonly sumSqMultA: number;
  readonly maxMultA: number;
  readonly racksB: Int32Array;
  readonly multB: Float32Array;
  readonly sumMultB: number;
  readonly sumSqMultB: number;
  readonly maxMultB: number;
  readonly unitWeight: number;
}

interface RackGraph {
  readonly vertexCount: number;
  readonly edgeU: Int32Array;
  readonly edgeV: Int32Array;
  readonly edgeW: Float32Array;
  readonly edgeCount: number;
  readonly adjOffsets: Int32Array;
  readonly adjTo: Int32Array;
  readonly adjW: Float32Array;
  readonly bicliques: readonly MeshBiclique[];
  readonly bcOffsets: Int32Array;
  readonly bcIdx: Int32Array;
  readonly bcSide: Uint8Array;
  readonly bcMult: Float32Array;
  readonly totalDegCount: Int32Array;
  readonly inRackCables: number;
}

class EdgeCollector {
  u: Int32Array;
  v: Int32Array;
  w: Float32Array;
  len = 0;
  inRackCables = 0;

  constructor(initialCap = 4096) {
    const cap = Math.max(256, initialCap);
    this.u = new Int32Array(cap);
    this.v = new Int32Array(cap);
    this.w = new Float32Array(cap);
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
      const nw = new Float32Array(nextCap);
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

  build(vertexCount: number, needAdjacency: boolean, bicliques: readonly MeshBiclique[] = []): RackGraph {
    const bcCounts = new Int32Array(vertexCount);
    const totalDegCount = new Int32Array(vertexCount);
    for (let k = 0; k < bicliques.length; k++) {
      const bc = bicliques[k];
      const lenA = bc.racksA.length;
      const lenB = bc.racksB.length;
      for (let i = 0; i < lenA; i++) {
        const u = bc.racksA[i];
        bcCounts[u] += 1;
        totalDegCount[u] += lenB;
      }
      for (let j = 0; j < lenB; j++) {
        const v = bc.racksB[j];
        bcCounts[v] += 1;
        totalDegCount[v] += lenA;
      }
    }
    const bcOffsets = new Int32Array(vertexCount + 1);
    for (let u = 0; u < vertexCount; u++) bcOffsets[u + 1] = bcOffsets[u] + bcCounts[u];
    const bcTotal = bcOffsets[vertexCount];
    const bcIdx = new Int32Array(bcTotal);
    const bcSide = new Uint8Array(bcTotal);
    const bcMult = new Float32Array(bcTotal);
    if (bcTotal > 0) {
      const bcCur = bcOffsets.slice();
      for (let k = 0; k < bicliques.length; k++) {
        const bc = bicliques[k];
        for (let i = 0; i < bc.racksA.length; i++) {
          const u = bc.racksA[i];
          const p = bcCur[u]++;
          bcIdx[p] = k;
          bcSide[p] = 0;
          bcMult[p] = bc.multA[i];
        }
        for (let j = 0; j < bc.racksB.length; j++) {
          const v = bc.racksB[j];
          const p = bcCur[v]++;
          bcIdx[p] = k;
          bcSide[p] = 1;
          bcMult[p] = bc.multB[j];
        }
      }
    }

    if (vertexCount === 0 || this.len === 0) {
      return {
        vertexCount,
        edgeU: new Int32Array(0),
        edgeV: new Int32Array(0),
        edgeW: new Float32Array(0),
        edgeCount: 0,
        adjOffsets: new Int32Array(needAdjacency ? vertexCount + 1 : 0),
        adjTo: new Int32Array(0),
        adjW: new Float32Array(0),
        bicliques,
        bcOffsets,
        bcIdx,
        bcSide,
        bcMult,
        totalDegCount,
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
        adjOffsets: new Int32Array(0),
        adjTo: new Int32Array(0),
        adjW: new Float32Array(0),
        bicliques,
        bcOffsets,
        bcIdx,
        bcSide,
        bcMult,
        totalDegCount,
        inRackCables: this.inRackCables,
      };
    }

    // Bucket raw edges by `lo` and deduplicate in-place inside `this.u / this.v / this.w` in O(V + rawLen).
    const rawLen = this.len;
    const rawU = this.u;
    const rawV = this.v;
    const rawW = this.w;

    const counts = new Int32Array(vertexCount);
    for (let i = 0; i < rawLen; i++) counts[rawU[i]] += 1;
    const offsets = new Int32Array(vertexCount + 1);
    for (let u = 0; u < vertexCount; u++) offsets[u + 1] = offsets[u] + counts[u];
    const cursor = offsets.slice();
    const sortedV = new Int32Array(rawLen);
    const sortedW = new Float32Array(rawLen);
    for (let i = 0; i < rawLen; i++) {
      const pos = cursor[rawU[i]]++;
      sortedV[pos] = rawV[i];
      sortedW[pos] = rawW[i];
    }

    const degCounts = new Int32Array(vertexCount);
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
          rawW[slotOf[v]] += w;
        } else {
          stamp[v] = u;
          slotOf[v] = uniqueLen;
          rawU[uniqueLen] = u;
          rawV[uniqueLen] = v;
          rawW[uniqueLen] = w;
          degCounts[u] += 1;
          degCounts[v] += 1;
          uniqueLen += 1;
        }
      }
    }

    for (let u = 0; u < vertexCount; u++) totalDegCount[u] += degCounts[u];

    // Release oversized backing buffers so cached `RackGraph` does not pin slack capacity.
    const shouldCompact = uniqueLen * 4 < rawU.length * 3;
    const edgeU = shouldCompact ? rawU.slice(0, uniqueLen) : rawU.subarray(0, uniqueLen);
    const edgeV = shouldCompact ? rawV.slice(0, uniqueLen) : rawV.subarray(0, uniqueLen);
    const edgeW = shouldCompact ? rawW.slice(0, uniqueLen) : rawW.subarray(0, uniqueLen);

    const adjOffsets = new Int32Array(vertexCount + 1);
    for (let u = 0; u < vertexCount; u++) adjOffsets[u + 1] = adjOffsets[u] + degCounts[u];
    const adjCursor = adjOffsets.slice();
    const adjTo = new Int32Array(uniqueLen * 2);
    const adjW = new Float32Array(uniqueLen * 2);
    for (let i = 0; i < uniqueLen; i++) {
      const a = edgeU[i];
      const b = edgeV[i];
      const w = edgeW[i];
      const pa = adjCursor[a]++;
      adjTo[pa] = b;
      adjW[pa] = w;
      const pb = adjCursor[b]++;
      adjTo[pb] = a;
      adjW[pb] = w;
    }

    return {
      vertexCount,
      edgeU,
      edgeV,
      edgeW,
      edgeCount: uniqueLen,
      adjOffsets,
      adjTo,
      adjW,
      bicliques,
      bcOffsets,
      bcIdx,
      bcSide,
      bcMult,
      totalDegCount,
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

  const collector = new EdgeCollector(Math.min(65536, Math.max(4096, vertexCount * 4)));
  const bicliques: MeshBiclique[] = [];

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

      const fLen = fSlice.rackCounts.size;
      const tLen = tSlice.rackCounts.size;
      if (fLen * tLen >= 32 && fLen >= 4 && tLen >= 2 && unitWeight > 0) {
        let overlaps = false;
        const smaller = fLen <= tLen ? fSlice.rackCounts : tSlice.rackCounts;
        const larger = fLen <= tLen ? tSlice.rackCounts : fSlice.rackCounts;
        for (const r of smaller.keys()) {
          if (larger.has(r)) {
            overlaps = true;
            break;
          }
        }
        if (!overlaps) {
          const racksA = new Int32Array(fLen);
          const multA = new Float32Array(fLen);
          let sumMultA = 0;
          let sumSqMultA = 0;
          let maxMultA = 0;
          let fi = 0;
          for (const [ra, ca] of fSlice.rackCounts) {
            racksA[fi] = ra;
            multA[fi] = ca;
            sumMultA += ca;
            sumSqMultA += ca * ca;
            if (ca > maxMultA) maxMultA = ca;
            fi += 1;
          }
          const racksB = new Int32Array(tLen);
          const multB = new Float32Array(tLen);
          let sumMultB = 0;
          let sumSqMultB = 0;
          let maxMultB = 0;
          let ti = 0;
          for (const [rb, cb] of tSlice.rackCounts) {
            racksB[ti] = rb;
            multB[ti] = cb;
            sumMultB += cb;
            sumSqMultB += cb * cb;
            if (cb > maxMultB) maxMultB = cb;
            ti += 1;
          }
          bicliques.push({
            racksA,
            multA,
            sumMultA,
            sumSqMultA,
            maxMultA,
            racksB,
            multB,
            sumMultB,
            sumSqMultB,
            maxMultB,
            unitWeight,
          });
          continue;
        }
      }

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

  return collector.build(vertexCount, true, bicliques);
}

// ---------------------------------------------------------------------------
// 3. Graph-driven clustering, 1D sequencing, narrow-window WQS row DP, & 2D placement
// ---------------------------------------------------------------------------

function sumGraphDegreesAndSquares(
  edgeU: Int32Array,
  edgeV: Int32Array,
  edgeW: Float32Array,
  edgeCount: number,
  bicliques: readonly MeshBiclique[],
  degW: Float64Array,
  sumSqW: Float64Array,
): number {
  let totalEdgeW = 0;
  for (let e = 0; e < edgeCount; e++) {
    const u = edgeU[e];
    const v = edgeV[e];
    const w = edgeW[e];
    totalEdgeW += w;
    degW[u] += w;
    degW[v] += w;
    const w2 = w * w;
    sumSqW[u] += w2;
    sumSqW[v] += w2;
  }
  for (let k = 0; k < bicliques.length; k++) {
    const bc = bicliques[k];
    const uw = bc.unitWeight;
    totalEdgeW += uw * bc.sumMultA * bc.sumMultB;
    for (let i = 0; i < bc.racksA.length; i++) {
      const u = bc.racksA[i];
      const s = uw * bc.multA[i];
      degW[u] += s * bc.sumMultB;
      sumSqW[u] += s * s * bc.sumSqMultB;
    }
    for (let j = 0; j < bc.racksB.length; j++) {
      const v = bc.racksB[j];
      const s = uw * bc.multB[j];
      degW[v] += s * bc.sumMultA;
      sumSqW[v] += s * s * bc.sumSqMultA;
    }
  }
  return totalEdgeW;
}

function sumIntraClusterWeights(
  n: number,
  edgeU: Int32Array,
  edgeV: Int32Array,
  edgeW: Float32Array,
  edgeCount: number,
  bicliques: readonly MeshBiclique[],
  clusterOf: Int32Array,
  wInCluster: Float64Array,
): void {
  for (let e = 0; e < edgeCount; e++) {
    const u = edgeU[e];
    const v = edgeV[e];
    if (clusterOf[u] === clusterOf[v]) {
      const w = edgeW[e];
      wInCluster[u] += w;
      wInCluster[v] += w;
    }
  }
  if (bicliques.length > 0) {
    const stampA = new Int32Array(n).fill(-1);
    const sumA = new Float64Array(n);
    const stampB = new Int32Array(n).fill(-1);
    const sumB = new Float64Array(n);
    for (let k = 0; k < bicliques.length; k++) {
      const bc = bicliques[k];
      const uw = bc.unitWeight;
      for (let i = 0; i < bc.racksA.length; i++) {
        const c = clusterOf[bc.racksA[i]];
        if (stampA[c] !== k) {
          stampA[c] = k;
          sumA[c] = bc.multA[i];
        } else {
          sumA[c] += bc.multA[i];
        }
      }
      for (let j = 0; j < bc.racksB.length; j++) {
        const v = bc.racksB[j];
        const c = clusterOf[v];
        if (stampA[c] === k) {
          wInCluster[v] += uw * bc.multB[j] * sumA[c];
        }
        if (stampB[c] !== k) {
          stampB[c] = k;
          sumB[c] = bc.multB[j];
        } else {
          sumB[c] += bc.multB[j];
        }
      }
      for (let i = 0; i < bc.racksA.length; i++) {
        const u = bc.racksA[i];
        const c = clusterOf[u];
        if (stampB[c] === k) {
          wInCluster[u] += uw * bc.multA[i] * sumB[c];
        }
      }
    }
  }
}

function orderRacksFromGraph(
  racks: LogicalRack[],
  graph: RackGraph,
): { clusterSequence: LogicalRack[]; hubSequence: LogicalRack[] } {
  const n = racks.length;
  if (n === 0) return { clusterSequence: [], hubSequence: [] };
  if (graph.edgeCount === 0 && graph.bicliques.length === 0) {
    for (let i = 0; i < n; i++) {
      racks[i].podId = -2;
      racks[i].isGlobalHub = false;
    }
    return { clusterSequence: [...racks], hubSequence: [] };
  }

  const { adjOffsets, adjTo, adjW, edgeU, edgeV, edgeW, edgeCount, bicliques, bcOffsets, bcIdx, bcSide, bcMult } = graph;
  const degW = new Float64Array(n);
  const sumSqW = new Float64Array(n);
  const totalEdgeW = sumGraphDegreesAndSquares(edgeU, edgeV, edgeW, edgeCount, bicliques, degW, sumSqW);

  const kEff = new Float64Array(n);
  const activeVertices: number[] = [];
  for (let i = 0; i < n; i++) {
    if (degW[i] > 0 && sumSqW[i] > 0) {
      kEff[i] = (degW[i] * degW[i]) / sumSqW[i];
      activeVertices.push(i);
    }
  }

  if (activeVertices.length === 0 || totalEdgeW <= 0) {
    for (let i = 0; i < n; i++) {
      racks[i].podId = -2;
      racks[i].isGlobalHub = false;
    }
    return { clusterSequence: [...racks], hubSequence: [] };
  }

  // Sort active vertices by ascending effective degree (`kEff`) so localized endpoints cluster before hubs.
  activeVertices.sort((a, b) => kEff[a] - kEff[b] || a - b);

  const twoM = 2 * totalEdgeW;
  const gamma = 1.05;
  const clusterOf = new Int32Array(n);
  const sigmaTot = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    clusterOf[i] = i;
    sigmaTot[i] = degW[i];
  }

  const accW = new Float64Array(n);
  const touched = new Int32Array(n);
  const stamp = new Int32Array(n).fill(-1);
  let dirty = new Uint8Array(n);
  dirty.fill(1);
  let nextDirty = new Uint8Array(n);
  let curStamp = 0;

  const liveClusterSize = new Int32Array(n).fill(1);
  let maxLiveClusterSize = 1;
  const bcSideHasMultiCluster = new Uint8Array(bicliques.length * 2);

  for (let pass = 0; pass < 3; pass++) {
    let moved = 0;
    nextDirty.fill(0);
    for (let idx = 0; idx < activeVertices.length; idx++) {
      const u = activeVertices[idx];
      if (!dirty[u]) continue;
      const ku = degW[u];
      const oldC = clusterOf[u];
      const bStart = bcOffsets[u];
      const bEnd = bcOffsets[u + 1];
      const eStart = adjOffsets[u];
      const eEnd = adjOffsets[u + 1];

      // Exact O(1) upper bound for pure-biclique global hubs (`kEff > 16`, 0 direct edges, 1 biclique):
      // no cluster on `otherSide` can exceed `scale * maxMultOther * maxLiveClusterSize`.
      if (kEff[u] > 16 && eStart === eEnd && bEnd - bStart === 1) {
        const bc = bicliques[bcIdx[bStart]];
        const maxMultOther = bcSide[bStart] === 0 ? bc.maxMultB : bc.maxMultA;
        if (bc.unitWeight * bcMult[bStart] * maxMultOther * maxLiveClusterSize < 0.25 * ku) {
          continue;
        }
      }

      sigmaTot[oldC] -= ku;

      curStamp += 1;
      let tLen = 0;
      let maxDirectW = 0;
      for (let e = eStart; e < eEnd; e++) {
        const nb = adjTo[e];
        if (degW[nb] <= 0) continue;
        const c = clusterOf[nb];
        let nextVal: number;
        if (stamp[c] !== curStamp) {
          stamp[c] = curStamp;
          nextVal = adjW[e];
          accW[c] = nextVal;
          touched[tLen++] = c;
        } else {
          nextVal = accW[c] + adjW[e];
          accW[c] = nextVal;
        }
        if (nextVal > maxDirectW) maxDirectW = nextVal;
      }

      const nullScale = (gamma * ku) / twoM;
      // Scan multi-cluster biclique sides first, then check if singleton biclique sides (`liveClusterSize === 1`)
      // could possibly exceed the best score already achieved.
      let singletonBcUpperW = 0;
      let hasSingletonBc = false;
      for (let b = bStart; b < bEnd; b++) {
        const k = bcIdx[b];
        const side = bcSide[b];
        const otherSide = side === 0 ? 1 : 0;
        const bc = bicliques[k];
        if (bcSideHasMultiCluster[k * 2 + otherSide]) {
          const otherRacks = side === 0 ? bc.racksB : bc.racksA;
          const otherMult = side === 0 ? bc.multB : bc.multA;
          const scale = bc.unitWeight * bcMult[b];
          for (let j = 0; j < otherRacks.length; j++) {
            const nb = otherRacks[j];
            if (degW[nb] <= 0) continue;
            const w = scale * otherMult[j];
            const c = clusterOf[nb];
            let nextVal: number;
            if (stamp[c] !== curStamp) {
              stamp[c] = curStamp;
              nextVal = w;
              accW[c] = nextVal;
              touched[tLen++] = c;
            } else {
              nextVal = accW[c] + w;
              accW[c] = nextVal;
            }
            if (nextVal > maxDirectW) maxDirectW = nextVal;
          }
        } else {
          hasSingletonBc = true;
          const maxOther = side === 0 ? bc.maxMultB : bc.maxMultA;
          singletonBcUpperW += bc.unitWeight * bcMult[b] * maxOther;
        }
      }

      if (hasSingletonBc && singletonBcUpperW > 0) {
        let bestSoFar = (stamp[oldC] === curStamp ? accW[oldC] : 0) - nullScale * sigmaTot[oldC];
        let bestSingletonBase = liveClusterSize[oldC] <= 1 ? Math.max(0, bestSoFar) : 0;
        let maxSingletonTouchedW = liveClusterSize[oldC] <= 1 && stamp[oldC] === curStamp ? accW[oldC] : 0;
        for (let t = 0; t < tLen; t++) {
          const c = touched[t];
          const sc = accW[c] - nullScale * sigmaTot[c];
          if (sc > bestSoFar) bestSoFar = sc;
          if (liveClusterSize[c] <= 1) {
            if (sc > bestSingletonBase) bestSingletonBase = sc;
            if (accW[c] > maxSingletonTouchedW) maxSingletonTouchedW = accW[c];
          }
        }
        const needSingletonScan =
          maxSingletonTouchedW + singletonBcUpperW >= (kEff[u] > 16 ? 0.25 * ku : 0) &&
          bestSingletonBase + singletonBcUpperW + 1e-6 >= bestSoFar;
        if (needSingletonScan) {
          for (let b = bStart; b < bEnd; b++) {
            const k = bcIdx[b];
            const side = bcSide[b];
            const otherSide = side === 0 ? 1 : 0;
            if (bcSideHasMultiCluster[k * 2 + otherSide]) continue;
            const bc = bicliques[k];
            const otherRacks = side === 0 ? bc.racksB : bc.racksA;
            const otherMult = side === 0 ? bc.multB : bc.multA;
            const scale = bc.unitWeight * bcMult[b];
            for (let j = 0; j < otherRacks.length; j++) {
              const nb = otherRacks[j];
              if (degW[nb] <= 0) continue;
              const w = scale * otherMult[j];
              const c = clusterOf[nb];
              if (stamp[c] !== curStamp) {
                stamp[c] = curStamp;
                accW[c] = w;
                touched[tLen++] = c;
              } else {
                accW[c] += w;
              }
            }
          }
        }
      }

      let bestC = oldC;
      let bestScore = (stamp[oldC] === curStamp ? accW[oldC] : 0) - nullScale * sigmaTot[oldC];

      for (let t = 0; t < tLen; t++) {
        const c = touched[t];
        const score = accW[c] - nullScale * sigmaTot[c];
        if (score > bestScore + 1e-9 || (Math.abs(score - bestScore) <= 1e-9 && c < bestC)) {
          bestScore = score;
          bestC = c;
        }
      }

      if (bestScore < -1e-9 || (kEff[u] > 16 && (stamp[bestC] === curStamp ? accW[bestC] : 0) < 0.25 * ku)) {
        bestC = sigmaTot[u] <= 1e-9 ? u : oldC;
      }

      clusterOf[u] = bestC;
      sigmaTot[bestC] += ku;
      if (bestC !== oldC) {
        moved += 1;
        liveClusterSize[oldC] -= 1;
        const newSz = (liveClusterSize[bestC] += 1);
        if (newSz > maxLiveClusterSize) maxLiveClusterSize = newSz;
        if (newSz >= 2) {
          for (let b = bStart; b < bEnd; b++) {
            bcSideHasMultiCluster[bcIdx[b] * 2 + bcSide[b]] = 1;
          }
          if (newSz === 2) {
            for (let b = bcOffsets[bestC], bE = bcOffsets[bestC + 1]; b < bE; b++) {
              bcSideHasMultiCluster[bcIdx[b] * 2 + bcSide[b]] = 1;
            }
          }
        }
        nextDirty[u] = 1;
        for (let e = eStart; e < eEnd; e++) {
          nextDirty[adjTo[e]] = 1;
        }
        for (let b = bStart; b < bEnd; b++) {
          const bc = bicliques[bcIdx[b]];
          const otherRacks = bcSide[b] === 0 ? bc.racksB : bc.racksA;
          if (otherRacks.length <= 64) {
            for (let j = 0; j < otherRacks.length; j++) nextDirty[otherRacks[j]] = 1;
          }
        }
      }
    }
    if (moved === 0) break;
    const swap = dirty;
    dirty = nextDirty;
    nextDirty = swap;
  }

  // Coalesce symmetric bipartite sub-clusters (`W_cross(cA, cB) >= 0.10 * min(SigmaA, SigmaB)` and `DeltaQ > 0`).
  const parentCluster = new Int32Array(n);
  for (let i = 0; i < n; i++) parentCluster[i] = i;
  const findRoot = (x: number): number => {
    let r = x;
    while (parentCluster[r] !== r) r = parentCluster[r];
    let cur = x;
    while (cur !== r) {
      const nxt = parentCluster[cur];
      parentCluster[cur] = r;
      cur = nxt;
    }
    return r;
  };

  // Compact non-hub clusters to coalesce symmetric bipartite sub-clusters in O(E).
  const rawClusterMemberCounts = new Int32Array(n);
  for (let i = 0; i < activeVertices.length; i++) {
    rawClusterMemberCounts[clusterOf[activeVertices[i]]] += 1;
  }
  const activeClusterIds = new Int32Array(n).fill(-1);
  const clusterSigmaList: number[] = [];
  for (let i = 0; i < activeVertices.length; i++) {
    const u = activeVertices[i];
    const c = clusterOf[u];
    // High-fanout singleton hubs (`kEff > 16`, size 1) never coalesce into local clusters.
    if (rawClusterMemberCounts[c] === 1 && kEff[u] > 16) continue;
    if (activeClusterIds[c] < 0) {
      activeClusterIds[c] = clusterSigmaList.length;
      clusterSigmaList.push(sigmaTot[c]);
    }
  }
  const cCount = clusterSigmaList.length;
  if (cCount > 1) {
    // Accumulate cross-cluster weights per compact cluster `ca < cb` across both direct edges and bicliques.
    const cRoot = new Int32Array(cCount);
    const cSig = Float64Array.from(clusterSigmaList);
    for (let c = 0; c < cCount; c++) cRoot[c] = c;
    const findCRoot = (x: number): number => {
      let r = x;
      while (cRoot[r] !== r) r = cRoot[r];
      let cur = x;
      while (cur !== r) {
        const nxt = cRoot[cur];
        cRoot[cur] = r;
        cur = nxt;
      }
      return r;
    };

    const tryMergePair = (ca: number, cb: number, wCross: number) => {
      const ra = findCRoot(ca);
      const rb = findCRoot(cb);
      if (ra === rb) return;
      const minSig = Math.min(cSig[ra], cSig[rb]);
      const dq = wCross - (gamma * cSig[ra] * cSig[rb]) / twoM;
      if (minSig > 0 && wCross >= 0.1 * minSig && dq > 1e-9) {
        const keep = ra < rb ? ra : rb;
        const drop = ra < rb ? rb : ra;
        cRoot[drop] = keep;
        cSig[keep] += cSig[drop];
      }
    };

    if (cCount <= 2048) {
      let qMat: Float32Array | null = null;
      for (let e = 0; e < edgeCount; e++) {
        const ca = activeClusterIds[clusterOf[edgeU[e]]];
        const cb = activeClusterIds[clusterOf[edgeV[e]]];
        if (ca >= 0 && cb >= 0 && ca !== cb) {
          if (!qMat) qMat = new Float32Array(cCount * cCount);
          const lo = ca < cb ? ca : cb;
          const hi = ca < cb ? cb : ca;
          qMat[lo * cCount + hi] += edgeW[e];
        }
      }
      if (bicliques.length > 0) {
        const stA = new Int32Array(cCount).fill(-1);
        const smA = new Float64Array(cCount);
        const lsA = new Int32Array(cCount);
        const stB = new Int32Array(cCount).fill(-1);
        const smB = new Float64Array(cCount);
        const lsB = new Int32Array(cCount);
        for (let k = 0; k < bicliques.length; k++) {
          const bc = bicliques[k];
          let nA = 0;
          for (let i = 0; i < bc.racksA.length; i++) {
            const c = activeClusterIds[clusterOf[bc.racksA[i]]];
            if (c < 0) continue;
            if (stA[c] !== k) { stA[c] = k; smA[c] = bc.multA[i]; lsA[nA++] = c; }
            else smA[c] += bc.multA[i];
          }
          if (nA === 0) continue;
          let nB = 0;
          for (let j = 0; j < bc.racksB.length; j++) {
            const c = activeClusterIds[clusterOf[bc.racksB[j]]];
            if (c < 0) continue;
            if (stB[c] !== k) { stB[c] = k; smB[c] = bc.multB[j]; lsB[nB++] = c; }
            else smB[c] += bc.multB[j];
          }
          if (nB === 0) continue;
          if (!qMat) qMat = new Float32Array(cCount * cCount);
          for (let ia = 0; ia < nA; ia++) {
            const ca = lsA[ia];
            const wa = smA[ca] * bc.unitWeight;
            for (let ib = 0; ib < nB; ib++) {
              const cb = lsB[ib];
              if (ca === cb) continue;
              const lo = ca < cb ? ca : cb;
              const hi = ca < cb ? cb : ca;
              qMat[lo * cCount + hi] += wa * smB[cb];
            }
          }
        }
      }
      if (qMat) {
        for (let ca = 0; ca < cCount; ca++) {
          const base = ca * cCount;
          for (let cb = ca + 1; cb < cCount; cb++) {
            const w = qMat[base + cb];
            if (w > 0) tryMergePair(ca, cb, w);
          }
        }
        let nextSingletonClusterId = cCount;
        for (let i = 0; i < activeVertices.length; i++) {
          const u = activeVertices[i];
          const cid = activeClusterIds[clusterOf[u]];
          clusterOf[u] = cid >= 0 ? findCRoot(cid) : nextSingletonClusterId++;
        }
      }
    } else {
      const qCounts = new Int32Array(cCount);
      for (let e = 0; e < edgeCount; e++) {
        const ca = activeClusterIds[clusterOf[edgeU[e]]];
        const cb = activeClusterIds[clusterOf[edgeV[e]]];
        if (ca >= 0 && cb >= 0 && ca !== cb) qCounts[ca < cb ? ca : cb] += 1;
      }
      const qOffsets = new Int32Array(cCount + 1);
      for (let c = 0; c < cCount; c++) qOffsets[c + 1] = qOffsets[c] + qCounts[c];
      const qCursor = qOffsets.slice();
      const rawLen = qOffsets[cCount];
      if (rawLen > 0) {
        const qTo = new Int32Array(rawLen);
        const qW = new Float32Array(rawLen);
        for (let e = 0; e < edgeCount; e++) {
          const a = activeClusterIds[clusterOf[edgeU[e]]];
          const b = activeClusterIds[clusterOf[edgeV[e]]];
          if (a >= 0 && b >= 0 && a !== b) {
            const lo = a < b ? a : b;
            const hi = a < b ? b : a;
            const pos = qCursor[lo]++;
            qTo[pos] = hi;
            qW[pos] = edgeW[e];
          }
        }
        const qStamp = new Int32Array(cCount).fill(-1);
        const qAcc = new Float64Array(cCount);
        const qTouched = new Int32Array(cCount);
        for (let ca = 0; ca < cCount; ca++) {
          let tLen = 0;
          for (let p = qOffsets[ca]; p < qOffsets[ca + 1]; p++) {
            const cb = qTo[p];
            if (qStamp[cb] !== ca) { qStamp[cb] = ca; qAcc[cb] = qW[p]; qTouched[tLen++] = cb; }
            else qAcc[cb] += qW[p];
          }
          for (let t = 0; t < tLen; t++) tryMergePair(ca, qTouched[t], qAcc[qTouched[t]]);
        }
        let nextSingletonClusterId = cCount;
        for (let i = 0; i < activeVertices.length; i++) {
          const u = activeVertices[i];
          const cid = activeClusterIds[clusterOf[u]];
          clusterOf[u] = cid >= 0 ? findCRoot(cid) : nextSingletonClusterId++;
        }
      }
    }
    void findRoot;
  }

  // Compute intra-cluster weight and cluster sizes to distinguish local cluster members from cross-cluster hubs.
  const clusterSizes = new Int32Array(n);
  for (let i = 0; i < activeVertices.length; i++) {
    clusterSizes[clusterOf[activeVertices[i]]] += 1;
  }
  let multiVertexClusterCount = 0;
  for (let c = 0; c < n; c++) {
    if (clusterSizes[c] >= 2) multiVertexClusterCount += 1;
  }

  const wInCluster = new Float64Array(n);
  sumIntraClusterWeights(n, edgeU, edgeV, edgeW, edgeCount, bicliques, clusterOf, wInCluster);

  const medianKEff = kEff[activeVertices[Math.floor(activeVertices.length / 2)]];
  const isHub = new Uint8Array(n);
  for (let i = 0; i < activeVertices.length; i++) {
    const u = activeVertices[i];
    if (multiVertexClusterCount >= 2) {
      if (wInCluster[u] < 0.4 * degW[u]) {
        isHub[u] = 1;
      }
    } else if (activeVertices.length >= 6 && medianKEff > 0 && kEff[u] >= 2.0 * medianKEff) {
      isHub[u] = 1;
    }
  }

  // Group non-hub active vertices by their cluster, remapping cluster IDs to `0 .. P-1` sorted by min rack `idx`.
  const membersByRawCluster = new Map<number, number[]>();
  const hubVertices: number[] = [];
  const isolatedVertices: number[] = [];

  for (let u = 0; u < n; u++) {
    if (degW[u] <= 0) {
      isolatedVertices.push(u);
    } else if (isHub[u]) {
      hubVertices.push(u);
    } else {
      const c = clusterOf[u];
      let list = membersByRawCluster.get(c);
      if (!list) {
        list = [];
        membersByRawCluster.set(c, list);
      }
      list.push(u);
    }
  }

  const rawClusters = [...membersByRawCluster.values()].sort((a, b) => a[0] - b[0]);
  const P = rawClusters.length;
  const compactPodOf = new Int32Array(n).fill(-1);
  for (let p = 0; p < P; p++) {
    for (const u of rawClusters[p]) compactPodOf[u] = p;
  }

  // Order the `P` clusters along a greedy heavy-edge chain (`W(p, q)` direct coupling, breaking ties by natural `p` order).
  const orderedPodIndices: number[] = [];
  if (P <= 2) {
    for (let p = 0; p < P; p++) orderedPodIndices.push(p);
  } else {
    const podAdjHead = new Int32Array(P).fill(-1);
    const podAdjTo: number[] = [];
    const podAdjW: number[] = [];
    const podAdjNext: number[] = [];

    const addPodEdge = (a: number, b: number, w: number) => {
      const idx = podAdjTo.length;
      podAdjTo.push(b);
      podAdjW.push(w);
      podAdjNext.push(podAdjHead[a]);
      podAdjHead[a] = idx;
    };

    if (P <= 2048) {
      let pMat: Float32Array | null = null;
      for (let e = 0; e < edgeCount; e++) {
        const pa = compactPodOf[edgeU[e]];
        const pb = compactPodOf[edgeV[e]];
        if (pa >= 0 && pb >= 0 && pa !== pb) {
          if (!pMat) pMat = new Float32Array(P * P);
          const lo = pa < pb ? pa : pb;
          const hi = pa < pb ? pb : pa;
          pMat[lo * P + hi] += edgeW[e];
        }
      }
      if (bicliques.length > 0) {
        const stA = new Int32Array(P).fill(-1);
        const smA = new Float64Array(P);
        const lsA = new Int32Array(P);
        const stB = new Int32Array(P).fill(-1);
        const smB = new Float64Array(P);
        const lsB = new Int32Array(P);
        for (let k = 0; k < bicliques.length; k++) {
          const bc = bicliques[k];
          let nA = 0;
          for (let i = 0; i < bc.racksA.length; i++) {
            const p = compactPodOf[bc.racksA[i]];
            if (p < 0) continue;
            if (stA[p] !== k) { stA[p] = k; smA[p] = bc.multA[i]; lsA[nA++] = p; }
            else smA[p] += bc.multA[i];
          }
          if (nA === 0) continue;
          let nB = 0;
          for (let j = 0; j < bc.racksB.length; j++) {
            const p = compactPodOf[bc.racksB[j]];
            if (p < 0) continue;
            if (stB[p] !== k) { stB[p] = k; smB[p] = bc.multB[j]; lsB[nB++] = p; }
            else smB[p] += bc.multB[j];
          }
          if (nB === 0) continue;
          if (!pMat) pMat = new Float32Array(P * P);
          for (let ia = 0; ia < nA; ia++) {
            const pa = lsA[ia];
            const wa = smA[pa] * bc.unitWeight;
            for (let ib = 0; ib < nB; ib++) {
              const pb = lsB[ib];
              if (pa === pb) continue;
              const lo = pa < pb ? pa : pb;
              const hi = pa < pb ? pb : pa;
              pMat[lo * P + hi] += wa * smB[pb];
            }
          }
        }
      }
      if (pMat) {
        for (let pa = 0; pa < P; pa++) {
          const base = pa * P;
          for (let pb = pa + 1; pb < P; pb++) {
            const w = pMat[base + pb];
            if (w > 0) {
              addPodEdge(pa, pb, w);
              addPodEdge(pb, pa, w);
            }
          }
        }
      }
    } else {
      const pCounts = new Int32Array(P);
      for (let e = 0; e < edgeCount; e++) {
        const pa = compactPodOf[edgeU[e]];
        const pb = compactPodOf[edgeV[e]];
        if (pa >= 0 && pb >= 0 && pa !== pb) pCounts[pa < pb ? pa : pb] += 1;
      }
      const pOff = new Int32Array(P + 1);
      for (let p = 0; p < P; p++) pOff[p + 1] = pOff[p] + pCounts[p];
      const pCur = pOff.slice();
      const pToRaw = new Int32Array(pOff[P]);
      const pWRaw = new Float64Array(pOff[P]);
      for (let e = 0; e < edgeCount; e++) {
        const pa = compactPodOf[edgeU[e]];
        const pb = compactPodOf[edgeV[e]];
        if (pa >= 0 && pb >= 0 && pa !== pb) {
          const lo = pa < pb ? pa : pb;
          const hi = pa < pb ? pb : pa;
          const slot = pCur[lo]++;
          pToRaw[slot] = hi;
          pWRaw[slot] = edgeW[e];
        }
      }
      const pStamp = new Int32Array(P).fill(-1);
      const pAcc = new Float64Array(P);
      const pTouch = new Int32Array(P);
      for (let pa = 0; pa < P; pa++) {
        let tLen = 0;
        for (let s = pOff[pa]; s < pOff[pa + 1]; s++) {
          const pb = pToRaw[s];
          if (pStamp[pb] !== pa) {
            pStamp[pb] = pa;
            pAcc[pb] = pWRaw[s];
            pTouch[tLen++] = pb;
          } else {
            pAcc[pb] += pWRaw[s];
          }
        }
        for (let t = 0; t < tLen; t++) {
          const pb = pTouch[t];
          addPodEdge(pa, pb, pAcc[pb]);
          addPodEdge(pb, pa, pAcc[pb]);
        }
      }
    }

    const visitedPod = new Uint8Array(P);
    let nextUnvisited = 0;
    while (orderedPodIndices.length < P) {
      while (nextUnvisited < P && visitedPod[nextUnvisited]) nextUnvisited += 1;
      if (nextUnvisited >= P) break;
      let cur = nextUnvisited;
      visitedPod[cur] = 1;
      orderedPodIndices.push(cur);
      while (orderedPodIndices.length < P) {
        let bestNb = -1;
        let bestW = -1;
        for (let e = podAdjHead[cur]; e >= 0; e = podAdjNext[e]) {
          const nb = podAdjTo[e];
          if (visitedPod[nb]) continue;
          const w = podAdjW[e];
          if (w > bestW + 1e-9 || (Math.abs(w - bestW) <= 1e-9 && (bestNb < 0 || nb < bestNb))) {
            bestW = w;
            bestNb = nb;
          }
        }
        if (bestNb < 0) break;
        visitedPod[bestNb] = 1;
        orderedPodIndices.push(bestNb);
        cur = bestNb;
      }
    }
  }

  // Assign final sequential `podId` (`0 .. P-1`) in chain order, and order vertices inside each cluster:
  // - Intra-cluster switches (`kEff_in > 1.5 * minKEff_in`) sit at the cluster midpoint;
  // - Seam racks coupled to `seqIdx - 1` sit at the leading edge; seam racks coupled to `seqIdx + 1` sit at the trailing edge.
  const chainPosOfPod = new Int32Array(P).fill(-1);
  for (let seqIdx = 0; seqIdx < orderedPodIndices.length; seqIdx++) {
    chainPosOfPod[orderedPodIndices[seqIdx]] = seqIdx;
  }

  // Precompute whether each biclique side contains any non-hub pod vertex so hub-only sides skip in O(1).
  const bcSideHasPod = new Uint8Array(bicliques.length * 2);
  for (let k = 0; k < bicliques.length; k++) {
    const bc = bicliques[k];
    for (let i = 0; i < bc.racksA.length; i++) {
      if (compactPodOf[bc.racksA[i]] >= 0) { bcSideHasPod[k * 2] = 1; break; }
    }
    for (let j = 0; j < bc.racksB.length; j++) {
      if (compactPodOf[bc.racksB[j]] >= 0) { bcSideHasPod[k * 2 + 1] = 1; break; }
    }
  }

  const clusterSequence: LogicalRack[] = [];
  for (let seqIdx = 0; seqIdx < orderedPodIndices.length; seqIdx++) {
    const pod = orderedPodIndices[seqIdx];
    const members = rawClusters[pod];
    members.sort((a, b) => a - b);

    let minInKEff = Infinity;
    const inKEff = new Float64Array(members.length);
    const hasPrevEdge = new Uint8Array(members.length);
    const hasNextEdge = new Uint8Array(members.length);

    for (let mIdx = 0; mIdx < members.length; mIdx++) {
      const u = members[mIdx];
      racks[u].podId = seqIdx;
      racks[u].isGlobalHub = false;
      let wSum = 0;
      let wSq = 0;
      const eStart = adjOffsets[u];
      const eEnd = adjOffsets[u + 1];
      for (let e = eStart; e < eEnd; e++) {
        const nb = adjTo[e];
        const nbPod = compactPodOf[nb];
        if (nbPod === pod) {
          const w = adjW[e];
          wSum += w;
          wSq += w * w;
        } else if (nbPod >= 0) {
          const nbSeq = chainPosOfPod[nbPod];
          if (nbSeq === seqIdx - 1) hasPrevEdge[mIdx] = 1;
          if (nbSeq === seqIdx + 1) hasNextEdge[mIdx] = 1;
        }
      }
      for (let b = bcOffsets[u], bEnd = bcOffsets[u + 1]; b < bEnd; b++) {
        const k = bcIdx[b];
        const side = bcSide[b];
        const otherSide = side === 0 ? 1 : 0;
        if (!bcSideHasPod[k * 2 + otherSide]) continue;
        const bc = bicliques[k];
        const otherRacks = side === 0 ? bc.racksB : bc.racksA;
        const otherMult = side === 0 ? bc.multB : bc.multA;
        const scale = bc.unitWeight * bcMult[b];
        for (let j = 0; j < otherRacks.length; j++) {
          const nbPod = compactPodOf[otherRacks[j]];
          if (nbPod === pod) {
            const w = scale * otherMult[j];
            wSum += w;
            wSq += w * w;
          } else if (nbPod >= 0) {
            const nbSeq = chainPosOfPod[nbPod];
            if (nbSeq === seqIdx - 1) hasPrevEdge[mIdx] = 1;
            if (nbSeq === seqIdx + 1) hasNextEdge[mIdx] = 1;
          }
        }
      }
      const ke = wSum > 0 && wSq > 0 ? (wSum * wSum) / wSq : 0;
      inKEff[mIdx] = ke;
      if (ke > 0 && ke < minInKEff) minInKEff = ke;
    }

    const leadingSeam: LogicalRack[] = [];
    const trailingSeam: LogicalRack[] = [];
    const centerAgg: LogicalRack[] = [];
    const interiorBase: LogicalRack[] = [];

    for (let mIdx = 0; mIdx < members.length; mIdx++) {
      const r = racks[members[mIdx]];
      if (Number.isFinite(minInKEff) && inKEff[mIdx] > 1.5 * minInKEff + 1e-6) {
        centerAgg.push(r);
      } else if (hasPrevEdge[mIdx] && !hasNextEdge[mIdx]) {
        leadingSeam.push(r);
      } else if (hasNextEdge[mIdx] && !hasPrevEdge[mIdx]) {
        trailingSeam.push(r);
      } else {
        interiorBase.push(r);
      }
    }

    const half = Math.floor(interiorBase.length / 2);
    clusterSequence.push(
      ...leadingSeam,
      ...interiorBase.slice(0, half),
      ...centerAgg,
      ...interiorBase.slice(half),
      ...trailingSeam,
    );
  }

  for (const u of isolatedVertices) {
    racks[u].podId = -2;
    racks[u].isGlobalHub = false;
    clusterSequence.push(racks[u]);
  }

  hubVertices.sort((a, b) => {
    const ka = Math.round(kEff[a] * 8);
    const kb = Math.round(kEff[b] * 8);
    if (kb !== ka) return kb - ka;
    return racks[a].bundleIdx - racks[b].bundleIdx || a - b;
  });
  const hubSequence: LogicalRack[] = [];
  for (const u of hubVertices) {
    racks[u].podId = -1;
    racks[u].isGlobalHub = true;
    hubSequence.push(racks[u]);
  }

  return { clusterSequence, hubSequence };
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
  const rawId = typeof raw.id === 'string' && raw.id ? raw.id : undefined;
  const posInt = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v >= 1 ? v : undefined);
  const posNum = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined);
  if (override !== undefined) {
    return {
      id: (typeof override.id === 'string' && override.id ? override.id : undefined) ?? rawId,
      rowBlocks: posInt(override.rowBlocks),
      rowsPerBlock: posInt(override.rowsPerBlock),
      tilesPerRow: posInt(override.tilesPerRow),
      rowPowerKw: posNum(override.rowPowerKw),
    };
  }
  return {
    id: rawId,
    rowBlocks: posInt(raw.rowBlocks ?? raw.row_blocks),
    rowsPerBlock: posInt(raw.rowsPerBlock ?? raw.rows_per_block),
    tilesPerRow: posInt(raw.tilesPerRow ?? raw.tiles_per_row),
    rowPowerKw: posNum(raw.rowPowerKw ?? raw.row_power_kw),
  };
}

function deriveEffectiveDcSpec(
  rawSpec: DcFloorplanSpec,
  clusterSequence: readonly LogicalRack[],
  hubSequence: readonly LogicalRack[],
  sidecars: InfraSidecarSpec,
): EffectiveDcFloorplanSpec {
  const allRacks = [...clusterSequence, ...hubSequence];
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

  // Exact minimum rows needed when packing cluster and hub sequences cleanly.
  const minRowsNeeded = countRowsRequired([clusterSequence, hubSequence], tilesPerRow, rowPowerKw, sidecars);

  let rowBlocks = rawSpec.rowBlocks;
  let rowsPerBlock = rawSpec.rowsPerBlock;

  if (rowBlocks === undefined && rowsPerBlock === undefined) {
    if (minRowsNeeded <= 6) {
      rowBlocks = 1;
      rowsPerBlock = Math.max(minRowsNeeded, minRowsNeeded >= 2 ? minRowsNeeded : 1);
    } else {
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

function sameNaturalChunkClass(a: LogicalRack, b: LogicalRack): boolean {
  if (a.isGlobalHub || b.isGlobalHub) {
    return a.isGlobalHub && b.isGlobalHub && a.bundleIdx === b.bundleIdx;
  }
  if (a.podId !== b.podId) return false;
  return a.podId >= 0 || a.bundleIdx === b.bundleIdx;
}

interface SeqSpanEdges {
  readonly lo: Int32Array;
  readonly hi: Int32Array;
  readonly w: Float32Array;
  readonly len: number;
}

function buildSeqSpanEdges(seq: readonly LogicalRack[], graph: RackGraph, maxSpan = 128): SeqSpanEdges {
  const n = seq.length;
  if (n === 0 || (graph.edgeCount === 0 && graph.bicliques.length === 0)) {
    return { lo: new Int32Array(0), hi: new Int32Array(0), w: new Float32Array(0), len: 0 };
  }
  const posInSeq = new Int32Array(graph.vertexCount).fill(-1);
  for (let i = 0; i < n; i++) posInSeq[seq[i].idx] = i;

  const { edgeU, edgeV, edgeW, edgeCount, bicliques } = graph;
  let count = 0;
  for (let e = 0; e < edgeCount; e++) {
    const pu = posInSeq[edgeU[e]];
    const pv = posInSeq[edgeV[e]];
    if (pu >= 0 && pv >= 0 && Math.abs(pu - pv) < maxSpan) count += 1;
  }
  for (let k = 0; k < bicliques.length; k++) {
    const bc = bicliques[k];
    let hasA = false;
    for (let i = 0; i < bc.racksA.length; i++) {
      if (posInSeq[bc.racksA[i]] >= 0) { hasA = true; break; }
    }
    if (!hasA) continue;
    let hasB = false;
    for (let j = 0; j < bc.racksB.length; j++) {
      if (posInSeq[bc.racksB[j]] >= 0) { hasB = true; break; }
    }
    if (!hasB) continue;
    for (let i = 0; i < bc.racksA.length; i++) {
      const pu = posInSeq[bc.racksA[i]];
      if (pu < 0) continue;
      for (let j = 0; j < bc.racksB.length; j++) {
        const pv = posInSeq[bc.racksB[j]];
        if (pv >= 0 && pu !== pv && Math.abs(pu - pv) < maxSpan) count += 1;
      }
    }
  }
  const loArr = new Int32Array(count);
  const hiArr = new Int32Array(count);
  const wArr = new Float32Array(count);
  let ptr = 0;
  for (let e = 0; e < edgeCount; e++) {
    const pu = posInSeq[edgeU[e]];
    const pv = posInSeq[edgeV[e]];
    if (pu < 0 || pv < 0) continue;
    const lo = pu < pv ? pu : pv;
    const hi = pu < pv ? pv : pu;
    if (hi - lo < maxSpan) {
      loArr[ptr] = lo;
      hiArr[ptr] = hi;
      wArr[ptr] = edgeW[e];
      ptr += 1;
    }
  }
  for (let k = 0; k < bicliques.length; k++) {
    const bc = bicliques[k];
    let hasA = false;
    for (let i = 0; i < bc.racksA.length; i++) {
      if (posInSeq[bc.racksA[i]] >= 0) { hasA = true; break; }
    }
    if (!hasA) continue;
    let hasB = false;
    for (let j = 0; j < bc.racksB.length; j++) {
      if (posInSeq[bc.racksB[j]] >= 0) { hasB = true; break; }
    }
    if (!hasB) continue;
    for (let i = 0; i < bc.racksA.length; i++) {
      const pu = posInSeq[bc.racksA[i]];
      if (pu < 0) continue;
      const wa = bc.unitWeight * bc.multA[i];
      for (let j = 0; j < bc.racksB.length; j++) {
        const pv = posInSeq[bc.racksB[j]];
        if (pv < 0 || pu === pv) continue;
        const lo = pu < pv ? pu : pv;
        const hi = pu < pv ? pv : pu;
        if (hi - lo < maxSpan) {
          loArr[ptr] = lo;
          hiArr[ptr] = hi;
          wArr[ptr] = wa * bc.multB[j];
          ptr += 1;
        }
      }
    }
  }
  return { lo: loArr, hi: hiArr, w: wArr, len: ptr };
}

/**
 * Segments a 1D rack sequence `seq` into `<= maxRows` feasible row chunks (`tiles + sidecars <= tilesPerRow`,
 * `typicalW <= rowPowerW`) maximizing total intra-row edge weight `sum_{m} sum_{u,v in row_m} w(u,v)` via
 * narrow-window dynamic programming + WQS Lagrangian row penalty when unconstrained chunks exceed `maxRows`.
 */
function segmentSequenceIntoRows(
  seq: readonly LogicalRack[],
  maxRows: number,
  tilesPerRow: number,
  rowPowerW: number,
  sidecars: InfraSidecarSpec,
  graph: RackGraph,
  precomputedEdges?: SeqSpanEdges,
): LogicalRack[][] {
  const n = seq.length;
  if (n === 0) return [];

  let minTileW = Infinity;
  for (let i = 0; i < n; i++) {
    if (seq[i].tileWidth > 0 && seq[i].tileWidth < minTileW) minTileW = seq[i].tileWidth;
  }
  if (!Number.isFinite(minTileW) || minTileW <= 0) minTileW = 1;
  const wBound = Math.max(2, Math.min(n, Math.ceil(tilesPerRow / minTileW) + 1));

  // Precompute maximum feasible exclusive end index `maxEnd[i]` for every start `i`.
  const maxEnd = new Int32Array(n);
  let wMax = 2;
  for (let i = 0; i < n; i++) {
    let itTiles = 0;
    let itTypicalW = 0;
    let liquidMaxKw = 0;
    let powerMaxKw = 0;
    let j = i;
    while (j < n && j - i < wBound) {
      const rack = seq[j];
      const nextItTiles = itTiles + rack.tileWidth;
      const nextLiqKw = liquidMaxKw + (rack.needsCdu ? rack.maxW / 1000 : 0);
      const nextPwrKw = powerMaxKw + (rack.needsPower ? rack.maxW / 1000 : 0);
      const { cduCount, powerCount } = sidecarCountsForRow(nextLiqKw, nextPwrKw, sidecars);
      const totalTiles = nextItTiles + cduCount * sidecars.cduTiles + powerCount * sidecars.powerTiles;
      const totalW = itTypicalW + rack.typicalW + cduCount * sidecars.cduTypicalW + powerCount * sidecars.powerTypicalW;
      if (j > i && (totalTiles > tilesPerRow + EPS || totalW > rowPowerW + EPS)) break;
      itTiles = nextItTiles;
      itTypicalW += rack.typicalW;
      liquidMaxKw = nextLiqKw;
      powerMaxKw = nextPwrKw;
      j += 1;
    }
    const endIdx = Math.max(i + 1, j);
    maxEnd[i] = endIdx;
    if (endIdx - i + 1 > wMax) wMax = endIdx - i + 1;
  }

  // Fast greedy minimum feasible row count `kMin`.
  let kMin = 0;
  for (let cur = 0; cur < n; cur = maxEnd[cur]) kMin += 1;
  if (maxRows <= kMin) {
    const greedyOut: LogicalRack[][] = [];
    for (let cur = 0; cur < n; cur = maxEnd[cur]) {
      greedyOut.push(seq.slice(cur, maxEnd[cur]));
    }
    return greedyOut;
  }

  // Filter graph edges to short-span edges within `wMax` along `seq` (reusing cached `precomputedEdges` when `wMax <= 128`).
  const spanEdges = precomputedEdges && wMax <= 128 ? precomputedEdges : buildSeqSpanEdges(seq, graph, wMax);
  const rightCounts = new Int32Array(n);
  for (let e = 0; e < spanEdges.len; e++) {
    const lo = spanEdges.lo[e];
    const hi = spanEdges.hi[e];
    if (hi - lo < wMax) rightCounts[hi] += 1;
  }
  for (let i = 1; i < n; i++) {
    if (sameNaturalChunkClass(seq[i - 1], seq[i])) rightCounts[i] += 1;
  }

  const rightOff = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) rightOff[i + 1] = rightOff[i] + rightCounts[i];
  const rightCur = rightOff.slice();
  const shortLeft = new Int32Array(rightOff[n]);
  const shortW = new Float64Array(rightOff[n]);

  for (let e = 0; e < spanEdges.len; e++) {
    const lo = spanEdges.lo[e];
    const hi = spanEdges.hi[e];
    if (hi - lo < wMax) {
      const slot = rightCur[hi]++;
      shortLeft[slot] = lo;
      shortW[slot] = spanEdges.w[e];
    }
  }
  const SAME_CLASS_TIE = 1e-4;
  for (let i = 1; i < n; i++) {
    if (sameNaturalChunkClass(seq[i - 1], seq[i])) {
      const slot = rightCur[i]++;
      shortLeft[slot] = i - 1;
      shortW[slot] = SAME_CLASS_TIE;
    }
  }

  // Precompute `intraFlat[b * wMax + (b - i)] = W_intra(seq[i .. b])` with contiguous unit-stride writes in L1 cache.
  const intraFlat = new Float64Array(n * wMax);
  const rolling = new Float64Array(n);
  let maxChunkIntra = 1;
  for (let b = 0; b < n; b++) {
    const winLo = Math.max(0, b - wMax + 1);
    for (let s = rightOff[b]; s < rightOff[b + 1]; s++) {
      const a = shortLeft[s];
      const w = shortW[s];
      for (let i = winLo; i <= a; i++) {
        rolling[i] += w;
      }
    }
    const bBase = b * wMax;
    for (let i = winLo; i <= b; i++) {
      const val = rolling[i];
      intraFlat[bBase + (b - i)] = val;
      if (val > maxChunkIntra) maxChunkIntra = val;
    }
  }

  const dp = new Float64Array(n + 1);
  const chunkCount = new Int32Array(n + 1);
  const prev = new Int32Array(n + 1);

  const solveForLambda = (lambda: number): number => {
    dp.fill(-Infinity);
    dp[0] = 0;
    chunkCount[0] = 0;
    prev[0] = 0;
    for (let i = 0; i < n; i++) {
      const base = dp[i] - lambda;
      const baseChunks = chunkCount[i] + 1;
      const end = maxEnd[i];
      for (let j = i + 1; j <= end; j++) {
        const b = j - 1;
        const cand = base + intraFlat[b * wMax + (b - i)];
        if (
          cand > dp[j] + 1e-12 ||
          (Math.abs(cand - dp[j]) <= 1e-12 && baseChunks < chunkCount[j])
        ) {
          dp[j] = cand;
          chunkCount[j] = baseChunks;
          prev[j] = i;
        }
      }
    }
    return chunkCount[n];
  };

  const extractChunks = (parentArr: Int32Array): LogicalRack[][] => {
    const bounds: [number, number][] = [];
    let cur = n;
    while (cur > 0) {
      const p = parentArr[cur];
      bounds.push([p, cur]);
      cur = p;
    }
    bounds.reverse();
    return bounds.map(([a, b]) => seq.slice(a, b));
  };

  if (solveForLambda(0) <= maxRows) {
    return extractChunks(prev);
  }

  // WQS binary search on Lagrangian row penalty `lambda >= 0` until `chunkCount[n] <= maxRows`.
  let lo = 0;
  let hi = maxChunkIntra + 1;
  while (solveForLambda(hi) > maxRows) {
    hi *= 2;
  }
  const bestValidPrev = prev.slice();

  for (let iter = 0; iter < 16; iter++) {
    if (hi - lo < 0.05) break;
    const mid = (lo + hi) * 0.5;
    const k = solveForLambda(mid);
    if (k <= maxRows) {
      bestValidPrev.set(prev);
      hi = mid;
      if (k === maxRows) break;
    } else {
      lo = mid;
    }
  }

  return extractChunks(bestValidPrev);
}

function accumulateDenseChunkMatrix(
  C: number,
  chunkOfRack: Int32Array,
  edgeU: Int32Array,
  edgeV: Int32Array,
  edgeW: Float32Array,
  edgeCount: number,
  bicliques: readonly MeshBiclique[],
  mat: Float32Array,
): void {
  for (let e = 0; e < edgeCount; e++) {
    const ca = chunkOfRack[edgeU[e]];
    const cb = chunkOfRack[edgeV[e]];
    if (ca >= 0 && cb >= 0 && ca !== cb) {
      const lo = ca < cb ? ca : cb;
      const hi = ca < cb ? cb : ca;
      mat[lo * C + hi] += edgeW[e];
    }
  }
  if (bicliques.length > 0) {
    const stA = new Int32Array(C).fill(-1);
    const smA = new Float64Array(C);
    const lsA = new Int32Array(C);
    const stB = new Int32Array(C).fill(-1);
    const smB = new Float64Array(C);
    const lsB = new Int32Array(C);
    for (let k = 0; k < bicliques.length; k++) {
      const bc = bicliques[k];
      let nA = 0;
      for (let i = 0; i < bc.racksA.length; i++) {
        const c = chunkOfRack[bc.racksA[i]];
        if (c < 0) continue;
        if (stA[c] !== k) { stA[c] = k; smA[c] = bc.multA[i]; lsA[nA++] = c; }
        else smA[c] += bc.multA[i];
      }
      if (nA === 0) continue;
      let nB = 0;
      for (let j = 0; j < bc.racksB.length; j++) {
        const c = chunkOfRack[bc.racksB[j]];
        if (c < 0) continue;
        if (stB[c] !== k) { stB[c] = k; smB[c] = bc.multB[j]; lsB[nB++] = c; }
        else smB[c] += bc.multB[j];
      }
      if (nB === 0) continue;
      for (let ia = 0; ia < nA; ia++) {
        const ca = lsA[ia];
        const wa = smA[ca] * bc.unitWeight;
        for (let ib = 0; ib < nB; ib++) {
          const cb = lsB[ib];
          if (ca === cb) continue;
          const lo = ca < cb ? ca : cb;
          const hi = ca < cb ? cb : ca;
          mat[lo * C + hi] += wa * smB[cb];
        }
      }
    }
  }
}

function bucketCrossChunkEdges(
  C: number,
  chunkOfRack: Int32Array,
  edgeU: Int32Array,
  edgeV: Int32Array,
  edgeW: Float32Array,
  edgeCount: number,
): { rawOff: Int32Array; rawTo: Int32Array; rawW: Float32Array } {
  const rawCounts = new Int32Array(C);
  for (let e = 0; e < edgeCount; e++) {
    const ca = chunkOfRack[edgeU[e]];
    const cb = chunkOfRack[edgeV[e]];
    if (ca >= 0 && cb >= 0 && ca !== cb) {
      rawCounts[ca < cb ? ca : cb] += 1;
    }
  }
  const rawOff = new Int32Array(C + 1);
  for (let c = 0; c < C; c++) rawOff[c + 1] = rawOff[c] + rawCounts[c];
  const rawCur = rawOff.slice();
  const rawTo = new Int32Array(rawOff[C]);
  const rawW = new Float32Array(rawOff[C]);
  for (let e = 0; e < edgeCount; e++) {
    const ca = chunkOfRack[edgeU[e]];
    const cb = chunkOfRack[edgeV[e]];
    if (ca >= 0 && cb >= 0 && ca !== cb) {
      const lo = ca < cb ? ca : cb;
      const hi = ca < cb ? cb : ca;
      const pos = rawCur[lo]++;
      rawTo[pos] = hi;
      rawW[pos] = edgeW[e];
    }
  }
  return { rawOff, rawTo, rawW };
}

/**
 * Assigns `hubChunks` and `clusterChunks` onto the `(rowBlocks × rowsPerBlock)` 2D floorplan grid to minimize
 * cross-row routed distance: high-dispersion cross-chunk hubs anchor at the 2D `L1` median, coupled cluster chunks
 * follow a 2D boustrophedon traversal, and 2-opt swaps on the compressed row graph refine row positions.
 */
function assignChunksTo2DFloorplan(
  hubChunks: readonly (readonly LogicalRack[])[],
  clusterChunks: readonly (readonly LogicalRack[])[],
  rowBlocks: number,
  rowsPerBlock: number,
  tilesPerRow: number,
  rowTileDepthMm: number,
  graph: RackGraph,
): { racks: LogicalRack[]; dir: 'asc' | 'desc' }[] {
  const totalRows = rowBlocks * rowsPerBlock;
  const allChunks: LogicalRack[][] = [
    ...hubChunks.map((c) => [...c]),
    ...clusterChunks.map((c) => [...c]),
  ];
  const C = allChunks.length;
  if (C === 0) {
    return Array.from({ length: totalRows }, () => ({ racks: [], dir: 'asc' as const }));
  }

  const colPitchMm = rowTileDepthMm + AISLE_WIDTH_MM;
  const blockPitchMm = tilesPerRow * FLOOR_TILE_MM + CROSS_AISLE_WIDTH_MM;
  const slotX = new Float64Array(totalRows);
  const slotY = new Float64Array(totalRows);
  for (let r = 0; r < totalRows; r++) {
    const b = Math.floor(r / rowsPerBlock);
    const col = r % rowsPerBlock;
    slotX[r] = col * colPitchMm;
    slotY[r] = b * blockPitchMm;
  }

  const centerBlock = (rowBlocks - 1) / 2;
  const centerCol = (rowsPerBlock - 1) / 2;
  const centerX = centerCol * colPitchMm;
  const centerY = centerBlock * blockPitchMm;

  // Build compressed chunk-to-chunk graph in a single O(E) sweep.
  const chunkOfRack = new Int32Array(graph.vertexCount).fill(-1);
  for (let cIdx = 0; cIdx < C; cIdx++) {
    const ch = allChunks[cIdx];
    for (let k = 0; k < ch.length; k++) {
      chunkOfRack[ch[k].idx] = cIdx;
    }
  }

  const cDeg = new Int32Array(C);
  const extWeight = new Float64Array(C);
  const pairA: number[] = [];
  const pairB: number[] = [];
  const pairW: number[] = [];

  if (C <= 2048) {
    // Single-pass dense upper-triangular accumulation in L2 cache (`492^2 * 4B = 968 KB`), avoiding 4.2 MB scatter!
    const mat = new Float32Array(C * C);
    accumulateDenseChunkMatrix(C, chunkOfRack, graph.edgeU, graph.edgeV, graph.edgeW, graph.edgeCount, graph.bicliques, mat);
    for (let ca = 0; ca < C; ca++) {
      const rowBase = ca * C;
      for (let cb = ca + 1; cb < C; cb++) {
        const w = mat[rowBase + cb];
        if (w > 0) {
          pairA.push(ca);
          pairB.push(cb);
          pairW.push(w);
          cDeg[ca] += 1;
          cDeg[cb] += 1;
          extWeight[ca] += w;
          extWeight[cb] += w;
        }
      }
    }
  } else {
    const { rawOff, rawTo, rawW } = bucketCrossChunkEdges(
      C,
      chunkOfRack,
      graph.edgeU,
      graph.edgeV,
      graph.edgeW,
      graph.edgeCount,
    );
    const stamp = new Int32Array(C).fill(-1);
    const acc = new Float64Array(C);
    const touched = new Int32Array(C);
    for (let ca = 0; ca < C; ca++) {
      let tLen = 0;
      for (let s = rawOff[ca]; s < rawOff[ca + 1]; s++) {
        const cb = rawTo[s];
        if (stamp[cb] !== ca) {
          stamp[cb] = ca;
          acc[cb] = rawW[s];
          touched[tLen++] = cb;
        } else {
          acc[cb] += rawW[s];
        }
      }
      for (let t = 0; t < tLen; t++) {
        const cb = touched[t];
        const w = acc[cb];
        pairA.push(ca);
        pairB.push(cb);
        pairW.push(w);
        cDeg[ca] += 1;
        cDeg[cb] += 1;
        extWeight[ca] += w;
        extWeight[cb] += w;
      }
    }
  }

  const cAdjOff = new Int32Array(C + 1);
  for (let c = 0; c < C; c++) cAdjOff[c + 1] = cAdjOff[c] + cDeg[c];
  const cCur = cAdjOff.slice();
  const cAdjTo = new Int32Array(pairA.length * 2);
  const cAdjW = new Float64Array(pairA.length * 2);
  for (let i = 0; i < pairA.length; i++) {
    const a = pairA[i];
    const b = pairB[i];
    const w = pairW[i];
    const pa = cCur[a]++;
    cAdjTo[pa] = b;
    cAdjW[pa] = w;
    const pb = cCur[b]++;
    cAdjTo[pb] = a;
    cAdjW[pb] = w;
  }

  // Initial placement:
  // - `hubChunks` (`0 .. hubChunks.length - 1`) claim the `hubChunks.length` rows closest to `(centerX, centerY)`,
  //   ordered spatially in boustrophedon order among those central slots so coupled hub planes stay adjacent.
  // - `clusterChunks` traverse remaining slots in boustrophedon order.
  const boustroRank = new Int32Array(totalRows);
  const boustroOrder: number[] = [];
  for (let b = 0; b < rowBlocks; b++) {
    if (b % 2 === 0) {
      for (let col = 0; col < rowsPerBlock; col++) {
        const r = b * rowsPerBlock + col;
        boustroRank[r] = boustroOrder.length;
        boustroOrder.push(r);
      }
    } else {
      for (let col = rowsPerBlock - 1; col >= 0; col--) {
        const r = b * rowsPerBlock + col;
        boustroRank[r] = boustroOrder.length;
        boustroOrder.push(r);
      }
    }
  }

  const rowsByCentrality = Array.from({ length: totalRows }, (_, r) => r).sort((a, b) => {
    const da = Math.abs(slotX[a] - centerX) + Math.abs(slotY[a] - centerY);
    const db = Math.abs(slotX[b] - centerX) + Math.abs(slotY[b] - centerY);
    return da - db || a - b;
  });

  const chunkAtRow = new Int32Array(totalRows).fill(-1);
  const rowOfChunk = new Int32Array(C).fill(-1);

  const H = hubChunks.length;
  if (H > 0) {
    const chosenHubRows = rowsByCentrality.slice(0, H).sort((a, b) => boustroRank[a] - boustroRank[b]);
    // Order hubChunks so highest `extWeight` sits in the dead-center slot of `chosenHubRows` while preserving plane order.
    for (let i = 0; i < H; i++) {
      const r = chosenHubRows[i];
      chunkAtRow[r] = i;
      rowOfChunk[i] = r;
    }
  }

  const freeRows = boustroOrder.filter((r) => chunkAtRow[r] < 0);
  const remChunks = C - H;
  // Center active cluster rows along `freeRows` when multi-block hall has spare empty rows; on single-block keep leading order.
  const startFree = rowBlocks > 1 && freeRows.length > remChunks
    ? Math.floor((freeRows.length - remChunks) / 2)
    : 0;
  for (let i = 0; i < remChunks; i++) {
    const cIdx = H + i;
    const r = freeRows[startFree + i];
    chunkAtRow[r] = cIdx;
    rowOfChunk[cIdx] = r;
  }

  // 2-opt swap refinement on the compressed row graph (`G_row`).
  if (C >= 2 && cAdjTo.length > 0) {
    const chunkDeltaIfMoved = (ca: number, candRow: number, ignoreChunk: number): number => {
      const curRow = rowOfChunk[ca];
      const candX = slotX[candRow];
      const candY = slotY[candRow];
      const curX = slotX[curRow];
      const curY = slotY[curRow];
      let delta = 0;
      for (let e = cAdjOff[ca], end = cAdjOff[ca + 1]; e < end; e++) {
        const nb = cAdjTo[e];
        if (nb === ignoreChunk) continue;
        const nbRow = rowOfChunk[nb];
        const nx = slotX[nbRow];
        const ny = slotY[nbRow];
        const dAfter = nbRow === candRow ? 0 : Math.abs(candX - nx) + Math.abs(candY - ny);
        const dBefore = nbRow === curRow ? 0 : Math.abs(curX - nx) + Math.abs(curY - ny);
        delta += cAdjW[e] * (dAfter - dBefore);
      }
      return delta;
    };

    const trySwapRows = (ra: number, rb: number): boolean => {
      if (ra === rb || ra < 0 || rb < 0 || ra >= totalRows || rb >= totalRows) return false;
      const ca = chunkAtRow[ra];
      const cb = chunkAtRow[rb];
      if (ca < 0 && cb < 0) return false;
      const gainA = ca >= 0 ? chunkDeltaIfMoved(ca, rb, cb) : 0;
      const gainB = cb >= 0 ? chunkDeltaIfMoved(cb, ra, ca) : 0;
      if (gainA + gainB < -1e-3) {
        chunkAtRow[ra] = cb;
        chunkAtRow[rb] = ca;
        if (ca >= 0) rowOfChunk[ca] = rb;
        if (cb >= 0) rowOfChunk[cb] = ra;
        return true;
      }
      return false;
    };

    if (totalRows <= 96) {
      for (let pass = 0; pass < 4; pass++) {
        let improved = false;
        for (let ra = 0; ra < totalRows; ra++) {
          for (let rb = ra + 1; rb < totalRows; rb++) {
            if (trySwapRows(ra, rb)) improved = true;
          }
        }
        if (!improved) break;
      }
    } else {
      const meanX = new Float64Array(C);
      const meanY = new Float64Array(C);
      for (let pass = 0; pass < 2; pass++) {
        let improved = false;
        meanX.fill(0);
        meanY.fill(0);
        for (let i = 0; i < pairA.length; i++) {
          const a = pairA[i];
          const b = pairB[i];
          const w = pairW[i];
          const ra = rowOfChunk[a];
          const rb = rowOfChunk[b];
          meanX[a] += w * slotX[rb];
          meanY[a] += w * slotY[rb];
          meanX[b] += w * slotX[ra];
          meanY[b] += w * slotY[ra];
        }
        for (let c = 0; c < C; c++) {
          if (extWeight[c] > 0) {
            meanX[c] /= extWeight[c];
            meanY[c] /= extWeight[c];
          }
        }

        const tryFilteredSwap = (ra: number, rb: number): boolean => {
          if (ra === rb || ra < 0 || rb < 0 || ra >= totalRows || rb >= totalRows) return false;
          const ca = chunkAtRow[ra];
          const cb = chunkAtRow[rb];
          if (ca < 0 && cb < 0) return false;
          // Fast O(1) L1 centroid filter before exact neighbor scan (crucial when a hub chunk has degree ~500).
          const approxA = ca >= 0
            ? extWeight[ca] * ((Math.abs(slotX[rb] - meanX[ca]) + Math.abs(slotY[rb] - meanY[ca])) -
              (Math.abs(slotX[ra] - meanX[ca]) + Math.abs(slotY[ra] - meanY[ca])))
            : 0;
          const approxB = cb >= 0
            ? extWeight[cb] * ((Math.abs(slotX[ra] - meanX[cb]) + Math.abs(slotY[ra] - meanY[cb])) -
              (Math.abs(slotX[rb] - meanX[cb]) + Math.abs(slotY[rb] - meanY[cb])))
            : 0;
          if (approxA + approxB > 0.25 * (colPitchMm + blockPitchMm) * ((ca >= 0 ? extWeight[ca] : 0) + (cb >= 0 ? extWeight[cb] : 0)) * 0.05) {
            return false;
          }
          return trySwapRows(ra, rb);
        };

        for (let ca = 0; ca < C; ca++) {
          if (extWeight[ca] <= 0) continue;
          const ra = rowOfChunk[ca];
          const wx = meanX[ca];
          const wy = meanY[ca];

          const targetB = Math.max(0, Math.min(rowBlocks - 1, Math.round(wy / Math.max(1, blockPitchMm))));
          const targetCol = Math.max(0, Math.min(rowsPerBlock - 1, Math.round(wx / Math.max(1, colPitchMm))));
          for (let db = -1; db <= 1; db++) {
            const b = targetB + db;
            if (b < 0 || b >= rowBlocks) continue;
            for (let dc = -1; dc <= 1; dc++) {
              const col = targetCol + dc;
              if (col < 0 || col >= rowsPerBlock) continue;
              if (tryFilteredSwap(ra, b * rowsPerBlock + col)) {
                improved = true;
              }
            }
          }
          const curR = rowOfChunk[ca];
          const curB = Math.floor(curR / rowsPerBlock);
          const curCol = curR % rowsPerBlock;
          if (curCol + 1 < rowsPerBlock && tryFilteredSwap(curR, curR + 1)) improved = true;
          if (curB + 1 < rowBlocks && tryFilteredSwap(curR, (curB + 1) * rowsPerBlock + curCol)) improved = true;
        }
        if (!improved) break;
      }
    }
  }

  return Array.from({ length: totalRows }, (_, r) => {
    const cIdx = chunkAtRow[r];
    const b = Math.floor(r / rowsPerBlock);
    // Mirror southern blocks relative to northern blocks on multi-block halls (zero alternating intra-block snakeFlip).
    const isHubRow = cIdx >= 0 && cIdx < H;
    const dir: 'asc' | 'desc' = !isHubRow && rowBlocks > 1 && b > centerBlock ? 'desc' : 'asc';
    return {
      racks: cIdx >= 0 ? allChunks[cIdx] : [],
      dir,
    };
  });
}

// ---------------------------------------------------------------------------
// 4. Pre-aggregated Global `pairRoutedLengthM` Intra-Row & Cross-Row Optimizer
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

function bestVertViaHorizTrays(ya: number, yb: number, horizTrayYs: Float64Array): number {
  const loY = ya < yb ? ya : yb;
  const hiY = ya < yb ? yb : ya;
  const n = horizTrayYs.length;
  if (n === 0) return hiY - loY;
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (horizTrayYs[mid] < loY) lo = mid + 1;
    else hi = mid;
  }
  if (lo < n && horizTrayYs[lo] <= hiY) return hiY - loY;
  let best = Infinity;
  if (lo < n) {
    const yh = horizTrayYs[lo];
    best = Math.abs(ya - yh) + Math.abs(yb - yh);
  }
  if (lo > 0) {
    const yh = horizTrayYs[lo - 1];
    const d = Math.abs(ya - yh) + Math.abs(yb - yh);
    if (d < best) best = d;
  }
  return best;
}

type RowItemSpec =
  | { kind: 'it'; rack: LogicalRack }
  | { kind: 'cdu' }
  | { kind: 'power' };

function buildInterleavedRowItems(
  orderedNorthToSouth: readonly LogicalRack[],
  sidecars: InfraSidecarSpec,
): { items: RowItemSpec[]; neededTiles: number; cduCount: number; powerCount: number } {
  let liquidMaxKw = 0;
  let powerMaxKw = 0;
  let liquidItCount = 0;
  let powerItCount = 0;
  for (let i = 0; i < orderedNorthToSouth.length; i++) {
    const r = orderedNorthToSouth[i];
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

  const items: RowItemSpec[] = [];
  let cduPlaced = 0;
  let pwrPlaced = 0;
  let liqSeen = 0;
  let pwrSeen = 0;
  let neededTiles = 0;

  for (let i = 0; i < orderedNorthToSouth.length; i++) {
    const r = orderedNorthToSouth[i];
    items.push({ kind: 'it', rack: r });
    neededTiles += r.tileWidth;
    if (r.needsCdu && cduCount > 0) {
      liqSeen += 1;
      const target = Math.round((liqSeen * cduCount) / Math.max(1, liquidItCount));
      while (cduPlaced < target) {
        items.push({ kind: 'cdu' });
        neededTiles += sidecars.cduTiles;
        cduPlaced += 1;
      }
    }
    if (r.needsPower && powerCount > 0) {
      pwrSeen += 1;
      const target = Math.round((pwrSeen * powerCount) / Math.max(1, powerItCount));
      while (pwrPlaced < target) {
        items.push({ kind: 'power' });
        neededTiles += sidecars.powerTiles;
        pwrPlaced += 1;
      }
    }
  }
  while (cduPlaced < cduCount) {
    items.push({ kind: 'cdu' });
    neededTiles += sidecars.cduTiles;
    cduPlaced += 1;
  }
  while (pwrPlaced < powerCount) {
    items.push({ kind: 'power' });
    neededTiles += sidecars.powerTiles;
    pwrPlaced += 1;
  }

  return { items, neededTiles, cduCount, powerCount };
}

function computeRelHalfTiles(
  ord: readonly LogicalRack[],
  cduCount: number,
  powerCount: number,
  liquidItCount: number,
  powerItCount: number,
  cduHalfTiles: number,
  powerHalfTiles: number,
  outRelHalf: Int32Array,
): number {
  let cursorHalf = 0;
  let cduPlaced = 0;
  let pwrPlaced = 0;
  let liqSeen = 0;
  let pwrSeen = 0;
  const m = ord.length;

  for (let i = 0; i < m; i++) {
    const r = ord[i];
    outRelHalf[i] = cursorHalf;
    cursorHalf += Math.round(r.tileWidth * 2);
    if (r.needsCdu && cduCount > 0) {
      liqSeen += 1;
      const target = Math.round((liqSeen * cduCount) / Math.max(1, liquidItCount));
      while (cduPlaced < target) {
        cursorHalf += cduHalfTiles;
        cduPlaced += 1;
      }
    }
    if (r.needsPower && powerCount > 0) {
      pwrSeen += 1;
      const target = Math.round((pwrSeen * powerCount) / Math.max(1, powerItCount));
      while (pwrPlaced < target) {
        cursorHalf += powerHalfTiles;
        pwrPlaced += 1;
      }
    }
  }
  while (cduPlaced < cduCount) {
    cursorHalf += cduHalfTiles;
    cduPlaced += 1;
  }
  while (pwrPlaced < powerCount) {
    cursorHalf += powerHalfTiles;
    pwrPlaced += 1;
  }
  return cursorHalf;
}

// Exact 5-remainder (`1500 mm`) step lookup table indexed by `bin * 5 + rem` (`0 <= bin, rem < 5`).
const STEP_HALF_M_BY_BIN = new Float64Array([
  0.0, 0.5, 1.0, 1.0, 1.5, // bin 0: r === 0 || r > 400
  0.0, 0.5, 0.5, 1.0, 1.5, // bin 1: 300 < r <= 400
  0.0, 0.5, 0.5, 1.0, 1.0, // bin 2: 200 < r <= 300
  0.0, 0.0, 0.5, 1.0, 1.0, // bin 3: 100 < r <= 200
  0.0, 0.0, 0.5, 0.5, 1.0, // bin 4: 0 < r <= 100
]);

// Exact reciprocal constants replacing IEEE-754 `divsd` (`/ 500`, `% 500`, `/ 100`) with `mulsd` across `0 <= x <= 20,000,000 mm`.
const INV_500 = 1 / 500 + 1e-17;
const INV_100 = 1 / 100 + 1e-16;

function accumulateCrossBlockFullGraph(
  edgeU: Int32Array,
  edgeV: Int32Array,
  edgeW: Float32Array,
  edgeCount: number,
  bicliques: readonly MeshBiclique[],
  curRowOf: Int32Array,
  curTrayX: Float64Array,
  curCenterY: Float64Array,
  padMmOf: Float64Array,
  halfWidthMmOf: Float64Array,
  rowY: Float64Array,
  rowsPerBlock: number,
  wNorth: Float64Array,
  wSouth: Float64Array,
  northConst: Float64Array,
  northBins: Float64Array,
  southConst: Float64Array,
  southBins: Float64Array,
): void {
  for (let e = 0; e < edgeCount; e++) {
    const u = edgeU[e];
    const v = edgeV[e];
    const ru = curRowOf[u];
    const rv = curRowOf[v];
    if (ru === rv) continue;
    const bu = (ru / rowsPerBlock) | 0;
    const bv = (rv / rowsPerBlock) | 0;
    if (bu === bv) continue;

    const w = edgeW[e];
    const dx = Math.abs(curTrayX[u] - curTrayX[v]);
    const padSum = padMmOf[u] + padMmOf[v] + dx;
    if (bv < bu) {
      wNorth[u] += w;
      wSouth[v] += w;
      const zU = Math.round(padSum - curCenterY[v] + rowY[ru] + halfWidthMmOf[u] + 1499);
      const qU = (zU * INV_500) | 0;
      const rU = zU - qU * 500;
      northConst[u] += w * qU * 0.5;
      northBins[u * 5 + (4 - ((rU * INV_100) | 0))] += w;

      const zV = Math.round(padSum + curCenterY[u] - rowY[rv] - halfWidthMmOf[v] + 299);
      const qV = (zV * INV_500) | 0;
      const rV = zV - qV * 500;
      southConst[v] += w * qV * 0.5;
      southBins[v * 5 + (4 - ((rV * INV_100) | 0))] += w;
    } else {
      wNorth[v] += w;
      wSouth[u] += w;
      const zV = Math.round(padSum - curCenterY[u] + rowY[rv] + halfWidthMmOf[v] + 1499);
      const qV = (zV * INV_500) | 0;
      const rV = zV - qV * 500;
      northConst[v] += w * qV * 0.5;
      northBins[v * 5 + (4 - ((rV * INV_100) | 0))] += w;

      const zU = Math.round(padSum + curCenterY[v] - rowY[ru] - halfWidthMmOf[u] + 299);
      const qU = (zU * INV_500) | 0;
      const rU = zU - qU * 500;
      southConst[u] += w * qU * 0.5;
      southBins[u * 5 + (4 - ((rU * INV_100) | 0))] += w;
    }
  }

  for (let k = 0; k < bicliques.length; k++) {
    const bc = bicliques[k];
    const uw = bc.unitWeight;
    const { racksA, multA, racksB, multB } = bc;
    const lenA = racksA.length;
    const lenB = racksB.length;
    for (let i = 0; i < lenA; i++) {
      const u = racksA[i];
      const ru = curRowOf[u];
      const bu = (ru / rowsPerBlock) | 0;
      const txU = curTrayX[u];
      const yu = curCenterY[u];
      const padU = padMmOf[u];
      const northShiftU = rowY[ru] + halfWidthMmOf[u] + 1499;
      const southShiftU = -rowY[ru] - halfWidthMmOf[u] + 299;
      const wa = uw * multA[i];
      const uOff5 = u * 5;

      for (let j = 0; j < lenB; j++) {
        const v = racksB[j];
        const rv = curRowOf[v];
        if (ru === rv) continue;
        const bv = (rv / rowsPerBlock) | 0;
        if (bu === bv) continue;

        const w = wa * multB[j];
        const padSum = padU + padMmOf[v] + Math.abs(txU - curTrayX[v]);
        if (bv < bu) {
          wNorth[u] += w;
          wSouth[v] += w;
          const zU = Math.round(padSum - curCenterY[v] + northShiftU);
          const qU = (zU * INV_500) | 0;
          const rU = zU - qU * 500;
          northConst[u] += w * qU * 0.5;
          northBins[uOff5 + (4 - ((rU * INV_100) | 0))] += w;

          const zV = Math.round(padSum + yu - rowY[rv] - halfWidthMmOf[v] + 299);
          const qV = (zV * INV_500) | 0;
          const rV = zV - qV * 500;
          southConst[v] += w * qV * 0.5;
          southBins[v * 5 + (4 - ((rV * INV_100) | 0))] += w;
        } else {
          wNorth[v] += w;
          wSouth[u] += w;
          const zV = Math.round(padSum - yu + rowY[rv] + halfWidthMmOf[v] + 1499);
          const qV = (zV * INV_500) | 0;
          const rV = zV - qV * 500;
          northConst[v] += w * qV * 0.5;
          northBins[v * 5 + (4 - ((rV * INV_100) | 0))] += w;

          const zU = Math.round(padSum + curCenterY[v] + southShiftU);
          const qU = (zU * INV_500) | 0;
          const rU = zU - qU * 500;
          southConst[u] += w * qU * 0.5;
          southBins[uOff5 + (4 - ((rU * INV_100) | 0))] += w;
        }
      }
    }
  }
}

function reconstructCrossBlockBases(
  nRacks: number,
  wNorth: Float64Array,
  northConst: Float64Array,
  northBins: Float64Array,
  northBase: Float64Array,
  wSouth: Float64Array,
  southConst: Float64Array,
  southBins: Float64Array,
  southBase: Float64Array,
): void {
  for (let u = 0; u < nRacks; u++) {
    const off5 = u * 5;
    if (wNorth[u] > 0) {
      const c = northConst[u];
      const b0 = northBins[off5];
      const b1 = northBins[off5 + 1];
      const b2 = northBins[off5 + 2];
      const b3 = northBins[off5 + 3];
      const b4 = northBins[off5 + 4];
      for (let rem = 0; rem < 5; rem++) {
        northBase[off5 + rem] =
          c +
          b0 * STEP_HALF_M_BY_BIN[rem] +
          b1 * STEP_HALF_M_BY_BIN[5 + rem] +
          b2 * STEP_HALF_M_BY_BIN[10 + rem] +
          b3 * STEP_HALF_M_BY_BIN[15 + rem] +
          b4 * STEP_HALF_M_BY_BIN[20 + rem];
      }
    }
    if (wSouth[u] > 0) {
      const c = southConst[u];
      const b0 = southBins[off5];
      const b1 = southBins[off5 + 1];
      const b2 = southBins[off5 + 2];
      const b3 = southBins[off5 + 3];
      const b4 = southBins[off5 + 4];
      for (let rem = 0; rem < 5; rem++) {
        const rp = 4 - rem;
        southBase[off5 + rem] =
          c +
          b0 * STEP_HALF_M_BY_BIN[rp] +
          b1 * STEP_HALF_M_BY_BIN[5 + rp] +
          b2 * STEP_HALF_M_BY_BIN[10 + rp] +
          b3 * STEP_HALF_M_BY_BIN[15 + rp] +
          b4 * STEP_HALF_M_BY_BIN[20 + rp];
      }
    }
  }
}

function accumulateCrossBlockForVertices(
  targetVertices: Int32Array,
  graph: RackGraph,
  curRowOf: Int32Array,
  curTrayX: Float64Array,
  curCenterY: Float64Array,
  padMmOf: Float64Array,
  halfWidthMmOf: Float64Array,
  rowY: Float64Array,
  rowsPerBlock: number,
  wNorth: Float64Array,
  wSouth: Float64Array,
  northBase: Float64Array,
  southBase: Float64Array,
): void {
  const { adjOffsets, adjTo, adjW, bicliques, bcOffsets, bcIdx, bcSide, bcMult } = graph;
  for (let ti = 0; ti < targetVertices.length; ti++) {
    const u = targetVertices[ti];
    const ru = curRowOf[u];
    const bu = (ru / rowsPerBlock) | 0;
    const off5 = u * 5;
    let nConst = 0;
    let sConst = 0;
    let n0 = 0, n1 = 0, n2 = 0, n3 = 0, n4 = 0;
    let s0 = 0, s1 = 0, s2 = 0, s3 = 0, s4 = 0;
    let wn = 0;
    let ws = 0;

    const addNb = (v: number, w: number) => {
      const rv = curRowOf[v];
      if (ru === rv) return;
      const bv = (rv / rowsPerBlock) | 0;
      if (bu === bv) return;
      const dx = Math.abs(curTrayX[u] - curTrayX[v]);
      const padSum = padMmOf[u] + padMmOf[v] + dx;
      if (bv < bu) {
        wn += w;
        const zU = Math.round(padSum - curCenterY[v] + rowY[ru] + halfWidthMmOf[u] + 1499);
        const qU = (zU * INV_500) | 0;
        const rU = zU - qU * 500;
        const binU = 4 - ((rU * INV_100) | 0);
        nConst += w * qU * 0.5;
        if (binU === 0) n0 += w;
        else if (binU === 1) n1 += w;
        else if (binU === 2) n2 += w;
        else if (binU === 3) n3 += w;
        else n4 += w;
      } else {
        ws += w;
        const zU = Math.round(padSum + curCenterY[v] - rowY[ru] - halfWidthMmOf[u] + 299);
        const qU = (zU * INV_500) | 0;
        const rU = zU - qU * 500;
        const binU = 4 - ((rU * INV_100) | 0);
        sConst += w * qU * 0.5;
        if (binU === 0) s0 += w;
        else if (binU === 1) s1 += w;
        else if (binU === 2) s2 += w;
        else if (binU === 3) s3 += w;
        else s4 += w;
      }
    };

    for (let e = adjOffsets[u], end = adjOffsets[u + 1]; e < end; e++) {
      addNb(adjTo[e], adjW[e]);
    }
    for (let b = bcOffsets[u], bEnd = bcOffsets[u + 1]; b < bEnd; b++) {
      const bc = bicliques[bcIdx[b]];
      const side = bcSide[b];
      const otherRacks = side === 0 ? bc.racksB : bc.racksA;
      const otherMult = side === 0 ? bc.multB : bc.multA;
      const scale = bc.unitWeight * bcMult[b];
      for (let j = 0; j < otherRacks.length; j++) {
        addNb(otherRacks[j], scale * otherMult[j]);
      }
    }
    wNorth[u] = wn;
    wSouth[u] = ws;
    if (wn > 0) {
      for (let rem = 0; rem < 5; rem++) {
        northBase[off5 + rem] =
          nConst +
          n0 * STEP_HALF_M_BY_BIN[rem] +
          n1 * STEP_HALF_M_BY_BIN[5 + rem] +
          n2 * STEP_HALF_M_BY_BIN[10 + rem] +
          n3 * STEP_HALF_M_BY_BIN[15 + rem] +
          n4 * STEP_HALF_M_BY_BIN[20 + rem];
      }
    }
    if (ws > 0) {
      for (let rem = 0; rem < 5; rem++) {
        const rp = 4 - rem;
        southBase[off5 + rem] =
          sConst +
          s0 * STEP_HALF_M_BY_BIN[rp] +
          s1 * STEP_HALF_M_BY_BIN[5 + rp] +
          s2 * STEP_HALF_M_BY_BIN[10 + rp] +
          s3 * STEP_HALF_M_BY_BIN[15 + rp] +
          s4 * STEP_HALF_M_BY_BIN[20 + rp];
      }
    }
  }
}

function fillSingleRackExtCostSingleMid(
  off5: number,
  sbLen: number,
  rowStride: number,
  H: number,
  hStep: number,
  ry: number,
  yMid: number,
  yMid2: number,
  yNorth2: number,
  ySouth2: number,
  hwMm: number,
  wn: number,
  ws: number,
  northBase: Float64Array,
  southBase: Float64Array,
  sbNbYScratch: Float64Array,
  sbBasePadScratch: Float64Array,
  sbWScratch: Float32Array,
  extCostScratch: Float64Array,
): void {
  if (sbLen >= 12) {
    const yu0 = ry + hwMm;
    const dConst = new Float64Array(H + 1);
    const dWPlus = new Float64Array(H + 1);
    const dWMinus = new Float64Array(H + 1);
    const dBinsP = new Float64Array((H + 1) * 5);
    const dBinsM = new Float64Array((H + 1) * 5);

    const addPlus = (lo: number, hi: number, baseMm: number, w: number) => {
      if (lo < 0) lo = 0;
      if (hi >= H) hi = H - 1;
      if (lo > hi) return;
      const zP = Math.round(baseMm) + 501499;
      const qShift = (zP * INV_500) | 0;
      const rP = zP - qShift * 500;
      const qP = qShift - 1000;
      const binP = 4 - ((rP * INV_100) | 0);
      const c = w * qP * 0.5;
      dConst[lo] += c;
      dConst[hi + 1] -= c;
      dWPlus[lo] += w;
      dWPlus[hi + 1] -= w;
      dBinsP[lo * 5 + binP] += w;
      dBinsP[(hi + 1) * 5 + binP] -= w;
    };

    const addMinus = (lo: number, hi: number, baseMm: number, w: number) => {
      if (lo < 0) lo = 0;
      if (hi >= H) hi = H - 1;
      if (lo > hi) return;
      const zM = Math.round(baseMm) + 500299;
      const qShift = (zM * INV_500) | 0;
      const rM = zM - qShift * 500;
      const qM = qShift - 1000;
      const binM = 4 - ((rM * INV_100) | 0);
      const c = w * qM * 0.5;
      dConst[lo] += c;
      dConst[hi + 1] -= c;
      dWMinus[lo] += w;
      dWMinus[hi + 1] -= w;
      dBinsM[lo * 5 + binM] += w;
      dBinsM[(hi + 1) * 5 + binM] -= w;
    };

    const hMid = Math.floor((yMid - yu0) / 300);
    for (let s = 0; s < sbLen; s++) {
      const yv = sbNbYScratch[s];
      const pad = sbBasePadScratch[s];
      const w = sbWScratch[s];
      if (yv >= yMid) {
        addMinus(0, hMid, pad + yv - yu0, w);
        if (yv === yMid) {
          addPlus(hMid + 1, H - 1, pad + yu0 - yv, w);
        } else {
          const hSplit = Math.floor((yMid2 + ySouth2 - 2 * yv - 2 * yu0) / 600);
          addPlus(hMid + 1, hSplit, pad + yu0 + yv - yMid2, w);
          addMinus(Math.max(hMid + 1, hSplit + 1), H - 1, pad + ySouth2 - yv - yu0, w);
        }
      } else {
        const hSplit = Math.floor((yMid2 + yNorth2 - 2 * yv - 2 * yu0) / 600);
        addPlus(0, Math.min(hMid, hSplit), pad + yu0 + yv - yNorth2, w);
        addMinus(Math.max(0, hSplit + 1), hMid, pad + yMid2 - yv - yu0, w);
        addPlus(hMid + 1, H - 1, pad + yu0 - yv, w);
      }
    }

    let curC = 0;
    let curWP = 0;
    let curWM = 0;
    let bp0 = 0, bp1 = 0, bp2 = 0, bp3 = 0, bp4 = 0;
    let bm0 = 0, bm1 = 0, bm2 = 0, bm3 = 0, bm4 = 0;
    for (let h = 0; h < H; h++) {
      curC += dConst[h];
      curWP += dWPlus[h];
      curWM += dWMinus[h];
      const b5 = h * 5;
      bp0 += dBinsP[b5]; bp1 += dBinsP[b5 + 1]; bp2 += dBinsP[b5 + 2]; bp3 += dBinsP[b5 + 3]; bp4 += dBinsP[b5 + 4];
      bm0 += dBinsM[b5]; bm1 += dBinsM[b5 + 1]; bm2 += dBinsM[b5 + 2]; bm3 += dBinsM[b5 + 3]; bm4 += dBinsM[b5 + 4];
      if (h % hStep !== 0) continue;
      const rem = h % 5;
      const rp = 4 - rem;
      const quot = (h - rem) / 5;
      extCostScratch[rowStride + h] =
        northBase[off5 + rem] +
        southBase[off5 + rem] +
        curC +
        1.5 * quot * (wn - ws + curWP - curWM) +
        bp0 * STEP_HALF_M_BY_BIN[rem] +
        bp1 * STEP_HALF_M_BY_BIN[5 + rem] +
        bp2 * STEP_HALF_M_BY_BIN[10 + rem] +
        bp3 * STEP_HALF_M_BY_BIN[15 + rem] +
        bp4 * STEP_HALF_M_BY_BIN[20 + rem] +
        bm0 * STEP_HALF_M_BY_BIN[rp] +
        bm1 * STEP_HALF_M_BY_BIN[5 + rp] +
        bm2 * STEP_HALF_M_BY_BIN[10 + rp] +
        bm3 * STEP_HALF_M_BY_BIN[15 + rp] +
        bm4 * STEP_HALF_M_BY_BIN[20 + rp];
    }
    return;
  }

  for (let h = 0; h < H; h += hStep) {
    const rem = h % 5;
    const quot = (h - rem) / 5;
    let cost =
      northBase[off5 + rem] +
      1.5 * quot * wn +
      southBase[off5 + rem] -
      1.5 * quot * ws;
    const yu = ry + h * 300 + hwMm;
    if (yu <= yMid) {
      for (let s = 0; s < sbLen; s++) {
        const yv = sbNbYScratch[s];
        let bv: number;
        if (yv >= yMid) {
          bv = yv - yu;
        } else {
          const viaMid = yMid2 - yu - yv;
          const viaN = yu + yv - yNorth2;
          bv = viaN < viaMid ? viaN : viaMid;
        }
        const totalMm = Math.round(sbBasePadScratch[s] + bv);
        cost += sbWScratch[s] * ((((totalMm + 1499) * INV_500) | 0) * 0.5);
      }
    } else {
      for (let s = 0; s < sbLen; s++) {
        const yv = sbNbYScratch[s];
        let bv: number;
        if (yv <= yMid) {
          bv = yu - yv;
        } else {
          const viaMid = yu + yv - yMid2;
          const viaS = ySouth2 - yu - yv;
          bv = viaS < viaMid ? viaS : viaMid;
        }
        const totalMm = Math.round(sbBasePadScratch[s] + bv);
        cost += sbWScratch[s] * ((((totalMm + 1499) * INV_500) | 0) * 0.5);
      }
    }
    extCostScratch[rowStride + h] = cost;
  }
}

function fillSingleRackExtCostGeneral(
  off5: number,
  sbLen: number,
  rowStride: number,
  H: number,
  hStep: number,
  ry: number,
  hwMm: number,
  wn: number,
  ws: number,
  northBase: Float64Array,
  southBase: Float64Array,
  horizTrayYs: Float64Array,
  sbNbYScratch: Float64Array,
  sbBasePadScratch: Float64Array,
  sbWScratch: Float32Array,
  extCostScratch: Float64Array,
): void {
  for (let h = 0; h < H; h += hStep) {
    const rem = h % 5;
    const quot = (h - rem) / 5;
    let cost =
      northBase[off5 + rem] +
      1.5 * quot * wn +
      southBase[off5 + rem] -
      1.5 * quot * ws;
    const yu = ry + h * 300 + hwMm;
    for (let s = 0; s < sbLen; s++) {
      const bv = bestVertViaHorizTrays(yu, sbNbYScratch[s], horizTrayYs);
      const totalMm = sbBasePadScratch[s] + bv;
      cost += sbWScratch[s] * (Math.ceil((totalMm / 1000 + CROSS_SLACK_M) / CROSS_ROUND_M) * CROSS_ROUND_M);
    }
    extCostScratch[rowStride + h] = cost;
  }
}

function fillSingleRackExtCost(
  u: number,
  rowIdx: number,
  bIdx: number,
  rowsPerBlock: number,
  rowStride: number,
  H: number,
  hStep: number,
  ry: number,
  tx: number,
  fastTray: boolean,
  yMid: number,
  yMid2: number,
  yNorth2: number,
  ySouth2: number,
  hwMm: number,
  padU: number,
  wn: number,
  ws: number,
  northBase: Float64Array,
  southBase: Float64Array,
  graph: RackGraph,
  bcSideHasBlock: Uint8Array,
  totalBlockCount: number,
  curRowOf: Int32Array,
  curTrayX: Float64Array,
  curCenterY: Float64Array,
  padMmOf: Float64Array,
  horizTrayYs: Float64Array,
  sbNbYScratch: Float64Array,
  sbBasePadScratch: Float64Array,
  sbWScratch: Float32Array,
  extCostScratch: Float64Array,
): void {
  const off5 = u * 5;
  let sbLen = 0;
  const { adjOffsets, adjTo, adjW, bicliques, bcOffsets, bcIdx, bcSide, bcMult } = graph;
  for (let e = adjOffsets[u], end = adjOffsets[u + 1]; e < end; e++) {
    const v = adjTo[e];
    const rv = curRowOf[v];
    if (rv !== rowIdx && ((rv / rowsPerBlock) | 0) === bIdx) {
      sbNbYScratch[sbLen] = curCenterY[v];
      sbBasePadScratch[sbLen] = padU + padMmOf[v] + Math.abs(tx - curTrayX[v]);
      sbWScratch[sbLen] = adjW[e];
      sbLen += 1;
    }
  }
  for (let b = bcOffsets[u], bEnd = bcOffsets[u + 1]; b < bEnd; b++) {
    const k = bcIdx[b];
    const side = bcSide[b];
    const otherSide = side === 0 ? 1 : 0;
    if (!bcSideHasBlock[(k * 2 + otherSide) * totalBlockCount + bIdx]) continue;
    const bc = bicliques[k];
    const otherRacks = side === 0 ? bc.racksB : bc.racksA;
    const otherMult = side === 0 ? bc.multB : bc.multA;
    const scale = bc.unitWeight * bcMult[b];
    for (let j = 0; j < otherRacks.length; j++) {
      const v = otherRacks[j];
      const rv = curRowOf[v];
      if (rv !== rowIdx && ((rv / rowsPerBlock) | 0) === bIdx) {
        sbNbYScratch[sbLen] = curCenterY[v];
        sbBasePadScratch[sbLen] = padU + padMmOf[v] + Math.abs(tx - curTrayX[v]);
        sbWScratch[sbLen] = scale * otherMult[j];
        sbLen += 1;
      }
    }
  }

  if (sbLen === 0) {
    for (let h = 0; h < H; h += hStep) {
      const rem = h % 5;
      const quot = (h - rem) / 5;
      extCostScratch[rowStride + h] =
        northBase[off5 + rem] +
        1.5 * quot * wn +
        southBase[off5 + rem] -
        1.5 * quot * ws;
    }
    return;
  }

  if (fastTray) {
    fillSingleRackExtCostSingleMid(
      off5,
      sbLen,
      rowStride,
      H,
      hStep,
      ry,
      yMid,
      yMid2,
      yNorth2,
      ySouth2,
      hwMm,
      wn,
      ws,
      northBase,
      southBase,
      sbNbYScratch,
      sbBasePadScratch,
      sbWScratch,
      extCostScratch,
    );
  } else {
    fillSingleRackExtCostGeneral(
      off5,
      sbLen,
      rowStride,
      H,
      hStep,
      ry,
      hwMm,
      wn,
      ws,
      northBase,
      southBase,
      horizTrayYs,
      sbNbYScratch,
      sbBasePadScratch,
      sbWScratch,
      extCostScratch,
    );
  }
}

function computeRackNeighborCentroids(
  nRacks: number,
  graph: RackGraph,
  curRowOf: Int32Array,
  curTrayX: Float64Array,
  curCenterY: Float64Array,
  degW: Float64Array,
  wantX: Float64Array,
  wantY: Float64Array,
): void {
  const { adjOffsets, adjTo, adjW, bicliques, bcOffsets, bcIdx, bcSide, bcMult, totalDegCount } = graph;
  for (let u = 0; u < nRacks; u++) {
    if (totalDegCount[u] > 96) continue;
    const ru = curRowOf[u];
    let dw = 0;
    let sameRowW = 0;
    let wx = 0;
    let wy = 0;
    for (let e = adjOffsets[u], eEnd = adjOffsets[u + 1]; e < eEnd; e++) {
      const nb = adjTo[e];
      const w = adjW[e];
      dw += w;
      if (curRowOf[nb] === ru) sameRowW += w;
      wx += w * curTrayX[nb];
      wy += w * curCenterY[nb];
    }
    for (let b = bcOffsets[u], bEnd = bcOffsets[u + 1]; b < bEnd; b++) {
      const bc = bicliques[bcIdx[b]];
      const side = bcSide[b];
      const otherRacks = side === 0 ? bc.racksB : bc.racksA;
      const otherMult = side === 0 ? bc.multB : bc.multA;
      const scale = bc.unitWeight * bcMult[b];
      for (let j = 0; j < otherRacks.length; j++) {
        const nb = otherRacks[j];
        const w = scale * otherMult[j];
        dw += w;
        if (curRowOf[nb] === ru) sameRowW += w;
        wx += w * curTrayX[nb];
        wy += w * curCenterY[nb];
      }
    }
    // Skip racks that already sit in the same row as >= 75% of their incident link weight.
    if (dw > 0 && sameRowW < 0.75 * dw) {
      degW[u] = dw;
      wantX[u] = wx / dw;
      wantY[u] = wy / dw;
    }
  }
}

/**
 * Globally optimizes intra-row heterogeneous rack ordering, CDU/Power sidecar interleaving, `startTile` offsets,
 * and bounded `O(V)` cross-row neighborhood swaps against exact `pairRoutedLengthM`.
 */
function optimizeGlobalRackPlacement(
  racks: readonly LogicalRack[],
  rowSpecs: { racks: LogicalRack[]; dir: 'asc' | 'desc' }[],
  rows: readonly Row[],
  plan: FloorPlan,
  horizTrayYs: Float64Array,
  rowsPerBlock: number,
  rowBudgetW: number,
  sidecars: InfraSidecarSpec,
  graph: RackGraph,
): {
  optimizedRows: { ord: LogicalRack[]; baseHalfOffset: number; dir: 'asc' | 'desc' }[];
} {
  const nRacks = racks.length;
  const nRows = rows.length;
  const legMm = AISLE_WIDTH_MM / 2;
  const cduHalfTiles = Math.round(sidecars.cduTiles * 2);
  const powerHalfTiles = Math.round(sidecars.powerTiles * 2);

  const rowX = new Float64Array(nRows);
  const rowY = new Float64Array(nRows);
  const rowMaxHalf = new Int32Array(nRows);
  for (let r = 0; r < nRows; r++) {
    const rect = plan.rects.get(rows[r].id)!;
    rowX[r] = rect.x - legMm;
    rowY[r] = rect.y;
    rowMaxHalf[r] = rows[r].tileCount * 2;
  }

  // Current mutable per-row state (`ord` is north -> south IT rack order, `baseHalfOffset` is 2 * startTileOffset).
  const rowOrd: LogicalRack[][] = new Array(nRows);
  const rowBaseHalf = new Int32Array(nRows);
  const rowRelHalf: Int32Array[] = new Array(nRows);
  const rowNeededHalf = new Int32Array(nRows);
  const rowCduCount = new Int32Array(nRows);
  const rowPwrCount = new Int32Array(nRows);
  const rowLiqItCount = new Int32Array(nRows);
  const rowPwrItCount = new Int32Array(nRows);
  const rowLiqMaxKw = new Float64Array(nRows);
  const rowPwrMaxKw = new Float64Array(nRows);
  const rowTypW = new Float64Array(nRows);

  const curRowOf = new Int32Array(nRacks);
  const curCenterY = new Float64Array(nRacks);
  const curTrayX = new Float64Array(nRacks);
  const padMmOf = new Float64Array(nRacks);
  const halfWidthMmOf = new Float64Array(nRacks);
  for (let u = 0; u < nRacks; u++) {
    padMmOf[u] = legMm + racks[u].heightMm;
    halfWidthMmOf[u] = (racks[u].tileWidth * FLOOR_TILE_MM) / 2;
  }

  const syncRowCoords = (r: number) => {
    const ord = rowOrd[r];
    const m = ord.length;
    if (m === 0) {
      rowNeededHalf[r] = 0;
      rowBaseHalf[r] = 0;
      rowCduCount[r] = 0;
      rowPwrCount[r] = 0;
      rowLiqItCount[r] = 0;
      rowPwrItCount[r] = 0;
      rowLiqMaxKw[r] = 0;
      rowPwrMaxKw[r] = 0;
      rowTypW[r] = 0;
      return;
    }
    let liqKw = 0;
    let pwrKw = 0;
    let liqCnt = 0;
    let pwrCnt = 0;
    let itTyp = 0;
    for (let i = 0; i < m; i++) {
      const rk = ord[i];
      itTyp += rk.typicalW;
      if (rk.needsCdu) {
        liqKw += rk.maxW / 1000;
        liqCnt += 1;
      }
      if (rk.needsPower) {
        pwrKw += rk.maxW / 1000;
        pwrCnt += 1;
      }
    }
    const { cduCount, powerCount } = sidecarCountsForRow(liqKw, pwrKw, sidecars);
    rowCduCount[r] = cduCount;
    rowPwrCount[r] = powerCount;
    rowLiqItCount[r] = liqCnt;
    rowPwrItCount[r] = pwrCnt;
    rowLiqMaxKw[r] = liqKw;
    rowPwrMaxKw[r] = pwrKw;
    rowTypW[r] = itTyp + cduCount * sidecars.cduTypicalW + powerCount * sidecars.powerTypicalW;

    let rel = rowRelHalf[r];
    if (!rel || rel.length < m) {
      rel = new Int32Array(m);
      rowRelHalf[r] = rel;
    }
    const needed = computeRelHalfTiles(ord, cduCount, powerCount, liqCnt, pwrCnt, cduHalfTiles, powerHalfTiles, rel);
    rowNeededHalf[r] = needed;
    const maxSlack = Math.max(0, rowMaxHalf[r] - needed);
    if (rowBaseHalf[r] > maxSlack) rowBaseHalf[r] = maxSlack;

    const tx = rowX[r];
    const ry = rowY[r];
    const base = rowBaseHalf[r];
    for (let i = 0; i < m; i++) {
      const u = ord[i].idx;
      curRowOf[u] = r;
      curTrayX[u] = tx;
      curCenterY[u] = ry + (base + rel[i]) * 300 + halfWidthMmOf[u];
    }
  };

  const hasAnyCrossRackEdges = graph.edgeCount > 0 || graph.bicliques.length > 0;
  for (let r = 0; r < nRows; r++) {
    const spec = rowSpecs[r];
    rowOrd[r] = spec.dir === 'desc' ? [...spec.racks].reverse() : [...spec.racks];
    rowRelHalf[r] = new Int32Array(rowOrd[r].length);
    syncRowCoords(r);
    // Seed initial centered offset for partial rows that participate in cross-rack cabling.
    if (hasAnyCrossRackEdges) {
      const slack = Math.max(0, rowMaxHalf[r] - rowNeededHalf[r]);
      if (slack > 0 && rowOrd[r].length > 0) {
        rowBaseHalf[r] = Math.floor(slack / 4) * 2;
        syncRowCoords(r);
      }
    }
  }

  if (nRacks === 0 || !hasAnyCrossRackEdges) {
    return {
      optimizedRows: Array.from({ length: nRows }, (_, r) => ({
        ord: rowOrd[r],
        baseHalfOffset: 0,
        dir: rowSpecs[r].dir,
      })),
    };
  }

  // Reusable L1-resident scratch buffers for single-row optimization.
  let maxRowRacks = 1;
  let maxHalfSpan = 2;
  for (let r = 0; r < nRows; r++) {
    if (rowOrd[r].length > maxRowRacks) maxRowRacks = rowOrd[r].length;
    if (rowMaxHalf[r] + 1 > maxHalfSpan) maxHalfSpan = rowMaxHalf[r] + 1;
  }
  const extCostScratch = new Float64Array(Math.max(64, (maxRowRacks + 4) * (maxHalfSpan + 4)));
  const localIdxOf = new Int32Array(nRacks).fill(-1);
  let maxGraphDeg = 4;
  for (let u = 0; u < nRacks; u++) {
    const d = graph.totalDegCount[u];
    if (d > maxGraphDeg) maxGraphDeg = d;
  }
  const sbNbYScratch = new Float64Array(maxGraphDeg);
  const sbBasePadScratch = new Float64Array(maxGraphDeg);
  const sbWScratch = new Float32Array(maxGraphDeg);

  const sameGraphNeighbors = (u: number, p: number): boolean => {
    const uStart = graph.adjOffsets[u];
    const uEnd = graph.adjOffsets[u + 1];
    const pStart = graph.adjOffsets[p];
    const pEnd = graph.adjOffsets[p + 1];
    const deg = uEnd - uStart;
    if (deg !== pEnd - pStart) return false;

    const ubStart = graph.bcOffsets[u];
    const ubEnd = graph.bcOffsets[u + 1];
    const pbStart = graph.bcOffsets[p];
    const pbEnd = graph.bcOffsets[p + 1];
    const bDeg = ubEnd - ubStart;
    if (bDeg !== pbEnd - pbStart) return false;

    const { adjTo, adjW, bcIdx, bcSide, bcMult } = graph;
    for (let k = 0; k < bDeg; k++) {
      if (
        bcIdx[ubStart + k] !== bcIdx[pbStart + k] ||
        bcSide[ubStart + k] !== bcSide[pbStart + k] ||
        bcMult[ubStart + k] !== bcMult[pbStart + k]
      ) {
        return false;
      }
    }
    if (deg > 0 && (adjTo[uStart] !== adjTo[pStart] || adjTo[uEnd - 1] !== adjTo[pEnd - 1])) {
      return false;
    }
    for (let k = 0; k < deg; k++) {
      if (adjTo[uStart + k] !== adjTo[pStart + k] || adjW[uStart + k] !== adjW[pStart + k]) {
        return false;
      }
    }
    return true;
  };

  // Precompute O(1) single-floating-tray descriptors per block `b` (exact whenever a block has 1 interior tray, e.g. `rowBlocks > 1`).
  const totalBlockCount = Math.max(1, Math.ceil(nRows / rowsPerBlock));
  const blockFastOk = new Uint8Array(totalBlockCount);
  const blockMidY = new Float64Array(totalBlockCount);
  const blockNorthY2 = new Float64Array(totalBlockCount);
  const blockSouthY2 = new Float64Array(totalBlockCount);
  for (let b = 0; b < totalBlockCount; b++) {
    const r0 = b * rowsPerBlock;
    if (r0 >= nRows) continue;
    const bMinY = rowY[r0];
    const bMaxY = bMinY + rowMaxHalf[r0] * 300;
    let insideCount = 0;
    let insideIdx = -1;
    for (let k = 0; k < horizTrayYs.length; k++) {
      const y = horizTrayYs[k];
      if (y >= bMinY && y <= bMaxY) {
        insideCount += 1;
        insideIdx = k;
      }
    }
    if (insideCount === 1) {
      blockFastOk[b] = 1;
      blockMidY[b] = horizTrayYs[insideIdx];
      blockNorthY2[b] = insideIdx > 0 ? 2 * horizTrayYs[insideIdx - 1] : -1e15;
      blockSouthY2[b] = insideIdx + 1 < horizTrayYs.length ? 2 * horizTrayYs[insideIdx + 1] : 1e15;
    }
  }

  const runIntraRowPass = (targetRows?: ReadonlySet<number>) => {
    const northBase = new Float64Array(nRacks * 5);
    const wNorth = new Float64Array(nRacks);
    const southBase = new Float64Array(nRacks * 5);
    const wSouth = new Float64Array(nRacks);

    if (targetRows) {
      let totalTargetVerts = 0;
      for (const r of targetRows) totalTargetVerts += rowOrd[r].length;
      const targetVertices = new Int32Array(totalTargetVerts);
      let tvCursor = 0;
      for (const r of targetRows) {
        const ord = rowOrd[r];
        for (let i = 0; i < ord.length; i++) targetVertices[tvCursor++] = ord[i].idx;
      }
      accumulateCrossBlockForVertices(
        targetVertices,
        graph,
        curRowOf,
        curTrayX,
        curCenterY,
        padMmOf,
        halfWidthMmOf,
        rowY,
        rowsPerBlock,
        wNorth,
        wSouth,
        northBase,
        southBase,
      );
    } else {
      const northConst = new Float64Array(nRacks);
      const northBins = new Float64Array(nRacks * 5);
      const southConst = new Float64Array(nRacks);
      const southBins = new Float64Array(nRacks * 5);
      accumulateCrossBlockFullGraph(
        graph.edgeU,
        graph.edgeV,
        graph.edgeW,
        graph.edgeCount,
        graph.bicliques,
        curRowOf,
        curTrayX,
        curCenterY,
        padMmOf,
        halfWidthMmOf,
        rowY,
        rowsPerBlock,
        wNorth,
        wSouth,
        northConst,
        northBins,
        southConst,
        southBins,
      );
      reconstructCrossBlockBases(
        nRacks,
        wNorth,
        northConst,
        northBins,
        northBase,
        wSouth,
        southConst,
        southBins,
        southBase,
      );
    }

    const bcSideHasBlock = new Uint8Array(graph.bicliques.length * 2 * totalBlockCount);
    for (let k = 0; k < graph.bicliques.length; k++) {
      const bc = graph.bicliques[k];
      const baseA = k * 2 * totalBlockCount;
      for (let i = 0; i < bc.racksA.length; i++) {
        bcSideHasBlock[baseA + ((curRowOf[bc.racksA[i]] / rowsPerBlock) | 0)] = 1;
      }
      const baseB = (k * 2 + 1) * totalBlockCount;
      for (let j = 0; j < bc.racksB.length; j++) {
        bcSideHasBlock[baseB + ((curRowOf[bc.racksB[j]] / rowsPerBlock) | 0)] = 1;
      }
    }

    // 2. Optimize each row's heterogeneous IT rack ordering + sidecar interleaving + `startTile` offset.
    // Preallocate row-level L1 scratch buffers once outside the row loop to avoid per-row GC pressure.
    const equivRepOfLocal = new Int32Array(maxRowRacks);
    const equivIdOfLocal = new Int32Array(maxRowRacks);
    const intraEqIdOfLocal = new Int32Array(maxRowRacks);
    const candRel = new Int32Array(maxRowRacks);
    const workRel = new Int32Array(maxRowRacks);
    const localY = new Float64Array(maxRowRacks);
    const workPosOfLocal = new Int32Array(maxRowRacks);
    const workExtByOff = new Float64Array(maxHalfSpan);
    const rIntraDeg = new Int32Array(maxRowRacks);
    const rIntraOff = new Int32Array(maxRowRacks + 1);
    const rIntraCur = new Int32Array(maxRowRacks + 1);

    let intraCap = Math.max(256, maxRowRacks * 8);
    let intraLA = new Int32Array(intraCap);
    let intraLB = new Int32Array(intraCap);
    let intraW = new Float64Array(intraCap);
    let intraPadMm = new Float64Array(intraCap);
    let rIntraNbLocal = new Int32Array(intraCap * 2);
    let rIntraW = new Float64Array(intraCap * 2);
    let rIntraPad = new Float64Array(intraCap * 2);
    const ensureIntraCap = (need: number) => {
      if (need <= intraCap) return;
      while (intraCap < need) intraCap *= 2;
      const nextLA = new Int32Array(intraCap);
      const nextLB = new Int32Array(intraCap);
      const nextW = new Float64Array(intraCap);
      const nextP = new Float64Array(intraCap);
      nextLA.set(intraLA);
      nextLB.set(intraLB);
      nextW.set(intraW);
      nextP.set(intraPadMm);
      intraLA = nextLA;
      intraLB = nextLB;
      intraW = nextW;
      intraPadMm = nextP;
      rIntraNbLocal = new Int32Array(intraCap * 2);
      rIntraW = new Float64Array(intraCap * 2);
      rIntraPad = new Float64Array(intraCap * 2);
    };

    for (let r = 0; r < nRows; r++) {
      if (targetRows && !targetRows.has(r)) continue;
      const seedOrd = rowOrd[r];
      const m = seedOrd.length;
      if (m === 0) continue;

      const H = rowMaxHalf[r] + 1;
      for (let i = 0; i < m; i++) localIdxOf[seedOrd[i].idx] = i;

      // Group symmetry-identical racks in `seedOrd` (even across intervening switch bundles like `[compute, T0, compute]`).
      const reps: number[] = [];
      let eqCounter = 0;
      for (let i = 0; i < m; i++) {
        equivRepOfLocal[i] = -1;
        const bId = seedOrd[i].bundleIdx;
        const uIdx = seedOrd[i].idx;
        let matchedRep = -1;
        for (let rIdx = reps.length - 1; rIdx >= 0; rIdx--) {
          const repLocal = reps[rIdx];
          if (seedOrd[repLocal].bundleIdx === bId && sameGraphNeighbors(uIdx, seedOrd[repLocal].idx)) {
            matchedRep = repLocal;
            break;
          }
        }
        if (matchedRep >= 0) {
          equivRepOfLocal[i] = matchedRep;
          equivIdOfLocal[i] = equivIdOfLocal[matchedRep];
        } else {
          reps.push(i);
          equivIdOfLocal[i] = ++eqCounter;
        }
      }
      const allIdenticalRacks = eqCounter <= 1;

      // Fast path: full row (`slack === 0`) whose racks are 100% symmetry-identical has zero gain from any permutation or shift.
      if (allIdenticalRacks && rowMaxHalf[r] === rowNeededHalf[r]) {
        for (let i = 0; i < m; i++) localIdxOf[seedOrd[i].idx] = -1;
        rowBaseHalf[r] = 0;
        syncRowCoords(r);
        continue;
      }

      const ry = rowY[r];
      const tx = rowX[r];
      const bIdx = (r / rowsPerBlock) | 0;
      const fastTray = blockFastOk[bIdx] === 1;
      const yMid = blockMidY[bIdx];
      const yMid2 = yMid * 2;
      const yNorth2 = blockNorthY2[bIdx];
      const ySouth2 = blockSouthY2[bIdx];

      let hasHalfTileRack = cduHalfTiles % 2 !== 0 || powerHalfTiles % 2 !== 0;
      for (let i = 0; i < m; i++) {
        if (Math.round(seedOrd[i].tileWidth * 2) % 2 !== 0) hasHalfTileRack = true;
      }
      const hStep = hasHalfTileRack ? 1 : 2;

      for (let i = 0; i < m; i++) {
        const rowStride = i * H;
        const rep = equivRepOfLocal[i];
        if (rep >= 0) {
          extCostScratch.copyWithin(rowStride, rep * H, rep * H + H);
          continue;
        }
        const u = seedOrd[i].idx;
        fillSingleRackExtCost(
          u,
          r,
          bIdx,
          rowsPerBlock,
          rowStride,
          H,
          hStep,
          ry,
          tx,
          fastTray,
          yMid,
          yMid2,
          yNorth2,
          ySouth2,
          halfWidthMmOf[u],
          padMmOf[u],
          wNorth[u],
          wSouth[u],
          northBase,
          southBase,
          graph,
          bcSideHasBlock,
          totalBlockCount,
          curRowOf,
          curTrayX,
          curCenterY,
          padMmOf,
          horizTrayYs,
          sbNbYScratch,
          sbBasePadScratch,
          sbWScratch,
          extCostScratch,
        );
      }

      // Collect intra-row edges `(la, lb, w, padMm)` in local indices `0 .. m - 1`.
      let nIntra = 0;
      for (let i = 0; i < m; i++) {
        const u = seedOrd[i].idx;
        const uPad = padMmOf[u];
        for (let e = graph.adjOffsets[u], end = graph.adjOffsets[u + 1]; e < end; e++) {
          const nb = graph.adjTo[e];
          const j = localIdxOf[nb];
          if (j > i) {
            if (nIntra >= intraCap) ensureIntraCap(nIntra + 1);
            intraLA[nIntra] = i;
            intraLB[nIntra] = j;
            intraW[nIntra] = graph.adjW[e];
            intraPadMm[nIntra] = uPad + padMmOf[nb];
            nIntra += 1;
          }
        }
        for (let b = graph.bcOffsets[u], bEnd = graph.bcOffsets[u + 1]; b < bEnd; b++) {
          const k = graph.bcIdx[b];
          const side = graph.bcSide[b];
          const otherSide = side === 0 ? 1 : 0;
          if (!bcSideHasBlock[(k * 2 + otherSide) * totalBlockCount + bIdx]) continue;
          const bc = graph.bicliques[k];
          const otherRacks = side === 0 ? bc.racksB : bc.racksA;
          const otherMult = side === 0 ? bc.multB : bc.multA;
          const scale = bc.unitWeight * graph.bcMult[b];
          for (let q = 0; q < otherRacks.length; q++) {
            const nb = otherRacks[q];
            const j = localIdxOf[nb];
            if (j > i) {
              if (nIntra >= intraCap) ensureIntraCap(nIntra + 1);
              intraLA[nIntra] = i;
              intraLB[nIntra] = j;
              intraW[nIntra] = scale * otherMult[q];
              intraPadMm[nIntra] = uPad + padMmOf[nb];
              nIntra += 1;
            }
          }
        }
      }

      const cduCnt = rowCduCount[r];
      const pwrCnt = rowPwrCount[r];
      const liqCnt = rowLiqItCount[r];
      const pwrItCnt = rowPwrItCount[r];

      let bestOrd = seedOrd.slice();
      let bestHalfOffset = rowBaseHalf[r];
      let bestScore = Infinity;

      const evaluate = (cand: readonly LogicalRack[]): { score: number; halfOffset: number } => {
        const neededHalf = computeRelHalfTiles(
          cand,
          cduCnt,
          pwrCnt,
          liqCnt,
          pwrItCnt,
          cduHalfTiles,
          powerHalfTiles,
          candRel,
        );
        const maxSlackHalf = Math.max(0, rowMaxHalf[r] - neededHalf);

        let intraCost = 0;
        if (nIntra > 0) {
          for (let i = 0; i < m; i++) {
            const uIdx = cand[i].idx;
            localY[localIdxOf[uIdx]] = candRel[i] * 300 + halfWidthMmOf[uIdx];
          }
          for (let e = 0; e < nIntra; e++) {
            const d = localY[intraLA[e]] - localY[intraLB[e]];
            const totalMm = (intraPadMm[e] + (d < 0 ? -d : d) + 0.5) | 0;
            intraCost += intraW[e] * ((((totalMm + 1499) * INV_500) | 0) * 0.5);
          }
        }

        let bestExt = Infinity;
        let bestOff = 0;
        if (maxSlackHalf === 0) {
          let ext = 0;
          for (let i = 0; i < m; i++) {
            ext += extCostScratch[localIdxOf[cand[i].idx] * H + candRel[i]];
          }
          bestExt = ext;
        } else {
          for (let off = 0; off <= maxSlackHalf; off += hStep) {
            let ext = 0;
            for (let i = 0; i < m; i++) {
              const seedPos = localIdxOf[cand[i].idx];
              ext += extCostScratch[seedPos * H + off + candRel[i]];
            }
            const targetOff = ext > 0 ? maxSlackHalf / 2 : 0;
            if (
              ext < bestExt - 1e-9 ||
              (Math.abs(ext - bestExt) <= 1e-9 &&
                Math.abs(off - targetOff) < Math.abs(bestOff - targetOff) - 1e-9)
            ) {
              bestExt = ext;
              bestOff = off;
            }
          }
        }
        return { score: intraCost + bestExt, halfOffset: bestOff };
      };

      const consider = (cand: readonly LogicalRack[]) => {
        const res = evaluate(cand);
        if (res.score < bestScore - 1e-6) {
          bestScore = res.score;
          bestHalfOffset = res.halfOffset;
          bestOrd = cand.slice();
          return true;
        }
        return false;
      };

      // 1. Seed orientation and mirrored orientation.
      const initRes = evaluate(seedOrd);
      bestScore = initRes.score;
      bestHalfOffset = initRes.halfOffset;
      bestOrd = seedOrd.slice();

      if (m >= 2 && !allIdenticalRacks) {
        consider([...seedOrd].reverse());

        // 2. Contiguous same-bundle block shifts across all insertion positions `0 .. rest.length`
        //    (solves heterogeneous 1-tile compute+CDU vs 2-tile switch rows in both 1-block midpoint & multi-block edge pull).
        const distinctBundles: number[] = [];
        for (let i = 0; i < m; i++) {
          const b = seedOrd[i].bundleIdx;
          if (!distinctBundles.includes(b)) distinctBundles.push(b);
        }

        if (!targetRows && distinctBundles.length >= 2) {
          const candBuf = new Array<LogicalRack>(m);
          const evalShift = (a: readonly LogicalRack[], b: readonly LogicalRack[], pos: number) => {
            let ptr = 0;
            for (let k = 0; k < pos; k++) candBuf[ptr++] = a[k];
            for (let k = 0; k < b.length; k++) candBuf[ptr++] = b[k];
            for (let k = pos; k < a.length; k++) candBuf[ptr++] = a[k];
            consider(candBuf);
          };
          for (const bId of distinctBundles) {
            const blk = seedOrd.filter((x) => x.bundleIdx === bId);
            const rest = seedOrd.filter((x) => x.bundleIdx !== bId);
            if (blk.length === 0 || rest.length === 0 || blk.length > Math.ceil(m * 0.6)) continue;

            const L = rest.length;
            const testPositions = L <= 8
              ? Array.from({ length: L + 1 }, (_, idx) => idx)
              : [...new Set([0, Math.floor(L / 4), Math.floor(L / 2), Math.ceil(L / 2), Math.floor((3 * L) / 4), L])];

            for (let pIdx = 0; pIdx < testPositions.length; pIdx++) {
              evalShift(rest, blk, testPositions[pIdx]);
            }

            // Skip testing reversed `(rest, blk)` when every rack in `rest` (and `blk`) is symmetry-identical.
            const eqRest0 = equivIdOfLocal[localIdxOf[rest[0].idx]];
            let restHasDistinct = false;
            for (let k = 1; k < rest.length; k++) {
              if (equivIdOfLocal[localIdxOf[rest[k].idx]] !== eqRest0) { restHasDistinct = true; break; }
            }
            const eqBlk0 = equivIdOfLocal[localIdxOf[blk[0].idx]];
            let blkHasDistinct = false;
            for (let k = 1; k < blk.length; k++) {
              if (equivIdOfLocal[localIdxOf[blk[k].idx]] !== eqBlk0) { blkHasDistinct = true; break; }
            }
            if (restHasDistinct || blkHasDistinct) {
              const revRest = restHasDistinct ? [...rest].reverse() : rest;
              const revBlk = blkHasDistinct ? [...blk].reverse() : blk;
              for (let pIdx = 0; pIdx < testPositions.length; pIdx++) {
                evalShift(revRest, revBlk, testPositions[pIdx]);
              }
            }
          }
        }

        // 3. Per-cluster sub-segment shifts when multiple clusters share a single row.
        const distinctPods = new Set<number>();
        for (let i = 0; i < m; i++) {
          if (bestOrd[i].podId >= 0) distinctPods.add(bestOrd[i].podId);
        }
        if (distinctPods.size >= 2) {
          for (const shiftMode of ['start', 'mid', 'end'] as const) {
            const built: LogicalRack[] = [];
            let segStart = 0;
            while (segStart < m) {
              const pid = bestOrd[segStart].podId;
              let segEnd = segStart + 1;
              while (segEnd < m && bestOrd[segEnd].podId === pid) segEnd += 1;
              const seg = bestOrd.slice(segStart, segEnd);
              const segBundles = [...new Set(seg.map((x) => x.bundleIdx))];
              if (pid >= 0 && segBundles.length === 2) {
                const b0 = seg.filter((x) => x.bundleIdx === segBundles[0]);
                const b1 = seg.filter((x) => x.bundleIdx === segBundles[1]);
                const [minor, major] = b0.length <= b1.length ? [b0, b1] : [b1, b0];
                if (shiftMode === 'start') built.push(...minor, ...major);
                else if (shiftMode === 'end') built.push(...major, ...minor);
                else {
                  const mid = Math.floor(major.length / 2);
                  built.push(...major.slice(0, mid), ...minor, ...major.slice(mid));
                }
              } else {
                built.push(...seg);
              }
              segStart = segEnd;
            }
            consider(built);
          }
        }

        // 4. Local adjacent swaps + same-bundle intra-row ordering passes (with O(deg_intra) exact same-bundle delta).
        for (let i = 0; i < m; i++) rIntraDeg[i] = 0;
        for (let e = 0; e < nIntra; e++) {
          rIntraDeg[intraLA[e]] += 1;
          rIntraDeg[intraLB[e]] += 1;
        }
        rIntraOff[0] = 0;
        for (let i = 0; i < m; i++) {
          rIntraOff[i + 1] = rIntraOff[i] + rIntraDeg[i];
          rIntraCur[i] = rIntraOff[i];
        }
        for (let e = 0; e < nIntra; e++) {
          const la = intraLA[e];
          const lb = intraLB[e];
          const w = intraW[e];
          const pad = intraPadMm[e];
          const pa = rIntraCur[la]++;
          rIntraNbLocal[pa] = lb;
          rIntraW[pa] = w;
          rIntraPad[pa] = pad;
          const pb = rIntraCur[lb]++;
          rIntraNbLocal[pb] = la;
          rIntraW[pb] = w;
          rIntraPad[pb] = pad;
        }

        // Identify same-bundle racks that share identical intra-row neighbor sets/weights (`intraDelta === 0` on swap).
        if (nIntra > 0) {
          let intraEqCount = 0;
          for (let i = 0; i < m; i++) {
            const bId = seedOrd[i].bundleIdx;
            const iS = rIntraOff[i];
            const degI = rIntraDeg[i];
            let matched = -1;
            for (let p = i - 1; p >= 0; p--) {
              if (seedOrd[p].bundleIdx !== bId || rIntraDeg[p] !== degI) continue;
              const pS = rIntraOff[p];
              let same = true;
              for (let k = 0; k < degI; k++) {
                if (
                  rIntraNbLocal[iS + k] !== rIntraNbLocal[pS + k] ||
                  rIntraW[iS + k] !== rIntraW[pS + k] ||
                  rIntraPad[iS + k] !== rIntraPad[pS + k]
                ) {
                  same = false;
                  break;
                }
              }
              if (same) {
                matched = p;
                break;
              }
            }
            intraEqIdOfLocal[i] = matched >= 0 ? intraEqIdOfLocal[matched] : ++intraEqCount;
          }
        }

        const working = bestOrd.slice();
        let workIntraCost = 0;
        let workSlack = 0;
        let workIdealCenterHalf = 0;

        const syncWorkingMeta = () => {
          const wn = computeRelHalfTiles(
            working,
            cduCnt,
            pwrCnt,
            liqCnt,
            pwrItCnt,
            cduHalfTiles,
            powerHalfTiles,
            workRel,
          );
          workSlack = Math.max(0, rowMaxHalf[r] - wn);
          workIdealCenterHalf = hStep === 2
            ? Math.floor(workSlack / 4) * 2
            : Math.floor(workSlack / 2);
          for (let i = 0; i < m; i++) {
            const uIdx = working[i].idx;
            const lIdx = localIdxOf[uIdx];
            workPosOfLocal[lIdx] = i;
            localY[lIdx] = workRel[i] * 300 + halfWidthMmOf[uIdx];
          }

          workIntraCost = 0;
          if (nIntra > 0) {
            for (let e = 0; e < nIntra; e++) {
              const d = localY[intraLA[e]] - localY[intraLB[e]];
              const totalMm = (intraPadMm[e] + (d < 0 ? -d : d) + 0.5) | 0;
              workIntraCost += intraW[e] * ((((totalMm + 1499) * INV_500) | 0) * 0.5);
            }
          }

          for (let off = 0; off <= workSlack; off += hStep) {
            let ext = 0;
            for (let i = 0; i < m; i++) {
              ext += extCostScratch[localIdxOf[working[i].idx] * H + off + workRel[i]];
            }
            workExtByOff[off] = ext;
          }
        };
        syncWorkingMeta();

        const trySameBundleSwap = (i: number, j: number): boolean => {
          const la = localIdxOf[working[i].idx];
          const lb = localIdxOf[working[j].idx];
          if (equivIdOfLocal[la] === equivIdOfLocal[lb]) return false;

          let intraDelta = 0;
          if (nIntra > 0 && intraEqIdOfLocal[la] !== intraEqIdOfLocal[lb]) {
            const hw = halfWidthMmOf[working[i].idx];
            const ya = workRel[i] * 300 + hw;
            const yb = workRel[j] * 300 + hw;
            for (let e = rIntraOff[la], end = rIntraOff[la + 1]; e < end; e++) {
              const lc = rIntraNbLocal[e];
              if (lc === lb) continue;
              const pc = workPosOfLocal[lc];
              const yc = workRel[pc] * 300 + halfWidthMmOf[working[pc].idx];
              const pad = rIntraPad[e];
              const da = ya - yc;
              const db = yb - yc;
              const beforeM = (((((pad + (da < 0 ? -da : da) + 0.5) | 0) + 1499) * INV_500) | 0) * 0.5;
              const afterM = (((((pad + (db < 0 ? -db : db) + 0.5) | 0) + 1499) * INV_500) | 0) * 0.5;
              intraDelta += rIntraW[e] * (afterM - beforeM);
            }
            for (let e = rIntraOff[lb], end = rIntraOff[lb + 1]; e < end; e++) {
              const lc = rIntraNbLocal[e];
              if (lc === la) continue;
              const pc = workPosOfLocal[lc];
              const yc = workRel[pc] * 300 + halfWidthMmOf[working[pc].idx];
              const pad = rIntraPad[e];
              const db = yb - yc;
              const da = ya - yc;
              const beforeM = (((((pad + (db < 0 ? -db : db) + 0.5) | 0) + 1499) * INV_500) | 0) * 0.5;
              const afterM = (((((pad + (da < 0 ? -da : da) + 0.5) | 0) + 1499) * INV_500) | 0) * 0.5;
              intraDelta += rIntraW[e] * (afterM - beforeM);
            }
          }

          const ra = workRel[i];
          const rb = workRel[j];
          let candBestExt: number;
          let candBestOff: number;
          if (workSlack === 0) {
            candBestOff = 0;
            candBestExt =
              workExtByOff[0] +
              extCostScratch[la * H + rb] -
              extCostScratch[la * H + ra] +
              extCostScratch[lb * H + ra] -
              extCostScratch[lb * H + rb];
          } else {
            candBestExt = Infinity;
            candBestOff = workIdealCenterHalf;
            for (let off = 0; off <= workSlack; off += hStep) {
              const dExt =
                extCostScratch[la * H + off + rb] -
                extCostScratch[la * H + off + ra] +
                extCostScratch[lb * H + off + ra] -
                extCostScratch[lb * H + off + rb];
              const ext = workExtByOff[off] + dExt;
              if (
                ext < candBestExt - 1e-9 ||
                (Math.abs(ext - candBestExt) <= 1e-9 &&
                  Math.abs(off - workSlack / 2) < Math.abs(candBestOff - workSlack / 2) - 1e-9)
              ) {
                candBestExt = ext;
                candBestOff = off;
              }
            }
          }

          const candScore = workIntraCost + intraDelta + candBestExt;
          if (candScore < bestScore - 1e-6) {
            for (let off = 0; off <= workSlack; off += hStep) {
              workExtByOff[off] +=
                extCostScratch[la * H + off + rb] -
                extCostScratch[la * H + off + ra] +
                extCostScratch[lb * H + off + ra] -
                extCostScratch[lb * H + off + rb];
            }
            workIntraCost += intraDelta;
            const tmp = working[i];
            working[i] = working[j];
            working[j] = tmp;
            workPosOfLocal[la] = j;
            workPosOfLocal[lb] = i;
            bestScore = candScore;
            bestHalfOffset = candBestOff;
            bestOrd = working.slice();
            return true;
          }
          return false;
        };

        for (let pass = 0; pass < 2; pass++) {
          let improved = false;
          for (let i = 0; i < m - 1; i++) {
            if (working[i].bundleIdx === working[i + 1].bundleIdx) {
              if (trySameBundleSwap(i, i + 1)) improved = true;
            } else {
              const tmp = working[i];
              working[i] = working[i + 1];
              working[i + 1] = tmp;
              const res = evaluate(working);
              if (res.score < bestScore - 1e-6) {
                bestScore = res.score;
                bestHalfOffset = res.halfOffset;
                bestOrd = working.slice();
                syncWorkingMeta();
                improved = true;
              } else {
                working[i + 1] = working[i];
                working[i] = tmp;
              }
            }
          }
          const span = m <= 24 ? m : 8;
          for (let i = 0; i < m; i++) {
            const jLim = Math.min(m, i + span);
            for (let j = i + 2; j < jLim; j++) {
              if (working[i].bundleIdx !== working[j].bundleIdx) continue;
              if (trySameBundleSwap(i, j)) improved = true;
            }
          }
          if (!improved) break;
        }
      }

      for (let i = 0; i < m; i++) localIdxOf[seedOrd[i].idx] = -1;

      rowOrd[r] = bestOrd;
      rowBaseHalf[r] = bestHalfOffset;
      syncRowCoords(r);
    }
  };

  runIntraRowPass();

  // 3. Bounded O(V) graph-neighborhood cross-row compatible swap pass across all scales (`V > 240` included).
  if (nRacks >= 2 && (graph.edgeCount > 0 || graph.bicliques.length > 0) && nRows >= 2) {
    const posInRow = new Int32Array(nRacks);
    for (let r = 0; r < nRows; r++) {
      const ord = rowOrd[r];
      for (let i = 0; i < ord.length; i++) posInRow[ord[i].idx] = i;
    }

    const { adjOffsets, adjTo, adjW, bicliques, bcOffsets, bcIdx, bcSide, bcMult, totalDegCount } = graph;
    const degW = new Float64Array(nRacks);
    const wantX = new Float64Array(nRacks);
    const wantY = new Float64Array(nRacks);
    computeRackNeighborCentroids(nRacks, graph, curRowOf, curTrayX, curCenterY, degW, wantX, wantY);

    const exactIncidentDelta = (u: number, candTx: number, candY: number, ignoreNb: number): number => {
      const curTx = curTrayX[u];
      const curY = curCenterY[u];
      const padU = padMmOf[u];
      let delta = 0;
      const evalNb = (nb: number, w: number) => {
        if (nb === ignoreNb) return;
        const nbTx = curTrayX[nb];
        const nbY = curCenterY[nb];
        const padSum = padU + padMmOf[nb];

        const dxBefore = Math.abs(curTx - nbTx);
        const beforeMm = padSum + (dxBefore < 1e-6 ? Math.abs(curY - nbY) : dxBefore + bestVertViaHorizTrays(curY, nbY, horizTrayYs));
        const beforeM = Math.ceil((beforeMm / 1000 + CROSS_SLACK_M) / CROSS_ROUND_M) * CROSS_ROUND_M;

        const dxAfter = Math.abs(candTx - nbTx);
        const afterMm = padSum + (dxAfter < 1e-6 ? Math.abs(candY - nbY) : dxAfter + bestVertViaHorizTrays(candY, nbY, horizTrayYs));
        const afterM = Math.ceil((afterMm / 1000 + CROSS_SLACK_M) / CROSS_ROUND_M) * CROSS_ROUND_M;

        delta += w * (afterM - beforeM);
      };
      for (let e = adjOffsets[u], end = adjOffsets[u + 1]; e < end; e++) {
        evalNb(adjTo[e], adjW[e]);
      }
      for (let b = bcOffsets[u], bEnd = bcOffsets[u + 1]; b < bEnd; b++) {
        const bc = bicliques[bcIdx[b]];
        const side = bcSide[b];
        const otherRacks = side === 0 ? bc.racksB : bc.racksA;
        const otherMult = side === 0 ? bc.multB : bc.multA;
        const scale = bc.unitWeight * bcMult[b];
        for (let j = 0; j < otherRacks.length; j++) evalNb(otherRacks[j], scale * otherMult[j]);
      }
      return delta;
    };

    const canSwapAcrossRows = (u: number, v: number): boolean => {
      const ru = curRowOf[u];
      const rv = curRowOf[v];
      if (ru === rv) return false;
      const rku = racks[u];
      const rkv = racks[v];
      if (Math.abs(rku.tileWidth - rkv.tileWidth) > EPS) return false;

      // Verify sidecar counts and row power budgets remain valid without displacing sibling racks in `ru` or `rv`.
      const nextLiqU = rowLiqMaxKw[ru] - (rku.needsCdu ? rku.maxW / 1000 : 0) + (rkv.needsCdu ? rkv.maxW / 1000 : 0);
      const nextPwrU = rowPwrMaxKw[ru] - (rku.needsPower ? rku.maxW / 1000 : 0) + (rkv.needsPower ? rkv.maxW / 1000 : 0);
      const scU = sidecarCountsForRow(nextLiqU, nextPwrU, sidecars);
      if (scU.cduCount !== rowCduCount[ru] || scU.powerCount !== rowPwrCount[ru]) return false;
      if ((rku.needsCdu !== rkv.needsCdu && rowCduCount[ru] > 0) || (rku.needsPower !== rkv.needsPower && rowPwrCount[ru] > 0)) {
        return false;
      }

      const nextLiqV = rowLiqMaxKw[rv] - (rkv.needsCdu ? rkv.maxW / 1000 : 0) + (rku.needsCdu ? rku.maxW / 1000 : 0);
      const nextPwrV = rowPwrMaxKw[rv] - (rkv.needsPower ? rkv.maxW / 1000 : 0) + (rku.needsPower ? rku.maxW / 1000 : 0);
      const scV = sidecarCountsForRow(nextLiqV, nextPwrV, sidecars);
      if (scV.cduCount !== rowCduCount[rv] || scV.powerCount !== rowPwrCount[rv]) return false;
      if ((rku.needsCdu !== rkv.needsCdu && rowCduCount[rv] > 0) || (rku.needsPower !== rkv.needsPower && rowPwrCount[rv] > 0)) {
        return false;
      }

      const nextTypU = rowTypW[ru] - rku.typicalW + rkv.typicalW;
      const nextTypV = rowTypW[rv] - rkv.typicalW + rku.typicalW;
      if (
        (nextTypU > rowBudgetW + EPS && nextTypU > rowTypW[ru] + EPS) ||
        (nextTypV > rowBudgetW + EPS && nextTypV > rowTypW[rv] + EPS)
      ) {
        return false;
      }
      return true;
    };

    const touchedRows = new Set<number>();
    const rowBlocks = Math.max(1, Math.ceil(nRows / rowsPerBlock));
    const colPitch = nRows >= 2 && rowsPerBlock >= 2 ? Math.abs(rowX[1] - rowX[0]) : 2400;
    const blockPitch = rowBlocks >= 2 ? Math.abs(rowY[rowsPerBlock] - rowY[0]) : FLOOR_TILE_MM * 48;
    const westX = rowX[0];
    const northY = rowY[0];

    const minDispMm = nRacks > 500 ? Math.max(3600, colPitch * 2) : 1200;

    for (let u = 0; u < nRacks; u++) {
      if (degW[u] <= 0 || totalDegCount[u] > 96) continue;
      const disp = Math.abs(curTrayX[u] - wantX[u]) + Math.abs(curCenterY[u] - wantY[u]);
      if (disp < minDispMm) continue;

      const targetCol = Math.max(0, Math.min(rowsPerBlock - 1, Math.round((wantX[u] - westX) / Math.max(1, colPitch))));
      const targetB = Math.max(0, Math.min(rowBlocks - 1, Math.round((wantY[u] - northY) / Math.max(1, blockPitch))));
      const candRows = [targetB * rowsPerBlock + targetCol];
      for (let e = adjOffsets[u], end = adjOffsets[u + 1]; e < end && candRows.length < 3; e++) {
        const nr = curRowOf[adjTo[e]];
        if (nr !== curRowOf[u] && !candRows.includes(nr)) candRows.push(nr);
      }
      for (let b = bcOffsets[u], bEnd = bcOffsets[u + 1]; b < bEnd && candRows.length < 3; b++) {
        const bc = bicliques[bcIdx[b]];
        const otherRacks = bcSide[b] === 0 ? bc.racksB : bc.racksA;
        for (let j = 0; j < otherRacks.length && candRows.length < 3; j++) {
          const nr = curRowOf[otherRacks[j]];
          if (nr !== curRowOf[u] && !candRows.includes(nr)) candRows.push(nr);
        }
      }

      let bestV = -1;
      let bestGain = nRacks > 1000 ? -2.0 * degW[u] : -1e-6;
      for (const cr of candRows) {
        if (cr < 0 || cr >= nRows || cr === curRowOf[u]) continue;
        const ord = rowOrd[cr];
        let checked = 0;
        for (let idx = 0; idx < ord.length && checked < 4; idx++) {
          const v = ord[idx].idx;
          if (totalDegCount[v] > 96 || !canSwapAcrossRows(u, v)) continue;
          // Fast L1 centroid pre-filter before exact tray-routed incident evaluation.
          const approx =
            degW[u] * ((Math.abs(curTrayX[v] - wantX[u]) + Math.abs(curCenterY[v] - wantY[u])) -
              (Math.abs(curTrayX[u] - wantX[u]) + Math.abs(curCenterY[u] - wantY[u]))) +
            degW[v] * ((Math.abs(curTrayX[u] - wantX[v]) + Math.abs(curCenterY[u] - wantY[v])) -
              (Math.abs(curTrayX[v] - wantX[v]) + Math.abs(curCenterY[v] - wantY[v])));
          if (approx > 500 * (degW[u] + degW[v])) continue;
          checked += 1;
          const gain =
            exactIncidentDelta(u, curTrayX[v], curCenterY[v], v) +
            exactIncidentDelta(v, curTrayX[u], curCenterY[u], u);
          if (gain < bestGain) {
            bestGain = gain;
            bestV = v;
          }
        }
      }

      if (bestV >= 0) {
        const ru = curRowOf[u];
        const rv = curRowOf[bestV];
        const pu = posInRow[u];
        const pv = posInRow[bestV];
        const rku = racks[u];
        const rkv = racks[bestV];

        rowOrd[ru][pu] = rkv;
        rowOrd[rv][pv] = rku;
        posInRow[u] = pv;
        posInRow[bestV] = pu;
        curRowOf[u] = rv;
        curRowOf[bestV] = ru;

        const txU = curTrayX[u];
        const yU = curCenterY[u];
        curTrayX[u] = curTrayX[bestV];
        curCenterY[u] = curCenterY[bestV];
        curTrayX[bestV] = txU;
        curCenterY[bestV] = yU;

        rowTypW[ru] = rowTypW[ru] - rku.typicalW + rkv.typicalW;
        rowTypW[rv] = rowTypW[rv] - rkv.typicalW + rku.typicalW;
        rowLiqMaxKw[ru] = rowLiqMaxKw[ru] - (rku.needsCdu ? rku.maxW / 1000 : 0) + (rkv.needsCdu ? rkv.maxW / 1000 : 0);
        rowLiqMaxKw[rv] = rowLiqMaxKw[rv] - (rkv.needsCdu ? rkv.maxW / 1000 : 0) + (rku.needsCdu ? rku.maxW / 1000 : 0);
        rowPwrMaxKw[ru] = rowPwrMaxKw[ru] - (rku.needsPower ? rku.maxW / 1000 : 0) + (rkv.needsPower ? rkv.maxW / 1000 : 0);
        rowPwrMaxKw[rv] = rowPwrMaxKw[rv] - (rkv.needsPower ? rkv.maxW / 1000 : 0) + (rku.needsPower ? rku.maxW / 1000 : 0);

        touchedRows.add(ru);
        touchedRows.add(rv);
      }
    }

    if (touchedRows.size > 0) {
      runIntraRowPass(touchedRows);
    }
  }

  // Derive each row's dominant north-to-south member order (`asc` vs `desc`) from its final placed IT racks.
  const optimizedRows = Array.from({ length: nRows }, (_, r) => {
    const ord = rowOrd[r];
    let ascPairs = 0;
    let descPairs = 0;
    for (let i = 0; i < ord.length; i++) {
      for (let j = i + 1; j < ord.length; j++) {
        if (ord[i].bundleIdx === ord[j].bundleIdx) {
          if (ord[i].idx < ord[j].idx) ascPairs += 1;
          else descPairs += 1;
        }
      }
    }
    const dir: 'asc' | 'desc' = descPairs > ascPairs ? 'desc' : ascPairs > descPairs ? 'asc' : rowSpecs[r].dir;
    return {
      ord,
      baseHalfOffset: rowBaseHalf[r],
      dir,
    };
  });

  return { optimizedRows };
}

function computeCableLengthStatsFromGraph(
  racks: readonly LogicalRack[],
  slotOfRack: readonly PhysicalSlotCoord[],
  graph: RackGraph,
  horizTrayYs: Float64Array,
  rowsPerBlock: number,
): CableLengthStats {
  let crossRackCables = 0;
  let totalCrossRackLengthM = 0;
  let minCrossRackLengthM = Infinity;
  let maxCrossRackLengthM = 0;

  const nRacks = racks.length;
  const trayXOf = new Float64Array(nRacks);
  const centerYOf = new Float64Array(nRacks);
  const padMmOf = new Float64Array(nRacks);
  const blockOf = new Int32Array(nRacks);
  for (let i = 0; i < nRacks; i++) {
    const s = slotOfRack[i];
    trayXOf[i] = s.trayX;
    centerYOf[i] = s.centerY;
    padMmOf[i] = s.legFromRackEdgeMm + racks[i].heightMm;
    blockOf[i] = (s.rowIdx / rowsPerBlock) | 0;
  }

  const { edgeU, edgeV, edgeW, edgeCount, bicliques } = graph;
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
    if (dx < 1e-6 || blockOf[u] !== blockOf[v] || nHoriz === 0) {
      // Same lengthwise tray OR cross-block pair (at least one cross-aisle horizontal tray strictly separates blocks `bu != bv`).
      planVertAndDx = dx + Math.abs(ya - yb);
    } else {
      planVertAndDx = dx + bestVertViaHorizTrays(ya, yb, horizTrayYs);
    }
    const totalMm = planVertAndDx + padMmOf[u] + padMmOf[v];
    const roundedMm = Math.round(totalMm);
    const lenM = Math.abs(totalMm - roundedMm) < 1e-6
      ? (((roundedMm + 1499) * INV_500) | 0) * 0.5
      : Math.ceil((totalMm / 1000 + CROSS_SLACK_M) / CROSS_ROUND_M) * CROSS_ROUND_M;
    crossRackCables += w;
    totalCrossRackLengthM += w * lenM;
    if (lenM < minCrossRackLengthM) minCrossRackLengthM = lenM;
    if (lenM > maxCrossRackLengthM) maxCrossRackLengthM = lenM;
  }
  for (let k = 0; k < bicliques.length; k++) {
    const bc = bicliques[k];
    const uw = bc.unitWeight;
    const { racksA, multA, racksB, multB } = bc;
    const lenA = racksA.length;
    const lenB = racksB.length;
    for (let i = 0; i < lenA; i++) {
      const u = racksA[i];
      const wa = uw * multA[i];
      const txA = trayXOf[u];
      const ya = centerYOf[u];
      const padA = padMmOf[u];
      const bA = blockOf[u];
      for (let j = 0; j < lenB; j++) {
        const v = racksB[j];
        const w = wa * multB[j];
        const dx = Math.abs(txA - trayXOf[v]);
        const yb = centerYOf[v];
        const planVertAndDx = dx < 1e-6 || bA !== blockOf[v] || nHoriz === 0
          ? dx + Math.abs(ya - yb)
          : dx + bestVertViaHorizTrays(ya, yb, horizTrayYs);
        const totalMm = planVertAndDx + padA + padMmOf[v];
        const roundedMm = Math.round(totalMm);
        const lenM = Math.abs(totalMm - roundedMm) < 1e-6
          ? (((roundedMm + 1499) * INV_500) | 0) * 0.5
          : Math.ceil((totalMm / 1000 + CROSS_SLACK_M) / CROSS_ROUND_M) * CROSS_ROUND_M;
        crossRackCables += w;
        totalCrossRackLengthM += w * lenM;
        if (lenM < minCrossRackLengthM) minCrossRackLengthM = lenM;
        if (lenM > maxCrossRackLengthM) maxCrossRackLengthM = lenM;
      }
    }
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
// 7. Topology-Invariant `WeakMap` Cache & Main Synthesizer Entry Point
// ---------------------------------------------------------------------------

interface CachedTopoGraph {
  readonly lib: Library;
  readonly rackDesigns: readonly RackDesign[];
  readonly overridesKey: string;
  readonly bundles: readonly DesignBundle[];
  readonly groupPlans: readonly GroupRackPlan[];
  readonly baseWarnings: readonly string[];
  readonly logicalRacks: readonly LogicalRack[];
  readonly runsByGroup: ReadonlyMap<string, readonly MemberRun[]>;
  readonly graph: RackGraph;
  readonly clusterSequence: readonly LogicalRack[];
  readonly hubSequence: readonly LogicalRack[];
  readonly clusterSpanEdges: SeqSpanEdges;
  readonly hubSpanEdges: SeqSpanEdges;
}

const TOPO_GRAPH_CACHE = new WeakMap<VirtualTopo, CachedTopoGraph>();

function sameRackDesignElements(a: readonly RackDesign[], b: readonly RackDesign[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function serializeGroupDesignOverrides(overrides?: Record<string, string>): string {
  if (!overrides) return '';
  const keys = Object.keys(overrides).sort();
  if (!keys.length) return '';
  return keys.map((k) => `${k}\u0000${overrides[k]}`).join('\u0001');
}

function getOrBuildTopoGraph(options: SynthesizeDcLayoutOptions): CachedTopoGraph {
  const { topo, rackDesigns, lib } = options;
  const overridesKey = serializeGroupDesignOverrides(options.groupRackDesignOverrides);
  const hit = TOPO_GRAPH_CACHE.get(topo);
  if (
    hit &&
    hit.lib === lib &&
    hit.overridesKey === overridesKey &&
    sameRackDesignElements(hit.rackDesigns, rackDesigns)
  ) {
    return hit;
  }

  const baseWarnings: string[] = [];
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
        baseWarnings.push(`Group "${g.name}": rack_design "${explicitId}" was not found in project rack designs.`);
        continue;
      }
      if (!lib.racks.get(explicit.templateId)) {
        baseWarnings.push(`Group "${g.name}": rack design "${explicit.name}" (${explicit.id}) references unknown rack template "${explicit.templateId}".`);
        continue;
      }
      if (!isItRackDesign(lib, explicit)) {
        const tplKind = lib.racks.get(explicit.templateId)?.kind ?? 'non-IT';
        baseWarnings.push(`Group "${g.name}": rack design "${explicit.name}" (${explicit.id}) uses an infrastructure (${tplKind}) rack template instead of an IT rack template.`);
        continue;
      }
      if (!g.deviceType) {
        baseWarnings.push(`Group "${g.name}" (${g.role}, ${g.count} devices) has no device_type; cannot resolve placements in "${explicit.name}".`);
        continue;
      }
      const explicitDev = lib.devices.get(g.deviceType);
      const explicitTpl = lib.racks.get(explicit.templateId)!;
      if (explicitDev && unitSystemProblem(explicitDev, explicitTpl)) {
        baseWarnings.push(
          `Group "${g.name}": rack design "${explicit.name}" (${explicit.id}) uses a ${explicitTpl.unitSystem} rack template, which does not fit ${explicitDev.height.system} device "${g.deviceType}".`,
        );
        continue;
      }
      if (rackMountedPlacementsOf(lib, explicit, g.deviceType).length === 0) {
        baseWarnings.push(`Group "${g.name}": rack design "${explicit.name}" (${explicit.id}) has 0 rack-mounted "${g.deviceType}" placements.`);
        continue;
      }
      matchedDesignOfGroup.set(g.name, explicit);
      continue;
    }

    if (!g.deviceType) {
      baseWarnings.push(`Group "${g.name}" (${g.role}, ${g.count} devices) has no device_type; skipped from layout synthesis.`);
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
        baseWarnings.push(
          `Group "${g.name}" (${g.count} × ${g.deviceType}): rack design "${unitMismatchMatch.name}" uses a ${tplSys} rack template, which does not fit ${targetDev!.height.system} device "${g.deviceType}".`,
        );
      } else if (nonItMatch) {
        const tplKind = lib.racks.get(nonItMatch.templateId)?.kind ?? 'non-IT';
        baseWarnings.push(
          `Group "${g.name}" (${g.count} × ${g.deviceType}): rack design "${nonItMatch.name}" uses an infrastructure (${tplKind}) rack template; select an IT rack template for "${g.deviceType}".`,
        );
      } else {
        baseWarnings.push(`Group "${g.name}" (${g.count} × ${g.deviceType}): no Rack Design contains rack-mounted "${g.deviceType}" placements.`);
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
        baseWarnings.push(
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
      baseWarnings.push(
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

  // 3. Instantiate LogicalRacks, build full-scale CSR `RackGraph`, and compute graph-driven 1D rack ordering.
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
    const nSlices = bundle.groups.length;
    const typicalW = bundle.metrics.typicalW;
    const maxW = bundle.metrics.maxW;
    for (let k = 0; k < bundle.rackCount; k++) {
      const slices: LogicalRackGroupSlice[] = new Array(nSlices);
      for (let sIdx = 0; sIdx < nSlices; sIdx++) {
        const sl = bundle.groups[sIdx];
        const cap = sl.uPositions.length;
        const gCount = sl.group.count;
        const mStart = k * cap;
        const mEnd = mStart + cap;
        slices[sIdx] = {
          group: sl.group,
          memberStart: mStart < gCount ? mStart : gCount,
          memberEnd: mEnd < gCount ? mEnd : gCount,
          uAllAssigned: sl.uPositions,
        };
      }
      logicalRacks.push({
        idx: logicalRacks.length,
        bundleIdx,
        design: bundle.design,
        tileWidth: bundle.tileWidth,
        heightMm: bundle.heightMm,
        typicalW,
        maxW,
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
  const { clusterSequence, hubSequence } = orderRacksFromGraph(logicalRacks, graph);
  const clusterSpanEdges = buildSeqSpanEdges(clusterSequence, graph, 128);
  const hubSpanEdges = buildSeqSpanEdges(hubSequence, graph, 128);

  const built: CachedTopoGraph = {
    lib,
    rackDesigns: [...rackDesigns],
    overridesKey,
    bundles,
    groupPlans,
    baseWarnings,
    logicalRacks,
    runsByGroup,
    graph,
    clusterSequence,
    hubSequence,
    clusterSpanEdges,
    hubSpanEdges,
  };
  TOPO_GRAPH_CACHE.set(topo, built);
  return built;
}

export function synthesizeDcLayoutFromTopo(options: SynthesizeDcLayoutOptions): SynthesizedDcLayoutResult {
  const { topo, rackDesigns, lib } = options;
  const cached = getOrBuildTopoGraph(options);
  const {
    bundles,
    logicalRacks,
    runsByGroup,
    graph,
    clusterSequence,
    hubSequence,
    clusterSpanEdges,
    hubSpanEdges,
  } = cached;
  const warnings: string[] = [...cached.baseWarnings];
  const groupPlans: GroupRackPlan[] = cached.groupPlans.map((p) => ({
    ...p,
    coLocatedGroups: [...p.coLocatedGroups],
  }));

  // 4. Derive EffectiveDcFloorplanSpec and partition 1D sequence(s) via narrow-window WQS DP.
  const sidecars = resolveInfraSidecars(lib, rackDesigns);
  const rawSpec = extractRawDcSpec(topo, options.dcSpec);
  const effectiveDcSpec = deriveEffectiveDcSpec(rawSpec, clusterSequence, hubSequence, sidecars);

  const rowPowerW = effectiveDcSpec.rowPowerKw * 1000;
  const configuredRowBlocks = effectiveDcSpec.rowBlocks;
  let rowBlocks = configuredRowBlocks;
  const rowsPerBlock = effectiveDcSpec.rowsPerBlock;
  const tilesPerRow = effectiveDcSpec.tilesPerRow;
  const configuredTotalRows = configuredRowBlocks * rowsPerBlock;

  // Check single-rack budget violations against explicit constraints.
  const widerRackBundles: (typeof bundles)[number][] = [];
  for (const b of bundles) {
    if (b.rackCount === 0) continue;
    if (b.tileWidth > tilesPerRow + EPS) {
      widerRackBundles.push(b);
    }
    if (b.metrics.typicalW > rowPowerW + EPS) {
      warnings.push(
        `Hall capacity overflow: rack design "${b.design.name}" draws ${(b.metrics.typicalW / 1000).toFixed(1)} kW typical, exceeding row_power_kw (${effectiveDcSpec.rowPowerKw} kW).`,
      );
    }
  }

  const rowTileDepthMm = Math.max(
    1200,
    ...bundles.map((b) => {
      const tpl = lib.racks.get(b.design.templateId);
      return tpl ? footprintTiles(tpl).deep * FLOOR_TILE_MM : 1200;
    }),
  );

  let plannedTotalRows = configuredTotalRows;
  let minOverflowRows = 0;
  let hubChunks: LogicalRack[][] = [];
  let clusterChunks: LogicalRack[][] = [];

  if (logicalRacks.length > 0) {
    const kMinSeparate =
      (hubSequence.length > 0 ? countRowsRequired([hubSequence], tilesPerRow, effectiveDcSpec.rowPowerKw, sidecars) : 0) +
      (clusterSequence.length > 0 ? countRowsRequired([clusterSequence], tilesPerRow, effectiveDcSpec.rowPowerKw, sidecars) : 0);

    if (kMinSeparate <= plannedTotalRows && !(plannedTotalRows <= 2 && clusterSequence.length > 0 && hubSequence.length > 0)) {
      const kMinHub = hubSequence.length > 0
        ? countRowsRequired([hubSequence], tilesPerRow, effectiveDcSpec.rowPowerKw, sidecars)
        : 0;
      hubChunks = hubSequence.length > 0
        ? segmentSequenceIntoRows(hubSequence, kMinHub, tilesPerRow, rowPowerW, sidecars, graph, hubSpanEdges)
        : [];
      const remRowBudget = Math.max(0, plannedTotalRows - hubChunks.length);
      clusterChunks = clusterSequence.length > 0
        ? segmentSequenceIntoRows(clusterSequence, remRowBudget, tilesPerRow, rowPowerW, sidecars, graph, clusterSpanEdges)
        : [];
    } else {
      const combinedSeq = [...clusterSequence, ...hubSequence];
      const kMinCombined = countRowsRequired([combinedSeq], tilesPerRow, effectiveDcSpec.rowPowerKw, sidecars);
      if (kMinCombined > plannedTotalRows) {
        minOverflowRows = kMinCombined;
        rowBlocks = Math.ceil(kMinCombined / rowsPerBlock);
        plannedTotalRows = rowBlocks * rowsPerBlock;
      }

      if (plannedTotalRows <= 2 && clusterSequence.length > 0 && hubSequence.length > 0) {
        // Interleave hub racks symmetrically across the 1–2 rows, then let intra-row optimizer refine exact positions.
        const targetRows = Math.min(plannedTotalRows, Math.max(1, kMinCombined));
        const podQueue = [...clusterSequence];
        const hubQueue = [...hubSequence];
        for (let rIdx = 0; rIdx < targetRows; rIdx++) {
          const remRows = Math.max(1, targetRows - rIdx);
          const hubsHere = hubQueue.splice(0, Math.ceil(hubQueue.length / remRows));
          const acc = emptyRowAcc();
          for (const h of hubsHere) pushRackToRow(acc, h);
          const podsHere: LogicalRack[] = [];
          while (podQueue.length > 0 && canFitRackInRow(acc, podQueue[0], tilesPerRow, rowPowerW, sidecars)) {
            const nextPod = podQueue.shift()!;
            pushRackToRow(acc, nextPod);
            podsHere.push(nextPod);
          }
          const half = Math.floor(podsHere.length / 2);
          clusterChunks.push([...podsHere.slice(0, half), ...hubsHere, ...podsHere.slice(half)]);
        }
        while (podQueue.length > 0 || hubQueue.length > 0) {
          const acc = emptyRowAcc();
          while (hubQueue.length > 0 && canFitRackInRow(acc, hubQueue[0], tilesPerRow, rowPowerW, sidecars)) {
            pushRackToRow(acc, hubQueue.shift()!);
          }
          while (podQueue.length > 0 && canFitRackInRow(acc, podQueue[0], tilesPerRow, rowPowerW, sidecars)) {
            pushRackToRow(acc, podQueue.shift()!);
          }
          clusterChunks.push(acc.itRacks);
        }
        if (clusterChunks.length > plannedTotalRows) {
          minOverflowRows = Math.max(minOverflowRows, clusterChunks.length);
          rowBlocks = Math.ceil(clusterChunks.length / rowsPerBlock);
          plannedTotalRows = rowBlocks * rowsPerBlock;
        }
      } else {
        // Re-check whether expanded `plannedTotalRows` can now keep hub chunks pure, else WQS-merge `combinedSeq`.
        const kMinSepAfter =
          (hubSequence.length > 0 ? countRowsRequired([hubSequence], tilesPerRow, effectiveDcSpec.rowPowerKw, sidecars) : 0) +
          (clusterSequence.length > 0 ? countRowsRequired([clusterSequence], tilesPerRow, effectiveDcSpec.rowPowerKw, sidecars) : 0);
        if (kMinSepAfter <= plannedTotalRows) {
          const kMinHub = hubSequence.length > 0
            ? countRowsRequired([hubSequence], tilesPerRow, effectiveDcSpec.rowPowerKw, sidecars)
            : 0;
          hubChunks = hubSequence.length > 0
            ? segmentSequenceIntoRows(hubSequence, kMinHub, tilesPerRow, rowPowerW, sidecars, graph, hubSpanEdges)
            : [];
          clusterChunks = clusterSequence.length > 0
            ? segmentSequenceIntoRows(clusterSequence, plannedTotalRows - hubChunks.length, tilesPerRow, rowPowerW, sidecars, graph, clusterSpanEdges)
            : [];
        } else {
          const merged = segmentSequenceIntoRows(combinedSeq, plannedTotalRows, tilesPerRow, rowPowerW, sidecars, graph);
          for (const ch of merged) {
            if (ch.every((r) => r.isGlobalHub)) hubChunks.push(ch);
            else clusterChunks.push(ch);
          }
        }
      }
    }
  }

  if (rowBlocks > configuredRowBlocks) {
    warnings.push(
      `Hall capacity overflow: topology requires ${minOverflowRows} rows at ${tilesPerRow} tiles/row and ${effectiveDcSpec.rowPowerKw} kW/row, exceeding ${configuredRowBlocks} × ${rowsPerBlock} = ${configuredTotalRows} configured row(s); expanded row blocks to place all racks.`,
    );
  }

  const finalRowOrderedRacks = assignChunksTo2DFloorplan(
    hubChunks,
    clusterChunks,
    rowBlocks,
    rowsPerBlock,
    tilesPerRow,
    rowTileDepthMm,
    graph,
  );

  // 5. Materialize `DcLayout` rows, hot/cold aisles, cross-aisles, overhead data trays, and room geometry.
  let maxNeededRowTiles = 0;
  for (let globalRowIdx = 0; globalRowIdx < rowBlocks * rowsPerBlock; globalRowIdx++) {
    const rowRacks = finalRowOrderedRacks[globalRowIdx].racks;
    if (rowRacks.length > 0) {
      const { neededTiles } = buildInterleavedRowItems(rowRacks, sidecars);
      maxNeededRowTiles = Math.max(maxNeededRowTiles, Math.ceil(neededTiles));
    }
  }
  const actualTilesPerRow = Math.max(1, tilesPerRow, maxNeededRowTiles);
  if (widerRackBundles.length > 0) {
    for (const b of widerRackBundles) {
      warnings.push(
        `Hall capacity overflow: rack design "${b.design.name}" requires ${b.tileWidth} tiles wide, exceeding tiles_per_row (${tilesPerRow}); expanded tiles per row to ${actualTilesPerRow}.`,
      );
    }
  } else if (actualTilesPerRow > tilesPerRow) {
    warnings.push(
      `Hall capacity overflow: row requires ${actualTilesPerRow} tiles (including support sidecars), exceeding tiles_per_row (${tilesPerRow}); expanded tiles per row to ${actualTilesPerRow}.`,
    );
  }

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

    openAisle('cold');
    for (let c = 0; c < rowsPerBlock; c++) {
      const globalRowIdx = b * rowsPerBlock + c;
      const rowName = `R${String(globalRowIdx + 1).padStart(rowPad, '0')}`;
      const row: Row = {
        id: `row-${globalRowIdx + 1}`,
        name: rowName,
        tileCount: actualTilesPerRow,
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

  for (const id of lengthwiseAisleIds) {
    trays.push({ id: `tray-${traySeq++}`, kind: 'data', overId: id, widthMm: AISLE_TRAY_WIDTH_MM });
  }
  for (const id of crossAisleIds) {
    trays.push({ id: `tray-${traySeq++}`, kind: 'data', overId: id, widthMm: AISLE_TRAY_WIDTH_MM });
  }

  const blockWidthMm = rowsPerBlock * rowTileDepthMm + (rowsPerBlock + 1) * AISLE_WIDTH_MM;
  const blockDepthMm = Math.max(FLOOR_TILE_MM, actualTilesPerRow * FLOOR_TILE_MM);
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
  const crossBandYById = new Map<string, number>();
  for (const b of plan.bands) {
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

  // 6. Optimize intra-row heterogeneous order, sidecar interleaving, `startTile` offsets, & cross-row swaps.
  const { optimizedRows } = optimizeGlobalRackPlacement(
    logicalRacks,
    finalRowOrderedRacks,
    rows,
    plan,
    horizTrayYs,
    rowsPerBlock,
    rowPowerW,
    sidecars,
    graph,
  );

  // Materialize final `RackAssignment[]`, sidecar `serves` pooling, and `slotOfRack`.
  // Within each row `row.name`, `startTile` is monotonically non-decreasing, so label collisions only occur on equal consecutive `base` labels!
  const assignments: RackAssignment[] = [];
  const slotOfRack: PhysicalSlotCoord[] = new Array(logicalRacks.length);
  const rowDirByRowName = new Map<string, 'asc' | 'desc'>();
  let rackSeq = 1;

  for (let rIdx = 0; rIdx < rows.length; rIdx++) {
    const row = rows[rIdx];
    const optRow = optimizedRows[rIdx];
    rowDirByRowName.set(row.name, optRow.dir);
    if (!optRow.ord.length) continue;

    let prevBaseLabel = '';
    let prevSuffix = 96;
    const allocUniqueRackLabel = (rowName: string, startTile: number): string => {
      const base = rackLabel(rowName, startTile);
      if (base !== prevBaseLabel) {
        prevBaseLabel = base;
        prevSuffix = 96;
        return base;
      }
      prevSuffix += 1;
      return `${base}${String.fromCharCode(prevSuffix)}`;
    };

    const { items } = buildInterleavedRowItems(optRow.ord, sidecars);
    const rowRect = plan.rects.get(row.id)!;
    const trayX = rowRect.x - AISLE_WIDTH_MM / 2;
    const legFromRackEdgeMm = AISLE_WIDTH_MM / 2;

    const rowLiquidItAssignmentIds: string[] = [];
    const rowPowerItAssignmentIds: string[] = [];
    const rowCduAssignments: RackAssignment[] = [];
    const rowPowerAssignments: RackAssignment[] = [];

    let tileCursor = optRow.baseHalfOffset * 0.5;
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
        tileCursor += sidecars.powerTiles;
      }
    }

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

  const layout: DcLayout = {
    ...baseLayout,
    assignments,
  };

  // 7. Compute cable length stats and synthesize `device_labels` + `mapping` from final rack locations.
  const cableStats = computeCableLengthStatsFromGraph(logicalRacks, slotOfRack, graph, horizTrayYs, rowsPerBlock);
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

  const finalEffectiveDcSpec: EffectiveDcFloorplanSpec =
    rowBlocks === effectiveDcSpec.rowBlocks && actualTilesPerRow === effectiveDcSpec.tilesPerRow
      ? effectiveDcSpec
      : {
          ...effectiveDcSpec,
          rowBlocks,
          tilesPerRow: actualTilesPerRow,
        };

  return {
    layout,
    effectiveDcSpec: finalEffectiveDcSpec,
    groupPlans,
    deviceLabels,
    mapping,
    cableStats,
    averageCableLengthM: cableStats.averageCrossRackLengthM,
    warnings,
  };
}
