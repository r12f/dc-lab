import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import type { ItemVariant } from '../items/types';
import { synthesizeDcLayoutFromTopo } from '../layout/from-topo';
import { Library } from '../library/library';
import {
  loadProjectFolder,
  planFolderSave,
  PROJECT_FOLDER_ENTRY,
  PROJECT_FOLDER_SCHEMA,
  type ProjectDirectory,
} from '../project/folder';
import { parseOpenedFile, serializeProject } from '../project/serializer';
import { emptyProject, PROJECT_SCHEMA, type Project } from '../project/types';
import { estimateTopoBom, linkPickKey } from '../topo/bom';
import { buildGroupDevices, createGroupIdPreviewer, supportedIdVariables } from '../topo/devices';
import { setPhysicalTopoSections } from '../topo/edit';
import { hardwareProblems, topoHardware } from '../topo/hardware';
import { SAMPLE_TOPOLOGY } from '../topo/sample';
import {
  parseVirtual,
  setTopologyBom,
  setTopologyName,
  setTopologySchema,
  setTopologyView,
  TOPOLOGY_SCHEMA,
  topologyBom,
  topologyName,
  topologyView,
  type Topology,
} from '../topo/virtual';
import { SHIPPED_CATALOG } from './catalog-fixture';
import { loadExampleFolder, RAIL_EXAMPLE_FOLDER } from './example-project';

// --- Minimal MemoryDirectory for project@2 legacy folder migration tests -------------------------------------------

class MemoryDirectory implements ProjectDirectory {
  readonly name: string;
  private readonly files = new Map<string, string>();

  constructor(initial: Record<string, string>, name = 'test-project') {
    this.name = name;
    for (const [k, v] of Object.entries(initial)) {
      this.files.set(k, v);
    }
  }

  async list(): Promise<string[]> {
    return [...this.files.keys()].sort();
  }

  async read(path: string): Promise<{ text: string; lastModified: number }> {
    const v = this.files.get(path);
    if (v === undefined) throw new Error(`ENOENT: ${path}`);
    return { text: v, lastModified: 1 };
  }

  async write(path: string, text: string): Promise<void> {
    this.files.set(path, text);
  }
}

// --- Minimal interactive DOM harness (mirrors repo's existing TopoModule tests) ------------------------------------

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
  key?: string;
  target: FakeNode;
  srcElement: FakeNode;
  currentTarget: unknown;
  preventDefault(): void;
  stopPropagation(): void;
}

class FakeNode {
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  ownerDocument: FakeDocument;
  nodeType: number;

  constructor(doc: FakeDocument, nodeType: number) {
    this.ownerDocument = doc;
    this.nodeType = nodeType;
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }

  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null;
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

  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('');
  }

  set textContent(v: string) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (v) this.appendChild(new FakeText(this.ownerDocument, String(v)));
  }
}

class FakeText extends FakeNode {
  nodeValue: string;

  constructor(doc: FakeDocument, text: string) {
    super(doc, 3);
    this.nodeValue = text;
  }

  get data(): string {
    return this.nodeValue;
  }

