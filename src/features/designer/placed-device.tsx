import type { PointerEvent } from 'react';
import type { DeviceDefinition } from '../../domain/device/types';
import type { Placement } from '../../domain/design/types';
import { unitSystemProblem } from '../../domain/design/placement';
import { sideAccepts } from '../../domain/rack/side-elements';
import type { RackTemplate } from '../../domain/rack/types';
import { unitsIn } from '../../domain/units';
import { bodyX, sideBox, sideSlotRect, unitTopY, type RackGeometry } from '../../drawing/rack-geometry';
import { categoryStyle, paint } from '../../theme/paint';
import { traitsOf } from '../../domain/device/categories';

interface Props {
  placement: Placement;
  device: DeviceDefinition;
  rack: RackTemplate;
  geo: RackGeometry;
  selected: boolean;
  /** Full-depth device mounted from the other face. */
  ghost: boolean;
  dragging: boolean;
  /** Problems with this placement; marked in red. */
  issues?: string[];
  onPointerDown(e: PointerEvent<SVGGElement>): void;
  /** Hidden by the device filter: drawn faded. */
  filteredOut?: boolean;
}

export function placementRect(p: Placement, device: DeviceDefinition, rack: RackTemplate, geo: RackGeometry) {
  const traits = traitsOf(device.category);
  if (traits.facility || (device.height.units === 0 && !traits.allowsZeroU)) {
    return { x: 0, y: 0, w: 0, h: 0 };
  }
  if (p.mount.kind === 'side') {
    const box = sideBox(geo, p.mount.elementId);
    return box && p.mount.slot >= 1 && p.mount.slot <= box.element.slots && sideAccepts(box.element, device)
      ? sideSlotRect(box, p.mount.slot)
      : { x: 0, y: 0, w: 0, h: 0 };
  }
  if (unitSystemProblem(device, rack)) {
    return { x: 0, y: 0, w: 0, h: 0 };
  }
  const units = Math.max(1, unitsIn(device.height, rack.unitSystem));
  const bottom = p.mount.position;
  const topUnit = bottom + units - 1;
  if (bottom < 1 || topUnit > rack.units) return { x: 0, y: 0, w: 0, h: 0 };
  const top = unitTopY(geo, rack, topUnit);
  return { x: bodyX(geo), y: top, w: geo.bodyW, h: units * geo.unitPx };
}

/** A device instance drawn in the elevation. */
export function PlacedDevice({ placement, device, rack, geo, selected, ghost, dragging, issues, onPointerDown, filteredOut }: Props) {
  const r = placementRect(placement, device, rack, geo);
  const filler = traitsOf(device.category).filler;
  // Pastel fill, outline and text of the category's hue; fillers grey, reserved rose (dashed).
  const cs = categoryStyle(device.category);
  const reserved = filler === 'reserved';
  const vertical = placement.mount.kind === 'side';
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  return (
    <g onPointerDown={onPointerDown} style={{ cursor: 'grab' }} opacity={dragging ? 0.4 : filteredOut ? 0.3 : 1}>
      <title>{[`${placement.label} — ${device.name}`, ...(issues ?? []).map((i) => `⚠ ${i}`)].join('\n')}</title>
      {/* Reserved space: dashed outline on the empty slot fill, so it reads as "kept empty", not as a device. */}
      <rect x={r.x + 1} y={r.y + 1} width={r.w - 2} height={r.h - 2} rx={2}
        fill={cs.fill} fillOpacity={ghost ? 0.35 : 1}
        stroke={selected ? paint.selection : cs.stroke} strokeWidth={selected ? 3 : 1.1}
        strokeDasharray={ghost || reserved ? '4 2' : undefined} />
      <text x={cx} y={cy + 4} fontSize={vertical ? 9 : 10} textAnchor="middle" fill={cs.text} fillOpacity={ghost ? 0.7 : 1}
        fontWeight={filler && !reserved ? 400 : 600} transform={vertical ? `rotate(-90 ${cx} ${cy})` : undefined} pointerEvents="none">
        {vertical ? placement.label : `${placement.label} · ${device.name}${placement.repeat && placement.repeat > 1 ? ` ×${placement.repeat}` : ''}`}
      </text>
      {/* Error: red outline over the device and a red badge; the selection outline stays inside it. */}
      {issues && issues.length > 0 && (
        <g pointerEvents="none">
          <rect x={r.x - 1} y={r.y - 1} width={r.w + 2} height={r.h + 2} rx={3} fill={paint.danger} fillOpacity={0.12}
            stroke={paint.danger} strokeWidth={2.5} />
          <circle cx={r.x + r.w - 8} cy={r.y + Math.min(8, r.h / 2)} r={6.5} fill={paint.danger} stroke="#fff" strokeWidth={1} />
          <text x={r.x + r.w - 8} y={r.y + Math.min(8, r.h / 2) + 3.5} fontSize={10} fontWeight={800} textAnchor="middle" fill="#fff">!</text>
        </g>
      )}
    </g>
  );
}
