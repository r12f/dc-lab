import { describe, expect, it } from 'vitest';
import { newAisle, newFloatingTray, newLayout, newRow, newTray, withColo } from './factory';
import { computeFloorPlan, floorWarnings, nearestAisle, reorderTo, tileRect, trayRect } from './floor-plan';
import type { DcLayout } from './types';

function sampleLayout(): DcLayout {
  return withColo(newLayout('l', 'L'), {
    rows: [newRow('r1', 'Row 1'), newRow('r2', 'Row 2')],
    aisles: [newAisle('a1'), { ...newAisle('a2'), kind: 'hot' }],
    sequence: ['a1', 'r1', 'a2', 'r2'],
    trays: [newTray('t1', 'a2')],
  });
}

describe('floor plan', () => {
  it('packs the sequence west to east inside the rack area', () => {
    const l = sampleLayout();
    const plan = computeFloorPlan(l);
    expect(plan.bands.map((b) => [b.id, b.rect.x])).toEqual([
      ['a1', 3000],
      ['r1', 4200],
      ['a2', 5400],
      ['r2', 6600],
    ]);
    expect(plan.rects.get('r1')).toEqual({ x: 4200, y: 2000, widthMm: 1200, depthMm: 12000 });
    expect(plan.rects.get('a1')!.depthMm).toBe(l.colos[0]!.whitespace.depthMm);
    expect(tileRect(plan.rects.get('r1')!, l.colos[0]!.rows[0]!, 2, 2)).toEqual({
      x: 4200,
      y: 3200,
      widthMm: 1200,
      depthMm: 1200,
    });
  });

  it('centers trays over their assigned aisle', () => {
    const l = sampleLayout();
    expect(trayRect(computeFloorPlan(l), l.colos[0]!.trays[0]!)).toEqual({
      x: 5700,
      y: 2000,
      widthMm: 600,
      depthMm: 12000,
    });
  });

  it('reorders bands by centre position and finds the nearest aisle', () => {
    const l = sampleLayout();
    expect(reorderTo(l, 'r2', 3100)).toEqual(['r2', 'a1', 'r1', 'a2']);
    expect(reorderTo(l, 'a1', 99999)).toEqual(['r1', 'a2', 'r2', 'a1']);
    expect(nearestAisle(computeFloorPlan(l), 3500)).toBe('a1');
  });

  it('warns on rack area overflow, overlapping facilities, and out-of-room floating trays', () => {
    const l = withColo(sampleLayout(), {
      whitespace: { x: 3000, y: 2000, widthMm: 4000, depthMm: 10000 },
      facilities: [{ id: 'f', kind: 'pdu' as const, name: 'PDU-A', x: 3500, y: 2500, widthMm: 1000, depthMm: 800 }],
    });
    expect(floorWarnings(l)).toEqual([
      'Rows and aisles need 4800 mm; rack area is 4000 mm wide',
      'Row 1 is 12000 mm long; rack area is 10000 mm deep',
      'Row 2 is 12000 mm long; rack area is 10000 mm deep',
      'PDU-A overlaps the rack area',
    ]);

    const outOfRoom = withColo(sampleLayout(), {
      trays: [...sampleLayout().colos[0]!.trays, newFloatingTray('ft-out', 'r1', 'r2', 16400)],
    });
    expect(floorWarnings(outOfRoom)).toContain('Floating tray ft-out extends outside the room');
  });
});
