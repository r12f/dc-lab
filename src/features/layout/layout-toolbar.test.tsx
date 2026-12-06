import { act, useState } from 'react';
import { describe, expect, it } from 'vitest';
import { newAisle, newLayout, newRow, withColo } from '../../domain/layout/factory';
import { canAddFloatingTray, canAddTray } from '../../domain/layout/insert';
import type { DcLayout } from '../../domain/layout/types';
import { library, project } from '../../test/builders';
import { clickButton, renderModule } from '../../test/ui';
import { LayoutInspector } from './layout-inspector';
import { LayoutToolbar } from './layout-toolbar';
import type { LayoutSelection } from './selection';
import { useLayoutEditor } from './use-layout-editor';

describe('LayoutToolbar + Add menu', () => {
  it('disables + Add -> Tray with an explanatory hint once the only aisle is deleted', async () => {
    const layoutInit: DcLayout = withColo(newLayout('l1', 'Hall 1'), {
      rows: [newRow('r1', 'Row 1')],
      aisles: [newAisle('a1')],
      sequence: ['r1', 'a1'],
    });

    const { container, getState } = await renderModule(
      async () => {
        const { useAppStore } = await import('../../state/store');
        function Harness() {
          const proj = useAppStore((s) => s.project);
          const lib = library(proj);
          const layout = proj.layouts[0]!;
          const editor = useLayoutEditor(lib, () => undefined, layout);
          const [sel, setSel] = useState<LayoutSelection | undefined>({ kind: 'aisle', ids: ['a1'] });
          return (
            <div>
              <LayoutToolbar layout={layout} editor={editor} selection={sel} onSelect={setSel} />
              <LayoutInspector
                lib={lib}
                designs={() => undefined}
                layout={layout}
                editor={editor}
                selection={sel}
                onSelect={setSel}
              />
            </div>
          );
        }
        return <Harness />;
      },
      { project: project({ layouts: [layoutInit] }) },
    );

    clickButton(container, 'Delete');
    expect(getState().project.layouts[0]!.colos[0]!.aisles).toHaveLength(0);
    expect(canAddTray(getState().project.layouts[0]!)).toBe(false);
    expect(canAddFloatingTray(getState().project.layouts[0]!)).toBe(true);

    clickButton(container, (el) => el.textContent.includes('+ Add'), '+ Add');
    const trayMenuItem = container.queryAll(
      (el) => el.tagName === 'BUTTON' && (el.firstChild?.textContent ?? '') === 'Tray',
    )[0]!;
    expect(trayMenuItem.disabled).toBe(true);
    expect(trayMenuItem.textContent).toContain('add an aisle or cross aisle first');
    act(() => {
      trayMenuItem.dispatch('click');
    });
    expect(getState().project.layouts[0]!.colos[0]!.trays).toHaveLength(0);
  });
});
