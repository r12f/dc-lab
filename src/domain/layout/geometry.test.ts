import { describe, expect, it } from 'vitest';
import { addDoor } from './doors';
import { newAisle, newFacility, newFloatingTray, newLayout, newRow, withColo } from './factory';
import { floorWarnings } from './floor-plan';
import { clampToRoom, resizeRoom, snap } from './geometry';
import type { DcLayout } from './types';

describe('layout geometry', () => {
  it('snaps coordinates to grid increments and clamps rectangles inside the room', () => {
    expect(snap(1234)).toBe(1200);
    expect(clampToRoom(newLayout('l', 'L'), -500, 99999, 1200, 800)).toEqual({ x: 0, y: 16000 - 800 });
  });

  it('re-clamps doors, facilities, and floating trays on resizeRoom and flags out-of-room elements in floorWarnings', () => {
    const withDoor = addDoor(newLayout('l1', 'Hall 1')).layout;
    const base: DcLayout = withColo(withDoor, {
      rows: [newRow('r1', 'Row 1'), newRow('r2', 'Row 2')],
      aisles: [newAisle('a1')],
      sequence: ['r1', 'a1', 'r2'],
      facilities: [{ ...newFacility('pdu-1', 'pdu', 9500, 400, 'PDU 1') }],
      trays: [newFloatingTray('ft-1', 'r1', 'r2', 14800)],
    });
    expect(floorWarnings(base)).toEqual([]);
    expect(base.colos[0]!.doors[0]!.offsetMm).toBe(9400);

    const shrunk = resizeRoom(base, { widthMm: 5000, depthMm: 10000 });
    expect(shrunk.colos[0]!.doors[0]!.offsetMm).toBe(5000 - 1200);
    expect(shrunk.colos[0]!.facilities[0]!.x).toBe(5000 - 1200);
    expect(shrunk.colos[0]!.facilities[0]!.y).toBe(400);
    expect(shrunk.colos[0]!.trays[0]!.y).toBe(10000 - shrunk.colos[0]!.trays[0]!.widthMm);
    expect(floorWarnings(shrunk)).toContain('Rack area extends outside the room (5000 × 10000 mm)');

    const invalidRaw: DcLayout = withColo(base, {
      facilities: [{ ...base.colos[0]!.facilities[0]!, x: 19500 }],
      doors: [{ ...base.colos[0]!.doors[0]!, offsetMm: 19500 }],
    });
    const rawWarns = floorWarnings(invalidRaw);
    expect(rawWarns).toContain('PDU 1 extends outside the room (20000 × 16000 mm)');
    expect(rawWarns).toContain('Door Entry extends outside the south wall (20000 mm)');
  });
});
