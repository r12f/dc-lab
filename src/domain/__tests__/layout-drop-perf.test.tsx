import { act, Profiler } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { RACK_DRAG_TYPE } from '../../features/layout/rack-palette';
import { planPointToClient } from '../../features/layout/plan-point';
import { setRowRenderListener, resolveTileFromPlanY } from '../../features/layout/row-drawing';
import { buildGeneratedLayoutCommit } from '../../features/topo/generate-layout-dialog';
import { useAppStore } from '../../state/store';
import { useTraces } from '../../state/traces';
import { assignTiles, duplicateRacks } from '../layout/assign';
import { buildLayoutDerived } from '../layout/derived';
import { computeFacilityLoads } from '../layout/facility-load';
import { computeFloorPlan } from '../layout/floor-plan';
import { buildAssignmentIndex, infraGroups, infraWarnings } from '../layout/infra';
import { buildDcBomGroups, computeDcMetrics } from '../layout/metrics';
import { moveAssignments, relabelAssignment } from '../layout/move';
import { removeAssignments } from '../layout/remove';
import type { DesignLookup } from '../layout/tiles';
import type { Colo, DcLayout } from '../layout/types';
import { Library } from '../library/library';
import { emptyProject, type Project } from '../project/types';
import { parseVirtual } from '../topo/virtual';
import { loadExampleProject } from './example-project';

type CpuSnap = { user: number; system: number };
const threadCpu = (
  globalThis as { process?: { threadCpuUsage?: (prev?: CpuSnap) => CpuSnap } }
).process?.threadCpuUsage;

function measureCpuMs(fn: () => void): number {
  const c0 = typeof threadCpu === 'function' ? threadCpu() : undefined;
  const w0 = performance.now();
  fn();
  const wallMs = performance.now() - w0;
  const cDiff = c0 && typeof threadCpu === 'function' ? threadCpu(c0) : undefined;
  return cDiff ? (cDiff.user + cDiff.system) / 1000 : wallMs;
}

const refBuf = new Int32Array(524_288);
for (let i = 0; i < refBuf.length; i += 1) refBuf[i] = (i * 2654435761) | 0;

function measureRefCpuMs(): number {
  return measureCpuMs(() => {
    let acc = 1;
    for (let i = 0; i < 1_000_000; i += 1) {
      acc = (Math.imul(acc, 1664525) + refBuf[(acc ^ (i * 17)) & 524_287]! + 1013904223) | 0;
    }
    if (acc === 42) expect(acc).toBe(42);
  });
}

function measureNormalizedCpuMs(fn: () => void): number {
  const rb = measureRefCpuMs();
  const cpuMs = measureCpuMs(fn);
  const ra = measureRefCpuMs();
  const throttle = Math.max(1, ((rb + ra) * 0.5) / 8.0);
  return cpuMs / throttle;
}

class FakeIFrameElement {}

class FakeClassList {
  private set = new Set<string>();
  syncFrom(cls: string): void {
    this.set = new Set(cls.split(/\s+/).filter(Boolean));
  }
  contains(token: string): boolean {
    return this.set.has(token);
  }
}

class FakeStyle {
  private map = new Map<string, string>();
  setProperty(k: string, v: string): void {
    this.map.set(k, String(v));
  }
  getPropertyValue(k: string): string {
    return this.map.get(k) ?? '';
  }
  removeProperty(k: string): void {
    this.map.delete(k);
  }
  get cursor(): string {
    return this.map.get('cursor') ?? '';
  }
  set cursor(v: string) {
    if (v) this.map.set('cursor', String(v));
    else this.map.delete('cursor');
  }
  get zoom(): string {
    return this.map.get('zoom') ?? '';
  }
  set zoom(v: string) {
    if (v) this.map.set('zoom', String(v));
    else this.map.delete('zoom');
  }
}

type Listener = (ev: Record<string, unknown>) => void;

class FakeNode {
  readonly nodeType: number;
  readonly nodeName: string;
  ownerDocument: FakeDocument;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  protected listeners = new Map<string, Set<Listener>>();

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

  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('');
  }

  set textContent(v: string) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (v) this.appendChild(new FakeText(String(v), this.ownerDocument));
  }

  contains(other: FakeNode | null): boolean {
    for (let cur: FakeNode | null = other; cur; cur = cur.parentNode) {
      if (cur === this) return true;
    }
    return false;
  }

  addEventListener(type: string, fn: Listener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: Listener): void {
    this.listeners.get(type)?.delete(fn);
  }

  dispatch(type: string, init: Record<string, unknown> = {}): Record<string, unknown> {
    let propagationStopped = false;
    let defaultPrevented = false;
    const bubbles = init.bubbles !== undefined ? Boolean(init.bubbles) : type !== 'pointerenter' && type !== 'pointerleave';
    const ev: Record<string, unknown> = {
      type,
      bubbles,
      cancelable: true,
      target: this,
      currentTarget: this,
      button: 0,
      buttons: type === 'pointerup' ? 0 : 1,
      clientX: 0,
      clientY: 0,
      pointerId: 1,
      pointerType: 'mouse',
      relatedTarget: null,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      altKey: false,
      get defaultPrevented() {
        return defaultPrevented;
      },
      preventDefault() {
        defaultPrevented = true;
      },
      stopPropagation() {
        propagationStopped = true;
      },
      ...init,
    };
    ev.nativeEvent = ev;

    const path: FakeNode[] = [];
    if (bubbles) {
      // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
      for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) path.push(cur);
    } else {
      path.push(this);
    }

    for (const node of path) {
      ev.currentTarget = node;
      const set = node.listeners.get(type);
      if (set) {
        for (const fn of [...set]) fn(ev);
      }
      // React 19 attaches synthetic pointerenter/pointerleave via pointerover/pointerout on the root container.
      if (node === this.ownerDocument.rootContainer && (type === 'pointerenter' || type === 'pointerleave')) {
        const mapped = type === 'pointerenter' ? 'pointerover' : 'pointerout';
        const rootSet = node.listeners.get(mapped);
        if (rootSet) {
          ev.type = mapped;
          for (const fn of [...rootSet]) fn(ev);
          ev.type = type;
        }
      }
      if (propagationStopped) break;
    }
    return ev;
  }
}

