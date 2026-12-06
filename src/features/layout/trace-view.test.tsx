import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { planCable } from '../../domain/design/cable-assign';
import { toggleCrossRack } from '../../domain/design/cross-rack';
import { newPlacement } from '../../domain/design/placement';
import type { CableRun, Placement, RackDesign } from '../../domain/design/types';
import { assignTiles } from '../../domain/layout/assign';
import { planCrossCables } from '../../domain/layout/cross-cables';
import { newLayout, newRow, withColo } from '../../domain/layout/factory';
import { computeFloorPlan } from '../../domain/layout/floor-plan';
import { addRowAfter } from '../../domain/layout/insert';
import type { DesignLookup } from '../../domain/layout/tiles';
import {
  defaultCollapsed,
  estimateTraceTextWidth,
  layoutTraceHeader,
  layoutTraceLines,
  moveBlocks,
  TRACE_BOX_MIN_XY,
  TRACE_GEOM,
  traceDisplayName,
  traceDrawing,
  traceTopology,
  type TopoTrace,
} from '../../domain/layout/topo-trace';
import type { DcLayout } from '../../domain/layout/types';
import type { Library } from '../../domain/library/library';
import { useTraces } from '../../state/traces';
import { device, library, portGroup, project, rackDesign, rackFrame } from '../../test/builders';
import type { FakeElement } from '../../test/dom';
import { cleanup, click, clickButton, renderModule } from '../../test/ui';
import { planPointToClient } from './plan-point';
import { TraceView } from './trace-view';

const mountLayoutModule = (options: Parameters<typeof renderModule>[1]) =>
  renderModule(
    async () => {
      const { LayoutModule } = await import('./layout-module');
      return <LayoutModule />;
    },
    options,
  );

interface BadgeBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

afterEach(() => {
  cleanup();
  useTraces.getState().clear();
  useTraces.getState().setHidePass(false);
  vi.restoreAllMocks();
});

function parseSvgBounds(svgMarkup: string) {
  const widthAttr = Number(/<svg\b[^>]*\bwidth="(\d+(?:\.\d+)?)"/.exec(svgMarkup)?.[1] ?? NaN);
  const vbMatch = /viewBox="(-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?) (\d+(?:\.\d+)?) (\d+(?:\.\d+)?)"/.exec(svgMarkup);
  expect(vbMatch, 'Expected <svg viewBox="x y w h">').toBeTruthy();
  const [, x, y, w, h] = vbMatch!;
  return { widthAttr, vbX: Number(x), vbY: Number(y), vbW: Number(w), vbH: Number(h) };
}

function assertHeaderAndLegendInsideViewBox(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
  trace: TopoTrace,
  collapsed?: Set<string>,
) {
  const activeCollapsed = collapsed ?? defaultCollapsed(lib, designs, layout, trace);
  const d = traceDrawing(lib, designs, layout, trace, activeCollapsed);
  const heading = traceDisplayName(lib, designs, layout, trace);
  const header = layoutTraceHeader(lib, d, heading);
  const svg = renderToStaticMarkup(
    <TraceView lib={lib} designs={designs} layout={layout} trace={trace} initialCollapsed={activeCollapsed} />,
  );
  const { widthAttr, vbX, vbY, vbW, vbH } = parseSvgBounds(svg);
  const G = TRACE_GEOM;

  expect(widthAttr).toBe(header.svgWidth);
  expect(vbX).toBe(0);
  expect(vbY).toBe(-header.titleHeight);
  expect(vbW).toBe(header.svgWidth);
  expect(vbH).toBe(header.svgHeight);
  expect(svg).toContain(header.summaryText);
  expect(G.margin + estimateTraceTextWidth(header.summaryText, 14, true) + G.margin).toBeLessThanOrEqual(vbW);

  const byRow = new Map<number, typeof header.legend>();
  for (const item of header.legend) {
    expect(svg).toContain(item.label);
    expect(item.x).toBeGreaterThanOrEqual(G.margin);
    expect(item.x + item.width + G.margin).toBeLessThanOrEqual(vbW);
    expect(item.y).toBeGreaterThan(-header.titleHeight);
    expect(item.y + 8).toBeLessThanOrEqual(0);
    const list = byRow.get(item.y) ?? [];
    list.push(item);
    byRow.set(item.y, list);
  }
  for (const rowItems of byRow.values()) {
    for (let i = 1; i < rowItems.length; i++) {
      expect(rowItems[i]!.x).toBeGreaterThanOrEqual(rowItems[i - 1]!.x + rowItems[i - 1]!.width + 20);
    }
  }
}

function assertAllTraceGeometryInsideViewBox(svgMarkup: string) {
  const { vbX, vbY, vbW, vbH } = parseSvgBounds(svgMarkup);

  const rectTags = [...svgMarkup.matchAll(/<rect\b([^>]*?)\/?>/g)].map((m) => m[1]!);
  expect(rectTags.length).toBeGreaterThan(0);
  for (const attrs of rectTags) {
    const x = Number(/\bx="(-?\d+(?:\.\d+)?)"/.exec(attrs)?.[1] ?? NaN);
    const y = Number(/\by="(-?\d+(?:\.\d+)?)"/.exec(attrs)?.[1] ?? NaN);
    const w = Number(/\bwidth="(\d+(?:\.\d+)?)"/.exec(attrs)?.[1] ?? NaN);
    const h = Number(/\bheight="(\d+(?:\.\d+)?)"/.exec(attrs)?.[1] ?? NaN);
    const sw = Number(/\bstroke-width="(\d+(?:\.\d+)?)"/.exec(attrs)?.[1] ?? '0');
    const halfStroke = Number.isFinite(sw) ? sw / 2 : 0;
    expect(x - halfStroke).toBeGreaterThanOrEqual(vbX);
    expect(y - halfStroke).toBeGreaterThanOrEqual(vbY);
    expect(x + w + halfStroke).toBeLessThanOrEqual(vbX + vbW);
    expect(y + h + halfStroke).toBeLessThanOrEqual(vbY + vbH);
    if (y >= 0 && !(x === 0 && w === vbW)) {
      expect(x - halfStroke).toBeGreaterThanOrEqual(TRACE_BOX_MIN_XY);
    }
  }

  const polyTags = [...svgMarkup.matchAll(/<polyline\b([^>]*?)(?:\/>|>)/g)].map((m) => m[1]!);
  expect(polyTags.length).toBeGreaterThan(0);
  for (const attrs of polyTags) {
    if (/\bdata-export="skip"/.test(attrs)) continue;
    const ptsRaw = /\bpoints="([^"]+)"/.exec(attrs)?.[1] ?? '';
    const sw = Number(/\bstroke-width="(\d+(?:\.\d+)?)"/.exec(attrs)?.[1] ?? '0');
    const halfStroke = Number.isFinite(sw) ? sw / 2 : 0;
    for (const pair of ptsRaw.trim().split(/\s+/)) {
      const [px, py] = pair.split(',').map(Number);
      expect(px! - halfStroke).toBeGreaterThanOrEqual(vbX + TRACE_BOX_MIN_XY);
      expect(px! + halfStroke).toBeLessThanOrEqual(vbX + vbW);
      expect(py! - halfStroke).toBeGreaterThanOrEqual(vbY);
      expect(py! + halfStroke).toBeLessThanOrEqual(vbY + vbH);
    }
  }
}

function selectRackTile(container: FakeElement, rackLabel: string): void {
  const zoomBtn = container.querySelector('.zoom-level');
  if (zoomBtn && zoomBtn.textContent.trim() !== '100%') {
    click(zoomBtn);
  }
  const tile = container.queryAll((el) => el.tagName === 'text' && el.textContent === rackLabel)[0];
  expect(tile, `Expected rack label "${rackLabel}"`).toBeDefined();
  const svg = tile!.closest('svg')!;
  act(() => {
    tile!.dispatch('pointerdown', { button: 0, clientX: 10, clientY: 10 });
  });
  act(() => {
    svg.dispatch('pointerup', { button: 0, clientX: 10, clientY: 10 });
  });
}

