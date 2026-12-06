import { act } from 'react';
import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { reconcileDesignPorts } from '../design/cross-rack';
import {
  applicableCables,
  pickDefaultCable,
  planCable,
  splitSelection,
} from '../design/cable-assign';
import type { CableEndpoint, RackDesign } from '../design/types';
import { newLayout } from '../layout/factory';
import { assignTiles } from '../layout/assign';
import { addRowAfter } from '../layout/insert';
import { applicableCrossCables, planCrossCables } from '../layout/cross-cables';
import type { CrossRackCable, DcLayout } from '../layout/types';
import { CablingView } from '../../features/designer/cabling-view';
import type { DesignEditor } from '../../features/designer/use-design-editor';
import { CrossCablingPanel, type CrossSides } from '../../features/layout/cross-cabling-panel';

const noopEditor: DesignEditor = {
  rename: () => {},
  setAbbr: () => {},
  setTemplate: () => {},
  addDevice: () => ({}),
  duplicatePlacement: () => ({}),
  moveTo: () => undefined,
  updatePlacement: () => {},
  setRepeat: () => undefined,
  removePlacement: () => {},
  setCrossRack: () => {},
  addCable: () => '',
  addCables: () => [],
  updateCable: () => {},
  removeCable: () => {},
  pickBomItem: () => {},
  setSiAdjustable: () => {},
};

type Listener = (ev: Record<string, unknown>) => void;

