import { pruneFacilityLinks } from './facility-load';
import type { DcLayout } from './types';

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
    rows: list === 'rows' ? layout.rows.filter((x) => !drop.has(x.id)) : layout.rows,
    aisles: list === 'aisles' ? layout.aisles.filter((x) => !drop.has(x.id)) : layout.aisles,
    // Trays over / spanning a deleted band go with it.
    trays: layout.trays.filter(
      (t) => !(list === 'trays' && drop.has(t.id)) && ![t.overId, t.fromId, t.toId].some((x) => x !== undefined && drop.has(x)),
    ),
    facilities: list === 'facilities' ? layout.facilities.filter((x) => !drop.has(x.id)) : layout.facilities,
    doors: list === 'doors' ? layout.doors.filter((x) => !drop.has(x.id)) : layout.doors,
    sequence: layout.sequence.filter((x) => !drop.has(x)),
  };
  return pruneFacilityLinks(removeAssignments(next, removedAssignmentIds));
}
