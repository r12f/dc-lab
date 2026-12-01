import { bomItem, cableRunItem } from '../design/bom-items';
import { effectiveLengthM, isCompatibleCableRun } from '../design/cabling';
import { computeRackMetrics, type RackMetrics } from '../design/metrics';
import { activeCableW, opticCounts } from '../design/optics';
import {
  basePlacementId,
  expandPlacements,
  isUnmountedPlacement,
  isUnmountedPlacementInstance,
  placementProblem,
  unitSystemProblem,
} from '../design/placement';
import { placedDevice } from '../design/sizing';
import type { Placement, RackDesign } from '../design/types';
import { isCoolingCategory, traitsOf } from '../device/categories';
import { powerInletGroup } from '../device/ports';
import type { DeviceDefinition } from '../device/types';
import { cableAssemblyPowerW, opticPowerW } from '../items/variants';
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
  topoOrder: number;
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

/**
 * True when `device` is an active IT consumer powered from a rack busbar rather than cordable AC PSU inlets:
 * excludes power suppliers (`pdu`, `power-shelf`, `dc-pdu`), cooling units (`cdu`, `chiller`), passive fillers,
 * and passive patch panels / fiber housings, and requires `powerInletGroup(device) === undefined` (`psus` omitted,
 * `psus.count === 0`, or `psus.inlet` naming a busbar).
 */
export function isBusbarFedDevice(device: DeviceDefinition): boolean {
  const traits = traitsOf(device.category);
  if (
    traits.suppliesPower ||
    traits.filler ||
    isCoolingCategory(device.category) ||
    device.category === 'patch-panel'
  ) {
    return false;
  }
  return !powerInletGroup(device);
}

function suppliesBusbarPower(device: DeviceDefinition): boolean {
  if (!traitsOf(device.category).suppliesPower) return false;
  return device.category === 'power-shelf' || Boolean(device.psus && /busbar/i.test(device.psus.inlet));
}

