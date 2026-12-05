import {
  computeRackMetrics,
  isBusbarFedDevice,
  suppliesBusbarPower,
  type RackMetrics,
} from '../design/metrics';
import {
  expandPlacements,
  isUnmountedPlacement,
  isUnmountedPlacementInstance,
  mountedUnitPosition,
  unitSystemProblem,
} from '../design/placement';
import type { Placement, RackDesign } from '../design/types';
import { traitsOf } from '../device/categories';
import type { Library } from '../library/library';

export { isBusbarFedDevice, suppliesBusbarPower };
import { FLOOR_TILE_MM as IMPORTED_FLOOR_TILE_MM, footprintTiles } from '../rack/side-elements';
const FLOOR_TILE_MM = +IMPORTED_FLOOR_TILE_MM;
import { rackRole } from '../rack/types';
import { estimateTopoBom } from '../topo/bom';
import { isItRackDesign, topoHardware } from '../topo/hardware';
import {
  analyzeGroupPartitions,
  ancestorKeysOfPartition,
  type AnalyzedPartition,
  type GroupPartitionModel,
} from '../topo/partitions';
import { hasMappedEndKeys, isSelfInstanceLink, keyVars, type VEnd, type VGroup, type VirtualTopo, type VLink } from '../topo/virtual';
import { rackLabel } from './assign';
import { computeFloorPlan, type FloorPlan } from './floor-plan';
import { tileWidthOf, type DesignLookup } from './tiles';
import {
  LAYOUT_SCHEMA,
  type Aisle,
  type CableTray,
  type Colo,
  type DcLayout,
  type Door,
  type RackAssignment,
  type Row,
} from './types';

export interface DcFloorplanSpec {
  id?: string;
  coloRows?: number;
  coloColumns?: number;
  coloPowerKw?: number;
  rowBlocks?: number;
  rowsPerBlock?: number;
  tilesPerRow?: number;
  rowPowerKw?: number;
}

export interface EffectiveDcFloorplanSpec {
  id?: string;
  coloRows?: number;
  coloColumns?: number;
  coloPowerKw?: number;
  rowBlocks: number;
  rowsPerBlock: number;
  tilesPerRow: number;
  rowPowerKw: number;
}

export interface SynthesizedColoSummary {
  coloId: string;
  name: string;
  stampCount: number;
  rackCount: number;
  typicalW: number;
  rackPowerKw: number;
  powerBudgetKw?: number;
  sparePowerKw?: number;
  tilesUsed: number;
  totalTiles: number;
  populatedRows: number;
  totalRows: number;
  emptyRows: number;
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
  coloSummaries: SynthesizedColoSummary[];
  groupPlans: GroupRackPlan[];
  deviceLabels: SynthesizedDeviceLabel[];
  mapping: SynthesizedGroupMapping[];
  cableStats: CableLengthStats;
  averageCableLengthM: number;
  problems: string[];
  warnings: string[];
}

const AISLE_WIDTH_MM = 1200;
const CROSS_AISLE_WIDTH_MM = 1800;
const AISLE_TRAY_WIDTH_MM = 600;
const FLOATING_TRAY_WIDTH_MM = 300;
const ROOM_PAD_X_MM = 3000;
const ROOM_PAD_Y_MM = 2000;
const COLO_CORRIDOR_MM = 3000;
const DOOR_WIDTH_MM = 1200;
const CROSS_SLACK_M = 1;
const CROSS_ROUND_M = 0.5;
const INV_500 = 1 / 500 + 1e-17;
const EPS = 1e-9;

// ---------------------------------------------------------------------------
// 1. Tiering & Group -> RackDesign resolution
// ---------------------------------------------------------------------------

