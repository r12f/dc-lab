import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { normalizeCableForType } from './cable-types';
import { newCable } from './factory';
import type { CableMedia } from './types';

describe('normalizeCableForType', () => {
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
});