export function designNeedsPowerSidecar(
  lib: Library,
  design: RackDesign,
  metrics: RackMetrics = computeRackMetrics(lib, design),
): boolean {
  if (metrics.maxW <= 0) return false;
  const rack = lib.racks.get(design.templateId);
  let busbarMaxW = 0;
  let busbarSupplyW = 0;
  const busbarPlacementIds = new Set<string>();

  for (const p of design.placements) {
    if (rack && isUnmountedPlacement(lib, design, p)) continue;
    const dev = placedDevice(lib, design, p);
    if (!dev) continue;
    if (suppliesBusbarPower(dev)) {
      if (!rack || !placementProblem(lib, design, dev, p.mount, p.id)) {
        busbarSupplyW += dev.power.capacityW ?? 0;
      }
      continue;
    }
    if (!isBusbarFedDevice(dev)) continue;
    busbarPlacementIds.add(p.id);
    let devMaxW = Math.max(dev.power.typicalW, dev.power.maxW);
    for (const [opticId, n] of opticCounts(lib, dev, p)) {
      const optic = lib.optics.get(opticId);
      if (optic) devMaxW += opticPowerW(bomItem(lib, design, optic.id), optic) * n;
    }
    devMaxW += activeCableW(lib, design, dev, p);
    busbarMaxW += devMaxW;
  }

  if (busbarPlacementIds.size === 0) return false;

  if (design.cables.length > 0) {
    for (const c of design.cables) {
      if (!isCompatibleCableRun(lib, design, c)) continue;
      const media = lib.cableMedia.get(c.mediaId);
      if (!media) continue;
      const len = effectiveLengthM(lib, design, c);
      if (len <= 0) continue;
      const { item: cv } = cableRunItem(lib, design, c, len);
      const runW = cableAssemblyPowerW(cv, media) * c.quantity;
      if (runW <= 0) continue;
      const fromBusbar = c.from.some((e) => busbarPlacementIds.has(basePlacementId(e.placementId)));
      const toBusbar = c.to.some((e) => busbarPlacementIds.has(basePlacementId(e.placementId)));
      if (fromBusbar && toBusbar) busbarMaxW += runW;
      else if (fromBusbar || toBusbar) busbarMaxW += runW * 0.5;
    }
  }

  return busbarMaxW > EPS && busbarSupplyW < busbarMaxW - EPS;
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

  interface RawBlock {
    count: number;
    values: Readonly<Record<string, string>>;
  }
  const nParts = group.partitions.length;
  const rawBlocks: RawBlock[] = [];
  if (nParts === 0) {
    rawBlocks.push({ count: group.count, values: {} });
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
        if (subCount > 0) rawBlocks.push({ count: subCount, values: { ...curAcc } });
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
      for (let i = 0; i < rawBlocks.length; i++) totalBuilt += rawBlocks[i].count;
    } else {
      totalBuilt = -1;
    }
    if (totalBuilt !== group.count) {
      rawBlocks.length = 0;
      rawBlocks.push({ count: group.count, values: {} });
    }
  }

  const bucketCounters = new Map<string, number>();
  const out: PartBlock[] = new Array(rawBlocks.length);
  let memberCursor = 0;
  for (let bIdx = 0; bIdx < rawBlocks.length; bIdx++) {
    const blk = rawBlocks[bIdx];
    const startIndices: Record<string, number> = {};
    for (let d = 0; d < nParts; d++) {
      const p = group.partitions[d];
      const per = p.per;
      let bKey: string;
      if (per && per.length > 0) {
        let scope = blk.values[per[0]] ?? '';
        for (let k = 1; k < per.length; k++) scope += '\u0000' + (blk.values[per[k]] ?? '');
        bKey = `${p.key}\u0000${scope}\u0000${blk.values[p.key] ?? ''}`;
      } else {
        bKey = `${p.key}\u0000\u0000${blk.values[p.key] ?? ''}`;
      }
      const cur = bucketCounters.get(bKey) ?? 0;
      startIndices[p.key] = cur + 1;
      bucketCounters.set(bKey, cur + blk.count);
    }
    out[bIdx] = {
      blockIdx: bIdx,
      memberStart: memberCursor,
      count: blk.count,
      values: blk.values,
      startIndices,
    };
    memberCursor += blk.count;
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

  const evalKey = (
    values: Readonly<Record<string, string>>,
    indices: Readonly<Record<string, number>>,
    offset: number,
  ): string | undefined => {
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

function groupBlocksByPartitionKey(
  blocks: readonly PartBlock[],
  partKey: string,
): { bucketOfBlock: Int32Array; bucketCount: number } {
  const valToBucket = new Map<string, number>();
  const bucketOfBlock = new Int32Array(blocks.length);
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
  for (const b of bundles) {
    for (const sl of b.groups) bundleOfGroup.set(sl.group.name, b);
  }

  const mappedGroups = topo.groups.filter((g) => g.count > 0 && blocksByGroup.has(g.name));
  for (const g of mappedGroups) {
    podOfGroupBlocks.set(g.name, new Int32Array(blocksByGroup.get(g.name)!.length).fill(-1));
  }

  // 1. Seed pods from `tier === 0` partitioned groups.
  const baseGroups = mappedGroups.filter((g) => (tiers.get(g.name) ?? 0) === 0);
  const partBaseGroups = baseGroups.filter((g) => g.partitions.length > 0);
  if (partBaseGroups.length === 0) {
    return { podOfGroupBlocks, podCount: 0 };
  }

  let podCount = 0;
  const baseGroupOuterBuckets = new Map<string, { bucketOfBlock: Int32Array; bucketCount: number; firstPodId: number }>();

  for (let idx = 0; idx < partBaseGroups.length; idx++) {
    const g = partBaseGroups[idx];
    const blocks = blocksByGroup.get(g.name)!;
    const { bucketOfBlock, bucketCount } = groupBlocksByPartitionKey(blocks, g.partitions[0].key);
    const pods = podOfGroupBlocks.get(g.name)!;

    if (idx > 0) {
      // Check co-located same-bundle base group sharing identical outer partition arity, or direct tier-0 link concentration.
      const myBundle = bundleOfGroup.get(g.name);
      const coPartner = partBaseGroups
        .slice(0, idx)
        .find((prev) => bundleOfGroup.get(prev.name) === myBundle && baseGroupOuterBuckets.get(prev.name)?.bucketCount === bucketCount);
      if (coPartner) {
        const partnerFirst = baseGroupOuterBuckets.get(coPartner.name)!.firstPodId;
        for (let b = 0; b < blocks.length; b++) pods[b] = partnerFirst + bucketOfBlock[b];
        baseGroupOuterBuckets.set(g.name, { bucketOfBlock, bucketCount, firstPodId: partnerFirst });
        continue;
      }

      const prevNames = new Set(partBaseGroups.slice(0, idx).map((p) => p.name));
      const sameTierLinks = topo.links.filter(
        (l) =>
          (l.from.group === g.name && prevNames.has(l.to.group)) ||
          (l.to.group === g.name && prevNames.has(l.from.group)),
      );
      if (podCount >= 2 && sameTierLinks.length > 0) {
        const mapped = findConcentratedPodMapping(
          g,
          blocks,
          bucketOfBlock,
          bucketCount,
          sameTierLinks,
          unitWeightOfLink,
          blocksByGroup,
          podOfGroupBlocks,
        );
        if (mapped) {
          for (let b = 0; b < blocks.length; b++) {
            const p = mapped[bucketOfBlock[b]];
            pods[b] = p >= 0 ? p : podCount++;
          }
          baseGroupOuterBuckets.set(g.name, { bucketOfBlock, bucketCount, firstPodId: pods[0] ?? 0 });
          continue;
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
          const { bucketOfBlock, bucketCount } = groupBlocksByPartitionKey(blocks, g.partitions[0].key);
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
        const sharesPodBundle = (bundleOfGroup.get(g.name)?.groups.length ?? 0) > 1;
        if (explicitlyKeyed || sharesPodBundle) {
          pods.fill(0);
        }
        continue;
      }

      if (g.partitions.length > 0) {
        for (let d = 0; d < g.partitions.length; d++) {
          const { bucketOfBlock, bucketCount } = groupBlocksByPartitionKey(blocks, g.partitions[d].key);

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
    } else if (role === 'power' && m.supplyCapacityW > powerCapW) {
      powerDesign = d;
      powerCapW = m.supplyCapacityW;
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
      if (r.needsPower) powerMaxW += r.maxW;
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
    if (r.needsPower) powerMaxW += r.maxW;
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

function compilePodStampsToRowUnits(
  podStamps: readonly PodStamp[],
  tilesPerRow: number,
  rowPowerW: number,
  sidecars: InfraSidecarSpec,
): CompiledRowTemplate[][] {
  if (podStamps.length === 0) return [];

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

  const units: CompiledRowTemplate[][] = [];
  let pendingStamps: (readonly StampGroupBlock[])[] = [];
  let pendingItTiles = 0;
  let pendingItTypW = 0;
  let pendingLiqMaxW = 0;
  let pendingPwrMaxW = 0;

  const flushPending = () => {
    if (pendingStamps.length > 0) {
      units.push([buildRowTemplateFromStamps(pendingStamps, sidecars)]);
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
        if (combFp.neededTiles <= tilesPerRow + EPS && combFp.totalTypicalW <= rowPowerW + EPS) {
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
      units.push(splitStampIntoSubRows(st.blocks, s, sidecars));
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
    const nextPwrMaxW = pwrMaxW + (r.needsPower ? r.maxW : 0);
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
      pwrMaxW = r.needsPower ? r.maxW : 0;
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
): { lowerUnits: CompiledRowTemplate[][]; upperChunks: UpperRowChunk[]; totalMinRows: number } {
  const lowerUnits = compilePodStampsToRowUnits(podStamps, tilesPerRow, rowPowerW, sidecars);
  const upperChunks: UpperRowChunk[] = [];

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
        for (const tpl of packGroupBlockIntoRows(bb, tilesPerRow, rowPowerW, sidecars)) {
          lowerUnits.push([tpl]);
        }
      }
      for (const hb of higherBlocks) {
        for (const tpl of packGroupBlockIntoRows(hb, tilesPerRow, rowPowerW, sidecars)) {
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
      const packed = packGroupBlockIntoRows(ub, tilesPerRow, rowPowerW, sidecars);
      if (ub.tier === 0) {
        for (const tpl of packed) lowerUnits.push([tpl]);
      } else {
        for (const tpl of packed) upperChunks.push({ tier: ub.tier, template: tpl });
      }
    }
  }

  let lowerRows = 0;
  for (let i = 0; i < lowerUnits.length; i++) lowerRows += lowerUnits[i].length;
  const totalMinRows = Math.max(1, lowerRows + upperChunks.length);

  return { lowerUnits, upperChunks, totalMinRows };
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
      ? (r.maxW / sidecars.powerCapW) * sidecars.powerTiles
      : 0;
    const effTiles = r.tileWidth + cduFrac + pwrFrac;
    estTotalTiles += effTiles;

    const singleCduCount = r.needsCdu && sidecars.cduDesign && sidecars.cduCapW > 0
      ? Math.ceil((r.maxW - EPS) / sidecars.cduCapW)
      : 0;
    const singlePwrCount = r.needsPower && sidecars.powerDesign && sidecars.powerCapW > 0
      ? Math.ceil((r.maxW - EPS) / sidecars.powerCapW)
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

// ---------------------------------------------------------------------------
// 4. Exact Tray-Routed Cable Length Evaluation on `RackGraph`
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
    const planVertAndDx = dx < 1e-6 || blockOf[u] !== blockOf[v] || nHoriz === 0
      ? dx + Math.abs(ya - yb)
      : dx + bestVertViaHorizTrays(ya, yb, horizTrayYs);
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
    const outerPreferredName = (countOuterKeyUsers.get(p0.key) ?? 0) === 1
      ? p0.key
      : `${group.name}_${p0.key}`;
    const outerLabelName = pickUniqueLabelName(outerPreferredName);

    const buildLabelValuesForKey = (partKey: string): SynthesizedDeviceLabelValue[] => {
      const byVal = new Map<string, SlotRunSpec[]>();
      for (const run of runs) {
        const val = run.values[partKey] ?? '1';
        const sr = buildSlotRun(run.rackIdx, run.localSlotOffset, run.count);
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
      let matchedParentKey: string | undefined;
      for (let pj = pi - 1; pj >= 0; pj--) {
        const candParent = group.partitions[pj].key;
        const exactSetIndex = runs.every((run) => {
          const startIdx = run.startIndices[candParent];
          if (startIdx === undefined) return false;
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

  // 1. Resolve each VGroup -> target RackDesign.
  const matchedDesignOfGroup = new Map<string, RackDesign>();
  for (const g of topo.groups) {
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

  const mappedGroupSet = new Set(matchedDesignOfGroup.keys());
  const tiers = computeGroupTiers(topo, mappedGroupSet);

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
        slices.push({
          group: g,
          tier: tiers.get(g.name) ?? 0,
          topoOrder: topoIndexByGroup.get(g.name) ?? 0,
          uPositions: allPositions,
        });
        continue;
      }

      const ordered = [...dtGroups].sort((a, b) => (tiers.get(b.name) ?? 0) - (tiers.get(a.name) ?? 0));
      const activeCount = ordered.filter((g) => g.count > 0).length;
      if (allPositions.length < activeCount) {
        baseWarnings.push(
          `Rack design "${design.name}" has only ${allPositions.length} "${dt}" slot(s) for ${activeCount} co-located groups (${ordered.map((g) => g.name).join(', ')}); placing excess groups in dedicated racks of "${design.name}".`,
        );
        slices.push({
          group: ordered[0],
          tier: tiers.get(ordered[0].name) ?? 0,
          topoOrder: topoIndexByGroup.get(ordered[0].name) ?? 0,
          uPositions: allPositions,
        });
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
          topoOrder: topoIndexByGroup.get(ordered[k].name) ?? 0,
          uPositions: subPositions,
        });
      }
    }

    const needsCdu = designNeedsLiquidCdu(lib, design, metrics);
    const needsPower = designNeedsPowerSidecar(lib, design, metrics);
    const bundle: DesignBundle = {
      design,
      metrics,
      tileWidth,
      heightMm,
      needsCdu,
      needsPower,
      rackCount: 0,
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
        topoOrder: topoIndexByGroup.get(ov.group.name) ?? 0,
        uPositions: ov.allPositions,
      };
      const ovBundle: DesignBundle = {
        design,
        metrics,
        tileWidth,
        heightMm,
        needsCdu,
        needsPower,
        rackCount: 0,
        groups: [ovSlice],
      };
      bundles.push(ovBundle);
      bundleOfGroup.set(ov.group.name, ovBundle);
      sliceOfGroup.set(ov.group.name, ovSlice);
    }
  }

  // 3. Build partition blocks, compute link cable weights, resolve bottom-up pod membership, and instantiate LogicalRacks.
  const blocksByGroup = new Map<string, PartBlock[]>();
  for (const b of bundles) {
    for (const sl of b.groups) {
      if (sl.group.count > 0 && sl.uPositions.length > 0) {
        blocksByGroup.set(sl.group.name, buildPartitionBlocks(sl.group));
      }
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

  const { podOfGroupBlocks, podCount } = resolvePodMembership(
    topo,
    bundles,
    tiers,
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
    }));
    const typicalW = bundle.metrics.typicalW;
    const maxW = bundle.metrics.maxW;
    const bundleGroups = bundle.groups.map((sl) => sl.group);

    const allSlicesPodded =
      podCount > 0 &&
      activeSlices.every((sl) => {
        const pods = podOfGroupBlocks.get(sl.group.name);
        return Boolean(pods && pods.length > 0 && pods.every((p) => p >= 0));
      });

    for (const sl of activeSlices) runsByGroup.set(sl.group.name, []);

    if (allSlicesPodded) {
      const podIdSet = new Set<number>();
      for (const sl of activeSlices) {
        const pods = podOfGroupBlocks.get(sl.group.name)!;
        for (let i = 0; i < pods.length; i++) podIdSet.add(pods[i]);
      }
      const orderedPods = [...podIdSet].sort((a, b) => a - b);

      // Pre-bucket each slice's `PartBlock`s by `podId` in a single O(blocks) pass.
      const blocksOfSliceByPod = new Map<string, Map<number, PartBlock[]>>();
      for (const sl of activeSlices) {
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

      let bundleTotalRacks = 0;
      for (const p of orderedPods) {
        const firstRackIdx = logicalRacks.length;
        let podRacksNeeded = 0;
        for (const sl of activeSlices) {
          const pBlocks = blocksOfSliceByPod.get(sl.group.name)?.get(p) ?? [];
          if (!pBlocks.length) continue;
          const { runs, racksUsed } = packBlocksIntoRuns(pBlocks, firstRackIdx, sl.uPositions.length);
          runsByGroup.get(sl.group.name)!.push(...runs);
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
  const { tilesPerRow, rowPowerKw } = deriveTilesAndPowerSpec(rawSpec, logicalRacks, podStamps, sidecars);
  const rowPowerW = rowPowerKw * 1000;

  let { lowerUnits, upperChunks, totalMinRows } = buildRowPlanForSpec(
    podStamps,
    unpoddedBlocks,
    tilesPerRow,
    rowPowerW,
    sidecars,
  );

  const effectiveDcSpec = deriveBlockGridSpec(rawSpec, tilesPerRow, rowPowerKw, totalMinRows);
  const configuredRowBlocks = effectiveDcSpec.rowBlocks;
  let rowBlocks = configuredRowBlocks;
  const rowsPerBlock = effectiveDcSpec.rowsPerBlock;
  const configuredTotalRows = configuredRowBlocks * rowsPerBlock;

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

  let plannedTotalRows = configuredTotalRows;
  let minOverflowRows = 0;

  if (logicalRacks.length > 0 && totalMinRows > plannedTotalRows) {
    // When a single-row hall (`configuredTotalRows === 1`, `<= 1` pod) can fit all tiers together inside that row,
    // combine them into one canonical multi-group stamp row rather than overflowing `rowBlocks`.
    let combinedSingleRow = false;
    if (plannedTotalRows === 1 && podStamps.length <= 1 && upperChunks.length > 0) {
      const allBlocks: StampGroupBlock[] = [
        ...podStamps.flatMap((p) => p.blocks),
        ...unpoddedBlocks.filter((b) => b.racks.length > 0),
      ];
      const mergedOneRow = buildCanonicalRowTemplate(allBlocks, sidecars);
      if (mergedOneRow.totalNeededTiles <= tilesPerRow + EPS && mergedOneRow.totalTypicalW <= rowPowerW + EPS) {
        lowerUnits = [[mergedOneRow]];
        upperChunks = [];
        totalMinRows = 1;
        combinedSingleRow = true;
      }
    }
    if (!combinedSingleRow) {
      minOverflowRows = totalMinRows;
      rowBlocks = Math.ceil(totalMinRows / rowsPerBlock);
      plannedTotalRows = rowBlocks * rowsPerBlock;
    }
  }

  if (rowBlocks > configuredRowBlocks) {
    warnings.push(
      `Hall capacity overflow: topology requires ${minOverflowRows} rows at ${tilesPerRow} tiles/row and ${effectiveDcSpec.rowPowerKw} kW/row, exceeding ${configuredRowBlocks} × ${rowsPerBlock} = ${configuredTotalRows} configured row(s); expanded row blocks to place all racks.`,
    );
  }

  const rowTileDepthMm = Math.max(
    1200,
    ...bundles.map((b) => {
      const tpl = lib.racks.get(b.design.templateId);
      return tpl ? footprintTiles(tpl).deep * FLOOR_TILE_MM : 1200;
    }),
  );

  let maxNeededRowTiles = 0;
  for (const unit of lowerUnits) {
    for (const tpl of unit) maxNeededRowTiles = Math.max(maxNeededRowTiles, Math.ceil(tpl.totalNeededTiles));
  }
  for (const uc of upperChunks) {
    maxNeededRowTiles = Math.max(maxNeededRowTiles, Math.ceil(uc.template.totalNeededTiles));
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

  // 5. Place upper-tier chunks at the 2D `L1` center and lower-tier stamp rows across `(rowBlocks × rowsPerBlock)`.
  const rowTemplates = assignTemplatesTo2DFloorplan(
    lowerUnits,
    upperChunks,
    rowBlocks,
    rowsPerBlock,
    actualTilesPerRow,
    rowTileDepthMm,
    graph,
  );

  // 6. Materialize `DcLayout` rows, hot/cold aisles, cross-aisles, overhead data trays, and room geometry.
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

  const hasAnyCrossRackEdges = graph.edgeCount > 0 || graph.bicliques.length > 0;
  const hasExplicitCenter = topo.groups.some((g) => g.rowPosition === 'center');
  const shouldCenterPartialRows = hasAnyCrossRackEdges || hasExplicitCenter;

  // 7. Materialize final `RackAssignment[]`, sidecar `serves` pooling, and `slotOfRack` in canonical north-to-south (`asc`) order.
  const assignments: RackAssignment[] = [];
  const slotOfRack: PhysicalSlotCoord[] = new Array(logicalRacks.length);
  const rowDirByRowName = new Map<string, 'asc' | 'desc'>();
  let rackSeq = 1;

  for (let rIdx = 0; rIdx < rows.length; rIdx++) {
    const row = rows[rIdx];
    rowDirByRowName.set(row.name, 'asc');
    const tpl = rowTemplates[rIdx];
    if (!tpl || tpl.allItems.length === 0) continue;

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

    const rowRect = plan.rects.get(row.id)!;
    const trayX = rowRect.x - AISLE_WIDTH_MM / 2;
    const legFromRackEdgeMm = AISLE_WIDTH_MM / 2;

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
