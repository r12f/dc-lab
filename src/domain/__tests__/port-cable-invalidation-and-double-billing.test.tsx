import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import type { CableMedia, OpticDefinition } from '../optics/types';
import { newCable, newOptic, withPackaging, withPigtail } from '../optics/factory';
import { resolvePort } from '../device/port-settings';
import { compatibleCables, portCableFits } from '../ports/optic-match';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { activeCableW, placementPortCableProblems, portItemCounts, resolvePlacedPort, unwiredPortCableLegs } from '../design/optics';
import { computeRackMetrics } from '../design/metrics';
import { designIssues } from '../design/issues';
import type { Placement } from '../design/types';
import type { DeviceDefinition } from '../device/types';
import { buildRackBom } from '../bom/rack-bom';
import { buildRackBomTree, treeLines } from '../bom/rack-bom-tree';
import { bomTreeToCsv } from '../bom/csv';
import { newLayout } from '../layout/factory';
import { addRowAfter } from '../layout/insert';
import { computeFloorPlan } from '../layout/floor-plan';
import { buildDcBom, buildDcBomGroups, computeDcMetrics } from '../layout/metrics';
import { PortSettingFields } from '../../ui/port-setting-fields';
import { DeviceDrawing } from '../../features/devices/drawing/device-drawing';
import { DesignInspector } from '../../features/designer/design-inspector';
import { RackElevation } from '../../features/designer/rack-elevation';
import { RackSummaryPanel } from '../../features/designer/rack-summary-panel';
import { GroupOpticsEditor } from '../../features/designer/group-optics-editor';
import { PortConfigEditor } from '../../features/designer/port-config-editor';
import type { DesignEditor } from '../../features/designer/use-design-editor';
import { RowDrawing } from '../../features/layout/row-drawing';
import { rackSummary } from '../../features/layout/rack-summary';

function makeEditor(updatePlacement: DesignEditor['updatePlacement'] = () => {}): DesignEditor {
  return {
    addDevice: () => ({}),
    moveTo: () => undefined,
    setRepeat: () => undefined,
    updatePlacement,
    duplicatePlacement: () => ({}),
    removePlacement: () => {},
    addCable: () => '',
    addCables: () => [],
    updateCable: () => {},
    removeCable: () => {},
    setCrossRack: () => {},
    rename: () => {},
    setAbbr: () => {},
    setTemplate: () => {},
    pickBomItem: () => {},
    setSiAdjustable: () => {},
  };
}

