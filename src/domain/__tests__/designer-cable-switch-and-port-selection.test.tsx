import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import type { CableRun, RackDesign } from '../design/types';
import { resolvePort } from '../device/port-settings';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { DesignInspector, type InspectorTab } from '../../features/designer/design-inspector';
import { PortConfigEditor } from '../../features/designer/port-config-editor';
import type { DesignEditor } from '../../features/designer/use-design-editor';

describe('Rack Designer cable switching endpoint trimming, details collapse, and placement port bounds', () => {
  it('rejects out-of-range port indices in PortConfigEditor and resolvePort', () => {
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());
    const sw32 = lib.devices.get('switch-32x800g-osfp')!;
    const p32 = newPlacement('p-sw2', sw32.id, 'SW2', { kind: 'rack', position: 5, face: 'front' });

    expect(resolvePort(lib, sw32, 'osfp/32')).toBeDefined();
    expect(resolvePort(lib, sw32, 'osfp/64')).toBeUndefined();
    expect(resolvePort(lib, sw32, 'osfp/0')).toBeUndefined();

    const phantomHtml = renderToStaticMarkup(
      <PortConfigEditor lib={lib} device={sw32} placement={p32} portRef="osfp/64" onChange={() => {}} />,
    );
    expect(phantomHtml).toBe('');
  });

  it('clears port selection when switching placed devices, trims unbound excess endpoints on cable switch, keeps numbered labels on bound excess ends, and clears selectedId when folding details', async () => {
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
      selected = false;
      private _value = '';
      readonly style: Record<string, unknown> = { setProperty: () => {}, removeProperty: () => '' };
      private attrs = new Map<string, string>();
      constructor(tag: string, ownerDocument: FakeDocument) {
        const norm = tag.toUpperCase();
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
      }
      getAttribute(name: string): string | null {
        return this.attrs.get(name) ?? null;
      }
      getAttributeNames(): string[] {
        return [...this.attrs.keys()];
      }
      removeAttribute(name: string): void {
        this.attrs.delete(name);
        if (name === 'open') this.open = false;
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

    const g = globalThis as Record<string, unknown>;
    const doc = new FakeDocument();
    g.IS_REACT_ACT_ENVIRONMENT = true;
    g.document = doc;
    g.window = doc.defaultView;
    g.HTMLElement = FakeElement;
    g.HTMLInputElement = FakeElement;
    g.HTMLSelectElement = FakeElement;
    g.HTMLDetailsElement = FakeElement;
    g.HTMLIFrameElement = FakeIFrameElement;

    const { createRoot } = await import('react-dom/client');
    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const root = createRoot(container as unknown as Element);

    try {
      const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());
      const sw1 = newPlacement('p-sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' });
      const sw2 = newPlacement('p-sw2', 'switch-32x800g-osfp', 'SW2', { kind: 'rack', position: 5, face: 'front' });
      let liveDesign: RackDesign = {
        ...newDesign('d-1', 'Leaf Rack', 'network-42ru-600'),
        placements: [sw1, sw2],
      };
      let livePlacementId: string | undefined = 'p-sw1';
      let liveTab: InspectorTab = 'placement';
      let liveCableId: string | undefined = undefined;
      let nextCableNum = 1;

      const makeEditor = (): DesignEditor => ({
        addDevice: () => ({}),
        moveTo: () => undefined,
        setRepeat: () => undefined,
        updatePlacement: (id, fn) => {
          liveDesign = { ...liveDesign, placements: liveDesign.placements.map((p) => (p.id === id ? fn(p) : p)) };
          renderNow();
        },
        duplicatePlacement: () => ({}),
        removePlacement: () => {},
        addCable: (cable) => {
          const id = `c-${nextCableNum++}`;
          liveDesign = { ...liveDesign, cables: [...liveDesign.cables, { ...cable, id }] };
          renderNow();
          return id;
        },
        addCables: () => [],
        updateCable: (id, fn) => {
          liveDesign = { ...liveDesign, cables: liveDesign.cables.map((c) => (c.id === id ? fn(c) : c)) };
          renderNow();
        },
        removeCable: (id) => {
          liveDesign = { ...liveDesign, cables: liveDesign.cables.filter((c) => c.id !== id) };
          renderNow();
        },
        setCrossRack: () => {},
        rename: () => {},
        setAbbr: () => {},
        pickBomItem: () => {},
        setSiAdjustable: () => {},
      });

      const renderNow = () => {
        root.render(
          <DesignInspector
            lib={lib}
            design={liveDesign}
            editor={makeEditor()}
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
          />,
        );
      };

      await act(async () => renderNow());

      // 1. Click port osfp/64 on SW1 (64-port switch), then switch placementId to SW2 (32-port switch):
      const port64Title = container.queryAll((el) => el.tagName === 'TITLE' && el.textContent.includes('(osfp/64)'))[0]!;
      expect(port64Title).toBeDefined();
      act(() => {
        (port64Title.parentNode as FakeElement).dispatch('click', { bubbles: true });
      });
      expect(container.textContent).toContain('Port osfp/64');

      act(() => {
        livePlacementId = 'p-sw2';
        renderNow();
      });
      expect(container.textContent).toContain('32x800G OSFP Switch');
      expect(container.textContent).not.toContain('Port osfp/64');
      expect(container.textContent).toContain('Click a port to override its breakout or optic.');

      // 2. Switch to Cables tab, add a 1->4 breakout cable, add 3 unbound B endpoints (4 total), then switch Cable to dac-800g:
      act(() => {
        liveTab = 'cables';
        renderNow();
      });
      const addCableBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === '+ Cable')[0]!;
      act(() => {
        addCableBtn.dispatch('click', { bubbles: true });
      });
      expect(liveCableId).toBe('c-1');

      const findSelectByLabel = (labelText: string): FakeElement => {
        const lbl = container.queryAll((el) => el.tagName === 'LABEL' && el.childNodes[0]?.textContent === labelText)[0]!;
        return lbl.queryAll((el) => el.tagName === 'SELECT')[0]!;
      };
      const changeSelect = (sel: FakeElement, val: string) => {
        act(() => {
          sel.value = val;
          for (const opt of sel.options) opt.selected = opt.value === val;
          sel.dispatch('change', { bubbles: true });
        });
      };

      changeSelect(findSelectByLabel('Cable'), 'mpo12-4xlc-smf-breakout');
      for (let k = 0; k < 3; k++) {
        const addBBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.startsWith('+ B connector'))[0]!;
        act(() => addBBtn.dispatch('click', { bubbles: true }));
      }
      expect(liveDesign.cables[0].to).toHaveLength(4);

      // Switch to 1->1 800G OSFP DAC: unbound excess B endpoints trim cleanly to 1
      changeSelect(findSelectByLabel('Cable'), 'dac-800g');
      expect(liveDesign.cables[0].to).toHaveLength(1);
      const deviceFieldLabels = container
        .queryAll((el) => el.tagName === 'LABEL' && (el.childNodes[0]?.textContent ?? '').endsWith('device'))
        .map((el) => el.childNodes[0]?.textContent);
      expect(deviceFieldLabels).toEqual(['A device', 'B device']);
      expect(container.textContent).not.toContain('4 B ends but cable has 1 B connector(s)');
      expect(container.textContent).not.toContain('Remove B1');

      // 3. When 4 B endpoints are explicitly bound to ports and Cable switches to 1->1, keep bound endpoints with numbered B1..B4 labels (never duplicate 'B device'):
      const boundRun: CableRun = {
        id: 'c-1',
        from: [{ placementId: 'p-sw1', portRef: 'osfp/1' }],
        to: [
          { placementId: 'p-sw2', portRef: 'osfp/1' },
          { placementId: 'p-sw2', portRef: 'osfp/2' },
          { placementId: 'p-sw2', portRef: 'osfp/3' },
          { placementId: 'p-sw2', portRef: 'osfp/4' },
        ],
        route: 'left',
        mediaId: 'mpo12-4xlc-smf-breakout',
        quantity: 1,
      };
      act(() => {
        liveDesign = { ...liveDesign, cables: [boundRun] };
        renderNow();
      });
      changeSelect(findSelectByLabel('Cable'), 'dac-800g');
      expect(liveDesign.cables[0].to).toHaveLength(4);
      const boundLabels = container
        .queryAll((el) => el.tagName === 'LABEL' && (el.childNodes[0]?.textContent ?? '').endsWith('device'))
        .map((el) => el.childNodes[0]?.textContent);
      expect(boundLabels).toEqual(['A device', 'B1 device', 'B2 device', 'B3 device', 'B4 device']);

      // 4. Folding the open <details> run clears selectedId and unmounts CableEditor:
      const detailsEl = container.queryAll((el) => el.tagName === 'DETAILS')[0]!;
      expect(detailsEl.open).toBe(true);
      act(() => {
        detailsEl.open = false;
        detailsEl.dispatch('toggle', { bubbles: false });
      });
      expect(liveCableId).toBeUndefined();
      expect(detailsEl.queryAll((el) => el.tagName === 'SELECT')).toHaveLength(0);
      expect(container.queryAll((el) => el.tagName === 'SELECT')).toHaveLength(1);
    } finally {
      await act(async () => {
        root.unmount();
      });
      delete g.document;
      delete g.window;
      delete g.HTMLElement;
      delete g.HTMLInputElement;
      delete g.HTMLSelectElement;
      delete g.HTMLDetailsElement;
      delete g.HTMLIFrameElement;
      delete g.IS_REACT_ACT_ENVIRONMENT;
    }
  });
});
