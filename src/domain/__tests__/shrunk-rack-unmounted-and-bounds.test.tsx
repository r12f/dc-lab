import { act, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { create } from 'zustand';
import { SHIPPED_CATALOG, emptyProjectWithTestDevices } from './catalog-fixture';
import { Library } from '../library/library';
import { newRack, normalizeRack, type RackTemplate } from '../rack/types';
import { newSideElement } from '../rack/side-elements';
import { newDesign } from '../design/factory';
import { expandPlacements, isUnmountedPlacement, newPlacement, placementProblem, recoveryMount } from '../design/placement';
import { effectiveLengthM, estimateLengthM } from '../design/cabling';
import { cableIssues } from '../design/connectors';
import { computeRackMetrics } from '../design/metrics';
import { rackGeometry } from '../../drawing/rack-geometry';
import { RackElevation } from '../../features/designer/rack-elevation';
import { placementRect } from '../../features/designer/placed-device';
import { DesignInspector } from '../../features/designer/design-inspector';
import { DesignerModule } from '../../features/designer/designer-module';
import type { DesignEditor } from '../../features/designer/use-design-editor';
import { RackInspector } from '../../features/racks/rack-inspector';
import { FootprintDrawing } from '../../features/racks/footprint-drawing';
import { createProjectSlice, type ProjectSlice } from '../../state/project-slice';
import { useAppStore } from '../../state/store';

function findNumberFieldByLabel(node: ReactNode, label: string): ReactElement<Record<string, unknown>> | undefined {
  if (Array.isArray(node)) {
    for (const c of node) {
      const hit = findNumberFieldByLabel(c, label);
      if (hit) return hit;
    }
    return undefined;
  }
  if (!isValidElement(node)) return undefined;
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.props.label === label && typeof el.props.onChange === 'function') return el;
  const fn = el.type;
  if (typeof fn === 'function') {
    if (typeof el.props.label === 'string' && typeof el.props.onChange === 'function') return undefined;
    const rendered = (fn as (props: Record<string, unknown>) => ReactNode)(el.props);
    return findNumberFieldByLabel(rendered, label);
  }
  if (el.props.children !== undefined && el.props.children !== null) {
    return findNumberFieldByLabel(el.props.children as ReactNode, label);
  }
  return undefined;
}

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

