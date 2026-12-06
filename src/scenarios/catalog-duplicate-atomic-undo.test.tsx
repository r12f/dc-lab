import { act } from 'react';
import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../catalog';
import { genericVariantId } from '../domain/items/types';
import { newLayout } from '../domain/layout/factory';
import { newPropertyDef } from '../domain/properties/properties';
import { device, project } from '../test/builders';
import { click, clickButton, findByLabel, renderModule, setInputValue } from '../test/ui';

describe('Atomic catalog item Duplicate + Undo/Redo across Devices, Optics & Cables, and Racks', () => {
  it('commits Duplicate of catalog items with vendor SKUs and Generic custom properties as one atomic undo/redo step', async () => {
    const baseLayout = newLayout('l1', 'Layout 1');
    const sw = device({
      id: 'test-switch',
      name: 'Test 800G Switch',
      breakoutProfiles: [
        { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
        { id: 'all-2x400g', name: 'All 2x400G', groupDefaults: { data: { mode: '2x400G', reach: '2xDR4+' } }, overrides: {} },
      ],
    });

    const view = await renderModule(
      async () => {
        const [
          { useAppStore },
          { useLibrary },
          { useDesignLookup },
          { DevicesModule },
          { OpticsModule },
          { RacksModule },
          { LayoutToolbar },
          { useLayoutEditor },
          { useLayoutShortcuts },
        ] = await Promise.all([
          import('../state/store'),
          import('../state/use-library'),
          import('../state/use-designs'),
          import('../features/devices/devices-module'),
          import('../features/optics/optics-module'),
          import('../features/racks/racks-module'),
          import('../features/layout/layout-toolbar'),
          import('../features/layout/use-layout-editor'),
          import('../features/layout/use-layout-shortcuts'),
        ]);

        function LayoutUndoControls() {
          const lib = useLibrary();
          const designs = useDesignLookup();
          const layout = useAppStore((s) => s.project.layouts[0]) ?? baseLayout;
          const editor = useLayoutEditor(lib, designs, layout);
          useLayoutShortcuts(editor, undefined, () => {}, true);
          return <LayoutToolbar layout={layout} editor={editor} dcOverview onSelect={() => {}} />;
        }

        function TestShell() {
          const tab = useAppStore((s) => s.tab);
          return (
            <div>
              {tab === 'layout' && <LayoutUndoControls />}
              {tab === 'devices' && <DevicesModule />}
              {tab === 'optics' && <OpticsModule />}
              {tab === 'racks' && <RacksModule />}
            </div>
          );
        }

        return <TestShell />;
      },
      {
        project: project({
          layouts: [baseLayout],
          devices: [sw],
          propertyDefs: [{ ...newPropertyDef('asset-tag', 'Asset Tag', ['device', 'rack', 'optic', 'cable']), showInBom: true }],
          variants: [
            {
              id: genericVariantId(sw.id),
              name: `Generic ${sw.name}`,
              target: 'device',
              itemId: sw.id,
              vendor: 'Generic',
              model: sw.name,
              properties: { 'asset-tag': 'AT-SW-GENERIC' },
            },
          ],
        }),
        tab: 'devices',
        selected: { layout: baseLayout.id },
      },
    );

    const { doc, container, getState } = view;
    const switchTab = (tab: 'devices' | 'optics' | 'racks' | 'layout') => {
      act(() => getState().setTab(tab));
    };
    const clickSidebarDuplicate = () => {
      const btn = container.querySelector('button[aria-label="Duplicate"]')!;
      expect(btn.disabled).toBe(false);
      click(btn);
    };
    const selectSidebarRow = (name: string) => {
      const row = container.queryAll(
        (el) =>
          el.classList.contains('sidebar-item') &&
          el.queryAll((s) => s.classList.contains('sidebar-item-name') && s.textContent === name).length > 0,
      )[0];
      expect(row, `sidebar row "${name}"`).toBeDefined();
      click(row!);
    };
    const hasSidebarRow = (name: string) =>
      container.queryAll(
        (el) =>
          el.classList.contains('sidebar-item') &&
          el.queryAll((s) => s.classList.contains('sidebar-item-name') && s.textContent === name).length > 0,
      ).length > 0;

    // A. Devices: project switch with Generic custom property + 2 vendor SKUs
    const swCopyName = `${sw.name} (copy)`;
    const swCopyId = `${sw.id}-copy`;

    selectSidebarRow(sw.name);
    clickButton(container, 'Items (1)');

    clickButton(container, '+ Item');
    setInputValue(findByLabel(container, 'Vendor', 'input', { exact: true })!, 'VendorA');
    setInputValue(findByLabel(container, 'Model / Vendor PN', 'input', { exact: true })!, 'SKU-SW-A');
    setInputValue(findByLabel(container, 'Asset Tag · BOM', 'input', { exact: true })!, 'AT-SW-A');
    clickButton(container, '← All items');

    clickButton(container, '+ Item');
    setInputValue(findByLabel(container, 'Vendor', 'input', { exact: true })!, 'VendorB');
    setInputValue(findByLabel(container, 'Model / Vendor PN', 'input', { exact: true })!, 'SKU-SW-B');
    setInputValue(findByLabel(container, 'Asset Tag · BOM', 'input', { exact: true })!, 'AT-SW-B');

    selectSidebarRow(sw.name);
    expect(container.textContent).toContain('Items (3)');
    const pastBeforeSwDup = getState().past.length;
    clickSidebarDuplicate();

    expect(getState().past.length).toBe(pastBeforeSwDup + 1);
    expect(getState().selected.devices).toBe(swCopyId);
    expect(hasSidebarRow(swCopyName)).toBe(true);
    expect(container.textContent).toContain('Items (3)');
    expect(getState().project.variants.filter((v) => v.itemId === swCopyId)).toHaveLength(3);

    switchTab('layout');
    const undoBtn = container.querySelector('button[title="Undo (Ctrl+Z)"]')!;
    expect(undoBtn.disabled).toBe(false);
    click(undoBtn);

    expect(getState().project.devices.some((d) => d.id === swCopyId)).toBe(false);
    expect(getState().project.variants.filter((v) => v.itemId === swCopyId)).toHaveLength(0);
    expect(getState().selected.devices).toBeUndefined();

    switchTab('devices');
    expect(hasSidebarRow(swCopyName)).toBe(false);
    selectSidebarRow(sw.name);
    expect(container.textContent).toContain('Items (3)');

    switchTab('layout');
    act(() => doc.defaultView.dispatch('keydown', { key: 'y', ctrlKey: true }));
    expect(getState().project.devices.some((d) => d.id === swCopyId)).toBe(true);
    expect(getState().project.variants.filter((v) => v.itemId === swCopyId)).toHaveLength(3);
    expect(getState().selected.devices).toBe(swCopyId);

    switchTab('devices');
    expect(hasSidebarRow(swCopyName)).toBe(true);
    expect(
      getState()
        .project.variants.filter((v) => v.itemId === swCopyId)
        .map((v) => [v.vendor, v.model, v.properties?.['asset-tag']]),
    ).toEqual([
      ['Generic', swCopyName, 'AT-SW-GENERIC'],
      ['VendorA', 'SKU-SW-A', 'AT-SW-A'],
      ['VendorB', 'SKU-SW-B', 'AT-SW-B'],
    ]);

    // B. Optics & Cables: optic (Duplicate) and cable (Duplicate to edit)
    const optic = BUILTIN_CATALOG.optics[0]!;
    const opticCopyId = `${optic.id}-copy`;
    const opticCopyName = `${optic.name} (copy)`;
    act(() => {
      getState().setBuiltinProperty(genericVariantId(optic.id), 'asset-tag', 'AT-OP-GENERIC');
      getState().upsert('variants', {
        id: `${optic.id}-sku-a`,
        name: 'VendorA SKU-OP-A',
        target: 'optic',
        itemId: optic.id,
        vendor: 'VendorA',
        model: 'SKU-OP-A',
        specs: { typicalW: 14 },
        properties: { 'asset-tag': 'AT-OP-A' },
      });
      getState().upsert('variants', {
        id: `${optic.id}-sku-b`,
        name: 'VendorB SKU-OP-B',
        target: 'optic',
        itemId: optic.id,
        vendor: 'VendorB',
        model: 'SKU-OP-B',
        specs: { typicalW: 15 },
        properties: { 'asset-tag': 'AT-OP-B' },
      });
    });

    switchTab('optics');
    click(container.querySelector('button[aria-label="Expand all"]')!);
    selectSidebarRow(optic.name);
    expect(container.textContent).toContain('Items (3)');
    const pastBeforeOpticDup = getState().past.length;
    clickSidebarDuplicate();

    expect(getState().past.length).toBe(pastBeforeOpticDup + 1);
    expect(getState().selected.optics).toBe(`optic:${opticCopyId}`);
    expect(hasSidebarRow(opticCopyName)).toBe(true);
    expect(getState().project.variants.filter((v) => v.itemId === opticCopyId)).toHaveLength(3);

    switchTab('layout');
    act(() => doc.defaultView.dispatch('keydown', { key: 'z', ctrlKey: true }));
    expect(getState().project.optics.some((o) => o.id === opticCopyId)).toBe(false);
    expect(getState().project.variants.filter((v) => v.itemId === opticCopyId)).toHaveLength(0);
    expect(getState().selected.optics).toBeUndefined();

    act(() => doc.defaultView.dispatch('keydown', { key: 'Z', ctrlKey: true, shiftKey: true }));
    expect(getState().project.optics.some((o) => o.id === opticCopyId)).toBe(true);
    expect(getState().project.variants.filter((v) => v.itemId === opticCopyId)).toHaveLength(3);
    expect(getState().selected.optics).toBe(`optic:${opticCopyId}`);

    const cable = BUILTIN_CATALOG.cableMedia[0]!;
    const cableCopyId = `${cable.id}-copy`;
    const cableCopyName = `${cable.name} (copy)`;
    act(() => {
      getState().setBuiltinProperty(genericVariantId(cable.id), 'asset-tag', 'AT-CB-GENERIC');
      getState().upsert('variants', {
        id: `${cable.id}-sku-a`,
        name: 'VendorA SKU-CB-A',
        target: 'cable',
        itemId: cable.id,
        vendor: 'VendorA',
        model: 'SKU-CB-A',
        properties: { 'asset-tag': 'AT-CB-A' },
      });
      getState().upsert('variants', {
        id: `${cable.id}-sku-b`,
        name: 'VendorB SKU-CB-B',
        target: 'cable',
        itemId: cable.id,
        vendor: 'VendorB',
        model: 'SKU-CB-B',
        properties: { 'asset-tag': 'AT-CB-B' },
      });
    });

    switchTab('optics');
    click(container.querySelector('button[aria-label="Expand all"]')!);
    selectSidebarRow(cable.name);
    const pastBeforeCableDup = getState().past.length;
    clickButton(container, 'Duplicate to edit');

    expect(getState().past.length).toBe(pastBeforeCableDup + 1);
    expect(getState().selected.optics).toBe(`cable:${cableCopyId}`);
    expect(hasSidebarRow(cableCopyName)).toBe(true);
    expect(getState().project.variants.filter((v) => v.itemId === cableCopyId)).toHaveLength(3);

    switchTab('layout');
    act(() => doc.defaultView.dispatch('keydown', { key: 'z', ctrlKey: true }));
    expect(getState().project.cableMedia.some((c) => c.id === cableCopyId)).toBe(false);
    expect(getState().project.variants.filter((v) => v.itemId === cableCopyId)).toHaveLength(0);
    expect(getState().selected.optics).toBeUndefined();

    act(() => doc.defaultView.dispatch('keydown', { key: 'y', ctrlKey: true }));
    expect(getState().project.cableMedia.some((c) => c.id === cableCopyId)).toBe(true);
    expect(getState().project.variants.filter((v) => v.itemId === cableCopyId)).toHaveLength(3);
    expect(getState().selected.optics).toBe(`cable:${cableCopyId}`);

    // C. Racks: built-in rack frame with Generic custom property + 2 SKUs
    const rack = BUILTIN_CATALOG.racks[0]!;
    const rackCopyId = `${rack.id}-copy`;
    const rackCopyName = `${rack.name} (copy)`;
    act(() => {
      getState().setBuiltinProperty(genericVariantId(rack.id), 'asset-tag', 'AT-RK-GENERIC');
      getState().upsert('variants', {
        id: `${rack.id}-sku-a`,
        name: 'VendorA SKU-RK-A',
        target: 'rack',
        itemId: rack.id,
        vendor: 'VendorA',
        model: 'SKU-RK-A',
        properties: { 'asset-tag': 'AT-RK-A' },
      });
      getState().upsert('variants', {
        id: `${rack.id}-sku-b`,
        name: 'VendorB SKU-RK-B',
        target: 'rack',
        itemId: rack.id,
        vendor: 'VendorB',
        model: 'SKU-RK-B',
        properties: { 'asset-tag': 'AT-RK-B' },
      });
    });

    switchTab('racks');
    selectSidebarRow(rack.name);
    expect(container.textContent).toContain('Items (3)');
    const pastBeforeRackDup = getState().past.length;
    clickSidebarDuplicate();

    expect(getState().past.length).toBe(pastBeforeRackDup + 1);
    expect(getState().selected.racks).toBe(rackCopyId);
    expect(hasSidebarRow(rackCopyName)).toBe(true);
    expect(getState().project.variants.filter((v) => v.itemId === rackCopyId)).toHaveLength(3);

    switchTab('layout');
    act(() => doc.defaultView.dispatch('keydown', { key: 'z', ctrlKey: true }));
    expect(getState().project.racks.some((r) => r.id === rackCopyId)).toBe(false);
    expect(getState().project.variants.filter((v) => v.itemId === rackCopyId)).toHaveLength(0);
    expect(getState().selected.racks).toBeUndefined();

    switchTab('racks');
    expect(hasSidebarRow(rackCopyName)).toBe(false);

    switchTab('layout');
    act(() => doc.defaultView.dispatch('keydown', { key: 'y', ctrlKey: true }));
    expect(getState().project.racks.some((r) => r.id === rackCopyId)).toBe(true);
    expect(getState().project.variants.filter((v) => v.itemId === rackCopyId)).toHaveLength(3);
    expect(getState().selected.racks).toBe(rackCopyId);
  });
});
