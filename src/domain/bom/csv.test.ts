import { describe, expect, it } from 'vitest';
import { bomTreeToCsv } from './csv';
import type { BomNode } from './rack-bom-tree';

const line = (item: string, qty: number) => ({
  key: item,
  kind: 'device' as const,
  item,
  category: 'C',
  vendorModel: 'V',
  qty,
  unitW: 0,
  notes: [],
});

describe('bomTreeToCsv', () => {
  it('emits Level column with rack at 0, frame/side elements at 1, devices at 2, and children at 3', () => {
    const root: BomNode = {
      key: 'r',
      label: 'Rack',
      children: [
        {
          key: 'f',
          label: 'Rack frame (42U)',
          line: line('Rack frame (42U)', 1),
          children: [
            {
              key: 's',
              label: 'SW',
              line: line('SW', 2),
              children: [{ key: 'o', label: 'Optic', line: line('Optic', 8), children: [] }],
            },
          ],
        },
      ],
    };
    const rows = bomTreeToCsv(root)
      .split('\n')
      .map((r) => r.split(','));
    expect(rows[0]!.slice(0, 2)).toEqual(['Level', 'Item']);
    expect(rows.slice(1).map((r) => [r[0], r[1]])).toEqual([
      ['0', 'Rack'],
      ['1', 'Rack frame (42U)'],
      ['2', 'SW'],
      ['3', 'Optic'],
    ]);
    expect(rows[1]!.slice(2).every((c) => c === '')).toBe(true);
  });
});
