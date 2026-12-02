import { uniqueId } from '../ids';
import { addColo, COLO_GAP_MM, nextColoId, nextColoName } from './colos';
import { clampFloatingTrayY, clampToRoom } from './geometry';

export { addColo, COLO_GAP_MM, nextColoId, nextColoName };
import { newAisle, newCrossAisle, newFacility, newFloatingTray, newRow, newTray, nextFacilityName } from './factory';
import { computeFloorPlan } from './floor-plan';
import {
  coloOfBand,
  coloOfElement,
  findColo,
  isDcLayout,
  updateColo,
  type Colo,
  type DcLayout,
  type FacilityKind,
} from './types';

/**
 * Where new elements go, derived from the current selection: the element it follows.
 * - `after`: row/aisle id in the sequence after which new rows/aisles are inserted (undefined = east end);
 * - `overId`: aisle a new aisle tray goes over;
 * - `rows` / `y`: rows a new floating tray spans (first..last) and where it goes north–south;
 * - `facilityId`: facility a new facility is placed next to.
 */
export interface InsertAnchor {
  after?: string;
  overId?: string;
  rows?: string[];
  y?: number;
  facilityId?: string;
  /** Door a new door is placed next to. */
  doorId?: string;
}

const pos = (c: Colo, id: string) => c.sequence.indexOf(id);
const isAisle = (c: Colo, id: string) => c.aisles.some((a) => a.id === id && !a.cross);
const isAnyAisle = (c: Colo, id: string) => c.aisles.some((a) => a.id === id);

/** Whether the colo has at least one aisle or cross aisle in its sequence for `+ Add -> Tray`. */
export function canAddTray(src: Colo | DcLayout, coloId?: string): boolean {
  const c = isDcLayout(src) ? findColo(src, coloId) : src;
  return Boolean(c && c.sequence.some((id) => isAnyAisle(c, id)));
}

/** Whether the colo has at least one non-cross row or aisle band for `+ Add -> Floating tray`. */
export function canAddFloatingTray(src: Colo | DcLayout, coloId?: string): boolean {
  const c = isDcLayout(src) ? findColo(src, coloId) : src;
  return Boolean(c && c.sequence.some((id) => c.rows.some((r) => r.id === id) || isAisle(c, id)));
}

/** First aisle at or east of sequence index `from`, else the last aisle west of it. */
function aisleFrom(c: Colo, from: number): string | undefined {
  const east = c.sequence.slice(from).find((id) => isAisle(c, id));
  return east ?? [...c.sequence.slice(0, from)].reverse().find((id) => isAisle(c, id));
}

/** Inserts `id` into the sequence right after `after` (or at the east end). */
function insertAfter(seq: string[], after: string | undefined, id: string): string[] {
  const i = after ? seq.indexOf(after) : -1;
  return i < 0 ? [...seq, id] : [...seq.slice(0, i + 1), id, ...seq.slice(i + 1)];
}

function allBandIds(l: DcLayout): string[] {
  return l.colos.flatMap((c) => [...c.rows, ...c.aisles]).map((x) => x.id);
}

export function addRowAfter(l: DcLayout, after?: string, coloId?: string): { layout: DcLayout; id: string } {
  const target = (coloId ? findColo(l, coloId) : undefined) ?? (after ? coloOfBand(l, after) : undefined) ?? l.colos[0];
  const id = uniqueId('row', allBandIds(l));
  if (!target) return { id, layout: l };
  const used = new Set(target.rows.map((r) => r.name));
  let n = target.rows.length + 1;
  while (used.has(`Row ${n}`)) n++;
  return {
    id,
    layout: updateColo(l, target.id, (c) => ({
      ...c,
      rows: [...c.rows, newRow(id, `Row ${n}`)],
      sequence: insertAfter(c.sequence, after, id),
    })),
  };
}

