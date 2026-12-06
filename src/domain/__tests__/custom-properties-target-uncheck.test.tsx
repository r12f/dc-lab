import { act } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';
import * as downloadMod from '../../io/download';
import { projectFiles, setCanWriteBackOverride } from '../../io/gateway';
import { createProjectSlice, type ProjectSlice } from '../../state/project-slice';
import { bomToCsv } from '../bom/csv';
import { buildRackBom } from '../bom/rack-bom';
import { newDesign } from '../design/factory';
import { DEVICE_TEMPLATES } from '../device/templates';
import { genericVariantId, type ItemVariant } from '../items/types';
import { effectiveCatalogProperties } from '../items/variants';
import { Library } from '../library/library';
import { isActiveCable } from '../optics/cable-types';
import { CABLE_SCHEMA, OPTIC_SCHEMA } from '../optics/types';
import { parseOpenedFile, serializeCatalogItem, serializeDevice, serializeProject, serializeRack } from '../project/serializer';
import { PROJECT_SCHEMA, type Project } from '../project/types';
import { defsFor, newPropertyDef } from '../properties/properties';
import { RACK_SCHEMA } from '../rack/types';
import { parseYamlData } from '../yaml';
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
const origOpenFile = projectFiles.openFile;
const origPickSaveFolder = projectFiles.pickSaveFolder;
const origLastModified = projectFiles.lastModified;
const origWriteFolder = projectFiles.writeFolder;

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
  projectFiles.openFile = origOpenFile;
  projectFiles.pickSaveFolder = origPickSaveFolder;
  projectFiles.lastModified = origLastModified;
  projectFiles.writeFolder = origWriteFolder;
  setCanWriteBackOverride(undefined);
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

