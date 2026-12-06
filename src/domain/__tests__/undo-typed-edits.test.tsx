import { act } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { create } from 'zustand';
import { newDevice } from '../device/factory';
import { emptyProject } from '../project/types';
import { newRack } from '../rack/types';
import { createProjectSlice, type ProjectSlice } from '../../state/project-slice';
import { createUiSlice, type UiSlice } from '../../state/ui-slice';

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

  get isConnected(): boolean {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- walks parent chain to document root
    for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) {
      if (cur === this.ownerDocument) return true;
    }
    return false;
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
  private _value = '';
  type = '';
  clientWidth = 1200;
  oninput: unknown = null;
  onchange: unknown = null;
  private attrs = new Map<string, string>();

  constructor(tag: string, ownerDocument: FakeDocument, isSvg = false) {
    const normalized = isSvg ? tag : tag.toUpperCase();
    super(1, normalized, ownerDocument);
    this.tagName = normalized;
    if (normalized === 'INPUT') this.type = 'text';
  }

  get value(): string {
    if (this.tagName === 'SELECT') {
      const sel = this.options.find((o) => o.selected);
      if (sel) return sel.value;
    }
    return this._value;
  }

  set value(v: string) {
    const str = String(v);
    this._value = str;
    if (this.tagName === 'SELECT') {
      for (const o of this.options) o.selected = o.value === str;
    }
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
    if (prev && prev !== this) {
      this.ownerDocument.activeElement = this;
      prev.dispatch('focusout', { bubbles: true });
    } else {
      this.ownerDocument.activeElement = this;
    }
    this.dispatch('focusin', { bubbles: true });
  }

  blur(): void {
    if (this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
      this.dispatch('focusout', { bubbles: true });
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
    } else if (name === 'value' && this.tagName !== 'OPTION') {
      this._value = str;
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
  onchange: unknown = null;
  readonly defaultView: FakeWindow;
  private winListeners = new Map<string, { fn: Listener; capture: boolean }[]>();

  constructor() {
    super(9, '#document', null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
    this.activeElement = this.body;

    const invokeWindowListeners = (type: string, capture: boolean, ev: FakeDomEvent) => {
      const list = [...(this.winListeners.get(type) ?? [])];
      for (const entry of list) {
        if (entry.capture === capture) entry.fn(ev);
      }
    };

    const dispatchKey = (
      key: string,
      mods: { ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; shiftKey?: boolean } = {},
      target?: FakeNode,
    ): FakeDomEvent => {
      const t = target ?? this.activeElement ?? this.body;
      return t.dispatch('keydown', { key, ...mods });
    };

    this.defaultView = {
      document: this,
      Node: FakeNode,
      HTMLElement: FakeElement,
      HTMLInputElement: FakeElement,
      HTMLSelectElement: FakeElement,
      HTMLTextAreaElement: FakeElement,
      HTMLIFrameElement: FakeIFrameElement,
      innerWidth: 1440,
      innerHeight: 900,
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
      getComputedStyle: () => new FakeStyle(),
      getSelection: () => ({ anchorNode: null, anchorOffset: 0, focusNode: null, focusOffset: 0 }),
      requestAnimationFrame: (cb: () => void) => {
        cb();
        return 1;
      },
      cancelAnimationFrame: () => {},
      addEventListener: (type: string, fn: Listener, opts?: boolean | { capture?: boolean }) => {
        const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
        const list = this.winListeners.get(type) ?? [];
        if (!list.some((l) => l.fn === fn && l.capture === capture)) {
          list.push({ fn, capture });
        }
        this.winListeners.set(type, list);
      },
      removeEventListener: (type: string, fn: Listener, opts?: boolean | { capture?: boolean }) => {
        const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
        const list = this.winListeners.get(type);
        if (!list) return;
        const idx = list.findIndex((l) => l.fn === fn && l.capture === capture);
        if (idx >= 0) list.splice(idx, 1);
      },
      invokeWindowListeners,
      dispatchKey,
    };
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  createElementNS(_ns: string, tag: string): FakeElement {
    return new FakeElement(tag, this, true);
  }

  createTextNode(text: string): FakeText {
    return new FakeText(text, this);
  }
}

function installFakeDom() {
  const doc = new FakeDocument();
  const storage = new Map<string, string>();
  const fakeStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => {
      storage.set(k, String(v));
    },
    removeItem: (k: string) => {
      storage.delete(k);
    },
    clear: () => storage.clear(),
    key: (i: number) => [...storage.keys()][i] ?? null,
    get length() {
      return storage.size;
    },
  };
  const g = globalThis as Record<string, unknown>;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  g.document = doc;
  g.window = doc.defaultView;
  g.Node = FakeNode;
  g.HTMLElement = FakeElement;
  g.HTMLInputElement = FakeElement;
  g.HTMLSelectElement = FakeElement;
  g.HTMLTextAreaElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.localStorage = fakeStorage;
  g.getComputedStyle = doc.defaultView.getComputedStyle;
  g.requestAnimationFrame = doc.defaultView.requestAnimationFrame;
  g.cancelAnimationFrame = doc.defaultView.cancelAnimationFrame;

  const container = doc.createElement('div');
  doc.body.appendChild(container);
  return { doc, win: doc.defaultView, container };
}

function uninstallFakeDom() {
  const g = globalThis as Record<string, unknown>;
  for (const k of [
    'document',
    'window',
    'Node',
    'HTMLElement',
    'HTMLInputElement',
    'HTMLSelectElement',
    'HTMLTextAreaElement',
    'HTMLIFrameElement',
    'localStorage',
    'getComputedStyle',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'IS_REACT_ACT_ENVIRONMENT',
  ]) {
    delete g[k];
  }
}

function findFieldInput(container: FakeElement, label: string, index = 0): FakeElement {
  const matches = container.queryAll(
    (el) =>
      el.tagName === 'LABEL' &&
      el.closest('[hidden]') === null &&
      el.queryAll((s) => s.className === 'field-label' && s.textContent.trim() === label).length > 0,
  );
  const lbl = matches[index];
  if (!lbl) throw new Error(`Field label "${label}" [${index}] not found`);
  const inp = lbl.queryAll((el) => el.tagName === 'INPUT')[0];
  if (!inp) throw new Error(`Input under "${label}" not found`);
  return inp;
}

function findVisibleUndoButton(container: FakeElement): FakeElement {
  const btn = container.queryAll(
    (el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Undo' && el.closest('[hidden]') === null,
  )[0];
  if (!btn) throw new Error('Visible Undo button not found');
  return btn;
}

function clickButton(container: FakeElement, pred: (el: FakeElement) => boolean, desc: string): void {
  const btn = container.queryAll((el) => el.tagName === 'BUTTON' && el.closest('[hidden]') === null && pred(el))[0];
  if (!btn) throw new Error(`Button "${desc}" not found`);
  btn.dispatch('click');
}

const nativeValueSetter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!;

function typeIncremental(input: FakeElement, nextValue: string): void {
  act(() => {
    nativeValueSetter.call(input, nextValue);
    input.dispatch('input');
  });
}

function typeCharacters(input: FakeElement, text: string, startPrefix = ''): void {
  let acc = startPrefix;
  for (const ch of text) {
    acc += ch;
    typeIncremental(input, acc);
  }
}

describe('Undo coalesces typed inspector edits into one undo step per field edit', () => {
  let activeRoot: Root | null = null;
  let resetStore: (() => void) | undefined;

  afterEach(() => {
    if (activeRoot) {
      act(() => {
        activeRoot!.unmount();
      });
      activeRoot = null;
    }
    resetStore?.();
    resetStore = undefined;
    uninstallFakeDom();
  });

  it('reverts Typical W from 450 straight back to 300 in one Undo (and redoes to 450 in one Redo), plus coalesces Name and 40-char edits', async () => {
    const env = installFakeDom();
    const { createRoot } = await import('react-dom/client');
    const { useAppStore } = await import('../../state/store');
    const { App } = await import('../../app/app');

    const sw = {
      ...newDevice('sw-1'),
      name: 'New switch',
      power: { typicalW: 300, maxW: 500 },
    };
    resetStore = () => {
      useAppStore.getState().setProject(emptyProject());
      useAppStore.getState().bindFile(undefined, useAppStore.getState().project, undefined, undefined);
      useAppStore.getState().setTab('devices');
    };
    useAppStore.getState().setProject({ ...emptyProject(), devices: [sw] });
    useAppStore.getState().bindFile(undefined, useAppStore.getState().project, undefined, undefined);
    useAppStore.getState().setTab('devices');
    useAppStore.getState().select('devices', sw.id);

    activeRoot = createRoot(env.container as unknown as Element);
    act(() => {
      activeRoot!.render(<App />);
    });

    const typInput = findFieldInput(env.container, 'Typical W');
    expect(typInput.value).toBe('300');
    expect(useAppStore.getState().past).toHaveLength(0);

    // 1. Focus Typical W, type "4" -> "45" -> "450" one keystroke at a time, then blur.
    act(() => {
      typInput.focus();
    });
    typeIncremental(typInput, '4');
    expect(useAppStore.getState().project.devices[0]!.power.typicalW).toBe(4);
    typeIncremental(typInput, '45');
    expect(useAppStore.getState().project.devices[0]!.power.typicalW).toBe(45);
    typeIncremental(typInput, '450');
    expect(useAppStore.getState().project.devices[0]!.power.typicalW).toBe(450);
    act(() => {
      typInput.blur();
    });

    // Only 1 undo snapshot recorded (300), never 4 or 45.
    expect(useAppStore.getState().past).toHaveLength(1);
    expect(useAppStore.getState().past[0]!.devices[0]!.power.typicalW).toBe(300);

    // One Ctrl+Z restores 300 immediately.
    act(() => {
      env.win.dispatchKey('z', { ctrlKey: true });
    });
    expect(useAppStore.getState().project.devices[0]!.power.typicalW).toBe(300);
    expect(findFieldInput(env.container, 'Typical W').value).toBe('300');
    expect(useAppStore.getState().past).toHaveLength(0);

    // One Ctrl+Shift+Z redoes back to 450 immediately.
    act(() => {
      env.win.dispatchKey('Z', { ctrlKey: true, shiftKey: true });
    });
    expect(useAppStore.getState().project.devices[0]!.power.typicalW).toBe(450);
    expect(findFieldInput(env.container, 'Typical W').value).toBe('450');
    expect(useAppStore.getState().past).toHaveLength(1);

    // Clicking the toolbar Undo button also reverts straight to 300 in one click.
    act(() => {
      findVisibleUndoButton(env.container).dispatch('click');
    });
    expect(useAppStore.getState().project.devices[0]!.power.typicalW).toBe(300);

    // 2. Two distinct edits (Typical W -> Max W directly) stay two separate undo steps.
    const maxInput = findFieldInput(env.container, 'Max W');
    act(() => {
      typInput.focus();
    });
    typeCharacters(typInput, '450');
    act(() => {
      maxInput.focus();
    });
    typeCharacters(maxInput, '650');
    act(() => {
      maxInput.blur();
    });
    expect(useAppStore.getState().past).toHaveLength(2);
    expect(useAppStore.getState().project.devices[0]!.power).toEqual({ typicalW: 450, maxW: 650 });

    act(() => {
      env.win.dispatchKey('z', { ctrlKey: true });
    });
    expect(useAppStore.getState().project.devices[0]!.power).toEqual({ typicalW: 450, maxW: 500 });
    act(() => {
      env.win.dispatchKey('z', { ctrlKey: true });
    });
    expect(useAppStore.getState().project.devices[0]!.power).toEqual({ typicalW: 300, maxW: 500 });

    // 3. Name field: typing "Acme Leaf" char-by-char is 1 undo step, and a 40-char name is also 1 step (not 40).
    const nameInput = findFieldInput(env.container, 'Name');
    act(() => {
      nameInput.focus();
    });
    typeCharacters(nameInput, 'Acme Leaf');
    act(() => {
      nameInput.blur();
    });
    expect(useAppStore.getState().project.devices[0]!.name).toBe('Acme Leaf');
    expect(useAppStore.getState().past).toHaveLength(1);

    act(() => {
      env.win.dispatchKey('z', { ctrlKey: true });
    });
    expect(useAppStore.getState().project.devices[0]!.name).toBe('New switch');

    act(() => {
      nameInput.focus();
    });
    const longName = 'Acme-64x800G-OSFP-Leaf-Switch-Rev2-Front';
    expect(longName).toHaveLength(40);
    typeCharacters(nameInput, longName);
    act(() => {
      nameInput.blur();
    });
    expect(useAppStore.getState().project.devices[0]!.name).toBe(longName);
    expect(useAppStore.getState().past).toHaveLength(1);

    // 4. Net-zero edit (typing 450 then changing back to 300 before blur) leaves no phantom undo entry.
    const baselinePast = useAppStore.getState().past.length;
    const baselineProject = useAppStore.getState().project;
    act(() => {
      typInput.focus();
    });
    typeCharacters(typInput, '450');
    typeCharacters(typInput, '300');
    act(() => {
      typInput.blur();
    });
    expect(useAppStore.getState().past).toHaveLength(baselinePast);
    expect(useAppStore.getState().project).toBe(baselineProject);

    // 5. Pressing Enter inside a single-line input closes the edit group so subsequent typing starts a new step.
    act(() => {
      typInput.focus();
    });
    typeCharacters(typInput, '450');
    act(() => {
      env.win.dispatchKey('Enter', {}, typInput);
    });
    typeCharacters(typInput, '600');
    act(() => {
      typInput.blur();
    });
    expect(useAppStore.getState().past).toHaveLength(baselinePast + 2);
    act(() => {
      env.win.dispatchKey('z', { ctrlKey: true });
    });
    expect(useAppStore.getState().project.devices[0]!.power.typicalW).toBe(450);
    act(() => {
      env.win.dispatchKey('z', { ctrlKey: true });
    });
    expect(useAppStore.getState().project.devices[0]!.power.typicalW).toBe(300);

    // 6. Non-text controls (e.g., <select> Category) remain separate undo steps even when changed twice while focused.
    const catLabel = env.container.queryAll(
      (el) =>
        el.tagName === 'LABEL' &&
        el.closest('[hidden]') === null &&
        el.queryAll((s) => s.className === 'field-label' && s.textContent.trim() === 'Category').length > 0,
    )[0]!;
    const catSelect = catLabel.queryAll((el) => el.tagName === 'SELECT')[0]!;
    const pastBeforeSelect = useAppStore.getState().past.length;
    const origCategory = useAppStore.getState().project.devices[0]!.category;
    act(() => {
      catSelect.focus();
      nativeValueSetter.call(catSelect, 'server');
      catSelect.dispatch('change');
      nativeValueSetter.call(catSelect, 'router');
      catSelect.dispatch('change');
      catSelect.blur();
    });
    expect(useAppStore.getState().past).toHaveLength(pastBeforeSelect + 2);
    expect(useAppStore.getState().project.devices[0]!.category).toBe('router');
    act(() => {
      env.win.dispatchKey('z', { ctrlKey: true });
    });
    expect(useAppStore.getState().project.devices[0]!.category).toBe('server');
    act(() => {
      env.win.dispatchKey('z', { ctrlKey: true });
    });
    expect(useAppStore.getState().project.devices[0]!.category).toBe(origCategory);
  });

  it('coalesces typed edits across DC Layout Name, Project Name, Topo YAML, and blur-clamped NumberField', async () => {
    const env = installFakeDom();
    const { createRoot } = await import('react-dom/client');
    const { useAppStore } = await import('../../state/store');
    const { App } = await import('../../app/app');

    const customRack = { ...newRack('custom-rack'), name: 'Custom Rack', widthMm: 600 };
    resetStore = () => {
      useAppStore.getState().setProject(emptyProject());
      useAppStore.getState().bindFile(undefined, useAppStore.getState().project, undefined, undefined);
      useAppStore.getState().setTab('devices');
    };
    useAppStore.getState().setProject({ ...emptyProject('Untitled project'), racks: [customRack] });
    useAppStore.getState().bindFile(undefined, useAppStore.getState().project, undefined, undefined);
    useAppStore.getState().setTab('layout');

    activeRoot = createRoot(env.container as unknown as Element);
    act(() => {
      activeRoot!.render(<App />);
    });

    // 1. Project name in TopBar: typing "Hall Alpha" char-by-char -> 1 Undo restores "Untitled project".
    const projInput = env.container.queryAll((el) => el.classList.contains('project-name'))[0]!;
    act(() => {
      projInput.focus();
    });
    typeCharacters(projInput, 'Hall Alpha');
    act(() => {
      projInput.blur();
    });
    expect(useAppStore.getState().project.name).toBe('Hall Alpha');
    expect(useAppStore.getState().past).toHaveLength(1);
    act(() => {
      env.win.dispatchKey('z', { ctrlKey: true });
    });
    expect(useAppStore.getState().project.name).toBe('Untitled project');

    // 2. DC Layout Name: create layout, type "Hall A" char-by-char, blur -> 1 Undo restores "New DC layout".
    act(() => {
      clickButton(
        env.container,
        (el) => el.closest('.sidebar-head') !== null && el.textContent.trim() === '+ New',
        '+ New layout',
      );
    });
    const origLayoutName = useAppStore.getState().project.layouts[0]!.name;
    const pastAfterCreate = useAppStore.getState().past.length;
    const layoutNameInput = findFieldInput(env.container, 'Name');
    act(() => {
      layoutNameInput.focus();
    });
    typeCharacters(layoutNameInput, 'Hall A');
    act(() => {
      layoutNameInput.blur();
    });
    expect(useAppStore.getState().project.layouts[0]!.name).toBe('Hall A');
    expect(useAppStore.getState().past).toHaveLength(pastAfterCreate + 1);
    act(() => {
      env.win.dispatchKey('z', { ctrlKey: true });
    });
    expect(useAppStore.getState().project.layouts[0]!.name).toBe(origLayoutName);

    // 3. Blur-clamped NumberField (Racks -> Width mm, min=1): typing "50" then "" (below min) then blur keeps 1 undo step.
    act(() => {
      clickButton(env.container, (el) => el.textContent.trim() === 'Racks', 'Racks tab');
      useAppStore.getState().select('racks', customRack.id);
    });
    const pastBeforeRack = useAppStore.getState().past.length;
    const widthInput = findFieldInput(env.container, 'Width mm');
    expect(widthInput.value).toBe('600');
    act(() => {
      widthInput.focus();
    });
    typeIncremental(widthInput, '50');
    typeIncremental(widthInput, '');
    act(() => {
      widthInput.blur();
    });
    expect(useAppStore.getState().past).toHaveLength(pastBeforeRack + 1);
    act(() => {
      env.win.dispatchKey('z', { ctrlKey: true });
    });
    expect(useAppStore.getState().project.racks[0]!.widthMm).toBe(600);

    // 4. Topo Builder YAML textarea: inline name and count edits coalesce to one undo step each.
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
    const origYaml = useAppStore.getState().project.topologies[0]!.source;
    const pastBeforeYaml = useAppStore.getState().past.length;
    const yamlArea = env.container.queryAll(
      (el) => el.tagName === 'TEXTAREA' && el.getAttribute('aria-label') === 'Topology source (YAML)',
    )[0]!;

    // 4a. Append " X1" to "name: New topology" one character at a time, blur, then undo/redo.
    expect(origYaml).toContain('name: New topology');
    act(() => {
      yamlArea.focus();
    });
    for (const suffix of [' ', ' X', ' X1']) {
      typeIncremental(yamlArea, origYaml.replace('name: New topology', `name: New topology${suffix}`));
    }
    act(() => {
      yamlArea.blur();
    });
    const renamedYaml = origYaml.replace('name: New topology', 'name: New topology X1');
    expect(useAppStore.getState().project.topologies[0]!.source).toBe(renamedYaml);
    expect(useAppStore.getState().past).toHaveLength(pastBeforeYaml + 1);
    act(() => {
      env.win.dispatchKey('z', { ctrlKey: true });
    });
    expect(useAppStore.getState().project.topologies[0]!.source).toBe(origYaml);
    act(() => {
      env.win.dispatchKey('Z', { ctrlKey: true, shiftKey: true });
    });
    expect(useAppStore.getState().project.topologies[0]!.source).toBe(renamedYaml);
    act(() => {
      findVisibleUndoButton(env.container).dispatch('click');
    });
    expect(useAppStore.getState().project.topologies[0]!.source).toBe(origYaml);

    // 4b. Replace "count: 64" with "count: 128" one digit at a time, blur, then undo in one step.
    expect(origYaml).toContain('count: 64');
    act(() => {
      yamlArea.focus();
    });
    for (const digits of ['1', '12', '128']) {
      typeIncremental(yamlArea, origYaml.replace('count: 64', `count: ${digits}`));
    }
    act(() => {
      yamlArea.blur();
    });
    const resizedYaml = origYaml.replace('count: 64', 'count: 128');
    expect(useAppStore.getState().project.topologies[0]!.source).toBe(resizedYaml);
    expect(useAppStore.getState().past).toHaveLength(pastBeforeYaml + 1);
    act(() => {
      env.win.dispatchKey('z', { ctrlKey: true });
    });
    expect(useAppStore.getState().project.topologies[0]!.source).toBe(origYaml);
  });

  it('supports isolated store-level undo groups without affecting ungrouped direct mutations', () => {
    const useTestStore = create<ProjectSlice & UiSlice>()((...a) => ({
      ...createProjectSlice(...a),
      ...createUiSlice(...a),
    }));
    const sw = { ...newDevice('sw-1'), name: 'Switch A', power: { typicalW: 300, maxW: 500 } };
    useTestStore.getState().setProject({ ...emptyProject('P'), devices: [sw] });

    // Ungrouped direct calls still push one undo step per mutation.
    useTestStore.getState().renameProject('P1');
    useTestStore.getState().renameProject('P2');
    expect(useTestStore.getState().past).toHaveLength(2);
    useTestStore.getState().undo();
    expect(useTestStore.getState().project.name).toBe('P1');
    useTestStore.getState().undo();
    expect(useTestStore.getState().project.name).toBe('P');

    // Grouped calls coalesce into one undo step, and structural actions (remove) always close the group.
    useTestStore.getState().beginUndoGroup('field-1');
    useTestStore.getState().upsert('devices', { ...sw, power: { typicalW: 4, maxW: 500 } });
    useTestStore.getState().upsert('devices', { ...sw, power: { typicalW: 45, maxW: 500 } });
    useTestStore.getState().upsert('devices', { ...sw, power: { typicalW: 450, maxW: 500 } });
    useTestStore.getState().endUndoGroup();
    expect(useTestStore.getState().past).toHaveLength(1);
    expect(useTestStore.getState().project.devices[0]!.power.typicalW).toBe(450);

    useTestStore.getState().undo();
    expect(useTestStore.getState().project.devices[0]!.power.typicalW).toBe(300);
    useTestStore.getState().redo();
    expect(useTestStore.getState().project.devices[0]!.power.typicalW).toBe(450);

    // Structural remove while a group is open pushes its own separate undo step.
    useTestStore.getState().beginUndoGroup('field-2');
    useTestStore.getState().upsert('devices', { ...sw, power: { typicalW: 500, maxW: 500 } });
    useTestStore.getState().remove('devices', sw.id);
    expect(useTestStore.getState().past).toHaveLength(3);
    useTestStore.getState().undo();
    expect(useTestStore.getState().project.devices[0]!.power.typicalW).toBe(500);
    useTestStore.getState().undo();
    expect(useTestStore.getState().project.devices[0]!.power.typicalW).toBe(450);

    // Direct undo() or structural remove() while a net-zero group is open drops the no-op entry first.
    useTestStore.getState().beginUndoGroup('field-net-zero');
    useTestStore.getState().upsert('devices', { ...sw, power: { typicalW: 4, maxW: 500 } });
    useTestStore.getState().upsert('devices', { ...sw, power: { typicalW: 450, maxW: 500 } });
    useTestStore.getState().remove('devices', sw.id);
    expect(useTestStore.getState().past).toHaveLength(2);
    useTestStore.getState().undo();
    expect(useTestStore.getState().project.devices[0]!.power.typicalW).toBe(450);
    expect(useTestStore.getState().past).toHaveLength(1);

    useTestStore.getState().beginUndoGroup('field-net-zero-undo');
    useTestStore.getState().upsert('devices', { ...sw, power: { typicalW: 4, maxW: 500 } });
    useTestStore.getState().upsert('devices', { ...sw, power: { typicalW: 450, maxW: 500 } });
    useTestStore.getState().undo();
    expect(useTestStore.getState().project.devices[0]!.power.typicalW).toBe(300);
    expect(useTestStore.getState().past).toHaveLength(0);
  });
});
