import type { PropertyDef } from '../properties/types';
import { formatValue, valueOf } from '../properties/properties';
import type { BomLine } from './types';
import { lineTotalW } from './types';

/** Column: may the system integrator optimise / adjust the line (e.g. cable length for bend radius). */
export const SI_HEADER = 'SI may adjust';

export type BuiltinBomColumnKey =
  | 'item'
  | 'category'
  | 'vendor-model'
  | 'qty'
  | 'si'
  | 'unit-w'
  | 'total-w'
  | 'notes'
  | 'derivation'
  | 'power-pcs';

/** One BOM column: header + cell text. Shared by the table view and CSV export. */
export interface BomColumn {
  /** Stable column identifier (`prop:<id>` for custom properties; built-in key for standard columns). */
  readonly key?: string;
  header: string;
  numeric?: boolean;
  /** The cell is watts: the table shows it as power (W / kW); the CSV keeps the number. */
  power?: boolean;
  cell(line: BomLine): string | number;
}

/**
 * True when `col` is the built-in column `builtinKey` (falling back to `fallbackHeader` only for
 * caller-supplied synthetic `BomColumn`s without `key`, so a custom property with `key: "prop:..."`
 * whose `name` matches a built-in header never impersonates the built-in column).
 */
export function isBuiltinBomColumn(
  col: Pick<BomColumn, 'key' | 'header'>,
  builtinKey: BuiltinBomColumnKey,
  fallbackHeader: string,
): boolean {
  return col.key !== undefined ? col.key === builtinKey : col.header === fallbackHeader;
}

/**
 * Distinct React keys for `cols` in column order: preserves `col.key` (or `col:<header>`) when unique,
 * disambiguating any duplicate keys with `#2`, `#3`, … so `<thead>` and `<tbody>` cells never collide.
 */
export function bomColumnReactKeys(cols: readonly Pick<BomColumn, 'key' | 'header'>[]): string[] {
  const used = new Set<string>();
  const nextSuffix = new Map<string, number>();
  return cols.map((c) => {
    const base = c.key !== undefined && c.key !== '' ? c.key : `col:${c.header}`;
    if (!used.has(base)) {
      used.add(base);
      nextSuffix.set(base, 2);
      return base;
    }
    let n = nextSuffix.get(base) ?? 2;
    while (used.has(`${base}#${n}`)) n++;
    const key = `${base}#${n}`;
    used.add(key);
    nextSuffix.set(base, n + 1);
    return key;
  });
}

/** Custom properties marked `showInBom`; each line shows values for its own kind (untyped topology placeholders stay blank). */
function propertyColumns(defs: readonly PropertyDef[]): BomColumn[] {
  return defs.filter((d) => d.showInBom).map((def) => ({
    key: `prop:${def.id}`,
    header: def.name,
    cell: (l: BomLine) => {
      if (!l.itemTypeId && !l.properties && (l.key.startsWith('group:') || l.key.startsWith('link:'))) return '';
      return def.appliesTo.includes(l.kind) ? formatValue(def, valueOf(l, def)) : '';
    },
  }));
}

export function bomColumns(defs: readonly PropertyDef[], withPowerDetail = false): BomColumn[] {
  return [
    { key: 'item', header: 'Item', cell: (l) => l.item },
    { key: 'category', header: 'Category', cell: (l) => l.category },
    { key: 'vendor-model', header: 'Vendor / Model (PN)', cell: (l) => l.vendorModel },
    ...propertyColumns(defs),
    { key: 'qty', header: 'Qty', numeric: true, cell: (l) => l.qty },
    { key: 'si', header: SI_HEADER, cell: (l) => (l.siAdjustable ? 'Yes' : '') },
    ...(withPowerDetail ? [{ key: 'unit-w', header: 'Unit W', numeric: true, power: true, cell: (l: BomLine) => l.unitW }] : []),
    { key: 'total-w', header: 'Total W', numeric: true, power: true, cell: (l) => { const w = lineTotalW(l); return withPowerDetail ? w : w || ''; } },
    ...(withPowerDetail ? [{ key: 'notes', header: 'Notes', cell: (l: BomLine) => l.notes.join(' ') }] : []),
  ];
}
