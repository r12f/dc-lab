import { act } from 'react';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { CrossCablingPanel, type CrossSides } from '../../features/layout/cross-cabling-panel';
import { Library } from '../library/library';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { emptyProject } from '../project/types';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { toggleCrossRack } from '../design/cross-rack';
import type { RackDesign } from '../design/types';
import { assignTiles } from '../layout/assign';
import { applicableCrossCables, crossRackLayout, estimateRackPairLengthM } from '../layout/cross-cables';
import { traceTopology } from '../layout/topo-trace';
import { newLayout, withColo } from '../layout/factory';
import { addAisleAfter, addRowAfter, addTrayOver } from '../layout/insert';
import type { CrossRackCable, DcLayout } from '../layout/types';

const rack = (id: string, deviceId: string, portRef: string): RackDesign => ({
  id, name: id, templateId: 'network-48ru-600', cables: [],
  placements: [{ id: `${id}-d`, deviceId, label: 'D1', mount: { kind: 'rack', position: 10, face: 'front' }, portSettings: {}, groupSettings: {} }],
  crossRack: [{ placementId: `${id}-d`, portRef, connector: 1 }],
} as unknown as RackDesign);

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
    createTextNode(text: string): FakeText {
      return new FakeText(text, this);
    }
  }
  return { FakeDocument, FakeElement, FakeIFrameElement };
}

