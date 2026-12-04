import { unitsIn } from '../../domain/units';
import { useRef, useState, type DragEvent, type PointerEvent, type Ref } from 'react';
import type { Library } from '../../domain/library/library';
import type { Mount, Placement, RackDesign } from '../../domain/design/types';
import type { PortFace } from '../../domain/device/types';
import { computeRackMetrics } from '../../domain/design/metrics';
import { isFullDepth, isUnmountedPlacement, placementProblem, sameMount } from '../../domain/design/placement';
import { formatPower, formatWeight } from '../../domain/units';
import { RackFrame } from '../../drawing/rack-frame';
import { bodyX, rackGeometry, sideBox, sideSlotAt, sideSlotRect, unitTopY } from '../../drawing/rack-geometry';
import { toSvgPoint } from '../../io/svg-point';
import { DEVICE_DRAG_TYPE } from './device-palette';
import { designIssues } from '../../domain/design/issues';
import { PlacedDevice, placementRect } from './placed-device';
import { mountAt } from './mount-at';
import { paint } from '../../theme/paint';
import { cableGutter, elevationBypassPadding, routeCables } from './cable-routes';
import { CableRoutesDrawing } from './cable-routes-drawing';
import { onFace } from '../../domain/rack/side-elements';
import { runShown, type ViewFilter } from '../../domain/design/device-filter';
import { placedDevice } from '../../domain/design/sizing';
import { cableGroupsOnFace } from '../../domain/device/ports';
import { deviceFaceSeenFrom } from '../../domain/design/cable-assign';

interface Props {
  ref?: Ref<SVGSVGElement>;
  lib: Library;
  design: RackDesign;
  selectedId?: string;
  onSelect(id: string | undefined): void;
  selectedCableId?: string;
  onSelectCable(id: string | undefined): void;
  onDropDevice(deviceId: string, mount: Mount): void;
  onMove(placementId: string, mount: Mount): void;
  /** Draw cable runs (default true). */
  showCables?: boolean;
  /** Device filter: links touching these placements are not drawn, the devices are dimmed. */
  /** Device / cable-type filter: hidden devices drawn faded, their links and hidden cable types not drawn. */
  filter?: ViewFilter;
  /** Rack info above each face: design name + face, rack, units, power, weight (default shown). */
  showInfo?: boolean;
  /** Faces shown (default both). */
  faces?: readonly PortFace[];
}

interface DragState {
  id: string;
  /** Viewport pointer position at press (px), used for the click-vs-drag threshold. */
  clientX0: number;
  clientY0: number;
  /** Offset from pointer to the device's top edge, in SVG units. */
  dy: number;
  /** Current pointer-derived top y. */
  y: number;
  x: number;
  /** Current pointer y in SVG units (used when hitting side-element slots). */
  pointerY: number;
  moved: boolean;
  /** Face (half of the drawing) the device is being dragged in. */
  face: PortFace;
}

const FACES: PortFace[] = ['front', 'rear'];
const CABLE_GUTTER = 34;
/** Viewport pointer movement threshold (px) before a press becomes a drag, so small click jitter only selects. */
const DRAG_START_PX = 4;

function svgCharEmWidth(ch: string): number {
  const code = ch.codePointAt(0) ?? 0;
  if (code >= 0x2e80 || (code >= 0x1100 && code <= 0x11ff) || code > 0xffff) return 1.05;
  if (ch === '⚠' || ch === '—') return 1.05;
  if (ch === 'W' || ch === 'M' || ch === 'm' || ch === '@' || ch === '%' || ch === '→' || ch === '↔' || ch === '…') {
    return 0.98;
  }
  if ('wOQGDHNURC'.includes(ch)) return 0.84;
  if (code >= 65 && code <= 90) return 0.74;
  if ((code >= 48 && code <= 57) || ch === '+' || ch === '×' || ch === '=') return 0.65;
  if (" .,:;'|!ilI·".includes(ch)) return 0.35;
  if ('rtfj/()-[]"'.includes(ch)) return 0.43;
  return 0.62;
}

/** Conservative pixel width upper bound for SVG sans-serif `<text>` so cards and `viewBox` never clip labels. */
export function estimateElevationTextWidth(text: string, fontSize: number, fontWeight = 400): number {
  let em = 0;
  for (const ch of text) em += svgCharEmWidth(ch);
  const weightScale = fontWeight >= 600 ? 1.08 : 1.04;
  return Math.ceil(em * fontSize * weightScale + 6);
}

