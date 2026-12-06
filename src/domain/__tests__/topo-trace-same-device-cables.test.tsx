import { act } from 'react';
import { emptyProjectWithTestDevices } from './catalog-fixture';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { planCable } from '../design/cable-assign';
import { toggleCrossRack } from '../design/cross-rack';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { assignTiles } from '../layout/assign';
import { planCrossCables } from '../layout/cross-cables';
import { newLayout } from '../layout/factory';
import { addRowAfter } from '../layout/insert';
import type { DesignLookup } from '../layout/tiles';
import {
  layoutTraceHeader,
  layoutTraceLines,
  moveBlocks,
  TRACE_BOX_MIN_XY,
  traceDisplayName,
  traceDrawing,
  traceTopology,
  type TopoTrace,
} from '../layout/topo-trace';
import { Library } from '../library/library';
import { newCable } from '../optics/factory';
import type { CableMedia } from '../optics/types';
import { TraceView } from '../../features/layout/trace-view';
import { FakeElement, FakeNode, installFakeDom, restoreFakeDomGlobals } from './layout-pointer-test-dom';

interface BadgeBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

let cleanupFn: (() => void | Promise<void>) | undefined;

afterEach(async () => {
  if (cleanupFn) {
    const fn = cleanupFn;
    cleanupFn = undefined;
    await fn();
  }
  restoreFakeDomGlobals();
});

function patchExportSvgSupport(): () => void {
  const g = globalThis as Record<string, unknown>;
  const prevGetComputedStyle = g.getComputedStyle;
  const prevXmlSerializer = g.XMLSerializer;

  const escAttr = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const escText = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const attrNames = [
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
  ];

  const serializeEl = (el: FakeElement): string => {
    const attrs: string[] = [];
    for (const name of attrNames) {
      const v = el.getAttribute(name);
      if (v !== null) attrs.push(` ${name}="${escAttr(v)}"`);
    }
    if (!el.childNodes.length) return `<${el.tagName}${attrs.join('')}/>`;
    const inner = el.childNodes
      .map((c: FakeNode) =>
        c instanceof FakeElement ? serializeEl(c) : c.nodeType === 3 ? escText(c.textContent) : '',
      )
      .join('');
    return `<${el.tagName}${attrs.join('')}>${inner}</${el.tagName}>`;
  };

  const cloneEl = (el: FakeElement): FakeElement => {
    const doc = el.ownerDocument;
    const isSvg = el.tagName === el.tagName.toLowerCase();
    const copy = doc.createElementNS(isSvg ? 'http://www.w3.org/2000/svg' : '', el.tagName);
    for (const name of attrNames) {
      const v = el.getAttribute(name);
      if (v !== null) copy.setAttribute(name, v);
    }
    for (const child of el.childNodes) {
      if (child instanceof FakeElement) copy.appendChild(cloneEl(child));
      else if (child.nodeType === 3) copy.appendChild(doc.createTextNode(child.textContent));
    }
    return copy;
  };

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
  const prevClientHeightDesc = Object.getOwnPropertyDescriptor(proto, 'clientHeight');
  const prevScrollTopDesc = Object.getOwnPropertyDescriptor(proto, 'scrollTop');
  const prevScrollLeftDesc = Object.getOwnPropertyDescriptor(proto, 'scrollLeft');

  Object.defineProperty(proto, 'clientHeight', { configurable: true, get: () => 800 });
  Object.defineProperty(proto, 'scrollTop', { configurable: true, value: 0, writable: true });
  Object.defineProperty(proto, 'scrollLeft', { configurable: true, value: 0, writable: true });

  proto.cloneNode = function cloneNode(this: FakeElement, deep = false): FakeElement {
    const isSvg = this.tagName === this.tagName.toLowerCase();
    return deep ? cloneEl(this) : this.ownerDocument.createElementNS(isSvg ? 'http://www.w3.org/2000/svg' : '', this.tagName);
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
      return serializeEl(node);
    }
  };

  return () => {
    if (prevGetComputedStyle === undefined) delete g.getComputedStyle;
    else g.getComputedStyle = prevGetComputedStyle;
    if (prevXmlSerializer === undefined) delete g.XMLSerializer;
    else g.XMLSerializer = prevXmlSerializer;
    const mutableProto = FakeElement.prototype as {
      cloneNode?: (deep?: boolean) => FakeElement;
      querySelectorAll?: (sel: string) => FakeElement[];
      remove?: () => void;
      viewBox?: unknown;
      clientHeight?: unknown;
      scrollTop?: unknown;
      scrollLeft?: unknown;
    };
    if (prevClone === undefined) delete mutableProto.cloneNode;
    else mutableProto.cloneNode = prevClone;
    if (prevQsa === undefined) delete mutableProto.querySelectorAll;
    else mutableProto.querySelectorAll = prevQsa;
    if (prevRemove === undefined) delete mutableProto.remove;
    else mutableProto.remove = prevRemove;
    if (prevViewBoxDesc === undefined) delete mutableProto.viewBox;
    else Object.defineProperty(mutableProto, 'viewBox', prevViewBoxDesc);
    if (prevClientHeightDesc === undefined) delete mutableProto.clientHeight;
    else Object.defineProperty(mutableProto, 'clientHeight', prevClientHeightDesc);
    if (prevScrollTopDesc === undefined) delete mutableProto.scrollTop;
    else Object.defineProperty(mutableProto, 'scrollTop', prevScrollTopDesc);
    if (prevScrollLeftDesc === undefined) delete mutableProto.scrollLeft;
    else Object.defineProperty(mutableProto, 'scrollLeft', prevScrollLeftDesc);
  };
}

