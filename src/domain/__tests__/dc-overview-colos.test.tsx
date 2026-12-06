import { act } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SHIPPED_CATALOG, emptyProjectWithTestDevices, CATALOG_DEVICE_FIXTURES } from './catalog-fixture';
import { Library } from '../library/library';
import { type Project } from '../project/types';
import { newDesign } from '../design/factory';
import { loadExampleProject } from './example-project';
import { newPlacement } from '../design/placement';
import { toggleCrossRack } from '../design/cross-rack';
import type { RackDesign } from '../design/types';
import { newColo, newFacility, newLayout, newRow } from '../layout/factory';
import { assignTiles } from '../layout/assign';
import { synthesizeDcLayoutFromTopo } from '../layout/from-topo';
import { parseVirtual } from '../topo/virtual';
import {
  addColo,
  COLO_GAP_MM,
  coloOverlaps,
  duplicateColo,
  moveColo,
  removeColo,
} from '../layout/colos';
import { floorWarnings } from '../layout/floor-plan';
import {
  coloPairTraces,
  estimateRackPairLengthM,
  planCrossCables,
} from '../layout/cross-cables';
import { buildDcBomGroups, computeDcMetrics } from '../layout/metrics';
import type { Colo, DcLayout } from '../layout/types';
import { useTraces } from '../../state/traces';

interface FakeDomEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented: boolean;
  button: number;
  buttons: number;
  pointerId: number;
  clientX: number;
  clientY: number;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  key: string;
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
    return this.props.get(name) ?? (typeof this[name] === 'string' ? (this[name] as string) : '');
  }
  removeProperty(name: string): void {
    this.props.delete(name);
    delete this[name];
  }
}

