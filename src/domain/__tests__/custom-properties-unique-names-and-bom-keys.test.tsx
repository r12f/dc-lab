import { act } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as downloadMod from '../../io/download';
import { bomColumnReactKeys, bomColumns, isBuiltinBomColumn, SI_HEADER } from '../bom/columns';
import { bomToCsv, bomTreeToCsv } from '../bom/csv';
import { buildRackBom } from '../bom/rack-bom';
import { buildRackBomTree } from '../bom/rack-bom-tree';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { genericVariantId } from '../items/types';
import { assignTiles } from '../layout/assign';
import { newLayout } from '../layout/factory';
import { addRowAfter } from '../layout/insert';
import { Library } from '../library/library';
import { parseOpenedFile } from '../project/serializer';
import { type Project } from '../project/types';
import { newPropertyDef, nextPropertyName } from '../properties/properties';
import type { PropertyDef } from '../properties/types';
import { deviceBomToCsv, estimateTopoBom, topoBomColumns, unifiedTopoBomToCsv } from '../topo/bom';
import { parseVirtual } from '../topo/virtual';
import { SHIPPED_CATALOG, emptyProjectWithTestDevices, CATALOG_DEVICE_FIXTURES } from './catalog-fixture';

class FakeIFrameElement {}

interface FakeDomEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented: boolean;
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  target: FakeNode;
  srcElement: FakeNode;
  currentTarget: FakeNode | null;
  preventDefault(): void;
  stopPropagation(): void;
}

type Listener = (ev: FakeDomEvent) => void;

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
    return this.props.get(name) ?? '';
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
  contains(token: string): boolean {
    return this.set.has(token);
  }
}

class FakeNode {
  readonly nodeType: number;
  readonly nodeName: string;
  ownerDocument: FakeDocument;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  private listeners = new Map<string, { fn: Listener; capture: boolean }[]>();

  constructor(nodeType: number, nodeName: string, ownerDocument: FakeDocument) {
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

  set textContent(v: string) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = v ? [new FakeText(String(v), this.ownerDocument)] : [];
    for (const c of this.childNodes) c.parentNode = this;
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

  contains(other: FakeNode | null): boolean {
    let cur: FakeNode | null = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  addEventListener(type: string, fn: Listener, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, capture });
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, fn: Listener, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(
      type,
      list.filter((l) => !(l.fn === fn && l.capture === capture)),
    );
  }

  dispatch(type: string, extra?: Partial<FakeDomEvent>): FakeDomEvent {
    const path: FakeNode[] = [];
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
    let cur: FakeNode | null = this;
    while (cur) {
      path.push(cur);
      cur = cur.parentNode;
    }
    let stopped = false;
    const ev: FakeDomEvent = {
      type,
      bubbles: true,
      cancelable: true,
      defaultPrevented: false,
      key: extra?.key ?? '',
      ctrlKey: Boolean(extra?.ctrlKey),
      metaKey: Boolean(extra?.metaKey),
      shiftKey: Boolean(extra?.shiftKey),
      altKey: Boolean(extra?.altKey),
      target: this,
      srcElement: this,
      currentTarget: null,
      preventDefault() {
        ev.defaultPrevented = true;
      },
      stopPropagation() {
        stopped = true;
      },
    };
    for (let i = path.length - 1; i >= 0 && !stopped; i--) {
      const node = path[i]!;
      ev.currentTarget = node;
      for (const l of [...(node.listeners.get(type) ?? [])]) {
        if (l.capture) l.fn(ev);
        if (stopped) break;
      }
    }
    if (ev.bubbles) {
      for (let i = 0; i < path.length && !stopped; i++) {
        const node = path[i]!;
        ev.currentTarget = node;
        for (const l of [...(node.listeners.get(type) ?? [])]) {
          if (!l.capture) l.fn(ev);
          if (stopped) break;
        }
      }
    }
    return ev;
  }
}

