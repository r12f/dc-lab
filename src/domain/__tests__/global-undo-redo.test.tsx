import { act } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { CATALOG_DEVICE_FIXTURES } from './catalog-fixture';
import { newDesign } from '../design/factory';
import type { Placement } from '../design/types';
import { emptyProject } from '../project/types';
import { useMaximize } from '../../state/maximize';
import { useTraces } from '../../state/traces';

class FakeIFrameElement {}

interface FakeDomEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented: boolean;
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  isComposing: boolean;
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
    return this.props.get(name) ?? '';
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
  private listeners = new Map<string, { fn: Listener; capture: boolean }[]>();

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

  set textContent(v: string) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = v ? [new FakeText(String(v), this.ownerDocument)] : [];
    for (const c of this.childNodes) c.parentNode = this;
  }

  contains(other: FakeNode | null): boolean {
    for (let cur: FakeNode | null = other; cur; cur = cur.parentNode) {
      if (cur === this) return true;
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

  addEventListener(type: string, fn: Listener, opts?: boolean | { capture?: boolean }): void {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const list = this.listeners.get(type) ?? [];
    if (!list.some((l) => l.fn === fn && l.capture === capture)) {
      list.push({ fn, capture });
    }
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, fn: Listener, opts?: boolean | { capture?: boolean }): void {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.findIndex((l) => l.fn === fn && l.capture === capture);
    if (idx >= 0) list.splice(idx, 1);
  }

  invokeListeners(type: string, capture: boolean, ev: FakeDomEvent): void {
    const list = [...(this.listeners.get(type) ?? [])];
    for (const entry of list) {
      if (entry.capture === capture) entry.fn(ev);
    }
  }

  dispatch(type: string, init: Partial<FakeDomEvent> = {}): FakeDomEvent {
    const chain: FakeNode[] = [];
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- walks parent chain from target
    for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) chain.push(cur);
    let stopped = false;
    const ev: FakeDomEvent = {
      type,
      bubbles: init.bubbles ?? true,
      cancelable: init.cancelable ?? true,
      defaultPrevented: false,
      key: init.key ?? '',
      ctrlKey: init.ctrlKey ?? false,
      metaKey: init.metaKey ?? false,
      altKey: init.altKey ?? false,
      shiftKey: init.shiftKey ?? false,
      isComposing: init.isComposing ?? false,
      target: this,
      srcElement: this,
      currentTarget: null,
      preventDefault() {
        if (this.cancelable) this.defaultPrevented = true;
      },
      stopPropagation() {
        stopped = true;
      },
    };
    const win = this.ownerDocument?.defaultView;
    if (win) {
      ev.currentTarget = win;
      win.invokeWindowListeners(type, true, ev);
    }
    for (let i = chain.length - 1; i >= 0 && !stopped; i -= 1) {
      ev.currentTarget = chain[i];
      chain[i].invokeListeners(type, true, ev);
    }
    if (ev.bubbles) {
      for (let i = 0; i < chain.length && !stopped; i += 1) {
        ev.currentTarget = chain[i];
        chain[i].invokeListeners(type, false, ev);
      }
      if (win && !stopped) {
        ev.currentTarget = win;
        win.invokeWindowListeners(type, false, ev);
      }
    }
    return ev;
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
  private _hidden = false;
  readonly classList = new FakeClassList();
  readonly style = new FakeStyle();
  readonly dataset: Record<string, string> = {};
  disabled = false;
  checked = false;
  selected = false;
  isContentEditable = false;
  value = '';
  type = '';
  clientWidth = 1200;
  private attrs = new Map<string, string>();

  constructor(tag: string, ownerDocument: FakeDocument, isSvg = false) {
    const normalized = isSvg ? tag : tag.toUpperCase();
    super(1, normalized, ownerDocument);
    this.tagName = normalized;
  }

  get hidden(): boolean {
    return this._hidden;
  }

  set hidden(v: boolean) {
    this._hidden = Boolean(v);
    if (this._hidden) this.attrs.set('hidden', '');
    else this.attrs.delete('hidden');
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

  focus(): void {
    const prev = this.ownerDocument.activeElement;
    if (prev && prev !== this) prev.dispatch('focusout', { bubbles: true });
    this.ownerDocument.activeElement = this;
    this.dispatch('focusin', { bubbles: true });
  }

  blur(): void {
    if (this.ownerDocument.activeElement === this) {
      this.dispatch('focusout', { bubbles: true });
      this.ownerDocument.activeElement = null;
    }
  }

  setAttribute(name: string, value: string): void {
    const str = String(value);
    this.attrs.set(name, str);
    if (name === 'class') {
      this._className = str;
      this.classList.syncFrom(str);
    } else if (name === 'disabled') {
      this.disabled = true;
    } else if (name === 'hidden') {
      this._hidden = true;
    } else if (name === 'type') {
      this.type = str;
    } else if (name === 'contenteditable') {
      this.isContentEditable = str === 'true' || str === '';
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
    } else if (name === 'hidden') {
      this._hidden = false;
    }
  }

  closest(selector: string): FakeElement | null {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- walks parent chain from element
    for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) {
      if (!(cur instanceof FakeElement)) continue;
      if (selector === '[hidden]' && cur.hidden) return cur;
      if (selector.startsWith('.') && cur.classList.contains(selector.slice(1))) return cur;
      if (cur.tagName === selector.toUpperCase()) return cur;
    }
    return null;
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

interface FakeWindow extends Record<string, unknown> {
  invokeWindowListeners(type: string, capture: boolean, ev: FakeDomEvent): void;
  dispatchKey(
    key: string,
    mods?: { ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; shiftKey?: boolean },
    target?: FakeNode,
  ): FakeDomEvent;
}

class FakeDocument extends FakeNode {
  readonly body: FakeElement;
  readonly documentElement: FakeElement;
  activeElement: FakeElement | null = null;
  oninput: unknown = null;
  readonly defaultView: FakeWindow;
  private winListeners = new Map<string, { fn: Listener; capture: boolean }[]>();

  constructor() {
    super(9, '#document', null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
    const winListeners = this.winListeners;
    this.defaultView = {
      document: this,
      HTMLElement: FakeElement,
      HTMLIFrameElement: FakeIFrameElement,
      getSelection: () => ({ anchorNode: null, anchorOffset: 0, focusNode: null, focusOffset: 0, rangeCount: 0 }),
      addEventListener: (type: string, fn: Listener, opts?: boolean | { capture?: boolean }) => {
        const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
        const list = winListeners.get(type) ?? [];
        if (!list.some((l) => l.fn === fn && l.capture === capture)) {
          list.push({ fn, capture });
        }
        winListeners.set(type, list);
      },
      removeEventListener: (type: string, fn: Listener, opts?: boolean | { capture?: boolean }) => {
        const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
        const list = winListeners.get(type);
        if (!list) return;
        const idx = list.findIndex((l) => l.fn === fn && l.capture === capture);
        if (idx >= 0) list.splice(idx, 1);
      },
      invokeWindowListeners: (type: string, capture: boolean, ev: FakeDomEvent) => {
        const list = [...(winListeners.get(type) ?? [])];
        for (const entry of list) {
          if (entry.capture === capture) entry.fn(ev);
        }
      },
      dispatchKey: (key: string, mods = {}, target?: FakeNode) => {
        const node = target ?? this.activeElement ?? this.body;
        return node.dispatch('keydown', {
          bubbles: true,
          cancelable: true,
          key,
          ctrlKey: mods.ctrlKey ?? false,
          metaKey: mods.metaKey ?? false,
          altKey: mods.altKey ?? false,
          shiftKey: mods.shiftKey ?? false,
        });
      },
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

let activeRoot: Root | null = null;
const savedGlobals = new Map<string, unknown>();
let resetStoreForCleanup: (() => void) | undefined;

function installEnv() {
  const g = globalThis as Record<string, unknown>;
  for (const k of [
    'window',
    'document',
    'localStorage',
    'indexedDB',
    'confirm',
    'alert',
    'IS_REACT_ACT_ENVIRONMENT',
    'HTMLElement',
    'HTMLIFrameElement',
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
  doc.defaultView.localStorage = storage;

  g.document = doc;
  g.window = doc.defaultView;
  g.localStorage = storage;
  delete g.indexedDB;
  g.confirm = () => true;
  g.alert = () => {};
  g.HTMLElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.IS_REACT_ACT_ENVIRONMENT = true;

  useMaximize.getState().setMaximized(false);
  useTraces.getState().clear();

  const container = doc.createElement('div');
  doc.body.appendChild(container);
  return { doc, win: doc.defaultView, container };
}

afterEach(() => {
  if (activeRoot) {
    act(() => {
      activeRoot?.unmount();
    });
    activeRoot = null;
  }
  useMaximize.getState().setMaximized(false);
  useTraces.getState().clear();
  resetStoreForCleanup?.();
  vi.restoreAllMocks();

  const g = globalThis as Record<string, unknown>;
  for (const [k, v] of savedGlobals.entries()) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
  savedGlobals.clear();
});

function clickButton(
  root: FakeElement,
  pred: (el: FakeElement) => boolean,
  description: string,
): FakeElement {
  const btn = root.queryAll((el) => el.tagName === 'BUTTON' && !el.closest('[hidden]') && pred(el))[0];
  expect(btn, `Expected visible button: ${description}`).toBeDefined();
  btn!.dispatch('click');
  return btn!;
}

function findVisibleUndoButton(root: FakeElement): FakeElement | undefined {
  return root.queryAll(
    (el) =>
      el.tagName === 'BUTTON' &&
      !el.closest('[hidden]') &&
      el.textContent.trim() === 'Undo' &&
      el.getAttribute('title') === 'Undo (Ctrl+Z)',
  )[0];
}

describe('Global Undo/Redo shortcuts and visible Undo controls across all editing modules', () => {
  it('undoes and redoes a Delete-removed device and its cables directly inside Rack Designer via Ctrl+Z, Ctrl+Shift+Z, Ctrl+Y, Cmd+Z, and the visible Undo button', async () => {
    const env = installEnv();
    const [{ createRoot }, { useAppStore }, { App }] = await Promise.all([
      import('react-dom/client'),
      import('../../state/store'),
      import('../../app/app'),
    ]);
    resetStoreForCleanup = () => {
      useAppStore.getState().setProject(emptyProject());
      useAppStore.getState().bindFile(undefined, useAppStore.getState().project, undefined, undefined);
      useAppStore.getState().setTab('devices');
    };

    const swDevice = CATALOG_DEVICE_FIXTURES.find((d) => d.id === 'switch-64x800g-osfp');
    expect(swDevice).toBeDefined();
    const swA: Placement = {
      id: 'p1',
      deviceId: swDevice!.id,
      label: 'T0-1',
      mount: { kind: 'rack', position: 10, face: 'front' },
      portSettings: {},
      groupSettings: {},
    };
    const swB: Placement = {
      id: 'p2',
      deviceId: swDevice!.id,
      label: 'T0-2',
      mount: { kind: 'rack', position: 20, face: 'front' },
      portSettings: {},
      groupSettings: {},
    };
    const design = {
      ...newDesign('t0-rack', 'T0 Rail-Leaf Rack', 'network-48ru-600', 'T0'),
      placements: [swA, swB],
      cables: [
        {
          id: 'c1',
          from: [{ placementId: 'p1', portRef: 'osfp/1', connector: 1 }],
          to: [{ placementId: 'p2', portRef: 'osfp/1', connector: 1 }],
          route: 'left' as const,
          mediaId: 'dac-800g-osfp',
          quantity: 1,
        },
      ],
    };
    const project = { ...emptyProject(), devices: [structuredClone(swDevice!)], rackDesigns: [design] };
    useAppStore.getState().setProject(project);
    useAppStore.getState().bindFile(undefined, useAppStore.getState().project, undefined, undefined);
    useAppStore.getState().setTab('designer');
    useAppStore.getState().select('designer', design.id);

    activeRoot = createRoot(env.container as unknown as Element);
    act(() => {
      activeRoot!.render(<App />);
    });

    const initialUndo = findVisibleUndoButton(env.container);
    expect(initialUndo, 'Rack Designer should render a visible Undo button').toBeDefined();
    expect(initialUndo!.disabled).toBe(true);

    // Select T0-2 on the elevation and delete it with Delete.
    const t02Text = env.container.queryAll(
      (el) => el.tagName === 'text' && el.textContent.includes('T0-2'),
    )[0];
    expect(t02Text).toBeDefined();
    act(() => {
      (t02Text!.parentNode as FakeElement).dispatch('pointerdown', { bubbles: true });
    });
    act(() => {
      env.win.dispatchKey('Delete');
    });

    expect(useAppStore.getState().project.rackDesigns[0]!.placements).toHaveLength(1);
    expect(useAppStore.getState().project.rackDesigns[0]!.cables).toHaveLength(0);
    expect(useAppStore.getState().project).not.toBe(useAppStore.getState().savedProject);
    expect(findVisibleUndoButton(env.container)!.disabled).toBe(false);

    // Ctrl+Z in Rack Designer restores T0-2 and its cable in one step.
    act(() => {
      const ev = env.win.dispatchKey('z', { ctrlKey: true });
      expect(ev.defaultPrevented).toBe(true);
    });
    expect(useAppStore.getState().project.rackDesigns[0]!.placements.map((p) => p.label)).toEqual(['T0-1', 'T0-2']);
    expect(useAppStore.getState().project.rackDesigns[0]!.cables).toHaveLength(1);
    expect(useAppStore.getState().project).toBe(useAppStore.getState().savedProject);
    expect(findVisibleUndoButton(env.container)!.disabled).toBe(true);

    // Ctrl+Shift+Z redoes the deletion inside Rack Designer.
    act(() => {
      const ev = env.win.dispatchKey('Z', { ctrlKey: true, shiftKey: true });
      expect(ev.defaultPrevented).toBe(true);
    });
    expect(useAppStore.getState().project.rackDesigns[0]!.placements).toHaveLength(1);
    expect(useAppStore.getState().project.rackDesigns[0]!.cables).toHaveLength(0);

    // Visible Undo button restores T0-2 and its cable.
    act(() => {
      findVisibleUndoButton(env.container)!.dispatch('click');
    });
    expect(useAppStore.getState().project.rackDesigns[0]!.placements).toHaveLength(2);
    expect(useAppStore.getState().project.rackDesigns[0]!.cables).toHaveLength(1);

    // Ctrl+Y redoes, Cmd+Z (metaKey) undoes.
    act(() => {
      env.win.dispatchKey('y', { ctrlKey: true });
    });
    expect(useAppStore.getState().project.rackDesigns[0]!.placements).toHaveLength(1);
    act(() => {
      env.win.dispatchKey('z', { metaKey: true });
    });
    expect(useAppStore.getState().project.rackDesigns[0]!.placements).toHaveLength(2);
    expect(useAppStore.getState().project.rackDesigns[0]!.cables).toHaveLength(1);
  });

  it('supports Ctrl+Z, Ctrl+Shift+Z, and visible Undo directly in Optics & Cables, Devices, Racks, Topo Builder, and EmptyCanvas', async () => {
    const env = installEnv();
    const [{ createRoot }, { useAppStore }, { App }] = await Promise.all([
      import('react-dom/client'),
      import('../../state/store'),
      import('../../app/app'),
    ]);
    const dev = CATALOG_DEVICE_FIXTURES[0]!;
    resetStoreForCleanup = () => {
      useAppStore.getState().setProject(emptyProject());
      useAppStore.getState().bindFile(undefined, useAppStore.getState().project, undefined, undefined);
      useAppStore.getState().setTab('devices');
    };
    useAppStore.getState().setProject({ ...emptyProject(), devices: [structuredClone(dev)] });
    useAppStore.getState().bindFile(undefined, useAppStore.getState().project, undefined, undefined);
    useAppStore.getState().setTab('devices');

    activeRoot = createRoot(env.container as unknown as Element);
    act(() => {
      activeRoot!.render(<App />);
    });

    // 1. Optics & Cables: duplicate built-in optic and undo in place.
    const optic = BUILTIN_CATALOG.optics.find((o) => o.name === '25G SFP28 LR') ?? BUILTIN_CATALOG.optics[0]!;
    act(() => {
      clickButton(env.container, (el) => el.textContent.trim() === 'Optics & Cables', 'Optics & Cables tab');
    });
    act(() => {
      useAppStore.getState().select('optics', `optic:${optic.id}`);
    });
    expect(findVisibleUndoButton(env.container)?.disabled).toBe(true);

    act(() => {
      clickButton(
        env.container,
        (el) => el.closest('.sidebar-head') !== null && (el.getAttribute('title') ?? '').toLowerCase().includes('duplicate'),
        'Duplicate optic',
      );
    });
    expect(useAppStore.getState().project.optics.some((o) => o.name === `${optic.name} (copy)`)).toBe(true);
    expect(findVisibleUndoButton(env.container)?.disabled).toBe(false);

    act(() => {
      env.win.dispatchKey('z', { ctrlKey: true });
    });
    expect(useAppStore.getState().project.optics.some((o) => o.name === `${optic.name} (copy)`)).toBe(false);

    act(() => {
      env.win.dispatchKey('Z', { ctrlKey: true, shiftKey: true });
    });
    expect(useAppStore.getState().project.optics.some((o) => o.name === `${optic.name} (copy)`)).toBe(true);

    act(() => {
      findVisibleUndoButton(env.container)!.dispatch('click');
    });
    expect(useAppStore.getState().project.optics.some((o) => o.name === `${optic.name} (copy)`)).toBe(false);

    // 2. Devices: duplicate project-owned device and undo in place.
    act(() => {
      clickButton(env.container, (el) => el.textContent.trim() === 'Devices', 'Devices tab');
      useAppStore.getState().select('devices', dev.id);
    });
    expect(findVisibleUndoButton(env.container)?.disabled).toBe(true);
    act(() => {
      clickButton(
        env.container,
        (el) => el.closest('.sidebar-head') !== null && (el.getAttribute('title') ?? '').toLowerCase().includes('duplicate'),
        'Duplicate device',
      );
    });
    expect(useAppStore.getState().project.devices).toHaveLength(2);
    expect(findVisibleUndoButton(env.container)?.disabled).toBe(false);
    act(() => {
      env.win.dispatchKey('z', { ctrlKey: true });
    });
    expect(useAppStore.getState().project.devices.map((d) => d.id)).toEqual([dev.id]);
    expect(findVisibleUndoButton(env.container)).toBeUndefined();

    // 3. Racks: duplicate rack template and undo in place.
    const rack = BUILTIN_CATALOG.racks[0]!;
    act(() => {
      clickButton(env.container, (el) => el.textContent.trim() === 'Racks', 'Racks tab');
      useAppStore.getState().select('racks', rack.id);
    });
    expect(findVisibleUndoButton(env.container)?.disabled).toBe(true);
    act(() => {
      clickButton(
        env.container,
        (el) => el.closest('.sidebar-head') !== null && (el.getAttribute('title') ?? '').toLowerCase().includes('duplicate'),
        'Duplicate rack template',
      );
    });
    expect(useAppStore.getState().project.racks).toHaveLength(1);
    act(() => {
      env.win.dispatchKey('z', { ctrlKey: true });
    });
    expect(useAppStore.getState().project.racks).toHaveLength(0);

    // 4. Topo Builder: create topology, delete it to land on EmptyCanvas, and undo via visible EmptyCanvas Undo button.
    act(() => {
      clickButton(env.container, (el) => el.textContent.trim() === 'Topo Builder', 'Topo Builder tab');
    });
    act(() => {
      clickButton(
        env.container,
        (el) => el.closest('.sidebar-head') !== null && el.textContent.trim() === '+ New',
        '+ New topology',
      );
    });
    expect(useAppStore.getState().project.topologies).toHaveLength(1);
    expect(findVisibleUndoButton(env.container)?.disabled).toBe(false);

    act(() => {
      clickButton(
        env.container,
        (el) => el.closest('.sidebar-head') !== null && (el.getAttribute('title') ?? '').toLowerCase().includes('delete'),
        'Delete topology',
      );
    });
    expect(useAppStore.getState().project.topologies).toHaveLength(0);
    expect(env.container.textContent).toContain('Select or create a topology.');
    const emptyUndo = findVisibleUndoButton(env.container);
    expect(emptyUndo, 'EmptyCanvas should show Undo when history is available').toBeDefined();
    act(() => {
      emptyUndo!.dispatch('click');
    });
    expect(useAppStore.getState().project.topologies).toHaveLength(1);
  });

  it('executes exactly one undo/redo step per keystroke in DC Layout and ignores text inputs, YAML textarea, and modal dialogs', async () => {
    const env = installEnv();
    const [{ createRoot }, { useAppStore }, { App }] = await Promise.all([
      import('react-dom/client'),
      import('../../state/store'),
      import('../../app/app'),
    ]);
    resetStoreForCleanup = () => {
      useAppStore.getState().setProject(emptyProject());
      useAppStore.getState().bindFile(undefined, useAppStore.getState().project, undefined, undefined);
      useAppStore.getState().setTab('devices');
    };
    resetStoreForCleanup();

    activeRoot = createRoot(env.container as unknown as Element);
    act(() => {
      activeRoot!.render(<App />);
    });

    // 1. DC Layout inside App: two + Colo edits, one Ctrl+Z reverts exactly one colo (no double-undo).
    act(() => {
      clickButton(env.container, (el) => el.textContent.trim() === 'DC Layout', 'DC Layout tab');
    });
    act(() => {
      clickButton(
        env.container,
        (el) => el.closest('.sidebar-head') !== null && el.textContent.trim() === '+ New',
        '+ New layout',
      );
    });
    act(() => {
      clickButton(env.container, (el) => el.textContent.trim() === '+ Colo', '+ Colo C02');
    });
    act(() => {
      clickButton(env.container, (el) => el.textContent.trim() === '+ Colo', '+ Colo C03');
    });
    expect(useAppStore.getState().project.layouts[0]!.colos.map((c) => c.name)).toEqual(['C01', 'C02', 'C03']);

    act(() => {
      env.win.dispatchKey('z', { ctrlKey: true });
    });
    expect(useAppStore.getState().project.layouts[0]!.colos.map((c) => c.name)).toEqual(['C01', 'C02']);

    act(() => {
      env.win.dispatchKey('y', { ctrlKey: true });
    });
    expect(useAppStore.getState().project.layouts[0]!.colos.map((c) => c.name)).toEqual(['C01', 'C02', 'C03']);

    // 2. While typing in a text <input> (project name), Ctrl+Z is not intercepted.
    const projectNameInput = env.container.queryAll((el) => el.classList.contains('project-name'))[0]!;
    expect(projectNameInput).toBeDefined();
    projectNameInput.focus();
    act(() => {
      const ev = env.win.dispatchKey('z', { ctrlKey: true }, projectNameInput);
      expect(ev.defaultPrevented).toBe(false);
    });
    expect(useAppStore.getState().project.layouts[0]!.colos.map((c) => c.name)).toEqual(['C01', 'C02', 'C03']);
    projectNameInput.blur();

    // 3. In Topo Builder: YAML <textarea> keeps native Ctrl+Z, and an open Generate Layout modal blocks global Ctrl+Z.
    act(() => {
      clickButton(env.container, (el) => el.textContent.trim() === 'Topo Builder', 'Topo Builder tab');
    });
    act(() => {
      clickButton(
        env.container,
        (el) => el.closest('.sidebar-head') !== null && el.textContent.trim() === '+ New',
        '+ New topology',
      );
    });
    const yamlArea = env.container.queryAll(
      (el) => el.tagName === 'TEXTAREA' && el.getAttribute('aria-label') === 'Topology source (YAML)',
    )[0]!;
    expect(yamlArea).toBeDefined();
    const pastBeforeTextarea = useAppStore.getState().past.length;
    yamlArea.focus();
    act(() => {
      const ev = env.win.dispatchKey('z', { ctrlKey: true }, yamlArea);
      expect(ev.defaultPrevented).toBe(false);
    });
    expect(useAppStore.getState().past.length).toBe(pastBeforeTextarea);
    yamlArea.blur();

    // Open Generate Layout modal dialog -> Ctrl+Z must not undo behind the modal.
    act(() => {
      clickButton(env.container, (el) => el.textContent.trim() === 'Generate Layout', 'Generate Layout');
    });
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'generate-layout-title')).toHaveLength(1);
    act(() => {
      const ev = env.win.dispatchKey('z', { ctrlKey: true });
      expect(ev.defaultPrevented).toBe(false);
    });
    expect(useAppStore.getState().past.length).toBe(pastBeforeTextarea);

    // Closing the modal restores global Ctrl+Z, and a focused <select> still allows Ctrl+Z.
    act(() => {
      env.win.dispatchKey('Escape');
    });
    expect(env.container.queryAll((el) => el.getAttribute('id') === 'generate-layout-title')).toHaveLength(0);
    const themeSelect = env.container.queryAll((el) => el.tagName === 'SELECT')[0]!;
    expect(themeSelect).toBeDefined();
    themeSelect.focus();
    act(() => {
      const ev = env.win.dispatchKey('z', { ctrlKey: true }, themeSelect);
      expect(ev.defaultPrevented).toBe(true);
    });
    expect(useAppStore.getState().past.length).toBe(pastBeforeTextarea - 1);
    themeSelect.blur();
  });
});
