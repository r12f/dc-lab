import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../catalog';
import { DESIGN_SCHEMA } from '../domain/design/types';
import { ITEM_SCHEMA } from '../domain/items/types';
import { newLayout } from '../domain/layout/factory';
import { TOPOLOGY_SCHEMA } from '../domain/topo/virtual';
import { projectFiles } from '../io/gateway';
import { project, rackDesign } from '../test/builders';
import { click, renderModule } from '../test/ui';
import { TopBar } from './top-bar';

const origOpenFile = projectFiles.openFile;

afterEach(() => {
  projectFiles.openFile = origOpenFile;
});

describe('TopBar standalone Open and New actions', () => {
  it('navigates to designer, layout, topo, and vendor item on standalone Open and clears catalog selections on New', async () => {
    const view = await renderModule(<TopBar />, { project: project(), tab: 'devices' });
    const { container, getState } = view;

    const standaloneCases = [
      {
        name: 'design-v1.json',
        json: JSON.stringify({
          ...rackDesign({ id: 'leaf-rack', name: 'Leaf Rack', templateId: BUILTIN_CATALOG.racks[0]!.id }),
          schema: DESIGN_SCHEMA,
        }),
        tab: 'designer' as const,
        sel: 'leaf-rack',
      },
      {
        name: 'design-alias.json',
        json: JSON.stringify({
          ...rackDesign({ id: 'spine-rack', name: 'Spine Rack', templateId: BUILTIN_CATALOG.racks[0]!.id }),
          schema: 'dc-lab/design@1',
        }),
        tab: 'designer' as const,
        sel: 'spine-rack',
      },
      {
        name: 'hall-layout.json',
        json: JSON.stringify(newLayout('hall-1', 'Hall 1')),
        tab: 'layout' as const,
        sel: 'hall-1',
      },
      {
        name: 'fabric-topo.json',
        json: JSON.stringify({
          schema: TOPOLOGY_SCHEMA,
          id: 'pod-topo',
          name: 'Pod Topo',
          source: 'device_set_groups: {}\ntopo: []\n',
        }),
        tab: 'topo' as const,
        sel: 'pod-topo',
      },
      {
        name: 'vendor-item.json',
        json: JSON.stringify({
          schema: ITEM_SCHEMA,
          id: 'acme-sw-item',
          name: 'Acme SKU-1',
          target: 'device',
          itemId: 'test-switch',
          vendor: 'Acme',
          model: 'SKU-1',
          properties: { 'property-1': 'Pod-A' },
        }),
        tab: 'devices' as const,
        sel: 'item:acme-sw-item',
      },
    ];

    for (const c of standaloneCases) {
      projectFiles.openFile = async () => ({
        ref: { name: c.name } as never,
        text: c.json,
      });
      const menu = container.querySelector('.project-menu')!;
      click(menu.querySelector('[aria-label="Open menu"]')!);
      await act(async () => {
        const openItem = menu.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('Open file…'))[0]!;
        openItem.click();
      });
      expect(getState().tab).toBe(c.tab);
      expect(getState().selected[c.tab]).toBe(c.sel);
    }

    act(() => {
      getState().select('devices', 'custom-sw');
      getState().select('racks', BUILTIN_CATALOG.racks[0]!.id);
      getState().select('optics', `optic:${BUILTIN_CATALOG.optics[0]!.id}`);
    });
    const newBtn = container
      .querySelector('.project-menu')!
      .queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'New')[0]!;
    click(newBtn);

    expect(getState().selected.devices).toBeUndefined();
    expect(getState().selected.racks).toBeUndefined();
    expect(getState().selected.optics).toBeUndefined();
  });
});