describe('TraceView collapsed counts, header/legend bounds, drag clamping, and Port: any tracing', () => {
  it('shows exact collapsed cable/port counts across fold, unfold, refold, and Export SVG', async () => {
    const frame = rackFrame({ id: 'net-42ru', units: 42 });
    const sw100 = device({
      id: 'sw-100',
      category: 'switch',
      ports: [
        portGroup({ id: 'qsfp28', formFactor: 'QSFP28', count: 16, speedGbps: 100, lanes: 4 }),
        portGroup({ id: 'mgmt', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1 }),
      ],
    });
    const lib = library({ devices: [sw100], racks: [frame] });

    const design = rackDesign({
      id: 'new-rack-design',
      name: 'New rack design',
      templateId: frame.id,
      placements: Array.from({ length: 12 }, (_, i) =>
        newPlacement(`sw${i + 1}`, sw100.id, `SW${i + 1}`, { kind: 'rack', position: (i + 1) * 2, face: 'front' }),
      ),
      cables: Array.from({ length: 11 }, (_, idx) => {
        const peer = idx + 2;
        const isCat6 = peer === 4;
        return {
          id: `c-${peer}`,
          mediaId: peer === 3 ? 'aoc-100g' : isCat6 ? 'cat6a' : 'dac-100g',
          route: 'left' as const,
          quantity: 1,
          from: [{ placementId: 'sw1', portRef: isCat6 ? 'mgmt/1' : `qsfp28/${peer}` }],
          to: [{ placementId: `sw${peer}`, portRef: isCat6 ? 'mgmt/1' : 'qsfp28/1' }],
        };
      }),
    });

    const designs: DesignLookup = (id) => (id === design.id ? design : undefined);
    const row = addRowAfter(newLayout('dc-layout', 'New DC layout'));
    const layout = assignTiles(lib, designs, row.layout, [{ rowId: row.id, tile: 0 }], design.id).layout;
    const rack = layout.assignments[0]!;
    const res = traceTopology(lib, designs, layout, { assignmentId: rack.id });
    expect(res.links).toHaveLength(11);
    const trace: TopoTrace = { id: 'trace', name: 'C01-Row1-01 → all', layoutId: layout.id, a: { assignmentId: rack.id }, ...res };

    const initCollapsed = defaultCollapsed(lib, designs, layout, trace);
    expect(initCollapsed.has(`${rack.id}@0`)).toBe(true);
    expect(traceDrawing(lib, designs, layout, trace, initCollapsed)).toMatchObject({
      edges: [],
      totalDevices: 12,
      totalCables: 11,
      totalPorts: 11,
      mediaIds: ['aoc-100g', 'dac-100g', 'cat6a'],
    });
    assertHeaderAndLegendInsideViewBox(lib, designs, layout, trace, initCollapsed);
    assertHeaderAndLegendInsideViewBox(lib, designs, layout, trace, new Set());

    const exportedBlobs: Blob[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      if (obj instanceof Blob) exportedBlobs.push(obj);
      return 'blob:trace-export';
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const { doc, container } = await mountLayoutModule({
      project: project({ devices: [sw100], racks: [frame], rackDesigns: [design], layouts: [layout] }),
      tab: 'layout',
      selected: { layout: layout.id },
    });

    clickButton(container, 'Tracing');
    selectRackTile(container, 'C01-Row1-01');
    clickButton(container, 'Set A = C01-Row1-01');
    clickButton(container, '⌖ Trace');

    expect(container.textContent).toContain('11 links traced.');
    const traceList = container.queryAll((el) => el.classList.contains('palette'))[0]!;
    expect(traceList.queryAll((el) => el.classList.contains('badge'))[0]?.textContent).toBe('11');
    expect(container.textContent).toContain('C01-Row1-01 → all · 12 devices · 11 cables · 11 ports');
    expect(container.textContent).not.toContain('0 cables · 0 ports');
    expect(container.textContent).toContain('100G QSFP28 AOC');
    expect(container.textContent).toContain('100G QSFP28 DAC');
    expect(container.textContent).toContain('Cat6A patch');

    const findRackHeader = () =>
      container.queryAll(
        (el) => el.tagName === 'g' && el.style.getPropertyValue('cursor') === 'pointer' && el.textContent.includes('C01-Row1-01'),
      )[0]!;
    expect(findRackHeader().textContent).toContain('▸ ');

    act(() => {
      const hdr = findRackHeader();
      hdr.dispatch('pointerdown', { button: 0, clientX: 40, clientY: 40 });
      doc.defaultView.dispatch('pointerup', { button: 0, clientX: 40, clientY: 40 });
      hdr.dispatch('click', { button: 0, clientX: 40, clientY: 40 });
    });
    expect(findRackHeader().textContent).toContain('▾ ');
    expect(container.textContent).toContain('C01-Row1-01 → all · 12 devices · 11 cables · 11 ports');

    clickButton(container, 'Export SVG');
    expect(exportedBlobs).toHaveLength(1);
    const exportedXml = await exportedBlobs[0]!.text();
    expect(exportedXml).toContain('C01-Row1-01 → all · 12 devices · 11 cables · 11 ports');
    expect(exportedXml).toContain('100G QSFP28 AOC');
    expect(exportedXml).toContain('100G QSFP28 DAC');
    expect(exportedXml).toContain('Cat6A patch');
    expect(exportedXml).not.toContain('data-export="skip"');
    const exportedBounds = parseSvgBounds(exportedXml);
    expect(exportedBounds.widthAttr).toBeGreaterThanOrEqual(480);
    expect(exportedBounds.vbW).toBe(exportedBounds.widthAttr);

    act(() => {
      const hdr = findRackHeader();
      hdr.dispatch('pointerdown', { button: 0, clientX: 40, clientY: 40 });
      doc.defaultView.dispatch('pointerup', { button: 0, clientX: 40, clientY: 40 });
      hdr.dispatch('click', { button: 0, clientX: 40, clientY: 40 });
    });
    expect(findRackHeader().textContent).toContain('▸ ');
    expect(container.textContent).toContain('Row1-01 → all · 12 devices · 11 cables · 11 ports');
    expect(container.textContent).not.toContain('0 cables · 0 ports');
    expect(errSpy).not.toHaveBeenCalled();
  });

  it('clamps left-side bracket cable trunks and count badges inside viewBox and Export SVG during drag and fold/unfold', async () => {
    const frame = rackFrame({ id: 'net-42ru', units: 42 });
    const sw800 = device({
      id: 'sw-800',
      category: 'switch',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 8, speedGbps: 800, lanes: 8 })],
    });
    const lib = library({ devices: [sw800], racks: [frame] });
    const design = rackDesign({
      id: 'leaf-rack',
      name: 'Acme Leaf Rack',
      templateId: frame.id,
      placements: [
        newPlacement('sw1', sw800.id, 'SW1', { kind: 'rack', position: 40, face: 'front' }),
        newPlacement('sw2', sw800.id, 'SW2', { kind: 'rack', position: 38, face: 'front' }),
      ],
      cables: [
        {
          id: 'c1',
          mediaId: 'dac-800g',
          route: 'left',
          quantity: 1,
          from: [{ placementId: 'sw1', portRef: 'osfp/1' }],
          to: [{ placementId: 'sw2', portRef: 'osfp/1' }],
        },
      ],
    });
    const designs: DesignLookup = (id) => (id === design.id ? design : undefined);
    const row = addRowAfter(newLayout('dc-layout', 'New DC layout'));
    const layout = assignTiles(lib, designs, row.layout, [{ rowId: row.id, tile: 0 }], design.id).layout;
    const rack = layout.assignments[0]!;

    const exportedBlobs: Blob[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      if (obj instanceof Blob) exportedBlobs.push(obj);
      return 'blob:trace-export';
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    const { doc, container } = await mountLayoutModule({
      project: project({ devices: [sw800], racks: [frame], rackDesigns: [design], layouts: [layout] }),
      tab: 'layout',
      selected: { layout: layout.id },
    });

    const coloItem = container.queryAll((el) => el.classList.contains('sidebar-subitem') && el.textContent.includes('C01'))[0];
    if (coloItem) click(coloItem);
    clickButton(container, 'Tracing');

    const traced = traceTopology(lib, designs, layout, { assignmentId: rack.id });
    act(() => {
      useTraces.getState().add({
        id: 'trace-1',
        name: 'C01-Row1-01 → all',
        layoutId: layout.id,
        a: { assignmentId: rack.id },
        ...traced,
      });
    });

    const zoomBtn = container.querySelector('.zoom-level');
    if (zoomBtn && zoomBtn.textContent.trim() !== '100%') click(zoomBtn);

    const getTraceSvg = () =>
      container.queryAll((el) => el.tagName.toLowerCase() === 'svg' && (el.getAttribute('viewBox') ?? '').startsWith('0 -'))[0]!;
    const getRackHeader = () =>
      container.queryAll(
        (el) => el.tagName === 'g' && el.style.cursor === 'pointer' && el.textContent.includes('Acme Leaf Rack · C01-Row1-01'),
      )[0]!;
    const getResetBtn = () => container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '↺ Reset layout')[0]!;

    const beforeXml = getTraceSvg().serializeXml();
    assertAllTraceGeometryInsideViewBox(beforeXml);
    expect(getRackHeader().querySelector('rect')!.getAttribute('x')).toBe('64');
    expect(beforeXml).toContain('points="74,68 52,68 52,126 74,126"');
    expect(beforeXml).toContain('x="44.4" y="90" width="15.2" height="14"');

    const header0 = getRackHeader();
    act(() => {
      header0.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 150, clientY: 34 });
      doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 1, clientX: 80, clientY: 34 });
    });

    const midDragXml = getTraceSvg().serializeXml();
    assertAllTraceGeometryInsideViewBox(midDragXml);
    expect(getRackHeader().querySelector('rect')!.getAttribute('x')).toBe('25');
    expect(midDragXml).toContain('points="35,68 13,68 13,126 35,126"');
    expect(midDragXml).toContain('x="5.4" y="90" width="15.2" height="14"');

    act(() => {
      doc.defaultView.dispatch('pointerup', { button: 0, pointerId: 1, clientX: 80, clientY: 34 });
      header0.dispatch('click', { button: 0, clientX: 80, clientY: 34 });
    });
    expect(getRackHeader().textContent).toContain('▾ ');
    expect(useTraces.getState().offsets['trace-1']?.[`${rack.id}@0`]).toEqual({ dx: -39, dy: 0 });
    expect(getResetBtn().disabled).toBe(false);

    clickButton(container, 'Export SVG');
    expect(exportedBlobs).toHaveLength(1);
    const exportedAfterLeftDrag = await exportedBlobs[0]!.text();
    assertAllTraceGeometryInsideViewBox(exportedAfterLeftDrag);
    expect(exportedAfterLeftDrag).toContain('points="35,68 13,68 13,126 35,126"');

    const headerAtStop = getRackHeader();
    act(() => {
      headerAtStop.dispatch('pointerdown', { button: 0, pointerId: 2, clientX: 80, clientY: 34 });
      doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 2, clientX: 10, clientY: 34 });
      doc.defaultView.dispatch('pointerup', { button: 0, pointerId: 2, clientX: 10, clientY: 34 });
      headerAtStop.dispatch('click', { button: 0, clientX: 10, clientY: 34 });
    });
    expect(useTraces.getState().offsets['trace-1']?.[`${rack.id}@0`]).toEqual({ dx: -39, dy: 0 });

    const headerRight = getRackHeader();
    act(() => {
      headerRight.dispatch('pointerdown', { button: 0, pointerId: 3, clientX: 80, clientY: 34 });
      doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 3, clientX: 95, clientY: 34 });
      doc.defaultView.dispatch('pointerup', { button: 0, pointerId: 3, clientX: 95, clientY: 34 });
      headerRight.dispatch('click', { button: 0, clientX: 95, clientY: 34 });
    });
    expect(getRackHeader().querySelector('rect')!.getAttribute('x')).toBe('40');
    expect(useTraces.getState().offsets['trace-1']?.[`${rack.id}@0`]).toEqual({ dx: -24, dy: 0 });

    const headerOrigin = getRackHeader();
    act(() => {
      headerOrigin.dispatch('pointerdown', { button: 0, pointerId: 4, clientX: 95, clientY: 34 });
      doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 4, clientX: 119, clientY: 34 });
      doc.defaultView.dispatch('pointerup', { button: 0, pointerId: 4, clientX: 119, clientY: 34 });
      headerOrigin.dispatch('click', { button: 0, clientX: 119, clientY: 34 });
    });
    expect(getRackHeader().querySelector('rect')!.getAttribute('x')).toBe('64');
    expect(useTraces.getState().offsets['trace-1']).toEqual({});
    expect(getResetBtn().disabled).toBe(true);

    click(getRackHeader());
    expect(getRackHeader().textContent).toContain('▸ ');
    expect(getRackHeader().querySelector('rect')!.getAttribute('x')).toBe('54');

    const shutHeader = getRackHeader();
    act(() => {
      shutHeader.dispatch('pointerdown', { button: 0, pointerId: 5, clientX: 120, clientY: 34 });
      doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 5, clientX: 20, clientY: 34 });
      doc.defaultView.dispatch('pointerup', { button: 0, pointerId: 5, clientX: 20, clientY: 34 });
      shutHeader.dispatch('click', { button: 0, clientX: 20, clientY: 34 });
    });
    expect(getRackHeader().querySelector('rect')!.getAttribute('x')).toBe('4');
    expect(useTraces.getState().offsets['trace-1']?.[`${rack.id}@0`]).toEqual({ dx: -50, dy: 0 });

    click(getRackHeader());
    expect(getRackHeader().textContent).toContain('▾ ');
    expect(getRackHeader().querySelector('rect')!.getAttribute('x')).toBe('25');
    assertAllTraceGeometryInsideViewBox(getTraceSvg().serializeXml());

    const reopenedHeader = getRackHeader();
    act(() => {
      reopenedHeader.dispatch('pointerdown', { button: 0, pointerId: 6, clientX: 50, clientY: 34 });
      doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 6, clientX: 60, clientY: 34 });
      doc.defaultView.dispatch('pointerup', { button: 0, pointerId: 6, clientX: 60, clientY: 34 });
      reopenedHeader.dispatch('click', { button: 0, clientX: 60, clientY: 34 });
    });
    expect(getRackHeader().querySelector('rect')!.getAttribute('x')).toBe('35');
    expect(useTraces.getState().offsets['trace-1']?.[`${rack.id}@0`]).toEqual({ dx: -29, dy: 0 });

    const ctmSpy = vi.spyOn(getTraceSvg(), 'getScreenCTM').mockReturnValue(null);
    const fallbackHeader = getRackHeader();
    act(() => {
      fallbackHeader.dispatch('pointerdown', { button: 0, pointerId: 7, clientX: 60, clientY: 34 });
      doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 7, clientX: 70, clientY: 34 });
      doc.defaultView.dispatch('pointerup', { button: 0, pointerId: 7, clientX: 70, clientY: 34 });
    });
    ctmSpy.mockRestore();
    expect(useTraces.getState().offsets['trace-1']?.[`${rack.id}@0`]).toEqual({ dx: -19, dy: 0 });
  });

  it('keeps multi-lane brackets, multi-digit badges, open design groups, and vertically stacked cross-rack cables inside viewBox', () => {
    const frame = rackFrame({ id: 'net-42ru', units: 42 });
    const sw800 = device({
      id: 'sw-800',
      category: 'switch',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 64, speedGbps: 800, lanes: 8 })],
    });
    const lib = library({ devices: [sw800], racks: [frame] });

    const multiDesign = rackDesign({
      id: 'multi-rack',
      name: 'Leaf Rack',
      templateId: frame.id,
      placements: [
        newPlacement('sw1', sw800.id, 'SW1', { kind: 'rack', position: 40, face: 'front' }),
        newPlacement('sw2', sw800.id, 'SW2', { kind: 'rack', position: 36, face: 'front' }),
        newPlacement('sw3', sw800.id, 'SW3', { kind: 'rack', position: 32, face: 'front' }),
      ],
      cables: [
        ...Array.from({ length: 32 }, (_, i) => ({
          id: `dac-13-${i + 1}`,
          mediaId: 'dac-800g',
          route: 'left' as const,
          quantity: 1,
          from: [{ placementId: 'sw1', portRef: `osfp/${i + 1}` }],
          to: [{ placementId: 'sw3', portRef: `osfp/${i + 1}` }],
        })),
        ...Array.from({ length: 16 }, (_, i) => ({
          id: `aoc-13-${i + 33}`,
          mediaId: 'aoc-800g',
          route: 'left' as const,
          quantity: 1,
          from: [{ placementId: 'sw1', portRef: `osfp/${i + 33}` }],
          to: [{ placementId: 'sw3', portRef: `osfp/${i + 33}` }],
        })),
        ...Array.from({ length: 16 }, (_, i) => ({
          id: `dac-12-${i + 49}`,
          mediaId: 'dac-800g',
          route: 'left' as const,
          quantity: 1,
          from: [{ placementId: 'sw1', portRef: `osfp/${i + 49}` }],
          to: [{ placementId: 'sw2', portRef: `osfp/${i + 1}` }],
        })),
      ],
    });
    const groupableDesign: RackDesign = {
      ...multiDesign,
      crossRack: toggleCrossRack(multiDesign, [{ placementId: 'sw3', portRef: 'osfp/64', connector: 1 }], lib).crossRack,
    };

    const spineDesign = rackDesign({
      id: 'spine-rack',
      name: 'Spine Rack',
      templateId: frame.id,
      placements: [newPlacement('sp1', sw800.id, 'SP1', { kind: 'rack', position: 40, face: 'front' })],
    });
    const spineWithCross: RackDesign = {
      ...spineDesign,
      crossRack: toggleCrossRack(
        spineDesign,
        [
          { placementId: 'sp1', portRef: 'osfp/1', connector: 1 },
          { placementId: 'sp1', portRef: 'osfp/2', connector: 1 },
        ],
        lib,
      ).crossRack,
    };

    const designs: DesignLookup = (id) =>
      id === groupableDesign.id ? groupableDesign : id === spineWithCross.id ? spineWithCross : undefined;
    const row = addRowAfter(newLayout('dc', 'DC'));
    let layout = assignTiles(lib, designs, row.layout, [{ rowId: row.id, tile: 0 }], spineWithCross.id).layout;
    layout = assignTiles(
      lib,
      designs,
      layout,
      [
        { rowId: row.id, tile: 2 },
        { rowId: row.id, tile: 4 },
      ],
      groupableDesign.id,
    ).layout;

    const [spineRack, leafRack1, leafRack2] = layout.assignments;
    const x1 = planCrossCables(
      lib,
      designs,
      layout,
      [{ assignmentId: spineRack!.id, placementId: 'sp1', portRef: 'osfp/1', connector: 1 }],
      [{ assignmentId: leafRack1!.id, placementId: 'sw3', portRef: 'osfp/64', connector: 1 }],
      'aoc-800g',
    );
    const x2 = planCrossCables(
      lib,
      designs,
      layout,
      [{ assignmentId: spineRack!.id, placementId: 'sp1', portRef: 'osfp/2', connector: 1 }],
      [{ assignmentId: leafRack2!.id, placementId: 'sw3', portRef: 'osfp/64', connector: 1 }],
      'aoc-800g',
    );
    layout = {
      ...layout,
      crossCables: [
        ...x1.cables.map((c, idx) => ({ ...c, id: `xc1-${idx}` })),
        ...x2.cables.map((c, idx) => ({ ...c, id: `xc2-${idx}` })),
      ],
    };

    const traced = traceTopology(lib, designs, layout, { assignmentId: spineRack!.id });
    const trace: TopoTrace = { id: 'trace-group', name: `${spineRack!.label} → all`, layoutId: layout.id, a: { assignmentId: spineRack!.id }, ...traced };
    const groupKey = `design:${groupableDesign.id}@1`;
    const spineKey = `${spineRack!.id}@0`;
    expect(traceDrawing(lib, designs, layout, trace, new Set()).racks.find((r) => r.key === groupKey)?.racks).toBe(2);

    useTraces.getState().add(trace);
    useTraces.getState().setOffset(trace.id, groupKey, { dx: -800, dy: 120 });
    assertAllTraceGeometryInsideViewBox(
      renderToStaticMarkup(<TraceView lib={lib} designs={designs} layout={layout} trace={trace} initialCollapsed={new Set()} />),
    );

    const collapsedGroupSet = new Set([groupKey]);
    useTraces.getState().resetOffsets(trace.id);
    useTraces.getState().setOffset(trace.id, spineKey, { dx: -50, dy: 0 });
    expect(
      moveBlocks(traceDrawing(lib, designs, layout, trace, collapsedGroupSet), { [spineKey]: { dx: -50, dy: 0 } }).racks.find(
        (r) => r.key === spineKey,
      )?.x,
    ).toBe(TRACE_BOX_MIN_XY);

    useTraces.getState().setOffset(trace.id, groupKey, { dx: -800, dy: 160 });
    const stackedMoved = moveBlocks(traceDrawing(lib, designs, layout, trace, collapsedGroupSet), {
      [spineKey]: { dx: -50, dy: 0 },
      [groupKey]: { dx: -800, dy: 160 },
    });
    for (const line of layoutTraceLines(stackedMoved)) {
      expect(line.badge.rectX - 0.75).toBeGreaterThanOrEqual(TRACE_BOX_MIN_XY);
      for (const pt of line.pts) {
        expect(pt.x - 2.5).toBeGreaterThanOrEqual(TRACE_BOX_MIN_XY);
      }
    }
    assertAllTraceGeometryInsideViewBox(
      renderToStaticMarkup(<TraceView lib={lib} designs={designs} layout={layout} trace={trace} initialCollapsed={collapsedGroupSet} />),
    );
  });

  it('traces whole-rack and server-to-server Port: any runs interactively in LayoutModule and renders counts in TraceView', async () => {
    const frame = rackFrame({ id: 'net-48ru', units: 48 });
    const srv = device({
      id: 'gpu-srv',
      category: 'server',
      height: { units: 8, system: 'RU' },
      ports: [portGroup({ id: 'be', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const sw = device({
      id: 'sw-800',
      category: 'switch',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 40, speedGbps: 800, lanes: 8 })],
    });
    const lib = library({ devices: [srv, sw], racks: [frame] });

    const crossPorts = [33, 34, 35, 36];
    let computeRack = rackDesign({
      id: 'compute-rack',
      name: 'Compute Rack',
      templateId: frame.id,
      abbr: 'CMP',
      placements: [
        newPlacement('srv1', srv.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 9, face: 'front' }),
      ],
      cables: [
        {
          id: 'c-srv-sw-4',
          mediaId: 'dac-800g',
          from: [{ placementId: 'srv1', portRef: '' }],
          to: [{ placementId: 'sw1', portRef: '' }],
          route: 'left',
          quantity: 4,
        },
      ],
    });
    computeRack = {
      ...computeRack,
      crossRack: toggleCrossRack(
        computeRack,
        crossPorts.map((i) => ({ placementId: 'sw1', portRef: `osfp/${i}` })),
        lib,
      ).crossRack,
    };

    const designs: DesignLookup = (id) => (id === computeRack.id ? computeRack : undefined);
    const rowRes = addRowAfter(newLayout('hall-1', 'Hall 1'));
    const singleRackLayout = assignTiles(
      lib,
      designs,
      rowRes.layout,
      [
        { rowId: rowRes.id, tile: 0 },
        { rowId: rowRes.id, tile: 1 },
      ],
      computeRack.id,
    ).layout;
    const [r1, r2] = singleRackLayout.assignments;

    const soloRes = traceTopology(lib, designs, singleRackLayout, { assignmentId: r1!.id });
    const soloSvg = renderToStaticMarkup(
      <TraceView
        lib={lib}
        designs={designs}
        layout={singleRackLayout}
        trace={{ id: 'trace-solo', name: 'Row1-01 → all', layoutId: singleRackLayout.id, a: { assignmentId: r1!.id }, ...soloRes }}
      />,
    );
    expect(soloSvg).toContain('Row1-01 → all · 2 devices · 4 cables · 4 ports');
    expect(soloSvg).toContain('4 × 800G OSFP DAC · 4 ports');
    expect(soloSvg).toContain('A · SRV1');
    expect(soloSvg).toContain('A · SW1');

    const plannedCross = planCrossCables(
      lib,
      designs,
      singleRackLayout,
      crossPorts.map((i) => ({ assignmentId: r1!.id, placementId: 'sw1', portRef: `osfp/${i}` })),
      crossPorts.map((i) => ({ assignmentId: r2!.id, placementId: 'sw1', portRef: `osfp/${i}` })),
      'aoc-800g',
    );
    const cabledLayout: DcLayout = {
      ...singleRackLayout,
      crossCables: plannedCross.cables.map((c, i) => ({ id: `xc-${i + 1}`, ...c })),
    };

    const wholeSvg = renderToStaticMarkup(
      <TraceView
        lib={lib}
        designs={designs}
        layout={cabledLayout}
        trace={{
          id: 'trace-whole',
          name: 'C01-Row1-01 → all',
          layoutId: cabledLayout.id,
          a: { assignmentId: r1!.id },
          ...traceTopology(lib, designs, cabledLayout, { assignmentId: r1!.id }),
        }}
      />,
    );
    expect(wholeSvg).toContain('C01-Row1-01 → all · 4 devices · 12 cables · 12 ports');
    expect(wholeSvg).toContain('4 × 800G OSFP DAC · 4 ports<');
    expect(wholeSvg).toContain('4 × 800G OSFP AOC · 4 ports · cross-rack');

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { container } = await mountLayoutModule({
      project: project({ devices: [srv, sw], racks: [frame], rackDesigns: [computeRack], layouts: [cabledLayout] }),
      tab: 'layout',
      selected: { layout: cabledLayout.id },
    });

    clickButton(container, 'Tracing');
    selectRackTile(container, 'C01-Row1-01');
    clickButton(container, 'Set A = C01-Row1-01');
    clickButton(container, '⌖ Trace');
    expect(container.textContent).toContain('12 links traced.');
    expect(container.textContent).toContain('C01-Row1-01 → all · 4 devices · 12 cables · 12 ports');

    click(container.queryAll((el) => el.classList.contains('palette-item'))[0]!);
    selectRackTile(container, 'C01-Row1-02');
    clickButton(container, 'Set B = C01-Row1-02');

    const srv1PickButtons = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '☐ SRV1');
    expect(srv1PickButtons).toHaveLength(2);
    click(srv1PickButtons[0]!);
    click(srv1PickButtons[1]!);
    clickButton(container, '⌖ Trace');

    expect(container.textContent).not.toContain('No path from A to B.');
    expect(container.textContent).toContain('12 links traced.');
    expect(container.textContent).toContain('4 devices · 12 cables · 12 ports');
    expect(container.textContent).toContain('A · SRV1');
    expect(container.textContent).toContain('B · SRV1');
    expect(useTraces.getState().traces).toHaveLength(2);
    expect(errSpy).not.toHaveBeenCalled();
  });
});

