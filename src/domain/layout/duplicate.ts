import { autoRackLabelKind, nextSequentialLabel, rackLabel } from './assign';
import { addDoor } from './doors';
import { addColo, duplicateColo, duplicateColos } from './colos';

export { addColo, duplicateColo, duplicateColos };
import { FACILITY_PREFIX, nextFacilityName } from './factory';
import { clampFloatingTrayY, clampToRoom } from './geometry';
import { uniqueId } from '../ids';
import {
  coloOfElement,
  updateColo,
  type Aisle,
  type CableTray,
  type CrossRackCable,
  type DcLayout,
  type Facility,
  type RackAssignment,
  type Row,
} from './types';

export type DuplicableKind = 'row' | 'aisle' | 'tray' | 'facility' | 'door';

/** Next free "Row N" name within a colo. */
function nextRowName(rows: Row[]): string {
  const used = new Set(rows.map((r) => r.name.trim()));
  let n = rows.length + 1;
  while (used.has(`Row ${n}`)) n++;
  return `Row ${n}`;
}

/** Next free sequential name when duplicating a facility ("PDU 1" -> "PDU 2", "UPS" -> "UPS 2"). */
function nextDuplicateFacilityName(facilities: readonly Facility[], src: Facility): string {
  const defaultPrefix = FACILITY_PREFIX[src.kind];
  if (src.name === defaultPrefix || new RegExp(`^${defaultPrefix} \\d+$`).test(src.name)) {
    return nextFacilityName(facilities, src.kind);
  }
  const used = new Set(facilities.map((f) => f.name));
  return nextSequentialLabel(used, src.name);
}

/**
 * Copies the given elements; returns the new layout and the copies' ids.
 * - row: copy (with its racks: automatic labels updated to the new row with colo prefix, custom labels sequentially
 *   suffixed so floor labels stay unique across the DC, and intra-selection power/CDU `serves` + `crossCables` remapped
 *   to the copied racks while dropping unselected cross-row references) added at the east end of its colo's sequence;
 * - aisle: copy added at the east end of its colo's sequence;
 *   several rows/aisles are copied in their west-to-east order, so a selected block repeats as a block;
 * - tray: copy over the nearest aisle to the east that has no tray of the same kind (else same aisle); floating tray
 *   copies shift 1.2 m south and clamp inside the room;
 * - facility: copy offset 200 mm south-east.
 */
