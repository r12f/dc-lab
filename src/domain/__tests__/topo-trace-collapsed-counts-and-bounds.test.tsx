import { act } from 'react';
import { emptyProjectWithTestDevices, CATALOG_DEVICE_FIXTURES } from './catalog-fixture';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { formatPortRef } from '../device/ports';
import type { DeviceDefinition } from '../device/types';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { toggleCrossRack } from '../design/cross-rack';
import { assignTiles } from '../layout/assign';
import { planCrossCables } from '../layout/cross-cables';
import { newLayout } from '../layout/factory';
import { addRowAfter } from '../layout/insert';
import type { DesignLookup } from '../layout/tiles';
import {
  defaultCollapsed,
  estimateTraceTextWidth,
  layoutTraceHeader,
  moveBlocks,
  rackPortLayout,
  TRACE_GEOM,
  traceDisplayName,
  traceDrawing,
  traceTopology,
  type TopoTrace,
} from '../layout/topo-trace';
import type { DcLayout } from '../layout/types';
import { Library } from '../library/library';
import { newCable } from '../optics/factory';
import type { CableMedia } from '../optics/types';
import { TraceView } from '../../features/layout/trace-view';
import { useTraces } from '../../state/traces';
import { loadExampleProject } from './example-project';

class FakeIFrameElement {}

interface FakeDomEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented: boolean;
  button: number;
  buttons: number;
  detail: number;
  pointerId: number;
  clientX: number;
  clientY: number;
  target: FakeNode;
  srcElement: FakeNode;
  currentTarget: FakeNode | null;
  preventDefault(): void;
  stopPropagation(): void;
}

type Listener = (ev: FakeDomEvent) => void;

class FakeStyle {
  private props = new Map<string, string>();
  [key: string]: unknown;

  setProperty(name: string, value: string | null): void {
    if (value === null || value === '') {
      this.props.delete(name);
      delete this[name];
      return;
    }
    const str = String(value);
    this.props.set(name, str);
    this[name] = str;
  }

  getPropertyValue(name: string): string {
    return this.props.get(name) ?? (typeof this[name] === 'string' ? (this[name] as string) : '');
  }

  removeProperty(name: string): string {
    const prev = this.getPropertyValue(name);
    this.props.delete(name);
    delete this[name];
    return prev;
  }
}

class FakeClassList {
  private set = new Set<string>();

  syncFrom(className: string): void {
    this.set = new Set(className.split(/\s+/).filter(Boolean));
  }

  add(...tokens: string[]): void {
    for (const t of tokens) if (t) this.set.add(t);
  }

  remove(...tokens: string[]): void {
    for (const t of tokens) this.set.delete(t);
  }

  contains(token: string): boolean {
    return this.set.has(token);
  }
}

class FakeNode {
  readonly nodeType: number;
  readonly nodeName: string;
  ownerDocument: FakeDocument;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  private listeners = new Map<string, Listener[]>();

  constructor(nodeType: number, nodeName: string, ownerDocument: FakeDocument) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }

  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }

  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('');
  }

  set textContent(value: string) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = value ? [new FakeText(String(value), this.ownerDocument)] : [];
    for (const child of this.childNodes) child.parentNode = this;
  }

  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    child.parentNode = this;
    if (idx === -1) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }

  removeChild<T extends FakeNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  remove(): void {
    this.parentNode?.removeChild(this);
  }

  addEventListener(type: string, fn: Listener, opts?: boolean | { capture?: boolean }): void {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const key = `${type}:${capture ? '1' : '0'}`;
    const list = this.listeners.get(key) ?? [];
    list.push(fn);
    this.listeners.set(key, list);
  }

  removeEventListener(type: string, fn: Listener, opts?: boolean | { capture?: boolean }): void {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const key = `${type}:${capture ? '1' : '0'}`;
    const list = this.listeners.get(key);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  }

  invokeListeners(type: string, capture: boolean, ev: FakeDomEvent): void {
    const list = this.listeners.get(`${type}:${capture ? '1' : '0'}`);
    if (!list) return;
    for (const fn of [...list]) fn(ev);
  }

  dispatch(
    type: string,
    init: { button?: number; buttons?: number; detail?: number; pointerId?: number; clientX?: number; clientY?: number } = {},
  ): void {
    if (this instanceof FakeElement && this.disabled) return;
    const chain: FakeNode[] = [];
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
    for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) {
      chain.push(cur);
    }
    let stopped = false;
    const ev: FakeDomEvent = {
      type,
      bubbles: true,
      cancelable: true,
      defaultPrevented: false,
      button: init.button ?? 0,
      buttons: init.buttons ?? (type === 'pointermove' ? 1 : 0),
      detail: init.detail ?? (type === 'dblclick' ? 2 : 1),
      pointerId: init.pointerId ?? 1,
      clientX: init.clientX ?? 0,
      clientY: init.clientY ?? 0,
      target: this,
      srcElement: this,
      currentTarget: null,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        stopped = true;
      },
    };
    for (let i = chain.length - 1; i >= 0 && !stopped; i -= 1) {
      ev.currentTarget = chain[i];
      chain[i].invokeListeners(type, true, ev);
    }
    for (let i = 0; i < chain.length && !stopped; i += 1) {
      ev.currentTarget = chain[i];
      chain[i].invokeListeners(type, false, ev);
    }
  }
}

