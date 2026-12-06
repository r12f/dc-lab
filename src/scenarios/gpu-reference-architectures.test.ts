import { describe, expect, it } from 'vitest';
import { applicableCables, placementConnectors, planAssignments, planCable } from '../domain/design/cable-assign';
import { designIssues } from '../domain/design/issues';
import { computeRackMetrics } from '../domain/design/metrics';
import { newPlacement } from '../domain/design/placement';
import type { Placement } from '../domain/design/types';
import { PSU_GROUP_ID } from '../domain/device/ports';
import { estimateTopoBom } from '../domain/topo/bom';
import { compatibleLinkCables, hardwareProblems, orientLinkCable, topoHardware } from '../domain/topo/hardware';
import { parseVirtual } from '../domain/topo/virtual';
import { device, library, portGroup, rackDesign } from '../test/builders';

describe('GPU rack and SU reference architecture scenarios', () => {
  const gpuServer8u = device({
    id: 'gpu-server-8u',
    name: '8RU 8-GPU Server',
    category: 'server',
    height: { units: 8 },
    depthMm: 897,
    weightKg: 130,
    power: { typicalW: 8500, maxW: 10_200 },
    psus: { count: 6, inlet: 'C20', ratedW: 3300 },
    ports: [
      portGroup({ id: 'be', face: 'rear', role: 'data', formFactor: 'OSFP', heatSink: 'IHS', count: 4, speedGbps: 800, lanes: 8, breakoutModes: ['1x800G', '2x400G'] }),
      portGroup({ id: 'fe', face: 'rear', role: 'data', formFactor: 'QSFP112', count: 4, speedGbps: 400, lanes: 4, breakoutModes: ['1x400G'] }),
      portGroup({ id: 'ibmgmt', face: 'rear', role: 'data', formFactor: 'QSFP28', count: 2, speedGbps: 100, lanes: 4, breakoutModes: ['1x100G'] }),
      portGroup({ id: 'bmc', face: 'rear', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1 }),
      portGroup({ id: 'lom', face: 'rear', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 10, lanes: 1 }),
    ],
    breakoutProfiles: [
      { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
      { id: 'be-2x400g', name: 'BE 2x400G', groupDefaults: { be: { mode: '2x400G', reach: '2xDR4+' } }, overrides: {} },
    ],
  });

  const gpuTray1u = device({
    id: 'gpu-tray-1u',
    name: '1RU Liquid-Cooled GPU Tray',
    category: 'server',
    height: { units: 1 },
    depthMm: 800,
    weightKg: 34,
    power: { typicalW: 6200, maxW: 7400 },
    psus: undefined,
    ports: [
      portGroup({ id: 'be', face: 'front', role: 'data', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8, breakoutModes: ['1x800G', '2x400G'] }),
      portGroup({ id: 'fe', face: 'front', role: 'data', formFactor: 'QSFP112', count: 2, speedGbps: 400, lanes: 4, breakoutModes: ['1x400G', '1x200G'] }),
      portGroup({ id: 'bmc', face: 'front', role: 'mgmt', formFactor: 'RJ45', count: 2, speedGbps: 1, lanes: 1 }),
      portGroup({ id: 'lom', face: 'front', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1 }),
    ],
    breakoutProfiles: [
      { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
      { id: 'be-2x400g', name: 'BE 2x400G', groupDefaults: { be: { mode: '2x400G', reach: '2xDR4+' } }, overrides: {} },
      {
        id: 'be-2x400g-fe-200g',
        name: 'BE 2x400G + FE 200G',
        groupDefaults: {
          be: { mode: '2x400G', reach: '2xDR4+' },
          fe: { mode: '1x200G', reach: 'FR4' },
        },
        overrides: {},
      },
    ],
  });

  const scaleupSwitchTray = device({
    id: 'scaleup-sw-tray',
    name: '1RU Scale-Up Switch Tray',
    category: 'switch',
    height: { units: 1 },
    weightKg: 24,
    power: { typicalW: 650, maxW: 800 },
    psus: undefined,
    ports: [portGroup({ id: 'bmc', face: 'front', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1 })],
  });

  const powerShelf110 = device({
    id: 'ps-mgx-110kw',
    name: '3RU 110kW Power Shelf',
    category: 'power-shelf',
    height: { units: 3 },
    weightKg: 55,
    power: { typicalW: 0, maxW: 0, capacityW: 109_800 },
    psus: { count: 6, inlet: 'Busbar', ratedW: 18_300, layout: 'row' },
    ports: [
      portGroup({ id: 'bmc', face: 'front', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1 }),
      portGroup({ id: 'sync', face: 'rear', role: 'mgmt', formFactor: 'RJ45', count: 2, speedGbps: 0, lanes: 1 }),
    ],
  });

  const pdu2u3ph = device({
    id: 'pdu-2ru-3ph',
    name: '2RU 3-Phase PDU 34.6kW',
    category: 'pdu',
    height: { units: 2 },
    weightKg: 14,
    power: { typicalW: 0, maxW: 0, capacityW: 34_600 },
    pdu: { phases: 3, voltageV: 415, inputCurrentA: 60, inputPlug: 'IEC 60309 3P+N+E 60A' },
    ports: [
      portGroup({ id: 'bank-a-c19', face: 'rear', role: 'outlet', formFactor: 'C19', count: 4, bank: 'A', phase: 'L1-L2', breakerA: 20 }),
      portGroup({ id: 'bank-b-c19', face: 'rear', role: 'outlet', formFactor: 'C19', count: 4, bank: 'B', phase: 'L2-L3', breakerA: 20 }),
      portGroup({ id: 'bank-c-c19', face: 'rear', role: 'outlet', formFactor: 'C19', count: 4, bank: 'C', phase: 'L3-L1', breakerA: 20 }),
      portGroup({ id: 'mgmt', face: 'rear', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1 }),
    ],
  });

  const oobAcSwitch = device({
    id: 'oob-ac',
    name: '48x1G OOB Switch (AC)',
    category: 'switch',
    height: { units: 1 },
    power: { typicalW: 100, maxW: 180 },
    psus: { count: 2, inlet: 'C14', ratedW: 300 },
    ports: [portGroup({ id: 'copper', face: 'front', role: 'data', formFactor: 'RJ45', count: 48, speedGbps: 1, lanes: 1 })],
  });

  const oobBusbarSwitch = device({
    id: 'oob-busbar',
    name: '48x1G OOB Switch (Busbar)',
    category: 'switch',
    height: { units: 1 },
    power: { typicalW: 100, maxW: 180 },
    psus: undefined,
    ports: [portGroup({ id: 'copper', face: 'front', role: 'data', formFactor: 'RJ45', count: 48, speedGbps: 1, lanes: 1 })],
  });

  const switch800 = device({
    id: 'sw-64x800g',
    name: '64x800G OSFP Switch',
    category: 'switch',
    height: { units: 2 },
    power: { typicalW: 1600, maxW: 2800 },
    ports: [
      portGroup({
        id: 'osfp',
        formFactor: 'OSFP',
        heatSink: 'IHS',
        count: 64,
        speedGbps: 800,
        lanes: 8,
        breakoutModes: ['1x800G', '2x400G', '4x200G'],
      }),
    ],
    breakoutProfiles: [
      { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
      { id: 'all-2x400g', name: 'All 2x400G', groupDefaults: { osfp: { mode: '2x400G', reach: '2xDR4+' } }, overrides: {} },
      { id: 'all-4x200g', name: 'All 4x200G', groupDefaults: { osfp: { mode: '4x200G', reach: '2xDR4+' } }, overrides: {} },
    ],
  });

  const switch1600 = device({
    id: 'sw-72x1600g',
    name: '72x1.6T OSFP Switch',
    category: 'switch',
    height: { units: 2 },
    power: { typicalW: 2200, maxW: 3800 },
    ports: [
      portGroup({
        id: 'osfp',
        formFactor: 'OSFP',
        heatSink: 'IHS',
        count: 72,
        speedGbps: 1600,
        lanes: 8,
        breakoutModes: ['1x1600G', '2x800G', '4x400G'],
      }),
    ],
    breakoutProfiles: [
      { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
      { id: 'all-2x800g', name: 'All 2x800G', groupDefaults: { osfp: { mode: '2x800G', reach: '2xDR4+' } }, overrides: {} },
      { id: 'all-4x400g', name: 'All 4x400G', groupDefaults: { osfp: { mode: '4x400G', reach: '2xDR4+' } }, overrides: {} },
    ],
  });

  const switch100 = device({
    id: 'sw-64x100g',
    name: '64x100G QSFP28 Switch',
    category: 'switch',
    height: { units: 1 },
    power: { typicalW: 350, maxW: 650 },
    ports: [portGroup({ id: 'etp', formFactor: 'QSFP28', count: 64, speedGbps: 100, lanes: 4, breakoutModes: ['1x100G'] })],
  });

  const lib = library({
    devices: [
      gpuServer8u,
      gpuTray1u,
      scaleupSwitchTray,
      powerShelf110,
      pdu2u3ph,
      oobAcSwitch,
      oobBusbarSwitch,
      switch800,
      switch1600,
      switch100,
    ],
  });

  it('assembles an AC-PDU 4-server GPU rack with horizontal 3-phase PDUs, C19-C20 cords, and rear-to-front OOB cabling', () => {
    const design = rackDesign({ id: 'ac-gpu-rack', name: 'AC-PDU GPU Rack', templateId: 'server-48ru-800' });
    const pdu1 = newPlacement('pdu1', pdu2u3ph.id, 'PDU1', { kind: 'rack', position: 1, face: 'front' });
    const pdu2 = newPlacement('pdu2', pdu2u3ph.id, 'PDU2', { kind: 'rack', position: 3, face: 'front' });
    const oob = newPlacement('oob1', oobAcSwitch.id, 'OOB1', { kind: 'rack', position: 48, face: 'front' });
    const servers = Array.from({ length: 4 }, (_, i) =>
      newPlacement(`srv${i + 1}`, gpuServer8u.id, `GPU${i + 1}`, { kind: 'rack', position: 5 + i * 9, face: 'front' }),
    );
    design.placements.push(pdu1, pdu2, ...servers, oob);

    const outlets = [pdu1, pdu2].flatMap((pdu) =>
      placementConnectors(lib, design, pdu, 'rear').filter((e) => e.portRef.startsWith('bank-')),
    );
    const inlets = servers.flatMap((srv) =>
      placementConnectors(lib, design, srv, 'rear').filter((e) => e.portRef.startsWith(`${PSU_GROUP_ID}/`)),
    );
    expect(outlets).toHaveLength(24);
    expect(inlets).toHaveLength(24);
    expect(outlets.every((e) => e.connector === undefined)).toBe(true);
    expect(inlets.every((e) => e.connector === undefined)).toBe(true);
    expect(applicableCables(lib, design, [inlets[0]!], [outlets[0]!]).map((c) => c.id)).toEqual(['power-c19-c20']);
    expect(planCable(lib, design, [inlets[0]!], [outlets[0]!], 'power-c19-c20', 'left').reversed).toBeFalsy();

    const leftPwr = planAssignments(lib, design, inlets.slice(0, 12), outlets.slice(0, 12), 'power-c19-c20', 'left');
    expect(leftPwr.error).toBeUndefined();
    design.cables.push(...leftPwr.runs.map((r, i) => ({ ...r, id: `pwr-l-${i + 1}` })));

    const rightPwr = planAssignments(lib, design, inlets.slice(12), outlets.slice(12), 'power-c19-c20', 'right');
    expect(rightPwr.error).toBeUndefined();
    design.cables.push(...rightPwr.runs.map((r, i) => ({ ...r, id: `pwr-r-${i + 1}` })));

    const rearMgmt = [
      ...servers.flatMap((srv) =>
        placementConnectors(lib, design, srv, 'rear').filter((e) => e.portRef === 'bmc/1' || e.portRef === 'lom/1'),
      ),
      ...[pdu1, pdu2].flatMap((pdu) =>
        placementConnectors(lib, design, pdu, 'rear').filter((e) => e.portRef === 'mgmt/1'),
      ),
    ];
    const oobCopper = placementConnectors(lib, design, oob, 'front')
      .filter((e) => e.portRef.startsWith('copper/'))
      .slice(0, rearMgmt.length);
    expect(rearMgmt).toHaveLength(10);
    const oobPlan = planAssignments(lib, design, rearMgmt, oobCopper, 'cat6a', 'right');
    expect(oobPlan.error).toBeUndefined();
    design.cables.push(...oobPlan.runs.map((r, i) => ({ ...r, id: `oob-${i + 1}` })));

    const metrics = computeRackMetrics(lib, design);
    expect(metrics.usedUnits).toBe(37);
    expect(metrics.maxW).toBe(40_980);
    expect(metrics.supplyCapacityW).toBe(69_200);
    expect(metrics.warnings).toEqual([]);
    expect(designIssues(lib, design).count).toBe(0);
  });

  it('assembles a busbar power-shelf MGX rack with 18 trays, 9 scale-up switches, front OOB cabling, and rear shelf sync chain', () => {
    const design = rackDesign({ id: 'mgx-busbar-rack', name: 'MGX Busbar Rack', templateId: 'mgx-48ru' });
    let u = 1;
    const place = (id: string, deviceId: string, label: string): Placement => {
      const dev = lib.devices.get(deviceId)!;
      const p = newPlacement(id, deviceId, label, { kind: 'rack', position: u, face: 'front' });
      u += dev.height.units;
      design.placements.push(p);
      return p;
    };

    const shelves: Placement[] = [place('ps1', powerShelf110.id, 'PS1'), place('ps2', powerShelf110.id, 'PS2')];
    const trays: Placement[] = [];
    for (let i = 1; i <= 10; i++) trays.push(place(`gpu${i}`, gpuTray1u.id, `GPU${i}`));
    const swTrays: Placement[] = [];
    for (let i = 1; i <= 9; i++) swTrays.push(place(`susw${i}`, scaleupSwitchTray.id, `SU-SW${i}`));
    for (let i = 11; i <= 18; i++) trays.push(place(`gpu${i}`, gpuTray1u.id, `GPU${i}`));
    shelves.push(place('ps3', powerShelf110.id, 'PS3'), place('ps4', powerShelf110.id, 'PS4'));

    expect(u).toBeLessThanOrEqual(47);
    const oob1 = newPlacement('oob1', oobBusbarSwitch.id, 'OOB1', { kind: 'rack', position: 47, face: 'front' });
    const oob2 = newPlacement('oob2', oobBusbarSwitch.id, 'OOB2', { kind: 'rack', position: 48, face: 'front' });
    design.placements.push(oob1, oob2);

    const frontOobEndpoints = [
      ...trays.flatMap((t) =>
        placementConnectors(lib, design, t, 'front').filter((e) => e.portRef.startsWith('bmc/') || e.portRef.startsWith('lom/')),
      ),
      ...swTrays.flatMap((sw) => placementConnectors(lib, design, sw, 'front').filter((e) => e.portRef === 'bmc/1')),
      ...shelves.flatMap((ps) => placementConnectors(lib, design, ps, 'front').filter((e) => e.portRef === 'bmc/1')),
    ];
    const oobSwitchPorts = [oob1, oob2].flatMap((sw) =>
      placementConnectors(lib, design, sw, 'front').filter((e) => e.portRef.startsWith('copper/')),
    );
    expect(oobSwitchPorts).toHaveLength(96);

    const oobPlan = planAssignments(lib, design, frontOobEndpoints, oobSwitchPorts.slice(0, frontOobEndpoints.length), 'cat6a', 'right');
    expect(oobPlan.error).toBeUndefined();
    expect(oobPlan.runs).toHaveLength(67);
    design.cables.push(...oobPlan.runs.map((r, i) => ({ ...r, id: `oob-cat6a-${i + 1}` })));

    const syncFrom = shelves.slice(0, -1).map((ps) => placementConnectors(lib, design, ps, 'rear').find((e) => e.portRef === 'sync/2')!);
    const syncTo = shelves.slice(1).map((ps) => placementConnectors(lib, design, ps, 'rear').find((e) => e.portRef === 'sync/1')!);
    const syncPlan = planAssignments(lib, design, syncFrom, syncTo, 'cat6a', 'left');
    expect(syncPlan.error).toBeUndefined();
    expect(syncPlan.runs).toHaveLength(3);
    design.cables.push(...syncPlan.runs.map((r, i) => ({ ...r, id: `ps-sync-${i + 1}` })));

    const metrics = computeRackMetrics(lib, design);
    expect(metrics.usedUnits).toBe(41);
    expect(metrics.supplyCapacityW).toBe(439_200);
    expect(metrics.warnings).toEqual([]);
    expect(designIssues(lib, design).count).toBe(0);
  });

  it('compiles single-plane DR4+ and multi-group mesh/round-robin topologies with exact BOM counts', () => {
    const v = parseVirtual(`device_set_groups:
  srv:
    role: compute
    count: 16
    device_type: ${gpuServer8u.id}
    ports:
      be: { ports: "p{1-4}", optic: osfp-800g-dr4-ihs }
      ib: { ports: "ibmgmt{1-2}", optic: qsfp28-100g-psm4 }
  tray:
    role: compute-tray
    count: 24
    device_type: ${gpuTray1u.id}
    ports:
      be: { ports: "p{1-4}", optic: osfp-800g-dr4 }
      fe: { ports: "fe{1-2}", optic: qsfp112-400g-dr4-2km }
  be_leaf:
    role: rail-leaf
    count: 4
    device_type: ${switch1600.id}
    ports:
      from_srv:  { ports: "osfp{1-8}{a,b}", optic: osfp-1600g-2xdr4-ihs }
      from_tray: { ports: "osfp{9-20}{a,b}", optic: osfp-1600g-2xdr4-ihs }
  fe_leaf:
    role: fe-leaf
    count: 3
    device_type: ${switch800.id}
    ports:
      down: { ports: "osfp{1-8}{a,b}", optic: osfp-800g-2xdr4-ihs }
  ib_leaf:
    role: ib-mgmt
    count: 2
    device_type: ${switch100.id}
    ports:
      down: { ports: "etp{1-16}", optic: qsfp28-100g-psm4 }
topo:
  - { name: srv-be,  from: { group: srv,  ports: be }, to: { group: be_leaf, ports: from_srv },  pattern: { type: mesh, per_pair: 1 }, cable: mpo12-smf }
  - { name: srv-ib,  from: { group: srv,  ports: ib }, to: { group: ib_leaf, ports: down },      pattern: { type: mesh, per_pair: 1 }, cable: mpo12-smf }
  - { name: tray-be, from: { group: tray, ports: be }, to: { group: be_leaf, ports: from_tray }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-smf }
  - { name: tray-fe, from: { group: tray, ports: fe }, to: { group: fe_leaf, ports: down },      pattern: { type: round-robin, per_pair: 2 }, cable: mpo12-smf }
`);
    expect(v.problems).toEqual([]);
    const hw = topoHardware(lib, v);
    expect(hw.get('srv')!.profile?.id).toBe('default');
    expect(hw.get('tray')!.profile?.id).toBe('default');
    expect(hw.get('be_leaf')!.profile?.id).toBe('all-2x800g');
    expect(hw.get('fe_leaf')!.profile?.id).toBe('all-2x400g');
    expect(hardwareProblems(lib, v, hw)).toEqual([]);

    const bom = estimateTopoBom(lib, v, {});
    expect(bom.links).toBe(240);
    expect(Object.fromEntries(bom.lines.map((l) => [l.key, l.qty]))).toEqual({
      [`device:${gpuServer8u.id}`]: 16,
      [`device:${gpuTray1u.id}`]: 24,
      [`device:${switch1600.id}`]: 4,
      [`device:${switch800.id}`]: 3,
      [`device:${switch100.id}`]: 2,
      'optic:osfp-800g-dr4-ihs': 64,
      'optic:qsfp28-100g-psm4': 64,
      'optic:osfp-800g-dr4': 96,
      'optic:qsfp112-400g-dr4-2km': 48,
      'optic:osfp-1600g-2xdr4-ihs': 80,
      'optic:osfp-800g-2xdr4-ihs': 24,
    });
    expect(bom.cableBom.map((r) => [r.link, r.cableId, r.qty])).toEqual([
      ['srv-be', 'mpo12-smf', 64],
      ['srv-ib', 'mpo12-smf', 32],
      ['tray-be', 'mpo12-smf', 96],
      ['tray-fe', 'mpo12-smf', 48],
    ]);
    expect(bom.lines.filter((l) => l.kind === 'device').every((l) => l.unitW > 0)).toBe(true);
  });

  it('compiles dual-plane breakout topologies and reports incompatible cable orientation when lane capacities mismatch', () => {
    const v = parseVirtual(`device_set_groups:
  compute:
    role: compute
    count: 16
    device_type: ${gpuTray1u.id}
    ports:
      be: { ports: "p{1-4}{a,b}", optic: osfp-800g-2xdr4 }
      fe: { ports: "fe{1-2}", optic: qsfp56-200g-fr4 }
  be_leaf:
    role: rail-leaf
    count: 4
    device_type: ${switch800.id}
    ports:
      down: { ports: "osfp{1-16}{a,b}", optic: osfp-800g-2xdr4-ihs }
  fe_leaf:
    role: fe-leaf
    count: 1
    device_type: ${switch800.id}
    ports:
      down: { ports: "osfp{1-8}{a-d}", optic: osfp-800g-2xdr4-ihs }
topo:
  - { name: compute-be, from: { group: compute, ports: be }, to: { group: be_leaf, ports: down }, pattern: { type: mesh, per_pair: 2 }, cable: mpo12-smf }
  - { name: compute-fe, from: { group: compute, ports: fe }, to: { group: fe_leaf, ports: down }, pattern: { type: mesh, per_pair: 2 } }
`);
    expect(v.problems).toEqual([]);
    const hw = topoHardware(lib, v);
    expect(hardwareProblems(lib, v, hw)).toEqual([]);
    expect(hw.get('be_leaf')!.profile?.id).toBe('all-2x400g');
    expect(hw.get('fe_leaf')!.profile?.id).toBe('all-4x200g');
    expect(compatibleLinkCables(lib, v, v.links[1]!, hw)).toEqual([]);
    expect(orientLinkCable(lib, v, v.links[1]!, lib.cableMedia.get('mpo12-4xlc-smf-breakout')!, hw).problem).toContain(
      'carries at most 0 lanes per receptacle pair',
    );
    expect(orientLinkCable(lib, v, v.links[1]!, lib.cableMedia.get('mpo8-4x2-shuffle-smf')!, hw).problem).toContain(
      'does not fit',
    );

    const bom = estimateTopoBom(lib, v, {});
    expect(bom.links).toBe(160);
    expect(bom.cableBom.map((r) => [r.link, r.cableId, r.qty])).toEqual([
      ['compute-be', 'mpo12-smf', 128],
      ['compute-fe', undefined, 0],
    ]);
  });
});
