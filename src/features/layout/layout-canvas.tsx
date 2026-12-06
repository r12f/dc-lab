import { DoorArrowDefs, DoorDrawing } from './door-drawing';
import { MemoFeedLines } from './feed-lines';
import { memo, useCallback, useMemo, useRef, useState, type PointerEvent, type Ref } from 'react';
import type { Library } from '../../domain/library/library';
import { newColo } from '../../domain/layout/factory';
import {
  findColo,
  type Aisle,
  type CableTray,
  type Colo,
  type DcLayout,
  type Door,
  type Facility,
  type Row,
  type ViewRotation,
} from '../../domain/layout/types';
import type { DesignLookup } from '../../domain/layout/tiles';
import {
  buildLayoutDerived,
  EMPTY_ASSIGNMENTS,
  EMPTY_FACILITY_LOADS,
  EMPTY_STRING_SET,
  type DuplicateNamesPair,
  type LayoutDerived,
} from '../../domain/layout/derived';
import { servedRacks } from '../../domain/layout/infra';
import { facilityCapacityKw } from '../../domain/layout/facility-load';
import { computeFloorPlan, tileRect, trayRect, trayRunsEastWest, type FloorPlan } from '../../domain/layout/floor-plan';
import { rectOutsideRoom } from '../../domain/layout/geometry';
import { tileWidthOf } from '../../domain/layout/tiles';
import {
  clickSelect,
  clickTile,
  isSelected,
  singleSelection,
  type DragKind,
  type ElementKind,
  type LayoutSelection,
} from './selection';
import type { LayoutEditor } from './use-layout-editor';
import { LOD_ZOOM_THRESHOLD, MemoRowDrawing } from './row-drawing';
import { AreaDrawing } from './area-drawing';
import { aisleLabelText, planAreaLabels, trayLabelText, type AreaLabelPlacement } from './area-labels';
import { RackTooltip } from './rack-tooltip';
import { rackSummary } from './rack-summary';
import { useDragMove } from './use-drag-move';
import { useLayoutDerived } from './use-layout-derived';
import { AISLE_COLORS, FACILITY_COLORS, TRAY_COLORS } from './layout-colors';
import { paint } from '../../theme/paint';
import { axisResizeCursor, labelTransform, planTransform, viewSize } from '../../domain/layout/view-rotation';
import { ViewRotationContext } from './view-context';
import { MemoCrossTraces } from './cross-traces';
import { NorthCompass } from './north-compass';
import type { LayoutViewItem } from './layout-view';
import type { TileRef } from '../../domain/layout/assign';

const NONE_HIDDEN: ReadonlySet<LayoutViewItem> = new Set();
const NONE_INFRA_SERVED = { infraId: '', role: 'it' as const, ids: EMPTY_STRING_SET };
const EMPTY_AISLE_MAP: ReadonlyMap<string, Aisle> = new Map();
const EMPTY_ROW_MAP: ReadonlyMap<string, Row> = new Map();
const EMPTY_DUP_NAMES: DuplicateNamesPair = {
  duplicateRowNames: EMPTY_STRING_SET,
  duplicateRackLabels: EMPTY_STRING_SET,
};

interface Props {
  ref?: Ref<SVGSVGElement>;
  lib: Library;
  designs: DesignLookup;
  layout: DcLayout;
  /** Pre-computed incremental layout state (computed internally when omitted). */
  derived?: LayoutDerived;
  /** Current CSS zoom factor of `CanvasFrame` (switches to compact row `<path>` LOD when `<= LOD_ZOOM_THRESHOLD`). */
  zoom?: number;
  /** Forces full 100 %-zoom floor-plan detail and omits `[data-export="skip"]` handles for standalone SVG export. */
  forExport?: boolean;
  coloId?: string;
  editor: LayoutEditor;
  selection?: LayoutSelection;
  onSelect(sel: LayoutSelection | undefined): void;
  /** Cross-rack cabling / tracing mode: `[A rack id, B rack id]` (drawn highlighted with unique per-rack badges). */
  crossSides?: readonly (string | undefined)[];
  /** Layers hidden from the View menu (drawing only). */
  hidden?: ReadonlySet<LayoutViewItem>;
  /** A rack design dragged from the rack palette and dropped on a row tile. */
  onDropRack?(designId: string, tile: TileRef): void;
}

