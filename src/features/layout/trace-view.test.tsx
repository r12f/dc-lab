import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import type { CableRun, Placement, RackDesign } from '../../domain/design/types';
import { newLayout, newRow, withColo } from '../../domain/layout/factory';
import { traceDrawing, traceTopology } from '../../domain/layout/topo-trace';
import type { DcLayout } from '../../domain/layout/types';
import { useTraces } from '../../state/traces';
import { device, library, portGroup, project, rackDesign, rackFrame } from '../../test/builders';
import { click, clickButton, renderModule } from '../../test/ui';

afterEach(() => {
  useTraces.getState().clear();
});

describe('TraceView block header click jitter vs drag', () => {
  it('expands and collapses rack and design-group headers on 1-4px clicks without shifting blocks or enabling Reset layout', async () => {
    const { LayoutModule } = await import('./layout-module');
    const frame = rackFrame({ id: 'rack-48', kind: 'network', units: 48 });
    const osfpSwitch = device({
      id: 'sw-osfp',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 16, speedGbps: 800, lanes: 8 })],
    });
    const placements: Placement[] = Array.from({ length: 9 }, (_, i) => ({
      id: `sw-${i + 1}`,
      deviceId: osfpSwitch.id,
      label: `SW${i + 1}`,
      mount: { kind: 'rack' as const, position: i * 2 + 1, face: 'front' as const },
      portSettings: {},
      groupSettings: {},
    }));
    const cables: CableRun[] = Array.from({ length: 8 }, (_, i) => ({
      id: `c-${i + 2}`,
      mediaId: 'dac-800g',
      route: 'left',
      quantity: 1,
      from: [{ placementId: 'sw-1', portRef: `osfp/${i + 1}` }],
      to: [{ placementId: `sw-${i + 2}`, portRef: 'osfp/1' }],
    }));
    const design: RackDesign = rackDesign({
      id: 'asr',
      name: 'Acme Switch Rack',
      abbr: 'ASR',
      templateId: frame.id,
      placements,
      cables,
      crossRack: [
        { placementId: 'sw-1', portRef: 'osfp/10' },
        { placementId: 'sw-1', portRef: 'osfp/11' },
        { placementId: 'sw-1', portRef: 'osfp/12' },
      ],
    });

    const row = newRow('row-1', 'Row1');
    const layout: DcLayout = {
      ...withColo(newLayout('layout-1', 'New DC layout'), { rows: [row], sequence: [row.id] }),
      assignments: [
        { id: 'r1', rowId: row.id, startTile: 1, designId: design.id, label: 'C01-Row1-01' },
        { id: 'r2', rowId: row.id, startTile: 2, designId: design.id, label: 'C01-Row1-02' },
        { id: 'r3', rowId: row.id, startTile: 3, designId: design.id, label: 'C01-Row1-03' },
        { id: 'r4', rowId: row.id, startTile: 4, designId: design.id, label: 'C01-Row1-04' },
      ],
      crossCables: [
        {
          id: 'xc-12',
          mediaId: 'aoc-800g',
          from: [{ assignmentId: 'r1', placementId: 'sw-1', portRef: 'osfp/10' }],
          to: [{ assignmentId: 'r2', placementId: 'sw-1', portRef: 'osfp/10' }],
        },
        {
          id: 'xc-23',
          mediaId: 'aoc-800g',
          from: [{ assignmentId: 'r2', placementId: 'sw-1', portRef: 'osfp/11' }],
          to: [{ assignmentId: 'r3', placementId: 'sw-1', portRef: 'osfp/11' }],
        },
        {
          id: 'xc-24',
          mediaId: 'aoc-800g',
          from: [{ assignmentId: 'r2', placementId: 'sw-1', portRef: 'osfp/12' }],
          to: [{ assignmentId: 'r4', placementId: 'sw-1', portRef: 'osfp/11' }],
        },
      ],
    };

    const proj = project({ devices: [osfpSwitch], racks: [frame], rackDesigns: [design], layouts: [layout] });
    const view = await renderModule(<LayoutModule />, {
      project: proj,
      tab: 'layout',
      selected: { layout: layout.id },
    });
    const { doc, container } = view;
    const win = doc.defaultView;

    try {
      const coloEntry = container.queryAll(
        (el) => el.classList.contains('sidebar-subitem') && el.textContent.includes('C01'),
      )[0];
      if (coloEntry) click(coloEntry);
      clickButton(container, 'Tracing');

      const lib = library(proj);
      const designs = (id: string) => (id === design.id ? design : undefined);
      const traced = traceTopology(lib, designs, layout, { assignmentId: 'r1' });
      act(() => {
        useTraces.getState().add({
          id: 'trace-1',
          name: 'C01-Row1-01 → all',
          layoutId: layout.id,
          a: { assignmentId: 'r1' },
          ...traced,
        });
      });

      const getZoomLabel = () =>
        container.queryAll((el) => el.tagName === 'BUTTON' && el.classList.contains('zoom-level'))[0]?.textContent.trim();
      const getResetBtn = () =>
        container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '↺ Reset layout')[0]!;
      const findHeader = (labelSnippet: string) =>
        container.queryAll(
          (el) =>
            el.tagName === 'g' &&
            el.style.getPropertyValue('cursor') === 'pointer' &&
            el.textContent.includes(labelSnippet),
        )[0];

      const fitPct = Number.parseInt(getZoomLabel() ?? '100', 10);
      expect(fitPct).toBeLessThan(100);
      expect(getResetBtn().disabled).toBe(true);

      const rackHeader0 = findHeader('Acme Switch Rack · C01-Row1-01');
      expect(rackHeader0).toBeDefined();
      expect(rackHeader0!.textContent).toContain('▸ ');
      const rackRectBefore = rackHeader0!.querySelector('rect')!;
      const xBefore = Number(rackRectBefore.getAttribute('x'));
      const yBefore = Number(rackRectBefore.getAttribute('y'));

      act(() => {
        rackHeader0!.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 342, clientY: 162 });
        win.dispatch('pointermove', { buttons: 1, pointerId: 1, clientX: 343, clientY: 163 });
        win.dispatch('pointerup', { button: 0, pointerId: 1, clientX: 343, clientY: 163 });
        rackHeader0!.dispatch('click', { button: 0, clientX: 343, clientY: 163 });
      });

      const unmovedExpandedRack = traceDrawing(
        lib,
        designs,
        layout,
        useTraces.getState().traces[0]!,
        new Set(['design:asr@2', 'r2@1']),
        false,
      ).racks.find((r) => r.key === 'r1@0')!;
      const rackHeaderExpanded = findHeader('Acme Switch Rack · C01-Row1-01')!;
      expect(rackHeaderExpanded.textContent).toContain('▾ ');
      expect(container.textContent).toContain('A · SW9');
      expect(getResetBtn().disabled).toBe(true);
      expect(useTraces.getState().offsets['trace-1'] ?? {}).toEqual({});
      expect(Number(rackHeaderExpanded.querySelector('rect')!.getAttribute('x'))).toBe(unmovedExpandedRack.x);
      expect(Number(rackHeaderExpanded.querySelector('rect')!.getAttribute('y'))).toBe(unmovedExpandedRack.y);

      while (getZoomLabel() !== '25%') {
        clickButton(container, '−');
      }
      expect(getZoomLabel()).toBe('25%');

      const rackHeaderAt25 = findHeader('Acme Switch Rack · C01-Row1-01')!;
      act(() => {
        rackHeaderAt25.dispatch('pointerdown', { button: 0, pointerId: 2, clientX: 200, clientY: 120 });
        win.dispatch('pointermove', { buttons: 1, pointerId: 2, clientX: 203, clientY: 122 });
        win.dispatch('pointerup', { button: 0, pointerId: 2, clientX: 203, clientY: 122 });
        rackHeaderAt25.dispatch('click', { button: 0, clientX: 203, clientY: 122 });
      });

      const rackHeaderReCollapsed = findHeader('Acme Switch Rack · C01-Row1-01')!;
      expect(rackHeaderReCollapsed.textContent).toContain('▸ ');
      expect(Number(rackHeaderReCollapsed.querySelector('rect')!.getAttribute('x'))).toBe(xBefore);
      expect(Number(rackHeaderReCollapsed.querySelector('rect')!.getAttribute('y'))).toBe(yBefore);
      expect(getResetBtn().disabled).toBe(true);
      expect(useTraces.getState().offsets['trace-1'] ?? {}).toEqual({});

      const groupHeader0 = findHeader('2x Acme Switch Rack');
      expect(groupHeader0).toBeDefined();
      expect(groupHeader0!.textContent).toContain('▸ ');
      act(() => {
        groupHeader0!.dispatch('pointerdown', { button: 0, pointerId: 3, clientX: 410, clientY: 140 });
        win.dispatch('pointermove', { buttons: 1, pointerId: 3, clientX: 411, clientY: 140 });
        win.dispatch('pointerup', { button: 0, pointerId: 3, clientX: 411, clientY: 140 });
        groupHeader0!.dispatch('click', { button: 0, clientX: 411, clientY: 140 });
      });
      expect(findHeader('2x Acme Switch Rack')!.textContent).toContain('▾ ');
      expect(getResetBtn().disabled).toBe(true);

      const innerRackHeader = findHeader('C01-Row1-03');
      expect(innerRackHeader).toBeDefined();
      expect(innerRackHeader!.textContent).toContain('▾ ');
      act(() => {
        innerRackHeader!.dispatch('pointerdown', { button: 0, pointerId: 4, clientX: 415, clientY: 175 });
        win.dispatch('pointermove', { buttons: 1, pointerId: 4, clientX: 416, clientY: 176 });
        win.dispatch('pointerup', { button: 0, pointerId: 4, clientX: 416, clientY: 176 });
        innerRackHeader!.dispatch('click', { button: 0, clientX: 416, clientY: 176 });
      });
      expect(findHeader('C01-Row1-03')!.textContent).toContain('▸ ');
      expect(getResetBtn().disabled).toBe(true);
      expect(useTraces.getState().offsets['trace-1'] ?? {}).toEqual({});

      const innerRackCollapsed = findHeader('C01-Row1-03')!;
      act(() => {
        innerRackCollapsed.dispatch('pointerdown', { button: 0, pointerId: 41, clientX: 415, clientY: 175 });
        win.dispatch('pointermove', { buttons: 1, pointerId: 41, clientX: 416, clientY: 175 });
        win.dispatch('pointerup', { button: 0, pointerId: 41, clientX: 416, clientY: 175 });
        innerRackCollapsed.dispatch('click', { button: 0, clientX: 416, clientY: 175 });
      });
      expect(findHeader('C01-Row1-03')!.textContent).toContain('▾ ');
      expect(getResetBtn().disabled).toBe(true);
      expect(useTraces.getState().offsets['trace-1'] ?? {}).toEqual({});

      const rackForCancel = findHeader('Acme Switch Rack · C01-Row1-01')!;
      act(() => {
        rackForCancel.dispatch('pointerdown', { button: 0, pointerId: 5, clientX: 200, clientY: 120 });
        win.dispatch('pointermove', { buttons: 1, pointerId: 5, clientX: 240, clientY: 150 });
        win.dispatch('pointermove', { buttons: 1, pointerId: 5, clientX: 200, clientY: 120 });
        win.dispatch('pointerup', { button: 0, pointerId: 5, clientX: 200, clientY: 120 });
        rackForCancel.dispatch('click', { button: 0, clientX: 200, clientY: 120 });
      });
      expect(findHeader('Acme Switch Rack · C01-Row1-01')!.textContent).toContain('▸ ');
      expect(getResetBtn().disabled).toBe(true);
      expect(useTraces.getState().offsets['trace-1'] ?? {}).toEqual({});

      const rackForPointerCancel = findHeader('Acme Switch Rack · C01-Row1-01')!;
      act(() => {
        rackForPointerCancel.dispatch('pointerdown', { button: 0, pointerId: 6, clientX: 200, clientY: 120 });
        win.dispatch('pointermove', { buttons: 1, pointerId: 6, clientX: 250, clientY: 160 });
        win.dispatch('pointercancel', { pointerId: 6 });
      });
      expect(getResetBtn().disabled).toBe(true);
      expect(useTraces.getState().offsets['trace-1'] ?? {}).toEqual({});

      const rackForDrag = findHeader('Acme Switch Rack · C01-Row1-01')!;
      act(() => {
        rackForDrag.dispatch('pointerdown', { button: 0, pointerId: 7, clientX: 200, clientY: 120 });
        win.dispatch('pointermove', { buttons: 1, pointerId: 7, clientX: 225, clientY: 135 });
        win.dispatch('pointerup', { button: 0, pointerId: 7, clientX: 225, clientY: 135 });
        rackForDrag.dispatch('click', { button: 0, clientX: 225, clientY: 135 });
      });
      expect(findHeader('Acme Switch Rack · C01-Row1-01')!.textContent).toContain('▸ ');
      expect(getResetBtn().disabled).toBe(false);
      expect(useTraces.getState().offsets['trace-1']?.['r1@0']).toEqual({ dx: 100, dy: 60 });

      const draggedRackHeader = findHeader('Acme Switch Rack · C01-Row1-01')!;
      act(() => {
        draggedRackHeader.dispatch('pointerdown', { button: 0, pointerId: 8, clientX: 225, clientY: 135 });
        win.dispatch('pointermove', { buttons: 1, pointerId: 8, clientX: 226, clientY: 136 });
        win.dispatch('pointerup', { button: 0, pointerId: 8, clientX: 226, clientY: 136 });
        draggedRackHeader.dispatch('click', { button: 0, clientX: 226, clientY: 136 });
      });
      expect(findHeader('Acme Switch Rack · C01-Row1-01')!.textContent).toContain('▾ ');
      expect(useTraces.getState().offsets['trace-1']?.['r1@0']).toEqual({ dx: 100, dy: 60 });

      const expandedDraggedHeader = findHeader('Acme Switch Rack · C01-Row1-01')!;
      act(() => {
        expandedDraggedHeader.dispatch('pointerdown', { button: 0, pointerId: 9, clientX: 225, clientY: 135 });
        win.dispatch('pointermove', { buttons: 1, pointerId: 9, clientX: 200, clientY: 120 });
        win.dispatch('pointerup', { button: 0, pointerId: 9, clientX: 200, clientY: 120 });
        expandedDraggedHeader.dispatch('click', { button: 0, clientX: 200, clientY: 120 });
      });
      expect(findHeader('Acme Switch Rack · C01-Row1-01')!.textContent).toContain('▾ ');
      expect(useTraces.getState().offsets['trace-1']).toEqual({});
      expect(getResetBtn().disabled).toBe(true);
    } finally {
      view.unmount();
    }
  });
});