function computeGroupTiers(topo: VirtualTopo, activeGroups?: ReadonlySet<string>): Map<string, number> {
  const names = activeGroups ?? new Set(topo.groups.map((g) => g.name));
  const tier = new Map<string, number>();
  for (const g of topo.groups) {
    if (names.has(g.name)) tier.set(g.name, 0);
  }
  for (let pass = 0; pass < tier.size; pass++) {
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
  if (r === 'spine') return ['spine', 'spn'];
  if (r === 'core') return ['core', 'spine', 'spn'];
  if (r === 'mgmt' || r === 'oob') return ['mgmt', 'oob', 'management'];
  if (r === 'server') return ['server', 'compute', 'gpu', 'srv', 'node'];
  if (r === 'patch' || r === 'patch-panel' || r === 'sidepod-patch-panel') {
    return ['patch', 'spp', 'pp', 'panel', 'sidepod'];
  }
  return [r];
}

interface MountedPhysicalSlot {
  placement: Placement;
  u: number;
  mountKey: string;
}

function placementMountKey(p: Pick<Placement, 'mount'>): string {
  return p.mount.kind === 'rack' ? p.mount.face : `${p.mount.elementId}/${p.mount.slot}`;
}

function mountedSlotsInDesign(lib: Library, design: RackDesign): MountedPhysicalSlot[] {
  const rack = lib.racks.get(design.templateId);
  const sideIdx = new Map<string, number>();
  rack?.sideElements.forEach((el, idx) => sideIdx.set(el.id, idx));

  const raw: {
    placement: Placement;
    u: number;
    mountKey: string;
    rankKind: number;
    rankSub: number;
    rankSlot: number;
    order: number;
  }[] = [];
  const expanded = expandPlacements(lib, design);
  for (let i = 0; i < expanded.length; i++) {
    const p = expanded[i];
    if (isUnmountedPlacementInstance(lib, design, p.id)) continue;
    const u = mountedUnitPosition(lib, design, p);
    if (u === undefined) continue;
    const m = p.mount;
    raw.push({
      placement: p,
      u,
      mountKey: placementMountKey(p),
      rankKind: m.kind === 'rack' ? 0 : 1,
      rankSub: m.kind === 'rack' ? (m.face === 'front' ? 0 : 1) : (sideIdx.get(m.elementId) ?? 999),
      rankSlot: m.kind === 'rack' ? 0 : m.slot,
      order: i,
    });
  }

  raw.sort(
    (a, b) =>
      b.u - a.u ||
      a.rankKind - b.rankKind ||
      a.rankSub - b.rankSub ||
      a.rankSlot - b.rankSlot ||
      a.order - b.order,
  );

  return raw.map(({ placement, u, mountKey }) => ({ placement, u, mountKey }));
}

function scoreCandidateDesign(
  lib: Library,
  group: VGroup,
  design: RackDesign,
  allGroupNames: ReadonlySet<string>,
  otherSameDeviceRoles: ReadonlySet<string>,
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

  const ownNameMatch = Boolean(gName) && (abbr === gName || tokens.has(gName));
  if (gName && abbr === gName) score += 1000;
  if (gName && tokens.has(gName)) score += 500;

  for (const otherName of allGroupNames) {
    if (!otherName || otherName === gName) continue;
    if (abbr === otherName || tokens.has(otherName)) {
      score -= 400;
    }
  }

  let ownRoleMatch = false;
  if (gRole && abbr === gRole) {
    score += 120;
    ownRoleMatch = true;
  }
  const ownSyns = gRole ? roleSynonyms(gRole) : [];
  for (const syn of ownSyns) {
    if (syn && tokens.has(syn)) {
      score += 50;
      ownRoleMatch = true;
      break;
    }
  }

  if (!ownNameMatch && !ownRoleMatch && otherSameDeviceRoles.size > 0) {
    const ownSynSet = new Set(ownSyns);
    let matchesOtherRole = false;
    for (const otherRole of otherSameDeviceRoles) {
      if (!otherRole || otherRole === gRole) continue;
      if (abbr === otherRole && !ownSynSet.has(otherRole)) {
        matchesOtherRole = true;
        break;
      }
      for (const syn of roleSynonyms(otherRole)) {
        if (syn && !ownSynSet.has(syn) && tokens.has(syn)) {
          matchesOtherRole = true;
          break;
        }
      }
      if (matchesOtherRole) break;
    }
    if (matchesOtherRole) score -= 100;
  }

  if (matchedProfileId && group.deviceType) {
    const matchingBreakout = design.placements.some(
      (p) =>
        !isUnmountedPlacement(lib, design, p) &&
        p.deviceId === group.deviceType &&
        p.breakoutProfileId === matchedProfileId,
    );
    if (matchingBreakout) score += 25;
  }

  return score;
}

/**
 * Solves maximum-weight 1-to-1 assignment of `K` rows to `U` columns (`K >= 1`, `U >= 1`).
 * Matches `min(K, U)` rows to distinct columns maximizing total weight; returns column index `0..U-1` per row
 * (or `-1` for the `K - U` unassigned rows when `K > U`).
 */
export function solveMaxWeightAssignment(weights: readonly (readonly number[])[]): number[] {
  const k = weights.length;
  const u = weights[0]?.length ?? 0;
  if (k === 0 || u === 0) return new Array<number>(k).fill(-1);
  if (k === 1) {
    let bestCol = 0;
    let bestW = weights[0][0];
    for (let j = 1; j < u; j++) {
      if (weights[0][j] > bestW) {
        bestW = weights[0][j];
        bestCol = j;
      }
    }
    return [bestCol];
  }

  const n = Math.max(k, u);
  const potU = new Float64Array(n + 1);
  const potV = new Float64Array(n + 1);
  const matchCol = new Int32Array(n + 1);
  const way = new Int32Array(n + 1);
  const minv = new Float64Array(n + 1);
  const used = new Uint8Array(n + 1);

  for (let i = 1; i <= n; i++) {
    matchCol[0] = i;
    let j0 = 0;
    minv.fill(Infinity);
    used.fill(0);
    do {
      used[j0] = 1;
      const i0 = matchCol[j0];
      let delta = Infinity;
      let j1 = 0;
      const rowWeights = i0 <= k ? weights[i0 - 1] : undefined;
      for (let j = 1; j <= n; j++) {
        if (used[j]) continue;
        const cost = rowWeights !== undefined && j <= u ? -rowWeights[j - 1] : 0;
        const cur = cost - potU[i0] - potV[j];
        if (cur < minv[j]) {
          minv[j] = cur;
          way[j] = j0;
        }
        if (minv[j] < delta) {
          delta = minv[j];
          j1 = j;
        }
      }
      for (let j = 0; j <= n; j++) {
        if (used[j]) {
          potU[matchCol[j]] += delta;
          potV[j] -= delta;
        } else {
          minv[j] -= delta;
        }
      }
      j0 = j1;
    } while (matchCol[j0] !== 0);

    do {
      const j1 = way[j0];
      matchCol[j0] = matchCol[j1];
      j0 = j1;
    } while (j0 !== 0);
  }

  const out = new Array<number>(k).fill(-1);
  for (let j = 1; j <= u; j++) {
    const r = matchCol[j];
    if (r >= 1 && r <= k) {
      out[r - 1] = j - 1;
    }
  }
  return out;
}

interface ResolvedGroupSlotSlice {
  group: VGroup;
  tier: number;
  topoOrder: number;
  uPositions: number[];
  mountKeys: string[];
}

interface DesignBundle {
  design: RackDesign;
  metrics: RackMetrics;
  tileWidth: number;
  heightMm: number;
  needsCdu: boolean;
  needsPower: boolean;
  powerMaxW: number;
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

export function externalBusbarDemandW(metrics: RackMetrics): number {
  return Math.max(0, metrics.busbarMaxW - metrics.busbarSupplyCapacityW);
}

export function designNeedsPowerSidecar(
  lib: Library,
  design: RackDesign,
  metrics: RackMetrics = computeRackMetrics(lib, design),
): boolean {
  return externalBusbarDemandW(metrics) > EPS;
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
// 2. Partition blocks, Bottom-Up Pod Membership, LogicalRacks, & RackGraph
// ---------------------------------------------------------------------------

interface LogicalRackGroupSlice {
  group: VGroup;
  uAllAssigned: number[];
  mountKeysAllAssigned: string[];
}

interface LogicalRack {
  idx: number;
  bundleIdx: number;
  design: RackDesign;
  tileWidth: number;
  heightMm: number;
  typicalW: number;
  maxW: number;
  powerMaxW: number;
  needsCdu: boolean;
  needsPower: boolean;
  maxTier: number;
  minTier: number;
  slices: LogicalRackGroupSlice[];
  /** Pod id (`>= 0` when packed in a local pod stamp; `-1` when upper-tier or unpodded). */
  podId: number;
}

interface PartBlock {
  blockIdx: number;
  memberStart: number;
  count: number;
  values: Readonly<Record<string, string>>;
  startIndices: Readonly<Record<string, number>>;
}

interface MemberRun {
  rackIdx: number;
  localSlotOffset: number;
  memberStart: number;
  count: number;
  values: Readonly<Record<string, string>>;
  /** `indices[k]` of `memberStart`; subsequent members in the same run increment `indices[k]` by `+1`. */
  startIndices: Readonly<Record<string, number>>;
}

function buildPartitionBlocks(group: VGroup): PartBlock[] {
  if (!Number.isInteger(group.count) || group.count <= 0) return [];
  const model = analyzeGroupPartitions(group);
  if (!model || group.partitions.length === 0) {
    return [{ blockIdx: 0, memberStart: 0, count: group.count, values: {}, startIndices: {} }];
  }

  const { leafLayout } = model;
  if (leafLayout.kind === 'uniform') {
    const step = leafLayout.leafSize;
    const nBlocks = model.total / step;
    const out: PartBlock[] = new Array(nBlocks);
    for (let bIdx = 0; bIdx < nBlocks; bIdx++) {
      const memberStart = bIdx * step;
      const coord = model.coordAt(memberStart);
      out[bIdx] = {
        blockIdx: bIdx,
        memberStart,
        count: step,
        values: coord.partitionValues,
        startIndices: coord.partitionIndices,
      };
    }
    return out;
  }

  if (leafLayout.kind === 'explicit') {
    const nBlocks = leafLayout.starts.length;
    const out: PartBlock[] = new Array(nBlocks);
    for (let bIdx = 0; bIdx < nBlocks; bIdx++) {
      const memberStart = leafLayout.starts[bIdx];
      const count = leafLayout.ends[bIdx] - memberStart;
      const coord = model.coordAt(memberStart);
      out[bIdx] = {
        blockIdx: bIdx,
        memberStart,
        count,
        values: coord.partitionValues,
        startIndices: coord.partitionIndices,
      };
    }
    return out;
  }

  const { period, cutsInPeriod } = leafLayout;
  const reps = model.total / period;
  const nBlocks = reps * cutsInPeriod.length;
  const out: PartBlock[] = new Array(nBlocks);
  let bIdx = 0;
  for (let q = 0; q < reps; q++) {
    const base = q * period;
    for (let c = 0; c < cutsInPeriod.length; c++) {
      const cStart = cutsInPeriod[c];
      const cEnd = c + 1 < cutsInPeriod.length ? cutsInPeriod[c + 1] : period;
      const memberStart = base + cStart;
      const coord = model.coordAt(memberStart);
      out[bIdx] = {
        blockIdx: bIdx,
        memberStart,
        count: cEnd - cStart,
        values: coord.partitionValues,
        startIndices: coord.partitionIndices,
      };
      bIdx++;
    }
  }
  return out;
}

function packBlocksIntoRuns(
  blocks: readonly PartBlock[],
  firstRackIdx: number,
  slotsPerRack: number,
): { runs: MemberRun[]; racksUsed: number } {
  if (!blocks.length || slotsPerRack <= 0) return { runs: [], racksUsed: 0 };
  const runs: MemberRun[] = [];
  let slotCursor = 0;
  for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
    const blk = blocks[bIdx];
    let rem = blk.count;
    let inBlockOff = 0;
    const nParts = Object.keys(blk.startIndices);
    while (rem > 0) {
      const rackOffset = Math.floor(slotCursor / slotsPerRack);
      const localSlotOffset = slotCursor - rackOffset * slotsPerRack;
      const take = rem < slotsPerRack - localSlotOffset ? rem : slotsPerRack - localSlotOffset;

      let startIndices = blk.startIndices;
      if (inBlockOff > 0 && nParts.length > 0) {
        const shifted: Record<string, number> = {};
        for (let d = 0; d < nParts.length; d++) {
          const k = nParts[d];
          shifted[k] = blk.startIndices[k] + inBlockOff;
        }
        startIndices = shifted;
      }

      runs.push({
        rackIdx: firstRackIdx + rackOffset,
        localSlotOffset,
        memberStart: blk.memberStart + inBlockOff,
        count: take,
        values: blk.values,
        startIndices,
      });

      slotCursor += take;
      inBlockOff += take;
      rem -= take;
    }
  }
  const racksUsed = slotCursor > 0 ? Math.ceil(slotCursor / slotsPerRack) : 0;
  return { runs, racksUsed };
}

function parseFilterSpec(expr: string): (val: string) => boolean {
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
  /** Target bucket/rack -> device count in this instance. */
  rackCounts: Map<number, number>;
  /** Exact ordered target bucket/rack per member in this instance (only built when needed for `round-robin`). */
  memberRacks?: number[];
  /** Exact ordered 0-based group member index per member in this instance (only built for intra-group `round-robin`). */
  memberIds?: number[];
}

function groupRunsIntoInstances(
  runs: readonly MemberRun[],
  end: VEnd,
  needOrderedMembers: boolean,
  needMemberIds = false,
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
  const addCount = (instKey: string, rackIdx: number, count: number, memberStart: number) => {
    if (count <= 0 || rackIdx < 0) return;
    let slice = out.get(instKey);
    if (!slice) {
      slice = {
        rackCounts: new Map(),
        ...(needOrderedMembers ? { memberRacks: [] } : {}),
        ...(needMemberIds ? { memberIds: [] } : {}),
      };
      out.set(instKey, slice);
    }
    slice.rackCounts.set(rackIdx, (slice.rackCounts.get(rackIdx) ?? 0) + count);
    if (slice.memberRacks) {
      for (let i = 0; i < count; i++) slice.memberRacks.push(rackIdx);
    }
    if (slice.memberIds) {
      for (let i = 0; i < count; i++) slice.memberIds.push(memberStart + i);
    }
  };

  const singleSimpleVar =
    end.key && vars.length === 1 && !hasIndexInKey && end.key === `\${${vars[0]}}`
      ? vars[0]
      : undefined;
  const keyLiterals = end.key && singleSimpleVar === undefined ? end.key.split(/\$\{[\w.-]+\}/) : undefined;
  const keyVarSpecs =
    end.key && singleSimpleVar === undefined
      ? vars.map((v) => ({
          isIndex: v.endsWith('.index'),
          base: v.endsWith('.index') ? v.slice(0, -6) : v,
        }))
      : undefined;

  const evalKey = (
    values: Readonly<Record<string, string>>,
    indices: Readonly<Record<string, number>>,
    offset: number,
  ): string | undefined => {
    if (!end.key) return '';
    if (singleSimpleVar !== undefined) return values[singleSimpleVar];
    if (!keyVarSpecs || !keyLiterals || keyVarSpecs.length === 0) return undefined;
    if (keyVarSpecs.length === 2 && !hasIndexInKey) {
      const v0 = values[keyVarSpecs[0].base];
      const v1 = values[keyVarSpecs[1].base];
      if (v0 === undefined || v1 === undefined) return undefined;
      return `${keyLiterals[0]}${v0}${keyLiterals[1]}${v1}${keyLiterals[2]}`;
    }
    let outStr = keyLiterals[0];
    for (let i = 0; i < keyVarSpecs.length; i++) {
      const spec = keyVarSpecs[i];
      if (spec.isIndex) {
        const startIdx = indices[spec.base];
        if (startIdx === undefined) return undefined;
        outStr += String(startIdx + offset);
      } else {
        const val = values[spec.base];
        if (val === undefined) return undefined;
        outStr += val;
      }
      outStr += keyLiterals[i + 1];
    }
    return outStr;
  };

  for (const run of runs) {
    if (run.rackIdx < 0) continue;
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
      if (k !== undefined) addCount(k, run.rackIdx, run.count, run.memberStart);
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
      if (k !== undefined) addCount(k, run.rackIdx, 1, run.memberStart + offset);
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
    if (!hasMappedEndKeys(link)) return pairs;
    for (const entry of link.map) {
      const toSlice = toInstances.get(entry.to);
      if (!toSlice) continue;
      for (const fk of entry.from) {
        const fromSlice = fromInstances.get(fk);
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

/**
 * Emits `(fromTarget, toTarget)` bucket/rack pairs across `paired` instance slices with the exact `round-robin`
 * semantics of `expandVirtualLinks` (`src/domain/topo/expand.ts`):
 * - Intra-group self-instance rings (`sameInstance`) pair member `i` with `(i + 1) % n` when `n > 1` (and emit `0`
 *   pairs when `n <= 1`);
 * - Non-self-instance slices advance a shared `rrCursor` per destination slice `tSlice` across all `from` slices
 *   targeting `tSlice`, skipping self-pairing (`peer === from` -> `(rrAt + 1) % n`) on intra-group slices with `n > 1`.
 */
function forEachRoundRobinTargetPair(
  paired: readonly [InstanceSlice, InstanceSlice][],
  sameGroup: boolean,
  onPair: (fromTarget: number, toTarget: number) => void,
): void {
  const rrCursor = new Map<InstanceSlice, number>();
  for (const [fSlice, tSlice] of paired) {
    const fMembers = fSlice.memberRacks ?? [];
    const tMembers = tSlice.memberRacks ?? [];
    if (!tMembers.length) continue;

    let sameInstance = false;
    if (sameGroup) {
      const fIds = fSlice.memberIds;
      const tIds = tSlice.memberIds;
      if (fIds && tIds && fIds.length === tIds.length) {
        sameInstance = true;
        for (let i = 0; i < fIds.length; i++) {
          if (fIds[i] !== tIds[i]) {
            sameInstance = false;
            break;
          }
        }
      }
    }

    if (sameInstance) {
      if (tMembers.length > 1) {
        for (let i = 0; i < fMembers.length; i++) {
          onPair(fMembers[i], tMembers[(i + 1) % tMembers.length]);
        }
      }
      continue;
    }

    const fIds = sameGroup ? fSlice.memberIds : undefined;
    const tIds = sameGroup ? tSlice.memberIds : undefined;
    let rrAt = rrCursor.get(tSlice) ?? 0;
    for (let i = 0; i < fMembers.length; i++, rrAt++) {
      let peerIdx = rrAt % tMembers.length;
      if (fIds && tIds && tIds[peerIdx] === fIds[i] && tMembers.length > 1) {
        peerIdx = (rrAt + 1) % tMembers.length;
      }
      onPair(fMembers[i], tMembers[peerIdx]);
    }
    rrCursor.set(tSlice, rrAt);
  }
}

const POD_CONCENTRATION_THRESHOLD = 0.8;

function isAuxGroupRoleInLib(lib: Library, g: VGroup): boolean {
  const r = g.role.trim().toLowerCase();
  if (r === 'mgmt' || r === 'oob' || r === 'patch' || r === 'patch-panel' || r === 'sidepod-patch-panel') {
    return true;
  }
  const dev = g.deviceType ? lib.devices.get(g.deviceType) : undefined;
  return Boolean(dev && (traitsOf(dev.category).sideOnly || traitsOf(dev.category).passive));
}

interface PairLinkAffinity {
  readonly inRackWeight: number;
  readonly totalWeight: number;
}

interface PartitionDesignCohortsOptions {
  readonly lib: Library;
  readonly topo: VirtualTopo;
  readonly design: RackDesign;
  readonly coGroups: readonly VGroup[];
  readonly byDevType: ReadonlyMap<string, readonly VGroup[]>;
  readonly slotsByDevType: ReadonlyMap<string, number>;
  readonly tiers: ReadonlyMap<string, number>;
  readonly topoIndexByGroup: ReadonlyMap<string, number>;
  readonly blocksByGroup: ReadonlyMap<string, readonly PartBlock[]>;
  readonly unitWeightOfLink: ReadonlyMap<number, number>;
}

function partitionDesignCohorts(opts: PartitionDesignCohortsOptions): {
  cohorts: VGroup[][];
  overflowWarnings: string[];
} {
  const {
    lib,
    topo,
    design,
    coGroups,
    byDevType,
    slotsByDevType,
    tiers,
    topoIndexByGroup,
    blocksByGroup,
    unitWeightOfLink,
  } = opts;

  if (coGroups.length <= 1) {
    return { cohorts: [coGroups.slice()], overflowWarnings: [] };
  }

  const slotsOf = (dt: string): number => slotsByDevType.get(dt) ?? 1;
  const orderHighToLowTier = (groups: readonly VGroup[]): VGroup[] =>
    [...groups].sort(
      (a, b) =>
        (tiers.get(b.name) ?? 0) - (tiers.get(a.name) ?? 0) ||
        (topoIndexByGroup.get(a.name) ?? 0) - (topoIndexByGroup.get(b.name) ?? 0),
    );
  const orderLowToHighTier = (groups: readonly VGroup[]): VGroup[] =>
    [...groups].sort(
      (a, b) =>
        (tiers.get(a.name) ?? 0) - (tiers.get(b.name) ?? 0) ||
        (topoIndexByGroup.get(a.name) ?? 0) - (topoIndexByGroup.get(b.name) ?? 0),
    );

  // Single `device_type` in `coGroups`: share slots when capacity permits, else place excess groups in dedicated racks.
  if (byDevType.size <= 1) {
    const [dt, dtGroups] = [...byDevType.entries()][0]!;
    const totalSlots = slotsOf(dt);
    const ordered = orderHighToLowTier(dtGroups);
    const activeCount = ordered.filter((g) => g.count > 0).length;
    if (totalSlots >= activeCount) {
      return { cohorts: [coGroups.slice()], overflowWarnings: [] };
    }
    return {
      cohorts: ordered.map((g) => [g]),
      overflowWarnings: [
        `Rack design "${design.name}" has only ${totalSlots} "${dt}" slot(s) for ${activeCount} co-located groups (${ordered.map((g) => g.name).join(', ')}); placing excess groups in dedicated racks of "${design.name}".`,
      ],
    };
  }

  // Multi-device `RackDesign` where every present `device_type` has only 1 group: single co-located cohort.
  let hasMultiGroupDevType = false;
  for (const [, gs] of byDevType) {
    if (gs.length > 1) {
      hasMultiGroupDevType = true;
      break;
    }
  }
  if (!hasMultiGroupDevType) {
    return { cohorts: [coGroups.slice()], overflowWarnings: [] };
  }

  const coGroupIndex = new Map<string, number>();
  for (let i = 0; i < coGroups.length; i++) {
    coGroupIndex.set(coGroups[i]!.name, i);
  }

  const groupsWithAnyLink = new Set<string>();
  const linksByPair = new Map<string, VLink[]>();
  const pairKey = (a: string, b: string): string => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);

  for (const l of topo.links) {
    if (l.from.group === l.to.group) continue;
    groupsWithAnyLink.add(l.from.group);
    groupsWithAnyLink.add(l.to.group);
    if (coGroupIndex.has(l.from.group) && coGroupIndex.has(l.to.group)) {
      const k = pairKey(l.from.group, l.to.group);
      let arr = linksByPair.get(k);
      if (!arr) {
        arr = [];
        linksByPair.set(k, arr);
      }
      arr.push(l);
    }
  }

  const emptyLinks: readonly VLink[] = [];
  const getLinksBetween = (a: string, b: string): readonly VLink[] =>
    linksByPair.get(pairKey(a, b)) ?? emptyLinks;

  const runsCache = new Map<string, readonly MemberRun[]>();
  const getGroupRuns = (groupName: string, slotsPerRack: number): readonly MemberRun[] => {
    const ck = `${groupName}\u0000${slotsPerRack}`;
    let cached = runsCache.get(ck);
    if (!cached) {
      const blocks = blocksByGroup.get(groupName);
      cached = blocks && blocks.length > 0 ? packBlocksIntoRuns(blocks, 0, slotsPerRack).runs : [];
      runsCache.set(ck, cached);
    }
    return cached;
  };

  const measurePairAtSlots = (gA: VGroup, slotsA: number, gB: VGroup, slotsB: number): PairLinkAffinity => {
    const linksBetween = getLinksBetween(gA.name, gB.name);
    if (!linksBetween.length || slotsA <= 0 || slotsB <= 0 || gA.count <= 0 || gB.count <= 0) {
      return { inRackWeight: 0, totalWeight: 0 };
    }
    const runsA = getGroupRuns(gA.name, slotsA);
    const runsB = getGroupRuns(gB.name, slotsB);
    if (!runsA.length || !runsB.length) return { inRackWeight: 0, totalWeight: 0 };

    let inRackWeight = 0;
    let totalWeight = 0;
    for (const link of linksBetween) {
      if (link.perPair <= 0) continue;
      const uw = unitWeightOfLink.get(link.index) ?? link.perPair;
      const aIsFrom = link.from.group === gA.name;
      const fromRuns = aIsFrom ? runsA : runsB;
      const toRuns = aIsFrom ? runsB : runsA;
      const isRR = link.pattern === 'round-robin';
      const fromInst = groupRunsIntoInstances(fromRuns, link.from, isRR, false);
      const toInst = groupRunsIntoInstances(toRuns, link.to, isRR, false);
      const paired = pairInstanceSlices(link, fromInst, toInst);

      if (isRR) {
        forEachRoundRobinTargetPair(paired, false, (ra, rb) => {
          totalWeight += uw;
          if (ra === rb) inRackWeight += uw;
        });
        continue;
      }

      for (const [fSlice, tSlice] of paired) {
        if (fSlice.rackCounts.size === 0 || tSlice.rackCounts.size === 0) continue;
        let sumF = 0;
        for (const c of fSlice.rackCounts.values()) sumF += c;
        let sumT = 0;
        for (const c of tSlice.rackCounts.values()) sumT += c;
        totalWeight += sumF * sumT * uw;

        const smaller = fSlice.rackCounts.size <= tSlice.rackCounts.size ? fSlice.rackCounts : tSlice.rackCounts;
        const larger = fSlice.rackCounts.size <= tSlice.rackCounts.size ? tSlice.rackCounts : fSlice.rackCounts;
        let sameRackPairs = 0;
        for (const [r, cSmall] of smaller) {
          const cLarge = larger.get(r);
          if (cLarge !== undefined) sameRackPairs += cSmall * cLarge;
        }
        inRackWeight += sameRackPairs * uw;
      }
    }
    return { inRackWeight, totalWeight };
  };

  const affinityCache = new Map<string, PairLinkAffinity>();
  const bestCrossTypeAffinity = (gA: VGroup, gB: VGroup): PairLinkAffinity => {
    const k = pairKey(gA.name, gB.name);
    const hit = affinityCache.get(k);
    if (hit) return hit;

    const maxA = slotsOf(gA.deviceType!);
    const maxB = slotsOf(gB.deviceType!);
    let best = measurePairAtSlots(gA, maxA, gB, maxB);
    let bestRatio = best.totalWeight > EPS ? best.inRackWeight / best.totalWeight : 0;

    if (gA.count > 0 && gB.count > 0 && (maxA > 1 || maxB > 1)) {
      const racksA = Math.ceil(gA.count / maxA);
      const sBForA = Math.max(1, Math.min(maxB, Math.ceil(gB.count / racksA)));
      if (sBForA !== maxB) {
        const cand = measurePairAtSlots(gA, maxA, gB, sBForA);
        const r = cand.totalWeight > EPS ? cand.inRackWeight / cand.totalWeight : 0;
        if (r > bestRatio + EPS || (Math.abs(r - bestRatio) <= EPS && cand.inRackWeight > best.inRackWeight)) {
          best = cand;
          bestRatio = r;
        }
      }
      const racksB = Math.ceil(gB.count / maxB);
      const sAForB = Math.max(1, Math.min(maxA, Math.ceil(gA.count / racksB)));
      if (sAForB !== maxA) {
        const cand = measurePairAtSlots(gA, sAForB, gB, maxB);
        const r = cand.totalWeight > EPS ? cand.inRackWeight / cand.totalWeight : 0;
        if (r > bestRatio + EPS || (Math.abs(r - bestRatio) <= EPS && cand.inRackWeight > best.inRackWeight)) {
          best = cand;
        }
      }
    }

    affinityCache.set(k, best);
    return best;
  };

  const cohortRackCount = (cohort: readonly VGroup[]): number => {
    const dtMap = new Map<string, VGroup[]>();
    for (const g of cohort) {
      const dt = g.deviceType!;
      let list = dtMap.get(dt);
      if (!list) {
        list = [];
        dtMap.set(dt, list);
      }
      if (g.count > 0) list.push(g);
    }
    let maxRacks = 0;
    for (const [dt, activeGs] of dtMap) {
      if (!activeGs.length) continue;
      const totalSlots = slotsOf(dt);
      if (activeGs.length === 1) {
        const r = Math.ceil(activeGs[0]!.count / totalSlots);
        if (r > maxRacks) maxRacks = r;
        continue;
      }
      if (activeGs.length > totalSlots) return Infinity;
      const ordered = orderHighToLowTier(activeGs);
      const alloc = allocateSharedSlots(ordered, totalSlots);
      for (let i = 0; i < ordered.length; i++) {
        const s = alloc[i]!;
        if (s > 0) {
          const r = Math.ceil(ordered[i]!.count / s);
          if (r > maxRacks) maxRacks = r;
        }
      }
    }
    return maxRacks;
  };

  const activeCountOfDtInCohort = (cohort: readonly VGroup[], dt: string): number => {
    let c = 0;
    for (const g of cohort) {
      if (g.deviceType === dt && g.count > 0) c += 1;
    }
    return c;
  };

  const hasCrossDtLinkToCohort = (g: VGroup, cohort: readonly VGroup[]): boolean => {
    const dt = g.deviceType!;
    for (const h of cohort) {
      if (h.deviceType !== dt && getLinksBetween(g.name, h.name).length > 0) return true;
    }
    return false;
  };

  const scoreGroupToCohort = (
    g: VGroup,
    cohort: readonly VGroup[],
    rowIdx: number,
    colIdx: number,
    rowCount: number,
    colCount: number,
  ): number => {
    const dt = g.deviceType!;
    const maxSlotsG = slotsOf(dt);
    let hasCrossLink = false;
    let sumInRack = 0;
    let sumTotal = 0;
    for (const h of cohort) {
      if (h.deviceType === dt) continue;
      if (getLinksBetween(g.name, h.name).length === 0) continue;
      hasCrossLink = true;
      const aff = bestCrossTypeAffinity(g, h);
      sumInRack += aff.inRackWeight;
      sumTotal += aff.totalWeight;
    }

    const linkedScore = hasCrossLink ? 1 : 0;
    const ratioPermille = sumTotal > EPS ? Math.round((Math.min(sumInRack, sumTotal) / sumTotal) * 1000) : 0;
    const cablesScore = Math.min(10_000, Math.round(sumInRack * 10));

    const racksG = g.count > 0 ? Math.ceil(g.count / maxSlotsG) : 0;
    const racksC = cohortRackCount(cohort);
    const rackFit = Number.isFinite(racksC) ? Math.max(0, 100 - Math.min(100, Math.abs(racksG - racksC))) : 0;

    const gOuterCount = g.partitions[0]?.count;
    const partMatch =
      gOuterCount !== undefined && cohort.some((h) => h.partitions[0]?.count === gOuterCount) ? 1 : 0;

    const usePositionalTie = rowCount <= 50 && colCount <= 50;
    const tieBonus = usePositionalTie ? (rowCount - rowIdx) * (colCount - colIdx) : 0;
    const maxTie = usePositionalTie ? rowCount * colCount : 0;

    const partUnit = maxTie + 1;
    const rackFitUnit = 2 * partUnit;
    const cablesUnit = 101 * rackFitUnit;
    const ratioUnit = 10_001 * cablesUnit;
    const linkedUnit = 1001 * ratioUnit;

    return (
      linkedScore * linkedUnit +
      ratioPermille * ratioUnit +
      cablesScore * cablesUnit +
      rackFit * rackFitUnit +
      partMatch * partUnit +
      tieBonus
    );
  };

  const matchGroupsIntoCohorts = (
    poolGroups: readonly VGroup[],
    minRequiredCohorts: number,
    requireLinkWhenWired: boolean,
  ): VGroup[][] => {
    const poolByDt = new Map<string, VGroup[]>();
    const firstTopoByDt = new Map<string, number>();
    for (const g of poolGroups) {
      const dt = g.deviceType!;
      let list = poolByDt.get(dt);
      if (!list) {
        list = [];
        poolByDt.set(dt, list);
      }
      list.push(g);
      const tIdx = topoIndexByGroup.get(g.name) ?? 0;
      const prev = firstTopoByDt.get(dt);
      if (prev === undefined || tIdx < prev) firstTopoByDt.set(dt, tIdx);
    }
    for (const [dt, gs] of poolByDt) {
      poolByDt.set(dt, orderLowToHighTier(gs));
    }

    const desiredSeedFloor = Math.max(2, minRequiredCohorts);
    const dtOrder = [...poolByDt.keys()].sort((a, b) => {
      const gsA = poolByDt.get(a)!;
      const gsB = poolByDt.get(b)!;
      const actA = gsA.filter((g) => g.count > 0).length;
      const actB = gsB.filter((g) => g.count > 0).length;
      const tierRankA = actA >= desiredSeedFloor ? 0 : actA >= minRequiredCohorts ? 1 : 2;
      const tierRankB = actB >= desiredSeedFloor ? 0 : actB >= minRequiredCohorts ? 1 : 2;
      if (tierRankA !== tierRankB) return tierRankA - tierRankB;
      if (actA !== actB) return actA - actB;
      const auxA = gsA.every((g) => isAuxGroupRoleInLib(lib, g)) ? 1 : 0;
      const auxB = gsB.every((g) => isAuxGroupRoleInLib(lib, g)) ? 1 : 0;
      if (auxA !== auxB) return auxA - auxB;
      return (firstTopoByDt.get(a) ?? 0) - (firstTopoByDt.get(b) ?? 0);
    });

    const seedDt = dtOrder[0]!;
    const seedGroups = poolByDt.get(seedDt)!;
    const seedActive = seedGroups.filter((g) => g.count > 0);
    const seedZero = seedGroups.filter((g) => g.count <= 0);
    const cohorts: VGroup[][] =
      seedActive.length > 0 ? seedActive.map((g) => [g]) : [seedGroups.slice()];
    if (seedActive.length > 0 && seedZero.length > 0) {
      cohorts[0]!.push(...seedZero);
    }

    const remainingDts = dtOrder.slice(1).sort((a, b) => {
      const gsA = poolByDt.get(a)!;
      const gsB = poolByDt.get(b)!;
      const auxA = gsA.every((g) => isAuxGroupRoleInLib(lib, g)) ? 1 : 0;
      const auxB = gsB.every((g) => isAuxGroupRoleInLib(lib, g)) ? 1 : 0;
      if (auxA !== auxB) return auxA - auxB;
      const actA = gsA.filter((g) => g.count > 0).length;
      const actB = gsB.filter((g) => g.count > 0).length;
      if (actA !== actB) return actA - actB;
      return (firstTopoByDt.get(a) ?? 0) - (firstTopoByDt.get(b) ?? 0);
    });

    for (const dt of remainingDts) {
      const dtSlots = slotsOf(dt);
      const dtGroups = poolByDt.get(dt)!;
      const activeGs = dtGroups.filter((g) => g.count > 0);
      const zeroGs = dtGroups.filter((g) => g.count <= 0);

      // Pass 1: 1-to-1 primary matching onto existing cohorts not yet holding an active group of `dt`.
      let remGs: VGroup[] = [];
      const primaryCols: number[] = [];
      for (let c = 0; c < cohorts.length; c++) {
        if (activeCountOfDtInCohort(cohorts[c]!, dt) === 0) primaryCols.push(c);
      }

      if (activeGs.length > 0 && primaryCols.length > 0) {
        const k = activeGs.length;
        const u = primaryCols.length;
        const weights: number[][] = new Array(k);
        for (let i = 0; i < k; i++) {
          const row = new Array<number>(u);
          const g = activeGs[i]!;
          for (let j = 0; j < u; j++) {
            row[j] = scoreGroupToCohort(g, cohorts[primaryCols[j]!]!, i, j, k, u);
          }
          weights[i] = row;
        }
        const assigned = solveMaxWeightAssignment(weights);
        for (let i = 0; i < k; i++) {
          const g = activeGs[i]!;
          const col = assigned[i]!;
          if (col >= 0) {
            const target = cohorts[primaryCols[col]!]!;
            const allowed =
              !requireLinkWhenWired || !groupsWithAnyLink.has(g.name) || hasCrossDtLinkToCohort(g, target);
            if (allowed) {
              target.push(g);
              continue;
            }
          }
          remGs.push(g);
        }
      } else {
        remGs = activeGs.slice();
      }

      // Pass 2: Secondary slot sharing when `dtSlots > 1`.
      while (remGs.length > 0 && dtSlots > 1) {
        const openCols: number[] = [];
        for (let c = 0; c < cohorts.length; c++) {
          if (activeCountOfDtInCohort(cohorts[c]!, dt) < dtSlots) openCols.push(c);
        }
        if (openCols.length === 0) break;

        const k = remGs.length;
        const u = openCols.length;
        const weights: number[][] = new Array(k);
        for (let i = 0; i < k; i++) {
          const row = new Array<number>(u);
          const g = remGs[i]!;
          for (let j = 0; j < u; j++) {
            row[j] = scoreGroupToCohort(g, cohorts[openCols[j]!]!, i, j, k, u);
          }
          weights[i] = row;
        }
        const assigned = solveMaxWeightAssignment(weights);
        const nextRem: VGroup[] = [];
        let committedAny = false;
        for (let i = 0; i < k; i++) {
          const g = remGs[i]!;
          const col = assigned[i]!;
          if (col >= 0) {
            const target = cohorts[openCols[col]!]!;
            const allowedLink =
              !requireLinkWhenWired || !groupsWithAnyLink.has(g.name) || hasCrossDtLinkToCohort(g, target);
            if (allowedLink) {
              const racksBefore = cohortRackCount(target);
              const racksAlone = cohortRackCount([g]);
              const racksMerged = cohortRackCount([...target, g]);
              if (racksMerged <= racksBefore + racksAlone) {
                target.push(g);
                committedAny = true;
                continue;
              }
            }
          }
          nextRem.push(g);
        }
        remGs = nextRem;
        if (!committedAny) break;
      }

      // Pass 3: Remaining active groups open new cohorts so subsequent `device_type`s can also pair with them.
      for (const g of remGs) {
        cohorts.push([g]);
      }

      for (const zg of zeroGs) {
        let bestIdx = 0;
        let bestScore = -1;
        for (let c = 0; c < cohorts.length; c++) {
          const sc = scoreGroupToCohort(zg, cohorts[c]!, 0, c, 1, cohorts.length);
          if (sc > bestScore) {
            bestScore = sc;
            bestIdx = c;
          }
        }
        cohorts[bestIdx]!.push(zg);
      }
    }

    return cohorts;
  };

  // Connected components of cross-`device_type` links inside `coGroups`.
  const visited = new Uint8Array(coGroups.length);
  const multiComponents: VGroup[][] = [];
  const singletons: VGroup[] = [];

  for (let i = 0; i < coGroups.length; i++) {
    if (visited[i]) continue;
    visited[i] = 1;
    const comp: VGroup[] = [coGroups[i]!];
    for (let head = 0; head < comp.length; head++) {
      const u = comp[head]!;
      for (let j = 0; j < coGroups.length; j++) {
        if (visited[j]) continue;
        const v = coGroups[j]!;
        if (u.deviceType !== v.deviceType && getLinksBetween(u.name, v.name).length > 0) {
          visited[j] = 1;
          comp.push(v);
        }
      }
    }
    if (comp.length > 1) {
      multiComponents.push(comp);
    } else {
      singletons.push(comp[0]!);
    }
  }

  const resolvedCohorts: VGroup[][] = [];
  for (const comp of multiComponents) {
    const cByDt = new Map<string, VGroup[]>();
    for (const g of comp) {
      const dt = g.deviceType!;
      let list = cByDt.get(dt);
      if (!list) {
        list = [];
        cByDt.set(dt, list);
      }
      list.push(g);
    }

    let maxMinCohorts = 1;
    let multiGroupDtCount = 0;
    for (const [dt, gs] of cByDt) {
      const act = gs.filter((g) => g.count > 0).length;
      if (act >= 2) multiGroupDtCount += 1;
      const needed = act > 0 ? Math.ceil(act / slotsOf(dt)) : 1;
      if (needed > maxMinCohorts) maxMinCohorts = needed;
    }

    if (maxMinCohorts <= 1 && multiGroupDtCount < 2) {
      resolvedCohorts.push(comp);
      continue;
    }

    const subCohorts = matchGroupsIntoCohorts(comp, maxMinCohorts, true);
    if (maxMinCohorts > 1) {
      resolvedCohorts.push(...subCohorts);
      continue;
    }

    const mergedRacks = cohortRackCount(comp);
    const splitRacks = subCohorts.reduce((sum, sc) => sum + cohortRackCount(sc), 0);
    if (splitRacks < mergedRacks) {
      resolvedCohorts.push(...subCohorts);
      continue;
    }

    if (splitRacks === mergedRacks && subCohorts.length >= 2) {
      const subIdxOf = new Map<string, number>();
      subCohorts.forEach((sc, idx) => {
        for (const g of sc) subIdxOf.set(g.name, idx);
      });
      let allCutDiffuse = true;
      for (let a = 0; a < comp.length && allCutDiffuse; a++) {
        for (let b = a + 1; b < comp.length; b++) {
          const gA = comp[a]!;
          const gB = comp[b]!;
          if (gA.deviceType === gB.deviceType) continue;
          if (subIdxOf.get(gA.name) === subIdxOf.get(gB.name)) continue;
          if (getLinksBetween(gA.name, gB.name).length === 0) continue;
          const aff = bestCrossTypeAffinity(gA, gB);
          if (aff.totalWeight > EPS && aff.inRackWeight + EPS >= POD_CONCENTRATION_THRESHOLD * aff.totalWeight) {
            allCutDiffuse = false;
            break;
          }
        }
      }
      if (allCutDiffuse) {
        resolvedCohorts.push(...subCohorts);
        continue;
      }
    }

    resolvedCohorts.push(comp);
  }

  // Reconcile singletons (wired same-`device_type` peers vs completely unlinked draft groups).
  const wiredSingletons = singletons.filter((g) => groupsWithAnyLink.has(g.name));
  const unlinkedSingletons = singletons.filter((g) => !groupsWithAnyLink.has(g.name));

  for (const g of wiredSingletons) {
    const dt = g.deviceType!;
    const dtSlots = slotsOf(dt);
    let bestCohort: VGroup[] | undefined;
    let bestSavings = 0;
    let bestLinkCount = -1;
    const racksAlone = cohortRackCount([g]);

    for (const sc of resolvedCohorts) {
      if (activeCountOfDtInCohort(sc, dt) + (g.count > 0 ? 1 : 0) > dtSlots) continue;
      let linkCount = 0;
      for (const h of sc) {
        linkCount += getLinksBetween(g.name, h.name).length;
      }
      if (linkCount === 0) continue;
      const racksBefore = cohortRackCount(sc);
      const racksMerged = cohortRackCount([...sc, g]);
      const savings = racksBefore + racksAlone - racksMerged;
      if (savings > 0 && (savings > bestSavings || (savings === bestSavings && linkCount > bestLinkCount))) {
        bestCohort = sc;
        bestSavings = savings;
        bestLinkCount = linkCount;
      }
    }

    if (bestCohort) {
      bestCohort.push(g);
    } else {
      resolvedCohorts.push([g]);
    }
  }

  if (unlinkedSingletons.length > 0) {
    const remUnlinked: VGroup[] = [];
    for (const g of unlinkedSingletons) {
      const dt = g.deviceType!;
      const missingTarget = resolvedCohorts.find(
        (sc) =>
          sc.some((h) => h.deviceType !== dt) &&
          activeCountOfDtInCohort(sc, dt) === 0 &&
          cohortRackCount([...sc, g]) <= cohortRackCount(sc) + cohortRackCount([g]),
      );
      if (missingTarget) {
        missingTarget.push(g);
      } else {
        remUnlinked.push(g);
      }
    }

    if (remUnlinked.length > 0) {
      const unlinkedDts = new Set(remUnlinked.map((g) => g.deviceType!));
      if (unlinkedDts.size >= 2) {
        let minReq = 1;
        for (const dt of unlinkedDts) {
          const act = remUnlinked.filter((g) => g.deviceType === dt && g.count > 0).length;
          const needed = act > 0 ? Math.ceil(act / slotsOf(dt)) : 1;
          if (needed > minReq) minReq = needed;
        }
        resolvedCohorts.push(...matchGroupsIntoCohorts(remUnlinked, minReq, false));
      } else {
        for (const g of remUnlinked) {
          const dt = g.deviceType!;
          const dtSlots = slotsOf(dt);
          const racksAlone = cohortRackCount([g]);
          const shareTarget = resolvedCohorts.find(
            (sc) =>
              activeCountOfDtInCohort(sc, dt) + (g.count > 0 ? 1 : 0) <= dtSlots &&
              cohortRackCount([...sc, g]) < cohortRackCount(sc) + racksAlone,
          );
          if (shareTarget) {
            shareTarget.push(g);
          } else {
            resolvedCohorts.push([g]);
          }
        }
      }
    }
  }

  // Canonicalize intra-cohort group order to `coGroups` order and place multi-group cohorts before single-group cohorts.
  for (const sc of resolvedCohorts) {
    sc.sort((a, b) => (coGroupIndex.get(a.name) ?? 0) - (coGroupIndex.get(b.name) ?? 0));
  }
  const minCohortOrder = (sc: readonly VGroup[]): number =>
    sc.reduce((m, g) => Math.min(m, coGroupIndex.get(g.name) ?? Infinity), Infinity);
  resolvedCohorts.sort((a, b) => {
    const aSingle = a.length <= 1 ? 1 : 0;
    const bSingle = b.length <= 1 ? 1 : 0;
    if (aSingle !== bSingle) return aSingle - bSingle;
    return minCohortOrder(a) - minCohortOrder(b);
  });

  const singleGroupCohortNames = new Set<string>();
  for (const sc of resolvedCohorts) {
    if (sc.length === 1 && sc[0]!.count > 0) singleGroupCohortNames.add(sc[0]!.name);
  }

  const overflowWarnings: string[] = [];
  for (const [dt, dtGroups] of byDevType) {
    const totalSlots = slotsOf(dt);
    const ordered = orderHighToLowTier(dtGroups);
    const activeCount = ordered.filter((g) => g.count > 0).length;
    if (activeCount > totalSlots && ordered.some((g) => singleGroupCohortNames.has(g.name))) {
      overflowWarnings.push(
        `Rack design "${design.name}" has only ${totalSlots} "${dt}" slot(s) for ${activeCount} co-located groups (${ordered.map((g) => g.name).join(', ')}); placing excess groups in dedicated racks of "${design.name}".`,
      );
    }
  }

  return { cohorts: resolvedCohorts, overflowWarnings };
}

function blocksAsTargetRuns(blocks: readonly PartBlock[], targetOfBlock: Int32Array): MemberRun[] {
  return blocks.map((blk) => ({
    rackIdx: targetOfBlock[blk.blockIdx],
    localSlotOffset: 0,
    memberStart: blk.memberStart,
    count: blk.count,
    values: blk.values,
    startIndices: blk.startIndices,
  }));
}

/**
 * Evaluates whether `B` candidate buckets on `group` concentrate `>= 80%` of their links to `peerGroups` onto
 * single target pods (`podOfPeerBlock`). Returns `bestPodOfBucket` (`0 .. P-1`, or `-1` for uncoupled buckets)
 * when concentrated, else `undefined`.
 */
function findConcentratedPodMapping(
  group: VGroup,
  groupBlocks: readonly PartBlock[],
  bucketOfBlock: Int32Array,
  bucketCount: number,
  links: readonly VLink[],
  unitWeightOfLink: ReadonlyMap<number, number>,
  blocksByGroup: ReadonlyMap<string, readonly PartBlock[]>,
  podOfGroupBlocks: ReadonlyMap<string, Int32Array>,
): Int32Array | undefined {
  if (bucketCount <= 0 || links.length === 0) return undefined;

  const totalW = new Float64Array(bucketCount);
  const diffuseMaxW = new Float64Array(bucketCount);
  const exactWeights: (Map<number, number> | undefined)[] = new Array(bucketCount);
  const gRuns = blocksAsTargetRuns(groupBlocks, bucketOfBlock);

  const addBucketPodWeight = (b: number, pod: number, w: number) => {
    if (w <= 0 || b < 0 || pod < 0) return;
    totalW[b] += w;
    let mp = exactWeights[b];
    if (!mp) {
      mp = new Map();
      exactWeights[b] = mp;
    }
    mp.set(pod, (mp.get(pod) ?? 0) + w);
  };

  for (const link of links) {
    if (link.perPair <= 0) continue;
    const gIsFrom = link.from.group === group.name;
    const peerName = gIsFrom ? link.to.group : link.from.group;
    const peerBlocks = blocksByGroup.get(peerName);
    const peerPods = podOfGroupBlocks.get(peerName);
    if (!peerBlocks || !peerPods) continue;

    const uw = unitWeightOfLink.get(link.index) ?? link.perPair;
    const isRR = link.pattern === 'round-robin';
    const sameGroup = link.from.group === link.to.group;
    const peerRuns = blocksAsTargetRuns(peerBlocks, peerPods);

    const fromInst = groupRunsIntoInstances(gIsFrom ? gRuns : peerRuns, link.from, isRR, isRR && sameGroup);
    const toInst = groupRunsIntoInstances(gIsFrom ? peerRuns : gRuns, link.to, isRR, isRR && sameGroup);
    const paired = pairInstanceSlices(link, fromInst, toInst);

    if (isRR) {
      forEachRoundRobinTargetPair(paired, sameGroup, (fm, tm) => {
        const b = gIsFrom ? fm : tm;
        const p = gIsFrom ? tm : fm;
        addBucketPodWeight(b, p, uw);
      });
      continue;
    }

    for (const [fSlice, tSlice] of paired) {
      const gSide = gIsFrom ? fSlice.rackCounts : tSlice.rackCounts;
      const pSide = gIsFrom ? tSlice.rackCounts : fSlice.rackCounts;
      if (gSide.size === 0 || pSide.size === 0) continue;

      if (pSide.size <= 8) {
        for (const [b, cb] of gSide) {
          const scale = cb * uw;
          for (const [p, cp] of pSide) {
            addBucketPodWeight(b, p, scale * cp);
          }
        }
      } else {
        let sumP = 0;
        let maxP = 0;
        let argMaxP = -1;
        for (const [p, cp] of pSide) {
          sumP += cp;
          if (cp > maxP) {
            maxP = cp;
            argMaxP = p;
          }
        }
        if (maxP >= 0.5 * sumP && argMaxP >= 0) {
          for (const [b, cb] of gSide) {
            const scale = cb * uw;
            for (const [p, cp] of pSide) {
              addBucketPodWeight(b, p, scale * cp);
            }
          }
        } else {
          // O(1) upper bound when peer instance spreads thinly across > 8 pods: no single pod can exceed `maxP`.
          for (const [b, cb] of gSide) {
            totalW[b] += cb * sumP * uw;
            diffuseMaxW[b] += cb * maxP * uw;
          }
        }
      }
    }
  }

  let activeBuckets = 0;
  const bestPodOfBucket = new Int32Array(bucketCount).fill(-1);
  for (let b = 0; b < bucketCount; b++) {
    const tot = totalW[b];
    if (tot <= EPS) continue;
    activeBuckets += 1;
    let bestPod = -1;
    let bestExact = 0;
    const mp = exactWeights[b];
    if (mp) {
      for (const [p, w] of mp) {
        if (w > bestExact + EPS || (Math.abs(w - bestExact) <= EPS && (bestPod < 0 || p < bestPod))) {
          bestExact = w;
          bestPod = p;
        }
      }
    }
    if (bestPod < 0 || bestExact + diffuseMaxW[b] + EPS < POD_CONCENTRATION_THRESHOLD * tot) {
      return undefined;
    }
    bestPodOfBucket[b] = bestPod;
  }

  return activeBuckets > 0 ? bestPodOfBucket : undefined;
}

function groupBlocksByScopeKeys(
  blocks: readonly PartBlock[],
  scopeKeys: readonly string[],
): { bucketOfBlock: Int32Array; bucketCount: number } {
  const valToBucket = new Map<string, number>();
  const bucketOfBlock = new Int32Array(blocks.length);
  if (scopeKeys.length <= 1) {
    const partKey = scopeKeys[0] ?? '';
    for (let i = 0; i < blocks.length; i++) {
      const val = blocks[i].values[partKey] ?? '';
      let b = valToBucket.get(val);
      if (b === undefined) {
        b = valToBucket.size;
        valToBucket.set(val, b);
      }
      bucketOfBlock[i] = b;
    }
    return { bucketOfBlock, bucketCount: valToBucket.size };
  }
  for (let i = 0; i < blocks.length; i++) {
    const vals = blocks[i].values;
    let key = vals[scopeKeys[0]] ?? '';
    for (let k = 1; k < scopeKeys.length; k++) {
      key += `\u0000${vals[scopeKeys[k]] ?? ''}`;
    }
    let b = valToBucket.get(key);
    if (b === undefined) {
      b = valToBucket.size;
      valToBucket.set(key, b);
    }
    bucketOfBlock[i] = b;
  }
  return { bucketOfBlock, bucketCount: valToBucket.size };
}

function orderedCandidatePartitions(model: GroupPartitionModel | undefined, group: VGroup): readonly { scopeKeys: readonly string[] }[] {
  if (!model) {
    return group.partitions.map((p) => ({ scopeKeys: [...ancestorKeysOfPartition(group.partitions, p.key), p.key] }));
  }
  return [...model.partitions].sort(
    (a, b) =>
      a.scopeKeys.length - b.scopeKeys.length ||
      b.bucketMax - a.bucketMax ||
      a.count - b.count ||
      a.index - b.index,
  );
}

function selectOuterPodScopeKeys(
  group: VGroup,
  model: GroupPartitionModel | undefined,
  bundleOfGroup: ReadonlyMap<string, DesignBundle>,
  topo: VirtualTopo,
): { scopeKeys: readonly string[]; bucketMax: number } {
  if (!model || model.partitions.length === 0) {
    const firstKey = group.partitions[0]?.key ?? '';
    return { scopeKeys: [firstKey], bucketMax: group.count };
  }
  const roots = model.partitions.filter((p) => !p.parentKey);
  if (roots.length <= 1) {
    const r0 = roots[0] ?? model.partitions[0];
    return { scopeKeys: r0.scopeKeys, bucketMax: r0.bucketMax };
  }
  const myBundle = bundleOfGroup.get(group.name);
  const interBundleRootKeys = new Set<string>();
  for (const l of topo.links) {
    if (l.from.group === l.to.group) continue;
    const gIsFrom = l.from.group === group.name;
    const gIsTo = l.to.group === group.name;
    if (!gIsFrom && !gIsTo) continue;
    const peerName = gIsFrom ? l.to.group : l.from.group;
    if (bundleOfGroup.get(peerName) === myBundle) continue;
    const end = gIsFrom ? l.from : l.to;
    if (!end.key) continue;
    for (const v of keyVars(end.key)) {
      const base = v.endsWith('.index') ? v.slice(0, -6) : v;
      interBundleRootKeys.add(base);
    }
  }
  const candidates = roots.some((r) => interBundleRootKeys.has(r.key))
    ? roots.filter((r) => interBundleRootKeys.has(r.key))
    : roots;
  const chosen: AnalyzedPartition = [...candidates].sort(
    (a, b) => b.bucketMax - a.bucketMax || a.count - b.count || a.index - b.index,
  )[0];
  return { scopeKeys: chosen.scopeKeys, bucketMax: chosen.bucketMax };
}

function alignBlocksToPartnerPodRacks(
  blocks: readonly PartBlock[],
  totalCount: number,
  mySlotsPerRack: number,
  partnerBlocks: readonly PartBlock[],
  partnerPods: Int32Array,
  partnerFirstPodId: number,
  partnerBucketCount: number,
  partnerSlotsPerRack: number,
): Int32Array | undefined {
  if (
    mySlotsPerRack <= 0 ||
    partnerSlotsPerRack <= 0 ||
    partnerBucketCount <= 0 ||
    blocks.length === 0
  ) {
    return undefined;
  }
  const partnerMembersPerPod = new Int32Array(partnerBucketCount);
  for (let i = 0; i < partnerBlocks.length; i++) {
    const relPod = partnerPods[i] - partnerFirstPodId;
    if (relPod < 0 || relPod >= partnerBucketCount) return undefined;
    partnerMembersPerPod[relPod] += partnerBlocks[i].count;
  }
  const out = new Int32Array(blocks.length);
  let blkIdx = 0;
  for (let p = 0; p < partnerBucketCount; p++) {
    const racksInPod = Math.ceil(partnerMembersPerPod[p] / partnerSlotsPerRack);
    const cap = racksInPod * mySlotsPerRack;
    let acc = 0;
    while (blkIdx < blocks.length && acc + blocks[blkIdx].count <= cap) {
      acc += blocks[blkIdx].count;
      out[blkIdx] = partnerFirstPodId + p;
      blkIdx += 1;
    }
    const isLastPod = p === partnerBucketCount - 1;
    if (!isLastPod && acc !== cap) return undefined;
    if (isLastPod && (acc === 0 || acc > cap)) return undefined;
  }
  if (blkIdx !== blocks.length) return undefined;
  let verifySum = 0;
  for (let i = 0; i < blocks.length; i++) verifySum += blocks[i].count;
  return verifySum === totalCount ? out : undefined;
}

/**
 * Resolves bottom-up local pod membership (`podId >= 0`) vs cross-pod upper-tier (`podId = -1`) for every mapped group's
 * `PartBlock`s without group-name or partition-name heuristics.
 */
function resolvePodMembership(
  topo: VirtualTopo,
  bundles: readonly DesignBundle[],
  tiers: ReadonlyMap<string, number>,
  blocksByGroup: ReadonlyMap<string, readonly PartBlock[]>,
  unitWeightOfLink: ReadonlyMap<number, number>,
): { podOfGroupBlocks: Map<string, Int32Array>; podCount: number } {
  const podOfGroupBlocks = new Map<string, Int32Array>();
  const bundleOfGroup = new Map<string, DesignBundle>();
  const slotsPerRackOfGroup = new Map<string, number>();
  for (const b of bundles) {
    for (const sl of b.groups) {
      bundleOfGroup.set(sl.group.name, b);
      slotsPerRackOfGroup.set(sl.group.name, sl.uPositions.length);
    }
  }

  const mappedGroups = topo.groups.filter((g) => g.count > 0 && blocksByGroup.has(g.name));
  const modelByGroup = new Map<string, GroupPartitionModel | undefined>();
  for (const g of mappedGroups) {
    podOfGroupBlocks.set(g.name, new Int32Array(blocksByGroup.get(g.name)!.length).fill(-1));
    modelByGroup.set(g.name, analyzeGroupPartitions(g));
  }

  // 1. Seed pods from `tier === 0` partitioned groups (multi-rack / inter-bundle groups seed ahead of rack-local companions).
  const baseGroups = mappedGroups.filter((g) => (tiers.get(g.name) ?? 0) === 0);
  const rawPartBaseGroups = baseGroups.filter((g) => g.partitions.length > 0);
  if (rawPartBaseGroups.length === 0) {
    return { podOfGroupBlocks, podCount: 0 };
  }

  const outerSpecByBaseGroup = new Map<string, { scopeKeys: readonly string[]; bucketMax: number }>();
  const hasInterBundleLink = new Set<string>();
  for (const l of topo.links) {
    if (l.from.group === l.to.group) continue;
    const bf = bundleOfGroup.get(l.from.group);
    const bt = bundleOfGroup.get(l.to.group);
    if (bf && bt && bf !== bt) {
      hasInterBundleLink.add(l.from.group);
      hasInterBundleLink.add(l.to.group);
    }
  }
  for (const g of rawPartBaseGroups) {
    outerSpecByBaseGroup.set(
      g.name,
      selectOuterPodScopeKeys(g, modelByGroup.get(g.name), bundleOfGroup, topo),
    );
  }
  const baseDeclIdx = new Map(rawPartBaseGroups.map((g, i) => [g.name, i]));
  const partBaseGroups = [...rawPartBaseGroups].sort((a, b) => {
    const aInter = hasInterBundleLink.has(a.name) ? 1 : 0;
    const bInter = hasInterBundleLink.has(b.name) ? 1 : 0;
    if (aInter !== bInter) return bInter - aInter;
    const aMultiRack = (outerSpecByBaseGroup.get(a.name)?.bucketMax ?? 0) > (slotsPerRackOfGroup.get(a.name) ?? 1) ? 1 : 0;
    const bMultiRack = (outerSpecByBaseGroup.get(b.name)?.bucketMax ?? 0) > (slotsPerRackOfGroup.get(b.name) ?? 1) ? 1 : 0;
    if (aMultiRack !== bMultiRack) return bMultiRack - aMultiRack;
    return (baseDeclIdx.get(a.name) ?? 0) - (baseDeclIdx.get(b.name) ?? 0);
  });

  let podCount = 0;
  const baseGroupOuterBuckets = new Map<string, { bucketOfBlock: Int32Array; bucketCount: number; firstPodId: number }>();

  for (let idx = 0; idx < partBaseGroups.length; idx++) {
    const g = partBaseGroups[idx];
    const blocks = blocksByGroup.get(g.name)!;
    const outerSpec = outerSpecByBaseGroup.get(g.name)!;
    const { bucketOfBlock, bucketCount } = groupBlocksByScopeKeys(blocks, outerSpec.scopeKeys);
    const pods = podOfGroupBlocks.get(g.name)!;

    if (idx > 0) {
      const prevGroups = partBaseGroups.slice(0, idx);
      const prevNames = new Set(prevGroups.map((p) => p.name));
      const sameTierLinks = topo.links.filter(
        (l) =>
          (l.from.group === g.name && prevNames.has(l.to.group)) ||
          (l.to.group === g.name && prevNames.has(l.from.group)),
      );
      const hasExplicitMap = sameTierLinks.some((l) => l.map.length > 0 && hasMappedEndKeys(l));

      // Check co-located same-bundle base group sharing identical outer partition arity, or direct tier-0 link concentration.
      const myBundle = bundleOfGroup.get(g.name);
      if (!hasExplicitMap) {
        const coPartner = prevGroups.find(
          (prev) => bundleOfGroup.get(prev.name) === myBundle && baseGroupOuterBuckets.get(prev.name)?.bucketCount === bucketCount,
        );
        if (coPartner) {
          const partnerFirst = baseGroupOuterBuckets.get(coPartner.name)!.firstPodId;
          for (let b = 0; b < blocks.length; b++) pods[b] = partnerFirst + bucketOfBlock[b];
          baseGroupOuterBuckets.set(g.name, { bucketOfBlock, bucketCount, firstPodId: partnerFirst });
          continue;
        }
      }

      if (
        sameTierLinks.length > 0 &&
        (podCount >= 2 || sameTierLinks.some((l) => Boolean(l.from.key && l.to.key)))
      ) {
        const candidates = orderedCandidatePartitions(modelByGroup.get(g.name), g);
        let assignedViaLinks = false;
        for (const cand of candidates) {
          const candBuckets = groupBlocksByScopeKeys(blocks, cand.scopeKeys);
          const mapped = findConcentratedPodMapping(
            g,
            blocks,
            candBuckets.bucketOfBlock,
            candBuckets.bucketCount,
            sameTierLinks,
            unitWeightOfLink,
            blocksByGroup,
            podOfGroupBlocks,
          );
          if (mapped) {
            for (let b = 0; b < blocks.length; b++) {
              const p = mapped[candBuckets.bucketOfBlock[b]];
              pods[b] = p >= 0 ? p : podCount++;
            }
            baseGroupOuterBuckets.set(g.name, {
              bucketOfBlock: candBuckets.bucketOfBlock,
              bucketCount: candBuckets.bucketCount,
              firstPodId: pods[0] ?? 0,
            });
            assignedViaLinks = true;
            break;
          }
        }
        if (assignedViaLinks) continue;
      }

      if (!hasExplicitMap && myBundle && myBundle.groups.length > 1) {
        const coRackPartner = prevGroups.find((prev) => bundleOfGroup.get(prev.name) === myBundle);
        if (coRackPartner) {
          const partnerInfo = baseGroupOuterBuckets.get(coRackPartner.name)!;
          const aligned = alignBlocksToPartnerPodRacks(
            blocks,
            g.count,
            slotsPerRackOfGroup.get(g.name) ?? 0,
            blocksByGroup.get(coRackPartner.name)!,
            podOfGroupBlocks.get(coRackPartner.name)!,
            partnerInfo.firstPodId,
            partnerInfo.bucketCount,
            slotsPerRackOfGroup.get(coRackPartner.name) ?? 0,
          );
          if (aligned) {
            pods.set(aligned);
            baseGroupOuterBuckets.set(g.name, {
              bucketOfBlock: aligned,
              bucketCount: partnerInfo.bucketCount,
              firstPodId: partnerInfo.firstPodId,
            });
            continue;
          }
        }
      }
    }

    const firstPodId = podCount;
    for (let b = 0; b < blocks.length; b++) {
      pods[b] = firstPodId + bucketOfBlock[b];
    }
    podCount += bucketCount;
    baseGroupOuterBuckets.set(g.name, { bucketOfBlock, bucketCount, firstPodId });
  }

  // Standalone unpartitioned base groups alongside partitioned base groups get dedicated standalone pod stamps
  // unless co-located in a shared bundle with another group.
  for (const g of baseGroups) {
    if (g.partitions.length > 0) continue;
    const bnd = bundleOfGroup.get(g.name);
    if (bnd && bnd.groups.length > 1) continue;
    const pods = podOfGroupBlocks.get(g.name)!;
    const standalonePod = podCount++;
    pods.fill(standalonePod);
  }

  // Union-find over pods so multiple base groups coupled into the same local tier-1 switch (e.g. `cpu_srv + gpu_srv -> tor`)
  // coalesce into unified pods without key-name matching.
  const podParent: number[] = Array.from({ length: podCount }, (_, i) => i);
  const findPod = (x: number): number => {
    let r = x;
    while (podParent[r] !== r) r = podParent[r];
    let cur = x;
    while (cur !== r) {
      const nxt = podParent[cur];
      podParent[cur] = r;
      cur = nxt;
    }
    return r;
  };

  // 2. Propagate pod membership upward across tiers `t = 1, 2, ...` via `>= 80%` downward link concentration.
  const maxTier = Math.max(0, ...mappedGroups.map((g) => tiers.get(g.name) ?? 0));
  for (let t = 1; t <= maxTier; t++) {
    const tierGroups = mappedGroups.filter((g) => (tiers.get(g.name) ?? 0) === t);
    for (const g of tierGroups) {
      const blocks = blocksByGroup.get(g.name)!;
      const pods = podOfGroupBlocks.get(g.name)!;

      const downLinks = topo.links.filter((l) => {
        if (l.from.group === l.to.group) return false;
        if (l.to.group === g.name) {
          const tf = tiers.get(l.from.group);
          return tf !== undefined && tf < t && (podOfGroupBlocks.get(l.from.group)?.some((p) => p >= 0) ?? false);
        }
        if (l.from.group === g.name) {
          const tt = tiers.get(l.to.group);
          return tt !== undefined && tt < t && (podOfGroupBlocks.get(l.to.group)?.some((p) => p >= 0) ?? false);
        }
        return false;
      });

      if (downLinks.length === 0) {
        // Check co-location with a lower-tier pod group of matching outer partition count even without explicit links.
        const myBundle = bundleOfGroup.get(g.name);
        if (myBundle && myBundle.groups.length > 1 && g.partitions.length > 0) {
          const outerSpec = selectOuterPodScopeKeys(g, modelByGroup.get(g.name), bundleOfGroup, topo);
          const { bucketOfBlock, bucketCount } = groupBlocksByScopeKeys(blocks, outerSpec.scopeKeys);
          const coLow = myBundle.groups.find(
            (sl) => sl.tier < t && baseGroupOuterBuckets.get(sl.group.name)?.bucketCount === bucketCount,
          );
          if (coLow) {
            const fp = baseGroupOuterBuckets.get(coLow.group.name)!.firstPodId;
            for (let b = 0; b < blocks.length; b++) pods[b] = findPod(fp + bucketOfBlock[b]);
          }
        }
        continue;
      }

      if (podCount === 1) {
        const explicitlyKeyed = downLinks.some((l) => {
          const gEnd = l.to.group === g.name ? l.to : l.from;
          const pEnd = l.to.group === g.name ? l.from : l.to;
          return Boolean(gEnd.key && pEnd.key);
        });
        const myBundle = bundleOfGroup.get(g.name);
        const sharesPodBundle = Boolean(
          myBundle &&
            myBundle.groups.some(
              (sl) => sl.group.name !== g.name && (podOfGroupBlocks.get(sl.group.name)?.some((p) => p >= 0) ?? false),
            ),
        );
        if (explicitlyKeyed || sharesPodBundle) {
          pods.fill(0);
        }
        continue;
      }

      if (g.partitions.length > 0) {
        const candidates = orderedCandidatePartitions(modelByGroup.get(g.name), g);
        for (let d = 0; d < candidates.length; d++) {
          const { bucketOfBlock, bucketCount } = groupBlocksByScopeKeys(blocks, candidates[d].scopeKeys);

          // First check overall downward concentration across all lower-tier pod groups combined.
          let matched = findConcentratedPodMapping(
            g,
            blocks,
            bucketOfBlock,
            bucketCount,
            downLinks,
            unitWeightOfLink,
            blocksByGroup,
            podOfGroupBlocks,
          );

          // If `g` connects equally to `>= 2` separate base groups (`cpu_srv` + `gpu_srv`), check per peer group and union!
          if (!matched && partBaseGroups.length >= 2) {
            const peerGroupNames = [...new Set(downLinks.map((l) => (l.to.group === g.name ? l.from.group : l.to.group)))];
            if (peerGroupNames.length >= 2) {
              const perPeerMappings = peerGroupNames.map((pn) =>
                findConcentratedPodMapping(
                  g,
                  blocks,
                  bucketOfBlock,
                  bucketCount,
                  downLinks.filter((l) => l.from.group === pn || l.to.group === pn),
                  unitWeightOfLink,
                  blocksByGroup,
                  podOfGroupBlocks,
                ),
              );
              if (perPeerMappings.every((m): m is Int32Array => m !== undefined)) {
                const primary = perPeerMappings[0];
                for (let b = 0; b < bucketCount; b++) {
                  const p0 = primary[b];
                  if (p0 < 0) continue;
                  for (let k = 1; k < perPeerMappings.length; k++) {
                    const pk = perPeerMappings[k][b];
                    if (pk >= 0) {
                      const r0 = findPod(p0);
                      const rk = findPod(pk);
                      if (r0 !== rk) podParent[Math.max(r0, rk)] = Math.min(r0, rk);
                    }
                  }
                }
                for (const [, arr] of podOfGroupBlocks) {
                  for (let i = 0; i < arr.length; i++) {
                    if (arr[i] >= 0) arr[i] = findPod(arr[i]);
                  }
                }
                matched = Int32Array.from(primary, (p) => (p >= 0 ? findPod(p) : -1));
              }
            }
          }

          if (matched) {
            for (let b = 0; b < blocks.length; b++) {
              const p = matched[bucketOfBlock[b]];
              pods[b] = p >= 0 ? findPod(p) : b % podCount;
            }
            break;
          }
        }
      } else {
        const singleBucket = new Int32Array(blocks.length);
        const matched = findConcentratedPodMapping(
          g,
          blocks,
          singleBucket,
          1,
          downLinks,
          unitWeightOfLink,
          blocksByGroup,
          podOfGroupBlocks,
        );
        if (matched && matched[0] >= 0) {
          pods.fill(findPod(matched[0]));
        }
      }
    }

    // Align partitioned co-located intra-bundle companions at tier `t` when a same-bundle peer resolved to pods.
    for (const g of tierGroups) {
      if (g.partitions.length === 0) continue;
      const pods = podOfGroupBlocks.get(g.name)!;
      if (pods.some((p) => p >= 0)) continue;
      const myBundle = bundleOfGroup.get(g.name);
      if (!myBundle || myBundle.groups.length <= 1) continue;
      const blocks = blocksByGroup.get(g.name)!;
      const intraLinks = topo.links.filter((l) => {
        if (l.from.group === l.to.group) return false;
        const peer = l.from.group === g.name ? l.to.group : l.to.group === g.name ? l.from.group : undefined;
        return Boolean(
          peer &&
            bundleOfGroup.get(peer) === myBundle &&
            (podOfGroupBlocks.get(peer)?.some((p) => p >= 0) ?? false),
        );
      });
      if (intraLinks.length > 0 && podCount >= 2) {
        const candidates = orderedCandidatePartitions(modelByGroup.get(g.name), g);
        for (let d = 0; d < candidates.length; d++) {
          const { bucketOfBlock, bucketCount } = groupBlocksByScopeKeys(blocks, candidates[d]!.scopeKeys);
          const matched = findConcentratedPodMapping(
            g,
            blocks,
            bucketOfBlock,
            bucketCount,
            intraLinks,
            unitWeightOfLink,
            blocksByGroup,
            podOfGroupBlocks,
          );
          if (matched) {
            for (let b = 0; b < blocks.length; b++) {
              const p = matched[bucketOfBlock[b]!]!;
              pods[b] = p >= 0 ? findPod(p) : b % podCount;
            }
            break;
          }
        }
      }
    }
  }

  // Compact live `podId`s (`>= 0`) to `0 .. P_compact - 1` in ascending order.
  const usedPods = new Set<number>();
  for (const [, arr] of podOfGroupBlocks) {
    for (let i = 0; i < arr.length; i++) {
      if (arr[i] >= 0) usedPods.add(findPod(arr[i]));
    }
  }
  const sortedPods = [...usedPods].sort((a, b) => a - b);
  const compactMap = new Map<number, number>();
  sortedPods.forEach((oldId, newId) => compactMap.set(oldId, newId));
  for (const [, arr] of podOfGroupBlocks) {
    for (let i = 0; i < arr.length; i++) {
      if (arr[i] >= 0) arr[i] = compactMap.get(findPod(arr[i])) ?? -1;
    }
  }

  return { podOfGroupBlocks, podCount: sortedPods.length };
}

interface MeshBiclique {
  readonly racksA: Int32Array;
  readonly multA: Float32Array;
  readonly racksB: Int32Array;
  readonly multB: Float32Array;
  readonly unitWeight: number;
}

interface RackGraph {
  readonly vertexCount: number;
  readonly edgeU: Int32Array;
  readonly edgeV: Int32Array;
  readonly edgeW: Float32Array;
  readonly edgeCount: number;
  readonly bicliques: readonly MeshBiclique[];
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

  build(vertexCount: number, bicliques: readonly MeshBiclique[] = []): RackGraph {
    if (vertexCount === 0 || this.len === 0) {
      return {
        vertexCount,
        edgeU: new Int32Array(0),
        edgeV: new Int32Array(0),
        edgeW: new Float32Array(0),
        edgeCount: 0,
        bicliques,
        inRackCables: this.inRackCables,
      };
    }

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
          uniqueLen += 1;
        }
      }
    }

    const shouldCompact = uniqueLen * 4 < rawU.length * 3;
    return {
      vertexCount,
      edgeU: shouldCompact ? rawU.slice(0, uniqueLen) : rawU.subarray(0, uniqueLen),
      edgeV: shouldCompact ? rawV.slice(0, uniqueLen) : rawV.subarray(0, uniqueLen),
      edgeW: shouldCompact ? rawW.slice(0, uniqueLen) : rawW.subarray(0, uniqueLen),
      edgeCount: uniqueLen,
      bicliques,
      inRackCables: this.inRackCables,
    };
  }
}

function buildRackGraph(
  topo: VirtualTopo,
  unitWeightOfLink: ReadonlyMap<number, number>,
  runsByGroup: ReadonlyMap<string, readonly MemberRun[]>,
  vertexCount: number,
): RackGraph {
  const collector = new EdgeCollector(Math.min(65536, Math.max(4096, vertexCount * 4)));
  const bicliques: MeshBiclique[] = [];

  for (const link of topo.links) {
    if (link.perPair <= 0) continue;
    const fromRuns = runsByGroup.get(link.from.group);
    const toRuns = runsByGroup.get(link.to.group);
    if (!fromRuns?.length || !toRuns?.length) continue;

    const unitWeight = unitWeightOfLink.get(link.index) ?? link.perPair;
    const isRR = link.pattern === 'round-robin';
    const sameGroup = link.from.group === link.to.group;
    const selfMesh = !isRR && sameGroup && isSelfInstanceLink(link);

    const fromInst = groupRunsIntoInstances(fromRuns, link.from, isRR, isRR && sameGroup);
    const toInst = groupRunsIntoInstances(toRuns, link.to, isRR, isRR && sameGroup);
    const paired = pairInstanceSlices(link, fromInst, toInst);

    if (isRR) {
      forEachRoundRobinTargetPair(paired, sameGroup, (ra, rb) => {
        collector.add(ra, rb, unitWeight);
      });
      continue;
    }

    for (const [fSlice, tSlice] of paired) {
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
          let fi = 0;
          for (const [ra, ca] of fSlice.rackCounts) {
            racksA[fi] = ra;
            multA[fi] = ca;
            fi += 1;
          }
          const racksB = new Int32Array(tLen);
          const multB = new Float32Array(tLen);
          let ti = 0;
          for (const [rb, cb] of tSlice.rackCounts) {
            racksB[ti] = rb;
            multB[ti] = cb;
            ti += 1;
          }
          bicliques.push({ racksA, multA, racksB, multB, unitWeight });
          continue;
        }
      }

      if (fLen === 1 && tLen === 1) {
        let ra = 0;
        let ca = 0;
        let rb = 0;
        let cb = 0;
        for (const [r, c] of fSlice.rackCounts) {
          ra = r;
          ca = c;
        }
        for (const [r, c] of tSlice.rackCounts) {
          rb = r;
          cb = c;
        }
        collector.add(ra, rb, ca * cb * unitWeight);
        continue;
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

  return collector.build(vertexCount, bicliques);
}

// ---------------------------------------------------------------------------
// 3. Canonical Stamp Templates, Capacity-Ratio Sidecars, & 2D Hall Placement
// ---------------------------------------------------------------------------

interface InfraSidecarSpec {
  cduDesign?: RackDesign;
  cduCapW: number;
  cduTiles: number;
  cduTypicalW: number;
  powerDesign?: RackDesign;
  powerCapW: number;
  powerTiles: number;
  powerTypicalW: number;
}

function resolveInfraSidecars(lib: Library, rackDesigns: readonly RackDesign[]): InfraSidecarSpec {
  let cduDesign: RackDesign | undefined;
  let cduCapW = 0;
  let cduTiles = 1;
  let cduTypicalW = 0;

  let powerDesign: RackDesign | undefined;
  let powerCapW = 0;
  let powerTiles = 1;
  let powerTypicalW = 0;

  for (const d of rackDesigns) {
    const tpl = lib.racks.get(d.templateId);
    if (!tpl) continue;
    const role = rackRole(tpl.kind);
    const m = computeRackMetrics(lib, d);
    if (role === 'cdu' && m.coolingCapacityKw * 1000 > cduCapW) {
      cduDesign = d;
      cduCapW = m.coolingCapacityKw * 1000;
      cduTiles = tileWidthOf(lib, d);
      cduTypicalW = m.typicalW;
    } else if (role === 'power' && m.busbarSupplyCapacityW > powerCapW) {
      powerDesign = d;
      powerCapW = m.busbarSupplyCapacityW;
      powerTiles = tileWidthOf(lib, d);
      powerTypicalW = m.typicalW;
    }
  }

  return {
    cduDesign,
    cduCapW,
    cduTiles,
    cduTypicalW,
    powerDesign,
    powerCapW,
    powerTiles,
    powerTypicalW,
  };
}

function sidecarCountsForRow(
  liquidMaxW: number,
  powerMaxW: number,
  sidecars: InfraSidecarSpec,
): { cduCount: number; powerCount: number } {
  const cduCount = sidecars.cduDesign && sidecars.cduCapW > 0 && liquidMaxW > 0
    ? Math.ceil((liquidMaxW - EPS) / sidecars.cduCapW)
    : 0;
  const powerCount = sidecars.powerDesign && sidecars.powerCapW > 0 && powerMaxW > 0
    ? Math.ceil((powerMaxW - EPS) / sidecars.powerCapW)
    : 0;
  return { cduCount, powerCount };
}

interface StampGroupBlock {
  bundleIdx: number;
  groups: readonly VGroup[];
  tier: number;
  topoOrder: number;
  racks: readonly LogicalRack[];
}

interface PodStamp {
  podId: number;
  signature: string;
  blocks: readonly StampGroupBlock[];
}

type RowItemSpec =
  | { kind: 'it'; rack: LogicalRack }
  | { kind: 'cdu' }
  | { kind: 'power' };

interface CompiledRowTemplate {
  northItems: readonly RowItemSpec[];
  northTiles: number;
  interiorItems: readonly RowItemSpec[];
  interiorTiles: number;
  southItems: readonly RowItemSpec[];
  southTiles: number;
  allItems: readonly RowItemSpec[];
  itRacks: readonly LogicalRack[];
  totalNeededTiles: number;
  totalTypicalW: number;
}

function isEndsBlock(block: StampGroupBlock): boolean {
  return block.groups.some((g) => g.rowPosition === 'ends');
}

function buildZoneItemsWithSidecars(
  zoneRacks: readonly LogicalRack[],
  cduCount: number,
  cduIsRowScale: boolean,
  cduNorthCount: number,
  cduSouthCount: number,
  powerCount: number,
  powerIsRowScale: boolean,
  powerNorthCount: number,
  powerSouthCount: number,
  sidecars: InfraSidecarSpec,
): { items: RowItemSpec[]; tiles: number } {
  if (zoneRacks.length === 0) return { items: [], tiles: 0 };

  let liqTotal = 0;
  let pwrTotal = 0;
  let firstLiqIdx = -1;
  let lastLiqIdx = -1;
  let firstPwrIdx = -1;
  let lastPwrIdx = -1;

  for (let i = 0; i < zoneRacks.length; i++) {
    const r = zoneRacks[i];
    if (r.needsCdu) {
      if (firstLiqIdx < 0) firstLiqIdx = i;
      lastLiqIdx = i;
      liqTotal += 1;
    }
    if (r.needsPower) {
      if (firstPwrIdx < 0) firstPwrIdx = i;
      lastPwrIdx = i;
      pwrTotal += 1;
    }
  }

  const items: RowItemSpec[] = [];
  let tiles = 0;
  let liqSeen = 0;
  let cduPlaced = 0;
  let pwrSeen = 0;
  let pwrPlaced = 0;

  for (let i = 0; i < zoneRacks.length; i++) {
    const r = zoneRacks[i];

    // Row-scale north-end sidecars sit immediately before the first served IT rack in the zone.
    if (cduIsRowScale && cduNorthCount > 0 && i === firstLiqIdx) {
      for (let k = 0; k < cduNorthCount; k++) {
        items.push({ kind: 'cdu' });
        tiles += sidecars.cduTiles;
      }
    }
    if (powerIsRowScale && powerNorthCount > 0 && i === firstPwrIdx) {
      for (let k = 0; k < powerNorthCount; k++) {
        items.push({ kind: 'power' });
        tiles += sidecars.powerTiles;
      }
    }

    items.push({ kind: 'it', rack: r });
    tiles += r.tileWidth;

    // Local sidecars interleave strictly on served rack runs (never inside air-cooled/non-served group blocks).
    if (!cduIsRowScale && cduCount > 0 && r.needsCdu) {
      liqSeen += 1;
      const target = Math.round((liqSeen * cduCount) / Math.max(1, liqTotal));
      while (cduPlaced < target) {
        items.push({ kind: 'cdu' });
        tiles += sidecars.cduTiles;
        cduPlaced += 1;
      }
    }
    if (!powerIsRowScale && powerCount > 0 && r.needsPower) {
      pwrSeen += 1;
      const target = Math.round((pwrSeen * powerCount) / Math.max(1, pwrTotal));
      while (pwrPlaced < target) {
        items.push({ kind: 'power' });
        tiles += sidecars.powerTiles;
        pwrPlaced += 1;
      }
    }

    // Row-scale south-end sidecars sit immediately after the last served IT rack in the zone.
    if (powerIsRowScale && powerSouthCount > 0 && i === lastPwrIdx) {
      for (let k = 0; k < powerSouthCount; k++) {
        items.push({ kind: 'power' });
        tiles += sidecars.powerTiles;
      }
    }
    if (cduIsRowScale && cduSouthCount > 0 && i === lastLiqIdx) {
      for (let k = 0; k < cduSouthCount; k++) {
        items.push({ kind: 'cdu' });
        tiles += sidecars.cduTiles;
      }
    }
  }

  return { items, tiles };
}

interface StampLoadMetrics {
  itTiles: number;
  itTypicalW: number;
  liquidMaxW: number;
  powerMaxW: number;
}

function computeStampLoadMetrics(blocks: readonly StampGroupBlock[]): StampLoadMetrics {
  let itTiles = 0;
  let itTypicalW = 0;
  let liquidMaxW = 0;
  let powerMaxW = 0;
  for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
    const racks = blocks[bIdx].racks;
    for (let i = 0; i < racks.length; i++) {
      const r = racks[i];
      itTiles += r.tileWidth;
      itTypicalW += r.typicalW;
      if (r.needsCdu) liquidMaxW += r.maxW;
      if (r.needsPower) powerMaxW += r.powerMaxW;
    }
  }
  return { itTiles, itTypicalW, liquidMaxW, powerMaxW };
}

function rowFootprintForMetrics(
  itTiles: number,
  itTypicalW: number,
  liquidMaxW: number,
  powerMaxW: number,
  sidecars: InfraSidecarSpec,
): { neededTiles: number; totalTypicalW: number } {
  const { cduCount, powerCount } = sidecarCountsForRow(liquidMaxW, powerMaxW, sidecars);
  return {
    neededTiles: itTiles + cduCount * sidecars.cduTiles + powerCount * sidecars.powerTiles,
    totalTypicalW: itTypicalW + cduCount * sidecars.cduTypicalW + powerCount * sidecars.powerTypicalW,
  };
}

/**
 * Builds the canonical intra-row template for one or more pod stamps (`stampBlockSets`) packed into a single row:
 * - `rowPosition === 'ends'`: merges each `ends` bundle across the row's stamps in pod order and splits its `m` racks
 *   symmetrically into `ceil(m / 2)` contiguous racks at the north end and `floor(m / 2)` contiguous racks at the south end;
 * - `rowPosition === 'center' | undefined`: keeps each stamp's higher-tier intra-pod block(s) centered at `floor(B / 2)` of
 *   that stamp's base racks, concatenating stamps north-to-south in the row interior;
 * - Capacity-ratio sidecars: sizes CDU and Power sidecars once for the combined row load (`1..2` high-capacity units with
 *   `served >= 2 * count` at served-zone ends; local sidecars interleaved on served runs).
 */
function buildRowTemplateFromStamps(
  stampBlockSets: readonly (readonly StampGroupBlock[])[],
  sidecars: InfraSidecarSpec,
): CompiledRowTemplate {
  const endsByBundle = new Map<number, { proto: StampGroupBlock; racks: LogicalRack[] }>();
  const interiorRacks: LogicalRack[] = [];

  for (let sIdx = 0; sIdx < stampBlockSets.length; sIdx++) {
    const nonEmpty = stampBlockSets[sIdx].filter((b) => b.racks.length > 0);
    if (nonEmpty.length === 0) continue;

    for (const b of nonEmpty) {
      if (isEndsBlock(b)) {
        let entry = endsByBundle.get(b.bundleIdx);
        if (!entry) {
          entry = { proto: b, racks: [] };
          endsByBundle.set(b.bundleIdx, entry);
        }
        entry.racks.push(...b.racks);
      }
    }

    const centerBlocks = nonEmpty
      .filter((b) => !isEndsBlock(b))
      .sort((a, b) => a.tier - b.tier || a.topoOrder - b.topoOrder);
    if (centerBlocks.length === 1) {
      interiorRacks.push(...centerBlocks[0].racks);
    } else if (centerBlocks.length > 1) {
      const minTier = centerBlocks[0].tier;
      const baseBlocks = centerBlocks.filter((b) => b.tier === minTier);
      const higherBlocks = centerBlocks.filter((b) => b.tier > minTier);
      if (higherBlocks.length === 0) {
        for (const bb of baseBlocks) interiorRacks.push(...bb.racks);
      } else {
        const baseRacks = baseBlocks.flatMap((b) => b.racks);
        const higherRacks = higherBlocks.flatMap((b) => b.racks);
        const mid = baseRacks.length === 1 ? 1 : Math.floor(baseRacks.length / 2);
        interiorRacks.push(...baseRacks.slice(0, mid), ...higherRacks, ...baseRacks.slice(mid));
      }
    }
  }

  if (endsByBundle.size === 0 && interiorRacks.length === 0) {
    return {
      northItems: [],
      northTiles: 0,
      interiorItems: [],
      interiorTiles: 0,
      southItems: [],
      southTiles: 0,
      allItems: [],
      itRacks: [],
      totalNeededTiles: 0,
      totalTypicalW: 0,
    };
  }

  const endsBlocks = [...endsByBundle.values()]
    .map(({ proto, racks }) => ({ ...proto, racks }))
    .sort((a, b) => b.tier - a.tier || a.topoOrder - b.topoOrder);

  const northEndRacks: LogicalRack[] = [];
  const southEndChunks: (readonly LogicalRack[])[] = [];
  for (const eb of endsBlocks) {
    const m = eb.racks.length;
    const nNorth = Math.ceil(m / 2);
    northEndRacks.push(...eb.racks.slice(0, nNorth));
    if (nNorth < m) {
      southEndChunks.unshift(eb.racks.slice(nNorth));
    }
  }
  const southEndRacks: LogicalRack[] = southEndChunks.flat();

  const itRacks = [...northEndRacks, ...interiorRacks, ...southEndRacks];
  let liquidMaxW = 0;
  let powerMaxW = 0;
  let itTypicalW = 0;

  const countNeeds = (racks: readonly LogicalRack[]) => {
    let liq = 0;
    let pwr = 0;
    for (let i = 0; i < racks.length; i++) {
      const r = racks[i];
      if (r.needsCdu) liq += 1;
      if (r.needsPower) pwr += 1;
    }
    return { liq, pwr };
  };

  for (let i = 0; i < itRacks.length; i++) {
    const r = itRacks[i];
    itTypicalW += r.typicalW;
    if (r.needsCdu) liquidMaxW += r.maxW;
    if (r.needsPower) powerMaxW += r.powerMaxW;
  }

  const northNeeds = countNeeds(northEndRacks);
  const intNeeds = countNeeds(interiorRacks);
  const southNeeds = countNeeds(southEndRacks);
  const totalLiqIt = northNeeds.liq + intNeeds.liq + southNeeds.liq;
  const totalPwrIt = northNeeds.pwr + intNeeds.pwr + southNeeds.pwr;

  const { cduCount, powerCount } = sidecarCountsForRow(liquidMaxW, powerMaxW, sidecars);
  const cduIsRowScale = cduCount >= 1 && cduCount <= 2 && totalLiqIt >= 2 * cduCount;
  const powerIsRowScale = powerCount >= 1 && powerCount <= 2 && totalPwrIt >= 2 * powerCount;

  // Allocate sidecars across `(north, interior, south)` zones so zero-need `ends` zones never absorb sidecars.
  let nCdu = 0, iCdu = 0, sCdu = 0;
  let nCduN = 0, nCduS = 0, iCduN = 0, iCduS = 0, sCduN = 0, sCduS = 0;
  if (cduCount > 0 && totalLiqIt > 0) {
    if (cduIsRowScale) {
      if (northNeeds.liq > 0) nCduN = 1;
      else if (intNeeds.liq > 0) iCduN = 1;
      else sCduN = 1;

      if (cduCount === 2) {
        if (southNeeds.liq > 0) sCduS = 1;
        else if (intNeeds.liq > 0) iCduS = 1;
        else nCduS = 1;
      }
    } else {
      nCdu = Math.round((northNeeds.liq * cduCount) / totalLiqIt);
      const niCdu = Math.round(((northNeeds.liq + intNeeds.liq) * cduCount) / totalLiqIt);
      iCdu = niCdu - nCdu;
      sCdu = cduCount - niCdu;
    }
  }

  let nPwr = 0, iPwr = 0, sPwr = 0;
  let nPwrN = 0, nPwrS = 0, iPwrN = 0, iPwrS = 0, sPwrN = 0, sPwrS = 0;
  if (powerCount > 0 && totalPwrIt > 0) {
    if (powerIsRowScale) {
      if (northNeeds.pwr > 0) nPwrN = 1;
      else if (intNeeds.pwr > 0) iPwrN = 1;
      else sPwrN = 1;

      if (powerCount === 2) {
        if (southNeeds.pwr > 0) sPwrS = 1;
        else if (intNeeds.pwr > 0) iPwrS = 1;
        else nPwrS = 1;
      }
    } else {
      nPwr = Math.round((northNeeds.pwr * powerCount) / totalPwrIt);
      const niPwr = Math.round(((northNeeds.pwr + intNeeds.pwr) * powerCount) / totalPwrIt);
      iPwr = niPwr - nPwr;
      sPwr = powerCount - niPwr;
    }
  }

  const northBuilt = buildZoneItemsWithSidecars(
    northEndRacks,
    nCdu,
    cduIsRowScale,
    nCduN,
    nCduS,
    nPwr,
    powerIsRowScale,
    nPwrN,
    nPwrS,
    sidecars,
  );
  const interiorBuilt = buildZoneItemsWithSidecars(
    interiorRacks,
    iCdu,
    cduIsRowScale,
    iCduN,
    iCduS,
    iPwr,
    powerIsRowScale,
    iPwrN,
    iPwrS,
    sidecars,
  );
  const southBuilt = buildZoneItemsWithSidecars(
    southEndRacks,
    sCdu,
    cduIsRowScale,
    sCduN,
    sCduS,
    sPwr,
    powerIsRowScale,
    sPwrN,
    sPwrS,
    sidecars,
  );

  const totalNeededTiles = northBuilt.tiles + interiorBuilt.tiles + southBuilt.tiles;
  const totalTypicalW = itTypicalW + cduCount * sidecars.cduTypicalW + powerCount * sidecars.powerTypicalW;

  return {
    northItems: northBuilt.items,
    northTiles: northBuilt.tiles,
    interiorItems: interiorBuilt.items,
    interiorTiles: interiorBuilt.tiles,
    southItems: southBuilt.items,
    southTiles: southBuilt.tiles,
    allItems: [...northBuilt.items, ...interiorBuilt.items, ...southBuilt.items],
    itRacks,
    totalNeededTiles,
    totalTypicalW,
  };
}

function buildCanonicalRowTemplate(
  blocks: readonly StampGroupBlock[],
  sidecars: InfraSidecarSpec,
): CompiledRowTemplate {
  return buildRowTemplateFromStamps([blocks], sidecars);
}

/**
 * Splits a single stamp's `blocks` evenly/proportionally across `subRowCount >= 2` sub-rows so every sub-row
 * receives `floor(m_g / S)` or `ceil(m_g / S)` racks of each group `g`, placing `+1` remainders onto the sub-rows
 * with smallest accumulated IT tile width.
 */
function splitStampIntoSubRows(
  blocks: readonly StampGroupBlock[],
  subRowCount: number,
  sidecars: InfraSidecarSpec,
): CompiledRowTemplate[] {
  const S = Math.max(1, subRowCount);
  if (S === 1) return [buildCanonicalRowTemplate(blocks, sidecars)];

  const subRowBlocks: StampGroupBlock[][] = Array.from({ length: S }, () => []);
  const subRowItTiles = new Float64Array(S);

  // Allocate largest-count groups first so minor groups balance remainders onto lighter sub-rows.
  const allocOrder = blocks
    .map((b, idx) => ({ b, idx }))
    .filter(({ b }) => b.racks.length > 0)
    .sort((a, z) => z.b.racks.length - a.b.racks.length || a.idx - z.idx);

  const perSubRowByBlock = new Map<number, LogicalRack[][]>();

  for (const { b, idx } of allocOrder) {
    const m = b.racks.length;
    const base = Math.floor(m / S);
    const rem = m - base * S;
    const counts = new Int32Array(S).fill(base);
    if (rem > 0) {
      const subOrder = Array.from({ length: S }, (_, s) => s).sort(
        (sa, sb) => subRowItTiles[sa] - subRowItTiles[sb] || sa - sb,
      );
      for (let r = 0; r < rem; r++) counts[subOrder[r]] += 1;
    }

    const slices: LogicalRack[][] = new Array(S);
    let cursor = 0;
    const rackW = b.racks[0]?.tileWidth ?? 1;
    for (let s = 0; s < S; s++) {
      const take = counts[s];
      slices[s] = b.racks.slice(cursor, cursor + take);
      cursor += take;
      subRowItTiles[s] += take * rackW;
    }
    perSubRowByBlock.set(idx, slices);
  }

  for (let idx = 0; idx < blocks.length; idx++) {
    const slices = perSubRowByBlock.get(idx);
    if (!slices) continue;
    const b = blocks[idx];
    for (let s = 0; s < S; s++) {
      if (slices[s].length > 0) {
        subRowBlocks[s].push({
          ...b,
          racks: slices[s],
        });
      }
    }
  }

  return subRowBlocks
    .filter((sb) => sb.length > 0)
    .map((sb) => buildCanonicalRowTemplate(sb, sidecars));
}

interface LowerStampUnit {
  readonly templates: readonly CompiledRowTemplate[];
  readonly totalTypicalW: number;
  readonly stampCount: number;
}

function compilePodStampsToRowUnits(
  podStamps: readonly PodStamp[],
  tilesPerRow: number,
  rowPowerW: number,
  sidecars: InfraSidecarSpec,
  coloPowerW?: number,
): LowerStampUnit[] {
  if (podStamps.length === 0) return [];

  const maxPackRowW = coloPowerW !== undefined ? Math.min(rowPowerW, coloPowerW) : rowPowerW;

  // Order pods: group by identical rack-composition signature when uneven `sizes` produce distinct signatures.
  const distinctSigs = new Set(podStamps.map((p) => p.signature));
  let orderedStamps: readonly PodStamp[] = podStamps;
  if (distinctSigs.size >= 2) {
    const bySig = new Map<string, PodStamp[]>();
    for (const st of podStamps) {
      let list = bySig.get(st.signature);
      if (!list) {
        list = [];
        bySig.set(st.signature, list);
      }
      list.push(st);
    }
    orderedStamps = [...bySig.values()].flat();
  }

  // Memoize stamp load metrics and sub-row count `S` (`1` vs `>= 2`) per signature so all isomorphic pods resolve in O(1).
  const metricsBySig = new Map<string, StampLoadMetrics>();
  const getStampMetrics = (st: PodStamp): StampLoadMetrics => {
    let m = metricsBySig.get(st.signature);
    if (!m) {
      m = computeStampLoadMetrics(st.blocks);
      metricsBySig.set(st.signature, m);
    }
    return m;
  };

  const subRowCountBySig = new Map<string, number>();
  const resolveSubRowCount = (st: PodStamp): number => {
    const cachedS = subRowCountBySig.get(st.signature);
    if (cachedS !== undefined) return cachedS;

    const totalItRacks = st.blocks.reduce((acc, b) => acc + b.racks.length, 0);
    const m = getStampMetrics(st);
    const singleFp = rowFootprintForMetrics(m.itTiles, m.itTypicalW, m.liquidMaxW, m.powerMaxW, sidecars);
    if (
      totalItRacks <= 1 ||
      (singleFp.neededTiles <= tilesPerRow + EPS && singleFp.totalTypicalW <= rowPowerW + EPS)
    ) {
      subRowCountBySig.set(st.signature, 1);
      return 1;
    }

    let s = Math.max(
      2,
      Math.ceil((singleFp.neededTiles - EPS) / Math.max(1, tilesPerRow)),
      Math.ceil((singleFp.totalTypicalW - EPS) / Math.max(1, rowPowerW)),
    );
    if (s > totalItRacks) s = totalItRacks;
    while (s < totalItRacks) {
      const subTemplates = splitStampIntoSubRows(st.blocks, s, sidecars);
      const allFit = subTemplates.every(
        (sub) =>
          sub.itRacks.length <= 1 ||
          (sub.totalNeededTiles <= tilesPerRow + EPS && sub.totalTypicalW <= rowPowerW + EPS),
      );
      if (allFit) break;
      s += 1;
    }
    subRowCountBySig.set(st.signature, s);
    return s;
  };

  const units: LowerStampUnit[] = [];
  let pendingStamps: (readonly StampGroupBlock[])[] = [];
  let pendingItTiles = 0;
  let pendingItTypW = 0;
  let pendingLiqMaxW = 0;
  let pendingPwrMaxW = 0;

  const flushPending = () => {
    if (pendingStamps.length > 0) {
      const tpl = buildRowTemplateFromStamps(pendingStamps, sidecars);
      units.push({
        templates: [tpl],
        totalTypicalW: tpl.totalTypicalW,
        stampCount: pendingStamps.length,
      });
      pendingStamps = [];
      pendingItTiles = 0;
      pendingItTypW = 0;
      pendingLiqMaxW = 0;
      pendingPwrMaxW = 0;
    }
  };

  for (const st of orderedStamps) {
    const s = resolveSubRowCount(st);
    if (s === 1) {
      const m = getStampMetrics(st);
      if (pendingStamps.length > 0) {
        const combItTiles = pendingItTiles + m.itTiles;
        const combItTypW = pendingItTypW + m.itTypicalW;
        const combLiqMaxW = pendingLiqMaxW + m.liquidMaxW;
        const combPwrMaxW = pendingPwrMaxW + m.powerMaxW;
        const combFp = rowFootprintForMetrics(combItTiles, combItTypW, combLiqMaxW, combPwrMaxW, sidecars);
        if (combFp.neededTiles <= tilesPerRow + EPS && combFp.totalTypicalW <= maxPackRowW + EPS) {
          pendingStamps.push(st.blocks);
          pendingItTiles = combItTiles;
          pendingItTypW = combItTypW;
          pendingLiqMaxW = combLiqMaxW;
          pendingPwrMaxW = combPwrMaxW;
          continue;
        }
        flushPending();
      }
      pendingStamps.push(st.blocks);
      pendingItTiles = m.itTiles;
      pendingItTypW = m.itTypicalW;
      pendingLiqMaxW = m.liquidMaxW;
      pendingPwrMaxW = m.powerMaxW;
    } else {
      flushPending();
      const subs = splitStampIntoSubRows(st.blocks, s, sidecars);
      let totalTypicalW = 0;
      for (let i = 0; i < subs.length; i++) totalTypicalW += subs[i].totalTypicalW;
      units.push({
        templates: subs,
        totalTypicalW,
        stampCount: 1,
      });
    }
  }
  flushPending();

  return units;
}

function packGroupBlockIntoRows(
  block: StampGroupBlock,
  tilesPerRow: number,
  rowPowerW: number,
  sidecars: InfraSidecarSpec,
): CompiledRowTemplate[] {
  const racks = block.racks;
  if (racks.length === 0) return [];
  const rows: CompiledRowTemplate[] = [];
  let cur: LogicalRack[] = [];
  let itTiles = 0;
  let itTypW = 0;
  let liqMaxW = 0;
  let pwrMaxW = 0;

  for (let i = 0; i < racks.length; i++) {
    const r = racks[i];
    const nextItTiles = itTiles + r.tileWidth;
    const nextTypW = itTypW + r.typicalW;
    const nextLiqMaxW = liqMaxW + (r.needsCdu ? r.maxW : 0);
    const nextPwrMaxW = pwrMaxW + (r.needsPower ? r.powerMaxW : 0);
    const { neededTiles, totalTypicalW: neededW } = rowFootprintForMetrics(
      nextItTiles,
      nextTypW,
      nextLiqMaxW,
      nextPwrMaxW,
      sidecars,
    );

    if (cur.length > 0 && (neededTiles > tilesPerRow + EPS || neededW > rowPowerW + EPS)) {
      rows.push(buildCanonicalRowTemplate([{ ...block, racks: cur }], sidecars));
      cur = [r];
      itTiles = r.tileWidth;
      itTypW = r.typicalW;
      liqMaxW = r.needsCdu ? r.maxW : 0;
      pwrMaxW = r.needsPower ? r.powerMaxW : 0;
    } else {
      cur.push(r);
      itTiles = nextItTiles;
      itTypW = nextTypW;
      liqMaxW = nextLiqMaxW;
      pwrMaxW = nextPwrMaxW;
    }
  }
  if (cur.length > 0) {
    rows.push(buildCanonicalRowTemplate([{ ...block, racks: cur }], sidecars));
  }
  return rows;
}

interface UpperRowChunk {
  tier: number;
  template: CompiledRowTemplate;
}

function buildRowPlanForSpec(
  podStamps: readonly PodStamp[],
  unpoddedBlocks: readonly StampGroupBlock[],
  tilesPerRow: number,
  rowPowerW: number,
  sidecars: InfraSidecarSpec,
  coloPowerW?: number,
): { lowerUnits: LowerStampUnit[]; upperChunks: UpperRowChunk[]; totalMinRows: number } {
  const lowerUnits = compilePodStampsToRowUnits(podStamps, tilesPerRow, rowPowerW, sidecars, coloPowerW);
  const upperChunks: UpperRowChunk[] = [];
  const rowPackPowerW = coloPowerW !== undefined ? Math.min(rowPowerW, coloPowerW) : rowPowerW;

  if (podStamps.length === 0) {
    // Unpodded topology: base tier (`minTier`) forms lower stamp rows; higher tiers form upper-tier chunks.
    const nonEmpty = unpoddedBlocks.filter((b) => b.racks.length > 0);
    if (nonEmpty.length > 0) {
      const minTier = Math.min(...nonEmpty.map((b) => b.tier));
      const baseBlocks = nonEmpty.filter((b) => b.tier === minTier);
      const higherBlocks = nonEmpty
        .filter((b) => b.tier > minTier)
        .sort((a, b) => b.tier - a.tier || a.topoOrder - b.topoOrder);

      for (const bb of baseBlocks) {
        for (const tpl of packGroupBlockIntoRows(bb, tilesPerRow, rowPackPowerW, sidecars)) {
          lowerUnits.push({ templates: [tpl], totalTypicalW: tpl.totalTypicalW, stampCount: 0 });
        }
      }
      for (const hb of higherBlocks) {
        for (const tpl of packGroupBlockIntoRows(hb, tilesPerRow, rowPackPowerW, sidecars)) {
          upperChunks.push({ tier: hb.tier, template: tpl });
        }
      }
    }
  } else {
    // Podded topology: any unpodded blocks (`podId === -1`, such as cross-pod core/spine tiers) form upper-tier chunks
    // (unless co-located at tier 0, which joins lowerUnits).
    const sortedUnpodded = [...unpoddedBlocks]
      .filter((b) => b.racks.length > 0)
      .sort((a, b) => b.tier - a.tier || a.topoOrder - b.topoOrder);
    for (const ub of sortedUnpodded) {
      const packed = packGroupBlockIntoRows(ub, tilesPerRow, rowPackPowerW, sidecars);
      if (ub.tier === 0) {
        for (const tpl of packed) {
          lowerUnits.push({ templates: [tpl], totalTypicalW: tpl.totalTypicalW, stampCount: 0 });
        }
      } else {
        for (const tpl of packed) upperChunks.push({ tier: ub.tier, template: tpl });
      }
    }
  }

  let lowerRows = 0;
  for (let i = 0; i < lowerUnits.length; i++) lowerRows += lowerUnits[i].templates.length;
  const totalMinRows = Math.max(1, lowerRows + upperChunks.length);

  return { lowerUnits, upperChunks, totalMinRows };
}

interface ExtractedDcFloorplanSpec extends DcFloorplanSpec {
  readonly incompleteColoGrid: boolean;
}

function extractRawDcSpec(topo: VirtualTopo, override?: DcFloorplanSpec): ExtractedDcFloorplanSpec {
  const raw = (topo.dc ?? {}) as Record<string, unknown>;
  const rawId = typeof raw.id === 'string' && raw.id ? raw.id : undefined;
  const posInt = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v >= 1 ? v : undefined);
  const posNum = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined);
  if (override !== undefined) {
    const coloRows = posInt(override.coloRows);
    const coloColumns = posInt(override.coloColumns);
    return {
      id: (typeof override.id === 'string' && override.id ? override.id : undefined) ?? rawId,
      coloRows,
      coloColumns,
      coloPowerKw: posNum(override.coloPowerKw),
      rowBlocks: posInt(override.rowBlocks),
      rowsPerBlock: posInt(override.rowsPerBlock),
      tilesPerRow: posInt(override.tilesPerRow),
      rowPowerKw: posNum(override.rowPowerKw),
      incompleteColoGrid: (coloRows !== undefined) !== (coloColumns !== undefined),
    };
  }
  const coloRows = posInt(raw.coloRows ?? raw.colo_rows);
  const coloColumns = posInt(raw.coloColumns ?? raw.colo_columns);
  return {
    id: rawId,
    coloRows,
    coloColumns,
    coloPowerKw: posNum(raw.coloPowerKw ?? raw.colo_power_kw),
    rowBlocks: posInt(raw.rowBlocks ?? raw.row_blocks),
    rowsPerBlock: posInt(raw.rowsPerBlock ?? raw.rows_per_block),
    tilesPerRow: posInt(raw.tilesPerRow ?? raw.tiles_per_row),
    rowPowerKw: posNum(raw.rowPowerKw ?? raw.row_power_kw),
    incompleteColoGrid: (coloRows !== undefined) !== (coloColumns !== undefined),
  };
}

