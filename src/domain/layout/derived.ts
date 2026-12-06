import { assignmentDesignWarnings, rackDesignCableWarnings } from '../design/issues';
import { computeRackMetrics, type RackMetrics } from '../design/metrics';
import { withItemSpecs } from '../items/variants';
import type { Library } from '../library/library';
import { rackRole, type RackRole } from '../rack/types';
import { formatPower } from '../units';
import { displayRackLabel, displayRowName, duplicateColoRowNames } from './assign';
import { coloOverlaps } from './colos';
import {
  crossCablePowerSplitByAssignment,
  crossCableWarnings,
  type CrossCablePowerDelta,
} from './cross-cables';
import { facilityCapacityKw, facilityDevice, facilityUnknownDeviceWarning, type FacilityLoads } from './facility-load';
import { computeFloorPlan, type FloorPlan } from './floor-plan';
import type { InfraGroup, InfraRole } from './infra';
import { dcItem, type ColoMetrics, type DcMetrics, type RowMetrics } from './metrics';
import { assignmentProblem, tileWidthOf, type DesignLookup } from './tiles';
import type { Aisle, Colo, DcLayout, Facility, RackAssignment, Row } from './types';

const EPS = 1e-9;

export const EMPTY_ASSIGNMENTS: readonly RackAssignment[] = [];
export const EMPTY_STRINGS: readonly string[] = [];
export const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
export const EMPTY_CROSS_SPLIT_MAP: ReadonlyMap<string, CrossCablePowerDelta> = new Map();
export const EMPTY_CROSS_POWER_MAP: ReadonlyMap<string, number> = new Map();
export const EMPTY_FACILITY_SHARES: FacilityLoads['facility'] = new Map();
export const EMPTY_NUMBER_MAP: ReadonlyMap<string, number> = new Map();
export const EMPTY_FACILITY_LOADS: FacilityLoads = {
  rowDemandKw: new Map(),
  aisleHeatKw: new Map(),
  aisleChillerKw: new Map(),
  facility: new Map(),
  warnings: [],
};

export interface InfraTableRow {
  readonly key: string;
  readonly warn: boolean;
  readonly head: string;
  readonly serves: string;
  readonly capLoad: string;
}

export interface DuplicateNamesPair {
  readonly duplicateRowNames: ReadonlySet<string>;
  readonly duplicateRackLabels: ReadonlySet<string>;
}

interface DesignInfo {
  readonly rm: RackMetrics;
  readonly cableWarnings: readonly string[];
  readonly width: number;
  readonly role: RackRole;
}

interface RowWarningEntry {
  readonly text: string;
  readonly dupRow?: string;
  readonly dupRack?: string;
}

interface OrderedInfraGroup {
  readonly firstSeq: number;
  readonly group: InfraGroup;
  readonly tableRow: InfraTableRow;
  readonly warning?: string;
}

export interface RowDerived {
  readonly row: Row;
  readonly coloId: string;
  readonly rackCount: number;
  readonly tilesUsed: number;
  readonly typicalW: number;
  readonly maxW: number;
  readonly weightKg: number;
  readonly demandKw: number;
  readonly chillerKw: number;
  readonly pduCount: number;
  readonly hasProblem: boolean;
  readonly metrics: RowMetrics;
  readonly warnings: readonly RowWarningEntry[];
  readonly localInfraValid: boolean;
  readonly powerGroups: readonly OrderedInfraGroup[];
  readonly cduGroups: readonly OrderedInfraGroup[];
}

export interface ColoDerived {
  readonly colo: Colo;
  readonly bomItems: DcLayout['bomItems'];
  readonly plan: FloorPlan;
  readonly aisleById: ReadonlyMap<string, Aisle>;
  readonly rowMapById: ReadonlyMap<string, Row>;
  readonly dupRowNames: ReadonlySet<string>;
  readonly duplicateNames: DuplicateNamesPair;
  readonly facilityTypicalW: number;
  readonly facilityMaxW: number;
  readonly facilityWeightKg: number;
  readonly aisleHeatKw: ReadonlyMap<string, number>;
  readonly aisleChillerKw: ReadonlyMap<string, number>;
  readonly facilityShares: FacilityLoads['facility'];
  readonly feedLoads: FacilityLoads;
  readonly facilityWarnings: readonly string[];
  readonly rowWarnings: readonly RowWarningEntry[];
  readonly budgetWarning?: string;
  readonly metrics: ColoMetrics;
}

interface LinkedInfraCluster {
  readonly rowIds: ReadonlySet<string>;
  readonly powerGroups: readonly OrderedInfraGroup[];
  readonly cduGroups: readonly OrderedInfraGroup[];
}

export interface LayoutDerived {
  readonly lib: Library;
  readonly designs: DesignLookup;
  readonly layout: DcLayout;
  readonly assignmentsRef: readonly RackAssignment[];
  readonly index: {
    readonly byId: ReadonlyMap<string, RackAssignment>;
    readonly byRow: ReadonlyMap<string, readonly RackAssignment[]>;
  };
  readonly seqById: ReadonlyMap<string, number>;
  readonly nextSeq: number;
  readonly rowById: ReadonlyMap<string, Row>;
  readonly coloByRowId: ReadonlyMap<string, Colo>;
  readonly pduCountByRow: ReadonlyMap<string, number>;
  readonly designInfoById: ReadonlyMap<string, DesignInfo | null>;
  readonly designCounts: ReadonlyMap<string, number>;
  readonly designMetrics: ReadonlyMap<string, RackMetrics>;
  readonly designCableWarnings: ReadonlyMap<string, readonly string[]>;
  readonly designWidths: ReadonlyMap<string, number>;
  readonly roleByDesign: ReadonlyMap<string, RackRole>;
  readonly itDesignIndex: ReadonlyMap<string, number>;
  readonly labelCounts: ReadonlyMap<string, number>;
  readonly racksByLabel: ReadonlyMap<string, ReadonlySet<string>>;
  readonly duplicateRackLabels: ReadonlySet<string>;
  readonly explicitServesIds: ReadonlySet<string>;
  readonly crossEndpointIds: ReadonlySet<string>;
  readonly crossPowerSplitMap: ReadonlyMap<string, CrossCablePowerDelta>;
  readonly crossPowerMap: ReadonlyMap<string, number>;
  readonly crossWarnings: readonly string[];
  readonly overlaps: { readonly ids: Set<string>; readonly warnings: string[] };
  readonly rowsById: ReadonlyMap<string, RowDerived>;
  readonly colosById: ReadonlyMap<string, ColoDerived>;
  readonly linkedInfra: LinkedInfraCluster;
  readonly infraGroupsByRole: {
    readonly power: readonly InfraGroup[];
    readonly cdu: readonly InfraGroup[];
  };
  readonly powerGroupByInfraId: ReadonlyMap<string, InfraGroup>;
  readonly cduGroupByInfraId: ReadonlyMap<string, InfraGroup>;
  readonly infraTableRows: readonly InfraTableRow[];
  readonly facilityLoads: FacilityLoads;
  readonly metrics: DcMetrics;
  /** Row IDs whose `RowDerived` was computed in this `buildLayoutDerived` call (for incremental verification). */
  readonly recomputedRowIds: ReadonlySet<string>;
  /** Colo IDs whose `ColoDerived` was computed in this `buildLayoutDerived` call (for incremental verification). */
  readonly recomputedColoIds: ReadonlySet<string>;
}

function shallowEqualArray<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function setsEqual<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const x of a) {
    if (!b.has(x)) return false;
  }
  return true;
}

function sameDelta(a: CrossCablePowerDelta | undefined, b: CrossCablePowerDelta | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.totalW === b.totalW && a.busbarW === b.busbarW && a.cordW === b.cordW;
}

function sameFacilityShares(
  a: FacilityLoads['facility'],
  b: FacilityLoads['facility'],
): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [fid, va] of a) {
    const vb = b.get(fid);
    if (!vb || va.loadKw !== vb.loadKw || va.capacityKw !== vb.capacityKw || va.shares.length !== vb.shares.length) {
      return false;
    }
    for (let i = 0; i < va.shares.length; i++) {
      if (va.shares[i]!.id !== vb.shares[i]!.id || va.shares[i]!.kw !== vb.shares[i]!.kw) return false;
    }
  }
  return true;
}

