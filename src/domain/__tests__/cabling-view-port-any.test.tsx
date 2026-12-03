import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { SHIPPED_CATALOG } from './catalog-fixture';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { newCable } from '../optics/factory';
import type { CableMedia } from '../optics/types';
import type { DeviceDefinition } from '../device/types';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { planCable, usedConnectors } from '../design/cable-assign';
import { toggleCrossRack } from '../design/cross-rack';
import { designIssues } from '../design/issues';
import type { CableRun, RackDesign } from '../design/types';
import { CablingView, computeCablingLayout } from '../../features/designer/cabling-view';
import type { DesignEditor } from '../../features/designer/use-design-editor';
import { paint } from '../../theme/paint';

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
    this._className = String(v ?? '');
    this.classList.syncFrom(this._className);
  }

  get id(): string {
    return this.attrs.get('id') ?? '';
  }

  set id(v: string) {
    this.setAttribute('id', v);
  }

  setAttribute(name: string, value: string): void {
    const str = String(value);
    this.attrs.set(name, str);
    if (name === 'class') this.className = str;
    else if (name === 'disabled') this.disabled = true;
    else if (name === 'open') this.open = true;
    else if (name === 'value' && this.tagName !== 'OPTION') this._value = str;
    else if (name.startsWith('data-')) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
      this.dataset[camel] = str;
    }
  }

  setAttributeNS(_ns: string | null, name: string, value: string): void {
    this.setAttribute(name, value);
  }

  getAttribute(name: string): string | null {
    if (name === 'class') return this._className || null;
    return this.attrs.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    if (name === 'class') return Boolean(this._className);
    return this.attrs.has(name);
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === 'class') this.className = '';
    else if (name === 'disabled') this.disabled = false;
    else if (name === 'open') this.open = false;
  }

  focus(): void {
    this.ownerDocument.activeElement = this;
  }

  blur(): void {
    if (this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
  }

  matches(selector: string): boolean {
    return selector
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .some((part) => this.matchesSingle(part));
  }

  private matchesSingle(part: string): boolean {
    const attrMatch = /^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/.exec(part);
    if (attrMatch) {
      const [, attr, expected] = attrMatch;
      if (!this.hasAttribute(attr!)) return false;
      return expected === undefined || this.getAttribute(attr!) === expected;
    }
    if (part.startsWith('.')) return this.classList.contains(part.slice(1));
    const tagDot = /^([a-zA-Z0-9_-]+)\.([a-zA-Z0-9_-]+)$/.exec(part);
    if (tagDot) {
      return this.tagName.toLowerCase() === tagDot[1]!.toLowerCase() && this.classList.contains(tagDot[2]!);
    }
    return this.tagName.toLowerCase() === part.toLowerCase();
  }

  closest(selector: string): FakeElement | null {
    for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) {
      if (cur instanceof FakeElement && cur.matches(selector)) return cur;
    }
    return null;
  }

  queryAll(pred: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (n: FakeNode) => {
      for (const child of n.childNodes) {
        if (child instanceof FakeElement) {
          if (pred(child)) out.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return out;
  }

  click(): void {
    if (this.disabled) return;
    this.dispatch('click', { bubbles: true, button: 0 });
  }

  dispatch(type: string, init: DispatchInit = {}): FakeDomEvent {
    let stopped = false;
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
    const path: FakeEventTarget[] = [];
    for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) path.push(cur);
    path.push(this.ownerDocument.defaultView);
    for (let i = path.length - 1; i >= 0 && !stopped; i--) {
      ev.currentTarget = path[i]! as unknown as EventTarget;
      path[i]!.invokeListeners(type, true, ev);
    }
    ev.currentTarget = this as unknown as EventTarget;
    if (!stopped) this.invokeListeners(type, false, ev);
    if (ev.bubbles) {
      for (let i = 1; i < path.length && !stopped; i++) {
        ev.currentTarget = path[i]! as unknown as EventTarget;
        path[i]!.invokeListeners(type, false, ev);
      }
    }
    return ev;
  }
}

class FakeIFrameElement extends FakeElement {}

class FakeWindow extends FakeEventTarget {
  readonly document: FakeDocument;
  readonly HTMLIFrameElement = FakeIFrameElement;
  readonly HTMLElement = FakeElement;
  readonly HTMLInputElement = FakeElement;
  readonly HTMLTextAreaElement = FakeElement;
  readonly HTMLSelectElement = FakeElement;
  readonly HTMLDetailsElement = FakeElement;
  readonly SVGElement = FakeElement;

  constructor(doc: FakeDocument) {
    super();
    this.document = doc;
  }

  dispatch(type: string, init: DispatchInit = {}): FakeDomEvent {
    let stopped = false;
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
      target: this.document.body as unknown as EventTarget,
      srcElement: this.document.body as unknown as EventTarget,
      currentTarget: this as unknown as EventTarget,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        stopped = true;
      },
    };
    if (!stopped) this.invokeListeners(type, true, ev);
    if (!stopped) this.invokeListeners(type, false, ev);
    return ev;
  }
}

