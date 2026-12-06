import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { bomToCsv } from '../bom/csv';
import { buildRackBom } from '../bom/rack-bom';
import { buildRackBomTree, treeLines } from '../bom/rack-bom-tree';
import { lineTotalW } from '../bom/types';
import { toggleCrossRack } from '../design/cross-rack';
import { computeRackMetrics } from '../design/metrics';
import { newPlacement } from '../design/placement';
import type { RackDesign } from '../design/types';
import type { ItemVariant } from '../items/types';
import { newCable } from '../optics/factory';
import type { CableMedia } from '../optics/types';
import { newSideElement } from '../rack/side-elements';
import { assignTiles } from './assign';
import { COLO_GAP_MM } from './colos';
import {
  applicableCrossCables,
  cableFibers,
  clipStart,
  coloPairTraces,
  crossCablePowerByAssignment,
  crossCableWarnings,
  crossEndKey,
  crossPairLengths,
  crossRackLayout,
  crossRoute,
  crossTraces,
  estimateRackPairLengthM,
  hasRackPairTrayRoute,
  planCrossCables,
  pruneCrossCables,
  traceBundles,
  usedCrossEnds,
} from './cross-cables';
import { newColo, newLayout, newRow, withColo } from './factory';
import { computeFloorPlan } from './floor-plan';
import { addAisleAfter, addRowAfter, addTrayOver } from './insert';
import { buildDcBom, computeDcMetrics } from './metrics';
import { changeDesigns } from './move';
import { traceTopology } from './topo-trace';
import type { Colo, CrossRackEnd, DcLayout } from './types';

describe('planCrossCables partial trunks, shuffles, breakouts, and conversion trunks', () => {
  it('plans a proportional partial 10x MMC-16 / 16x MPO-8 trunk and traces 16 1:2 links', () => {
    const frame = rackFrame({ id: 'net-48ru', units: 48 });
    const swDev = device({
      id: 'sw-svc',
      category: 'switch',
      ports: [portGroup({ id: 'service', role: 'service', formFactor: 'QSFP28', count: 2, speedGbps: 100, lanes: 4 })],
    });
    const housingDev = device({
      id: 'fh-mmc16',
      category: 'patch-panel',
      height: { units: 2, system: 'RU' },
      ports: [
        portGroup({
          id: 'ft1',
          label: 'FT1',
          role: 'data',
          formFactor: 'MMC-16',
          count: 20,
          speedGbps: 0,
          lanes: 16,
          cableGender: 'female',
          passThrough: { rearId: 'rt1', rearLabel: 'RT1', rearCableGender: 'female' },
        }),
      ],
    });
    const lib = library({ devices: [swDev, housingDev], racks: [frame] });

    const sw = rackDesign({
      id: 'sw',
      name: 'sw',
      templateId: frame.id,
      placements: Array.from({ length: 16 }, (_, i) => ({
        ...newPlacement(`s${i + 1}`, swDev.id, `S${i + 1}`, { kind: 'rack', position: 1 + 2 * i, face: 'front' }),
        portSettings: { 'service/1': { opticId: 'qsfp28-100g-psm4' } },
      })),
      crossRack: Array.from({ length: 16 }, (_, i) => ({ placementId: `s${i + 1}`, portRef: 'service/1', connector: 1 })),
    });
    const fh = rackDesign({
      id: 'fh',
      name: 'fh',
      templateId: frame.id,
      placements: [newPlacement('h', housingDev.id, 'FH1', { kind: 'rack', position: 40, face: 'front' })],
      crossRack: Array.from({ length: 20 }, (_, i) => ({ placementId: 'h', portRef: `rt1/${i + 1}`, connector: 1 })),
    });
    const layout: DcLayout = {
      ...newLayout('l', 'L'),
      assignments: [
        { id: 'A', rowId: 'r', startTile: 0, designId: 'sw', label: 'A' },
        { id: 'B', rowId: 'r', startTile: 1, designId: 'fh', label: 'B' },
      ],
    };
    const designs = (id: string) => (id === 'sw' ? sw : id === 'fh' ? fh : undefined);

    const mmc: CrossRackEnd[] = Array.from({ length: 10 }, (_, i) => ({
      assignmentId: 'B',
      placementId: 'h',
      portRef: `rt1/${i + 1}`,
      connector: 1,
    }));
    const mpo: CrossRackEnd[] = Array.from({ length: 16 }, (_, i) => ({
      assignmentId: 'A',
      placementId: `s${i + 1}`,
      portRef: 'service/1',
      connector: 1,
    }));
    const plan = planCrossCables(lib, designs, layout, mpo, mmc, 'mmc16-mpo8-160f-trunk-smf');
    expect(plan.error).toBeUndefined();
    expect(plan.cables).toHaveLength(1);
    expect(plan.cables[0]!.from).toHaveLength(10);
    expect(plan.cables[0]!.to).toHaveLength(16);

    const wired: DcLayout = { ...layout, crossCables: [{ id: 'xc-trunk', ...plan.cables[0]! }] };
    expect(traceTopology(lib, designs, wired, { assignmentId: 'B' }).links).toHaveLength(16);

    expect(planCrossCables(lib, designs, layout, mpo, mmc.slice(0, 8), 'mmc16-mpo8-160f-trunk-smf').error).toBeUndefined();
    expect(planCrossCables(lib, designs, layout, mpo.slice(0, 5), mmc.slice(0, 3), 'mmc16-mpo8-160f-trunk-smf').error).toBe(
      '5 connector(s) on A but 3 on B (2:1 cable)',
    );
    expect(planCrossCables(lib, designs, layout, mpo, mmc.slice(0, 9), 'mmc16-mpo8-160f-trunk-smf').error).toBe(
      '16 connector(s) on A but 9 on B (2:1 cable)',
    );
  });

  it('rejects unequal or non-proportional connector counts on straight trunks, shuffles, breakouts, and conversion trunks', () => {
    const frame = rackFrame({ id: 'net-48ru', units: 48 });
    const housingMpo8 = device({
      id: 'fh-mpo8',
      category: 'patch-panel',
      height: { units: 2, system: 'RU' },
      ports: [
        portGroup({
          id: 'fc1',
          label: 'FC1',
          role: 'data',
          formFactor: 'MPO-8',
          count: 8,
          speedGbps: 0,
          lanes: 8,
          cableGender: 'female',
          passThrough: { rearId: 'rc1', rearLabel: 'RC1', rearCableGender: 'male' },
        }),
      ],
    });
    const sw800 = device({
      id: 'sw-800',
      category: 'switch',
      ports: [
        portGroup({
          id: 'osfp',
          label: 'OSFP',
          role: 'data',
          formFactor: 'OSFP',
          heatSink: 'IHS',
          count: 8,
          speedGbps: 800,
          lanes: 8,
          breakoutModes: ['2x400G'],
        }),
      ],
      breakoutProfiles: [
        { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
        { id: 'all-2x400g', name: '2x400G', groupDefaults: { osfp: { mode: '2x400G', reach: '2xDR4' } }, overrides: {} },
      ],
    });
    const ocs = device({
      id: 'ocs-lc',
      category: 'ocs',
      ports: [portGroup({ id: 'lc', label: 'LC', role: 'data', formFactor: 'LC', count: 8, speedGbps: 0, lanes: 2 })],
    });
    const convTrunk: CableMedia = {
      ...newCable('mpo12-4x-to-mpo8-6x-smf'),
      name: '4x MPO-12F to 6x MPO-8F SMF trunk (48F, Type B)',
      type: 'fiber-sm',
      fiberCount: 48,
      mapping: 'straight',
      polarity: 'B',
      ends: {
        a: { count: 4, connector: 'MPO-12', gender: 'female', fibers: 12 },
        b: { count: 6, connector: 'MPO-8', gender: 'female', fibers: 8 },
      },
    };
    const lib = library({ devices: [housingMpo8, sw800, ocs], racks: [frame], cableMedia: [convTrunk] });

    let ppAndSw = rackDesign({
      id: 'pp-sw',
      name: 'Housing & Switch Rack',
      templateId: frame.id,
      abbr: 'PSW',
      placements: [
        newPlacement('pp1', housingMpo8.id, 'PP1', { kind: 'rack', position: 44, face: 'front' }),
        {
          ...newPlacement('sw1', sw800.id, 'SW1', { kind: 'rack', position: 40, face: 'front' }),
          breakoutProfileId: 'all-2x400g',
        },
        newPlacement('ocs1', ocs.id, 'OCS1', { kind: 'rack', position: 36, face: 'front' }),
      ],
    });
    ppAndSw = {
      ...ppAndSw,
      crossRack: toggleCrossRack(
        ppAndSw,
        [
          ...[1, 2, 3, 4].map((i) => ({ placementId: 'pp1', portRef: `rc1/${i}`, connector: 1 })),
          { placementId: 'sw1', portRef: 'osfp/1', connector: 1 },
          { placementId: 'sw1', portRef: 'osfp/1', connector: 2 },
          { placementId: 'sw1', portRef: 'osfp/2', connector: 1 },
          { placementId: 'sw1', portRef: 'osfp/2', connector: 2 },
          ...[1, 2, 3, 4].map((i) => ({ placementId: 'ocs1', portRef: `lc/${i}`, connector: 1 })),
        ],
        lib,
      ).crossRack,
    };

    const twoRacks: DcLayout = {
      ...newLayout('dc-counts', 'Counts DC'),
      assignments: [
        { id: 'rA', rowId: 'r', startTile: 0, designId: ppAndSw.id, label: 'C01-Row1-01' },
        { id: 'rB', rowId: 'r', startTile: 1, designId: ppAndSw.id, label: 'C01-Row2-01' },
      ],
    };
    const lookup = (id: string) => (id === ppAndSw.id ? ppAndSw : undefined);

    const ppEnd = (assignmentId: string, idx: number): CrossRackEnd => ({
      assignmentId,
      placementId: 'pp1',
      portRef: `rc1/${idx}`,
      connector: 1,
    });
    const trunk3vs2 = planCrossCables(
      lib,
      lookup,
      twoRacks,
      [ppEnd('rA', 1), ppEnd('rA', 2), ppEnd('rA', 3)],
      [ppEnd('rB', 1), ppEnd('rB', 2)],
      'mpo8-160f-trunk-smf',
    );
    expect(trunk3vs2.cables).toEqual([]);
    expect(trunk3vs2.error).toBe('3 connector(s) on A but 2 on B');

    const trunk3vs3 = planCrossCables(
      lib,
      lookup,
      twoRacks,
      [ppEnd('rA', 1), ppEnd('rA', 2), ppEnd('rA', 3)],
      [ppEnd('rB', 1), ppEnd('rB', 2), ppEnd('rB', 3)],
      'mpo8-160f-trunk-smf',
    );
    expect(trunk3vs3.error).toBeUndefined();
    expect(trunk3vs3.cables).toHaveLength(1);

    const swEnd = (assignmentId: string, port: number, leg: 1 | 2): CrossRackEnd => ({
      assignmentId,
      placementId: 'sw1',
      portRef: `osfp/${port}`,
      connector: leg,
    });
    expect(
      planCrossCables(lib, lookup, twoRacks, [swEnd('rA', 1, 1), swEnd('rA', 1, 2)], [swEnd('rB', 1, 1)], 'mpo8-2x2-shuffle-smf').error,
    ).toBe('1 B connectors is not a multiple of 2 (cable B end)');
    expect(
      planCrossCables(lib, lookup, twoRacks, [swEnd('rA', 1, 1), swEnd('rA', 1, 2)], [swEnd('rB', 1, 1)], 'mpo8-4x4-shuffle-smf').error,
    ).toBe('2 A connectors is not a multiple of 4 (cable A end)');

    const lcEnd = (assignmentId: string, idx: number): CrossRackEnd => ({
      assignmentId,
      placementId: 'ocs1',
      portRef: `lc/${idx}`,
      connector: 1,
    });
    expect(
      planCrossCables(
        lib,
        lookup,
        twoRacks,
        [swEnd('rA', 1, 1)],
        [lcEnd('rB', 1), lcEnd('rB', 2), lcEnd('rB', 3)],
        'mpo12-4xlc-smf-breakout',
      ).error,
    ).toBe('3 B connectors is not a multiple of 4 (cable B end)');
    expect(
      planCrossCables(
        lib,
        lookup,
        twoRacks,
        [swEnd('rA', 1, 1)],
        [lcEnd('rB', 1), lcEnd('rB', 2), lcEnd('rB', 3), lcEnd('rB', 4)],
        'mpo12-4xlc-smf-breakout',
      ).error,
    ).toBeUndefined();

    const mpo12Rack = rackDesign({
      id: 'd-m12',
      name: 'MPO-12 Switch Rack',
      templateId: frame.id,
      abbr: 'M12',
      placements: [
        {
          ...newPlacement('sw1', sw800.id, 'SW1', { kind: 'rack', position: 20, face: 'front' }),
          groupSettings: { osfp: { opticId: 'osfp-800g-dr4-ihs' } },
        },
      ],
      crossRack: [1, 2, 3, 4].map((i) => ({ placementId: 'sw1', portRef: `osfp/${i}`, connector: 1 })),
    });
    const mpo8Rack = rackDesign({
      id: 'd-m8',
      name: 'MPO-8 Housing Rack',
      templateId: frame.id,
      abbr: 'M8',
      placements: [newPlacement('pp1', housingMpo8.id, 'PP1', { kind: 'rack', position: 40, face: 'front' })],
      crossRack: [1, 2, 3, 4, 5, 6].map((i) => ({ placementId: 'pp1', portRef: `fc1/${i}`, connector: 1 })),
    });
    const convLookup = (id: string) => (id === mpo12Rack.id ? mpo12Rack : id === mpo8Rack.id ? mpo8Rack : undefined);
    const convLayout: DcLayout = {
      ...newLayout('dc-conv', 'Conv DC'),
      assignments: [
        { id: 'cA', rowId: 'r', startTile: 0, designId: mpo12Rack.id, label: 'C01-Row1-01' },
        { id: 'cB', rowId: 'r', startTile: 1, designId: mpo8Rack.id, label: 'C01-Row2-01' },
      ],
    };
    const m12Ends = (n: number): CrossRackEnd[] =>
      Array.from({ length: n }, (_, i) => ({ assignmentId: 'cA', placementId: 'sw1', portRef: `osfp/${i + 1}`, connector: 1 }));
    const m8Ends = (n: number): CrossRackEnd[] =>
      Array.from({ length: n }, (_, i) => ({ assignmentId: 'cB', placementId: 'pp1', portRef: `fc1/${i + 1}`, connector: 1 }));

    expect(planCrossCables(lib, convLookup, convLayout, m12Ends(3), m8Ends(3), convTrunk.id).error).toBe(
      '3 connector(s) on A but 3 on B (2:3 cable)',
    );
    const partialConvFwd = planCrossCables(lib, convLookup, convLayout, m12Ends(2), m8Ends(3), convTrunk.id);
    expect(partialConvFwd.error).toBeUndefined();
    expect(partialConvFwd.cables).toHaveLength(1);
    const partialConvRev = planCrossCables(lib, convLookup, convLayout, m8Ends(3), m12Ends(2), convTrunk.id);
    expect(partialConvRev.error).toBeUndefined();
    expect(partialConvRev.cables).toHaveLength(1);

    const wiredPartialConv: DcLayout = {
      ...convLayout,
      crossCables: [{ id: 'xc-conv-2x3', ...partialConvFwd.cables[0]! }],
    };
    const convTraced = traceTopology(lib, convLookup, wiredPartialConv, { assignmentId: 'cA' });
    expect(convTraced.links.map((l) => [l.a.split('#')[2], l.b.split('#')[2]])).toEqual([
      ['osfp/1', 'fc1/1'],
      ['osfp/1', 'fc1/2'],
      ['osfp/2', 'fc1/2'],
      ['osfp/2', 'fc1/3'],
    ]);
  });
});

describe('pruneCrossCables', () => {
  it('prunes cross-rack cables referencing missing devices so surviving peer ports can be re-cabled', () => {
    const frame = rackFrame({ id: 'net-42ru' });
    const sw = device({
      id: 'sw-400g',
      category: 'switch',
      ports: [portGroup({ id: 'qsfpdd', formFactor: 'QSFP-DD', count: 4, speedGbps: 400, lanes: 4 })],
    });
    const lib = library({ devices: [sw], racks: [frame] });

    const d1 = rackDesign({
      id: 'd1',
      name: 'D1',
      templateId: frame.id,
      placements: [newPlacement('sw1', 'missing-custom-switch', 'SW1', { kind: 'rack', position: 40, face: 'front' })],
      crossRack: [{ placementId: 'sw1', portRef: 'qsfpdd/1' }],
    });
    const d2 = rackDesign({
      id: 'd2',
      name: 'D2',
      templateId: frame.id,
      placements: [newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 40, face: 'front' })],
      crossRack: [
        { placementId: 'sw1', portRef: 'qsfpdd/1' },
        { placementId: 'sw1', portRef: 'qsfpdd/2' },
      ],
    });
    const d3 = rackDesign({
      id: 'd3',
      name: 'D3',
      templateId: frame.id,
      placements: [newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 40, face: 'front' })],
      crossRack: [{ placementId: 'sw1', portRef: 'qsfpdd/1' }],
    });

    const designs = (id: string) => ({ d1, d2, d3 }[id]);
    const layout: DcLayout = {
      ...newLayout('dc', 'DC'),
      colos: [
        {
          ...newColo('colo-1', 'C01', 0, 0),
          rows: [{ ...newRow('r1', 'Row 1'), tileCount: 6, frontFacing: 'east' }],
          sequence: ['r1'],
        },
      ],
      assignments: [
        { id: 'a1', rowId: 'r1', startTile: 0, designId: 'd1', label: 'R1' },
        { id: 'a2', rowId: 'r1', startTile: 1, designId: 'd2', label: 'R2' },
        { id: 'a3', rowId: 'r1', startTile: 2, designId: 'd3', label: 'R3' },
      ],
      crossCables: [
        {
          id: 'xc-missing-dev',
          mediaId: 'aec-400g-qsfpdd',
          from: [{ assignmentId: 'a1', placementId: 'sw1', portRef: 'qsfpdd/1' }],
          to: [{ assignmentId: 'a2', placementId: 'sw1', portRef: 'qsfpdd/1' }],
        },
      ],
    };

    expect(pruneCrossCables(designs, layout, lib).crossCables).toEqual([]);
    expect(crossTraces(lib, designs, layout)).toEqual([]);
    expect(buildDcBom(lib, designs, layout).filter((l) => l.key.startsWith('xcable:'))).toEqual([]);

    const plan = planCrossCables(
      lib,
      designs,
      layout,
      [{ assignmentId: 'a2', placementId: 'sw1', portRef: 'qsfpdd/1' }],
      [{ assignmentId: 'a3', placementId: 'sw1', portRef: 'qsfpdd/1' }],
      'aec-400g-qsfpdd',
    );
    expect(plan.error).toBeUndefined();
    expect(plan.cables).toHaveLength(1);
  });
});