function diffAssignments(
  prevArr: readonly RackAssignment[],
  nextArr: readonly RackAssignment[],
): {
  removed: RackAssignment[];
  added: RackAssignment[];
  orderPreserved: boolean;
} {
  if (prevArr === nextArr) return { removed: [], added: [], orderPreserved: true };
  const prevLen = prevArr.length;
  const nextLen = nextArr.length;
  const minLen = prevLen < nextLen ? prevLen : nextLen;
  let prefix = 0;
  while (prefix < minLen && prevArr[prefix] === nextArr[prefix]) prefix++;
  if (prefix === prevLen && prefix === nextLen) {
    return { removed: [], added: [], orderPreserved: true };
  }
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    prevArr[prevLen - 1 - suffix] === nextArr[nextLen - 1 - suffix]
  ) {
    suffix++;
  }
  const prevEnd = prevLen - suffix;
  const nextEnd = nextLen - suffix;
  if (prefix === prevEnd) {
    return { removed: [], added: nextArr.slice(prefix, nextEnd), orderPreserved: suffix === 0 };
  }
  if (prefix === nextEnd) {
    return { removed: prevArr.slice(prefix, prevEnd), added: [], orderPreserved: true };
  }
  if (prevEnd - prefix === 1 && nextEnd - prefix === 1) {
    return {
      removed: [prevArr[prefix]!],
      added: [nextArr[prefix]!],
      orderPreserved: prevArr[prefix]!.id === nextArr[prefix]!.id,
    };
  }
  const prevIndexInMid = new Map<RackAssignment, number>();
  for (let i = prefix; i < prevEnd; i++) {
    prevIndexInMid.set(prevArr[i]!, i);
  }
  const keptPrev = new Set<RackAssignment>();
  const added: RackAssignment[] = [];
  let lastKeptIdx = -1;
  let orderPreserved = true;
  let sawAdded = false;
  for (let j = prefix; j < nextEnd; j++) {
    const item = nextArr[j]!;
    const pIdx = prevIndexInMid.get(item);
    if (pIdx !== undefined) {
      keptPrev.add(item);
      if (pIdx < lastKeptIdx || sawAdded) orderPreserved = false;
      lastKeptIdx = pIdx;
    } else {
      added.push(item);
      sawAdded = true;
    }
  }
  if (sawAdded && suffix > 0) orderPreserved = false;
  const removed: RackAssignment[] = [];
  for (let i = prefix; i < prevEnd; i++) {
    const item = prevArr[i]!;
    if (!keptPrev.has(item)) removed.push(item);
  }
  return { removed, added, orderPreserved };
}

function buildInfraGroupsForSubset(
  role: InfraRole,
  infraRacks: readonly RackAssignment[],
  byId: ReadonlyMap<string, RackAssignment>,
  byRow: ReadonlyMap<string, readonly RackAssignment[]>,
  seqById: ReadonlyMap<string, number>,
  rowById: ReadonlyMap<string, Row>,
  coloByRowId: ReadonlyMap<string, Colo>,
  infoOf: (designId: string) => DesignInfo | undefined,
  crossPowerSplit: ReadonlyMap<string, CrossCablePowerDelta>,
  prevTableRowsByKey?: ReadonlyMap<string, InfraTableRow>,
): OrderedInfraGroup[] {
  if (infraRacks.length === 0) return [];
  const orderedInfra =
    infraRacks.length > 1
      ? [...infraRacks].sort((a, b) => (seqById.get(a.id) ?? 0) - (seqById.get(b.id) ?? 0))
      : infraRacks;
  const roleOf = (a: RackAssignment): RackRole => infoOf(a.designId)?.role ?? 'it';
  const widthOf = (a: RackAssignment): number => infoOf(a.designId)?.width ?? 1;

  const servedOf = (infra: RackAssignment): RackAssignment[] => {
    if (infra.serves) {
      const out: RackAssignment[] = [];
      for (let k = 0; k < infra.serves.length; k++) {
        const target = byId.get(infra.serves[k]!);
        if (target && roleOf(target) === 'it') out.push(target);
      }
      return out;
    }
    const rowList = byRow.get(infra.rowId) ?? EMPTY_ASSIGNMENTS;
    const idx = rowList.indexOf(infra);
    if (idx < 0) return [];
    const out: RackAssignment[] = [];
    for (const dir of [-1, 1] as const) {
      let prev = infra;
      let prevEnd = prev.startTile + widthOf(prev);
      for (let j = idx + dir; j >= 0 && j < rowList.length; j += dir) {
        const cur = rowList[j]!;
        const curEnd = cur.startTile + widthOf(cur);
        const gap = dir > 0 ? Math.abs(prevEnd - cur.startTile) : Math.abs(curEnd - prev.startTile);
        if (gap > EPS) break;
        const r = roleOf(cur);
        if (r === role) break;
        if (r === 'it') out.push(cur);
        prev = cur;
        prevEnd = curEnd;
      }
    }
    return out.sort((a, b) => a.startTile - b.startTile);
  };

  const parent = new Map<string, string>();
  for (const a of orderedInfra) parent.set(a.id, a.id);
  const find = (x: string): string => {
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r)!;
    let cur = x;
    while (parent.get(cur) !== r) {
      const next = parent.get(cur)!;
      parent.set(cur, r);
      cur = next;
    }
    return r;
  };

  const servedMap = new Map<string, RackAssignment[]>();
  const owner = new Map<string, string>();
  for (const a of orderedInfra) {
    const served = servedOf(a);
    servedMap.set(a.id, served);
    for (const it of served) {
      const o = owner.get(it.id);
      if (o) parent.set(find(a.id), find(o));
      else owner.set(it.id, a.id);
    }
  }

  const groups = new Map<
    string,
    { firstSeq: number; group: InfraGroup; itSet: Set<string>; capacityW: number }
  >();
  for (const a of orderedInfra) {
    const root = find(a.id);
    let entry = groups.get(root);
    if (!entry) {
      entry = {
        firstSeq: seqById.get(a.id) ?? 0,
        group: { role, infraIds: [], itIds: [], capacityKw: 0, loadKw: 0, ok: true },
        itSet: new Set(),
        capacityW: 0,
      };
      groups.set(root, entry);
    }
    const { group: g, itSet } = entry;
    g.infraIds.push(a.id);
    const rm = infoOf(a.designId)?.rm;
    entry.capacityW += role === 'power' ? (rm?.busbarSupplyCapacityW ?? 0) : (rm?.coolingCapacityKw ?? 0) * 1000;
    for (const it of servedMap.get(a.id)!) {
      if (!itSet.has(it.id)) {
        itSet.add(it.id);
        g.itIds.push(it.id);
      }
    }
  }

  const labelOf = (id: string): string => {
    const a = byId.get(id);
    return a ? displayRackLabel(a, rowById.get(a.rowId), coloByRowId.get(a.rowId)) : id;
  };
  const what = role === 'power' ? 'supply' : 'cooling';
  const headPrefix = role === 'power' ? 'Power' : 'CDU';

  const out: OrderedInfraGroup[] = [];
  for (const { firstSeq, group: g, capacityW } of groups.values()) {
    g.capacityKw = capacityW / 1000;
    let loadW = 0;
    for (let i = 0; i < g.itIds.length; i++) {
      const a = byId.get(g.itIds[i]!);
      if (!a) continue;
      const rm = infoOf(a.designId)?.rm;
      const cross = crossPowerSplit.get(a.id);
      if (role === 'power') {
        const busbarDemandW = (rm?.busbarMaxW ?? 0) + (cross?.busbarW ?? 0);
        const inRackBusbarSupplyW = rm?.busbarSupplyCapacityW ?? 0;
        loadW += Math.max(0, busbarDemandW - inRackBusbarSupplyW);
      } else {
        loadW += (rm?.maxW ?? 0) + (cross?.totalW ?? 0);
      }
    }
    g.loadKw = loadW / 1000;
    g.ok = g.capacityKw + EPS >= g.loadKw;

    const key = `${g.role}:${g.infraIds.join()}`;
    const infraNames = g.infraIds.map(labelOf).join(' + ');
    const itNames = g.itIds.map(labelOf).join(', ');
    const warnFlag = !(g.ok && g.itIds.length > 0);
    const head = `${headPrefix} ${infraNames}`;
    const serves = itNames || '—';
    const capLoad = `${g.capacityKw.toFixed(1)} / ${g.loadKw.toFixed(1)} kW`;
    const prevRow = prevTableRowsByKey?.get(key);
    const tableRow: InfraTableRow =
      prevRow &&
      prevRow.warn === warnFlag &&
      prevRow.head === head &&
      prevRow.serves === serves &&
      prevRow.capLoad === capLoad
        ? prevRow
        : { key, warn: warnFlag, head, serves, capLoad };

    let warning: string | undefined;
    if (g.itIds.length === 0) {
      warning = `${infraNames}: serves no IT rack`;
    } else if (!g.ok) {
      warning = `${infraNames}: ${what} ${formatPower(g.capacityKw * 1000)} < ${formatPower(g.loadKw * 1000)} max of ${itNames}`;
    }

    out.push({ firstSeq, group: g, tableRow, warning });
  }
  return out;
}

