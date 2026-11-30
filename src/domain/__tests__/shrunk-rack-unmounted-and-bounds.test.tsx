import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { create } from 'zustand';
import { SHIPPED_CATALOG } from './catalog-fixture';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { newRack, normalizeRack, type RackTemplate } from '../rack/types';
import { newSideElement } from '../rack/side-elements';
import { newDesign } from '../design/factory';
import { isUnmountedPlacement, newPlacement } from '../design/placement';
import { effectiveLengthM, estimateLengthM } from '../design/cabling';
import { cableIssues } from '../design/connectors';
import { computeRackMetrics } from '../design/metrics';
import { rackGeometry } from '../../drawing/rack-geometry';
import { RackElevation } from '../../features/designer/rack-elevation';
import { placementRect } from '../../features/designer/placed-device';
import { DesignInspector } from '../../features/designer/design-inspector';
import type { DesignEditor } from '../../features/designer/use-design-editor';
import { RackInspector } from '../../features/racks/rack-inspector';
import { FootprintDrawing } from '../../features/racks/footprint-drawing';
import { createProjectSlice, type ProjectSlice } from '../../state/project-slice';

function findFieldInputByLabel(node: ReactNode, label: string): ReactElement<Record<string, unknown>> | undefined {
  if (Array.isArray(node)) {
    for (const c of node) {
      const hit = findFieldInputByLabel(c, label);
      if (hit) return hit;
    }
    return undefined;
  }
  if (!isValidElement(node)) return undefined;
  const el = node as ReactElement<Record<string, unknown>>;
  const fn = el.type;
  if (typeof fn === 'function') {
    if (el.props.label === label) {
      const rendered = (fn as (props: Record<string, unknown>) => ReactNode)(el.props);
      return findFirstInput(rendered);
    }
    const rendered = (fn as (props: Record<string, unknown>) => ReactNode)(el.props);
    return findFieldInputByLabel(rendered, label);
  }
  if (el.props.children !== undefined && el.props.children !== null) {
    return findFieldInputByLabel(el.props.children as ReactNode, label);
  }
  return undefined;
}

function findFirstInput(node: ReactNode): ReactElement<Record<string, unknown>> | undefined {
  if (Array.isArray(node)) {
    for (const c of node) {
      const hit = findFirstInput(c);
      if (hit) return hit;
    }
    return undefined;
  }
  if (!isValidElement(node)) return undefined;
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.type === 'input') return el;
  const fn = el.type;
  if (typeof fn === 'function') {
    return findFirstInput((fn as (props: Record<string, unknown>) => ReactNode)(el.props));
  }
  if (el.props.children !== undefined && el.props.children !== null) {
    return findFirstInput(el.props.children as ReactNode);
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
      sideElements: [{ ...newSideElement('sidepod-left', 'sidepod', 'left', 1200), slots: 3 }],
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
      sideElements: customRack.sideElements.map((e) => ({ ...e, slots: 1 })),
    };
    const lib = new Library(SHIPPED_CATALOG, { ...emptyProject(), racks: [shrunkRack] });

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
    const lib = new Library(SHIPPED_CATALOG, { ...emptyProject(), racks: [base] });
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
      const input = findFieldInputByLabel(renderTree(), label)!;
      expect(input, label).toBeDefined();
      expect(input.props.min, label).toBe(1);
      (input.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: '-100' } });
    }
    expect(latest.units).toBe(1);
    expect(latest.widthMm).toBe(1);
    expect(latest.depthMm).toBe(1);
    expect(latest.heightMm).toBe(1);

    // Clearing a `min=1` dimension input also clamps to `1` rather than `0`:
    const widthInput = findFieldInputByLabel(renderTree(), 'Width mm')!;
    (widthInput.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: '' } });
    expect(latest.widthMm).toBe(1);

    for (const label of ['Empty kg', 'Max load kg', 'Max power W']) {
      const input = findFieldInputByLabel(renderTree(), label)!;
      expect(input, label).toBeDefined();
      expect(input.props.min, label).toBe(0);
      (input.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: '-200' } });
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
      sideElements: [{ ...newSideElement('sp-l', 'sidepod', 'left', 1200), widthMm: -80, depthMm: -20, slots: -3, weightKg: -40 }],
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
    expect(stored.sideElements[0]).toMatchObject({ widthMm: 1, depthMm: 1, slots: 0, weightKg: 0 });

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
});
