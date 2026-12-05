import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { Library } from '../library/library';
import { emptyProject, type Project } from '../project/types';
import { TOPOLOGY_SCHEMA, parseVirtual } from '../topo/virtual';
import * as bomMod from '../topo/bom';
import * as diagramMod from '../topo/diagram';
import * as hardwareMod from '../topo/hardware';
import * as yamlMod from '../topo/yaml';
import { useAppStore } from '../../state/store';
import { usePreferences } from '../../state/preferences';
import {
  BOM_HEIGHT_DEFAULT,
  BOM_HEIGHT_MAX,
  BOM_HEIGHT_MIN,
  CODE_WIDTH_DEFAULT,
  CODE_WIDTH_MAX,
  CODE_WIDTH_MIN,
  TopoModule,
  clampBomHeight,
  clampCodeWidth,
} from '../../features/topo/topo-module';
import { TopoBomPane } from '../../features/topo/topo-bom';
import { TopoInspector } from '../../features/topo/topo-inspector';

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
  clientWidth = 960;
  clientHeight = 640;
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
    return { x: 0, y: 0, left: 0, top: 0, right: 960, bottom: 640, width: 960, height: 640, toJSON: () => ({}) };
  }

  dispatch(
    type: string,
    init: { button?: number; buttons?: number; detail?: number; pointerId?: number; clientX?: number; clientY?: number } = {},
  ): void {
    if (this.disabled) return;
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
  HTMLIFrameElement = FakeIFrameElement;
  defaultView: Record<string, unknown>;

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
      HTMLElement: FakeElement,
      SVGElement: FakeElement,
      Event: class {},
      ResizeObserver: class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
      requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(0), 0),
      cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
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

let activeRoot: Root | null = null;
const pendingRafs = new Set<ReturnType<typeof setTimeout>>();
const prevGlobals = new Map<string, unknown>();
const DOM_GLOBAL_KEYS = [
  'window',
  'document',
  'IS_REACT_ACT_ENVIRONMENT',
  'HTMLElement',
  'SVGElement',
  'HTMLIFrameElement',
  'ResizeObserver',
  'requestAnimationFrame',
  'cancelAnimationFrame',
] as const;

function installDom(): { doc: FakeDocument; container: FakeElement } {
  const g = globalThis as Record<string, unknown>;
  for (const k of DOM_GLOBAL_KEYS) {
    if (!prevGlobals.has(k)) prevGlobals.set(k, g[k]);
  }
  const doc = new FakeDocument();
  doc.defaultView.requestAnimationFrame = (cb: (t: number) => void) => {
    const id = setTimeout(() => {
      pendingRafs.delete(id);
      cb(0);
    }, 0);
    pendingRafs.add(id);
    return id;
  };
  doc.defaultView.cancelAnimationFrame = (id: ReturnType<typeof setTimeout>) => {
    pendingRafs.delete(id);
    clearTimeout(id);
  };
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  g.document = doc;
  g.window = doc.defaultView;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  g.HTMLElement = FakeElement;
  g.SVGElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.ResizeObserver = doc.defaultView.ResizeObserver;
  g.requestAnimationFrame = doc.defaultView.requestAnimationFrame;
  g.cancelAnimationFrame = doc.defaultView.cancelAnimationFrame;
  return { doc, container };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const id of pendingRafs) clearTimeout(id);
  pendingRafs.clear();
  if (activeRoot) {
    act(() => {
      activeRoot?.unmount();
    });
    activeRoot = null;
  }
  for (const id of pendingRafs) clearTimeout(id);
  pendingRafs.clear();
  const g = globalThis as Record<string, unknown>;
  for (const [k, v] of prevGlobals.entries()) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
  prevGlobals.clear();
});

