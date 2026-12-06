import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import type { CableRun, RackDesign } from '../design/types';
import {
  cableRunEndOrientation,
  compatibleCableAssemblies,
  compatibleWiredLegsByPort,
  isCompatibleCableRun,
} from '../design/cabling';
import { cableIssues, trimCableRunForMedia } from '../design/connectors';
import { reconcileDesignPorts } from '../design/cross-rack';
import { designIssues, rackDesignCableWarnings } from '../design/issues';
import { computeRackMetrics } from '../design/metrics';
import { buildRackBom } from '../bom/rack-bom';
import { buildRackBomTree, treeLines } from '../bom/rack-bom-tree';
import { newLayout } from '../layout/factory';
import { addRowAfter } from '../layout/insert';
import { buildDcBom, computeDcMetrics } from '../layout/metrics';
import { tracePortKey, traceTopology } from '../layout/topo-trace';
import type { CableMedia } from '../optics/types';
import type { ItemVariant } from '../items/types';
import { CableEditor } from '../../features/designer/cable-editor';
import { DesignInspector, type InspectorTab } from '../../features/designer/design-inspector';
import type { DesignEditor } from '../../features/designer/use-design-editor';

const noopEditor: DesignEditor = {
  addDevice: () => ({ id: 'p1' }),
  moveTo: () => undefined,
  setRepeat: () => undefined,
  updatePlacement: () => {},
  duplicatePlacement: () => ({ id: 'p2' }),
  removePlacement: () => {},
  addCable: () => 'c-new',
  addCables: () => [],
  updateCable: () => {},
  removeCable: () => {},
  setCrossRack: () => {},
  rename: () => {},
  setAbbr: () => {},
  pickBomItem: () => {},
  setSiAdjustable: () => {},
};

