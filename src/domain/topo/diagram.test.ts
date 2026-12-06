import { describe, expect, it } from 'vitest';
import { project } from '../../test/builders';
import { parseOpenedFile, serializeProject } from '../project/serializer';
import {
  DEFAULT_OPTIONS,
  M,
  groupDevices,
  layoutDiagram,
  nestingChoices,
  normalizeTopology,
  parseTopoGroupNames,
  pruneDiagramView,
  reconcileDiagramOptions,
  reconcileDiagramView,
  renamePartitionInOptions,
  shownNesting,
  type DevBox,
  type DiagramOptions,
  type GroupBox,
  type SetBox,
  type TopoDiagram,
} from './diagram';
import { addGroup, deleteGroup, newGroupName, renameGroup, renamePartition, setGroupField } from './edit';
import { expandVirtualLinks } from './expand';
import { analyzeGroupPartitions } from './partitions';
import { SAMPLE_TOPOLOGY } from './sample';
import { allValues, sliceTopo } from './slice';
import { parseVirtual, setTopologyView, topologyView, type Topology, type VGroup, type VirtualTopo } from './virtual';

function collectSetLabels(box: SetBox): string[] {
  const out: string[] = [];
  if (box.label) out.push(box.label);
  for (const child of box.sets) {
    out.push(...collectSetLabels(child));
  }
  return out;
}

function resolveLineEndpoints(
  diagram: TopoDiagram,
  linkIdx: number,
  fromGroup: string,
  toGroup: string,
): [DevBox, DevBox][] {
  const boxA = diagram.boxes.find((b) => b.group.name === fromGroup)!;
  const boxB = diagram.boxes.find((b) => b.group.name === toGroup)!;
  const devsA = groupDevices(boxA);
  const devsB = groupDevices(boxB);
  const aBelow = boxB.y + boxB.h / 2 < boxA.y + boxA.h / 2;

  return diagram.lines
    .filter((ln) => ln.link === linkIdx && !ln.bundle)
    .map((ln) => {
      const da = devsA.find(
        (d) =>
          Math.abs(d.x + d.w / 2 - ln.from[0]) < 0.5 &&
          Math.abs((aBelow ? d.y : d.y + d.h) - ln.from[1]) < 0.5,
      );
      const db = devsB.find(
        (d) =>
          Math.abs(d.x + d.w / 2 - ln.to[0]) < 0.5 &&
          Math.abs((aBelow ? d.y + d.h : d.y) - ln.to[1]) < 0.5,
      );
      expect(da, `missing from DevBox at (${ln.from[0]}, ${ln.from[1]})`).toBeDefined();
      expect(db, `missing to DevBox at (${ln.to[0]}, ${ln.to[1]})`).toBeDefined();
      return [da!, db!];
    });
}

function findDevAtPoint(devs: readonly DevBox[], pt: [number, number]): DevBox {
  const hit = devs.find(
    (d) => Math.abs(d.x + d.w / 2 - pt[0]) < 0.5 && (Math.abs(d.y - pt[1]) < 0.5 || Math.abs(d.y + d.h - pt[1]) < 0.5),
  );
  if (!hit) {
    throw new Error(`No DevBox found at (${pt[0]}, ${pt[1]})`);
  }
  return hit;
}

function assertNonOverlappingSets(box: SetBox): void {
  for (let i = 0; i + 1 < box.sets.length; i++) {
    expect(box.sets[i]!.x + box.sets[i]!.w + M.gap).toBeLessThanOrEqual(box.sets[i + 1]!.x);
  }
  for (const child of box.sets) {
    if (child.label) {
      expect(child.w).toBeGreaterThanOrEqual(Math.ceil(child.label.length * 6.2) + 2 * M.set.pad);
    }
    assertNonOverlappingSets(child);
  }
}

function assertInducedSubgraphLines(v: VirtualTopo, options: DiagramOptions): number[] {
  const diagram = layoutDiagram(v, options);
  const expanded = expandVirtualLinks(v.groups, v.links);
  const devsByGroup = new Map<string, DevBox[]>(diagram.boxes.map((b: GroupBox) => [b.group.name, groupDevices(b)]));

  return v.links.map((link, linkIdx) => {
    const fromDevs = devsByGroup.get(link.from.group) ?? [];
    const toDevs = devsByGroup.get(link.to.group) ?? [];
    const drawnFrom = new Set(fromDevs.map((d) => d.memberIdx).filter((m): m is number => m !== undefined));
    const drawnTo = new Set(toDevs.map((d) => d.memberIdx).filter((m): m is number => m !== undefined));

    const actualPairs = diagram.lines
      .filter((ln) => ln.link === linkIdx)
      .map((ln) => {
        const da = findDevAtPoint(fromDevs, ln.from);
        const db = findDevAtPoint(toDevs, ln.to);
        return `${da.memberIdx}->${db.memberIdx}`;
      })
      .sort();

    const expectedSet = new Set<string>();
    for (const rp of expanded.get(link) ?? []) {
      if (drawnFrom.has(rp.fromMemberIdx) && drawnTo.has(rp.toMemberIdx)) {
        expectedSet.add(`${rp.fromMemberIdx}->${rp.toMemberIdx}`);
      }
    }
    expect(actualPairs, `link ${link.name} (${JSON.stringify(options.partition)})`).toEqual([...expectedSet].sort());
    return actualPairs.length;
  });
}

