import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SHIPPED_CATALOG, emptyProjectWithTestDevices, CATALOG_DEVICE_FIXTURES } from './catalog-fixture';
import { FakeElement, installFakeDom, restoreFakeDomGlobals } from './layout-pointer-test-dom';
import { Library } from '../library/library';
import { DEVICE_TEMPLATES } from '../device/templates';
import type { DeviceDefinition } from '../device/types';
import { newCable } from '../optics/factory';
import type { CableMedia } from '../optics/types';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { compatibleCableAssemblies, compatibleWiredLegsByPort, isCompatibleCableRun } from '../design/cabling';
import { toggleCrossRack } from '../design/cross-rack';
import { usedConnectors } from '../design/cable-assign';
import { designIssues } from '../design/issues';
import type { RackDesign } from '../design/types';
import { newLayout } from '../layout/factory';
import { addRowAfter } from '../layout/insert';
import { assignTiles } from '../layout/assign';
import { planCrossCables } from '../layout/cross-cables';
import type { DesignLookup } from '../layout/tiles';
import type { DcLayout } from '../layout/types';
import { bypassPassThrough, traceDrawing, traceTopology, type TopoTrace } from '../layout/topo-trace';
import { cableLinks } from '../../features/designer/cable-routes';
import { TraceView } from '../../features/layout/trace-view';
import { useTraces } from '../../state/traces';

let cleanupFn: (() => void | Promise<void>) | undefined;

afterEach(async () => {
  if (cleanupFn) {
    const fn = cleanupFn;
    cleanupFn = undefined;
    await fn();
  }
  useTraces.getState().clear();
  useTraces.getState().setHidePass(false);
  restoreFakeDomGlobals();
});

