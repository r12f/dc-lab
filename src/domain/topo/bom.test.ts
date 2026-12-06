import { describe, expect, it } from 'vitest';
import { device, library, portGroup } from '../../test/builders';
import { decodeStream } from '../../test/stream';
import { DEVICE_TEMPLATES } from '../device/templates';
import { newOptic } from '../optics/factory';
import { cableBomToCsv, estimateTopoBom, unifiedTopoBomToCsv } from './bom';
import { connectionsToCsv, expandTopoConnections, streamTopoConnectionsCsv } from './connections';
import { setGroupField } from './edit';
import { hardwareProblems, topoHardware } from './hardware';
import { parseVirtual } from './virtual';

function makeSwitch800(id: string, count: number, name: string, typicalW = 1600) {
  return device({
    id,
    name,
    category: 'switch',
    power: { typicalW, maxW: Math.max(typicalW, 2800) },
    ports: [
      portGroup({
        id: 'osfp',
        formFactor: 'OSFP',
        heatSink: 'IHS',
        count,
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
}

function makeSwitch400(id = 'sw-32x400g', name = '32x400G QSFP-DD Switch') {
  return device({
    id,
    name,
    category: 'switch',
    power: { typicalW: 0, maxW: 0 },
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
}

describe('topology BOM estimation and CSV export', () => {
  it('excludes incompatible and out-of-range pool optics and cables from Group breakdown, Device BOM, Link BOM, and CSVs', () => {
    const sw64 = makeSwitch800('sw-64x800g', 64, '64x800G OSFP Switch', 1600);
    const sw32Osfp = makeSwitch800('sw-32x800g', 32, '32x800G OSFP Switch', 750);
    const sw32Qsfpdd = makeSwitch400();
    const pdu = device({ id: 'pdu-3ph', name: '0U 3-Phase PDU', category: 'pdu' });
    const cpo = DEVICE_TEMPLATES.find((t) => t.id === 'switch-cpo')!.build('acme-cpo-64');
    cpo.ports[0]!.count = 64;
    cpo.ports[0]!.cableGender = 'male';
    cpo.breakoutProfiles = [
      {
        id: 'default',
        name: 'Default',
        groupDefaults: {
          data: { mode: '2x400G', reach: '2xDR4' },
          els: { opticId: 'elsfp-laser' },
        },
        overrides: {},
      },
    ];
    const customOptic = {
      ...newOptic('new-optic', 'module'),
      name: 'Acme 800G OSFP DR8',
      formFactor: 'OSFP',
      heatSink: 'IHS' as const,
      speedGbps: 800,
      reach: 'DR8',
      fiberConnector: 'MPO-16',
      powerW: 16,
    };

    const lib = library({
      devices: [sw64, sw32Osfp, sw32Qsfpdd, pdu, cpo],
      optics: [customOptic],
    });

    const initialYaml = `schema: dc-lab/topology@1
name: pod-fabric
device_set_groups:
  t0:
    role: tor
    count: 2
    device_type: sw-64x800g
    ports:
      up: { ports: osfp{1-64}, optic: new-optic }
  leaf:
    role: leaf
    count: 4
    device_type: sw-64x800g
    ports:
      down: { ports: osfp{1-32}, optic: new-optic }
      up: { ports: osfp{33-64}, optic: new-optic }
  spine:
    role: spine
    count: 2
    device_type: sw-64x800g
    ports:
      down: { ports: osfp{1-64}, optic: new-optic }
topo:
  - { name: t0-leaf, from: { group: t0, ports: up }, to: { group: leaf, ports: down }, pattern: { type: mesh, per_pair: 16 }, cable: mpo16-smf }
  - { name: leaf-spine, from: { group: leaf, ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 16 }, cable: mpo16-smf }
`;
    const v0 = parseVirtual(initialYaml);
    const hw0 = topoHardware(lib, v0);
    expect(hardwareProblems(lib, v0, hw0)).toEqual([]);
    const bom0 = estimateTopoBom(lib, v0, {}, hw0);
    expect(bom0.lines.find((l) => l.key === 'optic:new-optic')?.qty).toBe(512);
    expect(bom0.cableBom.map((r) => r.qty)).toEqual([128, 128]);

    const downsized = parseVirtual(setGroupField(initialYaml, 'leaf', ['device_type'], 'sw-32x400g'));
    const hw1 = topoHardware(lib, downsized);
    const bom1 = estimateTopoBom(lib, downsized, {}, hw1);
    const leafEst = bom1.groups.find((g) => g.group.name === 'leaf')!;
    expect(leafEst.pools).toEqual([
      { pool: 'down', ports: 32, cages: 32, exact: true, optics: [] },
      { pool: 'up', ports: 32, cages: 0, exact: true, optics: [] },
    ]);
    expect(bom1.cables).toEqual([]);
    expect(
      bom1.cableBom.map((r) => ({
        link: r.link,
        cableId: r.cableId,
        perCable: r.perCable,
        qty: r.qty,
        derivation: r.derivation,
        totalW: r.totalW,
      })),
    ).toEqual([
      { link: 't0-leaf', cableId: 'mpo16-smf', perCable: undefined, qty: 0, derivation: '', totalW: 0 },
      { link: 'leaf-spine', cableId: 'mpo16-smf', perCable: undefined, qty: 0, derivation: '', totalW: 0 },
    ]);
    expect(bom1.lines.find((l) => l.key === 'optic:new-optic')).toMatchObject({
      qty: 256,
      unitW: 16,
      notes: ['t0 up 2 × 64 + spine down 2 × 64'],
    });
    expect(unifiedTopoBomToCsv(lib, bom1).split('\n')).toEqual([
      'Item,Category,Vendor / Model (PN),Qty,Derivation,Power/pcs,Total W',
      '64x800G OSFP Switch,Switch,Generic 64x800G OSFP Switch,4,t0 2 + spine 2,1600,6400',
      '32x400G QSFP-DD Switch,Switch,Generic 32x400G QSFP-DD Switch,4,leaf 4,0,0',
      'Acme 800G OSFP DR8,Optic,Generic Acme 800G OSFP DR8,256,t0 up 2 × 64 + spine down 2 × 64,16,4096',
    ]);

    const cablePnByLink = new Map(
      bom1.cableBom.map((row) => [row.linkIndex, row.perCable !== undefined ? row.vendorModel : '']),
    );
    const expanded = expandTopoConnections(lib, downsized, hw1);
    expect(expanded).toHaveLength(256);
    const expectedConnCsv = connectionsToCsv(expanded, cablePnByLink);
    expect(
      decodeStream(streamTopoConnectionsCsv(lib, downsized, { hardware: hw1, cablePnByLink, targetChunkBytes: 512 })),
    ).toBe(expectedConnCsv);
    const connLines = expectedConnCsv.split('\n');
    expect(connLines[1]).toBe(
      '1,t0-leaf,t0-1,t0,tor,up,osfp1,osfp/1,1x800G,Acme 800G OSFP DR8,leaf-1,leaf,leaf,down,osfp1,,,,,,,',
    );
    expect(connLines[129]).toBe(
      '129,leaf-spine,leaf-1,leaf,leaf,up,osfp33,,,,spine-1,spine,spine,down,osfp1,osfp/1,1x800G,Acme 800G OSFP DR8,,,,',
    );

    const vFf = parseVirtual(`device_set_groups:
  t0:   { role: tor,  count: 2, device_type: sw-32x400g, ports: { up:   { ports: "qsfpdd{1-4}", optic: qsfpdd-400g-dr4 } } }
  leaf: { role: leaf, count: 2, device_type: sw-32x400g, ports: { down: { ports: "qsfpdd{1-4}", optic: osfp-400g-dr4 } } }
topo:
  - { name: t0-leaf, from: { group: t0, ports: up }, to: { group: leaf, ports: down }, pattern: { type: mesh, per_pair: 2 }, cable: mpo12-smf }
`);
    const hwFf = topoHardware(lib, vFf);
    const bomFf = estimateTopoBom(lib, vFf, {}, hwFf);
    expect(bomFf.groups[1]!.pools[0]).toMatchObject({ cages: 4, optics: [] });
    expect(bomFf.lines.find((l) => l.key === 'optic:osfp-400g-dr4')).toBeUndefined();
    expect(bomFf.lines.find((l) => l.key === 'optic:qsfpdd-400g-dr4')?.qty).toBe(8);
    expect(bomFf.cableBom[0]).toMatchObject({ cableId: 'mpo12-smf', qty: 0 });
    expect(bomFf.cableBom[0]!.perCable).toBeUndefined();
    const ffRows = expandTopoConnections(lib, vFf, hwFf);
    expect(ffRows.every((r) => r.toOpticId === '' && r.toOpticName === '' && r.cableId === '' && r.speedGbps === 400)).toBe(true);

    const vCpo = parseVirtual(`device_set_groups:
  t0:   { role: tor,  count: 1, device_type: sw-64x800g,  ports: { up:   { ports: "osfp{1-4}{a,b}", optic: osfp-800g-2xdr4-ihs } } }
  leaf: { role: leaf, count: 2, device_type: acme-cpo-64, ports: { down: { ports: "p{1-2}{a,b}",    optic: osfp-800g-2xdr4-ihs } } }
topo:
  - { name: t0-leaf, from: { group: t0, ports: up }, to: { group: leaf, ports: down }, pattern: { type: mesh, per_pair: 4 }, cable: mmc16-2xmpo8-y-smf }
`);
    const bomCpo = estimateTopoBom(lib, vCpo, {});
    expect(bomCpo.lines.find((l) => l.key === 'optic:osfp-800g-2xdr4-ihs')?.qty).toBe(4);
    expect(bomCpo.lines.find((l) => l.key === 'optic:elsfp-laser')?.qty).toBeGreaterThan(0);
    expect(bomCpo.cableBom[0]!.qty).toBe(0);

    const vHalf = parseVirtual(`device_set_groups:
  t0:    { role: tor,   count: 2, device_type: sw-64x800g, ports: { up:   { ports: "osfp{1-64}", optic: osfp-800g-dr8-ihs } } }
  leaf:  { role: leaf,  count: 4, device_type: sw-32x800g, ports: { down: { ports: "osfp{1-32}", optic: osfp-800g-dr8-ihs }, up: { ports: "osfp{33-64}", optic: osfp-800g-dr8-ihs } } }
  spine: { role: spine, count: 2, device_type: sw-64x800g, ports: { down: { ports: "osfp{1-64}", optic: osfp-800g-dr8-ihs } } }
topo:
  - { name: t0-leaf,    from: { group: t0,   ports: up }, to: { group: leaf,  ports: down }, pattern: { type: mesh, per_pair: 16 }, cable: mpo16-smf }
  - { name: leaf-spine, from: { group: leaf, ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 16 }, cable: mpo16-smf }
`);
    const bomHalf = estimateTopoBom(lib, vHalf, {});
    expect(bomHalf.groups.find((g) => g.group.name === 'leaf')!.pools).toEqual([
      {
        pool: 'down',
        ports: 32,
        cages: 32,
        exact: true,
        optics: [{ opticId: 'osfp-800g-dr8-ihs', perDevice: 32, total: 128 }],
      },
      { pool: 'up', ports: 32, cages: 0, exact: true, optics: [] },
    ]);
    expect(bomHalf.cableBom.map((r) => r.qty)).toEqual([0, 0]);

    const vMisc = parseVirtual(`device_set_groups:
  rhs_sw:  { role: leaf,  count: 2, device_type: sw-64x800g, ports: { p: { ports: "osfp{1-4}", optic: osfp-800g-2xdr4 } } }
  slow_sw: { role: spine, count: 2, device_type: sw-64x800g, ports: { p: { ports: "osfp{1-4}", optic: osfp-400g-dr4 } } }
  pdu_grp: { role: tor,   count: 2, device_type: pdu-3ph,    ports: { p: { ports: "etp{1-4}",  optic: osfp-800g-2xdr4-ihs } } }
topo:
  - { name: l1, from: { group: rhs_sw,  ports: p }, to: { group: slow_sw, ports: p }, pattern: { type: mesh, per_pair: 2 }, cable: mpo12-smf }
  - { name: l2, from: { group: pdu_grp, ports: p }, to: { group: rhs_sw,  ports: p }, pattern: { type: mesh, per_pair: 2 }, cable: mpo12-smf }
`);
    const bomMisc = estimateTopoBom(lib, vMisc, {});
    expect(bomMisc.lines.filter((l) => l.kind === 'optic')).toEqual([]);
    expect(bomMisc.cableBom.map((r) => r.qty)).toEqual([0, 0]);

    const vPartial = parseVirtual(`device_set_groups:
  t0:   { role: tor,  count: 2, device_type: sw-32x800g, ports: { up:   { ports: "osfp{1-64}", optic: osfp-800g-dr8-ihs } } }
  leaf: { role: leaf, count: 4, device_type: sw-64x800g, ports: { down: { ports: "osfp{1-32}", optic: osfp-800g-dr8-ihs } } }
topo:
  - { name: t0-leaf, from: { group: t0, ports: up }, to: { group: leaf, ports: down }, pattern: { type: mesh, per_pair: 16 }, cable: mpo16-smf }
`);
    const hwPartial = topoHardware(lib, vPartial);
    const bomPartial = estimateTopoBom(lib, vPartial, {}, hwPartial);
    expect(bomPartial.groups[0]!.pools[0]).toEqual({
      pool: 'up',
      ports: 64,
      cages: 32,
      exact: true,
      optics: [{ opticId: 'osfp-800g-dr8-ihs', perDevice: 32, total: 64 }],
    });
    expect(bomPartial.cableBom[0]!.qty).toBe(0);
    expect(decodeStream(streamTopoConnectionsCsv(lib, vPartial, { hardware: hwPartial }))).toBe(
      connectionsToCsv(expandTopoConnections(lib, vPartial, hwPartial)),
    );
  });

  it('omits 1x0G mode on OCS BOM and blocks overlapping-port links while preserving valid sibling links', () => {
    const sw400 = makeSwitch400();
    const sw800 = makeSwitch800('sw-64x800g', 64, '64x800G OSFP Switch', 1600);
    const srv800 = device({
      id: 'srv-800g',
      category: 'server',
      ports: [portGroup({ id: 'be', formFactor: 'OSFP', heatSink: 'IHS', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const ocs = device({
      id: 'ocs-lc',
      category: 'ocs',
      power: { typicalW: 0, maxW: 0 },
      ports: [portGroup({ id: 'lc', formFactor: 'LC', count: 16, speedGbps: 0, lanes: 2 })],
    });
    const lib = library({ devices: [sw400, sw800, srv800, ocs] });

    const vOcs = parseVirtual(`device_set_groups:
  t1:  { role: leaf, count: 4, device_type: sw-32x400g, ports: { up: { ports: "p{1-4}", optic: qsfpdd-400g-fr4 } } }
  ocs: { role: ocs,  count: 2, device_type: ocs-lc,     ports: { west: lc{1-8} } }
topo:
  - { name: t1-ocs, from: { group: t1, ports: up }, to: { group: ocs, ports: west }, pattern: { type: mesh, per_pair: 2 }, cable: lc-smf }
`);
    const ocsBom = estimateTopoBom(lib, vOcs, {});
    expect(ocsBom.groups.find((g) => g.group.name === 'ocs')?.pools[0]?.speedGbps).toBeUndefined();
    expect(ocsBom.cableBom[0]).toMatchObject({
      link: 't1-ocs',
      fromMode: '1x400G',
      toMode: '',
      links: 16,
      cableId: 'lc-smf',
      perCable: 1,
      qty: 16,
      derivation: 't1-ocs 16',
    });
    expect(unifiedTopoBomToCsv(lib, ocsBom)).toContain(
      'LC to LC SMF duplex patch (2F),Cable,Generic LC to LC SMF duplex patch (2F),16,t1-ocs 16,0,0',
    );
    expect(cableBomToCsv(lib, ocsBom.cableBom)).not.toContain('1x0G');

    const overlapYaml = `device_set_groups:
  server: { role: server, count: 4, device_type: srv-800g,   ports: { nic: { ports: be{1-2}, optic: osfp-800g-dr4-ihs } } }
  t0:
    role: tor
    count: 2
    device_type: sw-64x800g
    ports:
      down: { ports: osfp{1-4}, optic: osfp-800g-dr4-ihs }
      up:   { ports: osfp{4-7}, optic: osfp-800g-dr4-ihs }
  t1: { role: spine, count: 2, device_type: sw-64x800g, ports: { down: { ports: osfp{1-4}, optic: osfp-800g-dr4-ihs } } }
topo:
  - { name: srv-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-smf }
  - { name: t0-t1,  from: { group: t0,     ports: up },  to: { group: t1, ports: down }, pattern: { type: mesh, per_pair: 2 }, cable: mpo12-smf }
`;
    const overlapBom = estimateTopoBom(lib, parseVirtual(overlapYaml), {});
    expect(overlapBom.cableBom.map((r) => [r.link, r.qty])).toEqual([
      ['srv-t0', 8],
      ['t0-t1', 0],
    ]);
    expect(unifiedTopoBomToCsv(lib, overlapBom)).toContain(
      '"MPO-12F to MPO-12F SMF patch (12F, Type B)",Cable,"Generic MPO-12F to MPO-12F SMF patch (12F, Type B)",8,srv-t0 8,0,0',
    );

    const fixedBom = estimateTopoBom(lib, parseVirtual(setGroupField(overlapYaml, 't0', ['ports', 'up', 'ports'], 'osfp{5-8}')), {});
    expect(fixedBom.lines.find((l) => l.key === 'optic:osfp-800g-dr4-ihs')?.qty).toBe(32);
    expect(fixedBom.cableBom.map((r) => r.qty)).toEqual([8, 8]);

    const intraDupBom = estimateTopoBom(
      lib,
      parseVirtual(`device_set_groups:
  server: { role: server, count: 4, device_type: srv-800g,   ports: { nic:  { ports: be1, optic: osfp-800g-dr4-ihs } } }
  t0:     { role: tor,    count: 1, device_type: sw-64x800g, ports: { down: { ports: [osfp{1-2}, osfp{2-3}], optic: osfp-800g-dr4-ihs } } }
topo:
  - { name: srv-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-smf }
`),
      {},
    );
    expect(intraDupBom.groups[1]!.pools).toEqual([
      {
        pool: 'down',
        ports: 4,
        speedGbps: 800,
        cages: 3,
        exact: true,
        optics: [{ opticId: 'osfp-800g-dr4-ihs', perDevice: 3, total: 3 }],
      },
    ]);
    expect(intraDupBom.cableBom[0]!.qty).toBe(0);
  });

  it('tracks exact vs upper-bound (<=) pool ports and optics across uneven round-robin and consolidated map links', () => {
    const lib = library({ devices: [makeSwitch400()] });

    const unevenRr = parseVirtual(`device_set_groups:
  leaf:  { role: leaf,  count: 16, device_type: sw-32x400g, partitions: [ { key: su, count: 2 } ],                    ports: { up:   { ports: "qsfpdd1",      optic: qsfpdd-400g-dr4 } } }
  spine: { role: spine, count: 6,  device_type: sw-32x400g, partitions: [ { key: su, sizes: { "1": 4, "2": 2 } } ],   ports: { down: { ports: "qsfpdd{1-8}",  optic: qsfpdd-400g-dr4 } } }
topo:
  - { name: leaf-spine, from: { group: leaf, key: "\${su}", ports: up }, to: { group: spine, key: "\${su}", ports: down }, pattern: { type: round-robin, per_pair: 1 }, cable: mpo12-smf }
`);
    const rrBom = estimateTopoBom(lib, unevenRr, {});
    expect(rrBom.links).toBe(16);
    expect(rrBom.groups.map((g) => g.pools[0])).toEqual([
      {
        pool: 'up',
        ports: 1,
        speedGbps: 400,
        cages: 1,
        exact: true,
        optics: [{ opticId: 'qsfpdd-400g-dr4', perDevice: 1, total: 16 }],
      },
      {
        pool: 'down',
        ports: 4,
        speedGbps: 400,
        cages: 4,
        exact: false,
        optics: [{ opticId: 'qsfpdd-400g-dr4', perDevice: 4, total: 24 }],
      },
    ]);
    expect(rrBom.lines.find((l) => l.key === 'optic:qsfpdd-400g-dr4')).toMatchObject({
      qty: 40,
      notes: ['leaf up 16 × 1 + spine down 6 × ≤4'],
    });

    const unevenMap = parseVirtual(`device_set_groups:
  t0: { role: tor,   count: 16, device_type: sw-32x400g, partitions: [ { key: su, sizes: { "1": 8, "2-3": 4 } } ], ports: { up:   { ports: "qsfpdd1",      optic: qsfpdd-400g-dr4 } } }
  t1: { role: spine, count: 2,  device_type: sw-32x400g, partitions: [ { key: pod, count: 2 } ],                   ports: { down: { ports: "qsfpdd{1-16}", optic: qsfpdd-400g-dr4 } } }
topo:
  - name: t0-t1
    from: { group: t0, key: "\${su}", ports: up }
    to:   { group: t1, key: "\${pod}", ports: down }
    map:
      - { from: ["1"], to: "1" }
      - { from: ["2", "3"], to: "2" }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo12-smf
`);
    const mapBom = estimateTopoBom(lib, unevenMap, {});
    expect(mapBom.groups.find((g) => g.group.name === 't1')!.pools[0]).toEqual({
      pool: 'down',
      ports: 8,
      speedGbps: 400,
      cages: 8,
      exact: true,
      optics: [{ opticId: 'qsfpdd-400g-dr4', perDevice: 8, total: 16 }],
    });
    expect(mapBom.lines.find((l) => l.key === 'optic:qsfpdd-400g-dr4')).toMatchObject({
      qty: 32,
      notes: ['t0 up 16 × 1 + t1 down 2 × 8'],
    });
  });
});
