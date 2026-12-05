import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { emptyProject, type Project } from '../project/types';
import { parseOpenedFile, serializeProject } from '../project/serializer';
import {
  DEFAULT_OPTIONS,
  normalizeTopology,
  parseTopoGroupNames,
  pruneDiagramView,
  reconcileDiagramOptions,
  reconcileDiagramView,
  shownNesting,
} from '../topo/diagram';
import { addGroup, deleteGroup, newGroupName, renameGroup } from '../topo/edit';
import { SAMPLE_TOPOLOGY } from '../topo/sample';
import { parseVirtual, setTopologyView, topologyView, type Topology } from '../topo/virtual';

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

  contains(other: unknown): boolean {
    let cur = other instanceof FakeNode ? other : null;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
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
  dataset: Record<string, string> = {};
  disabled = false;
  checked = false;
  defaultSelected = false;
  multiple = false;
  type = '';
  oninput: unknown = null;
  onchange: unknown = null;
  selectionStart: number | null = null;
  selectionEnd: number | null = null;
  scrollTop = 0;
  scrollLeft = 0;
  clientWidth = 1440;
  clientHeight = 900;
  private _selected = false;
  private _value = '';
  private _innerHtml = '';
  private attrs = new Map<string, string>();
  private capturedPointers = new Set<number>();

  constructor(tag: string, ownerDocument: FakeDocument, isSvg = false) {
    const normalized = isSvg ? tag : tag.toUpperCase();
    super(1, normalized, ownerDocument);
    this.tagName = normalized;
    if (this.tagName === 'INPUT') this.type = 'text';
  }

  get attributes(): { name: string; value: string }[] {
    return [...this.attrs.entries()].map(([name, value]) => ({ name, value }));
  }

  getAttributeNames(): string[] {
    return [...this.attrs.keys()];
  }

  get innerHTML(): string {
    return this._innerHtml;
  }

  set innerHTML(v: string) {
    this._innerHtml = String(v);
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
  }

  override get textContent(): string {
    if (this._innerHtml) {
      return this._innerHtml.replace(/<[^>]*>/g, '');
    }
    return super.textContent;
  }

  override set textContent(v: string) {
    this._innerHtml = '';
    super.textContent = v;
  }

  get options(): FakeElement[] {
    return this.childNodes.filter((c): c is FakeElement => c instanceof FakeElement && c.tagName === 'OPTION');
  }

  get selected(): boolean {
    return this._selected;
  }

  set selected(v: boolean) {
    const next = Boolean(v);
    if (
      next &&
      this.tagName === 'OPTION' &&
      this.parentNode instanceof FakeElement &&
      this.parentNode.tagName === 'SELECT' &&
      !this.parentNode.multiple
    ) {
      for (const opt of this.parentNode.options) {
        if (opt !== this) opt._selected = false;
      }
    }
    this._selected = next;
  }

  get value(): string {
    if (this.tagName === 'SELECT') {
      const sel = this.options.find((o) => o._selected) ?? this.options[0];
      return sel ? sel.value : '';
    }
    if (this.tagName === 'OPTION') {
      return this.attrs.get('value') ?? this.textContent;
    }
    return this._value;
  }

  set value(v: string) {
    const str = String(v);
    if (this.tagName === 'SELECT') {
      for (const opt of this.options) {
        opt._selected = opt.value === str;
      }
      return;
    }
    this._value = str;
  }

  get defaultValue(): string {
    return this._value;
  }

  set defaultValue(v: string) {
    this._value = String(v);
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

  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === 'class') {
      this._className = '';
      this.classList.syncFrom('');
    } else if (name === 'disabled') {
      this.disabled = false;
    }
  }

  matchesSelector(selector: string): boolean {
    return selector
      .split(',')
      .map((s) => s.trim())
      .some((part) => {
        if (!part) return false;
        if (part.startsWith('.')) return this.classList.contains(part.slice(1));
        return this.tagName.toLowerCase() === part.toLowerCase();
      });
  }

  closest(selector: string): FakeElement | null {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
    let cur: FakeNode | null = this;
    while (cur) {
      if (cur instanceof FakeElement && cur.matchesSelector(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  getScreenCTM(): null {
    return null;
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
    return { x: 0, y: 0, left: 0, top: 0, right: 1440, bottom: 900, width: 1440, height: 900, toJSON: () => ({}) };
  }

  focus(): void {
    this.ownerDocument.activeElement = this;
    this.dispatch('focus', { bubbles: false });
    this.dispatch('focusin', { bubbles: true });
  }

  blur(): void {
    if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null;
    this.dispatch('blur', { bubbles: false });
    this.dispatch('focusout', { bubbles: true });
  }

  click(): void {
    this.dispatch('click', { bubbles: true });
  }

  dispatch(
    type: string,
    init: {
      bubbles?: boolean;
      button?: number;
      buttons?: number;
      detail?: number;
      pointerId?: number;
      clientX?: number;
      clientY?: number;
      key?: string;
    } = {},
  ): void {
    if (this.disabled) return;
    const bubbles = init.bubbles ?? true;
    const chain: FakeNode[] = [];
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
    for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) {
      chain.push(cur);
    }
    let stopped = false;
    const ev: FakeDomEvent = {
      type,
      bubbles,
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
      currentTarget: null,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        stopped = true;
      },
    };
    for (let i = chain.length - 1; i >= 0 && !stopped; i -= 1) {
      ev.currentTarget = chain[i]!;
      chain[i]!.invokeListeners(type, true, ev);
    }
    if (bubbles) {
      for (let i = 0; i < chain.length && !stopped; i += 1) {
        ev.currentTarget = chain[i]!;
        chain[i]!.invokeListeners(type, false, ev);
      }
      if (!stopped) {
        ev.currentTarget = this.ownerDocument.defaultView;
        this.ownerDocument.dispatchWindowEvent(type, ev);
      }
    } else if (!stopped) {
      ev.currentTarget = this;
      this.invokeListeners(type, false, ev);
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

class FakeIFrameElement extends FakeElement {}

class FakeDocument extends FakeNode {
  body: FakeElement;
  documentElement: FakeElement;
  activeElement: FakeElement | null = null;
  oninput: null = null;
  HTMLIFrameElement = FakeIFrameElement;
  defaultView: Record<string, unknown> & {
    dispatch(type: string, init?: { clientX?: number; clientY?: number; button?: number; buttons?: number; key?: string }): void;
  };
  private windowListeners = new Map<string, Listener[]>();

  constructor() {
    super(9, '#document', null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.body);
    this.defaultView = {
      document: this,
      Element: FakeElement,
      HTMLIFrameElement: FakeIFrameElement,
      HTMLElement: FakeElement,
      HTMLInputElement: FakeElement,
      HTMLTextAreaElement: FakeElement,
      HTMLSelectElement: FakeElement,
      SVGElement: FakeElement,
      Event: class {},
      addEventListener: (type: string, fn: Listener) => {
        const list = this.windowListeners.get(type) ?? [];
        list.push(fn);
        this.windowListeners.set(type, list);
      },
      removeEventListener: (type: string, fn: Listener) => {
        const list = this.windowListeners.get(type);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      },
      dispatch: (
        type: string,
        init: { clientX?: number; clientY?: number; button?: number; buttons?: number; key?: string } = {},
      ) => {
        const ev: FakeDomEvent = {
          type,
          bubbles: true,
          cancelable: true,
          defaultPrevented: false,
          button: init.button ?? 0,
          buttons: init.buttons ?? 0,
          detail: 1,
          pointerId: 1,
          clientX: init.clientX ?? 0,
          clientY: init.clientY ?? 0,
          key: init.key,
          target: this.body,
          srcElement: this.body,
          currentTarget: this.defaultView,
          preventDefault() {
            this.defaultPrevented = true;
          },
          stopPropagation() {},
        };
        this.dispatchWindowEvent(type, ev);
      },
      ResizeObserver: class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
      requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(0), 0),
      cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    };
  }

  dispatchWindowEvent(type: string, ev: FakeDomEvent): void {
    const list = this.windowListeners.get(type);
    if (!list) return;
    for (const fn of [...list]) fn(ev);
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

const DOM_KEYS = [
  'window',
  'document',
  'localStorage',
  'confirm',
  'Element',
  'IS_REACT_ACT_ENVIRONMENT',
  'HTMLElement',
  'HTMLInputElement',
  'HTMLTextAreaElement',
  'HTMLSelectElement',
  'SVGElement',
  'HTMLIFrameElement',
  'ResizeObserver',
  'requestAnimationFrame',
  'cancelAnimationFrame',
] as const;

const prevGlobals = new Map<string, unknown>();
const pendingRafs = new Set<ReturnType<typeof setTimeout>>();
let unmountActiveRoot: (() => void) | null = null;

function installFakeDom(): { doc: FakeDocument; container: FakeElement } {
  const g = globalThis as Record<string, unknown>;
  for (const k of DOM_KEYS) {
    if (!prevGlobals.has(k)) prevGlobals.set(k, g[k]);
  }
  const storageMap = new Map<string, string>();
  g.localStorage = {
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
  g.confirm = () => true;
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
  g.Element = FakeElement;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  g.HTMLElement = FakeElement;
  g.HTMLInputElement = FakeElement;
  g.HTMLTextAreaElement = FakeElement;
  g.HTMLSelectElement = FakeElement;
  g.SVGElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.ResizeObserver = doc.defaultView.ResizeObserver;
  g.requestAnimationFrame = doc.defaultView.requestAnimationFrame;
  g.cancelAnimationFrame = doc.defaultView.cancelAnimationFrame;
  return { doc, container };
}

afterEach(async () => {
  for (const id of pendingRafs) clearTimeout(id);
  pendingRafs.clear();
  if (unmountActiveRoot) {
    await act(async () => {
      unmountActiveRoot?.();
    });
    unmountActiveRoot = null;
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (const id of pendingRafs) clearTimeout(id);
  pendingRafs.clear();
  const g = globalThis as Record<string, unknown>;
  for (const [k, v] of prevGlobals.entries()) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
  prevGlobals.clear();
});

describe('Topo Builder deleted group view and partition split cleanup', () => {
  it('prunes deleted group entries from DiagramView, DiagramOptions, and serialized project JSON while preserving valid state across typos', () => {
    const withGroup = addGroup(SAMPLE_TOPOLOGY, newGroupName(SAMPLE_TOPOLOGY), {
      role: 'device',
      count: 4,
      partitions: [{ key: 'pod', count: 2 }],
      ports: { p: 'p{1-4}' },
    });
    expect(parseTopoGroupNames(withGroup)).toEqual(['server', 't0', 't1', 't2', 'group']);

    const initialView = {
      collapsed: ['group'],
      offsets: { group: { dx: 224, dy: 134 } },
    };
    const initialOptions = {
      ...DEFAULT_OPTIONS,
      partition: { group: '', t0: 'su' },
    };

    // Deleting `group` removes its entries and collapses an empty view to `undefined`.
    const afterDelete = deleteGroup(withGroup, 'group');
    expect(reconcileDiagramView(initialView, afterDelete, undefined, withGroup)).toBeUndefined();
    expect(reconcileDiagramOptions(initialOptions, afterDelete, undefined, withGroup)).toEqual({
      ...DEFAULT_OPTIONS,
      partition: { t0: 'su' },
    });

    // Surviving moved/collapsed groups stay intact when a sibling group is deleted.
    const mixedView = {
      collapsed: ['t1', 'group'],
      offsets: { t2: { dx: 80, dy: -20 }, group: { dx: 224, dy: 134 } },
    };
    expect(reconcileDiagramView(mixedView, afterDelete, undefined, withGroup)).toEqual({
      collapsed: ['t1'],
      offsets: { t2: { dx: 80, dy: -20 } },
    });

    // Zero offsets and empty collapsed arrays normalize to `undefined`.
    expect(pruneDiagramView({ collapsed: [], offsets: { t0: { dx: 0, dy: 0 } } })).toBeUndefined();

    // Temporary YAML syntax errors and `device_set_group:` header typos preserve existing view and partition overrides.
    const brokenSyntax = `${withGroup}\n  bad_line_without_colon`;
    expect(parseTopoGroupNames(brokenSyntax, true)).toBeUndefined();
    expect(reconcileDiagramView(mixedView, brokenSyntax, undefined, withGroup)).toBe(mixedView);
    expect(reconcileDiagramOptions(initialOptions, brokenSyntax, undefined, withGroup)).toBe(initialOptions);

    const headerTypo = withGroup.replace('device_set_groups:', 'device_set_group:');
    expect(parseTopoGroupNames(headerTypo, true)).toBeUndefined();
    expect(reconcileDiagramView(mixedView, headerTypo, undefined, withGroup)).toBe(mixedView);
    expect(reconcileDiagramOptions(initialOptions, headerTypo, undefined, withGroup)).toBe(initialOptions);

    // Deleting the entire `device_set_groups:` block or clearing the editor prunes all group overrides.
    expect(reconcileDiagramView(mixedView, 'schema: dc-lab/topology@1\nname: example-backend\n', undefined, withGroup)).toBeUndefined();
    expect(reconcileDiagramView(mixedView, '', undefined, withGroup)).toBeUndefined();

    // Renaming an unmoved/expanded group (`t1` -> `group`) drops any stale `group` target entry instead of inheriting it.
    const renamedT1ToGroup = renameGroup(SAMPLE_TOPOLOGY, 't1', 'group');
    expect(reconcileDiagramView(initialView, renamedT1ToGroup, { from: 't1', to: 'group' }, SAMPLE_TOPOLOGY)).toBeUndefined();
    const reconciledOpts = reconcileDiagramOptions(
      initialOptions,
      renamedT1ToGroup,
      { from: 't1', to: 'group' },
      SAMPLE_TOPOLOGY,
    );
    expect(reconciledOpts.partition).toEqual({ t0: 'su' });
    const vRenamed = parseVirtual(renamedT1ToGroup);
    expect(shownNesting(vRenamed.groups.find((g) => g.name === 'group')!, reconciledOpts, vRenamed)).toBe('plane');

    // Opening or serializing a `.dclab.json` with orphaned `view:` keys heals it cleanly.
    const staleTopo: Topology = {
      id: 'topology',
      source: setTopologyView(SAMPLE_TOPOLOGY, initialView),
    };
    const normalizedTopo = normalizeTopology(staleTopo);
    expect(topologyView(normalizedTopo.source)).toBeUndefined();
    expect('view' in normalizedTopo).toBe(false);

    const rawSavedWithOrphan = JSON.stringify({
      ...emptyProject('Stale Topo Project'),
      topologies: [staleTopo],
    });
    const opened = parseOpenedFile(rawSavedWithOrphan);
    expect(topologyView(opened.project.topologies[0]!.source)).toBeUndefined();
    expect('view' in opened.project.topologies[0]!).toBe(false);
    expect(
      topologyView(JSON.parse(serializeProject({ ...emptyProject(), topologies: [staleTopo] })).topologies[0].source),
    ).toBeUndefined();
  });

  it('clears Reset box positions, saved view JSON, and partition overrides when deleting a moved/collapsed group in TopoModule, and spawns recreated group expanded at default position', async () => {
    const { doc, container } = installFakeDom();
    const { createRoot } = await import('react-dom/client');
    const { useAppStore } = await import('../../state/store');
    const { TopoModule } = await import('../../features/topo/topo-module');

    const prevState = useAppStore.getState();
    const prevProject = prevState.project;
    const prevSelected = prevState.selected;

    try {
      const initialProject: Project = {
        ...emptyProject(),
        topologies: [
          {
            id: 'topology',
            source: SAMPLE_TOPOLOGY,
          },
        ],
      };
      useAppStore.getState().setProject(initialProject);
      useAppStore.getState().select('topo', 'topology');

      const root = createRoot(container as unknown as Element);
      unmountActiveRoot = () => root.unmount();

      act(() => {
        root.render(<TopoModule />);
      });

      const findGroupBoxG = (groupName: string): FakeElement | undefined => {
        const drawing = container.queryAll((el) => el.tagName === 'svg' && el.classList.contains('drawing'))[0];
        if (!drawing) return undefined;
        return drawing.childNodes.find(
          (c): c is FakeElement =>
            c instanceof FakeElement &&
            c.tagName === 'g' &&
            c.childNodes.some((t) => t instanceof FakeElement && t.tagName === 'text' && t.textContent.startsWith(`${groupName} · `)),
        );
      };

      const toggleGroupsMenu = () => {
        const btn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Groups ▾')[0]!;
        expect(btn).toBeDefined();
        act(() => {
          btn.click();
        });
      };

      const addDeviceSetGroupViaToolbar = () => {
        const newBtn = container.queryAll(
          (el) => el.tagName === 'BUTTON' && el.getAttribute('title') === 'Add a device set group or a link',
        )[0]!;
        expect(newBtn).toBeDefined();
        act(() => {
          newBtn.click();
        });
        const addGroupItem = container.queryAll(
          (el) => el.getAttribute('role') === 'menuitem' && el.textContent.startsWith('Device set group'),
        )[0]!;
        expect(addGroupItem).toBeDefined();
        act(() => {
          addGroupItem.click();
        });
      };

      // Step 3: Click `+ New ▾` -> `Device set group` to add `group` (expanded `▾` at `translate(1131.5,933)`).
      addDeviceSetGroupViaToolbar();

      const groupBoxInitial = findGroupBoxG('group')!;
      expect(groupBoxInitial).toBeDefined();
      const defaultTransform = groupBoxInitial.getAttribute('transform');
      expect(defaultTransform).toBe('translate(1131.5,933)');
      expect(groupBoxInitial.textContent).toContain('▾');
      expect(groupBoxInitial.textContent).toContain('device 1 of 1');

      // Add a partition on `group` and override `Partition shown for group` in `Groups ▾` to `none` (`""`).
      const addPartBtn = container.queryAll(
        (el) => el.tagName === 'BUTTON' && el.getAttribute('aria-label') === 'Add partition',
      )[0]!;
      expect(addPartBtn).toBeDefined();
      act(() => {
        addPartBtn.click();
      });
      expect(findGroupBoxG('group')!.textContent).toContain('by part1 1 x 1');

      const valueSetter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!;
      toggleGroupsMenu();
      const groupSplitSelect = container.queryAll(
        (el) => el.tagName === 'SELECT' && el.getAttribute('aria-label') === 'Partition shown for group',
      )[0]!;
      expect(groupSplitSelect).toBeDefined();
      expect(groupSplitSelect.value).toBe('part1');
      act(() => {
        valueSetter.call(groupSplitSelect, '');
        groupSplitSelect.dispatch('change', { bubbles: true });
      });
      toggleGroupsMenu();
      expect(findGroupBoxG('group')!.textContent).toContain('by devices');

      // Step 4: Click `▾` on `group` to collapse it (`▸`), then drag `group`'s header by (+224, +134).
      const findCollapseToggle = (boxG: FakeElement): FakeElement =>
        boxG.childNodes.find(
          (c): c is FakeElement =>
            c instanceof FakeElement &&
            c.tagName === 'g' &&
            (c.textContent.includes('Collapse') || c.textContent.includes('Expand')),
        )!;
      const findDragRect = (boxG: FakeElement): FakeElement =>
        boxG.childNodes.find(
          (c): c is FakeElement => c instanceof FakeElement && c.tagName === 'rect' && c.textContent.includes('Drag to move'),
        )!;

      act(() => {
        findCollapseToggle(findGroupBoxG('group')!).click();
      });
      expect(findGroupBoxG('group')!.textContent).toContain('▸');

      act(() => {
        findDragRect(findGroupBoxG('group')!).dispatch('pointerdown', { button: 0, clientX: 100, clientY: 100 });
        doc.defaultView.dispatch('pointermove', { buttons: 1, clientX: 324, clientY: 234 });
        doc.defaultView.dispatch('pointerup', { button: 0, clientX: 324, clientY: 234 });
      });

      expect(topologyView(useAppStore.getState().project.topologies[0]!.source)).toEqual({
        collapsed: ['group'],
        offsets: { group: { dx: 224, dy: 134 } },
      });

      // Verify `Groups ▾` shows `Reset box positions` while `group` is collapsed and moved.
      toggleGroupsMenu();
      expect(
        container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Reset box positions'),
      ).toHaveLength(1);
      toggleGroupsMenu();

      // Step 5: Click `Delete` in `topo.left-bottom.group-general` to delete `group`.
      const deleteGroupBtn = container.queryAll(
        (el) => el.tagName === 'BUTTON' && el.getAttribute('title') === 'Delete group group',
      )[0]!;
      expect(deleteGroupBtn).toBeDefined();
      act(() => {
        deleteGroupBtn.click();
      });

      // Step 6: `view:` in `source` is cleared, `Groups ▾` hides `Reset box positions`, and saved JSON has no `view`.
      const afterDeleteTopo = useAppStore.getState().project.topologies[0]!;
      expect(topologyView(afterDeleteTopo.source)).toBeUndefined();
      expect('view' in afterDeleteTopo).toBe(false);

      const savedJson = JSON.parse(serializeProject(useAppStore.getState().project));
      expect(savedJson.topologies[0].view).toBeUndefined();

      toggleGroupsMenu();
      expect(
        container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Reset box positions'),
      ).toHaveLength(0);
      toggleGroupsMenu();

      // Verify single-step Undo restores both `group` and its moved/collapsed view, and Redo re-deletes and clears it.
      act(() => {
        useAppStore.getState().undo();
      });
      expect(topologyView(useAppStore.getState().project.topologies[0]!.source)).toEqual({
        collapsed: ['group'],
        offsets: { group: { dx: 224, dy: 134 } },
      });
      act(() => {
        useAppStore.getState().redo();
      });
      expect(topologyView(useAppStore.getState().project.topologies[0]!.source)).toBeUndefined();

      // Step 7: Click `+ New ▾` -> `Device set group` to create a fresh `group`.
      addDeviceSetGroupViaToolbar();

      const recreatedBox = findGroupBoxG('group')!;
      expect(recreatedBox).toBeDefined();
      expect(recreatedBox.getAttribute('transform')).toBe('translate(1131.5,933)');
      expect(recreatedBox.textContent).toContain('▾');
      expect(recreatedBox.textContent).toContain('device 1 of 1');
      expect(topologyView(useAppStore.getState().project.topologies[0]!.source)).toBeUndefined();

      // Adding a partition to the recreated `group` uses its automatic default split (`part1`), not stale `none`.
      const recreatedAddPartBtn = container.queryAll(
        (el) => el.tagName === 'BUTTON' && el.getAttribute('aria-label') === 'Add partition',
      )[0]!;
      act(() => {
        recreatedAddPartBtn.click();
      });
      expect(findGroupBoxG('group')!.textContent).toContain('by part1 1 x 1');

      // Also verify deleting `group` directly in `topo.right.yaml` (across an intermediate syntax error) prunes its view & split!
      toggleGroupsMenu();
      const recreatedSplitSelect = container.queryAll(
        (el) => el.tagName === 'SELECT' && el.getAttribute('aria-label') === 'Partition shown for group',
      )[0]!;
      expect(recreatedSplitSelect.value).toBe('part1');
      act(() => {
        valueSetter.call(recreatedSplitSelect, '');
        recreatedSplitSelect.dispatch('change', { bubbles: true });
      });
      toggleGroupsMenu();

      act(() => {
        findCollapseToggle(findGroupBoxG('group')!).click();
      });
      expect(topologyView(useAppStore.getState().project.topologies[0]!.source)).toEqual({ collapsed: ['group'] });

      const yamlTextarea = container.queryAll((el) => el.tagName === 'TEXTAREA')[0]!;
      expect(yamlTextarea).toBeDefined();
      const brokenWithView = setTopologyView(`${SAMPLE_TOPOLOGY}\n  broken_syntax`, { collapsed: ['group'] });
      act(() => {
        valueSetter.call(yamlTextarea, brokenWithView);
        yamlTextarea.dispatch('input', { bubbles: true });
      });
      // Mid-typing syntax error keeps view intact until YAML parses again.
      expect(topologyView(useAppStore.getState().project.topologies[0]!.source)).toEqual({ collapsed: ['group'] });

      const removedGroupWithView = setTopologyView(SAMPLE_TOPOLOGY, { collapsed: ['group'] });
      act(() => {
        valueSetter.call(yamlTextarea, removedGroupWithView);
        yamlTextarea.dispatch('input', { bubbles: true });
      });
      expect(topologyView(useAppStore.getState().project.topologies[0]!.source)).toBeUndefined();

      toggleGroupsMenu();
      expect(
        container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Reset box positions'),
      ).toHaveLength(0);
      toggleGroupsMenu();

      // Recreating `group` again after YAML deletion spawns expanded at `translate(1131.5,933)`.
      addDeviceSetGroupViaToolbar();
      const afterYamlBox = findGroupBoxG('group')!;
      expect(afterYamlBox.getAttribute('transform')).toBe('translate(1131.5,933)');
      expect(afterYamlBox.textContent).toContain('▾');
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
