import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG_FOR_TESTS, SHIPPED_CATALOG } from './catalog-fixture';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { normalizeProject, serializeProject } from '../project/serializer';
import { newDesign } from '../design/factory';
import type { RackDesign } from '../design/types';
import { newPlacement } from '../design/placement';
import { assignTiles } from '../layout/assign';
import { duplicateElements } from '../layout/duplicate';
import { newAisle, newFacility, newLayout, newRow, newTray, withColo } from '../layout/factory';
import { computeFloorPlan } from '../layout/floor-plan';
import { moveAssignments, updateRows } from '../layout/move';
import { buildDcBomGroups, computeDcMetrics } from '../layout/metrics';
import type { DcLayout } from '../layout/types';
import { bomToCsv } from '../bom/csv';
import { DcSummaryPanel } from '../../features/layout/dc-summary-panel';
import { RowDrawing } from '../../features/layout/row-drawing';
import { rackSummary } from '../../features/layout/rack-summary';
import type { LayoutEditor } from '../../features/layout/use-layout-editor';

const noopEditor: LayoutEditor = {
  addRow: () => undefined,
  addAisle: () => undefined,
  addCrossAisle: () => undefined,
  addTray: () => undefined,
  addFloating: () => undefined,
  moveFloatingTray: () => {},
  addFacility: () => undefined,
  updateElement: () => {},
  updateElements: () => {},
  duplicate: () => [],
  removeElement: () => {},
  removeElements: () => {},
  reorder: () => {},
  setSequence: () => {},
  moveTray: () => {},
  moveFacility: () => {},
  assign: () => undefined,
  assignTiles: () => ({ layout: newLayout('x', 'X'), ids: [], skipped: [] }),
  duplicateRacks: () => ({ layout: newLayout('x', 'X'), ids: [], skipped: [] }),
  unassign: () => {},
  unassignAll: () => {},
  moveRacks: () => undefined,
  changeDesign: () => ({ changed: 0, skipped: [] }),
  relabel: () => {},
  setServes: () => {},
  setRoom: () => {},
  setColoRoomById: () => {},
  setWhitespace: () => {},
  rename: () => {},
  addColo: () => undefined,
  duplicateColos: () => [],
  removeColos: () => {},
  moveColo: () => {},
  moveColos: () => {},
  renameColo: () => {},
  renameColoById: () => {},
  setColoPowerBudget: () => {},
  setColoPowerBudgetById: () => {},
  setColosPowerBudget: () => {},
  setColoPosition: () => {},
  setFacilityLinks: () => {},
  rotateView: () => {},
  addDoor: () => undefined,
  moveDoor: () => {},
  setCrossCables: () => {},
  pickBomItem: () => {},
  setSiAdjustable: () => {},
  undo: () => {},
  redo: () => {},
};

