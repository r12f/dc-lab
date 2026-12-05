import { describe, expect, it } from 'vitest';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { estimateTopoBom } from '../topo/bom';
import { deviceIdProblems } from '../topo/devices';
import { DEFAULT_OPTIONS, layoutDiagram } from '../topo/diagram';
import { hardwareProblems, topoHardware } from '../topo/hardware';
import { parseVirtual } from '../topo/virtual';
import { SHIPPED_CATALOG } from './catalog-fixture';
import { EXAMPLE_FILES_BY_REL_PATH, loadExampleProject, RAIL_EXAMPLE_FOLDER } from './example-project';

function extractFencedYamlBlocks(markdown: string): string[] {
  const blocks: string[] = [];
  const re = /```yaml\r?\n([\s\S]*?)```/g;
  for (const match of markdown.matchAll(re)) {
    blocks.push(match[1].trimEnd());
  }
  return blocks;
}

describe('spec/l12/topology-dsl.md worked example', () => {
  it('parses and compiles every fenced YAML block in spec/l12/topology-dsl.md with zero problems', async () => {
    const fsMod = (await import(/* @vite-ignore */ `${'node:'}fs/promises`)) as {
      readFile(path: URL, encoding: 'utf8'): Promise<string>;
    };
    const spec = await fsMod.readFile(new URL('../../../spec/l12/topology-dsl.md', import.meta.url), 'utf8');
    const blocks = extractFencedYamlBlocks(spec);
    expect(blocks.length).toBeGreaterThanOrEqual(2);

    const shippedExample = EXAMPLE_FILES_BY_REL_PATH.get(
      `${RAIL_EXAMPLE_FOLDER}/topologies/rail-32plane-512su-8x100g.yaml`,
    )?.trimEnd();
    expect(shippedExample).toBeDefined();

    const workedExample = blocks.find((b) => b.includes('name: rail-32plane-512su-8x100g'));
    expect(workedExample).toBe(shippedExample);

    // 1. Validate the minimal Concepts example against the shipped built-in catalog.
    const baseLib = new Library(SHIPPED_CATALOG, emptyProject());
    const minimalBlock = blocks[0];
    const minVirtual = parseVirtual(minimalBlock, 'small-2-tier');
    const minHw = topoHardware(baseLib, minVirtual);
    expect(minVirtual.problems).toEqual([]);
    expect(deviceIdProblems(minVirtual)).toEqual([]);
    expect(hardwareProblems(baseLib, minVirtual, minHw, [])).toEqual([]);
    expect(layoutDiagram(minVirtual, DEFAULT_OPTIONS).boxes).toHaveLength(2);

    // 2. Validate the complete worked example against the shipped example project.
    const project = await loadExampleProject(RAIL_EXAMPLE_FOLDER);
    const lib = new Library(
      SHIPPED_CATALOG,
      project,
      project.hiddenBuiltins,
      project.builtinProperties,
      project.builtinProfiles,
    );
    const virtual = parseVirtual(workedExample!, RAIL_EXAMPLE_FOLDER);
    const hw = topoHardware(lib, virtual);

    expect(virtual.problems).toEqual([]);
    expect(deviceIdProblems(virtual)).toEqual([]);
    expect(hardwareProblems(lib, virtual, hw, project.rackDesigns)).toEqual([]);

    expect(hw.get('server')?.profile?.id).toBe('be-8x100g');
    expect(hw.get('t0')?.profile?.id).toBe('all-8x100g');
    expect(hw.get('t1')?.profile?.id).toBe('all-8x100g');

    const diagram = layoutDiagram(virtual, DEFAULT_OPTIONS);
    expect(diagram.boxes).toHaveLength(3);

    const bom = estimateTopoBom(lib, virtual, {}, hw);
    expect(bom.links).toBe(8_388_608);
    expect(bom.cableBom.map((r) => ({ link: r.link, links: r.links, qty: r.qty }))).toEqual([
      { link: 'server-t0', links: 4_194_304, qty: 262_144 },
      { link: 't0-t1', links: 4_194_304, qty: 262_144 },
    ]);
  });
});
