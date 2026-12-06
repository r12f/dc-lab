import { act } from 'react';
import { emptyProjectWithTestDevices } from './catalog-fixture';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { exportSvg } from '../../io/export-svg';
import { toggleCrossRack } from '../design/cross-rack';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { assignTiles } from '../layout/assign';
import { planCrossCables } from '../layout/cross-cables';
import { newLayout } from '../layout/factory';
import { computeFloorPlan } from '../layout/floor-plan';
import { addAisleAfter, addRowAfter, addTrayOver } from '../layout/insert';
import { computeDcMetrics } from '../layout/metrics';
import { Library } from '../library/library';
import { planPointToClient } from '../../features/layout/plan-point';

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
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  target: FakeNode;
  srcElement: FakeNode;
  currentTarget: FakeNode | null;
  nativeEvent?: FakeDomEvent;
  preventDefault(): void;
  stopPropagation(): void;
}

type Listener = (ev: FakeDomEvent) => void;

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

class FakeNode {
  readonly nodeType: number;
  readonly nodeName: string;
  ownerDocument: FakeDocument;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  protected captureListeners = new Map<string, Set<Listener>>();
  protected bubbleListeners = new Map<string, Set<Listener>>();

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

  remove(): void {
    this.parentNode?.removeChild(this);
  }

