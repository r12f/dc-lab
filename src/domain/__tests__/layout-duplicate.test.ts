import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { assignTiles } from '../layout/assign';
import { duplicateElements } from '../layout/duplicate';
import { newAisle, newFloatingTray, newLayout, newRow, newTray } from '../layout/factory';
import { infraGroups, infraWarnings } from '../layout/infra';
import { moveAssignments } from '../layout/move';
import { removeAssignments, removeLayoutElements } from '../layout/remove';
import type { DcLayout, RackAssignment } from '../layout/types';
import type { RackTemplate } from '../rack/types';

function sample(): DcLayout {
  return {
    ...newLayout('l', 'L'),
    rows: [newRow('r1', 'Row 1')],
    aisles: [newAisle('a1'), newAisle('a2')],
    sequence: ['a1', 'r1', 'a2'],
    trays: [newTray('t1', 'a1')],
    assignments: [{ id: 'r', rowId: 'r1', startTile: 2, designId: 'd', label: 'Row1-03' }],
  };
}

describe('duplicate and delete layout elements', () => {
  it('row copy goes at the east end, with its racks relabelled', () => {
    const { layout, ids } = duplicateElements(sample(), 'row', ['r1']);
    expect(layout.sequence).toEqual(['a1', 'r1', 'a2', ids[0]]);
    const copy = layout.rows.find((r) => r.id === ids[0])!;
    expect(copy.name).toBe('Row 2');
    expect(layout.assignments.filter((a) => a.rowId === copy.id)).toMatchObject([{ startTile: 2, label: 'Row2-03' }]);
    expect(new Set(layout.assignments.map((a) => a.id)).size).toBe(layout.assignments.length);
  });

  it('several aisles at once are appended at the east end in their west-to-east order', () => {
    const { layout, ids } = duplicateElements(sample(), 'aisle', ['a2', 'a1']);
    expect(ids).toHaveLength(2);
    expect(layout.sequence).toEqual(['a1', 'r1', 'a2', ids[0], ids[1]]);
    expect(layout.aisles.find((a) => a.id === ids[0])).toMatchObject({ kind: layout.aisles.find((a) => a.id === 'a1')!.kind });
  });

  it('tray copy moves to the next aisle without a tray of its kind', () => {
    const { layout, ids } = duplicateElements(sample(), 'tray', ['t1']);
    expect(layout.trays.find((t) => t.id === ids[0])!.overId).toBe('a2');
  });

  it('labels fractional-tile racks as Row2-02 (so subsequent moves auto-relabel), preserves custom labels, and remaps intra-selection Power/CDU serves', () => {
    const baseNetRack = BUILTIN_CATALOG_FOR_TESTS.racks.find((r) => r.id === 'network-48ru-600')!;
    const wideRack: RackTemplate = {
      ...baseNetRack,
      id: 'wide-900',
      name: 'Wide Network Rack 48RU (900mm)',
      widthMm: 900, // 900 mm / 600 mm tileWidthMm = 1.5 tiles
    };
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, { ...emptyProject(), racks: [wideRack] });
    const rackAt = (u: number) => ({ kind: 'rack' as const, position: u, face: 'front' as const });

    const widePod = {
      ...newDesign('wide-pod', 'Wide Pod', 'wide-900'),
      placements: [newPlacement('p1', 'server-2u', 'Srv 1', rackAt(1))],
    };
    const cduSidecar = {
      ...newDesign('cdu-sidecar', 'CDU Sidecar', 'cdu-rack-sidecar'),
      placements: [newPlacement('c1', 'cdu-in-row-sidecar-110kw', 'CDU 1', rackAt(1))],
    };
    const designs = (id: string) => (id === 'wide-pod' ? widePod : id === 'cdu-sidecar' ? cduSidecar : undefined);

    let l: DcLayout = {
      ...newLayout('dc1', 'Pod Hall'),
      rows: [newRow('row1', 'Row 1')],
      sequence: ['row1'],
    };

    // Place two 1.5-tile IT racks at tile 1 (startTile = 0 -> Row1-01) and tile 2 (startTile = 1.5 -> Row1-02),
    // one custom-labeled IT rack at tile 6 (startTile = 5 -> TOR-A), and a CDU Sidecar at tile 4 (startTile = 3 -> Row1-04).
    l = assignTiles(lib, designs, l, [{ rowId: 'row1', tile: 0 }, { rowId: 'row1', tile: 1 }], 'wide-pod').layout;
    l = assignTiles(lib, designs, l, [{ rowId: 'row1', tile: 3 }], 'cdu-sidecar').layout;
    l = assignTiles(lib, designs, l, [{ rowId: 'row1', tile: 5 }], 'wide-pod').layout;

    const [it1, it2, cdu1, customIt] = l.assignments;
    expect([it1.startTile, it1.label]).toEqual([0, 'Row1-01']);
    expect([it2.startTile, it2.label]).toEqual([1.5, 'Row1-02']);
    expect([cdu1.startTile, cdu1.label]).toEqual([3, 'Row1-04']);

    // Give the 4th rack a custom user label, and set explicit `serves` on Row1-04 -> [Row1-01, Row1-02].
    l = {
      ...l,
      assignments: l.assignments.map((a) => {
        if (a.id === customIt.id) return { ...a, label: 'TOR-A' };
        if (a.id === cdu1.id) return { ...a, serves: [it1.id, it2.id] };
        return a;
      }),
    };

    const dup = duplicateElements(l, 'row', ['row1']);
    const row2Id = dup.ids[0];
    const row2Racks = dup.layout.assignments.filter((a) => a.rowId === row2Id);
    expect(row2Racks.map((a) => [a.startTile, a.label])).toEqual([
      [0, 'Row2-01'],
      [1.5, 'Row2-02'],
      [3, 'Row2-04'],
      [5, 'TOR-A'],
    ]);

    const [r2It1, r2It2, r2Cdu, r2Custom] = row2Racks;
    // Duplicated CDU serves Row 2's duplicated IT racks, NOT Row 1's IT racks!
    expect(r2Cdu.serves).toEqual([r2It1.id, r2It2.id]);
    const groups = infraGroups(lib, designs, dup.layout, 'cdu');
    expect(groups).toHaveLength(2);
    expect(groups.map((g) => ({ infra: g.infraIds, it: g.itIds }))).toEqual([
      { infra: [cdu1.id], it: [it1.id, it2.id] },
      { infra: [r2Cdu.id], it: [r2It1.id, r2It2.id] },
    ]);
    expect(infraWarnings(lib, designs, dup.layout)).toEqual([]);

    // Moving `Row2-02` (`startTile = 1.5`) auto-relabels it to `Row2-08` (`startTile = 7.5`), while `TOR-A` stays `TOR-A`.
    const moved = moveAssignments(lib, designs, dup.layout, [r2It2.id, r2Custom.id], 0, 6);
    expect(moved.error).toBeUndefined();
    expect(moved.layout.assignments.find((a) => a.id === r2It2.id)?.label).toBe('Row2-08');
    expect(moved.layout.assignments.find((a) => a.id === r2Custom.id)?.label).toBe('TOR-A');
  });

  it('remaps cross-row intra-selection serves when duplicating a multi-row pod block', () => {
    const base: DcLayout = {
      ...newLayout('pod', 'Pod'),
      rows: [newRow('r1', 'Row 1'), newRow('r2', 'Row 2')],
      aisles: [newAisle('a1')],
      sequence: ['r1', 'a1', 'r2'],
      assignments: [
        { id: 'pwr-1', rowId: 'r1', startTile: 0, designId: 'pw', label: 'Row1-01', serves: ['it-1', 'it-2'] },
        { id: 'it-1', rowId: 'r1', startTile: 1, designId: 'it', label: 'Row1-02' },
        { id: 'it-2', rowId: 'r2', startTile: 0, designId: 'it', label: 'Row2-01' },
      ],
    };
    const { layout, ids } = duplicateElements(base, 'row', ['r2', 'r1']);
    expect(ids).toHaveLength(2);
    const [r3Id, r4Id] = ids;
    const r3Pwr = layout.assignments.find((a) => a.rowId === r3Id && a.startTile === 0)!;
    const r3It = layout.assignments.find((a) => a.rowId === r3Id && a.startTile === 1)!;
    const r4It = layout.assignments.find((a) => a.rowId === r4Id && a.startTile === 0)!;
    expect(r3Pwr.serves).toEqual([r3It.id, r4It.id]);
  });

  it('deleting a row or unassigning racks prunes deleted rack IDs from serves and crossCables without stranding adjacent sidecars', () => {
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());
    const rackAt = (u: number) => ({ kind: 'rack' as const, position: u, face: 'front' as const });
    const itDesign = {
      ...newDesign('it', 'IT', 'mgx-48ru'),
      placements: [newPlacement('s1', 'server-2u', 'Srv 1', rackAt(1))],
    };
    const cduDesign = {
      ...newDesign('cdu', 'CDU', 'cdu-rack-sidecar'),
      placements: [newPlacement('c1', 'cdu-in-row-sidecar-110kw', 'CDU 1', rackAt(1))],
    };
    const designs = (id: string) => (id === 'it' ? itDesign : id === 'cdu' ? cduDesign : undefined);

    const assignments: RackAssignment[] = [
      { id: 'r1-it', rowId: 'row1', startTile: 0, designId: 'it', label: 'Row1-01' },
      { id: 'r2-it', rowId: 'row2', startTile: 0, designId: 'it', label: 'Row2-01' },
      // `r2-cdu-only-r1` sits adjacent to `r2-it` in Row 2, but was explicitly pointed at `r1-it` in Row 1:
      { id: 'r2-cdu-only-r1', rowId: 'row2', startTile: 1, designId: 'cdu', label: 'Row2-02', serves: ['r1-it'] },
      // `r2-cdu-both` serves both `r1-it` (Row 1) and `r2-it` (Row 2):
      { id: 'r2-cdu-both', rowId: 'row2', startTile: 3, designId: 'cdu', label: 'Row2-04', serves: ['r1-it', 'r2-it'] },
    ];

    const layout: DcLayout = {
      ...newLayout('l', 'Hall'),
      rows: [newRow('row1', 'Row 1'), newRow('row2', 'Row 2')],
      sequence: ['row1', 'row2'],
      trays: [newTray('t-row1', 'row1'), newFloatingTray('ft-span', 'row1', 'row2', 2400)],
      facilities: [{ id: 'pdu-1', kind: 'pdu', name: 'PDU 1', x: 500, y: 500, widthMm: 1000, depthMm: 800, rowIds: ['row1', 'row2'] }],
      assignments,
      crossCables: [
        {
          id: 'xc-1',
          mediaId: 'mpo12-smf',
          from: [{ assignmentId: 'r1-it', placementId: 's1', portRef: 'p1' }],
          to: [{ assignmentId: 'r2-it', placementId: 's1', portRef: 'p1' }],
        },
      ],
    };

    const afterDelete = removeLayoutElements(layout, 'rows', ['row1']);
    expect(afterDelete.rows.map((r) => r.id)).toEqual(['row2']);
    expect(afterDelete.sequence).toEqual(['row2']);
    expect(afterDelete.trays).toEqual([]);
    expect(afterDelete.facilities[0].rowIds).toEqual(['row2']);
    expect(afterDelete.crossCables).toEqual([]);

    // `r2-cdu-only-r1` had all its explicit targets deleted -> reverts to `undefined` (serves adjacent `r2-it`, no false warning).
    const cduAdjacent = afterDelete.assignments.find((a) => a.id === 'r2-cdu-only-r1')!;
    expect(cduAdjacent.serves).toBeUndefined();
    // `r2-cdu-both` keeps its surviving explicit target `['r2-it']`.
    const cduExplicit = afterDelete.assignments.find((a) => a.id === 'r2-cdu-both')!;
    expect(cduExplicit.serves).toEqual(['r2-it']);
    expect(infraWarnings(lib, designs, afterDelete)).toEqual([]);

    // Unassigning `r2-it` directly also resets `r2-cdu-both.serves` to `undefined`.
    const afterUnassign = removeAssignments(afterDelete, ['r2-it']);
    expect(afterUnassign.assignments.find((a) => a.id === 'r2-cdu-both')?.serves).toBeUndefined();
  });
});
