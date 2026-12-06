import type { PointerEvent } from 'react';
import type { DeviceDefinition } from '../../domain/device/types';
import type { Placement } from '../../domain/design/types';
import { sideSlotOf, unitSystemProblem } from '../../domain/design/placement';
import { repeatCount } from '../../domain/design/sizing';
import { sideAccepts, sideMountSpan, slotTop } from '../../domain/rack/side-elements';
import type { RackTemplate } from '../../domain/rack/types';
import { unitsIn } from '../../domain/units';
import { bodyX, sideBox, unitTopY, type RackGeometry } from '../../drawing/rack-geometry';
import { categoryStyle, paint } from '../../theme/paint';
import { traitsOf } from '../../domain/device/categories';

function svgCharEmWidth(ch: string): number {
  const code = ch.codePointAt(0) ?? 0;
  if (code >= 0x2e80 || (code >= 0x1100 && code <= 0x11ff) || code > 0xffff) return 1.05;
  if (ch === '⚠' || ch === '—' || ch === 'W') return 1.05;
  if (ch === 'M' || ch === 'm' || ch === '@' || ch === '%' || ch === '→' || ch === '↔' || ch === '…') {
    return 0.98;
  }
  if ('wOQGDHNURC'.includes(ch)) return 0.84;
  if (code >= 65 && code <= 90) return 0.74;
  if ((code >= 48 && code <= 57) || ch === '+' || ch === '×' || ch === '=') return 0.65;
  if (" .,:;'|!ilI·".includes(ch)) return 0.35;
  if ('rtfj/()-[]"'.includes(ch)) return 0.43;
  return 0.62;
}

/** Conservative pixel width upper bound for SVG sans-serif `<text>` so cards, device boxes, and `viewBox` never clip labels. */
export function estimateElevationTextWidth(text: string, fontSize: number, fontWeight = 400): number {
  let em = 0;
  for (const ch of text) em += svgCharEmWidth(ch);
  const weightScale = fontWeight >= 600 ? 1.08 : 1.04;
  return Math.ceil(em * fontSize * weightScale + 6);
}

const TRAILING_SEP_RE = /[\s·\-+(/,]+$/u;

function truncateToWidth(
  prefix: string,
  body: string,
  suffix: string,
  maxWidth: number,
  fontSize: number,
  fontWeight: number,
  minBodyChars: number,
): string | undefined {
  const chars = Array.from(body);
  for (let len = chars.length - 1; len >= minBodyChars; len--) {
    const raw = chars.slice(0, len).join('').replace(TRAILING_SEP_RE, '');
    if (Array.from(raw).length < minBodyChars) continue;
    if (estimateElevationTextWidth(`${prefix}${raw}…${suffix}`, fontSize, fontWeight) > maxWidth) continue;
    const nextChar = chars[len];
    if (nextChar && !/\s/u.test(nextChar)) {
      const lastSpace = raw.lastIndexOf(' ');
      if (lastSpace >= Math.ceil(raw.length * 0.6)) {
        const snapped = raw.slice(0, lastSpace).replace(TRAILING_SEP_RE, '');
        if (Array.from(snapped).length >= minBodyChars) {
          return `${prefix}${snapped}…${suffix}`;
        }
      }
    }
    return `${prefix}${raw}…${suffix}`;
  }
  return undefined;
}

function fitPlacedDeviceLabel(
  label: string,
  deviceName: string,
  repeat: number,
  maxWidth: number,
  fontSize: number,
  fontWeight: number,
  vertical: boolean,
): string {
  if (maxWidth <= 0) return '';
  const suffix = !vertical && repeat > 1 ? ` ×${repeat}` : '';
  const short = `${label}${suffix}`;
  if (!vertical && deviceName) {
    const full = `${label} · ${deviceName}${suffix}`;
    if (estimateElevationTextWidth(full, fontSize, fontWeight) <= maxWidth) return full;
    const withName = truncateToWidth(`${label} · `, deviceName, suffix, maxWidth, fontSize, fontWeight, 4);
    if (withName) return withName;
  }
  if (estimateElevationTextWidth(short, fontSize, fontWeight) <= maxWidth) return short;
  if (suffix) {
    const withSuffix = truncateToWidth('', label, suffix, maxWidth, fontSize, fontWeight, 1);
    if (withSuffix) return withSuffix;
  }
  const truncatedLabel = truncateToWidth('', label, '', maxWidth, fontSize, fontWeight, 1);
  if (truncatedLabel) return truncatedLabel;
  const first = Array.from(label)[0] ?? '';
  return first && estimateElevationTextWidth(first, fontSize, fontWeight) <= maxWidth ? first : '';
}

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
    const slot = box && sideSlotOf(box.element, p.mount.slot);
    const r = slot && box.slots[p.mount.slot - 1];
    if (!box || !slot || !r || !sideAccepts(box.element, device)) return { x: 0, y: 0, w: 0, h: 0 };
    // A 0U strip fills its slot; an RU-high device is drawn at its own height, at the top of the slot.
    const span = sideMountSpan(slot, unitsIn(device.height, rack.unitSystem));
    return { x: r.x, y: unitTopY(geo, rack, slotTop(span)), w: r.w, h: span.units * geo.unitPx };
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
  const side = placement.mount.kind === 'side';
  // Side devices: a tall narrow box (vertical PDU strip) takes a rotated label; a wide one (sidepod panel) a level one.
  const vertical = side && r.h > r.w;
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  const fontSize = side ? 9 : 10;
  const fontWeight = filler && !reserved ? 400 : 600;
  const n = repeatCount(device, placement.repeat, placement.mount);
  const hasIssues = !!(issues && issues.length > 0);
  const badgePad = hasIssues && !vertical && r.h <= 36 ? 15 : 0;
  const textCx = vertical ? cx : r.x + (r.w - badgePad) / 2;
  const maxSpan = (vertical ? r.h : r.w - badgePad) - 2;
  const text = fitPlacedDeviceLabel(placement.label, device.name, n, maxSpan, fontSize, fontWeight, vertical);
  return (
    <g onPointerDown={onPointerDown} style={{ cursor: 'grab' }} opacity={dragging ? 0.4 : filteredOut ? 0.3 : 1}>
      <title>{[`${placement.label} — ${device.name}`, ...(issues ?? []).map((i) => `⚠ ${i}`)].join('\n')}</title>
      {/* Reserved space: dashed outline on the empty slot fill, so it reads as "kept empty", not as a device. */}
      <rect x={r.x + 1} y={r.y + 1} width={r.w - 2} height={r.h - 2} rx={2}
        fill={cs.fill} fillOpacity={ghost ? 0.35 : 1}
        stroke={selected ? paint.selection : cs.stroke} strokeWidth={selected ? 3 : 1.1}
        strokeDasharray={ghost || reserved ? '4 2' : undefined} />
      <text x={textCx} y={cy + 4} fontSize={fontSize} textAnchor="middle" fill={cs.text} fillOpacity={ghost ? 0.7 : 1}
        fontWeight={fontWeight} transform={vertical ? `rotate(-90 ${cx} ${cy})` : undefined} pointerEvents="none">
        {text}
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