class FakeClassList {
  constructor(private readonly owner: FakeElement) {}
  private tokens(): string[] {
    return (this.owner.getAttribute('class') ?? '').split(/\s+/).filter(Boolean);
  }
  contains(cls: string): boolean {
    return this.tokens().includes(cls);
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
    return idx >= 0 && idx + 1 < this.parentNode.childNodes.length ? this.parentNode.childNodes[idx + 1]! : null;
  }
  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore<T extends FakeNode>(child: T, refNode: FakeNode | null): T {
    if (!refNode) return this.appendChild(child);
    const idx = this.childNodes.indexOf(refNode);
    if (idx < 0) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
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
  addEventListener(type: string, fn: Listener, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const map = capture ? this.captureListeners : this.bubbleListeners;
    let set = map.get(type);
    if (!set) {
      set = new Set();
      map.set(type, set);
    }
    set.add(fn);
  }
  removeEventListener(type: string, fn: Listener, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const map = capture ? this.captureListeners : this.bubbleListeners;
    map.get(type)?.delete(fn);
  }
  dispatch(type: string, extra: Partial<FakeDomEvent> = {}): FakeDomEvent {
    let stopped = false;
    const ev: FakeDomEvent = {
      type,
      bubbles: extra.bubbles ?? true,
      cancelable: extra.cancelable ?? true,
      defaultPrevented: false,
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
      target: this,
      srcElement: this,
      currentTarget: this,
      preventDefault() {
        ev.defaultPrevented = true;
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
    this.data = val;
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  namespaceURI: string;
  style = new FakeStyle();
  classList = new FakeClassList(this);
  attrs = new Map<string, string>();
  disabled = false;
  checked = false;
  selected = false;
  defaultSelected = false;
  type = 'text';
  oninput: null = null;
  onchange: null = null;
  private _value = '';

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
  get value(): string {
    return this._value;
  }
  set value(v: string) {
    this._value = String(v);
  }
  get options(): FakeElement[] {
    return this.queryAll((el) => el.tagName === 'OPTION');
  }
  setAttribute(name: string, val: string): void {
    this.attrs.set(name, String(val));
    if (name === 'disabled') this.disabled = true;
    if (name === 'value') this._value = String(val);
    if (name === 'type') this.type = String(val);
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === 'disabled') this.disabled = false;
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
  querySelector(selector: string): FakeElement | null {
    const attrValMatch = /^\[([\w-]+)="([^"]*)"\]$/.exec(selector);
    if (attrValMatch) {
      return this.queryAll((el) => el.getAttribute(attrValMatch[1]!) === attrValMatch[2]!)[0] ?? null;
    }
    const attrMatch = /^\[([\w-]+)\]$/.exec(selector);
    if (attrMatch) {
      return this.queryAll((el) => el.getAttribute(attrMatch[1]!) !== null)[0] ?? null;
    }
    const tag = selector.toLowerCase();
    return this.queryAll((el) => el.tagName.toLowerCase() === tag)[0] ?? null;
  }
  setPointerCapture(): void {}
  releasePointerCapture(): void {}
  closest(tag: string): FakeElement | null {
    const want = tag.toLowerCase();
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
    for (let cur: FakeElement | null = this; cur; cur = cur.parentElement) {
      if (cur.tagName.toLowerCase() === want) return cur;
    }
    return null;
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

function installFakeDom(): { doc: FakeDocument; win: FakeNode & Record<string, unknown>; container: FakeElement } {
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
  win.HTMLInputElement = FakeElement;
  win.HTMLSelectElement = FakeElement;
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
  g.Element = FakeElement;
  g.Node = FakeNode;
  g.SVGElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  return { doc, win, container };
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
  useTraces.getState().clear();
  const g = globalThis as Record<string, unknown>;
  for (const [k, v] of savedGlobals.entries()) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
  savedGlobals.clear();
});

function makeOpticalSwitchRack(id: string, name: string, abbr: string): RackDesign {
  const d = newDesign(id, name, 'network-42ru-600', abbr);
  d.placements.push(
    newPlacement('srv1', 'gpu-tray-1ru-lc-4x800g', 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
    newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 20, face: 'front' }),
  );
  const lib = new Library(SHIPPED_CATALOG, emptyProjectWithTestDevices());
  const toggled = toggleCrossRack(
    d,
    [
      { placementId: 'sw1', portRef: 'osfp/1', connector: 1 },
      { placementId: 'sw1', portRef: 'osfp/2', connector: 1 },
      { placementId: 'sw1', portRef: 'osfp/3', connector: 1 },
      { placementId: 'sw1', portRef: 'osfp/4', connector: 1 },
    ],
    lib,
  );
  return { ...d, crossRack: toggled.crossRack };
}

function makeCduSidecarDesign(id: string): RackDesign {
  const cduDev = CATALOG_DEVICE_FIXTURES.find((d) => d.category === 'cdu' && (d.cooling?.capacityKw ?? 0) > 0)!;
  const cduRackTpl = SHIPPED_CATALOG.racks.find((r) => r.kind === 'cdu')!;
  const d = newDesign(id, 'CDU Sidecar', cduRackTpl.id, 'CDU');
  d.placements.push(newPlacement('cdu1', cduDev.id, 'CDU1', { kind: 'rack', position: 1, face: 'front' }));
  return d;
}

describe('DC overview plan, colo add / move / duplicate / delete + undo, cross-colo lines, and per-colo summary', () => {
  it('adds, moves, duplicates, and deletes colos while keeping all IDs/labels unique, remapping/dropping cables, and keeping serves consistent', () => {
    const swRack = makeOpticalSwitchRack('sw-rack', 'Switch Rack', 'SWR');
    const cduDesign = makeCduSidecarDesign('cdu-sidecar');
    const floorPdu = CATALOG_DEVICE_FIXTURES.find((d) => d.category === 'dc-pdu')!;
    const floorCooler = CATALOG_DEVICE_FIXTURES.find((d) => d.category === 'chiller' || d.category === 'cdu')!;
    const aocCable = SHIPPED_CATALOG.cableMedia.find(
      (c) => c.id === 'aoc-800g' || (c.type === 'aoc' && c.ends.a.connector === 'OSFP'),
    )!;

    const project: Project = {
      ...emptyProjectWithTestDevices(),
      rackDesigns: [swRack, cduDesign],
    };
    const lib = new Library(SHIPPED_CATALOG, emptyProjectWithTestDevices());
    const designMap = new Map(project.rackDesigns.map((d) => [d.id, d]));
    const designs = (id: string) => designMap.get(id);

    // Build a 2-colo DC where C02 is eastmost (x = 30,000, room 20,000 × 16,000) and C01 is last in array?
    // Test `addColo` specifically when last colo has custom room size (12,000 × 10,000) and C01 is eastmost (x = 40,000).
    const baseForAdd: DcLayout = {
      ...newLayout('dc-add', 'Campus Add'),
      colos: [
        { ...newColo('colo-1', 'C01', 40_000, 2_000), room: { widthMm: 20_000, depthMm: 16_000 } },
        {
          ...newColo('colo-2', 'C02', 0, 0),
          room: { widthMm: 12_000, depthMm: 10_000 },
          whitespace: { x: 3000, y: 2000, widthMm: 14_000, depthMm: 12_000 }, // oversized legacy whitespace
        },
      ],
    };
    const added = addColo(baseForAdd);
    const c3Added = added.layout.colos.find((c) => c.id === added.id)!;
    expect(c3Added.id).toBe('colo-3');
    expect(c3Added.name).toBe('C03');
    // Uses last colo's room size (12,000 × 10,000) and places east of the rightmost colo (40,000 + 20,000 + 3,000 = 63,000)
    expect(c3Added.room).toEqual({ widthMm: 12_000, depthMm: 10_000 });
    expect(c3Added.x).toBe(40_000 + 20_000 + COLO_GAP_MM);
    expect(c3Added.y).toBe(2_000);
    expect(floorWarnings(c3Added)).toEqual([]);

    // Move colo snaps to 100 mm; overlapping colos emit a warning while edge-touching colos do not
    const movedSnapped = moveColo(added.layout, c3Added.id, 12_049, 460);
    expect(movedSnapped.colos.find((c) => c.id === c3Added.id)).toMatchObject({ x: 12_000, y: 500 });
    // At x = 12,000, C02 (0..12,000) touches C03 (12,000..24,000) on the edge without overlapping
    expect(coloOverlaps(movedSnapped).warnings).toEqual([]);
    const movedOverlapping = moveColo(movedSnapped, c3Added.id, 11_900, 500);
    expect(coloOverlaps(movedOverlapping).warnings).toEqual(['C02 overlaps C03']);
    expect(floorWarnings(movedOverlapping)).toContain('C02 overlaps C03');
    expect(computeDcMetrics(lib, designs, movedOverlapping).warnings).toContain('C02 overlaps C03');

    // Rich 2-colo DC for duplicate & delete invariants
    const colo1: Colo = {
      ...newColo('colo-1', 'C01', 0, 0),
      powerBudgetKw: 50,
      rows: [
        { ...newRow('r1', 'R01'), tileCount: 12, frontFacing: 'west' },
        { ...newRow('r2', 'R02'), tileCount: 12, frontFacing: 'east' },
      ],
      aisles: [
        { id: 'a-hot', kind: 'hot', widthMm: 1200 },
        { id: 'a-cold', kind: 'cold', widthMm: 1200 },
      ],
      sequence: ['a-cold', 'r1', 'a-hot', 'r2'],
      trays: [
        { id: 't-over', kind: 'data', overId: 'a-hot', widthMm: 600 },
        { id: 't-float', kind: 'data', floating: true, fromId: 'r1', toId: 'r2', y: 4000, widthMm: 300 },
      ],
      facilities: [
        { ...newFacility('pdu-1', 'pdu', 400, 400, 'PDU 1'), deviceId: floorPdu.id, rowIds: ['r1', 'r2'] },
        { ...newFacility('cool-1', 'cooling', 2000, 400, 'CRAH 1'), deviceId: floorCooler.id, aisleIds: ['a-hot'] },
      ],
      doors: [{ id: 'door-1', name: 'Main Entry', wall: 'south', offsetMm: 9400, widthMm: 1200, kind: 'entry' }],
    };
    const colo2: Colo = {
      ...newColo('colo-2', 'C02', 23_000, 0),
      powerBudgetKw: 50,
      rows: [{ ...newRow('r-c2', 'R01'), tileCount: 10 }],
      aisles: [{ id: 'a-c2', kind: 'hot', widthMm: 1200 }],
      sequence: ['r-c2', 'a-c2'],
      trays: [{ id: 't-c2', kind: 'data', overId: 'a-c2', widthMm: 600 }],
      facilities: [],
      doors: [],
    };

    let dc: DcLayout = {
      ...newLayout('dc-dup', 'Campus Dup'),
      colos: [colo1, colo2],
      assignments: [
        // Sidecar placed BEFORE the IT racks in `assignments` to test order-independent `serves` remapping
        { id: 'cdu-mix', rowId: 'r1', startTile: 0, designId: cduDesign.id, label: 'C01-R01-01', serves: ['it-auto', 'it-c2'] },
        { id: 'cdu-ext-only', rowId: 'r1', startTile: 1, designId: cduDesign.id, label: 'C01-R01-02', serves: ['it-c2'] },
        { id: 'cdu-none', rowId: 'r1', startTile: 2, designId: cduDesign.id, label: 'C01-R01-03', serves: [] },
        { id: 'it-auto', rowId: 'r1', startTile: 3, designId: swRack.id, label: 'C01-R01-04' },
        { id: 'it-legacy', rowId: 'r1', startTile: 5, designId: swRack.id, label: 'R01-06' },
        { id: 'it-custom', rowId: 'r2', startTile: 0, designId: swRack.id, label: 'Core-SW' },
        { id: 'it-c2', rowId: 'r-c2', startTile: 0, designId: swRack.id, label: 'C02-R01-01' },
        { id: 'cdu-c2', rowId: 'r-c2', startTile: 2, designId: cduDesign.id, label: 'C02-R01-03', serves: ['it-auto', 'it-c2'] },
      ],
    };

    const intraPlan = planCrossCables(
      lib,
      designs,
      dc,
      [{ assignmentId: 'it-auto', placementId: 'sw1', portRef: 'osfp/1' }],
      [{ assignmentId: 'it-custom', placementId: 'sw1', portRef: 'osfp/1' }],
      aocCable.id,
    );
    expect(intraPlan.error).toBeUndefined();
    const crossPlan = planCrossCables(
      lib,
      designs,
      dc,
      [{ assignmentId: 'it-auto', placementId: 'sw1', portRef: 'osfp/2' }],
      [{ assignmentId: 'it-c2', placementId: 'sw1', portRef: 'osfp/1' }],
      aocCable.id,
    );
    expect(crossPlan.error).toBeUndefined();

    dc = {
      ...dc,
      crossCables: [
        { id: 'xc-intra', ...intraPlan.cables[0]! },
        { id: 'xc-cross', ...crossPlan.cables[0]! },
      ],
    };

    // Duplicate C01 -> creates C03
    const dup = duplicateColo(dc, 'colo-1');
    expect(dup.id).toBe('colo-3');
    const c3 = dup.layout.colos.find((c) => c.id === 'colo-3')!;
    expect(c3.name).toBe('C03');
    expect(c3.x).toBe(23_000 + 20_000 + COLO_GAP_MM);
    expect(c3.powerBudgetKw).toBe(50);
    expect(floorWarnings(dup.layout)).toEqual([]);

    // Every entity ID and rack label across the entire DC is unique
    const everyId = [
      ...dup.layout.colos.map((c) => c.id),
      ...dup.layout.colos.flatMap((c) => [
        ...c.rows.map((x) => x.id),
        ...c.aisles.map((x) => x.id),
        ...c.trays.map((x) => x.id),
        ...c.facilities.map((x) => x.id),
        ...c.doors.map((x) => x.id),
      ]),
      ...dup.layout.assignments.map((a) => a.id),
      ...(dup.layout.crossCables ?? []).map((c) => c.id),
    ];
    expect(new Set(everyId).size).toBe(everyId.length);

    const everyLabel = dup.layout.assignments.map((a) => a.label);
    expect(new Set(everyLabel).size).toBe(everyLabel.length);

    const c3RowIds = new Set(c3.rows.map((r) => r.id));
    const c3AisleIds = new Set(c3.aisles.map((a) => a.id));
    expect(c3.facilities.find((f) => f.kind === 'pdu')!.rowIds?.every((id) => c3RowIds.has(id))).toBe(true);
    expect(c3.facilities.find((f) => f.kind === 'cooling')!.aisleIds?.every((id) => c3AisleIds.has(id))).toBe(true);

    const c3Racks = dup.layout.assignments.filter((a) => c3RowIds.has(a.rowId));
    expect(c3Racks.map((a) => a.label)).toEqual([
      'C03-R01-01',
      'C03-R01-02',
      'C03-R01-03',
      'C03-R01-04',
      'C03-R01-06',
      'Core-SW 2',
    ]);

    const c3ItAuto = c3Racks.find((a) => a.label === 'C03-R01-04')!;
    const c3ItCustom = c3Racks.find((a) => a.label === 'Core-SW 2')!;
    const c3CduMix = c3Racks.find((a) => a.label === 'C03-R01-01')!;
    const c3CduExtOnly = c3Racks.find((a) => a.label === 'C03-R01-02')!;
    const c3CduNone = c3Racks.find((a) => a.label === 'C03-R01-03')!;

    // `serves` inside C03 remapped to C03's IT rack, external C02 ref dropped, external-only reverted to `undefined`, `[]` preserved
    expect(c3CduMix.serves).toEqual([c3ItAuto.id]);
    expect(c3CduExtOnly.serves).toBeUndefined();
    expect(c3CduNone.serves).toEqual([]);

    // Cables: `xc-intra` remapped onto C03 (`it-auto` copy <-> `it-custom` copy), `xc-cross` leaving C01 dropped from C03
    expect(dup.layout.crossCables).toHaveLength(3);
    const c3Cables = (dup.layout.crossCables ?? []).filter(
      (c) => c.id !== 'xc-intra' && c.id !== 'xc-cross',
    );
    expect(c3Cables).toHaveLength(1);
    expect(c3Cables[0]!.from[0]!.assignmentId).toBe(c3ItAuto.id);
    expect(c3Cables[0]!.to[0]!.assignmentId).toBe(c3ItCustom.id);

    // Delete C01 -> drops C01 racks, drops both `xc-intra` and `xc-cross`, and prunes `it-auto` from C02's `cdu-c2.serves`
    const afterDeleteC1 = removeColo(dup.layout, 'colo-1');
    expect(afterDeleteC1.colos.map((c) => c.name)).toEqual(['C02', 'C03']);
    expect(afterDeleteC1.assignments.some((a) => a.id === 'it-auto')).toBe(false);
    expect(afterDeleteC1.crossCables?.map((c) => c.id)).toEqual([c3Cables[0]!.id]);
    expect(afterDeleteC1.assignments.find((a) => a.id === 'cdu-c2')?.serves).toEqual(['it-c2']);
  });

  it('renders a 3-colo DC overview with power/rack/tile/spare/empty-row figures, cross-colo badges, drag/inspector move length updates, alert warnings, double-click open, and undo/redo', async () => {
    const { win, container } = installFakeDom();
    const [{ createRoot }, { useAppStore }, { LayoutModule }] = await Promise.all([
      import('react-dom/client'),
      import('../../state/store'),
      import('../../features/layout/layout-module'),
    ]);
    resetStoreFn = () => useAppStore.getState().setProject(emptyProjectWithTestDevices());

    const swRack = makeOpticalSwitchRack('net-rack', 'Net Rack', 'NET');
    const aocCable = SHIPPED_CATALOG.cableMedia.find(
      (c) => c.id === 'aoc-800g' || (c.type === 'aoc' && c.ends.a.connector === 'OSFP'),
    )!;
    const lib = new Library(SHIPPED_CATALOG, emptyProjectWithTestDevices());
    const designs = (id: string) => (id === swRack.id ? swRack : undefined);

    // 3-colo DC:
    // - C01 at (0, 0): 1 rack in R01 (10 tiles), budget 20 kW -> under budget, 0 empty rows
    // - C02 at (23000, 0): 2 racks in R01 (10 tiles), budget 10 kW -> 2 * 7.8 kW = 15.6 kW > 10 kW (OVER BUDGET!)
    // - C03 at (46000, 0): 1 rack in R01 (8 tiles) + 1 empty row R02 (8 tiles -> 16 total tiles, 1 empty row), budget 25 kW
    const c1: Colo = {
      ...newColo('colo-1', 'C01', 0, 0),
      powerBudgetKw: 20,
      rows: [{ ...newRow('r1', 'R01'), tileCount: 10 }],
      sequence: ['r1'],
    };
    const c2: Colo = {
      ...newColo('colo-2', 'C02', 23_000, 0),
      powerBudgetKw: 10,
      rows: [{ ...newRow('r2', 'R01'), tileCount: 10 }],
      sequence: ['r2'],
    };
    const c3: Colo = {
      ...newColo('colo-3', 'C03', 46_000, 0),
      powerBudgetKw: 25,
      rows: [
        { ...newRow('r3a', 'R01'), tileCount: 8 },
        { ...newRow('r3b', 'R02'), tileCount: 8 },
      ],
      sequence: ['r3a', 'r3b'],
    };

    let dc: DcLayout = {
      ...newLayout('dc-three', 'Metro Campus'),
      colos: [c1, c2, c3],
    };
    dc = assignTiles(lib, designs, dc, [{ rowId: 'r1', tile: 0 }], swRack.id).layout;
    dc = assignTiles(
      lib,
      designs,
      dc,
      [
        { rowId: 'r2', tile: 0 },
        { rowId: 'r2', tile: 2 },
      ],
      swRack.id,
    ).layout;
    dc = assignTiles(lib, designs, dc, [{ rowId: 'r3a', tile: 0 }], swRack.id).layout;

    const rC1 = dc.assignments.find((a) => a.rowId === 'r1')!;
    const [rC2a, rC2b] = dc.assignments.filter((a) => a.rowId === 'r2');
    const rC3 = dc.assignments.find((a) => a.rowId === 'r3a')!;

    // Wire 2 cross-colo cables C01 <-> C02, 1 cable C02 <-> C03, and 1 cable C01 <-> C03 (detours around C02)
    const plan12 = planCrossCables(
      lib,
      designs,
      dc,
      [
        { assignmentId: rC1.id, placementId: 'sw1', portRef: 'osfp/1' },
        { assignmentId: rC1.id, placementId: 'sw1', portRef: 'osfp/2' },
      ],
      [
        { assignmentId: rC2a!.id, placementId: 'sw1', portRef: 'osfp/1' },
        { assignmentId: rC2a!.id, placementId: 'sw1', portRef: 'osfp/2' },
      ],
      aocCable.id,
    );
    const plan23 = planCrossCables(
      lib,
      designs,
      dc,
      [{ assignmentId: rC2b!.id, placementId: 'sw1', portRef: 'osfp/1' }],
      [{ assignmentId: rC3.id, placementId: 'sw1', portRef: 'osfp/1' }],
      aocCable.id,
    );
    const plan13 = planCrossCables(
      lib,
      designs,
      dc,
      [{ assignmentId: rC1.id, placementId: 'sw1', portRef: 'osfp/3' }],
      [{ assignmentId: rC3.id, placementId: 'sw1', portRef: 'osfp/2' }],
      aocCable.id,
    );
    expect(plan12.error).toBeUndefined();
    expect(plan23.error).toBeUndefined();
    expect(plan13.error).toBeUndefined();

    dc = {
      ...dc,
      crossCables: [
        ...plan12.cables.map((c, i) => ({ id: `xc-12-${i + 1}`, ...c })),
        { id: 'xc-23', ...plan23.cables[0]! },
        { id: 'xc-13', ...plan13.cables[0]! },
      ],
    };

    const initialPairs = coloPairTraces(lib, designs, dc);
    expect(initialPairs.map((p) => [p.key, p.cables])).toEqual([
      ['colo-1|colo-2', 2],
      ['colo-2|colo-3', 1],
      ['colo-1|colo-3', 1],
    ]);
    // C01 <-> C03 detours cleanly north of C02 (corridor y < 0)
    expect(initialPairs.find((p) => p.key === 'colo-1|colo-3')!.points.some((pt) => pt.y < 0)).toBe(true);

    const initialLen12 = estimateRackPairLengthM(lib, designs, dc, rC1.id, rC2a!.id)!;

    useAppStore.getState().setProject({
      ...emptyProjectWithTestDevices('Three-Colo Project'),
      rackDesigns: [swRack],
      layouts: [dc],
    });
    useAppStore.getState().setTab('layout');
    useAppStore.getState().select('layout', dc.id);

    activeRoot = createRoot(container as unknown as Element);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const clickBtn = (text: string) => {
      const btn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === text)[0];
      expect(btn, `Expected button "${text}"`).toBeDefined();
      expect(btn!.disabled).toBe(false);
      btn!.dispatch('click');
    };

    try {
      act(() => {
        activeRoot!.render(<LayoutModule />);
      });

      // 1. DC plan lists all 3 colos with power / rack / tile figures, alert on over-budget C02, and cross-colo badges
      const dcSvg = container.querySelector('[data-dc-plan]');
      expect(dcSvg).not.toBeNull();
      const c1Group = container.querySelector('[data-colo-id="colo-1"]')!;
      const c2Group = container.querySelector('[data-colo-id="colo-2"]')!;
      const c3Group = container.querySelector('[data-colo-id="colo-3"]')!;
      expect(c1Group.getAttribute('data-colo-alert')).toBeNull();
      expect(c2Group.getAttribute('data-colo-alert')).toBe('true');
      expect(c3Group.getAttribute('data-colo-alert')).toBeNull();

      expect(c1Group.textContent).toContain('C01');
      expect(c1Group.textContent).toContain('/ 20 kW');
      expect(c1Group.textContent).toContain('1 rack · 1/10 tiles');

      expect(c2Group.textContent).toContain('⚠ C02');
      expect(c2Group.textContent).toContain('/ 10 kW');
      expect(c2Group.textContent).toContain('2 racks · 2/10 tiles');

      expect(c3Group.textContent).toContain('C03');
      expect(c3Group.textContent).toContain('/ 25 kW');
      expect(c3Group.textContent).toContain('1 rack · 1/16 tiles');

      expect(container.querySelector('[data-colo-cable-badge="colo-1|colo-2"]')?.textContent).toBe('2');
      expect(container.querySelector('[data-colo-cable-badge="colo-1|colo-3"]')?.textContent).toBe('1');
      expect(container.querySelector('[data-colo-cable-badge="colo-2|colo-3"]')?.textContent).toBe('1');

      // Per-colo summary table has exact columns and figures, with `.warn` on C02 and warning in DC totals
      const perColoTable = container.querySelector('[data-per-colo-table]')!;
      const headers = perColoTable.queryAll((el) => el.tagName === 'TH').map((th) => th.textContent);
      expect(headers).toEqual(['Colo', 'Racks', 'IT kW', 'Budget kW', 'Spare kW', 'Tiles', 'Empty rows']);
      const rows = perColoTable
        .queryAll((el) => el.tagName === 'TR')
        .slice(1)
        .map((tr) => ({
          cls: tr.className,
          cells: tr.queryAll((td) => td.tagName === 'TD').map((td) => td.textContent),
        }));
      const expectedMetrics = computeDcMetrics(lib, designs, dc);
      expect(rows[0]!.cls).toBe('');
      expect(rows[0]!.cells[0]).toBe('C01');
      expect(rows[0]!.cells[1]).toBe('1');
      expect(rows[0]!.cells[5]).toBe('1 / 10');
      expect(rows[0]!.cells[6]).toBe('0');

      expect(rows[1]!.cls).toContain('warn');
      expect(rows[1]!.cells[0]).toBe('C02');
      expect(rows[1]!.cells[1]).toBe('2');
      expect(rows[1]!.cells[3]).toBe('10');
      expect(Number(rows[1]!.cells[4])).toBeLessThan(0);
      expect(rows[1]!.cells[5]).toBe('2 / 10');
      expect(rows[1]!.cells[6]).toBe('0');

      expect(rows[2]!.cls).toBe('');
      expect(rows[2]!.cells[0]).toBe('C03');
      expect(rows[2]!.cells[5]).toBe('1 / 16');
      expect(rows[2]!.cells[6]).toBe('1');
      expect(expectedMetrics.warnings.some((w) => w.includes('exceeds 10 kW budget'))).toBe(true);
      expect(container.textContent).toContain('exceeds 10 kW budget');

      // 2. Select C02 and move it south by 10,000 mm via Colo inspector `Y mm` -> cross-colo cable length increases by +10 m!
      act(() => {
        c2Group.dispatch('pointerdown', { button: 0, clientX: 0, clientY: 0 });
        dcSvg!.dispatch('pointerup', { button: 0, clientX: 0, clientY: 0 });
      });

      const nativeValueSetter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!;
      const findInspectorInput = (labelText: string): FakeElement => {
        const lbl = container.queryAll(
          (el) => el.tagName === 'LABEL' && (el.firstChild?.textContent ?? '') === labelText,
        )[0];
        expect(lbl, `Expected inspector field "${labelText}"`).toBeDefined();
        return lbl!.queryAll((el) => el.tagName === 'INPUT')[0]!;
      };

      const yInput = findInspectorInput('Y mm');
      expect(yInput.value).toBe('0');
      act(() => {
        yInput.focus();
        nativeValueSetter.call(yInput, '10000');
        yInput.dispatch('input');
        yInput.dispatch('change');
        yInput.blur();
      });

      const afterMove = useAppStore.getState().project.layouts[0]!;
      expect(afterMove.colos.find((c) => c.id === 'colo-2')?.y).toBe(10_000);
      const movedLen12 = estimateRackPairLengthM(lib, designs, afterMove, rC1.id, rC2a!.id)!;
      expect(movedLen12).toBe(initialLen12 + 10);
      const movedBom = buildDcBomGroups(lib, designs, afterMove);
      expect(movedBom.dc.crossRack.some((l) => l.item.endsWith(` ${movedLen12} m`) && l.qty === 2)).toBe(true);

      // Pointer-drag C02 east on `DcCanvas` -> commits 1 undoable snapped move
      const prevX = afterMove.colos.find((c) => c.id === 'colo-2')!.x;
      act(() => {
        c2Group.dispatch('pointerdown', { button: 0, clientX: 0, clientY: 0 });
        dcSvg!.dispatch('pointermove', { buttons: 1, clientX: 60, clientY: 0 });
        dcSvg!.dispatch('pointerup', { button: 0, clientX: 60, clientY: 0 });
      });
      const afterDrag = useAppStore.getState().project.layouts[0]!;
      const draggedX = afterDrag.colos.find((c) => c.id === 'colo-2')!.x;
      expect(draggedX).toBeGreaterThan(prevX);
      expect(draggedX % 100).toBe(0);

      // Undo the drag via toolbar `Undo`
      act(() => {
        clickBtn('Undo');
      });
      expect(useAppStore.getState().project.layouts[0]!.colos.find((c) => c.id === 'colo-2')!.x).toBe(prevX);

      // 3. Toolbar `+ Colo`, `Duplicate`, `Delete`, and `Ctrl+Z` / `Ctrl+Y` undo/redo
      act(() => {
        clickBtn('+ Colo');
      });
      expect(useAppStore.getState().project.layouts[0]!.colos.map((c) => c.name)).toEqual([
        'C01',
        'C02',
        'C03',
        'C04',
      ]);
      act(() => {
        win.dispatch('keydown', { key: 'z', ctrlKey: true });
      });
      expect(useAppStore.getState().project.layouts[0]!.colos.map((c) => c.name)).toEqual(['C01', 'C02', 'C03']);

      // Select C01, click toolbar `Duplicate` -> creates C04 with 1 rack, then `Delete` -> removes C04, then `Undo` -> restores C04
      act(() => {
        container.querySelector('[data-colo-id="colo-1"]')!.dispatch('pointerdown', { button: 0, clientX: 0, clientY: 0 });
        container.querySelector('[data-dc-plan]')!.dispatch('pointerup', { button: 0, clientX: 0, clientY: 0 });
      });
      act(() => {
        clickBtn('Duplicate');
      });
      expect(useAppStore.getState().project.layouts[0]!.colos.map((c) => c.name)).toEqual([
        'C01',
        'C02',
        'C03',
        'C04',
      ]);
      expect(useAppStore.getState().project.layouts[0]!.assignments).toHaveLength(5);

      act(() => {
        clickBtn('Delete');
      });
      expect(useAppStore.getState().project.layouts[0]!.colos.map((c) => c.name)).toEqual(['C01', 'C02', 'C03']);
      expect(useAppStore.getState().project.layouts[0]!.assignments).toHaveLength(4);

      act(() => {
        win.dispatch('keydown', { key: 'z', ctrlKey: true });
      });
      expect(useAppStore.getState().project.layouts[0]!.colos.map((c) => c.name)).toEqual([
        'C01',
        'C02',
        'C03',
        'C04',
      ]);
      expect(useAppStore.getState().project.layouts[0]!.assignments).toHaveLength(5);

      // 4. Double-clicking C03 on the DC plan opens C03's floor plan; clicking the DC node in the sidebar returns to the DC plan
      act(() => {
        container.querySelector('[data-colo-id="colo-3"]')!.dispatch('dblclick', { button: 0 });
      });
      expect(container.querySelector('[data-dc-plan]')).toBeNull();
      expect(container.textContent).toContain('Metro Campus › C03');

      const dcSidebarNode = container.queryAll(
        (el) =>
          el.classList.contains('sidebar-item') &&
          !el.classList.contains('sidebar-subitem') &&
          el.textContent.includes('Metro Campus'),
      )[0]!;
      act(() => {
        dcSidebarNode.dispatch('click');
      });
      expect(container.querySelector('[data-dc-plan]')).not.toBeNull();

      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });

  it('routes blocked cross-colo cable polylines around intervening colos across multi-row and multi-column grids without crossing any colo interior', async () => {
    const { container } = installFakeDom();
    const [{ createRoot }, { useAppStore }, { LayoutModule }] = await Promise.all([
      import('react-dom/client'),
      import('../../state/store'),
      import('../../features/layout/layout-module'),
    ]);
    resetStoreFn = () => useAppStore.getState().setProject(emptyProjectWithTestDevices());

    const swRackBase = newDesign('campus-sw-rack', 'Campus Switch Rack', 'network-42ru-600', 'CSR');
    swRackBase.placements.push(
      newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 20, face: 'front' }),
    );
    const lib = new Library(SHIPPED_CATALOG, emptyProjectWithTestDevices());
    const swRack: RackDesign = {
      ...swRackBase,
      crossRack: toggleCrossRack(
        swRackBase,
        Array.from({ length: 12 }, (_, idx) => ({
          placementId: 'sw1',
          portRef: `osfp/${idx + 1}`,
          connector: 1,
        })),
        lib,
      ).crossRack,
    };
    const aocCable = SHIPPED_CATALOG.cableMedia.find(
      (c) => c.id === 'aoc-800g' || (c.type === 'aoc' && c.ends.a.connector === 'OSFP'),
    )!;
    const designs = (id: string) => (id === swRack.id ? swRack : undefined);

    const segmentEntersColoInterior = (
      p0: { x: number; y: number },
      p1: { x: number; y: number },
      colo: Colo,
    ): boolean => {
      const xMin = colo.x + 1;
      const xMax = colo.x + colo.room.widthMm - 1;
      const yMin = colo.y + 1;
      const yMax = colo.y + colo.room.depthMm - 1;
      const dx = p1.x - p0.x;
      const dy = p1.y - p0.y;
      let t0 = 0;
      let t1 = 1;
      const checks: readonly [number, number][] = [
        [-dx, p0.x - xMin],
        [dx, xMax - p0.x],
        [-dy, p0.y - yMin],
        [dy, yMax - p0.y],
      ];
      for (const [p, q] of checks) {
        if (Math.abs(p) < 1e-9) {
          if (q < 0) return false;
          continue;
        }
        const r = q / p;
        if (p < 0) {
          if (r > t1) return false;
          if (r > t0) t0 = r;
        } else {
          if (r < t0) return false;
          if (r < t1) t1 = r;
        }
      }
      return t0 <= t1;
    };

    const assertZeroColoCrossings = (layout: DcLayout) => {
      const pairs = coloPairTraces(lib, designs, layout);
      for (const pair of pairs) {
        expect(pair.points.length).toBeGreaterThanOrEqual(2);
        for (let i = 1; i < pair.points.length; i++) {
          const p0 = pair.points[i - 1]!;
          const p1 = pair.points[i]!;
          for (const colo of layout.colos) {
            expect(
              segmentEntersColoInterior(p0, p1, colo),
              `Expected ${pair.key} segment (${p0.x},${p0.y})->(${p1.x},${p1.y}) not to cross ${colo.name}`,
            ).toBe(false);
          }
        }
      }
      return pairs;
    };

    const buildGridLayout = (id: string, name: string, rows: number, cols: number): DcLayout => {
      const colos: Colo[] = [];
      let idx = 1;
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const cid = `colo-${idx}`;
          const cname = `C${String(idx).padStart(2, '0')}`;
          const rid = `row-${idx}`;
          colos.push({
            ...newColo(cid, cname, c * (20_000 + COLO_GAP_MM), r * (16_000 + COLO_GAP_MM)),
            rows: [{ ...newRow(rid, 'R01'), tileCount: 8 }],
            sequence: [rid],
          });
          idx++;
        }
      }
      let dc: DcLayout = { ...newLayout(id, name), colos };
      for (let i = 1; i <= rows * cols; i++) {
        dc = assignTiles(lib, designs, dc, [{ rowId: `row-${i}`, tile: 0 }], swRack.id).layout;
      }
      return dc;
    };

    const wirePair = (dc: DcLayout, coloIdxA: number, portA: number, coloIdxB: number, portB: number, cableId: string): DcLayout => {
      const ra = dc.assignments.find((a) => a.rowId === `row-${coloIdxA}`)!;
      const rb = dc.assignments.find((a) => a.rowId === `row-${coloIdxB}`)!;
      const planned = planCrossCables(
        lib,
        designs,
        dc,
        [{ assignmentId: ra.id, placementId: 'sw1', portRef: `osfp/${portA}` }],
        [{ assignmentId: rb.id, placementId: 'sw1', portRef: `osfp/${portB}` }],
        aocCable.id,
      );
      expect(planned.error).toBeUndefined();
      return {
        ...dc,
        crossCables: [...(dc.crossCables ?? []), { id: cableId, ...planned.cables[0]! }],
      };
    };

    // 1. 2x3 campus grid (`C01..C03` at y=0..16000, `C04..C06` at y=19000..35000):
    //    `C04 <-> C06` (blocked by `C05`) must NOT shoot north through `C01` and `C03` to `y = -900`,
    //    and `C01 <-> C06` routes cleanly through the `y = 16000..19000` inter-row corridor.
    let dc2x3 = buildGridLayout('dc-2x3', 'Acme Campus Plan', 2, 3);
    dc2x3 = wirePair(dc2x3, 4, 1, 6, 1, 'xc-4-6');
    dc2x3 = wirePair(dc2x3, 1, 1, 6, 2, 'xc-1-6');
    dc2x3 = wirePair(dc2x3, 1, 2, 3, 1, 'xc-1-3');
    const pairs2x3 = assertZeroColoCrossings(dc2x3);
    const trace46 = pairs2x3.find((p) => p.key === 'colo-4|colo-6')!;
    expect(trace46.points.every((pt) => pt.y >= 16_000)).toBe(true);
    const trace16 = pairs2x3.find((p) => p.key === 'colo-1|colo-6')!;
    expect(trace16.points.some((pt) => pt.y > 16_000 && pt.y < 19_000)).toBe(true);

    // Render `dc2x3` on `DcCanvas` and verify rendered `<polyline>` coordinates match obstacle-free paths
    useAppStore.getState().setProject({
      ...emptyProjectWithTestDevices('Campus 2x3 Project'),
      rackDesigns: [swRack],
      layouts: [dc2x3],
    });
    useAppStore.getState().setTab('layout');
    useAppStore.getState().select('layout', dc2x3.id);

    activeRoot = createRoot(container as unknown as Element);
    act(() => {
      activeRoot!.render(<LayoutModule />);
    });
    const renderedPolylines = container
      .querySelector('[data-dc-cables]')!
      .queryAll((el) => el.tagName === 'polyline' && el.getAttribute('data-export') !== 'skip')
      .map((el) => el.getAttribute('points') ?? '');
    expect(renderedPolylines.length).toBeGreaterThanOrEqual(pairs2x3.length);
    const expected46Attr = trace46.points.map((p) => `${p.x},${p.y}`).join(' ');
    expect(renderedPolylines).toContain(expected46Attr);
    expect(renderedPolylines.some((pts) => pts.includes('10000,19000 10000,-900'))).toBe(false);

    // 2. 3x4 campus grid (`C01..C12`):
    //    - Middle-row overlapping pairs `C05 <-> C07` and `C06 <-> C08` (bounded north by row 1 and south by row 3)
    //      route through distinct interior corridor lanes strictly inside `y = (16000, 19000)`.
    //    - Middle-column vertical pair `C02 <-> C10` (bounded west by col 1 and east by col 3)
    //      routes through an interior vertical corridor strictly inside `x = (20000, 23000)`.
    //    - Multi-row, multi-column diagonal blocked pair `C01 <-> C12` routes orthogonally along corridors.
    //    - Direct vertical pair `C02 <-> C06` alongside `C05 <-> C07` keeps distinct badge midpoints.
    let dc3x4 = buildGridLayout('dc-3x4', 'Campus 3x4', 3, 4);
    dc3x4 = wirePair(dc3x4, 5, 1, 7, 1, 'xc-5-7');
    dc3x4 = wirePair(dc3x4, 6, 1, 8, 1, 'xc-6-8');
    dc3x4 = wirePair(dc3x4, 2, 1, 10, 1, 'xc-2-10');
    dc3x4 = wirePair(dc3x4, 1, 1, 12, 1, 'xc-1-12');
    dc3x4 = wirePair(dc3x4, 2, 2, 6, 2, 'xc-2-6');
    const pairs3x4 = assertZeroColoCrossings(dc3x4);

    const trace57 = pairs3x4.find((p) => p.key === 'colo-5|colo-7')!;
    const trace68 = pairs3x4.find((p) => p.key === 'colo-6|colo-8')!;
    const y57 = trace57.points[1]!.y;
    const y68 = trace68.points[1]!.y;
    expect(y57).toBeGreaterThan(16_000);
    expect(y57).toBeLessThan(19_000);
    expect(y68).toBeGreaterThan(16_000);
    expect(y68).toBeLessThan(19_000);
    expect(y57).not.toBe(y68);

    const trace210 = pairs3x4.find((p) => p.key === 'colo-2|colo-10')!;
    const x210 = trace210.points[1]!.x;
    expect(x210).toBeGreaterThan(20_000);
    expect(x210).toBeLessThan(23_000);

    const trace112 = pairs3x4.find((p) => p.key === 'colo-1|colo-12')!;
    expect(trace112.points.length).toBeGreaterThanOrEqual(4);

    // 3. Edge-touching colos (`0 mm` gap): cable never squeezes along the shared boundary wall (`x = 20000`).
    let dcTouching: DcLayout = {
      ...newLayout('dc-touch', 'Touching Colos'),
      colos: [
        { ...newColo('colo-1', 'C01', 0, 19_000), rows: [{ ...newRow('rt-1', 'R01'), tileCount: 8 }], sequence: ['rt-1'] },
        { ...newColo('colo-2', 'C02', 20_000, 19_000), rows: [{ ...newRow('rt-2', 'R01'), tileCount: 8 }], sequence: ['rt-2'] },
        { ...newColo('colo-3', 'C03', 20_000, 0), rows: [{ ...newRow('rt-3', 'R01'), tileCount: 8 }], sequence: ['rt-3'] },
        { ...newColo('colo-4', 'C04', 20_000, 38_000), rows: [{ ...newRow('rt-4', 'R01'), tileCount: 8 }], sequence: ['rt-4'] },
      ],
    };
    for (let i = 1; i <= 4; i++) {
      dcTouching = assignTiles(lib, designs, dcTouching, [{ rowId: `rt-${i}`, tile: 0 }], swRack.id).layout;
    }
    const rT3 = dcTouching.assignments.find((a) => a.rowId === 'rt-3')!;
    const rT4 = dcTouching.assignments.find((a) => a.rowId === 'rt-4')!;
    const touchPlan = planCrossCables(
      lib,
      designs,
      dcTouching,
      [{ assignmentId: rT3.id, placementId: 'sw1', portRef: 'osfp/1' }],
      [{ assignmentId: rT4.id, placementId: 'sw1', portRef: 'osfp/1' }],
      aocCable.id,
    );
    dcTouching = { ...dcTouching, crossCables: [{ id: 'xc-touch', ...touchPlan.cables[0]! }] };
    const touchPairs = assertZeroColoCrossings(dcTouching);
    // Must not run along the shared wall `x = 20000` between touching `C01` (`0..20000`) and `C02` (`20000..40000`).
    expect(touchPairs[0]!.points.some((pt) => pt.x === 20_000)).toBe(false);
  });