describe('crossCablePowerByAssignment', () => {
  it('replaces port-attached active cable power when cross-rack cables use passive or lower-wattage SKUs', () => {
    const aecSku: ItemVariant = {
      id: 'aec-800g-9w',
      name: 'AEC-800G-9W',
      target: 'cable',
      itemId: 'aec-800g',
      vendor: 'Acme',
      model: 'AEC-800G-9W',
      specs: { typicalW: 9 },
      properties: {},
    };
    const aocLowWattSku: ItemVariant = {
      id: 'aoc-800g-6w',
      name: 'AOC-800G-6W',
      target: 'cable',
      itemId: 'aoc-800g',
      vendor: 'Acme',
      model: 'AOC-800G-6W',
      specs: { typicalW: 6 },
      properties: {},
    };
    const frame = rackFrame({ id: 'srv-48ru', units: 48, widthMm: 800 });
    const sw = device({
      id: 'sw-800',
      category: 'switch',
      power: { typicalW: 1000, maxW: 1400 },
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 8, speedGbps: 800, lanes: 8 })],
    });
    const lib = library({ devices: [sw], racks: [frame], variants: [aecSku, aocLowWattSku] });

    const withGroupAec: RackDesign = rackDesign({
      id: 'd1',
      name: 'Rack 1',
      templateId: frame.id,
      bomItems: { 'aec-800g': aecSku.id },
      placements: [
        {
          ...newPlacement('sw', sw.id, 'SW1', { kind: 'rack', position: 10, face: 'front' }),
          groupSettings: { osfp: { reach: 'AEC', cableId: 'aec-800g' } },
        },
      ],
      crossRack: [5, 6, 7, 8].map((idx) => ({ placementId: 'sw', portRef: `osfp/${idx}` })),
    });
    const designs = (id: string) => (id === withGroupAec.id ? withGroupAec : undefined);
    const baseRackM = computeRackMetrics(lib, withGroupAec);

    const makeCrossLayout = (mediaId: string, bomItems?: Record<string, string>): DcLayout => ({
      id: 'dc-delta',
      name: 'DC Delta',
      colos: [
        {
          id: 'colo-1',
          name: 'C01',
          x: 0,
          y: 0,
          room: { widthMm: 20000, depthMm: 20000 },
          whitespace: { x: 1000, y: 1000, widthMm: 18000, depthMm: 18000 },
          doors: [],
          aisles: [{ id: 'hot1', kind: 'hot', widthMm: 1200 }],
          rows: [
            { id: 'r1', name: 'Row 1', tileCount: 10, tileWidthMm: 600, tileDepthMm: 1200, frontFacing: 'west', powerBudgetKw: 50 },
            { id: 'r2', name: 'Row 2', tileCount: 10, tileWidthMm: 600, tileDepthMm: 1200, frontFacing: 'east', powerBudgetKw: 50 },
          ],
          sequence: ['r1', 'hot1', 'r2'],
          trays: [{ id: 't1', kind: 'data', widthMm: 300, overId: 'hot1' }],
          facilities: [],
        },
      ],
      assignments: [
        { id: 'a1', designId: withGroupAec.id, rowId: 'r1', startTile: 0, label: 'R1' },
        { id: 'a2', designId: withGroupAec.id, rowId: 'r2', startTile: 0, label: 'R2' },
      ],
      crossCables: [5, 6, 7, 8].map((idx, i) => ({
        id: `xc${i + 1}`,
        mediaId,
        from: [{ assignmentId: 'a1', placementId: 'sw', portRef: `osfp/${idx}` }],
        to: [{ assignmentId: 'a2', placementId: 'sw', portRef: `osfp/${idx}` }],
      })),
      bomItems,
    });

    const dacLayout = makeCrossLayout('dac-800g');
    const dacDelta = crossCablePowerByAssignment(lib, designs, dacLayout);
    expect(dacDelta.get('a1')).toBe(-36);
    expect(dacDelta.get('a2')).toBe(-36);
    expect(computeDcMetrics(lib, designs, dacLayout).typicalW).toBe(2 * (baseRackM.typicalW - 36));

    const genericAocLayout = makeCrossLayout('aoc-800g');
    expect(crossCablePowerByAssignment(lib, designs, genericAocLayout).get('a1')).toBe(-36);

    const len = crossPairLengths(lib, designs, genericAocLayout).get('a1|a2')!;
    const lowWattLayout = makeCrossLayout('aoc-800g', { [`aoc-800g@${len}`]: aocLowWattSku.id });
    const lowDelta = crossCablePowerByAssignment(lib, designs, lowWattLayout);
    expect(lowDelta.get('a1')).toBe(-12);
    expect(lowDelta.get('a2')).toBe(-12);
    expect(computeDcMetrics(lib, designs, lowWattLayout).typicalW).toBe(2 * (baseRackM.typicalW - 12));
  });
});