describe('Rack Designer Port: any pass-through peer port allocation and cross-rack Topo tracing', () => {
  it('allocates unbound Port: any runs onto opposite-face pass-through peers of marked cross-rack ports in Devices -> Rack Designer -> DC Layout Cabling & Tracing', async () => {
    const { container } = installFakeDom();
    const [{ createRoot }, { useAppStore }, { DevicesModule }, { DesignerModule }, { LayoutModule }] =
      await Promise.all([
        import('react-dom/client'),
        import('../../state/store'),
        import('../../features/devices/devices-module'),
        import('../../features/designer/designer-module'),
        import('../../features/layout/layout-module'),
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

    useAppStore.getState().setProject(emptyProjectWithTestDevices());
    useAppStore.getState().setTab('devices');

    const clickButton = (text: string, scope?: FakeElement) => {
      const target = (scope ?? container).queryAll(
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === text,
      )[0];
      if (!target) {
        const available = (scope ?? container).queryAll((el) => el.tagName === 'BUTTON').map((b) => b.textContent.trim());
        throw new Error(`Expected button "${text}", found: ${JSON.stringify(available)}`);
      }
      expect(target.disabled).toBe(false);
      target.click();
    };

    const setSelectByLabel = (labelText: string, optionPredicate: (opt: FakeElement) => boolean, scope?: FakeElement) => {
      const lbl = (scope ?? container).queryAll(
        (el) =>
          el.tagName === 'LABEL' &&
          (el.querySelector('.field-label')?.textContent?.trim() ?? el.childNodes[0]?.textContent?.trim()) === labelText,
      )[0];
      expect(lbl, `Expected label "${labelText}"`).toBeDefined();
      const sel = lbl!.querySelector('select')!;
      const opt = sel.options.find(optionPredicate);
      expect(opt, `Expected option in "${labelText}"`).toBeDefined();
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(sel, opt!.value);
      sel.dispatch('change', { bubbles: true });
    };

    const setInputByLabel = (labelText: string, value: string, scope?: FakeElement) => {
      const lbl = (scope ?? container).queryAll(
        (el) =>
          el.tagName === 'LABEL' &&
          (el.querySelector('.field-label')?.textContent?.trim() ?? el.childNodes[0]?.textContent?.trim()) === labelText,
      )[0];
      expect(lbl, `Expected input label "${labelText}"`).toBeDefined();
      const inp = lbl!.querySelector('input')!;
      if (!inp.type) inp.type = 'text';
      inp.focus();
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(inp, value);
      inp.dispatch('input', { bubbles: true });
      inp.dispatch('change', { bubbles: true });
      inp.blur();
    };

    // 1. In `Devices`, click `+ New` -> `Patch / Fiber Housing` (`12 MPO adapters`), name it `VendorA 1RU MPO-12 Patch Panel`,
    //    and set `Takes cable connector` to `female`.
    act(() => {
      root.render(<DevicesModule />);
    });
    act(() => {
      clickButton('+ New', container.querySelector('.sidebar-head')!);
    });
    act(() => {
      const tplItem = container.queryAll(
        (el) => el.classList.contains('menu-item') && el.textContent.includes('Patch / Fiber Housing'),
      )[0];
      expect(tplItem).toBeDefined();
      tplItem!.click();
    });
    act(() => {
      setInputByLabel('Name', 'VendorA 1RU MPO-12 Patch Panel');
    });
    act(() => {
      setSelectByLabel('Takes cable connector', (o) => o.value === 'female');
    });

    const createdPanel = useAppStore.getState().project.devices.at(-1)!;
    expect(createdPanel.name).toBe('VendorA 1RU MPO-12 Patch Panel');
    expect(createdPanel.ports[0]?.cableGender).toBe('female');
    expect(createdPanel.ports[0]?.passThrough).toEqual({ rearId: 'mpo-r', rearLabel: 'MPO (rear)' });

    // 2. Switch to `Rack Designer`, create `Compute Structured Rack` (`CSR`) on `Network Rack 42RU`.
    act(() => {
      useAppStore.getState().setTab('designer');
      root.render(<DesignerModule />);
    });
    act(() => {
      clickButton('+ New', container.querySelector('.sidebar-head')!);
    });
    act(() => {
      setInputByLabel('Name', 'Compute Structured Rack');
    });
    act(() => {
      setInputByLabel('Abbreviation (≤ 4)', 'CSR');
    });
    act(() => {
      setSelectByLabel('Rack template', (o) => o.textContent.trim() === 'Network Rack 42RU');
    });
    act(() => {
      clickButton('Create');
    });

    // 3. Place `8RU 8-GPU Server (4x800G OSFP)` (`SRV1` at `RU 1`) and `VendorA 1RU MPO-12 Patch Panel` (`PP1` at `RU 42`),
    //    and configure `SRV1` `BACKEND` `Module Type` = `DR4`.
    for (const itemName of ['8RU 8-GPU Server (4x800G OSFP)', 'VendorA 1RU MPO-12 Patch Panel']) {
      act(() => {
        const item = container.queryAll(
          (el) => el.classList.contains('palette-item') && el.textContent.includes(itemName),
        )[0];
        expect(item, `Expected palette item "${itemName}"`).toBeDefined();
        item!.dispatch('dblclick', { bubbles: true });
      });
    }
    act(() => {
      const deviceTab = container.queryAll(
        (el) => el.tagName === 'BUTTON' && el.closest('.inspector') !== null && el.textContent.trim().startsWith('Device'),
      )[0]!;
      deviceTab.click();
    });
    act(() => {
      // `PP1` is currently selected after placement; move `Bottom unit` to `42`.
      setInputByLabel('Bottom unit', '42', container.querySelector('.inspector')!);
    });

    const designBeforeCabling = useAppStore.getState().project.rackDesigns[0]!;
    const srvPlacement = designBeforeCabling.placements.find((p) => p.label === 'SRV1')!;
    const ppPlacement = designBeforeCabling.placements.find((p) => p.label === 'PP1')!;
    expect(ppPlacement.mount).toEqual({ kind: 'rack', position: 42, face: 'front' });

    // Select `SRV1` on the elevation and set `BACKEND` `Module Type` = `DR4`.
    act(() => {
      const srvText = container.queryAll((el) => el.tagName === 'text' && el.textContent.includes('SRV1'))[0]!;
      srvText.dispatch('pointerdown', { bubbles: true, button: 0, clientX: 50, clientY: 50 });
      srvText.dispatch('pointerup', { bubbles: true, button: 0, clientX: 50, clientY: 50 });
      srvText.click();
    });
    act(() => {
      const beDetails = container.queryAll(
        (el) => el.tagName === 'DETAILS' && (el.querySelector('summary')?.textContent.includes('BACKEND') ?? false),
      )[0]!;
      setSelectByLabel('Module Type', (o) => o.value === 'DR4', beDetails);
    });

    // 4. Switch to `Cabling` view, select `PP1` `FRONT` `MPO` ports `1..4`, and click `Mark cross-rack`.
    act(() => {
      const cablingBtn = container.queryAll(
        (el) => el.tagName === 'BUTTON' && el.textContent.trim().startsWith('Cabling'),
      )[0]!;
      cablingBtn.click();
    });
    for (let i = 1; i <= 4; i++) {
      const legKey = `${ppPlacement.id}|mpo/${i}|1`;
      act(() => {
        const rect = container.queryAll((el) => el.getAttribute('data-k') === legKey)[0];
        expect(rect, `Expected connector rect "${legKey}"`).toBeDefined();
        rect!.dispatch('pointerdown', { bubbles: true, button: 0 });
        container.ownerDocument.defaultView.dispatch('pointerup', { bubbles: true, button: 0 });
      });
    }
    act(() => {
      clickButton('Mark cross-rack');
    });
    expect(container.textContent).toContain('4 cross-rack');

    // 5. Open `Cables` tab, add `MPO-12F to MPO-12F SMF patch (12F, Type B)`, `SRV1 (Port: any) -> PP1 (Port: any)`, `Quantity = 4`.
    act(() => {
      const cablesTab = container.queryAll(
        (el) => el.tagName === 'BUTTON' && el.closest('.inspector') !== null && el.textContent.trim().startsWith('Cables'),
      )[0]!;
      cablesTab.click();
    });
    act(() => {
      clickButton('+ Cable', container.querySelector('.inspector')!);
    });
    act(() => {
      const openCard = container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!;
      setSelectByLabel('Cable', (o) => o.value === 'mpo12-smf', openCard);
    });
    act(() => {
      const openCard = container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!;
      setSelectByLabel('A device', (o) => o.textContent.startsWith('SRV1 ·'), openCard);
    });
    act(() => {
      const openCard = container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!;
      setSelectByLabel('B device', (o) => o.textContent.startsWith('PP1 ·'), openCard);
    });
    act(() => {
      const openCard = container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!;
      setSelectByLabel('Route', (o) => o.value === 'left', openCard);
    });
    act(() => {
      const openCard = container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!;
      setInputByLabel('Quantity', '4', openCard);
    });

    expect(container.textContent).toContain('SRV1 → PP1 · left · ×4');
    expect(container.textContent).not.toContain('problem');

    // Verify `Port: any` allocated `PP1` `REAR` `mpo-r/1..4` (opposite `mpo/1..4`), NOT `mpo/5..8`!
    const liveProj = useAppStore.getState().project;
    const liveLib = new Library(SHIPPED_CATALOG, liveProj);
    const liveDesign = liveProj.rackDesigns[0]!;
    expect(designIssues(liveLib, liveDesign).count).toBe(0);

    const assemblies = compatibleCableAssemblies(liveLib, liveDesign);
    expect(assemblies).toHaveLength(4);
    expect(
      assemblies.map((a) => ({
        from: a.from.map((e) => `${e.portRef}:${e.connector ?? ''}`),
        to: a.to.map((e) => `${e.portRef}:${e.connector ?? ''}`),
      })),
    ).toEqual([
      { from: ['be/1:1'], to: ['mpo-r/1:1'] },
      { from: ['be/2:1'], to: ['mpo-r/2:1'] },
      { from: ['be/3:1'], to: ['mpo-r/3:1'] },
      { from: ['be/4:1'], to: ['mpo-r/4:1'] },
    ]);

    const used = usedConnectors(liveDesign, liveLib);
    for (let i = 1; i <= 4; i++) {
      expect(used.has(`${ppPlacement.id}|mpo-r/${i}|1`)).toBe(true);
      expect(used.has(`${ppPlacement.id}|mpo/${i + 4}|1`)).toBe(false);
    }

    // In `Cabling` view SVG, all 4 `polyline[data-run]` lines stay entirely on the `REAR` side (never crossing to `FRONT` `x < rearX`).
    const rearHeading = container.queryAll((el) => el.tagName === 'text' && el.textContent === 'REAR')[0]!;
    const rearBlockX = Number(rearHeading.getAttribute('x')) - 4;
    const runPolylines = container.queryAll((el) => el.tagName === 'polyline' && el.getAttribute('data-run') !== null);
    expect(runPolylines).toHaveLength(4);
    for (const poly of runPolylines) {
      const xs = (poly.getAttribute('points') ?? '')
        .trim()
        .split(/\s+/)
        .map((pt) => Number(pt.split(',')[0]));
      expect(xs.length).toBeGreaterThanOrEqual(4);
      // Every vertex stays in the REAR block (including its left channel just left of `rearBlockX`), never crossing to `FRONT` (`x < 600`).
      expect(Math.min(...xs)).toBeGreaterThan(rearBlockX - 80);
    }

    // And in `Elevation` view, `SRV1` (`REAR`) -> `PP1` (`mpo-r/1..4` `REAR`) routes exclusively on `['rear']`!
    expect(cableLinks(liveLib, liveDesign)).toMatchObject([
      {
        placementIds: [ppPlacement.id, srvPlacement.id].sort(),
        faces: ['rear'],
      },
    ]);

    // 6. Switch to `DC Layout`, create a layout, add a row, assign `CSR` to `C01-Row1-01` and `C01-Row1-02`,
    //    cable `PP1` `mpo/1..4` cross-rack, and verify `Topo tracing` + `Hide pass-through`.
    act(() => {
      useAppStore.getState().setTab('layout');
      root.render(<LayoutModule />);
    });
    act(() => {
      clickButton('+ New', container.querySelector('.sidebar-head')!);
    });

    // Open `C01` floor plan from the sidebar tree, add a row, and assign `CSR` to the first 2 tiles.
    act(() => {
      const c01Item = container.queryAll(
        (el) => el.classList.contains('sidebar-subitem') && el.textContent.includes('C01'),
      )[0]!;
      c01Item.click();
    });
    act(() => {
      clickButton('+ Add ▾');
    });
    act(() => {
      const rowMenuItem = container.queryAll(
        (el) => el.classList.contains('dropdown-item') && el.textContent.startsWith('Row'),
      )[0]!;
      rowMenuItem.click();
    });

    const layoutWithRow = useAppStore.getState().project.layouts[0]!;
    const rowId = layoutWithRow.colos[0]!.rows[0]!.id;
    const lookupCsr: DesignLookup = (id) => (id === liveDesign.id ? liveDesign : undefined);
    const assignedLayout = assignTiles(
      liveLib,
      lookupCsr,
      layoutWithRow,
      [
        { rowId, tile: 0 },
        { rowId, tile: 1 },
      ],
      liveDesign.id,
    ).layout;
    const [r1, r2] = assignedLayout.assignments;
    expect(r1?.label).toBe('C01-Row1-01');
    expect(r2?.label).toBe('C01-Row1-02');

    const crossPlanned = planCrossCables(
      liveLib,
      lookupCsr,
      assignedLayout,
      [1, 2, 3, 4].map((i) => ({ assignmentId: r1!.id, placementId: ppPlacement.id, portRef: `mpo/${i}`, connector: 1 })),
      [1, 2, 3, 4].map((i) => ({ assignmentId: r2!.id, placementId: ppPlacement.id, portRef: `mpo/${i}`, connector: 1 })),
      'mpo12-smf',
    );
    expect(crossPlanned.error).toBeUndefined();
    const cabledLayout: DcLayout = {
      ...assignedLayout,
      crossCables: crossPlanned.cables.map((c, idx) => ({ id: `xc-${idx + 1}`, ...c })),
    };

    act(() => {
      useAppStore.getState().update('layouts', cabledLayout.id, () => cabledLayout);
    });

    const selectRackTile = (rackLabel: string) => {
      const tile = container.queryAll((el) => el.tagName === 'text' && el.textContent === rackLabel)[0];
      expect(tile, `Expected rack label "${rackLabel}"`).toBeDefined();
      const svg = tile!.closest('svg')!;
      act(() => {
        tile!.dispatch('pointerdown', { bubbles: true, button: 0, clientX: 10, clientY: 10 });
      });
      act(() => {
        svg.dispatch('pointerup', { bubbles: true, button: 0, clientX: 10, clientY: 10 });
      });
    };

    act(() => {
      clickButton('Tracing');
    });
    act(() => {
      clickButton('+');
    });
    act(() => {
      clickButton('+');
    });
    selectRackTile('C01-Row1-01');
    act(() => {
      clickButton('Set A = C01-Row1-01');
    });
    selectRackTile('C01-Row1-02');
    act(() => {
      clickButton('Set B = C01-Row1-02');
    });
    act(() => {
      clickButton('⌖ Trace');
    });

    // Continuous end-to-end trace: 4 in-rack A + 4 pass A + 4 cross + 4 pass B + 4 in-rack B = 20 links; 4 devices, 12 cables, 12 ports!
    expect(container.textContent).toContain('20 links traced.');
    expect(container.textContent).toContain('C01-Row1-01 → C01-Row1-02 · 4 devices · 12 cables · 12 ports');
    expect(container.textContent).toContain('A · SRV1');
    expect(container.textContent).toContain('A · PP1');
    expect(container.textContent).toContain('B · PP1');
    expect(container.textContent).toContain('B · SRV1');

    const activeTrace = useTraces.getState().traces[0]!;
    const fullDrawing = traceDrawing(liveLib, lookupCsr, cabledLayout, activeTrace, new Set(), false);
    expect(fullDrawing.edges).toHaveLength(3);
    expect(fullDrawing.edges.map((e) => e.cables)).toEqual([4, 4, 4]);

    // Toggle `Hide pass-through`: collapses cleanly to `A · SRV1 ===4=== B · SRV1` (`2 devices · 4 cables · 4 ports`), never `0 devices`!
    act(() => {
      clickButton('Hide pass-through');
    });
    expect(container.textContent).toContain('C01-Row1-01 → C01-Row1-02 · 2 devices · 4 cables · 4 ports');
    expect(container.textContent).toContain('A · SRV1');
    expect(container.textContent).toContain('B · SRV1');
    expect(container.textContent).not.toContain('0 devices · 0 cables · 0 ports');

    const hiddenDrawing = traceDrawing(liveLib, lookupCsr, cabledLayout, activeTrace, new Set(), true);
    expect(hiddenDrawing.nodes.map((n) => n.label).sort()).toEqual(['SRV1', 'SRV1']);
    expect(hiddenDrawing.edges).toMatchObject([{ cables: 4, count: 4, kinds: ['cross'] }]);

    expect(errSpy).not.toHaveBeenCalled();
  });

  it('pairs opposite-gender non-initial cassettes/columns, opposite-face cabled ports, group cableId overrides, stacked multi-leg sidepods, RJ45 couplers, and spillover without self-looping same-run endpoints', () => {
    const sameGenderMpoPanel: DeviceDefinition = {
      ...DEVICE_TEMPLATES.find((t) => t.id === 'patch-panel')!.build('vendora-mpo12-coupler'),
      name: 'VendorA 1RU MPO-12 Coupler Panel',
      ports: [
        {
          ...DEVICE_TEMPLATES.find((t) => t.id === 'patch-panel')!.build('tmp').ports[0]!,
          cableGender: 'female',
          passThrough: { rearId: 'mpo-r', rearLabel: 'MPO (rear)' },
        },
      ],
    };

    const rj45CouplerPanel: DeviceDefinition = {
      ...DEVICE_TEMPLATES.find((t) => t.id === 'patch-panel')!.build('vendora-rj45-coupler'),
      name: 'VendorA 1RU 24x RJ45 Patch Panel',
      ports: [
        {
          id: 'rj45',
          label: 'RJ45',
          role: 'data',
          formFactor: 'RJ45',
          count: 24,
          speedGbps: 0,
          lanes: 1,
          face: 'front',
          rows: 1,
          breakoutModes: [],
          passThrough: { rearId: 'rj45-r', rearLabel: 'RJ45 (rear)' },
        },
      ],
    };

    const stackedSidepodPanel: DeviceDefinition = {
      ...DEVICE_TEMPLATES.find((t) => t.id === 'patch-panel')!.build('vendora-stacked-spp'),
      name: 'VendorA 2RU Stacked MMC-16 Sidepod Panel',
      category: 'sidepod-patch-panel',
      height: { units: 2, system: 'RU' },
      ports: [
        {
          id: 'mmc',
          label: 'MMC-16',
          role: 'data',
          formFactor: 'MMC-16',
          count: 4,
          connectorsPerPort: 6,
          connectorLayout: 'stacked-top-down',
          speedGbps: 0,
          lanes: 16,
          face: 'front',
          rows: 1,
          breakoutModes: [],
          cableGender: 'male',
          passThrough: { rearId: 'mmc-r', rearLabel: 'MMC-16 (rear)', rearCableGender: 'female' },
        },
      ],
    };

    const yCableMpo12: CableMedia = {
      ...newCable('vendora-mpo12-y'),
      name: 'VendorA MPO-12F 1x2 Y-cable',
      type: 'fiber-sm',
      fiberCount: 12,
      ends: {
        a: { count: 1, connector: 'MPO-12', gender: 'female', fibers: 12 },
        b: { count: 2, connector: 'MPO-12', gender: 'female', fibers: 12 },
      },
    };

    const lib = new Library(SHIPPED_CATALOG, {
      ...emptyProjectWithTestDevices(),
      devices: [...CATALOG_DEVICE_FIXTURES, sameGenderMpoPanel, rj45CouplerPanel, stackedSidepodPanel],
      cableMedia: [yCableMpo12],
    });

    // 1. Built-in `2RU 144x MPO-8 Fiber Housing` (`fc1..fc4` female, `rc1..rc4` male):
    //    (a) Marking rear cassette 2 (`rc1/7..10` = `2A..2D`) cross-rack lands `SRV1 -> PP1` (`Port: any` x4) on `fc1/7..10` (`2A..2D`), NOT `fc1/1..4`!
    //    (b) Marking `Rear C2` (`rc2/1..4` = `7A..7D`) cross-rack lands `PP1 -> SRV2` (`Port: any` x4, `PP1` on `from` side!) on `fc2/1..4` (`7A..7D`)!
    const housingRack = newDesign('housing-rack', 'Housing Rack', 'network-48ru-600', 'HSR');
    housingRack.placements.push(
      {
        ...newPlacement('srv1', 'gpu-server-8ru-4x800g', 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
        groupSettings: { be: { reach: 'DR4' } },
      },
      {
        ...newPlacement('srv2', 'gpu-server-8ru-4x800g', 'SRV2', { kind: 'rack', position: 9, face: 'front' }),
        groupSettings: { be: { reach: 'DR4' } },
      },
      newPlacement('pp1', 'fiber-housing-2ru-144xmpo8', 'PP1', { kind: 'rack', position: 45, face: 'front' }),
    );
    const rearCassette2 = [7, 8, 9, 10].map((i) => ({ placementId: 'pp1', portRef: `rc1/${i}`, connector: 1 }));
    const rearCol2 = [1, 2, 3, 4].map((i) => ({ placementId: 'pp1', portRef: `rc2/${i}`, connector: 1 }));
    housingRack.crossRack = [...rearCassette2, ...rearCol2];
    housingRack.cables.push(
      {
        id: 'c-srv1',
        mediaId: 'mpo8-smf',
        from: [{ placementId: 'srv1', portRef: '' }],
        to: [{ placementId: 'pp1', portRef: '' }],
        route: 'left',
        quantity: 4,
      },
      {
        id: 'c-srv2',
        mediaId: 'mpo8-smf',
        from: [{ placementId: 'pp1', portRef: '' }],
        to: [{ placementId: 'srv2', portRef: '' }],
        route: 'right',
        quantity: 4,
      },
    );

    const housingAsms = compatibleCableAssemblies(lib, housingRack);
    expect(
      housingAsms.filter((a) => a.runId === 'c-srv1').flatMap((a) => a.to.map((e) => e.portRef)),
    ).toEqual(['fc1/7', 'fc1/8', 'fc1/9', 'fc1/10']);
    expect(
      housingAsms.filter((a) => a.runId === 'c-srv2').flatMap((a) => a.from.map((e) => e.portRef)),
    ).toEqual(['fc2/1', 'fc2/2', 'fc2/3', 'fc2/4']);

    // Verify cross-rack `Topo tracing` + `bypassPassThrough` across two `housingRack` instances on `rc1/7..10` & `rc2/1..4`:
    const rowRes = addRowAfter(newLayout('dc-hsr', 'Hall HSR'));
    const hsrLookup: DesignLookup = (id) => (id === housingRack.id ? housingRack : undefined);
    const twoHsr = assignTiles(
      lib,
      hsrLookup,
      rowRes.layout,
      [
        { rowId: rowRes.id!, tile: 0 },
        { rowId: rowRes.id!, tile: 1 },
      ],
      housingRack.id,
    ).layout;
    const [hr1, hr2] = twoHsr.assignments;
    const allRearTrunkRefs = [...rearCassette2, ...rearCol2].map((e) => e.portRef);
    const hsrLayout: DcLayout = {
      ...twoHsr,
      crossCables: [
        {
          id: 'trunk-non-initial',
          mediaId: 'mpo8-160f-trunk-smf',
          from: allRearTrunkRefs.map((portRef) => ({ assignmentId: hr1!.id, placementId: 'pp1', portRef, connector: 1 })),
          to: allRearTrunkRefs.map((portRef) => ({ assignmentId: hr2!.id, placementId: 'pp1', portRef, connector: 1 })),
        },
      ],
    };
    const hsrTraced = traceTopology(lib, hsrLookup, hsrLayout, { assignmentId: hr1!.id }, { assignmentId: hr2!.id });
    const hsrBypassed = bypassPassThrough(lib, hsrTraced.links, hsrLookup, hsrLayout);
    expect(hsrBypassed).toHaveLength(8);
    expect(hsrBypassed.every((l) => l.kind === 'cross')).toBe(true);
    const hsrTrace: TopoTrace = {
      id: 't-hsr',
      name: 'C01-Row1-01 → C01-Row1-02',
      layoutId: hsrLayout.id,
      a: { assignmentId: hr1!.id },
      b: { assignmentId: hr2!.id },
      ...hsrTraced,
    };
    const hsrShownSvg = renderToStaticMarkup(
      <TraceView lib={lib} designs={hsrLookup} layout={hsrLayout} trace={hsrTrace} />,
    );
    expect(hsrShownSvg).toContain('6 devices · 17 cables · 24 ports');
    const hsrHiddenDraw = traceDrawing(lib, hsrLookup, hsrLayout, hsrTrace, new Set(), true);
    expect(hsrHiddenDraw.nodes.map((n) => n.label).sort()).toEqual(['SRV1', 'SRV1', 'SRV2', 'SRV2']);
    expect(hsrHiddenDraw.edges).toMatchObject([
      { cables: 4, count: 4, kinds: ['cross'] },
      { cables: 4, count: 4, kinds: ['cross'] },
    ]);

    // 2. Opposite-face cabled ports (without `crossRack`) AND group `cableId` tier-0 override on front group + spillover:
    //    - Bound run `SW1 osfp/1..4 -> PP1 mpo/5..8` placed AFTER `SRV1 any -> PP1 any x6` in `design.cables`,
    //      while `PP1` ALSO has `groupSettings: { mpo: { cableId: 'mpo12-smf' } }` (`slotBaseTier = 0` on `mpo`, `3` on `mpo-r`):
    //      First 4 cables of `SRV1` pair onto `mpo-r/5..8`, and remaining 2 cables spill onto `mpo/1..2` (`FRONT` before `REAR`)!
    const inRackPatch = newDesign('inrack-patch', 'In-Rack Patch', 'network-48ru-600', 'IRP');
    inRackPatch.placements.push(
      {
        ...newPlacement('srv1', 'gpu-server-8ru-4x800g', 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
        groupSettings: { be: { reach: 'DR4' } },
      },
      {
        ...newPlacement('srv2', 'gpu-server-8ru-4x800g', 'SRV2', { kind: 'rack', position: 9, face: 'front' }),
        groupSettings: { be: { reach: 'DR4' } },
      },
      {
        ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 20, face: 'front' }),
        groupSettings: { osfp: { reach: 'DR4' } },
      },
      {
        ...newPlacement('pp1', sameGenderMpoPanel.id, 'PP1', { kind: 'rack', position: 42, face: 'front' }),
        groupSettings: { mpo: { cableId: 'mpo12-smf' } },
      },
    );
    inRackPatch.cables = [
      {
        id: 'u-srv1-4',
        mediaId: 'mpo12-smf',
        from: [{ placementId: 'srv1', portRef: '' }],
        to: [{ placementId: 'pp1', portRef: '' }],
        route: 'left',
        quantity: 4,
      },
      {
        id: 'u-srv2-2',
        mediaId: 'mpo12-smf',
        from: [{ placementId: 'srv2', portRef: '' }],
        to: [{ placementId: 'pp1', portRef: '' }],
        route: 'left',
        quantity: 2,
      },
      ...[1, 2, 3, 4].map((i) => ({
        id: `b-sw-${i}`,
        mediaId: 'mpo12-smf',
        from: [{ placementId: 'sw1', portRef: `osfp/${i}`, connector: 1 }],
        to: [{ placementId: 'pp1', portRef: `mpo/${i + 4}`, connector: 1 }],
        route: 'right' as const,
        quantity: 1,
      })),
    ];

    expect(designIssues(lib, inRackPatch).count).toBe(0);
    const irpAsms = compatibleCableAssemblies(lib, inRackPatch);
    expect(irpAsms.filter((a) => a.runId === 'u-srv1-4').flatMap((a) => a.to.map((e) => e.portRef))).toEqual([
      'mpo-r/5',
      'mpo-r/6',
      'mpo-r/7',
      'mpo-r/8',
    ]);
    // Spillover (`u-srv2-2`) takes unpaired `FRONT` ports `mpo/1..2` (`slotRoleRank = 0`) before `REAR` `mpo-r/1..4`!
    expect(irpAsms.filter((a) => a.runId === 'u-srv2-2').flatMap((a) => a.to.map((e) => e.portRef))).toEqual([
      'mpo/1',
      'mpo/2',
    ]);
    const wiredPp1 = compatibleWiredLegsByPort(lib, inRackPatch, 'pp1');
    expect(wiredPp1.get('mpo-r/5')).toBe(1);
    expect(wiredPp1.get('mpo/1')).toBe(1);

    // Also verify single-run spillover (`Quantity = 6` on SW1 -> PP1 with `mpo/1..4` marked cross-rack):
    const spilloverSingleRun: RackDesign = {
      ...newDesign('spill-single', 'Spill Single', 'network-48ru-600'),
      placements: [
        {
          ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 20, face: 'front' }),
          groupSettings: { osfp: { reach: 'DR4' } },
        },
        newPlacement('pp1', sameGenderMpoPanel.id, 'PP1', { kind: 'rack', position: 42, face: 'front' }),
      ],
      crossRack: [1, 2, 3, 4].map((i) => ({ placementId: 'pp1', portRef: `mpo/${i}`, connector: 1 })),
      cables: [
        {
          id: 'c-spill-6',
          mediaId: 'mpo12-smf',
          from: [{ placementId: 'sw1', portRef: '' }],
          to: [{ placementId: 'pp1', portRef: '' }],
          route: 'left',
          quantity: 6,
        },
      ],
    };
    expect(compatibleCableAssemblies(lib, spilloverSingleRun).flatMap((a) => a.to.map((e) => e.portRef))).toEqual([
      'mpo-r/1',
      'mpo-r/2',
      'mpo-r/3',
      'mpo-r/4',
      'mpo/5',
      'mpo/6',
    ]);

    // 3. Multi-connector stacked pass-through ports (`connectorsPerPort: 6` on `2RU Sidepod Patch Panel`):
    //    Marking legs 3 and 4 of `mmc/2` as `cross-rack` pairs `Port: any` (`Quantity = 2`) onto `mmc-r/2` legs 3 and 4!
    const sidepodDesign = newDesign('spp-rack', 'Sidepod Rack', 'network-48ru-600-sidepods');
    sidepodDesign.placements.push(
      newPlacement('spp1', stackedSidepodPanel.id, 'SPP1', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
      newPlacement('fh1', 'fiber-housing-80xmmc16', 'FH1', { kind: 'rack', position: 40, face: 'front' }),
    );
    sidepodDesign.crossRack = [
      { placementId: 'spp1', portRef: 'mmc/2', connector: 3 },
      { placementId: 'spp1', portRef: 'mmc/2', connector: 4 },
    ];
    sidepodDesign.cables.push({
      id: 'c-spp-2',
      mediaId: 'mmc-smf',
      from: [{ placementId: 'fh1', portRef: '' }],
      to: [{ placementId: 'spp1', portRef: '' }],
      route: 'left',
      quantity: 2,
    });
    expect(isCompatibleCableRun(lib, sidepodDesign, sidepodDesign.cables[0]!)).toBe(true);
    expect(compatibleCableAssemblies(lib, sidepodDesign).flatMap((a) => a.to)).toEqual([
      { placementId: 'spp1', portRef: 'mmc-r/2', connector: 3 },
      { placementId: 'spp1', portRef: 'mmc-r/2', connector: 4 },
    ]);

    // 4. Genderless RJ45 pass-through coupler panel (`leg.index === undefined`):
    const rj45Design = newDesign('rj45-rack', 'RJ45 Rack', 'network-42ru-600');
    rj45Design.placements.push(
      newPlacement('sw1', 'switch-48x1g-4x100g-mgmt', 'SW1', { kind: 'rack', position: 20, face: 'front' }),
      newPlacement('pp1', rj45CouplerPanel.id, 'PP1', { kind: 'rack', position: 42, face: 'front' }),
    );
    rj45Design.crossRack = toggleCrossRack(
      rj45Design,
      [
        { placementId: 'pp1', portRef: 'rj45/3' },
        { placementId: 'pp1', portRef: 'rj45/4' },
      ],
      lib,
    ).crossRack;
    rj45Design.cables.push({
      id: 'c-rj45-2',
      mediaId: 'cat6a',
      from: [{ placementId: 'sw1', portRef: '' }],
      to: [{ placementId: 'pp1', portRef: '' }],
      route: 'left',
      quantity: 2,
    });
    expect(compatibleCableAssemblies(lib, rj45Design).flatMap((a) => a.to)).toEqual([
      { placementId: 'pp1', portRef: 'rj45-r/3' },
      { placementId: 'pp1', portRef: 'rj45-r/4' },
    ]);

    // 5. Same-run anti-self-loop guards (loopback `PP1 any -> PP1 any`, multi-plug Y-cable `[PP1 any, PP1 any]`, and `PP1 mpo/1 -> PP1 any`):
    const baseGuardDesign = newDesign('self-guard', 'Self Guard', 'network-42ru-600');
    baseGuardDesign.placements.push(
      {
        ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 20, face: 'front' }),
        groupSettings: { osfp: { reach: 'DR4' } },
      },
      newPlacement('pp1', sameGenderMpoPanel.id, 'PP1', { kind: 'rack', position: 42, face: 'front' }),
    );

    const loopGuard: RackDesign = {
      ...baseGuardDesign,
      cables: [
        {
          id: 'loop-pp1',
          mediaId: 'mpo12-smf',
          from: [{ placementId: 'pp1', portRef: '' }],
          to: [{ placementId: 'pp1', portRef: '' }],
          route: 'left',
          quantity: 2,
        },
      ],
    };
    expect(
      compatibleCableAssemblies(lib, loopGuard).map((a) => ({
        id: a.id,
        from: a.from.map((e) => e.portRef),
        to: a.to.map((e) => e.portRef),
      })),
    ).toEqual([
      { id: 'loop-pp1#1', from: ['mpo/1'], to: ['mpo/3'] },
      { id: 'loop-pp1#2', from: ['mpo/2'], to: ['mpo/4'] },
    ]);

    const yGuard: RackDesign = {
      ...baseGuardDesign,
      cables: [
        {
          id: 'y-pp1',
          mediaId: yCableMpo12.id,
          from: [{ placementId: 'sw1', portRef: '' }],
          to: [
            { placementId: 'pp1', portRef: '' },
            { placementId: 'pp1', portRef: '' },
          ],
          route: 'right',
          quantity: 1,
        },
      ],
    };
    expect(
      compatibleCableAssemblies(lib, yGuard).map((a) => ({
        from: a.from.map((e) => e.portRef),
        to: a.to.map((e) => e.portRef),
      })),
    ).toEqual([{ from: ['osfp/1'], to: ['mpo/1', 'mpo/2'] }]);

    const halfLoopGuard: RackDesign = {
      ...baseGuardDesign,
      cables: [
        {
          id: 'half-loop-pp1',
          mediaId: 'mpo12-smf',
          from: [{ placementId: 'pp1', portRef: 'mpo/1', connector: 1 }],
          to: [{ placementId: 'pp1', portRef: '' }],
          route: 'left',
          quantity: 1,
        },
      ],
    };
    expect(
      compatibleCableAssemblies(lib, halfLoopGuard).map((a) => ({
        from: a.from.map((e) => e.portRef),
        to: a.to.map((e) => e.portRef),
      })),
    ).toEqual([{ from: ['mpo/1'], to: ['mpo/2'] }]);
  });
});
