import { describe, expect, it } from 'vitest';
import { isFiberShuffle, normalizeCableForType } from './cable-types';
import type { CableMedia } from './types';

describe('normalizeCableForType and isFiberShuffle', () => {
  it('resets shuffle mapping, fiberCount, and polarity when normalizing a cable to non-fiber DAC', () => {
    const normalizedDac = normalizeCableForType({
      schema: 'dc-lab/cable@1',
      id: 'mpo8-4x4-copy',
      name: '4x OSFP DAC',
      type: 'copper-dac',
      fiberCount: 32,
      mapping: 'shuffle',
      polarity: 'B',
      speedGbps: 800,
      color: '#38bdf8',
      ends: {
        a: { count: 4, connector: 'OSFP' },
        b: { count: 4, connector: 'OSFP' },
      },
    });
    expect(normalizedDac.mapping).toBe('straight');
    expect(normalizedDac.fiberCount).toBeUndefined();
    expect(normalizedDac.polarity).toBeUndefined();
    expect(isFiberShuffle(normalizedDac)).toBe(false);
  });

  it('strips stale gender fields from duplex non-multi-fiber ends', () => {
    const normalizedLc = normalizeCableForType({
      schema: 'dc-lab/cable@1',
      id: 'lc-stale-gender',
      name: 'LC patch',
      type: 'fiber-sm',
      mapping: 'straight',
      color: '#38bdf8',
      ends: {
        a: { count: 1, connector: 'LC', gender: 'female' },
        b: { count: 1, connector: 'MDC', gender: 'female' },
      },
    } satisfies CableMedia);
    expect('gender' in normalizedLc.ends.a).toBe(false);
    expect('gender' in normalizedLc.ends.b).toBe(false);
  });
});
