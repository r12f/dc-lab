import { rackLabel } from './assign';
import { addDoor } from './doors';
import { FACILITY_PREFIX, nextFacilityName } from './factory';
import { clampFloatingTrayY, clampToRoom } from './geometry';
import { uniqueId } from '../ids';
import type { Aisle, CableTray, CrossRackCable, DcLayout, Facility, RackAssignment, Row } from './types';

export type DuplicableKind = 'row' | 'aisle' | 'tray' | 'facility' | 'door';

/** Next free "Row N" name. */
function nextRowName(rows: Row[]): string {
  const used = new Set(rows.map((r) => r.name));
  let n = rows.length + 1;
  while (used.has(`Row ${n}`)) n++;
  return `Row ${n}`;
}

/** Next free sequential name ("Compute-A" -> "Compute-A 2", "UPS 2" -> "UPS 3"). */
function nextSequentialName(used: ReadonlySet<string>, base: string): string {
  const numbered = base.match(/^(.*\S)\s+(\d+)$/);
  const stem = numbered ? numbered[1] : base;
  let n = numbered ? Number(numbered[2]) + 1 : 2;
  while (used.has(`${stem} ${n}`)) n++;
  return `${stem} ${n}`;
}

/** Next free sequential name when duplicating a facility ("PDU 1" -> "PDU 2", "UPS" -> "UPS 2"). */
function nextDuplicateFacilityName(facilities: readonly Facility[], src: Facility): string {
  const defaultPrefix = FACILITY_PREFIX[src.kind];
  if (src.name === defaultPrefix || new RegExp(`^${defaultPrefix} \\d+$`).test(src.name)) {
    return nextFacilityName(facilities, src.kind);
  }
  const used = new Set(facilities.map((f) => f.name));
  return nextSequentialName(used, src.name);
}

/**
 * Copies the given elements; returns the new layout and the copies' ids.
 * - row: copy (with its racks: automatic labels updated to the new row, custom labels sequentially suffixed so floor
 *   labels stay unique, and intra-selection power/CDU `serves` + `crossCables` remapped to the copied racks) added at
 *   the east end of the sequence;
 * - aisle: copy added at the east end of the sequence;
 *   several rows/aisles are copied in their west-to-east order, so a selected block repeats as a block;
 * - tray: copy over the nearest aisle to the east that has no tray of the same kind (else same aisle); floating tray
 *   copies shift 1.2 m south and clamp inside the room;
 * - facility: copy offset 200 mm south-east.
 */
