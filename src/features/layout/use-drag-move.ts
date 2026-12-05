import { useCallback, useMemo, useRef, useState, type PointerEvent } from 'react';
import type { Library } from '../../domain/library/library';
import { findColo, updateColo, type DcLayout, type RackAssignment } from '../../domain/layout/types';
import { newColo } from '../../domain/layout/factory';
import { computeFloorPlan, nearestBand, reorderTo, rowOrder } from '../../domain/layout/floor-plan';
import { clampFloatingTrayY, clampToRoom, snap } from '../../domain/layout/geometry';
import { clampDoor, nearestWallSpot } from '../../domain/layout/doors';
import { moveAssignments } from '../../domain/layout/move';
import type { DesignLookup } from '../../domain/layout/tiles';
import { resolvePlanPoint } from './plan-point';
import type { DragKind } from './selection';
import type { LayoutEditor } from './use-layout-editor';

interface Drag {
  kind: DragKind;
  id: string;
  /** Racks dragged together (the selection, when the pressed rack is in it). */
  ids: string[];
  pointerId?: number;
  /** Pointer position at press (mm). */
  x0: number;
  y0: number;
  /** Current pointer position (mm). */
  x: number;
  y: number;
  moved: boolean;
  /** Cached discrete `(dRow, dTile)` step when `kind === 'assignment'`. */
  dRow?: number;
  dTile?: number;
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
export function useDragMove(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
  editor: LayoutEditor,
  coloId?: string,
  assignmentById?: ReadonlyMap<string, RackAssignment>,
) {
  const pressRef = useRef<Drag | undefined>(undefined);
  const [drag, setDrag] = useState<Drag>();
  const colo = useMemo(() => findColo(layout, coloId) ?? newColo(), [layout, coloId]);
  const rotation = layout.viewRotation ?? 0;

  const coloGeom = useMemo(() => {
    const plan = computeFloorPlan(colo);
    const order = rowOrder(colo);
    const orderIdx = new Map(order.map((r, i) => [r.id, i]));
    return { plan, order, orderIdx };
  }, [colo]);

  const computeRackStep = useCallback(
    (y0: number, x: number, y: number, id: string): { dRow: number; dTile: number } => {
      const a = assignmentById ? assignmentById.get(id) : layout.assignments.find((item) => item.id === id);
      if (!a) return { dRow: 0, dTile: 0 };
      const { plan, order, orderIdx } = coloGeom;
      const from = orderIdx.get(a.rowId) ?? -1;
      const row = order[from];
      const fromRect = row && plan.rects.get(row.id);
      if (!row || !fromRect) return { dRow: 0, dTile: 0 };
      let bestI = from;
      let bestDist = Infinity;
      for (let i = 0; i < order.length; i++) {
        const r = order[i]!;
        const rect = plan.rects.get(r.id);
        if (!rect) continue;
        const dist = Math.hypot(
          Math.max(rect.x - x, 0, x - rect.x - rect.widthMm),
          Math.max(rect.y - y, 0, y - rect.y - rect.depthMm),
        );
        if (dist < bestDist) {
          bestDist = dist;
          bestI = i;
        }
      }
      const to = order[bestI]!;
      const toRect = plan.rects.get(to.id)!;
      // Tile offset: where the pointer is in the target row vs where it was pressed in its own row.
      const t0 = (y0 - fromRect.y) / row.tileWidthMm;
      const t1 = (y - toRect.y) / to.tileWidthMm;
      return { dRow: bestI - from, dTile: Math.round(t1 - t0) };
    },
    [assignmentById, coloGeom, layout.assignments],
  );

  const start = (kind: DragKind, id: string, ids: string[] = [id]) => (e: PointerEvent<SVGElement>) => {
    if (e.button !== undefined && e.button !== 0) return;
    const svg = e.currentTarget.closest('svg') as SVGSVGElement | null;
    if (!svg) return;
    const pt = resolvePlanPoint(svg, e.clientX, e.clientY, rotation, colo.room.widthMm, colo.room.depthMm);
    try {
      svg.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic pointer events in tests may not have an active pointerId.
    }
    pressRef.current = {
      kind,
      id,
      ids,
      pointerId: e.pointerId,
      x0: pt.x,
      y0: pt.y,
      x: pt.x,
      y: pt.y,
      moved: false,
      dRow: 0,
      dTile: 0,
    };
  };

  const move = (e: PointerEvent<SVGSVGElement>) => {
    const cur = pressRef.current;
    if (!cur) return;
    if (cur.pointerId !== undefined && e.pointerId !== undefined && e.pointerId !== cur.pointerId) return;
    const pt = resolvePlanPoint(e.currentTarget, e.clientX, e.clientY, rotation, colo.room.widthMm, colo.room.depthMm);
    const moved = cur.moved || Math.hypot(pt.x - cur.x0, pt.y - cur.y0) > DRAG_START_MM;
    let dRow = cur.dRow ?? 0;
    let dTile = cur.dTile ?? 0;
    if (moved && cur.kind === 'assignment') {
      const step = computeRackStep(cur.y0, pt.x, pt.y, cur.id);
      dRow = step.dRow;
      dTile = step.dTile;
    }
    const next: Drag = { ...cur, x: pt.x, y: pt.y, moved, dRow, dTile };
    pressRef.current = next;
    if (!moved) return;
    if (cur.moved && cur.kind === 'assignment' && dRow === cur.dRow && dTile === cur.dTile) return;
    setDrag(next);
  };

  /** Layout with the drag applied (or the layout itself when not dragging), plus any rack-move error. */
  const evaluateDrag = useCallback(
    (d: Drag | undefined): { layout: DcLayout; rackError?: string } => {
      if (!d?.moved) return { layout };
      const dx = d.x - d.x0;
      const dy = d.y - d.y0;
      const { plan } = coloGeom;
      switch (d.kind) {
        case 'row':
        case 'aisle': {
          const r = plan.rects.get(d.id);
          return {
            layout: r
              ? updateColo(layout, colo.id, (c) => ({
                  ...c,
                  sequence: reorderTo(c, d.id, r.x + r.widthMm / 2 + dx, r.y + Math.min(r.depthMm, 2000) / 2 + dy),
                }))
              : layout,
          };
        }
        case 'tray': {
          const t = colo.trays.find((x) => x.id === d.id);
          if (t?.floating) {
            const y = clampFloatingTrayY(colo, (t.y ?? 0) + dy, t.widthMm);
            return {
              layout: updateColo(layout, colo.id, (c) => ({
                ...c,
                trays: c.trays.map((x) => (x.id === d.id ? { ...x, y } : x)),
              })),
            };
          }
          const overId = nearestBand(plan, d.x, d.y);
          return {
            layout: overId
              ? updateColo(layout, colo.id, (c) => ({
                  ...c,
                  trays: c.trays.map((x) =>
                    x.id === d.id ? { ...x, overId, offsetMm: x.overId === overId ? x.offsetMm : undefined } : x,
                  ),
                }))
              : layout,
          };
        }
        case 'aisle-width': {
          const a = colo.aisles.find((x) => x.id === d.id);
          if (!a) return { layout };
          const widthMm = aisleWidth(a.widthMm, a.cross ? dy : dx);
          return {
            layout: updateColo(layout, colo.id, (c) => ({
              ...c,
              aisles: c.aisles.map((x) => (x.id === d.id ? { ...x, widthMm } : x)),
            })),
          };
        }
        case 'assignment': {
          const step =
            d.dRow !== undefined && d.dTile !== undefined
              ? { dRow: d.dRow, dTile: d.dTile }
              : computeRackStep(d.y0, d.x, d.y, d.id);
          const r = moveAssignments(lib, designs, layout, d.ids, step.dRow, step.dTile);
          return { layout: r.error ? layout : r.layout, rackError: r.error };
        }
        case 'facility':
          return {
            layout: updateColo(layout, colo.id, (c) => ({
              ...c,
              facilities: c.facilities.map((f) =>
                f.id === d.id ? { ...f, ...clampToRoom(c, snap(f.x + dx), snap(f.y + dy), f.widthMm, f.depthMm) } : f,
              ),
            })),
          };
        case 'door': {
          const spot = nearestWallSpot(colo, d.x, d.y, colo.doors.find((x) => x.id === d.id)?.widthMm ?? 0);
          return {
            layout: updateColo(layout, colo.id, (c) => ({
              ...c,
              doors: c.doors.map((x) => (x.id === d.id ? clampDoor(c, { ...x, ...spot }) : x)),
            })),
          };
        }
      }
      return { layout };
    },
    [colo, coloGeom, computeRackStep, designs, layout, lib],
  );

  const evaluated = useMemo(() => evaluateDrag(drag), [drag, evaluateDrag]);

  const preview = (): DcLayout => evaluated.layout;

  /** Commits the drag. Returns true when something was dragged (callers then skip the click). */
  const end = (e?: PointerEvent<SVGSVGElement>): boolean => {
    const d = pressRef.current;
    if (!d) return false;
    if (d.pointerId !== undefined && e?.pointerId !== undefined && e.pointerId !== d.pointerId) return false;
    pressRef.current = undefined;
    if (!d.moved) return false;
    setDrag(undefined);
    if (d.kind === 'assignment') {
      const step = computeRackStep(d.y0, d.x, d.y, d.id);
      editor.moveRacks(d.ids, step.dRow, step.dTile);
      return true;
    }
    const p = evaluateDrag(d).layout;
    const pc = findColo(p, colo.id) ?? colo;
    if (d.kind === 'row' || d.kind === 'aisle') editor.setSequence(pc.sequence);
    else if (d.kind === 'tray') {
      const t = pc.trays.find((x) => x.id === d.id);
      if (t?.floating) editor.moveFloatingTray(d.id, t.y ?? 0);
      else if (t?.overId) editor.moveTray(d.id, t.overId);
    } else if (d.kind === 'aisle-width') {
      const a = pc.aisles.find((x) => x.id === d.id);
      if (a) editor.updateElement('aisles', d.id, { widthMm: a.widthMm });
    } else if (d.kind === 'door') {
      const door = pc.doors.find((x) => x.id === d.id);
      if (door) editor.moveDoor(d.id, door.wall, door.offsetMm);
    } else {
      const f = pc.facilities.find((x) => x.id === d.id);
      if (f) editor.moveFacility(d.id, f.x, f.y);
    }
    return true;
  };

  const cancel = (e?: PointerEvent<SVGSVGElement>): void => {
    const d = pressRef.current;
    if (!d) return;
    if (d.pointerId !== undefined && e?.pointerId !== undefined && e.pointerId !== d.pointerId) return;
    pressRef.current = undefined;
    try {
      const svg = e?.currentTarget;
      if (d.pointerId !== undefined && svg?.hasPointerCapture?.(d.pointerId)) {
        svg.releasePointerCapture(d.pointerId);
      }
    } catch {
      // Synthetic pointer events in tests may not have an active pointerId.
    }
    if (d.moved) setDrag(undefined);
  };

  /** While dragging racks: why they cannot go where the pointer is (shown on the canvas). */
  const rackProblem = (): string | undefined => evaluated.rackError;

  return { start, move, end, cancel, preview, rackProblem, dragging: drag?.moved ? drag : undefined };
}