describe('coloPairTraces obstacle-free campus routing', () => {
  function segmentEntersColoInterior(
    p0: { x: number; y: number },
    p1: { x: number; y: number },
    colo: Colo,
  ): boolean {
    const xMin = colo.x + 1;
    const xMax = colo.x + colo.room.widthMm - 1;
    const yMin = colo.y + 1;
    const yMax = colo.y + colo.room.depthMm - 1;
    const dx = p1.x - p0.x;
    const dy = p1.y - p0.y;
    let t0 = 0;
    let t1 = 1;
    const checks: readonly [number, number][] = [
      [-dx, p0.x - xMin],
      [dx, xMax - p0.x],
      [-dy, p0.y - yMin],
      [dy, yMax - p0.y],
    ];
    for (const [p, q] of checks) {
      if (Math.abs(p) < 1e-9) {
        if (q < 0) return false;
        continue;
      }
      const r = q / p;
      if (p < 0) {
        if (r > t1) return false;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return false;
        if (r < t1) t1 = r;
      }
    }
    return t0 <= t1;
  }

  it('routes blocked cross-colo pairs through corridors in 2x3, 3x4, and touching-colo grids without entering any colo interior', () => {
    const frame = rackFrame({ id: 'net-42ru' });
    const sw = device({
      id: 'sw-800',
      category: 'switch',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 12, speedGbps: 800, lanes: 8 })],
    });
    const lib = library({ devices: [sw], racks: [frame] });

    const swRackBase = rackDesign({
      id: 'campus-sw-rack',
      name: 'Campus Switch Rack',
      templateId: frame.id,
      abbr: 'CSR',
      placements: [newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 20, face: 'front' })],
    });
    const swRack: RackDesign = {
      ...swRackBase,
      crossRack: toggleCrossRack(
        swRackBase,
        Array.from({ length: 12 }, (_, idx) => ({ placementId: 'sw1', portRef: `osfp/${idx + 1}`, connector: 1 })),
        lib,
      ).crossRack,
    };
    const designs = (id: string) => (id === swRack.id ? swRack : undefined);

    const assertZeroCrossings = (layout: DcLayout) => {
      const pairs = coloPairTraces(lib, designs, layout);
      for (const pair of pairs) {
        expect(pair.points.length).toBeGreaterThanOrEqual(2);
        for (let i = 1; i < pair.points.length; i++) {
          const p0 = pair.points[i - 1]!;
          const p1 = pair.points[i]!;
          for (const colo of layout.colos) {
            expect(segmentEntersColoInterior(p0, p1, colo)).toBe(false);
          }
        }
      }
      return pairs;
    };

    const buildGridLayout = (id: string, name: string, rows: number, cols: number): DcLayout => {
      const colos: Colo[] = [];
      let idx = 1;
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const cid = `colo-${idx}`;
          const cname = `C${String(idx).padStart(2, '0')}`;
          const rid = `row-${idx}`;
          colos.push({
            ...newColo(cid, cname, c * (20_000 + COLO_GAP_MM), r * (16_000 + COLO_GAP_MM)),
            rows: [{ ...newRow(rid, 'R01'), tileCount: 8 }],
            sequence: [rid],
          });
          idx++;
        }
      }
      let dc: DcLayout = { ...newLayout(id, name), colos };
      for (let i = 1; i <= rows * cols; i++) {
        dc = assignTiles(lib, designs, dc, [{ rowId: `row-${i}`, tile: 0 }], swRack.id).layout;
      }
      return dc;
    };

    const wirePair = (dc: DcLayout, aIdx: number, portA: number, bIdx: number, portB: number, cableId: string): DcLayout => {
      const ra = dc.assignments.find((a) => a.rowId === `row-${aIdx}`)!;
      const rb = dc.assignments.find((a) => a.rowId === `row-${bIdx}`)!;
      const planned = planCrossCables(
        lib,
        designs,
        dc,
        [{ assignmentId: ra.id, placementId: 'sw1', portRef: `osfp/${portA}` }],
        [{ assignmentId: rb.id, placementId: 'sw1', portRef: `osfp/${portB}` }],
        'aoc-800g',
      );
      expect(planned.error).toBeUndefined();
      return { ...dc, crossCables: [...(dc.crossCables ?? []), { id: cableId, ...planned.cables[0]! }] };
    };

    let dc2x3 = buildGridLayout('dc-2x3', 'Campus 2x3', 2, 3);
    dc2x3 = wirePair(dc2x3, 4, 1, 6, 1, 'xc-4-6');
    dc2x3 = wirePair(dc2x3, 1, 1, 6, 2, 'xc-1-6');
    dc2x3 = wirePair(dc2x3, 1, 2, 3, 1, 'xc-1-3');
    const pairs2x3 = assertZeroCrossings(dc2x3);
    expect(pairs2x3.find((p) => p.key === 'colo-4|colo-6')!.points.every((pt) => pt.y >= 16_000)).toBe(true);
    expect(pairs2x3.find((p) => p.key === 'colo-1|colo-6')!.points.some((pt) => pt.y > 16_000 && pt.y < 19_000)).toBe(true);

    let dc3x4 = buildGridLayout('dc-3x4', 'Campus 3x4', 3, 4);
    dc3x4 = wirePair(dc3x4, 5, 1, 7, 1, 'xc-5-7');
    dc3x4 = wirePair(dc3x4, 6, 1, 8, 1, 'xc-6-8');
    dc3x4 = wirePair(dc3x4, 2, 1, 10, 1, 'xc-2-10');
    dc3x4 = wirePair(dc3x4, 1, 1, 12, 1, 'xc-1-12');
    dc3x4 = wirePair(dc3x4, 2, 2, 6, 2, 'xc-2-6');
    const pairs3x4 = assertZeroCrossings(dc3x4);

    const y57 = pairs3x4.find((p) => p.key === 'colo-5|colo-7')!.points[1]!.y;
    const y68 = pairs3x4.find((p) => p.key === 'colo-6|colo-8')!.points[1]!.y;
    expect(y57).toBeGreaterThan(16_000);
    expect(y57).toBeLessThan(19_000);
    expect(y68).toBeGreaterThan(16_000);
    expect(y68).toBeLessThan(19_000);
    expect(y57).not.toBe(y68);

    const x210 = pairs3x4.find((p) => p.key === 'colo-2|colo-10')!.points[1]!.x;
    expect(x210).toBeGreaterThan(20_000);
    expect(x210).toBeLessThan(23_000);
    expect(pairs3x4.find((p) => p.key === 'colo-1|colo-12')!.points.length).toBeGreaterThanOrEqual(4);

    let dcTouching: DcLayout = {
      ...newLayout('dc-touch', 'Touching Colos'),
      colos: [
        { ...newColo('colo-1', 'C01', 0, 19_000), rows: [{ ...newRow('rt-1', 'R01'), tileCount: 8 }], sequence: ['rt-1'] },
        { ...newColo('colo-2', 'C02', 20_000, 19_000), rows: [{ ...newRow('rt-2', 'R01'), tileCount: 8 }], sequence: ['rt-2'] },
        { ...newColo('colo-3', 'C03', 20_000, 0), rows: [{ ...newRow('rt-3', 'R01'), tileCount: 8 }], sequence: ['rt-3'] },
        { ...newColo('colo-4', 'C04', 20_000, 38_000), rows: [{ ...newRow('rt-4', 'R01'), tileCount: 8 }], sequence: ['rt-4'] },
      ],
    };
    for (let i = 1; i <= 4; i++) {
      dcTouching = assignTiles(lib, designs, dcTouching, [{ rowId: `rt-${i}`, tile: 0 }], swRack.id).layout;
    }
    const rT3 = dcTouching.assignments.find((a) => a.rowId === 'rt-3')!;
    const rT4 = dcTouching.assignments.find((a) => a.rowId === 'rt-4')!;
    const touchPlan = planCrossCables(
      lib,
      designs,
      dcTouching,
      [{ assignmentId: rT3.id, placementId: 'sw1', portRef: 'osfp/1' }],
      [{ assignmentId: rT4.id, placementId: 'sw1', portRef: 'osfp/1' }],
      'aoc-800g',
    );
    dcTouching = { ...dcTouching, crossCables: [{ id: 'xc-touch', ...touchPlan.cables[0]! }] };
    const touchPairs = assertZeroCrossings(dcTouching);
    expect(touchPairs[0]!.points.some((pt) => pt.x === 20_000)).toBe(false);
  });
});

