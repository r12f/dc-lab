import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../catalog';
import { computeRackMetrics } from '../domain/design/metrics';
import { newPlacement } from '../domain/design/placement';
import { DEVICE_TEMPLATES } from '../domain/device/templates';
import { genericVariantId } from '../domain/items/types';
import {
  hasManifestProblem,
  loadProjectFolder,
  planFolderSave,
  PROJECT_FOLDER_SCHEMA,
  SECTION_SCHEMAS,
} from '../domain/project/folder';
import { parseOpenedFile } from '../domain/project/serializer';
import { PROJECT_SCHEMA } from '../domain/project/types';
import { topoHardware } from '../domain/topo/hardware';
import { parseVirtual } from '../domain/topo/virtual';
import { stringifyYamlData } from '../domain/yaml';
import { DevicesModule } from '../features/devices/devices-module';
import { device, library, portGroup, project, rackDesign } from '../test/builders';
import { createRawDirectory, loadExampleFolder } from '../test/examples';
import { renderModule } from '../test/ui';

describe('No built-in device catalog', () => {
  it('ships zero built-in devices while keeping built-in optics, cables, rack frames, and device creation templates', () => {
    expect(BUILTIN_CATALOG.devices).toEqual([]);
    expect(BUILTIN_CATALOG.racks.length).toBeGreaterThan(0);
    expect(BUILTIN_CATALOG.optics.length).toBeGreaterThan(0);
    expect(BUILTIN_CATALOG.cableMedia.length).toBeGreaterThan(0);
    expect(DEVICE_TEMPLATES.map((t) => t.id)).toEqual(
      expect.arrayContaining(['switch', 'server', 'blanking-panel', 'stiffener', 'brush-panel', 'reserved']),
    );
  });

  it('migrates legacy builtinProfiles and builtinProperties on single-file and folder load, reporting problems for absent devices', async () => {
    const sw = device({
      id: 'switch-64x800g-osfp',
      name: 'Test 64x800G Switch',
      ports: [
        portGroup({
          id: 'osfp',
          formFactor: 'OSFP',
          count: 8,
          speedGbps: 800,
          lanes: 8,
          breakoutModes: ['1x800G', '8x100G'],
        }),
      ],
    });
    const presentProfiles = {
      defaultProfileId: 'all-8x100g',
      breakoutProfiles: [
        { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
        { id: 'all-8x100g', name: 'All 8x100G', groupDefaults: { osfp: { mode: '8x100G', reach: '2xDR4+' } }, overrides: {} },
      ],
    };

    const legacyRaw = {
      schema: PROJECT_SCHEMA,
      name: 'Legacy Project',
      propertyDefs: [{ id: 'tier', name: 'Tier', appliesTo: ['device', 'rack'], type: 'text', showInBom: true }],
      devices: [sw],
      racks: [],
      optics: [],
      cableMedia: [],
      variants: [],
      rackDesigns: [],
      layouts: [],
      topologies: [],
      builtinProfiles: {
        [sw.id]: presentProfiles,
        'ghost-switch': {
          defaultProfileId: 'default',
          breakoutProfiles: [{ id: 'default', name: 'Default', groupDefaults: {}, overrides: {} }],
        },
      },
      builtinProperties: {
        [sw.id]: { tier: 'leaf' },
        [genericVariantId(sw.id)]: { tier: 'leaf-generic' },
        'network-42ru-600': { tier: 'rack-kept' },
        'ghost-server': { tier: 'dropped' },
        'ghost-server--generic': { tier: 'dropped-generic' },
      },
    };

    const opened = parseOpenedFile(JSON.stringify(legacyRaw));
    expect(opened.kind).toBe('project');
    expect(opened.project.builtinProfiles).toEqual({});
    expect(opened.project.builtinProperties).toEqual({ 'network-42ru-600': { tier: 'rack-kept' } });
    const migratedSw = opened.project.devices.find((d) => d.id === sw.id)!;
    expect(migratedSw.defaultProfileId).toBe('all-8x100g');
    expect(migratedSw.breakoutProfiles.map((p) => p.id)).toEqual(['default', 'all-8x100g']);
    expect(opened.project.variants.find((v) => v.id === genericVariantId(sw.id))?.properties).toEqual({
      tier: 'leaf-generic',
    });
    expect(opened.problems).toEqual(
      expect.arrayContaining([
        expect.stringContaining('ghost-switch'),
        expect.stringContaining('ghost-server'),
      ]),
    );

    const dir = createRawDirectory({
      'main.dclab.yaml': stringifyYamlData({
        schema: PROJECT_FOLDER_SCHEMA,
        name: 'Legacy Folder',
        propertyDefs: legacyRaw.propertyDefs,
        builtinProperties: legacyRaw.builtinProperties,
        builtinProfiles: legacyRaw.builtinProfiles,
        devices: [{ schema: SECTION_SCHEMAS.devices, path: 'devices/default.yaml' }],
        items: [{ schema: SECTION_SCHEMAS.items, path: 'items/default.yaml' }],
      }),
      'devices/default.yaml': stringifyYamlData({ schema: SECTION_SCHEMAS.devices, items: [sw] }),
    });
    const folderLoaded = await loadProjectFolder(dir);
    expect(hasManifestProblem(folderLoaded.problems)).toBe(false);
    expect(folderLoaded.problems.map((p) => p.kind)).toEqual(['unknown-device', 'unknown-device']);
    expect(folderLoaded.problems.map((p) => p.message)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('ghost-switch'),
        expect.stringContaining('ghost-server'),
      ]),
    );
    expect(folderLoaded.project.builtinProfiles).toEqual({});
    expect(folderLoaded.project.builtinProperties).toEqual({ 'network-42ru-600': { tier: 'rack-kept' } });
    expect(folderLoaded.project.devices[0]?.defaultProfileId).toBe('all-8x100g');
    expect(folderLoaded.project.variants.find((v) => v.id === genericVariantId(sw.id))?.properties).toEqual({
      tier: 'leaf-generic',
    });

    const savePlan = planFolderSave(folderLoaded.folder, folderLoaded.project);
    const writtenPaths = savePlan.writes.map((w) => w.path);
    expect(writtenPaths).toEqual(expect.arrayContaining(['main.dclab.yaml', 'devices/default.yaml', 'items/default.yaml']));
    expect(savePlan.writes.find((w) => w.path === 'main.dclab.yaml')!.text).not.toContain('builtinProfiles');
  });

  it('reports unknown devices cleanly when opening a project whose racks or topologies reference missing device ids', () => {
    const design = rackDesign({
      id: 'r1',
      name: 'Legacy Rack',
      templateId: 'network-42ru-600',
      placements: [newPlacement('p1', 'missing-switch', 'SW1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const proj = project({
      name: 'Missing Device Project',
      rackDesigns: [design],
      topologies: [
        {
          id: 't1',
          source: [
            'schema: dc-lab/topology@1',
            'name: Legacy Topo',
            'device_set_groups:',
            '  leaf:',
            '    role: leaf',
            '    count: 2',
            '    device_type: missing-switch',
            '    ports:',
            '      down: ["osfp/{1-2}"]',
            'topo: []',
            '',
          ].join('\n'),
        },
      ],
    });
    const lib = library(proj);
    expect(computeRackMetrics(lib, design).warnings).toEqual(['SW1: unknown device "missing-switch"']);
    const vt = parseVirtual(proj.topologies[0]!.source);
    const hw = topoHardware(lib, vt);
    expect(hw.get('leaf')?.problems.map((p) => p.message)).toEqual(
      expect.arrayContaining([expect.stringContaining('missing-switch')]),
    );
  });

  it('renders DevicesModule with zero built-in devices on a new project and lists only project devices when the example is open', async () => {
    const emptyView = await renderModule(<DevicesModule />, {
      project: project({ name: 'Empty' }),
      tab: 'devices',
      selected: { devices: undefined },
    });
    const emptyText = emptyView.container.textContent;
    expect(emptyText).toContain('Nothing here yet.');
    expect(emptyText).toContain('Select or create a device.');
    expect(emptyText).not.toContain('Built-in item');
    expect(emptyText).not.toContain('Reset to built-in profiles');
    emptyView.unmount();

    const example = await loadExampleFolder();
    const exampleView = await renderModule(<DevicesModule />, {
      project: example.project,
      tab: 'devices',
      selected: { devices: 'switch-64x800g-osfp' },
    });
    const exampleText = exampleView.container.textContent;
    expect(exampleText).toContain('64x800G OSFP Switch (2PSU)');
    expect(exampleText).not.toContain('Built-in item');
    expect(exampleText).not.toContain('Reset to built-in profiles');
    expect(exampleText).not.toContain('8RU 8-GPU Server');
  });
});
