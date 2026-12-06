import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { DEVICE_TEMPLATES } from '../device/templates';
import { buildRackBom } from '../bom/rack-bom';
import { computeRackMetrics } from '../design/metrics';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { genericVariantId } from '../items/types';
import { synthesizeDcLayoutFromTopo } from '../layout/from-topo';
import { Library } from '../library/library';
import {
  hasManifestProblem,
  loadProjectFolder,
  planFolderSave,
  PROJECT_FOLDER_SCHEMA,
  SECTION_SCHEMAS,
} from '../project/folder';
import { parseOpenedFile } from '../project/serializer';
import { emptyProject, PROJECT_SCHEMA, type Project } from '../project/types';
import { estimateTopoBom } from '../topo/bom';
import { topoHardware } from '../topo/hardware';
import { parseVirtual } from '../topo/virtual';
import { stringifyYamlData } from '../yaml';
import { DevicesModule } from '../../features/devices/devices-module';
import { useAppStore } from '../../state/store';
import { CATALOG_DEVICE_FIXTURES, SHIPPED_CATALOG } from './catalog-fixture';
import { createRawDirectory, loadExampleFolder } from './example-project';

const baselineState = {
  project: useAppStore.getInitialState().project,
  selected: structuredClone(useAppStore.getInitialState().selected),
};

afterEach(() => {
  Object.assign(useAppStore.getInitialState(), {
    project: baselineState.project,
    selected: structuredClone(baselineState.selected),
  });
  useAppStore.setState({
    project: baselineState.project,
    selected: structuredClone(baselineState.selected),
  });
});

