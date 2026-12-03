import { useEffect, useMemo, useRef, useState, type PointerEvent, type Ref } from 'react';
import type { Library } from '../../domain/library/library';
import { coloOverlaps, moveColos } from '../../domain/layout/colos';
import { coloPairTraces, type ColoPairTrace, type Pt } from '../../domain/layout/cross-cables';
import { computeColoFloorPlans } from '../../domain/layout/floor-plan';
import { computeDcMetrics, type ColoMetrics } from '../../domain/layout/metrics';
import { formatTiles, type DesignLookup } from '../../domain/layout/tiles';
import type { Colo, DcLayout } from '../../domain/layout/types';
import { labelTransform, planTransform, screenBox, viewSize } from '../../domain/layout/view-rotation';
import { toSvgPoint } from '../../io/svg-point';
import { paint } from '../../theme/paint';
import { TRACE_COLORS } from './cross-traces';
import type { LayoutViewItem } from './layout-view';
import { RackTooltip } from './rack-tooltip';
import type { LayoutEditor } from './use-layout-editor';

const NONE_HIDDEN: ReadonlySet<LayoutViewItem> = new Set();
const LINE_PX = 2.6;
/** Viewport pointer movement threshold (px) before a press becomes a drag, so small click jitter still opens floor plans. */
const DRAG_START_PX = 4;

export function formatColoKw(kw: number): string {
  const rounded = Math.abs(kw - Math.round(kw)) < 1e-9 ? Math.round(kw) : kw;
  return Number.isInteger(rounded)
    ? rounded.toLocaleString('en-US')
    : rounded.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

interface DcDragState {
  ids: readonly string[];
  narrowToId?: string;
  pointerId?: number;
  captureEl: SVGElement;
  clientX0: number;
  clientY0: number;
  x0: number;
  y0: number;
  x: number;
  y: number;
  moved: boolean;
}

interface Props {
  ref?: Ref<SVGSVGElement>;
  lib: Library;
  designs: DesignLookup;
  layout: DcLayout;
  metrics?: ReturnType<typeof computeDcMetrics>;
  editor: LayoutEditor;
  selectedColoIds: readonly string[];
  onSelectColos(ids: string[]): void;
  onOpenColo(coloId: string): void;
  hidden?: ReadonlySet<LayoutViewItem>;
}

function computeDcWorldBounds(colos: readonly Colo[], extraTraces: readonly ColoPairTrace[]): {
  x: number;
  y: number;
  widthMm: number;
  depthMm: number;
} {
  if (colos.length === 0) {
    return { x: 0, y: 0, widthMm: 20000, depthMm: 16000 };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const c of colos) {
    if (c.x < minX) minX = c.x;
    if (c.y < minY) minY = c.y;
    if (c.x + c.room.widthMm > maxX) maxX = c.x + c.room.widthMm;
    if (c.y + c.room.depthMm > maxY) maxY = c.y + c.room.depthMm;
  }
  for (const t of extraTraces) {
    for (const p of t.points) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
  }
  return {
    x: minX,
    y: minY,
    widthMm: Math.max(2000, maxX - minX),
    depthMm: Math.max(2000, maxY - minY),
  };
}

function longestSegmentMidpoint(points: readonly Pt[]): Pt {
  if (points.length === 0) return { x: 0, y: 0 };
  if (points.length === 1) return points[0]!;
  let bestIdx = 1;
  let bestLen = -1;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!;
    const b = points[i]!;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len > bestLen) {
      bestLen = len;
      bestIdx = i;
    }
  }
  const p0 = points[bestIdx - 1]!;
  const p1 = points[bestIdx]!;
  return { x: (p0.x + p1.x) / 2, y: (p0.y + p1.y) / 2 };
}

