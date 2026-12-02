import { memo, useCallback, useMemo, useRef } from 'react';
import { displayRackLabel, displayRowName } from '../../domain/layout/assign';
import { formatTiles } from '../../domain/layout/tiles';
import type { Library } from '../../domain/library/library';
import { buildRowMaps, type Colo, type DcLayout, type Row } from '../../domain/layout/types';
import type { DesignLookup } from '../../domain/layout/tiles';
import type { RackDesign } from '../../domain/design/types';
import { buildDcBomGroups, computeDcMetrics, dcItem, type ColoMetrics, type RowMetrics } from '../../domain/layout/metrics';
import type { InfraTableRow, LayoutDerived } from '../../domain/layout/derived';
import type { BomNode } from '../../domain/bom/rack-bom-tree';
import { buildRackBomWithPortCables } from '../../domain/bom/rack-bom';
import { BomBuilder } from '../../domain/bom/bom-builder';
import { bomItem } from '../../domain/design/bom-items';
import {
  emptyPortCableSidePlugs,
  mergePortCableSidePlugs,
  portCableQuantityAndPower,
  type PortCableSidePlugs,
} from '../../domain/design/optics';
import { categoryPickerLabel } from '../../domain/device/categories';
import { facilityDevice } from '../../domain/layout/facility-load';
import { cablePowerWPerEnd, deviceTypicalW, variantLabel } from '../../domain/items/variants';
import { BomTreeTable } from '../../ui/bom-tree-table';
import { buildAssignmentIndex, infraGroups } from '../../domain/layout/infra';
import { formatPower, formatWeight } from '../../domain/units';
import { Section } from '../../ui/fields';
import { StatGrid, WarningList } from '../../ui/stat-grid';
import { formatColoKw } from './dc-canvas';
import type { LayoutEditor } from './use-layout-editor';
import type { BomLine } from '../../domain/bom/types';

const MemoInfraRow = memo(function InfraRow({ row }: { row: InfraTableRow }) {
  return (
    <tr className={row.warn ? 'warn' : ''}>
      <td>{row.head}</td>
      <td>{row.serves}</td>
      <td className="num">{row.capLoad}</td>
    </tr>
  );
});

/** Power / CDU groups: capacity of the sidecars vs max power of the IT racks they serve. */
const MemoInfraTable = memo(function InfraTable({
  rows,
}: {
  rows: readonly InfraTableRow[];
}) {
  if (rows.length === 0) return null;
  return (
    <div className="inspector-table-scroll">
      <table className="table">
        <thead><tr><th>Power / CDU</th><th>Serves</th><th className="num">Capacity / IT max</th></tr></thead>
        <tbody>
          {rows.map((r) => <MemoInfraRow key={r.key} row={r} />)}
        </tbody>
      </table>
    </div>
  );
});

const MemoRowSummaryRow = memo(function RowSummaryRow({
  metrics: r,
  row,
  coloPrefix,
}: {
  metrics: RowMetrics;
  row: Row | undefined;
  coloPrefix: string | undefined;
}) {
  const rowDisplay = row ? displayRowName(row) : r.rowId;
  return (
    <tr className={r.typicalW > r.budgetW || r.hasProblem ? 'warn' : ''}>
      <td>{coloPrefix ? `${coloPrefix} · ${rowDisplay}` : rowDisplay}</td>
      <td className="num">{`${formatTiles(r.tilesUsed)} / ${row?.tileCount ?? 0}`}</td>
      <td className="num">{`${formatPower(r.typicalW)} / ${formatPower(r.budgetW)}`}</td>
      <td className="num" title="Max power drawn from PDUs (power racks excluded)">
        {r.pduCount ? `${r.demandKw.toFixed(1)} kW / ${r.pduCount} PDU` : '—'}
      </td>
    </tr>
  );
});

