import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TopBar } from '../app/top-bar';
import { BUILTIN_CATALOG } from '../catalog';
import { bomToCsv } from '../domain/bom/csv';
import { buildRackBom } from '../domain/bom/rack-bom';
import { genericVariantId, type ItemVariant } from '../domain/items/types';
import { effectiveCatalogProperties } from '../domain/items/variants';
import { CABLE_SCHEMA, OPTIC_SCHEMA } from '../domain/optics/types';
import {
  parseOpenedFile,
  serializeCatalogItem,
  serializeDevice,
  serializeProject,
  serializeRack,
} from '../domain/project/serializer';
import { PROJECT_SCHEMA, type Project } from '../domain/project/types';
import { defsFor, newPropertyDef } from '../domain/properties/properties';
import { RACK_SCHEMA } from '../domain/rack/types';
import { RacksModule } from '../features/racks/racks-module';
import * as downloadMod from '../io/download';
import { projectFiles, setCanWriteBackOverride } from '../io/gateway';
import { device, library, project, rackDesign } from '../test/builders';
import type { FakeElement } from '../test/dom';
import { click, clickButton, renderModule, setCheckbox, setInputValue } from '../test/ui';

const origOpenFile = projectFiles.openFile;
const origPickSaveFolder = projectFiles.pickSaveFolder;
const origLastModified = projectFiles.lastModified;
const origWriteFolder = projectFiles.writeFolder;

afterEach(() => {
  projectFiles.openFile = origOpenFile;
  projectFiles.pickSaveFolder = origPickSaveFolder;
  projectFiles.lastModified = origLastModified;
  projectFiles.writeFolder = origWriteFolder;
  setCanWriteBackOverride(undefined);
  vi.restoreAllMocks();
});