class FakeDocument extends FakeNode {
  readonly documentElement: FakeElement;
  readonly body: FakeElement;
  readonly defaultView: FakeWindow;
  readonly HTMLIFrameElement = FakeIFrameElement;
  oninput: unknown = null;
  onchange: unknown = null;
  activeElement: FakeElement | null = null;

  constructor() {
    super(9, '#document', null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
    this.activeElement = this.body;
    this.defaultView = new FakeWindow(this);
  }

  createElement(tag: string): FakeElement {
    if (tag.toLowerCase() === 'iframe') return new FakeIFrameElement('iframe', this);
    return new FakeElement(tag, this, false);
  }

  createElementNS(ns: string | null, tag: string): FakeElement {
    const isSvg = Boolean(ns && ns.includes('svg'));
    return new FakeElement(tag, this, isSvg);
  }

  createTextNode(text: string): FakeText {
    return new FakeText(text, this);
  }
}

const savedGlobals = new Map<string, unknown>();
let unmountActiveRoot: (() => Promise<void>) | null = null;

function installFakeDom() {
  const keys = [
    'IS_REACT_ACT_ENVIRONMENT',
    'window',
    'document',
    'HTMLElement',
    'SVGElement',
    'HTMLInputElement',
    'HTMLSelectElement',
    'HTMLTextAreaElement',
    'HTMLDetailsElement',
    'HTMLIFrameElement',
    'Element',
    'Node',
    'localStorage',
    'matchMedia',
    'getComputedStyle',
  ];
  const g = globalThis as Record<string, unknown>;
  for (const k of keys) {
    if (!savedGlobals.has(k)) savedGlobals.set(k, g[k]);
  }
  const doc = new FakeDocument();
  const win = doc.defaultView;
  const storageMap = new Map<string, string>();
  const storage = {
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
  const matchMedia = () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  });
  const getComputedStyle = () => ({
    fontFamily: 'sans-serif',
    getPropertyValue: () => '',
  });

  g.IS_REACT_ACT_ENVIRONMENT = true;
  g.window = win;
  g.document = doc;
  g.Node = FakeNode;
  g.Element = FakeElement;
  g.HTMLElement = FakeElement;
  g.SVGElement = FakeElement;
  g.HTMLInputElement = FakeElement;
  g.HTMLSelectElement = FakeElement;
  g.HTMLTextAreaElement = FakeElement;
  g.HTMLDetailsElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.localStorage = storage;
  g.matchMedia = matchMedia;
  g.getComputedStyle = getComputedStyle;
  (win as unknown as Record<string, unknown>).localStorage = storage;
  (win as unknown as Record<string, unknown>).matchMedia = matchMedia;
  (win as unknown as Record<string, unknown>).getComputedStyle = getComputedStyle;

  const container = doc.createElement('div');
  doc.body.appendChild(container);
  return { doc, win, container };
}

afterEach(async () => {
  if (unmountActiveRoot) {
    await unmountActiveRoot();
    unmountActiveRoot = null;
  }
  const g = globalThis as Record<string, unknown>;
  for (const [k, v] of savedGlobals.entries()) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
  savedGlobals.clear();
});

