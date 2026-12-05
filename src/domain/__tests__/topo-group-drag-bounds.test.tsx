import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { emptyProject, type Project } from '../project/types';
import { addGroup, newGroupName } from '../topo/edit';
import { SAMPLE_TOPOLOGY } from '../topo/sample';
import { TOPOLOGY_SCHEMA } from '../topo/virtual';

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
  clientWidth = 1440;
  clientHeight = 900;
  ctmScale: number | null = null;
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

  getScreenCTM(): { inverse(): { a: number; d: number } } | null {
    if (this.ctmScale === null) return null;
    const scale = this.ctmScale;
    return {
      inverse() {
        return { a: 1 / scale, d: 1 / scale };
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
    return { x: 0, y: 0, left: 0, top: 0, right: 1440, bottom: 900, width: 1440, height: 900, toJSON: () => ({}) };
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

class FakeWindow {
  document!: FakeDocument;
  Element = FakeElement;
  Node = FakeNode;
  HTMLElement = FakeElement;
  HTMLInputElement = FakeElement;
  HTMLSelectElement = FakeElement;
  HTMLTextAreaElement = FakeElement;
  HTMLButtonElement = FakeElement;
  HTMLIFrameElement = class {};
  SVGElement = FakeElement;
  private listeners = new Map<string, Listener[]>();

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

  dispatch(
    type: string,
    init: {
      button?: number;
      buttons?: number;
      clientX?: number;
      clientY?: number;
      pointerId?: number;
      key?: string;
    } = {},
  ): void {
    const target = this.document.body;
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
      target,
      srcElement: target,
      currentTarget: this,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {},
    };
    this.invoke(type, true, ev);
    this.invoke(type, false, ev);
  }

  invoke(type: string, capture: boolean, ev: FakeDomEvent): void {
    const list = this.listeners.get(`${type}:${capture ? '1' : '0'}`);
    if (!list) return;
    for (const fn of [...list]) fn(ev);
  }
}

class FakeDocument extends FakeNode {
  readonly documentElement: FakeElement;
  readonly body: FakeElement;
  readonly defaultView: FakeWindow;
  activeElement: FakeElement | null = null;
  oninput: unknown = null;

  constructor(win: FakeWindow) {
    super(9, '#document', undefined as unknown as FakeDocument);
    this.ownerDocument = this;
    this.defaultView = win;
    win.document = this;
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.body);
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

  dispatchWindowEvent(type: string, ev: FakeDomEvent): void {
    this.defaultView.invoke(type, false, ev);
  }
}

class FakeDOMPoint {
  readonly x: number;
  readonly y: number;

  constructor(x = 0, y = 0) {
    this.x = x;
    this.y = y;
  }

  matrixTransform(m: { a?: number; d?: number; e?: number; f?: number }): FakeDOMPoint {
    return new FakeDOMPoint(this.x * (m.a ?? 1) + (m.e ?? 0), this.y * (m.d ?? 1) + (m.f ?? 0));
  }
}

let unmountActiveRoot: (() => void) | null = null;
let restoreDomGlobals: (() => void) | null = null;

function installFakeDom() {
  const g = globalThis as Record<string, unknown>;
  const saved = {
    window: g.window,
    document: g.document,
    Element: g.Element,
    Node: g.Node,
    HTMLElement: g.HTMLElement,
    HTMLInputElement: g.HTMLInputElement,
    HTMLSelectElement: g.HTMLSelectElement,
    HTMLTextAreaElement: g.HTMLTextAreaElement,
    HTMLButtonElement: g.HTMLButtonElement,
    HTMLIFrameElement: g.HTMLIFrameElement,
    SVGElement: g.SVGElement,
    DOMPoint: g.DOMPoint,
    localStorage: g.localStorage,
    IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
  };

  const storage = new Map<string, string>();
  g.localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => {
      storage.set(k, String(v));
    },
    removeItem: (k: string) => {
      storage.delete(k);
    },
    clear: () => {
      storage.clear();
    },
  };

  const win = new FakeWindow();
  const doc = new FakeDocument(win);
  const container = doc.createElement('div');
  doc.body.appendChild(container);

  g.window = win;
  g.document = doc;
  g.Element = FakeElement;
  g.Node = FakeNode;
  g.HTMLElement = FakeElement;
  g.HTMLInputElement = FakeElement;
  g.HTMLSelectElement = FakeElement;
  g.HTMLTextAreaElement = FakeElement;
  g.HTMLButtonElement = FakeElement;
  g.HTMLIFrameElement = win.HTMLIFrameElement;
  g.SVGElement = FakeElement;
  g.DOMPoint = FakeDOMPoint;
  g.IS_REACT_ACT_ENVIRONMENT = true;

  restoreDomGlobals = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete g[k];
      else g[k] = v;
    }
  };

  return { doc, container };
}

