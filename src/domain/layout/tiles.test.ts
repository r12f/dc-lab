import { describe, expect, it } from 'vitest';
import { library, rackDesign, rackFrame } from '../../test/builders';
import { assignmentAt, assignmentProblem, startInTile, tilesUsed, tileWidthOf } from './tiles';
import type { DcLayout, Row } from './types';

const standardFrame = rackFrame({ id: 'rack-1', name: 'Standard 600mm rack', widthMm: 600 });
const wideFrame = rackFrame({ id: 'rack-1-5', name: '1.5-tile rack', widthMm: 900 });
const lib = library({ racks: [standardFrame, wideFrame] });
const wide = rackDesign({ id: 'w', name: '1.5-tile', templateId: wideFrame.id });
const standard = rackDesign({ id: 's', name: 'Standard', templateId: standardFrame.id });
const designs = (id: string) => [wide, standard].find((d) => d.id === id);
const row = { id: 'r1', name: 'Row 1', tileCount: 6 } as Row;
const layoutWith = (assignments: DcLayout['assignments']) => ({ rows: [row], assignments }) as unknown as DcLayout;

describe('fractional rack tile widths', () => {
  it('computes whole and fractional tile widths from rack frame width', () => {
    expect(tileWidthOf(lib, standard)).toBe(1);
    expect(tileWidthOf(lib, wide)).toBe(1.5);
  });

  it('starts the next rack on a half-filled tile where the previous rack ends', () => {
    const l = layoutWith([{ id: 'a', rowId: 'r1', startTile: 0, designId: 'w', label: 'A' }]);
    expect(startInTile(lib, designs, l, 'r1', 1)).toBe(1.5);
    expect(assignmentAt(lib, designs, l, 'r1', 1)).toBeUndefined();
    expect(assignmentAt(lib, designs, l, 'r1', 0)?.id).toBe('a');
    expect(assignmentProblem(lib, designs, l, row, 1.5, 'w')).toBeUndefined();
    expect(assignmentProblem(lib, designs, l, row, 1, 'w')).toBe('Overlaps A');
  });

  it('sums fractional tile widths and rejects placements past the end of the row', () => {
    const a = [
      { id: 'a', rowId: 'r1', startTile: 0, designId: 'w', label: 'A' },
      { id: 'b', rowId: 'r1', startTile: 1.5, designId: 'w', label: 'B' },
    ];
    const l = layoutWith(a);
    expect(tilesUsed(lib, designs, a)).toBe(3);
    expect(assignmentAt(lib, designs, l, 'r1', 2)?.id).toBe('b');
    expect(startInTile(lib, designs, l, 'r1', 3)).toBe(3);
    expect(assignmentProblem(lib, designs, l, row, 4.5, 'w')).toBeUndefined();
    expect(assignmentProblem(lib, designs, l, row, 5, 'w')).toMatch(/Needs 1.5 tiles; row has 1/);
  });
});
