import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { buildRackBom } from '../../domain/bom/rack-bom';
import { buildRackBomTree } from '../../domain/bom/rack-bom-tree';
import { computeRackMetrics } from '../../domain/design/metrics';
import { expandPlacements, newPlacement, nextLabel } from '../../domain/design/placement';
import { placedDevice } from '../../domain/design/sizing';
import { onFace } from '../../domain/rack/side-elements';
import { bodyX, rackGeometry, sideBox, sideSlotRect, unitTopY } from '../../drawing/rack-geometry';
import { device, library, portGroup, project, rackDesign, rackFrame } from '../../test/builders';
import { FakeElement } from '../../test/dom';
import { click, clickButton, renderModule, setInputValue, setSelectValue } from '../../test/ui';
import { DesignerModule } from './designer-module';
import { placementRect } from './placed-device';
import type { PortFace } from '../../domain/device/types';
import { estimateElevationTextWidth } from './rack-elevation';

describe('DesignerModule side-slot repeat reset', () => {
  it('keeps Elevation, Inspector, Cabling, and BOM consistent at 1x when switching Category to Sidepod Patch Panel and moving to a side slot', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const patchPanel = device({
        id: 'acme-2ru-pp',
        name: 'Acme 2RU Patch Panel',
        category: 'patch-panel',
        height: { units: 2 },
        weightKg: 3,
        power: { typicalW: 0, maxW: 0 },
        repeatable: true,
        ports: [
          portGroup({
            id: 'mpo',
            formFactor: 'MPO-12',
            count: 12,
            speedGbps: 0,
            lanes: 12,
            cableGender: 'male',
            passThrough: { rearId: 'mpo-r', rearLabel: 'MPO (rear)' },
          }),
        ],
      });
      const design = rackDesign({
        id: 'nr-sidepods',
        name: 'Network Rack 48RU',
        abbr: 'NR',
        templateId: 'network-48ru-600-sidepods',
        placements: [
          {
            ...newPlacement('pp1', patchPanel.id, 'PP1', { kind: 'rack', position: 1, face: 'front' }),
            repeat: 4,
          },
        ],
      });

      const view = await renderModule(<DesignerModule />, {
        project: project({ devices: [patchPanel], rackDesigns: [design] }),
        tab: 'designer',
        selected: { designer: design.id },
      });

      act(() => {
        view.getState().update('devices', patchPanel.id, (d) => ({ ...d, category: 'sidepod-patch-panel' }));
      });

      const unmountedGroup = view.container.querySelector('[data-unmounted="true"]')!;
      expect(unmountedGroup).toBeDefined();
      act(() => {
        unmountedGroup.querySelector('g')!.dispatch('pointerdown', { bubbles: true, button: 0 });
      });

      clickButton(
        view.container,
        (el) => el.textContent.includes('Move to free side slot: Sidepod L, slot 1'),
        'Move to free side slot',
      );

      const afterDesign = view.getState().project.rackDesigns[0]!;
      const afterPp1 = afterDesign.placements[0]!;
      expect(afterPp1.mount).toEqual({ kind: 'side', elementId: 'sidepod-l', slot: 1 });
      expect(afterPp1.repeat).toBeUndefined();

      const inspectorText = view.container.querySelector('.inspector')?.textContent ?? '';
      expect(inspectorText).toContain('Acme 2RU Patch Panel · 2RU · 0 W');
      expect(inspectorText).not.toContain('×4');
      expect(inspectorText).not.toContain('· 8RU ·');
      expect(inspectorText).not.toContain('Repeat (×');

      const lib = library(view.getState().project);
      const rack = lib.racks.get('network-48ru-600-sidepods')!;
      const geo = rackGeometry(rack, 0);
      const rect = placementRect(afterPp1, placedDevice(lib, afterDesign, afterPp1)!, rack, geo);
      expect(rect.h).toBe(2 * geo.unitPx);

      clickButton(view.container, 'BOM & metrics');
      const metrics = computeRackMetrics(lib, afterDesign);
      expect(metrics.deviceCount).toBe(1);
      expect(metrics.deviceWeightKg).toBe(3);
      expect(metrics.totalWeightKg).toBe(273);

      const bom = buildRackBom(lib, afterDesign);
      expect(bom.find((l) => l.item === 'Acme 2RU Patch Panel')).toMatchObject({ qty: 1, notes: ['PP1'] });

      const tree = buildRackBomTree(lib, afterDesign)!;
      const sidepodL = tree.children.find((n) => n.key === 'side:sidepod-l')!;
      expect(sidepodL.children[0]?.line).toMatchObject({ item: 'Acme 2RU Patch Panel', qty: 1, notes: ['PP1'] });

      clickButton(
        view.container,
        (el) => el.closest('.canvas-toolbar') !== null && el.textContent.trim() === 'Cabling',
        'Cabling tab',
      );
      expect(expandPlacements(lib, afterDesign).map((i) => i.label)).toEqual(['PP1']);
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });

  it('resets Repeat to 1 and prunes @2..@N endpoints when dragging a repeatable rail placement into a side slot', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const osfpSwitch = device({
        id: 'sw-osfp',
        ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 8, speedGbps: 800, lanes: 8 })],
      });
      const repeatableTray = device({
        id: 'rep-tray-2ru',
        name: 'Repeatable 2RU Compute Tray',
        category: 'server',
        height: { units: 2 },
        power: { typicalW: 6200, maxW: 7000 },
        repeatable: true,
        ports: [portGroup({ id: 'be', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
      });

      const design = rackDesign({
        id: 'd-move-side',
        name: 'Side Move Rack',
        abbr: 'SMR',
        templateId: 'network-48ru-600-sidepods',
        placements: [
          newPlacement('sw1', osfpSwitch.id, 'SW1', { kind: 'rack', position: 40, face: 'front' }),
          {
            ...newPlacement('srv1', repeatableTray.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
            repeat: 4,
            groupSettings: { be: { reach: 'DR8', opticId: 'osfp-800g-dr8' } },
          },
        ],
        cables: [
          {
            id: 'c-copy1',
            from: [{ placementId: 'srv1', portRef: 'be/1', connector: 1 }],
            to: [{ placementId: 'sw1', portRef: 'osfp/1', connector: 1 }],
            route: 'left',
            mediaId: 'mpo12-smf',
            quantity: 1,
          },
          {
            id: 'c-copy3',
            from: [{ placementId: 'srv1@3', portRef: 'be/1', connector: 1 }],
            to: [{ placementId: 'sw1', portRef: 'osfp/3', connector: 1 }],
            route: 'left',
            mediaId: 'mpo12-smf',
            quantity: 1,
          },
        ],
        crossRack: [
          { placementId: 'srv1', portRef: 'be/2', connector: 1 },
          { placementId: 'srv1@4', portRef: 'be/2', connector: 1 },
        ],
      });

      const view = await renderModule(<DesignerModule />, {
        project: project({ devices: [osfpSwitch, repeatableTray], rackDesigns: [design] }),
        tab: 'designer',
        selected: { designer: design.id },
      });

      const svg = view.container.queryAll((el) => el.tagName === 'svg' && el.classList.contains('drawing'))[0]!;
      const findDeviceGroup = (prefix: string) =>
        svg.queryAll(
          (el) =>
            el.tagName === 'g' &&
            el.childNodes.some((c) => c instanceof FakeElement && c.tagName === 'title' && c.textContent.startsWith(prefix)),
        )[0];

      const toClient = (svgEl: FakeElement, sx: number, sy: number) => {
        const m = svgEl.getScreenCTM()!;
        return { clientX: m.a * sx + m.e, clientY: m.d * sy + m.f };
      };
      const initLib = library(view.getState().project);
      const rack = initLib.racks.get('network-48ru-600-sidepods')!;
      const rackFront = { ...rack, sideElements: rack.sideElements.filter((e) => onFace(e, 'front')) };
      const geoFront = rackGeometry(rackFront, 34);
      const podSlot = sideSlotRect(sideBox(geoFront, 'sidepod-l')!, 1)!;
      const srvStart = toClient(svg, bodyX(geoFront) + geoFront.bodyW / 2, unitTopY(geoFront, rack, 4));
      const podTarget = toClient(svg, podSlot.x + podSlot.w / 2, podSlot.y + 40);

      act(() => {
        findDeviceGroup('SRV1 —')!.dispatch('pointerdown', { bubbles: true, button: 0, ...srvStart, pointerId: 1 });
        svg.dispatch('pointermove', { bubbles: true, ...podTarget, pointerId: 1 });
        svg.dispatch('pointerup', { bubbles: true, ...podTarget, pointerId: 1 });
      });

      const movedDesign = view.getState().project.rackDesigns[0]!;
      const movedSrv = movedDesign.placements.find((p) => p.id === 'srv1')!;
      expect(movedSrv.mount).toEqual({ kind: 'side', elementId: 'sidepod-l', slot: 1 });
      expect(movedSrv.repeat).toBeUndefined();
      expect(movedDesign.cables.map((c) => c.id)).toEqual(['c-copy1']);
      expect(movedDesign.crossRack).toEqual([{ placementId: 'srv1', portRef: 'be/2', connector: 1 }]);
      expect(nextLabel(movedDesign, 'SRV')).toBe('SRV2');

      const lib = library(view.getState().project);
      expect(computeRackMetrics(lib, movedDesign).deviceCount).toBe(2);
      const bom = buildRackBom(lib, movedDesign);
      expect(bom.find((l) => l.key === `device:${repeatableTray.id}`)).toMatchObject({ qty: 1, notes: ['SRV1'] });
      expect(bom.find((l) => l.key === 'optic:osfp-800g-dr8')).toMatchObject({ qty: 4 });

      const deviceTab = view.container.queryAll(
        (el) => el.tagName === 'BUTTON' && el.closest('.inspector') !== null && el.textContent.trim() === 'Device',
      )[0]!;
      click(deviceTab);
      const inspectorText = view.container.querySelector('.inspector')?.textContent ?? '';
      expect(inspectorText).toContain('Repeatable 2RU Compute Tray · 2RU · 6.20 kW');
      expect(inspectorText).not.toContain('Repeatable 2RU Compute Tray ×4');
      expect(inspectorText).not.toContain('Repeat (×');

      const railTarget = toClient(svg, bodyX(geoFront) + geoFront.bodyW / 2, unitTopY(geoFront, rack, 10));
      act(() => {
        findDeviceGroup('SRV1 —')!.dispatch('pointerdown', { bubbles: true, button: 0, ...podTarget, pointerId: 2 });
        svg.dispatch('pointermove', { bubbles: true, ...railTarget, pointerId: 2 });
        svg.dispatch('pointerup', { bubbles: true, ...railTarget, pointerId: 2 });
      });
      const backOnRails = view.getState().project.rackDesigns[0]!.placements.find((p) => p.id === 'srv1')!;
      expect(backOnRails.mount.kind).toBe('rack');
      expect(backOnRails.repeat).toBeUndefined();
      const railInspectorText = view.container.querySelector('.inspector')?.textContent ?? '';
      expect(railInspectorText).toContain('Repeatable 2RU Compute Tray · 2RU ·');
      expect(railInspectorText).toContain('Repeat (× 2RU each)');
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });

  it('renders resolved Port: any power runs in Cabling view, shows hover status, and blocks Assign / Mark cross-rack on consumed ports', async () => {
    const consoleServer = device({
      id: 'console-srv',
      name: '48-port Console Server',
      category: 'server',
      height: { units: 1 },
      psus: { count: 2, inlet: 'C14', ratedW: 200 },
      ports: [portGroup({ id: 'console', role: 'console', formFactor: 'RJ45', count: 4, speedGbps: 0, lanes: 1 })],
    });
    const vPdu = device({
      id: 'pdu-v',
      name: '0U 3-Phase PDU 34.6kW 415V 60A',
      category: 'pdu',
      height: { units: 0 },
      ports: [
        portGroup({ id: 'bank-a-c13', role: 'outlet', formFactor: 'C13', count: 6, bank: 'A', phase: 'L1', breakerA: 20 }),
      ],
    });

    const view = await renderModule(<DesignerModule />, {
      project: project({ devices: [consoleServer, vPdu] }),
      tab: 'designer',
    });
    const { doc, container } = view;
    const win = doc.defaultView;

    const getToolbarButton = (text: string) =>
      container.queryAll(
        (el) => el.tagName === 'BUTTON' && el.closest('.canvas-toolbar') !== null && el.textContent.trim() === text,
      )[0]!;
    const baseLegRect = (placementId: string, portRef: string) =>
      container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('data-k') === `${placementId}|${portRef}|`)[0]!;
    const basePolylines = () => container.queryAll((el) => el.tagName === 'polyline' && el.hasAttribute('data-run'));
    const highlightedPolylines = () =>
      container.queryAll((el) => el.tagName === 'polyline' && el.getAttribute('stroke-width') === '3.5');
    const focusVeils = () => container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('fill-opacity') === '0.6');
    const openCableCards = () => container.queryAll((el) => el.tagName === 'DETAILS' && el.open);
    const barText = () => container.queryAll((el) => el.classList.contains('cabling-bar'))[0]?.textContent ?? '';

    clickButton(container.querySelector('.sidebar-head')!, '+ New');
    const templateSelect = container.queryAll((el) => el.tagName === 'SELECT' && el.closest('.sidebar') !== null)[0]!;
    const mgxOpt = templateSelect.options.find((o) => o.textContent.includes('MGX Rack 48RU (PDU+SidePods)'))!;
    expect(mgxOpt).toBeDefined();
    act(() => {
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(templateSelect, mgxOpt.value);
      templateSelect.dispatch('change', { bubbles: true });
    });
    clickButton(container, 'Create');

    for (const label of ['48-port Console Server', '0U 3-Phase PDU 34.6kW 415V 60A']) {
      act(() => {
        container
          .queryAll((el) => el.classList.contains('palette-item') && el.textContent.includes(label))[0]!
          .dispatch('dblclick', { bubbles: true });
      });
    }

    const design0 = view.getState().project.rackDesigns[0]!;
    const cs1 = design0.placements.find((p) => p.deviceId === consoleServer.id)!;
    const pdu1 = design0.placements.find((p) => p.deviceId === vPdu.id)!;
    expect(cs1).toBeDefined();
    expect(pdu1).toBeDefined();

    click(
      container.queryAll(
        (el) => el.tagName === 'BUTTON' && el.closest('.inspector') !== null && el.textContent.trim().startsWith('Cables'),
      )[0]!,
    );
    clickButton(container.querySelector('.inspector')!, '+ Cable');

    const cableMediaSelect = container.queryAll(
      (el) => el.tagName === 'SELECT' && el.closest('.inspector') !== null && el.options.some((o) => o.value === 'power-c13-c14'),
    )[0]!;
    act(() => {
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(cableMediaSelect, 'power-c13-c14');
      cableMediaSelect.dispatch('change', { bubbles: true });
    });

    const qtyInput = container.queryAll(
      (el) => el.tagName === 'INPUT' && el.closest('.inspector') !== null && el.type === 'number' && !el.disabled,
    )[0]!;
    act(() => {
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(qtyInput, '2');
      qtyInput.dispatch('input', { bubbles: true });
    });

    const wiredDesign = view.getState().project.rackDesigns[0]!;
    expect(wiredDesign.cables).toHaveLength(1);
    const run = wiredDesign.cables[0]!;
    expect(run.quantity).toBe(2);
    expect(run.from[0]?.portRef).toBe('');
    expect(run.to[0]?.portRef).toBe('');
    expect(container.textContent).toContain(`${pdu1.label} → ${cs1.label} · left · ×2`);
    expect(container.textContent).not.toContain('problem');

    click(getToolbarButton('Cabling'));

    expect(basePolylines()).toHaveLength(2);
    expect(basePolylines().map((p) => p.getAttribute('data-run'))).toEqual([run.id, run.id]);
    expect(basePolylines().map((p) => p.getAttribute('data-asm'))).toEqual([`${run.id}#1`, `${run.id}#2`]);
    const laneXs = basePolylines().map((p) => p.getAttribute('points')!.split(' ')[2]!.split(',')[0]!);
    expect(new Set(laneXs).size).toBe(2);

    expect(focusVeils()).toHaveLength(1);
    expect(highlightedPolylines()).toHaveLength(2);
    expect(baseLegRect(cs1.id, 'psu/1').getAttribute('fill')).not.toBe('none');
    expect(baseLegRect(cs1.id, 'psu/2').getAttribute('fill')).not.toBe('none');
    expect(baseLegRect(pdu1.id, 'bank-a-c13/1').getAttribute('fill')).not.toBe('none');
    expect(baseLegRect(pdu1.id, 'bank-a-c13/2').getAttribute('fill')).not.toBe('none');
    expect(baseLegRect(pdu1.id, 'bank-a-c13/3').getAttribute('fill')).toBe('none');

    act(() => {
      baseLegRect(cs1.id, 'psu/1').dispatch('pointerover', { bubbles: true });
    });
    expect(barText()).toContain(`${cs1.label} psu/1 · C14 · cabled`);

    act(() => {
      basePolylines()[0]!.dispatch('pointerover', { bubbles: true });
    });
    expect(barText()).toContain(`${pdu1.label} bank-a-c13/1 ↔ ${cs1.label} psu/1`);

    act(() => {
      basePolylines()[1]!.dispatch('pointerover', { bubbles: true });
    });
    expect(barText()).toContain(`${pdu1.label} bank-a-c13/2 ↔ ${cs1.label} psu/2`);

    act(() => {
      win.dispatch('keydown', { key: 'Escape' });
    });
    expect(focusVeils()).toHaveLength(0);
    expect(openCableCards()).toHaveLength(0);

    act(() => {
      baseLegRect(cs1.id, 'psu/2').dispatch('pointerdown', { bubbles: true, button: 0 });
      win.dispatch('pointerup', { bubbles: true });
    });
    expect(focusVeils()).toHaveLength(1);
    expect(highlightedPolylines()).toHaveLength(2);
    expect(openCableCards()).toHaveLength(1);
    expect(barText()).toContain(`${cs1.label} psu/2 is already connected`);

    clickButton(container, 'Clear');
    act(() => {
      baseLegRect(pdu1.id, 'bank-a-c13/1').dispatch('pointerdown', { bubbles: true, button: 0 });
      win.dispatch('pointerup', { bubbles: true });
      baseLegRect(cs1.id, 'psu/1').dispatch('pointerdown', { bubbles: true, button: 0 });
      win.dispatch('pointerup', { bubbles: true });
    });

    const assignBtn = container.queryAll(
      (el) => el.tagName === 'BUTTON' && el.closest('.cabling-bar') !== null && el.textContent.trim().startsWith('Assign'),
    )[0]!;
    expect(assignBtn.disabled).toBe(true);
    expect(assignBtn.textContent.trim()).toBe('Assign');
    expect(barText()).toContain(`${pdu1.label} bank-a-c13/1 is already connected`);

    clickButton(container, 'Clear');
    act(() => {
      baseLegRect(pdu1.id, 'bank-a-c13/3').dispatch('pointerdown', { bubbles: true, button: 0 });
      win.dispatch('pointerup', { bubbles: true });
      baseLegRect(cs1.id, 'psu/1').dispatch('pointerdown', { bubbles: true, button: 0 });
      win.dispatch('pointerup', { bubbles: true });
    });
    expect(assignBtn.disabled).toBe(true);
    expect(barText()).toContain(`${cs1.label} psu/1 is already connected`);
    expect(view.getState().project.rackDesigns[0]!.cables).toHaveLength(1);
    expect(container.textContent).not.toContain('problem');

    clickButton(container, 'Mark cross-rack');
    expect(barText()).toContain('psu/1 has an in-rack cable');
    expect(view.getState().project.rackDesigns[0]!.crossRack ?? []).toHaveLength(0);
  });
});

