import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SHIPPED_CATALOG } from './catalog-fixture';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { DEVICE_TEMPLATES } from '../device/templates';
import type { DeviceDefinition } from '../device/types';
import { validateDevice } from '../device/validate';
import { genericVariantId, type ItemVariant } from '../items/types';
import { configuredDeviceMaxW, deviceMaxW, deviceTypicalW, validateItemVariant, withItemSpecs } from '../items/variants';
import { newRack } from '../rack/types';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { computeRackMetrics } from '../design/metrics';
import { newFacility, newLayout, withColo } from '../layout/factory';
import { addAisleAfter, addRowAfter } from '../layout/insert';
import { computeDcMetrics } from '../layout/metrics';
import { computeFacilityLoads } from '../layout/facility-load';
import type { DcLayout } from '../layout/types';
import { PowerInputForm } from '../../features/devices/power-input-form';
import { ItemVariantEditor } from '../../features/items/item-variant-editor';
import { ItemsSection } from '../../features/items/items-section';
import type { ItemVariantCommands } from '../../features/items/use-item-variants';
import { RackSummaryPanel } from '../../features/designer/rack-summary-panel';
import { DcSummaryPanel } from '../../features/layout/dc-summary-panel';

class FakeStyle {
  private vars = new Map<string, string>();
  setProperty(k: string, v: string) {
    this.vars.set(k, v);
  }
  getPropertyValue(k: string): string {
    return this.vars.get(k) ?? '';
  }
}

class FakeEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented = false;
  stopped = false;
  target: unknown = null;
  srcElement: unknown = null;
  currentTarget: unknown = null;
  constructor(type: string, init?: { bubbles?: boolean; cancelable?: boolean }) {
    this.type = type;
    this.bubbles = init?.bubbles ?? false;
    this.cancelable = init?.cancelable ?? false;
  }
  preventDefault() {
    if (this.cancelable) this.defaultPrevented = true;
  }
  stopPropagation() {
    this.stopped = true;
  }
}

type Listener = (ev: FakeEvent) => void;

class FakeNode {
  nodeType = 1;
  nodeName = 'DIV';
  tagName = 'DIV';
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  parentNode: FakeElement | null = null;
  childNodes: FakeNode[] = [];
  ownerDocument: FakeDocument;
  private listeners = new Map<string, { fn: Listener; capture: boolean }[]>();

  constructor(doc: FakeDocument) {
    this.ownerDocument = doc;
  }
  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this as unknown as FakeElement;
    this.childNodes.push(child);
    return child;
  }
  insertBefore<T extends FakeNode>(child: T, refNode: FakeNode | null): T {
    if (!refNode) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(refNode);
    if (idx < 0) return this.appendChild(child);
    child.parentNode = this as unknown as FakeElement;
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
  addEventListener(type: string, fn: Listener, opts?: boolean | { capture?: boolean }) {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, capture });
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: Listener, opts?: boolean | { capture?: boolean }) {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.findIndex((l) => l.fn === fn && l.capture === capture);
    if (idx >= 0) list.splice(idx, 1);
  }
  dispatchEvent(ev: FakeEvent): boolean {
    if (!ev.target) ev.target = this;
    if (!ev.srcElement) ev.srcElement = this;
    const path: FakeNode[] = [];
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
    for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) path.push(cur);
    if (ev.bubbles && path[path.length - 1] !== this.ownerDocument) path.push(this.ownerDocument);
    for (let i = path.length - 1; i >= 0 && !ev.stopped; i -= 1) {
      const node = path[i]!;
      ev.currentTarget = node;
      for (const entry of [...(node.listeners.get(ev.type) ?? [])]) {
        if (entry.capture) entry.fn(ev);
      }
    }
    for (let i = 0; i < path.length && !ev.stopped; i += 1) {
      const node = path[i]!;
      ev.currentTarget = node;
      for (const entry of [...(node.listeners.get(ev.type) ?? [])]) {
        if (!entry.capture) entry.fn(ev);
      }
      if (!ev.bubbles) break;
    }
    return !ev.defaultPrevented;
  }
  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(v: string) {
    this.childNodes = [];
    if (v) this.appendChild(new FakeText(this.ownerDocument, v));
  }
}