export function addAisleAfter(
  l: DcLayout,
  after?: string,
  cross = false,
  coloId?: string,
): { layout: DcLayout; id: string } {
  const target = (coloId ? findColo(l, coloId) : undefined) ?? (after ? coloOfBand(l, after) : undefined) ?? l.colos[0];
  const id = uniqueId('aisle', allBandIds(l));
  if (!target) return { id, layout: l };
  return {
    id,
    layout: updateColo(l, target.id, (c) => ({
      ...c,
      aisles: [...c.aisles, cross ? newCrossAisle(id) : newAisle(id)],
      sequence: insertAfter(c.sequence, after, id),
    })),
  };
}

/**
 * Adds a floating tray across the rows: from the westmost to the eastmost of `rows` (default: every row of the first
 * row block), at `y` (default: the middle of that block), snapped to 100 mm.
 */
export function addFloatingTray(
  l: DcLayout,
  rows?: string[],
  y?: number,
  coloId?: string,
): { layout: DcLayout; id?: string } {
  const target =
    (coloId ? findColo(l, coloId) : undefined) ??
    (rows?.length ? coloOfBand(l, rows[0]) : undefined) ??
    l.colos[0];
  if (!target) return { layout: l };
  const plan = computeFloorPlan(target);
  const inSeq = (ids: string[]) =>
    [...ids].filter((x) => plan.rects.has(x)).sort((a, b) => pos(target, a) - pos(target, b));
  const block0 = plan.bands.filter((b) => b.block === 0 && !b.cross).map((b) => b.id);
  const span = inSeq(rows?.length ? rows : block0);
  if (!span.length) return { layout: l };
  const first = plan.rects.get(span[0])!;
  const id = uniqueId('tray', l.colos.flatMap((c) => c.trays).map((t) => t.id));
  const rawY = y ?? first.y + Math.min(first.depthMm, plan.blocks[0]?.depthMm ?? first.depthMm) / 2;
  const tray = newFloatingTray(id, span[0], span[span.length - 1], 0);
  tray.y = clampFloatingTrayY(target, rawY, tray.widthMm);
  return {
    id,
    layout: updateColo(l, target.id, (c) => ({ ...c, trays: [...c.trays, tray] })),
  };
}

/** Adds an aisle tray over `overId`; without one, over the first aisle that has no tray yet (else the first aisle / cross aisle). */
export function addTrayOver(l: DcLayout, overId?: string, coloId?: string): { layout: DcLayout; id?: string } {
  const targetColo =
    (coloId ? findColo(l, coloId) : undefined) ??
    (overId ? coloOfBand(l, overId) : undefined) ??
    l.colos[0];
  if (!targetColo) return { layout: l };
  const validOver = overId && isAnyAisle(targetColo, overId) ? overId : undefined;
  const aisles = targetColo.sequence.filter((id) => isAisle(targetColo, id));
  const candidates = aisles.length ? aisles : targetColo.sequence.filter((id) => isAnyAisle(targetColo, id));
  const target = validOver ?? candidates.find((a) => !targetColo.trays.some((t) => t.overId === a)) ?? candidates[0];
  if (!target) return { layout: l };
  const id = uniqueId('tray', l.colos.flatMap((c) => c.trays).map((t) => t.id));
  return {
    id,
    layout: updateColo(l, targetColo.id, (c) => ({ ...c, trays: [...c.trays, newTray(id, target)] })),
  };
}

/** Adds a facility right of `nextTo` (same row of equipment), else along the north wall after the others. */
export function addFacilityNear(
  l: DcLayout,
  kind: FacilityKind,
  nextTo?: string,
  coloId?: string,
): { layout: DcLayout; id: string } {
  const target =
    (coloId ? findColo(l, coloId) : undefined) ??
    (nextTo ? coloOfElement(l, nextTo) : undefined) ??
    l.colos[0];
  const id = uniqueId(kind, l.colos.flatMap((c) => c.facilities).map((x) => x.id));
  if (!target) return { id, layout: l };
  const f = newFacility(id, kind, 0, 200, nextFacilityName(target.facilities, kind));
  const ref = target.facilities.find((x) => x.id === nextTo);
  const x = ref
    ? ref.x + ref.widthMm + 200
    : Math.max(200, ...target.facilities.filter((g) => g.y < 1000).map((g) => g.x + g.widthMm + 200));
  const y = ref ? ref.y : 200;
  return {
    id,
    layout: updateColo(l, target.id, (c) => ({
      ...c,
      facilities: [...c.facilities, { ...f, ...clampToRoom(c, x, y, f.widthMm, f.depthMm) }],
    })),
  };
}