const MemoRowSummaryTable = memo(function RowSummaryTable({
  rows,
  rowById,
  coloByRowId,
  multiColo,
}: {
  rows: readonly RowMetrics[];
  rowById: ReadonlyMap<string, Row>;
  coloByRowId: ReadonlyMap<string, Colo>;
  multiColo: boolean;
}) {
  if (rows.length === 0) return null;
  return (
    <div className="inspector-table-scroll">
      <table className="table">
        <thead><tr><th>Row</th><th className="num">Tiles</th><th className="num">Power / budget</th><th className="num">PDU draw</th></tr></thead>
        <tbody>
          {rows.map((r) => {
            const colo = multiColo ? coloByRowId.get(r.rowId) : undefined;
            const coloPrefix = colo ? (colo.name.trim() || colo.id) : undefined;
            return (
              <MemoRowSummaryRow
                key={r.rowId}
                metrics={r}
                row={rowById.get(r.rowId)}
                coloPrefix={coloPrefix}
              />
            );
          })}
        </tbody>
      </table>
    </div>
  );
});

const MemoColoSummaryRow = memo(function ColoSummaryRow({
  colo: c,
  active,
  onSelectColo,
  onOpenColo,
}: {
  colo: ColoMetrics;
  active: boolean;
  onSelectColo?(coloId: string): void;
  onOpenColo?(coloId: string): void;
}) {
  const over = c.budgetW !== undefined && c.typicalW > c.budgetW;
  const rowCls = [over || c.hasProblem ? 'warn' : '', active ? 'active' : ''].filter(Boolean).join(' ');
  return (
    <tr
      className={rowCls || undefined}
      style={onSelectColo ? { cursor: 'pointer' } : undefined}
      onClick={onSelectColo ? () => onSelectColo(c.coloId) : undefined}
      onDoubleClick={onOpenColo ? () => onOpenColo(c.coloId) : undefined}
    >
      <td>{c.name}</td>
      <td className="num">{c.rackCount}</td>
      <td className="num">{formatColoKw(c.typicalW / 1000)}</td>
      <td className="num">{c.powerBudgetKw !== undefined ? formatColoKw(c.powerBudgetKw) : '—'}</td>
      <td className="num">{c.spareW !== undefined ? formatColoKw(c.spareW / 1000) : '—'}</td>
      <td className="num">{`${formatTiles(c.tilesUsed)} / ${c.totalTiles}`}</td>
      <td className="num">{c.emptyRows}</td>
    </tr>
  );
});

const MemoWarningList = memo(WarningList);

type RackBomCacheEntry = ReturnType<typeof buildRackBomWithPortCables>;

function sameDesignCounts(a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [k, v] of a) {
    if (b.get(k) !== v) return false;
  }
  return true;
}

/**
 * Fast DC BOM builder when `layout` has no cross-rack cables, scaling cached per-`RackDesign` BOMs by
 * `derived.designCounts` in `O(designs)` rather than scanning all `20k+` rack assignments.
 */
