import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_CATALOG_FOR_TESTS, CATALOG_DEVICE_FIXTURES, SHIPPED_CATALOG, emptyProjectWithTestDevices } from './catalog-fixture';
import { Library } from '../library/library';
import { type Project } from '../project/types';
import {
  parseOpenedFile,
  parseProjectFile,
  serializeProject,
} from '../project/serializer';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { toggleCrossRack } from '../design/cross-rack';
import type { RackDesign } from '../design/types';
import { newColo, newFacility, newLayout, newRow } from '../layout/factory';
import { assignTiles, rackLabel } from '../layout/assign';
import { addAisleAfter, addFacilityNear, addFloatingTray, addRowAfter, addTrayOver } from '../layout/insert';
import { addDoor } from '../layout/doors';
import { duplicateElements } from '../layout/duplicate';
import { relabelAssignment, renameColo, updateRows } from '../layout/move';
import { computeFloorPlan } from '../layout/floor-plan';
import { computeFacilityLoads } from '../layout/facility-load';
import {
  crossCableWarnings,
  crossPairLengths,
  crossTraces,
  estimateRackPairLengthM,
  hasRackPairTrayRoute,
  planCrossCables,
} from '../layout/cross-cables';
import { buildDcBom, buildDcBomGroups, computeDcMetrics } from '../layout/metrics';
import { traceDrawing, traceTopology, type TopoTrace } from '../layout/topo-trace';
import { LAYOUT_SCHEMA, type Colo, type DcLayout } from '../layout/types';
import { DcSummaryPanel } from '../../features/layout/dc-summary-panel';
import { LayoutModule } from '../../features/layout/layout-module';
import { useAppStore } from '../../state/store';
import { useTraces } from '../../state/traces';

interface FakeDomEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented: boolean;
  button: number;
  buttons: number;
  clientX: number;
  clientY: number;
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
      clientX: extra.clientX ?? 0,
      clientY: extra.clientY ?? 0,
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
  }
  blur(): void {
    if (this.ownerDocument?.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body;
  }
  getBoundingClientRect() {
    return { x: 0, y: 0, left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600, toJSON: () => ({}) };
  }
  getScreenCTM() {
    return null;
  }
  querySelector(selector: string): FakeElement | null {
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
  defaultView: Record<string, unknown>;

  constructor() {
    super();
    this.ownerDocument = this;
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
    this.activeElement = this.body;
    const winListeners = new Map<string, Set<Listener>>();
    this.defaultView = {
      document: this,
      HTMLIFrameElement: FakeIFrameElement,
      HTMLElement: FakeElement,
      innerWidth: 1440,
      innerHeight: 900,
      devicePixelRatio: 1,
      getComputedStyle: () => ({ getPropertyValue: () => '' }),
      requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(0), 0),
      cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
      addEventListener: (type: string, fn: Listener) => {
        let s = winListeners.get(type);
        if (!s) {
          s = new Set();
          winListeners.set(type, s);
        }
        s.add(fn);
      },
      removeEventListener: (type: string, fn: Listener) => {
        winListeners.get(type)?.delete(fn);
      },
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    };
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

const g = globalThis as Record<string, unknown>;
const savedGlobals = new Map<string, unknown>();
const GLOBAL_KEYS = [
  'IS_REACT_ACT_ENVIRONMENT',
  'document',
  'window',
  'Node',
  'Element',
  'HTMLElement',
  'SVGElement',
  'HTMLInputElement',
  'HTMLSelectElement',
  'HTMLTextAreaElement',
  'HTMLIFrameElement',
  'ResizeObserver',
];
let activeRoot: Root | undefined;

afterEach(() => {
  if (activeRoot) {
    const r = activeRoot;
    activeRoot = undefined;
    act(() => r.unmount());
  }
  useAppStore.getState().setProject(emptyProjectWithTestDevices());
  useTraces.getState().clear();
  for (const [k, v] of savedGlobals) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
  savedGlobals.clear();
});

function installFakeDom(): { doc: FakeDocument; container: FakeElement } {
  for (const k of GLOBAL_KEYS) savedGlobals.set(k, g[k]);
  const doc = new FakeDocument();
  g.IS_REACT_ACT_ENVIRONMENT = true;
  g.document = doc;
  g.window = doc.defaultView;
  g.Node = FakeNode;
  g.Element = FakeElement;
  g.HTMLElement = FakeElement;
  g.SVGElement = FakeElement;
  g.HTMLInputElement = FakeElement;
  g.HTMLSelectElement = FakeElement;
  g.HTMLTextAreaElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  return { doc, container };
}

function makeOpticalSwitchRack(id: string, name: string, abbr: string): RackDesign {
  let d = newDesign(id, name, 'network-42ru-600', abbr);
  d.placements.push({
    ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 20, face: 'front' }),
    groupSettings: {},
  });
  d.placements.push({
    ...newPlacement('srv1', 'gpu-tray-1ru-lc-4x800g', 'SRV1', { kind: 'rack', position: 2, face: 'front' }),
    groupSettings: { be: { mode: '1x800G', reach: 'DAC', cableId: 'dac-800g' } },
  });
  const toggled = toggleCrossRack(
    d,
    [
      { placementId: 'sw1', portRef: 'osfp/1', connector: 1 },
      { placementId: 'sw1', portRef: 'osfp/2', connector: 1 },
    ],
    new Library(SHIPPED_CATALOG, emptyProjectWithTestDevices()),
  );
  d = { ...d, crossRack: toggled.crossRack };
  d.cables.push({
    id: 'c-inrack',
    mediaId: 'dac-800g',
    from: [{ placementId: 'srv1', portRef: 'be/1' }],
    to: [{ placementId: 'sw1', portRef: 'osfp/3' }],
    route: 'left',
    quantity: 1,
  });
  return d;
}

