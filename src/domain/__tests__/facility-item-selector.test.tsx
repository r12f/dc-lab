import { act, useState } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { SHIPPED_CATALOG, emptyProjectWithTestDevices, CATALOG_DEVICE_FIXTURES } from './catalog-fixture';
import { Library } from '../library/library';
import { buildLayoutDerived } from '../layout/derived';
import { newFacility, newLayout, withColo } from '../layout/factory';
import { buildDcBomGroups } from '../layout/metrics';
import type { DcLayout } from '../layout/types';
import type { LayoutSelection } from '../../features/layout/selection';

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
  dataset: Record<string, string> = {};
  attrs = new Map<string, string>();
  disabled = false;
  checked = false;
  defaultSelected = false;
  multiple = false;
  placeholder = '';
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
    this.attrs.set('class', String(v));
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
  setAttribute(name: string, val: string): void {
    const str = String(val);
    this.attrs.set(name, str);
    if (name === 'disabled') this.disabled = true;
    else if (name === 'value') this._value = str;
    else if (name === 'type') this.type = str;
    else if (name === 'placeholder') this.placeholder = str;
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === 'disabled') this.disabled = false;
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
    return { x: 0, y: 0, left: 0, top: 0, right: 900, bottom: 600, width: 900, height: 600, toJSON: () => ({}) };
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
    'HTMLSelectElement',
    'HTMLTextAreaElement',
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
  win.HTMLElement = FakeElement;
  win.HTMLInputElement = FakeElement;
  win.HTMLSelectElement = FakeElement;
  win.HTMLTextAreaElement = FakeElement;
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
  g.IS_REACT_ACT_ENVIRONMENT = true;
  return { doc, container };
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
});

