import { act } from 'react';
import { emptyProjectWithTestDevices } from './catalog-fixture';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { type Project } from '../project/types';
import { serializeProject } from '../project/serializer';
import { newDesign } from '../design/factory';
import { newLayout, withColo } from '../layout/factory';
import type { RackDesign } from '../design/types';
import type { DcLayout } from '../layout/types';
import { projectFiles } from '../../io/gateway';
import { useAppStore } from '../../state/store';
import { useTraces } from '../../state/traces';
import { TopBar } from '../../app/top-bar';
import { LayoutModule } from '../../features/layout/layout-module';

class FakeIFrameElement {}

interface FakeDomEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented: boolean;
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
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
    init: {
      key?: string;
      ctrlKey?: boolean;
      metaKey?: boolean;
      shiftKey?: boolean;
      altKey?: boolean;
      button?: number;
      buttons?: number;
      detail?: number;
      pointerId?: number;
      clientX?: number;
      clientY?: number;
    } = {},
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
      key: init.key ?? '',
      ctrlKey: Boolean(init.ctrlKey),
      metaKey: Boolean(init.metaKey),
      shiftKey: Boolean(init.shiftKey),
      altKey: Boolean(init.altKey),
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

class FakeElement extends FakeNode {
  readonly tagName: string;
  private _className = '';
  readonly classList = new FakeClassList();
  readonly style = new FakeStyle();
  disabled = false;
  selected = false;
  defaultSelected = false;
  value = '';
  scrollTop = 0;
  scrollLeft = 0;
  clientWidth = 960;
  clientHeight = 640;
  private attrs = new Map<string, string>();
  private capturedPointers = new Set<number>();

