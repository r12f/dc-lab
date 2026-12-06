import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SHIPPED_CATALOG, emptyProjectWithTestDevices, CATALOG_DEVICE_FIXTURES } from './catalog-fixture';
import { FakeElement, installFakeDom, restoreFakeDomGlobals } from './layout-pointer-test-dom';
import { Library } from '../library/library';
import { normalizeProject } from '../project/serializer';
import { canBeRepeatable, isRepeatable, normalizeDeviceForCategory } from '../device/categories';
import type { DeviceDefinition } from '../device/types';
import { newDesign } from '../design/factory';
import { duplicatePlacement, expandPlacements, newPlacement, nextLabel, recoveryMount } from '../design/placement';
import { placedDevice, repeatCount, sizedDevice } from '../design/sizing';
import { computeRackMetrics } from '../design/metrics';
import { portItemCounts } from '../design/optics';
import { buildRackBom } from '../bom/rack-bom';
import { buildRackBomTree } from '../bom/rack-bom-tree';
import { rackSummary } from '../../features/layout/rack-summary';
import { bodyX, rackGeometry, sideBox, sideSlotRect, unitTopY } from '../../drawing/rack-geometry';
import { onFace } from '../rack/side-elements';
import { PlacedDevice, placementRect } from '../../features/designer/placed-device';
import { DevicePalette } from '../../features/designer/device-palette';
import { DeviceGeneralForm } from '../../features/devices/device-general-form';

let cleanupFn: (() => void | Promise<void>) | undefined;

afterEach(async () => {
  if (cleanupFn) {
    const fn = cleanupFn;
    cleanupFn = undefined;
    await fn();
  }
  restoreFakeDomGlobals();
});

function makePatchPanel(overrides: Partial<DeviceDefinition> = {}): DeviceDefinition {
  return {
    schema: 'dc-lab/device@1',
    id: 'acme-2ru-pp',
    name: 'Acme 2RU Patch Panel',
    category: 'patch-panel',
    height: { units: 2, system: 'RU' },
    depthMm: 300,
    weightKg: 3,
    power: { typicalW: 0, maxW: 0 },
    ports: [
      {
        id: 'mpo',
        label: 'MPO',
        role: 'data',
        formFactor: 'MPO-12',
        count: 12,
        speedGbps: 0,
        lanes: 12,
        face: 'front',
        rows: 1,
        breakoutModes: [],
        cableGender: 'male',
        passThrough: { rearId: 'mpo-r', rearLabel: 'MPO (rear)' },
      },
    ],
    breakoutProfiles: [{ id: 'default', name: 'Default', groupDefaults: {}, overrides: {} }],
    defaultProfileId: 'default',
    ...overrides,
  };
}

