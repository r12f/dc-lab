import { describe, expect, it } from 'vitest';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { planAssignments } from './cable-assign';
import { crossRackKeys, reconcileCrossRack, reconcileDesignPorts, toggleCrossRack } from './cross-rack';
import { newPlacement } from './placement';
import type { CableEndpoint, RackDesign } from './types';

describe('cross-rack port marking', () => {
  const frame = rackFrame({ id: 'rack-42', units: 42 });
  const sw = device({
    id: 'sw-mgmt',
    ports: [portGroup({ id: 'rj45', role: 'mgmt', formFactor: 'RJ45', count: 4, speedGbps: 1, lanes: 1 })],
  });
  const lib = library({ devices: [sw], racks: [frame] });

  const makeDesign = () =>
    rackDesign({
      id: 'd',
      templateId: frame.id,
      placements: [
        newPlacement('m1', sw.id, 'M1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('m2', sw.id, 'M2', { kind: 'rack', position: 2, face: 'front' }),
      ],
    });
  const ep = (placementId: string, i: number): CableEndpoint => ({ placementId, portRef: `rj45/${i}` });

  it('marks unselected ports and unmarks when every selected port is already marked', () => {
    const design = makeDesign();
    design.crossRack = toggleCrossRack(design, [ep('m1', 1), ep('m1', 2)]).crossRack;
    expect(design.crossRack).toHaveLength(2);

    design.crossRack = toggleCrossRack(design, [ep('m1', 2), ep('m1', 3)]).crossRack;
    expect(design.crossRack.map((e) => e.portRef)).toEqual(['rj45/1', 'rj45/2', 'rj45/3']);

    design.crossRack = toggleCrossRack(design, [ep('m1', 1), ep('m1', 3)]).crossRack;
    expect(design.crossRack.map((e) => e.portRef)).toEqual(['rj45/2']);
  });

  it('prevents marking cabled connectors as cross-rack and prevents cabling cross-rack connectors', () => {
    const design = makeDesign();
    design.cables.push({ id: 'c1', from: [ep('m1', 1)], to: [ep('m2', 1)], route: 'left', mediaId: 'cat6a', quantity: 1 });
    expect(toggleCrossRack(design, [ep('m1', 1)]).error).toMatch(/in-rack cable/);

    design.crossRack = [ep('m1', 2)];
    expect(planAssignments(lib, design, [ep('m1', 2)], [ep('m2', 2)], 'cat6a', 'left').error).toMatch(/cross-rack/);
    expect(planAssignments(lib, design, [ep('m1', 3)], [ep('m2', 3)], 'cat6a', 'left').error).toBeUndefined();
  });
});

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

  it('preserves unknown-device placements and cables while dropping cables whose destination port was removed', () => {
    const knownPlacement = newPlacement('sw1', swOsfp.id, 'SW1', { kind: 'rack', position: 10, face: 'front' });
    const unknownPlacement = newPlacement('p-unknown', 'missing-device', 'UNK1', { kind: 'rack', position: 1, face: 'front' });
    const designUnknown = rackDesign({
      id: 'r-unknown',
      templateId: 'network-42ru-600',
      placements: [knownPlacement, unknownPlacement],
      cables: [
        {
          id: 'c-unknown-end',
          mediaId: 'dac-800g',
          from: [{ placementId: 'sw1', portRef: 'osfp/1' }],
          to: [{ placementId: 'p-unknown', portRef: 'osfp/1' }],
          route: 'left',
          quantity: 1,
        },
      ],
    });
    expect(reconcileDesignPorts(lib, designUnknown)).toBe(designUnknown);

    const designRemovedPort = rackDesign({
      id: 'r-removed-port',
      templateId: 'network-42ru-600',
      placements: [knownPlacement],
      cables: [
        {
          id: 'c-removed-end',
          mediaId: 'dac-800g',
          from: [{ placementId: 'sw1', portRef: 'osfp/1' }],
          to: [{ placementId: 'sw1', portRef: 'osfp/99' }],
          route: 'left',
          quantity: 1,
        },
      ],
    });
    expect(reconcileDesignPorts(lib, designRemovedPort).cables).toEqual([]);
  });
});