describe('TraceView block header click jitter vs drag', () => {
  it('expands and collapses rack and design-group headers on 1-4px clicks without shifting blocks or enabling Reset layout', async () => {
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
    const view = await renderModule(
      async () => {
        const { LayoutModule } = await import('./layout-module');
        return <LayoutModule />;
      },
      {
        project: proj,
        tab: 'layout',
        selected: { layout: layout.id },
      },
    );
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

function parseRenderedPolylines(svg: string): { stroke: string; pts: [number, number][] }[] {
  const out: { stroke: string; pts: [number, number][] }[] = [];
  for (const m of svg.matchAll(/<polyline\b([^>]*)\/?>/g)) {
    const attrs = m[1] ?? '';
    const stroke = attrs.match(/\bstroke="([^"]+)"/)?.[1] ?? '';
    if (!stroke.startsWith('var(--lay-trace')) continue;
    const rawPts = attrs.match(/\bpoints="([^"]+)"/)?.[1] ?? '';
    const pts = rawPts
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((pair) => {
        const [x, y] = pair.split(',').map(Number);
        return [x!, y!] as [number, number];
      });
    out.push({ stroke, pts });
  }
  return out;
}

function parseRenderedBadges(svg: string): { text: string; box: BadgeBox }[] {
  const out: { text: string; box: BadgeBox }[] = [];
  for (const m of svg.matchAll(
    /<g><title>[^<]*<\/title><rect\b([^>]*?)(?:\/>|><\/rect>)<text[^>]*>([^<]+)<\/text><\/g>/g,
  )) {
    const attrs = m[1] ?? '';
    if (/\brx="([^"]+)"/.exec(attrs)?.[1] !== '7') continue;
    const x = Number(/\bx="([^"]+)"/.exec(attrs)?.[1]);
    const y = Number(/\by="([^"]+)"/.exec(attrs)?.[1]);
    const width = Number(/\bwidth="([^"]+)"/.exec(attrs)?.[1]);
    const height = Number(/\bheight="([^"]+)"/.exec(attrs)?.[1]);
    out.push({ box: { x, y, width, height }, text: m[2]! });
  }
  return out;
}

