import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { buildRackBom } from '../bom/rack-bom';
import { newDesign } from '../design/factory';
import { genericVariantId } from '../items/types';
import { effectiveCatalogProperties } from '../items/variants';
import { Library } from '../library/library';
import { parseOpenedFile, serializeDevice, serializeRack } from '../project/serializer';
import { newPropertyDef } from '../properties/properties';
import { RacksModule } from '../../features/racks/racks-module';
import { RackInspector } from '../../features/racks/rack-inspector';
import { duplicateCatalogItemVariants } from '../../state/use-catalog-editor';
import { useAppStore } from '../../state/store';
import { CATALOG_DEVICE_FIXTURES, SHIPPED_CATALOG } from './catalog-fixture';

function findDirectCustomPropertiesSection(node: ReactNode): ReactElement<Record<string, unknown>> | undefined {
  if (Array.isArray(node)) {
    for (const c of node) {
      const hit = findDirectCustomPropertiesSection(c);
      if (hit) return hit;
    }
    return undefined;
  }
  if (!isValidElement(node)) return undefined;
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.props.target === 'rack' && el.props.item && typeof el.props.onChange === 'function') return el;
  if (el.props.children !== undefined && el.props.children !== null) {
    return findDirectCustomPropertiesSection(el.props.children as ReactNode);
  }
  return undefined;
}