function selectOptionByText(scope: FakeElement, labelText: string, predicate: (opt: FakeElement) => boolean): void {
  const lbl = scope.queryAll(
    (el) =>
      el.tagName === 'LABEL' &&
      (el.querySelector('.field-label')?.textContent?.trim() === labelText || el.firstChild?.textContent?.trim() === labelText),
  )[0];
  expect(lbl, `Expected select label "${labelText}"`).toBeDefined();
  const sel = lbl!.querySelector('select')!;
  const opt = sel.options.find(predicate);
  expect(opt, `Expected matching option in "${labelText}"`).toBeDefined();
  setSelectValue(sel, opt!.value);
}

function parseViewBox(raw: string | null) {
  expect(raw, 'Expected viewBox attribute').toBeTruthy();
  const [x = 0, y = 0, width = 0, height = 0] = raw!.trim().split(/\s+/).map(Number);
  return { x, y, width, height, right: x + width, bottom: y + height };
}

function elevationPointToClient(svg: FakeElement, svgX: number, svgY: number) {
  const ctm = svg.getScreenCTM()!;
  return { clientX: svgX * ctm.a + ctm.e, clientY: svgY * ctm.d + ctm.f };
}

describe('DesignerModule elevation interactions', () => {
  it('draws rear-only and cross-face Port: any cables on the right elevation faces and exports SVG cleanly', async () => {
    const gpuSrv = device({
      id: 'srv-gpu-8u',
      name: '8RU 8-GPU Server',
      category: 'server',
      height: { units: 8 },
      psus: { count: 6, inlet: 'C20', ratedW: 2000 },
      ports: [
        portGroup({ id: 'be', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8, face: 'rear' }),
        portGroup({ id: 'bmc', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1, face: 'rear' }),
      ],
    });
    const pduH = device({
      id: 'pdu-2u',
      name: '2RU 3-Phase PDU',
      category: 'pdu',
      height: { units: 2 },
      ports: [portGroup({ id: 'out', role: 'outlet', formFactor: 'C19', count: 12, face: 'rear' })],
    });
    const mgmtSw = device({
      id: 'sw-mgmt',
      name: 'Management Switch',
      height: { units: 1 },
      ports: [portGroup({ id: 'copper', formFactor: 'RJ45', count: 16, speedGbps: 1, lanes: 1, face: 'front' })],
    });

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const view = await renderModule(<DesignerModule />, {
      project: project({ devices: [gpuSrv, pduH, mgmtSw] }),
      tab: 'designer',
    });

    try {
      clickButton(view.container.querySelector('.sidebar-head')!, '+ New');
      const nameInput = view.container
        .queryAll((el) => el.tagName === 'LABEL' && el.querySelector('.field-label')?.textContent?.trim() === 'Name')[0]!
        .querySelector('input')!;
      setInputValue(nameInput, 'Compute Rack');
      selectOptionByText(view.container, 'Rack template', (o) => o.textContent.trim() === 'Network Rack 42RU');
      clickButton(view.container, 'Create');

      for (const itemName of [gpuSrv.name, pduH.name, mgmtSw.name]) {
        const item = view.container.queryAll((el) => el.classList.contains('palette-item') && el.textContent.includes(itemName))[0]!;
        act(() => {
          item.dispatch('dblclick', { bubbles: true });
        });
      }

      const inspector = () => view.container.querySelector('.inspector')!;
      clickButton(inspector(), (el) => el.textContent.trim().startsWith('Cables'), 'Cables tab');
      clickButton(inspector(), '+ Cable');

      const openCard = () => view.container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!;
      selectOptionByText(openCard(), 'Cable', (o) => o.value === 'power-c19-c20');
      selectOptionByText(openCard(), 'A device', (o) => o.textContent.startsWith('PDU1 ·'));
      selectOptionByText(openCard(), 'B device', (o) => o.textContent.startsWith('SRV1 ·'));
      selectOptionByText(openCard(), 'Route', (o) => o.value === 'left');
      const qtyInput = openCard().queryAll((el) => el.tagName === 'LABEL' && el.firstChild?.textContent?.trim() === 'Quantity')[0]!.querySelector('input')!;
      setInputValue(qtyInput, '2');

      expect(view.container.textContent).toContain('PDU1 → SRV1 · left · ×2');
      expect(view.container.textContent).not.toContain('problem');

      const getFacePanel = (face: PortFace): FakeElement => {
        const svg = view.container.querySelector('.drawing')!;
        return svg.childNodes
          .filter((n): n is FakeElement => n instanceof Object && 'tagName' in n && (n as FakeElement).tagName.toLowerCase() === 'g')
          .find((g) => g.queryAll((el) => el.tagName.toLowerCase() === 'text' && el.textContent.endsWith(` — ${face}`)).length > 0)!;
      };
      const getPanelHitTitles = (face: PortFace) =>
        getFacePanel(face).queryAll((el) => el.tagName === 'path' && el.getAttribute('stroke') === 'transparent').map((p) => p.textContent);
      const getSelectedPathsOnFace = (face: PortFace) =>
        getFacePanel(face).queryAll((el) => el.tagName === 'path' && el.getAttribute('stroke-width') === '1.75');
      const getSelectionCasingsOnFace = (face: PortFace) =>
        getFacePanel(face).queryAll(
          (el) => el.tagName === 'path' && el.getAttribute('stroke') === 'var(--canvas-selection)' && el.getAttribute('stroke-width') === '3',
        );

      expect(getPanelHitTitles('front')).toEqual([]);
      expect(getSelectedPathsOnFace('front')).toHaveLength(0);
      expect(getPanelHitTitles('rear')).toEqual(['SRV1 ↔ PDU1 · 2 cables · left side\n2× C19-C20 power cord']);
      expect(getSelectedPathsOnFace('rear')).toHaveLength(1);
      expect(getSelectionCasingsOnFace('rear')).toHaveLength(1);

      clickButton(inspector(), '+ Cable');
      selectOptionByText(openCard(), 'Cable', (o) => o.value === 'cat6a');
      selectOptionByText(openCard(), 'A device', (o) => o.textContent.startsWith('SW1 ·'));
      const aPortSel = openCard().queryAll((el) => el.tagName === 'LABEL' && el.firstChild?.textContent?.trim() === 'Port')[0]!.querySelector('select')!;
      setSelectValue(aPortSel, 'copper/1');
      selectOptionByText(openCard(), 'B device', (o) => o.textContent.startsWith('SRV1 ·'));
      selectOptionByText(openCard(), 'Route', (o) => o.value === 'right');

      expect(view.container.textContent).toContain('SW1 copper/1 → SRV1 · right · ×1');
      expect(getPanelHitTitles('front')).toEqual(['SRV1 ↔ SW1 · 1 cable · right side\n1× Cat6A patch']);
      expect(getSelectedPathsOnFace('front')).toHaveLength(1);
      expect(getPanelHitTitles('rear').sort()).toEqual([
        'SRV1 ↔ PDU1 · 2 cables · left side\n2× C19-C20 power cord',
        'SRV1 ↔ SW1 · 1 cable · right side\n1× Cat6A patch',
      ]);
      expect(getFacePanel('rear').queryAll((el) => el.tagName === 'path' && el.getAttribute('stroke-opacity') === '0.12')).toHaveLength(1);

      const exportedBlobs: Blob[] = [];
      const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
        if (obj instanceof Blob) exportedBlobs.push(obj);
        return 'blob:elevation-port-any';
      });
      const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
      try {
        clickButton(view.container, 'Export SVG');
        expect(exportedBlobs).toHaveLength(1);
        const xml = await exportedBlobs[0]!.text();
        expect(xml.match(/SRV1 ↔ PDU1 · 2 cables · left side/g) ?? []).toHaveLength(1);
        expect(xml.match(/SRV1 ↔ SW1 · 1 cable · right side/g) ?? []).toHaveLength(2);
        expect(xml).not.toContain('var(--');
      } finally {
        createUrlSpy.mockRestore();
        revokeUrlSpy.mockRestore();
      }
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });

  it('encloses long unmounted callouts in two-face view and widens single-face viewBox and Export SVG for warnings and callouts', async () => {
    const shelf = device({
      id: 'ps-15kw',
      name: '15kW Power Shelf',
      category: 'power-shelf',
      height: { units: 1 },
      power: { typicalW: 0, maxW: 0, capacityW: 15000 },
    });
    const acPdu = device({
      id: 'pdu-ac',
      name: '2RU 3-Phase PDU',
      category: 'pdu',
      height: { units: 2 },
      power: { typicalW: 0, maxW: 0, capacityW: 34600 },
    });
    const gpuTray = device({
      id: 'gpu-1u',
      name: '1RU Liquid-Cooled GPU Tray',
      category: 'server',
      height: { units: 1 },
      power: { typicalW: 5000, maxW: 7400 },
      psus: { count: 2, inlet: 'Busbar', ratedW: 7400 },
    });
    const longSw = device({
      id: 'sw-busbar',
      name: '48x1G RJ45 + 4x100G QSFP28 Management Switch (Busbar)',
      height: { units: 1 },
      power: { typicalW: 500, maxW: 800 },
      psus: { count: 2, inlet: 'Busbar', ratedW: 800 },
    });

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const view = await renderModule(<DesignerModule />, {
      project: project({ devices: [shelf, acPdu, gpuTray, longSw] }),
      tab: 'designer',
    });

    try {
      clickButton(view.container.querySelector('.sidebar-head')!, '+ New');
      selectOptionByText(view.container, 'Rack template', (o) => o.textContent.trim() === 'Power Rack 48RU');
      clickButton(view.container, 'Create');

      for (const [name, count] of [[shelf.name, 1], [acPdu.name, 1], [gpuTray.name, 4], [longSw.name, 1]] as const) {
        for (let i = 0; i < count; i++) {
          const item = view.container.queryAll((el) => el.classList.contains('palette-item') && el.textContent.includes(name))[0]!;
          act(() => {
            item.dispatch('dblclick', { bubbles: true });
          });
        }
      }

      const inspector = () => view.container.querySelector('.inspector')!;
      clickButton(inspector(), 'Device');
      const bottomInput = inspector()
        .queryAll((el) => el.tagName === 'LABEL' && el.querySelector('.field-label')?.textContent?.trim() === 'Bottom unit')[0]!
        .querySelector('input')!;
      act(() => {
        bottomInput.focus();
      });
      setInputValue(bottomInput, '48');
      act(() => {
        bottomInput.blur();
      });

      selectOptionByText(inspector(), 'Rack template', (o) => o.textContent.trim() === 'Network Rack 42RU');

      const expectedUnmountedLabel = `SW1 · ${longSw.name} — Does not fit (units 48-48 of 42)`;
      const expectedBusbarWarn = '⚠ Max busbar power 29.60 kW exceeds supply capacity 15.00 kW';
      const expectedRatingWarn = '⚠ Max power 29.60 kW exceeds rack rating 17.30 kW';
      const expectedUnmountedHeading = '⚠ Unmounted devices (1) — click to select, move, or remove:';
      const getSvg = () => view.container.querySelector('.canvas-scroll')!.querySelector('svg')!;

      const vb2Face = parseViewBox(getSvg().getAttribute('viewBox'));
      const unmounted2 = getSvg().queryAll((el) => el.tagName === 'g' && el.getAttribute('data-unmounted') === 'true')[0]!;
      expect(unmounted2.queryAll((el) => el.tagName === 'text')[1]!.textContent).toBe(expectedUnmountedLabel);
      const cardW = Number(unmounted2.querySelector('rect')!.getAttribute('width'));
      expect(cardW).toBeGreaterThanOrEqual(estimateElevationTextWidth(expectedUnmountedLabel, 10, 600) + 16);
      expect(cardW).toBeGreaterThan(500);
      expect(cardW).toBeLessThanOrEqual(vb2Face.right - 10);

      const toggleViewFace = (faceLabel: string) => {
        clickButton(view.container, (el) => el.textContent.trim().startsWith('Views '), 'Views menu');
        const row = view.container.querySelector('.dropdown-menu')!.queryAll((el) => el.tagName === 'LABEL' && el.textContent.trim() === faceLabel)[0]!;
        act(() => {
          row.querySelector('input')!.click();
        });
        clickButton(view.container, (el) => el.textContent.trim().startsWith('Views '), 'Close Views menu');
      };

      toggleViewFace('Rear');
      const vb1Front = parseViewBox(getSvg().getAttribute('viewBox'));
      expect(vb1Front.right).toBeGreaterThanOrEqual(cardW + 10);
      expect(vb1Front.right).toBeGreaterThanOrEqual(estimateElevationTextWidth(expectedBusbarWarn, 10, 700) + 10);
      expect(vb1Front.right).toBeGreaterThanOrEqual(estimateElevationTextWidth(expectedUnmountedHeading, 10, 700) + 10);
      expect(Number(getSvg().getAttribute('width'))).toBeCloseTo(vb1Front.width * 1.4, 5);
      const allTexts = getSvg().queryAll((el) => el.tagName === 'text').map((t) => t.textContent);
      expect(allTexts).toContain(expectedRatingWarn);
      expect(allTexts).toContain(expectedBusbarWarn);
      expect(allTexts).toContain(expectedUnmountedLabel);

      const exportedBlobs: Blob[] = [];
      const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
        if (obj instanceof Blob) exportedBlobs.push(obj);
        return 'blob:elevation-single-face';
      });
      const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
      try {
        clickButton(view.container, 'Export SVG');
        const xml = await exportedBlobs[0]!.text();
        const exportedVb = parseViewBox(/<svg\b[^>]*viewBox="([^"]+)"/.exec(xml)?.[1] ?? null);
        expect(exportedVb.width).toBe(vb1Front.width);
        expect(exportedVb.right).toBeGreaterThanOrEqual(cardW + 10);
        expect(xml).toContain(`width="${Math.round(vb1Front.width * 1.4)}"`);
        expect(xml).toContain(expectedBusbarWarn);
        expect(xml).toContain(expectedUnmountedLabel);
        expect(xml).not.toContain('var(--');
      } finally {
        createUrlSpy.mockRestore();
        revokeUrlSpy.mockRestore();
      }

      toggleViewFace('Rear');
      toggleViewFace('Front');
      const vb1Rear = parseViewBox(getSvg().getAttribute('viewBox'));
      expect(vb1Rear.right).toBeGreaterThanOrEqual(54 + estimateElevationTextWidth(expectedBusbarWarn, 10, 700) + 10);
      expect(vb1Rear.right).toBeGreaterThanOrEqual(cardW + 10);

      toggleViewFace('Front');
      toggleViewFace('Rear');
      act(() => {
        const cardGroup = getSvg().queryAll((el) => el.tagName === 'g' && el.getAttribute('data-unmounted') === 'true')[0]!.queryAll((el) => el.tagName === 'g')[0]!;
        cardGroup.dispatch('pointerdown', { bubbles: true, button: 0 });
      });
      clickButton(inspector(), 'Remove device');
      expect(getSvg().queryAll((el) => el.tagName === 'g' && el.getAttribute('data-unmounted') === 'true')).toHaveLength(0);
      const vbWarnOnly = parseViewBox(getSvg().getAttribute('viewBox'));
      expect(vbWarnOnly.width).toBeGreaterThan(320);
      expect(vbWarnOnly.right).toBeGreaterThanOrEqual(estimateElevationTextWidth(expectedBusbarWarn, 10, 700) + 10);
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });

  it('draws a full multi-U drop-target preview across colliding, valid, and top-overhanging slots and commits on release', async () => {
    const srv2u = device({ id: 'srv-2u', name: '2U Server', category: 'server', height: { units: 2 } });
    const cdu4u = device({ id: 'cdu-4u', name: '4U In-Rack CDU', category: 'cdu', height: { units: 4 } });

    const view = await renderModule(<DesignerModule />, {
      project: project({ devices: [srv2u, cdu4u] }),
      tab: 'designer',
    });

    clickButton(view.container.querySelector('.sidebar-head')!, '+ New');
    selectOptionByText(view.container.querySelector('.sidebar')!, 'Rack template', (o) => o.value === 'server-48ru-800');
    clickButton(view.container, 'Create');

    const setBottomUnit = (unit: number) => {
      clickButton(view.container.querySelector('.inspector')!, 'Device');
      const input = view.container
        .queryAll((el) => el.tagName === 'LABEL' && el.closest('.inspector-inner') !== null && el.textContent.startsWith('Bottom unit'))[0]!
        .querySelector('input')!;
      act(() => {
        input.focus();
      });
      setInputValue(input, String(unit));
      act(() => {
        input.blur();
      });
    };

    for (const [name, unit] of [[srv2u.name, 40], [cdu4u.name, 44]] as const) {
      const item = view.container.queryAll((el) => el.classList.contains('palette-item') && el.textContent.includes(name))[0]!;
      act(() => {
        item.dispatch('dblclick', { bubbles: true });
      });
      setBottomUnit(unit);
    }

    const lib = library(view.getState().project);
    const rack = lib.racks.get('server-48ru-800')!;
    const geoFront = rackGeometry({ ...rack, sideElements: rack.sideElements.filter((e) => onFace(e, 'front')) }, 0);
    const bodyCenterX = geoFront.originX + geoFront.railW + geoFront.bodyW / 2;
    const getSvg = () => view.container.querySelector('svg.drawing')!;
    const getPreviewRects = () => view.container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('data-export') === 'skip');
    const cduGroup = view.container.queryAll((el) => el.tagName === 'title' && el.textContent.startsWith('CDU1 —'))[0]!.parentElement!;

    const startPt = elevationPointToClient(getSvg(), bodyCenterX, unitTopY(geoFront, rack, 44) + geoFront.unitPx / 2);
    const hoverU38 = elevationPointToClient(getSvg(), bodyCenterX, unitTopY(geoFront, rack, 38) + geoFront.unitPx / 2);
    const hoverU35 = elevationPointToClient(getSvg(), bodyCenterX, unitTopY(geoFront, rack, 35) + geoFront.unitPx / 2);
    const hoverU46 = elevationPointToClient(getSvg(), bodyCenterX, unitTopY(geoFront, rack, 46) + geoFront.unitPx / 2);

    act(() => {
      cduGroup.dispatch('pointerdown', { bubbles: true, button: 0, pointerId: 1, clientX: startPt.clientX, clientY: startPt.clientY });
      getSvg().dispatch('pointermove', { bubbles: true, buttons: 1, pointerId: 1, clientX: hoverU38.clientX, clientY: hoverU38.clientY });
    });
    expect(getPreviewRects()).toHaveLength(1);
    expect(getPreviewRects()[0]!.getAttribute('y')).toBe(String(unitTopY(geoFront, rack, 41)));
    expect(getPreviewRects()[0]!.getAttribute('height')).toBe(String(4 * geoFront.unitPx));
    expect(getPreviewRects()[0]!.getAttribute('stroke')).toBe('var(--status-danger)');

    act(() => {
      getSvg().dispatch('pointermove', { bubbles: true, buttons: 1, pointerId: 1, clientX: hoverU35.clientX, clientY: hoverU35.clientY });
    });
    expect(getPreviewRects()[0]!.getAttribute('y')).toBe(String(unitTopY(geoFront, rack, 38)));
    expect(getPreviewRects()[0]!.getAttribute('stroke')).toBe('var(--canvas-selection)');

    act(() => {
      getSvg().dispatch('pointermove', { bubbles: true, buttons: 1, pointerId: 1, clientX: hoverU46.clientX, clientY: hoverU46.clientY });
    });
    expect(getPreviewRects()[0]!.getAttribute('y')).toBe(String(unitTopY(geoFront, rack, 49)));
    expect(getPreviewRects()[0]!.getAttribute('stroke')).toBe('var(--status-danger)');

    act(() => {
      getSvg().dispatch('pointermove', { bubbles: true, buttons: 1, pointerId: 1, clientX: hoverU35.clientX, clientY: hoverU35.clientY });
      getSvg().dispatch('pointerup', { bubbles: true, button: 0, pointerId: 1, clientX: hoverU35.clientX, clientY: hoverU35.clientY });
    });
    expect(getPreviewRects()).toHaveLength(0);
    expect(view.getState().project.rackDesigns[0]!.placements.find((p) => p.label === 'CDU1')!.mount).toEqual({
      kind: 'rack',
      position: 35,
      face: 'front',
    });
  });

  it('wires redundant PDU1/PDU2 power cords in Cabling view and renders detoured polylines for opposite-channel PDU2', async () => {
    const srv = device({
      id: 'srv-2u-pdu',
      name: '2U Server',
      category: 'server',
      height: { units: 2 },
      psus: { count: 2, inlet: 'C14', ratedW: 1200 },
      ports: [portGroup({ id: 'qsfp28', formFactor: 'QSFP28', count: 2, speedGbps: 100, lanes: 4, face: 'rear' })],
    });
    const pdu = device({
      id: 'pdu-1ph-ui',
      name: '0U Single-Phase PDU 9kW 240V',
      category: 'pdu',
      height: { units: 0 },
      ports: [
        portGroup({ id: 'bank-a-c13', role: 'outlet', formFactor: 'C13', count: 12, bank: 'A', phase: 'L1', breakerA: 20 }),
      ],
    });
    const view = await renderModule(<DesignerModule />, {
      project: project({ devices: [srv, pdu] }),
      tab: 'designer',
    });

    clickButton(view.container.querySelector('.sidebar-head')!, '+ New');
    selectOptionByText(view.container.querySelector('.sidebar')!, 'Rack template', (o) =>
      o.textContent.includes('MGX Rack 48RU (PDU+SidePods)'),
    );
    clickButton(view.container, 'Create');

    for (let i = 0; i < 3; i++) {
      act(() => {
        view.container
          .queryAll((el) => el.classList.contains('palette-item') && el.textContent.includes(srv.name))[0]!
          .dispatch('dblclick', { bubbles: true });
      });
    }
    for (let i = 0; i < 2; i++) {
      act(() => {
        view.container
          .queryAll((el) => el.classList.contains('palette-item') && el.textContent.includes(pdu.name))[0]!
          .dispatch('dblclick', { bubbles: true });
      });
    }

    clickButton(view.container.querySelector('.canvas-toolbar')!, 'Cabling');
    const routeSelect = view.container.queryAll(
      (el) => el.tagName === 'SELECT' && el.closest('.cabling-bar') !== null && el.options.some((o) => o.value === 'left'),
    )[0]!;
    setSelectValue(routeSelect, 'left');

    const d0 = view.getState().project.rackDesigns[0]!;
    const byLabel = new Map(d0.placements.map((p) => [p.label, p.id]));
    const clickLeg = (label: string, portRef: string) => {
      const key = `${byLabel.get(label)!}|${portRef}|`;
      const rect = view.container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('data-k') === key)[0]!;
      expect(rect, key).toBeDefined();
      act(() => {
        rect.dispatch('pointerdown', { bubbles: true, button: 0 });
        view.doc.defaultView.dispatch('pointerup', { bubbles: true });
      });
    };

    clickLeg('PDU1', 'bank-a-c13/1');
    clickLeg('PDU1', 'bank-a-c13/3');
    clickLeg('PDU1', 'bank-a-c13/5');
    clickLeg('SRV3', 'psu/1');
    clickLeg('SRV2', 'psu/1');
    clickLeg('SRV1', 'psu/1');
    clickButton(view.container, 'Assign 3 cables');

    clickLeg('PDU2', 'bank-a-c13/1');
    clickLeg('PDU2', 'bank-a-c13/3');
    clickLeg('PDU2', 'bank-a-c13/5');
    clickLeg('SRV3', 'psu/2');
    clickLeg('SRV2', 'psu/2');
    clickLeg('SRV1', 'psu/2');
    clickButton(view.container, 'Assign 3 cables');

    act(() => {
      view.doc.defaultView.dispatch('keydown', { key: 'Escape', bubbles: true });
    });

    const liveDesign = view.getState().project.rackDesigns[0]!;
    expect(liveDesign.cables).toHaveLength(6);
    const pdu2Id = byLabel.get('PDU2')!;
    const pdu2RunIds = liveDesign.cables
      .filter((c) => [...c.from, ...c.to].some((e) => e.placementId === pdu2Id))
      .map((c) => c.id);
    expect(pdu2RunIds).toHaveLength(3);

    const polylines = view.container.queryAll((el) => el.tagName === 'polyline' && el.hasAttribute('data-run'));
    expect(polylines).toHaveLength(6);
    for (const id of pdu2RunIds) {
      const poly = polylines.find((el) => el.getAttribute('data-run') === id)!;
      const pts = (poly.getAttribute('points') ?? '')
        .trim()
        .split(/\s+/)
        .map((pair) => pair.split(',').map(Number) as [number, number]);
      expect(pts).toHaveLength(8);
    }
  });

  it('keeps single-face side devices and cables visible and interactive across Views toggles in Cabling view', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const rearOob = device({
        id: 'acme-rear-oob-ui',
        category: 'sidepod-patch-panel',
        height: { units: 2 },
        ports: [portGroup({ id: 'mpo', label: 'RJ45', formFactor: 'RJ45', count: 4, speedGbps: 0, lanes: 1 })],
      });
      const passThrough = device({
        id: 'acme-pt-ui',
        category: 'sidepod-patch-panel',
        height: { units: 2 },
        ports: [
          portGroup({
            id: 'mpo',
            label: 'MPO',
            formFactor: 'MPO-12',
            count: 4,
            speedGbps: 0,
            lanes: 12,
            cableGender: 'female',
            passThrough: { rearId: 'mpo-r', rearLabel: 'MPO (rear)', rearCableGender: 'female' },
          }),
        ],
      });
      const srv = device({
        id: 'srv-sf-ui',
        category: 'server',
        height: { units: 2 },
        psus: { count: 2, inlet: 'C14', ratedW: 1200 },
        ports: [
          portGroup({ id: 'qsfp28', formFactor: 'QSFP28', count: 2, speedGbps: 100, lanes: 4, face: 'front' }),
          portGroup({ id: 'lom', role: 'mgmt', formFactor: 'RJ45', count: 2, speedGbps: 1, lanes: 1, face: 'front' }),
        ],
        breakoutProfiles: [
          { id: 'default', name: 'Default', groupDefaults: { qsfp28: { opticId: 'qsfp28-100g-psm4' } }, overrides: {} },
        ],
      });
      const pdu = device({
        id: 'pdu-sf-ui',
        category: 'pdu',
        height: { units: 0 },
        ports: [
          portGroup({ id: 'bank-a-c13', role: 'outlet', formFactor: 'C13', count: 12, bank: 'A', phase: 'L1', breakerA: 20 }),
        ],
      });
      const rack = rackFrame({
        id: 'rk-sf-ui',
        units: 48,
        sideElements: [
          { id: 'pdu-bay-l', name: 'PDU bay L', side: 'left', widthMm: 100, depthMm: 1200, slots: [{ position: 1, units: 48 }], weightKg: 5, accepts: ['pdu'], faces: 'front', inside: true },
          { id: 'sidepod-l', name: 'Sidepod L', side: 'left', widthMm: 300, depthMm: 1200, slots: [{ position: 47, units: 2 }], weightKg: 40, faces: 'rear' },
          { id: 'sidepod-r', name: 'Sidepod R', side: 'right', widthMm: 300, depthMm: 1200, slots: [{ position: 47, units: 2 }], weightKg: 40, faces: 'front' },
        ],
      });
      const design = rackDesign({
        id: 'single-face-ui',
        templateId: rack.id,
        placements: [
          newPlacement('pdu1', pdu.id, 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
          newPlacement('spp1', rearOob.id, 'SPP1', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
          newPlacement('spp2', passThrough.id, 'SPP2', { kind: 'side', elementId: 'sidepod-r', slot: 1 }),
          newPlacement('srv1', srv.id, 'SRV1', { kind: 'rack', position: 47, face: 'front' }),
          newPlacement('srv2', srv.id, 'SRV2', { kind: 'rack', position: 45, face: 'rear' }),
        ],
      });

      const view = await renderModule(<DesignerModule />, {
        project: project({ devices: [srv, pdu, rearOob, passThrough], racks: [rack], rackDesigns: [design] }),
        tab: 'designer',
        selected: { designer: design.id },
      });

      clickButton(view.container.querySelector('.canvas-toolbar')!, 'Cabling');

      const clickLeg = (key: string) => {
        const rect = view.container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('data-k') === key)[0];
        expect(rect, `Expected connector rect ${key}`).toBeDefined();
        act(() => {
          rect!.dispatch('pointerdown', { bubbles: true, button: 0 });
          view.doc.defaultView.dispatch('pointerup', { bubbles: true });
        });
      };

      const assignRun = (keyA: string, keyB: string, routeVal: 'left' | 'right') => {
        const routeSel = view.container.queryAll(
          (el) => el.tagName === 'SELECT' && el.closest('.cabling-bar') !== null && el.options.some((o) => o.value === 'left'),
        )[0]!;
        setSelectValue(routeSel, routeVal);
        clickLeg(keyA);
        clickLeg(keyB);
        clickButton(view.container, 'Assign 1 cable');
      };

      assignRun('pdu1|bank-a-c13/1|', 'srv2|psu/1|', 'left');
      assignRun('spp1|mpo/1|', 'srv2|lom/1|', 'left');
      assignRun('spp2|mpo-r/1|1', 'srv1|qsfp28/1|1', 'right');

      act(() => {
        view.doc.defaultView.dispatch('keydown', { key: 'Escape', bubbles: true });
      });

      const basePolylines = () =>
        view.container.queryAll((el) => el.tagName === 'polyline' && el.hasAttribute('data-run'));
      expect(basePolylines()).toHaveLength(3);

      const toggleViewFace = (faceLabel: 'Front' | 'Rear') => {
        const viewsBtn = view.container.queryAll(
          (el) => el.tagName === 'BUTTON' && el.textContent.trim().startsWith('Views '),
        )[0]!;
        click(viewsBtn);
        const menu = view.container.querySelector('.dropdown-menu')!;
        const lbl = menu.queryAll((el) => el.tagName === 'LABEL' && el.textContent.trim() === faceLabel)[0]!;
        click(lbl.querySelector('input')!);
        click(viewsBtn);
      };

      toggleViewFace('Rear');
      expect(basePolylines()).toHaveLength(2);
      expect(view.container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('data-k') === 'pdu1|bank-a-c13/1|')).toHaveLength(1);
      expect(view.container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('data-k') === 'spp2|mpo-r/1|1')).toHaveLength(1);
      expect(view.container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('data-k') === 'spp1|mpo/1|')).toHaveLength(0);

      toggleViewFace('Rear');
      toggleViewFace('Front');
      expect(basePolylines()).toHaveLength(1);
      expect(view.container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('data-k') === 'spp1|mpo/1|')).toHaveLength(1);
      expect(view.container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('data-k') === 'pdu1|bank-a-c13/1|')).toHaveLength(0);
      expect(view.container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('data-k') === 'spp2|mpo-r/1|1')).toHaveLength(0);

      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });
});

