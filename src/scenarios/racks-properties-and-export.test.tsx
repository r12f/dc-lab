import { act } from 'react';
import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../catalog';
import { buildRackBom } from '../domain/bom/rack-bom';
import { genericVariantId } from '../domain/items/types';
import { effectiveCatalogProperties } from '../domain/items/variants';
import { parseOpenedFile, serializeDevice, serializeRack } from '../domain/project/serializer';
import { newPropertyDef } from '../domain/properties/properties';
import { RackInspector } from '../features/racks/rack-inspector';
import { RacksModule } from '../features/racks/racks-module';
import { duplicateCatalogItemVariants } from '../state/use-catalog-editor';
import { device, library, portGroup, project, rackDesign } from '../test/builders';
import { findElements, renderModule } from '../test/ui';

describe('Racks custom properties single source of truth, standalone JSON export, and Duplicate preservation', () => {
  it('shares one Generic item source of truth across Racks Item type, Items -> Generic, Rack BOM, and Export rack JSON', async () => {
    const cduRack = BUILTIN_CATALOG.racks.find((r) => r.id.includes('cdu')) ?? BUILTIN_CATALOG.racks[0]!;
    const gid = genericVariantId(cduRack.id);

    const view = await renderModule(<RacksModule />, {
      project: project(),
      tab: 'racks',
      selected: { racks: cduRack.id },
    });

    const zoneDef = { ...newPropertyDef('property-1', 'Zone', ['device', 'rack']), showInBom: true };
    act(() => {
      view.getState().upsertPropertyDef(zoneDef);
    });

    let lib = library(view.getState().project);
    const inspectorTree = RackInspector({
      lib,
      variants: {
        save: (v) => view.getState().upsert('variants', v),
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
    const cpSection = findElements(
      inspectorTree,
      (el) => el.props.target === 'rack' && Boolean(el.props.item) && typeof el.props.onChange === 'function',
    )[0]!;
    expect(cpSection).toBeDefined();
    expect((cpSection.props.item as { id: string }).id).toBe(gid);
    expect(cpSection.props.builtin).toBe(true);

    act(() => {
      view.getState().setBuiltinProperty(gid, 'property-1', 'Hall-A');
      view.getState().setBuiltinProperty(gid, 'property-1', 'Hall-B');
    });
    const inputValues = view.container.queryAll((el) => el.tagName === 'INPUT').map((el) => el.value);
    expect(inputValues).toContain('Hall-B');
    expect(inputValues).not.toContain('Hall-A');

    act(() => {
      view.getState().setBuiltinProperty(gid, 'property-1', 'Hall-C');
    });
    lib = library(view.getState().project);
    const design = rackDesign({ id: 'd1', name: 'CDU Design', templateId: cduRack.id });
    const rackFrameLine = buildRackBom(lib, design).find((l) => l.kind === 'rack')!;
    expect(rackFrameLine.properties?.['property-1']).toBe('Hall-C');

    const exportedRackJson = serializeRack(
      lib.racks.get(cduRack.id)!,
      effectiveCatalogProperties(lib.variants, cduRack.id, lib.racks.get(cduRack.id)!.properties),
    );
    expect((JSON.parse(exportedRackJson) as { properties?: Record<string, unknown> }).properties).toEqual({
      'property-1': 'Hall-C',
    });

    const { project: importedRackProj } = parseOpenedFile(exportedRackJson);
    const importedLib = library(importedRackProj);
    expect(importedLib.variants.defaultOf(cduRack.id)?.properties).toEqual({ 'property-1': 'Hall-C' });
  });

  it('includes effective Generic custom property values in Export device JSON and preserves custom properties and profiles on Duplicate', async () => {
    const sw = device({
      id: 'sw-64-dup',
      name: '64x800G OSFP Switch',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 64, speedGbps: 800, lanes: 8, breakoutModes: ['1x800G', '2x400G'] })],
      breakoutProfiles: [
        { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
        { id: '2x400g-leaf', name: '2x400G Leaf', groupDefaults: { osfp: { mode: '2x400G' } }, overrides: {} },
      ],
      defaultProfileId: '2x400g-leaf',
    });
    const swGid = genericVariantId(sw.id);

    const view = await renderModule(<RacksModule />, {
      project: project({
        devices: [sw],
        propertyDefs: [{ ...newPropertyDef('property-1', 'Zone', ['device', 'rack']), showInBom: true }],
        variants: [
          {
            id: swGid,
            name: `Generic ${sw.name}`,
            target: 'device',
            itemId: sw.id,
            vendor: 'Generic',
            model: sw.name,
            properties: { 'property-1': 'Pod-1' },
          },
        ],
      }),
      tab: 'racks',
    });

    const lib1 = library(view.getState().project);
    const resolvedSw = lib1.devices.get(sw.id)!;
    const exportedDeviceJson = serializeDevice(resolvedSw, effectiveCatalogProperties(lib1.variants, sw.id));
    const parsedDevice = JSON.parse(exportedDeviceJson) as {
      properties?: Record<string, unknown>;
      defaultProfileId?: string;
    };
    expect(parsedDevice.properties).toEqual({ 'property-1': 'Pod-1' });
    expect(parsedDevice.defaultProfileId).toBe('2x400g-leaf');

    const copyId = `${sw.id}-copy`;
    const copyDevice = { ...structuredClone(resolvedSw), id: copyId, name: `${resolvedSw.name} (copy)` };
    act(() => {
      view.getState().upsert('devices', copyDevice);
      duplicateCatalogItemVariants(
        view.getState().project,
        (v) => view.getState().upsert('variants', v),
        'device',
        { id: sw.id, name: resolvedSw.name },
        copyDevice,
      );
    });

    const lib2 = library(view.getState().project);
    const duplicatedSw = lib2.devices.get(copyId)!;
    expect(duplicatedSw.defaultProfileId).toBe('2x400g-leaf');
    expect(duplicatedSw.breakoutProfiles.some((bp) => bp.id === '2x400g-leaf')).toBe(true);
    expect(lib2.variants.defaultOf(copyId)!.properties).toEqual({ 'property-1': 'Pod-1' });
  });
});
