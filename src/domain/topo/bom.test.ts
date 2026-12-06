import { describe, expect, it } from 'vitest';
import { device, library, portGroup } from '../../test/builders';
import { decodeStream } from '../../test/stream';
import { DEVICE_TEMPLATES } from '../device/templates';
import { newOptic } from '../optics/factory';
import { CABLE_BOM_CSV_HEADERS, buildUnifiedTopoBomLines, cableBomToCsv, deviceBomToCsv, estimateTopoBom, linkPickKey, parseTopoLinkNames, reconcileTopoBomItems, topoBomColumns, topoLinkPickKeys, unifiedTopoBomToCsv, withTopoBomPick } from './bom';
import { connectionsToCsv, expandTopoConnections, streamTopoConnectionsCsv } from './connections';
import { addLink, deleteGroup, deleteLink, newLinkName, renameGroup, setGroupField, setLinkField } from './edit';
import { hardwareProblems, topoHardware } from './hardware';
import { parseVirtual } from './virtual';
import { BUILTIN_CATALOG } from '../../catalog';
import { buildRackBom } from '../bom/rack-bom';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import type { BreakoutProfile, PortSetting } from '../device/types';
import type { ItemVariant } from '../items/types';
import type { PropertyDef } from '../properties/types';
import { SAMPLE_TOPOLOGY } from './sample';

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

const O = 'osfp-800g-2xdr4-ihs';
const Q = 'qsfp112-400g-dr4';

const profile = (
  id: string,
  name: string,
  groupDefaults: Record<string, PortSetting>,
  overrides: Record<string, PortSetting> = {},
): BreakoutProfile => ({ id, name, groupDefaults, overrides });

function makeOsfpSwitch(id = 'sw-osfp', typicalW = 1600, breakoutProfiles?: BreakoutProfile[]) {
  return device({
    id,
    name: '64x800G OSFP Switch',
    category: 'switch',
    power: { typicalW, maxW: typicalW + 400 },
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
    breakoutProfiles: breakoutProfiles ?? [
      profile('default', 'Default', {}),
      profile('w2', 'All 2x400G', { osfp: { mode: '2x400G', opticId: O } }),
      profile('w4', 'All 4x200G', { osfp: { mode: '4x200G', opticId: O } }),
      profile('w8', 'All 8x100G', { osfp: { mode: '8x100G', opticId: O } }),
      profile('n800', 'All 1x800G', { osfp: { opticId: O } }),
    ],
  });
}

