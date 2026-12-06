import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { buildRackBom } from '../../domain/bom/rack-bom';
import { buildRackBomTree } from '../../domain/bom/rack-bom-tree';
import { computeRackMetrics } from '../../domain/design/metrics';
import { expandPlacements, newPlacement, nextLabel } from '../../domain/design/placement';
import { placedDevice } from '../../domain/design/sizing';
import { onFace } from '../../domain/rack/side-elements';
import { bodyX, rackGeometry, sideBox, sideSlotRect, unitTopY } from '../../drawing/rack-geometry';
import { device, library, portGroup, project, rackDesign } from '../../test/builders';
import { FakeElement } from '../../test/dom';
import { click, clickButton, renderModule } from '../../test/ui';
import { DesignerModule } from './designer-module';
import { placementRect } from './placed-device';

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
