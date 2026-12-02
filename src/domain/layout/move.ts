import type { Library } from '../library/library';
import { coloNameProblem, moveColo, moveColos } from './colos';
import { buildRowMaps, coloOfRow, findColo, type Colo, type DcLayout, type RackAssignment, type Row } from './types';

export { coloNameProblem, moveColo, moveColos };
import { rowOrder } from './floor-plan';
import { assignmentProblem, type DesignLookup } from './tiles';
import {
  autoRackLabelKind,
  displayRackLabel,
  hasTrimmedRackLabel,
  rackLabel,
  rackLabelProblem,
  rowNameProblem,
  uniqueRackLabel,
  type AutoRackLabelKind,
} from './assign';
import { pruneCrossCables } from './cross-cables';

/**
 * Applies `patch` to the selected rows; blank or duplicate row names (within the row's colo) are rejected, and when
 * `patch.name` renames a row, automatic rack labels in that row follow the new row name without colliding with existing
 * floor rack labels while hand-edited rack labels stay unchanged.
 */
export function updateRows(layout: DcLayout, rowIds: readonly string[], patch: Partial<Row>): DcLayout {
  const idSet = new Set(rowIds);
  const { rowById, coloByRowId } = buildRowMaps(layout);
  const targetRows = [...idSet].map((id) => rowById.get(id)).filter((r): r is Row => Boolean(r));
  if (!targetRows.length) return layout;

  const singleRow = targetRows.length === 1 ? targetRows[0] : undefined;
  const singleColo = singleRow ? coloByRowId.get(singleRow.id) : undefined;
  const canApplyName =
    patch.name !== undefined &&
    singleRow !== undefined &&
    singleColo !== undefined &&
    !rowNameProblem(singleColo, singleRow.id, patch.name);
  const { name: rawName, ...restPatch } = patch;
  const effectivePatch: Partial<Row> = canApplyName ? { ...restPatch, name: rawName!.trim() } : restPatch;
  if (Object.keys(effectivePatch).length === 0) return layout;

  let rowsChanged = false;
  const prevNames = new Map<string, string>();
  const colos: Colo[] = layout.colos.map((c) => {
    if (!c.rows.some((r) => idSet.has(r.id))) return c;
    let coloChanged = false;
    const rows = c.rows.map((r) => {
      if (!idSet.has(r.id)) return r;
      const next: Row = { ...r, ...effectivePatch };
      if (
        next.name === r.name &&
        next.tileCount === r.tileCount &&
        next.tileWidthMm === r.tileWidthMm &&
        next.tileDepthMm === r.tileDepthMm &&
        next.powerBudgetKw === r.powerBudgetKw &&
        next.frontFacing === r.frontFacing
      ) {
        return r;
      }
      prevNames.set(r.id, r.name);
      coloChanged = true;
      rowsChanged = true;
      return next;
    });
    return coloChanged ? { ...c, rows } : c;
  });
  if (!rowsChanged) return layout;
  if (effectivePatch.name === undefined) {
    return { ...layout, colos };
  }
  const nextName = effectivePatch.name;
  const autoKindById = new Map<string, AutoRackLabelKind>();
  for (const a of layout.assignments) {
    const oldName = prevNames.get(a.rowId);
    if (oldName === undefined || oldName === nextName) continue;
    const colo = coloByRowId.get(a.rowId);
    const kind = autoRackLabelKind(oldName, a.startTile, a.label, colo?.name);
    if (kind) autoKindById.set(a.id, kind);
  }
  if (!autoKindById.size) {
    return { ...layout, colos };
  }
  const usedLabels = new Set<string>();
  for (const a of layout.assignments) {
    if (!autoKindById.has(a.id) && a.label.trim()) usedLabels.add(a.label.trim());
  }
  const assignments = layout.assignments.map((a) => {
    const kind = autoKindById.get(a.id);
    if (!kind) return a;
    const colo = coloByRowId.get(a.rowId);
    const label = uniqueRackLabel(usedLabels, nextName, a.startTile, kind === 'colo' ? colo?.name : undefined);
    usedLabels.add(label);
    return { ...a, label };
  });
  return { ...layout, colos, assignments };
}

