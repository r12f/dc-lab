import { clampDoor } from './doors';
import type { DcLayout, Rect } from './types';

export const SNAP_MM = 100;

export function snap(v: number, step = SNAP_MM): number {
  return Math.round(v / step) * step;
}

/** True when `r` extends past `0 .. room.widthMm` or `0 .. room.depthMm`. */
export function rectOutsideRoom(room: DcLayout['room'], r: Rect): boolean {
  return r.x < 0 || r.y < 0 || r.x + r.widthMm > room.widthMm || r.y + r.depthMm > room.depthMm;
}

/** Clamps a top-left position so a `w`x`h` box stays inside the room. */
export function clampToRoom(l: DcLayout, x: number, y: number, w: number, h: number): { x: number; y: number } {
  return {
    x: Math.min(Math.max(0, x), Math.max(0, l.room.widthMm - w)),
    y: Math.min(Math.max(0, y), Math.max(0, l.room.depthMm - h)),
  };
}

/** Snaps and clamps a floating tray's north edge `y` so its `widthMm` span stays inside the room (`0 .. depthMm - widthMm`). */
export function clampFloatingTrayY(l: DcLayout, y: number, widthMm: number): number {
  return Math.max(0, Math.min(Math.max(0, l.room.depthMm - widthMm), snap(y)));
}

/**
 * Resizes the hall (`l.room`) and re-clamps wall-mounted doors, floor facilities, and floating trays
 * so none are left detached in exterior space when room dimensions shrink.
 */
export function resizeRoom(l: DcLayout, room: DcLayout['room']): DcLayout {
  const next: DcLayout = { ...l, room };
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
