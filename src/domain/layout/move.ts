import type { Library } from '../library/library';
import type { DcLayout, RackAssignment, Row } from './types';
import { rowOrder } from './floor-plan';
import { assignmentProblem, type DesignLookup } from './tiles';
import { displayRackLabel, isAutoRackLabelForRow, rackLabelProblem, rowNameProblem, uniqueRackLabel } from './assign';
import { pruneCrossCables } from './cross-cables';

/**
 * Applies `patch` to the selected rows; blank or duplicate row names are rejected, and when `patch.name` renames a row,
 * automatic rack labels in that row (`Row1-02`) follow the new row name (`R01-02`) without colliding with existing floor
 * rack labels while hand-edited rack labels stay unchanged.
 */
export function updateRows(layout: DcLayout, rowIds: readonly string[], patch: Partial<Row>): DcLayout {
  const idSet = new Set(rowIds);
  const targetRows = layout.rows.filter((r) => idSet.has(r.id));
  if (!targetRows.length) return layout;

  const canApplyName =
    patch.name !== undefined &&
    targetRows.length === 1 &&
    !rowNameProblem(layout, targetRows[0].id, patch.name);
  const { name: rawName, ...restPatch } = patch;
  const effectivePatch: Partial<Row> = canApplyName ? { ...restPatch, name: rawName!.trim() } : restPatch;
  if (Object.keys(effectivePatch).length === 0) return layout;

  const prevNames = new Map<string, string>();
  const rows = layout.rows.map((r) => {
    if (!idSet.has(r.id)) return r;
    prevNames.set(r.id, r.name);
    return { ...r, ...effectivePatch };
  });
  if (effectivePatch.name === undefined) {
    return { ...layout, rows };
  }
  const nextName = effectivePatch.name;
  const autoIds = new Set<string>();
  for (const a of layout.assignments) {
    const oldName = prevNames.get(a.rowId);
    if (oldName !== undefined && oldName !== nextName && isAutoRackLabelForRow(oldName, a.startTile, a.label)) {
      autoIds.add(a.id);
    }
  }
  if (!autoIds.size) {
    return { ...layout, rows };
  }
  const usedLabels = new Set<string>();
  for (const a of layout.assignments) {
    if (!autoIds.has(a.id) && a.label.trim()) usedLabels.add(a.label.trim());
  }
  const assignments = layout.assignments.map((a) => {
    if (!autoIds.has(a.id)) return a;
    const label = uniqueRackLabel(usedLabels, nextName, a.startTile);
    usedLabels.add(label);
    return { ...a, label };
  });
  return { ...layout, rows, assignments };
}

/** Relabels one rack assignment when `label` is non-empty and unique across the layout; rejects blank/duplicate labels. */
export function relabelAssignment(layout: DcLayout, id: string, label: string): DcLayout {
  if (rackLabelProblem(layout, id, label)) return layout;
  const next = label.trim();
  return {
    ...layout,
    assignments: layout.assignments.map((a) => (a.id === id ? { ...a, label: next } : a)),
  };
}

export interface MoveResult {
  layout: DcLayout;
  /** Why the move cannot be made (nothing moved), e.g. "Row1-03: Overlaps Row2-04". */
  error?: string;
}

/**
 * Moves racks together: `dRow` rows east/west in row order (across row blocks) and `dTile` tiles along the row
 * (+ = south). Either every rack lands inside a row without overlapping a rack that stays, or nothing moves.
 * A label still in the automatic form (Row1-03) follows the new row / tile (deduplicated against existing floor labels);
 * a hand-set label is kept.
 */
export function moveAssignments(
  lib: Library, designs: DesignLookup, layout: DcLayout, ids: string[], dRow: number, dTile: number,
): MoveResult {
  const rows = rowOrder(layout);
  const index = new Map(rows.map((r, i) => [r.id, i]));
  const moving = layout.assignments.filter((a) => ids.includes(a.id));
  if (!moving.length || (dRow === 0 && dTile === 0)) return { layout };
  let next: DcLayout = { ...layout, assignments: layout.assignments.filter((a) => !ids.includes(a.id)) };
  const usedLabels = new Set(next.assignments.map((a) => a.label.trim()).filter(Boolean));
  const moved: RackAssignment[] = [];
  for (const a of moving) {
    const from = rows[index.get(a.rowId) ?? -1];
    const to = from && rows[index.get(a.rowId)! + dRow];
    if (!from || !to) return { layout, error: `${displayRackLabel(a, from)}: no row there` };
    const start = a.startTile + dTile;
    const problem = assignmentProblem(lib, designs, next, to, start, a.designId);
    if (problem) return { layout, error: `${displayRackLabel(a, from)}: ${problem}` };
    const label = isAutoRackLabelForRow(from.name, a.startTile, a.label)
      ? uniqueRackLabel(usedLabels, to.name, start)
      : a.label;
    if (label.trim()) usedLabels.add(label.trim());
    const m = { ...a, rowId: to.id, startTile: start, label };
    moved.push(m);
    next = { ...next, assignments: [...next.assignments, m] };
  }
  // Keep the original list order.
  const byId = new Map(moved.map((m) => [m.id, m]));
  return { layout: { ...layout, assignments: layout.assignments.map((a) => byId.get(a.id) ?? a) } };
}

/** Puts another design on racks in place; a rack the new design does not fit (wider, overlaps) is skipped. */
export function changeDesigns(
  lib: Library, designs: DesignLookup, layout: DcLayout, ids: string[], designId: string,
): { layout: DcLayout; changed: number; skipped: string[] } {
  let next = layout;
  let changed = 0;
  const skipped: string[] = [];
  for (const id of ids) {
    const a = next.assignments.find((x) => x.id === id);
    const row = a && next.rows.find((r) => r.id === a.rowId);
    if (!a || !row || a.designId === designId) continue;
    const problem = assignmentProblem(lib, designs, next, row, a.startTile, designId, a.id);
    if (problem) { skipped.push(`${a.label}: ${problem}`); continue; }
    next = { ...next, assignments: next.assignments.map((x) => (x.id === id ? { ...x, designId, serves: undefined } : x)) };
    changed++;
  }
  if (changed) next = pruneCrossCables(designs, next, lib);
  return { layout: next, changed, skipped };
}
