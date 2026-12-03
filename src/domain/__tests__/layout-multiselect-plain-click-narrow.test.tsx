import { act } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { SHIPPED_CATALOG } from './catalog-fixture';
import { newDesign } from '../design/factory';
import { emptyProject } from '../project/types';
import { useTraces } from '../../state/traces';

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

  contains(other: unknown): boolean {
    for (let cur: FakeNode | null = other instanceof FakeNode ? other : null; cur; cur = cur.parentNode) {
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
  selected = false;
  defaultSelected = false;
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

  get options(): FakeElement[] {
    return this.queryAll((el) => el.tagName === 'OPTION');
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
    } else if (name === 'value') {
      this._value = str;
    } else if (name === 'type') {
      this.type = str;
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
  useTraces.getState().clear();
});

afterAll(() => {
  const g = globalThis as Record<string, unknown>;
  for (const [k, v] of savedGlobals.entries()) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
  savedGlobals.clear();
});

describe('DC Layout multi-selection plain-click narrowing vs multi-item drag preservation', () => {
  it('narrows DC overview colo multi-selection on plain click while preserving multi-colo drag and pointercancel', async () => {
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

    const findInspectorInput = (labelText: string): FakeElement | undefined => {
      const lbl = container.queryAll(
        (el) => el.tagName === 'LABEL' && (el.firstChild?.textContent ?? '') === labelText,
      )[0];
      return lbl?.querySelector('input') ?? undefined;
    };

    const getColoHitRect = (coloId: string): FakeElement => {
      const group = container.querySelector(`[data-colo-id="${coloId}"]`);
      expect(group, `Expected [data-colo-id="${coloId}"]`).not.toBeNull();
      return group!.querySelector('rect')!;
    };

    try {
      act(() => {
        activeRoot!.render(<LayoutModule />);
      });

      // 1. Create layout (`C01`) and click `+ Colo` (`C02` selected), then Shift-click `C01` -> both colos selected.
      act(() => {
        container
          .querySelector('.sidebar')!
          .queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '+ New')[0]!
          .click();
      });
      act(() => {
        findToolbarBtn('+ Colo')!.click();
      });
      act(() => {
        doc.browserPointerClickSequence(getColoHitRect('colo-1'), { shiftKey: true });
      });

      expect(container.textContent).toContain('2 colos — changes apply to all');
      expect(findInspectorInput('Colo name')).toBeUndefined();

      // 2. Pressing `C01` without modifiers and dragging east (> 4 px) moves BOTH `C01` and `C02` together and keeps both selected.
      const beforeDrag = useAppStore.getState().project.layouts[0]!.colos.map((c) => ({ id: c.id, x: c.x }));
      act(() => {
        doc.browserPointerClickSequence(getColoHitRect('colo-1'), {
          fromX: 100,
          fromY: 100,
          moves: [{ x: 180, y: 100 }],
        });
      });
      const afterDrag = useAppStore.getState().project.layouts[0]!.colos;
      const dx1 = afterDrag.find((c) => c.id === 'colo-1')!.x - beforeDrag.find((c) => c.id === 'colo-1')!.x;
      const dx2 = afterDrag.find((c) => c.id === 'colo-2')!.x - beforeDrag.find((c) => c.id === 'colo-2')!.x;
      expect(dx1).toBeGreaterThan(0);
      expect(dx2).toBe(dx1);
      expect(container.textContent).toContain('2 colos — changes apply to all');

      // 3. `pointercancel` on an unmodified press of `C01` neither moves nor narrows the multi-selection.
      act(() => {
        const hit = getColoHitRect('colo-1');
        hit.dispatch('pointerdown', { pointerId: 9, button: 0, buttons: 1, clientX: 180, clientY: 100 });
        const captured = doc.pointerCaptures.get(9) ?? hit;
        captured.dispatch('pointercancel', { pointerId: 9, clientX: 180, clientY: 100 });
      });
      expect(container.textContent).toContain('2 colos — changes apply to all');

      // 4. Plain-clicking `C01` without modifiers (even with 3 px click jitter <= 4 px) narrows selection to ONLY `C01`.
      act(() => {
        doc.browserPointerClickSequence(getColoHitRect('colo-1'), {
          fromX: 180,
          fromY: 100,
          moves: [{ x: 182, y: 102 }],
        });
      });
      expect(container.textContent).not.toContain('2 colos — changes apply to all');
      expect(findInspectorInput('Colo name')?.value).toBe('C01');
      expect(findInspectorInput('X mm')).toBeDefined();
      expect(findInspectorInput('Room width mm')).toBeDefined();
      expect(
        container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Open floor plan'),
      ).toHaveLength(1);
      expect(findToolbarBtn('Duplicate')?.textContent.trim()).toBe('Duplicate');

      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });

  it('narrows floor-plan multi-selections of racks (normal & low zoom), rows, aisles, trays, facilities, and doors on plain click while preserving multi-rack drag', async () => {
    const { doc, container } = installFakeDom();
    const [{ createRoot }, { useAppStore }, { LayoutModule }, { planPointToClient }] = await Promise.all([
      import('react-dom/client'),
      import('../../state/store'),
      import('../../features/layout/layout-module'),
      import('../../features/layout/plan-point'),
    ]);
    resetStoreFn = () => useAppStore.getState().setProject(emptyProject());

    const rackTpl =
      SHIPPED_CATALOG.racks.find((r) => r.kind === 'server' && r.widthMm === 600) ?? SHIPPED_CATALOG.racks[0]!;
    const rackDesign = newDesign('new-rack-design', 'New rack design', rackTpl.id, 'NRD');
    useAppStore.getState().setProject({
      ...emptyProject(),
      rackDesigns: [rackDesign],
    });
    useAppStore.getState().setTab('layout');

    activeRoot = createRoot(container as unknown as Element);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const findInspectorInput = (labelText: string): FakeElement | undefined => {
      const matches = container.queryAll(
        (el) => el.tagName === 'LABEL' && (el.firstChild?.textContent ?? '').trim() === labelText,
      );
      return matches.at(-1)?.querySelector('input') ?? undefined;
    };

    const clickAddMenuItem = (itemLabel: string) => {
      const addBtn = container
        .querySelector('.canvas-toolbar')!
        .queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('+ Add'))[0]!;
      act(() => {
        addBtn.click();
      });
      const item = container
        .querySelector('.canvas-toolbar')!
        .queryAll((el) => el.tagName === 'BUTTON' && (el.firstChild?.textContent ?? '') === itemLabel)[0]!;
      act(() => {
        item.click();
      });
    };

    const clickGroupSelectBtn = (prefix: string) => {
      const btn = container.queryAll(
        (el) => el.tagName === 'BUTTON' && el.textContent.trim().startsWith(prefix),
      )[0];
      expect(btn, `Expected group selection button starting with "${prefix}"`).toBeDefined();
      act(() => {
        btn!.click();
      });
    };

    const getCanvasSvg = (): FakeElement => {
      const svg = container.querySelector('.drawing');
      expect(svg, 'Expected floor-plan <svg class="drawing">').not.toBeNull();
      return svg!;
    };

    try {
      act(() => {
        activeRoot!.render(<LayoutModule />);
      });

      // 1. Create `New DC layout` and open `C01` floor plan via sidebar subitem.
      act(() => {
        container
          .querySelector('.sidebar')!
          .queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '+ New')[0]!
          .click();
      });
      act(() => {
        container
          .queryAll((el) => el.classList.contains('sidebar-subitem') && el.textContent.includes('C01'))[0]!
          .click();
      });
      expect(container.querySelector('[data-dc-plan]')).toBeNull();
      // Reset zoom to 100% so steps 2–4 exercise normal zoom before step 5 exercises low-zoom LOD (`25%`).
      act(() => {
        container.querySelector('.zoom-level')!.click();
      });
      expect(container.querySelector('.zoom-level')?.textContent).toBe('100%');

      // Add Row 1 and Row 2.
      clickAddMenuItem('Row');
      clickAddMenuItem('Row');
      const colo0 = () => useAppStore.getState().project.layouts[0]!.colos[0]!;
      const row1Id = colo0().rows[0]!.id;

      // 2. Select tiles 1 and 2 of Row 1, pick `New rack design`, and click `Assign 2 racks`.
      const svg = getCanvasSvg();
      const rowHitRect = container.querySelector(`[data-row-hit="${row1Id}"]`)!;
      // Row 1 starts at y = 2000 mm, tileWidthMm = 600 mm -> tile 0 center is y = 2300, tile 1 center is y = 2900.
      const ptTile0 = planPointToClient(svg as unknown as SVGSVGElement, 3600, 2300, 0, 20000, 16000);
      const ptTile1 = planPointToClient(svg as unknown as SVGSVGElement, 3600, 2900, 0, 20000, 16000);

      act(() => {
        doc.browserPointerClickSequence(rowHitRect, { fromX: ptTile0.clientX, fromY: ptTile0.clientY });
      });
      act(() => {
        doc.browserPointerClickSequence(rowHitRect, {
          fromX: ptTile1.clientX,
          fromY: ptTile1.clientY,
          shiftKey: true,
        });
      });

      act(() => {
        const paletteRow = container.queryAll(
          (el) => el.textContent.includes('New rack design') && el.classList.contains('palette-item'),
        )[0];
        if (paletteRow) paletteRow.click();
      });
      act(() => {
        const assignBtn = container.queryAll(
          (el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Assign 2 racks',
        )[0]!;
        assignBtn.click();
      });

      expect(container.textContent).toContain('2 racks selected');
      expect(findInspectorInput('Rack label')).toBeUndefined();

      const [rack1Id, rack2Id] = useAppStore.getState().project.layouts[0]!.assignments.map((a) => a.id);
      const getRackHitRect = (id: string): FakeElement =>
        container.querySelector(`[data-rack-assignment="${id}"]`)!.querySelector('rect')!;

      // 3. Pressing `rack1` without modifiers and dragging south by 2 tiles (1200 mm) moves BOTH racks together and keeps both selected.
      const dragEnd = planPointToClient(svg as unknown as SVGSVGElement, 3600, 2300 + 1200, 0, 20000, 16000);
      act(() => {
        doc.browserPointerClickSequence(getRackHitRect(rack1Id!), {
          fromX: ptTile0.clientX,
          fromY: ptTile0.clientY,
          moves: [{ x: dragEnd.clientX, y: dragEnd.clientY }],
        });
      });
      expect(useAppStore.getState().project.layouts[0]!.assignments.map((a) => a.startTile)).toEqual([2, 3]);
      expect(container.textContent).toContain('2 racks selected');

      // 4. Plain-clicking `rack1` without modifiers (even with small click jitter <= 150 mm) narrows selection to ONLY `rack1`.
      const ptMovedRack1 = planPointToClient(svg as unknown as SVGSVGElement, 3600, 2000 + 2 * 600 + 300, 0, 20000, 16000);
      act(() => {
        doc.browserPointerClickSequence(getRackHitRect(rack1Id!), {
          fromX: ptMovedRack1.clientX,
          fromY: ptMovedRack1.clientY,
          moves: [{ x: ptMovedRack1.clientX + 2, y: ptMovedRack1.clientY + 2 }],
        });
      });
      expect(container.textContent).not.toContain('2 racks selected');
      expect(findInspectorInput('Rack label')?.value).toBe('C01-Row1-03');

      // 5. At low zoom (25% <= LOD_ZOOM_THRESHOLD), Shift-clicking `rack2` selects both racks, and plain-clicking `rack2` narrows to `rack2`.
      const zoomOutBtn = container
        .querySelector('.canvas-toolbar')!
        .queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '−')[0]!;
      while (!zoomOutBtn.disabled) {
        act(() => {
          zoomOutBtn.click();
        });
      }
      expect(container.querySelector('.zoom-level')?.textContent).toBe('25%');

      act(() => {
        doc.browserPointerClickSequence(getRackHitRect(rack1Id!), { shiftKey: false, fromX: 120, fromY: 120 });
      });
      // `rack2` is unselected at low zoom -> click via rowHitRect at tile 3 center (y = 2000 + 3 * 600 + 300 = 4100).
      const ptRack2LowZoom = planPointToClient(svg as unknown as SVGSVGElement, 3600, 4100, 0, 20000, 16000);
      act(() => {
        doc.browserPointerClickSequence(container.querySelector(`[data-row-hit="${row1Id}"]`)!, {
          fromX: ptRack2LowZoom.clientX,
          fromY: ptRack2LowZoom.clientY,
          shiftKey: true,
        });
      });
      expect(container.textContent).toContain('2 racks selected');

      act(() => {
        doc.browserPointerClickSequence(getRackHitRect(rack2Id!), {
          fromX: ptRack2LowZoom.clientX,
          fromY: ptRack2LowZoom.clientY,
        });
      });
      expect(container.textContent).not.toContain('2 racks selected');
      expect(findInspectorInput('Rack label')?.value).toBe('C01-Row1-04');

      // Reset zoom to 100%.
      act(() => {
        container.querySelector('.zoom-level')!.click();
      });

      // 6. Rows: click `All rows (2)` -> `2 rows — changes apply to all`, then plain-click `Row 1` header -> narrows to `Row 1`.
      clickGroupSelectBtn('All rows (2)');
      expect(container.textContent).toContain('2 rows — changes apply to all');
      expect(findInspectorInput('Row name')).toBeUndefined();

      const row1HeaderRect = getCanvasSvg()
        .queryAll((el) => el.tagName === 'text' && el.textContent === 'Row 1')[0]!
        .closest('g')!
        .parentElement!.querySelector('rect')!;
      act(() => {
        doc.browserPointerClickSequence(row1HeaderRect, { fromX: 150, fromY: 80 });
      });
      expect(container.textContent).not.toContain('2 rows — changes apply to all');
      expect(findInspectorInput('Row name')?.value).toBe('Row 1');

      // 7. Aisles (+ resize handle): add 2 cold aisles, click `Cold aisles (2)`, plain-click first aisle -> `1 aisle`;
      //    re-select `Cold aisles (2)` and plain-click `.resize-handle` -> `1 aisle`.
      clickAddMenuItem('Aisle');
      clickAddMenuItem('Aisle');
      clickGroupSelectBtn('Cold aisles (2)');
      expect(container.textContent).toContain('2 aisles — changes apply to all');

      const firstAisleRect = getCanvasSvg()
        .queryAll((el) => el.tagName === 'text' && el.textContent.startsWith('cold aisle'))[0]!
        .parentElement!.querySelector('rect')!;
      act(() => {
        doc.browserPointerClickSequence(firstAisleRect, { fromX: 200, fromY: 200 });
      });
      expect(container.textContent).toContain('1 aisle');
      expect(container.textContent).not.toContain('2 aisles — changes apply to all');

      clickGroupSelectBtn('Cold aisles (2)');
      expect(container.textContent).toContain('2 aisles — changes apply to all');
      const secondResizeHandle = getCanvasSvg().queryAll((el) => el.classList.contains('resize-handle'))[1]!;
      act(() => {
        doc.browserPointerClickSequence(secondResizeHandle, { fromX: 240, fromY: 200 });
      });
      expect(container.textContent).toContain('1 aisle');

      // 8. Trays: add overhead Tray and Floating tray, click `All trays (2)`, plain-click overhead tray -> `1 tray`.
      clickAddMenuItem('Tray');
      clickAddMenuItem('Floating tray');
      clickGroupSelectBtn('All trays (2)');
      expect(container.textContent).toContain('2 trays — changes apply to all');

      const trayText = getCanvasSvg().queryAll(
        (el) => el.tagName === 'text' && el.textContent.includes('tray (overhead)'),
      )[0]!;
      act(() => {
        doc.browserPointerClickSequence(trayText, { fromX: 210, fromY: 260 });
      });
      expect(container.textContent).toContain('1 tray');
      expect(container.textContent).not.toContain('2 trays — changes apply to all');

      // 9. Facilities: add PDU and Cooling, click `Facilities (2)`, plain-click `PDU 1` -> `1 facility` with `Name = "PDU 1"`.
      clickAddMenuItem('PDU');
      clickAddMenuItem('Cooling');
      clickGroupSelectBtn('Facilities (2)');
      expect(container.textContent).toContain('2 facilities — changes apply to all');
      expect(findInspectorInput('Name')?.value).not.toBe('PDU 1');

      const pdu1Rect = getCanvasSvg()
        .queryAll((el) => el.tagName === 'text' && el.textContent.startsWith('PDU 1'))[0]!
        .parentElement!.querySelector('rect')!;
      act(() => {
        doc.browserPointerClickSequence(pdu1Rect, { fromX: 80, fromY: 80 });
      });
      expect(container.textContent).toContain('1 facility');
      expect(findInspectorInput('Name')?.value).toBe('PDU 1');

      // 10. Doors: add 2 doors, click `Doors (2)`, verify `pointercancel` keeps `2 doors`, then plain-click `Entry` -> `1 door` (`Name = "Entry"`).
      clickAddMenuItem('Door');
      clickAddMenuItem('Door');
      clickGroupSelectBtn('Doors (2)');
      expect(container.textContent).toContain('2 doors — changes apply to all');

      const entryLine = getCanvasSvg()
        .queryAll((el) => el.tagName === 'title' && el.textContent.startsWith('Entry —'))[0]!
        .parentElement!.querySelector('line')!;

      act(() => {
        entryLine.dispatch('pointerdown', { pointerId: 11, button: 0, buttons: 1, clientX: 300, clientY: 500 });
        const captured = doc.pointerCaptures.get(11) ?? getCanvasSvg();
        captured.dispatch('pointercancel', { pointerId: 11, clientX: 300, clientY: 500 });
      });
      expect(container.textContent).toContain('2 doors — changes apply to all');

      act(() => {
        doc.browserPointerClickSequence(entryLine, { fromX: 300, fromY: 500 });
      });
      expect(container.textContent).toContain('1 door');
      expect(findInspectorInput('Name')?.value).toBe('Entry');

      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });
});