class FakeText extends FakeNode {
  data: string;
  constructor(data: string, ownerDocument: FakeDocument) {
    super(3, '#text', ownerDocument);
    this.data = data;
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

class FakeElement extends FakeNode {
  readonly tagName: string;
  readonly namespaceURI: string;
  readonly style = new FakeStyle();
  readonly classList = new FakeClassList();
  readonly dataset: Record<string, string> = {};
  private attrs = new Map<string, string>();
  private _value = '';
  private _checked = false;
  private _selected = false;
  disabled = false;
  type = 'text';
  oninput: unknown = null;
  onchange: unknown = null;
  onclick: unknown = null;

  constructor(tagName: string, ownerDocument: FakeDocument, ns = 'http://www.w3.org/1999/xhtml') {
    const upper = ns === 'http://www.w3.org/1999/xhtml' ? tagName.toUpperCase() : tagName;
    super(1, upper, ownerDocument);
    this.tagName = upper;
    this.namespaceURI = ns;
  }

  get className(): string {
    return this.attrs.get('class') ?? '';
  }
  set className(v: string) {
    this.setAttribute('class', v);
  }

  get id(): string {
    return this.attrs.get('id') ?? '';
  }
  set id(v: string) {
    this.setAttribute('id', v);
  }

  get attributes(): { name: string; value: string }[] {
    return [...this.attrs.entries()].map(([name, value]) => ({ name, value }));
  }

  getAttributeNames(): string[] {
    return [...this.attrs.keys()];
  }

  get options(): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (n: FakeNode) => {
      for (const c of n.childNodes) {
        if (c instanceof FakeElement && c.tagName === 'OPTION') out.push(c);
        else walk(c);
      }
    };
    walk(this);
    return out;
  }

  get selected(): boolean {
    return this._selected;
  }
  set selected(v: boolean) {
    const next = Boolean(v);
    if (next && this.tagName === 'OPTION') {
      let cur = this.parentNode;
      while (cur && !(cur instanceof FakeElement && cur.tagName === 'SELECT')) cur = cur.parentNode;
      if (cur instanceof FakeElement) {
        for (const opt of cur.options) {
          if (opt !== this) opt._selected = false;
        }
      }
    }
    this._selected = next;
  }

  get value(): string {
    if (this.tagName === 'SELECT') {
      const sel = this.options.find((o) => o.selected) ?? this.options[0];
      return sel ? (sel.getAttribute('value') ?? sel.textContent) : '';
    }
    return this._value;
  }
  set value(v: string) {
    const str = String(v ?? '');
    if (this.tagName === 'SELECT') {
      for (const o of this.options) {
        o._selected = (o.getAttribute('value') ?? o.textContent) === str;
      }
      return;
    }
    this._value = str;
  }

  get defaultValue(): string {
    return this._value;
  }
  set defaultValue(v: string) {
    this._value = String(v ?? '');
  }

  get checked(): boolean {
    return this._checked;
  }
  set checked(v: boolean) {
    this._checked = Boolean(v);
  }

  get defaultChecked(): boolean {
    return this._checked;
  }
  set defaultChecked(v: boolean) {
    this._checked = Boolean(v);
  }

  setAttribute(name: string, value: string): void {
    const str = String(value);
    this.attrs.set(name, str);
    if (name === 'class') this.classList.syncFrom(str);
    if (name === 'type') this.type = str;
    if (name === 'value' && this.tagName !== 'OPTION') this._value = str;
    if (name === 'disabled') this.disabled = true;
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === 'class') this.classList.syncFrom('');
    if (name === 'disabled') this.disabled = false;
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  focus(): void {
    this.ownerDocument.activeElement = this;
  }

  blur(): void {
    if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body;
  }

  getScreenCTM(): null {
    return null;
  }

  getBoundingClientRect() {
    return { x: 0, y: 0, left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 };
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

  closest(selector: string): FakeElement | null {
    const tags = selector
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
    let cur: FakeNode | null = this;
    while (cur) {
      if (cur instanceof FakeElement && tags.includes(cur.tagName)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
}

class FakeDocument extends FakeNode {
  readonly documentElement: FakeElement;
  readonly body: FakeElement;
  activeElement: FakeElement;
  defaultView: Record<string, unknown>;
  oninput: unknown = null;

  constructor() {
    super(9, '#document', null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.body);
    this.activeElement = this.body;
    const winListeners = new Map<string, Listener[]>();
    this.defaultView = {
      document: this,
      HTMLIFrameElement: FakeIFrameElement,
      HTMLElement: FakeElement,
      Element: FakeElement,
      Node: FakeNode,
      confirm: () => true,
      alert: () => undefined,
      addEventListener: (type: string, fn: Listener) => {
        const list = winListeners.get(type) ?? [];
        list.push(fn);
        winListeners.set(type, list);
      },
      removeEventListener: (type: string, fn: Listener) => {
        const list = winListeners.get(type);
        if (list) winListeners.set(type, list.filter((x) => x !== fn));
      },
    };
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

const savedGlobals = new Map<string, unknown>();
let activeRoot: Root | null = null;
let resetStoreFn: (() => void) | null = null;

function installFakeDom() {
  const doc = new FakeDocument();
  const win = doc.defaultView;
  const storeMap = new Map<string, string>();
  const storage = {
    getItem: (k: string) => storeMap.get(k) ?? null,
    setItem: (k: string, v: string) => {
      storeMap.set(k, String(v));
    },
    removeItem: (k: string) => {
      storeMap.delete(k);
    },
    clear: () => {
      storeMap.clear();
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
    'SVGElement',
    'HTMLIFrameElement',
    'Element',
    'Node',
    'IS_REACT_ACT_ENVIRONMENT',
    'confirm',
    'alert',
  ]) {
    if (!savedGlobals.has(k)) savedGlobals.set(k, g[k]);
  }
  win.localStorage = storage;
  win.HTMLInputElement = FakeElement;
  win.HTMLTextAreaElement = FakeElement;
  win.HTMLSelectElement = FakeElement;
  g.document = doc;
  g.window = win;
  g.localStorage = storage;
  g.HTMLElement = FakeElement;
  g.HTMLInputElement = FakeElement;
  g.HTMLTextAreaElement = FakeElement;
  g.HTMLSelectElement = FakeElement;
  g.SVGElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.Element = FakeElement;
  g.Node = FakeNode;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  g.confirm = () => true;
  g.alert = () => undefined;
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  return { container, doc };
}

function setInputValue(input: FakeElement, next: string) {
  Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(input, next);
  input.dispatch('input');
}

function setCheckbox(cb: FakeElement, next: boolean) {
  Object.getOwnPropertyDescriptor(FakeElement.prototype, 'checked')!.set!.call(cb, next);
  cb.dispatch('click');
}

afterEach(async () => {
  if (activeRoot) {
    await act(async () => {
      activeRoot?.unmount();
    });
    activeRoot = null;
  }
  await new Promise((r) => setTimeout(r, 0));
  vi.restoreAllMocks();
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

describe('Custom properties non-colliding Property N names and unique BOM column React keys', () => {
  it('allocates nextPropertyName without colliding across deletions, renames, whitespace, or case differences and deduplicates bomColumnReactKeys', () => {
    expect(nextPropertyName([])).toBe('Property 1');
    expect(nextPropertyName([{ name: 'Property 1' }])).toBe('Property 2');
    expect(nextPropertyName([{ name: 'Property 2' }])).toBe('Property 3');
    expect(nextPropertyName([{ name: '  property 2  ' }, { name: 'Property 3' }])).toBe('Property 4');
    expect(nextPropertyName([{ name: 'Zone' }])).toBe('Property 2');

    expect(
      bomColumnReactKeys([
        { key: 'item', header: 'Item' },
        { key: 'prop:a', header: 'Property 2' },
        { key: 'prop:b', header: 'Property 2' },
        { key: 'prop:a', header: 'Property 2' },
        { header: 'Custom' },
        { header: 'Custom' },
      ]),
    ).toEqual(['item', 'prop:a', 'prop:b', 'prop:a#2', 'col:Custom', 'col:Custom#2']);

    expect(isBuiltinBomColumn({ key: 'qty', header: 'Qty' }, 'qty', 'Qty')).toBe(true);
    expect(isBuiltinBomColumn({ key: 'prop:p1', header: 'Qty' }, 'qty', 'Qty')).toBe(false);
    expect(isBuiltinBomColumn({ header: 'Qty' }, 'qty', 'Qty')).toBe(true);
  });

  it('assigns non-colliding Property N names in racks.right.custom-properties after deleting or renaming an earlier Property N and exports distinct BOM columns', async () => {
    const { container } = installFakeDom();
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const [{ createRoot }, { useAppStore }, { RacksModule }, { DesignerModule }] = await Promise.all([
      import('react-dom/client'),
      import('../../state/store'),
      import('../../features/racks/racks-module'),
      import('../../features/designer/designer-module'),
    ]);
    resetStoreFn = () => {
      useAppStore.setState({
        project: emptyProjectWithTestDevices(),
        past: [],
        future: [],
        tab: 'racks',
        selected: { devices: undefined, racks: undefined, optics: undefined, designer: undefined, layout: undefined, topo: undefined },
      });
    };

    const downloads: { filename: string; text: string }[] = [];
    vi.spyOn(downloadMod, 'downloadText').mockImplementation((filename, text) => {
      downloads.push({ filename, text });
    });

    useAppStore.getState().setTab('racks');
    useAppStore.getState().select('racks', 'network-42ru-600');

    activeRoot = createRoot(container as unknown as Element);
    act(() => {
      activeRoot!.render(<RacksModule />);
    });

    const findButton = (label: string, scope?: FakeElement) =>
      (scope ?? container).queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === label)[0];

    const findFieldInputs = (labelText: string, scope?: FakeElement) => {
      const hits: FakeElement[] = [];
      const labels = (scope ?? container).queryAll((el) => el.tagName === 'LABEL');
      for (const lbl of labels) {
        const span = lbl.queryAll((el) => el.tagName === 'SPAN')[0];
        if (span?.textContent.trim() === labelText) {
          const ctrl = lbl.queryAll((el) => el.tagName === 'INPUT' || el.tagName === 'SELECT')[0];
          if (ctrl) hits.push(ctrl);
        }
      }
      return hits;
    };

    // Click '+ Property' twice -> Property 1, Property 2
    act(() => {
      findButton('+ Property')!.dispatch('click');
    });
    act(() => {
      findButton('+ Property')!.dispatch('click');
    });
    expect(useAppStore.getState().project.propertyDefs.map((d) => d.name)).toEqual(['Property 1', 'Property 2']);

    // Delete Property 1, then click '+ Property' once more -> Property 2, Property 3 (NOT duplicate Property 2)
    act(() => {
      const firstCard = container.queryAll((el) => el.classList.contains('subcard'))[0]!;
      findButton('Delete property', firstCard)!.dispatch('click');
    });
    act(() => {
      findButton('+ Property')!.dispatch('click');
    });
    expect(useAppStore.getState().project.propertyDefs.map((d) => d.name)).toEqual(['Property 2', 'Property 3']);
    expect(useAppStore.getState().project.propertyDefs.map((d) => d.id)).toEqual(['property-2', 'property-3']);

    // Also verify renaming an existing property to 'Property 4' and clicking '+ Property' skips 'Property 4' -> 'Property 5', then remove it
    act(() => {
      const secondCard = container.queryAll((el) => el.classList.contains('subcard'))[1]!;
      setInputValue(findFieldInputs('Name', secondCard)[0]!, 'Property 4');
    });
    act(() => {
      findButton('+ Property')!.dispatch('click');
    });
    expect(useAppStore.getState().project.propertyDefs.map((d) => d.name)).toEqual([
      'Property 2',
      'Property 4',
      'Property 3',
    ]);
    act(() => {
      findButton('+ Property')!.dispatch('click');
    });
    expect(useAppStore.getState().project.propertyDefs.map((d) => d.name)).toEqual([
      'Property 2',
      'Property 4',
      'Property 3',
      'Property 5',
    ]);
    // Clean back to Property 2 and Property 3 for the BOM step
    act(() => {
      const subcards = container.queryAll((el) => el.classList.contains('subcard'));
      findButton('Delete property', subcards[3]!)!.dispatch('click');
    });
    act(() => {
      const subcards = container.queryAll((el) => el.classList.contains('subcard'));
      findButton('Delete property', subcards[1]!)!.dispatch('click');
    });
    expect(useAppStore.getState().project.propertyDefs.map((d) => d.name)).toEqual(['Property 2', 'Property 3']);

    // Check 'Show in BOM' on both property definitions and click 'Done'
    const cards = container.queryAll((el) => el.classList.contains('subcard'));
    expect(cards).toHaveLength(2);
    for (const card of cards) {
      const bomCb = card
        .queryAll((el) => el.tagName === 'LABEL')
        .find((l) => l.textContent.trim() === 'Show in BOM')!
        .queryAll((el) => el.tagName === 'INPUT' && el.type === 'checkbox')[0]!;
      act(() => {
        setCheckbox(bomCb, true);
      });
    }
    act(() => {
      findButton('Done')!.dispatch('click');
    });

    // Enter Alpha and Beta into the two distinct fields
    const prop2Inputs = findFieldInputs('Property 2 · BOM');
    const prop3Inputs = findFieldInputs('Property 3 · BOM');
    expect(prop2Inputs).toHaveLength(1);
    expect(prop3Inputs).toHaveLength(1);
    act(() => {
      setInputValue(prop2Inputs[0]!, 'Alpha');
    });
    act(() => {
      setInputValue(prop3Inputs[0]!, 'Beta');
    });

    // Switch to Rack Designer, create a design on Network Rack 42RU, inspect BOM headers/rows/CSV and console errors
    act(() => {
      activeRoot!.render(<DesignerModule />);
    });
    act(() => {
      findButton('+ New')!.dispatch('click');
    });
    act(() => {
      findButton('Create')!.dispatch('click');
    });

    const bomTable = container.queryAll((el) => el.tagName === 'TABLE' && el.classList.contains('bom-tree'))[0]!;
    const headers = bomTable.queryAll((el) => el.tagName === 'TH').map((th) => th.textContent.trim());
    expect(headers).toEqual([
      'Item',
      'Category',
      'Vendor / Model (PN)',
      'Property 2',
      'Property 3',
      'Qty',
      'SI may adjust',
      'Total W',
    ]);

    act(() => {
      findButton('Export CSV', bomTable.parentNode as FakeElement)!.dispatch('click');
    });
    expect(downloads).toHaveLength(1);
    const csvLines = downloads[0]!.text.split(/\r?\n/);
    expect(csvLines[0]).toBe(
      'Level,Item,Category,Vendor / Model (PN),Property 2,Property 3,Qty,SI may adjust,Unit W,Total W,Notes',
    );
    expect(csvLines[2]).toBe('1,Network Rack 42RU,Network rack,Generic Network Rack 42RU,Alpha,Beta,1,,0,0,');
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it('renders designer.right.bom-metrics, layout.right.bom-metrics, topo.bottom.device-bom, and topo.bottom.link-bom without React duplicate-key errors or column hijacking even when custom property names collide with each other or built-in column headers', async () => {
    const { container } = installFakeDom();
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const [
      { createRoot },
      { useAppStore },
      { BomTable, bomColumnsToCsv },
      { RackSummaryPanel },
      { DcSummaryPanel },
      { TopoBomPane },
    ] = await Promise.all([
      import('react-dom/client'),
      import('../../state/store'),
      import('../../ui/bom-table'),
      import('../../features/designer/rack-summary-panel'),
      import('../../features/layout/dc-summary-panel'),
      import('../../features/topo/topo-bom'),
    ]);
    resetStoreFn = () => {
      useAppStore.setState({
        project: emptyProjectWithTestDevices(),
        past: [],
        future: [],
      });
    };

    // Custom properties that deliberately collide with each other ('Property 2' x 2) AND built-in headers ('Qty', 'SI may adjust', 'Vendor / Model (PN)', 'Total W')
    const collidingDefs: PropertyDef[] = [
      { ...newPropertyDef('prop-dup-a', 'Property 2', ['device', 'rack', 'optic', 'cable']), showInBom: true },
      { ...newPropertyDef('prop-dup-b', 'Property 2', ['device', 'rack', 'optic', 'cable']), showInBom: true },
      { ...newPropertyDef('prop-qty', 'Qty', ['device', 'rack', 'optic', 'cable']), showInBom: true },
      { ...newPropertyDef('prop-si', SI_HEADER, ['device', 'rack', 'optic', 'cable']), showInBom: true },
      { ...newPropertyDef('prop-pn', 'Vendor / Model (PN)', ['device', 'rack', 'optic', 'cable']), showInBom: true },
      { ...newPropertyDef('prop-tw', 'Total W', ['device', 'rack', 'optic', 'cable']), showInBom: true },
    ];

    const swId = 'switch-64x800g-osfp';
    const rackId = 'network-42ru-600';
    const cableId = SHIPPED_CATALOG.cableMedia.find(
      (c) =>
        c.ends.a.connector === 'OSFP' &&
        c.ends.a.count === 1 &&
        c.ends.b.connector === 'OSFP' &&
        c.ends.b.count === 1 &&
        (!c.speedGbps || c.speedGbps === 800),
    )!.id;
    const project: Project = {
      ...emptyProjectWithTestDevices('Collision Test'),
      propertyDefs: collidingDefs,
      builtinProperties: {
        [genericVariantId(rackId)]: {
          'prop-dup-a': 'Alpha',
          'prop-dup-b': 'Beta',
          'prop-qty': 'RackLot-7',
          'prop-si': 'Locked',
          'prop-pn': 'RackAlias',
          'prop-tw': 'Rated-A',
        },
        [genericVariantId(swId)]: {
          'prop-dup-a': 'SwA',
          'prop-dup-b': 'SwB',
          'prop-qty': 'Batch-9',
          'prop-si': 'NoChange',
          'prop-pn': 'SwAlias',
          'prop-tw': 'Tier-W',
        },
        [genericVariantId(cableId)]: {
          'prop-dup-a': 'CabA',
          'prop-dup-b': 'CabB',
          'prop-qty': 'Reel-3',
          'prop-si': 'FixedLen',
          'prop-pn': 'CabAlias',
          'prop-tw': 'Passive',
        },
      },
    };
    useAppStore.setState({ project });

    const lib = new Library(SHIPPED_CATALOG, project, project.hiddenBuiltins, project.builtinProperties, project.builtinProfiles);
    const design = newDesign('d1', 'Rack 1', rackId);
    design.placements.push(newPlacement('p1', swId, 'SW1', { kind: 'rack', position: 1, face: 'front' }));
    project.rackDesigns = [design];

    const designs = (id: string) => (id === design.id ? design : undefined);
    const rowAdded = addRowAfter(newLayout('lay-1', 'DC 1'));
    const rowId = rowAdded.layout.colos[0]!.rows[0]!.id;
    const layout = assignTiles(lib, designs, rowAdded.layout, [{ rowId, tile: 0 }], design.id).layout;
    project.layouts = [layout];

    const topoSrc = `schema: dc-lab/topology@1
name: t1
device_set_groups:
  leaf:
    role: tor
    count: 4
    device_type: ${swId}
    ports:
      down: osfp{1-2}
  peer:
    role: spine
    count: 2
    device_type: ${swId}
    ports:
      up: osfp{1-4}
topo:
  - name: fabric
    from: { group: leaf, ports: down }
    to: { group: peer, ports: up }
    pattern: { type: mesh, per_pair: 1 }
    cable: ${cableId}
`;
    const vTopo = parseVirtual(topoSrc);

    // 1. Verify topoBomColumns does NOT drop custom 'SI may adjust', overwrite custom 'Qty', or misplace 'Derivation' / 'Power/pcs'
    const tCols = topoBomColumns(collidingDefs);
    expect(tCols.map((c) => c.header)).toEqual([
      'Item',
      'Category',
      'Vendor / Model (PN)',
      'Property 2',
      'Property 2',
      'Qty',
      SI_HEADER,
      'Vendor / Model (PN)',
      'Total W',
      'Qty',
      'Derivation',
      'Power/pcs',
      'Total W',
    ]);

    const tBom = estimateTopoBom(lib, vTopo, {});
    const devCsvLines = deviceBomToCsv(tBom.lines, collidingDefs).split(/\r?\n/);
    expect(devCsvLines[1]).toContain(',SwA,SwB,Batch-9,NoChange,SwAlias,Tier-W,6,');
    expect(unifiedTopoBomToCsv(lib, tBom, collidingDefs)).toContain(',CabA,CabB,Reel-3,FixedLen,CabAlias,Passive,');
    expect(bomColumnsToCsv(tBom.lines, tCols)).toBe(deviceBomToCsv(tBom.lines, collidingDefs));

    // 2. Render RackSummaryPanel (designer.right.bom-metrics), flat BomTable, DcSummaryPanel (layout.right.bom-metrics), and TopoBomPane (topo.bottom.device-bom + topo.bottom.link-bom)
    const rackBom = buildRackBom(lib, design);

    activeRoot = createRoot(container as unknown as Element);
    act(() => {
      activeRoot!.render(
        <div>
          <div className="designer-summary">
            <RackSummaryPanel lib={lib} design={design} onPick={() => {}} onSiAdjustable={() => {}} />
          </div>
          <div className="flat-bom">
            <BomTable lines={rackBom} filename="flat" itemsOf={(id) => lib.variants.of(id)} onPick={() => {}} />
          </div>
          <div className="dc-summary">
            <DcSummaryPanel lib={lib} designs={designs} layout={layout} />
          </div>
          <div className="topo-summary">
            <TopoBomPane lib={lib} topo={vTopo} settings={{}} onChange={() => {}} filename="t1" />
          </div>
        </div>,
      );
    });

    // Zero React duplicate-key console errors across all BOM tables!
    expect(consoleErrorSpy).not.toHaveBeenCalled();

    // Verify RackSummaryPanel BomTreeTable renders exactly ONE SKU <select> per item row (built-in Vendor / Model (PN)) and NO checkbox on custom 'SI may adjust'
    const designerWrap = container.queryAll((el) => el.classList.contains('designer-summary'))[0]!;
    const rackFrameRow = designerWrap
      .queryAll((el) => el.tagName === 'TR')
      .find((tr) => tr.textContent.includes('Rack frame'))!;
    expect(rackFrameRow.queryAll((el) => el.tagName === 'SELECT')).toHaveLength(1);
    expect(rackFrameRow.textContent).toContain('Alpha');
    expect(rackFrameRow.textContent).toContain('Beta');
    expect(rackFrameRow.textContent).toContain('RackLot-7');
    expect(rackFrameRow.textContent).toContain('Locked');
    expect(rackFrameRow.textContent).toContain('RackAlias');
    expect(rackFrameRow.textContent).toContain('Rated-A');

    // Verify flat BomTable also renders only ONE SKU <select> per item row
    const flatWrap = container.queryAll((el) => el.classList.contains('flat-bom'))[0]!;
    const flatRows = flatWrap.queryAll((el) => el.tagName === 'TBODY')[0]!.queryAll((el) => el.tagName === 'TR');
    for (const tr of flatRows) {
      expect(tr.queryAll((el) => el.tagName === 'SELECT')).toHaveLength(1);
    }

    // Verify Rack CSV and flat CSV keep all columns intact
    expect(bomTreeToCsv(buildRackBomTree(lib, design)!, collidingDefs)).toContain(
      ',Alpha,Beta,RackLot-7,Locked,RackAlias,Rated-A,1,,0,0,',
    );
    expect(bomToCsv(rackBom, collidingDefs)).toContain(',SwA,SwB,Batch-9,NoChange,SwAlias,Tier-W,1,');
    expect(bomColumns(collidingDefs).filter((c) => c.header === 'Property 2')).toHaveLength(2);

    // 3. Legacy standalone JSON with colliding humanized property IDs reconstructs unique names
    const legacyDeviceJson = JSON.stringify({
      schema: 'dc-lab/device@1',
      ...CATALOG_DEVICE_FIXTURES[0],
      id: 'custom-legacy-sw',
      properties: { 'property-1': 'One', property_1: 'Two' },
    });
    const opened = parseOpenedFile(legacyDeviceJson);
    expect(opened.project.propertyDefs.map((d) => d.name)).toEqual(['Property 1', 'Property 1 2']);
  });
});
