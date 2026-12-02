import { uniqueId } from '../ids';
import { snap } from './geometry';
import { coloOfElement, findColo, updateColo, type Colo, type DcLayout, type Door, type Wall } from './types';

export const WALLS: Wall[] = ['north', 'east', 'south', 'west'];

function roomOf(src: Pick<Colo, 'room'> | DcLayout): Colo['room'] {
  if ('room' in src) return src.room;
  return src.colos[0]?.room ?? { widthMm: 20000, depthMm: 16000 };
}

/** Length of a wall (mm). */
export function wallLength(src: Pick<Colo, 'room'> | DcLayout, wall: Wall): number {
  const room = roomOf(src);
  return wall === 'north' || wall === 'south' ? room.widthMm : room.depthMm;
}

/** Keeps the door on its wall: 0 <= offset <= wall length - width. */
export function clampDoor(src: Pick<Colo, 'room'> | DcLayout, d: Door): Door {
  const max = Math.max(0, wallLength(src, d.wall) - d.widthMm);
  const offsetMm = Math.min(max, Math.max(0, d.offsetMm));
  return offsetMm === d.offsetMm ? d : { ...d, offsetMm };
}

/**
 * Opening of a door on the room outline, as a segment from (x1,y1) to (x2,y2), plus the inward unit
 * normal (nx, ny) the door swings towards.
 */
export function doorSegment(src: Pick<Colo, 'room'> | DcLayout, d: Door) {
  const { widthMm: W, depthMm: D } = roomOf(src);
  const a = d.offsetMm;
  const b = d.offsetMm + d.widthMm;
  switch (d.wall) {
    case 'north': return { x1: a, y1: 0, x2: b, y2: 0, nx: 0, ny: 1 };
    case 'south': return { x1: a, y1: D, x2: b, y2: D, nx: 0, ny: -1 };
    case 'west': return { x1: 0, y1: a, x2: 0, y2: b, nx: 1, ny: 0 };
    case 'east': return { x1: W, y1: a, x2: W, y2: b, nx: -1, ny: 0 };
  }
}

/** The wall nearest to (x, y) and the door offset along it that centres a `width` door there. */
export function nearestWallSpot(
  src: Pick<Colo, 'room'> | DcLayout,
  x: number,
  y: number,
  width: number,
): { wall: Wall; offsetMm: number } {
  const { widthMm: W, depthMm: D } = roomOf(src);
  const dist: [Wall, number][] = [['north', Math.abs(y)], ['south', Math.abs(D - y)], ['west', Math.abs(x)], ['east', Math.abs(W - x)]];
  const wall = dist.sort((p, q) => p[1] - q[1])[0][0];
  const along = wall === 'north' || wall === 'south' ? x : y;
  return { wall, offsetMm: snap(along - width / 2) };
}

/** Next free `"Door N"` name within a colo. */
export function nextDoorName(doors: readonly Pick<Door, 'name'>[]): string {
  const used = new Set<string>();
  for (const d of doors) {
    const t = d.name.trim();
    if (t) used.add(t);
  }
  let n = doors.length + 1;
  while (used.has(`Door ${n}`)) n++;
  return `Door ${n}`;
}

/** Adds a 1.2 m entry door centred on the south wall, or next to the selected door on the same wall. */
export function addDoor(l: DcLayout, nextTo?: string, coloId?: string): { layout: DcLayout; id: string } {
  const target = (coloId ? findColo(l, coloId) : undefined) ?? (nextTo ? coloOfElement(l, nextTo) : undefined) ?? l.colos[0];
  const id = uniqueId('door', l.colos.flatMap((c) => c.doors).map((d) => d.id));
  if (!target) return { id, layout: l };
  const ref = target.doors.find((d) => d.id === nextTo);
  const base: Door = ref
    ? { id, name: nextDoorName(target.doors), wall: ref.wall, offsetMm: ref.offsetMm + ref.widthMm + 1000, widthMm: ref.widthMm, kind: 'exit' }
    : {
        id,
        name: target.doors.length ? nextDoorName(target.doors) : 'Entry',
        wall: 'south',
        offsetMm: snap(target.room.widthMm / 2 - 600),
        widthMm: 1200,
        kind: target.doors.length ? 'exit' : 'entry',
      };
  return {
    id,
    layout: updateColo(l, target.id, (c) => ({ ...c, doors: [...c.doors, clampDoor(c, base)] })),
  };
}
