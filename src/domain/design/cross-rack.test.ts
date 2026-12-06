import { describe, expect, it } from 'vitest';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { planAssignments } from './cable-assign';
import { toggleCrossRack } from './cross-rack';
import { newPlacement } from './placement';
import type { CableEndpoint } from './types';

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