function deriveTilesAndPowerSpec(
  rawSpec: DcFloorplanSpec,
  allRacks: readonly LogicalRack[],
  podStamps: readonly PodStamp[],
  sidecars: InfraSidecarSpec,
): { tilesPerRow: number; rowPowerKw: number } {
  if (!allRacks.length) {
    return {
      tilesPerRow: rawSpec.tilesPerRow ?? 12,
      rowPowerKw: rawSpec.rowPowerKw ?? 400,
    };
  }

  let estTotalTiles = 0;
  let minSingleUnitTiles = 2;
  let maxKwPerEffectiveTile = 0;
  let maxSingleUnitKw = 0;

  for (const r of allRacks) {
    const cduFrac = r.needsCdu && sidecars.cduDesign && sidecars.cduCapW > 0
      ? (r.maxW / sidecars.cduCapW) * sidecars.cduTiles
      : 0;
    const pwrFrac = r.needsPower && sidecars.powerDesign && sidecars.powerCapW > 0
      ? (r.powerMaxW / sidecars.powerCapW) * sidecars.powerTiles
      : 0;
    const effTiles = r.tileWidth + cduFrac + pwrFrac;
    estTotalTiles += effTiles;

    const singleCduCount = r.needsCdu && sidecars.cduDesign && sidecars.cduCapW > 0
      ? Math.ceil((r.maxW - EPS) / sidecars.cduCapW)
      : 0;
    const singlePwrCount = r.needsPower && sidecars.powerDesign && sidecars.powerCapW > 0
      ? Math.ceil((r.powerMaxW - EPS) / sidecars.powerCapW)
      : 0;
    const singleCdu = singleCduCount * sidecars.cduTiles;
    const singlePwr = singlePwrCount * sidecars.powerTiles;
    minSingleUnitTiles = Math.max(minSingleUnitTiles, Math.ceil(r.tileWidth + singleCdu + singlePwr));

    const singleKw = (r.typicalW + singleCduCount * sidecars.cduTypicalW + singlePwrCount * sidecars.powerTypicalW) / 1000;
    maxSingleUnitKw = Math.max(maxSingleUnitKw, singleKw);
    if (effTiles > 0) {
      maxKwPerEffectiveTile = Math.max(maxKwPerEffectiveTile, (r.typicalW / 1000) / effTiles);
    }
  }

  let tilesPerRow = rawSpec.tilesPerRow;
  let snappedRowKw = 0;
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

    // Snap auto-sized `tilesPerRow` to the exact tile width of `k >= 1` repeating pod stamps (accounting for row-shared
    // sidecars) so rows don't waste unused tile margins or mis-pack due to per-pod sidecar rounding.
    if (podStamps.length >= 2) {
      const firstSig = podStamps[0].signature;
      const allUniformStamps = podStamps.every((p) => p.signature === firstSig);
      const m1 = computeStampLoadMetrics(podStamps[0].blocks);
      const fp1 = rowFootprintForMetrics(m1.itTiles, m1.itTypicalW, m1.liquidMaxW, m1.powerMaxW, sidecars);
      const stampTiles = Math.ceil(fp1.neededTiles);
      if (stampTiles >= 2 && stampTiles <= tilesPerRow * 1.25) {
        const targetTiles = tilesPerRow;
        const maxCapped = Math.max(1, Math.ceil((targetTiles * 1.5) / Math.max(1, m1.itTiles)) + 1);
        const maxK = allUniformStamps ? Math.min(podStamps.length, maxCapped) : maxCapped;
        let bestK = 1;
        let bestTiles = stampTiles;
        let bestKw = fp1.totalTypicalW / 1000;
        let bestDiff = Math.abs(stampTiles - targetTiles);

        for (let k = 2; k <= maxK; k++) {
          const fp = rowFootprintForMetrics(
            k * m1.itTiles,
            k * m1.itTypicalW,
            k * m1.liquidMaxW,
            k * m1.powerMaxW,
            sidecars,
          );
          if (rawSpec.rowPowerKw !== undefined && fp.totalTypicalW > rawSpec.rowPowerKw * 1000 + EPS) {
            break;
          }
          if (rawSpec.coloPowerKw !== undefined && fp.totalTypicalW > rawSpec.coloPowerKw * 1000 + EPS) {
            break;
          }
          const kTiles = Math.ceil(fp.neededTiles);
          const diff = Math.abs(kTiles - targetTiles);
          if (diff <= bestDiff + EPS) {
            bestDiff = diff;
            bestK = k;
            bestTiles = kTiles;
            bestKw = fp.totalTypicalW / 1000;
          }
          if (kTiles > targetTiles * 1.5) break;
        }

        // When uniform pods pack into `R = ceil(P / bestK)` rows, `balancedK = ceil(P / R)` achieves the exact same
        // pod row count `R` with balanced rows (e.g. `4 + 4` instead of `5 + 3`) and zero wasted tiles.
        if (allUniformStamps && bestK > 1) {
          const podRows = Math.ceil(podStamps.length / bestK);
          const balancedK = Math.max(1, Math.ceil(podStamps.length / podRows));
          if (balancedK < bestK) {
            const bFp = rowFootprintForMetrics(
              balancedK * m1.itTiles,
              balancedK * m1.itTypicalW,
              balancedK * m1.liquidMaxW,
              balancedK * m1.powerMaxW,
              sidecars,
            );
            bestTiles = Math.ceil(bFp.neededTiles);
            bestKw = bFp.totalTypicalW / 1000;
          }
        }

        tilesPerRow = Math.max(minSingleUnitTiles, bestTiles);
        snappedRowKw = bestKw;
      }
    }
  }

  const rowPowerKw = rawSpec.rowPowerKw ?? Math.max(
    400,
    Math.ceil((Math.max(maxSingleUnitKw, snappedRowKw, maxKwPerEffectiveTile * tilesPerRow) * 1.1) / 50) * 50,
  );

  return { tilesPerRow, rowPowerKw };
}

