import { act } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { emptyProject } from '../project/types';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { newColo, newLayout, newRow } from '../layout/factory';
import { assignTiles } from '../layout/assign';
import { Library } from '../library/library';
import { TOPOLOGY_SCHEMA, type Topology } from '../topo/virtual';
import { SHIPPED_CATALOG } from './catalog-fixture';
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
  add(...tokens: string[]): void {
    const cur = new Set(this.tokens());
    for (const t of tokens) cur.add(t);
    this.owner.setAttribute('class', [...cur].join(' '));
  }
  remove(...tokens: string[]): void {
    const drop = new Set(tokens);
    this.owner.setAttribute(
      'class',
      this.tokens()
        .filter((t) => !drop.has(t))
        .join(' '),
    );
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
  dataset: Record<string, string> = {};
  classList = new FakeClassList(this);
  attrs = new Map<string, string>();
  disabled = false;
  checked = false;
  selected = false;
  defaultSelected = false;
  type = 'text';
  scrollTop = 0;
  selectionStart = 0;
  selectionEnd = 0;
  clientWidth = 900;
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
  get defaultValue(): string {
    return this._value;
  }
  set defaultValue(v: string) {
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
  closest(selector: string): FakeElement | null {
    const tags = selector
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
    for (let cur: FakeElement | null = this; cur; cur = cur.parentElement) {
      if (tags.includes(cur.tagName.toLowerCase())) return cur;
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
    'HTMLTextAreaElement',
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
  win.HTMLTextAreaElement = FakeElement;
  win.HTMLSelectElement = FakeElement;
  win.confirm = () => true;
  win.alert = () => {};
  win.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} });
  win.requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0);
  win.cancelAnimationFrame = (id: ReturnType<typeof setTimeout>) => clearTimeout(id);

  g.window = win;
  g.document = doc;
  g.localStorage = storage;
  g.HTMLElement = FakeElement;
  g.HTMLInputElement = FakeElement;
  g.HTMLTextAreaElement = FakeElement;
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

const FABRIC_YAML = [
  'topology: acme-fabric',
  'version: 1',
  '',
  'dc:',
  '  colo_rows: 1',
  '  colo_columns: 2',
  '  colo_power_kw: 35',
  '',
  'device_set_groups:',
  '  t0:',
  '    role: tor',
  '    count: 32',
  '    device_type: switch-64x800g-osfp',
  '    partitions:',
  '      - { key: su, count: 4 }',
  '    ports:',
  '      up: osfp{1-4}',
  '  t1:',
  '    role: spine',
  '    count: 8',
  '    device_type: switch-64x800g-osfp',
  '    partitions:',
  '      - { key: su, count: 4 }',
  '    ports:',
  '      down: osfp{1-16}',
  '',
  'topo:',
  '  - name: t0-t1',
  '    from: { group: t0, key: "${su}", ports: up }',
  '    to:   { group: t1, key: "${su}", ports: down }',
  '    pattern: { type: mesh, per_pair: 1 }',
  '',
].join('\n');

