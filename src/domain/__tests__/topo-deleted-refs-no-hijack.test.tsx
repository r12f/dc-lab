import { act, type ReactElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { newDesign } from '../design/factory';
import { uniqueId } from '../ids';
import { synthesizeDcLayoutFromTopo } from '../layout/from-topo';
import { newLayout } from '../layout/factory';
import { Library } from '../library/library';
import {
  collectTopologyReferencedIds,
  reservedCatalogIds,
  reservedRackDesignIds,
} from '../project/reserved-ids';
import { emptyProject, type Project } from '../project/types';
import { estimateTopoBom } from '../topo/bom';
import { hardwareProblems, topoHardware } from '../topo/hardware';
import { parseVirtual, TOPOLOGY_SCHEMA } from '../topo/virtual';
import { SHIPPED_CATALOG } from './catalog-fixture';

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
  readonly dataset: Record<string, string> = {};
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

  matchesSelector(sel: string): boolean {
    const trimmed = sel.trim();
    if (!trimmed) return false;
    if (trimmed.includes(',')) {
      return trimmed.split(',').some((part) => this.matchesSelector(part));
    }
    if (trimmed.startsWith('.')) {
      return this.classList.contains(trimmed.slice(1));
    }
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      const inner = trimmed.slice(1, -1);
      const eq = inner.indexOf('=');
      if (eq < 0) return this.attrs.has(inner);
      const attr = inner.slice(0, eq).trim();
      const val = inner.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
      return this.attrs.get(attr) === val;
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
    init: {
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
    } = {},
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
      key: init.key,
      ctrlKey: init.ctrlKey ?? false,
      metaKey: init.metaKey ?? false,
      shiftKey: init.shiftKey ?? false,
      altKey: init.altKey ?? false,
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

const ACME_POD_YAML = `topology: acme-pod
version: 1
device_set_groups:
  t0:
    role: tor
    count: 4
    device_type: new-switch
    rack_design: new-rack-design
    ports:
      up: { ports: "p{1-2}", optic: new-optic }
  t1:
    role: spine
    count: 2
    device_type: new-switch
    rack_design: new-rack-design
    ports:
      down: { ports: "p{1-4}", optic: new-optic }
topo:
  - name: t0-t1
    from: { group: t0, ports: up }
    to: { group: t1, ports: down }
    pattern: { type: mesh, per_pair: 1 }
    cable: new-cable
`;

const EXPECTED_MISSING_PROBLEMS = [
  'group t0: device type "new-switch" is not in the Devices module',
  'group t0: pool up optic "new-optic" is not in Optics & Cables',
  'group t1: device type "new-switch" is not in the Devices module',
  'group t1: pool down optic "new-optic" is not in Optics & Cables',
  'group t0: rack_design "new-rack-design" is not in Rack Designer',
  'group t1: rack_design "new-rack-design" is not in Rack Designer',
  't0-t1: cable "new-cable" is not in Optics & Cables',
];

describe('Topo Builder deleted custom references are never hijacked by + New or Duplicate', () => {
  it('assigns fresh -2 IDs on + New and Duplicate in Devices, Optics & Cables, and Rack Designer while keeping topology missing-reference problems intact', async () => {
    const { container } = installFakeDom();
    const { createRoot } = await import('react-dom/client');
    const { useAppStore } = await import('../../state/store');
    const { DevicesModule } = await import('../../features/devices/devices-module');
    const { OpticsModule } = await import('../../features/optics/optics-module');
    const { DesignerModule } = await import('../../features/designer/designer-module');
    const { TopoModule } = await import('../../features/topo/topo-module');

    const prevState = useAppStore.getState();
    const prevProject = prevState.project;
    const prevSelected = prevState.selected;

    try {
      useAppStore.getState().setProject(emptyProject());
      const root = createRoot(container as unknown as Element);
      unmountActiveRoot = () => root.unmount();

      const flushFrame = async () => {
        await act(async () => {
          await new Promise((r) => setTimeout(r, 0));
        });
      };

      const renderModule = async (el: ReactElement) => {
        await act(async () => {
          root.render(el);
          await new Promise((r) => setTimeout(r, 0));
        });
      };

      const clickNewInSidebar = async () => {
        const btn = container.queryAll(
          (el) => el.tagName === 'BUTTON' && el.closest('.sidebar-head') !== null && el.textContent.trim() === '+ New',
        )[0]!;
        expect(btn).toBeDefined();
        await act(async () => {
          btn.click();
          await new Promise((r) => setTimeout(r, 0));
        });
      };

      const clickDuplicateInSidebar = async () => {
        const btn = container.queryAll(
          (el) => el.tagName === 'BUTTON' && el.closest('.sidebar-head') !== null && el.getAttribute('aria-label') === 'Duplicate',
        )[0]!;
        expect(btn).toBeDefined();
        expect(btn.disabled).toBe(false);
        await act(async () => {
          btn.click();
          await new Promise((r) => setTimeout(r, 0));
        });
      };

      const clickDeleteInSidebar = async () => {
        const btn = container.queryAll(
          (el) => el.tagName === 'BUTTON' && el.closest('.sidebar-head') !== null && el.getAttribute('aria-label') === 'Delete',
        )[0]!;
        expect(btn).toBeDefined();
        expect(btn.disabled).toBe(false);
        await act(async () => {
          btn.click();
          await new Promise((r) => setTimeout(r, 0));
        });
      };

      const pickFloatingMenuItem = async (label: string) => {
        const item = container.queryAll(
          (el) => el.classList.contains('menu-item') && (el.firstChild?.textContent?.trim() ?? '') === label,
        )[0]!;
        expect(item).toBeDefined();
        await act(async () => {
          item.click();
          await new Promise((r) => setTimeout(r, 0));
        });
      };

      // Step 2a: Devices -> + New -> Switch (`new-switch`)
      await renderModule(<DevicesModule />);
      await clickNewInSidebar();
      await pickFloatingMenuItem('Switch');
      expect(useAppStore.getState().project.devices[0]?.id).toBe('new-switch');
      await act(async () => {
        useAppStore.getState().update('devices', 'new-switch', (d) => ({ ...d, name: 'Acme 64x800G Fabric Switch' }));
      });
      await flushFrame();

      // Step 2b & 2c: Optics & Cables -> + New -> Optic module (`new-optic`) & Cable (`new-cable`)
      await renderModule(<OpticsModule />);
      await clickNewInSidebar();
      await pickFloatingMenuItem('Optic module');
      expect(useAppStore.getState().project.optics[0]?.id).toBe('new-optic');
      await act(async () => {
        useAppStore.getState().update('optics', 'new-optic', (o) => ({
          ...o,
          name: 'Acme 800G LR4 Optic',
          fiberConnector: 'LC',
        }));
      });

      await clickNewInSidebar();
      await pickFloatingMenuItem('Cable');
      expect(useAppStore.getState().project.cableMedia[0]?.id).toBe('new-cable');
      await act(async () => {
        useAppStore.getState().update('cableMedia', 'new-cable', (c) => ({ ...c, name: 'Acme Duplex SMF Patch' }));
      });
      await flushFrame();

      // Step 2d: Rack Designer -> + New -> Create (`new-rack-design`), place `new-switch`
      await renderModule(<DesignerModule />);
      await clickNewInSidebar();
      const createDesignBtn = container.queryAll(
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Create',
      )[0]!;
      expect(createDesignBtn).toBeDefined();
      await act(async () => {
        createDesignBtn.click();
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(useAppStore.getState().project.rackDesigns[0]?.id).toBe('new-rack-design');

      const paletteSw = container.queryAll(
        (el) => el.classList.contains('palette-item') && el.textContent.includes('Acme 64x800G Fabric Switch'),
      )[0]!;
      expect(paletteSw).toBeDefined();
      await act(async () => {
        paletteSw.dispatch('dblclick', { bubbles: true });
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(useAppStore.getState().project.rackDesigns[0]?.placements).toHaveLength(1);

      // Step 3: Topo Builder -> + New, enter `acme-pod` YAML, verify `No problems.`
      await renderModule(<TopoModule />);
      await clickNewInSidebar();
      const topoId = useAppStore.getState().project.topologies[0]!.id;
      await act(async () => {
        useAppStore.getState().update('topologies', topoId, (t) => ({ ...t, name: 'acme-pod', source: ACME_POD_YAML }));
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(container.querySelector('.topo-problems')?.textContent).toContain('No problems.');

      // Step 4: Delete all four custom items via `✕` in the sidebar header of each module
      await renderModule(<DevicesModule />);
      await act(async () => {
        useAppStore.getState().select('devices', 'new-switch');
      });
      await clickDeleteInSidebar();
      expect(useAppStore.getState().project.devices).toHaveLength(0);

      await renderModule(<OpticsModule />);
      await act(async () => {
        useAppStore.getState().select('optics', 'optic:new-optic');
      });
      await clickDeleteInSidebar();
      await act(async () => {
        useAppStore.getState().select('optics', 'cable:new-cable');
      });
      await clickDeleteInSidebar();
      expect(useAppStore.getState().project.optics).toHaveLength(0);
      expect(useAppStore.getState().project.cableMedia).toHaveLength(0);

      await renderModule(<DesignerModule />);
      await act(async () => {
        useAppStore.getState().select('designer', 'new-rack-design');
      });
      await clickDeleteInSidebar();
      expect(useAppStore.getState().project.rackDesigns).toHaveLength(0);

      await renderModule(<TopoModule />);
      const problemsAfterDelete = container.querySelector('.topo-problems')?.textContent ?? '';
      for (const msg of EXPECTED_MISSING_PROBLEMS) {
        expect(problemsAfterDelete).toContain(msg);
      }

      // Step 5: Create four unrelated new items via `+ New` in Devices, Optics & Cables, and Rack Designer
      await renderModule(<DevicesModule />);
      await clickNewInSidebar();
      await pickFloatingMenuItem('Switch');
      const mgmtSwitch = useAppStore.getState().project.devices[0]!;
      expect(mgmtSwitch.id).toBe('new-switch-2');
      await act(async () => {
        useAppStore.getState().update('devices', mgmtSwitch.id, (d) => ({
          ...d,
          name: 'Acme 48x1G Mgmt Switch',
          power: { typicalW: 300, maxW: 400 },
        }));
      });
      await flushFrame();

      await renderModule(<OpticsModule />);
      await clickNewInSidebar();
      await pickFloatingMenuItem('Optic module');
      const mgmtOptic = useAppStore.getState().project.optics[0]!;
      expect(mgmtOptic.id).toBe('new-optic-2');
      await act(async () => {
        useAppStore.getState().update('optics', mgmtOptic.id, (o) => ({
          ...o,
          name: 'Acme 10G SFP+ Optic',
          fiberConnector: 'LC',
          powerW: 15,
        }));
      });

      await clickNewInSidebar();
      await pickFloatingMenuItem('Cable');
      const mgmtCable = useAppStore.getState().project.cableMedia[0]!;
      expect(mgmtCable.id).toBe('new-cable-2');
      await act(async () => {
        useAppStore.getState().update('cableMedia', mgmtCable.id, (c) => ({
          ...c,
          name: 'Acme Mgmt SMF Patch',
        }));
      });
      await flushFrame();

      await renderModule(<DesignerModule />);
      await clickNewInSidebar();
      const createDesignBtn2 = container.queryAll(
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Create',
      )[0]!;
      await act(async () => {
        createDesignBtn2.click();
        await new Promise((r) => setTimeout(r, 0));
      });
      const mgmtRackDesign = useAppStore.getState().project.rackDesigns[0]!;
      expect(mgmtRackDesign.id).toBe('new-rack-design-2');

      // Step 6: Switch back to Topo Builder — `acme-pod` still reports all 7 missing-reference problems and 0 hijacked BOM lines!
      await renderModule(<TopoModule />);
      const problemsAfterNew = container.querySelector('.topo-problems')?.textContent ?? '';
      for (const msg of EXPECTED_MISSING_PROBLEMS) {
        expect(problemsAfterNew).toContain(msg);
      }
      expect(problemsAfterNew).not.toContain('No problems.');

      const curProject = useAppStore.getState().project;
      const lib = new Library(SHIPPED_CATALOG, curProject);
      const v = parseVirtual(curProject.topologies[0]!.source);
      const hw = topoHardware(lib, v);
      expect(hardwareProblems(lib, v, hw, curProject.rackDesigns).map((p) => p.message)).toEqual(
        EXPECTED_MISSING_PROBLEMS,
      );
      const bom = estimateTopoBom(lib, v, curProject.topologies[0]!.bom ?? {}, hw);
      expect(bom.lines.some((l) => l.item.includes('Acme 48x1G Mgmt Switch'))).toBe(false);
      expect(bom.lines.some((l) => l.item.includes('Acme 10G SFP+ Optic'))).toBe(false);
      expect(bom.cableBom[0]?.qty).toBe(0);
      expect(container.querySelector('.topo-bom')?.textContent ?? '').not.toContain('Acme 48x1G Mgmt Switch');
      expect(container.querySelector('.topo-bom')?.textContent ?? '').not.toContain('Acme 10G SFP+ Optic');
      expect(container.querySelector('.topo-bom')?.textContent ?? '').not.toContain('Acme Mgmt SMF Patch');

      const syn = synthesizeDcLayoutFromTopo({
        topo: v,
        rackDesigns: curProject.rackDesigns,
        lib,
      });
      expect(syn.layout.assignments).toHaveLength(0);
      expect(syn.warnings).toContain('Group "t0": rack_design "new-rack-design" was not found in project rack designs.');
      expect(syn.warnings).toContain('Group "t1": rack_design "new-rack-design" was not found in project rack designs.');

      // Step 7: Also verify `Duplicate` (`⧉`) never reuses `*-copy` IDs referenced in a topology after deletion!
      await act(async () => {
        useAppStore.getState().upsert('topologies', {
          schema: TOPOLOGY_SCHEMA,
          id: 'copy-pod',
          name: 'copy-pod',
          source: `topology: copy-pod
version: 1
device_set_groups:
  t0:
    role: tor
    count: 2
    device_type: new-switch-2-copy
    rack_design: new-rack-design-2-copy
    ports:
      up:
        ports: "p{1-2}"
        optic: new-optic-2-copy
topo:
  - name: self
    from: { group: t0, ports: up }
    to: { group: t0, ports: up }
    pattern: { type: mesh, per_pair: 1 }
    cable: new-cable-2-copy
`,
        });
      });

      await renderModule(<DevicesModule />);
      await act(async () => {
        useAppStore.getState().select('devices', 'new-switch-2');
      });
      await clickDuplicateInSidebar();
      expect(useAppStore.getState().project.devices.map((d) => d.id)).toContain('new-switch-2-copy-2');

      await renderModule(<OpticsModule />);
      await act(async () => {
        useAppStore.getState().select('optics', 'optic:new-optic-2');
      });
      await clickDuplicateInSidebar();
      expect(useAppStore.getState().project.optics.map((o) => o.id)).toContain('new-optic-2-copy-2');

      await act(async () => {
        useAppStore.getState().select('optics', 'cable:new-cable-2');
      });
      await clickDuplicateInSidebar();
      expect(useAppStore.getState().project.cableMedia.map((c) => c.id)).toContain('new-cable-2-copy-2');

      await renderModule(<DesignerModule />);
      await act(async () => {
        useAppStore.getState().select('designer', 'new-rack-design-2');
      });
      await clickDuplicateInSidebar();
      expect(useAppStore.getState().project.rackDesigns.map((d) => d.id)).toContain('new-rack-design-2-copy-2');
    } finally {
      useAppStore.setState({ project: prevProject, selected: prevSelected });
    }
  });

  it('reserves IDs from incomplete links, mid-edit syntactically invalid YAML, and standalone layouts, and frees IDs once unreferenced', () => {
    const incompleteAndBrokenTopos = [
      {
        source: `topology: incomplete-links
version: 1
device_set_groups:
  leaf:
    device_type: custom-leaf-sw
    rack_design: custom-leaf-rack
    ports:
      up:
        ports: "p{1-4}"
        optic: custom-leaf-optic
topo:
  - name: incomplete-link
    cable: custom-half-cable
`,
      },
      {
        source: `topology: mid-edit-broken
# device_type: commented-out-switch
# optic: commented-out-optic
# cable: commented-out-cable
# rack_design: commented-out-rack-design
device_set_groups:
  spine:
    device_type: "broken-yaml-switch"
    rack_design: 'broken-yaml-rack-design'
    ports:
      down: { ports: "p{1-4}", optic: broken-yaml-optic }
topo:
  - name: broken-link
    cable: broken-yaml-cable
    syntax error line without colon
`,
      },
    ];

    const refs = collectTopologyReferencedIds(incompleteAndBrokenTopos);
    expect([...refs.devices].sort()).toEqual(['broken-yaml-switch', 'custom-leaf-sw']);
    expect([...refs.optics].sort()).toEqual(['broken-yaml-optic', 'custom-leaf-optic']);
    expect([...refs.cableMedia].sort()).toEqual(['broken-yaml-cable', 'custom-half-cable']);
    expect([...refs.rackDesigns].sort()).toEqual(['broken-yaml-rack-design', 'custom-leaf-rack']);

    const standaloneLayout = {
      ...newLayout('imported-dc', 'Imported DC'),
      assignments: [{ id: 'a1', rowId: 'r1', startTile: 0, designId: 'standalone-rack-design', label: 'R01-01' }],
    };

    const projectWithRefs: Project = {
      ...emptyProject(),
      layouts: [standaloneLayout],
      topologies: incompleteAndBrokenTopos.map((t, idx) => ({
        schema: TOPOLOGY_SCHEMA,
        id: `t-${idx}`,
        name: `Topo ${idx}`,
        source: t.source,
      })),
    };

    expect(reservedCatalogIds(projectWithRefs, 'devices')).toContain('custom-leaf-sw');
    expect(reservedCatalogIds(projectWithRefs, 'devices')).toContain('broken-yaml-switch');
    expect(reservedCatalogIds(projectWithRefs, 'devices')).not.toContain('commented-out-switch');

    expect(reservedCatalogIds(projectWithRefs, 'optics')).toContain('custom-leaf-optic');
    expect(reservedCatalogIds(projectWithRefs, 'optics')).toContain('broken-yaml-optic');
    expect(reservedCatalogIds(projectWithRefs, 'optics')).not.toContain('commented-out-optic');

    expect(reservedCatalogIds(projectWithRefs, 'cableMedia')).toContain('custom-half-cable');
    expect(reservedCatalogIds(projectWithRefs, 'cableMedia')).toContain('broken-yaml-cable');
    expect(reservedCatalogIds(projectWithRefs, 'cableMedia')).not.toContain('commented-out-cable');

    expect(reservedRackDesignIds(projectWithRefs)).toContain('custom-leaf-rack');
    expect(reservedRackDesignIds(projectWithRefs)).toContain('broken-yaml-rack-design');
    expect(reservedRackDesignIds(projectWithRefs)).toContain('standalone-rack-design');
    expect(reservedRackDesignIds(projectWithRefs)).not.toContain('commented-out-rack-design');

    expect(uniqueId('standalone-rack-design', reservedRackDesignIds(projectWithRefs))).toBe('standalone-rack-design-2');

    // Once the topologies and standalone layout references are removed, the IDs become free again:
    const clearedProject: Project = {
      ...emptyProject(),
      rackDesigns: [newDesign('other-design', 'Other design', 'network-42ru-600')],
    };
    expect(uniqueId('custom-leaf-sw', reservedCatalogIds(clearedProject, 'devices'))).toBe('custom-leaf-sw');
    expect(uniqueId('custom-leaf-optic', reservedCatalogIds(clearedProject, 'optics'))).toBe('custom-leaf-optic');
    expect(uniqueId('custom-half-cable', reservedCatalogIds(clearedProject, 'cableMedia'))).toBe('custom-half-cable');
    expect(uniqueId('custom-leaf-rack', reservedRackDesignIds(clearedProject))).toBe('custom-leaf-rack');
  });
});
