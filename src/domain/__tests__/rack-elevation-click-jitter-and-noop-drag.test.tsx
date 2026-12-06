import { act, type ReactElement } from 'react';
import { emptyProjectWithTestDevices } from './catalog-fixture';
import { afterEach, describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { Library } from '../library/library';
import { rackGeometry, sideSlotRect, unitTopY } from '../../drawing/rack-geometry';
import { onFace } from '../rack/side-elements';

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

describe('Rack Designer Elevation click jitter and no-op mount drag', () => {
  it('keeps Face, saved clean state, and undo history intact on 1-4px clicks on front/rear panels and on drags released back on the existing mount', async () => {
    const { container } = installFakeDom();
    const { createRoot } = await import('react-dom/client');
    const { useAppStore } = await import('../../state/store');
    const { ProjectMenu } = await import('../../app/project-menu');
    const { DesignerModule } = await import('../../features/designer/designer-module');

    const prevState = useAppStore.getState();
    const prevProject = prevState.project;
    const prevSelected = prevState.selected;
    const prevFile = prevState.file;
    const prevSavedProject = prevState.savedProject;
    const prevPast = prevState.past;
    const prevFuture = prevState.future;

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

      renderUi(
        <>
          <ProjectMenu />
          <DesignerModule />
        </>,
      );

      // 1. Create `Acme Compute Rack` (`ACR`) in `designer.left.header`
      act(() => {
        container
          .queryAll((el) => el.tagName === 'BUTTON' && el.closest('.sidebar-head') !== null && el.textContent.trim() === '+ New')[0]!
          .click();
      });
      const nameInput = container.queryAll(
        (el) => el.tagName === 'INPUT' && el.closest('.sidebar') !== null && el.value === 'New rack design',
      )[0]!;
      act(() => {
        Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(nameInput, 'Acme Compute Rack');
        nameInput.dispatch('input', { bubbles: true });
      });
      act(() => {
        container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Create')[0]!.click();
      });

      // 2. Place `SW1` (`64x800G OSFP Switch (2PSU)`) at `Bottom unit: 1`, `Face: Front` in `designer.left.device-palette`
      act(() => {
        container
          .queryAll((el) => el.classList.contains('palette-item') && el.textContent.includes('64x800G OSFP Switch (2PSU)'))[0]!
          .dispatch('dblclick', { bubbles: true });
      });

      // 3. Zoom out in `designer.canvas.zoom`, open `Device` in `designer.right.tabs`, and mark project saved in `shell.topbar.project`
      const zoomOutBtn = container.queryAll(
        (el) => el.tagName === 'BUTTON' && el.getAttribute('aria-label') === 'Zoom out',
      )[0]!;
      act(() => {
        zoomOutBtn.click();
        zoomOutBtn.click();
        zoomOutBtn.click();
      });
      expect(
        container.queryAll((el) => el.classList.contains('zoom-level'))[0]!.textContent.trim(),
      ).toBe('67%');

      const deviceTabBtn = container.queryAll(
        (el) => el.tagName === 'BUTTON' && el.closest('.inspector') !== null && el.textContent.trim() === 'Device',
      )[0]!;
      act(() => {
        deviceTabBtn.click();
      });

      act(() => {
        useAppStore
          .getState()
          .bindFile({ name: 'untitled-project.dclab.json' }, useAppStore.getState().project);
      });

      const isDirty = () =>
        container.queryAll((el) => el.classList.contains('file-dirty')).length > 0;
      const getFaceSelectValue = () => {
        const label = container.queryAll(
          (el) => el.tagName === 'LABEL' && el.closest('.inspector-inner') !== null && el.textContent.startsWith('Face'),
        )[0]!;
        return label.querySelector('select')!.value;
      };
      const getSw1Groups = () =>
        container
          .queryAll((el) => el.tagName === 'title' && el.textContent.startsWith('SW1 —'))
          .map((t) => t.parentNode as FakeElement);
      const getSw1DashArrayPairs = () =>
        getSw1Groups().map((g) => g.querySelector('rect')!.getAttribute('stroke-dasharray'));

      const savedSnapshot = useAppStore.getState().project;
      const baselinePastLen = useAppStore.getState().past.length;
      expect(isDirty()).toBe(false);
      expect(getFaceSelectValue()).toBe('front');
      expect(getSw1DashArrayPairs()).toEqual([null, '4 2']);

      // Compute exact viewport client coordinates on `front` and `rear` panels in `designer.canvas.viewport`
      const lib = new Library(BUILTIN_CATALOG, savedSnapshot);
      const design0 = savedSnapshot.rackDesigns[0]!;
      const rack = lib.racks.get(design0.templateId)!;
      const geoFront = rackGeometry({ ...rack, sideElements: rack.sideElements.filter((e) => onFace(e, 'front')) }, 0);
      const geoRear = rackGeometry({ ...rack, sideElements: rack.sideElements.filter((e) => onFace(e, 'rear')) }, 0);
      const panelW = geoFront.width + 20;
      const getSvg = () => container.querySelector('svg.drawing')!;
      const elevationPointToClient = (svg: FakeElement, svgX: number, svgY: number) => {
        const ctm = svg.getScreenCTM()!;
        return { clientX: svgX * ctm.a + ctm.e, clientY: svgY * ctm.d + ctm.f };
      };

      const frontUnit1Svg = {
        x: geoFront.originX + geoFront.railW + geoFront.bodyW / 2,
        y: unitTopY(geoFront, rack, 1) + geoFront.unitPx / 2,
      };
      const rearUnit1Svg = {
        x: panelW + geoRear.originX + geoRear.railW + geoRear.bodyW / 2,
        y: unitTopY(geoRear, rack, 1) + geoRear.unitPx / 2,
      };

      // Clear selection first so we also prove click-with-jitter selects `SW1`
      act(() => {
        const bgRect = container.querySelector('svg.drawing')!.querySelector('rect')!;
        bgRect.dispatch('pointerdown', { bubbles: true, button: 0 });
      });
      expect(
        container.queryAll((el) => el.tagName === 'BUTTON' && el.getAttribute('aria-label') === 'Delete device')[0]!.disabled,
      ).toBe(true);

      // 4. Step 5 from repro: Click `SW1` on `front` with 1px pointer movement across separate frames
      const frontPt = elevationPointToClient(getSvg(), frontUnit1Svg.x, frontUnit1Svg.y);
      act(() => {
        const [frontGroup] = getSw1Groups();
        frontGroup!.dispatch('pointerdown', {
          bubbles: true,
          button: 0,
          pointerId: 11,
          clientX: frontPt.clientX,
          clientY: frontPt.clientY,
        });
      });
      act(() => {
        getSvg().dispatch('pointermove', {
          bubbles: true,
          buttons: 1,
          pointerId: 11,
          clientX: frontPt.clientX + 1,
          clientY: frontPt.clientY,
        });
      });
      act(() => {
        getSvg().dispatch('pointerup', {
          bubbles: true,
          button: 0,
          pointerId: 11,
          clientX: frontPt.clientX + 1,
          clientY: frontPt.clientY,
        });
      });

      expect(
        container.queryAll((el) => el.tagName === 'BUTTON' && el.getAttribute('aria-label') === 'Delete device')[0]!.disabled,
      ).toBe(false);
      expect(useAppStore.getState().project).toBe(savedSnapshot);
      expect(isDirty()).toBe(false);
      expect(useAppStore.getState().past).toHaveLength(baselinePastLen);
      expect(useAppStore.getState().project.rackDesigns[0]!.placements[0]!.mount).toEqual({
        kind: 'rack',
        position: 1,
        face: 'front',
      });
      expect(getFaceSelectValue()).toBe('front');

      // 5. Step 7 from repro: Click dashed `SW1` on `rear` with 1px pointer movement (and 2px x + 2px y jitter) across frames
      const rearPt = elevationPointToClient(getSvg(), rearUnit1Svg.x, rearUnit1Svg.y);
      for (const [jx, jy] of [
        [1, 0],
        [2, 2],
        [0, 4],
      ] as const) {
        act(() => {
          const [, rearGhostGroup] = getSw1Groups();
          rearGhostGroup!.dispatch('pointerdown', {
            bubbles: true,
            button: 0,
            pointerId: 12,
            clientX: rearPt.clientX,
            clientY: rearPt.clientY,
          });
        });
        act(() => {
          getSvg().dispatch('pointermove', {
            bubbles: true,
            buttons: 1,
            pointerId: 12,
            clientX: rearPt.clientX + jx,
            clientY: rearPt.clientY + jy,
          });
        });
        act(() => {
          getSvg().dispatch('pointerup', {
            bubbles: true,
            button: 0,
            pointerId: 12,
            clientX: rearPt.clientX + jx,
            clientY: rearPt.clientY + jy,
          });
        });
      }

      expect(useAppStore.getState().project).toBe(savedSnapshot);
      expect(isDirty()).toBe(false);
      expect(useAppStore.getState().past).toHaveLength(baselinePastLen);
      expect(useAppStore.getState().project.rackDesigns[0]!.placements[0]!.mount).toEqual({
        kind: 'rack',
        position: 1,
        face: 'front',
      });
      expect(getFaceSelectValue()).toBe('front');
      expect(getSw1DashArrayPairs()).toEqual([null, '4 2']);

      // 6. Real drag out to RU 8 (proving drag preview engages) and release BACK on existing mount (RU 1 on `front`)
      const frontUnit8Pt = elevationPointToClient(
        getSvg(),
        frontUnit1Svg.x,
        unitTopY(geoFront, rack, 8) + geoFront.unitPx / 2,
      );
      act(() => {
        const [frontGroup] = getSw1Groups();
        const svgEl = container.querySelector('svg.drawing')!;
        frontGroup!.dispatch('pointerdown', {
          bubbles: true,
          button: 0,
          pointerId: 13,
          clientX: frontPt.clientX,
          clientY: frontPt.clientY,
        });
        svgEl.dispatch('pointermove', {
          bubbles: true,
          buttons: 1,
          pointerId: 13,
          clientX: frontUnit8Pt.clientX,
          clientY: frontUnit8Pt.clientY,
        });
      });
      // Mid-drag: `SW1` is dimmed (`opacity="0.4"`) and a drop-preview rect (`data-export="skip"`) is rendered
      expect(getSw1Groups()[0]!.getAttribute('opacity')).toBe('0.4');
      expect(
        container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('data-export') === 'skip'),
      ).toHaveLength(1);

      act(() => {
        const svgEl = container.querySelector('svg.drawing')!;
        svgEl.dispatch('pointermove', {
          bubbles: true,
          buttons: 1,
          pointerId: 13,
          clientX: frontPt.clientX + 6,
          clientY: frontPt.clientY,
        });
        svgEl.dispatch('pointerup', {
          bubbles: true,
          button: 0,
          pointerId: 13,
          clientX: frontPt.clientX + 6,
          clientY: frontPt.clientY,
        });
      });

      expect(getSw1Groups()[0]!.getAttribute('opacity')).toBe('1');
      expect(useAppStore.getState().project).toBe(savedSnapshot);
      expect(isDirty()).toBe(false);
      expect(useAppStore.getState().past).toHaveLength(baselinePastLen);

      // 7. Clamped no-op `Bottom unit` input (`0 -> 1`) in `designer.right.device` also preserves state & undo history
      const bottomUnitInput = container
        .queryAll(
          (el) => el.tagName === 'LABEL' && el.closest('.inspector-inner') !== null && el.textContent.startsWith('Bottom unit'),
        )[0]!
        .querySelector('input')!;
      act(() => {
        bottomUnitInput.focus();
        Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(bottomUnitInput, '0');
        bottomUnitInput.dispatch('input', { bubbles: true });
      });
      act(() => {
        bottomUnitInput.blur();
      });
      expect(useAppStore.getState().project).toBe(savedSnapshot);
      expect(isDirty()).toBe(false);
      expect(useAppStore.getState().past).toHaveLength(baselinePastLen);

      // 8. `pointercancel` mid-drag aborts cleanly without committing
      act(() => {
        const [frontGroup] = getSw1Groups();
        const svgEl = container.querySelector('svg.drawing')!;
        frontGroup!.dispatch('pointerdown', {
          bubbles: true,
          button: 0,
          pointerId: 14,
          clientX: frontPt.clientX,
          clientY: frontPt.clientY,
        });
        svgEl.dispatch('pointermove', {
          bubbles: true,
          buttons: 1,
          pointerId: 14,
          clientX: frontUnit8Pt.clientX,
          clientY: frontUnit8Pt.clientY,
        });
        svgEl.dispatch('pointercancel', {
          bubbles: true,
          pointerId: 14,
        });
      });
      expect(useAppStore.getState().project).toBe(savedSnapshot);
      expect(isDirty()).toBe(false);
      expect(useAppStore.getState().past).toHaveLength(baselinePastLen);

      // 9. Intentional drag to RU 8 on `front` commits 1 undo step; single `undo()` restores clean saved state
      act(() => {
        const [frontGroup] = getSw1Groups();
        const svgEl = container.querySelector('svg.drawing')!;
        frontGroup!.dispatch('pointerdown', {
          bubbles: true,
          button: 0,
          pointerId: 15,
          clientX: frontPt.clientX,
          clientY: frontPt.clientY,
        });
        svgEl.dispatch('pointermove', {
          bubbles: true,
          buttons: 1,
          pointerId: 15,
          clientX: frontUnit8Pt.clientX,
          clientY: frontUnit8Pt.clientY,
        });
        svgEl.dispatch('pointerup', {
          bubbles: true,
          button: 0,
          pointerId: 15,
          clientX: frontUnit8Pt.clientX,
          clientY: frontUnit8Pt.clientY,
        });
      });

      expect(useAppStore.getState().project.rackDesigns[0]!.placements[0]!.mount).toEqual({
        kind: 'rack',
        position: 8,
        face: 'front',
      });
      expect(isDirty()).toBe(true);
      expect(useAppStore.getState().past).toHaveLength(baselinePastLen + 1);

      act(() => {
        useAppStore.getState().undo();
      });
      expect(useAppStore.getState().project).toBe(savedSnapshot);
      expect(isDirty()).toBe(false);

      // 10. Intentional cross-panel drag from `front` to `rear` at RU 4 flips `Face` to `Rear`
      const rearUnit4Pt = elevationPointToClient(
        getSvg(),
        rearUnit1Svg.x,
        unitTopY(geoRear, rack, 4) + geoRear.unitPx / 2,
      );
      act(() => {
        const [frontGroup] = getSw1Groups();
        const svgEl = container.querySelector('svg.drawing')!;
        frontGroup!.dispatch('pointerdown', {
          bubbles: true,
          button: 0,
          pointerId: 16,
          clientX: frontPt.clientX,
          clientY: frontPt.clientY,
        });
        svgEl.dispatch('pointermove', {
          bubbles: true,
          buttons: 1,
          pointerId: 16,
          clientX: rearUnit4Pt.clientX,
          clientY: rearUnit4Pt.clientY,
        });
        svgEl.dispatch('pointerup', {
          bubbles: true,
          button: 0,
          pointerId: 16,
          clientX: rearUnit4Pt.clientX,
          clientY: rearUnit4Pt.clientY,
        });
      });

      expect(useAppStore.getState().project.rackDesigns[0]!.placements[0]!.mount).toEqual({
        kind: 'rack',
        position: 4,
        face: 'rear',
      });
      expect(getFaceSelectValue()).toBe('rear');
      expect(getSw1DashArrayPairs()).toEqual(['4 2', null]);

      // 11. Side-mounted 0U PDU: dragging within its existing PDU slot is a clean no-op without rack-body error,
      //     and dragging across to the opposite PDU bay moves it cleanly
      const pduItem = container.queryAll(
        (el) => el.classList.contains('palette-item') && el.textContent.includes('PDU'),
      )[0];
      expect(pduItem).toBeDefined();
      act(() => {
        pduItem!.dispatch('dblclick', { bubbles: true });
      });
      const afterPduProject = useAppStore.getState().project;
      const pduPlacement = afterPduProject.rackDesigns[0]!.placements.find((p) => p.mount.kind === 'side')!;
      expect(pduPlacement).toBeDefined();
      act(() => {
        useAppStore.getState().bindFile({ name: 'untitled-project.dclab.json' }, afterPduProject);
      });
      const pduPastLen = useAppStore.getState().past.length;

      const curSideBoxes = geoRear.sideBoxes;
      expect(curSideBoxes.length).toBeGreaterThanOrEqual(2);
      const srcBox = curSideBoxes.find(
        (b) => pduPlacement.mount.kind === 'side' && b.element.id === pduPlacement.mount.elementId,
      )!;
      const dstBox = curSideBoxes.find((b) => b.element.id !== srcBox.element.id)!;
      const srcSlotRect = sideSlotRect(srcBox, 1)!;
      const dstSlotRect = sideSlotRect(dstBox, 1)!;

      const pduStartPt = elevationPointToClient(
        getSvg(),
        panelW + srcSlotRect.x + srcSlotRect.w / 2,
        srcSlotRect.y + srcSlotRect.h / 2,
      );
      const pduSameSlotLowerPt = elevationPointToClient(
        getSvg(),
        panelW + srcSlotRect.x + srcSlotRect.w / 2,
        srcSlotRect.y + srcSlotRect.h / 2 + 40,
      );
      const pduOtherBayPt = elevationPointToClient(
        getSvg(),
        panelW + dstSlotRect.x + dstSlotRect.w / 2,
        dstSlotRect.y + dstSlotRect.h / 2 + 30,
      );

      const findPduGroup = () =>
        container.queryAll(
          (el) => el.tagName === 'title' && el.textContent.startsWith(`${pduPlacement.label} —`),
        )[0]!.parentNode as FakeElement;

      // Drag 40 SVG units down within the same PDU bay and release -> clean no-op, no toolbar error
      act(() => {
        const gEl = findPduGroup();
        const svgEl = container.querySelector('svg.drawing')!;
        gEl.dispatch('pointerdown', {
          bubbles: true,
          button: 0,
          pointerId: 21,
          clientX: pduStartPt.clientX,
          clientY: pduStartPt.clientY,
        });
        svgEl.dispatch('pointermove', {
          bubbles: true,
          buttons: 1,
          pointerId: 21,
          clientX: pduSameSlotLowerPt.clientX,
          clientY: pduSameSlotLowerPt.clientY,
        });
        svgEl.dispatch('pointerup', {
          bubbles: true,
          button: 0,
          pointerId: 21,
          clientX: pduSameSlotLowerPt.clientX,
          clientY: pduSameSlotLowerPt.clientY,
        });
      });

      expect(useAppStore.getState().project).toBe(afterPduProject);
      expect(isDirty()).toBe(false);
      expect(useAppStore.getState().past).toHaveLength(pduPastLen);
      expect(container.queryAll((el) => el.classList.contains('toolbar-msg'))).toHaveLength(0);

      // Drag across to the opposite PDU bay -> moves `PDU1` to `dstBox.element.id`
      act(() => {
        const gEl = findPduGroup();
        const svgEl = container.querySelector('svg.drawing')!;
        gEl.dispatch('pointerdown', {
          bubbles: true,
          button: 0,
          pointerId: 22,
          clientX: pduStartPt.clientX,
          clientY: pduStartPt.clientY,
        });
        svgEl.dispatch('pointermove', {
          bubbles: true,
          buttons: 1,
          pointerId: 22,
          clientX: pduOtherBayPt.clientX,
          clientY: pduOtherBayPt.clientY,
        });
        svgEl.dispatch('pointerup', {
          bubbles: true,
          button: 0,
          pointerId: 22,
          clientX: pduOtherBayPt.clientX,
          clientY: pduOtherBayPt.clientY,
        });
      });

      expect(
        useAppStore.getState().project.rackDesigns[0]!.placements.find((p) => p.id === pduPlacement.id)!.mount,
      ).toEqual({
        kind: 'side',
        elementId: dstBox.element.id,
        slot: 1,
      });
    } finally {
      if (unmountActiveRoot) {
        await unmountActiveRoot();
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

  it('does not flip Face from Front to Rear when clicking a ghost device on the rear elevation panel with 1px jitter', async () => {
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

      act(() => {
        root.render(<DesignerModule />);
      });

      act(() => {
        container
          .queryAll((el) => el.tagName === 'BUTTON' && el.closest('.sidebar-head') !== null && el.textContent.trim() === '+ New')[0]!
          .click();
      });
      act(() => {
        container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Create')[0]!.click();
      });
      act(() => {
        container
          .queryAll((el) => el.classList.contains('palette-item') && el.textContent.includes('64x800G OSFP Switch (2PSU)'))[0]!
          .dispatch('dblclick', { bubbles: true });
      });

      const project0 = useAppStore.getState().project;
      const lib = new Library(BUILTIN_CATALOG, project0);
      const design0 = project0.rackDesigns[0]!;
      const rack = lib.racks.get(design0.templateId)!;
      const geoFront = rackGeometry({ ...rack, sideElements: rack.sideElements.filter((e) => onFace(e, 'front')) }, 0);
      const geoRear = rackGeometry({ ...rack, sideElements: rack.sideElements.filter((e) => onFace(e, 'rear')) }, 0);
      const panelW = geoFront.width + 20;
      const svgEl = container.querySelector('svg.drawing')!;
      const ctm = svgEl.getScreenCTM()!;
      const rearSvgX = panelW + geoRear.originX + geoRear.railW + geoRear.bodyW / 2;
      const rearSvgY = unitTopY(geoRear, rack, 1) + geoRear.unitPx / 2;
      const clientX = rearSvgX * ctm.a + ctm.e;
      const clientY = rearSvgY * ctm.d + ctm.f;

      const [, rearGhostGroup] = container
        .queryAll((el) => el.tagName === 'title' && el.textContent.startsWith('SW1 —'))
        .map((t) => t.parentNode as FakeElement);
      expect(rearGhostGroup).toBeDefined();

      act(() => {
        rearGhostGroup!.dispatch('pointerdown', { bubbles: true, button: 0, pointerId: 31, clientX, clientY });
      });
      act(() => {
        svgEl.dispatch('pointermove', { bubbles: true, buttons: 1, pointerId: 31, clientX: clientX + 1, clientY });
      });
      act(() => {
        svgEl.dispatch('pointerup', { bubbles: true, button: 0, pointerId: 31, clientX: clientX + 1, clientY });
      });

      expect(useAppStore.getState().project.rackDesigns[0]!.placements[0]!.mount).toEqual({
        kind: 'rack',
        position: 1,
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
});