describe('DC Layout row rename, out-of-bounds rack warnings, and DC BOM SI may adjust', () => {
  it('updates automatic rack labels across single-keystroke and full row renames while preserving custom labels and clean Row 2 duplication', () => {
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());
    const netDesign: RackDesign = {
      ...newDesign('net', 'Net Rack', 'network-42ru-600'),
      placements: [newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' })],
    };
    const designs = (id: string) => (id === 'net' ? netDesign : undefined);

    let l: DcLayout = withColo(newLayout('dc1', 'Hall 1'), {
      rows: [newRow('r1', 'Row 1')],
      sequence: ['r1'],
    });
    l = assignTiles(lib, designs, l, [{ rowId: 'r1', tile: 1 }, { rowId: 'r1', tile: 4 }, { rowId: 'r1', tile: 7 }], 'net').layout;
    // Customize the 3rd rack's label to verify hand-edited labels stay untouched:
    l = {
      ...l,
      assignments: l.assignments.map((a, idx) => (idx === 2 ? { ...a, label: 'TOR-EDGE-A' } : a)),
    };
    expect(l.assignments.map((a) => a.label)).toEqual(['C01-Row1-02', 'C01-Row1-05', 'TOR-EDGE-A']);

    // Simulate live keystroke-by-keystroke typing in RowForm: "Row 1" -> "" -> "R" -> "R0" -> "R01"
    for (const typed of ['', 'R', 'R0', 'R01']) {
      l = updateRows(l, ['r1'], { name: typed });
    }
    expect(l.colos[0]!.rows[0]!.name).toBe('R01');
    expect(l.assignments.map((a) => a.label)).toEqual(['C01-R01-02', 'C01-R01-05', 'TOR-EDGE-A']);

    // Duplicating `R01` into `Row 2` produces `C01-Row2-02` and `C01-Row2-05` (no collision with `C01-R01-*`), while suffixing `TOR-EDGE-A` to `TOR-EDGE-A 2`:
    const dup = duplicateElements(l, 'row', ['r1']);
    const row2Id = dup.ids[0];
    const row2Racks = dup.layout.assignments.filter((a) => a.rowId === row2Id);
    expect(row2Racks.map((a) => a.label)).toEqual(['C01-Row2-02', 'C01-Row2-05', 'TOR-EDGE-A 2']);

    // Moving `C01-Row2-02` to tile 3 (`startTile = 2`) auto-relabels it to `C01-Row2-03`:
    const moved = moveAssignments(lib, designs, dup.layout, [row2Racks[0].id], 0, 1);
    expect(moved.error).toBeUndefined();
    expect(moved.layout.assignments.find((a) => a.id === row2Racks[0].id)?.label).toBe('C01-Row2-03');
  });

  it('flags out-of-bounds racks in DC totals warnings, row headers, tooltips, and canvas SVG when Row Tiles is reduced', () => {
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());
    const netDesign: RackDesign = {
      ...newDesign('net', 'Net Rack', 'network-42ru-600'),
      placements: [newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' })],
    };
    const designs = (id: string) => (id === 'net' ? netDesign : undefined);

    let l: DcLayout = withColo(newLayout('dc1', 'Hall 1'), {
      rows: [newRow('r2', 'Row 2')],
      sequence: ['r2'],
    });
    l = assignTiles(lib, designs, l, [{ rowId: 'r2', tile: 1 }, { rowId: 'r2', tile: 4 }], 'net').layout;
    expect(computeDcMetrics(lib, designs, l).warnings).toEqual([]);

    // Shrink Row 2's Tiles from 20 down to 2 while `C01-Row2-05` sits at tile 5 (`startTile = 4`):
    l = updateRows(l, ['r2'], { tileCount: 2 });

    const metrics = computeDcMetrics(lib, designs, l);
    expect(metrics.warnings).toContain('C01-Row2-05: Needs 1 tiles; outside Row 2 (tile 5 of 2)');
    expect(metrics.rows[0].hasProblem).toBe(true);

    const outOfBoundsRack = l.assignments.find((a) => a.label === 'C01-Row2-05')!;
    expect(rackSummary(lib, designs, outOfBoundsRack, l)).toContain('⚠ Needs 1 tiles; outside Row 2 (tile 5 of 2)');

    const plan = computeFloorPlan(l);
    const rowRect = plan.rects.get('r2')!;
    const svg = renderToStaticMarkup(
      createElement(
        'svg',
        null,
        createElement(RowDrawing, {
          lib,
          designs,
          layout: l,
          row: l.colos[0]!.rows[0]!,
          rect: rowRect,
          powerW: metrics.rows[0].typicalW,
          onSelect: () => {},
          onHeaderPointerDown: () => {},
          onRackPointerDown: () => {},
          onRackHover: () => {},
        }),
      ),
    );
    expect(svg).toContain('data-rack-problem="true"');
    expect(svg).toContain('C01-Row2-05 — ⚠ Needs 1 tiles; outside Row 2 (tile 5 of 2)');

    const summaryHtml = renderToStaticMarkup(createElement(DcSummaryPanel, { lib, designs, layout: l, editor: noopEditor }));
    expect(summaryHtml).toContain('C01-Row2-05: Needs 1 tiles; outside Row 2 (tile 5 of 2)');
  });

  it('exposes SI may adjust checkboxes on DC BOM DC items (Facility Items and Cross-rack cables) while keeping In-rack items read-only', () => {
    const netDesign: RackDesign = {
      ...newDesign('net', 'Net Rack', 'network-42ru-600'),
      placements: [
        {
          ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
          groupSettings: { osfp: { mode: '1x800G', reach: 'DR8', opticId: 'osfp-800g-dr8-ihs' } },
        },
      ],
      crossRack: [{ placementId: 'sw1', portRef: 'osfp/1' }],
      // Mark an in-rack item as SI-adjustable inside Rack Designer to confirm it renders read-only in DC BOM:
      bomSiAdjustable: { 'switch-64x800g-osfp': true },
    };
    const designs = (id: string) => (id === 'net' ? netDesign : undefined);
    const floorPdu = SHIPPED_CATALOG.devices.find((d) => d.category === 'dc-pdu')!;
    const lib = new Library(
      { ...BUILTIN_CATALOG_FOR_TESTS, devices: [...BUILTIN_CATALOG_FOR_TESTS.devices, floorPdu] },
      emptyProject(),
    );
    const pduFacility = { ...newFacility('pdu1', 'pdu', 500, 500), name: 'PDU 1', deviceId: floorPdu.id, rowIds: ['r1', 'r2'] };
    let l: DcLayout = withColo(newLayout('dc1', 'Hall 1'), {
      rows: [newRow('r1', 'Row 1'), newRow('r2', 'Row 2')],
      aisles: [newAisle('a1')],
      sequence: ['r1', 'a1', 'r2'],
      trays: [newTray('t1', 'a1')],
      facilities: [pduFacility],
    });
    l = assignTiles(lib, designs, l, [{ rowId: 'r1', tile: 0 }, { rowId: 'r2', tile: 0 }], 'net').layout;
    const [rA, rB] = l.assignments;
    l = {
      ...l,
      crossCables: [
        {
          id: 'xc1',
          mediaId: 'mpo16-smf',
          from: [{ assignmentId: rA.id, placementId: 'sw1', portRef: 'osfp/1' }],
          to: [{ assignmentId: rB.id, placementId: 'sw1', portRef: 'osfp/1' }],
        },
      ],
    };

    const groupsBefore = buildDcBomGroups(lib, designs, l);
    expect(groupsBefore.dc.facilities).toHaveLength(1);
    expect(groupsBefore.dc.crossRack).toHaveLength(1);
    const facKey = groupsBefore.dc.facilities[0].siKey!;
    const cableKey = groupsBefore.dc.crossRack[0].siKey!;
    expect(facKey).toBe(groupsBefore.dc.facilities[0].itemTypeId);
    expect(cableKey).toMatch(/^mpo16-smf@\d+(\.\d+)?$/);

    // Enable SI may adjust on both the Facility Item and the Cross-rack cable:
    l = { ...l, bomSiAdjustable: { [facKey]: true, [cableKey]: true } };

    // Verify round-trip persistence through project serialization:
    const roundTripped = normalizeProject(
      JSON.parse(serializeProject({ ...emptyProject(), rackDesigns: [netDesign], layouts: [l] })),
    ).layouts[0];
    expect(roundTripped.bomSiAdjustable).toEqual({ [facKey]: true, [cableKey]: true });

    const groupsAfter = buildDcBomGroups(lib, designs, roundTripped);
    expect(groupsAfter.dc.facilities[0].siAdjustable).toBe(true);
    expect(groupsAfter.dc.crossRack[0].siAdjustable).toBe(true);
    expect(bomToCsv([...groupsAfter.dc.facilities, ...groupsAfter.dc.crossRack])).toContain(',Yes,');

    // In DcSummaryPanel, ONLY the 2 DC item lines render interactive checkboxes (`type="checkbox"`),
    // while In-rack items render read-only `<td>Yes</td>` text!
    const html = renderToStaticMarkup(createElement(DcSummaryPanel, { lib, designs, layout: roundTripped, editor: noopEditor }));
    const checkboxMatches = html.match(/type="checkbox"/g) ?? [];
    expect(checkboxMatches).toHaveLength(2);
    expect(html).toContain('<td>Yes</td>');
  });
});