export const PAD = 1200;
/** Drawing scale at 100 % zoom. */
export const PX_PER_MM = 0.1;

/** Width of a colo's floor-plan `<svg>` in CSS px at 100 % zoom. */
export function coloDrawingWidthPx(colo: Colo, rotation: ViewRotation = 0): number {
  const v = viewSize(rotation, colo.room.widthMm, colo.room.depthMm);
  return (v.w + PAD * 2) * PX_PER_MM;
}

/**
 * Room plan in millimetres (1 SVG unit = 1 mm), north up. Draw order (SVG has no z-index):
 * room, rack area, facilities, aisles, rows, then overhead trays on top.
 */
/** Grab width (mm) of an aisle's resize edge. */
const HANDLE_MM = 200;

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const id of a) {
    if (!b.has(id)) return false;
  }
  return true;
}

const DoorsLayer = memo(function DoorsLayer({
  colo,
  doors,
  selectedIds,
  draggingId,
  onStartDrag,
}: {
  colo: Colo;
  doors: readonly Door[];
  selectedIds: ReadonlySet<string>;
  draggingId?: string;
  onStartDrag(kind: DragKind, id: string, e: PointerEvent<SVGElement>): void;
}) {
  if (doors.length === 0) return null;
  return (
    <>
      {doors.map((d) => (
        <g key={d.id} opacity={draggingId === d.id ? 0.6 : 1}>
          <DoorDrawing
            colo={colo}
            door={d}
            selected={selectedIds.has(d.id)}
            onPointerDown={(e) => onStartDrag('door', d.id, e)}
          />
        </g>
      ))}
    </>
  );
});

const FacilitiesLayer = memo(function FacilitiesLayer({
  lib,
  facilities,
  selectedIds,
  draggingId,
  onStartDrag,
}: {
  lib: Library;
  facilities: readonly Facility[];
  selectedIds: ReadonlySet<string>;
  draggingId?: string;
  onStartDrag(kind: DragKind, id: string, e: PointerEvent<SVGElement>): void;
}) {
  if (facilities.length === 0) return null;
  return (
    <>
      {facilities.map((f) => (
        <g key={f.id} opacity={draggingId === f.id ? 0.6 : 1}>
          <AreaDrawing
            rect={f}
            fill={FACILITY_COLORS[f.kind]}
            opacity={0.45}
            label={`${f.name}${facilityCapacityKw(lib, f) ? ` ${facilityCapacityKw(lib, f)} kW` : ''}`}
            selected={selectedIds.has(f.id)}
            onPointerDown={(e) => onStartDrag('facility', f.id, e)}
          />
        </g>
      ))}
    </>
  );
});

const AislesLayer = memo(function AislesLayer({
  plan,
  aisleById,
  rotation,
  labelPlacements,
  selectedIds,
  draggingId,
  forExport,
  onStartDrag,
}: {
  plan: FloorPlan;
  aisleById: ReadonlyMap<string, Aisle>;
  rotation: 0 | 90 | 180 | 270;
  labelPlacements: ReadonlyMap<string, AreaLabelPlacement>;
  selectedIds: ReadonlySet<string>;
  draggingId?: string;
  forExport?: boolean;
  onStartDrag(kind: DragKind, id: string, e: PointerEvent<SVGElement>): void;
}) {
  return (
    <>
      {plan.bands.filter((b) => b.kind === 'aisle').map((b) => {
        const a = aisleById.get(b.id)!;
        return (
          <g key={a.id} opacity={draggingId === a.id ? 0.6 : 1}>
            <AreaDrawing
              rect={b.rect}
              fill={AISLE_COLORS[a.kind]}
              label={aisleLabelText(a, b.cross)}
              axis={b.cross ? 'x' : 'y'}
              placement={labelPlacements.get(a.id)}
              cursor={b.cross ? 'pointer' : 'move'}
              selected={selectedIds.has(a.id)}
              onPointerDown={(e) => onStartDrag('aisle', a.id, e)}
            />
            {/* Width handle: drag the east edge (cross aisle: south edge) to resize; the plan re-packs live. */}
            {!forExport && (
              <rect
                data-export="skip"
                className="resize-handle"
                x={b.cross ? b.rect.x : b.rect.x + b.rect.widthMm - HANDLE_MM / 2}
                y={b.cross ? b.rect.y + b.rect.depthMm - HANDLE_MM / 2 : b.rect.y}
                width={b.cross ? b.rect.widthMm : HANDLE_MM}
                height={b.cross ? HANDLE_MM : b.rect.depthMm}
                fill={paint.selection}
                fillOpacity={0}
                style={{ cursor: axisResizeCursor(rotation, b.cross ? 'y' : 'x') }}
                onClick={(e) => e.stopPropagation()}
                onPointerDown={(e) => onStartDrag('aisle-width', a.id, e)}
              >
                <title>{`Drag to change the width (${a.widthMm} mm)`}</title>
              </rect>
            )}
          </g>
        );
      })}
    </>
  );
});

