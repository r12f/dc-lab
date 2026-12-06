import { beforeAll, describe, expect, it } from 'vitest';
import { device, library, portGroup, rackDesign } from '../../test/builders';
import { loadExampleProject } from '../../test/examples';
import { measureMedianThreadCpuMs, measureThreadCpuMs } from '../../test/timing';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import type { Placement, RackDesign } from '../design/types';
import type { Library } from '../library/library';
import type { Project } from '../project/types';
import { setPhysicalTopoSections } from '../topo/edit';
import { expandVirtualLinks } from '../topo/expand';
import { parseVirtual } from '../topo/virtual';
import { rackLabel } from './assign';
import { estimateRackPairLengthM } from './cross-cables';
import { withColo } from './factory';
import { computeColoFloorPlans, computeFloorPlan, floorWarnings } from './floor-plan';
import {
  evaluatePhysicalTopoMapping,
  solveMaxWeightAssignment,
  synthesizeDcLayoutFromTopo,
} from './from-topo';
import { infraGroups } from './infra';
import { buildDcBom, computeDcMetrics } from './metrics';
import { tileWidthOf, type DesignLookup } from './tiles';
import type { DcLayout, RackAssignment } from './types';

const SYNTH_DEVICES = [
  device({
    id: 'srv-2u',
    name: '2U Server',
    category: 'server',
    height: { units: 2 },
    power: { typicalW: 0, maxW: 0 },
    psus: { count: 2, inlet: 'C14', ratedW: 0 },
    ports: [
      portGroup({ id: 'qsfp28', formFactor: 'QSFP28', count: 1, speedGbps: 100, lanes: 4, breakoutModes: ['2x50G', '4x25G', '4x10G'] }),
      portGroup({ id: 'bmc', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1 }),
      portGroup({ id: 'lom', formFactor: 'RJ45', count: 2, speedGbps: 1, lanes: 1 }),
    ],
  }),
  device({
    id: 'gpu-lc-1u',
    name: '1RU Liquid-Cooled GPU Tray',
    category: 'server',
    height: { units: 1 },
    power: { typicalW: 6200, maxW: 7400 },
    psus: undefined,
    ports: [
      portGroup({ id: 'be', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8, breakoutModes: ['2x400G', '4x200G'] }),
      portGroup({ id: 'fe', formFactor: 'QSFP112', count: 2, speedGbps: 400, lanes: 4, breakoutModes: ['2x200G', '4x100G'] }),
    ],
  }),
  device({
    id: 'sw-osfp-64',
    name: '64x800G OSFP Switch',
    category: 'switch',
    height: { units: 2 },
    power: { typicalW: 1600, maxW: 2800 },
    psus: { count: 2, inlet: 'C20', ratedW: 0 },
    ports: [
      portGroup({ id: 'osfp', formFactor: 'OSFP', count: 64, speedGbps: 800, lanes: 8, breakoutModes: ['2x400G', '4x200G', '8x100G'] }),
      portGroup({ id: 'mgmt', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1 }),
    ],
  }),
  device({
    id: 'sw-osfp-32',
    name: '32x800G OSFP Switch',
    category: 'switch',
    height: { units: 1 },
    power: { typicalW: 750, maxW: 1500 },
    psus: { count: 2, inlet: 'C14', ratedW: 2000 },
    ports: [
      portGroup({
        id: 'osfp',
        formFactor: 'OSFP',
        heatSink: 'IHS',
        count: 32,
        speedGbps: 800,
        lanes: 8,
        breakoutModes: ['2x400G', '4x200G', '8x100G'],
      }),
    ],
  }),
  device({
    id: 'sw-qsfpdd-32',
    name: '32x400G QSFP-DD Switch',
    category: 'switch',
    height: { units: 1 },
    power: { typicalW: 0, maxW: 0 },
    psus: { count: 2, inlet: 'C14', ratedW: 0 },
    ports: [
      portGroup({ id: 'qsfpdd', formFactor: 'QSFP-DD', count: 32, speedGbps: 400, lanes: 8, breakoutModes: ['2x200G', '4x100G', '8x50G'] }),
    ],
  }),
  device({
    id: 'fh-mpo8',
    name: '2RU 96x MPO-8 Fiber Housing',
    category: 'patch-panel',
    height: { units: 2 },
    ports: [1, 2, 3, 4].map((n) =>
      portGroup({
        id: `fc${n}`,
        label: `FC${n}`,
        formFactor: 'MPO-8',
        count: 24,
        speedGbps: 0,
        lanes: 8,
        cableGender: 'female',
        passThrough: { rearId: `rc${n}`, rearLabel: `RC${n}`, rearCableGender: 'male' },
      }),
    ),
  }),
  device({
    id: 'ps-110kw',
    name: '3RU 110kW Power Shelf',
    category: 'power-shelf',
    height: { units: 3 },
    power: { typicalW: 0, maxW: 0, capacityW: 109_800 },
    psus: { count: 6, inlet: 'Busbar', ratedW: 18_300, layout: 'row' },
  }),
  device({
    id: 'cdu-110kw',
    name: 'In-Row CDU Sidecar 110kW',
    category: 'cdu',
    height: { units: 48 },
    cooling: { capacityKw: 110, pumpW: 0 },
  }),
];

function makePlacements(deviceId: string, positions: readonly number[], prefix: string): Placement[] {
  return positions.map((pos, idx) => ({
    id: `${prefix}-${idx + 1}`,
    deviceId,
    label: `${prefix.toUpperCase()}-${idx + 1}`,
    mount: { kind: 'rack', position: pos, face: 'front' },
    portSettings: {},
    groupSettings: {},
  }));
}

function makeServerRackDesign(id: string, name: string, serverCount: number): RackDesign {
  const positions = Array.from({ length: serverCount }, (_, i) => 1 + i * 2);
  return {
    ...newDesign(id, name, 'server-48ru-800'),
    abbr: 'SRV',
    placements: makePlacements('srv-2u', positions, 'srv'),
  };
}

function makeSwitchRackDesign(
  id: string,
  name: string,
  abbr: string,
  switchCount: number,
  templateId = 'network-48ru-600-sidepods',
): RackDesign {
  const positions = Array.from({ length: switchCount }, (_, i) => 4 + i * 4);
  return {
    ...newDesign(id, name, templateId),
    abbr,
    placements: makePlacements('sw-osfp-64', positions, 'sw'),
  };
}

/**
 * Independently computes weighted cross-rack cable length on `layout` using `expandTopoLinks` +
 * `estimateRackPairLengthM` (`src/domain/layout/cross-cables.ts`), mapping each group's members via
 * `evaluatePhysicalTopoMapping` (or sequential rack packing for the naive tier-by-tier baseline).
 */
function measureCrossRackAverageLengthM(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
  source: string,
  assignmentIdByGroupMember: ReadonlyMap<string, readonly string[]>,
): { crossLinks: number; avgLengthM: number } {
  const topo = parseVirtual(source);
  const plan = computeFloorPlan(layout);
  const pairLenCache = new Map<string, number>();
  const getLen = (a: string, b: string): number => {
    const key = a < b ? `${a}|${b}` : `${b}|${a}`;
    let len = pairLenCache.get(key);
    if (len === undefined) {
      len = estimateRackPairLengthM(lib, designs, layout, a, b, plan) ?? 0;
      pairLenCache.set(key, len);
    }
    return len;
  };

  let crossLinks = 0;
  let totalM = 0;
  for (const [link, pairs] of expandVirtualLinks(topo.groups, topo.links)) {
    const fromAssigns = assignmentIdByGroupMember.get(link.from.group);
    const toAssigns = assignmentIdByGroupMember.get(link.to.group);
    if (!fromAssigns || !toAssigns) continue;
    for (const pair of pairs) {
      const ra = fromAssigns[pair.fromMemberIdx];
      const rb = toAssigns[pair.toMemberIdx];
      if (!ra || !rb || ra === rb) continue;
      crossLinks += 1;
      totalM += getLen(ra, rb);
    }
  }
  return {
    crossLinks,
    avgLengthM: crossLinks > 0 ? totalM / crossLinks : 0,
  };
}

/**
 * Builds a naive tier-by-tier row-major placement onto the exact same floorplan skeleton (`rows`, `aisles`,
 * `trays`, `whitespace`, `room`) as `referenceLayout` so cable-length comparisons isolate rack placement quality.
 */
function buildNaiveTierRowMajorBaseline(
  lib: Library,
  designs: DesignLookup,
  referenceLayout: DcLayout,
  topoSource: string,
  designIdByGroup: ReadonlyMap<string, string>,
  slotsByGroup: ReadonlyMap<string, number>,
): { layout: DcLayout; memberAssignments: Map<string, string[]> } {
  const topo = parseVirtual(topoSource);
  const assignments: RackAssignment[] = [];
  const memberAssignments = new Map<string, string[]>();

  let rowIdx = 0;
  let tileCursor = 0;
  let seq = 1;

  const placeOneRack = (designId: string): RackAssignment => {
    const design = designs(designId)!;
    const w = tileWidthOf(lib, design);
    const refRows = referenceLayout.colos[0]!.rows;
    while (rowIdx < refRows.length && tileCursor + w > refRows[rowIdx]!.tileCount + 1e-9) {
      rowIdx += 1;
      tileCursor = 0;
    }
    const row = refRows[Math.min(rowIdx, refRows.length - 1)]!;
    const startTile = tileCursor;
    tileCursor += w;
    const a: RackAssignment = {
      id: `naive-${seq++}`,
      rowId: row.id,
      startTile,
      designId,
      label: rackLabel(row.name, startTile),
    };
    assignments.push(a);
    return a;
  };

  for (const g of topo.groups) {
    const designId = designIdByGroup.get(g.name)!;
    const slots = slotsByGroup.get(g.name)!;
    const rackCount = Math.ceil(g.count / slots);
    const mList: string[] = [];
    for (let r = 0; r < rackCount; r++) {
      const a = placeOneRack(designId);
      const take = Math.min(slots, g.count - mList.length);
      for (let k = 0; k < take; k++) mList.push(a.id);
    }
    memberAssignments.set(g.name, mList);
  }

  return {
    layout: { ...referenceLayout, assignments },
    memberAssignments,
  };
}

