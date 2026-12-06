import { describe, expect, it } from 'vitest';
import { device, library, portGroup } from '../../test/builders';
import { decodeStream } from '../../test/stream';
import {
  CONNECTION_CSV_HEADERS,
  connectionsToCsv,
  expandTopoConnections,
  filterConnections,
  streamTopoConnectionsCsv,
} from './connections';
import { topoHardware } from './hardware';
import { portUse } from './ports';
import { SAMPLE_TOPOLOGY } from './sample';
import { parseVirtual, type VLink } from './virtual';

describe('expandTopoConnections — SAMPLE_TOPOLOGY', () => {
  const lib = library();
  const virtual = parseVirtual(SAMPLE_TOPOLOGY);
  const rows = expandTopoConnections(lib, virtual);

  it('expands SAMPLE_TOPOLOGY with exact VLink.links counts, sequential indices, and zero port overruns', () => {
    expect(virtual.problems).toEqual([]);
    const expectedByLink = Object.fromEntries(virtual.links.map((l) => [l.name, l.links]));
    expect(expectedByLink).toEqual({ 'server-t0': 512, 't0-t1': 128, 't1-t2': 32 });

    const actualByLink: Record<string, number> = {};
    for (const r of rows) {
      actualByLink[r.linkName] = (actualByLink[r.linkName] ?? 0) + 1;
    }
    expect(actualByLink).toEqual(expectedByLink);
    expect(rows).toHaveLength(672);
    expect(rows.map((r) => r.index)).toEqual(Array.from({ length: 672 }, (_, i) => i + 1));

    const seenDevicePorts = new Set<string>();
    for (const r of rows) {
      expect(r.fromPoolPort).not.toBe('');
      expect(r.toPoolPort).not.toBe('');
      const fromKey = `${r.fromDeviceId}\u0000${r.fromPool}\u0000${r.fromPoolPort}`;
      const toKey = `${r.toDeviceId}\u0000${r.toPool}\u0000${r.toPoolPort}`;
      expect(seenDevicePorts.has(fromKey)).toBe(false);
      expect(seenDevicePorts.has(toKey)).toBe(false);
      seenDevicePorts.add(fromKey);
      seenDevicePorts.add(toKey);

      expect(r.fromDevicePort).toBe('');
      expect(r.toDevicePort).toBe('');
      expect(r.fromMode).toBe('');
      expect(r.toMode).toBe('');
      expect(r.speedGbps).toBeUndefined();
    }
  });

  it('agrees with portUse() per-device port ownership on unfiltered groups and respects t2 plane.index 1-3 filter', () => {
    for (const gName of ['server', 't0', 't1'] as const) {
      const group = virtual.groups.find((g) => g.name === gName)!;
      const expected = portUse(group, virtual);
      for (let i = 1; i <= group.count; i++) {
        const devId = `${gName}-${i}`;
        const owner = new Map<string, number>();
        const used = new Map<string, number>(Object.keys(group.poolNames).map((p) => [p, 0]));
        for (const r of rows) {
          if (r.fromDeviceId === devId) {
            owner.set(r.fromPoolPort, r.linkIndex);
            used.set(r.fromPool, (used.get(r.fromPool) ?? 0) + 1);
          }
          if (r.toDeviceId === devId) {
            owner.set(r.toPoolPort, r.linkIndex);
            used.set(r.toPool, (used.get(r.toPool) ?? 0) + 1);
          }
        }
        expect(used).toEqual(expected.used);
        expect(owner).toEqual(expected.owner);
      }
    }

    const t2Used = new Set(rows.filter((r) => r.linkName === 't1-t2').map((r) => r.toDeviceId));
    expect(t2Used.has('t2-4')).toBe(false);
    expect(t2Used.has('t2-8')).toBe(false);
    expect([...t2Used].every((id) => /^t2-[123567]$/.test(id))).toBe(true);
  });

  it('advances per-pool cursors across multiple link specs sharing a pool, wraps round-robin modulo, and preserves member order', () => {
    const sharedPool = parseVirtual(`device_set_groups:
  a: { role: leaf, count: 2, ports: { up: p{1-6} } }
  b: { role: spine, count: 2, ports: { down: q{1-2} } }
  c: { role: core, count: 3, ports: { down: r{1-2} } }
topo:
  - { name: a-b, from: { group: a, ports: up }, to: { group: b, ports: down }, pattern: { type: mesh, per_pair: 1 } }
  - { name: a-c, from: { group: a, ports: up }, to: { group: c, ports: down }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(sharedPool.problems).toEqual([]);
    const sharedRows = expandTopoConnections(lib, sharedPool);
    const aGroup = sharedPool.groups[0]!;
    const expectedUse = portUse(aGroup, sharedPool);
    for (const devId of ['a-1', 'a-2']) {
      const owner = new Map<string, number>();
      for (const r of sharedRows) {
        if (r.fromDeviceId === devId) owner.set(r.fromPoolPort, r.linkIndex);
      }
      expect(owner).toEqual(expectedUse.owner);
    }
    expect(
      sharedRows.filter((r) => r.linkName === 'a-c' && r.fromDeviceId === 'a-1').map((r) => r.fromPoolPort),
    ).toEqual(['p3', 'p4', 'p5']);

    const rrWrap = parseVirtual(`device_set_groups:
  src:
    role: worker
    count: 10
    partitions: [ { key: pod, count: 2 } ]
    ports: { up: u{1-2} }
  dst:
    role: agg
    count: 4
    partitions: [ { key: pod, count: 2 } ]
    ports: { down: d{1-6} }
topo:
  - name: rr-mapped
    from: { group: src, key: "\${pod}", ports: up }
    to:   { group: dst, key: "\${pod}", ports: down }
    map:
      - { from: ["2"], to: "2" }
      - { from: ["1"], to: "1" }
    pattern: { type: round-robin, per_pair: 2 }
`);
    expect(rrWrap.problems).toEqual([]);
    const rrRows = expandTopoConnections(lib, rrWrap);
    expect(rrRows.slice(0, 10).map((r) => [r.fromDeviceId, r.toDeviceId, r.toPoolPort])).toEqual([
      ['src-6', 'dst-3', 'd1'],
      ['src-6', 'dst-3', 'd2'],
      ['src-7', 'dst-4', 'd1'],
      ['src-7', 'dst-4', 'd2'],
      ['src-8', 'dst-3', 'd3'],
      ['src-8', 'dst-3', 'd4'],
      ['src-9', 'dst-4', 'd3'],
      ['src-9', 'dst-4', 'd4'],
      ['src-10', 'dst-3', 'd5'],
      ['src-10', 'dst-3', 'd6'],
    ]);
    expect(rrRows[10]!.fromDeviceId).toBe('src-1');

    const unkeyedFrom = parseVirtual(`device_set_groups:
  a: { role: spine, count: 1, ports: { down: p{1-4} } }
  b:
    role: tor
    count: 4
    partitions:
      - { key: su, count: 2 }
      - { key: plane, count: 2, per: su }
    ports: { up: q1 }
topo:
  - { name: a-to-b, from: { group: a, ports: down }, to: { group: b, key: "\${plane}", ports: up }, pattern: { type: mesh, per_pair: 1 } }
`);
    const unkeyedRows = expandTopoConnections(lib, unkeyedFrom);
    expect(unkeyedRows.map((r) => [r.fromPoolPort, r.toDeviceId])).toEqual([
      ['p1', 'b-1'],
      ['p2', 'b-2'],
      ['p3', 'b-3'],
      ['p4', 'b-4'],
    ]);
  });
});

describe('expandTopoConnections — partitions, multi-key templates, filters, and intra-group rings/meshes', () => {
  const lib = library();

  it('handles multi-key "${pod}.${rack}" templates, uneven sizes, nested per keys, and <K>/<K>.index filters', () => {
    const v = parseVirtual(`device_set_groups:
  a:
    role: compute
    count: 12
    partitions:
      - { key: pod, count: 3 }
      - { key: rack, count: 2, per: [pod] }
    ports:
      up: p{1-4}
  b:
    role: leaf
    count: 6
    partitions:
      - { key: pod, count: 3 }
      - { key: rack, count: 2, per: [pod] }
    ports:
      down: q{1-4}
topo:
  - name: pod-rack-filtered
    from:
      group: a
      key: "\${pod}.\${rack}"
      filters: { pod: "1,3", rack.index: "2" }
      ports: up
    to:
      group: b
      key: "\${pod}.\${rack}"
      filters: { pod: "1,3" }
      ports: down
    pattern: { type: mesh, per_pair: 2 }
`);
    expect(v.problems).toEqual([]);
    const rows = expandTopoConnections(lib, v);
    expect(rows).toHaveLength(8);
    expect(rows.map((r) => [r.fromDeviceId, r.fromPoolPort, r.toDeviceId, r.toPoolPort])).toEqual([
      ['a-2', 'p1', 'b-1', 'q1'],
      ['a-2', 'p2', 'b-1', 'q2'],
      ['a-4', 'p1', 'b-2', 'q1'],
      ['a-4', 'p2', 'b-2', 'q2'],
      ['a-10', 'p1', 'b-5', 'q1'],
      ['a-10', 'p2', 'b-5', 'q2'],
      ['a-12', 'p1', 'b-6', 'q1'],
      ['a-12', 'p2', 'b-6', 'q2'],
    ]);

    const uneven = parseVirtual(`device_set_groups:
  s:
    role: worker
    count: 6
    partitions:
      - { key: zone, sizes: { alpha: 4, beta: 2 } }
    ports:
      nic: e{1-2}
  t:
    role: agg
    count: 2
    partitions:
      - { key: zone, sizes: { alpha: 1, beta: 1 } }
    ports:
      down: e{1-4}
topo:
  - name: zone-links
    from: { group: s, key: "\${zone}", filters: { zone.index: "1-2,4" }, ports: nic }
    to:   { group: t, key: "\${zone}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(uneven.problems).toEqual([]);
    const uRows = expandTopoConnections(lib, uneven);
    expect(uRows.map((r) => [r.fromDeviceId, r.toDeviceId, r.toPoolPort])).toEqual([
      ['s-1', 't-1', 'e1'],
      ['s-2', 't-1', 'e2'],
      ['s-4', 't-1', 'e3'],
      ['s-5', 't-2', 'e1'],
      ['s-6', 't-2', 'e2'],
    ]);
  });

  it('emits undirected pairs for same-group mesh and peer rings for intra-group round-robin', () => {
    const mesh = parseVirtual(`device_set_groups:
  ring:
    role: peer
    count: 8
    partitions:
      - { key: island, count: 2 }
    ports:
      fabric: p{1-16}
topo:
  - name: intra-island
    from: { group: ring, key: "\${island}", ports: fabric }
    to:   { group: ring, key: "\${island}", ports: fabric }
    pattern: { type: mesh, per_pair: 2 }
`);
    expect(mesh.problems).toEqual([]);
    expect(mesh.links[0]!.links).toBe(24);
    const meshRows = expandTopoConnections(lib, mesh);
    expect(meshRows).toHaveLength(24);
    for (const r of meshRows) {
      const fromNum = Number(r.fromDeviceId.split('-')[1]);
      const toNum = Number(r.toDeviceId.split('-')[1]);
      expect(toNum).toBeGreaterThan(fromNum);
    }
    const ring1Ports = meshRows.flatMap((r) => [
      ...(r.fromDeviceId === 'ring-1' ? [r.fromPoolPort] : []),
      ...(r.toDeviceId === 'ring-1' ? [r.toPoolPort] : []),
    ]);
    expect(ring1Ports).toEqual(['p1', 'p2', 'p3', 'p4', 'p5', 'p6']);

    const ring = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 4
    ports:
      east: osfp1
      west: osfp2
topo:
  - name: t0-ring
    from: { group: t0, ports: east }
    to:   { group: t0, ports: west }
    pattern: { type: round-robin, per_pair: 1 }
`);
    expect(ring.problems).toEqual([]);
    const ringRows = expandTopoConnections(lib, ring);
    expect(ringRows.map((r) => `${r.fromDeviceId} -> ${r.toDeviceId}`)).toEqual([
      't0-1 -> t0-2',
      't0-2 -> t0-3',
      't0-3 -> t0-4',
      't0-4 -> t0-1',
    ]);
    expect(ringRows.every((r) => r.fromPoolPort === 'osfp1' && r.toPoolPort === 'osfp2')).toBe(true);

    const suRing = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 8
    partitions: [ { key: su, count: 2 } ]
    ports:
      east: osfp1
      west: osfp2
topo:
  - name: su-ring
    from: { group: t0, key: "\${su}", ports: east }
    to:   { group: t0, key: "\${su}", ports: west }
    pattern: { type: round-robin, per_pair: 1 }
`);
    expect(suRing.problems).toEqual([]);
    expect(expandTopoConnections(lib, suRing).map((r) => `${r.fromDeviceId}->${r.toDeviceId}`)).toEqual([
      't0-1->t0-2',
      't0-2->t0-3',
      't0-3->t0-4',
      't0-4->t0-1',
      't0-5->t0-6',
      't0-6->t0-7',
      't0-7->t0-8',
      't0-8->t0-5',
    ]);
  });
});

describe('expandTopoConnections — hardware resolution, OCS native fiber, overlap guards, filter, and CSV', () => {
  const srv400 = device({
    id: 'srv-400g',
    name: 'Server 4x400G',
    category: 'server',
    ports: [
      portGroup({
        id: 'be',
        formFactor: 'OSFP',
        count: 4,
        speedGbps: 400,
        lanes: 4,
        breakoutModes: ['2x200G', '4x100G'],
      }),
    ],
  });
  const sw800 = device({
    id: 'sw-800g',
    name: 'Switch 64x800G',
    category: 'switch',
    ports: [
      portGroup({
        id: 'osfp',
        formFactor: 'OSFP',
        heatSink: 'IHS',
        count: 64,
        speedGbps: 800,
        lanes: 8,
        breakoutModes: ['2x400G', '4x200G', '8x100G'],
      }),
    ],
    breakoutProfiles: [
      { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
      { id: 'all-2x400g', name: 'All 2x400G', groupDefaults: { osfp: { mode: '2x400G', reach: '2xDR4' } }, overrides: {} },
      { id: 'all-8x100g', name: 'All 8x100G', groupDefaults: { osfp: { mode: '8x100G', reach: '2xDR4' } }, overrides: {} },
    ],
  });
  const sw400 = device({
    id: 'sw-400g',
    name: 'Switch 32x400G',
    category: 'switch',
    ports: [
      portGroup({
        id: 'qsfpdd',
        formFactor: 'QSFP-DD',
        count: 32,
        speedGbps: 400,
        lanes: 8,
        breakoutModes: ['2x200G', '4x100G'],
      }),
    ],
  });
  const ocs = device({
    id: 'ocs-lc',
    name: '64x64 OCS',
    category: 'ocs',
    power: { typicalW: 0, maxW: 0 },
    ports: [portGroup({ id: 'lc', formFactor: 'LC', count: 64, speedGbps: 0, lanes: 2 })],
  });
  const ocsNoBp = device({
    id: 'ocs-nobp',
    name: 'Passive OCS',
    category: 'ocs',
    power: { typicalW: 0, maxW: 0 },
    ports: [portGroup({ id: 'lc', formFactor: 'LC', count: 16, speedGbps: 0, lanes: 2 })],
    breakoutProfiles: [],
    defaultProfileId: undefined,
  });

  const lib = library({ devices: [srv400, sw800, sw400, ocs, ocsNoBp] });
  const optic400 = 'osfp-400g-dr4';
  const optic800 = 'osfp-800g-2xdr4-ihs';
  const cableMpo = 'mpo12-smf';

  const v = parseVirtual(`device_set_groups:
  gpu:
    role: compute
    count: 2
    device_type: srv-400g
    ports:
      be: { ports: be{1-2}, optic: ${optic400} }
  leaf:
    role: leaf
    count: 2
    device_type: sw-800g
    ports:
      down: { ports: "etp1{a,b}", optic: ${optic800} }
topo:
  - name: gpu-leaf
    from: { group: gpu, ports: be }
    to:   { group: leaf, ports: down }
    pattern: { type: mesh, per_pair: 1 }
    cable: ${cableMpo}
`);

  it('resolves unsplit and breakout cages, modes, optics, speeds, custom deviceIds, and link.cable override', () => {
    expect(v.problems).toEqual([]);
    const hw = topoHardware(lib, v);
    const customIds = new Map<string, readonly string[]>([
      ['gpu', ['dc1-gpu-01', 'dc1-gpu-02']],
      ['leaf', ['dc1-leaf-01', 'dc1-leaf-02']],
    ]);
    const rows = expandTopoConnections(lib, v, hw, customIds);
    expect(rows).toHaveLength(4);

    expect(rows[0]).toEqual({
      index: 1,
      linkIndex: 0,
      linkName: 'gpu-leaf',
      fromDeviceId: 'dc1-gpu-01',
      fromGroup: 'gpu',
      fromRole: 'compute',
      fromPool: 'be',
      fromPoolPort: 'be1',
      fromDevicePort: 'be/1',
      fromMode: '1x400G',
      fromOpticId: optic400,
      fromOpticName: lib.optics.get(optic400)!.name,
      toDeviceId: 'dc1-leaf-01',
      toGroup: 'leaf',
      toRole: 'leaf',
      toPool: 'down',
      toPoolPort: 'etp1a',
      toDevicePort: 'osfp/1 (lane a)',
      toMode: '2x400G',
      toOpticId: optic800,
      toOpticName: lib.optics.get(optic800)!.name,
      speedGbps: 400,
      cableInstanceId: 'gpu-leaf-01',
      cableId: cableMpo,
      cableName: lib.cableMedia.get(cableMpo)!.name,
    });
    expect(rows.map((r) => r.cableInstanceId)).toEqual(['gpu-leaf-01', 'gpu-leaf-02', 'gpu-leaf-03', 'gpu-leaf-04']);
    expect(rows[2]!.toDevicePort).toBe('osfp/1 (lane b)');

    const migratedLink: VLink = { ...v.links[0]!, cable: 'mpo8-smf' };
    const partialIds = new Map<string, readonly string[]>([['gpu', ['dc1-gpu-only-1']]]);
    const migratedRows = expandTopoConnections(lib, { ...v, links: [migratedLink] }, hw, partialIds);
    expect(migratedRows[0]!.cableInstanceId).toBe('gpu-leaf-01');
    expect(migratedRows[0]!.cableId).toBe('mpo8-smf');
    expect(migratedRows[0]!.cableName).toBe(lib.cableMedia.get('mpo8-smf')!.name);
    expect(migratedRows.map((r) => r.fromDeviceId)).toEqual([
      'dc1-gpu-only-1',
      'dc1-gpu-only-1',
      'gpu-2',
      'gpu-2',
    ]);

    const incompatRows = expandTopoConnections(lib, { ...v, links: [{ ...v.links[0]!, cable: 'dac-800g' }] }, hw);
    expect(incompatRows.every((r) => r.cableInstanceId === '' && r.cableId === '' && r.cableName === '')).toBe(true);
    const unknownCableRows = expandTopoConnections(
      lib,
      { ...v, links: [{ ...v.links[0]!, cable: 'no-such-cable' }] },
      hw,
    );
    expect(unknownCableRows.every((r) => r.cableInstanceId === '' && r.cableId === '' && r.cableName === '')).toBe(
      true,
    );

    const oneEnded = parseVirtual(`device_set_groups:
  ext: { role: wan, count: 1, ports: { p: e1 } }
  sw:  { role: spine, count: 1, device_type: sw-800g, ports: { p: etp1 } }
topo:
  - { name: ext-sw, from: { group: ext, ports: p }, to: { group: sw, ports: p }, pattern: { type: mesh, per_pair: 1 } }
`);
    const oneRows = expandTopoConnections(lib, oneEnded);
    expect([oneRows[0]!.fromDevicePort, oneRows[0]!.toDevicePort, oneRows[0]!.toMode, oneRows[0]!.speedGbps]).toEqual([
      '',
      'osfp/1',
      '1x800G',
      800,
    ]);

    const mismatch = parseVirtual(`device_set_groups:
  g:  { role: server, count: 1, device_type: srv-400g, ports: { p: be1 } }
  sw: { role: spine,  count: 1, device_type: sw-800g,  ports: { p: etp1 } }
topo:
  - { name: bad-speed, from: { group: g, ports: p }, to: { group: sw, ports: p }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(expandTopoConnections(lib, mismatch)[0]!.speedGbps).toBeUndefined();
  });

  it('populates OCS rated-to-unrated Speed/Cable IDs, breakout cable instance sharing, and blank Speed on unrated-to-unrated links', () => {
    const ocsSrc = `schema: dc-lab/topology@1
name: ocs-spine
device_set_groups:
  t1:
    role: leaf
    count: 4
    device_type: sw-400g
    ports:
      up: { ports: "p{1-4}", optic: qsfpdd-400g-fr4 }
  ocs:
    role: ocs
    count: 2
    device_type: ocs-lc
    ports:
      west: lc{1-8}
topo:
  - name: t1-ocs
    from: { group: t1, ports: up }
    to: { group: ocs, ports: west }
    pattern: { type: mesh, per_pair: 2 }
    cable: lc-smf
`;
    const ov = parseVirtual(ocsSrc);
    const ohw = topoHardware(lib, ov);
    const ocsRows = expandTopoConnections(lib, ov, ohw);
    expect(ocsRows).toHaveLength(16);
    expect(ocsRows.every((r) => r.fromMode === '1x400G' && r.toMode === '' && r.speedGbps === 400)).toBe(true);
    expect(ocsRows.map((r) => r.cableInstanceId)).toEqual(
      Array.from({ length: 16 }, (_, i) => `t1-ocs-${String(i + 1).padStart(2, '0')}`),
    );
    const pnMap = new Map([[0, 'Generic LC to LC SMF duplex patch (2F)']]);
    const csvLines = connectionsToCsv(ocsRows, pnMap).split('\n');
    expect(csvLines[1]).toBe(
      '1,t1-ocs,t1-1,t1,leaf,up,p1,qsfpdd/1,1x400G,400G QSFP-DD FR4,ocs-1,ocs,ocs,west,lc1,lc/1,,,400G,t1-ocs-01,LC to LC SMF duplex patch (2F),Generic LC to LC SMF duplex patch (2F)',
    );
    expect(csvLines[16]).toBe(
      '16,t1-ocs,t1-4,t1,leaf,up,p4,qsfpdd/4,1x400G,400G QSFP-DD FR4,ocs-2,ocs,ocs,west,lc8,lc/8,,,400G,t1-ocs-16,LC to LC SMF duplex patch (2F),Generic LC to LC SMF duplex patch (2F)',
    );

    const breakoutOcs = parseVirtual(`device_set_groups:
  leaf:
    role: leaf
    count: 1
    device_type: sw-800g
    ports:
      up: { ports: "p1{a-h}", optic: osfp-800g-2xdr4-ihs }
  ocs:
    role: ocs
    count: 1
    device_type: ocs-lc
    ports:
      west: lc{1-8}
topo:
  - name: leaf-ocs
    from: { group: leaf, ports: up }
    to: { group: ocs, ports: west }
    pattern: { type: mesh, per_pair: 8 }
    cable: mpo12-4xlc-smf-breakout
`);
    const boRows = expandTopoConnections(lib, breakoutOcs);
    expect(boRows.map((c) => c.cableInstanceId)).toEqual([
      'leaf-ocs-01',
      'leaf-ocs-01',
      'leaf-ocs-01',
      'leaf-ocs-01',
      'leaf-ocs-02',
      'leaf-ocs-02',
      'leaf-ocs-02',
      'leaf-ocs-02',
    ]);
    expect(boRows.every((c) => c.speedGbps === 100 && c.toMode === '')).toBe(true);

    const passiveOcs = parseVirtual(`device_set_groups:
  a: { role: ocs, count: 1, device_type: ocs-lc, ports: { west: lc{1-4} } }
  b: { role: ocs, count: 1, device_type: ocs-nobp, ports: { east: lc{1-4} } }
topo:
  - { name: ocs-ocs, from: { group: a, ports: west }, to: { group: b, ports: east }, pattern: { type: mesh, per_pair: 4 }, cable: lc-smf }
`);
    const passiveRows = expandTopoConnections(lib, passiveOcs);
    expect(passiveRows).toHaveLength(4);
    expect(passiveRows.every((c) => c.fromMode === '' && c.toMode === '' && c.speedGbps === undefined)).toBe(true);
    const passiveCsv = connectionsToCsv(passiveRows);
    expect(passiveCsv).not.toContain(',0G,');
    expect(passiveCsv).not.toContain('1x0G');

    const fh = device({
      id: 'fh-mpo8',
      category: 'patch-panel',
      ports: [
        portGroup({
          id: 'fc1',
          formFactor: 'MPO-8',
          count: 12,
          speedGbps: 0,
          lanes: 8,
          subPorts: 6,
          cableGender: 'female',
          passThrough: { rearId: 'rc1', rearLabel: 'Rear C1', rearCableGender: 'male' },
        }),
      ],
    });
    const trunkLib = library({ devices: [fh] });
    const trunkV = parseVirtual(`device_set_groups:
  fh1: { role: patch-panel, count: 1, device_type: fh-mpo8, ports: { rear: rc1/{1-8} } }
  fh2: { role: patch-panel, count: 1, device_type: fh-mpo8, ports: { rear: rc1/{1-8} } }
topo:
  - { name: fh1-fh2, from: { group: fh1, ports: rear }, to: { group: fh2, ports: rear }, pattern: { type: mesh, per_pair: 8 }, cable: mpo8-160f-trunk-smf }
`);
    const trunkRows = expandTopoConnections(trunkLib, trunkV);
    expect(trunkRows).toHaveLength(8);
    expect(new Set(trunkRows.map((r) => r.cableInstanceId))).toEqual(new Set(['fh1-fh2-01']));
  });

  it('prevents double-wiring on overlapping/duplicate active ports and matches streaming CSV byte-for-byte', () => {
    const srv800 = device({
      id: 'srv-800g',
      category: 'server',
      ports: [portGroup({ id: 'be', formFactor: 'OSFP', heatSink: 'IHS', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const overlapLib = library({ devices: [srv800, sw800] });

    const overlapV = parseVirtual(`device_set_groups:
  server:
    role: server
    count: 4
    device_type: srv-800g
    ports:
      nic: { ports: be{1-2}, optic: osfp-800g-dr4-ihs }
  t0:
    role: tor
    count: 2
    device_type: sw-800g
    ports:
      down: { ports: osfp{1-4}, optic: osfp-800g-dr4-ihs }
      up: { ports: osfp{4-7}, optic: osfp-800g-dr4-ihs }
  t1:
    role: spine
    count: 2
    device_type: sw-800g
    ports:
      down: { ports: osfp{1-4}, optic: osfp-800g-dr4-ihs }
topo:
  - { name: srv-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-smf }
  - { name: t0-t1, from: { group: t0, ports: up }, to: { group: t1, ports: down }, pattern: { type: mesh, per_pair: 2 }, cable: mpo12-smf }
`);
    const hw = topoHardware(overlapLib, overlapV);
    const conns = expandTopoConnections(overlapLib, overlapV, hw);
    expect(conns).toHaveLength(16);

    const t01Osfp4 = conns.filter(
      (r) =>
        (r.fromDeviceId === 't0-1' && r.fromDevicePort === 'osfp/4') ||
        (r.toDeviceId === 't0-1' && r.toDevicePort === 'osfp/4'),
    );
    expect(t01Osfp4).toHaveLength(1);
    expect(t01Osfp4[0]!.linkName).toBe('srv-t0');

    expect(conns[8]).toMatchObject({
      index: 9,
      linkName: 't0-t1',
      fromDeviceId: 't0-1',
      fromPool: 'up',
      fromPoolPort: 'osfp4',
      fromDevicePort: '',
      fromMode: '',
      fromOpticId: '',
      fromOpticName: '',
      toDeviceId: 't1-1',
      toDevicePort: 'osfp/1',
      speedGbps: undefined,
      cableInstanceId: '',
      cableId: '',
      cableName: '',
    });
    expect(conns[9]).toMatchObject({
      index: 10,
      linkName: 't0-t1',
      fromDeviceId: 't0-1',
      fromPool: 'up',
      fromPoolPort: 'osfp5',
      fromDevicePort: 'osfp/5',
      fromMode: '1x800G',
      fromOpticId: 'osfp-800g-dr4-ihs',
      speedGbps: 800,
      cableInstanceId: '',
      cableId: '',
      cableName: '',
    });

    const pnMap = new Map([[0, 'Generic MPO-12F']]);
    expect(
      decodeStream(streamTopoConnectionsCsv(overlapLib, overlapV, { hardware: hw, cablePnByLink: pnMap, targetChunkBytes: 256 })),
    ).toBe(connectionsToCsv(conns, pnMap));

    const intraDupV = parseVirtual(`device_set_groups:
  server:
    role: server
    count: 4
    device_type: srv-800g
    ports:
      nic: { ports: be1, optic: osfp-800g-dr4-ihs }
  t0:
    role: tor
    count: 1
    device_type: sw-800g
    ports:
      down: { ports: [osfp{1-2}, osfp{2-3}], optic: osfp-800g-dr4-ihs }
topo:
  - { name: srv-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-smf }
`);
    const hwIntra = topoHardware(overlapLib, intraDupV);
    const connsIntra = expandTopoConnections(overlapLib, intraDupV, hwIntra);
    expect(connsIntra.map((r) => [r.toPoolPort, r.toDevicePort, r.cableId])).toEqual([
      ['osfp1', 'osfp/1', ''],
      ['osfp2', 'osfp/2', ''],
      ['osfp2', '', ''],
      ['osfp3', 'osfp/3', ''],
    ]);
    expect(
      decodeStream(streamTopoConnectionsCsv(overlapLib, intraDupV, { hardware: hwIntra, targetChunkBytes: 128 })),
    ).toBe(connectionsToCsv(connsIntra));
  });

  it('filters connections case-insensitively and serializes RFC-4180 CSV with escaped quotes, commas, and newlines', () => {
    const rows = expandTopoConnections(lib, v);
    expect(filterConnections(rows, '   ')).toHaveLength(4);
    expect(filterConnections(rows, 'LANE B').map((r) => r.index)).toEqual([3, 4]);
    expect(filterConnections(rows, 'gpu-2').map((r) => r.index)).toEqual([3, 4]);
    expect(filterConnections(rows, '2x400g')).toHaveLength(4);
    expect(filterConnections(rows, '400g')).toHaveLength(4);
    expect(filterConnections(rows, optic800.toUpperCase())).toHaveLength(4);
    expect(filterConnections(rows, 'mpo12')).toHaveLength(4);
    expect(filterConnections(rows, 'GPU-LEAF-03').map((r) => r.index)).toEqual([3]);
    expect(filterConnections(rows, 'no-such-match')).toEqual([]);

    const trickyRow = {
      ...rows[0]!,
      linkName: 'tier, "alpha"',
      fromOpticName: 'Optic\nLine2',
      cableName: 'Patch, "SMF"',
    };
    const csv = connectionsToCsv([trickyRow]);
    const headerLine = csv.split('\n')[0];
    expect(headerLine).toBe(CONNECTION_CSV_HEADERS.join(','));
    expect(csv).toContain('1,"tier, ""alpha""",gpu-1,gpu,compute,be,be1,be/1,1x400G,"Optic\nLine2"');
    expect(csv).toContain(',400G,gpu-leaf-01,"Patch, ""SMF"""');
  });
});
