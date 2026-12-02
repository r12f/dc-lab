import { uniqueIdAllocator } from '../ids';
import { autoRackLabelKind, rackLabel, sequentialLabelAllocator } from './assign';
import { pruneFacilityLinks } from './facility-load';
import { newColo } from './factory';
import { rectOutsideRoom, snap } from './geometry';
import { removeAssignments } from './remove';
import {
  updateColo,
  type Aisle,
  type CableTray,
  type Colo,
  type CrossRackCable,
  type DcLayout,
  type Door,
  type Facility,
  type RackAssignment,
  type Rect,
  type Row,
} from './types';

/** Default corridor spacing (mm) between adjacent colos on the DC plan. */
export const COLO_GAP_MM = 3000;

export function coloRect(c: Pick<Colo, 'x' | 'y' | 'room'>): Rect {
  return { x: c.x, y: c.y, widthMm: c.room.widthMm, depthMm: c.room.depthMm };
}

function rectsOverlap(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.widthMm && b.x < a.x + a.widthMm && a.y < b.y + b.depthMm && b.y < a.y + a.depthMm;
}

/** Next free `"colo-N"` identifier across `colos`. */
export function nextColoId(colos: readonly Pick<Colo, 'id'>[]): string {
  const used = new Set(colos.map((c) => c.id));
  let n = colos.length + 1;
  while (used.has(`colo-${n}`)) n++;
  return `colo-${n}`;
}

/** Next free `"C01"`, `"C02"`, … display name across `colos`. */
export function nextColoName(colos: readonly Pick<Colo, 'name'>[]): string {
  const used = new Set(colos.map((c) => c.name.trim()));
  let n = colos.length + 1;
  const fmt = (k: number) => `C${String(k).padStart(2, '0')}`;
  while (used.has(fmt(n))) n++;
  return fmt(n);
}

/** Validation message when a proposed colo name is empty or collides with another colo in `layout`. */
export function coloNameProblem(
  layout: Pick<DcLayout, 'colos'>,
  coloId: string,
  candidateName: string,
): string | undefined {
  const next = candidateName.trim();
  if (!next) return 'Colo name cannot be empty';
  if (layout.colos.some((c) => c.id !== coloId && c.name.trim() === next)) {
    return `Colo name "${next}" is already used`;
  }
  return undefined;
}

/** Overlapping colo pairs on the DC plan (`ids` of involved colos and human-readable warning strings). */
export function coloOverlaps(layout: Pick<DcLayout, 'colos'>): {
  ids: Set<string>;
  warnings: string[];
} {
  const ids = new Set<string>();
  const warnings: string[] = [];
  const colos = layout.colos;
  for (let i = 0; i < colos.length; i++) {
    const a = colos[i]!;
    const ra = coloRect(a);
    for (let j = i + 1; j < colos.length; j++) {
      const b = colos[j]!;
      if (rectsOverlap(ra, coloRect(b))) {
        ids.add(a.id);
        ids.add(b.id);
        warnings.push(`${a.name.trim() || a.id} overlaps ${b.name.trim() || b.id}`);
      }
    }
  }
  return { ids, warnings };
}

function defaultWhitespaceForRoom(room: Colo['room'], candidate?: Rect): Rect {
  if (candidate && !rectOutsideRoom(room, candidate)) {
    return { ...candidate };
  }
  const marginX = Math.min(3000, Math.floor(room.widthMm * 0.15));
  const marginY = Math.min(2000, Math.floor(room.depthMm * 0.15));
  return {
    x: marginX,
    y: marginY,
    widthMm: Math.max(1000, room.widthMm - marginX * 2),
    depthMm: Math.max(1000, room.depthMm - marginY * 2),
  };
}

function rightmostColo(colos: readonly Colo[]): Colo | undefined {
  if (!colos.length) return undefined;
  let best = colos[0]!;
  for (let i = 1; i < colos.length; i++) {
    const c = colos[i]!;
    if (c.x + c.room.widthMm > best.x + best.room.widthMm) best = c;
  }
  return best;
}

/**
 * Adds a new empty colo with the last colo's room size, placed east of the rightmost colo (`+ COLO_GAP_MM`),
 * or at `(0, 0)` with default room dimensions when the layout has no colos yet.
 */