describe('Side-slot repeatable placement & side-only / 0U device repeatability invariants', () => {
  it('hides Repeatable in DeviceGeneralForm and strips repeatable on Sidepod Patch Panel, 0U, and facility devices', () => {
    const rack2ru = makePatchPanel({ repeatable: true });
    expect(isRepeatable(rack2ru)).toBe(true);
    expect(renderToStaticMarkup(<DeviceGeneralForm device={rack2ru} onChange={() => {}} />)).toContain('<span>Repeatable</span>');

    // Switching Category to Sidepod Patch Panel strips repeatable and hides the Repeatable checkbox + InfoTip
    const sidepodPanel = normalizeDeviceForCategory({ ...rack2ru, category: 'sidepod-patch-panel' });
    expect('repeatable' in sidepodPanel).toBe(false);
    expect(isRepeatable(sidepodPanel)).toBe(false);
    expect(isRepeatable({ ...sidepodPanel, repeatable: true })).toBe(false);
    const sidepodHtml = renderToStaticMarkup(<DeviceGeneralForm device={sidepodPanel} onChange={() => {}} />);
    expect(sidepodHtml).not.toContain('Repeatable');
    expect(sidepodHtml).not.toContain('About Repeatable');

    // Setting Height to 0 on a 0U-capable category strips repeatable and hides Repeatable
    expect(canBeRepeatable(rack2ru)).toBe(true);
    expect(canBeRepeatable(sidepodPanel)).toBe(false);
    const zeroU = normalizeDeviceForCategory({ ...rack2ru, height: { units: 0, system: 'RU' } });
    expect(canBeRepeatable(zeroU)).toBe(false);
    expect('repeatable' in zeroU).toBe(false);
    expect(isRepeatable(zeroU)).toBe(false);
    expect(isRepeatable({ ...zeroU, repeatable: true })).toBe(false);
    const zeroUHtml = renderToStaticMarkup(<DeviceGeneralForm device={zeroU} onChange={() => {}} />);
    expect(zeroUHtml).not.toContain('Repeatable');

    // Vertical 0U PDU and room-level facility PDU also never offer Repeatable
    const vPdu = CATALOG_DEVICE_FIXTURES.find((d) => d.id === 'pdu-vertical-3ph')!;
    const dcPdu = CATALOG_DEVICE_FIXTURES.find((d) => d.id === 'dc-pdu-floor')!;
    expect(isRepeatable({ ...vPdu, repeatable: true })).toBe(false);
    expect(isRepeatable({ ...dcPdu, height: { units: 2, system: 'RU' }, repeatable: true })).toBe(false);
    expect(renderToStaticMarkup(<DeviceGeneralForm device={vPdu} onChange={() => {}} />)).not.toContain('Repeatable');
    expect(renderToStaticMarkup(<DeviceGeneralForm device={dcPdu} onChange={() => {}} />)).not.toContain('Repeatable');

    // DevicePalette never displays `×n` badge for side-only or 0U devices even if raw JSON carried `repeatable: true`
    const lib = new Library(SHIPPED_CATALOG, {
      ...emptyProjectWithTestDevices(),
      devices: [...CATALOG_DEVICE_FIXTURES, 
        { ...rack2ru, id: 'raw-spp', name: 'Raw Sidepod Panel', category: 'sidepod-patch-panel', repeatable: true },
        { ...rack2ru, id: 'raw-0u', name: 'Raw 0U Panel', height: { units: 0, system: 'RU' }, repeatable: true },
      ],
    });
    const paletteHtml = renderToStaticMarkup(
      <DevicePalette lib={lib} rack={lib.racks.get('network-48ru-600-sidepods')} onAdd={() => {}} />,
    );
    expect(paletteHtml).not.toContain('Raw Sidepod Panel</span><span class="badge">2RU ×n');
    expect(paletteHtml).not.toContain('0U ×n');
  });

  it('keeps Elevation, Inspector, Cabling, and BOM consistent at 1x when switching Category to Sidepod Patch Panel and moving to a side slot', async () => {
    const { container } = installFakeDom();
    const [{ createRoot }, { useAppStore }, { DesignerModule }] = await Promise.all([
      import('react-dom/client'),
      import('../../state/store'),
      import('../../features/designer/designer-module'),
    ]);

    const prevApp = useAppStore.getState();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const root = createRoot(container as unknown as Element);

    cleanupFn = () => {
      act(() => {
        root.unmount();
      });
      errSpy.mockRestore();
      useAppStore.setState({
        project: prevApp.project,
        selected: prevApp.selected,
        file: prevApp.file,
        savedProject: prevApp.savedProject,
        past: prevApp.past,
        future: prevApp.future,
      });
    };

    const patchPanel = makePatchPanel({ repeatable: true });
    const design = newDesign('nr-sidepods', 'Network Rack 48RU', 'network-48ru-600-sidepods', 'NR');
    design.placements.push({
      ...newPlacement('pp1', patchPanel.id, 'PP1', { kind: 'rack', position: 1, face: 'front' }),
      repeat: 4,
    });

    useAppStore.getState().setProject({
      ...emptyProjectWithTestDevices(),
      devices: [...CATALOG_DEVICE_FIXTURES, patchPanel],
      rackDesigns: [design],
    });
    useAppStore.getState().select('designer', design.id);
    useAppStore.getState().setTab('designer');

    // Step 5: Change Category in Devices to `sidepod-patch-panel`
    useAppStore.getState().update('devices', patchPanel.id, (d) => ({ ...d, category: 'sidepod-patch-panel' }));

    act(() => {
      root.render(<DesignerModule />);
    });

    // Select `PP1` in the `Unmounted devices` callout on the canvas
    const unmountedGroup = container.querySelector('[data-unmounted="true"]')!;
    expect(unmountedGroup).toBeDefined();
    act(() => {
      unmountedGroup.querySelector('g')!.dispatch('pointerdown', { bubbles: true, button: 0 });
    });

    // Click `Move to free side slot: Sidepod L, slot 1 (RU 1–48)` in `designer.right.device`
    const moveBtn = container.queryAll(
      (el) => el.tagName === 'BUTTON' && el.textContent.includes('Move to free side slot: Sidepod L, slot 1'),
    )[0];
    expect(moveBtn).toBeDefined();
    act(() => {
      moveBtn!.click();
    });

    const afterDesign = useAppStore.getState().project.rackDesigns[0]!;
    const afterPp1 = afterDesign.placements[0]!;
    expect(afterPp1.mount).toEqual({ kind: 'side', elementId: 'sidepod-l', slot: 1 });
    expect(afterPp1.repeat).toBeUndefined();

    // Inspector (`designer.right.device`) shows `Acme 2RU Patch Panel · 2RU · 0 W` with no `×4` and no `Repeat` field
    const inspectorText = container.querySelector('.inspector')?.textContent ?? '';
    expect(inspectorText).toContain('Acme 2RU Patch Panel · 2RU · 0 W');
    expect(inspectorText).not.toContain('×4');
    expect(inspectorText).not.toContain('· 8RU ·');
    expect(inspectorText).not.toContain('Repeat (×');

    // Elevation draws `PP1` at 2RU (`2 * 18 - 2 = 34` px), not 8RU (`142` px)
    const lib = new Library(SHIPPED_CATALOG, useAppStore.getState().project);
    const rack = lib.racks.get('network-48ru-600-sidepods')!;
    const geo = rackGeometry(rack, 0);
    const rect = placementRect(afterPp1, placedDevice(lib, afterDesign, afterPp1)!, rack, geo);
    expect(rect.h).toBe(2 * geo.unitPx);

    // Switch inspector tab to `BOM & metrics`
    act(() => {
      container
        .queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'BOM & metrics')[0]!
        .click();
    });

    const metrics = computeRackMetrics(lib, afterDesign);
    expect(metrics.deviceCount).toBe(1);
    expect(metrics.deviceWeightKg).toBe(3);
    expect(metrics.totalWeightKg).toBe(273);

    const bom = buildRackBom(lib, afterDesign);
    expect(bom.find((l) => l.item === 'Acme 2RU Patch Panel')).toMatchObject({ qty: 1, notes: ['PP1'] });

    const tree = buildRackBomTree(lib, afterDesign)!;
    const sidepodL = tree.children.find((n) => n.key === 'side:sidepod-l')!;
    expect(sidepodL.children[0]?.line).toMatchObject({ item: 'Acme 2RU Patch Panel', qty: 1, notes: ['PP1'] });

    // Switch canvas to `Cabling`: 1 device (`PP1`)
    act(() => {
      container
        .queryAll((el) => el.tagName === 'BUTTON' && el.closest('.canvas-toolbar') !== null && el.textContent.trim() === 'Cabling')[0]!
        .click();
    });
    expect(expandPlacements(lib, afterDesign).map((i) => i.label)).toEqual(['PP1']);
    expect(errSpy).not.toHaveBeenCalled();
  });

  it('resets Repeat to 1 and prunes @2..@N endpoints when moving a repeatable rail placement into a side slot (without changing Category)', async () => {
    const { container } = installFakeDom();
    const [{ createRoot }, { useAppStore }, { DesignerModule }] = await Promise.all([
      import('react-dom/client'),
      import('../../state/store'),
      import('../../features/designer/designer-module'),
    ]);

    const prevApp = useAppStore.getState();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const root = createRoot(container as unknown as Element);

    cleanupFn = () => {
      act(() => {
        root.unmount();
      });
      errSpy.mockRestore();
      useAppStore.setState({
        project: prevApp.project,
        selected: prevApp.selected,
        file: prevApp.file,
        savedProject: prevApp.savedProject,
        past: prevApp.past,
        future: prevApp.future,
      });
    };

    const baseServer = CATALOG_DEVICE_FIXTURES.find((d) => d.id === 'gpu-tray-1ru-lc-4x800g')!;
    const osfpGroupId = baseServer.ports.find((g) => g.formFactor === 'OSFP')!.id;
    const repeatableTray: DeviceDefinition = {
      ...baseServer,
      id: 'rep-tray-2ru',
      name: 'Repeatable 2RU Compute Tray',
      height: { units: 2, system: 'RU' },
      repeatable: true,
    };

    const design = newDesign('d-move-side', 'Side Move Rack', 'network-48ru-600-sidepods', 'SMR');
    const sw = newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 40, face: 'front' });
    const srv = {
      ...newPlacement('srv1', repeatableTray.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
      repeat: 4,
      groupSettings: { [osfpGroupId]: { reach: 'DR8', opticId: 'osfp-800g-dr8' } },
    };
    design.placements.push(sw, srv);
    design.cables.push(
      {
        id: 'c-copy1',
        from: [{ placementId: 'srv1', portRef: `${osfpGroupId}/1`, connector: 1 }],
        to: [{ placementId: 'sw1', portRef: 'osfp/1', connector: 1 }],
        route: 'left',
        mediaId: 'mpo12-smf',
        quantity: 1,
      },
      {
        id: 'c-copy3',
        from: [{ placementId: 'srv1@3', portRef: `${osfpGroupId}/1`, connector: 1 }],
        to: [{ placementId: 'sw1', portRef: 'osfp/3', connector: 1 }],
        route: 'left',
        mediaId: 'mpo12-smf',
        quantity: 1,
      },
    );
    design.crossRack = [
      { placementId: 'srv1', portRef: `${osfpGroupId}/2`, connector: 1 },
      { placementId: 'srv1@4', portRef: `${osfpGroupId}/2`, connector: 1 },
    ];

    useAppStore.getState().setProject({
      ...emptyProjectWithTestDevices(),
      devices: [...CATALOG_DEVICE_FIXTURES, repeatableTray],
      rackDesigns: [design],
    });
    useAppStore.getState().select('designer', design.id);
    useAppStore.getState().setTab('designer');

    act(() => {
      root.render(<DesignerModule />);
    });

    // Select SRV1 on the elevation and drag/move it into `Sidepod L, slot 1` via RackElevation's `onMove`
    const svg = container.queryAll((el) => el.tagName === 'svg' && el.classList.contains('drawing'))[0]!;
    expect(svg).toBeDefined();
    const findDeviceGroup = (prefix: string) =>
      svg.queryAll((el) => el.tagName === 'g' && el.childNodes.some((c) => c instanceof FakeElement && c.tagName === 'title' && c.textContent.startsWith(prefix)))[0];
    const srvGroup = findDeviceGroup('SRV1 —');
    expect(srvGroup).toBeDefined();

    const toClient = (svgEl: FakeElement, sx: number, sy: number) => {
      const m = svgEl.getScreenCTM()!;
      return { clientX: m.a * sx + m.e, clientY: m.d * sy + m.f };
    };
    const initLib = new Library(SHIPPED_CATALOG, useAppStore.getState().project);
    const rack = initLib.racks.get('network-48ru-600-sidepods')!;
    const rackFront = { ...rack, sideElements: rack.sideElements.filter((e) => onFace(e, 'front')) };
    const geoFront = rackGeometry(rackFront, 34);
    const podSlot = sideSlotRect(sideBox(geoFront, 'sidepod-l')!, 1)!;
    const srvStart = toClient(svg, bodyX(geoFront) + geoFront.bodyW / 2, unitTopY(geoFront, rack, 4));
    const podTarget = toClient(svg, podSlot.x + podSlot.w / 2, podSlot.y + 40);

    act(() => {
      srvGroup!.dispatch('pointerdown', { bubbles: true, button: 0, ...srvStart, pointerId: 1 });
      svg.dispatch('pointermove', { bubbles: true, ...podTarget, pointerId: 1 });
      svg.dispatch('pointerup', { bubbles: true, ...podTarget, pointerId: 1 });
    });

    const movedDesign = useAppStore.getState().project.rackDesigns[0]!;
    const movedSrv = movedDesign.placements.find((p) => p.id === 'srv1')!;
    expect(movedSrv.mount).toEqual({ kind: 'side', elementId: 'sidepod-l', slot: 1 });
    expect(movedSrv.repeat).toBeUndefined();

    // Copy-1 cable & cross-rack mark survive; `@3` and `@4` copy endpoints are pruned
    expect(movedDesign.cables.map((c) => c.id)).toEqual(['c-copy1']);
    expect(movedDesign.crossRack).toEqual([{ placementId: 'srv1', portRef: `${osfpGroupId}/2`, connector: 1 }]);

    // Next label for prefix `SRV` is `SRV2` (not `SRV5`)
    expect(nextLabel(movedDesign, 'SRV')).toBe('SRV2');

    // Metrics, optics, BOM, and Elevation all treat SRV1 in Sidepod L as 1 physical device (not 4x)
    const lib = new Library(SHIPPED_CATALOG, useAppStore.getState().project);
    const m = computeRackMetrics(lib, movedDesign);
    expect(m.deviceCount).toBe(2); // SW1 + 1x SRV1

    const bom = buildRackBom(lib, movedDesign);
    expect(bom.find((l) => l.key === `device:${repeatableTray.id}`)).toMatchObject({ qty: 1, notes: ['SRV1'] });
    expect(bom.find((l) => l.key === 'optic:osfp-800g-dr8')).toMatchObject({ qty: 4 }); // 1 tray * 4 ports, not 16

    act(() => {
      container
        .queryAll((el) => el.tagName === 'BUTTON' && el.closest('.inspector') !== null && el.textContent.trim() === 'Device')[0]!
        .click();
    });
    const inspectorText = container.querySelector('.inspector')?.textContent ?? '';
    expect(inspectorText).toContain('Repeatable 2RU Compute Tray · 2RU · 6.20 kW');
    expect(inspectorText).not.toContain('Repeatable 2RU Compute Tray ×4');
    expect(inspectorText).not.toContain('Repeat (×');

    // Dragging SRV1 back from Sidepod L onto rack rails mounts it as a single 2RU unit (`Repeat = 1`, `Repeat` field visible again)
    const sideSrvGroup = findDeviceGroup('SRV1 —')!;
    const railTarget = toClient(svg, bodyX(geoFront) + geoFront.bodyW / 2, unitTopY(geoFront, rack, 10));
    act(() => {
      sideSrvGroup.dispatch('pointerdown', { bubbles: true, button: 0, ...podTarget, pointerId: 2 });
      svg.dispatch('pointermove', { bubbles: true, ...railTarget, pointerId: 2 });
      svg.dispatch('pointerup', { bubbles: true, ...railTarget, pointerId: 2 });
    });
    const backOnRails = useAppStore.getState().project.rackDesigns[0]!.placements.find((p) => p.id === 'srv1')!;
    expect(backOnRails.mount.kind).toBe('rack');
    expect(backOnRails.repeat).toBeUndefined();
    const railInspectorText = container.querySelector('.inspector')?.textContent ?? '';
    expect(railInspectorText).toContain('Repeatable 2RU Compute Tray · 2RU ·');
    expect(railInspectorText).toContain('Repeat (× 2RU each)');
    expect(errSpy).not.toHaveBeenCalled();
    void FakeElement;
  });

  it('treats any un-reconciled side-mounted placement with stale repeat > 1 as 1 copy across domain helpers and cleans it on load', () => {
    const patchPanel = makePatchPanel({
      repeatable: true,
      power: { typicalW: 25, maxW: 40 },
      ports: [
        {
          id: 'osfp',
          label: 'OSFP',
          role: 'data',
          formFactor: 'OSFP',
          count: 4,
          speedGbps: 800,
          lanes: 8,
          face: 'front',
          rows: 1,
          breakoutModes: [],
        },
      ],
    });
    const lib = new Library(SHIPPED_CATALOG, { ...emptyProjectWithTestDevices(), devices: [...CATALOG_DEVICE_FIXTURES, patchPanel] });
    const rack = lib.racks.get('network-48ru-600-sidepods')!;
    const design = newDesign('d-stale', 'Stale Side Repeat', rack.id, 'SSR');
    const staleSide = {
      ...newPlacement('pp1', patchPanel.id, 'PP1', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
      repeat: 4,
      groupSettings: { osfp: { reach: 'AEC', cableId: 'aec-800g' } },
    };
    design.placements.push(staleSide);

    expect(repeatCount(patchPanel, staleSide.repeat, staleSide.mount)).toBe(1);
    expect(sizedDevice(patchPanel, rack, staleSide.repeat, staleSide.mount).height.units).toBe(2);
    expect(placedDevice(lib, design, staleSide)?.height.units).toBe(2);
    expect(placedDevice(lib, design, staleSide)?.weightKg).toBe(3);
    expect(placedDevice(lib, design, staleSide)?.power.typicalW).toBe(25);

    const counts = portItemCounts(lib, placedDevice(lib, design, staleSide)!, staleSide, design);
    expect(counts.cablePlugs.get('aec-800g')).toBe(4);

    const m = computeRackMetrics(lib, design);
    expect(m.deviceCount).toBe(1);
    expect(m.deviceWeightKg).toBe(3);

    const bom = buildRackBom(lib, design);
    expect(bom.find((l) => l.key === `device:${patchPanel.id}`)).toMatchObject({ qty: 1, unitW: 25, notes: ['PP1'] });

    const summary = rackSummary(
      lib,
      (id) => (id === design.id ? design : undefined),
      { id: 'a1', designId: design.id, rowId: 'r1', startTile: 0, label: 'R01' },
    );
    expect(summary).toContain('  1× Acme 2RU Patch Panel');

    // PlacedDevice SVG label never renders `×4` on a side mount
    const geo = rackGeometry(rack, 0);
    const svgHtml = renderToStaticMarkup(
      <svg>
        <PlacedDevice
          placement={staleSide}
          device={placedDevice(lib, design, staleSide)!}
          rack={rack}
          geo={geo}
          selected={false}
          ghost={false}
          dragging={false}
          onPointerDown={() => {}}
        />
      </svg>,
    );
    expect(svgHtml).not.toContain('×4');

    // Duplicating a side-mounted placement places the copy in Sidepod R, slot 1 without copying `repeat: 4`
    const dup = duplicatePlacement(lib, design, staleSide.id, 'pp2');
    expect(dup?.mount).toEqual({ kind: 'side', elementId: 'sidepod-r', slot: 1 });
    expect(dup?.repeat).toBeUndefined();

    // Recovery mount when all sidepods are removed falls back to rack rails using 1x height (2RU), not 4x (8RU)
    const tightRackDesign = newDesign('d-tight', 'Tight Rack', 'network-42ru-600', 'TR');
    tightRackDesign.placements.push(
      { ...newPlacement('fill', 'blanking-panel', 'BP1', { kind: 'rack', position: 3, face: 'front' }), repeat: 40 },
      { ...newPlacement('rear-fill', 'blanking-panel', 'BP2', { kind: 'rack', position: 1, face: 'rear' }), repeat: 42 },
      { ...staleSide, mount: { kind: 'side', elementId: 'removed-pod', slot: 1 } },
    );
    expect(recoveryMount(lib, tightRackDesign, tightRackDesign.placements[2]!)).toEqual({
      kind: 'rack',
      position: 1,
      face: 'front',
    });

    // Project migration strips `repeatable` on sidepod/0U devices and `repeat` on side-mounted placements
    const loaded = normalizeProject({
      schema: 'dc-lab/project@1',
      devices: [
        { ...patchPanel, id: 'spp-saved', category: 'sidepod-patch-panel', repeatable: true },
        { ...patchPanel, id: 'zerou-saved', height: { units: 0, system: 'RU' }, repeatable: true },
      ],
      rackDesigns: [
        {
          id: 'd-saved',
          name: 'Saved Design',
          templateId: 'network-48ru-600-sidepods',
          placements: [staleSide],
          cables: [],
        },
      ],
    });
    expect('repeatable' in loaded.devices[0]!).toBe(false);
    expect('repeatable' in loaded.devices[1]!).toBe(false);
    expect(loaded.rackDesigns[0]!.placements[0]!.repeat).toBeUndefined();
  });
});
