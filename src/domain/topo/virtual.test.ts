import { describe, expect, it } from 'vitest';
import { EXAMPLE_FILES_BY_REL_PATH } from '../../test/examples';
import { SAMPLE_TOPOLOGY } from './sample';
import { expandPorts, parseVirtual, poolPorts } from './virtual';

describe('port pools', () => {
  it('expands braces left to right, keeps zero padding, nested lists in order', () => {
    expect(expandPorts('etp{1-2}{a-c}')).toEqual(['etp1a', 'etp1b', 'etp1c', 'etp2a', 'etp2b', 'etp2c']);
    expect(expandPorts('E5/{1,7}/1')).toEqual(['E5/1/1', 'E5/7/1']);
    expect(expandPorts('p{01-03}')).toEqual(['p01', 'p02', 'p03']);
    expect(poolPorts([['a{1-2}', 'b'], 'c'])).toEqual(['a1', 'a2', 'b', 'c']);
  });
});

describe('virtual topology parsing and validation', () => {
  const sample = parseVirtual(SAMPLE_TOPOLOGY);

  it('parses the sample topology with no problems and computes link counts', () => {
    expect(sample.problems).toEqual([]);
    expect(sample.groups.map((g) => `${g.name}:${g.count}`)).toEqual(['server:64', 't0:32', 't1:16', 't2:8']);
    expect(sample.groups.find((g) => g.name === 't0')?.pools).toEqual({ down: 16, up: 8 });
    const counts = Object.fromEntries(sample.links.map((l) => [l.name, l.links]));
    expect(counts).toEqual({ 'server-t0': 512, 't0-t1': 128, 't1-t2': 32 });
  });

  it('derives partition set sizes from counts and rejects written size keys', () => {
    const v = parseVirtual(`device_set_groups:
  a: { role: x, count: 12, partitions: [ { key: pod, count: 3 }, { key: rack, count: 2, per: [pod] } ], ports: { p: e1 } }
  b: { role: y, count: 10, partitions: [ { key: k, count: 4 } ], ports: { p: e1 } }
  c: { role: z, count: 8, partitions: [ { key: k, count: 2, size: 4 } ], ports: { p: e1 } }
`);
    expect(v.groups[0].partitions.map((p) => p.size)).toEqual([4, 2]);
    expect(v.problems.map((p) => p.message).filter((m) => m.startsWith('group'))).toEqual([
      'group b: partition k: 10 devices do not split into 4 equal sets (give sizes)',
      'group c: partition k takes key, count, sizes, per, not size',
    ]);
  });

  it('reports undefined groups, pools, keys, non-string map values, and invalid pattern types', () => {
    const bad = parseVirtual(`device_set_groups:
  a: { role: x, count: 10, partitions: [ { key: k, count: 3 } ], ports: { p: e{1-4} } }
topo:
  - name: l
    from: { group: a, key: "\${z}", ports: q }
    to:   { group: b, ports: p }
    map: [ { from: [1], to: "1" } ]
    pattern: { type: star }
`).problems.map((p) => p.message);
    expect(bad).toEqual(
      expect.arrayContaining([
        'group a: partition k: 10 devices do not split into 3 equal sets (give sizes)',
        'l: from group a has no port pool "q"',
        'l: from key uses ${z}, not a partition key of a',
        'l: to group "b" is not defined',
        'l: pattern type must be mesh or round-robin',
        'l: map values must be strings ("1", not 1)',
      ]),
    );
  });

  it('sizes ports per device by the largest of uneven sets and flags undersized pools', () => {
    const uneven = parseVirtual(`device_set_groups:
  s: { role: x, count: 72, partitions: [ { key: p, sizes: { "1": 54, "2": 18 } } ], ports: { n: e{1-2} } }
  t: { role: y, count: 4, partitions: [ { key: p, count: 2 } ], ports: { d: e{1-60} } }
topo:
  - { name: l, from: { group: s, key: "\${p}", ports: n }, to: { group: t, key: "\${p}", ports: d }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(uneven.problems).toEqual([]);
    expect(uneven.links[0].toPorts).toBe(54);

    const undersized = parseVirtual(`device_set_groups:
  a: { role: x, count: 4, ports: { p: e{1-2} } }
  b: { role: y, count: 3, ports: { p: e{1-8} } }
topo:
  - { name: l, from: { group: a, ports: p }, to: { group: b, ports: p }, pattern: { type: mesh, per_pair: 1 } }
`).problems.map((x) => x.message);
    expect(undersized).toEqual(['l: each a device needs 3 ports, pool p has 2']);
  });

  it('parses dc.id, id_format, pool optics, and link cables; rejects pool cable and unknown keys', () => {
    const v = parseVirtual(`schema: dc-lab/topology@1
name: cluster-a
dc: { id: us-east-1 }
device_set_groups:
  s:
    role: server
    count: 2
    id_format: "{dc.id}-{group.role}-{device.index:2}"
    ports: { nic: { ports: fe{1-2}{a-b}, optic: qsfp112-400g-dr4 } }
  t:
    role: tor
    count: 2
    ports:
      down: { ports: etp{1-4}{a-b}, optic: osfp-800g-2xdr4-ihs }
topo:
  - { name: s-t, from: { group: s, ports: nic }, to: { group: t, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo8-2x2-shuffle-smf }
`);
    expect(v.problems).toEqual([]);
    expect(v.dc).toEqual({ id: 'us-east-1' });
    expect(v.groups[0].idFormat).toBe('{dc.id}-{group.role}-{device.index:2}');
    expect(v.groups[0].poolNames.nic).toEqual(['fe1a', 'fe1b', 'fe2a', 'fe2b']);
    expect(v.groups[0].poolOptics).toEqual({ nic: 'qsfp112-400g-dr4' });
    expect(v.links[0].cable).toBe('mpo8-2x2-shuffle-smf');

    const bad = parseVirtual(`dc:
  id: dc1
  region: west
device_set_groups:
  a: { role: w, count: 1, device_type: x, port_map: [ { ports: q1, device_ports: osfp/1 } ], ports: { p: q1 } }
  b: { role: w, count: 1, ports: { r: { optic: o1 }, s: { ports: q3, cable: mpo12-smf } } }
topo:
  - { name: ab, from: { group: a, ports: p }, to: { group: b, ports: s }, pattern: { type: mesh, per_pair: 1 }, bogus: 1 }
`);
    expect(bad.problems.map((p) => p.message)).toEqual([
      'dc takes id, colo_rows, colo_columns, colo_power_kw, row_blocks, rows_per_block, tiles_per_row, row_power_kw, not region',
      'group a takes role, count, id_format, partitions, device_type, rack_design, row_position, ports, not port_map',
      'group b: pool r has no ports',
      'group b: pool s takes ports, optic, not cable',
      'ab takes name, from, to, pattern, map, cable, not bogus',
    ]);
    expect(
      parseVirtual('dc: bad\ndevice_set_groups:\n  a: { role: w, count: 1, ports: { p: q1 } }\n').problems.map(
        (p) => p.message,
      ),
    ).toEqual(['dc: must be a map']);
  });

  it('flags duplicate link names, default link collisions, cumulative pool oversubscription, and non-positive counts', () => {
    const dup = parseVirtual(`schema: dc-lab/topology@1
name: dup-uplinks
device_set_groups:
  leaf_a: { role: leaf, count: 8, ports: { up: p{1-8} } }
  spine_a: { role: spine, count: 8, ports: { down: p{1-8} } }
  spine_b: { role: spine, count: 8, ports: { down: p{1-8} } }
topo:
  - { name: uplink, from: { group: leaf_a, ports: up }, to: { group: spine_a, ports: down }, pattern: { type: round-robin, per_pair: 8 } }
  - { name: uplink, from: { group: leaf_a, ports: up }, to: { group: spine_b, ports: down }, pattern: { type: round-robin, per_pair: 8 } }
`);
    expect(dup.problems.map((p) => p.message)).toEqual([
      'topo: duplicate link name "uplink"',
      'group leaf_a: pool up needs 16 ports per device across uplink, uplink, pool up has 8',
    ]);

    const defaultCollision = parseVirtual(`schema: dc-lab/topology@1
name: default-collision
device_set_groups:
  a: { role: leaf, count: 2, ports: { p: p{1-8} } }
  b: { role: spine, count: 2, ports: { p: p{1-8} } }
topo:
  - { name: "link 2", from: { group: a, ports: p }, to: { group: b, ports: p }, pattern: { type: mesh, per_pair: 1 } }
  - { from: { group: a, ports: p }, to: { group: b, ports: p }, pattern: { type: mesh, per_pair: 1 } }
  - { name: "   ", from: { group: a, ports: p }, to: { group: b, ports: p }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(defaultCollision.problems.map((p) => p.message)).toEqual([
      'topo: duplicate link name "link 2"',
      'link 3: name must not be empty',
    ]);

    const nonPositive = parseVirtual(`schema: dc-lab/topology@1
name: zero-counts
device_set_groups:
  g0: { role: server, count: 0, partitions: [ { key: su, count: 0 } ], ports: { nic: p1 } }
  g1: { role: tor, count: 4, partitions: [ { key: su } ], ports: { down: p{1-4} } }
topo:
  - { name: g0-g1, from: { group: g0, ports: nic }, to: { group: g1, ports: down }, pattern: { type: mesh, per_pair: 0 } }
`);
    expect(nonPositive.problems.map((p) => p.message)).toEqual([
      'group g0: count must be a positive integer (>= 1)',
      'group g0: partition su count must be a positive integer (>= 1)',
      'group g1: partition su needs a count (or sizes)',
      'g0-g1: pattern per_pair must be a positive integer (>= 1)',
    ]);
  });

  it('computes port demand and flags exhaustion on keyed-to-unkeyed and unkeyed-to-keyed links', () => {
    const t1t2 = sample.links.find((l) => l.name === 't1-t2')!;
    expect(t1t2).toMatchObject({ links: 32, pairs: 4, fromPorts: 2, toPorts: 6, fromSize: 4, toSize: 6 });

    const makeKeyedToGlobal = (spinePool: string) => `device_set_groups:
  leaf: { role: leaf, count: 16, partitions: [ { key: pod, count: 4 } ], ports: { up: p{1-4} } }
  spine: { role: spine, count: 4, ports: { down: ${spinePool} } }
topo:
  - { name: leaf-spine, from: { group: leaf, key: "\${pod}", ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 1 } }
`;
    expect(parseVirtual(makeKeyedToGlobal('p{1-8}')).problems.map((p) => p.message)).toEqual([
      'leaf-spine: each spine device needs 16 ports, pool down has 8',
    ]);
    const sizedA = parseVirtual(makeKeyedToGlobal('p{1-16}'));
    expect(sizedA.problems).toEqual([]);
    expect(sizedA.links[0]).toMatchObject({ links: 64, pairs: 4, fromPorts: 4, toPorts: 16 });

    const makeGlobalToKeyed = (spinePool: string) => `device_set_groups:
  leaf: { role: leaf, count: 16, partitions: [ { key: pod, count: 4 } ], ports: { up: p{1-4} } }
  spine: { role: spine, count: 4, ports: { down: ${spinePool} } }
topo:
  - { name: spine-leaf, from: { group: spine, ports: down }, to: { group: leaf, key: "\${pod}", ports: up }, pattern: { type: mesh, per_pair: 1 } }
`;
    expect(parseVirtual(makeGlobalToKeyed('p{1-8}')).problems.map((p) => p.message)).toEqual([
      'spine-leaf: each spine device needs 16 ports, pool down has 8',
    ]);
    const sizedB = parseVirtual(makeGlobalToKeyed('p{1-16}'));
    expect(sizedB.problems).toEqual([]);
    expect(sizedB.links[0]).toMatchObject({ links: 64, pairs: 4, fromPorts: 16, toPorts: 4 });
  });

  it('reports unmatched partition keys on either end, uneven sizes, multi-variable keys, and respects filters', () => {
    const forward = parseVirtual(`device_set_groups:
  server: { role: server, count: 32, partitions: [ { key: su, count: 4 } ], ports: { nic: p{1-4} } }
  t0:
    role: tor
    count: 8
    partitions: [ { key: su, count: 2 }, { key: plane, count: 4, per: su } ]
    ports: { down: p{1-8} }
topo:
  - { name: server-t0, from: { group: server, key: "\${su}", ports: nic }, to: { group: t0, key: "\${su}", ports: down }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(forward.problems.map((p) => p.message)).toEqual([
      'server-t0: server has no matching t0 instance for su 3, 4',
    ]);

    const reverse = parseVirtual(`device_set_groups:
  server: { role: server, count: 16, partitions: [ { key: su, count: 2 } ], ports: { nic: p{1-4} } }
  t0: { role: tor, count: 16, partitions: [ { key: su, count: 4 } ], ports: { down: p{1-8} } }
topo:
  - { name: server-t0, from: { group: server, key: "\${su}", ports: nic }, to: { group: t0, key: "\${su}", ports: down }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(reverse.problems.map((p) => p.message)).toEqual([
      'server-t0: t0 has no matching server instance for su 3, 4',
    ]);

    const bothEnds = parseVirtual(`device_set_groups:
  server: { role: server, count: 8, partitions: [ { key: su, sizes: { east: 4, west: 4 } } ], ports: { nic: p{1-2} } }
  t0: { role: tor, count: 4, partitions: [ { key: su, sizes: { west: 2, north: 2 } } ], ports: { down: p{1-4} } }
topo:
  - { name: server-t0, from: { group: server, key: "\${su}", ports: nic }, to: { group: t0, key: "\${su}", ports: down }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(bothEnds.problems.map((p) => p.message)).toEqual([
      'server-t0: server has no matching t0 instance for su east',
      'server-t0: t0 has no matching server instance for su north',
    ]);

    const multiVar = parseVirtual(`device_set_groups:
  server:
    role: server
    count: 24
    partitions: [ { key: su, count: 4 }, { key: rack, count: 3, per: su } ]
    ports: { bmc: p1 }
  mgmt:
    role: mgmt
    count: 6
    partitions: [ { key: su, count: 2 }, { key: rack, count: 3, per: su } ]
    ports: { down: p{1-2} }
topo:
  - { name: mgmt-server, from: { group: server, key: "\${su}.\${rack}", ports: bmc }, to: { group: mgmt, key: "\${su}.\${rack}", ports: down }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(multiVar.problems.map((p) => p.message)).toEqual([
      'mgmt-server: server has no matching mgmt instance for key "${su}.${rack}" 3.1, 3.2, 3.3, …, 4.3 (6 values)',
    ]);

    const literalMismatch = parseVirtual(`device_set_groups:
  server: { role: server, count: 8, partitions: [ { key: su, count: 2 } ], ports: { nic: p{1-2} } }
  t0: { role: tor, count: 4, partitions: [ { key: su, count: 2 } ], ports: { down: p{1-4} } }
topo:
  - { name: server-t0, from: { group: server, key: "su-\${su}", ports: nic }, to: { group: t0, key: "\${su}", ports: down }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(literalMismatch.problems.map((p) => p.message)).toEqual([
      'server-t0: server has no matching t0 instance for key "su-${su}" su-1, su-2',
      'server-t0: t0 has no matching server instance for su 1, 2',
    ]);

    const fullyFiltered = parseVirtual(`device_set_groups:
  server: { role: server, count: 32, partitions: [ { key: su, count: 4 } ], ports: { nic: p{1-4} } }
  t0: { role: tor, count: 8, partitions: [ { key: su, count: 2 } ], ports: { down: p{1-8} } }
topo:
  - { name: server-t0, from: { group: server, key: "\${su}", filters: { su: "1-2" }, ports: nic }, to: { group: t0, key: "\${su}", ports: down }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(fullyFiltered.problems).toEqual([]);

    const partiallyFiltered = parseVirtual(`device_set_groups:
  server: { role: server, count: 32, partitions: [ { key: su, count: 4 } ], ports: { nic: p{1-4} } }
  t0: { role: tor, count: 8, partitions: [ { key: su, count: 2 } ], ports: { down: p{1-8} } }
topo:
  - { name: server-t0, from: { group: server, key: "\${su}", filters: { su: "1-3" }, ports: nic }, to: { group: t0, key: "\${su}", ports: down }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(partiallyFiltered.problems.map((p) => p.message)).toEqual([
      'server-t0: server has no matching t0 instance for su 3',
    ]);

    const peerFilteredSameDomain = parseVirtual(`device_set_groups:
  server: { role: server, count: 16, partitions: [ { key: su, count: 2 } ], ports: { nic: p{1-4} } }
  t0: { role: tor, count: 8, partitions: [ { key: su, count: 2 } ], ports: { down: p{1-8} } }
topo:
  - { name: server-t0, from: { group: server, key: "\${su}", ports: nic }, to: { group: t0, key: "\${su}", filters: { su: "2" }, ports: down }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(peerFilteredSameDomain.problems).toEqual([]);

    const uniformVsUneven = parseVirtual(`device_set_groups:
  server: { role: server, count: 40, partitions: [ { key: su, count: 10 } ], ports: { nic: p{1-2} } }
  t0: { role: tor, count: 4, partitions: [ { key: su, sizes: { "1": 2, "2": 2 } } ], ports: { down: p{1-4} } }
topo:
  - { name: server-t0, from: { group: server, key: "\${su}", ports: nic }, to: { group: t0, key: "\${su}", ports: down }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(uniformVsUneven.problems.map((p) => p.message)).toEqual([
      'server-t0: server has no matching t0 instance for su 3, 4, 5, …, 10 (8 values)',
    ]);
  });

  it('reports 512 unmatched SUs cleanly and fast on the shipped example scaled to 1024 server SUs', () => {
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
  });
});
