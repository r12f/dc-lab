import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { bomTreeToCsv } from '../bom/csv';
import { buildRackBomTree } from '../bom/rack-bom-tree';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { DEVICE_TEMPLATES } from '../device/templates';
import { genericVariantId, isGenericVariant, type ItemVariant } from '../items/types';
import { effectiveCatalogProperties } from '../items/variants';
import { Library } from '../library/library';
import { isActiveCable } from '../optics/cable-types';
import { CABLE_SCHEMA, OPTIC_SCHEMA } from '../optics/types';
import { parseOpenedFile, serializeCatalogItem, serializeDevice, serializeRack } from '../project/serializer';
import { emptyProject } from '../project/types';
import { newPropertyDef } from '../properties/properties';
import { DevicesModule } from '../../features/devices/devices-module';
import { toItemKey } from '../../features/items/item-key';
import { ItemVariantEditor } from '../../features/items/item-variant-editor';
import { useItemVariants } from '../../features/items/use-item-variants';
import { OpticsModule } from '../../features/optics/optics-module';
import { RacksModule } from '../../features/racks/racks-module';
import { useAppStore } from '../../state/store';
import { useLibrary } from '../../state/use-library';
import { SHIPPED_CATALOG } from './catalog-fixture';

function ItemEditorProbe({ variantId }: { variantId: string }) {
  const lib = useLibrary();
  const commands = useItemVariants(lib);
  const v = lib.variants.get(variantId);
  if (!v) return null;
  const builtin =
    v.target === 'device'
      ? lib.devices.sourceOf(v.itemId) === 'builtin'
      : v.target === 'rack'
        ? lib.racks.sourceOf(v.itemId) === 'builtin'
        : v.target === 'optic'
          ? lib.optics.sourceOf(v.itemId) === 'builtin'
          : lib.cableMedia.sourceOf(v.itemId) === 'builtin';
  const name =
    (v.target === 'device'
      ? lib.devices.get(v.itemId)?.name
      : v.target === 'rack'
        ? lib.racks.get(v.itemId)?.name
        : v.target === 'optic'
          ? lib.optics.get(v.itemId)?.name
          : lib.cableMedia.get(v.itemId)?.name) ?? v.itemId;
  return (
    <ItemVariantEditor
      lib={lib}
      variant={v}
      itemTypeName={name}
      readOnly={commands.isReadOnly(v, builtin)}
      commands={commands}
    />
  );
}

