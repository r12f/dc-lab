import type { Library } from '../library/library';
import { uniqueId } from '../ids';
import type { DcLayout, RackAssignment, Row } from './types';
import { assignmentAt, assignmentProblem, spanOf, startInTile, type DesignLookup } from './tiles';

/** A tile on the floor: row and 0-based tile index. */
export interface TileRef {
  rowId: string;
  tile: number;
}

export interface AssignResult {
  layout: DcLayout;
  /** Ids of the new assignments, in tile order. */
  ids: string[];
  /** Per tile that got no rack: why ("Row 1 tile 3: Overlaps Row1-02"). */
  skipped: string[];
}

/** Label of a rack starting at `startTile` of a row: row name without spaces + 2-digit tile number ("Row1-03"). */
export function rackLabel(rowName: string, startTile: number): string {
  const prefix = rowName.replace(/\s+/g, '') || 'Row';
  return `${prefix}-${String(Math.floor(startTile) + 1).padStart(2, '0')}`;
}

/** Next free sequential label ("Compute-A" -> "Compute-A 2", "Row1-01" -> "Row1-01 2"). */
export function nextSequentialLabel(used: ReadonlySet<string>, base: string): string {
  const numbered = base.match(/^(.*\S)\s+(\d+)$/);
  const stem = numbered ? numbered[1] : base;
  let n = numbered ? Number(numbered[2]) + 1 : 2;
  while (used.has(`${stem} ${n}`)) n++;
  return `${stem} ${n}`;
}

/** Collision-free automatic rack label at `(rowName, startTile)` against `used` floor labels. */
export function uniqueRackLabel(used: ReadonlySet<string>, rowName: string, startTile: number): string {
  const candidate = rackLabel(rowName, startTile);
  return used.has(candidate) ? nextSequentialLabel(used, candidate) : candidate;
}

/** Whether `label` is still in automatic form (`Row1-01` or deduplicated `Row1-01 2`) for `(rowName, startTile)`. */
export function isAutoRackLabelForRow(rowName: string, startTile: number, label: string): boolean {
  const base = rackLabel(rowName, startTile);
  if (label === base) return true;
  if (!label.startsWith(`${base} `)) return false;
  return /^\d+$/.test(label.slice(base.length + 1));
}

/** Non-empty display name for a row, falling back when a legacy/imported row has a blank name. */
export function displayRowName(row: Pick<Row, 'name'> | undefined, fallback = '(unnamed row)'): string {
  const trimmed = row?.name.trim() ?? '';
  return trimmed || fallback;
}

/** Non-empty display label for an assigned rack, falling back to its tile-based automatic label when blank. */
export function displayRackLabel(a: Pick<RackAssignment, 'label' | 'startTile'>, row?: Pick<Row, 'name'>): string {
  const trimmed = a.label.trim();
  return trimmed || rackLabel(row?.name ?? '', a.startTile);
}

/** Validation message when a proposed row name is empty or collides with another row in `layout`. */
export function rowNameProblem(layout: Pick<DcLayout, 'rows'>, rowId: string, candidateName: string): string | undefined {
  const next = candidateName.trim();
  if (!next) return 'Row name cannot be empty';
  if (layout.rows.some((r) => r.id !== rowId && r.name.trim() === next)) {
    return `Row name "${next}" is already used`;
  }
  return undefined;
}

/** Validation message when a proposed rack label is empty or collides with another rack in `layout`. */
export function rackLabelProblem(
  layout: Pick<DcLayout, 'assignments'>,
  assignmentId: string,
  candidateLabel: string,
): string | undefined {
  const next = candidateLabel.trim();
  if (!next) return 'Rack label cannot be empty';
  if (layout.assignments.some((a) => a.id !== assignmentId && a.label.trim() === next)) {
    return `Rack label "${next}" is already used`;
  }
  return undefined;
}

