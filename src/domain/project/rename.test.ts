import { describe, expect, it } from 'vitest';
import { buildGeneratedLayoutCommit } from '../../features/topo/generate-layout-dialog';
import { library, project, rackDesign } from '../../test/builders';
import { loadExampleFolder } from '../../test/examples';
import { newLayout } from '../layout/factory';
import {
  evaluatePhysicalTopoMapping,
  synthesizeDcLayoutFromTopo,
  type SynthesizedDeviceLabel,
  type SynthesizedGroupMapping,
} from '../layout/from-topo';
import type { DesignLookup } from '../layout/tiles';
import { setGroupField, topoDoc } from '../topo/edit';
import { parseVirtual, type Topology } from '../topo/virtual';
import { parseYaml } from '../topo/yaml';
import { renameProjectItem } from './rename';

describe('renameProjectItem', () => {
  it('cascades rack design id renames across multi-colo layouts and topology rack_design / mapping text while keeping mapping problems empty on the example project', async () => {
    const loaded = await loadExampleFolder();
    const baseProject = loaded.project;
    const lib = library(baseProject);

    const scaledSource0 = baseProject.topologies[0]!.source
      .replace('count: 131072', 'count: 1024')
      .replace('count: 16384', 'count: 128')
      .replace('count: 8192', 'count: 64')
      .replaceAll('count: 512', 'count: 4');
    let pinnedSource = setGroupField(scaledSource0, 'server', ['rack_design'], 'nvl72-800g-compute-rack');
    pinnedSource = setGroupField(pinnedSource, 't0', ['rack_design'], 't0-leaf-rack-8x64x800g');

    const pinnedTopo: Topology = {
      ...baseProject.topologies[0]!,
      source: pinnedSource,
    };
    const commit = buildGeneratedLayoutCommit({
      topo: pinnedTopo,
      virtual: parseVirtual(pinnedTopo.source),
      lib,
      rackDesigns: baseProject.rackDesigns,
      existingLayouts: [],
      layoutName: 'Rail Pod Layout',
      dcSpec: { id: 'dc1', coloRows: 1, coloColumns: 2, rowBlocks: 2, rowsPerBlock: 8, tilesPerRow: 24, rowPowerKw: 2750 },
    });
    expect(commit.synthesis.problems).toEqual([]);
    expect(commit.layout.colos).toHaveLength(2);
    expect(commit.nextSource).toContain('rack_design: nvl72-800g-compute-rack');
    expect(commit.nextSource).toContain('rack_design: t0-leaf-rack-8x64x800g');
    expect(commit.nextSource).toContain('\nmapping:\n');

    const secondaryTopo: Topology = {
      id: 'aux-topo',
      source: [
        '# Header comment kept verbatim',
        'schema: dc-lab/topology@1',
        'name: Aux Fabric',
        'device_set_groups:',
        '  compute: { role: server, count: 18, device_type: gb200-compute-tray-1u, rack_design: nvl72-800g-compute-rack, ports: { nic: "nic{1-8}" } }',
        'device_labels:',
        '  - name: rack_design',
        '    values:',
        '      - { value: nvl72-800g-compute-rack, match: { rack_design: nvl72-800g-compute-rack } }',
        'mapping:',
        '  - group: compute',
        '    rack_design: nvl72-800g-compute-rack',
        '    members:',
        '      - { select: { rack_design: nvl72-800g-compute-rack } }',
        '',
      ].join('\n'),
    };

    const projectWithLayout = {
      ...baseProject,
      layouts: [commit.layout],
      topologies: [{ ...pinnedTopo, source: commit.nextSource }, secondaryTopo],
    };

    const r1 = renameProjectItem(projectWithLayout, 'rackDesigns', 'nvl72-800g-compute-rack', 'compute-rack-next');
    expect(r1.error).toBeUndefined();
    const r2 = renameProjectItem(r1.project, 'rackDesigns', 't0-leaf-rack-8x64x800g', 'tor-leaf-rack-next');
    expect(r2.error).toBeUndefined();

    const renamedProject = r2.project;
    expect(renamedProject.rackDesigns.map((d) => d.id)).toEqual([
      'cdu-sidecar-110kw',
      'compute-rack-next',
      'tor-leaf-rack-next',
      't1-spine-rack-8x64x800g',
    ]);

    const renamedLayout = renamedProject.layouts[0]!;
    const assignedDesignIds = new Set(renamedLayout.assignments.map((a) => a.designId));
    expect(assignedDesignIds.has('nvl72-800g-compute-rack')).toBe(false);
    expect(assignedDesignIds.has('t0-leaf-rack-8x64x800g')).toBe(false);
    expect(assignedDesignIds.has('compute-rack-next')).toBe(true);
    expect(assignedDesignIds.has('tor-leaf-rack-next')).toBe(true);

    const nextMainTopoSource = renamedProject.topologies[0]!.source;
    expect(nextMainTopoSource).toContain('rack_design: compute-rack-next');
    expect(nextMainTopoSource).toContain('rack_design: tor-leaf-rack-next');
    expect(nextMainTopoSource).not.toContain('nvl72-800g-compute-rack');
    expect(nextMainTopoSource).not.toContain('t0-leaf-rack-8x64x800g');

    const nextAuxSource = renamedProject.topologies[1]!.source;
    expect(nextAuxSource.startsWith('# Header comment kept verbatim\n')).toBe(true);
    expect(nextAuxSource).not.toContain('nvl72-800g-compute-rack');
    const auxDoc = topoDoc(nextAuxSource);
    expect(auxDoc).toMatchObject({
      device_set_groups: {
        compute: { rack_design: 'compute-rack-next' },
      },
      device_labels: [
        {
          name: 'rack_design',
          values: [{ value: 'compute-rack-next', match: { rack_design: 'compute-rack-next' } }],
        },
      ],
      mapping: [
        {
          group: 'compute',
          rack_design: 'compute-rack-next',
          members: [{ select: { rack_design: 'compute-rack-next' } }],
        },
      ],
    });

    const parsedMainDoc = parseYaml(nextMainTopoSource) as unknown as {
      device_labels: SynthesizedDeviceLabel[];
      mapping: SynthesizedGroupMapping[];
    };
    const designsLookup: DesignLookup = (id) => renamedProject.rackDesigns.find((d) => d.id === id);
    const evalExisting = evaluatePhysicalTopoMapping(
      lib,
      designsLookup,
      renamedLayout,
      parseVirtual(nextMainTopoSource),
      parsedMainDoc.device_labels,
      parsedMainDoc.mapping,
    );
    expect(evalExisting.problems).toEqual([]);
    expect(evalExisting.byGroup.get('server')).toHaveLength(1024);
    expect(evalExisting.byGroup.get('t0')).toHaveLength(128);
    expect(evalExisting.byGroup.get('t1')).toHaveLength(64);

    const resynth = synthesizeDcLayoutFromTopo({
      topo: parseVirtual(nextMainTopoSource),
      rackDesigns: renamedProject.rackDesigns,
      lib,
    });
    expect(resynth.problems).toEqual([]);
    const evalResynth = evaluatePhysicalTopoMapping(
      lib,
      designsLookup,
      resynth.layout,
      parseVirtual(nextMainTopoSource),
      resynth.deviceLabels,
      resynth.mapping,
    );
    expect(evalResynth.problems).toEqual([]);
  });

  it('rejects invalid kebab-case and duplicate ids with a clear error and zero project change', () => {
    const seeded = project({
      rackDesigns: [
        rackDesign({ id: 'compute-rack', name: 'Compute Rack' }),
        rackDesign({ id: 'leaf-rack', name: 'Leaf Rack' }),
      ],
      layouts: [newLayout('dc-west', 'West DC'), newLayout('dc-east', 'East DC')],
      topologies: [
        { id: 'clos-topo', source: 'schema: dc-lab/topology@1\nname: Clos\n' },
        { id: 'mesh-topo', source: 'schema: dc-lab/topology@1\nname: Mesh\n' },
      ],
    });

    for (const badId of ['', 'DC-West', 'dc_west', 'dc west', '-dc-west', 'dc-west-', 'dc--west', 'dc/west']) {
      for (const [key, oldId] of [
        ['rackDesigns', 'compute-rack'],
        ['layouts', 'dc-west'],
        ['topologies', 'clos-topo'],
      ] as const) {
        const res = renameProjectItem(seeded, key, oldId, badId);
        expect(res.error).toBeTruthy();
        expect(res.project).toBe(seeded);
      }
    }

    const dupRack = renameProjectItem(seeded, 'rackDesigns', 'compute-rack', 'leaf-rack');
    expect(dupRack.error).toContain('already in use');
    expect(dupRack.project).toBe(seeded);

    const dupLayout = renameProjectItem(seeded, 'layouts', 'dc-west', 'dc-east');
    expect(dupLayout.error).toContain('already in use');
    expect(dupLayout.project).toBe(seeded);

    const dupTopo = renameProjectItem(seeded, 'topologies', 'clos-topo', 'mesh-topo');
    expect(dupTopo.error).toContain('already in use');
    expect(dupTopo.project).toBe(seeded);

    const noop = renameProjectItem(seeded, 'layouts', 'dc-west', 'dc-west');
    expect(noop.error).toBeUndefined();
    expect(noop.project).toBe(seeded);
  });
});
