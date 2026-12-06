import { act } from 'react';
import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../catalog';
import { DevicesModule } from '../features/devices/devices-module';
import { OpticsModule } from '../features/optics/optics-module';
import { RacksModule } from '../features/racks/racks-module';
import { useAppStore } from '../state/store';
import { device, project } from '../test/builders';
import type { FakeElement } from '../test/dom';
import { click, clickButton, renderModule } from '../test/ui';

function TestShell() {
  const tab = useAppStore((s) => s.tab);
  return (
    <div>
      {tab === 'devices' && <DevicesModule />}
      {tab === 'optics' && <OpticsModule />}
      {tab === 'racks' && <RacksModule />}
    </div>
  );
}

describe('ItemTabs sidebar item selection and All items / Delete item navigation', () => {
  it('stays on Items (n) when clicking ← All items or deleting a vendor item opened from the sidebar across Devices, Optics & Cables, and Racks', async () => {
    const sw = device({ id: 'sw-400g', name: '32x400G Switch', category: 'switch' });
    const view = await renderModule(<TestShell />, {
      project: project({ devices: [sw] }),
      tab: 'devices',
      strictMode: true,
    });
    const { container } = view;

    const getSidebar = (): FakeElement => {
      const sb = container.querySelector('.sidebar-inner');
      expect(sb, 'sidebar-inner').not.toBeNull();
      return sb!;
    };

    const getInspector = (): FakeElement => {
      const ins = container.querySelector('.inspector-inner');
      expect(ins, 'inspector-inner').not.toBeNull();
      return ins!;
    };

    const activeInspectorTabs = (): string[] =>
      getInspector()
        .querySelector('.subtabs')!
        .querySelectorAll('button.active')
        .map((el) => el.textContent.trim());

    const inspectorSectionTitles = (): string[] =>
      getInspector()
        .querySelectorAll('.section-head h3')
        .map((el) => el.textContent.trim())
        .filter(Boolean);

    const clickExpandAll = () => {
      const btn = getSidebar().querySelector('button[aria-label="Expand all"]');
      expect(btn, 'Expand all button').not.toBeNull();
      click(btn!);
    };

    const expandSidebarItemCaret = (name: string) => {
      const row = getSidebar().queryAll(
        (el) =>
          el.classList.contains('sidebar-item') &&
          !el.classList.contains('sidebar-subitem') &&
          el.querySelector('.sidebar-item-name')?.textContent === name,
      )[0];
      expect(row, `parent sidebar row "${name}"`).toBeDefined();
      const caret = row!.querySelector('.caret');
      expect(caret, `caret on "${name}"`).not.toBeNull();
      if (caret!.textContent.trim() === '▸') {
        click(caret!);
      }
    };

    const clickSidebarParent = (name: string) => {
      const row = getSidebar().queryAll(
        (el) =>
          el.classList.contains('sidebar-item') &&
          !el.classList.contains('sidebar-subitem') &&
          el.querySelector('.sidebar-item-name')?.textContent === name,
      )[0];
      expect(row, `parent sidebar row "${name}"`).toBeDefined();
      click(row!);
    };

    const clickSidebarChild = (name: string) => {
      const row = getSidebar().queryAll(
        (el) =>
          el.classList.contains('sidebar-subitem') &&
          el.querySelector('.sidebar-item-name')?.textContent === name,
      )[0];
      expect(row, `child sidebar row "${name}"`).toBeDefined();
      click(row!);
    };

    const clickSidebarDelete = () => {
      const btn = getSidebar().querySelector('button[aria-label="Delete"]');
      expect(btn, 'sidebar Delete button').not.toBeNull();
      expect(btn!.disabled).toBe(false);
      click(btn!);
    };

    const swGenericLabel = `Generic ${sw.name}`;

    clickExpandAll();
    expandSidebarItemCaret(sw.name);
    clickSidebarChild(swGenericLabel);

    expect(activeInspectorTabs()).toEqual(['Items (1)']);
    expect(inspectorSectionTitles()).toEqual(['Item', 'Power & weight', 'Custom properties']);

    clickButton(getInspector(), '← All items');

    expect(activeInspectorTabs()).toEqual(['Items (1)']);
    expect(inspectorSectionTitles()).toEqual(['Items (1)']);
    expect(getInspector().queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '+ Item')).toHaveLength(1);

    clickButton(getInspector(), 'Item type');
    expect(activeInspectorTabs()).toEqual(['Item type']);
    expect(inspectorSectionTitles()).toContain('General');

    clickSidebarChild(swGenericLabel);
    expect(activeInspectorTabs()).toEqual(['Items (1)']);
    clickButton(getInspector(), '← All items');
    expect(activeInspectorTabs()).toEqual(['Items (1)']);
    expect(inspectorSectionTitles()).toEqual(['Items (1)']);

    act(() => {
      view.getState().upsert('variants', {
        id: `${sw.id}-sku-100`,
        name: 'Acme SKU-100',
        target: 'device',
        itemId: sw.id,
        vendor: 'Acme',
        model: 'SKU-100',
        properties: {},
      });
      view.getState().upsert('variants', {
        id: `${sw.id}-sku-200`,
        name: 'Acme SKU-200',
        target: 'device',
        itemId: sw.id,
        vendor: 'Acme',
        model: 'SKU-200',
        properties: {},
      });
    });

    clickSidebarChild('Acme SKU-100');
    expect(activeInspectorTabs()).toEqual(['Items (3)']);
    clickButton(getInspector(), 'Item type');
    expect(activeInspectorTabs()).toEqual(['Item type']);
    expect(view.getState().selected.devices).toBe(sw.id);

    clickSidebarChild('Acme SKU-100');
    expect(activeInspectorTabs()).toEqual(['Items (3)']);
    clickButton(getInspector(), '✕ Delete item');
    expect(activeInspectorTabs()).toEqual(['Items (2)']);
    expect(inspectorSectionTitles()).toEqual(['Items (2)']);

    clickButton(getInspector(), 'Item type');
    expect(activeInspectorTabs()).toEqual(['Item type']);
    clickSidebarChild('Acme SKU-200');
    expect(activeInspectorTabs()).toEqual(['Items (2)']);
    clickSidebarDelete();
    expect(activeInspectorTabs()).toEqual(['Items (1)']);
    expect(inspectorSectionTitles()).toEqual(['Items (1)']);

    act(() => {
      view.getState().setTab('optics');
    });
    const optic = BUILTIN_CATALOG.optics[0]!;
    const opticGenericLabel = `Generic ${optic.name}`;

    clickExpandAll();
    expandSidebarItemCaret(optic.name);
    clickSidebarChild(opticGenericLabel);

    expect(activeInspectorTabs()).toEqual(['Items (1)']);
    expect(inspectorSectionTitles()).toEqual(['Item', 'Power', 'Custom properties']);

    clickButton(getInspector(), '← All items');

    expect(activeInspectorTabs()).toEqual(['Items (1)']);
    expect(inspectorSectionTitles()).toEqual(['Items (1)']);
    expect(getInspector().queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '+ Item')).toHaveLength(1);

    clickSidebarParent(optic.name);
    clickButton(getInspector(), 'Item type');
    expect(activeInspectorTabs()).toEqual(['Item type']);
    expect(inspectorSectionTitles()).toContain('General');

    act(() => {
      view.getState().upsert('variants', {
        id: `${optic.id}-sku-100`,
        name: 'Acme OPT-100',
        target: 'optic',
        itemId: optic.id,
        vendor: 'Acme',
        model: 'OPT-100',
        properties: {},
      });
    });

    clickSidebarChild('Acme OPT-100');
    expect(activeInspectorTabs()).toEqual(['Items (2)']);
    clickButton(getInspector(), '✕ Delete item');
    expect(activeInspectorTabs()).toEqual(['Items (1)']);
    expect(inspectorSectionTitles()).toEqual(['Items (1)']);

    const cable = BUILTIN_CATALOG.cableMedia[0]!;
    const cableGenericLabel = `Generic ${cable.name}`;
    expandSidebarItemCaret(cable.name);
    clickSidebarChild(cableGenericLabel);
    expect(activeInspectorTabs()).toEqual(['Items (1)']);
    clickButton(getInspector(), '← All items');
    expect(activeInspectorTabs()).toEqual(['Items (1)']);
    expect(inspectorSectionTitles()).toEqual(['Items (1)']);

    act(() => {
      view.getState().setTab('racks');
    });
    const rack = BUILTIN_CATALOG.racks[0]!;
    const rackGenericLabel = `Generic ${rack.name}`;

    clickExpandAll();
    expandSidebarItemCaret(rack.name);
    clickSidebarChild(rackGenericLabel);

    expect(activeInspectorTabs()).toEqual(['Items (1)']);
    expect(inspectorSectionTitles()).toEqual(['Item', 'Custom properties']);

    clickButton(getInspector(), '← All items');

    expect(activeInspectorTabs()).toEqual(['Items (1)']);
    expect(inspectorSectionTitles()).toEqual(['Items (1)']);
    expect(getInspector().queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '+ Item')).toHaveLength(1);

    clickButton(getInspector(), 'Item type');
    expect(activeInspectorTabs()).toEqual(['Item type']);
    expect(inspectorSectionTitles()).toContain('General');

    act(() => {
      view.getState().upsert('variants', {
        id: `${rack.id}-sku-100`,
        name: 'Acme RK-100',
        target: 'rack',
        itemId: rack.id,
        vendor: 'Acme',
        model: 'RK-100',
        properties: {},
      });
    });

    clickSidebarChild('Acme RK-100');
    expect(activeInspectorTabs()).toEqual(['Items (2)']);
    clickButton(getInspector(), '✕ Delete item');
    expect(activeInspectorTabs()).toEqual(['Items (1)']);
    expect(inspectorSectionTitles()).toEqual(['Items (1)']);
  });
});
