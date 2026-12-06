import { describe, expect, it } from 'vitest';
import { formatGbps, unitsIn } from './units';

describe('formatGbps', () => {
  it('formats speeds below 1000G in G and switches to T from 1000G upward', () => {
    expect(formatGbps(800)).toBe('800G');
    expect(formatGbps(1600)).toBe('1.6T');
    expect(formatGbps(3200)).toBe('3.2T');
  });
});

describe('unitsIn', () => {
  it('converts between RU and OU', () => {
    expect(unitsIn({ units: 2, system: 'RU' }, 'RU')).toBe(2);
    expect(unitsIn({ units: 1, system: 'OU' }, 'RU')).toBe(2);
    expect(unitsIn({ units: 1, system: 'RU' }, 'OU')).toBe(1);
    expect(unitsIn({ units: 0, system: 'RU' }, 'OU')).toBe(0);
  });
});