describe('Catalog standalone JSON vendor Items round-trip and Generic item read-only / non-duplicable invariants', () => {
  it('preserves child vendor Items, spec overrides, vendor-only propertyDefs, and Generic properties/specs across standalone Export -> Open', () => {
    const sw = {
      ...DEVICE_TEMPLATES.find((t) => t.id === 'switch')!.build('new-switch'),
      name: 'Acme Edge Switch',
    };
    const customRack = { ...structuredClone(SHIPPED_CATALOG.racks[0]!), id: 'new-rack', name: 'Acme Open Rack' };
    const customOptic = { ...structuredClone(SHIPPED_CATALOG.optics[0]!), id: 'new-optic', name: 'Acme 800G Optic' };
    const activeBaseCable = SHIPPED_CATALOG.cableMedia.find((c) => isActiveCable(c.type)) ?? SHIPPED_CATALOG.cableMedia[0]!;
    const customCable = { ...structuredClone(activeBaseCable), id: 'new-aec', name: 'Acme 800G AEC' };

    const zoneDef = { ...newPropertyDef('property-1', 'Zone', ['device', 'rack', 'optic', 'cable']), showInBom: true };
    const vendorOnlyDef = { ...newPropertyDef('property-2', 'Qualification', ['device']), showInBom: true };

    const variants: ItemVariant[] = [
      {
        id: genericVariantId('new-switch'),
        name: 'Generic Acme Edge Switch',
        target: 'device',
        itemId: 'new-switch',
        vendor: 'Generic',
        model: 'Acme Edge Switch',
        properties: { 'property-1': 'Hall-A' },
        specs: { typicalW: 750 },
      },
      {
        id: 'new-switch-item',
        name: 'Acme SKU-100',
        target: 'device',
        itemId: 'new-switch',
        vendor: 'Acme',
        model: 'SKU-100',
        specs: { typicalW: 900, maxW: 1100, weightKg: 14 },
        properties: { 'property-1': 'Hall-B', 'property-2': 'Approved' },
      },
      {
        id: 'new-rack-item',
        name: 'Acme RACK-48',
        target: 'rack',
        itemId: 'new-rack',
        vendor: 'Acme',
        model: 'RACK-48',
        properties: { 'property-1': 'Row-3' },
      },
      {
        id: 'new-optic-item',
        name: 'Acme OPT-800',
        target: 'optic',
        itemId: 'new-optic',
        vendor: 'Acme',
        model: 'OPT-800',
        specs: { typicalW: 13.5 },
        properties: { 'property-1': 'Cage-1' },
      },
      {
        id: 'new-aec-item',
        name: 'Acme AEC-800',
        target: 'cable',
        itemId: 'new-aec',
        vendor: 'Acme',
        model: 'AEC-800',
        specs: { typicalW: 4.2 },
        properties: { 'property-1': 'Tray-2' },
      },
    ];

    const project = {
      ...emptyProject(),
      devices: [sw],
      racks: [customRack],
      optics: [customOptic],
      cableMedia: [customCable],
      propertyDefs: [zoneDef, vendorOnlyDef],
      variants,
    };
    const lib = new Library(SHIPPED_CATALOG, project);

    // 1. Device standalone JSON export -> parseOpenedFile:
    const devJson = serializeDevice(
      sw,
      effectiveCatalogProperties(lib.variants, sw.id),
      project.propertyDefs,
      lib.variants.of(sw.id),
    );
    const openedDev = parseOpenedFile(devJson);
    expect(openedDev.openedEntity).toEqual({ tab: 'devices', selectionId: 'new-switch' });
    expect(openedDev.project.devices[0]).not.toHaveProperty('variants');
    expect(openedDev.project.propertyDefs.map((d) => [d.id, d.name])).toEqual([
      ['property-1', 'Zone'],
      ['property-2', 'Qualification'],
    ]);
    const devLib = new Library(SHIPPED_CATALOG, openedDev.project);
    expect(devLib.variants.of('new-switch')).toEqual([
      expect.objectContaining({
        id: 'new-switch--generic',
        vendor: 'Generic',
        model: 'Acme Edge Switch',
        properties: { 'property-1': 'Hall-A' },
        specs: { typicalW: 750 },
      }),
      expect.objectContaining({
        id: 'new-switch-item',
        vendor: 'Acme',
        model: 'SKU-100',
        specs: { typicalW: 900, maxW: 1100, weightKg: 14 },
        properties: { 'property-1': 'Hall-B', 'property-2': 'Approved' },
      }),
    ]);

    // 2. Rack, Optic, and Cable standalone JSON export -> parseOpenedFile:
    const rackJson = serializeRack(
      customRack,
      effectiveCatalogProperties(lib.variants, customRack.id, customRack.properties),
      project.propertyDefs,
      lib.variants.of(customRack.id),
    );
    const openedRack = parseOpenedFile(rackJson);
    const rackLib = new Library(SHIPPED_CATALOG, openedRack.project);
    expect(rackLib.variants.of('new-rack').map((v) => [v.vendor, v.model, v.properties?.['property-1']])).toEqual([
      ['Generic', 'Acme Open Rack', undefined],
      ['Acme', 'RACK-48', 'Row-3'],
    ]);

    const opticJson = serializeCatalogItem(
      OPTIC_SCHEMA,
      customOptic,
      effectiveCatalogProperties(lib.variants, customOptic.id),
      project.propertyDefs,
      lib.variants.of(customOptic.id),
    );
    const openedOptic = parseOpenedFile(opticJson);
    const opticLib = new Library(SHIPPED_CATALOG, openedOptic.project);
    expect(opticLib.variants.of('new-optic').map((v) => [v.vendor, v.model, v.specs?.typicalW])).toEqual([
      ['Generic', 'Acme 800G Optic', undefined],
      ['Acme', 'OPT-800', 13.5],
    ]);

    const cableJson = serializeCatalogItem(
      CABLE_SCHEMA,
      customCable,
      effectiveCatalogProperties(lib.variants, customCable.id),
      project.propertyDefs,
      lib.variants.of(customCable.id),
    );
    const openedCable = parseOpenedFile(cableJson);
    const cableLib = new Library(SHIPPED_CATALOG, openedCable.project);
    expect(cableLib.variants.of('new-aec').map((v) => [v.vendor, v.model, v.specs?.typicalW])).toEqual([
      ['Generic', 'Acme 800G AEC', undefined],
      ['Acme', 'AEC-800', 4.2],
    ]);
  });

  it('locks Vendor, Model, and Overrides on Generic items, disables Sidebar Duplicate on Generic, and keeps Generic model synced on item-type rename and BOM CSV export', () => {
    const initial = useAppStore.getInitialState();
    const prevProject = initial.project;
    const prevSelected = initial.selected;

    try {
      const sw = {
        ...DEVICE_TEMPLATES.find((t) => t.id === 'switch')!.build('new-switch'),
        name: 'Initial Switch Name',
      };
      const customRack = { ...structuredClone(SHIPPED_CATALOG.racks[0]!), id: 'new-rack', name: 'Acme Open Rack' };
      const customOptic = { ...structuredClone(SHIPPED_CATALOG.optics[0]!), id: 'new-optic', name: 'Acme 800G Optic' };
      const zoneDef = { ...newPropertyDef('property-1', 'Zone', ['device', 'rack', 'optic']), showInBom: true };

      const materializedGeneric: ItemVariant = {
        id: genericVariantId('new-switch'),
        name: 'Generic Initial Switch Name',
        target: 'device',
        itemId: 'new-switch',
        vendor: 'Generic',
        model: 'Initial Switch Name',
        properties: { 'property-1': 'Hall-A' },
      };
      const vendorSku: ItemVariant = {
        id: 'new-switch-item',
        name: 'Acme SKU-100',
        target: 'device',
        itemId: 'new-switch',
        vendor: 'Acme',
        model: 'SKU-100',
        specs: { typicalW: 900 },
        properties: { 'property-1': 'Hall-B' },
      };

      useAppStore.setState({
        project: {
          ...emptyProject(),
          devices: [sw],
          racks: [customRack],
          optics: [customOptic],
          propertyDefs: [zoneDef],
          variants: [materializedGeneric, vendorSku],
        },
        selected: {
          devices: toItemKey(materializedGeneric.id),
          racks: toItemKey(genericVariantId('new-rack')),
          optics: toItemKey(genericVariantId('new-optic')),
          designer: undefined,
          layout: undefined,
          topo: undefined,
        },
      });
      Object.assign(initial, {
        project: useAppStore.getState().project,
        selected: useAppStore.getState().selected,
      });

      expect(isGenericVariant(materializedGeneric)).toBe(true);
      expect(isGenericVariant(vendorSku)).toBe(false);

      // 1. Custom item's materialized Generic item renders Vendor/Model and Power & weight inside disabled fieldsets, while Zone input stays enabled:
      const genericHtml = renderToStaticMarkup(<ItemEditorProbe variantId={materializedGeneric.id} />);
      const disabledFieldsets = [...genericHtml.matchAll(/<fieldset[^>]*disabled=""[^>]*>([\s\S]*?)<\/fieldset>/g)].map((m) => m[1]);
      expect(disabledFieldsets).toHaveLength(2);
      expect(disabledFieldsets[0]).toContain('Vendor');
      expect(disabledFieldsets[0]).toContain('Model / Vendor PN');
      expect(disabledFieldsets[1]).toContain('Typical W');
      expect(disabledFieldsets[1]).toContain('Max W');
      expect(disabledFieldsets[1]).toContain('Weight kg');
      expect(genericHtml).toContain('value="Hall-A"');

      // Vendor SKU item (`Acme SKU-100`) keeps Vendor, Model, and Typical W unlocked (0 disabled fieldsets):
      const vendorHtml = renderToStaticMarkup(<ItemEditorProbe variantId={vendorSku.id} />);
      expect([...vendorHtml.matchAll(/<fieldset[^>]*disabled=""/g)]).toHaveLength(0);

      // 2. Sidebar Duplicate button (`aria-label="Duplicate"`) is disabled when Generic is selected in Devices, Racks, and Optics & Cables:
      for (const html of [
        renderToStaticMarkup(<DevicesModule />),
        renderToStaticMarkup(<RacksModule />),
        renderToStaticMarkup(<OpticsModule />),
      ]) {
        const dupBtn = /<button[^>]*aria-label="Duplicate"[^>]*>/.exec(html)?.[0] ?? '';
        expect(dupBtn).toContain('disabled=""');
      }

      // Selecting the vendor SKU (`new-switch-item`) re-enables Sidebar Duplicate:
      useAppStore.getState().select('devices', toItemKey(vendorSku.id));
      Object.assign(initial, { selected: useAppStore.getState().selected });
      const vendorModHtml = renderToStaticMarkup(<DevicesModule />);
      const vendorDupBtn = /<button[^>]*aria-label="Duplicate"[^>]*>/.exec(vendorModHtml)?.[0] ?? '';
      expect(vendorDupBtn).not.toContain('disabled=""');

      // 3. Renaming the custom switch updates Generic's model (`Generic Acme Edge Switch`) and keeps Rack BOM CSV consistent:
      useAppStore.getState().upsert('devices', { ...sw, name: 'Acme Edge Switch' });
      const updatedProject = useAppStore.getState().project;
      const updatedLib = new Library(SHIPPED_CATALOG, updatedProject);
      const syncedGeneric = updatedLib.variants.defaultOf('new-switch')!;
      expect(syncedGeneric.vendor).toBe('Generic');
      expect(syncedGeneric.model).toBe('Acme Edge Switch');

      const design = newDesign('d1', 'Edge Rack', SHIPPED_CATALOG.racks[0]!.id);
      design.placements.push(newPlacement('p1', 'new-switch', 'SW1', { kind: 'rack', position: 1, face: 'front' }));
      const bomRoot = buildRackBomTree(updatedLib, design)!;
      const csv = bomTreeToCsv(bomRoot, updatedProject.propertyDefs);
      expect(csv).toContain('2,Acme Edge Switch,Switch,Generic Acme Edge Switch,Hall-A,1,,300,300,SW1');
    } finally {
      Object.assign(initial, { project: prevProject, selected: prevSelected });
      useAppStore.setState({ project: prevProject, selected: prevSelected });
    }
  });
});