export function addColo(layout: DcLayout): { layout: DcLayout; id: string } {
  const id = nextColoId(layout.colos);
  const name = nextColoName(layout.colos);
  const last = layout.colos.at(-1);
  const east = rightmostColo(layout.colos);
  if (!last || !east) {
    const created = newColo(id, name, 0, 0);
    return { id, layout: { ...layout, colos: [...layout.colos, created] } };
  }
  const room = { ...last.room };
  const whitespace = defaultWhitespaceForRoom(room, last.whitespace);
  const x = snap(east.x + east.room.widthMm + COLO_GAP_MM);
  const y = snap(east.y);
  const created: Colo = {
    ...newColo(id, name, x, y),
    room,
    whitespace,
  };
  return { id, layout: { ...layout, colos: [...layout.colos, created] } };
}

/** Moves one or more colos on the DC plan, snapping coordinates to `SNAP_MM` (`100 mm`). */
export function moveColos(
  layout: DcLayout,
  moves: ReadonlyArray<{ id: string; x: number; y: number }>,
): DcLayout {
  if (!moves.length) return layout;
  const byId = new Map(moves.map((m) => [m.id, { x: snap(m.x), y: snap(m.y) }]));
  let changed = false;
  const colos = layout.colos.map((c) => {
    const target = byId.get(c.id);
    if (!target || (c.x === target.x && c.y === target.y)) return c;
    changed = true;
    return { ...c, x: target.x, y: target.y };
  });
  return changed ? { ...layout, colos } : layout;
}

/** Moves a single colo on the DC plan, snapping `x, y` to `SNAP_MM` (`100 mm`). */
export function moveColo(layout: DcLayout, coloId: string, x: number, y: number): DcLayout {
  return updateColo(layout, coloId, (c) => {
    const nx = snap(x);
    const ny = snap(y);
    return c.x === nx && c.y === ny ? c : { ...c, x: nx, y: ny };
  });
}

/**
 * Duplicates one or more colos:
 * - copies rows, aisles, trays, facilities (with `rowIds` / `aisleIds` remapped), doors, and rack assignments with
 *   DC-unique IDs and relabelled racks (`C02-R01-01` for automatic labels, sequential suffixes for custom labels);
 * - remaps `serves` inside each copied colo (dropping references outside it and restoring `undefined` default policy
 *   when a non-empty `serves` list only pointed outside the colo);
 * - copies and remaps `crossCables` whose ends all lie inside the duplicated colo, dropping cables that leave it.
 */