describe('synthesizeDcLayoutFromTopo', () => {
  const lib = library({ devices: SYNTH_DEVICES });

  let railProject: Project;
  let railLib: Library;

  beforeAll(async () => {
    railProject = await loadExampleProject();
    railLib = library(railProject);
  });

  it('packs 100 servers into 6 × 18-server racks, warns about 8 unused spares, and excludes spares via u ranges', () => {
    const computeDesign = railProject.rackDesigns.find((d) => d.id === 'nvl72-800g-compute-rack')!;
    const cduDesign = railProject.rackDesigns.find((d) => d.id === 'cdu-sidecar-110kw')!;
    const rackDesigns = [computeDesign, cduDesign];
    const designs: DesignLookup = (id) => rackDesigns.find((d) => d.id === id);

    const yaml = [
      'schema: dc-lab/topology@1',
      'name: hundred-servers',
      'dc:',
      '  id: hall1',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 100',
      '    device_type: gpu-tray-1ru-lc-4x800g',
      '    ports:',
      '      nic: be{1-4}',
      'topo: []',
    ].join('\n');

    const topo = parseVirtual(yaml);
    expect(topo.problems).toEqual([]);

    const result = synthesizeDcLayoutFromTopo({
      topo,
      rackDesigns,
      lib: railLib,
    });

    expect(result.groupPlans).toHaveLength(1);
    expect(result.groupPlans[0]).toMatchObject({
      group: 'server',
      designId: 'nvl72-800g-compute-rack',
      slotsPerRack: 18,
      rackCount: 6,
      totalSlots: 108,
      spareSlots: 8,
    });

    // Clear spare warning naming group, rack count, placed count, required count, and unused spare count.
    expect(result.warnings.some((w) =>
      w.includes('server') &&
      w.includes('6') &&
      w.includes('108') &&
      w.includes('100') &&
      w.includes('8 unused spare'),
    )).toBe(true);

    // Zero floor or DC metrics warnings (including CDU sidecars serving the 6 liquid-cooled racks).
    expect(floorWarnings(result.layout)).toEqual([]);
    expect(computeDcMetrics(railLib, designs, result.layout).warnings).toEqual([]);

    // Physical floor holds 108 GPU trays + 54 NVSwitch trays, yet `device_labels` + `mapping` select exact 100 servers!
    const evalRes = evaluatePhysicalTopoMapping(
      railLib,
      designs,
      result.layout,
      topo,
      result.deviceLabels,
      result.mapping,
    );
    expect(evalRes.problems).toEqual([]);
    expect(evalRes.byGroup.get('server')).toHaveLength(100);
  });

  it('supports co-located multi-tier racks with distinct deviceTypes (16x server + 2x tor) and shared deviceTypes (t0 + t1 in one switch rack)', () => {
    // Case A: Distinct deviceTypes co-located in one Pod Rack (`16x srv-2u` + `2x sw-osfp-64`).
    const podRack: RackDesign = {
      ...newDesign('pod-rack', 'Co-located Pod Rack (16x Server + 2x ToR)', 'server-48ru-800'),
      abbr: 'POD',
      placements: [
        ...makePlacements('srv-2u', Array.from({ length: 16 }, (_, i) => 1 + i * 2), 'srv'),
        ...makePlacements('sw-osfp-64', [41, 45], 'tor'),
      ],
    };
    const spineRack = makeSwitchRackDesign('spine-rack', 'T1 Spine Rack', 'T1', 4);
    const designsA = [podRack, spineRack];
    const lookupA: DesignLookup = (id) => designsA.find((d) => d.id === id);

    const yamlA = [
      'schema: dc-lab/topology@1',
      'name: colocated-pod',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 50',
      '    device_type: srv-2u',
      '    rack_design: pod-rack',
      '    partitions:',
      '      - { key: su, count: 2 }',
      '    ports:',
      '      nic: p{1-2}',
      '  t0:',
      '    role: tor',
      '    count: 6',
      '    device_type: sw-osfp-64',
      '    rack_design: pod-rack',
      '    partitions:',
      '      - { key: su, count: 2 }',
      '    ports:',
      '      down: osfp{1-25}',
      '      up: osfp{26-29}',
      '  t1:',
      '    role: spine',
      '    count: 4',
      '    device_type: sw-osfp-64',
      '    rack_design: spine-rack',
      '    ports:',
      '      down: osfp{1-6}',
      'topo:',
      '  - name: server-t0',
      '    from: { group: server, key: "${su}", ports: nic }',
      '    to:   { group: t0, key: "${su}", ports: down }',
      '    pattern: { type: round-robin, per_pair: 2 }',
      '  - name: t0-t1',
      '    from: { group: t0, ports: up }',
      '    to:   { group: t1, ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
    ].join('\n');

    const topoA = parseVirtual(yamlA);
    expect(topoA.problems).toEqual([]);
    const resA = synthesizeDcLayoutFromTopo({
      topo: topoA,
      rackDesigns: designsA,
      lib,
    });
    const writtenYamlA = setPhysicalTopoSections(yamlA, {
      deviceLabels: resA.deviceLabels,
      mapping: resA.mapping,
    });
    expect(parseVirtual(writtenYamlA).problems).toEqual([]);

    const serverPlan = resA.groupPlans.find((p) => p.group === 'server')!;
    const t0Plan = resA.groupPlans.find((p) => p.group === 't0')!;
    expect(serverPlan).toMatchObject({
      designId: 'pod-rack',
      sharedDesign: true,
      coLocatedGroups: ['server', 't0'],
      rackCount: 4,
      spareSlots: 14,
    });
    expect(t0Plan).toMatchObject({
      designId: 'pod-rack',
      sharedDesign: true,
      coLocatedGroups: ['server', 't0'],
      rackCount: 4,
      spareSlots: 2,
    });
    expect(resA.warnings.filter((w) => w.includes('unused spare'))).toHaveLength(2);
    expect(floorWarnings(resA.layout)).toEqual([]);
    expect(computeDcMetrics(lib, lookupA, resA.layout).warnings).toEqual([]);
    expect(resA.cableStats.inRackCables).toBeGreaterThan(0);

    const evalA = evaluatePhysicalTopoMapping(lib, lookupA, resA.layout, topoA, resA.deviceLabels, resA.mapping);
    expect(evalA.problems).toEqual([]);
    expect(evalA.byGroup.get('server')).toHaveLength(50);
    expect(evalA.byGroup.get('t0')).toHaveLength(6);
    expect(evalA.byGroup.get('t1')).toHaveLength(4);

    // Case B: Two switch groups (`t0` and `t1`, both `sw-osfp-64` and `role: switch`) sharing ONE 8-switch rack!
    const sharedSwRack = makeSwitchRackDesign('shared-sw-rack', 'Shared 8-Switch Rack', 'SW', 8);
    const designsB = [sharedSwRack];
    const lookupB: DesignLookup = (id) => designsB.find((d) => d.id === id);

    const yamlB = [
      'schema: dc-lab/topology@1',
      'name: shared-switch-rack',
      'device_set_groups:',
      '  t0:',
      '    role: switch',
      '    count: 18',
      '    device_type: sw-osfp-64',
      '    partitions:',
      '      - { key: su, count: 3 }',
      '    ports:',
      '      up: osfp{1-6}',
      '  t1:',
      '    role: switch',
      '    count: 6',
      '    device_type: sw-osfp-64',
      '    partitions:',
      '      - { key: plane, count: 2 }',
      '    ports:',
      '      down: osfp{1-18}',
      'topo:',
      '  - name: t0-t1',
      '    from: { group: t0, ports: up }',
      '    to:   { group: t1, ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
    ].join('\n');

    const topoB = parseVirtual(yamlB);
    const resB = synthesizeDcLayoutFromTopo({
      topo: topoB,
      rackDesigns: designsB,
      lib,
    });

    const pT0 = resB.groupPlans.find((p) => p.group === 't0')!;
    const pT1 = resB.groupPlans.find((p) => p.group === 't1')!;
    expect(pT0.sharedDesign).toBe(true);
    expect(pT1.sharedDesign).toBe(true);
    expect(pT0.slotsPerRack + pT1.slotsPerRack).toBe(8);
    expect(pT0.rackCount).toBe(3);
    expect(pT1.rackCount).toBe(3);

    const evalB = evaluatePhysicalTopoMapping(lib, lookupB, resB.layout, topoB, resB.deviceLabels, resB.mapping);
    expect(evalB.problems).toEqual([]);
    expect(evalB.byGroup.get('t0')).toHaveLength(18);
    expect(evalB.byGroup.get('t1')).toHaveLength(6);
  });

  it('achieves strictly lower weighted average cross-rack cable length than naive tier-by-tier placement across 2-tier Pod, 3-tier Pod+Spine, and Spine/Leaf topologies', () => {
    const srvRack = makeServerRackDesign('srv-rack', 'Compute Server Rack (16x 2U)', 16);
    const t0Rack = makeSwitchRackDesign('t0-rack', 'T0 Rack (4x Switch)', 'T0', 4, 'network-48ru-600');
    const t1Rack = makeSwitchRackDesign('t1-rack', 'T1 Spine Rack (4x Switch)', 'T1', 4, 'network-48ru-600');
    const rackDesigns = [srvRack, t0Rack, t1Rack];
    const designs: DesignLookup = (id) => rackDesigns.find((d) => d.id === id);

    // 1. Multi-SU 3-tier Pod + Spine (`8` SUs × (`4` server racks + `1` T0 rack) + `4` T1 spine racks = `44` racks)
    const pod3TierYaml = [
      'schema: dc-lab/topology@1',
      'name: pod-8su-3tier',
      'dc:',
      '  id: dc-pod',
      '  row_blocks: 2',
      '  rows_per_block: 5',
      '  tiles_per_row: 8',
      '  row_power_kw: 400',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 512',
      '    device_type: srv-2u',
      '    partitions:',
      '      - { key: su, count: 8 }',
      '    ports:',
      '      nic: p{1-4}',
      '  t0:',
      '    role: tor',
      '    count: 32',
      '    device_type: sw-osfp-64',
      '    partitions:',
      '      - { key: su, count: 8 }',
      '      - { key: plane, count: 4, per: su }',
      '    ports:',
      '      down: osfp{1-64}',
      '      up: osfp{1-16}',
      '  t1:',
      '    role: spine',
      '    count: 16',
      '    device_type: sw-osfp-64',
      '    partitions:',
      '      - { key: plane, count: 4 }',
      '    ports:',
      '      down: osfp{1-32}',
      'topo:',
      '  - name: server-t0',
      '    from: { group: server, key: "${su}", ports: nic }',
      '    to:   { group: t0, key: "${su}", ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
      '  - name: t0-t1',
      '    from: { group: t0, key: "${plane}", ports: up }',
      '    to:   { group: t1, key: "${plane}", ports: down }',
      '    pattern: { type: mesh, per_pair: 4 }',
    ].join('\n');

    const topo3 = parseVirtual(pod3TierYaml);
    const synth3 = synthesizeDcLayoutFromTopo({ topo: topo3, rackDesigns, lib });
    expect(floorWarnings(synth3.layout)).toEqual([]);
    expect(computeDcMetrics(lib, designs, synth3.layout).warnings).toEqual([]);

    const eval3 = evaluatePhysicalTopoMapping(lib, designs, synth3.layout, topo3, synth3.deviceLabels, synth3.mapping);
    expect(eval3.problems).toEqual([]);
    // All stamp rows traverse north-to-south (`asc`) with zero alternating `snakeFlip` inversions (`row_dir` omitted).
    expect(synth3.deviceLabels.some((l) => l.name === 'row_dir')).toBe(false);

    const synthMemberAssigns3 = new Map<string, string[]>(
      [...eval3.byGroup.entries()].map(([g, members]) => [g, members.map((m) => m.device.assignmentId)]),
    );
    const independentSynth3 = measureCrossRackAverageLengthM(lib, designs, synth3.layout, pod3TierYaml, synthMemberAssigns3);
    // Verify `from-topo.ts`'s fast O(1) analytical cable length matches `estimateRackPairLengthM` to < 1e-6 m!
    expect(synth3.averageCableLengthM).toBeCloseTo(independentSynth3.avgLengthM, 6);

    const naive3 = buildNaiveTierRowMajorBaseline(
      lib,
      designs,
      synth3.layout,
      pod3TierYaml,
      new Map([['server', 'srv-rack'], ['t0', 't0-rack'], ['t1', 't1-rack']]),
      new Map([['server', 16], ['t0', 4], ['t1', 4]]),
    );
    const naiveLen3 = measureCrossRackAverageLengthM(lib, designs, naive3.layout, pod3TierYaml, naive3.memberAssignments);
    expect(synth3.averageCableLengthM).toBeLessThan(naiveLen3.avgLengthM);

    // 2. Multi-SU 2-tier Pod (`8` SUs × (`4` server racks + `1` T0 rack), single row block `rowBlocks: 1`)
    const pod2TierYaml = [
      'schema: dc-lab/topology@1',
      'name: pod-8su-2tier',
      'dc:',
      '  row_blocks: 1',
      '  rows_per_block: 8',
      '  tiles_per_row: 10',
      '  row_power_kw: 400',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 512',
      '    device_type: srv-2u',
      '    partitions:',
      '      - { key: su, count: 8 }',
      '    ports:',
      '      nic: p{1-4}',
      '  t0:',
      '    role: tor',
      '    count: 32',
      '    device_type: sw-osfp-64',
      '    partitions:',
      '      - { key: su, count: 8 }',
      '    ports:',
      '      down: osfp{1-64}',
      'topo:',
      '  - name: server-t0',
      '    from: { group: server, key: "${su}", ports: nic }',
      '    to:   { group: t0, key: "${su}", ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
    ].join('\n');

    const topo2 = parseVirtual(pod2TierYaml);
    const synth2 = synthesizeDcLayoutFromTopo({ topo: topo2, rackDesigns, lib });
    expect(floorWarnings(synth2.layout)).toEqual([]);
    expect(computeDcMetrics(lib, designs, synth2.layout).warnings).toEqual([]);
    // Verify floating cross-row data trays were synthesized for `rowBlocks === 1`.
    expect(synth2.layout.colos[0]!.trays.some((t) => t.floating && t.kind === 'data')).toBe(true);

    const eval2 = evaluatePhysicalTopoMapping(lib, designs, synth2.layout, topo2, synth2.deviceLabels, synth2.mapping);
    expect(eval2.problems).toEqual([]);
    const synthMemberAssigns2 = new Map<string, string[]>(
      [...eval2.byGroup.entries()].map(([g, members]) => [g, members.map((m) => m.device.assignmentId)]),
    );
    const independentSynth2 = measureCrossRackAverageLengthM(lib, designs, synth2.layout, pod2TierYaml, synthMemberAssigns2);
    expect(synth2.averageCableLengthM).toBeCloseTo(independentSynth2.avgLengthM, 6);

    const naive2 = buildNaiveTierRowMajorBaseline(
      lib,
      designs,
      synth2.layout,
      pod2TierYaml,
      new Map([['server', 'srv-rack'], ['t0', 't0-rack']]),
      new Map([['server', 16], ['t0', 4]]),
    );
    const naiveLen2 = measureCrossRackAverageLengthM(lib, designs, naive2.layout, pod2TierYaml, naive2.memberAssignments);
    expect(synth2.averageCableLengthM).toBeLessThan(naiveLen2.avgLengthM);

    // 3. Pure 2-tier Spine/Leaf topology (`20` Leaf racks + `5` Spine racks across `5` rows of `5` tiles)
    const leafRack = makeSwitchRackDesign('leaf-rack', 'Leaf Switch Rack', 'LEAF', 4, 'network-48ru-600');
    const spineRack = makeSwitchRackDesign('spine-rack', 'Spine Switch Rack', 'SPINE', 4, 'network-48ru-600');
    const slDesigns = [leafRack, spineRack];
    const slLookup: DesignLookup = (id) => slDesigns.find((d) => d.id === id);

    const spineLeafYaml = [
      'schema: dc-lab/topology@1',
      'name: pure-spine-leaf',
      'dc:',
      '  row_blocks: 1',
      '  rows_per_block: 5',
      '  tiles_per_row: 5',
      '  row_power_kw: 400',
      'device_set_groups:',
      '  leaf:',
      '    role: leaf',
      '    count: 80',
      '    device_type: sw-osfp-64',
      '    ports:',
      '      up: osfp{1-20}',
      '  spine:',
      '    role: spine',
      '    count: 20',
      '    device_type: sw-osfp-64',
      '    ports:',
      '      down: osfp{1-80}',
      'topo:',
      '  - name: leaf-spine',
      '    from: { group: leaf, ports: up }',
      '    to:   { group: spine, ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
    ].join('\n');

    const topoSL = parseVirtual(spineLeafYaml);
    const synthSL = synthesizeDcLayoutFromTopo({ topo: topoSL, rackDesigns: slDesigns, lib });
    expect(floorWarnings(synthSL.layout)).toEqual([]);
    expect(computeDcMetrics(lib, slLookup, synthSL.layout).warnings).toEqual([]);

    const evalSL = evaluatePhysicalTopoMapping(lib, slLookup, synthSL.layout, topoSL, synthSL.deviceLabels, synthSL.mapping);
    expect(evalSL.problems).toEqual([]);
    const synthMemberAssignsSL = new Map<string, string[]>(
      [...evalSL.byGroup.entries()].map(([g, members]) => [g, members.map((m) => m.device.assignmentId)]),
    );
    const independentSynthSL = measureCrossRackAverageLengthM(lib, slLookup, synthSL.layout, spineLeafYaml, synthMemberAssignsSL);
    expect(synthSL.averageCableLengthM).toBeCloseTo(independentSynthSL.avgLengthM, 6);

    const naiveSL = buildNaiveTierRowMajorBaseline(
      lib,
      slLookup,
      synthSL.layout,
      spineLeafYaml,
      new Map([['leaf', 'leaf-rack'], ['spine', 'spine-rack']]),
      new Map([['leaf', 4], ['spine', 4]]),
    );
    const naiveLenSL = measureCrossRackAverageLengthM(lib, slLookup, naiveSL.layout, spineLeafYaml, naiveSL.memberAssignments);
    expect(synthSL.averageCableLengthM).toBeLessThan(naiveLenSL.avgLengthM);
  });

  it('reports non-blocking warnings for unmapped groups and returns blocking problems without generating a layout on capacity overflow', () => {
    const srvRack = makeServerRackDesign('srv-rack', 'Compute Server Rack', 8);
    const designs = [srvRack];

    const yaml = [
      'schema: dc-lab/topology@1',
      'name: edge-warnings',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 64',
      '    device_type: srv-2u',
      '    ports:',
      '      nic: p{1-2}',
      '  mystery:',
      '    role: tor',
      '    count: 4',
      '    ports:',
      '      down: p{1-32}',
      'topo: []',
    ].join('\n');

    const topo = parseVirtual(yaml);
    const blockedRowsRes = synthesizeDcLayoutFromTopo({
      topo,
      rackDesigns: designs,
      lib,
      dcSpec: { rowBlocks: 1, rowsPerBlock: 1, tilesPerRow: 3, rowPowerKw: 400 },
    });

    expect(blockedRowsRes.warnings.some((w) => w.includes('mystery') && w.includes('no device_type'))).toBe(true);
    expect(blockedRowsRes.problems).toEqual(['needs 4 colos, the DC has 1 (1 × 1)']);
    expect(blockedRowsRes.layout.colos).toEqual([]);
    expect(blockedRowsRes.layout.assignments).toEqual([]);

    const swRack = makeSwitchRackDesign('sw-pwr-rack', 'Switch Power Rack', 'SWP', 4);
    const powerTopo = parseVirtual(
      [
        'schema: dc-lab/topology@1',
        'name: power-overflow-check',
        'device_set_groups:',
        '  t0: { role: tor, count: 8, device_type: sw-osfp-64, ports: { up: osfp{1-4} } }',
        'topo: []',
      ].join('\n'),
    );
    const blockedPowerRes = synthesizeDcLayoutFromTopo({
      topo: powerTopo,
      rackDesigns: [swRack],
      lib,
      dcSpec: { rowBlocks: 2, rowsPerBlock: 2, tilesPerRow: 3, rowPowerKw: 1 },
    });
    expect(blockedPowerRes.problems.some((p) => p.includes('exceeding row_power_kw (1 kW)'))).toBe(true);
    expect(blockedPowerRes.layout.assignments).toEqual([]);

    const blockedColoPowerRes = synthesizeDcLayoutFromTopo({
      topo: powerTopo,
      rackDesigns: [swRack],
      lib,
      dcSpec: { coloRows: 2, coloColumns: 2, coloPowerKw: 1, rowBlocks: 1, rowsPerBlock: 2, tilesPerRow: 3, rowPowerKw: 400 },
    });
    expect(blockedColoPowerRes.problems.some((p) => p.includes('exceeding colo_power_kw (1 kW)'))).toBe(true);
    expect(blockedColoPowerRes.layout.assignments).toEqual([]);

    const incompleteGridRes = synthesizeDcLayoutFromTopo({
      topo,
      rackDesigns: designs,
      lib,
      dcSpec: { coloRows: 2 },
    });
    expect(incompleteGridRes.problems).toEqual(['dc.colo_rows and dc.colo_columns go together']);
    expect(incompleteGridRes.layout.colos).toEqual([]);

    const validRes = synthesizeDcLayoutFromTopo({
      topo,
      rackDesigns: designs,
      lib,
      dcSpec: { coloRows: 2, coloColumns: 2, rowBlocks: 1, rowsPerBlock: 1, tilesPerRow: 3, rowPowerKw: 400 },
    });
    expect(validRes.problems).toEqual([]);
    expect(validRes.warnings.some((w) => w.includes('mystery') && w.includes('no device_type'))).toBe(true);
    expect(validRes.layout.colos.map((c) => c.name)).toEqual(['C01', 'C02', 'C03', 'C04']);
    expect(floorWarnings(validRes.layout)).toEqual([]);
  });

  it('synthesizes the full 131,072-server / 16,384-T0 / 8,192-T1 rail-32plane-512su-8x100g layout in < 500 ms with 0 metrics or mapping problems', () => {
    const designs: DesignLookup = (id) => railProject.rackDesigns.find((d) => d.id === id);

    // 1. Warm up JIT and verify full `evaluatePhysicalTopoMapping` + `computeDcMetrics` on a 4-SU (1,024-server)
    //    instance of the exact same `rail-32plane` architecture (straddling 18-GPU racks + spare U-cuts + CDUs).
    const scaled4SuSource = railProject.topologies[0].source
      .replace('count: 131072', 'count: 1024')
      .replace('count: 16384', 'count: 128')
      .replace('count: 8192', 'count: 64')
      .replaceAll('count: 512', 'count: 4');
    const topo4Su = parseVirtual(scaled4SuSource);
    const res4Su = synthesizeDcLayoutFromTopo({
      topo: topo4Su,
      rackDesigns: railProject.rackDesigns,
      lib: railLib,
    });
    expect(floorWarnings(res4Su.layout)).toEqual([]);
    expect(computeDcMetrics(railLib, designs, res4Su.layout).warnings).toEqual([]);
    const eval4Su = evaluatePhysicalTopoMapping(
      railLib,
      designs,
      res4Su.layout,
      topo4Su,
      res4Su.deviceLabels,
      res4Su.mapping,
    );
    expect(eval4Su.problems).toEqual([]);
    expect(eval4Su.byGroup.get('server')).toHaveLength(1024);
    expect(eval4Su.byGroup.get('t0')).toHaveLength(128);
    expect(eval4Su.byGroup.get('t1')).toHaveLength(64);

    // 2. Measure full-scale cold 512-SU (`131,072` server + `16,384` T0 + `8,192` T1 = `155,648` devices) synthesis
    //    across 5 fresh `VirtualTopo` instances (`p50 < 300 ms`) and 5 warm `dcSpec` re-syntheses (`p50 < 150 ms`),
    //    using per-thread CPU time + 2 MB cache-working-set calibration so 20-worker `vitest run` E-core / L3
    //    contention on hybrid CPUs is normalized accurately while keeping hard raw wall-clock ceilings.
    type CpuSnap = { user: number; system: number };
    const threadCpu = (globalThis as { process?: { threadCpuUsage?: (prev?: CpuSnap) => CpuSnap } }).process
      ?.threadCpuUsage;
    const cpuNowMs = (fn: () => void): { cpuMs: number; wallMs: number } => {
      const c0 = typeof threadCpu === 'function' ? threadCpu() : undefined;
      const w0 = performance.now();
      fn();
      const wallMs = performance.now() - w0;
      const cDiff = c0 && typeof threadCpu === 'function' ? threadCpu(c0) : undefined;
      return { cpuMs: cDiff ? (cDiff.user + cDiff.system) / 1000 : wallMs, wallMs };
    };

    const refBuf = new Int32Array(524_288);
    for (let i = 0; i < refBuf.length; i++) refBuf[i] = (i * 2654435761) | 0;
    const measureRefCpuMs = (): number =>
      cpuNowMs(() => {
        let acc = 1;
        for (let i = 0; i < 1_000_000; i++) {
          acc = (Math.imul(acc, 1664525) + refBuf[(acc ^ (i * 17)) & 524_287] + 1013904223) | 0;
        }
        if (acc === 42) expect(acc).toBe(42);
      }).cpuMs;
    measureRefCpuMs(); // JIT tier-up

    // Tier up V8 JIT on a fresh VirtualTopo before collecting 5 cold WeakMap-miss samples.
    synthesizeDcLayoutFromTopo({
      topo: parseVirtual(
        railProject.topologies[0].source.replace('rail-32plane-512su-8x100g', 'rail-32plane-512su-8x100g-jit-warmup'),
      ),
      rackDesigns: railProject.rackDesigns,
      lib: railLib,
    });

    const coldNormSamplesMs: number[] = [];
    const coldRawSamplesMs: number[] = [];
    let topo = parseVirtual(railProject.topologies[0].source);
    let res!: ReturnType<typeof synthesizeDcLayoutFromTopo>;
    for (let i = 0; i < 5; i++) {
      const editedSource = railProject.topologies[0].source.replace(
        'rail-32plane-512su-8x100g',
        `rail-32plane-512su-8x100g-cold-${i}`,
      );
      topo = parseVirtual(editedSource);
      const refBefore = measureRefCpuMs();
      const timed = cpuNowMs(() => {
        res = synthesizeDcLayoutFromTopo({
          topo,
          rackDesigns: railProject.rackDesigns,
          lib: railLib,
        });
      });
      const refAfter = measureRefCpuMs();
      const throttle = Math.max(1, ((refBefore + refAfter) * 0.5) / 8.0);
      coldRawSamplesMs.push(timed.wallMs);
      coldNormSamplesMs.push(timed.cpuMs / throttle);
    }
    const sortedColdNorm = [...coldNormSamplesMs].sort((a, b) => a - b);
    const sortedColdRaw = [...coldRawSamplesMs].sort((a, b) => a - b);
    expect(sortedColdNorm[Math.floor(sortedColdNorm.length / 2)]).toBeLessThan(150);
    expect(sortedColdRaw[Math.floor(sortedColdRaw.length / 2)]).toBeLessThan(750);

    // Beat the previous greedy/unoptimized `V > 240` baseline (`33,164,753.25 m` total cross-rack cable length)
    // even while packing each of the 512 SUs cleanly along pod boundaries (`512 × 15 = 7,680` server racks).
    expect(res.cableStats.totalCrossRackLengthM).toBeLessThan(33_164_753);

    const warmNormSamplesMs: number[] = [];
    const warmRawSamplesMs: number[] = [];
    let resWarm!: ReturnType<typeof synthesizeDcLayoutFromTopo>;
    for (let i = 0; i < 3; i++) {
      const spec = i % 2 === 0
        ? { id: 'dc1', rowBlocks: 9, rowsPerBlock: 64, tilesPerRow: 48, rowPowerKw: 2750 }
        : { id: 'dc1', rowBlocks: 8, rowsPerBlock: 72, tilesPerRow: 48, rowPowerKw: 2750 };
      const refBefore = measureRefCpuMs();
      const timed = cpuNowMs(() => {
        resWarm = synthesizeDcLayoutFromTopo({
          topo,
          rackDesigns: railProject.rackDesigns,
          lib: railLib,
          dcSpec: spec,
        });
      });
      const refAfter = measureRefCpuMs();
      const throttle = Math.max(1, ((refBefore + refAfter) * 0.5) / 8.0);
      warmRawSamplesMs.push(timed.wallMs);
      warmNormSamplesMs.push(timed.cpuMs / throttle);
    }
    const sortedWarmNorm = [...warmNormSamplesMs].sort((a, b) => a - b);
    const sortedWarmRaw = [...warmRawSamplesMs].sort((a, b) => a - b);
    expect(resWarm.layout.colos[0]!.rows).toHaveLength(576);
    expect(resWarm.cableStats.crossRackCables).toBe(524_288);
    expect(sortedWarmNorm[Math.floor(sortedWarmNorm.length / 2)]).toBeLessThan(100);
    expect(sortedWarmRaw[Math.floor(sortedWarmRaw.length / 2)]).toBeLessThan(500);

    expect(res.groupPlans.map((p) => ({
      group: p.group,
      designId: p.designId,
      rackCount: p.rackCount,
      spareSlots: p.spareSlots,
    }))).toEqual([
      { group: 'server', designId: 'nvl72-800g-compute-rack', rackCount: 7680, spareSlots: 7168 },
      { group: 't0', designId: 't0-leaf-rack-8x64x800g', rackCount: 2048, spareSlots: 0 },
      { group: 't1', designId: 't1-spine-rack-8x64x800g', rackCount: 1024, spareSlots: 0 },
    ]);

    expect(res.warnings).toHaveLength(1);
    expect(res.warnings[0]).toContain('7168 unused spare devices');
    expect(res.cableStats.crossRackCables).toBe(524_288);
    expect(res.averageCableLengthM).toBeGreaterThan(0);

    expect(floorWarnings(res.layout)).toEqual([]);
    expect(computeDcMetrics(railLib, designs, res.layout).warnings).toEqual([]);

    const evalFull = evaluatePhysicalTopoMapping(
      railLib,
      designs,
      res.layout,
      topo,
      res.deviceLabels,
      res.mapping,
    );
    expect(evalFull.problems).toEqual([]);
    expect(evalFull.byGroup.get('server')).toHaveLength(131_072);
    expect(evalFull.byGroup.get('t0')).toHaveLength(16_384);
    expect(evalFull.byGroup.get('t1')).toHaveLength(8_192);

    // Verify full 512-SU `device_labels` and `mapping` structural invariants.
    expect(res.deviceLabels.find((l) => l.name === 'server_su')?.values).toHaveLength(512);
    expect(res.deviceLabels.find((l) => l.name === 't0_su')?.values).toHaveLength(512);
    expect(res.deviceLabels.find((l) => l.name === 'plane')?.values).toHaveLength(32);
    expect(res.mapping.find((m) => m.group === 't0')?.members[0].set_keys).toEqual({
      su: '${label.t0_su}',
      plane: '${set.su.index}',
    });
  }, 15_000);

  it('handles 4-tier mapped/filtered/uneven-partition topologies and busbar power sidecars with zero warnings', () => {
    // 1. 4-tier `example-backend` style topology (`map:` + `filters:` + `round-robin` + uneven `sizes` partition)
    const srvRack = makeServerRackDesign('srv-rack', 'Server Rack', 16);
    const t0Rack = makeSwitchRackDesign('t0-rack', 'T0 Rack', 'T0', 8, 'network-48ru-600');
    const t1Rack = makeSwitchRackDesign('t1-rack', 'T1 Rack', 'T1', 4, 'network-48ru-600');
    const t2Rack = makeSwitchRackDesign('t2-rack', 'T2 Spine Rack', 'T2', 4, 'network-48ru-600');
    const closDesigns = [srvRack, t0Rack, t1Rack, t2Rack];
    const closLookup: DesignLookup = (id) => closDesigns.find((d) => d.id === id);

    const clos4Yaml = [
      'schema: dc-lab/topology@1',
      'name: clos-4tier',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 64',
      '    device_type: srv-2u',
      '    partitions:',
      '      - { key: su, sizes: { su_a: 32, su_b: 16, su_c: 16 } }',
      '    ports:',
      '      nic: p{1-8}',
      '  t0:',
      '    role: tor',
      '    count: 32',
      '    device_type: sw-osfp-64',
      '    partitions:',
      '      - { key: su, count: 4 }',
      '      - { key: plane, count: 8, per: su }',
      '    ports:',
      '      down: osfp{1-16}',
      '      up: osfp{17-24}',
      '  t1:',
      '    role: leaf',
      '    count: 16',
      '    device_type: sw-osfp-64',
      '    partitions:',
      '      - { key: plane, count: 4 }',
      '    ports:',
      '      down: osfp{1-8}',
      '      up: osfp{9-14}',
      '  t2:',
      '    role: spine',
      '    count: 8',
      '    device_type: sw-osfp-64',
      '    partitions:',
      '      - { key: plane, count: 2 }',
      '    ports:',
      '      down: osfp{1-16}',
      'topo:',
      '  - name: t0-t1',
      '    from: { group: t0, key: "${plane}", ports: up }',
      '    to:   { group: t1, key: "${plane}", ports: down }',
      '    map:',
      '      - { from: ["1", "5"], to: "1" }',
      '      - { from: ["2", "6"], to: "2" }',
      '      - { from: ["3", "7"], to: "3" }',
      '      - { from: ["4", "8"], to: "4" }',
      '    pattern: { type: mesh, per_pair: 1 }',
      '  - name: t1-t2',
      '    from: { group: t1, key: "${plane}", ports: up }',
      '    to:   { group: t2, filters: { plane.index: 1-3 }, ports: down }',
      '    pattern: { type: round-robin, per_pair: 2 }',
    ].join('\n');

    const closTopo = parseVirtual(clos4Yaml);
    expect(closTopo.problems).toEqual([]);

    const closRes = synthesizeDcLayoutFromTopo({
      topo: closTopo,
      rackDesigns: closDesigns,
      lib,
    });
    expect(floorWarnings(closRes.layout)).toEqual([]);
    expect(computeDcMetrics(lib, closLookup, closRes.layout).warnings).toEqual([]);

    const closEval = evaluatePhysicalTopoMapping(
      lib,
      closLookup,
      closRes.layout,
      closTopo,
      closRes.deviceLabels,
      closRes.mapping,
    );
    expect(closEval.problems).toEqual([]);
    expect(closEval.byGroup.get('server')).toHaveLength(64);
    expect(closEval.byGroup.get('t0')).toHaveLength(32);
    expect(closEval.byGroup.get('t1')).toHaveLength(16);
    expect(closEval.byGroup.get('t2')).toHaveLength(8);

    const closMemberAssigns = new Map<string, string[]>(
      [...closEval.byGroup.entries()].map(([g, members]) => [g, members.map((m) => m.device.assignmentId)]),
    );
    const closMeasured = measureCrossRackAverageLengthM(lib, closLookup, closRes.layout, clos4Yaml, closMemberAssigns);
    expect(closRes.cableStats.crossRackCables).toBe(closMeasured.crossLinks);
    expect(closRes.averageCableLengthM).toBeCloseTo(closMeasured.avgLengthM, 6);

    // 2. Busbar IT rack needing BOTH external `power-rack-48ru` AND `cdu-rack-sidecar` sidecars
    const busbarServerDev = {
      ...lib.devices.get('gpu-lc-1u')!,
      id: 'busbar-lc-server-1ru',
      name: '1OU Busbar Liquid-Cooled Compute Node',
      height: { units: 1, system: 'OU' as const },
      power: { typicalW: 3000, maxW: 3500 },
      psus: { count: 2, inlet: 'Busbar' as const, ratedW: 0 },
    };
    const busbarLib = library({ devices: [...SYNTH_DEVICES, busbarServerDev] });
    const busbarItRack: RackDesign = {
      ...newDesign('busbar-it', 'Busbar Compute Rack', 'orv3-44ou'),
      abbr: 'CMP',
      placements: makePlacements('busbar-lc-server-1ru', [1, 2, 3, 4, 5, 6, 7, 8], 'gpu'),
    };
    const powerSidecar: RackDesign = {
      ...newDesign('pwr-sidecar', 'Power Sidecar Rack', 'power-rack-48ru'),
      abbr: 'PWR',
      placements: makePlacements('ps-110kw', [1, 5], 'ps'),
    };
    const cduSidecar: RackDesign = {
      ...newDesign('cdu-sidecar', 'CDU Sidecar Rack', 'cdu-rack-sidecar'),
      abbr: 'CDU',
      placements: makePlacements('cdu-110kw', [1], 'cdu'),
    };
    const pwrDesigns = [busbarItRack, powerSidecar, cduSidecar];
    const pwrLookup: DesignLookup = (id) => pwrDesigns.find((d) => d.id === id);

    const busbarTopo = parseVirtual([
      'schema: dc-lab/topology@1',
      'name: busbar-test',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 24',
      '    device_type: busbar-lc-server-1ru',
      '    ports:',
      '      nic: be{1-4}',
      'topo: []',
    ].join('\n'));

    const pwrRes = synthesizeDcLayoutFromTopo({
      topo: busbarTopo,
      rackDesigns: pwrDesigns,
      lib: busbarLib,
    });
    expect(pwrRes.layout.assignments.some((a) => a.designId === 'pwr-sidecar')).toBe(true);
    expect(pwrRes.layout.assignments.some((a) => a.designId === 'cdu-sidecar')).toBe(true);
    expect(floorWarnings(pwrRes.layout)).toEqual([]);
    expect(computeDcMetrics(busbarLib, pwrLookup, pwrRes.layout).warnings).toEqual([]);
  });

  it('produces identical physical placement and cable length under arbitrary group and partition names (zero name heuristics)', () => {
    const srvRack = makeServerRackDesign('rack-a', 'Compute Rack', 16);
    const torRack = makeSwitchRackDesign('rack-b', 'Switch Rack B', 'SWB', 8);
    const spineRack = makeSwitchRackDesign('rack-c', 'Switch Rack C', 'SWC', 8);
    const rackDesigns = [srvRack, torRack, spineRack];

    const canonicalSource = [
      'schema: dc-lab/topology@1',
      'name: canonical-pod',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 256',
      '    device_type: srv-2u',
      '    rack_design: rack-a',
      '    partitions:',
      '      - { key: su, count: 8 }',
      '    ports:',
      '      nic: p{1-4}',
      '  t0:',
      '    role: tor',
      '    count: 32',
      '    device_type: sw-osfp-64',
      '    rack_design: rack-b',
      '    partitions:',
      '      - { key: su, count: 8 }',
      '      - { key: plane, count: 4, per: su }',
      '    ports:',
      '      down: osfp{1-32}',
      '      up:   osfp{33-48}',
      '  t1:',
      '    role: leaf',
      '    count: 16',
      '    device_type: sw-osfp-64',
      '    rack_design: rack-c',
      '    partitions:',
      '      - { key: plane, count: 4 }',
      '    ports:',
      '      down: osfp{1-32}',
      'topo:',
      '  - name: link-1',
      '    from: { group: server, key: "${su}", ports: nic }',
      '    to:   { group: t0,     key: "${su}", ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
      '  - name: link-2',
      '    from: { group: t0, key: "${plane}", ports: up }',
      '    to:   { group: t1, key: "${plane}", ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
    ].join('\n');

    const arbitrarySource = canonicalSource
      .replace('name: canonical-pod', 'name: arbitrary-names')
      .replace('  server:', '  alpha:')
      .replace('  t0:', '  beta:')
      .replace('  t1:', '  gamma:')
      .replaceAll('key: su', 'key: zone')
      .replaceAll('per: su', 'per: zone')
      .replaceAll('key: plane', 'key: lane')
      .replaceAll('"${su}"', '"${zone}"')
      .replaceAll('"${plane}"', '"${lane}"')
      .replace('group: server', 'group: alpha')
      .replace('group: t0,', 'group: beta,')
      .replace('group: t0,', 'group: beta,')
      .replace('from: { group: t0', 'from: { group: beta')
      .replace('to:   { group: t1', 'to:   { group: gamma');

    const canonicalTopo = parseVirtual(canonicalSource);
    const arbitraryTopo = parseVirtual(arbitrarySource);
    expect(canonicalTopo.problems).toEqual([]);
    expect(arbitraryTopo.problems).toEqual([]);

    const canonicalRes = synthesizeDcLayoutFromTopo({ topo: canonicalTopo, rackDesigns, lib });
    const arbitraryRes = synthesizeDcLayoutFromTopo({ topo: arbitraryTopo, rackDesigns, lib });

    expect(arbitraryRes.effectiveDcSpec).toEqual(canonicalRes.effectiveDcSpec);
    expect(arbitraryRes.cableStats).toEqual(canonicalRes.cableStats);
    expect(
      arbitraryRes.layout.assignments.map((a) => ({
        rowId: a.rowId,
        startTile: a.startTile,
        designId: a.designId,
        label: a.label,
      })),
    ).toEqual(
      canonicalRes.layout.assignments.map((a) => ({
        rowId: a.rowId,
        startTile: a.startTile,
        designId: a.designId,
        label: a.label,
      })),
    );
  });

  it('optimizes topologies with > 240 racks (320 racks) and strictly beats unoptimized sequential row packing', () => {
    const srvRack = makeServerRackDesign('srv-320', 'Server Rack', 4);
    const torRack = makeSwitchRackDesign('tor-320', 'ToR Switch Rack', 'TOR', 4, 'network-48ru-600');
    const leafRack = makeSwitchRackDesign('leaf-320', 'Leaf Switch Rack', 'LF', 4, 'network-48ru-600');
    const rackDesigns = [srvRack, torRack, leafRack];
    const designs: DesignLookup = (id) => rackDesigns.find((d) => d.id === id);

    // 32 zones: server zone `k` connects to reversed tor zone `33 - k` via `map:` so sequential member-order packing
    // places coupled server and tor racks at opposite ends of the hall unless the > 240-rack graph optimizer runs.
    // 256 server racks + 32 tor racks + 32 leaf racks = 320 IT racks (> 240).
    const reverseMapLines = Array.from(
      { length: 32 },
      (_, idx) => `      - { from: "${idx + 1}", to: "${32 - idx}" }`,
    );
    const source320 = [
      'schema: dc-lab/topology@1',
      'name: scale-320-racks',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 1024',
      '    device_type: srv-2u',
      '    rack_design: srv-320',
      '    partitions:',
      '      - { key: zone, count: 32 }',
      '    ports:',
      '      nic: p{1-4}',
      '  tor_sw:',
      '    role: tor',
      '    count: 128',
      '    device_type: sw-osfp-64',
      '    rack_design: tor-320',
      '    partitions:',
      '      - { key: zone, count: 32 }',
      '      - { key: lane, count: 4, per: zone }',
      '    ports:',
      '      down: osfp{1-32}',
      '      up:   osfp{33-64}',
      '  leaf_sw:',
      '    role: leaf',
      '    count: 128',
      '    device_type: sw-osfp-64',
      '    rack_design: leaf-320',
      '    partitions:',
      '      - { key: lane, count: 4 }',
      '    ports:',
      '      down: osfp{1-32}',
      'topo:',
      '  - name: srv-tor',
      '    from: { group: server, key: "${zone}", ports: nic }',
      '    to:   { group: tor_sw, key: "${zone}", ports: down }',
      '    map:',
      ...reverseMapLines,
      '    pattern: { type: mesh, per_pair: 1 }',
      '  - name: tor-leaf',
      '    from: { group: tor_sw,  key: "${lane}", ports: up }',
      '    to:   { group: leaf_sw, key: "${lane}", ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
    ].join('\n');

    const topo = parseVirtual(source320);
    expect(topo.problems).toEqual([]);

    const res = synthesizeDcLayoutFromTopo({ topo, rackDesigns, lib });
    expect(res.layout.assignments).toHaveLength(320);
    expect(floorWarnings(res.layout)).toEqual([]);
    expect(computeDcMetrics(lib, designs, res.layout).warnings).toEqual([]);

    const evalRes = evaluatePhysicalTopoMapping(
      lib,
      designs,
      res.layout,
      topo,
      res.deviceLabels,
      res.mapping,
    );
    expect(evalRes.problems).toEqual([]);

    const optimizedMappedIds = new Map<string, string[]>();
    for (const [group, members] of evalRes.byGroup) {
      optimizedMappedIds.set(group, members.map((m) => m.device.assignmentId));
    }
    const optMeasured = measureCrossRackAverageLengthM(
      lib,
      designs,
      res.layout,
      source320,
      optimizedMappedIds,
    );

    const naive = buildNaiveTierRowMajorBaseline(
      lib,
      designs,
      res.layout,
      source320,
      new Map([
        ['server', 'srv-320'],
        ['tor_sw', 'tor-320'],
        ['leaf_sw', 'leaf-320'],
      ]),
      new Map([
        ['server', 4],
        ['tor_sw', 4],
        ['leaf_sw', 4],
      ]),
    );
    const naiveMeasured = measureCrossRackAverageLengthM(
      lib,
      designs,
      naive.layout,
      source320,
      naive.memberAssignments,
    );

    expect(optMeasured.crossLinks).toBe(naiveMeasured.crossLinks);
    // Exact parity between `cableStats` and `cross-cables.ts` `estimateRackPairLengthM`.
    expect(res.averageCableLengthM).toBeCloseTo(optMeasured.avgLengthM, 6);
    expect(optMeasured.avgLengthM).toBeLessThan(naiveMeasured.avgLengthM * 0.7);
  });

  it('reorders heterogeneous 1-tile liquid compute + CDU sidecar and 2-tile air switch racks in-row, optimizes partial-row startTile, and invalidates WeakMap cache on design edits', () => {
    const liquidCompute: RackDesign = {
      ...newDesign('lc-cmp-1t', 'Liquid Compute Rack', 'mgx-48ru'),
      abbr: 'CMP',
      placements: makePlacements('gpu-lc-1u', [1, 2, 3, 4], 'gpu'),
    };
    const wideSwitch2T = makeSwitchRackDesign(
      'air-sw-2t',
      'Wide Air Switch Rack',
      'SW',
      4,
      'network-48ru-600-sidepods',
    );
    const cduSidecar: RackDesign = {
      ...newDesign('cdu-sc', 'CDU Sidecar', 'cdu-rack-sidecar'),
      abbr: 'CDU',
      placements: makePlacements('cdu-110kw', [1], 'cdu'),
    };
    const rackDesigns = [liquidCompute, wideSwitch2T, cduSidecar];
    const designs: DesignLookup = (id) => rackDesigns.find((d) => d.id === id);

    // 1 row (`rowBlocks: 1, rowsPerBlock: 1, tilesPerRow: 24`): 8 x 1-tile liquid compute racks (+ interleaved CDUs)
    // all connect heavily to 1 x 2-tile air switch rack (`tileWidth = 2`, `needsCdu = false`).
    // Placing the 2-tile switch rack in the interior of the row strictly minimizes `estimateRackPairLengthM` over placing it at either end.
    const heteroRowSource = [
      'schema: dc-lab/topology@1',
      'name: hetero-inrow',
      'dc:',
      '  row_blocks: 1',
      '  rows_per_block: 1',
      '  tiles_per_row: 24',
      '  row_power_kw: 2000',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 32',
      '    device_type: gpu-lc-1u',
      '    rack_design: lc-cmp-1t',
      '    ports:',
      '      nic: be{1-4}',
      '  tor:',
      '    role: tor',
      '    count: 4',
      '    device_type: sw-osfp-64',
      '    rack_design: air-sw-2t',
      '    ports:',
      '      down: osfp{1-32}',
      'topo:',
      '  - name: srv-tor',
      '    from: { group: server, ports: nic }',
      '    to:   { group: tor,    ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
    ].join('\n');

    const heteroTopo = parseVirtual(heteroRowSource);
    expect(heteroTopo.problems).toEqual([]);
    const heteroRes = synthesizeDcLayoutFromTopo({ topo: heteroTopo, rackDesigns, lib });

    expect(floorWarnings(heteroRes.layout)).toEqual([]);
    expect(computeDcMetrics(lib, designs, heteroRes.layout).warnings).toEqual([]);

    const rowAssigns = heteroRes.layout.assignments
      .filter((a) => a.rowId === 'row-1')
      .sort((a, b) => a.startTile - b.startTile);
    const swAssign = rowAssigns.find((a) => a.designId === 'air-sw-2t')!;
    expect(tileWidthOf(lib, wideSwitch2T)).toBe(2);
    expect(swAssign.startTile).toBeGreaterThan(rowAssigns[0].startTile);
    expect(swAssign.startTile).toBeLessThan(rowAssigns[rowAssigns.length - 1].startTile);

    // Verify exact parity with `estimateRackPairLengthM` and strict improvement over placing the 2-tile switch at `startTile = 0`.
    const evalHetero = evaluatePhysicalTopoMapping(
      lib,
      designs,
      heteroRes.layout,
      heteroTopo,
      heteroRes.deviceLabels,
      heteroRes.mapping,
    );
    expect(evalHetero.problems).toEqual([]);
    const mappedHetero = new Map<string, string[]>();
    for (const [g, ms] of evalHetero.byGroup) mappedHetero.set(g, ms.map((m) => m.device.assignmentId));
    const exactHetero = measureCrossRackAverageLengthM(
      lib,
      designs,
      heteroRes.layout,
      heteroRowSource,
      mappedHetero,
    );
    expect(heteroRes.averageCableLengthM).toBeCloseTo(exactHetero.avgLengthM, 6);

    // Compare against a layout on the same row where the 2-tile switch rack sits at `startTile = 0` before all compute+CDU racks.
    let endCursor = 0;
    const endPackedAssigns: RackAssignment[] = [
      { ...swAssign, startTile: 0 },
      ...rowAssigns
        .filter((a) => a.id !== swAssign.id)
        .map((a) => {
          if (endCursor === 0) endCursor = 2;
          const st = endCursor;
          endCursor += tileWidthOf(lib, designs(a.designId));
          return { ...a, startTile: st, label: rackLabel('R01', st) };
        }),
    ];
    const endPackedLayout: DcLayout = { ...heteroRes.layout, assignments: endPackedAssigns };
    const endPackedMeasured = measureCrossRackAverageLengthM(
      lib,
      designs,
      endPackedLayout,
      heteroRowSource,
      mappedHetero,
    );
    expect(exactHetero.avgLengthM).toBeLessThan(endPackedMeasured.avgLengthM);

    // Partial-row `startTile` optimization: 2 blocks x 1 row (`tilesPerRow: 24`), where Block 0 has a full 20-rack spine row
    // and Block 1 has a 2-rack partial leaf row coupled only to the south half of Block 0 (or across a single block's mid-tray).
    const spineFull = makeSwitchRackDesign('sp-1t', 'Spine 1T', 'SP', 4, 'network-48ru-600');
    const partialDesigns = [liquidCompute, spineFull, cduSidecar];
    const partialSource = [
      'schema: dc-lab/topology@1',
      'name: partial-row-offset',
      'dc:',
      '  row_blocks: 1',
      '  rows_per_block: 2',
      '  tiles_per_row: 32',
      '  row_power_kw: 2000',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 96',
      '    device_type: gpu-lc-1u',
      '    rack_design: lc-cmp-1t',
      '    ports:',
      '      nic: be1',
      '  spine:',
      '    role: spine',
      '    count: 8',
      '    device_type: sw-osfp-64',
      '    rack_design: sp-1t',
      '    ports:',
      '      down: osfp{1-48}',
      'topo:',
      '  - name: srv-sp',
      '    from: { group: server, ports: nic }',
      '    to:   { group: spine,  ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
    ].join('\n');
    const partialTopo = parseVirtual(partialSource);
    const partialRes = synthesizeDcLayoutFromTopo({ topo: partialTopo, rackDesigns: partialDesigns, lib });
    const spineRowAssigns = partialRes.layout.assignments
      .filter((a) => a.designId === 'sp-1t')
      .sort((a, b) => a.startTile - b.startTile);
    expect(spineRowAssigns).toHaveLength(2);
    // Instead of naively clamping at `startTile = 0`, the 2-rack partial row centers near the floating cross-row tray (`startTile > 0`).
    expect(spineRowAssigns[0].startTile).toBeGreaterThan(0);

    // Verify `WeakMap` `RackGraph` cache invalidates when `rackDesigns` changes on the same `partialTopo` instance.
    const denserCompute: RackDesign = {
      ...liquidCompute,
      placements: makePlacements('gpu-lc-1u', [1, 2, 3, 4, 5, 6, 7, 8], 'gpu'),
    };
    const updatedRes = synthesizeDcLayoutFromTopo({
      topo: partialTopo,
      rackDesigns: [denserCompute, spineFull, cduSidecar],
      lib,
    });
    expect(partialRes.groupPlans.find((g) => g.group === 'server')?.rackCount).toBe(24);
    expect(updatedRes.groupPlans.find((g) => g.group === 'server')?.rackCount).toBe(12);
  });

  it('repeats 100% identical pod row templates across all 512 pods + 52 central core rows on 252-server/pod (40 tiles/row, 564 rows) for both center and ends row_position', () => {
    const designs: DesignLookup = (id) => railProject.rackDesigns.find((d) => d.id === id);

    // 512 pods × 252 servers/pod = 129,024 servers (14 × 18-GPU racks/pod = 14 tiles + 18 CDUs = 32 tiles)
    // + 512 pods × 32 T0/pod = 16,384 T0 switches (4 × 2-tile T0 racks/pod = 8 tiles) -> exact 40 tiles/pod row!
    // + 32 planes × 256 core/plane = 8,192 core switches (1,024 × 2-tile T1 racks -> 51 × 20-rack rows + 1 × 4-rack partial row = 52 core rows).
    // 512 pod rows + 52 core rows = 564 rows across 6 blocks × 94 rows/block.
    const base564Source = railProject.topologies[0].source
      .replace('dc:\n  id: dc1', 'dc:\n  id: dc1\n  row_blocks: 6\n  rows_per_block: 94\n  tiles_per_row: 40')
      .replace('count: 131072', 'count: 129024');

    const groupAssignmentsByRow = (layout: DcLayout) => {
      const byRow = new Map<string, RackAssignment[]>();
      for (const a of layout.assignments) {
        let list = byRow.get(a.rowId);
        if (!list) {
          list = [];
          byRow.set(a.rowId, list);
        }
        list.push(a);
      }
      for (const list of byRow.values()) list.sort((a, b) => a.startTile - b.startTile);
      return byRow;
    };

    // 1. Default (`row_position` unset) and explicit `row_position: center` produce identical MOR templates.
    const defaultTopo = parseVirtual(base564Source);
    expect(defaultTopo.problems).toEqual([]);
    const defaultRes = synthesizeDcLayoutFromTopo({
      topo: defaultTopo,
      rackDesigns: railProject.rackDesigns,
      lib: railLib,
    });
    expect(defaultRes.warnings).toEqual([]);
    expect(defaultRes.layout.colos[0]!.rows).toHaveLength(564);
    expect(floorWarnings(defaultRes.layout)).toEqual([]);

    const explicitCenterSource = base564Source.replace(
      '  t0:\n    role: tor',
      '  t0:\n    role: tor\n    row_position: center',
    );
    const centerTopo = parseVirtual(explicitCenterSource);
    expect(centerTopo.problems).toEqual([]);
    const centerRes = synthesizeDcLayoutFromTopo({
      topo: centerTopo,
      rackDesigns: railProject.rackDesigns,
      lib: railLib,
    });
    expect(
      centerRes.layout.assignments.map((a) => ({ rowId: a.rowId, startTile: a.startTile, designId: a.designId })),
    ).toEqual(
      defaultRes.layout.assignments.map((a) => ({ rowId: a.rowId, startTile: a.startTile, designId: a.designId })),
    );

    const byRowDefault = groupAssignmentsByRow(defaultRes.layout);
    const podRowIds: string[] = [];
    const coreRowIds: string[] = [];
    for (const row of defaultRes.layout.colos[0]!.rows) {
      const ra = byRowDefault.get(row.id) ?? [];
      if (ra.some((a) => a.designId === 't1-spine-rack-8x64x800g')) coreRowIds.push(row.id);
      else podRowIds.push(row.id);
    }
    expect(podRowIds).toHaveLength(512);
    expect(coreRowIds).toHaveLength(52);

    const canonicalPodTemplate = (byRowDefault.get(podRowIds[0]) ?? []).map((a) => ({
      designId: a.designId,
      tile1Based: a.startTile + 1,
    }));
    // All 512 pod rows across all 6 row blocks have 100% identical `(designId, startTile)` sequences!
    for (const rId of podRowIds) {
      const seq = (byRowDefault.get(rId) ?? []).map((a) => ({
        designId: a.designId,
        tile1Based: a.startTile + 1,
      }));
      expect(seq).toEqual(canonicalPodTemplate);
    }

    // T0 sits contiguously at 1-based `[17, 19, 21, 23]` with zero GPU or CDU wedged inside `[17..24]`.
    const t0Tiles1Based = canonicalPodTemplate
      .filter((x) => x.designId === 't0-leaf-rack-8x64x800g')
      .map((x) => x.tile1Based);
    expect(t0Tiles1Based).toEqual([17, 19, 21, 23]);
    expect(
      canonicalPodTemplate.filter((x) => x.tile1Based >= 17 && x.tile1Based <= 24).map((x) => x.designId),
    ).toEqual([
      't0-leaf-rack-8x64x800g',
      't0-leaf-rack-8x64x800g',
      't0-leaf-rack-8x64x800g',
      't0-leaf-rack-8x64x800g',
    ]);

    // Central 52 core rows occupy the exact 2D L1 hall center (`rowsByCentrality.slice(0, 52)`),
    // with 51 full 20-rack core rows and 1 partial 4-rack core row centered at 1-based `[17, 19, 21, 23]`.
    const planDefault = computeFloorPlan(defaultRes.layout);
    const centerX = ((94 - 1) / 2) * 2400;
    const centerY = ((6 - 1) / 2) * (40 * 600 + 1800);
    const rowIdxById = new Map(defaultRes.layout.colos[0]!.rows.map((r, idx) => [r.id, idx]));
    const expectedCentralSet = new Set(
      defaultRes.layout.colos[0]!.rows
        .map((r, idx) => {
          const b = Math.floor(idx / 94);
          const col = idx % 94;
          const d = Math.abs(col * 2400 - centerX) + Math.abs(b * (40 * 600 + 1800) - centerY);
          return { id: r.id, d, idx };
        })
        .sort((a, b) => a.d - b.d || a.idx - b.idx)
        .slice(0, 52)
        .map((x) => x.id),
    );
    expect(new Set(coreRowIds)).toEqual(expectedCentralSet);
    void planDefault;
    void rowIdxById;

    const fullCoreRows = coreRowIds.filter((rId) => (byRowDefault.get(rId) ?? []).length === 20);
    const partialCoreRows = coreRowIds.filter((rId) => (byRowDefault.get(rId) ?? []).length !== 20);
    expect(fullCoreRows).toHaveLength(51);
    expect(partialCoreRows).toHaveLength(1);
    const partialCoreTiles1Based = (byRowDefault.get(partialCoreRows[0]) ?? []).map((a) => a.startTile + 1);
    expect(partialCoreTiles1Based).toEqual([17, 19, 21, 23]);

    expect(computeDcMetrics(railLib, designs, defaultRes.layout).warnings).toEqual([]);
    const evalDefault = evaluatePhysicalTopoMapping(
      railLib,
      designs,
      defaultRes.layout,
      defaultTopo,
      defaultRes.deviceLabels,
      defaultRes.mapping,
    );
    expect(evalDefault.problems).toEqual([]);
    expect(evalDefault.byGroup.get('server')).toHaveLength(129_024);

    // 2. `t0.row_position: ends`: all 512 pod rows place `2 × T0` at `[1, 3]` and `2 × T0` at `[37, 39]`
    //    with `14 × GPU` + `18 × CDU` uninterrupted in `[5..36]`.
    const endsSource = base564Source.replace(
      '  t0:\n    role: tor',
      '  t0:\n    role: tor\n    row_position: ends',
    );
    const endsTopo = parseVirtual(endsSource);
    expect(endsTopo.problems).toEqual([]);
    const endsRes = synthesizeDcLayoutFromTopo({
      topo: endsTopo,
      rackDesigns: railProject.rackDesigns,
      lib: railLib,
    });
    expect(endsRes.warnings).toEqual([]);
    expect(floorWarnings(endsRes.layout)).toEqual([]);
    expect(computeDcMetrics(railLib, designs, endsRes.layout).warnings).toEqual([]);

    const byRowEnds = groupAssignmentsByRow(endsRes.layout);
    const endsPodRowIds = endsRes.layout.colos[0]!.rows
      .map((r) => r.id)
      .filter((rId) => !(byRowEnds.get(rId) ?? []).some((a) => a.designId === 't1-spine-rack-8x64x800g'));
    expect(endsPodRowIds).toHaveLength(512);

    const canonicalEndsTemplate = (byRowEnds.get(endsPodRowIds[0]) ?? []).map((a) => ({
      designId: a.designId,
      tile1Based: a.startTile + 1,
    }));
    for (const rId of endsPodRowIds) {
      const seq = (byRowEnds.get(rId) ?? []).map((a) => ({
        designId: a.designId,
        tile1Based: a.startTile + 1,
      }));
      expect(seq).toEqual(canonicalEndsTemplate);
    }

    expect(
      canonicalEndsTemplate.filter((x) => x.designId === 't0-leaf-rack-8x64x800g').map((x) => x.tile1Based),
    ).toEqual([1, 3, 37, 39]);

    const interiorEnds = canonicalEndsTemplate.filter((x) => x.tile1Based >= 5 && x.tile1Based <= 36);
    expect(interiorEnds).toHaveLength(32);
    expect(interiorEnds.map((x) => x.tile1Based)).toEqual(Array.from({ length: 32 }, (_, i) => 5 + i));
    expect(interiorEnds.filter((x) => x.designId === 'nvl72-800g-compute-rack')).toHaveLength(14);
    expect(interiorEnds.filter((x) => x.designId === 'cdu-sidecar-110kw')).toHaveLength(18);

    const evalEnds = evaluatePhysicalTopoMapping(
      railLib,
      designs,
      endsRes.layout,
      endsTopo,
      endsRes.deviceLabels,
      endsRes.mapping,
    );
    expect(evalEnds.problems).toEqual([]);

    // Also verify `ends` with spare tiles (`tilesPerRow: 48`): north pinned at `[1, 3]`, south pinned at `[45, 47]`,
    // and interior 32-tile GPU+CDU centered at `[9..40]`.
    const endsSpareRes = synthesizeDcLayoutFromTopo({
      topo: endsTopo,
      rackDesigns: railProject.rackDesigns,
      lib: railLib,
      dcSpec: { id: 'dc1', rowBlocks: 6, rowsPerBlock: 94, tilesPerRow: 48, rowPowerKw: 2750 },
    });
    const byRowEndsSpare = groupAssignmentsByRow(endsSpareRes.layout);
    const firstSparePodRowId = endsSpareRes.layout.colos[0]!.rows.find((r) => {
      const ra = byRowEndsSpare.get(r.id) ?? [];
      return ra.length > 0 && !ra.some((a) => a.designId === 't1-spine-rack-8x64x800g');
    })!.id;
    const spareSeq = (byRowEndsSpare.get(firstSparePodRowId) ?? []).map((a) => ({
      designId: a.designId,
      tile1Based: a.startTile + 1,
    }));
    expect(spareSeq.filter((x) => x.designId === 't0-leaf-rack-8x64x800g').map((x) => x.tile1Based)).toEqual([
      1, 3, 45, 47,
    ]);
    expect(spareSeq.filter((x) => x.designId !== 't0-leaf-rack-8x64x800g').map((x) => x.tile1Based)).toEqual(
      Array.from({ length: 32 }, (_, i) => 9 + i),
    );
  }, 15_000);

  it('places 1-2 high-capacity row-scale CDU and Power sidecars at row ends while interleaving local 110 kW sidecars with zero warnings', () => {
    const highCapCduDev = {
      ...lib.devices.get('cdu-110kw')!,
      id: 'cdu-row-scale-1500kw',
      name: 'Row-Scale Liquid CDU 1500kW',
      cooling: { capacityKw: 1500, pumpW: 0 },
    };
    const busbarGpuDev = {
      ...lib.devices.get('gpu-lc-1u')!,
      id: 'busbar-lc-gpu-1ou',
      name: '1OU Busbar Liquid-Cooled GPU Node',
      height: { units: 1, system: 'OU' as const },
      power: { typicalW: 3000, maxW: 3500 },
      psus: { count: 2, inlet: 'Busbar' as const, ratedW: 0 },
    };
    const customLib = library({ devices: [...SYNTH_DEVICES, highCapCduDev, busbarGpuDev] });

    // 8 nodes × 3.5 kW = 28 kW max per compute rack; 6 racks/row = 168 kW max.
    const computeBusbarRack: RackDesign = {
      ...newDesign('cmp-bb', 'Busbar Compute Rack', 'orv3-44ou'),
      abbr: 'CMP',
      placements: makePlacements('busbar-lc-gpu-1ou', [1, 2, 3, 4, 5, 6, 7, 8], 'gpu'),
    };
    const torAirRack = makeSwitchRackDesign('tor-air', 'Air ToR Rack', 'TOR', 2, 'network-48ru-600');
    const cdu1500Rack: RackDesign = {
      ...newDesign('cdu-1500', 'Row CDU 1500kW', 'cdu-rack-sidecar'),
      abbr: 'CDU',
      placements: makePlacements('cdu-row-scale-1500kw', [1], 'cdu'),
    };
    // 2 power shelves × 109.8 kW = 219.6 kW per Power Rack (1 unit covers 168 kW; 2 units cover 8 racks = 224 kW).
    const pwr220Rack: RackDesign = {
      ...newDesign('pwr-220', 'Row Power 220kW', 'power-rack-48ru'),
      abbr: 'PWR',
      placements: makePlacements('ps-110kw', [1, 5], 'ps'),
    };

    // Case 1: 1 high-capacity CDU + 1 high-capacity Power Rack serving 6 compute racks -> both sit at north end (`[0, 1]`),
    // never splitting the compute racks or air-cooled ToR block.
    const designs1 = [computeBusbarRack, torAirRack, cdu1500Rack, pwr220Rack];
    const lookup1: DesignLookup = (id) => designs1.find((d) => d.id === id);
    const topo1Unit = parseVirtual(
      [
        'schema: dc-lab/topology@1',
        'name: row-scale-1unit',
        'dc:',
        '  row_blocks: 1',
        '  rows_per_block: 1',
        '  tiles_per_row: 9',
        '  row_power_kw: 500',
        'device_set_groups:',
        '  server:',
        '    role: server',
        '    count: 48',
        '    device_type: busbar-lc-gpu-1ou',
        '    ports:',
        '      nic: be1',
        '  t0:',
        '    role: tor',
        '    count: 2',
        '    device_type: sw-osfp-64',
        '    ports:',
        '      down: osfp{1-48}',
        'topo:',
        '  - name: srv-t0',
        '    from: { group: server, ports: nic }',
        '    to:   { group: t0,     ports: down }',
        '    pattern: { type: mesh, per_pair: 1 }',
      ].join('\n'),
    );
    const res1 = synthesizeDcLayoutFromTopo({ topo: topo1Unit, rackDesigns: designs1, lib: customLib });
    expect(floorWarnings(res1.layout)).toEqual([]);
    expect(computeDcMetrics(customLib, lookup1, res1.layout).warnings).toEqual([]);
    const seq1 = res1.layout.assignments
      .slice()
      .sort((a, b) => a.startTile - b.startTile)
      .map((a) => a.designId);
    // 1 CDU + 1 Power at north end, then 3 CMP + 1 TOR + 3 CMP uninterrupted!
    expect(seq1).toEqual([
      'cdu-1500',
      'pwr-220',
      'cmp-bb',
      'cmp-bb',
      'cmp-bb',
      'tor-air',
      'cmp-bb',
      'cmp-bb',
      'cmp-bb',
    ]);

    // Case 2: 2 row-scale Power Racks (serving 8 compute racks = 224 kW > 219.6 kW) + 2 row-scale CDUs (using 150 kW CDU -> 2 units = 300 kW):
    // 1 of each at north end and 1 of each at south end!
    const cdu150Dev = {
      ...highCapCduDev,
      id: 'cdu-row-scale-150kw',
      cooling: { capacityKw: 150, pumpW: 0 },
    };
    const lib2 = library({ devices: [...SYNTH_DEVICES, cdu150Dev, busbarGpuDev] });
    const cdu150Rack: RackDesign = {
      ...newDesign('cdu-150', 'Row CDU 150kW', 'cdu-rack-sidecar'),
      abbr: 'CDU',
      placements: makePlacements('cdu-row-scale-150kw', [1], 'cdu'),
    };
    const designs2 = [computeBusbarRack, torAirRack, cdu150Rack, pwr220Rack];
    const lookup2: DesignLookup = (id) => designs2.find((d) => d.id === id);
    const topo2Unit = parseVirtual(
      [
        'schema: dc-lab/topology@1',
        'name: row-scale-2unit',
        'dc:',
        '  row_blocks: 1',
        '  rows_per_block: 1',
        '  tiles_per_row: 13',
        '  row_power_kw: 500',
        'device_set_groups:',
        '  server:',
        '    role: server',
        '    count: 64',
        '    device_type: busbar-lc-gpu-1ou',
        '    ports:',
        '      nic: be1',
        '  t0:',
        '    role: tor',
        '    count: 2',
        '    device_type: sw-osfp-64',
        '    ports:',
        '      down: osfp{1-64}',
        'topo:',
        '  - name: srv-t0',
        '    from: { group: server, ports: nic }',
        '    to:   { group: t0,     ports: down }',
        '    pattern: { type: mesh, per_pair: 1 }',
      ].join('\n'),
    );
    const res2 = synthesizeDcLayoutFromTopo({ topo: topo2Unit, rackDesigns: designs2, lib: lib2 });
    expect(floorWarnings(res2.layout)).toEqual([]);
    expect(computeDcMetrics(lib2, lookup2, res2.layout).warnings).toEqual([]);
    const seq2 = res2.layout.assignments
      .slice()
      .sort((a, b) => a.startTile - b.startTile)
      .map((a) => a.designId);
    expect(seq2.slice(0, 2)).toEqual(['cdu-150', 'pwr-220']);
    expect(seq2.slice(-2)).toEqual(['pwr-220', 'cdu-150']);
    expect(seq2.slice(2, -2)).toEqual([
      'cmp-bb',
      'cmp-bb',
      'cmp-bb',
      'cmp-bb',
      'tor-air',
      'cmp-bb',
      'cmp-bb',
      'cmp-bb',
      'cmp-bb',
    ]);

    // Case 3: Local 110 kW CDU sidecars (`3` CDUs serving `8` racks = 224 kW) interleave next to served compute racks
    // without touching the centered 2-rack ToR block.
    const cdu110Rack: RackDesign = {
      ...newDesign('cdu-110', 'Local CDU 110kW', 'cdu-rack-sidecar'),
      abbr: 'CDU',
      placements: makePlacements('cdu-110kw', [1], 'cdu'),
    };
    const designsLocal = [computeBusbarRack, torAirRack, cdu110Rack, pwr220Rack];
    const lookupLocal: DesignLookup = (id) => designsLocal.find((d) => d.id === id);
    const topoLocal = parseVirtual(
      [
        'schema: dc-lab/topology@1',
        'name: local-cdu-3unit',
        'dc:',
        '  row_blocks: 1',
        '  rows_per_block: 1',
        '  tiles_per_row: 15',
        '  row_power_kw: 500',
        'device_set_groups:',
        '  server:',
        '    role: server',
        '    count: 64',
        '    device_type: busbar-lc-gpu-1ou',
        '    ports:',
        '      nic: be1',
        '  t0:',
        '    role: tor',
        '    count: 4',
        '    device_type: sw-osfp-64',
        '    ports:',
        '      down: osfp{1-64}',
        'topo:',
        '  - name: srv-t0',
        '    from: { group: server, ports: nic }',
        '    to:   { group: t0,     ports: down }',
        '    pattern: { type: mesh, per_pair: 1 }',
      ].join('\n'),
    );
    const resLocal = synthesizeDcLayoutFromTopo({ topo: topoLocal, rackDesigns: designsLocal, lib: lib2 });
    expect(floorWarnings(resLocal.layout)).toEqual([]);
    expect(computeDcMetrics(lib2, lookupLocal, resLocal.layout).warnings).toEqual([]);
    const seqLocal = resLocal.layout.assignments
      .slice()
      .sort((a, b) => a.startTile - b.startTile)
      .map((a) => a.designId);
    expect(seqLocal.filter((d) => d === 'cdu-110')).toHaveLength(3);
    // Both ToR racks remain strictly adjacent in the middle of the row!
    const firstTor = seqLocal.indexOf('tor-air');
    const lastTor = seqLocal.lastIndexOf('tor-air');
    expect(lastTor - firstTor).toBe(1);
  });

  it('supports multi-row stamps (1 pod = 2 rows), multi-stamp wide rows (2 pods = 1 row), multi-block 2-tier (no core), and uneven sizes pods', () => {
    const srvRack: RackDesign = {
      ...newDesign('srv-1t', '1-Tile Compute Rack', 'network-48ru-600'),
      abbr: 'SRV',
      placements: makePlacements('srv-2u', Array.from({ length: 16 }, (_, i) => 1 + i * 2), 'srv'),
    };
    const torRack = makeSwitchRackDesign('tor-1t', '1-Tile ToR Rack', 'TOR', 4, 'network-48ru-600');
    const coreRack = makeSwitchRackDesign('core-1t', '1-Tile Core Rack', 'COR', 4, 'network-48ru-600');
    const designs = [srvRack, torRack, coreRack];
    const lookup: DesignLookup = (id) => designs.find((d) => d.id === id);

    // 1. Multi-row stamps (`4` pods, each `8` SRV racks + `2` TOR racks = `10` tiles; `tiles_per_row: 5` -> `S = 2` rows/pod)
    //    plus `1` Core row (`4` core racks) = `9` rows total (`R05` is Core; Pods 0..1 in `R01..R04`, Pods 2..3 in `R06..R09`).
    const multiRowPodYaml = [
      'schema: dc-lab/topology@1',
      'name: multi-row-stamp',
      'dc:',
      '  row_blocks: 1',
      '  rows_per_block: 9',
      '  tiles_per_row: 5',
      '  row_power_kw: 500',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 512',
      '    device_type: srv-2u',
      '    rack_design: srv-1t',
      '    partitions:',
      '      - { key: pod, count: 4 }',
      '    ports:',
      '      up: p{1-8}',
      '  t0:',
      '    role: tor',
      '    count: 32',
      '    device_type: sw-osfp-64',
      '    rack_design: tor-1t',
      '    partitions:',
      '      - { key: pod, count: 4 }',
      '      - { key: plane, count: 8, per: pod }',
      '    ports:',
      '      down: osfp{1-32}{a-d}',
      '      up:   osfp{33-36}',
      '  core:',
      '    role: spine',
      '    count: 16',
      '    device_type: sw-osfp-64',
      '    rack_design: core-1t',
      '    partitions:',
      '      - { key: plane, count: 8 }',
      '    ports:',
      '      down: osfp{1-8}',
      'topo:',
      '  - name: srv-t0',
      '    from: { group: server, key: "${pod}", ports: up }',
      '    to:   { group: t0,     key: "${pod}", ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
      '  - name: t0-core',
      '    from: { group: t0,   key: "${plane}", ports: up }',
      '    to:   { group: core, key: "${plane}", ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
    ].join('\n');

    const mrTopo = parseVirtual(multiRowPodYaml);
    expect(mrTopo.problems).toEqual([]);
    const mrRes = synthesizeDcLayoutFromTopo({ topo: mrTopo, rackDesigns: designs, lib });
    expect(mrRes.warnings).toEqual([]);
    expect(floorWarnings(mrRes.layout)).toEqual([]);
    expect(computeDcMetrics(lib, lookup, mrRes.layout).warnings).toEqual([]);

    const mrByRow = new Map<string, RackAssignment[]>();
    for (const a of mrRes.layout.assignments) {
      const list = mrByRow.get(a.rowId) ?? [];
      list.push(a);
      mrByRow.set(a.rowId, list);
    }
    for (const list of mrByRow.values()) list.sort((a, b) => a.startTile - b.startTile);
    const rowSeqOf = (rIdx: number) =>
      (mrByRow.get(`row-${rIdx + 1}`) ?? []).map((a) => ({ designId: a.designId, startTile: a.startTile }));

    // Core sits at center row `row-5` (centered `[0..3]` or `[0..3]`), and all 4 pods repeat the exact `[2 SRV, 1 TOR, 2 SRV]` sub-row template!
    expect(rowSeqOf(4).every((x) => x.designId === 'core-1t')).toBe(true);
    const expectedSubRow = [
      { designId: 'srv-1t', startTile: 0 },
      { designId: 'srv-1t', startTile: 1 },
      { designId: 'tor-1t', startTile: 2 },
      { designId: 'srv-1t', startTile: 3 },
      { designId: 'srv-1t', startTile: 4 },
    ];
    for (const rIdx of [0, 1, 2, 3, 5, 6, 7, 8]) {
      expect(rowSeqOf(rIdx)).toEqual(expectedSubRow);
    }
    expect(
      evaluatePhysicalTopoMapping(lib, lookup, mrRes.layout, mrTopo, mrRes.deviceLabels, mrRes.mapping).problems,
    ).toEqual([]);

    // 2. Multi-stamp wide rows (`4` pods of `10` tiles packed `2` pods per `20`-tile wide row across `2` rows, no slicing!).
    const wideRes = synthesizeDcLayoutFromTopo({
      topo: mrTopo,
      rackDesigns: designs,
      lib,
      dcSpec: { rowBlocks: 1, rowsPerBlock: 3, tilesPerRow: 20, rowPowerKw: 1000 },
    });
    expect(wideRes.warnings).toEqual([]);
    expect(wideRes.layout.colos[0]!.rows).toHaveLength(3);
    const wideByRow = new Map<string, RackAssignment[]>();
    for (const a of wideRes.layout.assignments) {
      const list = wideByRow.get(a.rowId) ?? [];
      list.push(a);
      wideByRow.set(a.rowId, list);
    }
    for (const list of wideByRow.values()) list.sort((a, b) => a.startTile - b.startTile);
    const widePodRows = ['row-1', 'row-3'].map((id) =>
      (wideByRow.get(id) ?? []).map((a) => ({ designId: a.designId, startTile: a.startTile })),
    );
    expect(widePodRows[0]).toHaveLength(20);
    expect(widePodRows[1]).toEqual(widePodRows[0]);
    // Second stamp in the wide row (`10..19`) is an exact `+10`-tile translation of the first stamp (`0..9`)!
    expect(widePodRows[0].slice(10)).toEqual(
      widePodRows[0].slice(0, 10).map((x) => ({ designId: x.designId, startTile: x.startTile + 10 })),
    );
    expect(
      evaluatePhysicalTopoMapping(lib, lookup, wideRes.layout, mrTopo, wideRes.deviceLabels, wideRes.mapping).problems,
    ).toEqual([]);

    // 3. Multi-block 2-tier topology (no core tier, `4` blocks × `2` rows/block = `8` pods): all 8 pod rows across blocks are identical!
    const twoTierMultiBlockYaml = [
      'schema: dc-lab/topology@1',
      'name: two-tier-multiblock',
      'dc:',
      '  row_blocks: 4',
      '  rows_per_block: 2',
      '  tiles_per_row: 5',
      '  row_power_kw: 500',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 512',
      '    device_type: srv-2u',
      '    rack_design: srv-1t',
      '    partitions:',
      '      - { key: su, count: 8 }',
      '    ports:',
      '      up: p{1-4}',
      '  t0:',
      '    role: tor',
      '    count: 32',
      '    device_type: sw-osfp-64',
      '    rack_design: tor-1t',
      '    partitions:',
      '      - { key: su, count: 8 }',
      '    ports:',
      '      down: osfp{1-64}',
      'topo:',
      '  - name: srv-t0',
      '    from: { group: server, key: "${su}", ports: up }',
      '    to:   { group: t0,     key: "${su}", ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
    ].join('\n');
    const ttTopo = parseVirtual(twoTierMultiBlockYaml);
    const ttRes = synthesizeDcLayoutFromTopo({ topo: ttTopo, rackDesigns: designs, lib });
    expect(ttRes.warnings).toEqual([]);
    for (const row of ttRes.layout.colos[0]!.rows) {
      const seq = ttRes.layout.assignments
        .filter((a) => a.rowId === row.id)
        .sort((a, b) => a.startTile - b.startTile)
        .map((a) => ({ designId: a.designId, startTile: a.startTile }));
      expect(seq).toEqual(expectedSubRow);
    }

    // 4. Uneven `sizes` pods (`xl_1: 64, sm_1: 32, xl_2: 64, sm_2: 32`): isomorphic pods group by signature and repeat identical templates.
    const unevenYaml = [
      'schema: dc-lab/topology@1',
      'name: uneven-pods',
      'dc:',
      '  row_blocks: 1',
      '  rows_per_block: 4',
      '  tiles_per_row: 6',
      '  row_power_kw: 500',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 192',
      '    device_type: srv-2u',
      '    rack_design: srv-1t',
      '    partitions:',
      '      - { key: su, sizes: { xl_1: 64, sm_1: 32, xl_2: 64, sm_2: 32 } }',
      '    ports:',
      '      up: p{1-8}',
      '  t0:',
      '    role: tor',
      '    count: 12',
      '    device_type: sw-osfp-64',
      '    rack_design: tor-1t',
      '    partitions:',
      '      - { key: su, sizes: { xl_1: 4, sm_1: 2, xl_2: 4, sm_2: 2 } }',
      '    ports:',
      '      down: osfp{1-64}',
      'topo:',
      '  - name: srv-t0',
      '    from: { group: server, key: "${su}", ports: up }',
      '    to:   { group: t0,     key: "${su}", ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
    ].join('\n');
    const unevenTopo = parseVirtual(unevenYaml);
    expect(unevenTopo.problems).toEqual([]);
    // Note: in each `sm_*` pod, `t0` has 2 switches in 1 `tor-1t` rack (2 spare switch slots per `sm_*` pod = 4 spares total).
    const unevenRes = synthesizeDcLayoutFromTopo({ topo: unevenTopo, rackDesigns: designs, lib });
    expect(floorWarnings(unevenRes.layout)).toEqual([]);
    expect(computeDcMetrics(lib, lookup, unevenRes.layout).warnings).toEqual([]);
    const evalUneven = evaluatePhysicalTopoMapping(
      lib,
      lookup,
      unevenRes.layout,
      unevenTopo,
      unevenRes.deviceLabels,
      unevenRes.mapping,
    );
    expect(evalUneven.problems).toEqual([]);
    expect(evalUneven.byGroup.get('server')).toHaveLength(192);
    expect(evalUneven.byGroup.get('t0')).toHaveLength(12);
  });

  it('pins row_position: ends racks to wide-row north/south ends and sizes CDU/Power sidecars to combined row load', () => {
    const computeRack: RackDesign = {
      ...newDesign('compute-rack', 'Compute Rack', 'mgx-48ru'),
      abbr: 'GPU',
      placements: makePlacements('gpu-lc-1u', [1, 2, 3, 4], 'gpu'),
    };
    const torRack = makeSwitchRackDesign('tor-switch-rack', 'ToR Switch Rack', 'TOR', 1, 'network-48ru-600');
    const spineRack = makeSwitchRackDesign('spine-switch-rack', 'Spine Switch Rack', 'SPN', 2, 'network-48ru-600');
    const cduSidecar: RackDesign = {
      ...newDesign('cdu-sidecar', 'CDU Sidecar', 'cdu-rack-sidecar'),
      abbr: 'CDU',
      placements: makePlacements('cdu-110kw', [1], 'cdu'),
    };
    const rackDesigns = [computeRack, torRack, spineRack, cduSidecar];
    const designs: DesignLookup = (id) => rackDesigns.find((d) => d.id === id);

    const wideEndsSource = [
      'schema: dc-lab/topology@1',
      'name: acme-wide-row',
      'dc:',
      '  tiles_per_row: 20',
      '  row_power_kw: 400',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 16',
      '    device_type: gpu-lc-1u',
      '    rack_design: compute-rack',
      '    partitions:',
      '      - { key: su, count: 4 }',
      '    ports:',
      '      nic: be{1-2}',
      '  t0:',
      '    role: tor',
      '    count: 8',
      '    device_type: sw-osfp-64',
      '    rack_design: tor-switch-rack',
      '    row_position: ends',
      '    partitions:',
      '      - { key: su, count: 4 }',
      '    ports:',
      '      down: etp{1-4}',
      '      up: etp{5-6}',
      '  spine:',
      '    role: spine',
      '    count: 2',
      '    device_type: sw-osfp-64',
      '    rack_design: spine-switch-rack',
      '    ports:',
      '      down: etp{1-8}',
      'topo:',
      '  - name: server-t0',
      '    from: { group: server, key: "${su}", ports: nic }',
      '    to:   { group: t0,     key: "${su}", ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
      '  - name: t0-spine',
      '    from: { group: t0,    ports: up }',
      '    to:   { group: spine, ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
    ].join('\n');

    const topo = parseVirtual(wideEndsSource);
    expect(topo.problems).toEqual([]);

    const res = synthesizeDcLayoutFromTopo({ topo, rackDesigns, lib });
    expect(res.warnings).toEqual([]);
    expect(floorWarnings(res.layout)).toEqual([]);
    expect(computeDcMetrics(lib, designs, res.layout).warnings).toEqual([]);

    // Pod row `R02` (`row-2`, 20 tiles): 4 contiguous TOR racks at north end (`R02-01..04`),
    // centered `[CDU, 4x GPU, CDU]` interior (`R02-08..13`), and 4 contiguous TOR racks at south end (`R02-17..20`).
    const podRowAssigns = res.layout.assignments
      .filter((a) => a.rowId === 'row-2')
      .sort((a, b) => a.startTile - b.startTile);
    expect(podRowAssigns.map((a) => ({ label: a.label, designId: a.designId }))).toEqual([
      { label: 'C01-R02-01', designId: 'tor-switch-rack' },
      { label: 'C01-R02-02', designId: 'tor-switch-rack' },
      { label: 'C01-R02-03', designId: 'tor-switch-rack' },
      { label: 'C01-R02-04', designId: 'tor-switch-rack' },
      { label: 'C01-R02-08', designId: 'cdu-sidecar' },
      { label: 'C01-R02-09', designId: 'compute-rack' },
      { label: 'C01-R02-10', designId: 'compute-rack' },
      { label: 'C01-R02-11', designId: 'compute-rack' },
      { label: 'C01-R02-12', designId: 'compute-rack' },
      { label: 'C01-R02-13', designId: 'cdu-sidecar' },
      { label: 'C01-R02-17', designId: 'tor-switch-rack' },
      { label: 'C01-R02-18', designId: 'tor-switch-rack' },
      { label: 'C01-R02-19', designId: 'tor-switch-rack' },
      { label: 'C01-R02-20', designId: 'tor-switch-rack' },
    ]);

    // Row-wide CDU pooling: `ceil(118.4 / 110.0) = 2` CDUs (`220.0 kW`), billing Qty 2 in DC BOM.
    const cduGroups = infraGroups(lib, designs, res.layout, 'cdu');
    expect(cduGroups).toHaveLength(1);
    expect(cduGroups[0]).toMatchObject({
      capacityKw: 220,
      loadKw: 118.4,
      ok: true,
    });
    expect(cduGroups[0].infraIds).toHaveLength(2);
    expect(cduGroups[0].itIds).toHaveLength(4);

    const dcBom = buildDcBom(lib, designs, res.layout);
    expect(dcBom.find((l) => l.itemTypeId === 'cdu-rack-sidecar')?.qty).toBe(2);
    expect(dcBom.find((l) => l.itemTypeId === 'cdu-110kw')?.qty).toBe(2);

    // Physical mapping & cable length parity: north pods (`su 1..2`) map to north TORs (`R02-01..04`) and
    // south pods (`su 3..4`) map to south TORs (`R02-17..20`).
    const evalRes = evaluatePhysicalTopoMapping(lib, designs, res.layout, topo, res.deviceLabels, res.mapping);
    expect(evalRes.problems).toEqual([]);
    const t0Members = evalRes.byGroup.get('t0')!;
    expect(t0Members).toHaveLength(8);
    expect(t0Members.filter((m) => m.keys.su === '1' || m.keys.su === '2').map((m) => m.device.location)).toEqual([
      'C01-R02-01',
      'C01-R02-02',
      'C01-R02-03',
      'C01-R02-04',
    ]);
    expect(t0Members.filter((m) => m.keys.su === '3' || m.keys.su === '4').map((m) => m.device.location)).toEqual([
      'C01-R02-17',
      'C01-R02-18',
      'C01-R02-19',
      'C01-R02-20',
    ]);

    const mappedAssigns = new Map<string, string[]>();
    for (const [g, ms] of evalRes.byGroup) mappedAssigns.set(g, ms.map((m) => m.device.assignmentId));
    const measured = measureCrossRackAverageLengthM(lib, designs, res.layout, wideEndsSource, mappedAssigns);
    expect(res.averageCableLengthM).toBeCloseTo(measured.avgLengthM, 6);

    // Exact-fit wide-row packing (`tiles_per_row: 14`): 12 IT tiles + 2 shared CDU tiles = 14 tiles fits in 1 pod row
    // without falsely overflowing due to per-pod CDU rounding (`4 * 4 = 16 > 14`).
    const exact14Res = synthesizeDcLayoutFromTopo({
      topo,
      rackDesigns,
      lib,
      dcSpec: { tilesPerRow: 14, rowPowerKw: 400 },
    });
    expect(exact14Res.warnings).toEqual([]);
    expect(exact14Res.layout.colos[0]!.rows).toHaveLength(2);
    expect(exact14Res.layout.assignments.filter((a) => a.rowId === 'row-2')).toHaveLength(14);
    expect(computeDcMetrics(lib, designs, exact14Res.layout).warnings).toEqual([]);

    // Busbar + liquid multi-pod wide row (`3` pods × `28 kW = 84 kW` -> `1` CDU + `1` Power sidecar;
    // `4` pods × `28 kW = 112 kW` -> `2` CDUs + `2` Power sidecars) for both `center` and `ends`.
    const busbarDev = {
      ...lib.devices.get('gpu-lc-1u')!,
      id: 'busbar-lc-node-1ou',
      name: '1OU Busbar Liquid-Cooled Compute Node',
      height: { units: 1, system: 'OU' as const },
      power: { typicalW: 3000, maxW: 3500 },
      psus: { count: 2, inlet: 'Busbar' as const, ratedW: 0 },
    };
    const bbLib = library({ devices: [...SYNTH_DEVICES, busbarDev] });
    const bbComputeRack: RackDesign = {
      ...newDesign('bb-cmp', 'Busbar Compute Rack', 'orv3-44ou'),
      abbr: 'GPU',
      placements: makePlacements('busbar-lc-node-1ou', [1, 2, 3, 4, 5, 6, 7, 8], 'gpu'),
    };
    const pwrSidecar: RackDesign = {
      ...newDesign('pwr-sidecar', 'Power Sidecar', 'power-rack-48ru'),
      abbr: 'PWR',
      placements: makePlacements('ps-110kw', [1], 'ps'),
    };
    const bbDesigns = [bbComputeRack, torRack, cduSidecar, pwrSidecar];
    const bbLookup: DesignLookup = (id) => bbDesigns.find((d) => d.id === id);

    const bb3PodTopo = parseVirtual(
      [
        'schema: dc-lab/topology@1',
        'name: acme-3pod-busbar',
        'dc:',
        '  row_blocks: 1',
        '  rows_per_block: 1',
        '  tiles_per_row: 12',
        '  row_power_kw: 400',
        'device_set_groups:',
        '  server:',
        '    role: server',
        '    count: 24',
        '    device_type: busbar-lc-node-1ou',
        '    rack_design: bb-cmp',
        '    partitions:',
        '      - { key: su, count: 3 }',
        '    ports:',
        '      nic: be1',
        '  t0:',
        '    role: tor',
        '    count: 3',
        '    device_type: sw-osfp-64',
        '    rack_design: tor-switch-rack',
        '    partitions:',
        '      - { key: su, count: 3 }',
        '    ports:',
        '      down: etp{1-8}',
        'topo:',
        '  - name: srv-t0',
        '    from: { group: server, key: "${su}", ports: nic }',
        '    to:   { group: t0,     key: "${su}", ports: down }',
        '    pattern: { type: mesh, per_pair: 1 }',
      ].join('\n'),
    );
    const bb3Res = synthesizeDcLayoutFromTopo({ topo: bb3PodTopo, rackDesigns: bbDesigns, lib: bbLib });
    expect(bb3Res.warnings).toEqual([]);
    expect(computeDcMetrics(bbLib, bbLookup, bb3Res.layout).warnings).toEqual([]);
    // 84 kW total liquid & busbar load <= 109.8 / 110 kW -> 1 CDU + 1 Power sidecar (not 3 + 3).
    expect(bb3Res.layout.assignments.filter((a) => a.designId === 'cdu-sidecar')).toHaveLength(1);
    expect(bb3Res.layout.assignments.filter((a) => a.designId === 'pwr-sidecar')).toHaveLength(1);
    expect(
      evaluatePhysicalTopoMapping(bbLib, bbLookup, bb3Res.layout, bb3PodTopo, bb3Res.deviceLabels, bb3Res.mapping)
        .problems,
    ).toEqual([]);

    // 8 pods × 28 kW across 2 auto-sized 12-tile wide rows (4 pods = 112 kW/row > 109.8 kW Power & > 110 kW CDU)
    // with `row_position: ends` provisions 2 CDUs + 2 Power sidecars per row (4 + 4 total, not 8 + 8) and pins ToRs to [0, 1] and [10, 11].
    const bb8PodAutoTopo = parseVirtual(
      [
        'schema: dc-lab/topology@1',
        'name: acme-8pod-busbar-auto',
        'device_set_groups:',
        '  server:',
        '    role: server',
        '    count: 64',
        '    device_type: busbar-lc-node-1ou',
        '    rack_design: bb-cmp',
        '    partitions:',
        '      - { key: su, count: 8 }',
        '    ports:',
        '      nic: be1',
        '  t0:',
        '    role: tor',
        '    count: 8',
        '    device_type: sw-osfp-64',
        '    rack_design: tor-switch-rack',
        '    row_position: ends',
        '    partitions:',
        '      - { key: su, count: 8 }',
        '    ports:',
        '      down: etp{1-8}',
        'topo:',
        '  - name: srv-t0',
        '    from: { group: server, key: "${su}", ports: nic }',
        '    to:   { group: t0,     key: "${su}", ports: down }',
        '    pattern: { type: mesh, per_pair: 1 }',
      ].join('\n'),
    );
    const bb8AutoRes = synthesizeDcLayoutFromTopo({ topo: bb8PodAutoTopo, rackDesigns: bbDesigns, lib: bbLib });
    expect(bb8AutoRes.warnings).toEqual([]);
    expect(floorWarnings(bb8AutoRes.layout)).toEqual([]);
    expect(computeDcMetrics(bbLib, bbLookup, bb8AutoRes.layout).warnings).toEqual([]);
    expect(bb8AutoRes.layout.colos[0]!.rows).toHaveLength(2);
    expect(bb8AutoRes.effectiveDcSpec.tilesPerRow).toBe(12);
    expect(bb8AutoRes.layout.assignments.filter((a) => a.designId === 'cdu-sidecar')).toHaveLength(4);
    expect(bb8AutoRes.layout.assignments.filter((a) => a.designId === 'pwr-sidecar')).toHaveLength(4);
    for (const row of bb8AutoRes.layout.colos[0]!.rows) {
      const rowSeq = bb8AutoRes.layout.assignments
        .filter((a) => a.rowId === row.id)
        .sort((a, b) => a.startTile - b.startTile)
        .map((a) => ({ tile: a.startTile, designId: a.designId }));
      expect(rowSeq).toHaveLength(12);
      expect(rowSeq.slice(0, 2)).toEqual([
        { tile: 0, designId: 'tor-switch-rack' },
        { tile: 1, designId: 'tor-switch-rack' },
      ]);
      expect(rowSeq.slice(-2)).toEqual([
        { tile: 10, designId: 'tor-switch-rack' },
        { tile: 11, designId: 'tor-switch-rack' },
      ]);
    }
    expect(
      evaluatePhysicalTopoMapping(
        bbLib,
        bbLookup,
        bb8AutoRes.layout,
        bb8PodAutoTopo,
        bb8AutoRes.deviceLabels,
        bb8AutoRes.mapping,
      ).problems,
    ).toEqual([]);

    // Built-in busbar GPU trays (`gpu-lc-1u`, `psus: undefined`) in wide-row `acme-wide-row`
    // with both CDU (`110.0 kW`) and Power (`109.8 kW`) sidecars: sizes 2 CDUs + 2 Power sidecars row-wide (not 4 + 4)
    // while keeping `t0` (`row_position: ends`) pinned to `R02-01..04` and `R02-17..20`.
    const builtinBothDesigns = [computeRack, torRack, spineRack, cduSidecar, pwrSidecar];
    const builtinBothLookup: DesignLookup = (id) => builtinBothDesigns.find((d) => d.id === id);
    const builtinBothRes = synthesizeDcLayoutFromTopo({ topo, rackDesigns: builtinBothDesigns, lib });
    expect(builtinBothRes.warnings).toEqual([]);
    expect(computeDcMetrics(lib, builtinBothLookup, builtinBothRes.layout).warnings).toEqual([]);
    expect(builtinBothRes.layout.assignments.filter((a) => a.designId === 'cdu-sidecar')).toHaveLength(2);
    expect(builtinBothRes.layout.assignments.filter((a) => a.designId === 'pwr-sidecar')).toHaveLength(2);
    const builtinPodRow = builtinBothRes.layout.assignments
      .filter((a) => a.rowId === 'row-2')
      .sort((a, b) => a.startTile - b.startTile);
    expect(builtinPodRow.slice(0, 4).map((a) => a.label)).toEqual(['C01-R02-01', 'C01-R02-02', 'C01-R02-03', 'C01-R02-04']);
    expect(builtinPodRow.slice(-4).map((a) => a.label)).toEqual(['C01-R02-17', 'C01-R02-18', 'C01-R02-19', 'C01-R02-20']);
    expect(
      evaluatePhysicalTopoMapping(
        lib,
        builtinBothLookup,
        builtinBothRes.layout,
        topo,
        builtinBothRes.deviceLabels,
        builtinBothRes.mapping,
      ).problems,
    ).toEqual([]);
  });

  it('pairs intra-group round-robin rings/tori and multi-slice shared-destination round-robin links identically to expandVirtualLinks', () => {
    const singleSwRack: RackDesign = {
      ...newDesign('switch-rack', 'Switch Rack', 'network-48ru-600'),
      abbr: 'SWR',
      placements: makePlacements('sw-osfp-32', [24], 'sw'),
    };
    const dualSwRack: RackDesign = {
      ...newDesign('dual-switch-rack', 'Dual Switch Rack', 'network-48ru-600'),
      abbr: 'DSW',
      placements: makePlacements('sw-osfp-32', [20, 24], 'sw'),
    };
    const rackDesigns = [singleSwRack, dualSwRack];
    const designs: DesignLookup = (id) => rackDesigns.find((d) => d.id === id);

    // 1. Intra-group ring (`acme-torus-ring`): 8 switches in 8 separate racks, `per_pair: 2` with `2xDR4+` (`2` MPO-12 cables/link = 32 cables).
    //    Partial row `R02` (`2/6 tiles`) centers at `R02-03, R02-04` because cross-rack ring edges exist.
    const ringSource = [
      'schema: dc-lab/topology@1',
      'name: acme-torus-ring',
      'dc:',
      '  tiles_per_row: 6',
      'device_set_groups:',
      '  ring:',
      '    role: switch',
      '    count: 8',
      '    device_type: sw-osfp-32',
      '    rack_design: switch-rack',
      '    ports:',
      '      peer:',
      '        ports: osfp{1-4}',
      '        optic: osfp-800g-2xdr4-ihs',
      'topo:',
      '  - name: ring-links',
      '    from: { group: ring, ports: peer }',
      '    to:   { group: ring, ports: peer }',
      '    pattern: { type: round-robin, per_pair: 2 }',
      '    cable: mpo12-smf',
    ].join('\n');

    const ringTopo = parseVirtual(ringSource);
    expect(ringTopo.problems).toEqual([]);
    const ringRes = synthesizeDcLayoutFromTopo({ topo: ringTopo, rackDesigns, lib });
    expect(ringRes.warnings).toEqual([]);
    expect(floorWarnings(ringRes.layout)).toEqual([]);
    expect(computeDcMetrics(lib, designs, ringRes.layout).warnings).toEqual([]);

    expect(ringRes.cableStats.crossRackCables).toBe(32);
    expect(ringRes.cableStats.inRackCables).toBe(0);
    expect(ringRes.averageCableLengthM).toBeGreaterThan(0);

    const r02Labels = ringRes.layout.assignments
      .filter((a) => a.rowId === 'row-2')
      .sort((a, b) => a.startTile - b.startTile)
      .map((a) => a.label);
    expect(r02Labels).toEqual(['C01-R02-03', 'C01-R02-04']);

    const ringEval = evaluatePhysicalTopoMapping(
      lib,
      designs,
      ringRes.layout,
      ringTopo,
      ringRes.deviceLabels,
      ringRes.mapping,
    );
    expect(ringEval.problems).toEqual([]);
    const ringMemberAssigns = new Map<string, string[]>([
      ['ring', ringEval.byGroup.get('ring')!.map((m) => m.device.assignmentId)],
    ]);
    const ringMeasured = measureCrossRackAverageLengthM(lib, designs, ringRes.layout, ringSource, ringMemberAssigns);
    // 16 logical links × 2 physical MPO-12 cables/link = 32 cross-rack cables at identical average routed length.
    expect(ringMeasured.crossLinks).toBe(16);
    expect(ringRes.averageCableLengthM).toBeCloseTo(ringMeasured.avgLengthM, 6);

    // 2. Partitioned 2D torus (`4 × 4 = 16` switches packed `2` per `Dual Switch Rack` = `8` racks) + intra-group
    //    non-self-instance `round-robin` (keyed `from` over unkeyed same-group `to` skipping `peer === from`):
    const torus2dSource = [
      'schema: dc-lab/topology@1',
      'name: acme-2d-torus',
      'device_set_groups:',
      '  grid:',
      '    role: switch',
      '    count: 16',
      '    device_type: sw-osfp-32',
      '    rack_design: dual-switch-rack',
      '    partitions:',
      '      - { key: x, count: 4 }',
      '      - { key: y, count: 4, per: x }',
      '    ports:',
      '      ew: osfp{1-2}',
      '      ns: osfp{3-4}',
      '      diag_out: osfp5',
      '      diag_in: osfp{6-7}',
      'topo:',
      '  - name: x-ring',
      '    from: { group: grid, key: "${x}", ports: ew }',
      '    to:   { group: grid, key: "${x}", ports: ew }',
      '    pattern: { type: round-robin, per_pair: 1 }',
      '  - name: y-ring',
      '    from: { group: grid, key: "${y}", ports: ns }',
      '    to:   { group: grid, key: "${y}", ports: ns }',
      '    pattern: { type: round-robin, per_pair: 1 }',
      '  - name: cross-slice-self-skip',
      '    from: { group: grid, key: "${x}", ports: diag_out }',
      '    to:   { group: grid, ports: diag_in }',
      '    pattern: { type: round-robin, per_pair: 1 }',
    ].join('\n');

    const torusTopo = parseVirtual(torus2dSource);
    expect(torusTopo.problems).toEqual([]);
    const torusRes = synthesizeDcLayoutFromTopo({ topo: torusTopo, rackDesigns, lib });
    const torusEval = evaluatePhysicalTopoMapping(
      lib,
      designs,
      torusRes.layout,
      torusTopo,
      torusRes.deviceLabels,
      torusRes.mapping,
    );
    expect(torusEval.problems).toEqual([]);
    const torusAssigns = new Map<string, string[]>([
      ['grid', torusEval.byGroup.get('grid')!.map((m) => m.device.assignmentId)],
    ]);
    const torusMeasured = measureCrossRackAverageLengthM(lib, designs, torusRes.layout, torus2dSource, torusAssigns);
    expect(torusRes.cableStats.crossRackCables).toBe(torusMeasured.crossLinks);
    expect(torusRes.cableStats.crossRackCables + torusRes.cableStats.inRackCables).toBe(48);
    expect(torusRes.averageCableLengthM).toBeCloseTo(torusMeasured.avgLengthM, 6);

    // Degenerate 1-member intra-group ring emits 0 cables (`inRackCables = 0`, `crossRackCables = 0`).
    const singletonRingTopo = parseVirtual(
      [
        'schema: dc-lab/topology@1',
        'name: singleton-ring',
        'device_set_groups:',
        '  solo:',
        '    role: switch',
        '    count: 1',
        '    device_type: sw-osfp-32',
        '    rack_design: switch-rack',
        '    ports:',
        '      peer: osfp{1-2}',
        'topo:',
        '  - name: solo-ring',
        '    from: { group: solo, ports: peer }',
        '    to:   { group: solo, ports: peer }',
        '    pattern: { type: round-robin, per_pair: 1 }',
      ].join('\n'),
    );
    const singletonRes = synthesizeDcLayoutFromTopo({ topo: singletonRingTopo, rackDesigns, lib });
    expect(singletonRes.cableStats.crossRackCables).toBe(0);
    expect(singletonRes.cableStats.inRackCables).toBe(0);
    expect(singletonRes.averageCableLengthM).toBe(0);

    // 3. Keyed `from` slices sharing an unkeyed `to` slice in co-located racks (`acme-plane-rr`):
    //    `plane 1` (`t1-1, t1-2`) pairs with `t2-1, t2-2`, and `plane 2` (`t1-3, t1-4`) advances cursor to `t2-3, t2-4`
    //    inside the same co-located racks -> `crossRackCables = 0`, `inRackCables = 4`, `averageCableLengthM = 0`.
    const planeRrSource = [
      'schema: dc-lab/topology@1',
      'name: acme-plane-rr',
      'device_set_groups:',
      '  t1:',
      '    role: leaf',
      '    count: 4',
      '    device_type: sw-osfp-32',
      '    rack_design: dual-switch-rack',
      '    partitions:',
      '      - { key: plane, count: 2 }',
      '    ports:',
      '      up: osfp{1-2}',
      '  t2:',
      '    role: spine',
      '    count: 4',
      '    device_type: sw-osfp-32',
      '    rack_design: dual-switch-rack',
      '    ports:',
      '      down: osfp{1-2}',
      'topo:',
      '  - name: t1-t2',
      '    from: { group: t1, key: "${plane}", ports: up }',
      '    to:   { group: t2, ports: down }',
      '    pattern: { type: round-robin, per_pair: 1 }',
      '    cable: dac-800g',
    ].join('\n');

    const planeRrTopo = parseVirtual(planeRrSource);
    expect(planeRrTopo.problems).toEqual([]);
    const planeRrRes = synthesizeDcLayoutFromTopo({ topo: planeRrTopo, rackDesigns, lib });
    expect(planeRrRes.warnings).toEqual([]);
    expect(planeRrRes.cableStats.crossRackCables).toBe(0);
    expect(planeRrRes.cableStats.inRackCables).toBe(4);
    expect(planeRrRes.averageCableLengthM).toBe(0);

    const planeRrEval = evaluatePhysicalTopoMapping(
      lib,
      designs,
      planeRrRes.layout,
      planeRrTopo,
      planeRrRes.deviceLabels,
      planeRrRes.mapping,
    );
    expect(planeRrEval.problems).toEqual([]);
    const t1Locations = planeRrEval.byGroup.get('t1')!.map((m) => m.device.location);
    const t2Locations = planeRrEval.byGroup.get('t2')!.map((m) => m.device.location);
    expect(t1Locations).toEqual(t2Locations);

    // 4. Multi-slice `round-robin` across 4 row blocks (`leaf` `${pod}.${plane}` -> unkeyed `spine` in `Dual Switch Rack`):
    //    Pods 1..2 (`4` switches) pair with `spine[0..3]` (spine chunk 0) and Pods 3..4 (`4` switches) advance `rrCursor`
    //    to `spine[4..7]` (spine chunk 1), giving both spine row chunks exact incident link weight and cable-length parity.
    const zoneRrSource = [
      'schema: dc-lab/topology@1',
      'name: zone-rr-placement',
      'dc:',
      '  row_blocks: 4',
      '  rows_per_block: 2',
      '  tiles_per_row: 2',
      '  row_power_kw: 400',
      'device_set_groups:',
      '  leaf:',
      '    role: leaf',
      '    count: 8',
      '    device_type: sw-osfp-32',
      '    rack_design: switch-rack',
      '    partitions:',
      '      - { key: pod, count: 4 }',
      '      - { key: plane, count: 2, per: pod }',
      '    ports:',
      '      up: osfp1',
      '  spine:',
      '    role: spine',
      '    count: 8',
      '    device_type: sw-osfp-32',
      '    rack_design: dual-switch-rack',
      '    ports:',
      '      down: osfp1',
      'topo:',
      '  - name: leaf-spine',
      '    from: { group: leaf, key: "${pod}.${plane}", ports: up }',
      '    to:   { group: spine, ports: down }',
      '    pattern: { type: round-robin, per_pair: 1 }',
    ].join('\n');

    const zoneRrTopo = parseVirtual(zoneRrSource);
    expect(zoneRrTopo.problems).toEqual([]);
    const zoneRrRes = synthesizeDcLayoutFromTopo({ topo: zoneRrTopo, rackDesigns, lib });
    const zoneRrEval = evaluatePhysicalTopoMapping(
      lib,
      designs,
      zoneRrRes.layout,
      zoneRrTopo,
      zoneRrRes.deviceLabels,
      zoneRrRes.mapping,
    );
    expect(zoneRrEval.problems).toEqual([]);
    const zoneRrAssigns = new Map<string, string[]>(
      [...zoneRrEval.byGroup.entries()].map(([g, members]) => [g, members.map((m) => m.device.assignmentId)]),
    );
    const zoneRrMeasured = measureCrossRackAverageLengthM(lib, designs, zoneRrRes.layout, zoneRrSource, zoneRrAssigns);
    expect(zoneRrRes.cableStats.crossRackCables).toBe(zoneRrMeasured.crossLinks);
    expect(zoneRrRes.averageCableLengthM).toBeCloseTo(zoneRrMeasured.avgLengthM, 6);
  });

  it('synthesizes flat splits and single-parent per chains with co-located management switches in nvl72-800g-compute-rack at 2-SU and full 512-SU scale (< 200 ms)', () => {
    const designs: DesignLookup = (id) => railProject.rackDesigns.find((d) => d.id === id);

    const buildReproYaml = (opts: {
      name: string;
      suCount: number;
      chained: boolean;
      t1Count: number;
      dcHeader: string;
    }) => {
      const serverCount = opts.suCount * 252;
      const t0Count = opts.suCount * 32;
      const mgmtCount = opts.suCount * 28;
      const rackSpec = opts.chained
        ? '{ key: rack, count: 14, per: su }'
        : `{ key: rack, count: ${opts.suCount * 14} }`;
      const rackKey = opts.chained ? '"${su}-${rack}"' : '"${rack}"';
      return [
        'schema: dc-lab/topology@1',
        `name: ${opts.name}`,
        opts.dcHeader,
        'device_set_groups:',
        '  server:',
        '    role: server',
        `    count: ${serverCount}`,
        '    device_type: gpu-tray-1ru-lc-4x800g',
        '    partitions:',
        `      - { key: su, count: ${opts.suCount} }`,
        `      - ${rackSpec}`,
        '    ports:',
        '      nic: { ports: be{1-4}{a-h}, optic: osfp-800g-2xdr4 }',
        '      bmc: bmc/{1-2}',
        '  t0:',
        '    role: tor',
        `    count: ${t0Count}`,
        '    device_type: switch-64x800g-osfp',
        '    partitions:',
        `      - { key: su, count: ${opts.suCount} }`,
        '      - { key: plane, count: 32, per: su }',
        '    ports:',
        '      down: { ports: osfp{1-32}{a-h}, optic: osfp-800g-2xdr4-ihs }',
        '      up:   { ports: osfp{33-64}{a-h}, optic: osfp-800g-2xdr4-ihs }',
        '  t1:',
        '    role: leaf',
        `    count: ${opts.t1Count}`,
        '    device_type: switch-64x800g-osfp',
        '    partitions: [ { key: plane, count: 32 } ]',
        '    ports: { down: { ports: osfp{1-64}{a-h}, optic: osfp-800g-2xdr4-ihs } }',
        '  mgmt:',
        '    role: mgmt',
        `    count: ${mgmtCount}`,
        '    device_type: switch-48x1g-4x100g-mgmt-dc',
        '    partitions:',
        `      - { key: su, count: ${opts.suCount} }`,
        `      - ${rackSpec}`,
        '    ports: { p: copper/{1-48} }',
        'topo:',
        '  - { name: server-t0, from: { group: server, key: "${su}", ports: nic }, to: { group: t0, key: "${su}", ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo8-4x4-shuffle-smf }',
        '  - { name: t0-t1, from: { group: t0, key: "${plane}", ports: up }, to: { group: t1, key: "${plane}", ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo8-4x4-shuffle-smf }',
        `  - { name: mgmt-server, from: { group: mgmt, key: ${rackKey}, ports: p }, to: { group: server, key: ${rackKey}, ports: bmc }, pattern: { type: mesh, per_pair: 1 }, cable: cat6a }`,
      ].join('\n');
    };

    const verifyCoLocatedComputeRacks = (
      res: ReturnType<typeof synthesizeDcLayoutFromTopo>,
      evalRes: ReturnType<typeof evaluatePhysicalTopoMapping>,
      expectedComputeRacks: number,
      chained: boolean,
    ) => {
      const computeAssigns = res.layout.assignments.filter((a) => a.designId === 'nvl72-800g-compute-rack');
      expect(computeAssigns).toHaveLength(expectedComputeRacks);

      const servers = evalRes.byGroup.get('server')!;
      const mgmts = evalRes.byGroup.get('mgmt')!;
      expect(servers).toHaveLength(expectedComputeRacks * 18);
      expect(mgmts).toHaveLength(expectedComputeRacks * 2);

      const srvByAssign = new Map<string, typeof servers>();
      for (const s of servers) {
        let arr = srvByAssign.get(s.device.assignmentId);
        if (!arr) {
          arr = [];
          srvByAssign.set(s.device.assignmentId, arr);
        }
        arr.push(s);
      }
      const mgmtByAssign = new Map<string, typeof mgmts>();
      for (const m of mgmts) {
        let arr = mgmtByAssign.get(m.device.assignmentId);
        if (!arr) {
          arr = [];
          mgmtByAssign.set(m.device.assignmentId, arr);
        }
        arr.push(m);
      }

      expect(srvByAssign.size).toBe(expectedComputeRacks);
      expect(mgmtByAssign.size).toBe(expectedComputeRacks);

      let rackOrd = 0;
      for (const a of computeAssigns) {
        const rackServers = srvByAssign.get(a.id);
        const rackMgmts = mgmtByAssign.get(a.id);
        expect(rackServers).toBeDefined();
        expect(rackMgmts).toBeDefined();
        expect(rackServers!).toHaveLength(18);
        expect(rackMgmts!).toHaveLength(2);
        expect(rackMgmts!.map((m) => m.device.u)).toEqual([48, 47]);

        const expectedSu = String(Math.floor(rackOrd / 14) + 1);
        const expectedRack = chained ? String((rackOrd % 14) + 1) : String(rackOrd + 1);
        for (const s of rackServers!) {
          expect(s.keys.su).toBe(expectedSu);
          expect(s.keys.rack).toBe(expectedRack);
          expect(s.device.labels.server_rack).toBe(expectedRack);
        }
        for (const m of rackMgmts!) {
          expect(m.keys.su).toBe(expectedSu);
          expect(m.keys.rack).toBe(expectedRack);
          expect(m.device.labels.mgmt_rack).toBe(expectedRack);
        }
        rackOrd += 1;
      }
    };

    // 1. 2-SU scaled replica (504 servers, 64 T0, 64 T1, 56 mgmt across 28 compute racks):
    //    verify full `expandVirtualLinks` link-by-link parity and YAML write-back round-trip on both flat & chained forms.
    for (const chained of [false, true]) {
      const yaml2Su = buildReproYaml({
        name: chained ? 'repro-2su-chained' : 'repro-2su-flat',
        suCount: 2,
        chained,
        t1Count: 64,
        dcHeader: 'dc: { id: dc1, tiles_per_row: 40, row_power_kw: 1800 }',
      });
      const topo2Su = parseVirtual(yaml2Su);
      expect(topo2Su.problems).toEqual([]);

      const res2Su = synthesizeDcLayoutFromTopo({
        topo: topo2Su,
        rackDesigns: railProject.rackDesigns,
        lib: railLib,
      });
      expect(res2Su.warnings).toEqual([]);
      expect(floorWarnings(res2Su.layout)).toEqual([]);
      expect(computeDcMetrics(railLib, designs, res2Su.layout).warnings).toEqual([]);

      const written2Su = setPhysicalTopoSections(yaml2Su, {
        deviceLabels: res2Su.deviceLabels,
        mapping: res2Su.mapping,
      });
      expect(parseVirtual(written2Su).problems).toEqual([]);

      const eval2Su = evaluatePhysicalTopoMapping(
        railLib,
        designs,
        res2Su.layout,
        topo2Su,
        res2Su.deviceLabels,
        res2Su.mapping,
      );
      expect(eval2Su.problems).toEqual([]);
      expect(eval2Su.byGroup.get('server')).toHaveLength(504);
      expect(eval2Su.byGroup.get('t0')).toHaveLength(64);
      expect(eval2Su.byGroup.get('t1')).toHaveLength(64);
      expect(eval2Su.byGroup.get('mgmt')).toHaveLength(56);
      verifyCoLocatedComputeRacks(res2Su, eval2Su, 28, chained);

      // Verify every expanded `mgmt-server` link (28 racks * 2 mgmt * 18 servers = 1,008 links) is strictly in-rack.
      const expanded2Su = expandVirtualLinks(topo2Su.groups, topo2Su.links);
      const mgmtLinkSpec = topo2Su.links.find((l) => l.name === 'mgmt-server')!;
      const mgmtPairs = expanded2Su.get(mgmtLinkSpec)!;
      expect(mgmtPairs).toHaveLength(1008);
      const srvAssignIds = eval2Su.byGroup.get('server')!.map((m) => m.device.assignmentId);
      const mgmtAssignIds = eval2Su.byGroup.get('mgmt')!.map((m) => m.device.assignmentId);
      for (const pair of mgmtPairs) {
        expect(mgmtAssignIds[pair.fromMemberIdx]).toBe(srvAssignIds[pair.toMemberIdx]);
      }
      expect(res2Su.cableStats.inRackCables).toBe(1008);
    }

    // 2. Full 512-SU reproduction topology (`129,024` server + `16,384` t0 + `8,192` t1 + `14,336` mgmt = `167,936` devices)
    //    on BOTH flat (`rack: 7168`, `key: "${rack}"`) and chained (`rack: 14, per: su`, `key: "${su}-${rack}"`) forms.
    type CpuSnap = { user: number; system: number };
    const threadCpu = (globalThis as { process?: { threadCpuUsage?: (prev?: CpuSnap) => CpuSnap } }).process
      ?.threadCpuUsage;
    const cpuNowMs = (fn: () => void): { cpuMs: number; wallMs: number } => {
      const c0 = typeof threadCpu === 'function' ? threadCpu() : undefined;
      const w0 = performance.now();
      fn();
      const wallMs = performance.now() - w0;
      const cDiff = c0 && typeof threadCpu === 'function' ? threadCpu(c0) : undefined;
      return { cpuMs: cDiff ? (cDiff.user + cDiff.system) / 1000 : wallMs, wallMs };
    };
    const refBuf = new Int32Array(524_288);
    for (let i = 0; i < refBuf.length; i++) refBuf[i] = (i * 2654435761) | 0;
    const measureRefCpuMs = (): number =>
      cpuNowMs(() => {
        let acc = 1;
        for (let i = 0; i < 1_000_000; i++) {
          acc = (Math.imul(acc, 1664525) + refBuf[(acc ^ (i * 17)) & 524_287] + 1013904223) | 0;
        }
        if (acc === 42) expect(acc).toBe(42);
      }).cpuMs;
    measureRefCpuMs();

    for (const chained of [false, true]) {
      const base512 = buildReproYaml({
        name: chained ? 'repro-512su-chained' : 'repro-512su-flat',
        suCount: 512,
        chained,
        t1Count: 8192,
        dcHeader: 'dc: { id: dc1, row_blocks: 6, rows_per_block: 94, tiles_per_row: 40, row_power_kw: 1800 }',
      });

      // Warm up V8 JIT on a fresh VirtualTopo before collecting 5 cold WeakMap-miss samples.
      synthesizeDcLayoutFromTopo({
        topo: parseVirtual(base512.replace('name: repro-512su', 'name: repro-512su-warmup')),
        rackDesigns: railProject.rackDesigns,
        lib: railLib,
      });

      const normSamplesMs: number[] = [];
      const wallSamplesMs: number[] = [];
      let topo512 = parseVirtual(base512);
      expect(topo512.problems).toEqual([]);
      let res512!: ReturnType<typeof synthesizeDcLayoutFromTopo>;

      for (let s = 0; s < 5; s++) {
        topo512 = parseVirtual(base512.replace('name: repro-512su', `name: repro-512su-sample-${s}`));
        const refBefore = measureRefCpuMs();
        const timed = cpuNowMs(() => {
          res512 = synthesizeDcLayoutFromTopo({
            topo: topo512,
            rackDesigns: railProject.rackDesigns,
            lib: railLib,
          });
        });
        const refAfter = measureRefCpuMs();
        const throttle = Math.max(1, ((refBefore + refAfter) * 0.5) / 8.0);
        normSamplesMs.push(timed.cpuMs / throttle);
        wallSamplesMs.push(timed.wallMs);
      }

      const sortedNorm = [...normSamplesMs].sort((a, b) => a - b);
      const sortedWall = [...wallSamplesMs].sort((a, b) => a - b);
      expect(sortedNorm[Math.floor(sortedNorm.length / 2)]).toBeLessThan(200);
      expect(sortedWall[Math.floor(sortedWall.length / 2)]).toBeLessThan(750);

      const written512 = setPhysicalTopoSections(base512, {
        deviceLabels: res512.deviceLabels,
        mapping: res512.mapping,
      });
      expect(parseVirtual(written512).problems).toEqual([]);

      expect(res512.warnings).toEqual([]);
      expect(res512.layout.colos[0]!.rows).toHaveLength(564);
      expect(floorWarnings(res512.layout)).toEqual([]);

      expect(
        res512.groupPlans.map((p) => ({
          group: p.group,
          designId: p.designId,
          sharedDesign: p.sharedDesign,
          coLocatedGroups: p.coLocatedGroups,
          slotsPerRack: p.slotsPerRack,
          rackCount: p.rackCount,
          spareSlots: p.spareSlots,
        })),
      ).toEqual([
        {
          group: 'server',
          designId: 'nvl72-800g-compute-rack',
          sharedDesign: true,
          coLocatedGroups: ['server', 'mgmt'],
          slotsPerRack: 18,
          rackCount: 7168,
          spareSlots: 0,
        },
        {
          group: 't0',
          designId: 't0-leaf-rack-8x64x800g',
          sharedDesign: false,
          coLocatedGroups: ['t0'],
          slotsPerRack: 8,
          rackCount: 2048,
          spareSlots: 0,
        },
        {
          group: 't1',
          designId: 't1-spine-rack-8x64x800g',
          sharedDesign: false,
          coLocatedGroups: ['t1'],
          slotsPerRack: 8,
          rackCount: 1024,
          spareSlots: 0,
        },
        {
          group: 'mgmt',
          designId: 'nvl72-800g-compute-rack',
          sharedDesign: true,
          coLocatedGroups: ['server', 'mgmt'],
          slotsPerRack: 2,
          rackCount: 7168,
          spareSlots: 0,
        },
      ]);

      // All 258,048 `mgmt-server` Cat6A cables (`7,168 * 2 * 18`) are co-located in-rack;
      // cross-rack cables equal `server-t0` (`258,048`) + `t0-t1` (`262,144`) = `520,192`.
      expect(res512.cableStats.inRackCables).toBe(258_048);
      expect(res512.cableStats.crossRackCables).toBe(520_192);

      // Sample rows across all 6 blocks (pod rows + central T1 core rows + partial T1 row) and also verify full DC metrics.
      const sampledRowIds = new Set<string>([
        'row-1',
        'row-94',
        'row-189',
        'row-256',
        'row-282',
        'row-283',
        'row-376',
        'row-471',
        'row-564',
      ]);
      const sampledLayout: DcLayout = {
        ...withColo(res512.layout, {
          rows: res512.layout.colos[0]!.rows.filter((r) => sampledRowIds.has(r.id)),
        }),
        assignments: res512.layout.assignments.filter((a) => sampledRowIds.has(a.rowId)),
      };
      expect(computeDcMetrics(railLib, designs, sampledLayout).warnings).toEqual([]);
      expect(computeDcMetrics(railLib, designs, res512.layout).warnings).toEqual([]);

      const eval512 = evaluatePhysicalTopoMapping(
        railLib,
        designs,
        res512.layout,
        topo512,
        res512.deviceLabels,
        res512.mapping,
      );
      expect(eval512.problems).toEqual([]);
      expect(eval512.byGroup.get('server')).toHaveLength(129_024);
      expect(eval512.byGroup.get('t0')).toHaveLength(16_384);
      expect(eval512.byGroup.get('t1')).toHaveLength(8_192);
      expect(eval512.byGroup.get('mgmt')).toHaveLength(14_336);
      verifyCoLocatedComputeRacks(res512, eval512, 7168, chained);
    }

    // 3. Partition-tree edge cases:
    //    - Reversed flat declaration order (`rack` before `su`) + reversed link direction (`server -> mgmt`) + rack-only `mgmt`;
    //    - Unpartitioned co-located `mgmt` (`partitions: []`) sharing podded compute racks;
    //    - Range-keyed uneven `sizes` flat split (`"1-3": 36, "4": 18` + `rack: 7`) + 3-level `per` chain (`region -> su -> plane`).
    const reversedFlatYaml = [
      'schema: dc-lab/topology@1',
      'name: reversed-flat-order',
      'dc: { id: dc1, tiles_per_row: 40, row_power_kw: 1800 }',
      'device_set_groups:',
      '  mgmt:',
      '    role: mgmt',
      '    count: 56',
      '    device_type: switch-48x1g-4x100g-mgmt-dc',
      '    partitions:',
      '      - { key: rack, count: 28 }',
      '    ports: { p: copper/{1-48} }',
      '  server:',
      '    role: server',
      '    count: 504',
      '    device_type: gpu-tray-1ru-lc-4x800g',
      '    partitions:',
      '      - { key: rack, count: 28 }',
      '      - { key: su, count: 2 }',
      '    ports:',
      '      nic: { ports: be{1-4}{a-h}, optic: osfp-800g-2xdr4 }',
      '      bmc: bmc/{1-2}',
      '  t0:',
      '    role: tor',
      '    count: 64',
      '    device_type: switch-64x800g-osfp',
      '    partitions:',
      '      - { key: su, count: 2 }',
      '      - { key: plane, count: 32, per: su }',
      '    ports:',
      '      down: { ports: osfp{1-32}{a-h}, optic: osfp-800g-2xdr4-ihs }',
      'topo:',
      '  - { name: server-t0, from: { group: server, key: "${su}", ports: nic }, to: { group: t0, key: "${su}", ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo8-4x4-shuffle-smf }',
      '  - { name: server-mgmt, from: { group: server, key: "${rack}", ports: bmc }, to: { group: mgmt, key: "${rack}", ports: p }, pattern: { type: mesh, per_pair: 1 }, cable: cat6a }',
    ].join('\n');

    const revTopo = parseVirtual(reversedFlatYaml);
    expect(revTopo.problems).toEqual([]);
    const revRes = synthesizeDcLayoutFromTopo({
      topo: revTopo,
      rackDesigns: railProject.rackDesigns,
      lib: railLib,
    });
    expect(revRes.warnings).toEqual([]);
    expect(revRes.layout.colos[0]!.rows).toHaveLength(2);
    expect(revRes.cableStats.inRackCables).toBe(1008);
    expect(floorWarnings(revRes.layout)).toEqual([]);
    expect(computeDcMetrics(railLib, designs, revRes.layout).warnings).toEqual([]);
    const revEval = evaluatePhysicalTopoMapping(
      railLib,
      designs,
      revRes.layout,
      revTopo,
      revRes.deviceLabels,
      revRes.mapping,
    );
    expect(revEval.problems).toEqual([]);
    expect(revEval.byGroup.get('mgmt')).toHaveLength(56);
    expect(revEval.byGroup.get('server')).toHaveLength(504);
    expect(revEval.byGroup.get('t0')).toHaveLength(64);

    // Unpartitioned co-located `mgmt` (`count: 56`, no partitions) in podded `nvl72-800g-compute-rack`.
    const unpartMgmtYaml = [
      'schema: dc-lab/topology@1',
      'name: unpartitioned-colocated-mgmt',
      'dc: { id: dc1, tiles_per_row: 40, row_power_kw: 1800 }',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 504',
      '    device_type: gpu-tray-1ru-lc-4x800g',
      '    partitions:',
      '      - { key: su, count: 2 }',
      '    ports:',
      '      nic: { ports: be{1-4}{a-h}, optic: osfp-800g-2xdr4 }',
      '      bmc: bmc/1',
      '  t0:',
      '    role: tor',
      '    count: 64',
      '    device_type: switch-64x800g-osfp',
      '    partitions:',
      '      - { key: su, count: 2 }',
      '      - { key: plane, count: 32, per: su }',
      '    ports:',
      '      down: { ports: osfp{1-32}{a-h}, optic: osfp-800g-2xdr4-ihs }',
      '  mgmt:',
      '    role: oob',
      '    count: 56',
      '    device_type: switch-48x1g-4x100g-mgmt-dc',
      '    ports: { p: copper/{1-9} }',
      'topo:',
      '  - { name: server-t0, from: { group: server, key: "${su}", ports: nic }, to: { group: t0, key: "${su}", ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo8-4x4-shuffle-smf }',
      '  - { name: server-mgmt, from: { group: server, ports: bmc }, to: { group: mgmt, ports: p }, pattern: { type: round-robin, per_pair: 1 }, cable: cat6a }',
    ].join('\n');
    const unpartTopo = parseVirtual(unpartMgmtYaml);
    expect(unpartTopo.problems).toEqual([]);
    const unpartRes = synthesizeDcLayoutFromTopo({
      topo: unpartTopo,
      rackDesigns: railProject.rackDesigns,
      lib: railLib,
    });
    expect(unpartRes.warnings).toEqual([]);
    expect(unpartRes.layout.colos[0]!.rows).toHaveLength(2);
    const unpartEval = evaluatePhysicalTopoMapping(
      railLib,
      designs,
      unpartRes.layout,
      unpartTopo,
      unpartRes.deviceLabels,
      unpartRes.mapping,
    );
    expect(unpartEval.problems).toEqual([]);
    expect(unpartEval.byGroup.get('mgmt')).toHaveLength(56);

    // Range-keyed uneven `sizes` flat split + 3-level `per` chain (`region -> su -> plane`).
    const rangeAnd3ChainYaml = [
      'schema: dc-lab/topology@1',
      'name: range-sizes-and-3chain',
      'dc: { id: dc1, tiles_per_row: 20, row_power_kw: 1800 }',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 126',
      '    device_type: gpu-tray-1ru-lc-4x800g',
      '    partitions:',
      '      - { key: su, sizes: { "1-3": 36, "4": 18 } }',
      '      - { key: rack, count: 7 }',
      '    ports:',
      '      nic: { ports: be{1-4}, optic: osfp-800g-2xdr4 }',
      '      bmc: bmc/{1-2}',
      '  t0:',
      '    role: tor',
      '    count: 16',
      '    device_type: switch-64x800g-osfp',
      '    partitions:',
      '      - { key: region, count: 2 }',
      '      - { key: su, count: 2, per: region }',
      '      - { key: plane, count: 4, per: su }',
      '    ports:',
      '      down: { ports: osfp{1-36}, optic: osfp-800g-2xdr4-ihs }',
      '  mgmt:',
      '    role: mgmt',
      '    count: 14',
      '    device_type: switch-48x1g-4x100g-mgmt-dc',
      '    partitions:',
      '      - { key: su, sizes: { "1-3": 4, "4": 2 } }',
      '      - { key: rack, count: 7 }',
      '    ports: { p: copper/{1-48} }',
      'topo:',
      '  - name: server-t0',
      '    from: { group: server, key: "${su}", ports: nic }',
      '    to:   { group: t0, key: "${region}-${su}", ports: down }',
      '    map:',
      '      - { from: "1", to: "1-1" }',
      '      - { from: "2", to: "1-2" }',
      '      - { from: "3", to: "2-1" }',
      '      - { from: "4", to: "2-2" }',
      '    pattern: { type: mesh, per_pair: 1 }',
      '    cable: mpo12-smf',
      '  - { name: mgmt-server, from: { group: mgmt, key: "${rack}", ports: p }, to: { group: server, key: "${rack}", ports: bmc }, pattern: { type: mesh, per_pair: 1 }, cable: cat6a }',
    ].join('\n');

    const r3Topo = parseVirtual(rangeAnd3ChainYaml);
    expect(r3Topo.problems).toEqual([]);
    const r3Res = synthesizeDcLayoutFromTopo({
      topo: r3Topo,
      rackDesigns: railProject.rackDesigns,
      lib: railLib,
    });
    expect(floorWarnings(r3Res.layout)).toEqual([]);
    expect(computeDcMetrics(railLib, designs, r3Res.layout).warnings).toEqual([]);
    expect(r3Res.cableStats.inRackCables).toBe(252);
    const r3Eval = evaluatePhysicalTopoMapping(
      railLib,
      designs,
      r3Res.layout,
      r3Topo,
      r3Res.deviceLabels,
      r3Res.mapping,
    );
    expect(r3Eval.problems).toEqual([]);
    expect(r3Eval.byGroup.get('server')).toHaveLength(126);
    expect(r3Eval.byGroup.get('t0')).toHaveLength(16);
    expect(r3Eval.byGroup.get('mgmt')).toHaveLength(14);
  }, 20_000);

  it('lays out the 512-SU reference topology onto the fixed 4 × 8 colo grid under 30,000 kW/colo in < 300 ms, beats both cross-colo baselines, and blocks on 4 × 6', async () => {
    const railProject = await loadExampleProject();
    const railLib = library(railProject);
    const designs: DesignLookup = (id) => railProject.rackDesigns.find((d) => d.id === id);

    // Helper computing exact cross-rack total length on a 4 × 8 512-SU rail layout (`mpo8-4x4-shuffle-smf`)
    // matching `estimateRackPairLengthM` for Baselines (a) and (b) verification:
    const computeExact4x8RailTotalM = (
      layout: DcLayout,
      serverCount: number,
      t1RackOrderByAssignId?: readonly string[],
    ): { totalM: number; maxM: number } => {
      const colo0 = layout.colos[0]!;
      const plan0 = computeFloorPlan(colo0);
      const rowRects = colo0.rows.map((r) => plan0.rects.get(r.id)!);
      const crossBandYById = new Map<string, number>();
      for (const b of plan0.bands) if (b.cross) crossBandYById.set(b.id, b.rect.y + b.rect.depthMm / 2);
      const horizTrayYs: number[] = [];
      for (const t of colo0.trays) {
        if (t.floating && t.y !== undefined) horizTrayYs.push(t.y + t.widthMm / 2);
        else if (t.overId && crossBandYById.has(t.overId)) horizTrayYs.push(crossBandYById.get(t.overId)!);
      }
      horizTrayYs.sort((a, b) => a - b);

      const hCompMm = railLib.racks.get('mgx-48ru')!.heightMm;
      const hSwMm = railLib.racks.get('network-48ru-600-sidepods')!.heightMm;
      const roundLen = (totalMm: number) => Math.ceil((totalMm / 1000 + 1 - 1e-9) * 2) * 0.5;
      const sameColoMm = (rA: number, yA: number, rB: number, yB: number) => {
        const dx = Math.abs(rowRects[rA]!.x - rowRects[rB]!.x);
        const sameBlk = Math.floor(rA / 20) === Math.floor(rB / 20);
        if (dx < 1e-6 || !sameBlk || horizTrayYs.length === 0) return 1200 + dx + Math.abs(yA - yB);
        let bestY = Infinity;
        for (const ty of horizTrayYs) {
          const d = Math.abs(yA - ty) + Math.abs(yB - ty);
          if (d < bestY) bestY = d;
        }
        return 1200 + dx + bestY;
      };

      const byRowId = new Map<string, RackAssignment[]>();
      for (const a of layout.assignments) {
        let l = byRowId.get(a.rowId);
        if (!l) {
          l = [];
          byRowId.set(a.rowId, l);
        }
        l.push(a);
      }
      for (const l of byRowId.values()) l.sort((a, b) => a.startTile - b.startTile);

      interface Loc { c: number; r: number; y: number; dcX: number; dcY: number }
      const compRacks: Loc[] = [];
      const t0Racks: Loc[] = [];
      const t1LocById = new Map<string, Loc>();
      const t1RowOrder: Loc[] = [];
      for (let c = 0; c < layout.colos.length; c++) {
        const colo = layout.colos[c]!;
        for (let r = 0; r < colo.rows.length; r++) {
          const rr = rowRects[r]!;
          const dcX = colo.x + rr.x + rr.widthMm / 2;
          for (const a of byRowId.get(colo.rows[r]!.id) ?? []) {
            const w = a.designId === 'nvl72-800g-compute-rack' ? 1 : 2;
            const y = rr.y + (a.startTile + w / 2) * 600;
            const loc = { c, r, y, dcX, dcY: colo.y + y };
            if (a.designId === 'nvl72-800g-compute-rack') compRacks.push(loc);
            else if (a.designId === 't0-leaf-rack-8x64x800g') t0Racks.push(loc);
            else if (a.designId === 't1-spine-rack-8x64x800g') {
              t1LocById.set(a.id, loc);
              t1RowOrder.push(loc);
            }
          }
        }
      }
      const t1Racks: Loc[] = t1RackOrderByAssignId
        ? t1RackOrderByAssignId.map((id) => t1LocById.get(id)!)
        : t1RowOrder;

      const compPerSu = compRacks.length / 512;
      const srvPerSu = serverCount / 512;
      let totalM = 0;
      let maxM = 0;
      for (let su = 0; su < 512; su++) {
        let rem = srvPerSu;
        for (let ci = 0; ci < compPerSu; ci++) {
          const nSrv = Math.min(rem, 18);
          rem -= nSrv;
          const cLoc = compRacks[su * compPerSu + ci]!;
          const w = nSrv * 0.5;
          for (let q = 0; q < 4; q++) {
            const tLoc = t0Racks[su * 4 + q]!;
            const len = roundLen(sameColoMm(cLoc.r, cLoc.y, tLoc.r, tLoc.y) + hCompMm + hSwMm);
            totalM += w * len;
            if (len > maxM) maxM = len;
          }
        }
      }
      for (let su = 0; su < 512; su++) {
        for (let q = 0; q < 4; q++) {
          const t0Loc = t0Racks[su * 4 + q]!;
          for (let pOff = 0; pOff < 8; pOff++) {
            const plane = q * 8 + pOff;
            for (let rk = 0; rk < 32; rk++) {
              const t1Loc = t1Racks[plane * 32 + rk]!;
              const distMm =
                t0Loc.c === t1Loc.c
                  ? sameColoMm(t0Loc.r, t0Loc.y, t1Loc.r, t1Loc.y) + hSwMm * 2
                  : Math.abs(t0Loc.dcX - t1Loc.dcX) + Math.abs(t0Loc.dcY - t1Loc.dcY) + hSwMm * 2;
              const len = roundLen(distMm);
              totalM += 0.5 * len;
              if (len > maxM) maxM = len;
            }
          }
        }
      }
      return { totalM, maxM };
    };

    const buildBaselinesOn4x8 = (baseRes: ReturnType<typeof synthesizeDcLayoutFromTopo>, u0Rows: number) => {
      const byRowId = new Map<string, RackAssignment[]>();
      for (const a of baseRes.layout.assignments) {
        let l = byRowId.get(a.rowId);
        if (!l) {
          l = [];
          byRowId.set(a.rowId, l);
        }
        l.push(a);
      }
      for (const l of byRowId.values()) l.sort((a, b) => a.startTile - b.startTile);
      const c0Rows = baseRes.layout.colos[0]!.rows;
      const suTplRows = Array.from({ length: u0Rows }, (_, r) =>
        byRowId.get(c0Rows[r]!.id)!.map((a) => ({ startTile: a.startTile, designId: a.designId })),
      );
      const sample20 = baseRes.layout.colos
        .flatMap((c) => c.rows)
        .map((r) => byRowId.get(r.id) ?? [])
        .find((l) => l.length === 20 && l[0]?.designId === 't1-spine-rack-8x64x800g')!
        .map((a) => ({ startTile: a.startTile, designId: a.designId }));
      const sample4 = baseRes.layout.colos
        .flatMap((c) => c.rows)
        .map((r) => byRowId.get(r.id) ?? [])
        .find((l) => l.length === 4 && l[0]?.designId === 't1-spine-rack-8x64x800g')!
        .map((a) => ({ startTile: a.startTile, designId: a.designId }));
      const t1RowTpls = [...Array.from({ length: 51 }, () => sample20), sample4];

      const u0W = baseRes.coloSummaries[0]!.typicalW / baseRes.coloSummaries[0]!.stampCount;
      const maxSu = Math.floor((30_000_000 + 1e-6) / u0W);
      const colo0 = baseRes.layout.colos[0]!;

      const materializeMiddle = (suCounts: number[], upperByColo: number[][]): DcLayout => {
        const assignments: RackAssignment[] = [];
        let seq = 1;
        for (let cIdx = 0; cIdx < 32; cIdx++) {
          const colo = baseRes.layout.colos[cIdx]!;
          const nSu = suCounts[cIdx]!;
          const ups = upperByColo[cIdx]!;
          let bestPrefix = 0;
          let bestDiff = Infinity;
          const targetHalf = Math.floor((nSu * u0Rows) / 2);
          for (let p = 0; p <= nSu; p++) {
            const d = Math.abs(p * u0Rows - targetHalf);
            if (d < bestDiff) {
              bestDiff = d;
              bestPrefix = p;
            }
          }
          const rowTpls: { startTile: number; designId: string; uChunk?: number }[][] = [];
          for (let u = 0; u < bestPrefix; u++) rowTpls.push(...suTplRows);
          for (const k of ups) {
            rowTpls.push(t1RowTpls[k]!.map((it) => ({ ...it, uChunk: k })));
          }
          for (let u = bestPrefix; u < nSu; u++) rowTpls.push(...suTplRows);
          for (let rIdx = 0; rIdx < rowTpls.length; rIdx++) {
            const row = colo.rows[rIdx]!;
            for (const it of rowTpls[rIdx]!) {
              assignments.push({
                id: `r-${seq++}`,
                rowId: row.id,
                startTile: it.startTile,
                designId: it.designId,
                label: `${colo.name}-${row.name}-${seq}`,
              });
            }
          }
        }
        return { ...baseRes.layout, assignments };
      };

      const orderedT1IdsFor = (suCounts: number[], upperByColo: number[][], layout: DcLayout): string[] => {
        const idsByChunk = new Array<string[]>(t1RowTpls.length);
        let aIdx = 0;
        for (let cIdx = 0; cIdx < 32; cIdx++) {
          const nSu = suCounts[cIdx]!;
          const ups = upperByColo[cIdx]!;
          let bestPrefix = 0;
          let bestDiff = Infinity;
          const targetHalf = Math.floor((nSu * u0Rows) / 2);
          for (let p = 0; p <= nSu; p++) {
            const d = Math.abs(p * u0Rows - targetHalf);
            if (d < bestDiff) {
              bestDiff = d;
              bestPrefix = p;
            }
          }
          for (let u = 0; u < bestPrefix; u++) {
            for (const r of suTplRows) aIdx += r.length;
          }
          for (const k of ups) {
            const len = t1RowTpls[k]!.length;
            idsByChunk[k] = layout.assignments.slice(aIdx, aIdx + len).map((a) => a.id);
            aIdx += len;
          }
          for (let u = bestPrefix; u < nSu; u++) {
            for (const r of suTplRows) aIdx += r.length;
          }
        }
        return idsByChunk.flat();
      };

      // Baseline (a): stamps filled row-major from C01, upper tiers at populated colos' center.
      const suA = new Array<number>(32).fill(0);
      {
        let rem = 512;
        for (let c = 0; c < 32 && rem > 0; c++) {
          suA[c] = Math.min(rem, maxSu);
          rem -= suA[c]!;
        }
      }
      const popColos = suA.map((n, c) => (n > 0 ? c : -1)).filter((c) => c >= 0);
      const popCx =
        (Math.min(...popColos.map((c) => baseRes.layout.colos[c]!.x)) +
          Math.max(...popColos.map((c) => baseRes.layout.colos[c]!.x)) +
          colo0.room.widthMm) /
        2;
      const popCy =
        (Math.min(...popColos.map((c) => baseRes.layout.colos[c]!.y)) +
          Math.max(...popColos.map((c) => baseRes.layout.colos[c]!.y)) +
          colo0.room.depthMm) /
        2;
      const orderA = Array.from({ length: 32 }, (_, c) => c).sort((a, b) => {
        const inPopA = suA[a]! > 0 ? 0 : 1;
        const inPopB = suA[b]! > 0 ? 0 : 1;
        if (inPopA !== inPopB) return inPopA - inPopB;
        const da =
          Math.abs(baseRes.layout.colos[a]!.x + colo0.room.widthMm / 2 - popCx) +
          Math.abs(baseRes.layout.colos[a]!.y + colo0.room.depthMm / 2 - popCy);
        const db =
          Math.abs(baseRes.layout.colos[b]!.x + colo0.room.widthMm / 2 - popCx) +
          Math.abs(baseRes.layout.colos[b]!.y + colo0.room.depthMm / 2 - popCy);
        return da - db || a - b;
      });
      const upA: number[][] = Array.from({ length: 32 }, () => []);
      {
        const rUsed = suA.map((n) => n * u0Rows);
        const wUsed = suA.map((n) => n * u0W);
        for (let k = 0; k < t1RowTpls.length; k++) {
          const w = t1RowTpls[k]!.length * 12_845;
          const c = orderA.find((ci) => rUsed[ci]! + 1 <= 40 && wUsed[ci]! + w <= 30_000_000 + 1e-6)!;
          rUsed[c]! += 1;
          wUsed[c]! += w;
          upA[c]!.push(k);
        }
      }

      // Baseline (b): previous `'center'` rule on `4 × 8`.
      const upB: number[][] = Array.from({ length: 32 }, () => []);
      const suB = new Array<number>(32).fill(0);
      {
        const xs = suA.flatMap((n, c) => Array(n).fill(baseRes.layout.colos[c]!.x + colo0.room.widthMm / 2)).sort((a, b) => a - b);
        const ys = suA.flatMap((n, c) => Array(n).fill(baseRes.layout.colos[c]!.y + colo0.room.depthMm / 2)).sort((a, b) => a - b);
        const medX = xs[Math.floor((xs.length - 1) / 2)]!;
        const medY = ys[Math.floor((ys.length - 1) / 2)]!;
        const orderB = Array.from({ length: 32 }, (_, c) => c).sort((a, b) => {
          const da =
            Math.abs(baseRes.layout.colos[a]!.x + colo0.room.widthMm / 2 - medX) +
            Math.abs(baseRes.layout.colos[a]!.y + colo0.room.depthMm / 2 - medY);
          const db =
            Math.abs(baseRes.layout.colos[b]!.x + colo0.room.widthMm / 2 - medX) +
            Math.abs(baseRes.layout.colos[b]!.y + colo0.room.depthMm / 2 - medY);
          if (Math.abs(da - db) > 1e-6) return da - db;
          const gca =
            Math.abs(baseRes.layout.colos[a]!.x + colo0.room.widthMm / 2 - popCx) +
            Math.abs(baseRes.layout.colos[a]!.y + colo0.room.depthMm / 2 - popCy);
          const gcb =
            Math.abs(baseRes.layout.colos[b]!.x + colo0.room.widthMm / 2 - popCx) +
            Math.abs(baseRes.layout.colos[b]!.y + colo0.room.depthMm / 2 - popCy);
          return gca - gcb || a - b;
        });
        const rRes = new Array<number>(32).fill(0);
        const wRes = new Array<number>(32).fill(0);
        const cap = new Array<number>(32).fill(maxSu);
        let sumCap = 32 * maxSu;
        for (let k = 0; k < t1RowTpls.length; k++) {
          const w = t1RowTpls[k]!.length * 12_845;
          for (const c of orderB) {
            if (rRes[c]! + 1 > 40 || wRes[c]! + w > 30_000_000 + 1e-6) continue;
            const nextCap = Math.min(
              Math.floor((40 - (rRes[c]! + 1)) / u0Rows),
              Math.floor((30_000_000 + 1e-6 - (wRes[c]! + w)) / u0W),
            );
            if (sumCap - cap[c]! + nextCap < 512) continue;
            sumCap = sumCap - cap[c]! + nextCap;
            cap[c] = nextCap;
            rRes[c]! += 1;
            wRes[c]! += w;
            upB[c]!.push(k);
            break;
          }
        }
        let rem = 512;
        for (let c = 0; c < 32 && rem > 0; c++) {
          suB[c] = Math.min(rem, cap[c]!);
          rem -= suB[c]!;
        }
      }

      const layoutA = materializeMiddle(suA, upA);
      const layoutB = materializeMiddle(suB, upB);
      return {
        layoutA,
        t1IdsA: orderedT1IdsFor(suA, upA, layoutA),
        layoutB,
        t1IdsB: orderedT1IdsFor(suB, upB, layoutB),
      };
    };

    // Part A: Exact `examples/rail-32plane-512su-8x100g/` (`131,072` servers, `524,288` cross-rack cables)
    // on `4 × 8` (`colo_power_kw: 30000, row_blocks: 2, rows_per_block: 20, tiles_per_row: 40, row_power_kw: 2750`).
    const exampleVt = parseVirtual(railProject.topologies[0]!.source);
    const dcSpec4x8 = {
      id: 'dc1',
      coloRows: 4,
      coloColumns: 8,
      coloPowerKw: 30_000,
      rowBlocks: 2,
      rowsPerBlock: 20,
      tilesPerRow: 40,
      rowPowerKw: 2750,
    };
    synthesizeDcLayoutFromTopo({
      topo: exampleVt,
      rackDesigns: railProject.rackDesigns,
      lib: railLib,
      dcSpec: dcSpec4x8,
    });
    const exTimed = measureMedianThreadCpuMs(
      () =>
        synthesizeDcLayoutFromTopo({
          topo: exampleVt,
          rackDesigns: railProject.rackDesigns,
          lib: railLib,
          dcSpec: dcSpec4x8,
        }),
      5,
    );
    const exRes = exTimed.result;
    expect(exTimed.medianCpuMs).toBeLessThan(300);
    expect(exRes.problems).toEqual([]);
    expect(exRes.warnings).toHaveLength(1);
    expect(exRes.warnings[0]).toContain('7168 unused spare devices');
    expect(exRes.layout.colos).toHaveLength(32);
    expect(exRes.cableStats.crossRackCables).toBe(524_288);
    expect(floorWarnings(exRes.layout)).toEqual([]);
    expect(computeDcMetrics(railLib, designs, exRes.layout).warnings).toEqual([]);

    const extractMappedT1RackIds = (
      vtArg: ReturnType<typeof parseVirtual>,
      synthArg: ReturnType<typeof synthesizeDcLayoutFromTopo>,
    ): string[] => {
      const ev = evaluatePhysicalTopoMapping(
        railLib,
        designs,
        synthArg.layout,
        vtArg,
        synthArg.deviceLabels,
        synthArg.mapping,
      );
      expect(ev.problems).toEqual([]);
      const t1Members = ev.byGroup.get('t1')!;
      const ids: string[] = [];
      for (let i = 0; i < t1Members.length; i += 8) {
        ids.push(t1Members[i]!.device.assignmentId);
      }
      return ids;
    };

    const exBaselines = buildBaselinesOn4x8(exRes, 2);
    const exExactNew = computeExact4x8RailTotalM(exRes.layout, 131_072, extractMappedT1RackIds(exampleVt, exRes));
    const exExactA = computeExact4x8RailTotalM(exBaselines.layoutA, 131_072, exBaselines.t1IdsA);
    const exExactB = computeExact4x8RailTotalM(exBaselines.layoutB, 131_072, exBaselines.t1IdsB);
    expect(exRes.cableStats.totalCrossRackLengthM).toBeCloseTo(exExactNew.totalM, 6);
    expect(exRes.cableStats.totalCrossRackLengthM).toBeLessThan(exExactA.totalM);
    expect(exRes.cableStats.totalCrossRackLengthM).toBeLessThan(exExactB.totalM);
    expect(exRes.cableStats.maxCrossRackLengthM).toBeLessThan(exExactA.maxM);
    expect(exRes.cableStats.maxCrossRackLengthM).toBeLessThan(exExactB.maxM);

    const exUnder = synthesizeDcLayoutFromTopo({
      topo: exampleVt,
      rackDesigns: railProject.rackDesigns,
      lib: railLib,
      dcSpec: { ...dcSpec4x8, coloRows: 4, coloColumns: 6 },
    });
    expect(exUnder.problems).toEqual(['needs 32 colos, the DC has 24 (4 × 6)']);
    expect(exUnder.layout.colos).toEqual([]);
    expect(exUnder.layout.assignments).toEqual([]);

    // Part B: 1-row-stamp `129,024`-server `31`-colo variant on `4 × 8` (31 populated colos + 1 empty corner colo room)
    // and `4 × 6` (`needs 31 colos, the DC has 24 (4 × 6)`).
    const refYaml = [
      'schema: dc-lab/topology@1',
      'name: rail-32plane-512su-8x100g',
      'dc:',
      '  id: dc1',
      '  colo_rows: 4',
      '  colo_columns: 8',
      '  colo_power_kw: 30000',
      '  row_blocks: 2',
      '  rows_per_block: 20',
      '  tiles_per_row: 40',
      '  row_power_kw: 2750',
      '',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 129024',
      '    device_type: gpu-tray-1ru-lc-4x800g',
      '    id_format: "{dc.id}-su{su:3}-srv{set.device.index:3}"',
      '    partitions:',
      '      - { key: su, count: 512 }',
      '    ports:',
      '      nic: { ports: "be{1-4}{a-h}", optic: osfp-800g-2xdr4 }',
      '  t0:',
      '    role: tor',
      '    count: 16384',
      '    device_type: switch-64x800g-osfp',
      '    id_format: "{dc.id}-su{su:3}-pl{plane:2}-t0"',
      '    partitions:',
      '      - { key: su, count: 512 }',
      '      - { key: plane, count: 32, per: su }',
      '    ports:',
      '      down: { ports: [ "osfp{1-31}{a-h}", "osfp32{a-d}" ], optic: osfp-800g-2xdr4-ihs }',
      '      up:   { ports: "osfp{33-64}{a-h}", optic: osfp-800g-2xdr4-ihs }',
      '  t1:',
      '    role: leaf',
      '    count: 8192',
      '    device_type: switch-64x800g-osfp',
      '    id_format: "{dc.id}-pl{plane:2}-t1-{set.device.index:3}"',
      '    partitions:',
      '      - { key: plane, count: 32 }',
      '    ports:',
      '      down: { ports: "osfp{1-64}{a-h}", optic: osfp-800g-2xdr4-ihs }',
      'topo:',
      '  - name: server-t0',
      '    from: { group: server, key: "${su}", ports: nic }',
      '    to:   { group: t0, key: "${su}", ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
      '    cable: mpo8-4x4-shuffle-smf',
      '  - name: t0-t1',
      '    from: { group: t0, key: "${plane}", ports: up }',
      '    to:   { group: t1, key: "${plane}", ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
      '    cable: mpo8-4x4-shuffle-smf',
    ].join('\n');

    const vt = parseVirtual(refYaml);
    expect(vt.problems).toEqual([]);

    const coldTimed = measureThreadCpuMs(() =>
      synthesizeDcLayoutFromTopo({
        topo: vt,
        rackDesigns: railProject.rackDesigns,
        lib: railLib,
      }),
    );
    const res = coldTimed.result;

    const warmTimed = measureMedianThreadCpuMs(
      () =>
        synthesizeDcLayoutFromTopo({
          topo: vt,
          rackDesigns: railProject.rackDesigns,
          lib: railLib,
        }),
      5,
    );
    const warmRes = warmTimed.result;
    expect(warmTimed.medianCpuMs).toBeLessThan(300);
    expect(coldTimed.cpuMs).toBeLessThan(1_000);
    expect(warmRes.cableStats).toEqual(res.cableStats);

    expect(res.problems).toEqual([]);
    expect(res.warnings).toEqual([]);
    expect(res.layout.colos).toHaveLength(32);
    expect(res.effectiveDcSpec).toEqual({
      id: 'dc1',
      coloRows: 4,
      coloColumns: 8,
      coloPowerKw: 30_000,
      rowBlocks: 2,
      rowsPerBlock: 20,
      tilesPerRow: 40,
      rowPowerKw: 2750,
    });

    const room0 = res.layout.colos[0]!.room;
    const pitchX = room0.widthMm + 3_000;
    const pitchY = room0.depthMm + 3_000;
    res.layout.colos.forEach((colo, idx) => {
      expect(colo.name).toBe(`C${String(idx + 1).padStart(2, '0')}`);
      expect(colo.room).toEqual(room0);
      expect(colo.rows).toHaveLength(40);
      expect(colo.rows.every((r) => r.tileCount === 40)).toBe(true);
      expect(colo.x).toBe((idx % 8) * pitchX);
      expect(colo.y).toBe(Math.floor(idx / 8) * pitchY);
      expect(colo.powerBudgetKw).toBe(30_000);
    });

    const emptyColos = res.coloSummaries.filter((s) => s.rackCount === 0);
    expect(emptyColos.length).toBeGreaterThanOrEqual(1);
    for (const emptySummary of emptyColos) {
      expect(emptySummary.stampCount).toBe(0);
      expect(emptySummary.emptyRows).toBe(40);
      expect(emptySummary.sparePowerKw).toBe(30_000);
    }

    const byRowId = new Map<string, RackAssignment[]>();
    for (const a of res.layout.assignments) {
      let arr = byRowId.get(a.rowId);
      if (!arr) {
        arr = [];
        byRowId.set(a.rowId, arr);
      }
      arr.push(a);
    }

    let totalStamps = 0;
    let suRowCount = 0;
    let canonicalSuSig: string | undefined;

    for (let cIdx = 0; cIdx < res.layout.colos.length; cIdx++) {
      const colo = res.layout.colos[cIdx]!;
      const summary = res.coloSummaries[cIdx]!;
      expect(summary.name).toBe(colo.name);
      expect(summary.typicalW).toBeLessThanOrEqual(30_000_000);
      expect(summary.rackPowerKw).toBeLessThanOrEqual(30_000);
      expect(summary.sparePowerKw).toBeGreaterThanOrEqual(0);
      expect(summary.populatedRows + summary.emptyRows).toBe(40);
      totalStamps += summary.stampCount;

      let seenEmpty = false;
      for (let rIdx = 0; rIdx < colo.rows.length; rIdx++) {
        const row = colo.rows[rIdx]!;
        const inRow = (byRowId.get(row.id) ?? []).slice().sort((a, b) => a.startTile - b.startTile);
        if (inRow.length === 0) {
          seenEmpty = true;
          continue;
        }
        expect(seenEmpty).toBe(false);
        for (const a of inRow) {
          expect(a.label.startsWith(`${colo.name}-${row.name}-`)).toBe(true);
        }
        if (inRow.some((a) => a.designId === 'nvl72-800g-compute-rack')) {
          suRowCount += 1;
          const sig = JSON.stringify(inRow.map((a) => [a.startTile, a.designId]));
          if (canonicalSuSig === undefined) canonicalSuSig = sig;
          else expect(sig).toBe(canonicalSuSig);
        }
      }
    }
    expect(totalStamps).toBe(512);
    expect(suRowCount).toBe(512);

    const baselines31 = buildBaselinesOn4x8(res, 1);
    const exactNew31 = computeExact4x8RailTotalM(res.layout, 129_024, extractMappedT1RackIds(vt, res));
    const exactA31 = computeExact4x8RailTotalM(baselines31.layoutA, 129_024, baselines31.t1IdsA);
    const exactB31 = computeExact4x8RailTotalM(baselines31.layoutB, 129_024, baselines31.t1IdsB);
    expect(res.cableStats.crossRackCables).toBe(520_192);
    expect(res.cableStats.totalCrossRackLengthM).toBeCloseTo(exactNew31.totalM, 6);
    expect(res.cableStats.totalCrossRackLengthM).toBeLessThan(exactA31.totalM);
    expect(res.cableStats.totalCrossRackLengthM).toBeLessThan(exactB31.totalM);
    expect(res.cableStats.maxCrossRackLengthM).toBeLessThan(exactA31.maxM);
    expect(res.cableStats.maxCrossRackLengthM).toBeLessThan(exactB31.maxM);

    const coloPlans = computeColoFloorPlans(res.layout);
    const firstRack = res.layout.assignments[0]!;
    const crossColoRack = res.layout.assignments.at(-1)!;
    expect(estimateRackPairLengthM(railLib, designs, res.layout, firstRack.id, crossColoRack.id, coloPlans)).toBeGreaterThan(300);

    const evalRes = evaluatePhysicalTopoMapping(
      railLib,
      designs,
      res.layout,
      vt,
      res.deviceLabels,
      res.mapping,
    );
    expect(evalRes.problems).toEqual([]);
    expect(evalRes.byGroup.get('server')).toHaveLength(129_024);
    expect(evalRes.byGroup.get('t0')).toHaveLength(16_384);
    expect(evalRes.byGroup.get('t1')).toHaveLength(8_192);

    expect(floorWarnings(res.layout)).toEqual([]);
    const fullMetrics = computeDcMetrics(railLib, designs, res.layout);
    expect(fullMetrics.warnings).toEqual([]);
    expect(fullMetrics.colos).toHaveLength(32);

    const underSizedRes = synthesizeDcLayoutFromTopo({
      topo: vt,
      rackDesigns: railProject.rackDesigns,
      lib: railLib,
      dcSpec: {
        id: 'dc1',
        coloRows: 4,
        coloColumns: 6,
        coloPowerKw: 30_000,
        rowBlocks: 2,
        rowsPerBlock: 20,
        tilesPerRow: 40,
        rowPowerKw: 2750,
      },
    });
    expect(underSizedRes.problems).toEqual(['needs 31 colos, the DC has 24 (4 × 6)']);
    expect(underSizedRes.layout.colos).toEqual([]);
    expect(underSizedRes.layout.assignments).toEqual([]);
  }, 25_000);

  it('respects configured excess colos as empty rooms, optimizes multi-tier t1 -> t2 colos, and preserves single-colo positions when grid is unset', () => {
    const srvRack = makeServerRackDesign('srv-mc', 'Compute Rack', 16);
    const torRack = makeSwitchRackDesign('tor-mc', 'Leaf Rack', 'TOR', 4);
    const rackDesigns = [srvRack, torRack];
    const designs: DesignLookup = (id) => rackDesigns.find((d) => d.id === id);

    const baseYaml = [
      'schema: dc-lab/topology@1',
      'name: compat-check',
      'dc:',
      '  id: dc1',
      '  row_blocks: 1',
      '  rows_per_block: 4',
      '  tiles_per_row: 8',
      '  row_power_kw: 500',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 64',
      '    device_type: srv-2u',
      '    rack_design: srv-mc',
      '    partitions:',
      '      - { key: su, count: 2 }',
      '    ports:',
      '      nic: p{1-4}',
      '  t0:',
      '    role: tor',
      '    count: 8',
      '    device_type: sw-osfp-64',
      '    rack_design: tor-mc',
      '    partitions:',
      '      - { key: su, count: 2 }',
      '    ports:',
      '      down: osfp{1-32}',
      'topo:',
      '  - name: server-t0',
      '    from: { group: server, key: "${su}", ports: nic }',
      '    to:   { group: t0,     key: "${su}", ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
    ].join('\n');

    const baseTopo = parseVirtual(baseYaml);
    expect(baseTopo.problems).toEqual([]);
    const singleRes = synthesizeDcLayoutFromTopo({ topo: baseTopo, rackDesigns, lib });
    expect(singleRes.problems).toEqual([]);
    expect(singleRes.layout.colos).toHaveLength(1);
    expect(singleRes.layout.colos[0]!.name).toBe('C01');
    expect(singleRes.effectiveDcSpec.coloRows).toBeUndefined();
    expect(singleRes.effectiveDcSpec.coloColumns).toBeUndefined();
    expect(singleRes.effectiveDcSpec.coloPowerKw).toBeUndefined();
    expect(singleRes.coloSummaries).toHaveLength(1);
    expect(singleRes.coloSummaries[0]!.stampCount).toBe(2);
    expect(singleRes.coloSummaries[0]!.emptyRows).toBe(2);

    const oneSuW = singleRes.coloSummaries[0]!.typicalW / 2;
    const budgetKw = Math.ceil((oneSuW * 1.2) / 1000);
    const fourColoRes = synthesizeDcLayoutFromTopo({
      topo: baseTopo,
      rackDesigns,
      lib,
      dcSpec: {
        id: 'dc1',
        coloRows: 2,
        coloColumns: 2,
        coloPowerKw: budgetKw,
        rowBlocks: 1,
        rowsPerBlock: 4,
        tilesPerRow: 8,
        rowPowerKw: 500,
      },
    });
    expect(fourColoRes.problems).toEqual([]);
    expect(fourColoRes.warnings).toEqual([]);
    expect(fourColoRes.layout.colos.map((c) => c.name)).toEqual(['C01', 'C02', 'C03', 'C04']);
    expect(fourColoRes.layout.colos[2]!.rows).toHaveLength(4);
    expect(fourColoRes.layout.colos[3]!.rows).toHaveLength(4);
    expect(fourColoRes.coloSummaries.map((s) => s.stampCount)).toEqual([1, 1, 0, 0]);
    expect(fourColoRes.coloSummaries.map((s) => s.emptyRows)).toEqual([3, 3, 4, 4]);
    expect(fourColoRes.coloSummaries[2]!.sparePowerKw).toBe(budgetKw);
    expect(floorWarnings(fourColoRes.layout)).toEqual([]);
    expect(computeDcMetrics(lib, designs, fourColoRes.layout).warnings).toEqual([]);
    expect(
      evaluatePhysicalTopoMapping(
        lib,
        designs,
        fourColoRes.layout,
        baseTopo,
        fourColoRes.deviceLabels,
        fourColoRes.mapping,
      ).problems,
    ).toEqual([]);

    // Multi-tier (`server -> t0 -> t1 -> t2`) on a `1 × 3` grid (`C01`, `C02`, `C03`) with 2 rows/colo (`1` SU + at most `1` upper row per colo)
    // places `t1` in `C01`/`C03` (or `C02`) and places `t2` in the central colo `C02`.
    const t1SwRack = makeSwitchRackDesign('t1-mc', 'Aggr Rack', 'AGG', 4);
    const t2SwRack = makeSwitchRackDesign('t2-mc', 'Core Rack', 'COR', 4);
    const multiTierDesigns = [srvRack, torRack, t1SwRack, t2SwRack];
    const multiTierLookup: DesignLookup = (id) => multiTierDesigns.find((d) => d.id === id);
    const threeTierGridTopo = parseVirtual(
      [
        'schema: dc-lab/topology@1',
        'name: three-tier-grid',
        'dc:',
        '  colo_rows: 1',
        '  colo_columns: 3',
        '  row_blocks: 1',
        '  rows_per_block: 2',
        '  tiles_per_row: 8',
        '  row_power_kw: 500',
        'device_set_groups:',
        '  server: { role: server, count: 96, device_type: srv-2u, rack_design: srv-mc, partitions: [{ key: su, count: 3 }], ports: { nic: p{1-4} } }',
        '  t0: { role: tor, count: 12, device_type: sw-osfp-64, rack_design: tor-mc, partitions: [{ key: su, count: 3 }], ports: { down: osfp{1-32}, up: osfp{33-40} } }',
        '  t1: { role: leaf, count: 8, device_type: sw-osfp-64, rack_design: t1-mc, partitions: [{ key: zone, count: 2 }], ports: { down: osfp{1-24}, up: osfp{25-32} } }',
        '  t2: { role: core, count: 4, device_type: sw-osfp-64, rack_design: t2-mc, ports: { down: osfp{1-16} } }',
        'topo:',
        '  - { name: srv-t0, from: { group: server, key: "${su}", ports: nic }, to: { group: t0, key: "${su}", ports: down }, pattern: { type: mesh, per_pair: 1 } }',
        '  - { name: t0-t1, from: { group: t0, ports: up }, to: { group: t1, ports: down }, pattern: { type: round-robin, per_pair: 1 } }',
        '  - { name: t1-t2, from: { group: t1, ports: up }, to: { group: t2, ports: down }, pattern: { type: mesh, per_pair: 1 } }',
      ].join('\n'),
    );
    const threeTierGridRes = synthesizeDcLayoutFromTopo({
      topo: threeTierGridTopo,
      rackDesigns: multiTierDesigns,
      lib,
      dcSpec: {
        coloRows: 1,
        coloColumns: 3,
        rowBlocks: 1,
        rowsPerBlock: 2,
        tilesPerRow: 8,
        rowPowerKw: 500,
      },
    });
    expect(threeTierGridRes.problems).toEqual([]);
    expect(threeTierGridRes.layout.colos.map((c) => c.name)).toEqual(['C01', 'C02', 'C03']);
    expect(threeTierGridRes.coloSummaries.reduce((acc, s) => acc + s.stampCount, 0)).toBe(3);
    const t2Assign = threeTierGridRes.layout.assignments.find((a) => a.designId === 't2-mc')!;
    expect(['C01', 'C02', 'C03'].some((c) => t2Assign.label.startsWith(`${c}-`))).toBe(true);
    // Verify `t1` and `t2` co-locate or sit adjacent (never at opposite ends C01 vs C03):
    const t1Assigns = threeTierGridRes.layout.assignments.filter((a) => a.designId === 't1-mc');
    const t2ColoNum = Number(t2Assign.label.slice(1, 3));
    for (const a of t1Assigns) {
      expect(Math.abs(Number(a.label.slice(1, 3)) - t2ColoNum)).toBeLessThanOrEqual(1);
    }
    expect(
      evaluatePhysicalTopoMapping(
        lib,
        multiTierLookup,
        threeTierGridRes.layout,
        threeTierGridTopo,
        threeTierGridRes.deviceLabels,
        threeTierGridRes.mapping,
      ).problems,
    ).toEqual([]);
  });

  it('maps unmatched switch groups to unclaimed compatible rack designs instead of co-locating into claimed ToR racks and preserves pod colo stamps', () => {
    const acmeServerRack: RackDesign = {
      ...newDesign('acme-server-rack', 'Acme Server Rack', 'mgx-48ru', 'SRV'),
      placements: makePlacements('gpu-lc-1u', [1, 2, 3, 4, 5, 6, 7, 8], 'gpu'),
    };
    const acmeTorRack = makeSwitchRackDesign('acme-tor-rack', 'Acme ToR Rack', 'TOR', 4, 'network-42ru-600');
    const acmeSpineRack = makeSwitchRackDesign('acme-spine-rack', 'Acme Spine Rack', 'SPN', 2, 'network-42ru-600');
    const rackDesigns = [acmeServerRack, acmeTorRack, acmeSpineRack];
    const lookup: DesignLookup = (id) => rackDesigns.find((d) => d.id === id);

    const closYaml = [
      'schema: dc-lab/topology@1',
      'name: acme-clos',
      'dc:',
      '  colo_rows: 1',
      '  colo_columns: 2',
      '  colo_power_kw: 120',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 32',
      '    device_type: gpu-lc-1u',
      '    partitions:',
      '      - { key: su, count: 4 }',
      '    ports:',
      '      nic: be{1-4}',
      '  t0:',
      '    role: tor',
      '    count: 16',
      '    device_type: sw-osfp-64',
      '    partitions:',
      '      - { key: su, count: 4 }',
      '    ports:',
      '      down: osfp{1-8}',
      '      up: { ports: "osfp{9-12}", optic: osfp-800g-dr8-ihs }',
      '  t1:',
      '    role: leaf',
      '    count: 4',
      '    device_type: sw-osfp-64',
      '    ports:',
      '      down: { ports: "osfp{1-16}", optic: osfp-800g-dr8-ihs }',
      'topo:',
      '  - name: server-t0',
      '    from: { group: server, key: "${su}", ports: nic }',
      '    to:   { group: t0,     key: "${su}", ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
      '    cable: dac-800g',
      '  - name: t0-t1',
      '    from: { group: t0, ports: up }',
      '    to:   { group: t1, ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
      '    cable: mpo16-smf',
    ].join('\n');

    const topo = parseVirtual(closYaml);
    expect(topo.problems).toEqual([]);

    const res = synthesizeDcLayoutFromTopo({
      topo,
      rackDesigns,
      lib,
    });
    expect(res.warnings).toEqual([]);
    expect(floorWarnings(res.layout)).toEqual([]);

    expect(
      res.groupPlans.map((p) => ({
        group: p.group,
        designId: p.designId,
        sharedDesign: p.sharedDesign,
        coLocatedGroups: p.coLocatedGroups,
        slotsPerRack: p.slotsPerRack,
        rackCount: p.rackCount,
        spareSlots: p.spareSlots,
      })),
    ).toEqual([
      {
        group: 'server',
        designId: 'acme-server-rack',
        sharedDesign: false,
        coLocatedGroups: ['server'],
        slotsPerRack: 8,
        rackCount: 4,
        spareSlots: 0,
      },
      {
        group: 't0',
        designId: 'acme-tor-rack',
        sharedDesign: false,
        coLocatedGroups: ['t0'],
        slotsPerRack: 4,
        rackCount: 4,
        spareSlots: 0,
      },
      {
        group: 't1',
        designId: 'acme-spine-rack',
        sharedDesign: false,
        coLocatedGroups: ['t1'],
        slotsPerRack: 2,
        rackCount: 2,
        spareSlots: 0,
      },
    ]);

    // Both pod batches pack 2 stamps (2 SRV + 2 TOR = 112 kW), and the 2 SPN racks (6.4 kW) also fit inside C01 (118.4 <= 120 kW),
    // requiring only 2 colos instead of 3!
    expect(
      res.coloSummaries.map((c) => ({
        name: c.name,
        stampCount: c.stampCount,
        rackCount: c.rackCount,
        rackPowerKw: c.rackPowerKw,
        powerBudgetKw: c.powerBudgetKw,
        sparePowerKw: c.sparePowerKw,
      })),
    ).toEqual([
      { name: 'C01', stampCount: 2, rackCount: 6, rackPowerKw: 118.4, powerBudgetKw: 120, sparePowerKw: 1.6 },
      { name: 'C02', stampCount: 2, rackCount: 4, rackPowerKw: 112, powerBudgetKw: 120, sparePowerKw: 8 },
    ]);

    const evalRes = evaluatePhysicalTopoMapping(lib, lookup, res.layout, topo, res.deviceLabels, res.mapping);
    expect(evalRes.problems).toEqual([]);
    expect(evalRes.byGroup.get('server')).toHaveLength(32);
    expect(evalRes.byGroup.get('t0')).toHaveLength(16);
    expect(evalRes.byGroup.get('t1')).toHaveLength(4);

    // Every server -> t0 link stays strictly intra-colo inside C02 or C03.
    const coloByRowId = new Map<string, string>();
    for (const c of res.layout.colos) {
      for (const r of c.rows) coloByRowId.set(r.id, c.id);
    }
    const coloByAssignId = new Map(res.layout.assignments.map((a) => [a.id, coloByRowId.get(a.rowId)!]));
    const expanded = expandVirtualLinks(topo.groups, topo.links);
    const srvT0Link = topo.links.find((l) => l.name === 'server-t0')!;
    const srvMembers = evalRes.byGroup.get('server')!;
    const t0Members = evalRes.byGroup.get('t0')!;
    for (const pair of expanded.get(srvT0Link)!) {
      const srvColo = coloByAssignId.get(srvMembers[pair.fromMemberIdx]!.device.assignmentId);
      const t0Colo = coloByAssignId.get(t0Members[pair.toMemberIdx]!.device.assignmentId);
      expect(srvColo).toBeDefined();
      expect(srvColo).toBe(t0Colo);
    }

    // Explicit `rack_design` (or `groupRackDesignOverrides`) on `t0` — even when `t1` is declared BEFORE `t0` and rackDesigns are reversed —
    // still maps `t1` to unclaimed `acme-spine-rack`.
    const reversedYamlPinned = [
      'schema: dc-lab/topology@1',
      'name: acme-clos-reversed',
      'dc:',
      '  colo_rows: 1',
      '  colo_columns: 2',
      '  colo_power_kw: 120',
      'device_set_groups:',
      '  t1:',
      '    role: leaf',
      '    count: 4',
      '    device_type: sw-osfp-64',
      '    ports:',
      '      down: { ports: "osfp{1-16}", optic: osfp-800g-dr8-ihs }',
      '  t0:',
      '    role: tor',
      '    count: 16',
      '    device_type: sw-osfp-64',
      '    rack_design: acme-tor-rack',
      '    partitions:',
      '      - { key: su, count: 4 }',
      '    ports:',
      '      down: osfp{1-8}',
      '      up: { ports: "osfp{9-12}", optic: osfp-800g-dr8-ihs }',
      '  server:',
      '    role: server',
      '    count: 32',
      '    device_type: gpu-lc-1u',
      '    partitions:',
      '      - { key: su, count: 4 }',
      '    ports:',
      '      nic: be{1-4}',
      'topo:',
      '  - name: server-t0',
      '    from: { group: server, key: "${su}", ports: nic }',
      '    to:   { group: t0,     key: "${su}", ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
      '  - name: t0-t1',
      '    from: { group: t0, ports: up }',
      '    to:   { group: t1, ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
    ].join('\n');

    const reversedPinnedTopo = parseVirtual(reversedYamlPinned);
    expect(reversedPinnedTopo.problems).toEqual([]);
    const reversedPinnedRes = synthesizeDcLayoutFromTopo({
      topo: reversedPinnedTopo,
      rackDesigns: [...rackDesigns].reverse(),
      lib,
    });
    expect(
      Object.fromEntries(reversedPinnedRes.groupPlans.map((p) => [p.group, [p.designId, p.sharedDesign, p.rackCount]])),
    ).toEqual({
      server: ['acme-server-rack', false, 4],
      t0: ['acme-tor-rack', false, 4],
      t1: ['acme-spine-rack', false, 2],
    });

    const reversedUnpinnedTopo = parseVirtual(reversedYamlPinned.replace('    rack_design: acme-tor-rack\n', ''));
    const reversedUnpinnedRes = synthesizeDcLayoutFromTopo({
      topo: reversedUnpinnedTopo,
      rackDesigns: [...rackDesigns].reverse(),
      lib,
    });
    expect(
      Object.fromEntries(reversedUnpinnedRes.groupPlans.map((p) => [p.group, [p.designId, p.sharedDesign, p.rackCount]])),
    ).toEqual({
      server: ['acme-server-rack', false, 4],
      t0: ['acme-tor-rack', false, 4],
      t1: ['acme-spine-rack', false, 2],
    });

    const overridePinnedRes = synthesizeDcLayoutFromTopo({
      topo,
      rackDesigns,
      lib,
      groupRackDesignOverrides: { t0: 'acme-tor-rack' },
    });
    expect(
      Object.fromEntries(overridePinnedRes.groupPlans.map((p) => [p.group, [p.designId, p.sharedDesign, p.rackCount]])),
    ).toEqual({
      server: ['acme-server-rack', false, 4],
      t0: ['acme-tor-rack', false, 4],
      t1: ['acme-spine-rack', false, 2],
    });
  });

  it('optimally matches multi-group deviceType buckets across specificity, converged pod racks, overflow co-location, and brute-force assignment oracle', () => {
    // 1. Specificity / regret: `t0` (`role: switch`) matches both `Core Switch Rack` and `Leaf Switch Rack` on `'switch'`,
    //    while `t1` (`role: core`) specifically matches `Core Switch Rack` (even when `Core Switch Rack` is first in `rackDesigns`).
    const coreSwRack = makeSwitchRackDesign('core-sw', 'Core Switch Rack', 'CSW', 2, 'network-42ru-600');
    const leafSwRack = makeSwitchRackDesign('leaf-sw', 'Leaf Switch Rack', 'LSW', 4, 'network-42ru-600');
    const specTopo = parseVirtual(
      [
        'schema: dc-lab/topology@1',
        'name: role-specificity',
        'device_set_groups:',
        '  t0: { role: switch, count: 8, device_type: sw-osfp-64, ports: { up: osfp{1-2} } }',
        '  t1: { role: core, count: 2, device_type: sw-osfp-64, ports: { down: osfp{1-8} } }',
        'topo:',
        '  - { name: t0-t1, from: { group: t0, ports: up }, to: { group: t1, ports: down }, pattern: { type: mesh, per_pair: 1 } }',
      ].join('\n'),
    );
    const specRes = synthesizeDcLayoutFromTopo({
      topo: specTopo,
      rackDesigns: [coreSwRack, leafSwRack],
      lib,
    });
    expect(Object.fromEntries(specRes.groupPlans.map((p) => [p.group, [p.designId, p.sharedDesign]]))).toEqual({
      t0: ['leaf-sw', false],
      t1: ['core-sw', false],
    });

    // 2. Converged pod rack (`server + switch`) + dedicated upper rack (`switch`) with neutral rack names:
    //    `server` claims `pod-rack`, `t0` (directly linked to `server`) claims the switch slots in `pod-rack`, and `t1` takes `upper-rack`.
    const convergedPod: RackDesign = {
      ...newDesign('pod-rack', 'Converged Rack', 'server-48ru-800', 'CNV'),
      placements: [
        ...makePlacements('srv-2u', Array.from({ length: 8 }, (_, i) => 1 + i * 2), 'srv'),
        ...makePlacements('sw-osfp-64', [41, 45], 'sw'),
      ],
    };
    const upperRack = makeSwitchRackDesign('upper-rack', 'Fabric Rack', 'FAB', 2, 'network-42ru-600');
    const convTopo = parseVirtual(
      [
        'schema: dc-lab/topology@1',
        'name: converged-pod',
        'device_set_groups:',
        '  t0: { role: tor, count: 4, device_type: sw-osfp-64, ports: { down: osfp{1-8}, up: osfp{9-10} } }',
        '  t1: { role: leaf, count: 2, device_type: sw-osfp-64, ports: { down: osfp{1-4} } }',
        '  server: { role: server, count: 16, device_type: srv-2u, ports: { nic: p{1-2} } }',
        'topo:',
        '  - { name: srv-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: round-robin, per_pair: 1 } }',
        '  - { name: t0-t1, from: { group: t0, ports: up }, to: { group: t1, ports: down }, pattern: { type: mesh, per_pair: 1 } }',
      ].join('\n'),
    );
    const convRes = synthesizeDcLayoutFromTopo({
      topo: convTopo,
      rackDesigns: [upperRack, convergedPod],
      lib,
    });
    expect(Object.fromEntries(convRes.groupPlans.map((p) => [p.group, [p.designId, p.sharedDesign]]))).toEqual({
      t0: ['pod-rack', true],
      t1: ['upper-rack', false],
      server: ['pod-rack', true],
    });

    // 3. Overflow co-location (`3` switch groups across `2` switch rack designs):
    //    `t0` (`tor`) and `t2` (`spine`) claim the 2 unclaimed designs first; `t1` (`leaf`) co-locates onto the larger 8-slot rack.
    const torRack4 = makeSwitchRackDesign('tor-4', 'Acme ToR Rack', 'TOR', 4, 'network-42ru-600');
    const spineRack8 = makeSwitchRackDesign('spn-8', 'Acme Spine Rack', 'SPN', 8, 'network-48ru-600');
    const threeTierTopo = parseVirtual(
      [
        'schema: dc-lab/topology@1',
        'name: three-tier-two-racks',
        'device_set_groups:',
        '  t0: { role: tor, count: 8, device_type: sw-osfp-64, ports: { up: osfp{1-4} } }',
        '  t1: { role: leaf, count: 4, device_type: sw-osfp-64, ports: { down: osfp{1-8}, up: osfp{9-12} } }',
        '  t2: { role: spine, count: 4, device_type: sw-osfp-64, ports: { down: osfp{1-4} } }',
        'topo:',
        '  - { name: t0-t1, from: { group: t0, ports: up }, to: { group: t1, ports: down }, pattern: { type: mesh, per_pair: 1 } }',
        '  - { name: t1-t2, from: { group: t1, ports: up }, to: { group: t2, ports: down }, pattern: { type: mesh, per_pair: 1 } }',
      ].join('\n'),
    );
    const threeTierRes = synthesizeDcLayoutFromTopo({
      topo: threeTierTopo,
      rackDesigns: [torRack4, spineRack8],
      lib,
    });
    expect(Object.fromEntries(threeTierRes.groupPlans.map((p) => [p.group, [p.designId, p.sharedDesign]]))).toEqual({
      t0: ['tor-4', false],
      t1: ['spn-8', true],
      t2: ['spn-8', true],
    });

    // 4. Brute-force permutation oracle for `solveMaxWeightAssignment` across rectangular & square negative/positive matrices.
    const bruteMaxAssignmentSum = (w: readonly (readonly number[])[]): number => {
      const k = w.length;
      const u = w[0]?.length ?? 0;
      const target = Math.min(k, u);
      let best = -Infinity;
      const usedCols = new Uint8Array(u);
      const dfs = (row: number, matched: number, sum: number): void => {
        if (k - row < target - matched) return;
        if (matched === target) {
          if (sum > best) best = sum;
          return;
        }
        if (row === k) return;
        if (k - row > target - matched) {
          dfs(row + 1, matched, sum);
        }
        for (let c = 0; c < u; c++) {
          if (usedCols[c]) continue;
          usedCols[c] = 1;
          dfs(row + 1, matched + 1, sum + w[row]![c]!);
          usedCols[c] = 0;
        }
      };
      dfs(0, 0, 0);
      return best;
    };

    let seed = 0x12345678;
    const nextRand = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
      return (seed >> 16) % 500;
    };
    for (let k = 1; k <= 5; k++) {
      for (let u = 1; u <= 5; u++) {
        for (let trial = 0; trial < 12; trial++) {
          const w = Array.from({ length: k }, () => Array.from({ length: u }, () => nextRand()));
          const cols = solveMaxWeightAssignment(w);
          expect(cols).toHaveLength(k);
          const chosenCols = cols.filter((c) => c >= 0);
          expect(chosenCols).toHaveLength(Math.min(k, u));
          expect(new Set(chosenCols).size).toBe(Math.min(k, u));
          const achieved = cols.reduce((acc, c, r) => (c >= 0 ? acc + w[r]![c]! : acc), 0);
          expect(achieved).toBe(bruteMaxAssignmentSum(w));
        }
      }
    }
  });

  it('pairs linked companion groups per tier/pod cohort when multiple tiers share a multi-device rack design', () => {
    const acmeSwitchRack: RackDesign = {
      ...newDesign('acme-switch-rack', 'Acme Switch Rack', 'network-42ru-600', 'ASR'),
      placements: [
        ...makePlacements('sw-qsfpdd-32', [40], 'sw'),
        ...makePlacements('fh-mpo8', [37], 'fh'),
      ],
    };
    const designs1x1 = [acmeSwitchRack];
    const lookup1x1: DesignLookup = (id) => designs1x1.find((d) => d.id === id);

    // 1. 2-tier structured-cabling topology (`(t0, fh0)` and `(t1, fh1)` sharing `Acme Switch Rack`):
    const structuredYaml = [
      'schema: dc-lab/topology@1',
      'name: acme-structured-fabric',
      'device_set_groups:',
      '  t0:',
      '    role: tor',
      '    count: 2',
      '    device_type: sw-qsfpdd-32',
      '    ports:',
      '      up:',
      '        ports: p{1-4}',
      '        optic: qsfpdd-400g-dr4',
      '  fh0:',
      '    role: patch-panel',
      '    count: 2',
      '    device_type: fh-mpo8',
      '    ports:',
      '      front: fc1/{1-4}',
      '      rear:  rc1/{1-4}',
      '  t1:',
      '    role: leaf',
      '    count: 2',
      '    device_type: sw-qsfpdd-32',
      '    ports:',
      '      down:',
      '        ports: p{1-4}',
      '        optic: qsfpdd-400g-dr4',
      '  fh1:',
      '    role: patch-panel',
      '    count: 2',
      '    device_type: fh-mpo8',
      '    ports:',
      '      front: fc1/{1-4}',
      '      rear:  rc1/{1-4}',
      'topo:',
      '  - name: t0-fh0',
      '    from: { group: t0,  ports: up }',
      '    to:   { group: fh0, ports: front }',
      '    pattern: { type: round-robin, per_pair: 4 }',
      '    cable: mpo8-smf',
      '  - name: t1-fh1',
      '    from: { group: t1,  ports: down }',
      '    to:   { group: fh1, ports: front }',
      '    pattern: { type: round-robin, per_pair: 4 }',
      '    cable: mpo8-smf',
      '  - name: fh0-fh1',
      '    from: { group: fh0, ports: rear }',
      '    to:   { group: fh1, ports: rear }',
      '    pattern: { type: mesh, per_pair: 2 }',
      '    cable: mpo8-160f-trunk-smf',
    ].join('\n');

    for (const variantYaml of [
      structuredYaml,
      // Explicitly pinned `rack_design` on all 4 groups:
      structuredYaml.replaceAll(
        'device_type: sw-qsfpdd-32',
        'device_type: sw-qsfpdd-32\n    rack_design: acme-switch-rack',
      ).replaceAll(
        'device_type: fh-mpo8',
        'device_type: fh-mpo8\n    rack_design: acme-switch-rack',
      ),
    ]) {
      const vTopo = parseVirtual(variantYaml);
      expect(vTopo.problems).toEqual([]);
      const res = synthesizeDcLayoutFromTopo({
        topo: vTopo,
        rackDesigns: designs1x1,
        lib,
      });

      expect(res.problems).toEqual([]);
      expect(res.warnings).toEqual([]);
      expect(res.layout.assignments).toHaveLength(4);
      expect(res.cableStats.inRackCables).toBe(16);
      expect(res.cableStats.crossRackCables).toBe(1);

      expect(
        res.groupPlans.map((p) => ({
          group: p.group,
          designId: p.designId,
          sharedDesign: p.sharedDesign,
          coLocatedGroups: p.coLocatedGroups,
          rackCount: p.rackCount,
          spareSlots: p.spareSlots,
        })),
      ).toEqual([
        {
          group: 't0',
          designId: 'acme-switch-rack',
          sharedDesign: true,
          coLocatedGroups: ['t0', 'fh0'],
          rackCount: 2,
          spareSlots: 0,
        },
        {
          group: 'fh0',
          designId: 'acme-switch-rack',
          sharedDesign: true,
          coLocatedGroups: ['t0', 'fh0'],
          rackCount: 2,
          spareSlots: 0,
        },
        {
          group: 't1',
          designId: 'acme-switch-rack',
          sharedDesign: true,
          coLocatedGroups: ['t1', 'fh1'],
          rackCount: 2,
          spareSlots: 0,
        },
        {
          group: 'fh1',
          designId: 'acme-switch-rack',
          sharedDesign: true,
          coLocatedGroups: ['t1', 'fh1'],
          rackCount: 2,
          spareSlots: 0,
        },
      ]);

      const written = setPhysicalTopoSections(variantYaml, {
        deviceLabels: res.deviceLabels,
        mapping: res.mapping,
      });
      expect(parseVirtual(written).problems).toEqual([]);

      const evalRes = evaluatePhysicalTopoMapping(lib, lookup1x1, res.layout, vTopo, res.deviceLabels, res.mapping);
      expect(evalRes.problems).toEqual([]);
      const t0Assigns = evalRes.byGroup.get('t0')!.map((m) => m.device.assignmentId);
      const fh0Assigns = evalRes.byGroup.get('fh0')!.map((m) => m.device.assignmentId);
      const t1Assigns = evalRes.byGroup.get('t1')!.map((m) => m.device.assignmentId);
      const fh1Assigns = evalRes.byGroup.get('fh1')!.map((m) => m.device.assignmentId);
      expect(t0Assigns).toEqual(fh0Assigns);
      expect(t1Assigns).toEqual(fh1Assigns);
      expect(t0Assigns.some((id) => t1Assigns.includes(id))).toBe(false);

      const dcBom = buildDcBom(lib, lookup1x1, res.layout);
      expect(
        dcBom
          .filter((l) => l.kind === 'device' || l.kind === 'rack')
          .map((l) => [l.item, l.qty]),
      ).toEqual([
        ['Network Rack 42RU', 4],
        ['2RU 96x MPO-8 Fiber Housing', 4],
        ['32x400G QSFP-DD Switch', 4],
      ]);
    }

    // 2. Cross-`device_type` inter-tier bridge (`t0 -> fh0 -> t1 -> fh1 -> t2` where `fh0 -> t1` and `fh1 -> t2` are mesh trunks):
    //    keeps `(t0, fh0)` and `(t1, fh1)` paired in 2-rack bundles while placing excess `t2` in dedicated racks.
    const bridgedYaml = [
      'schema: dc-lab/topology@1',
      'name: acme-bridged-tiers',
      'device_set_groups:',
      '  t0:  { role: tor,         count: 2, device_type: sw-qsfpdd-32,       ports: { up:    { ports: "p{1-4}", optic: qsfpdd-400g-dr4 } } }',
      '  fh0: { role: patch-panel, count: 2, device_type: fh-mpo8,   ports: { front: "fc1/{1-4}", rear: "rc1/{1-4}" } }',
      '  t1:  { role: leaf,        count: 2, device_type: sw-qsfpdd-32,       ports: { down:  { ports: "p{1-4}", optic: qsfpdd-400g-dr4 }, up: { ports: "p{5-8}", optic: qsfpdd-400g-dr4 } } }',
      '  fh1: { role: patch-panel, count: 2, device_type: fh-mpo8,   ports: { front: "fc1/{1-4}", rear: "rc1/{1-4}" } }',
      '  t2:  { role: spine,       count: 2, device_type: sw-qsfpdd-32,       ports: { down:  { ports: "p{1-4}", optic: qsfpdd-400g-dr4 } } }',
      'topo:',
      '  - { name: t0-fh0, from: { group: t0,  ports: up },   to: { group: fh0, ports: front }, pattern: { type: round-robin, per_pair: 4 }, cable: mpo8-smf }',
      '  - { name: fh0-t1, from: { group: fh0, ports: rear }, to: { group: t1,  ports: down },  pattern: { type: mesh,        per_pair: 2 }, cable: mpo8-smf }',
      '  - { name: t1-fh1, from: { group: t1,  ports: up },   to: { group: fh1, ports: front }, pattern: { type: round-robin, per_pair: 4 }, cable: mpo8-smf }',
      '  - { name: fh1-t2, from: { group: fh1, ports: rear }, to: { group: t2,  ports: down },  pattern: { type: mesh,        per_pair: 2 }, cable: mpo8-smf }',
    ].join('\n');
    const bridgedTopo = parseVirtual(bridgedYaml);
    expect(bridgedTopo.problems).toEqual([]);
    const bridgedRes = synthesizeDcLayoutFromTopo({
      topo: bridgedTopo,
      rackDesigns: designs1x1,
      lib,
    });
    expect(Object.fromEntries(bridgedRes.groupPlans.map((p) => [p.group, p.coLocatedGroups]))).toEqual({
      t0: ['t0', 'fh0'],
      fh0: ['t0', 'fh0'],
      t1: ['t1', 'fh1'],
      fh1: ['t1', 'fh1'],
      t2: ['t2'],
    });
    expect(bridgedRes.layout.assignments).toHaveLength(6);
    expect(bridgedRes.warnings).toHaveLength(1);
    expect(bridgedRes.warnings[0]).toContain('has only 1 "sw-qsfpdd-32" slot(s)');

    // 3. Multi-slot multi-device rack design (`4x switch + 4x fiber-housing`) across podded Tier 0 (`16`) + Spine Tier 1 (`8`):
    //    separates `(t0 + fh0)` (`4` racks) and `(t1 + fh1)` (`2` racks) = `6` racks with `0` spare devices (instead of `8` mixed racks),
    //    and deduplicates per-design capacity problems when `row_power_kw` is exceeded.
    const quadSwitchRack: RackDesign = {
      ...newDesign('acme-quad-switch-rack', 'Acme Quad Switch Rack', 'network-48ru-600-sidepods', 'QSR'),
      placements: [
        ...makePlacements('sw-qsfpdd-32', [40, 38, 36, 34], 'sw'),
        ...makePlacements('fh-mpo8', [20, 17, 14, 11], 'fh'),
        ...makePlacements('sw-osfp-64', [1], 'oob'),
      ],
    };
    const quadDesigns = [quadSwitchRack];
    const quadLookup: DesignLookup = (id) => quadDesigns.find((d) => d.id === id);
    const quadYaml = [
      'schema: dc-lab/topology@1',
      'name: acme-quad-structured',
      'device_set_groups:',
      '  t0:',
      '    role: tor',
      '    count: 16',
      '    device_type: sw-qsfpdd-32',
      '    partitions: [ { key: su, count: 2 } ]',
      '    ports: { up: { ports: "p{1-16}", optic: qsfpdd-400g-dr4 } }',
      '  fh0:',
      '    role: patch-panel',
      '    count: 16',
      '    device_type: fh-mpo8',
      '    partitions: [ { key: su, count: 2 } ]',
      '    ports: { front: "fc1/{1-16}", rear: "rc1/{1-16}" }',
      '  t1:',
      '    role: spine',
      '    count: 8',
      '    device_type: sw-qsfpdd-32',
      '    ports: { down: { ports: "p{1-32}", optic: qsfpdd-400g-dr4 } }',
      '  fh1:',
      '    role: patch-panel',
      '    count: 8',
      '    device_type: fh-mpo8',
      '    ports: { front: "fc1/{1-24},fc2/{1-8}", rear: "rc1/{1-24},rc2/{1-8}" }',
      'topo:',
      '  - { name: t0-fh0,  from: { group: t0,  key: "${su}", ports: up },   to: { group: fh0, key: "${su}", ports: front }, pattern: { type: round-robin, per_pair: 16 }, cable: mpo8-smf }',
      '  - { name: t1-fh1,  from: { group: t1,  ports: down },               to: { group: fh1, ports: front },               pattern: { type: round-robin, per_pair: 32 }, cable: mpo8-smf }',
      '  - { name: fh0-fh1, from: { group: fh0, ports: rear },               to: { group: fh1, ports: rear },                pattern: { type: mesh,        per_pair: 2 },  cable: mpo8-160f-trunk-smf }',
    ].join('\n');
    const quadTopo = parseVirtual(quadYaml);
    expect(quadTopo.problems).toEqual([]);
    const quadRes = synthesizeDcLayoutFromTopo({
      topo: quadTopo,
      rackDesigns: quadDesigns,
      lib,
    });
    expect(quadRes.problems).toEqual([]);
    expect(quadRes.warnings).toEqual([]);
    expect(quadRes.layout.assignments).toHaveLength(6);
    expect(Object.fromEntries(quadRes.groupPlans.map((p) => [p.group, [p.coLocatedGroups, p.rackCount, p.spareSlots]]))).toEqual({
      t0: [['t0', 'fh0'], 4, 0],
      fh0: [['t0', 'fh0'], 4, 0],
      t1: [['t1', 'fh1'], 2, 0],
      fh1: [['t1', 'fh1'], 2, 0],
    });
    const quadEval = evaluatePhysicalTopoMapping(lib, quadLookup, quadRes.layout, quadTopo, quadRes.deviceLabels, quadRes.mapping);
    expect(quadEval.problems).toEqual([]);

    const lowPowerRes = synthesizeDcLayoutFromTopo({
      topo: quadTopo,
      rackDesigns: quadDesigns,
      lib,
      dcSpec: { tilesPerRow: 1, rowPowerKw: 0.1 },
    });
    expect(lowPowerRes.problems).toEqual([
      expect.stringContaining('requires 2 tiles, exceeding tiles_per_row (1)'),
      expect.stringContaining('exceeding row_power_kw (0.1 kW)'),
    ]);
  });
});

