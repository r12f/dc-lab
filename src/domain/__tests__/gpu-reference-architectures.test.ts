import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { applicableCables, placementConnectors, planAssignments } from '../design/cable-assign';
import { PSU_GROUP_ID } from '../device/ports';
import { computeRackMetrics } from '../design/metrics';
import { designIssues } from '../design/issues';
import { parseVirtual } from '../topo/virtual';
import { compatibleLinkCables, hardwareProblems, orientLinkCable, topoHardware } from '../topo/hardware';
import { estimateTopoBom } from '../topo/bom';
import type { Placement } from '../design/types';

/** Assemble a full 48RU 18-tray MGX liquid-cooled rack with busbar OOB switches, OOB Cat6A cabling, and rear shelf sync chain. */
function buildMgx18TrayRack(lib: Library) {
  const design = newDesign('mgx-4x800g', 'mgx-4x800g', 'mgx-48ru');
  let u = 1;

  const place = (id: string, deviceId: string, label: string): Placement => {
    const dev = lib.devices.get(deviceId)!;
    const p = newPlacement(id, deviceId, label, { kind: 'rack', position: u, face: 'front' });
    u += dev.height.units;
    design.placements.push(p);
    return p;
  };

  const shelves: Placement[] = [];
  for (let i = 1; i <= 2; i++) {
    shelves.push(place(`ps${i}`, 'power-shelf-mgx-110kw', `PS${i}`));
  }

  const trays: Placement[] = [];
  for (let i = 1; i <= 10; i++) {
    trays.push(place(`gpu${i}`, 'gpu-tray-1ru-lc-4x800g', `GPU${i}`));
  }

  const swTrays: Placement[] = [];
  for (let i = 1; i <= 9; i++) {
    swTrays.push(place(`susw${i}`, 'scaleup-switch-tray-1ru-lc', `SU-SW${i}`));
  }

  for (let i = 11; i <= 18; i++) {
    trays.push(place(`gpu${i}`, 'gpu-tray-1ru-lc-4x800g', `GPU${i}`));
  }

  for (let i = 3; i <= 4; i++) {
    shelves.push(place(`ps${i}`, 'power-shelf-mgx-110kw', `PS${i}`));
  }

  // Place the two 1RU busbar OOB management switches at the top of the 48RU rack (U47 and U48).
  expect(u).toBeLessThanOrEqual(47);
  const oob1 = newPlacement('oob1', 'switch-48x1g-4x100g-mgmt-dc', 'OOB1', { kind: 'rack', position: 47, face: 'front' });
  const oob2 = newPlacement('oob2', 'switch-48x1g-4x100g-mgmt-dc', 'OOB2', { kind: 'rack', position: 48, face: 'front' });
  design.placements.push(oob1, oob2);

  // Collect all front OOB endpoints (compute tray BMC + LOM, scale-up switch BMC, power shelf BMC).
  const frontOobEndpoints = [
    ...trays.flatMap((t) =>
      placementConnectors(lib, design, t, 'front').filter(
        (e) => e.portRef.startsWith('bmc/') || e.portRef.startsWith('lom/'),
      ),
    ),
    ...swTrays.flatMap((sw) =>
      placementConnectors(lib, design, sw, 'front').filter((e) => e.portRef === 'bmc/1'),
    ),
    ...shelves.flatMap((ps) =>
      placementConnectors(lib, design, ps, 'front').filter((e) => e.portRef === 'bmc/1'),
    ),
  ];

  const oobSwitchPorts = [oob1, oob2].flatMap((sw) =>
    placementConnectors(lib, design, sw, 'front').filter((e) => e.portRef.startsWith('copper/')),
  );
  expect(oobSwitchPorts).toHaveLength(96);
  expect(frontOobEndpoints.length).toBeLessThanOrEqual(oobSwitchPorts.length);

  const oobPlan = planAssignments(
    lib,
    design,
    frontOobEndpoints,
    oobSwitchPorts.slice(0, frontOobEndpoints.length),
    'cat6a',
    'right',
  );
  expect(oobPlan.error).toBeUndefined();
  design.cables.push(...oobPlan.runs.map((r, i) => ({ ...r, id: `oob-cat6a-${i + 1}` })));

  // Rear shelf current-share / sync daisy-chain: PS[i] sync/2 -> PS[i+1] sync/1.
  const syncFrom = shelves.slice(0, -1).map(
    (ps) => placementConnectors(lib, design, ps, 'rear').find((e) => e.portRef === 'sync/2')!,
  );
  const syncTo = shelves.slice(1).map(
    (ps) => placementConnectors(lib, design, ps, 'rear').find((e) => e.portRef === 'sync/1')!,
  );
  const syncPlan = planAssignments(lib, design, syncFrom, syncTo, 'cat6a', 'left');
  expect(syncPlan.error).toBeUndefined();
  design.cables.push(...syncPlan.runs.map((r, i) => ({ ...r, id: `ps-sync-${i + 1}` })));

  return {
    design,
    oobRunCount: oobPlan.runs.length,
    syncRunCount: syncPlan.runs.length,
  };
}