export function duplicateColos(layout: DcLayout, coloIds: readonly string[]): { layout: DcLayout; ids: string[] } {
  const targetSet = new Set(coloIds);
  const targets = layout.colos.filter((c) => targetSet.has(c.id));
  if (!targets.length) return { layout, ids: [] };

  const allColos: Colo[] = [...layout.colos];
  const createdIds: string[] = [];

  const allocBandId = uniqueIdAllocator(
    (function* () {
      for (const c of layout.colos) {
        for (const r of c.rows) yield r.id;
        for (const a of c.aisles) yield a.id;
      }
    })(),
  );
  const allocTrayId = uniqueIdAllocator(
    (function* () {
      for (const c of layout.colos) {
        for (const t of c.trays) yield t.id;
      }
    })(),
  );
  const allocFacilityId = uniqueIdAllocator(
    (function* () {
      for (const c of layout.colos) {
        for (const f of c.facilities) yield f.id;
      }
    })(),
  );
  const allocDoorId = uniqueIdAllocator(
    (function* () {
      for (const c of layout.colos) {
        for (const d of c.doors) yield d.id;
      }
    })(),
  );
  const allocRackId = uniqueIdAllocator(
    (function* () {
      for (const a of layout.assignments) yield a.id;
    })(),
  );
  const allocCableId = uniqueIdAllocator(
    (function* () {
      for (const c of layout.crossCables ?? []) yield c.id;
    })(),
  );

  const usedColoIds = new Set<string>();
  const usedColoNames = new Set<string>();
  for (const c of layout.colos) {
    usedColoIds.add(c.id);
    const trimmed = c.name.trim();
    if (trimmed) usedColoNames.add(trimmed);
  }
  let nextColoIdCursor = allColos.length + 1;
  let nextColoNameCursor = allColos.length + 1;
  const allocColoSeqName = sequentialLabelAllocator(usedColoNames);
  const fmtColoName = (k: number) => `C${String(k).padStart(2, '0')}`;
  let east = rightmostColo(allColos);

  const usedRackLabels = new Set<string>();
  for (const a of layout.assignments) {
    const trimmed = a.label.trim();
    if (trimmed) usedRackLabels.add(trimmed);
  }
  const allocRackSeqLabel = sequentialLabelAllocator(usedRackLabels);

  const racksByColoId = new Map<string, RackAssignment[]>();
  const targetColoIdByRowId = new Map<string, string>();
  let duplicateTargetRowId = false;
  for (const src of targets) {
    racksByColoId.set(src.id, []);
    for (const r of src.rows) {
      if (targetColoIdByRowId.has(r.id)) duplicateTargetRowId = true;
      targetColoIdByRowId.set(r.id, src.id);
    }
  }
  const targetColoIdByRackId = new Map<string, string>();
  if (!duplicateTargetRowId) {
    for (const a of layout.assignments) {
      const cid = targetColoIdByRowId.get(a.rowId);
      if (cid !== undefined) {
        racksByColoId.get(cid)!.push(a);
        targetColoIdByRackId.set(a.id, cid);
      }
    }
  }

  const intraCablesByColoId = new Map<string, CrossRackCable[]>();
  if (!duplicateTargetRowId && layout.crossCables?.length) {
    for (const c of layout.crossCables) {
      const firstId = c.from[0]?.assignmentId ?? c.to[0]?.assignmentId;
      if (!firstId) continue;
      const cid = targetColoIdByRackId.get(firstId);
      if (cid === undefined) continue;
      let sameColo = true;
      for (const e of c.from) {
        if (targetColoIdByRackId.get(e.assignmentId) !== cid) {
          sameColo = false;
          break;
        }
      }
      if (sameColo) {
        for (const e of c.to) {
          if (targetColoIdByRackId.get(e.assignmentId) !== cid) {
            sameColo = false;
            break;
          }
        }
      }
      if (sameColo) {
        let list = intraCablesByColoId.get(cid);
        if (!list) {
          list = [];
          intraCablesByColoId.set(cid, list);
        }
        list.push(c);
      }
    }
  }

  const addedAssignments: RackAssignment[] = [];
  const addedCrossCables: CrossRackCable[] = [];

  for (const src of targets) {
    let idNum = Math.max(allColos.length + 1, nextColoIdCursor);
    while (usedColoIds.has(`colo-${idNum}`)) idNum++;
    const newId = `colo-${idNum}`;
    usedColoIds.add(newId);
    nextColoIdCursor = idNum + 1;

    const trimmedSrcName = src.name.trim();
    let newName: string;
    if (/^c\d+$/i.test(trimmedSrcName)) {
      let nameNum = Math.max(allColos.length + 1, nextColoNameCursor);
      while (usedColoNames.has(fmtColoName(nameNum))) nameNum++;
      newName = fmtColoName(nameNum);
      usedColoNames.add(newName);
      nextColoNameCursor = nameNum + 1;
    } else {
      newName = allocColoSeqName(trimmedSrcName || 'C01');
    }

    const refEast = east ?? src;
    const nx = snap(refEast.x + refEast.room.widthMm + COLO_GAP_MM);
    const ny = snap(src.y);

    const rowIdMap = new Map<string, string>();
    const origRowById = new Map<string, Row>();
    const copyRowById = new Map<string, Row>();
    const copiedRows: Row[] = src.rows.map((r) => {
      const rid = allocBandId('row');
      rowIdMap.set(r.id, rid);
      origRowById.set(r.id, r);
      const copy: Row = { ...r, id: rid };
      copyRowById.set(rid, copy);
      return copy;
    });

    const aisleIdMap = new Map<string, string>();
    const copiedAisles: Aisle[] = src.aisles.map((a) => {
      const aid = allocBandId('aisle');
      aisleIdMap.set(a.id, aid);
      return { ...a, id: aid };
    });

    const bandIdMap = new Map<string, string>([...rowIdMap, ...aisleIdMap]);
    const sequence = src.sequence
      .map((id) => bandIdMap.get(id))
      .filter((id): id is string => id !== undefined);

    const copiedTrays: CableTray[] = src.trays.map((t) => {
      const tid = allocTrayId('tray');
      const copy: CableTray = { ...t, id: tid };
      if (copy.overId !== undefined) copy.overId = bandIdMap.get(copy.overId);
      if (copy.fromId !== undefined) copy.fromId = bandIdMap.get(copy.fromId);
      if (copy.toId !== undefined) copy.toId = bandIdMap.get(copy.toId);
      return copy;
    });

    const copiedFacilities: Facility[] = src.facilities.map((f) => {
      const fid = allocFacilityId(f.kind);
      const copy: Facility = { ...f, id: fid };
      if (copy.rowIds !== undefined) {
        copy.rowIds = copy.rowIds.map((id) => rowIdMap.get(id)).filter((id): id is string => id !== undefined);
      }
      if (copy.aisleIds !== undefined) {
        copy.aisleIds = copy.aisleIds.map((id) => aisleIdMap.get(id)).filter((id): id is string => id !== undefined);
      }
      return copy;
    });

    const copiedDoors: Door[] = src.doors.map((d) => {
      const did = allocDoorId('door');
      return { ...d, id: did };
    });

    const copyColo: Colo = {
      ...src,
      id: newId,
      name: newName,
      x: nx,
      y: ny,
      room: { ...src.room },
      whitespace: { ...src.whitespace },
      rows: copiedRows,
      aisles: copiedAisles,
      sequence,
      trays: copiedTrays,
      facilities: copiedFacilities,
      doors: copiedDoors,
    };
    allColos.push(copyColo);
    if (!east || copyColo.x + copyColo.room.widthMm > east.x + east.room.widthMm) {
      east = copyColo;
    }
    createdIds.push(newId);

    const srcRacks = duplicateTargetRowId
      ? layout.assignments.filter((a) => rowIdMap.has(a.rowId))
      : (racksByColoId.get(src.id) ?? []);
    const rackIdMap = new Map<string, string>();
    for (const a of srcRacks) {
      const rid = allocRackId('r');
      rackIdMap.set(a.id, rid);
    }

    for (const a of srcRacks) {
      const rid = rackIdMap.get(a.id)!;
      const origRow = origRowById.get(a.rowId)!;
      const newRowId = rowIdMap.get(a.rowId)!;
      const copyRow = copyRowById.get(newRowId)!;
      const autoKind = autoRackLabelKind(origRow.name, a.startTile, a.label, src.name);
      const candidate =
        autoKind !== undefined
          ? rackLabel(copyColo.name, copyRow.name, a.startTile)
          : a.label.trim() || rackLabel(copyColo.name, copyRow.name, a.startTile);
      const label = usedRackLabels.has(candidate)
        ? allocRackSeqLabel(candidate)
        : (usedRackLabels.add(candidate), candidate);

      const { serves: rawServes, ...restRack } = a;
      let nextServes: string[] | undefined;
      if (rawServes !== undefined) {
        if (rawServes.length === 0) {
          nextServes = [];
        } else {
          const mapped = [
            ...new Set(
              rawServes
                .map((sid) => rackIdMap.get(sid))
                .filter((sid): sid is string => sid !== undefined),
            ),
          ];
          nextServes = mapped.length > 0 ? mapped : undefined;
        }
      }

      addedAssignments.push({
        ...restRack,
        id: rid,
        rowId: newRowId,
        label,
        ...(nextServes !== undefined ? { serves: nextServes } : {}),
      });
    }

    const candidateCables = duplicateTargetRowId
      ? (layout.crossCables ?? [])
      : (intraCablesByColoId.get(src.id) ?? []);
    for (const c of candidateCables) {
      if (duplicateTargetRowId) {
        const ends = [...c.from, ...c.to];
        if (!ends.length || !ends.every((e) => rackIdMap.has(e.assignmentId))) continue;
      }
      const cid = allocCableId('xc');
      addedCrossCables.push({
        ...c,
        id: cid,
        from: c.from.map((e) => ({ ...e, assignmentId: rackIdMap.get(e.assignmentId)! })),
        to: c.to.map((e) => ({ ...e, assignmentId: rackIdMap.get(e.assignmentId)! })),
      });
    }
  }

  return {
    ids: createdIds,
    layout: {
      ...layout,
      colos: allColos,
      assignments: addedAssignments.length ? [...layout.assignments, ...addedAssignments] : layout.assignments,
      ...(addedCrossCables.length > 0
        ? { crossCables: [...(layout.crossCables ?? []), ...addedCrossCables] }
        : {}),
    },
  };
}

export function duplicateColo(layout: DcLayout, coloId: string): { layout: DcLayout; id?: string } {
  const r = duplicateColos(layout, [coloId]);
  return { layout: r.layout, id: r.ids[0] };
}

/**
 * Removes one or more colos from `layout`, deleting every rack in their rows and pruning any `serves` or
 * `crossCables` references touching those racks across the DC.
 */
export function removeColos(layout: DcLayout, coloIds: readonly string[]): DcLayout {
  const drop = new Set(coloIds);
  if (!drop.size) return layout;
  const colos = layout.colos.filter((c) => !drop.has(c.id));
  if (colos.length === layout.colos.length) return layout;
  const droppedRowIds = new Set(
    layout.colos.filter((c) => drop.has(c.id)).flatMap((c) => c.rows.map((r) => r.id)),
  );
  const removedAssignmentIds = layout.assignments
    .filter((a) => droppedRowIds.has(a.rowId))
    .map((a) => a.id);
  return pruneFacilityLinks(removeAssignments({ ...layout, colos }, removedAssignmentIds));
}

export function removeColo(layout: DcLayout, coloId: string): DcLayout {
  return removeColos(layout, [coloId]);
}
