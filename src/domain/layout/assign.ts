import type { Library } from '../library/library';
import { buildRowMaps, coloOfRow, type Colo, type DcLayout, type RackAssignment, type Row } from './types';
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
  /** Per tile that got no rack: why ("Row 1 tile 3: Overlaps C01-Row1-02"). */
  skipped: string[];
}

/**
 * Label of a rack starting at `startTile` of a row:
 * - with `coloName` (`rackLabel('C01', 'R001', 16)`): `"C01-R001-17"`;
 * - legacy / unprefixed (`rackLabel('R001', 16)`): `"R001-17"`.
 */
export function rackLabel(coloName: string, rowName: string, startTile: number): string;
export function rackLabel(rowName: string, startTile: number): string;
export function rackLabel(
  coloOrRowName: string,
  rowNameOrTile: string | number,
  maybeStartTile?: number,
): string {
  const coloPart = typeof rowNameOrTile === 'string' ? coloOrRowName.replace(/\s+/g, '') : '';
  const rawRow = typeof rowNameOrTile === 'string' ? rowNameOrTile : coloOrRowName;
  const startTile = typeof rowNameOrTile === 'string' ? (maybeStartTile ?? 0) : rowNameOrTile;
  const rowPart = rawRow.replace(/\s+/g, '') || 'Row';
  const tilePart = String(Math.floor(startTile) + 1).padStart(2, '0');
  return coloPart ? `${coloPart}-${rowPart}-${tilePart}` : `${rowPart}-${tilePart}`;
}

/** Next free sequential label ("Compute-A" -> "Compute-A 2", "C01-Row1-01" -> "C01-Row1-01 2"). */
export function nextSequentialLabel(used: ReadonlySet<string>, base: string): string {
  const numbered = base.match(/^(.*\S)\s+(\d+)$/);
  const stem = numbered ? numbered[1] : base;
  let n = numbered ? Number(numbered[2]) + 1 : 2;
  while (used.has(`${stem} ${n}`)) n++;
  return `${stem} ${n}`;
}

/**
 * Stateful sequential-label allocator over a growing `used` set, tracking the smallest unchecked suffix per `stem`
 * (`2 .. minFree - 1` all present in `used`) so bulk duplication stays amortized `O(1)` while returning the exact
 * same labels as `nextSequentialLabel(used, base)` + `used.add(label)`.
 */
export function sequentialLabelAllocator(used: Set<string>): (base: string) => string {
  const minFreeByStem = new Map<string, number>();
  return (base: string): string => {
    const numbered = base.match(/^(.*\S)\s+(\d+)$/);
    const stem = numbered ? numbered[1]! : base;
    const start = numbered ? Number(numbered[2]) + 1 : 2;
    const minFree = minFreeByStem.get(stem) ?? 2;
    let n = start > minFree ? start : minFree;
    while (used.has(`${stem} ${n}`)) n++;
    const label = `${stem} ${n}`;
    used.add(label);
    if (start <= minFree) minFreeByStem.set(stem, n + 1);
    return label;
  };
}

/** Collision-free automatic rack label at `(rowName, startTile)` (optionally prefixed with `coloName`) against `used` floor labels. */
export function uniqueRackLabel(
  used: ReadonlySet<string>,
  rowName: string,
  startTile: number,
  coloName?: string,
): string {
  const candidate = coloName !== undefined ? rackLabel(coloName, rowName, startTile) : rackLabel(rowName, startTile);
  return used.has(candidate) ? nextSequentialLabel(used, candidate) : candidate;
}

function matchesAutoBase(base: string, label: string): boolean {
  if (label === base) return true;
  if (!label.startsWith(`${base} `)) return false;
  return /^\d+$/.test(label.slice(base.length + 1));
}

export type AutoRackLabelKind = 'colo' | 'legacy';

