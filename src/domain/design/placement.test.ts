import { describe, expect, it } from 'vitest';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { reconcileDesignPorts, toggleCrossRack } from './cross-rack';
import { expandPlacements, newPlacement, nextLabel } from './placement';

describe('repeatable placements expansion, labeling, and cross-rack reconciliation', () => {
  it('stacks repeated instances with sequential labels and prunes removed copies when repeat shrinks', () => {
    const frame = rackFrame({ id: 'net-42ru', units: 42 });
    const srv = device({
      id: 'rep-srv',
      category: 'server',
      repeatable: true,
      height: { units: 2, system: 'RU' },
      ports: [portGroup({ id: 'p1', label: 'NIC', formFactor: 'QSFP112', count: 2, speedGbps: 400, lanes: 4 })],
    });
    const lib = library({ devices: [srv], racks: [frame] });

    const srvPlacement = {
      ...newPlacement('pl-srv', srv.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
      repeat: 4,
    };
    const design = rackDesign({
      id: 'compute-rack',
      name: 'Compute Rack',
      templateId: frame.id,
      placements: [srvPlacement],
    });

    const expanded = expandPlacements(lib, design);
    expect(
      expanded.map((p) => ({ id: p.id, label: p.label, pos: p.mount.kind === 'rack' ? p.mount.position : -1 })),
    ).toEqual([
      { id: 'pl-srv', label: 'SRV1', pos: 1 },
      { id: 'pl-srv@2', label: 'SRV2', pos: 3 },
      { id: 'pl-srv@3', label: 'SRV3', pos: 5 },
      { id: 'pl-srv@4', label: 'SRV4', pos: 7 },
    ]);
    expect(nextLabel(design, 'SRV')).toBe('SRV5');

    const marked = toggleCrossRack(
      design,
      expanded.flatMap((inst) => [
        { placementId: inst.id, portRef: 'p1/1' },
        { placementId: inst.id, portRef: 'p1/2' },
      ]),
      lib,
    );
    expect(marked.error).toBeUndefined();

    const shrunk = reconcileDesignPorts(lib, {
      ...design,
      crossRack: marked.crossRack,
      placements: [{ ...srvPlacement, repeat: 2 }],
    });
    expect(shrunk.crossRack?.map((e) => e.placementId)).toEqual(['pl-srv', 'pl-srv', 'pl-srv@2', 'pl-srv@2']);
  });
});
