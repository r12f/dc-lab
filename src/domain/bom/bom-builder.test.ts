import { describe, expect, it } from 'vitest';
import { BomBuilder } from './bom-builder';
import { lineTotalW } from './types';

describe('BomBuilder', () => {
  it('merges duplicate keys while conserving exact total watts across mixed unitW and explicit totalW', () => {
    const builder = new BomBuilder();
    builder.add({
      key: 'k1',
      kind: 'cable',
      item: 'Breakout Cable',
      category: 'Cable',
      vendorModel: 'Generic',
      qty: 1,
      unitW: 10,
      notes: [],
    });
    builder.add({
      key: 'k1',
      kind: 'cable',
      item: 'Breakout Cable',
      category: 'Cable',
      vendorModel: 'Generic',
      qty: 2,
      unitW: 33.33,
      totalW: 66.67,
      notes: [],
    });
    const merged = builder.build()[0]!;
    expect(merged.qty).toBe(3);
    expect(lineTotalW(merged)).toBeCloseTo(76.67, 5);
  });
});
