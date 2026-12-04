import type { RackTemplate } from '../domain/rack/types';
import { elementsOn, slotTop, type SideElement, type SideName, type SideSlot } from '../domain/rack/side-elements';

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface SideElementBox extends Rect {
  element: SideElement;
  /** One rect per slot of `element.slots` (same order): its own units, inset from the box edges. */
  slots: Rect[];
}

/** Pixel geometry of a rack elevation drawing (shared by Racks and Rack Designer). */
export interface RackGeometry {
  unitPx: number;
  railW: number;
  bodyW: number;
  /** Left edge of the rails. */
  originX: number;
  originY: number;
  bodyH: number;
  sideBoxes: SideElementBox[];
  /** Cable channel width on each side, between the rack frame (rails with unit numbers) and the side elements. */
  gutter: number;
  width: number;
  height: number;
}

/** Horizontal scale: rack body and side elements are drawn to this many px per mm. */
export const PX_PER_MM = 0.5;
const RAIL_W = 26;
const SIDE_GAP = 4;
const MIN_BODY_PX = 220;
/** Inset of a side slot from its element box's left and right edges. */
const SLOT_PAD = 3;

export interface RackGeometryExtra {
  /** Extra vertical room above the rack frame for overhead cable bypass lanes (default 0). */
  readonly topBand?: number;
  /** Extra vertical room below the rack frame (above the dimension footer) for bottom cable bypass lanes (default 0). */
  readonly bottomBand?: number;
  /** Minimum inward gap width per side element id for vertical cable risers (default SIDE_GAP). */
  readonly riserGaps?: ReadonlyMap<string, number>;
}

function sideWidth(elements: SideElement[], gapOf: (e: SideElement) => number): number {
  return elements.reduce((n, e) => n + Math.max(12, e.widthMm * PX_PER_MM) + gapOf(e), 0);
}

/** `gutter`: room for cable lanes outside the rails on each side (Rack Designer); 0 = none. */
export function rackGeometry(rack: RackTemplate, gutter = 0, extra?: RackGeometryExtra): RackGeometry {
  const unitPx = 18;
  const topBand = Math.max(0, extra?.topBand ?? 0);
  const bottomBand = Math.max(0, extra?.bottomBand ?? 0);
  const gapOf = (e: SideElement): number => Math.max(SIDE_GAP, extra?.riserGaps?.get(e.id) ?? SIDE_GAP);
  const left = elementsOn(rack.sideElements, 'left');
  const right = elementsOn(rack.sideElements, 'right');
  const bodyOuter = Math.max(MIN_BODY_PX + RAIL_W * 2, rack.widthMm * PX_PER_MM);
  const bodyW = bodyOuter - RAIL_W * 2;
  const originX = sideWidth(left, gapOf) + gutter;
  // Title (y 14) and subtitle (y 30) above; side element names sit 8px over the body — keep them clear.
  const originY = 60 + topBand;
  const bodyH = rack.units * unitPx;

  const sideBoxes: SideElementBox[] = [];
  // A slot spans its own units at the rack's unit scale, like a rack-mounted device (no vertical clamping).
  const slotRect = (x: number, w: number, s: SideSlot): Rect =>
    ({ x: x + SLOT_PAD, y: originY + (rack.units - slotTop(s)) * unitPx, w: w - SLOT_PAD * 2, h: s.units * unitPx });
  const place = (list: SideElement[], side: SideName) => {
    // Ordered from the body outward.
    let edge = side === 'left' ? originX - gutter : originX + bodyOuter + gutter;
    for (const element of list) {
      const gap = gapOf(element);
      const w = Math.max(12, element.widthMm * PX_PER_MM);
      const x = side === 'left' ? edge - gap - w : edge + gap;
      sideBoxes.push({ element, x, y: originY - 4, w, h: bodyH + 8, slots: element.slots.map((s) => slotRect(x, w, s)) });
      edge = side === 'left' ? x : x + w;
    }
  };
  place(left, 'left');
  place(right, 'right');

  return {
    unitPx, railW: RAIL_W, bodyW, originX, originY, bodyH, sideBoxes, gutter,
    width: originX + bodyOuter + gutter + sideWidth(right, gapOf),
    height: originY + bodyH + 30 + bottomBand,
  };
}

/** Top y of unit `u` (1 = bottom). */
export function unitTopY(g: RackGeometry, rack: RackTemplate, u: number): number {
  return g.originY + (rack.units - u) * g.unitPx;
}

export function bodyX(g: RackGeometry): number {
  return g.originX + g.railW;
}

/** Unit under svg y, clamped to the rack. */
export function unitAtY(g: RackGeometry, rack: RackTemplate, y: number): number {
  const u = rack.units - Math.floor((y - g.originY) / g.unitPx);
  return Math.min(rack.units, Math.max(1, u));
}

export function sideBox(g: RackGeometry, elementId: string): SideElementBox | undefined {
  return g.sideBoxes.find((b) => b.element.id === elementId);
}

/** Rect of slot `slot` (1-based index into `element.slots`) inside a side element box, if the slot exists. */
export function sideSlotRect(box: SideElementBox, slot: number): Rect | undefined {
  return Number.isInteger(slot) && slot >= 1 ? box.slots[slot - 1] : undefined;
}

/** Side element and slot under an svg point, if any (overlapping slots: the first in stored order). */
export function sideSlotAt(g: RackGeometry, x: number, y: number): { elementId: string; slot: number } | undefined {
  const box = g.sideBoxes.find((b) => x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h);
  const i = box ? box.slots.findIndex((r) => y >= r.y && y <= r.y + r.h) : -1;
  return box && i >= 0 ? { elementId: box.element.id, slot: i + 1 } : undefined;
}