describe('No built-in device catalog', () => {
  it('ships zero built-in devices while keeping built-in optics, cables, rack frames, and device creation templates', () => {
    expect(BUILTIN_CATALOG.devices).toEqual([]);
    expect(SHIPPED_CATALOG.devices).toEqual([]);
    expect(BUILTIN_CATALOG.racks.length).toBeGreaterThan(0);
    expect(BUILTIN_CATALOG.optics.length).toBeGreaterThan(0);
    expect(BUILTIN_CATALOG.cableMedia.length).toBeGreaterThan(0);
    expect(DEVICE_TEMPLATES.map((t) => t.id)).toEqual(
      expect.arrayContaining(['switch', 'server', 'blanking-panel', 'stiffener', 'brush-panel', 'reserved']),
    );
  });

  it('loads examples/rail-32plane-512su-8x100g with zero built-in devices and identical metrics, BOMs, topology, and layouts', async () => {
    const loaded = await loadExampleFolder();
    expect(loaded.problems).toEqual([]);
    expect(planFolderSave(loaded.folder, loaded.project)).toEqual({ writes: [], deletes: [] });
    expect(loaded.project.builtinProfiles).toEqual({});
    expect(loaded.folder.manifest.builtinProfiles).toBeUndefined();
    expect(loaded.project.devices.map((d) => d.id).sort()).toEqual([
      'cdu-in-row-sidecar-110kw',
      'console-server-48',
      'gpu-tray-1ru-lc-4x800g',
      'leak-tray',
      'pdu-vertical-3ph',
      'power-shelf-mgx-110kw',
      'scaleup-switch-tray-1ru-lc',
      'switch-48x1g-mgmt',
      'switch-48x1g-4x100g-mgmt-dc',
      'switch-64x800g-osfp',
    ].sort());

    const lib = new Library(SHIPPED_CATALOG, loaded.project);
    const byDesign = new Map(loaded.project.rackDesigns.map((d) => [d.id, d]));

    const cduMetrics = computeRackMetrics(lib, byDesign.get('cdu-sidecar-110kw')!);
    expect(cduMetrics).toMatchObject({
      totalUnits: 48,
      usedUnits: 48,
      deviceCount: 1,
      coolingCapacityKw: 110,
      warnings: [],
    });

    const computeMetrics = computeRackMetrics(lib, byDesign.get('nvl72-800g-compute-rack')!);
    expect(computeMetrics).toMatchObject({
      totalUnits: 48,
      usedUnits: 42,
      typicalW: 117580,
      maxW: 140640,
      supplyCapacityW: 439200,
      deviceWeightKg: 1056.4,
      totalWeightKg: 1226.4,
      deviceCount: 34,
      warnings: [],
    });
    expect(buildRackBom(lib, byDesign.get('nvl72-800g-compute-rack')!).find((l) => l.key === 'optic:osfp-800g-2xdr4')?.qty).toBe(72);

    for (const id of ['t0-leaf-rack-8x64x800g', 't1-spine-rack-8x64x800g']) {
      const m = computeRackMetrics(lib, byDesign.get(id)!);
      expect(m).toMatchObject({
        totalUnits: 48,
        usedUnits: 18,
        typicalW: 12845,
        maxW: 22490,
        supplyCapacityW: 69200,
        deviceWeightKg: 228.2,
        totalWeightKg: 498.2,
        deviceCount: 12,
        warnings: [],
      });
      expect(buildRackBom(lib, byDesign.get(id)!).find((l) => l.key === 'optic:osfp-800g-2xdr4-ihs')?.qty).toBe(512);
    }

    const vt = parseVirtual(loaded.project.topologies[0]!.source);
    expect(vt.problems).toEqual([]);
    const hw = topoHardware(lib, vt);
    for (const g of hw.values()) expect(g.problems).toEqual([]);
    const bom = estimateTopoBom(lib, vt, {});
    expect(vt.groups.reduce((s, g) => s + g.count, 0)).toBe(155648);
    expect(bom.links).toBe(8388608);
    expect(bom.lines.map((l) => [l.itemTypeId, l.qty])).toEqual([
      ['gpu-tray-1ru-lc-4x800g', 131072],
      ['switch-64x800g-osfp', 24576],
      ['osfp-800g-2xdr4', 524288],
      ['osfp-800g-2xdr4-ihs', 1572864],
    ]);

    const syn = synthesizeDcLayoutFromTopo({
      topo: vt,
      rackDesigns: loaded.project.rackDesigns,
      lib,
      layoutId: 'l1',
      layoutName: 'L1',
      dcSpec: { ...vt.dc, coloRows: 4, coloColumns: 8, coloPowerKw: 30_000 },
    });
    expect(syn.layout.colos).toHaveLength(32);
    expect(syn.layout.assignments).toHaveLength(20992);
  });

  it('migrates legacy builtinProfiles and builtinProperties on single-file and folder load, reporting problems for absent devices', async () => {
    const sw = CATALOG_DEVICE_FIXTURES.find((d) => d.id === 'switch-64x800g-osfp')!;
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

    // 1. Single-file legacy load (`parseOpenedFile`)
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

    // 2. Folder legacy load (`loadProjectFolder`) opens without fatal manifest error and plans writes on save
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
    const writtenManifest = savePlan.writes.find((w) => w.path === 'main.dclab.yaml')!.text;
    expect(writtenManifest).not.toContain('builtinProfiles');
  });

  it('reports unknown devices cleanly when opening a project whose racks or topologies reference missing device ids', () => {
    const design = newDesign('r1', 'Legacy Rack', 'network-42ru-600');
    design.placements.push(newPlacement('p1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }));
    const project: Project = {
      ...emptyProject('Missing Device Project'),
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
            '    device_type: switch-64x800g-osfp',
            '    ports:',
            '      down: ["osfp/{1-2}"]',
            'topo: []',
            '',
          ].join('\n'),
        },
      ],
    };
    const lib = new Library(SHIPPED_CATALOG, project);
    expect(computeRackMetrics(lib, design).warnings).toEqual(['SW1: unknown device "switch-64x800g-osfp"']);
    const vt = parseVirtual(project.topologies[0]!.source);
    const hw = topoHardware(lib, vt);
    expect(hw.get('leaf')?.problems.map((p) => p.message)).toEqual(
      expect.arrayContaining([expect.stringContaining('switch-64x800g-osfp')]),
    );
  });

  it('renders DevicesModule with zero built-in devices on a new project and lists only project devices when the example is open', async () => {
    const fresh = emptyProject('Empty');
    Object.assign(useAppStore.getInitialState(), {
      project: fresh,
      selected: { ...useAppStore.getInitialState().selected, devices: undefined },
    });
    useAppStore.setState({
      project: fresh,
      selected: { ...useAppStore.getState().selected, devices: undefined },
    });

    const emptyHtml = renderToStaticMarkup(<DevicesModule />);
    expect(emptyHtml).toContain('Nothing here yet.');
    expect(emptyHtml).toContain('Select or create a device.');
    expect(emptyHtml).not.toContain('Built-in item');
    expect(emptyHtml).not.toContain('Reset to built-in profiles');

    const example = await loadExampleFolder();
    Object.assign(useAppStore.getInitialState(), {
      project: example.project,
      selected: { ...useAppStore.getInitialState().selected, devices: 'switch-64x800g-osfp' },
    });
    useAppStore.setState({
      project: example.project,
      selected: { ...useAppStore.getState().selected, devices: 'switch-64x800g-osfp' },
    });

    const exampleHtml = renderToStaticMarkup(<DevicesModule />);
    expect(exampleHtml).toContain('64x800G OSFP Switch (2PSU)');
    expect(exampleHtml).not.toContain('Built-in item');
    expect(exampleHtml).not.toContain('Reset to built-in profiles');
    expect(exampleHtml).not.toContain('8RU 8-GPU Server');
  });
});
