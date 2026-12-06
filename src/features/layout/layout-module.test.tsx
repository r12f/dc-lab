import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useTraces } from '../../state/traces';
import { project, rackDesign, rackFrame } from '../../test/builders';
import type { FakeElement } from '../../test/dom';
import { click, clickButton, renderModule } from '../../test/ui';
import { planPointToClient } from './plan-point';

afterEach(() => {
  useTraces.getState().clear();
});

describe('LayoutModule multi-selection plain-click narrowing vs drag preservation', () => {
  it('narrows DC overview colo multi-selection on plain click while preserving multi-colo drag and pointercancel', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { LayoutModule } = await import('./layout-module');
    const view = await renderModule(<LayoutModule />, { project: project(), tab: 'layout' });
    const { doc, container } = view;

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
      clickButton(container.querySelector('.sidebar')!, '+ New');
      click(findToolbarBtn('+ Colo')!);
      act(() => {
        doc.browserPointerClickSequence(getColoHitRect('colo-1'), { shiftKey: true });
      });

      expect(container.textContent).toContain('2 colos — changes apply to all');
      expect(findInspectorInput('Colo name')).toBeUndefined();

      const beforeDrag = view.getState().project.layouts[0]!.colos.map((c) => ({ id: c.id, x: c.x }));
      act(() => {
        doc.browserPointerClickSequence(getColoHitRect('colo-1'), {
          fromX: 100,
          fromY: 100,
          moves: [{ x: 180, y: 100 }],
        });
      });
      const afterDrag = view.getState().project.layouts[0]!.colos;
      const dx1 = afterDrag.find((c) => c.id === 'colo-1')!.x - beforeDrag.find((c) => c.id === 'colo-1')!.x;
      const dx2 = afterDrag.find((c) => c.id === 'colo-2')!.x - beforeDrag.find((c) => c.id === 'colo-2')!.x;
      expect(dx1).toBeGreaterThan(0);
      expect(dx2).toBe(dx1);
      expect(container.textContent).toContain('2 colos — changes apply to all');

      act(() => {
        const hit = getColoHitRect('colo-1');
        hit.dispatch('pointerdown', { pointerId: 9, button: 0, buttons: 1, clientX: 180, clientY: 100 });
        const captured = doc.pointerCaptures.get(9) ?? hit;
        captured.dispatch('pointercancel', { pointerId: 9, clientX: 180, clientY: 100 });
      });
      expect(container.textContent).toContain('2 colos — changes apply to all');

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
      view.unmount();
      errSpy.mockRestore();
    }
  });

  it('narrows floor-plan multi-selections of racks (normal & low zoom), rows, aisles, trays, facilities, and doors on plain click while preserving multi-rack drag', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { LayoutModule } = await import('./layout-module');
    const frame = rackFrame({ id: 'srv-48', kind: 'server', units: 48, widthMm: 600 });
    const design = rackDesign({ id: 'new-rack-design', name: 'New rack design', abbr: 'NRD', templateId: frame.id });
    const view = await renderModule(<LayoutModule />, {
      project: project({ racks: [frame], rackDesigns: [design] }),
      tab: 'layout',
    });
    const { doc, container } = view;

    const findInspectorInput = (labelText: string): FakeElement | undefined => {
      const matches = container.queryAll(
        (el) => el.tagName === 'LABEL' && (el.firstChild?.textContent ?? '').trim() === labelText,
      );
      return matches.at(-1)?.querySelector('input') ?? undefined;
    };

    const clickAddMenuItem = (itemLabel: string) => {
      const toolbar = container.querySelector('.canvas-toolbar')!;
      click(toolbar.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('+ Add'))[0]!);
      click(toolbar.queryAll((el) => el.tagName === 'BUTTON' && (el.firstChild?.textContent ?? '') === itemLabel)[0]!);
    };

    const clickGroupSelectBtn = (prefix: string) => {
      clickButton(container, (el) => el.textContent.trim().startsWith(prefix), prefix);
    };

    const getCanvasSvg = (): FakeElement => {
      const svg = container.querySelector('.drawing');
      expect(svg, 'Expected floor-plan <svg class="drawing">').not.toBeNull();
      return svg!;
    };

    try {
      clickButton(container.querySelector('.sidebar')!, '+ New');
      click(container.queryAll((el) => el.classList.contains('sidebar-subitem') && el.textContent.includes('C01'))[0]!);
      expect(container.querySelector('[data-dc-plan]')).toBeNull();

      click(container.querySelector('.zoom-level')!);
      expect(container.querySelector('.zoom-level')?.textContent).toBe('100%');

      clickAddMenuItem('Row');
      clickAddMenuItem('Row');
      const row1Id = view.getState().project.layouts[0]!.colos[0]!.rows[0]!.id;

      const svg = getCanvasSvg();
      const rowHitRect = container.querySelector(`[data-row-hit="${row1Id}"]`)!;
      const ptTile0 = planPointToClient(svg as unknown as SVGSVGElement, 3600, 2300, 0, 20000, 16000);
      const ptTile1 = planPointToClient(svg as unknown as SVGSVGElement, 3600, 2900, 0, 20000, 16000);

      act(() => {
        doc.browserPointerClickSequence(rowHitRect, { fromX: ptTile0.clientX, fromY: ptTile0.clientY });
      });
      act(() => {
        doc.browserPointerClickSequence(rowHitRect, { fromX: ptTile1.clientX, fromY: ptTile1.clientY, shiftKey: true });
      });

      const paletteRow = container.queryAll(
        (el) => el.textContent.includes('New rack design') && el.classList.contains('palette-item'),
      )[0];
      if (paletteRow) click(paletteRow);
      clickButton(container, 'Assign 2 racks');

      expect(container.textContent).toContain('2 racks selected');
      expect(findInspectorInput('Rack label')).toBeUndefined();

      const [rack1Id, rack2Id] = view.getState().project.layouts[0]!.assignments.map((a) => a.id);
      const getRackHitRect = (id: string): FakeElement =>
        container.querySelector(`[data-rack-assignment="${id}"]`)!.querySelector('rect')!;

      const dragEnd = planPointToClient(svg as unknown as SVGSVGElement, 3600, 2300 + 1200, 0, 20000, 16000);
      act(() => {
        doc.browserPointerClickSequence(getRackHitRect(rack1Id!), {
          fromX: ptTile0.clientX,
          fromY: ptTile0.clientY,
          moves: [{ x: dragEnd.clientX, y: dragEnd.clientY }],
        });
      });
      expect(view.getState().project.layouts[0]!.assignments.map((a) => a.startTile)).toEqual([2, 3]);
      expect(container.textContent).toContain('2 racks selected');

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

      const zoomOutBtn = container
        .querySelector('.canvas-toolbar')!
        .queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '−')[0]!;
      while (!zoomOutBtn.disabled) {
        click(zoomOutBtn);
      }
      expect(container.querySelector('.zoom-level')?.textContent).toBe('25%');

      act(() => {
        doc.browserPointerClickSequence(getRackHitRect(rack1Id!), { shiftKey: false, fromX: 120, fromY: 120 });
      });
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

      click(container.querySelector('.zoom-level')!);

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
      view.unmount();
      errSpy.mockRestore();
    }
  });
});