const TraysLayer = memo(function TraysLayer({
  trays,
  plan,
  rotation,
  labelPlacements,
  selectedIds,
  draggingId,
  onStartDrag,
}: {
  trays: readonly CableTray[];
  plan: FloorPlan;
  rotation: 0 | 90 | 180 | 270;
  labelPlacements: ReadonlyMap<string, AreaLabelPlacement>;
  selectedIds: ReadonlySet<string>;
  draggingId?: string;
  onStartDrag(kind: DragKind, id: string, e: PointerEvent<SVGElement>): void;
}) {
  return (
    <>
      {trays.map((t) => {
        const rect = trayRect(plan, t);
        return (
          rect && (
            <g key={t.id} opacity={draggingId === t.id ? 0.6 : 1}>
              <AreaDrawing
                rect={rect}
                fill={TRAY_COLORS[t.kind]}
                opacity={0.35}
                label={trayLabelText(t)}
                dashed
                labelAt={0.8}
                axis={trayRunsEastWest(plan, t) ? 'x' : 'y'}
                placement={labelPlacements.get(t.id)}
                overhead
                cursor={t.floating ? axisResizeCursor(rotation, 'y') : 'move'}
                selected={selectedIds.has(t.id)}
                onPointerDown={(e) => onStartDrag('tray', t.id, e)}
              />
            </g>
          )
        );
      })}
    </>
  );
});

