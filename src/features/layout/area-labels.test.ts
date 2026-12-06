import { describe, expect, it } from 'vitest';
import { newAisle, newLayout, newRow, newTray, withColo } from '../../domain/layout/factory';
import { computeFloorPlan, tileRect, trayRect } from '../../domain/layout/floor-plan';
import type { Aisle, CableTray, Rect } from '../../domain/layout/types';
import {
  aisleLabelText,
  fitAreaLabel,
  labelBounds,
  planAreaLabels,
  trayLabelText,
  type AreaLabelBox,
} from './area-labels';

function overlaps(a: AreaLabelBox, b: AreaLabelBox): boolean {
  return a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
}

function inside(box: AreaLabelBox, rect: Rect): boolean {
  return (
    box.x0 >= rect.x - 1 &&
    box.x1 <= rect.x + rect.widthMm + 1 &&
    box.y0 >= rect.y - 1 &&
    box.y1 <= rect.y + rect.depthMm + 1
  );
}

describe('area-labels', () => {
  it('fits and clamps a single label inside a small rectangle without protruding past its edges', () => {
    const rect: Rect = { x: 1000, y: 2000, widthMm: 1000, depthMm: 800 };
    const label = 'CRAH-01 250 kW';
    const placement = fitAreaLabel(rect, label, { labelAt: 0.9 });
    const bounds = labelBounds(placement, label);
    expect(inside(bounds, rect)).toBe(true);
    expect(placement.fontSize).toBeLessThan(220);
  });

  it('keeps aisle and overhead tray labels disjoint and inside the aisle across short and long depths', () => {
    for (const tiles of [3, 5, 8, 10, 12, 20]) {
      const depthMm = tiles * 600;
      const layout = withColo(newLayout('h', 'Hall'), {
        whitespace: { x: 3000, y: 2000, widthMm: 14000, depthMm },
        rows: [
          { ...newRow('r1', 'Row 1'), tileCount: tiles },
          { ...newRow('r2', 'Row 2'), tileCount: tiles },
        ],
        aisles: [newAisle('a1')],
        sequence: ['r1', 'a1', 'r2'],
        trays: [newTray('t1', 'a1')],
      });
      const colo = layout.colos[0]!;
      const plan = computeFloorPlan(colo);
      const aisleById = new Map<string, Aisle>(colo.aisles.map((a) => [a.id, a]));
      const res = planAreaLabels({ plan, aisleById, trays: colo.trays });

      const aisleRect = plan.rects.get('a1')!;
      const tRect = trayRect(plan, colo.trays[0]!)!;
      const aisleBox = labelBounds(res.aisles.get('a1')!, aisleLabelText(colo.aisles[0]!));
      const trayBox = labelBounds(res.trays.get('t1')!, trayLabelText(colo.trays[0]!));

      expect(overlaps(aisleBox, trayBox)).toBe(false);
      expect(inside(aisleBox, aisleRect)).toBe(true);
      expect(inside(trayBox, tRect)).toBe(true);
    }
  });

  it('preserves full-size default positions on a 12 m aisle with one centered overhead tray', () => {
    const layout = withColo(newLayout('h', 'Hall'), {
      whitespace: { x: 3000, y: 2000, widthMm: 14000, depthMm: 12000 },
      rows: [
        { ...newRow('r1', 'Row 1'), tileCount: 20 },
        { ...newRow('r2', 'Row 2'), tileCount: 20 },
      ],
      aisles: [newAisle('a1')],
      sequence: ['r1', 'a1', 'r2'],
      trays: [newTray('t1', 'a1')],
    });
    const colo = layout.colos[0]!;
    const plan = computeFloorPlan(colo);
    const aisleById = new Map<string, Aisle>(colo.aisles.map((a) => [a.id, a]));
    const res = planAreaLabels({ plan, aisleById, trays: colo.trays });

    const aislePlacement = res.aisles.get('a1')!;
    const trayPlacement = res.trays.get('t1')!;
    expect(aislePlacement.fontSize).toBe(220);
    expect(trayPlacement.fontSize).toBe(220);
    expect(aislePlacement.cy).toBe(2000 + 6000);
    expect(trayPlacement.cy).toBe(2000 + 9600);
  });

  it('separates labels on a narrow cross aisle with an overhead tray', () => {
    const layout = withColo(newLayout('h', 'Hall'), {
      whitespace: { x: 3000, y: 2000, widthMm: 3600, depthMm: 6000 },
      rows: [
        { ...newRow('r1', 'Row 1'), tileCount: 4 },
        { ...newRow('r2', 'Row 2'), tileCount: 4 },
      ],
      aisles: [{ ...newAisle('x1'), cross: true }],
      sequence: ['r1', 'x1', 'r2'],
      trays: [newTray('tx1', 'x1')],
    });
    const colo = layout.colos[0]!;
    const plan = computeFloorPlan(colo);
    const aisleById = new Map<string, Aisle>(colo.aisles.map((a) => [a.id, a]));
    const res = planAreaLabels({ plan, aisleById, trays: colo.trays });

    const xRect = plan.rects.get('x1')!;
    const aislePlacement = res.aisles.get('x1')!;
    const trayPlacement = res.trays.get('tx1')!;
    expect(aislePlacement.vertical).toBe(false);
    expect(trayPlacement.vertical).toBe(false);

    const aisleBox = labelBounds(aislePlacement, aisleLabelText(colo.aisles[0]!, true));
    const trayBox = labelBounds(trayPlacement, trayLabelText(colo.trays[0]!));
    expect(overlaps(aisleBox, trayBox)).toBe(false);
    expect(inside(aisleBox, xRect)).toBe(true);
    expect(inside(trayBox, xRect)).toBe(true);
  });

  it('places offset trays in independent lanes when cross-axis separation is wide enough', () => {
    const layout = withColo(newLayout('h', 'Hall'), {
      whitespace: { x: 3000, y: 2000, widthMm: 10000, depthMm: 3000 },
      rows: [
        { ...newRow('r1', 'Row 1'), tileCount: 5 },
        { ...newRow('r2', 'Row 2'), tileCount: 5 },
      ],
      aisles: [{ ...newAisle('a1'), widthMm: 2400 }],
      sequence: ['r1', 'a1', 'r2'],
      trays: [
        { ...newTray('t1', 'a1'), offsetMm: -600 },
        { ...newTray('t2', 'a1'), kind: 'power', offsetMm: 600 },
      ],
    });
    const colo = layout.colos[0]!;
    const plan = computeFloorPlan(colo);
    const aisleById = new Map<string, Aisle>(colo.aisles.map((a) => [a.id, a]));
    const res = planAreaLabels({ plan, aisleById, trays: colo.trays });

    const aBox = labelBounds(res.aisles.get('a1')!, aisleLabelText(colo.aisles[0]!));
    const t1Box = labelBounds(res.trays.get('t1')!, trayLabelText(colo.trays[0]!));
    const t2Box = labelBounds(res.trays.get('t2')!, trayLabelText(colo.trays[1]!));
    expect(overlaps(aBox, t1Box)).toBe(false);
    expect(overlaps(aBox, t2Box)).toBe(false);
    expect(overlaps(t1Box, t2Box)).toBe(false);
    expect(res.trays.get('t1')!.fontSize).toBeGreaterThan(180);
    expect(res.trays.get('t2')!.fontSize).toBeGreaterThan(180);
  });

  it('routes floating tray labels into open aisle segments away from racks and vertical labels', () => {
    const trays: CableTray[] = [
      newTray('t1', 'a1'),
      newTray('t2', 'a2'),
      newTray('t3', 'a3'),
      { id: 'tf1', kind: 'data', widthMm: 300, floating: true, fromId: 'a1', toId: 'a3', y: 3350 },
    ];
    const layout = withColo(newLayout('h', 'Small Topo'), {
      room: { widthMm: 12000, depthMm: 7000 },
      whitespace: { x: 3000, y: 2000, widthMm: 6000, depthMm: 3000 },
      rows: [
        { ...newRow('r1', 'R01'), tileCount: 5 },
        { ...newRow('r2', 'R02'), tileCount: 5 },
      ],
      aisles: [newAisle('a1'), { ...newAisle('a2'), kind: 'hot' }, newAisle('a3')],
      sequence: ['a1', 'r1', 'a2', 'r2', 'a3'],
      trays,
    });
    const colo = layout.colos[0]!;
    const plan = computeFloorPlan(colo);
    const aisleById = new Map<string, Aisle>(colo.aisles.map((a) => [a.id, a]));
    const rackRects = [
      tileRect(plan.rects.get('r1')!, colo.rows[0]!, 2, 1),
      tileRect(plan.rects.get('r2')!, colo.rows[1]!, 2, 1),
    ];

    const res = planAreaLabels({ plan, aisleById, trays: colo.trays, rackRects });
    const floatRect = trayRect(plan, trays[3]!)!;
    const floatBox = labelBounds(res.trays.get('tf1')!, trayLabelText(trays[3]!));
    expect(inside(floatBox, floatRect)).toBe(true);

    for (const r of rackRects) {
      const rBox: AreaLabelBox = { x0: r.x, y0: r.y, x1: r.x + r.widthMm, y1: r.y + r.depthMm };
      expect(overlaps(floatBox, rBox)).toBe(false);
    }
    for (const a of colo.aisles) {
      const aBox = labelBounds(res.aisles.get(a.id)!, aisleLabelText(a));
      expect(overlaps(floatBox, aBox)).toBe(false);
    }
    for (const t of trays.slice(0, 3)) {
      const tBox = labelBounds(res.trays.get(t.id)!, trayLabelText(t));
      expect(overlaps(floatBox, tBox)).toBe(false);
    }
  });
});