describe('DC Layout facility catalog item selector ((none) clearing & multi-selection mixed state)', () => {
  const cduSidecar = CATALOG_DEVICE_FIXTURES.find((d) => d.id === 'cdu-in-row-sidecar-110kw')!;
  const inRowChiller = CATALOG_DEVICE_FIXTURES.find((d) => d.id === 'chiller-in-row')!;
  const floorPdu = CATALOG_DEVICE_FIXTURES.find((d) => d.id === 'dc-pdu-floor')!;

  it('clears Cooling item to (none) on single selection and shows mixed on multi-selection until cleared or unified', async () => {
    const { container } = installFakeDom();
    const { createRoot } = await import('react-dom/client');
    const { useAppStore } = await import('../../state/store');
    const { LayoutCanvas } = await import('../../features/layout/layout-canvas');
    const { LayoutInspector } = await import('../../features/layout/layout-inspector');
    const { LayoutToolbar } = await import('../../features/layout/layout-toolbar');
    const { useLayoutEditor } = await import('../../features/layout/use-layout-editor');
    const initialProject = useAppStore.getState().project;
    resetStoreFn = () => useAppStore.getState().setProject(initialProject);

    const layoutInit: DcLayout = newLayout('dc-1', 'New DC layout');
    useAppStore.getState().setProject({ ...emptyProjectWithTestDevices(), layouts: [layoutInit] });

    let setSelExternal!: (sel: LayoutSelection | undefined) => void;

    function FloorPlanHarness() {
      const project = useAppStore((s) => s.project);
      const lib = new Library(SHIPPED_CATALOG, project);
      const layout = project.layouts[0]!;
      const coloId = layout.colos[0]!.id;
      const derived = buildLayoutDerived(lib, () => undefined, layout);
      const editor = useLayoutEditor(lib, () => undefined, layout, coloId);
      const [sel, setSel] = useState<LayoutSelection | undefined>();
      setSelExternal = setSel;
      return (
        <div>
          <LayoutToolbar layout={layout} coloId={coloId} editor={editor} selection={sel} onSelect={setSel} />
          <LayoutCanvas lib={lib} designs={() => undefined} layout={layout} derived={derived} coloId={coloId} editor={editor} selection={sel} onSelect={setSel} />
          <LayoutInspector lib={lib} designs={() => undefined} layout={layout} derived={derived} coloId={coloId} editor={editor} selection={sel} onSelect={setSel} />
        </div>
      );
    }

    activeRoot = createRoot(container as unknown as Element);
    act(() => {
      activeRoot!.render(<FloorPlanHarness />);
    });

    const nativeValueSetter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!;
    const labelCaption = (lbl: FakeElement): string =>
      (lbl.querySelector('span')?.textContent ?? lbl.firstChild?.textContent ?? '').trim();

    const findSelectByLabel = (exactLabel: string): FakeElement => {
      const lbl = container.queryAll((el) => el.tagName === 'LABEL' && labelCaption(el) === exactLabel)[0];
      if (!lbl) throw new Error(`Select label "${exactLabel}" not found`);
      const sel = lbl.querySelector('select');
      if (!sel) throw new Error(`<select> under "${exactLabel}" not found`);
      return sel;
    };

    const selectedOptionLabel = (sel: FakeElement): string => {
      const opt = sel.options.find((o) => o.selected) ?? sel.options[0];
      return opt?.textContent ?? '';
    };

    const findPowerLabelCaption = (): string => {
      const lbl = container.queryAll(
        (el) => el.tagName === 'LABEL' && labelCaption(el).startsWith('Max power kW'),
      )[0];
      if (!lbl) throw new Error('Max power kW label not found');
      return labelCaption(lbl);
    };

    const changeSelect = (selectEl: FakeElement, nextValue: string) => {
      act(() => {
        selectEl.focus();
        nativeValueSetter.call(selectEl, nextValue);
        selectEl.dispatch('change', { bubbles: true });
        selectEl.blur();
      });
    };

    const addCoolingViaToolbar = () => {
      const addTrigger = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('+ Add'))[0]!;
      act(() => {
        addTrigger.dispatch('click', { bubbles: true });
      });
      const coolingItem = container.queryAll(
        (el) => el.tagName === 'BUTTON' && (el.firstChild?.textContent ?? '').startsWith('Cooling'),
      )[0]!;
      act(() => {
        coolingItem.dispatch('click', { bubbles: true });
      });
    };

    const currentLayout = () => useAppStore.getState().project.layouts[0]!;
    const currentBomItems = () => {
      const lib = new Library(SHIPPED_CATALOG, useAppStore.getState().project);
      return buildDcBomGroups(lib, () => undefined, currentLayout()).dc.facilities.map((l) => l.item);
    };

    // 1. Add CRAH 1: defaults to Cooling item = (none), no item max power suffix, empty facility BOM.
    addCoolingViaToolbar();
    const crah1Id = currentLayout().colos[0]!.facilities[0]!.id;
    expect(selectedOptionLabel(findSelectByLabel('Cooling item'))).toBe('(none)');
    expect(findSelectByLabel('Cooling item').options.map((o) => o.textContent)).not.toContain('mixed');
    expect(findPowerLabelCaption()).toBe('Max power kW');
    expect(currentBomItems()).toEqual([]);

    // 2. Assign 110 kW CDU sidecar to CRAH 1: shows item max power suffix and adds Qty 1 to DC BOM.
    changeSelect(findSelectByLabel('Cooling item'), cduSidecar.id);
    expect(currentLayout().colos[0]!.facilities[0]!.deviceId).toBe(cduSidecar.id);
    expect(selectedOptionLabel(findSelectByLabel('Cooling item'))).toBe(cduSidecar.name);
    expect(findPowerLabelCaption()).toBe('Max power kW (item: 110)');
    expect(currentBomItems()).toEqual([cduSidecar.name]);
    expect(container.textContent).toContain(cduSidecar.name);

    // 3. Select (none) on CRAH 1: clears deviceId to undefined, removes (item: 110), and removes from DC BOM.
    changeSelect(findSelectByLabel('Cooling item'), '');
    expect(currentLayout().colos[0]!.facilities[0]!.deviceId).toBeUndefined();
    expect(selectedOptionLabel(findSelectByLabel('Cooling item'))).toBe('(none)');
    expect(findPowerLabelCaption()).toBe('Max power kW');
    expect(currentBomItems()).toEqual([]);

    // 4. Re-assign CDU sidecar to CRAH 1, add CRAH 2 (defaults to (none)), and multi-select both facilities:
    //    Cooling item MUST display "mixed" (not "(none)"), and choosing "(none)" clears all selected facilities.
    changeSelect(findSelectByLabel('Cooling item'), cduSidecar.id);
    addCoolingViaToolbar();
    const crah2Id = currentLayout().colos[0]!.facilities[1]!.id;
    expect(currentLayout().colos[0]!.facilities[1]!.deviceId).toBeUndefined();

    act(() => {
      setSelExternal({ kind: 'facility', ids: [crah1Id, crah2Id] });
    });
    expect(container.textContent).toContain('2 facilities — changes apply to all');
    expect(selectedOptionLabel(findSelectByLabel('Cooling item'))).toBe('mixed');
    expect(currentBomItems()).toEqual([cduSidecar.name]);

    const pastBeforeBatchClear = useAppStore.getState().past.length;
    changeSelect(findSelectByLabel('Cooling item'), '');
    expect(useAppStore.getState().past).toHaveLength(pastBeforeBatchClear + 1);
    expect(currentLayout().colos[0]!.facilities.map((f) => f.deviceId)).toEqual([undefined, undefined]);
    // Both facilities now share (none): dropdown shows "(none)", NOT "mixed".
    expect(selectedOptionLabel(findSelectByLabel('Cooling item'))).toBe('(none)');
    expect(findSelectByLabel('Cooling item').options.map((o) => o.textContent)).not.toContain('mixed');
    expect(currentBomItems()).toEqual([]);

    // Single Undo restores CRAH 1's CDU item and CRAH 2's (none), returning Cooling item to "mixed".
    const undoBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Undo')[0]!;
    act(() => {
      undoBtn.dispatch('click', { bubbles: true });
    });
    expect(currentLayout().colos[0]!.facilities.map((f) => f.deviceId)).toEqual([cduSidecar.id, undefined]);
    expect(selectedOptionLabel(findSelectByLabel('Cooling item'))).toBe('mixed');
    expect(currentBomItems()).toEqual([cduSidecar.name]);

    // 5. Multi-selection with two different catalog items also displays "mixed", can unify to one item, and clear back to (none).
    act(() => {
      setSelExternal({ kind: 'facility', ids: [crah2Id] });
    });
    changeSelect(findSelectByLabel('Cooling item'), inRowChiller.id);
    act(() => {
      setSelExternal({ kind: 'facility', ids: [crah1Id, crah2Id] });
    });
    expect(selectedOptionLabel(findSelectByLabel('Cooling item'))).toBe('mixed');

    changeSelect(findSelectByLabel('Cooling item'), cduSidecar.id);
    expect(currentLayout().colos[0]!.facilities.map((f) => f.deviceId)).toEqual([cduSidecar.id, cduSidecar.id]);
    expect(selectedOptionLabel(findSelectByLabel('Cooling item'))).toBe(cduSidecar.name);
    expect(findSelectByLabel('Cooling item').options.map((o) => o.textContent)).not.toContain('mixed');

    changeSelect(findSelectByLabel('Cooling item'), '');
    expect(currentLayout().colos[0]!.facilities.map((f) => f.deviceId)).toEqual([undefined, undefined]);
    expect(selectedOptionLabel(findSelectByLabel('Cooling item'))).toBe('(none)');
  });

  it('clears DC PDU item to (none) on single selection and shows mixed across assigned + unassigned PDUs', async () => {
    const { container } = installFakeDom();
    const { createRoot } = await import('react-dom/client');
    const { useAppStore } = await import('../../state/store');
    const { LayoutInspector } = await import('../../features/layout/layout-inspector');
    const { useLayoutEditor } = await import('../../features/layout/use-layout-editor');
    const initialProject = useAppStore.getState().project;
    resetStoreFn = () => useAppStore.getState().setProject(initialProject);

    const ratedFloorPdu = {
      ...floorPdu,
      id: 'dc-pdu-floor-500kw',
      name: 'DC Floor PDU 500kW',
      power: { ...floorPdu.power, capacityW: 500_000 },
    };
    const pdu1 = { ...newFacility('pdu-1', 'pdu', 0, 0, 'PDU 1'), deviceId: ratedFloorPdu.id };
    const pdu2 = newFacility('pdu-2', 'pdu', 1600, 0, 'PDU 2');
    const layoutInit: DcLayout = withColo(newLayout('dc-pdu-test', 'PDU Test'), {
      facilities: [pdu1, pdu2],
    });
    useAppStore.getState().setProject({
      ...emptyProjectWithTestDevices(),
      devices: [...CATALOG_DEVICE_FIXTURES, ratedFloorPdu],
      layouts: [layoutInit],
    });

    let setSelExternal!: (sel: LayoutSelection | undefined) => void;

    function PduHarness() {
      const project = useAppStore((s) => s.project);
      const lib = new Library(SHIPPED_CATALOG, project);
      const layout = project.layouts[0]!;
      const coloId = layout.colos[0]!.id;
      const derived = buildLayoutDerived(lib, () => undefined, layout);
      const editor = useLayoutEditor(lib, () => undefined, layout, coloId);
      const [sel, setSel] = useState<LayoutSelection | undefined>({ kind: 'facility', ids: ['pdu-1'] });
      setSelExternal = setSel;
      return (
        <LayoutInspector
          lib={lib}
          designs={() => undefined}
          layout={layout}
          derived={derived}
          coloId={coloId}
          editor={editor}
          selection={sel}
          onSelect={setSel}
        />
      );
    }

    activeRoot = createRoot(container as unknown as Element);
    act(() => {
      activeRoot!.render(<PduHarness />);
    });

    const nativeValueSetter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!;
    const labelCaption = (lbl: FakeElement): string =>
      (lbl.querySelector('span')?.textContent ?? lbl.firstChild?.textContent ?? '').trim();

    const findPduSelect = (): FakeElement => {
      const lbl = container.queryAll((el) => el.tagName === 'LABEL' && labelCaption(el) === 'DC PDU item')[0];
      if (!lbl) throw new Error('DC PDU item label not found');
      return lbl.querySelector('select')!;
    };
    const selectedOptionLabel = (sel: FakeElement): string =>
      (sel.options.find((o) => o.selected) ?? sel.options[0])?.textContent ?? '';

    const changeSelect = (selectEl: FakeElement, nextValue: string) => {
      act(() => {
        selectEl.focus();
        nativeValueSetter.call(selectEl, nextValue);
        selectEl.dispatch('change', { bubbles: true });
        selectEl.blur();
      });
    };

    const currentBomItems = () => {
      const lib = new Library(SHIPPED_CATALOG, useAppStore.getState().project);
      return buildDcBomGroups(lib, () => undefined, useAppStore.getState().project.layouts[0]!).dc.facilities.map(
        (l) => l.item,
      );
    };

    expect(selectedOptionLabel(findPduSelect())).toBe(ratedFloorPdu.name);
    expect(container.textContent).toContain('Max power kW (item: 500)');
    expect(currentBomItems()).toEqual([ratedFloorPdu.name]);

    // Single PDU: selecting (none) clears deviceId, removes item capacity suffix, and removes from DC BOM.
    changeSelect(findPduSelect(), '');
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.facilities[0]!.deviceId).toBeUndefined();
    expect(selectedOptionLabel(findPduSelect())).toBe('(none)');
    expect(container.textContent).not.toContain('(item: 500)');
    expect(currentBomItems()).toEqual([]);

    // Re-assign PDU 1 (shipped dc-pdu-floor), multi-select PDU 1 + PDU 2 ((none)): shows "mixed", then (none) clears both.
    changeSelect(findPduSelect(), floorPdu.id);
    expect(currentBomItems()).toEqual([floorPdu.name]);
    act(() => {
      setSelExternal({ kind: 'facility', ids: ['pdu-1', 'pdu-2'] });
    });
    expect(selectedOptionLabel(findPduSelect())).toBe('mixed');

    changeSelect(findPduSelect(), '');
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.facilities.map((f) => f.deviceId)).toEqual([
      undefined,
      undefined,
    ]);
    expect(selectedOptionLabel(findPduSelect())).toBe('(none)');
    expect(currentBomItems()).toEqual([]);
  });
});
