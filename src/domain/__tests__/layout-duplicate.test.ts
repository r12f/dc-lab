import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SHIPPED_CATALOG, BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { DcSummaryPanel } from '../../features/layout/dc-summary-panel';
import { TilePanel } from '../../features/layout/tile-panel';
import type { LayoutEditor } from '../../features/layout/use-layout-editor';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { assignTiles } from '../layout/assign';
import { duplicateElements } from '../layout/duplicate';
import { newAisle, newFloatingTray, newLayout, newRow, newTray, withColo } from '../layout/factory';
import { floorWarnings } from '../layout/floor-plan';
import { addFloatingTray, insertAnchor } from '../layout/insert';
import { infraGroups, infraWarnings } from '../layout/infra';
import { buildDcBomGroups, computeDcMetrics } from '../layout/metrics';
import { moveAssignments } from '../layout/move';
import { removeAssignments, removeLayoutElements } from '../layout/remove';
import type { DcLayout, RackAssignment } from '../layout/types';
import type { RackTemplate } from '../rack/types';

function sample(): DcLayout {
  return {
    ...withColo(newLayout('l', 'L'), {
      rows: [newRow('r1', 'Row 1')],
      aisles: [newAisle('a1'), newAisle('a2')],
      sequence: ['a1', 'r1', 'a2'],
      trays: [newTray('t1', 'a1')],
    }),
    assignments: [{ id: 'r', rowId: 'r1', startTile: 2, designId: 'd', label: 'Row1-03' }],
  };
}

