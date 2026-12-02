import { lineTotalW, type BomLine } from '../domain/bom/types';
import { bomColumnReactKeys, bomColumns, isBuiltinBomColumn, type BomColumn } from '../domain/bom/columns';
import { bomToCsv } from '../domain/bom/csv';
import type { PropertyDef } from '../domain/properties/types';
import { formatPower } from '../domain/units';
import { downloadText } from '../io/download';
import { useAppStore } from '../state/store';
import { Button } from './button';
import type { ItemVariant } from '../domain/items/types';
import { GENERIC_SUFFIX } from '../domain/items/types';
import { variantLabel } from '../domain/items/variants';

function escapeCsvCell(v: string | number): string {
  const s = String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function bomColumnsToCsv(lines: readonly BomLine[], cols: readonly BomColumn[]): string {
  const rows: (string | number)[][] = [
    cols.map((c) => c.header),
    ...lines.map((l) =>
      cols.map((c) => {
        if (isBuiltinBomColumn(c, 'qty', 'Qty')) return l.qty;
        if (c.power) return isBuiltinBomColumn(c, 'total-w', 'Total W') ? lineTotalW(l) : l.unitW;
        return c.cell(l);
      }),
    ),
  ];
  return rows.map((r) => r.map(escapeCsvCell).join(',')).join('\n');
}

export function exportBomTableCsv(
  filename: string,
  lines: readonly BomLine[],
  defs: readonly PropertyDef[],
  download: (filename: string, text: string, mime?: string) => void = downloadText,
  columns?: readonly BomColumn[],
): void {
  const csv = columns ? bomColumnsToCsv(lines, columns) : bomToCsv([...lines], defs);
  download(`${filename}-bom.csv`, csv, 'text/csv');
}

export function BomTable({
  lines,
  filename,
  itemsOf,
  onPick,
  columns,
  download = downloadText,
  showExport = true,
}: {
  lines: BomLine[]; filename: string;
  /** Items of an item type; with `onPick`, lines carrying a pick key get a Vendor / Model (PN) picker. */
  itemsOf?(itemTypeId: string): ItemVariant[];
  onPick?(pickKey: string, itemId: string | undefined): void;
  /** Columns shown (default: the rack BOM's); the CSV keeps the full column set. */
  columns?: BomColumn[];
  /** Optional download handler (defaults to browser `downloadText`). */
  download?(filename: string, text: string, mime?: string): void;
  /** Whether to render the per-table `Export CSV` button (`true` by default; `false` when unified at pane level). */
  showExport?: boolean;
}) {
  const defs = useAppStore((s) => s.project.propertyDefs);
  const cols = columns ?? bomColumns(defs);
  const colKeys = bomColumnReactKeys(cols);
  return (
    <div className="table-scroll">
      <table className="table">
        <thead>
          <tr>{cols.map((c, ci) => <th key={colKeys[ci]} className={c.numeric ? 'num' : undefined}>{c.header}</th>)}</tr>
        </thead>
        <tbody>
          {lines.map((l) => (
            <tr key={l.key} title={l.notes.join(', ')}>
              {cols.map((c, ci) => {
                if (isBuiltinBomColumn(c, 'vendor-model', 'Vendor / Model (PN)') && onPick && itemsOf && l.itemTypeId && l.pickKey) {
                  const key = l.pickKey;
                  return (
                    <td key={colKeys[ci]}>
                      <select className="bom-pick" value={l.itemId ?? ''} title="Item (vendor / PN) bought for this line"
                        onChange={(e) => onPick(key, e.target.value.endsWith(GENERIC_SUFFIX) ? undefined : e.target.value)}>
                        {itemsOf(l.itemTypeId).map((x) => <option key={x.id} value={x.id}>{x.id.endsWith(GENERIC_SUFFIX) ? 'Generic' : variantLabel(x) || x.id}</option>)}
                      </select>
                    </td>
                  );
                }
                const v = c.cell(l);
                return <td key={colKeys[ci]} className={c.numeric ? 'num' : undefined}>{c.power && typeof v === 'number' ? formatPower(v) : v}</td>;
              })}
            </tr>
          ))}
        </tbody>
      </table>
      {showExport && (
        <Button onClick={() => exportBomTableCsv(filename, lines, defs, download, columns)}>Export CSV</Button>
      )}
    </div>
  );
}