describe('Port-attached cableId compatibility, UI invalidation pruning, and BOM/power exclusion', () => {
  const customAec: CableMedia = {
    ...newCable('vendora-800g-osfp-aec'),
    name: 'VendorA 800G OSFP AEC',
    type: 'aec',
    speedGbps: 800,
    powerWPerEnd: 9,
    ends: {
      a: { count: 1, connector: 'OSFP' },
      b: { count: 1, connector: 'OSFP' },
    },
  };

  const customBreakoutAec: CableMedia = {
    ...newCable('vendora-1600g-2x800g-osfp-aec'),
    name: 'VendorA 1.6T to 2x800G OSFP AEC',
    type: 'aec',
    speedGbps: 1600,
    powerWPerEnd: 9,
    ends: {
      a: { count: 2, connector: 'OSFP' },
      b: { count: 2, connector: 'OSFP' },
    },
  };

  it('clears invalidated cableId on Module Type, Speed, Module, and Breakout profile edits in Rack Designer without double-billing cables or AEC power', async () => {
    // Minimal DOM shim for React 19 interactive <select> change testing in Node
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
        if (norm === 'INPUT') this.type = 'text';
      }
      get options(): FakeElement[] {
        const out: FakeElement[] = [];
        const walk = (n: FakeNode) => {
          for (const c of n.childNodes) {
            if (c instanceof FakeElement && c.tagName === 'OPTION') out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      }
      get value(): string {
        if (this.tagName === 'SELECT') {
          const opts = this.options;
          const sel = opts.find((o) => o.selected) ?? opts[0];
          return sel ? sel.value : '';
        }
        if (this.tagName === 'OPTION') {
          return this.attrs.get('value') ?? this.textContent;
        }
        return this._value;
      }
      set value(v: string) {
        const str = String(v);
        this._value = str;
        if (this.tagName === 'SELECT') {
          for (const o of this.options) o.selected = o.value === str;
        }
      }
      setAttribute(k: string, v: string): void {
        const s = String(v);
        this.attrs.set(k, s);
        if (k === 'value') this._value = s;
        if (k === 'disabled') this.disabled = true;
      }
      removeAttribute(k: string): void {
        this.attrs.delete(k);
        if (k === 'disabled') this.disabled = false;
      }
      getAttribute(k: string): string | null {
        return this.attrs.get(k) ?? null;
      }
      hasAttribute(k: string): boolean {
        return this.attrs.has(k);
      }
      focus(): void {}
      blur(): void {}
      querySelectorAll(pred: (el: FakeElement) => boolean): FakeElement[] {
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
    class FakeDocument extends FakeNode {
      readonly body: FakeElement;
      readonly documentElement: FakeElement;
      readonly defaultView: Record<string, unknown>;
      oninput: unknown = null;
      activeElement: FakeElement | null = null;
      constructor(win: Record<string, unknown>) {
        super(9, '#document', null as unknown as FakeDocument);
        this.ownerDocument = this;
        this.defaultView = win;
        this.documentElement = new FakeElement('html', this);
        this.body = new FakeElement('body', this);
        this.documentElement.appendChild(this.body);
        this.appendChild(this.documentElement);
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
    const prevWin = g.window;
    const prevDoc = g.document;
    const prevAct = g.IS_REACT_ACT_ENVIRONMENT;

    const win: Record<string, unknown> = {
      HTMLIFrameElement: FakeIFrameElement,
      HTMLElement: FakeElement,
      SVGElement: FakeElement,
      Element: FakeElement,
      Node: FakeNode,
      Event: class {},
      addEventListener: () => {},
      removeEventListener: () => {},
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    };
    const doc = new FakeDocument(win);
    win.document = doc;
    g.window = win;
    g.document = doc;
    g.HTMLElement = FakeElement;
    g.HTMLSelectElement = FakeElement;
    g.HTMLInputElement = FakeElement;
    g.HTMLIFrameElement = FakeIFrameElement;
    g.IS_REACT_ACT_ENVIRONMENT = true;

    let unmountRoot: (() => Promise<void>) | undefined;
    try {
      const { createRoot } = await import('react-dom/client');

      // Also include a female-pigtail DR8 optic (takes male MPO-16M cable, incompatible with female MPO-16F patch cord)
      const femalePigtailDr8: OpticDefinition = withPigtail(
        withPackaging({ ...newOptic('osfp-800g-dr8-pigtail-f', 'pigtail'), name: '800G OSFP DR8 Pigtail (F)', heatSink: 'IHS', powerW: 16 }, 'pigtail'),
        { count: 1, connector: 'MPO-16', fiberType: 'fiber-sm', lengthM: 1, gender: 'female' },
      );
      const maleMpo16Patch: CableMedia = {
        ...newCable('mpo16m-mpo16f-smf'),
        name: 'MPO-16M to MPO-16M SMF patch',
        type: 'fiber-sm',
        fiberCount: 16,
        ends: {
          a: { count: 1, connector: 'MPO-16', fibers: 16, gender: 'male' },
          b: { count: 1, connector: 'MPO-16', fibers: 16, gender: 'male' },
        },
      };
      const femaleMpo16Patch: CableMedia = {
        ...newCable('mpo16f-mpo16f-smf'),
        name: 'MPO-16F to MPO-16F SMF patch',
        type: 'fiber-sm',
        fiberCount: 16,
        ends: {
          a: { count: 1, connector: 'MPO-16', fibers: 16, gender: 'female' },
          b: { count: 1, connector: 'MPO-16', fibers: 16, gender: 'female' },
        },
      };

      const baseSw = BUILTIN_CATALOG_FOR_TESTS.devices.find((d) => d.id === 'switch-64x800g-osfp')!;
      const customSw: DeviceDefinition = {
        ...structuredClone(baseSw),
        id: 'sw-64x800g-profiles',
        ports: structuredClone(baseSw.ports).map((p) =>
          p.id === 'osfp' ? { ...p, breakoutModes: [...p.breakoutModes, '1x400G'] } : p,
        ),
        breakoutProfiles: [
          { id: 'empty', name: 'Empty cages', groupDefaults: {}, overrides: {} },
          { id: 'dr8', name: '800G DR8', groupDefaults: { osfp: { mode: '1x800G', reach: 'DR8' } }, overrides: {} },
        ],
        defaultProfileId: 'empty',
      };

      const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, {
        ...emptyProject(),
        devices: [customSw],
        optics: [femalePigtailDr8],
        cableMedia: [customAec, customBreakoutAec, maleMpo16Patch, femaleMpo16Patch],
      });

      let design = newDesign('switch-rack', 'Switch Rack', 'network-42ru-600');
      design.placements.push({
        ...newPlacement('sw1', customSw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        groupSettings: { osfp: { reach: 'AEC', cableId: customBreakoutAec.id } },
      });

      // Step 3 baseline: 2-plug breakout AEC bills 32 assemblies (64 * 0.5) and 64 * 9 W = 576 W active-cable power
      const aecMetrics = computeRackMetrics(lib, design);
      expect(aecMetrics.warnings).toEqual([]);
      expect(aecMetrics.typicalW).toBe(customSw.power.typicalW + 64 * 9);
      expect(aecMetrics.maxW).toBe(customSw.power.maxW + 64 * 9);
      const aecBom = buildRackBom(lib, design);
      expect(aecBom.find((l) => l.itemTypeId === customBreakoutAec.id)).toMatchObject({
        qty: 32,
        unitW: 18,
      });
      expect(aecBom.some((l) => l.kind === 'optic')).toBe(false);

      const container = doc.createElement('div');
      doc.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      unmountRoot = async () => {
        await act(async () => {
          root.unmount();
        });
      };

      const editor = makeEditor((id, fn) => {
        design = {
          ...design,
          placements: design.placements.map((p) => (p.id === id ? fn(p) : p)),
        };
      });

      const rerender = async () => {
        await act(async () => {
          root.render(
            <DesignInspector
              lib={lib}
              design={design}
              tab="placement"
              onTabChange={() => {}}
              placementId="sw1"
              onSelectPlacement={() => {}}
              onSelectCable={() => {}}
              editor={editor}
              onError={() => {}}
            />,
          );
        });
      };

      const findSelectByLabel = (labelText: string): FakeElement => {
        const labels = container.querySelectorAll(
          (el) => el.tagName === 'LABEL' && el.firstChild?.textContent === labelText,
        );
        const sel = labels[0]?.querySelectorAll((el) => el.tagName === 'SELECT')[0];
        if (!sel) throw new Error(`Missing select for label "${labelText}"`);
        return sel;
      };

      const selectValue = async (sel: FakeElement, nextVal: string) => {
        await act(async () => {
          Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(sel, nextVal);
          sel.dispatch('input', { bubbles: true });
          sel.dispatch('change', { bubbles: true });
        });
        await rerender();
      };

      await rerender();

      // Step 4: Switch OSFP group `Module Type` from `AEC` to `DR8`
      const moduleTypeSel = findSelectByLabel('Module Type');
      expect(moduleTypeSel.value).toBe('AEC');
      await selectValue(moduleTypeSel, 'DR8');

      // `cableId` was cleared on `groupSettings.osfp`, so `Cable (fits MPO-16)` is genuinely `inherit (none)`
      expect(design.placements[0]!.groupSettings).toEqual({ osfp: { reach: 'DR8' } });
      const cableSelAfterDr8 = findSelectByLabel('Cable (fits MPO-16)');
      expect(cableSelAfterDr8.value).toBe('__inherit');

      // BOM & metrics bill ONLY the 64 DR8 transceivers — ZERO AEC cables and ZERO phantom AEC power!
      const dr8Optic = lib.optics.get('osfp-800g-dr8-ihs')!;
      const dr8Metrics = computeRackMetrics(lib, design);
      expect(dr8Metrics.warnings).toEqual([]);
      expect(designIssues(lib, design).count).toBe(0);
      expect(dr8Metrics.typicalW).toBe(customSw.power.typicalW + 64 * dr8Optic.powerW);
      expect(dr8Metrics.maxW).toBe(customSw.power.maxW + 64 * dr8Optic.powerW);

      const dr8Bom = buildRackBom(lib, design);
      expect(dr8Bom.find((l) => l.itemTypeId === dr8Optic.id)).toMatchObject({ qty: 64, unitW: dr8Optic.powerW });
      expect(dr8Bom.some((l) => l.kind === 'cable')).toBe(false);
      expect(bomTreeToCsv(buildRackBomTree(lib, design)!)).not.toContain('AEC');

      // Pick a compatible female MPO-16 SMF patch cord on DR8, then switch `Module` to female-pigtail DR8 (needs male MPO-16M):
      await selectValue(findSelectByLabel('Cable (fits MPO-16)'), femaleMpo16Patch.id);
      expect(design.placements[0]!.groupSettings.osfp?.cableId).toBe(femaleMpo16Patch.id);
      await selectValue(findSelectByLabel('Module'), femalePigtailDr8.id);
      expect(design.placements[0]!.groupSettings.osfp?.cableId).toBeUndefined();

      // Pick compatible male MPO-16M cable on female-pigtail DR8, then switch `Module Type` -> clears incompatible cable:
      await selectValue(findSelectByLabel('Cable (fits MPO-16)'), maleMpo16Patch.id);
      expect(design.placements[0]!.groupSettings.osfp?.cableId).toBe(maleMpo16Patch.id);
      await selectValue(findSelectByLabel('Module Type'), 'AEC');
      expect(design.placements[0]!.groupSettings.osfp?.cableId).toBeUndefined();

      // Pick 800G OSFP AEC at `1x800G`: `2x400G` (still 800G cage rate) preserves it, while `1x400G` (400G cage rate) clears it:
      await selectValue(findSelectByLabel('Cable (fits OSFP)'), customAec.id);
      expect(design.placements[0]!.groupSettings.osfp?.cableId).toBe(customAec.id);
      await selectValue(findSelectByLabel('Speed / breakout'), '2x400G');
      expect(design.placements[0]!.groupSettings.osfp?.cableId).toBe(customAec.id);
      await selectValue(findSelectByLabel('Speed / breakout'), '1x400G');
      expect(design.placements[0]!.groupSettings.osfp?.cableId).toBeUndefined();

      // Configure group + per-port DAC/AEC on `empty` profile, then switch `Breakout profile` to `dr8`:
      design = {
        ...design,
        placements: design.placements.map((p) =>
          p.id === 'sw1'
            ? {
                ...p,
                breakoutProfileId: 'empty',
                groupSettings: { osfp: { cableId: customAec.id } },
                portSettings: {
                  'osfp/1': { cableId: customAec.id }, // inherits reach from profile -> should be pruned on `dr8`
                  'osfp/2': { reach: 'AEC', cableId: customAec.id }, // explicit AEC override -> stays valid!
                },
              }
            : p,
        ),
      };
      await rerender();
      await selectValue(findSelectByLabel('Breakout profile'), 'dr8');

      expect(design.placements[0]!.breakoutProfileId).toBe('dr8');
      expect(design.placements[0]!.groupSettings).toEqual({});
      expect(design.placements[0]!.portSettings).toEqual({
        'osfp/2': { reach: 'AEC', cableId: customAec.id },
      });

      await unmountRoot();
      unmountRoot = undefined;
    } finally {
      await unmountRoot?.();
      g.IS_REACT_ACT_ENVIRONMENT = prevAct;
      if (prevWin === undefined) delete g.window;
      else g.window = prevWin;
      if (prevDoc === undefined) delete g.document;
      else g.document = prevDoc;
    }
  });

  it('surfaces pre-existing or catalog-invalidated stale cableId as (incompatible)/(unknown), allows clearing via inherit/none, and excludes phantom cables and power across Rack Designer and DC Layout', () => {
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, {
      ...emptyProject(),
      cableMedia: [customAec, customBreakoutAec],
    });
    const sw = lib.devices.get('switch-64x800g-osfp')!;
    const osfp = sw.ports.find((g) => g.id === 'osfp')!;
    const dr8Optic = lib.optics.get('osfp-800g-dr8-ihs')!;

    // 1. Loaded / catalog-mutated placement with incompatible group `cableId` + unknown per-port `cableId`:
    const design = newDesign('stale-rack', 'Switch Rack', 'network-42ru-600');
    const swPlacement: Placement = {
      ...newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
      groupSettings: { osfp: { reach: 'DR8', cableId: customBreakoutAec.id } },
      portSettings: { 'osfp/2': { reach: 'DR8', cableId: 'deleted-legacy-cable' } },
    };
    design.placements.push(swPlacement);

    // 2. `PortSettingFields` renders `(incompatible)` / `(unknown)` fallback options instead of disguising as `inherit (none)`:
    const groupFieldHtml = renderToStaticMarkup(
      <GroupOpticsEditor lib={lib} device={sw} placement={swPlacement} onChange={() => {}} />,
    );
    expect(groupFieldHtml).toContain('VendorA 1.6T to 2x800G OSFP AEC (incompatible)');

    const portFieldHtml = renderToStaticMarkup(
      <PortConfigEditor lib={lib} device={sw} placement={swPlacement} portRef="osfp/2" onChange={() => {}} />,
    );
    expect(portFieldHtml).toContain('deleted-legacy-cable (unknown)');
    expect(portFieldHtml).toContain('Effective: 1x800G · DR8 · 800G OSFP DR8 IHS · no cable');

    // 3. `resolvePort`, `portItemCounts`, `activeCableW`, `unwiredPortCableLegs`, and faceplate SVG exclude the incompatible cables:
    const resolvedOsfp1 = resolvePlacedPort(lib, sw, swPlacement, 'osfp/1')!;
    expect(resolvedOsfp1.optic?.id).toBe(dr8Optic.id);
    expect(resolvedOsfp1.cableId).toBeUndefined();
    expect(unwiredPortCableLegs(lib, design, 'sw1', 'osfp/1')).toBeUndefined();

    const counts = portItemCounts(lib, sw, swPlacement, design);
    expect(counts.optics.get(dr8Optic.id)).toBe(64);
    expect([...counts.cables.entries()]).toEqual([]);
    expect([...counts.cablePlugs.entries()]).toEqual([]);
    expect(activeCableW(lib, design, sw, swPlacement)).toBe(0);

    const faceplateSvg = renderToStaticMarkup(
      <DeviceDrawing
        device={sw}
        ctx={{
          lib,
          resolve: (r) => resolvePlacedPort(lib, sw, swPlacement, r),
          selectedPorts: new Set(),
        }}
      />,
    );
    expect(faceplateSvg).not.toContain('VendorA 1.6T to 2x800G OSFP AEC');

    // 4. `placementPortCableProblems`, `computeRackMetrics`, `designIssues`, `RackElevation`, and `RackSummaryPanel` flag the stale overrides:
    expect(placementPortCableProblems(lib, sw, swPlacement)).toEqual([
      'OSFP: cable "VendorA 1.6T to 2x800G OSFP AEC" is incompatible with MPO-16 (DR8)',
      'osfp/2: unknown cable "deleted-legacy-cable"',
    ]);
    const metrics = computeRackMetrics(lib, design);
    expect(metrics.typicalW).toBe(sw.power.typicalW + 64 * dr8Optic.powerW);
    expect(metrics.maxW).toBe(sw.power.maxW + 64 * dr8Optic.powerW);
    expect(metrics.warnings).toEqual([
      'SW1: OSFP: cable "VendorA 1.6T to 2x800G OSFP AEC" is incompatible with MPO-16 (DR8)',
      'SW1: osfp/2: unknown cable "deleted-legacy-cable"',
    ]);
    const issues = designIssues(lib, design);
    expect(issues.count).toBe(2);
    expect(issues.placements.get('sw1')).toEqual([
      'OSFP: cable "VendorA 1.6T to 2x800G OSFP AEC" is incompatible with MPO-16 (DR8)',
      'osfp/2: unknown cable "deleted-legacy-cable"',
    ]);
    expect(issues.rack).toEqual([]);

    expect(buildRackBom(lib, design).some((l) => l.kind === 'cable')).toBe(false);
    expect(treeLines(buildRackBomTree(lib, design)).some((l) => l.kind === 'cable')).toBe(false);

    const elevationSvg = renderToStaticMarkup(
      <RackElevation
        lib={lib}
        design={design}
        onSelect={() => {}}
        onSelectCable={() => {}}
        onDropDevice={() => {}}
        onMove={() => {}}
      />,
    );
    expect(elevationSvg).toContain('cable &quot;VendorA 1.6T to 2x800G OSFP AEC&quot; is incompatible with MPO-16 (DR8)');

    const summaryHtml = renderToStaticMarkup(<RackSummaryPanel lib={lib} design={design} />);
    expect(summaryHtml).toContain('SW1: OSFP: cable &quot;VendorA 1.6T to 2x800G OSFP AEC&quot; is incompatible with MPO-16 (DR8)');
    expect(summaryHtml).toContain('SW1: osfp/2: unknown cable &quot;deleted-legacy-cable&quot;');

    // 5. `DC Layout` excludes phantom cables/power from `buildDcBom` and `computeDcMetrics` and flags the assigned rack:
    const rowAdded = addRowAfter(newLayout('dc-stale', 'Hall 1'));
    const layout = {
      ...rowAdded.layout,
      assignments: [{ id: 'a1', rowId: rowAdded.id!, startTile: 0, designId: design.id, label: 'R01-01' }],
    };
    const designs = (id: string) => (id === design.id ? design : undefined);
    const dcMetrics = computeDcMetrics(lib, designs, layout);
    expect(dcMetrics.typicalW).toBe(metrics.typicalW);
    expect(dcMetrics.maxW).toBe(metrics.maxW);
    expect(dcMetrics.rows[0]?.hasProblem).toBe(true);
    expect(dcMetrics.warnings).toEqual([
      'R01-01: SW1: OSFP: cable "VendorA 1.6T to 2x800G OSFP AEC" is incompatible with MPO-16 (DR8)',
      'R01-01: SW1: osfp/2: unknown cable "deleted-legacy-cable"',
    ]);
    expect(buildDcBom(lib, designs, layout).some((l) => l.kind === 'cable')).toBe(false);
    expect(buildDcBomGroups(lib, designs, layout).inRack.some((l) => l.kind === 'cable')).toBe(false);

    const plan = computeFloorPlan(layout);
    const rowSvg = renderToStaticMarkup(
      createElement(
        'svg',
        null,
        createElement(RowDrawing, {
          lib,
          designs,
          layout,
          row: layout.colos[0]!.rows[0]!,
          rect: plan.rects.get(layout.colos[0]!.rows[0]!.id)!,
          powerW: dcMetrics.rows[0]!.typicalW,
          onSelect: () => {},
          onHeaderPointerDown: () => {},
          onRackPointerDown: () => {},
          onRackHover: () => {},
        }),
      ),
    );
    expect(rowSvg).toContain('data-rack-problem="true"');
    expect(rackSummary(lib, designs, layout.assignments[0]!, layout)).toContain(
      '⚠ SW1: OSFP: cable "VendorA 1.6T to 2x800G OSFP AEC" is incompatible with MPO-16 (DR8)',
    );

    // 6. Mixed group AEC default + single-port DR8 override (`portSettings['osfp/1'] = { reach: 'DR8' }`, no `cableId`):
    //    `osfp/1` does NOT inherit `osfp` group's `AEC` cable; `osfp/2..64` keep `AEC` (`63` AEC plugs + `1` DR8 optic, 0 warnings).
    const mixedDesign = newDesign('mixed-rack', 'Mixed Rack', 'network-42ru-600');
    const mixedPlacement: Placement = {
      ...newPlacement('sw-mix', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
      groupSettings: { osfp: { reach: 'AEC', cableId: customAec.id } },
      portSettings: { 'osfp/1': { reach: 'DR8' } },
    };
    mixedDesign.placements.push(mixedPlacement);
    expect(designIssues(lib, mixedDesign).count).toBe(0);
    const mixedMetrics = computeRackMetrics(lib, mixedDesign);
    expect(mixedMetrics.warnings).toEqual([]);
    expect(mixedMetrics.typicalW).toBe(sw.power.typicalW + dr8Optic.powerW + 63 * 9);
    const mixedBom = buildRackBom(lib, mixedDesign);
    expect(mixedBom.find((l) => l.itemTypeId === dr8Optic.id)?.qty).toBe(1);
    expect(mixedBom.find((l) => l.itemTypeId === customAec.id)?.qty).toBe(63);

    const mixedPortHtml = renderToStaticMarkup(
      <PortConfigEditor lib={lib} device={sw} placement={mixedPlacement} portRef="osfp/1" onChange={() => {}} />,
    );
    expect(mixedPortHtml).toContain('inherit (none)');
    expect(mixedPortHtml).not.toContain('inherit (VendorA 800G OSFP AEC)');

    // 7. Non-cage RJ45 copper data port offers RJ45 patch cords and marks incompatible fiber/AEC `cableId` as `(incompatible)`:
    const mgmtSw = lib.devices.get('switch-48x1g-4x100g-mgmt-dc')!;
    const rj45Group = mgmtSw.ports.find((g) => g.formFactor === 'RJ45' && g.role === 'data')!;
    expect(compatibleCables(lib, rj45Group).some((c) => c.ends.a.connector === 'RJ45' || c.ends.b.connector === 'RJ45')).toBe(true);
    expect(portCableFits(rj45Group, customAec)).toBe(false);
    expect(resolvePort(lib, mgmtSw, `${rj45Group.id}/1`, undefined, { group: { cableId: customAec.id } })?.cableId).toBeUndefined();
    const passiveStaleHtml = renderToStaticMarkup(
      <PortSettingFields lib={lib} group={rj45Group} value={{ cableId: customAec.id }} onChange={() => {}} />,
    );
    expect(passiveStaleHtml).toContain('VendorA 800G OSFP AEC (incompatible)');
    expect(portCableFits(osfp, customAec, undefined, 'AEC', '1x800G')).toBe(true);
    expect(portCableFits(osfp, customAec, dr8Optic, 'DR8', '1x800G')).toBe(false);
  });
});
