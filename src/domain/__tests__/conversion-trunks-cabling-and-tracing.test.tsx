import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SHIPPED_CATALOG, emptyProjectWithTestDevices } from './catalog-fixture';
import { Library } from '../library/library';
import { newCable } from '../optics/factory';
import { cableConnectorPairs, cablePairs, fiberMap } from '../optics/fiber-map';
import type { CableMedia } from '../optics/types';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { planCable } from '../design/cable-assign';
import { cableRunEndOrientation, compatibleCableAssemblies } from '../design/cabling';
import { designIssues } from '../design/issues';
import type { CableEndpoint, CableRun, RackDesign } from '../design/types';
import { newLayout } from '../layout/factory';
import { addRowAfter } from '../layout/insert';
import { assignTiles } from '../layout/assign';
import { planCrossCables } from '../layout/cross-cables';
import type { DcLayout } from '../layout/types';
import {
  reconcileTrace,
  traceDrawing,
  tracePortKey,
  traceTopology,
  type TopoTrace,
} from '../layout/topo-trace';
import { CableDrawing, conductorPairs } from '../../features/optics/cable-drawing';
import { routeCablingLines, type LegAnchor } from '../../features/designer/cabling-lines';
import { CablingView, computeCablingLayout } from '../../features/designer/cabling-view';
import type { DesignEditor } from '../../features/designer/use-design-editor';
import { TraceView } from '../../features/layout/trace-view';
import { useTraces } from '../../state/traces';

