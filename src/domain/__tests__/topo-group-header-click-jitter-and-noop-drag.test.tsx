import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { serializeProject } from '../project/serializer';
import { emptyProject, type Project } from '../project/types';
import { SAMPLE_TOPOLOGY } from '../topo/sample';
import { topologyView } from '../topo/virtual';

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
  key?: string;
  target: FakeNode;
  srcElement: FakeNode;
  currentTarget: unknown;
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

  contains(other: unknown): boolean {
    let cur = other instanceof FakeNode ? other : null;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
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
  dataset: Record<string, string> = {};
  disabled = false;
  checked = false;
  defaultSelected = false;
  multiple = false;
  type = '';
  oninput: unknown = null;
  onchange: unknown = null;
  selectionStart: number | null = null;
  selectionEnd: number | null = null;
  scrollTop = 0;
  scrollLeft = 0;
  clientWidth = 596;
  clientHeight = 757;
  private _selected = false;
  private _value = '';
  private _innerHtml = '';
  private attrs = new Map<string, string>();
  private capturedPointers = new Set<number>();

  constructor(tag: string, ownerDocument: FakeDocument, isSvg = false) {
    const normalized = isSvg ? tag : tag.toUpperCase();
    super(1, normalized, ownerDocument);
    this.tagName = normalized;
    if (this.tagName === 'INPUT') this.type = 'text';
  }

  get attributes(): { name: string; value: string }[] {
    return [...this.attrs.entries()].map(([name, value]) => ({ name, value }));
  }

  getAttributeNames(): string[] {
    return [...this.attrs.keys()];
  }

  get innerHTML(): string {
    return this._innerHtml;
  }

  set innerHTML(v: string) {
    this._innerHtml = String(v);
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
  }

  override get textContent(): string {
    if (this._innerHtml) {
      return this._innerHtml.replace(/<[^>]*>/g, '');
    }
    return super.textContent;
  }

  override set textContent(v: string) {
    this._innerHtml = '';
    super.textContent = v;
  }

  get options(): FakeElement[] {
    return this.childNodes.filter((c): c is FakeElement => c instanceof FakeElement && c.tagName === 'OPTION');
  }

  get selected(): boolean {
    return this._selected;
  }

  set selected(v: boolean) {
    const next = Boolean(v);
    if (
      next &&
      this.tagName === 'OPTION' &&
      this.parentNode instanceof FakeElement &&
      this.parentNode.tagName === 'SELECT' &&
      !this.parentNode.multiple
    ) {
      for (const opt of this.parentNode.options) {
        if (opt !== this) opt._selected = false;
      }
    }
    this._selected = next;
  }

  get value(): string {
    if (this.tagName === 'SELECT') {
      const sel = this.options.find((o) => o._selected) ?? this.options[0];
      return sel ? sel.value : '';
    }
    if (this.tagName === 'OPTION') {
      return this.attrs.get('value') ?? this.textContent;
    }
    return this._value;
  }

  set value(v: string) {
    const str = String(v);
    if (this.tagName === 'SELECT') {
      for (const opt of this.options) {
        opt._selected = opt.value === str;
      }
      return;
    }
    this._value = str;
  }

  get defaultValue(): string {
    return this._value;
  }

  set defaultValue(v: string) {
    this._value = String(v);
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
    } else if (name === 'value' && this.tagName === 'OPTION') {
      this._value = str;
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

  matchesSelector(selector: string): boolean {
    return selector
      .split(',')
      .map((s) => s.trim())
      .some((part) => {
        if (!part) return false;
        if (part.startsWith('.')) return this.classList.contains(part.slice(1));
        return this.tagName.toLowerCase() === part.toLowerCase();
      });
  }

  closest(selector: string): FakeElement | null {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
    let cur: FakeNode | null = this;
    while (cur) {
      if (cur instanceof FakeElement && cur.matchesSelector(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  getScreenCTM() {
    if (this.tagName.toLowerCase() !== 'svg') return null;
    const zoomEl = this.closest('.canvas-zoom');
    const rawZoom = zoomEl ? Number(zoomEl.style.zoom) : NaN;
    const scale = Number.isFinite(rawZoom) && rawZoom > 0 ? rawZoom : 1;
    return {
      a: scale,
      b: 0,
      c: 0,
      d: scale,
      e: 0,
      f: 0,
      inverse() {
        return { a: 1 / scale, b: 0, c: 0, d: 1 / scale, e: 0, f: 0 };
      },
    };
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
    return { x: 0, y: 0, left: 0, top: 0, right: 1440, bottom: 757, width: 1440, height: 757, toJSON: () => ({}) };
  }

  focus(): void {
    this.ownerDocument.activeElement = this;
    this.dispatch('focus', { bubbles: false });
    this.dispatch('focusin', { bubbles: true });
  }

  blur(): void {
    if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null;
    this.dispatch('blur', { bubbles: false });
    this.dispatch('focusout', { bubbles: true });
  }

  click(): void {
    this.dispatch('click', { bubbles: true });
  }

  dispatch(
    type: string,
    init: {
      bubbles?: boolean;
      button?: number;
      buttons?: number;
      detail?: number;
      pointerId?: number;
      clientX?: number;
      clientY?: number;
      key?: string;
    } = {},
  ): void {
    if (this.disabled) return;
    const bubbles = init.bubbles ?? true;
    const chain: FakeNode[] = [];
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
    for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) {
      chain.push(cur);
    }
    let stopped = false;
    const ev: FakeDomEvent = {
      type,
      bubbles,
      cancelable: true,
      defaultPrevented: false,
      button: init.button ?? 0,
      buttons: init.buttons ?? 0,
      detail: init.detail ?? 1,
      pointerId: init.pointerId ?? 1,
      clientX: init.clientX ?? 0,
      clientY: init.clientY ?? 0,
      key: init.key,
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
      ev.currentTarget = chain[i]!;
      chain[i]!.invokeListeners(type, true, ev);
    }
    if (bubbles) {
      for (let i = 0; i < chain.length && !stopped; i += 1) {
        ev.currentTarget = chain[i]!;
        chain[i]!.invokeListeners(type, false, ev);
      }
      if (!stopped) {
        ev.currentTarget = this.ownerDocument.defaultView;
        this.ownerDocument.dispatchWindowEvent(type, ev);
      }
    } else if (!stopped) {
      ev.currentTarget = this;
      this.invokeListeners(type, false, ev);
    }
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

class FakeIFrameElement extends FakeElement {}

class FakeDocument extends FakeNode {
  body: FakeElement;
  documentElement: FakeElement;
  activeElement: FakeElement | null = null;
  oninput: null = null;
  HTMLIFrameElement = FakeIFrameElement;
  defaultView: Record<string, unknown> & {
    dispatch(
      type: string,
      init?: { clientX?: number; clientY?: number; button?: number; buttons?: number; pointerId?: number; key?: string },
    ): void;
  };
  private windowListeners = new Map<string, Listener[]>();

  constructor() {
    super(9, '#document', null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.body);
    this.defaultView = {
      document: this,
      Element: FakeElement,
      HTMLIFrameElement: FakeIFrameElement,
      HTMLElement: FakeElement,
      HTMLInputElement: FakeElement,
      HTMLTextAreaElement: FakeElement,
      HTMLSelectElement: FakeElement,
      SVGElement: FakeElement,
      Event: class {},
      addEventListener: (type: string, fn: Listener) => {
        const list = this.windowListeners.get(type) ?? [];
        list.push(fn);
        this.windowListeners.set(type, list);
      },
      removeEventListener: (type: string, fn: Listener) => {
        const list = this.windowListeners.get(type);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      },
      dispatch: (
        type: string,
        init: { clientX?: number; clientY?: number; button?: number; buttons?: number; pointerId?: number; key?: string } = {},
      ) => {
        const ev: FakeDomEvent = {
          type,
          bubbles: true,
          cancelable: true,
          defaultPrevented: false,
          button: init.button ?? 0,
          buttons: init.buttons ?? 0,
          detail: 1,
          pointerId: init.pointerId ?? 1,
          clientX: init.clientX ?? 0,
          clientY: init.clientY ?? 0,
          key: init.key,
          target: this.body,
          srcElement: this.body,
          currentTarget: this.defaultView,
          preventDefault() {
            this.defaultPrevented = true;
          },
          stopPropagation() {},
        };
        this.dispatchWindowEvent(type, ev);
      },
      ResizeObserver: class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
      requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(0), 0),
      cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    };
  }

  dispatchWindowEvent(type: string, ev: FakeDomEvent): void {
    const list = this.windowListeners.get(type);
    if (!list) return;
    for (const fn of [...list]) fn(ev);
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this, false);
  }

  createElementNS(ns: string, tag: string): FakeElement {
    return new FakeElement(tag, this, ns.includes('svg'));
  }

  createTextNode(text: string): FakeText {
    return new FakeText(text, this);
  }
}

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(k: string) {
      return store.get(k) ?? null;
    },
    key(i: number) {
      return [...store.keys()][i] ?? null;
    },
    removeItem(k: string) {
      store.delete(k);
    },
    setItem(k: string, v: string) {
      store.set(k, String(v));
    },
  };
}

class FakeDOMPoint {
  readonly x: number;
  readonly y: number;
  constructor(x = 0, y = 0) {
    this.x = x;
    this.y = y;
  }
  matrixTransform(m: { a: number; b: number; c: number; d: number; e: number; f: number }): FakeDOMPoint {
    return new FakeDOMPoint(this.x * m.a + this.y * m.c + m.e, this.x * m.b + this.y * m.d + m.f);
  }
}

let cleanupGlobals: (() => void) | null = null;
let unmountActiveRoot: (() => void) | null = null;

function installFakeDom(): { doc: FakeDocument; container: FakeElement } {
  const doc = new FakeDocument();
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  const g = globalThis as Record<string, unknown>;
  const prevWindow = g.window;
  const prevDocument = g.document;
  const prevLocalStorage = g.localStorage;
  const prevDomPoint = g.DOMPoint;
  const prevActEnv = g.IS_REACT_ACT_ENVIRONMENT;

  g.localStorage = createMemoryStorage();
  g.window = doc.defaultView;
  g.document = doc;
  g.DOMPoint = FakeDOMPoint;
  g.IS_REACT_ACT_ENVIRONMENT = true;

  cleanupGlobals = () => {
    if (prevWindow === undefined) delete g.window;
    else g.window = prevWindow;
    if (prevDocument === undefined) delete g.document;
    else g.document = prevDocument;
    if (prevLocalStorage === undefined) delete g.localStorage;
    else g.localStorage = prevLocalStorage;
    if (prevDomPoint === undefined) delete g.DOMPoint;
    else g.DOMPoint = prevDomPoint;
    if (prevActEnv === undefined) delete g.IS_REACT_ACT_ENVIRONMENT;
    else g.IS_REACT_ACT_ENVIRONMENT = prevActEnv;
  };
  return { doc, container };
}

afterEach(async () => {
  if (unmountActiveRoot) {
    await act(async () => {
      unmountActiveRoot?.();
    });
    unmountActiveRoot = null;
  }
  if (cleanupGlobals) {
    cleanupGlobals();
    cleanupGlobals = null;
  }
});

describe('Topo Builder group header and collapsed box click jitter vs drag', () => {
  it('selects/toggles expanded group headers and collapsed group boxes at 28% fit zoom across 1-4px pointer jitter without moving boxes, dirtying saved projects, or pushing undo history', async () => {
    const { doc, container } = installFakeDom();
    const { createRoot } = await import('react-dom/client');
    const { useAppStore } = await import('../../state/store');
    const { TopoModule } = await import('../../features/topo/topo-module');

    const prevState = useAppStore.getState();
    const prevProject = prevState.project;
    const prevSelected = prevState.selected;
    const prevFile = prevState.file;
    const prevSavedProject = prevState.savedProject;
    const prevPast = prevState.past;
    const prevFuture = prevState.future;

    try {
      const initialProject: Project = {
        ...emptyProject('Acme Topo'),
        topologies: [
          {
            id: 'topology',
            source: SAMPLE_TOPOLOGY,
          },
        ],
      };
      useAppStore.getState().setProject(initialProject);
      useAppStore.getState().select('topo', 'topology');
      const savedSnapshot = useAppStore.getState().project;
      useAppStore.getState().bindFile({ name: 'acme-topo.dclab.json' }, savedSnapshot);
      const baselinePastLen = useAppStore.getState().past.length;
      const isDirty = () => useAppStore.getState().project !== useAppStore.getState().savedProject;

      const root = createRoot(container as unknown as Element);
      unmountActiveRoot = () => root.unmount();

      act(() => {
        root.render(<TopoModule />);
      });

      const zoomBtn = container.queryAll(
        (el) => el.tagName === 'BUTTON' && el.getAttribute('aria-label') === 'Reset zoom',
      )[0]!;
      expect(zoomBtn).toBeDefined();
      expect(zoomBtn.textContent).toBe('28%');

      const findGroupBoxG = (groupName: string): FakeElement => {
        const drawing = container.queryAll((el) => el.tagName === 'svg' && el.classList.contains('drawing'))[0]!;
        const hit = drawing.childNodes.find(
          (c): c is FakeElement =>
            c instanceof FakeElement &&
            c.tagName === 'g' &&
            c.childNodes.some(
              (t) => t instanceof FakeElement && t.tagName === 'text' && t.textContent.startsWith(`${groupName} · `),
            ),
        );
        expect(hit).toBeDefined();
        return hit!;
      };

      const findDragRect = (boxG: FakeElement): FakeElement =>
        boxG.childNodes.find(
          (c): c is FakeElement => c instanceof FakeElement && c.tagName === 'rect' && c.textContent.includes('Drag to move'),
        )!;

      const findCollapseToggle = (boxG: FakeElement): FakeElement =>
        boxG.childNodes.find(
          (c): c is FakeElement =>
            c instanceof FakeElement &&
            c.tagName === 'g' &&
            (c.textContent.includes('Collapse') || c.textContent.includes('Expand')),
        )!;

      const hasResetBoxPositionsInGroupsMenu = (): boolean => {
        const groupsBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Groups ▾')[0]!;
        act(() => {
          groupsBtn.click();
        });
        const present =
          container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Reset box positions').length > 0;
        act(() => {
          groupsBtn.click();
        });
        return present;
      };

      const isInspectorShowingGroup = (groupName: string): boolean =>
        container.queryAll(
          (el) => el.tagName === 'BUTTON' && el.getAttribute('title') === `Delete group ${groupName}`,
        ).length === 1;

      const isInspectorShowingDcSpec = (): boolean =>
        container.queryAll((el) => el.tagName === 'H3' && el.textContent === 'DC spec').length === 1;

      const clickHeaderWithJitter = (
        groupName: string,
        x0: number,
        y0: number,
        x1: number,
        y1: number,
        pointerId = 1,
      ) => {
        act(() => {
          const dragRect = findDragRect(findGroupBoxG(groupName));
          dragRect.dispatch('pointerdown', { button: 0, pointerId, clientX: x0, clientY: y0 });
          doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId, clientX: x1, clientY: y1 });
          doc.defaultView.dispatch('pointerup', { button: 0, pointerId, clientX: x1, clientY: y1 });
          dragRect.dispatch('click', { bubbles: true, button: 0, clientX: x1, clientY: y1 });
        });
      };

      const t0InitialTransform = findGroupBoxG('t0').getAttribute('transform');
      expect(isDirty()).toBe(false);
      expect(isInspectorShowingDcSpec()).toBe(true);
      expect(hasResetBoxPositionsInGroupsMenu()).toBe(false);

      // 1. Click `t0 · 32 tor` header at 28% zoom with 1px movement ((860, 303) -> (861, 303)):
      //    selects `t0` without moving the box, showing `Reset box positions`, marking dirty, or pushing undo.
      clickHeaderWithJitter('t0', 860, 303, 861, 303, 11);
      expect(isInspectorShowingGroup('t0')).toBe(true);
      expect(isInspectorShowingDcSpec()).toBe(false);
      expect(findGroupBoxG('t0').getAttribute('transform')).toBe(t0InitialTransform);
      expect(findGroupBoxG('t0').getAttribute('opacity')).toBe('1');
      expect(useAppStore.getState().project).toBe(savedSnapshot);
      expect(topologyView(useAppStore.getState().project.topologies[0]!.source)).toBeUndefined();
      expect(isDirty()).toBe(false);
      expect(useAppStore.getState().past).toHaveLength(baselinePastLen);
      expect(hasResetBoxPositionsInGroupsMenu()).toBe(false);

      // 2. Clicking `t0` header again with 1px movement toggles selection back to `DC spec`.
      clickHeaderWithJitter('t0', 860, 303, 860, 304, 12);
      expect(isInspectorShowingGroup('t0')).toBe(false);
      expect(isInspectorShowingDcSpec()).toBe(true);
      expect(useAppStore.getState().project).toBe(savedSnapshot);
      expect(isDirty()).toBe(false);

      // 3. Clicking `t0` header with 4px movement ((860, 303) -> (864, 303), ~14.3 SVG units at 28% zoom) still selects cleanly.
      clickHeaderWithJitter('t0', 860, 303, 864, 303, 13);
      expect(isInspectorShowingGroup('t0')).toBe(true);
      expect(findGroupBoxG('t0').getAttribute('transform')).toBe(t0InitialTransform);
      expect(useAppStore.getState().project).toBe(savedSnapshot);
      expect(isDirty()).toBe(false);
      expect(useAppStore.getState().past).toHaveLength(baselinePastLen);

      // 4. Collapse `t1` via `▾` (`▸ t1 · 32 leaf`, keeping diagram width & auto-fit zoom at `28%`), clear selection,
      //    and save project clean: clicking anywhere on the collapsed `t1` box with 1px and 4px movement at 28% zoom
      //    selects/toggles `t1` without adding offsets or dirtying.
      act(() => {
        findCollapseToggle(findGroupBoxG('t1')).click();
      });
      expect(findGroupBoxG('t1').textContent).toContain('▸');
      expect(zoomBtn.textContent).toBe('28%');
      act(() => {
        const paperRect = container
          .queryAll((el) => el.tagName === 'svg' && el.classList.contains('drawing'))[0]!
          .childNodes.find((c): c is FakeElement => c instanceof FakeElement && c.tagName === 'rect')!;
        paperRect.click();
      });
      expect(isInspectorShowingDcSpec()).toBe(true);

      const collapsedT1Saved = useAppStore.getState().project;
      expect(topologyView(collapsedT1Saved.topologies[0]!.source)).toEqual({ collapsed: ['t1'] });
      act(() => {
        useAppStore.getState().bindFile({ name: 'acme-topo.dclab.json' }, collapsedT1Saved);
      });
      const collapsedT1PastLen = useAppStore.getState().past.length;
      const collapsedT1Transform = findGroupBoxG('t1').getAttribute('transform');

      clickHeaderWithJitter('t1', 880, 210, 881, 210, 14);
      expect(isInspectorShowingGroup('t1')).toBe(true);
      expect(findGroupBoxG('t1').getAttribute('transform')).toBe(collapsedT1Transform);
      expect(useAppStore.getState().project).toBe(collapsedT1Saved);
      expect(isDirty()).toBe(false);
      expect(useAppStore.getState().past).toHaveLength(collapsedT1PastLen);

      clickHeaderWithJitter('t1', 880, 210, 884, 210, 15);
      expect(isInspectorShowingGroup('t1')).toBe(false);
      expect(isInspectorShowingDcSpec()).toBe(true);
      expect(useAppStore.getState().project).toBe(collapsedT1Saved);
      expect(isDirty()).toBe(false);

      // Collapse `t0` too (`▸ t0 · 32 tor`), step zoom out to `25%` (`1px = 4 SVG units`), and save clean:
      act(() => {
        findCollapseToggle(findGroupBoxG('t0')).click();
      });
      expect(findGroupBoxG('t0').textContent).toContain('▸');
      while (zoomBtn.textContent !== '25%') {
        const zoomOutBtn = container.queryAll(
          (el) => el.tagName === 'BUTTON' && el.getAttribute('aria-label') === 'Zoom out',
        )[0]!;
        act(() => {
          zoomOutBtn.click();
        });
      }
      expect(zoomBtn.textContent).toBe('25%');

      const collapsedSavedSnapshot = useAppStore.getState().project;
      expect(topologyView(collapsedSavedSnapshot.topologies[0]!.source)).toEqual({ collapsed: ['t1', 't0'] });
      act(() => {
        useAppStore.getState().bindFile({ name: 'acme-topo.dclab.json' }, collapsedSavedSnapshot);
      });
      const collapsedPastLen = useAppStore.getState().past.length;
      const collapsedTransform = findGroupBoxG('t0').getAttribute('transform');

      clickHeaderWithJitter('t0', 880, 310, 881, 310, 16);
      expect(isInspectorShowingGroup('t0')).toBe(true);
      expect(findGroupBoxG('t0').getAttribute('transform')).toBe(collapsedTransform);
      expect(useAppStore.getState().project).toBe(collapsedSavedSnapshot);
      expect(topologyView(useAppStore.getState().project.topologies[0]!.source)).toEqual({ collapsed: ['t1', 't0'] });
      expect(isDirty()).toBe(false);
      expect(useAppStore.getState().past).toHaveLength(collapsedPastLen);
      expect(topologyView(JSON.parse(serializeProject(useAppStore.getState().project)).topologies[0].source)).toEqual({
        collapsed: ['t1', 't0'],
      });

      // 5. Snap-back drag (> 4px out to +50px, then returned to origin):
      //    shows live drag opacity mid-gesture, suppresses post-drag click so `t0` stays selected, and commits zero view/undo changes.
      act(() => {
        const dragRect = findDragRect(findGroupBoxG('t0'));
        dragRect.dispatch('pointerdown', { button: 0, pointerId: 17, clientX: 880, clientY: 310 });
        doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 17, clientX: 930, clientY: 310 });
      });
      expect(findGroupBoxG('t0').getAttribute('opacity')).toBe('0.85');
      expect(findGroupBoxG('t0').getAttribute('transform')).not.toBe(collapsedTransform);

      act(() => {
        const dragRect = findDragRect(findGroupBoxG('t0'));
        doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 17, clientX: 880, clientY: 310 });
        doc.defaultView.dispatch('pointerup', { button: 0, pointerId: 17, clientX: 880, clientY: 310 });
        dragRect.dispatch('click', { bubbles: true, button: 0, clientX: 880, clientY: 310 });
      });
      expect(findGroupBoxG('t0').getAttribute('opacity')).toBe('1');
      expect(findGroupBoxG('t0').getAttribute('transform')).toBe(collapsedTransform);
      expect(isInspectorShowingGroup('t0')).toBe(true);
      expect(useAppStore.getState().project).toBe(collapsedSavedSnapshot);
      expect(isDirty()).toBe(false);
      expect(useAppStore.getState().past).toHaveLength(collapsedPastLen);

      // 6. `pointercancel` mid-drag aborts cleanly without committing offsets or blocking the next click.
      act(() => {
        const dragRect = findDragRect(findGroupBoxG('t0'));
        dragRect.dispatch('pointerdown', { button: 0, pointerId: 18, clientX: 880, clientY: 310 });
        doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 18, clientX: 940, clientY: 340 });
      });
      expect(findGroupBoxG('t0').getAttribute('opacity')).toBe('0.85');
      act(() => {
        doc.defaultView.dispatch('pointercancel', { pointerId: 18 });
      });
      expect(findGroupBoxG('t0').getAttribute('opacity')).toBe('1');
      expect(findGroupBoxG('t0').getAttribute('transform')).toBe(collapsedTransform);
      expect(useAppStore.getState().project).toBe(collapsedSavedSnapshot);
      expect(isDirty()).toBe(false);
      expect(useAppStore.getState().past).toHaveLength(collapsedPastLen);

      // 7. Intentional drag (+50px, +25px at 25% zoom -> +200, +100 SVG units) moves `t0`, keeps `t0` selected,
      //    marks project dirty, and records 1 undo step that restores clean saved state.
      act(() => {
        const dragRect = findDragRect(findGroupBoxG('t0'));
        dragRect.dispatch('pointerdown', { button: 0, pointerId: 19, clientX: 880, clientY: 310 });
        doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 19, clientX: 930, clientY: 335 });
        doc.defaultView.dispatch('pointerup', { button: 0, pointerId: 19, clientX: 930, clientY: 335 });
        dragRect.dispatch('click', { bubbles: true, button: 0, clientX: 930, clientY: 335 });
      });
      expect(isInspectorShowingGroup('t0')).toBe(true);
      expect(topologyView(useAppStore.getState().project.topologies[0]!.source)).toEqual({
        collapsed: ['t1', 't0'],
        offsets: { t0: { dx: 200, dy: 100 } },
      });
      expect(isDirty()).toBe(true);
      expect(useAppStore.getState().past).toHaveLength(collapsedPastLen + 1);

      act(() => {
        useAppStore.getState().undo();
      });
      expect(useAppStore.getState().project).toBe(collapsedSavedSnapshot);
      expect(isDirty()).toBe(false);

      // 8. Top-wall clamping on `t2` (laid out at y = 24): dragging far above y = 4 clamps offset at dy = -20 (y = 4),
      //    and dragging further up while already at y = 4 is a clean no-op with zero dead travel on a subsequent downward drag.
      act(() => {
        const dragRect = findDragRect(findGroupBoxG('t2'));
        dragRect.dispatch('pointerdown', { button: 0, pointerId: 20, clientX: 500, clientY: 100 });
        doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 20, clientX: 500, clientY: 40 });
        doc.defaultView.dispatch('pointerup', { button: 0, pointerId: 20, clientX: 500, clientY: 40 });
      });
      expect(topologyView(useAppStore.getState().project.topologies[0]!.source)).toEqual({
        collapsed: ['t1', 't0'],
        offsets: { t2: { dx: 0, dy: -20 } },
      });
      const wallSavedSnapshot = useAppStore.getState().project;
      act(() => {
        useAppStore.getState().bindFile({ name: 'acme-topo.dclab.json' }, wallSavedSnapshot);
      });
      const wallPastLen = useAppStore.getState().past.length;

      act(() => {
        const dragRect = findDragRect(findGroupBoxG('t2'));
        dragRect.dispatch('pointerdown', { button: 0, pointerId: 21, clientX: 500, clientY: 100 });
        doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 21, clientX: 500, clientY: 30 });
        doc.defaultView.dispatch('pointerup', { button: 0, pointerId: 21, clientX: 500, clientY: 30 });
      });
      expect(useAppStore.getState().project).toBe(wallSavedSnapshot);
      expect(isDirty()).toBe(false);
      expect(useAppStore.getState().past).toHaveLength(wallPastLen);

      // Dragging `t2` back down by +25px (+100 SVG units at 25% zoom) immediately lands at dy = +80 (-20 + 100), not stuck at y = 4.
      act(() => {
        const dragRect = findDragRect(findGroupBoxG('t2'));
        dragRect.dispatch('pointerdown', { button: 0, pointerId: 22, clientX: 500, clientY: 100 });
        doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 22, clientX: 500, clientY: 125 });
        doc.defaultView.dispatch('pointerup', { button: 0, pointerId: 22, clientX: 500, clientY: 125 });
      });
      expect(topologyView(useAppStore.getState().project.topologies[0]!.source)).toEqual({
        collapsed: ['t1', 't0'],
        offsets: { t2: { dx: 0, dy: 80 } },
      });
    } finally {
      if (unmountActiveRoot) {
        await act(async () => {
          unmountActiveRoot?.();
        });
        unmountActiveRoot = null;
      }
      useAppStore.setState({
        project: prevProject,
        selected: prevSelected,
        file: prevFile,
        savedProject: prevSavedProject,
        past: prevPast,
        future: prevFuture,
      });
    }
  });
});
