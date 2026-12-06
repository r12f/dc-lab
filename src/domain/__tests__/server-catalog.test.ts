import { describe, expect, it } from 'vitest';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { findProfile } from '../device/breakout';
import { resolvePort } from '../device/port-settings';

describe('2U Server', () => {
  const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());
  const s = lib.devices.get('server-2u-2s')!;
  it('is named by size only; its QSFP28 data port is first on the front panel (100G DR4 by default)', () => {
    expect(s.name).toBe('2U Server');
    const g = s.ports.find((x) => x.formFactor === 'QSFP28')!;
    expect([g.role, g.face, g.count, g.speedGbps]).toEqual(['data', 'front', 1, 100]);
    expect(s.ports[0].id).toBe(g.id);
    const r = resolvePort(lib, s, `${g.id}/1`, findProfile(s))!;
    expect([r.mode, r.optic?.fiberConnector]).toEqual(['1x100G', 'MPO-12']);
  });
});
