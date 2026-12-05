import { act, useState } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { SHIPPED_CATALOG } from './catalog-fixture';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { newAisle, newCrossAisle, newFacility, newLayout, newRow, newTray, withColo } from '../layout/factory';
import { addTrayOver, canAddFloatingTray, canAddTray } from '../layout/insert';
import type { DcLayout } from '../layout/types';
import { useAppStore } from '../../state/store';
import { LayoutInspector } from '../../features/layout/layout-inspector';
import { LayoutToolbar } from '../../features/layout/layout-toolbar';
import type { LayoutSelection } from '../../features/layout/selection';
import { useLayoutEditor } from '../../features/layout/use-layout-editor';

interface FakeDomEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented: boolean;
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
    return this.props.get(name) ?? '';
  }
  removeProperty(name: string): string {
    const prev = this.getPropertyValue(name);
    this.props.delete(name);
    delete this[name];
    return prev;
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

  addEventListener(type: string, fn: Listener, opts?: boolean | { capture?: boolean }): void {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, capture });
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, fn: Listener, opts?: boolean | { capture?: boolean }): void {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.findIndex((l) => l.fn === fn && l.capture === capture);
    if (idx >= 0) list.splice(idx, 1);
  }

  invokeListeners(type: string, capture: boolean, ev: FakeDomEvent): void {
    const list = [...(this.listeners.get(type) ?? [])];
    for (const entry of list) {
      if (entry.capture === capture) entry.fn(ev);
    }
  }

  dispatch(type: string, init: Partial<FakeDomEvent> = {}): FakeDomEvent {
    const chain: FakeNode[] = [];
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
    for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) chain.push(cur);
    let stopped = false;
    const ev: FakeDomEvent = {
      type,
      bubbles: init.bubbles ?? true,
      cancelable: init.cancelable ?? true,
      defaultPrevented: false,
      target: this,
      srcElement: this,
      currentTarget: null,
      preventDefault() {
        if (this.cancelable) this.defaultPrevented = true;
      },
      stopPropagation() {
        stopped = true;
      },
    };
    for (let i = chain.length - 1; i >= 0 && !stopped; i -= 1) {
      ev.currentTarget = chain[i];
      chain[i].invokeListeners(type, true, ev);
    }
    for (let i = 0; i < chain.length && !stopped; i += 1) {
      ev.currentTarget = chain[i];
      chain[i].invokeListeners(type, false, ev);
    }
    return ev;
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
  className = '';
  type = '';
  placeholder = '';
  oninput: unknown = null;
  onchange: unknown = null;
  readonly style = new FakeStyle();
  disabled = false;
  selected = false;
  private _value = '';
  private attrs = new Map<string, string>();

  constructor(tag: string, ownerDocument: FakeDocument) {
    const normalized = tag.toUpperCase();
    super(1, normalized, ownerDocument);
    this.tagName = normalized;
    this.type = normalized === 'INPUT' ? 'text' : '';
  }

  get value(): string {
    if (this.tagName === 'SELECT') {
      const sel = this.options.find((o) => o.selected);
      if (sel) return sel.value;
    }
    return this._value;
  }

  set value(v: string) {
    const str = String(v);
    this._value = str;
    if (this.tagName === 'SELECT') {
      for (const o of this.options) {
        o.selected = o.value === str;
      }
    }
  }

  get options(): FakeElement[] {
    return this.childNodes.filter((c): c is FakeElement => c instanceof FakeElement && c.tagName === 'OPTION');
  }

  setAttribute(name: string, value: string): void {
    const str = String(value);
    this.attrs.set(name, str);
    if (name === 'class') this.className = str;
    else if (name === 'disabled') this.disabled = true;
    else if (name === 'type') this.type = str;
    else if (name === 'value') this._value = str;
    else if (name === 'placeholder') this.placeholder = str;
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === 'class') this.className = '';
    else if (name === 'disabled') this.disabled = false;
    else if (name === 'placeholder') this.placeholder = '';
  }

  queryAll(pred: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (n: FakeNode) => {
      if (n instanceof FakeElement && pred(n)) out.push(n);
      for (const c of n.childNodes) walk(c);
    };
    walk(this);
    return out;
  }
}

class FakeIFrameElement extends FakeElement {}

class FakeDocument extends FakeNode {
  readonly body: FakeElement;
  readonly documentElement: FakeElement;
  activeElement: FakeElement | null = null;
  oninput: unknown = null;
  onchange: unknown = null;
  readonly defaultView: Record<string, unknown>;

