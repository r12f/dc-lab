import { describe, expect, it } from 'vitest';
import { device, library, portGroup, rackDesign } from '../../test/builders';
import { crossRackKeys, reconcileCrossRack, toggleCrossRack } from './cross-rack';
import { newPlacement } from './placement';
import type { RackDesign } from './types';

describe('reconcileCrossRack and toggleCrossRack', () => {
  const swOsfp = device({
    id: 'sw-osfp',
    ports: [
      portGroup({
        id: 'osfp',
        formFactor: 'OSFP',
        count: 4,
        speedGbps: 800,
        lanes: 8,
        breakoutModes: ['1x800G', '2x400G'],
      }),
    ],
  });
  const lib = library({ devices: [swOsfp] });

  it('reconciles cross-rack marks across empty cage, multi-leg, single-leg, and back to empty cage transitions', () => {
    const sw = newPlacement('sw1', swOsfp.id, 'SW1', { kind: 'rack', position: 40, face: 'front' });
    const base = rackDesign({
      id: 'r-osfp',
      templateId: 'network-42ru-600',
      placements: [sw],
      crossRack: [{ placementId: 'sw1', portRef: 'osfp/1' }],
    });

    const d2Leg: RackDesign = {
      ...base,
      placements: [{ ...sw, groupSettings: { osfp: { mode: '2x400G', reach: '2xDR4' } } }],
    };
    const marks2Leg = reconcileCrossRack(lib, d2Leg);
    expect(marks2Leg).toEqual([
      { placementId: 'sw1', portRef: 'osfp/1', connector: 1 },
      { placementId: 'sw1', portRef: 'osfp/1', connector: 2 },
    ]);

    const d1Leg: RackDesign = {
      ...d2Leg,
      crossRack: marks2Leg,
      placements: [{ ...sw, groupSettings: { osfp: { mode: '1x800G', reach: 'DR8' } } }],
    };
    const marks1Leg = reconcileCrossRack(lib, d1Leg);
    expect(marks1Leg).toEqual([{ placementId: 'sw1', portRef: 'osfp/1', connector: 1 }]);
    expect(crossRackKeys(d1Leg, lib).has('sw1|osfp/1|1')).toBe(true);

    const dEmpty: RackDesign = {
      ...d1Leg,
      crossRack: marks1Leg,
      placements: [{ ...sw, groupSettings: {} }],
    };
    expect(reconcileCrossRack(lib, dEmpty)).toEqual([{ placementId: 'sw1', portRef: 'osfp/1' }]);

    const unmarked = toggleCrossRack({ ...d1Leg, crossRack: marks1Leg }, [{ placementId: 'sw1', portRef: 'osfp/1', connector: 1 }], lib);
    expect(unmarked.error).toBeUndefined();
    expect(unmarked.crossRack).toEqual([]);
  });
});
