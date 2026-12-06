import { act } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CATALOG_DEVICE_FIXTURES, SHIPPED_CATALOG } from '../../domain/__tests__/catalog-fixture';
import { newDesign } from '../../domain/design/factory';
import { assignTiles } from '../../domain/layout/assign';
import { addColo } from '../../domain/layout/colos';
import { newLayout, newRow } from '../../domain/layout/factory';
import { updateColo } from '../../domain/layout/types';
import { Library } from '../../domain/library/library';
import { emptyProject } from '../../domain/project/types';
import { filterSidebarItems, matchesFilter, type SidebarItem } from '../sidebar-tree';

interface FakeDomEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented: boolean;
  button: number;
  buttons: number;
  pointerId: number;
  clientX: number;
  clientY: number;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  key: string;
  target: FakeNode | null;
  srcElement: FakeNode | null;
  currentTarget: FakeNode | null;
  preventDefault(): void;
  stopPropagation(): void;
}

type Listener = (ev: FakeDomEvent) => void;

class FakeStyle {
  private props = new Map<string, string>();
  [key: string]: unknown;
  setProperty(name: string, value: string): void {
    this.props.set(name, String(value));
    this[name] = String(value);
  }
  getPropertyValue(name: string): string {
    return this.props.get(name) ?? (typeof this[name] === 'string' ? (this[name] as string) : '');
  }
  removeProperty(name: string): void {
    this.props.delete(name);
    delete this[name];
  }
}

