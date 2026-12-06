import { describe, expect, it } from 'vitest';
import { buildRackBom } from '../bom/rack-bom';
import { designIssues } from '../design/issues';
import { computeRackMetrics } from '../design/metrics';
import { synthesizeDcLayoutFromTopo } from '../layout/from-topo';
import { Library, type CatalogSet } from '../library/library';
import {
  compareFolderPaths,
  isProjectFolderEntry,
  planFolderSave,
  PROJECT_FOLDER_ENTRY,
  PROJECT_FOLDER_SCHEMA,
} from '../project/folder';
import type { Project } from '../project/types';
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

const EMPTY_BUILTIN_CATALOG: CatalogSet = {
  devices: [],
  racks: [],
  optics: [],
  cableMedia: [],
};

function summarizeExampleEvaluation(lib: Library, project: Project) {
  const racks = project.rackDesigns.map((rd) => ({
    id: rd.id,
    metrics: computeRackMetrics(lib, rd),
    issueCount: designIssues(lib, rd).count,
    bom: buildRackBom(lib, rd).map((l) => ({
      key: l.key,
      itemTypeId: l.itemTypeId,
      qty: l.qty,
      kind: l.kind,
    })),
  }));

  const topo = project.topologies[0]!;
  const vt = parseVirtual(topo.source, topo.id);
  const hw = topoHardware(lib, vt);
  const hwProblems = hardwareProblems(lib, vt, hw);
  const bom = estimateTopoBom(lib, vt, topologyBom(topo.source) ?? {});

  return {
    racks,
    topo: {
      deviceCount: vt.groups.reduce((sum, g) => sum + g.count, 0),
      links: bom.links,
      hwProblems,
      bomLines: bom.lines.map((l) => ({
        key: l.key,
        itemTypeId: l.itemTypeId,
        qty: l.qty,
      })),
      cableBom: bom.cableBom.map((r) => ({
        link: r.link,
        links: r.links,
        cableId: r.cableId,
        qty: r.qty,
      })),
    },
  };
}

function summarizeGeneratedLayout(lib: Library, project: Project) {
  const topo = project.topologies[0]!;
  const vt = parseVirtual(topo.source, topo.id);
  const syn = synthesizeDcLayoutFromTopo({
    topo: vt,
    rackDesigns: project.rackDesigns,
    lib,
    layoutId: 'l1',
    layoutName: 'L1',
    dcSpec: { ...vt.dc, coloRows: 4, coloColumns: 8, coloPowerKw: 30_000 },
  });
  const byDesign: Record<string, number> = {};
  for (const a of syn.layout.assignments) {
    byDesign[a.designId] = (byDesign[a.designId] ?? 0) + 1;
  }
  return {
    problems: syn.problems,
    coloCount: syn.layout.colos.length,
    rackCount: syn.layout.assignments.length,
    byDesign,
  };
}

