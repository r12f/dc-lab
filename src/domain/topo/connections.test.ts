import { describe, expect, it } from 'vitest';
import { device, library, portGroup } from '../../test/builders';
import { decodeStream } from '../../test/stream';
import { CONNECTION_CSV_HEADERS, connectionsToCsv, connectionsToCsvChunks, expandTopoConnections, filterConnections, streamTopoConnectionsCsv } from './connections';
import { topoHardware } from './hardware';
import { portUse } from './ports';
import { SAMPLE_TOPOLOGY } from './sample';
import { parseVirtual, type VLink } from './virtual';
import { BUILTIN_CATALOG } from '../../catalog';
import type { BreakoutProfile, PortSetting } from '../device/types';
import { estimateTopoBom } from './bom';
import { topoDeviceIdMap } from './devices';
import { setLinkField } from './edit';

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

const O = 'osfp-800g-2xdr4-ihs';
const Q = 'qsfp112-400g-dr4';

const profile = (id: string, name: string, groupDefaults: Record<string, PortSetting>): BreakoutProfile => ({
  id,
  name,
  groupDefaults,
  overrides: {},
});

function makeRichLib() {
  const swOsfp = device({
    id: 'sw-osfp',
    name: '64x800G OSFP Switch',
    category: 'switch',
    ports: [
      portGroup({
        id: 'osfp',
        label: 'OSFP',
        formFactor: 'OSFP',
        heatSink: 'IHS',
        count: 64,
        speedGbps: 800,
        lanes: 8,
        breakoutModes: ['2x400G', '4x200G', '8x100G'],
      }),
    ],
    breakoutProfiles: [
      profile('default', 'Default', {}),
      profile('all-8x100g', 'All 8x100G', { osfp: { mode: '8x100G', reach: '2xDR4+' } }),
      profile('all-4x200g', 'All 4x200G', { osfp: { mode: '4x200G', reach: '2xDR4+' } }),
      profile('all-2x400g', 'All 2x400G', { osfp: { mode: '2x400G', reach: '2xDR4+' } }),
      profile('dr8', 'All 1x800G 2xDR4', { osfp: { mode: '1x800G', reach: '2xDR4' } }),
      profile('dac800', 'All 1x800G DAC', { osfp: { mode: '1x800G', reach: '' } }),
    ],
  });
  const srvGpu = device({
    id: 'srv-gpu',
    name: 'GPU Server 4x400G',
    category: 'server',
    ports: [
      portGroup({
        id: 'fe',
        label: 'FE',
        formFactor: 'QSFP112',
        count: 4,
        speedGbps: 400,
        lanes: 4,
        breakoutModes: ['4x100G', '2x200G', '1x200G'],
      }),
    ],
    breakoutProfiles: [
      profile('default', 'Default', {}),
      profile('fe-4x100g', 'Frontend 4x100G', { fe: { mode: '4x100G', reach: 'DR4' } }),
      profile('fe-2x200g', 'Frontend 2x200G', { fe: { mode: '2x200G', reach: 'FR4' } }),
    ],
  });
  const swQsfp28 = device({
    id: 'sw-qsfp28',
    name: '32x100G QSFP28 Switch',
    category: 'switch',
    ports: [portGroup({ id: 'qsfp28', label: 'QSFP28', formFactor: 'QSFP28', count: 32, speedGbps: 100, lanes: 4 })],
  });
  const swQsfpdd = device({
    id: 'sw-qsfpdd',
    name: '32x400G QSFP-DD Switch',
    category: 'switch',
    ports: [portGroup({ id: 'qsfpdd', label: 'QSFP-DD', formFactor: 'QSFP-DD', count: 32, speedGbps: 400, lanes: 8 })],
    breakoutProfiles: [profile('d', '1x400G DR4', { qsfpdd: { mode: '1x400G', reach: 'DR4' } })],
  });
  const ocs = device({
    id: 'ocs-64',
    name: '64x64 OCS',
    category: 'ocs',
    ports: [portGroup({ id: 'lc', label: 'LC', formFactor: 'LC', count: 64, speedGbps: 0, lanes: 2 })],
  });
  const mpoHousing = device({
    id: 'fh-mpo8',
    name: 'MPO-8 Fiber Housing',
    category: 'patch-panel',
    ports: [
      portGroup({
        id: 'fc1',
        label: 'FC1',
        formFactor: 'MPO-8',
        count: 36,
        speedGbps: 0,
        lanes: 8,
        cableGender: 'female',
      }),
      portGroup({
        id: 'fc2',
        label: 'FC2',
        formFactor: 'MPO-8',
        count: 36,
        speedGbps: 0,
        lanes: 8,
        cableGender: 'female',
      }),
    ],
  });
  const dualMmc = device({
    id: 'fh-dual-mmc',
    name: 'Dual-MMC Housing',
    category: 'patch-panel',
    ports: [
      portGroup({
        id: 'fm1',
        label: 'FM1',
        formFactor: 'MMC-16',
        count: 10,
        speedGbps: 0,
        lanes: 16,
        cableGender: 'male',
        connectorsPerPort: 2,
        passThrough: { rearId: 'rm1', rearLabel: 'RM1', rearCableGender: 'female' },
      }),
      portGroup({
        id: 'fm2',
        label: 'FM2',
        formFactor: 'MMC-16',
        count: 10,
        speedGbps: 0,
        lanes: 16,
        cableGender: 'male',
        connectorsPerPort: 2,
        passThrough: { rearId: 'rm2', rearLabel: 'RM2', rearCableGender: 'female' },
      }),
    ],
  });
  const singleMmc = device({
    id: 'fh-single-mmc',
    name: 'Single-MMC Housing',
    category: 'patch-panel',
    ports: [
      portGroup({
        id: 'ft1',
        label: 'FT1',
        formFactor: 'MMC-16',
        count: 18,
        speedGbps: 0,
        lanes: 16,
        cableGender: 'female',
        passThrough: { rearId: 'rt1', rearLabel: 'RT1', rearCableGender: 'female' },
      }),
    ],
  });
  const mpo12Trunk8x = {
    ...BUILTIN_CATALOG.cableMedia.find((c) => c.id === 'mpo12-smf')!,
    id: 'mpo12-8x-trunk-smf',
    name: '8x MPO-12F to 8x MPO-12F SMF trunk (96F, Type B)',
    fiberCount: 96,
    ends: {
      a: { count: 8, connector: 'MPO-12' as const, gender: 'female' as const, polish: 'APC' as const },
      b: { count: 8, connector: 'MPO-12' as const, gender: 'female' as const, polish: 'APC' as const },
    },
  };
  const swOsfp4x200 = device({
    id: 'sw-osfp-4x200',
    name: '64x800G OSFP Switch (4x200G)',
    category: 'switch',
    ports: [
      portGroup({
        id: 'osfp',
        label: 'OSFP',
        formFactor: 'OSFP',
        heatSink: 'IHS',
        count: 64,
        speedGbps: 800,
        lanes: 8,
        breakoutModes: ['2x400G', '4x200G', '8x100G'],
      }),
    ],
    breakoutProfiles: [
      profile('default', 'Default', {}),
      profile('all-4x200g', 'All 4x200G', { osfp: { mode: '4x200G', reach: '2xDR4+' } }),
    ],
  });
  const swOsfp2x400 = device({
    id: 'sw-osfp-2x400',
    name: '64x800G OSFP Switch (2x400G)',
    category: 'switch',
    ports: [
      portGroup({
        id: 'osfp',
        label: 'OSFP',
        formFactor: 'OSFP',
        heatSink: 'IHS',
        count: 64,
        speedGbps: 800,
        lanes: 8,
        breakoutModes: ['2x400G', '4x200G', '8x100G'],
      }),
    ],
    breakoutProfiles: [
      profile('default', 'Default', {}),
      profile('all-2x400g', 'All 2x400G', { osfp: { mode: '2x400G', reach: '2xDR4+' } }),
    ],
  });
  return library({
    devices: [swOsfp, swOsfp4x200, swOsfp2x400, srvGpu, swQsfp28, swQsfpdd, ocs, mpoHousing, dualMmc, singleMmc],
    cableMedia: [mpo12Trunk8x],
  });
}