/** Identifies whether `label` is a colo-prefixed (`C01-Row1-01`) or migrated legacy (`Row1-01`) automatic label. */
export function autoRackLabelKind(
  rowName: string,
  startTile: number,
  label: string,
  coloName?: string,
): AutoRackLabelKind | undefined {
  if (coloName && coloName.replace(/\s+/g, '') && matchesAutoBase(rackLabel(coloName, rowName, startTile), label)) {
    return 'colo';
  }
  if (matchesAutoBase(rackLabel(rowName, startTile), label)) return 'legacy';
  return undefined;
}

/** Whether `label` is still in automatic form (`C01-Row1-01`, `Row1-01`, or deduplicated `... 2`) for `(rowName, startTile)`. */
export function isAutoRackLabelForRow(
  rowName: string,
  startTile: number,
  label: string,
  coloName?: string,
): boolean {
  return autoRackLabelKind(rowName, startTile, label, coloName) !== undefined;
}

/** Non-empty display name for a row, falling back when a legacy/imported row has a blank name. */
export function displayRowName(row: Pick<Row, 'name'> | undefined, fallback = '(unnamed row)'): string {
  const trimmed = row?.name.trim() ?? '';
  return trimmed || fallback;
}

/** Non-empty display label for an assigned rack, falling back to its tile-based automatic label when blank. */
export function displayRackLabel(
  a: Pick<RackAssignment, 'label' | 'startTile'>,
  row?: Pick<Row, 'name'>,
  colo?: Pick<Colo, 'name'>,
): string {
  const trimmed = a.label.trim();
  if (trimmed) return trimmed;
  return colo ? rackLabel(colo.name, row?.name ?? '', a.startTile) : rackLabel(row?.name ?? '', a.startTile);
}