describe('Custom properties target unchecking end-to-end flow and serializer guards', () => {
  it('omits removed rack values from Save As and Export rack JSON when Racks is unchecked in Manage and never resurrects them on Open', async () => {
    const downloads: { filename: string; text: string }[] = [];
    vi.spyOn(downloadMod, 'downloadText').mockImplementation((filename, text) => {
      downloads.push({ filename, text });
    });

    const folderWrites: { path: string; text: string }[][] = [];
    setCanWriteBackOverride(true);
    projectFiles.pickSaveFolder = async () => ({ kind: 'directory', name: 'saved-folder' });
    projectFiles.lastModified = async () => undefined;
    projectFiles.writeFolder = async (_ref, writes) => {
      folderWrites.push([...writes]);
      return Object.fromEntries(writes.map((w, idx) => [w.path, 1000 + idx]));
    };

    const sw = device({ id: 'new-switch', name: 'Core Switch', category: 'switch' });
    const view = await renderModule(
      <>
        <TopBar />
        <RacksModule />
      </>,
      { project: project({ devices: [sw] }), tab: 'racks' },
    );

    const findFieldInput = (labelText: string, scope: FakeElement = view.container) => {
      for (const lbl of scope.queryAll((el) => el.tagName === 'LABEL')) {
        const span = lbl.queryAll((el) => el.tagName === 'SPAN')[0];
        if (span?.textContent.trim() === labelText) {
          return lbl.queryAll((el) => el.tagName === 'INPUT' || el.tagName === 'SELECT')[0];
        }
      }
      return undefined;
    };

    clickButton(view.container, '+ New');
    expect(view.getState().selected.racks).toBe('new-rack');
    setInputValue(findFieldInput('Name')!, 'Custom Liquid Rack');

    clickButton(view.container, '+ Property');
    const subcard = view.container.queryAll((el) => el.classList.contains('subcard'))[0]!;
    setInputValue(findFieldInput('Name', subcard)!, 'Coolant Loop');

    const findCheckByText = (text: string) => {
      const card = view.container.queryAll((el) => el.classList.contains('subcard'))[0]!;
      return card
        .queryAll((el) => el.tagName === 'LABEL')
        .find((lbl) => lbl.textContent.trim() === text)!
        .queryAll((el) => el.tagName === 'INPUT' && el.type === 'checkbox')[0]!;
    };

    for (const label of ['Devices', 'Racks', 'Show in BOM']) {
      const cb = findCheckByText(label);
      if (!cb.checked) setCheckbox(cb, true);
    }
    clickButton(view.container, 'Done');

    setInputValue(findFieldInput('Coolant Loop · BOM')!, 'Primary');
    act(() => {
      view.getState().upsert('variants', {
        id: genericVariantId('new-switch'),
        name: 'Generic Core Switch',
        target: 'device',
        itemId: 'new-switch',
        vendor: 'Generic',
        model: 'Core Switch',
        properties: { 'property-1': 'Secondary' },
      });
    });

    clickButton(view.container, 'Manage');
    const racksCheckbox = findCheckByText('Racks');
    expect(racksCheckbox.checked).toBe(true);
    setCheckbox(racksCheckbox, false);
    clickButton(view.container, 'Done');

    expect(view.container.textContent).toContain('No custom properties. Properties apply to every rack.');
    expect(findFieldInput('Coolant Loop · BOM')).toBeUndefined();

    const topbarMenu = view.container.queryAll((el) => el.classList.contains('project-menu'))[0]!;
    await act(async () => {
      topbarMenu.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Save As')[0]!.click();
    });
    expect(folderWrites).toHaveLength(1);
    const savedManifest = JSON.parse(folderWrites[0]!.find((w) => w.path === 'main.dclab.json')!.text) as {
      propertyDefs: Project['propertyDefs'];
    };
    const savedItems = (
      JSON.parse(folderWrites[0]!.find((w) => w.path === 'items/default.json')!.text) as { items: Project['variants'] }
    ).items;
    expect(savedManifest.propertyDefs).toEqual([
      { id: 'property-1', name: 'Coolant Loop', appliesTo: ['device'], type: 'text', showInBom: true },
    ]);
    expect(savedItems.find((v) => v.target === 'rack')?.properties).toEqual({});
    expect(savedItems.find((v) => v.target === 'device')?.properties).toEqual({ 'property-1': 'Secondary' });

    clickButton(view.container, 'Export rack JSON');
    expect(downloads).toHaveLength(1);
    expect(downloads[0]!.filename).toBe('new-rack.json');
    const exportedRack = JSON.parse(downloads[0]!.text) as Record<string, unknown>;
    expect(exportedRack.schema).toBe(RACK_SCHEMA);
    expect(exportedRack).not.toHaveProperty('properties');
    expect(exportedRack).not.toHaveProperty('propertyDefs');

    projectFiles.openFile = async () => ({
      ref: { name: 'new-rack.json' } as never,
      text: downloads[0]!.text,
    });
    click(topbarMenu.queryAll((el) => el.getAttribute('aria-label') === 'Open menu')[0]!);
    await act(async () => {
      topbarMenu.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('Open file…'))[0]!.click();
    });

    expect(view.getState().tab).toBe('racks');
    expect(view.getState().selected.racks).toBe('new-rack');
    expect(view.getState().project.propertyDefs).toEqual([]);
    expect(view.container.textContent).toContain('No custom properties. Properties apply to every rack.');
    expect(findFieldInput('Coolant Loop · BOM')).toBeUndefined();
  });

  it('guards serializeCatalogItem and heals pre-existing contradictory standalone and project JSON files on Open', async () => {
    const view = await renderModule(<RacksModule />, { project: project(), tab: 'racks' });
    const deviceOnlyDef = { ...newPropertyDef('property-1', 'Coolant Loop', ['device']), showInBom: true };
    const rackDef = { ...newPropertyDef('property-2', 'Aisle', ['rack']), showInBom: true };

    const sw = device({ id: 'new-switch', name: 'Fabric Switch' });
    const swVariants: ItemVariant[] = [
      {
        id: genericVariantId('new-switch'),
        name: 'Generic Fabric Switch',
        target: 'device',
        itemId: 'new-switch',
        vendor: 'Generic',
        model: 'Fabric Switch',
        specs: { typicalW: 850 },
        properties: { 'property-2': 'HotAisle' },
      },
      {
        id: 'sw-sku',
        name: 'VendorA SW-1',
        target: 'device',
        itemId: 'new-switch',
        vendor: 'VendorA',
        model: 'SW-1',
        properties: { 'property-1': 'Loop-A', 'property-2': 'HotAisle' },
      },
    ];
    const swJson = JSON.parse(
      serializeDevice(sw, { 'property-2': 'HotAisle' }, [deviceOnlyDef, rackDef], swVariants),
    ) as {
      properties?: Record<string, unknown>;
      variants?: ItemVariant[];
      propertyDefs?: { id: string; appliesTo: string[] }[];
    };
    expect(swJson.properties).toBeUndefined();
    expect(swJson.variants?.find((v) => v.id === genericVariantId('new-switch'))).toEqual(
      expect.not.objectContaining({ properties: expect.anything() }),
    );
    expect(swJson.variants?.find((v) => v.id === 'sw-sku')?.properties).toEqual({ 'property-1': 'Loop-A' });
    expect(swJson.propertyDefs?.map((d) => d.id)).toEqual(['property-1']);

    const rackJson = JSON.parse(
      serializeRack({ ...structuredClone(BUILTIN_CATALOG.racks[0]!), id: 'new-rack' }, { 'property-1': 'Primary' }, [deviceOnlyDef]),
    ) as Record<string, unknown>;
    expect(rackJson).not.toHaveProperty('properties');
    expect(rackJson).not.toHaveProperty('propertyDefs');

    for (const [schema, item] of [
      [OPTIC_SCHEMA, { ...structuredClone(BUILTIN_CATALOG.optics[0]!), id: 'new-optic' }],
      [CABLE_SCHEMA, { ...structuredClone(BUILTIN_CATALOG.cableMedia[0]!), id: 'new-cable' }],
    ] as const) {
      const parsed = JSON.parse(
        serializeCatalogItem(schema, item, { 'property-1': 'Stale' }, [deviceOnlyDef]),
      ) as Record<string, unknown>;
      expect(parsed).not.toHaveProperty('properties');
      expect(parsed).not.toHaveProperty('propertyDefs');
    }

    const legacyBrokenRackJson = JSON.stringify({
      schema: RACK_SCHEMA,
      id: 'new-rack',
      name: 'Liquid Rack',
      kind: 'custom',
      units: 42,
      unitSystem: 'RU',
      widthMm: 600,
      depthMm: 1200,
      heightMm: 2000,
      emptyWeightKg: 150,
      maxLoadKg: 1000,
      maxPowerW: 15000,
      sideElements: [],
      properties: { 'property-1': 'Primary' },
      propertyDefs: [deviceOnlyDef],
    });
    const opened = parseOpenedFile(legacyBrokenRackJson);
    expect(opened.kind).toBe('item');
    expect(defsFor(opened.project.propertyDefs, 'rack')).toEqual([]);
    expect(opened.project.propertyDefs.find((d) => d.id === 'property-1')?.appliesTo).toEqual(['device']);
    const openedLib = library(opened.project);
    expect(effectiveCatalogProperties(openedLib.variants, 'new-rack', openedLib.racks.get('new-rack')?.properties)).toBeUndefined();
    expect(bomToCsv(buildRackBom(openedLib, rackDesign({ id: 'd1', templateId: 'new-rack' })), opened.project.propertyDefs)).not.toContain(
      'Primary',
    );

    const builtinRackId = BUILTIN_CATALOG.racks[0]!.id;
    const legacyBrokenProjectJson = serializeProject(
      project({
        name: 'Legacy Project',
        schema: PROJECT_SCHEMA,
        propertyDefs: [deviceOnlyDef],
        variants: [
          {
            id: 'stale-rack-sku',
            name: 'VendorA RK-1',
            target: 'rack',
            itemId: builtinRackId,
            vendor: 'VendorA',
            model: 'RK-1',
            properties: { 'property-1': 'Primary' },
          },
        ],
        builtinProperties: { [genericVariantId(builtinRackId)]: { 'property-1': 'Primary' } },
      }),
    );
    act(() => {
      view.getState().setProject(parseOpenedFile(legacyBrokenProjectJson).project);
    });
    const healed = view.getState().project;
    expect(healed.propertyDefs[0]?.appliesTo).toEqual(['device']);
    expect(healed.variants[0]?.properties).toEqual({});
    expect(healed.builtinProperties).toEqual({});
  });
});
