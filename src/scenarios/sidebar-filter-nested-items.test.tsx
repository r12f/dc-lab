import { describe, expect, it, vi } from 'vitest';
import { BUILTIN_CATALOG } from '../catalog';
import { assignTiles } from '../domain/layout/assign';
import { addColo } from '../domain/layout/colos';
import { newLayout, newRow } from '../domain/layout/factory';
import { updateColo } from '../domain/layout/types';
import { DevicesModule } from '../features/devices/devices-module';
import { LayoutModule } from '../features/layout/layout-module';
import { OpticsModule } from '../features/optics/optics-module';
import { RacksModule } from '../features/racks/racks-module';
import { device, library, project, rackDesign } from '../test/builders';
import type { FakeElement } from '../test/dom';
import { click, renderModule, setInputValue } from '../test/ui';

function sidebarFilterInput(container: FakeElement): FakeElement {
  const input = container.querySelector('.sidebar-filter input');
  expect(input, 'Expected sidebar filter input').not.toBeNull();
  return input!;
}

function sidebarItemRowsText(container: FakeElement): string[] {
  const list = container.querySelector('.sidebar-list');
  expect(list, 'Expected .sidebar-list').not.toBeNull();
  return list!.querySelectorAll('.sidebar-item').map((el) => el.textContent);
}