describe('DC Layout colos (dc-lab/layout@2): migration, multi-colo geometry/cabling/BOM/tracing, and UI', () => {
  it('migrates layout@1 files to one colo (colo-1 / C01 at 0,0) with identical rects, metrics, BOM, cross-cable lengths, and byte-stable round-trip', () => {
    const swRack = makeOpticalSwitchRack('net-rack', 'Net Rack', 'NET');
    const floorPdu = CATALOG_DEVICE_FIXTURES.find((d) => d.category === 'dc-pdu')!;
    const smfMedia = SHIPPED_CATALOG.cableMedia.find(
      (c) => c.id === 'aoc-800g' || (c.type === 'aoc' && c.ends.a.connector === 'OSFP'),
    )!;
    const customPduVariant = {
      id: 'dc-pdu-acme',
      target: 'device' as const,
      itemId: floorPdu.id,
      vendor: 'Acme',
      model: 'PDU-500',
    };

    const legacyLayoutV1 = {
      schema: 'dc-lab/layout@1',
      id: 'legacy-dc',
      name: 'Legacy Hall',
      viewRotation: 90,
      room: { widthMm: 22000, depthMm: 18000 },
      whitespace: { x: 3000, y: 2000, widthMm: 15000, depthMm: 14000 },
      rows: [
        { id: 'r1', name: 'R01', tileCount: 10, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 200, frontFacing: 'west' },
        { id: 'r2', name: 'R02', tileCount: 10, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 200, frontFacing: 'east' },
      ],
      aisles: [
        { id: 'h1', kind: 'hot', widthMm: 1200 },
        { id: 'x1', kind: 'cold', widthMm: 1800, cross: true },
      ],
      sequence: ['r1', 'h1', 'r2', 'x1'],
      trays: [
        { id: 't1', kind: 'data', overId: 'h1', widthMm: 600 },
        { id: 'ft1', kind: 'data', widthMm: 300, floating: true, fromId: 'r1', toId: 'r2', y: 4000 },
      ],
      facilities: [
        {
          id: 'pdu-1',
          kind: 'pdu',
          name: 'PDU 1',
          x: 500,
          y: 500,
          widthMm: 1200,
          depthMm: 800,
          deviceId: floorPdu.id,
          rowIds: ['r1', 'r2'],
        },
        {
          id: 'crah-1',
          kind: 'cooling',
          name: 'CRAH 1',
          x: 500,
          y: 2000,
          widthMm: 2400,
          depthMm: 900,
          capacityKw: 250,
          aisleIds: ['h1'],
        },
      ],
      doors: [
        { id: 'door-1', name: 'Entry', kind: 'entry', open: 'in', wall: 'south', offsetMm: 9400, widthMm: 1200 },
      ],
      assignments: [
        { id: 'a1', rowId: 'r1', startTile: 0, designId: swRack.id, label: 'R01-01' },
        { id: 'a2', rowId: 'r2', startTile: 2, designId: swRack.id, label: 'R02-03' },
      ],
      crossCables: [
        {
          id: 'xc-1',
          mediaId: smfMedia.id,
          from: [{ assignmentId: 'a1', placementId: 'sw1', portRef: 'osfp/1' }],
          to: [{ assignmentId: 'a2', placementId: 'sw1', portRef: 'osfp/1' }],
        },
      ],
      bomItems: { [floorPdu.id]: customPduVariant.id },
      bomSiAdjustable: { [floorPdu.id]: true },
    };

    const rawProjectV1 = {
      schema: 'dc-lab/project@1',
      name: 'Legacy Project',
      devices: [],
      racks: [],
      optics: [],
      cableMedia: [],
      variants: [customPduVariant],
      rackDesigns: [swRack],
      layouts: [legacyLayoutV1],
      topologies: [],
      hiddenBuiltins: [],
      propertyDefs: [],
      builtinProperties: {},
    };

    const migratedProject = parseProjectFile(JSON.stringify(rawProjectV1));
    const migratedLayout = migratedProject.layouts[0]!;

    // 1. Migrates into schema layout@2 with single colo C01 at (0, 0), no powerBudgetKw, preserving all IDs & labels
    expect(migratedLayout.schema).toBe(LAYOUT_SCHEMA);
    expect(migratedLayout.colos).toHaveLength(1);
    const c01 = migratedLayout.colos[0]!;
    expect(c01).toMatchObject({
      id: 'colo-1',
      name: 'C01',
      x: 0,
      y: 0,
      room: legacyLayoutV1.room,
      whitespace: legacyLayoutV1.whitespace,
      sequence: legacyLayoutV1.sequence,
    });
    expect(c01.powerBudgetKw).toBeUndefined();
    expect('powerBudgetKw' in c01).toBe(false);
    expect(c01.rows.map((r) => r.id)).toEqual(['r1', 'r2']);
    expect(c01.aisles.map((a) => a.id)).toEqual(['h1', 'x1']);
    expect(c01.trays.map((t) => t.id)).toEqual(['t1', 'ft1']);
    expect(c01.facilities.map((f) => f.id)).toEqual(['pdu-1', 'crah-1']);
    expect(c01.doors.map((d) => d.id)).toEqual(['door-1']);
    // Legacy rack labels stay unprefixed
    expect(migratedLayout.assignments.map((a) => [a.id, a.label])).toEqual([
      ['a1', 'R01-01'],
      ['a2', 'R02-03'],
    ]);
    expect(migratedLayout.crossCables).toEqual(legacyLayoutV1.crossCables);
    expect(migratedLayout.bomItems).toEqual(legacyLayoutV1.bomItems);
    expect(migratedLayout.bomSiAdjustable).toEqual(legacyLayoutV1.bomSiAdjustable);

    // 2. Identical floor-plan rects, facility loads, DC totals, DC BOM lines, and cross-cable lengths vs direct Colo evaluation
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, migratedProject);
    const designs = (id: string) => migratedProject.rackDesigns.find((d) => d.id === id);
    const directRoomColo: Colo = {
      id: 'colo-1',
      name: 'C01',
      x: 0,
      y: 0,
      room: legacyLayoutV1.room,
      whitespace: legacyLayoutV1.whitespace,
      rows: legacyLayoutV1.rows as Colo['rows'],
      aisles: legacyLayoutV1.aisles as Colo['aisles'],
      sequence: legacyLayoutV1.sequence,
      trays: legacyLayoutV1.trays as Colo['trays'],
      facilities: legacyLayoutV1.facilities as Colo['facilities'],
      doors: legacyLayoutV1.doors as Colo['doors'],
    };
    const planFromLayout = computeFloorPlan(migratedLayout);
    const planFromColo = computeFloorPlan(directRoomColo);
    expect(planFromLayout).toEqual(planFromColo);

    const cableLen = estimateRackPairLengthM(lib, designs, migratedLayout, 'a1', 'a2');
    expect(cableLen).toBe(7.5);
    expect(crossPairLengths(lib, designs, migratedLayout).get('a1|a2')).toBe(7.5);

    const metrics = computeDcMetrics(lib, designs, migratedLayout);
    expect(metrics.warnings).toEqual([]);
    expect(metrics.rackCount).toBe(2);
    expect(metrics.colos).toMatchObject([
      {
        coloId: 'colo-1',
        name: 'C01',
        rackCount: 2,
        tilesUsed: 2,
        totalTiles: 20,
        typicalW: metrics.rows[0]!.typicalW + metrics.rows[1]!.typicalW,
      },
    ]);
    expect(metrics.colos[0]!.budgetW).toBeUndefined();
    expect(metrics.colos[0]!.maxW).toBeGreaterThan(0);
    expect(computeFacilityLoads(lib, designs, migratedLayout).warnings).toEqual([]);

    const bomBeforeSave = buildDcBom(lib, designs, migratedLayout);
    expect(bomBeforeSave.find((l) => l.itemTypeId === floorPdu.id)?.vendorModel).toBe('Acme PDU-500');
    expect(bomBeforeSave.find((l) => l.itemTypeId === floorPdu.id)?.siAdjustable).toBe(true);
    expect(bomBeforeSave.find((l) => l.notes.includes('cross-rack'))).toMatchObject({
      itemTypeId: smfMedia.id,
      qty: 1,
      lengthM: 7.5,
    });

    // 3. Save -> load round-trips byte-stable (both project file and standalone layout file)
    const savedJson1 = serializeProject(migratedProject);
    expect(JSON.parse(savedJson1).layouts[0].schema).toBe('dc-lab/layout@2');
    expect('rows' in JSON.parse(savedJson1).layouts[0]).toBe(false);
    const reloadedProject = parseProjectFile(savedJson1);
    const savedJson2 = serializeProject(reloadedProject);
    expect(savedJson2).toBe(savedJson1);
    expect(computeFloorPlan(reloadedProject.layouts[0]!)).toEqual(planFromLayout);
    expect(computeDcMetrics(lib, designs, reloadedProject.layouts[0]!)).toEqual(metrics);
    expect(buildDcBom(lib, designs, reloadedProject.layouts[0]!)).toEqual(bomBeforeSave);

    const standaloneV1 = JSON.stringify(legacyLayoutV1);
    const openedStandalone = parseOpenedFile(standaloneV1);
    expect(openedStandalone.kind).toBe('item');
    expect(openedStandalone.openedEntity).toEqual({ tab: 'layout', selectionId: 'legacy-dc' });
    const standaloneJson1 = JSON.stringify({ ...openedStandalone.project.layouts[0]!, schema: LAYOUT_SCHEMA }, null, 2);
    const reopened = parseOpenedFile(standaloneJson1);
    expect(reopened.kind).toBe('item');
    expect(reopened.openedEntity).toEqual({ tab: 'layout', selectionId: 'legacy-dc' });
    expect(JSON.stringify({ ...reopened.project.layouts[0]!, schema: LAYOUT_SCHEMA }, null, 2)).toBe(standaloneJson1);
  });

  it('computes cross-colo Manhattan cable length, sums DC totals/BOM across colos, warns on colo powerBudgetKw overflow, and traces across colos', () => {
    const lib = new Library(SHIPPED_CATALOG, emptyProjectWithTestDevices());
    const swRack = makeOpticalSwitchRack('net-rack', 'Net Rack', 'NET');
    const floorPdu = CATALOG_DEVICE_FIXTURES.find((d) => d.category === 'dc-pdu')!;
    const designs = (id: string) => (id === swRack.id ? swRack : undefined);

    // Format test for `rackLabel(coloName, rowName, startTile)`
    expect(rackLabel('C01', 'R001', 16)).toBe('C01-R001-17');
    expect(rackLabel('R001', 16)).toBe('R001-17');

    // Build a 2-colo DC:
    // - C01 at (0, 0), powerBudgetKw = 20 kW (ample)
    // - C02 at (30000, 10000), powerBudgetKw = 5 kW (tight: 2 racks will exceed 5 kW!)
    const colo1: Colo = {
      ...newColo('colo-1', 'C01', 0, 0),
      powerBudgetKw: 20,
      rows: [{ ...newRow('r1', 'R01'), tileCount: 10 }],
      aisles: [{ id: 'a1', kind: 'hot', widthMm: 1200 }],
      sequence: ['r1', 'a1'],
      trays: [{ id: 't1', kind: 'data', overId: 'a1', widthMm: 600 }],
      facilities: [{ ...newFacility('pdu-c1', 'pdu', 400, 400, 'PDU C1'), deviceId: floorPdu.id, rowIds: ['r1'] }],
    };
    const colo2: Colo = {
      ...newColo('colo-2', 'C02', 30_000, 10_000),
      powerBudgetKw: 5,
      rows: [{ ...newRow('r2', 'R01'), tileCount: 10 }], // Same row name `R01` in C02 is valid!
      aisles: [{ id: 'a2', kind: 'hot', widthMm: 1200 }],
      sequence: ['r2', 'a2'],
      trays: [{ id: 't2', kind: 'data', overId: 'a2', widthMm: 600 }],
      facilities: [{ ...newFacility('pdu-c2', 'pdu', 400, 400, 'PDU C2'), deviceId: floorPdu.id, rowIds: ['r2'] }],
    };

    let dc: DcLayout = {
      ...newLayout('dc-multi', 'Campus Alpha'),
      colos: [colo1, colo2],
    };

    // Assign 1 rack in C01 (`C01-R01-01` at tile 0) and 2 racks in C02 (`C02-R01-01` at tile 0, `C02-R01-04` at tile 3)
    const placedC1 = assignTiles(lib, designs, dc, [{ rowId: 'r1', tile: 0 }], swRack.id);
    dc = placedC1.layout;
    const placedC2 = assignTiles(
      lib,
      designs,
      dc,
      [
        { rowId: 'r2', tile: 0 },
        { rowId: 'r2', tile: 3 },
      ],
      swRack.id,
    );
    dc = placedC2.layout;

    const [c1Rack] = dc.assignments.filter((a) => a.rowId === 'r1');
    const [c2Rack1, c2Rack2] = dc.assignments.filter((a) => a.rowId === 'r2');
    expect(c1Rack!.label).toBe('C01-R01-01');
    expect(c2Rack1!.label).toBe('C02-R01-01');
    expect(c2Rack2!.label).toBe('C02-R01-04');

    // Rack labels are unique across the whole DC: relabelling C02's rack to `C01-R01-01` is rejected
    expect(relabelAssignment(dc, c2Rack1!.id, 'C01-R01-01').assignments.find((a) => a.id === c2Rack1!.id)?.label).toBe(
      'C02-R01-01',
    );
    // Same row name `R01` in C01 and C02 is allowed, while duplicate row name within C02 is rejected
    expect(updateRows(dc, ['r2'], { name: 'R01' }).colos[1]!.rows[0]!.name).toBe('R01');

    // DC-wide element ID uniqueness across colos on insert & duplicate
    const withAddedRow = addRowAfter(dc, undefined, 'colo-2');
    const withAddedAisle = addAisleAfter(withAddedRow.layout, undefined, false, 'colo-2');
    const withAddedTray = addTrayOver(withAddedAisle.layout, withAddedAisle.id, 'colo-2');
    const withFloatTray = addFloatingTray(withAddedTray.layout, undefined, undefined, 'colo-2');
    const withFac = addFacilityNear(withFloatTray.layout, 'cooling', undefined, 'colo-2');
    const withDoor1 = addDoor(withFac.layout, undefined, 'colo-1');
    const withDoor2 = addDoor(withDoor1.layout, undefined, 'colo-2');
    const dupRow = duplicateElements(withDoor2.layout, 'row', ['r2']);
    const allIds = [
      ...dupRow.layout.colos.flatMap((c) => [
        ...c.rows.map((x) => x.id),
        ...c.aisles.map((x) => x.id),
        ...c.trays.map((x) => x.id),
        ...c.facilities.map((x) => x.id),
        ...c.doors.map((x) => x.id),
      ]),
    ];
    expect(new Set(allIds).size).toBe(allIds.length);

    // Cross-colo cable length formula:
    // - C01 rack `c1Rack`: in-room box x = 3000..4200 (centre 3600), y = 2000..2600 (centre 2300); colo (0, 0) -> DC centre (3600, 2300)
    // - C02 rack `c2Rack2` (startTile = 3): in-room box x = 3000..4200 (centre 3600), y = 2000 + 3*600 = 3800..4400 (centre 4100);
    //   colo (30000, 10000) -> DC centre (33600, 14100)
    // - Manhattan distance = |3600 - 33600| + |2300 - 14100| = 30000 + 11800 = 41800 mm = 41.8 m
    // - Rack height = 42 RU * 44.45 mm / 1000 = 1.8669 m each -> 2 * 1.8669 = 3.7338 m
    // - Total raw = 3.7338 + 41.8 + 1.0 = 46.5338 m -> rounded up to 0.5 m = 47.0 m!
    const tpl = lib.racks.get(swRack.templateId)!;
    const h = tpl.heightMm / 1000;
    const expectedCrossColoLength = Math.ceil((2 * h + (30 + 11.8) + 1) * 2) / 2;
    expect(estimateRackPairLengthM(lib, designs, dc, c1Rack!.id, c2Rack2!.id)).toBe(expectedCrossColoLength);
    expect(hasRackPairTrayRoute(lib, designs, dc, c1Rack!.id, c2Rack2!.id)).toBe(true);

    // Wire 1 cross-colo SMF cable (C01-R01-01 <-> C02-R01-04) and 1 same-colo SMF cable (C02-R01-01 <-> C02-R01-04)
    const smfPatch = SHIPPED_CATALOG.cableMedia.find(
      (c) => c.id === 'aoc-800g' || (c.type === 'aoc' && c.ends.a.connector === 'OSFP'),
    )!;
    const crossColoPlan = planCrossCables(
      lib,
      designs,
      dc,
      [{ assignmentId: c1Rack!.id, placementId: 'sw1', portRef: 'osfp/1' }],
      [{ assignmentId: c2Rack2!.id, placementId: 'sw1', portRef: 'osfp/1' }],
      smfPatch.id,
    );
    expect(crossColoPlan.error).toBeUndefined();
    const sameColoPlan = planCrossCables(
      lib,
      designs,
      dc,
      [{ assignmentId: c2Rack1!.id, placementId: 'sw1', portRef: 'osfp/1' }],
      [{ assignmentId: c2Rack2!.id, placementId: 'sw1', portRef: 'osfp/2' }],
      smfPatch.id,
    );
    expect(sameColoPlan.error).toBeUndefined();

    dc = {
      ...dc,
      crossCables: [
        { id: 'xc-colo', ...crossColoPlan.cables[0]! },
        { id: 'xc-c2', ...sameColoPlan.cables[0]! },
      ],
    };

    const pairLengths = crossPairLengths(lib, designs, dc);
    expect(pairLengths.get(`${c1Rack!.id}|${c2Rack2!.id}`)).toBe(expectedCrossColoLength);
    const sameColoLength = estimateRackPairLengthM(lib, designs, dc, c2Rack1!.id, c2Rack2!.id)!;
    expect(pairLengths.get(`${c2Rack1!.id}|${c2Rack2!.id}`)).toBe(sameColoLength);

    // Same-colo trace belongs to C02; cross-colo pair has `coloId: undefined` (so floor-plan CrossTraces omits it per colo) and zero unrouted warnings
    const allTraces = crossTraces(lib, designs, dc);
    expect(allTraces).toHaveLength(2);
    expect(allTraces.filter((t) => t.coloId === 'colo-2')).toHaveLength(1);
    expect(allTraces.filter((t) => t.coloId === 'colo-1')).toHaveLength(0);
    expect(allTraces.filter((t) => t.coloId === undefined)).toHaveLength(1);
    expect(crossCableWarnings(lib, designs, dc)).toEqual([]);

    // Over-length check (`maxLengthM`) applies to cross-colo cables too: 30m limit over ~47m cross-colo pair warns!
    const shortAoc = {
      ...smfPatch,
      id: 'short-smf-30m',
      name: 'Short SMF Patch (max 30 m)',
      maxLengthM: 30,
    };
    const libWithShort = new Library(SHIPPED_CATALOG, { ...emptyProjectWithTestDevices(), cableMedia: [shortAoc] });
    const overLenDc: DcLayout = {
      ...dc,
      crossCables: [{ id: 'xc-over', ...crossColoPlan.cables[0]!, mediaId: shortAoc.id }],
    };
    expect(crossCableWarnings(libWithShort, designs, overLenDc)).toEqual([
      `C01-R01-01 ↔ C02-R01-04: Short SMF Patch (max 30 m) length ${expectedCrossColoLength} m exceeds max 30 m`,
    ]);

    // DC totals = sum of per-colo totals (+ floor facilities), and C02 over `powerBudgetKw` (5 kW) reports a warning!
    const dcSingle1: DcLayout = {
      ...newLayout('c1-only', 'C1'),
      colos: [colo1],
      assignments: [c1Rack!],
    };
    const dcSingle2: DcLayout = {
      ...newLayout('c2-only', 'C2'),
      colos: [{ ...colo2, powerBudgetKw: undefined }],
      assignments: [c2Rack1!, c2Rack2!],
      crossCables: [{ id: 'xc-c2', ...sameColoPlan.cables[0]! }],
    };
    const m1 = computeDcMetrics(lib, designs, dcSingle1);
    const m2 = computeDcMetrics(lib, designs, dcSingle2);
    const mTotal = computeDcMetrics(lib, designs, dc);

    expect(mTotal.rackCount).toBe(m1.rackCount + m2.rackCount);
    expect(mTotal.typicalW).toBe(m1.typicalW + m2.typicalW);
    expect(mTotal.maxW).toBe(m1.maxW + m2.maxW);
    expect(mTotal.weightKg).toBeCloseTo(m1.weightKg + m2.weightKg, 6);
    expect(mTotal.colos).toHaveLength(2);
    expect(mTotal.colos[0]).toMatchObject({
      coloId: 'colo-1',
      name: 'C01',
      rackCount: 1,
      tilesUsed: 1,
      totalTiles: 10,
      budgetW: 20_000,
    });
    expect(mTotal.colos[1]).toMatchObject({
      coloId: 'colo-2',
      name: 'C02',
      rackCount: 2,
      tilesUsed: 2,
      totalTiles: 10,
      budgetW: 5_000,
    });
    expect(mTotal.warnings.some((w) => w.startsWith('C02: ') && w.endsWith(' kW exceeds 5 kW budget'))).toBe(
      true,
    );

    // DcSummaryPanel renders per-colo summary table and warning
    const summaryHtml = renderToStaticMarkup(<DcSummaryPanel lib={lib} designs={designs} layout={dc} />);
    expect(summaryHtml).toContain('<th>Colo</th>');
    expect(summaryHtml).toContain('<td>C01</td>');
    expect(summaryHtml).toContain('<td>C02</td>');
    expect(summaryHtml).toContain('exceeds 5 kW budget');

    // DC BOM sums racks, facilities across both colos (qty 2 floor PDUs), and both cross-rack cable lengths
    const groups = buildDcBomGroups(lib, designs, dc);
    expect(groups.dc.facilities.find((l) => l.itemTypeId === floorPdu.id)?.qty).toBe(2);
    expect(groups.dc.crossRack.map((l) => [l.lengthM, l.qty])).toEqual([
      [expectedCrossColoLength, 1],
      [sameColoLength, 1],
    ]);

    // Renaming colo C01 -> C03 updates colo-prefixed automatic rack labels (`C01-R01-01` -> `C03-R01-01`)
    const renamed = renameColo(dc, 'colo-1', 'C03');
    expect(renamed.colos[0]!.name).toBe('C03');
    expect(renamed.assignments.find((a) => a.id === c1Rack!.id)?.label).toBe('C03-R01-01');

    // Topo tracing crosses colos: SRV1 in C01 -> SW1 in C01 -> cross-colo SMF -> SW1 in C02-R01-04 -> SW1 in C02-R01-01 -> SRV1 in C02-R01-01
    const traceRes = traceTopology(
      lib,
      designs,
      dc,
      { assignmentId: c1Rack!.id, ports: [{ placementId: 'srv1', portRef: 'be/1' }] },
      { assignmentId: c2Rack1!.id, ports: [{ placementId: 'srv1', portRef: 'be/1' }] },
    );
    expect(traceRes.links.length).toBeGreaterThanOrEqual(4);
    const traceObj: TopoTrace = {
      id: 'tr-cross-colo',
      name: 'C01-R01-01 · SRV1 → C02-R01-01 · SRV1',
      layoutId: dc.id,
      a: { assignmentId: c1Rack!.id, ports: [{ placementId: 'srv1', portRef: 'be/1' }] },
      b: { assignmentId: c2Rack1!.id, ports: [{ placementId: 'srv1', portRef: 'be/1' }] },
      ...traceRes,
    };
    const drawing = traceDrawing(lib, designs, dc, traceObj, new Set());
    expect(drawing.nodes.map((n) => n.rack)).toEqual(
      expect.arrayContaining(['C01-R01-01', 'C02-R01-04', 'C02-R01-01']),
    );
  });

  it('renders DC › colo sidebar tree in layout.left.tree and preserves Cabling & Tracing A/B picks while switching colos', () => {
    const { container } = installFakeDom();
    const swRack = makeOpticalSwitchRack('net-rack', 'Net Rack', 'NET');

    const colo1: Colo = {
      ...newColo('colo-1', 'C01', 0, 0),
      rows: [{ ...newRow('r1', 'R01'), tileCount: 6 }],
      sequence: ['r1'],
    };
    const colo2: Colo = {
      ...newColo('colo-2', 'C02', 25_000, 0),
      rows: [{ ...newRow('r2', 'R01'), tileCount: 6 }],
      sequence: ['r2'],
    };
    const layout: DcLayout = {
      ...newLayout('dc-campus', 'Campus West'),
      colos: [colo1, colo2],
      assignments: [
        { id: 'rk-c1', rowId: 'r1', startTile: 0, designId: swRack.id, label: 'C01-R01-01' },
        { id: 'rk-c2', rowId: 'r2', startTile: 0, designId: swRack.id, label: 'C02-R01-01' },
      ],
    };

    const project: Project = {
      ...emptyProjectWithTestDevices('Multi-Colo UI Project'),
      rackDesigns: [swRack],
      layouts: [layout],
    };
    useAppStore.getState().setProject(project);
    useAppStore.getState().setTab('layout');
    useAppStore.getState().select('layout', layout.id);

    activeRoot = createRoot(container as unknown as Element);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const clickBtn = (text: string) => {
      const btn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === text)[0];
      expect(btn, `Expected button "${text}"`).toBeDefined();
      expect(btn!.disabled).toBe(false);
      btn!.dispatch('click');
    };

    const clickRackOnCanvas = (label: string) => {
      const tile = container.queryAll((el) => el.tagName === 'text' && el.textContent === label)[0];
      expect(tile, `Expected canvas rack "${label}"`).toBeDefined();
      const svg = tile!.closest('svg')!;
      act(() => {
        tile!.dispatch('pointerdown', { button: 0, clientX: 10, clientY: 10 });
      });
      act(() => {
        svg.dispatch('pointerup', { button: 0, clientX: 10, clientY: 10 });
      });
    };

    const clickColoInSidebar = (coloName: string) => {
      const subItem = container.queryAll(
        (el) => el.classList.contains('sidebar-subitem') && el.textContent.includes(coloName),
      )[0];
      expect(subItem, `Expected colo sidebar item "${coloName}"`).toBeDefined();
      act(() => {
        subItem!.dispatch('click');
      });
    };

    try {
      act(() => {
        activeRoot!.render(<LayoutModule />);
      });

      // 1. Sidebar tree shows `Campus West` (`2 racks`) with `C01` (`1 racks`) and `C02` (`1 racks`) sub-items;
      //    selecting the DC node opens the DC overview, and clicking `C01` opens `Campus West › C01`.
      const subItems = container.queryAll((el) => el.classList.contains('sidebar-subitem'));
      expect(subItems.map((el) => el.textContent)).toEqual(['C011 racks', 'C021 racks']);
      expect(container.querySelector('[data-dc-plan]')).not.toBeNull();
      clickColoInSidebar('C01');
      expect(container.textContent).toContain('Campus West › C01');

      // 2. Cabling across colos: pick Side A in C01, switch to C02, pick Side B in C02, assign cross-colo cable
      act(() => {
        clickBtn('Cabling');
      });
      clickRackOnCanvas('C01-R01-01');
      act(() => {
        clickBtn('Set A = C01-R01-01');
      });
      const sideAPort1 = container.queryAll(
        (el) => el.tagName === 'BUTTON' && el.classList.contains('cross-port') && el.textContent.trim() === '1',
      )[0]!;
      act(() => {
        sideAPort1.dispatch('pointerdown', { button: 0, clientX: 5, clientY: 5 });
      });

      // Switch to C02 in sidebar -> canvas shows C02 while Side A (`C01-R01-01` + selected port) stays intact!
      clickColoInSidebar('C02');
      expect(container.textContent).toContain('Campus West › C02');
      expect(container.textContent).toContain('C01-R01-01 · Net Rack');

      clickRackOnCanvas('C02-R01-01');
      act(() => {
        clickBtn('Set B = C02-R01-01');
      });
      const sideBPorts = container.queryAll(
        (el) => el.tagName === 'BUTTON' && el.classList.contains('cross-port') && el.textContent.trim() === '1',
      );
      expect(sideBPorts).toHaveLength(2);
      act(() => {
        sideBPorts[1]!.dispatch('pointerdown', { button: 0, clientX: 5, clientY: 5 });
      });

      // Compatible AOC is auto-selected; click `Assign 1 cable`
      act(() => {
        clickBtn('Assign 1 cable');
      });
      expect(useAppStore.getState().project.layouts[0]!.crossCables).toHaveLength(1);

      // 3. Tracing across colos: pick Side A in C02, switch back to C01, pick Side B in C01, run `⌖ Trace`
      act(() => {
        clickBtn('Tracing');
      });
      clickRackOnCanvas('C02-R01-01');
      act(() => {
        clickBtn('Set A = C02-R01-01');
      });
      clickColoInSidebar('C01');
      expect(container.textContent).toContain('C02-R01-01 · Net Rack');
      clickRackOnCanvas('C01-R01-01');
      act(() => {
        clickBtn('Set B = C01-R01-01');
      });
      act(() => {
        clickBtn('⌖ Trace');
      });
      expect(useTraces.getState().traces).toHaveLength(1);
      expect(container.textContent).toContain('C02-R01-01 → C01-R01-01');
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });
});