function assertNoOverlappingVerticalSegments(polylines: { pts: { x: number; y: number }[] }[]): void {
  const verticals: { x: number; lo: number; hi: number }[] = [];
  for (const pl of polylines) {
    for (let i = 1; i < pl.pts.length; i++) {
      const p0 = pl.pts[i - 1]!;
      const p1 = pl.pts[i]!;
      if (Math.abs(p0.x - p1.x) < 1e-6 && Math.abs(p0.y - p1.y) > 1e-6) {
        verticals.push({ x: p0.x, lo: Math.min(p0.y, p1.y), hi: Math.max(p0.y, p1.y) });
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

function assertLinesNeverCrossSelfLoop(lines: ReturnType<typeof layoutTraceLines>): void {
  for (let i = 0; i < lines.length; i++) {
    const self = lines[i]!;
    if (self.e.a !== self.e.b) continue;
    const trunkX = self.pts[1]!.x;
    const yLo = Math.min(self.pts[1]!.y, self.pts[2]!.y);
    const yHi = Math.max(self.pts[1]!.y, self.pts[2]!.y);
    for (let j = 0; j < lines.length; j++) {
      if (i === j) continue;
      const other = lines[j]!;
      for (let s = 1; s < other.pts.length; s++) {
        const p0 = other.pts[s - 1]!;
        const p1 = other.pts[s]!;
        if (Math.abs(p0.y - p1.y) < 1e-6) {
          const xLo = Math.min(p0.x, p1.x);
          const xHi = Math.max(p0.x, p1.x);
          if (xLo < trunkX && trunkX < xHi) {
            expect(p0.y < yLo || p0.y > yHi).toBe(true);
          }
        }
      }
    }
  }
}

function buildSameDeviceReproFixture() {
  const lib = new Library(BUILTIN_CATALOG, emptyProjectWithTestDevices());
  const design = newDesign('new-rack-design', 'New rack design', 'network-42ru-600');
  design.placements.push(
    newPlacement('sw1', 'switch-48x1g-4x100g-mgmt', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
    newPlacement('sw2', 'switch-48x1g-4x100g-mgmt', 'SW2', { kind: 'rack', position: 2, face: 'front' }),
    newPlacement('pp1', 'fiber-housing-2ru-144xmpo8', 'PP1', { kind: 'rack', position: 40, face: 'front' }),
  );

  const c1 = planCable(
    lib,
    design,
    [{ placementId: 'sw2', portRef: 'copper/1' }],
    [{ placementId: 'sw1', portRef: 'copper/1' }],
    'cat6a',
    'left',
  );
  const c2 = planCable(
    lib,
    design,
    [{ placementId: 'sw2', portRef: 'copper/2' }],
    [{ placementId: 'sw2', portRef: 'copper/3' }],
    'cat6a',
    'left',
  );
  const c3 = planCable(
    lib,
    design,
    [{ placementId: 'pp1', portRef: 'fc1/1' }],
    [{ placementId: 'pp1', portRef: 'fc1/2' }],
    'mpo8-smf',
    'left',
  );
  expect(c1.error).toBeUndefined();
  expect(c2.error).toBeUndefined();
  expect(c3.error).toBeUndefined();
  design.cables.push(
    { id: 'c1', ...c1.runs[0]! },
    { id: 'c2', ...c2.runs[0]! },
    { id: 'c3', ...c3.runs[0]! },
  );

  const designs: DesignLookup = (id) => (id === design.id ? design : undefined);
  const row = addRowAfter(newLayout('dc-1', 'New DC layout'));
  const layout = assignTiles(lib, designs, row.layout, [{ rowId: row.id!, tile: 0 }], design.id).layout;
  const rack = layout.assignments[0]!;
  expect(rack.label).toBe('C01-Row1-01');
  return { lib, design, designs, layout, rack };
}

describe('DC Layout Topo tracing same-device loopback and hairpin cables', () => {
  it('draws same-device switch loopbacks and housing hairpins, counts their cables/ports, and lists their media in the legend on whole-rack and single-device traces', async () => {
    const { lib, design, designs, layout, rack } = buildSameDeviceReproFixture();

    // 1. Whole-rack trace (`C01-Row1-01 -> all`): 3 links, 3 devices, 3 cables, 3 ports, 2 media types, 3 bracket lines.
    const rAll = traceTopology(lib, designs, layout, { assignmentId: rack.id });
    expect(rAll.links).toHaveLength(3);
    const tAll: TopoTrace = {
      id: 'trace-all',
      name: traceDisplayName(lib, designs, layout, { name: '', a: { assignmentId: rack.id } }),
      layoutId: layout.id,
      a: { assignmentId: rack.id },
      ...rAll,
    };
    const dAll = traceDrawing(lib, designs, layout, tAll, new Set());
    expect(dAll).toMatchObject({
      totalDevices: 3,
      totalCables: 3,
      totalPorts: 3,
      mediaIds: ['cat6a', 'mpo8-smf'],
    });
    expect(dAll.edges).toHaveLength(3);
    expect(
      dAll.edges.map((e) => ({ a: e.a, b: e.b, mediaId: e.mediaId, cables: e.cables, count: e.count })),
    ).toEqual([
      { a: `${rack.id}#pp1`, b: `${rack.id}#pp1`, mediaId: 'mpo8-smf', cables: 1, count: 1 },
      { a: `${rack.id}#sw1`, b: `${rack.id}#sw2`, mediaId: 'cat6a', cables: 1, count: 1 },
      { a: `${rack.id}#sw2`, b: `${rack.id}#sw2`, mediaId: 'cat6a', cables: 1, count: 1 },
    ]);

    const linesAll = layoutTraceLines(dAll);
    expect(linesAll).toHaveLength(3);
    for (const ln of linesAll) {
      expect(Math.abs(ln.pts[2]!.y - ln.pts[1]!.y)).toBeGreaterThanOrEqual(18);
      expect(ln.pts[1]!.x).toBeLessThan(ln.pts[0]!.x - 20);
      expect(ln.badge.rectX).toBeGreaterThanOrEqual(TRACE_BOX_MIN_XY);
    }
    assertNoOverlappingVerticalSegments(linesAll);
    assertLinesNeverCrossSelfLoop(linesAll);
    assertNoOverlappingBadges(
      linesAll.map((l) => ({
        text: l.badge.text,
        box: { x: l.badge.rectX, y: l.badge.rectY, width: l.badge.width, height: l.badge.height },
      })),
    );

    const headerAll = layoutTraceHeader(lib, dAll, tAll.name);
    expect(headerAll.summaryText).toBe('C01-Row1-01 → all · 3 devices · 3 cables · 3 ports');
    expect(headerAll.legend.map((x) => x.fullLabel)).toEqual([
      'Cat6A patch',
      'MPO-8F to MPO-8F SMF patch (8F, Type B)',
    ]);

    // Folding the rack block drops internal lines (including self-loops) while keeping header/legend totals intact.
    const dAllShut = traceDrawing(lib, designs, layout, tAll, new Set([`${rack.id}@0`]));
    expect(dAllShut.edges).toEqual([]);
    expect(dAllShut).toMatchObject({
      totalDevices: 3,
      totalCables: 3,
      totalPorts: 3,
      mediaIds: ['cat6a', 'mpo8-smf'],
    });

    // 2. Interactive `LayoutModule` end-to-end repro (Steps 5 & 6 + Export SVG + left-drag stop):
    const { doc, container } = installFakeDom();
    const restoreExport = patchExportSvgSupport();
    const [{ createRoot }, { useAppStore }, { useTraces }, { LayoutModule }] = await Promise.all([
      import('react-dom/client'),
      import('../../state/store'),
      import('../../state/traces'),
      import('../../features/layout/layout-module'),
    ]);

    const prevApp = useAppStore.getState();
    const exportedBlobs: Blob[] = [];
    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      if (obj instanceof Blob) exportedBlobs.push(obj);
      return 'blob:same-device-trace-export';
    });
    const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const root = createRoot(container as unknown as Element);
    cleanupFn = () => {
      act(() => {
        root.unmount();
      });
      createUrlSpy.mockRestore();
      revokeUrlSpy.mockRestore();
      errSpy.mockRestore();
      restoreExport();
      useTraces.getState().clear();
      useAppStore.setState({
        project: prevApp.project,
        selected: prevApp.selected,
        file: prevApp.file,
        savedProject: prevApp.savedProject,
        past: prevApp.past,
        future: prevApp.future,
      });
    };

    useTraces.getState().clear();
    useAppStore.getState().setProject({
      ...emptyProjectWithTestDevices(),
      rackDesigns: [design],
      layouts: [layout],
    });
    useAppStore.getState().setTab('layout');
    useAppStore.getState().select('layout', layout.id);

    act(() => {
      root.render(<LayoutModule />);
    });

    const clickBtn = (label: string) => {
      const btn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === label)[0];
      expect(btn, `Expected button "${label}"`).toBeDefined();
      expect(btn!.disabled).toBe(false);
      btn!.click();
    };

    act(() => {
      clickBtn('Tracing');
    });

    const getZoomLabel = () =>
      container.queryAll((el) => el.tagName === 'BUTTON' && el.classList.contains('zoom-level'))[0]?.textContent.trim();
    while (getZoomLabel() !== '100%') {
      act(() => {
        clickBtn('+');
      });
    }

    const tile = container.queryAll(
      (el) => el.tagName.toLowerCase() === 'text' && el.textContent === 'C01-Row1-01',
    )[0]!;
    expect(tile).toBeDefined();
    const planSvg = tile.closest('svg')!;
    act(() => {
      tile.dispatch('pointerdown', { button: 0, clientX: 10, clientY: 10 });
      planSvg.dispatch('pointerup', { button: 0, clientX: 10, clientY: 10 });
    });
    act(() => {
      clickBtn('Set A = C01-Row1-01');
    });
    act(() => {
      clickBtn('⌖ Trace');
    });

    expect(container.textContent).toContain('3 links traced.');
    expect(container.textContent).toContain('C01-Row1-01 → all · 3 devices · 3 cables · 3 ports');
    expect(container.textContent).toContain('Cat6A patch');
    expect(container.textContent).toContain('MPO-8F to MPO-8F SMF patch');
    const wholeRackPolylines = container.queryAll(
      (el) => el.tagName.toLowerCase() === 'polyline' && (el.getAttribute('stroke') ?? '').startsWith('var(--lay-trace'),
    );
    expect(wholeRackPolylines).toHaveLength(3);

    // Step 6: Click `☐ PP1` (`288 picked`) under A side and click `⌖ Trace`.
    act(() => {
      clickBtn('☐ PP1');
    });
    expect(container.textContent).toContain('288 picked');
    act(() => {
      clickBtn('⌖ Trace');
    });

    expect(container.textContent).toContain('1 links traced.');
    expect(container.textContent).toContain('C01-Row1-01 · PP1 · 288p → all · 1 devices · 1 cables · 1 ports');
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

    // Drag the single-device rack to the left wall and Export SVG: bracket and badge stay inside `x >= 4`.
    while (getZoomLabel() !== '100%') {
      act(() => {
        clickBtn('+');
      });
    }
    const hdr = container.queryAll(
      (el) => el.tagName.toLowerCase() === 'g' && el.style.cursor === 'pointer' && el.textContent.includes('C01-Row1-01'),
    )[0]!;
    act(() => {
      hdr.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 120, clientY: 40 });
      doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 1, clientX: -200, clientY: 40 });
      doc.defaultView.dispatch('pointerup', { button: 0, pointerId: 1, clientX: -200, clientY: 40 });
    });

    act(() => {
      clickBtn('Export SVG');
    });
    expect(exportedBlobs).toHaveLength(1);
    const exportedXml = await exportedBlobs[0]!.text();
    expect(exportedXml).toContain('C01-Row1-01 · PP1 · 288p → all · 1 devices · 1 cables · 1 ports');
    expect(exportedXml).toContain('MPO-8F to MPO-8F SMF patch');
    const badgeRectMatch = /<rect[^>]*rx="7"[^>]*x="([^"]+)"/.exec(exportedXml);
    // Match `x="..."` regardless of attribute order on `<rect rx="7">`.
    const badgeRectTag = [...exportedXml.matchAll(/<rect\b([^>]*?)\/>/g)].find((m) => /\brx="7"/.test(m[1]!));
    expect(badgeRectTag).toBeDefined();
    const exportedBadgeX = Number(/\bx="([^"]+)"/.exec(badgeRectTag![1]!)?.[1] ?? badgeRectMatch?.[1]);
    expect(exportedBadgeX - 0.75).toBeGreaterThanOrEqual(TRACE_BOX_MIN_XY);
    expect(errSpy).not.toHaveBeenCalled();
  });

  it('routes multiple parallel self-loop cable types alongside upper, lower, and cross-rack peer links and preserves `via` self-loops when hiding pass-through panels', () => {
    const breakout4x25: CableMedia = {
      ...newCable('generic-100g-4x25g-dac'),
      name: '100G QSFP28 to 4x25G SFP28 DAC',
      type: 'copper-dac',
      speedGbps: 100,
      ends: {
        a: { count: 1, connector: 'QSFP28' },
        b: { count: 4, connector: 'SFP28' },
      },
    };
    const lib = new Library(BUILTIN_CATALOG, { ...emptyProjectWithTestDevices(), cableMedia: [breakout4x25] });

    // Peer spine rack in column 0 feeding column 1's middle switch `SW2`, which also connects to `SW1` (above) and `SW3` (below)
    // and carries TWO distinct self-loop cable types (`Cat6A patch` + `100G QSFP28 DAC`).
    let peerDesign = newDesign('peer-rack', 'Peer Rack', 'network-42ru-600');
    peerDesign.placements.push(
      newPlacement('sp1', 'switch-48x1g-4x100g-mgmt', 'SP1', { kind: 'rack', position: 20, face: 'front' }),
    );
    peerDesign = {
      ...peerDesign,
      crossRack: toggleCrossRack(peerDesign, [{ placementId: 'sp1', portRef: 'uplink/1' }], lib).crossRack,
    };

    let mainDesign = newDesign('main-rack', 'Main Rack', 'network-42ru-600');
    mainDesign.placements.push(
      newPlacement('sw1', 'switch-48x1g-4x100g-mgmt', 'SW1', { kind: 'rack', position: 30, face: 'front' }),
      newPlacement('sw2', 'switch-48x1g-4x100g-mgmt', 'SW2', { kind: 'rack', position: 20, face: 'front' }),
      newPlacement('sw3', 'switch-48x1g-4x100g-mgmt', 'SW3', { kind: 'rack', position: 10, face: 'front' }),
    );
    mainDesign = {
      ...mainDesign,
      crossRack: toggleCrossRack(mainDesign, [{ placementId: 'sw2', portRef: 'uplink/1' }], lib).crossRack,
      cables: [
        {
          id: 'up-peer',
          mediaId: 'cat6a',
          route: 'left',
          quantity: 1,
          from: [{ placementId: 'sw1', portRef: 'copper/1' }],
          to: [{ placementId: 'sw2', portRef: 'copper/1' }],
        },
        {
          id: 'down-peer',
          mediaId: 'cat6a',
          route: 'left',
          quantity: 1,
          from: [{ placementId: 'sw2', portRef: 'copper/2' }],
          to: [{ placementId: 'sw3', portRef: 'copper/1' }],
        },
        {
          id: 'self-cat6a',
          mediaId: 'cat6a',
          route: 'left',
          quantity: 1,
          from: [{ placementId: 'sw2', portRef: 'copper/3' }],
          to: [{ placementId: 'sw2', portRef: 'copper/4' }],
        },
        {
          id: 'self-dac',
          mediaId: 'dac-100g',
          route: 'left',
          quantity: 1,
          from: [{ placementId: 'sw2', portRef: 'uplink/2' }],
          to: [{ placementId: 'sw2', portRef: 'uplink/3' }],
        },
      ],
    };

    const designs: DesignLookup = (id) =>
      id === peerDesign.id ? peerDesign : id === mainDesign.id ? mainDesign : undefined;
    const row = addRowAfter(newLayout('dc-multi', 'Multi DC'));
    let layout = assignTiles(lib, designs, row.layout, [{ rowId: row.id!, tile: 0 }], peerDesign.id).layout;
    layout = assignTiles(lib, designs, layout, [{ rowId: row.id!, tile: 1 }], mainDesign.id).layout;
    const [rPeer, rMain] = layout.assignments;
    const xc = planCrossCables(
      lib,
      designs,
      layout,
      [{ assignmentId: rPeer!.id, placementId: 'sp1', portRef: 'uplink/1' }],
      [{ assignmentId: rMain!.id, placementId: 'sw2', portRef: 'uplink/1' }],
      'aoc-100g',
    );
    expect(xc.error).toBeUndefined();
    layout = { ...layout, crossCables: [{ id: 'xc-1', ...xc.cables[0]! }] };

    const res = traceTopology(lib, designs, layout, { assignmentId: rPeer!.id });
    expect(res.links).toHaveLength(5);
    const trace: TopoTrace = {
      id: 't-multi',
      name: 'Peer -> all',
      layoutId: layout.id,
      a: { assignmentId: rPeer!.id },
      ...res,
    };
    const drawing = traceDrawing(lib, designs, layout, trace, new Set());
    expect(drawing).toMatchObject({ totalDevices: 4, totalCables: 5, totalPorts: 5 });
    expect(drawing.edges).toHaveLength(5);

    const lines = layoutTraceLines(drawing);
    expect(lines).toHaveLength(5);
    assertNoOverlappingVerticalSegments(lines);
    assertLinesNeverCrossSelfLoop(lines);
    assertNoOverlappingBadges(
      lines.map((l) => ({
        text: l.badge.text,
        box: { x: l.badge.rectX, y: l.badge.rectY, width: l.badge.width, height: l.badge.height },
      })),
    );

    const svg = renderToStaticMarkup(<TraceView lib={lib} designs={designs} layout={layout} trace={trace} />);
    expect(svg.match(/<polyline/g)!.length).toBe(5 * 3);

    // Dragging `Main Rack` all the way left past `Peer Rack` (`dx = -600`) keeps every lane and badge inside `x >= 4`.
    const clamped = moveBlocks(drawing, { [`${rMain!.id}@1`]: { dx: -600, dy: 0 } });
    const clampedLines = layoutTraceLines(clamped);
    assertNoOverlappingVerticalSegments(clampedLines);
    assertNoOverlappingBadges(
      clampedLines.map((l) => ({
        text: l.badge.text,
        box: { x: l.badge.rectX, y: l.badge.rectY, width: l.badge.width, height: l.badge.height },
      })),
    );
    for (const ln of clampedLines) {
      expect(ln.badge.rectX - 0.75).toBeGreaterThanOrEqual(TRACE_BOX_MIN_XY);
    }

    // `Hide pass-through`: a switch looped back to itself through fiber housings remains drawn as a `via ...` self-loop.
    const viaLoopRack = newDesign('via-loop', 'Via Loop Rack', 'network-42ru-600');
    viaLoopRack.placements.push(
      {
        ...newPlacement('sw', 'switch-32x400g-qsfpdd', 'SW1', { kind: 'rack', position: 10, face: 'front' }),
        portSettings: { 'qsfpdd/1': { reach: 'DR4' }, 'qsfpdd/2': { reach: 'DR4' } },
      },
      newPlacement('fh1', 'fiber-housing-80xmmc16', 'FH1', { kind: 'rack', position: 38, face: 'front' }),
      newPlacement('fh2', 'fiber-housing-80xmmc16', 'FH2', { kind: 'rack', position: 40, face: 'front' }),
    );
    viaLoopRack.cables.push(
      {
        id: 'vl-1',
        mediaId: 'mmc16-to-mpo8-smf',
        route: 'left',
        quantity: 1,
        from: [{ placementId: 'fh1', portRef: 'fm1/1', connector: 1 }],
        to: [{ placementId: 'sw', portRef: 'qsfpdd/1', connector: 1 }],
      },
      {
        id: 'vl-trunk',
        mediaId: 'mmc-smf',
        route: 'left',
        quantity: 1,
        from: [{ placementId: 'fh1', portRef: 'rm1/1', connector: 1 }],
        to: [{ placementId: 'fh2', portRef: 'rm1/1', connector: 1 }],
      },
      {
        id: 'vl-2',
        mediaId: 'mmc16-to-mpo8-smf',
        route: 'left',
        quantity: 1,
        from: [{ placementId: 'fh2', portRef: 'fm1/1', connector: 1 }],
        to: [{ placementId: 'sw', portRef: 'qsfpdd/2', connector: 1 }],
      },
    );
    const viaLookup: DesignLookup = (id) => (id === viaLoopRack.id ? viaLoopRack : undefined);
    const viaLayout = assignTiles(lib, viaLookup, row.layout, [{ rowId: row.id!, tile: 0 }], viaLoopRack.id).layout;
    const viaRackId = viaLayout.assignments[0]!.id;
    const viaRes = traceTopology(lib, viaLookup, viaLayout, { assignmentId: viaRackId });
    const viaTrace: TopoTrace = {
      id: 't-via-loop',
      name: 'Via Loop',
      layoutId: viaLayout.id,
      a: { assignmentId: viaRackId },
      ...viaRes,
    };
    const viaHidden = traceDrawing(lib, viaLookup, viaLayout, viaTrace, new Set(), true);
    expect(viaHidden).toMatchObject({ totalDevices: 1, totalCables: 1, totalPorts: 1 });
    expect(viaHidden.edges).toHaveLength(1);
    expect(viaHidden.edges[0]!.a).toBe(`${viaRackId}#sw`);
    expect(viaHidden.edges[0]!.b).toBe(`${viaRackId}#sw`);
    expect(viaHidden.edges[0]!.mediaId).toMatch(/^via:/);

    // Forward + reverse asymmetric 1x4 breakout loopbacks on one switch sum per-cable port spans (`4 + 4 = 8 ports`, `2 cables`).
    const brkRack = newDesign('brk-loop', 'Breakout Loop Rack', 'network-42ru-600');
    brkRack.placements.push({
      ...newPlacement('tor', 'switch-48x25g-8x100g', 'TOR1', { kind: 'rack', position: 10, face: 'front' }),
      portSettings: {
        'qsfp28/1': { mode: '4x25G' },
        'qsfp28/2': { mode: '4x25G' },
      },
    });
    brkRack.cables.push(
      {
        id: 'brk-fwd',
        mediaId: breakout4x25.id,
        route: 'left',
        quantity: 1,
        from: [{ placementId: 'tor', portRef: 'qsfp28/1' }],
        to: [1, 2, 3, 4].map((i) => ({ placementId: 'tor', portRef: `sfp28/${i}` })),
      },
      {
        id: 'brk-rev',
        mediaId: breakout4x25.id,
        route: 'left',
        quantity: 1,
        from: [5, 6, 7, 8].map((i) => ({ placementId: 'tor', portRef: `sfp28/${i}` })),
        to: [{ placementId: 'tor', portRef: 'qsfp28/2' }],
      },
    );
    const brkLookup: DesignLookup = (id) => (id === brkRack.id ? brkRack : undefined);
    const brkLayout = assignTiles(lib, brkLookup, row.layout, [{ rowId: row.id!, tile: 0 }], brkRack.id).layout;
    const brkRackId = brkLayout.assignments[0]!.id;
    const brkRes = traceTopology(lib, brkLookup, brkLayout, { assignmentId: brkRackId });
    expect(brkRes.links).toHaveLength(8);
    const brkDrawing = traceDrawing(
      lib,
      brkLookup,
      brkLayout,
      { id: 't-brk', name: 'Breakout', layoutId: brkLayout.id, a: { assignmentId: brkRackId }, ...brkRes },
      new Set(),
    );
    expect(brkDrawing).toMatchObject({ totalDevices: 1, totalCables: 2, totalPorts: 8 });
    expect(brkDrawing.edges[0]).toMatchObject({ cables: 2, count: 8 });
  });
});