describe('DesignerModule Cabling view and Cables selection shortcuts', () => {
  const osfpSwitch = device({
    id: 'sw-osfp',
    name: 'OSFP 800G Switch',
    category: 'switch',
    ports: [portGroup({ id: 'osfp', label: 'OSFP', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8, heatSink: 'IHS' })],
  });

  const getButtonByAriaLabel = (container: FakeElement, label: string): FakeElement => {
    const btn = container.queryAll((el) => el.tagName === 'BUTTON' && el.getAttribute('aria-label') === label)[0];
    expect(btn, `expected button aria-label="${label}"`).toBeDefined();
    return btn!;
  };

  const getToolbarButton = (container: FakeElement, text: string): FakeElement => {
    const btn = container.queryAll(
      (el) => el.tagName === 'BUTTON' && el.closest('.canvas-toolbar') !== null && el.textContent.trim() === text,
    )[0];
    expect(btn, `expected toolbar button "${text}"`).toBeDefined();
    return btn!;
  };

  const createDesignWithTwoSwitches = async (container: FakeElement, name: string, inCablingView = false) => {
    clickButton(container, (el) => el.closest('.sidebar-head') !== null && el.textContent.trim() === '+ New');
    const nameInput = container.queryAll(
      (el) => el.tagName === 'INPUT' && el.closest('.sidebar') !== null && el.value === 'New rack design',
    )[0]!;
    setInputValue(nameInput, name);
    clickButton(container, 'Create');
    if (inCablingView) click(getToolbarButton(container, 'Cabling'));
    for (let i = 0; i < 2; i++) {
      const paletteSwitch = container.queryAll(
        (el) => el.classList.contains('palette-item') && el.textContent.includes(osfpSwitch.name),
      )[0]!;
      expect(paletteSwitch).toBeDefined();
      act(() => {
        paletteSwitch.dispatch('dblclick', { bubbles: true });
      });
    }
  };

  const portRect = (container: FakeElement, placementId: string, portRef: string): FakeElement => {
    const el = container.queryAll(
      (n) => n.tagName === 'rect' && (n.getAttribute('data-k') ?? '').startsWith(`${placementId}|${portRef}|`),
    )[0];
    expect(el, `expected port rect ${placementId}|${portRef}`).toBeDefined();
    return el!;
  };

  it('disables device Duplicate/Delete in Cabling view, clears device selection on Cables pick, and deletes only the selected cable run', async () => {
    const view = await renderModule(<DesignerModule />, {
      project: project({ devices: [osfpSwitch] }),
      tab: 'designer',
    });
    const { doc, container, getState } = view;
    const win = doc.defaultView;

    await createDesignWithTwoSwitches(container, 'Core Switch Rack');
    expect(getState().project.rackDesigns[0]!.placements.map((p) => p.label)).toEqual(['SW1', 'SW2']);
    expect(getButtonByAriaLabel(container, 'Duplicate device').disabled).toBe(false);
    expect(getButtonByAriaLabel(container, 'Duplicate device').getAttribute('title')).toBe('Duplicate SW2 (Ctrl+D)');
    expect(getButtonByAriaLabel(container, 'Delete device').disabled).toBe(false);
    expect(getButtonByAriaLabel(container, 'Delete device').getAttribute('title')).toBe('Delete SW2 (Del)');

    click(getToolbarButton(container, 'Cabling'));
    const cablingBg = container.queryAll(
      (el) => el.tagName === 'rect' && el.closest('svg.drawing') !== null && !el.getAttribute('data-k'),
    )[0]!;
    act(() => {
      cablingBg.dispatch('pointerdown', { bubbles: true, button: 0 });
      win.dispatch('keydown', { key: 'Escape' });
    });

    expect(getButtonByAriaLabel(container, 'Duplicate device').disabled).toBe(true);
    expect(getButtonByAriaLabel(container, 'Duplicate device').getAttribute('title')).not.toContain('SW2');
    expect(getButtonByAriaLabel(container, 'Delete device').disabled).toBe(true);
    expect(getButtonByAriaLabel(container, 'Delete device').getAttribute('title')).not.toContain('SW2');

    act(() => {
      win.dispatch('keydown', { key: 'd', ctrlKey: true });
      win.dispatch('keydown', { key: 'd', metaKey: true });
      win.dispatch('keydown', { key: 'Delete' });
      win.dispatch('keydown', { key: 'Backspace' });
    });
    expect(getState().project.rackDesigns[0]!.placements.map((p) => p.label)).toEqual(['SW1', 'SW2']);

    const [sw1, sw2] = getState().project.rackDesigns[0]!.placements;
    act(() => {
      portRect(container, sw1!.id, 'osfp/1').dispatch('pointerdown', { bubbles: true, button: 0 });
      win.dispatch('pointerup', { bubbles: true });
    });
    act(() => {
      portRect(container, sw2!.id, 'osfp/1').dispatch('pointerdown', { bubbles: true, button: 0 });
      win.dispatch('pointerup', { bubbles: true });
    });
    clickButton(container, 'Assign 1 cable');
    expect(getState().project.rackDesigns[0]!.cables).toHaveLength(1);

    click(getToolbarButton(container, 'Elevation'));
    const selectSw2 = () => {
      const gEl = container.queryAll((el) => el.tagName === 'title' && el.textContent.startsWith('SW2 —'))[0]!
        .parentNode as FakeElement;
      act(() => {
        gEl.dispatch('pointerdown', { bubbles: true, button: 0 });
        gEl.closest('svg.drawing')!.dispatch('pointerup', { bubbles: true, button: 0 });
      });
    };
    selectSw2();
    expect(getButtonByAriaLabel(container, 'Delete device').disabled).toBe(false);
    expect(getButtonByAriaLabel(container, 'Delete device').getAttribute('title')).toBe('Delete SW2 (Del)');

    clickButton(container, 'Cables (1)');
    const cableDetails = container.queryAll((el) => el.tagName === 'DETAILS')[0]!;
    expect(cableDetails.open).toBe(false);
    const summaryEl = cableDetails.querySelector('summary')!;
    expect(summaryEl.textContent).toContain('SW1 osfp/1 → SW2 osfp/1');

    act(() => {
      summaryEl.focus();
      cableDetails.open = true;
      cableDetails.dispatch('toggle', { bubbles: false });
    });
    expect(cableDetails.open).toBe(true);
    expect(getButtonByAriaLabel(container, 'Duplicate device').disabled).toBe(true);
    expect(getButtonByAriaLabel(container, 'Delete device').disabled).toBe(true);

    const designNameInput = container.queryAll(
      (el) => el.tagName === 'INPUT' && el.closest('.inspector-inner') !== null && el.value === 'Core Switch Rack',
    )[0]!;
    act(() => {
      designNameInput.focus();
      designNameInput.dispatch('keydown', { key: 'Backspace', bubbles: true });
      designNameInput.dispatch('keydown', { key: 'Delete', bubbles: true });
      win.dispatch('keydown', { key: 'Delete' });
      designNameInput.blur();
    });
    expect(getState().project.rackDesigns[0]!.cables).toHaveLength(1);

    act(() => {
      summaryEl.focus();
      summaryEl.dispatch('keydown', { key: 'Delete', bubbles: true });
    });
    expect(getState().project.rackDesigns[0]!.cables).toHaveLength(0);
    expect(getState().project.rackDesigns[0]!.placements.map((p) => p.label)).toEqual(['SW1', 'SW2']);

    act(() => {
      win.dispatch('keydown', { key: 'Delete' });
    });
    expect(getState().project.rackDesigns[0]!.placements.map((p) => p.label)).toEqual(['SW1', 'SW2']);

    act(() => {
      doc.body.focus();
    });
    selectSw2();
    clickButton(container, '+ Cable');
    expect(getState().project.rackDesigns[0]!.cables[0]!.from[0]?.placementId).toBe(sw2!.id);
    expect(getButtonByAriaLabel(container, 'Delete device').disabled).toBe(true);

    act(() => {
      win.dispatch('keydown', { key: 'Backspace' });
    });
    expect(getState().project.rackDesigns[0]!.cables).toHaveLength(0);
    expect(getState().project.rackDesigns[0]!.placements.map((p) => p.label)).toEqual(['SW1', 'SW2']);

    selectSw2();
    act(() => {
      win.dispatch('keydown', { key: 'd', ctrlKey: true });
    });
    expect(getState().project.rackDesigns[0]!.placements.map((p) => p.label)).toEqual(['SW1', 'SW2', 'SW3']);
    expect(getButtonByAriaLabel(container, 'Delete device').getAttribute('title')).toBe('Delete SW3 (Del)');

    act(() => {
      win.dispatch('keydown', { key: 'Delete' });
    });
    expect(getState().project.rackDesigns[0]!.placements.map((p) => p.label)).toEqual(['SW1', 'SW2']);

    click(getToolbarButton(container, 'Cabling'));
    clickButton(container, (el) => el.textContent.trim().startsWith('Devices '));
    const swCheckbox = container.queryAll((el) => el.tagName === 'INPUT' && el.type === 'checkbox')[0]!;
    act(() => {
      swCheckbox.checked = false;
      swCheckbox.dispatch('click', { bubbles: true });
      swCheckbox.dispatch('change', { bubbles: true });
    });
    expect(
      container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim().startsWith('Devices '))[0]!.textContent,
    ).toContain('1/2');
    clickButton(
      container,
      (el) => el.closest('.sidebar-head') !== null && el.getAttribute('aria-label') === 'Delete',
    );
    expect(getState().project.rackDesigns).toHaveLength(0);
  });

  it('deletes a highlighted cable run in Cabling view on Delete, keeps palette adds inert, and resets selection on design duplicate', async () => {
    const view = await renderModule(<DesignerModule />, {
      project: project({ devices: [osfpSwitch] }),
      tab: 'designer',
    });
    const { doc, container, getState } = view;
    const win = doc.defaultView;

    await createDesignWithTwoSwitches(container, 'Leaf Rack', true);
    expect(getState().project.rackDesigns[0]!.placements.map((p) => p.label)).toEqual(['SW1', 'SW2']);
    expect(getButtonByAriaLabel(container, 'Duplicate device').disabled).toBe(true);
    expect(getButtonByAriaLabel(container, 'Delete device').disabled).toBe(true);

    const [sw1, sw2] = getState().project.rackDesigns[0]!.placements;
    for (const portIdx of [1, 2]) {
      act(() => {
        portRect(container, sw1!.id, `osfp/${portIdx}`).dispatch('pointerdown', { bubbles: true, button: 0 });
        win.dispatch('pointerup', { bubbles: true });
      });
      act(() => {
        portRect(container, sw2!.id, `osfp/${portIdx}`).dispatch('pointerdown', { bubbles: true, button: 0 });
        win.dispatch('pointerup', { bubbles: true });
      });
      clickButton(container, 'Assign 1 cable');
    }
    expect(getState().project.rackDesigns[0]!.cables).toHaveLength(2);

    const [firstRun, secondRun] = getState().project.rackDesigns[0]!.cables;
    const firstRunLine = container.queryAll(
      (el) => el.tagName === 'polyline' && el.getAttribute('data-run') === firstRun!.id,
    )[0]!;
    act(() => {
      firstRunLine.dispatch('pointerdown', { bubbles: true, button: 0 });
    });
    act(() => {
      win.dispatch('keydown', { key: 'Delete' });
    });
    expect(getState().project.rackDesigns[0]!.cables.map((c) => c.id)).toEqual([secondRun!.id]);
    expect(getState().project.rackDesigns[0]!.placements.map((p) => p.label)).toEqual(['SW1', 'SW2']);

    click(getToolbarButton(container, 'Elevation'));
    const sw1Group = container.queryAll((el) => el.tagName === 'title' && el.textContent.startsWith('SW1 —'))[0]!
      .parentNode as FakeElement;
    act(() => {
      sw1Group.dispatch('pointerdown', { bubbles: true, button: 0 });
      sw1Group.closest('svg.drawing')!.dispatch('pointerup', { bubbles: true, button: 0 });
    });
    expect(getButtonByAriaLabel(container, 'Delete device').getAttribute('title')).toBe('Delete SW1 (Del)');

    clickButton(
      container,
      (el) => el.closest('.sidebar-head') !== null && el.getAttribute('aria-label') === 'Duplicate',
    );
    expect(getState().project.rackDesigns).toHaveLength(2);
    expect(getButtonByAriaLabel(container, 'Duplicate device').disabled).toBe(true);
    expect(getButtonByAriaLabel(container, 'Delete device').disabled).toBe(true);
  });

  it('clears the active cable-run highlight, focus veil, and open Cables card when selecting free ports in Cabling view', async () => {
    const view = await renderModule(<DesignerModule />, {
      project: project({ devices: [osfpSwitch] }),
      tab: 'designer',
    });
    const { doc, container, getState } = view;
    const win = doc.defaultView;

    const focusVeils = () =>
      container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('fill-opacity') === '0.6');
    const highlightedPolylines = () =>
      container.queryAll((el) => el.tagName === 'polyline' && el.getAttribute('stroke-width') === '3.5');
    const openCableCards = () => container.queryAll((el) => el.tagName === 'DETAILS' && el.open);
    const barText = () => container.queryAll((el) => el.classList.contains('cabling-bar'))[0]?.textContent ?? '';

    await createDesignWithTwoSwitches(container, 'Leaf Rack');
    click(getToolbarButton(container, 'Cabling'));
    const [sw1, sw2] = getState().project.rackDesigns[0]!.placements;

    act(() => {
      portRect(container, sw1!.id, 'osfp/1').dispatch('pointerdown', { bubbles: true, button: 0 });
      win.dispatch('pointerup', { bubbles: true });
    });
    act(() => {
      portRect(container, sw2!.id, 'osfp/1').dispatch('pointerdown', { bubbles: true, button: 0 });
      win.dispatch('pointerup', { bubbles: true });
    });

    const cableSelect = container.queryAll(
      (el) => el.tagName === 'SELECT' && el.closest('.cabling-bar') !== null,
    )[0]!;
    const dacOpt = cableSelect.options.find((o) => o.textContent.includes('800G OSFP DAC'))!;
    expect(dacOpt).toBeDefined();
    setSelectValue(cableSelect, dacOpt.value);
    clickButton(container, 'Assign 1 cable');

    expect(getState().project.rackDesigns[0]!.cables).toHaveLength(1);
    expect(focusVeils()).toHaveLength(1);
    expect(highlightedPolylines()).toHaveLength(1);
    expect(openCableCards()).toHaveLength(1);

    act(() => {
      portRect(container, sw1!.id, 'osfp/2').dispatch('pointerdown', { bubbles: true, button: 0 });
      win.dispatch('pointerup', { bubbles: true });
    });
    expect(focusVeils()).toHaveLength(0);
    expect(highlightedPolylines()).toHaveLength(0);
    expect(openCableCards()).toHaveLength(0);

    act(() => {
      portRect(container, sw2!.id, 'osfp/2').dispatch('pointerdown', { bubbles: true, button: 0 });
      win.dispatch('pointerup', { bubbles: true });
    });
    expect(barText()).toContain('A 1 · B 1');
    expect(focusVeils()).toHaveLength(0);
    expect(highlightedPolylines()).toHaveLength(0);
    expect(openCableCards()).toHaveLength(0);

    act(() => {
      win.dispatch('keydown', { key: 'Delete' });
    });
    expect(getState().project.rackDesigns[0]!.cables).toHaveLength(1);

    clickButton(container, 'Clear');
    const runId = getState().project.rackDesigns[0]!.cables[0]!.id;
    const runLine = container.queryAll(
      (el) => el.tagName === 'polyline' && el.getAttribute('data-run') === runId,
    )[0]!;
    act(() => {
      runLine.dispatch('pointerdown', { bubbles: true, button: 0 });
    });
    expect(focusVeils()).toHaveLength(1);
    expect(highlightedPolylines()).toHaveLength(1);
    expect(openCableCards()).toHaveLength(1);

    act(() => {
      portRect(container, sw1!.id, 'osfp/3').dispatch('pointerdown', { bubbles: true, button: 0 });
      win.dispatch('pointerup', { bubbles: true });
    });
    expect(focusVeils()).toHaveLength(0);
    expect(highlightedPolylines()).toHaveLength(0);
    expect(openCableCards()).toHaveLength(0);

    clickButton(container, 'Clear');
    const detailsEl = container.queryAll((el) => el.tagName === 'DETAILS')[0]!;
    act(() => {
      detailsEl.open = true;
      detailsEl.dispatch('toggle', { bubbles: false });
    });
    expect(focusVeils()).toHaveLength(1);
    expect(openCableCards()).toHaveLength(1);

    act(() => {
      portRect(container, sw1!.id, 'osfp/3').dispatch('pointerdown', { bubbles: true, button: 0 });
      win.dispatch('pointerup', { bubbles: true });
    });
    expect(focusVeils()).toHaveLength(0);
    expect(openCableCards()).toHaveLength(0);

    act(() => {
      portRect(container, sw1!.id, 'osfp/1').dispatch('pointerdown', { bubbles: true, button: 0 });
      win.dispatch('pointerup', { bubbles: true });
    });
    expect(focusVeils()).toHaveLength(1);
    expect(openCableCards()).toHaveLength(1);
    expect(barText()).toContain('SW1 osfp/1 is already connected');

    act(() => {
      portRect(container, sw1!.id, 'osfp/3').dispatch('pointerdown', { bubbles: true, button: 0 });
      portRect(container, sw1!.id, 'osfp/1').dispatch('pointerover', { bubbles: true });
      win.dispatch('pointerup', { bubbles: true });
    });
    expect(focusVeils()).toHaveLength(0);
    expect(highlightedPolylines()).toHaveLength(0);
    expect(openCableCards()).toHaveLength(0);

    act(() => {
      portRect(container, sw1!.id, 'osfp/1').dispatch('pointerdown', { bubbles: true, button: 0 });
      win.dispatch('pointerup', { bubbles: true });
    });
    expect(focusVeils()).toHaveLength(1);
    expect(openCableCards()).toHaveLength(1);
    clickButton(container, 'Clear');
    expect(focusVeils()).toHaveLength(0);
    expect(highlightedPolylines()).toHaveLength(0);
    expect(openCableCards()).toHaveLength(0);
  });
});

