import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SHIPPED_CATALOG, emptyProjectWithTestDevices, CATALOG_DEVICE_FIXTURES } from './catalog-fixture';
import { Library } from '../library/library';
import { newCable } from '../optics/factory';
import type { CableMedia } from '../optics/types';
import type { DeviceDefinition } from '../device/types';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { compatibleCableAssemblies, isCompatibleCableRun } from '../design/cabling';
import { toggleCrossRack } from '../design/cross-rack';
import { designIssues } from '../design/issues';
import type { RackDesign } from '../design/types';
import { newLayout } from '../layout/factory';
import { addRowAfter } from '../layout/insert';
import { assignTiles } from '../layout/assign';
import { planCrossCables } from '../layout/cross-cables';
import type { DesignLookup } from '../layout/tiles';
import type { DcLayout } from '../layout/types';
import {
  bypassPassThrough,
  reconcileLayoutTraces,
  reconcileTrace,
  traceDrawing,
  tracePortKey,
  traceTopology,
  type TopoTrace,
} from '../layout/topo-trace';
import { TraceView } from '../../features/layout/trace-view';
import { useTraces } from '../../state/traces';

class FakeIFrameElement {}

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

  dispatch(
    type: string,
    init: { button?: number; buttons?: number; detail?: number; pointerId?: number; clientX?: number; clientY?: number } = {},
  ): void {
    if (this instanceof FakeElement && this.disabled) return;
    const chain: FakeNode[] = [];
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
    for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) {
      chain.push(cur);
    }
    let stopped = false;
    const ev: FakeDomEvent = {
      type,
      bubbles: true,
      cancelable: true,
      defaultPrevented: false,
      button: init.button ?? 0,
      buttons: init.buttons ?? (type === 'pointermove' ? 1 : 0),
      detail: init.detail ?? (type === 'dblclick' ? 2 : 1),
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
      ev.currentTarget = chain[i];
      chain[i].invokeListeners(type, true, ev);
    }
    for (let i = 0; i < chain.length && !stopped; i += 1) {
      ev.currentTarget = chain[i];
      chain[i].invokeListeners(type, false, ev);
    }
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
  selected = false;
  defaultSelected = false;
  value = '';
  scrollTop = 0;
  scrollLeft = 0;
  clientWidth = 1280;
  clientHeight = 800;
  private attrs = new Map<string, string>();
  private capturedPointers = new Set<number>();

  constructor(tag: string, ownerDocument: FakeDocument, isSvg = false) {
    const normalized = isSvg ? tag : tag.toUpperCase();
    super(1, normalized, ownerDocument);
    this.tagName = normalized;
  }

  get options(): FakeElement[] {
    return this.childNodes.filter((c): c is FakeElement => c instanceof FakeElement && c.tagName === 'OPTION');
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
    return { x: 0, y: 0, left: 0, top: 0, right: 1280, bottom: 800, width: 1280, height: 800, toJSON: () => ({}) };
  }

  getScreenCTM() {
    return null;
  }

  querySelector(selector: string): FakeElement | null {
    const attrMatch = /^\[([\w-]+)\]$/.exec(selector);
    if (attrMatch) {
      return this.queryAll((el) => el.getAttribute(attrMatch[1]) !== null)[0] ?? null;
    }
    const tag = selector.toLowerCase();
    return this.queryAll((el) => el.tagName.toLowerCase() === tag)[0] ?? null;
  }

  closest(selector: string): FakeElement | null {
    const tag = selector.toLowerCase();
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
    for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) {
      if (cur instanceof FakeElement && cur.tagName.toLowerCase() === tag) return cur;
    }
    return null;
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

interface FakeWindow {
  document: FakeDocument;
  HTMLIFrameElement: typeof FakeIFrameElement;
  Event: new () => object;
  addEventListener: FakeDocument['addEventListener'];
  removeEventListener: FakeDocument['removeEventListener'];
  dispatch: FakeDocument['dispatch'];
}

class FakeDocument extends FakeNode {
  body: FakeElement;
  documentElement: FakeElement;
  activeElement: FakeElement | null = null;
  HTMLIFrameElement = FakeIFrameElement;
  defaultView: FakeWindow;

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
      Event: class {},
      addEventListener: this.addEventListener.bind(this),
      removeEventListener: this.removeEventListener.bind(this),
      dispatch: this.dispatch.bind(this),
    };
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this, false);
  }

  createElementNS(_ns: string, tag: string): FakeElement {
    return new FakeElement(tag, this, true);
  }

  createTextNode(text: string): FakeText {
    return new FakeText(text, this);
  }
}

let unmountActiveRoot: (() => void) | null = null;
let resetAppStore: (() => void) | null = null;
const savedGlobals = new Map<string, unknown>();