describe('Racks custom properties single source of truth, standalone JSON export properties, and builtin Duplicate preservation', () => {
  it('shares one Generic item source of truth across Racks Item type, Items -> Generic, Rack BOM, and Export rack JSON', () => {
    const initial = useAppStore.getInitialState();
    const prevProject = initial.project;
    const prevSelected = initial.selected;

    try {
      useAppStore.setState({ project: structuredClone(prevProject), selected: structuredClone(prevSelected) });
      const cduRack = SHIPPED_CATALOG.racks.find((r) => r.id.includes('cdu')) ?? SHIPPED_CATALOG.racks[0]!;
      const gid = genericVariantId(cduRack.id);

      const zoneDef = {
        ...newPropertyDef('property-1', 'Zone', ['device', 'rack']),
        showInBom: true,
      };
      useAppStore.getState().upsertPropertyDef(zoneDef);

      // 1. Setting Zone = "Hall-A" on Racks -> Item type writes to `<rackId>--generic`:
      let p = useAppStore.getState().project;
      let lib = new Library(SHIPPED_CATALOG, p, p.hiddenBuiltins, p.builtinProperties, p.builtinProfiles);
      const inspectorTree = RackInspector({
        lib,
        variants: {
          save: (v) => useAppStore.getState().upsert('variants', v),
          add: () => '',
          duplicate: () => '',
          del: () => {},
          canDelete: () => false,
          isReadOnly: (v, b) => b && lib.variants.isSynthesized(v.id),
        },
        rack: lib.racks.get(cduRack.id)!,
        readOnly: true,
        onChange: () => {},
        onDuplicate: () => {},
        onSelectElement: () => {},
      });
      const cpSection = findDirectCustomPropertiesSection(inspectorTree)!;
      expect(cpSection).toBeDefined();
      expect((cpSection.props.item as { id: string }).id).toBe(gid);
      expect(cpSection.props.builtin).toBe(true);

      useAppStore.getState().setBuiltinProperty(gid, 'property-1', 'Hall-A');

      // 2. Editing Items -> Generic to "Hall-B" is immediately visible on Racks -> Item type:
      useAppStore.getState().setBuiltinProperty(gid, 'property-1', 'Hall-B');
      useAppStore.getState().select('racks', cduRack.id);
      Object.assign(initial, {
        project: useAppStore.getState().project,
        selected: useAppStore.getState().selected,
      });
      const itemTypeHtmlAfterHallB = renderToStaticMarkup(<RacksModule />);
      expect(itemTypeHtmlAfterHallB).toContain('value="Hall-B"');
      expect(itemTypeHtmlAfterHallB).not.toContain('value="Hall-A"');

      // 3. Changing Racks -> Item type to "Hall-C" updates BOTH Rack BOM and Export rack JSON to "Hall-C":
      useAppStore.getState().setBuiltinProperty(gid, 'property-1', 'Hall-C');
      p = useAppStore.getState().project;
      lib = new Library(SHIPPED_CATALOG, p, p.hiddenBuiltins, p.builtinProperties, p.builtinProfiles);

      const design = newDesign('d1', 'CDU Design', cduRack.id);
      const bomLines = buildRackBom(lib, design);
      const rackFrameLine = bomLines.find((l) => l.kind === 'rack')!;
      expect(rackFrameLine.properties?.['property-1']).toBe('Hall-C');

      const exportedRackJson = serializeRack(
        lib.racks.get(cduRack.id)!,
        effectiveCatalogProperties(lib.variants, cduRack.id, lib.racks.get(cduRack.id)!.properties),
      );
      const parsedRackExport = JSON.parse(exportedRackJson) as { properties?: Record<string, unknown> };
      expect(parsedRackExport.properties).toEqual({ 'property-1': 'Hall-C' });

      // Round-tripping the exported standalone rack JSON through parseOpenedFile preserves `Zone = "Hall-C"` on Generic:
      const { project: importedRackProj } = parseOpenedFile(exportedRackJson);
      const importedLib = new Library(
        SHIPPED_CATALOG,
        importedRackProj,
        importedRackProj.hiddenBuiltins,
        importedRackProj.builtinProperties,
        importedRackProj.builtinProfiles,
      );
      expect(importedLib.variants.defaultOf(cduRack.id)?.properties).toEqual({ 'property-1': 'Hall-C' });
    } finally {
      Object.assign(initial, { project: prevProject, selected: prevSelected });
      useAppStore.setState({ project: prevProject, selected: prevSelected });
    }
  });

  it('includes effective Generic custom property values in Export device JSON and preserves custom properties and profiles on Duplicate', () => {
    const initial = useAppStore.getInitialState();
    const prevProject = initial.project;
    const prevSelected = initial.selected;

    try {
      useAppStore.setState({ project: structuredClone(prevProject), selected: structuredClone(prevSelected) });
      const swId = 'switch-64x800g-osfp';
      const swGid = genericVariantId(swId);

      const zoneDef = {
        ...newPropertyDef('property-1', 'Zone', ['device', 'rack']),
        showInBom: true,
      };
      useAppStore.getState().upsertPropertyDef(zoneDef);

      const baseSw = CATALOG_DEVICE_FIXTURES.find((d) => d.id === swId)!;
      const customProfiles = [
        ...baseSw.breakoutProfiles,
        { id: '2x400g-leaf', name: '2x400G Leaf', groupDefaults: { osfp: { mode: '2x400G' } }, overrides: {} },
      ];
      useAppStore.getState().upsert('devices', {
        ...structuredClone(baseSw),
        breakoutProfiles: customProfiles,
        defaultProfileId: '2x400g-leaf',
      });
      useAppStore.getState().upsert('variants', {
        id: swGid,
        name: `Generic ${baseSw.name}`,
        target: 'device',
        itemId: swId,
        vendor: 'Generic',
        model: baseSw.name,
        properties: { 'property-1': 'Pod-1' },
      });

      const p1 = useAppStore.getState().project;
      const lib1 = new Library(SHIPPED_CATALOG, p1, p1.hiddenBuiltins, p1.builtinProperties, p1.builtinProfiles);
      const resolvedSw = lib1.devices.get(swId)!;

      // 1. Export device JSON includes `"properties": { "property-1": "Pod-1" }`:
      const exportedDeviceJson = serializeDevice(
        resolvedSw,
        effectiveCatalogProperties(lib1.variants, swId),
      );
      const parsedDevice = JSON.parse(exportedDeviceJson) as {
        properties?: Record<string, unknown>;
        defaultProfileId?: string;
      };
      expect(parsedDevice.properties).toEqual({ 'property-1': 'Pod-1' });
      expect(parsedDevice.defaultProfileId).toBe('2x400g-leaf');

      // 2. Duplicating the switch preserves both `breakoutProfiles` and `Generic` custom properties (`Zone = "Pod-1"`):
      const copyId = `${swId}-copy`;
      const copyDevice = {
        ...structuredClone(resolvedSw),
        id: copyId,
        name: `${resolvedSw.name} (copy)`,
      };
      useAppStore.getState().upsert('devices', copyDevice);
      duplicateCatalogItemVariants(
        useAppStore.getState().project,
        (v) => useAppStore.getState().upsert('variants', v),
        'device',
        { id: swId, name: resolvedSw.name },
        copyDevice,
      );

      const p2 = useAppStore.getState().project;
      const lib2 = new Library(SHIPPED_CATALOG, p2, p2.hiddenBuiltins, p2.builtinProperties, p2.builtinProfiles);
      const duplicatedSw = lib2.devices.get(copyId)!;
      expect(duplicatedSw.defaultProfileId).toBe('2x400g-leaf');
      expect(duplicatedSw.breakoutProfiles.some((bp) => bp.id === '2x400g-leaf')).toBe(true);

      const duplicatedGeneric = lib2.variants.defaultOf(copyId)!;
      expect(duplicatedGeneric.properties).toEqual({ 'property-1': 'Pod-1' });
    } finally {
      Object.assign(initial, { project: prevProject, selected: prevSelected });
      useAppStore.setState({ project: prevProject, selected: prevSelected });
    }
  });
});
