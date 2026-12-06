import { describe, expect, it } from 'vitest';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { newPlacement } from '../design/placement';
import { DEVICE_TEMPLATES } from '../device/templates';
import type { BreakoutProfile, DeviceCategory, PortSetting } from '../device/types';
import { synthesizeDcLayoutFromTopo } from '../layout/from-topo';
import type { Library } from '../library/library';
import { isDirectAttach } from '../optics/cable-types';
import { newOptic, withOpticReach, withPigtail } from '../optics/factory';
import { cablesPerPort, compatibleCables } from '../ports/optic-match';
import { estimateTopoBom } from './bom';
import { setGroupField } from './edit';
import { expandVirtualLink, expandVirtualLinks, type RawPortPair } from './expand';
import { buildLinkReceptacleGraph, cageOf, compatibleLinkCables, compatiblePoolOptics, dataPorts, hardwareProblems, isItRackDesign, isLaserSourceOptic, isPoolOpticValid, isTopoGroupDevice, orientLinkCable, planLinkCables, rackDesignProblems, topoHardware, type GroupHardware, type LinkReceptacleGraph, resolveEffectivePoolOptic, resolveValidPoolOptic } from './hardware';
import { SAMPLE_TOPOLOGY } from './sample';
import { parseVirtual, portNumber, type VLink, type VirtualTopo } from './virtual';
import type { CableMedia } from '../optics/types';
import { expandTopoConnections } from './connections';

function makeSwitch800(id = 'sw-64x800g', count = 64, name = '64x800G OSFP Switch') {
  return device({
    id,
    name,
    category: 'switch',
    power: { typicalW: 1600, maxW: 2800 },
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
      { id: 'all-4x200g', name: 'All 4x200G', groupDefaults: { osfp: { mode: '4x200G', reach: '2xDR4+' } }, overrides: {} },
      {
        id: 'mixed',
        name: 'Mixed',
        groupDefaults: { osfp: { reach: '2xDR4' } },
        overrides: { 'osfp/1': { mode: '8x100G' }, 'osfp/2': { mode: '4x200G' } },
      },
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
        breakoutModes: ['2x200G', '4x100G', '8x50G'],
      }),
    ],
  });
}

function referenceReceptacleGraph(
  lib: Library,
  v: VirtualTopo,
  link: VLink,
  directAttach: boolean,
  hw: ReadonlyMap<string, GroupHardware>,
  pairs: readonly RawPortPair[],
): LinkReceptacleGraph {
  const byName = new Map(v.groups.map((g) => [g.name, g]));
  const ga = byName.get(link.from.group);
  const gb = byName.get(link.to.group);
  if (!ga || !gb || !pairs.length) {
    return { usedFromReceptacles: 0, usedToReceptacles: 0, components: [] };
  }
  const ghwA = hw.get(ga.name);
  const ghwB = hw.get(gb.name);
  const opticA = ga.poolOptics[link.from.ports] ? lib.optics.get(ga.poolOptics[link.from.ports]!) : undefined;
  const opticB = gb.poolOptics[link.to.ports] ? lib.optics.get(gb.poolOptics[link.to.ports]!) : undefined;

  const resolveEnd = (
    optic: typeof opticA,
    ghw: GroupHardware | undefined,
    memberIdx: number,
    poolPort: string,
    fallbackIdx: number,
  ) => {
    const dp = poolPort ? ghw?.ports.get(poolPort) : undefined;
    if (!dp) {
      return {
        key: poolPort ? `${memberIdx}\u0000p\u0000${poolPort}` : `${memberIdx}\u0000u\u0000${fallbackIdx}`,
        physCount: 1,
      };
    }
    const r = directAttach ? 1 : cablesPerPort(dp.group, optic);
    const lpr = dp.fanout / r;
    const laneIdx = portNumber(poolPort)?.lane ?? 0;
    const recIdx = lpr > 0 ? Math.floor(laneIdx / lpr) : 0;
    return {
      key: `${memberIdx}\u0000c\u0000${dp.cage}\u0000${recIdx}`,
      lpr,
      physCount: lpr < 1 ? Math.max(1, Math.round(1 / lpr)) : 1,
    };
  };

  const uMeta = new Map<string, { lpr?: number; physCount: number }>();
  const vMeta = new Map<string, { lpr?: number; physCount: number }>();
  const uAdj = new Map<string, Map<string, number>>();
  const vAdj = new Map<string, string[]>();

  for (let i = 0; i < pairs.length; i++) {
    const p = pairs[i]!;
    const u = resolveEnd(opticA, ghwA, p.fromMemberIdx, p.fromPoolPort, i);
    const vNode = resolveEnd(opticB, ghwB, p.toMemberIdx, p.toPoolPort, i);
    if (!uMeta.has(u.key)) uMeta.set(u.key, { lpr: u.lpr, physCount: u.physCount });
    if (!vMeta.has(vNode.key)) vMeta.set(vNode.key, { lpr: vNode.lpr, physCount: vNode.physCount });
    let neighbors = uAdj.get(u.key);
    if (!neighbors) {
      neighbors = new Map();
      uAdj.set(u.key, neighbors);
    }
    const prev = neighbors.get(vNode.key) ?? 0;
    neighbors.set(vNode.key, prev + 1);
    if (prev === 0) {
      const rev = vAdj.get(vNode.key);
      if (rev) rev.push(u.key);
      else vAdj.set(vNode.key, [u.key]);
    }
  }

  let usedFromReceptacles = 0;
  for (const m of uMeta.values()) usedFromReceptacles += m.physCount;
  let usedToReceptacles = 0;
  for (const m of vMeta.values()) usedToReceptacles += m.physCount;

  const visitedU = new Set<string>();
  const visitedV = new Set<string>();
  const components: LinkReceptacleGraph['components'][number][] = [];

  for (const uStart of uAdj.keys()) {
    if (visitedU.has(uStart)) continue;
    const compU: string[] = [];
    const compV: string[] = [];
    const qU: string[] = [uStart];
    const qV: string[] = [];
    visitedU.add(uStart);
    while (qU.length || qV.length) {
      while (qU.length) {
        const uKey = qU.pop()!;
        compU.push(uKey);
        for (const vKey of uAdj.get(uKey)?.keys() ?? []) {
          if (!visitedV.has(vKey)) {
            visitedV.add(vKey);
            qV.push(vKey);
          }
        }
      }
      while (qV.length) {
        const vKey = qV.pop()!;
        compV.push(vKey);
        for (const uKey of vAdj.get(vKey) ?? []) {
          if (!visitedU.has(uKey)) {
            visitedU.add(uKey);
            qU.push(uKey);
          }
        }
      }
    }
    let minFromPairCap: number | undefined;
    let minToPairCap: number | undefined;
    const multiPairs: {
      lanes: number;
      fromLanesPerReceptacle?: number;
      toLanesPerReceptacle?: number;
    }[] = [];
    for (const uKey of compU) {
      const uInfo = uMeta.get(uKey)!;
      const fromLpr = uInfo.lpr;
      const pU = uInfo.physCount;
      for (const [vKey, lanes] of uAdj.get(uKey) ?? []) {
        const vInfo = vMeta.get(vKey)!;
        const toLpr = vInfo.lpr;
        const pV = vInfo.physCount;
        const fromCap = fromLpr !== undefined ? fromLpr * pV : undefined;
        const toCap = toLpr !== undefined ? toLpr * pU : undefined;
        if (fromCap !== undefined && (minFromPairCap === undefined || fromCap < minFromPairCap)) {
          minFromPairCap = fromCap;
        }
        if (toCap !== undefined && (minToPairCap === undefined || toCap < minToPairCap)) {
          minToPairCap = toCap;
        }
        if (lanes > 1) {
          multiPairs.push({
            lanes,
            fromLanesPerReceptacle: fromCap,
            toLanesPerReceptacle: toCap,
          });
        }
      }
    }
    components.push({
      uSize: compU.length,
      vSize: compV.length,
      ...(minFromPairCap !== undefined ? { minFromPairCap } : {}),
      ...(minToPairCap !== undefined ? { minToPairCap } : {}),
      multiPairs,
    });
  }

  return { usedFromReceptacles, usedToReceptacles, components };
}