const noopDesignEditor: DesignEditor = {
  rename: () => {},
  setAbbr: () => {},
  addDevice: () => ({}),
  duplicatePlacement: () => ({}),
  moveTo: () => undefined,
  updatePlacement: () => {},
  setRepeat: () => undefined,
  removePlacement: () => {},
  setCrossRack: () => {},
  addCable: () => '',
  addCables: () => [],
  updateCable: () => {},
  removeCable: () => {},
  pickBomItem: () => {},
  setSiAdjustable: () => {},
};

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
  oninput: null = null;
  onchange: null = null;
  private attrs = new Map<string, string>();
  private capturedPointers = new Set<number>();

  constructor(tag: string, ownerDocument: FakeDocument, isSvg = false) {
    const normalized = isSvg ? tag : tag.toUpperCase();
    super(1, normalized, ownerDocument);
    this.tagName = normalized;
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
  oninput: null = null;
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

let unmountActiveRoot: (() => Promise<void>) | null = null;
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

afterEach(async () => {
  if (unmountActiveRoot) {
    await unmountActiveRoot();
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

function build4xMpo12To6xMpo8Trunk(mapping: CableMedia['mapping'] = 'straight'): CableMedia {
  return {
    ...newCable('mpo12-4x-to-mpo8-6x-smf'),
    name: '4x MPO-12F to 6x MPO-8F SMF trunk (48F, Type B)',
    type: 'fiber-sm',
    fiberCount: 48,
    mapping,
    polarity: 'B',
    ends: {
      a: { count: 4, connector: 'MPO-12', gender: 'female', fibers: 12 },
      b: { count: 6, connector: 'MPO-8', gender: 'female', fibers: 8 },
    },
  };
}

describe('Straight non-multiple conversion trunks across Optics & Cables, Rack Designer Cabling, and DC Layout Topo tracing', () => {
  it('matches cableConnectorPairs and cablePairs with Optics & Cables fiberMap for 4x MPO-12F -> 6x MPO-8F, reversed orientation, unused fibers, and partial trunks', () => {
    const trunk = build4xMpo12To6xMpo8Trunk('straight');
    const fm = fiberMap(trunk);
    const opticsPairs = conductorPairs(trunk, fm.pairs)
      .flatMap((row, a) => row.map((fibers, b) => (fibers > 0 ? ([a, b] as [number, number]) : undefined)))
      .filter((x): x is [number, number] => x !== undefined);

    const expectedForward: [number, number][] = [
      [0, 0],
      [0, 1],
      [1, 1],
      [1, 2],
      [2, 3],
      [2, 4],
      [3, 4],
      [3, 5],
    ];
    expect(opticsPairs).toEqual(expectedForward);
    expect(cablePairs(4, 6, false)).toEqual(expectedForward);
    expect(cableConnectorPairs(trunk, 4, 6, 'a')).toEqual(expectedForward);

    // Optics & Cables SVG schematic renders 8 dual-stroke Bezier paths (16 <path> elements total), not 24.
    const opticsSvg = renderToStaticMarkup(<CableDrawing cable={trunk} />);
    expect((opticsSvg.match(/<path\b/g) ?? []).length).toBe(16);

    // Reversed orientation (`fromSide: 'b'`, 6 MPO-8 -> 4 MPO-12) transposes the 8 connected pairs cleanly.
    const expectedReverse: [number, number][] = [
      [0, 0],
      [1, 0],
      [1, 1],
      [2, 1],
      [3, 2],
      [4, 2],
      [4, 3],
      [5, 3],
    ];
    expect(cablePairs(6, 4, false)).toEqual(expectedReverse);
    expect(cableConnectorPairs(trunk, 6, 4, 'b')).toEqual(expectedReverse);

    // Shuffle mapping still expands to all 4 x 6 = 24 pairs.
    const shuffleTrunk = build4xMpo12To6xMpo8Trunk('shuffle');
    expect(cablePairs(4, 6, true)).toHaveLength(24);
    expect(cableConnectorPairs(shuffleTrunk, 4, 6, 'a')).toHaveLength(24);

    // Asymmetric unused-fiber straight cable (3x MPO-12F 12F = 36F -> 6x MPO-8F 8F = 48F, 12F unused on B6) leaves B6 unlinked.
    const asymUnusedB: CableMedia = {
      ...trunk,
      id: 'mpo12-3x-to-mpo8-6x-36f',
      fiberCount: 36,
      ends: {
        a: { count: 3, connector: 'MPO-12', gender: 'female', fibers: 12 },
        b: { count: 6, connector: 'MPO-8', gender: 'female', fibers: 8 },
      },
    };
    expect(fiberMap(asymUnusedB).unusedB).toBe(12);
    expect(cableConnectorPairs(asymUnusedB, 3, 6, 'a')).toEqual([
      [0, 0],
      [0, 1],
      [1, 1],
      [1, 2],
      [2, 3],
      [2, 4],
    ]);

    // Partially populated 10x MMC-16 -> 20x MPO-8 trunk on 10 MMC-16 ports and 16 MPO-8 ports (4 MPO legs spare) pairs 1:2 on MMC 1..8 only.
    const baseLib = new Library(SHIPPED_CATALOG, emptyProjectWithTestDevices());
    const mmcTrunk = baseLib.cableMedia.get('mmc16-mpo8-160f-trunk-smf')!;
    expect(cableConnectorPairs(mmcTrunk, 10, 16, 'a')).toEqual(
      Array.from({ length: 16 }, (_, j) => [Math.floor(j / 2), j]),
    );
  });

  it('routes 8 ordered lines (not 24) in Rack Designer Cabling view for forward, reversed, and Port: any conversion trunks', () => {
    const trunk = build4xMpo12To6xMpo8Trunk('straight');
    const proj = { ...emptyProjectWithTestDevices(), cableMedia: [trunk] };
    const lib = new Library(SHIPPED_CATALOG, proj);

    const design = newDesign('d-conv', 'Conversion Rack', 'network-42ru-600', 'CNV');
    design.placements.push(
      newPlacement('pp1', 'fiber-housing-2ru-144xmpo8', 'PP1', { kind: 'rack', position: 40, face: 'front' }),
      {
        ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 20, face: 'front' }),
        groupSettings: { osfp: { opticId: 'osfp-800g-dr4-ihs' } },
      },
    );

    const swPorts: CableEndpoint[] = [1, 2, 3, 4].map((i) => ({ placementId: 'sw1', portRef: `osfp/${i}` }));
    const ppPorts: CableEndpoint[] = [1, 2, 3, 4, 5, 6].map((i) => ({ placementId: 'pp1', portRef: `fc1/${i}` }));

    const plan = planCable(lib, design, swPorts, ppPorts, trunk.id, 'left');
    expect(plan.error).toBeUndefined();
    expect(plan.runs).toHaveLength(1);

    const forwardDesign: RackDesign = {
      ...design,
      cables: [{ ...plan.runs[0]!, id: 'c-fwd' }],
    };
    expect(designIssues(lib, forwardDesign).count).toBe(0);

    const cabLayout = computeCablingLayout(lib, forwardDesign, ['front', 'rear']);
    expect(cabLayout.lines).toHaveLength(8);
    expect(cabLayout.lines.map((l) => [l.a.portRef, l.b.portRef])).toEqual([
      ['osfp/1', 'fc1/1'],
      ['osfp/1', 'fc1/2'],
      ['osfp/2', 'fc1/2'],
      ['osfp/2', 'fc1/3'],
      ['osfp/3', 'fc1/4'],
      ['osfp/3', 'fc1/5'],
      ['osfp/4', 'fc1/5'],
      ['osfp/4', 'fc1/6'],
    ]);

    const cablingSvg = renderToStaticMarkup(
      <CablingView lib={lib} design={forwardDesign} editor={noopDesignEditor} onSelectCable={() => {}} />,
    );
    expect((cablingSvg.match(/<polyline\b/g) ?? []).length).toBe(8);

    // Highlighting `c-fwd` adds 8 overlay polylines (8 base + 8 focus = 16 total, not 48).
    const focusedSvg = renderToStaticMarkup(
      <CablingView
        lib={lib}
        design={forwardDesign}
        editor={noopDesignEditor}
        selectedCableId="c-fwd"
        onSelectCable={() => {}}
      />,
    );
    expect((focusedSvg.match(/<polyline\b/g) ?? []).length).toBe(16);

    // Reversed bound run (`from` = 6 PP1 MPO-8 ports, `to` = 4 SW1 MPO-12 ports) resolves `fromSide: 'b'` and draws the same 8 connected pairs.
    const reversedRun: CableRun = {
      id: 'c-rev',
      mediaId: trunk.id,
      route: 'left',
      quantity: 1,
      from: ppPorts,
      to: swPorts,
    };
    const reversedDesign: RackDesign = { ...design, cables: [reversedRun] };
    expect(designIssues(lib, reversedDesign).count).toBe(0);
    expect(cableRunEndOrientation(lib, reversedDesign, reversedRun)).toEqual({ fromSide: 'b', toSide: 'a' });

    const revCabLayout = computeCablingLayout(lib, reversedDesign, ['front', 'rear']);
    expect(revCabLayout.lines.map((l) => [l.a.portRef, l.b.portRef])).toEqual([
      ['fc1/1', 'osfp/1'],
      ['fc1/2', 'osfp/1'],
      ['fc1/2', 'osfp/2'],
      ['fc1/3', 'osfp/2'],
      ['fc1/4', 'osfp/3'],
      ['fc1/5', 'osfp/3'],
      ['fc1/5', 'osfp/4'],
      ['fc1/6', 'osfp/4'],
    ]);

    // Direct 6-arg `routeCablingLines` call (without explicit media callback) also routes 4x6 straight runs as 8 lines.
    const anchors = new Map<string, LegAnchor>();
    for (const ep of [...swPorts, ...ppPorts]) {
      anchors.set(`${ep.placementId}|${ep.portRef}`, { x: 100, y: 40, gapAbove: 20, gapBelow: 60, face: 'front' });
    }
    const directLines = routeCablingLines(
      forwardDesign.cables,
      anchors,
      (e) => `${e.placementId}|${e.portRef}`,
      { front: { left: 0, right: 300, width: 80 }, rear: { left: 400, right: 700, width: 80 } },
      10,
      () => false,
    );
    expect(directLines).toHaveLength(8);
  });

  it('traces 8 links (not 24) in DC Layout Topo tracing for in-rack, Port: any, cross-rack, single-port, and Hide pass-through flows', async () => {
    const trunk = build4xMpo12To6xMpo8Trunk('straight');
    const rackDesign = newDesign('d-rack', 'New rack design', 'network-42ru-600', 'NRD');
    rackDesign.placements.push(
      newPlacement('pp1', 'fiber-housing-2ru-144xmpo8', 'PP1', { kind: 'rack', position: 40, face: 'front' }),
      {
        ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 20, face: 'front' }),
        groupSettings: { osfp: { opticId: 'osfp-800g-dr4-ihs' } },
      },
    );
    rackDesign.cables.push({
      id: 'c1',
      mediaId: trunk.id,
      route: 'left',
      quantity: 1,
      from: [1, 2, 3, 4].map((i) => ({ placementId: 'sw1', portRef: `osfp/${i}` })),
      to: [1, 2, 3, 4, 5, 6].map((i) => ({ placementId: 'pp1', portRef: `fc1/${i}` })),
    });

    const project = { ...emptyProjectWithTestDevices(), cableMedia: [trunk], rackDesigns: [rackDesign] };
    const lib = new Library(SHIPPED_CATALOG, project);
    const designs = (id: string) => (id === rackDesign.id ? rackDesign : undefined);

    const rowAdded = addRowAfter(newLayout('lay-1', 'Main DC'));
    const assigned = assignTiles(lib, designs, rowAdded.layout, [{ rowId: rowAdded.id!, tile: 0 }], rackDesign.id);
    const dcLayout: DcLayout = assigned.layout;
    project.layouts = [dcLayout];
    const rackId = dcLayout.assignments[0]!.id;

    // 1. Domain trace: whole rack reports 8 links, and picking individual SW1 ports reaches only their spliced PP1 ports.
    const wholeTrace = traceTopology(lib, designs, dcLayout, { assignmentId: rackId });
    expect(wholeTrace.links).toHaveLength(8);
    expect(
      wholeTrace.links.map((l) => [l.a.split('#')[2], l.b.split('#')[2]]),
    ).toEqual([
      ['osfp/1', 'fc1/1'],
      ['osfp/1', 'fc1/2'],
      ['osfp/2', 'fc1/2'],
      ['osfp/2', 'fc1/3'],
      ['osfp/3', 'fc1/4'],
      ['osfp/3', 'fc1/5'],
      ['osfp/4', 'fc1/5'],
      ['osfp/4', 'fc1/6'],
    ]);

    // Open-ended walk from SW1 port 1 stays on its own 2 spliced fiber segments (fc1/1 [0..8) and fc1/2 [0..4))
    // without hairpinning across fc1/2 [4..8) into SW1 port 2 or bleeding into {osfp/3, osfp/4} <-> {fc1/4..6};
    // A -> B shortest path to PP1 likewise keeps SW1 port 1's 2 direct fiber segments (fc1/1 and fc1/2).
    const ppAllPicks = [1, 2, 3, 4, 5, 6].map((i) => ({ placementId: 'pp1', portRef: `fc1/${i}` }));
    const port1Component = traceTopology(lib, designs, dcLayout, {
      assignmentId: rackId,
      ports: [{ placementId: 'sw1', portRef: 'osfp/1' }],
    });
    expect(port1Component.links).toHaveLength(2);
    expect(port1Component.links.map((l) => (l.a.includes('#pp1#') ? l.a : l.b)).sort()).toEqual([
      tracePortKey({ assignmentId: rackId, placementId: 'pp1', portRef: 'fc1/1' }),
      tracePortKey({ assignmentId: rackId, placementId: 'pp1', portRef: 'fc1/2' }),
    ]);

    const port1ToPp = traceTopology(
      lib,
      designs,
      dcLayout,
      { assignmentId: rackId, ports: [{ placementId: 'sw1', portRef: 'osfp/1' }] },
      { assignmentId: rackId, ports: ppAllPicks },
    );
    expect(port1ToPp.links).toHaveLength(2);
    const port1Peers = port1ToPp.links.map((l) => (l.a.includes('#pp1#') ? l.a : l.b)).sort();
    expect(port1Peers).toEqual([
      tracePortKey({ assignmentId: rackId, placementId: 'pp1', portRef: 'fc1/1' }),
      tracePortKey({ assignmentId: rackId, placementId: 'pp1', portRef: 'fc1/2' }),
    ]);

    const port3ToPp = traceTopology(
      lib,
      designs,
      dcLayout,
      { assignmentId: rackId, ports: [{ placementId: 'sw1', portRef: 'osfp/3' }] },
      { assignmentId: rackId, ports: ppAllPicks },
    );
    expect(port3ToPp.links).toHaveLength(2);
    const port3Peers = port3ToPp.links.map((l) => (l.a.includes('#pp1#') ? l.a : l.b)).sort();
    expect(port3Peers).toEqual([
      tracePortKey({ assignmentId: rackId, placementId: 'pp1', portRef: 'fc1/4' }),
      tracePortKey({ assignmentId: rackId, placementId: 'pp1', portRef: 'fc1/5' }),
    ]);

    // 2. Interactive `LayoutModule` + `TracePanel`: clicking `⌖ Trace` displays `8 links traced.` and badge `8`.
    const { container } = installFakeDom();
    const { createRoot } = await import('react-dom/client');
    const { useAppStore } = await import('../../state/store');
    const { LayoutModule } = await import('../../features/layout/layout-module');

    resetAppStore = () => useAppStore.getState().setProject(emptyProjectWithTestDevices());
    useAppStore.getState().setProject(project);
    useAppStore.getState().setTab('layout');
    useAppStore.getState().select('layout', dcLayout.id);

    const root = createRoot(container as unknown as Element);
    unmountActiveRoot = async () => {
      await act(async () => {
        root.unmount();
      });
      await new Promise((r) => setTimeout(r, 0));
    };

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      act(() => {
        root.render(<LayoutModule />);
      });

      const clickBtn = (label: string) => {
        const btn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === label)[0];
        expect(btn, `Expected button "${label}"`).toBeDefined();
        expect(btn.disabled).toBe(false);
        btn.dispatch('click');
      };

      act(() => {
        clickBtn('Tracing');
      });

      const tile = container.queryAll((el) => el.tagName === 'text' && el.textContent === 'C01-Row1-01')[0]!;
      expect(tile).toBeDefined();
      const svg = tile.closest('svg')!;
      act(() => {
        tile.dispatch('pointerdown', { button: 0, clientX: 10, clientY: 10 });
      });
      act(() => {
        svg.dispatch('pointerup', { button: 0, clientX: 10, clientY: 10 });
      });

      act(() => {
        clickBtn('Set A = C01-Row1-01');
      });
      act(() => {
        clickBtn('⌖ Trace');
      });

      expect(container.textContent).toContain('8 links traced.');
      expect(container.textContent).not.toContain('24 links traced.');
      expect(container.textContent).toContain('C01-Row1-01 → all · 2 devices · 1 cables · 6 ports');
      expect(useTraces.getState().traces[0]?.links).toHaveLength(8);
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }

    // 3. Port: any (`quantity: 2`), cross-rack (forward & reversed), and `reconcileTrace` live shuffle <-> straight switch.
    const unboundDesign: RackDesign = {
      ...rackDesign,
      cables: [
        {
          id: 'c-any',
          mediaId: trunk.id,
          route: 'left',
          quantity: 2,
          from: [{ placementId: 'sw1', portRef: '' }],
          to: [{ placementId: 'pp1', portRef: '' }],
        },
      ],
    };
    expect(compatibleCableAssemblies(lib, unboundDesign)).toHaveLength(2);
    const unboundTrace = traceTopology(
      lib,
      (id) => (id === unboundDesign.id ? unboundDesign : undefined),
      dcLayout,
      { assignmentId: rackId },
    );
    expect(unboundTrace.links).toHaveLength(16);

    // Cross-rack conversion trunk between two racks (6 MPO-8 ports in Rack A -> 4 MPO-12 ports in Rack B, reversed).
    const crossRackA: RackDesign = {
      ...newDesign('d-ca', 'Housing Rack', 'network-42ru-600', 'HSR'),
      placements: [newPlacement('pp1', 'fiber-housing-2ru-144xmpo8', 'PP1', { kind: 'rack', position: 40, face: 'front' })],
      crossRack: [1, 2, 3, 4, 5, 6].map((i) => ({ placementId: 'pp1', portRef: `fc1/${i}` })),
    };
    const crossRackB: RackDesign = {
      ...newDesign('d-cb', 'Switch Rack', 'network-42ru-600', 'SWR'),
      placements: [
        {
          ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 20, face: 'front' }),
          groupSettings: { osfp: { opticId: 'osfp-800g-dr4-ihs' } },
        },
      ],
      crossRack: [1, 2, 3, 4].map((i) => ({ placementId: 'sw1', portRef: `osfp/${i}` })),
    };
    const lookupCross = (id: string) =>
      id === crossRackA.id ? crossRackA : id === crossRackB.id ? crossRackB : undefined;
    let twoRackLayout = assignTiles(lib, lookupCross, rowAdded.layout, [{ rowId: rowAdded.id!, tile: 0 }], crossRackA.id).layout;
    twoRackLayout = assignTiles(lib, lookupCross, twoRackLayout, [{ rowId: rowAdded.id!, tile: 1 }], crossRackB.id).layout;
    const [rA, rB] = twoRackLayout.assignments;
    const crossPlan = planCrossCables(
      lib,
      lookupCross,
      twoRackLayout,
      [1, 2, 3, 4, 5, 6].map((i) => ({ assignmentId: rA!.id, placementId: 'pp1', portRef: `fc1/${i}` })),
      [1, 2, 3, 4].map((i) => ({ assignmentId: rB!.id, placementId: 'sw1', portRef: `osfp/${i}` })),
      trunk.id,
    );
    expect(crossPlan.error).toBeUndefined();
    // Explicitly test manual reversed CrossRackCable (`from` = 6 MPO-8 on rA, `to` = 4 MPO-12 on rB) as well.
    const manualReversedCross: DcLayout = {
      ...twoRackLayout,
      crossCables: [
        {
          id: 'xc-rev',
          mediaId: trunk.id,
          from: [1, 2, 3, 4, 5, 6].map((i) => ({ assignmentId: rA!.id, placementId: 'pp1', portRef: `fc1/${i}` })),
          to: [1, 2, 3, 4].map((i) => ({ assignmentId: rB!.id, placementId: 'sw1', portRef: `osfp/${i}` })),
        },
      ],
    };
    const crossTraced = traceTopology(lib, lookupCross, manualReversedCross, { assignmentId: rA!.id }, { assignmentId: rB!.id });
    expect(crossTraced.links).toHaveLength(8);
    const singleHousingPortTrace = traceTopology(
      lib,
      lookupCross,
      manualReversedCross,
      { assignmentId: rA!.id, ports: [{ placementId: 'pp1', portRef: 'fc1/2' }] },
      { assignmentId: rB!.id },
    );
    // Housing port `1B` (`fc1/2`) carries fibers 9..16: 4F from SW1 port 1 (`osfp/1`) and 4F from SW1 port 2 (`osfp/2`).
    expect(singleHousingPortTrace.links).toHaveLength(2);

    // Live reconciliation when toggling `mapping` from `shuffle` (24 links) to `straight` (8 links):
    const shuffleLib = new Library(SHIPPED_CATALOG, { ...project, cableMedia: [build4xMpo12To6xMpo8Trunk('shuffle')] });
    const shuffleRes = traceTopology(shuffleLib, designs, dcLayout, { assignmentId: rackId });
    expect(shuffleRes.links).toHaveLength(24);
    const savedShuffleTrace: TopoTrace = {
      id: 'tr-live',
      name: 'C01-Row1-01 → all',
      layoutId: dcLayout.id,
      a: { assignmentId: rackId },
      ...shuffleRes,
    };
    const reconciled = reconcileTrace(lib, designs, dcLayout, savedShuffleTrace);
    expect(reconciled?.links).toHaveLength(8);
    const drawnFromStale = traceDrawing(lib, designs, dcLayout, savedShuffleTrace);
    expect(drawnFromStale.edges).toHaveLength(1);
    expect(drawnFromStale.edges[0]).toMatchObject({ cables: 1, count: 6 });
    const traceSvg = renderToStaticMarkup(<TraceView lib={lib} designs={designs} layout={dcLayout} trace={reconciled!} />);
    expect(traceSvg).toContain('2 devices · 1 cables · 6 ports');
  });
});
