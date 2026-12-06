import { describe, expect, it } from 'vitest';
import { device, library, portGroup } from '../../test/builders';
import { DEVICE_TEMPLATES } from '../device/templates';
import type { BreakoutProfile, PortSetting } from '../device/types';
import type { CableMedia } from '../optics/types';
import { estimateTopoBom } from './bom';
import { expandTopoConnections } from './connections';
import {
  cageOf,
  compatibleLinkCables,
  dataPorts,
  hardwareProblems,
  isTopoGroupDevice,
  orientLinkCable,
  planLinkCables,
  topoHardware,
} from './hardware';
import { parseVirtual, type VirtualTopo } from './virtual';

const O = 'osfp-800g-2xdr4-ihs';
const Q = 'qsfp112-400g-dr4';

const profile = (
  id: string,
  name: string,
  groupDefaults: Record<string, PortSetting>,
  overrides: Record<string, PortSetting> = {},
): BreakoutProfile => ({ id, name, groupDefaults, overrides });

const cages = (from: number, to: number, s: PortSetting) =>
  Object.fromEntries(Array.from({ length: to - from + 1 }, (_, i) => [`osfp/${from + i}`, s]));

function makeOsfpSwitch(id: string, count = 64, breakoutProfiles?: BreakoutProfile[]) {
  return device({
    id,
    name: `${count}x800G OSFP Switch`,
    category: 'switch',
    ports: [
      portGroup({
        id: 'osfp',
        label: 'OSFP',
        formFactor: 'OSFP',
        heatSink: 'IHS',
        count,
        speedGbps: 800,
        lanes: 8,
        breakoutModes: ['2x400G', '4x200G', '8x100G'],
      }),
    ],
    breakoutProfiles: breakoutProfiles ?? [
      profile('default', 'Default', {}),
      profile('w2', 'All 2x400G', { osfp: { mode: '2x400G', opticId: O } }),
      profile('w8', 'All 8x100G', { osfp: { mode: '8x100G', opticId: O } }),
      profile('n800', 'All 1x800G', { osfp: { opticId: O } }),
      profile('u2', 'Uplinks 2x400G', {}, cages(5, 8, { mode: '2x400G', opticId: O })),
      profile(
        'd4',
        'Down 4x200G, up 2x400G',
        {},
        { ...cages(1, 4, { mode: '4x200G', opticId: O }), ...cages(5, 8, { mode: '2x400G', opticId: O }) },
      ),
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

function makeQsfp28Switch(id = 'sw-qsfp28', count = 32) {
  return device({
    id,
    name: `${count}x100G QSFP28 Switch`,
    category: 'switch',
    ports: [
      portGroup({
        id: 'qsfp28',
        label: 'QSFP28',
        formFactor: 'QSFP28',
        count,
        speedGbps: 100,
        lanes: 4,
        breakoutModes: ['4x25G'],
      }),
    ],
  });
}

function makeQsfpddSwitch(id = 'sw-qsfpdd', breakoutProfiles?: BreakoutProfile[]) {
  return device({
    id,
    name: '32x400G QSFP-DD Switch',
    category: 'switch',
    ports: [
      portGroup({
        id: 'qsfpdd',
        label: 'QSFP-DD',
        formFactor: 'QSFP-DD',
        count: 32,
        speedGbps: 400,
        lanes: 8,
        breakoutModes: ['2x200G', '4x100G'],
      }),
    ],
    breakoutProfiles: breakoutProfiles ?? [
      profile('default', 'Default', {}),
      profile('q2', 'All 2x200G', { qsfpdd: { mode: '2x200G' } }),
    ],
  });
}

function makeRj45Switch(id = 'sw-oob') {
  return device({
    id,
    name: 'OOB Switch',
    category: 'switch',
    ports: [
      portGroup({
        id: 'copper',
        label: 'RJ45',
        formFactor: 'RJ45',
        count: 48,
        speedGbps: 1,
        lanes: 1,
      }),
    ],
  });
}

describe('topology hardware matching and cable compatibility', () => {
  const sw64 = makeOsfpSwitch('sw-osfp', 64);
  const sw400Only = makeOsfpSwitch('sw-osfp-2x400', 32, [
    profile('default', 'Default', {}),
    profile('w2', 'All 2x400G', { osfp: { mode: '2x400G', opticId: O } }),
  ]);
  const gpu = makeGpuServer('srv-gpu');
  const qsfp28Sw = makeQsfp28Switch('sw-qsfp28', 64);
  const oobSw = makeRj45Switch('sw-oob');
  const lib = library({ devices: [sw64, sw400Only, gpu, qsfp28Sw, oobSw] });

  const matched = (vv: VirtualTopo) => Object.fromEntries([...topoHardware(lib, vv)].map(([n, h]) => [n, h.profile?.name]));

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

  it('maps pool ports by port group id or sequential data port number', () => {
    const hw = topoHardware(lib, baseTopo);
    expect(hw.get('s')!.ports.get('fe2b')).toMatchObject({ cage: 'fe/2', mode: '4x100G', fanout: 4, speedGbps: 100 });
    expect(hw.get('t')!.ports.get('etp3b')).toMatchObject({ cage: 'osfp/3', mode: '8x100G', fanout: 8, speedGbps: 100 });

    const w = parseVirtual('device_set_groups:\n  g: { role: g, count: 1, device_type: srv-gpu, ports: { a: p9, b: nic8 } }\n');
    expect([...topoHardware(lib, w).get('g')!.ports].map(([n, p]) => [n, p.cage])).toEqual([
      ['p9', 'fe/1'],
      ['nic8', 'nic/8'],
    ]);
  });

  it('matches each group to a breakout profile with both link ends at one speed', () => {
    expect(matched(baseTopo)).toEqual({ s: 'All 4x100G', t: 'All 8x100G', u: 'All 8x100G' });
    expect(hardwareProblems(lib, baseTopo)).toEqual([]);

    const alone = parseVirtual('device_set_groups:\n  x: { role: x, count: 1, device_type: sw-osfp, ports: { up: etp{5-8}{a,b} } }\n');
    expect(matched(alone)).toEqual({ x: 'Uplinks 2x400G' });

    const withBuiltinProfile = library({
      builtin: {
        devices: [
          makeOsfpSwitch('builtin-sw', 64, [profile('default', 'Default', {})]),
          makeQsfp28Switch('builtin-sw-plain', 32),
        ],
      },
      builtinProfiles: {
        'builtin-sw': {
          defaultProfileId: 'all-2x400g',
          breakoutProfiles: [
            profile('default', 'Default', {}),
            profile('all-2x400g', 'All 2x400G, 2xDR4', { osfp: { mode: '2x400G', reach: '2xDR4' } }),
          ],
        },
      },
    });
    const bpTopo = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 2
    device_type: builtin-sw
    ports:
      down: { ports: "etp{33-64}{a,b}", optic: ${O} }
      up: { ports: "etp{1-32}{a,b}" }
`);
    const bpHw = topoHardware(withBuiltinProfile, bpTopo).get('t0')!;
    expect(hardwareProblems(withBuiltinProfile, bpTopo)).toEqual([]);
    expect([bpHw.profile?.name, bpHw.ports.get('etp33b')?.cage, bpHw.ports.get('etp33b')?.speedGbps]).toEqual([
      'All 2x400G, 2xDR4',
      'osfp/33',
      400,
    ]);
  });

  it('requires pool optics to match cage mode and speed', () => {
    const w = parseVirtual(`device_set_groups:
  a: { role: a, count: 1, device_type: srv-gpu, ports: { p: { ports: fe1, optic: qsfp56-200g-dr4 } } }
  b: { role: b, count: 1, device_type: srv-gpu, ports: { p: { ports: fe1, optic: qsfp28-100g-psm4 } } }
  k: { role: k, count: 1, device_type: sw-osfp, ports: { p: { ports: etp1{a,b}, optic: osfp-1600g-2xdr4-ihs } } }
`);
    expect(matched(w).a).toBe('All 1x200G');
    expect(hardwareProblems(lib, w).map((p) => p.message)).toEqual([
      'group b: no breakout profile of GPU Server gives its ports ("Default": p has 100G optics, fe/1 runs 1x400G; "All 4x100G": no port fe1; "All 1x200G": p has 100G optics, fe/1 runs 1x200G)',
      `group k: pool p: ${lib.optics.get('osfp-1600g-2xdr4-ihs')!.name} is 1.6T, the OSFP cages 800G`,
    ]);
  });

  it('validates pool optics and two-ended link cables across fiber, DAC/AEC, Cat6A, breakout, and mismatches', () => {
    const w = parseVirtual(`device_set_groups:
  a:
    role: a
    count: 1
    device_type: sw-osfp
    ports:
      p1: { ports: etp1, optic: nope }
      p2: { ports: etp2, optic: ${Q} }
      p3: { ports: etp3, optic: osfp-800g-2xdr4 }
      p4: etp4
      p5: { ports: etp5, optic: ${O} }
      p6: etp6
      p7: { ports: etp7, optic: ${O} }
      p8: etp8
  b:
    role: b
    count: 1
    device_type: sw-osfp
    ports:
      p4: etp4
      p5: etp5
      p6: { ports: etp6, optic: ${O} }
      p7: { ports: etp7, optic: ${O} }
      p8: etp8
topo:
  - { name: l-unknown, from: { group: a, ports: p4 }, to: { group: b, ports: p4 }, pattern: { type: mesh, per_pair: 1 }, cable: nope }
  - { name: l-power,   from: { group: a, ports: p4 }, to: { group: b, ports: p4 }, pattern: { type: mesh, per_pair: 1 }, cable: power-c13-c14 }
  - { name: l-console, from: { group: a, ports: p4 }, to: { group: b, ports: p4 }, pattern: { type: mesh, per_pair: 1 }, cable: async-octal-68pin-8xrj45 }
  - { name: l-dac-opt, from: { group: a, ports: p5 }, to: { group: b, ports: p5 }, pattern: { type: mesh, per_pair: 1 }, cable: dac-800g }
  - { name: l-no-opt,  from: { group: a, ports: p6 }, to: { group: b, ports: p6 }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-smf }
  - { name: l-bad-con, from: { group: a, ports: p7 }, to: { group: b, ports: p7 }, pattern: { type: mesh, per_pair: 1 }, cable: lc-smf }
  - { name: l-bad-bo,  from: { group: a, ports: p7 }, to: { group: b, ports: p7 }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-4xlc-smf-breakout }
  - { name: l-bad-dac, from: { group: a, ports: p8 }, to: { group: b, ports: p8 }, pattern: { type: mesh, per_pair: 1 }, cable: dac-400g-qsfpdd-2x200g }
`);
    const name = (id: string) => lib.optics.get(id)?.name ?? lib.cableMedia.get(id)!.name;
    expect(hardwareProblems(lib, w).map((p) => p.message).filter((m) => !m.startsWith('group a: no breakout profile'))).toEqual([
      'group a: pool p1 optic "nope" is not in Optics & Cables',
      `group a: pool p2: ${name(Q)} does not fit the OSFP cages`,
      `group a: pool p3: ${name('osfp-800g-2xdr4')} is RHS, the OSFP cages IHS`,
      'l-unknown: cable "nope" is not in Optics & Cables',
      `l-power: ${name('power-c13-c14')} is not a data cable`,
      `l-console: ${name('async-octal-68pin-8xrj45')} is not a data cable`,
      `l-dac-opt: ${name('dac-800g')} plugs into the cage itself, so a p5 takes no optic`,
      `l-no-opt: ${name('mpo12-smf')} needs an optic in a p6`,
      `l-bad-con: ${name('lc-smf')} does not fit ${name(O)} on a p7`,
      `l-bad-bo: ${name('mpo12-4xlc-smf-breakout')} does not fit ${name(O)} on b p7`,
      `l-bad-dac: ${name('dac-400g-qsfpdd-2x200g')} does not plug into the OSFP cages of a p8`,
    ]);

    const valid = parseVirtual(`device_set_groups:
  sw1: { role: leaf, count: 1, device_type: sw-osfp, ports: { p: etp1 } }
  sw2: { role: spine, count: 1, device_type: sw-osfp, ports: { p: etp1 } }
  oob1: { role: oob, count: 1, device_type: sw-oob, ports: { c: copper{1-2} } }
  oob2: { role: oob, count: 1, device_type: sw-oob, ports: { c: copper{1-2} } }
  mpo_sw: { role: agg, count: 1, device_type: sw-osfp, ports: { d1: { ports: etp1{a-d}, optic: ${O} }, d2: { ports: etp2{a-d}, optic: ${O} } } }
  lc_sw:  { role: tor, count: 4, device_type: sw-qsfp28, ports: { u1: { ports: etp1, optic: qsfp28-100g-dr }, u2: { ports: etp2, optic: qsfp28-100g-dr } } }
topo:
  - { name: dac-link, from: { group: sw1, ports: p }, to: { group: sw2, ports: p }, pattern: { type: mesh, per_pair: 1 }, cable: aec-800g }
  - { name: rj-link,  from: { group: oob1, ports: c }, to: { group: oob2, ports: c }, pattern: { type: round-robin, per_pair: 2 }, cable: cat6a }
  - { name: bo-ab,    from: { group: mpo_sw, ports: d1 }, to: { group: lc_sw, ports: u1 }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-4xlc-smf-breakout }
  - { name: bo-ba,    from: { group: lc_sw, ports: u2 }, to: { group: mpo_sw, ports: d2 }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-4xlc-smf-breakout }
`);
    expect(valid.problems).toEqual([]);
    expect(hardwareProblems(lib, valid)).toEqual([]);
    expect(compatibleLinkCables(lib, valid, valid.links[0]).map((c) => c.id).sort()).toEqual([
      'aec-800g',
      'aoc-800g',
      'dac-800g',
    ]);
    expect(compatibleLinkCables(lib, valid, valid.links[1]).map((c) => c.id)).toEqual(['cat6a']);
    expect(compatibleLinkCables(lib, valid, valid.links[2]).map((c) => c.id)).toContain('mpo12-4xlc-smf-breakout');
    expect(compatibleLinkCables(lib, valid, valid.links[3]).map((c) => c.id)).toContain('mpo12-4xlc-smf-breakout');
  });

  it('orients asymmetric-count same-family shuffles to maximize links per cable in either direction', () => {
    const shuf = lib.cableMedia.get('mpo8-4x2-shuffle-smf')!;
    const shuffleTopo = parseVirtual(`device_set_groups:
  tray:
    role: compute
    count: 16
    partitions: [ { key: pod, count: 4 } ]
    device_type: srv-gpu
    ports:
      fe1: { ports: "fe1{a,b}", optic: ${Q} }
      fe2: { ports: "fe2{a,b}", optic: ${Q} }
  fe_leaf:
    role: fe-leaf
    count: 8
    partitions: [ { key: pod, count: 4 } ]
    device_type: sw-osfp
    ports:
      d1: { ports: "osfp1{a-d}", optic: ${O} }
      d2: { ports: "osfp1{e-h}", optic: ${O} }
topo:
  - { name: tray-to-leaf, from: { group: tray, key: "\${pod}", ports: fe1 }, to: { group: fe_leaf, key: "\${pod}", ports: d1 }, pattern: { type: mesh, per_pair: 1 }, cable: mpo8-4x2-shuffle-smf }
  - { name: leaf-to-tray, from: { group: fe_leaf, key: "\${pod}", ports: d2 }, to: { group: tray, key: "\${pod}", ports: fe2 }, pattern: { type: mesh, per_pair: 1 }, cable: mpo8-4x2-shuffle-smf }
`);
    expect(hardwareProblems(lib, shuffleTopo)).toEqual([]);
    const oAb = orientLinkCable(lib, shuffleTopo, shuffleTopo.links[0], shuf);
    const oBa = orientLinkCable(lib, shuffleTopo, shuffleTopo.links[1], shuf);
    expect([oAb.fromEnd.count, oAb.toEnd.count, oAb.problem]).toEqual([4, 2, undefined]);
    expect([oBa.fromEnd.count, oBa.toEnd.count, oBa.problem]).toEqual([2, 4, undefined]);
  });

  it('excludes cables on lane-speed-mismatched links and reports missing devices, ports, and unfitting profiles', () => {
    const mismatch = parseVirtual(`device_set_groups:
  sw400:
    role: leaf
    count: 1
    device_type: sw-osfp-2x400
    ports:
      dac_p: osfp1{a,b}
      opt_p: { ports: osfp2{a,b}, optic: ${O} }
  sw100:
    role: spine
    count: 1
    device_type: sw-osfp
    ports:
      dac_p: etp1{a-h}
      opt_p: { ports: etp2{a-h}, optic: ${O} }
topo:
  - { name: dac-mis, from: { group: sw400, ports: dac_p }, to: { group: sw100, ports: dac_p }, pattern: { type: round-robin, per_pair: 2 }, cable: aec-800g }
  - { name: opt-mis, from: { group: sw400, ports: opt_p }, to: { group: sw100, ports: opt_p }, pattern: { type: round-robin, per_pair: 2 }, cable: mpo12-smf }
`);
    expect(compatibleLinkCables(lib, mismatch, mismatch.links[0])).toEqual([]);
    expect(compatibleLinkCables(lib, mismatch, mismatch.links[1])).toEqual([]);
    expect(orientLinkCable(lib, mismatch, mismatch.links[0], lib.cableMedia.get('aec-800g')!).problem).toBe(
      'dac-mis: sw400 dac_p runs 400G, sw100 dac_p 100G',
    );
    expect(hardwareProblems(lib, mismatch).map((p) => p.message)).toEqual([
      'dac-mis: sw400 dac_p runs 400G, sw100 dac_p 100G',
      'opt-mis: sw400 opt_p runs 400G, sw100 opt_p 100G',
    ]);

    const bad = parseVirtual(`device_set_groups:
  z: { role: z, count: 1, device_type: sw-osfp, ports: { p: etp1{a-p} } }
  c: { role: c, count: 1, device_type: sw-osfp, ports: { p: etp{64-66}, q: mgmt } }
  y: { role: y, count: 1, device_type: no-such-device, ports: { p: q1 } }
  a: { role: a, count: 2, device_type: srv-gpu, ports: { nic: { ports: fe1, optic: ${Q} } } }
  b: { role: b, count: 1, device_type: sw-osfp, ports: { d: etp1{a-h} } }
topo:
  - { name: ab, from: { group: a, ports: nic }, to: { group: b, ports: d }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(hardwareProblems(lib, bad).map((p) => p.message)).toEqual([
      'group z: no breakout profile of 64x800G OSFP Switch gives its ports ("Default", "All 1x800G", "Uplinks 2x400G": no port etp1a; "All 2x400G": no port etp1c; "All 8x100G": no port etp1i; "Down 4x200G, up 2x400G": no port etp1e)',
      'group c: pool p names etp65 (and 1 more), 64x800G OSFP Switch has no such port (64 data ports)',
      'group c: pool q port mgmt has no port number',
      'group y: device type "no-such-device" is not in the Devices module',
      'ab: a nic runs 200G, b d 100G',
    ]);
  });

  it('validates physical receptacle fanout across 4x4/2x2/1x1 shuffles, dual receptacles, LC breakout, DAC breakout, and unresolved peers', () => {
    const femaleStraightTrunk: CableMedia = {
      schema: 'dc-lab/cable@1',
      id: 'mpo8f-20x20-trunk-smf',
      name: '20x MPO-8F to 20x MPO-8F SMF straight trunk (160F, Type B)',
      type: 'fiber-sm',
      fiberCount: 160,
      mapping: 'straight',
      polarity: 'B',
      color: '#3b82f6',
      ends: {
        a: { count: 20, connector: 'MPO-8', fibers: 8, gender: 'female' },
        b: { count: 20, connector: 'MPO-8', fibers: 8, gender: 'female' },
      },
    };
    const dualLc400g = {
      schema: 'dc-lab/optic@1' as const,
      id: 'qsfpdd-400g-4xlr-test',
      name: '400G QSFP-DD 4x100G-LR (LC)',
      packaging: 'module' as const,
      formFactor: 'QSFP-DD',
      speedGbps: 400,
      reach: '4xLR',
      fiberConnector: 'LC',
      reachM: 2000,
      powerW: 5,
    };
    const swFanout = makeOsfpSwitch('sw-osfp', 64, [
      profile('default', 'Default', {}),
      profile('w2', 'All 2x400G', { osfp: { mode: '2x400G', opticId: O } }),
      profile('w4', 'All 4x200G', { osfp: { mode: '4x200G', opticId: O } }),
      profile('w8', 'All 8x100G', { osfp: { mode: '8x100G', opticId: O } }),
    ]);
    const srvFanout = makeGpuServer('srv-gpu', [
      profile('default', 'Default', {}),
      profile('s4', 'All 4x100G', { fe: { mode: '4x100G', opticId: Q } }),
      profile('s200', 'All 1x200G', { fe: { mode: '1x200G' } }),
    ]);
    const qsfpddFanout = makeQsfpddSwitch('sw-qsfpdd', [
      profile('default', 'Default', {}),
      profile('q2', 'All 2x200G', { qsfpdd: { mode: '2x200G' } }),
      profile('q4', 'All 4x100G', { qsfpdd: { mode: '4x100G' } }),
    ]);
    const fanoutLib = library({
      devices: [swFanout, srvFanout, qsfpddFanout, qsfp28Sw],
      cableMedia: [femaleStraightTrunk],
      optics: [dualLc400g],
    });

    const mesh4x4 = (cable = '') => `device_set_groups:
  server: { role: server, count: 4, device_type: srv-gpu, ports: { nic: { ports: "fe1{a-d}", optic: ${Q} } } }
  t0: { role: tor, count: 4, device_type: sw-osfp, ports: { down: { ports: "etp1{a-d}", optic: ${O} } } }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: mesh, per_pair: 1 }${cable ? `, cable: ${cable}` : ''} }
`;
    const v4x4 = parseVirtual(mesh4x4());
    expect(compatibleLinkCables(fanoutLib, v4x4, v4x4.links[0]).map((c) => c.id)).toEqual(['mpo8-4x4-shuffle-smf']);
    expect(hardwareProblems(fanoutLib, parseVirtual(mesh4x4('mpo8-smf'))).map((p) => p.message)).toEqual([
      `server-t0: ${fanoutLib.cableMedia.get('mpo8-smf')!.name} connects 1×1 receptacles per assembly, server nic → t0 down fans out 4×4`,
    ]);
    expect(hardwareProblems(fanoutLib, parseVirtual(mesh4x4('mpo8-4x4-shuffle-smf')))).toEqual([]);

    const v2x2 = parseVirtual(`device_set_groups:
  server: { role: server, count: 2, device_type: srv-gpu, ports: { nic: { ports: "fe1{a-d}", optic: ${Q} } } }
  t0: { role: tor, count: 2, device_type: sw-osfp, ports: { down: { ports: "etp1{a-d}", optic: ${O} } } }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: mesh, per_pair: 2 } }
`);
    expect(compatibleLinkCables(fanoutLib, v2x2, v2x2.links[0]).map((c) => c.id)).toEqual(['mpo8-2x2-shuffle-smf']);
    expect(
      orientLinkCable(fanoutLib, v2x2, v2x2.links[0], fanoutLib.cableMedia.get('mpo8-4x4-shuffle-smf')!).problem,
    ).toContain('carries at most 1 lane per receptacle pair, server nic → t0 down runs 2 parallel links per pair');

    const v1x1 = parseVirtual(`device_set_groups:
  server: { role: server, count: 1, device_type: srv-gpu, ports: { nic: { ports: "fe1{a-d}", optic: ${Q} } } }
  t0: { role: tor, count: 1, device_type: sw-osfp, ports: { down: { ports: "etp1{a-d}", optic: ${O} } } }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: mesh, per_pair: 4 } }
`);
    expect(compatibleLinkCables(fanoutLib, v1x1, v1x1.links[0]).map((c) => c.id)).toEqual([
      'mpo8f-20x20-trunk-smf',
      'mpo12-smf',
      'mpo8-smf',
    ]);
    expect(
      orientLinkCable(fanoutLib, v1x1, v1x1.links[0], fanoutLib.cableMedia.get('mpo8-2x2-shuffle-smf')!).problem,
    ).toContain('carries at most 2 lanes per receptacle pair, server nic → t0 down runs 4 parallel links per pair');

    const dual2x400 = parseVirtual(`device_set_groups:
  t0: { role: tor, count: 2, device_type: sw-osfp, ports: { up: { ports: "etp1{a,b}", optic: ${O} } } }
  spine: { role: spine, count: 2, device_type: sw-osfp, ports: { down: { ports: "etp1{a,b}", optic: ${O} } } }
topo:
  - { name: t0-spine, from: { group: t0, ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-smf }
`);
    expect(hardwareProblems(fanoutLib, dual2x400)).toEqual([]);
    expect(compatibleLinkCables(fanoutLib, dual2x400, dual2x400.links[0]).map((c) => c.id)).toContain('mpo12-smf');

    const dual8x100 = parseVirtual(`device_set_groups:
  t0: { role: tor, count: 1, device_type: sw-osfp, ports: { up: { ports: "etp1{a-h}", optic: ${O} } } }
  spine: { role: spine, count: 2, device_type: sw-osfp, ports: { down: { ports: "etp1{a-d}", optic: ${O} } } }
topo:
  - { name: t0-spine, from: { group: t0, ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 4 }, cable: mpo12-smf }
`);
    expect(hardwareProblems(fanoutLib, dual8x100)).toEqual([]);
    expect(compatibleLinkCables(fanoutLib, dual8x100, dual8x100.links[0]).map((c) => c.id)).toEqual([
      'mpo8f-20x20-trunk-smf',
      'mpo12-smf',
      'mpo8-smf',
    ]);

    const boValid = parseVirtual(`device_set_groups:
  server: { role: server, count: 2, device_type: srv-gpu, ports: { nic: { ports: "fe1{a-d}", optic: ${Q} } } }
  t0: { role: tor, count: 4, device_type: sw-qsfp28, ports: { down: { ports: "etp{1-2}", optic: qsfp28-100g-dr } } }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(compatibleLinkCables(fanoutLib, boValid, boValid.links[0]).map((c) => c.id)).toEqual([
      'mpo12-4xlc-smf-breakout',
    ]);

    const boCross = parseVirtual(`device_set_groups:
  server: { role: server, count: 2, device_type: srv-gpu, ports: { nic: { ports: "fe1{a,b}", optic: ${Q} } } }
  t0: { role: tor, count: 2, device_type: sw-qsfpdd, ports: { down: { ports: "qsfpdd1{a,b}", optic: qsfpdd-400g-4xlr-test } } }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-4xlc-smf-breakout }
`);
    expect(compatibleLinkCables(fanoutLib, boCross, boCross.links[0])).toEqual([]);
    expect(hardwareProblems(fanoutLib, boCross).map((p) => p.message)).toEqual([
      `server-t0: ${fanoutLib.cableMedia.get('mpo12-4xlc-smf-breakout')!.name} connects 1×4 receptacles per assembly, server nic → t0 down fans out 2×2`,
    ]);

    const dacBreakout = parseVirtual(`device_set_groups:
  t0: { role: tor, count: 1, device_type: sw-qsfpdd, ports: { down: "qsfpdd1{a,b}" } }
  server: { role: server, count: 2, device_type: srv-gpu, ports: { nic: fe1 } }
topo:
  - { name: server-t0, from: { group: t0, ports: down }, to: { group: server, ports: nic }, pattern: { type: mesh, per_pair: 1 }, cable: dac-400g-qsfpdd-2x200g }
`);
    expect(hardwareProblems(fanoutLib, dacBreakout)).toEqual([]);
    expect(compatibleLinkCables(fanoutLib, dacBreakout, dacBreakout.links[0]).map((c) => c.id)).toEqual([
      'dac-400g-qsfpdd-2x200g',
    ]);

    const dacCross = parseVirtual(`device_set_groups:
  t0: { role: tor, count: 2, device_type: sw-qsfpdd, ports: { up: "qsfpdd1{a,b}" } }
  spine: { role: spine, count: 2, device_type: sw-qsfpdd, ports: { down: "qsfpdd1{a,b}" } }
topo:
  - { name: t0-spine, from: { group: t0, ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: dac-400g-qsfpdd }
`);
    expect(compatibleLinkCables(fanoutLib, dacCross, dacCross.links[0])).toEqual([]);
    expect(hardwareProblems(fanoutLib, dacCross).map((p) => p.message)).toEqual([
      `t0-spine: ${fanoutLib.cableMedia.get('dac-400g-qsfpdd')!.name} connects 1×1 receptacles per assembly, t0 up → spine down fans out 2×2`,
    ]);

    const dacPair1x1 = parseVirtual(`device_set_groups:
  t0: { role: tor, count: 1, device_type: sw-qsfpdd, ports: { up: "qsfpdd1{a,b}" } }
  spine: { role: spine, count: 1, device_type: sw-qsfpdd, ports: { down: "qsfpdd1{a,b}" } }
topo:
  - { name: t0-spine, from: { group: t0, ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 2 }, cable: dac-400g-qsfpdd }
`);
    expect(hardwareProblems(fanoutLib, dacPair1x1)).toEqual([]);
    expect(compatibleLinkCables(fanoutLib, dacPair1x1, dacPair1x1.links[0]).map((c) => c.id)).toContain('dac-400g-qsfpdd');

    const unresolvedPeer = parseVirtual(`device_set_groups:
  server: { role: server, count: 1, device_type: srv-gpu, ports: { nic: { ports: "fe1{a-d}", optic: ${Q} } } }
  t0: { role: tor, count: 4, ports: { down: { ports: p1, optic: qsfp28-100g-psm4 } } }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo8-smf }
`);
    expect(hardwareProblems(fanoutLib, unresolvedPeer).map((p) => p.message)).toEqual([
      `server-t0: ${fanoutLib.cableMedia.get('mpo8-smf')!.name} connects 1×1 receptacles per assembly, server nic → t0 down fans out 1×4`,
    ]);
  });

  it('filters eligible topology devices and reports endpoint pool overlaps, invalid optics, unresolved ports, and shared-cage optic conflicts', () => {
    expect(isTopoGroupDevice(sw64)).toBe(true);
    expect(isTopoGroupDevice(device({ id: 'pdu-1', category: 'pdu' }))).toBe(false);
    expect(isTopoGroupDevice(device({ id: 'cdu-1', category: 'cdu' }))).toBe(false);
    expect(isTopoGroupDevice(device({ id: 'blank-1', category: 'blanking-panel' }))).toBe(false);

    const reachSw = device({
      id: 'sw-reach',
      name: 'Reach Profile Switch',
      category: 'switch',
      ports: [
        portGroup({
          id: 'q',
          label: 'QSFP-DD',
          formFactor: 'QSFP-DD',
          count: 4,
          speedGbps: 400,
          lanes: 8,
          breakoutModes: ['4x100G'],
        }),
      ],
      breakoutProfiles: [
        profile('dr4', 'All 4x100G DR4', { q: { mode: '4x100G', reach: 'DR4' } }),
        profile('dac', 'All 1x400G DAC', { q: { reach: 'DAC' } }),
      ],
    });
    const edgeLib = library({ devices: [sw64, reachSw] });

    const reachTopo = parseVirtual(`device_set_groups:
  a: { role: leaf, count: 2, device_type: sw-reach, ports: { p: { ports: q1{a-d}, optic: qsfpdd-400g-dr4 } } }
  b: { role: spine, count: 2, device_type: sw-reach, ports: { p: q1 } }
topo:
  - { name: a-a, from: { group: a, ports: p }, to: { group: a, ports: p }, pattern: { type: mesh, per_pair: 4 } }
  - { name: b-b, from: { group: b, ports: p }, to: { group: b, ports: p }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(hardwareProblems(edgeLib, reachTopo)).toEqual([]);
    expect(compatibleLinkCables(edgeLib, reachTopo, reachTopo.links[0]).map((c) => c.id)).toContain('mpo12-smf');
    expect(compatibleLinkCables(edgeLib, reachTopo, reachTopo.links[1]).map((c) => c.id)).toContain('dac-400g-qsfpdd');

    const edgeProblemsTopo = parseVirtual(`device_set_groups:
  sw:
    role: tor
    count: 1
    device_type: sw-osfp
    ports:
      ov1: [osfp1a, osfp1a]
      bad_opt: { ports: osfp2{a,b}, optic: ${Q} }
      shared_opt: { ports: osfp3a, optic: ${O} }
      shared_plain: osfp3b
  sw_missing:
    role: tor
    count: 1
    device_type: sw-osfp
    ports:
      missing_p: osfp99
  peer:
    role: leaf
    count: 1
    device_type: sw-osfp
    ports:
      p1: osfp1{a,b}
      p2: { ports: osfp2{a,b}, optic: ${O} }
      p3: osfp3{a,b}
      p4: osfp4a
topo:
  - { name: l-overlap, from: { group: sw, ports: ov1 }, to: { group: peer, ports: p1 }, pattern: { type: mesh, per_pair: 1 }, cable: dac-800g }
  - { name: l-bad-opt, from: { group: sw, ports: bad_opt }, to: { group: peer, ports: p2 }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-smf }
  - { name: l-missing, from: { group: sw_missing, ports: missing_p }, to: { group: peer, ports: p3 }, pattern: { type: mesh, per_pair: 1 }, cable: dac-800g }
  - { name: l-shared, from: { group: sw, ports: shared_plain }, to: { group: peer, ports: p4 }, pattern: { type: mesh, per_pair: 1 }, cable: dac-800g }
`);
    const hw = topoHardware(edgeLib, edgeProblemsTopo);
    const cable = edgeLib.cableMedia.get('dac-800g')!;
    const mpo = edgeLib.cableMedia.get('mpo12-smf')!;
    expect(orientLinkCable(edgeLib, edgeProblemsTopo, edgeProblemsTopo.links[0], cable, hw).problem).toContain(
      'overlapping or duplicate ports',
    );
    expect(orientLinkCable(edgeLib, edgeProblemsTopo, edgeProblemsTopo.links[1], mpo, hw).problem).toContain(
      'is incompatible with sw bad_opt',
    );
    expect(orientLinkCable(edgeLib, edgeProblemsTopo, edgeProblemsTopo.links[2], cable, hw).problem).toContain(
      'ports do not resolve',
    );
    expect(orientLinkCable(edgeLib, edgeProblemsTopo, edgeProblemsTopo.links[3], cable, hw).problem).toBeDefined();
  });
});

describe('digit-ending port group ids and ambiguity detection', () => {
  const sw32 = device({
    id: 'sw-32x100g',
    name: '32x100G Switch',
    category: 'switch',
    ports: [
      portGroup({
        id: 'qsfp28',
        label: 'QSFP28',
        formFactor: 'QSFP28',
        count: 32,
        speedGbps: 100,
        lanes: 4,
        breakoutModes: ['4x25G'],
      }),
    ],
    breakoutProfiles: [
      profile('default', 'Default', {}),
      profile('all-4x25g', 'All 4x25G', { qsfp28: { mode: '4x25G' } }),
    ],
  });
  const srv = device({
    id: 'srv-100g',
    name: '100G Server',
    category: 'server',
    ports: [portGroup({ id: 'qsfp28', label: 'QSFP28', formFactor: 'QSFP28', count: 2, speedGbps: 100, lanes: 4 })],
  });
  const consoleSw = device({
    id: 'console-48',
    name: 'Console Server',
    category: 'switch',
    ports: [portGroup({ id: 'uplink-rj45', label: 'Uplink', formFactor: 'RJ45', count: 2, speedGbps: 1, lanes: 1 })],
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
        passThrough: { rearId: 'rc1', rearLabel: 'RC1', rearCableGender: 'male' },
      }),
      portGroup({
        id: 'fc2',
        label: 'FC2',
        formFactor: 'MPO-8',
        count: 36,
        speedGbps: 0,
        lanes: 8,
        cableGender: 'female',
        passThrough: { rearId: 'rc2', rearLabel: 'RC2', rearCableGender: 'male' },
      }),
    ],
  });
  const multiGroupSw = device({
    id: 'sw-48x25g-8x100g',
    name: '48x25G + 8x100G Switch',
    category: 'switch',
    ports: [
      portGroup({ id: 'sfp28', label: 'SFP28', formFactor: 'SFP28', count: 48, speedGbps: 25, lanes: 1 }),
      portGroup({ id: 'qsfp28', label: 'QSFP28', formFactor: 'QSFP28', count: 8, speedGbps: 100, lanes: 4 }),
    ],
  });
  const lib = library({ devices: [sw32, srv, consoleSw, mpoHousing, multiGroupSw] });

  it('resolves bare, delimited, zero-padded, and hyphenated digit-ending port group ids and rejects out-of-range indices', () => {
    const v = parseVirtual(`device_set_groups:
  server: { role: server, count: 16, device_type: srv-100g, ports: { nic: p1 } }
  t0: { role: tor, count: 1, device_type: sw-32x100g, ports: { down: qsfp28{1-16} } }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: mesh, per_pair: 1 } }
`);
    const hw = topoHardware(lib, v);
    expect(hardwareProblems(lib, v, hw)).toEqual([]);
    expect(hw.get('t0')?.profile?.id).toBe('default');
    expect(hw.get('t0')?.ports.get('qsfp281')?.cage).toBe('qsfp28/1');
    expect(hw.get('t0')?.ports.get('qsfp2816')?.cage).toBe('qsfp28/16');

    expect(estimateTopoBom(lib, v, {}, hw).groups.find((g) => g.group.name === 't0')?.pools[0]?.cages).toBe(16);
    const qsfpConns = expandTopoConnections(lib, v, hw);
    expect(qsfpConns).toHaveLength(16);
    expect(qsfpConns[0]).toMatchObject({ toPoolPort: 'qsfp281', toDevicePort: 'qsfp28/1' });
    expect(qsfpConns[15]).toMatchObject({ toPoolPort: 'qsfp2816', toDevicePort: 'qsfp28/16' });

    const sw32Data = dataPorts(sw32);
    expect(cageOf(sw32, sw32Data, 'qsfp2801')?.ref).toBe('qsfp28/1');
    expect(cageOf(sw32, sw32Data, 'qsfp2832')?.ref).toBe('qsfp28/32');
    expect(cageOf(sw32, sw32Data, 'qsfp28/1')?.ref).toBe('qsfp28/1');
    expect(cageOf(sw32, sw32Data, 'qsfp28')?.ref).toBe('qsfp28/28');
    expect(cageOf(sw32, sw32Data, 'qsfp280')).toBeUndefined();
    expect(cageOf(sw32, sw32Data, 'qsfp2833')).toBeUndefined();

    expect(cageOf(consoleSw, dataPorts(consoleSw), 'uplink-rj451')?.ref).toBe('uplink-rj45/1');
    expect(cageOf(consoleSw, dataPorts(consoleSw), 'uplink-rj45/2')?.ref).toBe('uplink-rj45/2');

    const mgData = dataPorts(multiGroupSw);
    expect(cageOf(multiGroupSw, mgData, 'sfp2848')?.ref).toBe('sfp28/48');
    expect(cageOf(multiGroupSw, mgData, 'qsfp288')?.ref).toBe('qsfp28/8');
    expect(cageOf(multiGroupSw, mgData, 'qsfp289')).toBeUndefined();

    const fh = lib.devices.get('fh-mpo8')!;
    const fhData = dataPorts(fh);
    expect(cageOf(fh, fhData, 'fc21')?.ref).toBe('fc2/1');
    expect(cageOf(fh, fhData, 'rc212')?.ref).toBe('rc2/12');
    expect(cageOf(fh, fhData, 'fc237')).toBeUndefined();
    expect(cageOf(fh, fhData, 'fc20')).toBeUndefined();
  });

  it('distinguishes front vs rear cassettes, detects bare/delimited overlaps, and resolves breakout lanes', () => {
    const v = parseVirtual(`device_set_groups:
  pp1: { role: patch, count: 1, device_type: fh-mpo8, ports: { c1_hi: fc1{21-28}, c2_lo: fc2{1-8}, rear2: rc2{1-8} } }
  pp2: { role: patch, count: 1, device_type: fh-mpo8, ports: { rear2: rc2{1-8} } }
topo:
  - { name: trunk, from: { group: pp1, ports: rear2 }, to: { group: pp2, ports: rear2 }, pattern: { type: mesh, per_pair: 8 }, cable: mpo8-160f-trunk-smf }
`);
    const hw = topoHardware(lib, v);
    expect(hardwareProblems(lib, v, hw)).toEqual([]);
    expect(hw.get('pp1')?.ports.get('fc121')?.cage).toBe('fc1/21');
    expect(hw.get('pp1')?.ports.get('fc21')?.cage).toBe('fc2/1');
    expect(hw.get('pp1')?.ports.get('rc21')?.cage).toBe('rc2/1');
    expect(compatibleLinkCables(lib, v, v.links[0], hw).map((c) => c.id)).toEqual(['mpo8-160f-trunk-smf']);

    const dup = parseVirtual('device_set_groups:\n  t0: { role: tor, count: 1, device_type: sw-32x100g, ports: { a: qsfp281, b: qsfp28/1 } }\n');
    expect(hardwareProblems(lib, dup).some((p) => p.message.includes('overlaps'))).toBe(true);

    const brk = parseVirtual('device_set_groups:\n  t0: { role: tor, count: 1, device_type: sw-32x100g, ports: { down: qsfp28{1-16}{a-d} } }\n');
    const brkHw = topoHardware(lib, brk);
    expect(hardwareProblems(lib, brk, brkHw)).toEqual([]);
    expect(brkHw.get('t0')?.ports.get('qsfp281a')).toMatchObject({ cage: 'qsfp28/1', mode: '4x25G', fanout: 4, speedGbps: 25 });
    expect(brkHw.get('t0')?.ports.get('qsfp2816d')).toMatchObject({ cage: 'qsfp28/16', mode: '4x25G', fanout: 4, speedGbps: 25 });
  });

  it('reports ambiguous undelimited names across overlapping port groups and accepts "/" disambiguation', () => {
    const customHousing = device({
      id: 'custom-12cassette',
      name: 'Custom 12-Cassette Housing',
      category: 'patch-panel',
      ports: [
        portGroup({ id: 'fc1', label: 'Front C1', formFactor: 'MPO-8', count: 12, speedGbps: 0, lanes: 8, cableGender: 'female' }),
        portGroup({ id: 'fc12', label: 'Front C12', formFactor: 'MPO-8', count: 12, speedGbps: 0, lanes: 8, cableGender: 'female' }),
      ],
    });
    const customAlpha = device({
      id: 'custom-alpha-overlap',
      name: 'Custom Alpha Overlap',
      category: 'switch',
      ports: [
        portGroup({ id: 'a', label: 'A', formFactor: 'QSFP28', count: 10, speedGbps: 100, lanes: 4 }),
        portGroup({ id: 'a1', label: 'A1', formFactor: 'QSFP28', count: 10, speedGbps: 100, lanes: 4 }),
      ],
    });
    const customLib = library({ devices: [customHousing, customAlpha] });

    const vAmbig = parseVirtual('device_set_groups:\n  pp: { role: patch, count: 1, device_type: custom-12cassette, ports: { front: fc12{1-4} } }\n');
    const hwAmbig = topoHardware(customLib, vAmbig);
    expect(hardwareProblems(customLib, vAmbig, hwAmbig).some((p) => p.message.includes('ambiguous') && p.message.includes('fc1/21') && p.message.includes('fc12/1'))).toBe(true);
    expect(hwAmbig.get('pp')?.ports.size).toBe(0);

    const vClear = parseVirtual('device_set_groups:\n  pp: { role: patch, count: 1, device_type: custom-12cassette, ports: { c1: fc1/{1-4}, c12: fc12/{1-4} } }\n');
    const hwClear = topoHardware(customLib, vClear);
    expect(hardwareProblems(customLib, vClear, hwClear)).toEqual([]);
    expect(hwClear.get('pp')?.ports.get('fc1/1')?.cage).toBe('fc1/1');
    expect(hwClear.get('pp')?.ports.get('fc12/1')?.cage).toBe('fc12/1');

    expect(cageOf(customAlpha, dataPorts(customAlpha), 'a12')).toBeUndefined();
    expect(cageOf(customAlpha, dataPorts(customAlpha), 'a1/2')?.ref).toBe('a1/2');
    expect(cageOf(customAlpha, dataPorts(customAlpha), 'a/12')).toBeUndefined();
    const vAlpha = parseVirtual('device_set_groups:\n  sw: { role: tor, count: 1, device_type: custom-alpha-overlap, ports: { p: a12, q: a12a } }\n');
    const alphaMsgs = hardwareProblems(customLib, vAlpha).map((p) => p.message);
    expect(alphaMsgs.some((m) => m.includes('ambiguous') && m.includes('a/12') && m.includes('a1/2'))).toBe(true);
    expect(alphaMsgs.some((m) => m.includes('ambiguous') && m.includes('a/12a') && m.includes('a1/2a'))).toBe(true);
  });
});

describe('CPO/NPO engine reach fiber matching', () => {
  it('enforces single-mode vs multimode compatibility from profile reach and falls back to group reaches', () => {
    const mmcYOm4: CableMedia = {
      schema: 'dc-lab/cable@1',
      id: 'mmc16-2xmpo8-y-om4',
      name: 'MMC-16M to 2x MPO-8F MMF (OM4) breakout (16F, Type B)',
      type: 'fiber-mm',
      fiberCount: 16,
      mapping: 'straight',
      polarity: 'B',
      color: '#22d3ee',
      ends: {
        a: { count: 1, connector: 'MMC-16', fibers: 16, gender: 'male' },
        b: { count: 2, connector: 'MPO-8', fibers: 8, gender: 'female' },
      },
    };
    const mmcPatchMaleSmf: CableMedia = {
      schema: 'dc-lab/cable@1',
      id: 'mmc16m-smf',
      name: 'MMC-16M to MMC-16M SMF patch (16F, Type B)',
      type: 'fiber-sm',
      fiberCount: 16,
      mapping: 'straight',
      polarity: 'B',
      color: '#a3e635',
      ends: {
        a: { count: 1, connector: 'MMC-16', fibers: 16, gender: 'male' },
        b: { count: 1, connector: 'MMC-16', fibers: 16, gender: 'male' },
      },
    };
    const mmcPatchMaleOm4: CableMedia = {
      ...mmcPatchMaleSmf,
      id: 'mmc16m-om4',
      name: 'MMC-16M to MMC-16M MMF (OM4) patch (16F, Type B)',
      type: 'fiber-mm',
    };

    const cpoSmf = DEVICE_TEMPLATES.find((t) => t.id === 'switch-cpo')!.build('cpo-smf');
    cpoSmf.ports[0].cableGender = 'male';
    cpoSmf.ports[0].reaches = ['DR8', 'SR8', '2xDR4', '2xSR4'];
    cpoSmf.breakoutProfiles = [profile('smf', 'SMF DR8', { data: { mode: '1x800G', reach: 'DR8' } })];

    const cpoMmf = structuredClone(cpoSmf);
    cpoMmf.id = 'cpo-mmf';
    cpoMmf.breakoutProfiles = [profile('mmf', 'MMF SR8', { data: { mode: '1x800G', reach: 'SR8' } })];

    const cpoDefaultSmf = DEVICE_TEMPLATES.find((t) => t.id === 'switch-cpo')!.build('cpo-default-smf');
    cpoDefaultSmf.breakoutProfiles = [profile('default', 'Default', {})];

    const cpoMixedUnset = structuredClone(cpoDefaultSmf);
    cpoMixedUnset.id = 'cpo-mixed-unset';
    cpoMixedUnset.ports[0].reaches = ['DR8', 'SR8'];

    const lib = library({
      devices: [cpoSmf, cpoMmf, cpoDefaultSmf, cpoMixedUnset],
      cableMedia: [mmcYOm4, mmcPatchMaleSmf, mmcPatchMaleOm4],
    });

    const checkPair = (devId: string, cableId: string) => {
      const v = parseVirtual(`device_set_groups:
  a: { role: tor, count: 1, device_type: ${devId}, ports: { up: p1 } }
  b: { role: leaf, count: 1, device_type: ${devId}, ports: { down: p1 } }
topo:
  - { name: a-b, from: { group: a, ports: up }, to: { group: b, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: ${cableId} }
`);
      const hw = topoHardware(lib, v);
      return {
        problems: hardwareProblems(lib, v, hw),
        compat: compatibleLinkCables(lib, v, v.links[0], hw).map((c) => c.id),
      };
    };

    const smf = checkPair('cpo-smf', 'mmc16m-om4');
    expect(smf.problems).toHaveLength(1);
    expect(smf.compat).toContain('mmc16m-smf');
    expect(smf.compat).not.toContain('mmc16m-om4');

    const mmf = checkPair('cpo-mmf', 'mmc16m-smf');
    expect(mmf.problems).toHaveLength(1);
    expect(mmf.compat).toContain('mmc16m-om4');
    expect(mmf.compat).not.toContain('mmc16m-smf');

    const defSmf = checkPair('cpo-default-smf', 'mmc16m-om4');
    expect(defSmf.problems).toHaveLength(1);
    expect(defSmf.compat).toContain('mmc16m-smf');
    expect(defSmf.compat).not.toContain('mmc16m-om4');

    const mixed = checkPair('cpo-mixed-unset', 'mmc16m-om4');
    expect(mixed.problems).toEqual([]);
    expect(mixed.compat).toEqual(expect.arrayContaining(['mmc16m-smf', 'mmc16m-om4']));
  });
});

describe('multi-connector passive fiber housings and sidepod patch panels', () => {
  const sw = makeOsfpSwitch('sw-osfp', 64, [
    profile('default', 'Default', {}),
    profile('w4', 'All 4x200G', { osfp: { mode: '4x200G', opticId: O } }),
  ]);
  const dualMmcHousing = device({
    id: 'fh-dual-mmc',
    name: 'Dual-MMC Fiber Housing',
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
  const singleMmcHousing = device({
    id: 'fh-single-mmc',
    name: 'Single-MMC Fiber Housing',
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
    ],
  });
  const sidepodPanel = device({
    id: 'spp-6xmmc16',
    name: '2RU Sidepod Patch Panel',
    category: 'sidepod-patch-panel',
    ports: [
      portGroup({
        id: 'sf',
        label: 'Front 1-10',
        formFactor: 'MMC-16',
        count: 10,
        speedGbps: 0,
        lanes: 16,
        cableGender: 'male',
        connectorsPerPort: 6,
        connectorLayout: 'stacked-top-down',
        passThrough: { rearId: 'sr', rearLabel: 'Rear 1-10', rearCableGender: 'female' },
      }),
    ],
  });
  const lib = library({ devices: [sw, dualMmcHousing, singleMmcHousing, mpoHousing, sidepodPanel] });

  it('validates MMC-16 Y-breakout on dual-connector housings and rejects out-of-range connector sub-ports', () => {
    const v = parseVirtual(`device_set_groups:
  leaf: { role: leaf, count: 1, device_type: sw-osfp, ports: { down: { ports: p{1-2}, optic: osfp-800g-dr4-ihs } } }
  fh1: { role: patch-panel, count: 1, device_type: fh-dual-mmc, ports: { front: [fm1_1, fm1_1], rear: rm1_{1-9}, rear2: rm2_1 } }
  fh2: { role: patch-panel, count: 1, device_type: fh-dual-mmc, ports: { rear: rm1_{1-9}, rear2: rm2_1 } }
topo:
  - { name: leaf-to-fh, from: { group: leaf, ports: down }, to: { group: fh1, ports: front }, pattern: { type: round-robin, per_pair: 2 }, cable: mmc16-2xmpo8-y-smf }
  - { name: fh-trunk-9x, from: { group: fh1, ports: rear }, to: { group: fh2, ports: rear }, pattern: { type: mesh, per_pair: 9 }, cable: mmc16-144f-trunk-smf }
  - { name: fh-patch-1, from: { group: fh1, ports: rear2 }, to: { group: fh2, ports: rear2 }, pattern: { type: mesh, per_pair: 1 }, cable: mmc-smf }
`);
    const hw = topoHardware(lib, v);
    expect(hardwareProblems(lib, v, hw)).toEqual([]);
    expect(compatibleLinkCables(lib, v, v.links[0], hw).map((c) => c.id)).toContain('mmc16-2xmpo8-y-smf');
    expect(
      orientLinkCable(lib, v, v.links[0], lib.cableMedia.get('mmc16-2x-to-mpo8-4x-shuffle-smf')!, hw).problem,
    ).toContain('carries at most 0 lanes per receptacle pair');

    const badDual = parseVirtual('device_set_groups:\n  fh: { role: patch-panel, count: 1, device_type: fh-dual-mmc, ports: { p: fm1_1c } }\n');
    expect(hardwareProblems(lib, badDual)[0]?.message).toContain('no port fm1_1c');

    const badSingle = parseVirtual('device_set_groups:\n  fh: { role: patch-panel, count: 1, device_type: fh-single-mmc, ports: { p: ft1_1a } }\n');
    expect(hardwareProblems(lib, badSingle)[0]?.message).toContain('no port ft1_1a');
  });

  it('plans 4x200G MMC-to-MPO shuffles and 10xMMC-to-20xMPO passive trunks on 6-connector sidepod patch panels', () => {
    const v = parseVirtual(`device_set_groups:
  tor: { role: tor, count: 2, device_type: sw-osfp, ports: { up: { ports: osfp1{a-d}, optic: ${O} } } }
  spp:
    role: sidepod-patch-panel
    count: 1
    device_type: spp-6xmmc16
    ports:
      front: [sf1a, sf1b, sf1a, sf1b, sf1a, sf1b, sf1a, sf1b]
      rear: [sr{1-5}a, sr{1-5}a, sr{1-5}b, sr{1-5}b]
  mpo_fh: { role: patch-panel, count: 1, device_type: fh-mpo8, ports: { front: fc1_{1-20} } }
topo:
  - { name: tor-to-spp, from: { group: tor, ports: up }, to: { group: spp, ports: front }, pattern: { type: round-robin, per_pair: 4 }, cable: mmc16-2x-to-mpo8-4x-shuffle-smf }
  - { name: spp-to-mpo-trunk, from: { group: spp, ports: rear }, to: { group: mpo_fh, ports: front }, pattern: { type: mesh, per_pair: 20 }, cable: mmc16-mpo8-160f-trunk-smf }
`);
    const hw = topoHardware(lib, v);
    expect(hardwareProblems(lib, v, hw)).toEqual([]);
    expect(planLinkCables(lib, v, v.links[0], lib.cableMedia.get('mmc16-2x-to-mpo8-4x-shuffle-smf')!, hw)).toMatchObject({
      perCable: 8,
      qty: 1,
    });
    expect(planLinkCables(lib, v, v.links[1], lib.cableMedia.get('mmc16-mpo8-160f-trunk-smf')!, hw)).toMatchObject({
      perCable: 20,
      qty: 1,
    });
  });
});

describe('optical shuffle per-pair fiber capacity when per_pair is 1', () => {
  const sw = makeOsfpSwitch('sw-osfp', 64, [
    profile('default', 'Default', {}),
    profile('w2', 'All 2x400G', { osfp: { mode: '2x400G', opticId: O } }),
    profile('w4', 'All 4x200G', { osfp: { mode: '4x200G', opticId: O } }),
  ]);
  const cpo = DEVICE_TEMPLATES.find((t) => t.id === 'switch-cpo')!.build('cpo-sw');
  cpo.breakoutProfiles = [profile('default', 'Default', { data: { mode: '1x800G', reach: '2xDR4' } })];
  const lib = library({ devices: [sw, cpo] });

  it('rejects 2x2, 4x2, and 4x4 MPO-8 shuffles on 2x400G links and offers only 1x1 patches', () => {
    const v = parseVirtual(`device_set_groups:
  t0: { role: tor, count: 4, device_type: sw-osfp, ports: { up: { ports: osfp{1-2}{a,b}, optic: ${O} } } }
  t1: { role: leaf, count: 4, device_type: sw-osfp, ports: { down: { ports: osfp{1-2}{a,b}, optic: ${O} } } }
topo:
  - { name: t0-t1, from: { group: t0, ports: up }, to: { group: t1, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo8-4x4-shuffle-smf }
`);
    const hw = topoHardware(lib, v);
    expect(compatibleLinkCables(lib, v, v.links[0], hw).map((c) => c.id)).toEqual(['mpo12-smf', 'mpo8-smf']);
    for (const shufId of ['mpo8-2x2-shuffle-smf', 'mpo8-4x2-shuffle-smf', 'mpo8-4x4-shuffle-smf'] as const) {
      const shuf = lib.cableMedia.get(shufId)!;
      expect(orientLinkCable(lib, v, v.links[0], shuf, hw).problem).toBe(
        `t0-t1: ${shuf.name} carries at most 0 lanes per receptacle pair, t0 up → t1 down runs 1 link per pair`,
      );
    }
    expect(hardwareProblems(lib, v, hw)).toEqual([
      {
        message:
          't0-t1: 4x MPO-8F to 4x MPO-8F SMF shuffle (32F, Type B) carries at most 0 lanes per receptacle pair, t0 up → t1 down runs 1 link per pair',
      },
    ]);
  });

  it('offers only 2x2 MPO-8 shuffle on 4x200G 2x2 receptacle meshes and rejects 4x4 and 4x2 shuffles', () => {
    const v = parseVirtual(`device_set_groups:
  t0: { role: tor, count: 4, device_type: sw-osfp, ports: { up: { ports: osfp1{a-d}, optic: ${O} } } }
  t1: { role: leaf, count: 4, device_type: sw-osfp, ports: { down: { ports: osfp1{a-d}, optic: ${O} } } }
topo:
  - { name: t0-t1, from: { group: t0, ports: up }, to: { group: t1, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo8-4x4-shuffle-smf }
`);
    const hw = topoHardware(lib, v);
    expect(compatibleLinkCables(lib, v, v.links[0], hw).map((c) => c.id)).toEqual(['mpo8-2x2-shuffle-smf']);
    for (const shufId of ['mpo8-4x2-shuffle-smf', 'mpo8-4x4-shuffle-smf'] as const) {
      const shuf = lib.cableMedia.get(shufId)!;
      expect(orientLinkCable(lib, v, v.links[0], shuf, hw).problem).toBe(
        `t0-t1: ${shuf.name} carries at most 0 lanes per receptacle pair, t0 up → t1 down runs 1 link per pair`,
      );
    }
  });

  it('rejects 4x2 shuffle on untyped 2x200G peer, and handles 1x800G 2xDR4+ and CPO MMC-16 Y-cables', () => {
    const vUntyped = parseVirtual(`device_set_groups:
  srv: { role: server, count: 1, device_type: sw-osfp, ports: { nic: { ports: osfp1{a-d}, optic: ${O} } } }
  t0: { role: tor, count: 2, ports: { down: { ports: p{1-2}, optic: ${O} } } }
topo:
  - { name: srv-t0, from: { group: srv, ports: nic }, to: { group: t0, ports: down }, pattern: { type: mesh, per_pair: 2 } }
`);
    const hwUntyped = topoHardware(lib, vUntyped);
    expect(orientLinkCable(lib, vUntyped, vUntyped.links[0], lib.cableMedia.get('mpo8-4x2-shuffle-smf')!, hwUntyped).problem).toContain(
      'carries at most 0 lanes per receptacle pair, srv nic → t0 down runs 1 link per pair',
    );
    expect(orientLinkCable(lib, vUntyped, vUntyped.links[0], lib.cableMedia.get('mpo8-2x2-shuffle-smf')!, hwUntyped).problem).toBeUndefined();

    const vDual800 = parseVirtual(`device_set_groups:
  s0: { role: leaf, count: 2, device_type: sw-osfp, ports: { up: { ports: osfp{1-2}, optic: ${O} } } }
  s1: { role: spine, count: 2, device_type: sw-osfp, ports: { down: { ports: osfp{1-2}, optic: ${O} } } }
topo:
  - { name: s0-s1, from: { group: s0, ports: up }, to: { group: s1, ports: down }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(compatibleLinkCables(lib, vDual800, vDual800.links[0]).map((c) => c.id)).toEqual(['mpo12-smf', 'mpo8-smf']);

    const vCpo800 = parseVirtual(`device_set_groups:
  cpo: { role: leaf, count: 2, device_type: cpo-sw, ports: { up: p{1-2} } }
  spine: { role: spine, count: 2, device_type: sw-osfp, ports: { down: { ports: osfp{1-2}, optic: ${O} } } }
topo:
  - { name: cpo-spine, from: { group: cpo, ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mmc16-2xmpo8-y-smf }
`);
    const hwCpo = topoHardware(lib, vCpo800);
    expect(hardwareProblems(lib, vCpo800, hwCpo)).toEqual([]);
    expect(
      orientLinkCable(lib, vCpo800, vCpo800.links[0], lib.cableMedia.get('mmc16-2x-to-mpo8-4x-shuffle-smf')!, hwCpo).problem,
    ).toContain('carries at most 0 lanes per receptacle pair');
  });
});
