import { describe, expect, it } from 'vitest';
import { newAisle, newCrossAisle, newFloatingTray, newLayout, newRow, newTray, withColo } from './factory';
import { computeFloorPlan, floorWarnings, nearestBand, reorderTo, trayRect } from './floor-plan';
import type { DcLayout } from './types';

function twoBlockLayout(): DcLayout {
  const row = (id: string, name: string) => ({ ...newRow(id, name), tileCount: 10 });
  return withColo(newLayout('l', 'L'), {
    room: { widthMm: 20000, depthMm: 18000 },
    whitespace: { x: 3000, y: 2000, widthMm: 14000, depthMm: 14000 },
    rows: [row('r1', 'Row 1'), row('r2', 'Row 2'), row('r3', 'Row 3'), row('r4', 'Row 4')],
    aisles: [newAisle('a1'), { ...newAisle('a2'), kind: 'hot' }, newCrossAisle('x1')],
    sequence: ['r1', 'a1', 'r2', 'x1', 'r3', 'a2', 'r4'],
    trays: [newTray('t1', 'x1'), { ...newTray('t2', 'a2'), offsetMm: 200 }, newFloatingTray('f1', 'r1', 'r2', 4000)],
  });
}

describe('floor plan row blocks and trays', () => {
  it('stacks row blocks north to south across a full-width cross aisle', () => {
    const l = twoBlockLayout();
    const p = computeFloorPlan(l);
    const ws = l.colos[0]!.whitespace;
    const y2 = ws.y + 6000 + 1800;
    expect(p.blocks).toEqual([
      { y: ws.y, depthMm: 6000 },
      { y: y2, depthMm: Math.max(6000, ws.y + ws.depthMm - y2) },
    ]);
    expect(p.rects.get('x1')).toEqual({ x: ws.x, y: ws.y + 6000, widthMm: ws.widthMm, depthMm: 1800 });
    expect(p.rects.get('r3')).toMatchObject({ x: ws.x, y: y2 });
    expect(p.rects.get('a1')!.depthMm).toBe(6000);
  });

  it('reorders a row into another block in the sequence while keeping cross aisles fixed', () => {
    const l = twoBlockLayout();
    const p = computeFloorPlan(l);
    const r3 = p.rects.get('r3')!;
    expect(reorderTo(l, 'r1', r3.x + r3.widthMm + 100, r3.y + 1000)).toEqual(['a1', 'r2', 'x1', 'r3', 'r1', 'a2', 'r4']);
    expect(reorderTo(l, 'r4', l.colos[0]!.whitespace.x - 10, p.blocks[0]!.y + 10)).toEqual([
      'r4',
      'r1',
      'a1',
      'r2',
      'x1',
      'r3',
      'a2',
    ]);
    expect(reorderTo(l, 'x1', 0, 0)).toEqual(l.colos[0]!.sequence);
  });

  it('warns when row blocks and cross aisles exceed the whitespace depth', () => {
    const base = twoBlockLayout();
    const l = withColo(base, { whitespace: { ...base.colos[0]!.whitespace, depthMm: 9000 } });
    expect(floorWarnings(l)).toContain('Row blocks and cross aisles need 13800 mm; rack area is 9000 mm deep');
  });

  it('computes centered aisle tray rects with offset, floating tray spans, and aisle-only nearestBand drops', () => {
    const l = twoBlockLayout();
    const p = computeFloorPlan(l);
    const x = p.rects.get('x1')!;
    expect(trayRect(p, l.colos[0]!.trays[0]!)).toEqual({ x: x.x, y: x.y + 600, widthMm: x.widthMm, depthMm: 600 });
    const a2 = p.rects.get('a2')!;
    expect(trayRect(p, l.colos[0]!.trays[1]!)).toEqual({
      x: a2.x + 300 + 200,
      y: a2.y,
      widthMm: 600,
      depthMm: a2.depthMm,
    });
    const r1 = p.rects.get('r1')!;
    const r2 = p.rects.get('r2')!;
    expect(trayRect(p, l.colos[0]!.trays[2]!)).toEqual({
      x: r1.x,
      y: 4000,
      widthMm: r2.x + r2.widthMm - r1.x,
      depthMm: 300,
    });
    const r3 = p.rects.get('r3')!;
    expect(nearestBand(p, r3.x + 10, r3.y + 10)).not.toBe('r3');
  });
});
