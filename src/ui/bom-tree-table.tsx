import { useState } from 'react';
import type { BomNode } from '../domain/bom/rack-bom-tree';
import { bomColumnReactKeys, bomColumns, isBuiltinBomColumn, SI_HEADER } from '../domain/bom/columns';
import { bomTreeToCsv } from '../domain/bom/csv';
import { formatPower } from '../domain/units';
import { downloadText } from '../io/download';
import { useAppStore } from '../state/store';
import { Button } from './button';
import type { ItemVariant } from '../domain/items/types';
import { variantLabel } from '../domain/items/variants';
import { GENERIC_SUFFIX } from '../domain/items/types';

interface Props {
  root: BomNode;
  filename: string;
  /** Items (vendor products) of an item type; with `onPick`, each line's Vendor / Model (PN) becomes a picker. */
  itemsOf?(itemTypeId: string): ItemVariant[];
  /** Picks the item for a line (undefined = Generic). */
  onPick?(pickKey: string, itemId: string | undefined): void;
  /** Sets a line's "SI may adjust" flag; with it the column is a checkbox. */
  onSiAdjustable?(siKey: string, on: boolean): void;
}

/** BOM as an expandable tree table: the first column is indented by depth, groups collapse. */
export function BomTreeTable({ root, filename, itemsOf, onPick, onSiAdjustable }: Props) {
  const defs = useAppStore((s) => s.project.propertyDefs);
  const cols = bomColumns(defs);
  const colKeys = bomColumnReactKeys(cols);
  const [closed, setClosed] = useState<Set<string>>(new Set());
  const toggle = (k: string) => setClosed((c) => { const n = new Set(c); if (n.has(k)) n.delete(k); else n.add(k); return n; });

  const rows: { node: BomNode; depth: number }[] = [];
  const walk = (n: BomNode, depth: number) => {
    rows.push({ node: n, depth });
    if (!closed.has(n.key)) n.children.forEach((c) => walk(c, depth + 1));
  };
  walk(root, 0);

  return (
    <div className="table-scroll">
      <table className="table bom-tree">
        <thead>
          <tr>{cols.map((c, ci) => <th key={colKeys[ci]} className={c.numeric ? 'num' : undefined}>{c.header}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map(({ node, depth }) => {
            const l = node.line;
            const caret = node.children.length ? (closed.has(node.key) ? '+' : '−') : '';
            return (
              <tr key={node.key} className={l ? undefined : 'group'} title={l?.notes.join(', ')}>
                {cols.map((c, i) => {
                  const colKey = colKeys[i]!;
                  if (i === 0) {
                    return (
                      <td key={colKey} style={{ paddingLeft: 4 + depth * 14 }}>
                        <div className="bom-item">
                          <span className="caret bom-caret" onClick={() => node.children.length && toggle(node.key)}
                            style={{ cursor: node.children.length ? 'pointer' : undefined }}>{caret}</span>
                          <span className="bom-item-label">
                            {node.label}
                            {!l && node.children.length === 0 && <span className="muted"> — empty</span>}
                          </span>
                        </div>
                      </td>
                    );
                  }
                  if (!l) return <td key={colKey} />;
                  if (isBuiltinBomColumn(c, 'si', SI_HEADER) && onSiAdjustable && l.siKey) {
                    const key = l.siKey;
                    return (
                      <td key={colKey}>
                        <input type="checkbox" checked={!!l.siAdjustable} title="System integrator may optimise / adjust this line (e.g. cable length)"
                          onChange={(e) => onSiAdjustable(key, e.target.checked)} />
                      </td>
                    );
                  }
                  if (isBuiltinBomColumn(c, 'vendor-model', 'Vendor / Model (PN)') && l.itemFixed) {
                    return <td key={colKey} title="Item fixed on the cable run (cabling view)">{`${l.vendorModel} (run)`}</td>;
                  }
                  if (isBuiltinBomColumn(c, 'vendor-model', 'Vendor / Model (PN)') && onPick && itemsOf && l.itemTypeId && l.pickKey) {
                    const items = itemsOf(l.itemTypeId);
                    const key = l.pickKey;
                    return (
                      <td key={colKey}>
                        <select className="bom-pick" value={l.itemId ?? ''} title="Item (vendor / PN) bought for this line"
                          onChange={(e) => onPick(key, e.target.value.endsWith(GENERIC_SUFFIX) ? undefined : e.target.value)}>
                          {items.map((v) => <option key={v.id} value={v.id}>{v.id.endsWith(GENERIC_SUFFIX) ? 'Generic' : variantLabel(v) || v.id}</option>)}
                        </select>
                      </td>
                    );
                  }
                  const v = c.cell(l);
                  return <td key={colKey} className={c.numeric ? 'num' : undefined}>{c.power && typeof v === 'number' ? formatPower(v) : v}</td>;
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
      <Button onClick={() => downloadText(`${filename}-bom.csv`, bomTreeToCsv(root, defs), 'text/csv')}
        title="Tree order with a Level column (rack = 0, rack frame / side elements / cables = 1, …)">Export CSV</Button>
    </div>
  );
}
