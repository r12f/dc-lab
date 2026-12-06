import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { newRack, type RackTemplate } from '../rack/types';
import { newSideElement } from '../rack/side-elements';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import type { RackDesign } from '../design/types';
import { applicableCables, planAssignments, planCable } from '../design/cable-assign';
import { toggleCrossRack } from '../design/cross-rack';
import { newLayout } from '../layout/factory';
import { addRowAfter } from '../layout/insert';
import { applicableCrossCables, crossRackLayout, planCrossCables, pruneCrossCables } from '../layout/cross-cables';
import { normalizeTracePicks, rackPortLayout, sidePorts, traceDrawing, traceTopology } from '../layout/topo-trace';
import type { DcLayout } from '../layout/types';
import { CablingView, computeCablingLayout } from '../../features/designer/cabling-view';
import { EndpointEditor } from '../../features/designer/endpoint-editor';
import type { DesignEditor } from '../../features/designer/use-design-editor';
import { CrossCablingPanel } from '../../features/layout/cross-cabling-panel';
import { TracePanel } from '../../features/layout/trace-panel';
import { RackInspector } from '../../features/racks/rack-inspector';
import { NumberField } from '../../ui/fields';

class FakeEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented = false;
  stopped = false;
  target: unknown = null;
  srcElement: unknown = null;
  currentTarget: unknown = null;
  key = '';
  constructor(type: string, init?: { bubbles?: boolean; cancelable?: boolean; key?: string }) {
    this.type = type;
    this.bubbles = init?.bubbles ?? false;
    this.cancelable = init?.cancelable ?? false;
    if (init?.key !== undefined) this.key = init.key;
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

class FakeStyle {
  private vars = new Map<string, string>();
  setProperty(k: string, v: string) {
    this.vars.set(k, v);
  }
  getPropertyValue(k: string): string {
    return this.vars.get(k) ?? '';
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

describe('NumberField mid-keystroke keyboard entry & unmounted device exclusion in cabling views', () => {
  it('preserves empty and below-min intermediate keystrokes in NumberField so Backspace+"800" yields 800 and Select-All+"650" yields 650, while clamping on blur and rejecting negatives', async () => {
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
      let rack: RackTemplate = {
        ...newRack('new-rack'),
        widthMm: 600,
        sideElements: [{ ...newSideElement('sidepod-left', 'sidepod', 'left', { depthMm: 1000, units: 42 }), slots: [{ position: 22, units: 21 }, { position: 1, units: 21 }] }],
      };
      let cableLen = 2;

      const render = () => {
        const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, { ...emptyProject(), racks: [rack] });
        act(() => {
          root.render(
            <div>
              <RackInspector
                lib={lib}
                variants={{
                  save: () => {},
                  add: () => '',
                  duplicate: () => '',
                  del: () => {},
                  canDelete: () => false,
                  isReadOnly: () => false,
                }}
                rack={rack}
                readOnly={false}
                selectedElementId="sidepod-left"
                onChange={(next) => {
                  rack = next;
                  render();
                }}
                onDuplicate={() => {}}
                onSelectElement={() => {}}
              />
              <NumberField
                label="Length m"
                value={cableLen}
                min={0.5}
                step={0.5}
                onChange={(v) => {
                  cableLen = v;
                  render();
                }}
              />
            </div>,
          );
        });
      };
      render();

      const findInput = (label: string, index = 0): FakeElement => {
        const labels = container.queryAll(
          (el) =>
            el.tagName === 'LABEL' &&
            el.queryAll((s) => s.className === 'field-label' && s.textContent === label).length > 0,
        );
        const targetLabel = labels[index]!;
        return targetLabel.queryAll((el) => el.tagName === 'INPUT')[0]!;
      };

      const setRawInput = (inp: FakeElement, next: string) => {
        const setter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!;
        act(() => {
          setter.call(inp, next);
          inp.dispatchEvent(new FakeEvent('input', { bubbles: true }));
        });
      };

      // 1. `Width mm` (`min={1}`, initial `600`): Select-All -> Backspace (`""`) -> `'8'` -> `'80'` -> `'800'` => `800` (never `"1800"`):
      const widthInp = findInput('Width mm', 0);
      expect(widthInp.value).toBe('600');
      act(() => widthInp.focus());
      setRawInput(widthInp, '');
      expect(widthInp.value).toBe('');
      expect(rack.widthMm).toBe(600);
      setRawInput(widthInp, '8');
      expect(widthInp.value).toBe('8');
      expect(rack.widthMm).toBe(8);
      setRawInput(widthInp, '80');
      setRawInput(widthInp, '800');
      expect(widthInp.value).toBe('800');
      expect(rack.widthMm).toBe(800);
      act(() => widthInp.blur());
      expect(widthInp.value).toBe('800');

      // 2. `Sidepod L -> Depth mm` (`min={10}`, initial `1000`): Select-All -> `'6'` -> `'65'` -> `'650'` => `650` (never `"1050"`):
      const sideDepthInp = findInput('Depth mm', 1);
      expect(sideDepthInp.value).toBe('1000');
      act(() => sideDepthInp.focus());
      setRawInput(sideDepthInp, '6');
      expect(sideDepthInp.value).toBe('6');
      expect(rack.sideElements[0]!.depthMm).toBe(1000);
      setRawInput(sideDepthInp, '65');
      expect(sideDepthInp.value).toBe('65');
      expect(rack.sideElements[0]!.depthMm).toBe(65);
      setRawInput(sideDepthInp, '650');
      expect(sideDepthInp.value).toBe('650');
      expect(rack.sideElements[0]!.depthMm).toBe(650);
      act(() => sideDepthInp.blur());

      // 3. Typing below-min `'5'` into `Sidepod L -> Depth mm` (`min={10}`) clamps to `10` on blur:
      act(() => sideDepthInp.focus());
      setRawInput(sideDepthInp, '5');
      expect(sideDepthInp.value).toBe('5');
      act(() => sideDepthInp.blur());
      expect(sideDepthInp.value).toBe('10');
      expect(rack.sideElements[0]!.depthMm).toBe(10);

      // 4. Negative values (`'-100'`, `'-200'`) clamp immediately to `min`:
      act(() => widthInp.focus());
      setRawInput(widthInp, '-100');
      expect(widthInp.value).toBe('1');
      expect(rack.widthMm).toBe(1);
      act(() => widthInp.blur());

      const emptyKgInp = findInput('Empty kg', 0);
      act(() => emptyKgInp.focus());
      setRawInput(emptyKgInp, '-200');
      expect(emptyKgInp.value).toBe('0');
      expect(rack.emptyWeightKg).toBe(0);
      act(() => emptyKgInp.blur());

      // 5. Fractional `Length m` (`min={0.5}`, `step={0.5}`): Backspace -> `'0'` -> `'0.5'` => `0.5`:
      const lenInp = findInput('Length m', 0);
      act(() => lenInp.focus());
      setRawInput(lenInp, '');
      setRawInput(lenInp, '0');
      expect(lenInp.value).toBe('0');
      setRawInput(lenInp, '0.5');
      expect(lenInp.value).toBe('0.5');
      expect(cableLen).toBe(0.5);
      act(() => lenInp.blur());
    } finally {
      act(() => root.unmount());
      g.window = prevWin;
      g.document = prevDoc;
      g.IS_REACT_ACT_ENVIRONMENT = prevAct;
    }
  });

  it('excludes unmounted placements from CablingView, CrossCablingPanel, and TracePanel and blocks wiring them until remounted', () => {
    const shrunkRack: RackTemplate = {
      ...newRack('new-rack'),
      units: 32,
      sideElements: [newSideElement('sidepod-left', 'sidepod', 'left', { depthMm: 1000, units: 32 })],
    };
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, { ...emptyProject(), racks: [shrunkRack] });

    const design = newDesign('compute-rack', 'Compute Rack', shrunkRack.id, 'CMP');
    design.placements.push(
      newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 41, face: 'front' }), // unmounted (> 32RU)
      newPlacement('sw2', 'switch-64x800g-osfp', 'SW2', { kind: 'rack', position: 1, face: 'front' }), // mounted
      newPlacement('pdu1', 'pdu-vertical-3ph', 'PDU1', { kind: 'side', elementId: 'sidepod-left', slot: 1 }), // mounted
      newPlacement('pdu2', 'pdu-vertical-3ph', 'PDU2', { kind: 'side', elementId: 'sidepod-left', slot: 2 }), // unmounted (> 1 slot)
    );
    design.crossRack = [
      { placementId: 'sw1', portRef: 'osfp/1' },
      { placementId: 'sw2', portRef: 'osfp/1' },
    ];

    // 1. CablingView & computeCablingLayout exclude unmounted SW1 and PDU2 while surfacing the unmounted warning:
    const cLayout = computeCablingLayout(lib, design, ['front', 'rear']);
    expect(cLayout.devices.map((d) => `${d.face}:${d.p.label}`)).toEqual(['front:PDU1', 'front:SW2', 'rear:SW2']);
    expect(cLayout.cross.size).toBe(1);
    expect([...cLayout.cross]).toEqual(['sw2|osfp/1|']);

    const cablingHtml = renderToStaticMarkup(
      <CablingView lib={lib} design={design} editor={noopEditor} onSelectCable={() => {}} />,
    );
    expect(cablingHtml).toContain('⚠ 2 unmounted (SW1, PDU2) — remount in Elevation');
    expect(cablingHtml).toContain('>SW2<');
    expect(cablingHtml).toContain('>PDU1<');
    expect(cablingHtml).not.toContain('>SW1<');
    expect(cablingHtml).not.toContain('>PDU2<');

    // 2. Domain cable planners and cross-rack toggler reject unmounted placements:
    expect(
      planAssignments(
        lib,
        design,
        [{ placementId: 'sw1', portRef: 'osfp/2' }],
        [{ placementId: 'sw2', portRef: 'osfp/2' }],
        'dac-800g',
        'auto',
      ).error,
    ).toBe('SW1 is unmounted');
    expect(
      planCable(
        lib,
        design,
        [{ placementId: 'sw1', portRef: 'osfp/2' }],
        [{ placementId: 'sw2', portRef: 'osfp/2' }],
        'dac-800g',
        'auto',
      ).error,
    ).toBe('SW1 is unmounted');
    expect(
      applicableCables(lib, design, [{ placementId: 'sw1', portRef: 'osfp/2' }], [{ placementId: 'sw2', portRef: 'osfp/2' }]),
    ).toEqual([]);
    expect(toggleCrossRack(design, [{ placementId: 'sw1', portRef: 'osfp/3' }], lib).error).toBe('SW1 is unmounted');
    // Unmarking an already-marked unmounted connector remains allowed:
    expect(toggleCrossRack(design, [{ placementId: 'sw1', portRef: 'osfp/1' }], lib).error).toBeUndefined();

    // 3. EndpointEditor omits unmounted devices on mounted runs while preserving `(unmounted)` fallback on broken runs:
    const mountedEpHtml = renderToStaticMarkup(
      <EndpointEditor lib={lib} design={design} label="A" value={{ placementId: 'sw2', portRef: 'osfp/2' }} onChange={() => {}} />,
    );
    expect(mountedEpHtml).toContain('SW2 ·');
    expect(mountedEpHtml).toContain('PDU1 ·');
    expect(mountedEpHtml).not.toContain('SW1 ·');
    expect(mountedEpHtml).not.toContain('PDU2 ·');

    const unmountedEpHtml = renderToStaticMarkup(
      <EndpointEditor lib={lib} design={design} label="A" value={{ placementId: 'sw1', portRef: 'osfp/2' }} onChange={() => {}} />,
    );
    expect(unmountedEpHtml).toContain('SW1 · 64x800G OSFP Switch (2PSU) (unmounted)');

    // 4. DC Layout -> Cross-rack cabling (`crossRackLayout`, `CrossCablingPanel`, `planCrossCables`, `pruneCrossCables`):
    expect(crossRackLayout(lib, design).map((d) => d.placement.label)).toEqual(['SW2']);

    const peerDesign = newDesign('peer-rack', 'Peer Rack', 'network-42ru-600', 'PER');
    peerDesign.placements.push(newPlacement('peer-sw', 'switch-64x800g-osfp', 'TOR1', { kind: 'rack', position: 1, face: 'front' }));
    peerDesign.crossRack = [
      { placementId: 'peer-sw', portRef: 'osfp/1' },
      { placementId: 'peer-sw', portRef: 'osfp/2' },
    ];
    const designs = (id: string) => (id === design.id ? design : id === peerDesign.id ? peerDesign : undefined);
    const rowAdded = addRowAfter(newLayout('dc1', 'DC 1'));
    const rowId = rowAdded.id!;
    const dcLayout: DcLayout = {
      ...rowAdded.layout,
      assignments: [
        { id: 'r1', rowId, startTile: 0, designId: design.id, label: 'R1' },
        { id: 'r2', rowId, startTile: 1, designId: peerDesign.id, label: 'R2' },
      ],
      crossCables: [
        {
          id: 'xc-unmounted',
          mediaId: 'aec-800g',
          from: [{ assignmentId: 'r1', placementId: 'sw1', portRef: 'osfp/1' }],
          to: [{ assignmentId: 'r2', placementId: 'peer-sw', portRef: 'osfp/1' }],
        },
        {
          id: 'xc-mounted',
          mediaId: 'aec-800g',
          from: [{ assignmentId: 'r1', placementId: 'sw2', portRef: 'osfp/1' }],
          to: [{ assignmentId: 'r2', placementId: 'peer-sw', portRef: 'osfp/2' }],
        },
      ],
    };

    expect(pruneCrossCables(designs, dcLayout, lib).crossCables?.map((c) => c.id)).toEqual(['xc-mounted']);
    expect(
      applicableCrossCables(
        lib,
        designs,
        dcLayout,
        [{ assignmentId: 'r1', placementId: 'sw1', portRef: 'osfp/1' }],
        [{ assignmentId: 'r2', placementId: 'peer-sw', portRef: 'osfp/1' }],
      ),
    ).toEqual([]);
    expect(
      planCrossCables(
        lib,
        designs,
        dcLayout,
        [{ assignmentId: 'r1', placementId: 'sw1', portRef: 'osfp/1' }],
        [{ assignmentId: 'r2', placementId: 'peer-sw', portRef: 'osfp/1' }],
        'aec-800g',
      ).error,
    ).toMatch(/does not fit/);

    const crossPanelHtml = renderToStaticMarkup(
      <CrossCablingPanel
        lib={lib}
        designs={designs}
        layout={dcLayout}
        sides={{ a: 'r1', b: 'r2' }}
        onSides={() => {}}
        onChange={() => {}}
      />,
    );
    expect(crossPanelHtml).toContain('SW2');
    expect(crossPanelHtml).not.toContain('SW1');

    // 5. DC Layout -> Tracing (`rackPortLayout`, `TracePanel`, `normalizeTracePicks`, `sidePorts`, `traceTopology`, `traceDrawing`):
    expect(rackPortLayout(lib, design).map((d) => d.placement.label)).toEqual(['SW2', 'PDU1']);
    expect(
      normalizeTracePicks(lib, design, [
        { placementId: 'sw1', portRef: 'osfp/1' },
        { placementId: 'sw2', portRef: 'osfp/1' },
      ]),
    ).toEqual([{ placementId: 'sw2', portRef: 'osfp/1' }]);
    const r1WholePorts = sidePorts(lib, designs, dcLayout, { assignmentId: 'r1' });
    expect(r1WholePorts.length).toBeGreaterThan(0);
    expect(r1WholePorts.every((k) => k.startsWith('r1#sw2#') || k.startsWith('r1#pdu1#'))).toBe(true);

    const designWithBrokenInRack: RackDesign = {
      ...design,
      cables: [
        {
          id: 'c-broken',
          mediaId: 'dac-800g',
          route: 'left',
          quantity: 1,
          from: [{ placementId: 'sw1', portRef: 'osfp/2' }],
          to: [{ placementId: 'sw2', portRef: 'osfp/2' }],
        },
      ],
    };
    const designsWithBroken = (id: string) =>
      id === design.id ? designWithBrokenInRack : id === peerDesign.id ? peerDesign : undefined;
    const traced = traceTopology(lib, designsWithBroken, dcLayout, { assignmentId: 'r1' });
    expect(traced.links.some((l) => l.a.includes('#sw1#') || l.b.includes('#sw1#'))).toBe(false);
    expect(
      traceDrawing(
        lib,
        designsWithBroken,
        dcLayout,
        { id: 't1', name: 'R1 → all', layoutId: dcLayout.id, a: { assignmentId: 'r1' }, ...traced },
        new Set(),
        false,
      ).nodes.map((n) => n.label),
    ).toEqual(['SW2', 'TOR1']);

    const tracePanelHtml = renderToStaticMarkup(
      <TracePanel lib={lib} designs={designs} layout={dcLayout} sides={{ a: { assignmentId: 'r1' } }} onSides={() => {}} />,
    );
    expect(tracePanelHtml).toContain('SW2');
    expect(tracePanelHtml).toContain('PDU1');
    expect(tracePanelHtml).not.toContain('SW1');
    expect(tracePanelHtml).not.toContain('PDU2');
  });
});
