import { useRef, useState, type PointerEvent } from 'react';
import type { Library } from '../../domain/library/library';
import { findColo, updateColo, type DcLayout } from '../../domain/layout/types';
import { newColo } from '../../domain/layout/factory';
import { computeFloorPlan, nearestBand, reorderTo, rowOrder } from '../../domain/layout/floor-plan';
import { clampToRoom, snap } from '../../domain/layout/geometry';
import { clampDoor, nearestWallSpot } from '../../domain/layout/doors';
import { moveAssignments } from '../../domain/layout/move';
import type { DesignLookup } from '../../domain/layout/tiles';
import { toSvgPoint } from '../../io/svg-point';
import type { DragKind } from './selection';
import type { LayoutEditor } from './use-layout-editor';

interface Drag {
  kind: DragKind;
  id: string;
  /** Racks dragged together (the selection, when the pressed rack is in it). */
  ids: string[];
  /** Pointer position at press (mm). */
  x0: number;
  y0: number;
  /** Current pointer position (mm). */
  x: number;
  y: number;
  moved: boolean;
}

/** The rotated plan group: pointer positions are converted into plan (north-up mm) coordinates. */
function planSpace(svg: SVGSVGElement): SVGGraphicsElement {
  return (svg.querySelector('[data-plan]') as SVGGraphicsElement | null) ?? svg;
}

/** Threshold (mm) before a press becomes a drag, so a click still just selects. */
const DRAG_START_MM = 150;

/** Aisle width after dragging its edge by `d` mm: snapped to 100 mm, at least 300 mm. */
export const aisleWidth = (w: number, d: number) => Math.max(300, snap(w + d));

/**
 * Pointer-driven arrangement on the layout SVG:
 * - row / aisle: dragged to a new slot in the sequence — sideways, or into another row block (the plan re-packs live);
 * - aisle tray: dragged onto another aisle / cross aisle; floating tray: slid north–south;
 * - rack(s): the selected racks move together by whole rows and tiles (all or none);
 * - facility: moved freely (snapped, kept in the room); door: along the walls;
 * - aisle width handle: its east edge (a cross aisle's south edge) resized, snapped to 100 mm, at least 300 mm.
 * `preview` is the layout as it would be after release; render it while dragging.
 */