describe('DesignerModule Bottom unit deferred commit', () => {
  it('holds typed Bottom unit drafts until commit so rejected or out-of-range numbers leave the device at its original unit', async () => {
    const sw2u = device({ id: 'sw-2u', name: '2U Switch', category: 'switch', height: { units: 2 } });
    const frame = rackFrame({ id: 'rk-48', units: 48 });
    const design = rackDesign({
      id: 'leaf-rack',
      name: 'Leaf Rack',
      abbr: 'T0',
      templateId: frame.id,
      placements: [
        newPlacement('p-t03', sw2u.id, 'T0-3', { kind: 'rack', position: 12, face: 'front' }),
        newPlacement('p-t08', sw2u.id, 'T0-8', { kind: 'rack', position: 36, face: 'front' }),
      ],
    });

    const view = await renderModule(<DesignerModule />, {
      project: project({ devices: [sw2u], racks: [frame], rackDesigns: [design] }),
      tab: 'designer',
      selected: { designer: design.id },
    });

    const t08Title = view.container.queryAll((el) => el.tagName === 'title' && el.textContent.startsWith('T0-8 —'))[0]!;
    act(() => {
      view.doc.browserPointerClickSequence(t08Title.parentElement!);
    });
    clickButton(view.container.querySelector('.inspector')!, 'Device');

    const bottomInput = view.container
      .queryAll((el) => el.tagName === 'LABEL' && el.querySelector('.field-label')?.textContent?.trim() === 'Bottom unit')[0]!
      .querySelector('input')!;
    const t08Pos = () => {
      const m = view.getState().project.rackDesigns[0]!.placements.find((p) => p.id === 'p-t08')!.mount;
      return m.kind === 'rack' ? m.position : -1;
    };
    const toolbarMsg = () => view.container.querySelector('.toolbar-msg')?.textContent?.trim();

    expect(bottomInput.value).toBe('36');
    expect(t08Pos()).toBe(36);
    expect(view.getState().past).toHaveLength(0);

    act(() => bottomInput.focus());
    setInputValue(bottomInput, '');
    setInputValue(bottomInput, '1');
    expect(t08Pos()).toBe(36);
    expect(toolbarMsg()).toBeUndefined();
    expect(view.getState().past).toHaveLength(0);

    setInputValue(bottomInput, '13');
    expect(t08Pos()).toBe(36);
    act(() => bottomInput.blur());
    expect(t08Pos()).toBe(36);
    expect(bottomInput.value).toBe('36');
    expect(toolbarMsg()).toBe('Overlaps T0-3');
    expect(view.getState().past).toHaveLength(0);

    act(() => bottomInput.focus());
    setInputValue(bottomInput, '');
    setInputValue(bottomInput, '6');
    expect(t08Pos()).toBe(36);
    setInputValue(bottomInput, '60');
    act(() => {
      bottomInput.dispatch('keydown', { key: 'Enter', bubbles: true });
    });
    expect(t08Pos()).toBe(36);
    expect(bottomInput.value).toBe('36');
    expect(toolbarMsg()).toBe('Does not fit (units 60-61 of 48)');
    expect(view.getState().past).toHaveLength(0);
    act(() => bottomInput.blur());

    act(() => bottomInput.focus());
    setInputValue(bottomInput, '0');
    act(() => bottomInput.blur());
    expect(t08Pos()).toBe(36);
    expect(bottomInput.value).toBe('36');
    expect(view.getState().past).toHaveLength(0);

    act(() => bottomInput.focus());
    setInputValue(bottomInput, '1');
    act(() => {
      bottomInput.dispatch('keydown', { key: 'Escape', bubbles: true });
      bottomInput.blur();
    });
    expect(t08Pos()).toBe(36);
    expect(bottomInput.value).toBe('36');
    expect(view.getState().past).toHaveLength(0);

    act(() => bottomInput.focus());
    setInputValue(bottomInput, '');
    setInputValue(bottomInput, '2');
    expect(t08Pos()).toBe(36);
    setInputValue(bottomInput, '20');
    act(() => bottomInput.blur());
    expect(t08Pos()).toBe(20);
    expect(bottomInput.value).toBe('20');
    expect(toolbarMsg()).toBeUndefined();
    expect(view.getState().past).toHaveLength(1);
  });
});

