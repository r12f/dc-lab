import { act, type ReactElement } from 'react';
import { emptyProjectWithTestDevices } from './catalog-fixture';
import { afterEach, describe, expect, it } from 'vitest';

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

  get children(): FakeElement[] {
    return this.childNodes.filter((c): c is FakeElement => c instanceof FakeElement);
  }

  get selectedOptions(): FakeElement[] {
    return this.options.filter((o) => o._selected);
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
    this._value = str;
    if (this.tagName === 'SELECT') {
      for (const opt of this.options) {
        opt._selected = opt.value === str;
      }
    }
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
    return null;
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
      buttons: init.buttons ?? 0,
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

  dispatch(type: string, init: DispatchInit = {}): void {
    const ev: FakeDomEvent = {
      type,
      bubbles: init.bubbles ?? true,
      cancelable: true,
      defaultPrevented: false,
      button: init.button ?? 0,
      buttons: init.buttons ?? 0,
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
  body: FakeElement;
  documentElement: FakeElement;
  activeElement: FakeElement | null = null;
  oninput: null = null;
  onchange: null = null;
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
  'IS_REACT_ACT_ENVIRONMENT',
  'HTMLElement',
  'HTMLInputElement',
  'HTMLTextAreaElement',
  'HTMLSelectElement',
  'HTMLDetailsElement',
  'SVGElement',
  'HTMLIFrameElement',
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

describe('Rack Designer Cabling view and Cables selection Duplicate/Delete isolation', () => {
  it('disables Elevation device Duplicate/Delete controls and shortcuts in Cabling view, clears device selection when selecting a cable run in Cables, and deletes only the selected cable run on Delete/Backspace', async () => {
    const { doc, win, container } = installFakeDom();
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

      const step = async (fn: () => void) => {
        act(() => {
          fn();
        });
      };

      const renderModule = async (el: ReactElement) => {
        act(() => {
          root.render(el);
        });
      };

      const getButtonByAriaLabel = (label: string): FakeElement => {
        const btn = container.queryAll((el) => el.tagName === 'BUTTON' && el.getAttribute('aria-label') === label)[0];
        expect(btn, `expected button aria-label="${label}"`).toBeDefined();
        return btn!;
      };

      const getToolbarButtonByText = (text: string): FakeElement => {
        const btn = container.queryAll(
          (el) => el.tagName === 'BUTTON' && el.closest('.canvas-toolbar') !== null && el.textContent.trim() === text,
        )[0];
        expect(btn, `expected toolbar button "${text}"`).toBeDefined();
        return btn!;
      };

      await renderModule(<DesignerModule />);

      // 1. Create `Acme Switch Rack` in `designer.left.header`
      const newBtn = container.queryAll(
        (el) => el.tagName === 'BUTTON' && el.closest('.sidebar-head') !== null && el.textContent.trim() === '+ New',
      )[0]!;
      await step(() => newBtn.click());
      const nameInput = container.queryAll(
        (el) => el.tagName === 'INPUT' && el.closest('.sidebar') !== null && el.value === 'New rack design',
      )[0]!;
      await step(() => {
        Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(nameInput, 'Acme Switch Rack');
        nameInput.dispatch('input', { bubbles: true });
      });
      const createBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Create')[0]!;
      await step(() => createBtn.click());

      expect(useAppStore.getState().project.rackDesigns).toHaveLength(1);
      expect(useAppStore.getState().project.rackDesigns[0]!.name).toBe('Acme Switch Rack');

      // 2. Double-click `64x800G OSFP Switch (2PSU)` twice in `designer.left.device-palette` to place `SW1` and `SW2` (`SW2` selected)
      const dblClickPaletteSwitch = async () => {
        const paletteSwitch = container.queryAll(
          (el) => el.classList.contains('palette-item') && el.textContent.includes('64x800G OSFP Switch (2PSU)'),
        )[0]!;
        expect(paletteSwitch).toBeDefined();
        await step(() => paletteSwitch.dispatch('dblclick', { bubbles: true }));
      };
      await dblClickPaletteSwitch();
      await dblClickPaletteSwitch();

      expect(useAppStore.getState().project.rackDesigns[0]!.placements.map((p) => p.label)).toEqual(['SW1', 'SW2']);
      expect(getButtonByAriaLabel('Duplicate device').disabled).toBe(false);
      expect(getButtonByAriaLabel('Duplicate device').getAttribute('title')).toBe('Duplicate SW2 (Ctrl+D)');
      expect(getButtonByAriaLabel('Delete device').disabled).toBe(false);
      expect(getButtonByAriaLabel('Delete device').getAttribute('title')).toBe('Delete SW2 (Del)');

      // 3. Switch `designer.canvas.actions` to `Cabling`, click empty canvas background, and press `Escape`
      await step(() => getToolbarButtonByText('Cabling').click());

      const cablingBg = container.queryAll(
        (el) => el.tagName === 'rect' && el.closest('svg.drawing') !== null && !el.getAttribute('data-k'),
      )[0]!;
      await step(() => {
        cablingBg.dispatch('pointerdown', { bubbles: true, button: 0 });
        win.dispatch('keydown', { key: 'Escape' });
      });

      // In `Cabling` view, device Duplicate and Delete controls are disabled and shortcuts do NOT mutate/delete `SW2`
      expect(getButtonByAriaLabel('Duplicate device').disabled).toBe(true);
      expect(getButtonByAriaLabel('Duplicate device').getAttribute('title')).not.toContain('SW2');
      expect(getButtonByAriaLabel('Delete device').disabled).toBe(true);
      expect(getButtonByAriaLabel('Delete device').getAttribute('title')).not.toContain('SW2');

      await step(() => {
        win.dispatch('keydown', { key: 'd', ctrlKey: true });
        win.dispatch('keydown', { key: 'd', metaKey: true });
        win.dispatch('keydown', { key: 'Delete' });
        win.dispatch('keydown', { key: 'Backspace' });
      });
      expect(useAppStore.getState().project.rackDesigns[0]!.placements.map((p) => p.label)).toEqual(['SW1', 'SW2']);

      // 4. Wire `osfp/1` on `SW1` and `osfp/1` on `SW2` in `designer.canvas.viewport`, then click `Assign 1 cable`
      const sw1Id = useAppStore.getState().project.rackDesigns[0]!.placements[0]!.id;
      const sw2Id = useAppStore.getState().project.rackDesigns[0]!.placements[1]!.id;
      const sw1Port1 = container.queryAll(
        (el) => el.tagName === 'rect' && (el.getAttribute('data-k') ?? '').startsWith(`${sw1Id}|osfp/1|`),
      )[0]!;
      const sw2Port1 = container.queryAll(
        (el) => el.tagName === 'rect' && (el.getAttribute('data-k') ?? '').startsWith(`${sw2Id}|osfp/1|`),
      )[0]!;
      expect(sw1Port1).toBeDefined();
      expect(sw2Port1).toBeDefined();

      await step(() => {
        sw1Port1.dispatch('pointerdown', { bubbles: true, button: 0 });
        win.dispatch('pointerup', { bubbles: true });
      });
      await step(() => {
        sw2Port1.dispatch('pointerdown', { bubbles: true, button: 0 });
        win.dispatch('pointerup', { bubbles: true });
      });

      const assignBtn = container.queryAll(
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Assign 1 cable',
      )[0]!;
      expect(assignBtn).toBeDefined();
      expect(assignBtn.disabled).toBe(false);
      await step(() => assignBtn.click());

      expect(useAppStore.getState().project.rackDesigns[0]!.cables).toHaveLength(1);

      // 5. Switch back to `Elevation`, select `SW2` on `designer.canvas.viewport`, open `Cables (1)`, and select the cable run
      await step(() => getToolbarButtonByText('Elevation').click());

      const findSw2Group = () =>
        container.queryAll(
          (el) => el.tagName === 'title' && el.textContent.startsWith('SW2 —'),
        )[0]!.parentNode as FakeElement;
      expect(findSw2Group()).toBeDefined();
      await step(() => {
        const gEl = findSw2Group();
        gEl.dispatch('pointerdown', { bubbles: true, button: 0 });
        gEl.closest('svg.drawing')!.dispatch('pointerup', { bubbles: true, button: 0 });
      });

      expect(getButtonByAriaLabel('Delete device').disabled).toBe(false);
      expect(getButtonByAriaLabel('Delete device').getAttribute('title')).toBe('Delete SW2 (Del)');

      // Open `Cables (1)` in `designer.right.tabs` and expand `SW1 osfp/1 → SW2 osfp/1 · left · ×1`
      const cablesTabBtn = container.queryAll(
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Cables (1)',
      )[0]!;
      await step(() => cablesTabBtn.click());

      const cableDetails = container.queryAll((el) => el.tagName === 'DETAILS')[0]!;
      expect(cableDetails).toBeDefined();
      expect(cableDetails.open).toBe(false);
      const summaryEl = cableDetails.querySelector('summary')!;
      expect(summaryEl.textContent).toContain('SW1 osfp/1 → SW2 osfp/1');

      await step(() => {
        summaryEl.focus();
        cableDetails.open = true;
        cableDetails.dispatch('toggle', { bubbles: false });
      });

      // Selecting the cable run clears `SW2` device selection so toolbar `Duplicate` and `Delete` no longer target `SW2`
      expect(cableDetails.open).toBe(true);
      expect(getButtonByAriaLabel('Duplicate device').disabled).toBe(true);
      expect(getButtonByAriaLabel('Duplicate device').getAttribute('title')).not.toContain('SW2');
      expect(getButtonByAriaLabel('Delete device').disabled).toBe(true);
      expect(getButtonByAriaLabel('Delete device').getAttribute('title')).not.toContain('SW2');

      // Typing `Backspace` / `Delete` inside an `<input>` or `<select>` (e.g. `Design name`) must NOT delete the cable run or device
      const designNameInput = container.queryAll(
        (el) =>
          el.tagName === 'INPUT' &&
          el.closest('.inspector-inner') !== null &&
          el.value === 'Acme Switch Rack',
      )[0]!;
      await step(() => {
        designNameInput.focus();
        designNameInput.dispatch('keydown', { key: 'Backspace', bubbles: true });
        designNameInput.dispatch('keydown', { key: 'Delete', bubbles: true });
        win.dispatch('keydown', { key: 'Delete' });
        designNameInput.blur();
      });
      expect(useAppStore.getState().project.rackDesigns[0]!.cables).toHaveLength(1);
      expect(useAppStore.getState().project.rackDesigns[0]!.placements.map((p) => p.label)).toEqual(['SW1', 'SW2']);

      // 6. Press `Delete` with focus on the cable run `<summary>`: deletes ONLY the selected cable run, keeping `SW1` and `SW2`
      await step(() => {
        summaryEl.focus();
        summaryEl.dispatch('keydown', { key: 'Delete', bubbles: true });
      });
      expect(useAppStore.getState().project.rackDesigns[0]!.cables).toHaveLength(0);
      expect(useAppStore.getState().project.rackDesigns[0]!.placements.map((p) => p.label)).toEqual(['SW1', 'SW2']);

      // Subsequent `Delete` with nothing selected is a no-op
      await step(() => {
        win.dispatch('keydown', { key: 'Delete' });
      });
      expect(useAppStore.getState().project.rackDesigns[0]!.placements.map((p) => p.label)).toEqual(['SW1', 'SW2']);

      // 7. Selecting `SW2` again and clicking `+ Cable` pre-fills `SW2` as `from` and moves selection onto the new cable (`Backspace` removes the cable, not `SW2`)
      await step(() => {
        doc.body.focus();
        const gEl = findSw2Group();
        gEl.dispatch('pointerdown', { bubbles: true, button: 0 });
        gEl.closest('svg.drawing')!.dispatch('pointerup', { bubbles: true, button: 0 });
      });
      expect(getButtonByAriaLabel('Delete device').getAttribute('title')).toBe('Delete SW2 (Del)');

      const addCableBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '+ Cable')[0]!;
      await step(() => addCableBtn.click());

      const addedCable = useAppStore.getState().project.rackDesigns[0]!.cables[0]!;
      expect(addedCable.from[0]?.placementId).toBe(sw2Id);
      expect(getButtonByAriaLabel('Delete device').disabled).toBe(true);

      await step(() => {
        win.dispatch('keydown', { key: 'Backspace' });
      });
      expect(useAppStore.getState().project.rackDesigns[0]!.cables).toHaveLength(0);
      expect(useAppStore.getState().project.rackDesigns[0]!.placements.map((p) => p.label)).toEqual(['SW1', 'SW2']);

      // 8. In `Elevation` view with `SW2` visibly selected (and no cable selected), `Ctrl+D` duplicates `SW2 -> SW3` and `Delete` deletes `SW3`
      await step(() => {
        const gEl = findSw2Group();
        gEl.dispatch('pointerdown', { bubbles: true, button: 0 });
        gEl.closest('svg.drawing')!.dispatch('pointerup', { bubbles: true, button: 0 });
      });
      await step(() => {
        win.dispatch('keydown', { key: 'd', ctrlKey: true });
      });
      expect(useAppStore.getState().project.rackDesigns[0]!.placements.map((p) => p.label)).toEqual([
        'SW1',
        'SW2',
        'SW3',
      ]);
      expect(getButtonByAriaLabel('Delete device').getAttribute('title')).toBe('Delete SW3 (Del)');

      await step(() => {
        win.dispatch('keydown', { key: 'Delete' });
      });
      expect(useAppStore.getState().project.rackDesigns[0]!.placements.map((p) => p.label)).toEqual(['SW1', 'SW2']);
    } finally {
      if (unmountActiveRoot) {
        await unmountActiveRoot();
        unmountActiveRoot = null;
      }
      useAppStore.setState({ project: prevProject, selected: prevSelected });
    }
  });

  it('deletes a highlighted cable run in Cabling view on Delete, keeps palette adds in Cabling view inert to device Delete/Ctrl+D, and scopes selection across designs and projects', async () => {
    const { win, container } = installFakeDom();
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

      const getButtonByAriaLabel = (label: string): FakeElement =>
        container.queryAll((el) => el.tagName === 'BUTTON' && el.getAttribute('aria-label') === label)[0]!;

      const getToolbarButtonByText = (text: string): FakeElement =>
        container.queryAll(
          (el) => el.tagName === 'BUTTON' && el.closest('.canvas-toolbar') !== null && el.textContent.trim() === text,
        )[0]!;

      // Create design 1 (`Acme Leaf Rack`)
      act(() => {
        container
          .queryAll((el) => el.tagName === 'BUTTON' && el.closest('.sidebar-head') !== null && el.textContent.trim() === '+ New')[0]!
          .click();
      });
      act(() => {
        container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Create')[0]!.click();
      });

      // Switch to `Cabling` view first, then double-click `64x800G OSFP Switch (2PSU)` twice in `Device palette`
      act(() => getToolbarButtonByText('Cabling').click());
      for (let i = 0; i < 2; i++) {
        act(() => {
          container
            .queryAll((el) => el.classList.contains('palette-item') && el.textContent.includes('64x800G OSFP Switch (2PSU)'))[0]!
            .dispatch('dblclick', { bubbles: true });
        });
      }

      expect(useAppStore.getState().project.rackDesigns[0]!.placements.map((p) => p.label)).toEqual(['SW1', 'SW2']);
      expect(getButtonByAriaLabel('Duplicate device').disabled).toBe(true);
      expect(getButtonByAriaLabel('Delete device').disabled).toBe(true);

      // Wire two cables (`osfp/1` and `osfp/2`) between `SW1` and `SW2` in `Cabling` view
      const [sw1, sw2] = useAppStore.getState().project.rackDesigns[0]!.placements;
      for (const portIdx of [1, 2]) {
        const p1 = container.queryAll(
          (el) => el.tagName === 'rect' && (el.getAttribute('data-k') ?? '').startsWith(`${sw1!.id}|osfp/${portIdx}|`),
        )[0]!;
        const p2 = container.queryAll(
          (el) => el.tagName === 'rect' && (el.getAttribute('data-k') ?? '').startsWith(`${sw2!.id}|osfp/${portIdx}|`),
        )[0]!;
        act(() => {
          p1.dispatch('pointerdown', { bubbles: true, button: 0 });
          win.dispatch('pointerup', { bubbles: true });
        });
        act(() => {
          p2.dispatch('pointerdown', { bubbles: true, button: 0 });
          win.dispatch('pointerup', { bubbles: true });
        });
        act(() => {
          container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Assign 1 cable')[0]!.click();
        });
      }
      expect(useAppStore.getState().project.rackDesigns[0]!.cables).toHaveLength(2);

      // Click the first cable polyline (`data-run`) in `Cabling` view and press `Delete`: removes only that cable run
      const firstRunId = useAppStore.getState().project.rackDesigns[0]!.cables[0]!.id;
      const secondRunId = useAppStore.getState().project.rackDesigns[0]!.cables[1]!.id;
      const firstRunLine = container.queryAll(
        (el) => el.tagName === 'polyline' && el.getAttribute('data-run') === firstRunId,
      )[0]!;
      expect(firstRunLine).toBeDefined();
      act(() => {
        firstRunLine.dispatch('pointerdown', { bubbles: true, button: 0 });
      });
      act(() => {
        win.dispatch('keydown', { key: 'Delete' });
      });
      expect(useAppStore.getState().project.rackDesigns[0]!.cables.map((c) => c.id)).toEqual([secondRunId]);
      expect(useAppStore.getState().project.rackDesigns[0]!.placements.map((p) => p.label)).toEqual(['SW1', 'SW2']);

      // Switch to `Elevation`, select `SW1`, then duplicate the rack design in `designer.left.header`:
      // the duplicated design shares placement ID `p`, yet starts with no active device selection!
      act(() => getToolbarButtonByText('Elevation').click());
      const sw1Group = container.queryAll(
        (el) => el.tagName === 'title' && el.textContent.startsWith('SW1 —'),
      )[0]!.parentNode as FakeElement;
      act(() => {
        sw1Group.dispatch('pointerdown', { bubbles: true, button: 0 });
        sw1Group.closest('svg.drawing')!.dispatch('pointerup', { bubbles: true, button: 0 });
      });
      expect(getButtonByAriaLabel('Delete device').getAttribute('title')).toBe('Delete SW1 (Del)');

      const dupDesignBtn = container.queryAll(
        (el) => el.tagName === 'BUTTON' && el.closest('.sidebar-head') !== null && el.getAttribute('aria-label') === 'Duplicate',
      )[0]!;
      act(() => dupDesignBtn.click());
      expect(useAppStore.getState().project.rackDesigns).toHaveLength(2);
      expect(getButtonByAriaLabel('Duplicate device').disabled).toBe(true);
      expect(getButtonByAriaLabel('Delete device').disabled).toBe(true);
    } finally {
      if (unmountActiveRoot) {
        await unmountActiveRoot();
        unmountActiveRoot = null;
      }
      useAppStore.setState({ project: prevProject, selected: prevSelected });
    }
  });

  it('clears the active cable-run highlight, 60% focus veil, and open Cables card when selecting free ports in Cabling view', async () => {
    const { win, container } = installFakeDom();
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

      const getToolbarButtonByText = (text: string): FakeElement =>
        container.queryAll(
          (el) => el.tagName === 'BUTTON' && el.closest('.canvas-toolbar') !== null && el.textContent.trim() === text,
        )[0]!;

      const portRect = (placementId: string, portRef: string): FakeElement =>
        container.queryAll(
          (el) => el.tagName === 'rect' && (el.getAttribute('data-k') ?? '').startsWith(`${placementId}|${portRef}|`),
        )[0]!;

      const focusVeils = (): FakeElement[] =>
        container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('fill-opacity') === '0.6');

      const highlightedPolylines = (): FakeElement[] =>
        container.queryAll((el) => el.tagName === 'polyline' && el.getAttribute('stroke-width') === '3.5');

      const openCableCards = (): FakeElement[] =>
        container.queryAll((el) => el.tagName === 'DETAILS' && el.open);

      const barText = (): string =>
        container.queryAll((el) => el.classList.contains('cabling-bar'))[0]?.textContent ?? '';

      // 1. Create `Acme Leaf Rack` (`ALR`) and place two `64x800G OSFP Switch (2PSU)` switches (`SW1`, `SW2`)
      act(() => {
        container
          .queryAll((el) => el.tagName === 'BUTTON' && el.closest('.sidebar-head') !== null && el.textContent.trim() === '+ New')[0]!
          .click();
      });
      const nameInput = container.queryAll(
        (el) => el.tagName === 'INPUT' && el.closest('.sidebar') !== null && el.value === 'New rack design',
      )[0]!;
      act(() => {
        Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(nameInput, 'Acme Leaf Rack');
        nameInput.dispatch('input', { bubbles: true });
      });
      act(() => {
        container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Create')[0]!.click();
      });

      for (let i = 0; i < 2; i++) {
        act(() => {
          container
            .queryAll((el) => el.classList.contains('palette-item') && el.textContent.includes('64x800G OSFP Switch (2PSU)'))[0]!
            .dispatch('dblclick', { bubbles: true });
        });
      }

      // 2. Switch to `Cabling` and wire `SW1 osfp/1` <-> `SW2 osfp/1` (`800G OSFP DAC`)
      act(() => getToolbarButtonByText('Cabling').click());
      const [sw1, sw2] = useAppStore.getState().project.rackDesigns[0]!.placements;

      act(() => {
        portRect(sw1!.id, 'osfp/1').dispatch('pointerdown', { bubbles: true, button: 0 });
        win.dispatch('pointerup', { bubbles: true });
      });
      act(() => {
        portRect(sw2!.id, 'osfp/1').dispatch('pointerdown', { bubbles: true, button: 0 });
        win.dispatch('pointerup', { bubbles: true });
      });

      const cableSelect = container.queryAll(
        (el) => el.tagName === 'SELECT' && el.closest('.cabling-bar') !== null,
      )[0]!;
      const dacOpt = cableSelect.options.find((o) => o.textContent.includes('800G OSFP DAC'))!;
      expect(dacOpt).toBeDefined();
      act(() => {
        Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(cableSelect, dacOpt.value);
        cableSelect.dispatch('change', { bubbles: true });
      });

      act(() => {
        container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Assign 1 cable')[0]!.click();
      });

      // Right after `Assign 1 cable`, the newly created run is highlighted with the 60% focus veil and open in `designer.right.cables`
      expect(useAppStore.getState().project.rackDesigns[0]!.cables).toHaveLength(1);
      expect(focusVeils()).toHaveLength(1);
      expect(highlightedPolylines()).toHaveLength(1);
      expect(openCableCards()).toHaveLength(1);

      // 3. Selecting free port `SW1 osfp/2` immediately clears the active cable-run focus, 60% veil, and open card
      act(() => {
        portRect(sw1!.id, 'osfp/2').dispatch('pointerdown', { bubbles: true, button: 0 });
        win.dispatch('pointerup', { bubbles: true });
      });
      expect(focusVeils()).toHaveLength(0);
      expect(highlightedPolylines()).toHaveLength(0);
      expect(openCableCards()).toHaveLength(0);

      // Selecting `SW2 osfp/2` prepares `A 1 · B 1 | Assign 1 cable` at full contrast with no veil or active cable target
      act(() => {
        portRect(sw2!.id, 'osfp/2').dispatch('pointerdown', { bubbles: true, button: 0 });
        win.dispatch('pointerup', { bubbles: true });
      });
      expect(barText()).toContain('A 1 · B 1');
      expect(
        container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Assign 1 cable')[0]?.disabled,
      ).toBe(false);
      expect(focusVeils()).toHaveLength(0);
      expect(highlightedPolylines()).toHaveLength(0);
      expect(openCableCards()).toHaveLength(0);

      // Pressing `Delete` while free ports are selected must NOT delete the previously assigned cable run
      act(() => {
        win.dispatch('keydown', { key: 'Delete' });
      });
      expect(useAppStore.getState().project.rackDesigns[0]!.cables).toHaveLength(1);

      // Clear free-port selection, then inspect the assigned cable via its canvas polyline (`data-run`)
      act(() => {
        container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Clear')[0]!.click();
      });
      const runId = useAppStore.getState().project.rackDesigns[0]!.cables[0]!.id;
      const runLine = container.queryAll(
        (el) => el.tagName === 'polyline' && el.getAttribute('data-run') === runId,
      )[0]!;
      act(() => {
        runLine.dispatch('pointerdown', { bubbles: true, button: 0 });
      });
      expect(focusVeils()).toHaveLength(1);
      expect(highlightedPolylines()).toHaveLength(1);
      expect(openCableCards()).toHaveLength(1);

      // 4. Selecting a free port after inspecting via polyline clears the veil and active cable card
      act(() => {
        portRect(sw1!.id, 'osfp/3').dispatch('pointerdown', { bubbles: true, button: 0 });
        win.dispatch('pointerup', { bubbles: true });
      });
      expect(focusVeils()).toHaveLength(0);
      expect(highlightedPolylines()).toHaveLength(0);
      expect(openCableCards()).toHaveLength(0);

      // 5. Inspecting via `designer.right.cables` `<details>` toggle and then clicking a free port also clears focus
      act(() => {
        container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Clear')[0]!.click();
      });
      const detailsEl = container.queryAll((el) => el.tagName === 'DETAILS')[0]!;
      act(() => {
        detailsEl.open = true;
        detailsEl.dispatch('toggle', { bubbles: false });
      });
      expect(focusVeils()).toHaveLength(1);
      expect(highlightedPolylines()).toHaveLength(1);
      expect(openCableCards()).toHaveLength(1);

      act(() => {
        portRect(sw1!.id, 'osfp/3').dispatch('pointerdown', { bubbles: true, button: 0 });
        win.dispatch('pointerup', { bubbles: true });
      });
      expect(focusVeils()).toHaveLength(0);
      expect(highlightedPolylines()).toHaveLength(0);
      expect(openCableCards()).toHaveLength(0);

      // 6. Cabled + free mixed selection keeps the cabled run highlighted while selected, and clears on deselect / drag-deselect / Clear
      act(() => {
        portRect(sw1!.id, 'osfp/1').dispatch('pointerdown', { bubbles: true, button: 0 });
        win.dispatch('pointerup', { bubbles: true });
      });
      expect(focusVeils()).toHaveLength(1);
      expect(openCableCards()).toHaveLength(1);
      expect(barText()).toContain('SW1 osfp/1 is already connected');

      // Drag-deselecting from free `osfp/3` across cabled `osfp/1` clears the veil and open card
      act(() => {
        portRect(sw1!.id, 'osfp/3').dispatch('pointerdown', { bubbles: true, button: 0 });
        portRect(sw1!.id, 'osfp/1').dispatch('pointerover', { bubbles: true });
        win.dispatch('pointerup', { bubbles: true });
      });
      expect(focusVeils()).toHaveLength(0);
      expect(highlightedPolylines()).toHaveLength(0);
      expect(openCableCards()).toHaveLength(0);

      // Clicking `Clear` after selecting a cabled connector also clears the veil and open card
      act(() => {
        portRect(sw1!.id, 'osfp/1').dispatch('pointerdown', { bubbles: true, button: 0 });
        win.dispatch('pointerup', { bubbles: true });
      });
      expect(focusVeils()).toHaveLength(1);
      expect(openCableCards()).toHaveLength(1);
      act(() => {
        container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Clear')[0]!.click();
      });
      expect(focusVeils()).toHaveLength(0);
      expect(highlightedPolylines()).toHaveLength(0);
      expect(openCableCards()).toHaveLength(0);
    } finally {
      if (unmountActiveRoot) {
        await unmountActiveRoot();
        unmountActiveRoot = null;
      }
      useAppStore.setState({ project: prevProject, selected: prevSelected });
    }
  });
});
