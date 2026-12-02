import type { Library } from '../library/library';
import type { RackDesign } from '../design/types';
import type { DcLayout, RackAssignment, Row } from './types';
import { footprintTiles } from '../rack/side-elements';

export type DesignLookup = (id: string) => RackDesign | undefined;

const EPS = 1e-9;

/** Tiles an assigned design occupies along the row: its template's computed footprint (may be half tiles, e.g. 1.5). */
export function tileWidthOf(lib: Library, design: RackDesign | undefined): number {
  if (!design) return 1;
  const rack = lib.racks.get(design.templateId);
  if (rack) return footprintTiles(rack).wide;
  return design.fallbackTileWidth && design.fallbackTileWidth > 0 ? design.fallbackTileWidth : 1;
}

/** Half-open span [start, end) of an assignment along its row, in tiles. */
export function spanOf(lib: Library, designs: DesignLookup, a: RackAssignment): { start: number; end: number } {
  return { start: a.startTile, end: a.startTile + tileWidthOf(lib, designs(a.designId)) };
}

/** Where a rack placed on `tile` starts: the tile edge, or right after a rack that ends inside the tile. */
export function startInTile(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
  rowId: string,
  tile: number,
  rowAssignments?: readonly RackAssignment[],
): number {
  let start = tile;
  const candidates = rowAssignments ?? layout.assignments;
  for (const a of candidates) {
    if (a.rowId !== rowId) continue;
    const s = spanOf(lib, designs, a);
    if (s.start < start + EPS && s.end > start + EPS && s.end < tile + 1 - EPS) start = s.end;
  }
  return start;
}

/** The rack covering the free start point of `tile` (none when part of the tile is still free). */
export function assignmentAt(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
  rowId: string,
  tile: number,
  rowAssignments?: readonly RackAssignment[],
): RackAssignment | undefined {
  const candidates = rowAssignments ?? layout.assignments;
  const at = startInTile(lib, designs, layout, rowId, tile, candidates);
  return candidates.find((a) => {
    if (a.rowId !== rowId) return false;
    const s = spanOf(lib, designs, a);
    return at >= s.start - EPS && at < s.end - EPS;
  });
}

/** Tiles used by racks (fractional widths summed). */
export function tilesUsed(lib: Library, designs: DesignLookup, assignments: readonly RackAssignment[]): number {
  return assignments.reduce((n, a) => n + tileWidthOf(lib, designs(a.designId)), 0);
}

/** "1.5" / "3" — tile counts without trailing zeros. */
export function formatTiles(n: number): string {
  return String(Math.round(n * 100) / 100);
}

/** Why `designId` cannot start at `startTile` of `row`, or undefined. */
export function assignmentProblem(
  lib: Library, designs: DesignLookup, layout: DcLayout | undefined, row: Row,
  startTile: number, designId: string, ignoreId?: string,
  rowAssignments?: readonly RackAssignment[],
): string | undefined {
  const design = designs(designId);
  if (!design) return 'Unknown rack design';
  const n = tileWidthOf(lib, design);
  const end = startTile + n;
  if (startTile < 0 || startTile >= row.tileCount) {
    const spanText = n === 1 ? `tile ${formatTiles(startTile + 1)}` : `tiles ${formatTiles(startTile + 1)}–${formatTiles(end)}`;
    return `Needs ${formatTiles(n)} tiles; outside ${row.name} (${spanText} of ${row.tileCount})`;
  }
  if (end > row.tileCount + EPS) {
    return `Needs ${formatTiles(n)} tiles; row has ${formatTiles(row.tileCount - startTile)} from here`;
  }
  const candidates = rowAssignments ?? layout?.assignments ?? [];
  for (const other of candidates) {
    if (other.rowId !== row.id || other.id === ignoreId) continue;
    const s = spanOf(lib, designs, other);
    if (startTile < s.end - EPS && s.start < end - EPS) {
      const otherLabel = other.label.trim() || `${row.name.replace(/\s+/g, '') || 'Row'}-${String(Math.floor(other.startTile) + 1).padStart(2, '0')}`;
      return `Overlaps ${otherLabel}`;
    }
  }
  return undefined;
}