describe('cross-rack cable planning and BOM deduction', () => {
  it('plans breakout DAC and backward-compatible cage DAC across racks and deducts shared unwired port cables', () => {
    const frame = rackFrame({ id: 'rack-48', units: 48 });
    const qsfpddSwitch = device({
      id: 'sw-qsfpdd',
      ports: [
        portGroup({
          id: 'qsfpdd',
          formFactor: 'QSFP-DD',
          count: 4,
          speedGbps: 400,
          lanes: 8,
          breakoutModes: ['1x400G', '2x200G'],
        }),
      ],
    });
    const qsfp28Switch = device({
      id: 'sw-qsfp28',
      ports: [portGroup({ id: 'qsfp28', formFactor: 'QSFP28', count: 4, speedGbps: 100, lanes: 4 })],
    });
    const qsfp56Server = device({
      id: 'srv-qsfp56',
      category: 'server',
      height: { units: 2 },
      ports: [portGroup({ id: 'nic', formFactor: 'QSFP56', count: 2, speedGbps: 200, lanes: 4 })],
    });
    const qsfp112Tray = device({
      id: 'tray-qsfp112',
      category: 'server',
      ports: [
        portGroup({
          id: 'fe',
          formFactor: 'QSFP112',
          count: 4,
          speedGbps: 400,
          lanes: 4,
          breakoutModes: ['1x400G', '1x200G', '1x100G'],
        }),
      ],
    });
    const lib = library({
      devices: [qsfpddSwitch, qsfp28Switch, qsfp56Server, qsfp112Tray],
      racks: [frame],
    });

    const rackSw = rackDesign({
      id: 'r-sw',
      name: 'Switch Rack',
      templateId: frame.id,
      placements: [
        {
          ...newPlacement('sw1', qsfpddSwitch.id, 'SW1', { kind: 'rack', position: 42, face: 'front' }),
          groupSettings: { qsfpdd: { mode: '2x200G', reach: '' } },
        },
        newPlacement('sw2', qsfp28Switch.id, 'SW2', { kind: 'rack', position: 44, face: 'front' }),
      ],
      crossRack: [
        { placementId: 'sw1', portRef: 'qsfpdd/1' },
        { placementId: 'sw2', portRef: 'qsfp28/1' },
      ],
    });

    const rackSrv = rackDesign({
      id: 'r-srv',
      name: 'Server Rack',
      templateId: frame.id,
      placements: [
        {
          ...newPlacement('srv1', qsfp56Server.id, 'SRV1', { kind: 'rack', position: 10, face: 'front' }),
          groupSettings: { nic: { reach: 'DAC', cableId: 'dac-400g-qsfpdd-2x200g' } },
        },
        {
          ...newPlacement('srv2', qsfp112Tray.id, 'SRV2', { kind: 'rack', position: 14, face: 'front' }),
          groupSettings: { fe: { mode: '1x100G', reach: 'DAC', cableId: 'dac-100g' } },
        },
      ],
      crossRack: [
        { placementId: 'srv1', portRef: 'nic/1' },
        { placementId: 'srv1', portRef: 'nic/2' },
        { placementId: 'srv2', portRef: 'fe/1' },
      ],
    });

    const srvBom = buildRackBom(lib, rackSrv);
    expect(srvBom.find((l) => l.key === 'portcable:dac-400g-qsfpdd-2x200g')?.qty).toBe(1);
    expect(srvBom.find((l) => l.key === 'portcable:dac-100g')?.qty).toBe(4);
    const srvTreeLines = treeLines(buildRackBomTree(lib, rackSrv));
    expect(srvTreeLines.find((l) => l.itemTypeId === 'dac-400g-qsfpdd-2x200g')?.qty).toBe(1);

    const designs = (id: string) => (id === rackSw.id ? rackSw : id === rackSrv.id ? rackSrv : undefined);
    const layout = {
      ...withColo(newLayout('dc1', 'Hall 1'), {
        rows: [
          {
            id: 'r1',
            name: 'Row 1',
            tileCount: 8,
            tileWidthMm: 600,
            tileDepthMm: 1200,
            powerBudgetKw: 200,
            frontFacing: 'east' as const,
          },
        ],
        sequence: ['r1'],
      }),
      assignments: [
        { id: 'a-sw', rowId: 'r1', startTile: 0, designId: rackSw.id, label: 'Row1-01' },
        { id: 'a-srv', rowId: 'r1', startTile: 1, designId: rackSrv.id, label: 'Row1-02' },
      ],
    };

    const xSwQdd1 = { assignmentId: 'a-sw', placementId: 'sw1', portRef: 'qsfpdd/1' };
    const xSrvNic1 = { assignmentId: 'a-srv', placementId: 'srv1', portRef: 'nic/1' };
    const xSrvNic2 = { assignmentId: 'a-srv', placementId: 'srv1', portRef: 'nic/2' };
    const xSrv2Fe1 = { assignmentId: 'a-srv', placementId: 'srv2', portRef: 'fe/1' };
    const xSw2P1 = { assignmentId: 'a-sw', placementId: 'sw2', portRef: 'qsfp28/1' };

    expect(applicableCrossCables(lib, designs, layout, [xSwQdd1], [xSrvNic1, xSrvNic2]).map((c) => c.id)).toEqual([
      'dac-400g-qsfpdd-2x200g',
    ]);
    expect(applicableCrossCables(lib, designs, layout, [xSrvNic1, xSrvNic2], [xSwQdd1]).map((c) => c.id)).toEqual([
      'dac-400g-qsfpdd-2x200g',
    ]);
    expect(applicableCrossCables(lib, designs, layout, [xSrv2Fe1], [xSw2P1]).map((c) => c.id)).toEqual([
      'aoc-100g',
      'dac-100g',
    ]);

    const crossBreakout = planCrossCables(lib, designs, layout, [xSrvNic1, xSrvNic2], [xSwQdd1], 'dac-400g-qsfpdd-2x200g');
    expect(crossBreakout.error).toBeUndefined();
    expect(crossBreakout.cables).toEqual([
      { mediaId: 'dac-400g-qsfpdd-2x200g', from: [xSwQdd1], to: [xSrvNic1, xSrvNic2] },
    ]);

    const crossDac100 = planCrossCables(lib, designs, layout, [xSrv2Fe1], [xSw2P1], 'dac-100g');
    expect(crossDac100.error).toBeUndefined();
    expect(crossDac100.cables).toHaveLength(1);

    const wiredLayout = {
      ...layout,
      crossCables: [
        { id: 'xc1', ...crossBreakout.cables[0]! },
        { id: 'xc2', ...crossDac100.cables[0]! },
      ],
    };
    const dcBom = buildDcBom(lib, designs, wiredLayout);
    expect(dcBom.find((l) => l.key === 'portcable:dac-400g-qsfpdd-2x200g')).toBeUndefined();
    expect(dcBom.find((l) => l.key === 'portcable:dac-100g')?.qty).toBe(3);
    expect(dcBom.filter((l) => l.notes.includes('cross-rack')).map((l) => [l.itemTypeId, l.qty])).toEqual([
      ['dac-100g', 1],
      ['dac-400g-qsfpdd-2x200g', 1],
    ]);
  });

  it('keeps compatible cables selectable on count mismatch or occupied ports and supports reverse asymmetric shuffles', () => {
    const frame = rackFrame({ id: 'rack-42', units: 42 });
    const qsfp28Switch = device({
      id: 'sw-q28',
      ports: [portGroup({ id: 'qsfp28', formFactor: 'QSFP28', count: 8, speedGbps: 100, lanes: 4 })],
    });
    const osfpSwitch = device({
      id: 'sw-osfp',
      ports: [
        portGroup({
          id: 'osfp',
          formFactor: 'OSFP',
          count: 4,
          speedGbps: 800,
          lanes: 8,
          breakoutModes: ['2x400G'],
        }),
      ],
      breakoutProfiles: [
        { id: 'all-2x400g', name: '2x400G', groupDefaults: { osfp: { mode: '2x400G', reach: '2xDR4' } }, overrides: {} },
      ],
    });
    const lib = library({ devices: [qsfp28Switch, osfpSwitch], racks: [frame] });

    const markedCross = rackDesign({
      id: 'd-q28',
      templateId: frame.id,
      placements: [newPlacement('sw2', qsfp28Switch.id, 'SW2', { kind: 'rack', position: 2, face: 'front' })],
      crossRack: [1, 2, 3, 4].map((i) => ({ placementId: 'sw2', portRef: `qsfp28/${i}` })),
    });
    const lookup = (id: string) => (id === markedCross.id ? markedCross : undefined);
    const rowRes = addRowAfter(newLayout('dc-q28', 'Hall 1'));
    const assigned = assignTiles(
      lib,
      lookup,
      rowRes.layout,
      [
        { rowId: rowRes.id!, tile: 0 },
        { rowId: rowRes.id!, tile: 3 },
      ],
      markedCross.id,
    ).layout;
    const [rA, rB] = assigned.assignments;
    const xEnd = (assignmentId: string, idx: number) => ({
      assignmentId,
      placementId: 'sw2',
      portRef: `qsfp28/${idx}`,
    });

    expect(
      applicableCrossCables(lib, lookup, assigned, [xEnd(rA!.id, 1), xEnd(rA!.id, 2)], [xEnd(rB!.id, 1)]).map(
        (m) => m.id,
      ),
    ).toEqual(['aoc-100g', 'dac-100g']);
    expect(
      planCrossCables(lib, lookup, assigned, [xEnd(rA!.id, 1), xEnd(rA!.id, 2)], [xEnd(rB!.id, 1)], 'aoc-100g').error,
    ).toBe('2 cable(s) on A but 1 on B');

    const withCrossCable: DcLayout = {
      ...assigned,
      crossCables: [{ id: 'xc1', mediaId: 'aoc-100g', from: [xEnd(rA!.id, 1)], to: [xEnd(rB!.id, 1)] }],
    };
    expect(
      applicableCrossCables(lib, lookup, withCrossCable, [xEnd(rA!.id, 1), xEnd(rA!.id, 2)], [xEnd(rB!.id, 2)]).map(
        (m) => m.id,
      ),
    ).toEqual(['aoc-100g', 'dac-100g']);
    expect(
      planCrossCables(lib, lookup, withCrossCable, [xEnd(rA!.id, 1), xEnd(rA!.id, 2)], [xEnd(rB!.id, 2)], 'aoc-100g')
        .error,
    ).toBe('qsfp28/1 already has a cable');

    const mpoCross = rackDesign({
      id: 'd-mpo',
      templateId: frame.id,
      placements: [
        {
          ...newPlacement('a', osfpSwitch.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
          breakoutProfileId: 'all-2x400g',
        },
      ],
      crossRack: [1, 2, 3, 4].map((i) => ({ placementId: 'a', portRef: `osfp/${i}`, connector: 1 })),
    });
    const mpoLookup = (id: string) => (id === mpoCross.id ? mpoCross : undefined);
    const mpoLayout: DcLayout = {
      ...assigned,
      assignments: assigned.assignments.map((a) => ({ ...a, designId: mpoCross.id })),
    };
    const revShuffle = planCrossCables(
      lib,
      mpoLookup,
      mpoLayout,
      [1, 2].map((i) => ({ assignmentId: rA!.id, placementId: 'a', portRef: `osfp/${i}`, connector: 1 })),
      [1, 2, 3, 4].map((i) => ({ assignmentId: rB!.id, placementId: 'a', portRef: `osfp/${i}`, connector: 1 })),
      'mpo8-4x2-shuffle-smf',
    );
    expect(revShuffle.error).toBeUndefined();
    expect(revShuffle.cables).toHaveLength(1);
  });
});

describe('cross-rack cabling', () => {
  const swOsfp = device({
    id: 'sw-osfp',
    ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', heatSink: 'IHS', count: 8, speedGbps: 800, lanes: 8, breakoutModes: ['1x800G', '2x400G'] })],
  });
  const swQsfpdd = device({
    id: 'sw-qsfpdd',
    ports: [portGroup({ id: 'qsfpdd', formFactor: 'QSFP-DD', count: 8, speedGbps: 400, lanes: 8, breakoutModes: ['1x400G', '4x100G'] })],
  });
  const lib = library({ devices: [swOsfp, swQsfpdd] });

  it('flags cross-rack cables exceeding maxLengthM, consolidates duplicates, and clears on longer-reach cables', () => {
    const rack = rackDesign({
      id: 'net-42',
      templateId: 'network-42ru-600',
      placements: [newPlacement('sw1', swOsfp.id, 'SW1', { kind: 'rack', position: 20, face: 'front' })],
    });
    rack.crossRack = toggleCrossRack(
      rack,
      [{ placementId: 'sw1', portRef: 'osfp/3' }, { placementId: 'sw1', portRef: 'osfp/4' }],
      lib,
    ).crossRack;

    const designs = (id: string) => (id === rack.id ? rack : undefined);
    const baseRow = addRowAfter(newLayout('dc-1', 'Hall 1'));
    const rowId = baseRow.id!;
    const layout: DcLayout = {
      ...withColo(baseRow.layout, {
        rows: baseRow.layout.colos[0]!.rows.map((r) => (r.id === rowId ? { ...r, tileCount: 20 } : r)),
      }),
      assignments: [
        { id: 'r2', rowId, startTile: 1, designId: rack.id, label: 'Row1-02' },
        { id: 'r16', rowId, startTile: 15, designId: rack.id, label: 'Row1-16' },
      ],
    };

    expect(estimateRackPairLengthM(lib, designs, layout, 'r2', 'r16')).toBe(13);
    const planned = planCrossCables(
      lib,
      designs,
      layout,
      [{ assignmentId: 'r2', placementId: 'sw1', portRef: 'osfp/3' }],
      [{ assignmentId: 'r16', placementId: 'sw1', portRef: 'osfp/3' }],
      'dac-800g',
    );
    expect(planned.error).toBeUndefined();

    const wired: DcLayout = { ...layout, crossCables: [{ id: 'xc-1', ...planned.cables[0]! }] };
    expect(crossCableWarnings(lib, designs, wired)).toEqual(['Row1-02 ↔ Row1-16: 800G OSFP DAC length 13 m exceeds max 2 m']);
    expect(computeDcMetrics(lib, designs, wired).warnings).toContain('Row1-02 ↔ Row1-16: 800G OSFP DAC length 13 m exceeds max 2 m');
    expect(crossTraces(lib, designs, wired)[0]?.hasOverLength).toBe(true);

    const dualDac: DcLayout = {
      ...wired,
      crossCables: [
        ...wired.crossCables!,
        {
          id: 'xc-2',
          mediaId: 'dac-800g',
          from: [{ assignmentId: 'r2', placementId: 'sw1', portRef: 'osfp/4' }],
          to: [{ assignmentId: 'r16', placementId: 'sw1', portRef: 'osfp/4' }],
        },
      ],
    };
    expect(crossCableWarnings(lib, designs, dualDac)).toEqual(['Row1-02 ↔ Row1-16: 2× 800G OSFP DAC length 13 m exceeds max 2 m']);

    const aocLayout: DcLayout = { ...layout, crossCables: [{ id: 'xc-aoc', ...planned.cables[0]!, mediaId: 'aoc-800g' }] };
    expect(crossCableWarnings(lib, designs, aocLayout)).toEqual([]);
    expect(crossTraces(lib, designs, aocLayout)[0]?.hasOverLength).toBeUndefined();
  });

  it('flags cross-rack fiber runs exceeding transceiver reachM and clears when upgraded to longer-reach optics', () => {
    const mmf12 = BUILTIN_CATALOG.cableMedia.find((c) => c.id === 'mpo12-mmf')!;
    const srOptic = BUILTIN_CATALOG.optics.find((o) => o.id === 'osfp-800g-2xsr4-ihs')!;
    const drOptic = BUILTIN_CATALOG.optics.find((o) => o.id === 'osfp-800g-2xdr4-ihs')!;

    const srRack = rackDesign({
      id: 'sr-rack',
      templateId: 'network-42ru-600',
      placements: [
        { ...newPlacement('sw1', swOsfp.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }), groupSettings: { osfp: { mode: '2x400G', reach: '2xSR4', opticId: srOptic.id } } },
      ],
    });
    srRack.crossRack = toggleCrossRack(
      srRack,
      [{ placementId: 'sw1', portRef: 'osfp/2', connector: 1 }, { placementId: 'sw1', portRef: 'osfp/2', connector: 2 }],
      lib,
    ).crossRack;

    const designs = (id: string) => (id === srRack.id ? srRack : undefined);
    const baseRow = addRowAfter(newLayout('dc-sr', 'Pod Hall'));
    const rowId = baseRow.id!;
    const wideHall: DcLayout = {
      ...withColo(baseRow.layout, {
        room: { widthMm: 20000, depthMm: 80000 },
        whitespace: { x: 2000, y: 2000, widthMm: 16000, depthMm: 75000 },
        rows: baseRow.layout.colos[0]!.rows.map((r) => (r.id === rowId ? { ...r, tileCount: 110 } : r)),
      }),
      assignments: [
        { id: 'r1', rowId, startTile: 0, designId: srRack.id, label: 'Row1-01' },
        { id: 'r2', rowId, startTile: 100, designId: srRack.id, label: 'Row1-101' },
      ],
    };
    const routeM = estimateRackPairLengthM(lib, designs, wideHall, 'r1', 'r2')!;
    expect(routeM).toBeGreaterThan(srOptic.reachM!);

    const planned = planCrossCables(
      lib,
      designs,
      wideHall,
      [{ assignmentId: 'r1', placementId: 'sw1', portRef: 'osfp/2', connector: 1 }, { assignmentId: 'r1', placementId: 'sw1', portRef: 'osfp/2', connector: 2 }],
      [{ assignmentId: 'r2', placementId: 'sw1', portRef: 'osfp/2', connector: 1 }, { assignmentId: 'r2', placementId: 'sw1', portRef: 'osfp/2', connector: 2 }],
      mmf12.id,
    );
    expect(planned.error).toBeUndefined();
    const wiredSr: DcLayout = { ...wideHall, crossCables: planned.cables.map((c, idx) => ({ id: `xc-${idx + 1}`, ...c })) };

    const expected = `Row1-01 ↔ Row1-101: 2× ${mmf12.name} length ${routeM} m exceeds ${srOptic.name} max reach ${srOptic.reachM} m`;
    expect(crossCableWarnings(lib, designs, wiredSr)).toEqual([expected]);
    expect(computeDcMetrics(lib, designs, wiredSr).warnings).toContain(expected);
    expect(crossTraces(lib, designs, wiredSr)[0]?.hasOverLength).toBe(true);

    const drRack: RackDesign = {
      ...srRack,
      placements: srRack.placements.map((p) => ({ ...p, groupSettings: { osfp: { mode: '2x400G', reach: '2xDR4+', opticId: drOptic.id } } })),
    };
    const wiredDr: DcLayout = { ...wideHall, crossCables: wiredSr.crossCables!.map((c) => ({ ...c, mediaId: 'mpo12-smf' })) };
    expect(crossCableWarnings(lib, (id) => (id === drRack.id ? drRack : undefined), wiredDr)).toEqual([]);
    expect(crossTraces(lib, (id) => (id === drRack.id ? drRack : undefined), wiredDr)[0]?.hasOverLength).toBeUndefined();
  });

  it('prunes cross-rack cables only when an endpoint reach change breaks fiber compatibility', () => {
    const mkRack = (id: string, reach: string, mode?: string) =>
      rackDesign({
        id,
        templateId: 'network-42ru-600',
        placements: [
          { ...newPlacement('sw', swQsfpdd.id, 'SW1', { kind: 'rack', position: 40, face: 'front' }), groupSettings: { qsfpdd: { reach, ...(mode ? { mode } : {}) } } },
        ],
        crossRack: [{ placementId: 'sw', portRef: 'qsfpdd/1', connector: 1 }],
      });
    const rB = mkRack('rb', 'DR4');
    const row = addRowAfter(newLayout('l', 'L'));
    const layout: DcLayout = {
      ...row.layout,
      assignments: [
        { id: 'a1', rowId: row.id!, startTile: 0, designId: 'ra', label: 'Row1-01' },
        { id: 'a2', rowId: row.id!, startTile: 1, designId: 'rb', label: 'Row1-02' },
      ],
      crossCables: [
        {
          id: 'xc-smf',
          mediaId: 'mpo12-smf',
          from: [{ assignmentId: 'a1', placementId: 'sw', portRef: 'qsfpdd/1', connector: 1 }],
          to: [{ assignmentId: 'a2', placementId: 'sw', portRef: 'qsfpdd/1', connector: 1 }],
        },
      ],
    };

    const rA4x100 = mkRack('ra', 'DR4', '4x100G');
    expect(pruneCrossCables((id) => (id === 'ra' ? rA4x100 : rB), layout, lib).crossCables).toHaveLength(1);
    const rAMmf = mkRack('ra', 'SR4');
    expect(pruneCrossCables((id) => (id === 'ra' ? rAMmf : rB), layout, lib).crossCables).toEqual([]);
  });

  it('places cross-rack connectors on their physical rack faces for rear-mounted and single-face side-element devices', () => {
    const base = BUILTIN_CATALOG.racks.find((r) => r.id === 'network-48ru-600-sidepods')!;
    const holderFront = { ...newSideElement('holder-l', 'patch-panel-holder', 'left', { depthMm: 1200, units: 48 }), faces: 'front' as const };
    const customRack = rackFrame({
      ...structuredClone(base),
      id: 'rack-mixed-orientations',
      kind: 'server',
      sideElements: [
        ...base.sideElements.map((el) => {
          if (el.id === 'pdu-bay-l') return { ...el, faces: 'front' as const };
          if (el.id === 'pdu-bay-r') return { ...el, faces: 'rear' as const };
          return el;
        }),
        holderFront,
      ],
    });
    const repSrv = device({
      id: 'rep-srv',
      category: 'server',
      height: { units: 2 },
      repeatable: true,
      psus: { count: 2, inlet: 'C14', ratedW: 800 },
      ports: [portGroup({ id: 'qsfp28', formFactor: 'QSFP28', count: 2, speedGbps: 100, lanes: 4, face: 'front' })],
    });
    const passPanel = device({
      id: 'pp-pass',
      category: 'patch-panel',
      ports: [
        portGroup({
          id: 'mpo',
          formFactor: 'MPO-12',
          count: 4,
          speedGbps: 0,
          lanes: 12,
          cableGender: 'female',
          passThrough: { rearId: 'mpo-r', rearLabel: 'MPO (rear)', rearCableGender: 'female' },
        }),
      ],
    });
    const sidepodPanel = device({ ...passPanel, id: 'spp-pass', category: 'sidepod-patch-panel' });
    const pdu0u = device({
      id: 'pdu-0u',
      category: 'pdu',
      height: { units: 0 },
      ports: [portGroup({ id: 'bank-a', role: 'outlet', formFactor: 'C13', count: 6 })],
    });
    const faceLib = library({ devices: [repSrv, passPanel, sidepodPanel, pdu0u], racks: [customRack] });

    const baseDesign = rackDesign({
      id: 'd-mixed',
      templateId: customRack.id,
      placements: [
        { ...newPlacement('srv', repSrv.id, 'SRV1', { kind: 'rack', position: 1, face: 'rear' }), repeat: 2 },
        newPlacement('fh-rail', passPanel.id, 'FH1', { kind: 'rack', position: 45, face: 'rear' }),
        newPlacement('fh-holder', passPanel.id, 'FH2', { kind: 'side', elementId: 'holder-l', slot: 1 }),
        newPlacement('spp3', sidepodPanel.id, 'SPP3', { kind: 'side', elementId: 'sidepod-r', slot: 1 }),
        newPlacement('pdu-f', pdu0u.id, 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
        newPlacement('pdu-r', pdu0u.id, 'PDU2', { kind: 'side', elementId: 'pdu-bay-r', slot: 1 }),
      ],
    });
    const design: RackDesign = {
      ...baseDesign,
      crossRack: toggleCrossRack(
        baseDesign,
        [
          { placementId: 'srv', portRef: 'psu/1' },
          { placementId: 'srv@2', portRef: 'qsfp28/1', connector: 1 },
          { placementId: 'fh-rail', portRef: 'mpo-r/1', connector: 1 },
          { placementId: 'fh-holder', portRef: 'mpo-r/1', connector: 1 },
          { placementId: 'spp3', portRef: 'mpo/1', connector: 1 },
          { placementId: 'spp3', portRef: 'mpo-r/1', connector: 1 },
          { placementId: 'pdu-f', portRef: 'bank-a/1' },
          { placementId: 'pdu-r', portRef: 'bank-a/1' },
        ],
        faceLib,
      ).crossRack,
    };

    const byLabel = new Map(crossRackLayout(faceLib, design).map((d) => [d.placement.label, d.faces.map((f) => f.face)]));
    expect(byLabel.get('SRV1')).toEqual(['front']);
    expect(byLabel.get('SRV2')).toEqual(['rear']);
    expect(byLabel.get('FH1')).toEqual(['front']);
    expect(byLabel.get('FH2')).toEqual(['front']);
    expect(byLabel.get('SPP3')).toEqual(['front', 'rear']);
    expect(byLabel.get('PDU1')).toEqual(['front']);
    expect(byLabel.get('PDU2')).toEqual(['rear']);
  });
});

const layout: DcLayout = {
  id: 'l',
  name: 'L',
  assignments: [],
  colos: [
    {
      id: 'colo-1',
      name: 'C01',
      x: 0,
      y: 0,
      room: { widthMm: 20000, depthMm: 20000 },
      whitespace: { x: 1000, y: 1000, widthMm: 18000, depthMm: 18000 },
      facilities: [],
      doors: [],
      rows: [
        { id: 'r1', name: 'R1', tileCount: 10, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 0, frontFacing: 'west' },
        { id: 'r2', name: 'R2', tileCount: 10, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 0, frontFacing: 'east' },
      ],
      aisles: [{ id: 'h', kind: 'hot', widthMm: 1200 }],
      sequence: ['r1', 'h', 'r2'],
      trays: [
        { id: 't1', kind: 'data', widthMm: 300, overId: 'h' },
        { id: 't2', kind: 'data', widthMm: 300, floating: true, fromId: 'r1', toId: 'r2', y: 4000 },
        { id: 'p', kind: 'power', widthMm: 300, overId: 'h', offsetMm: 400 },
      ],
    },
  ],
};

describe('cross-rack cable routing and layout', () => {
  const plan = computeFloorPlan(layout);

  it('enters the nearest tray, follows it orthogonally, and exits nearest the destination', () => {
    const a = { x: 1600, y: 1300 };
    const b = { x: 4000, y: 6700 };
    const pts = crossRoute(layout, plan, a, b);
    expect(pts[0]).toEqual(a);
    expect(pts[pts.length - 1]).toEqual(b);
    for (let i = 1; i < pts.length; i++) {
      expect(pts[i]!.x === pts[i - 1]!.x || pts[i]!.y === pts[i - 1]!.y).toBe(true);
    }
    expect(pts.some((p) => p.x === 2800)).toBe(true);
  });

  it('enters the aisle tray beside the row even when a floating tray runs over the rack', () => {
    const pts = crossRoute(layout, plan, { x: 1600, y: 4150 }, { x: 4000, y: 9700 });
    expect(pts[1]).toEqual({ x: 2800, y: 4150 });
    expect(pts.every((p) => p.y === 4150 || p.x === 2800 || p.y === 9700)).toBe(true);
  });

  it('connects aisle trays through a perpendicular cross-aisle tray', () => {
    const l: DcLayout = withColo(layout, {
      rows: [
        ...layout.colos[0]!.rows,
        { id: 'r3', name: 'R3', tileCount: 10, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 0, frontFacing: 'west' },
      ],
      aisles: [
        { id: 'h', kind: 'hot', widthMm: 1200 },
        { id: 'c', kind: 'cold', widthMm: 1200 },
        { id: 'x', kind: 'cold', widthMm: 1800, cross: true },
      ],
      sequence: ['x', 'r1', 'h', 'r2', 'c', 'r3'],
      trays: [
        { id: 't1', kind: 'data', widthMm: 300, overId: 'h' },
        { id: 't3', kind: 'data', widthMm: 300, overId: 'c' },
        { id: 'tx', kind: 'data', widthMm: 300, overId: 'x' },
      ],
    });
    const p = computeFloorPlan(l);
    const xMid = 1000 + 1800 / 2;
    const pts = crossRoute(l, p, { x: 1600, y: 5000 }, { x: 6400, y: 5000 });
    expect(pts.some((q) => q.y === xMid && q.x === 2800)).toBe(true);
    expect(pts.some((q) => q.y === xMid && q.x === 5200)).toBe(true);
  });

  it('switches between floating and aisle trays at their crossing', () => {
    const withoutAisleTray = withColo(layout, { trays: layout.colos[0]!.trays.filter((t) => t.id !== 't1') });
    const pts = crossRoute(
      withColo(withoutAisleTray, {
        trays: [...withoutAisleTray.colos[0]!.trays, { id: 'tb', kind: 'data' as const, widthMm: 300, overId: 'h' }],
      }),
      plan,
      { x: 1600, y: 4150 },
      { x: 4000, y: 9700 },
    );
    expect(pts).toContainEqual({ x: 2800, y: 4150 });
  });

  it('falls back to a straight line when no trays exist', () => {
    const pts = crossRoute(withColo(layout, { trays: [] }), plan, { x: 0, y: 0 }, { x: 10, y: 10 });
    expect(pts).toEqual([{ x: 0, y: 0 }, { x: 10, y: 10 }]);
  });

  it('counts fibers from fiberCount or from end connector fiber specs', () => {
    expect(cableFibers({ fiberCount: 160 } as never)).toBe(160);
    expect(cableFibers({ ends: { a: { count: 2, connector: 'MPO-8', fibers: 8 } } } as never)).toBe(16);
  });

  it('lays out a patch-panel rear face right to left across all modules', () => {
    const housing = device({
      id: 'housing-mmc',
      category: 'patch-panel',
      ports: [1, 2, 3, 4].map((n) =>
        portGroup({
          id: `fm${n}`,
          label: `FM${n}`,
          formFactor: 'MMC-16',
          count: 10,
          speedGbps: 0,
          lanes: 16,
          cableGender: 'male',
          passThrough: { rearId: `rm${n}`, rearLabel: `RM${n}`, rearCableGender: 'female' },
        }),
      ),
    });
    const frame = rackFrame({ id: 'rack-1' });
    const lib = library({ devices: [housing], racks: [frame] });
    const design = rackDesign({
      id: 'd',
      name: 'D',
      abbr: 'D',
      templateId: frame.id,
      placements: [
        {
          id: 'fh',
          deviceId: housing.id,
          label: 'FH1',
          mount: { kind: 'rack', position: 1, face: 'front' },
          portSettings: {},
          groupSettings: {},
        },
      ],
      crossRack: [{ placementId: 'fh', portRef: 'rm2/1', connector: 1 }],
    });
    const [dev] = crossRackLayout(lib, design);
    expect(dev!.faces.map((f) => f.face)).toEqual(['rear']);
    expect(dev!.faces[0]!.groups.map((g) => [g.group.id, g.ports.size])).toEqual([
      ['rm4', 0],
      ['rm3', 0],
      ['rm2', 1],
      ['rm1', 0],
    ]);
  });

  it('clips a trace start to the rack edge instead of its centre', () => {
    const box = { x: 0, y: 0, widthMm: 1200, depthMm: 600 };
    expect(clipStart([{ x: 600, y: 300 }, { x: 2000, y: 300 }, { x: 2000, y: 5000 }], box)).toEqual([
      { x: 1200, y: 300 },
      { x: 2000, y: 300 },
      { x: 2000, y: 5000 },
    ]);
  });

  it('groups overlapping trace segments into shared run bundles', () => {
    const b = traceBundles([
      { key: 'p', points: [{ x: 0, y: 0 }, { x: 0, y: 1000 }, { x: 500, y: 1000 }] },
      { key: 'q', points: [{ x: 0, y: 400 }, { x: 0, y: 1000 }] },
      { key: 'r', points: [{ x: 0, y: 600 }, { x: 0, y: 2000 }] },
    ]);
    expect(b.map((x) => [x.a.y, x.b.y, x.keys.join('')])).toEqual([
      [400, 600, 'pq'],
      [600, 1000, 'pqr'],
    ]);
  });

  it('routes cross-row cables through wide pod aisle trays and falls back with clipped diagonals and warnings when unrouted', () => {
    const sw = device({
      id: 'sw-osfp',
      category: 'switch',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const frame = rackFrame({ id: 'net-42', units: 42 });
    const lib = library({ devices: [sw], racks: [frame] });
    const design = rackDesign({
      id: 'switch-rack',
      name: 'Switch Rack',
      templateId: frame.id,
      abbr: 'SW',
      placements: [
        {
          ...newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
          groupSettings: { osfp: { reach: 'AOC' } },
        },
      ],
    });
    design.crossRack = toggleCrossRack(
      design,
      [
        { placementId: 'sw1', portRef: 'osfp/1' },
        { placementId: 'sw1', portRef: 'osfp/2' },
      ],
      lib,
    ).crossRack;
    const designs = (id: string) => (id === design.id ? design : undefined);

    const buildPodHall = (coldAisleWidthMm: number, tileCount = 3) => {
      let l: DcLayout = withColo(newLayout('pod-hall', 'Pod Hall'), {
        room: { widthMm: 10000, depthMm: 10000 },
        whitespace: { x: 3000, y: 2000, widthMm: 6000, depthMm: 6000 },
      });
      const r1 = addRowAfter(l);
      l = r1.layout;
      const a1 = addAisleAfter(l, r1.id, false);
      l = a1.layout;
      l = addTrayOver(l, a1.id).layout;
      const r2 = addRowAfter(l, a1.id);
      l = r2.layout;
      const x1 = addAisleAfter(l, r2.id, true);
      l = x1.layout;
      const tx = addTrayOver(l, x1.id);
      l = tx.layout;
      const r3 = addRowAfter(l, x1.id);
      l = r3.layout;
      l = withColo(l, {
        rows: l.colos[0]!.rows.map((r) => ({ ...r, tileCount })),
        aisles: l.colos[0]!.aisles.map((a) => (a.id === a1.id ? { ...a, widthMm: coldAisleWidthMm } : a)),
      });
      l = assignTiles(
        lib,
        designs,
        l,
        [
          { rowId: r2.id, tile: 0 },
          { rowId: r3.id, tile: 0 },
        ],
        design.id,
      ).layout;
      const row2Rack = l.assignments.find((a) => a.rowId === r2.id)!;
      const row3Rack = l.assignments.find((a) => a.rowId === r3.id)!;
      const planned = planCrossCables(
        lib,
        designs,
        l,
        [{ assignmentId: row2Rack.id, placementId: 'sw1', portRef: 'osfp/1' }],
        [{ assignmentId: row3Rack.id, placementId: 'sw1', portRef: 'osfp/1' }],
        'aoc-800g',
      );
      expect(planned.error).toBeUndefined();
      l = { ...l, crossCables: [{ id: 'xc-1', ...planned.cables[0]! }] };
      return { layout: l, crossTrayId: tx.id!, row2RackId: row2Rack.id, row3RackId: row3Rack.id };
    };

    const narrow = buildPodHall(1200, 3);
    const narrowPlan = computeFloorPlan(narrow.layout);
    const narrowTraces = crossTraces(lib, designs, narrow.layout, narrowPlan);
    expect(narrowTraces).toHaveLength(1);
    expect(narrowTraces[0]!.unrouted).toBeUndefined();
    expect(narrowTraces[0]!.points.map((p) => `${p.x},${p.y}`).join(' ')).toBe(
      '5400,2300 4800,2300 4800,4700 3600,4700 3600,5600',
    );
    expect(crossPairLengths(lib, designs, narrow.layout, narrowPlan).get(narrowTraces[0]!.key)).toBe(10.5);

    const wide = buildPodHall(2400, 3);
    const widePlan = computeFloorPlan(wide.layout);
    const wideTraces = crossTraces(lib, designs, wide.layout, widePlan);
    expect(wideTraces).toHaveLength(1);
    expect(wideTraces[0]!.unrouted).toBeUndefined();
    expect(wideTraces[0]!.points.map((p) => `${p.x},${p.y}`).join(' ')).toBe(
      '6600,2300 5400,2300 5400,4700 3600,4700 3600,5600',
    );
    expect(hasRackPairTrayRoute(lib, designs, wide.layout, wide.row2RackId, wide.row3RackId, widePlan)).toBe(true);
    expect(estimateRackPairLengthM(lib, designs, wide.layout, wide.row2RackId, wide.row3RackId, widePlan)).toBe(11.5);
    expect(crossCableWarnings(lib, designs, wide.layout, widePlan)).toEqual([]);
    expect(computeDcMetrics(lib, designs, wide.layout).warnings).toEqual([]);
    const bom = buildDcBom(lib, designs, wide.layout);
    expect(bom.find((l) => l.notes.includes('cross-rack'))).toMatchObject({ item: '800G OSFP AOC 11.5 m', qty: 1, lengthM: 11.5 });
    expect(bomToCsv(bom)).toContain('800G OSFP AOC 11.5 m,Cable,Generic 800G OSFP AOC,1,');

    const singleTile = buildPodHall(2400, 1);
    const singleTileTraces = crossTraces(lib, designs, singleTile.layout, computeFloorPlan(singleTile.layout));
    expect(singleTileTraces[0]!.unrouted).toBeUndefined();
    expect(singleTileTraces[0]!.points.some((p) => p.x === 5400 && p.y === 3500)).toBe(true);

    expect(
      clipStart(
        [
          { x: 7200, y: 2300 },
          { x: 3600, y: 5900 },
        ],
        { x: 6600, y: 2000, widthMm: 1200, depthMm: 600 },
      ),
    ).toEqual([
      { x: 6900, y: 2600 },
      { x: 3600, y: 5900 },
    ]);

    const disconnectedLayout: DcLayout = withColo(wide.layout, {
      trays: wide.layout.colos[0]!.trays.filter((t) => t.id !== wide.crossTrayId),
    });
    const discPlan = computeFloorPlan(disconnectedLayout);
    expect(hasRackPairTrayRoute(lib, designs, disconnectedLayout, wide.row2RackId, wide.row3RackId, discPlan)).toBe(false);
    const discTraces = crossTraces(lib, designs, disconnectedLayout, discPlan);
    expect(discTraces).toHaveLength(1);
    expect(discTraces[0]!.unrouted).toBe(true);
    expect(discTraces[0]!.points).toEqual([
      { x: 6900, y: 2600 },
      { x: 3900, y: 5600 },
    ]);
    expect(estimateRackPairLengthM(lib, designs, disconnectedLayout, wide.row2RackId, wide.row3RackId, discPlan)).toBe(11);
    const discBom = buildDcBom(lib, designs, disconnectedLayout);
    expect(discBom.find((l) => l.notes.includes('cross-rack'))).toMatchObject({ item: '800G OSFP AOC 11 m', qty: 1, lengthM: 11 });
    expect(bomToCsv(discBom)).toContain('800G OSFP AOC 11 m,Cable,Generic 800G OSFP AOC,1,');

    const expectedWarn = 'C01-Row2-01 ↔ C01-Row3-01: no connected data tray route (1 cable, 11 m direct fallback)';
    expect(crossCableWarnings(lib, designs, disconnectedLayout, discPlan)).toEqual([expectedWarn]);
    expect(computeDcMetrics(lib, designs, disconnectedLayout).warnings).toContain(expectedWarn);

    const sameRowLayout: DcLayout = {
      ...withColo(disconnectedLayout, { trays: [] }),
      assignments: [
        disconnectedLayout.assignments.find((a) => a.id === wide.row2RackId)!,
        {
          id: 'r2-tile3',
          rowId: disconnectedLayout.assignments.find((a) => a.id === wide.row2RackId)!.rowId,
          startTile: 2,
          designId: design.id,
          label: 'Row2-03',
        },
      ],
      crossCables: [
        {
          id: 'xc-same-row',
          mediaId: 'aoc-800g',
          from: [{ assignmentId: wide.row2RackId, placementId: 'sw1', portRef: 'osfp/1' }],
          to: [{ assignmentId: 'r2-tile3', placementId: 'sw1', portRef: 'osfp/1' }],
        },
      ],
    };
    expect(crossTraces(lib, designs, sameRowLayout)[0]!.unrouted).toBeUndefined();
    expect(crossCableWarnings(lib, designs, sameRowLayout)).toEqual([]);
  });

  it('keeps port-attached breakout cable deductions and cableFibers invariant when asymmetric cable ends are swapped', () => {
    const speedBreakoutAec: CableMedia = {
      id: 'aec-800g-2x400g-custom',
      name: '800G to 2x400G OSFP Breakout AEC',
      type: 'aec',
      mapping: 'straight',
      color: '#ec4899',
      speedGbps: 800,
      powerWPerEnd: 50,
      ends: {
        a: { count: 1, connector: 'OSFP' },
        b: { count: 2, connector: 'OSFP' },
      },
    };
    const sw800Dev = device({
      id: 'sw-800',
      category: 'switch',
      power: { typicalW: 1600, maxW: 2800 },
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const leaf400Dev = device({
      id: 'sw-400',
      category: 'switch',
      power: { typicalW: 1600, maxW: 2800 },
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 4, speedGbps: 400, lanes: 4 })],
      breakoutProfiles: [],
    });
    const frame = rackFrame({ id: 'net-42', units: 42 });

    const sw800Rack = rackDesign({
      id: 'sw-800-rack',
      name: 'SW 800G Rack',
      templateId: frame.id,
      abbr: 'S800',
      placements: [
        {
          ...newPlacement('sw', sw800Dev.id, 'SW', { kind: 'rack', position: 10, face: 'front' }),
          portSettings: {
            'osfp/1': { reach: 'AEC', cableId: speedBreakoutAec.id },
            'osfp/2': { reach: 'AEC', cableId: speedBreakoutAec.id },
          },
        },
      ],
      crossRack: [{ placementId: 'sw', portRef: 'osfp/1' }],
    });
    const leafRack = rackDesign({
      id: 'leaf-400-rack',
      name: 'Leaf 400G Rack',
      templateId: frame.id,
      abbr: 'L400',
      placements: [
        {
          ...newPlacement('lf', leaf400Dev.id, 'LF', { kind: 'rack', position: 10, face: 'front' }),
          groupSettings: { osfp: { reach: 'AEC', cableId: speedBreakoutAec.id } },
        },
      ],
      crossRack: [
        { placementId: 'lf', portRef: 'osfp/1' },
        { placementId: 'lf', portRef: 'osfp/2' },
      ],
    });
    const designs = (id: string) => (id === sw800Rack.id ? sw800Rack : id === leafRack.id ? leafRack : undefined);
    const l: DcLayout = {
      ...withColo(newLayout('dc-deduct', 'Deduct Hall'), {
        rows: [{ id: 'r1', name: 'Row1', tileCount: 6, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 100, frontFacing: 'east' }],
        sequence: ['r1'],
      }),
      assignments: [
        { id: 'a-800', rowId: 'r1', startTile: 0, designId: sw800Rack.id, label: 'Row1-01' },
        { id: 'a-400', rowId: 'r1', startTile: 1, designId: leafRack.id, label: 'Row1-02' },
      ],
      crossCables: [
        {
          id: 'xc-brk',
          mediaId: speedBreakoutAec.id,
          from: [{ assignmentId: 'a-800', placementId: 'sw', portRef: 'osfp/1' }],
          to: [
            { assignmentId: 'a-400', placementId: 'lf', portRef: 'osfp/1' },
            { assignmentId: 'a-400', placementId: 'lf', portRef: 'osfp/2' },
          ],
        },
      ],
    };

    const swappedAec: CableMedia = {
      ...speedBreakoutAec,
      ends: { a: { count: 2, connector: 'OSFP' }, b: { count: 1, connector: 'OSFP' } },
    };
    for (const media of [speedBreakoutAec, swappedAec]) {
      const lib = library({ devices: [sw800Dev, leaf400Dev], racks: [frame], cableMedia: [media] });
      const dcM = computeDcMetrics(lib, designs, l);
      const bom = buildDcBom(lib, designs, l);
      expect(dcM.typicalW).toBe(3500);
      expect(bom.reduce((sum, line) => sum + lineTotalW(line), 0)).toBe(3500);
      expect(bom.find((line) => line.key === `portcable:${speedBreakoutAec.id}`)?.qty).toBe(1);
      expect(bom.find((line) => line.key.startsWith(`xcable:${speedBreakoutAec.id}@`))?.qty).toBe(1);
      expect(crossCablePowerByAssignment(lib, designs, l).size).toBe(0);
    }

    const asymFiberForward: CableMedia = {
      id: 'asym-fiber',
      name: 'Asym Harness',
      type: 'fiber-sm',
      mapping: 'straight',
      color: '#38bdf8',
      ends: {
        a: { count: 1, connector: 'MMC-16', fibers: 16, gender: 'male' },
        b: { count: 1, connector: 'MPO-8', fibers: 8, gender: 'female' },
      },
    };
    const asymFiberSwapped: CableMedia = {
      ...asymFiberForward,
      ends: { a: asymFiberForward.ends.b, b: asymFiberForward.ends.a },
    };
    const defaultFiberBreakout: CableMedia = {
      id: 'default-fiber-brk',
      name: 'Default LC Breakout',
      type: 'fiber-sm',
      mapping: 'straight',
      color: '#38bdf8',
      ends: {
        a: { count: 4, connector: 'LC' },
        b: { count: 1, connector: 'MPO-12', fibers: 8, gender: 'female' },
      },
    };
    expect(cableFibers(asymFiberForward)).toBe(8);
    expect(cableFibers(asymFiberSwapped)).toBe(8);
    expect(cableFibers(defaultFiberBreakout)).toBe(8);
    expect(cableFibers(speedBreakoutAec)).toBe(0);
  });

  it('rejects same-rack self-cabling and prunes stale crossCables when a device is deleted or a rack design changes', () => {
    const sw = device({
      id: 'sw-400',
      category: 'switch',
      ports: [portGroup({ id: 'qsfpdd', formFactor: 'QSFP-DD', count: 4, speedGbps: 400, lanes: 8 })],
    });
    const frame = rackFrame({ id: 'net-42', units: 42 });
    const lib = library({ devices: [sw], racks: [frame] });

    const torRack = rackDesign({
      id: 'tor-rack',
      name: 'Tor Rack',
      templateId: frame.id,
      placements: [newPlacement('p-1', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' })],
      crossRack: [
        { placementId: 'p-1', portRef: 'qsfpdd/1' },
        { placementId: 'p-1', portRef: 'qsfpdd/2' },
      ],
    });
    const leafRack = rackDesign({
      id: 'leaf-rack',
      name: 'Leaf Rack',
      templateId: frame.id,
      placements: [
        newPlacement('p-1', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('p-2', sw.id, 'SW2', { kind: 'rack', position: 3, face: 'front' }),
      ],
      crossRack: [
        { placementId: 'p-1', portRef: 'qsfpdd/1' },
        { placementId: 'p-1', portRef: 'qsfpdd/2' },
        { placementId: 'p-2', portRef: 'qsfpdd/1' },
        { placementId: 'p-2', portRef: 'qsfpdd/2' },
      ],
    });
    const emptyRack = rackDesign({ id: 'empty-rack', name: 'Empty Rack', templateId: frame.id });
    const lookup = (id: string) => ({ 'tor-rack': torRack, 'leaf-rack': leafRack, 'empty-rack': emptyRack })[id];

    const baseRow = addRowAfter(newLayout('dc-1', 'DC 1'));
    const dcLayout: DcLayout = {
      ...baseRow.layout,
      assignments: [
        { id: 'r', rowId: baseRow.id!, startTile: 0, designId: 'tor-rack', label: 'Row1-01' },
        { id: 'r2', rowId: baseRow.id!, startTile: 1, designId: 'leaf-rack', label: 'Row1-02' },
      ],
    };

    const selfEnd1 = { assignmentId: 'r', placementId: 'p-1', portRef: 'qsfpdd/1' };
    const selfEnd2 = { assignmentId: 'r', placementId: 'p-1', portRef: 'qsfpdd/2' };
    expect(planCrossCables(lib, lookup, dcLayout, [selfEnd2], [selfEnd2], 'aec-400g-qsfpdd').error).toBe(
      'Cross-rack cables must connect two different racks',
    );
    expect(planCrossCables(lib, lookup, dcLayout, [selfEnd1], [selfEnd2], 'aec-400g-qsfpdd').error).toBe(
      'Cross-rack cables must connect two different racks',
    );
    expect(applicableCrossCables(lib, lookup, dcLayout, [selfEnd1], [selfEnd2])).toEqual([]);

    const endA = { assignmentId: 'r', placementId: 'p-1', portRef: 'qsfpdd/1' };
    const endBSw2 = { assignmentId: 'r2', placementId: 'p-2', portRef: 'qsfpdd/1' };
    const endBSw1 = { assignmentId: 'r2', placementId: 'p-1', portRef: 'qsfpdd/1' };
    const wiredPlan = planCrossCables(lib, lookup, dcLayout, [endA], [endBSw2], 'dac-400g-qsfpdd');
    expect(wiredPlan.error).toBeUndefined();
    const wiredLayout: DcLayout = { ...dcLayout, crossCables: [{ id: 'xc-1', ...wiredPlan.cables[0]! }] };

    const leafWithoutSw2 = {
      ...leafRack,
      placements: leafRack.placements.filter((p) => p.id !== 'p-2'),
      crossRack: leafRack.crossRack?.filter((e) => e.placementId !== 'p-2'),
    };
    const lookupAfterDelete = (id: string) => ({ 'tor-rack': torRack, 'leaf-rack': leafWithoutSw2, 'empty-rack': emptyRack })[id];
    expect(usedCrossEnds(wiredLayout, lookupAfterDelete).has(crossEndKey(endA))).toBe(false);
    expect(applicableCrossCables(lib, lookupAfterDelete, wiredLayout, [endA], [endBSw1]).length).toBeGreaterThan(0);
    expect(planCrossCables(lib, lookupAfterDelete, wiredLayout, [endA], [endBSw1], 'dac-400g-qsfpdd').error).toBeUndefined();

    const corruptLeaf = { ...leafRack, placements: leafRack.placements.filter((p) => p.id !== 'p-2') };
    expect(
      pruneCrossCables((id) => (id === 'tor-rack' ? torRack : id === 'leaf-rack' ? corruptLeaf : undefined), wiredLayout).crossCables,
    ).toEqual([]);

    const changed = changeDesigns(lib, lookup, wiredLayout, ['r2'], 'empty-rack');
    expect(changed.changed).toBe(1);
    expect(changed.layout.crossCables).toEqual([]);
  });
});