function assertNoOverlappingVerticalSegments(polylines: { stroke: string; pts: [number, number][] }[]): void {
  const verticals: { x: number; lo: number; hi: number }[] = [];
  for (const pl of polylines) {
    for (let i = 1; i < pl.pts.length; i++) {
      const [x0, y0] = pl.pts[i - 1]!;
      const [x1, y1] = pl.pts[i]!;
      if (Math.abs(x0 - x1) < 1e-6 && Math.abs(y0 - y1) > 1e-6) {
        verticals.push({ x: x0, lo: Math.min(y0, y1), hi: Math.max(y0, y1) });
      }
    }
  }
  for (let i = 0; i < verticals.length; i++) {
    for (let j = i + 1; j < verticals.length; j++) {
      const a = verticals[i]!;
      const b = verticals[j]!;
      const yOverlap = Math.min(a.hi, b.hi) - Math.max(a.lo, b.lo);
      if (yOverlap > 0) {
        expect(Math.abs(a.x - b.x)).toBeGreaterThanOrEqual(8);
      }
    }
  }
}

function assertNoOverlappingBadges(badges: { text: string; box: BadgeBox }[]): void {
  for (let i = 0; i < badges.length; i++) {
    for (let j = i + 1; j < badges.length; j++) {
      const a = badges[i]!.box;
      const b = badges[j]!.box;
      const overlapX = Math.min(a.x + a.width + 1.5, b.x + b.width + 1.5) - Math.max(a.x, b.x);
      const overlapY = Math.min(a.y + a.height + 1.5, b.y + b.height + 1.5) - Math.max(a.y, b.y);
      expect(
        overlapX <= 0 || overlapY <= 0,
        `Expected badges "${badges[i]!.text}" (${JSON.stringify(a)}) and "${badges[j]!.text}" (${JSON.stringify(b)}) not to overlap`,
      ).toBe(true);
    }
  }
}