class FakeText extends FakeNode {
  nodeValue: string;
  constructor(value: string, ownerDocument: FakeDocument) {
    super(3, '#text', ownerDocument);
    this.nodeValue = value;
  }
  override get textContent(): string {
    return this.nodeValue;
  }
  override set textContent(v: string) {
    this.nodeValue = String(v);
  }
}

function escapeXmlAttr(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeXmlText(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

class FakeElement extends FakeNode {
  readonly tagName: string;
  readonly isSvg: boolean;
  private _className = '';
  readonly classList = new FakeClassList();
  readonly style = new FakeStyle();
  disabled = false;
  selected = false;
  defaultSelected = false;
  value = '';
  href = '';
  download = '';
  scrollTop = 0;
  scrollLeft = 0;
  clientWidth = 1280;
  clientHeight = 800;
  private attrs = new Map<string, string>();
  private capturedPointers = new Set<number>();

  constructor(tag: string, ownerDocument: FakeDocument, isSvg = false) {
    const normalized = isSvg ? tag : tag.toUpperCase();
    super(1, normalized, ownerDocument);
    this.tagName = normalized;
    this.isSvg = isSvg;
  }

  get viewBox(): { baseVal: { x: number; y: number; width: number; height: number } } {
    const raw = this.attrs.get('viewBox') ?? '0 0 0 0';
    const [x = 0, y = 0, width = 0, height = 0] = raw.trim().split(/\s+/).map(Number);
    return { baseVal: { x, y, width, height } };
  }

  get options(): FakeElement[] {
    return this.childNodes.filter((c): c is FakeElement => c instanceof FakeElement && c.tagName === 'OPTION');
  }

  get className(): string {
    return this._className;
  }

  set className(v: string) {
    this._className = String(v);
    this.classList.syncFrom(this._className);
    this.attrs.set('class', this._className);
  }

  setAttribute(name: string, value: string): void {
    const str = String(value);
    this.attrs.set(name, str);
    if (name === 'class') {
      this._className = str;
      this.classList.syncFrom(str);
    } else if (name === 'disabled') {
      this.disabled = true;
    }
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === 'class') {
      this._className = '';
      this.classList.syncFrom('');
    } else if (name === 'disabled') {
      this.disabled = false;
    }
  }

  click(): void {
    this.dispatch('click');
  }

  cloneNode(deep = false): FakeElement {
    const copy = new FakeElement(this.tagName, this.ownerDocument, this.isSvg);
    for (const [k, v] of this.attrs.entries()) copy.setAttribute(k, v);
    if (deep) {
      for (const child of this.childNodes) {
        if (child instanceof FakeElement) copy.appendChild(child.cloneNode(true));
        else if (child instanceof FakeText) copy.appendChild(new FakeText(child.nodeValue, this.ownerDocument));
      }
    }
    return copy;
  }

  serializeXml(): string {
    const attrs = [...this.attrs.entries()].map(([k, v]) => ` ${k}="${escapeXmlAttr(v)}"`).join('');
    if (!this.childNodes.length) return `<${this.tagName}${attrs}/>`;
    const inner = this.childNodes
      .map((c) => (c instanceof FakeElement ? c.serializeXml() : c instanceof FakeText ? escapeXmlText(c.nodeValue) : ''))
      .join('');
    return `<${this.tagName}${attrs}>${inner}</${this.tagName}>`;
  }

  setPointerCapture(pointerId: number): void {
    this.capturedPointers.add(pointerId);
  }

  releasePointerCapture(pointerId: number): void {
    this.capturedPointers.delete(pointerId);
  }

  hasPointerCapture(pointerId: number): boolean {
    return this.capturedPointers.has(pointerId);
  }

  getBoundingClientRect() {
    return { x: 0, y: 0, left: 0, top: 0, right: 1280, bottom: 800, width: 1280, height: 800, toJSON: () => ({}) };
  }

  getScreenCTM() {
    return null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const attrEq = /^\[([\w-]+)="([^"]*)"\]$/.exec(selector);
    if (attrEq) {
      return this.queryAll((el) => el.getAttribute(attrEq[1]!) === attrEq[2]!);
    }
    const attrMatch = /^\[([\w-]+)\]$/.exec(selector);
    if (attrMatch) {
      return this.queryAll((el) => el.getAttribute(attrMatch[1]!) !== null);
    }
    const tag = selector.toLowerCase();
    return this.queryAll((el) => el.tagName.toLowerCase() === tag);
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  closest(selector: string): FakeElement | null {
    const tag = selector.toLowerCase();
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
    for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) {
      if (cur instanceof FakeElement && cur.tagName.toLowerCase() === tag) return cur;
    }
    return null;
  }

  queryAll(pred: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    const visit = (n: FakeNode) => {
      if (n instanceof FakeElement && pred(n)) out.push(n);
      for (const c of n.childNodes) visit(c);
    };
    visit(this);
    return out;
  }
}