export function LayoutCanvas({
  ref,
  lib,
  designs,
  layout: stored,
  derived: derivedProp,
  zoom,
  forExport = false,
  coloId,
  editor,
  selection,
  onSelect,
  crossSides,
  hidden = NONE_HIDDEN,
  onDropRack,
}: Props) {
  const [traceTip, setTraceTip] = useState<{ text: string; x: number; y: number }>();
  const internalDerived = useLayoutDerived(lib, designs, derivedProp ? undefined : stored);
  const storedDerived = derivedProp ?? internalDerived!;

  const drag = useDragMove(lib, designs, stored, editor, coloId, storedDerived.index.byId);
  const layout = drag.preview();

  const previewDerivedRef = useRef<LayoutDerived | undefined>(undefined);
  const liveDerived = (() => {
    if (layout === stored) {
      previewDerivedRef.current = undefined;
      return storedDerived;
    }
    const next = buildLayoutDerived(lib, designs, layout, previewDerivedRef.current ?? storedDerived);
    previewDerivedRef.current = next;
    return next;
  })();

  const fallbackColo = useMemo(() => newColo(), []);
  const colo = findColo(layout, coloId) ?? fallbackColo;
  const coloDerived = liveDerived.colosById.get(colo.id);
  const fallbackPlan = useMemo<FloorPlan | undefined>(
    () => (coloDerived ? undefined : computeFloorPlan(colo)),
    [coloDerived, colo],
  );
  const plan: FloorPlan = coloDerived ? coloDerived.plan : fallbackPlan!;
  const aisleById = coloDerived ? coloDerived.aisleById : EMPTY_AISLE_MAP;
  const rowById = coloDerived ? coloDerived.rowMapById : EMPTY_ROW_MAP;
  const duplicateNames = coloDerived ? coloDerived.duplicateNames : EMPTY_DUP_NAMES;
  const feedLoads = coloDerived ? coloDerived.feedLoads : EMPTY_FACILITY_LOADS;

  const [hover, setHover] = useState<{ id: string; box: DOMRect }>();
  const { widthMm, depthMm } = colo.room;
  const ws = colo.whitespace;
  const wsOut = rectOutsideRoom(colo.room, ws);
  const rotation = layout.viewRotation ?? 0;
  const view = viewSize(rotation, widthMm, depthMm);
  const pxPerMm = PX_PER_MM;
  const lowZoom = !forExport && zoom !== undefined && zoom <= LOD_ZOOM_THRESHOLD;

  const prevInfraServedRef = useRef<{
    served: { infraId: string; role: 'power' | 'cdu' | 'chiller' | 'it'; ids: ReadonlySet<string> };
    rowIds: ReadonlySet<string>;
  }>(undefined);

  const selectedInfraServed = useMemo(() => {
    const selInfra =
      selection?.kind === 'assignment' && selection.ids.length === 1
        ? liveDerived.index.byId.get(selection.ids[0]!)
        : undefined;
    if (!selInfra) return undefined;
    const selRole = liveDerived.roleByDesign.get(selInfra.designId) ?? 'it';
    if (selRole === 'it') return undefined;
    const served = servedRacks(lib, designs, layout, selInfra, liveDerived.index);
    const ids = new Set(served.map((x) => x.id));
    const rowIds = new Set(served.map((x) => x.rowId));
    const prev = prevInfraServedRef.current;
    if (
      prev &&
      prev.served.infraId === selInfra.id &&
      prev.served.role === selRole &&
      sameSet(prev.served.ids, ids) &&
      sameSet(prev.rowIds, rowIds)
    ) {
      return prev;
    }
    const next = {
      served: {
        infraId: selInfra.id,
        role: selRole,
        ids,
      },
      rowIds,
    };
    prevInfraServedRef.current = next;
    return next;
  }, [lib, designs, layout, liveDerived.index, liveDerived.roleByDesign, selection]);

  const touchedSelectionRows = useMemo((): ReadonlySet<string> => {
    if (!selection) return EMPTY_STRING_SET;
    if (selection.kind === 'row') return new Set(selection.ids);
    if (selection.kind === 'tile') return new Set(selection.tiles.map((t) => t.rowId));
    if (selection.kind === 'assignment') {
      const rows = new Set<string>();
      for (const id of selection.ids) {
        const a = liveDerived.index.byId.get(id);
        if (a) rows.add(a.rowId);
      }
      return rows;
    }
    return EMPTY_STRING_SET;
  }, [selection, liveDerived.index.byId]);

  const selectedDoorIds = useMemo(
    () => (selection?.kind === 'door' ? new Set(selection.ids) : EMPTY_STRING_SET),
    [selection],
  );
  const selectedFacilityIds = useMemo(
    () => (selection?.kind === 'facility' ? new Set(selection.ids) : EMPTY_STRING_SET),
    [selection],
  );
  const selectedAisleIds = useMemo(
    () => (selection?.kind === 'aisle' ? new Set(selection.ids) : EMPTY_STRING_SET),
    [selection],
  );
  const selectedTrayIds = useMemo(
    () => (selection?.kind === 'tray' ? new Set(selection.ids) : EMPTY_STRING_SET),
    [selection],
  );
  const feedHighlightIds = useMemo(
    () =>
      selection && (selection.kind === 'facility' || selection.kind === 'row' || selection.kind === 'aisle')
        ? new Set(selection.ids)
        : EMPTY_STRING_SET,
    [selection],
  );

  const ctxRef = useRef({ selection, onSelect, onDropRack, drag });
  ctxRef.current = { selection, onSelect, onDropRack, drag };
  const pendingNarrowRef = useRef<
    { kind: ElementKind | 'assignment'; id: string; pointerId?: number } | undefined
  >(undefined);

  const startItemPress = useCallback((kind: DragKind, id: string, e: PointerEvent<SVGElement>) => {
    e.stopPropagation();
    if (e.button !== undefined && e.button !== 0) return;
    const { selection: curSel, onSelect: curOnSelect, drag: curDrag } = ctxRef.current;
    const additive = e.ctrlKey || e.metaKey || e.shiftKey;
    const sel: ElementKind | 'assignment' = kind === 'aisle-width' ? 'aisle' : kind;
    let next = curSel;
    if (additive || !isSelected(curSel, sel, id)) {
      pendingNarrowRef.current = undefined;
      next = clickSelect(curSel, sel, id, additive);
      curOnSelect(next);
    } else if (curSel && 'ids' in curSel && curSel.ids.length > 1) {
      pendingNarrowRef.current = { kind: sel, id, pointerId: e.pointerId };
    } else {
      pendingNarrowRef.current = undefined;
    }
    setHover(undefined);
    if (isSelected(next, sel, id)) {
      curDrag.start(kind, id, next && 'ids' in next ? next.ids : [id])(e);
    }
  }, []);

  const handleElementDrag = startItemPress;
  const handleRowHeaderDown = useCallback(
    (rowId: string, e: PointerEvent<SVGElement>) => {
      startItemPress('row', rowId, e);
    },
    [startItemPress],
  );
  const handleTileClick = useCallback((rowId: string, tile: number, mods: { toggle: boolean; range: boolean }) => {
    const { selection: curSel, onSelect: curOnSelect } = ctxRef.current;
    curOnSelect(clickTile(curSel, rowId, tile, mods));
  }, []);
  /** Press on a rack: select it (Ctrl/Shift adds or removes; pressing a selected one keeps the selection while dragging, or narrows to it on plain click). */
  const handleRackDown = useCallback(
    (id: string, e: PointerEvent<SVGElement>) => {
      startItemPress('assignment', id, e);
    },
    [startItemPress],
  );
  const handlePointerDownCapture = useCallback((e: PointerEvent<SVGSVGElement>) => {
    if ((e.button === undefined || e.button === 0) && !ctxRef.current.drag.dragging) {
      pendingNarrowRef.current = undefined;
    }
  }, []);
  const handlePointerUp = useCallback((e: PointerEvent<SVGSVGElement>) => {
    const { onSelect: curOnSelect, drag: curDrag } = ctxRef.current;
    const pending = pendingNarrowRef.current;
    if (pending && pending.pointerId !== undefined && e.pointerId !== undefined && e.pointerId !== pending.pointerId) {
      curDrag.end(e);
      return;
    }
    pendingNarrowRef.current = undefined;
    const dragged = curDrag.end(e);
    if (!dragged && pending && !(e.ctrlKey || e.metaKey || e.shiftKey)) {
      curOnSelect(singleSelection(pending.kind, pending.id));
    }
  }, []);
  const handlePointerCancel = useCallback((e: PointerEvent<SVGSVGElement>) => {
    const pending = pendingNarrowRef.current;
    if (!pending || pending.pointerId === undefined || e.pointerId === undefined || e.pointerId === pending.pointerId) {
      pendingNarrowRef.current = undefined;
    }
    ctxRef.current.drag.cancel(e);
  }, []);
  const handleRackHover = useCallback((id: string | undefined, box?: DOMRect) => {
    setHover((prev) => {
      if (!id || !box) return prev ? undefined : prev;
      if (prev?.id === id) return prev;
      return { id, box };
    });
  }, []);
  const handleDropRack = useCallback((designId: string, tile: TileRef) => {
    ctxRef.current.onDropRack?.(designId, tile);
  }, []);
  const handleRowSelect = useCallback((sel: LayoutSelection | undefined) => {
    ctxRef.current.onSelect(sel);
  }, []);
  const handleTraceHover = useCallback((text: string | undefined, e?: { clientX: number; clientY: number }) => {
    setTraceTip(text && e ? { text, x: e.clientX, y: e.clientY } : undefined);
  }, []);

  const ghost = (id: string) => (drag.dragging?.id === id ? 0.6 : 1);
  const rackProblem = drag.rackProblem();
  const highlightIds = useMemo(() => crossSides?.filter((x): x is string => !!x), [crossSides]);
  const sideBadges = (() => {
    if (!crossSides) return [];
    const byId = new Map<string, ('A' | 'B')[]>();
    crossSides.forEach((id, i) => {
      if (!id) return;
      const lbl = i === 0 ? 'A' : 'B';
      const prev = byId.get(id) ?? [];
      if (!prev.includes(lbl)) prev.push(lbl);
      byId.set(id, prev);
    });
    return [...byId.entries()].map(([id, labels]) => ({ id, label: labels.join('/') }));
  })();
  const hovered = hover && !drag.dragging && !crossSides && liveDerived.index.byId.get(hover.id);
  const showHeader = !hidden.has('row-labels');
  const hideTrays = hidden.has('trays');
  const hideFloatingTrays = hidden.has('floating-trays');
  const visibleTrays = useMemo(
    () => colo.trays.filter((t) => !(t.floating ? hideFloatingTrays : hideTrays)),
    [colo.trays, hideFloatingTrays, hideTrays],
  );
  const areaLabels = useMemo(() => {
    const rackRects = [];
    if (visibleTrays.some((t) => t.floating)) {
      for (const b of plan.bands) {
        if (b.kind !== 'row') continue;
        const row = rowById.get(b.id);
        if (!row) continue;
        const list = liveDerived.index.byRow.get(row.id);
        if (!list?.length) continue;
        for (const a of list) {
          const width = liveDerived.designWidths.get(a.designId) ?? tileWidthOf(lib, designs(a.designId));
          rackRects.push(tileRect(b.rect, row, a.startTile, width));
        }
      }
    }
    return planAreaLabels({ plan, aisleById, trays: visibleTrays, rackRects });
  }, [plan, aisleById, visibleTrays, rowById, liveDerived.index.byRow, liveDerived.designWidths, lib, designs]);

  return (
    <>
      <svg
        ref={ref}
        viewBox={`${-PAD} ${-PAD} ${view.w + PAD * 2} ${view.h + PAD * 2}`}
        width={(view.w + PAD * 2) * pxPerMm}
        className="drawing"
        onPointerDownCapture={handlePointerDownCapture}
        onPointerMove={drag.move}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
      >
        <rect x={-PAD} y={-PAD} width={view.w + PAD * 2} height={view.h + PAD * 2} fill={paint.paper} onClick={() => onSelect(undefined)} />
        <text x={0} y={-PAD / 2} fontSize={300} fontWeight={700} fill={paint.ink}>
          {layout.colos.length > 1 ? `${layout.name} › ${colo.name}` : layout.name}
        </text>
        {/* North arrow points to where north is in the rotated view. */}
        <NorthCompass x={view.w - 250} y={-PAD / 2 - 80} rotation={rotation} />
        <ViewRotationContext.Provider value={rotation}>
          <g data-plan="" transform={planTransform(rotation, widthMm, depthMm) || undefined}>
            <rect
              x={0}
              y={0}
              width={widthMm}
              height={depthMm}
              fill={paint.slot}
              stroke={paint.ink}
              strokeWidth={40}
              onClick={() => onSelect(undefined)}
            />
            <rect
              x={ws.x}
              y={ws.y}
              width={ws.widthMm}
              height={ws.depthMm}
              fill="none"
              stroke={wsOut ? paint.danger : paint.inkMuted}
              strokeWidth={30}
              strokeDasharray="200 120"
              pointerEvents="none"
            />
            <text
              x={ws.x + 80}
              y={ws.y + ws.depthMm + 260}
              fontSize={200}
              fill={wsOut ? paint.danger : paint.inkMuted}
              pointerEvents="none"
              transform={labelTransform(rotation, ws.x + 80, ws.y + ws.depthMm + 260, 'along', 0)}
            >
              {`Rack area ${ws.widthMm / 1000} × ${ws.depthMm / 1000} m · used ${plan.usedWidthMm / 1000} m`}
            </text>
            <DoorArrowDefs />
            <DoorsLayer
              colo={colo}
              doors={colo.doors}
              selectedIds={selectedDoorIds}
              draggingId={drag.dragging?.id}
              onStartDrag={handleElementDrag}
            />
            <FacilitiesLayer
              lib={lib}
              facilities={colo.facilities}
              selectedIds={selectedFacilityIds}
              draggingId={drag.dragging?.id}
              onStartDrag={handleElementDrag}
            />
            <AislesLayer
              plan={plan}
              aisleById={aisleById}
              rotation={rotation}
              labelPlacements={areaLabels.aisles}
              selectedIds={selectedAisleIds}
              draggingId={drag.dragging?.id}
              forExport={forExport}
              onStartDrag={handleElementDrag}
            />
            {plan.bands.filter((b) => b.kind === 'row').map((b) => {
              const r = rowById.get(b.id) ?? colo.rows.find((item) => item.id === b.id)!;
              const rowSelection = touchedSelectionRows.has(r.id) ? selection : undefined;
              const rowInfraServed =
                selectedInfraServed && selectedInfraServed.rowIds.has(r.id)
                  ? selectedInfraServed.served
                  : NONE_INFRA_SERVED;
              const rowPowerW = liveDerived.rowsById.get(r.id)?.typicalW ?? 0;
              return (
                <g key={r.id} opacity={ghost(r.id)}>
                  <MemoRowDrawing
                    lib={lib}
                    designs={designs}
                    colo={colo}
                    row={r}
                    rect={b.rect}
                    powerW={rowPowerW}
                    showHeader={showHeader}
                    lowZoom={lowZoom}
                    rowAssignments={liveDerived.index.byRow.get(r.id) ?? EMPTY_ASSIGNMENTS}
                    itDesignIndex={liveDerived.itDesignIndex}
                    roleByDesign={liveDerived.roleByDesign}
                    crossPowerSplitMap={liveDerived.crossPowerSplitMap}
                    designMetrics={liveDerived.designMetrics}
                    designCableWarnings={liveDerived.designCableWarnings}
                    designWidths={liveDerived.designWidths}
                    selectedInfraServed={rowInfraServed}
                    duplicateNames={duplicateNames}
                    selection={rowSelection}
                    onSelect={handleRowSelect}
                    onRowHeaderPointerDown={handleRowHeaderDown}
                    onTileClick={handleTileClick}
                    onRackPointerDown={handleRackDown}
                    onDropRack={onDropRack ? handleDropRack : undefined}
                    onRackHover={handleRackHover}
                  />
                </g>
              );
            })}
            <MemoFeedLines colo={colo} plan={plan} loads={feedLoads} highlightedIds={feedHighlightIds} showHeader={showHeader} />
            <TraysLayer
              trays={visibleTrays}
              plan={plan}
              rotation={rotation}
              labelPlacements={areaLabels.trays}
              selectedIds={selectedTrayIds}
              draggingId={drag.dragging?.id}
              onStartDrag={handleElementDrag}
            />
            {!hidden.has('cables') && Boolean(layout.crossCables?.length) && (
              <MemoCrossTraces
                lib={lib}
                designs={designs}
                layout={layout}
                coloId={colo.id}
                plan={plan}
                highlight={highlightIds}
                forExport={forExport}
                onHover={handleTraceHover}
              />
            )}
            {sideBadges.map(({ id, label }) => {
              const a = liveDerived.index.byId.get(id);
              const row = a ? rowById.get(a.rowId) : undefined;
              const rr = a && row && plan.rects.get(row.id);
              if (!a || !row || !rr) return null;
              const width = liveDerived.designWidths.get(a.designId) ?? tileWidthOf(lib, designs(a.designId));
              const t = tileRect(rr, row, a.startTile, width);
              const fontSize = label.length > 1 ? 260 : 420;
              const textY = t.y + t.depthMm / 2 + (label.length > 1 ? 95 : 150);
              return (
                <g key={id} pointerEvents="none">
                  <rect x={t.x} y={t.y} width={t.widthMm} height={t.depthMm} fill="none" stroke={paint.ink} strokeWidth={90} />
                  {/* Badge in ink with paper text: reads on any rack fill (racks are drawn in the accent colour). */}
                  <circle cx={t.x + t.widthMm / 2} cy={t.y + t.depthMm / 2} r={360} fill={paint.ink} stroke={paint.paper} strokeWidth={60} />
                  <text
                    x={t.x + t.widthMm / 2}
                    y={textY}
                    fontSize={fontSize}
                    fontWeight={800}
                    textAnchor="middle"
                    fill={paint.paper}
                    transform={labelTransform(rotation, t.x + t.widthMm / 2, textY, 'upright')}
                  >
                    {label}
                  </text>
                </g>
              );
            })}
          </g>
        </ViewRotationContext.Provider>
        {rackProblem && (
          <text x={0} y={-PAD / 2 + 300} fontSize={220} fontWeight={700} fill={paint.danger} pointerEvents="none">
            {`Cannot move here — ${rackProblem}`}
          </text>
        )}
      </svg>
      {hovered && <RackTooltip lines={rackSummary(lib, designs, hovered, layout, liveDerived)} anchor={hover.box} />}
      {traceTip && !hovered && <RackTooltip lines={[traceTip.text]} anchor={new DOMRect(traceTip.x, traceTip.y, 0, 0)} />}
    </>
  );
}
