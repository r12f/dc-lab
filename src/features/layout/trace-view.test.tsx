import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { toggleCrossRack } from '../../domain/design/cross-rack';
import { newPlacement } from '../../domain/design/placement';
import type { RackDesign } from '../../domain/design/types';
import { assignTiles } from '../../domain/layout/assign';
import { planCrossCables } from '../../domain/layout/cross-cables';
import { newLayout } from '../../domain/layout/factory';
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
import { FakeElement, type FakeNode } from '../../test/dom';
import { cleanup, click, clickButton, renderModule } from '../../test/ui';
import { LayoutModule } from './layout-module';
import { TraceView } from './trace-view';

function escapeXmlAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeXmlText(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const SVG_ATTRS = [
  'xmlns',
  'x',
  'y',
  'width',
  'height',
  'viewBox',
  'font-size',
  'font-family',
  'font-weight',
  'fill',
  'stroke',
  'stroke-width',
  'stroke-dasharray',
  'pointer-events',
  'data-export',
  'points',
  'rx',
  'x1',
  'y1',
  'x2',
  'y2',
  'transform',
  'text-anchor',
  'opacity',
];

function serializeSvgElement(el: FakeElement): string {
  const attrs: string[] = [];
  for (const name of SVG_ATTRS) {
    const v = el.getAttribute(name);
    if (v !== null) attrs.push(` ${name}="${escapeXmlAttr(v)}"`);
  }
  if (!el.childNodes.length) return `<${el.tagName}${attrs.join('')}/>`;
  const inner = el.childNodes
    .map((c: FakeNode) =>
      c instanceof FakeElement ? serializeSvgElement(c) : c.nodeType === 3 ? escapeXmlText(c.textContent) : '',
    )
    .join('');
  return `<${el.tagName}${attrs.join('')}>${inner}</${el.tagName}>`;
}

function cloneSvgElement(el: FakeElement): FakeElement {
  const doc = el.ownerDocument;
  const isSvg = el.tagName === el.tagName.toLowerCase();
  const copy = doc.createElementNS(isSvg ? 'http://www.w3.org/2000/svg' : '', el.tagName);
  for (const name of [...SVG_ATTRS, 'class', 'style']) {
    const v = el.getAttribute(name);
    if (v !== null) copy.setAttribute(name, v);
  }
  for (const child of el.childNodes) {
    if (child instanceof FakeElement) copy.appendChild(cloneSvgElement(child));
    else if (child.nodeType === 3) copy.appendChild(doc.createTextNode(child.textContent));
  }
  return copy;
}

let restoreSvgExport: (() => void) | null = null;

function installSvgExportSupport(): void {
  const g = globalThis as Record<string, unknown>;
  const prevGetComputedStyle = g.getComputedStyle;
  const prevXmlSerializer = g.XMLSerializer;

  const proto = FakeElement.prototype as FakeElement & {
    cloneNode?: (deep?: boolean) => FakeElement;
    viewBox?: { baseVal: { x: number; y: number; width: number; height: number } };
    remove?: () => void;
  };
  const prevClone = proto.cloneNode;
  const prevRemove = proto.remove;
  const prevViewBoxDesc = Object.getOwnPropertyDescriptor(proto, 'viewBox');

  proto.cloneNode = function cloneNode(this: FakeElement, deep = false): FakeElement {
    const isSvg = this.tagName === this.tagName.toLowerCase();
    return deep
      ? cloneSvgElement(this)
      : this.ownerDocument.createElementNS(isSvg ? 'http://www.w3.org/2000/svg' : '', this.tagName);
  };
  proto.remove = function remove(this: FakeElement): void {
    this.parentNode?.removeChild(this);
  };
  Object.defineProperty(proto, 'viewBox', {
    configurable: true,
    get(this: FakeElement) {
      const raw = this.getAttribute('viewBox') ?? '0 0 0 0';
      const [x = 0, y = 0, width = 0, height = 0] = raw.trim().split(/\s+/).map(Number);
      return { baseVal: { x, y, width, height } };
    },
  });

  g.getComputedStyle = () => ({
    fontFamily: 'Inter, sans-serif',
    getPropertyValue: () => '#111827',
  });
  g.XMLSerializer = class {
    serializeToString(node: FakeElement): string {
      return serializeSvgElement(node);
    }
  };

  restoreSvgExport = () => {
    if (prevGetComputedStyle === undefined) delete g.getComputedStyle;
    else g.getComputedStyle = prevGetComputedStyle;
    if (prevXmlSerializer === undefined) delete g.XMLSerializer;
    else g.XMLSerializer = prevXmlSerializer;
    if (prevClone === undefined) delete proto.cloneNode;
    else proto.cloneNode = prevClone;
    if (prevRemove === undefined) delete proto.remove;
    else proto.remove = prevRemove;
    if (prevViewBoxDesc === undefined) delete (proto as unknown as Record<string, unknown>).viewBox;
    else Object.defineProperty(proto, 'viewBox', prevViewBoxDesc);
  };
}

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

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useTraces.getState().clear();
  useTraces.getState().setHidePass(false);
  restoreSvgExport?.();
  restoreSvgExport = null;
});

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

    const { doc, container } = await renderModule(<LayoutModule />, {
      project: project({ devices: [sw100], racks: [frame], rackDesigns: [design], layouts: [layout] }),
      tab: 'layout',
      selected: { layout: layout.id },
    });
    installSvgExportSupport();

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

    const { doc, container } = await renderModule(<LayoutModule />, {
      project: project({ devices: [sw800], racks: [frame], rackDesigns: [design], layouts: [layout] }),
      tab: 'layout',
      selected: { layout: layout.id },
    });
    installSvgExportSupport();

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

    const beforeXml = serializeSvgElement(getTraceSvg());
    assertAllTraceGeometryInsideViewBox(beforeXml);
    expect(getRackHeader().querySelector('rect')!.getAttribute('x')).toBe('64');
    expect(beforeXml).toContain('points="74,68 52,68 52,126 74,126"');
    expect(beforeXml).toContain('x="44.4" y="90" width="15.2" height="14"');

    const header0 = getRackHeader();
    act(() => {
      header0.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 150, clientY: 34 });
      doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 1, clientX: 80, clientY: 34 });
    });

    const midDragXml = serializeSvgElement(getTraceSvg());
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
    assertAllTraceGeometryInsideViewBox(serializeSvgElement(getTraceSvg()));

    const reopenedHeader = getRackHeader();
    act(() => {
      reopenedHeader.dispatch('pointerdown', { button: 0, pointerId: 6, clientX: 50, clientY: 34 });
      doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 6, clientX: 60, clientY: 34 });
      doc.defaultView.dispatch('pointerup', { button: 0, pointerId: 6, clientX: 60, clientY: 34 });
      reopenedHeader.dispatch('click', { button: 0, clientX: 60, clientY: 34 });
    });
    expect(getRackHeader().querySelector('rect')!.getAttribute('x')).toBe('35');
    expect(useTraces.getState().offsets['trace-1']?.[`${rack.id}@0`]).toEqual({ dx: -29, dy: 0 });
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
    const { container } = await renderModule(<LayoutModule />, {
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
