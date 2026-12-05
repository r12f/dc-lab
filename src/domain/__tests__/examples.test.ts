import { describe, expect, it } from 'vitest';
import { buildRackBom } from '../bom/rack-bom';
import { designIssues } from '../design/issues';
import { computeRackMetrics } from '../design/metrics';
import { Library } from '../library/library';
import {
  compareFolderPaths,
  isProjectFolderEntry,
  loadProjectFolder,
  planFolderSave,
  PROJECT_FOLDER_SCHEMA,
} from '../project/folder';
import { estimateTopoBom, topologyBom } from '../topo/bom';
import { streamTopoConnectionsCsv } from '../topo/connections';
import { deviceIdProblems } from '../topo/devices';
import { DEFAULT_OPTIONS, layoutDiagram } from '../topo/diagram';
import { hardwareProblems, topoHardware } from '../topo/hardware';
import { parseVirtual } from '../topo/virtual';
import { BUILTIN_CATALOG_FOR_TESTS, SHIPPED_CATALOG } from './catalog-fixture';
import {
  createRawDirectory,
  EXAMPLE_FILES_BY_REL_PATH,
  exampleProjectDirectory,
  listExampleFolders,
  loadExampleFolder,
  loadExampleProject,
  loadProjectFromDirectory,
  RAIL_EXAMPLE_FOLDER,
} from './example-project';

