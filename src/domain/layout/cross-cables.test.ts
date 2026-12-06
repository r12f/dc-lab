import { describe, expect, it } from 'vitest';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { cableFibers, clipStart, crossRackLayout, crossRoute, traceBundles } from './cross-cables';
import { withColo } from './factory';
import { computeFloorPlan } from './floor-plan';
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
});