  it('keeps toolbar, mode switcher, + Colo, and Ctrl+Z / Ctrl+Y active when switching a 0-colo layout to Cabling or Tracing', async () => {
    const { win, container } = installFakeDom();
    const [{ createRoot }, { useAppStore }, { LayoutModule }] = await Promise.all([
      import('react-dom/client'),
      import('../../state/store'),
      import('../../features/layout/layout-module'),
    ]);
    resetStoreFn = () => useAppStore.getState().setProject(emptyProjectWithTestDevices());

    const dc = newLayout('dc-layout', 'New DC layout');
    useAppStore.getState().setProject({
      ...emptyProjectWithTestDevices('Zero-Colo Mode Switch Project'),
      layouts: [dc],
    });
    useAppStore.getState().setTab('layout');
    useAppStore.getState().select('layout', dc.id);

    activeRoot = createRoot(container as unknown as Element);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const findBtn = (text: string) =>
      container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === text)[0];

    const clickBtn = (text: string) => {
      const btn = findBtn(text);
      expect(btn, `Expected button "${text}"`).toBeDefined();
      expect(btn!.disabled).toBe(false);
      btn!.dispatch('click');
    };

    try {
      act(() => {
        activeRoot!.render(<LayoutModule />);
      });

      // Select C01 on the DC plan and delete it so the layout has 0 colos
      const c1Group = container.querySelector('[data-colo-id="colo-1"]')!;
      const dcSvg = container.querySelector('[data-dc-plan]')!;
      act(() => {
        c1Group.dispatch('pointerdown', { button: 0, clientX: 0, clientY: 0 });
        dcSvg.dispatch('pointerup', { button: 0, clientX: 0, clientY: 0 });
      });
      act(() => {
        // Click Delete in the Colo inspector (or toolbar)
        const inspectorDelete = container
          .queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Delete')
          .at(-1)!;
        inspectorDelete.dispatch('click');
      });

      expect(useAppStore.getState().project.layouts[0]!.colos).toHaveLength(0);
      expect(container.textContent).toContain('No colos yet — click + Colo to add one.');
      expect(findBtn('+ Colo')).toBeDefined();
      expect(findBtn('Undo')?.disabled).toBe(false);

      // Switch to Cabling on the 0-colo layout -> toolbar, mode switcher, + Colo, Undo, and empty-colo DC plan stay mounted
      act(() => {
        clickBtn('Cabling');
      });
      expect(container.textContent).not.toContain('Select or create a DC layout.');
      expect(container.querySelector('[data-dc-plan]')).not.toBeNull();
      expect(container.textContent).toContain('No colos yet — click + Colo to add one.');
      expect(container.textContent).toContain('Cross-rack cabling');
      expect(findBtn('+ Colo')?.disabled).toBe(false);
      expect(findBtn('Undo')?.disabled).toBe(false);
      expect(findBtn('Layout')).toBeDefined();
      expect(findBtn('Cabling')).toBeDefined();
      expect(findBtn('Tracing')).toBeDefined();

      // Switch to Tracing on the 0-colo layout -> toolbar and empty-colo DC plan still stay mounted
      act(() => {
        clickBtn('Tracing');
      });
      expect(container.textContent).not.toContain('Select or create a DC layout.');
      expect(container.querySelector('[data-dc-plan]')).not.toBeNull();
      expect(container.textContent).toContain('No colos yet — click + Colo to add one.');
      expect(container.textContent).toContain('Topo tracing');
      expect(findBtn('+ Colo')?.disabled).toBe(false);
      expect(findBtn('Undo')?.disabled).toBe(false);

      // Ctrl+Z in Tracing mode undoes deleting C01 and opens C01's floor plan
      act(() => {
        win.dispatch('keydown', { key: 'z', ctrlKey: true });
      });
      expect(useAppStore.getState().project.layouts[0]!.colos.map((c) => c.name)).toEqual(['C01']);
      expect(container.querySelector('[data-dc-plan]')).toBeNull();

      // Returning to Layout mode restores the DC overview with C01 (no phantom sub-selection from 0-colo mode switch)
      act(() => {
        clickBtn('Layout');
      });
      expect(container.querySelector('[data-dc-plan]')).not.toBeNull();
      expect(container.querySelector('[data-colo-id="colo-1"]')).not.toBeNull();

      // Ctrl+Y redoes deleting C01; switching to Cabling and clicking + Colo adds a colo and opens its floor plan
      act(() => {
        win.dispatch('keydown', { key: 'y', ctrlKey: true });
      });
      expect(useAppStore.getState().project.layouts[0]!.colos).toHaveLength(0);
      act(() => {
        clickBtn('Cabling');
      });
      act(() => {
        clickBtn('+ Colo');
      });
      expect(useAppStore.getState().project.layouts[0]!.colos.map((c) => c.name)).toEqual(['C01']);
      expect(container.querySelector('[data-dc-plan]')).toBeNull();

      // Deselecting the layout entirely still renders EmptyCanvas ("Select or create a DC layout.")
      act(() => {
        useAppStore.getState().select('layout', undefined);
      });
      expect(container.textContent).toContain('Select or create a DC layout.');

      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });

