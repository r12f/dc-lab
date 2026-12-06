import { describe, expect, it } from 'vitest';
import { device, library, portGroup } from '../../test/builders';
import { decodeStream } from '../../test/stream';
import { buildUnifiedTopoBomLines, estimateTopoBom } from './bom';
import { connectionsToCsv, expandTopoConnections, streamTopoConnectionsCsv } from './connections';
import { addLink, setLinkField } from './edit';
import { expandVirtualLinks, planLinkInstanceSlices } from './expand';
import { hardwareProblems, topoHardware } from './hardware';
import { portUse } from './ports';
import { ruleText } from './rule';
import { SAMPLE_TOPOLOGY } from './sample';
import { isSelfInstanceLink, parseVirtual } from './virtual';

describe('intra-group mesh/round-robin and cumulative shared-pool validation', () => {
  const swOsfp = device({
    id: 'sw-osfp',
    category: 'switch',
    ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', heatSink: 'IHS', count: 32, speedGbps: 800, lanes: 8 })],
  });
  const lib = library({ devices: [swOsfp] });

  it('counts (n - 1) * per_pair ports per device for intra-group mesh without duplicate errors or optic overcount', () => {
    const exactSrc = `schema: dc-lab/topology@1
name: peer-mesh
device_set_groups:
  t0:
    role: tor
    count: 4
    device_type: sw-osfp
    ports:
      peer:
        ports: osfp{1-3}
        optic: osfp-800g-dr4-ihs
topo:
  - name: t0-mesh
    from: { group: t0, ports: peer }
    to:   { group: t0, ports: peer }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo12-smf
`;
    const exact = parseVirtual(exactSrc);
    expect(exact.problems).toEqual([]);
    expect(hardwareProblems(lib, exact)).toEqual([]);
    expect(exact.links[0]).toMatchObject({ links: 6, fromPorts: 3, toPorts: 3 });

    const undersized = parseVirtual(exactSrc.replace('osfp{1-3}', 'osfp{1-2}'));
    expect(undersized.problems.map((p) => p.message)).toEqual([
      't0-mesh: each t0 device needs 3 ports, pool peer has 2',
    ]);

    const roomy = parseVirtual(exactSrc.replace('osfp{1-3}', 'osfp{1-8}'));
    expect(roomy.problems).toEqual([]);
    expect(portUse(roomy.groups[0]!, roomy).used.get('peer')).toBe(3);

    const bom = estimateTopoBom(lib, roomy, {});
    const opticLine = bom.lines.find((l) => l.kind === 'optic')!;
    expect(opticLine.qty).toBe(12);
    expect(opticLine.notes).toEqual(['t0 peer 4 × 3']);
    expect(bom.cableBom[0]).toMatchObject({ link: 't0-mesh', links: 6, qty: 6 });

    expect(ruleText(roomy.links[0]!)).toEqual([
      't0-mesh · 6 links',
      'all t0 → all t0 · mesh 4 x 4 per pair · each t0 3 peer',
    ]);
  });

  it('counts 2 ports per device on single-pool intra-group round-robin and flags undersized pool', () => {
    const singlePoolRing = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 4
    ports:
      ring: osfp{1-2}
topo:
  - name: t0-ring
    from: { group: t0, ports: ring }
    to:   { group: t0, ports: ring }
    pattern: { type: round-robin, per_pair: 1 }
`);
    expect(singlePoolRing.problems).toEqual([]);
    expect(portUse(singlePoolRing.groups[0]!, singlePoolRing).used.get('ring')).toBe(2);

    const tooSmallSinglePool = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 4
    ports:
      ring: osfp1
topo:
  - name: t0-ring
    from: { group: t0, ports: ring }
    to:   { group: t0, ports: ring }
    pattern: { type: round-robin, per_pair: 1 }
`);
    expect(tooSmallSinglePool.problems).toHaveLength(1);
    expect(tooSmallSinglePool.problems[0]!.message).toContain('needs 2 ports, pool ring has 1');
  });

  it('flags cumulative port-pool overflow across multiple links while allowing disjoint filtered subsets', () => {
    const overflow = parseVirtual(`schema: dc-lab/topology@1
name: shared-pool
device_set_groups:
  t0:
    role: tor
    count: 4
    device_type: sw-osfp
    ports:
      up: { ports: "osfp{1-8}", optic: osfp-800g-dr4-ihs }
  t1a:
    role: leaf
    count: 6
    device_type: sw-osfp
    ports:
      down: { ports: "osfp{1-4}", optic: osfp-800g-dr4-ihs }
  t1b:
    role: leaf
    count: 6
    device_type: sw-osfp
    ports:
      down: { ports: "osfp{1-4}", optic: osfp-800g-dr4-ihs }
topo:
  - { name: t0-t1a, from: { group: t0, ports: up }, to: { group: t1a, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-smf }
  - { name: t0-t1b, from: { group: t0, ports: up }, to: { group: t1b, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-smf }
`);
    expect(overflow.problems).toHaveLength(1);
    expect(overflow.problems[0]!.message).toMatch(/t0.*up.*12 ports.*8/);

    const sized = parseVirtual(`schema: dc-lab/topology@1
name: shared-pool
device_set_groups:
  t0:
    role: tor
    count: 4
    device_type: sw-osfp
    ports:
      up: { ports: "osfp{1-12}", optic: osfp-800g-dr4-ihs }
  t1a:
    role: leaf
    count: 6
    device_type: sw-osfp
    ports:
      down: { ports: "osfp{1-4}", optic: osfp-800g-dr4-ihs }
  t1b:
    role: leaf
    count: 6
    device_type: sw-osfp
    ports:
      down: { ports: "osfp{1-4}", optic: osfp-800g-dr4-ihs }
topo:
  - { name: t0-t1a, from: { group: t0, ports: up }, to: { group: t1a, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-smf }
  - { name: t0-t1b, from: { group: t0, ports: up }, to: { group: t1b, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-smf }
`);
    expect(sized.problems).toEqual([]);
    expect(connectionsToCsv(expandTopoConnections(lib, sized))).not.toContain(',,,,');

    const disjointShared = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 8
    partitions: [ { key: su, count: 2 } ]
    ports:
      up: osfp{1-8}
  t1a:
    role: leaf
    count: 6
    ports:
      down: osfp{1-4}
  t1b:
    role: leaf
    count: 6
    ports:
      down: osfp{1-4}
topo:
  - { name: t0-su1, from: { group: t0, filters: { su: "1" }, ports: up }, to: { group: t1a, ports: down }, pattern: { type: mesh, per_pair: 1 } }
  - { name: t0-su2, from: { group: t0, filters: { su: "2" }, ports: up }, to: { group: t1b, ports: down }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(disjointShared.problems).toEqual([]);
  });

  it('handles partitioned intra-group mesh, mapped cross-partition links, and mixed intra+inter pool overflow', () => {
    const suMesh = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 8
    partitions: [ { key: su, count: 2 } ]
    ports:
      peer: osfp{1-3}
topo:
  - name: su-mesh
    from: { group: t0, key: "\${su}", ports: peer }
    to:   { group: t0, key: "\${su}", ports: peer }
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(suMesh.problems).toEqual([]);
    expect(suMesh.links[0]).toMatchObject({ links: 12, pairs: 2, fromPorts: 3, toPorts: 3 });

    const mappedCrossPlane = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 4
    partitions: [ { key: plane, count: 2 } ]
    ports:
      inter: osfp{1-2}
topo:
  - name: plane-bridge
    from: { group: t0, key: "\${plane}", ports: inter }
    to:   { group: t0, key: "\${plane}", ports: inter }
    map: [ { from: ["1"], to: "2" } ]
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(mappedCrossPlane.problems).toEqual([]);
    expect(mappedCrossPlane.links[0]).toMatchObject({ links: 4, fromPorts: 2, toPorts: 2 });
    expect(portUse(mappedCrossPlane.groups[0]!, mappedCrossPlane).used.get('inter')).toBe(2);

    const multiTier = parseVirtual(`device_set_groups:
  server:
    role: compute
    count: 4
    ports: { nic: eth{1-4} }
  t0:
    role: tor
    count: 4
    ports: { down: osfp{1-4}, up: osfp{5-12} }
  t1:
    role: leaf
    count: 6
    ports: { down: osfp{1-4} }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: mesh, per_pair: 1 } }
  - { name: t0-peer,   from: { group: t0, ports: up },       to: { group: t0, ports: up },   pattern: { type: mesh, per_pair: 1 } }
  - { name: t0-t1,     from: { group: t0, ports: up },       to: { group: t1, ports: down }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(multiTier.problems.map((p) => p.message)).toEqual([
      'group t0: pool up needs 9 ports per device across t0-peer, t0-t1, pool up has 8',
    ]);
  });
});

describe('link map endpoint key, filter key, and .index key validation', () => {
  const lib = library();

  it('flags map without to.key, refuses to collapse targets onto an unkeyed pool, and formats rule text', () => {
    const partialMapYaml = setLinkField(SAMPLE_TOPOLOGY, 2, ['map'], [
      { from: ['1', '2'], to: '1' },
      { from: ['3', '4'], to: '2' },
    ]);

    const v = parseVirtual(partialMapYaml);
    expect(v.problems.map((p) => p.message)).toEqual([
      't1-t2: map requires from.key and to.key (to.key is not set)',
    ]);

    const t1t2 = v.links.find((l) => l.name === 't1-t2')!;
    expect(t1t2.links).toBeUndefined();
    expect(t1t2.fromPorts).toBeUndefined();
    expect(t1t2.toPorts).toBeUndefined();

    const byName = new Map(v.groups.map((g) => [g.name, g]));
    expect(planLinkInstanceSlices(byName, t1t2)).toEqual([]);
    expect(expandVirtualLinks(v.groups, v.links).get(t1t2)).toEqual([]);
    expect(expandTopoConnections(lib, v).filter((c) => c.linkName === 't1-t2')).toEqual([]);
    expect(portUse(byName.get('t2')!, v).used.get('down')).toBe(0);

    expect(ruleText(t1t2)).toEqual([
      't1-t2 · ? links',
      't1 plane → t2 (map needs to.key) · round-robin ? over ? x2',
    ]);
  });

  it('flags map without from.key and to.key without multiplying links, Link BOM cables, or connections', () => {
    const withNewLink = addLink(SAMPLE_TOPOLOGY, {
      name: 'link',
      from: { group: 'server', ports: 'nic' },
      to: { group: 't0', ports: 'down' },
      pattern: { type: 'mesh', per_pair: 1 },
      map: [
        { from: ['1', '2'], to: '1' },
        { from: ['3', '4'], to: '2' },
      ],
      cable: 'dac-800g',
    }).source;

    const v = parseVirtual(withNewLink);
    expect(v.problems.map((p) => p.message)).toEqual(['link: map requires from.key and to.key']);

    const added = v.links.find((l) => l.name === 'link')!;
    expect(added.links).toBeUndefined();
    expect(added.fromPorts).toBeUndefined();
    expect(added.toPorts).toBeUndefined();
    expect(ruleText(added)).toEqual([
      'link · ? links',
      'server → t0 (map needs from.key, to.key) · mesh ? x ? per pair',
    ]);

    const hw = topoHardware(lib, v);
    const bom = estimateTopoBom(lib, v, {}, hw);
    expect(bom.links).toBe(512 + 128 + 32);
    const linkRow = bom.cableBom.find((r) => r.link === 'link')!;
    expect(linkRow.links).toBeUndefined();
    expect(linkRow.qty).toBe(0);
    expect(buildUnifiedTopoBomLines(lib, bom).some((l) => l.item.startsWith('link '))).toBe(false);

    const conns = expandTopoConnections(lib, v, hw);
    expect(conns.filter((c) => c.linkName === 'link')).toEqual([]);
    expect(decodeStream(streamTopoConnectionsCsv(lib, v)).trimEnd()).toBe(connectionsToCsv(conns));
  });

  it('handles missing from.key, literal keys without ${variable}, unknown partition keys, and malformed YAML map shapes', () => {
    const missingFrom = parseVirtual(`device_set_groups:
  server:
    role: server
    count: 8
    partitions: [ { key: su, count: 2 } ]
    ports: { nic: p{1-4} }
  t0:
    role: tor
    count: 4
    partitions: [ { key: su, count: 2 } ]
    ports: { down: d{1-4} }
topo:
  - name: s-t0
    from: { group: server, ports: nic }
    to:   { group: t0, key: "\${su}", ports: down }
    map: [ { from: ["1"], to: "1" } ]
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(missingFrom.problems.map((p) => p.message)).toEqual([
      's-t0: map requires from.key and to.key (from.key is not set)',
    ]);
    expect(missingFrom.links[0]!.links).toBeUndefined();
    expect(ruleText(missingFrom.links[0]!)).toEqual([
      's-t0 · ? links',
      'server → t0 su (map needs from.key) · mesh ? x ? per pair',
    ]);

    const literalFrom = parseVirtual(`device_set_groups:
  a: { role: leaf, count: 4, partitions: [ { key: su, count: 2 } ], ports: { up: p{1-4} } }
  b: { role: spine, count: 4, partitions: [ { key: su, count: 2 } ], ports: { down: p{1-4} } }
topo:
  - name: lit-map
    from: { group: a, key: "su", ports: up }
    to:   { group: b, key: "\${su}", ports: down }
    map: [ { from: ["1"], to: "1" } ]
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(literalFrom.problems.map((p) => p.message)).toEqual(['lit-map: from key "su" has no ${variable}']);
    expect(literalFrom.links[0]!.links).toBeUndefined();
    expect(expandVirtualLinks(literalFrom.groups, literalFrom.links).get(literalFrom.links[0]!)).toEqual([]);
    expect(ruleText(literalFrom.links[0]!)).toEqual([
      'lit-map · ? links',
      'a → b su (map needs from.key) · mesh ? x ? per pair',
    ]);

    const unknownVarMap = parseVirtual(`device_set_groups:
  a: { role: leaf, count: 4, partitions: [ { key: su, count: 2 } ], ports: { up: p{1-4} } }
  b: { role: spine, count: 4, partitions: [ { key: su, count: 2 } ], ports: { down: p{1-4} } }
topo:
  - name: unk-map
    from: { group: a, key: "\${z}", ports: up }
    to:   { group: b, key: "\${su}", ports: down }
    map: [ { from: ["1", "2"], to: "1" } ]
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(ruleText(unknownVarMap.links[0]!)).toEqual([
      'unk-map · ? links',
      '2 a zs → 1 b su (map) · mesh ? x ? per pair',
    ]);
    expect(ruleText(unknownVarMap.links[0]!).join(' ')).not.toContain('undefined');

    const malformedMaps = parseVirtual(`device_set_groups:
  a: { role: leaf, count: 4, partitions: [ { key: su, count: 2 } ], ports: { up: p{1-8} } }
  b: { role: spine, count: 4, partitions: [ { key: su, count: 2 } ], ports: { down: p{1-8} } }
topo:
  - name: not-list
    from: { group: a, key: "\${su}", ports: up }
    to:   { group: b, key: "\${su}", ports: down }
    map: "1->1"
    pattern: { type: mesh, per_pair: 1 }
  - name: bad-entry
    from: { group: a, key: "\${su}", ports: up }
    to:   { group: b, key: "\${su}", ports: down }
    map: [ "1->1" ]
    pattern: { type: mesh, per_pair: 1 }
  - name: scalar-num-from
    from: { group: a, key: "\${su}", ports: up }
    to:   { group: b, key: "\${su}", ports: down }
    map: [ { from: 1, to: "1" } ]
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(malformedMaps.problems.map((p) => p.message)).toEqual([
      'not-list: map must be a list',
      'bad-entry: map entries must be maps ({ from, to })',
      'scalar-num-from: map values must be strings ("1", not 1)',
    ]);
  });

  it('surfaces invalid filter keys and validates ${<key>.index} keys matching expandTopoConnections', () => {
    const baseYaml = `schema: dc-lab/topology@1
name: idx-keys
device_set_groups:
  a: { role: leaf, count: 16, partitions: [ { key: su, count: 4 } ], ports: { up: etp{1-16} } }
  b: { role: spine, count: 16, partitions: [ { key: su, count: 4 } ], ports: { down: etp{1-16} } }
topo:
  - name: a-b
    from: { group: a, ports: up }
    to:   { group: b, ports: down }
    pattern: { type: mesh, per_pair: 1 }
`;
    const vBad = parseVirtual(setLinkField(baseYaml, 0, ['from', 'filters', 'bogus'], '1'));
    expect(vBad.problems.map((p) => p.message)).toContain('a-b: from filter bogus: bogus is not a partition key of a');

    const keyedByIdx = setLinkField(
      setLinkField(baseYaml, 0, ['from', 'key'], '${su.index}'),
      0,
      ['to', 'key'],
      '${su.index}',
    );
    const vIdx = parseVirtual(keyedByIdx);
    expect(vIdx.problems).toEqual([]);
    expect(vIdx.links[0]!.links).toBe(64);
    expect(expandTopoConnections(lib, vIdx)).toHaveLength(64);

    const emptyFilteredFrom = parseVirtual(`device_set_groups:
  a: { role: leaf, count: 4, partitions: [ { key: su, count: 2 } ], ports: { up: p{1-4} } }
  b: { role: spine, count: 4, partitions: [ { key: su, count: 2 } ], ports: { down: p{1-4} } }
topo:
  - name: empty-from
    from: { group: a, filters: { su: "99" }, ports: up }
    to:   { group: b, key: "\${su}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(expandVirtualLinks(emptyFilteredFrom.groups, emptyFilteredFrom.links).get(emptyFilteredFrom.links[0]!)).toEqual([]);
  });
});

describe('per-device link port demand on uneven sizes, map, and filtered links', () => {
  const sw400 = device({
    id: 'sw-400g',
    name: '32x400G Switch',
    category: 'switch',
    ports: [portGroup({ id: 'qsfpdd', formFactor: 'QSFP-DD', count: 32, speedGbps: 400, lanes: 8 })],
  });
  const lib = library({ devices: [sw400] });

  it('flags undersized tail spine pool on round-robin onto uneven sizes and counts <= 4 ports/cages/optics when sized', () => {
    const makeUnevenRrYaml = (spinePool: string) => `schema: dc-lab/topology@1
name: acme-uneven-rr

device_set_groups:
  leaf:
    role: leaf
    count: 16
    device_type: sw-400g
    partitions:
      - { key: su, count: 2 }
    ports:
      up: { ports: "qsfpdd1", optic: qsfpdd-400g-dr4 }

  spine:
    role: spine
    count: 6
    device_type: sw-400g
    partitions:
      - { key: su, sizes: { "1": 4, "2": 2 } }
    ports:
      down: { ports: "${spinePool}", optic: qsfpdd-400g-dr4 }

topo:
  - name: leaf-spine
    from: { group: leaf,  key: "\${su}", ports: up }
    to:   { group: spine, key: "\${su}", ports: down }
    pattern: { type: round-robin, per_pair: 1 }
    cable: mpo12-smf
`;

    const undersized = parseVirtual(makeUnevenRrYaml('qsfpdd{1-3}'));
    expect(undersized.problems.map((p) => p.message)).toEqual([
      'leaf-spine: each spine device needs 4 ports, pool down has 3',
    ]);
    expect(undersized.links[0]).toMatchObject({
      links: 16,
      pairs: 2,
      fromPorts: 1,
      toPorts: 4,
      fromPortsExact: true,
      toPortsExact: false,
    });

    const sized = parseVirtual(makeUnevenRrYaml('qsfpdd{1-8}'));
    expect(sized.problems).toEqual([]);
    const hw = topoHardware(lib, sized);
    expect(hardwareProblems(lib, sized, hw)).toEqual([]);

    const spineGroup = sized.groups.find((g) => g.name === 'spine')!;
    expect(portUse(spineGroup, sized).used.get('down')).toBe(4);
    expect(ruleText(sized.links[0]!)).toEqual([
      'leaf-spine · 16 links',
      'leaf su k → spine su k · round-robin 8 over 3 · each leaf 1 up · each spine ≤ 4 down',
    ]);

    const rows = expandTopoConnections(lib, sized, hw);
    expect(rows).toHaveLength(16);
    for (const r of rows) {
      expect(r.toPoolPort).not.toBe('');
      expect(r.toDevicePort).not.toBe('');
      expect(r.toMode).toBe('1x400G');
      expect(r.toOpticName).toBe('400G QSFP-DD DR4');
      expect(r.speedGbps).toBe(400);
    }
    expect(rows.slice(14).map((r) => [r.toDeviceId, r.toPoolPort, r.toDevicePort])).toEqual([
      ['spine-5', 'qsfpdd4', 'qsfpdd/4'],
      ['spine-6', 'qsfpdd4', 'qsfpdd/4'],
    ]);
    expect(decodeStream(streamTopoConnectionsCsv(lib, sized)).trimEnd()).toBe(connectionsToCsv(rows));
  });

  it('validates exact 8-port pool when map consolidates uneven tail sets', () => {
    const makeUnevenMapYaml = (t1Pool: string) => `schema: dc-lab/topology@1
name: acme-uneven-map

device_set_groups:
  t0:
    role: tor
    count: 16
    device_type: sw-400g
    partitions:
      - { key: su, sizes: { "1": 8, "2-3": 4 } }
    ports:
      up: { ports: "qsfpdd1", optic: qsfpdd-400g-dr4 }

  t1:
    role: spine
    count: 2
    device_type: sw-400g
    partitions:
      - { key: pod, count: 2 }
    ports:
      down: { ports: "${t1Pool}", optic: qsfpdd-400g-dr4 }

topo:
  - name: t0-t1
    from: { group: t0, key: "\${su}", ports: up }
    to:   { group: t1, key: "\${pod}", ports: down }
    map:
      - { from: ["1"], to: "1" }
      - { from: ["2", "3"], to: "2" }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo12-smf
`;

    const exactFit = parseVirtual(makeUnevenMapYaml('qsfpdd{1-8}'));
    expect(exactFit.problems).toEqual([]);
    const exactHw = topoHardware(lib, exactFit);
    expect(hardwareProblems(lib, exactFit, exactHw)).toEqual([]);
    expect(exactFit.links[0]).toMatchObject({
      links: 16,
      pairs: 3,
      fanIn: 2,
      fromPorts: 1,
      toPorts: 8,
      fromPortsExact: true,
      toPortsExact: true,
    });
    expect(ruleText(exactFit.links[0]!)).toEqual([
      't0-t1 · 16 links',
      '2 t0 sus → 1 t1 pod (map) · mesh 5.3 x 1 per pair · each t0 1 up · each t1 8 down',
    ]);

    const exactRows = expandTopoConnections(lib, exactFit, exactHw);
    expect(exactRows).toHaveLength(16);
    expect(exactRows.every((r) => r.toPoolPort !== '' && r.toDevicePort !== '' && r.speedGbps === 400)).toBe(true);
  });

  it('matches brute-force expandVirtualLinks per-device port usage across filtered uneven sets, mapped fan-out/round-robin, unkeyed->uneven round-robin, and complementary multi-link shared pools', () => {
    const scenarios: { label: string; yaml: string }[] = [
      {
        label: 'to filter excludes larger unpaired uneven from set on mesh',
        yaml: `schema: dc-lab/topology@1
name: filter-excludes-large-from
device_set_groups:
  t0:
    role: tor
    count: 16
    device_type: sw-400g
    partitions:
      - { key: su, sizes: { "1": 12, "2": 4 } }
    ports:
      up: { ports: "qsfpdd{1-4}", optic: qsfpdd-400g-dr4 }
  t1:
    role: spine
    count: 2
    device_type: sw-400g
    partitions:
      - { key: su, count: 2 }
    ports:
      down: { ports: "qsfpdd{1-4}", optic: qsfpdd-400g-dr4 }
topo:
  - name: tail-only
    from: { group: t0, key: "\${su}", ports: up }
    to:   { group: t1, key: "\${su}", filters: { su: "2" }, ports: down }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo12-smf
`,
      },
      {
        label: 'from filter excludes larger unpaired uneven to set on mesh',
        yaml: `schema: dc-lab/topology@1
name: filter-excludes-large-to
device_set_groups:
  t0:
    role: tor
    count: 8
    partitions:
      - { key: su, count: 2 }
    ports:
      up: p{1-2}
  t1:
    role: spine
    count: 10
    partitions:
      - { key: su, sizes: { "1": 8, "2": 2 } }
    ports:
      down: p{1-4}
topo:
  - name: tail-up
    from: { group: t0, key: "\${su}", filters: { su: "2" }, ports: up }
    to:   { group: t1, key: "\${su}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
`,
      },
      {
        label: 'mapped round-robin consolidating uneven from sets onto uneven to sets + mapped fan-out',
        yaml: `schema: dc-lab/topology@1
name: mapped-rr-and-fanout
device_set_groups:
  src:
    role: tor
    count: 14
    partitions:
      - { key: su, sizes: { "1": 8, "2": 3, "3": 3 } }
    ports:
      up: u{1-2}
      fan: f{1-5}
  dst:
    role: spine
    count: 15
    partitions:
      - { key: pod, sizes: { "1": 2, "2": 3, "3": 10 } }
    ports:
      down: d{1-4}
      in: i{1-8}
topo:
  - name: consol-rr
    from: { group: src, key: "\${su}", ports: up }
    to:   { group: dst, key: "\${pod}", ports: down }
    map:
      - { from: ["1"], to: "1" }
      - { from: ["2", "3"], to: "2" }
    pattern: { type: round-robin, per_pair: 1 }
  - name: fanout-mesh
    from: { group: src, key: "\${su}", ports: fan }
    to:   { group: dst, key: "\${pod}", ports: in }
    map:
      - { from: ["1"], to: "1" }
      - { from: ["1"], to: "2" }
    pattern: { type: mesh, per_pair: 1 }
`,
      },
      {
        label: 'unkeyed from -> keyed uneven to round-robin uses min destination set size',
        yaml: `schema: dc-lab/topology@1
name: unkeyed-to-uneven-rr
device_set_groups:
  spine:
    role: spine
    count: 4
    ports:
      down: d{1-2}
  leaf:
    role: leaf
    count: 6
    partitions:
      - { key: pod, sizes: { "1": 5, "2": 1 } }
    ports:
      up: u{1-4}
topo:
  - name: s-l-rr
    from: { group: spine, ports: down }
    to:   { group: leaf, key: "\${pod}", ports: up }
    pattern: { type: round-robin, per_pair: 1 }
`,
      },
      {
        label: 'complementary uneven multi-link shared pool and disjoint mapped multi-link shared pool',
        yaml: `schema: dc-lab/topology@1
name: complementary-shared-pools
device_set_groups:
  a:
    role: leaf
    count: 20
    partitions:
      - { key: su, sizes: { "1": 16, "2": 4 } }
    ports: { up: p1 }
  b:
    role: leaf
    count: 16
    partitions:
      - { key: su, count: 2 }
    ports: { up: p1 }
  spine:
    role: spine
    count: 6
    device_type: sw-400g
    partitions:
      - { key: su, sizes: { "1": 4, "2": 2 } }
    ports:
      down: { ports: "qsfpdd{1-6}", optic: qsfpdd-400g-dr4 }
  m_src:
    role: tor
    count: 8
    partitions:
      - { key: su, count: 2 }
    ports:
      up: u{1-4}
  m_dst1:
    role: spine
    count: 4
    partitions:
      - { key: pod, count: 1 }
    ports: { down: d{1-4} }
  m_dst2:
    role: spine
    count: 4
    partitions:
      - { key: pod, count: 1 }
    ports: { down: d{1-4} }
topo:
  - name: a-spine
    from: { group: a,     key: "\${su}", ports: up }
    to:   { group: spine, key: "\${su}", ports: down }
    pattern: { type: round-robin, per_pair: 1 }
  - name: b-spine
    from: { group: b,     key: "\${su}", ports: up }
    to:   { group: spine, key: "\${su}", ports: down }
    pattern: { type: round-robin, per_pair: 1 }
  - name: m-su1
    from: { group: m_src,  key: "\${su}", ports: up }
    to:   { group: m_dst1, key: "\${pod}", ports: down }
    map: [ { from: ["1"], to: "1" } ]
    pattern: { type: mesh, per_pair: 1 }
  - name: m-su2
    from: { group: m_src,  key: "\${su}", ports: up }
    to:   { group: m_dst2, key: "\${pod}", ports: down }
    map: [ { from: ["2"], to: "1" } ]
    pattern: { type: mesh, per_pair: 1 }
`,
      },
      {
        label: 'intra-group uneven mesh and mapped cross-plane shared pool',
        yaml: `schema: dc-lab/topology@1
name: intra-uneven-and-mapped
device_set_groups:
  peer_grp:
    role: tor
    count: 6
    partitions:
      - { key: su, sizes: { "1": 4, "2": 2 } }
    ports:
      peer: p{1-3}
      inter: q{1-8}
topo:
  - name: uneven-self-mesh
    from: { group: peer_grp, key: "\${su}", ports: peer }
    to:   { group: peer_grp, key: "\${su}", ports: peer }
    pattern: { type: mesh, per_pair: 1 }
  - name: mapped-cross-su
    from: { group: peer_grp, key: "\${su}", ports: inter }
    to:   { group: peer_grp, key: "\${su}", ports: inter }
    map: [ { from: ["1"], to: "2" } ]
    pattern: { type: mesh, per_pair: 1 }
`,
      },
    ];

    for (const { label, yaml } of scenarios) {
      const v = parseVirtual(yaml);
      expect(v.problems, `${label}: unexpected parse/pool problems`).toEqual([]);

      const byName = new Map(v.groups.map((g) => [g.name, g]));
      const rawMap = expandVirtualLinks(v.groups, v.links);
      const poolMemberTotals = new Map<string, Int32Array>();
      for (const g of v.groups) {
        for (const pool of Object.keys(g.pools)) {
          poolMemberTotals.set(`${g.name}\u0000${pool}`, new Int32Array(g.count));
        }
      }

      for (const link of v.links) {
        const pairs = rawMap.get(link) ?? [];
        const ga = byName.get(link.from.group)!;
        const gb = byName.get(link.to.group)!;
        const fromCounts = new Int32Array(ga.count);
        const toCounts = new Int32Array(gb.count);
        const poolFrom = poolMemberTotals.get(`${ga.name}\u0000${link.from.ports}`)!;
        const poolTo = poolMemberTotals.get(`${gb.name}\u0000${link.to.ports}`)!;

        for (const p of pairs) {
          expect(p.fromPoolPort, `${label} (${link.name}) fromPoolPort overflow`).not.toBe('');
          expect(p.toPoolPort, `${label} (${link.name}) toPoolPort overflow`).not.toBe('');
          fromCounts[p.fromMemberIdx]! += 1;
          toCounts[p.toMemberIdx]! += 1;
          poolFrom[p.fromMemberIdx]! += 1;
          poolTo[p.toMemberIdx]! += 1;
        }

        expect(link.links, `${label} (${link.name}) links`).toBe(pairs.length);

        const sameSharedSelfMesh =
          ga.name === gb.name &&
          link.from.ports === link.to.ports &&
          isSelfInstanceLink(link) &&
          link.pattern === 'mesh';

        if (sameSharedSelfMesh) {
          const combined = Array.from({ length: ga.count }, (_, m) => fromCounts[m]! + toCounts[m]!);
          const maxCombined = Math.max(0, ...combined);
          const allEqual = combined.every((c) => c === maxCombined);
          expect(link.fromPorts, `${label} (${link.name}) self-mesh ports`).toBe(maxCombined);
          expect(link.fromPortsExact, `${label} (${link.name}) self-mesh exact`).toBe(allEqual);
        } else {
          const maxFrom = Math.max(0, ...fromCounts);
          const maxTo = Math.max(0, ...toCounts);
          expect(link.fromPorts, `${label} (${link.name}) fromPorts`).toBe(maxFrom);
          expect(link.toPorts, `${label} (${link.name}) toPorts`).toBe(maxTo);
          expect(link.fromPortsExact, `${label} (${link.name}) fromPortsExact`).toBe(
            Array.from(fromCounts).every((c) => c === maxFrom),
          );
          expect(link.toPortsExact, `${label} (${link.name}) toPortsExact`).toBe(
            Array.from(toCounts).every((c) => c === maxTo),
          );
        }
      }

      const bom = estimateTopoBom(lib, v, {});
      for (const g of v.groups) {
        const use = portUse(g, v);
        const groupBom = bom.groups.find((gb) => gb.group.name === g.name)!;
        for (const pool of Object.keys(g.pools)) {
          const totals = Array.from(poolMemberTotals.get(`${g.name}\u0000${pool}`)!);
          const expectedMax = Math.max(0, ...totals);
          const expectedExact = totals.every((c) => c === expectedMax);
          expect(use.used.get(pool), `${label} (${g.name}.${pool}) portUse`).toBe(expectedMax);
          const poolEst = groupBom.pools.find((pe) => pe.pool === pool)!;
          expect(poolEst.ports, `${label} (${g.name}.${pool}) bom ports`).toBe(expectedMax);
          expect(poolEst.exact, `${label} (${g.name}.${pool}) bom exact`).toBe(expectedExact);
        }
      }
    }
  });
});
