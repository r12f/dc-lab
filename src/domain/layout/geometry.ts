import { clampDoor } from './doors';
import { findColo, isDcLayout, updateColo, type CableTray, type Colo, type DcLayout, type Rect } from './types';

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

/** Keeps a floating tray inside the room along Y (`0 <= y <= max(0, room.depthMm - widthMm)`). */
export function clampFloatingTray(src: Pick<Colo, 'room'> | DcLayout, t: CableTray): CableTray {
  if (!t.floating || t.y === undefined) return t;
  const room = roomOf(src);
  const y = Math.min(Math.max(0, t.y), Math.max(0, room.depthMm - t.widthMm));
  return y === t.y ? t : { ...t, y };
}

/**
 * Resizes a colo's room (`c.room`) and re-clamps wall-mounted doors, floor facilities, and floating trays
 * so none are left detached in exterior space when room dimensions shrink.
 */
export function resizeColoRoom(c: Colo, room: Colo['room']): Colo {
  const roomChanged = c.room.widthMm !== room.widthMm || c.room.depthMm !== room.depthMm;
  const ref = roomChanged ? { room } : c;
  let doorsChanged = false;
  const doors = c.doors.map((d) => {
    const clamped = clampDoor(ref, d);
    if (clamped !== d) doorsChanged = true;
    return clamped;
  });
  let facilitiesChanged = false;
  const facilities = c.facilities.map((f) => {
    const pos = clampToRoom(ref, f.x, f.y, f.widthMm, f.depthMm);
    if (pos.x === f.x && pos.y === f.y) return f;
    facilitiesChanged = true;
    return { ...f, ...pos };
  });
  let traysChanged = false;
  const trays = c.trays.map((t) => {
    const clamped = clampFloatingTray(ref, t);
    if (clamped !== t) traysChanged = true;
    return clamped;
  });
  if (!roomChanged && !doorsChanged && !facilitiesChanged && !traysChanged) return c;
  return {
    ...c,
    ...(roomChanged ? { room } : {}),
    ...(doorsChanged ? { doors } : {}),
    ...(facilitiesChanged ? { facilities } : {}),
    ...(traysChanged ? { trays } : {}),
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
