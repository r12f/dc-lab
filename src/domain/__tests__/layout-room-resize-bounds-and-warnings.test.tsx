import { act, useState } from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { SHIPPED_CATALOG } from './catalog-fixture';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { addDoor } from '../layout/doors';
import { newAisle, newFacility, newFloatingTray, newLayout, newRow, newTray, withColo } from '../layout/factory';
import { floorWarnings } from '../layout/floor-plan';
import { resizeRoom } from '../layout/geometry';
import type { DcLayout } from '../layout/types';
import { useAppStore } from '../../state/store';
import { LayoutCanvas } from '../../features/layout/layout-canvas';
import { LayoutInspector } from '../../features/layout/layout-inspector';
import type { LayoutSelection } from '../../features/layout/selection';
import { useLayoutEditor } from '../../features/layout/use-layout-editor';
import { paint } from '../../theme/paint';

interface FakeDomEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented: boolean;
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
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, capture });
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
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
    for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) chain.push(cur);
    let stopped = false;
    const ev: FakeDomEvent = {
      type,
      bubbles: init.bubbles ?? true,
      cancelable: init.cancelable ?? true,
      defaultPrevented: false,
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
    for (let i = chain.length - 1; i >= 0 && !stopped; i -= 1) {
      ev.currentTarget = chain[i];
      chain[i].invokeListeners(type, true, ev);
    }
    for (let i = 0; i < chain.length && !stopped; i += 1) {
      ev.currentTarget = chain[i];
      chain[i].invokeListeners(type, false, ev);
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
  oninput: unknown = null;
  onchange: unknown = null;
  readonly style = new FakeStyle();
  disabled = false;
  selected = false;
  private _value = '';
  private attrs = new Map<string, string>();

  constructor(tag: string, ownerDocument: FakeDocument) {
    const normalized = tag.toUpperCase();
    super(1, normalized, ownerDocument);
    this.tagName = normalized;
    this.type = normalized === 'INPUT' ? 'text' : '';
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
      for (const o of this.options) {
        o.selected = o.value === str;
      }
    }
  }

  get options(): FakeElement[] {
    return this.childNodes.filter((c): c is FakeElement => c instanceof FakeElement && c.tagName === 'OPTION');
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

  constructor() {
    super(9, '#document', null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
    this.defaultView = {
      document: this,
      Node: FakeNode,
      HTMLElement: FakeElement,
      HTMLInputElement: FakeElement,
      HTMLSelectElement: FakeElement,
      HTMLIFrameElement: FakeIFrameElement,
      addEventListener: () => {},
      removeEventListener: () => {},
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

describe('DC Layout room resize clamping & Rack area / facility / door boundary warnings', () => {
  let activeRoot: Root | null = null;
  const g = globalThis as Record<string, unknown>;
  const initialProject = useAppStore.getState().project;

  afterEach(() => {
    if (activeRoot) {
      act(() => {
        activeRoot!.unmount();
      });
      activeRoot = null;
    }
    useAppStore.getState().setProject(initialProject);
    delete g.document;
    delete g.window;
    delete g.Node;
    delete g.HTMLElement;
    delete g.HTMLInputElement;
    delete g.HTMLSelectElement;
    delete g.HTMLIFrameElement;
    delete g.IS_REACT_ACT_ENVIRONMENT;
  });

  it('re-clamps doors, facilities, and floating trays on resizeRoom and flags out-of-room Rack area / facilities / doors in floorWarnings', () => {
    const withDoor = addDoor(newLayout('l1', 'Hall 1')).layout;
    const base: DcLayout = withColo(withDoor, {
      rows: [newRow('r1', 'Row 1'), newRow('r2', 'Row 2')],
      aisles: [newAisle('a1')],
      sequence: ['r1', 'a1', 'r2'],
      facilities: [{ ...newFacility('pdu-1', 'pdu', 9500, 400, 'PDU 1') }],
      trays: [newFloatingTray('ft-1', 'r1', 'r2', 14800)],
    });
    expect(floorWarnings(base)).toEqual([]);
    expect(base.colos[0]!.doors[0]!.offsetMm).toBe(9400);

    // Shrink room from 20,000 × 16,000 mm to 5,000 × 10,000 mm
    const shrunk = resizeRoom(base, { widthMm: 5000, depthMm: 10000 });
    expect(shrunk.colos[0]!.doors[0]!.offsetMm).toBe(5000 - 1200);
    expect(shrunk.colos[0]!.facilities[0]!.x).toBe(5000 - 1200);
    expect(shrunk.colos[0]!.facilities[0]!.y).toBe(400);
    expect(shrunk.colos[0]!.trays[0]!.y).toBe(10000 - shrunk.colos[0]!.trays[0]!.widthMm);

    const warnings = floorWarnings(shrunk);
    expect(warnings).toContain('Rack area extends outside the room (5000 × 10000 mm)');

    // Canvas highlights out-of-room Rack area dashed border in paint.danger
    const lib = new Library(SHIPPED_CATALOG, emptyProject());
    const noopEditor = {
      setRoom: () => {},
      setWhitespace: () => {},
    } as never;
    const svgHtml = renderToStaticMarkup(
      <LayoutCanvas lib={lib} designs={() => undefined} layout={shrunk} editor={noopEditor} onSelect={() => {}} />,
    );
    expect(svgHtml).toContain(`stroke="${paint.danger}"`);

    // Hand-authored out-of-room facility and out-of-wall door are also flagged by floorWarnings
    const invalidRaw: DcLayout = withColo(base, {
      facilities: [{ ...base.colos[0]!.facilities[0]!, x: 19500 }],
      doors: [{ ...base.colos[0]!.doors[0]!, offsetMm: 19500 }],
    });
    const rawWarns = floorWarnings(invalidRaw);
    expect(rawWarns).toContain('PDU 1 extends outside the room (20000 × 16000 mm)');
    expect(rawWarns).toContain('Door Entry extends outside the south wall (20000 mm)');
  });

  it('clamps FacilityForm X/Y edits inside the room and updates LayoutInspector warnings on Room width mm shrink', async () => {
    const doc = new FakeDocument();
    g.IS_REACT_ACT_ENVIRONMENT = true;
    g.document = doc;
    g.window = doc.defaultView;
    g.Node = FakeNode;
    g.HTMLElement = FakeElement;
    g.HTMLInputElement = FakeElement;
    g.HTMLSelectElement = FakeElement;
    g.HTMLIFrameElement = FakeIFrameElement;

    const { createRoot } = await import('react-dom/client');
    const container = doc.createElement('div');
    doc.body.appendChild(container);
    activeRoot = createRoot(container as unknown as Element);

    const withDoor = addDoor(newLayout('l1', 'Hall 1')).layout;
    const initLayout: DcLayout = withColo(withDoor, {
      rows: [newRow('r1', 'Row 1'), newRow('r2', 'Row 2')],
      aisles: [newAisle('a1')],
      sequence: ['r1', 'a1', 'r2'],
      facilities: [{ ...newFacility('pdu-1', 'pdu', 9500, 400, 'PDU 1') }],
    });
    useAppStore.getState().setProject({ ...emptyProject(), layouts: [initLayout] });

    let setSelExternal!: (sel: LayoutSelection | undefined) => void;

    function Harness() {
      const project = useAppStore((s) => s.project);
      const lib = new Library(SHIPPED_CATALOG, project);
      const layout = project.layouts[0]!;
      const editor = useLayoutEditor(lib, () => undefined, layout);
      const [sel, setSel] = useState<LayoutSelection | undefined>({ kind: 'facility', ids: ['pdu-1'] });
      setSelExternal = setSel;
      return <LayoutInspector lib={lib} designs={() => undefined} layout={layout} editor={editor} selection={sel} onSelect={setSel} />;
    }

    act(() => {
      activeRoot!.render(<Harness />);
    });

    const nativeValueSetter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!;
    const findInputsByLabel = (prefix: string): FakeElement[] =>
      container
        .queryAll((el) => el.tagName === 'LABEL' && (el.firstChild?.textContent ?? '').startsWith(prefix))
        .map((lbl) => lbl.queryAll((el) => el.tagName === 'INPUT')[0]!)
        .filter(Boolean);

    const commitInput = (input: FakeElement, next: string) => {
      act(() => {
        doc.activeElement = input;
        input.dispatch('focusin');
        nativeValueSetter.call(input, next);
        input.dispatch('input');
        input.dispatch('change');
        input.dispatch('focusout');
      });
    };

    // Shrink Room width mm from 20000 to 5000
    const roomWidthInput = findInputsByLabel('Room width mm')[0]!;
    commitInput(roomWidthInput, '5000');

    const afterShrink = useAppStore.getState().project.layouts[0]!;
    expect(afterShrink.colos[0]!.room.widthMm).toBe(5000);
    expect(afterShrink.colos[0]!.doors[0]!.offsetMm).toBe(3800);
    expect(afterShrink.colos[0]!.facilities[0]!.x).toBe(3800);

    // Inspector renders Rack area warning
    const warnTexts = container.queryAll((el) => el.tagName === 'P' && el.className === 'warn').map((el) => el.textContent);
    expect(warnTexts).toContain('Rack area extends outside the room (5000 × 16000 mm)');

    // Typing X mm = 12000 in FacilityForm clamps PDU 1.x to 3800 and snaps input value to 3800 on blur
    const facilityXInput = findInputsByLabel('X mm')[1]!; // [0] is Rack area X mm, [1] is FacilityForm X mm
    commitInput(facilityXInput, '12000');
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.facilities[0]!.x).toBe(3800);
    expect(facilityXInput.value).toBe('3800');

    // Selecting the door shows Offset mm (of 5000) = 3800
    act(() => {
      setSelExternal({ kind: 'door', ids: [afterShrink.colos[0]!.doors[0]!.id] });
    });
    const doorOffsetInput = findInputsByLabel('Offset mm (of 5000)')[0]!;
    expect(doorOffsetInput.value).toBe('3800');
  });

  it('clamps Floating tray Y mm (north edge) inside the room when widening Width mm (single and All trays), in canvas/export SVG, and reverts in 1 Undo', async () => {
    const doc = new FakeDocument();
    g.IS_REACT_ACT_ENVIRONMENT = true;
    g.document = doc;
    g.window = doc.defaultView;
    g.Node = FakeNode;
    g.HTMLElement = FakeElement;
    g.HTMLInputElement = FakeElement;
    g.HTMLSelectElement = FakeElement;
    g.HTMLIFrameElement = FakeIFrameElement;

    const { createRoot } = await import('react-dom/client');
    const container = doc.createElement('div');
    doc.body.appendChild(container);
    activeRoot = createRoot(container as unknown as Element);

    const initLayout: DcLayout = withColo(newLayout('l1', 'Hall 1'), {
      rows: [newRow('r1', 'Row 1'), newRow('r2', 'Row 2')],
      aisles: [newAisle('a1')],
      sequence: ['r1', 'a1', 'r2'],
      trays: [
        newTray('t-aisle', 'a1'),
        newFloatingTray('ft-north', 'r1', 'r2', 2450),
        newFloatingTray('ft-south', 'r1', 'r2', 8000),
      ],
    });
    useAppStore.getState().setProject({ ...emptyProject(), layouts: [initLayout] });
    expect(useAppStore.getState().past).toHaveLength(0);

    let capturedEditor!: ReturnType<typeof useLayoutEditor>;
    function Harness() {
      const project = useAppStore((s) => s.project);
      const lib = new Library(SHIPPED_CATALOG, project);
      const layout = project.layouts[0]!;
      const editor = useLayoutEditor(lib, () => undefined, layout);
      capturedEditor = editor;
      const [sel, setSel] = useState<LayoutSelection | undefined>({ kind: 'tray', ids: ['ft-south'] });
      return (
        <div>
          <LayoutCanvas lib={lib} designs={() => undefined} layout={layout} editor={editor} selection={sel} onSelect={setSel} />
          <LayoutInspector lib={lib} designs={() => undefined} layout={layout} editor={editor} selection={sel} onSelect={setSel} />
        </div>
      );
    }

    act(() => {
      activeRoot!.render(<Harness />);
    });

    const nativeValueSetter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!;
    const findInputsByExactLabel = (exact: string): FakeElement[] =>
      container
        .queryAll((el) => el.tagName === 'LABEL' && (el.firstChild?.textContent ?? '') === exact)
        .map((lbl) => lbl.queryAll((el) => el.tagName === 'INPUT')[0]!)
        .filter(Boolean);

    const commitInput = (input: FakeElement, next: string) => {
      act(() => {
        doc.activeElement = input;
        input.dispatch('focusin');
        nativeValueSetter.call(input, next);
        input.dispatch('input');
        input.dispatch('change');
        input.dispatch('focusout');
      });
    };

    // 1. Place ft-south flush with the 16000 mm south wall at Width mm = 300 (Y mm = 15700).
    const trayYInput = findInputsByExactLabel('Y mm (north edge)')[0]!;
    commitInput(trayYInput, '15700');
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.trays[2]).toMatchObject({
      id: 'ft-south',
      widthMm: 300,
      y: 15700,
    });
    expect(trayYInput.value).toBe('15700');

    // No-op clamp guard: updating y to 99999 or widthMm to 300 records zero extra undo snapshots.
    const pastAfterMove = useAppStore.getState().past.length;
    const refAfterMove = useAppStore.getState().project.layouts[0]!;
    act(() => {
      capturedEditor.updateElements('trays', ['ft-south'], { y: 99999 });
      capturedEditor.updateElements('trays', ['ft-south'], { widthMm: 300 });
    });
    expect(useAppStore.getState().past).toHaveLength(pastAfterMove);
    expect(useAppStore.getState().project.layouts[0]).toBe(refAfterMove);

    // 2. Widen Width mm from 300 to 2400 in Selection ([0] is Rack area Width mm, [1] is TrayForm Width mm).
    const trayWidthInput = findInputsByExactLabel('Width mm')[1]!;
    commitInput(trayWidthInput, '2400');

    const afterWiden = useAppStore.getState().project.layouts[0]!;
    expect(useAppStore.getState().past).toHaveLength(pastAfterMove + 1);
    expect(afterWiden.colos[0]!.trays[2]).toMatchObject({
      id: 'ft-south',
      widthMm: 2400,
      y: 13600,
    });
    expect(trayWidthInput.value).toBe('2400');
    expect(trayYInput.value).toBe('13600');
    expect(floorWarnings(afterWiden)).toEqual([]);

    // Live canvas SVG and standalone Export SVG (`forExport`) both keep every floating-tray rect inside [0, 16000].
    const svgDrawing = container.queryAll((el) => el.tagName === 'SVG' && el.className === 'drawing')[0]!;
    const southTrayRects = svgDrawing.queryAll(
      (el) => el.tagName === 'RECT' && el.getAttribute('y') === '13600' && el.getAttribute('height') === '2400',
    );
    expect(southTrayRects.length).toBeGreaterThan(0);
    const overflowingRects = svgDrawing.queryAll((el) => {
      if (el.tagName !== 'RECT') return false;
      const y = Number(el.getAttribute('y'));
      const h = Number(el.getAttribute('height'));
      return y >= 0 && y + h > 16000;
    });
    expect(overflowingRects).toHaveLength(0);

    const exportLib = new Library(SHIPPED_CATALOG, useAppStore.getState().project);
    const exportSvgHtml = renderToStaticMarkup(
      <LayoutCanvas
        lib={exportLib}
        designs={() => undefined}
        layout={afterWiden}
        zoom={1}
        forExport
        editor={capturedEditor}
        onSelect={() => {}}
      />,
    );
    expect(exportSvgHtml).toContain('y="13600"');
    expect(exportSvgHtml).toContain('height="2400"');
    expect(exportSvgHtml).not.toContain('y="15700"');

    // 3. Single Undo reverts both widthMm (300) and y (15700) together.
    act(() => {
      capturedEditor.undo();
    });
    expect(useAppStore.getState().past).toHaveLength(pastAfterMove);
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.trays[2]).toMatchObject({
      id: 'ft-south',
      widthMm: 300,
      y: 15700,
    });
    expect(trayWidthInput.value).toBe('300');
    expect(trayYInput.value).toBe('15700');

    // 4. Batch widening via `All trays (3)` (overhead aisle tray + non-100mm north floating tray + south floating tray):
    const allTraysBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === 'All trays (3)')[0]!;
    act(() => {
      allTraysBtn.dispatch('click');
    });
    const batchWidthInput = findInputsByExactLabel('Width mm')[1]!;
    commitInput(batchWidthInput, '2400');

    const afterBatch = useAppStore.getState().project.layouts[0]!;
    expect(useAppStore.getState().past).toHaveLength(pastAfterMove + 1);
    expect(afterBatch.colos[0]!.trays).toMatchObject([
      { id: 't-aisle', widthMm: 2400, overId: 'a1' },
      { id: 'ft-north', widthMm: 2400, y: 2450 },
      { id: 'ft-south', widthMm: 2400, y: 13600 },
    ]);
    expect(floorWarnings(afterBatch)).toEqual([]);

    // Single Undo reverts all 3 trays at once.
    act(() => {
      capturedEditor.undo();
    });
    expect(useAppStore.getState().past).toHaveLength(pastAfterMove);
    expect(useAppStore.getState().project.layouts[0]!.colos[0]!.trays).toMatchObject([
      { id: 't-aisle', widthMm: 600, overId: 'a1' },
      { id: 'ft-north', widthMm: 300, y: 2450 },
      { id: 'ft-south', widthMm: 300, y: 15700 },
    ]);
  });
});
