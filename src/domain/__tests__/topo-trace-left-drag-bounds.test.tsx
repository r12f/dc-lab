import { act } from 'react';
import { emptyProjectWithTestDevices } from './catalog-fixture';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { toggleCrossRack } from '../design/cross-rack';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import type { RackDesign } from '../design/types';
import { assignTiles } from '../layout/assign';
import { planCrossCables } from '../layout/cross-cables';
import { newLayout } from '../layout/factory';
import { addRowAfter } from '../layout/insert';
import type { DesignLookup } from '../layout/tiles';
import {
  layoutTraceLines,
  moveBlocks,
  TRACE_BOX_MIN_XY,
  traceDrawing,
  traceTopology,
  type TopoTrace,
} from '../layout/topo-trace';
import { Library } from '../library/library';
import { TraceView } from '../../features/layout/trace-view';
import { useTraces } from '../../state/traces';
import { FakeElement, FakeNode, installFakeDom, restoreFakeDomGlobals } from './layout-pointer-test-dom';

function escapeXmlAttr(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeXmlText(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function serializeFakeElement(el: FakeElement): string {
  const attrs: string[] = [];
  for (const name of [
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
  ]) {
    const v = el.getAttribute(name);
    if (v !== null) attrs.push(` ${name}="${escapeXmlAttr(v)}"`);
  }
  if (!el.childNodes.length) return `<${el.tagName}${attrs.join('')}/>`;
  const inner = el.childNodes
    .map((c: FakeNode) =>
      c instanceof FakeElement ? serializeFakeElement(c) : c.nodeType === 3 ? escapeXmlText(c.textContent) : '',
    )
    .join('');
  return `<${el.tagName}${attrs.join('')}>${inner}</${el.tagName}>`;
}

function cloneFakeElement(el: FakeElement): FakeElement {
  const doc = el.ownerDocument;
  const isSvg = el.tagName === el.tagName.toLowerCase();
  const copy = doc.createElementNS(isSvg ? 'http://www.w3.org/2000/svg' : '', el.tagName);
  for (const name of [
    'xmlns',
    'width',
    'height',
    'viewBox',
    'class',
    'style',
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
    'x',
    'y',
    'rx',
    'x1',
    'y1',
    'x2',
    'y2',
    'transform',
    'text-anchor',
    'opacity',
  ]) {
    const v = el.getAttribute(name);
    if (v !== null) copy.setAttribute(name, v);
  }
  for (const child of el.childNodes) {
    if (child instanceof FakeElement) copy.appendChild(cloneFakeElement(child));
    else if (child.nodeType === 3) copy.appendChild(doc.createTextNode(child.textContent));
  }
  return copy;
}

function patchExportSvgSupport(): () => void {
  const g = globalThis as Record<string, unknown>;
  const prevGetComputedStyle = g.getComputedStyle;
  const prevXmlSerializer = g.XMLSerializer;

  const proto = FakeElement.prototype as FakeElement & {
    cloneNode?: (deep?: boolean) => FakeElement;
    querySelectorAll?: (sel: string) => FakeElement[];
    viewBox?: { baseVal: { x: number; y: number; width: number; height: number } };
    remove?: () => void;
  };
  const prevClone = proto.cloneNode;
  const prevQsa = proto.querySelectorAll;
  const prevRemove = proto.remove;
  const prevViewBoxDesc = Object.getOwnPropertyDescriptor(proto, 'viewBox');

  proto.cloneNode = function cloneNode(this: FakeElement, deep = false): FakeElement {
    const isSvg = this.tagName === this.tagName.toLowerCase();
    return deep ? cloneFakeElement(this) : this.ownerDocument.createElementNS(isSvg ? 'http://www.w3.org/2000/svg' : '', this.tagName);
  };
  proto.querySelectorAll = function querySelectorAll(this: FakeElement, sel: string): FakeElement[] {
    return this.queryAll((el) => el.matchesSelector(sel));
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
      return serializeFakeElement(node);
    }
  };

  return () => {
    if (prevGetComputedStyle === undefined) delete g.getComputedStyle;
    else g.getComputedStyle = prevGetComputedStyle;
    if (prevXmlSerializer === undefined) delete g.XMLSerializer;
    else g.XMLSerializer = prevXmlSerializer;

    if (prevClone === undefined) delete proto.cloneNode;
    else proto.cloneNode = prevClone;
    if (prevQsa === undefined) delete proto.querySelectorAll;
    else proto.querySelectorAll = prevQsa;
    if (prevRemove === undefined) delete proto.remove;
    else proto.remove = prevRemove;
    if (prevViewBoxDesc === undefined) delete (proto as unknown as Record<string, unknown>).viewBox;
    else Object.defineProperty(proto, 'viewBox', prevViewBoxDesc);
  };
}

function assertAllTraceGeometryInsideViewBox(svgMarkup: string): {
  vbX: number;
  vbY: number;
  vbW: number;
  vbH: number;
} {
  const vbMatch = /viewBox="(-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?) (\d+(?:\.\d+)?) (\d+(?:\.\d+)?)"/.exec(svgMarkup);
  expect(vbMatch, 'Expected <svg viewBox="x y w h">').toBeTruthy();
  const vbX = Number(vbMatch![1]);
  const vbY = Number(vbMatch![2]);
  const vbW = Number(vbMatch![3]);
  const vbH = Number(vbMatch![4]);

  // Every `<rect>` (including cable-count badge pills and strokes) must sit inside `viewBox`.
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
    // Non-backdrop rects in the diagram area (`y >= 0`) keep at least `TRACE_BOX_MIN_XY` left clearance from `vbX = 0`.
    if (y >= 0 && !(x === 0 && w === vbW)) {
      expect(x - halfStroke).toBeGreaterThanOrEqual(TRACE_BOX_MIN_XY);
    }
  }

  // Every `<polyline>` vertex (including stroke casing) must sit inside `viewBox` with `>= TRACE_BOX_MIN_XY` left clearance.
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

  return { vbX, vbY, vbW, vbH };
}