describe('synthesizeDcLayoutFromTopo multi-connector passive housings', () => {
  it('uses exact cable quantities from estimateTopoBom for multi-connector passive fiber housings', () => {
    const sw = device({
      id: 'sw-osfp',
      name: '64x800G Switch',
      category: 'switch',
      height: { units: 2, system: 'RU' },
      depthMm: 800,
      ports: [
        portGroup({
          id: 'osfp',
          label: 'OSFP',
          formFactor: 'OSFP',
          heatSink: 'IHS',
          count: 64,
          speedGbps: 800,
          lanes: 8,
        }),
      ],
    });
    const housing = device({
      id: 'fh-dual-mmc',
      name: 'Dual-MMC Fiber Housing',
      category: 'patch-panel',
      height: { units: 4, system: 'RU' },
      depthMm: 300,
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
    const localLib = library({ devices: [sw, housing] });
    const v = parseVirtual(`schema: dc-lab/topology@1
name: housing-synth
device_set_groups:
  leaf: { role: leaf, count: 1, device_type: sw-osfp, ports: { down: { ports: p{1-2}, optic: osfp-800g-dr4-ihs } } }
  fh1: { role: patch-panel, count: 1, device_type: fh-dual-mmc, ports: { front: [fm1_1, fm1_1], rear: rm1_{1-9}, rear2: rm2_1 } }
  fh2: { role: patch-panel, count: 1, device_type: fh-dual-mmc, ports: { rear: rm1_{1-9}, rear2: rm2_1 } }
topo:
  - { name: leaf-to-fh, from: { group: leaf, ports: down }, to: { group: fh1, ports: front }, pattern: { type: round-robin, per_pair: 2 }, cable: mmc16-2xmpo8-y-smf }
  - { name: fh-trunk-9x, from: { group: fh1, ports: rear }, to: { group: fh2, ports: rear }, pattern: { type: mesh, per_pair: 9 }, cable: mmc16-144f-trunk-smf }
  - { name: fh-patch-1, from: { group: fh1, ports: rear2 }, to: { group: fh2, ports: rear2 }, pattern: { type: mesh, per_pair: 1 }, cable: mmc-smf }
`);
    const leafRack = rackDesign({ id: 'leaf-rack', name: 'Leaf Rack', templateId: 'network-42ru-600', abbr: 'LR' });
    leafRack.placements.push(newPlacement('l1', sw.id, 'SW1', { kind: 'rack', position: 20, face: 'front' }));
    const fhRack = rackDesign({ id: 'fh-rack', name: 'FH Rack', templateId: 'network-42ru-600', abbr: 'FHR' });
    fhRack.placements.push(newPlacement('p1', housing.id, 'FH1', { kind: 'rack', position: 38, face: 'front' }));

    const synth = synthesizeDcLayoutFromTopo({
      lib: localLib,
      topo: v,
      rackDesigns: [leafRack, fhRack],
      groupRackDesignOverrides: { leaf: leafRack.id, fh1: fhRack.id, fh2: fhRack.id },
    });
    expect(synth.problems).toEqual([]);
    expect(synth.cableStats.crossRackCables + synth.cableStats.inRackCables).toBe(3);
  });
});