describe('Downsized rack Units / side-element Slots recovery & RackInspector non-negative dimension bounds', () => {
  it('surfaces placements displaced by shrinking Units or Slots in Unmounted devices and inside RackElevation viewBox', () => {
    const customRack: RackTemplate = {
      ...newRack('new-rack'),
      units: 42,
      // Three equal slots (top, middle, bottom thirds of the 42 units), as the old `slots: 3` meant.
      sideElements: [{ ...newSideElement('sidepod-left', 'sidepod', 'left', { depthMm: 1200, units: 42 }), slots: [{ position: 29, units: 14 }, { position: 15, units: 14 }, { position: 1, units: 14 }] }],
    };
    const design = newDesign('compute-rack', 'Compute Rack', customRack.id, 'CMP');
    design.placements.push(
      newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 41, face: 'front' }),
      newPlacement('pdu1', 'pdu-vertical-3ph', 'PDU1', { kind: 'side', elementId: 'sidepod-left', slot: 1 }),
      newPlacement('pdu2', 'pdu-vertical-3ph', 'PDU2', { kind: 'side', elementId: 'sidepod-left', slot: 2 }),
      newPlacement('pdu3', 'pdu-vertical-3ph', 'PDU3', { kind: 'side', elementId: 'sidepod-left', slot: 3 }),
    );
    design.cables.push({
      id: 'c-pwr',
      mediaId: 'power-c19-c20',
      from: [{ placementId: 'sw1', portRef: 'psu/1' }],
      to: [{ placementId: 'pdu3', portRef: 'bank-a-c19/1' }],
      route: 'left',
      quantity: 1,
    });

    // Shrink rack `Units: 42 -> 32` and `Sidepod L -> Slots: 3 -> 1`:
    const shrunkRack: RackTemplate = {
      ...customRack,
      units: 32,
      sideElements: customRack.sideElements.map((e) => ({ ...e, slots: [{ position: 1, units: 32 }] })),
    };
    const lib = new Library(SHIPPED_CATALOG, { ...emptyProjectWithTestDevices(), racks: [shrunkRack] });

    // 1. Domain predicate & geometry bounds:
    expect(design.placements.map((p) => [p.label, isUnmountedPlacement(lib, design, p)])).toEqual([
      ['SW1', true],
      ['PDU1', false],
      ['PDU2', true],
      ['PDU3', true],
    ]);

    const geo = rackGeometry(shrunkRack);
    const swDef = lib.devices.get('switch-64x800g-osfp')!;
    const pduDef = lib.devices.get('pdu-vertical-3ph')!;
    expect(placementRect(design.placements[0]!, swDef, shrunkRack, geo)).toEqual({ x: 0, y: 0, w: 0, h: 0 });
    expect(placementRect(design.placements[1]!, pduDef, shrunkRack, geo).h).toBeGreaterThan(0);
    expect(placementRect(design.placements[2]!, pduDef, shrunkRack, geo)).toEqual({ x: 0, y: 0, w: 0, h: 0 });
    expect(placementRect(design.placements[3]!, pduDef, shrunkRack, geo)).toEqual({ x: 0, y: 0, w: 0, h: 0 });

    // 2. Cable length & diagnostics on displaced endpoints:
    expect(estimateLengthM(lib, design, design.cables[0]!)).toBeUndefined();
    expect(effectiveLengthM(lib, design, design.cables[0]!)).toBe(0);
    expect(cableIssues(lib, design, design.cables[0]!)).toEqual([
      'A SW1 psu/1: SW1 does not fit (units 41-42 of 32)',
      'B PDU3 bank-a-c19/1: Sidepod L has no slot 3',
    ]);

    // 3. RackElevation SVG keeps every rendered `<rect>` inside `viewBox` and renders clickable unmounted cards:
    const svgHtml = renderToStaticMarkup(
      <RackElevation
        lib={lib}
        design={design}
        onSelect={() => {}}
        onSelectCable={() => {}}
        onDropDevice={() => {}}
        onMove={() => {}}
      />,
    );
    const vbMatch = /viewBox="(-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?) (\d+(?:\.\d+)?) (\d+(?:\.\d+)?)"/.exec(svgHtml)!;
    expect(vbMatch).toBeTruthy();
    const [, vbXStr, vbYStr, vbWStr, vbHStr] = vbMatch;
    const vbX = Number(vbXStr);
    const vbY = Number(vbYStr);
    const vbMaxX = vbX + Number(vbWStr);
    const vbMaxY = vbY + Number(vbHStr);

    for (const m of svgHtml.matchAll(/<rect\b([^>]*)\/>/g)) {
      const attrs = m[1]!;
      const y = Number(/\by="(-?\d+(?:\.\d+)?)"/.exec(attrs)?.[1] ?? 0);
      const h = Number(/\bheight="(-?\d+(?:\.\d+)?)"/.exec(attrs)?.[1] ?? 0);
      const w = Number(/\bwidth="(-?\d+(?:\.\d+)?)"/.exec(attrs)?.[1] ?? 0);
      expect(w).toBeGreaterThan(0);
      expect(h).toBeGreaterThan(0);
      expect(y).toBeGreaterThanOrEqual(vbY);
      expect(y + h).toBeLessThanOrEqual(vbMaxY);
      const x = Number(/\bx="(-?\d+(?:\.\d+)?)"/.exec(attrs)?.[1] ?? 0);
      expect(x + w).toBeLessThanOrEqual(vbMaxX);
    }
    expect(svgHtml).toContain('data-unmounted="true"');
    expect(svgHtml).toContain('SW1 · 64x800G OSFP Switch (2PSU) — Does not fit (units 41-42 of 32)');
    expect(svgHtml).toContain('PDU2 · 0U 3-Phase PDU 34.6kW 415V 60A — Sidepod L has no slot 2');
    expect(svgHtml).toContain('PDU3 · 0U 3-Phase PDU 34.6kW 415V 60A — Sidepod L has no slot 3');

    // 4. DesignInspector `Device` tab lists all 3 unmounted placements when unselected, and shows recovery controls when selected:
    const unselectedHtml = renderToStaticMarkup(
      <DesignInspector
        lib={lib}
        design={design}
        editor={noopEditor}
        tab="placement"
        onSelectPlacement={() => {}}
        onTabChange={() => {}}
        onSelectCable={() => {}}
        onError={() => {}}
      />,
    );
    expect(unselectedHtml).toContain('Unmounted devices');
    expect(unselectedHtml).toContain('SW1 · 64x800G OSFP Switch (2PSU) ⚠');
    expect(unselectedHtml).toContain('PDU2 · 0U 3-Phase PDU 34.6kW 415V 60A ⚠');
    expect(unselectedHtml).toContain('PDU3 · 0U 3-Phase PDU 34.6kW 415V 60A ⚠');
    expect(unselectedHtml).not.toContain('PDU1 ·');

    const selectedSw1Html = renderToStaticMarkup(
      <DesignInspector
        lib={lib}
        design={design}
        editor={noopEditor}
        placementId="sw1"
        tab="placement"
        onSelectPlacement={() => {}}
        onTabChange={() => {}}
        onSelectCable={() => {}}
        onError={() => {}}
      />,
    );
    expect(selectedSw1Html).toContain('← Unmounted devices (3)');
    expect(selectedSw1Html).toContain('⚠ Does not fit (units 41-42 of 32)');
    expect(selectedSw1Html).toContain('Move to free unit (1)');
    expect(selectedSw1Html).toContain('Remove device');
  });

  it('enforces positive dimension floors and non-negative weight/power floors in RackInspector, normalizeRack, and store reducers', () => {
    // 1. Shipped catalog racks (including 0-rated sidecar / chiller enclosures) pass `normalizeRack` unchanged:
    for (const r of SHIPPED_CATALOG.racks) {
      expect(normalizeRack(r)).toBe(r);
    }

    // 2. `RackInspector` inputs enforce `min >= 1` on Units / dimensions and `min >= 0` on weights / power:
    const base = newRack('custom-rack');
    let latest = base;
    const lib = new Library(SHIPPED_CATALOG, { ...emptyProjectWithTestDevices(), racks: [base] });
    const renderTree = () =>
      RackInspector({
        lib,
        variants: {
          save: () => {},
          add: () => '',
          duplicate: () => '',
          del: () => {},
          canDelete: () => false,
          isReadOnly: () => false,
        },
        rack: latest,
        readOnly: false,
        onChange: (next) => {
          latest = next;
        },
        onDuplicate: () => {},
        onSelectElement: () => {},
      });

    for (const label of ['Units', 'Width mm', 'Depth mm', 'Height mm']) {
      const field = findNumberFieldByLabel(renderTree(), label)!;
      expect(field, label).toBeDefined();
      expect(field.props.min, label).toBe(1);
      (field.props.onChange as (v: number) => void)(-100);
    }
    expect(latest.units).toBe(1);
    expect(latest.widthMm).toBe(1);
    expect(latest.depthMm).toBe(1);
    expect(latest.heightMm).toBe(1);

    for (const label of ['Empty kg', 'Max load kg', 'Max power W']) {
      const field = findNumberFieldByLabel(renderTree(), label)!;
      expect(field, label).toBeDefined();
      expect(field.props.min, label).toBe(0);
      (field.props.onChange as (v: number) => void)(-200);
    }
    expect(latest.emptyWeightKg).toBe(0);
    expect(latest.maxLoadKg).toBe(0);
    expect(latest.maxPowerW).toBe(0);

    // 3. Store `upsert` and `update` clamp invalid rack / side-element numbers so footprint rects & weights stay non-negative:
    const projectStore = create<ProjectSlice>()((...a) => createProjectSlice(...a));
    projectStore.getState().upsert('racks', {
      ...base,
      units: -10,
      widthMm: -100,
      depthMm: 0,
      heightMm: -50,
      emptyWeightKg: -200,
      maxLoadKg: -500,
      maxPowerW: -1000,
      sideElements: [{ ...newSideElement('sp-l', 'sidepod', 'left', { depthMm: 1200, units: 42 }), widthMm: -80, depthMm: -20, slots: [{ position: -3, units: 0.4 }, { position: Number.NaN, units: 2.6 }], weightKg: -40 }],
    });
    const stored = projectStore.getState().project.racks[0]!;
    expect(stored).toMatchObject({
      units: 1,
      widthMm: 1,
      depthMm: 1,
      heightMm: 1,
      emptyWeightKg: 0,
      maxLoadKg: 0,
      maxPowerW: 0,
    });
    // Slots keep their count and order (placements refer to them by number): whole units, at least 1.
    expect(stored.sideElements[0]).toMatchObject({ widthMm: 1, depthMm: 1, slots: [{ position: 1, units: 1 }, { position: 1, units: 3 }], weightKg: 0 });

    projectStore.getState().update('racks', stored.id, (r) => ({ ...r, widthMm: -25, emptyWeightKg: -10 }));
    expect(projectStore.getState().project.racks[0]).toMatchObject({ widthMm: 1, emptyWeightKg: 0 });

    const footHtml = renderToStaticMarkup(<FootprintDrawing rack={stored} />);
    for (const m of footHtml.matchAll(/<rect\b([^>]*)\/>/g)) {
      const w = Number(/\bwidth="(-?\d+(?:\.\d+)?)"/.exec(m[1]!)?.[1] ?? 0);
      const h = Number(/\bheight="(-?\d+(?:\.\d+)?)"/.exec(m[1]!)?.[1] ?? 0);
      expect(w).toBeGreaterThan(0);
      expect(h).toBeGreaterThan(0);
    }

    const d = newDesign('d-w', 'Weight Check', stored.id);
    const storedLib = new Library(SHIPPED_CATALOG, projectStore.getState().project);
    expect(computeRackMetrics(storedLib, d).totalWeightKg).toBe(0);
  });

  it('Move to free unit honors placement repeat stack height (ignoring own current units) and preserves Rear mount face before opposite-face fallback', async () => {
    const lib = new Library(SHIPPED_CATALOG, emptyProjectWithTestDevices());

    // 1. Domain `recoveryMount` — Case A: repeated stack (`Repeat = 4`) skips 1RU gap at U1 below U2–U3 server and picks U4:
    const caseADesign = newDesign('case-a', 'Server Rack', 'network-42ru-600', 'SRV');
    caseADesign.placements.push(
      newPlacement('srv1', 'server-2u-2s', 'SRV1', { kind: 'rack', position: 2, face: 'front' }),
      { ...newPlacement('bp1', 'blanking-panel', 'BP1', { kind: 'rack', position: 45, face: 'front' }), repeat: 4 },
    );
    expect(recoveryMount(lib, caseADesign, caseADesign.placements[1]!)).toEqual({
      kind: 'rack',
      position: 4,
      face: 'front',
    });

    // 2. Domain `recoveryMount` — In-bounds overlapping repeated stack (`BP1 ×4` at U2–U5 overlapping `SW1` at U5, with U1 free) ignores `BP1`'s own U2–U5 units:
    const inBoundsOverlap = newDesign('overlap-stack', 'Network Rack', 'network-42ru-600', 'NET');
    inBoundsOverlap.placements.push(
      { ...newPlacement('bp1', 'blanking-panel', 'BP1', { kind: 'rack', position: 2, face: 'front' }), repeat: 4 },
      newPlacement('sw1', 'switch-64x100g-qsfp28', 'SW1', { kind: 'rack', position: 5, face: 'front' }),
    );
    expect(
      placementProblem(lib, inBoundsOverlap, lib.devices.get('blanking-panel')!, inBoundsOverlap.placements[0]!.mount, 'bp1'),
    ).toBe('Overlaps SW1');
    expect(recoveryMount(lib, inBoundsOverlap, inBoundsOverlap.placements[0]!)).toEqual({
      kind: 'rack',
      position: 1,
      face: 'front',
    });

    // 3. Domain `recoveryMount` — Returns undefined (no broken button) when neither face has 4 contiguous free units:
    const noRoomForFour = newDesign('no-room-4', 'Tight Rack', 'network-42ru-600', 'TGT');
    noRoomForFour.placements.push(
      { ...newPlacement('front-fill', 'blanking-panel', 'BPF1', { kind: 'rack', position: 1, face: 'front' }), repeat: 39 },
      { ...newPlacement('rear-fill', 'blanking-panel', 'BPR1', { kind: 'rack', position: 1, face: 'rear' }), repeat: 39 },
      { ...newPlacement('bp4', 'blanking-panel', 'BP40', { kind: 'rack', position: 45, face: 'front' }), repeat: 4 },
    );
    expect(recoveryMount(lib, noRoomForFour, noRoomForFour.placements[2]!)).toBeUndefined();
    const tightHtml = renderToStaticMarkup(
      <DesignInspector
        lib={lib}
        design={noRoomForFour}
        editor={noopEditor}
        placementId="bp4"
        tab="placement"
        onSelectPlacement={() => {}}
        onTabChange={() => {}}
        onSelectCable={() => {}}
        onError={() => {}}
      />,
    );
    expect(tightHtml).not.toContain('Move to free unit');

    // 4. Domain `recoveryMount` — Case B: Rear-mounted half-depth switch (`Face = Rear`) searches Rear first even when Front is full or Front U1 is open:
    const caseBDesign = newDesign('case-b', 'Rear Switch Rack', 'network-42ru-600', 'RSW');
    caseBDesign.placements.push(
      { ...newPlacement('bp1', 'blanking-panel', 'BP1', { kind: 'rack', position: 1, face: 'front' }), repeat: 42 },
      newPlacement('sw1', 'switch-64x100g-qsfp28', 'SW1', { kind: 'rack', position: 44, face: 'rear' }),
    );
    expect(recoveryMount(lib, caseBDesign, caseBDesign.placements[1]!)).toEqual({
      kind: 'rack',
      position: 1,
      face: 'rear',
    });

    const bothFacesOpen = newDesign('both-faces', 'Both Open', 'network-42ru-600', 'BTH');
    bothFacesOpen.placements.push(
      { ...newPlacement('rear-bp', 'blanking-panel', 'BP1', { kind: 'rack', position: 1, face: 'rear' }), repeat: 2 },
      newPlacement('sw1', 'switch-64x100g-qsfp28', 'SW1', { kind: 'rack', position: 44, face: 'rear' }),
    );
    // Front U1 is free, Rear U1–U2 are occupied and Rear U3 is free -> preserves `face: 'rear'` at U3:
    expect(recoveryMount(lib, bothFacesOpen, bothFacesOpen.placements[1]!)).toEqual({
      kind: 'rack',
      position: 3,
      face: 'rear',
    });

    // 5. Opposite-face fallback when the placement's current face is completely full:
    const rearFullFrontOpen = newDesign('rear-full', 'Rear Full', 'network-42ru-600', 'RFL');
    rearFullFrontOpen.placements.push(
      { ...newPlacement('front-bp', 'blanking-panel', 'BPF1', { kind: 'rack', position: 1, face: 'front' }), repeat: 4 },
      { ...newPlacement('rear-bp', 'blanking-panel', 'BPR1', { kind: 'rack', position: 1, face: 'rear' }), repeat: 42 },
      newPlacement('sw1', 'switch-64x100g-qsfp28', 'SW1', { kind: 'rack', position: 44, face: 'rear' }),
    );
    expect(recoveryMount(lib, rearFullFrontOpen, rearFullFrontOpen.placements[2]!)).toEqual({
      kind: 'rack',
      position: 5,
      face: 'front',
    });
    const fallbackToFrontHtml = renderToStaticMarkup(
      <DesignInspector
        lib={lib}
        design={rearFullFrontOpen}
        editor={noopEditor}
        placementId="sw1"
        tab="placement"
        onSelectPlacement={() => {}}
        onTabChange={() => {}}
        onSelectCable={() => {}}
        onError={() => {}}
      />,
    );
    expect(fallbackToFrontHtml).toContain('Move to free unit (5, Front)');

    const frontFullRearOpen = newDesign('front-full', 'Front Full', 'network-42ru-600', 'FFL');
    frontFullRearOpen.placements.push(
      { ...newPlacement('front-bp', 'blanking-panel', 'BPF1', { kind: 'rack', position: 1, face: 'front' }), repeat: 42 },
      newPlacement('rear-sw', 'switch-64x100g-qsfp28', 'SW2', { kind: 'rack', position: 1, face: 'rear' }),
      newPlacement('sw1', 'switch-64x100g-qsfp28', 'SW1', { kind: 'rack', position: 44, face: 'front' }),
    );
    expect(recoveryMount(lib, frontFullRearOpen, frontFullRearOpen.placements[2]!)).toEqual({
      kind: 'rack',
      position: 3,
      face: 'rear',
    });
    const fallbackToRearHtml = renderToStaticMarkup(
      <DesignInspector
        lib={lib}
        design={frontFullRearOpen}
        editor={noopEditor}
        placementId="sw1"
        tab="placement"
        onSelectPlacement={() => {}}
        onTabChange={() => {}}
        onSelectCable={() => {}}
        onError={() => {}}
      />,
    );
    expect(fallbackToRearHtml).toContain('Move to free unit (3, Rear)');

    // 6. End-to-end UI flow in `DesignerModule` + `useAppStore`: clicking `Move to free unit (...)` relocates Case A and Case B cleanly:
    type Listener = (ev: Record<string, unknown>) => void;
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
        if (k === 'class') this.className = s;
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
    const savedGlobals = {
      window: g.window,
      document: g.document,
      HTMLElement: g.HTMLElement,
      HTMLSelectElement: g.HTMLSelectElement,
      HTMLInputElement: g.HTMLInputElement,
      HTMLIFrameElement: g.HTMLIFrameElement,
      IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
    };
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

    const { createRoot } = await import('react-dom/client');
    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const root = createRoot(container as unknown as Element);

    try {
      const store = useAppStore.getState();
      store.setProject({
        ...emptyProjectWithTestDevices('Recovery Test'),
        rackDesigns: [structuredClone(caseADesign), structuredClone(caseBDesign)],
      });
      store.select('designer', 'case-a');

      await act(async () => {
        root.render(<DesignerModule />);
      });

      const clickButtonByText = async (text: string) => {
        const btn = container.querySelectorAll((el) => el.tagName === 'BUTTON' && el.textContent === text)[0];
        expect(btn, `button "${text}"`).toBeDefined();
        await act(async () => {
          btn!.dispatch('click', { bubbles: true });
        });
      };

      // Case A in DesignerModule: switch to `Device` tab, pick unmounted `BP1`, click `Move to free unit (4)`
      await clickButtonByText('Device');
      await clickButtonByText('BP1 · Blanking Panel ⚠');
      expect(
        container.querySelectorAll((el) => el.tagName === 'BUTTON' && el.textContent.startsWith('Move to free unit')).map((b) => b.textContent),
      ).toEqual(['Move to free unit (4)']);

      await clickButtonByText('Move to free unit (4)');
      const movedCaseA = useAppStore.getState().project.rackDesigns.find((d) => d.id === 'case-a')!;
      const movedBp1 = movedCaseA.placements.find((p) => p.id === 'bp1')!;
      expect(movedBp1.mount).toEqual({ kind: 'rack', position: 4, face: 'front' });
      expect(movedBp1.repeat).toBe(4);
      expect(isUnmountedPlacement(lib, movedCaseA, movedBp1)).toBe(false);
      expect(container.querySelectorAll((el) => el.className === 'toolbar-msg').map((e) => e.textContent)).toEqual([]);

      // Case B in DesignerModule: select `case-b`, pick unmounted `SW1`, click `Move to free unit (1)` -> stays on `Rear`!
      await act(async () => {
        useAppStore.getState().select('designer', 'case-b');
      });
      await clickButtonByText('SW1 · 64x100G QSFP28 Switch ⚠');
      expect(
        container.querySelectorAll((el) => el.tagName === 'BUTTON' && el.textContent.startsWith('Move to free unit')).map((b) => b.textContent),
      ).toEqual(['Move to free unit (1)']);

      await clickButtonByText('Move to free unit (1)');
      const movedCaseB = useAppStore.getState().project.rackDesigns.find((d) => d.id === 'case-b')!;
      const movedSw1 = movedCaseB.placements.find((p) => p.id === 'sw1')!;
      expect(movedSw1.mount).toEqual({ kind: 'rack', position: 1, face: 'rear' });
      expect(isUnmountedPlacement(lib, movedCaseB, movedSw1)).toBe(false);
      expect(expandPlacements(lib, movedCaseB).find((i) => i.id === 'sw1')?.mount).toEqual({
        kind: 'rack',
        position: 1,
        face: 'rear',
      });
    } finally {
      await act(async () => {
        root.unmount();
      });
      for (const [k, v] of Object.entries(savedGlobals)) {
        if (v === undefined) delete g[k];
        else g[k] = v;
      }
    }
  });
});