/**
 * Renames a colo when `name` is non-empty and unique among `layout.colos`, updating colo-prefixed automatic rack labels
 * in that colo while leaving migrated unprefixed and custom rack labels untouched.
 */
export function renameColo(layout: DcLayout, coloId: string, name: string): DcLayout {
  const nextName = name.trim();
  if (!nextName) return layout;
  const target = findColo(layout, coloId);
  if (!target || target.name === nextName) return layout;
  if (layout.colos.some((c) => c.id !== target.id && c.name.trim() === nextName)) return layout;

  const oldName = target.name;
  const rowById = new Map(target.rows.map((r) => [r.id, r]));
  const colos = layout.colos.map((c) => (c.id === target.id ? { ...c, name: nextName } : c));
  const autoIds = new Set<string>();
  for (const a of layout.assignments) {
    const row = rowById.get(a.rowId);
    if (!row) continue;
    if (autoRackLabelKind(row.name, a.startTile, a.label, oldName) === 'colo') {
      autoIds.add(a.id);
    }
  }
  if (!autoIds.size) return { ...layout, colos };

  const usedLabels = new Set<string>();
  for (const a of layout.assignments) {
    if (!autoIds.has(a.id) && a.label.trim()) usedLabels.add(a.label.trim());
  }
  const assignments = layout.assignments.map((a) => {
    if (!autoIds.has(a.id)) return a;
    const row = rowById.get(a.rowId)!;
    const label = uniqueRackLabel(usedLabels, row.name, a.startTile, nextName);
    usedLabels.add(label);
    return { ...a, label };
  });
  return { ...layout, colos, assignments };
}

/** Relabels one rack assignment when `label` is non-empty and unique across the layout; rejects blank/duplicate labels. */
export function relabelAssignment(layout: DcLayout, id: string, label: string): DcLayout {
  if (rackLabelProblem(layout, id, label)) return layout;
  const next = label.trim();
  const target = layout.assignments.find((a) => a.id === id);
  if (!target || target.label === next) return layout;
  return {
    ...layout,
    assignments: layout.assignments.map((a) => (a.id === id ? { ...a, label: next } : a)),
  };
}

export interface MoveResult {
  layout: DcLayout;
  /** Why the move cannot be made (nothing moved), e.g. "C01-Row1-03: Overlaps C01-Row2-04". */
  error?: string;
}

/**
 * Moves racks together within their colo: `dRow` rows east/west in row order (across row blocks) and `dTile` tiles along
 * the row (+ = south). Either every rack lands inside a row without overlapping a rack that stays, or nothing moves.
 * A label still in the automatic form follows the new row / tile (deduplicated against existing floor labels);
 * a hand-set label is kept.
 */