describe('Reverse-oriented asymmetric and breakout in-rack cables (bound ports and CableEditor connector slots)', () => {
  const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());

  it('keeps reverse-oriented MMC-16M -> MPO-8F harness valid across Port=any, partial pin, and full bound ports in BOM, DC Layout, and Topo tracing', () => {
    const baseRack = newDesign('fiber-rack', 'Fiber Rack', 'network-42ru-600', 'FBR');
    baseRack.placements.push(
      newPlacement('pp1', 'fiber-housing-80xmmc16', 'PP1', { kind: 'rack', position: 1, face: 'front' }),
      newPlacement('pp2', 'fiber-housing-2ru-144xmpo8', 'PP2', { kind: 'rack', position: 2, face: 'front' }),
    );

    const states: { name: string; run: CableRun }[] = [
      {
        name: 'both Port = any',
        run: {
          id: 'c1',
          mediaId: 'mmc16-to-mpo8-smf',
          from: [{ placementId: 'pp2', portRef: '' }],
          to: [{ placementId: 'pp1', portRef: '' }],
          route: 'left',
          quantity: 1,
        },
      },
      {
        name: 'A pinned (PP2 fc1/1), B = any',
        run: {
          id: 'c1',
          mediaId: 'mmc16-to-mpo8-smf',
          from: [{ placementId: 'pp2', portRef: 'fc1/1', connector: 1 }],
          to: [{ placementId: 'pp1', portRef: '' }],
          route: 'left',
          quantity: 1,
        },
      },
      {
        name: 'A = any, B pinned (PP1 fm1/1)',
        run: {
          id: 'c1',
          mediaId: 'mmc16-to-mpo8-smf',
          from: [{ placementId: 'pp2', portRef: '' }],
          to: [{ placementId: 'pp1', portRef: 'fm1/1', connector: 1 }],
          route: 'left',
          quantity: 1,
        },
      },
      {
        name: 'both ports pinned (PP2 fc1/1 -> PP1 fm1/1)',
        run: {
          id: 'c1',
          mediaId: 'mmc16-to-mpo8-smf',
          from: [{ placementId: 'pp2', portRef: 'fc1/1', connector: 1 }],
          to: [{ placementId: 'pp1', portRef: 'fm1/1', connector: 1 }],
          route: 'left',
          quantity: 1,
        },
      },
    ];

    const rowAdded = addRowAfter(newLayout('dc1', 'Hall 1'));
    const layout = {
      ...rowAdded.layout,
      assignments: [{ id: 'a1', rowId: rowAdded.id!, startTile: 0, designId: baseRack.id, label: 'Row1-01' }],
    };

    for (const { run } of states) {
      const design = reconcileDesignPorts(lib, { ...baseRack, cables: [run] });
      const activeRun = design.cables[0]!;

      expect(cableRunEndOrientation(lib, design, activeRun)).toEqual({ fromSide: 'b', toSide: 'a' });
      expect(isCompatibleCableRun(lib, design, activeRun)).toBe(true);
      expect(cableIssues(lib, design, activeRun)).toEqual([]);
      expect(designIssues(lib, design).count).toBe(0);
      expect(rackDesignCableWarnings(lib, design)).toEqual([]);

      // Standalone (not yet in design.cables) checks match cached index checks
      expect(cableRunEndOrientation(lib, baseRack, activeRun)).toEqual({ fromSide: 'b', toSide: 'a' });
      expect(isCompatibleCableRun(lib, baseRack, activeRun)).toBe(true);
      expect(cableIssues(lib, baseRack, activeRun)).toEqual([]);

      // Rack BOM (flat and tree) + DC Layout BOM & metrics bill 1 cable under In-rack cables
      const flatLine = buildRackBom(lib, design).find((l) => l.itemTypeId === 'mmc16-to-mpo8-smf');
      expect(flatLine).toMatchObject({ qty: 1 });
      const tree = buildRackBomTree(lib, design)!;
      const inRackGroup = tree.children.find((n) => n.key === 'cables');
      expect(inRackGroup?.label).toBe('In-rack cables');
      expect(treeLines(inRackGroup).find((l) => l.itemTypeId === 'mmc16-to-mpo8-smf')).toMatchObject({ qty: 1 });

      const designs = (id: string) => (id === design.id ? design : undefined);
      expect(computeDcMetrics(lib, designs, layout).warnings).toEqual([]);
      expect(buildDcBom(lib, designs, layout).find((l) => l.itemTypeId === 'mmc16-to-mpo8-smf')).toMatchObject({
        qty: 1,
      });

      // Live connectivity in DC Layout Topo tracing
      const trace = traceTopology(
        lib,
        designs,
        layout,
        { assignmentId: 'a1', ports: [{ placementId: 'pp2', portRef: 'fc1/1' }] },
        { assignmentId: 'a1', ports: [{ placementId: 'pp1', portRef: 'fm1/1', connector: 1 }] },
      );
      expect(trace.links.some((l) => l.kind === 'cable' && l.mediaId === 'mmc16-to-mpo8-smf')).toBe(true);
    }

    // Bound reverse run reserves its ports before subsequent Port: any runs
    const boundFirst: CableRun = {
      id: 'c-bound',
      mediaId: 'mmc16-to-mpo8-smf',
      from: [{ placementId: 'pp2', portRef: 'fc1/1', connector: 1 }],
      to: [{ placementId: 'pp1', portRef: 'fm1/1', connector: 1 }],
      route: 'left',
      quantity: 1,
    };
    const overAny: CableRun = {
      id: 'c-over',
      mediaId: 'mmc16-to-mpo8-smf',
      from: [{ placementId: 'pp2', portRef: '' }],
      to: [{ placementId: 'pp1', portRef: '' }],
      route: 'left',
      quantity: 144,
    };
    const withOver = { ...baseRack, cables: [boundFirst, overAny] };
    expect(isCompatibleCableRun(lib, withOver, boundFirst)).toBe(true);
    expect(isCompatibleCableRun(lib, withOver, overAny)).toBe(false);
    expect(cableIssues(lib, withOver, overAny)).toContain(
      'A PP2 needs 144 compatible in-rack port(s) for MMC-16M to MPO-8F SMF harness (8F, Type B), only 143 available (1 already connected)',
    );
  });

  it('renders + A connector on the breakout side in CableEditor, preserves added A slots across reconcileDesignPorts, and trims unbound excess on cable change', async () => {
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
      getAttributeNames(): string[] {
        return [...this.attrs.keys()];
      }
      removeAttribute(name: string): void {
        this.attrs.delete(name);
        if (name === 'open') this.open = false;
        else if (name === 'disabled') this.disabled = false;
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
      let liveDesign: RackDesign = {
        ...newDesign('d-y', 'Y-Cable Rack', 'network-42ru-600', 'YCB'),
        placements: [
          newPlacement('pp1', 'fiber-housing-80xmmc16', 'PP1', { kind: 'rack', position: 1, face: 'front' }),
          newPlacement('pp2', 'fiber-housing-2ru-144xmpo8', 'PP2', { kind: 'rack', position: 2, face: 'front' }),
        ],
      };
      // PP2 selected on canvas -> + Cable starts with A = PP2 (2x MPO-8F side) and B = PP1 (1x MMC-16M side)
      let livePlacementId: string | undefined = 'pp2';
      let liveTab: InspectorTab = 'cables';
      let liveCableId: string | undefined;
      let seq = 1;

      const makeEditor = (): DesignEditor => ({
        ...noopEditor,
        addCable: (cable) => {
          const id = `c-${seq++}`;
          liveDesign = reconcileDesignPorts(lib, {
            ...liveDesign,
            cables: [...liveDesign.cables, { ...cable, id }],
          });
          renderNow();
          return id;
        },
        updateCable: (id, fn) => {
          liveDesign = reconcileDesignPorts(lib, {
            ...liveDesign,
            cables: liveDesign.cables.map((c) => (c.id === id ? fn(c) : c)),
          });
          renderNow();
        },
        removeCable: (id) => {
          liveDesign = reconcileDesignPorts(lib, {
            ...liveDesign,
            cables: liveDesign.cables.filter((c) => c.id !== id),
          });
          renderNow();
        },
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

      const findSelectByLabel = (labelText: string, occ = 0): FakeElement => {
        const lbl = container.queryAll((el) => el.tagName === 'LABEL' && el.childNodes[0]?.textContent === labelText)[occ]!;
        return lbl.queryAll((el) => el.tagName === 'SELECT')[0]!;
      };
      const changeSelect = (sel: FakeElement, val: string) => {
        act(() => {
          sel.value = val;
          sel.dispatch('change', { bubbles: true });
        });
      };

      await act(async () => renderNow());

      // Click `+ Cable` -> creates PP2 -> PP1
      const addCableBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === '+ Cable')[0]!;
      act(() => addCableBtn.dispatch('click', { bubbles: true }));
      expect(liveDesign.cables[0]?.from[0]?.placementId).toBe('pp2');
      expect(liveDesign.cables[0]?.to[0]?.placementId).toBe('pp1');

      // Switch Cable to MMC-16M to 2x MPO-8F SMF breakout (16F, Type B)
      changeSelect(findSelectByLabel('Cable'), 'mmc16-2xmpo8-y-smf');

      const buttons = container.queryAll((el) => el.tagName === 'BUTTON').map((b) => b.textContent);
      expect(buttons).toContain('+ A connector (1/2)');
      expect(buttons.some((t) => t.startsWith('+ B connector'))).toBe(false);

      // Click `+ A connector (1/2)` -> adds A2 on PP2 and survives reconcileDesignPorts
      const addABtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === '+ A connector (1/2)')[0]!;
      act(() => addABtn.dispatch('click', { bubbles: true }));
      expect(liveDesign.cables[0]!.from).toHaveLength(2);
      expect(liveDesign.cables[0]!.to).toHaveLength(1);
      expect(cableIssues(lib, liveDesign, liveDesign.cables[0]!)).toEqual([]);

      // Pin A1 = fc1/1, A2 = fc1/2, B = fm1/1 -> 0 warnings, 1 cable billed, both legs traced
      changeSelect(findSelectByLabel('Port', 0), 'fc1/1');
      changeSelect(findSelectByLabel('Port', 1), 'fc1/2');
      changeSelect(findSelectByLabel('Port', 2), 'fm1/1');

      const pinnedRun = liveDesign.cables[0]!;
      expect(pinnedRun.from).toEqual([
        { placementId: 'pp2', portRef: 'fc1/1', connector: 1 },
        { placementId: 'pp2', portRef: 'fc1/2', connector: 1 },
      ]);
      expect(pinnedRun.to).toEqual([{ placementId: 'pp1', portRef: 'fm1/1', connector: 1 }]);
      expect(cableRunEndOrientation(lib, liveDesign, pinnedRun)).toEqual({ fromSide: 'b', toSide: 'a' });
      expect(isCompatibleCableRun(lib, liveDesign, pinnedRun)).toBe(true);
      expect(cableIssues(lib, liveDesign, pinnedRun)).toEqual([]);
      expect(container.queryAll((el) => el.className === 'warn')).toHaveLength(0);
      expect(buildRackBom(lib, liveDesign).find((l) => l.itemTypeId === 'mmc16-2xmpo8-y-smf')).toMatchObject({ qty: 1 });

      const rowAdded = addRowAfter(newLayout('dc-y', 'Hall Y'));
      const layout = {
        ...rowAdded.layout,
        assignments: [{ id: 'a1', rowId: rowAdded.id!, startTile: 0, designId: liveDesign.id, label: 'Row1-01' }],
      };
      const designs = (id: string) => (id === liveDesign.id ? liveDesign : undefined);
      const traced = traceTopology(lib, designs, layout, {
        assignmentId: 'a1',
        ports: [{ placementId: 'pp1', portRef: 'fm1/1', connector: 1 }],
      });
      const tracedEnds = new Set(traced.links.flatMap((l) => [l.a, l.b]));
      expect(tracedEnds.has(tracePortKey({ assignmentId: 'a1', placementId: 'pp2', portRef: 'fc1/1' }))).toBe(true);
      expect(tracedEnds.has(tracePortKey({ assignmentId: 'a1', placementId: 'pp2', portRef: 'fc1/2' }))).toBe(true);

      // Reset ports to `any` and switch Cable to 1->1 harness -> trims unbound excess A2 back to 1
      changeSelect(findSelectByLabel('Port', 0), '');
      changeSelect(findSelectByLabel('Port', 1), '');
      changeSelect(findSelectByLabel('Port', 2), '');
      expect(liveDesign.cables[0]!.from).toHaveLength(2);
      changeSelect(findSelectByLabel('Cable'), 'mmc16-to-mpo8-smf');
      expect(liveDesign.cables[0]!.from).toHaveLength(1);
      expect(liveDesign.cables[0]!.to).toHaveLength(1);
      expect(cableIssues(lib, liveDesign, liveDesign.cables[0]!)).toEqual([]);
    } finally {
      await act(async () => {
        root.unmount();
      });
      await new Promise((r) => setTimeout(r, 0));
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

  it('supports reverse-oriented MPO->4xLC, breakout DAC/AEC (with busbar power & port-cable deduction), and 68-pin->8xRJ45 octal console runs', () => {
    const breakoutAec: CableMedia = {
      id: 'aec-400g-qsfpdd-2x200g',
      name: '400G QSFP-DD to 2x 200G QSFP56 breakout AEC',
      type: 'aec',
      speedGbps: 400,
      powerWPerEnd: 8,
      ends: {
        a: { count: 1, connector: 'QSFP-DD' },
        b: { count: 2, connector: 'QSFP56' },
      },
      mapping: 'straight',
      maxLengthM: 7,
      color: '#0284c7',
    };
    const acmeBreakoutSku: ItemVariant = {
      id: 'aec-400g-2x200g-acme',
      name: 'Acme SKU-AEC400-2X200',
      target: 'cable',
      itemId: breakoutAec.id,
      vendor: 'Acme',
      model: 'SKU-AEC400-2X200',
      specs: { typicalW: 10 },
      properties: {},
    };
    const customLib = new Library(BUILTIN_CATALOG_FOR_TESTS, {
      ...emptyProject(),
      cableMedia: [breakoutAec],
      variants: [acmeBreakoutSku],
    });

    // 1. Active 400G -> 2x200G breakout AEC & passive breakout DAC with 2x200G busbar GPU tray on A and 400G AC switch on B
    const dacAecRack = newDesign('pod', 'Pod Rack', 'network-48ru-600', 'POD');
    dacAecRack.placements.push(
      {
        ...newPlacement('gpu1', 'gpu-tray-1ru-lc-4x800g', 'GPU1', { kind: 'rack', position: 1, face: 'front' }),
        portSettings: {
          'fe/1': { mode: '1x200G', reach: 'AEC', cableId: breakoutAec.id },
          'fe/2': { mode: '1x200G', reach: 'AEC', cableId: breakoutAec.id },
        },
      },
      {
        ...newPlacement('gpu2', 'gpu-tray-1ru-lc-4x800g', 'GPU2', { kind: 'rack', position: 2, face: 'front' }),
        portSettings: {
          'fe/1': { mode: '1x200G', reach: 'DAC', cableId: 'dac-400g-qsfpdd-2x200g' },
          'fe/2': { mode: '1x200G', reach: 'DAC', cableId: 'dac-400g-qsfpdd-2x200g' },
        },
      },
      {
        ...newPlacement('sw1', 'switch-32x400g-qsfpdd', 'SW1', { kind: 'rack', position: 10, face: 'front' }),
        portSettings: {
          'qsfpdd/1': { mode: '2x200G', reach: 'AEC', cableId: breakoutAec.id },
          'qsfpdd/2': { mode: '2x200G', reach: 'DAC', cableId: 'dac-400g-qsfpdd-2x200g' },
        },
      },
    );
    dacAecRack.bomItems = { [breakoutAec.id]: acmeBreakoutSku.id };
    dacAecRack.cables.push(
      {
        id: 'c-aec-rev',
        mediaId: breakoutAec.id,
        itemId: acmeBreakoutSku.id,
        from: [
          { placementId: 'gpu1', portRef: 'fe/1' },
          { placementId: 'gpu1', portRef: 'fe/2' },
        ],
        to: [{ placementId: 'sw1', portRef: 'qsfpdd/1' }],
        route: 'left',
        quantity: 1,
      },
      {
        id: 'c-dac-rev',
        mediaId: 'dac-400g-qsfpdd-2x200g',
        from: [
          { placementId: 'gpu2', portRef: 'fe/1' },
          { placementId: 'gpu2', portRef: 'fe/2' },
        ],
        to: [{ placementId: 'sw1', portRef: 'qsfpdd/2' }],
        route: 'right',
        quantity: 1,
      },
    );

    for (const run of dacAecRack.cables) {
      expect(cableRunEndOrientation(customLib, dacAecRack, run)).toEqual({ fromSide: 'b', toSide: 'a' });
      expect(isCompatibleCableRun(customLib, dacAecRack, run)).toBe(true);
      expect(cableIssues(customLib, dacAecRack, run)).toEqual([]);
    }

    // Port-attached cables on gpu1/gpu2 fe/1..2 and qsfpdd/1..2 are fully deducted (no double-billing)
    const podBom = buildRackBom(customLib, dacAecRack);
    expect(podBom.find((l) => l.key === `portcable:${breakoutAec.id}`)).toBeUndefined();
    expect(podBom.find((l) => l.key === 'portcable:dac-400g-qsfpdd-2x200g')).toBeUndefined();
    expect(podBom.find((l) => l.itemTypeId === breakoutAec.id)).toMatchObject({ qty: 1, unitW: 30 });
    expect(podBom.find((l) => l.itemTypeId === 'dac-400g-qsfpdd-2x200g')).toMatchObject({ qty: 1, unitW: 0 });
    expect(compatibleWiredLegsByPort(customLib, dacAecRack, 'gpu1').get('fe/1')).toBe(1);
    expect(compatibleWiredLegsByPort(customLib, dacAecRack, 'sw1').get('qsfpdd/1')).toBe(1);

    // Busbar GPU1 draws 2 * 10 W = 20 W (2x QSFP56 side), AC-cord SW1 draws 1 * 10 W = 10 W (1x QSFP-DD side)
    const gpuDef = customLib.devices.get('gpu-tray-1ru-lc-4x800g')!;
    const swDef = customLib.devices.get('switch-32x400g-qsfpdd')!;
    const metrics = computeRackMetrics(customLib, dacAecRack);
    expect(metrics.busbarTypicalW).toBe(2 * gpuDef.power.typicalW + 20);
    expect(metrics.cordTypicalW).toBe(swDef.power.typicalW + 10);
    expect(metrics.typicalW).toBe(2 * gpuDef.power.typicalW + swDef.power.typicalW + 30);

    // 2. MPO-12F -> 4x LC SMF breakout & 68-pin -> 8x RJ45 octal console cable in reverse B -> A order
    const optConsoleRack = newDesign('opt-con', 'Optical & Console Rack', 'network-48ru-600', 'OCN');
    optConsoleRack.placements.push(
      {
        ...newPlacement('sw-lc', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        portSettings: {
          'osfp/1': { mode: '2x400G', reach: '2xFR4' },
          'osfp/2': { mode: '2x400G', reach: '2xFR4' },
        },
      },
      {
        ...newPlacement('sw-mpo', 'switch-32x400g-qsfpdd', 'SW2', { kind: 'rack', position: 5, face: 'front' }),
        portSettings: { 'qsfpdd/1': { reach: 'DR4' } },
      },
      newPlacement('con1', 'console-router-24async', 'CON1', { kind: 'rack', position: 10, face: 'front' }),
      newPlacement('mgmt1', 'switch-48x1g-mgmt', 'MGMT1', { kind: 'rack', position: 14, face: 'front' }),
    );
    const lcToMpoBound: CableRun = {
      id: 'c-lc-mpo',
      mediaId: 'mpo12-4xlc-smf-breakout',
      from: [
        { placementId: 'sw-lc', portRef: 'osfp/1', connector: 1 },
        { placementId: 'sw-lc', portRef: 'osfp/1', connector: 2 },
        { placementId: 'sw-lc', portRef: 'osfp/2', connector: 1 },
        { placementId: 'sw-lc', portRef: 'osfp/2', connector: 2 },
      ],
      to: [{ placementId: 'sw-mpo', portRef: 'qsfpdd/1', connector: 1 }],
      route: 'left',
      quantity: 1,
    };
    const octalPartial: CableRun = {
      id: 'c-octal',
      mediaId: 'async-octal-68pin-8xrj45',
      from: [
        { placementId: 'mgmt1', portRef: 'rj45/1' },
        { placementId: 'mgmt1', portRef: 'rj45/2' },
      ],
      to: [{ placementId: 'con1', portRef: 'async/1' }],
      route: 'right',
      quantity: 1,
    };
    optConsoleRack.cables.push(lcToMpoBound, octalPartial);

    expect(cableRunEndOrientation(customLib, optConsoleRack, lcToMpoBound)).toEqual({ fromSide: 'b', toSide: 'a' });
    expect(isCompatibleCableRun(customLib, optConsoleRack, lcToMpoBound)).toBe(true);
    expect(cableIssues(customLib, optConsoleRack, lcToMpoBound)).toEqual([]);

    expect(cableRunEndOrientation(customLib, optConsoleRack, octalPartial)).toEqual({ fromSide: 'b', toSide: 'a' });
    expect(isCompatibleCableRun(customLib, optConsoleRack, octalPartial)).toBe(true);
    expect(cableIssues(customLib, optConsoleRack, octalPartial)).toEqual([]);

    const octalEditorHtml = renderToStaticMarkup(
      <CableEditor lib={customLib} design={optConsoleRack} editor={noopEditor} c={octalPartial} />,
    );
    expect(octalEditorHtml).toContain('+ A connector (2/8)');
    expect(octalEditorHtml).not.toContain('+ B connector');

    expect(compatibleCableAssemblies(customLib, optConsoleRack)).toHaveLength(2);

    // Genuinely incompatible bound runs still surface mismatch errors and stay excluded from BOM
    const bothMmcBad: CableRun = {
      id: 'c-bad',
      mediaId: 'mmc16-to-mpo8-smf',
      from: [{ placementId: 'con1', portRef: 'async/2' }],
      to: [{ placementId: 'con1', portRef: 'async/3' }],
      route: 'left',
      quantity: 1,
    };
    const badDesign = { ...optConsoleRack, cables: [bothMmcBad] };
    expect(isCompatibleCableRun(customLib, badDesign, bothMmcBad)).toBe(false);
    expect(cableIssues(customLib, badDesign, bothMmcBad)).toContain('A CON1 async/2 is 68-pin, cable end is MMC-16');

    // trimCableRunForMedia trims leftover unbound endpoints when switching to a reverse-oriented narrower cable
    const wideUnbound: CableRun = {
      id: 'c-trim',
      mediaId: 'dac-400g-qsfpdd-2x200g',
      from: [
        { placementId: 'gpu1', portRef: '' },
        { placementId: 'gpu1', portRef: '' },
        { placementId: 'gpu1', portRef: '' },
        { placementId: 'gpu1', portRef: '' },
      ],
      to: [{ placementId: 'sw1', portRef: '' }],
      route: 'left',
      quantity: 1,
    };
    const trimmed = trimCableRunForMedia(customLib, dacAecRack, wideUnbound);
    expect(trimmed.from).toHaveLength(2);
    expect(trimmed.to).toHaveLength(1);
  });
});