describe('DesignerModule Cabling view toolbar docking', () => {
  it('docks the Cabling view action bar and help line outside .canvas-scroll and .canvas-zoom so wide drawings cannot clip them', async () => {
    const sw = device({
      id: 'sw-800g',
      name: '64x800G Switch',
      category: 'switch',
      height: { units: 2 },
      ports: [portGroup({ id: 'p', label: 'Ports', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const rack = rackFrame({ id: 'rk-48', units: 48 });
    const d = rackDesign({
      id: 'd-dock',
      name: 'Spine Rack',
      templateId: rack.id,
      placements: [newPlacement('p-sw', sw.id, 'T1-1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const view = await renderModule(<DesignerModule />, {
      project: project({ devices: [sw], racks: [rack], rackDesigns: [d] }),
      tab: 'designer',
      selected: { designer: d.id },
    });

    const cablingBtn = view.container.queryAll(
      (el) => el.tagName === 'BUTTON' && el.closest('.canvas-toolbar') !== null && el.textContent.trim() === 'Cabling',
    )[0]!;
    click(cablingBtn);

    const frame = view.container.querySelector('.canvas-frame')!;
    const scroll = frame.querySelector('.canvas-scroll')!;
    const bar = frame.querySelector('.cabling-bar');
    const help = frame.queryAll((el) => el.tagName === 'P' && el.textContent.includes('Press on a connector'))[0];
    const svg = scroll.querySelector('svg');

    expect(Boolean(bar)).toBe(true);
    expect(Boolean(help)).toBe(true);
    expect(Boolean(svg)).toBe(true);
    expect(bar!.closest('.canvas-scroll') === null, 'expected .cabling-bar outside .canvas-scroll').toBe(true);
    expect(bar!.closest('.canvas-zoom') === null, 'expected .cabling-bar outside .canvas-zoom').toBe(true);
    expect(help!.closest('.canvas-scroll') === null, 'expected cabling help outside .canvas-scroll').toBe(true);
    expect(help!.closest('.canvas-zoom') === null, 'expected cabling help outside .canvas-zoom').toBe(true);
    expect(bar!.queryAll((el) => el.tagName === 'BUTTON').map((b) => b.textContent.trim())).toEqual([
      'Assign',
      'Mark cross-rack',
      'Clear',
    ]);

    const elevationBtn = view.container.queryAll(
      (el) => el.tagName === 'BUTTON' && el.closest('.canvas-toolbar') !== null && el.textContent.trim() === 'Elevation',
    )[0]!;
    click(elevationBtn);
    expect(frame.querySelector('.cabling-bar') === null).toBe(true);
  });
});
