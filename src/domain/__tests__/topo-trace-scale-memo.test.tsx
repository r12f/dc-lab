import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { planPointToClient } from '../../features/layout/plan-point';
import { buildGeneratedLayoutCommit } from '../../features/topo/generate-layout-dialog';
import { useTraces } from '../../state/traces';
import { toggleCrossRack } from '../design/cross-rack';
import type { RackDesign } from '../design/types';
import { planCrossCables } from '../layout/cross-cables';
import { computeFloorPlan } from '../layout/floor-plan';
import type { DesignLookup } from '../layout/tiles';
import * as topoTraceMod from '../layout/topo-trace';
import {
  bypassPassThrough,
  defaultCollapsed,
  moveBlocks,
  reconcileLayoutTraces,
  reconcileTrace,
  traceDrawing,
  traceTopology,
  type TopoTrace,
} from '../layout/topo-trace';
import type { DcLayout } from '../layout/types';
import { Library } from '../library/library';
import { emptyProject, type Project } from '../project/types';
import { parseVirtual } from '../topo/virtual';
import { loadExampleProject } from './example-project';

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

async function loadRailProject(): Promise<{
  project: Project;
  lib: Library;
  designs: DesignLookup;
}> {
  const project = await loadExampleProject();
  const lib = new Library(
    BUILTIN_CATALOG,
    {
      devices: project.devices,
      racks: project.racks,
      optics: project.optics,
      cableMedia: project.cableMedia,
      variants: project.variants,
    },
    project.hiddenBuiltins,
    project.builtinProperties,
    project.builtinProfiles,
  );
  const designMap = new Map(project.rackDesigns.map((d) => [d.id, d]));
  const designs: DesignLookup = (id) => designMap.get(id);
  return { project, lib, designs };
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

describe('DC Layout Topo tracing scaling & memoization on multi-thousand-rack layouts', () => {
  it('traces, reconciles, expands/collapses, and moves blocks on the 20,992-rack rail-32plane-512su hall without quadratic scans', async () => {
    const { project, lib, designs } = await loadRailProject();
    const topo = project.topologies[0];
    const virtual = parseVirtual(topo.source, topo.id);
    const commit = buildGeneratedLayoutCommit({
      topo,
      virtual,
      lib,
      rackDesigns: project.rackDesigns,
      existingLayouts: [],
      layoutName: virtual.name || topo.id,
    });
    const fullLayout = commit.layout;
    expect(fullLayout.assignments).toHaveLength(20_992);

    const computeRack = fullLayout.assignments.find((a) => a.designId === 'nvl72-800g-compute-rack')!;
    expect(computeRack).toBeDefined();

    // 1. Single-rack trace on the 20,992-rack hall completes in milliseconds (previously > 120,000 ms timeout).
    const tTrace0 = performance.now();
    const traced = traceTopology(lib, designs, fullLayout, { assignmentId: computeRack.id });
    const traceMs = performance.now() - tTrace0;
    expect(traced.links).toHaveLength(90);
    expect(traceMs).toBeLessThan(500);

    const sessionTrace: TopoTrace = {
      id: 'trace-512su',
      name: `${computeRack.label} → all`,
      layoutId: fullLayout.id,
      a: { assignmentId: computeRack.id },
      ...traced,
    };

    // 2. Reconcile, defaultCollapsed, collapsed drawing, expanded drawing, bypassPassThrough, and moveBlocks stay sub-second.
    const tOps0 = performance.now();
    const reconciled = reconcileLayoutTraces(lib, designs, fullLayout, [sessionTrace]);
    expect(reconciled).toHaveLength(1);
    expect(reconciled[0]).toBe(sessionTrace);

    const initCollapsed = defaultCollapsed(lib, designs, fullLayout, sessionTrace, false);
    expect(initCollapsed.has(`${computeRack.id}@0`)).toBe(true);

    const collapsedDrawing = traceDrawing(lib, designs, fullLayout, sessionTrace, initCollapsed, false);
    expect(collapsedDrawing.nodes).toHaveLength(1);
    expect(collapsedDrawing.nodes[0]).toMatchObject({
      key: `sum:${computeRack.id}@0`,
      devices: 33,
      side: 'a',
    });

    const expandedDrawing = traceDrawing(lib, designs, fullLayout, sessionTrace, new Set(), false);
    expect(expandedDrawing.nodes).toHaveLength(33);
    expect(expandedDrawing.edges.length).toBeGreaterThan(0);

    const hiddenPassDrawing = traceDrawing(lib, designs, fullLayout, sessionTrace, new Set(), true);
    expect(hiddenPassDrawing.nodes).toHaveLength(33);
    expect(bypassPassThrough(lib, sessionTrace.links, designs, fullLayout)).toHaveLength(90);

    const moved = moveBlocks(expandedDrawing, { [`${computeRack.id}@0`]: { dx: 60, dy: 40 } });
    expect(moved.racks[0]?.x).toBe((expandedDrawing.racks[0]?.x ?? 0) + 60);
    expect(performance.now() - tOps0).toBeLessThan(500);

    // 3. Disconnected A -> B across the 20,992-rack hall short-circuits cleanly with 0 links.
    const secondCompute = fullLayout.assignments.find(
      (a) => a.designId === 'nvl72-800g-compute-rack' && a.id !== computeRack.id,
    )!;
    const tDisconn0 = performance.now();
    const disconnected = traceTopology(
      lib,
      designs,
      fullLayout,
      { assignmentId: computeRack.id },
      { assignmentId: secondCompute.id },
    );
    expect(disconnected.links).toEqual([]);
    expect(performance.now() - tDisconn0).toBeLessThan(250);

    // 4. Cross-rack cable between two T0 racks on the 20,992-rack hall walks both racks while ignoring 20,990 unreachable racks,
    //    and invalidates caches when a new DesignLookup swaps or strips a rack design.
    const t0Racks = fullLayout.assignments.filter((a) => a.designId !== 'nvl72-800g-compute-rack' && a.designId !== 'cdu-sidecar-110kw');
    expect(t0Racks.length).toBeGreaterThanOrEqual(2);
    const t0Design = designs(t0Racks[0].designId)!;
    const swPlacement = t0Design.placements.find((p) => lib.devices.get(p.deviceId)?.category === 'switch')!;
    const marked = toggleCrossRack(t0Design, [{ placementId: swPlacement.id, portRef: 'osfp/1', connector: 1 }], lib);
    expect(marked.error).toBeUndefined();
    const t0WithCross: RackDesign = { ...t0Design, crossRack: marked.crossRack };
    const crossDesigns: DesignLookup = (id) => (id === t0WithCross.id ? t0WithCross : designs(id));

    const xPlan = planCrossCables(
      lib,
      crossDesigns,
      fullLayout,
      [{ assignmentId: t0Racks[0].id, placementId: swPlacement.id, portRef: 'osfp/1', connector: 1 }],
      [{ assignmentId: t0Racks[1].id, placementId: swPlacement.id, portRef: 'osfp/1', connector: 1 }],
      'mpo8-smf',
    );
    expect(xPlan.error).toBeUndefined();
    const crossHall: DcLayout = {
      ...fullLayout,
      crossCables: xPlan.cables.map((c, i) => ({ id: `xc-${i + 1}`, ...c })),
    };

    const tCross0 = performance.now();
    const crossResult = traceTopology(lib, crossDesigns, crossHall, { assignmentId: t0Racks[0].id });
    expect(crossResult.links.some((l) => l.kind === 'cross')).toBe(true);
    expect(performance.now() - tCross0).toBeLessThan(500);

    const savedCrossTrace: TopoTrace = {
      id: 'trace-cross',
      name: `${t0Racks[0].label} → all`,
      layoutId: crossHall.id,
      a: { assignmentId: t0Racks[0].id },
      ...crossResult,
    };
    expect(reconcileTrace(lib, crossDesigns, crossHall, savedCrossTrace)?.links.some((l) => l.kind === 'cross')).toBe(true);

    // Stripping crossRack marks via a new DesignLookup on the exact same `crossHall` reference drops the cross-rack link immediately.
    const afterUnmark = reconcileTrace(lib, designs, crossHall, savedCrossTrace);
    expect(afterUnmark?.links.some((l) => l.kind === 'cross') ?? false).toBe(false);
    const drawingAfterUnmark = traceDrawing(lib, designs, crossHall, savedCrossTrace, new Set(), false);
    expect(drawingAfterUnmark.nodes.some((n) => n.assignmentId === t0Racks[1].id)).toBe(false);
  }, 15_000);

  it('keeps LayoutModule interactive and skips redundant trace reconciliations across Trace, expand/collapse, drag, and mode/selection switches on 2,624 racks (64 SUs)', async () => {
    const { project, lib } = await loadRailProject();
    const baseTopo = project.topologies[0];
    const scaledSource = baseTopo.source
      .replace('count: 8192', 'count: 1024')
      .replace('count: 16384', 'count: 2048')
      .replace('count: 131072', 'count: 16384')
      .replaceAll('count: 512', 'count: 64');
    const virtual64 = parseVirtual(scaledSource);
    expect(virtual64.problems).toEqual([]);

    const commit64 = buildGeneratedLayoutCommit({
      topo: { ...baseTopo, source: scaledSource },
      virtual: virtual64,
      lib,
      rackDesigns: project.rackDesigns,
      existingLayouts: [],
      layoutName: 'rail-64su',
    });
    const layout64 = commit64.layout;
    expect(layout64.assignments).toHaveLength(2_624);

    const targetRack = layout64.assignments.find((a) => a.designId === 'nvl72-800g-compute-rack')!;
    const otherRack = layout64.assignments.find(
      (a) => a.designId === 'nvl72-800g-compute-rack' && a.id !== targetRack.id,
    )!;

    const { doc, container } = installFakeDom();
    const [{ createRoot }, { useAppStore }, { LayoutModule }] = await Promise.all([
      import('react-dom/client'),
      import('../../state/store'),
      import('../../features/layout/layout-module'),
    ]);
    resetAppStore = () => useAppStore.getState().setProject(emptyProject());

    useAppStore.getState().setProject({
      ...project,
      layouts: [layout64],
    });
    useAppStore.getState().setTab('layout');
    useAppStore.getState().select('layout', layout64.id);

    const root = createRoot(container as unknown as Element);
    unmountActiveRoot = () => root.unmount();

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const reconcileSpy = vi.spyOn(topoTraceMod, 'reconcileLayoutTraces');

    const clickBtn = (label: string) => {
      const btn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === label)[0];
      expect(btn, `Expected button "${label}"`).toBeDefined();
      expect(btn.disabled).toBe(false);
      btn.dispatch('click');
    };

    const c01 = layout64.colos[0]!;
    const c01Plan = computeFloorPlan(c01);
    const selectRackTile = (rackLabel: string) => {
      const rack = layout64.assignments.find((a) => a.label === rackLabel);
      expect(rack, `Expected rack "${rackLabel}"`).toBeDefined();
      const row = c01.rows.find((r) => r.id === rack!.rowId)!;
      const rowRect = c01Plan.rects.get(row.id)!;
      const hitRect = container.queryAll((el) => el.getAttribute('data-row-hit') === row.id)[0];
      expect(hitRect, `Expected row hit area "${row.id}"`).toBeDefined();
      const svg = hitRect.closest('svg')!;
      const { clientX, clientY } = planPointToClient(
        svg as unknown as SVGSVGElement,
        rowRect.x + rowRect.widthMm / 2,
        rowRect.y + (rack!.startTile + 0.5) * row.tileWidthMm,
      );
      act(() => {
        hitRect.dispatch('pointerdown', { button: 0, clientX, clientY });
      });
      act(() => {
        svg.dispatch('pointerup', { button: 0, clientX, clientY });
      });
    };

    try {
      act(() => {
        root.render(<LayoutModule />);
      });

      const reconcilesAfterMount = reconcileSpy.mock.calls.length;
      expect(reconcilesAfterMount).toBe(1);

      // 1. Switch to Tracing, select target compute rack, Set A, and run ⌖ Trace.
      act(() => {
        clickBtn('Tracing');
      });
      expect(reconcileSpy).toHaveBeenCalledTimes(reconcilesAfterMount);

      selectRackTile(targetRack.label);
      act(() => {
        clickBtn(`Set A = ${targetRack.label}`);
      });
      expect(reconcileSpy).toHaveBeenCalledTimes(reconcilesAfterMount);

      const tClickTrace0 = performance.now();
      act(() => {
        clickBtn('⌖ Trace');
      });
      const clickTraceMs = performance.now() - tClickTrace0;
      expect(clickTraceMs).toBeLessThan(500);
      expect(useTraces.getState().traces).toHaveLength(1);
      expect(container.textContent).toContain('90 links traced.');
      expect(container.textContent).toContain(`${targetRack.label} → all · 33 devices`);

      const reconcilesAfterAdd = reconcileSpy.mock.calls.length;

      // 2. Click collapsed `▸` rack block header in TraceView to expand all 33 devices (previously 7,547 ms freeze).
      const findRackHeaderGroup = () =>
        container.queryAll(
          (el) =>
            el.tagName === 'g' &&
            el.style.getPropertyValue('cursor') === 'pointer' &&
            el.textContent.includes(targetRack.label),
        )[0];

      const collapsedHeader = findRackHeaderGroup();
      expect(collapsedHeader).toBeDefined();
      expect(collapsedHeader.textContent).toContain('▸ ');

      const tExpand0 = performance.now();
      act(() => {
        collapsedHeader.dispatch('pointerdown', { button: 0, clientX: 40, clientY: 40 });
        doc.defaultView.dispatch('pointerup', { button: 0, clientX: 40, clientY: 40 });
        collapsedHeader.dispatch('click', { button: 0, clientX: 40, clientY: 40 });
      });
      const expandMs = performance.now() - tExpand0;
      expect(expandMs).toBeLessThan(500);
      expect(findRackHeaderGroup().textContent).toContain('▾ ');
      expect(container.textContent).toContain('A · GPU01');
      expect(reconcileSpy).toHaveBeenCalledTimes(reconcilesAfterAdd);

      // 3. Drag the block across several pointermove steps -> commits offset without re-running reconcileLayoutTraces.
      const headerForDrag = findRackHeaderGroup();
      const tDrag0 = performance.now();
      act(() => {
        headerForDrag.dispatch('pointerdown', { button: 0, clientX: 50, clientY: 50 });
        doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: 80, clientY: 70 });
        doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: 110, clientY: 95 });
        doc.defaultView.dispatch('pointerup', { button: 0, clientX: 110, clientY: 95 });
      });
      expect(performance.now() - tDrag0).toBeLessThan(500);
      const activeTraceId = useTraces.getState().traces[0]!.id;
      expect(useTraces.getState().offsets[activeTraceId]?.[`${targetRack.id}@0`]).toEqual({ dx: 60, dy: 45 });
      expect(reconcileSpy).toHaveBeenCalledTimes(reconcilesAfterAdd);

      // 4. Close trace to return to floor plan, select racks, and switch Tracing -> Cabling -> Layout -> Tracing:
      //    reconcileLayoutTraces stays memoized (0 extra calls while trace exists in sidebar).
      const traceItem = container.queryAll((el) => el.classList.contains('palette-item'))[0];
      expect(traceItem).toBeDefined();
      act(() => {
        traceItem.dispatch('click');
      });
      expect(useTraces.getState().openId).toBeUndefined();

      const tSwitch0 = performance.now();
      selectRackTile(otherRack.label);
      act(() => {
        clickBtn('Cabling');
      });
      act(() => {
        clickBtn('Layout');
      });
      act(() => {
        clickBtn('Tracing');
      });
      expect(performance.now() - tSwitch0).toBeLessThan(1000);
      expect(reconcileSpy).toHaveBeenCalledTimes(reconcilesAfterAdd);
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      reconcileSpy.mockRestore();
      errSpy.mockRestore();
    }
  }, 20_000);
});