function resolveDcWorldPoint(
  svg: SVGSVGElement,
  clientX: number,
  clientY: number,
  pxPerMm: number,
  rotation: 0 | 90 | 180 | 270,
): Pt {
  const worldEl = (svg.querySelector('[data-dc-world]') as SVGGraphicsElement | null) ?? svg;
  if (worldEl.getScreenCTM()) {
    return toSvgPoint(worldEl, clientX, clientY);
  }
  // Fallback for synthetic headless/unit-test DOM nodes where `getScreenCTM()` returns `null`.
  const mx = clientX / pxPerMm;
  const my = clientY / pxPerMm;
  switch (rotation) {
    case 90:
      return { x: my, y: -mx };
    case 180:
      return { x: -mx, y: -my };
    case 270:
      return { x: -my, y: mx };
    default:
      return { x: mx, y: my };
  }
}

export function DcCanvas({
  ref,
  lib,
  designs,
  layout: stored,
  metrics: metricsProp,
  editor,
  selectedColoIds,
  onSelectColos,
  onOpenColo,
  hidden = NONE_HIDDEN,
}: Props) {
  const pressRef = useRef<DcDragState | undefined>(undefined);
  const draggedRef = useRef(false);
  const clearDraggedTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [drag, setDrag] = useState<DcDragState>();
  const [cableTip, setCableTip] = useState<{ text: string; x: number; y: number }>();

  useEffect(
    () => () => {
      if (clearDraggedTimerRef.current !== undefined) {
        clearTimeout(clearDraggedTimerRef.current);
        clearDraggedTimerRef.current = undefined;
      }
    },
    [],
  );

  const coloPlans = useMemo(() => computeColoFloorPlans(stored), [stored.colos]);
  const populatedRowIds = useMemo(
    () => new Set(stored.assignments.map((a) => a.rowId)),
    [stored.assignments],
  );
  const baseMetrics = useMemo(
    () => metricsProp ?? computeDcMetrics(lib, designs, stored),
    [metricsProp, lib, designs, stored],
  );
  const coloMetricsById = useMemo(
    () => new Map<string, ColoMetrics>(baseMetrics.colos.map((c) => [c.coloId, c])),
    [baseMetrics.colos],
  );
  const basePairTraces = useMemo(
    () => coloPairTraces(lib, designs, stored, coloPlans),
    [lib, designs, stored, coloPlans],
  );

  const previewLayout: DcLayout = useMemo(() => {
    if (!drag?.moved) return stored;
    const dx = drag.x - drag.x0;
    const dy = drag.y - drag.y0;
    const movingSet = new Set(drag.ids);
    const moves = stored.colos
      .filter((c) => movingSet.has(c.id))
      .map((c) => ({ id: c.id, x: c.x + dx, y: c.y + dy }));
    return moveColos(stored, moves);
  }, [stored, drag]);

  const liveOverlaps = useMemo(() => coloOverlaps(previewLayout), [previewLayout]);
  const livePairTraces = useMemo(
    () => (drag?.moved ? coloPairTraces(lib, designs, previewLayout, coloPlans) : basePairTraces),
    [drag?.moved, lib, designs, previewLayout, coloPlans, basePairTraces],
  );

  // Keep world bounds anchored to `stored` while dragging so `[data-dc-world]`'s screen CTM never shifts mid-drag.
  const worldBounds = useMemo(
    () => computeDcWorldBounds(stored.colos, basePairTraces),
    [stored.colos, basePairTraces],
  );

  const rotation = stored.viewRotation ?? 0;
  const view = viewSize(rotation, worldBounds.widthMm, worldBounds.depthMm);
  const pad = Math.max(2200, Math.round(Math.max(view.w, view.h) * 0.055));
  const totalW = view.w + pad * 2;
  const totalH = view.h + pad * 2;
  const pxPerMm = Math.min(0.045, Math.max(0.0025, 980 / Math.max(1, totalW)));

  const headerFont = Math.round(15 / pxPerMm);
  const northScale = Math.max(1, Math.round(1 / (pxPerMm * 25)));
  const selectedSet = useMemo(() => new Set(selectedColoIds), [selectedColoIds]);
  const draggingSet = useMemo(
    () => (drag?.moved ? new Set(drag.ids) : undefined),
    [drag],
  );

  const handleColoPointerDown = (coloId: string, e: PointerEvent<SVGElement>) => {
    e.stopPropagation();
    if (e.button !== undefined && e.button !== 0) return;
    if (clearDraggedTimerRef.current !== undefined) {
      clearTimeout(clearDraggedTimerRef.current);
      clearDraggedTimerRef.current = undefined;
    }
    draggedRef.current = false;
    const additive = e.ctrlKey || e.metaKey || e.shiftKey;
    let nextSel: string[];
    let narrowToId: string | undefined;
    if (additive) {
      nextSel = selectedSet.has(coloId)
        ? selectedColoIds.filter((id) => id !== coloId)
        : [...selectedColoIds, coloId];
      onSelectColos(nextSel);
    } else if (selectedSet.has(coloId)) {
      nextSel = [...selectedColoIds];
      if (selectedColoIds.length > 1) {
        narrowToId = coloId;
      }
    } else {
      nextSel = [coloId];
      onSelectColos(nextSel);
    }
    setCableTip(undefined);
    if (!nextSel.includes(coloId)) return;
    const captureEl = e.currentTarget;
    const svg = captureEl.closest('svg') as SVGSVGElement | null;
    if (!svg) {
      if (narrowToId) onSelectColos([narrowToId]);
      return;
    }
    const pt = resolveDcWorldPoint(svg, e.clientX, e.clientY, pxPerMm, rotation);
    try {
      captureEl.setPointerCapture?.(e.pointerId);
    } catch {
      // Synthetic pointer events in tests may not have an active pointerId.
    }
    pressRef.current = {
      ids: nextSel,
      narrowToId,
      pointerId: e.pointerId,
      captureEl,
      clientX0: e.clientX,
      clientY0: e.clientY,
      x0: pt.x,
      y0: pt.y,
      x: pt.x,
      y: pt.y,
      moved: false,
    };
  };

  const handlePointerMove = (e: PointerEvent<SVGSVGElement>) => {
    const cur = pressRef.current;
    if (!cur) return;
    if (cur.pointerId !== undefined && e.pointerId !== undefined && e.pointerId !== cur.pointerId) return;
    const pt = resolveDcWorldPoint(e.currentTarget, e.clientX, e.clientY, pxPerMm, rotation);
    const moved = cur.moved || Math.hypot(e.clientX - cur.clientX0, e.clientY - cur.clientY0) > DRAG_START_PX;
    const next: DcDragState = { ...cur, x: pt.x, y: pt.y, moved };
    pressRef.current = next;
    if (moved) setDrag(next);
  };

  const handlePointerUp = (e: PointerEvent<SVGSVGElement>) => {
    const d = pressRef.current;
    if (!d) return;
    if (d.pointerId !== undefined && e.pointerId !== undefined && e.pointerId !== d.pointerId) return;
    pressRef.current = undefined;
    if (!d.moved) {
      if (d.narrowToId && !(e.ctrlKey || e.metaKey || e.shiftKey)) {
        onSelectColos([d.narrowToId]);
      }
      return;
    }
    setDrag(undefined);
    draggedRef.current = true;
    clearDraggedTimerRef.current = setTimeout(() => {
      draggedRef.current = false;
      clearDraggedTimerRef.current = undefined;
    }, 0);
    const dx = d.x - d.x0;
    const dy = d.y - d.y0;
    const movingSet = new Set(d.ids);
    const moves = stored.colos
      .filter((c) => movingSet.has(c.id))
      .map((c) => ({ id: c.id, x: c.x + dx, y: c.y + dy }));
    editor.moveColos(moves);
  };

  const handlePointerCancel = (e: PointerEvent<SVGSVGElement>) => {
    const d = pressRef.current;
    if (!d) return;
    if (d.pointerId !== undefined && e.pointerId !== undefined && e.pointerId !== d.pointerId) return;
    pressRef.current = undefined;
    draggedRef.current = false;
    try {
      if (d.pointerId !== undefined && d.captureEl.hasPointerCapture?.(d.pointerId)) {
        d.captureEl.releasePointerCapture(d.pointerId);
      }
    } catch {
      // Synthetic pointer events in tests may not have an active pointerId.
    }
    if (d.moved) setDrag(undefined);
  };

  const dotRadius = Math.round(3.5 / pxPerMm);
  const badgeFont = Math.round(11 / pxPerMm);
  const hitStrokeMm = Math.round(10 / pxPerMm);

  return (
    <>
      <svg
        ref={ref}
        data-dc-plan=""
        viewBox={`${-pad} ${-pad} ${totalW} ${totalH}`}
        width={totalW * pxPerMm}
        className="drawing"
        onPointerDownCapture={(e) => {
          if ((e.button === undefined || e.button === 0) && !pressRef.current?.moved) {
            pressRef.current = undefined;
          }
        }}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
      >
        <rect
          x={-pad}
          y={-pad}
          width={totalW}
          height={totalH}
          fill={paint.paper}
          onClick={() => {
            if (!draggedRef.current) onSelectColos([]);
          }}
        />
        <text x={0} y={-pad * 0.42} fontSize={headerFont} fontWeight={700} fill={paint.ink}>
          {stored.name}
        </text>
        <g transform={`translate(${view.w - 250 * northScale} ${-pad * 0.48}) scale(${northScale}) rotate(${-rotation})`}>
          <path d="M0,-200 L90,60 L0,10 L-90,60 Z" fill={paint.ink} />
          <text
            y={230}
            fontSize={200}
            textAnchor="middle"
            fill={paint.inkMuted}
            transform={rotation ? `rotate(${rotation} 0 160)` : undefined}
          >
            N
          </text>
        </g>

        <g data-plan="" transform={planTransform(rotation, worldBounds.widthMm, worldBounds.depthMm) || undefined}>
          <g
            data-dc-world=""
            transform={
              worldBounds.x !== 0 || worldBounds.y !== 0
                ? `translate(${-worldBounds.x} ${-worldBounds.y})`
                : undefined
            }
          >
            {previewLayout.colos.length === 0 && (
              <text
                x={worldBounds.widthMm / 2}
                y={worldBounds.depthMm / 2}
                fontSize={headerFont}
                textAnchor="middle"
                dominantBaseline="middle"
                fill={paint.inkMuted}
                transform={labelTransform(rotation, worldBounds.widthMm / 2, worldBounds.depthMm / 2, 'upright')}
              >
                No colos yet — click + Colo to add one.
              </text>
            )}

            {previewLayout.colos.map((colo) => {
              const cm = coloMetricsById.get(colo.id);
              const plan = coloPlans.get(colo.id);
              const overBudget = Boolean(cm && cm.budgetW !== undefined && cm.typicalW > cm.budgetW);
              const overlapping = liveOverlaps.ids.has(colo.id);
              const isAlert = overBudget || overlapping;
              const selected = selectedSet.has(colo.id);
              const isDragging = Boolean(draggingSet?.has(colo.id));

              let emptyRowsPath = '';
              let populatedRowsPath = '';
              if (plan) {
                for (const b of plan.bands) {
                  if (b.kind !== 'row') continue;
                  const rx = colo.x + b.rect.x;
                  const ry = colo.y + b.rect.y;
                  const seg = `M${rx},${ry}h${b.rect.widthMm}v${b.rect.depthMm}h${-b.rect.widthMm}Z`;
                  if (populatedRowIds.has(b.id)) populatedRowsPath += seg;
                  else emptyRowsPath += seg;
                }
              }

              const coloName = colo.name.trim() || colo.id;
              const usedKw = (cm?.typicalW ?? 0) / 1000;
              const powerLine =
                cm?.powerBudgetKw !== undefined
                  ? `${formatColoKw(usedKw)} / ${formatColoKw(cm.powerBudgetKw)} kW`
                  : `${formatColoKw(usedKw)} kW`;
              const rackCount = cm?.rackCount ?? 0;
              const tilesUsed = cm?.tilesUsed ?? 0;
              const totalTiles = cm?.totalTiles ?? 0;
              const racksTilesLine = `${rackCount} ${rackCount === 1 ? 'rack' : 'racks'} · ${formatTiles(tilesUsed)}/${totalTiles} tiles`;

              const cx = colo.x + colo.room.widthMm / 2;
              const cy = colo.y + colo.room.depthMm / 2;
              const sb = screenBox(rotation, colo.room.widthMm, colo.room.depthMm);
              const maxLineLen = Math.max(coloName.length + (isAlert ? 2 : 0), powerLine.length, racksTilesLine.length, 8);
              const titleFont = Math.min(
                Math.round(14 / pxPerMm),
                sb.h * 0.16,
                sb.w / Math.max(6, (coloName.length + 3) * 0.72),
              );
              const subFont = Math.min(
                Math.round(11.2 / pxPerMm),
                titleFont * 0.82,
                sb.h * 0.125,
                sb.w / (maxLineLen * 0.62),
              );
              const cardW = Math.min(
                sb.w * 0.9,
                Math.max(titleFont * (coloName.length + 2.6) * 0.68, subFont * maxLineLen * 0.6 + subFont * 1.6),
              );
              const cardH = Math.min(sb.h * 0.86, titleFont * 1.45 + subFont * 2.9);

              return (
                <g
                  key={colo.id}
                  data-colo-id={colo.id}
                  data-colo-alert={isAlert ? 'true' : undefined}
                  opacity={isDragging ? 0.7 : 1}
                  style={{ cursor: 'move' }}
                  onClick={(e) => e.stopPropagation()}
                  onPointerDown={(e) => handleColoPointerDown(colo.id, e)}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    if ((e.button !== undefined && e.button !== 0) || e.ctrlKey || e.metaKey || e.shiftKey) return;
                    if (draggedRef.current) {
                      draggedRef.current = false;
                      return;
                    }
                    onOpenColo(colo.id);
                  }}
                >
                  <title>{`${coloName} (${powerLine}, ${racksTilesLine}) — drag to move, double-click to open floor plan`}</title>
                  <rect
                    x={colo.x}
                    y={colo.y}
                    width={colo.room.widthMm}
                    height={colo.room.depthMm}
                    rx={Math.min(240, colo.room.widthMm * 0.02)}
                    fill={paint.slot}
                  />
                  {isAlert && (
                    <rect
                      x={colo.x}
                      y={colo.y}
                      width={colo.room.widthMm}
                      height={colo.room.depthMm}
                      rx={Math.min(240, colo.room.widthMm * 0.02)}
                      fill={paint.danger}
                      fillOpacity={0.14}
                      pointerEvents="none"
                    />
                  )}
                  <rect
                    x={colo.x + colo.whitespace.x}
                    y={colo.y + colo.whitespace.y}
                    width={colo.whitespace.widthMm}
                    height={colo.whitespace.depthMm}
                    fill="none"
                    stroke={paint.inkMuted}
                    strokeOpacity={0.28}
                    strokeWidth={1}
                    strokeDasharray="5 4"
                    vectorEffect="non-scaling-stroke"
                    pointerEvents="none"
                  />
                  {emptyRowsPath && (
                    <path
                      d={emptyRowsPath}
                      fill={paint.frame}
                      fillOpacity={0.48}
                      stroke={paint.inkMuted}
                      strokeOpacity={0.35}
                      strokeWidth={0.8}
                      vectorEffect="non-scaling-stroke"
                      pointerEvents="none"
                    />
                  )}
                  {populatedRowsPath && (
                    <path
                      d={populatedRowsPath}
                      fill={paint.accent}
                      fillOpacity={0.22}
                      stroke={paint.accent}
                      strokeOpacity={0.55}
                      strokeWidth={1}
                      vectorEffect="non-scaling-stroke"
                      pointerEvents="none"
                    />
                  )}
                  <rect
                    x={colo.x}
                    y={colo.y}
                    width={colo.room.widthMm}
                    height={colo.room.depthMm}
                    rx={Math.min(240, colo.room.widthMm * 0.02)}
                    fill="none"
                    stroke={isAlert ? paint.danger : selected ? paint.selection : paint.ink}
                    strokeWidth={selected || isAlert ? 2.6 : 1.7}
                    vectorEffect="non-scaling-stroke"
                    pointerEvents="none"
                  />
                  {selected && isAlert && (
                    <rect
                      x={colo.x - Math.round(3 / pxPerMm)}
                      y={colo.y - Math.round(3 / pxPerMm)}
                      width={colo.room.widthMm + Math.round(6 / pxPerMm)}
                      height={colo.room.depthMm + Math.round(6 / pxPerMm)}
                      rx={Math.min(300, colo.room.widthMm * 0.025)}
                      fill="none"
                      stroke={paint.selection}
                      strokeWidth={2}
                      strokeDasharray="6 4"
                      vectorEffect="non-scaling-stroke"
                      pointerEvents="none"
                    />
                  )}

                  <g transform={labelTransform(rotation, cx, cy, 'upright')} pointerEvents="none">
                    <rect
                      x={cx - cardW / 2}
                      y={cy - cardH / 2}
                      width={cardW}
                      height={cardH}
                      rx={Math.min(280, cardH * 0.16)}
                      fill={paint.paper}
                      fillOpacity={0.9}
                      stroke={isAlert ? paint.danger : selected ? paint.selection : paint.border}
                      strokeWidth={1.2}
                      vectorEffect="non-scaling-stroke"
                    />
                    <text
                      x={cx}
                      y={cy - cardH * 0.23}
                      fontSize={titleFont}
                      fontWeight={700}
                      textAnchor="middle"
                      dominantBaseline="middle"
                      fill={isAlert ? paint.danger : paint.ink}
                    >
                      {isAlert ? `⚠ ${coloName}` : coloName}
                    </text>
                    <text
                      x={cx}
                      y={cy + cardH * 0.06}
                      fontSize={subFont}
                      fontWeight={overBudget ? 700 : 600}
                      textAnchor="middle"
                      dominantBaseline="middle"
                      fill={overBudget ? paint.danger : paint.ink}
                    >
                      {powerLine}
                    </text>
                    <text
                      x={cx}
                      y={cy + cardH * 0.32}
                      fontSize={subFont * 0.94}
                      textAnchor="middle"
                      dominantBaseline="middle"
                      fill={paint.inkMuted}
                    >
                      {racksTilesLine}
                    </text>
                  </g>
                </g>
              );
            })}

            {!hidden.has('cables') && livePairTraces.length > 0 && (
              <g data-dc-cables="">
                {livePairTraces.map((pair) => {
                  const pts = pair.points.map((p) => `${p.x},${p.y}`).join(' ');
                  return (
                    <polyline
                      key={`c:${pair.key}`}
                      points={pts}
                      fill="none"
                      stroke={paint.paper}
                      strokeWidth={LINE_PX + 3}
                      vectorEffect="non-scaling-stroke"
                      strokeOpacity={0.92}
                      strokeLinejoin="round"
                      pointerEvents="none"
                    />
                  );
                })}
                {livePairTraces.map((pair, idx) => {
                  const pts = pair.points.map((p) => `${p.x},${p.y}`).join(' ');
                  const color = pair.hasOverLength ? paint.danger : TRACE_COLORS[idx % TRACE_COLORS.length];
                  const firstPt = pair.points[0]!;
                  const lastPt = pair.points[pair.points.length - 1]!;
                  return (
                    <g key={`l:${pair.key}`} pointerEvents="none">
                      <polyline
                        points={pts}
                        fill="none"
                        stroke={color}
                        strokeWidth={LINE_PX}
                        vectorEffect="non-scaling-stroke"
                        strokeLinejoin="round"
                      />
                      <circle
                        cx={firstPt.x}
                        cy={firstPt.y}
                        r={dotRadius}
                        fill={color}
                        stroke={paint.paper}
                        strokeWidth={1.2}
                        vectorEffect="non-scaling-stroke"
                      />
                      <circle
                        cx={lastPt.x}
                        cy={lastPt.y}
                        r={dotRadius}
                        fill={color}
                        stroke={paint.paper}
                        strokeWidth={1.2}
                        vectorEffect="non-scaling-stroke"
                      />
                    </g>
                  );
                })}
                {livePairTraces.map((pair) => {
                  const pts = pair.points.map((p) => `${p.x},${p.y}`).join(' ');
                  const lenText =
                    pair.minLengthM === pair.maxLengthM
                      ? `${pair.minLengthM} m`
                      : `${pair.minLengthM}–${pair.maxLengthM} m`;
                  const tip = `${pair.a.name} ↔ ${pair.b.name}: ${pair.cables} cable${pair.cables === 1 ? '' : 's'}, ${pair.fibers} fibers · ${lenText}${pair.hasOverLength ? ' · ⚠ exceeds max length' : ''}`;
                  return (
                    <polyline
                      key={`h:${pair.key}`}
                      data-export="skip"
                      points={pts}
                      fill="none"
                      stroke="transparent"
                      strokeWidth={hitStrokeMm}
                      onPointerEnter={(e) => setCableTip({ text: tip, x: e.clientX, y: e.clientY })}
                      onPointerMove={(e) => setCableTip({ text: tip, x: e.clientX, y: e.clientY })}
                      onPointerLeave={() => setCableTip(undefined)}
                    />
                  );
                })}
                {livePairTraces.map((pair) => {
                  const mid = longestSegmentMidpoint(pair.points);
                  const label = String(pair.cables);
                  const bw = badgeFont * (0.9 + 0.62 * label.length);
                  const bh = badgeFont * 1.45;
                  const lenText =
                    pair.minLengthM === pair.maxLengthM
                      ? `${pair.minLengthM} m`
                      : `${pair.minLengthM}–${pair.maxLengthM} m`;
                  const tip = `${pair.a.name} ↔ ${pair.b.name}: ${pair.cables} cable${pair.cables === 1 ? '' : 's'}, ${pair.fibers} fibers · ${lenText}${pair.hasOverLength ? ' · ⚠ exceeds max length' : ''}`;
                  return (
                    <g
                      key={`b:${pair.key}`}
                      data-colo-cable-badge={pair.key}
                      transform={labelTransform(rotation, mid.x, mid.y, 'upright')}
                      onPointerEnter={(e) => setCableTip({ text: tip, x: e.clientX, y: e.clientY })}
                      onPointerMove={(e) => setCableTip({ text: tip, x: e.clientX, y: e.clientY })}
                      onPointerLeave={() => setCableTip(undefined)}
                    >
                      <rect
                        x={mid.x - bw / 2}
                        y={mid.y - bh / 2}
                        width={bw}
                        height={bh}
                        rx={bh / 2}
                        fill={pair.hasOverLength ? paint.danger : paint.ink}
                        stroke={paint.paper}
                        strokeWidth={2}
                        vectorEffect="non-scaling-stroke"
                      />
                      <text
                        x={mid.x}
                        y={mid.y + badgeFont * 0.36}
                        fontSize={badgeFont}
                        fontWeight={700}
                        textAnchor="middle"
                        fill={paint.paper}
                      >
                        {label}
                      </text>
                    </g>
                  );
                })}
              </g>
            )}
          </g>
        </g>
      </svg>
      {cableTip && <RackTooltip lines={[cableTip.text]} anchor={new DOMRect(cableTip.x, cableTip.y, 0, 0)} />}
    </>
  );
}
