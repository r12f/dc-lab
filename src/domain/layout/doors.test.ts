import { describe, expect, it } from 'vitest';
import { addDoor, clampDoor, doorSegment, nearestWallSpot, nextDoorName } from './doors';
import { newLayout } from './factory';
import { removeLayoutElements } from './remove';

const baseLayout = newLayout('l', 'L');

describe('doors', () => {
  it('places the first door as Entry centred on the south wall', () => {
    const r = addDoor(baseLayout);
    expect(r.layout.colos[0]!.doors[0]).toMatchObject({
      name: 'Entry',
      kind: 'entry',
      wall: 'south',
      widthMm: 1200,
      offsetMm: 9400,
    });
    expect(doorSegment(r.layout, r.layout.colos[0]!.doors[0]!)).toMatchObject({
      x1: 9400,
      y1: 16000,
      x2: 10600,
      y2: 16000,
      ny: -1,
    });
  });

  it('places a second door beside the selected door on the same wall', () => {
    const a = addDoor(baseLayout);
    const b = addDoor(a.layout, a.id);
    expect(b.layout.colos[0]!.doors[1]).toMatchObject({
      name: 'Door 2',
      wall: 'south',
      offsetMm: 9400 + 1200 + 1000,
      kind: 'exit',
    });
  });

  it('clamps doors to their wall and snaps dragged coordinates to the nearest wall', () => {
    const a = addDoor(baseLayout).layout;
    expect(clampDoor(a, { ...a.colos[0]!.doors[0]!, offsetMm: 99999 }).offsetMm).toBe(20000 - 1200);
    expect(nearestWallSpot(a, 19900, 5000, 1200)).toEqual({ wall: 'east', offsetMm: 4400 });
    expect(nearestWallSpot(a, 3000, 100, 1200)).toEqual({ wall: 'north', offsetMm: 2400 });
  });

  it('avoids colliding Door N names when adding after deleting an earlier door', () => {
    const a = addDoor(baseLayout);
    const b = addDoor(a.layout, a.id);
    expect(b.layout.colos[0]!.doors.map((d) => d.name)).toEqual(['Entry', 'Door 2']);

    const onlyDoor2 = removeLayoutElements(b.layout, 'doors', [a.id]);
    expect(onlyDoor2.colos[0]!.doors.map((d) => d.name)).toEqual(['Door 2']);

    expect(addDoor(onlyDoor2).layout.colos[0]!.doors.map((d) => d.name)).toEqual(['Door 2', 'Door 3']);
    expect(addDoor(onlyDoor2, b.id).layout.colos[0]!.doors.map((d) => d.name)).toEqual(['Door 2', 'Door 3']);
    expect(nextDoorName([{ name: '  Door 2  ' }, { name: 'Door 3' }])).toBe('Door 4');
  });
});