/** Validation message when a proposed row name is empty or collides with another row in the same colo. */
export function rowNameProblem(
  src: Pick<Colo, 'rows'> | Pick<DcLayout, 'colos'>,
  rowId: string,
  candidateName: string,
): string | undefined {
  const next = candidateName.trim();
  if (!next) return 'Row name cannot be empty';
  const rows = 'rows' in src ? src.rows : (coloOfRow(src, rowId)?.rows ?? []);
  if (rows.some((r) => r.id !== rowId && r.name.trim() === next)) {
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

/** Trimmed row names that appear more than once within `colo` (`O(R)`). */
export function duplicateColoRowNames(colo: { rows?: readonly Row[] }): Set<string> {
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const r of colo.rows ?? []) {
    const t = r.name.trim();
    if (!t) continue;
    if (seen.has(t)) dup.add(t);
    else seen.add(t);
  }
  return dup;
}

/**
 * Duplicate row IDs / names (checked within each colo) and duplicate rack labels (checked across the DC) (`O(R + A)`).
 */
export function duplicateLayoutNames(
  layout: { colos?: readonly Pick<Colo, 'rows'>[]; rows?: readonly Row[]; assignments?: readonly RackAssignment[] },
): {
  duplicateRowIds: Set<string>;
  duplicateRowNames: Set<string>;
  duplicateRackLabels: Set<string>;
} {
  const duplicateRowIds = new Set<string>();
  const duplicateRowNames = new Set<string>();
  const rowGroups: readonly (readonly Row[])[] = layout.colos
    ? layout.colos.map((c) => c.rows)
    : layout.rows
      ? [layout.rows]
      : [];
  for (const rows of rowGroups) {
    const firstIdByName = new Map<string, string>();
    for (const r of rows) {
      const t = r.name.trim();
      if (!t) continue;
      const first = firstIdByName.get(t);
      if (first !== undefined) {
        duplicateRowNames.add(t);
        duplicateRowIds.add(first);
        duplicateRowIds.add(r.id);
      } else {
        firstIdByName.set(t, r.id);
      }
    }
  }
  const seenRacks = new Set<string>();
  const duplicateRackLabels = new Set<string>();
  for (const a of layout.assignments ?? []) {
    const t = a.label.trim();
    if (!t) continue;
    if (seenRacks.has(t)) duplicateRackLabels.add(t);
    else seenRacks.add(t);
  }
  return { duplicateRowIds, duplicateRowNames, duplicateRackLabels };
}

function parseRackIdSlot(id: string, maxSlot: number): number {
  if (id === 'r') return 1;
  const len = id.length;
  if (len < 3 || id.charCodeAt(0) !== 114 || id.charCodeAt(1) !== 45) return 0;
  const first = id.charCodeAt(2);
  if (first < 49 || first > 57) return 0;
  let n = first - 48;
  for (let i = 3; i < len; i++) {
    const c = id.charCodeAt(i);
    if (c < 48 || c > 57) return 0;
    n = n * 10 + (c - 48);
    if (n > maxSlot) return 0;
  }
  return n >= 2 ? n : 0;
}

/**
 * Zero-allocation pigeonhole allocator for `'r'`, `'r-2'`, `'r-3'`, ... over `assignments`,
 * returning the exact same ID sequence as `uniqueIdAllocator` without constructing candidate strings.
 */
function createRackIdAllocator(assignments: readonly RackAssignment[], maxNewCount: number): () => string {
  const maxSlot = assignments.length + Math.max(1, maxNewCount) + 1;
  const present = new Uint8Array(maxSlot + 1);
  for (let i = 0; i < assignments.length; i++) {
    const slot = parseRackIdSlot(assignments[i]!.id, maxSlot);
    if (slot > 0) present[slot] = 1;
  }
  let cursor = 1;
  return (): string => {
    while (cursor <= maxSlot && present[cursor] === 1) cursor++;
    present[cursor] = 1;
    const slot = cursor++;
    return slot === 1 ? 'r' : `r-${slot}`;
  };
}

/** Checks whether any assignment in `assignments` (excluding `ignoreIds`) has trimmed label `candidate` without allocating strings. */
export function hasTrimmedRackLabel(
  assignments: readonly RackAssignment[],
  candidate: string,
  ignoreIds?: ReadonlySet<string>,
): boolean {
  for (let i = 0; i < assignments.length; i++) {
    const a = assignments[i]!;
    if (ignoreIds?.has(a.id)) continue;
    const raw = a.label;
    if (raw === candidate) return true;
    const len = raw.length;
    if (len > candidate.length && (raw.charCodeAt(0) <= 32 || raw.charCodeAt(len - 1) <= 32) && raw.trim() === candidate) {
      return true;
    }
  }
  return false;
}

function buildRowOrderIndex(layout: Pick<DcLayout, 'colos'>): Map<string, number> {
  const out = new Map<string, number>();
  let idx = 0;
  for (const c of layout.colos ?? []) {
    for (const r of c.rows) out.set(r.id, idx++);
  }
  return out;
}

export interface AssignTilesIndex {
  readonly rowById?: ReadonlyMap<string, Row>;
  readonly byRow?: ReadonlyMap<string, readonly RackAssignment[]>;
}

function copyRowAssignments(
  layout: DcLayout,
  targetRows: ReadonlySet<string>,
  byRowIndex?: ReadonlyMap<string, readonly RackAssignment[]>,
): Map<string, RackAssignment[]> {
  const byRow = new Map<string, RackAssignment[]>();
  if (byRowIndex) {
    for (const rowId of targetRows) {
      const existing = byRowIndex.get(rowId);
      if (existing?.length) byRow.set(rowId, [...existing]);
    }
    return byRow;
  }
  for (const a of layout.assignments) {
    if (!targetRows.has(a.rowId)) continue;
    let list = byRow.get(a.rowId);
    if (!list) {
      list = [];
      byRow.set(a.rowId, list);
    }
    list.push(a);
  }
  return byRow;
}

function walkTilePlacements(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
  sorted: readonly TileRef[],
  designId: string,
  rowById: ReadonlyMap<string, Row>,
  coloByRowId: ReadonlyMap<string, Colo> | undefined,
  byRow: Map<string, RackAssignment[]>,
  onPlace: (row: Row, colo: Colo | undefined, startTile: number) => RackAssignment,
  skipped?: string[],
): void {
  const placed = new Set<RackAssignment>();
  for (const t of sorted) {
    const row = rowById.get(t.rowId);
    const colo = coloByRowId?.get(t.rowId);
    if (!row || (coloByRowId && !colo)) continue;
    let rowList = byRow.get(row.id);
    if (!rowList) {
      rowList = [];
      byRow.set(row.id, rowList);
    }
    const taken = assignmentAt(lib, designs, layout, row.id, t.tile, rowList);
    if (taken) {
      if (skipped && !placed.has(taken)) {
        skipped.push(`${displayRowName(row)} tile ${t.tile + 1}: taken by ${displayRackLabel(taken, row, colo)}`);
      }
      continue;
    }
    const start = startInTile(lib, designs, layout, row.id, t.tile, rowList);
    const problem = assignmentProblem(lib, designs, layout, row, start, designId, undefined, rowList);
    if (problem) {
      if (skipped) skipped.push(`${displayRowName(row)} tile ${t.tile + 1}: ${problem}`);
      continue;
    }
    const created = onPlace(row, colo, start);
    rowList.push(created);
    placed.add(created);
  }
}

/** Counts how many racks `assignTiles` will place for `designId` across `tiles`. */
export function countAssignableRacks(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
  tiles: readonly TileRef[],
  designId: string,
  index?: AssignTilesIndex,
): number {
  if (tiles.length === 0 || !designs(designId)) return 0;
  const rowById = index?.rowById ?? buildRowMaps(layout).rowById;
  const sorted = [...tiles].sort((a, b) => (a.rowId < b.rowId ? -1 : a.rowId > b.rowId ? 1 : a.tile - b.tile));
  const targetRows = new Set<string>();
  for (const t of sorted) targetRows.add(t.rowId);
  const byRow = copyRowAssignments(layout, targetRows, index?.byRow);
  let count = 0;
  walkTilePlacements(lib, designs, layout, sorted, designId, rowById, undefined, byRow, (row, _colo, start) => {
    count++;
    return { id: '', rowId: row.id, startTile: start, designId, label: '' };
  });
  return count;
}

/**
 * Assigns one design to several tiles, each in colo/row order then tile order: every rack starts where its tile is free
 * (after a fractional rack ending inside it). A tile covered by a rack placed earlier in the same call is consumed
 * silently; a tile already taken by an existing rack or where the design does not fit is skipped with the reason.
 */
export function assignTiles(lib: Library, designs: DesignLookup, layout: DcLayout, tiles: TileRef[], designId: string): AssignResult {
  if (tiles.length === 0) return { layout, ids: [], skipped: [] };
  const rowOrderIdx = buildRowOrderIndex(layout);
  const { rowById, coloByRowId } = buildRowMaps(layout);
  const order = (r: string) => rowOrderIdx.get(r) ?? -1;
  const sorted = [...tiles].sort((a, b) => order(a.rowId) - order(b.rowId) || a.tile - b.tile);
  const targetRows = new Set<string>();
  for (const t of sorted) targetRows.add(t.rowId);
  const byRow = copyRowAssignments(layout, targetRows);
  const allocRackId = createRackIdAllocator(layout.assignments, sorted.length);
  let usedLabels: Set<string> | undefined;
  let allocSeqLabel: ((base: string) => string) | undefined;
  const batchLabels = new Set<string>();
  const allocateLabel = (candidate: string): string => {
    if (!usedLabels) {
      if (!batchLabels.has(candidate) && !hasTrimmedRackLabel(layout.assignments, candidate)) {
        batchLabels.add(candidate);
        return candidate;
      }
      usedLabels = new Set<string>(batchLabels);
      for (const a of layout.assignments) {
        const trimmed = a.label.trim();
        if (trimmed) usedLabels.add(trimmed);
      }
      allocSeqLabel = sequentialLabelAllocator(usedLabels);
    }
    if (usedLabels.has(candidate)) return allocSeqLabel!(candidate);
    usedLabels.add(candidate);
    return candidate;
  };
  const added: RackAssignment[] = [];
  const ids: string[] = [];
  const skipped: string[] = [];
  walkTilePlacements(
    lib,
    designs,
    layout,
    sorted,
    designId,
    rowById,
    coloByRowId,
    byRow,
    (row, colo, start) => {
      const id = allocRackId();
      const label = allocateLabel(rackLabel(colo!.name, row.name, start));
      const created: RackAssignment = { id, rowId: row.id, startTile: start, designId, label };
      added.push(created);
      ids.push(id);
      return created;
    },
    skipped,
  );
  return {
    layout: added.length ? { ...layout, assignments: [...layout.assignments, ...added] } : layout,
    ids,
    skipped,
  };
}

/**
 * Copies racks (design, serves list dropped): each copy goes to the first free start in its own row after the
 * original — right after it, after a later rack's end, or on a later tile edge. Racks with no room are skipped.
 */
export function duplicateRacks(lib: Library, designs: DesignLookup, layout: DcLayout, ids: string[]): AssignResult {
  const rowOrderIdx = buildRowOrderIndex(layout);
  const { rowById, coloByRowId } = buildRowMaps(layout);
  const order = (r: string) => rowOrderIdx.get(r) ?? -1;
  const idSet = new Set(ids);
  const src = layout.assignments
    .filter((a) => idSet.has(a.id))
    .sort((a, b) => order(a.rowId) - order(b.rowId) || a.startTile - b.startTile);
  if (!src.length) return { layout, ids: [], skipped: [] };
  const targetRows = new Set<string>();
  for (const a of src) targetRows.add(a.rowId);
  const byRow = new Map<string, RackAssignment[]>();
  for (const a of layout.assignments) {
    if (!targetRows.has(a.rowId)) continue;
    let list = byRow.get(a.rowId);
    if (!list) {
      list = [];
      byRow.set(a.rowId, list);
    }
    list.push(a);
  }
  const allocRackId = createRackIdAllocator(layout.assignments, src.length);
  let usedLabels: Set<string> | undefined;
  let allocSeqLabel: ((base: string) => string) | undefined;
  const batchLabels = new Set<string>();
  const allocateLabel = (candidate: string): string => {
    if (!usedLabels) {
      if (!batchLabels.has(candidate) && !hasTrimmedRackLabel(layout.assignments, candidate)) {
        batchLabels.add(candidate);
        return candidate;
      }
      usedLabels = new Set<string>(batchLabels);
      for (const a of layout.assignments) {
        const trimmed = a.label.trim();
        if (trimmed) usedLabels.add(trimmed);
      }
      allocSeqLabel = sequentialLabelAllocator(usedLabels);
    }
    if (usedLabels.has(candidate)) return allocSeqLabel!(candidate);
    usedLabels.add(candidate);
    return candidate;
  };
  const added: RackAssignment[] = [];
  const out: string[] = [];
  const skipped: string[] = [];
  for (const a of src) {
    const row = rowById.get(a.rowId);
    const colo = coloByRowId.get(a.rowId);
    if (!row || !colo) continue;
    let rowList = byRow.get(row.id);
    if (!rowList) {
      rowList = [];
      byRow.set(row.id, rowList);
    }
    const from = spanOf(lib, designs, a).end;
    const starts = new Set<number>([from]);
    for (const o of rowList) {
      const e = spanOf(lib, designs, o).end;
      if (e >= from) starts.add(e);
    }
    for (let t = Math.ceil(from); t < row.tileCount; t++) starts.add(t);
    const start = [...starts].sort((x, y) => x - y).find((s) => !assignmentProblem(lib, designs, layout, row, s, a.designId, undefined, rowList));
    if (start === undefined) {
      skipped.push(`${displayRackLabel(a, row, colo)}: no free tiles after it in ${displayRowName(row)}`);
      continue;
    }
    const id = allocRackId();
    const label = allocateLabel(rackLabel(colo.name, row.name, start));
    const created: RackAssignment = { id, rowId: row.id, startTile: start, designId: a.designId, label };
    rowList.push(created);
    added.push(created);
    out.push(id);
  }
  return {
    layout: added.length ? { ...layout, assignments: [...layout.assignments, ...added] } : layout,
    ids: out,
    skipped,
  };
}