  it('duplicates 1 and 6 colos interactively on a 32-colo 20,992-rack generated layout via toolbar and inspector without main-thread stall', async () => {
    const { container } = installFakeDom();
    const [{ createRoot }, { useAppStore }, { LayoutModule }, project] = await Promise.all([
      import('react-dom/client'),
      import('../../state/store'),
      import('../../features/layout/layout-module'),
      loadExampleProject(),
    ]);
    resetStoreFn = () => useAppStore.getState().setProject(emptyProjectWithTestDevices());

    const lib = new Library(
      SHIPPED_CATALOG,
      project,
      project.hiddenBuiltins,
      project.builtinProperties,
      project.builtinProfiles,
    );
    const topo = project.topologies.find((t) => t.id === 'rail-32plane-512su-8x100g') ?? project.topologies[0]!;
    const virtual = parseVirtual(topo.source, topo.id);
    const synth = synthesizeDcLayoutFromTopo({
      topo: virtual,
      rackDesigns: project.rackDesigns,
      lib,
      layoutId: 'rail-32',
      layoutName: virtual.name || topo.id,
      dcSpec: { ...virtual.dc, coloRows: 4, coloColumns: 8, coloPowerKw: 30_000 },
    });
    const c1Racks = synth.coloSummaries[0]!.rackCount;
    const sixColoRacks = synth.coloSummaries.slice(0, 6).reduce((acc, s) => acc + s.rackCount, 0);
    const expectedDup6Racks = 20_992 + sixColoRacks;

    useAppStore.getState().setProject({
      ...project,
      name: 'Acme 800G Rail-Optimized 32-Plane 512-SU',
      layouts: [synth.layout],
    });
    useAppStore.getState().setTab('layout');
    useAppStore.getState().select('layout', synth.layout.id);

    activeRoot = createRoot(container as unknown as Element);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const clickToolbarOrInspectorBtn = (text: string, last = false) => {
      const matches = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === text);
      const btn = last ? matches.at(-1) : matches[0];
      expect(btn, `Expected button "${text}"`).toBeDefined();
      expect(btn!.disabled).toBe(false);
      btn!.dispatch('click');
    };

    try {
      act(() => {
        activeRoot!.render(<LayoutModule />);
      });
      expect(container.queryAll((el) => el.getAttribute('data-colo-id') !== null)).toHaveLength(32);

      // 1. Select C01 and duplicate via right-hand Colo inspector `Duplicate`, then `Undo`
      const dcSvg = container.querySelector('[data-dc-plan]')!;
      act(() => {
        container.querySelector('[data-colo-id="colo-1"]')!.dispatch('pointerdown', { button: 0 });
        dcSvg.dispatch('pointerup', { button: 0 });
      });
      const tDup1 = performance.now();
      act(() => {
        clickToolbarOrInspectorBtn('Duplicate', true);
      });
      expect(performance.now() - tDup1).toBeLessThan(1200);
      expect(useAppStore.getState().project.layouts[0]!.colos).toHaveLength(33);
      expect(useAppStore.getState().project.layouts[0]!.assignments).toHaveLength(20_992 + c1Racks);

      act(() => {
        clickToolbarOrInspectorBtn('Undo');
      });
      expect(useAppStore.getState().project.layouts[0]!.colos).toHaveLength(32);

      // 2. Select C01 and Shift-select C02..C06, then click toolbar `Duplicate (6)` -> 38 colos
      act(() => {
        container.querySelector('[data-colo-id="colo-1"]')!.dispatch('pointerdown', { button: 0 });
        dcSvg.dispatch('pointerup', { button: 0 });
      });
      for (let i = 2; i <= 6; i++) {
        act(() => {
          container.querySelector(`[data-colo-id="colo-${i}"]`)!.dispatch('pointerdown', { button: 0, shiftKey: true });
          dcSvg.dispatch('pointerup', { button: 0, shiftKey: true });
        });
      }

      const tDup6 = performance.now();
      act(() => {
        clickToolbarOrInspectorBtn('Duplicate (6)');
      });
      expect(performance.now() - tDup6).toBeLessThan(1500);
      expect(useAppStore.getState().project.layouts[0]!.colos).toHaveLength(38);
      expect(useAppStore.getState().project.layouts[0]!.assignments).toHaveLength(expectedDup6Racks);
      expect(container.queryAll((el) => el.getAttribute('data-colo-id') !== null)).toHaveLength(38);
      expect(container.textContent).toContain(String(expectedDup6Racks));

      act(() => {
        clickToolbarOrInspectorBtn('Undo');
      });
      expect(useAppStore.getState().project.layouts[0]!.colos).toHaveLength(32);
      expect(useAppStore.getState().project.layouts[0]!.assignments).toHaveLength(20_992);
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  }, 20_000);

