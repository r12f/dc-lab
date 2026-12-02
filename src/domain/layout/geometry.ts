import { clampDoor } from './doors';
import { findColo, isDcLayout, updateColo, type Colo, type DcLayout, type Rect } from './types';

export const SNAP_MM = 100;

export function snap(v: number, step = SNAP_MM): number {
  return Math.round(v / step) * step;
}

function roomOf(src: Pick<Colo, 'room'> | DcLayout): Colo['room'] {
  if ('room' in src) return src.room;
  return src.colos[0]?.room ?? { widthMm: 20000, depthMm: 16000 };
}

/** True when `r` extends past `0 .. room.widthMm` or `0 .. room.depthMm`. */
export function rectOutsideRoom(room: Colo['room'], r: Rect): boolean {
  return r.x < 0 || r.y < 0 || r.x + r.widthMm > room.widthMm || r.y + r.depthMm > room.depthMm;
}

/** Clamps a top-left position so a `w`x`h` box stays inside the room. */
export function clampToRoom(
  src: Pick<Colo, 'room'> | DcLayout,
  x: number,
  y: number,
  w: number,
  h: number,
): { x: number; y: number } {
  const room = roomOf(src);
  return {
    x: Math.min(Math.max(0, x), Math.max(0, room.widthMm - w)),
    y: Math.min(Math.max(0, y), Math.max(0, room.depthMm - h)),
  };
}

/** Snaps and clamps a floating tray's north edge `y` so its `widthMm` span stays inside the room (`0 .. depthMm - widthMm`). */
export function clampFloatingTrayY(src: Pick<Colo, 'room'> | DcLayout, y: number, widthMm: number): number {
  const room = roomOf(src);
  return Math.max(0, Math.min(Math.max(0, room.depthMm - widthMm), snap(y)));
}

/**
 * Resizes a colo's room (`c.room`) and re-clamps wall-mounted doors, floor facilities, and floating trays
 * so none are left detached in exterior space when room dimensions shrink.
 */
export function resizeColoRoom(c: Colo, room: Colo['room']): Colo {
  const next: Colo = { ...c, room };
  return {
    ...next,
    doors: next.doors.map((d) => clampDoor(next, d)),
    facilities: next.facilities.map((f) => ({
      ...f,
      ...clampToRoom(next, f.x, f.y, f.widthMm, f.depthMm),
    })),
    trays: next.trays.map((t) =>
      t.floating && t.y !== undefined ? { ...t, y: clampFloatingTrayY(next, t.y, t.widthMm) } : t,
    ),
  };
}

/** Resizes a colo's room within `l` (defaults to `coloId ?? l.colos[0]?.id`), or a standalone `Colo`. */
export function resizeRoom(c: Colo, room: Colo['room']): Colo;
export function resizeRoom(l: DcLayout, room: Colo['room'], coloId?: string): DcLayout;
export function resizeRoom(
  src: Colo | DcLayout,
  room: Colo['room'],
  coloId?: string,
): Colo | DcLayout {
  if (!isDcLayout(src)) return resizeColoRoom(src, room);
  const target = findColo(src, coloId);
  if (!target) return src;
  return updateColo(src, target.id, (c) => resizeColoRoom(c, room));
}
