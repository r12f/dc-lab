import { act } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { emptyProject } from '../project/types';

type ListenerEntry = { fn: (e: FakeDomEvent) => void; capture: boolean };

interface DispatchInit {
  bubbles?: boolean;
  button?: number;
  buttons?: number;
  detail?: number;
  pointerId?: number;
  clientX?: number;
  clientY?: number;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  key?: string;
}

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
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  key?: string;
  target: unknown;
  srcElement: unknown;
  currentTarget: unknown;
  preventDefault(): void;
  stopPropagation(): void;
}

class FakeClassList {
  private set = new Set<string>();

  constructor(private onChange: () => void) {}

  syncFrom(raw: string): void {
    this.set = new Set(raw.split(/\s+/).filter(Boolean));
  }

  toString(): string {
    return [...this.set].join(' ');
  }

  contains(cls: string): boolean {
    return this.set.has(cls);
  }

  add(...tokens: string[]): void {
    for (const t of tokens) {
      if (t) this.set.add(t);
    }
    this.onChange();
  }

  remove(...tokens: string[]): void {
    for (const t of tokens) this.set.delete(t);
    this.onChange();
  }
}

class FakeNode {
  nodeType: number;
  nodeName: string;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  ownerDocument: FakeDocument;
  protected listeners = new Map<string, ListenerEntry[]>();

  constructor(nodeType: number, nodeName: string, ownerDocument: FakeDocument) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
  }

  get parentElement(): FakeElement | null {
    return this.parentNode instanceof FakeElement ? this.parentNode : null;
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }

  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentNode.childNodes.length ? this.parentNode.childNodes[idx + 1]! : null;
  }

  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore<T extends FakeNode>(child: T, refNode: FakeNode | null): T {
    if (!refNode) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(refNode);
    child.parentNode = this;
    if (idx < 0) this.childNodes.push(child);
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

  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('');
  }

  set textContent(v: string) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (v !== '') this.appendChild(new FakeText(String(v), this.ownerDocument));
  }

  addEventListener(type: string, fn: (e: FakeDomEvent) => void, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, capture });
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, fn: (e: FakeDomEvent) => void, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.findIndex((entry) => entry.fn === fn && entry.capture === capture);
    if (idx >= 0) list.splice(idx, 1);
  }

  invokeListeners(type: string, capture: boolean, ev: FakeDomEvent): void {
    const list = this.listeners.get(type);
    if (!list) return;
    for (const entry of [...list]) {
      if (entry.capture === capture) entry.fn(ev);
    }
  }
}

class FakeText extends FakeNode {
  private data: string;

  constructor(text: string, ownerDocument: FakeDocument) {
    super(3, '#text', ownerDocument);
    this.data = text;
  }

  override get textContent(): string {
    return this.data;
  }

  override set textContent(v: string) {
    this.data = String(v);
  }

  get nodeValue(): string {
    return this.data;
  }

  set nodeValue(v: string) {
    this.data = String(v);
  }
}

class FakeComment extends FakeNode {
  constructor(_text: string, ownerDocument: FakeDocument) {
    super(8, '#comment', ownerDocument);
  }