function resolveElevationSvgPoint(svg: SVGSVGElement, clientX: number, clientY: number): { x: number; y: number } {
  if (typeof svg.getScreenCTM === 'function' && svg.getScreenCTM()) {
    return toSvgPoint(svg, clientX, clientY);
  }
  const vbRaw = svg.getAttribute('viewBox');
  const parts = vbRaw ? vbRaw.trim().split(/\s+/).map(Number) : [];
  const vbX = Number.isFinite(parts[0]) ? parts[0]! : -10;
  const vbY = Number.isFinite(parts[1]) ? parts[1]! : -10;
  const vbW = Number.isFinite(parts[2]) && parts[2]! > 0 ? parts[2]! : 0;
  const widthAttr = Number(svg.getAttribute('width'));
  const zoomEl = svg.closest?.('.canvas-zoom') as HTMLElement | null;
  const rawZoom = zoomEl ? Number(zoomEl.style.zoom) : NaN;
  const zoom = Number.isFinite(rawZoom) && rawZoom > 0 ? rawZoom : 1;
  const pxPerUnit = (widthAttr > 0 && vbW > 0 ? widthAttr / vbW : 1.4) * zoom;
  return { x: vbX + clientX / pxPerUnit, y: vbY + clientY / pxPerUnit };
}

/**
 * Rack elevation canvas. Palette devices are dropped via HTML drag-and-drop;
 * placed devices are moved with pointer events (SVG has no native drag).
 */
/** Front and rear elevations side by side in one drawing; drops and drags go to the face under the pointer. */
/**
 * A rack-mounted device is drawn on its mount face, and on the other face when it reaches through (full depth) or
 * has ports on that side (PSU inlets, rear ports): cables to those ports end there.
 */
export function rackDeviceOnFace(lib: Library, design: RackDesign, p: Placement, face: PortFace): boolean {
  if (p.mount.kind !== 'rack') return false;
  if (p.mount.face === face) return true;
  const rack = lib.racks.get(design.templateId);
  const d = placedDevice(lib, design, p);
  return !!d && !!rack && (isFullDepth(d, rack) || cableGroupsOnFace(d, deviceFaceSeenFrom(p, face)).length > 0);
}

