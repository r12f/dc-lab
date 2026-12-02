import { memo, useCallback, useMemo } from 'react';
import { displayRackLabel, displayRowName } from '../../domain/layout/assign';
import { formatTiles } from '../../domain/layout/tiles';
import type { Library } from '../../domain/library/library';
import { buildRowMaps, type Colo, type DcLayout, type Row } from '../../domain/layout/types';
import type { DesignLookup } from '../../domain/layout/tiles';
import { buildDcBomGroups, computeDcMetrics, type RowMetrics } from '../../domain/layout/metrics';
import type { BomNode } from '../../domain/bom/rack-bom-tree';
import { BomTreeTable } from '../../ui/bom-tree-table';
import { buildAssignmentIndex, infraGroups } from '../../domain/layout/infra';
import { formatPower, formatWeight } from '../../domain/units';
import { Section } from '../../ui/fields';
import { StatGrid, WarningList } from '../../ui/stat-grid';
import { formatColoKw } from './dc-canvas';
import type { LayoutEditor } from './use-layout-editor';
import type { BomLine } from '../../domain/bom/types';

/** Power / CDU groups: capacity of the sidecars vs max power of the IT racks they serve. */
const MemoInfraTable = memo(function InfraTable({
  lib,
  designs,
  layout,
}: {
  lib: Library;
  designs: DesignLookup;
  layout: DcLayout;
}) {
  const rows = useMemo(() => {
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
  }, [lib, designs, layout]);

  if (rows.length === 0) return null;
  return (
    <div className="inspector-table-scroll">
      <table className="table">
        <thead><tr><th>Power / CDU</th><th>Serves</th><th className="num">Capacity / IT max</th></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key} className={r.warn ? 'warn' : ''}>
              <td>{r.head}</td>
              <td>{r.serves}</td>
              <td className="num">{r.capLoad}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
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
            const row = rowById.get(r.rowId);
            const colo = coloByRowId.get(r.rowId);
            const rowDisplay = row ? displayRowName(row) : r.rowId;
            return (
              <tr key={r.rowId} className={r.typicalW > r.budgetW || r.hasProblem ? 'warn' : ''}>
                <td>{multiColo && colo ? `${colo.name.trim() || colo.id} · ${rowDisplay}` : rowDisplay}</td>
                <td className="num">{`${formatTiles(r.tilesUsed)} / ${row?.tileCount ?? 0}`}</td>
                <td className="num">{`${formatPower(r.typicalW)} / ${formatPower(r.budgetW)}`}</td>
                <td className="num" title="Max power drawn from PDUs (power racks excluded)">{r.pduCount ? `${r.demandKw.toFixed(1)} kW / ${r.pduCount} PDU` : '—'}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
});

/**
 * DC BOM tree: "In-rack" — everything the racks hold (items picked per rack design in the Rack Designer, read-only
 * here) — and "DC items" — facility items (PDUs, cooling…) and cross-rack cables, whose items are picked here.
 */
function dcBomTree(lib: Library, designs: DesignLookup, layout: DcLayout): BomNode {
  const { inRack, dc } = buildDcBomGroups(lib, designs, layout);
  const leaf = (l: BomLine, pickable: boolean): BomNode => ({
    key: l.key,
    label: l.item,
    line: pickable ? l : { ...l, pickKey: undefined, siKey: undefined },
    children: [],
  });
  return {
    key: `dc:${layout.id}`, label: layout.name, children: [
      { key: 'dc:in-rack', label: 'In-rack items', children: inRack.map((l) => leaf(l, false)) },
      { key: 'dc:items', label: 'DC items', children: [
        { key: 'dc:floor', label: 'Facility Items', children: dc.facilities.map((l) => leaf(l, true)) },
        { key: 'dc:cross-rack', label: 'Cross-rack cables', children: dc.crossRack.map((l) => leaf(l, true)) },
      ] },
    ],
  };
}

export interface DcSummaryPanelProps {
  lib: Library;
  designs: DesignLookup;
  layout: DcLayout;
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
  metrics: metricsProp,
  editor,
  selectedColoIds,
  onSelectColo,
  onOpenColo,
}: DcSummaryPanelProps) {
  const m = useMemo(
    () => metricsProp ?? computeDcMetrics(lib, designs, layout),
    [metricsProp, lib, designs, layout],
  );
  const { rowById, coloByRowId } = useMemo(() => buildRowMaps(layout), [layout]);
  const bomRoot = useMemo(() => dcBomTree(lib, designs, layout), [lib, designs, layout]);
  const itemsOf = useCallback((id: string) => lib.variants.of(id), [lib]);
  const selectedSet = useMemo(
    () => (selectedColoIds?.length ? new Set(selectedColoIds) : undefined),
    [selectedColoIds],
  );
  const multiColo = layout.colos.length > 1;
  return (
    <>
      <Section title="DC totals">
        <StatGrid stats={[
          { label: 'Racks', value: String(m.rackCount) },
          { label: 'Typical power', value: formatPower(m.typicalW) },
          { label: 'Max power', value: formatPower(m.maxW) },
          { label: 'Weight', value: formatWeight(m.weightKg) },
        ]} />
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
                {m.colos.map((c) => {
                  const over = c.budgetW !== undefined && c.typicalW > c.budgetW;
                  const active = Boolean(selectedSet?.has(c.coloId));
                  const rowCls = [over || c.hasProblem ? 'warn' : '', active ? 'active' : ''].filter(Boolean).join(' ');
                  return (
                    <tr
                      key={c.coloId}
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
                })}
              </tbody>
            </table>
          </div>
        )}
        <MemoRowSummaryTable rows={m.rows} rowById={rowById} coloByRowId={coloByRowId} multiColo={multiColo} />
        <MemoInfraTable lib={lib} designs={designs} layout={layout} />
        <WarningList warnings={m.warnings} />
      </Section>
      <Section title="DC BOM">
        <BomTreeTable filename={layout.id} root={bomRoot}
          itemsOf={itemsOf} onPick={editor?.pickBomItem} onSiAdjustable={editor?.setSiAdjustable} />
      </Section>
    </>
  );
}

export const MemoDcSummaryPanel = memo(DcSummaryPanel);
