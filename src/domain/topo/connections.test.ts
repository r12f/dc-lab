import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { device, library, portGroup } from '../../test/builders';
import { decodeStream } from '../../test/stream';
import type { BreakoutProfile, PortSetting } from '../device/types';
import { estimateTopoBom } from './bom';
import {
  connectionsToCsv,
  connectionsToCsvChunks,
  expandTopoConnections,
  streamTopoConnectionsCsv,
} from './connections';
import { topoDeviceIdMap } from './devices';
import { setLinkField } from './edit';
import { topoHardware } from './hardware';
import { SAMPLE_TOPOLOGY } from './sample';
import { parseVirtual } from './virtual';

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
