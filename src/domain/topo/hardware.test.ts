import { describe, expect, it } from 'vitest';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { newPlacement } from '../design/placement';
import { DEVICE_TEMPLATES } from '../device/templates';
import type { DeviceCategory } from '../device/types';
import { synthesizeDcLayoutFromTopo } from '../layout/from-topo';
import type { Library } from '../library/library';
import { isDirectAttach } from '../optics/cable-types';
import { newOptic, withOpticReach, withPigtail } from '../optics/factory';
import { cablesPerPort, compatibleCables } from '../ports/optic-match';
import { estimateTopoBom } from './bom';
import { setGroupField } from './edit';
import { expandVirtualLink, expandVirtualLinks, type RawPortPair } from './expand';
import {
  buildLinkReceptacleGraph,
  compatibleLinkCables,
  compatiblePoolOptics,
  hardwareProblems,
  isItRackDesign,
  isLaserSourceOptic,
  isPoolOpticValid,
  isTopoGroupDevice,
  orientLinkCable,
  planLinkCables,
  rackDesignProblems,
  topoHardware,
  type GroupHardware,
  type LinkReceptacleGraph,
} from './hardware';
import { SAMPLE_TOPOLOGY } from './sample';
import { parseVirtual, portNumber, type VLink, type VirtualTopo } from './virtual';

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
