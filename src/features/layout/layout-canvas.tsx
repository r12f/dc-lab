import { DoorArrowDefs, DoorDrawing } from './door-drawing';
import { MemoFeedLines } from './feed-lines';
import { memo, useCallback, useMemo, useRef, useState, type PointerEvent, type Ref } from 'react';
import type { Library } from '../../domain/library/library';
import { newColo } from '../../domain/layout/factory';
import { findColo, type Aisle, type CableTray, type DcLayout, type RackAssignment } from '../../domain/layout/types';
import type { DesignLookup } from '../../domain/layout/tiles';
import { rackDesignCableWarnings } from '../../domain/design/issues';
import { computeRackMetrics, type RackMetrics } from '../../domain/design/metrics';
import { crossCablePowerSplitByAssignment, type CrossCablePowerDelta } from '../../domain/layout/cross-cables';
import { assignmentRole, buildAssignmentIndex, servedRacks } from '../../domain/layout/infra';
import { computeFacilityLoads, facilityCapacityKw } from '../../domain/layout/facility-load';
import { computeFloorPlan, tileRect, trayRect, trayRunsEastWest, type FloorPlan } from '../../domain/layout/floor-plan';
import { rectOutsideRoom } from '../../domain/layout/geometry';
import { tileWidthOf } from '../../domain/layout/tiles';
import { clickSelect, clickTile, isSelected, type DragKind, type ElementKind, type LayoutSelection } from './selection';
import type { LayoutEditor } from './use-layout-editor';
import { MemoRowDrawing } from './row-drawing';
import { AreaDrawing } from './area-drawing';
import { RackTooltip } from './rack-tooltip';
import { rackSummary } from './rack-summary';
import { useDragMove } from './use-drag-move';
import { AISLE_COLORS, FACILITY_COLORS, TRAY_COLORS } from './layout-colors';
import { paint } from '../../theme/paint';
import { axisResizeCursor, labelTransform, planTransform, viewSize } from '../../domain/layout/view-rotation';
import { ViewRotationContext } from './view-context';
import { MemoCrossTraces } from './cross-traces';
import type { LayoutViewItem } from './layout-view';
import { duplicateColoRowNames, duplicateLayoutNames, type TileRef } from '../../domain/layout/assign';

const NONE_HIDDEN: ReadonlySet<LayoutViewItem> = new Set();
const EMPTY_ASSIGNMENTS: readonly RackAssignment[] = [];
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
const NONE_INFRA_SERVED = { infraId: '', role: 'it' as const, ids: EMPTY_STRING_SET };

