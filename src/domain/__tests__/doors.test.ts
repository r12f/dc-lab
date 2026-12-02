import { describe, expect, it } from 'vitest';
import { addColo } from '../layout/colos';
import { newLayout, withColo } from '../layout/factory';
import { addDoor, clampDoor, doorSegment, nearestWallSpot, nextDoorName } from '../layout/doors';
import { duplicateElements } from '../layout/duplicate';
import { floorWarnings } from '../layout/floor-plan';
import { removeLayoutElements } from '../layout/remove';
import type { Door, DoorSwing, Wall } from '../layout/types';
import { normalizeProject } from '../project/serializer';

const l = newLayout('l', 'L'); // 20 x 16 m

describe('doors', () => {
  it('first door is the entry, centred on the south wall', () => {
    const r = addDoor(l);
    expect(r.layout.colos[0]!.doors[0]).toMatchObject({ name: 'Entry', kind: 'entry', wall: 'south', widthMm: 1200, offsetMm: 9400 });
    expect(doorSegment(r.layout, r.layout.colos[0]!.doors[0]!)).toMatchObject({ x1: 9400, y1: 16000, x2: 10600, y2: 16000, ny: -1 });
  });

  it('a second door goes next to the selected one on the same wall', () => {
    const a = addDoor(l);
    const b = addDoor(a.layout, a.id);
    expect(b.layout.colos[0]!.doors[1]).toMatchObject({ name: 'Door 2', wall: 'south', offsetMm: 9400 + 1200 + 1000, kind: 'exit' });
  });

  it('stays on its wall and snaps to the nearest wall when dragged', () => {
    const a = addDoor(l).layout;
    expect(clampDoor(a, { ...a.colos[0]!.doors[0]!, offsetMm: 99999 }).offsetMm).toBe(20000 - 1200);
    expect(nearestWallSpot(a, 19900, 5000, 1200)).toEqual({ wall: 'east', offsetMm: 4400 });
    expect(nearestWallSpot(a, 3000, 100, 1200)).toEqual({ wall: 'north', offsetMm: 2400 });
  });

  it('can be duplicated; old layouts get no doors', () => {
    const a = addDoor(l);
    const dup = duplicateElements(a.layout, 'door', [a.id]);
    expect(dup.layout.colos[0]!.doors).toHaveLength(2);
    expect(dup.layout.colos[0]!.doors[1]).toMatchObject({
      id: dup.ids[0],
      name: 'Entry 2',
      kind: 'entry',
      wall: 'south',
      widthMm: 1200,
      offsetMm: 9400 + 1200 + 1000,
    });
    expect(dup.layout.colos[0]!.doors[1]!.swing).toBeUndefined();
    expect('swing' in dup.layout.colos[0]!.doors[1]!).toBe(false);

    const p = normalizeProject({ layouts: [{ id: 'x', name: 'X', rows: [], aisles: [], sequence: [], trays: [], assignments: [], facilities: [], room: { widthMm: 1, depthMm: 1 }, whitespace: { x: 0, y: 0, widthMm: 1, depthMm: 1 } }] });
    expect(p.layouts[0]!.colos[0]!.doors).toEqual([]);
  });

  it('duplicates configured door properties (kind, swing, wall, widthMm) with sequential unique names and clamps to wall', () => {
    const base = withColo(newLayout('dc', 'DC'), {
      doors: [
        {
          id: 'door',
          name: 'Cargo Entry',
          kind: 'entry',
          swing: 'out',
          wall: 'south',
          offsetMm: 9400,
          widthMm: 2400,
        },
      ],
    });

    const dup1 = duplicateElements(base, 'door', ['door']);
    expect(dup1.ids).toEqual(['door-2']);
    expect(dup1.layout.colos[0]!.doors[1]).toEqual({
      id: 'door-2',
      name: 'Cargo Entry 2',
      kind: 'entry',
      swing: 'out',
      wall: 'south',
      offsetMm: 12800,
      widthMm: 2400,
    });

    const dup2 = duplicateElements(dup1.layout, 'door', [dup1.ids[0]!]);
    expect(dup2.layout.colos[0]!.doors[2]).toEqual({
      id: 'door-3',
      name: 'Cargo Entry 3',
      kind: 'entry',
      swing: 'out',
      wall: 'south',
      offsetMm: 16200,
      widthMm: 2400,
    });

    // Duplicating near the wall end clamps offsetMm to 20000 - 2400 = 17600 with zero floor warnings.
    const dup3 = duplicateElements(dup2.layout, 'door', [dup2.ids[0]!]);
    expect(dup3.layout.colos[0]!.doors[3]).toEqual({
      id: 'door-4',
      name: 'Cargo Entry 4',
      kind: 'entry',
      swing: 'out',
      wall: 'south',
      offsetMm: 17600,
      widthMm: 2400,
    });
    expect(floorWarnings(dup3.layout)).toEqual([]);

    // Verify all opening modes, walls, and kinds are preserved across duplicates.
    const variants: Array<{ swing: DoorSwing; wall: Wall; kind: Door['kind']; widthMm: number }> = [
      { swing: 'in', wall: 'north', kind: 'exit', widthMm: 1500 },
      { swing: 'out', wall: 'east', kind: 'entry', widthMm: 2000 },
      { swing: 'slide-left', wall: 'west', kind: 'entry', widthMm: 3000 },
      { swing: 'slide-right', wall: 'south', kind: 'exit', widthMm: 1800 },
    ];
    for (const v of variants) {
      const single = withColo(newLayout('v', 'V'), {
        doors: [{ id: 'd1', name: 'Bay Door', offsetMm: 1000, ...v }],
      });
      const copied = duplicateElements(single, 'door', ['d1']).layout.colos[0]!.doors[1]!;
      expect(copied).toEqual({
        id: 'door',
        name: 'Bay Door 2',
        offsetMm: 1000 + v.widthMm + 1000,
        ...v,
      });
    }
  });

  it('never assigns a colliding Door N name on addDoor or duplicateElements after deleting an earlier door', () => {
    const a = addDoor(l); // Entry
    const b = addDoor(a.layout, a.id); // Door 2
    expect(b.layout.colos[0]!.doors.map((d) => d.name)).toEqual(['Entry', 'Door 2']);

    // Delete Entry so only Door 2 remains in C01.
    const onlyDoor2 = removeLayoutElements(b.layout, 'doors', [a.id]);
    expect(onlyDoor2.colos[0]!.doors.map((d) => d.name)).toEqual(['Door 2']);

    // + Add -> Door with no selection assigns Door 3 (not Door 2).
    const addedNoSel = addDoor(onlyDoor2);
    expect(addedNoSel.layout.colos[0]!.doors.map((d) => d.name)).toEqual(['Door 2', 'Door 3']);

    // + Add -> Door next to Door 2 also assigns Door 3 (not Door 2).
    const addedNextTo = addDoor(onlyDoor2, b.id);
    expect(addedNextTo.layout.colos[0]!.doors.map((d) => d.name)).toEqual(['Door 2', 'Door 3']);

    // Duplicate on Door 2 also assigns Door 3 (not Door 2).
    const duplicatedDoor2 = duplicateElements(onlyDoor2, 'door', [b.id]);
    expect(duplicatedDoor2.layout.colos[0]!.doors.map((d) => d.name)).toEqual(['Door 2', 'Door 3']);

    expect(nextDoorName([{ name: '  Door 2  ' }, { name: 'Door 3' }])).toBe('Door 4');
  });

  it('handles multi-door batch duplication, blank-name fallback, and per-colo name isolation with DC-unique IDs', () => {
    let twoColo = addColo(newLayout('dc', 'DC')).layout;
    twoColo = {
      ...twoColo,
      colos: [
        {
          ...twoColo.colos[0]!,
          doors: [
            { id: 'door', name: 'Cargo Entry', kind: 'entry', swing: 'slide-left', wall: 'south', offsetMm: 2000, widthMm: 2400 },
            { id: 'door-2', name: 'Cargo Entry 2', kind: 'entry', swing: 'slide-right', wall: 'south', offsetMm: 6000, widthMm: 2400 },
            { id: 'door-3', name: '   ', kind: 'exit', wall: 'north', offsetMm: 1000, widthMm: 1200 },
          ],
        },
        {
          ...twoColo.colos[1]!,
          doors: [
            { id: 'door-4', name: 'Cargo Entry', kind: 'entry', swing: 'out', wall: 'west', offsetMm: 3000, widthMm: 1800 },
          ],
        },
      ],
    };

    // Duplicating in C01 only keeps C02 referentially identical while avoiding door-4 ID collision.
    const dupC01 = duplicateElements(twoColo, 'door', ['door', 'door-2', 'door-3']);
    expect(dupC01.layout.colos[1]).toBe(twoColo.colos[1]);
    expect(dupC01.ids).toEqual(['door-5', 'door-6', 'door-7']);
    expect(dupC01.layout.colos[0]!.doors.slice(3)).toEqual([
      { id: 'door-5', name: 'Cargo Entry 3', kind: 'entry', swing: 'slide-left', wall: 'south', offsetMm: 5400, widthMm: 2400 },
      { id: 'door-6', name: 'Cargo Entry 4', kind: 'entry', swing: 'slide-right', wall: 'south', offsetMm: 9400, widthMm: 2400 },
      { id: 'door-7', name: 'Door 6', kind: 'exit', wall: 'north', offsetMm: 3200, widthMm: 1200 },
    ]);

    // C02 allocates names independently of C01 while keeping DC-wide unique door IDs.
    const dupC02 = duplicateElements(dupC01.layout, 'door', ['door-4']);
    expect(dupC02.ids).toEqual(['door-8']);
    expect(dupC02.layout.colos[1]!.doors[1]).toEqual({
      id: 'door-8',
      name: 'Cargo Entry 2',
      kind: 'entry',
      swing: 'out',
      wall: 'west',
      offsetMm: 5800,
      widthMm: 1800,
    });
    const allDoorIds = dupC02.layout.colos.flatMap((c) => c.doors.map((d) => d.id));
    expect(new Set(allDoorIds).size).toBe(allDoorIds.length);
  });
});