function createFakeDom() {
  class FakeIFrameElement {}
  class FakeNode {
    readonly nodeType: number;
    readonly nodeName: string;
    ownerDocument: FakeDocument;
    parentNode: FakeNode | null = null;
    childNodes: FakeNode[] = [];
    protected listeners = new Map<string, { fn: Listener; capture: boolean }[]>();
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
    contains(other: FakeNode | null): boolean {
      for (let cur: FakeNode | null = other; cur; cur = cur.parentNode) {
        if (cur === this) return true;
      }
      return false;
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
    invokeListeners(type: string, capture: boolean, ev: Record<string, unknown>): void {
      for (const entry of [...(this.listeners.get(type) ?? [])]) {
        if (entry.capture === capture) entry.fn(ev);
      }
    }
    dispatch(type: string, extra: Record<string, unknown> = {}): void {
      const chain: FakeNode[] = [];
      // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
      for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) chain.push(cur);
      let stopped = false;
      const ev: Record<string, unknown> = {
        type,
        bubbles: extra.bubbles ?? true,
        cancelable: true,
        defaultPrevented: false,
        target: this,
        srcElement: this,
        currentTarget: null,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {
          stopped = true;
        },
        ...extra,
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
    open = false;
    oninput: unknown = null;
    onchange: unknown = null;
    disabled = false;
    private _selected = false;
    private _value = '';
    readonly style: Record<string, unknown> = { setProperty: () => {}, removeProperty: () => '' };
    private attrs = new Map<string, string>();
    constructor(tag: string, ownerDocument: FakeDocument) {
      const norm = tag.toUpperCase();
      super(1, norm, ownerDocument);
      this.tagName = norm;
      this.type = norm === 'INPUT' ? 'text' : '';
    }
    get selected(): boolean {
      return this._selected;
    }
    set selected(v: boolean) {
      const next = Boolean(v);
      this._selected = next;
      if (next && this.tagName === 'OPTION' && this.parentNode instanceof FakeElement && this.parentNode.tagName === 'SELECT') {
        for (const sib of this.parentNode.options) {
          if (sib !== this) sib._selected = false;
        }
      }
    }
    get value(): string {
      if (this.tagName === 'SELECT') {
        const sel = this.options.find((o) => o.selected);
        return sel ? sel.value : (this.options[0]?.value ?? '');
      }
      return this._value;
    }
    set value(v: string) {
      const s = String(v);
      this._value = s;
      if (this.tagName === 'SELECT') {
        for (const opt of this.options) opt._selected = opt.value === s;
      }
    }
    get options(): FakeElement[] {
      return this.childNodes.filter((c): c is FakeElement => c instanceof FakeElement && c.tagName === 'OPTION');
    }
    setAttribute(name: string, v: string): void {
      const s = String(v);
      this.attrs.set(name, s);
      if (name === 'class') this.className = s;
      else if (name === 'value') this._value = s;
      else if (name === 'open') this.open = true;
      else if (name === 'disabled') this.disabled = true;
    }
    getAttribute(name: string): string | null {
      return this.attrs.get(name) ?? null;
    }
    removeAttribute(name: string): void {
      this.attrs.delete(name);
      if (name === 'open') this.open = false;
      else if (name === 'disabled') this.disabled = false;
    }
    releasePointerCapture(): void {}
    matchesSelector(sel: string): boolean {
      for (const raw of sel.split(',')) {
        const part = raw.trim();
        if (!part) continue;
        if (part.startsWith('[') && part.endsWith(']')) {
          const attr = part.slice(1, -1);
          if (this.attrs.has(attr)) return true;
        } else if (this.tagName === part.toUpperCase()) {
          return true;
        }
      }
      return false;
    }
    closest(sel: string): FakeElement | null {
      // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
      for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) {
        if (cur instanceof FakeElement && cur.matchesSelector(sel)) return cur;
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
  class FakeDocument extends FakeNode {
    readonly body: FakeElement;
    readonly documentElement: FakeElement;
    activeElement: FakeElement | null = null;
    oninput: unknown = null;
    onchange: unknown = null;
    readonly defaultView: {
      document: FakeDocument;
      HTMLElement: typeof FakeElement;
      HTMLInputElement: typeof FakeElement;
      HTMLSelectElement: typeof FakeElement;
      HTMLDetailsElement: typeof FakeElement;
      HTMLIFrameElement: typeof FakeIFrameElement;
      matchMedia: () => { matches: boolean; addEventListener: () => void; removeEventListener: () => void };
      addEventListener: (type: string, fn: Listener) => void;
      removeEventListener: (type: string, fn: Listener) => void;
      dispatchEvent: (type: string, ev?: Record<string, unknown>) => void;
    };
    constructor() {
      super(9, '#document', null as unknown as FakeDocument);
      this.ownerDocument = this;
      this.documentElement = new FakeElement('html', this);
      this.body = new FakeElement('body', this);
      this.documentElement.appendChild(this.body);
      this.appendChild(this.documentElement);
      const winListeners = new Map<string, Listener[]>();
      this.defaultView = {
        document: this,
        HTMLElement: FakeElement,
        HTMLInputElement: FakeElement,
        HTMLSelectElement: FakeElement,
        HTMLDetailsElement: FakeElement,
        HTMLIFrameElement: FakeIFrameElement,
        matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
        addEventListener: (type: string, fn: Listener) => {
          const list = winListeners.get(type) ?? [];
          list.push(fn);
          winListeners.set(type, list);
        },
        removeEventListener: (type: string, fn: Listener) => {
          const list = winListeners.get(type);
          if (!list) return;
          const idx = list.indexOf(fn);
          if (idx >= 0) list.splice(idx, 1);
        },
        dispatchEvent: (type: string, ev: Record<string, unknown> = {}) => {
          for (const fn of [...(winListeners.get(type) ?? [])]) fn({ type, ...ev });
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
  return { FakeDocument, FakeElement, FakeIFrameElement };
}

describe('Rack Designer (designer.canvas.viewport) and DC Layout (layout.right.cabling-panel) cabling mismatch & port warnings', () => {
  const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());

  it('keeps compatible cables selectable and surfaces exact A/B mismatch, fanout, occupied, and cross-rack errors in domain planners', () => {
    const d = newDesign('d-q28', 'New rack design', 'network-42ru-600');
    d.placements.push(
      newPlacement('sw1', 'switch-64x100g-qsfp28', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
      newPlacement('sw2', 'switch-64x100g-qsfp28', 'SW2', { kind: 'rack', position: 3, face: 'front' }),
    );
    const ep = (placementId: string, idx: number, connector?: number): CableEndpoint => ({
      placementId,
      portRef: `qsfp28/${idx}`,
      ...(connector !== undefined ? { connector } : {}),
    });

    // 1. Off-by-one sweep `A 4 · B 3` on 100G QSFP28 ports keeps AOC + DAC and reports `4 cable(s) on A but 3 on B` (never reversed).
    const a4 = [1, 2, 3, 4].map((i) => ep('sw2', i));
    const b3 = [1, 2, 3].map((i) => ep('sw1', i));
    expect(applicableCables(lib, d, a4, b3).map((m) => m.id)).toEqual(['aoc-100g', 'dac-100g']);
    const mismatchPlan = planCable(lib, d, a4, b3, 'aoc-100g', 'auto');
    expect(mismatchPlan.error).toBe('4 cable(s) on A but 3 on B');
    expect(mismatchPlan.reversed).toBeUndefined();

    // 2. Occupied port and cross-rack port keep compatible cables selectable and surface port-specific errors even during off-by-one sweeps.
    const withWiredAndCross: RackDesign = {
      ...d,
      cables: [{ id: 'c1', mediaId: 'dac-100g', route: 'left', quantity: 1, from: [ep('sw2', 1)], to: [ep('sw1', 1)] }],
      crossRack: [ep('sw2', 5)],
    };
    expect(applicableCables(lib, withWiredAndCross, a4, b3).map((m) => m.id)).toEqual(['aoc-100g', 'dac-100g']);
    expect(planCable(lib, withWiredAndCross, a4, b3, 'aoc-100g', 'auto').error).toBe('qsfp28/1 is already connected');
    expect(
      applicableCables(lib, withWiredAndCross, [ep('sw2', 5), ep('sw2', 6)], [ep('sw1', 6)]).map((m) => m.id),
    ).toEqual(['aoc-100g', 'dac-100g']);
    expect(planCable(lib, withWiredAndCross, [ep('sw2', 5), ep('sw2', 6)], [ep('sw1', 6)], 'aoc-100g', 'auto').error).toBe(
      'qsfp28/5 is a cross-rack port',
    );

    // 3. Breakout non-multiple counts preserve UI side labels (`A` vs `B`) in both forward (MPO -> LC) and reverse (LC -> MPO) orders.
    const brk = newDesign('d-brk', 'Breakout Rack', 'network-48ru-600');
    brk.placements.push(
      {
        ...newPlacement('tor', 'switch-32x400g-qsfpdd', 'TOR1', { kind: 'rack', position: 40, face: 'front' }),
        groupSettings: { qsfpdd: { opticId: 'qsfpdd-400g-dr4' } },
      },
      {
        ...newPlacement('srv', 'switch-48x25g-8x100g', 'L1', { kind: 'rack', position: 2, face: 'front' }),
        groupSettings: { sfp28: { reach: 'LR' } },
      },
    );
    const mpo1: CableEndpoint[] = [{ placementId: 'tor', portRef: 'qsfpdd/1', connector: 1 }];
    const lc3: CableEndpoint[] = [1, 2, 3].map((i) => ({ placementId: 'srv', portRef: `sfp28/${i}` }));
    const lc8: CableEndpoint[] = [1, 2, 3, 4, 5, 6, 7, 8].map((i) => ({ placementId: 'srv', portRef: `sfp28/${i}` }));

    expect(applicableCables(lib, brk, mpo1, lc3).map((m) => m.id)).toContain('mpo12-4xlc-smf-breakout');
    expect(planCable(lib, brk, mpo1, lc3, 'mpo12-4xlc-smf-breakout', 'auto').error).toBe(
      '3 B connectors is not a multiple of 4 (cable B end)',
    );
    expect(applicableCables(lib, brk, lc3, mpo1).map((m) => m.id)).toContain('mpo12-4xlc-smf-breakout');
    expect(planCable(lib, brk, lc3, mpo1, 'mpo12-4xlc-smf-breakout', 'auto').error).toBe(
      '3 A connectors is not a multiple of 4 (cable B end)',
    );
    expect(planCable(lib, brk, lc8, mpo1, 'mpo12-4xlc-smf-breakout', 'auto').error).toBe(
      '2 cable(s) on A but 1 on B',
    );

    // 4. `pickDefaultCable` prefers 1:1 patch media over alphabetically-earlier 2x2 / 4x4 shuffles while honoring explicit picks.
    const mpoRack = newDesign('d-mpo', 'MPO Rack', 'network-48ru-600');
    mpoRack.placements.push(
      {
        ...newPlacement('a', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        breakoutProfileId: 'all-2x400g',
      },
      {
        ...newPlacement('b', 'switch-64x800g-osfp', 'SW2', { kind: 'rack', position: 3, face: 'front' }),
        breakoutProfileId: 'all-2x400g',
      },
    );
    const mpoA1: CableEndpoint[] = [{ placementId: 'a', portRef: 'osfp/1', connector: 1 }];
    const mpoB1: CableEndpoint[] = [{ placementId: 'b', portRef: 'osfp/1', connector: 1 }];
    const mpoCables = applicableCables(lib, mpoRack, mpoA1, mpoB1);
    expect(mpoCables[0]?.id).toBe('mpo8-2x2-shuffle-smf');
    expect(
      pickDefaultCable(mpoCables, '', true, (m) => planCable(lib, mpoRack, mpoA1, mpoB1, m.id, 'auto'))?.id,
    ).toBe('mpo12-smf');
    expect(
      pickDefaultCable(mpoCables, 'mpo8-4x4-shuffle-smf', true, (m) => planCable(lib, mpoRack, mpoA1, mpoB1, m.id, 'auto'))?.id,
    ).toBe('mpo8-4x4-shuffle-smf');

    // 5. Multi-device (>= 3 placements) off-by-one selection keeps semantic trait sides intact.
    const multi = newDesign('d-multi', 'Multi Rack', 'network-48ru-600');
    for (let i = 1; i <= 4; i++) {
      multi.placements.push({
        ...newPlacement(`srv${i}`, 'server-2u-2s', `SRV${i}`, { kind: 'rack', position: i * 2, face: 'front' }),
        groupSettings: { qsfp28: { reach: '' } },
      });
    }
    for (let i = 1; i <= 3; i++) {
      multi.placements.push(
        newPlacement(`sw${i}`, 'switch-64x100g-qsfp28', `SW${i}`, { kind: 'rack', position: 20 + i * 2, face: 'front' }),
      );
    }
    const split = splitSelection(
      [
        ...[1, 2, 3, 4].map((i) => ({ placementId: `srv${i}`, portRef: 'qsfp28/1' })),
        ...[1, 2, 3].map((i) => ({ placementId: `sw${i}`, portRef: 'qsfp28/1' })),
      ],
      lib,
      multi,
    );
    expect([split.a.length, split.b.length]).toEqual([4, 3]);
    expect(applicableCables(lib, multi, split.a, split.b).map((m) => m.id)).toEqual(['aoc-100g', 'dac-100g']);

    // 6. Physically incompatible port types still yield `[]` (`No cable fits`).
    expect(applicableCables(lib, d, [ep('sw2', 1)], [{ placementId: 'sw1', portRef: 'psu/1' }])).toEqual([]);

    // 7. Cross-rack `applicableCrossCables` and `planCrossCables` keep compatible cables on count mismatch / occupied ports and support reverse asymmetric shuffles.
    const markedCross: RackDesign = {
      ...d,
      crossRack: [1, 2, 3, 4].map((i) => ep('sw2', i)),
    };
    const rowRes = addRowAfter(newLayout('dc-q28', 'Hall 1'));
    const assigned = assignTiles(
      lib,
      (id) => (id === markedCross.id ? markedCross : undefined),
      rowRes.layout,
      [
        { rowId: rowRes.id!, tile: 0 },
        { rowId: rowRes.id!, tile: 3 },
      ],
      markedCross.id,
    ).layout;
    const [rA, rB] = assigned.assignments;
    const xEnd = (assignmentId: string, idx: number) => ({
      assignmentId,
      placementId: 'sw2',
      portRef: `qsfp28/${idx}`,
    });
    expect(
      applicableCrossCables(
        lib,
        (id) => (id === markedCross.id ? markedCross : undefined),
        assigned,
        [xEnd(rA.id, 1), xEnd(rA.id, 2)],
        [xEnd(rB.id, 1)],
      ).map((m) => m.id),
    ).toEqual(['aoc-100g', 'dac-100g']);
    expect(
      planCrossCables(
        lib,
        (id) => (id === markedCross.id ? markedCross : undefined),
        assigned,
        [xEnd(rA.id, 1), xEnd(rA.id, 2)],
        [xEnd(rB.id, 1)],
        'aoc-100g',
      ).error,
    ).toBe('2 cable(s) on A but 1 on B');

    const withCrossCable: DcLayout = {
      ...assigned,
      crossCables: [{ id: 'xc1', mediaId: 'aoc-100g', from: [xEnd(rA.id, 1)], to: [xEnd(rB.id, 1)] }],
    };
    expect(
      applicableCrossCables(
        lib,
        (id) => (id === markedCross.id ? markedCross : undefined),
        withCrossCable,
        [xEnd(rA.id, 1), xEnd(rA.id, 2)],
        [xEnd(rB.id, 2)],
      ).map((m) => m.id),
    ).toEqual(['aoc-100g', 'dac-100g']);
    expect(
      planCrossCables(
        lib,
        (id) => (id === markedCross.id ? markedCross : undefined),
        withCrossCable,
        [xEnd(rA.id, 1), xEnd(rA.id, 2)],
        [xEnd(rB.id, 2)],
        'aoc-100g',
      ).error,
    ).toBe('qsfp28/1 already has a cable');

    const mpoCross: RackDesign = {
      ...mpoRack,
      crossRack: [1, 2, 3, 4].map((i) => ({ placementId: 'a', portRef: `osfp/${i}`, connector: 1 })),
    };
    const mpoLookup = (id: string) => (id === mpoCross.id ? mpoCross : undefined);
    const mpoLayout: DcLayout = {
      ...assigned,
      assignments: assigned.assignments.map((a) => ({ ...a, designId: mpoCross.id })),
    };
    const revShuffle = planCrossCables(
      lib,
      mpoLookup,
      mpoLayout,
      [1, 2].map((i) => ({ assignmentId: rA.id, placementId: 'a', portRef: `osfp/${i}`, connector: 1 })),
      [1, 2, 3, 4].map((i) => ({ assignmentId: rB.id, placementId: 'a', portRef: `osfp/${i}`, connector: 1 })),
      'mpo8-4x2-shuffle-smf',
    );
    expect(revShuffle.error).toBeUndefined();
    expect(revShuffle.cables).toHaveLength(1);
  });

  it('renders selectable compatible cables and specific .warn messages in CablingView and CrossCablingPanel during interactive sweeps', async () => {
    const { FakeDocument, FakeElement, FakeIFrameElement } = createFakeDom();
    const g = globalThis as Record<string, unknown>;
    const saved = new Map<string, unknown>();
    const keys = [
      'IS_REACT_ACT_ENVIRONMENT',
      'document',
      'window',
      'PointerEvent',
      'HTMLElement',
      'HTMLInputElement',
      'HTMLSelectElement',
      'HTMLDetailsElement',
      'HTMLIFrameElement',
    ];
    for (const k of keys) saved.set(k, g[k]);

    const doc = new FakeDocument();
    class FakePointerEvent {}
    g.IS_REACT_ACT_ENVIRONMENT = true;
    g.document = doc;
    g.window = doc.defaultView;
    g.PointerEvent = FakePointerEvent;
    (doc.defaultView as Record<string, unknown>).PointerEvent = FakePointerEvent;
    g.HTMLElement = FakeElement;
    g.HTMLInputElement = FakeElement;
    g.HTMLSelectElement = FakeElement;
    g.HTMLDetailsElement = FakeElement;
    g.HTMLIFrameElement = FakeIFrameElement;

    const { createRoot } = await import('react-dom/client');
    const designerHost = doc.createElement('div');
    const crossHost = doc.createElement('div');
    doc.body.appendChild(designerHost);
    doc.body.appendChild(crossHost);
    const designerRoot = createRoot(designerHost as unknown as Element);
    const crossRoot = createRoot(crossHost as unknown as Element);

    try {
      let liveDesign: RackDesign = {
        ...newDesign('d-repro', 'New rack design', 'network-42ru-600'),
        placements: [
          newPlacement('sw1', 'switch-64x100g-qsfp28', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
          newPlacement('sw2', 'switch-64x100g-qsfp28', 'SW2', { kind: 'rack', position: 3, face: 'front' }),
        ],
      };
      let selectedCableId: string | undefined;
      let seq = 1;

      const makeEditor = (): DesignEditor => ({
        ...noopEditor,
        setCrossRack: (crossRack) => {
          liveDesign = reconcileDesignPorts(lib, { ...liveDesign, crossRack });
          renderDesigner();
        },
        addCables: (runs) => {
          const ids: string[] = [];
          const added = runs.map((r) => {
            const id = `c-${seq++}`;
            ids.push(id);
            return { ...r, id };
          });
          liveDesign = reconcileDesignPorts(lib, { ...liveDesign, cables: [...liveDesign.cables, ...added] });
          renderDesigner();
          return ids;
        },
      });

      const renderDesigner = () => {
        designerRoot.render(
          <CablingView
            lib={lib}
            design={liveDesign}
            editor={makeEditor()}
            selectedCableId={selectedCableId}
            onSelectCable={(id) => {
              selectedCableId = id;
              renderDesigner();
            }}
          />,
        );
      };

      await act(async () => {
        renderDesigner();
      });

      const clickDesignerPort = async (dataK: string) => {
        const rect = designerHost.queryAll((el) => el.getAttribute('data-k') === dataK)[0];
        expect(rect, `missing connector rect ${dataK}`).toBeDefined();
        await act(async () => {
          rect.dispatch('pointerdown', { button: 0, pointerId: 1 });
        });
      };

      // Step 3 repro in `designer.canvas.viewport`: select SW2 ports 1..4 and SW1 ports 1..3 (`A 4 · B 3`).
      for (const i of [1, 2, 3, 4]) await clickDesignerPort(`sw2|qsfp28/${i}|`);
      for (const i of [1, 2, 3]) await clickDesignerPort(`sw1|qsfp28/${i}|`);

      const designerCableSelect = () =>
        designerHost.queryAll((el) => el.tagName === 'SELECT')[0]!;
      const designerLabels = () =>
        designerHost.queryAll((el) => el.tagName === 'LABEL').map((el) => el.textContent);
      const designerWarns = () =>
        designerHost.queryAll((el) => el.className.split(/\s+/).includes('warn')).map((el) => el.textContent);
      const designerButtons = () =>
        designerHost.queryAll((el) => el.tagName === 'BUTTON');

      expect(designerLabels()[0]).toContain('Cable (2 fit)');
      expect(designerCableSelect().disabled).toBe(false);
      expect(designerCableSelect().options.map((o) => o.textContent)).toEqual([
        '100G QSFP28 AOC',
        '100G QSFP28 DAC',
      ]);
      expect(designerWarns()).toEqual(['4 cable(s) on A but 3 on B']);
      const assignBtn = designerButtons().find((b) => b.textContent.startsWith('Assign'))!;
      expect(assignBtn.disabled).toBe(true);

      // Complete the sweep to `A 4 · B 4` and assign 4 cables.
      await clickDesignerPort('sw1|qsfp28/4|');
      expect(designerWarns()).toEqual([]);
      const assign4Btn = designerButtons().find((b) => b.textContent === 'Assign 4 cables')!;
      expect(assign4Btn.disabled).toBe(false);
      await act(async () => {
        assign4Btn.dispatch('click');
      });
      expect(liveDesign.cables).toHaveLength(4);

      // Selecting an already-cabled port (`sw2|qsfp28/1|`) + free port (`sw1|qsfp28/5|`) keeps `Cable (2 fit)` and warns `already connected`.
      await clickDesignerPort('sw2|qsfp28/1|');
      await clickDesignerPort('sw1|qsfp28/5|');
      expect(designerLabels()[0]).toContain('Cable (2 fit)');
      expect(designerWarns()).toEqual(['SW2 qsfp28/1 is already connected']);
      expect(designerButtons().find((b) => b.textContent.startsWith('Assign'))!.disabled).toBe(true);

      // Clear, mark SW2 ports 5..8 cross-rack, then select SW2 port 5 (cross-rack) + SW1 port 5 -> warns `is a cross-rack port`.
      const clearBtn = designerButtons().find((b) => b.textContent === 'Clear')!;
      await act(async () => {
        clearBtn.dispatch('click');
      });
      for (const i of [5, 6, 7, 8]) await clickDesignerPort(`sw2|qsfp28/${i}|`);
      const markCrossBtn = designerButtons().find((b) => b.textContent === 'Mark cross-rack')!;
      await act(async () => {
        markCrossBtn.dispatch('click');
      });
      expect(liveDesign.crossRack).toHaveLength(4);

      await clickDesignerPort('sw2|qsfp28/5|');
      await clickDesignerPort('sw1|qsfp28/5|');
      expect(designerLabels()[0]).toContain('Cable (2 fit)');
      expect(designerWarns()).toEqual(['SW2 qsfp28/5 is a cross-rack port']);
      expect(designerButtons().find((b) => b.textContent.startsWith('Assign'))!.disabled).toBe(true);

      // Physically incompatible ports (`qsfp28/9` + `psu/1`) still show `Cable (0 fit)` / `No cable fits the selection`.
      await act(async () => {
        designerButtons().find((b) => b.textContent === 'Clear')!.dispatch('click');
      });
      await clickDesignerPort('sw2|qsfp28/9|');
      await clickDesignerPort('sw1|psu/1|');
      expect(designerLabels()[0]).toContain('Cable (0 fit)');
      expect(designerCableSelect().disabled).toBe(true);
      expect(designerCableSelect().options.map((o) => o.textContent)).toEqual(['No cable fits the selection']);

      // Step 7 repro in `layout.right.cabling-panel`: place `liveDesign` onto Row1-01 and Row1-04 (6.5 m route), select 2 on A and 1 on B.
      const rowAdded = addRowAfter(newLayout('dc-repro', 'New layout'));
      let liveLayout: DcLayout = assignTiles(
        lib,
        (id) => (id === liveDesign.id ? liveDesign : undefined),
        rowAdded.layout,
        [
          { rowId: rowAdded.id!, tile: 0 },
          { rowId: rowAdded.id!, tile: 3 },
        ],
        liveDesign.id,
      ).layout;
      let sides: CrossSides = {
        a: liveLayout.assignments[0]!.id,
        b: liveLayout.assignments[1]!.id,
      };

      const renderCross = () => {
        crossRoot.render(
          <CrossCablingPanel
            lib={lib}
            designs={(id) => (id === liveDesign.id ? liveDesign : undefined)}
            layout={liveLayout}
            sides={sides}
            onSides={(next) => {
              sides = next;
              renderCross();
            }}
            onChange={(crossCables: CrossRackCable[]) => {
              liveLayout = { ...liveLayout, crossCables };
              renderCross();
            }}
          />,
        );
      };

      await act(async () => {
        renderCross();
      });

      const sideCols = () =>
        crossHost.queryAll((el) => el.className.split(/\s+/).includes('cross-side'));
      const findCrossPort = (sideIdx: 0 | 1, labelText: string) => {
        const col = sideCols()[sideIdx]!;
        const btn = col.queryAll(
          (el) => el.tagName === 'BUTTON' && el.className.includes('cross-port') && el.textContent === labelText,
        )[0];
        expect(btn, `missing cross-port button ${labelText} on side ${sideIdx}`).toBeDefined();
        return btn;
      };
      const clickCrossPort = async (sideIdx: 0 | 1, labelText: string) => {
        const btn = findCrossPort(sideIdx, labelText);
        await act(async () => {
          btn.dispatch('pointerdown', { button: 0, pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 200 });
          // Simulate vertical layout shift moving a neighbouring row under the stationary pointer before pointerup:
          const neighbour = findCrossPort(sideIdx, labelText === '5' ? '6' : '5');
          neighbour.dispatch('pointerover', { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 200, relatedTarget: btn });
          doc.defaultView.dispatchEvent('pointerup', { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 200 });
        });
      };

      // Sweep across ports 5 -> 6 on A side (pointer moves from y=200 to y=180), then stationary click on port 5 on B side.
      await clickCrossPort(0, '5');
      await clickCrossPort(0, '6');
      await clickCrossPort(1, '5');

      const crossSelect = () => crossHost.queryAll((el) => el.tagName === 'SELECT')[0]!;
      const crossLabels = () => crossHost.queryAll((el) => el.tagName === 'LABEL').map((el) => el.textContent);
      const crossWarns = () =>
        crossHost.queryAll((el) => el.className.split(/\s+/).includes('warn')).map((el) => el.textContent);
      const crossButtons = () => crossHost.queryAll((el) => el.tagName === 'BUTTON');

      expect(crossLabels()[0]).toContain('Cable (2 fit · 6.5 m route)');
      expect(crossSelect().disabled).toBe(false);
      expect(crossSelect().options.map((o) => o.textContent)).toEqual([
        '100G QSFP28 AOC',
        '100G QSFP28 DAC (max 3 m < 6.5 m)',
      ]);
      expect(crossWarns()).toEqual(['2 cable(s) on A but 1 on B']);
      expect(crossButtons().find((b) => b.textContent.startsWith('Assign'))!.disabled).toBe(true);

      // Select port 6 on B side -> warning clears, `Assign 2 cables` enables and assigns cleanly.
      await clickCrossPort(1, '6');
      expect(crossWarns()).toEqual([]);
      const crossAssign2 = crossButtons().find((b) => b.textContent === 'Assign 2 cables')!;
      expect(crossAssign2.disabled).toBe(false);
      await act(async () => {
        crossAssign2.dispatch('click');
      });
      expect(liveLayout.crossCables).toHaveLength(2);

      // Selecting an already-cabled cross-rack port (`5` on A) + free port (`7` on B) keeps `Cable (2 fit · 6.5 m route)` and warns `already has a cable`.
      await clickCrossPort(0, '5');
      await clickCrossPort(1, '7');
      expect(crossLabels()[0]).toContain('Cable (2 fit · 6.5 m route)');
      expect(crossWarns()).toEqual(['qsfp28/5 already has a cable']);
      expect(crossButtons().find((b) => b.textContent.startsWith('Assign'))!.disabled).toBe(true);
    } finally {
      await act(async () => {
        designerRoot.unmount();
        crossRoot.unmount();
      });
      await new Promise((r) => setTimeout(r, 0));
      for (const k of keys) {
        const v = saved.get(k);
        if (v === undefined) delete g[k];
        else g[k] = v;
      }
    }
  });
});