function parseTranslate(transform: string | null): [number, number] {
  const m = /^translate\(([-\d.]+),([-\d.]+)\)$/.exec(transform ?? '');
  if (!m) throw new Error(`Unexpected transform: ${String(transform)}`);
  return [Number(m[1]), Number(m[2])];
}

afterEach(async () => {
  if (unmountActiveRoot) {
    await act(async () => {
      unmountActiveRoot?.();
    });
    unmountActiveRoot = null;
  }
  if (restoreDomGlobals) {
    restoreDomGlobals();
    restoreDomGlobals = null;
  }
});

describe('Topo Builder group box top/left boundary clamping and subsequent drags', () => {
  it('clamps live preview and stored offset at the top/left border (x >= 4, y >= 4), keeps saved projects clean on repeated border drags, and places subsequent inward drags where released', async () => {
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
        ...emptyProject(),
        topologies: [
          {
            schema: TOPOLOGY_SCHEMA,
            id: 'topology',
            name: 'New topology',
            source: SAMPLE_TOPOLOGY,
          },
        ],
      };
      useAppStore.getState().setProject(initialProject);
      useAppStore.getState().select('topo', 'topology');

      const root = createRoot(container as unknown as Element);
      unmountActiveRoot = () => root.unmount();

      act(() => {
        root.render(<TopoModule />);
      });

      const findDrawingSvg = (): FakeElement =>
        container.queryAll((el) => el.tagName === 'svg' && el.classList.contains('drawing'))[0]!;
      const findGroupBoxG = (groupName: string): FakeElement =>
        findDrawingSvg().childNodes.find(
          (c): c is FakeElement =>
            c instanceof FakeElement &&
            c.tagName === 'g' &&
            c.childNodes.some((t) => t instanceof FakeElement && t.tagName === 'text' && t.textContent.startsWith(`${groupName} · `)),
        )!;
      const findDragRect = (boxG: FakeElement): FakeElement =>
        boxG.childNodes.find(
          (c): c is FakeElement => c instanceof FakeElement && c.tagName === 'rect' && c.textContent.includes('Drag to move'),
        )!;

      // Simulate default fitZoom (~28%) via SVG screen CTM.
      findDrawingSvg().ctmScale = 0.28;

      // Initial `t2` sits at `translate(820,24)`.
      expect(findGroupBoxG('t2').getAttribute('transform')).toBe('translate(820,24)');

      // Step 2: Drag `t2` upward by 55px past the top edge (-196.43 SVG units).
      act(() => {
        findDragRect(findGroupBoxG('t2')).dispatch('pointerdown', { button: 0, clientX: 400, clientY: 100 });
        doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: 400, clientY: 45 });
      });
      // Mid-drag: `t2` stays clamped at y = 4 instead of clipping off-canvas to y = -172.43.
      expect(findGroupBoxG('t2').getAttribute('transform')).toBe('translate(820,4)');

      act(() => {
        doc.defaultView.dispatch('pointerup', { button: 0, clientX: 400, clientY: 45 });
        findGroupBoxG('t2').click();
      });
      // Post-release: `t2` renders at `translate(820,4)` and stores clamped `dy = -20` (not `-196`), unselected.
      expect(findGroupBoxG('t2').getAttribute('transform')).toBe('translate(820,4)');
      expect(useAppStore.getState().project.topologies[0]!.view).toEqual({
        offsets: { t2: { dx: 0, dy: -20 } },
      });

      // Bind project as clean saved file (`dirty === false`) and drag `t2` upward against the top border again.
      act(() => {
        useAppStore.getState().bindFile({ name: 'topo.dclab.json' }, useAppStore.getState().project);
      });
      const pastBeforeRepeatBorderDrag = useAppStore.getState().past.length;
      expect(useAppStore.getState().project).toBe(useAppStore.getState().savedProject);

      act(() => {
        findDragRect(findGroupBoxG('t2')).dispatch('pointerdown', { button: 0, clientX: 400, clientY: 45 });
        doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: 400, clientY: -10 });
      });
      expect(findGroupBoxG('t2').getAttribute('transform')).toBe('translate(820,4)');

      act(() => {
        doc.defaultView.dispatch('pointerup', { button: 0, clientX: 400, clientY: -10 });
        findGroupBoxG('t2').click();
      });
      expect(findGroupBoxG('t2').getAttribute('transform')).toBe('translate(820,4)');
      expect(useAppStore.getState().project).toBe(useAppStore.getState().savedProject);
      expect(useAppStore.getState().past.length).toBe(pastBeforeRepeatBorderDrag);

      // Step 3: Drag `t2` downward by +40px (+142.86 SVG units) into open space below the top margin.
      act(() => {
        findDragRect(findGroupBoxG('t2')).dispatch('pointerdown', { button: 0, clientX: 400, clientY: 45 });
        doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: 400, clientY: 85 });
      });
      const [midDownX, midDownY] = parseTranslate(findGroupBoxG('t2').getAttribute('transform'));
      expect(midDownX).toBe(820);
      expect(midDownY).toBeCloseTo(4 + 40 / 0.28, 3);

      act(() => {
        doc.defaultView.dispatch('pointerup', { button: 0, clientX: 400, clientY: 85 });
        findGroupBoxG('t2').click();
      });
      // `t2` stays where released (`translate(820,147)`, `dy = 123`) instead of snapping back to `translate(820,4)`.
      expect(findGroupBoxG('t2').getAttribute('transform')).toBe('translate(820,147)');
      expect(useAppStore.getState().project.topologies[0]!.view).toEqual({
        offsets: { t2: { dx: 0, dy: 123 } },
      });

      // Left-edge check on `t0` (widest row, starts at `x = 24`).
      const [, t0InitialY] = parseTranslate(findGroupBoxG('t0').getAttribute('transform'));
      expect(parseTranslate(findGroupBoxG('t0').getAttribute('transform'))[0]).toBe(24);

      act(() => {
        findDragRect(findGroupBoxG('t0')).dispatch('pointerdown', { button: 0, clientX: 200, clientY: 500 });
        doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: 145, clientY: 500 });
      });
      expect(findGroupBoxG('t0').getAttribute('transform')).toBe(`translate(4,${t0InitialY})`);

      act(() => {
        doc.defaultView.dispatch('pointerup', { button: 0, clientX: 145, clientY: 500 });
        findGroupBoxG('t0').click();
      });
      expect(findGroupBoxG('t0').getAttribute('transform')).toBe(`translate(4,${t0InitialY})`);
      expect(useAppStore.getState().project.topologies[0]!.view?.offsets?.t0).toEqual({ dx: -20, dy: 0 });

      // Subsequent rightward drag (+40px -> +142.86 SVG units) places `t0` at `x = 147`, not snapped back to `x = 4`.
      act(() => {
        findDragRect(findGroupBoxG('t0')).dispatch('pointerdown', { button: 0, clientX: 145, clientY: 500 });
        doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: 185, clientY: 500 });
        doc.defaultView.dispatch('pointerup', { button: 0, clientX: 185, clientY: 500 });
      });
      expect(findGroupBoxG('t0').getAttribute('transform')).toBe(`translate(147,${t0InitialY})`);
      expect(useAppStore.getState().project.topologies[0]!.view?.offsets?.t0).toEqual({ dx: 123, dy: 0 });

      // Dragging `t0` back by -123 SVG units (-34.44px at 0.28 zoom) omits zero offsets cleanly.
      act(() => {
        findDragRect(findGroupBoxG('t0')).dispatch('pointerdown', { button: 0, clientX: 200, clientY: 500 });
        doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: 200 - 123 * 0.28, clientY: 500 });
        doc.defaultView.dispatch('pointerup', { button: 0, clientX: 200 - 123 * 0.28, clientY: 500 });
      });
      expect(findGroupBoxG('t0').getAttribute('transform')).toBe(`translate(24,${t0InitialY})`);
      expect(useAppStore.getState().project.topologies[0]!.view).toEqual({
        offsets: { t2: { dx: 0, dy: 123 } },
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

  it('handles half-integer baseX group boxes, legacy unclamped negative offsets, snap-back drags, pointercancel, and zoomed click jitter', async () => {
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
      const withHalfIntGroup = addGroup(SAMPLE_TOPOLOGY, newGroupName(SAMPLE_TOPOLOGY), {
        role: 'device',
        count: 1,
        ports: { p: 'p{1-4}' },
      });
      const legacyProject: Project = {
        ...emptyProject(),
        topologies: [
          {
            schema: TOPOLOGY_SCHEMA,
            id: 'topology',
            name: 'Legacy offsets',
            source: withHalfIntGroup,
            view: {
              offsets: { t2: { dx: 0, dy: -196 } },
            },
          },
        ],
      };
      useAppStore.getState().setProject(legacyProject);
      useAppStore.getState().select('topo', 'topology');
      useAppStore.getState().bindFile({ name: 'legacy.dclab.json' }, useAppStore.getState().project);

      const root = createRoot(container as unknown as Element);
      unmountActiveRoot = () => root.unmount();

      act(() => {
        root.render(<TopoModule />);
      });

      const findDrawingSvg = (): FakeElement =>
        container.queryAll((el) => el.tagName === 'svg' && el.classList.contains('drawing'))[0]!;
      const findGroupBoxG = (groupName: string): FakeElement =>
        findDrawingSvg().childNodes.find(
          (c): c is FakeElement =>
            c instanceof FakeElement &&
            c.tagName === 'g' &&
            c.childNodes.some((t) => t instanceof FakeElement && t.tagName === 'text' && t.textContent.startsWith(`${groupName} · `)),
        )!;
      const findDragRect = (boxG: FakeElement): FakeElement =>
        boxG.childNodes.find(
          (c): c is FakeElement => c instanceof FakeElement && c.tagName === 'rect' && c.textContent.includes('Drag to move'),
        )!;

      // 1. Legacy `dy: -196` renders at `translate(820,4)`; dragging upward against the border does not dirty the file,
      //    and dragging downward by +50 SVG units immediately lands at `translate(820,54)`.
      expect(findGroupBoxG('t2').getAttribute('transform')).toBe('translate(820,4)');
      act(() => {
        findDragRect(findGroupBoxG('t2')).dispatch('pointerdown', { button: 0, clientX: 100, clientY: 100 });
        doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: 100, clientY: 40 });
        doc.defaultView.dispatch('pointerup', { button: 0, clientX: 100, clientY: 40 });
      });
      expect(useAppStore.getState().project).toBe(useAppStore.getState().savedProject);

      act(() => {
        findDragRect(findGroupBoxG('t2')).dispatch('pointerdown', { button: 0, clientX: 100, clientY: 100 });
        doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: 100, clientY: 150 });
        doc.defaultView.dispatch('pointerup', { button: 0, clientX: 100, clientY: 150 });
      });
      expect(findGroupBoxG('t2').getAttribute('transform')).toBe('translate(820,54)');
      expect(useAppStore.getState().project.topologies[0]!.view?.offsets?.t2).toEqual({ dx: 0, dy: 30 });

      // 2. Half-integer `baseX` (`group` at `translate(1131.5,933)`) clamps cleanly to `translate(4,4)` without jump.
      expect(findGroupBoxG('group').getAttribute('transform')).toBe('translate(1131.5,933)');
      act(() => {
        findDragRect(findGroupBoxG('group')).dispatch('pointerdown', { button: 0, clientX: 500, clientY: 500 });
        doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: -1500, clientY: -1500 });
      });
      expect(findGroupBoxG('group').getAttribute('transform')).toBe('translate(4,4)');
      act(() => {
        doc.defaultView.dispatch('pointerup', { button: 0, clientX: -1500, clientY: -1500 });
      });
      expect(findGroupBoxG('group').getAttribute('transform')).toBe('translate(4,4)');
      expect(useAppStore.getState().project.topologies[0]!.view?.offsets?.group).toEqual({ dx: -1128, dy: -929 });

      act(() => {
        findDragRect(findGroupBoxG('group')).dispatch('pointerdown', { button: 0, clientX: 50, clientY: 50 });
        doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: 100, clientY: 110 });
        doc.defaultView.dispatch('pointerup', { button: 0, clientX: 100, clientY: 110 });
      });
      expect(findGroupBoxG('group').getAttribute('transform')).toBe('translate(54.5,64)');

      // 3. Snap-back drag (out and back to starting position) and `pointercancel` keep saved project clean.
      act(() => {
        useAppStore.getState().bindFile({ name: 'clean.dclab.json' }, useAppStore.getState().project);
      });
      act(() => {
        findDragRect(findGroupBoxG('t1')).dispatch('pointerdown', { button: 0, clientX: 200, clientY: 200 });
        doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: 280, clientY: 260 });
        doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: 200, clientY: 200 });
        doc.defaultView.dispatch('pointerup', { button: 0, clientX: 200, clientY: 200 });
        findGroupBoxG('t1').click();
      });
      expect(useAppStore.getState().project).toBe(useAppStore.getState().savedProject);
      expect(container.queryAll((el) => el.tagName === 'BUTTON' && el.getAttribute('title') === 'Delete group t1')).toHaveLength(0);

      act(() => {
        findDragRect(findGroupBoxG('t1')).dispatch('pointerdown', { button: 0, clientX: 200, clientY: 200 });
        doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: 300, clientY: 300 });
        doc.defaultView.dispatch('pointercancel', { button: 0, clientX: 300, clientY: 300 });
      });
      expect(useAppStore.getState().project).toBe(useAppStore.getState().savedProject);

      // 4. 1px-4px (`DRAG_START_PX`) click jitter at 25% zoom (`0.25`, up to 16 SVG units) selects/toggles the group
      //    without moving or dirtying, and releasing a border-clamped drag over the paper backdrop preserves selection.
      findDrawingSvg().ctmScale = 0.25;
      act(() => {
        findDragRect(findGroupBoxG('t1')).dispatch('pointerdown', { button: 0, clientX: 200, clientY: 200 });
        doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: 201, clientY: 200 });
        doc.defaultView.dispatch('pointerup', { button: 0, clientX: 201, clientY: 200 });
        findGroupBoxG('t1').click();
      });
      expect(useAppStore.getState().project).toBe(useAppStore.getState().savedProject);
      expect(container.queryAll((el) => el.tagName === 'BUTTON' && el.getAttribute('title') === 'Delete group t1')).toHaveLength(1);

      act(() => {
        findDragRect(findGroupBoxG('t1')).dispatch('pointerdown', { button: 0, clientX: 200, clientY: 200 });
        doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: 204, clientY: 200 });
        doc.defaultView.dispatch('pointerup', { button: 0, clientX: 204, clientY: 200 });
        findGroupBoxG('t1').click();
      });
      expect(useAppStore.getState().project).toBe(useAppStore.getState().savedProject);
      expect(container.queryAll((el) => el.tagName === 'BUTTON' && el.getAttribute('title') === 'Delete group t1')).toHaveLength(0);

      // Select half-integer `group` with 4px click jitter, then drag past the top-left border and release over the paper `<rect>`.
      act(() => {
        findDragRect(findGroupBoxG('group')).dispatch('pointerdown', { button: 0, clientX: 100, clientY: 100 });
        doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: 100, clientY: 104 });
        doc.defaultView.dispatch('pointerup', { button: 0, clientX: 100, clientY: 104 });
        findGroupBoxG('group').click();
      });
      expect(findGroupBoxG('group').getAttribute('transform')).toBe('translate(54.5,64)');
      expect(useAppStore.getState().project).toBe(useAppStore.getState().savedProject);
      expect(container.queryAll((el) => el.tagName === 'BUTTON' && el.getAttribute('title') === 'Delete group group')).toHaveLength(1);

      act(() => {
        const paperRect = findDrawingSvg().childNodes.find(
          (c): c is FakeElement => c instanceof FakeElement && c.tagName === 'rect',
        )!;
        findDragRect(findGroupBoxG('group')).dispatch('pointerdown', { button: 0, clientX: 100, clientY: 100 });
        doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: 0, clientY: 0 });
        doc.defaultView.dispatch('pointerup', { button: 0, clientX: 0, clientY: 0 });
        paperRect.click();
      });
      expect(findGroupBoxG('group').getAttribute('transform')).toBe('translate(4,4)');
      expect(useAppStore.getState().project.topologies[0]!.view?.offsets?.group).toEqual({ dx: -1128, dy: -929 });
      expect(container.queryAll((el) => el.tagName === 'BUTTON' && el.getAttribute('title') === 'Delete group group')).toHaveLength(1);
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
