import { act, type ReactElement } from 'react';
import { emptyProjectWithTestDevices, CATALOG_DEVICE_FIXTURES } from './catalog-fixture';
import { afterEach, describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { Library } from '../library/library';
import { rackGeometry, unitTopY } from '../../drawing/rack-geometry';
import { onFace } from '../rack/side-elements';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';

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
  selectionStart: number | null = null;
  selectionEnd: number | null = null;
  scrollTop = 0;
  scrollLeft = 0;
  clientWidth = 960;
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
    return { x: 0, y: 0, left: 0, top: 0, right: 960, bottom: 640, width: 960, height: 640, toJSON: () => ({}) };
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
    const scale = (widthAttr > 0 && vbW > 0 ? widthAttr / vbW : 1.4) * zoom;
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

class FakeIFrameElement extends FakeElement {}

class FakeWindow extends FakeEventTarget {
  document: FakeDocument;
  HTMLIFrameElement = FakeIFrameElement;
  HTMLElement = FakeElement;
  HTMLInputElement = FakeElement;
  HTMLTextAreaElement = FakeElement;
  HTMLSelectElement = FakeElement;
  HTMLDetailsElement = FakeElement;
  SVGElement = FakeElement;
  Event = class {};
  ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  requestAnimationFrame: (cb: (t: number) => void) => ReturnType<typeof setTimeout>;
  cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => void;

  constructor(doc: FakeDocument) {
    super();
    this.document = doc;
    this.requestAnimationFrame = (cb) => setTimeout(() => cb(0), 0);
    this.cancelAnimationFrame = (id) => clearTimeout(id);
  }
}

class FakeDocument extends FakeNode {
  body: FakeElement;
  documentElement: FakeElement;
  activeElement: FakeElement | null = null;
  oninput: null = null;
  HTMLIFrameElement = FakeIFrameElement;
  defaultView: FakeWindow;

  constructor() {
    super(9, '#document', null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.body);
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

const DOM_KEYS = [
  'window',
  'document',
  'localStorage',
  'confirm',
  'alert',
  'IS_REACT_ACT_ENVIRONMENT',
  'HTMLElement',
  'HTMLInputElement',
  'HTMLTextAreaElement',
  'HTMLSelectElement',
  'HTMLDetailsElement',
  'SVGElement',
  'HTMLIFrameElement',
  'DOMPoint',
  'ResizeObserver',
  'requestAnimationFrame',
  'cancelAnimationFrame',
] as const;

const prevGlobals = new Map<string, unknown>();
const pendingRafs = new Set<ReturnType<typeof setTimeout>>();
let unmountActiveRoot: (() => Promise<void>) | null = null;

function installFakeDom(): { doc: FakeDocument; win: FakeWindow; container: FakeElement } {
  const g = globalThis as Record<string, unknown>;
  for (const k of DOM_KEYS) {
    if (!prevGlobals.has(k)) prevGlobals.set(k, g[k]);
  }
  const storageMap = new Map<string, string>();
  g.localStorage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => {
      storageMap.set(k, String(v));
    },
    removeItem: (k: string) => {
      storageMap.delete(k);
    },
    clear: () => {
      storageMap.clear();
    },
  };
  g.confirm = () => true;
  g.alert = () => undefined;
  const doc = new FakeDocument();
  doc.defaultView.requestAnimationFrame = (cb: (t: number) => void) => {
    const id = setTimeout(() => {
      pendingRafs.delete(id);
      cb(0);
    }, 0);
    pendingRafs.add(id);
    return id;
  };
  doc.defaultView.cancelAnimationFrame = (id: ReturnType<typeof setTimeout>) => {
    pendingRafs.delete(id);
    clearTimeout(id);
  };
  g.IS_REACT_ACT_ENVIRONMENT = true;
  g.document = doc;
  g.window = doc.defaultView;
  g.HTMLElement = FakeElement;
  g.HTMLInputElement = FakeElement;
  g.HTMLTextAreaElement = FakeElement;
  g.HTMLSelectElement = FakeElement;
  g.HTMLDetailsElement = FakeElement;
  g.SVGElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.DOMPoint = class FakeDomPoint {
    readonly x: number;
    readonly y: number;
    constructor(x = 0, y = 0) {
      this.x = x;
      this.y = y;
    }
    matrixTransform(m: { a: number; b: number; c: number; d: number; e: number; f: number }) {
      return new FakeDomPoint(this.x * m.a + this.y * m.c + m.e, this.x * m.b + this.y * m.d + m.f);
    }
  };
  g.ResizeObserver = doc.defaultView.ResizeObserver;
  g.requestAnimationFrame = doc.defaultView.requestAnimationFrame;
  g.cancelAnimationFrame = doc.defaultView.cancelAnimationFrame;

  const container = doc.createElement('div');
  doc.body.appendChild(container);
  return { doc, win: doc.defaultView, container };
}

afterEach(async () => {
  for (const id of pendingRafs) clearTimeout(id);
  pendingRafs.clear();
  if (unmountActiveRoot) {
    await unmountActiveRoot();
    unmountActiveRoot = null;
  }
  await new Promise((r) => setTimeout(r, 0));
  const g = globalThis as Record<string, unknown>;
  for (const k of DOM_KEYS) {
    const prev = prevGlobals.get(k);
    if (prev === undefined) delete g[k];
    else g[k] = prev;
  }
  prevGlobals.clear();
});

function elevationPointToClient(svg: FakeElement, svgX: number, svgY: number) {
  const ctm = svg.getScreenCTM()!;
  return { clientX: svgX * ctm.a + ctm.e, clientY: svgY * ctm.d + ctm.f };
}

describe('Rack Designer Elevation multi-U and repeated-stack drop preview', () => {
  it('draws a full N-unit drop-target preview for multi-U devices on valid, colliding, and top-overhanging target slots', async () => {
    const { container } = installFakeDom();
    const { createRoot } = await import('react-dom/client');
    const { useAppStore } = await import('../../state/store');
    const { DesignerModule } = await import('../../features/designer/designer-module');

    const prevState = useAppStore.getState();
    const prevProject = prevState.project;
    const prevSelected = prevState.selected;

    try {
      useAppStore.getState().setProject(emptyProjectWithTestDevices());
      const root = createRoot(container as unknown as Element);
      unmountActiveRoot = async () => {
        act(() => {
          root.unmount();
        });
      };

      const renderUi = (el: ReactElement) => {
        act(() => {
          root.render(el);
        });
      };

      renderUi(<DesignerModule />);

      // 1. Create a 48 RU Server Rack design via `designer.left.header`
      act(() => {
        container
          .queryAll((el) => el.tagName === 'BUTTON' && el.closest('.sidebar-head') !== null && el.textContent.trim() === '+ New')[0]!
          .click();
      });
      const templateSelect = container
        .queryAll((el) => el.tagName === 'LABEL' && el.closest('.sidebar') !== null && el.textContent.startsWith('Rack template'))[0]!
        .querySelector('select')!;
      const server48Opt = templateSelect.options.find((o) => o.value === 'server-48ru-800')!;
      expect(server48Opt).toBeDefined();
      act(() => {
        templateSelect.value = 'server-48ru-800';
        templateSelect.dispatch('change', { bubbles: true });
      });
      act(() => {
        container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Create')[0]!.click();
      });

      const setBottomUnit = (unit: number) => {
        const deviceTabBtn = container.queryAll(
          (el) => el.tagName === 'BUTTON' && el.closest('.inspector') !== null && el.textContent.trim() === 'Device',
        )[0]!;
        act(() => {
          deviceTabBtn.click();
        });
        const input = container
          .queryAll(
            (el) => el.tagName === 'LABEL' && el.closest('.inspector-inner') !== null && el.textContent.startsWith('Bottom unit'),
          )[0]!
          .querySelector('input')!;
        act(() => {
          input.focus();
          Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(input, String(unit));
          input.dispatch('input', { bubbles: true });
        });
        act(() => {
          input.blur();
        });
      };

      // 2. Place `2U Server` (`2 RU`) and move to `U40` (`U40–U41`)
      act(() => {
        container
          .queryAll((el) => el.classList.contains('palette-item') && el.textContent.includes('2U Server'))[0]!
          .dispatch('dblclick', { bubbles: true });
      });
      setBottomUnit(40);

      // 3. Place `In-Rack Liquid-to-Air CDU 7kW` (`4 RU`) and move to `U44` (`U44–U47`)
      act(() => {
        container
          .queryAll((el) => el.classList.contains('palette-item') && el.textContent.includes('In-Rack Liquid-to-Air CDU 7kW'))[0]!
          .dispatch('dblclick', { bubbles: true });
      });
      setBottomUnit(44);

      const project = useAppStore.getState().project;
      const lib = new Library(BUILTIN_CATALOG, project);
      const design = project.rackDesigns[0]!;
      const rack = lib.racks.get(design.templateId)!;
      expect(rack.units).toBe(48);
      const geoFront = rackGeometry({ ...rack, sideElements: rack.sideElements.filter((e) => onFace(e, 'front')) }, 0);
      const bodyCenterX = geoFront.originX + geoFront.railW + geoFront.bodyW / 2;
      const getSvg = () => container.querySelector('svg.drawing')!;
      const getPreviewRects = () =>
        container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('data-export') === 'skip');

      // Press at the bottom unit (`U44`) center of `CDU1` (`U44–U47`) so pointer offset aligns with bottom unit center
      const cduGroup = container
        .queryAll((el) => el.tagName === 'title' && el.textContent.startsWith('CDU1 —'))
        .map((t) => t.parentNode as FakeElement)[0]!;
      expect(cduGroup).toBeDefined();

      const startPt = elevationPointToClient(getSvg(), bodyCenterX, unitTopY(geoFront, rack, 44) + geoFront.unitPx / 2);
      const hoverU38Pt = elevationPointToClient(getSvg(), bodyCenterX, unitTopY(geoFront, rack, 38) + geoFront.unitPx / 2);
      const hoverU35Pt = elevationPointToClient(getSvg(), bodyCenterX, unitTopY(geoFront, rack, 35) + geoFront.unitPx / 2);
      const hoverU46Pt = elevationPointToClient(getSvg(), bodyCenterX, unitTopY(geoFront, rack, 46) + geoFront.unitPx / 2);

      // 4a. Hover `CDU1` (`4 RU`) over `U38` (`U38–U41` overlaps `SRV1` at `U40–U41`): full `4 RU` (`72px`) red danger preview
      act(() => {
        cduGroup.dispatch('pointerdown', {
          bubbles: true,
          button: 0,
          pointerId: 1,
          clientX: startPt.clientX,
          clientY: startPt.clientY,
        });
        getSvg().dispatch('pointermove', {
          bubbles: true,
          buttons: 1,
          pointerId: 1,
          clientX: hoverU38Pt.clientX,
          clientY: hoverU38Pt.clientY,
        });
      });

      expect(getPreviewRects()).toHaveLength(1);
      const collideRect = getPreviewRects()[0]!;
      expect(collideRect.getAttribute('x')).toBe(String(geoFront.originX + geoFront.railW));
      expect(collideRect.getAttribute('width')).toBe(String(geoFront.bodyW));
      expect(collideRect.getAttribute('y')).toBe(String(unitTopY(geoFront, rack, 41))); // 186 (top of U41, not 240)
      expect(collideRect.getAttribute('height')).toBe(String(4 * geoFront.unitPx)); // 72 (4 RU, not 18)
      expect(collideRect.getAttribute('stroke')).toBe('var(--status-danger)');

      // 4b. Hover `CDU1` (`4 RU`) over valid `U35` (`U35–U38` free): full `4 RU` (`72px`) blue selection preview
      act(() => {
        getSvg().dispatch('pointermove', {
          bubbles: true,
          buttons: 1,
          pointerId: 1,
          clientX: hoverU35Pt.clientX,
          clientY: hoverU35Pt.clientY,
        });
      });

      expect(getPreviewRects()).toHaveLength(1);
      const validRect = getPreviewRects()[0]!;
      expect(validRect.getAttribute('y')).toBe(String(unitTopY(geoFront, rack, 38))); // 240 (top of U38, not 294)
      expect(validRect.getAttribute('height')).toBe(String(4 * geoFront.unitPx)); // 72 (4 RU, not 18)
      expect(validRect.getAttribute('stroke')).toBe('var(--canvas-selection)');

      // 4c. Hover `CDU1` (`4 RU`) over `U46` (`U46–U49` overhanging top of 48 RU rack): full `4 RU` red danger preview
      act(() => {
        getSvg().dispatch('pointermove', {
          bubbles: true,
          buttons: 1,
          pointerId: 1,
          clientX: hoverU46Pt.clientX,
          clientY: hoverU46Pt.clientY,
        });
      });

      expect(getPreviewRects()).toHaveLength(1);
      const overhangRect = getPreviewRects()[0]!;
      expect(overhangRect.getAttribute('y')).toBe(String(unitTopY(geoFront, rack, 49))); // 42 (1 RU above U48)
      expect(overhangRect.getAttribute('height')).toBe(String(4 * geoFront.unitPx)); // 72
      expect(overhangRect.getAttribute('stroke')).toBe('var(--status-danger)');

      // 4d. Release at valid `U35` -> moves `CDU1` to `U35` and clears preview
      act(() => {
        getSvg().dispatch('pointermove', {
          bubbles: true,
          buttons: 1,
          pointerId: 1,
          clientX: hoverU35Pt.clientX,
          clientY: hoverU35Pt.clientY,
        });
        getSvg().dispatch('pointerup', {
          bubbles: true,
          button: 0,
          pointerId: 1,
          clientX: hoverU35Pt.clientX,
          clientY: hoverU35Pt.clientY,
        });
      });

      expect(getPreviewRects()).toHaveLength(0);
      expect(
        useAppStore.getState().project.rackDesigns[0]!.placements.find((p) => p.label === 'CDU1')!.mount,
      ).toEqual({
        kind: 'rack',
        position: 35,
        face: 'front',
      });
    } finally {
      if (unmountActiveRoot) {
        await unmountActiveRoot();
        unmountActiveRoot = null;
      }
      useAppStore.setState({ project: prevProject, selected: prevSelected });
    }
  });

  it('draws the stacked N-unit footprint for repeated fillers and repeatable multi-U devices across RU and OU racks', async () => {
    const { container } = installFakeDom();
    const { createRoot } = await import('react-dom/client');
    const { useAppStore } = await import('../../state/store');
    const { RackElevation } = await import('../../features/designer/rack-elevation');

    const prevState = useAppStore.getState();
    const prevProject = prevState.project;

    try {
      const root = createRoot(container as unknown as Element);
      unmountActiveRoot = async () => {
        act(() => {
          root.unmount();
        });
      };

      // Custom 2 RU repeatable device (`repeatable: true`) + `Blanking Panel` (`1U × 3`) + `2U Server` obstacle
      const baseProject = emptyProjectWithTestDevices();
      const repSrv = {
        ...CATALOG_DEVICE_FIXTURES.find((d) => d.id === 'server-2u-2s')!,
        id: 'acme-rep-2u-srv',
        name: 'Acme Repeatable 2U Server',
        repeatable: true,
      };
      const ruDesign = {
        ...newDesign('d-ru', 'Acme Compute Rack', 'server-48ru-800', 'ACR'),
        placements: [
          newPlacement('p-obs', 'server-2u-2s', 'SRV1', { kind: 'rack', position: 20, face: 'front' }),
          { ...newPlacement('p-bp', 'blanking-panel', 'BP1', { kind: 'rack', position: 10, face: 'front' }), repeat: 3 },
          { ...newPlacement('p-rep', 'acme-rep-2u-srv', 'SRV2', { kind: 'rack', position: 1, face: 'front' }), repeat: 3 },
        ],
      };
      const ouDesign = {
        ...newDesign('d-ou', 'Acme Open Rack', 'orw-48ou', 'AOR'),
        placements: [
          { ...newPlacement('p-ou-bp', 'blanking-panel', 'BP1', { kind: 'rack', position: 5, face: 'front' }), repeat: 4 },
        ],
      };
      const project = {
        ...baseProject,
        devices: [...baseProject.devices, repSrv],
        rackDesigns: [ruDesign, ouDesign],
      };
      const lib = new Library(BUILTIN_CATALOG, project);

      // Part 1: RU rack — `BP1 ×3` (`3 RU`) and `SRV2 ×3` (`6 RU`)
      act(() => {
        root.render(
          <RackElevation
            lib={lib}
            design={ruDesign}
            onSelect={() => {}}
            onSelectCable={() => {}}
            onDropDevice={() => {}}
            onMove={() => {}}
          />,
        );
      });

      const ruRack = lib.racks.get('server-48ru-800')!;
      const geoFront = rackGeometry({ ...ruRack, sideElements: ruRack.sideElements.filter((e) => onFace(e, 'front')) }, 0);
      const geoRear = rackGeometry({ ...ruRack, sideElements: ruRack.sideElements.filter((e) => onFace(e, 'rear')) }, 0);
      const panelW = geoFront.width + 20;
      const frontX = geoFront.originX + geoFront.railW + geoFront.bodyW / 2;
      const rearX = panelW + geoRear.originX + geoRear.railW + geoRear.bodyW / 2;
      const getSvg = () => container.querySelector('svg.drawing')!;
      const getPreviewRects = () =>
        container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('data-export') === 'skip');

      // Drag `BP1 ×3` (`3 RU`, at `U10–U12`) to `U19` on `front` (`U19–U21` collides with `SRV1` at `U20–U21`)
      const bpGroup = container
        .queryAll((el) => el.tagName === 'title' && el.textContent.startsWith('BP1 —'))
        .map((t) => t.parentNode as FakeElement)[0]!;
      const bpStart = elevationPointToClient(getSvg(), frontX, unitTopY(geoFront, ruRack, 10) + geoFront.unitPx / 2);
      const bpCollide = elevationPointToClient(getSvg(), frontX, unitTopY(geoFront, ruRack, 19) + geoFront.unitPx / 2);
      const bpRearValid = elevationPointToClient(getSvg(), rearX, unitTopY(geoRear, ruRack, 30) + geoRear.unitPx / 2);

      act(() => {
        bpGroup.dispatch('pointerdown', { bubbles: true, button: 0, pointerId: 2, clientX: bpStart.clientX, clientY: bpStart.clientY });
        getSvg().dispatch('pointermove', { bubbles: true, buttons: 1, pointerId: 2, clientX: bpCollide.clientX, clientY: bpCollide.clientY });
      });

      expect(getPreviewRects()).toHaveLength(1);
      expect(getPreviewRects()[0]!.getAttribute('y')).toBe(String(unitTopY(geoFront, ruRack, 21)));
      expect(getPreviewRects()[0]!.getAttribute('height')).toBe(String(3 * geoFront.unitPx)); // 54px (3 RU)
      expect(getPreviewRects()[0]!.getAttribute('stroke')).toBe('var(--status-danger)');

      // Drag `BP1 ×3` across onto `rear` at `U30` (`U30–U32` free on rear since `SRV1` at U20–U21 is clear)
      act(() => {
        getSvg().dispatch('pointermove', { bubbles: true, buttons: 1, pointerId: 2, clientX: bpRearValid.clientX, clientY: bpRearValid.clientY });
      });

      expect(getPreviewRects()).toHaveLength(1);
      expect(getPreviewRects()[0]!.getAttribute('x')).toBe(String(geoRear.originX + geoRear.railW));
      expect(getPreviewRects()[0]!.getAttribute('y')).toBe(String(unitTopY(geoRear, ruRack, 32)));
      expect(getPreviewRects()[0]!.getAttribute('height')).toBe(String(3 * geoRear.unitPx)); // 54px (3 RU)
      expect(getPreviewRects()[0]!.getAttribute('stroke')).toBe('var(--canvas-selection)');

      act(() => {
        getSvg().dispatch('pointerup', { bubbles: true, button: 0, pointerId: 2, clientX: bpRearValid.clientX, clientY: bpRearValid.clientY });
      });

      // Drag `SRV2 ×3` (`2 RU × 3 = 6 RU`, at `U1–U6`) to `U25` (`U25–U30` free)
      const repGroup = container
        .queryAll((el) => el.tagName === 'title' && el.textContent.startsWith('SRV2 —'))
        .map((t) => t.parentNode as FakeElement)[0]!;
      const repStart = elevationPointToClient(getSvg(), frontX, unitTopY(geoFront, ruRack, 1) + geoFront.unitPx / 2);
      const repValid = elevationPointToClient(getSvg(), frontX, unitTopY(geoFront, ruRack, 25) + geoFront.unitPx / 2);

      act(() => {
        repGroup.dispatch('pointerdown', { bubbles: true, button: 0, pointerId: 3, clientX: repStart.clientX, clientY: repStart.clientY });
        getSvg().dispatch('pointermove', { bubbles: true, buttons: 1, pointerId: 3, clientX: repValid.clientX, clientY: repValid.clientY });
      });

      expect(getPreviewRects()).toHaveLength(1);
      expect(getPreviewRects()[0]!.getAttribute('y')).toBe(String(unitTopY(geoFront, ruRack, 30)));
      expect(getPreviewRects()[0]!.getAttribute('height')).toBe(String(6 * geoFront.unitPx)); // 108px (6 RU)
      expect(getPreviewRects()[0]!.getAttribute('stroke')).toBe('var(--canvas-selection)');

      act(() => {
        getSvg().dispatch('pointerup', { bubbles: true, button: 0, pointerId: 3, clientX: repValid.clientX, clientY: repValid.clientY });
      });

      // Part 2: OU rack (`orw-48ou`) — `BP1 ×4` (`4 OU`)
      act(() => {
        root.render(
          <RackElevation
            lib={lib}
            design={ouDesign}
            onSelect={() => {}}
            onSelectCable={() => {}}
            onDropDevice={() => {}}
            onMove={() => {}}
          />,
        );
      });

      const ouRack = lib.racks.get('orw-48ou')!;
      const ouFrontGeo = rackGeometry({ ...ouRack, sideElements: ouRack.sideElements.filter((e) => onFace(e, 'front')) }, 0);
      const ouFrontX = ouFrontGeo.originX + ouFrontGeo.railW + ouFrontGeo.bodyW / 2;
      const ouBpGroup = container
        .queryAll((el) => el.tagName === 'title' && el.textContent.startsWith('BP1 —'))
        .map((t) => t.parentNode as FakeElement)[0]!;
      const ouStart = elevationPointToClient(getSvg(), ouFrontX, unitTopY(ouFrontGeo, ouRack, 5) + ouFrontGeo.unitPx / 2);
      const ouHover = elevationPointToClient(getSvg(), ouFrontX, unitTopY(ouFrontGeo, ouRack, 15) + ouFrontGeo.unitPx / 2);

      act(() => {
        ouBpGroup.dispatch('pointerdown', { bubbles: true, button: 0, pointerId: 4, clientX: ouStart.clientX, clientY: ouStart.clientY });
        getSvg().dispatch('pointermove', { bubbles: true, buttons: 1, pointerId: 4, clientX: ouHover.clientX, clientY: ouHover.clientY });
      });

      expect(getPreviewRects()).toHaveLength(1);
      expect(getPreviewRects()[0]!.getAttribute('y')).toBe(String(unitTopY(ouFrontGeo, ouRack, 18)));
      expect(getPreviewRects()[0]!.getAttribute('height')).toBe(String(4 * ouFrontGeo.unitPx)); // 72px (4 OU)
      expect(getPreviewRects()[0]!.getAttribute('stroke')).toBe('var(--canvas-selection)');
    } finally {
      if (unmountActiveRoot) {
        await unmountActiveRoot();
        unmountActiveRoot = null;
      }
      useAppStore.setState({ project: prevProject });
    }
  });
});