  it('opens the selected colo when switching from the DC overview plan to Cabling or Tracing and returns cleanly to the DC plan from the sidebar without dual-active rows', async () => {
    const { container } = installFakeDom();
    const [{ createRoot }, { useAppStore }, { LayoutModule }] = await Promise.all([
      import('react-dom/client'),
      import('../../state/store'),
      import('../../features/layout/layout-module'),
    ]);
    resetStoreFn = () => useAppStore.getState().setProject(emptyProjectWithTestDevices());

    const swRack = makeOpticalSwitchRack('net-rack', 'Net Rack', 'NET');
    const aocCable = SHIPPED_CATALOG.cableMedia.find(
      (c) => c.id === 'aoc-800g' || (c.type === 'aoc' && c.ends.a.connector === 'OSFP'),
    )!;
    const lib = new Library(SHIPPED_CATALOG, emptyProjectWithTestDevices());
    const designs = (id: string) => (id === swRack.id ? swRack : undefined);

    useAppStore.getState().setProject({
      ...emptyProjectWithTestDevices('Multi-Colo Mode & Sidebar Project'),
      rackDesigns: [swRack],
      layouts: [],
    });
    useAppStore.getState().setTab('layout');

    activeRoot = createRoot(container as unknown as Element);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const clickBtn = (text: string) => {
      const btn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === text)[0];
      expect(btn, `Expected button "${text}"`).toBeDefined();
      expect(btn!.disabled).toBe(false);
      btn!.dispatch('click');
    };

    const getCanvasTitle = (): string | undefined => {
      const toolbar = container.queryAll((el) => el.classList.contains('canvas-toolbar'))[0];
      return toolbar?.queryAll((el) => el.tagName === 'H2')[0]?.textContent;
    };

    const getActiveSidebarLabels = (): string[] =>
      container
        .queryAll((el) => el.classList.contains('sidebar-item') && el.classList.contains('active'))
        .map((el) => {
          const name = el.queryAll((c) => c.classList.contains('sidebar-item-name'))[0]?.textContent ?? '';
          return el.classList.contains('sidebar-subitem') ? `sub:${name}` : `dc:${name}`;
        });

    const clickTopDcInSidebar = (dcName: string) => {
      const row = container.queryAll(
        (el) =>
          el.classList.contains('sidebar-item') &&
          !el.classList.contains('sidebar-subitem') &&
          el.textContent.includes(dcName),
      )[0];
      expect(row, `Expected DC sidebar row "${dcName}"`).toBeDefined();
      row!.dispatch('click');
    };

    const clickColoInSidebar = (coloName: string) => {
      const row = container.queryAll(
        (el) => el.classList.contains('sidebar-subitem') && el.textContent.includes(coloName),
      )[0];
      expect(row, `Expected colo sidebar row "${coloName}"`).toBeDefined();
      row!.dispatch('click');
    };

    const findInspectorInput = (labelText: string): FakeElement => {
      const lbl = container.queryAll(
        (el) => el.tagName === 'LABEL' && (el.firstChild?.textContent ?? '') === labelText,
      )[0];
      expect(lbl, `Expected inspector field "${labelText}"`).toBeDefined();
      return lbl!.queryAll((el) => el.tagName === 'INPUT')[0]!;
    };

    try {
      act(() => {
        activeRoot!.render(<LayoutModule />);
      });

      // 1. Click `+ New` in the sidebar -> creates `New DC layout` (`C01`) on the DC overview plan,
      //    then click `+ Colo` -> `C02` is added and selected (`Colo name = "C02"`).
      act(() => {
        clickBtn('+ New');
      });
      expect(container.querySelector('[data-dc-plan]')).not.toBeNull();
      expect(getCanvasTitle()).toBe('New DC layout');
      expect(getActiveSidebarLabels()).toEqual(['dc:New DC layout']);

      act(() => {
        clickBtn('+ Colo');
      });
      expect(container.querySelector('[data-dc-plan]')).not.toBeNull();
      expect(findInspectorInput('Colo name').value).toBe('C02');
      expect(getActiveSidebarLabels()).toEqual(['dc:New DC layout']);

      // 2. Switch to `Cabling` while `C02` is selected on the DC overview plan:
      //    opens `New DC layout › C02` (not `C01`) and highlights only `C02` in the sidebar.
      act(() => {
        clickBtn('Cabling');
      });
      expect(container.querySelector('[data-dc-plan]')).toBeNull();
      expect(getCanvasTitle()).toBe('New DC layout › C02');
      expect(container.textContent).toContain('Cross-rack cabling');
      expect(getActiveSidebarLabels()).toEqual(['sub:C02']);

      // 3. Click the top-level `New DC layout` row in the sidebar:
      //    returns to the DC overview plan (`Layout` mode) with ONLY `New DC layout` active in the sidebar.
      act(() => {
        clickTopDcInSidebar('New DC layout');
      });
      expect(container.querySelector('[data-dc-plan]')).not.toBeNull();
      expect(getCanvasTitle()).toBe('New DC layout');
      expect(findInspectorInput('Colo name').value).toBe('C02');
      expect(getActiveSidebarLabels()).toEqual(['dc:New DC layout']);

      // 4. Populate 3 colos (`C01`, `C02`, `C03`) with racks and a cross-colo cable (`C02 <-> C03`),
      //    select `C03` on the DC overview plan, switch to `Tracing`, run `⌖ Trace`, and return via the sidebar DC row.
      let wiredDc: DcLayout = {
        ...newLayout('dc-layout', 'New DC layout'),
        colos: [
          { ...newColo('colo-1', 'C01', 0, 0), rows: [{ ...newRow('r1', 'R01'), tileCount: 6 }], sequence: ['r1'] },
          { ...newColo('colo-2', 'C02', 23_000, 0), rows: [{ ...newRow('r2', 'R01'), tileCount: 6 }], sequence: ['r2'] },
          { ...newColo('colo-3', 'C03', 46_000, 0), rows: [{ ...newRow('r3', 'R01'), tileCount: 6 }], sequence: ['r3'] },
        ],
      };
      wiredDc = assignTiles(lib, designs, wiredDc, [{ rowId: 'r1', tile: 0 }], swRack.id).layout;
      wiredDc = assignTiles(lib, designs, wiredDc, [{ rowId: 'r2', tile: 0 }], swRack.id).layout;
      wiredDc = assignTiles(lib, designs, wiredDc, [{ rowId: 'r3', tile: 0 }], swRack.id).layout;
      const rkC2 = wiredDc.assignments.find((a) => a.rowId === 'r2')!;
      const rkC3 = wiredDc.assignments.find((a) => a.rowId === 'r3')!;
      const planned = planCrossCables(
        lib,
        designs,
        wiredDc,
        [{ assignmentId: rkC2.id, placementId: 'sw1', portRef: 'osfp/1' }],
        [{ assignmentId: rkC3.id, placementId: 'sw1', portRef: 'osfp/1' }],
        aocCable.id,
      );
      expect(planned.error).toBeUndefined();
      wiredDc = { ...wiredDc, crossCables: [{ id: 'xc-23', ...planned.cables[0]! }] };

      act(() => {
        useAppStore.getState().update('layouts', 'dc-layout', () => wiredDc);
      });
      expect(container.querySelector('[data-dc-plan]')).not.toBeNull();

      // Click `C03` on `DcCanvas`, then switch to `Tracing` -> opens `New DC layout › C03` with `C03-R01-01` on canvas
      act(() => {
        container.querySelector('[data-colo-id="colo-3"]')!.dispatch('pointerdown', { button: 0, clientX: 0, clientY: 0 });
        container.querySelector('[data-dc-plan]')!.dispatch('pointerup', { button: 0, clientX: 0, clientY: 0 });
      });
      expect(findInspectorInput('Colo name').value).toBe('C03');

      act(() => {
        clickBtn('Tracing');
      });
      expect(container.querySelector('[data-dc-plan]')).toBeNull();
      expect(getCanvasTitle()).toBe('New DC layout › C03');
      expect(getActiveSidebarLabels()).toEqual(['sub:C03']);

      const c3RackText = container.queryAll((el) => el.tagName === 'text' && el.textContent === 'C03-R01-01')[0];
      expect(c3RackText).toBeDefined();
      act(() => {
        c3RackText!.dispatch('pointerdown', { button: 0, clientX: 10, clientY: 10 });
        c3RackText!.closest('svg')!.dispatch('pointerup', { button: 0, clientX: 10, clientY: 10 });
      });
      act(() => {
        clickBtn('Set A = C03-R01-01');
      });
      act(() => {
        clickBtn('⌖ Trace');
      });
      expect(getCanvasTitle()).toBe('New DC layout — C03-R01-01 → all');
      expect(getActiveSidebarLabels()).toEqual(['sub:C03']);

      // Clicking the top-level DC row in the sidebar closes the open trace diagram and returns to the DC overview plan
      act(() => {
        clickTopDcInSidebar('New DC layout');
      });
      expect(useTraces.getState().openId).toBeUndefined();
      expect(container.querySelector('[data-dc-plan]')).not.toBeNull();
      expect(getCanvasTitle()).toBe('New DC layout');
      expect(getActiveSidebarLabels()).toEqual(['dc:New DC layout']);

      // 5. Open `C01` via the sidebar subitem (`Layout` mode), switch `Layout -> Cabling` (stays in `C01`, not `C03`),
      //    set `Side A = C01-R01-01`, return to the DC overview plan via the sidebar DC row, select `C02` in the
      //    per-colo table, and switch back to `Cabling`: opens `C02` with `Side A = C01-R01-01` preserved!
      act(() => {
        clickColoInSidebar('C01');
      });
      expect(getCanvasTitle()).toBe('New DC layout › C01');
      expect(getActiveSidebarLabels()).toEqual(['sub:C01']);

      act(() => {
        clickBtn('Cabling');
      });
      expect(getCanvasTitle()).toBe('New DC layout › C01');
      expect(getActiveSidebarLabels()).toEqual(['sub:C01']);

      const c1RackText = container.queryAll((el) => el.tagName === 'text' && el.textContent === 'C01-R01-01')[0]!;
      act(() => {
        c1RackText.dispatch('pointerdown', { button: 0, clientX: 10, clientY: 10 });
        c1RackText.closest('svg')!.dispatch('pointerup', { button: 0, clientX: 10, clientY: 10 });
      });
      act(() => {
        clickBtn('Set A = C01-R01-01');
      });
      expect(container.textContent).toContain('C01-R01-01 · Net Rack');

      act(() => {
        clickTopDcInSidebar('New DC layout');
      });
      expect(container.querySelector('[data-dc-plan]')).not.toBeNull();
      expect(getActiveSidebarLabels()).toEqual(['dc:New DC layout']);

      const c2SummaryRow = container
        .querySelector('[data-per-colo-table]')!
        .queryAll((el) => el.tagName === 'TR')
        .find((tr) => tr.textContent.startsWith('C02'))!;
      act(() => {
        c2SummaryRow.dispatch('click');
      });
      expect(findInspectorInput('Colo name').value).toBe('C02');

      act(() => {
        clickBtn('Cabling');
      });
      expect(container.querySelector('[data-dc-plan]')).toBeNull();
      expect(getCanvasTitle()).toBe('New DC layout › C02');
      expect(getActiveSidebarLabels()).toEqual(['sub:C02']);
      expect(container.textContent).toContain('C01-R01-01 · Net Rack');

      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });
});