describe('DC Layout Undo / Redo after Topo Builder Generate Layout and Replace Layout', () => {
  it('undoes and redoes Generate Layout + YAML write-back as one atomic step via DC Layout Undo and Ctrl+Z / Ctrl+Y', async () => {
    const { win, container } = installFakeDom();
    const [{ createRoot }, { useAppStore }, { App }] = await Promise.all([
      import('react-dom/client'),
      import('../../state/store'),
      import('../../app/app'),
    ]);
    resetStoreFn = () => useAppStore.getState().setProject(emptyProject());

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const switchRack = {
        ...newDesign('acme-switch-rack', 'Acme Switch Rack', 'network-42ru-600', 'SW'),
        placements: [newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' })],
      };
      const topo: Topology = {
        schema: TOPOLOGY_SCHEMA,
        id: 'topology',
        name: 'New topology',
        source: FABRIC_YAML,
      };
      const savedBaseline = {
        ...emptyProject('Fabric Project'),
        rackDesigns: [switchRack],
        topologies: [topo],
      };
      useAppStore.getState().setProject(savedBaseline);
      useAppStore.getState().bindFile(undefined, useAppStore.getState().project);
      useAppStore.getState().select('topo', topo.id);
      useAppStore.getState().setTab('topo');

      activeRoot = createRoot(container as unknown as Element);
      await act(async () => {
        activeRoot!.render(<App />);
      });

      const findBtn = (label: string) =>
        container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === label)[0];
      const clickBtn = (label: string) => {
        const btn = findBtn(label);
        expect(btn).toBeDefined();
        expect(btn!.disabled).toBe(false);
        btn!.dispatch('click');
      };

      // Open Generate Layout modal in Topo Builder and click Generate (write-back checked by default)
      await act(async () => {
        clickBtn('Generate Layout');
      });
      const writeBackCb = container.querySelector('[aria-label="Write back device_labels"]');
      expect(writeBackCb?.checked).toBe(true);

      await act(async () => {
        clickBtn('Generate');
      });

      // Automatically switched to DC Layout with 40 racks across C01 and C02, Undo enabled, and YAML written back
      expect(useAppStore.getState().tab).toBe('layout');
      expect(useAppStore.getState().project.layouts).toHaveLength(1);
      expect(useAppStore.getState().project.layouts[0]!.assignments).toHaveLength(40);
      expect(useAppStore.getState().project.layouts[0]!.colos.map((c) => c.name)).toEqual(['C01', 'C02']);
      const generatedYaml = useAppStore.getState().project.topologies[0]!.source;
      expect(generatedYaml).toContain('colo_power_kw: 35');
      expect(generatedYaml).not.toContain('colos:');
      expect(generatedYaml).toContain('device_labels:');
      expect(generatedYaml).toContain('mapping:');
      expect(container.textContent).toContain('40 racks');
      expect(findBtn('Undo')?.disabled).toBe(false);

      // Single Undo click in DC Layout reverts BOTH the 40-rack layout AND the written-back YAML atomically
      await act(async () => {
        clickBtn('Undo');
      });

      expect(useAppStore.getState().project.layouts).toHaveLength(0);
      expect(useAppStore.getState().selected.layout).toBeUndefined();
      expect(useAppStore.getState().project.topologies[0]!.source).toBe(FABRIC_YAML);
      expect(useAppStore.getState().project).toBe(useAppStore.getState().savedProject);
      expect(container.textContent).toContain('Select or create a DC layout.');
      expect(container.textContent).not.toContain('40 racks');

      // Switching to Topo Builder shows the clean pre-generation YAML (no colos: 2, device_labels:, or mapping:)
      await act(async () => {
        clickBtn('Topo Builder');
      });
      const yamlEditor = container.querySelector('[aria-label="Topology source (YAML)"]');
      expect(yamlEditor?.value).toBe(FABRIC_YAML);

      // Switching back to DC Layout (EmptyCanvas) and pressing Ctrl+Y redoes Generate Layout + YAML write-back atomically
      await act(async () => {
        clickBtn('DC Layout');
      });
      expect(container.textContent).toContain('Select or create a DC layout.');
      await act(async () => {
        win.dispatch('keydown', { key: 'y', ctrlKey: true });
      });
      expect(useAppStore.getState().project.layouts).toHaveLength(1);
      expect(useAppStore.getState().selected.layout).toBe(useAppStore.getState().project.layouts[0]!.id);
      expect(useAppStore.getState().project.layouts[0]!.assignments).toHaveLength(40);
      expect(useAppStore.getState().project.topologies[0]!.source).toBe(generatedYaml);
      expect(container.textContent).toContain('40 racks');

      // Ctrl+Z undoes again and Ctrl+Shift+Z redoes again
      await act(async () => {
        win.dispatch('keydown', { key: 'z', ctrlKey: true });
      });
      expect(useAppStore.getState().project.layouts).toHaveLength(0);
      expect(useAppStore.getState().project.topologies[0]!.source).toBe(FABRIC_YAML);

      await act(async () => {
        win.dispatch('keydown', { key: 'Z', ctrlKey: true, shiftKey: true });
      });
      expect(useAppStore.getState().project.layouts).toHaveLength(1);
      expect(useAppStore.getState().project.topologies[0]!.source).toBe(generatedYaml);

      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });

  it('undoes Replace Layout, write-back-disabled generation, and multi-layout generation in a single step', async () => {
    const { win, container } = installFakeDom();
    const [{ createRoot }, { useAppStore }, { App }] = await Promise.all([
      import('react-dom/client'),
      import('../../state/store'),
      import('../../app/app'),
    ]);
    resetStoreFn = () => useAppStore.getState().setProject(emptyProject());

    const switchRack = {
      ...newDesign('acme-switch-rack', 'Acme Switch Rack', 'network-42ru-600', 'SW'),
      placements: [newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' })],
    };
    const lib = new Library(SHIPPED_CATALOG, emptyProject());
    const designs = (id: string) => (id === switchRack.id ? switchRack : undefined);

    // Pre-existing layout with the same name ("New topology") holding 2 hand-placed racks in 1 colo,
    // plus an unrelated sibling layout ("Existing East Hall")
    const otherLayout = newLayout('east-hall', 'Existing East Hall');
    let existingTarget = {
      ...newLayout('new-topology', 'New topology'),
      colos: [
        {
          ...newColo('colo-1', 'C01', 0, 0),
          rows: [{ ...newRow('r1', 'R01'), tileCount: 10 }],
          sequence: ['r1'],
        },
      ],
    };
    existingTarget = assignTiles(
      lib,
      designs,
      existingTarget,
      [
        { rowId: 'r1', tile: 0 },
        { rowId: 'r1', tile: 2 },
      ],
      switchRack.id,
    ).layout;

    const topo: Topology = {
      schema: TOPOLOGY_SCHEMA,
      id: 'topology',
      name: 'New topology',
      source: FABRIC_YAML,
    };

    useAppStore.getState().setProject({
      ...emptyProject('Replace Project'),
      rackDesigns: [switchRack],
      layouts: [otherLayout, existingTarget],
      topologies: [topo],
    });
    useAppStore.getState().select('topo', topo.id);
    useAppStore.getState().setTab('topo');

    activeRoot = createRoot(container as unknown as Element);
    await act(async () => {
      activeRoot!.render(<App />);
    });

    const findBtn = (label: string) =>
      container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === label)[0];
    const clickBtn = (label: string) => {
      const btn = findBtn(label);
      expect(btn).toBeDefined();
      expect(btn!.disabled).toBe(false);
      btn!.dispatch('click');
    };
    const setCheckbox = (ariaLabel: string, checked: boolean) => {
      const cb = container.querySelector(`[aria-label="${ariaLabel}"]`);
      expect(cb).not.toBeNull();
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'checked')?.set?.call(cb, checked);
      cb!.checked = checked;
      cb!.dispatch('click');
    };
    const setInput = (ariaLabel: string, value: string) => {
      const input = container.querySelector(`[aria-label="${ariaLabel}"]`);
      expect(input).not.toBeNull();
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')?.set?.call(input, value);
      input!.dispatch('input');
    };

    // 1. Replace Layout on "New topology" (2 racks -> 40 racks across 2 colos) + YAML write-back
    await act(async () => {
      clickBtn('Generate Layout');
    });
    await act(async () => {
      setCheckbox('Confirm overwrite existing layout', true);
    });
    await act(async () => {
      clickBtn('Replace Layout');
    });

    expect(useAppStore.getState().tab).toBe('layout');
    expect(useAppStore.getState().selected.layout).toBe('new-topology');
    expect(useAppStore.getState().project.layouts.find((l) => l.id === 'new-topology')!.assignments).toHaveLength(40);
    expect(useAppStore.getState().project.topologies[0]!.source).toContain('device_labels:');

    // Single Undo click restores the 2-rack 1-colo "New topology" layout AND pre-replacement YAML together
    await act(async () => {
      clickBtn('Undo');
    });
    const restored = useAppStore.getState().project.layouts.find((l) => l.id === 'new-topology')!;
    expect(restored.assignments).toHaveLength(2);
    expect(restored.colos).toHaveLength(1);
    expect(useAppStore.getState().selected.layout).toBe('new-topology');
    expect(useAppStore.getState().project.topologies[0]!.source).toBe(FABRIC_YAML);
    expect(container.textContent).toContain('2 racks');
    expect(findBtn('Undo')?.disabled).toBe(true);

    // 2. Generate a separate third layout ("West Pod") with writeBackDeviceLabels UNCHECKED -> single Undo removes it
    await act(async () => {
      clickBtn('Topo Builder');
    });
    await act(async () => {
      clickBtn('Generate Layout');
    });
    await act(async () => {
      setInput('Layout name', 'West Pod');
      setCheckbox('Write back device_labels', false);
    });
    await act(async () => {
      clickBtn('Generate');
    });

    expect(useAppStore.getState().project.layouts).toHaveLength(3);
    const westPodId = useAppStore.getState().selected.layout!;
    expect(useAppStore.getState().project.layouts.find((l) => l.id === westPodId)?.name).toBe('West Pod');
    expect(useAppStore.getState().project.topologies[0]!.source).toBe(FABRIC_YAML);

    // Single Undo click immediately removes "West Pod" (no extra no-op history step)
    await act(async () => {
      clickBtn('Undo');
    });
    expect(useAppStore.getState().project.layouts).toHaveLength(2);
    expect(useAppStore.getState().project.layouts.some((l) => l.id === westPodId)).toBe(false);
    expect(findBtn('Undo')?.disabled).toBe(true);

    // Ctrl+Y redoes creating "West Pod" and re-selects "West Pod" even when sibling layouts already exist
    await act(async () => {
      win.dispatch('keydown', { key: 'y', ctrlKey: true });
    });
    expect(useAppStore.getState().project.layouts).toHaveLength(3);
    expect(useAppStore.getState().selected.layout).toBe(westPodId);
  });
});
