import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import type { ItemVariant } from '../items/types';
import { Library } from '../library/library';
import { type Project } from '../project/types';
import {
  estimateTopoBom,
  linkPickKey,
  reconcileTopoBomItems,
  topoLinkPickKeys,
  unifiedTopoBomToCsv,
  withTopoBomPick,
} from '../topo/bom';
import { deleteGroup, deleteLink, renameGroup, setLinkField } from '../topo/edit';
import { parseVirtual, setTopologyBom, topologyBom } from '../topo/virtual';
import { formatPower } from '../units';
import { SHIPPED_CATALOG, emptyProjectWithTestDevices } from './catalog-fixture';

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

class FakeNode {
  readonly nodeType: number;
  readonly nodeName: string;
  ownerDocument: FakeDocument;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  private listeners = new Map<string, Listener[]>();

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

  set textContent(value: string) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = value ? [new FakeText(String(value), this.ownerDocument)] : [];
    for (const child of this.childNodes) child.parentNode = this;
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

class FakeElement extends FakeNode {
  readonly tagName: string;
  private _className = '';
  readonly classList = new FakeClassList();
  readonly style = new FakeStyle();
  disabled = false;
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
  private attrs = new Map<string, string>();
  private capturedPointers = new Set<number>();

  constructor(tag: string, ownerDocument: FakeDocument, isSvg = false) {
    const normalized = isSvg ? tag : tag.toUpperCase();
    super(1, normalized, ownerDocument);
    this.tagName = normalized;
    if (this.tagName === 'INPUT') this.type = 'text';
  }

  get options(): FakeElement[] {
    return this.childNodes.filter((c): c is FakeElement => c instanceof FakeElement && c.tagName === 'OPTION');
  }

  get selected(): boolean {
    return this._selected;
  }

  set selected(v: boolean) {
    const next = Boolean(v);
    if (next && this.tagName === 'OPTION' && this.parentNode instanceof FakeElement && this.parentNode.tagName === 'SELECT' && !this.parentNode.multiple) {
      for (const opt of this.parentNode.options) {
        if (opt !== this) opt._selected = false;
      }
    }
    this._selected = next;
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
    }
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

