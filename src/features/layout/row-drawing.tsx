import { memo, type DragEvent, type MouseEvent, type PointerEvent } from 'react';
import type { Library } from '../../domain/library/library';
import { coloOfRow, type Colo, type DcLayout, type RackAssignment, type Rect, type Row } from '../../domain/layout/types';
import { assignmentProblem, formatTiles, tilesUsed, tileWidthOf, type DesignLookup } from '../../domain/layout/tiles';
import { tileRect } from '../../domain/layout/floor-plan';
import { assignmentDesignWarnings, rackDesignCableWarnings } from '../../domain/design/issues';
import { computeRackMetrics, type RackMetrics } from '../../domain/design/metrics';
import { crossCablePowerSplitByAssignment, type CrossCablePowerDelta } from '../../domain/layout/cross-cables';
import type { RackRole } from '../../domain/rack/types';
import { formatPower } from '../../domain/units';
import { clickTile, isSelected, type LayoutSelection } from './selection';
import { LAYOUT_PAINT, paint } from '../../theme/paint';
import { useLabels } from './view-context';
import { assignmentRole, servedRacks } from '../../domain/layout/infra';
import { displayRackLabel, displayRowName, duplicateColoRowNames, duplicateLayoutNames, type TileRef } from '../../domain/layout/assign';
import { RACK_DRAG_TYPE } from './rack-palette';
import { planRectToScreenBox, resolvePlanPoint } from './plan-point';

/** Zoom levels at or below this threshold draw rows/racks with compact compound `<path>`s (level of detail). */
export const LOD_ZOOM_THRESHOLD = 0.35;

let rowRenderListener: ((rowId: string) => void) | undefined;

/** Test-only hook observing which `RowDrawing` instances execute during React renders. */
export function setRowRenderListener(listener: ((rowId: string) => void) | undefined): void {
  rowRenderListener = listener;
}

/** Resolves a 0-based tile index (`0 .. row.tileCount - 1`) from a north-up plan `y` coordinate (mm). */
export function resolveTileFromPlanY(rect: Rect, row: Row, planY: number): number {
  if (row.tileCount <= 1 || row.tileWidthMm <= 0) return 0;
  const raw = Math.floor((planY - rect.y) / row.tileWidthMm);
  return Math.max(0, Math.min(row.tileCount - 1, raw));
}

interface Props {
  lib: Library;
  designs: DesignLookup;
  /** Optional when `colo`, `rowAssignments`, `itDesignIndex`, `crossPowerSplitMap`, `selectedInfraServed`, and `duplicateNames` are passed. */
  layout?: DcLayout;
  colo?: Colo;
  row: Row;
  /** Where the floor plan put the row. */
  rect: Rect;
  /** Live power of the row (typical W). */
  powerW: number;
  /** Pre-indexed assignments for this row (avoids O(rows × racks) filtering). */
  rowAssignments?: readonly RackAssignment[];
  /** Pre-indexed IT design order map (designId -> palette index). */
  itDesignIndex?: ReadonlyMap<string, number>;
  /** Pre-indexed rack role map (designId -> role). */
  roleByDesign?: ReadonlyMap<string, RackRole>;
  /** Pre-computed cross-cable power map (assignmentId -> W). */
  crossPowerMap?: ReadonlyMap<string, number>;
  /** Pre-computed busbar/cord cross-cable power split map (assignmentId -> delta). */
  crossPowerSplitMap?: ReadonlyMap<string, CrossCablePowerDelta>;
  /** Pre-computed rack metrics cache by designId. */
  designMetrics?: ReadonlyMap<string, RackMetrics>;
  /** Pre-computed rack design cable warnings cache by designId. */
  designCableWarnings?: ReadonlyMap<string, readonly string[]>;
  /** Pre-computed rack tile width cache by designId. */
  designWidths?: ReadonlyMap<string, number>;
  /** Pre-computed set of rack IDs served by the currently selected infra rack, plus its role. */
  selectedInfraServed?: { infraId: string; role: 'power' | 'cdu' | 'chiller' | 'it'; ids: ReadonlySet<string> };
  /** Pre-computed duplicate trimmed row names and rack labels across `layout`. */
  duplicateNames?: { duplicateRowNames: ReadonlySet<string>; duplicateRackLabels: ReadonlySet<string> };
  selection?: LayoutSelection;
  onSelect(sel: LayoutSelection | undefined): void;
  onHeaderPointerDown?(e: PointerEvent<SVGElement>): void;
  onRowHeaderPointerDown?(rowId: string, e: PointerEvent<SVGElement>): void;
  onTileClick?(rowId: string, tile: number, mods: { toggle: boolean; range: boolean }): void;
  /** Press on a rack: select it (Ctrl/Shift adds) and start dragging the selected racks. */
  onRackPointerDown(assignmentId: string, e: PointerEvent<SVGElement>): void;
  /** Hover on a rack: its id and the rack's box on screen (the tooltip goes beside the rack, not at the pointer). */
  onRackHover(assignmentId: string | undefined, box?: DOMRect): void;
  /** Row label header (name, power, tiles); hidden from the View menu. */
  showHeader?: boolean;
  /** True at low canvas zoom (`zoom <= LOD_ZOOM_THRESHOLD`): batches ordinary racks per row into compound `<path>`s. */
  lowZoom?: boolean;
  /** A rack design dropped from the rack palette on one of this row's tiles. */
  onDropRack?(designId: string, tile: TileRef): void;
}

