import { act, useState } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { SHIPPED_CATALOG } from './catalog-fixture';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { newAisle, newFacility, newFloatingTray, newLayout, newRow, newTray, withColo } from '../layout/factory';
import type { DcLayout } from '../layout/types';
import { LayoutCanvas } from '../../features/layout/layout-canvas';
import { LayoutInspector } from '../../features/layout/layout-inspector';
import type { LayoutSelection } from '../../features/layout/selection';
import type { LayoutEditor } from '../../features/layout/use-layout-editor';
import { useLayoutShortcuts } from '../../features/layout/use-layout-shortcuts';

interface FakeEventInit {
  bubbles?: boolean;
  cancelable?: boolean;
  button?: number;
  buttons?: number;
  pointerId?: number;
  clientX?: number;
  clientY?: number;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  key?: string;
}

interface FakeDomEvent extends Required<FakeEventInit> {
  type: string;
  defaultPrevented: boolean;
  target: FakeNode | null;
  srcElement: FakeNode | null;
  currentTarget: FakeNode | null;
  preventDefault(): void;
  stopPropagation(): void;
}

type Listener = (ev: FakeDomEvent) => void;

class FakeStyle {
  private map = new Map<string, string>();
  [key: string]: unknown;
  setProperty(name: string, value: string): void {
    this.map.set(name, String(value));
    this[name] = String(value);
  }
  getPropertyValue(name: string): string {
    return this.map.get(name) ?? '';
  }
  removeProperty(name: string): string {
    const prev = this.getPropertyValue(name);
    this.map.delete(name);
    delete this[name];
    return prev;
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
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  contains(other: FakeNode | null): boolean {
    for (let cur = other; cur; cur = cur.parentNode) {
      if (cur === this) return true;
    }
    return false;
  }
  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    if (this.ownerDocument) child.ownerDocument = this.ownerDocument;
    this.childNodes.push(child);
    return child;
  }
  insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    child.parentNode = this;
    if (this.ownerDocument) child.ownerDocument = this.ownerDocument;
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
    const store = capture ? this.captureListeners : this.bubbleListeners;
    store.get(type)?.delete(fn);
  }
  dispatch(type: string, extra: FakeEventInit = {}): FakeDomEvent {
    let stopped = false;
    const ev: FakeDomEvent = {
      type,
      bubbles: extra.bubbles ?? true,
      cancelable: extra.cancelable ?? true,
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
      defaultPrevented: false,
      target: this,
      srcElement: this,
      currentTarget: this,
      preventDefault() {
        if (ev.cancelable) ev.defaultPrevented = true;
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
    for (const c of this.childNodes) c.parentNode = this;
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
    this.data = String(val);
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  namespaceURI: string;
  style = new FakeStyle();
  dataset: Record<string, string> = {};
  attrs = new Map<string, string>();
  disabled = false;
  checked = false;
  defaultSelected = false;
  multiple = false;
  placeholder = '';
  type = 'text';
  oninput: null = null;
  onchange: null = null;
  private _value = '';
  private _selected = false;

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
  get selected(): boolean {
    return this._selected;
  }
  set selected(v: boolean) {
    const next = Boolean(v);
    if (next && this.tagName === 'OPTION' && this.parentElement?.tagName === 'SELECT' && !this.parentElement.multiple) {
      for (const sib of this.parentElement.options) {
        if (sib !== this) sib._selected = false;
      }
    }
    this._selected = next;
  }
  get options(): FakeElement[] {
    return this.queryAll((el) => el.tagName === 'OPTION');
  }
  get value(): string {
    if (this.tagName === 'SELECT') {
      const sel = this.options.find((o) => o.selected);
      return sel ? sel.value : (this.options[0]?.value ?? '');
    }
    return this._value;
  }
  set value(v: string) {
    const str = String(v);
    this._value = str;
    if (this.tagName === 'SELECT') {
      for (const o of this.options) {
        o._selected = o.value === str;
      }
    }
  }
  get defaultValue(): string {
    return this._value;
  }
  set defaultValue(v: string) {
    this._value = String(v);
  }
  setAttribute(name: string, val: string): void {
    const str = String(val);
    this.attrs.set(name, str);
    if (name === 'disabled') this.disabled = true;
    else if (name === 'value') this._value = str;
    else if (name === 'type') this.type = str;
    else if (name === 'placeholder') this.placeholder = str;
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === 'disabled') this.disabled = false;
    else if (name === 'placeholder') this.placeholder = '';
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
  setPointerCapture(): void {}
  releasePointerCapture(): void {}
  closest(selector: string): FakeElement | null {
    const tags = selector.split(',').map((s) => s.trim().toLowerCase());
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
    for (let cur: FakeElement | null = this; cur; cur = cur.parentElement) {
      if (tags.includes(cur.tagName.toLowerCase())) return cur;
    }
    return null;
  }
  querySelector(selector: string): FakeElement | null {
    const tag = selector.toLowerCase();
    return this.queryAll((el) => el.tagName.toLowerCase() === tag)[0] ?? null;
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
  onchange: null = null;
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
    'HTMLSelectElement',
    'HTMLTextAreaElement',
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
  win.HTMLElement = FakeElement;
  win.HTMLInputElement = FakeElement;
  win.HTMLSelectElement = FakeElement;
  win.HTMLTextAreaElement = FakeElement;
  win.confirm = () => true;
  win.alert = () => {};
  win.requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0);
  win.cancelAnimationFrame = (id: ReturnType<typeof setTimeout>) => clearTimeout(id);

  g.window = win;
  g.document = doc;
  g.localStorage = storage;
  g.HTMLElement = FakeElement;
  g.HTMLInputElement = FakeElement;
  g.HTMLSelectElement = FakeElement;
  g.HTMLTextAreaElement = FakeElement;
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
  const g = globalThis as Record<string, unknown>;
  for (const [k, v] of savedGlobals.entries()) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
  savedGlobals.clear();
});

describe('DC Layout door inspector single-step Undo & no-op mutation guards', () => {
  it('records exactly one undo snapshot per single-door and multi-door inspector edit so one Undo (button or Ctrl+Z) reverts the edit on both inspector and floor plan', async () => {
    const { doc, win, container } = installFakeDom();
    const { createRoot } = await import('react-dom/client');
    const { useAppStore } = await import('../../state/store');
    const { LayoutToolbar } = await import('../../features/layout/layout-toolbar');
    const { useLayoutEditor } = await import('../../features/layout/use-layout-editor');
    const initialProject = useAppStore.getState().project;
    resetStoreFn = () => useAppStore.getState().setProject(initialProject);

    const layoutInit: DcLayout = newLayout('dc-1', 'New DC layout');
    useAppStore.getState().setProject({ ...emptyProject(), layouts: [layoutInit] });
    expect(useAppStore.getState().past).toHaveLength(0);

    let setSelExternal!: (sel: LayoutSelection | undefined) => void;

    function FloorPlanHarness() {
      const project = useAppStore((s) => s.project);
      const lib = new Library(SHIPPED_CATALOG, project);
      const layout = project.layouts[0]!;
      const coloId = layout.colos[0]!.id;
      const editor = useLayoutEditor(lib, () => undefined, layout, coloId);
      const [sel, setSel] = useState<LayoutSelection | undefined>();
      setSelExternal = setSel;
      useLayoutShortcuts(editor, sel, setSel, true);
      return (
        <div>
          <LayoutToolbar layout={layout} coloId={coloId} editor={editor} selection={sel} onSelect={setSel} />
          <LayoutCanvas lib={lib} designs={() => undefined} layout={layout} coloId={coloId} editor={editor} selection={sel} onSelect={setSel} />
          <LayoutInspector lib={lib} designs={() => undefined} layout={layout} coloId={coloId} editor={editor} selection={sel} onSelect={setSel} />
        </div>
      );
    }

    activeRoot = createRoot(container as unknown as Element);
    act(() => {
      activeRoot!.render(<FloorPlanHarness />);
    });

    const nativeValueSetter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!;

    const labelCaption = (lbl: FakeElement): string =>
      (lbl.querySelector('span')?.textContent ?? lbl.firstChild?.textContent ?? '').trim();

    const findSelectByLabel = (exactLabel: string): FakeElement => {
      const lbl = container.queryAll((el) => el.tagName === 'LABEL' && labelCaption(el) === exactLabel)[0];
      if (!lbl) throw new Error(`Select label "${exactLabel}" not found`);
      const sel = lbl.querySelector('select');
      if (!sel) throw new Error(`<select> under "${exactLabel}" not found`);
      return sel;
    };

    const findDoorInputByLabel = (prefix: string): FakeElement => {
      const matches = container.queryAll(
        (el) => el.tagName === 'LABEL' && labelCaption(el).startsWith(prefix) && el.querySelector('input') !== null,
      );
      const lbl = matches[matches.length - 1];
      if (!lbl) throw new Error(`Input label starting with "${prefix}" not found`);
      return lbl.querySelector('input')!;
    };

    const changeSelect = (selectEl: FakeElement, nextValue: string) => {
      act(() => {
        selectEl.focus();
        nativeValueSetter.call(selectEl, nextValue);
        selectEl.dispatch('change', { bubbles: true });
        selectEl.blur();
      });
    };

    const commitInput = (inputEl: FakeElement, nextValue: string) => {
      act(() => {
        inputEl.focus();
        nativeValueSetter.call(inputEl, nextValue);
        inputEl.dispatch('input', { bubbles: true });
        inputEl.dispatch('change', { bubbles: true });
        inputEl.blur();
      });
    };

    const addDoorViaToolbar = () => {
      const addTrigger = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('+ Add'))[0]!;
      act(() => {
        addTrigger.dispatch('click', { bubbles: true });
      });
      const doorItem = container.queryAll(
        (el) => el.tagName === 'BUTTON' && (el.firstChild?.textContent ?? '') === 'Door',
      )[0]!;
      act(() => {
        doorItem.dispatch('click', { bubbles: true });
      });
    };

    const clickUndoToolbar = () => {
      const undoBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Undo')[0]!;
      expect(undoBtn.disabled).toBe(false);
      act(() => {
        undoBtn.dispatch('click', { bubbles: true });
      });
    };

    const doorSvgTitles = (): string[] =>
      container
        .queryAll((el) => el.tagName === 'svg' && el.className === 'drawing')[0]!
        .queryAll((el) => el.tagName === 'title')
        .map((el) => el.textContent);

    // 1. + Add ▾ -> Door creates Entry on the south wall (1 undo step).
    addDoorViaToolbar();
    expect(useAppStore.getState().past).toHaveLength(1);
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.doors).toMatchObject([
      { name: 'Entry', kind: 'entry', wall: 'south', offsetMm: 9400, widthMm: 1200 },
    ]);
    expect(findSelectByLabel('Wall').value).toBe('south');
    expect(doorSvgTitles()).toContain('Entry — south wall, 1200 mm, swings in');

    // 2. Change Wall from south -> north in inspector: exactly 1 undo step, and 1 Undo reverts both inspector and canvas.
    changeSelect(findSelectByLabel('Wall'), 'north');
    expect(useAppStore.getState().past).toHaveLength(2);
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.doors[0]!.wall).toBe('north');
    expect(findSelectByLabel('Wall').value).toBe('north');
    expect(doorSvgTitles()).toContain('Entry — north wall, 1200 mm, swings in');

    clickUndoToolbar();
    expect(useAppStore.getState().past).toHaveLength(1);
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.doors[0]!.wall).toBe('south');
    expect(findSelectByLabel('Wall').value).toBe('south');
    expect(doorSvgTitles()).toContain('Entry — south wall, 1200 mm, swings in');

    // Redo (Ctrl+Y) restores north; Ctrl+Z reverts to south in one press.
    act(() => {
      win.dispatch('keydown', { key: 'y', ctrlKey: true });
    });
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.doors[0]!.wall).toBe('north');
    expect(findSelectByLabel('Wall').value).toBe('north');

    act(() => {
      doc.body.focus();
      win.dispatch('keydown', { key: 'z', ctrlKey: true });
    });
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.doors[0]!.wall).toBe('south');
    expect(findSelectByLabel('Wall').value).toBe('south');

    // 3. Single-door edits to Opens, Kind, Offset mm, Width mm, and Name each push 1 undo step and revert in 1 Undo.
    changeSelect(findSelectByLabel('Opens'), 'out');
    expect(useAppStore.getState().past).toHaveLength(2);
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.doors[0]!.swing).toBe('out');
    clickUndoToolbar();
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.doors[0]!.swing).toBeUndefined();
    expect(findSelectByLabel('Opens').value).toBe('in');

    changeSelect(findSelectByLabel('Kind'), 'exit');
    expect(useAppStore.getState().past).toHaveLength(2);
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.doors[0]!.kind).toBe('exit');
    clickUndoToolbar();
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.doors[0]!.kind).toBe('entry');

    commitInput(findDoorInputByLabel('Offset mm'), '18000');
    expect(useAppStore.getState().past).toHaveLength(2);
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.doors[0]!.offsetMm).toBe(18000);

    // Switching from south (20000 mm) to east (16000 mm) clamps offsetMm to 14800 in the same single undo step.
    changeSelect(findSelectByLabel('Wall'), 'east');
    expect(useAppStore.getState().past).toHaveLength(3);
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.doors[0]).toMatchObject({
      wall: 'east',
      offsetMm: 14800,
    });
    clickUndoToolbar();
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.doors[0]).toMatchObject({
      wall: 'south',
      offsetMm: 18000,
    });
    clickUndoToolbar();
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.doors[0]!.offsetMm).toBe(9400);

    commitInput(findDoorInputByLabel('Width mm'), '1800');
    expect(useAppStore.getState().past).toHaveLength(2);
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.doors[0]!.widthMm).toBe(1800);
    clickUndoToolbar();
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.doors[0]!.widthMm).toBe(1200);

    commitInput(findDoorInputByLabel('Name'), 'Loading Bay');
    expect(useAppStore.getState().past).toHaveLength(2);
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.doors[0]!.name).toBe('Loading Bay');
    clickUndoToolbar();
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.doors[0]!.name).toBe('Entry');

    // 4. Batch case: add a second door, select Doors (2), change Wall from south -> north, and revert both in 1 Undo.
    addDoorViaToolbar();
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.doors).toHaveLength(2);
    const pastBeforeBatch = useAppStore.getState().past.length;

    act(() => {
      setSelExternal(undefined);
    });
    const doorsGroupBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Doors (2)')[0]!;
    act(() => {
      doorsGroupBtn.dispatch('click', { bubbles: true });
    });

    changeSelect(findSelectByLabel('Wall'), 'north');
    expect(useAppStore.getState().past).toHaveLength(pastBeforeBatch + 1);
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.doors.map((d) => d.wall)).toEqual(['north', 'north']);
    expect(findSelectByLabel('Wall').value).toBe('north');
    expect(doorSvgTitles()).toContain('Entry — north wall, 1200 mm, swings in');
    expect(doorSvgTitles()).toContain('Door 2 — north wall, 1200 mm, swings in');

    clickUndoToolbar();
    expect(useAppStore.getState().past).toHaveLength(pastBeforeBatch);
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.doors).toMatchObject([
      { name: 'Entry', wall: 'south', offsetMm: 9400 },
      { name: 'Door 2', wall: 'south', offsetMm: 11600 },
    ]);
    expect(findSelectByLabel('Wall').value).toBe('south');
    expect(doorSvgTitles()).toContain('Entry — south wall, 1200 mm, swings in');
    expect(doorSvgTitles()).toContain('Door 2 — south wall, 1200 mm, swings in');

    // Batch Width mm edit on Doors (2) also records 1 undo step and reverts in 1 Undo.
    commitInput(findDoorInputByLabel('Width mm'), '1600');
    expect(useAppStore.getState().past).toHaveLength(pastBeforeBatch + 1);
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.doors.map((d) => d.widthMm)).toEqual([1600, 1600]);
    clickUndoToolbar();
    expect(useAppStore.getState().past).toHaveLength(pastBeforeBatch);
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.doors.map((d) => d.widthMm)).toEqual([1200, 1200]);
  });

  it('skips pushing no-op undo entries when door, facility, tray, row, or room edits resolve to identical state', async () => {
    const { container } = installFakeDom();
    const { createRoot } = await import('react-dom/client');
    const { useAppStore } = await import('../../state/store');
    const { useLayoutEditor } = await import('../../features/layout/use-layout-editor');
    const initialProject = useAppStore.getState().project;
    resetStoreFn = () => useAppStore.getState().setProject(initialProject);

    const layoutInit: DcLayout = withColo(newLayout('dc-noop', 'No-Op Check'), {
      rows: [newRow('r1', 'Row 1')],
      aisles: [newAisle('a1')],
      sequence: ['r1', 'a1'],
      trays: [newTray('t1', 'a1'), newFloatingTray('ft1', 'r1', 'a1', 2000)],
      facilities: [newFacility('pdu-1', 'pdu', 0, 0, 'PDU 1')],
      doors: [{ id: 'door-1', name: 'Entry', wall: 'south', offsetMm: 18800, widthMm: 1200, kind: 'entry' }],
    });
    useAppStore.getState().setProject({ ...emptyProject(), layouts: [layoutInit] });

    let capturedEditor!: LayoutEditor;
    function Probe() {
      const project = useAppStore((s) => s.project);
      const lib = new Library(SHIPPED_CATALOG, project);
      const layout = project.layouts[0]!;
      capturedEditor = useLayoutEditor(lib, () => undefined, layout, layout.colos[0]!.id);
      return null;
    }

    activeRoot = createRoot(container as unknown as Element);
    act(() => {
      activeRoot!.render(<Probe />);
    });

    expect(useAppStore.getState().past).toHaveLength(0);

    act(() => {
      // Door already at south max offset (20000 - 1200 = 18800): clamping 99999 or moving to 18800 is a no-op.
      capturedEditor.moveDoor('door-1', 'south', 18800);
      capturedEditor.moveDoor('door-1', 'south', 99999);
      capturedEditor.updateElements('doors', ['door-1'], { offsetMm: 99999 });
      // Facility already clamped at (0, 0): moving to (-500, 0) clamps back to (0, 0).
      capturedEditor.moveFacility('pdu-1', -500, 0);
      // Trays & sequence unchanged:
      capturedEditor.moveTray('t1', 'a1');
      capturedEditor.moveFloatingTray('ft1', 2000);
      capturedEditor.setSequence(['r1', 'a1']);
      // Trailing-space row rename & unchanged room/whitespace:
      capturedEditor.updateElements('rows', ['r1'], { name: 'Row 1   ', tileCount: 20 });
      capturedEditor.setRoom({ widthMm: 20000, depthMm: 16000 });
      capturedEditor.setWhitespace(layoutInit.colos[0]!.whitespace);
    });

    expect(useAppStore.getState().past).toHaveLength(0);
    expect(useAppStore.getState().project.layouts[0]).toBe(layoutInit);
  });
});