  dispatch(
    type: string,
    init: { bubbles?: boolean; button?: number; buttons?: number; detail?: number; pointerId?: number; clientX?: number; clientY?: number } = {},
  ): void {
    if (this.disabled) return;
    const bubbles = init.bubbles ?? true;
    const chain: FakeNode[] = [];
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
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
      detail: init.detail ?? 1,
      pointerId: init.pointerId ?? 1,
      clientX: init.clientX ?? 0,
      clientY: init.clientY ?? 0,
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
    for (let i = chain.length - 1; i >= 0 && !stopped; i -= 1) {
      ev.currentTarget = chain[i]!;
      chain[i]!.invokeListeners(type, true, ev);
    }
    if (bubbles) {
      for (let i = 0; i < chain.length && !stopped; i += 1) {
        ev.currentTarget = chain[i]!;
        chain[i]!.invokeListeners(type, false, ev);
      }
    } else if (!stopped) {
      ev.currentTarget = this;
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

class FakeDocument extends FakeNode {
  body: FakeElement;
  documentElement: FakeElement;
  activeElement: FakeElement | null = null;
  oninput: null = null;
  HTMLIFrameElement = FakeIFrameElement;
  defaultView: Record<string, unknown>;

  constructor() {
    super(9, '#document', null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.body);
    this.defaultView = {
      document: this,
      HTMLIFrameElement: FakeIFrameElement,
      HTMLElement: FakeElement,
      HTMLInputElement: FakeElement,
      HTMLTextAreaElement: FakeElement,
      HTMLSelectElement: FakeElement,
      SVGElement: FakeElement,
      Event: class {},
      addEventListener: () => {},
      removeEventListener: () => {},
      ResizeObserver: class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
      requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(0), 0),
      cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    };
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
  'SVGElement',
  'HTMLIFrameElement',
  'ResizeObserver',
  'requestAnimationFrame',
  'cancelAnimationFrame',
] as const;

const prevGlobals = new Map<string, unknown>();
const pendingRafs = new Set<ReturnType<typeof setTimeout>>();
let unmountActiveRoot: (() => void) | null = null;

function installFakeDom(): { doc: FakeDocument; container: FakeElement } {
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
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  g.document = doc;
  g.window = doc.defaultView;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  g.HTMLElement = FakeElement;
  g.HTMLInputElement = FakeElement;
  g.HTMLTextAreaElement = FakeElement;
  g.HTMLSelectElement = FakeElement;
  g.SVGElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.ResizeObserver = doc.defaultView.ResizeObserver;
  g.requestAnimationFrame = doc.defaultView.requestAnimationFrame;
  g.cancelAnimationFrame = doc.defaultView.cancelAnimationFrame;
  return { doc, container };
}

afterEach(async () => {
  for (const id of pendingRafs) clearTimeout(id);
  pendingRafs.clear();
  if (unmountActiveRoot) {
    await act(async () => {
      unmountActiveRoot?.();
    });
    unmountActiveRoot = null;
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (const id of pendingRafs) clearTimeout(id);
  pendingRafs.clear();
  const g = globalThis as Record<string, unknown>;
  for (const [k, v] of prevGlobals.entries()) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
  prevGlobals.clear();
});

const UNNAMED_TWO_LINKS_YAML = `schema: dc-lab/topology@1
name: example-backend

device_set_groups:
  server:
    role: server
    device_type: gpu-tray-1ru-lc-4x800g
    count: 8
    ports:
      nic: osfp{1-4}
  t0:
    role: tor
    device_type: switch-64x800g-osfp
    count: 2
    ports:
      down: osfp{1-32}
      up: osfp{33-64}
  t1:
    role: leaf
    device_type: switch-64x800g-osfp
    count: 2
    ports:
      down: osfp{1-32}

topo:
  - from: { group: server, ports: nic }
    to: { group: t0, ports: down }
    pattern: { type: mesh, per_pair: 2 }
    cable: aec-800g
  - from: { group: t0, ports: up }
    to: { group: t1, ports: down }
    pattern: { type: mesh, per_pair: 8 }
    cable: aec-800g
`;

const UNNAMED_T0_T1_ONLY_YAML = `schema: dc-lab/topology@1
name: example-backend

device_set_groups:
  server:
    role: server
    device_type: gpu-tray-1ru-lc-4x800g
    count: 8
    ports:
      nic: osfp{1-4}
  t0:
    role: tor
    device_type: switch-64x800g-osfp
    count: 2
    ports:
      down: osfp{1-32}
      up: osfp{33-64}
  t1:
    role: leaf
    device_type: switch-64x800g-osfp
    count: 2
    ports:
      down: osfp{1-32}

topo:
  - from: { group: t0, ports: up }
    to: { group: t1, ports: down }
    pattern: { type: mesh, per_pair: 8 }
    cable: aec-800g
`;

describe('Topo Builder Link BOM SKU picks across unnamed and duplicate-named link deletions, insertions, and reorderings', () => {
  const sku1m: ItemVariant = {
    id: 'acme-aec800-1m',
    name: 'Acme SKU-AEC800-1M',
    target: 'cable',
    itemId: 'aec-800g',
    vendor: 'Acme',
    model: 'SKU-AEC800-1M',
    specs: { typicalW: 10 }, // 20 W per cable assembly (2 ends * 10 W)
  };

  const sku3m: ItemVariant = {
    id: 'acme-aec800-3m',
    name: 'Acme SKU-AEC800-3M',
    target: 'cable',
    itemId: 'aec-800g',
    vendor: 'Acme',
    model: 'SKU-AEC800-3M',
    specs: { typicalW: 16 }, // 32 W per cable assembly (2 ends * 16 W)
  };

  it('preserves surviving unnamed link SKU pick, Typical power (57.02 kW), and BOM CSV when deleting link 1 via LinkPanel or inserting a link above it in TopoModule', async () => {
    const { container } = installFakeDom();
    const { createRoot } = await import('react-dom/client');
    const { useAppStore } = await import('../../state/store');
    const { TopoModule } = await import('../../features/topo/topo-module');

    const prevState = useAppStore.getState();
    const prevProject = prevState.project;
    const prevSelected = prevState.selected;

    try {
      const project: Project = {
        ...emptyProjectWithTestDevices(),
        variants: [sku1m, sku3m],
        topologies: [
          {
            id: 'example-backend',
            source: UNNAMED_TWO_LINKS_YAML,
          },
        ],
      };
      useAppStore.setState({
        project,
        selected: { ...prevSelected, topo: 'example-backend' },
      });

      const root = createRoot(container as unknown as Element);
      unmountActiveRoot = () => root.unmount();

      act(() => {
        root.render(<TopoModule />);
      });

      const valueSetter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!;
      const selectOption = (selectEl: FakeElement, nextVal: string) => {
        act(() => {
          valueSetter.call(selectEl, nextVal);
          selectEl.dispatch('change', { bubbles: true });
        });
      };

      const pnLink1 = container.queryAll(
        (el) => el.tagName === 'SELECT' && el.getAttribute('aria-label') === 'Cable PN for link 1',
      )[0]!;
      const pnLink2 = container.queryAll(
        (el) => el.tagName === 'SELECT' && el.getAttribute('aria-label') === 'Cable PN for link 2',
      )[0]!;
      expect(pnLink1).toBeDefined();
      expect(pnLink2).toBeDefined();

      // Step 4 of repro: set link 1 (server -> t0) to SKU-AEC800-1M (20 W, 640 W) and link 2 (t0 -> t1) to SKU-AEC800-3M (32 W, 1.02 kW)
      selectOption(pnLink1, 'acme-aec800-1m');
      selectOption(pnLink2, 'acme-aec800-3m');

      expect(topologyBom(useAppStore.getState().project.topologies[0]!.source)?.items).toEqual({
        [linkPickKey('link 1')]: 'acme-aec800-1m',
        [linkPickKey('link 2')]: 'acme-aec800-3m',
      });
      expect(container.textContent).toContain('57.66 kW');

      // Step 5 of repro: click link 1 on topo.canvas.viewport and click Delete in topo.left-bottom.link-editor
      const link1Rule = container.queryAll(
        (el) => el.tagName === 'g' && el.textContent.includes('link 1 · 32'),
      )[0]!;
      expect(link1Rule).toBeDefined();
      act(() => {
        link1Rule.click();
      });

      const deleteBtn = container.queryAll(
        (el) => el.tagName === 'BUTTON' && el.getAttribute('title') === 'Delete link link 1',
      )[0]!;
      expect(deleteBtn).toBeDefined();
      act(() => {
        deleteBtn.click();
      });

      // Step 6 of repro: remaining t0 -> t1 row (now link 1) keeps Acme SKU-AEC800-3M (32 W, 1.02 kW) and Typical power = 57.02 kW
      const afterDeleteTopo = useAppStore.getState().project.topologies[0]!;
      expect(topologyBom(afterDeleteTopo.source)?.items).toEqual({
        [linkPickKey('link 1')]: 'acme-aec800-3m',
      });

      const lib = new Library(SHIPPED_CATALOG, useAppStore.getState().project);
      const afterDeleteBom = estimateTopoBom(lib, parseVirtual(afterDeleteTopo.source), topologyBom(afterDeleteTopo.source) ?? {});
      expect(afterDeleteBom.cableBom).toHaveLength(1);
      expect(afterDeleteBom.cableBom[0]).toMatchObject({
        link: 'link 1',
        fromGroup: 't0',
        toGroup: 't1',
        qty: 32,
        itemId: 'acme-aec800-3m',
        vendorModel: 'Acme SKU-AEC800-3M',
        unitW: 32,
        totalW: 1024,
      });
      const totalWatts =
        afterDeleteBom.lines.reduce((s, l) => s + l.qty * l.unitW, 0) +
        afterDeleteBom.cableBom.reduce((s, r) => s + r.totalW, 0);
      expect(totalWatts).toBe(57_024);
      expect(formatPower(totalWatts)).toBe('57.02 kW');
      expect(container.textContent).toContain('57.02 kW');
      expect(container.textContent).not.toContain('56.64 kW');

      const survivingPnSelect = container.queryAll(
        (el) => el.tagName === 'SELECT' && el.getAttribute('aria-label') === 'Cable PN for link 1',
      )[0]!;
      expect(survivingPnSelect.value).toBe('acme-aec800-3m');

      const exportedCsv = unifiedTopoBomToCsv(lib, afterDeleteBom);
      expect(exportedCsv).toContain('800G OSFP AEC,Cable,Acme SKU-AEC800-3M,32,link 1 32,32,1024');
      expect(exportedCsv).not.toContain('SKU-AEC800-1M');

      // Step 7: insert a new unnamed link ABOVE t0 -> t1 in topo.right.yaml (via intermediate incomplete/broken YAML keystrokes!)
      const yamlEditor = container.queryAll(
        (el) => el.tagName === 'TEXTAREA' && el.getAttribute('aria-label') === 'Topology source (YAML)',
      )[0]!;
      expect(yamlEditor).toBeDefined();

      const brokenInsert = afterDeleteTopo.source.replace(
        'topo:\n',
        'topo:\n  - from: { group: server, ports: nic }\n    to: { group: t0, ports: down\n',
      );
      act(() => {
        valueSetter.call(yamlEditor, brokenInsert);
        yamlEditor.dispatch('input', { bubbles: true });
      });
      // Mid-typing syntax error preserves pick untouched
      expect(topologyBom(useAppStore.getState().project.topologies[0]!.source)?.items).toEqual({
        [linkPickKey('link 1')]: 'acme-aec800-3m',
      });

      const halfTypedInsert = afterDeleteTopo.source.replace(
        'topo:\n',
        'topo:\n  - from: { group: server, ports: nic }\n    to: { group: t0, ports: down }\n',
      );
      act(() => {
        valueSetter.call(yamlEditor, halfTypedInsert);
        yamlEditor.dispatch('input', { bubbles: true });
      });
      // Once from+to parse on the inserted link, t0 -> t1 shifts to link 2 and carries Acme SKU-AEC800-3M along!
      expect(topologyBom(useAppStore.getState().project.topologies[0]!.source)?.items).toEqual({
        [linkPickKey('link 2')]: 'acme-aec800-3m',
      });

      const currentBomAfterHalf = topologyBom(useAppStore.getState().project.topologies[0]!.source);
      act(() => {
        valueSetter.call(yamlEditor, setTopologyBom(UNNAMED_TWO_LINKS_YAML, currentBomAfterHalf));
        yamlEditor.dispatch('input', { bubbles: true });
      });
      const afterInsertTopo = useAppStore.getState().project.topologies[0]!;
      expect(topologyBom(afterInsertTopo.source)?.items).toEqual({
        [linkPickKey('link 2')]: 'acme-aec800-3m',
      });
      const afterInsertBom = estimateTopoBom(lib, parseVirtual(afterInsertTopo.source), topologyBom(afterInsertTopo.source) ?? {});
      expect(afterInsertBom.cableBom.map((r) => [r.link, r.fromGroup, r.toGroup, r.vendorModel, r.unitW, r.totalW])).toEqual([
        ['link 1', 'server', 't0', 'Generic 800G OSFP AEC', 0, 0],
        ['link 2', 't0', 't1', 'Acme SKU-AEC800-3M', 32, 1024],
      ]);
    } finally {
      if (unmountActiveRoot) {
        await act(async () => {
          unmountActiveRoot?.();
        });
        unmountActiveRoot = null;
      }
      useAppStore.setState({ project: prevProject, selected: prevSelected });
    }
  });

  it('preserves and prunes per-link SKU picks accurately across YAML deletions, insertions, reorderings, group renames, and identical-link inspector deletes', () => {
    const lib = new Library(SHIPPED_CATALOG, { ...emptyProjectWithTestDevices(), variants: [sku1m, sku3m] });

    // 1. Direct YAML deletion of unnamed link 1 (without UI hint) preserves link 2's SKU under new key `link:link 1`
    const bothPicks = {
      [linkPickKey('link 1')]: 'acme-aec800-1m',
      [linkPickKey('link 2')]: 'acme-aec800-3m',
    };
    expect(reconcileTopoBomItems(UNNAMED_TWO_LINKS_YAML, UNNAMED_T0_T1_ONLY_YAML, bothPicks)).toEqual({
      [linkPickKey('link 1')]: 'acme-aec800-3m',
    });

    // 2. Deleting unnamed link 1 when ONLY link 1 had a vendor SKU (link 2 was Generic) prunes link 1's SKU so surviving link stays Generic
    expect(
      reconcileTopoBomItems(UNNAMED_TWO_LINKS_YAML, UNNAMED_T0_T1_ONLY_YAML, {
        [linkPickKey('link 1')]: 'acme-aec800-1m',
      }),
    ).toBeUndefined();

    // 3. Reordering two unnamed links in YAML carries each link's SKU pick to its new positional key
    const swappedUnnamedYaml = `schema: dc-lab/topology@1
name: example-backend

device_set_groups:
  server:
    role: server
    device_type: gpu-tray-1ru-lc-4x800g
    count: 8
    ports:
      nic: osfp{1-4}
  t0:
    role: tor
    device_type: switch-64x800g-osfp
    count: 2
    ports:
      down: osfp{1-32}
      up: osfp{33-64}
  t1:
    role: leaf
    device_type: switch-64x800g-osfp
    count: 2
    ports:
      down: osfp{1-32}

topo:
  - from: { group: t0, ports: up }
    to: { group: t1, ports: down }
    pattern: { type: mesh, per_pair: 8 }
    cable: aec-800g
  - from: { group: server, ports: nic }
    to: { group: t0, ports: down }
    pattern: { type: mesh, per_pair: 2 }
    cable: aec-800g
`;
    const swappedItems = reconcileTopoBomItems(UNNAMED_TWO_LINKS_YAML, swappedUnnamedYaml, bothPicks);
    expect(swappedItems).toEqual({
      [linkPickKey('link 1')]: 'acme-aec800-3m',
      [linkPickKey('link 2')]: 'acme-aec800-1m',
    });
    expect(
      estimateTopoBom(lib, parseVirtual(swappedUnnamedYaml), { items: swappedItems }).cableBom.map((r) => [
        r.fromGroup,
        r.toGroup,
        r.vendorModel,
      ]),
    ).toEqual([
      ['t0', 't1', 'Acme SKU-AEC800-3M'],
      ['server', 't0', 'Acme SKU-AEC800-1M'],
    ]);

    // 4. Renaming group `t0` -> `tor` and editing unnamed link fields in place preserve both unnamed link picks
    const afterGroupRename = renameGroup(UNNAMED_TWO_LINKS_YAML, 't0', 'tor');
    expect(reconcileTopoBomItems(UNNAMED_TWO_LINKS_YAML, afterGroupRename, bothPicks)).toEqual(bothPicks);
    const afterPerPairEdit = setLinkField(UNNAMED_TWO_LINKS_YAML, 0, ['pattern', 'per_pair'], 4);
    expect(reconcileTopoBomItems(UNNAMED_TWO_LINKS_YAML, afterPerPairEdit, bothPicks)).toEqual(bothPicks);

    // 5. Deleting group `server` removes link 1 (`server -> t0`) and moves surviving unnamed `t0 -> t1` pick to `link:link 1`
    const afterDeleteServer = deleteGroup(UNNAMED_TWO_LINKS_YAML, 'server');
    expect(reconcileTopoBomItems(UNNAMED_TWO_LINKS_YAML, afterDeleteServer, bothPicks)).toEqual({
      [linkPickKey('link 1')]: 'acme-aec800-3m',
    });

    // 6. Duplicate-named links (`name: uplink`): deleting or inserting an earlier duplicate shifts occurrence keys cleanly
    const dupTwoYaml = `schema: dc-lab/topology@1
name: dup-uplinks
device_set_groups:
  leaf_a: { role: tor, count: 2, device_type: switch-64x800g-osfp, ports: { up: osfp{1-32} } }
  spine_a: { role: spine, count: 2, device_type: switch-64x800g-osfp, ports: { down: osfp{1-16} } }
  spine_b: { role: spine, count: 2, device_type: switch-64x800g-osfp, ports: { down: osfp{1-16} } }
  spine_c: { role: spine, count: 2, device_type: switch-64x800g-osfp, ports: { down: osfp{1-16} } }
topo:
  - name: uplink
    from: { group: leaf_a, ports: up }
    to: { group: spine_a, ports: down }
    pattern: { type: mesh, per_pair: 2 }
    cable: aec-800g
  - name: uplink
    from: { group: leaf_a, ports: up }
    to: { group: spine_b, ports: down }
    pattern: { type: mesh, per_pair: 2 }
    cable: aec-800g
`;
    const vDupTwo = parseVirtual(dupTwoYaml);
    expect(topoLinkPickKeys(vDupTwo.links.map((l) => l.name))).toEqual(['link:uplink', 'link:uplink#2']);
    let dupItems = withTopoBomPick(vDupTwo, undefined, 'link:uplink', 'acme-aec800-1m', 'aec-800g');
    dupItems = withTopoBomPick(vDupTwo, dupItems, 'link:uplink#2', 'acme-aec800-3m', 'aec-800g');

    // Deleting row 0 (`leaf_a -> spine_a`) moves `spine_b`'s `acme-aec800-3m` from `link:uplink#2` to `link:uplink`
    const dupAfterDelete0 = deleteLink(dupTwoYaml, 0);
    expect(reconcileTopoBomItems(dupTwoYaml, dupAfterDelete0, dupItems)).toEqual({
      'link:uplink': 'acme-aec800-3m',
    });

    // Inserting a new `name: uplink` (`leaf_a -> spine_c`) at index 0 shifts `spine_a` -> `#2` and `spine_b` -> `#3`, leaving `#1` Generic
    const dupThreeYaml = dupTwoYaml.replace(
      'topo:\n',
      `topo:\n  - name: uplink\n    from: { group: leaf_a, ports: up }\n    to: { group: spine_c, ports: down }\n    pattern: { type: mesh, per_pair: 2 }\n    cable: aec-800g\n`,
    );
    const dupAfterInsert0 = reconcileTopoBomItems(dupTwoYaml, dupThreeYaml, dupItems);
    expect(dupAfterInsert0).toEqual({
      'link:uplink#2': 'acme-aec800-1m',
      'link:uplink#3': 'acme-aec800-3m',
    });
    expect(
      estimateTopoBom(lib, parseVirtual(dupThreeYaml), { items: dupAfterInsert0 }).cableBom.map((r) => [
        r.toGroup,
        r.vendorModel,
      ]),
    ).toEqual([
      ['spine_c', 'Generic 800G OSFP AEC'],
      ['spine_a', 'Acme SKU-AEC800-1M'],
      ['spine_b', 'Acme SKU-AEC800-3M'],
    ]);

    // 7. Two byte-for-byte identical unnamed links: explicit delete hint disambiguates deleting index 0 vs index 1
    const identicalTwoYaml = `schema: dc-lab/topology@1
name: identical-links
device_set_groups:
  a: { role: tor, count: 2, device_type: switch-64x800g-osfp, ports: { p: osfp{1-16} } }
  b: { role: leaf, count: 2, device_type: switch-64x800g-osfp, ports: { p: osfp{1-16} } }
topo:
  - from: { group: a, ports: p }
    to: { group: b, ports: p }
    pattern: { type: mesh, per_pair: 2 }
    cable: aec-800g
  - from: { group: a, ports: p }
    to: { group: b, ports: p }
    pattern: { type: mesh, per_pair: 2 }
    cable: aec-800g
`;
    const identicalAfterDelete0 = deleteLink(identicalTwoYaml, 0);
    const identicalAfterDelete1 = deleteLink(identicalTwoYaml, 1);
    expect(identicalAfterDelete0).toBe(identicalAfterDelete1);

    expect(
      reconcileTopoBomItems(identicalTwoYaml, identicalAfterDelete0, bothPicks, { kind: 'delete', indices: [0] }),
    ).toEqual({
      [linkPickKey('link 1')]: 'acme-aec800-3m',
    });
    expect(
      reconcileTopoBomItems(identicalTwoYaml, identicalAfterDelete1, bothPicks, { kind: 'delete', indices: [1] }),
    ).toEqual({
      [linkPickKey('link 1')]: 'acme-aec800-1m',
    });
  });
});
