import { pruneFacilityLinks } from './facility-load';
import { removeColo, removeColos } from './colos';
import type { Colo, DcLayout } from './types';

export { removeColo, removeColos };

export type LayoutListName = 'rows' | 'aisles' | 'trays' | 'facilities' | 'doors';

/**
 * Removes rack assignments by id, pruning them from remaining power / CDU racks' `serves` lists (reverting `serves` to
 * `undefined` when every explicitly-served rack of a sidecar was removed) and dropping cross-rack cables attached to
 * any removed rack.
 */
export function removeAssignments(layout: DcLayout, ids: readonly string[]): DcLayout {
  const drop = new Set(ids);
  if (!drop.size) return layout;
  const assignments = layout.assignments
    .filter((a) => !drop.has(a.id))
    .map((a) => {
      if (!a.serves?.some((x) => drop.has(x))) return a;
      const kept = a.serves.filter((x) => !drop.has(x));
      return { ...a, serves: kept.length > 0 ? kept : undefined };
    });
  const crossCables = layout.crossCables?.filter(
    (c) => ![...c.from, ...c.to].some((e) => drop.has(e.assignmentId)),
  );
  return {
    ...layout,
    assignments,
    ...(layout.crossCables !== undefined ? { crossCables } : {}),
  };
}

function removeFromColo(c: Colo, list: LayoutListName, drop: ReadonlySet<string>): Colo {
  const rows = list === 'rows' ? c.rows.filter((x) => !drop.has(x.id)) : c.rows;
  const aisles = list === 'aisles' ? c.aisles.filter((x) => !drop.has(x.id)) : c.aisles;
  const trays = c.trays.filter(
    (t) => !(list === 'trays' && drop.has(t.id)) && ![t.overId, t.fromId, t.toId].some((x) => x !== undefined && drop.has(x)),
  );
  const facilities = list === 'facilities' ? c.facilities.filter((x) => !drop.has(x.id)) : c.facilities;
  const doors = list === 'doors' ? c.doors.filter((x) => !drop.has(x.id)) : c.doors;
  const sequence = c.sequence.filter((x) => !drop.has(x));
  if (
    rows.length === c.rows.length &&
    aisles.length === c.aisles.length &&
    trays.length === c.trays.length &&
    facilities.length === c.facilities.length &&
    doors.length === c.doors.length &&
    sequence.length === c.sequence.length
  ) {
    return c;
  }
  return { ...c, rows, aisles, trays, facilities, doors, sequence };
}

/**
 * Removes floor-plan elements (`rows`, `aisles`, `trays`, `facilities`, `doors`) and cleans up dependent state:
 * - `sequence` entries and trays over / spanning removed rows or aisles;
 * - facility `rowIds` / `aisleIds` pointing at removed rows or aisles;
 * - when removing rows, their rack assignments plus any `serves` and `crossCables` references to those racks.
 */
export function removeLayoutElements(layout: DcLayout, list: LayoutListName, ids: readonly string[]): DcLayout {
  const drop = new Set(ids);
  if (!drop.size) return layout;
  const removedAssignmentIds = list === 'rows'
    ? layout.assignments.filter((a) => drop.has(a.rowId)).map((a) => a.id)
    : [];
  const next: DcLayout = {
    ...layout,
    colos: layout.colos.map((c) => removeFromColo(c, list, drop)),
  };
  return pruneFacilityLinks(removeAssignments(next, removedAssignmentIds));
}