export function duplicateElements(l: DcLayout, kind: DuplicableKind, ids: string[]): { layout: DcLayout; ids: string[] } {
  let next = l;
  const created: string[] = [];
  const takenIds = () => [...next.rows, ...next.aisles].map((x) => x.id);
  const uniqueIds = [...new Set(ids)];
  // Rows/aisles copy in west-to-east order so the copies keep the originals' order.
  const ordered = kind === 'row' || kind === 'aisle'
    ? uniqueIds.sort((a, b) => l.sequence.indexOf(a) - l.sequence.indexOf(b))
    : uniqueIds;
  const rackIdMap = new Map<string, string>();
  const copiedRackIds = new Set<string>();

  for (const id of ordered) {
    if (kind === 'row') {
      const src = next.rows.find((r) => r.id === id);
      if (!src) continue;
      const copy: Row = { ...structuredClone(src), id: uniqueId('row', takenIds()), name: nextRowName(next.rows) };
      const taken = next.assignments.map((x) => x.id);
      const usedLabels = new Set(next.assignments.map((x) => x.label));
      const racks: RackAssignment[] = next.assignments
        .filter((a) => a.rowId === id)
        .map((a) => {
          const rid = uniqueId('r', taken);
          taken.push(rid);
          rackIdMap.set(a.id, rid);
          copiedRackIds.add(rid);
          const candidate = a.label === rackLabel(src.name, a.startTile)
            ? rackLabel(copy.name, a.startTile)
            : a.label;
          const label = usedLabels.has(candidate) ? nextSequentialName(usedLabels, candidate) : candidate;
          usedLabels.add(label);
          return {
            ...a,
            id: rid,
            rowId: copy.id,
            label,
            ...(a.serves ? { serves: [...a.serves] } : {}),
          };
        });
      next = {
        ...next,
        rows: [...next.rows, copy],
        sequence: [...next.sequence, copy.id],
        assignments: [...next.assignments, ...racks],
      };
      created.push(copy.id);
    } else if (kind === 'aisle') {
      const src = next.aisles.find((a) => a.id === id);
      if (!src) continue;
      const copy: Aisle = { ...src, id: uniqueId('aisle', takenIds()) };
      next = { ...next, aisles: [...next.aisles, copy], sequence: [...next.sequence, copy.id] };
      created.push(copy.id);
    } else if (kind === 'tray') {
      const src = next.trays.find((t) => t.id === id);
      if (!src) continue;
      if (src.floating) {
        // Floating tray copy: same span, 1.2 m further south, clamped inside the room.
        const y = clampFloatingTrayY(next, (src.y ?? 0) + 1200, src.widthMm);
        const copy: CableTray = { ...src, id: uniqueId('tray', next.trays.map((t) => t.id)), y };
        next = { ...next, trays: [...next.trays, copy] };
        created.push(copy.id);
        continue;
      }
      if (!src.overId) continue;
      // Next band of the same sort (row / aisle / cross aisle) east that has no tray of this kind.
      const sortOf = (bandId: string) => (next.rows.some((r) => r.id === bandId) ? 'row' : next.aisles.find((a) => a.id === bandId)?.cross ? 'cross' : 'aisle');
      const same = next.sequence.filter((x) => sortOf(x) === sortOf(src.overId!));
      const after = same.slice(same.indexOf(src.overId!) + 1);
      const free = after.find((a) => !next.trays.some((t) => t.overId === a && t.kind === src.kind));
      const copy: CableTray = { ...src, id: uniqueId('tray', next.trays.map((t) => t.id)), overId: free ?? src.overId };
      next = { ...next, trays: [...next.trays, copy] };
      created.push(copy.id);
    } else if (kind === 'door') {
      const r = addDoor(next, id);
      next = r.layout;
      created.push(r.id);
    } else {
      const src = next.facilities.find((f) => f.id === id);
      if (!src) continue;
      const copy: Facility = {
        ...structuredClone(src),
        id: uniqueId(src.kind, next.facilities.map((f) => f.id)),
        name: nextDuplicateFacilityName(next.facilities, src),
        ...clampToRoom(next, src.x + 200, src.y + 200, src.widthMm, src.depthMm),
      };
      next = { ...next, facilities: [...next.facilities, copy] };
      created.push(copy.id);
    }
  }

  if (copiedRackIds.size > 0) {
    const validIds = new Set(next.assignments.map((a) => a.id));
    const takenCableIds = (next.crossCables ?? []).map((c) => c.id);
    const copiedCrossCables: CrossRackCable[] = [];
    for (const c of next.crossCables ?? []) {
      const ends = [...c.from, ...c.to];
      if (!ends.length || !ends.every((e) => rackIdMap.has(e.assignmentId))) continue;
      const cid = uniqueId('xc', takenCableIds);
      takenCableIds.push(cid);
      copiedCrossCables.push({
        ...c,
        id: cid,
        from: c.from.map((e) => ({ ...e, assignmentId: rackIdMap.get(e.assignmentId)! })),
        to: c.to.map((e) => ({ ...e, assignmentId: rackIdMap.get(e.assignmentId)! })),
      });
    }
    next = {
      ...next,
      assignments: next.assignments.map((a) => {
        if (!copiedRackIds.has(a.id) || !a.serves) return a;
        if (a.serves.length === 0) return a;
        const mapped = [...new Set(a.serves.map((sid) => rackIdMap.get(sid) ?? sid).filter((sid) => validIds.has(sid)))];
        return { ...a, serves: mapped.length > 0 ? mapped : undefined };
      }),
      ...(copiedCrossCables.length > 0 ? { crossCables: [...(next.crossCables ?? []), ...copiedCrossCables] } : {}),
    };
  }

  return { layout: next, ids: created };
}
