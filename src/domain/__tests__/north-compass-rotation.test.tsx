import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { DcCanvas } from '../../features/layout/dc-canvas';
import { LayoutCanvas } from '../../features/layout/layout-canvas';
import type { LayoutEditor } from '../../features/layout/use-layout-editor';
import { addDoor } from '../layout/doors';
import { newColo, newLayout, newRow } from '../layout/factory';
import { updateColo, type DcLayout, type ViewRotation } from '../layout/types';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';

const noopEditor = {
  addRow: () => undefined,
  addAisle: () => undefined,
  addCrossAisle: () => undefined,
  addTray: () => undefined,
  addFloating: () => undefined,
  moveFloatingTray: () => {},
  addFacility: () => undefined,
  updateElement: () => {},
  updateElements: () => {},
  duplicate: () => [],
  removeElement: () => {},
  removeElements: () => {},
  reorder: () => {},
  setSequence: () => {},
  moveTray: () => {},
  moveFacility: () => {},
  assign: () => undefined,
  assignTiles: () => ({ layout: newLayout('x', 'X'), ids: [], skipped: [] }),
  duplicateRacks: () => ({ layout: newLayout('x', 'X'), ids: [], skipped: [] }),
  unassign: () => {},
  unassignAll: () => {},
  moveRacks: () => undefined,
  changeDesign: () => ({ changed: 0, skipped: [] }),
  relabel: () => {},
  setServes: () => {},
  setRoom: () => {},
  setColoRoomById: () => {},
  setWhitespace: () => {},
  rename: () => {},
  addColo: () => undefined,
  duplicateColos: () => [],
  removeColos: () => {},
  moveColo: () => {},
  moveColos: () => {},
  renameColo: () => {},
  renameColoById: () => {},
  setColoPowerBudget: () => {},
  setColoPowerBudgetById: () => {},
  setColosPowerBudget: () => {},
  setColoPosition: () => {},
  setFacilityLinks: () => {},
  rotateView: () => {},
  addDoor: () => undefined,
  moveDoor: () => {},
  setCrossCables: () => {},
  pickBomItem: () => {},
  setSiAdjustable: () => {},
  undo: () => {},
  redo: () => {},
} satisfies LayoutEditor;

type Mat2D = readonly [number, number, number, number, number, number];

const IDENTITY_MAT: Mat2D = [1, 0, 0, 1, 0, 0];

function mulMat(m1: Mat2D, m2: Mat2D): Mat2D {
  const [a1, b1, c1, d1, e1, f1] = m1;
  const [a2, b2, c2, d2, e2, f2] = m2;
  return [
    a1 * a2 + c1 * b2,
    b1 * a2 + d1 * b2,
    a1 * c2 + c1 * d2,
    b1 * c2 + d1 * d2,
    a1 * e2 + c1 * f2 + e1,
    b1 * e2 + d1 * f2 + f1,
  ];
}

function parseSvgTransform(attr: string | undefined): Mat2D {
  if (!attr) return IDENTITY_MAT;
  let cur = IDENTITY_MAT;
  const opRe = /(translate|scale|rotate)\(([^)]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = opRe.exec(attr)) !== null) {
    const kind = m[1]!;
    const nums = m[2]!.trim().split(/[\s,]+/).map(Number);
    if (kind === 'translate') {
      const tx = nums[0] ?? 0;
      const ty = nums[1] ?? 0;
      cur = mulMat(cur, [1, 0, 0, 1, tx, ty]);
    } else if (kind === 'scale') {
      const sx = nums[0] ?? 1;
      const sy = nums[1] ?? sx;
      cur = mulMat(cur, [sx, 0, 0, sy, 0, 0]);
    } else if (kind === 'rotate') {
      const deg = nums[0] ?? 0;
      const cx = nums[1] ?? 0;
      const cy = nums[2] ?? 0;
      const rad = (deg * Math.PI) / 180;
      const cos = Math.abs(Math.cos(rad)) < 1e-12 ? 0 : Math.cos(rad);
      const sin = Math.abs(Math.sin(rad)) < 1e-12 ? 0 : Math.sin(rad);
      let rot: Mat2D = [cos, sin, -sin, cos, 0, 0];
      if (cx !== 0 || cy !== 0) {
        rot = mulMat(mulMat([1, 0, 0, 1, cx, cy], rot), [1, 0, 0, 1, -cx, -cy]);
      }
      cur = mulMat(cur, rot);
    }
  }
  return cur;
}

