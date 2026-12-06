import type { PointerEvent } from 'react';
import type { Rect } from '../../domain/layout/types';
import { paint } from '../../theme/paint';
import { fitAreaLabel, type AreaLabelPlacement } from './area-labels';
import { useLabels } from './view-context';

interface Props {
  rect: Rect;
  fill: string;
  label: string;
  dashed?: boolean;
  /** Fill opacity; overhead trays use a lighter fill so the aisle stays visible below. */
  opacity?: number;
  selected: boolean;
  cursor?: string;
  /** Label position along the long side, 0..1 (default centre). */
  labelAt?: number;
  /** Explicit travel axis for the label (`'x'` = east–west, `'y'` = north–south); defaults to the longer side of `rect`. */
  axis?: 'x' | 'y';
  /** Pre-computed label geometry (used when coordinating shared aisle/tray labels). */
  placement?: AreaLabelPlacement;
  /**
   * Overhead elements (trays) lie on top of aisles: they are hit only on their outline and label,
   * so clicks inside them reach the aisle below.
   */
  overhead?: boolean;
  onPointerDown(e: PointerEvent<SVGElement>): void;
}

/** Labelled rectangle for aisles, trays and facilities; label runs along the long side (or explicit `axis`). */
export function AreaDrawing({ rect, fill, label, dashed, opacity = 0.25, selected, cursor = 'move', labelAt = 0.5, axis, placement, overhead, onPointerDown }: Props) {
  const { along } = useLabels();
  const { cx, cy, fontSize, vertical } = placement ?? fitAreaLabel(rect, label, { axis, labelAt });
  return (
    <g onClick={(e) => e.stopPropagation()} onPointerDown={onPointerDown} style={{ cursor }}>
      <rect x={rect.x} y={rect.y} width={rect.widthMm} height={rect.depthMm} fill={fill} fillOpacity={opacity}
        stroke={selected ? paint.selection : fill} strokeWidth={selected ? 50 : 20} strokeDasharray={dashed ? '120 60' : undefined}
        pointerEvents={overhead ? 'none' : undefined} />
      {/* Overhead: a wide invisible outline to grab, the fill stays click-through. */}
      {overhead && <rect x={rect.x} y={rect.y} width={rect.widthMm} height={rect.depthMm} fill="none" stroke="transparent"
        strokeWidth={160} pointerEvents="stroke" />}
      <text x={cx} y={cy} fontSize={fontSize} textAnchor="middle" dominantBaseline="middle"
        fill={paint.ink} pointerEvents={overhead ? 'visiblePainted' : 'none'} transform={along(cx, cy, vertical ? -90 : 0)}>{label}</text>
    </g>
  );
}