function installFakeDom(): { doc: FakeDocument; container: FakeElement } {
  const g = globalThis as Record<string, unknown>;
  for (const k of ['window', 'document', 'localStorage', 'confirm', 'alert', 'IS_REACT_ACT_ENVIRONMENT', 'HTMLElement', 'HTMLIFrameElement']) {
    if (!savedGlobals.has(k)) savedGlobals.set(k, g[k]);
  }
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
  const doc = new FakeDocument();
  g.document = doc;
  g.window = doc.defaultView;
  g.localStorage = storage;
  g.confirm = () => true;
  g.alert = () => {};
  g.HTMLElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  return { doc, container };
}

afterEach(() => {
  if (unmountActiveRoot) {
    act(() => {
      unmountActiveRoot?.();
    });
    unmountActiveRoot = null;
  }
  useTraces.getState().clear();
  useTraces.getState().setHidePass(false);
  resetAppStore?.();
  resetAppStore = null;
  const g = globalThis as Record<string, unknown>;
  for (const [k, v] of savedGlobals.entries()) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
  savedGlobals.clear();
});

describe('DC Layout Topo tracing with Port: any (`portRef: ""`) in-rack cable runs', () => {
  it('traces single-rack, whole-rack (`Row1-01 -> all`), and server-to-server (`Row1-01 SRV1 -> Row1-02 SRV1`) topologies across `Port: any` runs in `layout.right.trace-panel` and `layout.canvas.viewport`', async () => {
    const lib = new Library(SHIPPED_CATALOG, emptyProjectWithTestDevices());

    let computeRack = newDesign('compute-rack', 'Compute Rack', 'network-48ru-600', 'CMP');
    computeRack.placements.push(
      newPlacement('srv1', 'gpu-server-8ru-4x800g', 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
      newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 9, face: 'front' }),
    );
    const crossPorts = [33, 34, 35, 36];
    computeRack = {
      ...computeRack,
      crossRack: toggleCrossRack(
        computeRack,
        crossPorts.map((i) => ({ placementId: 'sw1', portRef: `osfp/${i}` })),
        lib,
      ).crossRack,
      cables: [
        {
          id: 'c-srv-sw-4',
          mediaId: 'dac-800g',
          from: [{ placementId: 'srv1', portRef: '' }],
          to: [{ placementId: 'sw1', portRef: '' }],
          route: 'left',
          quantity: 4,
        },
      ],
    };
    expect(designIssues(lib, computeRack).count).toBe(0);
    expect(isCompatibleCableRun(lib, computeRack, computeRack.cables[0]!)).toBe(true);

    const designs: DesignLookup = (id) => (id === computeRack.id ? computeRack : undefined);
    const rowRes = addRowAfter(newLayout('hall-1', 'Hall 1'));
    const singleRackLayout = assignTiles(
      lib,
      designs,
      rowRes.layout,
      [
        { rowId: rowRes.id!, tile: 0 },
        { rowId: rowRes.id!, tile: 1 },
      ],
      computeRack.id,
    ).layout;
    const [r1, r2] = singleRackLayout.assignments;

    // 1. Single-rack trace BEFORE cross-rack cables are added: traces all 4 `Port: any` DAC cables (`2 devices · 4 cables · 4 ports`).
    const soloRes = traceTopology(lib, designs, singleRackLayout, { assignmentId: r1!.id });
    expect(soloRes.links).toHaveLength(4);
    expect(soloRes.links.every((l) => l.kind === 'cable' && l.mediaId === 'dac-800g')).toBe(true);

    const soloTrace: TopoTrace = {
      id: 'trace-solo',
      name: 'Row1-01 → all',
      layoutId: singleRackLayout.id,
      a: { assignmentId: r1!.id },
      ...soloRes,
    };
    const soloSvg = renderToStaticMarkup(<TraceView lib={lib} designs={designs} layout={singleRackLayout} trace={soloTrace} />);
    expect(soloSvg).toContain('Row1-01 → all · 2 devices · 4 cables · 4 ports');
    expect(soloSvg).toContain('4 × 800G OSFP DAC · 4 ports');
    expect(soloSvg).toContain('A · SRV1');
    expect(soloSvg).toContain('A · SW1');

    // 2. Wire cross-rack ports 33..36 between Row1-01 SW1 and Row1-02 SW1 with `800G OSFP AOC`.
    const plannedCross = planCrossCables(
      lib,
      designs,
      singleRackLayout,
      crossPorts.map((i) => ({ assignmentId: r1!.id, placementId: 'sw1', portRef: `osfp/${i}` })),
      crossPorts.map((i) => ({ assignmentId: r2!.id, placementId: 'sw1', portRef: `osfp/${i}` })),
      'aoc-800g',
    );
    expect(plannedCross.error).toBeUndefined();
    const cabledLayout: DcLayout = {
      ...singleRackLayout,
      crossCables: plannedCross.cables.map((c, i) => ({ id: `xc-${i + 1}`, ...c })),
    };

    // 3. Whole-rack trace (`Row1-01 -> all`): includes `SRV1 <-> SW1` (`4 x 800G OSFP DAC`) in BOTH racks + `4 x 800G OSFP AOC` cross-rack (`4 devices · 12 cables · 12 ports`).
    const wholeRes = traceTopology(lib, designs, cabledLayout, { assignmentId: r1!.id });
    expect(wholeRes.links).toHaveLength(12);
    expect(wholeRes.links.filter((l) => l.kind === 'cable')).toHaveLength(8);
    expect(wholeRes.links.filter((l) => l.kind === 'cross')).toHaveLength(4);

    const wholeTrace: TopoTrace = {
      id: 'trace-whole',
      name: 'C01-Row1-01 → all',
      layoutId: cabledLayout.id,
      a: { assignmentId: r1!.id },
      ...wholeRes,
    };
    const wholeDrawing = traceDrawing(lib, designs, cabledLayout, wholeTrace, new Set());
    expect(wholeDrawing.nodes.map((n) => `${n.rack}:${n.label}@${n.column}`).sort()).toEqual([
      'C01-Row1-01:SRV1@0',
      'C01-Row1-01:SW1@0',
      'C01-Row1-02:SRV1@2',
      'C01-Row1-02:SW1@1',
    ]);
    const wholeSvg = renderToStaticMarkup(<TraceView lib={lib} designs={designs} layout={cabledLayout} trace={wholeTrace} />);
    expect(wholeSvg).toContain('C01-Row1-01 → all · 4 devices · 12 cables · 12 ports');
    expect(wholeSvg).toContain('4 × 800G OSFP DAC · 4 ports<');
    expect(wholeSvg).toContain('4 × 800G OSFP AOC · 4 ports · cross-rack');

    // 4. Pinned single-port trace (`Row1-01 SRV1 be/1 -> Row1-02 SRV1 be/1`): traverses 1 DAC + 4 cross-rack uplinks + 1 DAC = 6 links.
    const singlePortRes = traceTopology(
      lib,
      designs,
      cabledLayout,
      { assignmentId: r1!.id, ports: [{ placementId: 'srv1', portRef: 'be/1' }] },
      { assignmentId: r2!.id, ports: [{ placementId: 'srv1', portRef: 'be/1' }] },
    );
    expect(singlePortRes.links).toHaveLength(6);

    // 5. Full interactive `LayoutModule` flow for steps 7 & 8 (`Row1-01 -> all` and `Row1-01 SRV1 -> Row1-02 SRV1`).
    const { container } = installFakeDom();
    const [{ createRoot }, { useAppStore }, { LayoutModule }] = await Promise.all([
      import('react-dom/client'),
      import('../../state/store'),
      import('../../features/layout/layout-module'),
    ]);
    resetAppStore = () => useAppStore.getState().setProject(emptyProjectWithTestDevices());

    useAppStore.getState().setProject({
      ...emptyProjectWithTestDevices(),
      rackDesigns: [computeRack],
      layouts: [cabledLayout],
    });
    useAppStore.getState().setTab('layout');
    useAppStore.getState().select('layout', cabledLayout.id);

    const root = createRoot(container as unknown as Element);
    unmountActiveRoot = () => root.unmount();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const clickBtn = (label: string) => {
      const btn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === label)[0];
      expect(btn, `Expected button "${label}"`).toBeDefined();
      expect(btn.disabled).toBe(false);
      btn.dispatch('click');
    };

    const selectRackTile = (rackLabel: string) => {
      const tile = container.queryAll((el) => el.tagName === 'text' && el.textContent === rackLabel)[0];
      expect(tile, `Expected rack label "${rackLabel}"`).toBeDefined();
      const svg = tile.closest('svg')!;
      act(() => {
        tile.dispatch('pointerdown', { button: 0, clientX: 10, clientY: 10 });
      });
      act(() => {
        svg.dispatch('pointerup', { button: 0, clientX: 10, clientY: 10 });
      });
    };

    try {
      act(() => {
        root.render(<LayoutModule />);
      });

      act(() => {
        clickBtn('Tracing');
      });
      selectRackTile('C01-Row1-01');
      act(() => {
        clickBtn('Set A = C01-Row1-01');
      });
      act(() => {
        clickBtn('⌖ Trace');
      });
      expect(container.textContent).toContain('12 links traced.');
      expect(container.textContent).toContain('C01-Row1-01 → all · 4 devices · 12 cables · 12 ports');

      // Return to floor plan, select C01-Row1-02 as Side B, pick SRV1 on both A and B sides, and run `⌖ Trace`.
      const traceRow = container.queryAll((el) => el.classList.contains('palette-item'))[0]!;
      act(() => {
        traceRow.dispatch('click');
      });
      selectRackTile('C01-Row1-02');
      act(() => {
        clickBtn('Set B = C01-Row1-02');
      });

      const srv1PickButtons = container.queryAll(
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === '☐ SRV1',
      );
      expect(srv1PickButtons).toHaveLength(2);
      act(() => {
        srv1PickButtons[0]!.dispatch('click');
        srv1PickButtons[1]!.dispatch('click');
      });
      act(() => {
        clickBtn('⌖ Trace');
      });

      expect(container.textContent).not.toContain('No path from A to B.');
      expect(container.textContent).toContain('12 links traced.');
      expect(container.textContent).toContain('4 devices · 12 cables · 12 ports');
      expect(container.textContent).toContain('A · SRV1');
      expect(container.textContent).toContain('B · SRV1');
      expect(useTraces.getState().traces).toHaveLength(2);
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });

  it('reserves cross-rack and port-bound legs before allocating Port: any runs, keeps multi-run allocations disjoint, and reconciles live edits cleanly', () => {
    const lib = new Library(SHIPPED_CATALOG, emptyProjectWithTestDevices());

    // Mark the FIRST 4 ports (`osfp/1..4`) as cross-rack and bind `osfp/5` to `SRV2 be/1`, then wire `SRV1 any -> SW1 any x4` and `SRV2 any -> SW1 any x3`.
    let rack = newDesign('mix-rack', 'Mixed Compute Rack', 'network-48ru-600', 'MIX');
    rack.placements.push(
      newPlacement('srv1', 'gpu-server-8ru-4x800g', 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
      newPlacement('srv2', 'gpu-server-8ru-4x800g', 'SRV2', { kind: 'rack', position: 9, face: 'front' }),
      newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 25, face: 'front' }),
    );
    const crossFirst4 = [1, 2, 3, 4];
    rack = {
      ...rack,
      crossRack: toggleCrossRack(
        rack,
        crossFirst4.map((i) => ({ placementId: 'sw1', portRef: `osfp/${i}` })),
        lib,
      ).crossRack,
      cables: [
        {
          id: 'c-any-srv1',
          mediaId: 'dac-800g',
          from: [{ placementId: 'srv1', portRef: '' }],
          to: [{ placementId: 'sw1', portRef: '' }],
          route: 'left',
          quantity: 4,
        },
        {
          id: 'c-bound-srv2',
          mediaId: 'dac-800g',
          from: [{ placementId: 'srv2', portRef: 'be/1' }],
          to: [{ placementId: 'sw1', portRef: 'osfp/5' }],
          route: 'left',
          quantity: 1,
        },
        {
          id: 'c-any-srv2',
          mediaId: 'dac-800g',
          from: [{ placementId: 'srv2', portRef: '' }],
          to: [{ placementId: 'sw1', portRef: '' }],
          route: 'right',
          quantity: 3,
        },
      ],
    };

    expect(designIssues(lib, rack).count).toBe(0);
    const assemblies = compatibleCableAssemblies(lib, rack);
    expect(assemblies).toHaveLength(8);

    // `c-bound-srv2` keeps `srv2#be/1` & `sw1#osfp/5`, `crossRack` keeps `sw1#osfp/1..4`, so `Port: any` runs take `sw1#osfp/6..12` and `srv2#be/2..4`!
    const swPorts = assemblies.flatMap((a) => [...a.from, ...a.to]).filter((e) => e.placementId === 'sw1').map((e) => e.portRef);
    expect(swPorts.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))).toEqual([
      'osfp/5',
      'osfp/6',
      'osfp/7',
      'osfp/8',
      'osfp/9',
      'osfp/10',
      'osfp/11',
      'osfp/12',
    ]);

    const rowRes = addRowAfter(newLayout('hall-mix', 'Hall Mix'));
    let layout = assignTiles(
      lib,
      (id) => (id === rack.id ? rack : undefined),
      rowRes.layout,
      [
        { rowId: rowRes.id!, tile: 0 },
        { rowId: rowRes.id!, tile: 1 },
      ],
      rack.id,
    ).layout;
    const [a1, a2] = layout.assignments;
    const crossPlan = planCrossCables(
      lib,
      (id) => (id === rack.id ? rack : undefined),
      layout,
      crossFirst4.map((i) => ({ assignmentId: a1!.id, placementId: 'sw1', portRef: `osfp/${i}` })),
      crossFirst4.map((i) => ({ assignmentId: a2!.id, placementId: 'sw1', portRef: `osfp/${i}` })),
      'aoc-800g',
    );
    layout = {
      ...layout,
      crossCables: crossPlan.cables.map((c, i) => ({ id: `xc-${i + 1}`, ...c })),
    };

    const lookup1: DesignLookup = (id) => (id === rack.id ? rack : undefined);
    const traced = traceTopology(lib, lookup1, layout, { assignmentId: a1!.id });
    // 8 in-rack links in a1 + 4 cross-rack links + 8 in-rack links in a2 = 20 links; SW1 has 4 + 8 = 12 distinct cabled ports!
    expect(traced.links).toHaveLength(20);
    const savedTrace: TopoTrace = {
      id: 't-mix',
      name: 'Row1-01 → all',
      layoutId: layout.id,
      a: { assignmentId: a1!.id },
      ...traced,
    };
    const d1 = traceDrawing(lib, lookup1, layout, savedTrace, new Set());
    expect(d1.nodes.find((n) => n.key === `${a1!.id}#sw1`)?.ports).toBe(12);

    // Unmarking `crossRack` (`crossRack: undefined`) drops cross-rack links AND shifts `Port: any` onto `osfp/1..4, 6..8` without losing in-rack links in `reconcileTrace` OR direct `traceDrawing`!
    const rackNoCross: RackDesign = { ...rack, crossRack: undefined };
    const lookupNoCross: DesignLookup = (id) => (id === rackNoCross.id ? rackNoCross : undefined);
    const reconciledNoCross = reconcileTrace(lib, lookupNoCross, layout, savedTrace);
    expect(reconciledNoCross?.links).toHaveLength(8);
    const directDrawingNoCross = traceDrawing(lib, lookupNoCross, layout, savedTrace, new Set());
    expect(directDrawingNoCross.nodes.map((n) => n.label).sort()).toEqual(['SRV1', 'SRV2', 'SW1']);
    expect(directDrawingNoCross.edges.reduce((sum, e) => sum + e.cables, 0)).toBe(8);

    // Reducing `c-any-srv1` quantity from 4 -> 2 updates reconciled & drawn cable counts immediately; making all runs incompatible prunes the trace.
    const rackShrunk: RackDesign = {
      ...rackNoCross,
      cables: rackNoCross.cables.map((c) => (c.id === 'c-any-srv1' ? { ...c, quantity: 2 } : c)),
    };
    const lookupShrunk: DesignLookup = (id) => (id === rackShrunk.id ? rackShrunk : undefined);
    expect(reconcileLayoutTraces(lib, lookupShrunk, layout, [savedTrace])[0]?.links).toHaveLength(6);
    expect(traceDrawing(lib, lookupShrunk, layout, savedTrace, new Set()).edges.reduce((s, e) => s + e.cables, 0)).toBe(6);

    const rackIncompatible: RackDesign = {
      ...rackNoCross,
      placements: rackNoCross.placements.map((p) =>
        p.id === 'sw1' ? { ...p, groupSettings: { osfp: { reach: 'DR8' } } } : p,
      ),
    };
    const lookupIncompatible: DesignLookup = (id) => (id === rackIncompatible.id ? rackIncompatible : undefined);
    expect(traceTopology(lib, lookupIncompatible, layout, { assignmentId: a1!.id }).links).toEqual([]);
    expect(reconcileTrace(lib, lookupIncompatible, layout, savedTrace)).toBeUndefined();
    expect(traceDrawing(lib, lookupIncompatible, layout, savedTrace, new Set()).edges).toEqual([]);
  });

  it('supports pass-through housings (`Hide pass-through`), forward/reversed 1->4 breakouts, 2xDR4 dual-leg optics, repeatable stacks, and endpoint-only power cords', () => {
    const breakoutAec4x100: CableMedia = {
      ...newCable('vendora-400g-4x100g-aec'),
      name: 'VendorA 400G 4x100G AEC',
      type: 'aec',
      speedGbps: 400,
      powerWPerEnd: 10,
      ends: {
        a: { count: 1, connector: 'QSFP-DD' },
        b: { count: 4, connector: 'QSFP28' },
      },
    };

    const baseTray = CATALOG_DEVICE_FIXTURES.find((d) => d.id === 'gpu-tray-1ru-lc-4x800g')!;
    const repeatableTray: DeviceDefinition = {
      ...baseTray,
      id: 'vendora-rep-tray-4x800g',
      name: '1RU Repeatable Compute Tray (4x800G OSFP)',
      repeatable: true,
    };
    const qsfp28Tray: DeviceDefinition = {
      ...baseTray,
      id: 'vendora-tray-32x100g-qsfp28',
      name: '1RU Compute Tray (32x100G QSFP28)',
      ports: [
        {
          id: 'qsfp28',
          label: 'QSFP28',
          role: 'data',
          formFactor: 'QSFP28',
          count: 32,
          speedGbps: 100,
          lanes: 4,
          face: 'front',
          rows: 2,
          breakoutModes: [],
        },
      ],
      breakoutProfiles: [],
      defaultProfileId: undefined,
    };

    const lib = new Library(SHIPPED_CATALOG, {
      ...emptyProjectWithTestDevices(),
      devices: [...CATALOG_DEVICE_FIXTURES, repeatableTray, qsfp28Tray],
      cableMedia: [breakoutAec4x100],
    });

    // 1. Structured pass-through housing (`PP1`) with two disjoint `Port: any` server runs (`SRV1 x4`, `SRV2 x4`) -> trunk -> Leaf `PP1` -> `SW1` (`Port: any x8`):
    const trunkPorts = Array.from({ length: 8 }, (_, i) => `rc1/${i + 1}`);
    const gpuStructured = newDesign('gpu-sc', 'GPU Structured Rack', 'network-48ru-600', 'GSC');
    gpuStructured.placements.push(
      {
        ...newPlacement('srv1', 'gpu-server-8ru-4x800g', 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
        groupSettings: { be: { reach: 'DR4' } },
      },
      {
        ...newPlacement('srv2', 'gpu-server-8ru-4x800g', 'SRV2', { kind: 'rack', position: 9, face: 'front' }),
        groupSettings: { be: { reach: 'DR4' } },
      },
      newPlacement('pp1', 'fiber-housing-2ru-144xmpo8', 'PP1', { kind: 'rack', position: 45, face: 'front' }),
    );
    gpuStructured.crossRack = trunkPorts.map((portRef) => ({ placementId: 'pp1', portRef, connector: 1 }));
    gpuStructured.cables.push(
      {
        id: 'g-srv1',
        mediaId: 'mpo8-smf',
        from: [{ placementId: 'srv1', portRef: '' }],
        to: [{ placementId: 'pp1', portRef: '' }],
        route: 'left',
        quantity: 4,
      },
      {
        id: 'g-srv2',
        mediaId: 'mpo8-smf',
        from: [{ placementId: 'srv2', portRef: '' }],
        to: [{ placementId: 'pp1', portRef: '' }],
        route: 'right',
        quantity: 4,
      },
    );

    const leafStructured = newDesign('leaf-sc', 'Leaf Structured Rack', 'network-48ru-600', 'LSC');
    leafStructured.placements.push(
      {
        ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 20, face: 'front' }),
        groupSettings: { osfp: { reach: 'DR4' } },
      },
      newPlacement('pp1', 'fiber-housing-2ru-144xmpo8', 'PP1', { kind: 'rack', position: 45, face: 'front' }),
    );
    leafStructured.crossRack = trunkPorts.map((portRef) => ({ placementId: 'pp1', portRef, connector: 1 }));
    leafStructured.cables.push({
      id: 'l-sw1',
      mediaId: 'mpo8-smf',
      from: [{ placementId: 'pp1', portRef: '' }],
      to: [{ placementId: 'sw1', portRef: '' }],
      route: 'left',
      quantity: 8,
    });

    const scLookup: DesignLookup = (id) => (id === gpuStructured.id ? gpuStructured : id === leafStructured.id ? leafStructured : undefined);
    const scLayout = {
      id: 'l-sc-any',
      rows: [{ id: 'r1', name: 'Row1', tileCount: 4, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 400, frontFacing: 'west' }],
      assignments: [
        { id: 'rk-gpu', rowId: 'r1', startTile: 0, designId: gpuStructured.id, label: 'Row1-01' },
        { id: 'rk-leaf', rowId: 'r1', startTile: 1, designId: leafStructured.id, label: 'Row1-02' },
      ],
      crossCables: [
        {
          id: 'trunk-8',
          mediaId: 'mpo8-160f-trunk-smf',
          from: trunkPorts.map((portRef) => ({ assignmentId: 'rk-gpu', placementId: 'pp1', portRef, connector: 1 })),
          to: trunkPorts.map((portRef) => ({ assignmentId: 'rk-leaf', placementId: 'pp1', portRef, connector: 1 })),
        },
      ],
    } as unknown as DcLayout;

    // SRV1 -> SW1 never leaks into SRV2 because SRV1 (`fc1/1..4`) and SRV2 (`fc1/5..8`) get disjoint housing ports;
    // `bypassPassThrough` collapses SRV1's 4 chains into 4 direct `SRV1 <-> SW1` links!
    const srv1Ports = [1, 2, 3, 4].map((i) => ({ placementId: 'srv1', portRef: `be/${i}`, connector: 1 }));
    const srv1ToLeaf = traceTopology(
      lib,
      scLookup,
      scLayout,
      { assignmentId: 'rk-gpu', ports: srv1Ports },
      { assignmentId: 'rk-leaf', ports: Array.from({ length: 64 }, (_, i) => ({ placementId: 'sw1', portRef: `osfp/${i + 1}`, connector: 1 })) },
    );
    expect(srv1ToLeaf.links.some((l) => l.a.includes('#srv2#') || l.b.includes('#srv2#'))).toBe(false);
    const bypassedSrv1 = bypassPassThrough(lib, srv1ToLeaf.links, scLookup, scLayout);
    expect(bypassedSrv1).toHaveLength(4);
    expect(bypassedSrv1.every((l) => l.kind === 'cross')).toBe(true);

    // 2. Forward and reversed `1 -> 4` breakout `Port: any` runs (`8` cables, `32` ports) + `2xDR4` dual-leg `Port: any` run (`4` cables across `osfp/1~1..2~2`):
    for (const reversed of [false, true]) {
      const brkDesign = newDesign('brk', 'Breakout Rack', 'network-48ru-600');
      brkDesign.placements.push(
        newPlacement('gpu1', qsfp28Tray.id, 'GPU1', { kind: 'rack', position: 1, face: 'front' }),
        {
          ...newPlacement('sw1', 'switch-32x400g-qsfpdd', 'SW1', { kind: 'rack', position: 10, face: 'front' }),
          portSettings: Object.fromEntries(
            Array.from({ length: 8 }, (_, i) => [`qsfpdd/${i + 1}`, { mode: '4x100G', reach: 'AEC' }]),
          ),
        },
      );
      brkDesign.cables.push({
        id: 'c-brk-8',
        mediaId: breakoutAec4x100.id,
        from: [{ placementId: reversed ? 'gpu1' : 'sw1', portRef: '' }],
        to: [{ placementId: reversed ? 'sw1' : 'gpu1', portRef: '' }],
        route: 'left',
        quantity: 8,
      });
      const brkLookup: DesignLookup = (id) => (id === brkDesign.id ? brkDesign : undefined);
      const brkLayout = {
        id: 'l-brk',
        assignments: [{ id: 'r1', rowId: 'row1', startTile: 0, designId: brkDesign.id, label: 'Row1-01' }],
      } as unknown as DcLayout;
      const brkRes = traceTopology(lib, brkLookup, brkLayout, { assignmentId: 'r1' });
      expect(brkRes.links).toHaveLength(32);
      const brkDraw = traceDrawing(
        lib,
        brkLookup,
        brkLayout,
        { id: 't-brk', name: 'Row1-01 → all', layoutId: 'l-brk', a: { assignmentId: 'r1' }, ...brkRes },
        new Set(),
      );
      expect(brkDraw.edges).toMatchObject([{ cables: 8, count: 32 }]);
    }

    const dualLegDesign = newDesign('dual-leg', 'Dual Leg Rack', 'network-48ru-600');
    dualLegDesign.placements.push(
      {
        ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        groupSettings: { osfp: { mode: '2x400G', reach: '2xDR4' } },
      },
      newPlacement('pp1', 'fiber-housing-2ru-144xmpo8', 'PP1', { kind: 'rack', position: 40, face: 'front' }),
    );
    dualLegDesign.cables.push({
      id: 'c-2xdr4-4',
      mediaId: 'mpo12-smf',
      from: [{ placementId: 'sw1', portRef: '' }],
      to: [{ placementId: 'pp1', portRef: '' }],
      route: 'left',
      quantity: 4,
    });
    const dualLookup: DesignLookup = (id) => (id === dualLegDesign.id ? dualLegDesign : undefined);
    const dualLayout = {
      id: 'l-dual',
      assignments: [{ id: 'r1', rowId: 'row1', startTile: 0, designId: dualLegDesign.id, label: 'Row1-01' }],
    } as unknown as DcLayout;
    const dualRes = traceTopology(lib, dualLookup, dualLayout, { assignmentId: 'r1' });
    expect(dualRes.links).toHaveLength(4);
    const dualEnds = new Set(dualRes.links.flatMap((l) => [l.a, l.b]));
    expect(dualEnds.has(tracePortKey({ assignmentId: 'r1', placementId: 'sw1', portRef: 'osfp/1', connector: 1 }))).toBe(true);
    expect(dualEnds.has(tracePortKey({ assignmentId: 'r1', placementId: 'sw1', portRef: 'osfp/1', connector: 2 }))).toBe(true);
    expect(dualEnds.has(tracePortKey({ assignmentId: 'r1', placementId: 'sw1', portRef: 'osfp/2', connector: 1 }))).toBe(true);
    expect(dualEnds.has(tracePortKey({ assignmentId: 'r1', placementId: 'sw1', portRef: 'osfp/2', connector: 2 }))).toBe(true);

    // 3. Repeatable placements: targeting `srv1@2` (`SRV2`, `quantity = 4`) wires ONLY `SRV2`; bulk `srv1` (`repeat = 4`, `quantity = 16`) wires all `SRV1..SRV4`!
    const makeRepeatRack = (epPlacementId: string, quantity: number): RackDesign => {
      const d = newDesign('rep', 'Repeat Rack', 'network-48ru-600');
      d.placements.push(
        {
          ...newPlacement('srv1', repeatableTray.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
          repeat: 4,
        },
        newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 20, face: 'front' }),
      );
      d.cables.push({
        id: 'c-rep',
        mediaId: 'dac-800g',
        from: [{ placementId: epPlacementId, portRef: '' }],
        to: [{ placementId: 'sw1', portRef: '' }],
        route: 'left',
        quantity,
      });
      return d;
    };

    const singleCopyRack = makeRepeatRack('srv1@2', 4);
    const singleCopyLookup: DesignLookup = (id) => (id === singleCopyRack.id ? singleCopyRack : undefined);
    const repLayout = {
      id: 'l-rep',
      assignments: [{ id: 'r1', rowId: 'row1', startTile: 0, designId: 'rep', label: 'Row1-01' }],
    } as unknown as DcLayout;
    const singleCopyTrace = traceTopology(lib, singleCopyLookup, repLayout, { assignmentId: 'r1' });
    const singleCopyDraw = traceDrawing(
      lib,
      singleCopyLookup,
      repLayout,
      { id: 't1', name: 'Row1-01 → all', layoutId: 'l-rep', a: { assignmentId: 'r1' }, ...singleCopyTrace },
      new Set(),
    );
    expect(singleCopyDraw.nodes.map((n) => n.label).sort()).toEqual(['SRV2', 'SW1']);

    const bulkCopyRack = makeRepeatRack('srv1', 16);
    const bulkCopyLookup: DesignLookup = (id) => (id === bulkCopyRack.id ? bulkCopyRack : undefined);
    const bulkCopyTrace = traceTopology(lib, bulkCopyLookup, repLayout, { assignmentId: 'r1' });
    const bulkCopyDraw = traceDrawing(
      lib,
      bulkCopyLookup,
      repLayout,
      { id: 't2', name: 'Row1-01 → all', layoutId: 'l-rep', a: { assignmentId: 'r1' }, ...bulkCopyTrace },
      new Set(),
    );
    expect(bulkCopyDraw.nodes.map((n) => n.label).sort()).toEqual(['SRV1', 'SRV2', 'SRV3', 'SRV4', 'SW1']);
    expect(bulkCopyDraw.edges.reduce((s, e) => s + e.cables, 0)).toBe(16);

    // 4. `Port: any` power cords (`PDU1 -> SRV1 x2`): excluded from default whole-rack data trace, included when `PDU1` outlets are explicitly picked!
    const pwrDesign = newDesign('pwr-rack', 'Power Rack', 'network-48ru-600');
    pwrDesign.placements.push(
      newPlacement('pdu1', 'pdu-vertical-3ph', 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
      newPlacement('srv1', 'gpu-server-8ru-4x800g', 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
    );
    pwrDesign.cables.push({
      id: 'c-pwr-2',
      mediaId: 'power-c19-c20',
      from: [{ placementId: 'pdu1', portRef: '' }],
      to: [{ placementId: 'srv1', portRef: '' }],
      route: 'left',
      quantity: 2,
    });
    const pwrLookup: DesignLookup = (id) => (id === pwrDesign.id ? pwrDesign : undefined);
    const pwrLayout = {
      id: 'l-pwr',
      assignments: [{ id: 'r1', rowId: 'row1', startTile: 0, designId: pwrDesign.id, label: 'Row1-01' }],
    } as unknown as DcLayout;
    expect(traceTopology(lib, pwrLookup, pwrLayout, { assignmentId: 'r1' }).links).toEqual([]);

    const pduDef = lib.devices.get('pdu-vertical-3ph')!;
    const pduOutlets = pduDef.ports
      .filter((g) => g.role === 'outlet')
      .flatMap((g) => Array.from({ length: g.count }, (_, i) => ({ placementId: 'pdu1', portRef: `${g.id}/${i + 1}` })));
    const pwrPicked = traceTopology(lib, pwrLookup, pwrLayout, { assignmentId: 'r1', ports: pduOutlets });
    expect(pwrPicked.links).toHaveLength(2);
  });
});