interface FakeWindow {
  document: FakeDocument;
  HTMLIFrameElement: typeof FakeIFrameElement;
  Event: new () => object;
  addEventListener: FakeDocument['addEventListener'];
  removeEventListener: FakeDocument['removeEventListener'];
  dispatch: FakeDocument['dispatch'];
}

class FakeDocument extends FakeNode {
  body: FakeElement;
  documentElement: FakeElement;
  activeElement: FakeElement | null = null;
  HTMLIFrameElement = FakeIFrameElement;
  defaultView: FakeWindow;

  constructor() {
    super(9, '#document', null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.body);
    this.defaultView = {
      document: this,
      HTMLIFrameElement: FakeIFrameElement,
      Event: class {},
      addEventListener: this.addEventListener.bind(this),
      removeEventListener: this.removeEventListener.bind(this),
      dispatch: this.dispatch.bind(this),
    };
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this, false);
  }

  createElementNS(_ns: string, tag: string): FakeElement {
    return new FakeElement(tag, this, true);
  }

  createTextNode(text: string): FakeText {
    return new FakeText(text, this);
  }
}

let unmountActiveRoot: (() => void) | null = null;
let resetAppStore: (() => void) | null = null;
const savedGlobals = new Map<string, unknown>();

function installFakeDom(): { doc: FakeDocument; container: FakeElement } {
  const g = globalThis as Record<string, unknown>;
  for (const k of [
    'window',
    'document',
    'localStorage',
    'confirm',
    'alert',
    'getComputedStyle',
    'XMLSerializer',
    'IS_REACT_ACT_ENVIRONMENT',
    'HTMLElement',
    'HTMLIFrameElement',
  ]) {
    if (!savedGlobals.has(k)) savedGlobals.set(k, g[k]);
  }
  const mem = new Map<string, string>();
  const storage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => {
      mem.set(k, String(v));
    },
    removeItem: (k: string) => {
      mem.delete(k);
    },
    clear: () => {
      mem.clear();
    },
  };
  const doc = new FakeDocument();
  g.document = doc;
  g.window = doc.defaultView;
  g.localStorage = storage;
  g.confirm = () => true;
  g.alert = () => {};
  g.getComputedStyle = () => ({
    fontFamily: 'Inter, sans-serif',
    getPropertyValue: () => '#111827',
  });
  g.XMLSerializer = class {
    serializeToString(node: FakeElement): string {
      return node.serializeXml();
    }
  };
  g.HTMLElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  return { doc, container };
}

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
  const g = globalThis as Record<string, unknown>;
  for (const [k, v] of savedGlobals.entries()) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
  savedGlobals.clear();
});

