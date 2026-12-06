import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { isFiberShuffle, normalizeCableForType } from './cable-types';
import { newCable } from './factory';
import type { CableMedia } from './types';

describe('normalizeCableForType and isFiberShuffle', () => {
  it('clears active powerWPerEnd, direct-attach speedGbps, and optical fiber counts when switching cable types', () => {
    const aecCopy: CableMedia = {
      ...structuredClone(BUILTIN_CATALOG.cableMedia.find((c) => c.id === 'aec-800g')!),
      id: 'aec-800g-copy',
      name: '800G OSFP AEC (copy)',
      powerWPerEnd: 10,
    };

    const asDac = normalizeCableForType({ ...aecCopy, type: 'copper-dac' });
    expect('powerWPerEnd' in asDac).toBe(false);
    expect(asDac.speedGbps).toBe(800);

    const asPower = normalizeCableForType({ ...asDac, type: 'power' });
    expect('powerWPerEnd' in asPower).toBe(false);
    expect('speedGbps' in asPower).toBe(false);

    const created = newCable('new-cable');
    expect(created.fiberCount).toBe(2);
    expect(created.ends.a.fibers).toBe(2);

    const switchedDac = normalizeCableForType({
      ...created,
      type: 'copper-dac',
      ends: {
        a: { ...created.ends.a, connector: 'OSFP' },
        b: { ...created.ends.b, connector: 'OSFP' },
      },
    });
    expect('fiberCount' in switchedDac).toBe(false);
    expect('fibers' in switchedDac.ends.a).toBe(false);
    expect('fibers' in switchedDac.ends.b).toBe(false);
    expect(JSON.stringify(switchedDac)).not.toContain('fiberCount');
    expect(JSON.stringify(switchedDac)).not.toContain('"fibers"');
  });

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