const MULTI_TIER_TOPO = `topology: clos-pod
device_set_groups:
  server:
    role: server
    count: 64
    partitions:
      - { key: pod, count: 4 }
      - { key: su, count: 4, per: [pod] }
    device_type: gpu-tray-1ru-lc-4x400g
    ports:
      nic: { ports: "fe1{a-d}", optic: qsfp112-400g-dr4 }
  t0:
    role: tor
    count: 64
    partitions:
      - { key: pod, count: 4 }
      - { key: su, count: 4, per: [pod] }
    device_type: switch-64x800g-osfp
    ports:
      down: { ports: "osfp1{a-d}", optic: osfp-800g-2xdr4-ihs }
      up:   { ports: "osfp2{a-d}", optic: osfp-800g-2xdr4-ihs }
  t1:
    role: leaf
    count: 16
    partitions:
      - { key: pod, count: 4 }
    device_type: switch-64x800g-osfp
    ports:
      down: { ports: "osfp{1-4}{a-d}", optic: osfp-800g-2xdr4-ihs }
      up:   { ports: "osfp{5-8}{a-d}", optic: osfp-800g-2xdr4-ihs }
  t2:
    role: spine
    count: 4
    device_type: switch-64x800g-osfp
    ports:
      down: { ports: "osfp{1-16}{a-d}", optic: osfp-800g-2xdr4-ihs }
topo:
  - name: server-t0
    from: { group: server, key: "\${pod}-\${su}", ports: nic }
    to:   { group: t0, key: "\${pod}-\${su}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo8-4x4-shuffle-smf
  - name: t0-t1
    from: { group: t0, key: "\${pod}", ports: up }
    to:   { group: t1, key: "\${pod}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo8-4x4-shuffle-smf
  - name: t1-t2
    from: { group: t1, ports: up }
    to:   { group: t2, ports: down }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo8-4x4-shuffle-smf
`;