const FOUR_SU_TOPOLOGY = [
  'schema: dc-lab/topology@1',
  'name: four-su-fabric',
  '',
  'device_set_groups:',
  '  server:',
  '    role: server',
  '    count: 224',
  '    partitions:',
  '      - { key: su, count: 4 }',
  '      - { key: rack, count: 14, per: su }',
  '    ports:',
  '      be: p{1-32}',
  '      oob: oob1',
  '',
  '  t0:',
  '    role: tor',
  '    count: 128',
  '    partitions:',
  '      - { key: su, count: 4 }',
  '      - { key: plane, count: 32, per: su }',
  '    ports:',
  '      down: d{1-56}',
  '      up: u{1-32}',
  '',
  '  t1:',
  '    role: leaf',
  '    count: 32',
  '    partitions:',
  '      - { key: plane, count: 32 }',
  '    ports:',
  '      down: d{1-4}',
  '',
  '  mgmt:',
  '    role: mgmt',
  '    count: 56',
  '    partitions:',
  '      - { key: su, count: 4 }',
  '      - { key: rack, count: 14, per: su }',
  '    ports:',
  '      down: p{1-4}',
  '',
  'topo:',
  '  - name: server-t0',
  '    from: { group: server, key: "${su}", ports: be }',
  '    to:   { group: t0,     key: "${su}", ports: down }',
  '    pattern: { type: mesh, per_pair: 1 }',
  '',
  '  - name: t0-t1',
  '    from: { group: t0, key: "${plane}", ports: up }',
  '    to:   { group: t1, key: "${plane}", ports: down }',
  '    pattern: { type: mesh, per_pair: 1 }',
  '',
  '  - name: server-mgmt',
  '    from: { group: server, key: "${su}.${rack}", ports: oob }',
  '    to:   { group: mgmt,   key: "${su}.${rack}", ports: down }',
  '    pattern: { type: mesh, per_pair: 1 }',
  '',
].join('\n');

describe('diagram view, options reconciliation, and partition rename', () => {
  it('prunes deleted group entries from DiagramView, DiagramOptions, and serialized project JSON while preserving valid state across typos', () => {
    const withGroup = addGroup(SAMPLE_TOPOLOGY, newGroupName(SAMPLE_TOPOLOGY), {
      role: 'device',
      count: 4,
      partitions: [{ key: 'pod', count: 2 }],
      ports: { p: 'p{1-4}' },
    });
    expect(parseTopoGroupNames(withGroup)).toEqual(['server', 't0', 't1', 't2', 'group']);

    const initialView = {
      collapsed: ['group'],
      offsets: { group: { dx: 224, dy: 134 } },
    };
    const initialOptions = {
      ...DEFAULT_OPTIONS,
      partition: { group: '', t0: 'su' },
    };

    const afterDelete = deleteGroup(withGroup, 'group');
    expect(reconcileDiagramView(initialView, afterDelete, undefined, withGroup)).toBeUndefined();
    expect(reconcileDiagramOptions(initialOptions, afterDelete, undefined, withGroup)).toEqual({
      ...DEFAULT_OPTIONS,
      partition: { t0: 'su' },
    });

    const mixedView = {
      collapsed: ['t1', 'group'],
      offsets: { t2: { dx: 80, dy: -20 }, group: { dx: 224, dy: 134 } },
    };
    expect(reconcileDiagramView(mixedView, afterDelete, undefined, withGroup)).toEqual({
      collapsed: ['t1'],
      offsets: { t2: { dx: 80, dy: -20 } },
    });

    expect(pruneDiagramView({ collapsed: [], offsets: { t0: { dx: 0, dy: 0 } } })).toBeUndefined();

    const brokenSyntax = `${withGroup}\n  bad_line_without_colon`;
    expect(parseTopoGroupNames(brokenSyntax, true)).toBeUndefined();
    expect(reconcileDiagramView(mixedView, brokenSyntax, undefined, withGroup)).toBe(mixedView);
    expect(reconcileDiagramOptions(initialOptions, brokenSyntax, undefined, withGroup)).toBe(initialOptions);

    const headerTypo = withGroup.replace('device_set_groups:', 'device_set_group:');
    expect(parseTopoGroupNames(headerTypo, true)).toBeUndefined();
    expect(reconcileDiagramView(mixedView, headerTypo, undefined, withGroup)).toBe(mixedView);
    expect(reconcileDiagramOptions(initialOptions, headerTypo, undefined, withGroup)).toBe(initialOptions);

    expect(
      reconcileDiagramView(mixedView, 'schema: dc-lab/topology@1\nname: example-backend\n', undefined, withGroup),
    ).toBeUndefined();
    expect(reconcileDiagramView(mixedView, '', undefined, withGroup)).toBeUndefined();

    const renamedT1ToGroup = renameGroup(SAMPLE_TOPOLOGY, 't1', 'group');
    expect(
      reconcileDiagramView(initialView, renamedT1ToGroup, { from: 't1', to: 'group' }, SAMPLE_TOPOLOGY),
    ).toBeUndefined();
    const reconciledOpts = reconcileDiagramOptions(
      initialOptions,
      renamedT1ToGroup,
      { from: 't1', to: 'group' },
      SAMPLE_TOPOLOGY,
    );
    expect(reconciledOpts.partition).toEqual({ t0: 'su' });
    const vRenamed = parseVirtual(renamedT1ToGroup);
    expect(shownNesting(vRenamed.groups.find((g) => g.name === 'group')!, reconciledOpts, vRenamed)).toBe('plane');

    const staleTopo: Topology = {
      id: 'topology',
      source: setTopologyView(SAMPLE_TOPOLOGY, initialView),
    };
    const normalizedTopo = normalizeTopology(staleTopo);
    expect(topologyView(normalizedTopo.source)).toBeUndefined();
    expect('view' in normalizedTopo).toBe(false);

    const rawSavedWithOrphan = JSON.stringify(project({ name: 'Stale Topo Project', topologies: [staleTopo] }));
    const opened = parseOpenedFile(rawSavedWithOrphan);
    expect(topologyView(opened.project.topologies[0]!.source)).toBeUndefined();
    expect('view' in opened.project.topologies[0]!).toBe(false);
    expect(
      topologyView(JSON.parse(serializeProject(project({ topologies: [staleTopo] }))).topologies[0].source),
    ).toBeUndefined();
  });

  it('updates active diagram partition splits via renamePartitionInOptions', () => {
    const opts0 = {
      ...DEFAULT_OPTIONS,
      partition: { t0: 'plane>su', server: 'su' },
    };
    const opts1 = renamePartitionInOptions(opts0, 't0', 'su', 'pod');
    expect(opts1.partition).toEqual({ t0: 'plane>pod', server: 'su' });
    expect(renamePartitionInOptions(opts0, 't2', 'plane', 'pod')).toBe(opts0);

    const src0 = setGroupField(SAMPLE_TOPOLOGY, 't0', ['id_format'], '{group.id}-{su}-{set.device.index}');
    const nextSrc = renamePartition(renamePartition(src0, 't0', 0, 'pod'), 't2', 0, 'pod');
    const v1 = parseVirtual(nextSrc);
    expect(v1.problems).toEqual([]);
    expect(shownNesting(v1.groups.find((g) => g.name === 't0')!, opts1, v1)).toBe('plane>pod');
  });
});