export function RackElevation({ ref, lib, design, selectedId, onSelect, selectedCableId, onSelectCable, onDropDevice, onMove, showCables = true, filter, faces = FACES, showInfo = true }: Props) {
  const pressRef = useRef<DragState | undefined>(undefined);
  const [drag, setDrag] = useState<DragState>();
  const rack = lib.racks.get(design.templateId);
  if (!rack) return <p className="muted">{`Unknown rack template "${design.templateId}" — select a Rack template in the inspector.`}</p>;
  // Cable channels outside the rails on both sides, so runs never cover the unit numbers.
  // The channels widen with the run count so every run keeps its own lane.
  // PDU bays are on the rear: the front panel leaves them out (and the PDUs in them).
  // No cable drawn (all filtered out / hidden): no channels either.
  const hasVisibleCables = showCables && design.cables.some((c) => !filter || runShown(lib, c, filter));
  const gutter = hasVisibleCables ? cableGutter(lib, design, CABLE_GUTTER, filter) : 0;
  const bypass = hasVisibleCables ? elevationBypassPadding(lib, design, rack, gutter, filter, faces) : undefined;
  // Each face shows only the side spaces open to it (a PDU bay: rear; a cable manager: front).
  const rackRear = { ...rack, sideElements: rack.sideElements.filter((e) => onFace(e, 'rear')) };
  const rackFront = { ...rack, sideElements: rack.sideElements.filter((e) => onFace(e, 'front')) };
  const geoRear = rackGeometry(rackRear, gutter, {
    topBand: bypass?.topBand,
    bottomBand: bypass?.bottomBand,
    riserGaps: bypass?.riserGapsByFace.rear,
  });
  const geoFront = rackGeometry(rackFront, gutter, {
    topBand: bypass?.topBand,
    bottomBand: bypass?.bottomBand,
    riserGaps: bypass?.riserGapsByFace.front,
  });
  const geoOf = (face: PortFace) => (face === 'rear' ? geoRear : geoFront);
  const rackOf = (face: PortFace) => (face === 'rear' ? rackRear : rackFront);
  const geo = geoRear;
  const metrics = computeRackMetrics(lib, design);
  const issues = designIssues(lib, design);
  const unmounted = design.placements.filter((p) => isUnmountedPlacement(lib, design, p));
  const visibleOn = (face: PortFace) => design.placements.filter((p) => {
    if (isUnmountedPlacement(lib, design, p)) return false;
    if (p.mount.kind === 'side') return rackOf(face).sideElements.some((e) => e.id === (p.mount as { elementId: string }).elementId);
    return rackDeviceOnFace(lib, design, p, face);
  });
  // Each face occupies one panel; the rear panel is shifted right by `panelW`.
  // Only the faces shown get a panel; a single face starts at the left edge.
  const both = faces.includes('front') && faces.includes('rear');
  const panelW = geoFront.width + 20;
  const offsetOf = (face: PortFace) => (face === 'rear' && both ? panelW : 0);
  const faceAt = (x: number): PortFace => (both ? (x >= panelW - 10 ? 'rear' : 'front') : faces[0]);

  /** Pointer in the coordinates of the face panel it is over. */
  const svgPoint = (e: { currentTarget: Element; clientX: number; clientY: number }) => {
    const svg = (e.currentTarget as Element).closest('svg') as SVGSVGElement;
    const pt = resolveElevationSvgPoint(svg, e.clientX, e.clientY);
    const face = faceAt(pt.x);
    return { x: pt.x - offsetOf(face), y: pt.y, face };
  };

  const onDrop = (e: DragEvent<SVGSVGElement>) => {
    e.preventDefault();
    const [deviceId] = e.dataTransfer.getData(DEVICE_DRAG_TYPE).split('|');
    if (!deviceId) return;
    const pt = svgPoint(e);
    const mount = mountAt(geoOf(pt.face), rack, pt.face, pt.x, pt.y);
    const device = lib.devices.get(deviceId);
    // The pointer marks the device's middle; a tall device dropped near the top/bottom slides inside the rack.
    if (mount.kind === 'rack' && device) {
      const units = Math.max(1, unitsIn(device.height, rack.unitSystem));
      const bottom = mount.position - Math.floor((units - 1) / 2);
      mount.position = Math.max(1, Math.min(rack.units - units + 1, bottom));
    }
    onDropDevice(deviceId, mount);
  };

  const startDrag = (id: string, face: PortFace) => (e: PointerEvent<SVGGElement>) => {
    e.stopPropagation();
    if (e.button !== undefined && e.button !== 0) return;
    onSelect(id);
    const p = design.placements.find((x) => x.id === id);
    const d = p && placedDevice(lib, design, p);
    const svg = e.currentTarget.closest('svg') as SVGSVGElement | null;
    if (!p || !d || !svg) return;
    const rawPt = resolveElevationSvgPoint(svg, e.clientX, e.clientY);
    const r = placementRect(p, d, rack, geoOf(face));
    try {
      svg.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic pointer events in tests may not have an active pointerId.
    }
    pressRef.current = {
      id,
      clientX0: e.clientX,
      clientY0: e.clientY,
      dy: rawPt.y - r.y,
      y: r.y,
      x: rawPt.x - offsetOf(face),
      pointerY: rawPt.y,
      moved: false,
      face,
    };
  };

  const onPointerMove = (e: PointerEvent<SVGSVGElement>) => {
    const cur = pressRef.current;
    if (!cur) return;
    const pt = svgPoint(e);
    const moved = cur.moved || Math.hypot(e.clientX - cur.clientX0, e.clientY - cur.clientY0) > DRAG_START_PX;
    const next: DragState = {
      ...cur,
      x: pt.x,
      y: pt.y - cur.dy,
      pointerY: pt.y,
      moved,
      face: pt.face,
    };
    pressRef.current = next;
    if (moved) setDrag(next);
  };

  /** Mount for the current drag: side slot under the pointer, or bottom unit under the device's bottom edge. */
  const dragMount = (cur: DragState | undefined): Mount | undefined => {
    if (!cur) return undefined;
    const p = design.placements.find((x) => x.id === cur.id);
    const d = p && placedDevice(lib, design, p);
    if (!p || !d) return undefined;
    const faceGeo = geoOf(cur.face);
    const side = sideSlotAt(faceGeo, cur.x, cur.pointerY);
    if (side) return { kind: 'side', ...side };
    const units = Math.max(1, unitsIn(d.height, rack.unitSystem));
    return mountAt(faceGeo, rack, cur.face, cur.x, cur.y + units * faceGeo.unitPx - faceGeo.unitPx / 2);
  };

  const onPointerUp = (e: PointerEvent<SVGSVGElement>) => {
    const cur = pressRef.current;
    pressRef.current = undefined;
    try {
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Synthetic pointer events in tests may not have an active pointerId.
    }
    if (!cur?.moved) return;
    setDrag(undefined);
    const p = design.placements.find((x) => x.id === cur.id);
    const mount = dragMount(cur);
    if (mount && (!p || !sameMount(p.mount, mount))) {
      onMove(cur.id, mount);
    }
  };

  const onPointerCancel = () => {
    const cur = pressRef.current;
    pressRef.current = undefined;
    if (cur?.moved) setDrag(undefined);
  };

  const activeDrag = drag && design.placements.some((x) => x.id === drag.id) ? drag : undefined;
  const preview = activeDrag?.moved ? dragMount(activeDrag) : undefined;
  // Drop target in red when the device would not fit there.
  const dragged = activeDrag && design.placements.find((x) => x.id === activeDrag.id);
  const draggedDevice = dragged && lib.devices.get(dragged.deviceId);
  const draggedPlaced = dragged && placedDevice(lib, design, dragged);
  const previewUnits = draggedPlaced ? Math.max(1, unitsIn(draggedPlaced.height, rack.unitSystem)) : 1;
  const previewBad = !!(preview && draggedDevice && placementProblem(lib, design, draggedDevice, preview, activeDrag?.id));

  // Rack info hidden: the drawing starts just above the side element names (top 40 px cut off).
  const top = showInfo ? -10 : 36;
  const rackIssuesH = issues.rack.length * 12;
  const unmountedTop = geo.height + 4 + rackIssuesH;
  const unmountedH = unmounted.length > 0 ? 22 + unmounted.length * 22 : 0;
  const h = geo.height + 14 + rackIssuesH + unmountedH - (top + 10);
  const panelsTotalW = (faces.includes('front') ? panelW : 0) + (faces.includes('rear') ? geoRear.width + 20 : 0);
  const unmountedEntries = unmounted.map((p) => {
    const dev = placedDevice(lib, design, p);
    const probs = issues.placements.get(p.id);
    const reason = probs?.[0] ?? 'Outside rack / side slots';
    const name = dev?.name ?? p.deviceId;
    return {
      placement: p,
      title: `${p.label} — ${name}\n⚠ ${reason}`,
      label: `${p.label} · ${name} — ${reason}`,
    };
  });
  const unmountedHeading =
    unmountedEntries.length > 0
      ? `⚠ Unmounted devices (${unmountedEntries.length}) — click to select, move, or remove:`
      : undefined;
  const baseUnmountedCardW = Math.max(220, Math.min(panelsTotalW - 20, 440));
  const maxUnmountedLabelW = unmountedEntries.reduce(
    (max, entry) => Math.max(max, estimateElevationTextWidth(entry.label, 10, 600)),
    0,
  );
  const unmountedCardW =
    unmountedEntries.length > 0 ? Math.max(baseUnmountedCardW, maxUnmountedLabelW + 16) : baseUnmountedCardW;
  const firstFace = faces[0];
  const warningOriginX = firstFace ? offsetOf(firstFace) + geoOf(firstFace).originX : 0;
  const maxWarningRight = issues.rack.reduce(
    (max, w) => Math.max(max, warningOriginX + estimateElevationTextWidth(`⚠ ${w}`, 10, 700)),
    0,
  );
  const maxUnmountedRight = unmountedHeading
    ? Math.max(estimateElevationTextWidth(unmountedHeading, 10, 700), unmountedCardW)
    : 0;
  const totalW = Math.max(
    panelsTotalW,
    maxWarningRight > 0 ? maxWarningRight + 20 : 0,
    maxUnmountedRight > 0 ? maxUnmountedRight + 20 : 0,
  );
  return (
    <svg
      ref={ref}
      viewBox={`-10 ${top} ${totalW} ${h}`}
      width={totalW * 1.4}
      className="drawing"
      onDragOver={(e) => e.preventDefault()}
      onDrop={onDrop}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
    >
      <rect x={-10} y={top} width={totalW} height={h} fill={paint.paper} onPointerDown={() => { onSelect(undefined); onSelectCable(undefined); }} />
      {faces.map((face) => (
        <g key={face} transform={offsetOf(face) ? `translate(${offsetOf(face)} 0)` : undefined}>
          <RackFrame
            rack={rackOf(face)}
            geo={geoOf(face)}
            title={showInfo ? `${design.name} — ${face}` : ''}
            subtitle={showInfo ? `${rack.name} · ${metrics.usedUnits}/${metrics.totalUnits} ${rack.unitSystem} · ${formatPower(metrics.typicalW)} typ · ${formatWeight(metrics.totalWeightKg)}` : undefined}
          >
            {visibleOn(face).map((p) => {
              const device = placedDevice(lib, design, p);
              return device ? (
                <PlacedDevice key={p.id} placement={p} device={device} rack={rack} geo={geoOf(face)}
                  ghost={p.mount.kind === 'rack' && p.mount.face !== face}
                  dragging={activeDrag?.id === p.id && activeDrag.moved}
                  selected={p.id === selectedId} issues={issues.placements.get(p.id)} onPointerDown={startDrag(p.id, face)}
                  filteredOut={!!filter?.hiddenDevices.has(p.id)} />
              ) : null;
            })}
            {showCables && (
              <CableRoutesDrawing lib={lib} design={design} routes={routeCables(lib, design, rack, geoOf(face), face, filter)} selectedId={selectedCableId}
                errorIds={new Set(issues.cables.keys())} onSelect={onSelectCable} />
            )}
            {/* Rack-wide problems: red frame around the rack body and the messages under the title. */}
            {issues.rack.length > 0 && (
              <g pointerEvents="none">
                <rect x={geoOf(face).originX - 3} y={geo.originY - 7} width={geo.railW * 2 + geo.bodyW + 6} height={geo.bodyH + 14} rx={4}
                  fill="none" stroke={paint.danger} strokeWidth={3} />
                {face === faces[0] && issues.rack.map((w, i) => (
                  <text key={`${i}:${w}`} x={geoOf(face).originX} y={geo.height + 4 + i * 12} fontSize={10} fontWeight={700} fill={paint.danger}>{`⚠ ${w}`}</text>
                ))}
              </g>
            )}
            {/* Side slot under a dragged device: the whole slot, red when the device cannot go there. */}
            {preview?.kind === 'side' && activeDrag?.face === face && (() => {
              const box = sideBox(geoOf(face), preview.elementId);
              const r = box && sideSlotRect(box, preview.slot);
              return r ? (
                <rect data-export="skip" x={r.x} y={r.y} width={r.w} height={r.h} fill="none"
                  stroke={previewBad ? paint.danger : paint.selection} strokeWidth={2} pointerEvents="none" />
              ) : null;
            })()}
            {preview?.kind === 'rack' && preview.face === face && (
              <rect
                data-export="skip"
                x={bodyX(geoOf(face))}
                y={unitTopY(geoOf(face), rack, preview.position + previewUnits - 1)}
                width={geoOf(face).bodyW}
                height={previewUnits * geoOf(face).unitPx}
                fill="none"
                stroke={previewBad ? paint.danger : paint.selection}
                strokeWidth={2}
                pointerEvents="none"
              />
            )}
          </RackFrame>
        </g>
      ))}
      {unmountedHeading && (
        <g data-unmounted="true">
          <text x={0} y={unmountedTop + 10} fontSize={10} fontWeight={700} fill={paint.danger}>
            {unmountedHeading}
          </text>
          {unmountedEntries.map(({ placement: p, title, label }, i) => {
            const ry = unmountedTop + 16 + i * 22;
            const isSelected = p.id === selectedId;
            return (
              <g
                key={p.id}
                onPointerDown={(e) => {
                  e.stopPropagation();
                  onSelect(p.id);
                }}
                style={{ cursor: 'pointer' }}
              >
                <title>{title}</title>
                <rect
                  x={0}
                  y={ry}
                  width={unmountedCardW}
                  height={19}
                  rx={3}
                  fill={paint.danger}
                  fillOpacity={0.12}
                  stroke={isSelected ? paint.selection : paint.danger}
                  strokeWidth={isSelected ? 2.5 : 1.5}
                />
                <text x={8} y={ry + 13} fontSize={10} fontWeight={600} fill={paint.ink} pointerEvents="none">
                  {label}
                </text>
              </g>
            );
          })}
        </g>
      )}
    </svg>
  );
}