describe('topology hardware validation — incompatible pool optics and unresolved device ports', () => {
  it('flags wrong form-factor, out-of-range cages, CPO stale optics, heat-sink mismatch, under-speed optics, and non-topology devices', () => {
    const sw64 = makeSwitch800('sw-64x800g', 64, '64x800G OSFP Switch');
    const sw32Osfp = makeSwitch800('sw-32x800g', 32, '32x800G OSFP Switch');
    const sw32Qsfpdd = makeSwitch400('sw-32x400g', '32x400G QSFP-DD Switch');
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
    const downsized = parseVirtual(setGroupField(initialYaml, 'leaf', ['device_type'], 'sw-32x400g'));
    const hwDown = topoHardware(lib, downsized);
    expect(hardwareProblems(lib, downsized, hwDown).map((p) => p.message)).toEqual([
      'group leaf: pool down: Acme 800G OSFP DR8 does not fit the QSFP-DD cages',
      'group leaf: pool up: Acme 800G OSFP DR8 cannot be used because pool up resolves no cages on 32x400G QSFP-DD Switch',
      'group leaf: pool up names osfp33 (and 31 more), 32x400G QSFP-DD Switch has no such port (32 data ports)',
    ]);
    expect(compatibleLinkCables(lib, downsized, downsized.links[0]!, hwDown)).toEqual([]);
    expect(compatibleLinkCables(lib, downsized, downsized.links[1]!, hwDown)).toEqual([]);

    const wrongFf = parseVirtual(`device_set_groups:
  t0:   { role: tor,  count: 2, device_type: sw-32x400g, ports: { up:   { ports: "qsfpdd{1-4}", optic: qsfpdd-400g-dr4 } } }
  leaf: { role: leaf, count: 2, device_type: sw-32x400g, ports: { down: { ports: "qsfpdd{1-4}", optic: osfp-400g-dr4 } } }
topo:
  - { name: t0-leaf, from: { group: t0, ports: up }, to: { group: leaf, ports: down }, pattern: { type: mesh, per_pair: 2 }, cable: mpo12-smf }
`);
    const hwFf = topoHardware(lib, wrongFf);
    expect(hwFf.get('leaf')?.ports.size).toBe(4);
    expect(isPoolOpticValid(lib, wrongFf.groups[1]!, 'down', hwFf.get('leaf'))).toBe(false);
    expect(compatibleLinkCables(lib, wrongFf, wrongFf.links[0]!, hwFf)).toEqual([]);

    const cpoStaleYaml = `device_set_groups:
  t0:   { role: tor,  count: 1, device_type: sw-64x800g,  ports: { up:   { ports: "osfp{1-4}{a,b}", optic: osfp-800g-2xdr4-ihs } } }
  leaf: { role: leaf, count: 2, device_type: acme-cpo-64, ports: { down: { ports: "p{1-2}{a,b}",    optic: osfp-800g-2xdr4-ihs } } }
topo:
  - { name: t0-leaf, from: { group: t0, ports: up }, to: { group: leaf, ports: down }, pattern: { type: mesh, per_pair: 4 }, cable: mmc16-2xmpo8-y-smf }
`;
    const vCpo = parseVirtual(cpoStaleYaml);
    const hwCpo = topoHardware(lib, vCpo);
    expect(compatiblePoolOptics(lib, vCpo.groups[1]!, 'down')).toEqual([]);
    expect(compatibleLinkCables(lib, vCpo, vCpo.links[0]!, hwCpo)).toEqual([]);

    const vCpoClean = parseVirtual(setGroupField(cpoStaleYaml, 'leaf', ['ports', 'down'], 'p{1-2}{a,b}'));
    const hwCpoClean = topoHardware(lib, vCpoClean);
    expect(hardwareProblems(lib, vCpoClean, hwCpoClean)).toEqual([]);
    expect(compatibleLinkCables(lib, vCpoClean, vCpoClean.links[0]!, hwCpoClean).map((c) => c.id)).toContain(
      'mmc16-2xmpo8-y-smf',
    );
    expect(estimateTopoBom(lib, vCpoClean, {}, hwCpoClean).cableBom[0]!.qty).toBe(4);

    const vMisc = parseVirtual(`device_set_groups:
  rhs_sw:  { role: leaf,  count: 2, device_type: sw-64x800g, ports: { p: { ports: "osfp{1-4}", optic: osfp-800g-2xdr4 } } }
  slow_sw: { role: spine, count: 2, device_type: sw-64x800g, ports: { p: { ports: "osfp{1-4}", optic: osfp-400g-dr4 } } }
  pdu_grp: { role: tor,   count: 2, device_type: pdu-3ph,    ports: { p: { ports: "etp{1-4}",  optic: osfp-800g-2xdr4-ihs } } }
topo:
  - { name: l1, from: { group: rhs_sw,  ports: p }, to: { group: slow_sw, ports: p }, pattern: { type: mesh, per_pair: 2 }, cable: mpo12-smf }
  - { name: l2, from: { group: pdu_grp, ports: p }, to: { group: rhs_sw,  ports: p }, pattern: { type: mesh, per_pair: 2 }, cable: mpo12-smf }
`);
    expect(compatiblePoolOptics(lib, vMisc.groups[1]!, 'p').map((o) => o.id)).not.toContain('osfp-400g-dr4');
    const opticIhsName = lib.optics.get('osfp-800g-2xdr4-ihs')!.name;
    const badPduMsgs = hardwareProblems(lib, vMisc).map((p) => p.message);
    expect(badPduMsgs).toContain('group pdu_grp: device type "0U 3-Phase PDU" (pdu-3ph) is PDU hardware, not a topology device');
    expect(badPduMsgs).toContain(
      `group pdu_grp: pool p: ${opticIhsName} cannot be used because pool p resolves no cages on 0U 3-Phase PDU`,
    );

    const vPartial = parseVirtual(`device_set_groups:
  t0:   { role: tor,  count: 2, device_type: sw-32x800g, ports: { up:   { ports: "osfp{1-64}", optic: osfp-800g-dr8-ihs } } }
  leaf: { role: leaf, count: 4, device_type: sw-64x800g, ports: { down: { ports: "osfp{1-32}", optic: osfp-800g-dr8-ihs } } }
topo:
  - { name: t0-leaf, from: { group: t0, ports: up }, to: { group: leaf, ports: down }, pattern: { type: mesh, per_pair: 16 }, cable: mpo16-smf }
`);
    const hwPartial = topoHardware(lib, vPartial);
    expect(isPoolOpticValid(lib, vPartial.groups[0]!, 'up', hwPartial.get('t0'))).toBe(true);

    const vBreakout = parseVirtual(`device_set_groups:
  leaf: { role: leaf, count: 1, device_type: sw-64x800g, ports: { down: "osfp{1-4}{a,b}" } }
`);
    const hwBreakout = topoHardware(lib, vBreakout);
    const breakoutOpticIds = compatiblePoolOptics(
      lib,
      vBreakout.groups[0]!,
      'down',
      hwBreakout.get('leaf')?.device,
      hwBreakout.get('leaf'),
    ).map((o) => o.id);
    expect(breakoutOpticIds).toContain('osfp-800g-2xdr4-ihs');
    expect(breakoutOpticIds).not.toContain('osfp-800g-dr8-ihs');
  });
});

