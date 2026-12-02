import { useMemo } from 'react';
import type { Library } from '../../domain/library/library';
import {
  coloOfElement,
  coloOfRow,
  findColo,
  updateColo,
  type Aisle,
  type CableTray,
  type Colo,
  type DcLayout,
  type Door,
  type Facility,
  type FacilityKind,
  type Rect,
  type Row,
  type Wall,
} from '../../domain/layout/types';
import { addDoor, clampDoor } from '../../domain/layout/doors';
import { addColo as addColoTo, duplicateColos as duplicateColosIn, moveColo as moveColoIn, moveColos as moveColosIn, removeColos as removeColosIn } from '../../domain/layout/colos';
import { rotateBy } from '../../domain/layout/view-rotation';
import { addAisleAfter, addFacilityNear, addFloatingTray, addRowAfter, addTrayOver, type InsertAnchor } from '../../domain/layout/insert';
import { assignmentProblem, type DesignLookup } from '../../domain/layout/tiles';
import { assignTiles as assignTilesTo, duplicateRacks as duplicateRacksIn, uniqueRackLabel, type AssignResult, type TileRef } from '../../domain/layout/assign';
import { clampFloatingTrayY, clampToRoom, resizeColoRoom, snap } from '../../domain/layout/geometry';
import { reorderTo } from '../../domain/layout/floor-plan';
import { duplicateElements, type DuplicableKind } from '../../domain/layout/duplicate';
import { changeDesigns, moveAssignments, relabelAssignment, renameColo as renameColoIn, updateRows } from '../../domain/layout/move';
import { normalizeFacilityForKind } from '../../domain/layout/facility-load';
import { removeAssignments, removeLayoutElements, type LayoutListName } from '../../domain/layout/remove';
import { uniqueId } from '../../domain/ids';
import { useAppStore } from '../../state/store';

type ListName = LayoutListName;
type Element = Row | Aisle | CableTray | Facility | Door;

