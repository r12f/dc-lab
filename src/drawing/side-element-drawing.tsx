import type { RackTemplate } from '../domain/rack/types';
import { acceptsLabel, FACE_LABELS, sideSlotProblem, unitRangeLabel } from '../domain/rack/side-elements';
import { paint, RACK_FRAME } from '../theme/paint';
import type { SideElementBox } from './rack-geometry';

interface Props {
  box: SideElementBox;
  /** The rack the element is on: slots outside its units or overlapping each other are marked as problems. */
  rack: Pick<RackTemplate, 'units' | 'unitSystem'>;
  selected?: boolean;
  onClick?(): void;
}

/** One side element: outline per kind, dashed empty slots at their own units, name above. */
export function SideElementDrawing({ box, rack, selected, onClick }: Props) {
  const { element: e } = box;
  // Holds nothing (cable manager, side panel): hatched; takes any device (sidepod): dashed.
  const traits = { hatched: e.accepts?.length === 0, dashed: !e.accepts };
  const cx = box.x + box.w / 2;
  const hatchId = `hatch-${e.id}`;
  const many = e.slots.length > 1;
  return (
    <g onClick={onClick} style={onClick ? { cursor: 'pointer' } : undefined}>
      <title>{`${e.name} · ${e.widthMm}x${e.depthMm} mm · ${e.slots.length} slot(s) · takes ${acceptsLabel(e)} · ${FACE_LABELS[e.faces]}${e.inside ? ' · inside the rack' : ''}`}</title>
      {traits.hatched && (
        <defs>
          <pattern id={hatchId} width={8} height={8} patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <line x1={0} y1={0} x2={0} y2={8} stroke={RACK_FRAME.sideLine} strokeWidth={1} strokeOpacity={0.7} />
          </pattern>
        </defs>
      )}
      <rect x={box.x} y={box.y} width={box.w} height={box.h} rx={3}
        fill={traits.hatched ? `url(#${hatchId})` : RACK_FRAME.side}
        stroke={selected ? paint.selection : RACK_FRAME.sideLine} strokeWidth={selected ? 2.5 : 1.4}
        strokeDasharray={traits.dashed ? '6 4' : undefined} />
      {box.slots.map((r, i) => {
        const problem = sideSlotProblem(e, i + 1, rack);
        // A slot reaching outside the rack is drawn cut at the box (and marked): never over the title or the unit column.
        const y0 = Math.max(r.y, box.y);
        const y1 = Math.min(r.y + r.h, box.y + box.h);
        if (y1 - y0 < 2) return null;
        const label = many && r.h >= 12 && r.w >= 16 ? String(i + 1) : undefined;
        return (
          <g key={i}>
            <title>{problem ? `⚠ ${problem}` : `${e.name} slot ${i + 1} · ${unitRangeLabel(e.slots[i], rack.unitSystem)}`}</title>
            <rect x={r.x} y={y0 + 1} width={r.w} height={y1 - y0 - 2} rx={2}
              fill={RACK_FRAME.sideSlot} stroke={problem ? paint.danger : RACK_FRAME.sideLine}
              strokeOpacity={problem ? 1 : 0.8} strokeWidth={problem ? 1.5 : 1} strokeDasharray="3 2" />
            {label && <text x={r.x + 3} y={y0 + 9} fontSize={7} fill={problem ? paint.danger : RACK_FRAME.sideText}
              pointerEvents="none">{label}</text>}
          </g>
        );
      })}
      {/* Name sits above the box so devices in slots never cover it. */}
      <text x={cx} y={box.y - 4} fontSize={Math.min(9, Math.max(6, box.w / 6))} textAnchor="middle" fill={RACK_FRAME.sideText}
        pointerEvents="none">{e.name}</text>
    </g>
  );
}