describe('Module sidebars narrow nested sub-items and reject cross-child multi-term queries', () => {
  it('narrows DC Layout colo sub-items by colo name, row name, rack label, and DC+colo terms while rejecting C01 C04', async () => {
    const design = rackDesign({
      id: 'new-rack-design',
      name: 'New rack design',
      templateId: BUILTIN_CATALOG.racks[0]!.id,
      abbr: 'NRD',
    });
    const lib = library();
    const designs = (id: string) => (id === design.id ? design : undefined);

    let dc = newLayout('dc-layout', 'New DC layout');
    dc = addColo(dc).layout;
    dc = addColo(dc).layout;
    dc = addColo(dc).layout;
    const c02 = dc.colos.find((c) => c.name === 'C02')!;
    const row1 = newRow('row-1', 'Row 1');
    dc = updateColo(dc, c02.id, (c) => ({ ...c, rows: [row1], sequence: [row1.id] }));
    dc = assignTiles(lib, designs, dc, [{ rowId: row1.id, tile: 0 }], design.id).layout;
    expect(dc.assignments.map((a) => a.label)).toEqual(['C02-Row1-01']);

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { container } = await renderModule(<LayoutModule />, {
        project: project({ rackDesigns: [design], layouts: [dc] }),
        selected: { layout: dc.id },
      });

      expect(sidebarItemRowsText(container)).toEqual([
        '▾New DC layout1 racks',
        'C010 racks',
        'C021 racks',
        'C030 racks',
        'C040 racks',
      ]);

      const filterInput = sidebarFilterInput(container);

      for (const q of ['C02-Row1-01', 'C02', 'Row 1', 'New DC C02']) {
        setInputValue(filterInput, q);
        expect(sidebarItemRowsText(container), q).toEqual(['▾New DC layout1 racks', 'C021 racks']);
      }

      setInputValue(filterInput, '');
      click(container.querySelector('button[aria-label="Collapse all"]')!);
      expect(sidebarItemRowsText(container)).toEqual(['▸New DC layout1 racks']);

      setInputValue(filterInput, 'C02-Row1-01');
      expect(sidebarItemRowsText(container)).toEqual(['▾New DC layout1 racks', 'C021 racks']);

      setInputValue(filterInput, 'New DC layout');
      expect(sidebarItemRowsText(container)).toEqual(['▸New DC layout1 racks']);
      click(container.querySelector('.caret')!);
      expect(sidebarItemRowsText(container)).toEqual([
        '▾New DC layout1 racks',
        'C010 racks',
        'C021 racks',
        'C030 racks',
        'C040 racks',
      ]);

      setInputValue(filterInput, 'C01 C04');
      expect(sidebarItemRowsText(container)).toEqual([]);
      expect(container.textContent).toContain('No matches.');
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });

  it('narrows vendor SKU sub-items and rejects cross-child queries across Devices, Optics & Cables, and Racks', async () => {
    const sw = device({
      id: 'switch-800g',
      name: '64x800G OSFP Switch (2PSU)',
      category: 'switch',
      height: { units: 2, system: 'RU' },
    });
    const optic = BUILTIN_CATALOG.optics[0]!;
    const cable = BUILTIN_CATALOG.cableMedia[0]!;
    const rack = BUILTIN_CATALOG.racks[0]!;

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const view = await renderModule(<DevicesModule />, {
        project: project({
          devices: [sw],
          variants: [
            { id: `${sw.id}-item`, name: 'Acme ASW-800', target: 'device', itemId: sw.id, vendor: 'Acme', model: 'ASW-800', properties: {} },
            { id: `${sw.id}-item-2`, name: 'Beta BSW-800', target: 'device', itemId: sw.id, vendor: 'Beta', model: 'BSW-800', properties: {} },
            { id: `${optic.id}-item`, name: 'VendorA OPT-100', target: 'optic', itemId: optic.id, vendor: 'VendorA', model: 'OPT-100', properties: {} },
            { id: `${optic.id}-item-2`, name: 'VendorB OPT-200', target: 'optic', itemId: optic.id, vendor: 'VendorB', model: 'OPT-200', properties: {} },
            { id: `${cable.id}-item`, name: 'VendorA CAB-100', target: 'cable', itemId: cable.id, vendor: 'VendorA', model: 'CAB-100', properties: {} },
            { id: `${cable.id}-item-2`, name: 'VendorB CAB-200', target: 'cable', itemId: cable.id, vendor: 'VendorB', model: 'CAB-200', properties: {} },
            { id: `${rack.id}-item`, name: 'VendorA RK-100', target: 'rack', itemId: rack.id, vendor: 'VendorA', model: 'RK-100', properties: {} },
            { id: `${rack.id}-item-2`, name: 'VendorB RK-200', target: 'rack', itemId: rack.id, vendor: 'VendorB', model: 'RK-200', properties: {} },
          ],
        }),
        selected: { devices: sw.id },
      });
      const { container } = view;

      let filterInput = sidebarFilterInput(container);

      for (const q of ['BSW-800', `${sw.name.split(' ')[0]} BSW-800`]) {
        setInputValue(filterInput, q);
        expect(sidebarItemRowsText(container), q).toEqual([`▾${sw.name}2RU`, 'Beta BSW-800']);
      }

      setInputValue(filterInput, sw.name);
      expect(sidebarItemRowsText(container)).toEqual([`▸${sw.name}2RU`]);
      const swCaret = container.querySelector('.sidebar-item .caret')!;
      click(swCaret);
      expect(sidebarItemRowsText(container)).toEqual([
        `▾${sw.name}2RU`,
        `Generic ${sw.name}generic`,
        'Acme ASW-800',
        'Beta BSW-800',
      ]);

      setInputValue(filterInput, 'Acme Beta');
      expect(sidebarItemRowsText(container)).toEqual([]);
      expect(container.textContent).toContain('No matches.');

      view.rerender(<OpticsModule />);
      filterInput = sidebarFilterInput(container);

      setInputValue(filterInput, 'OPT-200');
      expect(container.querySelectorAll('.sidebar-subitem').map((el) => el.textContent)).toEqual(['VendorB OPT-200']);

      setInputValue(filterInput, 'CAB-200');
      expect(container.querySelectorAll('.sidebar-subitem').map((el) => el.textContent)).toEqual(['VendorB CAB-200']);

      setInputValue(filterInput, 'VendorA VendorB');
      expect(sidebarItemRowsText(container)).toEqual([]);
      expect(container.textContent).toContain('No matches.');

      view.rerender(<RacksModule />);
      filterInput = sidebarFilterInput(container);

      setInputValue(filterInput, 'RK-200');
      expect(container.querySelectorAll('.sidebar-subitem').map((el) => el.textContent)).toEqual(['VendorB RK-200']);

      setInputValue(filterInput, 'VendorA VendorB');
      expect(sidebarItemRowsText(container)).toEqual([]);
      expect(container.textContent).toContain('No matches.');
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });
});
