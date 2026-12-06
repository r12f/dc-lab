import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { library } from '../../test/builders';
import { createRawDirectory, loadExampleFolder, loadExampleProject, RAIL_EXAMPLE_FOLDER } from '../../test/examples';
import { newDesign } from '../design/factory';
import { newDevice } from '../device/factory';
import { withPassThrough } from '../device/ports';
import { DEVICE_TEMPLATES } from '../device/templates';
import { DEVICE_SCHEMA } from '../device/types';
import { genericVariantId, ITEM_SCHEMA, type ItemVariant } from '../items/types';
import { effectiveCatalogProperties } from '../items/variants';
import { newLayout } from '../layout/factory';
import { LAYOUT_SCHEMA, LEGACY_LAYOUT_SCHEMA } from '../layout/types';
import { isActiveCable } from '../optics/cable-types';
import { newCable, newOptic } from '../optics/factory';
import { CABLE_SCHEMA, OPTIC_SCHEMA } from '../optics/types';
import { newPropertyDef } from '../properties/properties';
import { newRack, RACK_SCHEMA } from '../rack/types';
import { parseVirtual, TOPOLOGY_SCHEMA, topologyBom, topologyName, topologyView, type Topology } from '../topo/virtual';
import { stringifyYamlData } from '../yaml';
import {
  applyFolderWrites,
  compareFolderPaths,
  FOLDER_SECTIONS,
  hasManifestProblem,
  isPerDesignSection,
  loadProjectFolder,
  newProjectFolder,
  planFolderOverwrite,
  planFolderSave,
  PROJECT_FOLDER_ENTRY,
  PROJECT_FOLDER_ENTRY_JSON,
  PROJECT_FOLDER_ENTRY_YAML,
  PROJECT_FOLDER_SCHEMA,
  projectToFolder,
  renameItemInFolder,
  resolveFolderItemFile,
  resolveNewFolderItemPath,
  SECTION_SCHEMAS,
  type FolderFileRead,
  type FolderSavePlan,
  type FolderWrite,
  type ProjectDirectory,
} from './folder';
import {
  normalizeProject,
  parseOpenedFile,
  serializeCatalogItem,
  serializeDevice,
  serializeProject,
  serializeRack,
} from './serializer';
import { emptyProject, PROJECT_SCHEMA, type Project } from './types';

class MemoryDirectory implements ProjectDirectory {
  private readonly store = new Map<string, FolderFileRead>();
  readonly readCounts = new Map<string, number>();
  private listOrder?: readonly string[];

  constructor(initial: Record<string, string | FolderFileRead> = {}, listOrder?: readonly string[]) {
    let ts = 1000;
    for (const [path, entry] of Object.entries(initial)) {
      if (typeof entry === 'string') {
        this.store.set(path, { text: entry, lastModified: ts });
        ts += 100;
      } else {
        this.store.set(path, entry);
      }
    }
    this.listOrder = listOrder;
  }

  static fromWrites(writes: readonly FolderWrite[], baseTimestamp = 2000): MemoryDirectory {
    const init: Record<string, FolderFileRead> = {};
    writes.forEach((w, idx) => {
      init[w.path] = { text: w.text, lastModified: baseTimestamp + idx * 10 };
    });
    return new MemoryDirectory(init);
  }

  applyWrites(writes: readonly FolderWrite[], timestamp = 5000): void {
    writes.forEach((w, idx) => {
      this.store.set(w.path, { text: w.text, lastModified: timestamp + idx * 10 });
    });
  }

  applyPlan(plan: FolderSavePlan, timestamp = 5000): void {
    for (const delPath of plan.deletes) {
      this.store.delete(delPath);
    }
    this.applyWrites(plan.writes, timestamp);
  }

  textOf(path: string): string | undefined {
    return this.store.get(path)?.text;
  }

  async list(): Promise<readonly string[]> {
    if (this.listOrder) return this.listOrder;
    return [...this.store.keys()];
  }

  async read(path: string): Promise<FolderFileRead> {
    this.readCounts.set(path, (this.readCounts.get(path) ?? 0) + 1);
    const entry = this.store.get(path);
    if (!entry) throw new Error(`ENOENT: ${path}`);
    return entry;
  }
}