function deriveBlockGridSpec(
  rawSpec: DcFloorplanSpec,
  tilesPerRow: number,
  rowPowerKw: number,
  minRowsNeeded: number,
): EffectiveDcFloorplanSpec {
  let rowBlocks = rawSpec.rowBlocks;
  let rowsPerBlock = rawSpec.rowsPerBlock;

  if (rowBlocks === undefined && rowsPerBlock === undefined) {
    if (minRowsNeeded <= 20) {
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

function weightedL1Median(coords: Float64Array, weights: Float64Array, indices: readonly number[]): number {
  let totalW = 0;
  for (let i = 0; i < indices.length; i++) totalW += weights[indices[i]];
  if (totalW <= 0) return 0;
  const sorted = [...indices].sort((a, b) => coords[a] - coords[b] || a - b);
  let acc = 0;
  const half = totalW * 0.5;
  for (let i = 0; i < sorted.length; i++) {
    const idx = sorted[i];
    acc += weights[idx];
    if (acc >= half - EPS) return coords[idx];
  }
  return coords[sorted[sorted.length - 1]];
}

/**
 * Places lower-tier repeating stamp row units and upper-tier cross-pod row chunks onto `(rowBlocks × rowsPerBlock)`:
 * - Lower-tier stamp templates stay locked in consistent north-to-south (`asc`) order;
 * - Upper-tier row chunks place at the 2D `L1` geometric center of their connected lower-tier stamps (keeping multi-row
 *   stamps contiguous across adjacent boustrophedon rows).
 */
function assignTemplatesTo2DFloorplan(
  lowerUnits: readonly (readonly CompiledRowTemplate[])[],
  upperChunks: readonly UpperRowChunk[],
  rowBlocks: number,
  rowsPerBlock: number,
  tilesPerRow: number,
  rowTileDepthMm: number,
  graph: RackGraph,
): (CompiledRowTemplate | undefined)[] {
  const totalRows = rowBlocks * rowsPerBlock;
  const lowerTemplates: CompiledRowTemplate[] = lowerUnits.flat();
  const L = lowerTemplates.length;
  const H = upperChunks.length;

  if (L === 0 && H === 0) {
    return new Array<CompiledRowTemplate | undefined>(totalRows).fill(undefined);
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

  const rowAssignment = new Array<CompiledRowTemplate | undefined>(totalRows).fill(undefined);

  if (H === 0) {
    const startFree = rowBlocks > 1 && totalRows > L ? Math.floor((totalRows - L) / 2) : 0;
    for (let i = 0; i < L; i++) {
      rowAssignment[startFree + i] = lowerTemplates[i];
    }
    return rowAssignment;
  }

  const hasMultiRowStamp = lowerUnits.some((u) => u.length >= 2);
  if (hasMultiRowStamp || L === 0) {
    // Keep multi-row stamps 100% contiguous along natural row order by inserting the `H` upper-tier rows right at a unit boundary.
    let bestPrefixUnits = 0;
    let bestDiff = Infinity;
    let accRows = 0;
    const targetHalf = Math.floor(L / 2);
    for (let uIdx = 0; uIdx <= lowerUnits.length; uIdx++) {
      const diff = Math.abs(accRows - targetHalf);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestPrefixUnits = uIdx;
      }
      if (uIdx < lowerUnits.length) accRows += lowerUnits[uIdx].length;
    }
    const orderedAll: CompiledRowTemplate[] = [];
    for (let uIdx = 0; uIdx < bestPrefixUnits; uIdx++) orderedAll.push(...lowerUnits[uIdx]);
    for (let hIdx = 0; hIdx < H; hIdx++) orderedAll.push(upperChunks[hIdx].template);
    for (let uIdx = bestPrefixUnits; uIdx < lowerUnits.length; uIdx++) orderedAll.push(...lowerUnits[uIdx]);

    const startFree = rowBlocks > 1 && totalRows > orderedAll.length
      ? Math.floor((totalRows - orderedAll.length) / 2)
      : 0;
    for (let i = 0; i < orderedAll.length; i++) {
      rowAssignment[startFree + i] = orderedAll[i];
    }
    return rowAssignment;
  }

  const centerBlock = (rowBlocks - 1) / 2;
  const centerCol = (rowsPerBlock - 1) / 2;
  const centerX = centerCol * colPitchMm;
  const centerY = centerBlock * blockPitchMm;

  const rowsByCentrality = Array.from({ length: totalRows }, (_, r) => r).sort((a, b) => {
    const da = Math.abs(slotX[a] - centerX) + Math.abs(slotY[a] - centerY);
    const db = Math.abs(slotX[b] - centerX) + Math.abs(slotY[b] - centerY);
    return da - db || a - b;
  });

  // Seed initial placement: `H` central rows reserved for upper-tier chunks, `L` lower-tier stamp rows in remaining rows.
  const initialUpperSet = new Uint8Array(totalRows);
  for (let i = 0; i < H; i++) initialUpperSet[rowsByCentrality[i]] = 1;

  const seedFreeRows: number[] = [];
  for (let r = 0; r < totalRows; r++) {
    if (!initialUpperSet[r]) seedFreeRows.push(r);
  }
  const seedStartFree = rowBlocks > 1 && seedFreeRows.length > L
    ? Math.floor((seedFreeRows.length - L) / 2)
    : 0;

  const C = L + H;
  const chunkX = new Float64Array(C);
  const chunkY = new Float64Array(C);
  const chunkTier = new Int32Array(C);
  for (let i = 0; i < L; i++) {
    const r = seedFreeRows[seedStartFree + i];
    chunkX[i] = slotX[r];
    chunkY[i] = slotY[r];
    chunkTier[i] = 0;
  }

  // Sort upper chunks ascending by tier so bottom-up `L1` medians resolve (`t1` from `t0`, then `t2` from `t1`).
  const ascUpperOrder = Array.from({ length: H }, (_, i) => i).sort(
    (a, b) => upperChunks[a].tier - upperChunks[b].tier || a - b,
  );
  for (let k = 0; k < H; k++) {
    const uIdx = ascUpperOrder[k];
    chunkTier[L + k] = upperChunks[uIdx].tier;
    chunkX[L + k] = centerX;
    chunkY[L + k] = centerY;
  }

  const chunkOfRack = new Int32Array(graph.vertexCount).fill(-1);
  for (let i = 0; i < L; i++) {
    const racks = lowerTemplates[i].itRacks;
    for (let j = 0; j < racks.length; j++) chunkOfRack[racks[j].idx] = i;
  }
  for (let k = 0; k < H; k++) {
    const racks = upperChunks[ascUpperOrder[k]].template.itRacks;
    for (let j = 0; j < racks.length; j++) chunkOfRack[racks[j].idx] = L + k;
  }

  const totalCrossW = new Float64Array(H);

  if ((graph.edgeCount > 0 || graph.bicliques.length > 0) && C <= 4096) {
    // Accumulate cross-chunk coupling directed onto upper chunks `L .. L + H - 1` (`H * C * 4B`, e.g. `52 * 564 * 4B = 117 KB`).
    const upperMat = new Float32Array(H * C);
    const { edgeU, edgeV, edgeW, edgeCount, bicliques } = graph;
    for (let e = 0; e < edgeCount; e++) {
      const ca = chunkOfRack[edgeU[e]];
      const cb = chunkOfRack[edgeV[e]];
      if (ca < 0 || cb < 0 || ca === cb) continue;
      const w = edgeW[e];
      if (ca >= L) upperMat[(ca - L) * C + cb] += w;
      if (cb >= L) upperMat[(cb - L) * C + ca] += w;
    }

    if (bicliques.length > 0) {
      const stA = new Int32Array(C).fill(-1);
      const smA = new Float64Array(C);
      const lsA = new Int32Array(C);
      const stB = new Int32Array(C).fill(-1);
      const smB = new Float64Array(C);
      const lsB = new Int32Array(C);
      for (let bIdx = 0; bIdx < bicliques.length; bIdx++) {
        const bc = bicliques[bIdx];
        let nA = 0;
        let hasUpperA = false;
        for (let i = 0; i < bc.racksA.length; i++) {
          const c = chunkOfRack[bc.racksA[i]];
          if (c < 0) continue;
          if (c >= L) hasUpperA = true;
          if (stA[c] !== bIdx) {
            stA[c] = bIdx;
            smA[c] = bc.multA[i];
            lsA[nA++] = c;
          } else {
            smA[c] += bc.multA[i];
          }
        }
        if (nA === 0) continue;
        let nB = 0;
        let hasUpperB = false;
        for (let j = 0; j < bc.racksB.length; j++) {
          const c = chunkOfRack[bc.racksB[j]];
          if (c < 0) continue;
          if (c >= L) hasUpperB = true;
          if (stB[c] !== bIdx) {
            stB[c] = bIdx;
            smB[c] = bc.multB[j];
            lsB[nB++] = c;
          } else {
            smB[c] += bc.multB[j];
          }
        }
        if (nB === 0 || (!hasUpperA && !hasUpperB)) continue;
        for (let ia = 0; ia < nA; ia++) {
          const ca = lsA[ia];
          const wa = smA[ca] * bc.unitWeight;
          for (let ib = 0; ib < nB; ib++) {
            const cb = lsB[ib];
            if (ca === cb) continue;
            const w = wa * smB[cb];
            if (ca >= L) upperMat[(ca - L) * C + cb] += w;
            if (cb >= L) upperMat[(cb - L) * C + ca] += w;
          }
        }
      }
    }

    const nbScratch = new Float64Array(C);
    for (let k = 0; k < H; k++) {
      const cId = L + k;
      const myTier = chunkTier[cId];
      const baseOff = k * C;
      const lowerNbs: number[] = [];
      let sumCross = 0;
      let sumDown = 0;
      for (let nb = 0; nb < C; nb++) {
        const w = upperMat[baseOff + nb];
        if (w <= 0) continue;
        sumCross += w;
        if (chunkTier[nb] < myTier) {
          nbScratch[nb] = w;
          lowerNbs.push(nb);
          sumDown += w;
        }
      }
      totalCrossW[k] = sumCross;
      if (sumDown > 0 && lowerNbs.length > 0) {
        chunkX[cId] = weightedL1Median(chunkX, nbScratch, lowerNbs);
        chunkY[cId] = weightedL1Median(chunkY, nbScratch, lowerNbs);
      }
    }
  } else {
    for (let k = 0; k < H; k++) {
      totalCrossW[k] = upperChunks[ascUpperOrder[k]].template.itRacks.length;
    }
  }

  // Check whether all upper-tier chunks target the global hall center (within 1 row/block pitch of `(centerX, centerY)`).
  let allGlobalCentered = true;
  for (let k = 0; k < H; k++) {
    const cId = L + k;
    if (
      Math.abs(chunkX[cId] - centerX) > colPitchMm * 1.5 + EPS ||
      Math.abs(chunkY[cId] - centerY) > blockPitchMm * 0.75 + EPS
    ) {
      allGlobalCentered = false;
      break;
    }
  }

  const chosenUpperRow = new Int32Array(H).fill(-1);
  const rowClaimedByUpper = new Uint8Array(totalRows);

  if (allGlobalCentered) {
    // Keep the exact `H` most central hall rows `rowsByCentrality.slice(0, H)`:
    // highest-tier / highest-weight chunks get priority if multiple tiers exist; within the same tier, follow ascending
    // row order so adjacent upper-tier planes sit side-by-side cleanly.
    const centralSlots = rowsByCentrality.slice(0, H);
    const distinctUpperTiers = new Set(upperChunks.map((u) => u.tier));
    if (distinctUpperTiers.size === 1) {
      const orderedCentral = [...centralSlots].sort((a, b) => a - b);
      for (let k = 0; k < H; k++) {
        const r = orderedCentral[k];
        rowClaimedByUpper[r] = 1;
        rowAssignment[r] = upperChunks[ascUpperOrder[k]].template;
      }
    } else {
      const priorityOrder = Array.from({ length: H }, (_, k) => k).sort(
        (ka, kb) =>
          chunkTier[L + kb] - chunkTier[L + ka] ||
          totalCrossW[kb] - totalCrossW[ka] ||
          ka - kb,
      );
      for (let idx = 0; idx < H; idx++) {
        const k = priorityOrder[idx];
        const r = centralSlots[idx];
        rowClaimedByUpper[r] = 1;
        rowAssignment[r] = upperChunks[ascUpperOrder[k]].template;
      }
    }
  } else {
    // Zone-localized upper-tier chunks: each upper chunk claims the nearest unclaimed row to its connected lower-tier `L1` median.
    const priorityOrder = Array.from({ length: H }, (_, k) => k).sort(
      (ka, kb) =>
        chunkTier[L + kb] - chunkTier[L + ka] ||
        totalCrossW[kb] - totalCrossW[ka] ||
        ka - kb,
    );
    for (let idx = 0; idx < H; idx++) {
      const k = priorityOrder[idx];
      const tx = chunkX[L + k];
      const ty = chunkY[L + k];
      let bestR = -1;
      let bestDist = Infinity;
      for (let r = 0; r < totalRows; r++) {
        if (rowClaimedByUpper[r]) continue;
        const d = Math.abs(slotX[r] - tx) + Math.abs(slotY[r] - ty);
        if (d < bestDist - EPS || (Math.abs(d - bestDist) <= EPS && (bestR < 0 || r < bestR))) {
          bestDist = d;
          bestR = r;
        }
      }
      chosenUpperRow[k] = bestR;
      rowClaimedByUpper[bestR] = 1;
      rowAssignment[bestR] = upperChunks[ascUpperOrder[k]].template;
    }
  }

  const finalFreeRows: number[] = [];
  for (let r = 0; r < totalRows; r++) {
    if (!rowClaimedByUpper[r]) finalFreeRows.push(r);
  }
  const finalStartFree = rowBlocks > 1 && finalFreeRows.length > L
    ? Math.floor((finalFreeRows.length - L) / 2)
    : 0;
  for (let i = 0; i < L; i++) {
    rowAssignment[finalFreeRows[finalStartFree + i]] = lowerTemplates[i];
  }

  return rowAssignment;
}

interface FixedGridPlacementPlan {
  readonly fits: boolean;
  readonly minNeededColos: number;
  readonly rowTemplatesByColo: readonly (readonly (CompiledRowTemplate | undefined)[])[];
  readonly stampCountByColo: readonly number[];
}

function buildUpperCouplingMatrix(
  lowerRacksByChunk: readonly (readonly LogicalRack[])[],
  upperChunks: readonly UpperRowChunk[],
  ascUpperOrder: readonly number[],
  graph: RackGraph,
): Float32Array | undefined {
  const L = lowerRacksByChunk.length;
  const H = upperChunks.length;
  const C = L + H;
  if (H === 0 || (graph.edgeCount === 0 && graph.bicliques.length === 0) || C > 4096) {
    return undefined;
  }

  const chunkOfRack = new Int32Array(graph.vertexCount).fill(-1);
  for (let i = 0; i < L; i++) {
    const racks = lowerRacksByChunk[i];
    for (let j = 0; j < racks.length; j++) chunkOfRack[racks[j].idx] = i;
  }
  for (let k = 0; k < H; k++) {
    const racks = upperChunks[ascUpperOrder[k]].template.itRacks;
    for (let j = 0; j < racks.length; j++) chunkOfRack[racks[j].idx] = L + k;
  }

  const upperMat = new Float32Array(H * C);
  const { edgeU, edgeV, edgeW, edgeCount, bicliques } = graph;
  for (let e = 0; e < edgeCount; e++) {
    const ca = chunkOfRack[edgeU[e]];
    const cb = chunkOfRack[edgeV[e]];
    if (ca < 0 || cb < 0 || ca === cb) continue;
    const w = edgeW[e];
    if (ca >= L) upperMat[(ca - L) * C + cb] += w;
    if (cb >= L) upperMat[(cb - L) * C + ca] += w;
  }

  if (bicliques.length > 0) {
    const stA = new Int32Array(C).fill(-1);
    const smA = new Float64Array(C);
    const lsA = new Int32Array(C);
    const stB = new Int32Array(C).fill(-1);
    const smB = new Float64Array(C);
    const lsB = new Int32Array(C);
    for (let bIdx = 0; bIdx < bicliques.length; bIdx++) {
      const bc = bicliques[bIdx];
      let nA = 0;
      let hasUpperA = false;
      for (let i = 0; i < bc.racksA.length; i++) {
        const c = chunkOfRack[bc.racksA[i]];
        if (c < 0) continue;
        if (c >= L) hasUpperA = true;
        if (stA[c] !== bIdx) {
          stA[c] = bIdx;
          smA[c] = bc.multA[i];
          lsA[nA++] = c;
        } else {
          smA[c] += bc.multA[i];
        }
      }
      if (nA === 0) continue;
      let nB = 0;
      let hasUpperB = false;
      for (let j = 0; j < bc.racksB.length; j++) {
        const c = chunkOfRack[bc.racksB[j]];
        if (c < 0) continue;
        if (c >= L) hasUpperB = true;
        if (stB[c] !== bIdx) {
          stB[c] = bIdx;
          smB[c] = bc.multB[j];
          lsB[nB++] = c;
        } else {
          smB[c] += bc.multB[j];
        }
      }
      if (nB === 0 || (!hasUpperA && !hasUpperB)) continue;
      for (let ia = 0; ia < nA; ia++) {
        const ca = lsA[ia];
        const wa = smA[ca] * bc.unitWeight;
        for (let ib = 0; ib < nB; ib++) {
          const cb = lsB[ib];
          if (ca === cb) continue;
          const w = wa * smB[cb];
          if (ca >= L) upperMat[(ca - L) * C + cb] += w;
          if (cb >= L) upperMat[(cb - L) * C + ca] += w;
        }
      }
    }
  }

  return upperMat;
}

function buildContiguousColoRowArray(
  rowsPerColo: number,
  lowerUnitsInColo: readonly LowerStampUnit[],
  upperTemplatesInColo: readonly CompiledRowTemplate[],
): (CompiledRowTemplate | undefined)[] {
  const rowAssignment = new Array<CompiledRowTemplate | undefined>(rowsPerColo).fill(undefined);
  const nUpper = upperTemplatesInColo.length;
  let nLowerRows = 0;
  for (let i = 0; i < lowerUnitsInColo.length; i++) nLowerRows += lowerUnitsInColo[i].templates.length;

  if (nLowerRows === 0 && nUpper === 0) return rowAssignment;

  if (nUpper === 0) {
    let cursor = 0;
    for (let u = 0; u < lowerUnitsInColo.length; u++) {
      const tpls = lowerUnitsInColo[u].templates;
      for (let t = 0; t < tpls.length && cursor < rowsPerColo; t++) {
        rowAssignment[cursor++] = tpls[t];
      }
    }
    return rowAssignment;
  }

  if (nLowerRows === 0) {
    for (let h = 0; h < nUpper && h < rowsPerColo; h++) {
      rowAssignment[h] = upperTemplatesInColo[h];
    }
    return rowAssignment;
  }

  let bestPrefixUnits = 0;
  let bestDiff = Infinity;
  let accRows = 0;
  const targetHalf = Math.floor(nLowerRows / 2);
  for (let uIdx = 0; uIdx <= lowerUnitsInColo.length; uIdx++) {
    const diff = Math.abs(accRows - targetHalf);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestPrefixUnits = uIdx;
    }
    if (uIdx < lowerUnitsInColo.length) accRows += lowerUnitsInColo[uIdx].templates.length;
  }

  let cursor = 0;
  for (let u = 0; u < bestPrefixUnits; u++) {
    const tpls = lowerUnitsInColo[u].templates;
    for (let t = 0; t < tpls.length && cursor < rowsPerColo; t++) {
      rowAssignment[cursor++] = tpls[t];
    }
  }
  for (let h = 0; h < nUpper && cursor < rowsPerColo; h++) {
    rowAssignment[cursor++] = upperTemplatesInColo[h];
  }
  for (let u = bestPrefixUnits; u < lowerUnitsInColo.length; u++) {
    const tpls = lowerUnitsInColo[u].templates;
    for (let t = 0; t < tpls.length && cursor < rowsPerColo; t++) {
      rowAssignment[cursor++] = tpls[t];
    }
  }
  return rowAssignment;
}

function buildColoRowArrayWithTargets(
  rowsPerColo: number,
  coloIdx: number,
  dcRowX: Float64Array,
  dcRowY: Float64Array,
  lowerUnitsInColo: readonly LowerStampUnit[],
  upperEntriesInColo: readonly { template: CompiledRowTemplate; targetX: number; targetY: number; weight: number }[],
): (CompiledRowTemplate | undefined)[] {
  const nUpper = upperEntriesInColo.length;
  if (nUpper === 0) return buildContiguousColoRowArray(rowsPerColo, lowerUnitsInColo, []);
  let nLowerRows = 0;
  let hasMultiRowUnit = false;
  for (let i = 0; i < lowerUnitsInColo.length; i++) {
    const len = lowerUnitsInColo[i].templates.length;
    nLowerRows += len;
    if (len >= 2) hasMultiRowUnit = true;
  }
  const nPop = Math.min(rowsPerColo, nLowerRows + nUpper);
  const rowAssignment = new Array<CompiledRowTemplate | undefined>(rowsPerColo).fill(undefined);
  if (nLowerRows === 0) {
    for (let h = 0; h < nUpper && h < rowsPerColo; h++) {
      rowAssignment[h] = upperEntriesInColo[h].template;
    }
    return rowAssignment;
  }

  const rowBase = coloIdx * rowsPerColo;
  if (!hasMultiRowUnit) {
    // Every lower unit is 1 row: claim the `nUpper` rows inside `0 .. nPop - 1` closest to each upper chunk's peer target,
    // keeping populated rows contiguous `0 .. nPop - 1` from the west end and empty rows at `nPop .. rowsPerColo - 1`.
    const claimed = new Int32Array(nPop).fill(-1);
    const priority = Array.from({ length: nUpper }, (_, idx) => idx).sort(
      (a, b) => upperEntriesInColo[b].weight - upperEntriesInColo[a].weight || a - b,
    );
    for (let p = 0; p < priority.length; p++) {
      const h = priority[p];
      const entry = upperEntriesInColo[h];
      let bestR = -1;
      let bestDist = Infinity;
      for (let r = 0; r < nPop; r++) {
        if (claimed[r] >= 0) continue;
        const d = Math.abs(dcRowX[rowBase + r] - entry.targetX) + Math.abs(dcRowY[rowBase + r] - entry.targetY);
        if (d < bestDist - EPS || (Math.abs(d - bestDist) <= EPS && (bestR < 0 || r < bestR))) {
          bestDist = d;
          bestR = r;
        }
      }
      if (bestR >= 0) claimed[bestR] = h;
    }
    // Re-order claimed slots in ascending `h` order when upper chunks share a tier/region so adjacent planes stay contiguous.
    const claimedSlots: number[] = [];
    for (let r = 0; r < nPop; r++) {
      if (claimed[r] >= 0) claimedSlots.push(r);
    }
    let uCursor = 0;
    let hCursor = 0;
    const upperSlotSet = new Uint8Array(nPop);
    for (let i = 0; i < claimedSlots.length; i++) upperSlotSet[claimedSlots[i]] = 1;
    for (let r = 0; r < nPop; r++) {
      if (upperSlotSet[r] && hCursor < nUpper) {
        rowAssignment[r] = upperEntriesInColo[hCursor++].template;
      } else if (uCursor < lowerUnitsInColo.length) {
        rowAssignment[r] = lowerUnitsInColo[uCursor++].templates[0];
      }
    }
    return rowAssignment;
  }

  // Multi-row stamps: evaluate every whole-stamp boundary `prefixUnits` in `0 .. lowerUnitsInColo.length` so no stamp splits.
  let bestPrefix = 0;
  let bestCost = Infinity;
  let accRows = 0;
  for (let uIdx = 0; uIdx <= lowerUnitsInColo.length; uIdx++) {
    if (accRows + nUpper <= nPop) {
      let cost = 0;
      for (let h = 0; h < nUpper; h++) {
        const r = accRows + h;
        const entry = upperEntriesInColo[h];
        const w = Math.max(1, entry.weight);
        cost += w * (Math.abs(dcRowX[rowBase + r] - entry.targetX) + Math.abs(dcRowY[rowBase + r] - entry.targetY));
      }
      if (cost < bestCost - EPS) {
        bestCost = cost;
        bestPrefix = uIdx;
      }
    }
    if (uIdx < lowerUnitsInColo.length) accRows += lowerUnitsInColo[uIdx].templates.length;
  }

  let cursor = 0;
  for (let u = 0; u < bestPrefix; u++) {
    const tpls = lowerUnitsInColo[u].templates;
    for (let t = 0; t < tpls.length && cursor < rowsPerColo; t++) {
      rowAssignment[cursor++] = tpls[t];
    }
  }
  for (let h = 0; h < nUpper && cursor < rowsPerColo; h++) {
    rowAssignment[cursor++] = upperEntriesInColo[h].template;
  }
  for (let u = bestPrefix; u < lowerUnitsInColo.length; u++) {
    const tpls = lowerUnitsInColo[u].templates;
    for (let t = 0; t < tpls.length && cursor < rowsPerColo; t++) {
      rowAssignment[cursor++] = tpls[t];
    }
  }
  return rowAssignment;
}

/**
 * Places lower-tier stamp units and upper-tier chunks onto the fixed `gridRows × gridCols` colo grid:
 * 1. Computes the exact minimum colo count `minNeededColos` required to fit all whole stamps and upper-tier rows
 *    within `rowsPerColo` and `coloPowerW`; returns `fits: false` without overflowing if `minNeededColos > gridRows * gridCols`.
 * 2. When `H > 0`, minimizes cross-rack cable length tier by tier via alternating exact-`L1` row-slot selection,
 *    nearest-colo stamp refill up to `coloPowerW` / `rowsPerColo`, and discrete multi-step upper-chunk move descent.
 */
function assignTemplatesAcrossColoGrid(
  lowerUnits: readonly LowerStampUnit[],
  upperChunks: readonly UpperRowChunk[],
  gridRows: number,
  gridCols: number,
  rowBlocks: number,
  rowsPerBlock: number,
  tilesPerRow: number,
  rowTileDepthMm: number,
  coloPowerW: number | undefined,
  room: { widthMm: number; depthMm: number },
  graph: RackGraph,
): FixedGridPlacementPlan {
  const coloCount = gridRows * gridCols;
  const rowsPerColo = rowBlocks * rowsPerBlock;
  const U = lowerUnits.length;
  const H = upperChunks.length;

  if (U === 0 && H === 0) {
    return {
      fits: true,
      minNeededColos: 1,
      rowTemplatesByColo: Array.from({ length: coloCount }, () =>
        new Array<CompiledRowTemplate | undefined>(rowsPerColo).fill(undefined),
      ),
      stampCountByColo: new Array<number>(coloCount).fill(0),
    };
  }

  const u0Rows = U > 0 ? lowerUnits[0].templates.length : 1;
  const u0W = U > 0 ? lowerUnits[0].totalTypicalW : 0;
  const allUniformFittingLower =
    U > 0 &&
    u0Rows <= rowsPerColo &&
    (coloPowerW === undefined || u0W <= coloPowerW + EPS) &&
    lowerUnits.every(
      (u) => u.templates.length === u0Rows && Math.abs(u.totalTypicalW - u0W) <= 1e-6,
    );

  const uniformColoLowerCap = (rUsed: number, wUsed: number): number => {
    const rowCap = Math.floor((rowsPerColo - rUsed) / u0Rows);
    if (rowCap <= 0) return 0;
    if (coloPowerW === undefined) return Math.min(U, rowCap);
    const remW = coloPowerW + EPS - wUsed;
    if (remW < u0W) return 0;
    const pwrCap = u0W > EPS ? Math.floor(remW / u0W) : U;
    return Math.min(U, rowCap, pwrCap);
  };

  const bfdOrder = U > 0 && !allUniformFittingLower
    ? Array.from({ length: U }, (_, i) => i).sort(
        (a, b) =>
          lowerUnits[b].totalTypicalW - lowerUnits[a].totalTypicalW ||
          lowerUnits[b].templates.length - lowerUnits[a].templates.length ||
          a - b,
      )
    : [];

  const packLowerSequential = (
    kColos: number,
    reservedRows: Int32Array,
    reservedW: Float64Array,
  ): number[][] | undefined => {
    const out: number[][] = Array.from({ length: kColos }, () => []);
    if (U === 0) return out;
    let c = 0;
    let curRows = reservedRows[0];
    let curW = reservedW[0];
    for (let u = 0; u < U; u++) {
      const unit = lowerUnits[u];
      const uRows = unit.templates.length;
      const uW = unit.totalTypicalW;
      while (c < kColos) {
        const fitsRows = curRows + uRows <= rowsPerColo;
        const fitsPwr = coloPowerW === undefined || curW + uW <= coloPowerW + EPS;
        if (fitsRows && fitsPwr) break;
        c += 1;
        if (c < kColos) {
          curRows = reservedRows[c];
          curW = reservedW[c];
        }
      }
      if (c >= kColos) return undefined;
      out[c].push(u);
      curRows += uRows;
      curW += uW;
    }
    return out;
  };

  const packLowerBfd = (
    kColos: number,
    reservedRows: Int32Array,
    reservedW: Float64Array,
  ): number[][] | undefined => {
    const out: number[][] = Array.from({ length: kColos }, () => []);
    if (U === 0) return out;
    const rUsed = new Int32Array(reservedRows.subarray(0, kColos));
    const wUsed = new Float64Array(reservedW.subarray(0, kColos));
    for (let idx = 0; idx < U; idx++) {
      const u = bfdOrder[idx];
      const unit = lowerUnits[u];
      const uRows = unit.templates.length;
      const uW = unit.totalTypicalW;
      let bestC = -1;
      let bestRemScore = Infinity;
      for (let c = 0; c < kColos; c++) {
        if (rUsed[c] + uRows > rowsPerColo) continue;
        if (coloPowerW !== undefined && wUsed[c] + uW > coloPowerW + EPS) continue;
        const remScore =
          coloPowerW !== undefined
            ? coloPowerW - (wUsed[c] + uW)
            : rowsPerColo - (rUsed[c] + uRows);
        if (remScore < bestRemScore - EPS) {
          bestRemScore = remScore;
          bestC = c;
        }
      }
      if (bestC < 0) return undefined;
      rUsed[bestC] += uRows;
      wUsed[bestC] += uW;
      out[bestC].push(u);
    }
    for (let c = 0; c < kColos; c++) out[c].sort((a, b) => a - b);
    return out;
  };

  const canPackLowerIntoColos = (
    kColos: number,
    reservedRows: Int32Array,
    reservedW: Float64Array,
  ): boolean => {
    if (U === 0) return true;
    if (allUniformFittingLower) {
      let sum = 0;
      for (let c = 0; c < kColos; c++) {
        sum += uniformColoLowerCap(reservedRows[c], reservedW[c]);
        if (sum >= U) return true;
      }
      return sum >= U;
    }
    return (
      packLowerSequential(kColos, reservedRows, reservedW) !== undefined ||
      packLowerBfd(kColos, reservedRows, reservedW) !== undefined
    );
  };

  let totalLowerRows = 0;
  let totalLowerW = 0;
  for (let u = 0; u < U; u++) {
    totalLowerRows += lowerUnits[u].templates.length;
    totalLowerW += lowerUnits[u].totalTypicalW;
  }
  let totalUpperW = 0;
  for (let k = 0; k < H; k++) {
    totalUpperW += upperChunks[k].template.totalTypicalW;
  }
  const totalAllRows = totalLowerRows + H;
  const totalAllW = totalLowerW + totalUpperW;

  let minLowerColos = 0;
  if (U > 0) {
    if (allUniformFittingLower) {
      const perColo = uniformColoLowerCap(0, 0);
      minLowerColos = perColo > 0 ? Math.ceil(U / perColo) : U + 1;
    } else {
      let lb = Math.max(
        1,
        Math.ceil(totalLowerRows / Math.max(1, rowsPerColo)),
        coloPowerW !== undefined && coloPowerW > 0 ? Math.ceil(Math.max(0, totalLowerW - EPS) / coloPowerW) : 1,
      );
      while (lb <= U && !canPackLowerIntoColos(lb, new Int32Array(lb), new Float64Array(lb))) {
        lb += 1;
      }
      minLowerColos = lb;
    }
  }

  const initialMinColos = Math.max(
    1,
    minLowerColos,
    Math.ceil(totalAllRows / Math.max(1, rowsPerColo)),
    coloPowerW !== undefined && coloPowerW > 0 ? Math.ceil(Math.max(0, totalAllW - EPS) / coloPowerW) : 1,
  );

  const descUpperByW = Array.from({ length: H }, (_, k) => k).sort(
    (a, b) => upperChunks[b].template.totalTypicalW - upperChunks[a].template.totalTypicalW || a - b,
  );

  const canFitInKColos = (kColos: number): boolean => {
    if (kColos <= 0) return false;
    const rUsed = new Int32Array(kColos);
    const wUsed = new Float64Array(kColos);
    if (H === 0) return canPackLowerIntoColos(kColos, rUsed, wUsed);

    if (allUniformFittingLower) {
      const baseCap = uniformColoLowerCap(0, 0);
      const cap = new Int32Array(kColos).fill(baseCap);
      let sumCap = baseCap * kColos;
      if (sumCap < U) return false;
      for (let i = 0; i < H; i++) {
        const ucW = upperChunks[descUpperByW[i]].template.totalTypicalW;
        let bestC = -1;
        let bestLoss = Infinity;
        let bestCurCap = Infinity;
        let bestRemSlack = -Infinity;
        for (let c = 0; c < kColos; c++) {
          const nextR = rUsed[c] + 1;
          const nextW = wUsed[c] + ucW;
          if (nextR > rowsPerColo) continue;
          if (coloPowerW !== undefined && nextW > coloPowerW + EPS) continue;
          const nextCap = uniformColoLowerCap(nextR, nextW);
          const loss = cap[c] - nextCap;
          if (sumCap - loss < U) continue;
          const remSlack = coloPowerW !== undefined ? coloPowerW - nextW - nextCap * u0W : rowsPerColo - nextR;
          if (
            loss < bestLoss ||
            (loss === bestLoss &&
              (cap[c] < bestCurCap || (cap[c] === bestCurCap && remSlack > bestRemSlack + EPS)))
          ) {
            bestLoss = loss;
            bestCurCap = cap[c];
            bestRemSlack = remSlack;
            bestC = c;
          }
        }
        if (bestC < 0) return false;
        rUsed[bestC] += 1;
        wUsed[bestC] += ucW;
        sumCap -= bestLoss;
        cap[bestC] -= bestLoss;
      }
      return sumCap >= U;
    }

    const coloOrder = Array.from({ length: kColos }, (_, c) => c);
    for (let i = 0; i < H; i++) {
      const ucW = upperChunks[descUpperByW[i]].template.totalTypicalW;
      coloOrder.sort((a, b) => (wUsed[a] - wUsed[b]) || (rUsed[a] - rUsed[b]) || a - b);
      let placed = false;
      for (let j = 0; j < kColos; j++) {
        const c = coloOrder[j];
        if (rUsed[c] + 1 > rowsPerColo) continue;
        if (coloPowerW !== undefined && wUsed[c] + ucW > coloPowerW + EPS) continue;
        rUsed[c] += 1;
        wUsed[c] += ucW;
        if (canPackLowerIntoColos(kColos, rUsed, wUsed)) {
          placed = true;
          break;
        }
        rUsed[c] -= 1;
        wUsed[c] -= ucW;
      }
      if (!placed) return false;
    }
    return true;
  };

  let minNeededColos = initialMinColos;
  const maxBoundColos = U + H + 1;
  while (minNeededColos < maxBoundColos && !canFitInKColos(minNeededColos)) {
    minNeededColos += 1;
  }

  if (minNeededColos > coloCount) {
    return {
      fits: false,
      minNeededColos,
      rowTemplatesByColo: [],
      stampCountByColo: [],
    };
  }

  if (H === 0) {
    const zerosR = new Int32Array(coloCount);
    const zerosW = new Float64Array(coloCount);
    const packedIndices =
      packLowerSequential(coloCount, zerosR, zerosW) ??
      packLowerBfd(coloCount, zerosR, zerosW)!;
    const lowerByColo = packedIndices.map((idxs) => idxs.map((u) => lowerUnits[u]));
    return {
      fits: true,
      minNeededColos,
      rowTemplatesByColo: lowerByColo.map((units) => buildContiguousColoRowArray(rowsPerColo, units, [])),
      stampCountByColo: lowerByColo.map((units) => units.reduce((acc, u) => acc + u.stampCount, 0)),
    };
  }

  // Precompute exact DC-plan row centers `(dcRowX, dcRowY)` for every `(colo c, row r)`.
  const pitchX = room.widthMm + COLO_CORRIDOR_MM;
  const pitchY = room.depthMm + COLO_CORRIDOR_MM;
  const blockDepthMm = Math.max(FLOOR_TILE_MM, tilesPerRow * FLOOR_TILE_MM);
  const inRoomRowX = new Float64Array(rowsPerColo);
  const inRoomRowY = new Float64Array(rowsPerColo);
  for (let r = 0; r < rowsPerColo; r++) {
    const b = Math.floor(r / rowsPerBlock);
    const col = r % rowsPerBlock;
    inRoomRowX[r] = ROOM_PAD_X_MM + AISLE_WIDTH_MM + col * (rowTileDepthMm + AISLE_WIDTH_MM) + rowTileDepthMm * 0.5;
    inRoomRowY[r] = ROOM_PAD_Y_MM + b * (blockDepthMm + CROSS_AISLE_WIDTH_MM) + blockDepthMm * 0.5;
  }

  const coloX = new Float64Array(coloCount);
  const coloY = new Float64Array(coloCount);
  const coloCenterX = new Float64Array(coloCount);
  const coloCenterY = new Float64Array(coloCount);
  const dcRowX = new Float64Array(coloCount * rowsPerColo);
  const dcRowY = new Float64Array(coloCount * rowsPerColo);
  for (let c = 0; c < coloCount; c++) {
    const cx = (c % gridCols) * pitchX;
    const cy = Math.floor(c / gridCols) * pitchY;
    coloX[c] = cx;
    coloY[c] = cy;
    coloCenterX[c] = cx + room.widthMm * 0.5;
    coloCenterY[c] = cy + room.depthMm * 0.5;
    const base = c * rowsPerColo;
    for (let r = 0; r < rowsPerColo; r++) {
      dcRowX[base + r] = cx + inRoomRowX[r];
      dcRowY[base + r] = cy + inRoomRowY[r];
    }
  }

  const ascUpperOrder = Array.from({ length: H }, (_, i) => i).sort(
    (a, b) => upperChunks[a].tier - upperChunks[b].tier || a - b,
  );
  const orderedUpper = ascUpperOrder.map((i) => upperChunks[i]);
  const lowerRacksByChunk = lowerUnits.map((u) =>
    u.templates.length === 1 ? u.templates[0].itRacks : u.templates.flatMap((t) => t.itRacks),
  );
  const upperMat = buildUpperCouplingMatrix(lowerRacksByChunk, upperChunks, ascUpperOrder, graph);

  const C = U + H;
  const distinctUpperTiers = new Set(orderedUpper.map((u) => u.tier));
  let isSymmetricLower = allUniformFittingLower && distinctUpperTiers.size === 1;
  if (isSymmetricLower && upperMat && U >= 2) {
    for (let k = 0; k < H && isSymmetricLower; k++) {
      const w0 = upperMat[k * C];
      for (let u = 1; u < U; u++) {
        if (Math.abs(upperMat[k * C + u] - w0) > 1e-5) {
          isSymmetricLower = false;
          break;
        }
      }
    }
  }

  // Fast exact-L1 alternating + multi-step coordinate descent for uniform symmetric pod fabrics (1-row or multi-row stamps).
  if (isSymmetricLower && coloCount <= 256 && H <= 512) {
    const ucWs = new Float64Array(H);
    const ucCables = new Float64Array(H);
    for (let k = 0; k < H; k++) {
      ucWs[k] = orderedUpper[k].template.totalTypicalW;
      let sumW = 0;
      if (upperMat) {
        for (let u = 0; u < U; u++) sumW += upperMat[k * C + u];
      }
      ucCables[k] = sumW > 0 ? sumW : Math.max(1, orderedUpper[k].template.itRacks.length);
    }

    // Prefix mean X and Y for `cnt = 1 .. rowsPerColo` populated rows in any unshared colo `c`.
    const prefixMeanInRoomX = new Float64Array(rowsPerColo + 1);
    const prefixMeanInRoomY = new Float64Array(rowsPerColo + 1);
    {
      let sx = 0;
      let sy = 0;
      for (let cnt = 1; cnt <= rowsPerColo; cnt++) {
        sx += inRoomRowX[cnt - 1];
        sy += inRoomRowY[cnt - 1];
        prefixMeanInRoomX[cnt] = sx / cnt;
        prefixMeanInRoomY[cnt] = sy / cnt;
      }
    }

    const gridCx = (coloCenterX[0] + coloCenterX[coloCount - 1]) * 0.5;
    const gridCy = (coloCenterY[0] + coloCenterY[coloCount - 1]) * 0.5;

    interface SymEval {
      readonly rowObj: number;
      readonly suCounts: Int32Array;
      readonly upperCounts: Int32Array;
      readonly upperSlotMask: Uint8Array;
    }

    // Sort upper chunks descending by power (`descOrder[0 .. H-1]` heaviest first, `descOrder[H-1]` lightest tail).
    // Assign heaviest chunks to the most-central active colos first, swapping in the lightest remaining chunk whenever
    // a heavy chunk would cost an extra lower-stamp unit (or exceed `coloPowerW`) that the light chunk avoids!
    const descOrder = Array.from({ length: H }, (_, k) => k).sort(
      (a, b) => orderedUpper[b].template.totalTypicalW - orderedUpper[a].template.totalTypicalW || a - b,
    );
    const ucWsDesc = new Float64Array(H);
    for (let i = 0; i < H; i++) ucWsDesc[i] = orderedUpper[descOrder[i]].template.totalTypicalW;

    const baseCap0 = uniformColoLowerCap(0, 0);
    const estSuRows0 = Math.max(1, Math.min(rowsPerColo, baseCap0 * u0Rows));
    const popGridCx = (coloX[0] + coloX[coloCount - 1]) * 0.5 + prefixMeanInRoomX[estSuRows0];
    const popGridCy = (coloY[0] + coloY[coloCount - 1]) * 0.5 + prefixMeanInRoomY[estSuRows0];
    const centralColos = Array.from({ length: coloCount }, (_, c) => c).sort((a, b) => {
      const da =
        Math.abs(coloX[a] + prefixMeanInRoomX[estSuRows0] - popGridCx) +
        Math.abs(coloY[a] + prefixMeanInRoomY[estSuRows0] - popGridCy);
      const db =
        Math.abs(coloX[b] + prefixMeanInRoomX[estSuRows0] - popGridCx) +
        Math.abs(coloY[b] + prefixMeanInRoomY[estSuRows0] - popGridCy);
      return da - db || a - b;
    });

    const coloColOf = new Int32Array(coloCount);
    const coloRowOf = new Int32Array(coloCount);
    for (let c = 0; c < coloCount; c++) {
      coloColOf[c] = c % gridCols;
      coloRowOf[c] = (c / gridCols) | 0;
    }

    const computeColoUpperW = (
      upperCounts: Int32Array,
      outW: Float64Array,
      outChunksFlat: Int32Array,
      outChunkStart: Int32Array,
    ): boolean => {
      let sumCnt = 0;
      for (let c = 0; c < coloCount; c++) {
        const cnt = upperCounts[c];
        if (cnt < 0 || cnt > rowsPerColo) return false;
        outW[c] = 0;
        sumCnt += cnt;
      }
      if (sumCnt !== H) return false;
      let hi = 0;
      let lo = H - 1;
      let writeOff = 0;
      for (let idx = 0; idx < coloCount; idx++) {
        const c = centralColos[idx];
        const cnt = upperCounts[c];
        outChunkStart[c] = writeOff;
        if (cnt === 0) continue;
        let wAcc = 0;
        for (let r = 1; r <= cnt; r++) {
          const heavyW = ucWsDesc[hi];
          const lightW = ucWsDesc[lo];
          let takeLight = false;
          if (hi < lo && heavyW > lightW + EPS) {
            const remSlots = cnt - r;
            // Optimistic remaining weight if we take `heavyW` now vs `lightW`:
            const minRestHeavy = remSlots * lightW;
            const overPwr = coloPowerW !== undefined && wAcc + heavyW + minRestHeavy > coloPowerW + EPS;
            const capWithHeavy = overPwr ? -1 : uniformColoLowerCap(cnt, wAcc + heavyW + minRestHeavy);
            const capWithLight =
              coloPowerW !== undefined && wAcc + (remSlots + 1) * lightW > coloPowerW + EPS
                ? -1
                : uniformColoLowerCap(cnt, wAcc + (remSlots + 1) * lightW);
            if (capWithLight > capWithHeavy) takeLight = true;
          }
          if (takeLight) {
            wAcc += lightW;
            outChunksFlat[writeOff + r - 1] = descOrder[lo];
            lo -= 1;
          } else {
            wAcc += heavyW;
            outChunksFlat[writeOff + r - 1] = descOrder[hi];
            hi += 1;
          }
        }
        for (let i = 1; i < cnt; i++) {
          const val = outChunksFlat[writeOff + i];
          let j = i - 1;
          while (j >= 0 && outChunksFlat[writeOff + j] > val) {
            outChunksFlat[writeOff + j + 1] = outChunksFlat[writeOff + j];
            j -= 1;
          }
          outChunksFlat[writeOff + j + 1] = val;
        }
        writeOff += cnt;
        outW[c] = wAcc;
      }
      return true;
    };

    const totalXSlots = gridCols * rowsPerBlock;
    const totalYSlots = gridRows * rowBlocks;
    const gridXCoords = new Float64Array(totalXSlots);
    for (let gCol = 0; gCol < gridCols; gCol++) {
      const xBase = gCol * pitchX;
      const off = gCol * rowsPerBlock;
      for (let col = 0; col < rowsPerBlock; col++) {
        gridXCoords[off + col] = xBase + inRoomRowX[col];
      }
    }
    const roomsDisjoint =
      inRoomRowX[rowsPerBlock - 1] <= pitchX && inRoomRowY[(rowBlocks - 1) * rowsPerBlock] <= pitchY;

    const wScratch = new Float64Array(coloCount);
    const chunksFlatScratch = new Int32Array(H);
    const chunkStartScratch = new Int32Array(coloCount);
    const capScratch = new Int32Array(coloCount);
    const suCountsScratch = new Int32Array(coloCount);
    const upperSlotMaskScratch = new Uint8Array(coloCount * rowsPerColo);
    const suRepX = new Float64Array(coloCount);
    const suRepY = new Float64Array(coloCount);
    const upperRowX = new Float64Array(H);
    const upperRowY = new Float64Array(H);
    const upperRowColo = new Int32Array(H);
    const upperRowXSlot = new Int32Array(H);
    const upperRowYSlot = new Int32Array(H);
    const upperRowW = new Float64Array(H);
    const colCostXGrid = new Float64Array(totalXSlots);
    const blkCostYGrid = new Float64Array(rowBlocks);
    const colSuWeight = new Float64Array(gridCols);
    const colSuWeightedX = new Float64Array(gridCols);
    const rowSuWeight = new Float64Array(gridRows);
    const rowSuWeightedY = new Float64Array(gridRows);
    const maxColsInGridCol = new Int32Array(gridCols);
    const maxBlksInGridRow = new Int32Array(gridRows);
    const scoresScratch = new Float64Array(rowsPerColo);
    const prefScoreScratch = new Float64Array(rowsPerColo + 1);
    const rowOrderScratch = new Int32Array(rowsPerColo);
    const coloCostScratch = new Float64Array(coloCount);
    const coloOrderScratch = new Int32Array(coloCount);
    const wUnitByXSlot = new Float64Array(totalXSlots);
    const wUnitByYSlot = new Float64Array(totalYSlots);
    const histCol = new Int32Array(rowsPerBlock);
    const histBlk = new Int32Array(rowBlocks);

    const sortColosByKeyAsc = (keys: Float64Array, outOrder: Int32Array) => {
      for (let i = 0; i < coloCount; i++) outOrder[i] = i;
      for (let i = 1; i < coloCount; i++) {
        const cid = outOrder[i];
        const kv = keys[cid];
        let j = i - 1;
        while (j >= 0) {
          const prevId = outOrder[j];
          const pv = keys[prevId];
          if (pv < kv || (pv === kv && prevId < cid)) break;
          outOrder[j + 1] = prevId;
          j -= 1;
        }
        outOrder[j + 1] = cid;
      }
    };

    const invTotalLowerRows = 1 / Math.max(1, U * u0Rows);

    const evalSymmetricCounts = (upperCounts: Int32Array, minToBeat: number): SymEval | undefined => {
      if (!computeColoUpperW(upperCounts, wScratch, chunksFlatScratch, chunkStartScratch)) return undefined;
      let sumCap = 0;
      for (let c = 0; c < coloCount; c++) {
        const cnt = upperCounts[c];
        const w = wScratch[c];
        if (coloPowerW !== undefined && w > coloPowerW + EPS) return undefined;
        const capC = uniformColoLowerCap(cnt, w);
        capScratch[c] = capC;
        sumCap += capC;
      }
      if (sumCap < U) return undefined;

      if (sumCap === U) {
        suCountsScratch.set(capScratch);
      } else {
        suCountsScratch.fill(0);
        for (let c = 0; c < coloCount; c++) {
          const cntC = Math.max(1, capScratch[c] * u0Rows + upperCounts[c]);
          coloCostScratch[c] =
            Math.abs(coloX[c] + prefixMeanInRoomX[cntC] - gridCx) +
            Math.abs(coloY[c] + prefixMeanInRoomY[cntC] - gridCy);
        }
        sortColosByKeyAsc(coloCostScratch, coloOrderScratch);
        let rem = U;
        for (let i = 0; i < coloCount && rem > 0; i++) {
          const c = coloOrderScratch[i];
          const take = Math.min(rem, capScratch[c]);
          suCountsScratch[c] = take;
          rem -= take;
        }
      }

      const refreshCentroids = (useMask: boolean) => {
        for (let c = 0; c < coloCount; c++) {
          const nSu = suCountsScratch[c];
          if (nSu === 0) continue;
          const nLowerRows = nSu * u0Rows;
          if (!useMask || upperCounts[c] === 0) {
            suRepX[c] = coloX[c] + prefixMeanInRoomX[nLowerRows];
            suRepY[c] = coloY[c] + prefixMeanInRoomY[nLowerRows];
            continue;
          }
          const nPop = nLowerRows + upperCounts[c];
          const base = c * rowsPerColo;
          let mx = 0;
          let my = 0;
          let seen = 0;
          for (let r = 0; r < nPop; r++) {
            if (upperSlotMaskScratch[base + r]) continue;
            mx += dcRowX[base + r];
            my += dcRowY[base + r];
            seen += 1;
            if (seen === nLowerRows) break;
          }
          suRepX[c] = mx / Math.max(1, seen);
          suRepY[c] = my / Math.max(1, seen);
        }
      };

      const activeSuColos = new Int32Array(coloCount);
      let nActiveSu = 0;
      let totalSuW = 0;
      let totalSuWX = 0;
      let totalSuWY = 0;

      const selectUpperRowSlots = () => {
        upperSlotMaskScratch.fill(0);

        colSuWeight.fill(0);
        colSuWeightedX.fill(0);
        rowSuWeight.fill(0);
        rowSuWeightedY.fill(0);
        maxColsInGridCol.fill(0);
        maxBlksInGridRow.fill(0);
        nActiveSu = 0;
        totalSuW = 0;
        totalSuWX = 0;
        totalSuWY = 0;

        for (let c = 0; c < coloCount; c++) {
          const gCol = coloColOf[c];
          const gRow = coloRowOf[c];
          const sw = suCountsScratch[c];
          if (sw > 0) {
            activeSuColos[nActiveSu++] = c;
            const wx = sw * suRepX[c];
            const wy = sw * suRepY[c];
            colSuWeight[gCol] += sw;
            colSuWeightedX[gCol] += wx;
            rowSuWeight[gRow] += sw;
            rowSuWeightedY[gRow] += wy;
            totalSuW += sw;
            totalSuWX += wx;
            totalSuWY += wy;
          }
          const nUp = upperCounts[c];
          if (nUp > 0) {
            const nPop = sw * u0Rows + nUp;
            const nc = nPop < rowsPerBlock ? nPop : rowsPerBlock;
            const nb = Math.min(rowBlocks, Math.ceil(nPop / rowsPerBlock));
            if (nc > maxColsInGridCol[gCol]) maxColsInGridCol[gCol] = nc;
            if (nb > maxBlksInGridRow[gRow]) maxBlksInGridRow[gRow] = nb;
          }
        }

        for (let gCol = 0; gCol < gridCols; gCol++) {
          const nc = maxColsInGridCol[gCol];
          if (nc === 0) continue;
          const outOff = gCol * rowsPerBlock;
          for (let col = 0; col < nc; col++) {
            const rx = gridXCoords[outOff + col];
            let cx = 0;
            for (let i = 0; i < nActiveSu; i++) {
              const sc = activeSuColos[i];
              cx += suCountsScratch[sc] * Math.abs(rx - suRepX[sc]);
            }
            colCostXGrid[outOff + col] = cx;
          }
        }

        let uIdx = 0;
        for (let c = 0; c < coloCount; c++) {
          const nUp = upperCounts[c];
          if (nUp === 0) continue;
          const nSu = suCountsScratch[c];
          const nPop = nSu * u0Rows + nUp;
          const base = c * rowsPerColo;
          const xOff = coloColOf[c] * rowsPerBlock;
          const yOff = coloRowOf[c] * rowBlocks;
          const sameColoExtra = nSu * AISLE_WIDTH_MM;
          const nBlksUsed = Math.min(rowBlocks, Math.ceil(nPop / rowsPerBlock));
          for (let blk = 0; blk < nBlksUsed; blk++) {
            const ry = dcRowY[base + blk * rowsPerBlock];
            let cy = sameColoExtra;
            for (let i = 0; i < nActiveSu; i++) {
              const sc = activeSuColos[i];
              cy += suCountsScratch[sc] * Math.abs(ry - suRepY[sc]);
            }
            blkCostYGrid[blk] = cy;
          }
          const chunkOff = chunkStartScratch[c];

          if (u0Rows === 1 || nSu === 0) {
            for (let r = 0; r < nPop; r++) {
              scoresScratch[r] = colCostXGrid[xOff + (r % rowsPerBlock)] + blkCostYGrid[(r / rowsPerBlock) | 0];
              rowOrderScratch[r] = r;
            }
            for (let i = 1; i < nPop; i++) {
              const rid = rowOrderScratch[i];
              const sv = scoresScratch[rid];
              let j = i - 1;
              while (j >= 0) {
                const pid = rowOrderScratch[j];
                const pv = scoresScratch[pid];
                if (pv < sv || (pv === sv && pid < rid)) break;
                rowOrderScratch[j + 1] = pid;
                j -= 1;
              }
              rowOrderScratch[j + 1] = rid;
            }
            for (let i = 1; i < nUp; i++) {
              const rid = rowOrderScratch[i];
              let j = i - 1;
              while (j >= 0 && rowOrderScratch[j] > rid) {
                rowOrderScratch[j + 1] = rowOrderScratch[j];
                j -= 1;
              }
              rowOrderScratch[j + 1] = rid;
            }
            for (let j = 0; j < nUp; j++) {
              const r = rowOrderScratch[j];
              const xs = xOff + (r % rowsPerBlock);
              const ys = yOff + ((r / rowsPerBlock) | 0);
              const w = ucCables[chunksFlatScratch[chunkOff + j]];
              upperSlotMaskScratch[base + r] = 1;
              upperRowX[uIdx] = dcRowX[base + r];
              upperRowY[uIdx] = dcRowY[base + r];
              upperRowColo[uIdx] = c;
              upperRowXSlot[uIdx] = xs;
              upperRowYSlot[uIdx] = ys;
              upperRowW[uIdx] = w;
              uIdx += 1;
            }
          } else {
            // Whole-stamp boundary `p ∈ {0 .. nSu}`: upper rows occupy `p * u0Rows .. p * u0Rows + nUp - 1`.
            prefScoreScratch[0] = 0;
            for (let r = 0; r < nPop; r++) {
              prefScoreScratch[r + 1] =
                prefScoreScratch[r] + colCostXGrid[xOff + (r % rowsPerBlock)] + blkCostYGrid[(r / rowsPerBlock) | 0];
            }
            let bestStart = 0;
            let bestSum = Infinity;
            for (let p = 0; p <= nSu; p++) {
              const rStart = p * u0Rows;
              const sum = prefScoreScratch[rStart + nUp] - prefScoreScratch[rStart];
              if (sum < bestSum - EPS) {
                bestSum = sum;
                bestStart = rStart;
              }
            }
            for (let j = 0; j < nUp; j++) {
              const r = bestStart + j;
              const xs = xOff + (r % rowsPerBlock);
              const ys = yOff + ((r / rowsPerBlock) | 0);
              const w = ucCables[chunksFlatScratch[chunkOff + j]];
              upperSlotMaskScratch[base + r] = 1;
              upperRowX[uIdx] = dcRowX[base + r];
              upperRowY[uIdx] = dcRowY[base + r];
              upperRowColo[uIdx] = c;
              upperRowXSlot[uIdx] = xs;
              upperRowYSlot[uIdx] = ys;
              upperRowW[uIdx] = w;
              uIdx += 1;
            }
          }
        }
      };

      const refillIters = sumCap === U ? 0 : 3;
      for (let iter = 0; iter < refillIters; iter++) {
        refreshCentroids(iter > 0);
        selectUpperRowSlots();

        for (let c = 0; c < coloCount; c++) {
          if (capScratch[c] === 0) {
            coloCostScratch[c] = Infinity;
            continue;
          }
          let mx: number;
          let my: number;
          const capRows = capScratch[c] * u0Rows;
          if (upperCounts[c] === 0) {
            mx = coloX[c] + prefixMeanInRoomX[capRows];
            my = coloY[c] + prefixMeanInRoomY[capRows];
          } else {
            const nPop = capRows + upperCounts[c];
            const base = c * rowsPerColo;
            let sx = 0;
            let sy = 0;
            let cnt = 0;
            const hasFullMask = suCountsScratch[c] === capScratch[c];
            for (let r = 0; r < nPop; r++) {
              if (hasFullMask && upperSlotMaskScratch[base + r]) continue;
              sx += dcRowX[base + r];
              sy += dcRowY[base + r];
              cnt += 1;
            }
            mx = sx / Math.max(1, cnt);
            my = sy / Math.max(1, cnt);
          }
          let sumD = 0;
          for (let k = 0; k < H; k++) {
            sumD +=
              upperRowW[k] *
              (Math.abs(mx - upperRowX[k]) + Math.abs(my - upperRowY[k]) + (upperRowColo[k] === c ? AISLE_WIDTH_MM : 0));
          }
          coloCostScratch[c] = sumD;
        }

        sortColosByKeyAsc(coloCostScratch, coloOrderScratch);
        suCountsScratch.fill(0);
        let rem = U;
        for (let i = 0; i < coloCount && rem > 0; i++) {
          const c = coloOrderScratch[i];
          const take = Math.min(rem, capScratch[c]);
          suCountsScratch[c] = take;
          rem -= take;
        }
      }

      refreshCentroids(false);
      selectUpperRowSlots();
      refreshCentroids(true);
      selectUpperRowSlots();

      // Exact row-to-row L1 objective across all `U` stamps and `H` upper rows:
      // Separates additively into exact column X-distances, exact block Y-distances, and same-colo aisle slack.
      let rowObj = 0;
      if (roomsDisjoint) {
        wUnitByXSlot.fill(0);
        wUnitByYSlot.fill(0);

        for (let k = 0; k < H; k++) {
          const uc = upperRowColo[k];
          const wUnit = upperRowW[k] * invTotalLowerRows;
          wUnitByXSlot[upperRowXSlot[k]] += wUnit;
          wUnitByYSlot[upperRowYSlot[k]] += wUnit;
          rowObj += wUnit * (suCountsScratch[uc] * u0Rows * AISLE_WIDTH_MM);
        }

        let leftW = 0;
        let leftWX = 0;
        for (let uCol = 0; uCol < gridCols; uCol++) {
          const nc = maxColsInGridCol[uCol];
          const curColW = colSuWeight[uCol];
          const curColWX = colSuWeightedX[uCol];
          if (nc > 0) {
            const rightW = totalSuW - leftW - curColW;
            const rightWX = totalSuWX - leftWX - curColWX;
            const slope = leftW - rightW;
            const intercept = rightWX - leftWX;
            const xBase = uCol * pitchX;
            const xOff = uCol * rowsPerBlock;

            histCol.fill(0);
            for (let gRow = 0; gRow < gridRows; gRow++) {
              const sc = gRow * gridCols + uCol;
              const nSu = suCountsScratch[sc];
              if (nSu === 0) continue;
              const nUpSc = upperCounts[sc];
              const nLowerSc = nSu * u0Rows;
              if (nUpSc === 0) {
                const full = (nLowerSc / rowsPerBlock) | 0;
                const rem = nLowerSc % rowsPerBlock;
                for (let col = 0; col < rowsPerBlock; col++) {
                  histCol[col] += col < rem ? full + 1 : full;
                }
              } else {
                const nPopSc = nLowerSc + nUpSc;
                const baseSc = sc * rowsPerColo;
                for (let r = 0; r < nPopSc; r++) {
                  if (!upperSlotMaskScratch[baseSc + r]) histCol[r % rowsPerBlock] += 1;
                }
              }
            }

            let totHist = 0;
            let totHistX = 0;
            for (let col = 0; col < rowsPerBlock; col++) {
              const hc = histCol[col];
              totHist += hc;
              totHistX += hc * inRoomRowX[col];
            }

            let prefHist = 0;
            let prefHistX = 0;
            for (let col = 0; col < nc; col++) {
              const x = inRoomRowX[col];
              const hc = histCol[col];
              const wSlot = wUnitByXSlot[xOff + col];
              if (wSlot > 0) {
                const rightHist = totHist - prefHist - hc;
                const rightHistX = totHistX - prefHistX - hc * x;
                const sameColDist = prefHist * x - prefHistX + (rightHistX - rightHist * x);
                const offColDist = u0Rows * (slope * (xBase + x) + intercept);
                rowObj += wSlot * (offColDist + sameColDist);
              }
              prefHist += hc;
              prefHistX += hc * x;
            }
          }
          leftW += curColW;
          leftWX += curColWX;
        }

        let aboveW = 0;
        let aboveWY = 0;
        for (let uRow = 0; uRow < gridRows; uRow++) {
          const nb = maxBlksInGridRow[uRow];
          const curRowW = rowSuWeight[uRow];
          const curRowWY = rowSuWeightedY[uRow];
          if (nb > 0) {
            const belowW = totalSuW - aboveW - curRowW;
            const belowWY = totalSuWY - aboveWY - curRowWY;
            const slope = aboveW - belowW;
            const intercept = belowWY - aboveWY;
            const yBase = uRow * pitchY;
            const yOff = uRow * rowBlocks;
            const rowStart = uRow * gridCols;

            histBlk.fill(0);
            for (let gCol = 0; gCol < gridCols; gCol++) {
              const sc = rowStart + gCol;
              const nSu = suCountsScratch[sc];
              if (nSu === 0) continue;
              const nUpSc = upperCounts[sc];
              const nLowerSc = nSu * u0Rows;
              if (nUpSc === 0) {
                let remR = nLowerSc;
                for (let blk = 0; blk < rowBlocks && remR > 0; blk++) {
                  const take = remR < rowsPerBlock ? remR : rowsPerBlock;
                  histBlk[blk] += take;
                  remR -= take;
                }
              } else {
                const nPopSc = nLowerSc + nUpSc;
                const baseSc = sc * rowsPerColo;
                for (let r = 0; r < nPopSc; r++) {
                  if (!upperSlotMaskScratch[baseSc + r]) histBlk[(r / rowsPerBlock) | 0] += 1;
                }
              }
            }

            let totBlkHist = 0;
            let totBlkHistY = 0;
            for (let blk = 0; blk < rowBlocks; blk++) {
              const hb = histBlk[blk];
              totBlkHist += hb;
              totBlkHistY += hb * inRoomRowY[blk * rowsPerBlock];
            }

            let prefBlkHist = 0;
            let prefBlkHistY = 0;
            for (let blk = 0; blk < nb; blk++) {
              const y = inRoomRowY[blk * rowsPerBlock];
              const hb = histBlk[blk];
              const wSlot = wUnitByYSlot[yOff + blk];
              if (wSlot > 0) {
                const belowHist = totBlkHist - prefBlkHist - hb;
                const belowHistY = totBlkHistY - prefBlkHistY - hb * y;
                const sameRowDist = prefBlkHist * y - prefBlkHistY + (belowHistY - belowHist * y);
                const offRowDist = u0Rows * (slope * (yBase + y) + intercept);
                rowObj += wSlot * (offRowDist + sameRowDist);
              }
              prefBlkHist += hb;
              prefBlkHistY += hb * y;
            }
          }
          aboveW += curRowW;
          aboveWY += curRowWY;
        }
      } else {
        for (let k = 0; k < H; k++) {
          const ux = upperRowX[k];
          const uy = upperRowY[k];
          const uc = upperRowColo[k];
          const uCol = coloColOf[uc];
          const uRow = coloRowOf[uc];
          const wUnit = upperRowW[k] * invTotalLowerRows;
          let sumDist = 0;
          for (let sc = 0; sc < coloCount; sc++) {
            const nSu = suCountsScratch[sc];
            if (nSu === 0) continue;
            const nLowerRows = nSu * u0Rows;
            const diffCol = coloColOf[sc] !== uCol;
            const diffRow = coloRowOf[sc] !== uRow;
            if (diffCol && diffRow) {
              sumDist += nLowerRows * (Math.abs(ux - suRepX[sc]) + Math.abs(uy - suRepY[sc]));
            } else {
              const nPop = nLowerRows + upperCounts[sc];
              const base = sc * rowsPerColo;
              if (diffCol) {
                sumDist += nLowerRows * Math.abs(ux - suRepX[sc]);
                for (let r = 0; r < nPop; r++) {
                  if (!upperSlotMaskScratch[base + r]) sumDist += Math.abs(uy - dcRowY[base + r]);
                }
              } else if (diffRow) {
                sumDist += nLowerRows * Math.abs(uy - suRepY[sc]);
                for (let r = 0; r < nPop; r++) {
                  if (!upperSlotMaskScratch[base + r]) sumDist += Math.abs(ux - dcRowX[base + r]);
                }
              } else {
                sumDist += nLowerRows * AISLE_WIDTH_MM;
                for (let r = 0; r < nPop; r++) {
                  if (!upperSlotMaskScratch[base + r]) {
                    sumDist += Math.abs(ux - dcRowX[base + r]) + Math.abs(uy - dcRowY[base + r]);
                  }
                }
              }
            }
          }
          rowObj += wUnit * sumDist;
        }
      }

      if (rowObj >= minToBeat - 1e-3) return undefined;

      return {
        rowObj,
        suCounts: new Int32Array(suCountsScratch),
        upperCounts: new Int32Array(upperCounts),
        upperSlotMask: new Uint8Array(upperSlotMaskScratch),
      };
    };

    const buildGreedySeed = (maxPerColo: number, zeroLossFirst: boolean): Int32Array | undefined => {
      const counts = new Int32Array(coloCount);
      const wUsed = new Float64Array(coloCount);
      const cap = new Int32Array(coloCount).fill(baseCap0);
      let sumCap = baseCap0 * coloCount;
      for (let k = 0; k < H; k++) {
        const w = ucWs[k];
        let placed = false;
        const passes = zeroLossFirst ? 3 : 2;
        for (let pass = 0; pass < passes && !placed; pass++) {
          const limit = pass < passes - 1 ? maxPerColo : rowsPerColo;
          const requireZeroLoss = zeroLossFirst && pass === 0;
          for (let i = 0; i < coloCount; i++) {
            const c = centralColos[i];
            if (counts[c] + 1 > limit) continue;
            if (coloPowerW !== undefined && wUsed[c] + w > coloPowerW + EPS) continue;
            const nextCap = uniformColoLowerCap(counts[c] + 1, wUsed[c] + w);
            if (requireZeroLoss && nextCap < cap[c]) continue;
            if (sumCap - cap[c] + nextCap < U) continue;
            counts[c] += 1;
            wUsed[c] += w;
            sumCap = sumCap - cap[c] + nextCap;
            cap[c] = nextCap;
            placed = true;
            break;
          }
        }
        if (!placed) return undefined;
      }
      return counts;
    };

    let bestSym: SymEval | undefined;
    const tryCounts = (counts: Int32Array | undefined) => {
      if (!counts) return;
      const ev = evalSymmetricCounts(counts, bestSym ? bestSym.rowObj : Infinity);
      if (ev) {
        bestSym = ev;
      }
    };

    tryCounts(buildGreedySeed(rowsPerColo, false));
    tryCounts(buildGreedySeed(rowsPerColo, true));
    if (coloCount >= 2) tryCounts(buildGreedySeed(Math.max(1, Math.ceil(H / Math.min(4, coloCount))), false));
    if (coloCount >= 2) tryCounts(buildGreedySeed(Math.max(1, Math.ceil(H / 2)), false));

    if (bestSym) {
      let nonZeroColos = 0;
      for (let c = 0; c < coloCount; c++) if (bestSym.upperCounts[c] > 0) nonZeroColos += 1;
      const candColos = centralColos.slice(0, Math.min(coloCount, Math.max(12, nonZeroColos + 6)));
      const maxUcW = Math.max(1, ...ucWs);
      const stepForSu = u0W > EPS ? Math.max(1, Math.round(u0W / maxUcW)) : 1;
      const stepSet = [...new Set([stepForSu + 1, stepForSu, 4, 2, 1].filter((s) => s >= 1 && s <= H))].sort(
        (a, b) => b - a,
      );

      const cur = new Int32Array(bestSym.upperCounts);
      const maxUcW0 = ucWs[0];
      let improved = true;
      let guard = 0;
      while (improved && guard < 5) {
        improved = false;
        guard += 1;
        for (let si = 0; si < stepSet.length; si++) {
          const step = stepSet[si];
          for (let fi = 0; fi < candColos.length; fi++) {
            const cFrom = candColos[fi];
            if (cur[cFrom] < step) continue;
            const capFromBefore = uniformColoLowerCap(cur[cFrom], cur[cFrom] * maxUcW0);
            const capFromAfter = uniformColoLowerCap(cur[cFrom] - step, (cur[cFrom] - step) * maxUcW0);
            const freesSu = capFromAfter > capFromBefore;
            for (let ti = 0; ti < candColos.length; ti++) {
              if (cur[cFrom] < step) break;
              if (!freesSu && ti > fi + 4 && fi >= 8) continue;
              const cTo = candColos[ti];
              if (cFrom === cTo || cur[cTo] + step > rowsPerColo) continue;
              cur[cFrom] -= step;
              cur[cTo] += step;
              const cand = evalSymmetricCounts(cur, bestSym.rowObj);
              if (cand) {
                bestSym = cand;
                improved = true;
              } else {
                cur[cFrom] += step;
                cur[cTo] -= step;
              }
            }
          }
        }
      }

      computeColoUpperW(bestSym.upperCounts, wScratch, chunksFlatScratch, chunkStartScratch);

      const rowTemplatesByColo: (CompiledRowTemplate | undefined)[][] = new Array(coloCount);
      const stampCountByColo = new Array<number>(coloCount);
      let uCursor = 0;
      for (let c = 0; c < coloCount; c++) {
        const nSu = bestSym.suCounts[c];
        const nUp = bestSym.upperCounts[c];
        const nPop = nSu * u0Rows + nUp;
        const arr = new Array<CompiledRowTemplate | undefined>(rowsPerColo).fill(undefined);
        let stampsHere = 0;
        const base = c * rowsPerColo;
        let curUnit: LowerStampUnit | undefined;
        let curTplIdx = 0;
        let localK = 0;
        const chunkOff = chunkStartScratch[c];
        for (let r = 0; r < nPop; r++) {
          if (bestSym.upperSlotMask[base + r]) {
            arr[r] = orderedUpper[chunksFlatScratch[chunkOff + localK++]].template;
          } else {
            if (!curUnit || curTplIdx >= curUnit.templates.length) {
              curUnit = lowerUnits[uCursor++];
              curTplIdx = 0;
              stampsHere += curUnit.stampCount;
            }
            arr[r] = curUnit.templates[curTplIdx++];
          }
        }
        rowTemplatesByColo[c] = arr;
        stampCountByColo[c] = stampsHere;
      }

      return {
        fits: true,
        minNeededColos,
        rowTemplatesByColo,
        stampCountByColo,
      };
    }
  }

  // General tier-by-tier alternating L1 median + nearest-colo stamp refill + local swap/move improvement
  // (handles multi-tier upper hierarchies `t1 -> t2`, zone-localized couplings, multi-row stamps, and uneven stamp sizes).
  const chunkTier = new Int32Array(C);
  for (let k = 0; k < H; k++) chunkTier[U + k] = orderedUpper[k].tier;

  const lowerTotalW = new Float64Array(U);
  const upperTotalW = new Float64Array(H);
  if (upperMat) {
    for (let k = 0; k < H; k++) {
      let sumK = 0;
      const base = k * C;
      for (let nb = 0; nb < C; nb++) {
        const w = upperMat[base + nb];
        if (w <= 0) continue;
        sumK += w;
        if (nb < U) lowerTotalW[nb] += w;
      }
      upperTotalW[k] = sumK;
    }
  } else {
    for (let u = 0; u < U; u++) lowerTotalW[u] = Math.max(1, lowerRacksByChunk[u].length);
    for (let k = 0; k < H; k++) upperTotalW[k] = Math.max(1, orderedUpper[k].template.itRacks.length);
  }

  const gridCx = (coloCenterX[0] + coloCenterX[coloCount - 1]) * 0.5;
  const gridCy = (coloCenterY[0] + coloCenterY[coloCount - 1]) * 0.5;

  const repColoCoord = (c: number, estRows: number): [number, number] => {
    const n = Math.max(1, Math.min(rowsPerColo, estRows));
    let sx = 0;
    let sy = 0;
    const base = c * rowsPerColo;
    for (let r = 0; r < n; r++) {
      sx += dcRowX[base + r];
      sy += dcRowY[base + r];
    }
    return [sx / n, sy / n];
  };

  interface GeneralState {
    readonly lowerByColo: number[][];
    readonly upperByColo: number[][];
    readonly upperTargetX: Float64Array;
    readonly upperTargetY: Float64Array;
    readonly obj: number;
  }

  const evalGeneralState = (
    lowerByColo: number[][],
    upperByColo: number[][],
    upperTargetX: Float64Array,
    upperTargetY: Float64Array,
  ): GeneralState => {
    const chunkX = new Float64Array(C);
    const chunkY = new Float64Array(C);
    const chunkColo = new Int32Array(C);
    for (let c = 0; c < coloCount; c++) {
      const lIds = lowerByColo[c];
      const uIds = upperByColo[c];
      let nLowerR = 0;
      for (let i = 0; i < lIds.length; i++) nLowerR += lowerUnits[lIds[i]].templates.length;
      const nPop = Math.max(1, Math.min(rowsPerColo, nLowerR + uIds.length));
      const [rx, ry] = repColoCoord(c, nPop);
      for (let i = 0; i < lIds.length; i++) {
        const u = lIds[i];
        chunkX[u] = rx;
        chunkY[u] = ry;
        chunkColo[u] = c;
      }
      // Best row slot inside `0..nPop-1` for each upper chunk in `c`:
      const base = c * rowsPerColo;
      for (let j = 0; j < uIds.length; j++) {
        const k = uIds[j];
        let bestD = Infinity;
        let bx = rx;
        let by = ry;
        for (let r = 0; r < nPop; r++) {
          const d = Math.abs(dcRowX[base + r] - upperTargetX[k]) + Math.abs(dcRowY[base + r] - upperTargetY[k]);
          if (d < bestD) {
            bestD = d;
            bx = dcRowX[base + r];
            by = dcRowY[base + r];
          }
        }
        chunkX[U + k] = bx;
        chunkY[U + k] = by;
        chunkColo[U + k] = c;
      }
    }

    let obj = 0;
    if (upperMat) {
      for (let k = 0; k < H; k++) {
        const ux = chunkX[U + k];
        const uy = chunkY[U + k];
        const uc = chunkColo[U + k];
        const base = k * C;
        for (let nb = 0; nb < U + k; nb++) {
          const w = upperMat[base + nb];
          if (w <= 0) continue;
          const factor = nb >= U ? 0.5 : 1;
          obj +=
            factor *
            w *
            (Math.abs(ux - chunkX[nb]) + Math.abs(uy - chunkY[nb]) + (uc === chunkColo[nb] ? AISLE_WIDTH_MM : 0));
        }
      }
    }
    return { lowerByColo, upperByColo, upperTargetX, upperTargetY, obj };
  };

  const refillLowerGivenUpper = (
    rReserved: Int32Array,
    wReserved: Float64Array,
    upperX: Float64Array,
    upperY: Float64Array,
    upperColo: Int32Array,
  ): number[][] | undefined => {
    if (U === 0) return Array.from({ length: coloCount }, () => []);

    const unitCostInColo = (u: number, c: number, estPopRows: number): number => {
      const [rx, ry] = repColoCoord(c, estPopRows);
      if (!upperMat) {
        return Math.abs(rx - gridCx) + Math.abs(ry - gridCy);
      }
      let sum = 0;
      let any = false;
      for (let k = 0; k < H; k++) {
        const w = upperMat[k * C + u];
        if (w <= 0) continue;
        any = true;
        sum += w * (Math.abs(rx - upperX[k]) + Math.abs(ry - upperY[k]) + (upperColo[k] === c ? AISLE_WIDTH_MM : 0));
      }
      return any ? sum : Math.abs(rx - gridCx) + Math.abs(ry - gridCy);
    };

    if (allUniformFittingLower) {
      const cap = new Int32Array(coloCount);
      let sumCap = 0;
      for (let c = 0; c < coloCount; c++) {
        cap[c] = uniformColoLowerCap(rReserved[c], wReserved[c]);
        sumCap += cap[c];
      }
      if (sumCap < U) return undefined;

      const costMat = new Float64Array(U * coloCount);
      for (let c = 0; c < coloCount; c++) {
        const estRows = rReserved[c] + cap[c] * u0Rows;
        for (let u = 0; u < U; u++) {
          costMat[u * coloCount + c] = cap[c] > 0 ? unitCostInColo(u, c, estRows) : Infinity;
        }
      }

      // Order units by regret (`secondBest - best`) descending, then `lowerTotalW` descending.
      const unitOrder = Array.from({ length: U }, (_, u) => {
        let b1 = Infinity;
        let b2 = Infinity;
        for (let c = 0; c < coloCount; c++) {
          if (cap[c] <= 0) continue;
          const v = costMat[u * coloCount + c];
          if (v < b1) {
            b2 = b1;
            b1 = v;
          } else if (v < b2) {
            b2 = v;
          }
        }
        return { u, regret: Number.isFinite(b2) ? b2 - b1 : 0 };
      }).sort((a, b) => b.regret - a.regret || lowerTotalW[b.u] - lowerTotalW[a.u] || a.u - b.u);

      const used = new Int32Array(coloCount);
      const coloOfU = new Int32Array(U);
      for (let idx = 0; idx < U; idx++) {
        const u = unitOrder[idx].u;
        let bestC = -1;
        let bestV = Infinity;
        for (let c = 0; c < coloCount; c++) {
          if (used[c] >= cap[c]) continue;
          const v = costMat[u * coloCount + c];
          if (v < bestV - EPS || (Math.abs(v - bestV) <= EPS && (bestC < 0 || c < bestC))) {
            bestV = v;
            bestC = c;
          }
        }
        if (bestC < 0) return undefined;
        used[bestC] += 1;
        coloOfU[u] = bestC;
      }

      // 1-move and 2-swap descent across colos for provable optimality on uniform units:
      let moved = true;
      let passes = 0;
      while (moved && passes < 8) {
        moved = false;
        passes += 1;
        for (let u = 0; u < U; u++) {
          const cCur = coloOfU[u];
          const curV = costMat[u * coloCount + cCur];
          for (let cAlt = 0; cAlt < coloCount; cAlt++) {
            if (cAlt === cCur || used[cAlt] >= cap[cAlt]) continue;
            const altV = costMat[u * coloCount + cAlt];
            if (altV < curV - EPS) {
              used[cCur] -= 1;
              used[cAlt] += 1;
              coloOfU[u] = cAlt;
              moved = true;
              break;
            }
          }
        }
        if (U <= 1024) {
          for (let u1 = 0; u1 < U; u1++) {
            const c1 = coloOfU[u1];
            for (let u2 = u1 + 1; u2 < U; u2++) {
              const c2 = coloOfU[u2];
              if (c1 === c2) continue;
              const before = costMat[u1 * coloCount + c1] + costMat[u2 * coloCount + c2];
              const after = costMat[u1 * coloCount + c2] + costMat[u2 * coloCount + c1];
              if (after < before - EPS) {
                coloOfU[u1] = c2;
                coloOfU[u2] = c1;
                moved = true;
              }
            }
          }
        }
      }

      const out: number[][] = Array.from({ length: coloCount }, () => []);
      for (let u = 0; u < U; u++) out[coloOfU[u]].push(u);
      return out;
    }

    // Non-uniform lower units: order by coupling density `lowerTotalW[u] / max(1, uW)` descending, guarding packability
    // of remaining units via Best-Fit Decreasing fallback.
    const rWork = new Int32Array(rReserved);
    const wWork = new Float64Array(wReserved);
    const densOrder = Array.from({ length: U }, (_, u) => u).sort(
      (a, b) =>
        lowerTotalW[b] / Math.max(1, lowerUnits[b].totalTypicalW) -
          lowerTotalW[a] / Math.max(1, lowerUnits[a].totalTypicalW) || a - b,
    );
    const placedMask = new Uint8Array(U);
    const out: number[][] = Array.from({ length: coloCount }, () => []);

    const canPackRemainingNonUniform = (): boolean => {
      const rTmp = new Int32Array(rWork);
      const wTmp = new Float64Array(wWork);
      for (let i = 0; i < U; i++) {
        const u = bfdOrder[i];
        if (placedMask[u]) continue;
        const unit = lowerUnits[u];
        const uR = unit.templates.length;
        const uW = unit.totalTypicalW;
        let bestC = -1;
        let bestRem = Infinity;
        for (let c = 0; c < coloCount; c++) {
          if (rTmp[c] + uR > rowsPerColo) continue;
          if (coloPowerW !== undefined && wTmp[c] + uW > coloPowerW + EPS) continue;
          const rem = coloPowerW !== undefined ? coloPowerW - (wTmp[c] + uW) : rowsPerColo - (rTmp[c] + uR);
          if (rem < bestRem - EPS) {
            bestRem = rem;
            bestC = c;
          }
        }
        if (bestC < 0) return false;
        rTmp[bestC] += uR;
        wTmp[bestC] += uW;
      }
      return true;
    };

    for (let idx = 0; idx < U; idx++) {
      const u = densOrder[idx];
      const unit = lowerUnits[u];
      const uR = unit.templates.length;
      const uW = unit.totalTypicalW;
      const cands = Array.from({ length: coloCount }, (_, c) => ({
        c,
        cost: unitCostInColo(u, c, rWork[c] + uR),
      })).sort((a, b) => a.cost - b.cost || a.c - b.c);

      placedMask[u] = 1;
      let chosenC = -1;
      for (let ci = 0; ci < cands.length; ci++) {
        const c = cands[ci].c;
        if (rWork[c] + uR > rowsPerColo) continue;
        if (coloPowerW !== undefined && wWork[c] + uW > coloPowerW + EPS) continue;
        rWork[c] += uR;
        wWork[c] += uW;
        if (canPackRemainingNonUniform()) {
          chosenC = c;
          break;
        }
        rWork[c] -= uR;
        wWork[c] -= uW;
      }
      if (chosenC < 0) {
        return packLowerSequential(coloCount, rReserved, wReserved) ?? packLowerBfd(coloCount, rReserved, wReserved);
      }
      out[chosenC].push(u);
    }
    for (let c = 0; c < coloCount; c++) out[c].sort((a, b) => a - b);
    return out;
  };

  const runAlternatingFromLowerSeed = (seedLowerByColo: number[][], dispAlpha: number): GeneralState | undefined => {
    let curLower = seedLowerByColo;
    let bestLocal: GeneralState | undefined;

    const nbScratch = new Float64Array(C);

    for (let iter = 0; iter < 5; iter++) {
      const chunkX = new Float64Array(C);
      const chunkY = new Float64Array(C);
      const chunkColo = new Int32Array(C).fill(-1);
      const lowerCountInColo = new Int32Array(coloCount);
      for (let c = 0; c < coloCount; c++) {
        const list = curLower[c];
        lowerCountInColo[c] = list.length;
        let nR = 0;
        for (let i = 0; i < list.length; i++) nR += lowerUnits[list[i]].templates.length;
        const [rx, ry] = repColoCoord(c, Math.max(1, nR));
        for (let i = 0; i < list.length; i++) {
          const u = list[i];
          chunkX[u] = rx;
          chunkY[u] = ry;
          chunkColo[u] = c;
        }
      }

      const upperTargetX = new Float64Array(H);
      const upperTargetY = new Float64Array(H);
      const upperX = new Float64Array(H);
      const upperY = new Float64Array(H);
      const upperColo = new Int32Array(H).fill(-1);
      const rReserved = new Int32Array(coloCount);
      const wReserved = new Float64Array(coloCount);
      const capByColo = new Int32Array(coloCount);
      let sumCap = 0;
      if (allUniformFittingLower) {
        const baseCap = uniformColoLowerCap(0, 0);
        capByColo.fill(baseCap);
        sumCap = baseCap * coloCount;
      }

      // Approximate marginal stamp displacement penalty per colo when `dispAlpha > 0`:
      const approxStampDist = new Float64Array(coloCount);
      let marginalStampDist = 0;
      if (dispAlpha > 0 && allUniformFittingLower) {
        for (let c = 0; c < coloCount; c++) {
          const [rx, ry] = repColoCoord(c, capByColo[c] * u0Rows);
          approxStampDist[c] = Math.abs(rx - gridCx) + Math.abs(ry - gridCy);
        }
        const sortedD = [...approxStampDist].sort((a, b) => a - b);
        const margIdx = Math.min(coloCount - 1, Math.max(0, minNeededColos - 1));
        marginalStampDist = sortedD[margIdx];
      }

      const upperByColo: number[][] = Array.from({ length: coloCount }, () => []);
      const avgStampW = U > 0 ? lowerTotalW.reduce((a, b) => a + b, 0) / U : 0;

      // Place upper chunks tier-by-tier in ascending tier order so `t1` resolves from `t0`, then `t2` resolves from `t1`.
      let failedUpper = false;
      for (let k = 0; k < H; k++) {
        const myTier = chunkTier[U + k];
        const ucW = orderedUpper[k].template.totalTypicalW;
        const peers: number[] = [];
        let sumDown = 0;
        if (upperMat) {
          const base = k * C;
          for (let nb = 0; nb < U + k; nb++) {
            if (chunkTier[nb] >= myTier || chunkColo[nb] < 0) continue;
            const w = upperMat[base + nb];
            if (w > 0) {
              nbScratch[nb] = w;
              peers.push(nb);
              sumDown += w;
            }
          }
        }
        const tx = sumDown > 0 && peers.length > 0 ? weightedL1Median(chunkX, nbScratch, peers) : gridCx;
        const ty = sumDown > 0 && peers.length > 0 ? weightedL1Median(chunkY, nbScratch, peers) : gridCy;
        upperTargetX[k] = tx;
        upperTargetY[k] = ty;

        // Remaining upper chunks `k + 1 .. H - 1` must also stay packable alongside `U` lower units.
        let bestC = -1;
        let bestScore = Infinity;
        for (let c = 0; c < coloCount; c++) {
          const nextR = rReserved[c] + 1;
          const nextW = wReserved[c] + ucW;
          if (nextR > rowsPerColo) continue;
          if (coloPowerW !== undefined && nextW > coloPowerW + EPS) continue;

          if (allUniformFittingLower) {
            const nextCap = uniformColoLowerCap(nextR, nextW);
            if (sumCap - capByColo[c] + nextCap < U) continue;
            // Verify remaining `H - 1 - k` upper chunks can still fit across colos without pushing `sumCap < U`:
            if (k + 1 < H) {
              const rChk = new Int32Array(rReserved);
              const wChk = new Float64Array(wReserved);
              const cChk = new Int32Array(capByColo);
              rChk[c] = nextR;
              wChk[c] = nextW;
              let sChk = sumCap - capByColo[c] + nextCap;
              cChk[c] = nextCap;
              let remOk = true;
              for (let remK = k + 1; remK < H; remK++) {
                const rw = orderedUpper[remK].template.totalTypicalW;
                let pick = -1;
                let pickLoss = Infinity;
                for (let cc = 0; cc < coloCount; cc++) {
                  if (rChk[cc] + 1 > rowsPerColo) continue;
                  if (coloPowerW !== undefined && wChk[cc] + rw > coloPowerW + EPS) continue;
                  const nc = uniformColoLowerCap(rChk[cc] + 1, wChk[cc] + rw);
                  const ls = cChk[cc] - nc;
                  if (sChk - ls < U) continue;
                  if (ls < pickLoss) {
                    pickLoss = ls;
                    pick = cc;
                    if (ls === 0) break;
                  }
                }
                if (pick < 0) {
                  remOk = false;
                  break;
                }
                rChk[pick] += 1;
                wChk[pick] += rw;
                sChk -= pickLoss;
                cChk[pick] -= pickLoss;
              }
              if (!remOk) continue;
            }
          } else {
            rReserved[c] = nextR;
            wReserved[c] = nextW;
            const ok = canPackLowerIntoColos(coloCount, rReserved, wReserved);
            rReserved[c] -= 1;
            wReserved[c] -= ucW;
            if (!ok) continue;
          }

          // Compute exact L1 cost of best row slot in colo `c` to chunk `k`'s lower-tier peers:
          const estPop = Math.min(
            rowsPerColo,
            nextR + (allUniformFittingLower ? uniformColoLowerCap(nextR, nextW) * u0Rows : lowerCountInColo[c]),
          );
          const baseRow = c * rowsPerColo;
          let bestRowX = coloCenterX[c];
          let bestRowY = coloCenterY[c];
          let directCost: number;
          if (peers.length > 0) {
            let minRowCost = Infinity;
            for (let r = 0; r < Math.max(1, estPop); r++) {
              const rx = dcRowX[baseRow + r];
              const ry = dcRowY[baseRow + r];
              let rc = 0;
              for (let pi = 0; pi < peers.length; pi++) {
                const nb = peers[pi];
                rc +=
                  nbScratch[nb] *
                  (Math.abs(rx - chunkX[nb]) + Math.abs(ry - chunkY[nb]) + (chunkColo[nb] === c ? AISLE_WIDTH_MM : 0));
              }
              if (rc < minRowCost) {
                minRowCost = rc;
                bestRowX = rx;
                bestRowY = ry;
              }
            }
            directCost = minRowCost;
          } else {
            directCost = Math.abs(coloCenterX[c] - tx) + Math.abs(coloCenterY[c] - ty);
          }

          let dispCost = 0;
          if (dispAlpha > 0 && allUniformFittingLower) {
            const nextCap = uniformColoLowerCap(nextR, nextW);
            const hitRowCeil = nextR + nextCap * u0Rows >= rowsPerColo && capByColo[c] > nextCap;
            const rate = hitRowCeil
              ? 1
              : capByColo[c] > nextCap && u0W > EPS
                ? Math.min(1, ucW / u0W)
                : 0;
            if (rate > 0) {
              dispCost = dispAlpha * rate * avgStampW * Math.max(0, marginalStampDist - approxStampDist[c]);
            }
          }

          const score = directCost + dispCost;
          if (
            score < bestScore - EPS ||
            (Math.abs(score - bestScore) <= EPS &&
              (bestC < 0 ||
                Math.abs(coloCenterX[c] - gridCx) + Math.abs(coloCenterY[c] - gridCy) <
                  Math.abs(coloCenterX[bestC] - gridCx) + Math.abs(coloCenterY[bestC] - gridCy) - EPS ||
                c < bestC))
          ) {
            bestScore = score;
            bestC = c;
            upperX[k] = bestRowX;
            upperY[k] = bestRowY;
          }
        }

        if (bestC < 0) {
          failedUpper = true;
          break;
        }
        rReserved[bestC] += 1;
        wReserved[bestC] += ucW;
        if (allUniformFittingLower) {
          const nextCap = uniformColoLowerCap(rReserved[bestC], wReserved[bestC]);
          sumCap = sumCap - capByColo[bestC] + nextCap;
          capByColo[bestC] = nextCap;
        }
        upperByColo[bestC].push(k);
        upperColo[k] = bestC;
        chunkX[U + k] = upperX[k];
        chunkY[U + k] = upperY[k];
        chunkColo[U + k] = bestC;
      }

      if (failedUpper) break;

      const refilled = refillLowerGivenUpper(rReserved, wReserved, upperX, upperY, upperColo);
      if (!refilled) break;

      const evaluated = evalGeneralState(refilled, upperByColo, upperTargetX, upperTargetY);
      if (!bestLocal || evaluated.obj < bestLocal.obj - 1e-3) {
        bestLocal = evaluated;
        curLower = refilled;
      } else {
        break;
      }
    }

    return bestLocal;
  };

  // Seed 0: row-major / BFD lower units from C01; Seed 1: lower units packed nearest grid center.
  const zerosR = new Int32Array(coloCount);
  const zerosW = new Float64Array(coloCount);
  const rowMajorSeed =
    packLowerSequential(coloCount, zerosR, zerosW) ??
    packLowerBfd(coloCount, zerosR, zerosW)!;

  let bestGen: GeneralState | undefined;
  for (const alpha of [0, 1]) {
    const cand = runAlternatingFromLowerSeed(rowMajorSeed, alpha);
    if (cand && (!bestGen || cand.obj < bestGen.obj - 1e-3)) {
      bestGen = cand;
    }
  }

  if (!bestGen) {
    // Fallback deterministic feasible packing constructed directly from `canFitInKColos(coloCount)`:
    const rUsed = new Int32Array(coloCount);
    const wUsed = new Float64Array(coloCount);
    const upperByColo: number[][] = Array.from({ length: coloCount }, () => []);
    if (allUniformFittingLower) {
      const baseCap = uniformColoLowerCap(0, 0);
      const cap = new Int32Array(coloCount).fill(baseCap);
      let sumCap = baseCap * coloCount;
      for (let i = 0; i < H; i++) {
        const k = descUpperByW[i];
        const ucW = orderedUpper[k].template.totalTypicalW;
        let bestC = 0;
        let bestLoss = Infinity;
        for (let c = 0; c < coloCount; c++) {
          if (rUsed[c] + 1 > rowsPerColo) continue;
          if (coloPowerW !== undefined && wUsed[c] + ucW > coloPowerW + EPS) continue;
          const nc = uniformColoLowerCap(rUsed[c] + 1, wUsed[c] + ucW);
          const loss = cap[c] - nc;
          if (sumCap - loss >= U && loss < bestLoss) {
            bestLoss = loss;
            bestC = c;
          }
        }
        rUsed[bestC] += 1;
        wUsed[bestC] += ucW;
        const nc = uniformColoLowerCap(rUsed[bestC], wUsed[bestC]);
        sumCap = sumCap - cap[bestC] + nc;
        cap[bestC] = nc;
        upperByColo[bestC].push(k);
      }
    } else {
      for (let i = 0; i < H; i++) {
        const k = descUpperByW[i];
        const ucW = orderedUpper[k].template.totalTypicalW;
        for (let c = 0; c < coloCount; c++) {
          if (rUsed[c] + 1 > rowsPerColo) continue;
          if (coloPowerW !== undefined && wUsed[c] + ucW > coloPowerW + EPS) continue;
          rUsed[c] += 1;
          wUsed[c] += ucW;
          if (canPackLowerIntoColos(coloCount, rUsed, wUsed)) {
            upperByColo[c].push(k);
            break;
          }
          rUsed[c] -= 1;
          wUsed[c] -= ucW;
        }
      }
    }
    for (let c = 0; c < coloCount; c++) upperByColo[c].sort((a, b) => a - b);
    const upperX = new Float64Array(H).fill(gridCx);
    const upperY = new Float64Array(H).fill(gridCy);
    const upperColo = new Int32Array(H);
    for (let c = 0; c < coloCount; c++) {
      for (const k of upperByColo[c]) {
        upperX[k] = coloCenterX[c];
        upperY[k] = coloCenterY[c];
        upperColo[k] = c;
      }
    }
    const lowerByColo =
      refillLowerGivenUpper(rUsed, wUsed, upperX, upperY, upperColo) ??
      packLowerSequential(coloCount, rUsed, wUsed) ??
      packLowerBfd(coloCount, rUsed, wUsed)!;
    bestGen = evalGeneralState(
      lowerByColo,
      upperByColo,
      new Float64Array(H).fill(gridCx),
      new Float64Array(H).fill(gridCy),
    );
  }

  const rowTemplatesByColo = Array.from({ length: coloCount }, (_, c) =>
    buildColoRowArrayWithTargets(
      rowsPerColo,
      c,
      dcRowX,
      dcRowY,
      bestGen.lowerByColo[c].map((u) => lowerUnits[u]),
      bestGen.upperByColo[c].map((k) => ({
        template: orderedUpper[k].template,
        targetX: bestGen.upperTargetX[k],
        targetY: bestGen.upperTargetY[k],
        weight: upperTotalW[k],
      })),
    ),
  );
  const stampCountByColo = bestGen.lowerByColo.map((idxs) =>
    idxs.reduce((acc, u) => acc + lowerUnits[u].stampCount, 0),
  );

  return {
    fits: true,
    minNeededColos,
    rowTemplatesByColo,
    stampCountByColo,
  };
}

// ---------------------------------------------------------------------------
// 4. Exact Tray-Routed Cable Length Evaluation on `RackGraph`
// ---------------------------------------------------------------------------

interface PhysicalSlotCoord {
  assignmentIdx: number;
  coloIdx: number;
  rowId: string;
  rowIdx: number;
  startTile: number;
  trayX: number;
  legFromRackEdgeMm: number;
  centerY: number;
  dcCenterX: number;
  dcCenterY: number;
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
  const coloOf = new Int32Array(nRacks);
  const trayXOf = new Float64Array(nRacks);
  const centerYOf = new Float64Array(nRacks);
  const padMmOf = new Float64Array(nRacks);
  const dcXOf = new Float64Array(nRacks);
  const dcYOf = new Float64Array(nRacks);
  const heightMmOf = new Float64Array(nRacks);
  const blockOf = new Int32Array(nRacks);
  for (let i = 0; i < nRacks; i++) {
    const s = slotOfRack[i];
    const h = racks[i].heightMm;
    coloOf[i] = s.coloIdx;
    trayXOf[i] = s.trayX;
    centerYOf[i] = s.centerY;
    padMmOf[i] = s.legFromRackEdgeMm + h;
    dcXOf[i] = s.dcCenterX;
    dcYOf[i] = s.dcCenterY;
    heightMmOf[i] = h;
    blockOf[i] = (s.rowIdx / rowsPerBlock) | 0;
  }

  const { edgeU, edgeV, edgeW, edgeCount, bicliques } = graph;
  const nHoriz = horizTrayYs.length;
  for (let e = 0; e < edgeCount; e++) {
    const u = edgeU[e];
    const v = edgeV[e];
    const w = edgeW[e];
    let totalMm: number;
    if (coloOf[u] === coloOf[v]) {
      const txA = trayXOf[u];
      const txB = trayXOf[v];
      const ya = centerYOf[u];
      const yb = centerYOf[v];
      const dx = Math.abs(txA - txB);
      const planVertAndDx = dx < 1e-6 || blockOf[u] !== blockOf[v] || nHoriz === 0
        ? dx + Math.abs(ya - yb)
        : dx + bestVertViaHorizTrays(ya, yb, horizTrayYs);
      totalMm = planVertAndDx + padMmOf[u] + padMmOf[v];
    } else {
      totalMm = Math.abs(dcXOf[u] - dcXOf[v]) + Math.abs(dcYOf[u] - dcYOf[v]) + heightMmOf[u] + heightMmOf[v];
    }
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
      const cA = coloOf[u];
      const txA = trayXOf[u];
      const ya = centerYOf[u];
      const padA = padMmOf[u];
      const dcXA = dcXOf[u];
      const dcYA = dcYOf[u];
      const hA = heightMmOf[u];
      const bA = blockOf[u];
      for (let j = 0; j < lenB; j++) {
        const v = racksB[j];
        const w = wa * multB[j];
        let totalMm: number;
        if (cA === coloOf[v]) {
          const dx = Math.abs(txA - trayXOf[v]);
          const yb = centerYOf[v];
          const planVertAndDx = dx < 1e-6 || bA !== blockOf[v] || nHoriz === 0
            ? dx + Math.abs(ya - yb)
            : dx + bestVertViaHorizTrays(ya, yb, horizTrayYs);
          totalMm = planVertAndDx + padA + padMmOf[v];
        } else {
          totalMm = Math.abs(dcXA - dcXOf[v]) + Math.abs(dcYA - dcYOf[v]) + hA + heightMmOf[v];
        }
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
// 5. `device_labels` & `mapping` synthesis (`spec/l12/topology-dsl.md`, `spec/l12/topology-compiler.md`)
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

  return ranges
    .reverse()
    .map(([a, b]) => (a === b ? String(a) : `{${a}-${b}}`));
}

interface ParsedRackLabel {
  /** Prefix before the tile dash (`"C01-R01"` or `"R01"`). */
  head: string;
  rowName: string;
  tileNum: number;
  padWidth: number;
}

function parseStandardRackLabel(label: string): ParsedRackLabel | undefined {
  if (label.length < 4) return undefined;
  const tileDash = label.lastIndexOf('-');
  if (tileDash < 2 || tileDash >= label.length - 1) return undefined;
  let tileNum = 0;
  for (let i = tileDash + 1; i < label.length; i++) {
    const c = label.charCodeAt(i);
    if (c < 48 || c > 57) return undefined;
    tileNum = tileNum * 10 + (c - 48);
  }
  const head = label.slice(0, tileDash);
  const coloDash = head.lastIndexOf('-');
  const rowPart = coloDash >= 0 ? head.slice(coloDash + 1) : head;
  if (rowPart.length < 2 || rowPart.charCodeAt(0) !== 82) return undefined;
  for (let i = 1; i < rowPart.length; i++) {
    const c = rowPart.charCodeAt(i);
    if (c < 48 || c > 57) return undefined;
  }
  if (coloDash === 0) return undefined;
  return { head, rowName: rowPart, tileNum, padWidth: label.length - tileDash - 1 };
}

interface SlotRunSpec {
  location: string;
  /** Empty = full rack (no excluded same-category/role device in the rack); non-empty = exact U pattern(s). */
  uPatterns: string[];
  /** Per-slot `{ u, mount? }` clauses when an excluded same-category placement in the rack shares the same `u`. */
  slotClauses?: { u: string; mount?: string }[];
}

function compressSlotRunsToMatch(
  runs: readonly SlotRunSpec[],
  rowDirByRowName: ReadonlyMap<string, 'asc' | 'desc'>,
): LabelMatchClause | LabelMatchClause[] {
  const nRuns = runs.length;
  if (nRuns === 0) return { location: '__none__' };
  if (nRuns === 1) {
    const only = runs[0];
    if (only.slotClauses?.length) {
      const cls: LabelMatchClause[] = only.slotClauses.map((sc): LabelMatchClause =>
        sc.mount !== undefined ? { location: only.location, u: sc.u, mount: sc.mount } : { location: only.location, u: sc.u },
      );
      return cls.length === 1 ? cls[0] : cls;
    }
    if (only.uPatterns.length === 0) return { location: only.location };
    if (only.uPatterns.length === 1) return { location: only.location, u: only.uPatterns[0] };
    return only.uPatterns.map((uPat) => ({ location: only.location, u: uPat }));
  }

  const clauses: LabelMatchClause[] = [];
  let allLocationOnly = true;
  let sharedSingleU: string | null = null;
  let i = 0;
  while (i < nRuns) {
    const cur = runs[i];
    if (cur.slotClauses?.length) {
      allLocationOnly = false;
      sharedSingleU = '';
      for (const sc of cur.slotClauses) {
        clauses.push(
          sc.mount !== undefined ? { location: cur.location, u: sc.u, mount: sc.mount } : { location: cur.location, u: sc.u },
        );
      }
      i += 1;
      continue;
    }
    const uLen = cur.uPatterns.length;
    if (uLen > 1) {
      allLocationOnly = false;
      sharedSingleU = '';
      for (const uPat of cur.uPatterns) {
        clauses.push({ location: cur.location, u: uPat });
      }
      i += 1;
      continue;
    }

    const singleU = uLen === 1 ? cur.uPatterns[0] : undefined;
    if (singleU !== undefined) {
      allLocationOnly = false;
      if (sharedSingleU === null) sharedSingleU = singleU;
      else if (sharedSingleU !== singleU) sharedSingleU = '';
    } else {
      sharedSingleU = '';
    }

    const parsed = parseStandardRackLabel(cur.location);
    const dir = parsed && (rowDirByRowName.get(parsed.head) ?? rowDirByRowName.get(parsed.rowName));
    const wantStep = dir === 'desc' ? -1 : 1;
    let endIdx = i;
    let prevP = parsed;
    if (parsed && dir) {
      while (endIdx + 1 < nRuns) {
        const nextRun = runs[endIdx + 1];
        if (nextRun.slotClauses?.length) break;
        const nextULen = nextRun.uPatterns.length;
        if (singleU === undefined ? nextULen !== 0 : nextULen !== 1 || nextRun.uPatterns[0] !== singleU) {
          break;
        }
        const nextP = parseStandardRackLabel(nextRun.location);
        if (
          !prevP ||
          !nextP ||
          nextP.head !== parsed.head ||
          nextP.padWidth !== parsed.padWidth ||
          nextP.tileNum - prevP.tileNum !== wantStep
        ) {
          break;
        }
        prevP = nextP;
        endIdx += 1;
      }
    }

    let locPat: string;
    if (endIdx > i && parsed && prevP) {
      const lo = parsed.tileNum < prevP.tileNum ? parsed.tileNum : prevP.tileNum;
      const hi = parsed.tileNum > prevP.tileNum ? parsed.tileNum : prevP.tileNum;
      const loStr = String(lo).padStart(parsed.padWidth, '0');
      const hiStr = String(hi).padStart(parsed.padWidth, '0');
      locPat = `${parsed.head}-{${loStr}-${hiStr}}`;
      i = endIdx + 1;
    } else {
      locPat = cur.location;
      i += 1;
    }

    if (singleU !== undefined) {
      clauses.push({ location: locPat, u: singleU });
    } else {
      clauses.push({ location: locPat });
    }
  }

  if (allLocationOnly) {
    if (clauses.length === 1) return clauses[0];
    return { location: clauses.map((c) => c.location as string) };
  }
  if (sharedSingleU && clauses.length > 1) {
    return { location: clauses.map((c) => c.location as string), u: sharedSingleU };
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

  const usedLabelNames = new Set<string>(emitRowDir ? ['row_dir'] : []);
  const countOuterKeyUsers = new Map<string, number>();
  for (const g of mappedGroups) {
    if (g.partitions.length > 0) {
      const k = g.partitions[0].key;
      countOuterKeyUsers.set(k, (countOuterKeyUsers.get(k) ?? 0) + 1);
    }
  }

  const pickUniqueLabelName = (preferred: string): string => {
    const base = sanitizeLabelIdentifier(preferred);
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

  const byCategoryCache = new Map<RackDesign, Map<string, { u: number; mountKey: string }[]>>();
  const allCategorySlotsByBundle = bundles.map((b) => {
    let byCat = byCategoryCache.get(b.design);
    if (!byCat) {
      byCat = new Map<string, { u: number; mountKey: string }[]>();
      for (const s of mountedSlotsInDesign(lib, b.design)) {
        const dev = lib.devices.get(s.placement.deviceId);
        const cat = dev?.category ?? s.placement.deviceId;
        const list = byCat.get(cat) ?? [];
        list.push({ u: s.u, mountKey: s.mountKey });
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
    const allMountKeys = firstRack.slices[sliceIdx].mountKeysAllAssigned;
    const targetDev = group.deviceType ? lib.devices.get(group.deviceType) : undefined;
    const targetCat = targetDev?.category ?? group.deviceType ?? '';

    const allSameCatInRack =
      allCategorySlotsByBundle[bundleIdx]?.get(targetCat) ??
      allPositions.map((u, idx) => ({ u, mountKey: allMountKeys[idx] ?? '' }));
    const fullRackHasNoExcluded = allSameCatInRack.length === allPositions.length;
    const emptyUPatterns: string[] = [];
    const uPatternCache = new Map<
      number,
      { uPatterns: string[]; slotClauses?: { u: string; mount?: string }[] }
    >();

    const buildSlotRun = (rackIdx: number, localOffsetStart: number, takeCount: number): SlotRunSpec => {
      const loc = assignmentLabelOfRack[rackIdx];
      if (fullRackHasNoExcluded && localOffsetStart === 0 && takeCount === allPositions.length) {
        return { location: loc, uPatterns: emptyUPatterns };
      }
      const cacheKey = localOffsetStart * 4096 + takeCount;
      let cachedSpec = uPatternCache.get(cacheKey);
      if (!cachedSpec) {
        const usedPositions = allPositions.slice(localOffsetStart, localOffsetStart + takeCount);
        const usedSlots = usedPositions.map((u, k) => ({
          u,
          mountKey: allMountKeys[localOffsetStart + k] ?? '',
        }));
        const usedPairSet = new Set(usedSlots.map((s) => `${s.u}\u0000${s.mountKey}`));
        const excludedSlots = allSameCatInRack.filter((s) => !usedPairSet.has(`${s.u}\u0000${s.mountKey}`));
        if (excludedSlots.length === 0) {
          cachedSpec = { uPatterns: emptyUPatterns };
        } else {
          const excludedUs = excludedSlots.map((s) => s.u);
          const excludedUSet = new Set(excludedUs);
          const hasUCollision = usedSlots.some((s) => excludedUSet.has(s.u));
          if (!hasUCollision) {
            cachedSpec = { uPatterns: uRangesAvoidingExcluded(usedPositions, excludedUs) };
          } else {
            cachedSpec = {
              uPatterns: emptyUPatterns,
              slotClauses: usedSlots.map((s) =>
                excludedUSet.has(s.u) ? { u: String(s.u), mount: s.mountKey } : { u: String(s.u) },
              ),
            };
          }
        }
        uPatternCache.set(cacheKey, cachedSpec);
      }
      return {
        location: loc,
        uPatterns: cachedSpec.uPatterns,
        ...(cachedSpec.slotClauses ? { slotClauses: cachedSpec.slotClauses } : {}),
      };
    };

    if (group.partitions.length === 0) {
      const labelName = pickUniqueLabelName(`${group.name}_slot`);
      const slotRuns: SlotRunSpec[] = [];
      for (const run of runs) {
        slotRuns.push(buildSlotRun(run.rackIdx, run.localSlotOffset, run.count));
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

    const p0 = group.partitions[0];
    const groupModel = analyzeGroupPartitions(group);
    const outerPreferredName = (countOuterKeyUsers.get(p0.key) ?? 0) === 1
      ? p0.key
      : `${group.name}_${p0.key}`;
    const outerLabelName = pickUniqueLabelName(outerPreferredName);

    const buildLabelValuesForKey = (partKey: string): SynthesizedDeviceLabelValue[] => {
      const byVal = new Map<string, { rackIdx: number; offset: number; count: number }[]>();
      for (let rIdx = 0; rIdx < runs.length; rIdx++) {
        const run = runs[rIdx];
        const val = run.values[partKey] ?? '1';
        let list = byVal.get(val);
        if (!list) {
          list = [{ rackIdx: run.rackIdx, offset: run.localSlotOffset, count: run.count }];
          byVal.set(val, list);
          continue;
        }
        const prev = list[list.length - 1];
        if (prev.rackIdx === run.rackIdx && prev.offset + prev.count === run.localSlotOffset) {
          prev.count += run.count;
        } else {
          list.push({ rackIdx: run.rackIdx, offset: run.localSlotOffset, count: run.count });
        }
      }
      const out: SynthesizedDeviceLabelValue[] = new Array(byVal.size);
      let vIdx = 0;
      for (const [value, rawList] of byVal) {
        const srList: SlotRunSpec[] = new Array(rawList.length);
        for (let i = 0; i < rawList.length; i++) {
          const item = rawList[i];
          srList[i] = buildSlotRun(item.rackIdx, item.offset, item.count);
        }
        out[vIdx++] = {
          value,
          match: compressSlotRunsToMatch(srList, rowDirByRowName),
        };
      }
      return out;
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
      const analyzedPart = groupModel?.byKey.get(part.key);
      let matchedParentKey: string | undefined;
      if (!analyzedPart || analyzedPart.bucketMax === 1) {
        for (let pj = pi - 1; pj >= 0; pj--) {
          const candParent = group.partitions[pj].key;
          const exactSetIndex =
            analyzedPart?.kind === 'equal'
              ? analyzedPart.stride === 1 && analyzedPart.parentKey === candParent
              : runs.every((run) => {
                  const startIdx = run.startIndices[candParent];
                  if (startIdx === undefined) return false;
                  return run.count === 1 && run.values[part.key] === String(startIdx);
                });
          if (exactSetIndex) {
            matchedParentKey = candParent;
            break;
          }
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
  mount: string;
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

const EMPTY_CAPTURES: Record<string, string> = {};

function compileSpecPattern(pattern: string): (input: string) => Record<string, string> | undefined {
  if (/^\d+$/.test(pattern)) {
    return (input: string) => (input === pattern ? EMPTY_CAPTURES : undefined);
  }
  const pureRange = /^\{(\d+)-(\d+)\}$/.exec(pattern);
  if (pureRange) {
    const padLen = pureRange[1].startsWith('0') && pureRange[1].length > 1 ? pureRange[1].length : 0;
    const lo = Number(pureRange[1]);
    const hi = Number(pureRange[2]);
    return (input: string) => {
      if (input.length === 0 || (padLen > 0 && input.length !== padLen)) return undefined;
      let n = 0;
      for (let i = 0; i < input.length; i++) {
        const c = input.charCodeAt(i);
        if (c < 48 || c > 57) return undefined;
        n = n * 10 + (c - 48);
      }
      return n >= lo && n <= hi ? EMPTY_CAPTURES : undefined;
    };
  }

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
  if (r === 'device') return true;
  if (
    (r === 'tor' ||
      r === 'leaf' ||
      r === 'spine' ||
      r === 'core' ||
      r === 'aggr' ||
      r === 'border' ||
      r === 'mgmt' ||
      r === 'oob' ||
      r === 'switch') &&
    dev.category === 'switch'
  ) {
    return true;
  }
  if ((r === 'mgmt' || r === 'oob' || r === 'console') && dev.category === 'console-server') return true;
  if ((r === 'server' || r === 'compute' || r === 'gpu' || r === 'srv' || r === 'node') && dev.category === 'server') {
    return true;
  }
  if (
    (r === 'patch' || r === 'patch-panel' || r === 'sidepod-patch-panel' || r === 'panel' || r === 'spp') &&
    (dev.category === 'patch-panel' || dev.category === 'sidepod-patch-panel')
  ) {
    return true;
  }
  return dev.category === r;
}

/**
 * Evaluates `device_labels` and `mapping` (`spec/l12/topology-dsl.md`, `spec/l12/topology-compiler.md`) against every mounted physical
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
  const dcCode =
    options?.dcCode ?? (topo.dc?.id && topo.dc.id.trim().length > 0 ? topo.dc.id : undefined) ?? topo.id ?? '';
  const devices: EvaluatedPhysicalDevice[] = [];

  const mountedByDesign = new Map<
    RackDesign,
    { placementId: string; deviceId: string; category: string; u: number; mount: string }[] | null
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
        mounted = mountedSlotsInDesign(lib, design).map((s) => {
          const dev = lib.devices.get(s.placement.deviceId);
          return {
            placementId: s.placement.id,
            deviceId: s.placement.deviceId,
            category: dev?.category ?? 'other',
            u: s.u,
            mount: s.mountKey,
          };
        });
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
        mount: mp.mount,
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
    if (field === 'mount') return d.mount;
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

        const locationAndUOnly =
          clauseKeys.length === 2 &&
          clause.location !== undefined &&
          typeof clause.u === 'string' &&
          !hasTemplateVar;

        if (locationAndUOnly && typeof locSpec === 'string') {
          const uMatcher = getMatcher(clause.u as string);
          const exactLocs = expandExactLocationPattern(locSpec);
          const matchedLocs = exactLocs ?? allLocations.filter((loc) => !!getMatcher(locSpec)(loc));
          const entryOrder = Array.isArray(vDef.match) ? cIdx : 0;
          for (const loc of matchedLocs) {
            const bucket = devicesByLocation.get(loc);
            if (!bucket) continue;
            for (const dev of bucket) {
              if (Object.hasOwn(dev.labels, labelDef.name)) continue;
              if (!uMatcher(String(dev.u))) continue;
              dev.labels[labelDef.name] = vDef.value;
              dev.labelValueOrder[labelDef.name] = vIdx;
              dev.labelEntryOrder[labelDef.name] = entryOrder;
              labeledHere.push(dev);
            }
          }
          continue;
        }

        if (locationAndUOnly && Array.isArray(locSpec)) {
          const uMatcher = getMatcher(clause.u as string);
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
                if (!uMatcher(String(dev.u))) continue;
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
        if (vGroup.deviceType) {
          if (dev.deviceId !== vGroup.deviceType) continue;
        } else if (!roleMatchesPhysicalDevice(vGroup.role, dev)) {
          continue;
        }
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
        let cmp: number;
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
            const ancestors = ancestorKeysOfPartition(vGroup.partitions, parentKey);
            const scope = ancestors.length ? ancestors.map((sk) => keys[sk] ?? '').join('\u0000') : '';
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
      const ancestors = ancestorKeysOfPartition(vGroup.partitions, p.key);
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
        let outerCount = 1;
        for (const ancKey of ancestors) {
          const anc = vGroup.partitions.find((x) => x.key === ancKey);
          if (anc) outerCount *= anc.count;
        }
        for (const [val, rawSz] of Object.entries(p.sizes)) {
          const expectedSz = rawSz * outerCount;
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

      if (ancestors.length > 0 && evaluatedMembers.length === vGroup.count) {
        const byScope = new Map<string, { total: number; counts: Map<string, number> }>();
        for (const m of evaluatedMembers) {
          const kv = m.keys[p.key];
          if (kv === undefined || kv === '') continue;
          const scope = ancestors.map((ak) => m.keys[ak] ?? '').join('\u0000');
          let entry = byScope.get(scope);
          if (!entry) {
            entry = { total: 0, counts: new Map() };
            byScope.set(scope, entry);
          }
          entry.total += 1;
          entry.counts.set(kv, (entry.counts.get(kv) ?? 0) + 1);
        }
        for (const [scope, entry] of byScope) {
          const scopeLabel = scope.split('\u0000').join('/');
          if (p.sizes) {
            for (const [val, rawSz] of Object.entries(p.sizes)) {
              const actualSz = entry.counts.get(val) ?? 0;
              if (actualSz !== rawSz) {
                problems.push(
                  `Group "${vGroup.name}" partition "${p.key}"[${val}] in ${scopeLabel}: expected ${rawSz}, got ${actualSz}`,
                );
              }
            }
          } else if (entry.counts.size !== p.count) {
            problems.push(
              `Group "${vGroup.name}" partition "${p.key}" in ${scopeLabel}: expected ${p.count} sets, got ${entry.counts.size}`,
            );
          } else {
            const expectedSub = entry.total / p.count;
            for (const [val, cnt] of entry.counts) {
              if (cnt !== expectedSub) {
                problems.push(
                  `Group "${vGroup.name}" partition "${p.key}"[${val}] in ${scopeLabel}: expected ${expectedSub}, got ${cnt}`,
                );
              }
            }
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
  readonly podStamps: readonly PodStamp[];
  readonly unpoddedBlocks: readonly StampGroupBlock[];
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
  const hw = topoHardware(lib, topo);
  const allGroupNames = new Set(topo.groups.map((g) => g.name.toLowerCase()));
  const designById = new Map(rackDesigns.map((d) => [d.id, d]));
  const topoIndexByGroup = new Map(topo.groups.map((g, idx) => [g.name, idx]));

  const mountedSlotsByDesign = new Map<RackDesign, MountedPhysicalSlot[]>();
  const mountedByDesignAndDev = new Map<string, MountedPhysicalSlot[]>();
  const poolKey = (designId: string, deviceType: string) => `${designId}\u0000${deviceType}`;
  const getMountedSlots = (design: RackDesign, deviceType: string): MountedPhysicalSlot[] => {
    const k = poolKey(design.id, deviceType);
    let cached = mountedByDesignAndDev.get(k);
    if (!cached) {
      let allInDesign = mountedSlotsByDesign.get(design);
      if (!allInDesign) {
        allInDesign = mountedSlotsInDesign(lib, design);
        mountedSlotsByDesign.set(design, allInDesign);
      }
      cached = allInDesign.filter((s) => s.placement.deviceId === deviceType);
      mountedByDesignAndDev.set(k, cached);
    }
    return cached;
  };

  // 1. Resolve each VGroup -> target RackDesign (explicit bindings first, then unclaimed-aware optimal auto-matching).
  const matchedDesignOfGroup = new Map<string, RackDesign>();
  const claimedDesignIds = new Set<string>();
  const slotClaimsByPool = new Map<string, number>();
  const recordMatch = (group: VGroup, design: RackDesign): void => {
    matchedDesignOfGroup.set(group.name, design);
    if (group.count > 0) {
      claimedDesignIds.add(design.id);
      if (group.deviceType) {
        const k = poolKey(design.id, group.deviceType);
        slotClaimsByPool.set(k, (slotClaimsByPool.get(k) ?? 0) + 1);
      }
    }
  };

  interface PendingAutoBucket {
    deviceType: string;
    firstTopoOrder: number;
    candidates: RackDesign[];
    groups: VGroup[];
  }
  const candidatesByDeviceType = new Map<string, RackDesign[]>();
  const autoBucketsByDeviceType = new Map<string, PendingAutoBucket>();

  for (let gIdx = 0; gIdx < topo.groups.length; gIdx++) {
    const g = topo.groups[gIdx];
    const explicitId = options.groupRackDesignOverrides?.[g.name] ?? g.rackDesign;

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
      if (getMountedSlots(explicit, g.deviceType).length === 0) {
        baseWarnings.push(`Group "${g.name}": rack design "${explicit.name}" (${explicit.id}) has 0 rack-mounted "${g.deviceType}" placements.`);
        continue;
      }
      recordMatch(g, explicit);
      continue;
    }

    if (!g.deviceType) {
      baseWarnings.push(`Group "${g.name}" (${g.role}, ${g.count} devices) has no device_type; skipped from layout synthesis.`);
      continue;
    }

    let candidates = candidatesByDeviceType.get(g.deviceType);
    if (!candidates) {
      const targetDev = lib.devices.get(g.deviceType);
      candidates = rackDesigns.filter((d) => {
        if (!isItRackDesign(lib, d)) return false;
        const tpl = lib.racks.get(d.templateId);
        if (targetDev && tpl && unitSystemProblem(targetDev, tpl)) return false;
        return getMountedSlots(d, g.deviceType!).length > 0;
      });
      candidatesByDeviceType.set(g.deviceType, candidates);
    }
    if (!candidates.length) {
      const targetDev = lib.devices.get(g.deviceType);
      const unitMismatchMatch = targetDev
        ? rackDesigns.find((d) => {
            if (!isItRackDesign(lib, d)) return false;
            const tpl = lib.racks.get(d.templateId);
            return Boolean(
              tpl &&
                unitSystemProblem(targetDev, tpl) &&
                d.placements.some((p) => p.deviceId === g.deviceType),
            );
          })
        : undefined;
      const nonItMatch = rackDesigns.find(
        (d) => !isItRackDesign(lib, d) && getMountedSlots(d, g.deviceType!).length > 0,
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

    let bucket = autoBucketsByDeviceType.get(g.deviceType);
    if (!bucket) {
      bucket = {
        deviceType: g.deviceType,
        firstTopoOrder: gIdx,
        candidates,
        groups: [],
      };
      autoBucketsByDeviceType.set(g.deviceType, bucket);
    }
    bucket.groups.push(g);
  }

  if (autoBucketsByDeviceType.size > 0) {
    const rolesByDeviceType = new Map<string, Set<string>>();
    const groupByName = new Map<string, VGroup>();
    for (const g of topo.groups) {
      groupByName.set(g.name, g);
      if (!g.deviceType) continue;
      const r = g.role.trim().toLowerCase();
      if (!r) continue;
      let set = rolesByDeviceType.get(g.deviceType);
      if (!set) {
        set = new Set();
        rolesByDeviceType.set(g.deviceType, set);
      }
      set.add(r);
    }

    const neighborsByGroup = new Map<string, Set<string>>();
    for (const l of topo.links) {
      if (l.from.group === l.to.group) continue;
      let sf = neighborsByGroup.get(l.from.group);
      if (!sf) {
        sf = new Set();
        neighborsByGroup.set(l.from.group, sf);
      }
      sf.add(l.to.group);
      let st = neighborsByGroup.get(l.to.group);
      if (!st) {
        st = new Set();
        neighborsByGroup.set(l.to.group, st);
      }
      st.add(l.from.group);
    }

    const rawTiers = computeGroupTiers(topo);
    const isAuxGroupRole = (g: VGroup): boolean => isAuxGroupRoleInLib(lib, g);
    const minBucketTier = (b: PendingAutoBucket): number =>
      b.groups.reduce((m, g) => Math.min(m, rawTiers.get(g.name) ?? 0), Infinity);

    const orderedBuckets = [...autoBucketsByDeviceType.values()].sort(
      (a, b) =>
        a.candidates.length - b.candidates.length ||
        (a.groups.every(isAuxGroupRole) ? 1 : 0) - (b.groups.every(isAuxGroupRole) ? 1 : 0) ||
        minBucketTier(a) - minBucketTier(b) ||
        a.firstTopoOrder - b.firstTopoOrder,
    );
    const emptyRoleSet: ReadonlySet<string> = new Set();

    for (const bucket of orderedBuckets) {
      const { deviceType, candidates, groups: allBucketGroups } = bucket;
      const autoGroups = allBucketGroups.filter((g) => g.count > 0);
      const zeroCountGroups = allBucketGroups.filter((g) => g.count <= 0);
      const sameDevRoles = rolesByDeviceType.get(deviceType) ?? emptyRoleSet;
      const unclaimed = candidates.filter((d) => (slotClaimsByPool.get(poolKey(d.id, deviceType)) ?? 0) === 0);

      const peerDesignsFor = (g: VGroup): Set<string> => {
        const out = new Set<string>();
        const neighbors = neighborsByGroup.get(g.name);
        if (!neighbors) return out;
        for (const nbName of neighbors) {
          const nbGroup = groupByName.get(nbName);
          const nbDesign = matchedDesignOfGroup.get(nbName);
          if (nbGroup && nbDesign && nbGroup.deviceType !== deviceType) {
            out.add(nbDesign.id);
          }
        }
        return out;
      };

      let overflowGroups: VGroup[] = [];
      if (unclaimed.length > 0 && autoGroups.length > 0) {
        const k = autoGroups.length;
        const u = unclaimed.length;
        const m = Math.min(k, u);
        const usePositionalTie = k <= 50 && u <= 50;
        const maxTieSum = usePositionalTie ? m * k * u : 0;
        const peerUnit = maxTieSum + 1;
        const unclaimedUnit = (m + 1) * peerUnit;
        const scoreUnit = (m + 1) * unclaimedUnit;

        const weights: number[][] = new Array(k);
        for (let i = 0; i < k; i++) {
          const g = autoGroups[i];
          const auxGroup = isAuxGroupRole(g);
          const profileId = hw.get(g.name)?.profile?.id;
          const peerDesigns = peerDesignsFor(g);
          const row = new Array<number>(u);
          for (let j = 0; j < u; j++) {
            const d = unclaimed[j];
            const s = scoreCandidateDesign(lib, g, d, allGroupNames, sameDevRoles, profileId);
            const peerBonus = peerDesigns.has(d.id) ? 1 : 0;
            const unclaimedAny = !claimedDesignIds.has(d.id) || (auxGroup && peerBonus > 0) ? 1 : 0;
            const tieBonus = usePositionalTie ? (k - i) * (u - j) : 0;
            row[j] = s * scoreUnit + unclaimedAny * unclaimedUnit + peerBonus * peerUnit + tieBonus;
          }
          weights[i] = row;
        }

        const assignedCols = solveMaxWeightAssignment(weights);
        for (let i = 0; i < k; i++) {
          const col = assignedCols[i];
          if (col >= 0) {
            recordMatch(autoGroups[i], unclaimed[col]);
          } else {
            overflowGroups.push(autoGroups[i]);
          }
        }
      } else {
        overflowGroups = autoGroups;
      }

      for (const g of [...overflowGroups, ...zeroCountGroups]) {
        const profileId = hw.get(g.name)?.profile?.id;
        const peerDesigns = peerDesignsFor(g);
        let best = candidates[0];
        let bestScore = scoreCandidateDesign(lib, g, best, allGroupNames, sameDevRoles, profileId);
        let bestPeer = peerDesigns.has(best.id) ? 1 : 0;
        let bestClaims = slotClaimsByPool.get(poolKey(best.id, deviceType)) ?? 0;
        let bestSlots = getMountedSlots(best, deviceType).length;

        for (let i = 1; i < candidates.length; i++) {
          const cand = candidates[i];
          const s = scoreCandidateDesign(lib, g, cand, allGroupNames, sameDevRoles, profileId);
          const peer = peerDesigns.has(cand.id) ? 1 : 0;
          const claims = slotClaimsByPool.get(poolKey(cand.id, deviceType)) ?? 0;
          const slots = getMountedSlots(cand, deviceType).length;
          if (
            s > bestScore ||
            (s === bestScore &&
              (claims < bestClaims ||
                (claims === bestClaims &&
                  (slots > bestSlots || (slots === bestSlots && peer > bestPeer)))))
          ) {
            best = cand;
            bestScore = s;
            bestPeer = peer;
            bestClaims = claims;
            bestSlots = slots;
          }
        }
        recordMatch(g, best);
      }
    }
  }

  const mappedGroupSet = new Set(matchedDesignOfGroup.keys());
  const tiers = computeGroupTiers(topo, mappedGroupSet);

  // Pre-build partition blocks and link cable weights so both cohort co-location matching and pod resolution reuse them.
  const blocksByGroup = new Map<string, PartBlock[]>();
  for (const g of topo.groups) {
    const d = matchedDesignOfGroup.get(g.name);
    if (!d || !g.deviceType) continue;
    if (g.count > 0 && getMountedSlots(d, g.deviceType).length > 0) {
      blocksByGroup.set(g.name, buildPartitionBlocks(g));
    }
  }

  const bom = estimateTopoBom(lib, topo, {}, hw);
  const unitWeightOfLink = new Map<number, number>();
  for (const l of topo.links) {
    unitWeightOfLink.set(l.index, l.perPair || 1);
  }
  for (const row of bom.cableBom) {
    const linkSpec = topo.links[row.linkIndex] ?? topo.links.find((l) => l.name === row.link && l.links === row.links);
    if (linkSpec && row.links !== undefined && row.links > 0 && row.qty !== undefined && row.qty > 0) {
      unitWeightOfLink.set(linkSpec.index, (linkSpec.perPair || 1) * (row.qty / row.links));
    }
  }

  // 2. Pack groups sharing a RackDesign into DesignBundles (pairing co-located companions per cohort across distinct or shared deviceTypes).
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
    const needsCdu = designNeedsLiquidCdu(lib, design, metrics);
    const powerMaxW = externalBusbarDemandW(metrics);
    const needsPower = powerMaxW > EPS;

    const byDevType = new Map<string, VGroup[]>();
    const slotsByDevType = new Map<string, number>();
    for (const g of coGroups) {
      const dt = g.deviceType!;
      let list = byDevType.get(dt);
      if (!list) {
        list = [];
        byDevType.set(dt, list);
        slotsByDevType.set(dt, getMountedSlots(design, dt).length);
      }
      list.push(g);
    }

    const { cohorts, overflowWarnings } = partitionDesignCohorts({
      lib,
      topo,
      design,
      coGroups,
      byDevType,
      slotsByDevType,
      tiers,
      topoIndexByGroup,
      blocksByGroup,
      unitWeightOfLink,
    });
    baseWarnings.push(...overflowWarnings);

    for (const cohortGroups of cohorts) {
      const cohortByDevType = new Map<string, VGroup[]>();
      for (const g of cohortGroups) {
        const dt = g.deviceType!;
        const list = cohortByDevType.get(dt) ?? [];
        list.push(g);
        cohortByDevType.set(dt, list);
      }

      const slices: ResolvedGroupSlotSlice[] = [];
      for (const [dt, dtGroups] of cohortByDevType) {
        const allSlots = getMountedSlots(design, dt);
        const allPositions = allSlots.map((s) => s.u);
        const allMountKeys = allSlots.map((s) => s.mountKey);
        if (dtGroups.length === 1) {
          const g = dtGroups[0]!;
          slices.push({
            group: g,
            tier: tiers.get(g.name) ?? 0,
            topoOrder: topoIndexByGroup.get(g.name) ?? 0,
            uPositions: allPositions,
            mountKeys: allMountKeys,
          });
          continue;
        }

        const ordered = [...dtGroups].sort(
          (a, b) =>
            (tiers.get(b.name) ?? 0) - (tiers.get(a.name) ?? 0) ||
            (topoIndexByGroup.get(a.name) ?? 0) - (topoIndexByGroup.get(b.name) ?? 0),
        );
        const counts = allocateSharedSlots(ordered, allPositions.length);
        let cursor = 0;
        for (let k = 0; k < ordered.length; k++) {
          const g = ordered[k]!;
          const take = counts[k]!;
          const subPositions = allPositions.slice(cursor, cursor + take);
          const subMountKeys = allMountKeys.slice(cursor, cursor + take);
          cursor += take;
          slices.push({
            group: g,
            tier: tiers.get(g.name) ?? 0,
            topoOrder: topoIndexByGroup.get(g.name) ?? 0,
            uPositions: subPositions,
            mountKeys: subMountKeys,
          });
        }
      }

      const bundle: DesignBundle = {
        design,
        metrics,
        tileWidth,
        heightMm,
        needsCdu,
        needsPower,
        powerMaxW,
        rackCount: 0,
        groups: slices,
      };
      bundles.push(bundle);
      for (const sl of slices) {
        bundleOfGroup.set(sl.group.name, bundle);
        sliceOfGroup.set(sl.group.name, sl);
      }
    }
  }

  // Compute fabric tiers across bundles so rack-local intra-bundle companions (such as co-located OOB/mgmt switches
  // linking only to peers inside the same RackDesign) inherit their host bundle's tier without shifting inter-rack tiers.
  const fabricTiers = (() => {
    if (bundles.length <= 1) return tiers;
    const hasInterBundleLink = new Set<string>();
    const intraBundlePeers = new Map<string, string[]>();
    for (const l of topo.links) {
      if (l.from.group === l.to.group) continue;
      if (!mappedGroupSet.has(l.from.group) || !mappedGroupSet.has(l.to.group)) continue;
      const bf = bundleOfGroup.get(l.from.group);
      const bt = bundleOfGroup.get(l.to.group);
      if (!bf || !bt) continue;
      if (bf !== bt) {
        hasInterBundleLink.add(l.from.group);
        hasInterBundleLink.add(l.to.group);
      } else {
        let pf = intraBundlePeers.get(l.from.group);
        if (!pf) {
          pf = [];
          intraBundlePeers.set(l.from.group, pf);
        }
        if (!pf.includes(l.to.group)) pf.push(l.to.group);
        let pt = intraBundlePeers.get(l.to.group);
        if (!pt) {
          pt = [];
          intraBundlePeers.set(l.to.group, pt);
        }
        if (!pt.includes(l.from.group)) pt.push(l.from.group);
      }
    }

    const rackLocalCompanions = new Set<string>();
    for (const b of bundles) {
      if (b.groups.length <= 1) continue;
      if (!b.groups.some((sl) => hasInterBundleLink.has(sl.group.name))) continue;
      for (const sl of b.groups) {
        const gName = sl.group.name;
        if (!hasInterBundleLink.has(gName) && (intraBundlePeers.get(gName)?.length ?? 0) > 0) {
          rackLocalCompanions.add(gName);
        }
      }
    }
    if (rackLocalCompanions.size === 0) return tiers;

    const ft = new Map<string, number>();
    for (const g of topo.groups) {
      if (mappedGroupSet.has(g.name) && !rackLocalCompanions.has(g.name)) ft.set(g.name, 0);
    }
    for (let pass = 0; pass < ft.size; pass++) {
      let changed = false;
      for (const l of topo.links) {
        if (l.from.group === l.to.group) continue;
        const tf = ft.get(l.from.group);
        const tt = ft.get(l.to.group);
        if (tf === undefined || tt === undefined) continue;
        if (tt < tf + 1) {
          ft.set(l.to.group, tf + 1);
          changed = true;
        }
      }
      if (!changed) break;
    }

    for (let pass = 0; pass < rackLocalCompanions.size; pass++) {
      let resolvedAny = false;
      for (const comp of rackLocalCompanions) {
        if (ft.has(comp)) continue;
        const peers = intraBundlePeers.get(comp) ?? [];
        let minPeerTier = Infinity;
        for (const p of peers) {
          const pt = ft.get(p);
          if (pt !== undefined && pt < minPeerTier) minPeerTier = pt;
        }
        if (Number.isFinite(minPeerTier)) {
          ft.set(comp, minPeerTier);
          resolvedAny = true;
        }
      }
      if (!resolvedAny) break;
    }
    for (const comp of rackLocalCompanions) {
      if (!ft.has(comp)) ft.set(comp, 0);
    }
    for (const b of bundles) {
      for (const sl of b.groups) {
        sl.tier = ft.get(sl.group.name) ?? 0;
      }
    }
    return ft;
  })();

  // 3. Resolve bottom-up pod membership and instantiate LogicalRacks.

  const { podOfGroupBlocks, podCount } = resolvePodMembership(
    topo,
    bundles,
    fabricTiers,
    blocksByGroup,
    unitWeightOfLink,
  );

  const logicalRacks: LogicalRack[] = [];
  const runsByGroup = new Map<string, MemberRun[]>();
  const podGroupMap = new Map<number, StampGroupBlock[]>();
  const unpoddedBlocks: StampGroupBlock[] = [];

  for (let bundleIdx = 0; bundleIdx < bundles.length; bundleIdx++) {
    const bundle = bundles[bundleIdx];
    const activeSlices = bundle.groups.filter((sl) => sl.group.count > 0 && sl.uPositions.length > 0);
    if (activeSlices.length === 0) {
      bundle.rackCount = 0;
      continue;
    }

    const maxTier = activeSlices.reduce((m, s) => Math.max(m, s.tier), 0);
    const minTier = activeSlices.reduce((m, s) => Math.min(m, s.tier), maxTier);
    const minTopoOrder = activeSlices.reduce((m, s) => Math.min(m, s.topoOrder), Infinity);
    const rackSlices: LogicalRackGroupSlice[] = bundle.groups.map((sl) => ({
      group: sl.group,
      uAllAssigned: sl.uPositions,
      mountKeysAllAssigned: sl.mountKeys,
    }));
    const typicalW = bundle.metrics.typicalW;
    const maxW = bundle.metrics.maxW;
    const powerMaxW = bundle.powerMaxW;
    const bundleGroups = bundle.groups.map((sl) => sl.group);

    const isSlicePodded = (sl: ResolvedGroupSlotSlice): boolean => {
      const pods = podOfGroupBlocks.get(sl.group.name);
      return Boolean(pods && pods.length > 0 && pods.every((p) => p >= 0));
    };
    const poddedSlices = activeSlices.filter(isSlicePodded);
    const unpoddedCoSlices = activeSlices.filter((sl) => !isSlicePodded(sl));
    const usePodPacking =
      podCount > 0 &&
      poddedSlices.length > 0 &&
      unpoddedCoSlices.every((sl) => sl.group.partitions.length === 0);

    for (const sl of activeSlices) runsByGroup.set(sl.group.name, []);

    if (usePodPacking) {
      const podIdSet = new Set<number>();
      for (const sl of poddedSlices) {
        const pods = podOfGroupBlocks.get(sl.group.name)!;
        for (let i = 0; i < pods.length; i++) podIdSet.add(pods[i]);
      }
      const orderedPods = [...podIdSet].sort((a, b) => a - b);

      // Pre-bucket each podded slice's `PartBlock`s by `podId` in a single O(blocks) pass.
      const blocksOfSliceByPod = new Map<string, Map<number, PartBlock[]>>();
      for (const sl of poddedSlices) {
        const blocks = blocksByGroup.get(sl.group.name)!;
        const pods = podOfGroupBlocks.get(sl.group.name)!;
        const byPod = new Map<number, PartBlock[]>();
        for (let i = 0; i < blocks.length; i++) {
          const p = pods[i];
          let arr = byPod.get(p);
          if (!arr) {
            arr = [];
            byPod.set(p, arr);
          }
          arr.push(blocks[i]);
        }
        blocksOfSliceByPod.set(sl.group.name, byPod);
      }

      const unpoddedCursor = new Map<string, number>();
      for (const sl of unpoddedCoSlices) unpoddedCursor.set(sl.group.name, 0);

      let bundleTotalRacks = 0;
      for (let pOrdIdx = 0; pOrdIdx < orderedPods.length; pOrdIdx++) {
        const p = orderedPods[pOrdIdx];
        const isLastPod = pOrdIdx === orderedPods.length - 1;
        const firstRackIdx = logicalRacks.length;
        let podRacksNeeded = 0;
        for (const sl of poddedSlices) {
          const pBlocks = blocksOfSliceByPod.get(sl.group.name)?.get(p) ?? [];
          if (!pBlocks.length) continue;
          const { runs, racksUsed } = packBlocksIntoRuns(pBlocks, firstRackIdx, sl.uPositions.length);
          runsByGroup.get(sl.group.name)!.push(...runs);
          if (racksUsed > podRacksNeeded) podRacksNeeded = racksUsed;
        }
        for (const sl of unpoddedCoSlices) {
          const placed = unpoddedCursor.get(sl.group.name) ?? 0;
          const remTotal = sl.group.count - placed;
          if (remTotal <= 0) continue;
          const takeTotal = isLastPod ? remTotal : Math.min(remTotal, podRacksNeeded * sl.uPositions.length);
          if (takeTotal <= 0) continue;
          const chunkBlock: PartBlock = {
            blockIdx: 0,
            memberStart: placed,
            count: takeTotal,
            values: {},
            startIndices: {},
          };
          const { runs, racksUsed } = packBlocksIntoRuns([chunkBlock], firstRackIdx, sl.uPositions.length);
          runsByGroup.get(sl.group.name)!.push(...runs);
          unpoddedCursor.set(sl.group.name, placed + takeTotal);
          if (racksUsed > podRacksNeeded) podRacksNeeded = racksUsed;
        }
        if (podRacksNeeded === 0) continue;

        const podRacks: LogicalRack[] = new Array(podRacksNeeded);
        for (let k = 0; k < podRacksNeeded; k++) {
          const rk: LogicalRack = {
            idx: logicalRacks.length,
            bundleIdx,
            design: bundle.design,
            tileWidth: bundle.tileWidth,
            heightMm: bundle.heightMm,
            typicalW,
            maxW,
            powerMaxW,
            needsCdu: bundle.needsCdu,
            needsPower: bundle.needsPower,
            maxTier,
            minTier,
            slices: rackSlices,
            podId: p,
          };
          logicalRacks.push(rk);
          podRacks[k] = rk;
        }
        bundleTotalRacks += podRacksNeeded;

        let pList = podGroupMap.get(p);
        if (!pList) {
          pList = [];
          podGroupMap.set(p, pList);
        }
        pList.push({
          bundleIdx,
          groups: bundleGroups,
          tier: minTier,
          topoOrder: minTopoOrder,
          racks: podRacks,
        });
      }
      bundle.rackCount = bundleTotalRacks;
    } else {
      const firstRackIdx = logicalRacks.length;
      let totalRacksNeeded = 0;
      for (const sl of activeSlices) {
        const blocks = blocksByGroup.get(sl.group.name)!;
        const { runs, racksUsed } = packBlocksIntoRuns(blocks, firstRackIdx, sl.uPositions.length);
        runsByGroup.get(sl.group.name)!.push(...runs);
        if (racksUsed > totalRacksNeeded) totalRacksNeeded = racksUsed;
      }

      const bRacks: LogicalRack[] = new Array(totalRacksNeeded);
      for (let k = 0; k < totalRacksNeeded; k++) {
        const rk: LogicalRack = {
          idx: logicalRacks.length,
          bundleIdx,
          design: bundle.design,
          tileWidth: bundle.tileWidth,
          heightMm: bundle.heightMm,
          typicalW,
          maxW,
          powerMaxW,
          needsCdu: bundle.needsCdu,
          needsPower: bundle.needsPower,
          maxTier,
          minTier,
          slices: rackSlices,
          podId: -1,
        };
        logicalRacks.push(rk);
        bRacks[k] = rk;
      }
      bundle.rackCount = totalRacksNeeded;
      if (totalRacksNeeded > 0) {
        unpoddedBlocks.push({
          bundleIdx,
          groups: bundleGroups,
          tier: maxTier,
          topoOrder: minTopoOrder,
          racks: bRacks,
        });
      }
    }

    for (const sl of activeSlices) {
      const grpRuns = runsByGroup.get(sl.group.name)!;
      if (grpRuns.length > 1) grpRuns.sort((a, b) => a.memberStart - b.memberStart);
    }
  }

  // Build `GroupRackPlan[]` and emit spare-slot warnings from finalized `bundle.rackCount`.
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

  const podStamps: PodStamp[] = [...podGroupMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([podId, blocks]) => {
      const sortedBlocks = [...blocks].sort((a, b) => a.tier - b.tier || a.topoOrder - b.topoOrder);
      const signature = sortedBlocks.map((b) => `${b.bundleIdx}:${b.racks.length}`).join('|');
      return { podId, signature, blocks: sortedBlocks };
    });

  const graph = buildRackGraph(topo, unitWeightOfLink, runsByGroup, logicalRacks.length);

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
    podStamps,
    unpoddedBlocks,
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
    podStamps,
    unpoddedBlocks,
  } = cached;
  const warnings: string[] = [...cached.baseWarnings];
  const groupPlans: GroupRackPlan[] = cached.groupPlans.map((p) => ({
    ...p,
    coLocatedGroups: [...p.coLocatedGroups],
  }));

  // 4. Resolve sidecars, floorplan dimensions, and repeating canonical stamp templates.
  const sidecars = resolveInfraSidecars(lib, rackDesigns);
  const rawSpec = extractRawDcSpec(topo, options.dcSpec);
  const hasColoGrid = rawSpec.coloRows !== undefined && rawSpec.coloColumns !== undefined;
  const gridRows = hasColoGrid ? rawSpec.coloRows! : 1;
  const gridCols = hasColoGrid ? rawSpec.coloColumns! : 1;
  const coloCount = gridRows * gridCols;
  const hasColoKeys = hasColoGrid || rawSpec.coloPowerKw !== undefined;
  const coloPowerW = rawSpec.coloPowerKw !== undefined ? rawSpec.coloPowerKw * 1000 : undefined;
  const { tilesPerRow, rowPowerKw } = deriveTilesAndPowerSpec(rawSpec, logicalRacks, podStamps, sidecars);
  const rowPowerW = rowPowerKw * 1000;

  let { lowerUnits, upperChunks, totalMinRows } = buildRowPlanForSpec(
    podStamps,
    unpoddedBlocks,
    tilesPerRow,
    rowPowerW,
    sidecars,
    coloPowerW,
  );

  let minRowsPerColo = totalMinRows;
  let maxSingleUnitRows = 1;
  for (let i = 0; i < lowerUnits.length; i++) {
    if (lowerUnits[i].templates.length > maxSingleUnitRows) {
      maxSingleUnitRows = lowerUnits[i].templates.length;
    }
  }

  if (rawSpec.rowBlocks !== undefined && rawSpec.rowsPerBlock !== undefined) {
    minRowsPerColo = maxSingleUnitRows;
  } else if (coloCount > 1) {
    if (coloPowerW !== undefined) {
      let powerBatches = 0;
      let maxBatchRows = 0;
      let maxBatchW = 0;
      if (lowerUnits.length > 0) {
        let curRows = 0;
        let curW = 0;
        powerBatches = 1;
        for (let i = 0; i < lowerUnits.length; i++) {
          const u = lowerUnits[i];
          const uRows = u.templates.length;
          const uW = u.totalTypicalW;
          if (curRows > 0 && curW + uW > coloPowerW + EPS) {
            if (curRows > maxBatchRows) maxBatchRows = curRows;
            if (curW > maxBatchW) maxBatchW = curW;
            powerBatches += 1;
            curRows = uRows;
            curW = uW;
          } else {
            curRows += uRows;
            curW += uW;
          }
        }
        if (curRows > maxBatchRows) maxBatchRows = curRows;
        if (curW > maxBatchW) maxBatchW = curW;
      }
      if (upperChunks.length > 0) {
        let minUpperW = Infinity;
        for (let i = 0; i < upperChunks.length; i++) {
          const w = upperChunks[i].template.totalTypicalW;
          if (w < minUpperW) minUpperW = w;
        }
        if (powerBatches === 0) {
          minRowsPerColo =
            minUpperW > EPS
              ? Math.min(upperChunks.length, Math.max(1, Math.floor((coloPowerW + EPS) / minUpperW)))
              : upperChunks.length;
        } else {
          const extraSharedRows =
            minUpperW > EPS
              ? Math.floor(Math.max(0, coloPowerW + EPS - maxBatchW) / minUpperW)
              : upperChunks.length;
          minRowsPerColo = Math.max(
            maxSingleUnitRows,
            maxBatchRows + Math.min(upperChunks.length, extraSharedRows),
            Math.ceil(totalMinRows / Math.max(1, Math.min(coloCount, powerBatches))),
          );
        }
      } else if (coloCount > Math.max(1, powerBatches)) {
        minRowsPerColo = Math.max(maxSingleUnitRows, Math.ceil(totalMinRows / coloCount));
      } else {
        minRowsPerColo = Math.max(maxSingleUnitRows, maxBatchRows);
      }
    } else {
      minRowsPerColo = Math.max(maxSingleUnitRows, Math.ceil(totalMinRows / coloCount));
    }
  } else if (coloPowerW !== undefined) {
    let powerBatches = 0;
    let maxBatchRows = 0;
    let maxBatchW = 0;
    if (lowerUnits.length > 0) {
      let curRows = 0;
      let curW = 0;
      powerBatches = 1;
      for (let i = 0; i < lowerUnits.length; i++) {
        const u = lowerUnits[i];
        const uRows = u.templates.length;
        const uW = u.totalTypicalW;
        if (curRows > 0 && curW + uW > coloPowerW + EPS) {
          if (curRows > maxBatchRows) maxBatchRows = curRows;
          if (curW > maxBatchW) maxBatchW = curW;
          powerBatches += 1;
          curRows = uRows;
          curW = uW;
        } else {
          curRows += uRows;
          curW += uW;
        }
      }
      if (curRows > maxBatchRows) maxBatchRows = curRows;
      if (curW > maxBatchW) maxBatchW = curW;
    }
    if (powerBatches > 1) {
      if (upperChunks.length > 0) {
        let minUpperW = Infinity;
        for (let i = 0; i < upperChunks.length; i++) {
          const w = upperChunks[i].template.totalTypicalW;
          if (w < minUpperW) minUpperW = w;
        }
        const extraSharedRows =
          minUpperW > EPS
            ? Math.floor(Math.max(0, coloPowerW + EPS - maxBatchW) / minUpperW)
            : upperChunks.length;
        minRowsPerColo = Math.max(
          maxSingleUnitRows,
          maxBatchRows + Math.min(upperChunks.length, extraSharedRows),
          Math.ceil(totalMinRows / powerBatches),
        );
      } else {
        minRowsPerColo = Math.max(maxSingleUnitRows, maxBatchRows);
      }
    }
  }

  const effectiveDcSpec = deriveBlockGridSpec(rawSpec, tilesPerRow, rowPowerKw, minRowsPerColo);
  const rowBlocks = effectiveDcSpec.rowBlocks;
  const rowsPerBlock = effectiveDcSpec.rowsPerBlock;
  const plannedRowsPerColo = rowBlocks * rowsPerBlock;

  const finalEffectiveDcSpec: EffectiveDcFloorplanSpec =
    !hasColoGrid && rawSpec.coloPowerKw === undefined
      ? effectiveDcSpec
      : {
          ...(effectiveDcSpec.id ? { id: effectiveDcSpec.id } : {}),
          ...(hasColoGrid ? { coloRows: gridRows, coloColumns: gridCols } : {}),
          ...(rawSpec.coloPowerKw !== undefined ? { coloPowerKw: rawSpec.coloPowerKw } : {}),
          rowBlocks,
          rowsPerBlock,
          tilesPerRow,
          rowPowerKw: effectiveDcSpec.rowPowerKw,
        };

  // Single-row 1-colo hall (`1 × 1`, `plannedRowsPerColo === 1`, `<= 1` pod): merge upper tier into the single row when it fits.
  if (
    logicalRacks.length > 0 &&
    coloCount === 1 &&
    plannedRowsPerColo === 1 &&
    podStamps.length <= 1 &&
    upperChunks.length > 0 &&
    totalMinRows > 1
  ) {
    const allBlocks: StampGroupBlock[] = [
      ...podStamps.flatMap((p) => p.blocks),
      ...unpoddedBlocks.filter((b) => b.racks.length > 0),
    ];
    const mergedOneRow = buildCanonicalRowTemplate(allBlocks, sidecars);
    if (
      mergedOneRow.totalNeededTiles <= tilesPerRow + EPS &&
      mergedOneRow.totalTypicalW <= rowPowerW + EPS &&
      (coloPowerW === undefined || mergedOneRow.totalTypicalW <= coloPowerW + EPS)
    ) {
      lowerUnits = [
        {
          templates: [mergedOneRow],
          totalTypicalW: mergedOneRow.totalTypicalW,
          stampCount: podStamps.length,
        },
      ];
      upperChunks = [];
      totalMinRows = 1;
      maxSingleUnitRows = 1;
    }
  }

  const problems: string[] = [];
  if (rawSpec.incompleteColoGrid) {
    problems.push('dc.colo_rows and dc.colo_columns go together');
  }

  let maxNeededRowTiles = 0;
  let maxNeededRowW = 0;
  for (const unit of lowerUnits) {
    for (const tpl of unit.templates) {
      maxNeededRowTiles = Math.max(maxNeededRowTiles, Math.ceil(tpl.totalNeededTiles));
      maxNeededRowW = Math.max(maxNeededRowW, tpl.totalTypicalW);
    }
  }
  for (const uc of upperChunks) {
    maxNeededRowTiles = Math.max(maxNeededRowTiles, Math.ceil(uc.template.totalNeededTiles));
    maxNeededRowW = Math.max(maxNeededRowW, uc.template.totalTypicalW);
  }

  if (logicalRacks.length > 0 && problems.length === 0) {
    const widerRackBundles = bundles.filter((b) => b.rackCount > 0 && b.tileWidth > tilesPerRow + EPS);
    if (widerRackBundles.length > 0) {
      const seenDesigns = new Set<string>();
      for (const b of widerRackBundles) {
        if (seenDesigns.has(b.design.id)) continue;
        seenDesigns.add(b.design.id);
        problems.push(
          `rack design "${b.design.name}" requires ${b.tileWidth} tiles, exceeding tiles_per_row (${tilesPerRow})`,
        );
      }
    } else if (maxNeededRowTiles > tilesPerRow) {
      problems.push(
        `row requires ${maxNeededRowTiles} tiles (including support sidecars), exceeding tiles_per_row (${tilesPerRow})`,
      );
    }

    const overPowerBundles = bundles.filter((b) => b.rackCount > 0 && b.metrics.typicalW > rowPowerW + EPS);
    if (overPowerBundles.length > 0) {
      const seenDesigns = new Set<string>();
      for (const b of overPowerBundles) {
        if (seenDesigns.has(b.design.id)) continue;
        seenDesigns.add(b.design.id);
        problems.push(
          `rack design "${b.design.name}" draws ${(b.metrics.typicalW / 1000).toFixed(1)} kW typical, exceeding row_power_kw (${effectiveDcSpec.rowPowerKw} kW)`,
        );
      }
    } else if (maxNeededRowW > rowPowerW + EPS) {
      problems.push(
        `row draws ${(maxNeededRowW / 1000).toFixed(1)} kW typical (including support sidecars), exceeding row_power_kw (${effectiveDcSpec.rowPowerKw} kW)`,
      );
    }

    if (problems.length === 0) {
      if (maxSingleUnitRows > plannedRowsPerColo) {
        problems.push(
          `stamp requires ${maxSingleUnitRows} rows, exceeding ${plannedRowsPerColo} rows per colo (${rowBlocks} × ${rowsPerBlock})`,
        );
      }
      if (coloPowerW !== undefined && rawSpec.coloPowerKw !== undefined) {
        let maxSingleColoItemW = 0;
        for (let i = 0; i < lowerUnits.length; i++) {
          if (lowerUnits[i].totalTypicalW > maxSingleColoItemW) {
            maxSingleColoItemW = lowerUnits[i].totalTypicalW;
          }
        }
        for (let i = 0; i < upperChunks.length; i++) {
          if (upperChunks[i].template.totalTypicalW > maxSingleColoItemW) {
            maxSingleColoItemW = upperChunks[i].template.totalTypicalW;
          }
        }
        if (maxSingleColoItemW > coloPowerW + EPS) {
          problems.push(
            `stamp/row draws ${(maxSingleColoItemW / 1000).toFixed(1)} kW typical, exceeding colo_power_kw (${rawSpec.coloPowerKw} kW)`,
          );
        }
      }
    }
  }

  const rowTileDepthMm = Math.max(
    1200,
    ...bundles.map((b) => {
      const tpl = lib.racks.get(b.design.templateId);
      return tpl ? footprintTiles(tpl).deep * FLOOR_TILE_MM : 1200;
    }),
  );

  const blockWidthMm = rowsPerBlock * rowTileDepthMm + (rowsPerBlock + 1) * AISLE_WIDTH_MM;
  const blockDepthMm = Math.max(FLOOR_TILE_MM, tilesPerRow * FLOOR_TILE_MM);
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

  // 5. Place lower-tier stamps and upper-tier chunks onto either the compatibility single-colo hall or the fixed colo grid.
  let rowTemplatesByColo: readonly (readonly (CompiledRowTemplate | undefined)[])[] = [];
  let stampCountByColo: readonly number[] = [];

  if (problems.length === 0) {
    if (!hasColoKeys && totalMinRows <= plannedRowsPerColo) {
      rowTemplatesByColo = [
        assignTemplatesTo2DFloorplan(
          lowerUnits.map((u) => u.templates),
          upperChunks,
          rowBlocks,
          rowsPerBlock,
          tilesPerRow,
          rowTileDepthMm,
          graph,
        ),
      ];
      stampCountByColo = [lowerUnits.reduce((acc, u) => acc + u.stampCount, 0)];
    } else {
      const gridPlan = assignTemplatesAcrossColoGrid(
        lowerUnits,
        upperChunks,
        gridRows,
        gridCols,
        rowBlocks,
        rowsPerBlock,
        tilesPerRow,
        rowTileDepthMm,
        coloPowerW,
        room,
        graph,
      );
      if (!gridPlan.fits) {
        problems.push(
          `needs ${gridPlan.minNeededColos} colos, the DC has ${coloCount} (${gridRows} × ${gridCols})`,
        );
      } else {
        rowTemplatesByColo = gridPlan.rowTemplatesByColo;
        stampCountByColo = gridPlan.stampCountByColo;
      }
    }
  }

  const layoutId = options.layoutId ?? 'layout-1';
  const layoutName = (options.layoutName ?? topo.name).trim() || 'Generated layout';

  if (problems.length > 0) {
    return {
      layout: {
        schema: LAYOUT_SCHEMA,
        id: layoutId,
        name: layoutName,
        colos: [],
        assignments: [],
      },
      effectiveDcSpec: finalEffectiveDcSpec,
      coloSummaries: [],
      groupPlans,
      deviceLabels: [],
      mapping: [],
      cableStats: {
        crossRackCables: 0,
        inRackCables: 0,
        totalCrossRackLengthM: 0,
        averageCrossRackLengthM: 0,
        minCrossRackLengthM: 0,
        maxCrossRackLengthM: 0,
      },
      averageCableLengthM: 0,
      problems,
      warnings,
    };
  }

  // 6. Materialize fixed `gridRows × gridCols` `DcLayout` colos (`C01, C02, …` row-major with 3,000 mm corridors), rows, aisles, trays, and doors.
  const colos: Colo[] = new Array(coloCount);
  const coloPad = Math.max(2, String(coloCount).length);
  const rowPad = Math.max(2, String(plannedRowsPerColo).length);
  const coloPitchXMm = room.widthMm + COLO_CORRIDOR_MM;
  const coloPitchYMm = room.depthMm + COLO_CORRIDOR_MM;

  let globalRowSeq = 1;
  let aisleSeq = 1;
  let crossSeq = 1;
  let traySeq = 1;

  for (let cIdx = 0; cIdx < coloCount; cIdx++) {
    const rows: Row[] = [];
    const aisles: Aisle[] = [];
    const sequence: string[] = [];
    const trays: CableTray[] = [];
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
        const localRowIdx = b * rowsPerBlock + c;
        const rowName = `R${String(localRowIdx + 1).padStart(rowPad, '0')}`;
        const row: Row = {
          id: `row-${globalRowSeq++}`,
          name: rowName,
          tileCount: tilesPerRow,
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
          id: `cross-${crossSeq++}`,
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
      id: `door-${cIdx + 1}`,
      name: 'Entry',
      wall: 'south',
      offsetMm: Math.max(0, Math.round((room.widthMm - DOOR_WIDTH_MM) / 2)),
      widthMm: DOOR_WIDTH_MM,
      kind: 'entry',
      swing: 'in',
    };

    colos[cIdx] = {
      id: `colo-${cIdx + 1}`,
      name: `C${String(cIdx + 1).padStart(coloPad, '0')}`,
      x: (cIdx % gridCols) * coloPitchXMm,
      y: Math.floor(cIdx / gridCols) * coloPitchYMm,
      ...(rawSpec.coloPowerKw !== undefined ? { powerBudgetKw: rawSpec.coloPowerKw } : {}),
      room,
      whitespace,
      facilities: [],
      rows,
      aisles,
      sequence,
      trays,
      doors: [entryDoor],
    };
  }

  const baseLayout: DcLayout = {
    schema: LAYOUT_SCHEMA,
    id: layoutId,
    name: layoutName,
    colos,
    assignments: [],
  };

  // Every colo shares identical in-room row rectangles and overhead tray Y coordinates.
  const protoColo = colos[0];
  const protoPlan: FloorPlan = computeFloorPlan(protoColo);
  const protoRowRects = protoColo.rows.map((r) => protoPlan.rects.get(r.id)!);
  const crossBandYById = new Map<string, number>();
  for (const b of protoPlan.bands) {
    if (b.cross) crossBandYById.set(b.id, b.rect.y + b.rect.depthMm / 2);
  }
  const horizTrayYsList: number[] = [];
  for (const t of protoColo.trays) {
    if (t.floating && t.y !== undefined) {
      horizTrayYsList.push(t.y + t.widthMm / 2);
    } else if (t.overId) {
      const cy = crossBandYById.get(t.overId);
      if (cy !== undefined) horizTrayYsList.push(cy);
    }
  }
  const horizTrayYs = new Float64Array(horizTrayYsList);
  horizTrayYs.sort();

  const hasAnyCrossRackEdges = graph.edgeCount > 0 || graph.bicliques.length > 0;
  const hasExplicitCenter = topo.groups.some((g) => g.rowPosition === 'center');
  const shouldCenterPartialRows = hasAnyCrossRackEdges || hasExplicitCenter;

  // 7. Materialize final `RackAssignment[]`, sidecar `serves` pooling, `coloSummaries`, and `slotOfRack` in canonical `asc` order.
  const assignments: RackAssignment[] = [];
  const coloSummaries: SynthesizedColoSummary[] = new Array(coloCount);
  const slotOfRack: PhysicalSlotCoord[] = new Array(logicalRacks.length);
  const rowDirByRowName = new Map<string, 'asc' | 'desc'>();
  let rackSeq = 1;

  for (let cIdx = 0; cIdx < coloCount; cIdx++) {
    const colo = colos[cIdx];
    const coloTemplates = rowTemplatesByColo[cIdx];
    let coloRackCount = 0;
    let coloTypicalW = 0;
    let coloTilesUsed = 0;
    let coloPopulatedRows = 0;

    for (let rIdx = 0; rIdx < colo.rows.length; rIdx++) {
      const row = colo.rows[rIdx];
      rowDirByRowName.set(`${colo.name}-${row.name}`, 'asc');
      if (coloCount === 1) rowDirByRowName.set(row.name, 'asc');
      const tpl = coloTemplates[rIdx];
      if (!tpl || tpl.allItems.length === 0) continue;

      coloPopulatedRows += 1;
      let prevBaseLabel = '';
      let prevSuffix = 96;
      const allocUniqueRackLabel = (rowName: string, startTile: number): string => {
        const base = rackLabel(colo.name, rowName, startTile);
        if (base !== prevBaseLabel) {
          prevBaseLabel = base;
          prevSuffix = 96;
          return base;
        }
        prevSuffix += 1;
        return `${base}${String.fromCharCode(prevSuffix)}`;
      };

      const rowRect = protoRowRects[rIdx];
      const trayX = rowRect.x - AISLE_WIDTH_MM / 2;
      const legFromRackEdgeMm = AISLE_WIDTH_MM / 2;
      const dcRowCenterX = colo.x + rowRect.x + rowRect.widthMm * 0.5;

      const rowLiquidItAssignmentIds: string[] = [];
      const rowPowerItAssignmentIds: string[] = [];
      const rowCduAssignments: RackAssignment[] = [];
      const rowPowerAssignments: RackAssignment[] = [];

      const emitItemsAt = (items: readonly RowItemSpec[], initialTile: number): number => {
        let tileCursor = initialTile;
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

            const inRoomCenterY = rowRect.y + (startTile + it.rack.tileWidth / 2) * row.tileWidthMm;
            slotOfRack[it.rack.idx] = {
              assignmentIdx,
              coloIdx: cIdx,
              rowId: row.id,
              rowIdx: rIdx,
              startTile,
              trayX,
              legFromRackEdgeMm,
              centerY: inRoomCenterY,
              dcCenterX: dcRowCenterX,
              dcCenterY: colo.y + inRoomCenterY,
            };
            coloRackCount += 1;
            coloTypicalW += it.rack.typicalW;
            coloTilesUsed += it.rack.tileWidth;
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
            coloRackCount += 1;
            coloTypicalW += sidecars.cduTypicalW;
            coloTilesUsed += sidecars.cduTiles;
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
            coloRackCount += 1;
            coloTypicalW += sidecars.powerTypicalW;
            coloTilesUsed += sidecars.powerTiles;
            tileCursor += sidecars.powerTiles;
          }
        }
        return tileCursor;
      };

      const hasEnds = tpl.northItems.length > 0 || tpl.southItems.length > 0;
      if (hasEnds) {
        const northEnd = emitItemsAt(tpl.northItems, 0);
        const availInterior = Math.max(0, row.tileCount - tpl.northTiles - tpl.southTiles);
        const interiorStart = Math.max(
          northEnd,
          tpl.northTiles + Math.floor(Math.max(0, availInterior - tpl.interiorTiles) / 2),
        );
        const interiorEnd = emitItemsAt(tpl.interiorItems, interiorStart);
        if (tpl.southItems.length > 0) {
          const southStart = Math.max(interiorEnd, row.tileCount - tpl.southTiles);
          emitItemsAt(tpl.southItems, southStart);
        }
      } else {
        const startOffset = shouldCenterPartialRows
          ? Math.max(0, Math.floor((row.tileCount - tpl.totalNeededTiles) / 2))
          : 0;
        emitItemsAt(tpl.allItems, startOffset);
      }

      const linkSidecarsForRow = (infraList: RackAssignment[], targetItIds: readonly string[]) => {
        if (!infraList.length || !targetItIds.length) return;
        for (let sIdx = 0; sIdx < infraList.length; sIdx++) {
          infraList[sIdx].serves = [...targetItIds];
        }
      };
      linkSidecarsForRow(rowCduAssignments, rowLiquidItAssignmentIds);
      linkSidecarsForRow(rowPowerAssignments, rowPowerItAssignmentIds);
    }

    const totalRows = colo.rows.length;
    const powerBudgetKw = rawSpec.coloPowerKw;
    coloSummaries[cIdx] = {
      coloId: colo.id,
      name: colo.name,
      stampCount: stampCountByColo[cIdx] ?? 0,
      rackCount: coloRackCount,
      typicalW: coloTypicalW,
      rackPowerKw: coloTypicalW / 1000,
      ...(powerBudgetKw !== undefined
        ? {
            powerBudgetKw,
            sparePowerKw: (powerBudgetKw * 1000 - coloTypicalW) / 1000,
          }
        : {}),
      tilesUsed: coloTilesUsed,
      totalTiles: totalRows * tilesPerRow,
      populatedRows: coloPopulatedRows,
      totalRows,
      emptyRows: totalRows - coloPopulatedRows,
    };
  }

  const layout: DcLayout = {
    ...baseLayout,
    assignments,
  };

  // 8. Compute cable length stats and synthesize `device_labels` + `mapping` from final rack locations.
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

  return {
    layout,
    effectiveDcSpec: finalEffectiveDcSpec,
    coloSummaries,
    groupPlans,
    deviceLabels,
    mapping,
    cableStats,
    averageCableLengthM: cableStats.averageCrossRackLengthM,
    problems,
    warnings,
  };
}