describe('examples/*/main.dclab.json', () => {
  const allRelPaths = [...EXAMPLE_FILES_BY_REL_PATH.keys()];
  const exampleFolders = listExampleFolders();

  it('contains examples/rail-32plane-512su-8x100g/main.dclab.json and no top-level or non-JSON stray files', () => {
    const topLevelFiles = allRelPaths.filter((p) => !p.includes('/'));
    expect(topLevelFiles).toEqual([]);
    expect(allRelPaths.every((p) => p.endsWith('.json'))).toBe(true);

    const topLevelFolders = [...new Set(allRelPaths.map((p) => p.split('/')[0]!))].sort(
      compareFolderPaths,
    );
    expect(topLevelFolders).toEqual(exampleFolders);
    expect(exampleFolders).toContain(RAIL_EXAMPLE_FOLDER);
  });

  it('rejects unknown example folder names, missing files, and folders with load problems', async () => {
    expect(() => exampleProjectDirectory('nonexistent-example')).toThrow(
      'Example project folder not found: examples/nonexistent-example',
    );
    await expect(loadExampleProject('nonexistent-example')).rejects.toThrow(
      'Example project folder not found: examples/nonexistent-example',
    );
    const dir = createRawDirectory({ 'main.dclab.json': '{}\n' });
    expect(await dir.list()).toEqual(['main.dclab.json']);
    await expect(dir.read('missing.json')).rejects.toThrow('ENOENT: missing.json');
    await expect(loadProjectFromDirectory(dir, 'examples/broken')).rejects.toThrow(
      'Failed to load examples/broken: main.dclab.json: expected schema "dc-lab/project@2"',
    );
  });

  for (const folderName of exampleFolders) {
    it(`examples/${folderName} loads with zero problems, migrates cleanly on save with 0 subsequent writes/deletes, and validates every rack design and topology`, async () => {
      const { project, folder, problems } = await loadExampleFolder(folderName);
      expect(problems).toEqual([]);
      expect(folder.manifest.schema).toBe(PROJECT_FOLDER_SCHEMA);

      const plan = planFolderSave(folder, project);
      const prefix = `${folderName}/`;
      const copy = new Map<string, string>();
      for (const [relPath, text] of EXAMPLE_FILES_BY_REL_PATH) {
        if (relPath.startsWith(prefix)) copy.set(relPath.slice(prefix.length), text);
      }
      for (const delPath of plan.deletes) copy.delete(delPath);
      for (const w of plan.writes) copy.set(w.path, w.text);
      const reloaded = await loadProjectFolder(createRawDirectory(copy));
      expect(reloaded.problems).toEqual([]);
      expect(planFolderSave(reloaded.folder, reloaded.project)).toEqual({ writes: [], deletes: [] });

      const diskDataFiles = allRelPaths
        .filter((p) => p.startsWith(prefix))
        .map((p) => p.slice(prefix.length))
        .filter((p) => !isProjectFolderEntry(p))
        .sort(compareFolderPaths);
      expect(folder.files.map((f) => f.path).sort(compareFolderPaths)).toEqual(diskDataFiles);

      const lib = new Library(
        BUILTIN_CATALOG_FOR_TESTS,
        project,
        project.hiddenBuiltins,
        project.builtinProperties,
        project.builtinProfiles,
      );
      const shippedLib = new Library(
        SHIPPED_CATALOG,
        project,
        project.hiddenBuiltins,
        project.builtinProperties,
        project.builtinProfiles,
      );

      for (const rd of project.rackDesigns) {
        expect(computeRackMetrics(lib, rd).warnings).toEqual([]);
        expect(designIssues(lib, rd).count).toBe(0);
        expect(computeRackMetrics(shippedLib, rd).warnings).toEqual([]);
        expect(designIssues(shippedLib, rd).count).toBe(0);
      }

      expect(project.topologies.length).toBeGreaterThan(0);
      for (const topo of project.topologies) {
        const v = parseVirtual(topo.source);
        expect(v.problems).toEqual([]);
        expect(deviceIdProblems(v)).toEqual([]);

        const hw = topoHardware(lib, v);
        expect(hardwareProblems(lib, v, hw)).toEqual([]);
        expect(hardwareProblems(shippedLib, v, topoHardware(shippedLib, v))).toEqual([]);

        // Warm up JIT once, then verify diagram layout completes in < 100ms:
        layoutDiagram(v, DEFAULT_OPTIONS, {}, {});
        const t0 = performance.now();
        const laidOut = layoutDiagram(v, DEFAULT_OPTIONS, {}, {});
        const elapsedMs = performance.now() - t0;
        expect(laidOut.boxes).toHaveLength(v.groups.length);
        expect(elapsedMs).toBeLessThan(100);
      }
    });
  }

  it('validates NVL72 800G rack designs and 32-plane 512-SU 8x100G rail topology in examples/rail-32plane-512su-8x100g', async () => {
    const { project, folder } = await loadExampleFolder(RAIL_EXAMPLE_FOLDER);
    expect(folder.files.map((f) => f.path)).toEqual([
      'devices/default.json',
      'racks/default.json',
      'topologies/default.json',
    ]);

    const lib = new Library(
      SHIPPED_CATALOG,
      project,
      project.hiddenBuiltins,
      project.builtinProperties,
      project.builtinProfiles,
    );

    expect(project.name).toBe('NVL72 800G Rail-Optimized 32-Plane 512-SU');
    expect(project.rackDesigns.map((d) => ({ id: d.id, abbr: d.abbr, templateId: d.templateId }))).toEqual([
      { id: 'nvl72-800g-compute-rack', abbr: 'GPU', templateId: 'mgx-48ru' },
      { id: 't0-leaf-rack-8x64x800g', abbr: 'T0', templateId: 'network-48ru-600-sidepods' },
      { id: 't1-spine-rack-8x64x800g', abbr: 'T1', templateId: 'network-48ru-600-sidepods' },
      { id: 'cdu-sidecar-110kw', abbr: 'CDU', templateId: 'cdu-rack-sidecar' },
    ]);

    const [gpuRack, t0Rack, t1Rack, cduRack] = project.rackDesigns;

    // 1. GPU Compute Rack: 42/48 RU, 90 in-rack cables, 72 x osfp-800g-2xdr4 auto-resolved in BOM
    const gpuMetrics = computeRackMetrics(lib, gpuRack);
    expect([gpuMetrics.usedUnits, gpuMetrics.totalUnits, gpuRack.cables.length]).toEqual([42, 48, 90]);
    expect(buildRackBom(lib, gpuRack).find((l) => l.itemTypeId === 'osfp-800g-2xdr4')?.qty).toBe(72);

    // 2. T0 & T1 Switch Racks: 18/48 RU, 41 in-rack cables, 512 x osfp-800g-2xdr4-ihs auto-resolved in BOM each
    for (const swRack of [t0Rack, t1Rack]) {
      const m = computeRackMetrics(lib, swRack);
      expect([m.usedUnits, m.totalUnits, swRack.cables.length]).toEqual([18, 48, 41]);
      expect(buildRackBom(lib, swRack).find((l) => l.itemTypeId === 'osfp-800g-2xdr4-ihs')?.qty).toBe(512);
    }

    // 3. CDU Sidecar: 48/48 RU, 110 kW cooling capacity
    const cduMetrics = computeRackMetrics(lib, cduRack);
    expect([cduMetrics.usedUnits, cduMetrics.totalUnits, cduMetrics.coolingCapacityKw]).toEqual([48, 48, 110]);

    // 4. L12 Topology: 32-plane, 512-SU, 8x100G
    expect(project.topologies).toHaveLength(1);
    const topo = project.topologies[0];
    expect(topo.id).toBe('rail-32plane-512su-8x100g');

    const v = parseVirtual(topo.source, topo.id);
    const hw = topoHardware(lib, v);
    expect(hw.get('server')?.profile?.id).toBe('be-8x100g');
    expect(hw.get('t0')?.profile?.id).toBe('all-8x100g');
    expect(hw.get('t1')?.profile?.id).toBe('all-8x100g');

    const bom = estimateTopoBom(lib, v, topologyBom(topo.source) ?? {});
    expect(v.groups.reduce((sum, g) => sum + g.count, 0)).toBe(155_648);
    expect(bom.links).toBe(8_388_608);
    const firstCsvChunk = streamTopoConnectionsCsv(lib, v, { hardware: hw }).next().value!;
    expect(firstCsvChunk.totalRows).toBe(8_388_608);

    const qtyByItemType = new Map(bom.lines.map((l) => [l.itemTypeId, l.qty]));
    expect(qtyByItemType.get('gpu-tray-1ru-lc-4x800g')).toBe(131_072);
    expect(qtyByItemType.get('switch-64x800g-osfp')).toBe(24_576);
    expect(qtyByItemType.get('osfp-800g-2xdr4')).toBe(524_288);
    expect(qtyByItemType.get('osfp-800g-2xdr4-ihs')).toBe(1_572_864);

    expect(
      bom.cableBom.map((r) => ({
        link: r.link,
        links: r.links,
        cableId: r.cableId,
        qty: r.qty,
      })),
    ).toEqual([
      { link: 'server-t0', links: 4_194_304, cableId: 'mpo8-4x4-shuffle-smf', qty: 262_144 },
      { link: 't0-t1', links: 4_194_304, cableId: 'mpo8-4x4-shuffle-smf', qty: 262_144 },
    ]);
  });
});
