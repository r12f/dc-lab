import { describe, expect, it } from 'vitest';
import { device, library, rackDesign, rackFrame } from '../../test/builders';
import { buildRackBom } from '../bom/rack-bom';
import { computeRackMetrics } from '../design/metrics';
import { newPlacement } from '../design/placement';
import type { DeviceDefinition } from '../device/types';
import { deviceMaxW, deviceTypicalW, withItemSpecs } from './variants';

describe('item variant spec overrides and stale cooling guards', () => {
  const frame = rackFrame({ id: 'rack-42', units: 42 });

  it('overrides power and weight where set, inherits unset fields, and keeps maxW at least typicalW', () => {
    const base = device({
      id: 'sw-mgmt',
      power: { typicalW: 80, maxW: 120 },
      weightKg: 8,
    });
    const lib = library({
      devices: [base],
      racks: [frame],
      variants: [
        {
          id: 'sw-within-max',
          name: 'WithinMax',
          target: 'device',
          itemId: base.id,
          vendor: 'V',
          model: 'WM',
          specs: { typicalW: 60, weightKg: 5 },
        },
        {
          id: 'sw-above-max',
          name: 'AboveMax',
          target: 'device',
          itemId: base.id,
          vendor: 'V',
          model: 'A',
          specs: { typicalW: 150, weightKg: 5 },
        },
      ],
    });

    const design = rackDesign({
      id: 'd',
      templateId: frame.id,
      placements: [
        newPlacement('p', base.id, 'M1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('q', base.id, 'M2', { kind: 'rack', position: 2, face: 'front' }),
      ],
    });

    const generic = computeRackMetrics(lib, design);
    expect(generic.typicalW).toBe(2 * base.power.typicalW);

    const within = computeRackMetrics(lib, { ...design, bomItems: { [base.id]: 'sw-within-max' } });
    expect(within.typicalW).toBe(2 * 60);
    expect(within.maxW).toBe(2 * base.power.maxW);

    const above = computeRackMetrics(lib, { ...design, bomItems: { [base.id]: 'sw-above-max' } });
    expect(above.typicalW).toBe(2 * 150);
    expect(above.maxW).toBe(2 * 150);
    expect(above.deviceWeightKg).toBeCloseTo(2 * 5);
    expect(
      buildRackBom(lib, { ...design, bomItems: { [base.id]: 'sw-above-max' } })
        .filter((l) => l.kind === 'device')
        .map((l) => [l.unitW, l.qty]),
    ).toEqual([[150, 2]]);
  });

  it('ignores stale cooling specs on non-cooling categories in power helpers and rack metrics', () => {
    const staleSwitch: DeviceDefinition = {
      ...device({ id: 'stale-switch', category: 'switch', power: { typicalW: 500, maxW: 600 } }),
      cooling: { capacityKw: 7, pumpW: 1200 },
    };
    expect(deviceTypicalW(staleSwitch)).toBe(500);
    expect(deviceMaxW(staleSwitch)).toBe(600);
    expect(withItemSpecs(staleSwitch, undefined).power).toEqual({ typicalW: 500, maxW: 600 });

    const lib = library({ devices: [staleSwitch], racks: [frame] });
    const design = rackDesign({
      id: 'd1',
      templateId: frame.id,
      placements: [newPlacement('p1', staleSwitch.id, 'SW1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const metrics = computeRackMetrics(lib, design);
    expect(metrics.typicalW).toBe(500);
    expect(metrics.maxW).toBe(600);
    expect(metrics.coolingCapacityKw).toBe(0);
  });

  it('synthesizes a Generic default variant for each item type, appends project variants, and respects hidden generic ids', () => {
    const sw = device({ id: 'sw-osfp', name: 'Test Switch' });
    const acme = {
      id: 'a1',
      name: 'Acme X',
      target: 'device' as const,
      itemId: sw.id,
      vendor: 'Acme',
      model: 'SW-6400',
      properties: { lead: 12 },
    };

    const emptyLib = library({ devices: [sw] });
    expect(emptyLib.variants.defaultOf(sw.id)).toMatchObject({
      id: `${sw.id}--generic`,
      vendor: 'Generic',
      target: 'device',
    });
    expect(emptyLib.variants.defaultOf('osfp-800g-2xdr4')?.target).toBe('optic');
    expect(emptyLib.variants.defaultOf('mpo8-smf')?.target).toBe('cable');

    const withAcme = library({ devices: [sw], variants: [acme] });
    expect(withAcme.variants.of(sw.id).map((v) => v.id)).toEqual([`${sw.id}--generic`, 'a1']);
    expect(withAcme.variants.defaultOf(sw.id)?.id).toBe(`${sw.id}--generic`);

    const deletedGeneric = library({
      devices: [sw],
      variants: [acme],
      hiddenBuiltins: [`${sw.id}--generic`],
    });
    expect(deletedGeneric.variants.of(sw.id).map((v) => v.id)).toEqual(['a1']);
  });
});
