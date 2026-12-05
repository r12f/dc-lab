import { act, useState } from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { bomTreeToCsv } from '../bom/csv';
import { buildRackBomTree } from '../bom/rack-bom-tree';
import { newDesign } from '../design/factory';
import { computeRackMetrics } from '../design/metrics';
import { newPlacement } from '../design/placement';
import type { DeviceDefinition } from '../device/types';
import { uniqueName } from '../ids';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { newSideElement } from '../rack/side-elements';
import type { RackTemplate } from '../rack/types';
import { RackSummaryPanel } from '../../features/designer/rack-summary-panel';
import { SideElementsEditor } from '../../features/racks/side-elements-editor';

class FakeIFrameElement {}

interface FakeDomEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented: boolean;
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
  oninput: unknown = null;
  onchange: unknown = null;
  ontoggle: unknown = null;
  readonly style = new FakeStyle();
  disabled = false;
  open = false;
  private _checked = false;
  selected = false;
  private _value = '';
  private attrs = new Map<string, string>();

  constructor(tag: string, ownerDocument: FakeDocument) {
    const normalized = tag.toUpperCase();
    super(1, normalized, ownerDocument);
    this.tagName = normalized;
    this.type = normalized === 'INPUT' ? 'text' : '';
  }

  get checked(): boolean {
    return this._checked;
  }

  set checked(v: boolean) {
    this._checked = Boolean(v);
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
    else if (name === 'open') this.open = true;
    else if (name === 'type') this.type = str;
    else if (name === 'value') this._value = str;
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === 'class') this.className = '';
    else if (name === 'disabled') this.disabled = false;
    else if (name === 'open') this.open = false;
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

