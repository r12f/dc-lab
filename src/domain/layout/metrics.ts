import type { Library } from '../library/library';
import { assignmentDesignWarnings, rackDesignCableWarnings } from '../design/issues';
import { computeRackMetrics, type RackMetrics } from '../design/metrics';
import { buildRackBomWithPortCables } from '../bom/rack-bom';
import { BomBuilder } from '../bom/bom-builder';
import { bomItem } from '../design/bom-items';
import {
  emptyPortCableSidePlugs,
  mergePortCableSidePlugs,
  portCableQuantityAndPower,
  subtractPortCableSidePlugs,
  type PortCableSidePlugs,
} from '../design/optics';
import { categoryPickerLabel } from '../device/categories';
import {
  crossCableItem,
  crossCablePowerSplitByAssignment,
  crossCableWarnings,
  crossPairKey,
  crossPairLengths,
  crossWiredPortSideUsageByAssignment,
  pruneCrossCables,
} from './cross-cables';
import { cableAssemblyPowerW, cablePowerWPerEnd, deviceTypicalW, variantLabel, withItemSpecs } from '../items/variants';
import type { BomLine } from '../bom/types';
import type { DcLayout } from './types';
import { coloOverlaps } from './colos';
import { displayRackLabel, displayRowName, duplicateColoRowNames, duplicateLayoutNames } from './assign';
import { assignmentProblem, tileWidthOf, type DesignLookup } from './tiles';
import { computeFacilityLoads, facilityDevice, facilityUnknownDeviceWarning } from './facility-load';
import { buildAssignmentIndex, infraWarnings, memoizeDesigns } from './infra';

export { crossCableItem } from './cross-cables';

export interface ColoMetrics {
  coloId: string;
  name: string;
  rackCount: number;
  tilesUsed: number;
  totalTiles: number;
  emptyRows: number;
  typicalW: number;
  maxW: number;
  weightKg: number;
  powerBudgetKw?: number;
  budgetW?: number;
  spareW?: number;
  hasProblem?: boolean;
}

export interface RowMetrics {
  rowId: string;
  coloId: string;
  tilesUsed: number;
  typicalW: number;
  budgetW: number;
  /** Max power the row draws from its PDUs (kW; power racks excluded, chillers included). */
  demandKw: number;
  /** Number of PDUs feeding the row. */
  pduCount: number;
  /** True when any rack in the row is out of bounds, overlapping, or has an unknown design. */
  hasProblem?: boolean;
}

export interface DcMetrics {
  rackCount: number;
  typicalW: number;
  maxW: number;
  weightKg: number;
  colos: ColoMetrics[];
  rows: RowMetrics[];
  warnings: string[];
}