describe('topology hardware validation — OCS and native fiber ports', () => {
  const sw400 = makeSwitch400('sw-400g');
  const sw800 = makeSwitch800('sw-800g');
  const srv400 = device({
    id: 'srv-400g',
    category: 'server',
    ports: [portGroup({ id: 'be', formFactor: 'OSFP', count: 4, speedGbps: 400, lanes: 4 })],
  });
  const ocs = device({
    id: 'ocs-lc',
    category: 'ocs',
    power: { typicalW: 0, maxW: 0 },
    ports: [portGroup({ id: 'lc', formFactor: 'LC', count: 64, speedGbps: 0, lanes: 2 })],
  });
  const ocsEmptyBp = device({
    id: 'ocs-empty-bp',
    category: 'ocs',
    power: { typicalW: 0, maxW: 0 },
    ports: [portGroup({ id: 'lc', formFactor: 'LC', count: 16, speedGbps: 0, lanes: 2 })],
    breakoutProfiles: [],
    defaultProfileId: undefined,
  });
  const fiberHousing = device({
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
  const lib = library({ devices: [sw400, sw800, srv400, ocs, ocsEmptyBp, fiberHousing] });

  it('accepts lc-smf and mpo12-4xlc-smf-breakout into OCS and preserves rated breakout profile across mixed rated + unrated links', () => {
    const vOcs = parseVirtual(`device_set_groups:
  t1:  { role: leaf, count: 4, device_type: sw-400g, ports: { up: { ports: "p{1-4}", optic: qsfpdd-400g-fr4 } } }
  ocs: { role: ocs,  count: 2, device_type: ocs-lc,  ports: { west: lc{1-8} } }
topo:
  - { name: t1-ocs, from: { group: t1, ports: up }, to: { group: ocs, ports: west }, pattern: { type: mesh, per_pair: 2 }, cable: lc-smf }
`);
    const hwOcs = topoHardware(lib, vOcs);
    expect(hardwareProblems(lib, vOcs, hwOcs)).toEqual([]);
    expect(compatibleLinkCables(lib, vOcs, vOcs.links[0]!, hwOcs).map((c) => c.id)).toEqual(['lc-smf']);

    const vBo = parseVirtual(`device_set_groups:
  leaf: { role: leaf, count: 1, device_type: sw-800g, ports: { up: { ports: "p1{a-h}", optic: osfp-800g-2xdr4-ihs } } }
  ocs:  { role: ocs,  count: 1, device_type: ocs-lc,  ports: { west: lc{1-8} } }
topo:
  - { name: leaf-ocs, from: { group: leaf, ports: up }, to: { group: ocs, ports: west }, pattern: { type: mesh, per_pair: 8 }, cable: mpo12-4xlc-smf-breakout }
`);
    const hwBo = topoHardware(lib, vBo);
    expect(hardwareProblems(lib, vBo, hwBo)).toEqual([]);
    expect(compatibleLinkCables(lib, vBo, vBo.links[0]!, hwBo).map((c) => c.id)).toEqual(['mpo12-4xlc-smf-breakout']);
    expect(planLinkCables(lib, vBo, vBo.links[0]!, lib.cableMedia.get('mpo12-4xlc-smf-breakout')!, hwBo)).toMatchObject({
      perCable: 4,
      qty: 2,
    });

    const swMultiProf = device({
      ...sw400,
      breakoutProfiles: [
        { id: 'p200', name: 'Compat 200G', groupDefaults: { qsfpdd: { mode: '1x200G' } }, overrides: {} },
        { id: 'default', name: 'Default 400G', groupDefaults: {}, overrides: {} },
      ],
      defaultProfileId: 'p200',
    });
    const mixedLib = library({ devices: [swMultiProf, srv400, ocs] });
    const mv = parseVirtual(`device_set_groups:
  leaf:
    role: leaf
    count: 1
    device_type: sw-400g
    ports:
      spine_up: { ports: p1, optic: qsfpdd-400g-dr4 }
      ocs_up:   { ports: p2, optic: qsfpdd-400g-fr4 }
  spine: { role: spine, count: 1, device_type: srv-400g, ports: { down: { ports: be1, optic: osfp-400g-dr4 } } }
  ocs:   { role: ocs,   count: 1, device_type: ocs-lc,   ports: { west: lc1 } }
topo:
  - { name: leaf-spine, from: { group: leaf, ports: spine_up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo8-smf }
  - { name: leaf-ocs,   from: { group: leaf, ports: ocs_up },   to: { group: ocs,   ports: west }, pattern: { type: mesh, per_pair: 1 }, cable: lc-smf }
`);
    const mhw = topoHardware(mixedLib, mv);
    expect(mhw.get('leaf')?.profile?.id).toBe('default');
    expect(hardwareProblems(mixedLib, mv, mhw)).toEqual([]);
  });

  it('validates fiber housing front/rear pass-through cableGender, empty breakoutProfiles devices, and passive OCS-to-OCS links', () => {
    const v = parseVirtual(`device_set_groups:
  sw:      { role: leaf,        count: 2, device_type: sw-800g,      ports: { up: { ports: "p{1-2}{a,b}", optic: osfp-800g-2xdr4-ihs } } }
  fh1:     { role: patch-panel, count: 1, device_type: fh-mpo8,      ports: { front: fc1/{1-8}, rear: rc1/{1-8} } }
  fh2:     { role: patch-panel, count: 1, device_type: fh-mpo8,      ports: { rear: rc1/{1-8} } }
  ocs_big: { role: ocs,         count: 1, device_type: ocs-empty-bp, ports: { east: lc{1-4} } }
  ocs_std: { role: ocs,         count: 1, device_type: ocs-lc,       ports: { west: lc{1-4} } }
topo:
  - { name: sw-fh1,  from: { group: sw,      ports: up },   to: { group: fh1,     ports: front }, pattern: { type: mesh, per_pair: 4 }, cable: mpo8-smf }
  - { name: fh1-fh2, from: { group: fh1,     ports: rear }, to: { group: fh2,     ports: rear },  pattern: { type: mesh, per_pair: 8 }, cable: mpo8-160f-trunk-smf }
  - { name: ocs-ocs, from: { group: ocs_std, ports: west }, to: { group: ocs_big, ports: east },  pattern: { type: mesh, per_pair: 4 }, cable: lc-smf }
`);
    const hw = topoHardware(lib, v);
    expect(hardwareProblems(lib, v, hw)).toEqual([]);

    const frontCompat = compatibleLinkCables(lib, v, v.links[0]!, hw).map((c) => c.id);
    expect(frontCompat).toContain('mpo8-smf');
    expect(frontCompat).not.toContain('mpo8-160f-trunk-smf');

    const rearCompat = compatibleLinkCables(lib, v, v.links[1]!, hw).map((c) => c.id);
    expect(rearCompat).toEqual(['mpo8-160f-trunk-smf']);
    expect(planLinkCables(lib, v, v.links[1]!, lib.cableMedia.get('mpo8-160f-trunk-smf')!, hw)?.qty).toBe(1);

    expect(compatibleLinkCables(lib, v, v.links[2]!, hw).map((c) => c.id)).toEqual(['lc-om4', 'lc-smf']);
  });
});

describe('topology hardware validation — overlapping and duplicate active ports', () => {
  const sw800 = makeSwitch800('sw-800g');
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
  const mmcHousing = device({
    id: 'fh-mmc16',
    category: 'patch-panel',
    ports: [
      portGroup({
        id: 'fm1',
        formFactor: 'MMC-16',
        count: 4,
        speedGbps: 0,
        lanes: 32,
        cableGender: 'male',
        connectorsPerPort: 2,
        connectorLayout: 'stacked',
        passThrough: { rearId: 'rm1', rearLabel: 'Rear M1', rearCableGender: 'female' },
      }),
    ],
  });
  const lib = library({ devices: [sw800, srv800, ocs, mmcHousing] });

  it('flags cross-pool overlaps, intra-pool duplicates, untyped aliases, cross-prefix aliases, and OCS repeats while allowing breakout lanes and multi-connector housings', () => {
    const overlapYaml = `device_set_groups:
  server: { role: server, count: 4, device_type: srv-800g, ports: { nic: { ports: be{1-2}, optic: osfp-800g-dr4-ihs } } }
  t0:
    role: tor
    count: 2
    device_type: sw-800g
    ports:
      down: { ports: osfp{1-4}, optic: osfp-800g-dr4-ihs }
      up:   { ports: osfp{4-7}, optic: osfp-800g-dr4-ihs }
  t1: { role: spine, count: 2, device_type: sw-800g, ports: { down: { ports: osfp{1-4}, optic: osfp-800g-dr4-ihs } } }
topo:
  - { name: srv-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-smf }
  - { name: t0-t1,  from: { group: t0,     ports: up },  to: { group: t1, ports: down }, pattern: { type: mesh, per_pair: 2 }, cable: mpo12-smf }
`;
    const v = parseVirtual(overlapYaml);
    const hw = topoHardware(lib, v);
    expect([...v.problems, ...hardwareProblems(lib, v, hw)].map((p) => p.message)).toEqual([
      'group t0: pool up: port osfp4 overlaps pool down (osfp/4)',
    ]);
    expect(compatibleLinkCables(lib, v, v.links[0]!, hw).map((c) => c.id)).toContain('mpo12-smf');
    expect(compatibleLinkCables(lib, v, v.links[1]!, hw)).toEqual([]);

    const vFixed = parseVirtual(setGroupField(overlapYaml, 't0', ['ports', 'up', 'ports'], 'osfp{5-8}'));
    expect(hardwareProblems(lib, vFixed)).toEqual([]);

    const vIntra = parseVirtual(`device_set_groups:
  t0: { role: tor, count: 1, device_type: sw-800g, ports: { down: [osfp{1-2}, osfp{2-3}] } }
  t1: { role: tor, count: 1, device_type: sw-800g, ports: { down: [osfp1, osfp1, osfp1] } }
`);
    expect(hardwareProblems(lib, vIntra).map((p) => p.message)).toEqual([
      'group t0: pool down: duplicate port osfp2 (osfp/2)',
      'group t1: pool down: duplicate port osfp1 (osfp/1)',
    ]);

    const vUntyped = parseVirtual(`device_set_groups:
  sw_cross:  { role: tor,         count: 2, ports: { down: osfp{1-4}, up: osfp{4-7} } }
  sw_padded: { role: leaf,        count: 1, ports: { down: osfp{01-04}, up: osfp{4-7} } }
  sw_lane:   { role: spine,       count: 1, ports: { down: osfp{1-4}, up: osfp{4-7}a } }
  sw_intra:  { role: server,      count: 2, ports: { nic: [be{1-2}, be{2-3}] } }
  pp_ok:     { role: patch-panel, count: 1, ports: { front: [mpo1, mpo1], rear: mpo{2-3} } }
`);
    expect(hardwareProblems(lib, vUntyped).map((p) => p.message)).toEqual([
      'group sw_cross: pool up: port osfp4 overlaps pool down',
      'group sw_padded: pool up: port osfp4 overlaps osfp04 in pool down',
      'group sw_lane: pool up: port osfp4a overlaps osfp4 in pool down',
      'group sw_intra: pool nic: duplicate port be2',
    ]);

    const vAliasedAndOcs = parseVirtual(`device_set_groups:
  t0:  { role: tor,  count: 1, device_type: sw-800g, ports: { down: etp{1-4}, up: osfp{4-7} } }
  t1:  { role: leaf, count: 1, device_type: sw-800g, ports: { down: etp1a, up: osfp1a } }
  ocs: { role: ocs,  count: 1, device_type: ocs-lc,  ports: { west: [lc1, lc1, lc4], east: lc{4-5} } }
`);
    expect(hardwareProblems(lib, vAliasedAndOcs).map((p) => p.message)).toEqual([
      'group t0: pool up: port osfp4 overlaps etp4 in pool down (osfp/4)',
      'group t1: pool up: port osfp1a overlaps etp1a in pool down (osfp/1 (lane a))',
      'group ocs: pool west: duplicate port lc1 (lc/1)',
      'group ocs: pool east: port lc4 overlaps pool west (lc/4)',
    ]);

    const vDacFirst = parseVirtual(`device_set_groups:
  server: { role: server, count: 2, device_type: sw-800g, ports: { nic: osfp{1-2} } }
  t0:
    role: tor
    count: 1
    device_type: sw-800g
    ports:
      down: osfp{1-4}
      up: { ports: "osfp{4-7}", optic: osfp-800g-dr4-ihs }
topo:
  - { name: srv-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: mesh, per_pair: 2 }, cable: dac-800g }
`);
    expect(hardwareProblems(lib, vDacFirst).map((p) => p.message)).toEqual([
      'group t0: pool up: port osfp4 overlaps pool down (osfp/4)',
    ]);
    expect(estimateTopoBom(lib, vDacFirst, {}).cableBom[0]!.qty).toBe(4);

    const vValidShared = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 1
    device_type: sw-800g
    ports:
      down: { ports: "osfp{1-2}a", optic: osfp-800g-2xdr4-ihs }
      up:   { ports: "osfp{1-2}b", optic: osfp-800g-2xdr4-ihs }
  fh:
    role: patch-panel
    count: 1
    device_type: fh-mmc16
    ports:
      front_a: [fm1_1a, fm1_1a]
      front_b: [fm1_1b, fm1_1b]
      rear: rm1_{1-4}
`);
    expect(hardwareProblems(lib, vValidShared)).toEqual([]);
  });
});

describe('topology hardware validation — IT rack designs, device category eligibility, and laser optics', () => {
  it('flags non-IT and empty rack designs in hardwareProblems, rackDesignProblems, and synthesizeDcLayoutFromTopo', () => {
    const sw = makeSwitch800('sw-1', 64, 'ToR Switch');
    const pdu = device({ id: 'pdu-1', name: 'Horizontal PDU', category: 'pdu' });
    const cduFrame = rackFrame({ id: 'cdu-frame', name: 'CDU Sidecar', kind: 'cdu' });
    const itFrame = rackFrame({ id: 'it-frame', name: '42RU IT Rack' });
    const lib = library({ devices: [sw, pdu], racks: [cduFrame, itFrame] });

    const cduWithSwitch = rackDesign({
      id: 'cdu-cooling-sidecar',
      name: 'CDU Cooling Sidecar',
      templateId: 'cdu-frame',
      abbr: 'CDU',
      placements: [newPlacement('sw1', 'sw-1', 'SW1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const emptyItRack = rackDesign({
      id: 'empty-it-rack',
      name: 'Empty IT Rack',
      templateId: 'it-frame',
      abbr: 'NET',
    });
    const validTorRack = rackDesign({
      id: 'tor-switch-rack',
      name: 'ToR Switch Rack',
      templateId: 'it-frame',
      abbr: 'TOR',
      placements: [newPlacement('sw1', 'sw-1', 'SW1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const designs = [cduWithSwitch, emptyItRack, validTorRack];

    expect(isItRackDesign(lib, cduWithSwitch)).toBe(false);
    expect(isItRackDesign(lib, validTorRack)).toBe(true);

    let src = setGroupField(SAMPLE_TOPOLOGY, 't0', ['device_type'], 'sw-1');
    src = setGroupField(src, 't0', ['rack_design'], 'cdu-cooling-sidecar');
    const v = parseVirtual(src);
    const hw = topoHardware(lib, v);
    const problems = hardwareProblems(lib, v, hw, designs);
    expect(problems.map((p) => p.message)).toContain(
      'group t0: rack_design "CDU Cooling Sidecar" (cdu-cooling-sidecar) uses an infrastructure (cdu) rack template instead of an IT rack template',
    );

    const synth = synthesizeDcLayoutFromTopo({ topo: v, rackDesigns: designs, lib });
    expect(synth.warnings).toContain(
      'Group "t0": rack design "CDU Cooling Sidecar" (cdu-cooling-sidecar) uses an infrastructure (cdu) rack template instead of an IT rack template.',
    );

    const emptyBoundV = parseVirtual(setGroupField(SAMPLE_TOPOLOGY, 't0', ['rack_design'], 'empty-it-rack'));
    expect(rackDesignProblems(lib, emptyBoundV, designs).map((p) => p.message)).toEqual([
      'group t0: rack_design "Empty IT Rack" (empty-it-rack) has no rack-mounted IT device placements',
    ]);
  });

  it('classifies topology-eligible device categories and laser source optics', () => {
    const categories: DeviceCategory[] = [
      'switch',
      'server',
      'patch-panel',
      'ocs',
      'console-server',
      'tester',
      'other',
      'pdu',
      'power-shelf',
      'dc-pdu',
      'cdu',
      'chiller',
      'blanking-panel',
    ];
    const devices = categories.map((cat) => device({ id: `d-${cat}`, category: cat }));
    const eligible = devices.filter(isTopoGroupDevice).map((d) => d.category).sort();
    expect(eligible).toEqual(['console-server', 'ocs', 'other', 'patch-panel', 'server', 'switch', 'tester']);

    const lib = library();
    expect(isLaserSourceOptic(lib.optics.get('elsfp-laser')!)).toBe(true);
    expect(isLaserSourceOptic(lib.optics.get('osfp-800g-2xdr4-ihs')!)).toBe(false);
  });
});

describe('receptacle graph and cable orientation brute-force equivalence', () => {
  const srv800 = device({
    id: 'srv-800g',
    category: 'server',
    ports: [
      portGroup({
        id: 'be',
        formFactor: 'OSFP',
        count: 4,
        speedGbps: 800,
        lanes: 8,
        breakoutModes: ['2x400G', '4x200G'],
      }),
    ],
    breakoutProfiles: [
      { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
      { id: 'be-2x400g', name: '2x400G', groupDefaults: { be: { mode: '2x400G', reach: '2xDR4+' } }, overrides: {} },
    ],
  });
  const sw800 = makeSwitch800('sw-800g');
  const sw400 = makeSwitch400('sw-400g');
  const lib = library({ devices: [srv800, sw800, sw400] });

  it('matches brute-force receptacle counts, cable orientations, compatible cables, problems, and BOM across mesh, round-robin, intra-group, map, filters, uneven sizes, 2xDR4+, shuffles, and breakouts', () => {
    const scenarios: { label: string; yaml: string }[] = [
      {
        label: '2xDR4+ mesh + round-robin + shared pool cursor advancement',
        yaml: `schema: dc-lab/topology@1
name: shared-pool-2xdr4
device_set_groups:
  server:
    role: nic
    count: 16
    device_type: srv-800g
    partitions: [ { key: su, count: 2 } ]
    ports: { nic: { ports: "be{1-4}{a,b}", optic: osfp-800g-2xdr4 } }
  t0:
    role: tor
    count: 8
    device_type: sw-800g
    partitions: [ { key: su, count: 2 } ]
    ports:
      down: { ports: "osfp{1-32}{a,b}", optic: osfp-800g-2xdr4-ihs }
      up:   { ports: "osfp{33-64}{a,b}", optic: osfp-800g-2xdr4-ihs }
  t1:
    role: leaf
    count: 6
    device_type: sw-800g
    ports: { down: { ports: "osfp{1-32}{a,b}", optic: osfp-800g-2xdr4-ihs } }
topo:
  - { name: s-t0-first,  from: { group: server, key: "\${su}", ports: nic }, to: { group: t0, key: "\${su}", ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-smf }
  - { name: s-t0-second, from: { group: server, key: "\${su}", ports: nic }, to: { group: t0, key: "\${su}", ports: down }, pattern: { type: round-robin, per_pair: 3 }, cable: mpo8-4x2-shuffle-smf }
  - { name: t0-t1-nondivisible-rr, from: { group: t0, ports: up }, to: { group: t1, ports: down }, pattern: { type: round-robin, per_pair: 2 }, cable: mpo8-2x2-shuffle-smf }
`,
      },
      {
        label: '4x4 / 2x2 / 4x2 shuffles + breakout DAC + sFrom < sTo round-robin',
        yaml: `schema: dc-lab/topology@1
name: shuffles-and-breakout
device_set_groups:
  a: { role: tor,  count: 8,  device_type: sw-400g, partitions: [ { key: pod, count: 2 } ], ports: { p: { ports: "qsfpdd{1-16}" } } }
  b: { role: leaf, count: 16, device_type: sw-400g, partitions: [ { key: pod, count: 2 } ], ports: { p: { ports: "qsfpdd{1-16}" } } }
  c: { role: tor,  count: 8,  device_type: sw-800g, ports: { p: { ports: "osfp{1-16}{a,b}", optic: osfp-800g-2xdr4-ihs } } }
  d: { role: leaf, count: 8,  device_type: sw-800g, ports: { p: { ports: "osfp{1-16}{a,b}", optic: osfp-800g-2xdr4-ihs } } }
topo:
  - { name: sparse-rr,        from: { group: a, key: "\${pod}", ports: p }, to: { group: b, key: "\${pod}", ports: p }, pattern: { type: round-robin, per_pair: 1 }, cable: dac-400g-qsfpdd }
  - { name: shuffle-mesh-4x4, from: { group: c, ports: p }, to: { group: d, ports: p }, pattern: { type: mesh, per_pair: 1 }, cable: mpo8-4x4-shuffle-smf }
`,
      },
      {
        label: 'intra-group mesh and round-robin ring on shared and distinct pools',
        yaml: `schema: dc-lab/topology@1
name: intra-group-topologies
device_set_groups:
  ring_nodes:
    role: nic
    count: 16
    device_type: sw-800g
    partitions: [ { key: su, count: 4 } ]
    ports:
      east_west: { ports: "osfp{1-32}{a,b}", optic: osfp-800g-2xdr4-ihs }
      tx: { ports: "osfp{33-48}{a,b}", optic: osfp-800g-2xdr4-ihs }
      rx: { ports: "osfp{49-64}{a,b}", optic: osfp-800g-2xdr4-ihs }
topo:
  - { name: su-full-mesh,       from: { group: ring_nodes, key: "\${su}", ports: east_west }, to: { group: ring_nodes, key: "\${su}", ports: east_west }, pattern: { type: mesh, per_pair: 2 }, cable: mpo12-smf }
  - { name: su-ring-split-pool, from: { group: ring_nodes, key: "\${su}", ports: tx },        to: { group: ring_nodes, key: "\${su}", ports: rx },        pattern: { type: round-robin, per_pair: 2 }, cable: mpo12-smf }
`,
      },
      {
        label: 'mapped, filtered, uneven sizes, and 1x800G dual-receptacle (lpr < 1) links',
        yaml: `schema: dc-lab/topology@1
name: map-filters-uneven
device_set_groups:
  srv:
    role: nic
    count: 12
    device_type: sw-800g
    partitions: [ { key: zone, sizes: { a: 4, b: 8 } } ]
    ports: { up: { ports: "osfp{1-16}", optic: osfp-800g-2xdr4-ihs } }
  tor:
    role: tor
    count: 8
    device_type: sw-800g
    partitions: [ { key: plane, count: 2 } ]
    ports: { down: { ports: "osfp{1-32}", optic: osfp-800g-2xdr4-ihs } }
topo:
  - name: mapped-filtered
    from: { group: srv, key: "\${zone}", ports: up, filter: { "zone.index": "1-4" } }
    to:   { group: tor, key: "\${plane}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
    map: [ { from: ["a", "b"], to: "1" } ]
    cable: mpo12-smf
`,
      },
    ];

    for (const { label, yaml } of scenarios) {
      const v = parseVirtual(yaml);
      const hw = topoHardware(lib, v);
      const rawMap = expandVirtualLinks(v.groups, v.links);

      for (const link of v.links) {
        const rawPairs = rawMap.get(link) ?? expandVirtualLink(v, link);
        for (const direct of [false, true]) {
          const fastGraph = buildLinkReceptacleGraph(lib, v, link, direct, hw);
          const refGraph = referenceReceptacleGraph(lib, v, link, direct, hw, rawPairs);

          expect(fastGraph.usedFromReceptacles, `${label} (${link.name}, direct=${direct}) usedFrom`).toBe(
            refGraph.usedFromReceptacles,
          );
          expect(fastGraph.usedToReceptacles, `${label} (${link.name}, direct=${direct}) usedTo`).toBe(
            refGraph.usedToReceptacles,
          );

          for (const cable of lib.cableMedia.items()) {
            if (isDirectAttach(cable.type) !== direct) continue;
            const fastOrient = orientLinkCable(lib, v, link, cable, hw, undefined, fastGraph);
            const refOrient = orientLinkCable(lib, v, link, cable, hw, rawPairs, refGraph);
            expect(fastOrient, `${label} (${link.name}, cable=${cable.id})`).toEqual(refOrient);
          }
        }

        const fastCompat = compatibleLinkCables(lib, v, link, hw).map((c) => c.id);
        const refCompat = lib.cableMedia
          .items()
          .filter(
            (c) =>
              !orientLinkCable(
                lib,
                v,
                link,
                c,
                hw,
                rawPairs,
                referenceReceptacleGraph(lib, v, link, isDirectAttach(c.type), hw, rawPairs),
              ).problem,
          )
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((c) => c.id);
        expect(fastCompat, `${label} (${link.name}) compatibleLinkCables`).toEqual(refCompat);
      }

      expect(estimateTopoBom(lib, v, {}, hw)).toEqual(estimateTopoBom(lib, v, {}));
      expect(hardwareProblems(lib, v, hw)).toEqual(hardwareProblems(lib, v));
    }
  });

  it('accepts matching MMF SR8 pigtails and flags SMF fiber contradictions on topology links', () => {
    const sw = device({
      id: 'sw-osfp',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8, heatSink: 'IHS' })],
    });
    const base = { ...newOptic('pt-ihs', 'pigtail'), heatSink: 'IHS' as const };
    const sr8Good = withPigtail(withOpticReach(base, 'SR8'), {
      count: 1,
      connector: 'MPO-16',
      fiberType: 'fiber-mm',
      lengthM: 1,
      gender: 'male',
    });
    const sr8BadFiber = withPigtail(sr8Good, { ...sr8Good.pigtail!, fiberType: 'fiber-sm' });

    const goodLib = library({ devices: [sw], optics: [sr8Good] });
    const badLib = library({ devices: [sw], optics: [sr8BadFiber] });
    const sr8Topo = parseVirtual(`device_set_groups:
  a:
    role: tor
    count: 1
    device_type: ${sw.id}
    ports:
      p: { ports: osfp1, optic: pt-ihs }
  b:
    role: spine
    count: 1
    device_type: ${sw.id}
    ports:
      p: { ports: osfp1, optic: pt-ihs }
topo:
  - { name: a-b, from: { group: a, ports: p }, to: { group: b, ports: p }, pattern: { type: mesh, per_pair: 1 } }
`);

    expect(hardwareProblems(goodLib, sr8Topo)).toEqual([]);
    expect(compatibleLinkCables(goodLib, sr8Topo, sr8Topo.links[0]!).map((c) => c.id)).toContain('mpo16-mmf');

    expect(compatibleCables(badLib, sw.ports[0]!, sr8BadFiber)).toEqual([]);
    expect(compatibleLinkCables(badLib, sr8Topo, sr8Topo.links[0]!)).toEqual([]);
    expect(hardwareProblems(badLib, sr8Topo).map((p) => p.message)).toContain(
      'group a: pool p: New pigtail optic: SR8 uses Multimode (MMF) fiber, not Single-mode (SMF)',
    );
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

  it('resolves unprefixed p1..p4 to the first data group and explicit group prefixes while excluding mgmt ports from dataPorts', () => {
    const multiGroupServer = device({
      id: 'multi-group-gpu-server',
      category: 'server',
      height: { units: 8 },
      ports: [
        portGroup({ id: 'be', face: 'rear', role: 'data', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 }),
        portGroup({ id: 'fe', face: 'rear', role: 'data', formFactor: 'QSFP112', count: 4, speedGbps: 400, lanes: 4 }),
        portGroup({ id: 'ibmgmt', face: 'rear', role: 'data', formFactor: 'QSFP28', count: 2, speedGbps: 100, lanes: 4 }),
        portGroup({ id: 'bmc', face: 'rear', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1 }),
        portGroup({ id: 'lom', face: 'rear', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 10, lanes: 1 }),
      ],
    });
    const data = dataPorts(multiGroupServer);
    expect(data).toHaveLength(10);
    expect(data.every((p) => p.group.role === 'data')).toBe(true);
    expect(cageOf(multiGroupServer, data, 'p1')?.ref).toBe('be/1');
    expect(cageOf(multiGroupServer, data, 'p4')?.ref).toBe('be/4');
    expect(cageOf(multiGroupServer, data, 'fe1')?.ref).toBe('fe/1');
    expect(cageOf(multiGroupServer, data, 'fe2')?.ref).toBe('fe/2');
    expect(cageOf(multiGroupServer, data, 'ibmgmt1')?.ref).toBe('ibmgmt/1');
    expect(cageOf(multiGroupServer, data, 'ibmgmt2')?.ref).toBe('ibmgmt/2');
  });
});

function makeSharedCageDevices() {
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
      {
        id: 'all-4x200g',
        name: 'All 4x200G, 2xDR4+',
        groupDefaults: { osfp: { mode: '4x200G', reach: '2xDR4+' } },
        overrides: {},
      },
    ],
  });
  return { swQsfpdd, swOsfp };
}

describe('topology hardware validation and shared-cage pool optics', () => {
  it('validates group.rack_design against rack-mounted device placements including shared multi-tier racks', () => {
    const gpuDev = device({
      id: 'gpu-1u',
      name: '1U GPU Tray',
      category: 'server',
      height: { units: 1 },
      ports: [portGroup({ id: 'be', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const swOsfp = device({
      id: 'sw-osfp',
      name: '64x800G OSFP Switch',
      category: 'switch',
      height: { units: 2 },
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', heatSink: 'IHS', count: 64, speedGbps: 800, lanes: 8 })],
    });
    const swQsfp = device({
      id: 'sw-qsfp',
      name: '32x400G QSFP-DD Switch',
      category: 'switch',
      height: { units: 1 },
      ports: [portGroup({ id: 'qsfpdd', formFactor: 'QSFP-DD', count: 32, speedGbps: 400, lanes: 8 })],
    });
    const lib = library({ devices: [gpuDev, swOsfp, swQsfp] });

    const sharedRack = rackDesign({
      id: 'colocated-su-rack',
      name: 'Co-located SU Rack',
      templateId: 'network-42ru-600',
      placements: [
        { ...newPlacement('p-gpu', gpuDev.id, 'GPU1', { kind: 'rack', position: 1, face: 'front' }), repeat: 16 },
        newPlacement('p-tor-1', swOsfp.id, 'T0-1', { kind: 'rack', position: 20, face: 'front' }),
        newPlacement('p-tor-2', swOsfp.id, 'T0-2', { kind: 'rack', position: 22, face: 'front' }),
      ],
    });
    const wrongMountRack = rackDesign({
      id: 'side-only-rack',
      name: 'Side Only Rack',
      templateId: 'network-42ru-600',
      placements: [newPlacement('p-side', swOsfp.id, 'SIDE1', { kind: 'side', elementId: 'pdu-l', slot: 1 })],
    });
    const spineOnlyRack = rackDesign({
      id: 'spine-rack',
      name: 'Spine Rack',
      templateId: 'network-42ru-600',
      placements: [newPlacement('p-sp', swQsfp.id, 'SP1', { kind: 'rack', position: 10, face: 'front' })],
    });
    const designs = [sharedRack, wrongMountRack, spineOnlyRack];

    const colocatedV = parseVirtual(`device_set_groups:
  server:
    role: server
    count: 32
    device_type: ${gpuDev.id}
    rack_design: colocated-su-rack
    ports: { nic: be{1-4} }
  t0:
    role: tor
    count: 4
    device_type: ${swOsfp.id}
    rack_design: colocated-su-rack
    ports: { down: osfp{1-32} }
`);
    expect(colocatedV.problems).toEqual([]);
    expect(colocatedV.groups.map((g) => [g.name, g.rackDesign])).toEqual([
      ['server', 'colocated-su-rack'],
      ['t0', 'colocated-su-rack'],
    ]);
    expect(hardwareProblems(lib, colocatedV, topoHardware(lib, colocatedV), designs)).toEqual([]);

    const badRackV = parseVirtual(`device_set_groups:
  g_missing:
    role: tor
    count: 1
    device_type: ${swOsfp.id}
    rack_design: ghost-rack
    ports: { p: osfp1 }
  g_wrong_dev:
    role: tor
    count: 1
    device_type: ${swOsfp.id}
    rack_design: spine-rack
    ports: { p: osfp1 }
  g_side_only:
    role: tor
    count: 1
    device_type: ${swOsfp.id}
    rack_design: side-only-rack
    ports: { p: osfp1 }
`);
    expect(badRackV.problems).toEqual([]);
    expect(hardwareProblems(lib, badRackV)).toEqual([]);

    const rdProblems = rackDesignProblems(lib, badRackV, designs);
    expect(rdProblems.map((p) => p.message)).toEqual([
      'group g_missing: rack_design "ghost-rack" is not in Rack Designer',
      `group g_wrong_dev: rack_design "Spine Rack" (spine-rack) has no rack-mounted placement of ${swOsfp.name} (${swOsfp.id})`,
      `group g_side_only: rack_design "Side Only Rack" (side-only-rack) has no rack-mounted placement of ${swOsfp.name} (${swOsfp.id})`,
    ]);
    expect(hardwareProblems(lib, badRackV, topoHardware(lib, badRackV), designs).map((p) => p.message)).toEqual(
      rdProblems.map((p) => p.message),
    );
  });

  it('accepts mounted sidepod-patch-panel placements and rejects unmounted side/rail or PDU-only racks', () => {
    const sidepodPanel = device({
      id: 'spp-2u',
      name: '2RU Sidepod Panel',
      category: 'sidepod-patch-panel',
      height: { units: 2 },
      ports: [portGroup({ id: 'mpo', formFactor: 'MPO-12', count: 12, speedGbps: 0, lanes: 4, cableGender: 'female' })],
    });
    const pdu = device({
      id: 'pdu-0u',
      name: '0U PDU',
      category: 'pdu',
      height: { units: 0 },
    });
    const shortSlotRack = rackFrame({
      id: 'short-sidepod-rack',
      name: 'Short Sidepod Rack',
      units: 48,
      sideElements: [
        {
          id: 'sidepod-l',
          name: 'Sidepod L',
          side: 'left',
          widthMm: 100,
          depthMm: 600,
          weightKg: 10,
          faces: 'front',
          accepts: ['sidepod-patch-panel'],
          slots: [{ position: 48, units: 1 }],
        },
        {
          id: 'pdu-bay-l',
          name: 'PDU Bay L',
          side: 'left',
          widthMm: 60,
          depthMm: 600,
          weightKg: 5,
          faces: 'rear',
          accepts: ['pdu'],
          slots: [{ position: 1, units: 48 }],
        },
      ],
    });
    const validSlotRack = rackFrame({
      id: 'valid-sidepod-rack',
      name: 'Valid Sidepod Rack',
      units: 48,
      sideElements: [
        {
          id: 'sidepod-l',
          name: 'Sidepod L',
          side: 'left',
          widthMm: 100,
          depthMm: 600,
          weightKg: 10,
          faces: 'front',
          accepts: ['sidepod-patch-panel'],
          slots: [{ position: 47, units: 2 }],
        },
      ],
    });
    const lib = library({ devices: [sidepodPanel, pdu], racks: [shortSlotRack, validSlotRack] });

    const unmountedDesign = rackDesign({
      id: 'unmounted-spp-rack',
      name: 'Unmounted Sidepod Rack',
      templateId: shortSlotRack.id,
      placements: [
        newPlacement('on-rails', sidepodPanel.id, 'SPP1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('too-tall', sidepodPanel.id, 'SPP2', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
        newPlacement('in-pdu-bay', sidepodPanel.id, 'SPP3', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
        newPlacement('pdu-ok', pdu.id, 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
      ],
    });
    const validDesign = rackDesign({
      id: 'valid-spp-rack',
      name: 'Valid Sidepod Rack',
      templateId: validSlotRack.id,
      placements: [newPlacement('spp1', sidepodPanel.id, 'SPP1', { kind: 'side', elementId: 'sidepod-l', slot: 1 })],
    });
    const rackDesigns = [unmountedDesign, validDesign];

    const checkV = parseVirtual(`device_set_groups:
  bad_typed:
    role: patch
    count: 1
    device_type: ${sidepodPanel.id}
    rack_design: unmounted-spp-rack
    ports: { front: mpo1 }
  bad_untyped:
    role: patch
    count: 1
    rack_design: unmounted-spp-rack
    ports: { front: mpo1 }
  ok_untyped:
    role: patch
    count: 1
    rack_design: valid-spp-rack
    ports: { front: mpo1 }
`);
    expect(rackDesignProblems(lib, checkV, rackDesigns).map((p) => p.message)).toEqual([
      `group bad_typed: rack_design "Unmounted Sidepod Rack" (unmounted-spp-rack) has no rack-mounted placement of ${sidepodPanel.name} (${sidepodPanel.id})`,
      'group bad_untyped: rack_design "Unmounted Sidepod Rack" (unmounted-spp-rack) has no rack-mounted IT device placements',
    ]);
  });

  it('flags conflicting, cross-prefix, untyped, and DAC shared-cage optic conflicts while inheriting valid sibling optics and filtering by breakout mode', () => {
    const { swQsfpdd, swOsfp } = makeSharedCageDevices();
    const lib = library({ devices: [swQsfpdd, swOsfp] });

    const conflictingYaml = `schema: dc-lab/topology@1
name: conflict-pod
device_set_groups:
  server:
    role: server
    count: 8
    device_type: ${swQsfpdd.id}
    ports:
      nic: { ports: qsfpdd1, optic: qsfpdd-400g-dr4 }
  t0:
    role: tor
    count: 2
    device_type: ${swOsfp.id}
    ports:
      down: { ports: "osfp{1-4}a", optic: osfp-800g-2xdr4-ihs }
      up:   { ports: "osfp{1-4}b", optic: osfp-800g-2xfr4-ihs }
  spine:
    role: spine
    count: 1
    device_type: ${swQsfpdd.id}
    ports:
      down: { ports: "qsfpdd{1-8}", optic: qsfpdd-400g-fr4 }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: round-robin, per_pair: 1 }, cable: mpo12-smf }
  - { name: t0-spine, from: { group: t0, ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 4 }, cable: lc-smf }
`;
    const vConf = parseVirtual(conflictingYaml);
    const hwConf = topoHardware(lib, vConf);
    expect(hardwareProblems(lib, vConf, hwConf).map((p) => p.message)).toEqual([
      'group t0: pool up: 800G OSFP 2xFR4 IHS conflicts with 800G OSFP 2xDR4+ IHS in pool down on cage osfp/1 (and 3 more)',
    ]);
    const t0Conf = vConf.groups.find((g) => g.name === 't0')!;
    expect(isPoolOpticValid(lib, t0Conf, 'down', hwConf.get('t0'))).toBe(true);
    expect(isPoolOpticValid(lib, t0Conf, 'up', hwConf.get('t0'))).toBe(false);
    expect(compatiblePoolOptics(lib, t0Conf, 'up', hwConf.get('t0')?.device, hwConf.get('t0')).map((o) => o.id)).toEqual([
      'osfp-800g-2xdr4-ihs',
    ]);
    expect(compatibleLinkCables(lib, vConf, vConf.links[1]!, hwConf)).toEqual([]);

    const vCross = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 1
    device_type: ${swOsfp.id}
    ports:
      p1: { ports: etp1a, optic: osfp-800g-2xdr4-ihs }
      p2: { ports: osfp2a, optic: osfp-800g-2xfr4-ihs }
      p3: { ports: "osfp{1-2}b", optic: osfp-800g-2xfr4-ihs }
`);
    const hwCross = topoHardware(lib, vCross);
    expect(hardwareProblems(lib, vCross, hwCross).map((p) => p.message)).toEqual([
      'group t0: pool p3: 800G OSFP 2xFR4 IHS conflicts with 800G OSFP 2xDR4+ IHS in pool p1 on cage osfp/1',
    ]);
    expect(compatiblePoolOptics(lib, vCross.groups[0]!, 'p3', hwCross.get('t0')?.device, hwCross.get('t0'))).toEqual([]);

    const untypedConflict = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 2
    ports:
      down: { ports: "osfp{1-2}a", optic: osfp-800g-2xdr4-ihs }
      up:   { ports: "osfp{1-2}b", optic: osfp-800g-2xfr4-ihs }
  spine:
    role: spine
    count: 1
    ports:
      down: { ports: "p{1-4}", optic: qsfpdd-400g-fr4 }
topo:
  - { name: t0-spine, from: { group: t0, ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 2 }, cable: lc-smf }
`);
    expect(hardwareProblems(lib, untypedConflict).map((p) => p.message)).toEqual([
      'group t0: pool up: 800G OSFP 2xFR4 IHS conflicts with 800G OSFP 2xDR4+ IHS in pool down on cage osfp1 (and 1 more)',
    ]);

    const vDac = parseVirtual(`device_set_groups:
  server:
    role: server
    count: 1
    device_type: ${swOsfp.id}
    ports: { nic: osfp1a }
  t0:
    role: tor
    count: 1
    device_type: ${swOsfp.id}
    ports:
      down: osfp1a
      up: { ports: osfp1b, optic: osfp-800g-2xdr4-ihs }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: dac-800g }
`);
    expect(hardwareProblems(lib, vDac).map((p) => p.message)).toEqual([
      `server-t0: ${lib.cableMedia.get('dac-800g')!.name} plugs into the cage itself, so t0 up takes no optic on cage osfp/1`,
    ]);
    expect(compatibleLinkCables(lib, vDac, vDac.links[0]!)).toEqual([]);

    const stripedPodYaml = `device_set_groups:
  server:
    role: server
    count: 8
    device_type: ${swQsfpdd.id}
    ports: { nic: { ports: p1, optic: qsfpdd-400g-dr4 } }
  t0:
    role: tor
    count: 2
    device_type: ${swOsfp.id}
    ports:
      down: etp{1-4}a
      up: { ports: "etp{1-4}b", optic: osfp-800g-2xdr4-ihs }
  spine:
    role: spine
    count: 1
    device_type: ${swQsfpdd.id}
    ports: { down: { ports: "p{1-8}", optic: qsfpdd-400g-dr4 } }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: round-robin, per_pair: 1 } }
  - { name: t0-spine, from: { group: t0, ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 4 }, cable: mpo12-smf }
`;
    const vStriped = parseVirtual(stripedPodYaml);
    const hwStriped = topoHardware(lib, vStriped);
    expect(hardwareProblems(lib, vStriped, hwStriped)).toEqual([]);
    const t0Striped = vStriped.groups.find((g) => g.name === 't0')!;
    expect(resolveValidPoolOptic(lib, t0Striped, 'down', hwStriped.get('t0'))).toBeUndefined();
    expect(resolveEffectivePoolOptic(lib, t0Striped, 'down', hwStriped.get('t0'))?.id).toBe('osfp-800g-2xdr4-ihs');

    const vPartial = parseVirtual(`device_set_groups:
  server: { role: server, count: 16, device_type: ${swQsfpdd.id}, ports: { nic: { ports: p1, optic: qsfpdd-400g-dr4 } } }
  t0:
    role: tor
    count: 2
    device_type: ${swOsfp.id}
    ports:
      down: etp{1-8}a
      up: { ports: "etp{1-4}b", optic: osfp-800g-2xdr4-ihs }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: round-robin, per_pair: 1 }, cable: mpo12-smf }
