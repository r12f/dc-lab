import { describe, expect, it } from 'vitest';
import { newPlacement } from '../design/placement';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { setGroupField } from './edit';
import {
  compatibleLinkCables,
  compatiblePoolOptics,
  hardwareProblems,
  isPoolOpticValid,
  rackDesignProblems,
  resolveEffectivePoolOptic,
  resolveValidPoolOptic,
  topoHardware,
} from './hardware';
import { parseVirtual } from './virtual';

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