  override get textContent(): string {
    return '';
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  namespaceURI: string;
  style: Record<string, string> = {};
  disabled = false;
  checked = false;
  type = '';
  private _value = '';
  private _className = '';
  private attrs = new Map<string, string>();
  classList: FakeClassList;

  constructor(tag: string, ownerDocument: FakeDocument, isSvg = false) {
    super(1, isSvg ? tag : tag.toUpperCase(), ownerDocument);
    this.tagName = isSvg ? tag : tag.toUpperCase();
    this.namespaceURI = isSvg ? 'http://www.w3.org/2000/svg' : 'http://www.w3.org/1999/xhtml';
    this.classList = new FakeClassList(() => {
      this._className = this.classList.toString();
      if (this._className) this.attrs.set('class', this._className);
      else this.attrs.delete('class');
    });
  }

  get clientWidth(): number {
    return this.classList.contains('canvas-scroll') ? 820 : 900;
  }

  get value(): string {
    return this._value;
  }

  set value(v: string) {
    this._value = String(v);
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
    if (this._className) this.attrs.set('class', this._className);
    else this.attrs.delete('class');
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

  queryAll(pred: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (n: FakeNode) => {
      for (const c of n.childNodes) {
        if (c instanceof FakeElement) {
          if (pred(c)) out.push(c);
          walk(c);
        }
      }
    };
    walk(this);
    return out;
  }

  setPointerCapture(pointerId: number): void {
    this.ownerDocument.pointerCaptures.set(pointerId, this);
  }

  releasePointerCapture(pointerId: number): void {
    if (this.ownerDocument.pointerCaptures.get(pointerId) === this) {
      this.ownerDocument.pointerCaptures.delete(pointerId);
    }
  }

  hasPointerCapture(pointerId: number): boolean {
    return this.ownerDocument.pointerCaptures.get(pointerId) === this;
  }

  getBoundingClientRect() {
    return { x: 0, y: 0, left: 0, top: 0, right: 900, bottom: 600, width: 900, height: 600, toJSON: () => ({}) };
  }

  getScreenCTM() {
    const svg = this.tagName.toLowerCase() === 'svg' ? this : this.closest('svg');
    if (!svg) return null;
    const vbRaw = svg.getAttribute('viewBox');
    if (!vbRaw) return null;
    const parts = vbRaw.trim().split(/\s+/).map(Number);
    const vbX = parts[0] ?? 0;
    const vbY = parts[1] ?? 0;
    const vbW = parts[2] ?? 0;
    const widthAttr = Number(svg.getAttribute('width'));
    const zoomEl = svg.closest('.canvas-zoom');
    const rawZoom = zoomEl ? Number(zoomEl.style.zoom) : NaN;
    const zoom = Number.isFinite(rawZoom) && rawZoom > 0 ? rawZoom : 1;
    const scale = (widthAttr > 0 && vbW > 0 ? widthAttr / vbW : 1) * zoom;

    let tx = 0;
    let ty = 0;
    let rotDeg = 0;
    const ancestors: FakeElement[] = [];
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
    for (let cur: FakeElement | null = this; cur && cur !== svg; cur = cur.parentElement) {
      ancestors.push(cur);
    }
    ancestors.reverse();
    for (const el of ancestors) {
      const tr = el.getAttribute('transform') ?? '';
      for (const token of tr.matchAll(/(translate|rotate)\(([^)]+)\)/g)) {
        const kind = token[1];
        const nums = token[2]!.trim().split(/[\s,]+/).map(Number);
        if (kind === 'translate') {
          const dx = nums[0] ?? 0;
          const dy = nums[1] ?? 0;
          const rad = (rotDeg * Math.PI) / 180;
          tx += dx * Math.cos(rad) - dy * Math.sin(rad);
          ty += dx * Math.sin(rad) + dy * Math.cos(rad);
        } else if (kind === 'rotate') {
          rotDeg = (rotDeg + (nums[0] ?? 0)) % 360;
        }
      }
    }
    const rad = (rotDeg * Math.PI) / 180;
    const cos = Math.round(Math.cos(rad));
    const sin = Math.round(Math.sin(rad));
    const a = scale * cos;
    const b = scale * sin;
    const c = -scale * sin;
    const d = scale * cos;
    const e = (tx - vbX) * scale;
    const f = (ty - vbY) * scale;
    return {
      a,
      b,
      c,
      d,
      e,
      f,
      inverse() {
        const det = a * d - b * c;
        return {
          a: d / det,
          b: -b / det,
          c: -c / det,
          d: a / det,
          e: (c * f - d * e) / det,
          f: (b * e - a * f) / det,
        };
      },
    };
  }

  focus(): void {
    this.ownerDocument.activeElement = this;
    this.dispatch('focus', { bubbles: false });
    this.dispatch('focusin', { bubbles: true });
  }

  blur(): void {
    if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body;
    this.dispatch('blur', { bubbles: false });
    this.dispatch('focusout', { bubbles: true });
  }

  click(): void {
    this.dispatch('click', { bubbles: true });
  }

  dispatch(type: string, init: DispatchInit = {}): FakeDomEvent {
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
      detail: init.detail ?? (type === 'dblclick' ? 2 : 1),
      pointerId: init.pointerId ?? 1,
      clientX: init.clientX ?? 0,
      clientY: init.clientY ?? 0,
      ctrlKey: Boolean(init.ctrlKey),
      metaKey: Boolean(init.metaKey),
      shiftKey: Boolean(init.shiftKey),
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
    if (this.disabled) return ev;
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
    return ev;
  }
}

class FakeIFrameElement extends FakeElement {}

function lowestCommonInclusiveAncestor(a: FakeElement, b: FakeElement): FakeElement | null {
  const ancestorsA = new Set<FakeNode>();
  for (let cur: FakeNode | null = a; cur; cur = cur.parentNode) {
    ancestorsA.add(cur);
  }
  for (let cur: FakeNode | null = b; cur; cur = cur.parentNode) {
    if (ancestorsA.has(cur) && cur instanceof FakeElement) return cur;
  }
  return null;
}

class FakeDocument extends FakeNode {
  documentElement: FakeElement;
  body: FakeElement;
  activeElement: FakeElement | null = null;
  oninput: null = null;
  pointerCaptures = new Map<number, FakeElement>();
  defaultView: Record<string, unknown> & {
    dispatch(type: string, init?: DispatchInit): void;
  };
  private windowListeners = new Map<string, ListenerEntry[]>();

