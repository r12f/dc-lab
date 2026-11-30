import { rowNameProblem } from '../../domain/layout/assign';
import type { DcLayout, RowFront, Row } from '../../domain/layout/types';
import type { LayoutEditor } from './use-layout-editor';
import { BatchNumber, BatchSelect, ValidatedTextField, common } from './batch-fields';

const facing: { value: RowFront; label: string }[] = [{ value: 'west', label: 'West (left)' }, { value: 'east', label: 'East (right)' }];

/** Edits one or several rows; a field changed here is applied to every selected row. */
export function RowForm({ rows, layout, editor }: { rows: Row[]; layout?: Pick<DcLayout, 'rows'>; editor: LayoutEditor }) {
  const set = (patch: Partial<Row>) => editor.updateElements<Row>('rows', rows.map((r) => r.id), patch);
  const allRows = layout ?? { rows };
  return (
    <>
      {rows.length === 1 && (
        <ValidatedTextField
          key={rows[0].id}
          label="Row name"
          value={rows[0].name}
          validate={(v) => rowNameProblem(allRows, rows[0].id, v)}
          onChange={(name) => set({ name })}
        />
      )}
      <div className="row3">
        <BatchNumber label="Tiles" value={common(rows, 'tileCount')} min={1} onChange={(tileCount) => set({ tileCount })} />
        <BatchNumber label="Tile pitch mm" value={common(rows, 'tileWidthMm')} min={1} onChange={(tileWidthMm) => set({ tileWidthMm })} />
        <BatchNumber label="Row depth mm" value={common(rows, 'tileDepthMm')} min={1} onChange={(tileDepthMm) => set({ tileDepthMm })} />
      </div>
      <div className="row2">
        <BatchNumber label="Power budget kW" value={common(rows, 'powerBudgetKw')} min={0} onChange={(powerBudgetKw) => set({ powerBudgetKw })} />
        <BatchSelect<RowFront> label="Front (cold aisle)" value={common(rows, 'frontFacing')} options={facing} onChange={(frontFacing) => set({ frontFacing })} />
      </div>
    </>
  );
}