describe('examples/*/main.dclab.json', () => {
  const allRelPaths = [...EXAMPLE_FILES_BY_REL_PATH.keys()];
  const exampleFolders = listExampleFolders();

  it('contains examples/rail-32plane-512su-8x100g/main.dclab.json and only JSON project files plus YAML topologies', () => {
    const topLevelFiles = allRelPaths.filter((p) => !p.includes('/'));
    expect(topLevelFiles).toEqual([]);
    for (const relPath of allRelPaths) {
      const innerPath = relPath.slice(relPath.indexOf('/') + 1);
      if (innerPath.startsWith('topologies/')) {
        expect(relPath.endsWith('.yaml')).toBe(true);
      } else {
        expect(relPath.endsWith('.json')).toBe(true);
      }
    }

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
    it(`examples/${folderName} loads with zero problems, plans 0 writes and 0 deletes on an unedited save, and validates every rack design and topology`, async () => {
      const { project, folder, problems } = await loadExampleFolder(folderName);
      expect(problems).toEqual([]);
      expect(folder.entryPath).toBe(PROJECT_FOLDER_ENTRY);
      expect(folder.manifest.schema).toBe(PROJECT_FOLDER_SCHEMA);

      expect(planFolderSave(folder, project)).toEqual({ writes: [], deletes: [] });

      const prefix = `${folderName}/`;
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

        layoutDiagram(v, DEFAULT_OPTIONS, {}, {});
        const t0 = performance.now();
        const laidOut = layoutDiagram(v, DEFAULT_OPTIONS, {}, {});
        const elapsedMs = performance.now() - t0;
        expect(laidOut.boxes).toHaveLength(v.groups.length);
        expect(elapsedMs).toBeLessThan(100);
      }
    });
  }

  it('validates NVL72 800G rack designs, topology, and Generate Layout equivalence with and without built-in catalogs', async () => {
    const { project, folder, problems } = await loadExampleFolder(RAIL_EXAMPLE_FOLDER);
    expect(problems).toEqual([]);
    expect(folder.entryPath).toBe(PROJECT_FOLDER_ENTRY);
    expect(folder.files.map((f) => f.path)).toEqual([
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

    const lib = new Library(
      SHIPPED_CATALOG,
      project,
      project.hiddenBuiltins,
      project.builtinProperties,
      project.builtinProfiles,
    );
    const isolatedLib = new Library(
      EMPTY_BUILTIN_CATALOG,
      project,
      project.hiddenBuiltins,
      project.builtinProperties,
      project.builtinProfiles,
    );

    // Project copies shadow built-in optics, cables, and rack frames cleanly without duplicate-id problems.
    for (const o of project.optics) expect(lib.optics.sourceOf(o.id)).toBe('project');
    for (const c of project.cableMedia) expect(lib.cableMedia.sourceOf(c.id)).toBe('project');
    for (const r of project.racks) expect(lib.racks.sourceOf(r.id)).toBe('project');

    expect(project.name).toBe('NVL72 800G Rail-Optimized 32-Plane 512-SU');
    expect(project.rackDesigns.map((d) => ({ id: d.id, abbr: d.abbr, templateId: d.templateId }))).toEqual([
      { id: 'cdu-sidecar-110kw', abbr: 'CDU', templateId: 'cdu-rack-sidecar' },
      { id: 'nvl72-800g-compute-rack', abbr: 'GPU', templateId: 'mgx-48ru' },
      { id: 't0-leaf-rack-8x64x800g', abbr: 'T0', templateId: 'network-48ru-600-sidepods' },
      { id: 't1-spine-rack-8x64x800g', abbr: 'T1', templateId: 'network-48ru-600-sidepods' },
    ]);

    const shippedSummary = summarizeExampleEvaluation(lib, project);
    const isolatedSummary = summarizeExampleEvaluation(isolatedLib, project);
    expect(isolatedSummary).toEqual(shippedSummary);

    const byRackId = new Map(shippedSummary.racks.map((r) => [r.id, r]));

    // 1. CDU Sidecar: 48/48 RU, 110 kW cooling capacity
    const cdu = byRackId.get('cdu-sidecar-110kw')!;
    expect(cdu.issueCount).toBe(0);
    expect(cdu.metrics).toMatchObject({
      totalUnits: 48,
      usedUnits: 48,
      typicalW: 0,
      maxW: 0,
      totalWeightKg: 0,
      deviceCount: 1,
      coolingCapacityKw: 110,
      warnings: [],
    });
    expect(cdu.bom).toEqual([
      { key: 'rack:cdu-rack-sidecar', itemTypeId: 'cdu-rack-sidecar', qty: 1, kind: 'rack' },
      { key: 'device:cdu-in-row-sidecar-110kw', itemTypeId: 'cdu-in-row-sidecar-110kw', qty: 1, kind: 'device' },
    ]);

    // 2. GPU Compute Rack: 42/48 RU, 90 in-rack cables, 72 x osfp-800g-2xdr4
    const gpu = byRackId.get('nvl72-800g-compute-rack')!;
    expect(gpu.issueCount).toBe(0);
    expect(gpu.metrics).toMatchObject({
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
    expect(project.rackDesigns.find((d) => d.id === 'nvl72-800g-compute-rack')!.cables).toHaveLength(90);
    expect(gpu.bom).toEqual([
      { key: 'rack:mgx-48ru', itemTypeId: 'mgx-48ru', qty: 1, kind: 'rack' },
      { key: 'device:leak-tray', itemTypeId: 'leak-tray', qty: 1, kind: 'device' },
      { key: 'device:gpu-tray-1ru-lc-4x800g', itemTypeId: 'gpu-tray-1ru-lc-4x800g', qty: 18, kind: 'device' },
      { key: 'device:scaleup-switch-tray-1ru-lc', itemTypeId: 'scaleup-switch-tray-1ru-lc', qty: 9, kind: 'device' },
      { key: 'device:power-shelf-mgx-110kw', itemTypeId: 'power-shelf-mgx-110kw', qty: 4, kind: 'device' },
      { key: 'device:switch-48x1g-4x100g-mgmt-dc', itemTypeId: 'switch-48x1g-4x100g-mgmt-dc', qty: 2, kind: 'device' },
      { key: 'optic:osfp-800g-2xdr4', itemTypeId: 'osfp-800g-2xdr4', qty: 72, kind: 'optic' },
      { key: 'cable:dac-100g@1', itemTypeId: 'dac-100g', qty: 2, kind: 'cable' },
      { key: 'cable:cat6a@1', itemTypeId: 'cat6a', qty: 2, kind: 'cable' },
      { key: 'cable:cat6a@1.5', itemTypeId: 'cat6a', qty: 9, kind: 'cable' },
      { key: 'cable:cat6a@2', itemTypeId: 'cat6a', qty: 34, kind: 'cable' },
      { key: 'cable:cat6a@2.5', itemTypeId: 'cat6a', qty: 36, kind: 'cable' },
      { key: 'cable:cat6a@3', itemTypeId: 'cat6a', qty: 7, kind: 'cable' },
    ]);

    // 3. T0 & T1 Switch Racks: 18/48 RU, 41 in-rack cables, 512 x osfp-800g-2xdr4-ihs each
    for (const id of ['t0-leaf-rack-8x64x800g', 't1-spine-rack-8x64x800g']) {
      const sw = byRackId.get(id)!;
      expect(sw.issueCount).toBe(0);
      expect(sw.metrics).toMatchObject({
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
      expect(project.rackDesigns.find((d) => d.id === id)!.cables).toHaveLength(41);
      expect(sw.bom).toEqual([
        { key: 'rack:network-48ru-600-sidepods', itemTypeId: 'network-48ru-600-sidepods', qty: 1, kind: 'rack' },
        { key: 'device:pdu-vertical-3ph', itemTypeId: 'pdu-vertical-3ph', qty: 2, kind: 'device' },
        { key: 'device:console-server-48', itemTypeId: 'console-server-48', qty: 1, kind: 'device' },
        { key: 'device:switch-48x1g-mgmt', itemTypeId: 'switch-48x1g-mgmt', qty: 1, kind: 'device' },
        { key: 'device:switch-64x800g-osfp', itemTypeId: 'switch-64x800g-osfp', qty: 8, kind: 'device' },
        { key: 'optic:osfp-800g-2xdr4-ihs', itemTypeId: 'osfp-800g-2xdr4-ihs', qty: 512, kind: 'optic' },
        { key: 'cable:power-c13-c14@1', itemTypeId: 'power-c13-c14', qty: 2, kind: 'cable' },
        { key: 'cable:power-c13-c14@1.5', itemTypeId: 'power-c13-c14', qty: 2, kind: 'cable' },
        { key: 'cable:power-c19-c20@1', itemTypeId: 'power-c19-c20', qty: 6, kind: 'cable' },
        { key: 'cable:power-c19-c20@2', itemTypeId: 'power-c19-c20', qty: 8, kind: 'cable' },
        { key: 'cable:power-c19-c20@2.5', itemTypeId: 'power-c19-c20', qty: 2, kind: 'cable' },
        { key: 'cable:cat6a@1', itemTypeId: 'cat6a', qty: 3, kind: 'cable' },
        { key: 'cable:cat6a@1.5', itemTypeId: 'cat6a', qty: 4, kind: 'cable' },
        { key: 'cable:cat6a@2', itemTypeId: 'cat6a', qty: 5, kind: 'cable' },
        { key: 'cable:cat6a@2.5', itemTypeId: 'cat6a', qty: 6, kind: 'cable' },
        { key: 'cable:cat6a@3', itemTypeId: 'cat6a', qty: 3, kind: 'cable' },
      ]);
    }

    // 4. L12 Topology: 32-plane, 512-SU, 8x100G (stored as raw topology YAML DSL)
    expect(project.topologies).toHaveLength(1);
    const topo = project.topologies[0];
    expect(topo.id).toBe('rail-32plane-512su-8x100g');
    expect(
      EXAMPLE_FILES_BY_REL_PATH.get(`${RAIL_EXAMPLE_FOLDER}/topologies/rail-32plane-512su-8x100g.yaml`),
    ).toBe(topo.source);

    const v = parseVirtual(topo.source, topo.id);
    const hw = topoHardware(lib, v);
    expect(hw.get('server')?.profile?.id).toBe('be-8x100g');
    expect(hw.get('t0')?.profile?.id).toBe('all-8x100g');
    expect(hw.get('t1')?.profile?.id).toBe('all-8x100g');

    expect(shippedSummary.topo.hwProblems).toEqual([]);
    expect(shippedSummary.topo.deviceCount).toBe(155_648);
    expect(shippedSummary.topo.links).toBe(8_388_608);
    const firstCsvChunk = streamTopoConnectionsCsv(lib, v, { hardware: hw }).next().value!;
    expect(firstCsvChunk.totalRows).toBe(8_388_608);

    expect(shippedSummary.topo.bomLines).toEqual([
      { key: 'device:gpu-tray-1ru-lc-4x800g', itemTypeId: 'gpu-tray-1ru-lc-4x800g', qty: 131_072 },
      { key: 'device:switch-64x800g-osfp', itemTypeId: 'switch-64x800g-osfp', qty: 24_576 },
      { key: 'optic:osfp-800g-2xdr4', itemTypeId: 'osfp-800g-2xdr4', qty: 524_288 },
      { key: 'optic:osfp-800g-2xdr4-ihs', itemTypeId: 'osfp-800g-2xdr4-ihs', qty: 1_572_864 },
    ]);
    expect(shippedSummary.topo.cableBom).toEqual([
      { link: 'server-t0', links: 4_194_304, cableId: 'mpo8-4x4-shuffle-smf', qty: 262_144 },
      { link: 't0-t1', links: 4_194_304, cableId: 'mpo8-4x4-shuffle-smf', qty: 262_144 },
    ]);

    // 5. Generate Layout rack counts match with and without built-in catalogs
    const shippedLayout = summarizeGeneratedLayout(lib, project);
    const isolatedLayout = summarizeGeneratedLayout(isolatedLib, project);
    expect(shippedLayout).toEqual({
      problems: [],
      coloCount: 32,
      rackCount: 20_992,
      byDesign: {
        'nvl72-800g-compute-rack': 7_680,
        'cdu-sidecar-110kw': 10_240,
        't0-leaf-rack-8x64x800g': 2_048,
        't1-spine-rack-8x64x800g': 1_024,
      },
    });
    expect(isolatedLayout).toEqual(shippedLayout);
  });

  it('pins that example optics, cables, and rack_frames contain exactly the used built-in ids with no extras', async () => {
    const { project } = await loadExampleFolder(RAIL_EXAMPLE_FOLDER);

    expect(project.optics.map((o) => o.id).sort(compareFolderPaths)).toEqual([
      'osfp-800g-2xdr4',
      'osfp-800g-2xdr4-ihs',
    ]);
    expect(project.cableMedia.map((c) => c.id).sort(compareFolderPaths)).toEqual([
      'cat6a',
      'dac-100g',
      'mpo8-4x4-shuffle-smf',
      'power-c13-c14',
      'power-c19-c20',
    ]);
    expect(project.racks.map((r) => r.id).sort(compareFolderPaths)).toEqual([
      'cdu-rack-sidecar',
      'mgx-48ru',
      'network-48ru-600-sidepods',
    ]);

    // Every bundled catalog record matches the built-in JSON unchanged.
    const builtinOptics = new Map(SHIPPED_CATALOG.optics.map((o) => [o.id, o]));
    const builtinCables = new Map(SHIPPED_CATALOG.cableMedia.map((c) => [c.id, c]));
    const builtinRacks = new Map(SHIPPED_CATALOG.racks.map((r) => [r.id, r]));
    for (const o of project.optics) expect(o).toEqual(builtinOptics.get(o.id));
    for (const c of project.cableMedia) expect(c).toEqual(builtinCables.get(c.id));
    for (const r of project.racks) expect(r).toEqual(builtinRacks.get(r.id));

    // Minimality proof: removing any single bundled optic, cable, or rack frame changes the isolated evaluation.
    const baseline = summarizeExampleEvaluation(new Library(EMPTY_BUILTIN_CATALOG, project), project);
    for (const o of project.optics) {
      const reduced = { ...project, optics: project.optics.filter((x) => x.id !== o.id) };
      expect(
        summarizeExampleEvaluation(new Library(EMPTY_BUILTIN_CATALOG, reduced), reduced),
        `optic "${o.id}" should be required by the example`,
      ).not.toEqual(baseline);
    }
    for (const c of project.cableMedia) {
      const reduced = { ...project, cableMedia: project.cableMedia.filter((x) => x.id !== c.id) };
      expect(
        summarizeExampleEvaluation(new Library(EMPTY_BUILTIN_CATALOG, reduced), reduced),
        `cable "${c.id}" should be required by the example`,
      ).not.toEqual(baseline);
    }
    for (const r of project.racks) {
      const reduced = { ...project, racks: project.racks.filter((x) => x.id !== r.id) };
      expect(
        summarizeExampleEvaluation(new Library(EMPTY_BUILTIN_CATALOG, reduced), reduced),
        `rack frame "${r.id}" should be required by the example`,
      ).not.toEqual(baseline);
    }
  });
});
