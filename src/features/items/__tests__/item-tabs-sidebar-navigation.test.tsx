import { StrictMode, act } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_CATALOG } from '../../../catalog';
import { CATALOG_DEVICE_FIXTURES } from '../../../domain/__tests__/catalog-fixture';

interface FakeEventInit {
  bubbles?: boolean;
  cancelable?: boolean;
  button?: number;
  buttons?: number;
  pointerId?: number;
  clientX?: number;
  clientY?: number;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  key?: string;
}

interface FakeDomEvent extends Required<FakeEventInit> {
  type: string;
  defaultPrevented: boolean;
  target: FakeNode | null;
  srcElement: FakeNode | null;
  currentTarget: FakeNode | null;
  preventDefault(): void;
  stopPropagation(): void;
}

type Listener = (ev: FakeDomEvent) => void;

class FakeClassList {
  private set = new Set<string>();
  syncFrom(cls: string): void {
    this.set = new Set(cls.split(/\s+/).filter(Boolean));
  }
  contains(token: string): boolean {
    return this.set.has(token);
  }
}

class FakeStyle {
  private map = new Map<string, string>();
  [key: string]: unknown;
  setProperty(name: string, value: string): void {
    this.map.set(name, String(value));
    this[name] = String(value);
  }
  getPropertyValue(name: string): string {
    return this.map.get(name) ?? '';
  }
  removeProperty(name: string): string {
    const prev = this.getPropertyValue(name);
    this.map.delete(name);
    delete this[name];
    return prev;
  }
}

class FakeNode {
  nodeType = 1;
  nodeName = 'DIV';
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  ownerDocument: FakeDocument | null = null;
  protected captureListeners = new Map<string, Set<Listener>>();
  protected bubbleListeners = new Map<string, Set<Listener>>();

  get parentElement(): FakeElement | null {
    return this.parentNode instanceof FakeElement ? this.parentNode : null;
  }
  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  contains(other: FakeNode | null): boolean {
    for (let cur = other; cur; cur = cur.parentNode) {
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
    const idx = this.childNodes.indexOf(refNode);
    if (idx < 0) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.splice(idx, 0, child);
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
  addEventListener(type: string, fn: Listener, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const map = capture ? this.captureListeners : this.bubbleListeners;
    let set = map.get(type);
    if (!set) {
      set = new Set();
      map.set(type, set);
    }
    set.add(fn);
  }
  removeEventListener(type: string, fn: Listener, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const map = capture ? this.captureListeners : this.bubbleListeners;
    map.get(type)?.delete(fn);
  }
  dispatch(type: string, init: FakeEventInit = {}): FakeDomEvent {
    let stopped = false;
    const ev: FakeDomEvent = {
      type,
      bubbles: init.bubbles ?? true,
      cancelable: init.cancelable ?? true,
      button: init.button ?? 0,
      buttons: init.buttons ?? 1,
      pointerId: init.pointerId ?? 1,
      clientX: init.clientX ?? 0,
      clientY: init.clientY ?? 0,
      ctrlKey: init.ctrlKey ?? false,
      metaKey: init.metaKey ?? false,
      shiftKey: init.shiftKey ?? false,
      altKey: init.altKey ?? false,
      key: init.key ?? '',
      defaultPrevented: false,
      target: this,
      srcElement: this,
      currentTarget: this,
      preventDefault() {
        if (ev.cancelable) ev.defaultPrevented = true;
      },
      stopPropagation() {
        stopped = true;
      },
    };
    const chain: FakeNode[] = [];
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
    for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) chain.push(cur);
    for (let i = chain.length - 1; i >= 0 && !stopped; i--) {
      ev.currentTarget = chain[i]!;
      for (const fn of [...(chain[i]!.captureListeners.get(type) ?? [])]) fn(ev);
    }
    for (let i = 0; i < chain.length && !stopped; i++) {
      ev.currentTarget = chain[i]!;
      for (const fn of [...(chain[i]!.bubbleListeners.get(type) ?? [])]) fn(ev);
      if (!ev.bubbles) break;
    }
    return ev;
  }
  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(val: string) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = val ? [new FakeText(val, this.ownerDocument)] : [];
    for (const c of this.childNodes) c.parentNode = this;
  }
}

