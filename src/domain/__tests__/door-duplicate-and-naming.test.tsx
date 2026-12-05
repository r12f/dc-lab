import { useState } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { SHIPPED_CATALOG } from './catalog-fixture';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { newLayout } from '../layout/factory';
import type { LayoutSelection } from '../../features/layout/selection';

interface FakeDomEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented: boolean;
  key?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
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
    return this.props.get(name) ?? '';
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
  protected captureListeners = new Map<string, Listener[]>();
  protected bubbleListeners = new Map<string, Listener[]>();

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
    for (let cur = other; cur; cur = cur.parentNode) {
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
    const map = capture ? this.captureListeners : this.bubbleListeners;
    const list = map.get(type) ?? [];
    list.push(fn);
    map.set(type, list);
  }

  removeEventListener(type: string, fn: Listener, opts?: boolean | { capture?: boolean }): void {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const map = capture ? this.captureListeners : this.bubbleListeners;
    const list = map.get(type);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  }

  invokeListeners(type: string, capture: boolean, ev: FakeDomEvent): void {
    const map = capture ? this.captureListeners : this.bubbleListeners;
    for (const fn of [...(map.get(type) ?? [])]) fn(ev);
  }

  dispatch(type: string, init: Partial<FakeDomEvent> = {}): FakeDomEvent {
    const chain: FakeNode[] = [];
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
    for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) chain.push(cur);
    let stopped = false;
    const ev: FakeDomEvent = {
      type,
      bubbles: init.bubbles ?? true,
      cancelable: init.cancelable ?? true,
      defaultPrevented: false,
      key: init.key,
      ctrlKey: init.ctrlKey ?? false,
      metaKey: init.metaKey ?? false,
      shiftKey: init.shiftKey ?? false,
      altKey: init.altKey ?? false,
      target: init.target ?? this,
      srcElement: init.target ?? this,
      currentTarget: null,
      preventDefault() {
        if (this.cancelable) this.defaultPrevented = true;
      },
      stopPropagation() {
        stopped = true;
      },
    };
    for (let i = chain.length - 1; i >= 0 && !stopped; i -= 1) {
      ev.currentTarget = chain[i]!;
      chain[i]!.invokeListeners(type, true, ev);
    }
    if (ev.bubbles) {
      for (let i = 0; i < chain.length && !stopped; i += 1) {
        ev.currentTarget = chain[i]!;
        chain[i]!.invokeListeners(type, false, ev);
      }
    } else if (!stopped) {
      ev.currentTarget = this;
      this.invokeListeners(type, false, ev);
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
  className = '';
  type = '';
  placeholder = '';
  dataset: Record<string, string> = {};
  oninput: unknown = null;
  onchange: unknown = null;
  readonly style = new FakeStyle();
  disabled = false;
  private _selected = false;
  private _value = '';
  private _defaultValue = '';
  private attrs = new Map<string, string>();

  constructor(tag: string, ownerDocument: FakeDocument) {
    const normalized = tag.toUpperCase();
    super(1, normalized, ownerDocument);
    this.tagName = normalized;
    this.type = normalized === 'INPUT' ? 'text' : '';
  }

  get selected(): boolean {
    return this._selected;
  }

  set selected(v: boolean) {
    const next = Boolean(v);
    this._selected = next;
    if (next && this.tagName === 'OPTION' && this.parentNode instanceof FakeElement && this.parentNode.tagName === 'SELECT') {
      for (const opt of this.parentNode.options) {
        if (opt !== this) opt._selected = false;
      }
    }
  }

  get defaultValue(): string {
    return this._defaultValue;
  }

  set defaultValue(v: string) {
    this._defaultValue = String(v);
    if (!this._value) this._value = this._defaultValue;
  }

  get value(): string {
    if (this.tagName === 'SELECT') {
      const sel = this.options.find((o) => o.selected) ?? this.options[0];
      return sel ? sel.value : this._value;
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

  get options(): FakeElement[] {
    return this.childNodes.filter((c): c is FakeElement => c instanceof FakeElement && c.tagName === 'OPTION');
  }

  get attributes(): Array<{ name: string; value: string }> {
    return [...this.attrs.entries()].map(([name, value]) => ({ name, value }));
  }

  getAttributeNames(): string[] {
    return [...this.attrs.keys()];
  }

  setAttribute(name: string, value: string): void {
    const str = String(value);
    this.attrs.set(name, str);
    if (name === 'class') this.className = str;
    else if (name === 'disabled') this.disabled = true;
    else if (name === 'type') this.type = str;
    else if (name === 'value') this._value = str;
    else if (name === 'placeholder') this.placeholder = str;
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === 'class') this.className = '';
    else if (name === 'disabled') this.disabled = false;
    else if (name === 'placeholder') this.placeholder = '';
  }

  closest(selector: string): FakeElement | null {
    const want = selector.toUpperCase();
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
    for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) {
      if (cur instanceof FakeElement && cur.tagName === want) return cur;
    }
    return null;
  }

  focus(): void {
    this.ownerDocument.activeElement = this;
    this.dispatch('focus', { bubbles: false });
    this.dispatch('focusin', { bubbles: true });
  }

  blur(): void {
    if (this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
    this.dispatch('blur', { bubbles: false });
    this.dispatch('focusout', { bubbles: true });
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

class FakeDocument extends FakeNode {
  readonly body: FakeElement;
  readonly documentElement: FakeElement;
  activeElement: FakeElement | null = null;
  oninput: unknown = null;
  onchange: unknown = null;
  readonly defaultView: Record<string, unknown>;
  private winListeners = new Map<string, Listener[]>();

  constructor() {
    super(9, '#document', null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
    this.activeElement = this.body;
    this.defaultView = {
      document: this,
      Node: FakeNode,
      HTMLElement: FakeElement,
      HTMLInputElement: FakeElement,
      HTMLSelectElement: FakeElement,
      HTMLTextAreaElement: FakeElement,
      HTMLIFrameElement: FakeIFrameElement,
      addEventListener: (type: string, fn: Listener) => {
        const list = this.winListeners.get(type) ?? [];
        list.push(fn);
        this.winListeners.set(type, list);
      },
      removeEventListener: (type: string, fn: Listener) => {
        const list = this.winListeners.get(type);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      },
      dispatchWindowKey: (key: string, init: Partial<FakeDomEvent> = {}) => {
        const ev: FakeDomEvent = {
          type: 'keydown',
          bubbles: true,
          cancelable: true,
          defaultPrevented: false,
          key,
          ctrlKey: init.ctrlKey ?? false,
          metaKey: init.metaKey ?? false,
          shiftKey: init.shiftKey ?? false,
          altKey: init.altKey ?? false,
          target: this.activeElement,
          srcElement: this.activeElement,
          currentTarget: null,
          preventDefault() {
            if (this.cancelable) this.defaultPrevented = true;
          },
          stopPropagation() {},
        };
        for (const fn of [...(this.winListeners.get('keydown') ?? [])]) fn(ev);
        return ev;
      },
    };
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  createElementNS(_ns: string, tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  createTextNode(text: string): FakeText {
    return new FakeText(text, this);
  }
}

describe('DC Layout UI door duplication and unique Door N naming', () => {
  let activeRoot: Root | null = null;
  let actFn: typeof import('react').act | null = null;
  const g = globalThis as Record<string, unknown>;
  const prevStorage = g.localStorage;

  afterEach(async () => {
    if (activeRoot && actFn) {
      await actFn(async () => {
        activeRoot!.unmount();
      });
      activeRoot = null;
    }
    await new Promise((r) => setTimeout(r, 0));
    if (g.localStorage) {
      const { useAppStore } = await import('../../state/store');
      useAppStore.getState().setProject(emptyProject());
    }
    if (prevStorage === undefined) delete g.localStorage;
    else g.localStorage = prevStorage;
    delete g.document;
    delete g.window;
    delete g.Node;
    delete g.HTMLElement;
    delete g.HTMLInputElement;
    delete g.HTMLSelectElement;
    delete g.HTMLTextAreaElement;
    delete g.HTMLIFrameElement;
    delete g.IS_REACT_ACT_ENVIRONMENT;
  });

  it('preserves Kind, Opens, Wall, Width mm, and sequential custom Name across Toolbar Duplicate, Inspector Duplicate, Ctrl+D, and Delete + Add Door', async () => {
    const mem = new Map<string, string>();
    g.localStorage = {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => {
        mem.set(k, String(v));
      },
      removeItem: (k: string) => {
        mem.delete(k);
      },
      clear: () => mem.clear(),
    };

    const doc = new FakeDocument();
    g.IS_REACT_ACT_ENVIRONMENT = true;
    g.document = doc;
    g.window = doc.defaultView;
    g.Node = FakeNode;
    g.HTMLElement = FakeElement;
    g.HTMLInputElement = FakeElement;
    g.HTMLSelectElement = FakeElement;
    g.HTMLTextAreaElement = FakeElement;
    g.HTMLIFrameElement = FakeIFrameElement;

    const { act } = await import('react');
    actFn = act;
    const { createRoot } = await import('react-dom/client');
    const { useAppStore } = await import('../../state/store');
    const { LayoutCanvas } = await import('../../features/layout/layout-canvas');
    const { LayoutInspector } = await import('../../features/layout/layout-inspector');
    const { LayoutToolbar } = await import('../../features/layout/layout-toolbar');
    const { useLayoutEditor } = await import('../../features/layout/use-layout-editor');
    const { useLayoutShortcuts } = await import('../../features/layout/use-layout-shortcuts');

    const initLayout = newLayout('dc-1', 'New DC layout');
    useAppStore.getState().setProject({ ...emptyProject(), layouts: [initLayout] });

    let selectExternal!: (sel: LayoutSelection | undefined) => void;

    function Harness() {
      const project = useAppStore((s) => s.project);
      const lib = new Library(SHIPPED_CATALOG, project);
      const layout = project.layouts[0]!;
      const coloId = layout.colos[0]!.id;
      const editor = useLayoutEditor(lib, () => undefined, layout, coloId);
      const [sel, setSel] = useState<LayoutSelection | undefined>(undefined);
      selectExternal = setSel;
      useLayoutShortcuts(editor, sel, setSel, true);
      return (
        <div>
          <div className="toolbar-host">
            <LayoutToolbar layout={layout} coloId={coloId} editor={editor} selection={sel} onSelect={setSel} />
          </div>
          <div className="canvas-host">
            <LayoutCanvas lib={lib} designs={() => undefined} layout={layout} coloId={coloId} editor={editor} selection={sel} onSelect={setSel} />
          </div>
          <div className="inspector-host">
            <LayoutInspector lib={lib} designs={() => undefined} layout={layout} coloId={coloId} editor={editor} selection={sel} onSelect={setSel} />
          </div>
        </div>
      );
    }

    const container = doc.createElement('div');
    doc.body.appendChild(container);
    activeRoot = createRoot(container as unknown as Element);

    await act(async () => {
      activeRoot!.render(<Harness />);
    });

    const nativeValueSetter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!;
    const inspectorHost = container.queryAll((el) => el.className === 'inspector-host')[0]!;
    const toolbarHost = container.queryAll((el) => el.className === 'toolbar-host')[0]!;
    const canvasHost = container.queryAll((el) => el.className === 'canvas-host')[0]!;

    const findControlIn = (host: FakeElement, tag: string, labelText: string): FakeElement => {
      const label = host.queryAll(
        (el) => el.tagName === 'LABEL' && (el.firstChild?.textContent ?? '').trim() === labelText,
      );
      // LayoutInspector has "Name" for Layout and "Name" inside Selection > DoorForm; pick the last matching control in DoorForm.
      const targetLabel = label.at(-1);
      if (!targetLabel) throw new Error(`Missing label "${labelText}"`);
      const ctrl = targetLabel.queryAll((el) => el.tagName === tag)[0];
      if (!ctrl) throw new Error(`Missing <${tag}> in label "${labelText}"`);
      return ctrl;
    };

    const clickButtonIn = (host: FakeElement, text: string) => {
      const btn = host.queryAll(
        (el) => el.tagName === 'BUTTON' && (el.firstChild?.textContent?.trim() === text || el.textContent.trim() === text),
      )[0];
      if (!btn) throw new Error(`Missing button "${text}"`);
      act(() => {
        btn.dispatch('click');
      });
    };

    const commitInput = (input: FakeElement, next: string) => {
      act(() => {
        input.focus();
        nativeValueSetter.call(input, next);
        input.dispatch('input');
        input.dispatch('change');
        input.blur();
      });
    };

    const commitSelect = (select: FakeElement, next: string) => {
      act(() => {
        select.focus();
        nativeValueSetter.call(select, next);
        select.dispatch('change');
        select.blur();
      });
    };

    const svgDoorTexts = () =>
      canvasHost
        .queryAll((el) => el.tagName === 'TEXT')
        .map((el) => el.textContent.trim())
        .filter(Boolean);

    // 1. + Add ▾ -> Door creates "Entry" on South wall (Kind = entry).
    clickButtonIn(toolbarHost, '+ Add ▾');
    const doorMenuItem = toolbarHost.queryAll(
      (el) => el.tagName === 'BUTTON' && el.firstChild?.textContent === 'Door',
    )[0]!;
    act(() => {
      doorMenuItem.dispatch('click');
    });

    // 2. Configure Name = "Cargo Entry", Opens = "out", Width mm = "2400".
    commitInput(findControlIn(inspectorHost, 'INPUT', 'Name'), 'Cargo Entry');
    commitSelect(findControlIn(inspectorHost, 'SELECT', 'Opens'), 'out');
    commitInput(findControlIn(inspectorHost, 'INPUT', 'Width mm'), '2400');

    expect(svgDoorTexts()).toContain('ENTRY · Cargo Entry');

    // 3. Click Duplicate in layout.canvas.actions -> "Cargo Entry 2" keeps Kind = entry, Opens = out, Wall = south, Width mm = 2400, Offset = 12800.
    clickButtonIn(toolbarHost, 'Duplicate');
    expect(findControlIn(inspectorHost, 'INPUT', 'Name').value).toBe('Cargo Entry 2');
    expect(findControlIn(inspectorHost, 'SELECT', 'Kind').value).toBe('entry');
    expect(findControlIn(inspectorHost, 'SELECT', 'Opens').value).toBe('out');
    expect(findControlIn(inspectorHost, 'SELECT', 'Wall').value).toBe('south');
    expect(findControlIn(inspectorHost, 'INPUT', 'Offset mm (of 20000)').value).toBe('12800');
    expect(findControlIn(inspectorHost, 'INPUT', 'Width mm').value).toBe('2400');
    expect(svgDoorTexts()).toEqual(expect.arrayContaining(['ENTRY · Cargo Entry', 'ENTRY · Cargo Entry 2']));

    // 4. Click Duplicate in layout.right.inspector (ElementPanel) -> "Cargo Entry 3" keeps Kind = entry, Opens = out, Offset = 16200.
    clickButtonIn(inspectorHost, 'Duplicate');
    expect(findControlIn(inspectorHost, 'INPUT', 'Name').value).toBe('Cargo Entry 3');
    expect(findControlIn(inspectorHost, 'SELECT', 'Kind').value).toBe('entry');
    expect(findControlIn(inspectorHost, 'SELECT', 'Opens').value).toBe('out');
    expect(findControlIn(inspectorHost, 'INPUT', 'Offset mm (of 20000)').value).toBe('16200');

    // 4b. Press Ctrl+D -> "Cargo Entry 4" keeps Kind = entry, Opens = out, Width mm = 2400, Offset clamped to 17600.
    act(() => {
      doc.activeElement = doc.body;
      (doc.defaultView as { dispatchWindowKey: (k: string, i: Partial<FakeDomEvent>) => void }).dispatchWindowKey('d', {
        ctrlKey: true,
      });
    });
    expect(findControlIn(inspectorHost, 'INPUT', 'Name').value).toBe('Cargo Entry 4');
    expect(findControlIn(inspectorHost, 'SELECT', 'Kind').value).toBe('entry');
    expect(findControlIn(inspectorHost, 'SELECT', 'Opens').value).toBe('out');
    expect(findControlIn(inspectorHost, 'INPUT', 'Offset mm (of 20000)').value).toBe('17600');

    // 5. Add a default Door N exit door, delete earlier doors so only "Door 2" remains, then click + Add ▾ -> Door:
    //    must name the new door "Door 3" rather than a duplicate "Door 2".
    const curDoors = useAppStore.getState().project.layouts[0]!.colos[0]!.doors;
    act(() => {
      selectExternal({ kind: 'door', ids: [curDoors[0]!.id, curDoors[1]!.id, curDoors[2]!.id] });
    });
    clickButtonIn(toolbarHost, 'Delete');

    // Now only "Cargo Entry 4" remains (1 door) -> + Add ▾ -> Door creates "Door 2".
    clickButtonIn(toolbarHost, '+ Add ▾');
    act(() => {
      toolbarHost.queryAll((el) => el.tagName === 'BUTTON' && el.firstChild?.textContent === 'Door')[0]!.dispatch('click');
    });
    expect(findControlIn(inspectorHost, 'INPUT', 'Name').value).toBe('Door 2');

    // Delete "Cargo Entry 4" so ONLY "Door 2" remains in C01, then click + Add ▾ -> Door -> must create "Door 3"!
    const remainingCargo = useAppStore.getState().project.layouts[0]!.colos[0]!.doors.find((d) => d.name === 'Cargo Entry 4')!;
    act(() => {
      selectExternal({ kind: 'door', ids: [remainingCargo.id] });
    });
    clickButtonIn(toolbarHost, 'Delete');
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.doors.map((d) => d.name)).toEqual(['Door 2']);

    clickButtonIn(toolbarHost, '+ Add ▾');
    act(() => {
      toolbarHost.queryAll((el) => el.tagName === 'BUTTON' && el.firstChild?.textContent === 'Door')[0]!.dispatch('click');
    });
    expect(findControlIn(inspectorHost, 'INPUT', 'Name').value).toBe('Door 3');
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.doors.map((d) => d.name)).toEqual(['Door 2', 'Door 3']);
    expect(svgDoorTexts().filter((t) => t.startsWith('Door '))).toEqual(['Door 2', 'Door 3']);
  });
});