`);
    const hwPartial = topoHardware(lib, vPartial);
    expect(resolveEffectivePoolOptic(lib, vPartial.groups[1]!, 'down', hwPartial.get('t0'))).toBeUndefined();
    expect(
      compatiblePoolOptics(lib, vPartial.groups[1]!, 'down', hwPartial.get('t0')?.device, hwPartial.get('t0')).map((o) => o.id),
    ).toEqual(['osfp-800g-2xdr4-ihs']);
    expect(hardwareProblems(lib, vPartial, hwPartial).map((p) => p.message)).toEqual([
      'server-t0: MPO-12F to MPO-12F SMF patch (12F, Type B) needs an optic in t0 down',
    ]);

    const v4x200 = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 1
    device_type: ${swOsfp.id}
    ports:
      down: etp{1-4}{a-d}
`);
    const hw4x200 = topoHardware(lib, v4x200);
    expect(
      compatiblePoolOptics(lib, v4x200.groups[0]!, 'down', hw4x200.get('t0')?.device, hw4x200.get('t0')).map((o) => o.id),
    ).toEqual(['osfp-800g-2xdr4-lpo-ihs', 'osfp-800g-2xdr4-ihs', 'osfp-800g-2xsr4-ihs']);

    const badSingleLane = setGroupField(
      stripedPodYaml,
      't0',
      ['ports', 'down'],
      { ports: 'etp{1-4}a', optic: 'osfp-800g-dr8-ihs' },
      { block: true },
    );
    const vBadMode = parseVirtual(badSingleLane);
    expect(hardwareProblems(lib, vBadMode, topoHardware(lib, vBadMode)).map((p) => p.message)).toEqual([
      'group t0: pool down: 800G OSFP DR8 IHS does not support 2x400G breakout',
    ]);

    const badFormFactor = setGroupField(
      stripedPodYaml,
      't0',
      ['ports', 'down'],
      { ports: 'etp{1-4}a', optic: 'qsfpdd-400g-dr4' },
      { block: true },
    );
    const vBadFf = parseVirtual(badFormFactor);
    expect(hardwareProblems(lib, vBadFf, topoHardware(lib, vBadFf)).map((p) => p.message)).toEqual([
      'group t0: pool down: 400G QSFP-DD DR4 does not fit the OSFP cages',
    ]);
  });
});
