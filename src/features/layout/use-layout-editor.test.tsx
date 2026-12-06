import { act } from 'react';
import { describe, expect, it } from 'vitest';
import { newAisle, newFacility, newFloatingTray, newLayout, newRow, newTray, withColo } from '../../domain/layout/factory';
import type { DcLayout } from '../../domain/layout/types';
import { library, project } from '../../test/builders';
import { renderModule } from '../../test/ui';
import { useLayoutEditor, type LayoutEditor } from './use-layout-editor';

describe('useLayoutEditor', () => {
  it('skips pushing no-op undo entries when door, facility, tray, row, or room edits resolve to identical state', async () => {
    const layoutInit: DcLayout = withColo(newLayout('dc-noop', 'No-Op Check'), {
      rows: [newRow('r1', 'Row 1')],
      aisles: [newAisle('a1')],
      sequence: ['r1', 'a1'],
      trays: [newTray('t1', 'a1'), newFloatingTray('ft1', 'r1', 'a1', 2000)],
      facilities: [newFacility('pdu-1', 'pdu', 0, 0, 'PDU 1')],
      doors: [{ id: 'door-1', name: 'Entry', wall: 'south', offsetMm: 18800, widthMm: 1200, kind: 'entry' }],
    });

    let capturedEditor!: LayoutEditor;
    const { getState } = await renderModule(
      async () => {
        const { useAppStore } = await import('../../state/store');
        function Probe() {
          const proj = useAppStore((s) => s.project);
          const lib = library(proj);
          const layout = proj.layouts[0]!;
          capturedEditor = useLayoutEditor(lib, () => undefined, layout, layout.colos[0]!.id);
          return null;
        }
        return <Probe />;
      },
      { project: project({ layouts: [layoutInit] }) },
    );

    const refBefore = getState().project.layouts[0]!;
    expect(getState().past).toHaveLength(0);

    act(() => {
      capturedEditor.moveDoor('door-1', 'south', 18800);
      capturedEditor.moveDoor('door-1', 'south', 99999);
      capturedEditor.updateElements('doors', ['door-1'], { offsetMm: 99999 });
      capturedEditor.moveFacility('pdu-1', -500, 0);
      capturedEditor.moveTray('t1', 'a1');
      capturedEditor.moveFloatingTray('ft1', 2000);
      capturedEditor.setSequence(['r1', 'a1']);
      capturedEditor.updateElements('rows', ['r1'], { name: 'Row 1   ', tileCount: 20 });
      capturedEditor.setRoom({ widthMm: 20000, depthMm: 16000 });
      capturedEditor.setWhitespace(layoutInit.colos[0]!.whitespace);
    });

    expect(getState().past).toHaveLength(0);
    expect(getState().project.layouts[0]).toBe(refBefore);
  });
});