  constructor() {
    super(9, '#document', null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
    this.defaultView = {
      document: this,
      Node: FakeNode,
      HTMLElement: FakeElement,
      HTMLInputElement: FakeElement,
      HTMLSelectElement: FakeElement,
      HTMLIFrameElement: FakeIFrameElement,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  createElementNS(_ns: string, tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  createTextNode(text: string): FakeText {
    return new FakeText(text, this);
  }
}

describe('DC Layout BatchNumber editing & + Add -> Tray aisle availability', () => {
  let activeRoot: Root | null = null;
  const g = globalThis as Record<string, unknown>;
  const initialStoreProject = useAppStore.getState().project;

  afterEach(() => {
    if (activeRoot) {
      act(() => {
        activeRoot!.unmount();
      });
      activeRoot = null;
    }
    useAppStore.getState().setProject(initialStoreProject);
    delete g.document;
    delete g.window;
    delete g.Node;
    delete g.HTMLElement;
    delete g.HTMLInputElement;
    delete g.HTMLSelectElement;
    delete g.HTMLIFrameElement;
    delete g.IS_REACT_ACT_ENVIRONMENT;
  });

  it('distinguishes unset single/shared optional Max power kW from mixed, allows Backspace clearing and replacement typing, and preserves negative tray offsets', async () => {
    const doc = new FakeDocument();
    g.IS_REACT_ACT_ENVIRONMENT = true;
    g.document = doc;
    g.window = doc.defaultView;
    g.Node = FakeNode;
    g.HTMLElement = FakeElement;
    g.HTMLInputElement = FakeElement;
    g.HTMLSelectElement = FakeElement;
    g.HTMLIFrameElement = FakeIFrameElement;

    const { createRoot } = await import('react-dom/client');
    const container = doc.createElement('div');
    doc.body.appendChild(container);
    activeRoot = createRoot(container as unknown as Element);

    const layoutInit: DcLayout = withColo(newLayout('l1', 'Hall 1'), {
      rows: [newRow('r1', 'Row 1')],
      aisles: [newAisle('a1')],
      sequence: ['r1', 'a1'],
      trays: [newTray('t1', 'a1')],
      facilities: [
        newFacility('pdu-1', 'pdu', 200, 200, 'PDU 1'),
        { ...newFacility('pdu-2', 'pdu', 1600, 200, 'PDU 2'), capacityKw: 600 },
      ],
    });

    const proj = { ...emptyProject(), layouts: [layoutInit] };
    useAppStore.getState().setProject(proj);

    let setSelExternal!: (sel: LayoutSelection | undefined) => void;

    function Harness() {
      const project = useAppStore((s) => s.project);
      const lib = new Library(SHIPPED_CATALOG, project);
      const layout = project.layouts[0]!;
      const editor = useLayoutEditor(lib, () => undefined, layout);
      const [sel, setSel] = useState<LayoutSelection | undefined>({ kind: 'facility', ids: ['pdu-1'] });
      setSelExternal = setSel;
      return (
        <div>
          <LayoutToolbar layout={layout} editor={editor} selection={sel} onSelect={setSel} />
          <LayoutInspector lib={lib} designs={() => undefined} layout={layout} editor={editor} selection={sel} onSelect={setSel} />
        </div>
      );
    }

    act(() => {
      activeRoot!.render(<Harness />);
    });

    const findInputByLabel = (prefix: string): FakeElement => {
      const lbl = container.queryAll(
        (el) => el.tagName === 'LABEL' && (el.firstChild?.textContent ?? '').startsWith(prefix),
      )[0];
      if (!lbl) throw new Error(`Label starting with "${prefix}" not found`);
      const input = lbl.queryAll((el) => el.tagName === 'INPUT')[0];
      if (!input) throw new Error(`Input under "${prefix}" not found`);
      return input;
    };

    const nativeValueSetter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!;
    const typeValue = (input: FakeElement, next: string) => {
      act(() => {
        doc.activeElement = input;
        input.dispatch('focus', { bubbles: false });
        input.dispatch('focusin');
        nativeValueSetter.call(input, next);
        input.dispatch('input');
        input.dispatch('change');
      });
    };

    // 1. Single PDU with unset capacityKw: placeholder is NOT "mixed", typing 450 sets capacityKw, Backspace clears to undefined.
    const maxPowerInput = findInputByLabel('Max power kW');
    expect(maxPowerInput.value).toBe('');
    expect(maxPowerInput.placeholder).toBe('');

    typeValue(maxPowerInput, '4');
    typeValue(maxPowerInput, '45');
    typeValue(maxPowerInput, '450');
    expect(maxPowerInput.value).toBe('450');
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.facilities[0]!.capacityKw).toBe(450);

    // Backspace digit-by-digit all the way to empty:
    typeValue(maxPowerInput, '45');
    typeValue(maxPowerInput, '4');
    typeValue(maxPowerInput, '');
    expect(maxPowerInput.value).toBe('');
    expect(maxPowerInput.placeholder).toBe('');
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.facilities[0]!.capacityKw).toBeUndefined();

    // Select-all + Backspace from 450 -> '':
    typeValue(maxPowerInput, '450');
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.facilities[0]!.capacityKw).toBe(450);
    typeValue(maxPowerInput, '');
    expect(maxPowerInput.value).toBe('');
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.facilities[0]!.capacityKw).toBeUndefined();

    // 2. Multi-facility selection with differing capacityKw (undefined vs 600) DOES show placeholder="mixed" and blur keeps both untouched:
    act(() => {
      setSelExternal({ kind: 'facility', ids: ['pdu-1', 'pdu-2'] });
    });
    const mixedPowerInput = findInputByLabel('Max power kW');
    expect(mixedPowerInput.value).toBe('');
    expect(mixedPowerInput.placeholder).toBe('mixed');
    act(() => {
      mixedPowerInput.dispatch('focusin');
      mixedPowerInput.dispatch('focusout');
    });
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.facilities[0]!.capacityKw).toBeUndefined();
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.facilities[1]!.capacityKw).toBe(600);

    // 3. Row Power budget kW (400): Backspace x5 -> '' -> typing '8' then '80' produces 80 (not 480).
    act(() => {
      setSelExternal({ kind: 'row', ids: ['r1'] });
    });
    const budgetInput = findInputByLabel('Power budget kW');
    expect(budgetInput.value).toBe('400');
    typeValue(budgetInput, '40');
    typeValue(budgetInput, '4');
    typeValue(budgetInput, '');
    expect(budgetInput.value).toBe('');
    typeValue(budgetInput, '8');
    typeValue(budgetInput, '80');
    expect(budgetInput.value).toBe('80');
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.rows[0]!.powerBudgetKw).toBe(80);

