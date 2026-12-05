import { describe, expect, it } from 'vitest';
import LEGACY_PROJECT_RAW from './fixtures/legacy-project.dclab.json?raw';
import { newDesign } from '../design/factory';
import { newDevice } from '../device/factory';
import { withPassThrough } from '../device/ports';
import { DEVICE_TEMPLATES } from '../device/templates';
import { DEVICE_SCHEMA } from '../device/types';
import { genericVariantId, ITEM_SCHEMA, type ItemVariant } from '../items/types';
import { effectiveCatalogProperties } from '../items/variants';
import { newLayout } from '../layout/factory';
import { LAYOUT_SCHEMA, LEGACY_LAYOUT_SCHEMA } from '../layout/types';
import { Library } from '../library/library';
import { isActiveCable } from '../optics/cable-types';
import { newCable, newOptic } from '../optics/factory';
import { CABLE_SCHEMA, OPTIC_SCHEMA } from '../optics/types';
import { newPropertyDef } from '../properties/properties';
import {
  applyFolderWrites,
  compareFolderPaths,
  defaultPathForGlob,
  FOLDER_SECTIONS,
  hasManifestProblem,
  loadProjectFolder,
  matchFolderGlob,
  matchGlobPaths,
  newProjectFolder,
  planFolderOverwrite,
  planFolderSave,
  PROJECT_FOLDER_ENTRY,
  PROJECT_FOLDER_SCHEMA,
  projectToFolder,
  renameItemInFolder,
  validateFolderGlob,
  type FolderFileRead,
  type FolderWrite,
  type ProjectDirectory,
} from '../project/folder';
import {
  normalizeProject,
  parseOpenedFile,
  serializeCatalogItem,
  serializeDevice,
  serializeProject,
  serializeRack,
} from '../project/serializer';
import { emptyProject, PROJECT_SCHEMA } from '../project/types';
import { newRack, RACK_SCHEMA } from '../rack/types';
import { TOPOLOGY_SCHEMA, type Topology } from '../topo/virtual';
import { SHIPPED_CATALOG } from './catalog-fixture';

class MemoryDirectory implements ProjectDirectory {
  private readonly store = new Map<string, FolderFileRead>();
  readonly readCounts = new Map<string, number>();
  private listOrder?: readonly string[];