function makeTraceUiDevices() {
  const gpuSrv = device({
    id: 'gpu-srv',
    category: 'server',
    height: { units: 1 },
    ports: [portGroup({ id: 'be', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8, breakoutModes: ['2x400G'] })],
  });
  const sw800 = device({
    id: 'sw-800',
    category: 'switch',
    height: { units: 2 },
    ports: [
      portGroup({ id: 'osfp', formFactor: 'OSFP', heatSink: 'IHS', count: 8, speedGbps: 800, lanes: 8 }),
      portGroup({ id: 'mgmt', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1 }),
    ],
  });
  const mgmtSw = device({
    id: 'mgmt-sw',
    category: 'switch',
    height: { units: 1 },
    ports: [
      portGroup({ id: 'copper', formFactor: 'RJ45', count: 8, speedGbps: 1, lanes: 1 }),
      portGroup({ id: 'uplink', formFactor: 'QSFP28', count: 4, speedGbps: 100, lanes: 4 }),
    ],
  });
  const fhMmc = device({
    id: 'fh-mmc',
    category: 'patch-panel',
    height: { units: 2 },
    ports: [
      portGroup({
        id: 'ft1',
        label: 'FT1',
        formFactor: 'MMC-16',
        count: 4,
        speedGbps: 0,
        lanes: 16,
        cableGender: 'male',
        passThrough: { rearId: 'rt1', rearLabel: 'RT1', rearCableGender: 'female' },
      }),
    ],
  });
  const fhMpo = device({
    id: 'fh-mpo',
    category: 'patch-panel',
    height: { units: 2 },
    ports: [
      portGroup({
        id: 'fc1',
        label: 'FC1',
        formFactor: 'MPO-8',
        count: 8,
        speedGbps: 0,
        lanes: 8,
        cableGender: 'female',
        passThrough: { rearId: 'rc1', rearLabel: 'RC1', rearCableGender: 'male' },
      }),
    ],
  });
  const netFrame = rackFrame({ id: 'net-48', units: 48 });
  return { gpuSrv, sw800, mgmtSw, fhMmc, fhMpo, netFrame };
}