const HEADER_H = 1040;
const EPS = 1e-9;

/** kW without trailing zeros: 0, 12.5, 400. */
const kw = (w: number) => String(Math.round(w / 100) / 10);

/**
 * One vertical row: header (name + power / budget, drag handle), a single row hit area + grid path (no per-tile drop rects),
 * a front-side marker, and assigned racks (full per-rack detail at normal zoom; compound `<path>` buckets at low zoom).
 */
export function RowDrawing({
  lib,
  designs,
  layout,
  colo: coloProp,
  row,
  rect,
  powerW,
  rowAssignments,
  itDesignIndex,
  roleByDesign,
  crossPowerMap,
  crossPowerSplitMap,
  designMetrics,
  designCableWarnings,
  designWidths,
  selectedInfraServed,
  duplicateNames,
  selection,
  onSelect,
  onHeaderPointerDown,
  onRowHeaderPointerDown,
  onTileClick,
  onRackPointerDown,
  onRackHover,
  showHeader = true,
  lowZoom = false,
  onDropRack,
}: Props) {
  rowRenderListener?.(row.id);

  const colo = coloProp ?? (layout ? coloOfRow(layout, row.id) : undefined);
  const roleOf = (a: RackAssignment): RackRole => roleByDesign?.get(a.designId) ?? assignmentRole(lib, designs, a);
  const resolvedItIndex =
    itDesignIndex ??
    new Map(
      [...new Set((layout?.assignments ?? rowAssignments ?? []).filter((x) => roleOf(x) === 'it').map((x) => x.designId))]
        .sort()
        .map((id, idx) => [id, idx]),
    );
  const assignments = rowAssignments ?? (layout ? layout.assignments.filter((a) => a.rowId === row.id) : []);
  const crossPowerSplit =
    crossPowerSplitMap ??
    (!crossPowerMap && assignments.length && layout ? crossCablePowerSplitByAssignment(lib, designs, layout) : undefined);
  const length = row.tileCount * row.tileWidthMm;
  const frontX = row.frontFacing === 'east' ? rect.x + rect.widthMm : rect.x;
  const rowSelected = isSelected(selection, 'row', row.id);
  const dupNames = duplicateNames ?? {
    duplicateRowNames: colo ? duplicateColoRowNames(colo) : layout ? duplicateLayoutNames(layout).duplicateRowNames : new Set<string>(),
    duplicateRackLabels: layout ? duplicateLayoutNames(layout).duplicateRackLabels : new Set<string>(),
  };
  const rowTrimmed = row.name.trim();
  const rowHeaderName = displayRowName(row);
  const rowNameProb = !rowTrimmed
    ? 'Row name cannot be empty'
    : dupNames.duplicateRowNames.has(rowTrimmed)
      ? `Duplicate row name "${rowTrimmed}"`
      : undefined;

  let isSorted = true;
  for (let i = 1; i < assignments.length; i++) {
    if (assignments[i]!.startTile < assignments[i - 1]!.startTile) {
      isSorted = false;
      break;
    }
  }
  const localCableWarns = new Map<string, readonly string[]>();
  const localWidths = new Map<string, number>();
  const widthOf = (designId: string, d: ReturnType<DesignLookup>): number => {
    if (!d) return tileWidthOf(lib, undefined);
    const cached = designWidths?.get(designId) ?? localWidths.get(designId);
    if (cached !== undefined) return cached;
    const w = tileWidthOf(lib, d);
    localWidths.set(designId, w);
    return w;
  };
  const cableWarnsOf = (designId: string, d: NonNullable<ReturnType<DesignLookup>>): readonly string[] => {
    const cached = designCableWarnings?.get(designId) ?? localCableWarns.get(designId);
    if (cached !== undefined) return cached;
    const w = rackDesignCableWarnings(lib, d);
    localCableWarns.set(designId, w);
    return w;
  };
  const problemsById = new Map<string, readonly string[]>();
  let rowTileProblem = Boolean(rowNameProb);
  let maxPrevEnd = -Infinity;
  let usedTiles = 0;
  for (let i = 0; i < assignments.length; i++) {
    const a = assignments[i]!;
    const d = designs(a.designId);
    const width = widthOf(a.designId, d);
    usedTiles += width;
    const end = a.startTile + width;
    const nextStart = i + 1 < assignments.length ? assignments[i + 1]!.startTile : Infinity;
    const needsGeomCheck =
      !isSorted ||
      !d ||
      a.startTile < -EPS ||
      end > row.tileCount + EPS ||
      maxPrevEnd > a.startTile + EPS ||
      nextStart < end - EPS;
    const geomProb = needsGeomCheck
      ? assignmentProblem(lib, designs, layout, row, a.startTile, a.designId, a.id, assignments)
      : undefined;
    if (end > maxPrevEnd) maxPrevEnd = end;
    const labelTrimmed = a.label.trim();
    const labelProb = !labelTrimmed
      ? 'Rack label cannot be empty'
      : dupNames.duplicateRackLabels.has(labelTrimmed)
        ? `Duplicate rack label "${labelTrimmed}"`
        : undefined;
    const rackM = d ? (designMetrics?.get(a.designId) ?? computeRackMetrics(lib, d)) : undefined;
    const designWarns =
      d && rackM
        ? assignmentDesignWarnings(
            rackM,
            cableWarnsOf(a.designId, d),
            crossPowerSplit?.get(a.id) ?? (crossPowerMap?.get(a.id) ?? 0),
          )
        : [];
    if (geomProb || labelProb || designWarns.length > 0) {
      const probs = !geomProb && !labelProb
        ? designWarns
        : [
            ...(geomProb ? [geomProb] : []),
            ...(labelProb ? [labelProb] : []),
            ...designWarns,
          ];
      problemsById.set(a.id, probs);
      rowTileProblem = true;
    }
  }

  const used = formatTiles(usedTiles || tilesUsed(lib, designs, assignments));
  const budgetW = row.powerBudgetKw * 1000;
  const over = powerW > budgetW;
  const cx = rect.x + rect.widthMm / 2;
  // Header text must fit the box's on-screen width, which is its height when the view is turned 90°/270°.
  const headW = Math.min(row.tileDepthMm, HEADER_H - 40) - 80;
  const headCy = rect.y - HEADER_H + (HEADER_H - 40) / 2;
  const { rotation, upright, screen } = useLabels();
  const roomW = colo?.room.widthMm ?? 0;
  const roomD = colo?.room.depthMm ?? 0;
  const powerLine = `${kw(powerW)}/${kw(budgetW)}kW`;
  const tilesLine = `${used}/${row.tileCount} tiles`;
  /** Largest font (≤ cap) at which `text` fits the header width. */
  const fit = (text: string, cap: number) => Math.min(cap, headW / Math.max(1, text.length * 0.58));

  const fallbackServed = (() => {
    if (selectedInfraServed !== undefined) return selectedInfraServed;
    if (!layout) return undefined;
    const selInfra =
      selection?.kind === 'assignment' && selection.ids.length === 1
        ? layout.assignments.find((x) => x.id === selection.ids[0])
        : undefined;
    if (!selInfra) return undefined;
    const selRole = roleOf(selInfra);
    if (selRole === 'it') return undefined;
    return {
      infraId: selInfra.id,
      role: selRole,
      ids: new Set(servedRacks(lib, designs, layout, selInfra).map((x) => x.id)),
    };
  })();

  const offsetAtEvent = (e: { currentTarget: Element; clientX: number; clientY: number }): number => {
    if (row.tileCount <= 0 || row.tileWidthMm <= 0) return 0;
    const svg = e.currentTarget.closest?.('svg') as SVGSVGElement | null;
    if (svg) {
      const pt = resolvePlanPoint(svg, e.clientX, e.clientY, rotation, roomW, roomD);
      return Math.max(0, Math.min(row.tileCount - EPS, (pt.y - rect.y) / row.tileWidthMm));
    }
    const hitEl = e.currentTarget;
    if (typeof hitEl.getBoundingClientRect === 'function') {
      const box = hitEl.getBoundingClientRect();
      if (box.width > 0 && box.height > 0) {
        const frac =
          rotation === 90
            ? (box.right - e.clientX) / box.width
            : rotation === 180
              ? (box.bottom - e.clientY) / box.height
              : rotation === 270
                ? (e.clientX - box.left) / box.width
                : (e.clientY - box.top) / box.height;
        return Math.max(0, Math.min(row.tileCount - EPS, frac * row.tileCount));
      }
    }
    return Math.max(0, Math.min(row.tileCount - EPS, (e.clientY - rect.y) / row.tileWidthMm));
  };

  const findRackAtOffset = (u: number): { a: RackAssignment; width: number } | undefined => {
    for (let i = 0; i < assignments.length; i++) {
      const a = assignments[i]!;
      const w = widthOf(a.designId, designs(a.designId));
      if (u >= a.startTile - EPS && u < a.startTile + w - EPS) {
        return { a, width: w };
      }
    }
    return undefined;
  };

  const handleTileAreaDragOver = (e: DragEvent<SVGElement>) => {
    if (e.dataTransfer.types.includes(RACK_DRAG_TYPE)) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    }
  };

  const handleTileAreaDrop = (e: DragEvent<SVGElement>) => {
    const id = e.dataTransfer.getData(RACK_DRAG_TYPE);
    if (!id) return;
    e.preventDefault();
    e.stopPropagation();
    const tile = Math.max(0, Math.min(row.tileCount - 1, Math.floor(offsetAtEvent(e))));
    onDropRack?.(id, { rowId: row.id, tile });
  };

  const handleRowHitPointerDown = lowZoom
    ? (e: PointerEvent<SVGRectElement>) => {
        const hit = findRackAtOffset(offsetAtEvent(e));
        if (hit) onRackPointerDown(hit.a.id, e);
      }
    : undefined;

  const handleRowHitPointerMove = lowZoom
    ? (e: PointerEvent<SVGRectElement>) => {
        const hit = findRackAtOffset(offsetAtEvent(e));
        if (hit) {
          const svg = e.currentTarget.closest('svg') as SVGSVGElement | null;
          const r = tileRect(rect, row, hit.a.startTile, hit.width);
          onRackHover(hit.a.id, planRectToScreenBox(svg, r, rotation, roomW, roomD));
        } else {
          onRackHover(undefined);
        }
      }
    : undefined;

  const handleRowHitPointerLeave = lowZoom ? () => onRackHover(undefined) : undefined;

  const handleRowHitClick = (e: MouseEvent<SVGRectElement>) => {
    e.stopPropagation();
    const u = offsetAtEvent(e);
    if (findRackAtOffset(u)) return;
    const tile = Math.max(0, Math.min(row.tileCount - 1, Math.floor(u)));
    const mods = { toggle: e.ctrlKey || e.metaKey, range: e.shiftKey };
    if (onTileClick) onTileClick(row.id, tile, mods);
    else onSelect(clickTile(selection, row.id, tile, mods));
  };

  let tileGridPath = '';
  if (row.tileCount > 1 && (!lowZoom || rowSelected)) {
    const x0 = rect.x;
    const x1 = rect.x + rect.widthMm;
    for (let t = 1; t < row.tileCount; t++) {
      const ty = rect.y + t * row.tileWidthMm;
      tileGridPath += `M${x0},${ty}H${x1}`;
    }
  }

  const selectedTilesInRow: number[] = [];
  if (selection?.kind === 'tile') {
    for (let i = 0; i < selection.tiles.length; i++) {
      const t = selection.tiles[i]!;
      if (t.rowId === row.id && t.tile >= 0 && t.tile < row.tileCount) {
        selectedTilesInRow.push(t.tile);
      }
    }
  }

  const renderDetailedRack = (a: RackAssignment) => {
    const design = designs(a.designId);
    const problems = problemsById.get(a.id);
    const hasProblem = Boolean(problems && problems.length > 0);
    const r = tileRect(rect, row, a.startTile, widthOf(a.designId, design));
    const rackM = design ? (designMetrics?.get(a.designId) ?? computeRackMetrics(lib, design)) : undefined;
    const power = rackM ? rackM.typicalW + (crossPowerSplit?.get(a.id)?.totalW ?? crossPowerMap?.get(a.id) ?? 0) : 0;
    const sel = isSelected(selection, 'assignment', a.id);
    const role = roleOf(a);
    // IT racks: one colour per rack design (by the design's order among the layout's IT designs).
    const look = role === 'it' ? LAYOUT_PAINT.itRack(resolvedItIndex.get(a.designId) ?? 0) : LAYOUT_PAINT.rack[role];
    // Racks served by the selected power / CDU rack get a dashed ring in that rack's color.
    const servedBySel = !!fallbackServed && fallbackServed.infraId !== a.id && fallbackServed.ids.has(a.id);
    const selRole = fallbackServed ? fallbackServed.role : 'it';
    // Three lines — design abbreviation (large), rack label, power — fit the rack as seen on screen.
    const sb = screen(r.widthMm, r.depthMm);
    const font = Math.min(150, (sb.h - 60) / 4.2, (sb.w - 60) / 6);
    const abbr = design?.abbr ?? '?';
    const mx = r.x + r.widthMm / 2;
    const my = r.y + r.depthMm / 2;
    const badgeX = r.x + r.widthMm - 110;
    const badgeY = r.y + 110;
    const shownLabel = displayRackLabel(a, row, colo);
    return (
      <g
        key={a.id}
        data-rack-assignment={a.id}
        data-rack-problem={hasProblem ? 'true' : undefined}
        style={{ cursor: 'move' }}
        onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => onRackPointerDown(a.id, e)}
        onPointerEnter={(e) => onRackHover(a.id, (e.currentTarget as Element).getBoundingClientRect())}
        onPointerLeave={() => onRackHover(undefined)}
      >
        {problems && problems.length > 0 && (
          <title>
            {problems.length === 1
              ? `${shownLabel} — ⚠ ${problems[0]}`
              : [`${shownLabel} — ⚠ ${problems[0]}`, ...problems.slice(1).map((p) => `⚠ ${p}`)].join('\n')}
          </title>
        )}
        <rect
          x={r.x + 30}
          y={r.y + 30}
          width={r.widthMm - 60}
          height={r.depthMm - 60}
          rx={40}
          fill={look.fill}
          stroke={sel ? paint.selection : look.stroke}
          strokeWidth={sel ? 60 : 24}
        />
        {servedBySel && selRole !== 'it' && (
          <rect
            x={r.x + 90}
            y={r.y + 90}
            width={r.widthMm - 180}
            height={r.depthMm - 180}
            rx={30}
            fill="none"
            stroke={LAYOUT_PAINT.rack[selRole].stroke}
            strokeWidth={50}
            strokeDasharray="120 80"
            pointerEvents="none"
          />
        )}
        {!lowZoom && (
          <g transform={upright(mx, my)} pointerEvents="none">
            <text
              x={mx}
              y={my - font * 0.55}
              fontSize={Math.min(font * 1.5, (sb.w - 80) / (abbr.length * 0.72))}
              textAnchor="middle"
              fill={look.text}
              fontWeight={800}
              pointerEvents="none"
            >
              {abbr}
            </text>
            <text x={mx} y={my + font * 0.75} fontSize={font * 0.8} textAnchor="middle" fill={look.text} fontWeight={600} pointerEvents="none">
              {shownLabel}
            </text>
            <text x={mx} y={my + font * 1.7} fontSize={font * 0.75} textAnchor="middle" fill={look.text} opacity={0.85} pointerEvents="none">
              {role === 'it' ? formatPower(power) : role === 'power' ? 'POWER' : role === 'cdu' ? 'CDU' : 'CHILLER'}
            </text>
          </g>
        )}
        {hasProblem && (
          <g pointerEvents="none">
            <rect
              x={r.x + 15}
              y={r.y + 15}
              width={r.widthMm - 30}
              height={r.depthMm - 30}
              rx={48}
              fill={paint.danger}
              fillOpacity={0.12}
              stroke={paint.danger}
              strokeWidth={36}
            />
            <g transform={upright(badgeX, badgeY)}>
              <circle cx={badgeX} cy={badgeY} r={75} fill={paint.danger} stroke={paint.paper} strokeWidth={14} />
              <text x={badgeX} y={badgeY + 42} fontSize={115} fontWeight={800} textAnchor="middle" fill={paint.paper}>
                !
              </text>
            </g>
          </g>
        )}
      </g>
    );
  };

  let lowZoomPaths: { key: string; fill: string; stroke: string; d: string }[] | undefined;
  let lowZoomSpecials: RackAssignment[] | undefined;
  if (lowZoom && assignments.length > 0) {
    const buckets = new Map<string, { key: string; fill: string; stroke: string; d: string }>();
    const specials: RackAssignment[] = [];
    for (let i = 0; i < assignments.length; i++) {
      const a = assignments[i]!;
      const sel = isSelected(selection, 'assignment', a.id);
      const hasProblem = Boolean(problemsById.get(a.id)?.length);
      const servedBySel = !!fallbackServed && fallbackServed.infraId !== a.id && fallbackServed.ids.has(a.id) && fallbackServed.role !== 'it';
      if (sel || hasProblem || servedBySel) {
        specials.push(a);
        continue;
      }
      const role = roleOf(a);
      const look = role === 'it' ? LAYOUT_PAINT.itRack(resolvedItIndex.get(a.designId) ?? 0) : LAYOUT_PAINT.rack[role];
      const bKey = `${look.fill}\0${look.stroke}`;
      const r = tileRect(rect, row, a.startTile, widthOf(a.designId, designs(a.designId)));
      const rx = r.x + 30;
      const ry = r.y + 30;
      const rw = r.widthMm - 60;
      const rh = r.depthMm - 60;
      const seg = `M${rx},${ry}h${rw}v${rh}h${-rw}Z`;
      const existing = buckets.get(bKey);
      if (existing) existing.d += seg;
      else buckets.set(bKey, { key: bKey, fill: look.fill, stroke: look.stroke, d: seg });
    }
    lowZoomPaths = [...buckets.values()];
    lowZoomSpecials = specials;
  }

  return (
    <g>
      {showHeader && (
        <g
          style={{ cursor: 'move' }}
          onPointerDown={(e) => {
            if (onRowHeaderPointerDown) onRowHeaderPointerDown(row.id, e);
            else onHeaderPointerDown?.(e);
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <title>{`${rowHeaderName}${rowNameProb ? ` — ⚠ ${rowNameProb}` : ''} · ${used}/${row.tileCount} rack tiles — drag sideways to reorder, Ctrl-click to multi-select`}</title>
          <rect
            x={rect.x}
            y={rect.y - HEADER_H}
            width={row.tileDepthMm}
            height={HEADER_H - 40}
            rx={60}
            fill={rowSelected ? paint.selection : paint.frame}
            fillOpacity={rowSelected ? 0.35 : 1}
          />
          {/* Header lines stay upright on screen when the view is rotated (box is about square). */}
          <g transform={upright(cx, headCy)}>
            <text
              x={cx}
              y={lowZoom && !over && !rowTileProblem ? headCy + 80 : headCy - 200}
              fontSize={fit(rowHeaderName, 260)}
              textAnchor="middle"
              fontWeight={700}
              fill={rowNameProb ? paint.danger : rowSelected ? paint.ink : paint.frameText}
            >
              {rowHeaderName}
            </text>
            {(!lowZoom || over || rowTileProblem) && (
              <>
                <text
                  x={cx}
                  y={headCy + 90}
                  fontSize={fit(powerLine, 210)}
                  textAnchor="middle"
                  fill={over ? paint.danger : rowSelected ? paint.ink : paint.frameText}
                >
                  {powerLine}
                </text>
                <text
                  x={cx}
                  y={headCy + 340}
                  fontSize={fit(tilesLine, 210)}
                  fontWeight={rowTileProblem ? 700 : undefined}
                  textAnchor="middle"
                  fill={rowTileProblem ? paint.danger : rowSelected ? paint.ink : paint.frameText}
                >
                  {tilesLine}
                </text>
              </>
            )}
          </g>
        </g>
      )}
      <g data-row-tiles={row.id} onDragOver={handleTileAreaDragOver} onDrop={handleTileAreaDrop}>
        <rect
          data-row-hit={row.id}
          x={rect.x}
          y={rect.y}
          width={rect.widthMm}
          height={length}
          fill={paint.slot}
          stroke={rowSelected ? paint.selection : paint.inkMuted}
          strokeOpacity={rowSelected ? 1 : 0.5}
          strokeWidth={12}
          style={{ cursor: 'pointer' }}
          onPointerDown={handleRowHitPointerDown}
          onPointerMove={handleRowHitPointerMove}
          onPointerLeave={handleRowHitPointerLeave}
          onClick={handleRowHitClick}
        />
        {tileGridPath && (!lowZoom || rowSelected) && (
          <path
            d={tileGridPath}
            fill="none"
            stroke={rowSelected ? paint.selection : paint.inkMuted}
            strokeOpacity={rowSelected ? 1 : 0.5}
            strokeWidth={12}
            pointerEvents="none"
          />
        )}
        {selectedTilesInRow.map((t) => {
          const r = tileRect(rect, row, t);
          return (
            <rect
              key={`sel:${t}`}
              x={r.x}
              y={r.y}
              width={r.widthMm}
              height={r.depthMm}
              fill={paint.selection}
              fillOpacity={0.5}
              pointerEvents="none"
            />
          );
        })}
        <line x1={frontX} x2={frontX} y1={rect.y} y2={rect.y + length} stroke={paint.accent} strokeWidth={50} pointerEvents="none" />
        {lowZoom
          ? (
            <>
              {lowZoomPaths?.map((b) => (
                <path
                  key={b.key}
                  d={b.d}
                  fill={b.fill}
                  stroke={b.stroke}
                  strokeWidth={24}
                  strokeLinejoin="round"
                  pointerEvents="none"
                />
              ))}
              {lowZoomSpecials?.map(renderDetailedRack)}
            </>
          )
          : assignments.map(renderDetailedRack)}
      </g>
    </g>
  );
}

export const MemoRowDrawing = memo(RowDrawing);