export function useDragMove(lib: Library, designs: DesignLookup, layout: DcLayout, editor: LayoutEditor, coloId?: string) {
  const pressRef = useRef<Drag | undefined>(undefined);
  const [drag, setDrag] = useState<Drag>();
  const colo = findColo(layout, coloId) ?? newColo();

  const start = (kind: DragKind, id: string, ids: string[] = [id]) => (e: PointerEvent<SVGElement>) => {
    if (e.button !== 0) return;
    const svg = e.currentTarget.closest('svg') as SVGSVGElement | null;
    if (!svg) return;
    const pt = toSvgPoint(planSpace(svg), e.clientX, e.clientY);
    try {
      svg.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic pointer events in tests may not have an active pointerId.
    }
    pressRef.current = { kind, id, ids, x0: pt.x, y0: pt.y, x: pt.x, y: pt.y, moved: false };
  };

  const move = (e: PointerEvent<SVGSVGElement>) => {
    const cur = pressRef.current;
    if (!cur) return;
    const pt = toSvgPoint(planSpace(e.currentTarget), e.clientX, e.clientY);
    const moved = cur.moved || Math.hypot(pt.x - cur.x0, pt.y - cur.y0) > DRAG_START_MM;
    const next: Drag = { ...cur, x: pt.x, y: pt.y, moved };
    pressRef.current = next;
    if (moved) setDrag(next);
  };

  /** Whole rows / tiles a rack drag has moved: the row nearest the pointer vs the pressed rack's row. */
  const rackStep = (d: Drag): { dRow: number; dTile: number } => {
    const plan = computeFloorPlan(colo);
    const a = layout.assignments.find((x) => x.id === d.id);
    const order = rowOrder(colo);
    const from = order.findIndex((r) => r.id === a?.rowId);
    const row = order[from];
    const fromRect = row && plan.rects.get(row.id);
    if (!a || !row || !fromRect) return { dRow: 0, dTile: 0 };
    let best = { i: from, dist: Infinity };
    order.forEach((r, i) => {
      const rect = plan.rects.get(r.id);
      if (!rect) return;
      const dist = Math.hypot(Math.max(rect.x - d.x, 0, d.x - rect.x - rect.widthMm), Math.max(rect.y - d.y, 0, d.y - rect.y - rect.depthMm));
      if (dist < best.dist) best = { i, dist };
    });
    const to = order[best.i];
    const toRect = plan.rects.get(to.id)!;
    // Tile offset: where the pointer is in the target row vs where it was pressed in its own row.
    const t0 = (d.y0 - fromRect.y) / row.tileWidthMm;
    const t1 = (d.y - toRect.y) / to.tileWidthMm;
    return { dRow: best.i - from, dTile: Math.round(t1 - t0) };
  };

  /** Layout with the drag applied (or the layout itself when not dragging). */
  const computePreview = (d: Drag | undefined): DcLayout => {
    if (!d?.moved) return layout;
    const dx = d.x - d.x0;
    const dy = d.y - d.y0;
    const plan = computeFloorPlan(colo);
    switch (d.kind) {
      case 'row':
      case 'aisle': {
        const r = plan.rects.get(d.id);
        // The band's own centre, moved with the pointer, picks the row block and the slot in it.
        return r
          ? updateColo(layout, colo.id, (c) => ({
              ...c,
              sequence: reorderTo(c, d.id, r.x + r.widthMm / 2 + dx, r.y + Math.min(r.depthMm, 2000) / 2 + dy),
            }))
          : layout;
      }
      case 'tray': {
        const t = colo.trays.find((x) => x.id === d.id);
        // Floating trays slide north–south only (they always run across the rows).
        if (t?.floating) {
          const y = Math.max(0, Math.min(colo.room.depthMm - t.widthMm, snap((t.y ?? 0) + dy)));
          return updateColo(layout, colo.id, (c) => ({
            ...c,
            trays: c.trays.map((x) => (x.id === d.id ? { ...x, y } : x)),
          }));
        }
        const overId = nearestBand(plan, d.x, d.y);
        return overId
          ? updateColo(layout, colo.id, (c) => ({
              ...c,
              trays: c.trays.map((x) => (x.id === d.id ? { ...x, overId, offsetMm: x.overId === overId ? x.offsetMm : undefined } : x)),
            }))
          : layout;
      }
      case 'aisle-width': {
        const a = colo.aisles.find((x) => x.id === d.id);
        if (!a) return layout;
        const widthMm = aisleWidth(a.widthMm, a.cross ? dy : dx);
        return updateColo(layout, colo.id, (c) => ({
          ...c,
          aisles: c.aisles.map((x) => (x.id === d.id ? { ...x, widthMm } : x)),
        }));
      }
      case 'assignment': {
        const s = rackStep(d);
        const r = moveAssignments(lib, designs, layout, d.ids, s.dRow, s.dTile);
        return r.error ? layout : r.layout;
      }
      case 'facility':
        return updateColo(layout, colo.id, (c) => ({
          ...c,
          facilities: c.facilities.map((f) =>
            f.id === d.id ? { ...f, ...clampToRoom(c, snap(f.x + dx), snap(f.y + dy), f.widthMm, f.depthMm) } : f,
          ),
        }));
      case 'door': {
        // Doors slide along the walls: the pointer picks the nearest wall and the spot on it.
        const spot = nearestWallSpot(colo, d.x, d.y, colo.doors.find((x) => x.id === d.id)?.widthMm ?? 0);
        return updateColo(layout, colo.id, (c) => ({
          ...c,
          doors: c.doors.map((x) => (x.id === d.id ? clampDoor(c, { ...x, ...spot }) : x)),
        }));
      }
    }
    return layout;
  };

  const preview = (): DcLayout => computePreview(drag);

  /** Commits the drag. Returns true when something was dragged (callers then skip the click). */
  const end = (): boolean => {
    const d = pressRef.current;
    pressRef.current = undefined;
    if (!d?.moved) return false;
    setDrag(undefined);
    const p = computePreview(d);
    const pc = findColo(p, colo.id) ?? colo;
    if (d.kind === 'row' || d.kind === 'aisle') editor.setSequence(pc.sequence);
    else if (d.kind === 'tray') {
      const t = pc.trays.find((x) => x.id === d.id);
      if (t?.floating) editor.moveFloatingTray(d.id, t.y ?? 0);
      else if (t?.overId) editor.moveTray(d.id, t.overId);
    } else if (d.kind === 'aisle-width') {
      const a = pc.aisles.find((x) => x.id === d.id);
      if (a) editor.updateElement('aisles', d.id, { widthMm: a.widthMm });
    } else if (d.kind === 'assignment') {
      const s = rackStep(d);
      editor.moveRacks(d.ids, s.dRow, s.dTile);
    } else if (d.kind === 'door') {
      const door = pc.doors.find((x) => x.id === d.id);
      if (door) editor.moveDoor(d.id, door.wall, door.offsetMm);
    } else {
      const f = pc.facilities.find((x) => x.id === d.id);
      if (f) editor.moveFacility(d.id, f.x, f.y);
    }
    return true;
  };

  /** While dragging racks: why they cannot go where the pointer is (shown on the canvas). */
  const rackProblem = (): string | undefined => {
    if (drag?.kind !== 'assignment' || !drag.moved) return undefined;
    const s = rackStep(drag);
    return moveAssignments(lib, designs, layout, drag.ids, s.dRow, s.dTile).error;
  };

  return { start, move, end, preview, rackProblem, dragging: drag?.moved ? drag : undefined };
}
