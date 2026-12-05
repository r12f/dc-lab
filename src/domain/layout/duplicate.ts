import { autoRackLabelKind, nextSequentialLabel, rackLabel, sequentialLabelAllocator } from './assign';
import { clampDoor } from './doors';
import { addColo, duplicateColo, duplicateColos } from './colos';

export { addColo, duplicateColo, duplicateColos };
import { FACILITY_PREFIX, nextFacilityName } from './factory';
import { clampFloatingTrayY, clampToRoom } from './geometry';
import { uniqueIdAllocator } from '../ids';
import {
  coloOfElement,
  updateColo,
  type Aisle,
  type CableTray,
  type Colo,
  type CrossRackCable,
  type DcLayout,
  type Door,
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
 * - facility: copy offset 200 mm south-east;
 * - door: copy (keeping `kind`, `swing`, `wall`, and `widthMm`, with a unique sequential name in its colo) placed
 *   beside the original on the same wall and clamped to the wall.
 */
export function duplicateElements(l: DcLayout, kind: DuplicableKind, ids: string[]): { layout: DcLayout; ids: string[] } {
  let next = l;
  const created: string[] = [];
  const uniqueIds = [...new Set(ids)];
  if (!uniqueIds.length) return { layout: l, ids: [] };

  if (kind === 'door') {
    const allocDoorId = uniqueIdAllocator(
      (function* () {
        for (const c of l.colos) for (const d of c.doors) yield d.id;
      })(),
    );
    const doorIndex = new Map<string, { colo: Colo; door: Door }>();
    for (const c of l.colos) {
      for (const d of c.doors) {
        if (!doorIndex.has(d.id)) doorIndex.set(d.id, { colo: c, door: d });
      }
    }
    const coloAlloc = new Map<
      string,
      {
        allocName: (rawName: string) => string;
        added: Door[];
      }
    >();
    const getColoDoorState = (colo: Colo) => {
      let st = coloAlloc.get(colo.id);
      if (!st) {
        const used = new Set<string>();
        for (const d of colo.doors) {
          const t = d.name.trim();
          if (t) used.add(t);
        }
        const allocSeq = sequentialLabelAllocator(used);
        let defaultCursor = colo.doors.length + 1;
        const added: Door[] = [];
        st = {
          added,
          allocName: (rawName: string) => {
            const trimmed = rawName.trim();
            if (trimmed) return allocSeq(trimmed);
            let n = Math.max(colo.doors.length + added.length + 1, defaultCursor);
            while (used.has(`Door ${n}`)) n++;
            const fallback = `Door ${n}`;
            used.add(fallback);
            defaultCursor = n + 1;
            return fallback;
          },
        };
        coloAlloc.set(colo.id, st);
      }
      return st;
    };

    for (const id of uniqueIds) {
      const hit = doorIndex.get(id);
      if (!hit) continue;
      const { colo, door: src } = hit;
      const st = getColoDoorState(colo);
      const copy = clampDoor(colo, {
        ...src,
        id: allocDoorId('door'),
        name: st.allocName(src.name),
        offsetMm: src.offsetMm + src.widthMm + 1000,
      });
      st.added.push(copy);
      created.push(copy.id);
    }

    if (!created.length) return { layout: l, ids: [] };
    return {
      ids: created,
      layout: {
        ...l,
        colos: l.colos.map((c) => {
          const st = coloAlloc.get(c.id);
          return st && st.added.length ? { ...c, doors: [...c.doors, ...st.added] } : c;
        }),
      },
    };
  }

  let ordered = uniqueIds;
  if (kind === 'row' || kind === 'aisle') {
    const seqOrderMap = new Map<string, number>();
    for (let ci = 0; ci < l.colos.length; ci++) {
      const seq = l.colos[ci]!.sequence;
      for (let si = 0; si < seq.length; si++) {
        seqOrderMap.set(seq[si]!, ci * 1_000_000 + si);
      }
    }
    ordered = [...uniqueIds].sort((a, b) => (seqOrderMap.get(a) ?? Infinity) - (seqOrderMap.get(b) ?? Infinity));
  }

  const allocBandId =
    kind === 'row' || kind === 'aisle'
      ? uniqueIdAllocator(
          (function* () {
            for (const c of l.colos) {
              for (const r of c.rows) yield r.id;
              for (const a of c.aisles) yield a.id;
            }
          })(),
        )
      : undefined;
  const allocTrayId =
    kind === 'tray'
      ? uniqueIdAllocator(
          (function* () {
            for (const c of l.colos) for (const t of c.trays) yield t.id;
          })(),
        )
      : undefined;
  const allocFacilityId =
    kind === 'facility'
      ? uniqueIdAllocator(
          (function* () {
            for (const c of l.colos) for (const f of c.facilities) yield f.id;
          })(),
        )
      : undefined;

  const rackIdMap = new Map<string, string>();
  const addedRacks: RackAssignment[] = [];
  const srcRacksByRowId = new Map<string, RackAssignment[]>();
  let allocRackId: ((base: string) => string) | undefined;
  let usedLabels: Set<string> | undefined;
  let allocSeqLabel: ((base: string) => string) | undefined;
  if (kind === 'row') {
    const targetRowSet = new Set(ordered);
    usedLabels = new Set<string>();
    for (const a of l.assignments) {
      const trimmed = a.label.trim();
      if (trimmed) usedLabels.add(trimmed);
      if (targetRowSet.has(a.rowId)) {
        let list = srcRacksByRowId.get(a.rowId);
        if (!list) {
          list = [];
          srcRacksByRowId.set(a.rowId, list);
        }
        list.push(a);
      }
    }
    allocRackId = uniqueIdAllocator(
      (function* () {
        for (const a of l.assignments) yield a.id;
      })(),
    );
    allocSeqLabel = sequentialLabelAllocator(usedLabels);
  }

  for (const id of ordered) {
    if (kind === 'row') {
      const colo = coloOfElement(next, id);
      const src = colo?.rows.find((r) => r.id === id);
      if (!colo || !src) continue;
      const copy: Row = { ...src, id: allocBandId!('row'), name: nextRowName(colo.rows) };
      for (const a of srcRacksByRowId.get(id) ?? []) {
        const rid = allocRackId!('r');
        rackIdMap.set(a.id, rid);
        const autoKind = autoRackLabelKind(src.name, a.startTile, a.label, colo.name);
        const candidate = autoKind === 'colo'
          ? rackLabel(colo.name, copy.name, a.startTile)
          : autoKind === 'legacy'
            ? rackLabel(copy.name, a.startTile)
            : a.label.trim() || rackLabel(colo.name, copy.name, a.startTile);
        const label = usedLabels!.has(candidate)
          ? allocSeqLabel!(candidate)
          : (usedLabels!.add(candidate), candidate);
        addedRacks.push({
          ...a,
          id: rid,
          rowId: copy.id,
          label,
          ...(a.serves ? { serves: [...a.serves] } : {}),
        });
      }
      next = updateColo(next, colo.id, (c) => ({
        ...c,
        rows: [...c.rows, copy],
        sequence: [...c.sequence, copy.id],
      }));
      created.push(copy.id);
    } else if (kind === 'aisle') {
      const colo = coloOfElement(next, id);
      const src = colo?.aisles.find((a) => a.id === id);
      if (!colo || !src) continue;
      const copy: Aisle = { ...src, id: allocBandId!('aisle') };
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
      if (src.floating) {
        // Floating tray copy: same span, 1.2 m further south, clamped inside the room.
        const y = clampFloatingTrayY(colo, (src.y ?? 0) + 1200, src.widthMm);
        const copy: CableTray = { ...src, id: allocTrayId!('tray'), y };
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
      const copy: CableTray = { ...src, id: allocTrayId!('tray'), overId: free ?? src.overId };
      next = updateColo(next, colo.id, (c) => ({ ...c, trays: [...c.trays, copy] }));
      created.push(copy.id);
    } else if (kind === 'facility') {
      const colo = coloOfElement(next, id);
      const src = colo?.facilities.find((f) => f.id === id);
      if (!colo || !src) continue;
      const copy: Facility = {
        ...structuredClone(src),
        id: allocFacilityId!(src.kind),
        name: nextDuplicateFacilityName(colo.facilities, src),
        ...clampToRoom(colo, src.x + 200, src.y + 200, src.widthMm, src.depthMm),
      };
      next = updateColo(next, colo.id, (c) => ({ ...c, facilities: [...c.facilities, copy] }));
      created.push(copy.id);
    } else {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }

  if (addedRacks.length > 0) {
    const allocCableId = uniqueIdAllocator(
      (function* () {
        for (const c of next.crossCables ?? []) yield c.id;
      })(),
    );
    const copiedCrossCables: CrossRackCable[] = [];
    for (const c of next.crossCables ?? []) {
      if (!c.from.length && !c.to.length) continue;
      if (!c.from.every((e) => rackIdMap.has(e.assignmentId)) || !c.to.every((e) => rackIdMap.has(e.assignmentId))) {
        continue;
      }
      const cid = allocCableId('xc');
      copiedCrossCables.push({
        ...c,
        id: cid,
        from: c.from.map((e) => ({ ...e, assignmentId: rackIdMap.get(e.assignmentId)! })),
        to: c.to.map((e) => ({ ...e, assignmentId: rackIdMap.get(e.assignmentId)! })),
      });
    }
    const remappedAddedRacks = addedRacks.map((a) => {
      if (!a.serves || a.serves.length === 0) return a;
      const mapped = [
        ...new Set(
          a.serves
            .map((sid) => rackIdMap.get(sid))
            .filter((sid): sid is string => sid !== undefined),
        ),
      ];
      if (mapped.length > 0) return { ...a, serves: mapped };
      const rest = { ...a };
      delete rest.serves;
      return rest;
    });
    next = {
      ...next,
      assignments: [...next.assignments, ...remappedAddedRacks],
      ...(copiedCrossCables.length > 0 ? { crossCables: [...(next.crossCables ?? []), ...copiedCrossCables] } : {}),
    };
  }

  return { layout: next, ids: created };
}
