import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SHIPPED_CATALOG, emptyProjectWithTestDevices } from './catalog-fixture';
import { Library } from '../library/library';
import { newCable } from '../optics/factory';
import type { CableMedia } from '../optics/types';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { isCompatibleCableRun } from '../design/cabling';
import { reconcileDesignPorts } from '../design/cross-rack';
import { designIssues, rackDesignCableWarnings } from '../design/issues';
import { computeRackMetrics } from '../design/metrics';
import type { CableRun, RackDesign } from '../design/types';
import { buildRackBom } from '../bom/rack-bom';
import { buildRackBomTree, treeLines } from '../bom/rack-bom-tree';
import { bomToCsv, bomTreeToCsv } from '../bom/csv';
import { lineTotalW } from '../bom/types';
import { newLayout } from '../layout/factory';
import { addRowAfter } from '../layout/insert';
import { buildDcBom, buildDcBomGroups, computeDcMetrics } from '../layout/metrics';
import { reconcileTrace, traceDrawing, traceTopology } from '../layout/topo-trace';
import type { DcLayout } from '../layout/types';
import { RackSummaryPanel } from '../../features/designer/rack-summary-panel';
import { DcSummaryPanel } from '../../features/layout/dc-summary-panel';
import { TracePanel } from '../../features/layout/trace-panel';
import { TraceView } from '../../features/layout/trace-view';
import { useAppStore } from '../../state/store';
import { useTraces } from '../../state/traces';

