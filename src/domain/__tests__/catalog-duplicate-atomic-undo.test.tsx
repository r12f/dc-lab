import { act } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';
import { CATALOG_DEVICE_FIXTURES, SHIPPED_CATALOG } from './catalog-fixture';
import { genericVariantId } from '../items/types';
import { newLayout } from '../layout/factory';
import { Library } from '../library/library';
import { newPropertyDef } from '../properties/properties';
import { createProjectSlice, type ProjectSlice } from '../../state/project-slice';
import { createUiSlice, type UiSlice } from '../../state/ui-slice';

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
    if (this.ownerDocument) child.ownerDocument = this.ownerDocument;
    this.childNodes.push(child);
    return child;
  }
  insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    child.parentNode = this;
    if (this.ownerDocument) child.ownerDocument = this.ownerDocument;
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
  addEventListener(type: string, fn: Listener, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const store = capture ? this.captureListeners : this.bubbleListeners;
    let set = store.get(type);
    if (!set) {
      set = new Set();
      store.set(type, set);
    }
    set.add(fn);
  }
  removeEventListener(type: string, fn: Listener, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const store = capture ? this.captureListeners : this.bubbleListeners;
    store.get(type)?.delete(fn);
  }
  dispatch(type: string, extra: FakeEventInit = {}): FakeDomEvent {
    let stopped = false;
    const ev: FakeDomEvent = {
      type,
      bubbles: extra.bubbles ?? true,
      cancelable: extra.cancelable ?? true,
      button: extra.button ?? 0,
      buttons: extra.buttons ?? 1,
      pointerId: extra.pointerId ?? 1,
      clientX: extra.clientX ?? 0,
      clientY: extra.clientY ?? 0,
      ctrlKey: extra.ctrlKey ?? false,
      metaKey: extra.metaKey ?? false,
      shiftKey: extra.shiftKey ?? false,
      altKey: extra.altKey ?? false,
      key: extra.key ?? '',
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

function installFakeDom(): { doc: FakeDocument; win: FakeNode & Record<string, unknown>; container: FakeElement } {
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
  win.localStorage = storage;
  win.HTMLElement = FakeElement;
  win.HTMLInputElement = FakeElement;
  win.HTMLSelectElement = FakeElement;
  win.HTMLTextAreaElement = FakeElement;
  win.ResizeObserver = FakeResizeObserver;
  win.confirm = () => true;
  win.alert = () => {};
  win.requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0);
  win.cancelAnimationFrame = (id: ReturnType<typeof setTimeout>) => clearTimeout(id);

  g.window = win;
  g.document = doc;
  g.localStorage = storage;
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
  return { doc, win, container };
}

function setInputValue(input: FakeElement, next: string): void {
  Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(input, next);
  input.dispatch('input', { bubbles: true });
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

describe('Atomic catalog item Duplicate + Undo/Redo across Devices, Optics & Cables, and Racks', () => {
  it('commits Duplicate of catalog items with vendor SKUs and Generic custom properties as one atomic undo/redo step across Devices, Optics, Cables, and Racks', async () => {
    const { win, container } = installFakeDom();
    const { createRoot } = await import('react-dom/client');
    const { useAppStore } = await import('../../state/store');
    const { useLibrary } = await import('../../state/use-library');
    const { useDesignLookup } = await import('../../state/use-designs');
    const { DevicesModule } = await import('../../features/devices/devices-module');
    const { OpticsModule } = await import('../../features/optics/optics-module');
    const { RacksModule } = await import('../../features/racks/racks-module');
    const { LayoutToolbar } = await import('../../features/layout/layout-toolbar');
    const { useLayoutEditor } = await import('../../features/layout/use-layout-editor');
    const { useLayoutShortcuts } = await import('../../features/layout/use-layout-shortcuts');

    const initialProject = structuredClone(useAppStore.getState().project);
    resetStoreFn = () => useAppStore.getState().setProject(initialProject);
    useAppStore.getState().setProject(structuredClone(initialProject));

    const baseLayout = newLayout('l1', 'Layout 1');
    useAppStore.getState().upsert('layouts', baseLayout);
    useAppStore.getState().select('layout', baseLayout.id);

    function LayoutUndoControls() {
      const lib = useLibrary();
      const designs = useDesignLookup();
      const layout = useAppStore((s) => s.project.layouts[0]) ?? baseLayout;
      const editor = useLayoutEditor(lib, designs, layout);
      useLayoutShortcuts(editor, undefined, () => {}, true);
      return <LayoutToolbar layout={layout} editor={editor} dcOverview onSelect={() => {}} />;
    }

    function TestShell() {
      const tab = useAppStore((s) => s.tab);
      return (
        <div>
          {tab === 'layout' && <LayoutUndoControls />}
          {tab === 'devices' && <DevicesModule />}
          {tab === 'optics' && <OpticsModule />}
          {tab === 'racks' && <RacksModule />}
        </div>
      );
    }

    activeRoot = createRoot(container as unknown as Element);
    act(() => {
      activeRoot!.render(<TestShell />);
    });

    const TAB_MAP: Record<string, 'devices' | 'optics' | 'racks' | 'layout'> = {
      Devices: 'devices',
      'Optics & Cables': 'optics',
      Racks: 'racks',
      'DC Layout': 'layout',
    };
    const clickTopTab = (label: string) => {
      act(() => {
        useAppStore.getState().setTab(TAB_MAP[label]!);
      });
    };

    const clickButtonByText = (label: string) => {
      const btn = container.queryAll(
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === label,
      )[0];
      expect(btn, `button "${label}"`).toBeDefined();
      expect(btn!.disabled).toBe(false);
      act(() => {
        btn!.click();
      });
    };

    const clickSidebarDuplicate = () => {
      const btn = container.queryAll(
        (el) => el.tagName === 'BUTTON' && el.getAttribute('aria-label') === 'Duplicate',
      )[0];
      expect(btn, 'sidebar Duplicate button').toBeDefined();
      expect(btn!.disabled).toBe(false);
      act(() => {
        btn!.click();
      });
    };

    const selectSidebarRow = (name: string) => {
      const row = container.queryAll(
        (el) =>
          el.classList.contains('sidebar-item') &&
          el.queryAll((s) => s.classList.contains('sidebar-item-name') && s.textContent === name).length > 0,
      )[0];
      expect(row, `sidebar row "${name}"`).toBeDefined();
      act(() => {
        row!.click();
      });
    };

    const hasSidebarRow = (name: string) =>
      container.queryAll(
        (el) =>
          el.classList.contains('sidebar-item') &&
          el.queryAll((s) => s.classList.contains('sidebar-item-name') && s.textContent === name).length > 0,
      ).length > 0;

    const findInputByLabel = (label: string): FakeElement => {
      const lbl = container.queryAll((el) => {
        if (el.tagName !== 'LABEL') return false;
        const cap = el.childNodes[0]?.textContent?.trim() ?? '';
        return cap === label;
      })[0];
      expect(lbl, `label "${label}"`).toBeDefined();
      const inp = lbl!.queryAll((el) => el.tagName === 'INPUT')[0];
      expect(inp, `input inside "${label}"`).toBeDefined();
      return inp!;
    };

    // 1. Verify `Layout 1` exists so `Undo` in `layout.canvas.actions` is active.
    expect(useAppStore.getState().project.layouts).toHaveLength(1);

    // Define a project-wide custom property (`Asset Tag`) targeting device, rack, optic, and cable.
    act(() => {
      useAppStore.getState().upsertPropertyDef({
        ...newPropertyDef('asset-tag', 'Asset Tag', ['device', 'rack', 'optic', 'cable']),
        showInBom: true,
      });
    });

    // -------------------------------------------------------------------------
    // A. DEVICES: project switch with Generic custom property + 2 vendor SKUs
    // -------------------------------------------------------------------------
    clickTopTab('Devices');
    const sw = CATALOG_DEVICE_FIXTURES.find((d) => d.id === 'switch-64x800g-osfp') ?? CATALOG_DEVICE_FIXTURES[0]!;
    const swCopyName = `${sw.name} (copy)`;
    const swCopyId = `${sw.id}-copy`;

    act(() => {
      useAppStore.getState().upsert('devices', structuredClone(sw));
      useAppStore.getState().upsert('variants', {
        id: genericVariantId(sw.id),
        name: `Generic ${sw.name}`,
        target: 'device',
        itemId: sw.id,
        vendor: 'Generic',
        model: sw.name,
        properties: { 'asset-tag': 'AT-SW-GENERIC' },
      });
    });

    selectSidebarRow(sw.name);
    clickButtonByText('Items (1)');

    // Add 2 vendor SKUs via `+ Item` in `devices.right.items`
    clickButtonByText('+ Item');
    act(() => {
      setInputValue(findInputByLabel('Vendor'), 'VendorA');
    });
    act(() => {
      setInputValue(findInputByLabel('Model / Vendor PN'), 'SKU-SW-A');
    });
    act(() => {
      setInputValue(findInputByLabel('Asset Tag · BOM'), 'AT-SW-A');
    });
    clickButtonByText('← All items');

    clickButtonByText('+ Item');
    act(() => {
      setInputValue(findInputByLabel('Vendor'), 'VendorB');
    });
    act(() => {
      setInputValue(findInputByLabel('Model / Vendor PN'), 'SKU-SW-B');
    });
    act(() => {
      setInputValue(findInputByLabel('Asset Tag · BOM'), 'AT-SW-B');
    });

    // Re-select the parent switch in `devices.left.tree` and click `Duplicate` (`⧉`) once
    selectSidebarRow(sw.name);
    expect(container.textContent).toContain('Items (3)');
    const pastBeforeSwDup = useAppStore.getState().past.length;

    clickSidebarDuplicate();

    // Must push ONLY ONE undo snapshot despite cloning Generic custom properties + 2 vendor SKUs
    expect(useAppStore.getState().past.length).toBe(pastBeforeSwDup + 1);
    expect(useAppStore.getState().selected.devices).toBe(swCopyId);
    expect(hasSidebarRow(swCopyName)).toBe(true);
    expect(container.textContent).toContain('Items (3)');
    expect(useAppStore.getState().project.variants.filter((v) => v.itemId === swCopyId)).toHaveLength(3);

    // Open DC Layout and click `Undo` ONCE in `layout.canvas.actions`
    clickTopTab('DC Layout');
    const undoBtn = container.queryAll(
      (el) => el.tagName === 'BUTTON' && el.getAttribute('title') === 'Undo (Ctrl+Z)',
    )[0]!;
    expect(undoBtn.disabled).toBe(false);
    act(() => {
      undoBtn.click();
    });

    // Single Undo atomically removes the copied switch AND all 3 cloned variants (no torn copy left behind)
    expect(useAppStore.getState().project.devices.some((d) => d.id === swCopyId)).toBe(false);
    expect(useAppStore.getState().project.variants.filter((v) => v.itemId === swCopyId)).toHaveLength(0);
    expect(useAppStore.getState().selected.devices).toBeUndefined();

    clickTopTab('Devices');
    expect(hasSidebarRow(swCopyName)).toBe(false);
    selectSidebarRow(sw.name);
    expect(container.textContent).toContain('Items (3)');

    // Single Redo (`Ctrl+Y` in DC Layout) atomically restores the copied switch + all 3 cloned variants
    clickTopTab('DC Layout');
    act(() => {
      win.dispatch('keydown', { key: 'y', ctrlKey: true });
    });
    expect(useAppStore.getState().project.devices.some((d) => d.id === swCopyId)).toBe(true);
    expect(useAppStore.getState().project.variants.filter((v) => v.itemId === swCopyId)).toHaveLength(3);
    expect(useAppStore.getState().selected.devices).toBe(swCopyId);

    clickTopTab('Devices');
    expect(hasSidebarRow(swCopyName)).toBe(true);
    expect(container.textContent).toContain('Items (3)');
    const restoredSwVariants = useAppStore.getState().project.variants.filter((v) => v.itemId === swCopyId);
    expect(restoredSwVariants.map((v) => [v.vendor, v.model, v.properties?.['asset-tag']])).toEqual([
      ['Generic', swCopyName, 'AT-SW-GENERIC'],
      ['VendorA', 'SKU-SW-A', 'AT-SW-A'],
      ['VendorB', 'SKU-SW-B', 'AT-SW-B'],
    ]);

    // -------------------------------------------------------------------------
    // B. OPTICS & CABLES: optic (`⧉`) AND cable (`Duplicate to edit`)
    // -------------------------------------------------------------------------
    const optic = SHIPPED_CATALOG.optics[0]!;
    const opticCopyId = `${optic.id}-copy`;
    const opticCopyName = `${optic.name} (copy)`;
    act(() => {
      useAppStore.getState().setBuiltinProperty(genericVariantId(optic.id), 'asset-tag', 'AT-OP-GENERIC');
      useAppStore.getState().upsert('variants', {
        id: `${optic.id}-sku-a`,
        name: 'VendorA SKU-OP-A',
        target: 'optic',
        itemId: optic.id,
        vendor: 'VendorA',
        model: 'SKU-OP-A',
        specs: { typicalW: 14 },
        properties: { 'asset-tag': 'AT-OP-A' },
      });
      useAppStore.getState().upsert('variants', {
        id: `${optic.id}-sku-b`,
        name: 'VendorB SKU-OP-B',
        target: 'optic',
        itemId: optic.id,
        vendor: 'VendorB',
        model: 'SKU-OP-B',
        specs: { typicalW: 15 },
        properties: { 'asset-tag': 'AT-OP-B' },
      });
    });

    clickTopTab('Optics & Cables');
    // Expand folders so the optic and cable rows are mounted in the tree
    const expandAllBtn = container.queryAll(
      (el) => el.tagName === 'BUTTON' && el.getAttribute('aria-label') === 'Expand all',
    )[0]!;
    act(() => {
      expandAllBtn.click();
    });

    selectSidebarRow(optic.name);
    expect(container.textContent).toContain('Items (3)');
    const pastBeforeOpticDup = useAppStore.getState().past.length;
    clickSidebarDuplicate();

    expect(useAppStore.getState().past.length).toBe(pastBeforeOpticDup + 1);
    expect(useAppStore.getState().selected.optics).toBe(`optic:${opticCopyId}`);
    expect(hasSidebarRow(opticCopyName)).toBe(true);
    expect(useAppStore.getState().project.variants.filter((v) => v.itemId === opticCopyId)).toHaveLength(3);

    // Single `Ctrl+Z` in DC Layout reverts the optic duplicate + all 3 cloned variants
    clickTopTab('DC Layout');
    act(() => {
      win.dispatch('keydown', { key: 'z', ctrlKey: true });
    });
    expect(useAppStore.getState().project.optics.some((o) => o.id === opticCopyId)).toBe(false);
    expect(useAppStore.getState().project.variants.filter((v) => v.itemId === opticCopyId)).toHaveLength(0);
    expect(useAppStore.getState().selected.optics).toBeUndefined();

    // Single `Ctrl+Shift+Z` restores the optic duplicate + all 3 cloned variants
    act(() => {
      win.dispatch('keydown', { key: 'Z', ctrlKey: true, shiftKey: true });
    });
    expect(useAppStore.getState().project.optics.some((o) => o.id === opticCopyId)).toBe(true);
    expect(useAppStore.getState().project.variants.filter((v) => v.itemId === opticCopyId)).toHaveLength(3);
    expect(useAppStore.getState().selected.optics).toBe(`optic:${opticCopyId}`);

    // Now test a Cable in Optics & Cables via `Duplicate to edit`
    const cable = SHIPPED_CATALOG.cableMedia[0]!;
    const cableCopyId = `${cable.id}-copy`;
    const cableCopyName = `${cable.name} (copy)`;
    act(() => {
      useAppStore.getState().setBuiltinProperty(genericVariantId(cable.id), 'asset-tag', 'AT-CB-GENERIC');
      useAppStore.getState().upsert('variants', {
        id: `${cable.id}-sku-a`,
        name: 'VendorA SKU-CB-A',
        target: 'cable',
        itemId: cable.id,
        vendor: 'VendorA',
        model: 'SKU-CB-A',
        properties: { 'asset-tag': 'AT-CB-A' },
      });
      useAppStore.getState().upsert('variants', {
        id: `${cable.id}-sku-b`,
        name: 'VendorB SKU-CB-B',
        target: 'cable',
        itemId: cable.id,
        vendor: 'VendorB',
        model: 'SKU-CB-B',
        properties: { 'asset-tag': 'AT-CB-B' },
      });
    });

    clickTopTab('Optics & Cables');
    act(() => {
      container.queryAll((el) => el.tagName === 'BUTTON' && el.getAttribute('aria-label') === 'Expand all')[0]!.click();
    });
    selectSidebarRow(cable.name);
    const pastBeforeCableDup = useAppStore.getState().past.length;
    clickButtonByText('Duplicate to edit');

    expect(useAppStore.getState().past.length).toBe(pastBeforeCableDup + 1);
    expect(useAppStore.getState().selected.optics).toBe(`cable:${cableCopyId}`);
    expect(hasSidebarRow(cableCopyName)).toBe(true);
    expect(useAppStore.getState().project.variants.filter((v) => v.itemId === cableCopyId)).toHaveLength(3);

    clickTopTab('DC Layout');
    act(() => {
      win.dispatch('keydown', { key: 'z', ctrlKey: true });
    });
    expect(useAppStore.getState().project.cableMedia.some((c) => c.id === cableCopyId)).toBe(false);
    expect(useAppStore.getState().project.variants.filter((v) => v.itemId === cableCopyId)).toHaveLength(0);
    expect(useAppStore.getState().selected.optics).toBeUndefined();

    act(() => {
      win.dispatch('keydown', { key: 'y', ctrlKey: true });
    });
    expect(useAppStore.getState().project.cableMedia.some((c) => c.id === cableCopyId)).toBe(true);
    expect(useAppStore.getState().project.variants.filter((v) => v.itemId === cableCopyId)).toHaveLength(3);
    expect(useAppStore.getState().selected.optics).toBe(`cable:${cableCopyId}`);

    // -------------------------------------------------------------------------
    // C. RACKS: built-in rack template with Generic custom property + 2 SKUs
    // -------------------------------------------------------------------------
    const rack = SHIPPED_CATALOG.racks[0]!;
    const rackCopyId = `${rack.id}-copy`;
    const rackCopyName = `${rack.name} (copy)`;
    act(() => {
      useAppStore.getState().setBuiltinProperty(genericVariantId(rack.id), 'asset-tag', 'AT-RK-GENERIC');
      useAppStore.getState().upsert('variants', {
        id: `${rack.id}-sku-a`,
        name: 'VendorA SKU-RK-A',
        target: 'rack',
        itemId: rack.id,
        vendor: 'VendorA',
        model: 'SKU-RK-A',
        properties: { 'asset-tag': 'AT-RK-A' },
      });
      useAppStore.getState().upsert('variants', {
        id: `${rack.id}-sku-b`,
        name: 'VendorB SKU-RK-B',
        target: 'rack',
        itemId: rack.id,
        vendor: 'VendorB',
        model: 'SKU-RK-B',
        properties: { 'asset-tag': 'AT-RK-B' },
      });
    });

    clickTopTab('Racks');
    selectSidebarRow(rack.name);
    expect(container.textContent).toContain('Items (3)');
    const pastBeforeRackDup = useAppStore.getState().past.length;
    clickSidebarDuplicate();

    expect(useAppStore.getState().past.length).toBe(pastBeforeRackDup + 1);
    expect(useAppStore.getState().selected.racks).toBe(rackCopyId);
    expect(hasSidebarRow(rackCopyName)).toBe(true);
    expect(useAppStore.getState().project.variants.filter((v) => v.itemId === rackCopyId)).toHaveLength(3);

    clickTopTab('DC Layout');
    act(() => {
      win.dispatch('keydown', { key: 'z', ctrlKey: true });
    });
    expect(useAppStore.getState().project.racks.some((r) => r.id === rackCopyId)).toBe(false);
    expect(useAppStore.getState().project.variants.filter((v) => v.itemId === rackCopyId)).toHaveLength(0);
    expect(useAppStore.getState().selected.racks).toBeUndefined();

    clickTopTab('Racks');
    expect(hasSidebarRow(rackCopyName)).toBe(false);

    clickTopTab('DC Layout');
    act(() => {
      win.dispatch('keydown', { key: 'y', ctrlKey: true });
    });
    expect(useAppStore.getState().project.racks.some((r) => r.id === rackCopyId)).toBe(true);
    expect(useAppStore.getState().project.variants.filter((v) => v.itemId === rackCopyId)).toHaveLength(3);
    expect(useAppStore.getState().selected.racks).toBe(rackCopyId);
  });

  it('isolates cross-catalog shared IDs and strips passive cable power overrides inside commitCatalogDuplicate', async () => {
    installFakeDom();
    const { buildDuplicatedCatalogItemVariants, prepareCatalogItemDuplicate } = await import('../../state/use-catalog-editor');
    const store = create<ProjectSlice & UiSlice>()((...a) => ({
      ...createProjectSlice(...a),
      ...createUiSlice(...a),
    }));

    const baseOptic = { ...structuredClone(SHIPPED_CATALOG.optics[0]!), id: 'shared-slug', name: 'Shared Optic' };
    const passiveCable = {
      ...structuredClone(SHIPPED_CATALOG.cableMedia.find((c) => c.type === 'copper-dac') ?? SHIPPED_CATALOG.cableMedia[0]!),
      id: 'shared-slug',
      name: 'Shared Passive Cable',
      type: 'copper-dac' as const,
    };

    store.getState().upsert('optics', baseOptic);
    store.getState().upsert('cableMedia', passiveCable);
    store.getState().upsert('variants', {
      id: 'optic-sku-1',
      name: 'VendorA OP-1',
      target: 'optic',
      itemId: 'shared-slug',
      vendor: 'VendorA',
      model: 'OP-1',
      specs: { typicalW: 12 },
      properties: {},
    });
    store.getState().upsert('variants', {
      id: 'cable-sku-1',
      name: 'VendorB CB-1',
      target: 'cable',
      itemId: 'shared-slug',
      vendor: 'VendorB',
      model: 'CB-1',
      specs: { typicalW: 5 },
      properties: {},
    });

    // Duplicating the optic only clones `target: 'optic'` variants, not the cable's `cable-sku-1`
    const opticCloneVariants = buildDuplicatedCatalogItemVariants(
      store.getState().project,
      'optic',
      { id: 'shared-slug', name: 'Shared Optic' },
      { id: 'shared-slug-copy', name: 'Shared Optic (copy)' },
    );
    expect(opticCloneVariants).toHaveLength(1);
    expect(opticCloneVariants[0]!.vendor).toBe('VendorA');
    expect(opticCloneVariants[0]!.target).toBe('optic');

    // Duplicating the passive cable commits in 1 undo step and strips stale `specs.typicalW` on cloned cable SKUs
    const lib = new Library(SHIPPED_CATALOG, store.getState().project);
    const preparedCable = prepareCatalogItemDuplicate(
      store.getState().project,
      'cableMedia',
      lib.cableMedia,
      'shared-slug',
    )!;
    const pastBefore = store.getState().past.length;
    store.getState().commitCatalogDuplicate('cableMedia', preparedCable.copy, preparedCable.variants, {
      tab: 'optics',
      id: `cable:${preparedCable.copy.id}`,
    });

    expect(store.getState().past.length).toBe(pastBefore + 1);
    const clonedCableVariants = store
      .getState()
      .project.variants.filter((v) => v.target === 'cable' && v.itemId === preparedCable.copy.id);
    expect(clonedCableVariants).toHaveLength(1);
    expect(clonedCableVariants[0]!.vendor).toBe('VendorB');
    expect(clonedCableVariants[0]!.specs).toBeUndefined();

    store.getState().undo();
    expect(store.getState().project.cableMedia.some((c) => c.id === preparedCable.copy.id)).toBe(false);
    expect(store.getState().project.variants.some((v) => v.itemId === preparedCable.copy.id)).toBe(false);
    expect(store.getState().selected.optics).toBeUndefined();
  });
});