function applyMat(m: Mat2D, x: number, y: number): { x: number; y: number } {
  const [a, b, c, d, e, f] = m;
  return { x: a * x + c * y + e, y: b * x + d * y + f };
}

function normalizeVec(dx: number, dy: number): { dx: number; dy: number } {
  const len = Math.hypot(dx, dy);
  expect(len).toBeGreaterThan(0);
  const nx = dx / len;
  const ny = dy / len;
  return {
    dx: Math.abs(nx) < 1e-9 ? 0 : nx,
    dy: Math.abs(ny) < 1e-9 ? 0 : ny,
  };
}

interface CompassGeometry {
  viewBox: { x: number; y: number; w: number; h: number };
  planMat: Mat2D;
  compassMat: Mat2D;
  textMat: Mat2D;
  arrowUnitVec: { dx: number; dy: number };
  planNorthUnitVec: { dx: number; dy: number };
  tipSvg: { x: number; y: number };
  notchSvg: { x: number; y: number };
  labelCenterSvg: { x: number; y: number };
  labelRightUnitVec: { dx: number; dy: number };
  labelDownUnitVec: { dx: number; dy: number };
}

function extractCompassAndPlanGeometry(svgMarkup: string): CompassGeometry {
  const vbMatch = svgMarkup.match(/viewBox="([^"]+)"/);
  expect(vbMatch).not.toBeNull();
  const vbParts = vbMatch![1]!.trim().split(/\s+/).map(Number);
  const viewBox = { x: vbParts[0]!, y: vbParts[1]!, w: vbParts[2]!, h: vbParts[3]! };

  const planMatch = svgMarkup.match(/<g data-plan=""(?:\s+transform="([^"]+)")?>/);
  expect(planMatch).not.toBeNull();
  const planMat = parseSvgTransform(planMatch![1]);

  const compassMatch = svgMarkup.match(
    /<g(?:[^>]*?\s)?transform="([^"]+)"[^>]*><path d="M0,-200 L90,60 L0,10 L-90,60 Z"[^>]*?(?:\/>|><\/path>)<text([^>]*)>N<\/text><\/g>/,
  );
  expect(compassMatch).not.toBeNull();
  const compassMat = parseSvgTransform(compassMatch![1]);
  const textAttrs = compassMatch![2]!;
  const textTfMatch = textAttrs.match(/transform="([^"]+)"/);
  const textLocalMat = parseSvgTransform(textTfMatch?.[1]);
  const textMat = mulMat(compassMat, textLocalMat);

  const notchSvg = applyMat(compassMat, 0, 10);
  const tipSvg = applyMat(compassMat, 0, -200);
  const arrowUnitVec = normalizeVec(tipSvg.x - notchSvg.x, tipSvg.y - notchSvg.y);

  const planSouthPt = applyMat(planMat, 1000, 2000);
  const planNorthPt = applyMat(planMat, 1000, 1000);
  const planNorthUnitVec = normalizeVec(planNorthPt.x - planSouthPt.x, planNorthPt.y - planSouthPt.y);

  const labelCenterSvg = applyMat(textMat, 0, 160);
  const labelRightPt = applyMat(textMat, 100, 160);
  const labelDownPt = applyMat(textMat, 0, 260);
  const labelRightUnitVec = normalizeVec(labelRightPt.x - labelCenterSvg.x, labelRightPt.y - labelCenterSvg.y);
  const labelDownUnitVec = normalizeVec(labelDownPt.x - labelCenterSvg.x, labelDownPt.y - labelCenterSvg.y);

  return {
    viewBox,
    planMat,
    compassMat,
    textMat,
    arrowUnitVec,
    planNorthUnitVec,
    tipSvg,
    notchSvg,
    labelCenterSvg,
    labelRightUnitVec,
    labelDownUnitVec,
  };
}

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

    const path: FakeNode[] = [];
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
    for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) {
      path.push(cur);
    }
    for (let i = path.length - 1; i >= 0 && !stopped; i--) {
      const node = path[i]!;
      ev.currentTarget = node;
      for (const fn of [...(node.captureListeners.get(type) ?? [])]) {
        fn(ev);
        if (stopped) break;
      }
    }
    if (!stopped) {
      const top = bubbles ? path.length : 1;
      for (let i = 0; i < top && !stopped; i++) {
        const node = path[i]!;
        ev.currentTarget = node;
        for (const fn of [...(node.bubbleListeners.get(type) ?? [])]) {
          fn(ev);
          if (stopped) break;
        }
      }
    }
    return ev;
  }
}