describe('diagram intra-group links, port-grid ownership, and rule stacking', () => {
  it('lays out intra-group mesh arcs, collapsed bundle arc, round-robin peer arcs, and stacked multi-tier rules', () => {
    const v = parseVirtual(`schema: dc-lab/topology@1
name: peer-mesh
device_set_groups:
  t0:
    role: tor
    count: 4
    ports:
      peer: osfp{1-8}
topo:
  - name: t0-mesh
    from: { group: t0, ports: peer }
    to:   { group: t0, ports: peer }
    pattern: { type: mesh, per_pair: 1 }
`);
    const diagram = layoutDiagram(v);
    const gridPool = diagram.boxes[0]!.grids.flatMap((g) => g.pools).find((p) => p.name === 'peer')!;
    expect(gridPool).toMatchObject({ name: 'peer', ports: 8, used: 3 });

    expect(diagram.lines.filter((l) => l.link === 0)).toHaveLength(3);
    expect(diagram.rules).toHaveLength(1);
    expect(diagram.rules[0]!.link).toBe(0);
    for (const line of diagram.lines) {
      if (line.arcY !== undefined) {
        const peakY = 0.25 * line.from[1] + 0.75 * line.arcY;
        expect(peakY).toBeGreaterThan(diagram.boxes[0]!.y + diagram.boxes[0]!.h);
        expect(peakY).toBeLessThan(diagram.height);
      }
    }
    expect(diagram.rules[0]!.y + 16).toBeLessThanOrEqual(diagram.height);

    const collapsedDiagram = layoutDiagram(v, undefined, { collapsed: ['t0'] });
    expect(collapsedDiagram.lines).toHaveLength(1);
    expect(collapsedDiagram.lines[0]).toMatchObject({ link: 0, bundle: true });
    expect(collapsedDiagram.rules).toHaveLength(1);

    const ring = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 4
    ports: { east: osfp1, west: osfp2 }
topo:
  - { name: t0-ring, from: { group: t0, ports: east }, to: { group: t0, ports: west }, pattern: { type: round-robin, per_pair: 1 } }
`);
    const ringDiagram = layoutDiagram(ring);
    expect(ringDiagram.lines.length).toBeGreaterThan(0);
    expect(ringDiagram.lines.every((l) => l.from[0] !== l.to[0])).toBe(true);

    const suMesh = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 8
    partitions: [ { key: su, count: 2 } ]
    ports: { peer: osfp{1-3} }
topo:
  - { name: su-mesh, from: { group: t0, key: "\${su}", ports: peer }, to: { group: t0, key: "\${su}", ports: peer }, pattern: { type: mesh, per_pair: 1 } }
`);
    const suMeshDiag = layoutDiagram(suMesh);
    expect(suMeshDiag.boxes[0]!.nesting).toEqual(['su']);
    expect(suMeshDiag.lines).toHaveLength(6);

    const multiTier = parseVirtual(`device_set_groups:
  server: { role: compute, count: 4, ports: { nic: eth{1-4} } }
  t0:     { role: tor,     count: 4, ports: { down: osfp{1-4}, up: osfp{5-12} } }
  t1:     { role: leaf,    count: 6, ports: { down: osfp{1-4} } }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: mesh, per_pair: 1 } }
  - { name: t0-peer,   from: { group: t0, ports: up },       to: { group: t0, ports: up },   pattern: { type: mesh, per_pair: 1 } }
  - { name: t0-t1,     from: { group: t0, ports: up },       to: { group: t1, ports: down }, pattern: { type: mesh, per_pair: 1 } }
`);
    const mtDiag = layoutDiagram(multiTier);
    expect(mtDiag.rules).toHaveLength(3);
    const [rServerT0, rT0Peer] = mtDiag.rules;
    expect(Math.abs(rServerT0!.y - rT0Peer!.y)).toBeGreaterThanOrEqual(40);
  });

  it('preserves first-pool ownership in Port grids when two pools overlap on an active port', () => {
    const v = parseVirtual(`device_set_groups:
  server: { role: server, count: 4, ports: { nic: be{1-2} } }
  t0:     { role: tor,    count: 2, ports: { down: osfp{1-4}, up: osfp{4-7} } }
  t1:     { role: spine,  count: 2, ports: { down: osfp{1-4} } }
topo:
  - { name: srv-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: mesh, per_pair: 1 } }
  - { name: t0-t1,  from: { group: t0, ports: up },      to: { group: t1, ports: down }, pattern: { type: mesh, per_pair: 2 } }
`);
    const diagram = layoutDiagram(v, DEFAULT_OPTIONS);
    const t0Box = diagram.boxes.find((b) => b.group.name === 't0')!;
    const bottomGrid = t0Box.grids.find((g) => g.side === 'bottom')!;
    const topGrid = t0Box.grids.find((g) => g.side === 'top')!;

    expect(bottomGrid.pools).toEqual([{ name: 'down', ports: 4, used: 4, slots: 1 }]);
    expect(bottomGrid.cells.filter((c) => c.pool === 'down').map((c) => [c.port, c.link])).toEqual([
      ['osfp1', 0],
      ['osfp2', 0],
      ['osfp3', 0],
      ['osfp4', 0],
    ]);
    expect(topGrid.cells.find((c) => c.port === 'osfp4')).toMatchObject({
      port: 'osfp4',
      other: 'down',
      otherUsed: true,
    });
    expect(topGrid.cells.filter((c) => c.pool === 'up').map((c) => [c.port, c.link])).toEqual([
      ['osfp5', 1],
      ['osfp6', 1],
      ['osfp7', 1],
    ]);
  });

  it('emits no lines for a mapped link missing to.key', () => {
    const partialMapYaml = `schema: dc-lab/topology@1
name: partial-map
device_set_groups:
  t1: { role: leaf, count: 4, partitions: [ { key: plane, count: 4 } ], ports: { up: p{1-4} } }
  t2: { role: spine, count: 4, partitions: [ { key: plane, count: 2 } ], ports: { down: p{1-8} } }
topo:
  - name: t1-t2
    from: { group: t1, key: "\${plane}", ports: up }
    to:   { group: t2, ports: down }
    map: [ { from: ["1", "2"], to: "1" } ]
    pattern: { type: round-robin, per_pair: 2 }
`;
    const v = parseVirtual(partialMapYaml);
    const diagram = layoutDiagram(v, DEFAULT_OPTIONS);
    expect(diagram.lines).toEqual([]);
  });
});