describe('cross cabling panel', () => {
  it('a one-leg port marked on connector 1 is pickable (not a blank placeholder)', () => {
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());
    const designs = [rack('sw', 'switch-64x1600g-osfp', 'service/1'), rack('fh', 'fiber-housing-2ru-288xmmc16', 'rt1/1')];
    const layout: DcLayout = {
      ...newLayout('l', 'L'),
      assignments: designs.map((d) => ({ id: `a-${d.id}`, rowId: 'r', startTile: 0, designId: d.id, label: d.id })),
    };
    const html = renderToStaticMarkup(
      <CrossCablingPanel lib={lib} designs={(id) => designs.find((d) => d.id === id)} layout={layout}
        sides={{ a: 'a-sw', b: 'a-fh' }} onSides={() => {}} onChange={() => {}} />,
    );
    // Each side shows its marked connector as a button, labelled with the plain port name.
    expect(html.match(/<button[^>]*class="cross-port[^"]*"[^>]*>[^<]+<\/button>/g)?.length).toBe(2);
  });

  it('scopes candidate cables to set rack sides and suppresses over-length warnings in layout.right.cabling-panel until connectors are selected on both sides', async () => {
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());

    const ocsRack = newDesign('ocs-rack', 'OCS Rack', 'network-42ru-600', 'OCS');
    ocsRack.placements.push(
      newPlacement('ocs1', 'ocs-64x64', 'OCS1', { kind: 'rack', position: 20, face: 'front' }),
    );
    ocsRack.crossRack = toggleCrossRack(
      ocsRack,
      [1, 2, 3, 4].map((i) => ({ placementId: 'ocs1', portRef: `lc/${i}` })),
      lib,
    ).crossRack;

    const osfp1600Rack = newDesign('osfp16-rack', '1.6T Spine Rack', 'network-42ru-600', 'SPN');
    osfp1600Rack.placements.push(
      newPlacement('sw1', 'switch-64x1600g-osfp', 'SW1', { kind: 'rack', position: 20, face: 'front' }),
    );
    osfp1600Rack.crossRack = toggleCrossRack(
      osfp1600Rack,
      [1, 2].map((i) => ({ placementId: 'sw1', portRef: `osfp/${i}` })),
      lib,
    ).crossRack;

    const osfp800Rack = newDesign('osfp8-rack', '800G Spine Rack', 'network-42ru-600', 'SP8');
    osfp800Rack.placements.push(
      newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 20, face: 'front' }),
    );
    osfp800Rack.crossRack = toggleCrossRack(
      osfp800Rack,
      [1, 2].map((i) => ({ placementId: 'sw1', portRef: `osfp/${i}` })),
      lib,
    ).crossRack;

    const designs = (id: string) =>
      ({
        [ocsRack.id]: ocsRack,
        [osfp1600Rack.id]: osfp1600Rack,
        [osfp800Rack.id]: osfp800Rack,
      })[id];

    // Build Row + Aisle + Tray layout and assign adjacent OCS racks (`Row1-01` and `Row1-02`, 7 m route)
    // plus OSFP racks (`Row1-03`, `Row1-04` at 7 m route; `Row1-05`, `Row1-16` at > 7 m route).
    const withRow = addRowAfter(newLayout('dc-ocs', 'Optical Hall'));
    const rowId = withRow.id!;
    const withAisle = addAisleAfter(withRow.layout, rowId);
    const withTray = addTrayOver(withAisle.layout, withAisle.id!);
    let liveLayout: DcLayout = withColo(withTray.layout, {
      rows: withTray.layout.colos[0]!.rows.map((r) => (r.id === rowId ? { ...r, tileCount: 20 } : r)),
    });
    liveLayout = assignTiles(
      lib,
      designs,
      liveLayout,
      [
        { rowId, tile: 0 },
        { rowId, tile: 1 },
      ],
      ocsRack.id,
    ).layout;
    liveLayout = assignTiles(
      lib,
      designs,
      liveLayout,
      [
        { rowId, tile: 2 },
        { rowId, tile: 3 },
      ],
      osfp1600Rack.id,
    ).layout;
    liveLayout = assignTiles(
      lib,
      designs,
      liveLayout,
      [
        { rowId, tile: 4 },
        { rowId, tile: 15 },
      ],
      osfp800Rack.id,
    ).layout;

    const [ocsA, ocsB, osfp16A, osfp16B, osfp8A, osfp8B] = liveLayout.assignments;
    expect(estimateRackPairLengthM(lib, designs, liveLayout, ocsA.id, ocsB.id)).toBe(7);
    expect(estimateRackPairLengthM(lib, designs, liveLayout, osfp16A.id, osfp16B.id)).toBe(7);
    expect(estimateRackPairLengthM(lib, designs, liveLayout, osfp8A.id, osfp8B.id)).toBeGreaterThan(7);

    // Domain checks on `applicableCrossCables` with `sides`:
    expect(applicableCrossCables(lib, designs, liveLayout, [], [], {})).toEqual([]);
    expect(applicableCrossCables(lib, designs, liveLayout, [], [], { a: ocsA.id }).map((c) => c.id)).toEqual([
      'lc-om4',
      'lc-smf',
      'mpo12-4xlc-smf-breakout',
    ]);
    expect(applicableCrossCables(lib, designs, liveLayout, [], [], { a: ocsA.id, b: ocsB.id }).map((c) => c.id)).toEqual([
      'lc-om4',
      'lc-smf',
    ]);
    expect(applicableCrossCables(lib, designs, liveLayout, [], [], { a: ocsA.id, b: osfp16A.id })).toEqual([]);

    // Interactive checks on `CrossCablingPanel` (`layout.right.cabling-panel`):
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
    const host = doc.createElement('div');
    doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    try {
      let sides: CrossSides = {};
      const renderPanel = () => {
        root.render(
          <CrossCablingPanel
            lib={lib}
            designs={designs}
            layout={liveLayout}
            sides={sides}
            onSides={(next) => {
              sides = next;
              renderPanel();
            }}
            onChange={(crossCables: CrossRackCable[]) => {
              liveLayout = { ...liveLayout, crossCables };
              renderPanel();
            }}
          />,
        );
      };

      const cableSelect = () => host.queryAll((el) => el.tagName === 'SELECT')[0]!;
      const labels = () => host.queryAll((el) => el.tagName === 'LABEL').map((el) => el.textContent);
      const warns = () =>
        host.queryAll((el) => el.className.split(/\s+/).includes('warn')).map((el) => el.textContent);
      const buttons = () => host.queryAll((el) => el.tagName === 'BUTTON');
      const sideCols = () => host.queryAll((el) => el.className.split(/\s+/).includes('cross-side'));
      const clickPort = async (sideIdx: 0 | 1, labelText: string) => {
        const btn = sideCols()[sideIdx]!.queryAll(
          (el) => el.tagName === 'BUTTON' && el.className.includes('cross-port') && el.textContent === labelText,
        )[0];
        expect(btn, `missing cross-port button ${labelText} on side ${sideIdx}`).toBeDefined();
        await act(async () => {
          btn.dispatch('pointerdown', { button: 0, pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 200 });
          doc.defaultView.dispatchEvent('pointerup', { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 200 });
        });
      };

      // 1. Neither rack side set -> disabled placeholder, zero warnings.
      await act(async () => {
        renderPanel();
      });
      expect(cableSelect().disabled).toBe(true);
      expect(warns()).toEqual([]);

      // 2. Repro Step 3: Set A = Row1-01, B = Row1-02 (OCS racks, 7 m route, 0 connectors selected):
      //    Shows only the 2 compatible LC duplex cables (never `37 fit` or `1.6T OSFP AEC`) and zero warnings.
      sides = { a: ocsA.id, b: ocsB.id };
      await act(async () => {
        renderPanel();
      });
      expect(labels()[0]).toContain('Cable (2 fit · 7 m route)');
      expect(cableSelect().options.map((o) => o.textContent)).toEqual([
        'LC to LC MMF (OM4) duplex patch (2F)',
        'LC to LC SMF duplex patch (2F)',
      ]);
      expect(warns()).toEqual([]);

      // 3. Repro Step 4: Select LC port 1 on A side, then LC port 1 on B side, then click `Assign 1 cable`:
      //    Zero warnings on 1-sided selection, 2-sided selection, and after `Assign` clears the selection!
      await clickPort(0, '1');
      expect(labels()[0]).toContain('Cable (2 fit · 7 m route)');
      expect(warns()).toEqual([]);

      await clickPort(1, '1');
      expect(warns()).toEqual([]);
      const assign1 = buttons().find((b) => b.textContent === 'Assign 1 cable')!;
      expect(assign1.disabled).toBe(false);
      await act(async () => {
        assign1.dispatch('click');
      });
      expect(liveLayout.crossCables).toHaveLength(1);
      expect(liveLayout.crossCables![0]!.mediaId).toBe('lc-om4');
      expect(labels()[0]).toContain('Cable (2 fit · 7 m route)');
      expect(cableSelect().options.map((o) => o.textContent)).toEqual([
        'LC to LC MMF (OM4) duplex patch (2F)',
        'LC to LC SMF duplex patch (2F)',
      ]);
      expect(warns()).toEqual([]);

      // 4. Racks with `64x1.6T OSFP Switch` (`1.6T OSFP AEC` max 5 m, `1.6T OSFP DAC` max 1 m) on a 7 m route:
      //    - With 0 connectors selected (or 1 side selected), NO over-length `.warn` banner renders.
      //    - Once connectors are selected on BOTH sides, `1.6T OSFP AEC length 7 m exceeds max 5 m` surfaces before Assign.
      sides = { a: osfp16A.id, b: osfp16B.id };
      await act(async () => {
        renderPanel();
      });
      expect(labels()[0]).toContain('Cable (2 fit · 7 m route)');
      expect(cableSelect().options.map((o) => o.textContent)).toEqual([
        '1.6T OSFP AEC (max 5 m < 7 m)',
        '1.6T OSFP DAC (max 1 m < 7 m)',
      ]);
      expect(warns()).toEqual([]);

      await clickPort(0, '1');
      expect(warns()).toEqual([]);

      await clickPort(1, '1');
      expect(warns()).toEqual(['1.6T OSFP AEC length 7 m exceeds max 5 m']);

      // Clearing B side removes the two-sided selection and hides the over-length preview warning immediately.
      const clearB = sideCols()[1]!.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === 'clear 1')[0]!;
      await act(async () => {
        clearB.dispatch('click');
      });
      expect(warns()).toEqual([]);

      // 5. Racks with `64x800G OSFP Switch` (`aec-800g` max 7 m, `aoc-800g` max 100 m, `dac-800g` max 2 m) over > 7 m route:
      //    Auto-pick selects in-length `800G OSFP AOC` without false warnings when selecting ports on both sides.
      sides = { a: osfp8A.id, b: osfp8B.id };
      await act(async () => {
        renderPanel();
      });
      expect(cableSelect().value).toBe('aoc-800g');
      expect(warns()).toEqual([]);

      await clickPort(0, '1');
      await clickPort(1, '1');
      expect(cableSelect().value).toBe('aoc-800g');
      expect(warns()).toEqual([]);
    } finally {
      await act(async () => {
        root.unmount();
      });
      await new Promise((r) => setTimeout(r, 0));
      for (const k of keys) {
        const v = saved.get(k);
        if (v === undefined) delete g[k];
        else g[k] = v;
      }
    }
  });

  it('keeps 1:1 cables selected and surfaces mismatch warnings on unequal A/B MPO-8 switch and patch-housing selections in CrossCablingPanel', async () => {
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());

    let mpoRack = newDesign('mpo-rack', 'MPO Spine Rack', 'network-48ru-600', 'MPO');
    mpoRack.placements.push(
      newPlacement('pp1', 'fiber-housing-2ru-144xmpo8', 'PP1', { kind: 'rack', position: 44, face: 'front' }),
      {
        ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 40, face: 'front' }),
        breakoutProfileId: 'all-2x400g',
      },
    );
    mpoRack = {
      ...mpoRack,
      crossRack: toggleCrossRack(
        mpoRack,
        [
          ...[1, 2, 3, 4].map((i) => ({ placementId: 'pp1', portRef: `rc1/${i}`, connector: 1 })),
          { placementId: 'sw1', portRef: 'osfp/1', connector: 1 },
          { placementId: 'sw1', portRef: 'osfp/1', connector: 2 },
          { placementId: 'sw1', portRef: 'osfp/2', connector: 1 },
          { placementId: 'sw1', portRef: 'osfp/2', connector: 2 },
        ],
        lib,
      ).crossRack,
    };

    const designs = (id: string) => (id === mpoRack.id ? mpoRack : undefined);
    const r1 = addRowAfter(newLayout('dc-mpo', 'MPO Hall'));
    const a1 = addAisleAfter(r1.layout, r1.id!);
    const t1 = addTrayOver(a1.layout, a1.id!);
    const r2 = addRowAfter(t1.layout, a1.id!);
    let liveLayout = assignTiles(
      lib,
      designs,
      r2.layout,
      [
        { rowId: r1.id!, tile: 0 },
        { rowId: r2.id!, tile: 0 },
      ],
      mpoRack.id,
    ).layout;
    const [rackA, rackB] = liveLayout.assignments;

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
    const host = doc.createElement('div');
    doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    try {
      let sides: CrossSides = { a: rackA.id, b: rackB.id };
      const renderPanel = () => {
        root.render(
          <CrossCablingPanel
            lib={lib}
            designs={designs}
            layout={liveLayout}
            sides={sides}
            onSides={(next) => {
              sides = next;
              renderPanel();
            }}
            onChange={(crossCables: CrossRackCable[]) => {
              liveLayout = { ...liveLayout, crossCables };
              renderPanel();
            }}
          />,
        );
      };

      const cableSelect = () => host.queryAll((el) => el.tagName === 'SELECT')[0]!;
      const warns = () =>
        host.queryAll((el) => el.className.split(/\s+/).includes('warn')).map((el) => el.textContent);
      const assignBtn = () =>
        host.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.startsWith('Assign'))[0]!;
      const sideCols = () => host.queryAll((el) => el.className.split(/\s+/).includes('cross-side'));
      const clickDevicePort = async (sideIdx: 0 | 1, deviceLabel: string, portLabel: string) => {
        const dev = sideCols()[sideIdx]!.queryAll(
          (el) =>
            el.className.split(/\s+/).includes('cross-device') &&
            el.queryAll((c) => c.className.includes('cross-device-name') && c.textContent === deviceLabel).length > 0,
        )[0];
        expect(dev, `missing device ${deviceLabel} on side ${sideIdx}`).toBeDefined();
        const btn = dev.queryAll(
          (el) => el.tagName === 'BUTTON' && el.className.includes('cross-port') && el.textContent === portLabel,
        )[0];
        expect(btn, `missing port ${portLabel} on ${deviceLabel} side ${sideIdx}`).toBeDefined();
        await act(async () => {
          btn.dispatch('pointerdown', { button: 0, pointerId: 1, pointerType: 'mouse', clientX: 50, clientY: 50 });
          doc.defaultView.dispatchEvent('pointerup', { pointerId: 1, pointerType: 'mouse', clientX: 50, clientY: 50 });
        });
      };

      await act(async () => {
        renderPanel();
      });

      // Scenario A: SW1 Front MPO-8 — select 2 connectors (`1A`, `1B`) on A side and 1 connector (`1A`) on B side.
      // Auto-pick stays on a 1:1 patch cable (never switching to 2x2 or 4x2 shuffle), disables Assign, and warns.
      await clickDevicePort(0, 'SW1', '1A');
      await clickDevicePort(0, 'SW1', '1B');
      await clickDevicePort(1, 'SW1', '1A');

      expect(['mpo12-smf', 'mpo8-smf']).toContain(cableSelect().value);
      expect(warns()).toEqual(['2 cable(s) on A but 1 on B']);
      expect(assignBtn().textContent).toBe('Assign');
      expect(assignBtn().disabled).toBe(true);

      // Explicitly selecting 2x2 shuffle also warns and keeps Assign disabled until B has 2 connectors.
      await act(async () => {
        cableSelect().value = 'mpo8-2x2-shuffle-smf';
        cableSelect().dispatch('change');
      });
      expect(warns()).toEqual(['1 B connectors is not a multiple of 2 (cable B end)']);
      expect(assignBtn().disabled).toBe(true);

      await clickDevicePort(1, 'SW1', '1B');
      expect(warns()).toEqual([]);
      expect(assignBtn().textContent).toBe('Assign 1 cable');
      expect(assignBtn().disabled).toBe(false);

      // Clear both sides and reset Cable to auto-pick for Scenario B.
      for (const sideIdx of [0, 1] as const) {
        const clr = sideCols()[sideIdx]!.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === 'clear 2')[0]!;
        await act(async () => {
          clr.dispatch('click');
        });
      }
      await act(async () => {
        cableSelect().value = '';
        cableSelect().dispatch('change');
      });

      // Scenario B: PP1 Rear MPO-8 — select 3 connectors (`1A`, `1B`, `1C`) on A side and 2 (`1A`, `1B`) on B side.
      await clickDevicePort(0, 'PP1', '1A');
      await clickDevicePort(0, 'PP1', '1B');
      await clickDevicePort(0, 'PP1', '1C');
      await clickDevicePort(1, 'PP1', '1A');
      await clickDevicePort(1, 'PP1', '1B');

      expect(cableSelect().value).toBe('mpo8-160f-trunk-smf');
      expect(warns()).toEqual(['3 connector(s) on A but 2 on B']);
      expect(assignBtn().textContent).toBe('Assign');
      expect(assignBtn().disabled).toBe(true);

      // Selecting the 3rd connector (`1C`) on B side clears the warning, enables `Assign 1 cable`, and traces 3 1:1 links.
      await clickDevicePort(1, 'PP1', '1C');
      expect(warns()).toEqual([]);
      expect(assignBtn().textContent).toBe('Assign 1 cable');
      expect(assignBtn().disabled).toBe(false);

      await act(async () => {
        assignBtn().dispatch('click');
      });
      expect(liveLayout.crossCables).toHaveLength(1);
      const traced = traceTopology(lib, designs, liveLayout, { assignmentId: rackA.id });
      expect(traced.links).toHaveLength(3);
    } finally {
      await act(async () => {
        root.unmount();
      });
      await new Promise((r) => setTimeout(r, 0));
      for (const k of keys) {
        const v = saved.get(k);
        if (v === undefined) delete g[k];
        else g[k] = v;
      }
    }
  });

  it('renders per-port connector slots in mixed multi-connector, direct-attach, single-connector optic, and empty-cage port groups', async () => {
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());

    let mixedRack = newDesign('mixed-rack', 'New rack design', 'network-48ru-600', 'NEW');
    mixedRack.placements.push({
      ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
      portSettings: {
        'osfp/1': { reach: '2xDR4' },
        'osfp/2': { reach: 'AEC' },
        'osfp/3': { reach: 'DR8' },
        'osfp/5': { reach: '2xDR4' },
      },
    });
    mixedRack = {
      ...mixedRack,
      crossRack: toggleCrossRack(
        mixedRack,
        [
          { placementId: 'sw1', portRef: 'osfp/1', connector: 1 },
          { placementId: 'sw1', portRef: 'osfp/1', connector: 2 },
          { placementId: 'sw1', portRef: 'osfp/2' },
          { placementId: 'sw1', portRef: 'osfp/3', connector: 1 },
          { placementId: 'sw1', portRef: 'osfp/4' },
        ],
        lib,
      ).crossRack,
    };

    // Also verify a 2-connector port (`2xDR4`) where ONLY leg 1 (`1A`) is marked cross-rack in the group:
    // port 1 must still show `1A` (button) + `1B` (blank), while single-connector ports stay single-slot.
    let singleLegMarkedRack = newDesign('half-2xdr4', 'Half 2xDR4', 'network-48ru-600', 'HLF');
    singleLegMarkedRack.placements.push({
      ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
      portSettings: {
        'osfp/1': { reach: '2xDR4' },
      },
    });
    singleLegMarkedRack = {
      ...singleLegMarkedRack,
      crossRack: toggleCrossRack(
        singleLegMarkedRack,
        [{ placementId: 'sw1', portRef: 'osfp/1', connector: 1 }],
        lib,
      ).crossRack,
    };
    const halfRow = addRowAfter(newLayout('dc-half', 'Half Hall'));
    const halfLayout = assignTiles(
      lib,
      (id) => (id === singleLegMarkedRack.id ? singleLegMarkedRack : undefined),
      halfRow.layout,
      [
        { rowId: halfRow.id!, tile: 0 },
        { rowId: halfRow.id!, tile: 1 },
      ],
      singleLegMarkedRack.id,
    ).layout;
    const halfHtml = renderToStaticMarkup(
      <CrossCablingPanel
        lib={lib}
        designs={(id) => (id === singleLegMarkedRack.id ? singleLegMarkedRack : undefined)}
        layout={halfLayout}
        sides={{ a: halfLayout.assignments[0]!.id, b: halfLayout.assignments[1]!.id }}
        onSides={() => {}}
        onChange={() => {}}
      />,
    );
    expect(halfHtml).toContain('<button type="button" title="SW1 1A" class="cross-port">1A</button>');
    expect(halfHtml).toContain('title="1B — not cross-rack">1B</span>');
    expect(halfHtml).toContain('title="2 — not cross-rack">2</span>');
    expect(halfHtml).not.toContain('title="2A — not cross-rack"');

    // Verify `crossRackLayout` exposes per-port connector legs (`[1, 2]`, `[undefined]`, `[1]`, `[undefined]`, `[1, 2]`, `[undefined]`).
    const [crossDev] = crossRackLayout(lib, mixedRack);
    const osfpGroup = crossDev!.faces[0]!.groups.find((g) => g.group.id === 'osfp')!;
    expect(osfpGroup.portLegs.slice(0, 6)).toEqual([
      [1, 2],
      [undefined],
      [1],
      [undefined],
      [1, 2],
      [undefined],
    ]);

    const designs = (id: string) => (id === mixedRack.id ? mixedRack : undefined);
    const r = addRowAfter(newLayout('dc-mixed', 'Mixed Hall'));
    let liveLayout = assignTiles(
      lib,
      designs,
      r.layout,
      [
        { rowId: r.id!, tile: 0 },
        { rowId: r.id!, tile: 1 },
      ],
      mixedRack.id,
    ).layout;
    const [rackA, rackB] = liveLayout.assignments;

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
    const host = doc.createElement('div');
    doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    try {
      let sides: CrossSides = { a: rackA!.id, b: rackB!.id };
      const renderPanel = () => {
        root.render(
          <CrossCablingPanel
            lib={lib}
            designs={designs}
            layout={liveLayout}
            sides={sides}
            onSides={(next) => {
              sides = next;
              renderPanel();
            }}
            onChange={(crossCables: CrossRackCable[]) => {
              liveLayout = { ...liveLayout, crossCables };
              renderPanel();
            }}
          />,
        );
      };

      const sideCols = () => host.queryAll((el) => el.className.split(/\s+/).includes('cross-side'));
      const assignBtn = () =>
        host.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.startsWith('Assign'))[0]!;
      const clickPort = async (sideIdx: 0 | 1, portLabel: string) => {
        const btn = sideCols()[sideIdx]!.queryAll(
          (el) => el.tagName === 'BUTTON' && el.className.includes('cross-port') && el.textContent === portLabel,
        )[0];
        expect(btn, `missing cross-port button ${portLabel} on side ${sideIdx}`).toBeDefined();
        await act(async () => {
          btn!.dispatch('pointerdown', { button: 0, pointerId: 1, pointerType: 'mouse', clientX: 50, clientY: 50 });
          doc.defaultView.dispatchEvent('pointerup', { pointerId: 1, pointerType: 'mouse', clientX: 50, clientY: 50 });
        });
      };

      await act(async () => {
        renderPanel();
      });

      // Inspect ports 1..6 in `.cross-cell` on Side A:
      const osfpCells = sideCols()[0]!.queryAll((el) => el.className.split(/\s+/).includes('cross-cell')).slice(0, 6);
      const describeCell = (cell: InstanceType<typeof FakeElement>) =>
        cell.childNodes
          .filter((n): n is InstanceType<typeof FakeElement> => n instanceof FakeElement)
          .map((el) => `${el.tagName}:${el.textContent}:${el.getAttribute('title')}`);

      expect(describeCell(osfpCells[0]!)).toEqual([
        'BUTTON:1A:SW1 1A',
        'BUTTON:1B:SW1 1B',
      ]);
      expect(describeCell(osfpCells[1]!)).toEqual([
        'BUTTON:2:SW1 2',
      ]);
      expect(describeCell(osfpCells[2]!)).toEqual([
        'BUTTON:3:SW1 3',
      ]);
      expect(describeCell(osfpCells[3]!)).toEqual([
        'BUTTON:4:SW1 4',
      ]);
      expect(describeCell(osfpCells[4]!)).toEqual([
        'SPAN:5A:5A — not cross-rack',
        'SPAN:5B:5B — not cross-rack',
      ]);
      expect(describeCell(osfpCells[5]!)).toEqual([
        'SPAN:6:6 — not cross-rack',
      ]);

      // Wire all five cross-rack endpoints (`1A`, `1B`, `2`, `3`, `4`) end-to-end across Side A and Side B:
      // 1) Port 1 (`1A`, `1B` — `2xDR4`)
      await clickPort(0, '1A');
      await clickPort(0, '1B');
      await clickPort(1, '1A');
      await clickPort(1, '1B');
      expect(assignBtn().textContent).toBe('Assign 2 cables');
      expect(assignBtn().disabled).toBe(false);
      await act(async () => {
        assignBtn().dispatch('click');
      });

      // 2) Port 2 (`2` — `AEC` direct-attach)
      await clickPort(0, '2');
      await clickPort(1, '2');
      expect(assignBtn().textContent).toBe('Assign 1 cable');
      expect(assignBtn().disabled).toBe(false);
      await act(async () => {
        assignBtn().dispatch('click');
      });

      // 3) Port 3 (`3` — `DR8` single-connector optic)
      await clickPort(0, '3');
      await clickPort(1, '3');
      expect(assignBtn().textContent).toBe('Assign 1 cable');
      expect(assignBtn().disabled).toBe(false);
      await act(async () => {
        assignBtn().dispatch('click');
      });

      // 4) Port 4 (`4` — empty cage)
      await clickPort(0, '4');
      await clickPort(1, '4');
      expect(assignBtn().textContent).toBe('Assign 1 cable');
      expect(assignBtn().disabled).toBe(false);
      await act(async () => {
        assignBtn().dispatch('click');
      });

      expect(liveLayout.crossCables).toHaveLength(5);
      expect(liveLayout.crossCables!.map((c) => [c.from[0]!.portRef, c.from[0]!.connector])).toEqual([
        ['osfp/1', 1],
        ['osfp/1', 2],
        ['osfp/2', undefined],
        ['osfp/3', 1],
        ['osfp/4', undefined],
      ]);

      // All 5 endpoints now show as cabled (`— cabled`) and trace end-to-end in `traceTopology`.
      const updatedCells = sideCols()[0]!.queryAll((el) => el.className.split(/\s+/).includes('cross-cell')).slice(0, 4);
      expect(describeCell(updatedCells[0]!)).toEqual([
        'BUTTON:1A:SW1 1A — cabled',
        'BUTTON:1B:SW1 1B — cabled',
      ]);
      expect(describeCell(updatedCells[1]!)).toEqual(['BUTTON:2:SW1 2 — cabled']);
      expect(describeCell(updatedCells[2]!)).toEqual(['BUTTON:3:SW1 3 — cabled']);
      expect(describeCell(updatedCells[3]!)).toEqual(['BUTTON:4:SW1 4 — cabled']);

      const traced = traceTopology(lib, designs, liveLayout, { assignmentId: rackA!.id }, { assignmentId: rackB!.id });
      expect(traced.links.filter((l) => l.kind === 'cross')).toHaveLength(5);
    } finally {
      await act(async () => {
        root.unmount();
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