function assertExactByteParity(
  lib: ReturnType<typeof makeRichLib>,
  yamlSource: string,
  cablePnByLink?: ReadonlyMap<number, string>,
  targetChunkBytes = 4096,
): string {
  const v = parseVirtual(yamlSource);
  const hw = topoHardware(lib, v);
  const expected = connectionsToCsv(expandTopoConnections(lib, v, hw, topoDeviceIdMap(v)), cablePnByLink);
  const streamed = decodeStream(
    streamTopoConnectionsCsv(lib, v, { hardware: hw, cablePnByLink, targetChunkBytes }),
  );
  expect(streamed).toBe(expected);
  return streamed;
}

describe('topology connection expansion, Cable ID conservation, and CSV streaming', () => {
  const lib = makeRichLib();

  it('assigns globally unique physical Cable IDs with 1:1 BOM Qty conservation and disambiguates duplicate link names', () => {
    const complexTopo = parseVirtual(`device_set_groups:
  server:
    role: server
    count: 8
    partitions: [ { key: su, count: 2 } ]
    device_type: srv-gpu
    ports: { nic: { ports: "fe1{a-d}", optic: ${Q} }, par: { ports: "fe2{a-d}", optic: ${Q} } }
  t0:
    role: tor
    count: 8
    partitions: [ { key: su, count: 2 } ]
    device_type: sw-osfp
    ports: { down: { ports: "etp1{a-d}", optic: ${O} }, par: { ports: "etp2{a-d}", optic: ${O} } }
  lc_srv: { role: server, count: 2, device_type: srv-gpu, ports: { nic: { ports: "fe1{a-d}", optic: ${Q} } } }
  bo_tor: { role: tor, count: 4, device_type: sw-qsfp28, ports: { down: { ports: "etp{1-2}", optic: qsfp28-100g-dr } } }
  trunk_a: { role: tor, count: 1, device_type: sw-qsfpdd, ports: { up: { ports: "qsfpdd{1-12}", optic: qsfpdd-400g-dr4 } } }
  trunk_b: { role: spine, count: 1, device_type: sw-qsfpdd, ports: { down: { ports: "qsfpdd{1-12}", optic: qsfpdd-400g-dr4 } } }
  dr4_a: { role: tor, count: 1, device_type: sw-osfp, ports: { up: { ports: "etp{1-2}", optic: ${O} } } }
  dr4_b: { role: spine, count: 1, device_type: sw-osfp, ports: { down: { ports: "etp{1-2}", optic: ${O} } } }
  aec_sw: { role: spine, count: 2, device_type: sw-osfp, ports: { p1: etp1 } }
  untyped: { role: edge, count: 2, ports: { ext: p1 } }
topo:
  - { name: server-t0, from: { group: server, key: "\${su}", ports: nic }, to: { group: t0, key: "\${su}", ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo8-4x4-shuffle-smf }
  - { name: par-mpo, from: { group: server, ports: par, filters: { su: 1 } }, to: { group: t0, ports: par, filters: { su: 1 } }, pattern: { type: round-robin, per_pair: 4 }, cable: mpo8-smf }
  - { name: bo-lc, from: { group: lc_srv, ports: nic }, to: { group: bo_tor, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-4xlc-smf-breakout }
  - { name: trunk-link, from: { group: trunk_a, ports: up }, to: { group: trunk_b, ports: down }, pattern: { type: mesh, per_pair: 12 }, cable: mpo12-8x-trunk-smf }
  - { name: dual-dr4, from: { group: dr4_a, ports: up }, to: { group: dr4_b, ports: down }, pattern: { type: mesh, per_pair: 2 }, cable: mpo8-smf }
  - { name: aec-east, from: { group: aec_sw, ports: p1 }, to: { group: aec_sw, ports: p1 }, pattern: { type: mesh, per_pair: 1 }, cable: aec-800g }
  - { name: bad-cable, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: round-robin, per_pair: 1 }, cable: dac-800g }
  - { name: unconfigured-ext, from: { group: untyped, ports: ext }, to: { group: untyped, ports: ext }, pattern: { type: mesh, per_pair: 1 } }
`);
    const hw = topoHardware(lib, complexTopo);
    const bom = estimateTopoBom(lib, complexTopo, {}, hw);
    const conns = expandTopoConnections(lib, complexTopo, hw);
    const byLink = (name: string) => conns.filter((c) => c.linkName === name);

    expect(new Set(byLink('server-t0').slice(0, 16).map((c) => c.cableInstanceId))).toEqual(new Set(['server-t0-01']));
    expect(new Set(byLink('server-t0').slice(16, 32).map((c) => c.cableInstanceId))).toEqual(new Set(['server-t0-02']));
    expect(new Set(byLink('par-mpo').slice(0, 4).map((c) => c.cableInstanceId))).toEqual(new Set(['par-mpo-01']));
    expect(new Set(byLink('par-mpo').slice(12, 16).map((c) => c.cableInstanceId))).toEqual(new Set(['par-mpo-04']));
    expect(byLink('bo-lc').slice(0, 4).map((c) => c.cableInstanceId)).toEqual(['bo-lc-01', 'bo-lc-01', 'bo-lc-01', 'bo-lc-01']);
    expect(byLink('bo-lc').slice(4, 8).map((c) => c.cableInstanceId)).toEqual(['bo-lc-02', 'bo-lc-02', 'bo-lc-02', 'bo-lc-02']);
    expect(new Set(byLink('trunk-link').slice(0, 8).map((c) => c.cableInstanceId))).toEqual(new Set(['trunk-link-01']));
    expect(new Set(byLink('trunk-link').slice(8, 12).map((c) => c.cableInstanceId))).toEqual(new Set(['trunk-link-02']));
    expect(byLink('dual-dr4').map((c) => c.cableInstanceId)).toEqual([
      'dual-dr4-01; dual-dr4-02',
      'dual-dr4-03; dual-dr4-04',
    ]);
    expect(byLink('bad-cable').every((c) => c.cableInstanceId === '' && c.cableName === '')).toBe(true);
    expect(byLink('unconfigured-ext')[0].cableInstanceId).toBe('');

    const allDistinctIds = new Set<string>();
    for (const row of bom.cableBom) {
      const linkTokens = new Set<string>();
      for (const c of conns) {
        if (c.linkIndex !== row.linkIndex || !c.cableInstanceId) continue;
        for (const tok of c.cableInstanceId.split('; ')) {
          if (tok) {
            linkTokens.add(tok);
            allDistinctIds.add(tok);
          }
        }
      }
      expect(linkTokens.size, `Link "${row.link}" distinct Cable IDs must equal Link BOM qty`).toBe(row.qty);
    }
    expect(allDistinctIds.size).toBe(bom.cableBom.reduce((sum, r) => sum + r.qty, 0));

    const cablePnByLink = new Map(bom.cableBom.map((row) => [row.linkIndex, row.perCable !== undefined ? row.vendorModel : '']));
    const connCsv = connectionsToCsv(conns, cablePnByLink);
    expect(connCsv.split('\n')[0]).toContain(',Speed,Cable ID,Cable,Cable PN');
    expect(connCsv).toContain(',100G,server-t0-01,');
    expect(connCsv).toContain(',800G,dual-dr4-01; dual-dr4-02,');

    const dupLinksTopo = parseVirtual(`device_set_groups:
  a: { role: tor, count: 2, device_type: sw-osfp, ports: { p1: etp1, p2: etp2, p3: etp3 } }
  b: { role: spine, count: 2, device_type: sw-osfp, ports: { p1: etp1, p2: etp2, p3: etp3 } }
topo:
  - { name: dup,   from: { group: a, ports: p1 }, to: { group: b, ports: p1 }, pattern: { type: round-robin, per_pair: 1 }, cable: aec-800g }
  - { name: dup,   from: { group: a, ports: p2 }, to: { group: b, ports: p2 }, pattern: { type: round-robin, per_pair: 1 }, cable: aec-800g }
  - { name: dup-2, from: { group: a, ports: p3 }, to: { group: b, ports: p3 }, pattern: { type: round-robin, per_pair: 1 }, cable: aec-800g }
`);
    const dupIds = expandTopoConnections(lib, dupLinksTopo).map((c) => c.cableInstanceId);
    expect(dupIds).toEqual(['dup-01', 'dup-02', 'dup-3-01', 'dup-3-02', 'dup-2-01', 'dup-2-02']);
  });

  it('matches connectionsToCsv byte-for-byte across shuffles, breakouts, patches, perCable < 1, and trunk carry-over', () => {
    const opticsAndShufflesYaml = `schema: dc-lab/topology@1
name: shuffles-and-trunks
dc:
  id: dc7
device_set_groups:
  srv400:
    role: server
    count: 12
    device_type: srv-gpu
    id_format: "{dc.id}-pod{pod:2}-s{set.device.index:2}"
    partitions: [ { key: pod, count: 3 } ]
    ports:
      p4x4: { ports: "fe1{a-d}", optic: ${Q} }
      p2x2: { ports: "fe2{a-d}", optic: ${Q} }
  sw800:
    role: tor
    count: 12
    device_type: sw-osfp
    id_format: "{dc.id}-pod{pod:2}-pl{plane}-t0-{device.index:2}"
    partitions: [ { key: pod, count: 3 }, { key: plane, count: 4, per: pod } ]
    ports:
      d4x4: { ports: "osfp1{a-d}", optic: ${O} }
      d2x2: { ports: "osfp1{e-h}", optic: ${O} }
      up_brk: { ports: "osfp2{a-d}", optic: ${O} }
      up_patch: { ports: "osfp{3-5}{a-d}", optic: ${O} }
  leaf100:
    role: leaf
    count: 12
    device_type: sw-qsfp28
    partitions: [ { key: pod, count: 3 } ]
    ports: { lc100: { ports: "qsfp28{1-4}", optic: qsfp28-100g-fr1 } }
  spine800:
    role: spine
    count: 3
    device_type: sw-osfp
    partitions: [ { key: pod, count: 3 } ]
    ports: { down_patch: { ports: "osfp{1-12}{a-d}", optic: ${O} } }
topo:
  - { name: l-4x4, from: { group: srv400, key: "\${pod}", ports: p4x4 }, to: { group: sw800, key: "\${pod}", ports: d4x4 }, pattern: { type: mesh, per_pair: 1 }, cable: mpo8-4x4-shuffle-smf }
  - { name: l-4x2, from: { group: srv400, key: "\${pod}", filters: { "pod.index": "1-2" }, ports: p2x2 }, to: { group: sw800, key: "\${pod}", ports: d2x2 }, pattern: { type: mesh, per_pair: 1 }, cable: mpo8-4x2-shuffle-smf }
  - { name: l-brk, from: { group: sw800, key: "\${pod}", ports: up_brk }, to: { group: leaf100, key: "\${pod}", ports: lc100 }, pattern: { type: round-robin, per_pair: 4 }, cable: mpo12-4xlc-smf-breakout }
  - { name: "trunk, \\"carry\\"", from: { group: sw800, key: "\${pod}", filters: { plane: "1-3" }, ports: up_patch }, to: { group: spine800, key: "\${pod}", ports: down_patch }, pattern: { type: mesh, per_pair: 4 }, cable: trunk-4xmpo12-smf }
`;
    const pnMap = new Map<number, string>([
      [0, 'Acme SHF-4X4'],
      [1, 'Acme SHF-4X2'],
      [2, 'Acme BRK-4XLC'],
      [3, 'Acme "TRUNK",\n4XMPO12'],
    ]);
    assertExactByteParity(lib, opticsAndShufflesYaml, pnMap, 512);

    const subOneAnd2x2Yaml = `schema: dc-lab/topology@1
name: sub-one-and-2x2
device_set_groups:
  a800: { role: tor, count: 4, device_type: sw-osfp, partitions: [ { key: su, count: 2 } ], ports: { full: { ports: "osfp{1-2}", optic: ${O} } } }
  b800: { role: leaf, count: 4, device_type: sw-osfp, partitions: [ { key: su, count: 2 } ], ports: { full: { ports: "osfp{1-2}", optic: ${O} } } }
  s2x2: { role: server, count: 4, device_type: srv-gpu, partitions: [ { key: su, count: 2 } ], ports: { nic: { ports: "fe1{a-b}", optic: ${Q} } } }
  t2x2: { role: tor, count: 4, device_type: sw-osfp, partitions: [ { key: su, count: 2 } ], ports: { down: { ports: "osfp1{a-b}", optic: ${O} } } }
topo:
  - { name: "dual, \\"mpo\\"", from: { group: a800, key: "\${su}", ports: full }, to: { group: b800, key: "\${su}", ports: full }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-smf }
  - { name: shuf-2x2, from: { group: s2x2, key: "\${su}", ports: nic }, to: { group: t2x2, key: "\${su}", ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo8-2x2-shuffle-smf }
`;
    const subOneCsv = assertExactByteParity(lib, subOneAnd2x2Yaml, new Map([[0, 'Acme MPO12']]), 256);
    expect(subOneCsv).toContain('"dual, ""mpo""-01; dual, ""mpo""-02"');
  });

  it('matches connectionsToCsv byte-for-byte across map fan-in/fan-out, uneven sizes, intra-group links, OCS, and incompatible cables', () => {
    const complexYaml = `schema: dc-lab/topology@1
name: map-uneven-intra-ocs
dc:
  id: lab1
device_set_groups:
  uneven_srv:
    role: server
    count: 7
    id_format: "{dc.id}-{topology.id}-{group.id}-{group.role}-z{zone}-i{zone.index:2}-s{set.index}-d{set.device.index}"
    partitions: [ { key: zone, sizes: { alpha: 4, beta: 3 } } ]
    ports: { p: { ports: "eth{1-6}" } }
  agg:
    role: leaf
    count: 3
    partitions: [ { key: pod, count: 3 } ]
    ports: { down: { ports: "eth{1-10}" }, ring: { ports: "eth{11-16}" } }
  ocs: { role: ocs, count: 2, device_type: ocs-64, ports: { west: { ports: "lc{1-8}" } } }
  tor_opt:
    role: tor
    count: 4
    device_type: sw-osfp
    partitions: [ { key: pod, count: 2 } ]
    ports: { up: { ports: "osfp{1-4}", optic: osfp-800g-dr8-ihs }, bad: { ports: "osfp{5-6}", optic: ${O} } }
topo:
  - name: map-fan
    from: { group: uneven_srv, key: "\${zone}", ports: p }
    to:   { group: agg, key: "\${pod}", ports: down }
    map:
      - { from: [alpha, beta], to: "1" }
      - { from: [beta], to: "2" }
    pattern: { type: round-robin, per_pair: 1 }
  - { name: intra-mesh, from: { group: tor_opt, key: "\${pod}", ports: up }, to: { group: tor_opt, key: "\${pod}", ports: up }, pattern: { type: mesh, per_pair: 1 }, cable: mpo16-smf }
  - { name: intra-rr, from: { group: agg, ports: ring }, to: { group: agg, ports: ring }, pattern: { type: round-robin, per_pair: 1 } }
  - { name: ocs-link, from: { group: tor_opt, ports: bad }, to: { group: ocs, ports: west }, pattern: { type: round-robin, per_pair: 1 }, cable: lc-smf }
`;
    assertExactByteParity(lib, complexYaml, new Map([[1, 'Acme MPO16'], [3, 'Acme LC']]), 384);
  });

  it('preserves parity between connectionsToCsvChunks and connectionsToCsv and guards single-string overflow', () => {
    const sample = parseVirtual(`schema: dc-lab/topology@1
name: mini
device_set_groups:
  a: { role: tor, count: 2, device_type: sw-osfp, ports: { p: { ports: "osfp{1-3}", optic: osfp-800g-dr8-ihs } } }
  b: { role: leaf, count: 2, device_type: sw-osfp, ports: { p: { ports: "osfp{1-3}", optic: osfp-800g-dr8-ihs } } }
topo:
  - { name: "tier, \\"a\\"", from: { group: a, ports: p }, to: { group: b, ports: p }, pattern: { type: one-to-one, per_pair: 3 }, cable: mpo16-smf }
`);
    const rows = expandTopoConnections(lib, sample);
    expect(rows).toHaveLength(12);
    const pnMap = new Map([[0, 'Acme "MPO16",\n5M']]);
    const chunks = connectionsToCsvChunks(rows, pnMap, 2);
    expect(chunks).toHaveLength(7);
    expect(chunks.join('')).toBe(connectionsToCsv(rows, pnMap));

    expect(() => connectionsToCsv(rows, pnMap, 100)).toThrow(RangeError);
    expect(() => connectionsToCsv(rows, pnMap, 100)).toThrow(/streamTopoConnectionsCsv/);
  });

  it('aligns expanded connections with keyed<->unkeyed round-robin, uneven sizes, and mapped fan-in', () => {
    const vSample = parseVirtual(SAMPLE_TOPOLOGY);
    const rows = expandTopoConnections(lib, vSample).filter((r) => r.linkName === 't1-t2');
    expect(rows).toHaveLength(32);
    const perT2: Record<string, number> = {};
    for (const r of rows) {
      expect(r.fromPoolPort).not.toBe('');
      expect(r.toPoolPort).not.toBe('');
      perT2[r.toDeviceId] = (perT2[r.toDeviceId] ?? 0) + 1;
    }
    expect(perT2).toEqual({ 't2-1': 6, 't2-2': 6, 't2-3': 6, 't2-5': 6, 't2-6': 4, 't2-7': 4 });

    const rrOut = parseVirtual(`device_set_groups:
  spine: { role: spine, count: 3, ports: { down: p{1-4} } }
  leaf: { role: leaf, count: 8, partitions: [ { key: pod, count: 4 } ], ports: { up: q{1-2} } }
topo:
  - { name: s-l, from: { group: spine, ports: down }, to: { group: leaf, key: "\${pod}", ports: up }, pattern: { type: round-robin, per_pair: 1 } }
`);
    expect(rrOut.links[0]).toMatchObject({ links: 12, pairs: 4, fromPorts: 4, toPorts: 2 });
    expect(expandTopoConnections(lib, rrOut).every((r) => r.fromPoolPort !== '' && r.toPoolPort !== '')).toBe(true);

    const unevenToGlobal = parseVirtual(`device_set_groups:
  leaf: { role: leaf, count: 8, partitions: [ { key: pod, sizes: { "1": 6, "2": 2 } } ], ports: { up: p{1-4} } }
  spine: { role: spine, count: 4, ports: { down: q{1-8} } }
topo:
  - { name: u-g, from: { group: leaf, key: "\${pod}", ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(unevenToGlobal.links[0]).toMatchObject({ links: 32, fromPorts: 4, toPorts: 8 });
    expect(expandTopoConnections(lib, unevenToGlobal)).toHaveLength(32);

    const mappedFanIn = parseVirtual(`device_set_groups:
  src: { role: tor, count: 6, partitions: [ { key: plane, count: 2 } ], ports: { up: u1 } }
  dst: { role: leaf, count: 4, partitions: [ { key: plane, count: 1 } ], ports: { down: d{1-2} } }
topo:
  - name: fanin-rr
    from: { group: src, key: "\${plane}", ports: up }
    to:   { group: dst, key: "\${plane}", ports: down }
    map: [ { from: ["1", "2"], to: "1" } ]
    pattern: { type: round-robin, per_pair: 1 }
`);
    expect(mappedFanIn.links[0]).toMatchObject({ links: 6, pairs: 2, fanIn: 2, fromPorts: 1, toPorts: 2 });
    expect(expandTopoConnections(lib, mappedFanIn).map((r) => r.toDeviceId)).toEqual([
      'dst-1',
      'dst-2',
      'dst-3',
      'dst-4',
      'dst-1',
      'dst-2',
    ]);

    const keyedToGlobal = parseVirtual(`device_set_groups:
  leaf: { role: leaf, count: 16, device_type: sw-osfp, partitions: [ { key: pod, count: 4 } ], ports: { up: { ports: etp{1-4}, optic: ${O} } } }
  spine: { role: spine, count: 4, device_type: sw-osfp, ports: { down: { ports: etp{1-16}, optic: ${O} } } }
topo:
  - { name: leaf-spine, from: { group: leaf, key: "\${pod}", ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-smf }
`);
    expect(expandTopoConnections(lib, keyedToGlobal)).toHaveLength(64);
    const globalToKeyed = parseVirtual(`device_set_groups:
  leaf: { role: leaf, count: 16, device_type: sw-osfp, partitions: [ { key: pod, count: 4 } ], ports: { up: { ports: etp{1-4}, optic: ${O} } } }
  spine: { role: spine, count: 4, device_type: sw-osfp, ports: { down: { ports: etp{1-16}, optic: ${O} } } }
topo:
  - { name: spine-leaf, from: { group: spine, ports: down }, to: { group: leaf, key: "\${pod}", ports: up }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-smf }
`);
    expect(expandTopoConnections(lib, globalToKeyed)).toHaveLength(64);
  });

  it('maps digit-ending port groups, multi-connector sub-ports, and rejected shuffles accurately in Connections CSV', () => {
    const makeFh = (expr: string) => `device_set_groups:
  t0: { role: tor, count: 1, device_type: sw-osfp, ports: { up: { ports: "osfp{1-8}", optic: ${O} } } }
  pp: { role: patch, count: 1, device_type: fh-mpo8, ports: { front: ${expr} } }
topo:
  - { name: t0-pp, from: { group: t0, ports: up }, to: { group: pp, ports: front }, pattern: { type: mesh, per_pair: 8 } }
`;
    const bareConns = expandTopoConnections(lib, parseVirtual(makeFh('fc2{1-8}')));
    const delimConns = expandTopoConnections(lib, parseVirtual(makeFh('fc2/{1-8}')));
    expect(bareConns.map((c) => [c.toPoolPort, c.toDevicePort])).toEqual([
      ['fc21', 'fc2/1'],
      ['fc22', 'fc2/2'],
      ['fc23', 'fc2/3'],
      ['fc24', 'fc2/4'],
      ['fc25', 'fc2/5'],
      ['fc26', 'fc2/6'],
      ['fc27', 'fc2/7'],
      ['fc28', 'fc2/8'],
    ]);
    expect(delimConns.map((c) => c.toDevicePort)).toEqual(bareConns.map((c) => c.toDevicePort));
    const bareCsv = connectionsToCsv(bareConns);
    expect(bareCsv).toContain(',fc21,fc2/1,');
    expect(bareCsv).not.toContain(',fc1/21,');

    const basicHousingYaml = `device_set_groups:
  leaf: { role: leaf, count: 1, device_type: sw-osfp, ports: { down: { ports: p{1-2}, optic: osfp-800g-dr4-ihs } } }
  fh1: { role: patch-panel, count: 1, device_type: fh-dual-mmc, ports: { front: [fm1_1, fm1_1], rear: rm1_{1-9}, rear2: rm2_1 } }
  fh2: { role: patch-panel, count: 1, device_type: fh-dual-mmc, ports: { rear: rm1_{1-9}, rear2: rm2_1 } }
topo:
  - { name: leaf-to-fh, from: { group: leaf, ports: down }, to: { group: fh1, ports: front }, pattern: { type: round-robin, per_pair: 2 }, cable: mmc16-2xmpo8-y-smf }
  - { name: fh-trunk-9x, from: { group: fh1, ports: rear }, to: { group: fh2, ports: rear }, pattern: { type: mesh, per_pair: 9 }, cable: mmc16-144f-trunk-smf }
  - { name: fh-patch-1, from: { group: fh1, ports: rear2 }, to: { group: fh2, ports: rear2 }, pattern: { type: mesh, per_pair: 1 }, cable: mmc-smf }
`;
    const basicHousingConns = expandTopoConnections(lib, parseVirtual(basicHousingYaml));
    expect(basicHousingConns.map((c) => c.cableInstanceId)).toEqual([
      'leaf-to-fh-01',
      'leaf-to-fh-01',
      ...Array<string>(9).fill('fh-trunk-9x-01'),
      'fh-patch-1-01',
    ]);
    assertExactByteParity(lib, basicHousingYaml);

    const indexedYaml = `device_set_groups:
  leaf: { role: leaf, count: 1, device_type: sw-osfp, ports: { down: { ports: p{1-4}, optic: osfp-800g-dr4-ihs } } }
  fh_dual: { role: patch-panel, count: 1, device_type: fh-dual-mmc, ports: { front: [fm1_1a, fm1_1a, fm1_1b, fm1_1b], rear: rm1_{1-9}{a,b} } }
  fh_single: { role: patch-panel, count: 1, device_type: fh-single-mmc, ports: { rear: rt1_{1-18} } }
topo:
  - { name: leaf-fh-y, from: { group: leaf, ports: down }, to: { group: fh_dual, ports: front }, pattern: { type: round-robin, per_pair: 4 }, cable: mmc16-2xmpo8-y-smf }
  - { name: dual-to-single-288f, from: { group: fh_dual, ports: rear }, to: { group: fh_single, ports: rear }, pattern: { type: mesh, per_pair: 18 }, cable: mmc16-288f-trunk-smf }
`;
    const vIdx = parseVirtual(indexedYaml);
    const hwIdx = topoHardware(lib, vIdx);
    const idxConns = expandTopoConnections(lib, vIdx, hwIdx);
    expect(idxConns.slice(0, 4).map((c) => [c.toDevicePort, c.cableInstanceId])).toEqual([
      ['fm1/1.1', 'leaf-fh-y-01'],
      ['fm1/1.1', 'leaf-fh-y-01'],
      ['fm1/1.2', 'leaf-fh-y-02'],
      ['fm1/1.2', 'leaf-fh-y-02'],
    ]);
    expect(idxConns[4]).toMatchObject({ fromDevicePort: 'rm1/1.1', toDevicePort: 'rt1/1', cableInstanceId: 'dual-to-single-288f-01' });
    expect(idxConns[21]).toMatchObject({ fromDevicePort: 'rm1/9.2', toDevicePort: 'rt1/18', cableInstanceId: 'dual-to-single-288f-01' });
    assertExactByteParity(lib, indexedYaml);

    const shufBadYaml = `device_set_groups:
  t0:
    role: tor
    count: 4
    device_type: sw-osfp-4x200
    ports:
      up:
        ports: osfp1{a-d}
        optic: ${O}
  t1:
    role: leaf
    count: 4
    device_type: sw-osfp-4x200
    ports:
      down:
        ports: osfp1{a-d}
        optic: ${O}
topo:
  - name: t0-t1
    from: { group: t0, ports: up }
    to: { group: t1, ports: down }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo8-4x4-shuffle-smf
`;
    const badCsv = assertExactByteParity(lib, shufBadYaml, new Map([[0, '']]));
    for (const row of badCsv.trim().split(/\r?\n/).slice(1)) {
      expect(row.endsWith(',200G,,,')).toBe(true);
    }

    const shufGoodYaml = setLinkField(shufBadYaml, 0, ['cable'], 'mpo8-2x2-shuffle-smf');
    const goodCsv = assertExactByteParity(
      lib,
      shufGoodYaml,
      new Map([[0, 'Generic 2x MPO-8F to 2x MPO-8F SMF shuffle (16F, Type B)']]),
    );
    expect(goodCsv).toContain(',200G,t0-t1-01,"2x MPO-8F to 2x MPO-8F SMF shuffle (16F, Type B)"');
    expect(goodCsv).toContain(',200G,t0-t1-04,"2x MPO-8F to 2x MPO-8F SMF shuffle (16F, Type B)"');
    expect(goodCsv).not.toContain('t0-t1-05');

    const shuf2x400Yaml = `device_set_groups:
  t0:
    role: tor
    count: 4
    device_type: sw-osfp-2x400
    ports:
      up:
        ports: osfp{1-2}{a,b}
        optic: ${O}
  t1:
    role: leaf
    count: 4
    device_type: sw-osfp-2x400
    ports:
      down:
        ports: osfp{1-2}{a,b}
        optic: ${O}
topo:
  - name: t0-t1
    from: { group: t0, ports: up }
    to: { group: t1, ports: down }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo8-4x4-shuffle-smf
`;
    const bad400Csv = assertExactByteParity(lib, shuf2x400Yaml, new Map([[0, '']]));
    for (const row of bad400Csv.trim().split(/\r?\n/).slice(1)) {
      expect(row.endsWith(',400G,,,')).toBe(true);
    }
    const patch400Csv = assertExactByteParity(
      lib,
      setLinkField(shuf2x400Yaml, 0, ['cable'], 'mpo8-smf'),
      new Map([[0, 'Generic MPO-8F to MPO-8F SMF patch (8F, Type B)']]),
    );
    expect(patch400Csv).toContain(',400G,t0-t1-01,"MPO-8F to MPO-8F SMF patch (8F, Type B)"');
    expect(patch400Csv).toContain(',400G,t0-t1-16,"MPO-8F to MPO-8F SMF patch (8F, Type B)"');

    const v4x4Bad = parseVirtual(`device_set_groups:
  server: { role: server, count: 4, device_type: srv-gpu, ports: { nic: { ports: "fe1{a-d}", optic: ${Q} } } }
  t0: { role: tor, count: 4, device_type: sw-osfp, ports: { down: { ports: "etp1{a-d}", optic: ${O} } } }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo8-smf }
`);
    const bad4x4Rows = expandTopoConnections(lib, v4x4Bad);
    expect(bad4x4Rows).toHaveLength(16);
    expect(bad4x4Rows.every((r) => r.cableId === '' && r.cableName === '')).toBe(true);
    const bad4x4Lines = connectionsToCsv(bad4x4Rows, new Map([[0, 'Generic']])).split('\n').slice(1);
    expect(bad4x4Lines.every((line) => line.endsWith(',,'))).toBe(true);
  });
});

function makeSwitchLib() {
  const swQsfpdd = device({
    id: 'sw-32x400g',
    name: '32x400G QSFP-DD Switch',
    category: 'switch',
    height: { units: 1 },
    ports: [portGroup({ id: 'qsfpdd', formFactor: 'QSFP-DD', count: 32, speedGbps: 400, lanes: 8 })],
  });
  const swOsfp = device({
    id: 'sw-64x800g',
    name: '64x800G OSFP Switch',
    category: 'switch',
    height: { units: 2 },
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
    ],
  });
  return { swQsfpdd, swOsfp, lib: library({ devices: [swQsfpdd, swOsfp] }) };
}

describe('expandTopoConnections and streamTopoConnectionsCsv with shared-cage optics', () => {
  it('propagates inherited shared-cage optics and cables identically across expand and streamed CSV', () => {
    const { swQsfpdd, swOsfp, lib } = makeSwitchLib();
    const yaml = `schema: dc-lab/topology@1
name: shared-conns
device_set_groups:
  server: { role: server, count: 8, device_type: ${swQsfpdd.id}, ports: { nic: { ports: p1, optic: qsfpdd-400g-dr4 } } }
  t0:
    role: tor
    count: 2
    device_type: ${swOsfp.id}
    ports:
      down: etp{1-4}a
      up: { ports: "etp{1-4}b", optic: osfp-800g-2xdr4-ihs }
  spine: { role: spine, count: 1, device_type: ${swQsfpdd.id}, ports: { down: { ports: "p{1-8}", optic: qsfpdd-400g-dr4 } } }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: round-robin, per_pair: 1 }, cable: mpo12-smf }
  - { name: t0-spine, from: { group: t0, ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 4 }, cable: mpo12-smf }
`;
    const v = parseVirtual(yaml);
    const hw = topoHardware(lib, v);
    const bom = estimateTopoBom(lib, v, {}, hw);
    const cablePnByLink = new Map(
      bom.cableBom.map((row) => [row.linkIndex, row.perCable !== undefined ? row.vendorModel : '']),
    );
    const conns = expandTopoConnections(lib, v, hw);
    expect(conns).toHaveLength(16);
    expect(
      conns.slice(0, 8).every(
        (c) =>
          c.toOpticId === 'osfp-800g-2xdr4-ihs' &&
          c.toOpticName === '800G OSFP 2xDR4+ IHS' &&
          c.cableId === 'mpo12-smf' &&
          c.cableInstanceId.startsWith('server-t0-'),
      ),
    ).toBe(true);
    expect(
      decodeStream(streamTopoConnectionsCsv(lib, v, { hardware: hw, cablePnByLink, targetChunkBytes: 256 })),
    ).toBe(connectionsToCsv(conns, cablePnByLink));
  });

  it('omits conflicting shared-cage optics and incompatible cables in expanded rows and streamed CSV', () => {
    const { swQsfpdd, swOsfp, lib } = makeSwitchLib();
    const yaml = `schema: dc-lab/topology@1
name: conflict-conns
device_set_groups:
  server: { role: server, count: 8, device_type: ${swQsfpdd.id}, ports: { nic: { ports: qsfpdd1, optic: qsfpdd-400g-dr4 } } }
  t0:
    role: tor
    count: 2
    device_type: ${swOsfp.id}
    ports:
      down: { ports: "osfp{1-4}a", optic: osfp-800g-2xdr4-ihs }
      up:   { ports: "osfp{1-4}b", optic: osfp-800g-2xfr4-ihs }
  spine: { role: spine, count: 1, device_type: ${swQsfpdd.id}, ports: { down: { ports: "qsfpdd{1-8}", optic: qsfpdd-400g-fr4 } } }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: round-robin, per_pair: 1 }, cable: mpo12-smf }
  - { name: t0-spine, from: { group: t0, ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 4 }, cable: lc-smf }
`;
    const v = parseVirtual(yaml);
    const hw = topoHardware(lib, v);
    const bom = estimateTopoBom(lib, v, {}, hw);
    const cablePnByLink = new Map(
      bom.cableBom.map((row) => [row.linkIndex, row.perCable !== undefined ? row.vendorModel : '']),
    );
    const conns = expandTopoConnections(lib, v, hw);
    expect(conns).toHaveLength(16);
    expect(conns.slice(0, 8).every((c) => c.toOpticId === 'osfp-800g-2xdr4-ihs' && c.cableId === 'mpo12-smf')).toBe(true);
    expect(
      conns.slice(8).every(
        (c) =>
          c.fromDevicePort.startsWith('osfp/') &&
          c.fromOpticId === '' &&
          c.fromOpticName === '' &&
          c.toOpticId === 'qsfpdd-400g-fr4' &&
          c.speedGbps === 400 &&
          c.cableInstanceId === '' &&
          c.cableId === '' &&
          c.cableName === '',
      ),
    ).toBe(true);
    expect(
      decodeStream(streamTopoConnectionsCsv(lib, v, { hardware: hw, cablePnByLink, targetChunkBytes: 256 })),
    ).toBe(connectionsToCsv(conns, cablePnByLink));
  });
});