const noopEditor: DesignEditor = {
  addDevice: () => ({}),
  moveTo: () => undefined,
  setRepeat: () => undefined,
  updatePlacement: () => {},
  duplicatePlacement: () => ({}),
  removePlacement: () => {},
  addCable: () => '',
  addCables: () => [],
  updateCable: () => {},
  removeCable: () => {},
  setCrossRack: () => {},
  rename: () => {},
  setAbbr: () => {},
  pickBomItem: () => {},
  setSiAdjustable: () => {},
};

describe('Rack Designer Cabling view support for unbound (`Port: any`) and multi-cable (`Quantity > 1`) in-rack runs', () => {
  it('renders resolved `Port: any` cable lines, shades & highlights resolved connectors, shows hover status, and blocks Assign / Mark cross-rack on consumed ports in DesignerModule', async () => {
    const { win, container } = installFakeDom();
    const { createRoot } = await import('react-dom/client');
    const { useAppStore } = await import('../../state/store');
    const { DesignerModule } = await import('../../features/designer/designer-module');

    const prevState = useAppStore.getState();
    const prevProject = prevState.project;
    const prevSelected = prevState.selected;

    try {
      useAppStore.getState().setProject(emptyProject());
      const root = createRoot(container as unknown as Element);
      unmountActiveRoot = async () => {
        act(() => {
          root.unmount();
        });
      };

      await act(async () => {
        root.render(<DesignerModule />);
      });

      const getToolbarButtonByText = (text: string): FakeElement =>
        container.queryAll(
          (el) => el.tagName === 'BUTTON' && el.closest('.canvas-toolbar') !== null && el.textContent.trim() === text,
        )[0]!;

      const baseLegRect = (placementId: string, portRef: string): FakeElement =>
        container.queryAll(
          (el) => el.tagName === 'rect' && el.getAttribute('data-k') === `${placementId}|${portRef}|`,
        )[0]!;

      const basePolylines = (): FakeElement[] =>
        container.queryAll((el) => el.tagName === 'polyline' && el.hasAttribute('data-run'));

      const highlightedPolylines = (): FakeElement[] =>
        container.queryAll((el) => el.tagName === 'polyline' && el.getAttribute('stroke-width') === '3.5');

      const focusVeils = (): FakeElement[] =>
        container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('fill-opacity') === '0.6');

      const openCableCards = (): FakeElement[] =>
        container.queryAll((el) => el.tagName === 'DETAILS' && el.open);

      const barText = (): string =>
        container.queryAll((el) => el.classList.contains('cabling-bar'))[0]?.textContent ?? '';

      // 1. Create `New rack design` with `MGX Rack 48RU (PDU+SidePods)`
      act(() => {
        container
          .queryAll((el) => el.tagName === 'BUTTON' && el.closest('.sidebar-head') !== null && el.textContent.trim() === '+ New')[0]!
          .click();
      });
      const templateSelect = container.queryAll(
        (el) => el.tagName === 'SELECT' && el.closest('.sidebar') !== null,
      )[0]!;
      const mgxOpt = templateSelect.options.find((o) => o.textContent.includes('MGX Rack 48RU (PDU+SidePods)'))!;
      expect(mgxOpt).toBeDefined();
      act(() => {
        Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(templateSelect, mgxOpt.value);
        templateSelect.dispatch('change', { bubbles: true });
      });
      act(() => {
        container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Create')[0]!.click();
      });

      // 2. Double-click `48-port Console Server` (`CS1`) and `0U 3-Phase PDU 34.6kW 415V 60A` (`PDU1`)
      act(() => {
        container
          .queryAll((el) => el.classList.contains('palette-item') && el.textContent.includes('48-port Console Server'))[0]!
          .dispatch('dblclick', { bubbles: true });
      });
      act(() => {
        container
          .queryAll((el) => el.classList.contains('palette-item') && el.textContent.includes('0U 3-Phase PDU 34.6kW 415V 60A'))[0]!
          .dispatch('dblclick', { bubbles: true });
      });

      const design0 = useAppStore.getState().project.rackDesigns[0]!;
      const cs1 = design0.placements.find((p) => p.label === 'CS1')!;
      const pdu1 = design0.placements.find((p) => p.label === 'PDU1')!;
      expect(cs1).toBeDefined();
      expect(pdu1).toBeDefined();

      // 3. Open `Cables` tab, click `+ Cable`, pick `C13-C14 power cord`, and set `Quantity` to `2` (`PDU1 → CS1 · left · ×2`)
      act(() => {
        container
          .queryAll((el) => el.tagName === 'BUTTON' && el.closest('.inspector') !== null && el.textContent.trim().startsWith('Cables'))[0]!
          .click();
      });
      act(() => {
        container
          .queryAll((el) => el.tagName === 'BUTTON' && el.closest('.inspector') !== null && el.textContent.trim() === '+ Cable')[0]!
          .click();
      });

      const cableMediaSelect = container.queryAll(
        (el) => el.tagName === 'SELECT' && el.closest('.inspector') !== null && el.options.some((o) => o.value === 'power-c13-c14'),
      )[0]!;
      act(() => {
        Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(cableMediaSelect, 'power-c13-c14');
        cableMediaSelect.dispatch('change', { bubbles: true });
      });

      const qtyInput = container.queryAll(
        (el) => el.tagName === 'INPUT' && el.closest('.inspector') !== null && el.type === 'number' && !el.disabled,
      )[0]!;
      act(() => {
        Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(qtyInput, '2');
        qtyInput.dispatch('input', { bubbles: true });
      });

      const wiredDesign = useAppStore.getState().project.rackDesigns[0]!;
      expect(wiredDesign.cables).toHaveLength(1);
      const run = wiredDesign.cables[0]!;
      expect(run.quantity).toBe(2);
      expect(run.from[0]?.portRef).toBe('');
      expect(run.to[0]?.portRef).toBe('');
      expect(container.textContent).toContain('PDU1 → CS1 · left · ×2');
      expect(container.textContent).not.toContain('problem');

      // 4. Switch to `Cabling` view while `PDU1 → CS1 · left · ×2` is selected in `designer.right.cables`
      act(() => getToolbarButtonByText('Cabling').click());

      expect(basePolylines()).toHaveLength(2);
      expect(basePolylines().map((p) => p.getAttribute('data-run'))).toEqual([run.id, run.id]);
      expect(basePolylines().map((p) => p.getAttribute('data-asm'))).toEqual([`${run.id}#1`, `${run.id}#2`]);
      // The two assemblies run in separate nested channel lanes (distinct x coordinate at vertex 2).
      const laneXs = basePolylines().map((p) => p.getAttribute('points')!.split(' ')[2]!.split(',')[0]!);
      expect(new Set(laneXs).size).toBe(2);

      // Focus veil, highlighted polylines, and cabled connector fills are active immediately.
      expect(focusVeils()).toHaveLength(1);
      expect(highlightedPolylines()).toHaveLength(2);
      expect(baseLegRect(cs1.id, 'psu/1').getAttribute('fill')).not.toBe('none');
      expect(baseLegRect(cs1.id, 'psu/2').getAttribute('fill')).not.toBe('none');
      expect(baseLegRect(pdu1.id, 'bank-a-c13/1').getAttribute('fill')).not.toBe('none');
      expect(baseLegRect(pdu1.id, 'bank-a-c13/2').getAttribute('fill')).not.toBe('none');
      expect(baseLegRect(pdu1.id, 'bank-a-c13/3').getAttribute('fill')).toBe('none');

      // Hovering a consumed connector shows `· cabled`, and hovering each assembly polyline shows its resolved ports.
      act(() => {
        baseLegRect(cs1.id, 'psu/1').dispatch('pointerover', { bubbles: true });
      });
      expect(barText()).toContain('CS1 psu/1 · C14 · cabled');

      act(() => {
        basePolylines()[0]!.dispatch('pointerover', { bubbles: true });
      });
      expect(barText()).toContain('PDU1 bank-a-c13/1 ↔ CS1 psu/1');

      act(() => {
        basePolylines()[1]!.dispatch('pointerover', { bubbles: true });
      });
      expect(barText()).toContain('PDU1 bank-a-c13/2 ↔ CS1 psu/2');

      // Pressing Escape clears the highlight; clicking `CS1 psu/2` re-opens and highlights `PDU1 → CS1 · left · ×2`.
      act(() => {
        win.dispatch('keydown', { key: 'Escape' });
      });
      expect(focusVeils()).toHaveLength(0);
      expect(openCableCards()).toHaveLength(0);

      act(() => {
        baseLegRect(cs1.id, 'psu/2').dispatch('pointerdown', { bubbles: true, button: 0 });
        win.dispatch('pointerup', { bubbles: true });
      });
      expect(focusVeils()).toHaveLength(1);
      expect(highlightedPolylines()).toHaveLength(2);
      expect(openCableCards()).toHaveLength(1);
      expect(barText()).toContain('CS1 psu/2 is already connected');

      // 5. Clear, then click `PDU1 bank-a-c13/1` (or free `bank-a-c13/3`) and `CS1 psu/1` -> Assign is blocked (`already connected`), 0 problems!
      act(() => {
        container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Clear')[0]!.click();
      });
      act(() => {
        baseLegRect(pdu1.id, 'bank-a-c13/1').dispatch('pointerdown', { bubbles: true, button: 0 });
        win.dispatch('pointerup', { bubbles: true });
      });
      act(() => {
        baseLegRect(cs1.id, 'psu/1').dispatch('pointerdown', { bubbles: true, button: 0 });
        win.dispatch('pointerup', { bubbles: true });
      });

      const assignBtn = container.queryAll(
        (el) => el.tagName === 'BUTTON' && el.closest('.cabling-bar') !== null && el.textContent.trim().startsWith('Assign'),
      )[0]!;
      expect(assignBtn.disabled).toBe(true);
      expect(assignBtn.textContent.trim()).toBe('Assign');
      expect(barText()).toContain('PDU1 bank-a-c13/1 is already connected');

      // Even selecting a FREE PDU outlet (`bank-a-c13/3`) + consumed `CS1 psu/1` still blocks `Assign` (`CS1 psu/1 is already connected`).
      act(() => {
        container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Clear')[0]!.click();
      });
      act(() => {
        baseLegRect(pdu1.id, 'bank-a-c13/3').dispatch('pointerdown', { bubbles: true, button: 0 });
        win.dispatch('pointerup', { bubbles: true });
      });
      act(() => {
        baseLegRect(cs1.id, 'psu/1').dispatch('pointerdown', { bubbles: true, button: 0 });
        win.dispatch('pointerup', { bubbles: true });
      });
      expect(assignBtn.disabled).toBe(true);
      expect(barText()).toContain('CS1 psu/1 is already connected');
      expect(useAppStore.getState().project.rackDesigns[0]!.cables).toHaveLength(1);
      expect(container.textContent).not.toContain('problem');

      // Attempting `Mark cross-rack` while consumed `CS1 psu/1` is selected is rejected with `has an in-rack cable`.
      act(() => {
        container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Mark cross-rack')[0]!.click();
      });
      expect(barText()).toContain('psu/1 has an in-rack cable');
      expect(useAppStore.getState().project.rackDesigns[0]!.crossRack ?? []).toHaveLength(0);
    } finally {
      if (unmountActiveRoot) {
        await unmountActiveRoot();
        unmountActiveRoot = null;
      }
      useAppStore.setState({ project: prevProject, selected: prevSelected });
    }
  });

  it('expands `Port: any` conversion trunks, reversed breakouts, `Repeat > 1` stacks, cross-rack reservations, cable filters, and over-length / over-capacity diagnostics', () => {
    const conversion4x6: CableMedia = {
      ...newCable('conv-4xmpo12-6xmpo8-smf'),
      name: '4x MPO-12F to 6x MPO-8F SMF conversion trunk (48F)',
      type: 'fiber-sm',
      mapping: 'straight',
      ends: {
        a: { count: 4, connector: 'MPO-12', gender: 'female', fibers: 12 },
        b: { count: 6, connector: 'MPO-8', gender: 'female', fibers: 8 },
      },
    };
    const breakout4x100: CableMedia = {
      ...newCable('brk-400g-4x100g-aec'),
      name: '400G QSFP-DD to 4x100G QSFP28 AEC',
      type: 'aec',
      speedGbps: 400,
      maxLengthM: 5,
      ends: {
        a: { count: 1, connector: 'QSFP-DD' },
        b: { count: 4, connector: 'QSFP28' },
      },
    };
    const baseTray = SHIPPED_CATALOG.devices.find((d) => d.id === 'gpu-tray-1ru-lc-4x800g')!;
    const qsfp28Tray: DeviceDefinition = {
      ...baseTray,
      id: 'compute-tray-4x100g-qsfp28',
      name: '1RU Compute Tray (4x100G QSFP28)',
      repeatable: true,
      ports: [
        {
          id: 'nic',
          label: 'NIC',
          role: 'data',
          formFactor: 'QSFP28',
          count: 4,
          speedGbps: 100,
          lanes: 4,
          face: 'front',
          rows: 1,
          breakoutModes: [],
        },
      ],
      breakoutProfiles: [],
      defaultProfileId: undefined,
    };

    const lib = new Library(SHIPPED_CATALOG, {
      ...emptyProject(),
      devices: [qsfp28Tray],
      cableMedia: [conversion4x6, breakout4x100],
    });

    // 1. `Port: any` conversion trunk (`quantity: 2`) with `SW1 osfp/1..2` marked cross-rack:
    //    skips `osfp/1..2`, wires `osfp/3..10` <-> `PP1 fc1/1..12` (2 assemblies × 8 fiber pairs = 16 polylines).
    let convDesign = newDesign('d-conv', 'Conversion Rack', 'network-42ru-600');
    convDesign.placements.push(
      newPlacement('pp1', 'fiber-housing-2ru-96xmpo8', 'PP1', { kind: 'rack', position: 40, face: 'front' }),
      {
        ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 20, face: 'front' }),
        groupSettings: { osfp: { opticId: 'osfp-800g-dr4-ihs' } },
      },
    );
    convDesign = {
      ...convDesign,
      crossRack: toggleCrossRack(
        convDesign,
        [
          { placementId: 'sw1', portRef: 'osfp/1' },
          { placementId: 'sw1', portRef: 'osfp/2' },
        ],
        lib,
      ).crossRack,
      cables: [
        {
          id: 'c-conv-2',
          mediaId: conversion4x6.id,
          route: 'left',
          quantity: 2,
          from: [{ placementId: 'sw1', portRef: '' }],
          to: [{ placementId: 'pp1', portRef: '' }],
        },
      ],
    };

    expect(designIssues(lib, convDesign).count).toBe(0);
    const convLayout = computeCablingLayout(lib, convDesign, ['front', 'rear']);
    expect(convLayout.lines).toHaveLength(16);
    expect(convLayout.lines.every((l) => l.runId === 'c-conv-2')).toBe(true);
    expect(convLayout.cross.has('sw1|osfp/1|1')).toBe(true);
    expect(convLayout.cross.has('sw1|osfp/2|1')).toBe(true);
    expect(convLayout.used.has('sw1|osfp/1|1')).toBe(false);
    expect(convLayout.used.has('sw1|osfp/2|1')).toBe(false);
    for (let i = 3; i <= 10; i++) {
      expect(convLayout.used.get(`sw1|osfp/${i}|1`)).toBe('c-conv-2');
    }
    for (let i = 1; i <= 12; i++) {
      expect(convLayout.used.get(`pp1|fc1/${i}|1`)).toBe('c-conv-2');
    }

    // Hiding the cable media via `ViewFilter` omits polylines while preserving cabled connector occupancy & fills.
    const filteredLayout = computeCablingLayout(lib, convDesign, ['front', 'rear'], {
      hiddenDevices: new Set(),
      hiddenCables: new Set([conversion4x6.id]),
    });
    expect(filteredLayout.lines).toHaveLength(0);
    expect(filteredLayout.used.get('sw1|osfp/3|1')).toBe('c-conv-2');
    const filteredMarkup = renderToStaticMarkup(
      <CablingView
        lib={lib}
        design={convDesign}
        editor={noopEditor}
        filter={{ hiddenDevices: new Set(), hiddenCables: new Set([conversion4x6.id]) }}
        onSelectCable={() => {}}
      />,
    );
    expect((filteredMarkup.match(/<polyline\b/g) ?? []).length).toBe(0);

    // 2. Reversed `1 -> 4` breakout (`from` = repeatable `Repeat = 2` `SRV1..2` QSFP28 stack, `to` = `SW1` 4x100G QSFP-DD, `quantity: 2`):
    //    expands to 8 fan-out lines across `srv1` (`nic/1..4`) and `srv1@2` (`nic/1..4`) -> `sw1` (`qsfpdd/1..2`), and rejects `planCable` on consumed ports.
    const brkDesign = newDesign('d-brk', 'Breakout Rack', 'network-48ru-600');
    brkDesign.placements.push(
      {
        ...newPlacement('srv1', qsfp28Tray.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
        repeat: 2,
      },
      {
        ...newPlacement('sw1', 'switch-32x400g-qsfpdd', 'SW1', { kind: 'rack', position: 10, face: 'front' }),
        portSettings: {
          'qsfpdd/1': { mode: '4x100G', reach: 'AEC' },
          'qsfpdd/2': { mode: '4x100G', reach: 'AEC' },
          'qsfpdd/3': { mode: '4x100G', reach: 'AEC' },
        },
      },
    );
    const brkRun: CableRun = {
      id: 'c-brk',
      mediaId: breakout4x100.id,
      route: 'right',
      quantity: 2,
      from: [{ placementId: 'srv1', portRef: '' }],
      to: [{ placementId: 'sw1', portRef: '' }],
    };
    brkDesign.cables.push(brkRun);

    const brkLayout = computeCablingLayout(lib, brkDesign, ['front']);
    expect(brkLayout.lines).toHaveLength(8);
    expect(usedConnectors(brkDesign, lib).get('srv1|nic/1|')).toBe('c-brk');
    expect(usedConnectors(brkDesign, lib).get('srv1@2|nic/4|')).toBe('c-brk');
    expect(usedConnectors(brkDesign, lib).get('sw1|qsfpdd/1|')).toBe('c-brk');
    expect(usedConnectors(brkDesign, lib).get('sw1|qsfpdd/2|')).toBe('c-brk');
    expect(usedConnectors(brkDesign, lib).has('sw1|qsfpdd/3|')).toBe(false);

    const conflictPlan = planCable(
      lib,
      brkDesign,
      [{ placementId: 'sw1', portRef: 'qsfpdd/1' }],
      [1, 2, 3, 4].map((i) => ({ placementId: 'srv1', portRef: `nic/${i}` })),
      breakout4x100.id,
      'left',
    );
    expect(conflictPlan.error).toBe('qsfpdd/1 is already connected');
    expect(toggleCrossRack(brkDesign, [{ placementId: 'srv1@2', portRef: 'nic/2' }], lib).error).toBe(
      'nic/2 has an in-rack cable',
    );
    // Free `sw1|qsfpdd/3` can still be marked cross-rack without disturbing `c-brk`.
    expect(toggleCrossRack(brkDesign, [{ placementId: 'sw1', portRef: 'qsfpdd/3' }], lib).error).toBeUndefined();

    // 3. Over-length `Port: any` run still draws resolved lines and colors them in `paint.danger`;
    //    over-capacity `Port: any` run (`quantity: 10` > 8 NIC ports) draws 0 phantom lines.
    const overLenDesign: RackDesign = {
      ...brkDesign,
      cables: [{ ...brkRun, lengthM: 8 }],
    };
    const overLenLayout = computeCablingLayout(lib, overLenDesign, ['front']);
    expect(overLenLayout.lines).toHaveLength(8);
    expect(overLenLayout.runColor.get('c-brk')).toBe(paint.danger);

    const overCapDesign: RackDesign = {
      ...brkDesign,
      cables: [{ ...brkRun, quantity: 10 }],
    };
    const overCapLayout = computeCablingLayout(lib, overCapDesign, ['front']);
    expect(overCapLayout.lines).toHaveLength(0);
    expect(overCapLayout.used.size).toBe(0);
  });
});