/** Commands on one DC layout (and its active colo). */
export function useLayoutEditor(lib: Library, designs: DesignLookup, layout: DcLayout | undefined, coloId?: string) {
  const update = useAppStore((s) => s.update);
  const undo = useAppStore((s) => s.undo);
  const redo = useAppStore((s) => s.redo);
  const mutate = (fn: (l: DcLayout) => DcLayout) => layout && update('layouts', layout.id, fn);
  const activeColoId = layout ? findColo(layout, coloId)?.id : undefined;

  const mutateActiveColo = (fn: (c: Colo) => Colo) =>
    mutate((l) => {
      const target = findColo(l, activeColoId);
      return target ? updateColo(l, target.id, fn) : l;
    });

  /** Applies a pure "add" to the layout and returns the new element's id (selected afterwards). */
  const add = (fn: (l: DcLayout) => { layout: DcLayout; id?: string }): string | undefined => {
    if (!layout) return undefined;
    const r = fn(layout);
    mutate(() => r.layout);
    return r.id;
  };
  // New rows/aisles go right after the anchor (the selection) in the active colo's sequence, else at the east end.
  const addRow = (anchor: InsertAnchor = {}) => add((l) => addRowAfter(l, anchor.after, activeColoId));
  const addAisle = (anchor: InsertAnchor = {}) => add((l) => addAisleAfter(l, anchor.after, false, activeColoId));
  /** Cross aisle after the selection: everything after it forms the next row block (south). */
  const addCrossAisle = (anchor: InsertAnchor = {}) => add((l) => addAisleAfter(l, anchor.after, true, activeColoId));
  const addTray = (anchor: InsertAnchor = {}) => add((l) => addTrayOver(l, anchor.overId, activeColoId));
  /** Floating tray across the selected rows (default: the first row block), at the selection's position. */
  const addFloating = (anchor: InsertAnchor = {}) => add((l) => addFloatingTray(l, anchor.rows, anchor.y, activeColoId));
  const addFacility = (kind: FacilityKind, anchor: InsertAnchor = {}) =>
    add((l) => addFacilityNear(l, kind, anchor.facilityId, activeColoId));
  const addDoorTo = (anchor: InsertAnchor = {}) => add((l) => addDoor(l, anchor.doorId, activeColoId));
  /** Moves a door to a wall position (kept on the wall). */
  const moveDoor = (id: string, wall: Wall, offsetMm: number) =>
    mutate((l) => {
      const owner = coloOfElement(l, id) ?? findColo(l, activeColoId);
      if (!owner) return l;
      return updateColo(l, owner.id, (c) => ({
        ...c,
        doors: c.doors.map((d) => (d.id === id ? clampDoor(c, { ...d, wall, offsetMm }) : d)),
      }));
    });

  function updateElement<T extends Element>(list: ListName, id: string, patch: Partial<T>) {
    updateElements<T>(list, [id], patch);
  }
  /** Applies the same patch to several elements (batch edit). */
  function updateElements<T extends Element>(list: ListName, ids: string[], patch: Partial<T>) {
    mutate((l) => {
      if (list === 'rows') {
        return updateRows(l, ids, patch as Partial<Row>);
      }
      const idSet = new Set(ids);
      let changed = false;
      const colos = l.colos.map((c) => {
        const items = c[list] as Element[];
        if (!items.some((e) => idSet.has(e.id))) return c;
        changed = true;
        return {
          ...c,
          [list]: items.map((e) => {
            if (!idSet.has(e.id)) return e;
            const merged = { ...e, ...patch };
            if (list === 'facilities') {
              const norm = normalizeFacilityForKind(lib, merged as Facility);
              return { ...norm, ...clampToRoom(c, norm.x, norm.y, norm.widthMm, norm.depthMm) };
            }
            if (list === 'doors') {
              return clampDoor(c, merged as Door);
            }
            return merged;
          }),
        };
      });
      return changed ? { ...l, colos } : l;
    });
  }
  /** Copies elements; returns the copies' ids (selected afterwards). */
  const duplicate = (kind: DuplicableKind, ids: string[]): string[] => {
    if (!layout) return [];
    const r = duplicateElements(layout, kind, ids);
    mutate(() => r.layout);
    return r.ids;
  };
  const removeElement = (list: ListName, id: string) => removeElements(list, [id]);
  const removeElements = (list: ListName, ids: string[]) =>
    mutate((l) => removeLayoutElements(l, list, ids));
  /** Rows a PDU feeds / hot aisles a cooling unit serves. */
  const setFacilityLinks = (id: string, patch: Pick<Facility, 'rowIds'> | Pick<Facility, 'aisleIds'>) =>
    mutate((l) => {
      const owner = coloOfElement(l, id) ?? findColo(l, activeColoId);
      if (!owner) return l;
      return updateColo(l, owner.id, (c) => ({
        ...c,
        facilities: c.facilities.map((f) => (f.id === id ? { ...f, ...patch } : f)),
      }));
    });

  /** Re-orders a row/aisle so its band centre lands nearest `centerX` (in the row block under `centerY`). */
  const reorder = (id: string, centerX: number, centerY?: number) =>
    mutate((l) => {
      const owner = coloOfElement(l, id) ?? findColo(l, activeColoId);
      if (!owner) return l;
      return updateColo(l, owner.id, (c) => ({ ...c, sequence: reorderTo(c, id, centerX, centerY) }));
    });
  const setSequence = (sequence: string[]) => mutateActiveColo((c) => ({ ...c, sequence }));
  /** Moves a floating tray north–south: north edge at `y`, snapped to 100 mm and kept in the room. */
  const moveFloatingTray = (id: string, y: number) =>
    mutate((l) => {
      const owner = coloOfElement(l, id) ?? findColo(l, activeColoId);
      if (!owner) return l;
      return updateColo(l, owner.id, (c) => ({
        ...c,
        trays: c.trays.map((t) => (t.id === id ? { ...t, y: clampFloatingTrayY(c, y, t.widthMm) } : t)),
      }));
    });
  /** Moves an aisle tray over another aisle (centred there). */
  const moveTray = (id: string, overId: string) =>
    mutate((l) => {
      const owner = coloOfElement(l, id) ?? findColo(l, activeColoId);
      if (!owner) return l;
      return updateColo(l, owner.id, (c) => ({
        ...c,
        trays: c.trays.map((t) => (t.id === id ? { ...t, overId, offsetMm: t.overId === overId ? t.offsetMm : undefined } : t)),
      }));
    });
  /** Moves a facility so its top-left is at (x, y), snapped and kept inside the room. */
  const moveFacility = (id: string, x: number, y: number) =>
    mutate((l) => {
      const owner = coloOfElement(l, id) ?? findColo(l, activeColoId);
      if (!owner) return l;
      return updateColo(l, owner.id, (c) => ({
        ...c,
        facilities: c.facilities.map((f) =>
          f.id === id ? { ...f, ...clampToRoom(c, snap(x), snap(y), f.widthMm, f.depthMm) } : f,
        ),
      }));
    });

  /** Assigns a design to a tile; returns an error message on failure. */
  const assign = (rowId: string, startTile: number, designId: string): string | undefined => {
    const owner = layout && coloOfRow(layout, rowId);
    const row = owner?.rows.find((r) => r.id === rowId);
    if (!layout || !owner || !row) return 'Unknown row';
    const problem = assignmentProblem(lib, designs, layout, row, startTile, designId);
    if (problem) return problem;
    mutate((l) => {
      const id = uniqueId('r', l.assignments.map((a) => a.id));
      const liveColo = coloOfRow(l, rowId) ?? owner;
      const liveRow = liveColo.rows.find((r) => r.id === rowId) ?? row;
      const usedLabels = new Set(l.assignments.map((a) => a.label.trim()).filter(Boolean));
      // Numbered by the tile the rack starts in (a 1.5-tile rack at 1.5 is "-02"), deduplicated against floor labels.
      const label = uniqueRackLabel(usedLabels, liveRow.name, startTile, liveColo.name);
      return { ...l, assignments: [...l.assignments, { id, rowId, startTile, designId, label }] };
    });
    return undefined;
  };
  /** Assigns one design to several tiles (tiles already taken or too short are skipped and reported). */
  const assignTiles = (tiles: TileRef[], designId: string): AssignResult => {
    if (!layout) return { layout: layout as never, ids: [], skipped: [] };
    const r = assignTilesTo(lib, designs, layout, tiles, designId);
    if (r.ids.length) mutate(() => r.layout);
    return r;
  };
  /** Copies racks into the next free tiles of their rows; returns the copies' ids and the skipped racks. */
  const duplicateRacks = (ids: string[]): AssignResult => {
    if (!layout) return { layout: layout as never, ids: [], skipped: [] };
    const r = duplicateRacksIn(lib, designs, layout, ids);
    if (r.ids.length) mutate(() => r.layout);
    return r;
  };
  const unassign = (id: string) => unassignAll([id]);
  /** Removes racks (and drops them from power / CDU racks' serve lists and cross-rack cables). */
  const unassignAll = (ids: string[]) => mutate((l) => removeAssignments(l, ids));
  /** Moves racks together by rows (in row order) and tiles; all or none. Returns the problem when they do not fit. */
  const moveRacks = (ids: string[], dRow: number, dTile: number): string | undefined => {
    if (!layout) return 'No layout';
    const r = moveAssignments(lib, designs, layout, ids, dRow, dTile);
    if (!r.error) mutate(() => r.layout);
    return r.error;
  };
  /** Puts another design on the racks in place (racks it does not fit are skipped). */
  const changeDesign = (ids: string[], designId: string) => {
    if (!layout) return { changed: 0, skipped: [] as string[] };
    const r = changeDesigns(lib, designs, layout, ids, designId);
    if (r.changed) mutate(() => r.layout);
    return r;
  };
  /** Sets which IT racks a power / CDU rack serves; undefined = the adjacent IT racks (default). */
  const setServes = (id: string, serves: string[] | undefined) =>
    mutate((l) => ({ ...l, assignments: l.assignments.map((a) => (a.id === id ? { ...a, serves } : a)) }));
  const relabel = (id: string, label: string) =>
    mutate((l) => relabelAssignment(l, id, label));

  /** DC BOM item pick for cross-rack cables (`<cable id>@<length>`); undefined = Generic. */
  const pickBomItem = (key: string, itemId: string | undefined) => mutate((l) => {
    const bomItems = { ...(l.bomItems ?? {}) };
    if (itemId) bomItems[key] = itemId; else delete bomItems[key];
    return { ...l, bomItems };
  });
  /** Sets a DC item BOM line's "SI may adjust" flag (`layout.bomSiAdjustable`). */
  const setSiAdjustable = (siKey: string, on: boolean) => mutate((l) => {
    const { [siKey]: _old, ...rest } = l.bomSiAdjustable ?? {};
    const next = on ? { ...rest, [siKey]: true } : rest;
    return { ...l, bomSiAdjustable: Object.keys(next).length ? next : undefined };
  });
  /** Replaces the layout's cross-rack cables. */
  const setCrossCables = (crossCables: DcLayout['crossCables']) => mutate((l) => ({ ...l, crossCables }));
  const setRoom = (room: Colo['room']) => mutateActiveColo((c) => resizeColoRoom(c, room));
  const setColoRoomById = (id: string, room: Colo['room']) =>
    mutate((l) => updateColo(l, id, (c) => resizeColoRoom(c, room)));
  const setWhitespace = (whitespace: Rect) => mutateActiveColo((c) => ({ ...c, whitespace }));
  const rename = (name: string) => mutate((l) => (l.name === name ? l : { ...l, name }));
  const addColo = () => add((l) => addColoTo(l));
  const duplicateColos = (ids: readonly string[]): string[] => {
    if (!layout) return [];
    const r = duplicateColosIn(layout, ids);
    if (r.ids.length) mutate(() => r.layout);
    return r.ids;
  };
  const removeColos = (ids: readonly string[]) => mutate((l) => removeColosIn(l, ids));
  const moveColo = (id: string, x: number, y: number) => mutate((l) => moveColoIn(l, id, x, y));
  const moveColos = (moves: ReadonlyArray<{ id: string; x: number; y: number }>) =>
    mutate((l) => moveColosIn(l, moves));
  const renameColoById = (id: string, name: string) => mutate((l) => renameColoIn(l, id, name));
  const renameColo = (name: string) =>
    mutate((l) => {
      const target = findColo(l, activeColoId);
      return target ? renameColoIn(l, target.id, name) : l;
    });
  const setColosPowerBudget = (ids: readonly string[], powerBudgetKw: number | undefined) =>
    mutate((l) => {
      const idSet = new Set(ids);
      let changed = false;
      const colos = l.colos.map((c) => {
        if (!idSet.has(c.id)) return c;
        if (powerBudgetKw === undefined) {
          if (c.powerBudgetKw === undefined) return c;
          changed = true;
          const { powerBudgetKw: _dropped, ...rest } = c;
          void _dropped;
          return rest;
        }
        if (c.powerBudgetKw === powerBudgetKw) return c;
        changed = true;
        return { ...c, powerBudgetKw };
      });
      return changed ? { ...l, colos } : l;
    });
  const setColoPowerBudgetById = (id: string, powerBudgetKw: number | undefined) =>
    setColosPowerBudget([id], powerBudgetKw);
  const setColoPowerBudget = (powerBudgetKw: number | undefined) =>
    mutateActiveColo((c) => {
      if (powerBudgetKw === undefined) {
        if (c.powerBudgetKw === undefined) return c;
        const { powerBudgetKw: _dropped, ...rest } = c;
        void _dropped;
        return rest;
      }
      return c.powerBudgetKw === powerBudgetKw ? c : { ...c, powerBudgetKw };
    });
  const setColoPosition = (id: string, pos: Partial<Pick<Colo, 'x' | 'y'>>) =>
    mutate((l) =>
      updateColo(l, id, (c) => {
        const nx = pos.x ?? c.x;
        const ny = pos.y ?? c.y;
        return nx === c.x && ny === c.y ? c : { ...c, x: nx, y: ny };
      }),
    );
  /** Turns the view 90° clockwise (+90) or counter-clockwise (-90); the plan data is unchanged. */
  const rotateView = (step: 90 | -90) => mutate((l) => ({ ...l, viewRotation: rotateBy(l.viewRotation, step) }));

  return useMemo(() => ({
    addRow, addAisle, addCrossAisle, addTray, addFloating, moveFloatingTray, addFacility, updateElement, updateElements, duplicate, removeElement, removeElements, reorder, setSequence, moveTray, moveFacility,
    assign, assignTiles, duplicateRacks, unassign, unassignAll, moveRacks, changeDesign, relabel, setServes, setRoom, setColoRoomById, setWhitespace, rename,
    addColo, duplicateColos, removeColos, moveColo, moveColos, renameColo, renameColoById, setColoPowerBudget, setColoPowerBudgetById, setColosPowerBudget, setColoPosition,
    setFacilityLinks, rotateView, addDoor: addDoorTo, moveDoor, setCrossCables, pickBomItem, setSiAdjustable, undo, redo,
  }), [lib, designs, layout, activeColoId, update, undo, redo]);
}

export type LayoutEditor = ReturnType<typeof useLayoutEditor>;