export function computeDcMetrics(lib: Library, rawDesigns: DesignLookup, layout: DcLayout): DcMetrics {
  const designs = memoizeDesigns(rawDesigns);
  const cache = new Map<string, { rm: RackMetrics; cableWarnings: readonly string[]; width: number } | null>();
  const infoOf = (id: string) => {
    if (cache.has(id)) return cache.get(id) ?? undefined;
    const d = designs(id);
    if (!d) {
      cache.set(id, null);
      return undefined;
    }
    const entry = {
      rm: computeRackMetrics(lib, d),
      cableWarnings: rackDesignCableWarnings(lib, d),
      width: tileWidthOf(lib, d),
    };
    cache.set(id, entry);
    return entry;
  };
  const index = buildAssignmentIndex(layout);
  const loads = computeFacilityLoads(lib, designs, layout);
  const crossPower = crossCablePowerSplitByAssignment(lib, designs, layout);
  const pduCountByRow = new Map<string, number>();
  for (const colo of layout.colos) {
    for (const f of colo.facilities) {
      if (f.kind !== 'pdu') continue;
      for (const rowId of f.rowIds ?? []) {
        pduCountByRow.set(rowId, (pduCountByRow.get(rowId) ?? 0) + 1);
      }
    }
  }
  const EPS = 1e-9;
  const { duplicateRackLabels } = duplicateLayoutNames(layout);
  const overlaps = coloOverlaps(layout);
  const reportedDupRacks = new Set<string>();
  const multiColo = layout.colos.length > 1;
  const m: DcMetrics = {
    rackCount: 0,
    typicalW: 0,
    maxW: 0,
    weightKg: 0,
    colos: [],
    rows: [],
    warnings: [...overlaps.warnings],
  };

  for (const colo of layout.colos) {
    const coloName = colo.name.trim() || colo.id;
    const cm: ColoMetrics = {
      coloId: colo.id,
      name: coloName,
      rackCount: 0,
      tilesUsed: 0,
      totalTiles: 0,
      emptyRows: 0,
      typicalW: 0,
      maxW: 0,
      weightKg: 0,
      ...(overlaps.ids.has(colo.id) ? { hasProblem: true } : {}),
      ...(colo.powerBudgetKw !== undefined
        ? { powerBudgetKw: colo.powerBudgetKw, budgetW: colo.powerBudgetKw * 1000 }
        : {}),
    };
    const dupRowsInColo = duplicateColoRowNames(colo);
    const reportedDupRows = new Set<string>();

    for (const row of colo.rows) {
      cm.totalTiles += row.tileCount;
      const inRow = index.byRow.get(row.id) ?? [];
      if (inRow.length === 0) cm.emptyRows++;
      const r: RowMetrics = {
        rowId: row.id,
        coloId: colo.id,
        tilesUsed: 0,
        typicalW: 0,
        budgetW: row.powerBudgetKw * 1000,
        demandKw: loads.rowDemandKw.get(row.id) ?? 0,
        pduCount: pduCountByRow.get(row.id) ?? 0,
      };
      const rowTrimmed = row.name.trim();
      const rowLabel = multiColo ? `${coloName} · ${displayRowName(row)}` : displayRowName(row);
      if (!rowTrimmed) {
        r.hasProblem = true;
        m.warnings.push(multiColo ? `${coloName}: Unnamed row: row name cannot be empty` : 'Unnamed row: row name cannot be empty');
      } else if (dupRowsInColo.has(rowTrimmed)) {
        r.hasProblem = true;
        if (!reportedDupRows.has(rowTrimmed)) {
          reportedDupRows.add(rowTrimmed);
          m.warnings.push(
            multiColo ? `${coloName}: Duplicate row name "${rowTrimmed}"` : `Duplicate row name "${rowTrimmed}"`,
          );
        }
      }
      let maxPrevEnd = -Infinity;
      for (let i = 0; i < inRow.length; i++) {
        const a = inRow[i];
        const rackTrimmed = a.label.trim();
        if (!rackTrimmed) {
          r.hasProblem = true;
          m.warnings.push(`${rowLabel} tile ${Math.floor(a.startTile) + 1}: rack label cannot be empty`);
        } else if (duplicateRackLabels.has(rackTrimmed)) {
          r.hasProblem = true;
          if (!reportedDupRacks.has(rackTrimmed)) {
            reportedDupRacks.add(rackTrimmed);
            m.warnings.push(`Duplicate rack label "${rackTrimmed}"`);
          }
        }
        const info = infoOf(a.designId);
        if (!info) {
          const width = tileWidthOf(lib, undefined);
          const end = a.startTile + width;
          if (end > maxPrevEnd) maxPrevEnd = end;
          r.hasProblem = true;
          cm.rackCount++;
          r.tilesUsed += width;
          m.warnings.push(`${rackTrimmed || displayRackLabel(a, row, colo)}: unknown rack design`);
          continue;
        }
        const { rm, width } = info;
        const end = a.startTile + width;
        const nextStart = i + 1 < inRow.length ? inRow[i + 1].startTile : Infinity;
        const needsCheck =
          a.startTile < -EPS ||
          end > row.tileCount + EPS ||
          maxPrevEnd > a.startTile + EPS ||
          nextStart < end - EPS;
        if (needsCheck) {
          const problem = assignmentProblem(lib, designs, layout, row, a.startTile, a.designId, a.id, inRow);
          if (problem) {
            r.hasProblem = true;
            m.warnings.push(`${rackTrimmed || displayRackLabel(a, row, colo)}: ${problem}`);
          }
        }
        if (end > maxPrevEnd) maxPrevEnd = end;
        const crossDelta = crossPower.get(a.id);
        const crossW = crossDelta?.totalW ?? 0;
        const designWarnings = assignmentDesignWarnings(rm, info.cableWarnings, crossDelta ?? 0);
        if (designWarnings.length > 0) {
          r.hasProblem = true;
          const shownRackLabel = rackTrimmed || displayRackLabel(a, row, colo);
          for (const w of designWarnings) {
            m.warnings.push(`${shownRackLabel}: ${w}`);
          }
        }
        cm.rackCount++;
        r.tilesUsed += width;
        r.typicalW += rm.typicalW + crossW;
        cm.maxW += rm.maxW + crossW;
        cm.weightKg += rm.totalWeightKg;
      }
      cm.tilesUsed += r.tilesUsed;
      cm.typicalW += r.typicalW;
      if (r.typicalW > r.budgetW) {
        r.hasProblem = true;
        m.warnings.push(`${rowLabel}: ${(r.typicalW / 1000).toFixed(1)} kW exceeds ${row.powerBudgetKw} kW budget`);
      }
      if (r.hasProblem) cm.hasProblem = true;
      m.rows.push(r);
    }

    if (cm.budgetW !== undefined) {
      cm.spareW = cm.budgetW - cm.typicalW;
      if (cm.typicalW > cm.budgetW) {
        cm.hasProblem = true;
        m.warnings.push(`${coloName}: ${(cm.typicalW / 1000).toFixed(1)} kW exceeds ${colo.powerBudgetKw} kW budget`);
      }
    }

    let facilityTypicalW = 0;
    let facilityMaxW = 0;
    let facilityWeightKg = 0;
    for (const f of colo.facilities) {
      if (facilityUnknownDeviceWarning(lib, f)) cm.hasProblem = true;
      const d = facilityDevice(lib, f);
      if (!d) continue;
      const specd = withItemSpecs(d, dcItem(lib, layout, d.id));
      facilityTypicalW += specd.power.typicalW;
      facilityMaxW += specd.power.maxW;
      facilityWeightKg += specd.weightKg;
    }

    m.rackCount += cm.rackCount;
    m.typicalW += cm.typicalW + facilityTypicalW;
    m.maxW += cm.maxW + facilityMaxW;
    m.weightKg += cm.weightKg + facilityWeightKg;
    m.colos.push(cm);
  }

  m.warnings.push(...loads.warnings);
  m.warnings.push(...infraWarnings(lib, designs, layout, index));
  m.warnings.push(...crossCableWarnings(lib, designs, layout));
  return m;
}