function makeGpuServer(id = 'srv-gpu', breakoutProfiles?: BreakoutProfile[]) {
  return device({
    id,
    name: 'GPU Server',
    category: 'server',
    ports: [
      portGroup({
        id: 'nic',
        label: 'NIC',
        formFactor: 'OSFP',
        heatSink: 'RHS',
        count: 8,
        speedGbps: 800,
        lanes: 8,
        breakoutModes: ['2x400G', '4x200G', '8x100G'],
      }),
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
    breakoutProfiles: breakoutProfiles ?? [
      profile('default', 'Default', {}),
      profile('s4', 'All 4x100G', { fe: { mode: '4x100G', opticId: Q } }),
      profile('s1', 'All 1x200G', { fe: { mode: '1x200G', opticId: Q } }),
    ],
  });
}

describe('topology BOM estimation and CSV export', () => {
  const sw = makeOsfpSwitch('sw-osfp');
  const sw400Only = makeOsfpSwitch('sw-osfp-2x400', 1200, [
    profile('default', 'Default', {}),
    profile('w2', 'All 2x400G', { osfp: { mode: '2x400G', opticId: O } }),
  ]);
  const gpu = makeGpuServer('srv-gpu');
  const qsfp28Sw = device({
    id: 'sw-qsfp28',
    name: '32x100G QSFP28 Switch',
    category: 'switch',
    ports: [portGroup({ id: 'qsfp28', label: 'QSFP28', formFactor: 'QSFP28', count: 32, speedGbps: 100, lanes: 4 })],
  });
  const qsfpddSw = device({
    id: 'sw-qsfpdd',
    name: '32x400G QSFP-DD Switch',
    category: 'switch',
    ports: [portGroup({ id: 'qsfpdd', label: 'QSFP-DD', formFactor: 'QSFP-DD', count: 32, speedGbps: 400, lanes: 8 })],
    breakoutProfiles: [profile('d', '1x400G DR4', { qsfpdd: { mode: '1x400G', reach: 'DR4' } })],
  });
  const oobSw = device({
    id: 'sw-oob',
    name: 'OOB Switch',
    category: 'switch',
    ports: [portGroup({ id: 'copper', label: 'RJ45', formFactor: 'RJ45', count: 48, speedGbps: 1, lanes: 1 })],
  });

  const swVar: ItemVariant = {
    id: 'sw-x',
    name: 'SW',
    target: 'device',
    itemId: 'sw-osfp',
    vendor: 'V',
    model: 'SW',
    properties: {},
    specs: { typicalW: 100 },
  };
  const aecVar: ItemVariant = {
    id: 'aec-x',
    name: 'AEC',
    target: 'cable',
    itemId: 'aec-800g',
    vendor: 'VendorB',
    model: 'AEC, "800G"',
    properties: {},
    specs: { typicalW: 7 },
  };
  const lib = library({ devices: [sw, sw400Only, gpu, qsfp28Sw, qsfpddSw, oobSw], variants: [swVar, aecVar] });

  const baseTopo = parseVirtual(`device_set_groups:
  s:
    role: server
    count: 8
    device_type: srv-gpu
    partitions: [ { key: pod, count: 2 } ]
    ports: { nic: { ports: fe{1-2}{a-b}, optic: ${Q} } }
  t:
    role: tor
    count: 4
    device_type: sw-osfp
    partitions: [ { key: pod, count: 2 } ]
    ports:
      down: { ports: etp{1-4}{a-b}, optic: ${O} }
      up: { ports: etp{5-8}{a-b}, optic: ${O} }
  u:
    role: spine
    count: 2
    device_type: sw-osfp
    ports: { down: { ports: etp{1-8}a, optic: ${O} } }
topo:
  - { name: s-t, from: { group: s, key: "\${pod}", ports: nic }, to: { group: t, key: "\${pod}", ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo8-2x2-shuffle-smf }
  - { name: t-u, from: { group: t, ports: up }, to: { group: u, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo8-2x2-shuffle-smf }
`);
  const baseBom = estimateTopoBom(lib, baseTopo, { items: { 'sw-osfp': 'sw-x' } });

  it('estimates optics per active cage, counts cables bounded by active receptacles, and formats BOM columns', () => {
    const pools = Object.fromEntries(
      baseBom.groups.flatMap((g) =>
        g.pools.map((p) => [
          `${g.group.name}.${p.pool}`,
          [p.ports, p.speedGbps, p.cages, p.optics.map((o) => `${o.opticId} ${o.perDevice} ${o.total}`), p.exact],
        ]),
      ),
    );
    expect(pools).toEqual({
      's.nic': [2, 100, 1, [`${Q} 1 8`], true],
      't.down': [4, 100, 2, [`${O} 2 8`], true],
      't.up': [2, 100, 1, [`${O} 1 4`], true],
      'u.down': [4, 100, 4, [`${O} 4 8`], true],
    });
    expect(baseBom.groups.map((g) => g.profileName)).toEqual(['All 4x100G', 'All 8x100G', 'All 8x100G']);

    expect(baseBom.cables.map((c) => [c.link.name, c.cableId, c.perCable, c.qty])).toEqual([
      ['s-t', 'mpo8-2x2-shuffle-smf', 8, 4],
      ['t-u', 'mpo8-2x2-shuffle-smf', 8, 4],
    ]);
    expect(baseBom.cableBom[0]).toMatchObject({
      link: 's-t',
      fromGroup: 's',
      fromRole: 'server',
      fromDeviceType: 'srv-gpu',
      fromPool: 'nic',
      fromMode: '4x100G',
      fromOpticId: Q,
      toGroup: 't',
      toRole: 'tor',
      toDeviceType: 'sw-osfp',
      toPool: 'down',
      toMode: '8x100G',
      toOpticId: O,
      links: 16,
      cableId: 'mpo8-2x2-shuffle-smf',
      pickKey: 'link:s-t',
      perCable: 8,
      qty: 4,
      derivation: 's-t 8 receptacles ÷ 2',
      unitW: 0,
      totalW: 0,
    });
    const csv = cableBomToCsv(lib, baseBom.cableBom);
    expect(csv.split('\n')[0]).toBe(CABLE_BOM_CSV_HEADERS.join(','));
    expect(csv).toContain('s-t,s,server,');
    expect(csv).toContain(',4,s-t 8 receptacles ÷ 2,0,0');

    expect(topoBomColumns([]).map((c) => c.header)).toEqual([
      'Item',
      'Category',
      'Vendor / Model (PN)',
      'Qty',
      'Derivation',
      'Power/pcs',
      'Total W',
    ]);
    const opticName = lib.optics.get(O)!.name;
    expect(topoBomColumns([]).map((c) => c.cell(baseBom.lines[3]))).toEqual([
      opticName,
      'Optic',
      `Generic ${opticName}`,
      '20',
      't down 4 × 2 + t up 4 × 1 + u down 2 × 4',
      '',
      '',
    ]);
    expect(topoBomColumns([]).slice(-2).map((c) => [c.cell(baseBom.lines[1]), c.power])).toEqual([
      [100, true],
      [600, true],
    ]);
    expect(topoBomColumns([]).find((c) => c.header === 'Qty')!.cell({ ...baseBom.lines[0], qty: 16384 })).toBe('16,384');
  });

  it('merges Device BOM lines, supports per-link SKU picks, escapes RFC-4180 CSV, and ignores stale picks', () => {
    expect(baseBom.lines.map((l) => [l.key, l.qty, l.notes[0]])).toEqual([
      ['device:srv-gpu', 8, 's 8'],
      ['device:sw-osfp', 6, 't 4 + u 2'],
      [`optic:${Q}`, 8, 's nic 8 × 1'],
      [`optic:${O}`, 20, 't down 4 × 2 + t up 4 × 1 + u down 2 × 4'],
    ]);
    expect(baseBom.lines.every((l) => l.kind !== 'cable')).toBe(true);
    expect([baseBom.lines[1].vendorModel, baseBom.lines[1].unitW, baseBom.lines[1].pickKey, baseBom.lines[1].itemId]).toEqual([
      'V SW',
      100,
      'sw-osfp',
      'sw-x',
    ]);
    expect(baseBom.lines[0].itemId).toMatch(/--generic$/);

    const aec9: ItemVariant = {
      id: 'aec-9w',
      name: 'AEC 9W',
      target: 'cable',
      itemId: 'aec-800g',
      vendor: 'VendorB',
      model: 'AEC-9W',
      properties: {},
      specs: { typicalW: 9 },
    };
    const dualLib = library({ devices: [sw, oobSw, qsfp28Sw], variants: [swVar, aecVar, aec9] });
    const dualAec = parseVirtual(`device_set_groups:
  a: { role: leaf, count: 2, device_type: sw-osfp, ports: { p1: etp{1-2}, p2: etp{3-4} } }
  b: { role: spine, count: 2, device_type: sw-osfp, ports: { p1: etp{1-2}, p2: etp{3-4} } }
topo:
  - { name: east, from: { group: a, ports: p1 }, to: { group: b, ports: p1 }, pattern: { type: mesh, per_pair: 1 }, cable: aec-800g }
  - { name: west, from: { group: a, ports: p2 }, to: { group: b, ports: p2 }, pattern: { type: mesh, per_pair: 1 }, cable: aec-800g }
`);
    let items: Record<string, string> | undefined = { 'aec-800g': 'aec-x' };
    items = withTopoBomPick(dualAec, items, linkPickKey('west'), 'aec-9w', 'aec-800g');
    expect(items).toEqual({ 'link:east': 'aec-x', 'link:west': 'aec-9w' });
    const dualBom = estimateTopoBom(dualLib, dualAec, { items });
    expect(dualBom.cableBom.map((r) => [r.link, r.itemId, r.unitW, r.qty, r.totalW])).toEqual([
      ['east', 'aec-x', 14, 4, 56],
      ['west', 'aec-9w', 18, 4, 72],
    ]);
    expect(cableBomToCsv(dualLib, dualBom.cableBom)).toContain('"VendorB AEC, ""800G""",4,east 4,14,56');

    const switched = parseVirtual(`device_set_groups:
  a: { role: leaf, count: 2, device_type: sw-osfp, ports: { p1: etp{1-2}, p2: etp{3-4} } }
  b: { role: spine, count: 2, device_type: sw-osfp, ports: { p1: etp{1-2}, p2: etp{3-4} } }
topo:
  - { name: east, from: { group: a, ports: p1 }, to: { group: b, ports: p1 }, pattern: { type: mesh, per_pair: 1 }, cable: aec-800g }
  - { name: west, from: { group: a, ports: p2 }, to: { group: b, ports: p2 }, pattern: { type: mesh, per_pair: 1 }, cable: dac-800g }
`);
    expect(estimateTopoBom(dualLib, switched, { items }).cableBom[1]).toMatchObject({
      link: 'west',
      cableId: 'dac-800g',
      itemId: 'dac-800g--generic',
      unitW: 0,
      totalW: 0,
    });
  });

  it('omits rejected link cables from purchase lines while keeping zero-qty CableBomRow entries', () => {
    const invalid = parseVirtual(`device_set_groups:
  a_raw: { role: leaf, count: 2, device_type: sw-osfp-2x400, ports: { raw: osfp{1-2} } }
  b_raw: { role: spine, count: 2, device_type: sw-osfp, ports: { raw: etp{1-2} } }
  a_brk: { role: leaf, count: 2, device_type: sw-osfp-2x400, ports: { opt: { ports: osfp{1-2}{a,b}, optic: ${O} }, s400: osfp{3-4}{a,b} } }
  b_brk: { role: spine, count: 2, device_type: sw-osfp, ports: { opt: { ports: etp{1-2}{a-h}, optic: ${O} }, s100: etp{3-4}{a-h} } }
topo:
  - { name: bad-pwr, from: { group: a_raw, ports: raw }, to: { group: b_raw, ports: raw }, pattern: { type: mesh, per_pair: 1 }, cable: power-c13-c14 }
  - { name: bad-con, from: { group: a_brk, ports: opt }, to: { group: b_brk, ports: opt }, pattern: { type: mesh, per_pair: 1 }, cable: lc-smf }
  - { name: bad-spd, from: { group: a_brk, ports: s400 }, to: { group: b_brk, ports: s100 }, pattern: { type: mesh, per_pair: 1 }, cable: aec-800g }
`);
    const badBom = estimateTopoBom(lib, invalid, { items: { 'aec-800g': 'aec-x' } });
    expect(badBom.cables).toEqual([]);
    expect(badBom.lines.filter((l) => l.kind === 'cable')).toEqual([]);
    expect(
      badBom.cableBom.map((r) => ({
        link: r.link,
        cableId: r.cableId,
        perCable: r.perCable,
        qty: r.qty,
        derivation: r.derivation,
        totalW: r.totalW,
      })),
    ).toEqual([
      { link: 'bad-pwr', cableId: 'power-c13-c14', perCable: undefined, qty: 0, derivation: '', totalW: 0 },
      { link: 'bad-con', cableId: 'lc-smf', perCable: undefined, qty: 0, derivation: '', totalW: 0 },
      { link: 'bad-spd', cableId: 'aec-800g', perCable: undefined, qty: 0, derivation: '', totalW: 0 },
    ]);
  });

  it('handles untyped groups, uneven upper bounds, shared cages counted once, partial shuffle pods, and keyed<->unkeyed BOM', () => {
    const uneven = parseVirtual(`device_set_groups:
  s: { role: x, count: 72, partitions: [ { key: p, sizes: { "1": 54, "2": 18 } } ], ports: { n: e{1-2} } }
  t: { role: y, count: 4, device_type: sw-osfp, partitions: [ { key: p, count: 2 } ], ports: { d: { ports: e{1-60}, optic: ${O} } } }
topo:
  - { name: l, from: { group: s, key: "\${p}", ports: n }, to: { group: t, key: "\${p}", ports: d }, pattern: { type: mesh, per_pair: 1 } }
`);
    const bUneven = estimateTopoBom(lib, uneven, {});
    expect(bUneven.groups[1].profileName).toBe('All 1x800G');
    expect(bUneven.lines.map((l) => [l.item, l.qty, l.notes[0]])).toEqual([
      ['x (no device type)', 72, 's 72'],
      ['64x800G OSFP Switch', 4, 't 4'],
      [lib.optics.get(O)!.name, 216, 't d 4 × ≤54'],
    ]);
    expect(bUneven.groups.map((g) => g.pools[0].exact)).toEqual([true, false]);

    const sharedCage = parseVirtual(`device_set_groups:
  x: { role: x, count: 1, device_type: sw-osfp, ports: { a: { ports: etp1{a-b}, optic: ${O} }, b: { ports: etp1{c-d}, optic: ${O} } } }
  y: { role: y, count: 2, ports: { p: q{1-4} } }
topo:
  - { name: l1, from: { group: x, ports: a }, to: { group: y, ports: p }, pattern: { type: mesh, per_pair: 1 } }
  - { name: l2, from: { group: x, ports: b }, to: { group: y, ports: p }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(estimateTopoBom(lib, sharedCage, {}).groups[0].pools.map((p) => [p.pool, p.ports, p.cages, p.optics.length])).toEqual([
      ['a', 2, 1, 1],
      ['b', 2, 0, 0],
    ]);

    const partialPods = parseVirtual(`device_set_groups:
  server: { role: server, count: 4, partitions: [ { key: su, count: 2 } ], device_type: srv-gpu, ports: { nic: { ports: "fe1{a-d}", optic: ${Q} } } }
  t0: { role: tor, count: 8, partitions: [ { key: su, count: 2 } ], device_type: sw-osfp, ports: { down: { ports: "etp1{a,b}", optic: ${O} } } }
topo:
  - { name: server-t0, from: { group: server, key: "\${su}", ports: nic }, to: { group: t0, key: "\${su}", ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo8-4x4-shuffle-smf }
`);
    expect(estimateTopoBom(lib, partialPods, {}).cableBom[0]).toMatchObject({
      link: 'server-t0',
      cableId: 'mpo8-4x4-shuffle-smf',
      perCable: 16,
      qty: 2,
      derivation: 'server-t0 8 receptacles ÷ 4',
    });

    const keyedToGlobal = parseVirtual(`device_set_groups:
  leaf: { role: leaf, count: 16, device_type: sw-osfp, partitions: [ { key: pod, count: 4 } ], ports: { up: { ports: etp{1-4}, optic: ${O} } } }
  spine: { role: spine, count: 4, device_type: sw-osfp, ports: { down: { ports: etp{1-16}, optic: ${O} } } }
topo:
  - { name: leaf-spine, from: { group: leaf, key: "\${pod}", ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-smf }
`);
    const kgBom = estimateTopoBom(lib, keyedToGlobal, {});
    expect(kgBom.lines.find((l) => l.key === `optic:${O}`)).toMatchObject({
      qty: 128,
      notes: ['leaf up 16 × 4 + spine down 4 × 16'],
    });
    expect(kgBom.cableBom[0]).toMatchObject({ cableId: 'mpo12-smf', qty: 128, derivation: 'leaf-spine 64 × 2' });

    const globalToKeyed = parseVirtual(`device_set_groups:
  leaf: { role: leaf, count: 16, device_type: sw-osfp, partitions: [ { key: pod, count: 4 } ], ports: { up: { ports: etp{1-4}, optic: ${O} } } }
  spine: { role: spine, count: 4, device_type: sw-osfp, ports: { down: { ports: etp{1-16}, optic: ${O} } } }
topo:
  - { name: spine-leaf, from: { group: spine, ports: down }, to: { group: leaf, key: "\${pod}", ports: up }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-smf }
`);
    expect(estimateTopoBom(lib, globalToKeyed, {}).cableBom[0]).toMatchObject({
      cableId: 'mpo12-smf',
      qty: 128,
      derivation: 'spine-leaf 64 × 2',
    });

    const asymShuf = parseVirtual(`device_set_groups:
  tray: { role: compute, count: 16, partitions: [ { key: pod, count: 4 } ], device_type: srv-gpu, ports: { fe1: { ports: "fe1{a,b}", optic: ${Q} }, fe2: { ports: "fe2{a,b}", optic: ${Q} } } }
  fe_leaf: { role: fe-leaf, count: 8, partitions: [ { key: pod, count: 4 } ], device_type: sw-osfp, ports: { d1: { ports: "osfp1{a-d}", optic: ${O} }, d2: { ports: "osfp1{e-h}", optic: ${O} } } }
topo:
  - { name: tray-to-leaf, from: { group: tray, key: "\${pod}", ports: fe1 }, to: { group: fe_leaf, key: "\${pod}", ports: d1 }, pattern: { type: mesh, per_pair: 1 }, cable: mpo8-4x2-shuffle-smf }
  - { name: leaf-to-tray, from: { group: fe_leaf, key: "\${pod}", ports: d2 }, to: { group: tray, key: "\${pod}", ports: fe2 }, pattern: { type: mesh, per_pair: 1 }, cable: mpo8-4x2-shuffle-smf }
`);
    expect(estimateTopoBom(lib, asymShuf, {}).cableBom.map((r) => [r.link, r.perCable, r.qty, r.derivation])).toEqual([
      ['tray-to-leaf', 8, 4, 'tray-to-leaf 32 ÷ 8'],
      ['leaf-to-tray', 8, 4, 'leaf-to-tray 32 ÷ 8'],
    ]);

    const mixedValid = parseVirtual(`device_set_groups:
  sw1: { role: leaf, count: 1, device_type: sw-osfp, ports: { p: etp1 } }
  sw2: { role: spine, count: 1, device_type: sw-osfp, ports: { p: etp1 } }
  oob1: { role: oob, count: 1, device_type: sw-oob, ports: { c: copper{1-2} } }
  oob2: { role: oob, count: 1, device_type: sw-oob, ports: { c: copper{1-2} } }
  mpo_sw: { role: agg, count: 1, device_type: sw-osfp, ports: { d1: { ports: etp1{a-d}, optic: ${O} }, d2: { ports: etp2{a-d}, optic: ${O} } } }
  lc_sw: { role: tor, count: 4, device_type: sw-qsfp28, ports: { u1: { ports: etp1, optic: qsfp28-100g-dr }, u2: { ports: etp2, optic: qsfp28-100g-dr } } }
topo:
  - { name: dac-link, from: { group: sw1, ports: p }, to: { group: sw2, ports: p }, pattern: { type: mesh, per_pair: 1 }, cable: aec-800g }
  - { name: rj-link, from: { group: oob1, ports: c }, to: { group: oob2, ports: c }, pattern: { type: round-robin, per_pair: 2 }, cable: cat6a }
  - { name: bo-ab, from: { group: mpo_sw, ports: d1 }, to: { group: lc_sw, ports: u1 }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-4xlc-smf-breakout }
  - { name: bo-ba, from: { group: lc_sw, ports: u2 }, to: { group: mpo_sw, ports: d2 }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-4xlc-smf-breakout }
`);
    expect(estimateTopoBom(lib, mixedValid, { items: { 'aec-800g': 'aec-x' } }).cables.map((c) => [c.link.name, c.perCable, c.qty])).toEqual([
      ['dac-link', 1, 1],
      ['rj-link', 1, 2],
      ['bo-ab', 4, 1],
      ['bo-ba', 4, 1],
    ]);
  });

  it('unifies Device + Link BOM CSV with custom properties and exports deviceBomToCsv without SI may adjust', () => {
    const skuAecA: ItemVariant = {
      id: 'aec-acme-a',
      name: 'Acme AEC 2M',
      target: 'cable',
      itemId: 'aec-800g',
      vendor: 'Acme',
      model: 'SKU-AEC-2M',
      properties: { sku: 'ACME-2M' },
      specs: { typicalW: 6 },
    };
    const skuAecB: ItemVariant = {
      id: 'aec-acme-b',
      name: 'Acme AEC 5M',
      target: 'cable',
      itemId: 'aec-800g',
      vendor: 'Acme',
      model: 'SKU-AEC-5M',
      properties: { sku: 'ACME-5M' },
      specs: { typicalW: 10 },
    };
    const skuSw: ItemVariant = {
      id: 'sw-acme-64',
      name: 'Acme Switch',
      target: 'device',
      itemId: 'sw-osfp',
      vendor: 'Acme',
      model: 'SKU-SW-64',
      properties: { sku: 'ACME-SW64', dev_only_tag: 'RACK-MOUNT' },
      specs: {},
    };
    const skuOptic: ItemVariant = {
      id: 'opt-acme-dr4',
      name: 'Acme Optic',
      target: 'optic',
      itemId: Q,
      vendor: 'Acme',
      model: 'SKU-OPT-DR4',
      properties: { sku: 'ACME-DR4' },
      specs: {},
    };
    const propDefs: PropertyDef[] = [
      { id: 'sku', name: 'SKU', type: 'text', appliesTo: ['device', 'optic', 'cable'], showInBom: true },
      { id: 'dev_only_tag', name: 'Mounting', type: 'text', appliesTo: ['device'], showInBom: true },
    ];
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
    const testLib = library({
      devices: [sw, gpu, qsfpddSw],
      cableMedia: [mpo12Trunk8x],
      variants: [skuAecA, skuAecB, skuSw, skuOptic],
      propertyDefs: propDefs,
    });

    const topo = parseVirtual(`device_set_groups:
  aec_sw: { role: spine, count: 2, device_type: sw-osfp, ports: { p1: etp1, p2: etp2, p3: etp3 } }
  bad_a: { role: server, count: 2, device_type: srv-gpu, ports: { nic: { ports: fe1{a-d}, optic: ${Q} } } }
  bad_b: { role: tor, count: 2, device_type: sw-osfp, ports: { down: { ports: etp1{a-d}, optic: ${O} } } }
  untyped: { role: edge, count: 2, ports: { ext: p1 } }
topo:
  - { name: aec-east, from: { group: aec_sw, ports: p1 }, to: { group: aec_sw, ports: p1 }, pattern: { type: mesh, per_pair: 1 }, cable: aec-800g }
  - { name: aec-west, from: { group: aec_sw, ports: p2 }, to: { group: aec_sw, ports: p2 }, pattern: { type: mesh, per_pair: 1 }, cable: aec-800g }
  - { name: aec-long, from: { group: aec_sw, ports: p3 }, to: { group: aec_sw, ports: p3 }, pattern: { type: mesh, per_pair: 1 }, cable: aec-800g }
  - { name: bad-cable, from: { group: bad_a, ports: nic }, to: { group: bad_b, ports: down }, pattern: { type: round-robin, per_pair: 1 }, cable: dac-800g }
  - { name: unconfigured-ext, from: { group: untyped, ports: ext }, to: { group: untyped, ports: ext }, pattern: { type: mesh, per_pair: 1 } }
`);
    const bom = estimateTopoBom(testLib, topo, {
      items: {
        'sw-osfp': 'sw-acme-64',
        [Q]: 'opt-acme-dr4',
        [linkPickKey('aec-east')]: 'aec-acme-a',
        [linkPickKey('aec-west')]: 'aec-acme-a',
        [linkPickKey('aec-long')]: 'aec-acme-b',
      },
    });

    const unifiedLines = buildUnifiedTopoBomLines(testLib, bom);
    expect(unifiedLines.find((l) => l.item === 'edge (no device type)')).toMatchObject({ qty: 2, unitW: 0 });
    expect(unifiedLines.find((l) => l.itemId === 'aec-acme-a')).toMatchObject({
      kind: 'cable',
      category: 'Cable',
      vendorModel: 'Acme SKU-AEC-2M',
      qty: 2,
      notes: ['aec-east 1 + aec-west 1'],
      unitW: 12,
    });
    expect(unifiedLines.find((l) => l.itemId === 'aec-acme-b')).toMatchObject({
      qty: 1,
      notes: ['aec-long 1'],
      unitW: 20,
    });
    expect(unifiedLines.find((l) => l.item === 'unconfigured-ext (no cable)')).toMatchObject({
      kind: 'cable',
      qty: 1,
      unitW: 0,
    });
    expect(unifiedLines.some((l) => l.notes.some((n) => n.includes('bad-cable')))).toBe(false);

    const unifiedCsv = unifiedTopoBomToCsv(testLib, bom, propDefs);
    expect(unifiedCsv.split('\n')[0]).toBe('Item,Category,Vendor / Model (PN),SKU,Mounting,Qty,Derivation,Power/pcs,Total W');
    expect(unifiedCsv).toContain('800G OSFP AEC,Cable,Acme SKU-AEC-2M,ACME-2M,,2,aec-east 1 + aec-west 1,12,24');
    expect(unifiedCsv).toContain('800G OSFP AEC,Cable,Acme SKU-AEC-5M,ACME-5M,,1,aec-long 1,20,20');
    expect(unifiedCsv).toContain('unconfigured-ext (no cable),Cable,,,,1,unconfigured-ext 1,0,0');

    const devCsv = deviceBomToCsv(
      estimateTopoBom(
        testLib,
        parseVirtual('device_set_groups:\n  leaf: { role: tor, count: 1024, device_type: sw-osfp, ports: { down: osfp{1-32} } }\n'),
        { items: { 'sw-osfp': 'sw-acme-64' } },
      ).lines,
      propDefs,
    );
    const [devHeader, devRow1] = devCsv.split('\n');
    expect(devHeader).toBe('Item,Category,Vendor / Model (PN),SKU,Mounting,Qty,Derivation,Power/pcs,Total W');
    expect(devHeader).not.toContain('SI may adjust');
    expect(devRow1).toBe('64x800G OSFP Switch,Switch,Acme SKU-SW-64,ACME-SW64,RACK-MOUNT,1024,"leaf 1,024",1600,1638400');
  });

  it('includes ELSFP laser modules and power in Device BOM, CSV, and Rack BOM parity', () => {
    const cpo = DEVICE_TEMPLATES.find((t) => t.id === 'switch-cpo')!.build('new-switch-cpo');
    cpo.ports[0].cableGender = 'male';
    cpo.breakoutProfiles = [
      profile('default', 'Default', {
        data: { mode: '2x400G', reach: '2xDR4' },
        els: { opticId: 'elsfp-laser' },
      }),
    ];
    const cpoLib = library({
      devices: [cpo, sw],
      variants: [
        {
          id: 'elsfp-laser-acme',
          name: 'Acme ELS-15W',
          target: 'optic',
          itemId: 'elsfp-laser',
          vendor: 'Acme',
          model: 'ELS-15W',
          specs: { typicalW: 15 },
          properties: {},
        },
      ],
    });

    const rd = newDesign('r1', 'Rack 1', 'network-42ru-600');
    rd.placements.push(newPlacement('sw1', cpo.id, 'SW1', { kind: 'rack', position: 10, face: 'front' }));
    expect(buildRackBom(cpoLib, rd).find((l) => l.itemTypeId === 'elsfp-laser')?.qty).toBe(16);

    const v = parseVirtual(`device_set_groups:
  t0: { role: tor, count: 2, device_type: new-switch-cpo, ports: { up: p{1-2}{a,b} } }
  t1: { role: leaf, count: 2, device_type: sw-osfp, ports: { down: { ports: "p{1-2}{a,b}", optic: ${O} } } }
topo:
  - { name: t0-t1, from: { group: t0, ports: up }, to: { group: t1, ports: down }, pattern: { type: mesh, per_pair: 2 }, cable: mmc16-2xmpo8-y-smf }
`);
    const hw = topoHardware(cpoLib, v);
    expect(hardwareProblems(cpoLib, v, hw)).toEqual([]);

    const bomGeneric = estimateTopoBom(cpoLib, v, {}, hw);
    expect(bomGeneric.lines.find((l) => l.itemTypeId === 'elsfp-laser')).toMatchObject({
      key: 'optic:elsfp-laser',
      kind: 'optic',
      item: 'ELSFP external laser source',
      qty: 32,
      notes: ['t0 els 2 × 16'],
    });
    expect(unifiedTopoBomToCsv(cpoLib, bomGeneric)).toContain(
      'ELSFP external laser source,Optic,Generic ELSFP external laser source,32,t0 els 2 × 16,0,0',
    );

    const bomRated = estimateTopoBom(cpoLib, v, { items: { 'elsfp-laser': 'elsfp-laser-acme' } }, hw);
    expect(bomRated.lines.find((l) => l.itemTypeId === 'elsfp-laser')).toMatchObject({
      vendorModel: 'Acme ELS-15W',
      qty: 32,
      unitW: 15,
    });
  });

  it('computes exact multi-connector passive housing BOM quantities and cage counts', () => {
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
    const fhLib = library({ devices: [sw, dualMmc, singleMmc] });

    const vBasic = parseVirtual(`device_set_groups:
  leaf: { role: leaf, count: 1, device_type: sw-osfp, ports: { down: { ports: p{1-2}, optic: osfp-800g-dr4-ihs } } }
  fh1: { role: patch-panel, count: 1, device_type: fh-dual-mmc, ports: { front: [fm1_1, fm1_1], rear: rm1_{1-9}, rear2: rm2_1 } }
  fh2: { role: patch-panel, count: 1, device_type: fh-dual-mmc, ports: { rear: rm1_{1-9}, rear2: rm2_1 } }
topo:
  - { name: leaf-to-fh, from: { group: leaf, ports: down }, to: { group: fh1, ports: front }, pattern: { type: round-robin, per_pair: 2 }, cable: mmc16-2xmpo8-y-smf }
  - { name: fh-trunk-9x, from: { group: fh1, ports: rear }, to: { group: fh2, ports: rear }, pattern: { type: mesh, per_pair: 9 }, cable: mmc16-144f-trunk-smf }
  - { name: fh-patch-1, from: { group: fh1, ports: rear2 }, to: { group: fh2, ports: rear2 }, pattern: { type: mesh, per_pair: 1 }, cable: mmc-smf }
`);
    const basicBom = estimateTopoBom(fhLib, vBasic, {});
    expect(basicBom.cableBom.map((r) => [r.link, r.perCable, r.qty, r.derivation])).toEqual([
      ['leaf-to-fh', 2, 1, 'leaf-to-fh 2 ÷ 2'],
      ['fh-trunk-9x', 9, 1, 'fh-trunk-9x 9 ÷ 9'],
      ['fh-patch-1', 1, 1, 'fh-patch-1 1'],
    ]);
    const basicCsv = unifiedTopoBomToCsv(fhLib, basicBom);
    expect(basicCsv).toContain('leaf-to-fh 2 ÷ 2,0,0');
    expect(basicCsv).toContain('fh-trunk-9x 9 ÷ 9,0,0');
    expect(basicCsv).toContain('fh-patch-1 1,0,0');

    const v = parseVirtual(`device_set_groups:
  leaf: { role: leaf, count: 1, device_type: sw-osfp, ports: { down: { ports: p{1-4}, optic: osfp-800g-dr4-ihs } } }
  fh_dual: { role: patch-panel, count: 1, device_type: fh-dual-mmc, ports: { front: [fm1_1a, fm1_1a, fm1_1b, fm1_1b], rear: rm1_{1-9}{a,b} } }
  fh_single: { role: patch-panel, count: 1, device_type: fh-single-mmc, ports: { rear: rt1_{1-18} } }
topo:
  - { name: leaf-fh-y, from: { group: leaf, ports: down }, to: { group: fh_dual, ports: front }, pattern: { type: round-robin, per_pair: 4 }, cable: mmc16-2xmpo8-y-smf }
  - { name: dual-to-single-288f, from: { group: fh_dual, ports: rear }, to: { group: fh_single, ports: rear }, pattern: { type: mesh, per_pair: 18 }, cable: mmc16-288f-trunk-smf }
`);
    const hw = topoHardware(fhLib, v);
    const bom = estimateTopoBom(fhLib, v, {}, hw);
    expect(bom.cableBom.map((r) => [r.link, r.perCable, r.qty, r.derivation])).toEqual([
      ['leaf-fh-y', 2, 2, 'leaf-fh-y 4 ÷ 2'],
      ['dual-to-single-288f', 18, 1, 'dual-to-single-288f 18 ÷ 18'],
    ]);
    const dualGroup = bom.groups.find((g) => g.group.name === 'fh_dual')!;
    expect(dualGroup.pools.find((p) => p.pool === 'front')).toMatchObject({ ports: 4, cages: 1 });
    expect(dualGroup.pools.find((p) => p.pool === 'rear')).toMatchObject({ ports: 18, cages: 9 });
  });

  it('bills 0 for incompatible shuffles and updates BOM when switched to a valid cable', () => {
    const yaml4x4On4x200 = `device_set_groups:
  t0:
    role: tor
    count: 4
    device_type: sw-osfp
    ports:
      up:
        ports: osfp1{a-d}
        optic: ${O}
  t1:
    role: leaf
    count: 4
    device_type: sw-osfp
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
    const badBom = estimateTopoBom(lib, parseVirtual(yaml4x4On4x200), {});
    expect(badBom.cables).toEqual([]);
    expect(badBom.cableBom).toMatchObject([{ link: 't0-t1', cableId: 'mpo8-4x4-shuffle-smf', links: 16, qty: 0, derivation: '' }]);
    expect(unifiedTopoBomToCsv(lib, badBom)).not.toContain('mpo8-4x4-shuffle-smf');

    const validBom = estimateTopoBom(lib, parseVirtual(setLinkField(yaml4x4On4x200, 0, ['cable'], 'mpo8-2x2-shuffle-smf')), {});
    expect(validBom.cableBom).toMatchObject([
      { link: 't0-t1', cableId: 'mpo8-2x2-shuffle-smf', links: 16, perCable: 4, qty: 4, derivation: 't0-t1 16 ÷ 4' },
    ]);

    const yaml2x400 = `device_set_groups:
  t0: { role: tor, count: 4, device_type: sw-osfp, ports: { up: { ports: osfp{1-2}{a,b}, optic: ${O} } } }
  t1: { role: leaf, count: 4, device_type: sw-osfp, ports: { down: { ports: osfp{1-2}{a,b}, optic: ${O} } } }
topo:
  - { name: t0-t1, from: { group: t0, ports: up }, to: { group: t1, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo8-smf }
`;
    expect(estimateTopoBom(lib, parseVirtual(yaml2x400), {}).cableBom).toMatchObject([
      { link: 't0-t1', cableId: 'mpo8-smf', links: 16, perCable: 1, qty: 16, derivation: 't0-t1 16' },
    ]);

    const cpo800 = DEVICE_TEMPLATES.find((t) => t.id === 'switch-cpo')!.build('cpo-sw-64');
    cpo800.breakoutProfiles = [profile('default', 'Default', { data: { mode: '1x800G', reach: '2xDR4' } })];
    const cpo800Lib = library({ devices: [cpo800, sw] });
    const vCpo800 = parseVirtual(`device_set_groups:
  cpo: { role: leaf, count: 2, device_type: cpo-sw-64, ports: { up: p{1-2} } }
  spine: { role: spine, count: 2, device_type: sw-osfp, ports: { down: { ports: osfp{1-2}, optic: ${O} } } }
topo:
  - { name: cpo-spine, from: { group: cpo, ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mmc16-2xmpo8-y-smf }
`);
    expect(estimateTopoBom(cpo800Lib, vCpo800, {}).cableBom).toMatchObject([
      { link: 'cpo-spine', cableId: 'mmc16-2xmpo8-y-smf', links: 4, perCable: 1, qty: 4 },
    ]);
  });
});

describe('reconcileTopoBomItems pick lifecycle across renames, reorderings, duplicates, and unnamed links', () => {
  const sw = makeOsfpSwitch('sw-osfp');
  const sku1m: ItemVariant = {
    id: 'acme-aec800-1m',
    name: 'Acme SKU-AEC800-1M',
    target: 'cable',
    itemId: 'aec-800g',
    vendor: 'Acme',
    model: 'SKU-AEC800-1M',
    specs: { typicalW: 10 },
  };
  const sku3m: ItemVariant = {
    id: 'acme-aec800-3m',
    name: 'Acme SKU-AEC800-3M',
    target: 'cable',
    itemId: 'aec-800g',
    vendor: 'Acme',
    model: 'SKU-AEC800-3M',
    specs: { typicalW: 16 },
  };
  const dac1m: ItemVariant = {
    id: 'dac-1m',
    name: 'Acme DAC-1M',
    target: 'cable',
    itemId: 'dac-800g',
    vendor: 'Acme',
    model: 'DAC-1M',
  };
  const dac2m: ItemVariant = {
    id: 'dac-2m',
    name: 'Acme DAC-2M',
    target: 'cable',
    itemId: 'dac-800g',
    vendor: 'Acme',
    model: 'DAC-2M',
  };
  const lib = library({ devices: [sw], variants: [sku1m, sku3m, dac1m, dac2m] });

  it('preserves per-link SKU picks across YAML renames, broken syntax, reorderings, and prunes on link or group delete', () => {
    const src0 = setLinkField(SAMPLE_TOPOLOGY, 0, ['cable'], 'aec-800g');
    expect(parseTopoLinkNames(src0)).toEqual(['server-t0', 't0-t1', 't1-t2']);

    let items: Record<string, string> | undefined = {
      'sw-osfp': 'sw-var',
      [linkPickKey('server-t0')]: 'acme-aec800-1m',
    };

    const srcRenamed = src0.replace('name: server-t0', 'name: srv-tor');
    items = reconcileTopoBomItems(src0, srcRenamed, items);
    expect(items).toEqual({ 'sw-osfp': 'sw-var', [linkPickKey('srv-tor')]: 'acme-aec800-1m' });

    const srcBroken = srcRenamed.replace('name: srv-tor', 'name: "spine-tor');
    expect(parseTopoLinkNames(srcBroken)).toBeUndefined();
    const itemsDuringBroken = reconcileTopoBomItems(srcRenamed, srcBroken, items);
    expect(itemsDuringBroken).toEqual(items);
    const srcFixed = srcBroken.replace('name: "spine-tor', 'name: "spine-tor"');
    items = reconcileTopoBomItems(srcRenamed, srcFixed, itemsDuringBroken);
    expect(items).toEqual({ 'sw-osfp': 'sw-var', [linkPickKey('spine-tor')]: 'acme-aec800-1m' });

    const twoLinks = `device_set_groups:
  a: { role: server, count: 2, ports: { p: p{1-2} } }
  b: { role: tor, count: 2, ports: { p: p{1-2} } }
topo:
  - { name: first, from: { group: a, ports: p }, to: { group: b, ports: p }, pattern: { type: mesh, per_pair: 1 }, cable: aec-800g }
  - { name: second, from: { group: a, ports: p }, to: { group: b, ports: p }, pattern: { type: mesh, per_pair: 1 }, cable: aec-800g }
`;
    const swappedLinks = `device_set_groups:
  a: { role: server, count: 2, ports: { p: p{1-2} } }
  b: { role: tor, count: 2, ports: { p: p{1-2} } }
topo:
  - { name: second, from: { group: a, ports: p }, to: { group: b, ports: p }, pattern: { type: mesh, per_pair: 1 }, cable: aec-800g }
  - { name: first, from: { group: a, ports: p }, to: { group: b, ports: p }, pattern: { type: mesh, per_pair: 1 }, cable: aec-800g }
`;
    expect(reconcileTopoBomItems(twoLinks, swappedLinks, { [linkPickKey('first')]: 'acme-aec800-1m' })).toEqual({
      [linkPickKey('first')]: 'acme-aec800-1m',
    });

    const added1 = addLink(srcFixed, {
      name: newLinkName(srcFixed),
      from: { group: 'server', ports: 'nic' },
      to: { group: 't0', ports: 'down' },
      pattern: { type: 'mesh', per_pair: 1 },
      cable: 'aec-800g',
    });
    items = { ...items, [linkPickKey('link')]: 'acme-aec800-1m' };
    const afterDeleteLink = deleteLink(added1.source, added1.index);
    items = reconcileTopoBomItems(added1.source, afterDeleteLink, items);
    expect(items).toEqual({ 'sw-osfp': 'sw-var', [linkPickKey('spine-tor')]: 'acme-aec800-1m' });

    const added2 = addLink(afterDeleteLink, {
      name: newLinkName(afterDeleteLink),
      from: { group: 'server', ports: 'nic' },
      to: { group: 't0', ports: 'down' },
      pattern: { type: 'mesh', per_pair: 1 },
      cable: 'aec-800g',
    });
    items = reconcileTopoBomItems(afterDeleteLink, added2.source, items);
    expect(estimateTopoBom(lib, parseVirtual(added2.source), { items }).cableBom.find((r) => r.link === 'link')).toMatchObject({
      itemId: 'aec-800g--generic',
      unitW: 0,
    });

    const afterDeleteGroup = deleteGroup(added2.source, 'server');
    items = reconcileTopoBomItems(added2.source, afterDeleteGroup, items);
    expect(items).toEqual({ 'sw-osfp': 'sw-var' });

    expect(
      reconcileTopoBomItems(added1.source, afterDeleteLink, { [linkPickKey('link')]: 'acme-aec800-1m' }),
    ).toBeUndefined();
  });

  it('isolates per-link SKU picks across duplicate-named links, unnamed links, and identical-link delete hints', () => {
    const dupYaml = `device_set_groups:
  leaf_a: { role: leaf, count: 2, device_type: sw-osfp, ports: { up: osfp{1-16} } }
  spine_a: { role: spine, count: 2, device_type: sw-osfp, ports: { down: osfp{1-8} } }
  spine_b: { role: spine, count: 2, device_type: sw-osfp, ports: { down: osfp{1-8} } }
  spine_c: { role: spine, count: 2, device_type: sw-osfp, ports: { down: osfp{1-8} } }
topo:
  - name: uplink
    from: { group: leaf_a, ports: up }
    to: { group: spine_a, ports: down }
    pattern: { type: mesh, per_pair: 2 }
    cable: dac-800g
  - name: uplink
    from: { group: leaf_a, ports: up }
    to: { group: spine_b, ports: down }
    pattern: { type: mesh, per_pair: 2 }
    cable: dac-800g
`;
    const vDup = parseVirtual(dupYaml);
    expect(topoLinkPickKeys(['uplink', 'uplink'])).toEqual(['link:uplink', 'link:uplink#2']);
    let dupItems = withTopoBomPick(vDup, undefined, 'link:uplink', 'dac-1m', 'dac-800g');
    expect(estimateTopoBom(lib, vDup, { items: dupItems }).cableBom.map((r) => r.vendorModel)).toEqual([
      'Acme DAC-1M',
      'Generic 800G OSFP DAC',
    ]);

    const renamedRow0 = dupYaml.replace('- name: uplink', '- name: uplink-a');
    expect(
      estimateTopoBom(lib, parseVirtual(renamedRow0), {
        items: reconcileTopoBomItems(dupYaml, renamedRow0, dupItems, { from: 'uplink', to: 'uplink-a', index: 0 }),
      }).cableBom.map((r) => [r.link, r.vendorModel]),
    ).toEqual([
      ['uplink-a', 'Acme DAC-1M'],
      ['uplink', 'Generic 800G OSFP DAC'],
    ]);

    dupItems = withTopoBomPick(vDup, dupItems, 'link:uplink#2', 'dac-2m', 'dac-800g');
    expect(
      estimateTopoBom(lib, parseVirtual(renamedRow0), {
        items: reconcileTopoBomItems(dupYaml, renamedRow0, dupItems),
      }).cableBom.map((r) => [r.link, r.vendorModel]),
    ).toEqual([
      ['uplink-a', 'Acme DAC-1M'],
      ['uplink', 'Acme DAC-2M'],
    ]);

    const renamedRow1 = dupYaml.replace(/(- name: uplink[\s\S]*?)- name: uplink/, '$1- name: uplink-b');
    expect(
      estimateTopoBom(lib, parseVirtual(renamedRow1), {
        items: reconcileTopoBomItems(dupYaml, renamedRow1, dupItems),
      }).cableBom.map((r) => [r.link, r.vendorModel]),
    ).toEqual([
      ['uplink', 'Acme DAC-1M'],
      ['uplink-b', 'Acme DAC-2M'],
    ]);

    expect(reconcileTopoBomItems(dupYaml, deleteLink(dupYaml, 0), dupItems)).toEqual({ 'link:uplink': 'dac-2m' });

    const dupThree = dupYaml.replace(
      'topo:\n',
      'topo:\n  - name: uplink\n    from: { group: leaf_a, ports: up }\n    to: { group: spine_c, ports: down }\n    pattern: { type: mesh, per_pair: 2 }\n    cable: dac-800g\n',
    );
    const afterInsert0 = reconcileTopoBomItems(dupYaml, dupThree, dupItems);
    expect(afterInsert0).toEqual({ 'link:uplink#2': 'dac-1m', 'link:uplink#3': 'dac-2m' });
    expect(estimateTopoBom(lib, parseVirtual(dupThree), { items: afterInsert0 }).cableBom.map((r) => [r.toGroup, r.vendorModel])).toEqual([
      ['spine_c', 'Generic 800G OSFP DAC'],
      ['spine_a', 'Acme DAC-1M'],
      ['spine_b', 'Acme DAC-2M'],
    ]);

    const unnamedTwo = `schema: dc-lab/topology@1
name: example-backend

device_set_groups:
  server:
    role: server
    device_type: sw-osfp
    count: 4
    ports:
      nic: osfp{1-4}
  t0:
    role: tor
    device_type: sw-osfp
    count: 2
    ports:
      down: osfp{1-16}
      up: osfp{17-32}
  t1:
    role: leaf
    device_type: sw-osfp
    count: 2
    ports:
      down: osfp{1-16}

topo:
  - from: { group: server, ports: nic }
    to: { group: t0, ports: down }
    pattern: { type: mesh, per_pair: 2 }
    cable: aec-800g
  - from: { group: t0, ports: up }
    to: { group: t1, ports: down }
    pattern: { type: mesh, per_pair: 8 }
    cable: aec-800g
`;
    const unnamedOnlySecond = `schema: dc-lab/topology@1
name: example-backend

device_set_groups:
  server:
    role: server
    device_type: sw-osfp
    count: 4
    ports:
      nic: osfp{1-4}
  t0:
    role: tor
    device_type: sw-osfp
    count: 2
    ports:
      down: osfp{1-16}
      up: osfp{17-32}
  t1:
    role: leaf
    device_type: sw-osfp
    count: 2
    ports:
      down: osfp{1-16}

topo:
  - from: { group: t0, ports: up }
    to: { group: t1, ports: down }
    pattern: { type: mesh, per_pair: 8 }
    cable: aec-800g
`;
    const unnamedSwapped = `schema: dc-lab/topology@1
name: example-backend

device_set_groups:
  server:
    role: server
    device_type: sw-osfp
    count: 4
    ports:
      nic: osfp{1-4}
  t0:
    role: tor
    device_type: sw-osfp
    count: 2
    ports:
      down: osfp{1-16}
      up: osfp{17-32}
  t1:
    role: leaf
    device_type: sw-osfp
    count: 2
    ports:
      down: osfp{1-16}

topo:
  - from: { group: t0, ports: up }
    to: { group: t1, ports: down }
    pattern: { type: mesh, per_pair: 8 }
    cable: aec-800g
  - from: { group: server, ports: nic }
    to: { group: t0, ports: down }
    pattern: { type: mesh, per_pair: 2 }
    cable: aec-800g
`;
    const bothPicks = { [linkPickKey('link 1')]: 'acme-aec800-1m', [linkPickKey('link 2')]: 'acme-aec800-3m' };
    expect(reconcileTopoBomItems(unnamedTwo, unnamedOnlySecond, bothPicks)).toEqual({
      [linkPickKey('link 1')]: 'acme-aec800-3m',
    });
    expect(reconcileTopoBomItems(unnamedTwo, unnamedOnlySecond, { [linkPickKey('link 1')]: 'acme-aec800-1m' })).toBeUndefined();
    expect(reconcileTopoBomItems(unnamedTwo, unnamedSwapped, bothPicks)).toEqual({
      [linkPickKey('link 1')]: 'acme-aec800-3m',
      [linkPickKey('link 2')]: 'acme-aec800-1m',
    });
    expect(reconcileTopoBomItems(unnamedTwo, renameGroup(unnamedTwo, 't0', 'tor'), bothPicks)).toEqual(bothPicks);
    expect(reconcileTopoBomItems(unnamedTwo, setLinkField(unnamedTwo, 0, ['pattern', 'per_pair'], 4), bothPicks)).toEqual(
      bothPicks,
    );
    expect(reconcileTopoBomItems(unnamedTwo, deleteGroup(unnamedTwo, 'server'), bothPicks)).toEqual({
      [linkPickKey('link 1')]: 'acme-aec800-3m',
    });

    const identicalTwo = `device_set_groups:
  a: { role: tor, count: 2, device_type: sw-osfp, ports: { p: osfp{1-16} } }
  b: { role: leaf, count: 2, device_type: sw-osfp, ports: { p: osfp{1-16} } }
topo:
  - { from: { group: a, ports: p }, to: { group: b, ports: p }, pattern: { type: mesh, per_pair: 2 }, cable: aec-800g }
  - { from: { group: a, ports: p }, to: { group: b, ports: p }, pattern: { type: mesh, per_pair: 2 }, cable: aec-800g }
`;
    const del0 = deleteLink(identicalTwo, 0);
    const del1 = deleteLink(identicalTwo, 1);
    expect(del0).toBe(del1);
    expect(reconcileTopoBomItems(identicalTwo, del0, bothPicks, { kind: 'delete', indices: [0] })).toEqual({
      [linkPickKey('link 1')]: 'acme-aec800-3m',
    });
    expect(reconcileTopoBomItems(identicalTwo, del1, bothPicks, { kind: 'delete', indices: [1] })).toEqual({
      [linkPickKey('link 1')]: 'acme-aec800-1m',
    });
  });
});

function makeSharedCageLib() {
  const swQsfpdd = device({
    id: 'sw-32x400g',
    name: '32x400G QSFP-DD Switch',
    category: 'switch',
    height: { units: 1 },
    power: { typicalW: 0, maxW: 0 },
    ports: [
      portGroup({
        id: 'qsfpdd',
        label: 'QSFP-DD',
        formFactor: 'QSFP-DD',
        count: 32,
        speedGbps: 400,
        lanes: 8,
        rows: 2,
        breakoutModes: ['2x200G', '4x100G', '8x50G'],
      }),
    ],
  });
  const swOsfp = device({
    id: 'sw-64x800g',
    name: '64x800G OSFP Switch',
    category: 'switch',
    height: { units: 2 },
    power: { typicalW: 1600, maxW: 2800 },
    ports: [
      portGroup({
        id: 'osfp',
        label: 'OSFP',
        formFactor: 'OSFP',
        heatSink: 'IHS',
        count: 64,
        speedGbps: 800,
        lanes: 8,
        rows: 4,
        breakoutModes: ['2x400G', '4x200G', '8x100G'],
      }),
    ],
    breakoutProfiles: [
      { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
      {
        id: 'all-2x400g',
        name: 'All 2x400G, 2xDR4',
        groupDefaults: { osfp: { mode: '2x400G', reach: '2xDR4' } },
        overrides: {},
      },
    ],
  });
  const dr4Sku: ItemVariant = {
    id: 'sku-2xdr4-16w',
    name: 'Acme 2xDR4+',
    target: 'optic',
    itemId: 'osfp-800g-2xdr4-ihs',
    vendor: 'Acme',
    model: 'SKU-2XDR4',
    properties: {},
    specs: { typicalW: 16 },
  };
  const fr4Sku: ItemVariant = {
    id: 'sku-2xfr4-15w',
    name: 'Acme 2xFR4',
    target: 'optic',
    itemId: 'osfp-800g-2xfr4-ihs',
    vendor: 'Acme',
    model: 'SKU-2XFR4',
    properties: {},
    specs: { typicalW: 15 },
  };
  return {
    swQsfpdd,
    swOsfp,
    lib: library({ devices: [swQsfpdd, swOsfp], variants: [dr4Sku, fr4Sku] }),
  };
}

describe('estimateTopoBom and unifiedTopoBomToCsv for shared-cage breakout pools', () => {
  it('counts inherited shared-cage transceivers, preserves valid pools on mismatch, deduplicates partial overlap, and handles unset pools', () => {
    const { swQsfpdd, swOsfp, lib } = makeSharedCageLib();
    const stripedPod = `schema: dc-lab/topology@1
name: pod-shared
device_set_groups:
  server:
    role: server
    count: 8
    device_type: ${swQsfpdd.id}
    ports: { nic: qsfpdd1 }
  t0:
    role: tor
    count: 2
    device_type: ${swOsfp.id}
    ports:
      down: osfp{1-4}a
      up:
        ports: osfp{1-4}b
        optic: osfp-800g-2xdr4-ihs
  spine:
    role: spine
    count: 1
    device_type: ${swQsfpdd.id}
    ports:
      down: { ports: "qsfpdd{1-8}", optic: qsfpdd-400g-dr4 }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: round-robin, per_pair: 1 } }
  - { name: t0-spine, from: { group: t0, ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 4 }, cable: mpo12-smf }
`;
    const v = parseVirtual(stripedPod);
    const hw = topoHardware(lib, v);
    const bom = estimateTopoBom(lib, v, {}, hw);
    const t0Est = bom.groups.find((g) => g.group.name === 't0')!;
    expect(t0Est.profileName).toBe('All 2x400G, 2xDR4');
    expect(t0Est.pools).toEqual([
      {
        pool: 'down',
        ports: 4,
        speedGbps: 400,
        cages: 4,
        exact: true,
        optics: [{ opticId: 'osfp-800g-2xdr4-ihs', perDevice: 4, total: 8 }],
      },
      { pool: 'up', ports: 4, speedGbps: 400, cages: 0, exact: true, optics: [] },
    ]);
    expect(bom.lines.map((l) => [l.key, l.qty, l.notes[0]])).toEqual([
      [`device:${swQsfpdd.id}`, 9, 'server 8 + spine 1'],
      [`device:${swOsfp.id}`, 2, 't0 2'],
      ['optic:osfp-800g-2xdr4-ihs', 8, 't0 down 2 × 4'],
      ['optic:qsfpdd-400g-dr4', 8, 'spine down 1 × 8'],
    ]);

    const bomWithSku = estimateTopoBom(
      lib,
      v,
      { items: { 'osfp-800g-2xdr4-ihs': 'sku-2xdr4-16w', 'osfp-800g-2xfr4-ihs': 'sku-2xfr4-15w' } },
      hw,
    );
    expect(bomWithSku.lines.find((l) => l.key === 'optic:osfp-800g-2xdr4-ihs')).toMatchObject({
      qty: 8,
      unitW: 16,
      notes: ['t0 down 2 × 4'],
    });

    const badDown = setGroupField(stripedPod, 't0', ['ports', 'down'], { ports: 'osfp{1-4}a', optic: 'qsfpdd-400g-dr4' }, { block: true });
    const vBadDown = parseVirtual(badDown);
    const bomBadDown = estimateTopoBom(lib, vBadDown, {}, topoHardware(lib, vBadDown));
    expect(bomBadDown.groups.find((g) => g.group.name === 't0')!.pools).toEqual([
      { pool: 'down', ports: 4, speedGbps: 400, cages: 0, exact: true, optics: [] },
      {
        pool: 'up',
        ports: 4,
        speedGbps: 400,
        cages: 4,
        exact: true,
        optics: [{ opticId: 'osfp-800g-2xdr4-ihs', perDevice: 4, total: 8 }],
      },
    ]);
    expect(bomBadDown.lines.find((l) => l.key === 'optic:osfp-800g-2xdr4-ihs')?.qty).toBe(8);
    expect(bomBadDown.cableBom[1]!.qty).toBe(8);

    const partialOverlap = parseVirtual(`device_set_groups:
  server: { role: server, count: 16, device_type: ${swQsfpdd.id}, ports: { nic: qsfpdd1 } }
  t0:
    role: tor
    count: 2
    device_type: ${swOsfp.id}
    ports:
      down: osfp{1-8}a
      up: { ports: "osfp{1-4}b", optic: osfp-800g-2xdr4-ihs }
  spine: { role: spine, count: 1, device_type: ${swQsfpdd.id}, ports: { down: { ports: "qsfpdd{1-8}", optic: qsfpdd-400g-dr4 } } }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: round-robin, per_pair: 1 } }
  - { name: t0-spine, from: { group: t0, ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 4 }, cable: mpo12-smf }
`);
    const partialBom = estimateTopoBom(lib, partialOverlap, {});
    expect(partialBom.groups[1]!.pools).toEqual([
      { pool: 'down', ports: 8, speedGbps: 400, cages: 4, exact: true, optics: [] },
      {
        pool: 'up',
        ports: 4,
        speedGbps: 400,
        cages: 4,
        exact: true,
        optics: [{ opticId: 'osfp-800g-2xdr4-ihs', perDevice: 4, total: 8 }],
      },
    ]);

    const bothUnset = setGroupField(stripedPod, 't0', ['ports', 'up'], 'osfp{1-4}b');
    const vBothUnset = parseVirtual(bothUnset.replace('    cable: mpo12-smf\n', ''));
    expect(estimateTopoBom(lib, vBothUnset, {}).groups[1]!.pools.map((p) => [p.pool, p.cages, p.optics.length])).toEqual([
      ['down', 4, 0],
      ['up', 0, 0],
    ]);
  });

  it('excludes conflicting optics and cables from BOM/CSV and bills aligned or DAC-free links cleanly', () => {
    const { swQsfpdd, swOsfp, lib } = makeSharedCageLib();
    const conflictingYaml = `device_set_groups:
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
    const v = parseVirtual(conflictingYaml);
    const hw = topoHardware(lib, v);
    const bom = estimateTopoBom(lib, v, {}, hw);
    expect(bom.lines.map((l) => [l.key, l.qty, l.notes[0]])).toEqual([
      [`device:${swQsfpdd.id}`, 9, 'server 8 + spine 1'],
      [`device:${swOsfp.id}`, 2, 't0 2'],
      ['optic:qsfpdd-400g-dr4', 8, 'server nic 8 × 1'],
      ['optic:osfp-800g-2xdr4-ihs', 8, 't0 down 2 × 4'],
      ['optic:qsfpdd-400g-fr4', 8, 'spine down 1 × 8'],
    ]);
    expect(bom.lines.find((l) => l.key === 'optic:osfp-800g-2xfr4-ihs')).toBeUndefined();
    expect(bom.cableBom.map((r) => [r.link, r.cableId, r.qty, r.totalW])).toEqual([
      ['server-t0', 'mpo12-smf', 8, 0],
      ['t0-spine', 'lc-smf', 0, 0],
    ]);

    const bomCsv = unifiedTopoBomToCsv(lib, bom);
    expect(bomCsv).not.toContain('800G OSFP 2xFR4 IHS');
    expect(bomCsv).not.toContain('LC to LC SMF duplex patch (2F)');
    expect(bomCsv).toContain(
      '"MPO-12F to MPO-12F SMF patch (12F, Type B)",Cable,"Generic MPO-12F to MPO-12F SMF patch (12F, Type B)",8,server-t0 8,0,0',
    );

    const alignedYaml = conflictingYaml
      .replace('optic: osfp-800g-2xfr4-ihs', 'optic: osfp-800g-2xdr4-ihs')
      .replace('optic: qsfpdd-400g-fr4', 'optic: qsfpdd-400g-dr4')
      .replace('cable: lc-smf', 'cable: mpo12-smf');
    const vAligned = parseVirtual(alignedYaml);
    const hwAligned = topoHardware(lib, vAligned);
    expect(hardwareProblems(lib, vAligned, hwAligned)).toEqual([]);
    const alignedBom = estimateTopoBom(lib, vAligned, {}, hwAligned);
    expect(alignedBom.lines.find((l) => l.key === 'optic:osfp-800g-2xdr4-ihs')?.qty).toBe(8);
    expect(alignedBom.cableBom.map((r) => r.qty)).toEqual([8, 8]);

    const untypedConflict = parseVirtual(`device_set_groups:
  t0: { role: tor, count: 2, ports: { down: { ports: "osfp{1-2}a", optic: osfp-800g-2xdr4-ihs }, up: { ports: "osfp{1-2}b", optic: osfp-800g-2xfr4-ihs } } }
  spine: { role: spine, count: 1, ports: { down: { ports: "p{1-4}", optic: qsfpdd-400g-fr4 } } }
topo:
  - { name: t0-spine, from: { group: t0, ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 2 }, cable: lc-smf }
`);
    expect(estimateTopoBom(lib, untypedConflict, {}).cableBom[0]!.qty).toBe(0);

    const vDac = parseVirtual(`device_set_groups:
  server: { role: server, count: 1, device_type: ${swOsfp.id}, ports: { nic: osfp1a } }
  t0: { role: tor, count: 1, device_type: ${swOsfp.id}, ports: { down: osfp1a, up: { ports: osfp1b, optic: osfp-800g-2xdr4-ihs } } }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: dac-800g }
`);
    expect(estimateTopoBom(lib, vDac, {}).cableBom[0]!.qty).toBe(0);
  });

  it('bills all occupied shared-cage transceivers when an un-opted sibling pool uses more cages, across reversed order, upper-bound fill, and 0-link opted pool', () => {
    const { swQsfpdd, swOsfp, lib } = makeSharedCageLib();
    const oversubPodYaml = `schema: dc-lab/topology@1
name: oversub-pod
device_set_groups:
  server:
    role: server
    count: 8
    device_type: ${swQsfpdd.id}
    ports: { nic: { ports: "p{1-2}", optic: qsfpdd-400g-dr4 } }
  t0:
    role: tor
    count: 2
    device_type: ${swOsfp.id}
    ports:
      down: etp{1-4}a
      up:
        ports: etp{1-4}b
        optic: osfp-800g-2xdr4-ihs
  spine:
    role: spine
    count: 2
    device_type: ${swQsfpdd.id}
    ports: { down: { ports: "p{1-2}", optic: qsfpdd-400g-dr4 } }
topo:
  - name: server-t0
    from: { group: server, ports: nic }
    to:   { group: t0,     ports: down }
    pattern: { type: round-robin, per_pair: 1 }
    cable: mpo12-smf
  - name: t0-spine
    from: { group: t0,    ports: up }
    to:   { group: spine, ports: down }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo12-smf
`;
    const v = parseVirtual(oversubPodYaml);
    const hw = topoHardware(lib, v);
    expect(hardwareProblems(lib, v, hw)).toEqual([]);

    const settings = { items: { 'osfp-800g-2xdr4-ihs': 'sku-2xdr4-16w' } };
    const bom = estimateTopoBom(lib, v, settings, hw);
    expect(bom.groups.find((g) => g.group.name === 't0')!.pools).toEqual([
      {
        pool: 'down',
        ports: 4,
        speedGbps: 400,
        cages: 4,
        exact: true,
        optics: [{ opticId: 'osfp-800g-2xdr4-ihs', perDevice: 4, total: 8 }],
      },
      { pool: 'up', ports: 2, speedGbps: 400, cages: 0, exact: true, optics: [] },
    ]);
    expect(bom.lines.map((l) => [l.key, l.qty, l.unitW, l.notes[0]])).toEqual([
      [`device:${swQsfpdd.id}`, 10, 0, 'server 8 + spine 2'],
      [`device:${swOsfp.id}`, 2, 1600, 't0 2'],
      ['optic:qsfpdd-400g-dr4', 12, 0, 'server nic 8 × 1 + spine down 2 × 2'],
      ['optic:osfp-800g-2xdr4-ihs', 8, 16, 't0 down 2 × 4'],
    ]);
    expect(unifiedTopoBomToCsv(lib, bom).split('\n')).toEqual([
      'Item,Category,Vendor / Model (PN),Qty,Derivation,Power/pcs,Total W',
      '32x400G QSFP-DD Switch,Switch,Generic 32x400G QSFP-DD Switch,10,server 8 + spine 2,0,0',
      '64x800G OSFP Switch,Switch,Generic 64x800G OSFP Switch,2,t0 2,1600,3200',
      '400G QSFP-DD DR4,Optic,Generic 400G QSFP-DD DR4,12,server nic 8 × 1 + spine down 2 × 2,0,0',
      '800G OSFP 2xDR4+ IHS,Optic,Acme SKU-2XDR4,8,t0 down 2 × 4,16,128',
      '"MPO-12F to MPO-12F SMF patch (12F, Type B)",Cable,"Generic MPO-12F to MPO-12F SMF patch (12F, Type B)",12,server-t0 8 + t0-spine 4,0,0',
    ]);

    const upFirstYaml = oversubPodYaml.replace(
      `    ports:\n      down: etp{1-4}a\n      up:\n        ports: etp{1-4}b\n        optic: osfp-800g-2xdr4-ihs`,
      `    ports:\n      up:\n        ports: etp{1-4}b\n        optic: osfp-800g-2xdr4-ihs\n      down: etp{1-4}a`,
    );
    const vUpFirst = parseVirtual(upFirstYaml);
    const bomUpFirst = estimateTopoBom(lib, vUpFirst, settings, topoHardware(lib, vUpFirst));
    expect(bomUpFirst.groups.find((g) => g.group.name === 't0')!.pools).toEqual([
      {
        pool: 'up',
        ports: 2,
        speedGbps: 400,
        cages: 2,
        exact: true,
        optics: [{ opticId: 'osfp-800g-2xdr4-ihs', perDevice: 2, total: 4 }],
      },
      {
        pool: 'down',
        ports: 4,
        speedGbps: 400,
        cages: 2,
        exact: true,
        optics: [{ opticId: 'osfp-800g-2xdr4-ihs', perDevice: 2, total: 4 }],
      },
    ]);
    expect(bomUpFirst.lines.find((l) => l.key === 'optic:osfp-800g-2xdr4-ihs')).toMatchObject({
      qty: 8,
      unitW: 16,
      notes: ['t0 up 2 × 2 + t0 down 2 × 2'],
    });

    const vMeshDown = parseVirtual(setLinkField(oversubPodYaml, 0, ['pattern', 'type'], 'mesh'));
    const bomMeshDown = estimateTopoBom(lib, vMeshDown, {}, topoHardware(lib, vMeshDown));
    expect(bomMeshDown.groups.find((g) => g.group.name === 't0')!.pools).toEqual([
      {
        pool: 'down',
        ports: 4,
        speedGbps: 400,
        cages: 4,
        exact: false,
        optics: [{ opticId: 'osfp-800g-2xdr4-ihs', perDevice: 4, total: 8 }],
      },
      { pool: 'up', ports: 2, speedGbps: 400, cages: 0, exact: true, optics: [] },
    ]);

    const downOnlyYaml = oversubPodYaml.replace(
      `  - name: t0-spine\n    from: { group: t0,    ports: up }\n    to:   { group: spine, ports: down }\n    pattern: { type: mesh, per_pair: 1 }\n    cable: mpo12-smf\n`,
      '',
    );
    const vDownOnly = parseVirtual(downOnlyYaml);
    const hwDownOnly = topoHardware(lib, vDownOnly);
    expect(hardwareProblems(lib, vDownOnly, hwDownOnly)).toEqual([]);
    expect(estimateTopoBom(lib, vDownOnly, {}, hwDownOnly).lines.find((l) => l.key === 'optic:osfp-800g-2xdr4-ihs')).toMatchObject({
      qty: 8,
      notes: ['t0 down 2 × 4'],
    });
  });
});