  set data(v: string) {
    this.nodeValue = String(v);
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
  readonly nodeName: string;
  readonly namespaceURI: string;
  readonly attrs = new Map<string, string>();
  readonly style: Record<string, unknown> = {
    setProperty(k: string, v: string) {
      this[k] = v;
    },
    removeProperty(k: string) {
      delete this[k];
    },
  };
  readonly listeners = new Map<string, Set<(e: FakeDomEvent) => void>>();
  private _value = '';
  private _checked = false;
  disabled = false;
  selected = false;
  oninput: unknown = null;
  onchange: unknown = null;
  tabIndex = 0;

  get options(): FakeElement[] {
    return this.queryAll((el) => el.tagName === 'OPTION');
  }

  get type(): string {
    if (this.attrs.has('type')) return this.attrs.get('type')!;
    if (this.tagName === 'INPUT') return 'text';
    if (this.tagName === 'TEXTAREA') return 'textarea';
    if (this.tagName === 'SELECT') return 'select-one';
    return '';
  }

  set type(v: string) {
    this.attrs.set('type', String(v ?? ''));
  }

  constructor(doc: FakeDocument, tag: string, ns = 'http://www.w3.org/1999/xhtml') {
    super(doc, 1);
    this.namespaceURI = ns;
    const isSvg = ns === 'http://www.w3.org/2000/svg';
    this.tagName = isSvg ? tag : tag.toUpperCase();
    this.nodeName = this.tagName;
  }

  get value(): string {
    return this._value;
  }

  set value(v: string) {
    this._value = String(v ?? '');
    this.attrs.set('value', this._value);
  }

  get checked(): boolean {
    return this._checked;
  }

  set checked(v: boolean) {
    this._checked = Boolean(v);
  }

  get className(): string {
    return this.attrs.get('class') ?? '';
  }

  set className(v: string) {
    this.attrs.set('class', String(v ?? ''));
  }

  get classList() {
    const tokens = () => this.className.split(/\s+/).filter(Boolean);
    return {
      contains: (t: string) => tokens().includes(t),
      add: (t: string) => {
        const cur = tokens();
        if (!cur.includes(t)) this.className = [...cur, t].join(' ');
      },
      remove: (t: string) => {
        this.className = tokens()
          .filter((x) => x !== t)
          .join(' ');
      },
    };
  }

  setAttribute(name: string, val: string): void {
    const s = String(val);
    this.attrs.set(name, s);
    if (name === 'value') this._value = s;
    if (name === 'disabled') this.disabled = true;
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === 'disabled') this.disabled = false;
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  addEventListener(type: string, fn: (e: FakeDomEvent) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: (e: FakeDomEvent) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  focus(): void {
    this.ownerDocument.activeElement = this;
  }

  blur(): void {
    if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null;
  }

  closest(selector: string): FakeElement | null {
    const cls = selector.startsWith('.') ? selector.slice(1) : undefined;
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- iterative DOM ancestor cursor walk
    let cur: FakeNode | null = this;
    while (cur) {
      if (cur instanceof FakeElement) {
        if (cls && cur.classList.contains(cls)) return cur;
        if (!cls && cur.tagName.toLowerCase() === selector.toLowerCase()) return cur;
      }
      cur = cur.parentNode;
    }
    return null;
  }

  contains(other: FakeNode | null): boolean {
    let cur: FakeNode | null = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  getBoundingClientRect(): { left: number; top: number; right: number; bottom: number; width: number; height: number } {
    if (this.tagName === 'svg') {
      const vb = (this.getAttribute('viewBox') ?? '0 0 1000 1000').split(/\s+/).map(Number);
      const w = vb[2] || 1000;
      const h = vb[3] || 1000;
      return { left: 0, top: 0, right: w, bottom: h, width: w, height: h };
    }
    return { left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800 };
  }

  getScreenCTM() {
    return {
      inverse() {
        return { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
      },
    };
  }

  createSVGPoint() {
    const pt = {
      x: 0,
      y: 0,
      matrixTransform() {
        return { x: pt.x, y: pt.y };
      },
    };
    return pt;
  }

  setPointerCapture(): void {}
  hasPointerCapture(): boolean {
    return false;
  }
  releasePointerCapture(): void {}

  dispatch(type: string, init: Partial<FakeDomEvent> = {}): FakeDomEvent {
    let stopped = false;
    const ev: FakeDomEvent = {
      type,
      bubbles: init.bubbles ?? true,
      cancelable: true,
      defaultPrevented: false,
      button: init.button ?? 0,
      buttons: init.buttons ?? 0,
      detail: init.detail ?? 1,
      pointerId: init.pointerId ?? 1,
      clientX: init.clientX ?? 0,
      clientY: init.clientY ?? 0,
      key: init.key,
      target: this,
      srcElement: this,
      currentTarget: this,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        stopped = true;
      },
    };
    const path: FakeNode[] = [];
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- iterative DOM ancestor cursor walk
    let cur: FakeNode | null = this;
    while (cur) {
      path.push(cur);
      cur = cur.parentNode;
    }
    for (const node of path) {
      if (node instanceof FakeElement) {
        ev.currentTarget = node;
        for (const fn of [...(node.listeners.get(type) ?? [])]) fn(ev);
      }
      if (stopped || !ev.bubbles) break;
    }
    if (!stopped && ev.bubbles) {
      ev.currentTarget = this.ownerDocument;
      for (const fn of [...(this.ownerDocument.listeners.get(type) ?? [])]) fn(ev);
      ev.currentTarget = this.ownerDocument.defaultView;
      for (const fn of [...(this.ownerDocument.defaultView.listeners.get(type) ?? [])]) fn(ev);
    }
    return ev;
  }

  click(): void {
    this.dispatch('click', { bubbles: true });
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

class FakeIFrameElement extends FakeElement {}

class FakeWindow {
  readonly listeners = new Map<string, Set<(e: FakeDomEvent) => void>>();
  document!: FakeDocument;
  innerWidth = 1440;
  innerHeight = 900;
  HTMLElement = FakeElement;
  HTMLIFrameElement = FakeIFrameElement;
  SVGElement = FakeElement;
  Element = FakeElement;
  Node = FakeNode;

  addEventListener(type: string, fn: (e: FakeDomEvent) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: (e: FakeDomEvent) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  dispatch(type: string, init: Partial<FakeDomEvent> = {}): FakeDomEvent {
    const ev: FakeDomEvent = {
      type,
      bubbles: false,
      cancelable: true,
      defaultPrevented: false,
      button: init.button ?? 0,
      buttons: init.buttons ?? 0,
      detail: init.detail ?? 1,
      pointerId: init.pointerId ?? 1,
      clientX: init.clientX ?? 0,
      clientY: init.clientY ?? 0,
      key: init.key,
      target: this.document.body,
      srcElement: this.document.body,
      currentTarget: this,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {},
    };
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev);
    return ev;
  }

  getComputedStyle() {
    return { getPropertyValue: () => '' };
  }

  requestAnimationFrame(cb: (t: number) => void): number {
    cb(0);
    return 1;
  }

  cancelAnimationFrame(): void {}
}

class FakeDocument extends FakeNode {
  readonly defaultView: FakeWindow;
  readonly body: FakeElement;
  readonly documentElement: FakeElement;
  readonly listeners = new Map<string, Set<(e: FakeDomEvent) => void>>();
  activeElement: FakeElement | null = null;
  oninput: null = null;

  constructor() {
    super(undefined as unknown as FakeDocument, 9);
    (this as unknown as { ownerDocument: FakeDocument }).ownerDocument = this;
    this.defaultView = new FakeWindow();
    this.defaultView.document = this;
    this.documentElement = new FakeElement(this, 'html');
    this.body = new FakeElement(this, 'body');
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(this, tag);
  }

  createElementNS(ns: string, tag: string): FakeElement {
    return new FakeElement(this, tag, ns);
  }

  createTextNode(text: string): FakeText {
    return new FakeText(this, text);
  }

  addEventListener(type: string, fn: (e: FakeDomEvent) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: (e: FakeDomEvent) => void): void {
    this.listeners.get(type)?.delete(fn);
  }
}

const savedGlobals = new Map<string, unknown>();
let unmountActiveRoot: (() => void) | null = null;

function installFakeDom(): { doc: FakeDocument; container: FakeElement } {
  const doc = new FakeDocument();
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  const g = globalThis as Record<string, unknown>;
  const keys = [
    'window',
    'document',
    'HTMLElement',
    'HTMLIFrameElement',
    'SVGElement',
    'HTMLInputElement',
    'HTMLTextAreaElement',
    'HTMLSelectElement',
    'Element',
    'Node',
    'IS_REACT_ACT_ENVIRONMENT',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'getComputedStyle',
  ];
  for (const k of keys) {
    if (!savedGlobals.has(k)) savedGlobals.set(k, g[k]);
  }
  g.window = doc.defaultView;
  g.document = doc;
  g.HTMLElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.SVGElement = FakeElement;
  g.HTMLInputElement = FakeElement;
  g.HTMLTextAreaElement = FakeElement;
  g.HTMLSelectElement = FakeElement;
  g.Element = FakeElement;
  g.Node = FakeNode;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  g.requestAnimationFrame = (cb: (t: number) => void) => doc.defaultView.requestAnimationFrame(cb);
  g.cancelAnimationFrame = () => {};
  g.getComputedStyle = () => doc.defaultView.getComputedStyle();
  return { doc, container };
}

afterEach(async () => {
  if (unmountActiveRoot) {
    await act(async () => {
      unmountActiveRoot?.();
    });
    unmountActiveRoot = null;
  }
  const g = globalThis as Record<string, unknown>;
  for (const [k, v] of savedGlobals.entries()) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
  savedGlobals.clear();
});

const COMMENTED_BASE_YAML = [
  '# File header comment',
  'schema: dc-lab/topology@1 # schema comment',
  'name: Production Fabric # display name comment',
  '',
  '# Virtual tiers',
  'device_set_groups:',
  '  server:',
  '    role: server',
  '    count: 4',
  '    device_type: gpu-tray-1ru-lc-4x800g',
  '    id_format: "{dc.id}-{topology.id}-{group.id}-{device.index:2}"',
  '    ports:',
  '      nic: { ports: "be{1-2}{a-b}", optic: osfp-800g-2xdr4 }',
  '  t0:',
  '    role: tor',
  '    count: 2',
  '    device_type: switch-64x800g-osfp',
  '    ports:',
  '      down: { ports: "osfp{1-4}{a-b}", optic: osfp-800g-2xdr4-ihs }',
  '',
  'topo:',
  '  - name: server-t0 # keep inline link comment',
  '    from: { group: server, ports: nic }',
  '    to:   { group: t0, ports: down }',
  '    pattern: { type: mesh, per_pair: 1 }',
  '    cable: mpo12-smf',
  '',
].join('\n');

describe('Complete topology YAML source (schema, name, view, bom inside DSL)', () => {
  it('validates schema/name, rejects legacy topology/version keys, ignores view/bom, and defaults dc.id to topology id', () => {
    const withViewAndBom = setTopologyBom(
      setTopologyView(COMMENTED_BASE_YAML, {
        offsets: { server: { dx: 40, dy: -20 } },
        collapsed: ['t0'],
      }),
      {
        items: {
          'switch-64x800g-osfp': 'vendor-sw-1',
          [linkPickKey('server-t0')]: 'vendor-cable-1',
        },
      },
    );

    const baseV = parseVirtual(COMMENTED_BASE_YAML, 'prod-fabric-id');
    const enrichedV = parseVirtual(withViewAndBom, 'prod-fabric-id');

    expect(baseV.problems).toEqual([]);
    expect(enrichedV.problems).toEqual([]);
    expect(enrichedV).toEqual(baseV);
    expect(enrichedV.id).toBe('prod-fabric-id');
    expect(enrichedV.name).toBe('Production Fabric');

    // `dc.id` defaults to topology `id` (`prod-fabric-id`), NOT display `name` (`Production Fabric`).
    const serverGroup = enrichedV.groups.find((g) => g.name === 'server')!;
    const devices = buildGroupDevices(serverGroup, enrichedV);
    expect(devices.map((d) => d.id)).toEqual([
      'prod-fabric-id-prod-fabric-id-server-01',
      'prod-fabric-id-prod-fabric-id-server-02',
      'prod-fabric-id-prod-fabric-id-server-03',
      'prod-fabric-id-prod-fabric-id-server-04',
    ]);
    const hints = new Map(supportedIdVariables(serverGroup, enrichedV).map((h) => [h.token, h.example]));
    expect(hints.get('{dc.id}')).toBe('prod-fabric-id');
    expect(hints.get('{topology.id}')).toBe('prod-fabric-id');
    expect(createGroupIdPreviewer(serverGroup, enrichedV)(serverGroup.idFormat)).toEqual({
      first: 'prod-fabric-id-prod-fabric-id-server-01',
      last: 'prod-fabric-id-prod-fabric-id-server-04',
      count: 4,
    });

    // Wrong schema, non-scalar name, and legacy `topology:` / `version:` keys produce clear problems.
    const badSchema = parseVirtual(setTopologySchema(COMMENTED_BASE_YAML, 'dc-lab/topology@99'), 'x');
    expect(badSchema.problems.some((p) => p.message.includes('schema: expected "dc-lab/topology@1"'))).toBe(true);

    const badName = parseVirtual('schema: dc-lab/topology@1\nname: [a, b]\ndevice_set_groups: {}\n', 'x');
    expect(badName.problems.some((p) => p.message.includes('name: must be a string'))).toBe(true);

    const legacyRaw = parseVirtual('topology: old-id\nversion: 1\ndevice_set_groups: {}\n', 'x');
    expect(legacyRaw.problems.some((p) => p.message.includes('not topology, version'))).toBe(true);

    // Hardware & layout synthesis are completely unaffected by `view:` and `bom:`.
    const lib = new Library(SHIPPED_CATALOG, emptyProject());
    const baseHw = topoHardware(lib, baseV);
    const enrichedHw = topoHardware(lib, enrichedV);
    expect(hardwareProblems(lib, baseV, baseHw)).toEqual([]);
    expect(hardwareProblems(lib, enrichedV, enrichedHw)).toEqual([]);
    expect(synthesizeDcLayoutFromTopo({ topo: enrichedV, rackDesigns: [], lib }).warnings).toEqual(
      synthesizeDcLayoutFromTopo({ topo: baseV, rackDesigns: [], lib }).warnings,
    );
  });

  it('memoizes topologyName, topologyView, and topologyBom per source string and preserves every comment across lossless writes', () => {
    // 1. Tricky display names round-trip losslessly while preserving the inline comment on `name:`.
    const trickyNames = ['Core: East #1', 'true', '42', 'Pod "Alpha"', '', 'North Fabric'];
    let cur = COMMENTED_BASE_YAML;
    for (const candidate of trickyNames) {
      cur = setTopologyName(cur, candidate);
      expect(topologyName(cur)).toBe(candidate);
      expect(cur).toContain('# File header comment');
      expect(cur).toContain('# schema comment');
      expect(cur).toContain('# display name comment');
      expect(cur).toContain('# Virtual tiers');
      expect(cur).toContain('# keep inline link comment');
      expect(parseVirtual(cur, 'prod').problems).toEqual([]);
    }

    // 2. Writing and clearing `view:` and `bom:` preserves every byte outside their blocks.
    const withBom = setTopologyBom(COMMENTED_BASE_YAML, {
      items: {
        'switch-64x800g-osfp': 'acme-sw',
        [linkPickKey('server-t0')]: 'acme-cable',
      },
    });
    expect(topologyBom(withBom)).toEqual({
      items: {
        'switch-64x800g-osfp': 'acme-sw',
        [linkPickKey('server-t0')]: 'acme-cable',
      },
    });
    expect(setTopologyBom(withBom, undefined)).toBe(COMMENTED_BASE_YAML);

    // Inserting `view:` when `bom:` already exists places `view:` cleanly before `bom:` and leaves `bom:` untouched.
    const withBoth = setTopologyView(withBom, {
      offsets: { t0: { dx: 120, dy: 45 } },
      collapsed: ['server'],
    });
    expect(withBoth.indexOf('\nview:')).toBeLessThan(withBoth.indexOf('\nbom:'));
    expect(topologyView(withBoth)).toEqual({
      offsets: { t0: { dx: 120, dy: 45 } },
      collapsed: ['server'],
    });
    expect(topologyBom(withBoth)).toEqual(topologyBom(withBom));

    // Memoized readers return identical references on repeated reads of the same source string.
    expect(topologyView(withBoth)).toBe(topologyView(withBoth));
    expect(topologyBom(withBoth)).toBe(topologyBom(withBoth));

    // Removing `view:` restores `withBom` byte-for-byte; removing `bom:` restores `COMMENTED_BASE_YAML` byte-for-byte.
    expect(setTopologyView(withBoth, undefined)).toBe(withBom);
    expect(setTopologyBom(setTopologyView(withBoth, undefined), undefined)).toBe(COMMENTED_BASE_YAML);

    // `setPhysicalTopoSections` preserves trailing `view:` and `bom:` blocks at the bottom.
    const withPhysical = setPhysicalTopoSections(withBoth, {
      deviceLabels: [{ name: 'rack', values: [{ value: 'R01-01', match: { location: 'R01-01' } }] }],
      mapping: undefined,
    });
    expect(withPhysical.indexOf('device_labels:')).toBeGreaterThan(withPhysical.indexOf('topo:'));
    expect(withPhysical.indexOf('device_labels:')).toBeLessThan(withPhysical.indexOf('view:'));
    expect(topologyView(withPhysical)).toEqual(topologyView(withBoth));
    expect(topologyBom(withPhysical)).toEqual(topologyBom(withBoth));
  });

  it('migrates legacy project@1 and project@2 topologies losslessly into source and strips legacy object fields', async () => {
    const legacySource = [
      '# Top comment preserved',
      'topology: old-header-name # keep header comment',
      'version: 1 # keep version comment',
      '',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 2',
      '    ports:',
      '      nic: p{1-2}',
      '  t0:',
      '    role: tor',
      '    count: 1',
      '    ports:',
      '      down: p{1-2}',
      '',
      'topo:',
      '  - name: s-t',
      '    from: { group: server, ports: nic }',
      '    to:   { group: t0, ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
      '',
    ].join('\n');

    const legacyProject1 = {
      schema: PROJECT_SCHEMA,
      name: 'Legacy Single-File Project',
      topologies: [
        {
          schema: TOPOLOGY_SCHEMA,
          id: 'fabric-east',
          name: 'Display Name Wins',
          source: legacySource,
          view: {
            offsets: { server: { dx: 80, dy: 40 }, ghost_deleted: { dx: 10, dy: 10 } },
            collapsed: ['t0', 'ghost_deleted'],
          },
          bom: {
            devices: { server: 'old-dev' },
            optics: { 'server.nic': 'old-opt' },
            items: { 'switch-64x800g-osfp': 'acme-sw-v1' },
          },
        },
      ],
    };

    // 1. project@1 open via parseOpenedFile
    const opened = parseOpenedFile(JSON.stringify(legacyProject1));
    expect(opened.kind).toBe('project');
    const migrated1 = opened.project.topologies[0]!;
    expect(Object.keys(migrated1).sort()).toEqual(['id', 'source']);
    expect(migrated1.id).toBe('fabric-east');
    expect(topologyName(migrated1.source)).toBe('Display Name Wins');
    expect(topologyView(migrated1.source)).toEqual({
      offsets: { server: { dx: 80, dy: 40 } },
      collapsed: ['t0'],
    });
    expect(topologyBom(migrated1.source)).toEqual({
      items: { 'switch-64x800g-osfp': 'acme-sw-v1' },
    });
    // Comments preserved and legacy keys rewritten in place.
    expect(migrated1.source).toContain('# Top comment preserved');
    expect(migrated1.source).toContain('schema: dc-lab/topology@1 # keep version comment');
    expect(migrated1.source).toContain('name: Display Name Wins # keep header comment');
    expect(migrated1.source).not.toMatch(/^topology:/m);
    expect(migrated1.source).not.toMatch(/^version:/m);
    expect(parseVirtual(migrated1.source, migrated1.id).problems).toEqual([]);

    // Serialized project@1 Topology keeps only `{ id, source }`.
    const serialized1 = JSON.parse(serializeProject(opened.project));
    expect(Object.keys(serialized1.topologies[0]).sort()).toEqual(['id', 'source']);

    // 2. project@2 folder open via loadProjectFolder
    const legacyDir = new MemoryDirectory({
      [PROJECT_FOLDER_ENTRY]: JSON.stringify({
        schema: PROJECT_FOLDER_SCHEMA,
        name: 'Legacy Folder Project',
        topologies: [{ schema: TOPOLOGY_SCHEMA, path: 'topologies/*.json' }],
      }),
      'topologies/default.json': JSON.stringify([legacyProject1.topologies[0]]),
    });
    const loadedFolder = await loadProjectFolder(legacyDir);
    expect(loadedFolder.problems).toEqual([]);
    const migrated2 = loadedFolder.project.topologies[0]!;
    expect(Object.keys(migrated2).sort()).toEqual(['id', 'source']);
    expect(migrated2).toEqual(migrated1);

    // 3. Shipped rail-32plane-512su-8x100g example loads cleanly with 0 problems; saving migrates legacy per-design files cleanly.
    const rail = await loadExampleFolder(RAIL_EXAMPLE_FOLDER);
    expect(rail.problems).toEqual([]);
    const railTopo = rail.project.topologies[0]!;
    expect(Object.keys(railTopo).sort()).toEqual(['id', 'source']);
    const railPlan = planFolderSave(rail.folder, rail.project);
    expect(railPlan.deletes).toContain('topologies/default.json');
    expect(railPlan.writes.find((w) => w.path === 'topologies/rail-32plane-512su-8x100g.yaml')?.text).toBe(
      railTopo.source,
    );
    const railV = parseVirtual(railTopo.source, railTopo.id);
    expect(railV.problems).toEqual([]);
    expect(railV.id).toBe('rail-32plane-512su-8x100g');
    expect(railV.name).toBe('rail-32plane-512su-8x100g');
  });

  it('syncs Topology name, single-drop view: writes, Reset box positions, BOM picks, and variant rename/delete in TopoModule', async () => {
    const { doc, container } = installFakeDom();
    const { createRoot } = await import('react-dom/client');
    const { useAppStore } = await import('../../state/store');
    const { TopoModule } = await import('../../features/topo/topo-module');

    const prevState = useAppStore.getState();
    const prevProject = prevState.project;
    const prevSelected = prevState.selected;

    const acmeSwitch: ItemVariant = {
      id: 'acme-sw-64',
      name: 'Acme 64x800G Switch',
      target: 'device',
      itemId: 'switch-64x800g-osfp',
      vendor: 'Acme',
      model: 'SW-64',
      specs: { typicalW: 1900, maxW: 2400 },
      properties: {},
    };

    try {
      const initialProject: Project = {
        ...emptyProject('Topo Complete Source Test'),
        variants: [acmeSwitch],
        topologies: [
          {
            id: 'fabric-1',
            source: COMMENTED_BASE_YAML,
          },
        ],
      };
      useAppStore.getState().setProject(initialProject);
      useAppStore.getState().select('topo', 'fabric-1');

      const root = createRoot(container as unknown as Element);
      unmountActiveRoot = () => root.unmount();

      act(() => {
        root.render(<TopoModule />);
      });

      const valueSetter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!;
      const nameInput = () =>
        container.queryAll((el) => el.tagName === 'INPUT' && el.getAttribute('aria-label') === 'Topology name')[0]!;
      const yamlEditor = () =>
        container.queryAll(
          (el) => el.tagName === 'TEXTAREA' && el.getAttribute('aria-label') === 'Topology source (YAML)',
        )[0]!;

      // 1. Sidebar Topology name input updates `name:` in `source` losslessly.
      expect(nameInput().value).toBe('Production Fabric');
      act(() => {
        valueSetter.call(nameInput(), 'Renamed Fabric');
        nameInput().dispatch('input', { bubbles: true });
      });
      let curTopo = useAppStore.getState().project.topologies[0]!;
      expect(Object.keys(curTopo).sort()).toEqual(['id', 'source']);
      expect(topologyName(curTopo.source)).toBe('Renamed Fabric');
      expect(curTopo.source).toContain('name: Renamed Fabric # display name comment');
      expect(container.textContent).toContain('Renamed Fabric — virtual topology');

      // 2. Editing `name:` in the YAML editor updates the sidebar Topology name input.
      const yamlEdited = curTopo.source.replace('name: Renamed Fabric', 'name: Edited In YAML');
      act(() => {
        valueSetter.call(yamlEditor(), yamlEdited);
        yamlEditor().dispatch('input', { bubbles: true });
      });
      expect(nameInput().value).toBe('Edited In YAML');
      expect(container.textContent).toContain('Edited In YAML — virtual topology');

      // 3. Dragging a group fires multiple pointermoves with 0 source writes, then writes `view:` ONCE on pointerup.
      const findGroupBoxG = (groupName: string): FakeElement => {
        const drawing = container.queryAll((el) => el.tagName === 'svg' && el.classList.contains('drawing'))[0]!;
        return drawing.childNodes.find(
          (c): c is FakeElement =>
            c instanceof FakeElement &&
            c.tagName === 'g' &&
            Boolean(c.getAttribute('transform')) &&
            c.textContent.includes(`${groupName} ·`),
        )!;
      };
      const findDragRect = (boxG: FakeElement): FakeElement =>
        boxG.queryAll((el) => el.tagName === 'rect' && el.textContent.includes('Drag to move'))[0]!;

      let sourceWrites = 0;
      let prevSrc = useAppStore.getState().project.topologies[0]!.source;
      const unsub = useAppStore.subscribe((st) => {
        const nextSrc = st.project.topologies[0]?.source;
        if (nextSrc !== prevSrc) {
          sourceWrites += 1;
          prevSrc = nextSrc ?? '';
        }
      });

      const pastBeforeDrag = useAppStore.getState().past.length;
      const serverDragRect = findDragRect(findGroupBoxG('server'));
      act(() => {
        serverDragRect.dispatch('pointerdown', { button: 0, pointerId: 7, clientX: 100, clientY: 100 });
        doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 7, clientX: 140, clientY: 120 });
        doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 7, clientX: 180, clientY: 150 });
        doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 7, clientX: 220, clientY: 170 });
      });
      expect(sourceWrites).toBe(0);
      expect(useAppStore.getState().past.length).toBe(pastBeforeDrag);

      act(() => {
        doc.defaultView.dispatch('pointerup', { button: 0, pointerId: 7, clientX: 220, clientY: 170 });
      });
      unsub();

      expect(sourceWrites).toBe(1);
      expect(useAppStore.getState().past.length).toBe(pastBeforeDrag + 1);
      curTopo = useAppStore.getState().project.topologies[0]!;
      expect(topologyView(curTopo.source)).toEqual({
        offsets: { server: { dx: 120, dy: 70 } },
      });
      expect(curTopo.source).toContain('view:');
      expect(curTopo.source).toContain('# keep inline link comment');

      // 4. Reset box positions removes `view:` cleanly from `source`.
      const groupsBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('Groups ▾'))[0]!;
      act(() => {
        groupsBtn.click();
      });
      const resetBtn = container.queryAll(
        (el) => el.tagName === 'BUTTON' && el.textContent === 'Reset box positions',
      )[0]!;
      act(() => {
        resetBtn.click();
      });
      curTopo = useAppStore.getState().project.topologies[0]!;
      expect(topologyView(curTopo.source)).toBeUndefined();
      expect(curTopo.source).not.toContain('view:');

      // 5. Picking a BOM SKU writes `bom:` in `source`; renaming variant ID updates `bom:`; reverting to Generic removes `bom:`.
      const swSelect = container.queryAll(
        (el) => el.tagName === 'SELECT' && el.queryAll((o) => o.tagName === 'OPTION' && o.value === 'acme-sw-64').length > 0,
      )[0]!;
      act(() => {
        valueSetter.call(swSelect, 'acme-sw-64');
        swSelect.dispatch('change', { bubbles: true });
      });
      curTopo = useAppStore.getState().project.topologies[0]!;
      expect(topologyBom(curTopo.source)).toEqual({
        items: { 'switch-64x800g-osfp': 'acme-sw-64' },
      });
      expect(curTopo.source).toContain('bom:');
      expect(curTopo.source).toContain('# File header comment');

      // Renaming variant ID cascades inside `source`'s `bom:` block!
      act(() => {
        useAppStore.getState().renameItem('variants', 'acme-sw-64', 'acme-sw-64-v2');
      });
      curTopo = useAppStore.getState().project.topologies[0]!;
      expect(topologyBom(curTopo.source)).toEqual({
        items: { 'switch-64x800g-osfp': 'acme-sw-64-v2' },
      });

      const lib = new Library(SHIPPED_CATALOG, useAppStore.getState().project);
      const estimated = estimateTopoBom(
        lib,
        parseVirtual(curTopo.source, curTopo.id),
        topologyBom(curTopo.source) ?? {},
      );
      expect(estimated.lines.find((l) => l.itemTypeId === 'switch-64x800g-osfp')?.unitW).toBe(1900);

      // Reverting back to Generic removes `bom:` cleanly from `source`.
      const swSelectAfterRename = container.queryAll(
        (el) =>
          el.tagName === 'SELECT' &&
          el.queryAll((o) => o.tagName === 'OPTION' && o.value === 'acme-sw-64-v2').length > 0,
      )[0]!;
      act(() => {
        valueSetter.call(swSelectAfterRename, '');
        swSelectAfterRename.dispatch('change', { bubbles: true });
      });
      curTopo = useAppStore.getState().project.topologies[0]!;
      expect(topologyBom(curTopo.source)).toBeUndefined();
      expect(curTopo.source).not.toContain('bom:');
    } finally {
      if (unmountActiveRoot) {
        await act(async () => {
          unmountActiveRoot?.();
        });
        unmountActiveRoot = null;
      }
      useAppStore.setState({ project: prevProject, selected: prevSelected });
    }
  });
});

// Compile-time check that Topology has exact keys `{ id, source }` (no `name`, `schema`, `view`, `bom`).
const _assertExactTopologyShape: Topology = { id: 'x', source: SAMPLE_TOPOLOGY };
void _assertExactTopologyShape;