function computeRowDerived(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
  colo: Colo,
  row: Row,
  inRow: readonly RackAssignment[],
  pduCount: number,
  multiColo: boolean,
  dupRowsInColo: ReadonlySet<string>,
  duplicateRackLabels: ReadonlySet<string>,
  crossPowerSplit: ReadonlyMap<string, CrossCablePowerDelta>,
  infoOf: (designId: string) => DesignInfo | undefined,
  byId: ReadonlyMap<string, RackAssignment>,
  byRow: ReadonlyMap<string, readonly RackAssignment[]>,
  seqById: ReadonlyMap<string, number>,
  rowById: ReadonlyMap<string, Row>,
  coloByRowId: ReadonlyMap<string, Colo>,
  localInfraValid: boolean,
  prevRow?: RowDerived,
): RowDerived {
  const coloName = colo.name.trim() || colo.id;
  const rowTrimmed = row.name.trim();
  const rowLabel = multiColo ? `${coloName} · ${displayRowName(row)}` : displayRowName(row);
  const warnings: RowWarningEntry[] = [];
  let hasProblem = false;

  if (!rowTrimmed) {
    hasProblem = true;
    warnings.push({
      text: multiColo ? `${coloName}: Unnamed row: row name cannot be empty` : 'Unnamed row: row name cannot be empty',
    });
  } else if (dupRowsInColo.has(rowTrimmed)) {
    hasProblem = true;
    warnings.push({
      text: multiColo ? `${coloName}: Duplicate row name "${rowTrimmed}"` : `Duplicate row name "${rowTrimmed}"`,
      dupRow: rowTrimmed,
    });
  }

  let tilesUsed = 0;
  let typicalW = 0;
  let maxW = 0;
  let weightKg = 0;
  let demandKw = 0;
  let chillerKw = 0;
  let maxPrevEnd = -Infinity;
  const powerInfra: RackAssignment[] = [];
  const cduInfra: RackAssignment[] = [];

  for (let i = 0; i < inRow.length; i++) {
    const a = inRow[i]!;
    const rackTrimmed = a.label.trim();
    if (!rackTrimmed) {
      hasProblem = true;
      warnings.push({ text: `${rowLabel} tile ${Math.floor(a.startTile) + 1}: rack label cannot be empty` });
    } else if (duplicateRackLabels.has(rackTrimmed)) {
      hasProblem = true;
      warnings.push({ text: `Duplicate rack label "${rackTrimmed}"`, dupRack: rackTrimmed });
    }

    const info = infoOf(a.designId);
    if (!info) {
      const width = tileWidthOf(lib, undefined);
      const end = a.startTile + width;
      if (end > maxPrevEnd) maxPrevEnd = end;
      hasProblem = true;
      tilesUsed += width;
      warnings.push({ text: `${rackTrimmed || displayRackLabel(a, row, colo)}: unknown rack design` });
      continue;
    }

    const { rm, width, role } = info;
    if (localInfraValid) {
      if (role === 'power') powerInfra.push(a);
      else if (role === 'cdu') cduInfra.push(a);
    }
    const end = a.startTile + width;
    const nextStart = i + 1 < inRow.length ? inRow[i + 1]!.startTile : Infinity;
    const needsCheck =
      a.startTile < -EPS ||
      end > row.tileCount + EPS ||
      maxPrevEnd > a.startTile + EPS ||
      nextStart < end - EPS;
    if (needsCheck) {
      const problem = assignmentProblem(lib, designs, layout, row, a.startTile, a.designId, a.id, inRow);
      if (problem) {
        hasProblem = true;
        warnings.push({ text: `${rackTrimmed || displayRackLabel(a, row, colo)}: ${problem}` });
      }
    }
    if (end > maxPrevEnd) maxPrevEnd = end;

    const crossDelta = crossPowerSplit.get(a.id);
    const crossW = crossDelta?.totalW ?? 0;
    const designWarns = assignmentDesignWarnings(rm, info.cableWarnings, crossDelta ?? 0);
    if (designWarns.length > 0) {
      hasProblem = true;
      const shownRackLabel = rackTrimmed || displayRackLabel(a, row, colo);
      for (const w of designWarns) {
        warnings.push({ text: `${shownRackLabel}: ${w}` });
      }
    }

    tilesUsed += width;
    typicalW += rm.typicalW + crossW;
    maxW += rm.maxW + crossW;
    weightKg += rm.totalWeightKg;
    if (role !== 'power') {
      demandKw += (rm.maxW + crossW) / 1000;
      if (role === 'chiller') chillerKw += rm.coolingCapacityKw;
    }
  }

  const budgetW = row.powerBudgetKw * 1000;
  if (typicalW > budgetW) {
    hasProblem = true;
    warnings.push({ text: `${rowLabel}: ${(typicalW / 1000).toFixed(1)} kW exceeds ${row.powerBudgetKw} kW budget` });
  }

  const prevMetrics = prevRow?.metrics;
  const metrics: RowMetrics =
    prevMetrics &&
    prevMetrics.rowId === row.id &&
    prevMetrics.coloId === colo.id &&
    prevMetrics.tilesUsed === tilesUsed &&
    prevMetrics.typicalW === typicalW &&
    prevMetrics.budgetW === budgetW &&
    prevMetrics.demandKw === demandKw &&
    prevMetrics.pduCount === pduCount &&
    Boolean(prevMetrics.hasProblem) === hasProblem
      ? prevMetrics
      : {
          rowId: row.id,
          coloId: colo.id,
          tilesUsed,
          typicalW,
          budgetW,
          demandKw,
          pduCount,
          ...(hasProblem ? { hasProblem: true } : {}),
        };

  let prevTableMap: Map<string, InfraTableRow> | undefined;
  if (prevRow && (powerInfra.length > 0 || cduInfra.length > 0)) {
    prevTableMap = new Map();
    for (const pg of prevRow.powerGroups) prevTableMap.set(pg.tableRow.key, pg.tableRow);
    for (const cg of prevRow.cduGroups) prevTableMap.set(cg.tableRow.key, cg.tableRow);
  }

  const powerGroups = localInfraValid
    ? buildInfraGroupsForSubset(
        'power',
        powerInfra,
        byId,
        byRow,
        seqById,
        rowById,
        coloByRowId,
        infoOf,
        crossPowerSplit,
        prevTableMap,
      )
    : [];
  const cduGroups = localInfraValid
    ? buildInfraGroupsForSubset(
        'cdu',
        cduInfra,
        byId,
        byRow,
        seqById,
        rowById,
        coloByRowId,
        infoOf,
        crossPowerSplit,
        prevTableMap,
      )
    : [];

  return {
    row,
    coloId: colo.id,
    rackCount: inRow.length,
    tilesUsed,
    typicalW,
    maxW,
    weightKg,
    demandKw,
    chillerKw,
    pduCount,
    hasProblem,
    metrics,
    warnings,
    localInfraValid,
    powerGroups,
    cduGroups,
  };
}

