import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { newAisle, newLayout, newRow, newTray, withColo } from '../../domain/layout/factory';
import type { ViewRotation } from '../../domain/layout/types';
import { library } from '../../test/builders';
import { LayoutCanvas } from './layout-canvas';
import type { LayoutEditor } from './use-layout-editor';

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

describe('LayoutCanvas rotated resize and tray cursors', () => {
  it('aligns aisle resize handles, cross-aisle resize handles, and floating trays with their on-screen drag axis across all rotations', () => {
    const lib = library();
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
      expect(html).toMatch(/style="cursor:move"[^>]*>.*?data tray \(overhead\)/);
      expect(html).toMatch(/style="cursor:ns-resize"[^>]*>.*?data tray \(floating\)/);
    }

    for (const rot of [90, 270] as const) {
      const html = renderAt(rot);
      const handleCursors = [...html.matchAll(/class="resize-handle"[^>]*style="cursor:([^";]+)"/g)].map((m) => m[1]);
      expect(handleCursors).toEqual(['ns-resize', 'ew-resize']);
      expect(html).toMatch(/style="cursor:move"[^>]*>.*?data tray \(overhead\)/);
      expect(html).toMatch(/style="cursor:ew-resize"[^>]*>.*?data tray \(floating\)/);
    }
  });
});