class FakeText extends FakeNode {
  override nodeType = 3;
  override nodeName = '#text';
  data: string;
  constructor(text: string, doc: FakeDocument | null) {
    super();
    this.data = text;
    this.ownerDocument = doc;
  }
  override get textContent(): string {
    return this.data;
  }
  override set textContent(val: string) {
    this.data = String(val);
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  namespaceURI: string;
  style = new FakeStyle();
  classList = new FakeClassList();
  dataset: Record<string, string> = {};
  attrs = new Map<string, string>();
  disabled = false;
  checked = false;
  defaultSelected = false;
  multiple = false;
  placeholder = '';
  href = '';
  download = '';
  type = 'text';
  oninput: null = null;
  onchange: null = null;
  private _value = '';
  private _selected = false;

  constructor(tag: string, doc: FakeDocument, ns = 'http://www.w3.org/1999/xhtml') {
    super();
    this.namespaceURI = ns;
    this.tagName = ns === 'http://www.w3.org/1999/xhtml' ? tag.toUpperCase() : tag;
    this.nodeName = this.tagName;
    this.ownerDocument = doc;
  }
  get className(): string {
    return this.attrs.get('class') ?? '';
  }
  set className(v: string) {
    const str = String(v);
    this.attrs.set('class', str);
    this.classList.syncFrom(str);
  }
  get selected(): boolean {
    return this._selected;
  }
  set selected(v: boolean) {
    const next = Boolean(v);
    if (next && this.tagName === 'OPTION' && this.parentElement?.tagName === 'SELECT' && !this.parentElement.multiple) {
      for (const sib of this.parentElement.options) {
        if (sib !== this) sib._selected = false;
      }
    }
    this._selected = next;
  }
  get options(): FakeElement[] {
    return this.queryAll((el) => el.tagName === 'OPTION');
  }
  get value(): string {
    if (this.tagName === 'SELECT') {
      const sel = this.options.find((o) => o.selected);
      return sel ? sel.value : (this.options[0]?.value ?? '');
    }
    return this._value;
  }
  set value(v: string) {
    const str = String(v);
    this._value = str;
    if (this.tagName === 'SELECT') {
      for (const o of this.options) {
        o._selected = o.value === str;
      }
    }
  }
  get defaultValue(): string {
    return this._value;
  }
  set defaultValue(v: string) {
    this._value = String(v);
  }
  click(): void {
    this.dispatch('click', { bubbles: true });
  }
  setAttribute(name: string, val: string): void {
    const str = String(val);
    this.attrs.set(name, str);
    if (name === 'class') this.classList.syncFrom(str);
    else if (name === 'disabled') this.disabled = true;
    else if (name === 'value') this._value = str;
    else if (name === 'type') this.type = str;
    else if (name === 'placeholder') this.placeholder = str;
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === 'class') this.classList.syncFrom('');
    else if (name === 'disabled') this.disabled = false;
    else if (name === 'placeholder') this.placeholder = '';
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  getAttributeNames(): string[] {
    return [...this.attrs.keys()];
  }
  get attributes(): Array<{ name: string; value: string }> {
    return [...this.attrs.entries()].map(([name, value]) => ({ name, value }));
  }
  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }
  focus(): void {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
    this.dispatch('focusin', { bubbles: true });
  }
  blur(): void {
    if (this.ownerDocument?.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body;
    this.dispatch('focusout', { bubbles: true });
  }
  getBoundingClientRect() {
    return { x: 0, y: 0, left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800, toJSON: () => ({}) };
  }
  getScreenCTM() {
    return null;
  }
  setPointerCapture(): void {}
  releasePointerCapture(): void {}
  closest(selector: string): FakeElement | null {
    const tags = selector.split(',').map((s) => s.trim().toLowerCase());
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
    for (let cur: FakeElement | null = this; cur; cur = cur.parentElement) {
      if (tags.includes(cur.tagName.toLowerCase())) return cur;
    }
    return null;
  }
  querySelector(selector: string): FakeElement | null {
    const tag = selector.toLowerCase();
    return this.queryAll((el) => el.tagName.toLowerCase() === tag)[0] ?? null;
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
}

class FakeIFrameElement extends FakeElement {}

class FakeDocument extends FakeNode {
  override nodeType = 9;
  override nodeName = '#document';
  documentElement: FakeElement;
  body: FakeElement;
  activeElement: FakeElement | null = null;
  oninput: null = null;
  onchange: null = null;
  defaultView: FakeNode & Record<string, unknown>;

  constructor() {
    super();
    this.ownerDocument = this;
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
    this.activeElement = this.body;
    const view = new FakeNode() as FakeNode & Record<string, unknown>;
    view.document = this;
    view.HTMLIFrameElement = FakeIFrameElement;
    this.defaultView = view;
  }
  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }
  createElementNS(ns: string, tag: string): FakeElement {
    return new FakeElement(tag, this, ns);
  }
  createTextNode(text: string): FakeText {
    return new FakeText(text, this);
  }
}

let activeRoot: Root | null = null;
let resetStoreFn: (() => void) | null = null;
const savedGlobals = new Map<string, unknown>();

function installFakeDom(): { container: FakeElement } {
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
  for (const k of [
    'window',
    'document',
    'localStorage',
    'confirm',
    'alert',
    'HTMLElement',
    'HTMLInputElement',
    'HTMLSelectElement',
    'HTMLTextAreaElement',
    'Element',
    'Node',
    'SVGElement',
    'HTMLIFrameElement',
    'ResizeObserver',
    'IS_REACT_ACT_ENVIRONMENT',
  ]) {
    if (!savedGlobals.has(k)) savedGlobals.set(k, g[k]);
  }
  class FakeResizeObserver {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  const win = doc.defaultView;
  const confirmAlways = () => true;
  win.localStorage = storage;
  win.HTMLElement = FakeElement;
  win.HTMLInputElement = FakeElement;
  win.HTMLSelectElement = FakeElement;
  win.HTMLTextAreaElement = FakeElement;
  win.ResizeObserver = FakeResizeObserver;
  win.confirm = confirmAlways;
  win.alert = () => {};
  win.requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0);
  win.cancelAnimationFrame = (id: ReturnType<typeof setTimeout>) => clearTimeout(id);

  g.window = win;
  g.document = doc;
  g.localStorage = storage;
  g.confirm = confirmAlways;
  g.alert = win.alert;
  g.HTMLElement = FakeElement;
  g.HTMLInputElement = FakeElement;
  g.HTMLSelectElement = FakeElement;
  g.HTMLTextAreaElement = FakeElement;
  g.Element = FakeElement;
  g.Node = FakeNode;
  g.SVGElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.ResizeObserver = FakeResizeObserver;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  return { container };
}

afterEach(async () => {
  vi.restoreAllMocks();
  if (activeRoot) {
    await act(async () => {
      activeRoot?.unmount();
    });
    activeRoot = null;
  }
  await new Promise((r) => setTimeout(r, 0));
  if (resetStoreFn) {
    resetStoreFn();
    resetStoreFn = null;
  }
  const g = globalThis as Record<string, unknown>;
  for (const [k, v] of savedGlobals.entries()) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
  savedGlobals.clear();
});

describe('ItemTabs sidebar item selection and All items / Delete item navigation', () => {
  it('stays on Items (n) when clicking ← All items or deleting a vendor item opened from the sidebar across Devices, Optics & Cables, and Racks', async () => {
    const { container } = installFakeDom();
    const { createRoot } = await import('react-dom/client');
    const { useAppStore } = await import('../../../state/store');
    const { DevicesModule } = await import('../../devices/devices-module');
    const { OpticsModule } = await import('../../optics/optics-module');
    const { RacksModule } = await import('../../racks/racks-module');

    const initialProject = structuredClone(useAppStore.getState().project);
    const initialTab = useAppStore.getState().tab;
    resetStoreFn = () => {
      useAppStore.getState().setProject(initialProject);
      useAppStore.getState().setTab(initialTab);
    };
    useAppStore.getState().setProject(structuredClone(initialProject));

    function TestShell() {
      const tab = useAppStore((s) => s.tab);
      return (
        <StrictMode>
          <div>
            {tab === 'devices' && <DevicesModule />}
            {tab === 'optics' && <OpticsModule />}
            {tab === 'racks' && <RacksModule />}
          </div>
        </StrictMode>
      );
    }

    activeRoot = createRoot(container as unknown as Element);
    act(() => {
      activeRoot!.render(<TestShell />);
    });

    const getSidebar = (): FakeElement => {
      const sb = container.queryAll((el) => el.classList.contains('sidebar-inner'))[0];
      expect(sb, 'sidebar-inner').toBeDefined();
      return sb!;
    };

    const getInspector = (): FakeElement => {
      const ins = container.queryAll((el) => el.classList.contains('inspector-inner'))[0];
      expect(ins, 'inspector-inner').toBeDefined();
      return ins!;
    };

    const activeInspectorTabs = (): string[] =>
      getInspector()
        .queryAll((el) => el.classList.contains('subtabs'))[0]!
        .queryAll((el) => el.tagName === 'BUTTON' && el.classList.contains('active'))
        .map((el) => el.textContent.trim());

    const inspectorSectionTitles = (): string[] =>
      getInspector()
        .queryAll((el) => el.classList.contains('section-head'))
        .map((el) => el.queryAll((c) => c.tagName === 'H3')[0]?.textContent.trim() ?? '')
        .filter(Boolean);

    const clickInspectorButton = (label: string) => {
      const btn = getInspector().queryAll(
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === label,
      )[0];
      expect(btn, `inspector button "${label}"`).toBeDefined();
      expect(btn!.disabled).toBe(false);
      act(() => {
        btn!.click();
      });
    };

    const clickExpandAll = () => {
      const btn = getSidebar().queryAll(
        (el) => el.tagName === 'BUTTON' && el.getAttribute('aria-label') === 'Expand all',
      )[0];
      expect(btn, 'Expand all button').toBeDefined();
      act(() => {
        btn!.click();
      });
    };

    const expandSidebarItemCaret = (name: string) => {
      const row = getSidebar().queryAll(
        (el) =>
          el.classList.contains('sidebar-item') &&
          !el.classList.contains('sidebar-subitem') &&
          el.queryAll((s) => s.classList.contains('sidebar-item-name') && s.textContent === name).length > 0,
      )[0];
      expect(row, `parent sidebar row "${name}"`).toBeDefined();
      const caret = row!.queryAll((el) => el.classList.contains('caret'))[0];
      expect(caret, `caret on "${name}"`).toBeDefined();
      if (caret!.textContent.trim() === '▸') {
        act(() => {
          caret!.click();
        });
      }
    };

    const clickSidebarParent = (name: string) => {
      const row = getSidebar().queryAll(
        (el) =>
          el.classList.contains('sidebar-item') &&
          !el.classList.contains('sidebar-subitem') &&
          el.queryAll((s) => s.classList.contains('sidebar-item-name') && s.textContent === name).length > 0,
      )[0];
      expect(row, `parent sidebar row "${name}"`).toBeDefined();
      act(() => {
        row!.click();
      });
    };

    const clickSidebarChild = (name: string) => {
      const row = getSidebar().queryAll(
        (el) =>
          el.classList.contains('sidebar-subitem') &&
          el.queryAll((s) => s.classList.contains('sidebar-item-name') && s.textContent === name).length > 0,
      )[0];
      expect(row, `child sidebar row "${name}"`).toBeDefined();
      act(() => {
        row!.click();
      });
    };

    const clickSidebarDelete = () => {
      const btn = getSidebar().queryAll(
        (el) => el.tagName === 'BUTTON' && el.getAttribute('aria-label') === 'Delete',
      )[0];
      expect(btn, 'sidebar Delete button').toBeDefined();
      expect(btn!.disabled).toBe(false);
      act(() => {
        btn!.click();
      });
    };

    // -----------------------------------------------------------------------
    // 1. DEVICES: cold sidebar child selection -> ← All items, Item type -> child -> ← All items, and vendor SKU deletion
    // -----------------------------------------------------------------------
    act(() => {
      useAppStore.getState().setTab('devices');
    });
    const sw =
      CATALOG_DEVICE_FIXTURES.find((d) => d.name === '32x400G QSFP-DD Switch') ??
      CATALOG_DEVICE_FIXTURES[0]!;
    act(() => {
      useAppStore.getState().upsert('devices', structuredClone(sw));
    });
    const swGenericLabel = `Generic ${sw.name}`;

    clickExpandAll();
    expandSidebarItemCaret(sw.name);
    clickSidebarChild(swGenericLabel);

    expect(activeInspectorTabs()).toEqual(['Items (1)']);
    expect(inspectorSectionTitles()).toEqual(['Item', 'Power & weight', 'Custom properties']);

    clickInspectorButton('← All items');

    expect(activeInspectorTabs()).toEqual(['Items (1)']);
    expect(inspectorSectionTitles()).toEqual(['Items (1)']);
    expect(
      getInspector().queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '+ Item'),
    ).toHaveLength(1);

    // Switch explicitly to `Item type`, then re-open child item from sidebar and click `← All items`
    clickInspectorButton('Item type');
    expect(activeInspectorTabs()).toEqual(['Item type']);
    expect(inspectorSectionTitles()).toContain('General');

    clickSidebarChild(swGenericLabel);
    expect(activeInspectorTabs()).toEqual(['Items (1)']);
    clickInspectorButton('← All items');
    expect(activeInspectorTabs()).toEqual(['Items (1)']);
    expect(inspectorSectionTitles()).toEqual(['Items (1)']);

    // Add two vendor SKUs, switch to `Item type` (verifying `Item type` deselects the active item),
    // then open each SKU from the sidebar and delete one via `✕ Delete item` and one via sidebar `✕`
    act(() => {
      useAppStore.getState().upsert('variants', {
        id: `${sw.id}-sku-100`,
        name: 'Acme SKU-100',
        target: 'device',
        itemId: sw.id,
        vendor: 'Acme',
        model: 'SKU-100',
        properties: {},
      });
      useAppStore.getState().upsert('variants', {
        id: `${sw.id}-sku-200`,
        name: 'Acme SKU-200',
        target: 'device',
        itemId: sw.id,
        vendor: 'Acme',
        model: 'SKU-200',
        properties: {},
      });
    });

    clickSidebarChild('Acme SKU-100');
    expect(activeInspectorTabs()).toEqual(['Items (3)']);
    clickInspectorButton('Item type');
    expect(activeInspectorTabs()).toEqual(['Item type']);
    expect(useAppStore.getState().selected.devices).toBe(sw.id);

    clickSidebarChild('Acme SKU-100');
    expect(activeInspectorTabs()).toEqual(['Items (3)']);
    clickInspectorButton('✕ Delete item');
    expect(activeInspectorTabs()).toEqual(['Items (2)']);
    expect(inspectorSectionTitles()).toEqual(['Items (2)']);

    clickInspectorButton('Item type');
    expect(activeInspectorTabs()).toEqual(['Item type']);
    clickSidebarChild('Acme SKU-200');
    expect(activeInspectorTabs()).toEqual(['Items (2)']);
    clickSidebarDelete();
    expect(activeInspectorTabs()).toEqual(['Items (1)']);
    expect(inspectorSectionTitles()).toEqual(['Items (1)']);

    // -----------------------------------------------------------------------
    // 2. OPTICS & CABLES: cold sidebar child selection (optic & cable), Item type -> child -> ← All items, and vendor SKU deletion
    // -----------------------------------------------------------------------
    act(() => {
      useAppStore.getState().setTab('optics');
    });
    const optic =
      BUILTIN_CATALOG.optics.find((o) => o.name === '1.6T OSFP 2xDR4+ IHS') ??
      BUILTIN_CATALOG.optics[0]!;
    const opticGenericLabel = `Generic ${optic.name}`;

    clickExpandAll();
    expandSidebarItemCaret(optic.name);
    clickSidebarChild(opticGenericLabel);

    expect(activeInspectorTabs()).toEqual(['Items (1)']);
    expect(inspectorSectionTitles()).toEqual(['Item', 'Power', 'Custom properties']);

    clickInspectorButton('← All items');

    expect(activeInspectorTabs()).toEqual(['Items (1)']);
    expect(inspectorSectionTitles()).toEqual(['Items (1)']);
    expect(
      getInspector().queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '+ Item'),
    ).toHaveLength(1);

    // Parent optic on `Item type` -> sidebar child -> `← All items` and `✕ Delete item`
    clickSidebarParent(optic.name);
    clickInspectorButton('Item type');
    expect(activeInspectorTabs()).toEqual(['Item type']);
    expect(inspectorSectionTitles()).toContain('General');

    act(() => {
      useAppStore.getState().upsert('variants', {
        id: `${optic.id}-sku-100`,
        name: 'Acme OPT-100',
        target: 'optic',
        itemId: optic.id,
        vendor: 'Acme',
        model: 'OPT-100',
        properties: {},
      });
    });

    clickSidebarChild('Acme OPT-100');
    expect(activeInspectorTabs()).toEqual(['Items (2)']);
    clickInspectorButton('✕ Delete item');
    expect(activeInspectorTabs()).toEqual(['Items (1)']);
    expect(inspectorSectionTitles()).toEqual(['Items (1)']);

    // Cable child item in Optics & Cables -> `← All items`
    const cable = BUILTIN_CATALOG.cableMedia[0]!;
    const cableGenericLabel = `Generic ${cable.name}`;
    expandSidebarItemCaret(cable.name);
    clickSidebarChild(cableGenericLabel);
    expect(activeInspectorTabs()).toEqual(['Items (1)']);
    clickInspectorButton('← All items');
    expect(activeInspectorTabs()).toEqual(['Items (1)']);
    expect(inspectorSectionTitles()).toEqual(['Items (1)']);

    // -----------------------------------------------------------------------
    // 3. RACKS: cold sidebar child selection -> ← All items, Item type -> child -> ← All items, and vendor SKU deletion
    // -----------------------------------------------------------------------
    act(() => {
      useAppStore.getState().setTab('racks');
    });
    const rack =
      BUILTIN_CATALOG.racks.find((r) => r.name === 'CDU Sidecar Rack 48RU (in-row)') ??
      BUILTIN_CATALOG.racks[0]!;
    const rackGenericLabel = `Generic ${rack.name}`;

    clickExpandAll();
    expandSidebarItemCaret(rack.name);
    clickSidebarChild(rackGenericLabel);

    expect(activeInspectorTabs()).toEqual(['Items (1)']);
    expect(inspectorSectionTitles()).toEqual(['Item', 'Custom properties']);

    clickInspectorButton('← All items');

    expect(activeInspectorTabs()).toEqual(['Items (1)']);
    expect(inspectorSectionTitles()).toEqual(['Items (1)']);
    expect(
      getInspector().queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '+ Item'),
    ).toHaveLength(1);

    // Switch to `Item type`, add a vendor SKU, open it from `racks.left.tree`, and delete it via `✕ Delete item`
    clickInspectorButton('Item type');
    expect(activeInspectorTabs()).toEqual(['Item type']);
    expect(inspectorSectionTitles()).toContain('General');

    act(() => {
      useAppStore.getState().upsert('variants', {
        id: `${rack.id}-sku-100`,
        name: 'Acme RK-100',
        target: 'rack',
        itemId: rack.id,
        vendor: 'Acme',
        model: 'RK-100',
        properties: {},
      });
    });

    clickSidebarChild('Acme RK-100');
    expect(activeInspectorTabs()).toEqual(['Items (2)']);
    clickInspectorButton('✕ Delete item');
    expect(activeInspectorTabs()).toEqual(['Items (1)']);
    expect(inspectorSectionTitles()).toEqual(['Items (1)']);
  });
});
