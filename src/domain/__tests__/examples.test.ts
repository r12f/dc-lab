import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG_FOR_TESTS, SHIPPED_CATALOG } from './catalog-fixture';
import { Library } from '../library/library';
import { parseOpenedFile, serializeProject } from '../project/serializer';
import { estimateTopoBom } from '../topo/bom';
import { deviceIdProblems } from '../topo/devices';
import { DEFAULT_OPTIONS, layoutDiagram } from '../topo/diagram';
import { hardwareProblems, topoHardware } from '../topo/hardware';
import { parseVirtual } from '../topo/virtual';

const RAW_EXAMPLES = import.meta.glob('../../../examples/**/*', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

const EXAMPLE_BY_REL_PATH = new Map<string, string>(
  Object.entries(RAW_EXAMPLES)
    .map(([p, raw]) => [p.replace(/^.*\/examples\//, ''), raw] as const)
    .sort(([a], [b]) => a.localeCompare(b)),
);

describe('examples/*.dclab.json', () => {
  const entries = [...EXAMPLE_BY_REL_PATH.keys()];
  const exampleFiles = entries.filter((f) => !f.includes('/') && f.endsWith('.dclab.json'));

  it('contains rail-32plane-512su-8x100g.dclab.json and no non-.dclab.json stray files', () => {
    expect(entries).toEqual(exampleFiles);
    expect(exampleFiles).toContain('rail-32plane-512su-8x100g.dclab.json');
  });

  for (const filename of exampleFiles) {
    it(`${filename} round-trips cleanly and validates every topology with zero problems`, () => {
      const raw = EXAMPLE_BY_REL_PATH.get(filename)!;
      const opened = parseOpenedFile(raw);
      expect(opened.kind).toBe('project');
      expect(serializeProject(opened.project)).toBe(raw.trimEnd());

      const { project } = opened;
      const lib = new Library(
        BUILTIN_CATALOG_FOR_TESTS,
        project,
        project.hiddenBuiltins,
        project.builtinProperties,
        project.builtinProfiles,
      );

      expect(project.topologies.length).toBeGreaterThan(0);
      for (const topo of project.topologies) {
        const v = parseVirtual(topo.source);
        expect(v.problems).toEqual([]);
        expect(deviceIdProblems(v)).toEqual([]);

        const hw = topoHardware(lib, v);
        expect(hardwareProblems(lib, v, hw)).toEqual([]);

        const shippedLib = new Library(
          SHIPPED_CATALOG,
          project,
          project.hiddenBuiltins,
          project.builtinProperties,
          project.builtinProfiles,
        );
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

  it('validates 32-plane 512-SU 8x100G rail topology profiles, link counts, Device BOM, and Link BOM', () => {
    const raw = EXAMPLE_BY_REL_PATH.get('rail-32plane-512su-8x100g.dclab.json')!;
    const { project } = parseOpenedFile(raw);
    const lib = new Library(
      BUILTIN_CATALOG_FOR_TESTS,
      project,
      project.hiddenBuiltins,
      project.builtinProperties,
      project.builtinProfiles,
    );

    expect(project.name).toBe('Rail 32-Plane 512-SU 8x100G');
    expect(project.topologies).toHaveLength(1);
    const topo = project.topologies[0];
    expect(topo.id).toBe('rail-32plane-512su-8x100g');

    const v = parseVirtual(topo.source);
    const hw = topoHardware(lib, v);
    expect(hw.get('server')?.profile?.id).toBe('be-8x100g');
    expect(hw.get('t0')?.profile?.id).toBe('all-8x100g');
    expect(hw.get('t1')?.profile?.id).toBe('all-8x100g');

    const bom = estimateTopoBom(lib, v, topo.bom ?? {});
    expect(bom.links).toBe(8_388_608);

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
