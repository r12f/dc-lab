import { act } from 'react';
import { emptyProjectWithTestDevices } from './catalog-fixture';
import { afterEach, describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { newDesign } from '../design/factory';
import type { CableRun, Placement, RackDesign } from '../design/types';
import { newLayout, newRow, withColo } from '../layout/factory';
import type { DcLayout } from '../layout/types';
import { Library } from '../library/library';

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
  key?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  target: EventTarget;
  srcElement: EventTarget;
  currentTarget: EventTarget | null;
  preventDefault(): void;
  stopPropagation(): void;
}

type Listener = (ev: FakeDomEvent) => void;

class FakeEventTarget {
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

  invokeListeners(type: string, capture: boolean, ev: FakeDomEvent): void {
    const list = this.listeners.get(`${type}:${capture ? '1' : '0'}`);
    if (!list) return;
    for (const fn of [...list]) fn(ev);
  }
}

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

class FakeNode extends FakeEventTarget {
  readonly nodeType: number;
  readonly nodeName: string;
  ownerDocument: FakeDocument;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];

  constructor(nodeType: number, nodeName: string, ownerDocument: FakeDocument) {
    super();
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

  contains(other: FakeNode | null): boolean {
    for (let cur: FakeNode | null = other; cur; cur = cur.parentNode) {
      if (cur === this) return true;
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

interface DispatchInit {
  bubbles?: boolean;
  button?: number;
  buttons?: number;
  detail?: number;
  pointerId?: number;
  clientX?: number;
  clientY?: number;
  key?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
}

class FakeElement extends FakeNode {
  readonly tagName: string;
  readonly dataset: Record<string, string> = {};
  private _className = '';
  readonly classList = new FakeClassList();
  readonly style = new FakeStyle();
  disabled = false;
  open = false;
  defaultSelected = false;
  multiple = false;
  type = '';
  oninput: unknown = null;
  onchange: unknown = null;
  scrollTop = 0;
  scrollLeft = 0;
  clientWidth = 520;
  clientHeight = 640;
  private _selected = false;
  private _value = '';
  private _checked = false;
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

  get checked(): boolean {
    return this._checked;
  }

  set checked(v: boolean) {
    this._checked = Boolean(v);
  }

  get defaultValue(): string {
    return this._value;
  }

  set defaultValue(v: string) {
    this._value = String(v);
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
    } else if (name === 'open') {
      this.open = true;
    } else if (name === 'value' && this.tagName === 'OPTION') {
      this._value = str;
    } else if (name === 'style') {
      for (const decl of str.split(';')) {
        const colon = decl.indexOf(':');
        if (colon > 0) {
          this.style.setProperty(decl.slice(0, colon).trim(), decl.slice(colon + 1).trim());
        }
      }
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
    } else if (name === 'open') {
      this.open = false;
    }
  }

  matchesSelector(sel: string): boolean {
    const trimmed = sel.trim();
    if (!trimmed) return false;
    if (trimmed.includes(',')) {
      return trimmed.split(',').some((part) => this.matchesSelector(part));
    }
    if (trimmed.startsWith('.')) {
      return this.classList.contains(trimmed.slice(1));
    }
    if (trimmed.startsWith('[')) {
      const inner = trimmed.slice(1, -1);
      const eq = inner.indexOf('=');
      if (eq < 0) return this.attrs.has(inner);
      const attr = inner.slice(0, eq).trim();
      const val = inner.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
      return this.attrs.get(attr) === val;
    }
    const dot = trimmed.indexOf('.');
    if (dot > 0) {
      const tag = trimmed.slice(0, dot);
      const classes = trimmed.slice(dot + 1).split('.').filter(Boolean);
      return (
        this.tagName.toLowerCase() === tag.toLowerCase() &&
        classes.every((c) => this.classList.contains(c))
      );
    }
    return this.tagName.toLowerCase() === trimmed.toLowerCase();
  }

  closest(sel: string): FakeElement | null {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
    for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) {
      if (cur instanceof FakeElement && cur.matchesSelector(sel)) return cur;
    }
    return null;
  }

  querySelector(sel: string): FakeElement | null {
    return this.queryAll((el) => el.matchesSelector(sel))[0] ?? null;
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
    return { x: 0, y: 0, left: 0, top: 0, right: 520, bottom: 640, width: 520, height: 640, toJSON: () => ({}) };
  }

  getScreenCTM() {
    if (this.tagName.toLowerCase() !== 'svg') return null;
    const vbRaw = this.getAttribute('viewBox');
    if (!vbRaw) return null;
    const parts = vbRaw.trim().split(/\s+/).map(Number);
    const vbX = parts[0] ?? 0;
    const vbY = parts[1] ?? 0;
    const vbW = parts[2] ?? 0;
    const widthAttr = Number(this.getAttribute('width'));
    const zoomEl = this.closest('.canvas-zoom');
    const rawZoom = zoomEl ? Number(zoomEl.style.zoom) : NaN;
    const zoom = Number.isFinite(rawZoom) && rawZoom > 0 ? rawZoom : 1;
    const scale = (widthAttr > 0 && vbW > 0 ? widthAttr / vbW : 1) * zoom;
    const e = -vbX * scale;
    const f = -vbY * scale;
    return {
      a: scale,
      b: 0,
      c: 0,
      d: scale,
      e,
      f,
      inverse() {
        return { a: 1 / scale, b: 0, c: 0, d: 1 / scale, e: vbX, f: vbY };
      },
    };
  }

  click(): void {
    this.dispatch('click', { bubbles: true });
  }

  dispatch(type: string, init: DispatchInit = {}): void {
    if (this.disabled) return;
    const bubbles = init.bubbles ?? true;
    const chain: FakeEventTarget[] = [];
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
    for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) {
      chain.push(cur);
    }
    if (chain.at(-1) === this.ownerDocument) {
      chain.push(this.ownerDocument.defaultView);
    }
    let stopped = false;
    const ev: FakeDomEvent = {
      type,
      bubbles,
      cancelable: true,
      defaultPrevented: false,
      button: init.button ?? 0,
      buttons: init.buttons ?? (type === 'pointermove' ? 1 : 0),
      detail: init.detail ?? 1,
      pointerId: init.pointerId ?? 1,
      clientX: init.clientX ?? 0,
      clientY: init.clientY ?? 0,
      key: init.key,
      ctrlKey: init.ctrlKey ?? false,
      metaKey: init.metaKey ?? false,
      shiftKey: init.shiftKey ?? false,
      altKey: init.altKey ?? false,
      target: this as unknown as EventTarget,
      srcElement: this as unknown as EventTarget,
      currentTarget: null,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        stopped = true;
      },
    };
    for (let i = chain.length - 1; i >= 0 && !stopped; i -= 1) {
      ev.currentTarget = chain[i] as unknown as EventTarget;
      chain[i]!.invokeListeners(type, true, ev);
    }
    if (bubbles) {
      for (let i = 0; i < chain.length && !stopped; i += 1) {
        ev.currentTarget = chain[i] as unknown as EventTarget;
        chain[i]!.invokeListeners(type, false, ev);
      }
    } else if (!stopped) {
      ev.currentTarget = this as unknown as EventTarget;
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

class FakeDOMPoint {
  x: number;
  y: number;
  constructor(x = 0, y = 0) {
    this.x = x;
    this.y = y;
  }
  matrixTransform(m: { a: number; b: number; c: number; d: number; e: number; f: number }): FakeDOMPoint {
    return new FakeDOMPoint(m.a * this.x + m.c * this.y + m.e, m.b * this.x + m.d * this.y + m.f);
  }
}

class FakeWindow extends FakeEventTarget {
  document: FakeDocument;
  HTMLIFrameElement = FakeIFrameElement;
  HTMLElement = FakeElement;
  HTMLInputElement = FakeElement;
  HTMLTextAreaElement = FakeElement;
  HTMLSelectElement = FakeElement;
  HTMLDetailsElement = FakeElement;
  SVGElement = FakeElement;
  DOMPoint = FakeDOMPoint;
  Event = class {};
  ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  requestAnimationFrame = (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 0);
  cancelAnimationFrame = (id: ReturnType<typeof setTimeout>) => clearTimeout(id);
  setTimeout = (cb: () => void, ms?: number) => globalThis.setTimeout(cb, ms);
  clearTimeout = (id: ReturnType<typeof globalThis.setTimeout>) => globalThis.clearTimeout(id);

  constructor(doc: FakeDocument) {
    super();
    this.document = doc;
  }

  dispatch(type: string, init: DispatchInit = {}): void {
    const ev: FakeDomEvent = {
      type,
      bubbles: init.bubbles ?? true,
      cancelable: true,
      defaultPrevented: false,
      button: init.button ?? 0,
      buttons: init.buttons ?? (type === 'pointermove' ? 1 : 0),
      detail: init.detail ?? 1,
      pointerId: init.pointerId ?? 1,
      clientX: init.clientX ?? 0,
      clientY: init.clientY ?? 0,
      key: init.key,
      ctrlKey: init.ctrlKey ?? false,
      metaKey: init.metaKey ?? false,
      shiftKey: init.shiftKey ?? false,
      altKey: init.altKey ?? false,
      target: this as unknown as EventTarget,
      srcElement: this as unknown as EventTarget,
      currentTarget: this as unknown as EventTarget,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {},
    };
    this.invokeListeners(type, true, ev);
    this.invokeListeners(type, false, ev);
  }
}

class FakeDocument extends FakeNode {
  defaultView: FakeWindow;
  documentElement: FakeElement;
  body: FakeElement;
  activeElement: FakeElement | null = null;
  oninput: unknown = null;

  constructor() {
    super(9, '#document', null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
    this.defaultView = new FakeWindow(this);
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
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(k: string) {
      return map.get(k) ?? null;
    },
    key(i: number) {
      return [...map.keys()][i] ?? null;
    },
    removeItem(k: string) {
      map.delete(k);
    },
    setItem(k: string, v: string) {
      map.set(k, String(v));
    },
  };
}

let cleanupDom: (() => void) | null = null;
let unmountRoot: (() => Promise<void>) | null = null;

function installFakeDom() {
  const g = globalThis as Record<string, unknown>;
  const saved: Record<string, unknown> = {};
  const keys = [
    'window',
    'document',
    'localStorage',
    'HTMLElement',
    'HTMLInputElement',
    'HTMLTextAreaElement',
    'HTMLSelectElement',
    'HTMLDetailsElement',
    'HTMLIFrameElement',
    'SVGElement',
    'Element',
    'Node',
    'DOMPoint',
    'ResizeObserver',
    'IS_REACT_ACT_ENVIRONMENT',
  ];
  for (const k of keys) saved[k] = g[k];

  const doc = new FakeDocument();
  const win = doc.defaultView;
  const storage = createMemoryStorage();
  g.window = win;
  g.document = doc;
  g.localStorage = storage;
  g.HTMLElement = FakeElement;
  g.HTMLInputElement = FakeElement;
  g.HTMLTextAreaElement = FakeElement;
  g.HTMLSelectElement = FakeElement;
  g.HTMLDetailsElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.SVGElement = FakeElement;
  g.Element = FakeElement;
  g.Node = FakeNode;
  g.DOMPoint = FakeDOMPoint;
  g.ResizeObserver = win.ResizeObserver;
  g.IS_REACT_ACT_ENVIRONMENT = true;

  const container = doc.createElement('div');
  doc.body.appendChild(container);

  cleanupDom = () => {
    for (const k of keys) {
      if (saved[k] === undefined) delete g[k];
      else g[k] = saved[k];
    }
  };

  return { doc, win, container };
}

afterEach(async () => {
  if (unmountRoot) {
    await unmountRoot();
    unmountRoot = null;
  }
  if (cleanupDom) {
    cleanupDom();
    cleanupDom = null;
  }
});

function buildMultiHopSwitchFixture(): { design: RackDesign; layout: DcLayout } {
  const placements: Placement[] = Array.from({ length: 9 }, (_, i) => ({
    id: `sw-${i + 1}`,
    deviceId: 'switch-64x800g-osfp',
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
  const design: RackDesign = {
    ...newDesign('asr', 'Acme Switch Rack', 'network-48ru-600', 'ASR'),
    placements,
    cables,
    crossRack: [
      { placementId: 'sw-1', portRef: 'osfp/10' },
      { placementId: 'sw-1', portRef: 'osfp/11' },
      { placementId: 'sw-1', portRef: 'osfp/12' },
    ],
  };

  const baseLayout = newLayout('layout-1', 'New DC layout');
  const row = newRow('row-1', 'Row1');
  const layout: DcLayout = {
    ...withColo(baseLayout, { rows: [row], sequence: [row.id] }),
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

  return { design, layout };
}

describe('DC Layout Topo tracing block header click jitter vs drag', () => {
  it('expands and collapses rack and design-group headers on 1-4px clicks at fit zoom without shifting blocks or enabling Reset layout', async () => {
    const { win, container } = installFakeDom();
    const { createRoot } = await import('react-dom/client');
    const { useAppStore } = await import('../../state/store');
    const { useTraces } = await import('../../state/traces');
    const { LayoutModule } = await import('../../features/layout/layout-module');

    const prevApp = useAppStore.getState();
    const { design, layout } = buildMultiHopSwitchFixture();

    try {
      useTraces.getState().clear();
      useAppStore.getState().setProject({
        ...emptyProjectWithTestDevices(),
        rackDesigns: [design],
        layouts: [layout],
      });
      useAppStore.getState().select('layout', layout.id);

      const root = createRoot(container as unknown as Element);
      unmountRoot = async () => {
        act(() => {
          root.unmount();
        });
      };

      act(() => {
        root.render(<LayoutModule />);
      });

      const clickBtn = (text: string) => {
        const btn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === text)[0];
        expect(btn).toBeDefined();
        btn!.click();
      };

      // Open colo `C01` and trace from `C01-Row1-01` across 3 hop columns (`C01-Row1-01` -> `C01-Row1-02` -> `2x Acme Switch Rack`).
      act(() => {
        const coloEntry = container.queryAll(
          (el) => el.classList.contains('sidebar-subitem') && el.textContent.includes('C01'),
        )[0];
        if (coloEntry) coloEntry.click();
      });
      act(() => {
        clickBtn('Tracing');
      });
      act(() => {
        const rackHit = container.queryAll(
          (el) => el.tagName === 'g' && el.textContent.includes('C01-Row1-01'),
        )[0];
        if (rackHit) {
          rackHit.dispatch('pointerdown', { button: 0, clientX: 20, clientY: 20 });
          rackHit.dispatch('pointerup', { button: 0, clientX: 20, clientY: 20 });
          rackHit.click();
        } else {
          // Low-zoom floor plan uses a single row hit rect; set trace side directly through TraceView open if needed.
        }
      });

      const lib = new Library(BUILTIN_CATALOG, useAppStore.getState().project);
      const designs = (id: string) => (id === design.id ? design : undefined);
      const { traceTopology } = await import('../layout/topo-trace');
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

      // Verify auto-fit zoom is <= 41% (around 40-41% for 3 hop columns in a 520px pane) and Reset layout is disabled.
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
      expect(fitPct).toBeLessThanOrEqual(41);
      expect(getResetBtn().disabled).toBe(true);

      const rackHeader0 = findHeader('Acme Switch Rack · C01-Row1-01');
      expect(rackHeader0).toBeDefined();
      expect(rackHeader0!.textContent).toContain('▸ ');
      const rackRectBefore = rackHeader0!.querySelector('rect')!;
      const xBefore = Number(rackRectBefore.getAttribute('x'));
      const yBefore = Number(rackRectBefore.getAttribute('y'));

      // 1. Click `▸ Acme Switch Rack · C01-Row1-01` at auto-fit zoom with `(1px, 1px)` pointer movement -> expands cleanly!
      act(() => {
        rackHeader0!.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 342, clientY: 162 });
        win.dispatch('pointermove', { buttons: 1, pointerId: 1, clientX: 343, clientY: 163 });
        win.dispatch('pointerup', { button: 0, pointerId: 1, clientX: 343, clientY: 163 });
        rackHeader0!.dispatch('click', { button: 0, clientX: 343, clientY: 163 });
      });

      const { traceDrawing } = await import('../layout/topo-trace');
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

      // 2. Step zoom down to 25% and click `▾ Acme Switch Rack · C01-Row1-01` with `(3px, 2px)` jitter (`hypot = 3.61 <= 4px`) -> collapses cleanly!
      while (getZoomLabel() !== '25%') {
        act(() => {
          clickBtn('−');
        });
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

      // 3. Click design-group header `▸ 2x Acme Switch Rack` at 25% zoom with `(1px, 0px)` movement -> expands group cleanly,
      //    then click inner rack `▸ C01-Row1-03` with `(1px, 1px)` movement -> expands inner rack without moving group!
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

      // 4. Snap-back drag (`> 4px` out, released back at initial point) and `pointercancel` mid-drag neither fold nor enable Reset layout.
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

      // 5. Intentional drag (`+25px, +15px` at 25% zoom -> `{ dx: 100, dy: 60 }` SVG units) moves the block, enables Reset layout,
      //    skips fold on drag release, and still lets a subsequent `(1px, 1px)` click expand the dragged block in place!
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

      // 6. Drag the moved block back by `(-25px, -15px)` at 25% zoom to its automatic `(0, 0)` position:
      //    prunes the zero offset, re-disables `↺ Reset layout`, and leaves the expanded state intact.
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
      if (unmountRoot) {
        await unmountRoot();
        unmountRoot = null;
      }
      useTraces.getState().clear();
      useAppStore.setState({
        project: prevApp.project,
        selected: prevApp.selected,
        file: prevApp.file,
        savedProject: prevApp.savedProject,
        past: prevApp.past,
        future: prevApp.future,
      });
    }
  });
});
