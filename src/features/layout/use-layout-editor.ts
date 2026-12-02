import { useMemo, useRef } from 'react';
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

/** Commands on one DC layout (and its active colo), with referentially stable callbacks across layout edits. */
export function useLayoutEditor(lib: Library, designs: DesignLookup, layout: DcLayout | undefined, coloId?: string) {
  const update = useAppStore((s) => s.update);
  const undo = useAppStore((s) => s.undo);
  const redo = useAppStore((s) => s.redo);
  const renderedStoreLayout = useAppStore((s) =>
    layout ? s.project.layouts.find((x) => x.id === layout.id) : undefined,
  );
  const activeColoId = layout ? findColo(layout, coloId)?.id : undefined;

  const latestRef = useRef({
    lib,
    designs,
    layout,
    activeColoId,
    renderedStoreLayout,
  });
  latestRef.current = {
    lib,
    designs,
    layout,
    activeColoId,
    renderedStoreLayout,
  };

  return useMemo(() => {
    const currentLayout = (): DcLayout | undefined => {
      const { layout: propLayout, renderedStoreLayout: storeAtRender } = latestRef.current;
      if (!propLayout) return undefined;
      if (propLayout !== storeAtRender) return propLayout;
      return useAppStore.getState().project.layouts.find((x) => x.id === propLayout.id) ?? propLayout;
    };

    const mutate = (fn: (l: DcLayout) => DcLayout) => {
      const cur = currentLayout();
      if (cur) update('layouts', cur.id, fn);
    };

    const mutateActiveColo = (fn: (c: Colo) => Colo) =>
      mutate((l) => {
        const target = findColo(l, latestRef.current.activeColoId);
        return target ? updateColo(l, target.id, fn) : l;
      });

    /** Applies a pure "add" to the layout and returns the new element's id (selected afterwards). */
    const add = (fn: (l: DcLayout) => { layout: DcLayout; id?: string }): string | undefined => {
      const cur = currentLayout();
      if (!cur) return undefined;
      const r = fn(cur);
      mutate(() => r.layout);
      return r.id;
    };
    const addRow = (anchor: InsertAnchor = {}) => add((l) => addRowAfter(l, anchor.after, latestRef.current.activeColoId));
    const addAisle = (anchor: InsertAnchor = {}) => add((l) => addAisleAfter(l, anchor.after, false, latestRef.current.activeColoId));
    const addCrossAisle = (anchor: InsertAnchor = {}) => add((l) => addAisleAfter(l, anchor.after, true, latestRef.current.activeColoId));
    const addTray = (anchor: InsertAnchor = {}) => add((l) => addTrayOver(l, anchor.overId, latestRef.current.activeColoId));
    const addFloating = (anchor: InsertAnchor = {}) => add((l) => addFloatingTray(l, anchor.rows, anchor.y, latestRef.current.activeColoId));
    const addFacility = (kind: FacilityKind, anchor: InsertAnchor = {}) =>
      add((l) => addFacilityNear(l, kind, anchor.facilityId, latestRef.current.activeColoId));
    const addDoorTo = (anchor: InsertAnchor = {}) => add((l) => addDoor(l, anchor.doorId, latestRef.current.activeColoId));
    const moveDoor = (id: string, wall: Wall, offsetMm: number) =>
      mutate((l) => {
        const owner = coloOfElement(l, id) ?? findColo(l, latestRef.current.activeColoId);
        if (!owner) return l;
        return updateColo(l, owner.id, (c) => ({
          ...c,
          doors: c.doors.map((d) => (d.id === id ? clampDoor(c, { ...d, wall, offsetMm }) : d)),
        }));
      });

    function updateElement<T extends Element>(list: ListName, id: string, patch: Partial<T>) {
      updateElements<T>(list, [id], patch);
    }
    function updateElements<T extends Element>(list: ListName, ids: string[], patch: Partial<T>) {
      mutate((l) => {
        if (list === 'rows') {
          return updateRows(l, ids, patch as Partial<Row>);
        }
        const idSet = new Set(ids);
        let changed = false;
        const curLib = latestRef.current.lib;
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
                const norm = normalizeFacilityForKind(curLib, merged as Facility);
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
    const duplicate = (kind: DuplicableKind, ids: string[]): string[] => {
      const cur = currentLayout();
      if (!cur) return [];
      const r = duplicateElements(cur, kind, ids);
      mutate(() => r.layout);
      return r.ids;
    };
    const removeElement = (list: ListName, id: string) => removeElements(list, [id]);
    const removeElements = (list: ListName, ids: string[]) =>
      mutate((l) => removeLayoutElements(l, list, ids));
    const setFacilityLinks = (id: string, patch: Pick<Facility, 'rowIds'> | Pick<Facility, 'aisleIds'>) =>
      mutate((l) => {
        const owner = coloOfElement(l, id) ?? findColo(l, latestRef.current.activeColoId);
        if (!owner) return l;
        return updateColo(l, owner.id, (c) => ({
          ...c,
          facilities: c.facilities.map((f) => (f.id === id ? { ...f, ...patch } : f)),
        }));
      });

    const reorder = (id: string, centerX: number, centerY?: number) =>
      mutate((l) => {
        const owner = coloOfElement(l, id) ?? findColo(l, latestRef.current.activeColoId);
        if (!owner) return l;
        return updateColo(l, owner.id, (c) => ({ ...c, sequence: reorderTo(c, id, centerX, centerY) }));
      });
    const setSequence = (sequence: string[]) => mutateActiveColo((c) => ({ ...c, sequence }));
    const moveFloatingTray = (id: string, y: number) =>
      mutate((l) => {
        const owner = coloOfElement(l, id) ?? findColo(l, latestRef.current.activeColoId);
        if (!owner) return l;
        return updateColo(l, owner.id, (c) => ({
          ...c,
          trays: c.trays.map((t) => (t.id === id ? { ...t, y: clampFloatingTrayY(c, y, t.widthMm) } : t)),
        }));
      });
    const moveTray = (id: string, overId: string) =>
      mutate((l) => {
        const owner = coloOfElement(l, id) ?? findColo(l, latestRef.current.activeColoId);
        if (!owner) return l;
        return updateColo(l, owner.id, (c) => ({
          ...c,
          trays: c.trays.map((t) => (t.id === id ? { ...t, overId, offsetMm: t.overId === overId ? t.offsetMm : undefined } : t)),
        }));
      });
    const moveFacility = (id: string, x: number, y: number) =>
      mutate((l) => {
        const owner = coloOfElement(l, id) ?? findColo(l, latestRef.current.activeColoId);
        if (!owner) return l;
        return updateColo(l, owner.id, (c) => ({
          ...c,
          facilities: c.facilities.map((f) =>
            f.id === id ? { ...f, ...clampToRoom(c, snap(x), snap(y), f.widthMm, f.depthMm) } : f,
          ),
        }));
      });

    const assign = (rowId: string, startTile: number, designId: string): string | undefined => {
      const cur = currentLayout();
      const { lib: curLib, designs: curDesigns } = latestRef.current;
      const owner = cur && coloOfRow(cur, rowId);
      const row = owner?.rows.find((r) => r.id === rowId);
      if (!cur || !owner || !row) return 'Unknown row';
      const problem = assignmentProblem(curLib, curDesigns, cur, row, startTile, designId);
      if (problem) return problem;
      mutate((l) => {
        const id = uniqueId('r', l.assignments.map((a) => a.id));
        const liveColo = coloOfRow(l, rowId) ?? owner;
        const liveRow = liveColo.rows.find((r) => r.id === rowId) ?? row;
        const usedLabels = new Set(l.assignments.map((a) => a.label.trim()).filter(Boolean));
        const label = uniqueRackLabel(usedLabels, liveRow.name, startTile, liveColo.name);
        return { ...l, assignments: [...l.assignments, { id, rowId, startTile, designId, label }] };
      });
      return undefined;
    };
    const assignTiles = (tiles: TileRef[], designId: string): AssignResult => {
      const cur = currentLayout();
      if (!cur) return { layout: cur as never, ids: [], skipped: [] };
      const { lib: curLib, designs: curDesigns } = latestRef.current;
      const r = assignTilesTo(curLib, curDesigns, cur, tiles, designId);
      if (r.ids.length) mutate(() => r.layout);
      return r;
    };
    const duplicateRacks = (ids: string[]): AssignResult => {
      const cur = currentLayout();
      if (!cur) return { layout: cur as never, ids: [], skipped: [] };
      const { lib: curLib, designs: curDesigns } = latestRef.current;
      const r = duplicateRacksIn(curLib, curDesigns, cur, ids);
      if (r.ids.length) mutate(() => r.layout);
      return r;
    };
    const unassign = (id: string) => unassignAll([id]);
    const unassignAll = (ids: string[]) => mutate((l) => removeAssignments(l, ids));
    const moveRacks = (ids: string[], dRow: number, dTile: number): string | undefined => {
      const cur = currentLayout();
      if (!cur) return 'No layout';
      const { lib: curLib, designs: curDesigns } = latestRef.current;
      const r = moveAssignments(curLib, curDesigns, cur, ids, dRow, dTile);
      if (!r.error) mutate(() => r.layout);
      return r.error;
    };
    const changeDesign = (ids: string[], designId: string) => {
      const cur = currentLayout();
      if (!cur) return { changed: 0, skipped: [] as string[] };
      const { lib: curLib, designs: curDesigns } = latestRef.current;
      const r = changeDesigns(curLib, curDesigns, cur, ids, designId);
      if (r.changed) mutate(() => r.layout);
      return r;
    };
    const setServes = (id: string, serves: string[] | undefined) =>
      mutate((l) => ({ ...l, assignments: l.assignments.map((a) => (a.id === id ? { ...a, serves } : a)) }));
    const relabel = (id: string, label: string) =>
      mutate((l) => relabelAssignment(l, id, label));

    const pickBomItem = (key: string, itemId: string | undefined) => mutate((l) => {
      const bomItems = { ...(l.bomItems ?? {}) };
      if (itemId) bomItems[key] = itemId; else delete bomItems[key];
      return { ...l, bomItems };
    });
    const setSiAdjustable = (siKey: string, on: boolean) => mutate((l) => {
      const { [siKey]: _old, ...rest } = l.bomSiAdjustable ?? {};
      const next = on ? { ...rest, [siKey]: true } : rest;
      return { ...l, bomSiAdjustable: Object.keys(next).length ? next : undefined };
    });
    const setCrossCables = (crossCables: DcLayout['crossCables']) => mutate((l) => ({ ...l, crossCables }));
    const setRoom = (room: Colo['room']) => mutateActiveColo((c) => resizeColoRoom(c, room));
    const setColoRoomById = (id: string, room: Colo['room']) =>
      mutate((l) => updateColo(l, id, (c) => resizeColoRoom(c, room)));
    const setWhitespace = (whitespace: Rect) => mutateActiveColo((c) => ({ ...c, whitespace }));
    const rename = (name: string) => mutate((l) => (l.name === name ? l : { ...l, name }));
    const addColo = () => add((l) => addColoTo(l));
    const duplicateColos = (ids: readonly string[]): string[] => {
      const cur = currentLayout();
      if (!cur) return [];
      const r = duplicateColosIn(cur, ids);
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
        const target = findColo(l, latestRef.current.activeColoId);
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
    const rotateView = (step: 90 | -90) => mutate((l) => ({ ...l, viewRotation: rotateBy(l.viewRotation, step) }));

    return {
      addRow, addAisle, addCrossAisle, addTray, addFloating, moveFloatingTray, addFacility, updateElement, updateElements, duplicate, removeElement, removeElements, reorder, setSequence, moveTray, moveFacility,
      assign, assignTiles, duplicateRacks, unassign, unassignAll, moveRacks, changeDesign, relabel, setServes, setRoom, setColoRoomById, setWhitespace, rename,
      addColo, duplicateColos, removeColos, moveColo, moveColos, renameColo, renameColoById, setColoPowerBudget, setColoPowerBudgetById, setColosPowerBudget, setColoPosition,
      setFacilityLinks, rotateView, addDoor: addDoorTo, moveDoor, setCrossCables, pickBomItem, setSiAdjustable, undo, redo,
    };
  }, [update, undo, redo]);
}

export type LayoutEditor = ReturnType<typeof useLayoutEditor>;