function computeColoDerived(
  lib: Library,
  layout: DcLayout,
  colo: Colo,
  multiColo: boolean,
  hasOverlapProblem: boolean,
  duplicateRackLabels: ReadonlySet<string>,
  rowsById: ReadonlyMap<string, RowDerived>,
  prevColo?: ColoDerived,
): ColoDerived {
  const sameGeometry =
    prevColo !== undefined &&
    prevColo.colo.whitespace === colo.whitespace &&
    prevColo.colo.rows === colo.rows &&
    prevColo.colo.aisles === colo.aisles &&
    prevColo.colo.sequence === colo.sequence;
  const plan = sameGeometry ? prevColo.plan : computeFloorPlan(colo);
  const aisleById =
    prevColo && prevColo.colo.aisles === colo.aisles
      ? prevColo.aisleById
      : new Map(colo.aisles.map((a) => [a.id, a]));
  const rowMapById =
    prevColo && prevColo.colo.rows === colo.rows
      ? prevColo.rowMapById
      : new Map(colo.rows.map((r) => [r.id, r]));
  const dupRowNames =
    prevColo && prevColo.colo.rows === colo.rows ? prevColo.dupRowNames : duplicateColoRowNames(colo);
  const duplicateNames: DuplicateNamesPair =
    prevColo &&
    prevColo.duplicateNames.duplicateRowNames === dupRowNames &&
    prevColo.duplicateNames.duplicateRackLabels === duplicateRackLabels
      ? prevColo.duplicateNames
      : { duplicateRowNames: dupRowNames, duplicateRackLabels };

  const coloName = colo.name.trim() || colo.id;
  let rackCount = 0;
  let tilesUsed = 0;
  let totalTiles = 0;
  let emptyRows = 0;
  let typicalW = 0;
  let maxW = 0;
  let weightKg = 0;
  let hasProblem = hasOverlapProblem;
  const reportedDupRows = new Set<string>();
  const rowWarnings: RowWarningEntry[] = [];

  for (let i = 0; i < colo.rows.length; i++) {
    const row = colo.rows[i]!;
    const rd = rowsById.get(row.id)!;
    totalTiles += row.tileCount;
    if (rd.rackCount === 0) emptyRows++;
    rackCount += rd.rackCount;
    tilesUsed += rd.tilesUsed;
    typicalW += rd.typicalW;
    maxW += rd.maxW;
    weightKg += rd.weightKg;
    if (rd.hasProblem) hasProblem = true;
    for (let wIdx = 0; wIdx < rd.warnings.length; wIdx++) {
      const entry = rd.warnings[wIdx]!;
      if (entry.dupRow !== undefined) {
        if (reportedDupRows.has(entry.dupRow)) continue;
        reportedDupRows.add(entry.dupRow);
      }
      rowWarnings.push(entry);
    }
  }

  const budgetW = colo.powerBudgetKw !== undefined ? colo.powerBudgetKw * 1000 : undefined;
  let spareW: number | undefined;
  let budgetWarning: string | undefined;
  if (budgetW !== undefined) {
    spareW = budgetW - typicalW;
    if (typicalW > budgetW) {
      hasProblem = true;
      budgetWarning = `${coloName}: ${(typicalW / 1000).toFixed(1)} kW exceeds ${colo.powerBudgetKw} kW budget`;
    }
  }

  let facilityTypicalW = 0;
  let facilityMaxW = 0;
  let facilityWeightKg = 0;
  if (prevColo && prevColo.colo.facilities === colo.facilities && prevColo.bomItems === layout.bomItems) {
    facilityTypicalW = prevColo.facilityTypicalW;
    facilityMaxW = prevColo.facilityMaxW;
    facilityWeightKg = prevColo.facilityWeightKg;
  } else {
    for (const f of colo.facilities) {
      const d = facilityDevice(lib, f);
      if (!d) continue;
      const specd = withItemSpecs(d, dcItem(lib, layout, d.id));
      facilityTypicalW += specd.power.typicalW;
      facilityMaxW += specd.power.maxW;
      facilityWeightKg += specd.weightKg;
    }
  }

  // Per-colo hot-aisle heat & PDU/cooling facility shares (using cached per-row `demandKw` & `chillerKw`).
  let aisleHeatKw: ReadonlyMap<string, number> = EMPTY_NUMBER_MAP;
  let aisleChillerKw: ReadonlyMap<string, number> = EMPTY_NUMBER_MAP;
  const hotAisles = colo.aisles.filter((x) => x.kind === 'hot');
  if (hotAisles.length > 0) {
    const heatMap = new Map<string, number>();
    const chillMap = new Map<string, number>();
    const hotNonCrossIds = new Set<string>();
    for (const a of hotAisles) {
      heatMap.set(a.id, 0);
      chillMap.set(a.id, 0);
      if (!a.cross) hotNonCrossIds.add(a.id);
    }
    if (hotNonCrossIds.size > 0) {
      const seqIdx = new Map(colo.sequence.map((id, idx) => [id, idx]));
      for (const r of colo.rows) {
        const idx = seqIdx.get(r.id);
        const neighborId = idx !== undefined ? colo.sequence[r.frontFacing === 'east' ? idx - 1 : idx + 1] : undefined;
        if (!neighborId || !hotNonCrossIds.has(neighborId)) continue;
        const rd = rowsById.get(r.id)!;
        heatMap.set(neighborId, heatMap.get(neighborId)! + rd.demandKw);
        chillMap.set(neighborId, chillMap.get(neighborId)! + rd.chillerKw);
      }
      for (const a of hotAisles) {
        heatMap.set(a.id, Math.max(0, heatMap.get(a.id)! - chillMap.get(a.id)!));
      }
    }
    aisleHeatKw = heatMap;
    aisleChillerKw = chillMap;
  }

  let facilityShares: FacilityLoads['facility'] = EMPTY_FACILITY_SHARES;
  let facilityWarnings: readonly string[] = EMPTY_STRINGS;
  if (colo.facilities.length > 0) {
    const nextShares: FacilityLoads['facility'] = new Map();
    const nextFacilityWarnings: string[] = [];
    const coloRowTargets = new Map(colo.rows.map((r) => [r.id, rowsById.get(r.id)?.demandKw ?? 0]));
    const coloAisleTargets = new Map(hotAisles.map((a) => [a.id, aisleHeatKw.get(a.id) ?? 0]));
    const share = (
      kind: 'pdu' | 'cooling',
      targets: Map<string, number>,
      linksOf: (f: Facility) => string[] | undefined,
    ) => {
      const fs = colo.facilities.filter((f) => f.kind === kind);
      if (fs.length === 0) return;
      const fanIn = new Map<string, number>();
      for (const f of fs) {
        for (const id of linksOf(f) ?? []) {
          if (targets.has(id)) fanIn.set(id, (fanIn.get(id) ?? 0) + 1);
        }
      }
      for (const f of fs) {
        const shares = (linksOf(f) ?? [])
          .filter((id) => targets.has(id))
          .map((id) => ({ id, kw: targets.get(id)! / fanIn.get(id)! }));
        const loadKw = shares.reduce((n, s) => n + s.kw, 0);
        const capacityKw = facilityCapacityKw(lib, f);
        nextShares.set(f.id, { loadKw, capacityKw, shares });
        const prefix = multiColo ? `${coloName} · ${f.name}` : f.name;
        const unknownWarning = facilityUnknownDeviceWarning(lib, f, prefix);
        if (unknownWarning) {
          hasProblem = true;
          nextFacilityWarnings.push(unknownWarning);
        }
        const what = kind === 'pdu' ? 'feeds' : 'cools';
        if (capacityKw !== undefined && loadKw > capacityKw + EPS) {
          nextFacilityWarnings.push(`${prefix}: ${what} ${loadKw.toFixed(1)} kW but max is ${capacityKw} kW`);
        }
      }
    };
    share('pdu', coloRowTargets, (f) => f.rowIds);
    share('cooling', coloAisleTargets, (f) => f.aisleIds);
    if (prevColo && sameFacilityShares(prevColo.facilityShares, nextShares)) {
      facilityShares = prevColo.facilityShares;
    } else {
      facilityShares = nextShares;
    }
    facilityWarnings =
      prevColo && shallowEqualArray(prevColo.facilityWarnings, nextFacilityWarnings)
        ? prevColo.facilityWarnings
        : nextFacilityWarnings;
  }

  const feedLoads: FacilityLoads =
    colo.facilities.length === 0
      ? EMPTY_FACILITY_LOADS
      : prevColo && prevColo.facilityShares === facilityShares
        ? prevColo.feedLoads
        : {
            rowDemandKw: new Map(),
            aisleHeatKw: new Map(),
            aisleChillerKw: new Map(),
            facility: facilityShares,
            warnings: [],
          };

  const prevMetrics = prevColo?.metrics;
  const metrics: ColoMetrics =
    prevMetrics &&
    prevMetrics.coloId === colo.id &&
    prevMetrics.name === coloName &&
    prevMetrics.rackCount === rackCount &&
    prevMetrics.tilesUsed === tilesUsed &&
    prevMetrics.totalTiles === totalTiles &&
    prevMetrics.emptyRows === emptyRows &&
    prevMetrics.typicalW === typicalW &&
    prevMetrics.maxW === maxW &&
    prevMetrics.weightKg === weightKg &&
    prevMetrics.powerBudgetKw === colo.powerBudgetKw &&
    prevMetrics.budgetW === budgetW &&
    prevMetrics.spareW === spareW &&
    Boolean(prevMetrics.hasProblem) === hasProblem
      ? prevMetrics
      : {
          coloId: colo.id,
          name: coloName,
          rackCount,
          tilesUsed,
          totalTiles,
          emptyRows,
          typicalW,
          maxW,
          weightKg,
          ...(hasProblem ? { hasProblem: true } : {}),
          ...(colo.powerBudgetKw !== undefined ? { powerBudgetKw: colo.powerBudgetKw, budgetW } : {}),
          ...(spareW !== undefined ? { spareW } : {}),
        };

  return {
    colo,
    bomItems: layout.bomItems,
    plan,
    aisleById,
    rowMapById,
    dupRowNames,
    duplicateNames,
    facilityTypicalW,
    facilityMaxW,
    facilityWeightKg,
    aisleHeatKw,
    aisleChillerKw,
    facilityShares,
    feedLoads,
    facilityWarnings,
    rowWarnings,
    budgetWarning,
    metrics,
  };
}