  constructor(tag: string, ownerDocument: FakeDocument, isSvg = false) {
    const normalized = isSvg ? tag : tag.toUpperCase();
    super(1, normalized, ownerDocument);
    this.tagName = normalized;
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

  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === 'class') {
      this._className = '';
      this.classList.syncFrom('');
    } else if (name === 'disabled') {
      this.disabled = false;
    }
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
    return { x: 0, y: 0, left: 0, top: 0, right: 960, bottom: 640, width: 960, height: 640, toJSON: () => ({}) };
  }

  getScreenCTM() {
    return null;
  }

  querySelector(selector: string): FakeElement | null {
    const attrMatch = /^\[([\w-]+)\]$/.exec(selector);
    if (attrMatch) {
      return this.queryAll((el) => el.getAttribute(attrMatch[1]) !== null)[0] ?? null;
    }
    const tag = selector.toLowerCase();
    return this.queryAll((el) => el.tagName.toLowerCase() === tag)[0] ?? null;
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

class FakeDocument extends FakeNode {
  body: FakeElement;
  documentElement: FakeElement;
  activeElement: FakeElement | null = null;
  HTMLIFrameElement = FakeIFrameElement;
  defaultView: Record<string, unknown>;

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

function buildSwitchRackDesign(id: string, name: string, abbr: string): RackDesign {
  const base = newDesign(id, name, 'network-42ru-600', abbr);
  return {
    ...base,
    placements: [
      {
        id: 'sw-1',
        deviceId: 'switch-32x400g-qsfpdd',
        label: 'SW1',
        mount: { kind: 'rack', position: 40, face: 'front' },
        portSettings: {},
        groupSettings: {},
      },
    ],
    crossRack: [{ placementId: 'sw-1', portRef: 'qsfpdd/1', connector: 1 }],
  };
}

function buildWiredLayout(id: string, name: string): DcLayout {
  const base = newLayout(id, name);
  return {
    ...withColo(base, {
      rows: [
        {
          id: 'row-1',
          name: 'Row 1',
          tileCount: 12,
          tileWidthMm: 600,
          tileDepthMm: 1200,
          powerBudgetKw: 400,
          frontFacing: 'west',
        },
      ],
      sequence: ['row-1'],
    }),
    assignments: [
      { id: 'r', rowId: 'row-1', startTile: 0, designId: 'tor-rack', label: 'Row1-01' },
      { id: 'r-2', rowId: 'row-1', startTile: 1, designId: 'leaf-rack', label: 'Row1-02' },
    ],
    crossCables: [
      {
        id: 'xc-1',
        mediaId: 'dac-400g-qsfpdd',
        from: [{ assignmentId: 'r', placementId: 'sw-1', portRef: 'qsfpdd/1', connector: 1 }],
        to: [{ assignmentId: 'r-2', placementId: 'sw-1', portRef: 'qsfpdd/1', connector: 1 }],
      },
    ],
  };
}

let activeRoot: Root | null = null;
const savedGlobals = new Map<string, unknown>();
const origGatewayOpenFile = projectFiles.openFile;

function installFakeDom(): FakeElement {
  const g = globalThis as Record<string, unknown>;
  for (const k of ['window', 'document', 'localStorage', 'confirm', 'alert', 'IS_REACT_ACT_ENVIRONMENT', 'HTMLElement', 'HTMLIFrameElement']) {
    if (!savedGlobals.has(k)) savedGlobals.set(k, g[k]);
  }
  const mem = new Map<string, string>();
  const storage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => { mem.set(k, String(v)); },
    removeItem: (k: string) => { mem.delete(k); },
    clear: () => { mem.clear(); },
  };
  const doc = new FakeDocument();
  g.document = doc;
  g.window = doc.defaultView;
  g.localStorage = storage;
  g.confirm = () => true;
  g.alert = () => {};
  g.HTMLElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  return container;
}

afterEach(() => {
  if (activeRoot) {
    act(() => {
      activeRoot?.unmount();
    });
    activeRoot = null;
  }
  projectFiles.openFile = origGatewayOpenFile;
  useTraces.getState().clear();
  useTraces.getState().setHidePass(false);
  useAppStore.getState().setProject(emptyProjectWithTestDevices());
  useAppStore.getState().bindFile(undefined, undefined);

  const g = globalThis as Record<string, unknown>;
  for (const [k, v] of savedGlobals.entries()) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
  savedGlobals.clear();
});

function selectRackOnPlan(container: FakeElement, label: string): void {
  const rackTile = container.queryAll((el) => el.tagName === 'text' && el.textContent === label)[0];
  expect(rackTile, `Expected rack tile "${label}"`).toBeDefined();
  const svg = rackTile.closest('svg');
  expect(svg, 'Expected parent <svg>').not.toBeNull();
  act(() => {
    rackTile.dispatch('pointerdown', { button: 0, clientX: 10, clientY: 10 });
  });
  act(() => {
    svg!.dispatch('pointerup', { button: 0, clientX: 10, clientY: 10 });
  });
}

function clickButtonByText(container: FakeElement, text: string): void {
  const btn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === text)[0];
  expect(btn, `Expected button "${text}"`).toBeDefined();
  expect(btn.disabled, `Expected button "${text}" to be enabled`).toBe(false);
  btn.dispatch('click');
}

function getCanvasTitle(container: FakeElement): string | undefined {
  const toolbar = container.queryAll((el) => el.classList.contains('canvas-toolbar'))[0];
  return toolbar?.queryAll((el) => el.tagName === 'H2')[0]?.textContent;
}

function getSidebarTraceNames(container: FakeElement): string[] {
  const palette = container.queryAll((el) => el.classList.contains('palette'))[0];
  if (!palette) return [];
  return palette
    .queryAll((el) => el.classList.contains('palette-item'))
    .map((item) => item.queryAll((c) => c.classList.contains('sidebar-item-name'))[0]?.textContent ?? '');
}

