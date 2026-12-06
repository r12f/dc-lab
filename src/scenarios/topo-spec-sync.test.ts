import { describe, expect, it } from 'vitest';
import { estimateTopoBom } from '../domain/topo/bom';
import { deviceIdProblems } from '../domain/topo/devices';
import { DEFAULT_OPTIONS, layoutDiagram } from '../domain/topo/diagram';
import { hardwareProblems, topoHardware } from '../domain/topo/hardware';
import { parseVirtual } from '../domain/topo/virtual';
import { library } from '../test/builders';
import { EXAMPLE_FILES_BY_REL_PATH, loadExampleProject, RAIL_EXAMPLE_FOLDER } from '../test/examples';

async function readSpecFile(relPath: string): Promise<string> {
  const fsMod = (await import(/* @vite-ignore */ `${'node:'}fs/promises`)) as {
    readFile(path: URL, encoding: 'utf8'): Promise<string>;
  };
  return fsMod.readFile(new URL(relPath, import.meta.url), 'utf8');
}

function extractFencedYamlBlocks(markdown: string): string[] {
  const blocks: string[] = [];
  const re = /```yaml\r?\n([\s\S]*?)```/g;
  for (const match of markdown.matchAll(re)) {
    blocks.push(match[1]!.trimEnd());
  }
  return blocks;
}

describe('topology spec sync', () => {
  it('parses and compiles every fenced YAML block in spec/l12/topology-dsl.md with zero problems', async () => {
    const spec = await readSpecFile('../../spec/l12/topology-dsl.md');
    const blocks = extractFencedYamlBlocks(spec);
    expect(blocks.length).toBeGreaterThanOrEqual(2);

    const shippedExample = EXAMPLE_FILES_BY_REL_PATH.get(
      `${RAIL_EXAMPLE_FOLDER}/topologies/rail-32plane-512su-8x100g.yaml`,
    )?.trimEnd();
    expect(shippedExample).toBeDefined();

    const workedExample = blocks.find((b) => b.includes('name: rail-32plane-512su-8x100g'));
    expect(workedExample).toBe(shippedExample);

    const baseLib = library();
    const minVirtual = parseVirtual(blocks[0]!, 'small-2-tier');
    const minHw = topoHardware(baseLib, minVirtual);
    expect(minVirtual.problems).toEqual([]);
    expect(deviceIdProblems(minVirtual)).toEqual([]);
    expect(hardwareProblems(baseLib, minVirtual, minHw, [])).toEqual([]);
    expect(layoutDiagram(minVirtual, DEFAULT_OPTIONS).boxes).toHaveLength(2);

    const exampleProject = await loadExampleProject(RAIL_EXAMPLE_FOLDER);
    const lib = library(exampleProject);
    const virtual = parseVirtual(workedExample!, RAIL_EXAMPLE_FOLDER);
    const hw = topoHardware(lib, virtual);

    expect(virtual.problems).toEqual([]);
    expect(deviceIdProblems(virtual)).toEqual([]);
    expect(hardwareProblems(lib, virtual, hw, exampleProject.rackDesigns)).toEqual([]);

    expect(hw.get('server')?.profile?.id).toBe('be-8x100g');
    expect(hw.get('t0')?.profile?.id).toBe('all-8x100g');
    expect(hw.get('t1')?.profile?.id).toBe('all-8x100g');

    expect(layoutDiagram(virtual, DEFAULT_OPTIONS).boxes).toHaveLength(3);

    const bom = estimateTopoBom(lib, virtual, {}, hw);
    expect(bom.links).toBe(8_388_608);
    expect(bom.cableBom.map((r) => ({ link: r.link, links: r.links, qty: r.qty }))).toEqual([
      { link: 'server-t0', links: 4_194_304, qty: 262_144 },
      { link: 't0-t1', links: 4_194_304, qty: 262_144 },
    ]);
  });

  it('documents the set-box rule and caption format in spec/l12/topology-compiler.md with no leftover collapse text', async () => {
    const spec = await readSpecFile('../../spec/l12/topology-compiler.md');
    expect(spec).not.toContain('labelled by the value');
    expect(spec).toContain('<key> <drawn sets> x <devices per drawn set>');
    expect(spec).toContain('su 4 x 32 › plane 32 x 1');
    expect(spec).toContain('pod › plane');
    expect(spec).toContain('plane 32 x 4');
    expect(spec).toContain('plane 1 · 1 dev');
  });
});
