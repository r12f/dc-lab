import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import type { InspectorTab } from '../../features/designer/design-inspector';
import type { DesignEditor } from '../../features/designer/use-design-editor';
import { paint } from '../../theme/paint';
import { endpointKey } from '../design/cable-assign';
import { reconcileDesignPorts, toggleCrossRack } from '../design/cross-rack';
import type { ViewFilter } from '../design/device-filter';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import type { RackDesign } from '../design/types';
import { Library } from '../library/library';
import { parseProjectFile } from '../project/serializer';
import { emptyProject } from '../project/types';

const exampleRawMap = import.meta.glob('../../../examples/rail-32plane-512su-8x100g.dclab.json', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

const noopEditor: DesignEditor = {
  addDevice: () => ({}),
  moveTo: () => undefined,
  setRepeat: () => undefined,
  updatePlacement: () => {},
  duplicatePlacement: () => ({}),
  removePlacement: () => {},
  addCable: () => '',
  addCables: () => [],
  updateCable: () => {},
  removeCable: () => {},
  setCrossRack: () => {},
  rename: () => {},
  setAbbr: () => {},
  pickBomItem: () => {},
  setSiAdjustable: () => {},
};

const makeFilter = (devices: string[] = [], cables: string[] = []): ViewFilter => ({
  hiddenDevices: new Set(devices),
  hiddenCables: new Set(cables),
});

describe('Rack Designer CablingView port cabled status and run click-select under Cables / Devices filters', () => {
  it('preserves cabled port fill (#cad1dc / #b0d2fd / danger) when cable items or peer devices are hidden', async () => {
    const { CablingView, computeCablingLayout } = await import('../../features/designer/cabling-view');
    const lib = new Library(BUILTIN_CATALOG, emptyProject());

    const sw1 = newPlacement('p-1', 'switch-32x100g-qsfp28', 'SW1', { kind: 'rack', position: 1, face: 'front' });
    const sw2 = newPlacement('p-2', 'switch-32x100g-qsfp28', 'SW2', { kind: 'rack', position: 2, face: 'front' });
    const design: RackDesign = {
      ...newDesign('d-dac', 'Leaf Rack', 'network-42ru-600', 'LF'),
      placements: [sw1, sw2],
      cables: [1, 2, 3, 4].map((i) => ({
        id: `c-${i}`,
        from: [{ placementId: 'p-2', portRef: `qsfp28/${i}` }],
        to: [{ placementId: 'p-1', portRef: `qsfp28/${i}` }],
        route: 'left' as const,
        mediaId: 'dac-100g',
        quantity: 1,
      })),
    };

    // 1. Unfiltered baseline: 4 polylines, ports 1..4 shaded #cad1dc, ports 5..32 unplugged (fill="none").
    const baseLayout = computeCablingLayout(lib, design, ['front', 'rear']);
    expect(baseLayout.lines).toHaveLength(4);
    for (let i = 1; i <= 4; i++) {
      expect(baseLayout.used.get(`p-2|qsfp28/${i}|`)).toBe(`c-${i}`);
      expect(baseLayout.used.get(`p-1|qsfp28/${i}|`)).toBe(`c-${i}`);
    }

    const rectFillInHtml = (html: string, key: string): string | undefined => {
      const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const m = new RegExp(`<rect[^>]*data-k="${escaped}"[^>]*fill="([^"]+)"`).exec(html);
      return m?.[1];
    };

    const baseHtml = renderToStaticMarkup(
      <CablingView lib={lib} design={design} editor={noopEditor} onSelectCable={() => {}} />,
    );
    expect((baseHtml.match(/<polyline\b/g) ?? []).length).toBe(4);
    expect(rectFillInHtml(baseHtml, 'p-2|qsfp28/1|')).toBe('#cad1dc');
    expect(rectFillInHtml(baseHtml, 'p-1|qsfp28/4|')).toBe('#cad1dc');
    expect(rectFillInHtml(baseHtml, 'p-2|qsfp28/5|')).toBe('none');

    // 2. Unchecking `100G QSFP28 DAC` (`Cables 0/1`): hides polylines while keeping ports 1..4 shaded #cad1dc.
    const hideCableFilter = makeFilter([], ['dac-100g']);
    const hideCableLayout = computeCablingLayout(lib, design, ['front', 'rear'], hideCableFilter);
    expect(hideCableLayout.lines).toHaveLength(0);
    expect(hideCableLayout.devices.map((d) => `${d.face}:${d.p.label}`)).toEqual([
      'front:SW2',
      'front:SW1',
      'rear:SW2',
      'rear:SW1',
    ]);
    const hideCableHtml = renderToStaticMarkup(
      <CablingView lib={lib} design={design} editor={noopEditor} filter={hideCableFilter} onSelectCable={() => {}} />,
    );
    expect((hideCableHtml.match(/<polyline\b/g) ?? []).length).toBe(0);
    for (let i = 1; i <= 4; i++) {
      expect(rectFillInHtml(hideCableHtml, `p-2|qsfp28/${i}|`)).toBe('#cad1dc');
      expect(rectFillInHtml(hideCableHtml, `p-1|qsfp28/${i}|`)).toBe('#cad1dc');
    }
    expect(rectFillInHtml(hideCableHtml, 'p-2|qsfp28/5|')).toBe('none');

    // 3. Unchecking peer device `SW1` (`Devices 1/2`): omits SW1 and polylines while keeping SW2 ports 1..4 shaded #cad1dc.
    const hidePeerFilter = makeFilter(['p-1']);
    const hidePeerLayout = computeCablingLayout(lib, design, ['front', 'rear'], hidePeerFilter);
    expect(hidePeerLayout.lines).toHaveLength(0);
    expect(hidePeerLayout.devices.map((d) => `${d.face}:${d.p.label}`)).toEqual(['front:SW2', 'rear:SW2']);
    const hidePeerHtml = renderToStaticMarkup(
      <CablingView lib={lib} design={design} editor={noopEditor} filter={hidePeerFilter} onSelectCable={() => {}} />,
    );
    expect((hidePeerHtml.match(/<polyline\b/g) ?? []).length).toBe(0);
    expect(hidePeerHtml).not.toContain('>SW1<');
    for (let i = 1; i <= 4; i++) {
      expect(rectFillInHtml(hidePeerHtml, `p-2|qsfp28/${i}|`)).toBe('#cad1dc');
    }
    expect(rectFillInHtml(hidePeerHtml, 'p-2|qsfp28/5|')).toBe('none');

    // 4. Faulty run (over max length) still colors visible port legs in danger tint even when hidden by filter.
    const faultyDesign: RackDesign = {
      ...design,
      cables: [
        {
          id: 'c-over',
          from: [{ placementId: 'p-2', portRef: 'qsfp28/1' }],
          to: [{ placementId: 'p-1', portRef: 'qsfp28/1' }],
          route: 'left',
          mediaId: 'dac-100g',
          quantity: 1,
          lengthM: 25,
        },
      ],
    };
    const faultyFiltered = computeCablingLayout(lib, faultyDesign, ['front', 'rear'], hideCableFilter);
    expect(faultyFiltered.lines).toHaveLength(0);
    expect(faultyFiltered.runColor.get('c-over')).toBe(paint.danger);

    // 5. Shipped `examples/rail-32plane-512su-8x100g.dclab.json` (`T0 Rail-Leaf Rack`):
    //    unchecking `cat6a` keeps all 42 Cat6A-wired RJ45 connectors shaded `#b0d2fd` instead of `fill="none"`.
    const rawExample = Object.values(exampleRawMap)[0]!;
    const exampleProject = parseProjectFile(rawExample);
    const exampleLib = new Library(BUILTIN_CATALOG, exampleProject);
    const t0Rack = exampleProject.rackDesigns.find((d) => d.abbr === 'T0')!;
    expect(t0Rack).toBeDefined();

    const cat6aEndpoints = t0Rack.cables
      .filter((c) => c.mediaId === 'cat6a')
      .flatMap((c) => [...c.from, ...c.to])
      .map((ep) => endpointKey(ep));
    expect(cat6aEndpoints).toHaveLength(42);

    const t0FilteredHtml = renderToStaticMarkup(
      <CablingView
        lib={exampleLib}
        design={t0Rack}
        editor={noopEditor}
        filter={makeFilter([], ['cat6a'])}
        onSelectCable={() => {}}
      />,
    );
    for (const k of cat6aEndpoints) {
      expect(rectFillInHtml(t0FilteredHtml, k)).toBe('#b0d2fd');
    }
  });

  it('preserves `· cabled` hover status, opens the run in designer.right.cables on click, and avoids phantom focus veils when filtered', async () => {
    const prevGlobals = {
      window: (globalThis as Record<string, unknown>).window,
      document: (globalThis as Record<string, unknown>).document,
      localStorage: (globalThis as Record<string, unknown>).localStorage,
      IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
      HTMLElement: (globalThis as Record<string, unknown>).HTMLElement,
      HTMLInputElement: (globalThis as Record<string, unknown>).HTMLInputElement,
      HTMLSelectElement: (globalThis as Record<string, unknown>).HTMLSelectElement,
      HTMLDetailsElement: (globalThis as Record<string, unknown>).HTMLDetailsElement,
      HTMLIFrameElement: (globalThis as Record<string, unknown>).HTMLIFrameElement,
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
      clear: () => {
        storageMap.clear();
      },
    };

    type Listener = (ev: Record<string, unknown>) => void;
    class FakeIFrameElement {}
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
      invokeListeners(type: string, capture: boolean, ev: Record<string, unknown>): void {
        for (const entry of [...(this.listeners.get(type) ?? [])]) {
          if (entry.capture === capture) entry.fn(ev);
        }
      }
      dispatch(type: string, extra: Record<string, unknown> = {}): void {
        if (this instanceof FakeElement && this.disabled) return;
        const chain: FakeNode[] = [];
        for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) chain.push(cur);
        let stopped = false;
        const ev: Record<string, unknown> = {
          type,
          bubbles: extra.bubbles ?? true,
          cancelable: true,
          defaultPrevented: false,
          button: extra.button ?? 0,
          buttons: extra.buttons ?? 0,
          pointerId: extra.pointerId ?? 1,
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
      selected = false;
      private _value = '';
      readonly style: Record<string, unknown> = { setProperty: () => {}, removeProperty: () => '' };
      private attrs = new Map<string, string>();
      constructor(tag: string, ownerDocument: FakeDocument, isSvg = false) {
        const norm = isSvg ? tag : tag.toUpperCase();
        super(1, norm, ownerDocument);
        this.tagName = norm;
        this.type = norm === 'INPUT' ? 'text' : '';
      }
      get value(): string {
        return this._value;
      }
      set value(v: string) {
        this._value = String(v);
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
      matchesSimple(part: string): boolean {
        const attr = /^\[([\w-]+)\]$/.exec(part);
        if (attr) return this.attrs.has(attr[1]);
        return this.tagName.toLowerCase() === part.toLowerCase();
      }
      closest(selector: string): FakeElement | null {
        const parts = selector.split(',').map((s) => s.trim()).filter(Boolean);
        for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) {
          if (cur instanceof FakeElement && parts.some((p) => cur!.matchesSimple(p))) return cur;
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
      readonly winListeners = new Map<string, Listener[]>();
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
          HTMLElement: FakeElement,
          HTMLInputElement: FakeElement,
          HTMLSelectElement: FakeElement,
          HTMLDetailsElement: FakeElement,
          HTMLIFrameElement: FakeIFrameElement,
          addEventListener: (type: string, fn: Listener) => {
            const list = this.winListeners.get(type) ?? [];
            list.push(fn);
            this.winListeners.set(type, list);
          },
          removeEventListener: (type: string, fn: Listener) => {
            const list = this.winListeners.get(type);
            if (!list) return;
            const i = list.indexOf(fn);
            if (i >= 0) list.splice(i, 1);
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

    const g = globalThis as Record<string, unknown>;
    const doc = new FakeDocument();
    g.localStorage = fakeStorage;
    g.IS_REACT_ACT_ENVIRONMENT = true;
    g.document = doc;
    g.window = doc.defaultView;
    g.HTMLElement = FakeElement;
    g.HTMLInputElement = FakeElement;
    g.HTMLSelectElement = FakeElement;
    g.HTMLDetailsElement = FakeElement;
    g.HTMLIFrameElement = FakeIFrameElement;

    const [{ createRoot }, { CablingView }, { DesignInspector }] = await Promise.all([
      import('react-dom/client'),
      import('../../features/designer/cabling-view'),
      import('../../features/designer/design-inspector'),
    ]);

    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const root = createRoot(container as unknown as Element);

    try {
      const lib = new Library(BUILTIN_CATALOG, emptyProject());
      const sw1 = newPlacement('p-1', 'switch-32x100g-qsfp28', 'SW1', { kind: 'rack', position: 1, face: 'front' });
      const sw2 = newPlacement('p-2', 'switch-32x100g-qsfp28', 'SW2', { kind: 'rack', position: 2, face: 'front' });
      const sw3 = newPlacement('p-3', 'switch-32x100g-qsfp28', 'SW3', { kind: 'rack', position: 3, face: 'front' });
      let liveDesign: RackDesign = reconcileDesignPorts(lib, {
        ...newDesign('d-live', 'Leaf Rack', 'network-42ru-600', 'LF'),
        placements: [sw1, sw2, sw3],
        cables: [1, 2, 3, 4].map((i) => ({
          id: `c-${i}`,
          from: [{ placementId: 'p-2', portRef: `qsfp28/${i}` }],
          to: [{ placementId: 'p-1', portRef: `qsfp28/${i}` }],
          route: 'left' as const,
          mediaId: 'dac-100g',
          quantity: 1,
        })),
      });
      // Mark SW3 port 1 as cross-rack to also test cross-rack warning feedback
      liveDesign = { ...liveDesign, crossRack: toggleCrossRack(liveDesign, [{ placementId: 'p-3', portRef: 'qsfp28/1' }], lib).crossRack };

      let liveFilter: ViewFilter = makeFilter([], ['dac-100g']);
      let liveTab: InspectorTab = 'summary';
      let livePlacementId: string | undefined;
      let liveCableId: string | undefined;

      const editor: DesignEditor = {
        ...noopEditor,
        setCrossRack: (crossRack) => {
          liveDesign = { ...liveDesign, crossRack };
          renderNow();
        },
      };

      const renderNow = () => {
        root.render(
          <div>
            <CablingView
              lib={lib}
              design={liveDesign}
              editor={editor}
              selectedCableId={liveCableId}
              filter={liveFilter}
              onSelectCable={(id) => {
                liveCableId = id;
                if (id) {
                  livePlacementId = undefined;
                  liveTab = 'cables';
                }
                renderNow();
              }}
            />
            <DesignInspector
              lib={lib}
              design={liveDesign}
              editor={editor}
              placementId={livePlacementId}
              onSelectPlacement={(id) => {
                livePlacementId = id;
                renderNow();
              }}
              tab={liveTab}
              onTabChange={(t) => {
                liveTab = t;
                renderNow();
              }}
              cableId={liveCableId}
              onSelectCable={(id) => {
                liveCableId = id;
                renderNow();
              }}
              onError={() => {}}
            />
          </div>,
        );
      };

      await act(async () => {
        renderNow();
      });

      const portRect = (key: string) =>
        container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('data-k') === key)[0]!;
      const barText = () =>
        container.queryAll((el) => el.className === 'cabling-bar')[0]?.textContent ?? '';

      // A. With `100G QSFP28 DAC` unchecked (`Cables 0/1`):
      //    1) SW2 port 1 keeps `#cad1dc` fill and hovering displays `· cabled`.
      const sw2Port1 = portRect('p-2|qsfp28/1|');
      expect(sw2Port1.getAttribute('fill')).toBe('#cad1dc');
      await act(async () => {
        sw2Port1.dispatch('pointerover');
      });
      expect(barText()).toContain('SW2 qsfp28/1 · 100G QSFP28 · cabled');

      //    2) Clicking SW2 port 1 opens `c-1` in `designer.right.cables` and reports `SW2 qsfp28/1 is already connected`.
      await act(async () => {
        sw2Port1.dispatch('pointerdown', { button: 0 });
        for (const fn of doc.winListeners.get('pointerup') ?? []) fn({ type: 'pointerup' });
      });
      expect(liveTab).toBe('cables');
      expect(liveCableId).toBe('c-1');
      const openCards = container.queryAll((el) => el.tagName === 'DETAILS' && el.open);
      expect(openCards).toHaveLength(1);
      expect(openCards[0]!.textContent).toContain('SW2 qsfp28/1 → SW1 qsfp28/1 · left');
      expect(barText()).toContain('SW2 qsfp28/1 is already connected');
      // Hidden DAC polylines stay hidden even while `c-1` is focused, while its visible connectors highlight on the veil:
      expect(container.queryAll((el) => el.tagName === 'polyline')).toHaveLength(0);
      expect(container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('fill-opacity') === '0.6')).toHaveLength(1);

      //    3) Selecting a second port on SW1 (`qsfp28/5`) keeps compatible cables (`Cable (2 fit)`) and surfaces `SW2 qsfp28/1 is already connected`.
      await act(async () => {
        portRect('p-1|qsfp28/5|').dispatch('pointerdown', { button: 0 });
        for (const fn of doc.winListeners.get('pointerup') ?? []) fn({ type: 'pointerup' });
      });
      expect(barText()).toContain('Cable (2 fit)');
      expect(barText()).toContain('SW2 qsfp28/1 is already connected');

      // Clear selection and switch back to `Devices` filter (`SW1` unchecked, `DAC` checked):
      const clearBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Clear')[0]!;
      await act(async () => {
        clearBtn.dispatch('click');
        liveCableId = undefined;
        liveTab = 'summary';
        liveFilter = makeFilter(['p-1'], []);
        renderNow();
      });

      // B. With peer `SW1` unchecked in `Devices`:
      //    Hovering SW2 port 1 still shows `· cabled`, and clicking it opens `c-1` in `designer.right.cables`.
      const sw2Port1PeerHidden = portRect('p-2|qsfp28/1|');
      expect(sw2Port1PeerHidden.getAttribute('fill')).toBe('#cad1dc');
      await act(async () => {
        sw2Port1PeerHidden.dispatch('pointerover');
      });
      expect(barText()).toContain('SW2 qsfp28/1 · 100G QSFP28 · cabled');

      await act(async () => {
        sw2Port1PeerHidden.dispatch('pointerdown', { button: 0 });
        for (const fn of doc.winListeners.get('pointerup') ?? []) fn({ type: 'pointerup' });
      });
      expect(liveTab).toBe('cables');
      expect(liveCableId).toBe('c-1');
      expect(container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!.textContent).toContain(
        'SW2 qsfp28/1 → SW1 qsfp28/1 · left',
      );

      // C. Hiding BOTH `SW1` and `SW2` while `c-1` remains selected in `Cables` does NOT dim visible `SW3` with a phantom veil:
      await act(async () => {
        liveFilter = makeFilter(['p-1', 'p-2'], []);
        renderNow();
      });
      expect(container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('data-k') === 'p-3|qsfp28/1|')).toHaveLength(1);
      expect(container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('fill-opacity') === '0.6')).toHaveLength(0);

      // D. Shipped `T0 Rail-Leaf Rack` (`examples/rail-32plane-512su-8x100g.dclab.json`) hover check on `PDU-A mgmt/1`:
      const rawExample = Object.values(exampleRawMap)[0]!;
      const exampleProject = parseProjectFile(rawExample);
      const exampleLib = new Library(BUILTIN_CATALOG, exampleProject);
      const t0Rack = exampleProject.rackDesigns.find((d) => d.abbr === 'T0')!;
      const pduA = t0Rack.placements.find((p) => p.label === 'PDU-A')!;

      await act(async () => {
        root.render(
          <CablingView
            lib={exampleLib}
            design={t0Rack}
            editor={noopEditor}
            filter={makeFilter([], ['cat6a'])}
            onSelectCable={() => {}}
          />,
        );
      });
      const pduMgmtRect = portRect(`${pduA.id}|mgmt/1|`);
      expect(pduMgmtRect.getAttribute('fill')).toBe('#b0d2fd');
      await act(async () => {
        pduMgmtRect.dispatch('pointerover');
      });
      expect(barText()).toContain('PDU-A mgmt/1 · 1G RJ45 · cabled');
    } finally {
      await act(async () => {
        root.unmount();
      });
      await new Promise((r) => setTimeout(r, 0));
      for (const [k, v] of Object.entries(prevGlobals)) {
        if (v === undefined) delete g[k];
        else g[k] = v;
      }
    }
  });
});
