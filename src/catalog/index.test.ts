import { describe, expect, it } from 'vitest';
import { genderedConnector } from '../domain/optics/connectors';
import { heatSinkOf } from '../domain/ports/form-factors';
import { BUILTIN_CATALOG } from './index';

describe('built-in catalog invariants', () => {
  it('labels every shipped fiber cable with SMF or MMF, gendered MPO/MMC ends, and unique names', () => {
    const fiber = BUILTIN_CATALOG.cableMedia.filter((c) => c.type === 'fiber-sm' || c.type === 'fiber-mm');
    expect(fiber.length).toBeGreaterThan(0);
    for (const c of fiber) {
      expect(c.name, c.id).toMatch(c.type === 'fiber-sm' ? /\bSMF\b/ : /\bMMF\b/);
      for (const e of [c.ends.a, c.ends.b]) {
        if (e.gender) expect(c.name, c.id).toContain(genderedConnector(e.connector, e.gender));
      }
    }
    expect(new Set(fiber.map((c) => c.name)).size).toBe(fiber.length);
  });

  it('ships sub-800G optics as RHS and pairs 800G+ RHS optics with IHS twins', () => {
    for (const o of BUILTIN_CATALOG.optics.filter((x) => x.speedGbps < 800)) {
      expect(heatSinkOf(o), o.id).toBe('RHS');
    }
    const big = BUILTIN_CATALOG.optics.filter((x) => x.speedGbps >= 800);
    for (const o of big.filter((x) => heatSinkOf(x) === 'RHS')) {
      const twin = big.find((x) => x.id === `${o.id}-ihs`);
      expect(twin && [heatSinkOf(twin), twin.reach, twin.speedGbps, twin.name], o.id).toEqual([
        'IHS',
        o.reach,
        o.speedGbps,
        o.name.replace(/RHS$/, 'IHS'),
      ]);
    }
  });
});