export function duplicateElements(l: DcLayout, kind: DuplicableKind, ids: string[]): { layout: DcLayout; ids: string[] } {
  let next = l;
  const created: string[] = [];
  const takenBandIds = () => next.colos.flatMap((c) => [...c.rows, ...c.aisles]).map((x) => x.id);
  const uniqueIds = [...new Set(ids)];
  const seqOrder = (id: string) => {
    for (let ci = 0; ci < l.colos.length; ci++) {
      const si = l.colos[ci].sequence.indexOf(id);
      if (si >= 0) return ci * 1_000_000 + si;
    }
    return Infinity;
  };
  // Rows/aisles copy in west-to-east order so the copies keep the originals' order.
  const ordered = kind === 'row' || kind === 'aisle'
    ? uniqueIds.sort((a, b) => seqOrder(a) - seqOrder(b))
    : uniqueIds;
  const rackIdMap = new Map<string, string>();
  const copiedRackIds = new Set<string>();

  for (const id of ordered) {
    if (kind === 'row') {
      const colo = coloOfElement(next, id);
      const src = colo?.rows.find((r) => r.id === id);
      if (!colo || !src) continue;
      const copy: Row = { ...structuredClone(src), id: uniqueId('row', takenBandIds()), name: nextRowName(colo.rows) };
      const taken = next.assignments.map((x) => x.id);
      const usedLabels = new Set(next.assignments.map((x) => x.label.trim()).filter(Boolean));
      const racks: RackAssignment[] = next.assignments
        .filter((a) => a.rowId === id)
        .map((a) => {
          const rid = uniqueId('r', taken);
          taken.push(rid);
          rackIdMap.set(a.id, rid);
          copiedRackIds.add(rid);
          const autoKind = autoRackLabelKind(src.name, a.startTile, a.label, colo.name);
          const candidate = autoKind === 'colo'
            ? rackLabel(colo.name, copy.name, a.startTile)
            : autoKind === 'legacy'
              ? rackLabel(copy.name, a.startTile)
              : a.label.trim() || rackLabel(colo.name, copy.name, a.startTile);
          const label = usedLabels.has(candidate) ? nextSequentialLabel(usedLabels, candidate) : candidate;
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
        ...updateColo(next, colo.id, (c) => ({
          ...c,
          rows: [...c.rows, copy],
          sequence: [...c.sequence, copy.id],
        })),
        assignments: [...next.assignments, ...racks],
      };
      created.push(copy.id);
    } else if (kind === 'aisle') {
      const colo = coloOfElement(next, id);
      const src = colo?.aisles.find((a) => a.id === id);
      if (!colo || !src) continue;
      const copy: Aisle = { ...src, id: uniqueId('aisle', takenBandIds()) };
      next = updateColo(next, colo.id, (c) => ({
        ...c,
        aisles: [...c.aisles, copy],
        sequence: [...c.sequence, copy.id],
      }));
      created.push(copy.id);
    } else if (kind === 'tray') {
      const colo = coloOfElement(next, id);
      const src = colo?.trays.find((t) => t.id === id);
      if (!colo || !src) continue;
      const allTrayIds = next.colos.flatMap((c) => c.trays).map((t) => t.id);
      if (src.floating) {
        // Floating tray copy: same span, 1.2 m further south, clamped inside the room.
        const y = clampFloatingTrayY(colo, (src.y ?? 0) + 1200, src.widthMm);
        const copy: CableTray = { ...src, id: uniqueId('tray', allTrayIds), y };
        next = updateColo(next, colo.id, (c) => ({ ...c, trays: [...c.trays, copy] }));
        created.push(copy.id);
        continue;
      }
      if (!src.overId) continue;
      // Next band of the same sort (row / aisle / cross aisle) east that has no tray of this kind.
      const sortOf = (bandId: string) =>
        colo.rows.some((r) => r.id === bandId)
          ? 'row'
          : colo.aisles.find((a) => a.id === bandId)?.cross
            ? 'cross'
            : 'aisle';
      const same = colo.sequence.filter((x) => sortOf(x) === sortOf(src.overId!));
      const after = same.slice(same.indexOf(src.overId!) + 1);
      const free = after.find((a) => !colo.trays.some((t) => t.overId === a && t.kind === src.kind));
      const copy: CableTray = { ...src, id: uniqueId('tray', allTrayIds), overId: free ?? src.overId };
      next = updateColo(next, colo.id, (c) => ({ ...c, trays: [...c.trays, copy] }));
      created.push(copy.id);
    } else if (kind === 'door') {
      const r = addDoor(next, id);
      next = r.layout;
      created.push(r.id);
    } else {
      const colo = coloOfElement(next, id);
      const src = colo?.facilities.find((f) => f.id === id);
      if (!colo || !src) continue;
      const allFacilityIds = next.colos.flatMap((c) => c.facilities).map((f) => f.id);
      const copy: Facility = {
        ...structuredClone(src),
        id: uniqueId(src.kind, allFacilityIds),
        name: nextDuplicateFacilityName(colo.facilities, src),
        ...clampToRoom(colo, src.x + 200, src.y + 200, src.widthMm, src.depthMm),
      };
      next = updateColo(next, colo.id, (c) => ({ ...c, facilities: [...c.facilities, copy] }));
      created.push(copy.id);
    }
  }

  if (copiedRackIds.size > 0) {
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
        const mapped = [
          ...new Set(
            a.serves
              .map((sid) => rackIdMap.get(sid))
              .filter((sid): sid is string => sid !== undefined),
          ),
        ];
        if (mapped.length > 0) return { ...a, serves: mapped };
        const { serves: _serves, ...rest } = a;
        return rest;
      }),
      ...(copiedCrossCables.length > 0 ? { crossCables: [...(next.crossCables ?? []), ...copiedCrossCables] } : {}),
    };
  }

  return { layout: next, ids: created };
}