describe('duplicate and delete layout elements', () => {
  it('row copy goes at the east end, with its racks relabelled', () => {
    const { layout, ids } = duplicateElements(sample(), 'row', ['r1']);
    expect(layout.colos[0]!.sequence).toEqual(['a1', 'r1', 'a2', ids[0]]);
    const copy = layout.colos[0]!.rows.find((r) => r.id === ids[0])!;
    expect(copy.name).toBe('Row 2');
    expect(layout.assignments.filter((a) => a.rowId === copy.id)).toMatchObject([{ startTile: 2, label: 'Row2-03' }]);
    expect(new Set(layout.assignments.map((a) => a.id)).size).toBe(layout.assignments.length);
  });

  it('several aisles at once are appended at the east end in their west-to-east order', () => {
    const { layout, ids } = duplicateElements(sample(), 'aisle', ['a2', 'a1']);
    expect(ids).toHaveLength(2);
    expect(layout.colos[0]!.sequence).toEqual(['a1', 'r1', 'a2', ids[0], ids[1]]);
    expect(layout.colos[0]!.aisles.find((a) => a.id === ids[0])).toMatchObject({ kind: layout.colos[0]!.aisles.find((a) => a.id === 'a1')!.kind });
  });

  it('tray copy moves to the next aisle without a tray of its kind', () => {
    const { layout, ids } = duplicateElements(sample(), 'tray', ['t1']);
    expect(layout.colos[0]!.trays.find((t) => t.id === ids[0])!.overId).toBe('a2');
  });

  it('labels fractional-tile racks as Row2-02 (so subsequent moves auto-relabel), suffixes custom labels uniquely, and remaps intra-selection Power/CDU serves', () => {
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

    let l: DcLayout = withColo(newLayout('dc1', 'Pod Hall'), {
      rows: [newRow('row1', 'Row 1')],
      sequence: ['row1'],
    });

    // Place two 1.5-tile IT racks at tile 1 (startTile = 0 -> C01-Row1-01) and tile 2 (startTile = 1.5 -> C01-Row1-02),
    // one custom-labeled IT rack at tile 6 (startTile = 5 -> TOR-A), and a CDU Sidecar at tile 4 (startTile = 3 -> C01-Row1-04).
    l = assignTiles(lib, designs, l, [{ rowId: 'row1', tile: 0 }, { rowId: 'row1', tile: 1 }], 'wide-pod').layout;
    l = assignTiles(lib, designs, l, [{ rowId: 'row1', tile: 3 }], 'cdu-sidecar').layout;
    l = assignTiles(lib, designs, l, [{ rowId: 'row1', tile: 5 }], 'wide-pod').layout;

    const [it1, it2, cdu1, customIt] = l.assignments;
    expect([it1.startTile, it1.label]).toEqual([0, 'C01-Row1-01']);
    expect([it2.startTile, it2.label]).toEqual([1.5, 'C01-Row1-02']);
    expect([cdu1.startTile, cdu1.label]).toEqual([3, 'C01-Row1-04']);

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
      [0, 'C01-Row2-01'],
      [1.5, 'C01-Row2-02'],
      [3, 'C01-Row2-04'],
      [5, 'TOR-A 2'],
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

    // Moving `Row2-02` (`startTile = 1.5`) auto-relabels it to `Row2-08` (`startTile = 7.5`), while `TOR-A 2` stays `TOR-A 2`.
    const moved = moveAssignments(lib, designs, dup.layout, [r2It2.id, r2Custom.id], 0, 6);
    expect(moved.error).toBeUndefined();
    expect(moved.layout.assignments.find((a) => a.id === r2It2.id)?.label).toBe('C01-Row2-08');
    expect(moved.layout.assignments.find((a) => a.id === r2Custom.id)?.label).toBe('TOR-A 2');
  });

  it('remaps cross-row intra-selection serves when duplicating a multi-row pod block', () => {
    const base: DcLayout = {
      ...withColo(newLayout('pod', 'Pod'), {
        rows: [newRow('r1', 'Row 1'), newRow('r2', 'Row 2')],
        aisles: [newAisle('a1')],
        sequence: ['r1', 'a1', 'r2'],
      }),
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
      ...withColo(newLayout('l', 'Hall'), {
        rows: [newRow('row1', 'Row 1'), newRow('row2', 'Row 2')],
        sequence: ['row1', 'row2'],
        trays: [newTray('t-row1', 'row1'), newFloatingTray('ft-span', 'row1', 'row2', 2400)],
        facilities: [{ id: 'pdu-1', kind: 'pdu', name: 'PDU 1', x: 500, y: 500, widthMm: 1000, depthMm: 800, rowIds: ['row1', 'row2'] }],
      }),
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
    expect(afterDelete.colos[0]!.rows.map((r) => r.id)).toEqual(['row2']);
    expect(afterDelete.colos[0]!.sequence).toEqual(['row2']);
    expect(afterDelete.colos[0]!.trays).toEqual([]);
    expect(afterDelete.colos[0]!.facilities[0]!.rowIds).toEqual(['row2']);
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

  it('suffixes custom rack labels sequentially, copies intra-selection crossCables (updating DC BOM Qty), and clamps duplicated Floating trays inside the room', () => {
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());
    const rackAt = (u: number) => ({ kind: 'rack' as const, position: u, face: 'front' as const });
    const swDesign = {
      ...newDesign('sw-rack', 'Switch Rack', 'network-42ru-600'),
      placements: [newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', rackAt(1))],
      crossRack: [
        { placementId: 'sw1', portRef: 'osfp/1' },
        { placementId: 'sw1', portRef: 'osfp/2' },
      ],
    };
    const designs = (id: string) => (id === 'sw-rack' ? swDesign : undefined);
    // Find a valid OSFP AOC (long reach, no transceiver required) in BUILTIN_CATALOG_FOR_TESTS
    const osfpCableId = BUILTIN_CATALOG_FOR_TESTS.cableMedia.find(
      (c) => c.ends.a.connector === 'OSFP' && c.ends.b.connector === 'OSFP' && (c.maxLengthM ?? 100) >= 20,
    )!.id;

    let l: DcLayout = withColo(newLayout('dc-dup', 'Pod Hall'), {
      rows: [newRow('row1', 'Row 1'), newRow('row2', 'Row 2'), newRow('spine', 'Spine Row')],
      aisles: [newAisle('a1'), newAisle('a2')],
      sequence: ['row1', 'a1', 'row2', 'a2', 'spine'],
      trays: [
        newTray('t-a1', 'a1'),
        newTray('t-a2', 'a2'),
        newFloatingTray('ft-1', 'row1', 'spine', 8000),
      ],
    });
    l = assignTiles(
      lib,
      designs,
      l,
      [
        { rowId: 'row1', tile: 0 },
        { rowId: 'row1', tile: 1 },
        { rowId: 'row2', tile: 0 },
        { rowId: 'spine', tile: 0 },
      ],
      'sw-rack',
    ).layout;

    const [r1a, r1b, r2a, spineRack] = l.assignments;
    l = {
      ...l,
      assignments: l.assignments.map((a) => (a.id === r1a.id ? { ...a, label: 'Compute-A' } : a)),
      crossCables: [
        // 1. Intra-row cable inside Row 1 (`Compute-A` <-> `Row1-02`)
        {
          id: 'xc-intra-r1',
          mediaId: osfpCableId,
          from: [{ assignmentId: r1a.id, placementId: 'sw1', portRef: 'osfp/1' }],
          to: [{ assignmentId: r1b.id, placementId: 'sw1', portRef: 'osfp/1' }],
        },
        // 2. Cross-row pod cable between Row 1 and Row 2 (`Compute-A` <-> `Row2-01`)
        {
          id: 'xc-pod-r1-r2',
          mediaId: osfpCableId,
          from: [{ assignmentId: r1a.id, placementId: 'sw1', portRef: 'osfp/2' }],
          to: [{ assignmentId: r2a.id, placementId: 'sw1', portRef: 'osfp/1' }],
        },
        // 3. External uplink from Row 2 to unselected Spine Row (`Row2-01` <-> `SpineRow-01`) — must NOT duplicate onto occupied Spine port
        {
          id: 'xc-ext-spine',
          mediaId: osfpCableId,
          from: [{ assignmentId: r2a.id, placementId: 'sw1', portRef: 'osfp/2' }],
          to: [{ assignmentId: spineRack.id, placementId: 'sw1', portRef: 'osfp/1' }],
        },
      ],
    };

    const bomCableQty = (layout: DcLayout) =>
      buildDcBomGroups(lib, designs, layout).dc.crossRack.reduce((sum, ln) => sum + ln.qty, 0);

    expect(bomCableQty(l)).toBe(3);

    // Duplicate Row 1 alone -> `Compute-A 2`, `Row4-02`, and copies `xc-intra-r1` (while skipping `xc-pod-r1-r2` & `xc-ext-spine`)
    const singleRowDup = duplicateElements(l, 'row', ['row1']);
    const copiedRowId = singleRowDup.ids[0];
    const copiedRowRacks = singleRowDup.layout.assignments.filter((a) => a.rowId === copiedRowId);
    expect(copiedRowRacks.map((a) => a.label)).toEqual(['Compute-A 2', 'C01-Row4-02']);
    expect(new Set(singleRowDup.layout.assignments.map((a) => a.label)).size).toBe(singleRowDup.layout.assignments.length);
    expect(singleRowDup.layout.crossCables).toHaveLength(4);
    expect(bomCableQty(singleRowDup.layout)).toBe(4);
    expect(computeDcMetrics(lib, designs, singleRowDup.layout).warnings).toEqual([]);

    // Duplicate Row 1 again -> `Compute-A 3`
    const thirdRowDup = duplicateElements(singleRowDup.layout, 'row', [copiedRowId]);
    const thirdRowRacks = thirdRowDup.layout.assignments.filter((a) => a.rowId === thirdRowDup.ids[0]);
    expect(thirdRowRacks.map((a) => a.label)).toEqual(['Compute-A 3', 'C01-Row5-02']);

    // Duplicate multi-row pod block `['row1', 'row2']` -> copies both `xc-intra-r1` and `xc-pod-r1-r2`, skipping `xc-ext-spine`
    const podDup = duplicateElements(l, 'row', ['row2', 'row1']);
    expect(podDup.layout.crossCables).toHaveLength(5);
    expect(new Set(podDup.layout.crossCables!.map((c) => c.id)).size).toBe(5);
    // Add floating tray span across the new rows too so cross-row routing has zero warnings
    const podLayoutWithSpan: DcLayout = withColo(podDup.layout, {
      trays: podDup.layout.colos[0]!.trays.map((t) => (t.id === 'ft-1' ? { ...t, toId: podDup.ids[1] } : t)),
    });
    expect(bomCableQty(podLayoutWithSpan)).toBe(5);
    expect(computeDcMetrics(lib, designs, podLayoutWithSpan).warnings).toEqual([]);

    // Duplicate Floating tray (`y = 8000`, `widthMm = 300`, `room.depthMm = 16000`) 7 times -> clamps at `15700` inside room
    let trayLayout = l;
    let lastTrayId = 'ft-1';
    for (let i = 0; i < 7; i++) {
      const r = duplicateElements(trayLayout, 'tray', [lastTrayId]);
      trayLayout = r.layout;
      lastTrayId = r.ids[0];
    }
    const lastTray = trayLayout.colos[0]!.trays.find((t) => t.id === lastTrayId)!;
    expect(lastTray.y).toBe(15700);
    expect(lastTray.y! + lastTray.widthMm).toBeLessThanOrEqual(trayLayout.colos[0]!.room.depthMm);
    expect(floorWarnings(trayLayout)).toEqual([]);

    // `addFloatingTray` via `insertAnchor` on a south-wall tray also clamps inside the room
    const anchor = insertAnchor(trayLayout, { kind: 'tray', ids: [lastTrayId] });
    const added = addFloatingTray(trayLayout, anchor.rows, anchor.y);
    const addedTray = added.layout.colos[0]!.trays.find((t) => t.id === added.id)!;
    expect(addedTray.y).toBe(15700);
    expect(floorWarnings(added.layout)).toEqual([]);

    // Hand-authored out-of-room floating tray is flagged by `floorWarnings`
    const outOfRoom: DcLayout = withColo(l, {
      trays: [...l.colos[0]!.trays, newFloatingTray('ft-out', 'row1', 'row2', 16400)],
    });
    expect(floorWarnings(outOfRoom)).toContain('Floating tray ft-out extends outside the room');
  });

  it('drops unselected cross-row Power and CDU serves when duplicating rows, preventing false pooling and preserving supply/cooling overload warnings', () => {
    const lib = new Library(SHIPPED_CATALOG, emptyProject());
    const rackAt = (u: number) => ({ kind: 'rack' as const, position: u, face: 'front' as const });

    const powerRack = {
      ...newDesign('pwr-rack', 'Power Rack', 'power-rack-48ru', 'PWR'),
      placements: [newPlacement('ps-1', 'power-shelf-mgx-110kw', 'Power Shelf 1', rackAt(1))],
    };
    const cduRack = {
      ...newDesign('cdu-rack', 'CDU Rack', 'cdu-rack-sidecar', 'CDU'),
      placements: [newPlacement('cdu-1', 'cdu-in-row-sidecar-110kw', 'CDU 1', rackAt(1))],
    };
    const computeRack = {
      ...newDesign('cmp-rack', 'Compute Rack', 'mgx-48ru', 'CMP'),
      placements: Array.from({ length: 8 }, (_, idx) =>
        newPlacement(`gpu-${idx + 1}`, 'gpu-tray-1ru-lc-4x800g', `GPU ${idx + 1}`, rackAt(idx + 1)),
      ),
    };
    const designMap = new Map([powerRack, cduRack, computeRack].map((d) => [d.id, d]));
    const designs = (id: string) => designMap.get(id);

    // 1. Power sidecar in Row 1 explicitly serving Row1-02 + cross-row Row2-01 (109.8 kW < 118.4 kW max -> overloaded).
    let l: DcLayout = withColo(newLayout('hall-1', 'Hall 1'), {
      rows: [
        { ...newRow('row1', 'Row 1'), tileCount: 2 },
        { ...newRow('row2', 'Row 2'), tileCount: 1 },
      ],
      sequence: ['row1', 'row2'],
    });
    l = assignTiles(lib, designs, l, [{ rowId: 'row1', tile: 0 }], 'pwr-rack').layout;
    l = assignTiles(lib, designs, l, [{ rowId: 'row1', tile: 1 }, { rowId: 'row2', tile: 0 }], 'cmp-rack').layout;

    const [r1Pwr, r1Cmp, r2Cmp] = l.assignments;
    l = {
      ...l,
      assignments: l.assignments.map((a) =>
        a.id === r1Pwr.id ? { ...a, serves: [r1Cmp.id, r2Cmp.id] } : a,
      ),
    };

    const beforeMetrics = computeDcMetrics(lib, designs, l);
    expect(beforeMetrics.rackCount).toBe(3);
    expect(beforeMetrics.typicalW).toBe(99_200);
    expect(beforeMetrics.maxW).toBe(118_400);
    expect(beforeMetrics.warnings).toEqual([
      'C01-Row1-01: supply 109.80 kW < 118.40 kW max of C01-Row1-02, C01-Row2-01',
    ]);

    // Duplicate Row 1 alone -> creates Row 3 (C01-Row3-01 PWR, C01-Row3-02 CMP).
    const dup = duplicateElements(l, 'row', ['row1']);
    const row3Id = dup.ids[0];
    const [r3Pwr, r3Cmp] = dup.layout.assignments.filter((a) => a.rowId === row3Id);
    expect([r3Pwr.label, r3Cmp.label]).toEqual(['C01-Row3-01', 'C01-Row3-02']);

    // C01-Row1-01 still serves C01-Row1-02 and C01-Row2-01; C01-Row3-01 serves ONLY C01-Row3-02 (cross-row C01-Row2-01 is dropped).
    expect(dup.layout.assignments.find((a) => a.id === r1Pwr.id)?.serves).toEqual([r1Cmp.id, r2Cmp.id]);
    expect(r3Pwr.serves).toEqual([r3Cmp.id]);

    const powerGroups = infraGroups(lib, designs, dup.layout, 'power');
    expect(powerGroups).toMatchObject([
      { infraIds: [r1Pwr.id], itIds: [r1Cmp.id, r2Cmp.id], capacityKw: 109.8, loadKw: 118.4, ok: false },
      { infraIds: [r3Pwr.id], itIds: [r3Cmp.id], capacityKw: 109.8, loadKw: 59.2, ok: true },
    ]);

    const afterMetrics = computeDcMetrics(lib, designs, dup.layout);
    expect(afterMetrics.rackCount).toBe(5);
    expect(afterMetrics.typicalW).toBe(148_800);
    expect(afterMetrics.maxW).toBe(177_600);
    expect(afterMetrics.warnings).toEqual([
      'C01-Row1-01: supply 109.80 kW < 118.40 kW max of C01-Row1-02, C01-Row2-01',
    ]);

    // Verify `layout.right.inspector` (`TilePanel`) for C01-Row3-01 and `layout.right.bom-metrics` (`DcSummaryPanel`).
    const noopEditor = { relabel: () => {}, setServes: () => {} } as unknown as LayoutEditor;
    const inspectorHtml = renderToStaticMarkup(
      createElement(TilePanel, {
        lib,
        designs,
        layout: dup.layout,
        editor: noopEditor,
        selection: { kind: 'assignment', ids: [r3Pwr.id] },
        onSelect: () => {},
      }),
    );
    expect(inspectorHtml).toContain('Serves (power)');
    expect(inspectorHtml).toContain('1 IT rack');
    expect(inspectorHtml).toContain('Group supply 109.8 kW vs IT max 59.2 kW');
    expect(inspectorHtml).not.toContain('Group (2 racks)');
    expect(inspectorHtml).toMatch(/checked=""[^>]*>\s*C01-Row3-02 · Row 3/);
    expect(inspectorHtml).not.toMatch(/checked=""[^>]*>\s*C01-Row2-01 · Row 2/);

    const summaryHtml = renderToStaticMarkup(
      createElement(DcSummaryPanel, { lib, designs, layout: dup.layout }),
    );
    expect(summaryHtml).toContain('Power C01-Row1-01');
    expect(summaryHtml).toContain('C01-Row1-02, C01-Row2-01');
    expect(summaryHtml).toContain('109.8 / 118.4 kW');
    expect(summaryHtml).toContain('Power C01-Row3-01');
    expect(summaryHtml).toContain('109.8 / 59.2 kW');
    expect(summaryHtml).not.toContain('Power C01-Row1-01 + C01-Row3-01');
    expect(summaryHtml).toContain('C01-Row1-01: supply 109.80 kW &lt; 118.40 kW max of C01-Row1-02, C01-Row2-01');

    // 2. CDU sidecar in Row 1 explicitly serving C01-Row1-02 + cross-row C01-Row2-01 (110.0 kW < 118.4 kW max -> cooling overload).
    const cduLayout: DcLayout = {
      ...l,
      assignments: l.assignments.map((a) =>
        a.id === r1Pwr.id ? { ...a, designId: 'cdu-rack' } : a,
      ),
    };
    const cduDup = duplicateElements(cduLayout, 'row', ['row1']);
    const [r3Cdu, r3CduIt] = cduDup.layout.assignments.filter((a) => a.rowId === cduDup.ids[0]);
    expect(r3Cdu.serves).toEqual([r3CduIt.id]);
    expect(infraWarnings(lib, designs, cduDup.layout)).toEqual([
      'C01-Row1-01: cooling 110.00 kW < 118.40 kW max of C01-Row1-02, C01-Row2-01',
    ]);

    // 3. Multi-row block selection (Row 1 + Row 2 duplicated while Row 3 is unselected):
    // keeps intra-selection cross-row serves (Row 1 <-> Row 2) and drops unselected Row 3 serves.
    const threeRowLayout: DcLayout = {
      ...dup.layout,
      assignments: dup.layout.assignments.map((a) =>
        a.id === r1Pwr.id ? { ...a, serves: [r1Cmp.id, r2Cmp.id, r3Cmp.id] } : a,
      ),
    };
    const blockDup = duplicateElements(threeRowLayout, 'row', ['row2', 'row1']);
    const [r4Id, r5Id] = blockDup.ids;
    const r4Pwr = blockDup.layout.assignments.find((a) => a.rowId === r4Id && a.startTile === 0)!;
    const r4Cmp = blockDup.layout.assignments.find((a) => a.rowId === r4Id && a.startTile === 1)!;
    const r5Cmp = blockDup.layout.assignments.find((a) => a.rowId === r5Id && a.startTile === 0)!;
    expect(r4Pwr.serves).toEqual([r4Cmp.id, r5Cmp.id]);

    // 4. Sidecar serving ONLY unselected cross-row racks reverts to `undefined` (serves adjacent IT rack in copied row),
    // whereas explicit empty `serves: []` ("0 IT racks") stays `[]` without array aliasing.
    const crossOnlyAndEmpty: DcLayout = {
      ...withColo(l, {
        rows: [{ ...newRow('row1', 'Row 1'), tileCount: 3 }, { ...newRow('row2', 'Row 2'), tileCount: 1 }],
      }),
      assignments: [
        { ...r1Pwr, serves: [r2Cmp.id] },
        r1Cmp,
        { id: 'pwr-empty', rowId: 'row1', startTile: 2, designId: 'pwr-rack', label: 'Row1-03', serves: [] },
        r2Cmp,
      ],
    };
    const edgeDup = duplicateElements(crossOnlyAndEmpty, 'row', ['row1']);
    const [edgePwrCrossOnly, edgeCmp, edgePwrEmpty] = edgeDup.layout.assignments.filter(
      (a) => a.rowId === edgeDup.ids[0],
    );
    expect(edgePwrCrossOnly.serves).toBeUndefined();
    expect('serves' in edgePwrCrossOnly).toBe(false);
    expect(edgePwrEmpty.serves).toEqual([]);
    expect(edgePwrEmpty.serves).not.toBe(crossOnlyAndEmpty.assignments[2].serves);
    expect(infraGroups(lib, designs, edgeDup.layout, 'power')).toMatchObject([
      { infraIds: [r1Pwr.id], itIds: [r2Cmp.id], ok: true },
      { infraIds: ['pwr-empty'], itIds: [], ok: true },
      { infraIds: [edgePwrCrossOnly.id], itIds: [edgeCmp.id], ok: true },
      { infraIds: [edgePwrEmpty.id], itIds: [], ok: true },
    ]);
  });
});
