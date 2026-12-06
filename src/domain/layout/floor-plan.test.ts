import { describe, expect, it } from 'vitest';
import { newAisle, newCrossAisle, newFloatingTray, newLayout, newRow, newTray, withColo } from './factory';
import { computeFloorPlan, floorWarnings, nearestAisle, nearestBand, reorderTo, tileRect, trayRect, trayRunsEastWest } from './floor-plan';
import { addAisleAfter, addRowAfter, addTrayOver } from './insert';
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

function sampleLayout(): DcLayout {
  return withColo(newLayout('l', 'L'), {
    rows: [newRow('r1', 'Row 1'), newRow('r2', 'Row 2')],
    aisles: [newAisle('a1'), { ...newAisle('a2'), kind: 'hot' }],
    sequence: ['a1', 'r1', 'a2', 'r2'],
    trays: [newTray('t1', 'a2')],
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

  it('keeps pod aisle overhead trays running north-south even when aisle width exceeds row depth, and cross aisle trays east-west in narrow rack areas', () => {
    const buildHall = (coldAisleWidthMm: number, tileCount: number) => {
      let l: DcLayout = withColo(newLayout('pod-hall', 'Pod Hall'), {
        room: { widthMm: 10000, depthMm: 10000 },
        whitespace: { x: 3000, y: 2000, widthMm: 6000, depthMm: 6000 },
      });
      const r1 = addRowAfter(l);
      l = r1.layout;
      const a1 = addAisleAfter(l, r1.id, false);
      l = a1.layout;
      const t1 = addTrayOver(l, a1.id);
      l = t1.layout;
      const r2 = addRowAfter(l, a1.id);
      l = r2.layout;
      const x1 = addAisleAfter(l, r2.id, true);
      l = x1.layout;
      const tx = addTrayOver(l, x1.id);
      l = tx.layout;
      l = addRowAfter(l, x1.id).layout;
      l = withColo(l, {
        rows: l.colos[0]!.rows.map((r) => ({ ...r, tileCount })),
        aisles: l.colos[0]!.aisles.map((a) => (a.id === a1.id ? { ...a, widthMm: coldAisleWidthMm } : a)),
      });
      return { layout: l, crossTrayId: tx.id! };
    };

    const narrow = buildHall(1200, 3);
    const narrowPlan = computeFloorPlan(narrow.layout);
    expect(floorWarnings(narrow.layout)).toEqual([]);
    expect(trayRunsEastWest(narrowPlan, narrow.layout.colos[0]!.trays[0]!)).toBe(false);
    expect(trayRunsEastWest(narrowPlan, narrow.layout.colos[0]!.trays[1]!)).toBe(true);
    expect(trayRect(narrowPlan, narrow.layout.colos[0]!.trays[0]!)).toEqual({ x: 4500, y: 2000, widthMm: 600, depthMm: 1800 });

    const wide = buildHall(2400, 3);
    const widePlan = computeFloorPlan(wide.layout);
    expect(floorWarnings(wide.layout)).toEqual([]);
    expect(trayRunsEastWest(widePlan, wide.layout.colos[0]!.trays[0]!)).toBe(false);
    expect(trayRect(widePlan, wide.layout.colos[0]!.trays[0]!)).toEqual({ x: 5100, y: 2000, widthMm: 600, depthMm: 1800 });

    const singleTile = buildHall(2400, 1);
    const singleTilePlan = computeFloorPlan(singleTile.layout);
    expect(trayRunsEastWest(singleTilePlan, singleTile.layout.colos[0]!.trays[0]!)).toBe(false);
    expect(trayRect(singleTilePlan, singleTile.layout.colos[0]!.trays[0]!)).toEqual({ x: 5100, y: 2000, widthMm: 600, depthMm: 600 });

    const narrowWs = withColo(narrow.layout, {
      whitespace: { ...narrow.layout.colos[0]!.whitespace, widthMm: 1200 },
    });
    const narrowWsPlan = computeFloorPlan(narrowWs);
    const crossTray = narrowWs.colos[0]!.trays.find((t) => t.id === narrow.crossTrayId)!;
    expect(trayRunsEastWest(narrowWsPlan, crossTray)).toBe(true);
    expect(trayRect(narrowWsPlan, crossTray)).toMatchObject({ widthMm: 1200, depthMm: 600 });
  });
});
