import { describe, expect, it } from 'vitest';
import { library, rackDesign, rackFrame } from '../../test/builders';
import { newAisle, newCrossAisle, newLayout, newRow, withColo } from './factory';
import { changeDesigns, moveAssignments } from './move';
import type { DcLayout } from './types';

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

describe('moveAssignments and changeDesigns', () => {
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