describe('Topo Builder splitter resize isolation and compatibleLinkCables memoization', () => {
  it('clamps BOM height to [60, 1200] and Code width to [240, 1600]', () => {
    expect(clampBomHeight(BOM_HEIGHT_DEFAULT)).toBe(300);
    expect(clampBomHeight(10)).toBe(BOM_HEIGHT_MIN);
    expect(clampBomHeight(60)).toBe(60);
    expect(clampBomHeight(485.4)).toBe(485);
    expect(clampBomHeight(2400)).toBe(BOM_HEIGHT_MAX);

    expect(clampCodeWidth(CODE_WIDTH_DEFAULT)).toBe(560);
    expect(clampCodeWidth(80)).toBe(CODE_WIDTH_MIN);
    expect(clampCodeWidth(240)).toBe(240);
    expect(clampCodeWidth(720.6)).toBe(721);
    expect(clampCodeWidth(5000)).toBe(CODE_WIDTH_MAX);
  });

  it('updates BOM height and Code width (including clamping, sequential drags, and double-click reset) with 0 domain recomputations', () => {
    const prevState = useAppStore.getState();
    const prevCollapsed = usePreferences.getState().collapsed;

    const project: Project = {
      ...emptyProject(),
      builtinProfiles: {
        'gpu-tray-1ru-lc-4x400g': {
          defaultProfileId: 'default',
          breakoutProfiles: [
            { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
            { id: 'fe-4x100g', name: 'Frontend 4x100G', groupDefaults: { fe: { mode: '4x100G', reach: 'DR4' } }, overrides: {} },
          ],
        },
        'switch-64x800g-osfp': {
          defaultProfileId: 'default',
          breakoutProfiles: [
            { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
            { id: 'all-8x100g', name: 'All 8x100G', groupDefaults: { osfp: { mode: '8x100G', reach: '2xDR4+' } }, overrides: {} },
          ],
        },
      },
      topologies: [
        {
          schema: TOPOLOGY_SCHEMA,
          id: 'clos-pod',
          name: 'Clos Pod',
          source: MULTI_TIER_TOPO,
        },
      ],
    };

    try {
      usePreferences.setState({ collapsed: { ...prevCollapsed, topoCode: false } });
      useAppStore.setState({
        project,
        selected: { ...prevState.selected, topo: 'clos-pod' },
      });

      const compatSpy = vi.spyOn(hardwareMod, 'compatibleLinkCables');
      const bomSpy = vi.spyOn(bomMod, 'estimateTopoBom');
      const diagramSpy = vi.spyOn(diagramMod, 'layoutDiagram');
      const yamlSpy = vi.spyOn(yamlMod, 'parseYaml');

      const { doc, container } = installDom();
      activeRoot = createRoot(container as unknown as Element);

      act(() => {
        activeRoot!.render(<TopoModule />);
      });

      // Initial mount parses YAML in TopoModule/parseVirtual/TopoInspector (never in TopoBomPane because yamlValid is passed in).
      expect(bomSpy).toHaveBeenCalledTimes(1);
      expect(diagramSpy).toHaveBeenCalledTimes(1);
      expect(compatSpy).toHaveBeenCalledTimes(3);

      // Select link `server-t0` in the diagram so LinkPanel is also mounted in TopoInspector during splitter drags.
      const linkLabel = container.queryAll((el) => el.textContent === 'server-t0')[0];
      expect(linkLabel).toBeDefined();
      act(() => {
        linkLabel.dispatch('click');
      });

      const splitEl = container.queryAll((el) => el.classList.contains('topo-split'))[0];
      const bomSplitter = container.queryAll((el) => el.getAttribute('aria-label') === 'BOM height')[0];
      const codeSplitter = container.queryAll((el) => el.getAttribute('aria-label') === 'Code width')[0];
      expect(splitEl).toBeDefined();
      expect(bomSplitter).toBeDefined();
      expect(codeSplitter).toBeDefined();
      expect(splitEl.style.getPropertyValue('--topo-bom-h')).toBe('300px');
      expect(splitEl.style.getPropertyValue('--topo-code-w')).toBe('560px');

      // Clear spies after setup; all splitter resize & reset gestures must incur 0 domain recomputations.
      compatSpy.mockClear();
      bomSpy.mockClear();
      diagramSpy.mockClear();
      yamlSpy.mockClear();

      // 1. Multi-step BOM height drag (direction = -1: moving pointer up increases BOM height) + [60, 1200] clamping.
      act(() => {
        bomSplitter.dispatch('pointerdown', { button: 0, pointerId: 1, clientY: 600 });
        expect(doc.body.classList.contains('resizing-rows')).toBe(true);

        bomSplitter.dispatch('pointermove', { pointerId: 1, clientY: 540 });
        expect(splitEl.style.getPropertyValue('--topo-bom-h')).toBe('360px');

        bomSplitter.dispatch('pointermove', { pointerId: 1, clientY: 450 });
        expect(splitEl.style.getPropertyValue('--topo-bom-h')).toBe('450px');

        // Dragging past max clamps to 1200px.
        bomSplitter.dispatch('pointermove', { pointerId: 1, clientY: -2000 });
        expect(splitEl.style.getPropertyValue('--topo-bom-h')).toBe('1200px');

        // Dragging past min clamps to 60px.
        bomSplitter.dispatch('pointermove', { pointerId: 1, clientY: 2000 });
        expect(splitEl.style.getPropertyValue('--topo-bom-h')).toBe('60px');

        // Settle at 420px and release.
        bomSplitter.dispatch('pointermove', { pointerId: 1, clientY: 480 });
        bomSplitter.dispatch('pointerup', { pointerId: 1, clientY: 480 });
        expect(doc.body.classList.contains('resizing-rows')).toBe(false);
        expect(splitEl.style.getPropertyValue('--topo-bom-h')).toBe('420px');
      });

      // Sequential second drag starts from 420px, then double-click resets to 300px.
      act(() => {
        bomSplitter.dispatch('pointerdown', { button: 0, pointerId: 2, clientY: 500 });
        bomSplitter.dispatch('pointermove', { pointerId: 2, clientY: 470 });
        bomSplitter.dispatch('pointerup', { pointerId: 2, clientY: 470 });
        expect(splitEl.style.getPropertyValue('--topo-bom-h')).toBe('450px');

        bomSplitter.dispatch('dblclick');
        expect(splitEl.style.getPropertyValue('--topo-bom-h')).toBe('300px');
      });

      // 2. Multi-step Code width drag (direction = +1: moving pointer right increases Code width) + [240, 1600] clamping.
      act(() => {
        codeSplitter.dispatch('pointerdown', { button: 0, pointerId: 3, clientX: 560 });
        expect(doc.body.classList.contains('resizing')).toBe(true);

        codeSplitter.dispatch('pointermove', { pointerId: 3, clientX: 640 });
        expect(splitEl.style.getPropertyValue('--topo-code-w')).toBe('640px');

        // Dragging past min clamps to 240px.
        codeSplitter.dispatch('pointermove', { pointerId: 3, clientX: 50 });
        expect(splitEl.style.getPropertyValue('--topo-code-w')).toBe('240px');

        // Dragging past max clamps to 1600px.
        codeSplitter.dispatch('pointermove', { pointerId: 3, clientX: 2800 });
        expect(splitEl.style.getPropertyValue('--topo-code-w')).toBe('1600px');

        // Settle at 680px and release.
        codeSplitter.dispatch('pointermove', { pointerId: 3, clientX: 680 });
        codeSplitter.dispatch('pointerup', { pointerId: 3, clientX: 680 });
        expect(doc.body.classList.contains('resizing')).toBe(false);
        expect(splitEl.style.getPropertyValue('--topo-code-w')).toBe('680px');
      });

      // Sequential second drag starts from 680px, then double-click resets to 560px.
      act(() => {
        codeSplitter.dispatch('pointerdown', { button: 0, pointerId: 4, clientX: 680 });
        codeSplitter.dispatch('pointermove', { pointerId: 4, clientX: 720 });
        codeSplitter.dispatch('pointerup', { pointerId: 4, clientX: 720 });
        expect(splitEl.style.getPropertyValue('--topo-code-w')).toBe('720px');

        codeSplitter.dispatch('dblclick');
        expect(splitEl.style.getPropertyValue('--topo-code-w')).toBe('560px');
      });

      expect(compatSpy).toHaveBeenCalledTimes(0);
      expect(bomSpy).toHaveBeenCalledTimes(0);
      expect(diagramSpy).toHaveBeenCalledTimes(0);
      expect(yamlSpy).toHaveBeenCalledTimes(0);
    } finally {
      if (activeRoot) {
        act(() => {
          activeRoot?.unmount();
        });
        activeRoot = null;
      }
      usePreferences.setState({ collapsed: prevCollapsed });
      useAppStore.setState({ project: prevState.project, selected: prevState.selected });
    }
  });

  it('memoizes compatibleLinkCables in TopoBomPane (TopoConnectionsSection) and TopoInspector (LinkPanel) across unrelated re-renders', () => {
    const lib = new Library(
      BUILTIN_CATALOG_FOR_TESTS,
      emptyProject(),
      [],
      {},
      {
        'gpu-tray-1ru-lc-4x400g': {
          defaultProfileId: 'default',
          breakoutProfiles: [
            { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
            { id: 'fe-4x100g', name: 'Frontend 4x100G', groupDefaults: { fe: { mode: '4x100G', reach: 'DR4' } }, overrides: {} },
          ],
        },
        'switch-64x800g-osfp': {
          defaultProfileId: 'default',
          breakoutProfiles: [
            { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
            { id: 'all-8x100g', name: 'All 8x100G', groupDefaults: { osfp: { mode: '8x100G', reach: '2xDR4+' } }, overrides: {} },
          ],
        },
      },
    );
    const virtual = parseVirtual(MULTI_TIER_TOPO);
    const hw = hardwareMod.topoHardware(lib, virtual);

    const compatSpy = vi.spyOn(hardwareMod, 'compatibleLinkCables');
    const { container } = installDom();
    activeRoot = createRoot(container as unknown as Element);

    const renderBoth = (filename: string, yamlValid: boolean, height: number) => {
      act(() => {
        activeRoot!.render(
          <div>
            <TopoInspector
              lib={lib}
              source={MULTI_TIER_TOPO}
              virtual={virtual}
              hardware={hw}
              selection={{ kind: 'link', index: 0 }}
              onSelect={() => {}}
              onSource={() => {}}
            />
            <TopoBomPane
              lib={lib}
              topo={virtual}
              hardware={hw}
              yamlValid={yamlValid}
              settings={{}}
              onChange={() => {}}
              filename={filename}
              height={height}
            />
          </div>,
        );
      });
    };

    renderBoth('clos-pod', true, 300);
    // Initial render: 1 call in LinkPanel (index 0) + 3 calls in MemoTopoConnectionsSection (links 0, 1, 2) = 4 calls.
    expect(compatSpy).toHaveBeenCalledTimes(4);
    compatSpy.mockClear();

    // Re-rendering with updated height, filename, and yamlValid does NOT recompute compatibleLinkCables or parseYaml!
    const yamlSpy = vi.spyOn(yamlMod, 'parseYaml');
    renderBoth('clos-pod-renamed', false, 420);
    renderBoth('clos-pod-renamed', true, 520);
    expect(compatSpy).toHaveBeenCalledTimes(0);
    expect(yamlSpy).toHaveBeenCalledTimes(0);
  });
});