function parseSvgBounds(svgMarkup: string): {
  widthAttr: number;
  vbX: number;
  vbY: number;
  vbW: number;
  vbH: number;
} {
  const widthAttr = Number(/<svg\b[^>]*\bwidth="(\d+(?:\.\d+)?)"/.exec(svgMarkup)?.[1] ?? NaN);
  const vbMatch = /viewBox="(-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?) (\d+(?:\.\d+)?) (\d+(?:\.\d+)?)"/.exec(svgMarkup);
  expect(vbMatch, 'Expected <svg viewBox="x y w h">').toBeTruthy();
  const [, x, y, w, h] = vbMatch!;
  return {
    widthAttr,
    vbX: Number(x),
    vbY: Number(y),
    vbW: Number(w),
    vbH: Number(h),
  };
}

function assertHeaderAndLegendInsideViewBox(lib: Library, designs: DesignLookup, layout: DcLayout, trace: TopoTrace, collapsed?: Set<string>) {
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

  // Summary heading stays inside `[G.margin, vbW - G.margin]`.
  expect(G.margin + estimateTraceTextWidth(header.summaryText, 14, true) + G.margin).toBeLessThanOrEqual(vbW);

  // Every legend item stays inside `[G.margin, vbW - G.margin]` horizontally and `[-header.titleHeight, 0]` vertically,
  // and adjacent items on the same row never overlap.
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

describe('DC Layout Topo tracing collapsed cable/port counts and header/legend SVG bounds', () => {
  it('shows 11 cables · 11 ports on collapsed 12-switch rack, keeps counts invariant across fold/unfold, and fits header + 3-cable legend inside viewBox and Export SVG', async () => {
    const lib = new Library(BUILTIN_CATALOG, emptyProjectWithTestDevices());
    const design = newDesign('new-rack-design', 'New rack design', 'network-42ru-600');
    for (let i = 1; i <= 12; i++) {
      design.placements.push(
        newPlacement(`sw${i}`, 'switch-32x100g-qsfp28', `SW${i}`, {
          kind: 'rack',
          position: i * 2,
          face: 'front',
        }),
      );
    }
    // 11 in-rack cable runs from SW1 to SW2..SW12 across 3 cable types (`dac-100g` x9, `aoc-100g` x1, `cat6a` x1).
    for (let peer = 2; peer <= 12; peer++) {
      const isCat6 = peer === 4;
      const mediaId = peer === 3 ? 'aoc-100g' : isCat6 ? 'cat6a' : 'dac-100g';
      const portRefA = isCat6 ? 'mgmt/1' : `qsfp28/${peer}`;
      const portRefB = isCat6 ? 'mgmt/1' : 'qsfp28/1';
      design.cables.push({
        id: `c-${peer}`,
        mediaId,
        route: 'left',
        quantity: 1,
        from: [{ placementId: 'sw1', portRef: portRefA }],
        to: [{ placementId: `sw${peer}`, portRef: portRefB }],
      });
    }

    const designs: DesignLookup = (id) => (id === design.id ? design : undefined);
    const row = addRowAfter(newLayout('dc-layout', 'New DC layout'));
    const layout = assignTiles(lib, designs, row.layout, [{ rowId: row.id!, tile: 0 }], design.id).layout;
    const rack = layout.assignments[0]!;
    expect(rack.label).toBe('C01-Row1-01');

    const res = traceTopology(lib, designs, layout, { assignmentId: rack.id });
    expect(res.links).toHaveLength(11);
    const trace: TopoTrace = {
      id: 'trace',
      name: 'C01-Row1-01 → all',
      layoutId: layout.id,
      a: { assignmentId: rack.id },
      ...res,
    };

    const initCollapsed = defaultCollapsed(lib, designs, layout, trace);
    expect(initCollapsed.has(`${rack.id}@0`)).toBe(true);

    // 1. Collapsed vs unfolded static drawings & SVG bounds:
    const shutDrawing = traceDrawing(lib, designs, layout, trace, initCollapsed);
    const openDrawing = traceDrawing(lib, designs, layout, trace, new Set());
    expect(shutDrawing.edges).toEqual([]);
    expect(shutDrawing.totalDevices).toBe(12);
    expect(shutDrawing.totalCables).toBe(11);
    expect(shutDrawing.totalPorts).toBe(11);
    expect(shutDrawing.mediaIds).toEqual(['aoc-100g', 'dac-100g', 'cat6a']);
    expect(openDrawing).toMatchObject({
      totalDevices: 12,
      totalCables: 11,
      totalPorts: 11,
      mediaIds: ['aoc-100g', 'dac-100g', 'cat6a'],
    });

    assertHeaderAndLegendInsideViewBox(lib, designs, layout, trace, initCollapsed);
    assertHeaderAndLegendInsideViewBox(lib, designs, layout, trace, new Set());

    // 2. Interactive `LayoutModule` flow: Trace (collapsed) -> unfold -> refold -> Export SVG:
    const { doc, container } = installFakeDom();
    const [{ createRoot }, { useAppStore }, { LayoutModule }] = await Promise.all([
      import('react-dom/client'),
      import('../../state/store'),
      import('../../features/layout/layout-module'),
    ]);
    resetAppStore = () => useAppStore.getState().setProject(emptyProjectWithTestDevices());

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
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const clickBtn = (label: string) => {
      const btn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === label)[0];
      expect(btn, `Expected button "${label}"`).toBeDefined();
      expect(btn.disabled).toBe(false);
      btn.dispatch('click');
    };

    try {
      act(() => {
        root.render(<LayoutModule />);
      });

      act(() => {
        clickBtn('Tracing');
      });
      const tile = container.queryAll((el) => el.tagName === 'text' && el.textContent === 'C01-Row1-01')[0]!;
      const planSvg = tile.closest('svg')!;
      act(() => {
        tile.dispatch('pointerdown', { button: 0, clientX: 10, clientY: 10 });
      });
      act(() => {
        planSvg.dispatch('pointerup', { button: 0, clientX: 10, clientY: 10 });
      });
      act(() => {
        clickBtn('Set A = C01-Row1-01');
      });
      act(() => {
        clickBtn('⌖ Trace');
      });

      // Step 5 (initial collapsed state): matches `11 links traced.` and badge `11` instead of `0 cables · 0 ports`.
      expect(container.textContent).toContain('11 links traced.');
      const traceList = container.queryAll((el) => el.classList.contains('palette'))[0]!;
      const badge = traceList.queryAll((el) => el.classList.contains('badge'))[0];
      expect(badge?.textContent).toBe('11');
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

      // Step 6 (unfold rack): header counts stay `12 devices · 11 cables · 11 ports`.
      act(() => {
        const hdr = findRackHeader();
        hdr.dispatch('pointerdown', { button: 0, clientX: 40, clientY: 40 });
        doc.defaultView.dispatch('pointerup', { button: 0, clientX: 40, clientY: 40 });
        hdr.dispatch('click', { button: 0, clientX: 40, clientY: 40 });
      });
      expect(findRackHeader().textContent).toContain('▾ ');
      expect(container.textContent).toContain('C01-Row1-01 → all · 12 devices · 11 cables · 11 ports');

      // Export SVG while unfolded: standalone SVG keeps full `viewBox` width and all 3 cable legend labels.
      act(() => {
        clickBtn('Export SVG');
      });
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

      // Refold rack: header never resets to `0 cables · 0 ports`.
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
    } finally {
      createUrlSpy.mockRestore();
      revokeUrlSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it('keeps counts and legend colors invariant across folded design groups, multi-device breakout cables, and dragged blocks', () => {
    const breakout4x100: CableMedia = {
      ...newCable('vendora-400g-4x100g-aec'),
      name: 'VendorA 400G to 4x100G AEC',
      type: 'aec',
      speedGbps: 400,
      powerWPerEnd: 10,
      ends: {
        a: { count: 1, connector: 'QSFP-DD' },
        b: { count: 4, connector: 'QSFP28' },
      },
    };
    const baseTray = CATALOG_DEVICE_FIXTURES.find((d) => d.id === 'gpu-tray-1ru-lc-4x800g')!;
    const tray100g: DeviceDefinition = {
      ...baseTray,
      id: 'vendora-1ru-compute-qsfp28',
      name: '1RU Compute Node (4x100G QSFP28)',
      ports: [
        {
          id: 'nic',
          label: 'NIC',
          role: 'data',
          formFactor: 'QSFP28',
          count: 4,
          speedGbps: 100,
          lanes: 4,
          face: 'front',
          rows: 1,
          breakoutModes: [],
        },
      ],
      breakoutProfiles: [],
      defaultProfileId: undefined,
    };

    const lib = new Library(BUILTIN_CATALOG, {
      ...emptyProjectWithTestDevices(),
      devices: [...CATALOG_DEVICE_FIXTURES, tray100g],
      cableMedia: [breakout4x100],
    });

    // Spine rack: 1 switch (`SW1`) with 2 cross-rack ports (`qsfpdd/1`, `qsfpdd/2`).
    let spineRack = newDesign('spine-design', 'Spine Rack', 'network-42ru-600', 'SPN');
    spineRack.placements.push(newPlacement('sw1', 'switch-32x400g-qsfpdd', 'SW1', { kind: 'rack', position: 20, face: 'front' }));
    spineRack = {
      ...spineRack,
      crossRack: toggleCrossRack(
        spineRack,
        [
          { placementId: 'sw1', portRef: 'qsfpdd/1' },
          { placementId: 'sw1', portRef: 'qsfpdd/2' },
        ],
        lib,
      ).crossRack,
    };

    // Leaf/Compute rack (> 8 devices -> 9 devices: 1 switch + 8 compute nodes; 2 x 1-to-4 breakout cables fanning out across 4 distinct nodes each!).
    let computeRack = newDesign('compute-design', 'GPU Compute Rack', 'network-48ru-600', 'CMP');
    computeRack.placements.push({
      ...newPlacement('tor1', 'switch-32x400g-qsfpdd', 'TOR1', { kind: 'rack', position: 40, face: 'front' }),
      portSettings: {
        'qsfpdd/2': { mode: '4x100G', reach: 'AEC' },
        'qsfpdd/3': { mode: '4x100G', reach: 'AEC' },
      },
    });
    for (let i = 1; i <= 8; i++) {
      computeRack.placements.push(
        newPlacement(`n${i}`, tray100g.id, `N${i}`, { kind: 'rack', position: i * 2, face: 'front' }),
      );
    }
    computeRack = {
      ...computeRack,
      crossRack: toggleCrossRack(computeRack, [{ placementId: 'tor1', portRef: 'qsfpdd/1' }], lib).crossRack,
      cables: [
        {
          id: 'brk-1',
          mediaId: breakout4x100.id,
          route: 'left',
          quantity: 1,
          from: [{ placementId: 'tor1', portRef: 'qsfpdd/2', connector: 1 }],
          to: [1, 2, 3, 4].map((i) => ({ placementId: `n${i}`, portRef: 'nic/1' })),
        },
        {
          id: 'brk-2',
          mediaId: breakout4x100.id,
          route: 'right',
          quantity: 1,
          from: [{ placementId: 'tor1', portRef: 'qsfpdd/3', connector: 1 }],
          to: [5, 6, 7, 8].map((i) => ({ placementId: `n${i}`, portRef: 'nic/1' })),
        },
      ],
    };

    const designs: DesignLookup = (id) => (id === spineRack.id ? spineRack : id === computeRack.id ? computeRack : undefined);
    const r1 = addRowAfter(newLayout('hall', 'Hall'));
    let layout = assignTiles(lib, designs, r1.layout, [{ rowId: r1.id!, tile: 0 }], spineRack.id).layout;
    layout = assignTiles(
      lib,
      designs,
      layout,
      [
        { rowId: r1.id!, tile: 1 },
        { rowId: r1.id!, tile: 2 },
      ],
      computeRack.id,
    ).layout;
    const [sp, c1, c2] = layout.assignments;
    const xPlan1 = planCrossCables(
      lib,
      designs,
      layout,
      [{ assignmentId: sp!.id, placementId: 'sw1', portRef: 'qsfpdd/1' }],
      [{ assignmentId: c1!.id, placementId: 'tor1', portRef: 'qsfpdd/1' }],
      'dac-400g-qsfpdd',
    );
    expect(xPlan1.error).toBeUndefined();
    layout = {
      ...layout,
      crossCables: xPlan1.cables.map((c, idx) => ({ id: `xc-1-${idx + 1}`, ...c })),
    };
    const xPlan2 = planCrossCables(
      lib,
      designs,
      layout,
      [{ assignmentId: sp!.id, placementId: 'sw1', portRef: 'qsfpdd/2' }],
      [{ assignmentId: c2!.id, placementId: 'tor1', portRef: 'qsfpdd/1' }],
      'dac-400g-qsfpdd',
    );
    expect(xPlan2.error).toBeUndefined();
    layout = {
      ...layout,
      crossCables: [...(layout.crossCables ?? []), ...xPlan2.cables.map((c, idx) => ({ id: `xc-2-${idx + 1}`, ...c }))],
    };

    const traced = traceTopology(lib, designs, layout, { assignmentId: sp!.id });
    // 2 cross-rack 400G DACs + (2 physical 1->4 breakout cables * 4 legs = 8 legs) in each of 2 compute racks = 18 links,
    // riding on 2 + 2 + 2 = 6 physical cables across 2 + 8 + 8 = 18 ports and 1 + 9 + 9 = 19 devices!
    expect(traced.links).toHaveLength(18);
    const trace: TopoTrace = {
      id: 't-grp',
      name: 'Row1-01 → all',
      layoutId: layout.id,
      a: { assignmentId: sp!.id },
      ...traced,
    };

    const init = defaultCollapsed(lib, designs, layout, trace);
    expect(init.has(`design:${computeRack.id}@1`)).toBe(true);

    const states: Set<string>[] = [
      init, // design group folded
      new Set([`${c1!.id}@2`, `${c2!.id}@2`]), // design group open, inner compute racks folded
      new Set(), // everything unfolded
    ];

    for (const collapsed of states) {
      const d = traceDrawing(lib, designs, layout, trace, collapsed);
      expect(d.totalDevices).toBe(19);
      expect(d.totalCables).toBe(6);
      expect(d.totalPorts).toBe(18);
      expect(d.mediaIds).toEqual(['dac-400g-qsfpdd', breakout4x100.id]);
      assertHeaderAndLegendInsideViewBox(lib, designs, layout, trace, collapsed);
    }

    const moved = moveBlocks(traceDrawing(lib, designs, layout, trace, new Set()), { [`${sp!.id}@0`]: { dx: 120, dy: 60 } });
    expect(moved).toMatchObject({
      totalDevices: 19,
      totalCables: 6,
      totalPorts: 18,
      mediaIds: ['dac-400g-qsfpdd', breakout4x100.id],
    });
  });

  it('wraps 6+ long cable-type legend entries onto additional rows and expands titleHeight + svgWidth cleanly', () => {
    const customMedia: CableMedia[] = Array.from({ length: 6 }, (_, i) => ({
      ...newCable(`vendora-custom-cable-${i + 1}`),
      name: `VendorA 100G QSFP28 Optical Assembly Type ${i + 1}`,
      type: 'aoc',
      speedGbps: 100,
      ends: {
        a: { count: 1, connector: 'QSFP28' },
        b: { count: 1, connector: 'QSFP28' },
      },
    }));
    const lib = new Library(BUILTIN_CATALOG, { ...emptyProjectWithTestDevices(), cableMedia: customMedia });
    const design = newDesign('multi-media-rack', 'Multi Media Rack', 'network-42ru-600');
    for (let i = 1; i <= 7; i++) {
      design.placements.push(
        newPlacement(`sw${i}`, 'switch-32x100g-qsfp28', `SW${i}`, { kind: 'rack', position: i * 2, face: 'front' }),
      );
    }
    customMedia.forEach((m, idx) => {
      design.cables.push({
        id: `cm-${idx + 1}`,
        mediaId: m.id,
        route: 'left',
        quantity: 1,
        from: [{ placementId: 'sw1', portRef: `qsfp28/${idx + 1}` }],
        to: [{ placementId: `sw${idx + 2}`, portRef: 'qsfp28/1' }],
      });
    });
    const designs: DesignLookup = (id) => (id === design.id ? design : undefined);
    const row = addRowAfter(newLayout('l-mm', 'Hall MM'));
    const layout = assignTiles(lib, designs, row.layout, [{ rowId: row.id!, tile: 0 }], design.id).layout;
    const rack = layout.assignments[0]!;
    const res = traceTopology(lib, designs, layout, { assignmentId: rack.id });
    const trace: TopoTrace = {
      id: 't-mm',
      name: 'Row1-01 → all',
      layoutId: layout.id,
      a: { assignmentId: rack.id },
      ...res,
    };

    const d = traceDrawing(lib, designs, layout, trace, new Set());
    const header = layoutTraceHeader(lib, d, traceDisplayName(lib, designs, layout, trace));
    expect(header.legend).toHaveLength(6);
    const distinctRows = new Set(header.legend.map((it) => it.y));
    expect(distinctRows.size).toBeGreaterThanOrEqual(2);
    expect(header.titleHeight).toBe(50 + (distinctRows.size - 1) * 18);
    assertHeaderAndLegendInsideViewBox(lib, designs, layout, trace, new Set());
  });

  it('preserves exact collapsed/expanded cable & port counts and unclipped bounds on shipped example multi-device racks', async () => {
    const project = await loadExampleProject();
    const lib = new Library(
      BUILTIN_CATALOG,
      {
        devices: project.devices,
        racks: project.racks,
        optics: project.optics,
        cableMedia: project.cableMedia,
        variants: project.variants,
      },
      project.hiddenBuiltins,
      project.builtinProperties,
      project.builtinProfiles,
    );
    const map = new Map(project.rackDesigns.map((d) => [d.id, d]));
    const designs: DesignLookup = (id) => map.get(id);

    const row1 = addRowAfter(newLayout('l-shipped', 'Hall'));
    const row2 = addRowAfter(row1.layout, row1.id);
    let layout = assignTiles(lib, designs, row2.layout, [{ rowId: row1.id!, tile: 0 }], 'nvl72-800g-compute-rack').layout;
    layout = assignTiles(lib, designs, layout, [{ rowId: row2.id!, tile: 0 }], 't0-leaf-rack-8x64x800g').layout;
    const [gpuRack, t0Rack] = layout.assignments;

    // 1. Shipped compute rack (`33` devices, `90` links across `100G QSFP28 DAC` and `Cat6A patch`):
    const gpuRes = traceTopology(lib, designs, layout, { assignmentId: gpuRack!.id });
    expect(gpuRes.links).toHaveLength(90);
    const gpuTrace: TopoTrace = {
      id: 't-gpu',
      name: `${gpuRack!.label} → all`,
      layoutId: layout.id,
      a: { assignmentId: gpuRack!.id },
      ...gpuRes,
    };
    const gpuCollapsedSvg = renderToStaticMarkup(<TraceView lib={lib} designs={designs} layout={layout} trace={gpuTrace} />);
    expect(gpuCollapsedSvg).toContain(`${gpuRack!.label} → all · 33 devices · 90 cables · 90 ports`);
    assertHeaderAndLegendInsideViewBox(lib, designs, layout, traceClone(gpuTrace));
    assertHeaderAndLegendInsideViewBox(lib, designs, layout, traceClone(gpuTrace), new Set());

    // 2. Shipped T0 leaf rack (`12` devices; `41` links across `C13-C14 power cord`, `C19-C20 power cord`, `Cat6A patch` when all ports picked):
    const t0Design = designs(t0Rack!.designId)!;
    const allT0Ports = rackPortLayout(lib, t0Design).flatMap((dev) =>
      dev.faces.flatMap((f) =>
        f.groups.flatMap((g) =>
          Array.from({ length: g.count }, (_, i) => ({
            placementId: dev.placement.id,
            portRef: formatPortRef({ groupId: g.id, index: i + 1 }),
          })),
        ),
      ),
    );
    const t0Res = traceTopology(lib, designs, layout, { assignmentId: t0Rack!.id, ports: allT0Ports });
    expect(t0Res.links).toHaveLength(41);
    const t0Trace: TopoTrace = {
      id: 't-t0',
      name: `${t0Rack!.label} → all`,
      layoutId: layout.id,
      a: { assignmentId: t0Rack!.id },
      ...t0Res,
    };
    const t0CollapsedSvg = renderToStaticMarkup(<TraceView lib={lib} designs={designs} layout={layout} trace={t0Trace} />);
    expect(t0CollapsedSvg).toContain(`${t0Rack!.label} → all · 12 devices · 41 cables · 41 ports`);
    assertHeaderAndLegendInsideViewBox(lib, designs, layout, t0Trace);
    assertHeaderAndLegendInsideViewBox(lib, designs, layout, t0Trace, new Set());
  });
});

function traceClone(t: TopoTrace): TopoTrace {
  return { ...t };
}