  constructor(
    initial: Record<string, string | FolderFileRead> = {},
    listOrder?: readonly string[],
  ) {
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

describe('project-folder glob matching, validation, sorting, and default path derivation', () => {
  it.each([
    // Exact paths
    { pattern: 'devices/default.json', path: 'devices/default.json', expected: true },
    { pattern: 'devices/default.json', path: 'devices/other.json', expected: false },
    { pattern: 'devices/default.json', path: 'nested/devices/default.json', expected: false },

    // `*` within one segment (never crosses `/`)
    { pattern: 'devices/*.json', path: 'devices/default.json', expected: true },
    { pattern: 'devices/*.json', path: 'devices/1.json', expected: true },
    { pattern: 'devices/*.json', path: 'devices/.json', expected: true },
    { pattern: 'devices/*.json', path: 'devices/sub/1.json', expected: false },
    { pattern: 'devices/*.json', path: 'optics/1.json', expected: false },
    { pattern: 'devices*1.json', path: 'devices/1.json', expected: false },
    { pattern: 'devices/sw-*-leaf.json', path: 'devices/sw-64p-leaf.json', expected: true },
    { pattern: 'devices/sw-*-leaf.json', path: 'devices/sw--leaf.json', expected: true },
    { pattern: 'devices/sw-*-leaf.json', path: 'devices/sw-a/b-leaf.json', expected: false },

    // `?` within one segment (matches 1 code point, never crosses `/`)
    { pattern: 'devices/?.json', path: 'devices/1.json', expected: true },
    { pattern: 'devices/?.json', path: 'devices/a.json', expected: true },
    { pattern: 'devices/?.json', path: 'devices/10.json', expected: false },
    { pattern: 'devices/?.json', path: 'devices/.json', expected: false },
    { pattern: 'devices?1.json', path: 'devices/1.json', expected: false },
    { pattern: 'devices/sw-??.json', path: 'devices/sw-01.json', expected: true },
    { pattern: 'devices/sw-??.json', path: 'devices/sw-1.json', expected: false },

    // `**` across 0, 1, or multiple directories
    { pattern: 'devices/**/*.json', path: 'devices/1.json', expected: true },
    { pattern: 'devices/**/*.json', path: 'devices/tor/1.json', expected: true },
    { pattern: 'devices/**/*.json', path: 'devices/dc1/row2/tor/1.json', expected: true },
    { pattern: 'devices/**/*.json', path: 'optics/1.json', expected: false },
    { pattern: '**/devices/*.json', path: 'devices/1.json', expected: true },
    { pattern: '**/devices/*.json', path: 'tier0/devices/1.json', expected: true },
    { pattern: '**/devices/*.json', path: 'a/b/devices/1.json', expected: true },
    { pattern: '**/devices/*.json', path: 'devices/sub/1.json', expected: false },
    { pattern: '**/*.json', path: 'root.json', expected: true },
    { pattern: '**/*.json', path: 'devices/1.json', expected: true },
    { pattern: '**/*.json', path: 'a/b/c/1.json', expected: true },
    { pattern: 'devices/**/**/*.json', path: 'devices/1.json', expected: true },
    { pattern: 'devices/**/**/*.json', path: 'devices/a/b/1.json', expected: true },
    { pattern: 'devices/**', path: 'devices/1.json', expected: true },
    { pattern: 'devices/**', path: 'devices/a/b.json', expected: true },
    { pattern: 'devices/**', path: 'devices', expected: false },
    { pattern: '**', path: 'root.json', expected: true },
    { pattern: '**', path: 'a/b/c.json', expected: true },

    // Regex metacharacters in literal segments
    { pattern: 'devices/r+1(a)[2].*.json', path: 'devices/r+1(a)[2].v1.json', expected: true },
    { pattern: 'devices/r+1(a)[2].*.json', path: 'devices/r11(a)[2].v1.json', expected: false },

    // `main.dclab.json` is never a data file
    { pattern: '*.json', path: 'main.dclab.json', expected: false },
    { pattern: '**/*.json', path: 'main.dclab.json', expected: false },
    { pattern: 'main.dclab.json', path: 'main.dclab.json', expected: false },
    { pattern: '**', path: 'main.dclab.json', expected: false },
  ])('matchFolderGlob($pattern, $path) -> $expected', ({ pattern, path, expected }) => {
    expect(matchFolderGlob(pattern, path)).toBe(expected);
  });

  it.each([
    '',
    '/devices/*.json',
    '/main.dclab.json',
    'C:/devices/*.json',
    'c:devices/*.json',
    '../devices/*.json',
    'devices/../optics/*.json',
    'devices/..',
    '..',
    './devices/*.json',
    'devices/./*.json',
    '.',
    'devices\\*.json',
    'devices\\default.json',
    'devices/',
    'devices//*.json',
  ])('rejects invalid glob path %j', (badPattern) => {
    expect(validateFolderGlob(badPattern)).toBeDefined();
    expect(matchFolderGlob(badPattern, 'devices/1.json')).toBe(false);
    expect(matchGlobPaths(badPattern, ['devices/1.json'])).toEqual([]);
  });

  it('sorts matched paths in deterministic Unicode code-point order', () => {
    const unsorted = [
      'devices/b.json',
      'devices/2.json',
      'devices/10.json',
      'devices/A.json',
      'devices/1.json',
      'main.dclab.json',
    ];
    expect(matchGlobPaths('devices/*.json', unsorted)).toEqual([
      'devices/1.json',
      'devices/10.json',
      'devices/2.json',
      'devices/A.json',
      'devices/b.json',
    ]);
    expect(compareFolderPaths('devices/10.json', 'devices/2.json')).toBeLessThan(0);
    expect(compareFolderPaths('devices/A.json', 'devices/a.json')).toBeLessThan(0);
  });

  it.each([
    ['devices/*.json', 'devices/default.json'],
    ['devices/**/*.json', 'devices/default.json'],
    ['**/devices/**/*.json', 'devices/default.json'],
    ['devices/default.json', 'devices/default.json'],
    ['devices/sw-*.json', 'devices/sw-default.json'],
    ['*.json', 'default.json'],
    ['devices/**', 'devices/default.json'],
  ])('defaultPathForGlob(%j) -> %j', (pattern, expected) => {
    expect(defaultPathForGlob(pattern)).toBe(expected);
  });
});

describe('loadProjectFolder deduplication, problem reporting, and legacy migration', () => {
  it('loads default.json once when matched by both devices/default.json and devices/*.json', async () => {
    const dDefault = { ...newDevice('dev-default'), name: 'Default Switch' };
    const dExtra = { ...newDevice('dev-1'), name: 'Leaf Switch' };
    const dir = new MemoryDirectory(
      {
        [PROJECT_FOLDER_ENTRY]: jsonText({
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
      // Deliberately reverse OS directory listing order
      ['README.md', 'devices/1.json', 'devices/default.json', PROJECT_FOLDER_ENTRY],
    );

    const { project, folder, problems } = await loadProjectFolder(dir);
    expect(problems).toEqual([]);
    expect(dir.readCounts.get('devices/default.json')).toBe(1);
    expect(dir.readCounts.get('README.md')).toBeUndefined();

    // Entry 0 (`devices/default.json`) loads before Entry 1 (`devices/1.json`)
    expect(project.devices.map((d) => d.id)).toEqual(['dev-default', 'dev-1']);
    expect(folder.files.map((f) => ({
      path: f.path,
      entryIndex: f.entryIndex,
      form: f.form,
      lastModified: f.lastModified,
      itemIds: f.itemIds,
    }))).toEqual([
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

  it('reports duplicate ids across files (naming both files), duplicate ids within one file, schema mismatches, invalid JSON, unknown sections, and invalid globs', async () => {
    const devA = newDevice('dup-across');
    const devADup = { ...newDevice('dup-across'), name: 'Conflicting copy' };
    const devSame1 = newDevice('dup-within');
    const devSame2 = { ...newDevice('dup-within'), name: 'Second in same file' };
    const wrongSchemaItem = { ...newOptic('wrong-kind', 'module'), schema: OPTIC_SCHEMA };

    const dir = new MemoryDirectory({
      [PROJECT_FOLDER_ENTRY]: jsonText({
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

    // Valid first occurrences still load cleanly
    expect(project.devices.map((d) => d.id)).toEqual(['dup-across', 'dup-within']);

    // Unknown section key on main.dclab.json
    const unknownSec = problems.filter((p) => p.kind === 'unknown-section');
    expect(unknownSec).toHaveLength(1);
    expect(unknownSec[0].file).toBe(PROJECT_FOLDER_ENTRY);
    expect(unknownSec[0].message).toContain('unknown_section');

    // Invalid globs on main.dclab.json
    const badGlobs = problems.filter((p) => p.kind === 'invalid-glob');
    expect(badGlobs).toHaveLength(3);
    for (const p of badGlobs) {
      expect(p.file).toBe(PROJECT_FOLDER_ENTRY);
    }

    // Duplicate ID within devices/1.json
    const withinDup = problems.find(
      (p) => p.kind === 'duplicate-id' && p.file === 'devices/1.json',
    );
    expect(withinDup).toBeDefined();
    expect(withinDup!.firstFile).toBe('devices/1.json');
    expect(withinDup!.message).toContain('dup-within');
    expect(withinDup!.message).toContain('devices/1.json');

    // Duplicate ID across devices/1.json and devices/2.json (names BOTH files)
    const acrossDup = problems.find(
      (p) => p.kind === 'duplicate-id' && p.file === 'devices/2.json',
    );
    expect(acrossDup).toBeDefined();
    expect(acrossDup!.firstFile).toBe('devices/1.json');
    expect(acrossDup!.message).toContain('dup-across');
    expect(acrossDup!.message).toContain('devices/1.json');
    expect(acrossDup!.message).toContain('devices/2.json');

    // Schema mismatch naming devices/3-wrong-schema.json
    const mismatch = problems.find((p) => p.kind === 'schema-mismatch');
    expect(mismatch).toBeDefined();
    expect(mismatch!.file).toBe('devices/3-wrong-schema.json');
    expect(mismatch!.message).toContain('devices/3-wrong-schema.json');

    // Invalid JSON naming devices/4-broken.json
    const badJson = problems.find((p) => p.kind === 'invalid-json');
    expect(badJson).toBeDefined();
    expect(badJson!.file).toBe('devices/4-broken.json');
    expect(badJson!.message).toContain('devices/4-broken.json');
  });

  it('reports invalid JSON, wrong schema, or invalid inline metadata on main.dclab.json without producing an empty []-section fallback folder', async () => {
    const missingDir = new MemoryDirectory({});
    const missingRes = await loadProjectFolder(missingDir);
    expect(missingRes.problems).toHaveLength(1);
    expect(missingRes.problems[0].file).toBe(PROJECT_FOLDER_ENTRY);
    expect(hasManifestProblem(missingRes.problems)).toBe(true);

    const badJsonDir = new MemoryDirectory({ [PROJECT_FOLDER_ENTRY]: '{oops' });
    const badJsonRes = await loadProjectFolder(badJsonDir);
    expect(badJsonRes.problems).toHaveLength(1);
    expect(badJsonRes.problems[0].kind).toBe('invalid-json');
    expect(badJsonRes.problems[0].file).toBe(PROJECT_FOLDER_ENTRY);
    expect(hasManifestProblem(badJsonRes.problems)).toBe(true);
    for (const sec of FOLDER_SECTIONS) {
      expect(badJsonRes.folder.manifest[sec].length).toBeGreaterThan(0);
    }

    const arrayRootDir = new MemoryDirectory({ [PROJECT_FOLDER_ENTRY]: '[]' });
    const arrayRootRes = await loadProjectFolder(arrayRootDir);
    expect(arrayRootRes.problems).toHaveLength(1);
    expect(arrayRootRes.problems[0].kind).toBe('invalid-manifest');
    expect(arrayRootRes.problems[0].file).toBe(PROJECT_FOLDER_ENTRY);
    expect(hasManifestProblem(arrayRootRes.problems)).toBe(true);

    const v1Dir = new MemoryDirectory({
      [PROJECT_FOLDER_ENTRY]: jsonText({ schema: 'dc-lab/project@1', name: 'Old' }),
    });
    const v1Res = await loadProjectFolder(v1Dir);
    expect(v1Res.problems).toHaveLength(1);
    expect(v1Res.problems[0].kind).toBe('schema-mismatch');
    expect(v1Res.problems[0].file).toBe(PROJECT_FOLDER_ENTRY);
    expect(hasManifestProblem(v1Res.problems)).toBe(true);

    const badMetaDir = new MemoryDirectory({
      [PROJECT_FOLDER_ENTRY]: jsonText({
        schema: PROJECT_FOLDER_SCHEMA,
        name: 42,
        propertyDefs: [null, { id: '', name: 'Bad' }],
        builtinProperties: { 'switch-64x800g-osfp--generic': null },
        builtinProfiles: { 'switch-64x800g-osfp': { breakoutProfiles: 'not-an-array' } },
      }),
    });
    const badMetaRes = await loadProjectFolder(badMetaDir);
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
      id: 'legacy-rack',
      name: 'Compute Pod Rack',
      templateId: 'network-42ru-600',
      placements: [],
      cables: [],
    };
    const legacyLayout = {
      schema: LEGACY_LAYOUT_SCHEMA,
      id: 'legacy-hall',
      name: 'Legacy Hall',
      room: { widthMm: 20000, depthMm: 16000 },
      rows: [],
      aisles: [],
      trays: [],
      facilities: [],
      assignments: [],
    };

    const dir = new MemoryDirectory({
      [PROJECT_FOLDER_ENTRY]: jsonText({
        schema: PROJECT_FOLDER_SCHEMA,
        name: 'Legacy items',
        racks: [{ schema: 'dc-lab/rack-design@1', path: 'racks/*.json' }],
        layouts: [{ schema: LAYOUT_SCHEMA, path: 'layouts/*.json' }],
      }),
      'racks/pod.json': jsonText(legacyDesign),
      'layouts/hall.json': jsonText(legacyLayout),
    });

    const { project, problems } = await loadProjectFolder(dir);
    expect(problems).toEqual([]);
    expect(project.rackDesigns).toHaveLength(1);
    expect(project.rackDesigns[0].schema).toBe('dc-lab/rack-design@1');
    expect(project.rackDesigns[0].abbr).toBe('CP');
    expect(project.layouts).toHaveLength(1);
    expect(project.layouts[0].schema).toBe(LAYOUT_SCHEMA);
    expect(project.layouts[0].colos).toHaveLength(1);
  });

  it('prunes excluded custom property values on load just like normalizeProject and handles Object.prototype item IDs safely', async () => {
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
      [PROJECT_FOLDER_ENTRY]: jsonText({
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
    expect(project.variants[0].properties).toEqual({ 'dev-prop': 'kept' });
    expect(folder.itemFiles.devices.constructor).toBe('devices/ctor.json');
    expect(folder.itemFiles.items.toString).toBe('items/proto.json');
    expect(planFolderSave(folder, project)).toEqual([]);

    const renamedFolder = renameItemInFolder(folder, 'devices', 'constructor', 'valueOf');
    const renamedProject = {
      ...project,
      devices: [{ ...project.devices[0], id: 'valueOf' }],
    };
    const writes = planFolderSave(renamedFolder, renamedProject);
    expect(writes.map((w) => w.path)).toEqual(['devices/ctor.json']);
  });
});

describe('planFolderSave per-file save planning and renameItemInFolder', () => {
  it('produces 0 writes without edits, and writes only devices/2.json when editing one device in devices/2.json', async () => {
    const patchPanel = DEVICE_TEMPLATES.find((t) => t.id === 'patch-panel')!.build('pp-1');
    const dev2 = { ...newDevice('sw-2'), name: 'Spine Switch' };
    const topo: Topology = {
      schema: TOPOLOGY_SCHEMA,
      id: 't-1',
      name: 'Topo 1',
      source: 'topology: t-1\nversion: 1\ndevice_set_groups:\n  g1:\n    role: leaf\n    count: 2\n',
    };

    const dir = new MemoryDirectory({
      [PROJECT_FOLDER_ENTRY]: jsonText({
        schema: PROJECT_FOLDER_SCHEMA,
        name: 'Minimal Save Test',
        devices: [{ schema: DEVICE_SCHEMA, path: 'devices/*.json' }],
        topologies: [{ schema: TOPOLOGY_SCHEMA, path: 'topologies/*.json' }],
      }),
      'devices/1.json': jsonText([patchPanel]),
      'devices/2.json': jsonText([dev2]),
      'topologies/1.json': jsonText([topo]),
    });

    const { project, folder, problems } = await loadProjectFolder(dir);
    expect(problems).toEqual([]);

    // Load -> planFolderSave without edits -> 0 writes
    expect(planFolderSave(folder, project)).toEqual([]);

    // Even if in-memory device carries derived passThroughOf twins or topology carries stale view for removed group,
    // save transforms normalize them back to identical saved output -> 0 writes
    const withRuntimeTwins = {
      ...project,
      devices: [withPassThrough(project.devices[0]), project.devices[1]],
      topologies: [
        {
          ...project.topologies[0],
          view: { offsets: { nonexistent_group: { dx: 20, dy: 30 } } },
        },
      ],
    };
    expect(planFolderSave(folder, withRuntimeTwins)).toEqual([]);

    // Edit one device in devices/2.json -> ONLY devices/2.json is written
    const editedProject = {
      ...project,
      devices: [
        withPassThrough(project.devices[0]),
        { ...project.devices[1], name: 'Updated Spine Switch' },
      ],
    };
    const writes = planFolderSave(folder, editedProject);
    expect(writes.map((w) => w.path)).toEqual(['devices/2.json']);
    expect(writes[0].text.endsWith('\n')).toBe(true);
    expect(JSON.parse(writes[0].text)).toEqual([
      { ...project.devices[1], name: 'Updated Spine Switch' },
    ]);

    // Applying writes updates folder state so a subsequent save without further edits yields 0 writes
    const updatedFolder = applyFolderWrites(folder, editedProject, writes);
    expect(planFolderSave(updatedFolder, editedProject)).toEqual([]);
  });

  it('appends new items to the first matched file (devices/1.json before devices/2.json, or entry 0 before entry 1) and preserves intra-file item order', async () => {
    const devA = { ...newDevice('dev-a'), name: 'A' };
    const devB = { ...newDevice('dev-b'), name: 'B' };
    const devC = { ...newDevice('dev-c'), name: 'C' };

    const dir = new MemoryDirectory(
      {
        [PROJECT_FOLDER_ENTRY]: jsonText({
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
      // Listed out of order; code-point sorting still makes devices/1.json first
      ['devices/2.json', 'devices/1.json', PROJECT_FOLDER_ENTRY],
    );

    const { project, folder } = await loadProjectFolder(dir);
    const devNew = { ...newDevice('dev-new'), name: 'New Device' };

    // Reorder project.devices in memory ([devC, devB, devA, devNew]):
    // devices/1.json must keep [devA, devB] order and append devNew; devices/2.json must stay untouched!
    const nextProject = {
      ...project,
      devices: [devC, devB, devA, devNew],
    };
    const writes = planFolderSave(folder, nextProject);
    expect(writes.map((w) => w.path)).toEqual(['devices/1.json']);
    const savedIds = (JSON.parse(writes[0].text) as { id: string }[]).map((d) => d.id);
    expect(savedIds).toEqual(['dev-a', 'dev-b', 'dev-new']);
  });

  it('prefers entry 0 (devices/default.json) over entry 1 (devices/1.json) for new items when both files exist, and avoids rewriting compact untouched files', async () => {
    const devDef = { ...newDevice('dev-def'), name: 'Default' };
    const devOne = { ...newDevice('dev-one'), name: 'One' };

    const dir = new MemoryDirectory({
      // Compact JSON without pretty formatting on untouched files
      [PROJECT_FOLDER_ENTRY]: JSON.stringify({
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
    expect(planFolderSave(folder, project)).toEqual([]);

    const added = { ...newDevice('dev-added'), name: 'Added' };
    const nextProject = { ...project, devices: [...project.devices, added] };
    const writes = planFolderSave(folder, nextProject);

    // Only devices/default.json is written; devices/1.json and main.dclab.json stay untouched
    expect(writes.map((w) => w.path)).toEqual(['devices/default.json']);
    expect((JSON.parse(writes[0].text) as { id: string }[]).map((d) => d.id)).toEqual([
      'dev-def',
      'dev-added',
    ]);
  });

  it('creates devices/default.json when folder has no matched files and manifest only has devices/*.json (or **/*.json)', async () => {
    const dir = new MemoryDirectory({
      [PROJECT_FOLDER_ENTRY]: jsonText({
        schema: PROJECT_FOLDER_SCHEMA,
        name: 'Empty Folder Glob Fallback',
        devices: [{ schema: DEVICE_SCHEMA, path: 'devices/*.json' }],
        optics: [{ schema: OPTIC_SCHEMA, path: 'optics/**/*.json' }],
      }),
    });

    const { project, folder, problems } = await loadProjectFolder(dir);
    expect(problems).toEqual([]);
    expect(planFolderSave(folder, project)).toEqual([]);

    const addedDevice = newDevice('sw-first');
    const addedOptic = newOptic('opt-first', 'module');
    const nextProject = {
      ...project,
      devices: [addedDevice],
      optics: [addedOptic],
    };

    const writes = planFolderSave(folder, nextProject);
    expect(writes.map((w) => w.path)).toEqual([
      'devices/default.json',
      'optics/default.json',
    ]);
    expect(JSON.parse(writes[0].text)).toEqual([addedDevice]);
    expect(JSON.parse(writes[1].text)).toEqual([
      { schema: OPTIC_SCHEMA, ...addedOptic },
    ]);
  });

  it('writes [] when deleting the last item of a file and never deletes the file', async () => {
    const d1 = newDevice('d1');
    const dir = new MemoryDirectory({
      [PROJECT_FOLDER_ENTRY]: jsonText({
        schema: PROJECT_FOLDER_SCHEMA,
        name: 'Delete last item',
        devices: [{ schema: DEVICE_SCHEMA, path: 'devices/*.json' }],
      }),
      'devices/only.json': jsonText(d1),
    });

    const { project, folder } = await loadProjectFolder(dir);
    const emptied = { ...project, devices: [] };
    const writes = planFolderSave(folder, emptied);
    expect(writes).toEqual([{ path: 'devices/only.json', text: '[]\n' }]);

    // Reloading after writing []\n succeeds with 0 problems and 0 further writes
    dir.applyWrites(writes);
    const reloaded = await loadProjectFolder(dir);
    expect(reloaded.problems).toEqual([]);
    expect(reloaded.project.devices).toEqual([]);
    expect(planFolderSave(reloaded.folder, reloaded.project)).toEqual([]);
  });

  it('preserves single-object form while holding one item and converts to an array when a second item lands in it', async () => {
    const d1 = { ...newDevice('d1'), name: 'Single Device' };
    const dir = new MemoryDirectory({
      [PROJECT_FOLDER_ENTRY]: jsonText({
        schema: PROJECT_FOLDER_SCHEMA,
        name: 'Single object form',
        devices: [{ schema: DEVICE_SCHEMA, path: 'devices/*.json' }],
      }),
      'devices/solo.json': jsonText(d1),
    });

    const { project, folder } = await loadProjectFolder(dir);
    expect(folder.files[0].form).toBe('single');

    // Editing the single item keeps single-object JSON (not an array)
    const edited1 = {
      ...project,
      devices: [{ ...project.devices[0], name: 'Edited Single Device' }],
    };
    const writes1 = planFolderSave(folder, edited1);
    expect(writes1).toHaveLength(1);
    expect(writes1[0].path).toBe('devices/solo.json');
    const parsedSingle = JSON.parse(writes1[0].text) as unknown;
    expect(Array.isArray(parsedSingle)).toBe(false);
    expect((parsedSingle as { name: string }).name).toBe('Edited Single Device');

    // Adding a second item turns devices/solo.json into a 2-item array
    const d2 = { ...newDevice('d2'), name: 'Second Device' };
    const edited2 = {
      ...edited1,
      devices: [...edited1.devices, d2],
    };
    const writes2 = planFolderSave(folder, edited2);
    expect(writes2).toHaveLength(1);
    expect(writes2[0].path).toBe('devices/solo.json');
    const parsedArr = JSON.parse(writes2[0].text) as unknown;
    expect(Array.isArray(parsedArr)).toBe(true);
    expect((parsedArr as { id: string }[]).map((x) => x.id)).toEqual(['d1', 'd2']);
  });

  it('keeps a renamed item in its original file and slot via renameItemInFolder', async () => {
    const d1 = { ...newDevice('d1'), name: 'Device 1' };
    const d2a = { ...newDevice('d2a'), name: 'Device 2A' };
    const d2b = { ...newDevice('d2b'), name: 'Device 2B' };
    const solo = { ...newDevice('solo-old'), name: 'Solo' };

    const dir = new MemoryDirectory({
      [PROJECT_FOLDER_ENTRY]: jsonText({
        schema: PROJECT_FOLDER_SCHEMA,
        name: 'Rename test',
        devices: [{ schema: DEVICE_SCHEMA, path: 'devices/*.json' }],
      }),
      'devices/1.json': jsonText([d1]),
      'devices/2.json': jsonText([d2a, d2b]),
      'devices/3-solo.json': jsonText(solo),
    });

    const { project, folder } = await loadProjectFolder(dir);

    // Rename d2a -> d2a-renamed (in multi-item array file) and solo-old -> solo-new (in single-object file)
    let nextFolder = renameItemInFolder(folder, 'devices', 'd2a', 'd2a-mid');
    nextFolder = renameItemInFolder(nextFolder, 'devices', 'd2a-mid', 'd2a-renamed');
    nextFolder = renameItemInFolder(nextFolder, 'devices', 'solo-old', 'solo-new');
    // No-op when id is equal or unknown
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

    const writes = planFolderSave(nextFolder, nextProject);
    // devices/1.json and main.dclab.json are untouched!
    expect(writes.map((w) => w.path)).toEqual(['devices/2.json', 'devices/3-solo.json']);

    // d2a-renamed stays at index 0 before d2b in devices/2.json
    expect((JSON.parse(writes[0].text) as { id: string }[]).map((x) => x.id)).toEqual([
      'd2a-renamed',
      'd2b',
    ]);
    // solo-new stays a single JSON object in devices/3-solo.json
    const parsedSolo = JSON.parse(writes[1].text) as unknown;
    expect(Array.isArray(parsedSolo)).toBe(false);
    expect((parsedSolo as { id: string }).id).toBe('solo-new');
  });

  it('writes main.dclab.json only when name, inline settings, or sections changed', async () => {
    const dir = new MemoryDirectory({
      [PROJECT_FOLDER_ENTRY]: jsonText({
        schema: PROJECT_FOLDER_SCHEMA,
        name: 'Original Name',
        devices: [{ schema: DEVICE_SCHEMA, path: 'devices/*.json' }],
      }),
    });

    const { project, folder } = await loadProjectFolder(dir);
    expect(planFolderSave(folder, project)).toEqual([]);

    // Name change -> writes main.dclab.json
    const renamed = { ...project, name: 'Updated Name' };
    const nameWrites = planFolderSave(folder, renamed);
    expect(nameWrites.map((w) => w.path)).toEqual([PROJECT_FOLDER_ENTRY]);
    expect((JSON.parse(nameWrites[0].text) as { name: string }).name).toBe('Updated Name');

    // Settings change -> writes main.dclab.json
    const withSettings = {
      ...project,
      propertyDefs: [
        {
          id: 'asset-tag',
          name: 'Asset Tag',
          appliesTo: ['device' as const],
          type: 'text' as const,
          showInBom: true,
        },
      ],
      builtinProperties: { 'switch-64x800g-osfp--generic': { 'asset-tag': 'AT-1' } },
    };
    const settingsWrites = planFolderSave(folder, withSettings);
    expect(settingsWrites.map((w) => w.path)).toEqual([PROJECT_FOLDER_ENTRY]);

    // Section entries change -> writes main.dclab.json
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
    const secWrites = planFolderSave(modifiedSectionsFolder, project);
    expect(secWrites.map((w) => w.path)).toEqual([PROJECT_FOLDER_ENTRY]);
  });
});

describe('newProjectFolder and projectToFolder conversion (including rail-32plane-512su-8x100g)', () => {
  it('creates a new project folder with <section>/default.json and <section>/*.json per section', async () => {
    const { project, folder, writes } = newProjectFolder('Fresh DC');
    expect(project).toEqual(emptyProject('Fresh DC'));
    expect(writes.map((w) => w.path)).toEqual([PROJECT_FOLDER_ENTRY]);
    expect(planFolderSave(folder, project)).toEqual([]);

    for (const sec of FOLDER_SECTIONS) {
      expect(folder.manifest[sec].map((e) => e.path)).toEqual([
        `${sec}/default.json`,
        `${sec}/*.json`,
      ]);
    }

    const dir = MemoryDirectory.fromWrites(writes);
    const loaded = await loadProjectFolder(dir);
    expect(loaded.problems).toEqual([]);
    expect(loaded.project).toEqual(emptyProject('Fresh DC'));
    expect(planFolderSave(loaded.folder, loaded.project)).toEqual([]);
  });

  it('converts a project with items across all 8 sections (including schema-less in-memory items) and round-trips cleanly', async () => {
    const dev = newDevice('custom-sw');
    const optic = newOptic('custom-optic', 'module'); // schema omitted in factory
    const cable = newCable('custom-cable'); // schema omitted in factory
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
    const topo: Topology = {
      schema: TOPOLOGY_SCHEMA,
      id: 'custom-topo',
      name: 'Mesh',
      source: 'topology: custom-topo\nversion: 1\n',
    };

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
      propertyDefs: [
        { id: 'zone', name: 'Zone', appliesTo: ['device'], type: 'text', showInBom: true },
      ],
    });

    // Also verify conversion when in-memory items omit `schema`
    const inMemoryNoSchema = {
      ...sourceProject,
      optics: [optic],
      cableMedia: [cable],
      variants: [variant],
    };
    const { folder, writes } = projectToFolder(inMemoryNoSchema);
    expect(writes.map((w) => w.path)).toEqual([
      PROJECT_FOLDER_ENTRY,
      'devices/default.json',
      'optics/default.json',
      'cables/default.json',
      'rack_frames/default.json',
      'racks/default.json',
      'items/default.json',
      'layouts/default.json',
      'topologies/default.json',
    ]);
    expect(planFolderSave(folder, inMemoryNoSchema)).toEqual([]);

    const dir = MemoryDirectory.fromWrites(writes);
    const loaded = await loadProjectFolder(dir);
    expect(loaded.problems).toEqual([]);
    expect(loaded.project).toEqual(sourceProject);
    expect(planFolderSave(loaded.folder, loaded.project)).toEqual([]);
  });

  it('opens legacy-project.dclab.json (dc-lab/project@1 copy of rail-32plane-512su-8x100g.dclab.json) via parseOpenedFile and converts to a folder that loads back deep-equal', async () => {
    const rawOriginal = JSON.parse(LEGACY_PROJECT_RAW) as Record<string, unknown>;
    expect(rawOriginal.schema).toBe(PROJECT_SCHEMA);
    const expected = normalizeProject(rawOriginal);

    const opened = parseOpenedFile(LEGACY_PROJECT_RAW);
    expect(opened.kind).toBe('project');
    expect(opened.project).toEqual(expected);
    expect(serializeProject(opened.project)).toBe(LEGACY_PROJECT_RAW.trimEnd());

    const { folder, writes } = projectToFolder(opened.project);
    expect(writes.map((w) => w.path)).toEqual([
      PROJECT_FOLDER_ENTRY,
      'devices/default.json',
      'racks/default.json',
      'topologies/default.json',
    ]);
    expect(planFolderSave(folder, opened.project)).toEqual([]);

    const dir = MemoryDirectory.fromWrites(writes);
    const loaded = await loadProjectFolder(dir);
    expect(loaded.problems).toEqual([]);
    expect(loaded.project).toEqual(opened.project);
    expect(loaded.project).toEqual(expected);
    expect(planFolderSave(loaded.folder, loaded.project)).toEqual([]);

    // Ensure no internal tracking symbols remain on any loaded item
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
    const sw = {
      ...DEVICE_TEMPLATES.find((t) => t.id === 'switch')!.build('new-switch'),
      name: 'Acme Leaf Switch',
    };
    const customRack = { ...newRack('new-rack'), name: 'Acme Open Rack' };
    const customOptic = { ...newOptic('new-optic', 'module'), name: 'Acme 800G Optic' };
    const activeBase =
      SHIPPED_CATALOG.cableMedia.find((c) => isActiveCable(c.type)) ?? SHIPPED_CATALOG.cableMedia[0]!;
    const customCable = { ...structuredClone(activeBase), id: 'new-aec', name: 'Acme 800G AEC' };

    const leadTimeDef = {
      ...newPropertyDef('property-1', 'Lead time', ['device', 'rack', 'optic', 'cable']),
      showInBom: true,
    };
    const qualificationDef = {
      ...newPropertyDef('property-2', 'Qualification', ['device']),
      showInBom: true,
    };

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
    const sourceLib = new Library(SHIPPED_CATALOG, sourceProject);

    const exportedDeviceJson = `${serializeDevice(
      sw,
      effectiveCatalogProperties(sourceLib.variants, sw.id),
      sourceProject.propertyDefs,
      sourceLib.variants.of(sw.id),
    )}\n`;
    const exportedRackJson = `${serializeRack(
      customRack,
      effectiveCatalogProperties(sourceLib.variants, customRack.id, customRack.properties),
      sourceProject.propertyDefs,
      sourceLib.variants.of(customRack.id),
    )}\n`;
    const exportedOpticJson = `${serializeCatalogItem(
      OPTIC_SCHEMA,
      customOptic,
      effectiveCatalogProperties(sourceLib.variants, customOptic.id),
      sourceProject.propertyDefs,
      sourceLib.variants.of(customOptic.id),
    )}\n`;
    const exportedCableJson = `${serializeCatalogItem(
      CABLE_SCHEMA,
      customCable,
      effectiveCatalogProperties(sourceLib.variants, customCable.id),
      sourceProject.propertyDefs,
      sourceLib.variants.of(customCable.id),
    )}\n`;

    // Place all 4 standalone exports into a fresh dc-lab/project@2 folder (`target-cluster/`):
    const { writes: initWrites } = newProjectFolder('Target Cluster');
    const dir = MemoryDirectory.fromWrites(initWrites);
    dir.applyWrites([
      { path: 'devices/new-switch.json', text: exportedDeviceJson },
      { path: 'rack_frames/new-rack.json', text: exportedRackJson },
      { path: 'optics/new-optic.json', text: exportedOpticJson },
      { path: 'cables/new-aec.json', text: exportedCableJson },
    ]);

    const loaded = await loadProjectFolder(dir);
    expect(loaded.problems).toEqual([]);

    // Catalog item records in memory have zero raw standalone keys (`variants`, `propertyDefs`, `properties`):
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

    // Both `Lead time` and vendor-only `Qualification` definitions are restored:
    expect(loaded.project.propertyDefs.map((d) => [d.id, d.name, d.appliesTo])).toEqual([
      ['property-1', 'Lead time', ['device', 'rack', 'optic', 'cable']],
      ['property-2', 'Qualification', ['device']],
    ]);

    const loadedLib = new Library(SHIPPED_CATALOG, loaded.project);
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
    expect(loadedLib.variants.of('new-optic').map((v) => [v.vendor, v.model, v.specs?.typicalW, v.properties?.['property-1']])).toEqual([
      ['Generic', 'Acme 800G Optic', undefined, '3 weeks'],
      ['Acme', 'OPT-800', 13.5, '2 weeks'],
    ]);
    expect(loadedLib.variants.of('new-aec').map((v) => [v.vendor, v.model, v.specs?.typicalW, v.properties?.['property-1']])).toEqual([
      ['Generic', 'Acme 800G AEC', undefined, '2 weeks'],
      ['Acme', 'AEC-800', 4.2, '1 week'],
    ]);

    // Rename `Acme Leaf Switch` to `Acme Leaf Switch Rev B` and plan save:
    const renamedProject = {
      ...loaded.project,
      devices: [{ ...loaded.project.devices[0]!, name: 'Acme Leaf Switch Rev B' }],
      variants: loaded.project.variants.map((v) =>
        v.id === 'new-switch--generic'
          ? { ...v, name: 'Generic Acme Leaf Switch Rev B', model: 'Acme Leaf Switch Rev B' }
          : v,
      ),
    };
    const saveWrites = planFolderSave(loaded.folder, renamedProject);
    expect(saveWrites.map((w) => w.path)).toEqual([
      PROJECT_FOLDER_ENTRY,
      'devices/new-switch.json',
      'optics/new-optic.json',
      'cables/new-aec.json',
      'rack_frames/new-rack.json',
      'items/default.json',
    ]);

    // Single-object catalog files remain single JSON objects without `variants`, `propertyDefs`, or `properties`:
    for (const catPath of [
      'devices/new-switch.json',
      'rack_frames/new-rack.json',
      'optics/new-optic.json',
      'cables/new-aec.json',
    ]) {
      const parsed = JSON.parse(saveWrites.find((w) => w.path === catPath)!.text) as Record<string, unknown>;
      expect(Array.isArray(parsed)).toBe(false);
      expect(parsed).not.toHaveProperty('variants');
      expect(parsed).not.toHaveProperty('propertyDefs');
      expect(parsed).not.toHaveProperty('properties');
    }

    const savedManifest = JSON.parse(
      saveWrites.find((w) => w.path === PROJECT_FOLDER_ENTRY)!.text,
    ) as { propertyDefs: { id: string; name: string }[] };
    expect(savedManifest.propertyDefs.map((d) => [d.id, d.name])).toEqual([
      ['property-1', 'Lead time'],
      ['property-2', 'Qualification'],
    ]);

    const savedItems = JSON.parse(
      saveWrites.find((w) => w.path === 'items/default.json')!.text,
    ) as ItemVariant[];
    expect(savedItems.every((v) => v.schema === ITEM_SCHEMA)).toBe(true);
    expect(savedItems.map((v) => v.id)).toContain('new-switch-item');
    expect(savedItems.map((v) => v.id)).toContain('new-switch--generic');

    // Flushing writes and reloading from disk yields a deep-equal Project with 0 problems and 0 further writes:
    dir.applyWrites(saveWrites);
    const reloaded = await loadProjectFolder(dir);
    expect(reloaded.problems).toEqual([]);
    expect(reloaded.project).toEqual(renamedProject);
    expect(planFolderSave(reloaded.folder, reloaded.project)).toEqual([]);
  });

  it('reconciles colliding property-1 IDs across independent standalone files, merges same-name definitions across targets, synthesizes legacy defs without re-enabling excluded targets, and keeps items/*.json authoritative', async () => {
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
    // Explicit override in `items/default.json` for `new-switch-item` takes precedence over stale embedded copy:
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
        // Collides on ID `property-1` with manifest's `Asset Tag`, so must rekey to `lead-time`:
        { id: 'property-1', name: 'Lead time', appliesTo: ['device'], type: 'text', showInBom: true },
        // Same name + compatible type as manifest's `Zone` (`appliesTo: ['rack']`), so merges into manifest's `zone` ID and expands `appliesTo`:
        { id: 'shared-zone-alt', name: 'Zone', appliesTo: ['device'], type: 'text', showInBom: true },
        // Explicitly excludes `'device'`, so `'ShouldDrop'` must be pruned and `'device'` must NOT be re-added:
        { id: 'rack-only-excluded', name: 'Rack Only', appliesTo: ['rack'], type: 'text', showInBom: true },
      ],
    };

    // Legacy standalone rack JSON carrying `properties` without `propertyDefs`:
    const legacyStandaloneRack = {
      ...newRack('legacy-rack'),
      schema: RACK_SCHEMA,
      name: 'Legacy Rack',
      properties: { 'aisle-code': 'C04' },
    };

    const dir = new MemoryDirectory({
      [PROJECT_FOLDER_ENTRY]: jsonText({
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

    // Existing `Asset Tag` (`property-1`) on `core-sw--generic` is untouched:
    expect(project.variants.find((v) => v.id === 'core-sw--generic')?.properties).toEqual({
      'property-1': 'AT-100',
    });

    // Imported `new-switch--generic` remapped `Lead time` to `lead-time` and pruned excluded `rack-only-excluded`:
    expect(project.variants.find((v) => v.id === 'new-switch--generic')?.properties).toEqual({
      'lead-time': '6 weeks',
    });

    // Explicit `items/default.json` entry `new-switch-item` took precedence over embedded copy:
    expect(project.variants.find((v) => v.id === 'new-switch-item')?.model).toBe('SW-800-Override');

    // Second embedded SKU `new-switch-item-2` remapped both `Lead time` -> `lead-time` and `shared-zone-alt` -> `zone`:
    expect(project.variants.find((v) => v.id === 'new-switch-item-2')?.properties).toEqual({
      'lead-time': '3 weeks',
      zone: 'Pod-West',
    });

    // Legacy standalone rack synthesized `aisle-code`:
    expect(project.variants.find((v) => v.id === 'legacy-rack--generic')?.properties).toEqual({
      'aisle-code': 'C04',
    });

    // Untouched `devices/default.json` is NOT rewritten on Save:
    const writes = planFolderSave(folder, project);
    expect(writes.map((w) => w.path)).toEqual([
      PROJECT_FOLDER_ENTRY,
      'devices/new-switch.json',
      'rack_frames/legacy-rack.json',
      'items/default.json',
    ]);
  });
});

describe('planFolderOverwrite stale project data-file cleanup', () => {
  it('identifies prior project data files across empty sections and custom globs while preserving rewritten and non-project files', async () => {
    const oldSwitch = { ...newDevice('new-switch'), schema: DEVICE_SCHEMA, name: 'Acme Spine Switch' };
    const oldRackDesign = newDesign('old-rack', 'Old Rack', 'rack-42u-600x1200', 'OR');
    const dir = new MemoryDirectory({
      [PROJECT_FOLDER_ENTRY]: jsonText({
        schema: PROJECT_FOLDER_SCHEMA,
        name: 'Cluster V1',
        devices: [
          { schema: DEVICE_SCHEMA, path: 'devices/*.json' },
          { schema: DEVICE_SCHEMA, path: 'custom-hw/**/*.json' },
        ],
        racks: [{ schema: 'dc-lab/rack-design@1', path: 'racks/*.json' }],
      }),
      'devices/default.json': jsonText([oldSwitch]),
      'custom-hw/switches/spine.json': jsonText([oldSwitch]),
      'racks/default.json': jsonText([oldRackDesign]),
      'README.md': '# Cluster Notes\n',
      'docs/diagram.svg': '<svg/>\n',
      '.git/HEAD': 'ref: refs/heads/main\n',
    });

    // Overwriting with an empty Cluster V2 removes all old matched data files and keeps README.md, docs/diagram.svg, and .git/*
    const { folder: v2Folder, writes: v2Writes } = newProjectFolder('Cluster V2');
    const planEmpty = await planFolderOverwrite(dir, v2Folder.manifest, v2Writes);
    expect(planEmpty.matchedPaths).toEqual([
      'custom-hw/switches/spine.json',
      'devices/default.json',
      'racks/default.json',
    ]);
    expect(planEmpty.removePaths).toEqual([
      'custom-hw/switches/spine.json',
      'devices/default.json',
      'racks/default.json',
    ]);

    // When the new project writes `racks/default.json`, `racks/default.json` is excluded from `removePaths`
    const v2WithRack = {
      ...emptyProject('Cluster V2'),
      rackDesigns: [newDesign('v2-rack', 'V2 Rack', 'rack-42u-600x1200', 'V2')],
    };
    const convertedWithRack = projectToFolder(v2WithRack);
    const planWithRack = await planFolderOverwrite(
      dir,
      convertedWithRack.folder.manifest,
      convertedWithRack.writes,
    );
    expect(planWithRack.removePaths).toEqual([
      'custom-hw/switches/spine.json',
      'devices/default.json',
    ]);
  });

  it('falls back to effective next-manifest globs when the existing main.dclab.json is malformed or missing', async () => {
    const dir = new MemoryDirectory({
      [PROJECT_FOLDER_ENTRY]: '{ invalid json',
      'devices/default.json': '[]\n',
      'optics/extra.json': '[]\n',
      'notes.txt': 'keep me\n',
    });

    // Even if `nextManifest` has empty section arrays, default section globs still catch `<section>/*.json`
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
    const plan = await planFolderOverwrite(dir, sparseManifest, [
      { path: PROJECT_FOLDER_ENTRY, text: '{}\n' },
    ]);
    expect(plan.matchedPaths).toEqual(['devices/default.json', 'optics/extra.json']);
    expect(plan.removePaths).toEqual(['devices/default.json', 'optics/extra.json']);
  });
});