/**
 * Incrementally computes all derived layout indexes, per-row metrics/warnings/sidecar coverage, per-colo metrics/plans,
 * facility loads, and DC totals, reusing unchanged per-row and per-colo objects with referential stability (`===`).
 */
export function buildLayoutDerived(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
  prev?: LayoutDerived,
): LayoutDerived {
  if (
    prev &&
    prev.lib === lib &&
    prev.designs === designs &&
    prev.layout === layout &&
    prev.assignmentsRef === layout.assignments
  ) {
    return prev;
  }

  const canIncremental = Boolean(prev && prev.lib === lib && prev.designs === designs);
  const base = canIncremental ? prev : undefined;
  if (base && base.layout.colos === layout.colos && base.assignmentsRef === layout.assignments && base.layout.crossCables === layout.crossCables && base.layout.bomItems === layout.bomItems) {
    return {
      ...base,
      layout,
      recomputedRowIds: EMPTY_STRING_SET,
      recomputedColoIds: EMPTY_STRING_SET,
    };
  }

  // 1. Colo & row structural maps (`O(1)` reuse when `layout.colos === base.layout.colos`).
  const sameColos = Boolean(base && base.layout.colos === layout.colos);
  let rowById: ReadonlyMap<string, Row>;
  let coloByRowId: ReadonlyMap<string, Colo>;
  let pduCountByRow: ReadonlyMap<string, number>;
  let overlaps: { readonly ids: Set<string>; readonly warnings: string[] };
  if (sameColos && base) {
    rowById = base.rowById;
    coloByRowId = base.coloByRowId;
    pduCountByRow = base.pduCountByRow;
    overlaps = base.overlaps;
  } else {
    const rMap = new Map<string, Row>();
    const cMap = new Map<string, Colo>();
    const pMap = new Map<string, number>();
    for (const c of layout.colos) {
      for (const r of c.rows) {
        rMap.set(r.id, r);
        cMap.set(r.id, c);
      }
      for (const f of c.facilities) {
        if (f.kind !== 'pdu') continue;
        for (const rid of f.rowIds ?? []) {
          pMap.set(rid, (pMap.get(rid) ?? 0) + 1);
        }
      }
    }
    rowById = rMap;
    coloByRowId = cMap;
    pduCountByRow = pMap;
    overlaps = coloOverlaps(layout);
  }

  // 2. Diff assignments & update `byId`, `byRow`, `seqById`, `designCounts`, `labelCounts`, `explicitServesIds`.
  const dirtyRowIds = new Set<string>();
  const dirtyColoIds = new Set<string>();

  let byId: ReadonlyMap<string, RackAssignment>;
  let byRow: ReadonlyMap<string, readonly RackAssignment[]>;
  let seqById: ReadonlyMap<string, number>;
  let nextSeq: number;
  let designCounts: ReadonlyMap<string, number>;
  const designInfoById = new Map<string, DesignInfo | null>(base?.designInfoById);
  let labelCounts: ReadonlyMap<string, number>;
  let racksByLabel: ReadonlyMap<string, ReadonlySet<string>>;
  let duplicateRackLabels: ReadonlySet<string>;
  let explicitServesIds: ReadonlySet<string>;
  let diffRemoved: RackAssignment[] = [];
  let diffAdded: RackAssignment[] = [];
  let seqRebuilt = false;

  const ensureDesignInfo = (infoMap: Map<string, DesignInfo | null>, designId: string): DesignInfo | undefined => {
    if (infoMap.has(designId)) return infoMap.get(designId) ?? undefined;
    const d = designs(designId);
    if (!d) {
      infoMap.set(designId, null);
      return undefined;
    }
    const rack = lib.racks.get(d.templateId);
    const entry: DesignInfo = {
      rm: computeRackMetrics(lib, d),
      cableWarnings: rackDesignCableWarnings(lib, d),
      width: tileWidthOf(lib, d),
      role: rack ? rackRole(rack.kind) : 'it',
    };
    infoMap.set(designId, entry);
    return entry;
  };

  if (base) {
    const diff = diffAssignments(base.assignmentsRef, layout.assignments);
    diffRemoved = diff.removed;
    diffAdded = diff.added;

    if (diffRemoved.length === 0 && diffAdded.length === 0) {
      byId = base.index.byId;
      byRow = base.index.byRow;
      seqById = base.seqById;
      nextSeq = base.nextSeq;
      designCounts = base.designCounts;
      labelCounts = base.labelCounts;
      racksByLabel = base.racksByLabel;
      duplicateRackLabels = base.duplicateRackLabels;
      explicitServesIds = base.explicitServesIds;
    } else {
      const mutById = new Map(base.index.byId);
      const mutByRow = new Map(base.index.byRow);
      const mutDesignCounts = new Map(base.designCounts);
      const mutLabelCounts = new Map(base.labelCounts);
      const mutRacksByLabel = new Map<string, ReadonlySet<string>>(base.racksByLabel);
      const mutExplicitServes = new Set(base.explicitServesIds);

      const touchedRows = new Set<string>();
      const changedDupLabels = new Set<string>();

      for (const a of diffRemoved) {
        if (mutById.get(a.id) === a) mutById.delete(a.id);
        touchedRows.add(a.rowId);
        dirtyRowIds.add(a.rowId);
        const prevCount = mutDesignCounts.get(a.designId) ?? 0;
        if (prevCount <= 1) mutDesignCounts.delete(a.designId);
        else mutDesignCounts.set(a.designId, prevCount - 1);

        const trimmed = a.label.trim();
        if (trimmed) {
          const lc = mutLabelCounts.get(trimmed) ?? 0;
          if (lc === 2) changedDupLabels.add(trimmed);
          if (lc <= 1) mutLabelCounts.delete(trimmed);
          else mutLabelCounts.set(trimmed, lc - 1);

          const prevSet = mutRacksByLabel.get(trimmed);
          if (prevSet) {
            const copy = new Set(prevSet);
            copy.delete(a.id);
            if (copy.size === 0) mutRacksByLabel.delete(trimmed);
            else mutRacksByLabel.set(trimmed, copy);
          }
        }
        mutExplicitServes.delete(a.id);
      }

      for (const a of diffAdded) {
        mutById.set(a.id, a);
        touchedRows.add(a.rowId);
        dirtyRowIds.add(a.rowId);
        mutDesignCounts.set(a.designId, (mutDesignCounts.get(a.designId) ?? 0) + 1);
        ensureDesignInfo(designInfoById, a.designId);

        const trimmed = a.label.trim();
        if (trimmed) {
          const lc = mutLabelCounts.get(trimmed) ?? 0;
          if (lc === 1) changedDupLabels.add(trimmed);
          mutLabelCounts.set(trimmed, lc + 1);

          const prevSet = mutRacksByLabel.get(trimmed);
          const copy = prevSet ? new Set(prevSet) : new Set<string>();
          copy.add(a.id);
          mutRacksByLabel.set(trimmed, copy);
        }
        if (a.serves !== undefined) mutExplicitServes.add(a.id);
      }

      if (diff.orderPreserved) {
        const mutSeq = new Map(base.seqById);
        nextSeq = base.nextSeq;
        const removedById = new Map(diffRemoved.map((r) => [r.id, r]));
        for (const a of diffAdded) {
          if (removedById.has(a.id)) {
            // In-place update (`moveAssignments`, `relabelAssignment`, `setServes`, `changeDesigns`): keep existing seqOrder.
            if (!mutSeq.has(a.id)) mutSeq.set(a.id, nextSeq++);
          } else {
            mutSeq.set(a.id, nextSeq++);
          }
        }
        for (const a of diffRemoved) {
          if (!mutById.has(a.id)) mutSeq.delete(a.id);
        }
        seqById = mutSeq;
      } else {
        seqRebuilt = true;
        const mutSeq = new Map<string, number>();
        for (let i = 0; i < layout.assignments.length; i++) {
          mutSeq.set(layout.assignments[i]!.id, i);
        }
        nextSeq = layout.assignments.length;
        seqById = mutSeq;
      }

      // Rebuild `byRow` ONLY for `touchedRows`.
      const rebuiltRows = new Map<string, RackAssignment[]>();
      for (const rid of touchedRows) rebuiltRows.set(rid, []);
      for (let i = 0; i < layout.assignments.length; i++) {
        const a = layout.assignments[i]!;
        const bucket = rebuiltRows.get(a.rowId);
        if (bucket) bucket.push(a);
      }
      for (const [rid, list] of rebuiltRows) {
        if (list.length === 0) {
          mutByRow.delete(rid);
        } else {
          list.sort((a, b) => a.startTile - b.startTile);
          mutByRow.set(rid, list);
        }
      }

      if (changedDupLabels.size === 0) {
        duplicateRackLabels = base.duplicateRackLabels;
      } else {
        const nextDup = new Set(base.duplicateRackLabels);
        for (const lbl of changedDupLabels) {
          if ((mutLabelCounts.get(lbl) ?? 0) > 1) nextDup.add(lbl);
          else nextDup.delete(lbl);
          for (const aid of mutRacksByLabel.get(lbl) ?? EMPTY_STRING_SET) {
            const owner = mutById.get(aid);
            if (owner) dirtyRowIds.add(owner.rowId);
          }
          for (const aid of base.racksByLabel.get(lbl) ?? EMPTY_STRING_SET) {
            const prevOwner = base.index.byId.get(aid);
            if (prevOwner) dirtyRowIds.add(prevOwner.rowId);
          }
        }
        duplicateRackLabels = nextDup;
      }

      byId = mutById;
      byRow = mutByRow;
      designCounts = mutDesignCounts;
      labelCounts = mutLabelCounts;
      racksByLabel = mutRacksByLabel;
      explicitServesIds = mutExplicitServes;
    }
  } else {
    const mutById = new Map<string, RackAssignment>();
    const rawByRow = new Map<string, RackAssignment[]>();
    const mutSeq = new Map<string, number>();
    const mutDesignCounts = new Map<string, number>();
    const mutLabelCounts = new Map<string, number>();
    const mutRacksByLabel = new Map<string, Set<string>>();
    const dupSet = new Set<string>();
    const mutExplicitServes = new Set<string>();

    for (let i = 0; i < layout.assignments.length; i++) {
      const a = layout.assignments[i]!;
      mutById.set(a.id, a);
      mutSeq.set(a.id, i);
      let rowList = rawByRow.get(a.rowId);
      if (!rowList) {
        rowList = [];
        rawByRow.set(a.rowId, rowList);
      }
      rowList.push(a);
      mutDesignCounts.set(a.designId, (mutDesignCounts.get(a.designId) ?? 0) + 1);
      ensureDesignInfo(designInfoById, a.designId);

      const trimmed = a.label.trim();
      if (trimmed) {
        const lc = (mutLabelCounts.get(trimmed) ?? 0) + 1;
        mutLabelCounts.set(trimmed, lc);
        if (lc === 2) dupSet.add(trimmed);
        let idSet = mutRacksByLabel.get(trimmed);
        if (!idSet) {
          idSet = new Set<string>();
          mutRacksByLabel.set(trimmed, idSet);
        }
        idSet.add(a.id);
      }
      if (a.serves !== undefined) mutExplicitServes.add(a.id);
    }
    nextSeq = layout.assignments.length;
    const mutByRow = new Map<string, readonly RackAssignment[]>();
    for (const [rid, list] of rawByRow) {
      list.sort((a, b) => a.startTile - b.startTile);
      mutByRow.set(rid, list);
    }
    byId = mutById;
    byRow = mutByRow;
    seqById = mutSeq;
    designCounts = mutDesignCounts;
    labelCounts = mutLabelCounts;
    racksByLabel = mutRacksByLabel;
    duplicateRackLabels = dupSet;
    explicitServesIds = mutExplicitServes;
  }

  // 3. Derived design maps (`designMetrics`, `designCableWarnings`, `designWidths`, `roleByDesign`, `itDesignIndex`)
  //    preserved by reference whenever the set of active design IDs is unchanged!
  let designMetrics: ReadonlyMap<string, RackMetrics>;
  let designCableWarnings: ReadonlyMap<string, readonly string[]>;
  let designWidths: ReadonlyMap<string, number>;
  let roleByDesign: ReadonlyMap<string, RackRole>;
  let itDesignIndex: ReadonlyMap<string, number>;

  const sameActiveDesignSet =
    base !== undefined &&
    base.designCounts.size === designCounts.size &&
    [...designCounts.keys()].every((id) => base.designCounts.has(id));

  if (sameActiveDesignSet && base) {
    designMetrics = base.designMetrics;
    designCableWarnings = base.designCableWarnings;
    designWidths = base.designWidths;
    roleByDesign = base.roleByDesign;
    itDesignIndex = base.itDesignIndex;
  } else {
    const dm = new Map<string, RackMetrics>();
    const dcw = new Map<string, readonly string[]>();
    const dw = new Map<string, number>();
    const rbd = new Map<string, RackRole>();
    const itIds: string[] = [];
    for (const id of designCounts.keys()) {
      const info = ensureDesignInfo(designInfoById, id);
      if (info) {
        dm.set(id, info.rm);
        dcw.set(id, info.cableWarnings);
        dw.set(id, info.width);
        rbd.set(id, info.role);
        if (info.role === 'it') itIds.push(id);
      } else {
        rbd.set(id, 'it');
        itIds.push(id);
      }
    }
    itIds.sort();
    designMetrics = dm;
    designCableWarnings = dcw;
    designWidths = dw;
    roleByDesign = rbd;
    itDesignIndex = new Map(itIds.map((id, idx) => [id, idx]));
  }

  // 4. Cross-rack cables (`O(1)` reuse when empty or untouched).
  let crossEndpointIds: ReadonlySet<string> = EMPTY_STRING_SET;
  let crossPowerSplitMap: ReadonlyMap<string, CrossCablePowerDelta> = EMPTY_CROSS_SPLIT_MAP;
  let crossPowerMap: ReadonlyMap<string, number> = EMPTY_CROSS_POWER_MAP;
  let crossWarnings: readonly string[] = EMPTY_STRINGS;

  const hasCross = Boolean(layout.crossCables && layout.crossCables.length > 0);
  const hadCross = Boolean(base?.layout.crossCables && base.layout.crossCables.length > 0);
  if (hasCross) {
    const sameCrossInputs =
      base !== undefined &&
      hadCross &&
      base.layout.crossCables === layout.crossCables &&
      sameColos &&
      base.layout.bomItems === layout.bomItems &&
      diffRemoved.every((a) => !base.crossEndpointIds.has(a.id)) &&
      diffAdded.every((a) => !base.crossEndpointIds.has(a.id));
    if (sameCrossInputs && base) {
      crossEndpointIds = base.crossEndpointIds;
      crossPowerSplitMap = base.crossPowerSplitMap;
      crossPowerMap = base.crossPowerMap;
      crossWarnings = base.crossWarnings;
    } else {
      const epIds = new Set<string>();
      for (const c of layout.crossCables ?? []) {
        for (const e of c.from) epIds.add(e.assignmentId);
        for (const e of c.to) epIds.add(e.assignmentId);
      }
      crossEndpointIds = epIds;
      const nextSplit = crossCablePowerSplitByAssignment(lib, designs, layout);
      const nextPower = new Map<string, number>();
      for (const [aid, delta] of nextSplit) {
        if (delta.totalW !== 0) nextPower.set(aid, delta.totalW);
      }
      crossPowerSplitMap = nextSplit.size > 0 ? nextSplit : EMPTY_CROSS_SPLIT_MAP;
      crossPowerMap = nextPower.size > 0 ? nextPower : EMPTY_CROSS_POWER_MAP;
      const rawWarns = crossCableWarnings(lib, designs, layout);
      crossWarnings =
        base && shallowEqualArray(base.crossWarnings, rawWarns) ? base.crossWarnings : rawWarns;
    }
  }
  if (base && base.crossPowerSplitMap !== crossPowerSplitMap) {
    for (const [aid, prevDelta] of base.crossPowerSplitMap) {
      if (!sameDelta(prevDelta, crossPowerSplitMap.get(aid))) {
        const cur = byId.get(aid) ?? base.index.byId.get(aid);
        if (cur) dirtyRowIds.add(cur.rowId);
      }
    }
    for (const [aid, nextDelta] of crossPowerSplitMap) {
      if (!sameDelta(base.crossPowerSplitMap.get(aid), nextDelta)) {
        const cur = byId.get(aid);
        if (cur) dirtyRowIds.add(cur.rowId);
      }
    }
  }

  // 5. Explicit cross-row `serves` cluster (`linkedRowIds` is empty when no sidecar sets explicit `serves`).
  const linkedRowIds = new Set<string>();
  for (const sid of explicitServesIds) {
    const s = byId.get(sid);
    if (!s) continue;
    linkedRowIds.add(s.rowId);
    for (const tid of s.serves ?? []) {
      const target = byId.get(tid);
      if (target) linkedRowIds.add(target.rowId);
    }
  }
  if (base) {
    for (const rid of base.linkedInfra.rowIds) {
      if (!linkedRowIds.has(rid)) dirtyRowIds.add(rid);
    }
    for (const rid of linkedRowIds) {
      if (!base.linkedInfra.rowIds.has(rid)) dirtyRowIds.add(rid);
    }
  }

  // 6. Inspect changed colos/rows when `layout.colos !== base.layout.colos` or `bomItems` changed.
  const multiColo = layout.colos.length > 1;
  const prevMultiColo = base ? base.layout.colos.length > 1 : multiColo;
  const bomItemsChanged = Boolean(base && base.layout.bomItems !== layout.bomItems);

  if (!base) {
    for (const c of layout.colos) {
      dirtyColoIds.add(c.id);
      for (const r of c.rows) dirtyRowIds.add(r.id);
    }
  } else {
    if (multiColo !== prevMultiColo) {
      for (const c of layout.colos) {
        dirtyColoIds.add(c.id);
        for (const r of c.rows) dirtyRowIds.add(r.id);
      }
    }
    if (!sameColos) {
      for (const c of layout.colos) {
        const prevColo = base.colosById.get(c.id);
        if (!prevColo) {
          dirtyColoIds.add(c.id);
          for (const r of c.rows) dirtyRowIds.add(r.id);
          continue;
        }
        if (prevColo.colo !== c) {
          dirtyColoIds.add(c.id);
          const nameChanged = (prevColo.colo.name.trim() || prevColo.colo.id) !== (c.name.trim() || c.id);
          if (nameChanged) {
            for (const r of c.rows) dirtyRowIds.add(r.id);
          } else if (prevColo.colo.rows !== c.rows) {
            const nextDupRows = duplicateColoRowNames(c);
            for (const r of c.rows) {
              const pr = prevColo.rowMapById.get(r.id);
              const trimmed = r.name.trim();
              if (
                pr !== r ||
                prevColo.dupRowNames.has(trimmed) !== nextDupRows.has(trimmed) ||
                (base.pduCountByRow.get(r.id) ?? 0) !== (pduCountByRow.get(r.id) ?? 0)
              ) {
                dirtyRowIds.add(r.id);
              }
            }
          } else if (prevColo.colo.facilities !== c.facilities) {
            for (const r of c.rows) {
              if ((base.pduCountByRow.get(r.id) ?? 0) !== (pduCountByRow.get(r.id) ?? 0)) {
                dirtyRowIds.add(r.id);
              }
            }
          }
        }
        if (overlaps.ids.has(c.id) !== base.overlaps.ids.has(c.id)) {
          dirtyColoIds.add(c.id);
        }
      }
    }
    if (bomItemsChanged) {
      for (const c of layout.colos) {
        if (c.facilities.length > 0) dirtyColoIds.add(c.id);
      }
    }
    if (seqRebuilt) {
      for (const c of layout.colos) {
        for (const r of c.rows) {
          const prevRd = base.rowsById.get(r.id);
          if (prevRd && (prevRd.powerGroups.length > 0 || prevRd.cduGroups.length > 0)) {
            dirtyRowIds.add(r.id);
          }
        }
      }
    }
  }

  for (const rid of dirtyRowIds) {
    const owner = coloByRowId.get(rid);
    if (owner) dirtyColoIds.add(owner.id);
  }
  if (base && duplicateRackLabels !== base.duplicateRackLabels) {
    for (const c of layout.colos) dirtyColoIds.add(c.id);
  }

  // 7. Recompute `RowDerived` ONLY for `dirtyRowIds`; reuse untouched rows by reference.
  const infoLookup = (designId: string): DesignInfo | undefined => ensureDesignInfo(designInfoById, designId);
  const rowsById = new Map<string, RowDerived>();
  const recomputedRowIds = new Set<string>();

  for (const c of layout.colos) {
    const prevColo = base?.colosById.get(c.id);
    let coloDupRows: ReadonlySet<string> | undefined =
      prevColo && prevColo.colo.rows === c.rows ? prevColo.dupRowNames : undefined;
    for (const r of c.rows) {
      const prevRow = base?.rowsById.get(r.id);
      if (prevRow && !dirtyRowIds.has(r.id)) {
        rowsById.set(r.id, prevRow);
        continue;
      }
      if (!coloDupRows) coloDupRows = duplicateColoRowNames(c);
      const inRow = byRow.get(r.id) ?? EMPTY_ASSIGNMENTS;
      const localInfraValid = !linkedRowIds.has(r.id);
      const nextRow = computeRowDerived(
        lib,
        designs,
        layout,
        c,
        r,
        inRow,
        pduCountByRow.get(r.id) ?? 0,
        multiColo,
        coloDupRows,
        duplicateRackLabels,
        crossPowerSplitMap,
        infoLookup,
        byId,
        byRow,
        seqById,
        rowById,
        coloByRowId,
        localInfraValid,
        prevRow,
      );
      rowsById.set(r.id, nextRow);
      recomputedRowIds.add(r.id);
    }
  }

  // 8. Recompute `ColoDerived` ONLY for `dirtyColoIds`; reuse untouched colos by reference.
  const colosById = new Map<string, ColoDerived>();
  const recomputedColoIds = new Set<string>();
  for (const c of layout.colos) {
    const prevColo = base?.colosById.get(c.id);
    if (prevColo && !dirtyColoIds.has(c.id)) {
      colosById.set(c.id, prevColo);
      continue;
    }
    const nextColo = computeColoDerived(
      lib,
      layout,
      c,
      multiColo,
      overlaps.ids.has(c.id),
      duplicateRackLabels,
      rowsById,
      prevColo,
    );
    colosById.set(c.id, nextColo);
    recomputedColoIds.add(c.id);
  }

  // 9. Linked cross-row `serves` sidecar cluster (empty when no sidecar has explicit `serves`).
  let linkedInfra: LinkedInfraCluster;
  if (linkedRowIds.size === 0) {
    linkedInfra = { rowIds: EMPTY_STRING_SET, powerGroups: [], cduGroups: [] };
  } else {
    const canReuseLinked =
      base !== undefined &&
      !seqRebuilt &&
      setsEqual(base.linkedInfra.rowIds, linkedRowIds) &&
      setsEqual(base.explicitServesIds, explicitServesIds) &&
      [...linkedRowIds].every((rid) => !dirtyRowIds.has(rid));
    if (canReuseLinked && base) {
      linkedInfra = base.linkedInfra;
    } else {
      const powerRacks: RackAssignment[] = [];
      const cduRacks: RackAssignment[] = [];
      for (const rid of linkedRowIds) {
        for (const a of byRow.get(rid) ?? EMPTY_ASSIGNMENTS) {
          const role = infoLookup(a.designId)?.role ?? 'it';
          if (role === 'power') powerRacks.push(a);
          else if (role === 'cdu') cduRacks.push(a);
        }
      }
      const prevTableMap = new Map<string, InfraTableRow>();
      if (base) {
        for (const pg of base.linkedInfra.powerGroups) prevTableMap.set(pg.tableRow.key, pg.tableRow);
        for (const cg of base.linkedInfra.cduGroups) prevTableMap.set(cg.tableRow.key, cg.tableRow);
      }
      linkedInfra = {
        rowIds: linkedRowIds,
        powerGroups: buildInfraGroupsForSubset(
          'power',
          powerRacks,
          byId,
          byRow,
          seqById,
          rowById,
          coloByRowId,
          infoLookup,
          crossPowerSplitMap,
          prevTableMap,
        ),
        cduGroups: buildInfraGroupsForSubset(
          'cdu',
          cduRacks,
          byId,
          byRow,
          seqById,
          rowById,
          coloByRowId,
          infoLookup,
          crossPowerSplitMap,
          prevTableMap,
        ),
      };
    }
  }

  // 10. Assemble ordered sidecar groups, table rows, and warnings from cached per-row entries.
  const orderedPower: OrderedInfraGroup[] = [...linkedInfra.powerGroups];
  const orderedCdu: OrderedInfraGroup[] = [...linkedInfra.cduGroups];
  for (const c of layout.colos) {
    for (const r of c.rows) {
      const rd = rowsById.get(r.id)!;
      if (!rd.localInfraValid) continue;
      for (let i = 0; i < rd.powerGroups.length; i++) orderedPower.push(rd.powerGroups[i]!);
      for (let i = 0; i < rd.cduGroups.length; i++) orderedCdu.push(rd.cduGroups[i]!);
    }
  }
  if (orderedPower.length > 1) orderedPower.sort((a, b) => a.firstSeq - b.firstSeq);
  if (orderedCdu.length > 1) orderedCdu.sort((a, b) => a.firstSeq - b.firstSeq);

  const powerGroupsList = orderedPower.map((x) => x.group);
  const cduGroupsList = orderedCdu.map((x) => x.group);
  const nextTableRows: InfraTableRow[] = [];
  for (let i = 0; i < orderedPower.length; i++) nextTableRows.push(orderedPower[i]!.tableRow);
  for (let i = 0; i < orderedCdu.length; i++) nextTableRows.push(orderedCdu[i]!.tableRow);

  const infraTableRows: readonly InfraTableRow[] =
    base && shallowEqualArray(base.infraTableRows, nextTableRows) ? base.infraTableRows : nextTableRows;

  let powerGroupByInfraId: ReadonlyMap<string, InfraGroup>;
  let cduGroupByInfraId: ReadonlyMap<string, InfraGroup>;
  if (base && infraTableRows === base.infraTableRows && orderedPower.length === base.infraGroupsByRole.power.length && orderedCdu.length === base.infraGroupsByRole.cdu.length) {
    powerGroupByInfraId = base.powerGroupByInfraId;
    cduGroupByInfraId = base.cduGroupByInfraId;
  } else {
    const pMap = new Map<string, InfraGroup>();
    for (const g of powerGroupsList) for (const id of g.infraIds) pMap.set(id, g);
    const cMap = new Map<string, InfraGroup>();
    for (const g of cduGroupsList) for (const id of g.infraIds) cMap.set(id, g);
    powerGroupByInfraId = pMap;
    cduGroupByInfraId = cMap;
  }

  // 11. Assemble DC totals, row/colo metrics lists, facility loads, and warnings from cached colo/row summaries.
  let rackCount = 0;
  let typicalW = 0;
  let maxW = 0;
  let weightKg = 0;
  const coloMetricsList: ColoMetrics[] = [];
  const rowMetricsList: RowMetrics[] = [];
  const rawWarnings: string[] = [...overlaps.warnings];
  const reportedDupRacks = new Set<string>();

  for (const c of layout.colos) {
    const cd = colosById.get(c.id)!;
    const cm = cd.metrics;
    rackCount += cm.rackCount;
    typicalW += cm.typicalW + cd.facilityTypicalW;
    maxW += cm.maxW + cd.facilityMaxW;
    weightKg += cm.weightKg + cd.facilityWeightKg;
    coloMetricsList.push(cm);

    for (const r of c.rows) {
      rowMetricsList.push(rowsById.get(r.id)!.metrics);
    }
    for (let i = 0; i < cd.rowWarnings.length; i++) {
      const entry = cd.rowWarnings[i]!;
      if (entry.dupRack !== undefined) {
        if (reportedDupRacks.has(entry.dupRack)) continue;
        reportedDupRacks.add(entry.dupRack);
      }
      rawWarnings.push(entry.text);
    }
    if (cd.budgetWarning) rawWarnings.push(cd.budgetWarning);
  }

  const rowDemandKw = new Map<string, number>();
  const aisleHeatKw = new Map<string, number>();
  const aisleChillerKw = new Map<string, number>();
  const facilityMap: FacilityLoads['facility'] = new Map();
  const facilityWarningsAll: string[] = [];

  for (const c of layout.colos) {
    const cd = colosById.get(c.id)!;
    for (const r of c.rows) {
      rowDemandKw.set(r.id, rowsById.get(r.id)!.demandKw);
    }
    for (const [aid, kw] of cd.aisleHeatKw) aisleHeatKw.set(aid, kw);
    for (const [aid, kw] of cd.aisleChillerKw) aisleChillerKw.set(aid, kw);
    for (const [fid, share] of cd.facilityShares) facilityMap.set(fid, share);
    for (const w of cd.facilityWarnings) {
      facilityWarningsAll.push(w);
      rawWarnings.push(w);
    }
  }

  for (let i = 0; i < orderedPower.length; i++) {
    const w = orderedPower[i]!.warning;
    if (w) rawWarnings.push(w);
  }
  for (let i = 0; i < orderedCdu.length; i++) {
    const w = orderedCdu[i]!.warning;
    if (w) rawWarnings.push(w);
  }
  for (let i = 0; i < crossWarnings.length; i++) {
    rawWarnings.push(crossWarnings[i]!);
  }

  const finalWarnings: string[] =
    base && shallowEqualArray(base.metrics.warnings, rawWarnings) ? base.metrics.warnings : rawWarnings;
  const finalColos: ColoMetrics[] =
    base && shallowEqualArray(base.metrics.colos, coloMetricsList) ? base.metrics.colos : coloMetricsList;
  const finalRows: RowMetrics[] =
    base && shallowEqualArray(base.metrics.rows, rowMetricsList) ? base.metrics.rows : rowMetricsList;

  const metrics: DcMetrics =
    base &&
    base.metrics.rackCount === rackCount &&
    base.metrics.typicalW === typicalW &&
    base.metrics.maxW === maxW &&
    base.metrics.weightKg === weightKg &&
    base.metrics.colos === finalColos &&
    base.metrics.rows === finalRows &&
    base.metrics.warnings === finalWarnings
      ? base.metrics
      : {
          rackCount,
          typicalW,
          maxW,
          weightKg,
          colos: finalColos,
          rows: finalRows,
          warnings: finalWarnings,
        };

  const facilityLoads: FacilityLoads = {
    rowDemandKw,
    aisleHeatKw,
    aisleChillerKw,
    facility: facilityMap,
    warnings: facilityWarningsAll,
  };

  return {
    lib,
    designs,
    layout,
    assignmentsRef: layout.assignments,
    index: { byId, byRow },
    seqById,
    nextSeq,
    rowById,
    coloByRowId,
    pduCountByRow,
    designInfoById,
    designCounts,
    designMetrics,
    designCableWarnings,
    designWidths,
    roleByDesign,
    itDesignIndex,
    labelCounts,
    racksByLabel,
    duplicateRackLabels,
    explicitServesIds,
    crossEndpointIds,
    crossPowerSplitMap,
    crossPowerMap,
    crossWarnings,
    overlaps,
    rowsById,
    colosById,
    linkedInfra,
    infraGroupsByRole: { power: powerGroupsList, cdu: cduGroupsList },
    powerGroupByInfraId,
    cduGroupByInfraId,
    infraTableRows,
    facilityLoads,
    metrics,
    recomputedRowIds,
    recomputedColoIds,
  };
}