describe('TraceView and interactive tracing', () => {
  it('traces shared-switch pass-through breakout interactively and toggles Hide pass-through in LayoutModule', async () => {
    const devs = makeTraceUiDevices();
    const computeRack = rackDesign({
      id: 'd-compute',
      name: 'Compute Rack',
      templateId: devs.netFrame.id,
      abbr: 'CMP',
      placements: [
        newPlacement('pp1', devs.fhMmc.id, 'PP1', { kind: 'rack', position: 45, face: 'front' }),
        {
          ...newPlacement('srv1', devs.gpuSrv.id, 'SRV1', { kind: 'rack', position: 10, face: 'front' }),
          groupSettings: { be: { mode: '1x800G', reach: 'DR4', opticId: 'osfp-800g-dr4' } },
        },
        {
          ...newPlacement('srv2', devs.gpuSrv.id, 'SRV2', { kind: 'rack', position: 12, face: 'front' }),
          groupSettings: { be: { mode: '1x800G', reach: 'DR4', opticId: 'osfp-800g-dr4' } },
        },
      ],
      crossRack: [{ placementId: 'pp1', portRef: 'rt1/1' }],
      cables: [
        {
          id: 'c-cmp-y',
          mediaId: 'mmc16-2xmpo8-y-smf',
          route: 'left',
          quantity: 1,
          from: [{ placementId: 'pp1', portRef: 'ft1/1' }],
          to: [
            { placementId: 'srv1', portRef: 'be/1' },
            { placementId: 'srv2', portRef: 'be/1' },
          ],
        },
      ],
    });
    const switchRack = rackDesign({
      id: 'd-switch',
      name: 'Switch Rack',
      templateId: devs.netFrame.id,
      abbr: 'SWR',
      placements: [
        newPlacement('pp1', devs.fhMmc.id, 'PP1', { kind: 'rack', position: 45, face: 'front' }),
        {
          ...newPlacement('sw1', devs.sw800.id, 'SW1', { kind: 'rack', position: 30, face: 'front' }),
          groupSettings: { osfp: { mode: '1x800G', reach: 'DR4', opticId: 'osfp-800g-dr4-ihs' } },
        },
      ],
      crossRack: [{ placementId: 'pp1', portRef: 'rt1/1' }],
      cables: [
        {
          id: 'c-sw-y',
          mediaId: 'mmc16-2xmpo8-y-smf',
          route: 'left',
          quantity: 1,
          from: [{ placementId: 'pp1', portRef: 'ft1/1' }],
          to: [
            { placementId: 'sw1', portRef: 'osfp/1' },
            { placementId: 'sw1', portRef: 'osfp/2' },
          ],
        },
      ],
    });

    const baseProj = project({
      devices: [devs.gpuSrv, devs.sw800, devs.fhMmc],
      racks: [devs.netFrame],
      rackDesigns: [computeRack, switchRack],
    });
    const lib = library(baseProj);
    const designs: DesignLookup = (id) =>
      id === computeRack.id ? computeRack : id === switchRack.id ? switchRack : undefined;
    const rowAdded = addRowAfter(newLayout('lay-1', 'Main DC'));
    let layout = assignTiles(lib, designs, rowAdded.layout, [{ rowId: rowAdded.id!, tile: 0 }], computeRack.id).layout;
    layout = assignTiles(lib, designs, layout, [{ rowId: rowAdded.id!, tile: 1 }], switchRack.id).layout;
    const [rCompute, rSwitch] = layout.assignments;
    layout = {
      ...layout,
      assignments: layout.assignments.map((a, idx) => ({ ...a, label: idx === 0 ? 'R01-01' : 'R01-02' })),
      crossCables: [
        {
          id: 'xc-mmc',
          mediaId: 'mmc-smf',
          from: [{ assignmentId: rCompute!.id, placementId: 'pp1', portRef: 'rt1/1' }],
          to: [{ assignmentId: rSwitch!.id, placementId: 'pp1', portRef: 'rt1/1' }],
        },
      ],
    };

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { container } = await renderModule(
      async () => {
        const { LayoutModule } = await import('./layout-module');
        return <LayoutModule />;
      },
      {
        project: { ...baseProj, layouts: [layout] },
        tab: 'layout',
        selected: { layout: layout.id },
      },
    );

    clickButton(container, 'Tracing');
    const c01 = layout.colos[0]!;
    const c01Plan = computeFloorPlan(c01);
    const rack0 = layout.assignments[0]!;
    const row0 = c01.rows.find((r) => r.id === rack0.rowId)!;
    const rowRect = c01Plan.rects.get(row0.id)!;
    const hitRect = container.queryAll((el) => el.getAttribute('data-row-hit') === row0.id)[0]!;
    const svg = hitRect.closest('svg')!;
    const { clientX, clientY } = planPointToClient(
      svg as unknown as SVGSVGElement,
      rowRect.x + rowRect.widthMm / 2,
      rowRect.y + (rack0.startTile + 0.5) * row0.tileWidthMm,
    );
    act(() => {
      hitRect.dispatch('pointerdown', { button: 0, clientX, clientY });
      svg.dispatch('pointerup', { button: 0, clientX, clientY });
    });

    clickButton(container, 'Set A = R01-01');
    clickButton(container, 'Set B = R01-01');

    const srv1HeaderBtns = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('SRV1'));
    const srv2HeaderBtns = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('SRV2'));
    expect(srv1HeaderBtns.length).toBeGreaterThanOrEqual(2);
    expect(srv2HeaderBtns.length).toBeGreaterThanOrEqual(2);
    click(srv1HeaderBtns[0]!);
    click(srv2HeaderBtns[1]!);
    clickButton(container, '⌖ Trace');

    expect(container.textContent).toContain('7 links traced.');
    expect(container.textContent).toContain('SW1');
    expect(container.textContent).toContain('5 devices · 3 cables · 5 ports');

    clickButton(container, 'Hide pass-through');
    expect(container.textContent).toContain('3 devices · 2 cables · 2 ports');
    expect(container.textContent).toContain('SW1');
    expect(errSpy).not.toHaveBeenCalled();

    const asymCmp = {
      ...computeRack,
      cables: [
        {
          id: 'c-asym',
          mediaId: 'mmc16-to-mpo8-smf',
          route: 'left' as const,
          quantity: 1,
          from: [{ placementId: 'pp1', portRef: 'ft1/1' }],
          to: [{ placementId: 'srv1', portRef: 'be/1' }],
        },
      ],
    };
    const asymLookup: DesignLookup = (id) => (id === asymCmp.id ? asymCmp : designs(id));
    const darkSw2 = traceTopology(lib, asymLookup, layout, {
      assignmentId: rSwitch!.id,
      ports: [{ placementId: 'sw1', portRef: 'osfp/2' }],
    });
    const darkSvg = renderToStaticMarkup(
      <TraceView
        lib={lib}
        designs={asymLookup}
        layout={layout}
        trace={{
          id: 't-dark',
          name: 'SW1 → all',
          layoutId: layout.id,
          a: { assignmentId: rSwitch!.id, ports: [{ placementId: 'sw1', portRef: 'osfp/2' }] },
          ...darkSw2,
        }}
      />,
    );
    expect(darkSvg).not.toContain('SRV1');
  });

  it('updates bracket lanes and badges live during pointer drag, exports clean SVG, and restores on Reset layout', async () => {
    const devs = makeTraceUiDevices();
    const baseProj = project({ devices: [devs.sw800], racks: [devs.netFrame] });
    const lib = library(baseProj);

    let leafDesign = rackDesign({
      id: 'leaf-rack',
      name: 'Leaf Rack',
      templateId: devs.netFrame.id,
      abbr: 'LR',
      placements: [newPlacement('sw-1', devs.sw800.id, 'SW1', { kind: 'rack', position: 20, face: 'front' })],
    });
    leafDesign = {
      ...leafDesign,
      crossRack: toggleCrossRack(
        leafDesign,
        [
          { placementId: 'sw-1', portRef: 'osfp/1' },
          { placementId: 'sw-1', portRef: 'osfp/2' },
          { placementId: 'sw-1', portRef: 'mgmt/1' },
        ],
        lib,
      ).crossRack,
    };
    const designs: DesignLookup = (id) => (id === leafDesign.id ? leafDesign : undefined);
    const row = addRowAfter(newLayout('dc-1', 'Campus DC'));
    let layout = assignTiles(
      lib,
      designs,
      row.layout,
      [
        { rowId: row.id!, tile: 0 },
        { rowId: row.id!, tile: 1 },
      ],
      leafDesign.id,
    ).layout;
    const [r1, r2] = layout.assignments;

    const osfpPlan = planCrossCables(
      lib,
      designs,
      layout,
      [
        { assignmentId: r1!.id, placementId: 'sw-1', portRef: 'osfp/1' },
        { assignmentId: r1!.id, placementId: 'sw-1', portRef: 'osfp/2' },
      ],
      [
        { assignmentId: r2!.id, placementId: 'sw-1', portRef: 'osfp/1' },
        { assignmentId: r2!.id, placementId: 'sw-1', portRef: 'osfp/2' },
      ],
      'dac-800g',
    );
    const mgmtPlan = planCrossCables(
      lib,
      designs,
      layout,
      [{ assignmentId: r1!.id, placementId: 'sw-1', portRef: 'mgmt/1' }],
      [{ assignmentId: r2!.id, placementId: 'sw-1', portRef: 'mgmt/1' }],
      'cat6a',
    );
    layout = {
      ...layout,
      crossCables: [
        ...osfpPlan.cables.map((c, idx) => ({ id: `xc-dac-${idx + 1}`, ...c })),
        ...mgmtPlan.cables.map((c, idx) => ({ id: `xc-cat6a-${idx + 1}`, ...c })),
      ],
    };

    const traced = traceTopology(lib, designs, layout, { assignmentId: r1!.id });
    const trace: TopoTrace = {
      id: 'trace-dual',
      name: `${r1!.label} → all`,
      layoutId: layout.id,
      a: { assignmentId: r1!.id },
      ...traced,
    };

    const sideBySideSvg = renderToStaticMarkup(
      <TraceView lib={lib} designs={designs} layout={layout} trace={trace} initialCollapsed={new Set()} />,
    );
    const sidePolylines = parseRenderedPolylines(sideBySideSvg);
    const sideBadges = parseRenderedBadges(sideBySideSvg);
    expect(sidePolylines).toHaveLength(2);
    expect(sideBadges.map((b) => b.text).sort()).toEqual(['1', '2']);
    assertNoOverlappingVerticalSegments(sidePolylines);
    assertNoOverlappingBadges(sideBadges);

    const exportedBlobs: Blob[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      if (obj instanceof Blob) exportedBlobs.push(obj);
      return 'blob:trace-drag-export';
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    const { doc, container } = await renderModule(
      async () => {
        const { LayoutModule } = await import('./layout-module');
        return <LayoutModule />;
      },
      {
        project: { ...baseProj, rackDesigns: [leafDesign], layouts: [layout] },
        tab: 'layout',
        selected: { layout: layout.id },
      },
    );

    const coloItem = container.queryAll(
      (el) => el.classList.contains('sidebar-subitem') && el.textContent.includes('C01'),
    )[0];
    if (coloItem) click(coloItem);
    clickButton(container, 'Tracing');
    act(() => {
      useTraces.getState().add(trace);
    });

    const getZoomLabel = () =>
      container.queryAll((el) => el.tagName === 'BUTTON' && el.classList.contains('zoom-level'))[0]?.textContent.trim();
    while (getZoomLabel() !== '100%') {
      clickButton(container, '+');
    }
    expect(getZoomLabel()).toBe('100%');

    const findRackHeader = (snippet: string) =>
      container.queryAll(
        (el) => el.tagName === 'g' && el.style.cursor === 'pointer' && el.textContent.includes(snippet),
      )[0]!;

    const hdr1 = findRackHeader('Leaf Rack · C01-Row1-01');
    act(() => {
      hdr1.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 80, clientY: 80 });
      doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 1, clientX: 130, clientY: 80 });
      doc.defaultView.dispatch('pointerup', { button: 0, pointerId: 1, clientX: 130, clientY: 80 });
    });

    const hdr2 = findRackHeader('Leaf Rack · C01-Row1-02');
    act(() => {
      hdr2.dispatch('pointerdown', { button: 0, pointerId: 2, clientX: 480, clientY: 80 });
      doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 2, clientX: 132, clientY: 191 });
    });

    const readLiveCanvasLinesAndBadges = () => {
      const traceSvg = container.queryAll(
        (el) => el.tagName === 'svg' && el.textContent.includes('Leaf Rack · C01-Row1-01'),
      )[0]!;
      const polylines = traceSvg
        .queryAll((el) => el.tagName === 'polyline' && (el.getAttribute('stroke') ?? '').startsWith('var(--lay-trace'))
        .map((el) => ({
          stroke: el.getAttribute('stroke')!,
          pts: (el.getAttribute('points') ?? '')
            .trim()
            .split(/\s+/)
            .map((pair) => pair.split(',').map(Number) as [number, number]),
        }));
      const badges = traceSvg
        .queryAll((el) => el.tagName === 'rect' && el.getAttribute('height') === '14' && el.getAttribute('rx') === '7')
        .map((rectEl) => ({
          text: rectEl.parentElement?.querySelector('text')?.textContent ?? '',
          box: {
            x: Number(rectEl.getAttribute('x')),
            y: Number(rectEl.getAttribute('y')),
            width: Number(rectEl.getAttribute('width')),
            height: 14,
          },
        }));
      return { polylines, badges };
    };

    const midDrag = readLiveCanvasLinesAndBadges();
    expect(midDrag.polylines).toHaveLength(2);
    expect(midDrag.polylines.map((p) => p.pts[1]![0])).toEqual([92, 82]);
    assertNoOverlappingVerticalSegments(midDrag.polylines);
    assertNoOverlappingBadges(midDrag.badges);

    act(() => {
      doc.defaultView.dispatch('pointerup', { button: 0, pointerId: 2, clientX: 132, clientY: 191 });
    });

    const committed = readLiveCanvasLinesAndBadges();
    expect(committed.polylines.map((p) => p.pts[1]![0])).toEqual([92, 82]);
    assertNoOverlappingVerticalSegments(committed.polylines);
    assertNoOverlappingBadges(committed.badges);

    clickButton(container, 'Export SVG');
    expect(exportedBlobs).toHaveLength(1);
    const exportedBadges = parseRenderedBadges(await exportedBlobs[0]!.text());
    expect(exportedBadges.map((b) => b.text).sort()).toEqual(['1', '2']);
    assertNoOverlappingBadges(exportedBadges);

    clickButton(container, '↺ Reset layout');
    const resetBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '↺ Reset layout')[0]!;
    expect(resetBtn.disabled).toBe(true);
    const afterReset = readLiveCanvasLinesAndBadges();
    expect(afterReset.polylines.map((p) => p.pts[1]![0]).sort((a, b) => a - b)).toEqual([358.5, 367.5]);
    assertNoOverlappingBadges(afterReset.badges);
  });

  it('traces whole-rack and single-device same-device hairpins in LayoutModule and keeps left-clamped SVG badges in bounds', async () => {
    const devs = makeTraceUiDevices();
    const baseProj = project({ devices: [devs.mgmtSw, devs.fhMpo], racks: [devs.netFrame] });
    const lib = library(baseProj);

    const design = rackDesign({
      id: 'new-rack-design',
      name: 'New rack design',
      templateId: devs.netFrame.id,
      placements: [
        newPlacement('sw1', devs.mgmtSw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('sw2', devs.mgmtSw.id, 'SW2', { kind: 'rack', position: 2, face: 'front' }),
        newPlacement('pp1', devs.fhMpo.id, 'PP1', { kind: 'rack', position: 40, face: 'front' }),
      ],
    });
    const c1 = planCable(lib, design, [{ placementId: 'sw2', portRef: 'copper/1' }], [{ placementId: 'sw1', portRef: 'copper/1' }], 'cat6a', 'left');
    const c2 = planCable(lib, design, [{ placementId: 'sw2', portRef: 'copper/2' }], [{ placementId: 'sw2', portRef: 'copper/3' }], 'cat6a', 'left');
    const c3 = planCable(lib, design, [{ placementId: 'pp1', portRef: 'fc1/1' }], [{ placementId: 'pp1', portRef: 'fc1/2' }], 'mpo8-smf', 'left');
    design.cables.push({ id: 'c1', ...c1.runs[0]! }, { id: 'c2', ...c2.runs[0]! }, { id: 'c3', ...c3.runs[0]! });

    const designs: DesignLookup = (id) => (id === design.id ? design : undefined);
    const row = addRowAfter(newLayout('dc-1', 'New DC layout'));
    const layout = assignTiles(lib, designs, row.layout, [{ rowId: row.id!, tile: 0 }], design.id).layout;

    const staticTrace = traceTopology(lib, designs, layout, { assignmentId: layout.assignments[0]!.id });
    const staticSvg = renderToStaticMarkup(
      <TraceView
        lib={lib}
        designs={designs}
        layout={layout}
        trace={{ id: 't-static', name: 'Static', layoutId: layout.id, a: { assignmentId: layout.assignments[0]!.id }, ...staticTrace }}
      />,
    );
    expect(staticSvg.match(/<polyline/g)!.length).toBe(3 * 3);

    const exportedBlobs: Blob[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      if (obj instanceof Blob) exportedBlobs.push(obj);
      return 'blob:same-device-trace-export';
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const { doc, container } = await renderModule(
      async () => {
        const { LayoutModule } = await import('./layout-module');
        return <LayoutModule />;
      },
      {
        project: { ...baseProj, rackDesigns: [design], layouts: [layout] },
        tab: 'layout',
        selected: { layout: layout.id },
      },
    );

    clickButton(container, 'Tracing');
    const getZoomLabel = () =>
      container.queryAll((el) => el.tagName === 'BUTTON' && el.classList.contains('zoom-level'))[0]?.textContent.trim();
    while (getZoomLabel() !== '100%') {
      clickButton(container, '+');
    }

    const tile = container.queryAll(
      (el) => el.tagName.toLowerCase() === 'text' && el.textContent === 'C01-Row1-01',
    )[0]!;
    const planSvg = tile.closest('svg')!;
    act(() => {
      tile.dispatch('pointerdown', { button: 0, clientX: 10, clientY: 10 });
      planSvg.dispatch('pointerup', { button: 0, clientX: 10, clientY: 10 });
    });
    clickButton(container, 'Set A = C01-Row1-01');
    clickButton(container, '⌖ Trace');

    expect(container.textContent).toContain('3 links traced.');
    expect(container.textContent).toContain('C01-Row1-01 → all · 3 devices · 3 cables · 3 ports');
    expect(container.textContent).toContain('Cat6A patch');
    expect(container.textContent).toContain('MPO-8F to MPO-8F SMF patch');
    expect(
      container.queryAll(
        (el) => el.tagName.toLowerCase() === 'polyline' && (el.getAttribute('stroke') ?? '').startsWith('var(--lay-trace'),
      ),
    ).toHaveLength(3);

    clickButton(container, '☐ PP1');
    expect(container.textContent).toContain('16 picked');
    clickButton(container, '⌖ Trace');

    expect(container.textContent).toContain('1 links traced.');
    expect(container.textContent).toContain('C01-Row1-01 · PP1 · 16p → all · 1 devices · 1 cables · 1 ports');
    expect(container.textContent).not.toContain('0 cables · 0 ports');
    expect(container.textContent).toContain('MPO-8F to MPO-8F SMF patch');

    const pp1Polylines = container.queryAll(
      (el) => el.tagName.toLowerCase() === 'polyline' && (el.getAttribute('stroke') ?? '').startsWith('var(--lay-trace'),
    );
    expect(pp1Polylines).toHaveLength(1);
    const pts = (pp1Polylines[0]!.getAttribute('points') ?? '')
      .trim()
      .split(/\s+/)
      .map((pair) => pair.split(',').map(Number) as [number, number]);
    expect(pts).toHaveLength(4);
    expect(pts[1]![0]).toBeLessThan(pts[0]![0] - 20);
    expect(pts[2]![1] - pts[1]![1]).toBe(24);
    expect(container.textContent).toContain('1 × MPO-8F to MPO-8F SMF patch (8F, Type B) · 1 port');

    while (getZoomLabel() !== '100%') {
      clickButton(container, '+');
    }
    const hdr = container.queryAll(
      (el) => el.tagName.toLowerCase() === 'g' && el.style.cursor === 'pointer' && el.textContent.includes('C01-Row1-01'),
    )[0]!;
    act(() => {
      hdr.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 120, clientY: 40 });
      doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 1, clientX: -200, clientY: 40 });
      doc.defaultView.dispatch('pointerup', { button: 0, pointerId: 1, clientX: -200, clientY: 40 });
    });

    clickButton(container, 'Export SVG');
    expect(exportedBlobs).toHaveLength(1);
    const exportedXml = await exportedBlobs[0]!.text();
    expect(exportedXml).toContain('C01-Row1-01 · PP1 · 16p → all · 1 devices · 1 cables · 1 ports');
    expect(exportedXml).toContain('MPO-8F to MPO-8F SMF patch');
    const badgeRectTag = [...exportedXml.matchAll(/<rect\b([^>]*?)\/>/g)].find((m) => /\brx="7"/.test(m[1]!));
    expect(badgeRectTag).toBeDefined();
    const exportedBadgeX = Number(/\bx="([^"]+)"/.exec(badgeRectTag![1]!)?.[1]);
    expect(exportedBadgeX - 0.75).toBeGreaterThanOrEqual(TRACE_BOX_MIN_XY);
    expect(errSpy).not.toHaveBeenCalled();
  });

  it('renders SVG polylines per cable type, updates relabeled rack titles, and renders dual-receptacle trace totals', () => {
    const sw400 = device({
      id: 'sw-400',
      category: 'switch',
      ports: [portGroup({ id: 'qsfpdd', formFactor: 'QSFP-DD', count: 4, speedGbps: 400, lanes: 8 })],
    });
    const sw800 = device({
      id: 'sw-800',
      category: 'switch',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8, breakoutModes: ['2x400G'] })],
    });
    const fh = device({
      id: 'fh-mmc',
      category: 'patch-panel',
      ports: [
        portGroup({
          id: 'fm1',
          label: 'FM1',
          formFactor: 'MMC-16',
          count: 4,
          speedGbps: 0,
          lanes: 16,
          cableGender: 'male',
          passThrough: { rearId: 'rm1', rearLabel: 'RM1', rearCableGender: 'female' },
        }),
      ],
    });
    const frame = rackFrame({ id: 'net-42', units: 42 });
    const lib = library({ devices: [sw400, sw800, fh], racks: [frame] });

    const d1 = rackDesign({
      id: 'd1',
      name: 'd1',
      templateId: frame.id,
      placements: [
        { ...newPlacement('sw', sw400.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }), portSettings: { 'qsfpdd/1': { reach: 'DR4' } } },
        newPlacement('sw2', sw400.id, 'SW2', { kind: 'rack', position: 3, face: 'front' }),
        newPlacement('fh', fh.id, 'FH1', { kind: 'rack', position: 40, face: 'front' }),
      ],
      crossRack: [{ placementId: 'fh', portRef: 'rm1/1', connector: 1 }],
      cables: [
        { id: 'c1', from: [{ placementId: 'fh', portRef: 'fm1/1', connector: 1 }], to: [{ placementId: 'sw', portRef: 'qsfpdd/1', connector: 1 }], route: 'left', mediaId: 'mmc16-to-mpo8-smf', quantity: 1 },
        { id: 'c2', from: [{ placementId: 'sw', portRef: 'qsfpdd/2' }], to: [{ placementId: 'sw2', portRef: 'qsfpdd/2' }], route: 'left', mediaId: 'dac-400g-qsfpdd', quantity: 1 },
      ],
    });
    const d3 = rackDesign({
      id: 'd3',
      name: 'd3',
      templateId: frame.id,
      placements: [
        { ...newPlacement('sw', sw400.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }), portSettings: { 'qsfpdd/1': { reach: 'DR4' } } },
        newPlacement('fh', fh.id, 'FH1', { kind: 'rack', position: 40, face: 'front' }),
      ],
      crossRack: [{ placementId: 'fh', portRef: 'rm1/1', connector: 1 }],
      cables: [
        { id: 'c1', from: [{ placementId: 'fh', portRef: 'fm1/1', connector: 1 }], to: [{ placementId: 'sw', portRef: 'qsfpdd/1', connector: 1 }], route: 'left', mediaId: 'mmc16-to-mpo8-smf', quantity: 1 },
      ],
    });
    const designs: DesignLookup = (id) => (id === 'd1' ? d1 : id === 'd3' ? d3 : undefined);
    const layout = {
      id: 'l',
      assignments: [
        { id: 'r1', rowId: 'x', startTile: 0, designId: 'd1', label: 'R1' },
        { id: 'r3', rowId: 'x', startTile: 2, designId: 'd3', label: 'R3' },
      ],
      crossCables: [{ id: 'xc', mediaId: 'mmc-smf', from: [{ assignmentId: 'r1', placementId: 'fh', portRef: 'rm1/1', connector: 1 }], to: [{ assignmentId: 'r3', placementId: 'fh', portRef: 'rm1/1', connector: 1 }] }],
    } as unknown as DcLayout;

    const r = traceTopology(lib, designs, layout, { assignmentId: 'r1' });
    const trace: TopoTrace = { id: 't', name: 'R1 → all', layoutId: 'l', a: { assignmentId: 'r1' }, ...r };
    const d = traceDrawing(lib, designs, layout, trace);
    const svg = renderToStaticMarkup(<TraceView lib={lib} designs={designs} layout={layout} trace={trace} />);
    expect(svg.match(/<polyline/g)!.length).toBe(d.edges.length * 3);
    const dacEdge = d.edges.find((e) => e.mediaId === 'dac-400g-qsfpdd')!;
    expect(svg).toContain(`1 × ${dacEdge.media}`);

    const layoutWithoutTrunk = {
      ...layout,
      assignments: layout.assignments.map((a) => (a.id === 'r1' ? { ...a, label: 'Core-01' } : a)),
      crossCables: [],
    } as unknown as DcLayout;
    const svgAfterRelabel = renderToStaticMarkup(<TraceView lib={lib} designs={designs} layout={layoutWithoutTrunk} trace={trace} />);
    expect(svgAfterRelabel).toContain('Core-01 → all ·');
    expect(svgAfterRelabel).not.toContain('R1 → all ·');

    const spine = rackDesign({
      id: 'spine-rack',
      name: 'Spine Rack',
      templateId: frame.id,
      placements: [
        { ...newPlacement('sw1', sw800.id, 'SW1', { kind: 'rack', position: 40, face: 'front' }), groupSettings: { osfp: { mode: '2x400G', reach: '2xDR4' } } },
        { ...newPlacement('sw2', sw800.id, 'SW2', { kind: 'rack', position: 38, face: 'front' }), groupSettings: { osfp: { mode: '2x400G', reach: '2xDR4' } } },
      ],
    });
    const inRackPlan = planCable(
      lib,
      spine,
      [{ placementId: 'sw1', portRef: 'osfp/1', connector: 1 }, { placementId: 'sw1', portRef: 'osfp/1', connector: 2 }],
      [{ placementId: 'sw2', portRef: 'osfp/1', connector: 1 }, { placementId: 'sw2', portRef: 'osfp/1', connector: 2 }],
      'mpo8-smf',
      'left',
    );
    inRackPlan.runs.forEach((run, idx) => spine.cables.push({ id: `ir-${idx + 1}`, ...run }));
    spine.crossRack = toggleCrossRack(
      spine,
      [{ placementId: 'sw1', portRef: 'osfp/2', connector: 1 }, { placementId: 'sw1', portRef: 'osfp/2', connector: 2 }],
      lib,
    ).crossRack;

    const row = addRowAfter(newLayout('dc-spine', 'DC Spine'));
    const baseSpineLayout: DcLayout = {
      ...row.layout,
      assignments: [
        { id: 'r1', rowId: row.id!, startTile: 0, designId: 'spine-rack', label: 'Row1-01' },
        { id: 'r2', rowId: row.id!, startTile: 1, designId: 'spine-rack', label: 'Row1-02' },
      ],
    };
    const spineLookup: DesignLookup = (id) => (id === 'spine-rack' ? spine : undefined);
    const xPlan = planCrossCables(
      lib,
      spineLookup,
      baseSpineLayout,
      [{ assignmentId: 'r1', placementId: 'sw1', portRef: 'osfp/2', connector: 1 }, { assignmentId: 'r1', placementId: 'sw1', portRef: 'osfp/2', connector: 2 }],
      [{ assignmentId: 'r2', placementId: 'sw1', portRef: 'osfp/2', connector: 1 }, { assignmentId: 'r2', placementId: 'sw1', portRef: 'osfp/2', connector: 2 }],
      'mpo8-smf',
    );
    const spineLayout: DcLayout = {
      ...baseSpineLayout,
      crossCables: xPlan.cables.map((c, idx) => ({ id: `xc-${idx + 1}`, ...c })),
    };
    const full = traceTopology(lib, spineLookup, spineLayout, { assignmentId: 'r1' });
    const spineTrace: TopoTrace = { id: 'trace-spine', name: 'Row1-01 → all', layoutId: spineLayout.id, a: { assignmentId: 'r1' }, ...full };
    const dualSvg = renderToStaticMarkup(
      <TraceView lib={lib} designs={spineLookup} layout={spineLayout} trace={spineTrace} initialCollapsed={new Set()} />,
    );
    expect(dualSvg).toContain('Row1-01 → all · 4 devices · 6 cables · 6 ports');
    expect(dualSvg).toContain('2 × MPO-8F to MPO-8F SMF patch (8F, Type B) · 2 ports · cross-rack');
    expect(dualSvg).toContain('2 × MPO-8F to MPO-8F SMF patch (8F, Type B) · 2 ports<');
  });

  it('fits long device names, placement labels, and rack headers inside trace boxes on screen and in Export SVG', async () => {
    const decodeXml = (s: string) =>
      s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#x27;/g, "'");
    const assertBoxLabelsFit = (svgMarkup: string) => {
      const boxGroups = [
        ...svgMarkup.matchAll(
          /<g\b[^>]*>(?:<title>[^<]*<\/title>)?<rect\b([^>]*?)(?:\/>|><\/rect>)((?:<text\b[\s\S]*?<\/text>)+)<\/g>/g,
        ),
      ];
      let checkedTexts = 0;
      for (const m of boxGroups) {
        const rectAttrs = m[1]!;
        const rectX = Number(/\bx="(-?\d+(?:\.\d+)?)"/.exec(rectAttrs)?.[1] ?? NaN);
        const rectW = Number(/\bwidth="(\d+(?:\.\d+)?)"/.exec(rectAttrs)?.[1] ?? NaN);
        const rectH = Number(/\bheight="(\d+(?:\.\d+)?)"/.exec(rectAttrs)?.[1] ?? NaN);
        if (rectH < TRACE_GEOM.rackHead) continue;
        for (const tm of m[2]!.matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/g)) {
          const textAttrs = tm[1]!;
          const textX = Number(/\bx="(-?\d+(?:\.\d+)?)"/.exec(textAttrs)?.[1] ?? NaN);
          const bold = Number(/\bfont-weight="(\d+)"/.exec(textAttrs)?.[1] ?? '400') >= 600;
          const visible = decodeXml(tm[2]!.replace(/<title>[\s\S]*?<\/title>/g, '').replace(/<[^>]+>/g, ''));
          expect(textX + estimateTraceTextWidth(visible, 12, bold), `Label "${visible}" overflows rectW=${rectW}`).toBeLessThanOrEqual(
            rectX + rectW,
          );
          checkedTexts += 1;
        }
      }
      expect(checkedTexts).toBeGreaterThan(0);
    };

    const longSwitch = device({
      id: 'acme-leaf',
      name: 'Acme Leaf Switch 64x800G OSFP Rev B Model',
      category: 'switch',
      height: { units: 1 },
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const wideGlyphSwitch = device({
      id: 'wide-sw',
      name: 'WWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWW',
      category: 'switch',
      height: { units: 1 },
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const shortSwitch = device({
      id: 'short-sw',
      name: 'Short 1RU Switch',
      category: 'switch',
      height: { units: 1 },
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const frame = rackFrame({ id: 'rf-fit', units: 42 });
    const lib = library({ devices: [longSwitch, wideGlyphSwitch, shortSwitch], racks: [frame] });
    const design = rackDesign({
      id: 'd-fit',
      name: 'High-Density Liquid-Cooled Compute Rack',
      templateId: frame.id,
      placements: [
        newPlacement('sw1', longSwitch.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('sw2', wideGlyphSwitch.id, 'CORE-SPINE-FABRIC-SWITCH-01-EAST', { kind: 'rack', position: 2, face: 'front' }),
        newPlacement('sw3', shortSwitch.id, 'SW3', { kind: 'rack', position: 3, face: 'front' }),
      ],
      cables: [
        {
          id: 'c1',
          mediaId: 'dac-800g',
          route: 'left',
          quantity: 1,
          from: [{ placementId: 'sw1', portRef: 'osfp/1' }],
          to: [{ placementId: 'sw2', portRef: 'osfp/1' }],
        },
        {
          id: 'c2',
          mediaId: 'dac-800g',
          route: 'left',
          quantity: 1,
          from: [{ placementId: 'sw1', portRef: 'osfp/2' }],
          to: [{ placementId: 'sw3', portRef: 'osfp/1' }],
        },
      ],
    });
    const row = addRowAfter(newLayout('l-fit', 'DC Fit'));
    const layout: DcLayout = {
      ...row.layout,
      assignments: [{ id: 'r1', rowId: row.id!, startTile: 0, designId: design.id, label: 'C01-Row1-01' }],
    };
    const designs: DesignLookup = (id) => (id === design.id ? design : undefined);
    const traced = traceTopology(lib, designs, layout, { assignmentId: 'r1' });
    const trace: TopoTrace = { id: 't-fit', name: 'C01-Row1-01 → all', layoutId: layout.id, a: { assignmentId: 'r1' }, ...traced };

    const svg = renderToStaticMarkup(
      <TraceView lib={lib} designs={designs} layout={layout} trace={trace} initialCollapsed={new Set()} />,
    );
    assertBoxLabelsFit(svg);
    expect(svg).not.toContain('Acme Leaf Switch 64x800G OSFP R…');
    expect(svg).toContain('<title>Acme Leaf Switch 64x800G OSFP Rev B Model</title>');
    expect(svg).toContain('>Short 1RU Switch<title>Short 1RU Switch</title>');
    expect(svg).toContain('<title>A · CORE-SPINE-FABRIC-SWITCH-01-EAST</title>');
    expect(svg).toContain('<title>High-Density Liquid-Cooled Compute Rack · C01-Row1-01</title>');

    const view = await mountLayoutModule({
      project: project({
        devices: [longSwitch, wideGlyphSwitch, shortSwitch],
        racks: [frame],
        rackDesigns: [design],
        layouts: [layout],
      }),
      tab: 'layout',
    });
    const coloItem = view.container.queryAll(
      (el) => el.classList.contains('sidebar-subitem') && el.textContent.includes('C01'),
    )[0]!;
    click(coloItem);
    clickButton(view.container, 'Tracing');
    act(() => {
      useTraces.getState().add(trace);
    });

    const exportedBlobs: Blob[] = [];
    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      if (obj instanceof Blob) exportedBlobs.push(obj);
      return 'blob:trace-fit-export';
    });
    const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    try {
      clickButton(view.container, 'Export SVG');
      expect(exportedBlobs).toHaveLength(1);
      const exportedXml = await exportedBlobs[0]!.text();
      expect(exportedXml).not.toContain('Acme Leaf Switch 64x800G OSFP R…');
      expect(exportedXml).toContain('<title>Acme Leaf Switch 64x800G OSFP Rev B Model</title>');
      assertBoxLabelsFit(exportedXml);
    } finally {
      createUrlSpy.mockRestore();
      revokeUrlSpy.mockRestore();
    }
  });
});