class FakeText extends FakeNode {
  data: string;
  constructor(data: string, ownerDocument: FakeDocument) {
    super(3, '#text', ownerDocument);
    this.data = data;
  }
  override get textContent(): string {
    return this.data;
  }
  override set textContent(v: string) {
    this.data = String(v);
  }
  get nodeValue(): string {
    return this.data;
  }
  set nodeValue(v: string) {
    this.data = String(v);
  }
}

class FakeElement extends FakeNode {
  readonly tagName: string;
  readonly namespaceURI: string;
  readonly style = new FakeStyle();
  readonly classList = new FakeClassList();
  protected attrs = new Map<string, string>();
  clientWidth = 1280;
  clientHeight = 900;
  scrollLeft = 0;
  scrollTop = 0;
  disabled = false;

  constructor(tagName: string, namespaceURI: string, ownerDocument: FakeDocument) {
    const isHtml = namespaceURI === 'http://www.w3.org/1999/xhtml';
    super(1, isHtml ? tagName.toUpperCase() : tagName, ownerDocument);
    this.tagName = isHtml ? tagName.toUpperCase() : tagName;
    this.namespaceURI = namespaceURI;
  }

  get className(): string {
    return this.attrs.get('class') ?? '';
  }

  set className(v: string) {
    this.setAttribute('class', String(v));
  }

  get id(): string {
    return this.attrs.get('id') ?? '';
  }

  set id(v: string) {
    this.setAttribute('id', String(v));
  }

  setAttribute(name: string, value: string): void {
    const str = String(value);
    this.attrs.set(name, str);
    if (name === 'class') this.classList.syncFrom(str);
  }

  setAttributeNS(_ns: string | null, name: string, value: string): void {
    this.setAttribute(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === 'class') this.classList.syncFrom('');
  }

  removeAttributeNS(_ns: string | null, name: string): void {
    this.removeAttribute(name);
  }

  get viewBox(): { baseVal: { x: number; y: number; width: number; height: number } } {
    const raw = this.attrs.get('viewBox') ?? '0 0 0 0';
    const [x = 0, y = 0, width = 0, height = 0] = raw.trim().split(/\s+/).map(Number);
    return { baseVal: { x, y, width, height } };
  }

  cloneNode(deep = false): FakeElement {
    const copy = new FakeElement(
      this.namespaceURI === 'http://www.w3.org/1999/xhtml' ? this.tagName.toLowerCase() : this.tagName,
      this.namespaceURI,
      this.ownerDocument,
    );
    for (const [k, v] of this.attrs) copy.setAttribute(k, v);
    if (deep) {
      for (const ch of this.childNodes) {
        if (ch instanceof FakeElement) copy.appendChild(ch.cloneNode(true));
        else if (ch instanceof FakeText) copy.appendChild(new FakeText(ch.data, this.ownerDocument));
      }
    }
    return copy;
  }

  queryAll(pred: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    const visit = (node: FakeNode) => {
      for (const ch of node.childNodes) {
        if (ch instanceof FakeElement) {
          if (pred(ch)) out.push(ch);
          visit(ch);
        }
      }
    };
    visit(this);
    return out;
  }

  querySelectorAll(selector: string): FakeElement[] {
    if (selector === 'svg') {
      return this.queryAll((el) => el.tagName === 'svg');
    }
    if (selector === '[data-export="skip"]') {
      return this.queryAll((el) => el.getAttribute('data-export') === 'skip');
    }
    if (selector === '[data-plan]') {
      return this.queryAll((el) => el.hasAttribute('data-plan'));
    }
    return [];
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  click(): void {
    if (!this.disabled) this.dispatch('click', { button: 0, buttons: 0 });
  }

  serializeXml(): string {
    const tag = this.namespaceURI === 'http://www.w3.org/1999/xhtml' ? this.tagName.toLowerCase() : this.tagName;
    const attrStr = [...this.attrs.entries()]
      .map(([k, v]) => `${k}="${v.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"`)
      .join(' ');
    const open = attrStr ? `<${tag} ${attrStr}` : `<${tag}`;
    if (this.childNodes.length === 0) return `${open}/>`;
    const inner = this.childNodes
      .map((c) => {
        if (c instanceof FakeElement) return c.serializeXml();
        if (c instanceof FakeText) return c.data.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        return '';
      })
      .join('');
    return `${open}>${inner}</${tag}>`;
  }
}

class FakeDocument extends FakeNode {
  readonly documentElement: FakeElement;
  readonly body: FakeElement;
  activeElement: FakeElement | null = null;

