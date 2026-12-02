import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { create } from 'zustand';
import { BUILTIN_CATALOG } from '../../catalog';
import { LayoutCanvas } from '../../features/layout/layout-canvas';
import { DcSummaryPanel } from '../../features/layout/dc-summary-panel';
import { RowDrawing } from '../../features/layout/row-drawing';
import type { LayoutEditor } from '../../features/layout/use-layout-editor';
import { createProjectSlice, type ProjectSlice } from '../../state/project-slice';
import { useTraces } from '../../state/traces';
import { createUiSlice, type UiSlice } from '../../state/ui-slice';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { assignTiles } from '../layout/assign';
import { crossEndKey, crossTraces, usedCrossEnds } from '../layout/cross-cables';
import { newAisle, newLayout, newRow, newTray, withColo } from '../layout/factory';
import { computeFloorPlan } from '../layout/floor-plan';
import { computeDcMetrics } from '../layout/metrics';
import { tilesUsed } from '../layout/tiles';
import { tracePortKey } from '../layout/topo-trace';
import type { DcLayout, ViewRotation } from '../layout/types';
import { axisResizeCursor } from '../layout/view-rotation';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';

const useTestStore = create<ProjectSlice & UiSlice>()((...a) => ({
  ...createProjectSlice(...a),
  ...createUiSlice(...a),
}));

function makeLib() {
  const { devices, racks, optics, cableMedia, variants, hiddenBuiltins, builtinProperties, builtinProfiles } =
    useTestStore.getState().project;
  return new Library(
    BUILTIN_CATALOG,
    { devices, racks, optics, cableMedia, variants },
    hiddenBuiltins,
    builtinProperties,
    builtinProfiles,
  );
}

const noopEditor = {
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
} satisfies LayoutEditor;

