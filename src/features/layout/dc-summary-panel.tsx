import { memo } from 'react';
import { displayRackLabel, displayRowName } from '../../domain/layout/assign';
import { formatTiles } from '../../domain/layout/tiles';
import type { Library } from '../../domain/library/library';
import { buildRowMaps, type DcLayout } from '../../domain/layout/types';
import type { DesignLookup } from '../../domain/layout/tiles';
import { buildDcBomGroups, computeDcMetrics } from '../../domain/layout/metrics';
import type { BomNode } from '../../domain/bom/rack-bom-tree';
import { BomTreeTable } from '../../ui/bom-tree-table';
import { buildAssignmentIndex, infraGroups } from '../../domain/layout/infra';
import { formatPower, formatWeight } from '../../domain/units';
import { Section } from '../../ui/fields';
import { StatGrid, WarningList } from '../../ui/stat-grid';
import type { LayoutEditor } from './use-layout-editor';
import type { BomLine } from '../../domain/bom/types';

/** Power / CDU groups: capacity of the sidecars vs max power of the IT racks they serve. */
function InfraTable({ lib, designs, layout }: { lib: Library; designs: DesignLookup; layout: DcLayout }) {
  const index = buildAssignmentIndex(layout);
  const groups = [...infraGroups(lib, designs, layout, 'power', index), ...infraGroups(lib, designs, layout, 'cdu', index)];
  if (groups.length === 0) return null;
  const { rowById, coloByRowId } = buildRowMaps(layout);
  const label = (id: string) => {
    const a = index.byId.get(id);
    return a ? displayRackLabel(a, rowById.get(a.rowId), coloByRowId.get(a.rowId)) : id;
  };
  return (
    <div className="inspector-table-scroll">
      <table className="table">
        <thead><tr><th>Power / CDU</th><th>Serves</th><th className="num">Capacity / IT max</th></tr></thead>
        <tbody>
          {groups.map((g) => (
            <tr key={`${g.role}:${g.infraIds.join()}`} className={g.ok && g.itIds.length ? '' : 'warn'}>
              <td>{`${g.role === 'power' ? 'Power' : 'CDU'} ${g.infraIds.map(label).join(' + ')}`}</td>
              <td>{g.itIds.map(label).join(', ') || '—'}</td>
              <td className="num">{`${g.capacityKw.toFixed(1)} / ${g.loadKw.toFixed(1)} kW`}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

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

export function DcSummaryPanel({ lib, designs, layout, editor }: { lib: Library; designs: DesignLookup; layout: DcLayout; editor?: LayoutEditor }) {
  const m = computeDcMetrics(lib, designs, layout);
  const { rowById, coloByRowId } = buildRowMaps(layout);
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
            <table className="table">
              <thead><tr><th>Colo</th><th className="num">Racks</th><th className="num">Tiles</th><th className="num">IT power / budget</th></tr></thead>
              <tbody>
                {m.colos.map((c) => {
                  const over = c.budgetW !== undefined && c.typicalW > c.budgetW;
                  return (
                    <tr key={c.coloId} className={over || c.hasProblem ? 'warn' : ''}>
                      <td>{c.name}</td>
                      <td className="num">{c.rackCount}</td>
                      <td className="num">{`${formatTiles(c.tilesUsed)} / ${c.totalTiles}`}</td>
                      <td className="num">
                        {c.budgetW !== undefined ? `${formatPower(c.typicalW)} / ${formatPower(c.budgetW)}` : formatPower(c.typicalW)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <div className="inspector-table-scroll">
          <table className="table">
            <thead><tr><th>Row</th><th className="num">Tiles</th><th className="num">Power / budget</th><th className="num">PDU draw</th></tr></thead>
            <tbody>
              {m.rows.map((r) => {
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
        <InfraTable lib={lib} designs={designs} layout={layout} />
        <WarningList warnings={m.warnings} />
      </Section>
      <Section title="DC BOM">
        <BomTreeTable filename={layout.id} root={dcBomTree(lib, designs, layout)}
          itemsOf={(id) => lib.variants.of(id)} onPick={editor?.pickBomItem} onSiAdjustable={editor?.setSiAdjustable} />
      </Section>
    </>
  );
}

export const MemoDcSummaryPanel = memo(DcSummaryPanel);
