import { act } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { SHIPPED_CATALOG } from './catalog-fixture';
import { installFakeDom, restoreFakeDomGlobals, type FakeElement } from './layout-pointer-test-dom';
import { newDesign } from '../design/factory';
import { emptyProject } from '../project/types';
import { useTraces } from '../../state/traces';

let activeRoot: Root | null = null;
let resetStoreFn: (() => void) | null = null;

afterEach(async () => {
  if (activeRoot) {
    await act(async () => {
      activeRoot?.unmount();
    });
    activeRoot = null;
  }
  await new Promise((r) => setTimeout(r, 0));
  resetStoreFn?.();
  useTraces.getState().clear();
});

afterAll(() => {
  restoreFakeDomGlobals();
});

describe('DC Layout multi-selection plain-click narrowing vs multi-item drag preservation', () => {
  it('narrows DC overview colo multi-selection on plain click while preserving multi-colo drag and pointercancel', async () => {
    const { doc, container } = installFakeDom();
    const [{ createRoot }, { useAppStore }, { LayoutModule }] = await Promise.all([
      import('react-dom/client'),
      import('../../state/store'),
      import('../../features/layout/layout-module'),
    ]);
    resetStoreFn = () => useAppStore.getState().setProject(emptyProject());

    useAppStore.getState().setProject(emptyProject());
    useAppStore.getState().setTab('layout');

    activeRoot = createRoot(container as unknown as Element);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const findToolbarBtn = (label: string): FakeElement | undefined =>
      container
        .querySelector('.canvas-toolbar')
        ?.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === label)[0];

    const findInspectorInput = (labelText: string): FakeElement | undefined => {
      const lbl = container.queryAll(
        (el) => el.tagName === 'LABEL' && (el.firstChild?.textContent ?? '') === labelText,
      )[0];
      return lbl?.querySelector('input') ?? undefined;
    };

    const getColoHitRect = (coloId: string): FakeElement => {
      const group = container.querySelector(`[data-colo-id="${coloId}"]`);
      expect(group, `Expected [data-colo-id="${coloId}"]`).not.toBeNull();
      return group!.querySelector('rect')!;
    };

    try {
      act(() => {
        activeRoot!.render(<LayoutModule />);
      });

      // 1. Create layout (`C01`) and click `+ Colo` (`C02` selected), then Shift-click `C01` -> both colos selected.
      act(() => {
        container
          .querySelector('.sidebar')!
          .queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '+ New')[0]!
          .click();
      });
      act(() => {
        findToolbarBtn('+ Colo')!.click();
      });
      act(() => {
        doc.browserPointerClickSequence(getColoHitRect('colo-1'), { shiftKey: true });
      });

      expect(container.textContent).toContain('2 colos — changes apply to all');
      expect(findInspectorInput('Colo name')).toBeUndefined();

      // 2. Pressing `C01` without modifiers and dragging east (> 4 px) moves BOTH `C01` and `C02` together and keeps both selected.
      const beforeDrag = useAppStore.getState().project.layouts[0]!.colos.map((c) => ({ id: c.id, x: c.x }));
      act(() => {
        doc.browserPointerClickSequence(getColoHitRect('colo-1'), {
          fromX: 100,
          fromY: 100,
          moves: [{ x: 180, y: 100 }],
        });
      });
      const afterDrag = useAppStore.getState().project.layouts[0]!.colos;
      const dx1 = afterDrag.find((c) => c.id === 'colo-1')!.x - beforeDrag.find((c) => c.id === 'colo-1')!.x;
      const dx2 = afterDrag.find((c) => c.id === 'colo-2')!.x - beforeDrag.find((c) => c.id === 'colo-2')!.x;
      expect(dx1).toBeGreaterThan(0);
      expect(dx2).toBe(dx1);
      expect(container.textContent).toContain('2 colos — changes apply to all');

      // 3. `pointercancel` on an unmodified press of `C01` neither moves nor narrows the multi-selection.
      act(() => {
        const hit = getColoHitRect('colo-1');
        hit.dispatch('pointerdown', { pointerId: 9, button: 0, buttons: 1, clientX: 180, clientY: 100 });
        const captured = doc.pointerCaptures.get(9) ?? hit;
        captured.dispatch('pointercancel', { pointerId: 9, clientX: 180, clientY: 100 });
      });
      expect(container.textContent).toContain('2 colos — changes apply to all');

      // 4. Plain-clicking `C01` without modifiers (even with 3 px click jitter <= 4 px) narrows selection to ONLY `C01`.
      act(() => {
        doc.browserPointerClickSequence(getColoHitRect('colo-1'), {
          fromX: 180,
          fromY: 100,
          moves: [{ x: 182, y: 102 }],
        });
      });
      expect(container.textContent).not.toContain('2 colos — changes apply to all');
      expect(findInspectorInput('Colo name')?.value).toBe('C01');
      expect(findInspectorInput('X mm')).toBeDefined();
      expect(findInspectorInput('Room width mm')).toBeDefined();
      expect(
        container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Open floor plan'),
      ).toHaveLength(1);
      expect(findToolbarBtn('Duplicate')?.textContent.trim()).toBe('Duplicate');

      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });

  it('narrows floor-plan multi-selections of racks (normal & low zoom), rows, aisles, trays, facilities, and doors on plain click while preserving multi-rack drag', async () => {
    const { doc, container } = installFakeDom();
    const [{ createRoot }, { useAppStore }, { LayoutModule }, { planPointToClient }] = await Promise.all([
      import('react-dom/client'),
      import('../../state/store'),
      import('../../features/layout/layout-module'),
      import('../../features/layout/plan-point'),
    ]);
    resetStoreFn = () => useAppStore.getState().setProject(emptyProject());

    const rackTpl =
      SHIPPED_CATALOG.racks.find((r) => r.kind === 'server' && r.widthMm === 600) ?? SHIPPED_CATALOG.racks[0]!;
    const rackDesign = newDesign('new-rack-design', 'New rack design', rackTpl.id, 'NRD');
    useAppStore.getState().setProject({
      ...emptyProject(),
      rackDesigns: [rackDesign],
    });
    useAppStore.getState().setTab('layout');

    activeRoot = createRoot(container as unknown as Element);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const findInspectorInput = (labelText: string): FakeElement | undefined => {
      const matches = container.queryAll(
        (el) => el.tagName === 'LABEL' && (el.firstChild?.textContent ?? '').trim() === labelText,
      );
      return matches.at(-1)?.querySelector('input') ?? undefined;
    };

    const clickAddMenuItem = (itemLabel: string) => {
      const addBtn = container
        .querySelector('.canvas-toolbar')!
        .queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('+ Add'))[0]!;
      act(() => {
        addBtn.click();
      });
      const item = container
        .querySelector('.canvas-toolbar')!
        .queryAll((el) => el.tagName === 'BUTTON' && (el.firstChild?.textContent ?? '') === itemLabel)[0]!;
      act(() => {
        item.click();
      });
    };

    const clickGroupSelectBtn = (prefix: string) => {
      const btn = container.queryAll(
        (el) => el.tagName === 'BUTTON' && el.textContent.trim().startsWith(prefix),
      )[0];
      expect(btn, `Expected group selection button starting with "${prefix}"`).toBeDefined();
      act(() => {
        btn!.click();
      });
    };

    const getCanvasSvg = (): FakeElement => {
      const svg = container.querySelector('.drawing');
      expect(svg, 'Expected floor-plan <svg class="drawing">').not.toBeNull();
      return svg!;
    };

    try {
      act(() => {
        activeRoot!.render(<LayoutModule />);
      });

      // 1. Create `New DC layout` and open `C01` floor plan via sidebar subitem.
      act(() => {
        container
          .querySelector('.sidebar')!
          .queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '+ New')[0]!
          .click();
      });
      act(() => {
        container
          .queryAll((el) => el.classList.contains('sidebar-subitem') && el.textContent.includes('C01'))[0]!
          .click();
      });
      expect(container.querySelector('[data-dc-plan]')).toBeNull();
      // Reset zoom to 100% so steps 2–4 exercise normal zoom before step 5 exercises low-zoom LOD (`25%`).
      act(() => {
        container.querySelector('.zoom-level')!.click();
      });
      expect(container.querySelector('.zoom-level')?.textContent).toBe('100%');

      // Add Row 1 and Row 2.
      clickAddMenuItem('Row');
      clickAddMenuItem('Row');
      const colo0 = () => useAppStore.getState().project.layouts[0]!.colos[0]!;
      const row1Id = colo0().rows[0]!.id;

      // 2. Select tiles 1 and 2 of Row 1, pick `New rack design`, and click `Assign 2 racks`.
      const svg = getCanvasSvg();
      const rowHitRect = container.querySelector(`[data-row-hit="${row1Id}"]`)!;
      // Row 1 starts at y = 2000 mm, tileWidthMm = 600 mm -> tile 0 center is y = 2300, tile 1 center is y = 2900.
      const ptTile0 = planPointToClient(svg as unknown as SVGSVGElement, 3600, 2300, 0, 20000, 16000);
      const ptTile1 = planPointToClient(svg as unknown as SVGSVGElement, 3600, 2900, 0, 20000, 16000);

      act(() => {
        doc.browserPointerClickSequence(rowHitRect, { fromX: ptTile0.clientX, fromY: ptTile0.clientY });
      });
      act(() => {
        doc.browserPointerClickSequence(rowHitRect, {
          fromX: ptTile1.clientX,
          fromY: ptTile1.clientY,
          shiftKey: true,
        });
      });

      act(() => {
        const paletteRow = container.queryAll(
          (el) => el.textContent.includes('New rack design') && el.classList.contains('palette-item'),
        )[0];
        if (paletteRow) paletteRow.click();
      });
      act(() => {
        const assignBtn = container.queryAll(
          (el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Assign 2 racks',
        )[0]!;
        assignBtn.click();
      });

      expect(container.textContent).toContain('2 racks selected');
      expect(findInspectorInput('Rack label')).toBeUndefined();

      const [rack1Id, rack2Id] = useAppStore.getState().project.layouts[0]!.assignments.map((a) => a.id);
      const getRackHitRect = (id: string): FakeElement =>
        container.querySelector(`[data-rack-assignment="${id}"]`)!.querySelector('rect')!;

      // 3. Pressing `rack1` without modifiers and dragging south by 2 tiles (1200 mm) moves BOTH racks together and keeps both selected.
      const dragEnd = planPointToClient(svg as unknown as SVGSVGElement, 3600, 2300 + 1200, 0, 20000, 16000);
      act(() => {
        doc.browserPointerClickSequence(getRackHitRect(rack1Id!), {
          fromX: ptTile0.clientX,
          fromY: ptTile0.clientY,
          moves: [{ x: dragEnd.clientX, y: dragEnd.clientY }],
        });
      });
      expect(useAppStore.getState().project.layouts[0]!.assignments.map((a) => a.startTile)).toEqual([2, 3]);
      expect(container.textContent).toContain('2 racks selected');

      // 4. Plain-clicking `rack1` without modifiers (even with small click jitter <= 150 mm) narrows selection to ONLY `rack1`.
      const ptMovedRack1 = planPointToClient(svg as unknown as SVGSVGElement, 3600, 2000 + 2 * 600 + 300, 0, 20000, 16000);
      act(() => {
        doc.browserPointerClickSequence(getRackHitRect(rack1Id!), {
          fromX: ptMovedRack1.clientX,
          fromY: ptMovedRack1.clientY,
          moves: [{ x: ptMovedRack1.clientX + 2, y: ptMovedRack1.clientY + 2 }],
        });
      });
      expect(container.textContent).not.toContain('2 racks selected');
      expect(findInspectorInput('Rack label')?.value).toBe('C01-Row1-03');

      // 5. At low zoom (25% <= LOD_ZOOM_THRESHOLD), Shift-clicking `rack2` selects both racks, and plain-clicking `rack2` narrows to `rack2`.
      const zoomOutBtn = container
        .querySelector('.canvas-toolbar')!
        .queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '−')[0]!;
      while (!zoomOutBtn.disabled) {
        act(() => {
          zoomOutBtn.click();
        });
      }
      expect(container.querySelector('.zoom-level')?.textContent).toBe('25%');

      act(() => {
        doc.browserPointerClickSequence(getRackHitRect(rack1Id!), { shiftKey: false, fromX: 120, fromY: 120 });
      });
      // `rack2` is unselected at low zoom -> click via rowHitRect at tile 3 center (y = 2000 + 3 * 600 + 300 = 4100).
      const ptRack2LowZoom = planPointToClient(svg as unknown as SVGSVGElement, 3600, 4100, 0, 20000, 16000);
      act(() => {
        doc.browserPointerClickSequence(container.querySelector(`[data-row-hit="${row1Id}"]`)!, {
          fromX: ptRack2LowZoom.clientX,
          fromY: ptRack2LowZoom.clientY,
          shiftKey: true,
        });
      });
      expect(container.textContent).toContain('2 racks selected');

      act(() => {
        doc.browserPointerClickSequence(getRackHitRect(rack2Id!), {
          fromX: ptRack2LowZoom.clientX,
          fromY: ptRack2LowZoom.clientY,
        });
      });
      expect(container.textContent).not.toContain('2 racks selected');
      expect(findInspectorInput('Rack label')?.value).toBe('C01-Row1-04');

      // Reset zoom to 100%.
      act(() => {
        container.querySelector('.zoom-level')!.click();
      });

      // 6. Rows: click `All rows (2)` -> `2 rows — changes apply to all`, then plain-click `Row 1` header -> narrows to `Row 1`.
      clickGroupSelectBtn('All rows (2)');
      expect(container.textContent).toContain('2 rows — changes apply to all');
      expect(findInspectorInput('Row name')).toBeUndefined();

      const row1HeaderRect = getCanvasSvg()
        .queryAll((el) => el.tagName === 'text' && el.textContent === 'Row 1')[0]!
        .closest('g')!
        .parentElement!.querySelector('rect')!;
      act(() => {
        doc.browserPointerClickSequence(row1HeaderRect, { fromX: 150, fromY: 80 });
      });
      expect(container.textContent).not.toContain('2 rows — changes apply to all');
      expect(findInspectorInput('Row name')?.value).toBe('Row 1');

      // 7. Aisles (+ resize handle): add 2 cold aisles, click `Cold aisles (2)`, plain-click first aisle -> `1 aisle`;
      //    re-select `Cold aisles (2)` and plain-click `.resize-handle` -> `1 aisle`.
      clickAddMenuItem('Aisle');
      clickAddMenuItem('Aisle');
      clickGroupSelectBtn('Cold aisles (2)');
      expect(container.textContent).toContain('2 aisles — changes apply to all');

      const firstAisleRect = getCanvasSvg()
        .queryAll((el) => el.tagName === 'text' && el.textContent.startsWith('cold aisle'))[0]!
        .parentElement!.querySelector('rect')!;
      act(() => {
        doc.browserPointerClickSequence(firstAisleRect, { fromX: 200, fromY: 200 });
      });
      expect(container.textContent).toContain('1 aisle');
      expect(container.textContent).not.toContain('2 aisles — changes apply to all');

      clickGroupSelectBtn('Cold aisles (2)');
      expect(container.textContent).toContain('2 aisles — changes apply to all');
      const secondResizeHandle = getCanvasSvg().queryAll((el) => el.classList.contains('resize-handle'))[1]!;
      act(() => {
        doc.browserPointerClickSequence(secondResizeHandle, { fromX: 240, fromY: 200 });
      });
      expect(container.textContent).toContain('1 aisle');

      // 8. Trays: add overhead Tray and Floating tray, click `All trays (2)`, plain-click overhead tray -> `1 tray`.
      clickAddMenuItem('Tray');
      clickAddMenuItem('Floating tray');
      clickGroupSelectBtn('All trays (2)');
      expect(container.textContent).toContain('2 trays — changes apply to all');

      const trayText = getCanvasSvg().queryAll(
        (el) => el.tagName === 'text' && el.textContent.includes('tray (overhead)'),
      )[0]!;
      act(() => {
        doc.browserPointerClickSequence(trayText, { fromX: 210, fromY: 260 });
      });
      expect(container.textContent).toContain('1 tray');
      expect(container.textContent).not.toContain('2 trays — changes apply to all');

      // 9. Facilities: add PDU and Cooling, click `Facilities (2)`, plain-click `PDU 1` -> `1 facility` with `Name = "PDU 1"`.
      clickAddMenuItem('PDU');
      clickAddMenuItem('Cooling');
      clickGroupSelectBtn('Facilities (2)');
      expect(container.textContent).toContain('2 facilities — changes apply to all');
      expect(findInspectorInput('Name')?.value).not.toBe('PDU 1');

      const pdu1Rect = getCanvasSvg()
        .queryAll((el) => el.tagName === 'text' && el.textContent.startsWith('PDU 1'))[0]!
        .parentElement!.querySelector('rect')!;
      act(() => {
        doc.browserPointerClickSequence(pdu1Rect, { fromX: 80, fromY: 80 });
      });
      expect(container.textContent).toContain('1 facility');
      expect(findInspectorInput('Name')?.value).toBe('PDU 1');

      // 10. Doors: add 2 doors, click `Doors (2)`, verify `pointercancel` keeps `2 doors`, then plain-click `Entry` -> `1 door` (`Name = "Entry"`).
      clickAddMenuItem('Door');
      clickAddMenuItem('Door');
      clickGroupSelectBtn('Doors (2)');
      expect(container.textContent).toContain('2 doors — changes apply to all');

      const entryLine = getCanvasSvg()
        .queryAll((el) => el.tagName === 'title' && el.textContent.startsWith('Entry —'))[0]!
        .parentElement!.querySelector('line')!;

      act(() => {
        entryLine.dispatch('pointerdown', { pointerId: 11, button: 0, buttons: 1, clientX: 300, clientY: 500 });
        const captured = doc.pointerCaptures.get(11) ?? getCanvasSvg();
        captured.dispatch('pointercancel', { pointerId: 11, clientX: 300, clientY: 500 });
      });
      expect(container.textContent).toContain('2 doors — changes apply to all');

      act(() => {
        doc.browserPointerClickSequence(entryLine, { fromX: 300, fromY: 500 });
      });
      expect(container.textContent).toContain('1 door');
      expect(findInspectorInput('Name')?.value).toBe('Entry');

      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });
});
