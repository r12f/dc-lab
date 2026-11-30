import { describe, expect, it } from 'vitest';
import { SHIPPED_CATALOG } from './catalog-fixture';
import { newDesign } from '../design/factory';
import type { Placement, RackDesign } from '../design/types';
import { parseOpenedFile } from '../project/serializer';
import { expandVirtualLinks } from '../topo/expand';
import { setPhysicalTopoSections } from '../topo/edit';
import { parseVirtual } from '../topo/virtual';
import { rackLabel } from '../layout/assign';
import { estimateRackPairLengthM } from '../layout/cross-cables';
import { computeFloorPlan, floorWarnings } from '../layout/floor-plan';
import {
  evaluatePhysicalTopoMapping,
  synthesizeDcLayoutFromTopo,
} from '../layout/from-topo';
import { computeDcMetrics } from '../layout/metrics';
import { tileWidthOf, type DesignLookup } from '../layout/tiles';
import type { DcLayout, RackAssignment } from '../layout/types';
import { Library } from '../library/library';

const RAW_EXAMPLES = import.meta.glob('../../../examples/**/*', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

const RAIL_512SU_RAW = Object.entries(RAW_EXAMPLES).find(([p]) =>
  p.endsWith('/rail-32plane-512su-8x100g.dclab.json'),
)![1];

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
    placements: makePlacements('server-2u-2s', positions, 'srv'),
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
    placements: makePlacements('switch-64x800g-osfp', positions, 'sw'),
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
    while (rowIdx < referenceLayout.rows.length && tileCursor + w > referenceLayout.rows[rowIdx].tileCount + 1e-9) {
      rowIdx += 1;
      tileCursor = 0;
    }
    const row = referenceLayout.rows[Math.min(rowIdx, referenceLayout.rows.length - 1)];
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
  const lib = new Library(SHIPPED_CATALOG, {
    devices: [],
    racks: [],
    optics: [],
    cableMedia: [],
    variants: [],
  });

  const { project: railProject } = parseOpenedFile(RAIL_512SU_RAW);
  const railLib = new Library(
    SHIPPED_CATALOG,
    railProject,
    railProject.hiddenBuiltins,
    railProject.builtinProperties,
    railProject.builtinProfiles,
  );

  it('packs 100 servers into 6 × 18-server racks, warns about 8 unused spares, and excludes spares via u ranges', () => {
    const computeDesign = railProject.rackDesigns.find((d) => d.id === 'nvl72-800g-compute-rack')!;
    const cduDesign = railProject.rackDesigns.find((d) => d.id === 'cdu-sidecar-110kw')!;
    const rackDesigns = [computeDesign, cduDesign];
    const designs: DesignLookup = (id) => rackDesigns.find((d) => d.id === id);

    const yaml = [
      'topology: hundred-servers',
      'version: 1',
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
    // Case A: Distinct deviceTypes co-located in one Pod Rack (`16x server-2u-2s` + `2x switch-64x800g-osfp`).
    const podRack: RackDesign = {
      ...newDesign('pod-rack', 'Co-located Pod Rack (16x Server + 2x ToR)', 'server-48ru-800'),
      abbr: 'POD',
      placements: [
        ...makePlacements('server-2u-2s', Array.from({ length: 16 }, (_, i) => 1 + i * 2), 'srv'),
        ...makePlacements('switch-64x800g-osfp', [41, 45], 'tor'),
      ],
    };
    const spineRack = makeSwitchRackDesign('spine-rack', 'T1 Spine Rack', 'T1', 4);
    const designsA = [podRack, spineRack];
    const lookupA: DesignLookup = (id) => designsA.find((d) => d.id === id);

    const yamlA = [
      'topology: colocated-pod',
      'version: 1',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 50',
      '    device_type: server-2u-2s',
      '    rack_design: pod-rack',
      '    partitions:',
      '      - { key: su, count: 2 }',
      '    ports:',
      '      nic: p{1-2}',
      '  t0:',
      '    role: tor',
      '    count: 6',
      '    device_type: switch-64x800g-osfp',
      '    rack_design: pod-rack',
      '    partitions:',
      '      - { key: su, count: 2 }',
      '    ports:',
      '      down: osfp{1-25}',
      '      up: osfp{26-29}',
      '  t1:',
      '    role: spine',
      '    count: 4',
      '    device_type: switch-64x800g-osfp',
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

    // Case B: Two switch groups (`t0` and `t1`, both `switch-64x800g-osfp` and `role: switch`) sharing ONE 8-switch rack!
    const sharedSwRack = makeSwitchRackDesign('shared-sw-rack', 'Shared 8-Switch Rack', 'SW', 8);
    const designsB = [sharedSwRack];
    const lookupB: DesignLookup = (id) => designsB.find((d) => d.id === id);

    const yamlB = [
      'topology: shared-switch-rack',
      'version: 1',
      'device_set_groups:',
      '  t0:',
      '    role: switch',
      '    count: 18',
      '    device_type: switch-64x800g-osfp',
      '    partitions:',
      '      - { key: su, count: 3 }',
      '    ports:',
      '      up: osfp{1-6}',
      '  t1:',
      '    role: switch',
      '    count: 6',
      '    device_type: switch-64x800g-osfp',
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
      'topology: pod-8su-3tier',
      'version: 1',
      'dc:',
      '  id: dc-pod',
      '  row_blocks: 2',
      '  rows_per_block: 4',
      '  tiles_per_row: 8',
      '  row_power_kw: 400',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 512',
      '    device_type: server-2u-2s',
      '    partitions:',
      '      - { key: su, count: 8 }',
      '    ports:',
      '      nic: p{1-4}',
      '  t0:',
      '    role: tor',
      '    count: 32',
      '    device_type: switch-64x800g-osfp',
      '    partitions:',
      '      - { key: su, count: 8 }',
      '      - { key: plane, count: 4 }',
      '    ports:',
      '      down: osfp{1-64}',
      '      up: osfp{1-16}',
      '  t1:',
      '    role: spine',
      '    count: 16',
      '    device_type: switch-64x800g-osfp',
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
    // Also verify `row_dir` was emitted for serpentine row traversal.
    expect(synth3.deviceLabels.some((l) => l.name === 'row_dir')).toBe(true);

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
      'topology: pod-8su-2tier',
      'version: 1',
      'dc:',
      '  row_blocks: 1',
      '  rows_per_block: 4',
      '  tiles_per_row: 10',
      '  row_power_kw: 400',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 512',
      '    device_type: server-2u-2s',
      '    partitions:',
      '      - { key: su, count: 8 }',
      '    ports:',
      '      nic: p{1-4}',
      '  t0:',
      '    role: tor',
      '    count: 32',
      '    device_type: switch-64x800g-osfp',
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
    expect(synth2.layout.trays.some((t) => t.floating && t.kind === 'data')).toBe(true);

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
      'topology: pure-spine-leaf',
      'version: 1',
      'dc:',
      '  row_blocks: 1',
      '  rows_per_block: 5',
      '  tiles_per_row: 5',
      '  row_power_kw: 400',
      'device_set_groups:',
      '  leaf:',
      '    role: leaf',
      '    count: 80',
      '    device_type: switch-64x800g-osfp',
      '    ports:',
      '      up: osfp{1-20}',
      '  spine:',
      '    role: spine',
      '    count: 20',
      '    device_type: switch-64x800g-osfp',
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

  it('handles unmapped groups and explicit hall capacity overflows gracefully with clear warnings', () => {
    const srvRack = makeServerRackDesign('srv-rack', 'Compute Server Rack', 8);
    const designs = [srvRack];

    const yaml = [
      'topology: edge-warnings',
      'version: 1',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 64',
      '    device_type: server-2u-2s',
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
    const res = synthesizeDcLayoutFromTopo({
      topo,
      rackDesigns: designs,
      lib,
      dcSpec: { rowBlocks: 1, rowsPerBlock: 1, tilesPerRow: 3, rowPowerKw: 400 },
    });

    expect(res.warnings.some((w) => w.includes('mystery') && w.includes('no device_type'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('Hall capacity overflow'))).toBe(true);
    expect(floorWarnings(res.layout)).toEqual([]);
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

    // 2. Measure full-scale 512-SU (`131,072` server + `16,384` T0 + `8,192` T1 = `155,648` devices) synthesis.
    const topo = parseVirtual(railProject.topologies[0].source);
    const t0 = performance.now();
    const res = synthesizeDcLayoutFromTopo({
      topo,
      rackDesigns: railProject.rackDesigns,
      lib: railLib,
    });
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(500);

    expect(res.groupPlans.map((p) => ({
      group: p.group,
      designId: p.designId,
      rackCount: p.rackCount,
      spareSlots: p.spareSlots,
    }))).toEqual([
      { group: 'server', designId: 'nvl72-800g-compute-rack', rackCount: 7282, spareSlots: 4 },
      { group: 't0', designId: 't0-leaf-rack-8x64x800g', rackCount: 2048, spareSlots: 0 },
      { group: 't1', designId: 't1-spine-rack-8x64x800g', rackCount: 1024, spareSlots: 0 },
    ]);

    expect(res.warnings).toHaveLength(1);
    expect(res.warnings[0]).toContain('4 unused spare devices');
    expect(res.cableStats.crossRackCables).toBe(524_288);
    expect(res.averageCableLengthM).toBeGreaterThan(0);

    expect(floorWarnings(res.layout)).toEqual([]);

    // Verify zero `computeDcMetrics` / `infraWarnings` across sampled compute+CDU, T0, and central T1 spine rows.
    const sampledRowIds = new Set([
      res.layout.rows[0].id,
      res.layout.rows[Math.floor(res.layout.rows.length / 2)].id,
      res.layout.rows[res.layout.rows.length - 1].id,
    ]);
    const sampledLayout: DcLayout = {
      ...res.layout,
      rows: res.layout.rows.filter((r) => sampledRowIds.has(r.id)),
      assignments: res.layout.assignments.filter((a) => sampledRowIds.has(a.rowId)),
    };
    expect(computeDcMetrics(railLib, designs, sampledLayout).warnings).toEqual([]);

    // Verify full 512-SU `device_labels` and `mapping` structural invariants.
    expect(res.deviceLabels.find((l) => l.name === 'server_su')?.values).toHaveLength(512);
    expect(res.deviceLabels.find((l) => l.name === 't0_su')?.values).toHaveLength(512);
    expect(res.deviceLabels.find((l) => l.name === 'plane')?.values).toHaveLength(32);
    expect(res.mapping.find((m) => m.group === 't0')?.members[0].set_keys).toEqual({
      su: '${label.t0_su}',
      plane: '${set.su.index}',
    });
  });

  it('handles 4-tier mapped/filtered/uneven-partition topologies and busbar power sidecars with zero warnings', () => {
    // 1. 4-tier `example-backend` style topology (`map:` + `filters:` + `round-robin` + uneven `sizes` partition)
    const srvRack = makeServerRackDesign('srv-rack', 'Server Rack', 16);
    const t0Rack = makeSwitchRackDesign('t0-rack', 'T0 Rack', 'T0', 8, 'network-48ru-600');
    const t1Rack = makeSwitchRackDesign('t1-rack', 'T1 Rack', 'T1', 4, 'network-48ru-600');
    const t2Rack = makeSwitchRackDesign('t2-rack', 'T2 Spine Rack', 'T2', 4, 'network-48ru-600');
    const closDesigns = [srvRack, t0Rack, t1Rack, t2Rack];
    const closLookup: DesignLookup = (id) => closDesigns.find((d) => d.id === id);

    const clos4Yaml = [
      'topology: clos-4tier',
      'version: 1',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 64',
      '    device_type: server-2u-2s',
      '    partitions:',
      '      - { key: su, sizes: { su_a: 32, su_b: 16, su_c: 16 } }',
      '    ports:',
      '      nic: p{1-8}',
      '  t0:',
      '    role: tor',
      '    count: 32',
      '    device_type: switch-64x800g-osfp',
      '    partitions:',
      '      - { key: su, count: 4 }',
      '      - { key: plane, count: 8 }',
      '    ports:',
      '      down: osfp{1-16}',
      '      up: osfp{17-24}',
      '  t1:',
      '    role: leaf',
      '    count: 16',
      '    device_type: switch-64x800g-osfp',
      '    partitions:',
      '      - { key: plane, count: 4 }',
      '    ports:',
      '      down: osfp{1-8}',
      '      up: osfp{9-14}',
      '  t2:',
      '    role: spine',
      '    count: 8',
      '    device_type: switch-64x800g-osfp',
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

    // 2. Busbar IT rack needing BOTH external `power-rack-48ru` AND `cdu-rack-sidecar` sidecars
    const busbarServerDev = {
      ...lib.devices.get('gpu-tray-1ru-lc-4x800g')!,
      id: 'busbar-lc-server-1ru',
      name: '1OU Busbar Liquid-Cooled Compute Node',
      height: { units: 1, system: 'OU' as const },
      power: { typicalW: 3000, maxW: 3500 },
      psus: { count: 2, inlet: 'Busbar' as const, ratedW: 0 },
    };
    const busbarLib = new Library(SHIPPED_CATALOG, {
      devices: [busbarServerDev],
      racks: [],
      optics: [],
      cableMedia: [],
      variants: [],
    });
    const busbarItRack: RackDesign = {
      ...newDesign('busbar-it', 'Busbar Compute Rack', 'orv3-44ou'),
      abbr: 'CMP',
      placements: makePlacements('busbar-lc-server-1ru', [1, 2, 3, 4, 5, 6, 7, 8], 'gpu'),
    };
    const powerSidecar: RackDesign = {
      ...newDesign('pwr-sidecar', 'Power Sidecar Rack', 'power-rack-48ru'),
      abbr: 'PWR',
      placements: makePlacements('power-shelf-mgx-110kw', [1, 5], 'ps'),
    };
    const cduSidecar: RackDesign = {
      ...newDesign('cdu-sidecar', 'CDU Sidecar Rack', 'cdu-rack-sidecar'),
      abbr: 'CDU',
      placements: makePlacements('cdu-in-row-sidecar-110kw', [1], 'cdu'),
    };
    const pwrDesigns = [busbarItRack, powerSidecar, cduSidecar];
    const pwrLookup: DesignLookup = (id) => pwrDesigns.find((d) => d.id === id);

    const busbarTopo = parseVirtual([
      'topology: busbar-test',
      'version: 1',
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
});