function buildFastDcBomGroupsWithoutCross(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
  designCounts: ReadonlyMap<string, number>,
  rackBomCache: Map<RackDesign, RackBomCacheEntry>,
): { inRack: BomLine[]; dc: { facilities: BomLine[]; crossRack: BomLine[] } } {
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

  for (const [id, n] of [...designCounts.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (n <= 0) continue;
    const d = designs(id);
    if (!d) continue;
    let cached = rackBomCache.get(d);
    if (!cached) {
      cached = buildRackBomWithPortCables(lib, d);
      rackBomCache.set(d, cached);
    }
    const { lines: rackLines, portCableUsage } = cached;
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
      if (scaled.aPlugs + scaled.bPlugs + scaled.symPlugs + scaled.passiveCables <= 1e-9) continue;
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
      mergePortCableSidePlugs(bucket.usage, scaled);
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
  const inRackBuilder = new BomBuilder();
  for (const l of mergedInRack) {
    const baseKey = baseKeyOf.get(l.key) ?? l.key;
    const key = (perBaseKey.get(baseKey) ?? 0) > 1
      ? `${baseKey}#${l.itemId ?? 'generic'}${l.siAdjustable ? ':si' : ''}`
      : baseKey;
    inRackBuilder.add({ ...l, key });
  }
  const inRack = inRackBuilder.build();

  const floorRaw = new BomBuilder();
  for (const colo of layout.colos) {
    for (const f of colo.facilities) {
      const fd = facilityDevice(lib, f);
      if (!fd) continue;
      const fv = dcItem(lib, layout, fd.id);
      floorRaw.add({
        key: `dcfloor:${fd.id}`,
        kind: 'device',
        item: fd.name,
        category: categoryPickerLabel(fd.category),
        itemTypeId: fd.id,
        pickKey: fd.id,
        itemId: fv?.id,
        siKey: fd.id,
        siAdjustable: !!layout.bomSiAdjustable?.[fd.id],
        vendorModel: variantLabel(fv),
        qty: 1,
        unitW: deviceTypicalW(fd, fv),
        notes: ['dc-floor', layout.colos.length > 1 ? `${colo.name.trim() || colo.id} ${f.name}` : f.name],
        properties: fv?.properties,
      });
    }
  }

  return {
    inRack,
    dc: { facilities: floorRaw.build(), crossRack: [] },
  };
}

function buildBomNodeTree(
  layoutId: string,
  layoutName: string,
  groups: { inRack: BomLine[]; dc: { facilities: BomLine[]; crossRack: BomLine[] } },
): BomNode {
  const leaf = (l: BomLine, pickable: boolean): BomNode => ({
    key: l.key,
    label: l.item,
    line: pickable ? l : { ...l, pickKey: undefined, siKey: undefined },
    children: [],
  });
  return {
    key: `dc:${layoutId}`,
    label: layoutName,
    children: [
      { key: 'dc:in-rack', label: 'In-rack items', children: groups.inRack.map((l) => leaf(l, false)) },
      {
        key: 'dc:items',
        label: 'DC items',
        children: [
          { key: 'dc:floor', label: 'Facility Items', children: groups.dc.facilities.map((l) => leaf(l, true)) },
          { key: 'dc:cross-rack', label: 'Cross-rack cables', children: groups.dc.crossRack.map((l) => leaf(l, true)) },
        ],
      },
    ],
  };
}

function computeFallbackInfraRows(lib: Library, designs: DesignLookup, layout: DcLayout): InfraTableRow[] {
  const index = buildAssignmentIndex(layout);
  const groups = [...infraGroups(lib, designs, layout, 'power', index), ...infraGroups(lib, designs, layout, 'cdu', index)];
  if (groups.length === 0) return [];
  const { rowById, coloByRowId } = buildRowMaps(layout);
  const label = (id: string) => {
    const a = index.byId.get(id);
    return a ? displayRackLabel(a, rowById.get(a.rowId), coloByRowId.get(a.rowId)) : id;
  };
  return groups.map((g) => ({
    key: `${g.role}:${g.infraIds.join()}`,
    warn: !(g.ok && g.itIds.length),
    head: `${g.role === 'power' ? 'Power' : 'CDU'} ${g.infraIds.map(label).join(' + ')}`,
    serves: g.itIds.map(label).join(', ') || '—',
    capLoad: `${g.capacityKw.toFixed(1)} / ${g.loadKw.toFixed(1)} kW`,
  }));
}

export interface DcSummaryPanelProps {
  lib: Library;
  designs: DesignLookup;
  layout: DcLayout;
  derived?: LayoutDerived;
  metrics?: ReturnType<typeof computeDcMetrics>;
  editor?: LayoutEditor;
  selectedColoIds?: readonly string[];
  onSelectColo?(coloId: string): void;
  onOpenColo?(coloId: string): void;
}

export function DcSummaryPanel({
  lib,
  designs,
  layout,
  derived,
  metrics: metricsProp,
  editor,
  selectedColoIds,
  onSelectColo,
  onOpenColo,
}: DcSummaryPanelProps) {
  const m = useMemo(
    () => metricsProp ?? derived?.metrics ?? computeDcMetrics(lib, designs, layout),
    [metricsProp, derived, lib, designs, layout],
  );
  const fallbackMaps = useMemo(
    () => (derived ? undefined : buildRowMaps(layout)),
    [derived, layout],
  );
  const rowById = derived ? derived.rowById : fallbackMaps!.rowById;
  const coloByRowId = derived ? derived.coloByRowId : fallbackMaps!.coloByRowId;
  const infraRows = useMemo(
    () => (derived ? derived.infraTableRows : computeFallbackInfraRows(lib, designs, layout)),
    [derived, lib, designs, layout],
  );

  const bomCacheRef = useRef<{
    lib: Library;
    rackBoms: Map<RackDesign, RackBomCacheEntry>;
    lastNoCross?: {
      designs: DesignLookup;
      layoutId: string;
      layoutName: string;
      colos: readonly Colo[];
      bomItems: DcLayout['bomItems'];
      bomSiAdjustable: DcLayout['bomSiAdjustable'];
      designCounts: ReadonlyMap<string, number>;
      node: BomNode;
    };
  }>(undefined);

  const bomRoot = useMemo(() => {
    let cache = bomCacheRef.current;
    if (!cache || cache.lib !== lib) {
      cache = { lib, rackBoms: new Map() };
      bomCacheRef.current = cache;
    }
    const hasCross = Boolean(layout.crossCables && layout.crossCables.length > 0);
    if (!hasCross && derived) {
      const prev = cache.lastNoCross;
      if (
        prev &&
        prev.designs === designs &&
        prev.layoutId === layout.id &&
        prev.layoutName === layout.name &&
        prev.colos === layout.colos &&
        prev.bomItems === layout.bomItems &&
        prev.bomSiAdjustable === layout.bomSiAdjustable &&
        sameDesignCounts(prev.designCounts, derived.designCounts)
      ) {
        return prev.node;
      }
      const groups = buildFastDcBomGroupsWithoutCross(lib, designs, layout, derived.designCounts, cache.rackBoms);
      const node = buildBomNodeTree(layout.id, layout.name, groups);
      cache.lastNoCross = {
        designs,
        layoutId: layout.id,
        layoutName: layout.name,
        colos: layout.colos,
        bomItems: layout.bomItems,
        bomSiAdjustable: layout.bomSiAdjustable,
        designCounts: derived.designCounts,
        node,
      };
      return node;
    }
    return buildBomNodeTree(layout.id, layout.name, buildDcBomGroups(lib, designs, layout));
  }, [lib, designs, layout, derived]);

  const itemsOf = useCallback((id: string) => lib.variants.of(id), [lib]);
  const selectedSet = useMemo(
    () => (selectedColoIds?.length ? new Set(selectedColoIds) : undefined),
    [selectedColoIds],
  );
  const multiColo = layout.colos.length > 1;

  return (
    <>
      <Section title="DC totals">
        <StatGrid
          stats={[
            { label: 'Racks', value: String(m.rackCount) },
            { label: 'Typical power', value: formatPower(m.typicalW) },
            { label: 'Max power', value: formatPower(m.maxW) },
            { label: 'Weight', value: formatWeight(m.weightKg) },
          ]}
        />
        {m.colos.length > 0 && (
          <div className="inspector-table-scroll">
            <table className="table" data-per-colo-table="">
              <thead>
                <tr>
                  <th>Colo</th>
                  <th className="num">Racks</th>
                  <th className="num">IT kW</th>
                  <th className="num">Budget kW</th>
                  <th className="num">Spare kW</th>
                  <th className="num">Tiles</th>
                  <th className="num">Empty rows</th>
                </tr>
              </thead>
              <tbody>
                {m.colos.map((c) => (
                  <MemoColoSummaryRow
                    key={c.coloId}
                    colo={c}
                    active={Boolean(selectedSet?.has(c.coloId))}
                    onSelectColo={onSelectColo}
                    onOpenColo={onOpenColo}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}
        <MemoRowSummaryTable rows={m.rows} rowById={rowById} coloByRowId={coloByRowId} multiColo={multiColo} />
        <MemoInfraTable rows={infraRows} />
        <MemoWarningList warnings={m.warnings} />
      </Section>
      <Section title="DC BOM">
        <BomTreeTable
          filename={layout.id}
          root={bomRoot}
          itemsOf={itemsOf}
          onPick={editor?.pickBomItem}
          onSiAdjustable={editor?.setSiAdjustable}
        />
      </Section>
    </>
  );
}

export const MemoDcSummaryPanel = memo(DcSummaryPanel);
