import { describe, expect, it } from 'vitest';
import { library, rackDesign, rackFrame } from '../../test/builders';
import { assignTiles, duplicateRacks, nextSequentialLabel, rackLabel, sequentialLabelAllocator } from './assign';
import { newLayout, withColo } from './factory';
import type { DcLayout, Row } from './types';

const frame = rackFrame({ id: 'frame-1', widthMm: 600 });
const lib = library({ racks: [frame] });
const net = rackDesign({ id: 'n', name: 'Net', templateId: frame.id });
const designs = (id: string) => (id === 'n' ? net : undefined);
const row = { id: 'r1', name: 'Row 1', tileCount: 4 } as Row;

describe('assignTiles', () => {
  it('assigns one design to every free selected tile in order and reports taken tiles', () => {
    const layout: DcLayout = {
      ...withColo(newLayout('l', 'L'), { rows: [row], sequence: ['r1'] }),
      assignments: [{ id: 'x', rowId: 'r1', startTile: 1, designId: 'n', label: 'C01-Row1-02' }],
    };
    const r = assignTiles(
      lib,
      designs,
      layout,
      [
        { rowId: 'r1', tile: 3 },
        { rowId: 'r1', tile: 0 },
        { rowId: 'r1', tile: 1 },
      ],
      'n',
    );
    expect(r.layout.assignments.filter((a) => a.id !== 'x').map((a) => [a.startTile, a.label])).toEqual([
      [0, 'C01-Row1-01'],
      [3, 'C01-Row1-04'],
    ]);
    expect(r.skipped).toEqual(['Row 1 tile 2: taken by C01-Row1-02']);
  });
});

describe('duplicateRacks', () => {
  it('copies each rack to the next free tile in its row and skips when no room remains', () => {
    const layout: DcLayout = {
      ...withColo(newLayout('l', 'L'), { rows: [row], sequence: ['r1'] }),
      assignments: [
        { id: 'a', rowId: 'r1', startTile: 0, designId: 'n', label: 'C01-Row1-01' },
        { id: 'b', rowId: 'r1', startTile: 1, designId: 'n', label: 'C01-Row1-02' },
      ],
    };
    const r = duplicateRacks(lib, designs, layout, ['a']);
    expect(r.layout.assignments.find((x) => x.id === r.ids[0])).toMatchObject({
      startTile: 2,
      designId: 'n',
      label: 'C01-Row1-03',
    });
    const full = duplicateRacks(lib, designs, r.layout, ['a', 'b', r.ids[0]!]);
    expect(full.ids).toHaveLength(1);
    expect(full.skipped).toHaveLength(2);
  });
});

describe('sequential label allocator', () => {
  it('matches stateless nextSequentialLabel across sparse gaps and repeated bases', () => {
    const initialLabels = ['Server 10', 'Tor 2', 'Tor 3'];
    const oracleLabels = new Set(initialLabels);
    const usedLabels = new Set(initialLabels);
    const allocSeq = sequentialLabelAllocator(usedLabels);
    const seqInputs = [
      'Server 10',
      'Server',
      'Server',
      'Server 2',
      'Tor',
      'Tor',
      'Tor 2',
      ...Array.from({ length: 15 }, (_, idx) => `Server ${idx + 1}`),
    ];
    for (const base of seqInputs) {
      const expected = nextSequentialLabel(oracleLabels, base);
      oracleLabels.add(expected);
      expect(allocSeq(base)).toBe(expected);
    }
    expect(usedLabels).toEqual(oracleLabels);
  });

  it('falls back to Row when rowName is empty or whitespace', () => {
    expect(rackLabel('', 0)).toBe('Row-01');
    expect(rackLabel('   ', 1)).toBe('Row-02');
  });
});