interface Props {
  ref?: Ref<SVGSVGElement>;
  lib: Library;
  designs: DesignLookup;
  layout: DcLayout;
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

const PAD = 1200;
/** Drawing scale at 100 % zoom. */
export const PX_PER_MM = 0.1;

/**
 * Room plan in millimetres (1 SVG unit = 1 mm), north up. Draw order (SVG has no z-index):
 * room, rack area, facilities, aisles, rows, then overhead trays on top.
 */
/** Grab width (mm) of an aisle's resize edge. */
const HANDLE_MM = 200;

const AislesLayer = memo(function AislesLayer({
  plan,
  aisleById,
  rotation,
  selectedIds,
  draggingId,
  onStartDrag,
}: {
  plan: FloorPlan;
  aisleById: ReadonlyMap<string, Aisle>;
  rotation: 0 | 90 | 180 | 270;
  selectedIds: ReadonlySet<string>;
  draggingId?: string;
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
              label={`${a.kind}${b.cross ? ' cross' : ''} aisle ${a.widthMm} mm`}
              cursor={b.cross ? 'pointer' : 'move'}
              selected={selectedIds.has(a.id)}
              onPointerDown={(e) => onStartDrag('aisle', a.id, e)}
            />
            {/* Width handle: drag the east edge (cross aisle: south edge) to resize; the plan re-packs live. */}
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
  hideTrays,
  hideFloatingTrays,
  selectedIds,
  draggingId,
  onStartDrag,
}: {
  trays: readonly CableTray[];
  plan: FloorPlan;
  rotation: 0 | 90 | 180 | 270;
  hideTrays: boolean;
  hideFloatingTrays: boolean;
  selectedIds: ReadonlySet<string>;
  draggingId?: string;
  onStartDrag(kind: DragKind, id: string, e: PointerEvent<SVGElement>): void;
}) {
  return (
    <>
      {trays.filter((t) => !(t.floating ? hideFloatingTrays : hideTrays)).map((t) => {
        const rect = trayRect(plan, t);
        return (
          rect && (
            <g key={t.id} opacity={draggingId === t.id ? 0.6 : 1}>
              <AreaDrawing
                rect={rect}
                fill={TRAY_COLORS[t.kind]}
                opacity={0.35}
                label={`${t.kind} tray (${t.floating ? 'floating' : 'overhead'})`}
                dashed
                labelAt={0.8}
                axis={trayRunsEastWest(plan, t) ? 'x' : 'y'}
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

export function LayoutCanvas({ ref, lib, designs, layout: stored, coloId, editor, selection, onSelect, crossSides, hidden = NONE_HIDDEN, onDropRack }: Props) {
  const [traceTip, setTraceTip] = useState<{ text: string; x: number; y: number }>();
  const drag = useDragMove(lib, designs, stored, editor, coloId);
  const layout = drag.preview();
  const colo = findColo(layout, coloId) ?? newColo();
  const [hover, setHover] = useState<{ id: string; box: DOMRect }>();
  const { widthMm, depthMm } = colo.room;
  const ws = colo.whitespace;
  const wsOut = rectOutsideRoom(colo.room, ws);
  const rotation = layout.viewRotation ?? 0;
  const view = viewSize(rotation, widthMm, depthMm);
  // Fixed drawing scale (100 % = 0.1 px/mm); the canvas zoom fits it to the pane (fitKey in the module).
  const pxPerMm = PX_PER_MM;
  const {
    plan,
    assignIndex,
    duplicateNames,
    rowById,
    aisleById,
    itDesignIndex,
    crossPowerSplitMap,
    designMetrics,
    designCableWarnings,
    designWidths,
    rowPower,
    facilityLoads,
  } = useMemo(() => {
    const nextPlan = computeFloorPlan(colo);
    const nextAssignIndex = buildAssignmentIndex(layout);
    const nextDupNames = {
      duplicateRowNames: duplicateColoRowNames(colo),
      duplicateRackLabels: duplicateLayoutNames(layout).duplicateRackLabels,
    };
    const nextRowById = new Map(colo.rows.map((r) => [r.id, r]));
    const nextAisleById = new Map(colo.aisles.map((a) => [a.id, a]));
    const nextCrossPowerSplit: ReadonlyMap<string, CrossCablePowerDelta> = layout.crossCables?.length
      ? crossCablePowerSplitByAssignment(lib, designs, layout)
      : new Map();
    const nextDesignMetrics = new Map<string, RackMetrics>();
    const nextCableWarnings = new Map<string, readonly string[]>();
    const nextWidths = new Map<string, number>();
    const itDesigns = new Set<string>();
    for (const a of layout.assignments) {
      if (!nextDesignMetrics.has(a.designId)) {
        const d = designs(a.designId);
        if (d) {
          nextDesignMetrics.set(a.designId, computeRackMetrics(lib, d));
          nextCableWarnings.set(a.designId, rackDesignCableWarnings(lib, d));
          nextWidths.set(a.designId, tileWidthOf(lib, d));
        }
        if (assignmentRole(lib, designs, a) === 'it') itDesigns.add(a.designId);
      }
    }
    const nextItDesignIndex = new Map([...itDesigns].sort().map((id, idx) => [id, idx]));
    const nextRowPower = new Map<string, number>();
    for (const r of colo.rows) {
      let w = 0;
      for (const a of nextAssignIndex.byRow.get(r.id) ?? EMPTY_ASSIGNMENTS) {
        const rm = nextDesignMetrics.get(a.designId);
        if (rm) w += rm.typicalW + (nextCrossPowerSplit.get(a.id)?.totalW ?? 0);
      }
      nextRowPower.set(r.id, w);
    }
    const nextFacilityLoads = computeFacilityLoads(lib, designs, layout);
    return {
      plan: nextPlan,
      assignIndex: nextAssignIndex,
      duplicateNames: nextDupNames,
      rowById: nextRowById,
      aisleById: nextAisleById,
      itDesignIndex: nextItDesignIndex,
      crossPowerSplitMap: nextCrossPowerSplit,
      designMetrics: nextDesignMetrics,
      designCableWarnings: nextCableWarnings,
      designWidths: nextWidths,
      rowPower: nextRowPower,
      facilityLoads: nextFacilityLoads,
    };
  }, [lib, designs, layout, colo]);

  const selectedInfraServed = useMemo(() => {
    const selInfra =
      selection?.kind === 'assignment' && selection.ids.length === 1
        ? assignIndex.byId.get(selection.ids[0])
        : undefined;
    if (!selInfra) return undefined;
    const selRole = assignmentRole(lib, designs, selInfra);
    if (selRole === 'it') return undefined;
    const served = servedRacks(lib, designs, layout, selInfra, assignIndex);
    return {
      served: {
        infraId: selInfra.id,
        role: selRole,
        ids: new Set(served.map((x) => x.id)),
      },
      rowIds: new Set(served.map((x) => x.rowId)),
    };
  }, [lib, designs, layout, assignIndex, selection]);

  const touchedSelectionRows = useMemo((): ReadonlySet<string> => {
    if (!selection) return EMPTY_STRING_SET;
    if (selection.kind === 'row') return new Set(selection.ids);
    if (selection.kind === 'tile') return new Set(selection.tiles.map((t) => t.rowId));
    if (selection.kind === 'assignment') {
      const rows = new Set<string>();
      for (const id of selection.ids) {
        const a = assignIndex.byId.get(id);
        if (a) rows.add(a.rowId);
      }
      return rows;
    }
    return EMPTY_STRING_SET;
  }, [selection, assignIndex]);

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

  const isSel = (kind: ElementKind, id: string) => isSelected(selection, kind, id);
  // Selection happens on pointer-down: the SVG captures the pointer for dragging, so element clicks never fire.
  const startDrag = (kind: DragKind, id: string) => (e: Parameters<ReturnType<typeof drag.start>>[0]) => {
    e.stopPropagation();
    const additive = e.ctrlKey || e.metaKey || e.shiftKey;
    // Pressing an already-selected element keeps the multi-selection (so it can be dragged).
    const sel = kind === 'aisle-width' ? 'aisle' : kind;
    if (additive || !isSelected(selection, sel, id)) onSelect(clickSelect(selection, sel, id, additive));
    setHover(undefined);
    drag.start(kind, id)(e);
  };
  const handleElementDrag = useCallback((kind: DragKind, id: string, e: PointerEvent<SVGElement>) => {
    e.stopPropagation();
    const { selection: curSel, onSelect: curOnSelect, drag: curDrag } = ctxRef.current;
    const additive = e.ctrlKey || e.metaKey || e.shiftKey;
    const sel = kind === 'aisle-width' ? 'aisle' : kind;
    if (additive || !isSelected(curSel, sel, id)) curOnSelect(clickSelect(curSel, sel, id, additive));
    setHover(undefined);
    curDrag.start(kind, id)(e);
  }, []);
  const handleRowHeaderDown = useCallback((rowId: string, e: PointerEvent<SVGElement>) => {
    e.stopPropagation();
    const { selection: curSel, onSelect: curOnSelect, drag: curDrag } = ctxRef.current;
    const additive = e.ctrlKey || e.metaKey || e.shiftKey;
    if (additive || !isSelected(curSel, 'row', rowId)) curOnSelect(clickSelect(curSel, 'row', rowId, additive));
    setHover(undefined);
    curDrag.start('row', rowId)(e);
  }, []);
  const handleTileClick = useCallback((rowId: string, tile: number, mods: { toggle: boolean; range: boolean }) => {
    const { selection: curSel, onSelect: curOnSelect } = ctxRef.current;
    curOnSelect(clickTile(curSel, rowId, tile, mods));
  }, []);
  /** Press on a rack: select it (Ctrl/Shift adds or removes; pressing a selected one keeps the selection) and drag. */
  const handleRackDown = useCallback((id: string, e: PointerEvent<SVGElement>) => {
    e.stopPropagation();
    const { selection: curSel, onSelect: curOnSelect, drag: curDrag } = ctxRef.current;
    const additive = e.ctrlKey || e.metaKey || e.shiftKey;
    let next = curSel;
    if (additive || !isSelected(curSel, 'assignment', id)) next = clickSelect(curSel, 'assignment', id, additive);
    curOnSelect(next);
    setHover(undefined);
    if (next?.kind === 'assignment' && next.ids.includes(id)) curDrag.start('assignment', id, next.ids)(e);
  }, []);
  const handleRackHover = useCallback((id: string | undefined, box?: DOMRect) => {
    setHover(id && box ? { id, box } : undefined);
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
  const hovered = hover && !drag.dragging && !crossSides && assignIndex.byId.get(hover.id);

  return (
    <>
      <svg ref={ref} viewBox={`${-PAD} ${-PAD} ${view.w + PAD * 2} ${view.h + PAD * 2}`}
        width={(view.w + PAD * 2) * pxPerMm} className="drawing"
        onPointerMove={drag.move} onPointerUp={drag.end}>
        <rect x={-PAD} y={-PAD} width={view.w + PAD * 2} height={view.h + PAD * 2} fill={paint.paper} onClick={() => onSelect(undefined)} />
        <text x={0} y={-PAD / 2} fontSize={300} fontWeight={700} fill={paint.ink}>
          {layout.colos.length > 1 ? `${layout.name} › ${colo.name}` : layout.name}
        </text>
        {/* North arrow points to where north is in the rotated view. */}
        <g transform={`translate(${view.w - 250} ${-PAD / 2 - 80}) rotate(${-rotation})`}>
          <path d="M0,-200 L90,60 L0,10 L-90,60 Z" fill={paint.ink} />
          <text y={230} fontSize={200} textAnchor="middle" fill={paint.inkMuted} transform={rotation ? `rotate(${rotation} 0 160)` : undefined}>N</text>
        </g>
        <ViewRotationContext.Provider value={rotation}>
        <g data-plan="" transform={planTransform(rotation, widthMm, depthMm) || undefined}>
        <rect x={0} y={0} width={widthMm} height={depthMm} fill={paint.slot} stroke={paint.ink} strokeWidth={40}
          onClick={() => onSelect(undefined)} />
        <rect x={ws.x} y={ws.y} width={ws.widthMm} height={ws.depthMm} fill="none" stroke={wsOut ? paint.danger : paint.inkMuted}
          strokeWidth={30} strokeDasharray="200 120" pointerEvents="none" />
        <text x={ws.x + 80} y={ws.y + ws.depthMm + 260} fontSize={200} fill={wsOut ? paint.danger : paint.inkMuted} pointerEvents="none"
          transform={labelTransform(rotation, ws.x + 80, ws.y + ws.depthMm + 260, 'along', 0)}>
          {`Rack area ${ws.widthMm / 1000} × ${ws.depthMm / 1000} m · used ${plan.usedWidthMm / 1000} m`}
        </text>
        <DoorArrowDefs />
        {colo.doors.map((d) => (
          <g key={d.id} opacity={ghost(d.id)}>
            <DoorDrawing colo={colo} door={d} selected={isSel('door', d.id)} onPointerDown={startDrag('door', d.id)} />
          </g>
        ))}
        {colo.facilities.map((f) => (
          <g key={f.id} opacity={ghost(f.id)}>
            <AreaDrawing rect={f} fill={FACILITY_COLORS[f.kind]} opacity={0.45}
              label={`${f.name}${facilityCapacityKw(lib, f) ? ` ${facilityCapacityKw(lib, f)} kW` : ''}`}
              selected={isSel('facility', f.id)}
              onPointerDown={startDrag('facility', f.id)} />
          </g>
        ))}
        <AislesLayer
          plan={plan}
          aisleById={aisleById}
          rotation={rotation}
          selectedIds={selectedAisleIds}
          draggingId={drag.dragging?.id}
          onStartDrag={handleElementDrag}
        />
        {plan.bands.filter((b) => b.kind === 'row').map((b) => {
          const r = rowById.get(b.id)!;
          const rowSelection = touchedSelectionRows.has(r.id) ? selection : undefined;
          const rowInfraServed = selectedInfraServed && selectedInfraServed.rowIds.has(r.id)
            ? selectedInfraServed.served
            : NONE_INFRA_SERVED;
          return (
            <g key={r.id} opacity={ghost(r.id)}>
              <MemoRowDrawing lib={lib} designs={designs} layout={layout} colo={colo} row={r} rect={b.rect} powerW={rowPower.get(r.id) ?? 0} showHeader={!hidden.has('row-labels')}
                rowAssignments={assignIndex.byRow.get(r.id) ?? EMPTY_ASSIGNMENTS} itDesignIndex={itDesignIndex} crossPowerSplitMap={crossPowerSplitMap}
                designMetrics={designMetrics} designCableWarnings={designCableWarnings} designWidths={designWidths}
                selectedInfraServed={rowInfraServed} duplicateNames={duplicateNames}
                selection={rowSelection} onSelect={handleRowSelect}
                onRowHeaderPointerDown={handleRowHeaderDown} onTileClick={handleTileClick}
                onRackPointerDown={handleRackDown} onDropRack={onDropRack ? handleDropRack : undefined}
                onRackHover={handleRackHover} />
            </g>
          );
        })}
        <MemoFeedLines colo={colo} plan={plan} loads={facilityLoads} highlightedIds={feedHighlightIds} />
        <TraysLayer
          trays={colo.trays}
          plan={plan}
          rotation={rotation}
          hideTrays={hidden.has('trays')}
          hideFloatingTrays={hidden.has('floating-trays')}
          selectedIds={selectedTrayIds}
          draggingId={drag.dragging?.id}
          onStartDrag={handleElementDrag}
        />
        {!hidden.has('cables') && <MemoCrossTraces lib={lib} designs={designs} layout={layout} coloId={colo.id} plan={plan} highlight={highlightIds}
          onHover={handleTraceHover} />}
        {sideBadges.map(({ id, label }) => {
          const a = assignIndex.byId.get(id);
          const row = a ? rowById.get(a.rowId) : undefined;
          const rr = a && row && plan.rects.get(row.id);
          if (!a || !row || !rr) return null;
          const t = tileRect(rr, row, a.startTile, tileWidthOf(lib, designs(a.designId)));
          const fontSize = label.length > 1 ? 260 : 420;
          const textY = t.y + t.depthMm / 2 + (label.length > 1 ? 95 : 150);
          return (
            <g key={id} pointerEvents="none">
              <rect x={t.x} y={t.y} width={t.widthMm} height={t.depthMm} fill="none" stroke={paint.ink} strokeWidth={90} />
              {/* Badge in ink with paper text: reads on any rack fill (racks are drawn in the accent colour). */}
              <circle cx={t.x + t.widthMm / 2} cy={t.y + t.depthMm / 2} r={360} fill={paint.ink} stroke={paint.paper} strokeWidth={60} />
              <text x={t.x + t.widthMm / 2} y={textY} fontSize={fontSize} fontWeight={800} textAnchor="middle"
                fill={paint.paper} transform={labelTransform(rotation, t.x + t.widthMm / 2, textY, 'upright')}>
                {label}
              </text>
            </g>
          );
        })}
        </g>
        </ViewRotationContext.Provider>
        {rackProblem && (
          <text x={0} y={-PAD / 2 + 300} fontSize={220} fontWeight={700} fill={paint.danger} pointerEvents="none">{`Cannot move here — ${rackProblem}`}</text>
        )}
      </svg>
      {hovered && <RackTooltip lines={rackSummary(lib, designs, hovered, layout)} anchor={hover.box} />}
      {traceTip && !hovered && <RackTooltip lines={[traceTip.text]} anchor={new DOMRect(traceTip.x, traceTip.y, 0, 0)} />}
    </>
  );
}