describe('Rack Design deletion cascade, floorplan/totals parity, and rotated resize cursors', () => {
  beforeEach(() => {
    useTestStore.getState().setProject(emptyProject('Test Project'));
    useTraces.getState().clear();
  });

  it('removes DC Layout assignments, cross-rack cables, sidecar serves, and traces when deleting a Rack Design', () => {
    const store = useTestStore.getState();

    const edgeRack = newDesign('edge-rack', 'Edge Rack', 'network-42ru-600', 'EDG');
    edgeRack.placements.push(
      newPlacement('sw1', 'switch-32x400g-qsfpdd', 'SW1', { kind: 'rack', position: 40, face: 'front' }),
    );
    edgeRack.crossRack = [{ placementId: 'sw1', portRef: 'qsfpdd/1' }];

    const peerRack = newDesign('peer-rack', 'Peer Rack', 'network-42ru-600', 'PER');
    peerRack.placements.push(
      newPlacement('sw1', 'switch-32x400g-qsfpdd', 'SW1', { kind: 'rack', position: 40, face: 'front' }),
    );
    peerRack.crossRack = [{ placementId: 'sw1', portRef: 'qsfpdd/1' }];

    const pwrRack = newDesign('pwr-rack', 'Power Sidecar', 'power-rack-48ru', 'PWR');

    store.upsert('rackDesigns', edgeRack);
    store.upsert('rackDesigns', peerRack);
    store.upsert('rackDesigns', pwrRack);
    store.select('designer', 'edge-rack');

    const row = { ...newRow('row-1', 'Row 1'), tileCount: 10 };
    const layout: DcLayout = {
      ...withColo(newLayout('dc-1', 'New DC layout'), {
        rows: [row],
        sequence: ['row-1'],
      }),
      assignments: [
        { id: 'r1', rowId: 'row-1', startTile: 0, designId: 'edge-rack', label: 'Row1-01' },
        { id: 'r2', rowId: 'row-1', startTile: 1, designId: 'pwr-rack', label: 'Row1-02', serves: ['r1'] },
        { id: 'r3', rowId: 'row-1', startTile: 2, designId: 'peer-rack', label: 'Row1-03' },
      ],
      crossCables: [
        {
          id: 'xc-1',
          mediaId: 'aec-400g-qsfpdd',
          from: [{ assignmentId: 'r1', placementId: 'sw1', portRef: 'qsfpdd/1' }],
          to: [{ assignmentId: 'r3', placementId: 'sw1', portRef: 'qsfpdd/1' }],
        },
      ],
    };
    store.upsert('layouts', layout);

    // Seed a session trace between r1 and r3
    const startKey = tracePortKey({ assignmentId: 'r1', placementId: 'sw1', portRef: 'qsfpdd/1' });
    const endKey = tracePortKey({ assignmentId: 'r3', placementId: 'sw1', portRef: 'qsfpdd/1' });
    useTraces.getState().add({
      id: 'trace-1',
      layoutId: 'dc-1',
      name: 'Row1-01 -> Row1-03',
      a: { assignmentId: 'r1' },
      b: { assignmentId: 'r3' },
      start: [startKey],
      links: [
        {
          a: startKey,
          b: endKey,
          kind: 'cross',
          mediaId: 'aec-400g-qsfpdd',
          cable: 'x/xc-1',
        },
      ],
    });
    expect(useTraces.getState().traces).toHaveLength(1);

    // Delete Edge Rack in Rack Designer
    useTestStore.getState().remove('rackDesigns', 'edge-rack');

    const afterState = useTestStore.getState();
    expect(afterState.selected.designer).toBeUndefined();

    const afterProject = afterState.project;
    const lib = makeLib();
    const designs = (id: string) => afterProject.rackDesigns.find((d) => d.id === id);
    const updatedLayout = afterProject.layouts[0];

    // Row1-01 is removed; Power Sidecar serves reverts from ['r1'] to undefined (adjacent default); cross-cable is dropped
    expect(updatedLayout.assignments.map((a) => a.id)).toEqual(['r2', 'r3']);
    expect(updatedLayout.assignments.find((a) => a.id === 'r2')?.serves).toBeUndefined();
    expect(updatedLayout.crossCables).toEqual([]);
    expect(crossTraces(lib, designs, updatedLayout)).toEqual([]);
    expect(usedCrossEnds(updatedLayout, designs).has(crossEndKey({ assignmentId: 'r3', placementId: 'sw1', portRef: 'qsfpdd/1' }))).toBe(false);
    expect(useTraces.getState().traces).toEqual([]);

    // Floorplan Row 1 header ("2/10 tiles") and DC totals ("Racks: 2", "2 / 10") agree 1:1
    const metrics = computeDcMetrics(lib, designs, updatedLayout);
    expect(metrics.rackCount).toBe(2);
    expect(metrics.rows[0].tilesUsed).toBe(2);
    expect(tilesUsed(lib, designs, updatedLayout.assignments)).toBe(2);

    const plan = computeFloorPlan(updatedLayout);
    const rowHtml = renderToStaticMarkup(
      <svg>
        <RowDrawing
          lib={lib}
          designs={designs}
          layout={updatedLayout}
          row={updatedLayout.colos[0]!.rows[0]!}
          rect={plan.rects.get('row-1')!}
          powerW={metrics.rows[0].typicalW}
          onSelect={() => {}}
          onHeaderPointerDown={() => {}}
          onRackPointerDown={() => {}}
          onRackHover={() => {}}
        />
      </svg>,
    );
    expect(rowHtml).toContain('2/10 tiles');
    expect(rowHtml).not.toContain('Row1-01');

    // Tile 0 (tile 1 in UI) is free again for assigning a new rack design without "taken by Row1-01"
    const reassigned = assignTiles(lib, designs, updatedLayout, [{ rowId: 'row-1', tile: 0 }], 'peer-rack');
    expect(reassigned.ids).toHaveLength(1);
    expect(reassigned.skipped).toEqual([]);

    // Re-creating a new rack design with the same ID ('edge-rack') does not resurrect or hijack any tile
    store.upsert('rackDesigns', newDesign('edge-rack', 'Replacement Edge Rack', 'network-42ru-600', 'NEW'));
    expect(useTestStore.getState().project.layouts[0].assignments.some((a) => a.designId === 'edge-rack')).toBe(false);
  });

  it('counts occupied tiles and racks consistently between RowDrawing and computeDcMetrics on standalone layouts with unknown designId', () => {
    const lib = makeLib();
    const row = { ...newRow('row-1', 'Row 1'), tileCount: 10 };
    const standaloneLayout: DcLayout = {
      ...withColo(newLayout('dc-standalone', 'Standalone Layout'), {
        rows: [row],
        sequence: ['row-1'],
      }),
      assignments: [{ id: 'r1', rowId: 'row-1', startTile: 0, designId: 'missing-design', label: 'Row1-01' }],
    };

    const designs = () => undefined;
    const metrics = computeDcMetrics(lib, designs, standaloneLayout);
    expect(metrics.rackCount).toBe(1);
    expect(metrics.rows[0].tilesUsed).toBe(1);
    expect(metrics.rows[0].hasProblem).toBe(true);
    expect(metrics.warnings).toContain('Row1-01: unknown rack design');

    const summaryHtml = renderToStaticMarkup(
      <DcSummaryPanel lib={lib} designs={designs} layout={standaloneLayout} />,
    );
    expect(summaryHtml).toContain('1 / 10');
  });

  it('aligns aisle resize handles, cross-aisle resize handles, and floating trays with their on-screen drag axis across all rotations', () => {
    expect(axisResizeCursor(0, 'x')).toBe('ew-resize');
    expect(axisResizeCursor(0, 'y')).toBe('ns-resize');
    expect(axisResizeCursor(90, 'x')).toBe('ns-resize');
    expect(axisResizeCursor(90, 'y')).toBe('ew-resize');
    expect(axisResizeCursor(180, 'x')).toBe('ew-resize');
    expect(axisResizeCursor(180, 'y')).toBe('ns-resize');
    expect(axisResizeCursor(270, 'x')).toBe('ns-resize');
    expect(axisResizeCursor(270, 'y')).toBe('ew-resize');

    const lib = makeLib();
    const row1 = { ...newRow('row-1', 'Row 1'), tileCount: 10 };
    const row2 = { ...newRow('row-2', 'Row 2'), tileCount: 10 };
    const aisle = newAisle('aisle-1');
    const crossAisle = { ...newAisle('cross-1'), cross: true };
    const aisleTray = newTray('tray-aisle', 'aisle-1');
    const floatingTray = {
      id: 'tray-float',
      kind: 'data' as const,
      widthMm: 300,
      floating: true,
      fromId: 'row-1',
      toId: 'aisle-1',
      y: 3000,
    };

    const renderAt = (viewRotation: ViewRotation) =>
      renderToStaticMarkup(
        <LayoutCanvas
          lib={lib}
          designs={() => undefined}
          layout={{
            ...withColo(newLayout('dc-rot', 'Rotation Test'), {
              rows: [row1, row2],
              aisles: [aisle, crossAisle],
              sequence: ['row-1', 'aisle-1', 'cross-1', 'row-2'],
              trays: [aisleTray, floatingTray],
            }),
            viewRotation,
          }}
          editor={noopEditor}
          onSelect={() => {}}
        />,
      );

    for (const rot of [0, 180] as const) {
      const html = renderAt(rot);
      const handleCursors = [...html.matchAll(/class="resize-handle"[^>]*style="cursor:([^";]+)"/g)].map((m) => m[1]);
      expect(handleCursors).toEqual(['ew-resize', 'ns-resize']);
      // Floating tray uses ns-resize at 0°/180°, overhead aisle tray uses move
      expect(html).toMatch(/style="cursor:move"[^>]*>.*?data tray \(overhead\)/);
      expect(html).toMatch(/style="cursor:ns-resize"[^>]*>.*?data tray \(floating\)/);
    }

    for (const rot of [90, 270] as const) {
      const html = renderAt(rot);
      const handleCursors = [...html.matchAll(/class="resize-handle"[^>]*style="cursor:([^";]+)"/g)].map((m) => m[1]);
      // Lengthwise aisle handle is now horizontal on screen (ns-resize); cross-aisle handle is vertical on screen (ew-resize)
      expect(handleCursors).toEqual(['ns-resize', 'ew-resize']);
      // Floating tray is vertical on screen (ew-resize); overhead aisle tray stays move
      expect(html).toMatch(/style="cursor:move"[^>]*>.*?data tray \(overhead\)/);
      expect(html).toMatch(/style="cursor:ew-resize"[^>]*>.*?data tray \(floating\)/);
    }
  });
});