/** Sets of trimmed row names and rack labels that appear more than once in `layout` (`O(R + A)`). */
export function duplicateLayoutNames(layout: { rows?: readonly Row[]; assignments?: readonly RackAssignment[] }): {
  duplicateRowNames: Set<string>;
  duplicateRackLabels: Set<string>;
} {
  const seenRows = new Set<string>();
  const duplicateRowNames = new Set<string>();
  for (const r of layout.rows ?? []) {
    const t = r.name.trim();
    if (!t) continue;
    if (seenRows.has(t)) duplicateRowNames.add(t);
    else seenRows.add(t);
  }
  const seenRacks = new Set<string>();
  const duplicateRackLabels = new Set<string>();
  for (const a of layout.assignments ?? []) {
    const t = a.label.trim();
    if (!t) continue;
    if (seenRacks.has(t)) duplicateRackLabels.add(t);
    else seenRacks.add(t);
  }
  return { duplicateRowNames, duplicateRackLabels };
}

/**
 * Assigns one design to several tiles, each in row order then tile order: every rack starts where its tile is free
 * (after a fractional rack ending inside it). A tile already covered — by an existing rack or one just placed
 * (a 2-tile rack covers the next selected tile) — or where the design does not fit is skipped with the reason.
 */
export function assignTiles(lib: Library, designs: DesignLookup, layout: DcLayout, tiles: TileRef[], designId: string): AssignResult {
  const order = (r: string) => layout.rows.findIndex((x) => x.id === r);
  const sorted = [...tiles].sort((a, b) => order(a.rowId) - order(b.rowId) || a.tile - b.tile);
  let l = layout;
  const usedLabels = new Set(l.assignments.map((a) => a.label.trim()).filter(Boolean));
  const ids: string[] = [];
  const skipped: string[] = [];
  for (const t of sorted) {
    const row = l.rows.find((r) => r.id === t.rowId);
    if (!row) continue;
    const where = `${displayRowName(row)} tile ${t.tile + 1}`;
    const taken = assignmentAt(lib, designs, l, row.id, t.tile);
    if (taken) { skipped.push(`${where}: taken by ${displayRackLabel(taken, row)}`); continue; }
    const start = startInTile(lib, designs, l, row.id, t.tile);
    const problem = assignmentProblem(lib, designs, l, row, start, designId);
    if (problem) { skipped.push(`${where}: ${problem}`); continue; }
    const id = uniqueId('r', l.assignments.map((a) => a.id));
    const label = uniqueRackLabel(usedLabels, row.name, start);
    usedLabels.add(label);
    l = { ...l, assignments: [...l.assignments, { id, rowId: row.id, startTile: start, designId, label }] };
    ids.push(id);
  }
  return { layout: l, ids, skipped };
}

/**
 * Copies racks (design, serves list dropped): each copy goes to the first free start in its own row after the
 * original — right after it, after a later rack's end, or on a later tile edge. Racks with no room are skipped.
 */
export function duplicateRacks(lib: Library, designs: DesignLookup, layout: DcLayout, ids: string[]): AssignResult {
  const order = (r: string) => layout.rows.findIndex((x) => x.id === r);
  const src = layout.assignments.filter((a) => ids.includes(a.id))
    .sort((a, b) => order(a.rowId) - order(b.rowId) || a.startTile - b.startTile);
  let l = layout;
  const usedLabels = new Set(l.assignments.map((a) => a.label.trim()).filter(Boolean));
  const out: string[] = [];
  const skipped: string[] = [];
  for (const a of src) {
    const row = l.rows.find((r) => r.id === a.rowId);
    if (!row) continue;
    const from = spanOf(lib, designs, a).end;
    const starts = new Set<number>([from]);
    for (const o of l.assignments) if (o.rowId === row.id) { const e = spanOf(lib, designs, o).end; if (e >= from) starts.add(e); }
    for (let t = Math.ceil(from); t < row.tileCount; t++) starts.add(t);
    const start = [...starts].sort((x, y) => x - y).find((s) => !assignmentProblem(lib, designs, l, row, s, a.designId));
    if (start === undefined) { skipped.push(`${displayRackLabel(a, row)}: no free tiles after it in ${displayRowName(row)}`); continue; }
    const id = uniqueId('r', l.assignments.map((x) => x.id));
    const label = uniqueRackLabel(usedLabels, row.name, start);
    usedLabels.add(label);
    l = { ...l, assignments: [...l.assignments, { id, rowId: row.id, startTile: start, designId: a.designId, label }] };
    out.push(id);
  }
  return { layout: l, ids: out, skipped };
}