describe('diagram slicing and device pairing on multi-variable partition link keys', () => {
  it('slices mapped multi-variable chained keys (key: "${su}.${plane}" with map) without 0 dev sets and wires exact mapped planes', () => {
    const yaml = `schema: dc-lab/topology@1
name: acme-mapped-chain

device_set_groups:
  t0:
    role: tor
    count: 8
    partitions:
      - { key: su, count: 2 }
      - { key: plane, count: 4, per: su }
    ports:
      up: p{1-4}

  t1:
    role: leaf
    count: 4
    partitions:
      - { key: plane, count: 4 }
    ports:
      down: p{1-8}

topo:
  - name: t0-t1
    from: { group: t0, key: "\${su}.\${plane}", ports: up }
    to:   { group: t1, key: "\${plane}", ports: down }
    map:
      - { from: ["1.1", "2.1"], to: "1" }
      - { from: ["1.2", "2.2"], to: "2" }
      - { from: ["1.3", "2.3"], to: "3" }
      - { from: ["1.4", "2.4"], to: "4" }
    pattern: { type: mesh, per_pair: 1 }
`;
    const v = parseVirtual(yaml);
    expect(v.problems).toEqual([]);
    expect(v.links[0]!.links).toBe(8);

    const sl = sliceTopo(
      v,
      new Map([
        ['t0', ['su', 'plane']],
        ['t1', ['plane']],
      ]),
    );
    expect(sl.get('t1')?.get('plane')?.values).toEqual(['1', '2', '4']);
    expect(sl.get('t0')?.get('su')?.values).toEqual(['1', '2']);
    expect(sl.get('t0')?.get('plane')?.values).toEqual(['1', '2', '4']);

    const diagram = layoutDiagram(v, DEFAULT_OPTIONS, {}, {});
    const allLabels = diagram.boxes.flatMap((b) => collectSetLabels(b.body));
    expect(allLabels.some((lbl) => lbl.includes(' 0 dev') || lbl.includes('0.0 dev'))).toBe(false);

    const t0Box: GroupBox = diagram.boxes.find((b) => b.group.name === 't0')!;
    const t1Box: GroupBox = diagram.boxes.find((b) => b.group.name === 't1')!;
    expect(t0Box.nesting).toEqual(['su', 'plane']);
    expect(t0Box.body.sets.map((s) => s.label)).toEqual(['su 1 · 4 dev', 'su 2 · 4 dev']);
    expect(groupDevices(t0Box).map((d) => `${d.values.su}.${d.values.plane}`)).toEqual([
      '1.1',
      '1.2',
      '1.4',
      '2.1',
      '2.2',
      '2.4',
    ]);
    expect(groupDevices(t1Box).map((d) => d.values.plane)).toEqual(['1', '2', '4']);

    const pairs = resolveLineEndpoints(diagram, 0, 't0', 't1');
    expect(pairs).toHaveLength(6);
    expect(pairs.map(([da, db]) => `${da.values.su}.${da.values.plane}->${db.values.plane}`)).toEqual([
      '1.1->1',
      '1.2->2',
      '1.4->4',
      '2.1->1',
      '2.2->2',
      '2.4->4',
    ]);

    for (const split of ['plane>su', 'plane', 'su', '']) {
      const alt = layoutDiagram(v, { partition: { t0: split }, ports: true }, {}, {});
      const labels = alt.boxes.flatMap((b) => collectSetLabels(b.body));
      expect(labels.some((lbl) => lbl.includes(' 0 dev') || lbl.includes('0.0 dev')), `split="${split}"`).toBe(false);
      const altPairs = resolveLineEndpoints(alt, 0, 't0', 't1');
      expect(altPairs.length, `split="${split}" lines`).toBeGreaterThan(0);
      if (split.includes('plane')) {
        expect(altPairs.every(([da, db]) => da.values.plane === db.values.plane)).toBe(true);
      }
    }
  });

  it('wires unmapped multi-variable chained keys (key: "${su}-${rack}") 1-to-1 per (su, rack) and preserves pairing across splits', () => {
    const yaml = `schema: dc-lab/topology@1
name: acme-chained-rack-mgmt

device_set_groups:
  server:
    role: server
    count: 12
    partitions:
      - { key: su, count: 2 }
      - { key: rack, count: 3, per: su }
    ports:
      bmc: bmc1

  mgmt:
    role: mgmt
    count: 6
    partitions:
      - { key: su, count: 2 }
      - { key: rack, count: 3, per: su }
    ports:
      down: p{1-2}

topo:
  - name: mgmt-server
    from: { group: mgmt,   key: "\${su}-\${rack}", ports: down }
    to:   { group: server, key: "\${su}-\${rack}", ports: bmc }
    pattern: { type: mesh, per_pair: 1 }
`;
    const v = parseVirtual(yaml);
    expect(v.problems).toEqual([]);
    expect(v.links[0]!.links).toBe(12);

    const diagram = layoutDiagram(v, DEFAULT_OPTIONS, {}, {});
    const pairs = resolveLineEndpoints(diagram, 0, 'mgmt', 'server');
    expect(pairs).toHaveLength(12);
    for (const [dm, ds] of pairs) {
      expect(dm.values.su).toBe(ds.values.su);
      expect(dm.values.rack).toBe(ds.values.rack);
    }

    const mgmtDegree = new Map<DevBox, number>();
    const serverDegree = new Map<DevBox, number>();
    for (const [dm, ds] of pairs) {
      mgmtDegree.set(dm, (mgmtDegree.get(dm) ?? 0) + 1);
      serverDegree.set(ds, (serverDegree.get(ds) ?? 0) + 1);
    }
    expect([...mgmtDegree.values()]).toEqual([2, 2, 2, 2, 2, 2]);
    expect([...serverDegree.values()]).toEqual(new Array(12).fill(1));

    for (const partition of [{ mgmt: 'rack' }, { server: 'rack' }, { mgmt: 'rack', server: 'rack' }] as Record<
      string,
      string
    >[]) {
      const byRackDiag = layoutDiagram(v, { partition, ports: true }, {}, {});
      const rackPairs = resolveLineEndpoints(byRackDiag, 0, 'mgmt', 'server');
      expect(rackPairs.length).toBeGreaterThan(0);
      for (const [dm, ds] of rackPairs) {
        expect(dm.values.rack).toBe(ds.values.rack);
      }
    }

    for (const partition of [{ mgmt: 'su' }, { server: 'su' }, { mgmt: 'su', server: 'su' }] as Record<
      string,
      string
    >[]) {
      const bySuDiag = layoutDiagram(v, { partition, ports: true }, {}, {});
      const suPairs = resolveLineEndpoints(bySuDiag, 0, 'mgmt', 'server');
      expect(suPairs.length).toBeGreaterThan(0);
      for (const [dm, ds] of suPairs) {
        expect(dm.values.su).toBe(ds.values.su);
      }
    }
  });

  it('handles asymmetric per-SU mapped planes, 3-level chains, intra-group multi-var meshes, and .index link keys', () => {
    const asym = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 16
    partitions:
      - { key: su, count: 2 }
      - { key: plane, count: 8, per: su }
    ports: { up: p1 }
  t1:
    role: leaf
    count: 4
    partitions:
      - { key: plane, count: 4 }
    ports: { down: p{1-2} }
topo:
  - name: asym-map
    from: { group: t0, key: "\${su}.\${plane}", ports: up }
    to:   { group: t1, key: "\${plane}", ports: down }
    map:
      - { from: ["1.1", "2.5"], to: "1" }
      - { from: ["1.2", "2.6"], to: "2" }
      - { from: ["1.3", "2.7"], to: "3" }
      - { from: ["1.4", "2.8"], to: "4" }
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(asym.problems).toEqual([]);
    const asymDiag = layoutDiagram(asym);
    const asymT0Devs = groupDevices(asymDiag.boxes.find((b) => b.group.name === 't0')!);
    expect(asymT0Devs.map((d) => `${d.values.su}.${d.values.plane}`)).toEqual([
      '1.1',
      '1.2',
      '1.4',
      '2.5',
      '2.6',
      '2.8',
    ]);
    const asymPairs = resolveLineEndpoints(asymDiag, 0, 't0', 't1');
    expect(asymPairs.map(([da, db]) => `${da.values.su}.${da.values.plane}->${db.values.plane}`)).toEqual([
      '1.1->1',
      '1.2->2',
      '1.4->4',
      '2.5->1',
      '2.6->2',
      '2.8->4',
    ]);

    const chain3 = parseVirtual(`device_set_groups:
  server:
    role: server
    count: 24
    partitions:
      - { key: region, count: 2 }
      - { key: pod, count: 3, per: region }
      - { key: rack, count: 2, per: pod }
    ports: { nic: p1 }
  tor:
    role: tor
    count: 12
    partitions:
      - { key: region, count: 2 }
      - { key: pod, count: 3, per: region }
      - { key: rack, count: 2, per: pod }
    ports: { down: p{1-2} }
topo:
  - name: srv-tor
    from: { group: server, key: "\${region}.\${pod}.\${rack}", ports: nic }
    to:   { group: tor,    key: "\${region}.\${pod}.\${rack}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(chain3.problems).toEqual([]);
    const chain3Diag = layoutDiagram(chain3);
    const chain3Pairs = resolveLineEndpoints(chain3Diag, 0, 'server', 'tor');
    expect(chain3Pairs.length).toBeGreaterThan(0);
    for (const [ds, dt] of chain3Pairs) {
      expect(ds.values.region).toBe(dt.values.region);
      expect(ds.values.pod).toBe(dt.values.pod);
    }

    const intraRack = parseVirtual(`device_set_groups:
  tor:
    role: tor
    count: 12
    partitions:
      - { key: su, count: 2 }
      - { key: rack, count: 3, per: su }
    ports: { peer: p1 }
topo:
  - name: rack-peer
    from: { group: tor, key: "\${su}-\${rack}", ports: peer }
    to:   { group: tor, key: "\${su}-\${rack}", ports: peer }
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(intraRack.problems).toEqual([]);
    expect(layoutDiagram(intraRack).lines).toHaveLength(6);

    const railByIndex = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 8
    partitions:
      - { key: su, count: 2 }
    ports: { up: p1 }
  t1:
    role: leaf
    count: 4
    partitions:
      - { key: plane, count: 4 }
    ports: { down: p{1-2} }
topo:
  - name: rail-up
    from: { group: t0, key: "\${su.index}", ports: up }
    to:   { group: t1, key: "\${plane}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(railByIndex.problems).toEqual([]);
    const railPairs = resolveLineEndpoints(layoutDiagram(railByIndex), 0, 't0', 't1');
    expect(railPairs.map(([da, db]) => `${da.values.su}#${da.index}->${db.values.plane}`)).toEqual([
      '1#1->1',
      '1#2->2',
      '1#4->4',
      '2#1->1',
      '2#2->2',
      '2#4->4',
    ]);
  });
});

describe('one-device partition set boxes and group captions', () => {
  it('draws labelled set boxes for every 1-device level on the 4-su topology while keeping device coords and link counts unchanged', () => {
    const v = parseVirtual(FOUR_SU_TOPOLOGY);
    expect(v.problems).toEqual([]);

    const opts: DiagramOptions = { partition: { t0: 'su>plane' }, ports: true };
    const diagram = layoutDiagram(v, opts);
    const box = (name: string) => diagram.boxes.find((b) => b.group.name === name)!;

    const t0Box = box('t0');
    expect(t0Box.nesting).toEqual(['su', 'plane']);
    expect(t0Box.caption).toBe('su 4 x 32 › plane 32 x 1');
    expect(t0Box.body.sets.map((s) => s.label)).toEqual(['su 1 · 32 dev', 'su 2 · 32 dev', 'su 4 · 32 dev']);
    expect(t0Box.body.ellipses).toHaveLength(1);
    for (const [suIdx, suVal] of ['1', '2', '4'].entries()) {
      const innerRow = t0Box.body.sets[suIdx]!.sets[0]!;
      expect(innerRow.sets.map((s) => s.label)).toEqual(['plane 1 · 1 dev', 'plane 2 · 1 dev', 'plane 32 · 1 dev']);
      expect(innerRow.ellipses).toHaveLength(1);
      for (const [plIdx, plVal] of ['1', '2', '32'].entries()) {
        const devRow = innerRow.sets[plIdx]!.sets[0]!;
        expect(devRow.ellipses).toEqual([]);
        expect(devRow.devices).toHaveLength(1);
        expect(devRow.devices[0]).toMatchObject({
          label: '1',
          title: 'device 1 of 1',
          values: { su: suVal, plane: plVal },
          indices: { su: Number(plVal), plane: 1 },
          memberIdx: (Number(suVal) - 1) * 32 + (Number(plVal) - 1),
          index: 1,
        });
      }
    }

    const t1Box = box('t1');
    expect(t1Box.nesting).toEqual(['plane']);
    expect(t1Box.caption).toBe('plane 32 x 1');
    expect(t1Box.body.sets.map((s) => s.label)).toEqual(['plane 1 · 1 dev', 'plane 2 · 1 dev', 'plane 32 · 1 dev']);
    expect(t1Box.body.ellipses).toHaveLength(1);
    expect(
      groupDevices(t1Box).map((d) => ({ label: d.label, plane: d.values.plane, memberIdx: d.memberIdx })),
    ).toEqual([
      { label: '1', plane: '1', memberIdx: 0 },
      { label: '1', plane: '2', memberIdx: 1 },
      { label: '1', plane: '32', memberIdx: 31 },
    ]);

    const mgmtBox = box('mgmt');
    expect(mgmtBox.nesting).toEqual(['su', 'rack']);
    expect(mgmtBox.caption).toBe('su 4 x 14 › rack 14 x 1');
    expect(mgmtBox.body.sets.map((s) => s.label)).toEqual(['su 1 · 14 dev', 'su 2 · 14 dev', 'su 4 · 14 dev']);
    for (const [suIdx, suVal] of ['1', '2', '4'].entries()) {
      const innerRow = mgmtBox.body.sets[suIdx]!.sets[0]!;
      expect(innerRow.sets.map((s) => s.label)).toEqual(['rack 1 · 1 dev', 'rack 2 · 1 dev', 'rack 14 · 1 dev']);
      expect(innerRow.ellipses).toHaveLength(1);
      for (const [rkIdx, rkVal] of ['1', '2', '14'].entries()) {
        const devRow = innerRow.sets[rkIdx]!.sets[0]!;
        expect(devRow.devices).toHaveLength(1);
        expect(devRow.devices[0]).toMatchObject({
          label: '1',
          values: { su: suVal, rack: rkVal },
          indices: { su: Number(rkVal), rack: 1 },
          memberIdx: (Number(suVal) - 1) * 14 + (Number(rkVal) - 1),
          index: 1,
        });
      }
    }

    for (const b of diagram.boxes) {
      assertNonOverlappingSets(b.body);
    }
    expect(assertInducedSubgraphLines(v, opts)).toEqual([81, 9, 27]);
    expect(assertInducedSubgraphLines(v, DEFAULT_OPTIONS)).toEqual([81, 9, 27]);
  });

  it('computes drawn set counts and devices per drawn set in captions across single, chained, reverse, skipped-ancestor, flat, and uneven nestings', () => {
    const v = parseVirtual(FOUR_SU_TOPOLOGY);
    const captionOf = (group: string, split: string) =>
      layoutDiagram(v, { partition: { [group]: split }, ports: false }).boxes.find((b) => b.group.name === group)!
        .caption;

    expect(captionOf('t0', 'plane')).toBe('plane 32 x 4');
    expect(captionOf('t0', 'su>plane')).toBe('su 4 x 32 › plane 32 x 1');
    expect(captionOf('t0', 'plane>su')).toBe('plane 32 x 4 › su 4 x 1');
    expect(captionOf('t0', 'su')).toBe('su 4 x 32');
    expect(captionOf('t0', '')).toBe('devices');

    const planeOnlyT0 = layoutDiagram(v, { partition: { t0: 'plane' }, ports: false }).boxes.find(
      (b) => b.group.name === 't0',
    )!;
    expect(planeOnlyT0.body.sets.map((s) => s.label)).toEqual([
      'plane 1 · 4 dev',
      'plane 2 · 4 dev',
      'plane 32 · 4 dev',
    ]);
    expect(planeOnlyT0.body.sets[0]!.sets[0]!.devices.map((d) => d.label)).toEqual(['1', '2', '4']);
    expect(assertInducedSubgraphLines(v, { partition: { t0: 'plane' }, ports: false })).toEqual([81, 9, 27]);

    expect(captionOf('mgmt', 'rack')).toBe('rack 14 x 4');
    expect(captionOf('mgmt', 'su>rack')).toBe('su 4 x 14 › rack 14 x 1');

    const chain3 = parseVirtual(`device_set_groups:
  g:
    role: server
    count: 24
    partitions:
      - { key: region, count: 2 }
      - { key: pod, count: 3, per: region }
      - { key: rack, count: 2, per: pod }
    ports: { p: e1 }
`);
    const chainCap = (split: string) =>
      layoutDiagram(chain3, { partition: { g: split }, ports: false }).boxes[0]!.caption;
    expect(chainCap('rack')).toBe('rack 2 x 12');
    expect(chainCap('pod>rack')).toBe('pod 3 x 8 › rack 2 x 4');
    expect(chainCap('region>rack')).toBe('region 2 x 12 › rack 2 x 6');
    expect(chainCap('region>pod')).toBe('region 2 x 12 › pod 3 x 4');

    const uneven = parseVirtual(`device_set_groups:
  flat_uneven:
    role: server
    count: 98
    partitions:
      - { key: su, sizes: { "1-3": 28, "4": 14 } }
      - { key: rack, count: 7 }
    ports: { p: e1 }
  chained_uneven:
    role: tor
    count: 6
    partitions:
      - { key: su, count: 2 }
      - { key: plane, sizes: { "1": 1, "2": 1, "3": 1 }, per: su }
    ports: { p: e1 }
`);
    expect(uneven.problems).toEqual([]);
    expect(layoutDiagram(uneven, { partition: { flat_uneven: 'su>rack' }, ports: false }).boxes[0]!.caption).toBe(
      'su › rack 7 x 14',
    );
    expect(layoutDiagram(uneven, { partition: { flat_uneven: 'su' }, ports: false }).boxes[0]!.caption).toBe('su');

    const chainedBox = layoutDiagram(uneven, { partition: { chained_uneven: 'su>plane' }, ports: false }).boxes[1]!;
    expect(chainedBox.caption).toBe('su 2 x 3 › plane');
    expect(chainedBox.body.sets[0]!.sets[0]!.sets.map((s) => s.label)).toEqual([
      'plane 1 · 1 dev',
      'plane 2 · 1 dev',
      'plane 3 · 1 dev',
    ]);
  });

  it('omits false uniform or fractional set sizes when an equal partition splits an uneven sizes parent, matching brute-force subset counts across all nesting choices', () => {
    const vPodPlanes = parseVirtual(`schema: dc-lab/topology@1
name: uneven-pod-planes
device_set_groups:
  t0:
    role: tor
    count: 80
    partitions:
      - { key: pod, sizes: { a: 48, b: 16, c: 16 } }
      - { key: plane, count: 8, per: pod }
    ports: { up: osfp/{1-8} }
  t1:
    role: spine
    count: 8
    partitions:
      - { key: plane, count: 8 }
    ports: { down: osfp/{1-30} }
topo:
  - { name: t0-t1, from: { group: t0, key: "\${plane}", ports: up }, to: { group: t1, key: "\${plane}", ports: down }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(vPodPlanes.problems).toEqual([]);

    const podPlaneDiag = layoutDiagram(vPodPlanes, { partition: { t0: 'pod>plane' }, ports: true });
    const t0PodPlane = podPlaneDiag.boxes.find((b) => b.group.name === 't0')!;
    expect(t0PodPlane.caption).toBe('pod › plane');
    expect(t0PodPlane.body.sets.map((s) => s.label)).toEqual(['pod a · 48 dev', 'pod b · 16 dev', 'pod c · 16 dev']);
    expect(t0PodPlane.body.sets[0]!.sets[0]!.sets.map((s) => s.label)).toEqual([
      'plane 1 · 6 dev',
      'plane 2 · 6 dev',
      'plane 8 · 6 dev',
    ]);
    expect(t0PodPlane.body.sets[1]!.sets[0]!.sets.map((s) => s.label)).toEqual([
      'plane 1 · 2 dev',
      'plane 2 · 2 dev',
      'plane 8 · 2 dev',
    ]);

    const t0PlaneOnly = layoutDiagram(vPodPlanes, { partition: { t0: 'plane' }, ports: false }).boxes.find(
      (b) => b.group.name === 't0',
    )!;
    expect(t0PlaneOnly.caption).toBe('plane 8 x 10');
    expect(t0PlaneOnly.body.sets.map((s) => s.label)).toEqual([
      'plane 1 · 10 dev',
      'plane 2 · 10 dev',
      'plane 8 · 10 dev',
    ]);
    expect(
      layoutDiagram(vPodPlanes, { partition: { t0: 'plane>pod' }, ports: false }).boxes.find(
        (b) => b.group.name === 't0',
      )!.caption,
    ).toBe('plane 8 x 10 › pod');

    const v64 = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 64
    partitions:
      - { key: pod, sizes: { a: 48, b: 16 } }
      - { key: plane, count: 8, per: pod }
    ports: { up: osfp1 }
`);
    expect(v64.problems).toEqual([]);
    const t0Box64 = layoutDiagram(v64, { partition: { t0: 'pod>plane' }, ports: false }).boxes[0]!;
    expect(t0Box64.caption).toBe('pod › plane');
    expect(t0Box64.body.sets[0]!.sets[0]!.sets[0]!.label).toBe('plane 1 · 6 dev');
    expect(t0Box64.body.sets[1]!.sets[0]!.sets[0]!.label).toBe('plane 1 · 2 dev');

    const v512 = parseVirtual(`device_set_groups:
  server:
    role: server
    count: 128898
    partitions:
      - { key: su, sizes: { "1-511": 252, "512": 126 } }
      - { key: rack, count: 7, per: su }
    ports: { nic: p1 }
`);
    expect(v512.problems).toEqual([]);
    expect(layoutDiagram(v512, { partition: { server: 'su>rack' }, ports: false }).boxes[0]!.caption).toBe('su › rack');
    expect(layoutDiagram(v512, { partition: { server: 'rack' }, ports: false }).boxes[0]!.caption).toBe(
      'rack 7 x 18414',
    );

    const vNamedEqual = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 32
    partitions:
      - { key: pod, sizes: { east: 16, west: 16 } }
      - { key: plane, count: 8, per: pod }
    ports: { up: osfp1 }
`);
    expect(vNamedEqual.problems).toEqual([]);
    expect(layoutDiagram(vNamedEqual, { partition: { t0: 'pod>plane' }, ports: false }).boxes[0]!.caption).toBe(
      'pod › plane 8 x 2',
    );

    const vMatrix = parseVirtual(`device_set_groups:
  uneven_root_chain:
    role: tor
    count: 80
    partitions:
      - { key: region, sizes: { a: 48, b: 16, c: 16 } }
      - { key: pod, count: 2, per: region }
      - { key: plane, count: 4, per: pod }
    ports: { p: e1 }
  uneven_mid_chain:
    role: tor
    count: 20
    partitions:
      - { key: region, count: 2 }
      - { key: pod, sizes: { x: 6, y: 4 }, per: region }
      - { key: plane, count: 2, per: pod }
    ports: { p: e1 }
  sibling_per_uneven:
    role: tor
    count: 64
    partitions:
      - { key: pod, sizes: { a: 48, b: 16 } }
      - { key: rack, count: 2, per: pod }
      - { key: plane, count: 8, per: pod }
    ports: { p: e1 }
`);
    expect(vMatrix.problems).toEqual([]);

    const syntheticZeroGroup: VGroup = {
      name: 'synthetic_zero',
      role: 'tor',
      count: 12,
      partitions: [
        { key: 'pod', count: 3, size: 0, sizes: { east: 6, empty: 0, west: 6 } },
        { key: 'plane', count: 2, size: 0, per: 'pod' },
      ],
      poolOptics: {},
      pools: { p: 1 },
      poolSlots: {},
      poolNames: { p: ['e1'] },
    };
    const allMatrixTopos: VirtualTopo[] = [
      vMatrix,
      { id: 'synthetic', name: 'synthetic', groups: [syntheticZeroGroup], links: [], problems: [] },
    ];

    const assertMatchesBruteForceCaptionOracle = (topo: VirtualTopo, g: VGroup) => {
      const model = analyzeGroupPartitions(g)!;
      expect(model).toBeDefined();
      for (const choice of ['', ...nestingChoices(g)]) {
        const box = layoutDiagram(topo, { partition: { [g.name]: choice }, ports: false }).boxes.find(
          (b) => b.group.name === g.name,
        )!;
        if (choice === '') {
          expect(box.caption).toBe('devices');
          continue;
        }
        const keys = choice.split('>');
        const expectedSegments = keys.map((k, idx) => {
          const p = g.partitions.find((x) => x.key === k)!;
          if (p.sizes) return k;
          const sizes = new Set<number>();
          if (idx === 0) {
            for (const v0 of allValues(g, k)) {
              sizes.add(model.countMatchingSubset({ [k]: v0 }));
            }
          } else {
            const k0 = keys[0]!;
            if (model.flatNestsInside(k0, k)) {
              for (const v0 of allValues(g, k0)) {
                if (model.countMatchingSubset({ [k0]: v0 }) === 0) continue;
                const span = model.nestedInnerValues(k0, v0, k)!;
                const innerVals =
                  span.rangeStart !== undefined && span.rangeEnd !== undefined
                    ? Array.from({ length: span.rangeEnd - span.rangeStart + 1 }, (_, i) =>
                        String(span.rangeStart! + i),
                      )
                    : [...(span.values ?? [])];
                for (const v1 of innerVals) {
                  sizes.add(model.countMatchingSubset({ [k0]: v0, [k]: v1 }));
                }
              }
            } else {
              for (const v0 of allValues(g, k0)) {
                for (const v1 of allValues(g, k)) {
                  sizes.add(model.countMatchingSubset({ [k0]: v0, [k]: v1 }));
                }
              }
            }
          }
          const only = sizes.size === 1 ? [...sizes][0] : undefined;
          return only !== undefined && Number.isSafeInteger(only) && only >= 1 ? `${k} ${p.count} x ${only}` : k;
        });
        expect(box.caption, `${g.name} split "${choice}"`).toBe(expectedSegments.join(' › '));
        expect(box.caption).not.toMatch(/\d+\.\d+/);

        keys.forEach((k, idx) => {
          const seg = expectedSegments[idx]!;
          const m = /^.+ \d+ x (\d+)$/.exec(seg);
          if (!m) return;
          const expectedFmt = Number(m[1]).toLocaleString('en-US');
          const drawnBoxes = idx === 0 ? box.body.sets : box.body.sets.flatMap((s) => s.sets[0]?.sets ?? []);
          for (const sb of drawnBoxes) {
            expect(sb.label).toMatch(new RegExp(`^${k} .+ · ${expectedFmt} dev$`));
          }
        });
      }
    };

    for (const topo of allMatrixTopos) {
      for (const g of topo.groups) {
        assertMatchesBruteForceCaptionOracle(topo, g);
      }
    }

    const matrixCap = (group: string, split: string) =>
      layoutDiagram(vMatrix, { partition: { [group]: split }, ports: false }).boxes.find(
        (b) => b.group.name === group,
      )!.caption;
    expect(matrixCap('uneven_root_chain', 'region>pod')).toBe('region › pod');
    expect(matrixCap('uneven_root_chain', 'region>plane')).toBe('region › plane');
    expect(matrixCap('uneven_root_chain', 'pod>plane')).toBe('pod 2 x 40 › plane 4 x 10');
    expect(matrixCap('uneven_root_chain', 'plane>pod')).toBe('plane 4 x 20 › pod 2 x 10');
    expect(matrixCap('uneven_mid_chain', 'pod>plane')).toBe('pod › plane');
    expect(matrixCap('uneven_mid_chain', 'pod>region')).toBe('pod › region');
    expect(matrixCap('uneven_mid_chain', 'region>plane')).toBe('region 2 x 10 › plane 2 x 5');
    expect(matrixCap('uneven_mid_chain', 'plane>region')).toBe('plane 2 x 10 › region 2 x 5');
    expect(matrixCap('sibling_per_uneven', 'rack>plane')).toBe('rack 2 x 32 › plane 8 x 8');
  });
});