class FakeClassList {
  constructor(private readonly owner: FakeElement) {}
  private tokens(): string[] {
    return (this.owner.getAttribute('class') ?? '').split(/\s+/).filter(Boolean);
  }
  contains(cls: string): boolean {
    return this.tokens().includes(cls);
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
  dispatch(type: string, extra: Partial<FakeDomEvent> = {}): FakeDomEvent {
    let stopped = false;
    const ev: FakeDomEvent = {
      type,
      bubbles: extra.bubbles ?? true,
      cancelable: extra.cancelable ?? true,
      defaultPrevented: false,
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
      target: this,
      srcElement: this,
      currentTarget: this,
      preventDefault() {
        ev.defaultPrevented = true;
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
    this.data = val;
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  namespaceURI: string;
  style = new FakeStyle();
  classList = new FakeClassList(this);
  dataset: Record<string, string> = {};
  attrs = new Map<string, string>();
  disabled = false;
  checked = false;
  selected = false;
  defaultSelected = false;
  type = 'text';
  oninput: null = null;
  onchange: null = null;
  private _value = '';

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
    this.attrs.set('class', String(v));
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
  setAttribute(name: string, val: string): void {
    this.attrs.set(name, String(val));
    if (name === 'disabled') this.disabled = true;
    if (name === 'value') this._value = String(val);
    if (name === 'type') this.type = String(val);
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === 'disabled') this.disabled = false;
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
    return { x: 0, y: 0, left: 0, top: 0, right: 900, bottom: 600, width: 900, height: 600, toJSON: () => ({}) };
  }
  getScreenCTM() {
    return null;
  }
  querySelector(selector: string): FakeElement | null {
    const attrValMatch = /^\[([\w-]+)="([^"]*)"\]$/.exec(selector);
    if (attrValMatch) {
      return this.queryAll((el) => el.getAttribute(attrValMatch[1]!) === attrValMatch[2]!)[0] ?? null;
    }
    const attrMatch = /^\[([\w-]+)\]$/.exec(selector);
    if (attrMatch) {
      return this.queryAll((el) => el.getAttribute(attrMatch[1]!) !== null)[0] ?? null;
    }
    const tag = selector.toLowerCase();
    return this.queryAll((el) => el.tagName.toLowerCase() === tag)[0] ?? null;
  }
  setPointerCapture(): void {}
  releasePointerCapture(): void {}
  closest(tag: string): FakeElement | null {
    const want = tag.toLowerCase();
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
    for (let cur: FakeElement | null = this; cur; cur = cur.parentElement) {
      if (cur.tagName.toLowerCase() === want) return cur;
    }
    return null;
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
  for (const k of [
    'window',
    'document',
    'localStorage',
    'HTMLElement',
    'HTMLInputElement',
    'HTMLTextAreaElement',
    'HTMLSelectElement',
    'Element',
    'Node',
    'SVGElement',
    'HTMLIFrameElement',
    'IS_REACT_ACT_ENVIRONMENT',
  ]) {
    if (!savedGlobals.has(k)) savedGlobals.set(k, g[k]);
  }
  const win = doc.defaultView;
  win.localStorage = storage;
  win.HTMLInputElement = FakeElement;
  win.HTMLTextAreaElement = FakeElement;
  win.HTMLSelectElement = FakeElement;
  win.confirm = () => true;
  win.alert = () => {};
  win.requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0);
  win.cancelAnimationFrame = (id: ReturnType<typeof setTimeout>) => clearTimeout(id);

  g.window = win;
  g.document = doc;
  g.localStorage = storage;
  g.HTMLElement = FakeElement;
  g.HTMLInputElement = FakeElement;
  g.HTMLTextAreaElement = FakeElement;
  g.HTMLSelectElement = FakeElement;
  g.Element = FakeElement;
  g.Node = FakeNode;
  g.SVGElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  return { doc, container };
}

function setInputValue(input: FakeElement, next: string): void {
  Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(input, next);
  input.dispatch('input', { bubbles: true });
}

function sidebarFilterInput(container: FakeElement): FakeElement {
  const filterWrap = container.queryAll((el) => el.classList.contains('sidebar-filter'))[0];
  expect(filterWrap, 'Expected .sidebar-filter').toBeDefined();
  const input = filterWrap!.queryAll((el) => el.tagName === 'INPUT')[0];
  expect(input, 'Expected sidebar filter input').toBeDefined();
  return input!;
}

function sidebarItemRowsText(container: FakeElement): string[] {
  const list = container.queryAll((el) => el.classList.contains('sidebar-list'))[0];
  expect(list, 'Expected .sidebar-list').toBeDefined();
  return list!.queryAll((el) => el.classList.contains('sidebar-item')).map((el) => el.textContent);
}

afterEach(async () => {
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
  vi.restoreAllMocks();
});

describe('filterSidebarItems and matchesFilter', () => {
  const nestedItems: SidebarItem[] = [
    {
      id: 'dc-layout',
      name: 'New DC layout',
      path: [],
      badge: '1 racks',
      children: [
        { id: 'colo\u0000dc-layout\u0000colo-1', matchId: '', name: 'C01', path: [], keywords: '', badge: '0 racks' },
        {
          id: 'colo\u0000dc-layout\u0000colo-2',
          matchId: '',
          name: 'C02',
          path: [],
          keywords: 'Row 1 C02-Row1-01',
          badge: '1 racks',
        },
        { id: 'colo\u0000dc-layout\u0000colo-3', matchId: '', name: 'C03', path: [], keywords: '', badge: '0 racks' },
        { id: 'colo\u0000dc-layout\u0000colo-4', matchId: '', name: 'C04', path: [], keywords: '', badge: '0 racks' },
      ],
    },
    {
      id: 'switch-64x800g-osfp',
      name: '64x800G OSFP Switch (2PSU)',
      path: ['Switch'],
      keywords: 'switch',
      children: [
        {
          id: 'item:switch-64x800g-osfp--generic',
          matchId: '',
          name: 'Generic 64x800G OSFP Switch (2PSU)',
          path: ['Switch'],
          badge: 'generic',
          keywords: 'Generic 64x800G OSFP Switch (2PSU)',
        },
        {
          id: 'item:switch-64x800g-osfp-item',
          matchId: '',
          name: 'Acme ASW-800',
          path: ['Switch'],
          keywords: 'Acme ASW-800',
        },
        {
          id: 'item:switch-64x800g-osfp-item-2',
          matchId: '',
          name: 'Beta BSW-800',
          path: ['Switch'],
          keywords: 'Beta BSW-800',
        },
      ],
    },
  ];

  it('preserves all children when the parent item matches itself and narrows children when only sub-items match', () => {
    // Parent matches itself -> all children preserved, not marked narrowed
    const parentDc = filterSidebarItems(nestedItems, 'New DC layout');
    expect(parentDc.hasFilter).toBe(true);
    expect([...parentDc.narrowedIds]).toEqual([]);
    expect(parentDc.items.map((i) => i.id)).toEqual(['dc-layout']);
    expect(parentDc.items[0]!.children?.map((c) => c.name)).toEqual(['C01', 'C02', 'C03', 'C04']);

    const parentSw = filterSidebarItems(nestedItems, '64x800G');
    expect([...parentSw.narrowedIds]).toEqual([]);
    expect(parentSw.items[0]!.children?.map((c) => c.name)).toEqual([
      'Generic 64x800G OSFP Switch (2PSU)',
      'Acme ASW-800',
      'Beta BSW-800',
    ]);

    // Child-only and parent+child queries -> narrows children to matching sub-item(s) and marks parent narrowed
    for (const q of ['C02', 'C02-Row1-01', 'Row 1', 'New DC C02']) {
      const res = filterSidebarItems(nestedItems, q);
      expect([...res.narrowedIds], q).toEqual(['dc-layout']);
      expect(res.items.map((i) => i.id), q).toEqual(['dc-layout']);
      expect(res.items[0]!.children?.map((c) => c.name), q).toEqual(['C02']);
      expect(matchesFilter(nestedItems[0]!, q), q).toBe(true);
    }

    for (const q of ['BSW-800', 'Beta', '64x800G BSW-800', 'Switch Beta']) {
      const res = filterSidebarItems(nestedItems, q);
      expect([...res.narrowedIds], q).toEqual(['switch-64x800g-osfp']);
      expect(res.items.map((i) => i.id), q).toEqual(['switch-64x800g-osfp']);
      expect(res.items[0]!.children?.map((c) => c.name), q).toEqual(['Beta BSW-800']);
      expect(matchesFilter(nestedItems[1]!, q), q).toBe(true);
    }

    // Cross-child multi-term queries and internal key prefixes do not falsely match
    for (const q of ['C01 C04', 'Acme Beta', 'ASW-800 BSW-800', 'colo-1', 'item:']) {
      const res = filterSidebarItems(nestedItems, q);
      expect(res.items, q).toEqual([]);
      expect(matchesFilter(nestedItems[0]!, q), q).toBe(false);
      expect(matchesFilter(nestedItems[1]!, q), q).toBe(false);
    }
  });
});

describe('Module sidebars narrow nested sub-items and reject cross-child multi-term queries', () => {
  it('narrows DC Layout colo sub-items by colo name, row name, rack label, and DC+colo terms while rejecting C01 C04', async () => {
    const { container } = installFakeDom();
    const [{ createRoot }, { useAppStore }, { LayoutModule }] = await Promise.all([
      import('react-dom/client'),
      import('../../state/store'),
      import('../../features/layout/layout-module'),
    ]);
    resetStoreFn = () => useAppStore.getState().setProject(emptyProject());

    const rackDesign = newDesign('new-rack-design', 'New rack design', SHIPPED_CATALOG.racks[0]!.id, 'NRD');
    const lib = new Library(SHIPPED_CATALOG, emptyProject());
    const designs = (id: string) => (id === rackDesign.id ? rackDesign : undefined);

    let dc = newLayout('dc-layout', 'New DC layout');
    dc = addColo(dc).layout; // C02
    dc = addColo(dc).layout; // C03
    dc = addColo(dc).layout; // C04
    const c02 = dc.colos.find((c) => c.name === 'C02')!;
    const row1 = newRow('row-1', 'Row 1');
    dc = updateColo(dc, c02.id, (c) => ({ ...c, rows: [row1], sequence: [row1.id] }));
    dc = assignTiles(lib, designs, dc, [{ rowId: row1.id, tile: 0 }], rackDesign.id).layout;
    expect(dc.assignments.map((a) => a.label)).toEqual(['C02-Row1-01']);

    useAppStore.getState().setProject({
      ...emptyProject(),
      rackDesigns: [rackDesign],
      layouts: [dc],
    });
    useAppStore.getState().select('layout', dc.id);

    activeRoot = createRoot(container as unknown as Element);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await act(async () => {
      activeRoot!.render(<LayoutModule />);
    });

    // Unfiltered: parent DC layout + all 4 colos are shown
    expect(sidebarItemRowsText(container)).toEqual([
      '▾New DC layout1 racks',
      'C010 racks',
      'C021 racks',
      'C030 racks',
      'C040 racks',
    ]);

    const filterInput = sidebarFilterInput(container);

    // Child-specific queries narrow sub-items to C02 only
    for (const q of ['C02-Row1-01', 'C02', 'Row 1', 'New DC C02']) {
      await act(async () => {
        setInputValue(filterInput, q);
      });
      expect(sidebarItemRowsText(container), q).toEqual(['▾New DC layout1 racks', 'C021 racks']);
    }

    // Even if user clicked Collapse all first, filtering by C02 still auto-expands New DC layout to reveal C02
    await act(async () => {
      setInputValue(filterInput, '');
    });
    const collapseAll = container.queryAll(
      (el) => el.tagName === 'BUTTON' && el.getAttribute('aria-label') === 'Collapse all',
    )[0]!;
    await act(async () => {
      collapseAll.dispatch('click');
    });
    expect(sidebarItemRowsText(container)).toEqual(['▸New DC layout1 racks']);

    await act(async () => {
      setInputValue(filterInput, 'C02-Row1-01');
    });
    expect(sidebarItemRowsText(container)).toEqual(['▾New DC layout1 racks', 'C021 racks']);

    // Parent-matching query shows parent and expanding it reveals all 4 colos
    await act(async () => {
      setInputValue(filterInput, 'New DC layout');
    });
    expect(sidebarItemRowsText(container)).toEqual(['▸New DC layout1 racks']);
    const caret = container.queryAll((el) => el.classList.contains('caret'))[0]!;
    await act(async () => {
      caret.dispatch('click');
    });
    expect(sidebarItemRowsText(container)).toEqual([
      '▾New DC layout1 racks',
      'C010 racks',
      'C021 racks',
      'C030 racks',
      'C040 racks',
    ]);

    // Cross-child query C01 C04 does not match
    await act(async () => {
      setInputValue(filterInput, 'C01 C04');
    });
    expect(sidebarItemRowsText(container)).toEqual([]);
    expect(container.textContent).toContain('No matches.');
    expect(errSpy).not.toHaveBeenCalled();
  });

  it('narrows vendor SKU sub-items and rejects cross-child queries across Devices, Optics & Cables, and Racks', async () => {
    const { container } = installFakeDom();
    const [
      { createRoot },
      { useAppStore },
      { DevicesModule },
      { OpticsModule },
      { RacksModule },
    ] = await Promise.all([
      import('react-dom/client'),
      import('../../state/store'),
      import('../../features/devices/devices-module'),
      import('../../features/optics/optics-module'),
      import('../../features/racks/racks-module'),
    ]);
    resetStoreFn = () => useAppStore.getState().setProject(emptyProject());

    const sw = CATALOG_DEVICE_FIXTURES.find((d) => d.name === '64x800G OSFP Switch (2PSU)') ?? CATALOG_DEVICE_FIXTURES[0]!;
    const optic = SHIPPED_CATALOG.optics[0]!;
    const cable = SHIPPED_CATALOG.cableMedia[0]!;
    const rack = SHIPPED_CATALOG.racks[0]!;

    useAppStore.getState().setProject({
      ...emptyProject(),
      devices: [structuredClone(sw)],
      variants: [
        {
          id: `${sw.id}-item`,
          name: 'Acme ASW-800',
          target: 'device',
          itemId: sw.id,
          vendor: 'Acme',
          model: 'ASW-800',
          properties: {},
        },
        {
          id: `${sw.id}-item-2`,
          name: 'Beta BSW-800',
          target: 'device',
          itemId: sw.id,
          vendor: 'Beta',
          model: 'BSW-800',
          properties: {},
        },
        {
          id: `${optic.id}-item`,
          name: 'VendorA OPT-100',
          target: 'optic',
          itemId: optic.id,
          vendor: 'VendorA',
          model: 'OPT-100',
          properties: {},
        },
        {
          id: `${optic.id}-item-2`,
          name: 'VendorB OPT-200',
          target: 'optic',
          itemId: optic.id,
          vendor: 'VendorB',
          model: 'OPT-200',
          properties: {},
        },
        {
          id: `${cable.id}-item`,
          name: 'VendorA CAB-100',
          target: 'cable',
          itemId: cable.id,
          vendor: 'VendorA',
          model: 'CAB-100',
          properties: {},
        },
        {
          id: `${cable.id}-item-2`,
          name: 'VendorB CAB-200',
          target: 'cable',
          itemId: cable.id,
          vendor: 'VendorB',
          model: 'CAB-200',
          properties: {},
        },
        {
          id: `${rack.id}-item`,
          name: 'VendorA RK-100',
          target: 'rack',
          itemId: rack.id,
          vendor: 'VendorA',
          model: 'RK-100',
          properties: {},
        },
        {
          id: `${rack.id}-item-2`,
          name: 'VendorB RK-200',
          target: 'rack',
          itemId: rack.id,
          vendor: 'VendorB',
          model: 'RK-200',
          properties: {},
        },
      ],
    });
    useAppStore.getState().select('devices', sw.id);

    activeRoot = createRoot(container as unknown as Element);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    // 1. DevicesModule
    await act(async () => {
      activeRoot!.render(<DevicesModule />);
    });
    let filterInput = sidebarFilterInput(container);

    for (const q of ['BSW-800', `${sw.name.split(' ')[0]} BSW-800`]) {
      await act(async () => {
        setInputValue(filterInput, q);
      });
      expect(sidebarItemRowsText(container), q).toEqual([`▾${sw.name}2RU`, 'Beta BSW-800']);
    }

    // Parent-matching query shows parent item and expanding it displays Generic + Acme + Beta
    await act(async () => {
      setInputValue(filterInput, sw.name);
    });
    expect(sidebarItemRowsText(container)).toEqual([`▸${sw.name}2RU`]);
    const swCaret = container
      .queryAll((el) => el.classList.contains('sidebar-item'))[0]!
      .queryAll((el) => el.classList.contains('caret'))[0]!;
    await act(async () => {
      swCaret.dispatch('click');
    });
    expect(sidebarItemRowsText(container)).toEqual([
      `▾${sw.name}2RU`,
      `Generic ${sw.name}generic`,
      'Acme ASW-800',
      'Beta BSW-800',
    ]);

    // Cross-child query Acme Beta shows No matches.
    await act(async () => {
      setInputValue(filterInput, 'Acme Beta');
    });
    expect(sidebarItemRowsText(container)).toEqual([]);
    expect(container.textContent).toContain('No matches.');

    // 2. OpticsModule (both optic and cable SKU sub-items)
    await act(async () => {
      activeRoot!.render(<OpticsModule />);
    });
    filterInput = sidebarFilterInput(container);

    await act(async () => {
      setInputValue(filterInput, 'OPT-200');
    });
    expect(
      container
        .queryAll((el) => el.classList.contains('sidebar-subitem'))
        .map((el) => el.textContent),
    ).toEqual(['VendorB OPT-200']);

    await act(async () => {
      setInputValue(filterInput, 'CAB-200');
    });
    expect(
      container
        .queryAll((el) => el.classList.contains('sidebar-subitem'))
        .map((el) => el.textContent),
    ).toEqual(['VendorB CAB-200']);

    await act(async () => {
      setInputValue(filterInput, 'VendorA VendorB');
    });
    expect(sidebarItemRowsText(container)).toEqual([]);
    expect(container.textContent).toContain('No matches.');

    // 3. RacksModule
    await act(async () => {
      activeRoot!.render(<RacksModule />);
    });
    filterInput = sidebarFilterInput(container);

    await act(async () => {
      setInputValue(filterInput, 'RK-200');
    });
    expect(
      container
        .queryAll((el) => el.classList.contains('sidebar-subitem'))
        .map((el) => el.textContent),
    ).toEqual(['VendorB RK-200']);

    await act(async () => {
      setInputValue(filterInput, 'VendorA VendorB');
    });
    expect(sidebarItemRowsText(container)).toEqual([]);
    expect(container.textContent).toContain('No matches.');
    expect(errSpy).not.toHaveBeenCalled();
  });
});