describe('DC Layout session traces & A/B side lifecycle across New, Open, and Delete', () => {
  it('clears stale Traces, active trace view, block offsets, and A/B rack selections on Topbar New -> + New DC layout', () => {
    const torRack = buildSwitchRackDesign('tor-rack', 'Tor Rack', 'TOR');
    const leafRack = buildSwitchRackDesign('leaf-rack', 'Leaf Rack', 'LEAF');
    const wiredLayout = buildWiredLayout('dc-layout', 'New DC layout');

    useAppStore.getState().setProject({
      ...emptyProjectWithTestDevices(),
      rackDesigns: [torRack, leafRack],
      layouts: [wiredLayout],
    });
    useAppStore.getState().setTab('layout');
    useAppStore.getState().select('layout', 'dc-layout');

    const container = installFakeDom();
    activeRoot = createRoot(container as unknown as Element);
    act(() => {
      activeRoot!.render(
        <>
          <TopBar />
          <LayoutModule />
        </>,
      );
    });

    // Switch to Tracing, select Row1-01 on the floor plan, Set A = Row1-01, and run Trace.
    act(() => {
      clickButtonByText(container, 'Tracing');
    });
    selectRackOnPlan(container, 'Row1-01');
    act(() => {
      clickButtonByText(container, 'Set A = Row1-01');
    });
    act(() => {
      clickButtonByText(container, '⌖ Trace');
    });

    // Verify trace is listed and displayed on canvas, and add a block offset to ensure offsets are also purged.
    expect(useTraces.getState().traces).toHaveLength(1);
    expect(useTraces.getState().openId).toBe('trace');
    act(() => {
      useTraces.getState().setOffset('trace', 'rack:r', { dx: 40, dy: 20 });
    });
    expect(getSidebarTraceNames(container)).toEqual(['Row1-01 → all']);
    expect(getCanvasTitle(container)).toBe('New DC layout — Row1-01 → all');

    // Click Topbar "New", then click "+ New" in DC layouts sidebar (creating a fresh layout whose ID is also "dc-layout").
    act(() => {
      const topbar = container.queryAll((el) => el.classList.contains('project-menu'))[0];
      const newBtn = topbar.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'New')[0];
      newBtn.dispatch('click');
    });

    expect(useTraces.getState().traces).toEqual([]);
    expect(useTraces.getState().openId).toBeUndefined();
    expect(useTraces.getState().offsets).toEqual({});

    act(() => {
      clickButtonByText(container, '+ New');
    });

    expect(useAppStore.getState().selected.layout).toBe('dc-layout');
    expect(container.querySelector('[data-dc-plan]')).not.toBeNull();
    expect(getCanvasTitle(container)).toBe('New DC layout');

    act(() => {
      clickButtonByText(container, 'Tracing');
    });
    expect(getSidebarTraceNames(container)).toEqual([]);
    expect(container.textContent).toContain('No traces yet: set A (and B) in the right panel and press Trace.');
    expect(getCanvasTitle(container)).toBe('New DC layout');
    expect(container.textContent).not.toContain('0 devices · 0 cables · 0 ports');

    // Even if the new project adds a rack with the same ID ("r"), stale A/B selections from Project 1 must NOT carry over.
    act(() => {
      useAppStore.getState().upsert('rackDesigns', torRack);
      useAppStore.getState().update('layouts', 'dc-layout', (l) => ({
        ...withColo(l, {
          rows: wiredLayout.colos[0]!.rows,
          sequence: ['row-1'],
        }),
        assignments: [{ id: 'r', rowId: 'row-1', startTile: 0, designId: 'tor-rack', label: 'Row1-01' }],
      }));
    });
    const traceBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('⌖ Trace'))[0];
    expect(traceBtn.disabled).toBe(true);
    const sideHeads = container.queryAll((el) => el.classList.contains('cross-side-head')).map((h) => h.textContent);
    expect(sideHeads.every((t) => t.includes('not set'))).toBe(true);
  });

  it('clears stale Traces and A/B selections on Topbar Open of another project sharing layout ID "dc-layout", showing the new floor plan', async () => {
    const torRack = buildSwitchRackDesign('tor-rack', 'Tor Rack', 'TOR');
    const leafRack = buildSwitchRackDesign('leaf-rack', 'Leaf Rack', 'LEAF');
    const wiredLayout = buildWiredLayout('dc-layout', 'Campus A Floor');

    useAppStore.getState().setProject({
      ...emptyProjectWithTestDevices(),
      name: 'Campus A',
      rackDesigns: [torRack, leafRack],
      layouts: [wiredLayout],
    });
    useAppStore.getState().setTab('layout');
    useAppStore.getState().select('layout', 'dc-layout');

    const container = installFakeDom();
    activeRoot = createRoot(container as unknown as Element);
    act(() => {
      activeRoot!.render(
        <>
          <TopBar />
          <LayoutModule />
        </>,
      );
    });

    // Set A = Row1-01 in Tracing mode and run Trace on Campus A.
    act(() => {
      clickButtonByText(container, 'Tracing');
    });
    selectRackOnPlan(container, 'Row1-01');
    act(() => {
      clickButtonByText(container, 'Set A = Row1-01');
    });
    act(() => {
      clickButtonByText(container, '⌖ Trace');
    });
    expect(getCanvasTitle(container)).toBe('Campus A Floor — Row1-01 → all');
    expect(container.textContent).toContain('1 links traced.');

    // Prepare Campus B file whose layout ALSO uses `"id": "dc-layout"` and has a rack `"r"` (`HallB-01`).
    const campusBLayout: DcLayout = {
      ...withColo(newLayout('dc-layout', 'Campus B Floor'), {
        rows: wiredLayout.colos[0]!.rows,
        sequence: ['row-1'],
      }),
      assignments: [{ id: 'r', rowId: 'row-1', startTile: 0, designId: 'tor-rack', label: 'HallB-01' }],
    };
    const campusBProject: Project = {
      ...emptyProjectWithTestDevices(),
      name: 'Campus B',
      rackDesigns: [torRack],
      layouts: [campusBLayout],
    };
    projectFiles.openFile = async () => ({
      ref: { name: 'campus-b.dclab.json' },
      text: serializeProject(campusBProject),
    });

    act(() => {
      const topbar = container.queryAll((el) => el.classList.contains('project-menu'))[0];
      const caret = topbar.queryAll((el) => el.getAttribute('aria-label') === 'Open menu')[0];
      caret.dispatch('click');
    });
    await act(async () => {
      const topbar = container.queryAll((el) => el.classList.contains('project-menu'))[0];
      const openFileBtn = topbar.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('Open file…'))[0];
      openFileBtn.dispatch('click');
    });

    expect(useAppStore.getState().project.name).toBe('Campus B');
    expect(useTraces.getState().traces).toEqual([]);
    expect(useTraces.getState().openId).toBeUndefined();
    expect(getSidebarTraceNames(container)).toEqual([]);
    expect(getCanvasTitle(container)).toBe('Campus B Floor');
    expect(container.textContent).not.toContain('0 devices · 0 cables · 0 ports');
    expect(container.textContent).not.toContain('1 links traced.');

    // Even though Campus B Floor has assignment `id: "r"` (`HallB-01`), A/B sides must be unset (`not set`) and Trace disabled!
    const traceBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('⌖ Trace'))[0];
    expect(traceBtn.disabled).toBe(true);
    const sideHeads = container.queryAll((el) => el.classList.contains('cross-side-head')).map((h) => h.textContent);
    expect(sideHeads.every((t) => t.includes('not set'))).toBe(true);
  });

  it('purges deleted layout traces on Sidebar Delete -> + New while preserving traces of other layouts and pruning deleted racks inside a layout', () => {
    const torRack = buildSwitchRackDesign('tor-rack', 'Tor Rack', 'TOR');
    const leafRack = buildSwitchRackDesign('leaf-rack', 'Leaf Rack', 'LEAF');
    const layout1 = buildWiredLayout('dc-layout', 'New DC layout');
    const layout2 = buildWiredLayout('dc-layout-2', 'Hall 2');

    useAppStore.getState().setProject({
      ...emptyProjectWithTestDevices(),
      rackDesigns: [torRack, leafRack],
      layouts: [layout1, layout2],
    });
    useAppStore.getState().setTab('layout');
    useAppStore.getState().select('layout', 'dc-layout-2');

    const container = installFakeDom();
    activeRoot = createRoot(container as unknown as Element);
    act(() => {
      activeRoot!.render(<LayoutModule />);
    });

    // 1. Run a trace on `dc-layout-2` first.
    act(() => {
      clickButtonByText(container, 'Tracing');
    });
    selectRackOnPlan(container, 'Row1-01');
    act(() => {
      clickButtonByText(container, 'Set A = Row1-01');
    });
    act(() => {
      clickButtonByText(container, '⌖ Trace');
    });
    expect(getCanvasTitle(container)).toBe('Hall 2 — Row1-01 → all');

    // 2. Switch to `dc-layout` in the sidebar: open trace closes (`New DC layout` DC plan shown), then enter `Tracing`.
    act(() => {
      const item1 = container.queryAll(
        (el) =>
          el.classList.contains('sidebar-item') &&
          !el.classList.contains('sidebar-subitem') &&
          el.textContent.includes('New DC layout'),
      )[0];
      item1.dispatch('click');
    });
    expect(getCanvasTitle(container)).toBe('New DC layout');
    expect(container.querySelector('[data-dc-plan]')).not.toBeNull();
    act(() => {
      clickButtonByText(container, 'Tracing');
    });
    expect(getSidebarTraceNames(container)).toEqual([]);

    // Run a trace on `dc-layout` as well.
    selectRackOnPlan(container, 'Row1-01');
    act(() => {
      clickButtonByText(container, 'Set A = Row1-01');
    });
    act(() => {
      clickButtonByText(container, '⌖ Trace');
    });
    expect(useTraces.getState().traces).toHaveLength(2);
    expect(getCanvasTitle(container)).toBe('New DC layout — Row1-01 → all');

    // 3. Select top-level `dc-layout` in the sidebar, delete it via Sidebar Delete (`✕`), then click `+ New` (which recreates ID `"dc-layout"`!).
    act(() => {
      const item1 = container.queryAll(
        (el) =>
          el.classList.contains('sidebar-item') &&
          !el.classList.contains('sidebar-subitem') &&
          el.textContent.includes('New DC layout'),
      )[0];
      item1.dispatch('click');
    });
    act(() => {
      const delBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.getAttribute('aria-label') === 'Delete')[0];
      expect(delBtn.disabled).toBe(false);
      delBtn.dispatch('click');
    });
    // `dc-layout`'s trace is gone, while `dc-layout-2`'s trace remains intact!
    expect(useTraces.getState().traces.map((t) => t.layoutId)).toEqual(['dc-layout-2']);
    expect(useTraces.getState().openId).toBeUndefined();

    act(() => {
      clickButtonByText(container, '+ New');
    });
    expect(useAppStore.getState().selected.layout).toBe('dc-layout');
    expect(getCanvasTitle(container)).toBe('New DC layout');
    act(() => {
      clickButtonByText(container, 'Tracing');
    });
    expect(getSidebarTraceNames(container)).toEqual([]);
    expect(container.textContent).not.toContain('0 devices · 0 cables · 0 ports');

    // 4. Switch to `dc-layout-2`'s colo in the sidebar (keeping Tracing active), set A = Row1-01, then delete rack `r` -> A side unsets and Trace disables.
    act(() => {
      const hall2Item = container.queryAll(
        (el) =>
          el.classList.contains('sidebar-item') &&
          !el.classList.contains('sidebar-subitem') &&
          el.textContent.includes('Hall 2'),
      )[0];
      const hall2Colo = hall2Item.nextSibling as typeof hall2Item;
      hall2Colo.dispatch('click');
    });
    expect(getSidebarTraceNames(container)).toEqual(['Row1-01 → all']);
    expect(getCanvasTitle(container)).toBe('Hall 2');

    selectRackOnPlan(container, 'Row1-01');
    act(() => {
      clickButtonByText(container, 'Set A = Row1-01');
    });
    expect(container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('⌖ Trace'))[0].disabled).toBe(false);

    act(() => {
      useAppStore.getState().update('layouts', 'dc-layout-2', (l) => ({
        ...l,
        assignments: l.assignments.filter((a) => a.id !== 'r'),
      }));
    });
    expect(container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('⌖ Trace'))[0].disabled).toBe(true);
    expect(container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '⇄')[0].disabled).toBe(true);
  });

  it('reconciles saved traces on cable removal, rack relabeling, and peer rack deletion without drawing deleted cables or leaving 0-cable traces', () => {
    const torRack = buildSwitchRackDesign('tor-rack', 'Tor Rack', 'TOR');
    const leafRack = buildSwitchRackDesign('leaf-rack', 'Leaf Rack', 'LEAF');
    const base = buildWiredLayout('dc-layout', 'New DC layout');
    const twoPeerLayout: DcLayout = {
      ...withColo(base, {
        rows: base.colos[0]!.rows.map((r) => ({ ...r, tileCount: 4 })),
      }),
      assignments: [
        ...base.assignments,
        { id: 'r-3', rowId: 'row-1', startTile: 2, designId: 'leaf-rack', label: 'Row1-03' },
      ],
      crossCables: [
        ...(base.crossCables ?? []),
        {
          id: 'xc-2',
          mediaId: 'dac-400g-qsfpdd',
          from: [{ assignmentId: 'r', placementId: 'sw-1', portRef: 'qsfpdd/2', connector: 1 }],
          to: [{ assignmentId: 'r-3', placementId: 'sw-1', portRef: 'qsfpdd/1', connector: 1 }],
        },
      ],
    };

    useAppStore.getState().setProject({
      ...emptyProjectWithTestDevices(),
      rackDesigns: [
        {
          ...torRack,
          crossRack: [
            ...(torRack.crossRack ?? []),
            { placementId: 'sw-1', portRef: 'qsfpdd/2', connector: 1 },
          ],
        },
        leafRack,
      ],
      layouts: [twoPeerLayout],
    });
    useAppStore.getState().setTab('layout');
    useAppStore.getState().select('layout', 'dc-layout');

    const container = installFakeDom();
    activeRoot = createRoot(container as unknown as Element);
    act(() => {
      activeRoot!.render(<LayoutModule />);
    });

    // 1. Trace Row1-01 -> all (2 cross-rack cables: xc-1 to Row1-02 and xc-2 to Row1-03).
    act(() => {
      clickButtonByText(container, 'Tracing');
    });
    selectRackOnPlan(container, 'Row1-01');
    act(() => {
      clickButtonByText(container, 'Set A = Row1-01');
    });
    act(() => {
      clickButtonByText(container, '⌖ Trace');
    });
    act(() => {
      useTraces.getState().setOffset('trace', 'r@0', { dx: 25, dy: 15 });
    });

    const getSidebarTraceBadges = () =>
      container
        .queryAll((el) => el.classList.contains('palette'))[0]
        ?.queryAll((el) => el.classList.contains('palette-item'))
        .map((item) => item.queryAll((c) => c.classList.contains('badge'))[0]?.textContent ?? '') ?? [];

    expect(getSidebarTraceNames(container)).toEqual(['Row1-01 → all']);
    expect(getSidebarTraceBadges()).toEqual(['2']);
    expect(getCanvasTitle(container)).toBe('New DC layout — Row1-01 → all');
    expect(container.textContent).toContain('Row1-01 → all · 3 devices · 2 cables · 2 ports');

    // 2. Remove cable xc-1 (leaving only xc-2 to Row1-03) and relabel Row1-01 -> Core-01.
    act(() => {
      useAppStore.getState().update('layouts', 'dc-layout', (l) => ({
        ...l,
        crossCables: (l.crossCables ?? []).filter((c) => c.id !== 'xc-1'),
        assignments: l.assignments.map((a) => (a.id === 'r' ? { ...a, label: 'Core-01' } : a)),
      }));
    });

    expect(getSidebarTraceNames(container)).toEqual(['Core-01 → all']);
    expect(getSidebarTraceBadges()).toEqual(['1']);
    expect(getCanvasTitle(container)).toBe('New DC layout — Core-01 → all');
    expect(container.textContent).toContain('Core-01 → all · 2 devices · 1 cables · 1 ports');
    expect(container.textContent).not.toContain('Row1-02');

    // 3. Delete peer rack Row1-03 (removing the last remaining connection -> 0 live links):
    //    trace is pruned, badge/blank 0-cable TraceView never lingers, and block offsets are cleaned up.
    act(() => {
      useAppStore.getState().update('layouts', 'dc-layout', (l) => ({
        ...l,
        assignments: l.assignments.filter((a) => a.id !== 'r-3'),
      }));
    });

    expect(useTraces.getState().traces).toEqual([]);
    expect(useTraces.getState().openId).toBeUndefined();
    expect(useTraces.getState().offsets).toEqual({});
    expect(getSidebarTraceNames(container)).toEqual([]);
    expect(getCanvasTitle(container)).toBe('New DC layout');
    expect(container.textContent).not.toContain('0 devices · 0 cables · 0 ports');
  });

  it('hides floor-plan edit and view controls and blocks floor-plan shortcuts while a Topo tracing diagram is open, restoring them on return to the plan', () => {
    const torRack = buildSwitchRackDesign('tor-rack', 'Tor Rack', 'TOR');
    const leafRack = buildSwitchRackDesign('leaf-rack', 'Leaf Rack', 'LEAF');
    const base = newLayout('dc-layout', 'New DC layout');
    const initialLayout: DcLayout = {
      ...withColo(base, {
        rows: [
          {
            id: 'row-1',
            name: 'Row1',
            tileCount: 12,
            tileWidthMm: 600,
            tileDepthMm: 1200,
            powerBudgetKw: 400,
            frontFacing: 'west',
          },
        ],
        sequence: ['row-1'],
      }),
      assignments: [
        { id: 'r-1', rowId: 'row-1', startTile: 0, designId: 'tor-rack', label: 'C01-Row1-01' },
        { id: 'r-3', rowId: 'row-1', startTile: 2, designId: 'leaf-rack', label: 'C01-Row1-03' },
      ],
    };

    const container = installFakeDom();
    const win = container.ownerDocument.defaultView as {
      dispatch(type: string, init?: Record<string, unknown>): void;
    };

    useAppStore.getState().setProject({
      ...emptyProjectWithTestDevices(),
      rackDesigns: [torRack, leafRack],
      layouts: [initialLayout],
    });
    // Commit cross-rack cable as a real store update so `past` is non-empty (`Undo` enabled on the floor plan).
    useAppStore.getState().update('layouts', 'dc-layout', (l) => ({
      ...l,
      crossCables: [
        {
          id: 'xc-1',
          mediaId: 'dac-400g-qsfpdd',
          from: [{ assignmentId: 'r-1', placementId: 'sw-1', portRef: 'qsfpdd/1', connector: 1 }],
          to: [{ assignmentId: 'r-3', placementId: 'sw-1', portRef: 'qsfpdd/1', connector: 1 }],
        },
      ],
    }));
    useAppStore.getState().setTab('layout');
    useAppStore.getState().select('layout', 'dc-layout');

    activeRoot = createRoot(container as unknown as Element);
    act(() => {
      activeRoot!.render(<LayoutModule />);
    });

    const getToolbarButtons = () => {
      const toolbar = container.queryAll((el) => el.classList.contains('canvas-toolbar'))[0];
      return (toolbar?.queryAll((el) => el.tagName === 'BUTTON') ?? []).map((b) => [b.textContent.trim(), b.disabled] as const);
    };

    // 1. Switch to Tracing (floor plan still visible before opening a trace): floor-plan edit & view controls are present.
    act(() => {
      clickButtonByText(container, 'Tracing');
    });
    selectRackOnPlan(container, 'C01-Row1-01');
    act(() => {
      clickButtonByText(container, 'Set A = C01-Row1-01');
    });
    selectRackOnPlan(container, 'C01-Row1-03');
    act(() => {
      clickButtonByText(container, 'Set B = C01-Row1-03');
    });

    expect(getToolbarButtons()).toEqual([
      ['+ Add ▾', false],
      ['Duplicate', false],
      ['Delete', false],
      ['Undo', false],
      ['Export SVG', false],
      ['Layout', false],
      ['Cabling', false],
      ['Tracing', false],
      ['View 4/4 ▾', false],
      ['⟲', false],
      ['⟳ 90°', false],
      ['−', false],
      ['41%', false],
      ['+', false],
      ['⤢', false],
    ]);

    // 2. Click `⌖ Trace` to open `New DC layout — C01-Row1-01 → C01-Row1-03` on the canvas (hiding the floor plan).
    act(() => {
      clickButtonByText(container, '⌖ Trace');
    });
    expect(getCanvasTitle(container)).toBe('New DC layout — C01-Row1-01 → C01-Row1-03');
    expect(getSidebarTraceNames(container)).toEqual(['C01-Row1-01 → C01-Row1-03']);

    // Floor-plan edit actions (`+ Add ▾`, `Duplicate`, `Delete`, `Undo`) and floor-plan view controls (`View 4/4 ▾`, `⟲`, `⟳ 90°`) are hidden.
    expect(getToolbarButtons()).toEqual([
      ['Export SVG', false],
      ['Hide pass-through', false],
      ['↺ Reset layout', true],
      ['Layout', false],
      ['Cabling', false],
      ['Tracing', false],
      ['−', false],
      ['100%', false],
      ['+', false],
      ['⤢', false],
    ]);

    // `Set A` and `Set B` do not offer the hidden floor plan's stale selection (`C01-Row1-03`), while `⇄` and `⌖ Trace` stay active.
    const setABtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim().startsWith('Set A'))[0]!;
    const setBBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim().startsWith('Set B'))[0]!;
    const swapBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '⇄')[0]!;
    const traceBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '⌖ Trace')[0]!;
    expect(setABtn.textContent.trim()).toBe('Set A');
    expect(setABtn.disabled).toBe(true);
    expect(setBBtn.textContent.trim()).toBe('Set B');
    expect(setBBtn.disabled).toBe(true);
    expect(swapBtn.disabled).toBe(false);
    expect(traceBtn.disabled).toBe(false);

    // 3. Arrange a trace block and press `Delete`, `Ctrl+D`, `Meta+D`, `Ctrl+Z`, and `Ctrl+Y`: hidden floor plan and trace stay untouched.
    act(() => {
      useTraces.getState().setOffset('trace', 'r-1@0', { dx: 48, dy: 24 });
    });
    expect(
      container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '↺ Reset layout')[0]?.disabled,
    ).toBe(false);

    const pastBeforeKeys = useAppStore.getState().past.length;
    act(() => {
      win.dispatch('keydown', { key: 'Delete' });
      win.dispatch('keydown', { key: 'd', ctrlKey: true });
      win.dispatch('keydown', { key: 'd', metaKey: true });
      win.dispatch('keydown', { key: 'z', ctrlKey: true });
      win.dispatch('keydown', { key: 'y', ctrlKey: true });
    });

    const liveLayoutDuringTrace = useAppStore.getState().project.layouts[0]!;
    expect(liveLayoutDuringTrace.assignments.map((a) => a.label)).toEqual(['C01-Row1-01', 'C01-Row1-03']);
    expect(liveLayoutDuringTrace.crossCables).toHaveLength(1);
    expect(useAppStore.getState().past.length).toBe(pastBeforeKeys);
    expect(useTraces.getState().traces).toHaveLength(1);
    expect(useTraces.getState().openId).toBe('trace');
    expect(useTraces.getState().offsets.trace).toEqual({ 'r-1@0': { dx: 48, dy: 24 } });
    expect(getCanvasTitle(container)).toBe('New DC layout — C01-Row1-01 → C01-Row1-03');
    expect(getSidebarTraceNames(container)).toEqual(['C01-Row1-01 → C01-Row1-03']);

    // `↺ Reset layout` resets the trace block positions cleanly while keeping the trace open.
    act(() => {
      clickButtonByText(container, '↺ Reset layout');
    });
    expect(useTraces.getState().offsets.trace).toEqual({});

    // 4. Click the active trace in `Traces` to return to the floor plan: floor-plan controls, selection, and shortcuts are restored.
    act(() => {
      const traceRow = container.queryAll((el) => el.classList.contains('palette-item'))[0]!;
      traceRow.dispatch('click');
    });
    expect(useTraces.getState().openId).toBeUndefined();
    expect(getCanvasTitle(container)).toBe('New DC layout');
    expect(getToolbarButtons()).toEqual([
      ['+ Add ▾', false],
      ['Duplicate', false],
      ['Delete', false],
      ['Undo', false],
      ['Export SVG', false],
      ['Layout', false],
      ['Cabling', false],
      ['Tracing', false],
      ['View 4/4 ▾', false],
      ['⟲', false],
      ['⟳ 90°', false],
      ['−', false],
      ['41%', false],
      ['+', false],
      ['⤢', false],
    ]);

    // `Ctrl+D` now duplicates `C01-Row1-03` on the visible floor plan without wiping the trace, and `Delete` removes the copy.
    act(() => {
      win.dispatch('keydown', { key: 'd', ctrlKey: true });
    });
    expect(useAppStore.getState().project.layouts[0]!.assignments.map((a) => a.label)).toEqual([
      'C01-Row1-01',
      'C01-Row1-03',
      'C01-Row1-04',
    ]);
    act(() => {
      win.dispatch('keydown', { key: 'Delete' });
    });
    expect(useAppStore.getState().project.layouts[0]!.assignments.map((a) => a.label)).toEqual([
      'C01-Row1-01',
      'C01-Row1-03',
    ]);
    expect(getSidebarTraceNames(container)).toEqual(['C01-Row1-01 → C01-Row1-03']);
  });
});