describe('Incompatible in-rack cables excluded from Rack/DC BOMs, active power, and Topo tracing', () => {
  const acmeAec: CableMedia = {
    ...newCable('acme-800g-osfp-aec'),
    name: 'Acme 800G OSFP AEC',
    type: 'aec',
    speedGbps: 800,
    powerWPerEnd: 10,
    ends: {
      a: { count: 1, connector: 'OSFP' },
      b: { count: 1, connector: 'OSFP' },
    },
  };

  it('excludes OSFP AEC in-rack runs switched to DR8 from designer.right.bom-metrics, layout.right.bom-metrics, CSV exports, and layout.right.trace-panel while preserving warnings', async () => {
    const lib = new Library(SHIPPED_CATALOG, {
      ...emptyProjectWithTestDevices(),
      cableMedia: [acmeAec],
    });

    const baseDesign = newDesign('switch-rack', 'Switch Rack', 'network-48ru-600', 'SW');
    baseDesign.placements.push(
      newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
      newPlacement('sw2', 'switch-64x800g-osfp', 'SW2', { kind: 'rack', position: 3, face: 'front' }),
    );
    baseDesign.cables.push(
      {
        id: 'c1',
        mediaId: acmeAec.id,
        from: [{ placementId: 'sw2', portRef: 'osfp/1' }],
        to: [{ placementId: 'sw1', portRef: 'osfp/1' }],
        route: 'left',
        quantity: 1,
      },
      {
        id: 'c2',
        mediaId: acmeAec.id,
        from: [{ placementId: 'sw2', portRef: 'osfp/2' }],
        to: [{ placementId: 'sw1', portRef: 'osfp/2' }],
        route: 'left',
        quantity: 1,
      },
    );

    const rowAdded = addRowAfter(newLayout('hall-a', 'Hall A'));
    const layout: DcLayout = {
      ...rowAdded.layout,
      assignments: [{ id: 'a1', rowId: rowAdded.id!, startTile: 0, designId: baseDesign.id, label: 'Row1-01' }],
    };

    // 1. Baseline while OSFP cages are empty (compatible with 800G OSFP AEC at 10 W/end = 20 W/cable):
    expect(baseDesign.cables.every((c) => isCompatibleCableRun(lib, baseDesign, c))).toBe(true);
    expect(designIssues(lib, baseDesign).count).toBe(0);
    const beforeRackMetrics = computeRackMetrics(lib, baseDesign);
    expect(beforeRackMetrics.typicalW).toBe(3240);
    expect(beforeRackMetrics.maxW).toBe(5640);

    const beforeRackBom = buildRackBom(lib, baseDesign);
    const beforeAecLine = beforeRackBom.find((l) => l.itemTypeId === acmeAec.id)!;
    expect(beforeAecLine).toMatchObject({ qty: 2, unitW: 20 });
    expect(lineTotalW(beforeAecLine)).toBe(40);

    const beforeLookup = (id: string) => (id === baseDesign.id ? baseDesign : undefined);
    const sideA = { assignmentId: 'a1', ports: [{ placementId: 'sw1', portRef: 'osfp/1' }, { placementId: 'sw1', portRef: 'osfp/2' }] };
    const sideB = { assignmentId: 'a1', ports: [{ placementId: 'sw2', portRef: 'osfp/1' }, { placementId: 'sw2', portRef: 'osfp/2' }] };
    const beforeTrace = traceTopology(lib, beforeLookup, layout, sideA, sideB);
    expect(beforeTrace.links).toHaveLength(2);
    const savedSessionTrace = {
      id: 'trace-1',
      name: 'Row1-01 · SW1 · 2p → Row1-01 · SW2 · 2p',
      layoutId: layout.id,
      a: sideA,
      b: sideB,
      ...beforeTrace,
    };
    const beforeTraceSvg = renderToStaticMarkup(
      <TraceView lib={lib} designs={beforeLookup} layout={layout} trace={savedSessionTrace} />,
    );
    expect(beforeTraceSvg).toContain('2 devices · 2 cables · 2 ports');
    expect(beforeTraceSvg).toContain('Acme 800G OSFP AEC');

    // 2. Switch OSFP Module Type to DR8 on both SW1 and SW2 (reconcileDesignPorts canonicalizes osfp/1 -> osfp/1.1):
    const dr8Design = reconcileDesignPorts(lib, {
      ...baseDesign,
      placements: baseDesign.placements.map((p) => ({
        ...p,
        groupSettings: { osfp: { reach: 'DR8' } },
      })),
    });
    const dr8Lookup = (id: string) => (id === dr8Design.id ? dr8Design : undefined);

    // Faulted runs remain in `dr8Design.cables` and surface all 4 MPO-16 vs OSFP incompatibility warnings:
    expect(dr8Design.cables).toHaveLength(2);
    expect(dr8Design.cables.every((c) => !isCompatibleCableRun(lib, dr8Design, c))).toBe(true);
    const issues = designIssues(lib, dr8Design);
    expect(issues.count).toBe(4);
    expect(rackDesignCableWarnings(lib, dr8Design)).toEqual([
      'SW2 osfp/1.1 → SW1 osfp/1.1: A SW2 osfp/1.1 is MPO-16, cable end is OSFP',
      'SW2 osfp/1.1 → SW1 osfp/1.1: B SW1 osfp/1.1 is MPO-16, cable end is OSFP',
      'SW2 osfp/2.1 → SW1 osfp/2.1: A SW2 osfp/2.1 is MPO-16, cable end is OSFP',
      'SW2 osfp/2.1 → SW1 osfp/2.1: B SW1 osfp/2.1 is MPO-16, cable end is OSFP',
    ]);

    // Rack Designer metrics & BOM (`designer.right.bom-metrics`) & CSV exclude the 2 AEC cables and their 40 W power:
    const afterRackMetrics = computeRackMetrics(lib, dr8Design);
    expect(afterRackMetrics.typicalW).toBe(3200);
    expect(afterRackMetrics.maxW).toBe(5600);

    const afterRackBom = buildRackBom(lib, dr8Design);
    expect(afterRackBom.find((l) => l.itemTypeId === 'osfp-800g-dr8-ihs')).toMatchObject({ qty: 128 });
    expect(afterRackBom.some((l) => l.kind === 'cable')).toBe(false);

    const afterRackTree = buildRackBomTree(lib, dr8Design)!;
    expect(treeLines(afterRackTree).some((l) => l.kind === 'cable')).toBe(false);
    expect(afterRackTree.children.some((n) => n.key === 'cables')).toBe(false);
    const rackCsv = bomTreeToCsv(afterRackTree);
    expect(rackCsv).toContain('800G OSFP DR8 IHS,Optic,Generic 800G OSFP DR8 IHS,128');
    expect(rackCsv).not.toContain('Acme 800G OSFP AEC');
    expect(rackCsv).not.toContain('In-rack cables');

    const rackSummaryHtml = renderToStaticMarkup(<RackSummaryPanel lib={lib} design={dr8Design} />);
    expect(rackSummaryHtml).toContain('3.20 kW');
    expect(rackSummaryHtml).toContain('5.60 kW');
    expect(rackSummaryHtml).toContain('SW2 osfp/1.1 → SW1 osfp/1.1: A SW2 osfp/1.1 is MPO-16, cable end is OSFP');
    expect(rackSummaryHtml).not.toContain('Acme 800G OSFP AEC');

    // DC Layout metrics & BOM (`layout.right.bom-metrics`) & CSV exclude the 2 AEC cables and their 40 W power while surfacing warnings:
    const dcMetrics = computeDcMetrics(lib, dr8Lookup, layout);
    expect(dcMetrics.typicalW).toBe(3200);
    expect(dcMetrics.maxW).toBe(5600);
    expect(dcMetrics.rows[0]?.typicalW).toBe(3200);
    expect(dcMetrics.rows[0]?.demandKw).toBeCloseTo(5.6, 6);
    expect(dcMetrics.rows[0]?.hasProblem).toBe(true);
    expect(dcMetrics.warnings).toEqual([
      'Row1-01: SW2 osfp/1.1 → SW1 osfp/1.1: A SW2 osfp/1.1 is MPO-16, cable end is OSFP',
      'Row1-01: SW2 osfp/1.1 → SW1 osfp/1.1: B SW1 osfp/1.1 is MPO-16, cable end is OSFP',
      'Row1-01: SW2 osfp/2.1 → SW1 osfp/2.1: A SW2 osfp/2.1 is MPO-16, cable end is OSFP',
      'Row1-01: SW2 osfp/2.1 → SW1 osfp/2.1: B SW1 osfp/2.1 is MPO-16, cable end is OSFP',
    ]);

    const dcBom = buildDcBom(lib, dr8Lookup, layout);
    expect(dcBom.find((l) => l.itemTypeId === 'osfp-800g-dr8-ihs')).toMatchObject({ qty: 128 });
    expect(dcBom.some((l) => l.kind === 'cable')).toBe(false);
    expect(buildDcBomGroups(lib, dr8Lookup, layout).inRack.some((l) => l.kind === 'cable')).toBe(false);
    expect(bomToCsv(dcBom)).not.toContain('Acme 800G OSFP AEC');

    const dcSummaryHtml = renderToStaticMarkup(<DcSummaryPanel lib={lib} designs={dr8Lookup} layout={layout} />);
    expect(dcSummaryHtml).toContain('3.20 kW');
    expect(dcSummaryHtml).toContain('5.60 kW');
    expect(dcSummaryHtml).toContain('Row1-01: SW2 osfp/1.1 → SW1 osfp/1.1: A SW2 osfp/1.1 is MPO-16, cable end is OSFP');
    expect(dcSummaryHtml).not.toContain('Acme 800G OSFP AEC');

    // 3. Topo tracing (`layout.right.trace-panel` / `layout.canvas.viewport`) traces 0 links across the incompatible runs:
    const sw1All = { assignmentId: 'a1', ports: [{ placementId: 'sw1', portRef: 'osfp/1', connector: 1 }, { placementId: 'sw1', portRef: 'osfp/2', connector: 1 }] };
    const sw2All = { assignmentId: 'a1', ports: [{ placementId: 'sw2', portRef: 'osfp/1', connector: 1 }, { placementId: 'sw2', portRef: 'osfp/2', connector: 1 }] };
    expect(traceTopology(lib, dr8Lookup, layout, sw1All, sw2All).links).toEqual([]);
    expect(traceTopology(lib, dr8Lookup, layout, { assignmentId: 'a1' }).links).toEqual([]);

    // Stale saved session traces drop cleanly in `reconcileTrace`, `traceDrawing`, and store updates:
    expect(reconcileTrace(lib, dr8Lookup, layout, savedSessionTrace)).toBeUndefined();
    const staleDrawing = traceDrawing(lib, dr8Lookup, layout, savedSessionTrace);
    expect(staleDrawing.nodes).toEqual([]);
    expect(staleDrawing.edges).toEqual([]);

    const prevProject = useAppStore.getState().project;
    try {
      useAppStore.getState().setProject({
        ...emptyProjectWithTestDevices(),
        cableMedia: [acmeAec],
        rackDesigns: [baseDesign],
        layouts: [layout],
      });
      useTraces.getState().add(savedSessionTrace);
      expect(useTraces.getState().traces).toHaveLength(1);
      expect(useTraces.getState().openId).toBe(savedSessionTrace.id);

      // Reconfiguring OSFP -> DR8 in store automatically prunes the invalidated session trace!
      useAppStore.getState().update('rackDesigns', baseDesign.id, (d) => ({
        ...d,
        placements: d.placements.map((p) => ({ ...p, groupSettings: { osfp: { reach: 'DR8' } } })),
      }));
      expect(useTraces.getState().traces).toEqual([]);
      expect(useTraces.getState().openId).toBeUndefined();
    } finally {
      useTraces.getState().clear();
      useAppStore.getState().setProject(prevProject);
    }

    // Clicking `⌖ Trace` in `TracePanel` with SW1 -> SW2 selected reports `No path from A to B.` instead of `2 links traced.`:
    type Listener = (ev: Record<string, unknown>) => void;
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
      get firstChild(): FakeNode | null { return this.childNodes[0] ?? null; }
      get nextSibling(): FakeNode | null {
        if (!this.parentNode) return null;
        const idx = this.parentNode.childNodes.indexOf(this);
        return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
      }
      get textContent(): string { return this.childNodes.map((c) => c.textContent).join(''); }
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
        if (idx >= 0) { this.childNodes.splice(idx, 1); child.parentNode = null; }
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
      dispatch(type: string): void {
        const chain: FakeNode[] = [];
        // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
        for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) chain.push(cur);
        const ev: Record<string, unknown> = {
          type, bubbles: true, cancelable: true, defaultPrevented: false, target: this, srcElement: this, currentTarget: null,
          preventDefault() { this.defaultPrevented = true; },
          stopPropagation() {},
        };
        for (let i = chain.length - 1; i >= 0; i -= 1) { ev.currentTarget = chain[i]; chain[i]!.invokeListeners(type, true, ev); }
        for (let i = 0; i < chain.length; i += 1) { ev.currentTarget = chain[i]; chain[i]!.invokeListeners(type, false, ev); }
      }
    }
    class FakeText extends FakeNode {
      nodeValue: string;
      constructor(value: string, ownerDocument: FakeDocument) { super(3, '#text', ownerDocument); this.nodeValue = value; }
      override get textContent(): string { return this.nodeValue; }
      override set textContent(v: string) { this.nodeValue = String(v); }
    }
    class FakeElement extends FakeNode {
      readonly tagName: string;
      className = '';
      disabled = false;
      readonly style: Record<string, unknown> = { setProperty: () => {}, removeProperty: () => '' };
      private attrs = new Map<string, string>();
      constructor(tag: string, ownerDocument: FakeDocument) {
        const norm = tag.toUpperCase();
        super(1, norm, ownerDocument);
        this.tagName = norm;
      }
      setAttribute(k: string, v: string): void { this.attrs.set(k, String(v)); if (k === 'disabled') this.disabled = true; }
      removeAttribute(k: string): void { this.attrs.delete(k); if (k === 'disabled') this.disabled = false; }
      getAttribute(k: string): string | null { return this.attrs.get(k) ?? null; }
      querySelectorAll(pred: (el: FakeElement) => boolean): FakeElement[] {
        const out: FakeElement[] = [];
        const walk = (n: FakeNode) => {
          for (const c of n.childNodes) {
            if (c instanceof FakeElement) { if (pred(c)) out.push(c); walk(c); }
          }
        };
        walk(this);
        return out;
      }
    }
    class FakeDocument extends FakeNode {
      readonly body: FakeElement;
      readonly documentElement: FakeElement;
      readonly defaultView: Record<string, unknown>;
      oninput: unknown = null;
      constructor(win: Record<string, unknown>) {
        super(9, '#document', null as unknown as FakeDocument);
        this.ownerDocument = this;
        this.defaultView = win;
        this.documentElement = new FakeElement('html', this);
        this.body = new FakeElement('body', this);
        this.documentElement.appendChild(this.body);
        this.appendChild(this.documentElement);
      }
      createElement(tag: string): FakeElement { return new FakeElement(tag, this); }
      createElementNS(_ns: string, tag: string): FakeElement { return new FakeElement(tag, this); }
      createTextNode(text: string): FakeText { return new FakeText(text, this); }
    }

    const g = globalThis as Record<string, unknown>;
    const prevWin = g.window;
    const prevDoc = g.document;
    const prevAct = g.IS_REACT_ACT_ENVIRONMENT;
    const win: Record<string, unknown> = {
      HTMLIFrameElement: class {},
      HTMLElement: FakeElement,
      SVGElement: FakeElement,
      Element: FakeElement,
      Node: FakeNode,
      Event: class {},
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    const doc = new FakeDocument(win);
    win.document = doc;
    g.window = win;
    g.document = doc;
    g.HTMLElement = FakeElement;
    g.HTMLIFrameElement = win.HTMLIFrameElement;
    g.IS_REACT_ACT_ENVIRONMENT = true;

    let unmount: (() => Promise<void>) | undefined;
    try {
      const { createRoot } = await import('react-dom/client');
      const container = doc.createElement('div');
      doc.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      unmount = async () => { await act(async () => { root.unmount(); }); };

      await act(async () => {
        root.render(
          <TracePanel
            lib={lib}
            designs={dr8Lookup}
            layout={layout}
            sides={{ a: sw1All, b: sw2All }}
            onSides={() => {}}
          />,
        );
      });

      const traceBtn = container.querySelectorAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('Trace'))[0]!;
      expect(traceBtn).toBeDefined();
      await act(async () => {
        traceBtn.dispatch('click');
      });

      expect(container.textContent).toContain('No path from A to B.');
      expect(container.textContent).not.toContain('links traced');
      expect(useTraces.getState().traces).toEqual([]);

      await unmount();
      unmount = undefined;
    } finally {
      await unmount?.();
      useTraces.getState().clear();
      g.IS_REACT_ACT_ENVIRONMENT = prevAct;
      if (prevWin === undefined) delete g.window; else g.window = prevWin;
      if (prevDoc === undefined) delete g.document; else g.document = prevDoc;
    }
  });

  it('handles mixed valid/invalid runs, single-ended mismatches, speed/fiber/gender/leg-count/over-count errors, and preserves port-attached cable counts', () => {
    const maleMpo16Patch: CableMedia = {
      ...newCable('mpo16m-mpo16m-smf'),
      name: 'MPO-16M to MPO-16M SMF patch',
      type: 'fiber-sm',
      fiberCount: 16,
      ends: {
        a: { count: 1, connector: 'MPO-16', fibers: 16, gender: 'male' },
        b: { count: 1, connector: 'MPO-16', fibers: 16, gender: 'male' },
      },
    };
    const aec400: CableMedia = {
      ...acmeAec,
      id: 'acme-400g-osfp-aec',
      name: 'Acme 400G OSFP AEC',
      speedGbps: 400,
    };

    const lib = new Library(SHIPPED_CATALOG, {
      ...emptyProjectWithTestDevices(),
      cableMedia: [acmeAec, aec400, maleMpo16Patch],
    });

    // 1. Port-attached cable conservation: incompatible in-rack runs do NOT subtract from valid port-attached `cableId` counts!
    const withPortAttached = newDesign('pa-rack', 'Port-Attached Rack', 'network-48ru-600');
    withPortAttached.placements.push(
      {
        ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        groupSettings: { osfp: { reach: 'DR8', cableId: 'mpo16-smf' } },
      },
      {
        ...newPlacement('sw2', 'switch-64x800g-osfp', 'SW2', { kind: 'rack', position: 3, face: 'front' }),
        groupSettings: { osfp: { reach: 'DR8', cableId: 'mpo16-smf' } },
      },
    );
    withPortAttached.cables.push({
      id: 'stale-aec',
      mediaId: acmeAec.id,
      from: [{ placementId: 'sw2', portRef: 'osfp/1', connector: 1 }],
      to: [{ placementId: 'sw1', portRef: 'osfp/1', connector: 1 }],
      route: 'left',
      quantity: 1,
    });

    const paBom = buildRackBom(lib, withPortAttached);
    expect(paBom.find((l) => l.key === 'portcable:mpo16-smf')?.qty).toBe(128);
    expect(paBom.some((l) => l.itemTypeId === acmeAec.id)).toBe(false);

    // 2. Mixed valid + invalid runs in the same rack, plus single-end, speed, fiber-mode, gender, leg-index, over-count, and unknown-media faults:
    const mixed: RackDesign = {
      ...newDesign('mix-rack', 'Mixed Rack', 'network-48ru-600'),
      placements: [
        {
          ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
          portSettings: {
            'osfp/1': { reach: 'DR8' }, // MPO-16 SMF female-taking
            'osfp/2': { reach: 'AEC' }, // valid 800G OSFP AEC peer
            'osfp/3': { reach: 'AEC' }, // single-ended mismatch (SW2 osfp/3 is DR8)
            'osfp/4': { reach: 'AEC' }, // 400G AEC speed mismatch on 800G port
            'osfp/5': { reach: 'DR8' }, // MMF cable on SMF DR8
            'osfp/6': { reach: 'DR8' }, // male MPO-16M cable on female-taking DR8
            'osfp/7': { reach: 'DR8' }, // stale connector: 2 on 1-leg DR8
            'osfp/8': { reach: 'AEC' }, // over-count: 2 A ends on 1-connector cable
            'osfp/9': { reach: 'AEC' },
          },
        },
        {
          ...newPlacement('sw2', 'switch-64x800g-osfp', 'SW2', { kind: 'rack', position: 3, face: 'front' }),
          portSettings: {
            'osfp/1': { reach: 'DR8' },
            'osfp/2': { reach: 'AEC' },
            'osfp/3': { reach: 'DR8' },
            'osfp/4': { reach: 'AEC' },
            'osfp/5': { reach: 'DR8' },
            'osfp/6': { reach: 'DR8' },
            'osfp/7': { reach: 'DR8' },
            'osfp/8': { reach: 'AEC' },
          },
        },
      ],
      cables: [
        // Incompatible: OSFP AEC on DR8 (both ends)
        { id: 'bad-both', mediaId: acmeAec.id, from: [{ placementId: 'sw1', portRef: 'osfp/1', connector: 1 }], to: [{ placementId: 'sw2', portRef: 'osfp/1', connector: 1 }], route: 'left', quantity: 1 },
        // Compatible: 800G OSFP AEC on 800G OSFP AEC (both ends) -> ONLY run that should be billed, powered (+20 W), and traced!
        { id: 'ok-aec', mediaId: acmeAec.id, from: [{ placementId: 'sw1', portRef: 'osfp/2' }], to: [{ placementId: 'sw2', portRef: 'osfp/2' }], route: 'left', quantity: 1 },
        // Incompatible: single-ended mismatch (A is AEC, B is DR8)
        { id: 'bad-one-end', mediaId: acmeAec.id, from: [{ placementId: 'sw1', portRef: 'osfp/3' }], to: [{ placementId: 'sw2', portRef: 'osfp/3', connector: 1 }], route: 'left', quantity: 1 },
        // Incompatible: 400G AEC on 800G OSFP
        { id: 'bad-speed', mediaId: aec400.id, from: [{ placementId: 'sw1', portRef: 'osfp/4' }], to: [{ placementId: 'sw2', portRef: 'osfp/4' }], route: 'left', quantity: 1 },
        // Incompatible: MMF MPO-16 on SMF DR8
        { id: 'bad-fiber', mediaId: 'mpo16-mmf', from: [{ placementId: 'sw1', portRef: 'osfp/5', connector: 1 }], to: [{ placementId: 'sw2', portRef: 'osfp/5', connector: 1 }], route: 'left', quantity: 1 },
        // Incompatible: male MPO-16M on female-taking DR8 transceiver
        { id: 'bad-gender', mediaId: maleMpo16Patch.id, from: [{ placementId: 'sw1', portRef: 'osfp/6', connector: 1 }], to: [{ placementId: 'sw2', portRef: 'osfp/6', connector: 1 }], route: 'left', quantity: 1 },
        // Incompatible: stale leg 2 on 1-leg MPO-16 DR8 transceiver
        { id: 'bad-leg', mediaId: 'mpo16-smf', from: [{ placementId: 'sw1', portRef: 'osfp/7', connector: 2 }], to: [{ placementId: 'sw2', portRef: 'osfp/7', connector: 1 }], route: 'left', quantity: 1 },
        // Incompatible: 2 A endpoints on 1-connector cable
        { id: 'bad-count', mediaId: acmeAec.id, from: [{ placementId: 'sw1', portRef: 'osfp/8' }, { placementId: 'sw1', portRef: 'osfp/9' }], to: [{ placementId: 'sw2', portRef: 'osfp/8' }], route: 'left', quantity: 1 },
        // Incompatible: unknown cable media id
        { id: 'bad-unknown', mediaId: 'deleted-cable-id', from: [{ placementId: 'sw1', portRef: 'osfp/10' }], to: [{ placementId: 'sw2', portRef: 'osfp/10' }], route: 'left', quantity: 1 },
      ] satisfies CableRun[],
    };

    expect(mixed.cables.filter((c) => isCompatibleCableRun(lib, mixed, c)).map((c) => c.id)).toEqual(['ok-aec']);
    const mixedMetrics = computeRackMetrics(lib, mixed);
    expect(mixedMetrics.typicalW).toBe(3220); // 3200 W switches + 20 W from single valid `ok-aec`
    expect(mixedMetrics.maxW).toBe(5620);

    const mixedCableBom = buildRackBom(lib, mixed).filter((l) => l.kind === 'cable');
    expect(mixedCableBom).toHaveLength(1);
    expect(mixedCableBom[0]).toMatchObject({ itemTypeId: acmeAec.id, qty: 1, unitW: 20 });

    const row = addRowAfter(newLayout('mix-hall', 'Mixed Hall'));
    const mixLayout: DcLayout = {
      ...row.layout,
      assignments: [{ id: 'r1', rowId: row.id!, startTile: 0, designId: mixed.id, label: 'Row1-01' }],
    };
    const mixTrace = traceTopology(lib, (id) => (id === mixed.id ? mixed : undefined), mixLayout, { assignmentId: 'r1' });
    expect(mixTrace.links).toEqual([
      {
        kind: 'cable',
        mediaId: acmeAec.id,
        cable: 'r1/ok-aec',
        a: 'r1#sw1#osfp/2',
        b: 'r1#sw2#osfp/2',
      },
    ]);

    // 3. Incompatible in-rack patch cord onto a pass-through fiber housing does not activate `pass` twin links:
    const fhDesign = newDesign('fh-rack', 'Structured Rack', 'network-48ru-600');
    fhDesign.placements.push(
      newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
      newPlacement('pp1', 'fiber-housing-2ru-144xmpo8', 'PP1', { kind: 'rack', position: 40, face: 'front' }),
    );
    // `sw1 osfp/1` is an empty OSFP cage, so `mpo8-smf` onto `pp1 fc1/1` is incompatible!
    fhDesign.cables.push({
      id: 'bad-fh',
      mediaId: 'mpo8-smf',
      from: [{ placementId: 'sw1', portRef: 'osfp/1' }],
      to: [{ placementId: 'pp1', portRef: 'fc1/1' }],
      route: 'left',
      quantity: 1,
    });
    const fhLayout: DcLayout = {
      ...row.layout,
      assignments: [{ id: 'r-fh', rowId: row.id!, startTile: 0, designId: fhDesign.id, label: 'Row1-01' }],
    };
    expect(traceTopology(lib, (id) => (id === fhDesign.id ? fhDesign : undefined), fhLayout, { assignmentId: 'r-fh' }).links).toEqual([]);
  });
});