  constructor() {
    super(9, '#document', null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
    this.activeElement = this.body;
    this.defaultView = {
      document: this,
      Element: FakeElement,
      HTMLElement: FakeElement,
      HTMLInputElement: FakeElement,
      HTMLSelectElement: FakeElement,
      HTMLTextAreaElement: FakeElement,
      HTMLIFrameElement: FakeIFrameElement,
      SVGElement: FakeElement,
      addEventListener: (type: string, fn: (e: FakeDomEvent) => void, options?: boolean | { capture?: boolean }) => {
        const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
        const list = this.windowListeners.get(type) ?? [];
        list.push({ fn, capture });
        this.windowListeners.set(type, list);
      },
      removeEventListener: (type: string, fn: (e: FakeDomEvent) => void, options?: boolean | { capture?: boolean }) => {
        const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
        const list = this.windowListeners.get(type);
        if (!list) return;
        const idx = list.findIndex((entry) => entry.fn === fn && entry.capture === capture);
        if (idx >= 0) list.splice(idx, 1);
      },
      dispatch: (type: string, init: DispatchInit = {}) => {
        const ev: FakeDomEvent = {
          type,
          bubbles: true,
          cancelable: true,
          defaultPrevented: false,
          button: init.button ?? 0,
          buttons: init.buttons ?? 0,
          detail: init.detail ?? 1,
          pointerId: init.pointerId ?? 1,
          clientX: init.clientX ?? 0,
          clientY: init.clientY ?? 0,
          ctrlKey: Boolean(init.ctrlKey),
          metaKey: Boolean(init.metaKey),
          shiftKey: Boolean(init.shiftKey),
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
      confirm: () => true,
      alert: () => {},
      requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(0), 0),
      cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    };
  }

  dispatchWindowEvent(type: string, ev: FakeDomEvent): void {
    const list = this.windowListeners.get(type);
    if (!list) return;
    for (const entry of [...list]) {
      if (!entry.capture) entry.fn(ev);
    }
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

  createComment(text: string): FakeComment {
    return new FakeComment(text, this);
  }

  /**
   * Simulates a real W3C Pointer Events + UI Events primary-button press/move/release sequence:
   * - `pointerdown` targets `downTarget`;
   * - `pointermove` and `pointerup` route to the element holding pointer capture for `pointerId` (if any);
   * - pointer capture is implicitly released after `pointerup`;
   * - `click` (and `dblclick` when `clickCount === 2`) targets the lowest common inclusive ancestor of
   *   `downTarget` and the `pointerup` target.
   */
  browserPointerClickSequence(
    downTarget: FakeElement,
    opts: {
      pointerId?: number;
      clickCount?: 1 | 2;
      fromX?: number;
      fromY?: number;
      moves?: ReadonlyArray<{ x: number; y: number; uncapturedHitTarget?: FakeElement }>;
      upHitTarget?: FakeElement;
      ctrlKey?: boolean;
      metaKey?: boolean;
      shiftKey?: boolean;
    } = {},
  ): { upTarget: FakeElement; clickTarget: FakeElement | null } {
    const pointerId = opts.pointerId ?? 1;
    const clickCount = opts.clickCount ?? 1;
    const fromX = opts.fromX ?? 200;
    const fromY = opts.fromY ?? 200;
    const mods = {
      ctrlKey: opts.ctrlKey,
      metaKey: opts.metaKey,
      shiftKey: opts.shiftKey,
    };

    downTarget.dispatch('pointerdown', {
      pointerId,
      button: 0,
      buttons: 1,
      detail: 0,
      clientX: fromX,
      clientY: fromY,
      ...mods,
    });

    let lastX = fromX;
    let lastY = fromY;
    for (const step of opts.moves ?? []) {
      lastX = step.x;
      lastY = step.y;
      const moveTarget = this.pointerCaptures.get(pointerId) ?? step.uncapturedHitTarget ?? downTarget;
      moveTarget.dispatch('pointermove', {
        pointerId,
        button: -1,
        buttons: 1,
        detail: 0,
        clientX: lastX,
        clientY: lastY,
        ...mods,
      });
    }

    const upTarget = this.pointerCaptures.get(pointerId) ?? opts.upHitTarget ?? downTarget;
    upTarget.dispatch('pointerup', {
      pointerId,
      button: 0,
      buttons: 0,
      detail: 0,
      clientX: lastX,
      clientY: lastY,
      ...mods,
    });
    this.pointerCaptures.delete(pointerId);

    const clickTarget = lowestCommonInclusiveAncestor(downTarget, upTarget);
    if (clickTarget) {
      clickTarget.dispatch('click', {
        button: 0,
        buttons: 0,
        detail: clickCount,
        clientX: lastX,
        clientY: lastY,
        ...mods,
      });
      if (clickCount === 2) {
        clickTarget.dispatch('dblclick', {
          button: 0,
          buttons: 0,
          detail: 2,
          clientX: lastX,
          clientY: lastY,
          ...mods,
        });
      }
    }
    return { upTarget, clickTarget };
  }
}

let activeRoot: Root | null = null;
let resetStoreFn: (() => void) | null = null;
const savedGlobals = new Map<string, unknown>();

const GLOBAL_KEYS = [
  'window',
  'document',
  'localStorage',
  'HTMLElement',
  'HTMLInputElement',
  'HTMLSelectElement',
  'HTMLTextAreaElement',
  'HTMLIFrameElement',
  'Element',
  'Node',
  'SVGElement',
  'DOMRect',
  'DOMPoint',
  'IS_REACT_ACT_ENVIRONMENT',
] as const;

function installFakeDom(): { doc: FakeDocument; container: FakeElement } {
  const doc = new FakeDocument();
  const container = doc.createElement('div');
  doc.body.appendChild(container);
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
  const g = globalThis as Record<string, unknown>;
  for (const k of GLOBAL_KEYS) {
    if (!savedGlobals.has(k)) savedGlobals.set(k, g[k]);
  }
  doc.defaultView.localStorage = storage;
  g.window = doc.defaultView;
  g.document = doc;
  g.localStorage = storage;
  g.HTMLElement = FakeElement;
  g.HTMLInputElement = FakeElement;
  g.HTMLSelectElement = FakeElement;
  g.HTMLTextAreaElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.Element = FakeElement;
  g.Node = FakeNode;
  g.SVGElement = FakeElement;
  g.DOMRect =
    g.DOMRect ??
    class DOMRectPolyfill {
      x: number;
      y: number;
      width: number;
      height: number;
      left: number;
      top: number;
      right: number;
      bottom: number;
      constructor(x = 0, y = 0, width = 0, height = 0) {
        this.x = x;
        this.y = y;
        this.width = width;
        this.height = height;
        this.left = x;
        this.top = y;
        this.right = x + width;
        this.bottom = y + height;
      }
    };
  g.DOMPoint =
    g.DOMPoint ??
    class DOMPointPolyfill {
      x: number;
      y: number;
      constructor(x = 0, y = 0) {
        this.x = x;
        this.y = y;
      }
      matrixTransform(m: { a: number; b: number; c: number; d: number; e: number; f: number }) {
        return new DOMPointPolyfill(
          m.a * this.x + m.c * this.y + m.e,
          m.b * this.x + m.d * this.y + m.f,
        );
      }
    };
  g.IS_REACT_ACT_ENVIRONMENT = true;
  return { doc, container };
}

afterEach(async () => {
  if (activeRoot) {
    await act(async () => {
      activeRoot?.unmount();
    });
    activeRoot = null;
  }
  await new Promise((r) => setTimeout(r, 0));
  resetStoreFn?.();
});

afterAll(() => {
  const g = globalThis as Record<string, unknown>;
  for (const [k, v] of savedGlobals.entries()) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
  savedGlobals.clear();
});

describe('DC Layout overview plan colo double-click navigation & pointer capture', () => {
  it('opens a colo floor plan on real browser double-click (with pointer capture and 1–4 px jitter) while suppressing post-drag and modifier double-clicks', async () => {
    const { doc, container } = installFakeDom();
    const [{ createRoot }, { useAppStore }, { LayoutModule }] = await Promise.all([
      import('react-dom/client'),
      import('../../state/store'),
      import('../../features/layout/layout-module'),
    ]);
    resetStoreFn = () => useAppStore.getState().setProject(emptyProject());

    useAppStore.getState().setProject(emptyProject());
    useAppStore.getState().setTab('layout');

    activeRoot = createRoot(container as unknown as Element);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const findToolbarBtn = (label: string): FakeElement | undefined =>
      container
        .querySelector('.canvas-toolbar')
        ?.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === label)[0];

    const clickSidebarNew = () => {
      const btn = container
        .querySelector('.sidebar')!
        .queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '+ New')[0]!;
      btn.click();
    };

    const clickTopDcRow = (name: string) => {
      const row = container.queryAll(
        (el) =>
          el.classList.contains('sidebar-item') &&
          !el.classList.contains('sidebar-subitem') &&
          el.textContent.includes(name),
      )[0]!;
      row.click();
    };

    const activeSidebarSummary = (): string[] =>
      container
        .queryAll((el) => el.classList.contains('sidebar-item') && el.classList.contains('active'))
        .map((el) => `${el.classList.contains('sidebar-subitem') ? 'sub' : 'dc'}:${el.querySelector('.sidebar-name')?.textContent ?? el.textContent}`);

    const getCanvasTitle = (): string | undefined =>
      container.querySelector('.canvas-toolbar')?.querySelector('h2')?.textContent;

    const getColoHitRect = (coloId: string): FakeElement => {
      const group = container.querySelector(`[data-colo-id="${coloId}"]`);
      expect(group, `Expected [data-colo-id="${coloId}"] on DC overview plan`).not.toBeNull();
      const rect = group!.querySelector('rect');
      expect(rect, `Expected hit <rect> inside [data-colo-id="${coloId}"]`).not.toBeNull();
      return rect!;
    };

    try {
      act(() => {
        activeRoot!.render(<LayoutModule />);
      });

      // 1. Exact user repro: click `+ New`, add `+ Colo` (C01 & C02 on DC overview), double-click C01 hit <rect>
      act(() => {
        clickSidebarNew();
      });
      act(() => {
        findToolbarBtn('+ Colo')!.click();
      });
      expect(container.querySelector('[data-dc-plan]')).not.toBeNull();
      expect(useAppStore.getState().project.layouts[0]!.colos.map((c) => c.name)).toEqual(['C01', 'C02']);

      let click1Result!: { upTarget: FakeElement; clickTarget: FakeElement | null };
      let click2Result!: { upTarget: FakeElement; clickTarget: FakeElement | null };
      act(() => {
        click1Result = doc.browserPointerClickSequence(getColoHitRect('colo-1'), {
          clickCount: 1,
          fromX: 240,
          fromY: 220,
        });
      });
      expect(click1Result.clickTarget?.closest('[data-colo-id="colo-1"]')).not.toBeNull();
      expect(container.querySelector('[data-dc-plan]')).not.toBeNull();

      act(() => {
        click2Result = doc.browserPointerClickSequence(getColoHitRect('colo-1'), {
          clickCount: 2,
          fromX: 240,
          fromY: 220,
        });
      });
      expect(click2Result.clickTarget?.closest('[data-colo-id="colo-1"]')).not.toBeNull();
      expect(container.querySelector('[data-dc-plan]')).toBeNull();
      expect(getCanvasTitle()).toBe('New DC layout › C01');
      expect(activeSidebarSummary()[0]?.startsWith('sub:C01')).toBe(true);
      expect(findToolbarBtn('+ Colo')).toBeUndefined();

      // 2. Return to DC overview, zoom out to 25% min zoom, mark project saved clean, and double-click C02 with 3 px jitter:
      //    opens C02 floor plan without moving C02, dirtying the project, or adding an undo entry.
      act(() => {
        clickTopDcRow('New DC layout');
      });
      expect(container.querySelector('[data-dc-plan]')).not.toBeNull();

      while (!findToolbarBtn('−')?.disabled) {
        act(() => {
          findToolbarBtn('−')!.click();
        });
      }
      expect(container.querySelector('.zoom-level')?.textContent).toBe('25%');

      const c2Before = structuredClone(
        useAppStore.getState().project.layouts[0]!.colos.find((c) => c.id === 'colo-2')!,
      );
      const pastLenBefore = useAppStore.getState().past.length;
      useAppStore.getState().bindFile({ name: 'campus.dclab.json' }, useAppStore.getState().project);

      act(() => {
        doc.browserPointerClickSequence(getColoHitRect('colo-2'), {
          clickCount: 1,
          fromX: 400,
          fromY: 220,
          moves: [{ x: 403, y: 222 }],
        });
      });
      expect(useAppStore.getState().project).toBe(useAppStore.getState().savedProject);
      expect(useAppStore.getState().past).toHaveLength(pastLenBefore);

      act(() => {
        doc.browserPointerClickSequence(getColoHitRect('colo-2'), {
          clickCount: 2,
          fromX: 403,
          fromY: 222,
          moves: [{ x: 401, y: 220 }],
        });
      });
      expect(container.querySelector('[data-dc-plan]')).toBeNull();
      expect(getCanvasTitle()).toBe('New DC layout › C02');
      expect(useAppStore.getState().project).toBe(useAppStore.getState().savedProject);
      expect(useAppStore.getState().past).toHaveLength(pastLenBefore);
      expect(useAppStore.getState().project.layouts[0]!.colos.find((c) => c.id === 'colo-2')).toEqual(c2Before);

      // 3. Return to DC overview, rotate view 90°, and verify rapid Ctrl+click toggling stays on DC overview
      //    while unmodified double-click at 90° rotation opens C01 floor plan.
      act(() => {
        clickTopDcRow('New DC layout');
      });
      act(() => {
        findToolbarBtn('⟳ 90°')!.click();
      });
      expect(container.querySelector('[data-dc-plan]')).not.toBeNull();

      act(() => {
        doc.browserPointerClickSequence(getColoHitRect('colo-1'), { clickCount: 1, ctrlKey: true });
      });
      act(() => {
        doc.browserPointerClickSequence(getColoHitRect('colo-1'), { clickCount: 2, ctrlKey: true });
      });
      expect(container.querySelector('[data-dc-plan]')).not.toBeNull();

      act(() => {
        doc.browserPointerClickSequence(getColoHitRect('colo-1'), { clickCount: 1 });
      });
      act(() => {
        doc.browserPointerClickSequence(getColoHitRect('colo-1'), { clickCount: 2 });
      });
      expect(container.querySelector('[data-dc-plan]')).toBeNull();
      expect(getCanvasTitle()).toBe('New DC layout › C01');

      // 4. Return to DC overview (reset rotation to 0°): clicking C01 then immediately dragging (> 4 px) with clickCount=2
      //    moves C01 on the DC overview and suppresses post-drag dblclick navigation; pointercancel aborts mid-drag cleanly.
      act(() => {
        clickTopDcRow('New DC layout');
      });
      for (let i = 0; i < 3; i++) {
        act(() => {
          findToolbarBtn('⟳ 90°')!.click();
        });
      }
      expect(useAppStore.getState().project.layouts[0]!.viewRotation ?? 0).toBe(0);
      act(() => {
        container.querySelector('.zoom-level')!.click();
      });

      const xBeforeCancel = useAppStore.getState().project.layouts[0]!.colos.find((c) => c.id === 'colo-1')!.x;
      act(() => {
        const hitRect = getColoHitRect('colo-1');
        hitRect.dispatch('pointerdown', { pointerId: 7, button: 0, buttons: 1, clientX: 100, clientY: 100 });
        const captured = doc.pointerCaptures.get(7) ?? hitRect;
        captured.dispatch('pointermove', { pointerId: 7, buttons: 1, clientX: 220, clientY: 100 });
        captured.dispatch('pointercancel', { pointerId: 7, clientX: 220, clientY: 100 });
      });
      expect(useAppStore.getState().project.layouts[0]!.colos.find((c) => c.id === 'colo-1')!.x).toBe(xBeforeCancel);
      expect(container.querySelector('[data-dc-plan]')).not.toBeNull();

      act(() => {
        doc.browserPointerClickSequence(getColoHitRect('colo-1'), {
          clickCount: 1,
          fromX: 100,
          fromY: 100,
        });
      });
      act(() => {
        doc.browserPointerClickSequence(getColoHitRect('colo-1'), {
          clickCount: 2,
          fromX: 100,
          fromY: 100,
          moves: [{ x: 220, y: 100 }],
        });
      });
      expect(container.querySelector('[data-dc-plan]')).not.toBeNull();
      expect(useAppStore.getState().project.layouts[0]!.colos.find((c) => c.id === 'colo-1')!.x).toBeGreaterThan(
        xBeforeCancel,
      );

      // And a subsequent clean double-click after the drag still opens C01's floor plan!
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10));
      });
      act(() => {
        doc.browserPointerClickSequence(getColoHitRect('colo-1'), { clickCount: 1, fromX: 220, fromY: 100 });
      });
      act(() => {
        doc.browserPointerClickSequence(getColoHitRect('colo-1'), { clickCount: 2, fromX: 220, fromY: 100 });
      });
      expect(container.querySelector('[data-dc-plan]')).toBeNull();
      expect(getCanvasTitle()).toBe('New DC layout › C01');

      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });
});