  constructor() {
    super(9, '#document', undefined as unknown as FakeDocument);
    this.ownerDocument = this;
    this.documentElement = new FakeElement('html', 'http://www.w3.org/1999/xhtml', this);
    this.body = new FakeElement('body', 'http://www.w3.org/1999/xhtml', this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, 'http://www.w3.org/1999/xhtml', this);
  }

  createElementNS(ns: string, tag: string): FakeElement {
    return new FakeElement(tag, ns, this);
  }

  createTextNode(data: string): FakeText {
    return new FakeText(data, this);
  }
}

const EXPECTED_SCREEN_NORTH: Record<ViewRotation, { dx: number; dy: number }> = {
  0: { dx: 0, dy: -1 },
  90: { dx: 1, dy: 0 },
  180: { dx: 0, dy: 1 },
  270: { dx: -1, dy: 0 },
};

function assertCompassMatchesPlanNorth(svgMarkup: string, rotation: ViewRotation): CompassGeometry {
  const g = extractCompassAndPlanGeometry(svgMarkup);
  const expected = EXPECTED_SCREEN_NORTH[rotation];
  expect(g.planNorthUnitVec).toEqual(expected);
  expect(g.arrowUnitVec).toEqual(expected);

  // `N` caption stays upright on screen (+x right, +y down) at every view rotation.
  expect(g.labelRightUnitVec).toEqual({ dx: 1, dy: 0 });
  expect(g.labelDownUnitVec).toEqual({ dx: 0, dy: 1 });

  // `N` caption sits behind the arrow tail (opposite the arrow tip direction), never ahead of the tip.
  const compassOrigin = applyMat(g.compassMat, 0, 0);
  const labelFromOrigin = { x: g.labelCenterSvg.x - compassOrigin.x, y: g.labelCenterSvg.y - compassOrigin.y };
  const dotAlongNorth = labelFromOrigin.x * expected.dx + labelFromOrigin.y * expected.dy;
  expect(dotAlongNorth).toBeLessThan(0);

  // Both arrow tip and `N` caption stay inside the SVG viewBox header margin (`y < 0`).
  for (const pt of [g.tipSvg, g.notchSvg, g.labelCenterSvg]) {
    expect(pt.x).toBeGreaterThan(g.viewBox.x);
    expect(pt.x).toBeLessThan(g.viewBox.x + g.viewBox.w);
    expect(pt.y).toBeGreaterThan(g.viewBox.y);
    expect(pt.y).toBeLessThan(0);
  }
  return g;
}

describe('DC Layout North compass orientation across view rotations', () => {
  const savedGlobals = new Map<string, unknown>();
  let activeCleanup: (() => void) | undefined;

  afterEach(() => {
    activeCleanup?.();
    activeCleanup = undefined;
    for (const [k, v] of savedGlobals) {
      if (v === undefined) {
        delete (globalThis as Record<string, unknown>)[k];
      } else {
        (globalThis as Record<string, unknown>)[k] = v;
      }
    }
    savedGlobals.clear();
  });

  it('points the North compass arrow in the same screen direction as plan north on colo floor plans at 0°, 90°, 180°, and 270°', () => {
    const lib = new Library(emptyProject(), BUILTIN_CATALOG);
    let base = newLayout('colo-rot', 'Hall 1');
    const row = newRow('r1', 'Row 1');
    base = updateColo(base, base.colos[0]!.id, (c) => ({
      ...c,
      rows: [row],
      sequence: [row.id],
    }));
    const dSouth = addDoor(base, undefined, base.colos[0]!.id);
    base = dSouth.layout;
    const dNorth = addDoor(base, undefined, base.colos[0]!.id);
    base = updateColo(dNorth.layout, base.colos[0]!.id, (c) => ({
      ...c,
      doors: c.doors.map((d) =>
        d.id === dNorth.id ? { ...d, name: 'NORTH DOOR', kind: 'exit', wall: 'north' } : d,
      ),
    }));

    const colo = base.colos[0]!;
    for (const viewRotation of [0, 90, 180, 270] as const) {
      const svgMarkup = renderToStaticMarkup(
        <LayoutCanvas
          lib={lib}
          designs={() => undefined}
          layout={{ ...base, viewRotation }}
          coloId={colo.id}
          editor={noopEditor}
          onSelect={() => {}}
        />,
      );
      const g = assertCompassMatchesPlanNorth(svgMarkup, viewRotation);

      // Verify door wall positions in root SVG space agree with the compass arrow vector.
      const northWallMid = applyMat(g.planMat, colo.room.widthMm / 2, 0);
      const southWallMid = applyMat(g.planMat, colo.room.widthMm / 2, colo.room.depthMm);
      const southToNorth = normalizeVec(northWallMid.x - southWallMid.x, northWallMid.y - southWallMid.y);
      expect(g.arrowUnitVec).toEqual(southToNorth);

      if (viewRotation === 90) {
        expect(northWallMid.x).toBeGreaterThan(southWallMid.x);
        expect(g.arrowUnitVec).toEqual({ dx: 1, dy: 0 });
      }
      if (viewRotation === 270) {
        expect(northWallMid.x).toBeLessThan(southWallMid.x);
        expect(g.arrowUnitVec).toEqual({ dx: -1, dy: 0 });
      }
    }
  });

  it('points the North compass arrow toward northern colos (smaller Y mm) on multi-colo DC overview plans at 0°, 90°, 180°, and 270°', () => {
    const lib = new Library(emptyProject(), BUILTIN_CATALOG);
    const campus: DcLayout = {
      ...newLayout('dc-rot', 'Campus Overview'),
      colos: [
        newColo('colo-1', 'C01', 0, 0),
        newColo('colo-2', 'C02-SOUTH', 0, 20_000),
      ],
    };

    for (const viewRotation of [0, 90, 180, 270] as const) {
      const svgMarkup = renderToStaticMarkup(
        <DcCanvas
          lib={lib}
          designs={() => undefined}
          layout={{ ...campus, viewRotation }}
          editor={noopEditor}
          selectedColoIds={[]}
          onSelectColos={() => {}}
          onOpenColo={() => {}}
        />,
      );
      const g = assertCompassMatchesPlanNorth(svgMarkup, viewRotation);

      const c01Center = applyMat(g.planMat, 10_000, 8_000);
      const c02SouthCenter = applyMat(g.planMat, 10_000, 28_000);
      const southToNorthColo = normalizeVec(c01Center.x - c02SouthCenter.x, c01Center.y - c02SouthCenter.y);
      expect(g.arrowUnitVec).toEqual(southToNorthColo);

      if (viewRotation === 90) {
        expect(c01Center.x).toBeGreaterThan(c02SouthCenter.x);
        expect(g.arrowUnitVec).toEqual({ dx: 1, dy: 0 });
      }
      if (viewRotation === 270) {
        expect(c01Center.x).toBeLessThan(c02SouthCenter.x);
        expect(g.arrowUnitVec).toEqual({ dx: -1, dy: 0 });
      }
    }
  });

  it('rotates the North compass arrow in lockstep with the plan when clicking ⟳ 90° and ⟲ and exporting SVGs from LayoutModule', async () => {
    const setGlobal = (k: string, v: unknown) => {
      if (!savedGlobals.has(k)) {
        savedGlobals.set(k, (globalThis as Record<string, unknown>)[k]);
      }
      (globalThis as Record<string, unknown>)[k] = v;
    };

    const storageMap = new Map<string, string>();
    const fakeStorage = {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storageMap.set(k, String(v));
      },
      removeItem: (k: string) => {
        storageMap.delete(k);
      },
      clear: () => storageMap.clear(),
    };

    const doc = new FakeDocument();
    const exportedBlobs: Blob[] = [];
    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      if (obj instanceof Blob) exportedBlobs.push(obj);
      return `blob:test-${exportedBlobs.length}`;
    });
    const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    class FakeXMLSerializer {
      serializeToString(node: FakeElement): string {
        return node.serializeXml();
      }
    }

    const fakeStyleMap: Record<string, string> = {
      '--paper': '#ffffff',
      '--ink': '#0F172A',
      '--ink-muted': '#475569',
      '--slot': '#F8FAFC',
      '--selection': '#2563EB',
      '--danger': '#DC2626',
    };
    const fakeComputedStyle = {
      fontFamily: 'Inter, sans-serif',
      getPropertyValue: (name: string) => fakeStyleMap[name] ?? '#000000',
    };

    setGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    setGlobal('localStorage', fakeStorage);
    setGlobal('document', doc);
    setGlobal('HTMLIFrameElement', FakeIFrameElement);
    setGlobal('HTMLTextAreaElement', FakeElement);
    setGlobal('XMLSerializer', FakeXMLSerializer);
    setGlobal('getComputedStyle', () => fakeComputedStyle);
    setGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    setGlobal('cancelAnimationFrame', () => {});
    setGlobal('window', {
      document: doc,
      localStorage: fakeStorage,
      HTMLIFrameElement: FakeIFrameElement,
      HTMLTextAreaElement: FakeElement,
      getComputedStyle: () => fakeComputedStyle,
      addEventListener: doc.addEventListener.bind(doc),
      removeEventListener: doc.removeEventListener.bind(doc),
      requestAnimationFrame: (cb: FrameRequestCallback) => {
        cb(0);
        return 1;
      },
      cancelAnimationFrame: () => {},
    });

    try {
      const [{ createRoot }, { useAppStore }, { LayoutModule }] = await Promise.all([
        import('react-dom/client'),
        import('../../state/store'),
        import('../../features/layout/layout-module'),
      ]);

      const campus: DcLayout = {
        ...newLayout('dc-export-rot', 'Campus Export'),
        colos: [
          newColo('colo-1', 'C01', 0, 0),
          newColo('colo-2', 'C02-SOUTH', 0, 20_000),
        ],
      };

      const prevState = useAppStore.getState();
      useAppStore.setState({
        ...prevState,
        project: {
          ...emptyProject('Export Rotation Project'),
          layouts: [campus],
        },
        selected: { ...prevState.selected, layout: campus.id },
        tab: 'layout',
      });

      const container = doc.createElement('div');
      doc.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      activeCleanup = () => {
        act(() => {
          root.unmount();
        });
        useAppStore.setState(prevState);
        createUrlSpy.mockRestore();
        revokeUrlSpy.mockRestore();
      };

      act(() => {
        root.render(<LayoutModule />);
      });

      const clickButtonByTitleOrText = (label: string) => {
        const btn = container.queryAll(
          (el) => el.tagName === 'BUTTON' && (el.getAttribute('title') === label || el.textContent.trim() === label),
        )[0];
        expect(btn).toBeDefined();
        act(() => {
          btn!.click();
        });
      };

      // 1. DC overview at 90° CW (`⟳ 90°`) and 270° CW (`⟲` twice): exported SVG compass matches plan north.
      clickButtonByTitleOrText('⟳ 90°');
      clickButtonByTitleOrText('Export SVG');
      expect(exportedBlobs).toHaveLength(1);
      const dcSvg90 = await exportedBlobs[0]!.text();
      expect(dcSvg90).toContain('data-dc-plan=""');
      assertCompassMatchesPlanNorth(dcSvg90, 90);

      clickButtonByTitleOrText('⟲');
      clickButtonByTitleOrText('⟲');
      clickButtonByTitleOrText('Export SVG');
      expect(exportedBlobs).toHaveLength(2);
      const dcSvg270 = await exportedBlobs[1]!.text();
      expect(dcSvg270).toContain('data-dc-plan=""');
      assertCompassMatchesPlanNorth(dcSvg270, 270);

      // 2. Open colo `C01` floor plan from sidebar and verify `Export SVG` at 270° and 90° (including low-zoom detached export).
      const c01Item = container.queryAll(
        (el) => el.classList.contains('sidebar-subitem') && el.textContent.includes('C01'),
      )[0];
      expect(c01Item).toBeDefined();
      act(() => {
        c01Item!.click();
      });

      clickButtonByTitleOrText('Export SVG');
      expect(exportedBlobs).toHaveLength(3);
      const coloSvg270 = await exportedBlobs[2]!.text();
      expect(coloSvg270).not.toContain('data-dc-plan=""');
      assertCompassMatchesPlanNorth(coloSvg270, 270);

      // Rotate back to 90° CW (270 -> 0 -> 90), zoom out to 25% to exercise detached `forExport` path, and export SVG.
      clickButtonByTitleOrText('⟳ 90°');
      clickButtonByTitleOrText('⟳ 90°');
      const zoomOutBtn = container.queryAll((el) => el.getAttribute('aria-label') === 'Zoom out')[0]!;
      const zoomResetBtn = () => container.queryAll((el) => el.classList.contains('zoom-level'))[0]!;
      while (zoomResetBtn().textContent !== '25%') {
        act(() => {
          zoomOutBtn.click();
        });
      }
      clickButtonByTitleOrText('Export SVG');
      expect(exportedBlobs).toHaveLength(4);
      const coloSvg90LowZoom = await exportedBlobs[3]!.text();
      expect(coloSvg90LowZoom).not.toContain('data-dc-plan=""');
      assertCompassMatchesPlanNorth(coloSvg90LowZoom, 90);
    } finally {
      activeCleanup?.();
      activeCleanup = undefined;
    }
  });
});