    // 4. Signed tray Offset mm (+ east/south): Backspace from '0' -> '' -> '-' -> '-3' -> '-30' -> '-300' commits -300 mm.
    act(() => {
      setSelExternal({ kind: 'tray', ids: ['t1'] });
    });
    const offsetInput = findInputByLabel('Offset mm (+ east/south)');
    expect(offsetInput.value).toBe('0');
    typeValue(offsetInput, '');
    expect(offsetInput.value).toBe('');
    typeValue(offsetInput, '-');
    expect(offsetInput.value).toBe('-');
    typeValue(offsetInput, '-3');
    typeValue(offsetInput, '-30');
    typeValue(offsetInput, '-300');
    expect(offsetInput.value).toBe('-300');
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.trays[0]!.offsetMm).toBe(-300);

    // 5. Delete the only aisle: + Add -> Tray becomes disabled with a clear hint instead of silently no-oping.
    act(() => {
      setSelExternal({ kind: 'aisle', ids: ['a1'] });
    });
    const deleteButtons = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Delete');
    act(() => {
      deleteButtons[0]!.dispatch('click');
    });
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.aisles).toHaveLength(0);
    expect(canAddTray(useAppStore.getState().project.layouts[0]!)).toBe(false);
    expect(canAddFloatingTray(useAppStore.getState().project.layouts[0]!)).toBe(true);

    const addMenuBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('+ Add'))[0]!;
    act(() => {
      addMenuBtn.dispatch('click');
    });
    const trayMenuItem = container.queryAll(
      (el) => el.tagName === 'BUTTON' && (el.firstChild?.textContent ?? '') === 'Tray',
    )[0]!;
    expect(trayMenuItem.disabled).toBe(true);
    expect(trayMenuItem.textContent).toContain('add an aisle or cross aisle first');
    act(() => {
      trayMenuItem.dispatch('click');
    });
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.trays).toHaveLength(0);
  });

  it('supports adding an aisle tray onto a cross-aisle-only layout via addTrayOver and canAddTray', () => {
    const crossOnly: DcLayout = withColo(newLayout('l-cross', 'Cross Only'), {
      rows: [newRow('r1', 'Row 1'), newRow('r2', 'Row 2')],
      aisles: [newCrossAisle('c1')],
      sequence: ['r1', 'c1', 'r2'],
    });
    expect(canAddTray(crossOnly)).toBe(true);
    const added = addTrayOver(crossOnly);
    expect(added.id).toBeDefined();
    expect(added.layout.colos[0]!.trays).toHaveLength(1);
    expect(added.layout.colos[0]!.trays[0]!.overId).toBe('c1');
  });
});
