import { describe, expect, it } from 'vitest';
import { library, rackDesign, rackFrame } from '../../test/builders';
import { assignTiles, countAssignableRacks, duplicateRacks, nextSequentialLabel, rackLabel, sequentialLabelAllocator } from './assign';
import { newLayout, withColo } from './factory';
import type { DcLayout, Row } from './types';

const frame = rackFrame({ id: 'frame-1', widthMm: 600 });
const wideFrame = rackFrame({ id: 'frame-2', widthMm: 1200 });
const halfWideFrame = rackFrame({ id: 'frame-1-5', widthMm: 900 });
const lib = library({ racks: [frame, wideFrame, halfWideFrame] });
const net = rackDesign({ id: 'n', name: 'Net', templateId: frame.id });
const doubleWide = rackDesign({ id: 'w2', name: 'Double Wide', templateId: wideFrame.id });
const oneHalfWide = rackDesign({ id: 'w15', name: '1.5 Wide', templateId: halfWideFrame.id });
const allDesigns = [net, doubleWide, oneHalfWide];
const designs = (id: string) => allDesigns.find((d) => d.id === id);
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

  it('consumes tiles covered by newly placed multi-tile racks without listing them as skipped', () => {
    const row20 = { id: 'r1', name: 'Row 1', tileCount: 20 } as Row;
    const layout = withColo(newLayout('l', 'L'), { rows: [row20], sequence: ['r1'] });
    const all20 = Array.from({ length: 20 }, (_, tile) => ({ rowId: 'r1', tile }));

    const r = assignTiles(lib, designs, layout, all20, doubleWide.id);
    expect(r.ids).toHaveLength(10);
    expect(r.layout.assignments.map((a) => a.startTile)).toEqual([0, 2, 4, 6, 8, 10, 12, 14, 16, 18]);
    expect(r.skipped).toEqual([]);
  });

  it('still skips tiles blocked by pre-existing racks or with no room for multi-tile racks', () => {
    const row8 = { id: 'r1', name: 'Row 1', tileCount: 8 } as Row;
    const layout: DcLayout = {
      ...withColo(newLayout('l', 'L'), { rows: [row8], sequence: ['r1'] }),
      assignments: [{ id: 'x', rowId: 'r1', startTile: 3, designId: 'n', label: 'C01-Row1-04' }],
    };
    const all8 = Array.from({ length: 8 }, (_, tile) => ({ rowId: 'r1', tile }));
    const blocked = assignTiles(lib, designs, layout, all8, doubleWide.id);
    expect(blocked.ids).toHaveLength(3);
    expect(blocked.layout.assignments.filter((a) => a.id !== 'x').map((a) => a.startTile)).toEqual([0, 4, 6]);
    expect(blocked.skipped).toEqual([
      'Row 1 tile 3: Overlaps C01-Row1-04',
      'Row 1 tile 4: taken by C01-Row1-04',
    ]);

    const row5 = { id: 'r1', name: 'Row 1', tileCount: 5 } as Row;
    const empty5 = withColo(newLayout('l', 'L'), { rows: [row5], sequence: ['r1'] });
    const odd = assignTiles(
      lib,
      designs,
      empty5,
      Array.from({ length: 5 }, (_, tile) => ({ rowId: 'r1', tile })),
      doubleWide.id,
    );
    expect(odd.ids).toHaveLength(2);
    expect(odd.skipped).toEqual(['Row 1 tile 5: Needs 2 tiles; row has 1 from here']);
  });

  it('consumes covered tiles silently for fractional 1.5-tile racks', () => {
    const row3 = { id: 'r1', name: 'Row 1', tileCount: 3 } as Row;
    const layout = withColo(newLayout('l', 'L'), { rows: [row3], sequence: ['r1'] });
    const r = assignTiles(
      lib,
      designs,
      layout,
      [
        { rowId: 'r1', tile: 0 },
        { rowId: 'r1', tile: 1 },
        { rowId: 'r1', tile: 2 },
      ],
      oneHalfWide.id,
    );
    expect(r.ids).toHaveLength(2);
    expect(r.layout.assignments.map((a) => a.startTile)).toEqual([0, 1.5]);
    expect(r.skipped).toEqual([]);
  });
});

describe('countAssignableRacks', () => {
  it('matches assignTiles placement count for multi-tile, fractional, blocked, and odd-length selections', () => {
    const row20 = { id: 'r1', name: 'Row 1', tileCount: 20 } as Row;
    const empty20 = withColo(newLayout('l', 'L'), { rows: [row20], sequence: ['r1'] });
    const all20 = Array.from({ length: 20 }, (_, tile) => ({ rowId: 'r1', tile }));
    expect(countAssignableRacks(lib, designs, empty20, all20, doubleWide.id)).toBe(10);
    expect(countAssignableRacks(lib, designs, empty20, all20.slice(0, 10), doubleWide.id)).toBe(5);
    expect(countAssignableRacks(lib, designs, empty20, [{ rowId: 'r1', tile: 19 }], doubleWide.id)).toBe(0);
    expect(countAssignableRacks(lib, designs, empty20, all20, 'missing')).toBe(0);

    const row8 = { id: 'r1', name: 'Row 1', tileCount: 8 } as Row;
    const blockedLayout: DcLayout = {
      ...withColo(newLayout('l', 'L'), { rows: [row8], sequence: ['r1'] }),
      assignments: [{ id: 'x', rowId: 'r1', startTile: 3, designId: 'n', label: 'C01-Row1-04' }],
    };
    const all8 = Array.from({ length: 8 }, (_, tile) => ({ rowId: 'r1', tile }));
    const index = {
      rowById: new Map([[row8.id, row8]]),
      byRow: new Map([[row8.id, blockedLayout.assignments]]),
    };
    expect(countAssignableRacks(lib, designs, blockedLayout, all8, doubleWide.id, index)).toBe(
      assignTiles(lib, designs, blockedLayout, all8, doubleWide.id).ids.length,
    );

    const row3 = { id: 'r1', name: 'Row 1', tileCount: 3 } as Row;
    const empty3 = withColo(newLayout('l', 'L'), { rows: [row3], sequence: ['r1'] });
    const all3 = [
      { rowId: 'r1', tile: 0 },
      { rowId: 'r1', tile: 1 },
      { rowId: 'r1', tile: 2 },
    ];
    expect(countAssignableRacks(lib, designs, empty3, all3, oneHalfWide.id)).toBe(2);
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