class FakeText extends FakeNode {
  nodeValue: string;
  constructor(text: string, ownerDocument: FakeDocument) {
    super(3, '#text', ownerDocument);
    this.nodeValue = text;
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
  checked = false;
  selected = false;
  defaultSelected = false;
  value = '';
  scrollTop = 0;
  scrollLeft = 0;
  clientWidth = 1600;
  clientHeight = 1000;
  offsetWidth = 180;
  offsetHeight = 60;
  private attrs = new Map<string, string>();
  private capturedPointers = new Set<number>();

  constructor(tag: string, ownerDocument: FakeDocument, isSvg = false) {
    const normalized = isSvg ? tag : tag.toUpperCase();
    super(1, normalized, ownerDocument);
    this.tagName = normalized;
  }

  get options(): FakeElement[] {
    return this.queryAll((el) => el.tagName === 'OPTION');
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
    const x = Number(this.attrs.get('x') ?? 0) * 0.1;
    const y = Number(this.attrs.get('y') ?? 0) * 0.1;
    const width = Number(this.attrs.get('width') ?? 1600) * (this.tagName === 'svg' ? 1 : 0.1) || 120;
    const height = Number(this.attrs.get('height') ?? 1000) * 0.1 || 60;
    return {
      x,
      y,
      left: x,
      top: y,
      right: x + width,
      bottom: y + height,
      width,
      height,
      toJSON: () => ({}),
    };
  }

  getScreenCTM() {
    return null;
  }

  querySelector(selector: string): FakeElement | null {
    const attrValMatch = /^\[([\w-]+)="([^"]*)"\]$/.exec(selector);
    if (attrValMatch) {
      return this.queryAll((el) => el.getAttribute(attrValMatch[1]!) === attrValMatch[2])[0] ?? null;
    }
    const attrMatch = /^\[([\w-]+)\]$/.exec(selector);
    if (attrMatch) {
      return this.queryAll((el) => el.getAttribute(attrMatch[1]!) !== null)[0] ?? null;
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

class FakeDocument extends FakeNode {
  readonly documentElement: FakeElement;
  readonly body: FakeElement;
  rootContainer: FakeElement | null = null;
  activeElement: FakeElement | null = null;
  defaultView: Record<string, unknown>;

  constructor() {
    super(9, '#document', null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
    this.defaultView = {
      document: this,
      HTMLIFrameElement: FakeIFrameElement,
      Event: class {},
      PointerEvent: class {},
      innerWidth: 1600,
      innerHeight: 1000,
      setTimeout: (fn: () => void, ms?: number) => globalThis.setTimeout(fn, ms),
      clearTimeout: (id: ReturnType<typeof setTimeout>) => globalThis.clearTimeout(id),
      addEventListener: this.addEventListener.bind(this),
      removeEventListener: this.removeEventListener.bind(this),
      dispatch: this.dispatch.bind(this),
    };
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this, false);
  }

  createElementNS(ns: string, tag: string): FakeElement {
    return new FakeElement(tag, this, ns.includes('svg'));
  }

  createTextNode(text: string): FakeText {
    return new FakeText(text, this);
  }
}

const savedGlobals = new Map<string, unknown>();

function installFakeDom(viewportW = 1600, viewportH = 1000): { doc: FakeDocument; container: FakeElement } {
  const doc = new FakeDocument();
  const container = doc.createElement('div');
  container.clientWidth = viewportW;
  container.clientHeight = viewportH;
  doc.rootContainer = container;
  doc.body.appendChild(container);

  const storageMap = new Map<string, string>();
  const fakeStorage = {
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

  const patches: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    document: doc,
    window: doc.defaultView,
    PointerEvent: class {},
    HTMLIFrameElement: FakeIFrameElement,
    SVGElement: FakeElement,
    HTMLElement: FakeElement,
    Element: FakeElement,
    Node: FakeNode,
    localStorage: fakeStorage,
    requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(performance.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  };

  const g = globalThis as Record<string, unknown>;
  for (const [k, v] of Object.entries(patches)) {
    if (!savedGlobals.has(k)) savedGlobals.set(k, g[k]);
    g[k] = v;
  }
  return { doc, container };
}

function makeRackDragTransfer(designId: string) {
  return {
    types: [RACK_DRAG_TYPE],
    dropEffect: 'none',
    getData: (type: string) => (type === RACK_DRAG_TYPE ? designId : ''),
  };
}

let activeRoot: Root | undefined;

afterEach(() => {
  vi.useRealTimers();
  setRowRenderListener(undefined);
  if (activeRoot) {
    const r = activeRoot;
    activeRoot = undefined;
    act(() => {
      r.unmount();
    });
  }
  useTraces.getState().clear();
  useAppStore.getState().setProject(emptyProject());

  const g = globalThis as Record<string, unknown>;
  for (const [k, v] of savedGlobals.entries()) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
  savedGlobals.clear();
});

function assertMetricsMatch(
  actual: ReturnType<typeof computeDcMetrics>,
  expected: ReturnType<typeof computeDcMetrics>,
): void {
  expect(actual.rackCount).toBe(expected.rackCount);
  expect(actual.typicalW).toBeCloseTo(expected.typicalW, 5);
  expect(actual.maxW).toBeCloseTo(expected.maxW, 5);
  expect(actual.weightKg).toBeCloseTo(expected.weightKg, 5);
  expect(actual.warnings).toEqual(expected.warnings);
  expect(actual.rows).toEqual(expected.rows);
  expect(actual.colos).toHaveLength(expected.colos.length);
  for (let i = 0; i < actual.colos.length; i++) {
    const ac = actual.colos[i]!;
    const ec = expected.colos[i]!;
    expect({ ...ac, weightKg: 0, typicalW: 0, maxW: 0 }).toEqual({ ...ec, weightKg: 0, typicalW: 0, maxW: 0 });
    expect(ac.typicalW).toBeCloseTo(ec.typicalW, 5);
    expect(ac.maxW).toBeCloseTo(ec.maxW, 5);
    expect(ac.weightKg).toBeCloseTo(ec.weightKg, 5);
  }
}

describe('Large DC Layout (512-SU C01, 20,992 racks, 567 rows × 43 tiles) floor-plan open & rack edit performance', () => {
  let lib: Library;
  let project512: Project;
  let designs: DesignLookup;
  let layout512: DcLayout;
  let c01: Colo;

  beforeAll(async () => {
    project512 = await loadExampleProject();
    lib = new Library(BUILTIN_CATALOG, project512);
    const byId = new Map(project512.rackDesigns.map((d) => [d.id, d]));
    designs = (id) => byId.get(id);

    const topo = project512.topologies[0]!;
    const virtual = parseVirtual(topo.source, topo.id);
    expect(virtual.problems).toEqual([]);

    const commit = buildGeneratedLayoutCommit({
      topo,
      virtual,
      lib,
      rackDesigns: project512.rackDesigns,
      existingLayouts: [],
      layoutName: virtual.name || topo.id,
    });
    layout512 = commit.layout;
    c01 = layout512.colos[0]!;

    expect(c01.name).toBe('C01');
    expect(c01.rows).toHaveLength(567);
    expect(c01.rows[0]!.tileCount).toBe(43);
    expect(layout512.assignments).toHaveLength(20_992);
  });

  it('incrementally updates derived row/colo/DC figures with structural sharing, matching full recomputation across add/move/duplicate/remove/relabel', () => {
    const initialDerived = buildLayoutDerived(lib, designs, layout512);
    assertMetricsMatch(initialDerived.metrics, computeDcMetrics(lib, designs, layout512));

    const refIndex0 = buildAssignmentIndex(layout512);
    const refPowerGroups = infraGroups(lib, designs, layout512, 'power', refIndex0);
    const refCduGroups = infraGroups(lib, designs, layout512, 'cdu', refIndex0);
    expect(initialDerived.infraTableRows).toHaveLength(refPowerGroups.length + refCduGroups.length);
    for (const g of refPowerGroups) {
      for (const id of g.infraIds) expect(initialDerived.powerGroupByInfraId.get(id)).toEqual(g);
    }
    for (const g of refCduGroups) {
      for (const id of g.infraIds) expect(initialDerived.cduGroupByInfraId.get(id)).toEqual(g);
    }
    expect(
      infraWarnings(lib, designs, layout512, refIndex0).every((w) => initialDerived.metrics.warnings.includes(w)),
    ).toBe(true);

    const row1 = c01.rows[0]!;
    const row2 = c01.rows[1]!;

    // 1. Add one rack on R001 tile 0: only R001 recomputes; all other 566 RowDerived + RowMetrics stay ===.
    const added = assignTiles(lib, designs, layout512, [{ rowId: row1.id, tile: 0 }], 'nvl72-800g-compute-rack');
    expect(added.ids).toHaveLength(1);
    const newId = added.ids[0]!;

    const afterAdd = buildLayoutDerived(lib, designs, added.layout, initialDerived);
    expect([...afterAdd.recomputedRowIds]).toEqual([row1.id]);
    assertMetricsMatch(afterAdd.metrics, computeDcMetrics(lib, designs, added.layout));
    for (const r of c01.rows) {
      if (r.id === row1.id) {
        expect(afterAdd.rowsById.get(r.id)).not.toBe(initialDerived.rowsById.get(r.id));
      } else {
        expect(afterAdd.rowsById.get(r.id)).toBe(initialDerived.rowsById.get(r.id));
        expect(afterAdd.rowsById.get(r.id)!.metrics).toBe(initialDerived.rowsById.get(r.id)!.metrics);
        expect(afterAdd.index.byRow.get(r.id)).toBe(initialDerived.index.byRow.get(r.id));
      }
    }

    // 2. Intra-row move (R001 tile 0 -> tile 1): only R001 recomputes; DC BOM designCounts stay unchanged.
    const movedSameRow = moveAssignments(lib, designs, added.layout, [newId], 0, 1);
    expect(movedSameRow.error).toBeUndefined();
    const afterIntraMove = buildLayoutDerived(lib, designs, movedSameRow.layout, afterAdd);
    expect([...afterIntraMove.recomputedRowIds]).toEqual([row1.id]);
    assertMetricsMatch(afterIntraMove.metrics, computeDcMetrics(lib, designs, movedSameRow.layout));

    // 3. Cross-row move (R001 tile 1 -> R002 tile 1): only R001 and R002 recompute; all other 565 rows stay ===.
    const movedCrossRow = moveAssignments(lib, designs, movedSameRow.layout, [newId], 1, 0);
    expect(movedCrossRow.error).toBeUndefined();
    const afterCrossMove = buildLayoutDerived(lib, designs, movedCrossRow.layout, afterIntraMove);
    expect(new Set(afterCrossMove.recomputedRowIds)).toEqual(new Set([row1.id, row2.id]));
    assertMetricsMatch(afterCrossMove.metrics, computeDcMetrics(lib, designs, movedCrossRow.layout));
    for (const r of c01.rows) {
      if (r.id !== row1.id && r.id !== row2.id) {
        expect(afterCrossMove.rowsById.get(r.id)).toBe(afterIntraMove.rowsById.get(r.id));
      }
    }

    // 4. Duplicate rack in R002: only R002 recomputes.
    const dup = duplicateRacks(lib, designs, movedCrossRow.layout, [newId]);
    expect(dup.ids).toHaveLength(1);
    const dupId = dup.ids[0]!;
    const afterDup = buildLayoutDerived(lib, designs, dup.layout, afterCrossMove);
    expect([...afterDup.recomputedRowIds]).toEqual([row2.id]);
    assertMetricsMatch(afterDup.metrics, computeDcMetrics(lib, designs, dup.layout));

    // 5. Collide rack label with an existing rack in R010, then restore: both colliding rows flag/clear warnings incrementally.
    const peerInRow10 = dup.layout.assignments.find((a) => a.rowId === c01.rows[9]!.id)!;
    const collidedLayout: DcLayout = {
      ...dup.layout,
      assignments: dup.layout.assignments.map((a) => (a.id === dupId ? { ...a, label: peerInRow10.label } : a)),
    };
    const afterCollide = buildLayoutDerived(lib, designs, collidedLayout, afterDup);
    expect(new Set(afterCollide.recomputedRowIds)).toEqual(new Set([row2.id, c01.rows[9]!.id]));
    assertMetricsMatch(afterCollide.metrics, computeDcMetrics(lib, designs, collidedLayout));

    const resolvedLayout = relabelAssignment(collidedLayout, dupId, 'C01-R002-CUSTOM');
    const afterResolve = buildLayoutDerived(lib, designs, resolvedLayout, afterCollide);
    expect(new Set(afterResolve.recomputedRowIds)).toEqual(new Set([row2.id, c01.rows[9]!.id]));
    assertMetricsMatch(afterResolve.metrics, computeDcMetrics(lib, designs, resolvedLayout));

    // 6. Remove both added racks: matches full recomputation & facility loads.
    const removedLayout = removeAssignments(resolvedLayout, [newId, dupId]);
    const afterRemove = buildLayoutDerived(lib, designs, removedLayout, afterResolve);
    expect([...afterRemove.recomputedRowIds]).toEqual([row2.id]);
    assertMetricsMatch(afterRemove.metrics, computeDcMetrics(lib, designs, removedLayout));
    const expectedFacilityLoads = computeFacilityLoads(lib, designs, removedLayout);
    expect(afterRemove.facilityLoads.rowDemandKw.size).toBe(expectedFacilityLoads.rowDemandKw.size);
    for (const [rid, kw] of expectedFacilityLoads.rowDemandKw) {
      expect(afterRemove.facilityLoads.rowDemandKw.get(rid)).toBeCloseTo(kw, 5);
    }

    // 7. Multi-colo incremental check: editing C01 leaves C02 ColoDerived & ColoMetrics strictly ===.
    const c02: Colo = {
      ...c01,
      id: 'colo-2',
      name: 'C02',
      x: c01.room.widthMm + 5000,
      rows: [{ ...row1, id: 'c2-r1', name: 'R001' }],
      aisles: [],
      trays: [],
      facilities: [],
      doors: [],
      sequence: ['c2-r1'],
    };
    const twoColoLayout: DcLayout = {
      ...layout512,
      colos: [c01, c02],
      assignments: [
        ...layout512.assignments,
        { id: 'c2-a1', rowId: 'c2-r1', startTile: 0, designId: 'nvl72-800g-compute-rack', label: 'C02-R001-01' },
      ],
    };
    const twoBase = buildLayoutDerived(lib, designs, twoColoLayout);
    const twoEdited = assignTiles(lib, designs, twoColoLayout, [{ rowId: row1.id, tile: 0 }], 'nvl72-800g-compute-rack');
    const twoAfter = buildLayoutDerived(lib, designs, twoEdited.layout, twoBase);
    expect([...twoAfter.recomputedColoIds]).toEqual([c01.id]);
    expect(twoAfter.colosById.get('colo-2')).toBe(twoBase.colosById.get('colo-2'));
    expect(twoAfter.metrics.colos[1]).toBe(twoBase.metrics.colos[1]);
    assertMetricsMatch(twoAfter.metrics, computeDcMetrics(lib, designs, twoEdited.layout));
    expect(buildDcBomGroups(lib, designs, twoEdited.layout).inRack.length).toBeGreaterThan(0);
  }, 15_000);

  it('produces <= 20,000 SVG elements with zero per-tile drop rects at fit zoom, opens C01 in < 1s, and drops 10 racks in < 100ms p50 while re-rendering only touched rows', async () => {
    const { container } = installFakeDom(1600, 1000);
    const { LayoutModule } = await import('../../features/layout/layout-module');

    useAppStore.getState().setProject({
      ...project512,
      layouts: [layout512],
    });
    useAppStore.getState().setTab('layout');
    useAppStore.getState().select('layout', layout512.id);

    const renderedRows: string[] = [];
    let commitCount = 0;
    setRowRenderListener((rowId) => {
      renderedRows.push(rowId);
    });

    const alertSpy = vi.fn();
    (globalThis as Record<string, unknown>).alert = alertSpy;

    activeRoot = createRoot(container as unknown as Element);
    act(() => {
      activeRoot!.render(
        <Profiler
          id="layout-perf"
          onRender={() => {
            commitCount += 1;
          }}
        >
          <LayoutModule />
        </Profiler>,
      );
    });

    // 1. Open C01 from sidebar and verify initial floor-plan render < 1,000 ms.
    const c01Sidebar = container.queryAll(
      (el) => el.classList.contains('sidebar-subitem') && el.textContent.includes('C01'),
    )[0];
    expect(c01Sidebar).toBeDefined();

    renderedRows.length = 0;
    const openMs = measureNormalizedCpuMs(() => {
      act(() => {
        c01Sidebar!.dispatch('click');
      });
    });
    expect(openMs).toBeLessThan(1000);
    expect(renderedRows).toHaveLength(567);

    // 2. DOM-size assertions on C01 at fit zoom (25%).
    const zoomBtn = container.queryAll((el) => el.classList.contains('zoom-level'))[0];
    expect(zoomBtn?.textContent).toBe('25%');

    const svg = container.queryAll((el) => el.tagName === 'svg' && el.classList.contains('drawing'))[0]!;
    expect(svg).toBeDefined();
    const allSvgElements = svg.queryAll(() => true);
    expect(allSvgElements.length).toBeLessThanOrEqual(20_000);

    const rowHitRects = svg.queryAll((el) => el.getAttribute('data-row-hit') !== null);
    expect(rowHitRects).toHaveLength(567);

    // No per-tile drop-target <rect>s exist: the only pointer-cursor rects in the floor plan are the 567 row hit areas (plus any cross-aisles).
    const tileDropRects = svg.queryAll(
      (el) =>
        el.tagName === 'rect' &&
        el.getAttribute('data-row-hit') === null &&
        el.style.cursor === 'pointer',
    );
    expect(tileDropRects).toHaveLength(0);

    // 3. Render-count assertions: 1st drop on R001 tile 0 re-renders ONLY R001 (1 of 567 rows)!
    const plan = computeFloorPlan(c01);
    const r1 = c01.rows[0]!;
    const r2 = c01.rows[1]!;
    const r1Rect = plan.rects.get(r1.id)!;
    const r1Hit = svg.querySelector(`[data-row-hit="${r1.id}"]`)!;

    const dropOnRowTile = (hitEl: FakeElement, rowRect: typeof r1Rect, tileIdx: number, designId: string): number => {
      const { clientX, clientY } = planPointToClient(
        svg as unknown as SVGSVGElement,
        rowRect.x + rowRect.widthMm / 2,
        rowRect.y + (tileIdx + 0.5) * 600,
      );
      const dataTransfer = makeRackDragTransfer(designId);
      return measureCpuMs(() => {
        act(() => {
          const overEv = hitEl.dispatch('dragover', { clientX, clientY, dataTransfer });
          expect(overEv.defaultPrevented).toBe(true);
          hitEl.dispatch('drop', { clientX, clientY, dataTransfer });
        });
      });
    };

    renderedRows.length = 0;
    const firstDropMs = dropOnRowTile(r1Hit, r1Rect, 0, 'nvl72-800g-compute-rack');
    expect(renderedRows).toEqual([r1.id]);
    expect(useAppStore.getState().project.layouts[0]!.assignments).toHaveLength(20_993);

    // 4. Move the newly dropped rack within R001 (tile 0 -> tile 1): re-renders ONLY R001 (1 row)!
    const clickToolbarBtn = (label: string) => {
      const toolbar = container.queryAll((el) => el.classList.contains('canvas-toolbar'))[0]!;
      const btn = toolbar.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === label)[0];
      expect(btn, `Expected toolbar button "${label}"`).toBeDefined();
      btn!.dispatch('click');
    };

    renderedRows.length = 0;
    act(() => {
      useAppStore.getState().update('layouts', layout512.id, (l) => {
        const addedRack = l.assignments[l.assignments.length - 1]!;
        return moveAssignments(lib, designs, l, [addedRack.id], 0, 1).layout;
      });
    });
    expect(renderedRows).toEqual([r1.id]);

    // 5. Move that rack across rows (R001 tile 1 -> R002 tile 1): re-renders ONLY R001 and R002 (2 of 567 rows)!
    renderedRows.length = 0;
    act(() => {
      useAppStore.getState().update('layouts', layout512.id, (l) => {
        const addedRack = l.assignments[l.assignments.length - 1]!;
        return moveAssignments(lib, designs, l, [addedRack.id], 1, 0).layout;
      });
    });
    expect(new Set(renderedRows)).toEqual(new Set([r1.id, r2.id]));

    // 6. Duplicate selected rack into R002 via toolbar Duplicate: re-renders ONLY R002 (1 of 567 rows)!
    renderedRows.length = 0;
    act(() => {
      clickToolbarBtn('Duplicate');
    });
    expect(renderedRows).toEqual([r2.id]);
    expect(useAppStore.getState().project.layouts[0]!.assignments).toHaveLength(20_994);

    // 7. Remove the duplicated rack via toolbar Delete: re-renders ONLY R002 (1 of 567 rows)!
    renderedRows.length = 0;
    act(() => {
      clickToolbarBtn('Delete');
    });
    expect(renderedRows).toEqual([r2.id]);
    expect(useAppStore.getState().project.layouts[0]!.assignments).toHaveLength(20_993);

    // Remove the moved rack in R002 as well so we are back at 20,992 racks before the 10-drop timing loop.
    renderedRows.length = 0;
    act(() => {
      const lastId = useAppStore.getState().project.layouts[0]!.assignments.at(-1)!.id;
      useAppStore.getState().update('layouts', layout512.id, (l) => removeAssignments(l, [lastId]));
    });
    expect(renderedRows).toEqual([r2.id]);
    expect(useAppStore.getState().project.layouts[0]!.assignments).toHaveLength(20_992);

    // 8. Timing assertion in the style of `topo-scale-perf.test.tsx`: 10 real drops -> p50 < 100 ms!
    // Collect 10 guaranteed-empty (row, tile) pairs from the live layout.
    const occupiedByRow = new Map<string, Set<number>>();
    for (const a of useAppStore.getState().project.layouts[0]!.assignments) {
      let set = occupiedByRow.get(a.rowId);
      if (!set) {
        set = new Set();
        occupiedByRow.set(a.rowId, set);
      }
      set.add(Math.floor(a.startTile));
    }
    const freeTargets: { rowId: string; tile: number }[] = [];
    for (const r of c01.rows) {
      const occ = occupiedByRow.get(r.id) ?? new Set<number>();
      for (let t = 0; t < r.tileCount; t++) {
        if (!occ.has(t)) {
          freeTargets.push({ rowId: r.id, tile: t });
          if (freeTargets.length >= 10) break;
        }
      }
      if (freeTargets.length >= 10) break;
    }
    expect(freeTargets).toHaveLength(10);

    const dropRb = measureRefCpuMs();
    const dropSamplesMs: number[] = [];
    for (const target of freeTargets) {
      renderedRows.length = 0;
      const hit = svg.querySelector(`[data-row-hit="${target.rowId}"]`)!;
      const rect = plan.rects.get(target.rowId)!;
      const dt = dropOnRowTile(hit, rect, target.tile, 'nvl72-800g-compute-rack');
      dropSamplesMs.push(dt);
      // At most 2 rows re-render per drop (the row whose previous selection clears + the drop target row).
      expect(renderedRows.length).toBeGreaterThanOrEqual(1);
      expect(renderedRows.length).toBeLessThanOrEqual(2);
    }
    const dropRa = measureRefCpuMs();
    const dropThrottle = Math.max(1, ((dropRb + dropRa) * 0.5) / 8.0);

    expect(firstDropMs).toBeGreaterThanOrEqual(0);
    expect(commitCount).toBeGreaterThan(10);
    expect(alertSpy).not.toHaveBeenCalled();
    expect(useAppStore.getState().project.layouts[0]!.assignments).toHaveLength(21_002);

    const sortedMs = [...dropSamplesMs].sort((a, b) => a - b);
    const p50DropMs = sortedMs[Math.floor(sortedMs.length / 2)]! / dropThrottle;
    expect(p50DropMs).toBeLessThan(100);
  }, 15_000);

  it('preserves empty/occupied drop errors, multi-tile Ctrl/Shift selection + palette Assign, hover tooltips, Ctrl/Shift rack selection, drag-move, and Cabling/Tracing picks at normal and fit zoom', async () => {
    // Build a compact 3-row fixture from C01's designs so we can test both 100% normal zoom and 25% fit zoom thoroughly.
    const r1 = { ...c01.rows[0]!, tileCount: 10 };
    const r2 = { ...c01.rows[1]!, tileCount: 10 };
    const r3 = { ...c01.rows[2]!, tileCount: 10 };
    const smallColo: Colo = {
      ...c01,
      room: { widthMm: 16_000, depthMm: 10_000 },
      whitespace: { x: 1000, y: 1500, widthMm: 14_000, depthMm: 7000 },
      rows: [r1, r2, r3],
      aisles: c01.aisles.slice(0, 2),
      trays: c01.trays.slice(0, 2),
      facilities: [],
      doors: [],
      sequence: [r1.id, c01.aisles[0]!.id, r2.id, c01.aisles[1]!.id, r3.id],
    };
    const testLayout: DcLayout = {
      id: 'behav-layout',
      name: 'Behavior DC',
      colos: [smallColo],
      assignments: [
        { id: 'a1', rowId: r1.id, startTile: 2, designId: 'nvl72-800g-compute-rack', label: 'C01-R001-03' },
        { id: 'a2', rowId: r1.id, startTile: 4, designId: 'nvl72-800g-compute-rack', label: 'C01-R001-05' },
        { id: 'a3', rowId: r2.id, startTile: 2, designId: 'nvl72-800g-compute-rack', label: 'C01-R002-03' },
      ],
    };

    const { doc, container } = installFakeDom(1600, 1000);
    const { LayoutModule } = await import('../../features/layout/layout-module');

    const alerts: string[] = [];
    (globalThis as Record<string, unknown>).alert = (msg: unknown) => {
      alerts.push(String(msg));
    };

    useAppStore.getState().setProject({
      ...project512,
      layouts: [testLayout],
    });
    useAppStore.getState().setTab('layout');
    useAppStore.getState().select('layout', testLayout.id);

    activeRoot = createRoot(container as unknown as Element);
    act(() => {
      activeRoot!.render(<LayoutModule />);
    });

    // Open C01 floor plan and click Reset zoom -> 100% normal zoom.
    const c01Sub = container.queryAll(
      (el) => el.classList.contains('sidebar-subitem') && el.textContent.includes('C01'),
    )[0]!;
    act(() => {
      c01Sub.dispatch('click');
    });
    const zoomResetBtn = container.queryAll((el) => el.classList.contains('zoom-level'))[0]!;
    act(() => {
      zoomResetBtn.dispatch('click');
    });
    expect(zoomResetBtn.textContent).toBe('100%');

    const svg = container.queryAll((el) => el.tagName === 'svg' && el.classList.contains('drawing'))[0]!;
    const plan = computeFloorPlan(smallColo);
    const r1Rect = plan.rects.get(r1.id)!;
    const r2Rect = plan.rects.get(r2.id)!;
    const r3Rect = plan.rects.get(r3.id)!;

    // Verify normal-zoom floor-plan detail: full per-rack groups + labels + power lines.
    expect(svg.queryAll((el) => el.getAttribute('data-rack-assignment') !== null)).toHaveLength(3);
    expect(svg.textContent).toContain('C01-R001-03');
    expect(svg.textContent).toContain('GPU');
    expect(svg.textContent).toContain('117.58 kW');
    expect(resolveTileFromPlanY(r1Rect, r1, r1Rect.y + 2.5 * r1.tileWidthMm)).toBe(2);

    const r1Hit = svg.querySelector(`[data-row-hit="${r1.id}"]`)!;
    const r2Hit = svg.querySelector(`[data-row-hit="${r2.id}"]`)!;
    const r3Hit = svg.querySelector(`[data-row-hit="${r3.id}"]`)!;

    const clientAt = (rect: typeof r1Rect, tile: number) =>
      planPointToClient(svg as unknown as SVGSVGElement, rect.x + rect.widthMm / 2, rect.y + (tile + 0.5) * r1.tileWidthMm);

    // 1. Drop on occupied tile (R001 tile 2, taken by C01-R001-03) -> exact error message, assignments unchanged.
    act(() => {
      const pt = clientAt(r1Rect, 2);
      r1Hit.dispatch('drop', { ...pt, dataTransfer: makeRackDragTransfer('nvl72-800g-compute-rack') });
    });
    expect(alerts).toEqual(['0 racks assigned; skipped:\nR001 tile 3: taken by C01-R001-03']);
    expect(useAppStore.getState().project.layouts[0]!.assignments).toHaveLength(3);
    alerts.length = 0;

    // 2. Drop on empty tile (R003 tile 6) -> places rack at startTile = 6 and selects it.
    act(() => {
      const pt = clientAt(r3Rect, 6);
      r3Hit.dispatch('drop', { ...pt, dataTransfer: makeRackDragTransfer('nvl72-800g-compute-rack') });
    });
    expect(alerts).toEqual([]);
    const afterDropList = useAppStore.getState().project.layouts[0]!.assignments;
    expect(afterDropList).toHaveLength(4);
    expect(afterDropList.at(-1)).toMatchObject({ rowId: r3.id, startTile: 6, designId: 'nvl72-800g-compute-rack' });

    // 3. Multi-tile selection (click R002 tile 0, Shift-click R002 tile 1, Ctrl-click R003 tile 0) + palette Assign!
    act(() => {
      r2Hit.dispatch('click', clientAt(r2Rect, 0));
    });
    expect(container.textContent).toContain('R002 · tile 1');

    act(() => {
      r2Hit.dispatch('click', { ...clientAt(r2Rect, 1), shiftKey: true });
    });
    act(() => {
      r3Hit.dispatch('click', { ...clientAt(r3Rect, 0), ctrlKey: true });
    });
    expect(container.textContent).toContain('3 tiles selected · 3 free');

    // Click the rack design in RackPalette, then press 'Assign 3 racks'.
    const paletteItem = container.queryAll(
      (el) => el.classList.contains('palette-item') && el.textContent.includes('GPU ·'),
    )[0]!;
    expect(paletteItem).toBeDefined();
    act(() => {
      paletteItem.dispatch('click');
    });

    const assignBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Assign 3 racks')[0]!;
    expect(assignBtn.disabled).toBe(false);
    act(() => {
      assignBtn.dispatch('click');
    });
    expect(useAppStore.getState().project.layouts[0]!.assignments).toHaveLength(7);

    // 4. Hover tooltip at normal zoom (`RackTooltip` portals `.tooltip` to `document.body` after 600ms delay).
    vi.useFakeTimers();
    const rackA1 = svg.querySelector('[data-rack-assignment="a1"]')!;
    act(() => {
      rackA1.dispatch('pointerover', { ...clientAt(r1Rect, 2), relatedTarget: null });
    });
    act(() => {
      vi.advanceTimersByTime(650);
    });
    const tipNormal = doc.body.queryAll((el) => el.classList.contains('tooltip'))[0];
    expect(tipNormal).toBeDefined();
    expect(tipNormal!.textContent).toContain('C01-R001-03');
    expect(tipNormal!.textContent).toContain('117.58 kW');
    act(() => {
      rackA1.dispatch('pointerout', { ...clientAt(r1Rect, 0), relatedTarget: null });
    });
    expect(doc.body.queryAll((el) => el.classList.contains('tooltip'))).toHaveLength(0);
    vi.useRealTimers();

    // 5. Ctrl / Shift multi-select on racks at normal zoom.
    const rackA2 = svg.querySelector('[data-rack-assignment="a2"]')!;
    const rackA3 = svg.querySelector('[data-rack-assignment="a3"]')!;
    act(() => {
      rackA1.dispatch('pointerdown', { button: 0, ...clientAt(r1Rect, 2) });
      svg.dispatch('pointerup', { button: 0, ...clientAt(r1Rect, 2) });
    });
    act(() => {
      rackA2.dispatch('pointerdown', { button: 0, ctrlKey: true, ...clientAt(r1Rect, 4) });
      svg.dispatch('pointerup', { button: 0, ctrlKey: true, ...clientAt(r1Rect, 4) });
    });
    act(() => {
      rackA3.dispatch('pointerdown', { button: 0, shiftKey: true, ...clientAt(r2Rect, 2) });
      svg.dispatch('pointerup', { button: 0, shiftKey: true, ...clientAt(r2Rect, 2) });
    });
    expect(container.textContent).toContain('3 racks selected');

    // 6. Drag-move rack `a1` from R001 tile 2 -> R001 tile 7 (and verify collision preview on tile 4 first).
    act(() => {
      svg.queryAll((el) => el.tagName === 'rect')[0]!.dispatch('click');
    });
    const pStart = clientAt(r1Rect, 2);
    const pCollide = clientAt(r1Rect, 4);
    const pDest = clientAt(r1Rect, 7);
    act(() => {
      svg.querySelector('[data-rack-assignment="a1"]')!.dispatch('pointerdown', { button: 0, ...pStart });
    });
    act(() => {
      svg.dispatch('pointermove', { buttons: 1, ...pCollide });
    });
    expect(svg.textContent).toContain('Cannot move here');
    act(() => {
      svg.dispatch('pointermove', { buttons: 1, ...pDest });
    });
    act(() => {
      svg.dispatch('pointerup', { button: 0, ...pDest });
    });
    expect(useAppStore.getState().project.layouts[0]!.assignments.find((a) => a.id === 'a1')?.startTile).toBe(7);

    // 7. Zoom out to 25% (low-zoom LOD) and verify hover, Ctrl-select, drag-move, Cabling picks, and Tracing picks!
    const zoomOutBtn = container.queryAll((el) => el.getAttribute('aria-label') === 'Zoom out')[0]!;
    while (zoomResetBtn.textContent !== '25%') {
      act(() => {
        zoomOutBtn.dispatch('click');
      });
    }
    expect(zoomResetBtn.textContent).toBe('25%');

    // Deselect so all racks in R001/R002 render via low-zoom compound <path>s.
    act(() => {
      svg.queryAll((el) => el.tagName === 'rect')[0]!.dispatch('click');
    });
    expect(svg.queryAll((el) => el.getAttribute('data-rack-assignment') !== null)).toHaveLength(0);

    // Hover at 25% fit zoom via [data-row-hit] pointermove!
    vi.useFakeTimers();
    act(() => {
      r1Hit.dispatch('pointermove', clientAt(r1Rect, 7));
    });
    act(() => {
      vi.advanceTimersByTime(650);
    });
    const tipLowZoom = doc.body.queryAll((el) => el.classList.contains('tooltip'))[0];
    expect(tipLowZoom).toBeDefined();
    expect(tipLowZoom!.textContent).toContain('C01-R001-08');
    act(() => {
      r1Hit.dispatch('pointerout', { ...clientAt(r1Rect, 0), relatedTarget: null });
    });
    expect(doc.body.queryAll((el) => el.classList.contains('tooltip'))).toHaveLength(0);
    vi.useRealTimers();

    // Click + Ctrl-click racks at 25% fit zoom via [data-row-hit] pointerdown!
    act(() => {
      r1Hit.dispatch('pointerdown', { button: 0, ...clientAt(r1Rect, 7) });
      svg.dispatch('pointerup', { button: 0, ...clientAt(r1Rect, 7) });
    });
    act(() => {
      r1Hit.dispatch('pointerdown', { button: 0, ctrlKey: true, ...clientAt(r1Rect, 4) });
      svg.dispatch('pointerup', { button: 0, ctrlKey: true, ...clientAt(r1Rect, 4) });
    });
    expect(container.textContent).toContain('2 racks selected');

    // Drag-move `a1` at 25% fit zoom from tile 7 -> tile 8!
    act(() => {
      svg.queryAll((el) => el.tagName === 'rect')[0]!.dispatch('click');
    });
    const pLowStart = clientAt(r1Rect, 7);
    const pLowDest = clientAt(r1Rect, 8);
    act(() => {
      r1Hit.dispatch('pointerdown', { button: 0, ...pLowStart });
    });
    act(() => {
      svg.dispatch('pointermove', { buttons: 1, ...pLowDest });
    });
    act(() => {
      svg.dispatch('pointerup', { button: 0, ...pLowDest });
    });
    expect(useAppStore.getState().project.layouts[0]!.assignments.find((a) => a.id === 'a1')?.startTile).toBe(8);

    // Cabling & Tracing A/B picks at 25% fit zoom!
    const clickButtonByText = (text: string) => {
      const btn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === text)[0];
      expect(btn, `Expected button "${text}"`).toBeDefined();
      btn!.dispatch('click');
    };

    act(() => {
      clickButtonByText('Cabling');
    });
    act(() => {
      r1Hit.dispatch('pointerdown', { button: 0, ...clientAt(r1Rect, 8) });
      svg.dispatch('pointerup', { button: 0, ...clientAt(r1Rect, 8) });
    });
    act(() => {
      clickButtonByText('Set A = C01-R001-09');
    });
    act(() => {
      r2Hit.dispatch('pointerdown', { button: 0, ...clientAt(r2Rect, 2) });
      svg.dispatch('pointerup', { button: 0, ...clientAt(r2Rect, 2) });
    });
    act(() => {
      clickButtonByText('Set B = C01-R002-03');
    });
    expect(svg.queryAll((el) => el.tagName === 'text' && el.textContent === 'A')).toHaveLength(1);
    expect(svg.queryAll((el) => el.tagName === 'text' && el.textContent === 'B')).toHaveLength(1);

    act(() => {
      clickButtonByText('Tracing');
    });
    act(() => {
      r1Hit.dispatch('pointerdown', { button: 0, ...clientAt(r1Rect, 8) });
      svg.dispatch('pointerup', { button: 0, ...clientAt(r1Rect, 8) });
    });
    act(() => {
      clickButtonByText('Set A = C01-R001-09');
    });
    expect(svg.queryAll((el) => el.tagName === 'text' && el.textContent === 'A')).toHaveLength(1);
  });
});