  contains(other: FakeNode | null): boolean {
    for (let cur: FakeNode | null = other; cur; cur = cur.parentNode) {
      if (cur === this) return true;
    }
    return false;
  }

  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('');
  }

  set textContent(v: string) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (v) this.appendChild(new FakeText(String(v), this.ownerDocument));
  }

  addEventListener(type: string, fn: Listener, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const store = capture ? this.captureListeners : this.bubbleListeners;
    let set = store.get(type);
    if (!set) {
      set = new Set();
      store.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: Listener, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    (capture ? this.captureListeners : this.bubbleListeners).get(type)?.delete(fn);
  }

  dispatch(type: string, init: Partial<FakeDomEvent> = {}): FakeDomEvent {
    let stopped = false;
    let prevented = false;
    const bubbles = init.bubbles ?? true;
    const ev: FakeDomEvent = {
      type,
      bubbles,
      cancelable: true,
      get defaultPrevented() {
        return prevented;
      },
      button: init.button ?? 0,
      buttons: init.buttons ?? (type === 'pointerup' ? 0 : 1),
      detail: init.detail ?? 1,
      pointerId: init.pointerId ?? 1,
      clientX: init.clientX ?? 0,
      clientY: init.clientY ?? 0,
      ctrlKey: init.ctrlKey ?? false,
      metaKey: init.metaKey ?? false,
      shiftKey: init.shiftKey ?? false,
      altKey: init.altKey ?? false,
      target: this,
      srcElement: this,
      currentTarget: this,
      preventDefault() {
        prevented = true;
      },
      stopPropagation() {
        stopped = true;
      },
    };
    ev.nativeEvent = ev;

    const ancestors: FakeNode[] = [];
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
    for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) ancestors.push(cur);

    for (let i = ancestors.length - 1; i >= 0 && !stopped; i--) {
      const node = ancestors[i]!;
      ev.currentTarget = node;
      const set = node.captureListeners.get(type);
      if (set) {
        for (const fn of [...set]) fn(ev);
      }
    }
    const bubbleChain = bubbles ? ancestors : [this];
    for (let i = 0; i < bubbleChain.length && !stopped; i++) {
      const node = bubbleChain[i]!;
      ev.currentTarget = node;
      const set = node.bubbleListeners.get(type);
      if (set) {
        for (const fn of [...set]) fn(ev);
      }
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

function escapeXmlAttr(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeXmlText(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

class FakeElement extends FakeNode {
  readonly tagName: string;
  readonly isSvg: boolean;
  private _className = '';
  readonly classList = new FakeClassList();
  readonly style = new FakeStyle();
  readonly dataset: Record<string, string> = {};
  disabled = false;
  checked = false;
  selected = false;
  defaultSelected = false;
  type = 'text';
  href = '';
  download = '';
  scrollTop = 0;
  scrollLeft = 0;
  /** Fits a `2240 px` (`20 × 16 m` room + padding) colo floor plan to `fitZoom(820 - 32, 2240) === 0.35` (`35%`). */
  clientWidth = 820;
  clientHeight = 800;
  oninput: null = null;
  onchange: null = null;
  private _value = '';
  private attrs = new Map<string, string>();
  private capturedPointers = new Set<number>();

  constructor(tag: string, ownerDocument: FakeDocument, isSvg = false) {
    const normalized = isSvg ? tag : tag.toUpperCase();
    super(1, normalized, ownerDocument);
    this.tagName = normalized;
    this.isSvg = isSvg;
  }

  get value(): string {
    if (this.tagName === 'SELECT') {
      return this.options.find((o) => o.selected)?.getAttribute('value') ?? '';
    }
    return this._value;
  }

  set value(v: string) {
    this._value = String(v);
  }

  get defaultValue(): string {
    return this._value;
  }

  set defaultValue(v: string) {
    this._value = String(v);
  }

  get options(): FakeElement[] {
    return this.childNodes.filter((c): c is FakeElement => c instanceof FakeElement && c.tagName === 'OPTION');
  }

  get attributes(): Array<{ name: string; value: string }> {
    return [...this.attrs.entries()].map(([name, value]) => ({ name, value }));
  }

  getAttributeNames(): string[] {
    return [...this.attrs.keys()];
  }

  get viewBox(): { baseVal: { x: number; y: number; width: number; height: number } } {
    const raw = this.attrs.get('viewBox') ?? '0 0 0 0';
    const [x = 0, y = 0, width = 0, height = 0] = raw.trim().split(/\s+/).map(Number);
    return { baseVal: { x, y, width, height } };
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
    } else if (name === 'value' && this.tagName === 'OPTION') {
      this._value = str;
    }
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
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

  click(): void {
    this.dispatch('click');
  }

  cloneNode(deep = false): FakeElement {
    const copy = new FakeElement(this.tagName, this.ownerDocument, this.isSvg);
    for (const [k, v] of this.attrs.entries()) copy.setAttribute(k, v);
    if (deep) {
      for (const child of this.childNodes) {
        if (child instanceof FakeElement) copy.appendChild(child.cloneNode(true));
        else if (child instanceof FakeText) copy.appendChild(new FakeText(child.nodeValue, this.ownerDocument));
      }
    }
    return copy;
  }

  serializeXml(): string {
    const attrs = [...this.attrs.entries()].map(([k, v]) => ` ${k}="${escapeXmlAttr(v)}"`).join('');
    if (!this.childNodes.length) return `<${this.tagName}${attrs}/>`;
    const inner = this.childNodes
      .map((c) => (c instanceof FakeElement ? c.serializeXml() : c instanceof FakeText ? escapeXmlText(c.nodeValue) : ''))
      .join('');
    return `<${this.tagName}${attrs}>${inner}</${this.tagName}>`;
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
    return { x: 0, y: 0, left: 0, top: 0, right: 820, bottom: 800, width: 820, height: 800, toJSON: () => ({}) };
  }

  getScreenCTM() {
    return null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const attrEq = /^\[([\w-]+)="([^"]*)"\]$/.exec(selector);
    if (attrEq) {
      return this.queryAll((el) => el.getAttribute(attrEq[1]!) === attrEq[2]!);
    }
    const attrMatch = /^\[([\w-]+)\]$/.exec(selector);
    if (attrMatch) {
      return this.queryAll((el) => el.getAttribute(attrMatch[1]!) !== null);
    }
    const tag = selector.toLowerCase();
    return this.queryAll((el) => el.tagName.toLowerCase() === tag);
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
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
  body: FakeElement;
  documentElement: FakeElement;
  activeElement: FakeElement | null = null;
  oninput: null = null;
  HTMLIFrameElement = FakeIFrameElement;
  HTMLTextAreaElement = FakeElement;
  defaultView: {
    document: FakeDocument;
    HTMLIFrameElement: typeof FakeIFrameElement;
    HTMLTextAreaElement: typeof FakeElement;
    Event: new () => object;
    addEventListener: FakeDocument['addEventListener'];
    removeEventListener: FakeDocument['removeEventListener'];
    dispatch: FakeDocument['dispatch'];
  };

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
      HTMLTextAreaElement: FakeElement,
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

const THEME_VARS: Record<string, string> = {
  '--canvas-paper': '#ffffff',
  '--canvas-ink': '#111827',
  '--canvas-ink-muted': '#6b7280',
  '--canvas-frame': '#e5e7eb',
  '--canvas-frame-text': '#1f2937',
  '--canvas-slot': '#f9fafb',
  '--canvas-selection': '#2563eb',
  '--general-accent': '#2563eb',
  '--status-danger': '#dc2626',
  '--lay-rack-it0': '#a9c8ff',
  '--lay-rack-it0-line': '#5b8ef0',
  '--lay-rack-it0-text': '#14275e',
  '--lay-trace0': '#26c49b',
};

function installFakeDom(): { doc: FakeDocument; container: FakeElement } {
  const g = globalThis as Record<string, unknown>;
  for (const k of [
    'window',
    'document',
    'localStorage',
    'confirm',
    'alert',
    'getComputedStyle',
    'XMLSerializer',
    'IS_REACT_ACT_ENVIRONMENT',
    'HTMLElement',
    'HTMLIFrameElement',
    'HTMLTextAreaElement',
  ]) {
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
  g.getComputedStyle = () => ({
    fontFamily: 'Inter, system-ui, -apple-system, "Segoe UI", sans-serif',
    getPropertyValue: (name: string) => THEME_VARS[name] ?? '#111827',
  });
  g.XMLSerializer = class {
    serializeToString(node: FakeElement): string {
      return node.serializeXml();
    }
  };
  g.HTMLElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.HTMLTextAreaElement = FakeElement;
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
  await new Promise((r) => setTimeout(r, 0));
  resetAppStore?.();
  resetAppStore = null;
  const g = globalThis as Record<string, unknown>;
  for (const [k, v] of savedGlobals.entries()) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
  savedGlobals.clear();
});

function extractTextNodes(svgXml: string): string[] {
  const out: string[] = [];
  const re = /<text\b[^>]*>([\s\S]*?)<\/text>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(svgXml)) !== null) {
    const cleaned = m[1]!
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>');
    out.push(cleaned);
  }
  return out;
}

function countRackGroups(svgXml: string): number {
  return (svgXml.match(/\bdata-rack-assignment="/g) ?? []).length;
}

describe('DC Layout Export SVG at low canvas zoom (<= 35%)', () => {
  it('exports a detached SVG using the attached reference SVG font-family, resolves CSS vars, and strips [data-export="skip"]', async () => {
    const { doc } = installFakeDom();
    const exportedBlobs: Blob[] = [];
    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      if (obj instanceof Blob) exportedBlobs.push(obj);
      return `blob:test-${exportedBlobs.length}`;
    });
    const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    try {
      const detachedSvg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
      detachedSvg.setAttribute('viewBox', '-1200 -1200 22400 18400');
      detachedSvg.setAttribute('width', '2240');
      detachedSvg.setAttribute('class', 'drawing');
      detachedSvg.setAttribute('style', 'zoom:0.35');

      const rect = doc.createElementNS('http://www.w3.org/2000/svg', 'rect');
      rect.setAttribute('x', '0');
      rect.setAttribute('y', '0');
      rect.setAttribute('width', '20000');
      rect.setAttribute('height', '16000');
      rect.setAttribute('fill', 'var(--canvas-slot)');
      detachedSvg.appendChild(rect);

      const skipHandle = doc.createElementNS('http://www.w3.org/2000/svg', 'rect');
      skipHandle.setAttribute('data-export', 'skip');
      const skipTitle = doc.createElementNS('http://www.w3.org/2000/svg', 'title');
      skipTitle.textContent = 'Drag';
      skipHandle.appendChild(skipTitle);
      detachedSvg.appendChild(skipHandle);

      const label = doc.createElementNS('http://www.w3.org/2000/svg', 'text');
      label.setAttribute('fill', 'var(--canvas-ink)');
      label.textContent = 'Row 1';
      detachedSvg.appendChild(label);

      const attachedRefSvg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
      exportSvg(detachedSvg as unknown as SVGSVGElement, 'colo-export', attachedRefSvg as unknown as SVGSVGElement);

      expect(exportedBlobs).toHaveLength(1);
      const out = await exportedBlobs[0]!.text();
      expect(out).toContain('xmlns="http://www.w3.org/2000/svg"');
      expect(out).toContain('width="2240"');
      expect(out).toContain('height="1840"');
      expect(out).toContain('viewBox="-1200 -1200 22400 18400"');
      expect(out).toContain('font-family="Inter, system-ui, -apple-system, &quot;Segoe UI&quot;, sans-serif"');
      expect(out).not.toContain('class="drawing"');
      expect(out).not.toContain('style="zoom:0.35"');
      expect(out).not.toContain('data-export="skip"');
      expect(out).not.toContain('<title>Drag</title>');
      expect(out).not.toContain('var(--');
      expect(out).toContain('fill="#f9fafb"');
      expect(out).toContain('fill="#111827"');
    } finally {
      createUrlSpy.mockRestore();
      revokeUrlSpy.mockRestore();
    }
  });

  it('exports full 100%-zoom rack labels, row metrics, and tile grids at 35%, 33%, and 25% zoom matching 50% and 100% zoom', async () => {
    const { container } = installFakeDom();
    const { createRoot } = await import('react-dom/client');
    const { useAppStore } = await import('../../state/store');
    const { useTraces } = await import('../../state/traces');
    const { LayoutModule } = await import('../../features/layout/layout-module');

    const prevProject = useAppStore.getState().project;
    const prevSelected = useAppStore.getState().selected;
    resetAppStore = () => {
      useTraces.getState().clear();
      useAppStore.getState().setProject(prevProject);
      if (prevSelected.layout) useAppStore.getState().select('layout', prevSelected.layout);
    };

    // Build `Acme Compute Rack` (`ACR`) with a cross-rack port so cross-rack traces & `[data-export="skip"]` hit lines are exercised too.
    const baseLib = new Library(BUILTIN_CATALOG, emptyProjectWithTestDevices());
    let acrDesign = {
      ...newDesign('acme-compute-rack', 'Acme Compute Rack', 'network-42ru-600'),
      abbr: 'ACR',
    };
    const torPlacement = newPlacement('tor-1', 'switch-32x100g-qsfp28', 'TOR-1', {
      kind: 'rack',
      position: 1,
      face: 'front',
    });
    acrDesign = { ...acrDesign, placements: [torPlacement] };
    const crossPortRef = 'qsfp28/1';
    const toggled = toggleCrossRack(acrDesign, [{ placementId: 'tor-1', portRef: crossPortRef }], baseLib);
    expect(toggled.error).toBeUndefined();
    acrDesign = { ...acrDesign, crossRack: toggled.crossRack };

    // Create default `New DC layout` (`20 × 16 m` `C01`), add `Row 1`, `cold aisle`, `Row 2`, an overhead tray, and 3 `ACR` racks on `Row 1`.
    let layout = newLayout('new-dc-layout', 'New DC layout');
    const r1Added = addRowAfter(layout, undefined, 'colo-1');
    layout = r1Added.layout;
    const aisleAdded = addAisleAfter(layout, r1Added.id, false, 'colo-1');
    layout = aisleAdded.layout;
    const r2Added = addRowAfter(layout, aisleAdded.id, 'colo-1');
    layout = r2Added.layout;
    layout = addTrayOver(layout, aisleAdded.id, 'colo-1').layout;

    const project = {
      ...emptyProjectWithTestDevices(),
      rackDesigns: [acrDesign],
    };
    const lib = new Library(BUILTIN_CATALOG, project);
    const designLookup = (id: string) => (id === acrDesign.id ? acrDesign : undefined);

    const assigned = assignTiles(
      lib,
      designLookup,
      layout,
      [
        { rowId: r1Added.id, tile: 0 },
        { rowId: r1Added.id, tile: 1 },
        { rowId: r1Added.id, tile: 2 },
      ],
      acrDesign.id,
    );
    layout = assigned.layout;

    // Connect rack 1 and rack 3 via a cross-rack AOC cable routed over the aisle tray.
    const plan = planCrossCables(
      lib,
      designLookup,
      layout,
      [{ assignmentId: assigned.ids[0]!, placementId: 'tor-1', portRef: crossPortRef, connector: 1 }],
      [{ assignmentId: assigned.ids[2]!, placementId: 'tor-1', portRef: crossPortRef, connector: 1 }],
      'aoc-100g',
    );
    expect(plan.error).toBeUndefined();
    layout = {
      ...layout,
      crossCables: plan.cables.map((c, idx) => ({ ...c, id: `cc-${idx + 1}` })),
    };

    useAppStore.getState().setProject({
      ...project,
      layouts: [layout],
    });
    useAppStore.getState().select('layout', layout.id);

    const exportedBlobs: Blob[] = [];
    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      if (obj instanceof Blob) exportedBlobs.push(obj);
      return `blob:mock-${exportedBlobs.length}`;
    });
    const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const root = createRoot(container as unknown as Element);
      unmountActiveRoot = async () => {
        await act(async () => {
          root.unmount();
        });
      };

      act(() => {
        root.render(<LayoutModule />);
      });

      const clickBtn = (label: string) => {
        const btn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === label)[0];
        expect(btn, `Expected button "${label}"`).toBeDefined();
        btn!.dispatch('click');
      };

      // Open `C01` in the sidebar tree -> `1440×900` pane (`clientWidth = 820`) auto-fits `2240 px` room to `35%` zoom!
      const c01Sub = container.queryAll(
        (el) => el.classList.contains('sidebar-subitem') && el.textContent.includes('C01'),
      )[0]!;
      expect(c01Sub).toBeDefined();
      act(() => {
        c01Sub.dispatch('click');
      });

      const zoomBtn = () => container.queryAll((el) => el.classList.contains('zoom-level'))[0]!;
      expect(zoomBtn().textContent).toBe('35%');

      // Live on-screen SVG stays in compact low-zoom LOD (`0` `[data-rack-assignment]` groups).
      const liveSvg = () => container.queryAll((el) => el.tagName === 'svg' && el.classList.contains('drawing'))[0]!;
      expect(liveSvg().queryAll((el) => el.getAttribute('data-rack-assignment') !== null)).toHaveLength(0);

      // 1. Export SVG at `35%` initial fit zoom.
      act(() => {
        clickBtn('Export SVG');
      });
      expect(exportedBlobs).toHaveLength(1);
      const svgAt35 = await exportedBlobs[0]!.text();

      expect(svgAt35).toContain('width="2240"');
      expect(svgAt35).toContain('height="1840"');
      expect(svgAt35).toContain('viewBox="-1200 -1200 22400 18400"');
      expect(svgAt35).toContain('xmlns="http://www.w3.org/2000/svg"');
      expect(svgAt35).toContain('font-family="Inter, system-ui, -apple-system, &quot;Segoe UI&quot;, sans-serif"');
      expect(svgAt35).not.toContain('data-export="skip"');
      expect(svgAt35).not.toContain('var(--');
      expect(countRackGroups(svgAt35)).toBe(3);

      const dcMetrics = computeDcMetrics(lib, designLookup, layout);
      const row1Metrics = dcMetrics.rows.find((r) => r.rowId === r1Added.id)!;
      const expectedRow1Kw = `${Math.round(row1Metrics.typicalW / 100) / 10}/400kW`;

      const textsAt35 = extractTextNodes(svgAt35);
      expect(textsAt35).toContain('Row 1');
      expect(textsAt35).toContain(expectedRow1Kw);
      expect(textsAt35).toContain('3/20 tiles');
      expect(textsAt35).toContain('Row 2');
      expect(textsAt35).toContain('0/400kW');
      expect(textsAt35).toContain('0/20 tiles');
      expect(textsAt35.filter((t) => t === 'ACR')).toHaveLength(3);
      expect(textsAt35).toContain('C01-Row1-01');
      expect(textsAt35).toContain('C01-Row1-02');
      expect(textsAt35).toContain('C01-Row1-03');
      // Unselected row tile grid `<path d="M...H...">` is present for both 20-tile rows.
      expect((svgAt35.match(/<path d="M\d+,\d+H\d+/g) ?? []).length).toBe(2);
      // Cross-rack trace group is exported without `[data-export="skip"]` hit polylines.
      expect(svgAt35).toContain('data-cross-traces=""');

      // 2. Zoom out to `33%` and `25%` and verify Export SVG stays identical to `35%`.
      const zoomOutBtn = container.queryAll((el) => el.getAttribute('aria-label') === 'Zoom out')[0]!;
      act(() => {
        zoomOutBtn.dispatch('click');
      });
      expect(zoomBtn().textContent).toBe('33%');
      act(() => {
        clickBtn('Export SVG');
      });
      const svgAt33 = await exportedBlobs[1]!.text();
      expect(svgAt33).toBe(svgAt35);

      act(() => {
        zoomOutBtn.dispatch('click');
      });
      expect(zoomBtn().textContent).toBe('25%');
      act(() => {
        clickBtn('Export SVG');
      });
      const svgAt25 = await exportedBlobs[2]!.text();
      expect(svgAt25).toBe(svgAt35);

      // 3. Zoom in to `50%` and `100%` (live DOM path) and verify exported rack groups, text nodes, and tile grids match 1:1.
      const zoomInBtn = container.queryAll((el) => el.getAttribute('aria-label') === 'Zoom in')[0]!;
      act(() => {
        zoomInBtn.dispatch('click');
      });
      act(() => {
        zoomInBtn.dispatch('click');
      });
      expect(zoomBtn().textContent).toBe('50%');
      expect(liveSvg().queryAll((el) => el.getAttribute('data-rack-assignment') !== null)).toHaveLength(3);

      act(() => {
        clickBtn('Export SVG');
      });
      const svgAt50 = await exportedBlobs[3]!.text();
      expect(countRackGroups(svgAt50)).toBe(3);
      expect(extractTextNodes(svgAt50)).toEqual(textsAt35);
      expect((svgAt50.match(/<path d="M\d+,\d+H\d+/g) ?? []).length).toBe(2);
      expect(svgAt35).toBe(svgAt50);

      act(() => {
        zoomBtn().dispatch('click');
      });
      expect(zoomBtn().textContent).toBe('100%');
      act(() => {
        clickBtn('Export SVG');
      });
      const svgAt100 = await exportedBlobs[4]!.text();
      expect(countRackGroups(svgAt100)).toBe(3);
      expect(extractTextNodes(svgAt100)).toEqual(textsAt35);
      expect(svgAt35).toBe(svgAt100);

      // 4. Rotate view 90° clockwise and zoom out to `25%`, switch to Cabling mode with A/B side badges, and export SVG.
      act(() => {
        clickBtn('⟳ 90°');
      });
      while (zoomBtn().textContent !== '25%') {
        act(() => {
          zoomOutBtn.dispatch('click');
        });
      }
      expect(zoomBtn().textContent).toBe('25%');

      act(() => {
        clickBtn('Cabling');
      });
      const coloPlan = computeFloorPlan(layout.colos[0]!);
      const r1Rect = coloPlan.rects.get(r1Added.id)!;
      const tile0Pt = planPointToClient(
        liveSvg() as unknown as SVGSVGElement,
        r1Rect.x + r1Rect.widthMm / 2,
        r1Rect.y + 300,
        90,
        layout.colos[0]!.room.widthMm,
        layout.colos[0]!.room.depthMm,
      );
      const r1Hit = liveSvg().querySelector(`[data-row-hit="${r1Added.id}"]`)!;
      act(() => {
        r1Hit.dispatch('pointerdown', { button: 0, ...tile0Pt });
        liveSvg().dispatch('pointerup', { button: 0, ...tile0Pt });
      });
      act(() => {
        clickBtn('Set A = C01-Row1-01');
      });

      act(() => {
        clickBtn('Export SVG');
      });
      const svgRotatedCabling = await exportedBlobs[5]!.text();
      expect(svgRotatedCabling).toContain('width="1840"');
      expect(svgRotatedCabling).toContain('height="2240"');
      expect(svgRotatedCabling).toContain('viewBox="-1200 -1200 18400 22400"');
      expect(countRackGroups(svgRotatedCabling)).toBe(3);
      const rotatedTexts = extractTextNodes(svgRotatedCabling);
      expect(rotatedTexts.filter((t) => t === 'ACR')).toHaveLength(3);
      expect(rotatedTexts).toContain('C01-Row1-01');
      expect(rotatedTexts).toContain('A');

      expect(errSpy).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      createUrlSpy.mockRestore();
      revokeUrlSpy.mockRestore();
      errSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });
});