let unmountActiveRoot: (() => void) | null = null;
let restoreExportSupport: (() => void) | null = null;
let resetAppStore: (() => void) | null = null;

afterEach(() => {
  if (unmountActiveRoot) {
    act(() => {
      unmountActiveRoot?.();
    });
    unmountActiveRoot = null;
  }
  useTraces.getState().clear();
  useTraces.getState().setHidePass(false);
  resetAppStore?.();
  resetAppStore = null;
  restoreExportSupport?.();
  restoreExportSupport = null;
  restoreFakeDomGlobals();
});

describe('DC Layout Topo tracing left-boundary clamping for bracket cable lines and count badges', () => {
  it('keeps left-side bracket cable trunks and count badges inside layout.canvas.viewport and Export SVG when dragging to the left stop or unfolding after collapsing', async () => {
    const { doc, container } = installFakeDom();
    restoreExportSupport = patchExportSvgSupport();

    const [{ createRoot }, { useAppStore }, { LayoutModule }] = await Promise.all([
      import('react-dom/client'),
      import('../../state/store'),
      import('../../features/layout/layout-module'),
    ]);

    const prevApp = useAppStore.getState();
    resetAppStore = () =>
      useAppStore.setState({
        project: prevApp.project,
        selected: prevApp.selected,
        file: prevApp.file,
        savedProject: prevApp.savedProject,
        past: prevApp.past,
        future: prevApp.future,
      });

    // Exact repro fixture: Leaf Rack with SW1 + SW2 (`64x800G OSFP Switch (2PSU)`) joined on `osfp/1` by 1 `800G OSFP DAC`.
    const lib = new Library(BUILTIN_CATALOG, emptyProjectWithTestDevices());
    const design = newDesign('leaf-rack', 'Acme Leaf Rack', 'network-42ru-600');
    design.placements.push(
      newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 40, face: 'front' }),
      newPlacement('sw2', 'switch-64x800g-osfp', 'SW2', { kind: 'rack', position: 38, face: 'front' }),
    );
    design.cables.push({
      id: 'c1',
      mediaId: 'dac-800g',
      route: 'left',
      quantity: 1,
      from: [{ placementId: 'sw1', portRef: 'osfp/1' }],
      to: [{ placementId: 'sw2', portRef: 'osfp/1' }],
    });

    const designs: DesignLookup = (id) => (id === design.id ? design : undefined);
    const row = addRowAfter(newLayout('dc-layout', 'New DC layout'));
    const layout = assignTiles(lib, designs, row.layout, [{ rowId: row.id!, tile: 0 }], design.id).layout;
    const rack = layout.assignments[0]!;
    expect(rack.label).toBe('C01-Row1-01');

    useAppStore.getState().setProject({
      ...emptyProjectWithTestDevices(),
      rackDesigns: [design],
      layouts: [layout],
    });
    useAppStore.getState().setTab('layout');
    useAppStore.getState().select('layout', layout.id);

    const root = createRoot(container as unknown as Element);
    unmountActiveRoot = () => root.unmount();

    const exportedBlobs: Blob[] = [];
    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      if (obj instanceof Blob) exportedBlobs.push(obj);
      return 'blob:trace-export';
    });
    const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    try {
      act(() => {
        root.render(<LayoutModule />);
      });

      const clickBtn = (label: string) => {
        const btn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === label)[0];
        expect(btn, `Expected button "${label}"`).toBeDefined();
        expect(btn!.disabled).toBe(false);
        btn!.click();
      };

      // Open colo C01, switch to Tracing, select C01-Row1-01, set Side A, and click Trace.
      act(() => {
        const coloItem = container.queryAll(
          (el) => el.classList.contains('sidebar-subitem') && el.textContent.includes('C01'),
        )[0];
        if (coloItem) coloItem.click();
      });
      act(() => {
        clickBtn('Tracing');
      });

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

      // Reset zoom to 100% so 1 viewport pixel = 1 SVG unit, matching the 70px drag in the repro.
      while (
        container.queryAll((el) => el.tagName === 'BUTTON' && el.classList.contains('zoom-level'))[0]?.textContent.trim() !==
        '100%'
      ) {
        const zoomBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.classList.contains('zoom-level'))[0];
        if (!zoomBtn) break;
        act(() => {
          zoomBtn.click();
        });
        break;
      }

      const getTraceSvg = (): FakeElement =>
        container.queryAll((el) => el.tagName.toLowerCase() === 'svg' && (el.getAttribute('viewBox') ?? '').startsWith('0 -'))[0]!;
      const getRackHeader = (): FakeElement =>
        container.queryAll(
          (el) =>
            el.tagName === 'g' &&
            el.style.cursor === 'pointer' &&
            el.textContent.includes('Acme Leaf Rack · C01-Row1-01'),
        )[0]!;
      const getResetBtn = (): FakeElement =>
        container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '↺ Reset layout')[0]!;

      // 1. Verify initial unmoved coordinates match baseline (`x = 64`, trunk at `52`, badge at `44.4`).
      const beforeXml = serializeFakeElement(getTraceSvg());
      assertAllTraceGeometryInsideViewBox(beforeXml);
      expect(getRackHeader().querySelector('rect')!.getAttribute('x')).toBe('64');
      expect(beforeXml).toContain('points="74,68 52,68 52,126 74,126"');
      expect(beforeXml).toContain('x="44.4" y="90" width="15.2" height="14"');

      // 2. Drag `▾ Acme Leaf Rack · C01-Row1-01` 70px left (`clientX: 150 -> 80`) to the left boundary.
      const header0 = getRackHeader();
      act(() => {
        header0.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 150, clientY: 34 });
        doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 1, clientX: 80, clientY: 34 });
      });

      // Mid-drag: rack clamps at `x = 25` (`dx = -39`), keeping trunk at `x = 13` and badge `"1"` at `x = 5.4` inside viewBox!
      const midDragXml = serializeFakeElement(getTraceSvg());
      assertAllTraceGeometryInsideViewBox(midDragXml);
      expect(getRackHeader().querySelector('rect')!.getAttribute('x')).toBe('25');
      expect(midDragXml).toContain('points="35,68 13,68 13,126 35,126"');
      expect(midDragXml).toContain('x="5.4" y="90" width="15.2" height="14"');

      act(() => {
        doc.defaultView.dispatch('pointerup', { button: 0, pointerId: 1, clientX: 80, clientY: 34 });
        header0.dispatch('click', { button: 0, clientX: 80, clientY: 34 });
      });

      // Post-release: stays unfolded at `x = 25` with clamped `dx = -39` (not `-60`), and Export SVG keeps full bracket & badge.
      expect(getRackHeader().textContent).toContain('▾ ');
      expect(getRackHeader().querySelector('rect')!.getAttribute('x')).toBe('25');
      expect(useTraces.getState().offsets['trace-1']?.[`${rack.id}@0`]).toEqual({ dx: -39, dy: 0 });
      expect(getResetBtn().disabled).toBe(false);

      act(() => {
        clickBtn('Export SVG');
      });
      expect(exportedBlobs).toHaveLength(1);
      const exportedAfterLeftDrag = await exportedBlobs[0]!.text();
      assertAllTraceGeometryInsideViewBox(exportedAfterLeftDrag);
      expect(exportedAfterLeftDrag).toContain('points="35,68 13,68 13,126 35,126"');
      expect(exportedAfterLeftDrag).toContain('x="5.4" y="90" width="15.2" height="14"');

      // 3. Dragging further left against the stop leaves offsets unchanged; dragging +15px right moves immediately to `x = 40`.
      const headerAtStop = getRackHeader();
      act(() => {
        headerAtStop.dispatch('pointerdown', { button: 0, pointerId: 2, clientX: 80, clientY: 34 });
        doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 2, clientX: 10, clientY: 34 });
        doc.defaultView.dispatch('pointerup', { button: 0, pointerId: 2, clientX: 10, clientY: 34 });
        headerAtStop.dispatch('click', { button: 0, clientX: 10, clientY: 34 });
      });
      expect(useTraces.getState().offsets['trace-1']?.[`${rack.id}@0`]).toEqual({ dx: -39, dy: 0 });

      const headerForRightDrag = getRackHeader();
      act(() => {
        headerForRightDrag.dispatch('pointerdown', { button: 0, pointerId: 3, clientX: 80, clientY: 34 });
        doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 3, clientX: 95, clientY: 34 });
        doc.defaultView.dispatch('pointerup', { button: 0, pointerId: 3, clientX: 95, clientY: 34 });
        headerForRightDrag.dispatch('click', { button: 0, clientX: 95, clientY: 34 });
      });
      expect(getRackHeader().querySelector('rect')!.getAttribute('x')).toBe('40');
      expect(useTraces.getState().offsets['trace-1']?.[`${rack.id}@0`]).toEqual({ dx: -24, dy: 0 });

      // Drag back +24px to original `x = 64` -> prunes zero offset and disables `↺ Reset layout`.
      const headerToOrigin = getRackHeader();
      act(() => {
        headerToOrigin.dispatch('pointerdown', { button: 0, pointerId: 4, clientX: 95, clientY: 34 });
        doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 4, clientX: 119, clientY: 34 });
        doc.defaultView.dispatch('pointerup', { button: 0, pointerId: 4, clientX: 119, clientY: 34 });
        headerToOrigin.dispatch('click', { button: 0, clientX: 119, clientY: 34 });
      });
      expect(getRackHeader().querySelector('rect')!.getAttribute('x')).toBe('64');
      expect(useTraces.getState().offsets['trace-1']).toEqual({});
      expect(getResetBtn().disabled).toBe(true);

      // 4. Collapse (`▾` -> `▸`), drag collapsed block to `x = 4` (`dx = -50`), then click `▸` to unfold:
      //    unfolded rack immediately shifts out to `x = 25` so its bracket trunk & badge never clip, and drags right with 0 dead-zone!
      act(() => {
        getRackHeader().click();
      });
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

      act(() => {
        getRackHeader().click();
      });
      expect(getRackHeader().textContent).toContain('▾ ');
      expect(getRackHeader().querySelector('rect')!.getAttribute('x')).toBe('25');
      assertAllTraceGeometryInsideViewBox(serializeFakeElement(getTraceSvg()));

      const reopenedHeader = getRackHeader();
      act(() => {
        reopenedHeader.dispatch('pointerdown', { button: 0, pointerId: 6, clientX: 50, clientY: 34 });
        doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 6, clientX: 60, clientY: 34 });
        doc.defaultView.dispatch('pointerup', { button: 0, pointerId: 6, clientX: 60, clientY: 34 });
        reopenedHeader.dispatch('click', { button: 0, clientX: 60, clientY: 34 });
      });
      expect(getRackHeader().querySelector('rect')!.getAttribute('x')).toBe('35');
      expect(useTraces.getState().offsets['trace-1']?.[`${rack.id}@0`]).toEqual({ dx: -29, dy: 0 });
    } finally {
      createUrlSpy.mockRestore();
      revokeUrlSpy.mockRestore();
    }
  });

  it('keeps multi-lane brackets, multi-digit cable badges, open design groups, and vertically aligned cross-rack cables inside viewBox', () => {
    const lib = new Library(BUILTIN_CATALOG, emptyProjectWithTestDevices());

    // 1. Multi-lane + multi-digit badge (64 cables across overlapping lanes) on a single rack AND inside an open design group.
    const multiDesign = newDesign('multi-rack', 'Leaf Rack', 'network-42ru-600');
    multiDesign.placements.push(
      newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 40, face: 'front' }),
      newPlacement('sw2', 'switch-64x800g-osfp', 'SW2', { kind: 'rack', position: 36, face: 'front' }),
      newPlacement('sw3', 'switch-64x800g-osfp', 'SW3', { kind: 'rack', position: 32, face: 'front' }),
    );
    // 32 DAC + 16 AOC cables between SW1 and SW3 (2 parallel lanes + 2-digit badges), plus 16 DAC cables between SW1 and SW2 (3rd lane).
    for (let p = 1; p <= 32; p++) {
      multiDesign.cables.push({
        id: `dac-13-${p}`,
        mediaId: 'dac-800g',
        route: 'left',
        quantity: 1,
        from: [{ placementId: 'sw1', portRef: `osfp/${p}` }],
        to: [{ placementId: 'sw3', portRef: `osfp/${p}` }],
      });
    }
    for (let p = 33; p <= 48; p++) {
      multiDesign.cables.push({
        id: `aoc-13-${p}`,
        mediaId: 'aoc-800g',
        route: 'left',
        quantity: 1,
        from: [{ placementId: 'sw1', portRef: `osfp/${p}` }],
        to: [{ placementId: 'sw3', portRef: `osfp/${p}` }],
      });
    }
    for (let p = 49; p <= 64; p++) {
      multiDesign.cables.push({
        id: `dac-12-${p}`,
        mediaId: 'dac-800g',
        route: 'left',
        quantity: 1,
        from: [{ placementId: 'sw1', portRef: `osfp/${p}` }],
        to: [{ placementId: 'sw2', portRef: `osfp/${p - 48}` }],
      });
    }

    // Also expose `sw3` osfp/64 for cross-rack cabling so a second rack of the same design joins into a 2-rack design group.
    const crossMarked = toggleCrossRack(multiDesign, [{ placementId: 'sw3', portRef: 'osfp/64', connector: 1 }], lib);
    const groupableDesign: RackDesign = { ...multiDesign, crossRack: crossMarked.crossRack };

    const spineDesign = newDesign('spine-rack', 'Spine Rack', 'network-42ru-600');
    spineDesign.placements.push(
      newPlacement('sp1', 'switch-64x800g-osfp', 'SP1', { kind: 'rack', position: 40, face: 'front' }),
    );
    const spineMarked = toggleCrossRack(
      spineDesign,
      [
        { placementId: 'sp1', portRef: 'osfp/1', connector: 1 },
        { placementId: 'sp1', portRef: 'osfp/2', connector: 1 },
      ],
      lib,
    );
    const spineWithCross: RackDesign = { ...spineDesign, crossRack: spineMarked.crossRack };

    const designs: DesignLookup = (id) =>
      id === groupableDesign.id ? groupableDesign : id === spineWithCross.id ? spineWithCross : undefined;

    const row = addRowAfter(newLayout('dc', 'DC'));
    let layout = assignTiles(
      lib,
      designs,
      row.layout,
      [{ rowId: row.id!, tile: 0 }],
      spineWithCross.id,
    ).layout;
    layout = assignTiles(
      lib,
      designs,
      layout,
      [
        { rowId: row.id!, tile: 2 },
        { rowId: row.id!, tile: 4 },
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
    const trace: TopoTrace = {
      id: 'trace-group',
      name: `${spineRack!.label} → all`,
      layoutId: layout.id,
      a: { assignmentId: spineRack!.id },
      ...traced,
    };

    // Unfold everything so the `2x Leaf Rack` open design group has 3 bracket lanes and 2-digit badges (`32`, `16`).
    const openBase = traceDrawing(lib, designs, layout, trace, new Set());
    const groupKey = `design:${groupableDesign.id}@1`;
    const spineKey = `${spineRack!.id}@0`;
    expect(openBase.racks.find((r) => r.key === groupKey)?.racks).toBe(2);

    // Drag the open design group far left (`dx = -800`) past the left border:
    useTraces.getState().clear();
    useTraces.getState().add(trace);
    useTraces.getState().setOffset(trace.id, groupKey, { dx: -800, dy: 120 });
    const groupMovedSvg = renderToStaticMarkup(
      <TraceView lib={lib} designs={designs} layout={layout} trace={trace} initialCollapsed={new Set()} />,
    );
    assertAllTraceGeometryInsideViewBox(groupMovedSvg);

    // 2. Vertically aligned cross-rack cabling in BOTH drag orders:
    //    Order A: Spine rack (`col 0`, no internal lanes) dragged to `x = 4` (`dx = -50`) first, then `2x Leaf Rack` (`col 1`, collapsed)
    //    dragged left under Spine rack (`dx = -800, dy = 160`) so the cross-rack cable flips from right-elbow to left-bracket!
    const collapsedGroupSet = new Set([groupKey]);
    useTraces.getState().resetOffsets(trace.id);
    useTraces.getState().setOffset(trace.id, spineKey, { dx: -50, dy: 0 });
    const spineOnlyMoved = moveBlocks(traceDrawing(lib, designs, layout, trace, collapsedGroupSet), {
      [spineKey]: { dx: -50, dy: 0 },
    });
    // Before `col 1` moves left, Spine has no bracket so it clamps at `x = 4`.
    expect(spineOnlyMoved.racks.find((r) => r.key === spineKey)?.x).toBe(TRACE_BOX_MIN_XY);

    // Once `col 1` moves into vertical alignment (`q.x < p.x + p.w + 24`), the cross-rack cable becomes a left bracket
    // and both blocks keep full bracket + badge clearance (`>= 4`) inside `viewBox`!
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
    const stackedSvg = renderToStaticMarkup(
      <TraceView lib={lib} designs={designs} layout={layout} trace={trace} initialCollapsed={collapsedGroupSet} />,
    );
    assertAllTraceGeometryInsideViewBox(stackedSvg);
  });
});