/**
 * Anchor for "add after the selection":
 * - rows/aisles: after the last selected one in the sequence; a tray: after its band; a tile or rack: after its row;
 * - trays go over the selected row / aisle / cross aisle, the next aisle east of a selected tray's band, or the
 *   row of a selected tile / rack;
 * - facilities go next to the last selected facility.
 */
export function insertAnchor(
  l: DcLayout,
  sel:
    | { kind: 'row' | 'aisle' | 'tray' | 'facility' | 'door' | 'assignment'; ids: string[] }
    | { kind: 'tile'; tiles: { rowId: string; tile: number }[] }
    | undefined,
  coloId?: string,
): InsertAnchor {
  if (!sel) return {};
  const c =
    (coloId ? findColo(l, coloId) : undefined) ??
    (sel.kind === 'tile'
      ? sel.tiles[0] && coloOfBand(l, sel.tiles[0].rowId)
      : sel.kind === 'assignment'
        ? (() => {
            const first = l.assignments.find((a) => sel.ids.includes(a.id));
            return first && coloOfBand(l, first.rowId);
          })()
        : sel.ids[0]
          ? coloOfElement(l, sel.ids[0])
          : undefined) ??
    l.colos[0];
  if (!c) return {};
  const last = (ids: string[]) => [...ids].filter((id) => pos(c, id) >= 0).sort((a, b) => pos(c, a) - pos(c, b)).at(-1);
  switch (sel.kind) {
    case 'row':
    case 'aisle': {
      const after = last(sel.ids);
      if (!after) return {};
      return { after, overId: sel.kind === 'aisle' ? after : aisleFrom(c, pos(c, after) + 1), rows: sel.kind === 'row' ? sel.ids : undefined };
    }
    case 'tray': {
      const trays = c.trays.filter((t) => sel.ids.includes(t.id));
      const after = last(trays.map((t) => t.overId).filter((x): x is string => !!x));
      const fl = trays.find((t) => t.floating);
      // Next floating tray: same span, 1.2 m further south.
      const floating = fl ? { rows: [fl.fromId!, fl.toId!], y: (fl.y ?? 0) + 1200 } : {};
      return after ? { after, overId: aisleFrom(c, pos(c, after) + 1) ?? after, ...floating } : floating;
    }
    case 'facility':
      return { facilityId: sel.ids.at(-1) };
    case 'door':
      return { doorId: sel.ids.at(-1) };
    case 'tile': {
      const t = sel.tiles.at(-1);
      if (!t) return {};
      const r = computeFloorPlan(c).rects.get(t.rowId);
      const row = c.rows.find((x) => x.id === t.rowId);
      // A floating tray goes across the selected tiles' rows, at the last tile.
      const y = r && row ? r.y + t.tile * row.tileWidthMm : undefined;
      return { after: t.rowId, overId: aisleFrom(c, pos(c, t.rowId) + 1), rows: [...new Set(sel.tiles.map((x) => x.rowId))], y };
    }
    case 'assignment': {
      const racks = l.assignments.filter((a) => sel.ids.includes(a.id) && c.rows.some((r) => r.id === a.rowId));
      const rowId = racks.at(-1)?.rowId;
      return rowId ? { after: rowId, overId: aisleFrom(c, pos(c, rowId) + 1), rows: [...new Set(racks.map((a) => a.rowId))] } : {};
    }
  }
}
