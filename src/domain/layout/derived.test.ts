import { describe, expect, it } from 'vitest';
import { newPlacement } from '../design/placement';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { assignTiles } from './assign';
import { buildLayoutDerived } from './derived';
import { newColo, newLayout, newRow } from './factory';
import type { DcLayout } from './types';

describe('buildLayoutDerived incremental parity', () => {
  it('matches cold derivation after adding, moving, updating serves, cross-cabling, and removing racks', () => {
    const srvFrame = rackFrame({ id: 'srv-42', kind: 'server', units: 42 });
    const pduFrame = rackFrame({ id: 'pdu-42', kind: 'power', units: 42 });
    const powerShelf = device({
      id: 'ps-20kw',
      category: 'power-shelf',
      height: { units: 3 },
      power: { typicalW: 0, maxW: 0, capacityW: 20000 },
    });
    const sw = device({
      id: 'sw-100g',
      power: { typicalW: 4000, maxW: 5000 },
      ports: [portGroup({ id: 'qsfp', formFactor: 'QSFP28', count: 4, speedGbps: 100, lanes: 4 })],
    });
    const itDesign = rackDesign({
      id: 'it-rack',
      name: 'IT Rack',
      abbr: 'IT',
      templateId: srvFrame.id,
      placements: [newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' })],
      crossRack: [{ placementId: 'sw1', portRef: 'qsfp/1' }],
    });
    const pduDesign = rackDesign({
      id: 'pdu-rack',
      name: 'PDU Rack',
      abbr: 'PDU',
      templateId: pduFrame.id,
      placements: [newPlacement('ps1', powerShelf.id, 'PS1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const lib = library({ devices: [sw, powerShelf], racks: [srvFrame, pduFrame] });
    const designs = (id: string) => (id === itDesign.id ? itDesign : id === pduDesign.id ? pduDesign : undefined);

    const row1 = { ...newRow('r1', 'Row 1'), tileCount: 10 };
    const row2 = { ...newRow('r2', 'Row 2'), tileCount: 10 };
    const base: DcLayout = {
      ...newLayout('dc-1', 'DC 1'),
      colos: [{ ...newColo('c1', 'C01', 0, 0), rows: [row1, row2], sequence: [row1.id, row2.id] }],
    };

    const step1 = assignTiles(lib, designs, base, [{ rowId: 'r1', tile: 0 }], pduDesign.id).layout;
    const d1 = buildLayoutDerived(lib, designs, step1);
    expect(buildLayoutDerived(lib, designs, step1, d1)).toBe(d1);

    const step2 = assignTiles(
      lib,
      designs,
      step1,
      [
        { rowId: 'r1', tile: 1 },
        { rowId: 'r1', tile: 2 },
      ],
      itDesign.id,
    ).layout;
    const d2 = buildLayoutDerived(lib, designs, step2, d1);
    expect(d2.metrics).toEqual(buildLayoutDerived(lib, designs, step2).metrics);
    expect(d2.recomputedRowIds.has('r1')).toBe(true);
    expect(d2.recomputedRowIds.has('r2')).toBe(false);

    const [pduA, itA, itB] = step2.assignments;
    const step3: DcLayout = {
      ...step2,
      assignments: [{ ...pduA!, serves: [itA!.id] }, itA!, itB!],
      crossCables: [
        {
          id: 'xc-1',
          mediaId: 'aoc-100g',
          from: [{ assignmentId: itA!.id, placementId: 'sw1', portRef: 'qsfp/1' }],
          to: [{ assignmentId: itB!.id, placementId: 'sw1', portRef: 'qsfp/1' }],
        },
      ],
    };
    const d3 = buildLayoutDerived(lib, designs, step3, d2);
    expect(d3.metrics).toEqual(buildLayoutDerived(lib, designs, step3).metrics);
    expect(d3.powerGroupByInfraId.get(pduA!.id)?.itIds).toEqual([itA!.id]);

    const step4: DcLayout = {
      ...step3,
      assignments: [pduA!, { ...itA!, startTile: 4 }, itB!],
      crossCables: [],
    };
    const d4 = buildLayoutDerived(lib, designs, step4, d3);
    expect(d4.metrics).toEqual(buildLayoutDerived(lib, designs, step4).metrics);

    const step5: DcLayout = { ...step4, assignments: [pduA!, { ...itA!, startTile: 4 }] };
    const d5 = buildLayoutDerived(lib, designs, step5, d4);
    expect(d5.metrics).toEqual(buildLayoutDerived(lib, designs, step5).metrics);
    expect(d5.metrics.rackCount).toBe(2);
  });
});