class FakeDocument extends FakeNode {
  readonly body: FakeElement;
  readonly documentElement: FakeElement;
  activeElement: FakeElement | null = null;
  oninput: unknown = null;
  onchange: unknown = null;
  ontoggle: unknown = null;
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
      HTMLElement: FakeElement,
      HTMLInputElement: FakeElement,
      HTMLSelectElement: FakeElement,
      HTMLDetailsElement: FakeElement,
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

describe('SideElementsEditor UX & invalid placement SUPPLY/COOLING CAPACITY guards', () => {
  let activeRoot: Root | null = null;
  const g = globalThis as Record<string, unknown>;

  afterEach(() => {
    if (activeRoot) {
      act(() => {
        activeRoot!.unmount();
      });
      activeRoot = null;
    }
    delete g.document;
    delete g.window;
    delete g.HTMLElement;
    delete g.HTMLInputElement;
    delete g.HTMLSelectElement;
    delete g.HTMLDetailsElement;
    delete g.HTMLIFrameElement;
    delete g.IS_REACT_ACT_ENVIRONMENT;
  });

  it('keeps category checkboxes mounted on uncheck of sole category, assigns unique Sidepod names, and syncs selectedId on <details> toggle', async () => {
    expect(uniqueName('Sidepod L', [])).toBe('Sidepod L');
    expect(uniqueName('Sidepod L', ['Sidepod L'])).toBe('Sidepod L 2');
    expect(uniqueName('Sidepod L', ['Sidepod L', 'Sidepod L 2'])).toBe('Sidepod L 3');
    expect(newSideElement('sidepod-left-2', 'sidepod', 'left', { depthMm: 1200, units: 48 }, ['PDU bay L', 'Sidepod L']).name).toBe('Sidepod L 2');

    const doc = new FakeDocument();
    g.IS_REACT_ACT_ENVIRONMENT = true;
    g.document = doc;
    g.window = doc.defaultView;
    g.HTMLElement = FakeElement;
    g.HTMLInputElement = FakeElement;
    g.HTMLSelectElement = FakeElement;
    g.HTMLDetailsElement = FakeElement;
    g.HTMLIFrameElement = FakeIFrameElement;

    const { createRoot } = await import('react-dom/client');
    const container = doc.createElement('div');
    doc.body.appendChild(container);
    activeRoot = createRoot(container as unknown as Element);

    const baseNetRack = BUILTIN_CATALOG_FOR_TESTS.racks.find((r) => r.id === 'network-42ru-600')!;
    const initRack: RackTemplate = {
      ...structuredClone(baseNetRack),
      id: 'network-42ru-copy',
      name: 'Network Rack 42RU (copy)',
    };

    let latestRack: RackTemplate = initRack;
    let latestSelectedId: string | undefined = 'pdu-bay-l';

    function Harness() {
      const [rackState, setRackState] = useState<RackTemplate>(initRack);
      const [selId, setSelId] = useState<string | undefined>('pdu-bay-l');
      latestRack = rackState;
      latestSelectedId = selId;
      return (
        <SideElementsEditor
          rack={rackState}
          onChange={(next) => {
            latestRack = next;
            setRackState(next);
          }}
          selectedId={selId}
          onSelect={(nextId) => {
            latestSelectedId = nextId;
            setSelId(nextId);
          }}
        />
      );
    }

    act(() => {
      activeRoot!.render(<Harness />);
    });

    const getDetailsCards = () => container.queryAll((el) => el.tagName === 'DETAILS');
    const firstDetails = () => getDetailsCards()[0]!;

    // 1. `L1 · PDU bay L` starts with `Accepts = 'some'` (`Only these categories…`) and 17 category checkboxes:
    const getAcceptsSelect = (detailsEl: FakeElement) =>
      detailsEl.queryAll((el) => el.tagName === 'LABEL' && el.textContent.startsWith('Accepts'))[0]!
        .queryAll((el) => el.tagName === 'SELECT')[0]!;
    const getCategoryCheckboxes = (detailsEl: FakeElement) =>
      detailsEl.queryAll((el) => el.className === 'check-grid')[0]?.queryAll((el) => el.tagName === 'INPUT' && el.type === 'checkbox') ?? [];

    expect(getAcceptsSelect(firstDetails()).value).toBe('some');
    expect(getCategoryCheckboxes(firstDetails())).toHaveLength(17);

    // Find the `PDU` checkbox inside `.check-grid` and uncheck it:
    const toggleFakeCheckbox = (cb: FakeElement, nextChecked: boolean) => {
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'checked')!.set!.call(cb, nextChecked);
      cb.dispatch('click', { bubbles: true });
      cb.dispatch('change', { bubbles: true });
    };

    const pduLabel = firstDetails().queryAll(
      (el) => el.tagName === 'LABEL' && el.className === 'check' && el.textContent.trim() === 'PDU',
    )[0]!;
    const pduCheckbox = pduLabel.queryAll((el) => el.tagName === 'INPUT')[0]!;
    expect(pduCheckbox.checked).toBe(true);

    act(() => {
      toggleFakeCheckbox(pduCheckbox, false);
    });

    // `accepts` is now `[]` (`takes nothing`), yet `Accepts` stays `'some'` and all 17 checkboxes remain mounted!
    expect(latestRack.sideElements.find((e) => e.id === 'pdu-bay-l')!.accepts).toEqual([]);
    expect(getAcceptsSelect(firstDetails()).value).toBe('some');
    expect(getCategoryCheckboxes(firstDetails())).toHaveLength(17);

    // User can immediately check `Patch / Fiber Housing` without re-selecting `Only these categories…`:
    const ppLabel = firstDetails().queryAll(
      (el) => el.tagName === 'LABEL' && el.className === 'check' && el.textContent.trim() === 'Patch / Fiber Housing',
    )[0]!;
    const ppCheckbox = ppLabel.queryAll((el) => el.tagName === 'INPUT')[0]!;
    act(() => {
      toggleFakeCheckbox(ppCheckbox, true);
    });
    expect(latestRack.sideElements.find((e) => e.id === 'pdu-bay-l')!.accepts).toEqual(['patch-panel']);

    // Explicitly choosing `Nothing (space only)` (`'none'`) in `Accepts` unmounts the checkbox grid cleanly:
    const acceptsSelect = getAcceptsSelect(firstDetails());
    act(() => {
      acceptsSelect.value = 'none';
      acceptsSelect.dispatch('change', { bubbles: true });
    });
    expect(getAcceptsSelect(firstDetails()).value).toBe('none');
    expect(getCategoryCheckboxes(firstDetails())).toHaveLength(0);

    // 2. Clicking `+ Left` twice creates `Sidepod L` and `Sidepod L 2` (unique names in Rack BOM CSV):
    const plusLeftBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '+ Left')[0]!;
    act(() => {
      plusLeftBtn.dispatch('click', { bubbles: true });
    });
    act(() => {
      plusLeftBtn.dispatch('click', { bubbles: true });
    });

    const leftNames = latestRack.sideElements.filter((e) => e.side === 'left').map((e) => e.name);
    expect(leftNames).toEqual(['PDU bay L', 'Sidepod L', 'Sidepod L 2']);

    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, { ...emptyProject(), racks: [latestRack] });
    const design = newDesign('d-csv', 'CSV Design', latestRack.id);
    const csv = bomTreeToCsv(buildRackBomTree(lib, design)!);
    expect(csv).toContain('1,Sidepod L,,,,,,,');
    expect(csv).toContain('1,Sidepod L 2,,,,,,,');
    expect(csv.match(/^1,Sidepod L,,,,,,,$/gm)).toHaveLength(1);

    // 3. Collapsing the open `<details>` syncs `selectedId` to `undefined`, and switching between `<details>` does not race:
    const openDetails = getDetailsCards().find((d) => d.open)!;
    expect(latestSelectedId).toBe('sidepod-left-2');

    act(() => {
      openDetails.open = false;
      openDetails.dispatch('toggle', { bubbles: false });
    });
    expect(latestSelectedId).toBeUndefined();

    // Open `L1`, then switch directly to `R1` (where `L1` fires a closing `toggle` after `R1` opens):
    const d0 = getDetailsCards()[0]!;
    const dRight = getDetailsCards()[getDetailsCards().length - 1]!;
    act(() => {
      d0.open = true;
      d0.dispatch('toggle', { bubbles: false });
    });
    expect(latestSelectedId).toBe('pdu-bay-l');

    act(() => {
      dRight.open = true;
      dRight.dispatch('toggle', { bubbles: false });
    });
    expect(latestSelectedId).toBe('pdu-bay-r');

    // Late `toggle` event from `d0` closing must NOT clear `'pdu-bay-r'`:
    act(() => {
      d0.open = false;
      d0.dispatch('toggle', { bubbles: false });
    });
    expect(latestSelectedId).toBe('pdu-bay-r');
  });

  it('excludes invalidly placed PDUs and CDUs from SUPPLY CAPACITY and COOLING CAPACITY so over-supply warnings fire accurately', () => {
    const baseNetRack = BUILTIN_CATALOG_FOR_TESTS.racks.find((r) => r.id === 'network-42ru-600')!;
    const customRack: RackTemplate = {
      ...structuredClone(baseNetRack),
      id: 'network-42ru-copy',
      name: 'Network Rack 42RU (copy)',
    };

    const design = newDesign('d-supply', 'New rack design', customRack.id);
    design.placements.push(
      newPlacement('pdu1', 'pdu-vertical-1ph-9kw', 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
      newPlacement('pdu2', 'pdu-vertical-1ph-9kw', 'PDU2', { kind: 'side', elementId: 'pdu-bay-r', slot: 1 }),
      newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
      newPlacement('sw2', 'switch-64x800g-osfp', 'SW2', { kind: 'rack', position: 3, face: 'front' }),
      newPlacement('sw3', 'switch-64x800g-osfp', 'SW3', { kind: 'rack', position: 5, face: 'front' }),
      newPlacement('sw4', 'switch-64x800g-osfp', 'SW4', { kind: 'rack', position: 7, face: 'front' }),
    );

    // Baseline: both 9 kW PDUs are valid -> `supplyCapacityW = 18_000` (`18.00 kW` >= `11.20 kW` maxW), 0 warnings:
    const validLib = new Library(BUILTIN_CATALOG_FOR_TESTS, { ...emptyProject(), racks: [customRack] });
    const validMetrics = computeRackMetrics(validLib, design);
    expect(validMetrics.maxW).toBe(11_200);
    expect(validMetrics.supplyCapacityW).toBe(18_000);
    expect(validMetrics.warnings).toEqual([]);

    // Case A: `PDU bay L` changed to `Accepts = Nothing (space only)` (`accepts: []`):
    const rackAcceptsNone: RackTemplate = {
      ...customRack,
      sideElements: customRack.sideElements.map((e) => (e.id === 'pdu-bay-l' ? { ...e, accepts: [] } : e)),
    };
    const noneLib = new Library(BUILTIN_CATALOG_FOR_TESTS, { ...emptyProject(), racks: [rackAcceptsNone] });
    const noneMetrics = computeRackMetrics(noneLib, design);
    expect(noneMetrics.supplyCapacityW).toBe(9_000);
    expect(noneMetrics.warnings).toContain('PDU1: PDU bay L does not accept PDU (takes nothing)');
    expect(noneMetrics.warnings).toContain('Max power 11.20 kW exceeds supply capacity 9.00 kW');

    const summaryHtml = renderToStaticMarkup(<RackSummaryPanel lib={noneLib} design={design} />);
    expect(summaryHtml).toContain('Max power 11.20 kW exceeds supply capacity 9.00 kW');
    expect(summaryHtml).toMatch(/<div class="stat warn"><div class="stat-label">Supply capacity<\/div><div class="stat-value">9\.00 kW<\/div><\/div>/);

    // Case B: `PDU bay L` changed to `Slots = 0`:
    const rackZeroSlots: RackTemplate = {
      ...customRack,
      sideElements: customRack.sideElements.map((e) => (e.id === 'pdu-bay-l' ? { ...e, slots: [] } : e)),
    };
    const zeroSlotsLib = new Library(BUILTIN_CATALOG_FOR_TESTS, { ...emptyProject(), racks: [rackZeroSlots] });
    const zeroSlotsMetrics = computeRackMetrics(zeroSlotsLib, design);
    expect(zeroSlotsMetrics.supplyCapacityW).toBe(9_000);
    expect(zeroSlotsMetrics.warnings).toContain('PDU1: PDU bay L has no slot 1');
    expect(zeroSlotsMetrics.warnings).toContain('Max power 11.20 kW exceeds supply capacity 9.00 kW');

    // Case C: Invalidly placed CDU (mounted in PDU bay that rejects CDU) does not inflate `coolingCapacityKw`:
    const cduDevice: DeviceDefinition = {
      id: 'cdu-test-70kw',
      name: 'In-Rack CDU 70kW',
      category: 'cdu',
      height: { units: 4, system: 'RU' },
      depthMm: 800,
      weightKg: 60,
      power: { typicalW: 0, maxW: 0 },
      cooling: { capacityKw: 70, pumpW: 1000 },
      ports: [],
      breakoutProfiles: [],
    };
    const badCduDesign = newDesign('d-cdu', 'CDU Design', customRack.id);
    badCduDesign.placements.push(
      newPlacement('cdu1', cduDevice.id, 'CDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
    );
    const cduLib = new Library(BUILTIN_CATALOG_FOR_TESTS, {
      ...emptyProject(),
      devices: [cduDevice],
      racks: [customRack],
    });
    const badCduMetrics = computeRackMetrics(cduLib, badCduDesign);
    expect(badCduMetrics.coolingCapacityKw).toBe(0);
    expect(badCduMetrics.warnings).toContain('CDU1: PDU bay L does not accept CDU (takes PDU)');
  });
});
