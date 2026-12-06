import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TopBar } from '../app/top-bar';
import { BUILTIN_CATALOG } from '../catalog';
import { genericVariantId, type ItemVariant } from '../domain/items/types';
import { newPropertyDef } from '../domain/properties/properties';
import { DeviceInspector } from '../features/devices/device-inspector';
import { ItemVariantEditor } from '../features/items/item-variant-editor';
import { useItemVariants } from '../features/items/use-item-variants';
import { CableInspector } from '../features/optics/cable-inspector';
import { OpticInspector } from '../features/optics/optic-inspector';
import { RackInspector } from '../features/racks/rack-inspector';
import * as downloadMod from '../io/download';
import { projectFiles } from '../io/gateway';
import { useLibrary } from '../state/use-library';
import { device, library, project, rackFrame } from '../test/builders';
import { click, clickButton, renderModule } from '../test/ui';

const origOpenFile = projectFiles.openFile;

afterEach(() => {
  projectFiles.openFile = origOpenFile;
  vi.restoreAllMocks();
});

function GenericItemHarness({ itemId, itemTypeName }: { itemId: string; itemTypeName: string }) {
  const lib = useLibrary();
  const commands = useItemVariants(lib);
  const variant = lib.variants.defaultOf(itemId);
  if (!variant) return null;
  const builtin = lib.devices.sourceOf(itemId) === 'builtin';
  return (
    <ItemVariantEditor
      lib={lib}
      variant={variant}
      itemTypeName={itemTypeName}
      readOnly={commands.isReadOnly(variant, builtin)}
      commands={commands}
    />
  );
}

describe('Standalone exported JSON round-trip across inspectors and TopBar Open', () => {
  it('preserves custom property definitions across Export device/rack/optic/cable JSON -> Open, keeps Generic non-deletable, and navigates to the opened item', async () => {
    const downloads: { filename: string; text: string }[] = [];
    vi.spyOn(downloadMod, 'downloadText').mockImplementation((filename, text) => {
      downloads.push({ filename, text });
    });

    const sw = device({ id: 'new-switch', name: 'Acme Edge Switch' });
    const customRack = rackFrame({ id: 'new-rack', name: 'Acme Open Rack' });
    const customOptic = { ...structuredClone(BUILTIN_CATALOG.optics[0]!), id: 'new-optic', name: 'Acme 800G Optic' };
    const customCable = { ...structuredClone(BUILTIN_CATALOG.cableMedia[0]!), id: 'new-cable', name: 'Acme DAC Cable' };

    const genericProp = (target: ItemVariant['target'], itemId: string, itemName: string, val: string): ItemVariant => ({
      id: genericVariantId(itemId),
      name: `Generic ${itemName}`,
      target,
      itemId,
      vendor: 'Generic',
      model: itemName,
      properties: { 'property-1': val },
    });

    const initialProj = project({
      devices: [sw],
      racks: [customRack],
      optics: [customOptic],
      cableMedia: [customCable],
      propertyDefs: [{ ...newPropertyDef('property-1', 'Zone', ['device', 'rack', 'optic', 'cable']), showInBom: true }],
      variants: [
        genericProp('device', 'new-switch', 'Acme Edge Switch', 'Hall-A'),
        genericProp('rack', 'new-rack', 'Acme Open Rack', 'Row-B'),
        genericProp('optic', 'new-optic', 'Acme 800G Optic', 'Cage-1'),
        genericProp('cable', 'new-cable', 'Acme DAC Cable', 'Tray-2'),
      ],
    });
    const libBeforeExport = library(initialProj);

    const view = await renderModule(
      <>
        <TopBar />
        <DeviceInspector
          lib={libBeforeExport}
          device={libBeforeExport.devices.get('new-switch')!}
          onChange={() => {}}
          onProfileChange={() => {}}
          selectedPorts={new Set()}
          onSelectPorts={() => {}}
        />
        <RackInspector
          lib={libBeforeExport}
          variants={{
            save: () => {},
            add: () => '',
            duplicate: () => '',
            del: () => {},
            canDelete: () => false,
            isReadOnly: () => false,
          }}
          rack={libBeforeExport.racks.get('new-rack')!}
          readOnly={false}
          onChange={() => {}}
          onDuplicate={() => {}}
          onSelectElement={() => {}}
        />
        <OpticInspector
          optic={libBeforeExport.optics.get('new-optic')!}
          readOnly={false}
          onChange={() => {}}
          onDuplicate={() => {}}
        />
        <CableInspector
          cable={libBeforeExport.cableMedia.get('new-cable')!}
          readOnly={false}
          onChange={() => {}}
          onDuplicate={() => {}}
        />
      </>,
      { project: initialProj, tab: 'devices' },
    );

    const { container, getState } = view;
    for (const label of ['Export device JSON', 'Export rack JSON', 'Export optic JSON', 'Export cable JSON']) {
      clickButton(container, label);
    }
    expect(downloads.map((d) => d.filename)).toEqual(['new-switch.json', 'new-rack.json', 'new-optic.json', 'new-cable.json']);

    act(() => {
      getState().select('devices', 'stale-device');
      getState().setTab('designer');
    });

    const clickOpenFile = async () => {
      const menu = container.querySelector('.project-menu')!;
      click(menu.querySelector('[aria-label="Open menu"]')!);
      await act(async () => {
        const openItem = menu.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('Open file…'))[0]!;
        openItem.click();
      });
    };

    projectFiles.openFile = async () => ({
      ref: { name: 'new-switch.json' } as never,
      text: downloads[0]!.text,
    });
    await clickOpenFile();

    expect(getState().tab).toBe('devices');
    expect(getState().selected.devices).toBe('new-switch');
    expect(getState().project.propertyDefs).toEqual([
      expect.objectContaining({ id: 'property-1', name: 'Zone', type: 'text', showInBom: true }),
    ]);

    const genericAfterOpen = library(getState().project).variants.defaultOf('new-switch')!;
    expect(genericAfterOpen.vendor).toBe('Generic');
    expect(genericAfterOpen.model).toBe('Acme Edge Switch');
    expect(genericAfterOpen.properties).toEqual({ 'property-1': 'Hall-A' });

    view.rerender(
      <>
        <TopBar />
        <GenericItemHarness itemId="new-switch" itemTypeName="Acme Edge Switch" />
      </>,
    );
    expect(container.textContent).not.toContain('No custom properties.');
    expect(container.textContent).toContain('Zone');
    expect(container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('Delete item'))).toHaveLength(0);

    const expectedOpens = [
      { idx: 1, tab: 'racks' as const, selKey: 'new-rack', id: 'new-rack', expectedVal: 'Row-B' },
      { idx: 2, tab: 'optics' as const, selKey: 'optic:new-optic', id: 'new-optic', expectedVal: 'Cage-1' },
      { idx: 3, tab: 'optics' as const, selKey: 'cable:new-cable', id: 'new-cable', expectedVal: 'Tray-2' },
    ];
    for (const c of expectedOpens) {
      projectFiles.openFile = async () => ({
        ref: { name: downloads[c.idx]!.filename } as never,
        text: downloads[c.idx]!.text,
      });
      await clickOpenFile();
      expect(getState().tab).toBe(c.tab);
      expect(getState().selected[c.tab]).toBe(c.selKey);
      expect(getState().project.propertyDefs.find((d) => d.id === 'property-1')?.name).toBe('Zone');
      const gen = library(getState().project).variants.defaultOf(c.id)!;
      expect(gen.vendor).toBe('Generic');
      expect(gen.properties).toEqual({ 'property-1': c.expectedVal });
    }
  });
});