describe('Custom properties target unchecking: stored value cleanup, standalone JSON export, and Open non-resurrection', () => {
  it('clears stored values across Generic variants, vendor SKUs, racks, and builtinProperties for unchecked targets while preserving checked targets and atomic Undo/Redo', () => {
    const store = create<ProjectSlice>()((...a) => createProjectSlice(...a));

    const sw = { ...DEVICE_TEMPLATES.find((t) => t.id === 'switch')!.build('new-switch'), name: 'Fabric Switch' };
    const customRack = {
      ...structuredClone(SHIPPED_CATALOG.racks[0]!),
      id: 'new-rack',
      name: 'Liquid Rack',
      properties: { 'property-1': 'LegacyRackProp' },
    };
    const customOptic = { ...structuredClone(SHIPPED_CATALOG.optics[0]!), id: 'new-optic', name: '800G Optic' };
    const activeCable = SHIPPED_CATALOG.cableMedia.find((c) => isActiveCable(c.type)) ?? SHIPPED_CATALOG.cableMedia[0]!;
    const customCable = { ...structuredClone(activeCable), id: 'new-cable', name: '800G Active Cable' };

    store.getState().upsert('devices', sw);
    store.getState().upsert('racks', customRack);
    store.getState().upsert('optics', customOptic);
    store.getState().upsert('cableMedia', customCable);

    store.getState().upsertPropertyDef({
      ...newPropertyDef('property-1', 'Coolant Loop', ['device', 'rack', 'optic', 'cable']),
      showInBom: true,
    });

    const seedVariants: ItemVariant[] = [
      {
        id: genericVariantId('new-switch'),
        name: 'Generic Fabric Switch',
        target: 'device',
        itemId: 'new-switch',
        vendor: 'Generic',
        model: 'Fabric Switch',
        properties: { 'property-1': 'DevGeneric' },
      },
      {
        id: 'dev-sku-1',
        name: 'VendorA SW-1',
        target: 'device',
        itemId: 'new-switch',
        vendor: 'VendorA',
        model: 'SW-1',
        properties: { 'property-1': 'DevSku' },
      },
      {
        id: genericVariantId('new-rack'),
        name: 'Generic Liquid Rack',
        target: 'rack',
        itemId: 'new-rack',
        vendor: 'Generic',
        model: 'Liquid Rack',
        properties: { 'property-1': 'Primary' },
      },
      {
        id: 'rack-sku-1',
        name: 'VendorA RK-1',
        target: 'rack',
        itemId: 'new-rack',
        vendor: 'VendorA',
        model: 'RK-1',
        properties: { 'property-1': 'RackSku' },
      },
      {
        id: genericVariantId('new-optic'),
        name: 'Generic 800G Optic',
        target: 'optic',
        itemId: 'new-optic',
        vendor: 'Generic',
        model: '800G Optic',
        properties: { 'property-1': 'OpticGeneric' },
      },
      {
        id: 'optic-sku-1',
        name: 'VendorA OP-1',
        target: 'optic',
        itemId: 'new-optic',
        vendor: 'VendorA',
        model: 'OP-1',
        properties: { 'property-1': 'OpticSku' },
      },
      {
        id: genericVariantId('new-cable'),
        name: 'Generic 800G Active Cable',
        target: 'cable',
        itemId: 'new-cable',
        vendor: 'Generic',
        model: '800G Active Cable',
        properties: { 'property-1': 'CableGeneric' },
      },
      {
        id: 'cable-sku-1',
        name: 'VendorA CB-1',
        target: 'cable',
        itemId: 'new-cable',
        vendor: 'VendorA',
        model: 'CB-1',
        properties: { 'property-1': 'CableSku' },
      },
    ];
    for (const v of seedVariants) store.getState().upsert('variants', v);

    const builtinDevId = CATALOG_DEVICE_FIXTURES[0]!.id;
    const builtinRackId = SHIPPED_CATALOG.racks[0]!.id;
    const builtinOpticId = SHIPPED_CATALOG.optics[0]!.id;
    const builtinCableId = SHIPPED_CATALOG.cableMedia[0]!.id;

    store.getState().setBuiltinProperty(genericVariantId(builtinDevId), 'property-1', 'BuiltinDev');
    store.getState().setBuiltinProperty(genericVariantId(builtinRackId), 'property-1', 'BuiltinRack');
    store.getState().setBuiltinProperty(builtinRackId, 'property-1', 'LegacyBuiltinRack');
    store.getState().setBuiltinProperty(genericVariantId(builtinOpticId), 'property-1', 'BuiltinOptic');
    store.getState().setBuiltinProperty(genericVariantId(builtinCableId), 'property-1', 'BuiltinCable');

    // 1. Uncheck 'rack' (leaving 'device', 'optic', 'cable'):
    store.getState().upsertPropertyDef({
      ...newPropertyDef('property-1', 'Coolant Loop', ['device', 'optic', 'cable']),
      showInBom: true,
    });

    let p = store.getState().project;
    expect(p.racks.find((r) => r.id === 'new-rack')!.properties).toBeUndefined();
    expect(p.variants.find((v) => v.id === genericVariantId('new-rack'))!.properties).toEqual({});
    expect(p.variants.find((v) => v.id === 'rack-sku-1')!.properties).toEqual({});
    expect(p.builtinProperties[genericVariantId(builtinRackId)]).toBeUndefined();
    expect(p.builtinProperties[builtinRackId]).toBeUndefined();

    // Checked targets ('device', 'optic', 'cable') retain all values:
    expect(p.variants.find((v) => v.id === genericVariantId('new-switch'))!.properties).toEqual({ 'property-1': 'DevGeneric' });
    expect(p.variants.find((v) => v.id === 'dev-sku-1')!.properties).toEqual({ 'property-1': 'DevSku' });
    expect(p.variants.find((v) => v.id === genericVariantId('new-optic'))!.properties).toEqual({ 'property-1': 'OpticGeneric' });
    expect(p.variants.find((v) => v.id === 'optic-sku-1')!.properties).toEqual({ 'property-1': 'OpticSku' });
    expect(p.variants.find((v) => v.id === genericVariantId('new-cable'))!.properties).toEqual({ 'property-1': 'CableGeneric' });
    expect(p.variants.find((v) => v.id === 'cable-sku-1')!.properties).toEqual({ 'property-1': 'CableSku' });
    expect(p.builtinProperties[genericVariantId(builtinDevId)]).toEqual({ 'property-1': 'BuiltinDev' });
    expect(p.builtinProperties[genericVariantId(builtinOpticId)]).toEqual({ 'property-1': 'BuiltinOptic' });
    expect(p.builtinProperties[genericVariantId(builtinCableId)]).toEqual({ 'property-1': 'BuiltinCable' });

    // Single atomic Undo restores 'rack' in appliesTo AND restores the pruned rack values; Redo re-applies the prune:
    store.getState().undo();
    p = store.getState().project;
    expect(p.propertyDefs[0]!.appliesTo).toEqual(['device', 'rack', 'optic', 'cable']);
    expect(p.variants.find((v) => v.id === genericVariantId('new-rack'))!.properties).toEqual({ 'property-1': 'Primary' });
    expect(p.variants.find((v) => v.id === 'rack-sku-1')!.properties).toEqual({ 'property-1': 'RackSku' });
    expect(p.builtinProperties[genericVariantId(builtinRackId)]).toEqual({ 'property-1': 'BuiltinRack' });

    store.getState().redo();
    p = store.getState().project;
    expect(p.propertyDefs[0]!.appliesTo).toEqual(['device', 'optic', 'cable']);
    expect(p.variants.find((v) => v.id === genericVariantId('new-rack'))!.properties).toEqual({});
    expect(p.builtinProperties[genericVariantId(builtinRackId)]).toBeUndefined();

    // Re-checking 'rack' later does NOT resurrect cleared rack values:
    store.getState().upsertPropertyDef({
      ...newPropertyDef('property-1', 'Coolant Loop', ['device', 'rack', 'optic', 'cable']),
      showInBom: true,
    });
    p = store.getState().project;
    expect(p.variants.find((v) => v.id === genericVariantId('new-rack'))!.properties).toEqual({});
    expect(p.variants.find((v) => v.id === 'rack-sku-1')!.properties).toEqual({});
    expect(p.builtinProperties[genericVariantId(builtinRackId)]).toBeUndefined();

    // 2. Uncheck 'optic' and 'cable', leaving only 'device':
    store.getState().upsertPropertyDef({
      ...newPropertyDef('property-1', 'Coolant Loop', ['device']),
      showInBom: true,
    });
    p = store.getState().project;
    expect(p.variants.find((v) => v.id === genericVariantId('new-optic'))!.properties).toEqual({});
    expect(p.variants.find((v) => v.id === 'optic-sku-1')!.properties).toEqual({});
    expect(p.variants.find((v) => v.id === genericVariantId('new-cable'))!.properties).toEqual({});
    expect(p.variants.find((v) => v.id === 'cable-sku-1')!.properties).toEqual({});
    expect(p.builtinProperties).toEqual({
      [genericVariantId(builtinDevId)]: { 'property-1': 'BuiltinDev' },
    });

    // 3. Uncheck 'device' (appliesTo = []), clearing all remaining values:
    store.getState().upsertPropertyDef({
      ...newPropertyDef('property-1', 'Coolant Loop', []),
      showInBom: true,
    });
    p = store.getState().project;
    expect(p.variants.every((v) => Object.keys(v.properties ?? {}).length === 0)).toBe(true);
    expect(p.builtinProperties).toEqual({});
  });

  it('reproduces end-to-end UI flow: unchecking Racks in Manage omits removed values from Save As and Export rack JSON and never resurrects Coolant Loop on Open', async () => {
    const { container } = installFakeDom();
    const [{ createRoot }, { useAppStore }, { TopBar }, { RacksModule }] = await Promise.all([
      import('react-dom/client'),
      import('../../state/store'),
      import('../../app/top-bar'),
      import('../../features/racks/racks-module'),
    ]);
    resetStoreFn = () => {
      useAppStore.setState({
        project: emptyProjectWithTestDevices(),
        past: [],
        future: [],
        tab: 'devices',
        selected: { devices: undefined, racks: undefined, optics: undefined, designer: undefined, layout: undefined, topo: undefined },
      });
      useAppStore.getState().bindFile(undefined, undefined);
    };

    const downloads: { filename: string; text: string }[] = [];
    vi.spyOn(downloadMod, 'downloadText').mockImplementation((filename, text) => {
      downloads.push({ filename, text });
    });

    const folderWrites: { path: string; text: string }[][] = [];
    setCanWriteBackOverride(true);
    projectFiles.pickSaveFolder = async () => ({ kind: 'directory', name: 'saved-folder' });
    projectFiles.lastModified = async () => undefined;
    projectFiles.writeFolder = async (_ref, writes) => {
      folderWrites.push([...writes]);
      return Object.fromEntries(writes.map((w, idx) => [w.path, 1000 + idx]));
    };

    // Also add a device carrying a value for the same property to prove Devices values survive when Racks is unchecked.
    const sw = { ...DEVICE_TEMPLATES.find((t) => t.id === 'switch')!.build('new-switch'), name: 'Core Switch' };
    useAppStore.getState().upsert('devices', sw);
    useAppStore.getState().setTab('racks');

    activeRoot = createRoot(container as unknown as Element);
    act(() => {
      activeRoot!.render(
        <>
          <TopBar />
          <RacksModule />
        </>,
      );
    });

    const findButton = (label: string, scope?: FakeElement) =>
      (scope ?? container).queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === label)[0];

    const findFieldInput = (labelText: string, scope?: FakeElement) => {
      const labels = (scope ?? container).queryAll((el) => el.tagName === 'LABEL');
      for (const lbl of labels) {
        const span = lbl.queryAll((el) => el.tagName === 'SPAN')[0];
        if (span?.textContent.trim() === labelText) {
          return lbl.queryAll((el) => el.tagName === 'INPUT' || el.tagName === 'SELECT')[0];
        }
      }
      return undefined;
    };

    // 1. Click '+ New' in Racks sidebar and set Name to 'Custom Liquid Rack'.
    act(() => {
      findButton('+ New')!.dispatch('click');
    });
    expect(useAppStore.getState().selected.racks).toBe('new-rack');

    act(() => {
      setInputValue(findFieldInput('Name')!, 'Custom Liquid Rack');
    });

    // 2. In Custom properties, click '+ Property', set Name to 'Coolant Loop', check 'Devices', 'Racks', and 'Show in BOM', click 'Done'.
    act(() => {
      findButton('+ Property')!.dispatch('click');
    });
    const subcard = container.queryAll((el) => el.classList.contains('subcard'))[0]!;
    expect(subcard).toBeDefined();

    act(() => {
      setInputValue(findFieldInput('Name', subcard)!, 'Coolant Loop');
    });

    const findCheckByText = (text: string) => {
      const card = container.queryAll((el) => el.classList.contains('subcard'))[0]!;
      const checks = card.queryAll((el) => el.tagName === 'LABEL');
      for (const lbl of checks) {
        if (lbl.textContent.trim() === text) {
          return lbl.queryAll((el) => el.tagName === 'INPUT' && el.type === 'checkbox')[0];
        }
      }
      return undefined;
    };

    act(() => {
      const devicesCb = findCheckByText('Devices')!;
      if (!devicesCb.checked) setCheckbox(devicesCb, true);
    });
    act(() => {
      const racksCb = findCheckByText('Racks')!;
      if (!racksCb.checked) setCheckbox(racksCb, true);
    });
    act(() => {
      const bomCb = findCheckByText('Show in BOM')!;
      if (!bomCb.checked) setCheckbox(bomCb, true);
    });
    act(() => {
      findButton('Done')!.dispatch('click');
    });

    // 3. Set 'Coolant Loop · BOM' = 'Primary' on 'Custom Liquid Rack', and 'Secondary' on the device's Generic item.
    act(() => {
      setInputValue(findFieldInput('Coolant Loop · BOM')!, 'Primary');
      useAppStore.getState().upsert('variants', {
        id: genericVariantId('new-switch'),
        name: 'Generic Core Switch',
        target: 'device',
        itemId: 'new-switch',
        vendor: 'Generic',
        model: 'Core Switch',
        properties: { 'property-1': 'Secondary' },
      });
    });

    // 4. Click 'Manage', uncheck 'Racks' (leaving 'Devices' checked), and click 'Done'.
    act(() => {
      findButton('Manage')!.dispatch('click');
    });
    const manageCard = container.queryAll((el) => el.classList.contains('subcard'))[0]!;
    const racksCheckbox = manageCard
      .queryAll((el) => el.tagName === 'LABEL')
      .find((l) => l.textContent.trim() === 'Racks')!
      .queryAll((el) => el.tagName === 'INPUT' && el.type === 'checkbox')[0]!;
    expect(racksCheckbox.checked).toBe(true);

    act(() => {
      setCheckbox(racksCheckbox, false);
    });
    act(() => {
      findButton('Done')!.dispatch('click');
    });

    expect(container.textContent).toContain('No custom properties. Properties apply to every rack.');
    expect(findFieldInput('Coolant Loop · BOM')).toBeUndefined();

    // 5. Save As writes NO 'property-1' on the rack variant while keeping 'Secondary' on the device variant.
    const topbarMenu = container.queryAll((el) => el.classList.contains('project-menu'))[0]!;
    await act(async () => {
      findButton('Save As', topbarMenu)!.dispatch('click');
    });
    expect(folderWrites).toHaveLength(1);
    const savedManifest = parseYamlData(
      folderWrites[0]!.find((w) => w.path === 'main.dclab.yaml')!.text,
    ) as unknown as { propertyDefs: Project['propertyDefs'] };
    const savedItemsDoc = parseYamlData(
      folderWrites[0]!.find((w) => w.path === 'items/default.yaml')!.text,
    ) as unknown as { schema: string; items: Project['variants'] };
    const savedItems = savedItemsDoc.items;
    expect(savedManifest.propertyDefs).toEqual([
      { id: 'property-1', name: 'Coolant Loop', appliesTo: ['device'], type: 'text', showInBom: true },
    ]);
    expect(savedItems.find((v) => v.target === 'rack')?.properties).toEqual({});
    expect(savedItems.find((v) => v.target === 'device')?.properties).toEqual({ 'property-1': 'Secondary' });

    // 6. Export rack JSON omits both 'properties' and 'propertyDefs'.
    act(() => {
      findButton('Export rack JSON')!.dispatch('click');
    });
    expect(downloads).toHaveLength(1);
    expect(downloads[0]!.filename).toBe('new-rack.json');
    const exportedRack = JSON.parse(downloads[0]!.text) as Record<string, unknown>;
    expect(exportedRack.schema).toBe(RACK_SCHEMA);
    expect(exportedRack).not.toHaveProperty('properties');
    expect(exportedRack).not.toHaveProperty('propertyDefs');

    // 7. Open the exported new-rack.json via TopBar Open ▾ -> Open file… -> Custom properties stays empty and Coolant Loop is not resurrected!
    projectFiles.openFile = async () => ({
      ref: { name: 'new-rack.json' } as never,
      text: downloads[0]!.text,
    });
    act(() => {
      const caret = topbarMenu.queryAll((el) => el.getAttribute('aria-label') === 'Open menu')[0]!;
      caret.dispatch('click');
    });
    await act(async () => {
      const openFileItem = topbarMenu.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('Open file…'))[0]!;
      openFileItem.dispatch('click');
    });

    expect(useAppStore.getState().tab).toBe('racks');
    expect(useAppStore.getState().selected.racks).toBe('new-rack');
    expect(useAppStore.getState().project.propertyDefs).toEqual([]);
    expect(container.textContent).toContain('No custom properties. Properties apply to every rack.');
    expect(findFieldInput('Coolant Loop · BOM')).toBeUndefined();
  });

  it('guards serializeCatalogItem and heals pre-existing contradictory standalone / project JSON files on Open without re-enabling excluded targets', async () => {
    installFakeDom();
    const { useAppStore } = await import('../../state/store');
    resetStoreFn = () => {
      useAppStore.setState({
        project: emptyProjectWithTestDevices(),
        past: [],
        future: [],
      });
    };
    const deviceOnlyDef = { ...newPropertyDef('property-1', 'Coolant Loop', ['device']), showInBom: true };
    const rackDef = { ...newPropertyDef('property-2', 'Aisle', ['rack']), showInBom: true };

    // 1. Direct serializer guard: even if caller passes stale cross-target properties or Generic variant with specs, excluded keys/defs are stripped.
    const sw = { ...DEVICE_TEMPLATES.find((t) => t.id === 'switch')!.build('new-switch'), name: 'Fabric Switch' };
    const swVariants: ItemVariant[] = [
      {
        id: genericVariantId('new-switch'),
        name: 'Generic Fabric Switch',
        target: 'device',
        itemId: 'new-switch',
        vendor: 'Generic',
        model: 'Fabric Switch',
        specs: { typicalW: 850 },
        properties: { 'property-2': 'HotAisle' },
      },
      {
        id: 'sw-sku',
        name: 'VendorA SW-1',
        target: 'device',
        itemId: 'new-switch',
        vendor: 'VendorA',
        model: 'SW-1',
        properties: { 'property-1': 'Loop-A', 'property-2': 'HotAisle' },
      },
    ];
    const swJson = JSON.parse(
      serializeDevice(sw, { 'property-2': 'HotAisle' }, [deviceOnlyDef, rackDef], swVariants),
    ) as {
      properties?: Record<string, unknown>;
      variants?: ItemVariant[];
      propertyDefs?: { id: string; appliesTo: string[] }[];
    };
    expect(swJson.properties).toBeUndefined();
    expect(swJson.variants?.find((v) => v.id === genericVariantId('new-switch'))).toEqual(
      expect.not.objectContaining({ properties: expect.anything() }),
    );
    expect(swJson.variants?.find((v) => v.id === 'sw-sku')?.properties).toEqual({ 'property-1': 'Loop-A' });
    expect(swJson.propertyDefs?.map((d) => d.id)).toEqual(['property-1']);

    const rackJson = JSON.parse(
      serializeRack({ ...structuredClone(SHIPPED_CATALOG.racks[0]!), id: 'new-rack' }, { 'property-1': 'Primary' }, [deviceOnlyDef]),
    ) as Record<string, unknown>;
    expect(rackJson).not.toHaveProperty('properties');
    expect(rackJson).not.toHaveProperty('propertyDefs');

    for (const [schema, item] of [
      [OPTIC_SCHEMA, { ...structuredClone(SHIPPED_CATALOG.optics[0]!), id: 'new-optic' }],
      [CABLE_SCHEMA, { ...structuredClone(SHIPPED_CATALOG.cableMedia[0]!), id: 'new-cable' }],
    ] as const) {
      const parsed = JSON.parse(
        serializeCatalogItem(schema, item, { 'property-1': 'Stale' }, [deviceOnlyDef]),
      ) as Record<string, unknown>;
      expect(parsed).not.toHaveProperty('properties');
      expect(parsed).not.toHaveProperty('propertyDefs');
    }

    // 2. Opening a pre-existing contradictory standalone rack JSON (already exported before the fix) neither adds 'rack' to appliesTo nor retains 'Primary'.
    const legacyBrokenRackJson = JSON.stringify({
      schema: RACK_SCHEMA,
      id: 'new-rack',
      name: 'Liquid Rack',
      kind: 'custom',
      units: 42,
      unitSystem: 'RU',
      widthMm: 600,
      depthMm: 1200,
      heightMm: 2000,
      emptyWeightKg: 150,
      maxLoadKg: 1000,
      maxPowerW: 15000,
      sideElements: [],
      properties: { 'property-1': 'Primary' },
      propertyDefs: [deviceOnlyDef],
    });
    const opened = parseOpenedFile(legacyBrokenRackJson);
    expect(opened.kind).toBe('item');
    expect(defsFor(opened.project.propertyDefs, 'rack')).toEqual([]);
    expect(opened.project.propertyDefs.find((d) => d.id === 'property-1')?.appliesTo).toEqual(['device']);
    const openedLib = new Library(SHIPPED_CATALOG, opened.project);
    expect(effectiveCatalogProperties(openedLib.variants, 'new-rack', openedLib.racks.get('new-rack')?.properties)).toBeUndefined();

    const design = newDesign('d1', 'Rack 1', 'new-rack');
    const bomCsv = bomToCsv(buildRackBom(openedLib, design), opened.project.propertyDefs);
    expect(bomCsv).not.toContain('Primary');

    // 3. Loading a pre-existing contradictory project file via parseOpenedFile + setProject also strips stale builtinProperties on built-in racks.
    const builtinRackId = SHIPPED_CATALOG.racks[0]!.id;
    const legacyBrokenProjectJson = serializeProject({
      ...emptyProjectWithTestDevices('Legacy Project'),
      schema: PROJECT_SCHEMA,
      propertyDefs: [deviceOnlyDef],
      variants: [
        {
          id: 'stale-rack-sku',
          name: 'VendorA RK-1',
          target: 'rack',
          itemId: builtinRackId,
          vendor: 'VendorA',
          model: 'RK-1',
          properties: { 'property-1': 'Primary' },
        },
      ],
      builtinProperties: {
        [genericVariantId(builtinRackId)]: { 'property-1': 'Primary' },
      },
    });
    useAppStore.getState().setProject(parseOpenedFile(legacyBrokenProjectJson).project);
    const healed = useAppStore.getState().project;
    expect(healed.propertyDefs[0]?.appliesTo).toEqual(['device']);
    expect(healed.variants[0]?.properties).toEqual({});
    expect(healed.builtinProperties).toEqual({});
  });
});