/** Item bought for a DC-level item type (floor PDU, cooling unit…): the DC BOM pick, else Generic. */
export function dcItem(lib: Library, layout: DcLayout, itemTypeId: string) {
  const v = lib.variants.get(layout.bomItems?.[itemTypeId] ?? '');
  return v && v.itemId === itemTypeId ? v : lib.variants.defaultOf(itemTypeId);
}

/**
 * DC BOM in two groups: what the racks hold (bought with the racks; items picked per design in the Rack Designer)
 * and the DC items — equipment on the floor (facilities with an item: floor PDUs, cooling units…) and cables between
 * racks — whose items are picked in the DC BOM.
 */
export function buildDcBomGroups(lib: Library, designs: DesignLookup, layout: DcLayout): { inRack: BomLine[]; dc: { facilities: BomLine[]; crossRack: BomLine[] } } {
  const all = buildDcBom(lib, designs, layout);
  const has = (n: string) => (l: BomLine) => l.notes.includes(n);
  return {
    inRack: all.filter((l) => !has('cross-rack')(l) && !has('dc-floor')(l)),
    dc: { facilities: all.filter(has('dc-floor')), crossRack: all.filter(has('cross-rack')) },
  };
}

export function buildDcBom(lib: Library, designs: DesignLookup, layout: DcLayout): BomLine[] {
  const pruned = pruneCrossCables(designs, layout, lib);
  const hasCross = (pruned.crossCables?.length ?? 0) > 0;
  const lengths = hasCross ? crossPairLengths(lib, designs, pruned) : new Map<string, number>();
  const counts = new Map<string, number>();
  for (const a of pruned.assignments) {
    counts.set(a.designId, (counts.get(a.designId) ?? 0) + 1);
  }
  const replacedByDesign = new Map<string, Map<string, PortCableSidePlugs>>();
  if (hasCross) {
    const byAssignment = crossWiredPortSideUsageByAssignment(lib, designs, pruned, true, lengths);
    if (byAssignment.size > 0) {
      const assignmentById = new Map(pruned.assignments.map((a) => [a.id, a]));
      for (const [assignmentId, byCable] of byAssignment) {
        const a = assignmentById.get(assignmentId);
        if (!a) continue;
        let designMap = replacedByDesign.get(a.designId);
        if (!designMap) {
          designMap = new Map<string, PortCableSidePlugs>();
          replacedByDesign.set(a.designId, designMap);
        }
        for (const [cableId, u] of byCable) {
          let cur = designMap.get(cableId);
          if (!cur) {
            cur = emptyPortCableSidePlugs();
            designMap.set(cableId, cur);
          }
          mergePortCableSidePlugs(cur, u);
        }
      }
    }
  }
  const inRackRaw = new BomBuilder();
  const baseKeyOf = new Map<string, string>();
  const portCableBuckets = new Map<
    string,
    {
      baseKey: string;
      cableId: string;
      cv: ReturnType<typeof bomItem>;
      siAdjustable: boolean;
      usage: PortCableSidePlugs;
    }
  >();
  for (const [id, n] of [...counts.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const d = designs(id);
    if (!d) continue;
    const deducted = replacedByDesign.get(id);
    const { lines: rackLines, portCableUsage } = buildRackBomWithPortCables(lib, d);
    for (const l of rackLines) {
      if (l.key.startsWith('portcable:')) continue;
      const qty = l.qty * n;
      if (qty <= 0) continue;
      const mergeKey = `${l.key}\0${l.itemId ?? ''}\0${l.siAdjustable ? '1' : '0'}`;
      baseKeyOf.set(mergeKey, l.key);
      inRackRaw.add({
        ...l,
        key: mergeKey,
        qty,
        ...(l.totalW !== undefined ? { totalW: l.totalW * n } : {}),
        lengthM: l.lengthM === undefined ? undefined : l.lengthM * n,
      });
    }
    for (const [cableId, perRackUsage] of portCableUsage) {
      const scaled = emptyPortCableSidePlugs();
      mergePortCableSidePlugs(scaled, perRackUsage, n);
      const net = subtractPortCableSidePlugs(scaled, deducted?.get(cableId));
      if (net.aPlugs + net.bPlugs + net.symPlugs + net.passiveCables <= 1e-9) continue;
      const cv = bomItem(lib, d, cableId);
      const siAdjustable = !!d.bomSiAdjustable?.[cableId];
      const baseKey = `portcable:${cableId}`;
      const mergeKey = `${baseKey}\0${cv?.id ?? ''}\0${siAdjustable ? '1' : '0'}`;
      baseKeyOf.set(mergeKey, baseKey);
      let bucket = portCableBuckets.get(mergeKey);
      if (!bucket) {
        bucket = { baseKey, cableId, cv, siAdjustable, usage: emptyPortCableSidePlugs() };
        portCableBuckets.set(mergeKey, bucket);
      }
      mergePortCableSidePlugs(bucket.usage, net);
    }
  }
  for (const [mergeKey, b] of portCableBuckets) {
    const media = lib.cableMedia.get(b.cableId);
    const { qty, unitW, totalW } = portCableQuantityAndPower(media, b.usage, cablePowerWPerEnd(b.cv, media));
    if (qty <= 0) continue;
    inRackRaw.add({
      key: mergeKey,
      kind: 'cable',
      item: media?.name ?? b.cableId,
      category: 'Cable',
      itemTypeId: b.cableId,
      pickKey: b.cableId,
      itemId: b.cv?.id,
      siKey: b.cableId,
      siAdjustable: b.siAdjustable,
      vendorModel: variantLabel(b.cv),
      qty,
      unitW,
      ...(totalW !== undefined ? { totalW } : {}),
      notes: ['port-attached'],
      properties: b.cv?.properties,
    });
  }
  const mergedInRack = inRackRaw.build().sort(
    (a, b) =>
      a.item.localeCompare(b.item) ||
      a.vendorModel.localeCompare(b.vendorModel) ||
      Number(!!b.siAdjustable) - Number(!!a.siAdjustable) ||
      a.key.localeCompare(b.key),
  );
  const perBaseKey = new Map<string, number>();
  for (const l of mergedInRack) {
    const baseKey = baseKeyOf.get(l.key) ?? l.key;
    perBaseKey.set(baseKey, (perBaseKey.get(baseKey) ?? 0) + 1);
  }
  const bom = new BomBuilder();
  for (const l of mergedInRack) {
    const baseKey = baseKeyOf.get(l.key) ?? l.key;
    const key = (perBaseKey.get(baseKey) ?? 0) > 1
      ? `${baseKey}#${l.itemId ?? 'generic'}${l.siAdjustable ? ':si' : ''}`
      : baseKey;
    bom.add({ ...l, key });
  }
  // Equipment on the DC floor across all colos: facilities that are an item (floor PDU, cooling unit…), one line per item type.
  for (const colo of layout.colos) {
    for (const f of colo.facilities) {
      const d = facilityDevice(lib, f);
      if (!d) continue;
      const v = dcItem(lib, layout, d.id);
      bom.add({
        key: `dcfloor:${d.id}`,
        kind: 'device',
        item: d.name,
        category: categoryPickerLabel(d.category),
        itemTypeId: d.id,
        pickKey: d.id,
        itemId: v?.id,
        siKey: d.id,
        siAdjustable: !!layout.bomSiAdjustable?.[d.id],
        vendorModel: variantLabel(v),
        qty: 1,
        unitW: deviceTypicalW(d, v),
        notes: ['dc-floor', layout.colos.length > 1 ? `${colo.name.trim() || colo.id} ${f.name}` : f.name],
        properties: v?.properties,
      });
    }
  }
  // Cables between racks (cross-rack cabling, both same-colo and cross-colo), one line per cable type and estimated length.
  const crossBuckets = new Map<string, { mediaId: string; len: number; qty: number }>();
  for (const c of pruned.crossCables ?? []) {
    const len = lengths.get(crossPairKey(c));
    if (len === undefined) continue;
    const pickKey = `${c.mediaId}@${len}`;
    const cur = crossBuckets.get(pickKey);
    if (cur) {
      cur.qty++;
    } else {
      crossBuckets.set(pickKey, { mediaId: c.mediaId, len, qty: 1 });
    }
  }
  for (const [pickKey, b] of crossBuckets) {
    const media = lib.cableMedia.get(b.mediaId);
    const v = crossCableItem(lib, layout, b.mediaId, pickKey);
    bom.add({
      key: `xcable:${pickKey}`,
      kind: 'cable',
      item: `${media?.name ?? b.mediaId} ${b.len} m`,
      category: 'Cable',
      itemTypeId: b.mediaId,
      pickKey,
      itemId: v?.id,
      siKey: pickKey,
      siAdjustable: !!layout.bomSiAdjustable?.[pickKey],
      vendorModel: variantLabel(v),
      qty: b.qty,
      unitW: cableAssemblyPowerW(v, media),
      lengthM: b.len * b.qty,
      notes: ['cross-rack'],
      properties: v?.properties,
    });
  }
  return bom.build();
}
