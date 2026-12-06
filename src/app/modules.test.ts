import { describe, expect, it } from 'vitest';
import { MODULE_GROUPS, MODULES } from './modules';

describe('MODULES and MODULE_GROUPS', () => {
  it('declares L10 / L11 / L12 integration-level metadata without parenthetical suffixes', () => {
    expect(MODULES.map((m) => [m.id, m.level, m.label])).toEqual([
      ['devices', 'L10', 'Devices'],
      ['optics', 'L10', 'Optics & Cables'],
      ['racks', 'L11', 'Racks'],
      ['designer', 'L11', 'Rack Designer'],
      ['layout', 'L12', 'DC Layout'],
      ['topo', 'L12', 'Topo Builder'],
    ]);

    for (const m of MODULES) {
      expect(m.label).not.toMatch(/\(L1[012]\)/);
    }

    expect(MODULE_GROUPS.map((g) => ({ level: g.level, ids: g.modules.map((m) => m.id) }))).toEqual([
      { level: 'L10', ids: ['devices', 'optics'] },
      { level: 'L11', ids: ['racks', 'designer'] },
      { level: 'L12', ids: ['layout', 'topo'] },
    ]);
  });
});
