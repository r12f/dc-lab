import { describe, expect, it } from 'vitest';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { bomToCsv } from '../bom/csv';
import { lineTotalW } from '../bom/types';
import { toggleCrossRack } from '../design/cross-rack';
import { newPlacement } from '../design/placement';
import type { CableMedia } from '../optics/types';
import { assignTiles } from './assign';
import {
  applicableCrossCables,
  cableFibers,
  clipStart,
  crossCablePowerByAssignment,
  crossCableWarnings,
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
  crossEndKey,
} from './cross-cables';
import { newLayout, withColo } from './factory';
import { computeFloorPlan } from './floor-plan';
import { addAisleAfter, addRowAfter, addTrayOver } from './insert';
import { buildDcBom, computeDcMetrics } from './metrics';
import { changeDesigns } from './move';
import type { DcLayout } from './types';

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