describe('GPU rack and SU reference architectures', () => {
  const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());

  describe('full 48RU rack designs with zero designIssues', () => {
    it('AC 8RU server rack: 4x 8RU GPU servers in server-48ru-800 with 2x 2RU 3-phase PDUs, OOB switch, and 24 C19-C20 cords', () => {
      const design = newDesign('gen1-8ru-rack', 'Gen 1 8RU GPU Rack', 'server-48ru-800');
      const pdu1 = newPlacement('pdu1', 'pdu-horizontal-2ru-3ph', 'PDU1', { kind: 'rack', position: 1, face: 'front' });
      const pdu2 = newPlacement('pdu2', 'pdu-horizontal-2ru-3ph', 'PDU2', { kind: 'rack', position: 3, face: 'front' });
      const oob = newPlacement('oob1', 'switch-48x1g-4x100g-mgmt', 'OOB1', { kind: 'rack', position: 48, face: 'front' });
      const servers = Array.from({ length: 4 }, (_, i) =>
        newPlacement(`srv${i + 1}`, 'gpu-server-8ru-4x800g', `GPU${i + 1}`, {
          kind: 'rack',
          position: 5 + i * 9,
          face: 'front',
        }),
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
      expect(applicableCables(lib, design, [inlets[0]], [outlets[0]]).map((c) => c.id)).toEqual(['power-c19-c20']);

      const leftPwr = planAssignments(lib, design, inlets.slice(0, 12), outlets.slice(0, 12), 'power-c19-c20', 'left');
      expect(leftPwr.error).toBeUndefined();
      design.cables.push(...leftPwr.runs.map((r, i) => ({ ...r, id: `pwr-l-${i + 1}` })));

      const rightPwr = planAssignments(lib, design, inlets.slice(12), outlets.slice(12), 'power-c19-c20', 'right');
      expect(rightPwr.error).toBeUndefined();
      design.cables.push(...rightPwr.runs.map((r, i) => ({ ...r, id: `pwr-r-${i + 1}` })));

      // Wire all 10 rear OOB RJ45 ports (4 servers x [BMC + LOM] + 2 PDUs x MGMT) to front OOB switch copper ports.
      const rearMgmt = [
        ...servers.flatMap((srv) =>
          placementConnectors(lib, design, srv, 'rear').filter(
            (e) => e.portRef === 'bmc/1' || e.portRef === 'lom/1',
          ),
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
      expect(metrics.warnings).toEqual([]);
      expect(designIssues(lib, design).count).toBe(0);
    });

    it('MGX liquid-cooled busbar rack: 18 trays, 9 switch trays, 4x110kW shelves, 2x busbar OOB switches, 67 OOB runs, and 3 sync links', () => {
      const { design, oobRunCount, syncRunCount } = buildMgx18TrayRack(lib);
      expect(oobRunCount).toBe(67);
      expect(syncRunCount).toBe(3);

      const metrics = computeRackMetrics(lib, design);
      expect(metrics.usedUnits).toBe(41);
      expect(metrics.supplyCapacityW).toBe(439200);
      expect(metrics.warnings).toEqual([]);
      expect(designIssues(lib, design).count).toBe(0);
    });
  });

  describe('1-SU Topo Builder topologies with zero problems and exact BOM counts', () => {
    it('SU 1: 8RU 2x400G (32 servers -> 8x 32x800G BE leaves, 2x 32x800G FE leaves, 2x 64x100G IB-mgmt leaves)', () => {
      const v = parseVirtual(`device_set_groups:
  compute:
    role: compute
    count: 32
    device_type: gpu-server-8ru-4x800g
    ports:
      be: { ports: "p{1-4}{a,b}", optic: osfp-800g-2xdr4-ihs }
      fe: { ports: "fe{1-2}", optic: qsfp112-400g-dr4-2km }
      ib: { ports: "ibmgmt{1-2}", optic: qsfp28-100g-psm4 }
  be_leaf:
    role: rail-leaf
    count: 8
    device_type: switch-32x800g-osfp
    ports:
      down: { ports: "osfp{1-16}{a,b}", optic: osfp-800g-2xdr4-ihs }
  fe_leaf:
    role: fe-leaf
    count: 2
    device_type: switch-32x800g-osfp
    ports:
      down: { ports: "osfp{1-16}{a,b}", optic: osfp-800g-2xdr4-ihs }
  ib_leaf:
    role: ib-mgmt
    count: 2
    device_type: switch-64x100g-qsfp28
    ports:
      down: { ports: "etp{1-32}", optic: qsfp28-100g-psm4 }
topo:
  - { name: compute-be, from: { group: compute, ports: be }, to: { group: be_leaf, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-smf }
  - { name: compute-fe, from: { group: compute, ports: fe }, to: { group: fe_leaf, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-smf }
  - { name: compute-ib, from: { group: compute, ports: ib }, to: { group: ib_leaf, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-smf }
`);
      expect(v.problems).toEqual([]);
      expect(hardwareProblems(lib, v)).toEqual([]);

      const bom = estimateTopoBom(lib, v, {});
      expect(bom.links).toBe(384);
      const qtyByKey = Object.fromEntries(bom.lines.map((l) => [l.key, l.qty]));
      expect(qtyByKey).toEqual({
        'device:gpu-server-8ru-4x800g': 32,
        'device:switch-32x800g-osfp': 10,
        'device:switch-64x100g-qsfp28': 2,
        'optic:osfp-800g-2xdr4-ihs': 288,
        'optic:qsfp112-400g-dr4-2km': 64,
        'optic:qsfp28-100g-psm4': 128,
      });
      expect(bom.cableBom.map((r) => [r.link, r.cableId, r.qty])).toEqual([
        ['compute-be', 'mpo12-smf', 256],
        ['compute-fe', 'mpo12-smf', 64],
        ['compute-ib', 'mpo12-smf', 64],
      ]);
      expect(bom.lines.filter((l) => l.kind === 'device').every((l) => l.unitW > 0)).toBe(true);
    });

    it('single-plane DR4+ with round-robin FE (72 trays -> 4x 72x1.6T LC 2x800G BE leaves + 3x 32x800G FE leaves)', () => {
      const v = parseVirtual(`device_set_groups:
  compute:
    role: compute
    count: 72
    device_type: gpu-tray-1ru-lc-4x800g
    ports:
      be: { ports: "p{1-4}", optic: osfp-800g-dr4 }
      fe: { ports: "fe{1-2}", optic: qsfp112-400g-dr4-2km }
  be_leaf:
    role: rail-leaf
    count: 4
    device_type: switch-72x1600g-osfp-lc
    ports:
      down: { ports: "osfp{1-36}{a,b}", optic: osfp-1600g-2xdr4 }
  fe_leaf:
    role: fe-leaf
    count: 3
    device_type: switch-32x800g-osfp
    ports:
      down: { ports: "osfp{1-24}{a,b}", optic: osfp-800g-2xdr4-ihs }
topo:
  - { name: compute-be, from: { group: compute, ports: be }, to: { group: be_leaf, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-smf }
  - { name: compute-fe, from: { group: compute, ports: fe }, to: { group: fe_leaf, ports: down }, pattern: { type: round-robin, per_pair: 2 }, cable: mpo12-smf }
`);
      expect(v.problems).toEqual([]);
      const hw = topoHardware(lib, v);
      expect(hardwareProblems(lib, v, hw)).toEqual([]);
      expect(hw.get('compute')!.profile?.id).toBe('default');
      expect(hw.get('be_leaf')!.profile?.id).toBe('all-2x800g');

      const bom = estimateTopoBom(lib, v, {});
      expect(bom.links).toBe(432);
      const qtyByKey = Object.fromEntries(bom.lines.map((l) => [l.key, l.qty]));
      expect(qtyByKey).toEqual({
        'device:gpu-tray-1ru-lc-4x800g': 72,
        'device:switch-72x1600g-osfp-lc': 4,
        'device:switch-32x800g-osfp': 3,
        'optic:osfp-800g-dr4': 288,
        'optic:qsfp112-400g-dr4-2km': 144,
        'optic:osfp-1600g-2xdr4': 144,
        'optic:osfp-800g-2xdr4-ihs': 72,
      });
      expect(bom.cableBom.map((r) => [r.link, r.cableId, r.qty])).toEqual([
        ['compute-be', 'mpo12-smf', 288],
        ['compute-fe', 'mpo12-smf', 144],
      ]);
    });

    it('dual-plane 2x400G with 4x400G FE fanout (72 trays -> 8x 64x800G BE leaves + 2x 72x1.6T LC FE leaves)', () => {
      const v = parseVirtual(`device_set_groups:
  compute:
    role: compute
    count: 72
    device_type: gpu-tray-1ru-lc-4x800g
    ports:
      be: { ports: "p{1-4}{a,b}", optic: osfp-800g-2xdr4 }
      fe: { ports: "fe{1-2}", optic: qsfp112-400g-dr4-2km }
  be_leaf:
    role: rail-leaf
    count: 8
    device_type: switch-64x800g-osfp
    ports:
      down: { ports: "osfp{1-36}{a,b}", optic: osfp-800g-2xdr4-ihs }
  fe_leaf:
    role: fe-leaf
    count: 2
    device_type: switch-72x1600g-osfp-lc
    ports:
      down: { ports: "osfp{1-18}{a-d}", optic: osfp-1600g-2xdr4 }
topo:
  - { name: compute-be, from: { group: compute, ports: be }, to: { group: be_leaf, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-smf }
  - { name: compute-fe, from: { group: compute, ports: fe }, to: { group: fe_leaf, ports: down }, pattern: { type: mesh, per_pair: 1 } }
`);
      expect(v.problems).toEqual([]);
      const hw = topoHardware(lib, v);
      expect(hardwareProblems(lib, v, hw)).toEqual([]);
      expect(hw.get('compute')!.profile?.id).toBe('be-2x400g');
      expect(hw.get('be_leaf')!.profile?.id).toBe('all-2x400g');
      expect(hw.get('fe_leaf')!.profile?.id).toBe('all-4x400g');
      expect(orientLinkCable(lib, v, v.links[1], lib.cableMedia.get('mpo8-4x2-shuffle-smf')!, hw).problem)
        .toContain('carries at most 0 lanes per receptacle pair, compute fe → fe_leaf down runs 1 link per pair');

      const bom = estimateTopoBom(lib, v, {});
      expect(bom.links).toBe(720);
      const qtyByKey = Object.fromEntries(bom.lines.map((l) => [l.key, l.qty]));
      expect(qtyByKey).toEqual({
        'device:gpu-tray-1ru-lc-4x800g': 72,
        'device:switch-64x800g-osfp': 8,
        'device:switch-72x1600g-osfp-lc': 2,
        'optic:osfp-800g-2xdr4': 288,
        'optic:qsfp112-400g-dr4-2km': 144,
        'optic:osfp-800g-2xdr4-ihs': 288,
        'optic:osfp-1600g-2xdr4': 36,
      });
      expect(bom.cableBom.map((r) => [r.link, r.cableId, r.qty])).toEqual([
        ['compute-be', 'mpo12-smf', 576],
        ['compute-fe', undefined, 0],
      ]);
    });

    it('matches osfp-800g-dr4-ihs on IHS 800G ports and all-4x200g on switch-32x800g-osfp with zero hardware problems', () => {
      const fe200Lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject(), [], {}, {
        'gpu-tray-1ru-lc-4x800g': {
          defaultProfileId: 'default',
          breakoutProfiles: [
            ...lib.devices.get('gpu-tray-1ru-lc-4x800g')!.breakoutProfiles,
            { id: 'fe-200g', name: 'Frontend 200G', groupDefaults: { fe: { mode: '1x200G', reach: 'FR4' } }, overrides: {} },
          ],
        },
      });
      const v = parseVirtual(`device_set_groups:
  srv:
    role: compute
    count: 16
    device_type: gpu-server-8ru-4x800g
    ports:
      be: { ports: "p{1-4}", optic: osfp-800g-dr4-ihs }
  tray:
    role: compute-tray
    count: 16
    device_type: gpu-tray-1ru-lc-4x800g
    ports:
      fe: { ports: "fe{1-2}", optic: qsfp56-200g-fr4 }
  be_leaf:
    role: rail-leaf
    count: 2
    device_type: switch-72x1600g-osfp-lc
    ports:
      down: { ports: "osfp{1-16}{a,b}", optic: osfp-1600g-2xdr4 }
  fe_leaf:
    role: fe-leaf
    count: 1
    device_type: switch-32x800g-osfp
    ports:
      down: { ports: "osfp{1-8}{a-d}", optic: osfp-800g-2xdr4-ihs }
topo:
  - { name: srv-be, from: { group: srv, ports: be }, to: { group: be_leaf, ports: down }, pattern: { type: mesh, per_pair: 2 }, cable: mpo12-smf }
  - { name: tray-fe, from: { group: tray, ports: fe }, to: { group: fe_leaf, ports: down }, pattern: { type: mesh, per_pair: 2 } }
`);
      expect(v.problems).toEqual([]);
      const hw = topoHardware(fe200Lib, v);
      expect(hardwareProblems(fe200Lib, v, hw)).toEqual([]);
      expect(hw.get('srv')!.profile?.id).toBe('default');
      expect(hw.get('tray')!.profile?.id).toBe('fe-200g');
      expect(hw.get('be_leaf')!.profile?.id).toBe('all-2x800g');
      expect(hw.get('fe_leaf')!.profile?.id).toBe('all-4x200g');
      expect(compatibleLinkCables(fe200Lib, v, v.links[1], hw)).toEqual([]);
      expect(orientLinkCable(fe200Lib, v, v.links[1], fe200Lib.cableMedia.get('mpo12-4xlc-smf-breakout')!, hw).problem)
        .toContain('carries at most 0 lanes per receptacle pair, tray fe → fe_leaf down runs 1 link per pair');
    });
  });
});
