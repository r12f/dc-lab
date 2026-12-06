import { describe, expect, it } from 'vitest';
import { device, library, rackDesign, rackFrame } from '../../test/builders';
import { newPlacement } from '../design/placement';
import { assignTiles, duplicateRacks } from './assign';
import { duplicateElements } from './duplicate';
import { newAisle, newCrossAisle, newLayout, newRow, withColo } from './factory';
import { computeDcMetrics } from './metrics';
import { changeDesigns, moveAssignments, relabelAssignment, updateRows } from './move';
import type { DcLayout } from './types';

describe('row rename and assignment moves', () => {
  it('updates automatic rack labels across keystrokes while preserving custom labels and clean Row 2 duplication', () => {
    const sw = device({ id: 'sw-1', category: 'switch' });
    const frame = rackFrame({ id: 'net-42', units: 42 });
    const lib = library({ devices: [sw], racks: [frame] });
    const netDesign = rackDesign({
      id: 'net',
      name: 'Net Rack',
      templateId: frame.id,
      placements: [newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const designs = (id: string) => (id === 'net' ? netDesign : undefined);

    let l: DcLayout = withColo(newLayout('dc1', 'Hall 1'), {
      rows: [newRow('r1', 'Row 1')],
      sequence: ['r1'],
    });
    l = assignTiles(
      lib,
      designs,
      l,
      [
        { rowId: 'r1', tile: 1 },
        { rowId: 'r1', tile: 4 },
        { rowId: 'r1', tile: 7 },
      ],
      'net',
    ).layout;
    l = {
      ...l,
      assignments: l.assignments.map((a, idx) => (idx === 2 ? { ...a, label: 'TOR-EDGE-A' } : a)),
    };
    expect(l.assignments.map((a) => a.label)).toEqual(['C01-Row1-02', 'C01-Row1-05', 'TOR-EDGE-A']);

    for (const typed of ['', 'R', 'R0', 'R01']) {
      l = updateRows(l, ['r1'], { name: typed });
    }
    expect(l.colos[0]!.rows[0]!.name).toBe('R01');
    expect(l.assignments.map((a) => a.label)).toEqual(['C01-R01-02', 'C01-R01-05', 'TOR-EDGE-A']);

    const dup = duplicateElements(l, 'row', ['r1']);
    const row2Id = dup.ids[0];
    const row2Racks = dup.layout.assignments.filter((a) => a.rowId === row2Id);
    expect(row2Racks.map((a) => a.label)).toEqual(['C01-Row2-02', 'C01-Row2-05', 'TOR-EDGE-A 2']);

    const moved = moveAssignments(lib, designs, dup.layout, [row2Racks[0]!.id], 0, 1);
    expect(moved.error).toBeUndefined();
    expect(moved.layout.assignments.find((a) => a.id === row2Racks[0]!.id)?.label).toBe('C01-Row2-03');
  });

  it('deduplicates automatic rack labels across assignTiles, duplicateRacks, updateRows, and moveAssignments', () => {
    const sw = device({ id: 'sw-1', category: 'switch' });
    const cdu = device({ id: 'cdu-1', category: 'cdu', cooling: { capacityKw: 110, pumpW: 500 } });
    const itFrame = rackFrame({ id: 'net-42', units: 42 });
    const cduFrame = rackFrame({ id: 'cdu-sidecar', kind: 'cdu', units: 48 });
    const lib = library({ devices: [sw, cdu], racks: [itFrame, cduFrame] });

    const leafRack = rackDesign({
      id: 'leaf-rack',
      name: 'Leaf Rack',
      templateId: itFrame.id,
      abbr: 'LF',
      placements: [newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 40, face: 'front' })],
    });
    const cduSidecar = rackDesign({
      id: 'cdu-sidecar',
      name: 'CDU Sidecar',
      templateId: cduFrame.id,
      abbr: 'CDU',
      placements: [newPlacement('cdu1', cdu.id, 'CDU1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const designs = (id: string) => (id === 'leaf-rack' ? leafRack : id === 'cdu-sidecar' ? cduSidecar : undefined);

    const row1 = { ...newRow('row-1', 'Row 1'), tileCount: 6 };
    const aisle = newAisle('aisle-1');
    const row2 = { ...newRow('row-2', 'Row 2'), tileCount: 6 };
    let l: DcLayout = withColo(newLayout('dc-1', 'Hall 1'), {
      rows: [row1, row2],
      aisles: [aisle],
      sequence: ['row-1', 'aisle-1', 'row-2'],
    });

    l = assignTiles(lib, designs, l, [{ rowId: 'row-1', tile: 1 }], 'cdu-sidecar').layout;
    const t3 = assignTiles(lib, designs, l, [{ rowId: 'row-1', tile: 2 }], 'leaf-rack');
    l = t3.layout;
    const tile3RackId = t3.ids[0]!;
    l = assignTiles(lib, designs, l, [{ rowId: 'row-2', tile: 0 }], 'leaf-rack').layout;

    l = relabelAssignment(l, tile3RackId, 'C01-Row1-01');
    expect(l.assignments.find((a) => a.id === tile3RackId)?.label).toBe('C01-Row1-01');

    const t1 = assignTiles(lib, designs, l, [{ rowId: 'row-1', tile: 0 }], 'leaf-rack');
    l = t1.layout;
    const tile1RackId = t1.ids[0]!;
    expect(l.assignments.find((a) => a.id === tile1RackId)?.label).toBe('C01-Row1-01 2');

    const t5 = assignTiles(lib, designs, l, [{ rowId: 'row-1', tile: 4 }], 'leaf-rack');
    l = relabelAssignment(t5.layout, t5.ids[0]!, 'C01-Row1-04');
    const dup = duplicateRacks(lib, designs, l, [tile1RackId]);
    l = dup.layout;
    expect(l.assignments.find((a) => a.id === dup.ids[0])?.label).toBe('C01-Row1-04 2');

    const moved = moveAssignments(lib, designs, l, [dup.ids[0]!], 0, 2);
    expect(moved.error).toBeUndefined();
    l = moved.layout;
    expect(l.assignments.find((a) => a.id === dup.ids[0])?.label).toBe('C01-Row1-06');

    expect(updateRows(l, ['row-2'], { name: 'Row 1' }).colos[0]!.rows.find((r) => r.id === 'row-2')?.name).toBe('Row 2');
    expect(updateRows(l, ['row-2'], { name: '   ' }).colos[0]!.rows.find((r) => r.id === 'row-2')?.name).toBe('Row 2');

    l = updateRows(l, ['row-2'], { name: 'Row1' });
    expect(l.colos[0]!.rows.find((r) => r.id === 'row-2')?.name).toBe('Row1');
    const allLabels = l.assignments.map((a) => a.label);
    expect(new Set(allLabels).size).toBe(allLabels.length);
    expect(l.assignments.find((a) => a.rowId === 'row-2')?.label).toBe('C01-Row1-01 3');
    expect(computeDcMetrics(lib, designs, l).warnings).toEqual([]);
  });
});

describe('moveAssignments and changeDesigns', () => {
  const frame = rackFrame({ id: 'frame-1', widthMm: 600 });
  const lib = library({ racks: [frame] });
  const net = rackDesign({ id: 'n', name: 'Net', templateId: frame.id });
  const designs = (id: string) => (id === 'n' ? net : undefined);

  function sampleLayout(): DcLayout {
    const row = (id: string, name: string) => ({ ...newRow(id, name), tileCount: 10 });
    return {
      ...withColo(newLayout('l', 'L'), {
        rows: [row('r1', 'Row 1'), row('r2', 'Row 2'), row('r3', 'Row 3'), row('r4', 'Row 4')],
        aisles: [newAisle('a1'), { ...newAisle('a2'), kind: 'hot' }, newCrossAisle('x1')],
        sequence: ['r1', 'a1', 'r2', 'x1', 'r3', 'a2', 'r4'],
      }),
      assignments: [
        { id: 'k1', rowId: 'r1', startTile: 0, designId: 'n', label: 'Row1-01' },
        { id: 'k2', rowId: 'r1', startTile: 1, designId: 'n', label: 'Spare' },
        { id: 'k3', rowId: 'r2', startTile: 1, designId: 'n', label: 'Row2-02' },
      ],
    };
  }

  it('moves racks together across row blocks while updating automatic labels and preserving manual labels', () => {
    const r = moveAssignments(lib, designs, sampleLayout(), ['k1', 'k2'], 2, 3);
    expect(r.error).toBeUndefined();
    expect(r.layout.assignments.map((a) => [a.id, a.rowId, a.startTile, a.label])).toEqual([
      ['k1', 'r3', 3, 'Row3-04'],
      ['k2', 'r3', 4, 'Spare'],
      ['k3', 'r2', 1, 'Row2-02'],
    ]);
  });

  it('applies moves all-or-none when any rack overlaps or leaves row bounds, while allowing racks to shift into vacated spots', () => {
    const l = sampleLayout();
    expect(moveAssignments(lib, designs, l, ['k1', 'k2'], 1, 0)).toEqual({
      layout: l,
      error: 'Spare: Overlaps Row2-02',
    });
    expect(moveAssignments(lib, designs, l, ['k1'], -1, 0).error).toBe('Row1-01: no row there');
    expect(moveAssignments(lib, designs, l, ['k2'], 0, 9).error).toMatch(/^Spare: Needs 1 tiles/);
    expect(moveAssignments(lib, designs, l, ['k1', 'k2'], 0, 1).error).toBeUndefined();
  });

  it('reports zero changed racks when changeDesigns targets the already assigned design', () => {
    const r = changeDesigns(lib, designs, sampleLayout(), ['k1', 'k3'], 'n');
    expect(r.changed).toBe(0);
  });
});