class FakeText extends FakeNode {
  data: string;
  constructor(doc: FakeDocument, text: string) {
    super(doc);
    this.nodeType = 3;
    this.nodeName = '#text';
    this.tagName = '#text';
    this.data = text;
  }
  override get textContent(): string {
    return this.data;
  }
  override set textContent(v: string) {
    this.data = v;
  }
  get nodeValue(): string {
    return this.data;
  }
  set nodeValue(v: string) {
    this.data = v;
  }
}

class FakeElement extends FakeNode {
  attributes = new Map<string, string>();
  style = new FakeStyle();
  className = '';
  disabled = false;
  checked = false;
  selected = false;
  type = 'text';
  oninput: unknown = null;
  onchange: unknown = null;
  private _value = '';

  constructor(doc: FakeDocument, tag: string, ns?: string) {
    super(doc);
    const name = ns ? tag : tag.toUpperCase();
    this.nodeName = name;
    this.tagName = name;
    if (ns) this.namespaceURI = ns;
  }
  get value(): string {
    if (this.tagName === 'SELECT') {
      const opts = this.options;
      return opts.find((o) => o.selected)?.getAttribute('value') ?? opts[0]?.getAttribute('value') ?? '';
    }
    return this._value;
  }
  set value(v: string) {
    const s = String(v);
    if (this.tagName === 'SELECT') {
      for (const o of this.options) o.selected = o.getAttribute('value') === s;
    }
    this._value = s;
  }
  get options(): FakeElement[] {
    return this.queryAll((el) => el.tagName === 'OPTION');
  }
  setAttribute(k: string, v: string) {
    const s = String(v);
    this.attributes.set(k, s);
    if (k === 'class') this.className = s;
    if (k === 'type') this.type = s;
    if (k === 'value' && this.tagName !== 'OPTION') this._value = s;
    if (k === 'disabled') this.disabled = true;
  }
  removeAttribute(k: string) {
    this.attributes.delete(k);
    if (k === 'disabled') this.disabled = false;
  }
  getAttribute(k: string): string | null {
    return this.attributes.get(k) ?? null;
  }
  focus() {
    this.ownerDocument.activeElement = this;
    this.dispatchEvent(new FakeEvent('focusin', { bubbles: true }));
  }
  blur() {
    if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body;
    this.dispatchEvent(new FakeEvent('focusout', { bubbles: true }));
  }
  queryAll(pred: (el: FakeElement) => boolean, acc: FakeElement[] = []): FakeElement[] {
    for (const c of this.childNodes) {
      if (c instanceof FakeElement) {
        if (pred(c)) acc.push(c);
        c.queryAll(pred, acc);
      }
    }
    return acc;
  }
}

class FakeDocument extends FakeNode {
  body: FakeElement;
  documentElement: FakeElement;
  activeElement: FakeElement;
  defaultView: Record<string, unknown>;
  oninput: unknown = null;