export function moveAssignments(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
  ids: string[],
  dRow: number,
  dTile: number,
): MoveResult {
  const movingSet = new Set(ids);
  const moving = layout.assignments.filter((a) => movingSet.has(a.id));
  if (!moving.length || (dRow === 0 && dTile === 0)) return { layout };
  const colo = coloOfRow(layout, moving[0].rowId);
  if (!colo) return { layout, error: `${moving[0].label}: no row there` };
  const rows = rowOrder(colo);
  const index = new Map(rows.map((r, i) => [r.id, i]));
  const targetRows = new Set<string>();
  const resolved = new Array<{ a: RackAssignment; from: Row; to: Row }>(moving.length);
  for (let i = 0; i < moving.length; i++) {
    const a = moving[i]!;
    const fromIdx = index.get(a.rowId) ?? -1;
    const from = rows[fromIdx];
    const to = from && rows[fromIdx + dRow];
    if (!from || !to) return { layout, error: `${displayRackLabel(a, from, colo)}: no row there` };
    targetRows.add(to.id);
    resolved[i] = { a, from, to };
  }
  const byRow = new Map<string, RackAssignment[]>();
  for (const a of layout.assignments) {
    if (movingSet.has(a.id) || !targetRows.has(a.rowId)) continue;
    let list = byRow.get(a.rowId);
    if (!list) {
      list = [];
      byRow.set(a.rowId, list);
    }
    list.push(a);
  }
  let usedLabels: Set<string> | undefined;
  const batchLabels = new Set<string>();
  const resolveAutoLabel = (toName: string, start: number, coloName: string | undefined): string => {
    const candidate = coloName !== undefined ? rackLabel(coloName, toName, start) : rackLabel(toName, start);
    if (!usedLabels) {
      if (!batchLabels.has(candidate) && !hasTrimmedRackLabel(layout.assignments, candidate, movingSet)) {
        batchLabels.add(candidate);
        return candidate;
      }
      usedLabels = new Set<string>(batchLabels);
      for (const other of layout.assignments) {
        if (movingSet.has(other.id)) continue;
        const trimmed = other.label.trim();
        if (trimmed) usedLabels.add(trimmed);
      }
    }
    const label = uniqueRackLabel(usedLabels, toName, start, coloName);
    usedLabels.add(label);
    return label;
  };
  const moved: RackAssignment[] = [];
  for (let i = 0; i < resolved.length; i++) {
    const { a, from, to } = resolved[i]!;
    let toList = byRow.get(to.id);
    if (!toList) {
      toList = [];
      byRow.set(to.id, toList);
    }
    const start = a.startTile + dTile;
    const problem = assignmentProblem(lib, designs, layout, to, start, a.designId, undefined, toList);
    if (problem) return { layout, error: `${displayRackLabel(a, from, colo)}: ${problem}` };
    const autoKind = autoRackLabelKind(from.name, a.startTile, a.label, colo.name);
    let label: string;
    if (autoKind) {
      label = resolveAutoLabel(to.name, start, autoKind === 'colo' ? colo.name : undefined);
    } else {
      label = a.label;
      const trimmed = label.trim();
      if (trimmed) {
        if (usedLabels) usedLabels.add(trimmed);
        else batchLabels.add(trimmed);
      }
    }
    const m = { ...a, rowId: to.id, startTile: start, label };
    moved.push(m);
    toList.push(m);
  }
  // Keep the original list order.
  const byId = new Map(moved.map((m) => [m.id, m]));
  return { layout: { ...layout, assignments: layout.assignments.map((a) => byId.get(a.id) ?? a) } };
}

/** Puts another design on racks in place; a rack the new design does not fit (wider, overlaps) is skipped. */
export function changeDesigns(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
  ids: string[],
  designId: string,
): { layout: DcLayout; changed: number; skipped: string[] } {
  const { rowById } = buildRowMaps(layout);
  const byId = new Map<string, RackAssignment>();
  const byRow = new Map<string, RackAssignment[]>();
  for (const a of layout.assignments) {
    byId.set(a.id, a);
    let list = byRow.get(a.rowId);
    if (!list) {
      list = [];
      byRow.set(a.rowId, list);
    }
    list.push(a);
  }
  let changed = 0;
  const skipped: string[] = [];
  for (const id of ids) {
    const a = byId.get(id);
    const row = a && rowById.get(a.rowId);
    if (!a || !row || a.designId === designId) continue;
    const rowList = byRow.get(row.id) ?? [];
    const problem = assignmentProblem(lib, designs, layout, row, a.startTile, designId, a.id, rowList);
    if (problem) { skipped.push(`${a.label}: ${problem}`); continue; }
    const updated: RackAssignment = { ...a, designId, serves: undefined };
    byId.set(id, updated);
    const idx = rowList.findIndex((x) => x.id === id);
    if (idx >= 0) rowList[idx] = updated;
    changed++;
  }
  let next = changed
    ? { ...layout, assignments: layout.assignments.map((a) => byId.get(a.id) ?? a) }
    : layout;
  if (changed) next = pruneCrossCables(designs, next, lib);
  return { layout: next, changed, skipped };
}
