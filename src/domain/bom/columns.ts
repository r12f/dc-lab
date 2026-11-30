import type { PropertyDef } from '../properties/types';
import { formatValue, valueOf } from '../properties/properties';
import type { BomLine } from './types';
import { lineTotalW } from './types';

/** Column: may the system integrator optimise / adjust the line (e.g. cable length for bend radius). */
export const SI_HEADER = 'SI may adjust';

/** One BOM column: header + cell text. Shared by the table view and CSV export. */
export interface BomColumn {
  header: string;
  numeric?: boolean;
  /** The cell is watts: the table shows it as power (W / kW); the CSV keeps the number. */
  power?: boolean;
  cell(line: BomLine): string | number;
}

/** Custom properties marked `showInBom`; each line shows values for its own kind (untyped topology placeholders stay blank). */
function propertyColumns(defs: readonly PropertyDef[]): BomColumn[] {
  return defs.filter((d) => d.showInBom).map((def) => ({
    header: def.name,
    cell: (l: BomLine) => {
      if (!l.itemTypeId && !l.properties && (l.key.startsWith('group:') || l.key.startsWith('link:'))) return '';
      return def.appliesTo.includes(l.kind) ? formatValue(def, valueOf(l, def)) : '';
    },
  }));
}

export function bomColumns(defs: readonly PropertyDef[], withPowerDetail = false): BomColumn[] {
  return [
    { header: 'Item', cell: (l) => l.item },
    { header: 'Category', cell: (l) => l.category },
    { header: 'Vendor / Model (PN)', cell: (l) => l.vendorModel },
    ...propertyColumns(defs),
    { header: 'Qty', numeric: true, cell: (l) => l.qty },
    { header: SI_HEADER, cell: (l) => (l.siAdjustable ? 'Yes' : '') },
    ...(withPowerDetail ? [{ header: 'Unit W', numeric: true, power: true, cell: (l: BomLine) => l.unitW }] : []),
    { header: 'Total W', numeric: true, power: true, cell: (l) => { const w = lineTotalW(l); return withPowerDetail ? w : w || ''; } },
    ...(withPowerDetail ? [{ header: 'Notes', cell: (l: BomLine) => l.notes.join(' ') }] : []),
  ];
}
