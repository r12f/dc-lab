import { describe, expect, it } from 'vitest';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { parseVirtual } from '../topo/virtual';
import { hardwareProblems } from '../topo/hardware';
import { estimateTopoBom } from '../topo/bom';
import { expandTopoConnections } from '../topo/connections';
import { ruleText } from '../topo/rule';
import { SAMPLE_TOPOLOGY } from '../topo/sample';

describe('Topo Builder keyed <-> unkeyed group pairing, port demand, BOM, and round-robin', () => {
  const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());

  it('distributes starter SAMPLE_TOPOLOGY t1-t2 round-robin across all 6 filtered T2 spines with matching toPorts = 6', () => {
    const v = parseVirtual(SAMPLE_TOPOLOGY);
    expect(v.problems).toEqual([]);

    const t1t2 = v.links.find((l) => l.name === 't1-t2')!;
    expect(t1t2).toMatchObject({
      links: 32,
      pairs: 4,
      fromPorts: 2,
      toPorts: 6,
      fromSize: 4,
      toSize: 6,
    });

    const rows = expandTopoConnections(lib, v).filter((r) => r.linkName === 't1-t2');
    expect(rows).toHaveLength(32);

    const perT2: Record<string, number> = {};
    for (const r of rows) {
      expect(r.fromPoolPort).not.toBe('');
      expect(r.toPoolPort).not.toBe('');
      perT2[r.toDeviceId] = (perT2[r.toDeviceId] ?? 0) + 1;
    }
    expect(perT2).toEqual({
      't2-1': 6,
      't2-2': 6,
      't2-3': 6,
      't2-5': 6,
      't2-6': 4,
      't2-7': 4,
    });
    expect(Math.max(...Object.values(perT2))).toBe(t1t2.toPorts);
  });

  it('flags port exhaustion and counts exact spine ports/cages/optics on keyed from -> unkeyed to mesh', () => {
    const makePodToGlobalSpine = (spinePool: string) => `schema: dc-lab/topology@1
name: pod-clos
device_set_groups:
  leaf:
    role: leaf
    count: 16
    device_type: switch-64x800g-osfp
    partitions:
      - { key: pod, count: 4 }
    ports:
      up:
        ports: etp{1-4}
        optic: osfp-800g-2xdr4-ihs
  spine:
    role: spine
    count: 4
    device_type: switch-64x800g-osfp
    ports:
      down:
        ports: ${spinePool}
        optic: osfp-800g-2xdr4-ihs
topo:
  - name: leaf-spine
    from: { group: leaf, key: "\${pod}", ports: up }
    to:   { group: spine, ports: down }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo12-smf
`;

    const undersized = parseVirtual(makePodToGlobalSpine('etp{1-8}'));
    expect(undersized.problems.map((p) => p.message)).toEqual([
      'leaf-spine: each spine device needs 16 ports, pool down has 8',
    ]);

    const sized = parseVirtual(makePodToGlobalSpine('etp{1-16}'));
    expect(sized.problems).toEqual([]);
    expect(hardwareProblems(lib, sized)).toEqual([]);
    expect(sized.links[0]).toMatchObject({
      links: 64,
      pairs: 4,
      fromPorts: 4,
      toPorts: 16,
    });

    const bom = estimateTopoBom(lib, sized, {});
    expect(bom.links).toBe(64);
    expect(
      bom.groups.map((g) => ({
        group: g.group.name,
        pool: g.pools[0].pool,
        ports: g.pools[0].ports,
        cages: g.pools[0].cages,
        exact: g.pools[0].exact,
        opticsTotal: g.pools[0].optics[0]?.total,
      })),
    ).toEqual([
      { group: 'leaf', pool: 'up', ports: 4, cages: 4, exact: true, opticsTotal: 64 },
      { group: 'spine', pool: 'down', ports: 16, cages: 16, exact: true, opticsTotal: 64 },
    ]);
    expect(bom.lines.find((l) => l.key === 'optic:osfp-800g-2xdr4-ihs')).toMatchObject({
      qty: 128,
      notes: ['leaf up 16 × 4 + spine down 4 × 16'],
    });
    expect(bom.cableBom.find((r) => r.link === 'leaf-spine')).toMatchObject({
      cableId: 'mpo12-smf',
      qty: 128,
      derivation: 'leaf-spine 64 × 2',
    });

    const rows = expandTopoConnections(lib, sized);
    expect(rows).toHaveLength(64);
    expect(rows.every((r) => r.fromPoolPort !== '' && r.toPoolPort !== '')).toBe(true);
  });

  it('counts 64 links, 128 cables, and 128 optics on symmetric unkeyed from -> keyed to mesh (and flags undersized from pool)', () => {
    const makeGlobalSpineToPod = (spinePool: string) => `schema: dc-lab/topology@1
name: global-spine-to-pod
device_set_groups:
  leaf:
    role: leaf
    count: 16
    device_type: switch-64x800g-osfp
    partitions:
      - { key: pod, count: 4 }
    ports:
      up:
        ports: etp{1-4}
        optic: osfp-800g-2xdr4-ihs
  spine:
    role: spine
    count: 4
    device_type: switch-64x800g-osfp
    ports:
      down:
        ports: ${spinePool}
        optic: osfp-800g-2xdr4-ihs
topo:
  - name: spine-leaf
    from: { group: spine, ports: down }
    to:   { group: leaf, key: "\${pod}", ports: up }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo12-smf
`;

    const undersized = parseVirtual(makeGlobalSpineToPod('etp{1-8}'));
    expect(undersized.problems.map((p) => p.message)).toEqual([
      'spine-leaf: each spine device needs 16 ports, pool down has 8',
    ]);

    const sized = parseVirtual(makeGlobalSpineToPod('etp{1-16}'));
    expect(sized.problems).toEqual([]);
    expect(hardwareProblems(lib, sized)).toEqual([]);
    expect(sized.links[0]).toMatchObject({
      links: 64,
      pairs: 4,
      fromPorts: 16,
      toPorts: 4,
    });
    expect(ruleText(sized.links[0])).toEqual([
      'spine-leaf · 64 links',
      'all spine → each leaf pod · mesh 4 x 4 per pair · each spine 16 down · each leaf 4 up',
    ]);

    const bom = estimateTopoBom(lib, sized, {});
    expect(bom.links).toBe(64);
    expect(
      bom.groups.map((g) => ({
        group: g.group.name,
        pool: g.pools[0].pool,
        ports: g.pools[0].ports,
        cages: g.pools[0].cages,
        exact: g.pools[0].exact,
        opticsTotal: g.pools[0].optics[0]?.total,
      })),
    ).toEqual([
      { group: 'leaf', pool: 'up', ports: 4, cages: 4, exact: true, opticsTotal: 64 },
      { group: 'spine', pool: 'down', ports: 16, cages: 16, exact: true, opticsTotal: 64 },
    ]);
    expect(bom.lines.find((l) => l.key === 'optic:osfp-800g-2xdr4-ihs')).toMatchObject({
      qty: 128,
      notes: ['leaf up 16 × 4 + spine down 4 × 16'],
    });
    expect(bom.cableBom.find((r) => r.link === 'spine-leaf')).toMatchObject({
      cableId: 'mpo12-smf',
      qty: 128,
      derivation: 'spine-leaf 64 × 2',
    });

    const rows = expandTopoConnections(lib, sized);
    expect(rows).toHaveLength(64);
    expect(rows.every((r) => r.fromPoolPort !== '' && r.toPoolPort !== '')).toBe(true);
  });

  it('keeps VLink counts/ports aligned with expandTopoConnections on unkeyed->keyed round-robin and uneven sizes', () => {
    const rrOut = parseVirtual(`device_set_groups:
  spine: { role: spine, count: 3, ports: { down: p{1-4} } }
  leaf:
    role: leaf
    count: 8
    partitions: [ { key: pod, count: 4 } ]
    ports: { up: q{1-2} }
topo:
  - { name: s-l, from: { group: spine, ports: down }, to: { group: leaf, key: "\${pod}", ports: up }, pattern: { type: round-robin, per_pair: 1 } }
`);
    expect(rrOut.problems).toEqual([]);
    expect(rrOut.links[0]).toMatchObject({ links: 12, pairs: 4, fromPorts: 4, toPorts: 2 });
    const rrRows = expandTopoConnections(lib, rrOut);
    expect(rrRows).toHaveLength(12);
    expect(rrRows.every((r) => r.fromPoolPort !== '' && r.toPoolPort !== '')).toBe(true);

    // Uneven `sizes` on keyed `from` -> unkeyed `to` sums actual peers (6 + 2 = 8, not 2 * 6 = 12).
    const unevenToGlobal = parseVirtual(`device_set_groups:
  leaf:
    role: leaf
    count: 8
    partitions: [ { key: pod, sizes: { "1": 6, "2": 2 } } ]
    ports: { up: p{1-4} }
  spine:
    role: spine
    count: 4
    ports: { down: q{1-8} }
topo:
  - { name: u-g, from: { group: leaf, key: "\${pod}", ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(unevenToGlobal.problems).toEqual([]);
    expect(unevenToGlobal.links[0]).toMatchObject({ links: 32, fromPorts: 4, toPorts: 8 });
    const uRows = expandTopoConnections(lib, unevenToGlobal);
    expect(uRows).toHaveLength(32);
    expect(uRows.every((r) => r.fromPoolPort !== '' && r.toPoolPort !== '')).toBe(true);

    // Mapped fan-in (`from: ["1", "2"] -> to: "1"`) with `round-robin` advances destination cursor across both mapped source sets.
    const mappedFanInRr = parseVirtual(`device_set_groups:
  src:
    role: tor
    count: 6
    partitions: [ { key: plane, count: 2 } ]
    ports: { up: u1 }
  dst:
    role: leaf
    count: 4
    partitions: [ { key: plane, count: 1 } ]
    ports: { down: d{1-2} }
topo:
  - name: fanin-rr
    from: { group: src, key: "\${plane}", ports: up }
    to:   { group: dst, key: "\${plane}", ports: down }
    map:
      - { from: ["1", "2"], to: "1" }
    pattern: { type: round-robin, per_pair: 1 }
`);
    expect(mappedFanInRr.problems).toEqual([]);
    expect(mappedFanInRr.links[0]).toMatchObject({ links: 6, pairs: 2, fanIn: 2, fromPorts: 1, toPorts: 2 });
    const fanInRows = expandTopoConnections(lib, mappedFanInRr);
    expect(fanInRows.map((r) => r.toDeviceId)).toEqual(['dst-1', 'dst-2', 'dst-3', 'dst-4', 'dst-1', 'dst-2']);
  });
});
