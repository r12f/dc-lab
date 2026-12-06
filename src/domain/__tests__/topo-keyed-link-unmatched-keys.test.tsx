import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { emptyProject } from '../project/types';
import { DEFAULT_OPTIONS, layoutDiagram } from '../topo/diagram';
import { parseVirtual } from '../topo/virtual';
import { TopoModule } from '../../features/topo/topo-module';
import { useAppStore } from '../../state/store';
import { EXAMPLE_FILES_BY_REL_PATH } from './example-project';

const MINIMAL_MISMATCH_YAML = `schema: dc-lab/topology@1
name: Small 2-tier fabric

device_set_groups:
  server:
    role: server
    count: 32
    partitions:
      - { key: su, count: 4 }
    ports:
      nic: p{1-4}

  t0:
    role: tor
    count: 8
    partitions:
      - { key: su, count: 2 }
      - { key: plane, count: 4, per: su }
    ports:
      down: etp{1-8}

topo:
  - name: server-t0
    from: { group: server, key: "\${su}", ports: nic }
    to:   { group: t0,     key: "\${su}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
`;

describe('Topo Builder keyed link unmatched partition key validation and diagram gap indicators', () => {
  it('reports unmatched keys on the minimal repro, disables Generate Layout, and shows trailing ellipsis on the larger group', () => {
    const v = parseVirtual(MINIMAL_MISMATCH_YAML);
    expect(v.problems.map((p) => p.message)).toEqual([
      'server-t0: server has no matching t0 instance for su 3, 4',
    ]);

    const diagram = layoutDiagram(v, DEFAULT_OPTIONS);
    const serverBox = diagram.boxes.find((b) => b.group.name === 'server')!;
    const t0Box = diagram.boxes.find((b) => b.group.name === 't0')!;
    expect(serverBox.body.sets.map((s) => s.label)).toEqual(['su 1 · 8 dev', 'su 2 · 8 dev']);
    expect(serverBox.body.ellipses).toHaveLength(1);
    expect(t0Box.body.sets.map((s) => s.label)).toEqual(['su 1 · 4 dev', 'su 2 · 4 dev']);
    expect(t0Box.body.ellipses).toHaveLength(0);

    const initial = useAppStore.getInitialState();
    const prevProject = initial.project;
    const prevSelected = initial.selected;
    try {
      useAppStore.setState({
        project: {
          ...emptyProject(),
          topologies: [{ id: 'repro-mismatch', source: MINIMAL_MISMATCH_YAML }],
        },
        selected: { ...prevSelected, topo: 'repro-mismatch' },
      });
      Object.assign(initial, {
        project: useAppStore.getState().project,
        selected: useAppStore.getState().selected,
      });

      const html = renderToStaticMarkup(<TopoModule />);
      expect(html).toContain('server-t0: server has no matching t0 instance for su 3, 4');
      expect(html).not.toContain('No problems.');
      const genBtn = /<button[^>]*>Generate Layout<\/button>/.exec(html)?.[0] ?? '';
      expect(genBtn).toContain('disabled=""');
    } finally {
      Object.assign(initial, { project: prevProject, selected: prevSelected });
      useAppStore.setState({ project: prevProject, selected: prevSelected });
    }
  });

  it('reports 512 unmatched SUs cleanly and fast on the shipped example scaled to 1024 server SUs with trailing ellipsis after su 512', () => {
    const baseYaml = EXAMPLE_FILES_BY_REL_PATH.get(
      'rail-32plane-512su-8x100g/topologies/rail-32plane-512su-8x100g.yaml',
    )!;
    const grownYaml = baseYaml
      .replace('count: 131072', 'count: 262144')
      .replace('{ key: su, count: 512 }', '{ key: su, count: 1024 }');

    const t0 = performance.now();
    const v = parseVirtual(grownYaml);
    const elapsedMs = performance.now() - t0;

    expect(v.problems.map((p) => p.message)).toEqual([
      'server-t0: server has no matching t0 instance for su 513, 514, 515, …, 1024 (512 values)',
    ]);
    expect(elapsedMs).toBeLessThan(100);

    const diagram = layoutDiagram(v, DEFAULT_OPTIONS);
    const serverBox = diagram.boxes.find((b) => b.group.name === 'server')!;
    expect(serverBox.body.sets.map((s) => s.label)).toEqual([
      'su 1 · 256 dev',
      'su 2 · 256 dev',
      'su 512 · 256 dev',
    ]);
    expect(serverBox.body.ellipses).toHaveLength(2);
  });

  it('reports unmatched keys on the destination end, on both ends with uneven sizes, and on multi-variable / literal-mismatched keys', () => {
    const reverse = parseVirtual(`schema: dc-lab/topology@1
device_set_groups:
  server: { role: server, count: 16, partitions: [ { key: su, count: 2 } ], ports: { nic: p{1-4} } }
  t0:     { role: tor,    count: 16, partitions: [ { key: su, count: 4 } ], ports: { down: p{1-8} } }
topo:
  - name: server-t0
    from: { group: server, key: "\${su}", ports: nic }
    to:   { group: t0,     key: "\${su}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(reverse.problems.map((p) => p.message)).toEqual([
      'server-t0: t0 has no matching server instance for su 3, 4',
    ]);

    const bothEnds = parseVirtual(`schema: dc-lab/topology@1
device_set_groups:
  server: { role: server, count: 8, partitions: [ { key: su, sizes: { east: 4, west: 4 } } ], ports: { nic: p{1-2} } }
  t0:     { role: tor,    count: 4, partitions: [ { key: su, sizes: { west: 2, north: 2 } } ], ports: { down: p{1-4} } }
topo:
  - name: server-t0
    from: { group: server, key: "\${su}", ports: nic }
    to:   { group: t0,     key: "\${su}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(bothEnds.problems.map((p) => p.message)).toEqual([
      'server-t0: server has no matching t0 instance for su east',
      'server-t0: t0 has no matching server instance for su north',
    ]);

    const multiVar = parseVirtual(`schema: dc-lab/topology@1
device_set_groups:
  server:
    role: server
    count: 24
    partitions:
      - { key: su, count: 4 }
      - { key: rack, count: 3, per: su }
    ports: { bmc: p1 }
  mgmt:
    role: mgmt
    count: 6
    partitions:
      - { key: su, count: 2 }
      - { key: rack, count: 3, per: su }
    ports: { down: p{1-2} }
topo:
  - name: mgmt-server
    from: { group: server, key: "\${su}.\${rack}", ports: bmc }
    to:   { group: mgmt,   key: "\${su}.\${rack}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(multiVar.problems.map((p) => p.message)).toEqual([
      'mgmt-server: server has no matching mgmt instance for key "${su}.${rack}" 3.1, 3.2, 3.3, …, 4.3 (6 values)',
    ]);

    const literalMismatch = parseVirtual(`schema: dc-lab/topology@1
device_set_groups:
  server: { role: server, count: 8, partitions: [ { key: su, count: 2 } ], ports: { nic: p{1-2} } }
  t0:     { role: tor,    count: 4, partitions: [ { key: su, count: 2 } ], ports: { down: p{1-4} } }
topo:
  - name: server-t0
    from: { group: server, key: "su-\${su}", ports: nic }
    to:   { group: t0,     key: "\${su}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(literalMismatch.problems.map((p) => p.message)).toEqual([
      'server-t0: server has no matching t0 instance for key "su-${su}" su-1, su-2',
      'server-t0: t0 has no matching server instance for su 1, 2',
    ]);
  });

  it('does not report devices deliberately excluded with filters, while still reporting unfiltered unmatched keys', () => {
    const fullyFiltered = parseVirtual(`schema: dc-lab/topology@1
device_set_groups:
  server: { role: server, count: 32, partitions: [ { key: su, count: 4 } ], ports: { nic: p{1-4} } }
  t0:     { role: tor,    count: 8,  partitions: [ { key: su, count: 2 } ], ports: { down: p{1-8} } }
topo:
  - name: server-t0
    from: { group: server, key: "\${su}", filters: { su: "1-2" }, ports: nic }
    to:   { group: t0,     key: "\${su}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(fullyFiltered.problems).toEqual([]);

    const partiallyFiltered = parseVirtual(`schema: dc-lab/topology@1
device_set_groups:
  server: { role: server, count: 32, partitions: [ { key: su, count: 4 } ], ports: { nic: p{1-4} } }
  t0:     { role: tor,    count: 8,  partitions: [ { key: su, count: 2 } ], ports: { down: p{1-8} } }
topo:
  - name: server-t0
    from: { group: server, key: "\${su}", filters: { su: "1-3" }, ports: nic }
    to:   { group: t0,     key: "\${su}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(partiallyFiltered.problems.map((p) => p.message)).toEqual([
      'server-t0: server has no matching t0 instance for su 3',
    ]);

    const peerFilteredSameDomain = parseVirtual(`schema: dc-lab/topology@1
device_set_groups:
  server: { role: server, count: 16, partitions: [ { key: su, count: 2 } ], ports: { nic: p{1-4} } }
  t0:     { role: tor,    count: 8,  partitions: [ { key: su, count: 2 } ], ports: { down: p{1-8} } }
topo:
  - name: server-t0
    from: { group: server, key: "\${su}", ports: nic }
    to:   { group: t0,     key: "\${su}", filters: { su: "2" }, ports: down }
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(peerFilteredSameDomain.problems).toEqual([]);

    const uniformVsUneven = parseVirtual(`schema: dc-lab/topology@1
device_set_groups:
  server: { role: server, count: 40, partitions: [ { key: su, count: 10 } ], ports: { nic: p{1-2} } }
  t0:     { role: tor,    count: 4,  partitions: [ { key: su, sizes: { "1": 2, "2": 2 } } ], ports: { down: p{1-4} } }
topo:
  - name: server-t0
    from: { group: server, key: "\${su}", ports: nic }
    to:   { group: t0,     key: "\${su}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(uniformVsUneven.problems.map((p) => p.message)).toEqual([
      'server-t0: server has no matching t0 instance for su 3, 4, 5, …, 10 (8 values)',
    ]);
  });
});