function jsonText(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

describe('loadProjectFolder deduplication, problem reporting, and legacy migration', () => {
  it('loads default.json once when matched by both devices/default.json and devices/*.json', async () => {
    const dDefault = { ...newDevice('dev-default'), name: 'Default Switch' };
    const dExtra = { ...newDevice('dev-1'), name: 'Leaf Switch' };
    const dir = new MemoryDirectory(
      {
        [PROJECT_FOLDER_ENTRY_JSON]: jsonText({
          schema: PROJECT_FOLDER_SCHEMA,
          name: 'Dedup test',
          devices: [
            { schema: DEVICE_SCHEMA, path: 'devices/default.json' },
            { schema: DEVICE_SCHEMA, path: 'devices/*.json' },
          ],
        }),
        'devices/default.json': { text: jsonText([dDefault]), lastModified: 1111 },
        'devices/1.json': { text: jsonText(dExtra), lastModified: 2222 },
        'README.md': '# Ignored non-matched file\n',
      },
      ['README.md', 'devices/1.json', 'devices/default.json', PROJECT_FOLDER_ENTRY_JSON],
    );

    const { project, folder, problems } = await loadProjectFolder(dir);
    expect(problems).toEqual([]);
    expect(dir.readCounts.get('devices/default.json')).toBe(1);
    expect(dir.readCounts.get('README.md')).toBeUndefined();

    expect(project.devices.map((d) => d.id)).toEqual(['dev-default', 'dev-1']);
    expect(
      folder.files.map((f) => ({
        path: f.path,
        entryIndex: f.entryIndex,
        form: f.form,
        lastModified: f.lastModified,
        itemIds: f.itemIds,
      })),
    ).toEqual([
      {
        path: 'devices/default.json',
        entryIndex: 0,
        form: 'array',
        lastModified: 1111,
        itemIds: ['dev-default'],
      },
      {
        path: 'devices/1.json',
        entryIndex: 1,
        form: 'single',
        lastModified: 2222,
        itemIds: ['dev-1'],
      },
    ]);
    expect(folder.itemFiles.devices).toEqual({
      'dev-default': 'devices/default.json',
      'dev-1': 'devices/1.json',
    });
  });

  it('reports duplicate ids across and within files, schema mismatches, invalid JSON, unknown sections, and invalid globs', async () => {
    const devA = newDevice('dup-across');
    const devADup = { ...newDevice('dup-across'), name: 'Conflicting copy' };
    const devSame1 = newDevice('dup-within');
    const devSame2 = { ...newDevice('dup-within'), name: 'Second in same file' };
    const wrongSchemaItem = { ...newOptic('wrong-kind', 'module'), schema: OPTIC_SCHEMA };

    const dir = new MemoryDirectory({
      [PROJECT_FOLDER_ENTRY_JSON]: jsonText({
        schema: PROJECT_FOLDER_SCHEMA,
        name: 'Problems test',
        unknown_section: [],
        devices: [
          { schema: DEVICE_SCHEMA, path: '../escape/*.json' },
          { schema: DEVICE_SCHEMA, path: 'devices\\win.json' },
          { schema: DEVICE_SCHEMA, path: '/abs/devices/*.json' },
          { schema: DEVICE_SCHEMA, path: 'devices/*.json' },
        ],
      }),
      'devices/1.json': jsonText([devA, devSame1, devSame2]),
      'devices/2.json': jsonText(devADup),
      'devices/3-wrong-schema.json': jsonText(wrongSchemaItem),
      'devices/4-broken.json': '{ not valid json',
    });

    const { project, problems } = await loadProjectFolder(dir);
    expect(project.devices.map((d) => d.id)).toEqual(['dup-across', 'dup-within']);

    const unknownSec = problems.filter((p) => p.kind === 'unknown-section');
    expect(unknownSec).toHaveLength(1);
    expect(unknownSec[0]!.file).toBe(PROJECT_FOLDER_ENTRY_JSON);
    expect(unknownSec[0]!.message).toContain('unknown_section');

    const badGlobs = problems.filter((p) => p.kind === 'invalid-glob');
    expect(badGlobs).toHaveLength(3);
    for (const p of badGlobs) expect(p.file).toBe(PROJECT_FOLDER_ENTRY_JSON);

    const withinDup = problems.find((p) => p.kind === 'duplicate-id' && p.file === 'devices/1.json');
    expect(withinDup).toBeDefined();
    expect(withinDup!.firstFile).toBe('devices/1.json');
    expect(withinDup!.message).toContain('dup-within');
    expect(withinDup!.message).toContain('devices/1.json');

    const acrossDup = problems.find((p) => p.kind === 'duplicate-id' && p.file === 'devices/2.json');
    expect(acrossDup).toBeDefined();
    expect(acrossDup!.firstFile).toBe('devices/1.json');
    expect(acrossDup!.message).toContain('dup-across');
    expect(acrossDup!.message).toContain('devices/1.json');
    expect(acrossDup!.message).toContain('devices/2.json');

    const mismatch = problems.find((p) => p.kind === 'schema-mismatch');
    expect(mismatch).toBeDefined();
    expect(mismatch!.file).toBe('devices/3-wrong-schema.json');
    expect(mismatch!.message).toContain('devices/3-wrong-schema.json');

    const badJson = problems.find((p) => p.kind === 'invalid-json');
    expect(badJson).toBeDefined();
    expect(badJson!.file).toBe('devices/4-broken.json');
    expect(badJson!.message).toContain('devices/4-broken.json');
  });

  it('reports invalid JSON, wrong schema, or invalid inline metadata on main.dclab.json without empty section fallbacks', async () => {
    const missingRes = await loadProjectFolder(new MemoryDirectory({}));
    expect(missingRes.problems).toHaveLength(1);
    expect(missingRes.problems[0]!.file).toBe(PROJECT_FOLDER_ENTRY);
    expect(hasManifestProblem(missingRes.problems)).toBe(true);

    const badJsonRes = await loadProjectFolder(new MemoryDirectory({ [PROJECT_FOLDER_ENTRY_JSON]: '{oops' }));
    expect(badJsonRes.problems).toHaveLength(1);
    expect(badJsonRes.problems[0]!.kind).toBe('invalid-json');
    expect(badJsonRes.problems[0]!.file).toBe(PROJECT_FOLDER_ENTRY_JSON);
    expect(hasManifestProblem(badJsonRes.problems)).toBe(true);
    for (const sec of FOLDER_SECTIONS) {
      expect(badJsonRes.folder.manifest[sec].length).toBeGreaterThan(0);
    }

    const arrayRootRes = await loadProjectFolder(new MemoryDirectory({ [PROJECT_FOLDER_ENTRY_JSON]: '[]' }));
    expect(arrayRootRes.problems).toHaveLength(1);
    expect(arrayRootRes.problems[0]!.kind).toBe('invalid-manifest');
    expect(arrayRootRes.problems[0]!.file).toBe(PROJECT_FOLDER_ENTRY_JSON);
    expect(hasManifestProblem(arrayRootRes.problems)).toBe(true);

    const v1Res = await loadProjectFolder(
      new MemoryDirectory({ [PROJECT_FOLDER_ENTRY_JSON]: jsonText({ schema: 'dc-lab/project@1', name: 'Old' }) }),
    );
    expect(v1Res.problems).toHaveLength(1);
    expect(v1Res.problems[0]!.kind).toBe('schema-mismatch');
    expect(v1Res.problems[0]!.file).toBe(PROJECT_FOLDER_ENTRY_JSON);
    expect(hasManifestProblem(v1Res.problems)).toBe(true);

    const badMetaRes = await loadProjectFolder(
      new MemoryDirectory({
        [PROJECT_FOLDER_ENTRY_JSON]: jsonText({
          schema: PROJECT_FOLDER_SCHEMA,
          name: 42,
          propertyDefs: [null, { id: '', name: 'Bad' }],
          builtinProperties: { 'sw-1--generic': null },
          builtinProfiles: { 'sw-1': { breakoutProfiles: 'not-an-array' } },
        }),
      }),
    );
    expect(hasManifestProblem(badMetaRes.problems)).toBe(true);
    expect(badMetaRes.problems.map((p) => p.kind)).toEqual([
      'invalid-manifest',
      'invalid-manifest',
      'invalid-manifest',
      'invalid-manifest',
      'invalid-manifest',
    ]);
  });

  it('accepts and migrates legacy design@1 and layout@1 item schemas in data files', async () => {
    const legacyDesign = {
      schema: 'dc-lab/design@1',
      name: 'Compute Pod Rack',
      templateId: 'network-42ru-600',
      placements: [],
      cables: [],
    };
    const legacyLayout = {
      schema: LEGACY_LAYOUT_SCHEMA,
      name: 'Legacy Hall',
      room: { widthMm: 20000, depthMm: 16000 },
      rows: [],
      aisles: [],
      trays: [],
      facilities: [],
      assignments: [],
    };

    const dir = new MemoryDirectory({
      [PROJECT_FOLDER_ENTRY_JSON]: jsonText({
        schema: PROJECT_FOLDER_SCHEMA,
        name: 'Legacy items',
        racks: [{ schema: 'dc-lab/rack-design@1', path: 'racks/*.json' }],
        layouts: [{ schema: LAYOUT_SCHEMA, path: 'layouts/*.json' }],
      }),
      'racks/legacy-rack.json': jsonText(legacyDesign),
      'layouts/legacy-hall.json': jsonText(legacyLayout),
    });

    const { project, problems } = await loadProjectFolder(dir);
    expect(problems).toEqual([]);
    expect(project.rackDesigns).toHaveLength(1);
    expect(project.rackDesigns[0]!.id).toBe('legacy-rack');
    expect(project.rackDesigns[0]!.schema).toBe('dc-lab/rack-design@1');
    expect(project.rackDesigns[0]!.abbr).toBe('CP');
    expect(project.layouts).toHaveLength(1);
    expect(project.layouts[0]!.id).toBe('legacy-hall');
    expect(project.layouts[0]!.schema).toBe(LAYOUT_SCHEMA);
    expect(project.layouts[0]!.colos).toHaveLength(1);
  });

  it('prunes excluded custom property values on load and handles Object.prototype item IDs safely', async () => {
    const devCtor = { ...newDevice('constructor'), name: 'Ctor Switch' };
    const variantProto = {
      schema: ITEM_SCHEMA,
      id: 'toString',
      name: 'Generic Proto',
      target: 'device' as const,
      itemId: 'constructor',
      vendor: 'Generic',
      model: 'Proto',
      properties: { 'rack-only': 'should-be-pruned', 'dev-prop': 'kept' },
    };

    const dir = new MemoryDirectory({
      [PROJECT_FOLDER_ENTRY_JSON]: jsonText({
        schema: PROJECT_FOLDER_SCHEMA,
        name: 'Normalization & Proto Safety',
        propertyDefs: [
          { id: 'rack-only', name: 'Rack Only', appliesTo: ['rack'], type: 'text', showInBom: true },
          { id: 'dev-prop', name: 'Dev Prop', appliesTo: ['device'], type: 'text', showInBom: true },
        ],
        devices: [{ schema: DEVICE_SCHEMA, path: 'devices/*.json' }],
        items: [{ schema: ITEM_SCHEMA, path: 'items/*.json' }],
      }),
      'devices/ctor.json': jsonText(devCtor),
      'items/proto.json': jsonText(variantProto),
    });

    const { project, folder, problems } = await loadProjectFolder(dir);
    expect(problems).toEqual([]);
    expect(project.variants[0]!.properties).toEqual({ 'dev-prop': 'kept' });
    expect(folder.itemFiles.devices.constructor).toBe('devices/ctor.json');
    expect(folder.itemFiles.items.toString).toBe('items/proto.json');
    expect(planFolderSave(folder, project)).toEqual({ writes: [], deletes: [] });

    const renamedFolder = renameItemInFolder(folder, 'devices', 'constructor', 'valueOf');
    const renamedProject = { ...project, devices: [{ ...project.devices[0]!, id: 'valueOf' }] };
    const plan = planFolderSave(renamedFolder, renamedProject);
    expect(plan.writes.map((w) => w.path)).toEqual(['devices/ctor.json']);
    expect(plan.deletes).toEqual([]);
  });
});

describe('planFolderSave per-file save planning and renameItemInFolder', () => {
  it('produces 0 writes without edits, and writes only devices/2.json when editing one device in devices/2.json', async () => {
    const patchPanel = DEVICE_TEMPLATES.find((t) => t.id === 'patch-panel')!.build('pp-1');
    const dev2 = { ...newDevice('sw-2'), name: 'Spine Switch' };
    const topoSource = 'schema: dc-lab/topology@1\nname: Topo 1\ndevice_set_groups:\n  g1:\n    role: leaf\n    count: 2\n';

    const dir = new MemoryDirectory({
      [PROJECT_FOLDER_ENTRY_JSON]: jsonText({
        schema: PROJECT_FOLDER_SCHEMA,
        name: 'Minimal Save Test',
        devices: [{ schema: DEVICE_SCHEMA, path: 'devices/*.json' }],
        topologies: [{ schema: TOPOLOGY_SCHEMA, path: 'topologies/*.yaml' }],
      }),
      'devices/1.json': jsonText([patchPanel]),
      'devices/2.json': jsonText([dev2]),
      'topologies/t-1.yaml': topoSource,
    });

    const { project, folder, problems } = await loadProjectFolder(dir);
    expect(problems).toEqual([]);
    expect(planFolderSave(folder, project)).toEqual({ writes: [], deletes: [] });

    const withRuntimeTwins = {
      ...project,
      devices: [withPassThrough(project.devices[0]!), project.devices[1]!],
      topologies: [
        {
          ...project.topologies[0]!,
          view: { offsets: { nonexistent_group: { dx: 20, dy: 30 } } },
        },
      ],
    };
    expect(planFolderSave(folder, withRuntimeTwins)).toEqual({ writes: [], deletes: [] });

    const editedProject = {
      ...project,
      devices: [withPassThrough(project.devices[0]!), { ...project.devices[1]!, name: 'Updated Spine Switch' }],
    };
    const plan = planFolderSave(folder, editedProject);
    expect(plan.deletes).toEqual([]);
    expect(plan.writes.map((w) => w.path)).toEqual(['devices/2.json']);
    expect(plan.writes[0]!.text.endsWith('\n')).toBe(true);
    const { schema: _s2, ...expectedDev2 } = { ...project.devices[1]!, name: 'Updated Spine Switch' };
    void _s2;
    expect(JSON.parse(plan.writes[0]!.text)).toEqual({ schema: DEVICE_SCHEMA, items: [expectedDev2] });

    const updatedFolder = applyFolderWrites(folder, editedProject, plan);
    expect(planFolderSave(updatedFolder, editedProject)).toEqual({ writes: [], deletes: [] });
  });

  it('appends new items to the first matched file and preserves intra-file item order', async () => {
    const devA = { ...newDevice('dev-a'), name: 'A' };
    const devB = { ...newDevice('dev-b'), name: 'B' };
    const devC = { ...newDevice('dev-c'), name: 'C' };

    const dir = new MemoryDirectory(
      {
        [PROJECT_FOLDER_ENTRY_JSON]: jsonText({
          schema: PROJECT_FOLDER_SCHEMA,
          name: 'Order test',
          devices: [
            { schema: DEVICE_SCHEMA, path: 'devices/default.json' },
            { schema: DEVICE_SCHEMA, path: 'devices/*.json' },
          ],
        }),
        'devices/1.json': jsonText([devA, devB]),
        'devices/2.json': jsonText([devC]),
      },
      ['devices/2.json', 'devices/1.json', PROJECT_FOLDER_ENTRY_JSON],
    );

    const { project, folder } = await loadProjectFolder(dir);
    const devNew = { ...newDevice('dev-new'), name: 'New Device' };
    const nextProject = { ...project, devices: [devC, devB, devA, devNew] };
    const plan = planFolderSave(folder, nextProject);
    expect(plan.deletes).toEqual([]);
    expect(plan.writes.map((w) => w.path)).toEqual(['devices/1.json']);
    const parsedDoc = JSON.parse(plan.writes[0]!.text) as { schema: string; items: { id: string }[] };
    expect(parsedDoc.schema).toBe(DEVICE_SCHEMA);
    expect(parsedDoc.items.map((d) => d.id)).toEqual(['dev-a', 'dev-b', 'dev-new']);
    expect(parsedDoc.items.every((d) => !('schema' in d))).toBe(true);
  });

  it('prefers entry 0 over entry 1 for new items when both files exist and avoids rewriting untouched compact files', async () => {
    const devDef = { ...newDevice('dev-def'), name: 'Default' };
    const devOne = { ...newDevice('dev-one'), name: 'One' };

    const dir = new MemoryDirectory({
      [PROJECT_FOLDER_ENTRY_JSON]: JSON.stringify({
        schema: PROJECT_FOLDER_SCHEMA,
        name: 'Entry priority',
        devices: [
          { schema: DEVICE_SCHEMA, path: 'devices/default.json' },
          { schema: DEVICE_SCHEMA, path: 'devices/*.json' },
        ],
      }),
      'devices/default.json': JSON.stringify([devDef]),
      'devices/1.json': JSON.stringify([devOne]),
    });

    const { project, folder } = await loadProjectFolder(dir);
    expect(planFolderSave(folder, project)).toEqual({ writes: [], deletes: [] });

    const added = { ...newDevice('dev-added'), name: 'Added' };
    const plan = planFolderSave(folder, { ...project, devices: [...project.devices, added] });
    expect(plan.deletes).toEqual([]);
    expect(plan.writes.map((w) => w.path)).toEqual(['devices/default.json']);
    expect((JSON.parse(plan.writes[0]!.text) as { items: { id: string }[] }).items.map((d) => d.id)).toEqual([
      'dev-def',
      'dev-added',
    ]);
  });

  it('creates default.json when no files match a wildcard glob', async () => {
    const dir = new MemoryDirectory({
      [PROJECT_FOLDER_ENTRY_JSON]: jsonText({
        schema: PROJECT_FOLDER_SCHEMA,
        name: 'Empty Folder Glob Fallback',
        devices: [{ schema: DEVICE_SCHEMA, path: 'devices/*.json' }],
        optics: [{ schema: OPTIC_SCHEMA, path: 'optics/**/*.json' }],
      }),
    });

    const { project, folder, problems } = await loadProjectFolder(dir);
    expect(problems).toEqual([]);
    expect(planFolderSave(folder, project)).toEqual({ writes: [], deletes: [] });

    const addedDevice = newDevice('sw-first');
    const addedOptic = newOptic('opt-first', 'module');
    const plan = planFolderSave(folder, { ...project, devices: [addedDevice], optics: [addedOptic] });
    expect(plan.deletes).toEqual([]);
    expect(plan.writes.map((w) => w.path)).toEqual(['devices/default.json', 'optics/default.json']);
    const { schema: _ds, ...addedDeviceNoSchema } = addedDevice;
    void _ds;
    expect(JSON.parse(plan.writes[0]!.text)).toEqual({ schema: DEVICE_SCHEMA, items: [addedDeviceNoSchema] });
    expect(JSON.parse(plan.writes[1]!.text)).toEqual({ schema: OPTIC_SCHEMA, items: [addedOptic] });
  });

  it('writes { schema, items: [] } when deleting the last item of a multi-item file without deleting the file', async () => {
    const dir = new MemoryDirectory({
      [PROJECT_FOLDER_ENTRY_JSON]: jsonText({
        schema: PROJECT_FOLDER_SCHEMA,
        name: 'Delete last item',
        devices: [{ schema: DEVICE_SCHEMA, path: 'devices/*.json' }],
      }),
      'devices/only.json': jsonText(newDevice('d1')),
    });

    const { project, folder } = await loadProjectFolder(dir);
    const plan = planFolderSave(folder, { ...project, devices: [] });
    expect(plan.deletes).toEqual([]);
    expect(plan.writes).toEqual([{ path: 'devices/only.json', text: jsonText({ schema: DEVICE_SCHEMA, items: [] }) }]);

    dir.applyPlan(plan);
    const reloaded = await loadProjectFolder(dir);
    expect(reloaded.problems).toEqual([]);
    expect(reloaded.project.devices).toEqual([]);
    expect(planFolderSave(reloaded.folder, reloaded.project)).toEqual({ writes: [], deletes: [] });
  });

  it('loads legacy bare-item files and rewrites them in { schema, items } form when saved', async () => {
    const dir = new MemoryDirectory({
      [PROJECT_FOLDER_ENTRY_JSON]: jsonText({
        schema: PROJECT_FOLDER_SCHEMA,
        name: 'Legacy bare item form',
        devices: [{ schema: DEVICE_SCHEMA, path: 'devices/*.json' }],
      }),
      'devices/solo.json': jsonText({ ...newDevice('d1'), name: 'Single Device' }),
    });

    const { project, folder } = await loadProjectFolder(dir);
    expect(folder.files[0]!.form).toBe('single');
    expect(planFolderSave(folder, project)).toEqual({ writes: [], deletes: [] });

    const edited1 = { ...project, devices: [{ ...project.devices[0]!, name: 'Edited Single Device' }] };
    const plan1 = planFolderSave(folder, edited1);
    expect(plan1.deletes).toEqual([]);
    expect(plan1.writes).toHaveLength(1);
    expect(plan1.writes[0]!.path).toBe('devices/solo.json');
    const parsed1 = JSON.parse(plan1.writes[0]!.text) as { schema: string; items: Record<string, unknown>[] };
    expect(parsed1.schema).toBe(DEVICE_SCHEMA);
    expect(parsed1.items).toHaveLength(1);
    expect(parsed1.items[0]!.name).toBe('Edited Single Device');
    expect(parsed1.items[0]).not.toHaveProperty('schema');

    const edited2 = { ...edited1, devices: [...edited1.devices, { ...newDevice('d2'), name: 'Second Device' }] };
    const plan2 = planFolderSave(folder, edited2);
    expect(plan2.deletes).toEqual([]);
    expect(plan2.writes.map((w) => w.path)).toEqual(['devices/solo.json']);
    const parsed2 = JSON.parse(plan2.writes[0]!.text) as { schema: string; items: { id: string }[] };
    expect(parsed2.items.map((x) => x.id)).toEqual(['d1', 'd2']);
  });

  it('keeps renamed multi-item entries in their original file and slot via renameItemInFolder', async () => {
    const dir = new MemoryDirectory({
      [PROJECT_FOLDER_ENTRY_JSON]: jsonText({
        schema: PROJECT_FOLDER_SCHEMA,
        name: 'Rename test',
        devices: [{ schema: DEVICE_SCHEMA, path: 'devices/*.json' }],
      }),
      'devices/1.json': jsonText([{ ...newDevice('d1'), name: 'Device 1' }]),
      'devices/2.json': jsonText([{ ...newDevice('d2a'), name: 'Device 2A' }, { ...newDevice('d2b'), name: 'Device 2B' }]),
      'devices/3-solo.json': jsonText({ ...newDevice('solo-old'), name: 'Solo' }),
    });

    const { project, folder } = await loadProjectFolder(dir);
    let nextFolder = renameItemInFolder(folder, 'devices', 'd2a', 'd2a-mid');
    nextFolder = renameItemInFolder(nextFolder, 'devices', 'd2a-mid', 'd2a-renamed');
    nextFolder = renameItemInFolder(nextFolder, 'devices', 'solo-old', 'solo-new');
    expect(renameItemInFolder(nextFolder, 'devices', 'solo-new', 'solo-new')).toBe(nextFolder);
    expect(renameItemInFolder(nextFolder, 'devices', 'does-not-exist', 'x')).toBe(nextFolder);

    const nextProject = {
      ...project,
      devices: project.devices.map((d) => {
        if (d.id === 'd2a') return { ...d, id: 'd2a-renamed' };
        if (d.id === 'solo-old') return { ...d, id: 'solo-new' };
        return d;
      }),
    };
    const plan = planFolderSave(nextFolder, nextProject);
    expect(plan.deletes).toEqual([]);
    expect(plan.writes.map((w) => w.path)).toEqual(['devices/2.json', 'devices/3-solo.json']);
    expect((JSON.parse(plan.writes[0]!.text) as { items: { id: string }[] }).items.map((x) => x.id)).toEqual([
      'd2a-renamed',
      'd2b',
    ]);
    const parsedSolo = JSON.parse(plan.writes[1]!.text) as { schema: string; items: { id: string }[] };
    expect(parsedSolo.schema).toBe(DEVICE_SCHEMA);
    expect(parsedSolo.items.map((x) => x.id)).toEqual(['solo-new']);
  });

  it('writes main.dclab.json only when name, inline settings, or sections changed', async () => {
    const dir = new MemoryDirectory({
      [PROJECT_FOLDER_ENTRY_JSON]: jsonText({
        schema: PROJECT_FOLDER_SCHEMA,
        name: 'Original Name',
        devices: [{ schema: DEVICE_SCHEMA, path: 'devices/*.json' }],
      }),
    });

    const { project, folder } = await loadProjectFolder(dir);
    expect(planFolderSave(folder, project)).toEqual({ writes: [], deletes: [] });

    const namePlan = planFolderSave(folder, { ...project, name: 'Updated Name' });
    expect(namePlan.deletes).toEqual([]);
    expect(namePlan.writes.map((w) => w.path)).toEqual([PROJECT_FOLDER_ENTRY_JSON]);
    expect((JSON.parse(namePlan.writes[0]!.text) as { name: string }).name).toBe('Updated Name');

    const withSettings = {
      ...project,
      propertyDefs: [
        { id: 'asset-tag', name: 'Asset Tag', appliesTo: ['device' as const], type: 'text' as const, showInBom: true },
      ],
      builtinProperties: { 'sw-1--generic': { 'asset-tag': 'AT-1' } },
    };
    expect(planFolderSave(folder, withSettings).writes.map((w) => w.path)).toEqual([PROJECT_FOLDER_ENTRY_JSON]);

    const modifiedSectionsFolder = {
      ...folder,
      manifest: {
        ...folder.manifest,
        devices: [
          { schema: DEVICE_SCHEMA, path: 'devices/default.json' },
          { schema: DEVICE_SCHEMA, path: 'devices/**/*.json' },
        ],
      },
    };
    expect(planFolderSave(modifiedSectionsFolder, project).writes.map((w) => w.path)).toEqual([
      PROJECT_FOLDER_ENTRY_JSON,
    ]);
  });
});

describe('newProjectFolder and projectToFolder conversion', () => {
  it('creates a new JSON project folder with default section globs and round-trips cleanly', async () => {
    const { project, folder, writes } = newProjectFolder('Fresh DC');
    expect(project).toEqual(emptyProject('Fresh DC'));
    expect(folder.entryPath).toBe(PROJECT_FOLDER_ENTRY_JSON);
    expect(writes.map((w) => w.path)).toEqual([PROJECT_FOLDER_ENTRY_JSON]);
    expect(planFolderSave(folder, project)).toEqual({ writes: [], deletes: [] });

    for (const sec of FOLDER_SECTIONS) {
      if (sec === 'topologies') {
        expect(folder.manifest[sec].map((e) => e.path)).toEqual(['topologies/*.yaml']);
      } else if (isPerDesignSection(sec)) {
        expect(folder.manifest[sec].map((e) => e.path)).toEqual([`${sec}/*.json`]);
      } else {
        expect(folder.manifest[sec].map((e) => e.path)).toEqual([`${sec}/default.json`, `${sec}/*.json`]);
      }
    }

    const loaded = await loadProjectFolder(MemoryDirectory.fromWrites(writes));
    expect(loaded.problems).toEqual([]);
    expect(loaded.project).toEqual(emptyProject('Fresh DC'));
    expect(planFolderSave(loaded.folder, loaded.project)).toEqual({ writes: [], deletes: [] });
  });

  it('converts a project across all 8 sections (including schema-less in-memory items) and round-trips cleanly', async () => {
    const dev = newDevice('custom-sw');
    const optic = newOptic('custom-optic', 'module');
    const cable = newCable('custom-cable');
    const rackFrame = newRack('custom-rack');
    const design = newDesign('custom-design', 'Custom Design', 'custom-rack', 'CD');
    const variant: ItemVariant = {
      id: 'custom-sw-item',
      name: 'Generic Model-X',
      target: 'device',
      itemId: 'custom-sw',
      vendor: 'Generic',
      model: 'Model-X',
      properties: { zone: 'A1' },
    };
    const layout = newLayout('custom-layout', 'Hall 1');
    const topo: Topology = { id: 'custom-topo', source: 'schema: dc-lab/topology@1\nname: Mesh\n' };

    const sourceProject = normalizeProject({
      ...emptyProject('Full 8-Section Project'),
      devices: [dev],
      optics: [{ ...optic, schema: OPTIC_SCHEMA }],
      cableMedia: [{ ...cable, schema: 'dc-lab/cable@1' }],
      racks: [rackFrame],
      rackDesigns: [design],
      variants: [{ ...variant, schema: ITEM_SCHEMA }],
      layouts: [layout],
      topologies: [topo],
      propertyDefs: [{ id: 'zone', name: 'Zone', appliesTo: ['device'], type: 'text', showInBom: true }],
    });

    const inMemoryNoSchema = {
      ...sourceProject,
      optics: [optic],
      cableMedia: [cable],
      variants: [variant],
    };
    const { folder, writes } = projectToFolder(inMemoryNoSchema);
    expect(writes.map((w) => w.path)).toEqual([
      PROJECT_FOLDER_ENTRY_JSON,
      'devices/default.json',
      'optics/default.json',
      'cables/default.json',
      'rack_frames/default.json',
      'racks/custom-design.json',
      'items/default.json',
      'layouts/custom-layout.json',
      'topologies/custom-topo.yaml',
    ]);
    expect(planFolderSave(folder, inMemoryNoSchema)).toEqual({ writes: [], deletes: [] });

    for (const sec of ['devices', 'optics', 'cables', 'rack_frames', 'items'] as const) {
      const doc = JSON.parse(writes.find((w) => w.path === `${sec}/default.json`)!.text) as {
        schema: string;
        items: Record<string, unknown>[];
      };
      expect(doc.schema).toBe(SECTION_SCHEMAS[sec]);
      expect(doc.items).toHaveLength(1);
      expect(doc.items[0]).not.toHaveProperty('schema');
    }
    const designDoc = JSON.parse(writes.find((w) => w.path === 'racks/custom-design.json')!.text) as Record<
      string,
      unknown
    >;
    expect(designDoc.schema).toBe(SECTION_SCHEMAS.racks);
    expect(designDoc).not.toHaveProperty('id');
    const layoutDoc = JSON.parse(writes.find((w) => w.path === 'layouts/custom-layout.json')!.text) as Record<
      string,
      unknown
    >;
    expect(layoutDoc.schema).toBe(SECTION_SCHEMAS.layouts);
    expect(layoutDoc).not.toHaveProperty('id');
    expect(writes.find((w) => w.path === 'topologies/custom-topo.yaml')!.text).toBe(topo.source);

    const loaded = await loadProjectFolder(MemoryDirectory.fromWrites(writes));
    expect(loaded.problems).toEqual([]);
    expect(loaded.project).toEqual(sourceProject);
    expect(planFolderSave(loaded.folder, loaded.project)).toEqual({ writes: [], deletes: [] });
  });

  it('opens a project@1 export of the rail example via parseOpenedFile and converts to a project@2 folder deep-equal', async () => {
    const exampleProj = await loadExampleProject();
    const legacyRaw = serializeProject(exampleProj);
    const rawOriginal = JSON.parse(legacyRaw) as Record<string, unknown>;
    expect(rawOriginal.schema).toBe(PROJECT_SCHEMA);
    const expected = normalizeProject(rawOriginal);

    const opened = parseOpenedFile(legacyRaw);
    expect(opened.kind).toBe('project');
    expect(opened.project).toEqual(expected);
    expect(serializeProject(opened.project)).toBe(serializeProject(expected));

    const { folder, writes } = projectToFolder(opened.project);
    expect(writes.map((w) => w.path)).toEqual([
      PROJECT_FOLDER_ENTRY_JSON,
      'devices/default.json',
      'optics/default.json',
      'cables/default.json',
      'rack_frames/default.json',
      'racks/cdu-sidecar-110kw.json',
      'racks/nvl72-800g-compute-rack.json',
      'racks/t0-leaf-rack-8x64x800g.json',
      'racks/t1-spine-rack-8x64x800g.json',
      'topologies/rail-32plane-512su-8x100g.yaml',
    ]);
    expect(planFolderSave(folder, opened.project)).toEqual({ writes: [], deletes: [] });

    const loaded = await loadProjectFolder(MemoryDirectory.fromWrites(writes));
    expect(loaded.problems).toEqual([]);
    const byId = <T extends { id: string }>(xs: readonly T[]) => [...xs].sort((a, b) => compareFolderPaths(a.id, b.id));
    expect({ ...loaded.project, rackDesigns: byId(loaded.project.rackDesigns) }).toEqual({
      ...opened.project,
      rackDesigns: byId(opened.project.rackDesigns),
    });
    expect(planFolderSave(loaded.folder, loaded.project)).toEqual({ writes: [], deletes: [] });

    for (const key of [
      'devices',
      'racks',
      'optics',
      'cableMedia',
      'variants',
      'rackDesigns',
      'layouts',
      'topologies',
    ] as const) {
      for (const item of loaded.project[key]) {
        expect(Object.getOwnPropertySymbols(item)).toEqual([]);
      }
    }
  });
});

describe('standalone exported catalog JSON files placed inside dc-lab/project@2 folders', () => {
  it('restores vendor Items, spec overrides, and custom property definitions across device/rack/optic/cable standalone files and writes clean folder files on Save', async () => {
    const sw = { ...DEVICE_TEMPLATES.find((t) => t.id === 'switch')!.build('new-switch'), name: 'Acme Leaf Switch' };
    const customRack = { ...newRack('new-rack'), name: 'Acme Open Rack' };
    const customOptic = { ...newOptic('new-optic', 'module'), name: 'Acme 800G Optic' };
    const activeBase = BUILTIN_CATALOG.cableMedia.find((c) => isActiveCable(c.type)) ?? BUILTIN_CATALOG.cableMedia[0]!;
    const customCable = { ...structuredClone(activeBase), id: 'new-aec', name: 'Acme 800G AEC' };

    const leadTimeDef = { ...newPropertyDef('property-1', 'Lead time', ['device', 'rack', 'optic', 'cable']), showInBom: true };
    const qualificationDef = { ...newPropertyDef('property-2', 'Qualification', ['device']), showInBom: true };

    const sourceVariants: ItemVariant[] = [
      {
        id: genericVariantId('new-switch'),
        name: 'Generic Acme Leaf Switch',
        target: 'device',
        itemId: 'new-switch',
        vendor: 'Generic',
        model: 'Acme Leaf Switch',
        specs: { typicalW: 750 },
        properties: { 'property-1': '6 weeks' },
      },
      {
        id: 'new-switch-item',
        name: 'Acme SW-800',
        target: 'device',
        itemId: 'new-switch',
        vendor: 'Acme',
        model: 'SW-800',
        specs: { typicalW: 950, maxW: 1100 },
        properties: { 'property-1': '4 weeks', 'property-2': 'Approved' },
      },
      {
        id: genericVariantId('new-rack'),
        name: 'Generic Acme Open Rack',
        target: 'rack',
        itemId: 'new-rack',
        vendor: 'Generic',
        model: 'Acme Open Rack',
        properties: { 'property-1': '8 weeks' },
      },
      {
        id: 'new-rack-item',
        name: 'Acme RACK-48',
        target: 'rack',
        itemId: 'new-rack',
        vendor: 'Acme',
        model: 'RACK-48',
        properties: { 'property-1': '5 weeks' },
      },
      {
        id: genericVariantId('new-optic'),
        name: 'Generic Acme 800G Optic',
        target: 'optic',
        itemId: 'new-optic',
        vendor: 'Generic',
        model: 'Acme 800G Optic',
        properties: { 'property-1': '3 weeks' },
      },
      {
        id: 'new-optic-item',
        name: 'Acme OPT-800',
        target: 'optic',
        itemId: 'new-optic',
        vendor: 'Acme',
        model: 'OPT-800',
        specs: { typicalW: 13.5 },
        properties: { 'property-1': '2 weeks' },
      },
      {
        id: genericVariantId('new-aec'),
        name: 'Generic Acme 800G AEC',
        target: 'cable',
        itemId: 'new-aec',
        vendor: 'Generic',
        model: 'Acme 800G AEC',
        properties: { 'property-1': '2 weeks' },
      },
      {
        id: 'new-aec-item',
        name: 'Acme AEC-800',
        target: 'cable',
        itemId: 'new-aec',
        vendor: 'Acme',
        model: 'AEC-800',
        specs: { typicalW: 4.2 },
        properties: { 'property-1': '1 week' },
      },
    ];

    const sourceProject = {
      ...emptyProject('Source Catalog'),
      devices: [sw],
      racks: [customRack],
      optics: [customOptic],
      cableMedia: [customCable],
      propertyDefs: [leadTimeDef, qualificationDef],
      variants: sourceVariants,
    };
    const sourceLib = library(sourceProject);

    const exportedDeviceJson = `${serializeDevice(sw, effectiveCatalogProperties(sourceLib.variants, sw.id), sourceProject.propertyDefs, sourceLib.variants.of(sw.id))}\n`;
    const exportedRackJson = `${serializeRack(customRack, effectiveCatalogProperties(sourceLib.variants, customRack.id, customRack.properties), sourceProject.propertyDefs, sourceLib.variants.of(customRack.id))}\n`;
    const exportedOpticJson = `${serializeCatalogItem(OPTIC_SCHEMA, customOptic, effectiveCatalogProperties(sourceLib.variants, customOptic.id), sourceProject.propertyDefs, sourceLib.variants.of(customOptic.id))}\n`;
    const exportedCableJson = `${serializeCatalogItem(CABLE_SCHEMA, customCable, effectiveCatalogProperties(sourceLib.variants, customCable.id), sourceProject.propertyDefs, sourceLib.variants.of(customCable.id))}\n`;

    const dir = new MemoryDirectory({
      [PROJECT_FOLDER_ENTRY_JSON]: jsonText({
        schema: PROJECT_FOLDER_SCHEMA,
        name: 'Target Cluster',
        propertyDefs: [],
        builtinProperties: {},
        builtinProfiles: {},
        devices: [
          { schema: DEVICE_SCHEMA, path: 'devices/default.json' },
          { schema: DEVICE_SCHEMA, path: 'devices/*.json' },
        ],
        optics: [
          { schema: OPTIC_SCHEMA, path: 'optics/default.json' },
          { schema: OPTIC_SCHEMA, path: 'optics/*.json' },
        ],
        cables: [
          { schema: CABLE_SCHEMA, path: 'cables/default.json' },
          { schema: CABLE_SCHEMA, path: 'cables/*.json' },
        ],
        rack_frames: [
          { schema: RACK_SCHEMA, path: 'rack_frames/default.json' },
          { schema: RACK_SCHEMA, path: 'rack_frames/*.json' },
        ],
        items: [
          { schema: ITEM_SCHEMA, path: 'items/default.json' },
          { schema: ITEM_SCHEMA, path: 'items/*.json' },
        ],
      }),
      'devices/new-switch.json': exportedDeviceJson,
      'rack_frames/new-rack.json': exportedRackJson,
      'optics/new-optic.json': exportedOpticJson,
      'cables/new-aec.json': exportedCableJson,
    });

    const loaded = await loadProjectFolder(dir);
    expect(loaded.problems).toEqual([]);

    for (const record of [
      loaded.project.devices[0],
      loaded.project.racks[0],
      loaded.project.optics[0],
      loaded.project.cableMedia[0],
    ]) {
      expect(record).toBeDefined();
      expect(record).not.toHaveProperty('variants');
      expect(record).not.toHaveProperty('propertyDefs');
      expect(record).not.toHaveProperty('properties');
    }

    expect(loaded.project.propertyDefs.map((d) => [d.id, d.name, d.appliesTo])).toEqual([
      ['property-1', 'Lead time', ['device', 'rack', 'optic', 'cable']],
      ['property-2', 'Qualification', ['device']],
    ]);

    const loadedLib = library(loaded.project);
    expect(loadedLib.variants.of('new-switch')).toEqual([
      expect.objectContaining({
        id: 'new-switch--generic',
        vendor: 'Generic',
        model: 'Acme Leaf Switch',
        specs: { typicalW: 750 },
        properties: { 'property-1': '6 weeks' },
      }),
      expect.objectContaining({
        id: 'new-switch-item',
        vendor: 'Acme',
        model: 'SW-800',
        specs: { typicalW: 950, maxW: 1100 },
        properties: { 'property-1': '4 weeks', 'property-2': 'Approved' },
      }),
    ]);
    expect(loadedLib.variants.of('new-rack').map((v) => [v.vendor, v.model, v.properties?.['property-1']])).toEqual([
      ['Generic', 'Acme Open Rack', '8 weeks'],
      ['Acme', 'RACK-48', '5 weeks'],
    ]);
    expect(
      loadedLib.variants.of('new-optic').map((v) => [v.vendor, v.model, v.specs?.typicalW, v.properties?.['property-1']]),
    ).toEqual([
      ['Generic', 'Acme 800G Optic', undefined, '3 weeks'],
      ['Acme', 'OPT-800', 13.5, '2 weeks'],
    ]);
    expect(
      loadedLib.variants.of('new-aec').map((v) => [v.vendor, v.model, v.specs?.typicalW, v.properties?.['property-1']]),
    ).toEqual([
      ['Generic', 'Acme 800G AEC', undefined, '2 weeks'],
      ['Acme', 'AEC-800', 4.2, '1 week'],
    ]);

    const renamedProject = {
      ...loaded.project,
      devices: [{ ...loaded.project.devices[0]!, name: 'Acme Leaf Switch Rev B' }],
      variants: loaded.project.variants.map((v) =>
        v.id === 'new-switch--generic'
          ? { ...v, name: 'Generic Acme Leaf Switch Rev B', model: 'Acme Leaf Switch Rev B' }
          : v,
      ),
    };
    const savePlan = planFolderSave(loaded.folder, renamedProject);
    expect(savePlan.deletes).toEqual([]);
    expect(savePlan.writes.map((w) => w.path)).toEqual([
      PROJECT_FOLDER_ENTRY_JSON,
      'devices/new-switch.json',
      'optics/new-optic.json',
      'cables/new-aec.json',
      'rack_frames/new-rack.json',
      'items/default.json',
    ]);

    for (const catPath of [
      'devices/new-switch.json',
      'rack_frames/new-rack.json',
      'optics/new-optic.json',
      'cables/new-aec.json',
    ]) {
      const parsed = JSON.parse(savePlan.writes.find((w) => w.path === catPath)!.text) as {
        schema: string;
        items: Record<string, unknown>[];
      };
      expect(Array.isArray(parsed.items)).toBe(true);
      expect(parsed.items).toHaveLength(1);
      expect(parsed.items[0]).not.toHaveProperty('schema');
      expect(parsed.items[0]).not.toHaveProperty('variants');
      expect(parsed.items[0]).not.toHaveProperty('propertyDefs');
      expect(parsed.items[0]).not.toHaveProperty('properties');
    }

    const savedManifest = JSON.parse(
      savePlan.writes.find((w) => w.path === PROJECT_FOLDER_ENTRY_JSON)!.text,
    ) as { propertyDefs: { id: string; name: string }[] };
    expect(savedManifest.propertyDefs.map((d) => [d.id, d.name])).toEqual([
      ['property-1', 'Lead time'],
      ['property-2', 'Qualification'],
    ]);

    const savedItemsDoc = JSON.parse(savePlan.writes.find((w) => w.path === 'items/default.json')!.text) as {
      schema: string;
      items: ItemVariant[];
    };
    expect(savedItemsDoc.schema).toBe(ITEM_SCHEMA);
    expect(savedItemsDoc.items.every((v) => !('schema' in v))).toBe(true);
    expect(savedItemsDoc.items.map((v) => v.id)).toContain('new-switch-item');
    expect(savedItemsDoc.items.map((v) => v.id)).toContain('new-switch--generic');

    dir.applyPlan(savePlan);
    const reloaded = await loadProjectFolder(dir);
    expect(reloaded.problems).toEqual([]);
    expect(reloaded.project).toEqual(renamedProject);
    expect(planFolderSave(reloaded.folder, reloaded.project)).toEqual({ writes: [], deletes: [] });
  });

  it('reconciles colliding property-1 IDs, merges same-name definitions across targets, synthesizes legacy defs, and keeps items/*.json authoritative', async () => {
    const existingSw = { ...newDevice('core-sw'), name: 'Core Switch' };
    const existingVariant: ItemVariant = {
      schema: ITEM_SCHEMA,
      id: 'core-sw--generic',
      name: 'Generic Core Switch',
      target: 'device',
      itemId: 'core-sw',
      vendor: 'Generic',
      model: 'Core Switch',
      properties: { 'property-1': 'AT-100' },
    };
    const explicitOverrideSku: ItemVariant = {
      schema: ITEM_SCHEMA,
      id: 'new-switch-item',
      name: 'Acme SW-800-Override',
      target: 'device',
      itemId: 'new-switch',
      vendor: 'Acme',
      model: 'SW-800-Override',
      properties: { 'property-1': 'AT-200' },
    };
    const importedSw = {
      ...newDevice('new-switch'),
      name: 'Acme Leaf Switch',
      properties: { 'property-1': '6 weeks', 'rack-only-excluded': 'ShouldDrop' },
      variants: [
        {
          id: 'new-switch-item',
          name: 'Acme SW-800',
          target: 'device',
          itemId: 'new-switch',
          vendor: 'Acme',
          model: 'SW-800',
          properties: { 'property-1': '4 weeks' },
        },
        {
          id: 'new-switch-item-2',
          name: 'Acme SW-800B',
          target: 'device',
          itemId: 'new-switch',
          vendor: 'Acme',
          model: 'SW-800B',
          properties: { 'property-1': '3 weeks', 'shared-zone-alt': 'Pod-West' },
        },
      ],
      propertyDefs: [
        { id: 'property-1', name: 'Lead time', appliesTo: ['device'], type: 'text', showInBom: true },
        { id: 'shared-zone-alt', name: 'Zone', appliesTo: ['device'], type: 'text', showInBom: true },
        { id: 'rack-only-excluded', name: 'Rack Only', appliesTo: ['rack'], type: 'text', showInBom: true },
      ],
    };
    const legacyStandaloneRack = {
      ...newRack('legacy-rack'),
      schema: RACK_SCHEMA,
      name: 'Legacy Rack',
      properties: { 'aisle-code': 'C04' },
    };

    const dir = new MemoryDirectory({
      [PROJECT_FOLDER_ENTRY_JSON]: jsonText({
        schema: PROJECT_FOLDER_SCHEMA,
        name: 'Collision Cluster',
        propertyDefs: [
          { id: 'property-1', name: 'Asset Tag', appliesTo: ['device'], type: 'text', showInBom: true },
          { id: 'zone', name: 'Zone', appliesTo: ['rack'], type: 'text', showInBom: false },
        ],
        devices: [
          { schema: DEVICE_SCHEMA, path: 'devices/default.json' },
          { schema: DEVICE_SCHEMA, path: 'devices/*.json' },
        ],
        rack_frames: [{ schema: RACK_SCHEMA, path: 'rack_frames/*.json' }],
        items: [{ schema: ITEM_SCHEMA, path: 'items/*.json' }],
      }),
      'devices/default.json': jsonText([existingSw]),
      'devices/new-switch.json': jsonText(importedSw),
      'rack_frames/legacy-rack.json': jsonText(legacyStandaloneRack),
      'items/default.json': jsonText([existingVariant, explicitOverrideSku]),
    });

    const { project, folder, problems } = await loadProjectFolder(dir);
    expect(problems).toEqual([]);
    expect(project.propertyDefs).toEqual([
      { id: 'property-1', name: 'Asset Tag', appliesTo: ['device'], type: 'text', showInBom: true },
      { id: 'zone', name: 'Zone', appliesTo: ['rack', 'device'], type: 'text', showInBom: false },
      { id: 'lead-time', name: 'Lead time', appliesTo: ['device'], type: 'text', showInBom: true },
      { id: 'rack-only-excluded', name: 'Rack Only', appliesTo: ['rack'], type: 'text', showInBom: true },
      { id: 'aisle-code', name: 'Aisle code', appliesTo: ['rack'], type: 'text', showInBom: true },
    ]);
    expect(project.variants.find((v) => v.id === 'core-sw--generic')?.properties).toEqual({ 'property-1': 'AT-100' });
    expect(project.variants.find((v) => v.id === 'new-switch--generic')?.properties).toEqual({ 'lead-time': '6 weeks' });
    expect(project.variants.find((v) => v.id === 'new-switch-item')?.model).toBe('SW-800-Override');
    expect(project.variants.find((v) => v.id === 'new-switch-item-2')?.properties).toEqual({
      'lead-time': '3 weeks',
      zone: 'Pod-West',
    });
    expect(project.variants.find((v) => v.id === 'legacy-rack--generic')?.properties).toEqual({ 'aisle-code': 'C04' });

    const plan = planFolderSave(folder, project);
    expect(plan.deletes).toEqual([]);
    expect(plan.writes.map((w) => w.path)).toEqual([
      PROJECT_FOLDER_ENTRY_JSON,
      'devices/new-switch.json',
      'rack_frames/legacy-rack.json',
      'items/default.json',
    ]);
  });
});

describe('planFolderOverwrite stale project data-file cleanup', () => {
  it('identifies prior project data files across empty sections and custom globs while preserving non-project files', async () => {
    const oldSwitch = { ...newDevice('new-switch'), schema: DEVICE_SCHEMA, name: 'Acme Spine Switch' };
    const oldRackDesign = newDesign('old-rack', 'Old Rack', 'rack-42u-600x1200', 'OR');
    const dir = new MemoryDirectory({
      [PROJECT_FOLDER_ENTRY_YAML]: stringifyYamlData({
        schema: PROJECT_FOLDER_SCHEMA,
        name: 'Cluster V1',
        devices: [
          { schema: DEVICE_SCHEMA, path: 'devices/*.yaml' },
          { schema: DEVICE_SCHEMA, path: 'custom-hw/**/*.yaml' },
        ],
        racks: [{ schema: 'dc-lab/rack-design@1', path: 'racks/*.yaml' }],
      }),
      'devices/default.yaml': stringifyYamlData([oldSwitch]),
      'custom-hw/switches/spine.yaml': stringifyYamlData([oldSwitch]),
      'racks/default.yaml': stringifyYamlData([oldRackDesign]),
      'README.md': '# Cluster Notes\n',
      'docs/diagram.svg': '<svg/>\n',
      '.git/HEAD': 'ref: refs/heads/main\n',
    });

    const { folder: v2Folder, writes: v2Writes } = newProjectFolder('Cluster V2');
    const planEmpty = await planFolderOverwrite(dir, v2Folder.manifest, v2Writes);
    expect(planEmpty.matchedPaths).toEqual([
      'custom-hw/switches/spine.yaml',
      'devices/default.yaml',
      'racks/default.yaml',
    ]);
    expect(planEmpty.removePaths).toEqual([
      'custom-hw/switches/spine.yaml',
      'devices/default.yaml',
      'main.dclab.yaml',
      'racks/default.yaml',
    ]);

    const v2WithRack = {
      ...emptyProject('Cluster V2'),
      rackDesigns: [newDesign('v2-rack', 'V2 Rack', 'rack-42u-600x1200', 'V2')],
    };
    const convertedWithRack = projectToFolder(v2WithRack);
    const planWithRack = await planFolderOverwrite(dir, convertedWithRack.folder.manifest, convertedWithRack.writes);
    expect(planWithRack.removePaths).toEqual([
      'custom-hw/switches/spine.yaml',
      'devices/default.yaml',
      'main.dclab.yaml',
      'racks/default.yaml',
    ]);
  });

  it('falls back to effective next-manifest globs when the existing main.dclab.json is malformed or missing', async () => {
    const dir = new MemoryDirectory({
      [PROJECT_FOLDER_ENTRY_JSON]: '{ invalid json',
      'devices/default.json': '[]\n',
      'optics/extra.json': '[]\n',
      'notes.txt': 'keep me\n',
    });
    const sparseManifest = {
      devices: [],
      optics: [],
      cables: [],
      rack_frames: [],
      racks: [],
      items: [],
      layouts: [],
      topologies: [],
    };
    const plan = await planFolderOverwrite(dir, sparseManifest, [{ path: PROJECT_FOLDER_ENTRY_JSON, text: '{}\n' }]);
    expect(plan.matchedPaths).toEqual(['devices/default.json', 'optics/extra.json']);
    expect(plan.removePaths).toEqual(['devices/default.json', 'optics/extra.json']);
  });
});

describe('YAML layout, per-design files, file-level schema, deletes/renames, and unreadable files', () => {
  it('reads .yaml, .yml, and .json data files by extension and preserves format on rewrite', async () => {
    const { schema: _s1, ...devYamlBody } = { ...newDevice('sw-yaml'), name: 'YAML Switch' };
    const { schema: _s2, ...devYmlBody } = { ...newDevice('sw-yml'), name: 'YML Switch' };
    const { schema: _s3, ...devJsonBody } = { ...newDevice('sw-json'), name: 'JSON Switch' };
    void _s1;
    void _s2;
    void _s3;

    const dir = new MemoryDirectory({
      [PROJECT_FOLDER_ENTRY_YAML]: stringifyYamlData({
        schema: PROJECT_FOLDER_SCHEMA,
        name: 'Mixed Formats',
        devices: [
          { schema: DEVICE_SCHEMA, path: 'devices/*.yaml' },
          { schema: DEVICE_SCHEMA, path: 'devices/*.yml' },
          { schema: DEVICE_SCHEMA, path: 'devices/*.json' },
        ],
      }),
      'devices/a.yaml': stringifyYamlData({ schema: DEVICE_SCHEMA, items: [devYamlBody] }),
      'devices/b.yml': stringifyYamlData({ schema: DEVICE_SCHEMA, items: [devYmlBody] }),
      'devices/c.json': jsonText({ schema: DEVICE_SCHEMA, items: [devJsonBody] }),
    });

    const { project, folder, problems } = await loadProjectFolder(dir);
    expect(problems).toEqual([]);
    expect(project.devices.map((d) => d.id)).toEqual(['sw-yaml', 'sw-yml', 'sw-json']);
    expect(planFolderSave(folder, project)).toEqual({ writes: [], deletes: [] });

    const edited = { ...project, devices: project.devices.map((d) => ({ ...d, name: `${d.name} v2` })) };
    const plan = planFolderSave(folder, edited);
    expect(plan.deletes).toEqual([]);
    expect(plan.writes.map((w) => w.path)).toEqual(['devices/a.yaml', 'devices/b.yml', 'devices/c.json']);
    expect(plan.writes[0]!.text.startsWith('schema: dc-lab/device@1\n')).toBe(true);
    expect(plan.writes[1]!.text.startsWith('schema: dc-lab/device@1\n')).toBe(true);
    expect(plan.writes[2]!.text.startsWith('{\n')).toBe(true);
    expect((JSON.parse(plan.writes[2]!.text) as { items: { name: string }[] }).items[0]!.name).toBe('JSON Switch v2');
  });

  it('reports a manifest problem when both main.dclab.yaml and main.dclab.json are present', async () => {
    const dir = new MemoryDirectory({
      [PROJECT_FOLDER_ENTRY_YAML]: stringifyYamlData({ schema: PROJECT_FOLDER_SCHEMA, name: 'YAML Entry' }),
      [PROJECT_FOLDER_ENTRY_JSON]: jsonText({ schema: PROJECT_FOLDER_SCHEMA, name: 'JSON Entry' }),
    });

    const loaded = await loadProjectFolder(dir);
    expect(loaded.problems).toHaveLength(1);
    expect(loaded.problems[0]!.kind).toBe('duplicate-manifest');
    expect(hasManifestProblem(loaded.problems)).toBe(true);
    expect(loaded.problems[0]!.message).toContain(PROJECT_FOLDER_ENTRY_YAML);
    expect(loaded.problems[0]!.message).toContain(PROJECT_FOLDER_ENTRY_JSON);
  });

  it('handles unedited save, single-design edit, add, delete, and rename across racks, layouts, and topologies', async () => {
    const rackA = newDesign('rack-a', 'Rack A', 'network-42ru-600', 'RA');
    const rackB = newDesign('rack-b', 'Rack B', 'network-42ru-600', 'RB');
    const layoutA = newLayout('layout-a', 'Hall A');
    const topoASource = [
      '# Custom comment header',
      'schema: dc-lab/topology@1',
      'name: Fabric A  # inline comment',
      '',
      'device_set_groups:',
      '  leaf:',
      '    role: leaf',
      '    count: 4',
      '    ports:',
      '      down: { ports: p{1-4} }',
      '',
    ].join('\n');
    const topoA: Topology = { id: 'fabric-a', source: topoASource };

    const initialProject: Project = normalizeProject({
      ...emptyProject('Per-Design Lifecycle'),
      rackDesigns: [rackA, rackB],
      layouts: [layoutA],
      topologies: [topoA],
    });
    const dir = MemoryDirectory.fromWrites(projectToFolder(initialProject).writes);

    const loaded = await loadProjectFolder(dir);
    expect(loaded.problems).toEqual([]);
    expect(loaded.project.topologies[0]!.source).toBe(topoASource);
    expect(planFolderSave(loaded.folder, loaded.project)).toEqual({ writes: [], deletes: [] });

    const editedRackProject = {
      ...loaded.project,
      rackDesigns: loaded.project.rackDesigns.map((d) => (d.id === 'rack-a' ? { ...d, name: 'Rack A Updated' } : d)),
    };
    const editPlan = planFolderSave(loaded.folder, editedRackProject);
    expect(editPlan.deletes).toEqual([]);
    expect(editPlan.writes.map((w) => w.path)).toEqual(['racks/rack-a.json']);
    const editedRackDoc = JSON.parse(editPlan.writes[0]!.text) as Record<string, unknown>;
    expect(Object.keys(editedRackDoc)[0]).toBe('schema');
    expect(editedRackDoc.schema).toBe(SECTION_SCHEMAS.racks);
    expect(editedRackDoc.name).toBe('Rack A Updated');
    expect(editedRackDoc).not.toHaveProperty('id');

    dir.applyPlan(editPlan);
    const folderAfterEdit = applyFolderWrites(loaded.folder, editedRackProject, editPlan);
    expect(planFolderSave(folderAfterEdit, editedRackProject)).toEqual({ writes: [], deletes: [] });

    const rackC = newDesign('rack-c', 'Rack C', 'network-42ru-600', 'RC');
    const layoutB = newLayout('layout-b', 'Hall B');
    const topoBSource = '# New topology without trailing newline\nschema: dc-lab/topology@1\nname: Fabric B';
    const topoB: Topology = { id: 'fabric-b', source: topoBSource };
    const withNewProject: Project = {
      ...editedRackProject,
      rackDesigns: [...editedRackProject.rackDesigns, rackC],
      layouts: [...editedRackProject.layouts, layoutB],
      topologies: [...editedRackProject.topologies, topoB],
    };
    const newPlan = planFolderSave(folderAfterEdit, withNewProject);
    expect(newPlan.deletes).toEqual([]);
    expect(newPlan.writes.map((w) => w.path)).toEqual([
      'racks/rack-c.json',
      'layouts/layout-b.json',
      'topologies/fabric-b.yaml',
    ]);
    expect(newPlan.writes.find((w) => w.path === 'topologies/fabric-b.yaml')!.text).toBe(topoBSource);

    dir.applyPlan(newPlan);
    const folderAfterNew = applyFolderWrites(folderAfterEdit, withNewProject, newPlan);
    expect(planFolderSave(folderAfterNew, withNewProject)).toEqual({ writes: [], deletes: [] });

    const deletedProject: Project = {
      ...withNewProject,
      rackDesigns: withNewProject.rackDesigns.filter((d) => d.id !== 'rack-b'),
      layouts: withNewProject.layouts.filter((l) => l.id !== 'layout-a'),
      topologies: withNewProject.topologies.filter((t) => t.id !== 'fabric-a'),
    };
    const delPlan = planFolderSave(folderAfterNew, deletedProject);
    expect(delPlan.writes).toEqual([]);
    expect(delPlan.deletes).toEqual(['layouts/layout-a.json', 'racks/rack-b.json', 'topologies/fabric-a.yaml']);

    dir.applyPlan(delPlan);
    const folderAfterDel = applyFolderWrites(folderAfterNew, deletedProject, delPlan);
    expect(planFolderSave(folderAfterDel, deletedProject)).toEqual({ writes: [], deletes: [] });

    const renamedProject: Project = {
      ...deletedProject,
      rackDesigns: deletedProject.rackDesigns.map((d) => (d.id === 'rack-a' ? { ...d, id: 'rack-alpha' } : d)),
      layouts: deletedProject.layouts.map((l) => (l.id === 'layout-b' ? { ...l, id: 'layout-beta' } : l)),
      topologies: deletedProject.topologies.map((t) => (t.id === 'fabric-b' ? { ...t, id: 'fabric-beta' } : t)),
    };
    const folderAfterRenameCall = renameItemInFolder(
      renameItemInFolder(
        renameItemInFolder(folderAfterDel, 'racks', 'rack-a', 'rack-alpha'),
        'layouts',
        'layout-b',
        'layout-beta',
      ),
      'topologies',
      'fabric-b',
      'fabric-beta',
    );
    const renamePlan = planFolderSave(folderAfterRenameCall, renamedProject);
    expect(renamePlan.writes.map((w) => w.path)).toEqual([
      'racks/rack-alpha.json',
      'layouts/layout-beta.json',
      'topologies/fabric-beta.yaml',
    ]);
    expect(renamePlan.deletes).toEqual(['layouts/layout-b.json', 'racks/rack-a.json', 'topologies/fabric-b.yaml']);
    expect(renamePlan.writes.find((w) => w.path === 'topologies/fabric-beta.yaml')!.text).toBe(topoBSource);

    dir.applyPlan(renamePlan);
    const reloaded = await loadProjectFolder(dir);
    expect(reloaded.problems).toEqual([]);
    expect(reloaded.project.rackDesigns.map((d) => d.id)).toEqual(['rack-alpha', 'rack-c']);
    expect(reloaded.project.layouts.map((l) => l.id)).toEqual(['layout-beta']);
    expect(reloaded.project.topologies).toEqual([{ id: 'fabric-beta', source: topoBSource }]);
    expect(planFolderSave(reloaded.folder, reloaded.project)).toEqual({ writes: [], deletes: [] });
  });

  it('migrates legacy multi-design racks/default.json and JSON-wrapped topology to per-design files and deletes legacy files', async () => {
    const r1 = newDesign('rack-1', 'Rack 1', 'network-42ru-600', 'R1');
    const r2 = newDesign('rack-2', 'Rack 2', 'network-42ru-600', 'R2');
    const r3 = newDesign('rack-3', 'Rack 3', 'network-42ru-600', 'R3');
    const r4 = newDesign('rack-4', 'Rack 4', 'network-42ru-600', 'R4');
    const topoSource = 'schema: dc-lab/topology@1\nname: Legacy Fabric\ndevice_set_groups:\n  s:\n    role: server\n    count: 2\n';

    const dir = new MemoryDirectory({
      [PROJECT_FOLDER_ENTRY_JSON]: jsonText({
        schema: PROJECT_FOLDER_SCHEMA,
        name: 'Legacy Multi-Design',
        racks: [
          { schema: SECTION_SCHEMAS.racks, path: 'racks/default.json' },
          { schema: SECTION_SCHEMAS.racks, path: 'racks/*.json' },
        ],
        topologies: [
          { schema: TOPOLOGY_SCHEMA, path: 'topologies/default.json' },
          { schema: TOPOLOGY_SCHEMA, path: 'topologies/*.json' },
        ],
      }),
      'racks/default.json': jsonText([r1, r2, r3, r4]),
      'topologies/default.json': jsonText([{ schema: TOPOLOGY_SCHEMA, id: 'legacy-topo', source: topoSource }]),
    });

    const loaded = await loadProjectFolder(dir);
    expect(loaded.problems).toEqual([]);
    expect(loaded.project.rackDesigns.map((d) => d.id)).toEqual(['rack-1', 'rack-2', 'rack-3', 'rack-4']);
    expect(loaded.project.topologies).toEqual([{ id: 'legacy-topo', source: topoSource }]);

    const plan = planFolderSave(loaded.folder, loaded.project);
    expect(plan.writes.map((w) => w.path)).toEqual([
      PROJECT_FOLDER_ENTRY_JSON,
      'racks/rack-1.json',
      'racks/rack-2.json',
      'racks/rack-3.json',
      'racks/rack-4.json',
      'topologies/legacy-topo.yaml',
    ]);
    expect(plan.deletes).toEqual(['racks/default.json', 'topologies/default.json']);
    expect(plan.writes.find((w) => w.path === 'topologies/legacy-topo.yaml')!.text).toBe(topoSource);

    dir.applyPlan(plan);
    const reloaded = await loadProjectFolder(dir);
    expect(reloaded.problems).toEqual([]);
    expect(reloaded.project.rackDesigns.map((d) => d.id)).toEqual(['rack-1', 'rack-2', 'rack-3', 'rack-4']);
    expect(reloaded.project.topologies).toEqual([{ id: 'legacy-topo', source: topoSource }]);
    expect(planFolderSave(reloaded.folder, reloaded.project)).toEqual({ writes: [], deletes: [] });
  });

  it('reports file-level schema mismatch, per-design id mismatch, and duplicate-stem problems without deleting rejected files', async () => {
    const { id: _id, ...validRackBody } = newDesign('good-rack', 'Good Rack', 'network-42ru-600', 'GR');
    void _id;

    const dir = new MemoryDirectory({
      [PROJECT_FOLDER_ENTRY_YAML]: stringifyYamlData({
        schema: PROJECT_FOLDER_SCHEMA,
        name: 'Validation Problems',
        devices: [{ schema: DEVICE_SCHEMA, path: 'devices/*.yaml' }],
        racks: [
          { schema: SECTION_SCHEMAS.racks, path: 'racks/*.yaml' },
          { schema: SECTION_SCHEMAS.racks, path: 'racks/*.yml' },
        ],
        layouts: [{ schema: LAYOUT_SCHEMA, path: 'layouts/*.yaml' }],
        topologies: [{ schema: TOPOLOGY_SCHEMA, path: 'topologies/*.yaml' }],
      }),
      'devices/wrong.yaml': stringifyYamlData({
        schema: OPTIC_SCHEMA,
        items: [{ id: 'd1', name: 'Wrong Schema Device' }],
      }),
      'racks/stem-a.yaml': stringifyYamlData({ ...validRackBody, id: 'different-id' }),
      'racks/dup-rack.yaml': stringifyYamlData(validRackBody),
      'racks/dup-rack.yml': stringifyYamlData({ ...validRackBody, name: 'Duplicate Copy' }),
      'layouts/bad-layout.yaml': stringifyYamlData({ schema: DEVICE_SCHEMA, name: 'Wrong Schema Layout' }),
      'topologies/bad-schema.yaml': 'schema: dc-lab/rack-design@1\nname: Wrong\n',
      'topologies/bad-id.yaml': 'schema: dc-lab/topology@1\nid: not-bad-id\nname: Bad ID\n',
    });

    const { project, folder, problems } = await loadProjectFolder(dir);
    expect(project.rackDesigns.map((d) => d.id)).toEqual(['dup-rack']);
    expect(problems.find((p) => p.kind === 'schema-mismatch' && p.file === 'devices/wrong.yaml')?.message).toContain(
      'devices/wrong.yaml',
    );
    expect(problems.find((p) => p.kind === 'schema-mismatch' && p.file === 'layouts/bad-layout.yaml')?.message).toContain(
      'layouts/bad-layout.yaml',
    );
    expect(problems.find((p) => p.kind === 'schema-mismatch' && p.file === 'topologies/bad-schema.yaml')?.message).toContain(
      'topologies/bad-schema.yaml',
    );
    const rackIdMismatch = problems.find((p) => p.kind === 'id-mismatch' && p.file === 'racks/stem-a.yaml');
    expect(rackIdMismatch?.message).toContain('racks/stem-a.yaml');
    expect(rackIdMismatch?.message).toContain('different-id');
    expect(problems.find((p) => p.kind === 'id-mismatch' && p.file === 'topologies/bad-id.yaml')?.message).toContain(
      'topologies/bad-id.yaml',
    );
    const dupStem = problems.find((p) => p.kind === 'duplicate-id' && p.file === 'racks/dup-rack.yml');
    expect(dupStem?.firstFile).toBe('racks/dup-rack.yaml');
    expect(dupStem?.message).toContain('racks/dup-rack.yaml');
    expect(dupStem?.message).toContain('racks/dup-rack.yml');
    expect(planFolderSave(folder, project)).toEqual({ writes: [], deletes: [] });
  });

  it('writes new designs to the directory of the first manifest entry for custom nested globs', async () => {
    const dir = new MemoryDirectory({
      [PROJECT_FOLDER_ENTRY_JSON]: jsonText({
        schema: PROJECT_FOLDER_SCHEMA,
        name: 'Custom Dir',
        racks: [{ schema: SECTION_SCHEMAS.racks, path: 'hw/designs/**/*.json' }],
      }),
    });
    const loaded = await loadProjectFolder(dir);
    expect(loaded.problems).toEqual([]);
    const plan = planFolderSave(loaded.folder, {
      ...loaded.project,
      rackDesigns: [newDesign('pod-rack', 'Pod Rack', 'network-42ru-600', 'PR')],
    });
    expect(plan.deletes).toEqual([]);
    expect(plan.writes.map((w) => w.path)).toEqual(['hw/designs/pod-rack.json']);
  });

  it('loads a YAML project folder and saves edited manifest, catalog, rack, layout, and topology files back as YAML', async () => {
    const { schema: _ds, ...devBody } = { ...newDevice('yaml-sw'), name: 'YAML Switch' };
    const { id: _rid, ...rackBody } = newDesign('yaml-rack', 'YAML Rack', 'network-42ru-600', 'YR');
    const { id: _lid, ...layoutBody } = newLayout('yaml-layout', 'YAML Hall');
    void _ds;
    void _rid;
    void _lid;
    const topoSource = 'schema: dc-lab/topology@1\nname: YAML Topo\ndevice_set_groups: {}\ntopo: []\n';

    const dir = new MemoryDirectory({
      [PROJECT_FOLDER_ENTRY_YAML]: stringifyYamlData({
        schema: PROJECT_FOLDER_SCHEMA,
        name: 'Existing YAML Project',
        propertyDefs: [],
        builtinProperties: {},
        devices: [
          { schema: DEVICE_SCHEMA, path: 'devices/default.yaml' },
          { schema: DEVICE_SCHEMA, path: 'devices/*.yaml' },
        ],
        racks: [{ schema: SECTION_SCHEMAS.racks, path: 'racks/*.yaml' }],
        layouts: [{ schema: LAYOUT_SCHEMA, path: 'layouts/*.yaml' }],
        topologies: [{ schema: TOPOLOGY_SCHEMA, path: 'topologies/*.yaml' }],
      }),
      'devices/default.yaml': stringifyYamlData({ schema: DEVICE_SCHEMA, items: [devBody] }),
      'racks/yaml-rack.yaml': stringifyYamlData(rackBody),
      'layouts/yaml-layout.yaml': stringifyYamlData(layoutBody),
      'topologies/yaml-topo.yaml': topoSource,
    });

    const loaded = await loadProjectFolder(dir);
    expect(loaded.problems).toEqual([]);
    expect(loaded.folder.entryPath).toBe(PROJECT_FOLDER_ENTRY_YAML);
    expect(planFolderSave(loaded.folder, loaded.project)).toEqual({ writes: [], deletes: [] });

    const edited: Project = {
      ...loaded.project,
      name: 'Existing YAML Project v2',
      devices: loaded.project.devices.map((d) => ({ ...d, name: 'YAML Switch v2' })),
      rackDesigns: loaded.project.rackDesigns.map((r) => ({ ...r, name: 'YAML Rack v2' })),
      layouts: loaded.project.layouts.map((l) => ({ ...l, name: 'YAML Hall v2' })),
      topologies: loaded.project.topologies.map((t) => ({ ...t, source: t.source.replace('YAML Topo', 'YAML Topo v2') })),
    };

    const plan = planFolderSave(loaded.folder, edited);
    expect(plan.deletes).toEqual([]);
    expect(plan.writes.map((w) => w.path)).toEqual([
      'main.dclab.yaml',
      'devices/default.yaml',
      'racks/yaml-rack.yaml',
      'layouts/yaml-layout.yaml',
      'topologies/yaml-topo.yaml',
    ]);
    for (const write of plan.writes) {
      expect(write.path.endsWith('.yaml')).toBe(true);
      expect(write.text).toContain('schema: dc-lab/');
      expect(() => JSON.parse(write.text)).toThrow();
    }

    dir.applyPlan(plan);
    const reloaded = await loadProjectFolder(dir);
    expect(reloaded.problems).toEqual([]);
    expect(reloaded.folder.entryPath).toBe(PROJECT_FOLDER_ENTRY_YAML);
    expect(reloaded.project).toEqual(edited);
    expect(planFolderSave(reloaded.folder, reloaded.project)).toEqual({ writes: [], deletes: [] });
  });

  it('tracks unreadable matched data files and routes new multi-item entries to an unused sibling path', async () => {
    const { folder: base } = newProjectFolder('Broken Devices Lab');
    const brokenDevicesText =
      '{\n  "schema": "dc-lab/device@1",\n  "items": [\n    { "id": "leaf-sw", "name": "Acme Leaf Switch" },\n  ]\n}\n';
    const dir = new MemoryDirectory({
      [PROJECT_FOLDER_ENTRY_JSON]: { text: jsonText(base.manifest), lastModified: 1000 },
      'devices/default.json': { text: brokenDevicesText, lastModified: 1200 },
    });

    const loaded = await loadProjectFolder(dir);
    expect(loaded.problems.map((p) => ({ kind: p.kind, file: p.file }))).toEqual([
      { kind: 'invalid-json', file: 'devices/default.json' },
    ]);
    expect(loaded.folder.files).toEqual([]);
    expect(loaded.folder.unreadableFiles).toEqual([
      { path: 'devices/default.json', section: 'devices', entryIndex: 0, lastModified: 1200 },
    ]);

    const newSw = { ...newDevice('added-sw'), name: 'Added Switch' };
    expect(resolveNewFolderItemPath(loaded.folder, 'devices')).toBe('devices/default-2.json');
    expect(resolveFolderItemFile(loaded.folder, 'devices', newSw.id)).toEqual({
      path: 'devices/default-2.json',
      isNew: true,
    });

    const withNew: Project = { ...loaded.project, devices: [newSw] };
    const plan = planFolderSave(loaded.folder, withNew);
    expect(plan.deletes).toEqual([]);
    expect(plan.writes.map((w) => w.path)).toEqual(['devices/default-2.json']);

    dir.applyPlan(plan, 2000);
    expect(dir.textOf('devices/default.json')).toBe(brokenDevicesText);

    const afterSave = applyFolderWrites(loaded.folder, withNew, plan, { 'devices/default-2.json': 2000 });
    expect(afterSave.unreadableFiles).toEqual([
      { path: 'devices/default.json', section: 'devices', entryIndex: 0, lastModified: 1200 },
    ]);
    expect(planFolderSave(afterSave, withNew)).toEqual({ writes: [], deletes: [] });

    const secondSw = { ...newDevice('added-sw-2'), name: 'Second Switch' };
    expect(resolveNewFolderItemPath(afterSave, 'devices')).toBe('devices/default-2.json');
    const secondPlan = planFolderSave(afterSave, { ...withNew, devices: [newSw, secondSw] });
    expect(secondPlan.writes.map((w) => w.path)).toEqual(['devices/default-2.json']);
  });

  it('skips multiple unreadable sibling files and falls back to the literal target when no wildcard entry exists', async () => {
    const { folder: base } = newProjectFolder('Multi Broken');
    const multiLoaded = await loadProjectFolder(
      new MemoryDirectory({
        [PROJECT_FOLDER_ENTRY_JSON]: jsonText(base.manifest),
        'devices/default.json': '{ broken 1',
        'devices/default-2.json': '{ broken 2',
      }),
    );
    expect(resolveNewFolderItemPath(multiLoaded.folder, 'devices')).toBe('devices/default-3.json');

    const literalLoaded = await loadProjectFolder(
      new MemoryDirectory({
        [PROJECT_FOLDER_ENTRY_JSON]: {
          text: jsonText({
            schema: PROJECT_FOLDER_SCHEMA,
            name: 'Literal Only',
            devices: [{ schema: DEVICE_SCHEMA, path: 'devices/default.json' }],
            racks: [{ schema: SECTION_SCHEMAS.racks, path: 'racks/*.json' }],
          }),
          lastModified: 1000,
        },
        'devices/default.json': { text: '{ broken literal', lastModified: 1500 },
        'racks/pod-a.json': { text: '{ broken rack', lastModified: 1600 },
      }),
    );
    expect(literalLoaded.folder.unreadableFiles).toEqual([
      { path: 'devices/default.json', section: 'devices', entryIndex: 0, lastModified: 1500 },
      { path: 'racks/pod-a.json', section: 'racks', entryIndex: 0, lastModified: 1600 },
    ]);
    expect(resolveNewFolderItemPath(literalLoaded.folder, 'devices')).toBe('devices/default.json');

    const nextProject: Project = {
      ...literalLoaded.project,
      devices: [{ ...newDevice('sw-1'), name: 'Replacement Switch' }],
    };
    const plan = planFolderSave(literalLoaded.folder, nextProject);
    expect(plan.writes.map((w) => w.path)).toEqual(['devices/default.json']);

    const afterOverwrite = applyFolderWrites(literalLoaded.folder, nextProject, plan, { 'devices/default.json': 2500 });
    expect(afterOverwrite.unreadableFiles).toEqual([
      { path: 'racks/pod-a.json', section: 'racks', entryIndex: 0, lastModified: 1600 },
    ]);
  });
});

describe('legacy topology migration across project@1 files and project@2 folders', () => {
  it('migrates legacy project@1 and project@2 topologies losslessly into source and strips legacy object fields', async () => {
    const legacySource = [
      '# Top comment preserved',
      'topology: old-header-name # keep header comment',
      'version: 1 # keep version comment',
      '',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 2',
      '    ports:',
      '      nic: p{1-2}',
      '  t0:',
      '    role: tor',
      '    count: 1',
      '    ports:',
      '      down: p{1-2}',
      '',
      'topo:',
      '  - name: s-t',
      '    from: { group: server, ports: nic }',
      '    to:   { group: t0, ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
      '',
    ].join('\n');

    const legacyProject1 = {
      schema: PROJECT_SCHEMA,
      name: 'Legacy Single-File Project',
      topologies: [
        {
          schema: TOPOLOGY_SCHEMA,
          id: 'fabric-east',
          name: 'Display Name Wins',
          source: legacySource,
          view: {
            offsets: { server: { dx: 80, dy: 40 }, ghost_deleted: { dx: 10, dy: 10 } },
            collapsed: ['t0', 'ghost_deleted'],
          },
          bom: {
            devices: { server: 'old-dev' },
            optics: { 'server.nic': 'old-opt' },
            items: { 'sw-800g': 'acme-sw-v1' },
          },
        },
      ],
    };

    const opened = parseOpenedFile(JSON.stringify(legacyProject1));
    expect(opened.kind).toBe('project');
    const migrated1 = opened.project.topologies[0]!;
    expect(Object.keys(migrated1).sort()).toEqual(['id', 'source']);
    expect(migrated1.id).toBe('fabric-east');
    expect(topologyName(migrated1.source)).toBe('Display Name Wins');
    expect(topologyView(migrated1.source)).toEqual({
      offsets: { server: { dx: 80, dy: 40 } },
      collapsed: ['t0'],
    });
    expect(topologyBom(migrated1.source)).toEqual({
      items: { 'sw-800g': 'acme-sw-v1' },
    });
    expect(migrated1.source).toContain('# Top comment preserved');
    expect(migrated1.source).toContain('schema: dc-lab/topology@1 # keep version comment');
    expect(migrated1.source).toContain('name: Display Name Wins # keep header comment');
    expect(migrated1.source).not.toMatch(/^topology:/m);
    expect(migrated1.source).not.toMatch(/^version:/m);
    expect(parseVirtual(migrated1.source, migrated1.id).problems).toEqual([]);

    const serialized1 = JSON.parse(serializeProject(opened.project));
    expect(Object.keys(serialized1.topologies[0]).sort()).toEqual(['id', 'source']);

    const legacyDir = createRawDirectory({
      [PROJECT_FOLDER_ENTRY]: JSON.stringify({
        schema: PROJECT_FOLDER_SCHEMA,
        name: 'Legacy Folder Project',
        topologies: [{ schema: TOPOLOGY_SCHEMA, path: 'topologies/*.json' }],
      }),
      'topologies/default.json': JSON.stringify([legacyProject1.topologies[0]]),
    });
    const loadedFolder = await loadProjectFolder(legacyDir);
    expect(loadedFolder.problems).toEqual([]);
    const migrated2 = loadedFolder.project.topologies[0]!;
    expect(Object.keys(migrated2).sort()).toEqual(['id', 'source']);
    expect(migrated2).toEqual(migrated1);

    const rail = await loadExampleFolder(RAIL_EXAMPLE_FOLDER);
    expect(rail.problems).toEqual([]);
    const railTopo = rail.project.topologies[0]!;
    expect(Object.keys(railTopo).sort()).toEqual(['id', 'source']);
    expect(rail.folder.itemFiles.topologies[railTopo.id]).toBe('topologies/rail-32plane-512su-8x100g.yaml');
    expect(planFolderSave(rail.folder, rail.project)).toEqual({ writes: [], deletes: [] });
    const railV = parseVirtual(railTopo.source, railTopo.id);
    expect(railV.problems).toEqual([]);
    expect(railV.id).toBe('rail-32plane-512su-8x100g');
    expect(railV.name).toBe('rail-32plane-512su-8x100g');
  });
});
