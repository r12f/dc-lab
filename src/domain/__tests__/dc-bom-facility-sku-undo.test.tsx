import { act } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SHIPPED_CATALOG, emptyProjectWithTestDevices, CATALOG_DEVICE_FIXTURES } from './catalog-fixture';
import type { ItemVariant } from '../items/types';
import { assignTiles } from '../layout/assign';
import { buildLayoutDerived } from '../layout/derived';
import { newFacility, newLayout, withColo } from '../layout/factory';
import { buildDcBomGroups, computeDcMetrics } from '../layout/metrics';
import type { DcLayout } from '../layout/types';
import { Library } from '../library/library';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';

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

describe('DC BOM Facility Item vendor SKU pick & Undo/Redo synchronization with DC totals', () => {
  it('recomputes facility power and weight in buildLayoutDerived across Generic -> SKU -> rack edit -> Undo (bomItems: undefined) -> Redo', () => {
    const pduSkuA: ItemVariant = {
      id: 'acme-pdu-500',
      name: 'Acme PDU-500',
      target: 'device',
      itemId: 'dc-pdu-floor',
      vendor: 'Acme',
      model: 'PDU-500',
      properties: {},
      specs: { typicalW: 8000, maxW: 12000, weightKg: 950 },
    };
    const pduSkuB: ItemVariant = {
      id: 'vendorb-pdu-800',
      name: 'VendorB PDU-800',
      target: 'device',
      itemId: 'dc-pdu-floor',
      vendor: 'VendorB',
      model: 'PDU-800',
      properties: {},
      specs: { typicalW: 5000, maxW: 7500, weightKg: 620 },
    };

    const sw = CATALOG_DEVICE_FIXTURES.find((d) => d.category === 'switch')!;
    const rackDesign = {
      ...newDesign('d-it', 'IT Rack', 'network-42ru-600'),
      abbr: 'IT',
      placements: [newPlacement('p-sw', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' })],
    };

    const lib = new Library(SHIPPED_CATALOG, {
      ...emptyProjectWithTestDevices(),
      variants: [pduSkuA, pduSkuB],
    });
    const designs = (id: string) => (id === rackDesign.id ? rackDesign : undefined);

    const r1 = {
      id: 'row-1',
      name: 'R01',
      tileCount: 20,
      tileWidthMm: 600,
      tileDepthMm: 1200,
      powerBudgetKw: 400,
      frontFacing: 'west' as const,
    };
    const baseLayout = withColo(newLayout('dc-1', 'Hall 1'), {
      rows: [r1],
      sequence: [r1.id],
      facilities: [{ ...newFacility('f-pdu-1', 'pdu', 500, 500, 'PDU 1'), deviceId: 'dc-pdu-floor' }],
    });

    // 1. Generic (bomItems === undefined): 0 W / 0 W / 0 kg
    const d0 = buildLayoutDerived(lib, designs, baseLayout);
    expect(d0.metrics).toEqual(computeDcMetrics(lib, designs, baseLayout));
    expect(d0.metrics.typicalW).toBe(0);
    expect(d0.metrics.maxW).toBe(0);
    expect(d0.metrics.weightKg).toBe(0);

    // 2. Pick Acme PDU-500: 8,000 W / 12,000 W / 950 kg
    const pickedA: DcLayout = { ...baseLayout, bomItems: { 'dc-pdu-floor': pduSkuA.id } };
    const d1 = buildLayoutDerived(lib, designs, pickedA, d0);
    expect(d1.metrics).toEqual(computeDcMetrics(lib, designs, pickedA));
    expect(d1.metrics.typicalW).toBe(8000);
    expect(d1.metrics.maxW).toBe(12000);
    expect(d1.metrics.weightKg).toBe(950);

    // 3. Switch to VendorB PDU-800: 5,000 W / 7,500 W / 620 kg
    const pickedB: DcLayout = { ...baseLayout, bomItems: { 'dc-pdu-floor': pduSkuB.id } };
    const d2 = buildLayoutDerived(lib, designs, pickedB, d1);
    expect(d2.metrics).toEqual(computeDcMetrics(lib, designs, pickedB));
    expect(d2.metrics.typicalW).toBe(5000);
    expect(d2.metrics.maxW).toBe(7500);
    expect(d2.metrics.weightKg).toBe(620);

    // 4. Undo back to baseLayout (bomItems === undefined): must revert to 0 W / 0 W / 0 kg (not stay at 5,000 / 7,500 / 620!)
    const dUndo = buildLayoutDerived(lib, designs, baseLayout, d2);
    expect(dUndo.metrics).toEqual(computeDcMetrics(lib, designs, baseLayout));
    expect(dUndo.metrics.typicalW).toBe(0);
    expect(dUndo.metrics.maxW).toBe(0);
    expect(dUndo.metrics.weightKg).toBe(0);

    // 5. Redo back to Acme PDU-500, add a rack in R001, then undo the SKU pick while keeping or reverting rack edits
    const dRedo = buildLayoutDerived(lib, designs, pickedA, dUndo);
    expect(dRedo.metrics.typicalW).toBe(8000);
    expect(dRedo.metrics.maxW).toBe(12000);
    expect(dRedo.metrics.weightKg).toBe(950);

    const rowId = pickedA.colos[0]!.rows[0]!.id;
    const withRack = assignTiles(lib, designs, pickedA, [{ rowId, tile: 0 }], rackDesign.id).layout;
    const dWithRack = buildLayoutDerived(lib, designs, withRack, dRedo);
    expect(dWithRack.metrics).toEqual(computeDcMetrics(lib, designs, withRack));

    const withRackNoSku: DcLayout = { ...withRack, bomItems: undefined };
    const dWithRackNoSku = buildLayoutDerived(lib, designs, withRackNoSku, dWithRack);
    expect(dWithRackNoSku.metrics).toEqual(computeDcMetrics(lib, designs, withRackNoSku));
    expect(dWithRackNoSku.metrics.typicalW).toBe(dWithRack.metrics.typicalW - 8000);
    expect(dWithRackNoSku.metrics.maxW).toBe(dWithRack.metrics.maxW - 12000);
    expect(dWithRackNoSku.metrics.weightKg).toBeCloseTo(dWithRack.metrics.weightKg - 950, 6);
  });

  it('reverts DC totals, DC BOM, and Export CSV in lockstep when undoing/redoing or resetting a Facility Items SKU pick in LayoutModule', async () => {
    const { win, container } = installFakeDom();
    const { createRoot } = await import('react-dom/client');
    const { useAppStore } = await import('../../state/store');
    const { LayoutModule } = await import('../../features/layout/layout-module');

    const initialProject = useAppStore.getState().project;
    resetStoreFn = () => useAppStore.getState().setProject(initialProject);

    const capturedBlobs: Blob[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      if (obj instanceof Blob) capturedBlobs.push(obj);
      return 'blob:dc-bom-csv';
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    const pduSku: ItemVariant = {
      id: 'acme-pdu-500',
      name: 'Acme PDU-500',
      target: 'device',
      itemId: 'dc-pdu-floor',
      vendor: 'Acme',
      model: 'PDU-500',
      properties: {},
      specs: { typicalW: 8000, maxW: 12000, weightKg: 950 },
    };

    const layoutInit = withColo(newLayout('dc-layout', 'New DC layout'), {
      facilities: [{ ...newFacility('facility-1', 'pdu', 500, 500, 'PDU 1'), deviceId: 'dc-pdu-floor' }],
    });

    useAppStore.getState().setProject({
      ...emptyProjectWithTestDevices(),
      variants: [pduSku],
      layouts: [layoutInit],
    });
    useAppStore.getState().setTab('layout');
    useAppStore.getState().select('layout', layoutInit.id);

    activeRoot = createRoot(container as unknown as Element);
    act(() => {
      activeRoot!.render(<LayoutModule />);
    });

    // Open C01 floor plan from sidebar (matching repro step 3).
    const c01Sub = container.queryAll(
      (el) => el.classList.contains('sidebar-subitem') && el.textContent.includes('C01'),
    )[0];
    expect(c01Sub).toBeDefined();
    act(() => {
      c01Sub!.dispatch('click');
    });

    const readStats = (): Record<string, string> => {
      const out: Record<string, string> = {};
      for (const stat of container.queryAll((el) => el.classList.contains('stat'))) {
        const label = stat.queryAll((el) => el.classList.contains('stat-label'))[0]?.textContent.trim();
        const val = stat.queryAll((el) => el.classList.contains('stat-value'))[0]?.textContent.trim();
        if (label && val !== undefined) out[label] = val;
      }
      return out;
    };

    const findPduBomRow = (): FakeElement => {
      const row = container.queryAll(
        (el) => el.tagName === 'TR' && el.textContent.includes('DC Floor PDU') && el.querySelector('select') !== null,
      )[0];
      expect(row, 'Expected DC Floor PDU row in DC BOM').toBeDefined();
      return row!;
    };

    const readPduTotalW = (): string => {
      const cells = findPduBomRow().queryAll((el) => el.tagName === 'TD');
      // Columns: Item, Category, Vendor / Model (PN), Qty, SI may adjust, Total W, Weight kg (or custom props)
      // Total W is column index 5 when no custom properties exist; let's resolve by table header index!
      const table = container.queryAll((el) => el.classList.contains('bom-tree'))[0]!;
      const headers = table.queryAll((el) => el.tagName === 'TH').map((th) => th.textContent.trim());
      const totalWIdx = headers.indexOf('Total W');
      expect(totalWIdx).toBeGreaterThan(0);
      return cells[totalWIdx]!.textContent.trim();
    };

    const exportCsvText = async (): Promise<string> => {
      capturedBlobs.length = 0;
      const exportBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Export CSV')[0];
      expect(exportBtn).toBeDefined();
      act(() => {
        exportBtn!.dispatch('click');
      });
      expect(capturedBlobs).toHaveLength(1);
      return capturedBlobs[0]!.text();
    };

    const nativeValueSetter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!;
    const pickBomOption = (optionText: string) => {
      const sel = findPduBomRow().querySelector('select')!;
      const opt = sel.options.find((o) => o.textContent.trim() === optionText);
      expect(opt, `Expected option "${optionText}"`).toBeDefined();
      act(() => {
        sel.focus();
        nativeValueSetter.call(sel, opt!.value);
        sel.dispatch('change', { bubbles: true });
      });
    };

    // Initial state: Generic (0 W, 0 W, 0.0 kg)
    expect(readStats()).toEqual({
      Racks: '0',
      'Typical power': '0 W',
      'Max power': '0 W',
      Weight: '0.0 kg',
    });
    expect(readPduTotalW()).toBe('');

    // Pick Acme PDU-500 -> 8.00 kW / 12.00 kW / 950.0 kg
    pickBomOption('Acme PDU-500');
    expect(useAppStore.getState().project.layouts[0]!.bomItems).toEqual({ 'dc-pdu-floor': 'acme-pdu-500' });
    expect(readStats()).toEqual({
      Racks: '0',
      'Typical power': '8.00 kW',
      'Max power': '12.00 kW',
      Weight: '950.0 kg',
    });
    expect(readPduTotalW()).toBe('8.00 kW');
    expect(buildDcBomGroups(new Library(SHIPPED_CATALOG, useAppStore.getState().project), () => undefined, useAppStore.getState().project.layouts[0]!).dc.facilities[0]?.unitW).toBe(8000);

    // Click toolbar Undo -> both DC BOM and DC totals revert to Generic (0 W, 0 W, 0.0 kg)
    const undoBtn = container.queryAll(
      (el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Undo',
    )[0];
    expect(undoBtn).toBeDefined();
    expect(undoBtn!.disabled).toBe(false);
    act(() => {
      undoBtn!.dispatch('click');
    });

    expect(useAppStore.getState().project.layouts[0]!.bomItems).toBeUndefined();
    expect(findPduBomRow().querySelector('select')!.value).toBe('dc-pdu-floor--generic');
    expect(readPduTotalW()).toBe('');
    expect(readStats()).toEqual({
      Racks: '0',
      'Typical power': '0 W',
      'Max power': '0 W',
      Weight: '0.0 kg',
    });
    const csvAfterUndo = await exportCsvText();
    expect(csvAfterUndo).toContain('3,DC Floor PDU,PDU (room-level),Generic DC Floor PDU,1,,0,0,dc-floor PDU 1');

    // Ctrl+Y Redo -> restores 8.00 kW / 12.00 kW / 950.0 kg
    act(() => {
      win.dispatch('keydown', { key: 'y', ctrlKey: true, bubbles: true });
    });
    expect(readStats()).toEqual({
      Racks: '0',
      'Typical power': '8.00 kW',
      'Max power': '12.00 kW',
      Weight: '950.0 kg',
    });
    expect(readPduTotalW()).toBe('8.00 kW');

    // Ctrl+Z Undo -> reverts to 0 W / 0 W / 0.0 kg
    act(() => {
      win.dispatch('keydown', { key: 'z', ctrlKey: true, bubbles: true });
    });
    expect(readStats()).toEqual({
      Racks: '0',
      'Typical power': '0 W',
      'Max power': '0 W',
      Weight: '0.0 kg',
    });
    expect(readPduTotalW()).toBe('');

    // Re-pick Acme PDU-500, then manually reset dropdown back to Generic -> omits empty bomItems ({} -> undefined) and updates DC totals
    pickBomOption('Acme PDU-500');
    expect(readStats()['Typical power']).toBe('8.00 kW');
    pickBomOption('Generic');
    expect(useAppStore.getState().project.layouts[0]!.bomItems).toBeUndefined();
    expect(readStats()).toEqual({
      Racks: '0',
      'Typical power': '0 W',
      'Max power': '0 W',
      Weight: '0.0 kg',
    });

    // Switch back to DC overview (click top-level DC layout item in sidebar) and verify pick + Undo in DcInspector too
    const dcItemRow = container.queryAll(
      (el) => el.classList.contains('sidebar-item') && el.textContent.includes('New DC layout'),
    )[0];
    expect(dcItemRow).toBeDefined();
    act(() => {
      dcItemRow!.dispatch('click');
    });
    pickBomOption('Acme PDU-500');
    expect(readStats()).toEqual({
      Racks: '0',
      'Typical power': '8.00 kW',
      'Max power': '12.00 kW',
      Weight: '950.0 kg',
    });
    act(() => {
      win.dispatch('keydown', { key: 'z', ctrlKey: true, bubbles: true });
    });
    expect(useAppStore.getState().project.layouts[0]!.bomItems).toBeUndefined();
    expect(readStats()).toEqual({
      Racks: '0',
      'Typical power': '0 W',
      'Max power': '0 W',
      Weight: '0.0 kg',
    });
  });
});
