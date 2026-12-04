import { memo } from 'react';
import { displayRowName } from '../../domain/layout/assign';
import { newColo } from '../../domain/layout/factory';
import type { FacilityLoads } from '../../domain/layout/facility-load';
import type { FloorPlan } from '../../domain/layout/floor-plan';
import { findColo, type Colo, type DcLayout, type Facility, type Rect } from '../../domain/layout/types';
import { paint } from '../../theme/paint';
import { FACILITY_COLORS } from './layout-colors';
import { useLabels } from './view-context';

/** Height of the row header box above the tiles (must match row-drawing). */
const HEADER_H = 1040;
const PILL_MIN_W = 720;
const PILL_H = 210;
const PILL_GAP_X = 60;

interface FeedLinkEntry {
  f: Facility;
  target: string;
  rect: Rect;
  south: boolean;
  ty: number;
}

interface PlacedPill {
  x: number;
  y: number;
  halfX: number;
  halfY: number;
}

/**
 * Facility links as dashed lines: PDU -> facing row end (north header when row labels are shown, else row boundary)
 * and cooling unit -> facing hot aisle end, each labelled with an upright non-overlapping computed kW pill.
 */
export function FeedLines({
  colo: coloProp,
  layout,
  plan,
  loads,
  highlight,
  highlightedIds,
  showHeader = true,
}: {
  colo?: Colo;
  layout?: DcLayout;
  plan: FloorPlan;
  loads: FacilityLoads;
  highlight?: (facilityId: string, targetId: string) => boolean;
  highlightedIds?: ReadonlySet<string>;
  /** Whether row label headers are visible (`View -> Row labels`); when false, north PDU links land on `rect.y`. */
  showHeader?: boolean;
}) {
  const colo = coloProp ?? (layout && findColo(layout)) ?? newColo();
  const { rotation } = useLabels();
  const quarterTurn = rotation === 90 || rotation === 270;
  const pillGapY = quarterTurn ? 80 : 90;
  const rowById = new Map(colo.rows.map((r) => [r.id, r]));
  const byEnd = new Map<string, FeedLinkEntry[]>();
  const links: FeedLinkEntry[] = [];

  for (const f of colo.facilities) {
    const rawTargets = f.kind === 'pdu' ? f.rowIds ?? [] : f.kind === 'cooling' ? f.aisleIds ?? [] : [];
    const seen = new Set<string>();
    for (const id of rawTargets) {
      if (seen.has(id)) continue;
      seen.add(id);
      const rect = plan.rects.get(id);
      if (!rect) continue;
      const south = f.y + f.depthMm / 2 > rect.y + rect.depthMm / 2;
      const ty = south
        ? rect.y + rect.depthMm
        : f.kind === 'pdu' && showHeader
          ? rect.y - HEADER_H
          : rect.y;
      const entry: FeedLinkEntry = { f, target: id, rect, south, ty };
      links.push(entry);
      const endKey = `${id}:${south ? 's' : 'n'}`;
      const bucket = byEnd.get(endKey);
      if (bucket) bucket.push(entry);
      else byEnd.set(endKey, [entry]);
    }
  }

  if (links.length === 0) {
    return <g pointerEvents="none" />;
  }

  for (const bucket of byEnd.values()) {
    if (bucket.length > 1) {
      bucket.sort((a, b) => a.f.x + a.f.widthMm / 2 - (b.f.x + b.f.widthMm / 2));
    }
  }

  const prepared = links.map((x) => {
    const into = byEnd.get(`${x.target}:${x.south ? 's' : 'n'}`) ?? [x];
    const k = into.indexOf(x);
    const tx = x.rect.x + (x.rect.widthMm * (k + 1)) / (into.length + 1);
    const kw = loads.facility.get(x.f.id)?.shares.find((s) => s.id === x.target)?.kw ?? 0;
    const label = `${kw.toFixed(1)} kW`;
    const pillW = Math.max(PILL_MIN_W, PILL_MIN_W + (label.length - 7) * 100);
    return { x, tx, kw, label, pillW, ly: 0 };
  });

  const ordered = [...prepared].sort((a, b) => a.tx - b.tx || a.x.ty - b.x.ty);
  const placedPills: PlacedPill[] = [];
  for (const item of ordered) {
    const { x, tx, pillW } = item;
    const halfPlanX = (quarterTurn ? PILL_H : pillW) / 2;
    const halfPlanY = (quarterTurn ? pillW : PILL_H) / 2;
    const dir = x.south ? 1 : -1;
    const baseOffset = halfPlanY + (quarterTurn ? 160 : 335);
    let ly = x.ty + dir * baseOffset;
    for (;;) {
      const hit = placedPills.find(
        (p) =>
          Math.abs(tx - p.x) < halfPlanX + p.halfX + PILL_GAP_X - 1e-6 &&
          Math.abs(ly - p.y) < halfPlanY + p.halfY + pillGapY - 1e-6,
      );
      if (!hit) break;
      ly = hit.y + dir * (hit.halfY + halfPlanY + pillGapY);
    }
    item.ly = ly;
    placedPills.push({ x: tx, y: ly, halfX: halfPlanX, halfY: halfPlanY });
  }

  return (
    <g pointerEvents="none">
      {prepared.map(({ x, tx, ly, kw, label, pillW }) => {
        const { f, south, ty } = x;
        // Leave the facility from the side facing the target end.
        const sy = south
          ? f.y >= ty
            ? f.y
            : f.y + f.depthMm
          : f.y + f.depthMm <= ty
            ? f.y + f.depthMm
            : f.y;
        const padX = Math.min(100, f.widthMm / 2);
        const sx = Math.min(f.x + f.widthMm - padX, Math.max(f.x + padX, tx));
        const hot = highlightedIds
          ? highlightedIds.has(f.id) || highlightedIds.has(x.target)
          : highlight?.(f.id, x.target);
        const my = (sy + ty) / 2;
        const color = f.kind === 'pdu' ? paint.ink : FACILITY_COLORS.cooling;
        const row = f.kind === 'pdu' ? rowById.get(x.target) : undefined;
        const name = f.kind === 'pdu' ? (row ? displayRowName(row, x.target) : x.target) : 'hot aisle';
        return (
          <g key={`${f.id}:${x.target}`}>
            <path
              d={`M${sx},${sy} C${sx},${my} ${tx},${my} ${tx},${ty}`}
              fill="none"
              stroke={color}
              strokeWidth={hot ? 70 : 40}
              strokeOpacity={hot ? 0.9 : 0.55}
              strokeDasharray="160 90"
            />
            <circle cx={tx} cy={ty} r={70} fill={color} />
            <g transform={`translate(${tx} ${ly})${rotation ? ` rotate(${-rotation})` : ''}`}>
              <rect
                x={-pillW / 2}
                y={-PILL_H / 2}
                width={pillW}
                height={PILL_H}
                rx={60}
                fill={paint.paper}
                stroke={color}
                strokeWidth={hot ? 40 : 20}
              />
              <text y={50} fontSize={150} fontWeight={700} textAnchor="middle" fill={color}>
                {label}
              </text>
            </g>
            <title>{`${f.name} → ${name}: ${kw.toFixed(1)} kW (computed)`}</title>
          </g>
        );
      })}
    </g>
  );
}

export const MemoFeedLines = memo(FeedLines);