  constructor(win: Record<string, unknown>) {
    super(null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.nodeType = 9;
    this.nodeName = '#document';
    this.tagName = '#document';
    this.defaultView = win;
    this.documentElement = new FakeElement(this, 'html');
    this.body = new FakeElement(this, 'body');
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
    this.activeElement = this.body;
  }
  createElement(tag: string) {
    return new FakeElement(this, tag);
  }
  createElementNS(ns: string, tag: string) {
    return new FakeElement(this, tag, ns);
  }
  createTextNode(text: string) {
    return new FakeText(this, text);
  }
}

const noopVariantCommands: ItemVariantCommands = {
  save: () => {},
  add: () => '',
  duplicate: () => '',
  canDuplicate: () => true,
  del: () => {},
  canDelete: () => true,
  isReadOnly: () => false,
};

describe('vendor item Typical W > Max W validation, demand floor, and non-negative PDU input', () => {
  it('flags Max power is below typical power on vendor SKUs and raises effective Max W for rack rating, supply, PDU feed, and cooling load checks', () => {
    const switchTpl = DEVICE_TEMPLATES.find((t) => t.id === 'switch')!;
    const sw: DeviceDefinition = {
      ...switchTpl.build('acme-edge-switch'),
      name: 'Acme Edge Switch', // 300 W typ / 500 W max
    };
    const psuShelf: DeviceDefinition = {
      ...DEVICE_TEMPLATES.find((t) => t.id === 'pdu-horizontal')!.build('acme-750w-pdu'),
      name: 'Acme 750W Rack PDU',
      height: { units: 1, system: 'RU' },
      power: { typicalW: 0, maxW: 0, capacityW: 750 },
    };

    const skuInheritedLowMax: ItemVariant = {
      id: 'acme-sku-100',
      name: 'Acme SKU-100',
      target: 'device',
      itemId: sw.id,
      vendor: 'Acme',
      model: 'SKU-100',
      properties: {},
      specs: { typicalW: 900 }, // Max W blank -> inherits 500 W (< 900 W)
    };
    const skuExplicitLowMax: ItemVariant = {
      ...skuInheritedLowMax,
      id: 'acme-sku-200',
      name: 'Acme SKU-200',
      model: 'SKU-200',
      specs: { typicalW: 900, maxW: 600 },
    };
    const skuValidMax: ItemVariant = {
      ...skuInheritedLowMax,
      id: 'acme-sku-300',
      name: 'Acme SKU-300',
      model: 'SKU-300',
      specs: { typicalW: 900, maxW: 1200 },
    };
    const genericSku: ItemVariant = {
      id: genericVariantId(sw.id),
      name: `Generic ${sw.name}`,
      target: 'device',
      itemId: sw.id,
      vendor: 'Generic',
      model: sw.name,
      properties: {},
    };

    const rack700W = {
      ...newRack('acme-700w-rack'),
      name: 'Acme 700W Rack',
      maxPowerW: 700,
    };

    const lib = new Library(SHIPPED_CATALOG, {
      ...emptyProject(),
      devices: [sw, psuShelf],
      racks: [rack700W],
      variants: [skuInheritedLowMax, skuExplicitLowMax, skuValidMax],
    });

    // 1. Domain variant validation & effective power helpers:
    expect(configuredDeviceMaxW(sw, skuInheritedLowMax)).toBe(500);
    expect(deviceTypicalW(sw, skuInheritedLowMax)).toBe(900);
    expect(deviceMaxW(sw, skuInheritedLowMax)).toBe(900);
    expect(withItemSpecs(sw, skuInheritedLowMax).power).toEqual({ typicalW: 900, maxW: 900 });

    expect(configuredDeviceMaxW(sw, skuExplicitLowMax)).toBe(600);
    expect(deviceMaxW(sw, skuExplicitLowMax)).toBe(900);

    expect(validateItemVariant(lib, skuInheritedLowMax)).toEqual(['Max power is below typical power']);
    expect(validateItemVariant(lib, skuExplicitLowMax)).toEqual(['Max power is below typical power']);
    expect(validateItemVariant(lib, skuValidMax)).toEqual([]);
    expect(validateItemVariant(lib, genericSku)).toEqual([]);

    // 2. Devices UI: ItemVariantEditor & ItemsSection surface the warning cleanly:
    const editorHtml = renderToStaticMarkup(
      <ItemVariantEditor
        lib={lib}
        variant={skuInheritedLowMax}
        itemTypeName={sw.name}
        readOnly={false}
        commands={noopVariantCommands}
      />,
    );
    expect(editorHtml).toContain('Max power is below typical power');
    expect(editorHtml).toContain('placeholder="500 (item type)"');

    const validEditorHtml = renderToStaticMarkup(
      <ItemVariantEditor
        lib={lib}
        variant={skuValidMax}
        itemTypeName={sw.name}
        readOnly={false}
        commands={noopVariantCommands}
      />,
    );
    expect(validEditorHtml).not.toContain('Max power is below typical power');

    const itemsListHtml = renderToStaticMarkup(
      <ItemsSection lib={lib} target="device" itemId={sw.id} commands={noopVariantCommands} onSelect={() => {}} />,
    );
    expect(itemsListHtml).toContain('Acme SKU-100: Max power is below typical power');
    expect(itemsListHtml).toContain('Acme SKU-200: Max power is below typical power');

    // 3. Rack Designer: Edge Rack on 700 W rack with 750 W PDU shelf and Acme SKU-100 (900 W typical):
    const design = {
      ...newDesign('edge-rack', 'Edge Rack', rack700W.id, 'EDG'),
      placements: [
        newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('pdu1', psuShelf.id, 'PDU1', { kind: 'rack', position: 2, face: 'rear' }),
      ],
      bomItems: { [sw.id]: skuInheritedLowMax.id },
    };
    const rm = computeRackMetrics(lib, design);
    expect(rm.typicalW).toBe(900);
    expect(rm.maxW).toBe(900);
    expect(rm.warnings).toContain('Max power 900 W exceeds rack rating 700 W');
    expect(rm.warnings).toContain('Max power 900 W exceeds supply capacity 750 W');

    const rackSummaryHtml = renderToStaticMarkup(<RackSummaryPanel lib={lib} design={design} />);
    expect(rackSummaryHtml).toContain('Max power 900 W exceeds rack rating 700 W');
    expect(rackSummaryHtml).toContain('Max power 900 W exceeds supply capacity 750 W');

    // 4. DC Layout: Row 1 (east-facing -> exhausts into west Hot Aisle 1), 0.7 kW floor PDU & 0.7 kW hot-aisle cooler:
    const stepAisle = addAisleAfter(newLayout('dc-1', 'DC 1'));
    const hotAisleId = stepAisle.id!;
    const stepRow = addRowAfter(stepAisle.layout, hotAisleId);
    const rowId = stepRow.id!;

    const dcLayout: DcLayout = {
      ...withColo(stepRow.layout, {
        aisles: stepRow.layout.colos[0]!.aisles.map((a) => (a.id === hotAisleId ? { ...a, kind: 'hot' as const } : a)),
        rows: stepRow.layout.colos[0]!.rows.map((r) => (r.id === rowId ? { ...r, frontFacing: 'east' as const, tileCount: 10 } : r)),
        facilities: [
          { ...newFacility('pdu-1', 'pdu', 0, 0, 'PDU 1'), capacityKw: 0.7, rowIds: [rowId] },
          { ...newFacility('cooling-1', 'cooling', 2000, 0, 'Cooling 1'), capacityKw: 0.7, aisleIds: [hotAisleId] },
        ],
      }),
      assignments: [{ id: 'a1', rowId, startTile: 0, designId: design.id, label: 'EDG1' }],
    };
    const designs = (id: string) => (id === design.id ? design : undefined);

    const loads = computeFacilityLoads(lib, designs, dcLayout);
    expect(loads.rowDemandKw.get(rowId)).toBeCloseTo(0.9);
    expect(loads.aisleHeatKw.get(hotAisleId)).toBeCloseTo(0.9);
    expect(loads.warnings).toContain('PDU 1: feeds 0.9 kW but max is 0.7 kW');
    expect(loads.warnings).toContain('Cooling 1: cools 0.9 kW but max is 0.7 kW');

    const dm = computeDcMetrics(lib, designs, dcLayout);
    expect(dm.typicalW).toBe(900);
    expect(dm.maxW).toBe(900);
    expect(dm.rows[0]?.demandKw).toBeCloseTo(0.9);
    expect(dm.warnings).toContain('PDU 1: feeds 0.9 kW but max is 0.7 kW');
    expect(dm.warnings).toContain('Cooling 1: cools 0.9 kW but max is 0.7 kW');

    const dcSummaryHtml = renderToStaticMarkup(<DcSummaryPanel lib={lib} designs={designs} layout={dcLayout} />);
    expect(dcSummaryHtml).toContain('0.9 kW / 1 PDU');
    expect(dcSummaryHtml).toContain('PDU 1: feeds 0.9 kW but max is 0.7 kW');
    expect(dcSummaryHtml).toContain('Cooling 1: cools 0.9 kW but max is 0.7 kW');
  });

  it('rejects negative Voltage V and Input A in PowerInputForm and flags negative PDU fields in validateDevice', async () => {
    const g = globalThis as Record<string, unknown>;
    const prevWin = g.window;
    const prevDoc = g.document;
    const prevAct = g.IS_REACT_ACT_ENVIRONMENT;

    const win: Record<string, unknown> = {
      Event: FakeEvent,
      HTMLElement: FakeElement,
      HTMLInputElement: FakeElement,
      HTMLSelectElement: FakeElement,
      HTMLIFrameElement: class {},
      Node: FakeNode,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    const doc = new FakeDocument(win);
    win.document = doc;
    g.window = win;
    g.document = doc;
    g.IS_REACT_ACT_ENVIRONMENT = true;

    const { createRoot } = await import('react-dom/client');
    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const root = createRoot(container as unknown as Element);

    try {
      let pduDevice: DeviceDefinition = {
        ...DEVICE_TEMPLATES.find((t) => t.id === 'pdu-vertical')!.build('acme-3ph-pdu'),
        name: 'Acme 3-Phase Rack PDU',
      };

      const render = () => {
        act(() => {
          root.render(
            <PowerInputForm
              device={pduDevice}
              onChange={(next) => {
                pduDevice = next;
                render();
              }}
            />,
          );
        });
      };
      render();

      const findInput = (label: string): FakeElement => {
        const lbl = container.queryAll(
          (el) =>
            el.tagName === 'LABEL' &&
            el.queryAll((s) => s.className === 'field-label' && s.textContent === label).length > 0,
        )[0]!;
        return lbl.queryAll((el) => el.tagName === 'INPUT')[0]!;
      };

      const setRawInput = (inp: FakeElement, next: string) => {
        const setter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!;
        act(() => {
          setter.call(inp, next);
          inp.dispatchEvent(new FakeEvent('input', { bubbles: true }));
        });
      };

      const voltageInp = findInput('Voltage V');
      const currentInp = findInput('Input A');
      expect(voltageInp.getAttribute('min')).toBe('0');
      expect(currentInp.getAttribute('min')).toBe('0');

      // Entering `-415` and `-60` immediately clamps both to `0`:
      act(() => voltageInp.focus());
      setRawInput(voltageInp, '-415');
      expect(voltageInp.value).toBe('0');
      expect(pduDevice.pdu?.voltageV).toBe(0);
      act(() => voltageInp.blur());

      act(() => currentInp.focus());
      setRawInput(currentInp, '-60');
      expect(currentInp.value).toBe('0');
      expect(pduDevice.pdu?.inputCurrentA).toBe(0);
      act(() => currentInp.blur());

      // Positive multi-digit typing (`415` and `60`) works cleanly:
      act(() => voltageInp.focus());
      setRawInput(voltageInp, '');
      setRawInput(voltageInp, '415');
      expect(pduDevice.pdu?.voltageV).toBe(415);
      act(() => voltageInp.blur());

      act(() => currentInp.focus());
      setRawInput(currentInp, '');
      setRawInput(currentInp, '60');
      expect(pduDevice.pdu?.inputCurrentA).toBe(60);
      act(() => currentInp.blur());

      expect(validateDevice(pduDevice)).toEqual([]);
      expect(
        validateDevice({
          ...pduDevice,
          pdu: { ...pduDevice.pdu!, voltageV: -415, inputCurrentA: -60 },
        }),
      ).toEqual(['PDU voltage must be >= 0', 'PDU input current must be >= 0']);
    } finally {
      act(() => root.unmount());
      g.window = prevWin;
      g.document = prevDoc;
      g.IS_REACT_ACT_ENVIRONMENT = prevAct;
    }
  });
});
