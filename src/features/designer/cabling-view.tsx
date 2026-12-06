import { genderedConnector } from '../../domain/optics/connectors';
import { memo, useEffect, useMemo, useRef, useState, type PointerEvent, type Ref } from 'react';
import type { Library } from '../../domain/library/library';
import type { CableEndpoint, CableRoute, CableRun, Placement, RackDesign } from '../../domain/design/types';
import type { DeviceDefinition, PortFace, PortGroup } from '../../domain/device/types';
import { applicableCables, endpointKey, endpointLeg, pickDefaultCable, placementGroupFacesOnRackFace, planCable, splitSelection, usedConnectors } from '../../domain/design/cable-assign';
import { cableRunEndOrientation, compatibleCableAssemblies, estimateLengthM, type ResolvedCableAssembly } from '../../domain/design/cabling';
import { endpointLabel } from '../../domain/design/connectors';
import { designIssues } from '../../domain/design/issues';
import { expandPlacements, isUnmountedPlacement, isUnmountedPlacementInstance, sideSlotOf } from '../../domain/design/placement';
import { resolvePlacedPort } from '../../domain/design/optics';
import { cableGroupsOnFace, drawOrder, faceRows, formatPortRef, groupCols, isStackedLayout, portCell, portName, stackedConnectorRow } from '../../domain/device/ports';
import { isDirectAttach } from '../../domain/optics/cable-types';
import { cableConnectorPairs } from '../../domain/optics/fiber-map';
import { minEndpointReach, portLegs, type PortLeg } from '../../domain/ports/legs';
import { groupTitle } from '../devices/drawing/group-title';
import { unitsIn } from '../../domain/units';
import { placedDevice } from '../../domain/design/sizing';
import { categoryStyle, paint } from '../../theme/paint';
import { LEG_STYLE, modeColor, roleColor, type LegStyle } from '../devices/drawing/port-style';
import { useTheme } from '../../theme/use-theme';
import { ROLE_TRAITS } from '../../domain/device/roles';
import { Button } from '../../ui/button';
import { CanvasSubbar } from '../../ui/canvas-frame';
import { isEditableEscapeTarget, useEscapeLayer } from '../../ui/escape-layer';
import { SelectField } from '../../ui/fields';
import type { DesignEditor } from './use-design-editor';
import { onFace, sideMountSpan, slotTop, type SideName } from '../../domain/rack/side-elements';
import { memoByDesign } from '../../domain/design/memo';
import { deviceShown, isUnfiltered, runShown, type ViewFilter } from '../../domain/design/device-filter';
import { canonicalEndpoint, crossRackKeys, toggleCrossRack } from '../../domain/design/cross-rack';
import { countTopBandRuns, focusedRuns, routeCablingLines, TOP_BAND_STEP, type CablingFace, type CablingLine, type FaceChannels, type LegAnchor, type RoutableCableRun } from './cabling-lines';

interface Props {
  ref?: Ref<SVGSVGElement>;
  lib: Library;
  design: RackDesign;
  editor: DesignEditor;
  /** Run selected in the inspector / by clicking: its lines and connectors are highlighted. */
  selectedCableId?: string;
  onSelectCable(id: string | undefined): void;
  /** Placement ids not drawn (device filter); links touching them are not drawn either. */
  /** Device / cable-type filter (drawing only). */
  filter?: ViewFilter;
  /** Faces shown (default both). */
  faces?: readonly PortFace[];
}

/**
 * Port block: the port number on top, its connector legs side by side below, each a three-line cable block
 * (lanes / reach / connector, e.g. "4x200G", "DR4", "MPO-8"). Sized to stay compact so a 64-port face fits.
 */
const PORT_HEAD = 11;
const LEG_W = 42;
const LEG_H = 32;
const LEG_GAP = 2;
/** Gap between stacked connectors: a cable from an upper connector runs sideways through it, clear of the ones below. */
const STACK_GAP = 6;
const PORT_PAD = 2;

const GAP = 3;
const GROUP_GAP = 14;
const PAD = 6;
const LABEL_W = 120;
const TITLE_H = 13;
/** Space between the front block and the rear block. */
const BLOCK_GAP = 12;
/** Height of the FRONT / REAR headings above the devices. */
const SECTION_H = 22;
/** Ports per line on a side-mounted (vertical) device. */
const SIDE_COLS = 2;
/** Width of each cable channel: front and rear each have their own left and right channel. */
const CHANNEL_W = 100;
/** y of the band above the devices where front-rear runs cross between the two face blocks. */
const BAND_Y = SECTION_H - 3;
/** Gap between device rows: cables run along it to their channel. */
const ROW_GAP = 10;
/** Gap between a row's columns (left side devices | rack devices | right side devices): blocked lines drop through it. */
const COLUMN_GAP = 16;

interface LegBox { ep: CableEndpoint; leg: PortLeg; x: number; y: number; w: number; h: number }
interface PortBox { group: PortGroup; index: number; mode: string; x: number; y: number; w: number; h: number }
interface DeviceLayout {
  p: Placement; device: DeviceDefinition; face: PortFace; x: number; y: number; h: number; w: number;
  ports: PortBox[]; legs: LegBox[]; titles: { key: string; text: string; x: number; y: number }[];
}

/** Rack-mounted devices top to bottom (highest top unit first); unmounted placements are excluded. */
function rackOrder(lib: Library, design: RackDesign) {
  const rack = lib.racks.get(design.templateId);
  const top = (p: Placement) => {
    if (p.mount.kind !== 'rack') return -Infinity;
    const d = placedDevice(lib, design, p);
    return p.mount.position + (d && rack ? Math.max(1, unitsIn(d.height, rack.unitSystem)) : 1) - 1;
  };
  return expandPlacements(lib, design)
    .filter((p) => p.mount.kind === 'rack' && !isUnmountedPlacementInstance(lib, design, p.id) && hasCablePorts(lib, design, p))
    .sort((a, b) => top(b) - top(a));
}

/** Devices with no cable ports on either face (blanking panels, reserved space…) are left out of the cabling view. */
function hasCablePorts(lib: Library, design: RackDesign, p: Placement): boolean {
  const d = placedDevice(lib, design, p);
  return !!d && (cableGroupsOnFace(d, 'front').length > 0 || cableGroupsOnFace(d, 'rear').length > 0);
}

/** Height of a placed device in the rack's units (0 = a 0U device, or no rack / device). */
function placedUnits(lib: Library, design: RackDesign, p: Placement): number {
  const rack = lib.racks.get(design.templateId);
  const d = placedDevice(lib, design, p);
  return d && rack ? unitsIn(d.height, rack.unitSystem) : 0;
}

/** A mounted side placement with its element and slot (undefined for rack mounts and unmounted ones). */
function sideMountOf(lib: Library, design: RackDesign, p: Placement) {
  const rack = lib.racks.get(design.templateId);
  if (p.mount.kind !== 'side' || !rack || isUnmountedPlacement(lib, design, p)) return undefined;
  const { elementId, slot: n } = p.mount;
  const el = rack.sideElements.find((e) => e.id === elementId);
  const slot = el && sideSlotOf(el, n);
  return el && slot ? { rack, el, slot } : undefined;
}

/** Vertical 0U side devices on one side and rack face, element order then top slot first — as in the elevation; unmounted placements are excluded. */
function sideOrder(lib: Library, design: RackDesign, side: SideName, face: PortFace) {
  const strips = design.placements.flatMap((p) => {
    const m = sideMountOf(lib, design, p);
    return m && m.el.side === side && onFace(m.el, face) && placedUnits(lib, design, p) === 0 && hasCablePorts(lib, design, p)
      ? [{ p, ...m }]
      : [];
  });
  return strips
    .sort((a, b) => a.rack.sideElements.indexOf(a.el) - b.rack.sideElements.indexOf(b.el) || slotTop(b.slot) - slotTop(a.slot))
    .map((s) => s.p);
}

/** Column of a cabling-view row: left side devices | rack devices | right side devices (FRONT and REAR alike). */
type RowColumn = 'left' | 'middle' | 'right';
interface RowItem { p: Placement; column: RowColumn; top: number; bottom: number; elementOrder: number }

/**
 * The cabling view's rows, top first. Every rack device starts its own row (top unit first, as before); an RU-high
 * side device (e.g. a sidepod patch panel) visible on at least one of `faces` joins the row of the devices whose units
 * it overlaps — rows it bridges merge — in the row's left or right column by its element's side, or gets its own row
 * in top-unit order. Its units are where the elevation draws it (`sideMountSpan`: the top of its slot). Vertical PDUs
 * (0U) are not in rows.
 */
function cablingRows(
  lib: Library,
  design: RackDesign,
  faces: readonly PortFace[],
  shown: (p: Placement) => boolean,
): RowItem[][] {
  const rows = rackOrder(lib, design).filter(shown).map((p): { top: number; bottom: number; items: RowItem[] } => {
    const bottom = p.mount.kind === 'rack' ? p.mount.position : 1;
    const top = bottom + Math.max(1, placedUnits(lib, design, p)) - 1;
    return { top, bottom, items: [{ p, column: 'middle', top, bottom, elementOrder: 0 }] };
  });
  const sides = design.placements.flatMap((p): RowItem[] => {
    const m = sideMountOf(lib, design, p);
    const units = placedUnits(lib, design, p);
    if (!m || units === 0 || !faces.some((face) => onFace(m.el, face)) || !hasCablePorts(lib, design, p) || !shown(p)) {
      return [];
    }
    const span = sideMountSpan(m.slot, units);
    return [{ p, column: m.el.side, top: slotTop(span), bottom: span.position, elementOrder: m.rack.sideElements.indexOf(m.el) }];
  }).sort((a, b) => b.top - a.top || a.elementOrder - b.elementOrder);
  for (const s of sides) {
    const hit = rows.flatMap((r, i) => (r.bottom <= s.top && s.bottom <= r.top ? [i] : []));
    if (!hit.length) {
      const at = rows.findIndex((r) => r.top < s.top);
      rows.splice(at < 0 ? rows.length : at, 0, { top: s.top, bottom: s.bottom, items: [s] });
      continue;
    }
    const first = Math.min(...hit);
    const merged = rows.slice(first, Math.max(...hit) + 1);
    rows.splice(first, merged.length, {
      top: Math.max(s.top, ...merged.map((r) => r.top)),
      bottom: Math.min(s.bottom, ...merged.map((r) => r.bottom)),
      items: [...merged.flatMap((r) => r.items), s],
    });
  }
  return rows.map((r) => r.items);
}

/**
 * One device's face laid out like its faceplate: groups left to right, each filling column-major over its
 * rows; every port is split into its connector legs ("4x100G DR4 / MPO-12"). A device in a single-face side element
 * exposes all of its port groups (`front` + `rear`) on that element's configured face and returns `undefined` on the
 * opposite face. A vertical device (0U side strip) stacks its groups top to bottom, `SIDE_COLS` ports wide, under its
 * label. Coordinates start at (x0, y0); `w` / `h` are the device box's own size (it shrinks to its ports).
 */
function layoutDevice(lib: Library, design: RackDesign, p: Placement, face: PortFace, x0: number, y0: number, vertical = false): DeviceLayout | undefined {
  const device = placedDevice(lib, design, p);
  if (!device) return undefined;
  const groupFaces = placementGroupFacesOnRackFace(lib, design, p, face);
  if (groupFaces.length === 0) return undefined;
  const ports: PortBox[] = [];
  const legs: LegBox[] = [];
  const titles: DeviceLayout['titles'] = [];
  const groups = groupFaces.flatMap((df) => faceRows(drawOrder(cableGroupsOnFace(device, df))).flat());
  if (vertical && groups.length === 0) return undefined;
  let x = x0 + (vertical ? PAD : LABEL_W);
  let gy = y0 + (vertical ? 34 : 0);
  let bottom = y0 + 34;
  let right = x0 + LABEL_W;
  // Face rows (`faceRow`): a group starting a new row goes back to the left edge, under everything drawn so far.
  let row0 = groups[0]?.faceRow ?? 0;
  for (const g of groups) {
    if (!vertical && (g.faceRow ?? 0) !== row0) {
      row0 = g.faceRow ?? 0;
      x = x0 + LABEL_W;
      gy = bottom - PAD + GAP;
    }
    const resolved = Array.from({ length: g.count }, (_, i) => resolvePlacedPort(lib, device, p, formatPortRef({ groupId: g.id, index: i + 1 })));
    const legList = resolved.map((r) => portLegs(g, r));
    const maxLegs = Math.max(1, ...legList.map((l) => l.length));
    // Stacked connectors (housing slots) sit one above the other, in the group's order (1 at the bottom or the top).
    const stacked = isStackedLayout(g) && maxLegs > 1;
    const across = stacked ? 1 : maxLegs;
    const down = stacked ? maxLegs : 1;
    // Every port of a group gets the same block size (the widest port's), so columns line up.
    const portW = PORT_PAD * 2 + across * LEG_W + (across - 1) * LEG_GAP;
    const h = PORT_HEAD + down * LEG_H + (down - 1) * STACK_GAP + PORT_PAD;
    // Vertical: SIDE_COLS ports per line, filled row-major top to bottom.
    const rows = vertical ? Math.ceil(g.count / SIDE_COLS) : Math.max(1, g.rows);
    const cols = vertical ? Math.ceil(g.count / rows) : groupCols(g, rows);
    const top = gy + PAD + TITLE_H;
    titles.push({ key: `${g.face}:${g.id}`, text: groupTitle(g), x, y: gy + PAD + 9 });
    for (let i = 0; i < g.count; i++) {
      const cell = portCell(g, i, rows);
      const [col, row] = vertical ? [i % SIDE_COLS, Math.floor(i / SIDE_COLS)] : [cell.col, cell.row];
      const px = x + col * (portW + GAP);
      const py = top + row * (h + GAP);
      const portRef = formatPortRef({ groupId: g.id, index: i + 1 });
      ports.push({ group: g, index: i + 1, mode: resolved[i]?.mode ?? '', x: px, y: py, w: portW, h });
      legList[i].forEach((leg, k) => {
        legs.push({ ep: { placementId: p.id, portRef, connector: leg.index }, leg,
          x: px + PORT_PAD + (stacked ? 0 : k * (LEG_W + LEG_GAP)),
          y: py + PORT_HEAD + (stacked ? stackedConnectorRow(g, k + 1, down) * (LEG_H + STACK_GAP) : 0), w: LEG_W, h: LEG_H });
      });
      bottom = Math.max(bottom, py + h);
      right = Math.max(right, px + portW);
    }
    const groupW = Math.max(cols * (portW + GAP) - GAP, groupTitle(g).length * 5.5);
    right = Math.max(right, x + groupW);
    if (vertical) gy = bottom + 2;
    else x += groupW + GROUP_GAP;
  }
  return { p, device, face, x: x0, y: y0, h: Math.max(bottom - y0 + PAD, 40), w: right - x0 + PAD, ports, legs, titles };
}

interface CablingLayout {
  used: Map<string, string>;
  cross: Set<string>;
  runColor: Map<string, string>;
  devices: DeviceLayout[];
  frontLeftSide: DeviceLayout[];
  frontRightSide: DeviceLayout[];
  rearLeftSide: DeviceLayout[];
  rearRightSide: DeviceLayout[];
  leftSide: DeviceLayout[];
  rightSide: DeviceLayout[];
  legOrder: Map<string, number>;
  /** endpointKey -> connector, for event delegation and tooltips. */
  epByKey: Map<string, LegBox>;
  assemblyEnds: Map<string, { from: readonly CableEndpoint[]; to: readonly CableEndpoint[] }>;
  lines: CablingLine[];
  faces: readonly PortFace[];
  frontLeftX: number; frontX: number; frontRightX: number;
  dividerX: number;
  leftX: number; rearX: number; rightX: number;
  topY: number; width: number; height: number;
  channels: Record<CablingFace, FaceChannels>;
}

/** Everything the drawing needs that depends only on the design (not on the selection); cached per design snapshot. */
const NO_FILTER: ViewFilter = { hiddenDevices: new Set(), hiddenCables: new Set() };
const FACE_SETS: Record<string, readonly PortFace[]> = { both: ['front', 'rear'], front: ['front'], rear: ['rear'] };
const cablingLayouts = Object.fromEntries(Object.entries(FACE_SETS).map(([k, f]) => [k, memoByDesign((lib, d) => computeCablingLayout(lib, d, f))]));
const cablingLayout = (lib: Library, design: RackDesign, faces: readonly PortFace[]) =>
  cablingLayouts[faces.length === 1 ? faces[0] : 'both'](lib, design);

export function computeCablingLayout(
  lib: Library,
  design: RackDesign,
  faces: readonly PortFace[],
  filter: ViewFilter = NO_FILTER,
): CablingLayout {
  const showFront = faces.includes('front');
  const showRear = faces.includes('rear');
  const unfiltered = isUnfiltered(filter);
  const used = usedConnectors(design, lib);
  const hasRack = Boolean(lib.racks.get(design.templateId));
  const mountedIds = new Set(
    expandPlacements(lib, design)
      .filter((p) => !hasRack || !isUnmountedPlacementInstance(lib, design, p.id))
      .map((p) => p.id),
  );
  const cross = new Set([...crossRackKeys(design, lib)].filter((k) => mountedIds.has(k.split('|')[0]!)));
  const faultyRuns = designIssues(lib, design).cables;
  const runColor = new Map(design.cables.map((c) => [c.id, faultyRuns.has(c.id) ? paint.danger : lib.cableMedia.get(c.mediaId)?.color ?? paint.inkMuted]));
  // FRONT | REAR with the PDU bays (rear side): left side PDUs | rear devices | right side PDUs.
  // Rack devices line up across front and rear (same row); each box shrinks to its own ports.
  const shift = (d: DeviceLayout, dx: number) => {
    d.x += dx;
    d.ports.forEach((pt) => { pt.x += dx; });
    d.legs.forEach((l) => { l.x += dx; });
    d.titles.forEach((t) => { t.x += dx; });
  };
  const stackSide = (side: SideName, face: PortFace) => {
    const out: DeviceLayout[] = [];
    let sy = SECTION_H;
    for (const p of sideOrder(lib, design, side, face)) {
      if (!unfiltered && !deviceShown(p.id, filter)) continue;
      const l = layoutDevice(lib, design, p, face, 0, sy, true);
      if (!l) continue;
      out.push(l);
      sy += l.h + ROW_GAP;
    }
    return out;
  };
  // 0U side strips flank the block(s) of their side element's configured face(s) (`front`, `rear`, or `both`).
  const frontLeftSide = showFront ? stackSide('left', 'front') : [];
  const frontRightSide = showFront ? stackSide('right', 'front') : [];
  const rearLeftSide = showRear ? stackSide('left', 'rear') : [];
  const rearRightSide = showRear ? stackSide('right', 'rear') : [];
  const leftSide = [...frontLeftSide, ...rearLeftSide];
  const rightSide = [...frontRightSide, ...rearRightSide];
  const sideW = (xs: DeviceLayout[]) => (xs.length ? Math.max(...xs.map((d) => d.w)) + 8 : 0);
  const frontLeftW = sideW(frontLeftSide);
  const frontRightW = sideW(frontRightSide);
  const rearLeftW = sideW(rearLeftSide);
  const rearRightW = sideW(rearRightSide);
  // Columns: [left front 0U strips |] ch | FRONT | ch [| right front 0U strips] || [left rear 0U strips |] ch | REAR | ch [| right rear 0U strips].
  // Inside FRONT and REAR, each row is [left side devices | rack devices | right side devices]; rows line up across both blocks.
  const frontLeftX = 0;
  frontLeftSide.forEach((d) => shift(d, frontLeftX));
  const frontX = frontLeftX + frontLeftW + CHANNEL_W;
  interface Cell { d: DeviceLayout; column: RowColumn; rowBottom: number }
  const front: Cell[] = [];
  const rear: Cell[] = [];
  let y = SECTION_H;
  for (const row of cablingRows(lib, design, faces, (p) => unfiltered || deviceShown(p.id, filter))) {
    const frontColY: Record<RowColumn, number> = { left: y, middle: y, right: y };
    const rearColY: Record<RowColumn, number> = { left: y, middle: y, right: y };
    const placed: Cell[] = [];
    for (const { p, column } of row) {
      const hasFront = showFront && placementGroupFacesOnRackFace(lib, design, p, 'front').length > 0;
      const hasRear = showRear && placementGroupFacesOnRackFace(lib, design, p, 'rear').length > 0;
      if (!hasFront && !hasRear) continue;
      const fy = hasFront && hasRear ? Math.max(frontColY[column], rearColY[column]) : frontColY[column];
      const ry = hasFront && hasRear ? fy : rearColY[column];
      const f = hasFront ? layoutDevice(lib, design, p, 'front', 0, fy) : undefined;
      const r = hasRear ? layoutDevice(lib, design, p, 'rear', 0, ry) : undefined;
      if (!f && !r) continue;
      if (f) placed.push({ d: f, column, rowBottom: 0 });
      if (r) placed.push({ d: r, column, rowBottom: 0 });
      // Dual-face devices share `fy === ry`, so rows stay aligned across both blocks.
      if (f && r) {
        const nextY = fy + Math.max(f.h, r.h) + ROW_GAP;
        frontColY[column] = nextY;
        rearColY[column] = nextY;
      } else if (f) {
        frontColY[column] = fy + f.h + ROW_GAP;
      } else if (r) {
        rearColY[column] = ry + r.h + ROW_GAP;
      }
    }
    if (!placed.length) continue;
    const bottom = Math.max(
      frontColY.left,
      frontColY.middle,
      frontColY.right,
      rearColY.left,
      rearColY.middle,
      rearColY.right,
    ) - ROW_GAP;
    for (const c of placed) {
      c.rowBottom = bottom;
      (c.d.face === 'rear' ? rear : front).push(c);
    }
    y = bottom + ROW_GAP;
  }
  /** Column x offsets and widths in a block; the rack-device column keeps the old 240 px minimum block width. */
  const columnsOf = (cells: Cell[]) => {
    const w = (c: RowColumn) => Math.max(0, ...cells.filter((x) => x.column === c).map((x) => x.d.w));
    const width: Record<RowColumn, number> = { left: w('left'), middle: w('middle'), right: w('right') };
    const mx = width.left > 0 ? width.left + COLUMN_GAP : 0;
    const rx = mx + width.middle + (width.right > 0 && width.middle > 0 ? COLUMN_GAP : 0);
    return { x: { left: 0, middle: mx, right: rx } as Record<RowColumn, number>, width, blockW: Math.max(240, rx + width.right) + 8 };
  };
  const frontCols = columnsOf(front);
  const frontW = showFront ? frontCols.blockW : 0;
  front.forEach((c) => shift(c.d, frontX + frontCols.x[c.column]));
  const frontRightX = frontX + frontW + CHANNEL_W;
  frontRightSide.forEach((d) => shift(d, frontRightX));
  const frontHalfW = frontRightX + frontRightW;
  const dividerX = frontHalfW + BLOCK_GAP / 2;
  const leftX = showFront ? frontHalfW + BLOCK_GAP : 0;
  rearLeftSide.forEach((d) => shift(d, leftX));
  const rearX = leftX + rearLeftW + CHANNEL_W;
  const rearCols = columnsOf(rear);
  rear.forEach((c) => shift(c.d, rearX + rearCols.x[c.column]));
  const rearW = showRear ? rearCols.blockW : 0;
  const rightX = rearX + rearW + CHANNEL_W;
  rearRightSide.forEach((d) => shift(d, rightX));
  const devices = [
    ...frontLeftSide,
    ...front.map((c) => c.d),
    ...frontRightSide,
    ...rearLeftSide,
    ...rear.map((c) => c.d),
    ...rearRightSide,
  ];
  const legOrder = new Map(devices.flatMap((d) => d.legs.map((l, i) => [endpointKey(l.ep), i + (d.face === 'rear' ? 100000 : 0)] as const)));
  const width = showRear ? rightX + rearRightW : frontHalfW;
  const frontBottom = front.length ? Math.max(...front.map((c) => c.rowBottom)) : undefined;
  const rearBottom = rear.length ? Math.max(...rear.map((c) => c.rowBottom)) : undefined;
  const channels: Record<CablingFace, FaceChannels> = {
    front: { left: frontX - CHANNEL_W, right: frontX + frontW, width: CHANNEL_W, ...(frontBottom !== undefined ? { blockBottom: frontBottom } : {}) },
    rear: { left: rearX - CHANNEL_W, right: rearX + rearW, width: CHANNEL_W, ...(rearBottom !== undefined ? { blockBottom: rearBottom } : {}) },
  };
  const anchors = new Map<string, LegAnchor>();
  const epByKey = new Map<string, LegBox>();
  const leftSet = new Set(leftSide);
  const rightSet = new Set(rightSide);
  const outerSideOf = (d: DeviceLayout): CableRoute | undefined =>
    leftSet.has(d) ? 'left' : rightSet.has(d) ? 'right' : undefined;
  /**
   * A line running sideways at `exitY` toward a channel would cross another box of its row (a sidepod panel beside the
   * switch): it turns down in the gap next to its own column instead and reaches the channel along the row gap below.
   */
  const detourOf = (cells: Cell[], cols: ReturnType<typeof columnsOf>, blockX: number, ch: FaceChannels, c: Cell, l: LegBox): LegAnchor['detour'] => {
    const exitY = l.y + l.h + 2;
    const out: NonNullable<LegAnchor['detour']> = {};
    for (const side of ['left', 'right'] as const) {
      const x0 = l.x + l.w / 2;
      const x1 = side === 'left' ? ch.left + ch.width : ch.right;
      const [lo, hi] = x0 < x1 ? [x0, x1] : [x1, x0];
      const blocked = cells.some((o) => o !== c && o.d.x < hi && o.d.x + o.d.w > lo && o.d.y <= exitY && exitY <= o.d.y + o.d.h);
      if (!blocked) continue;
      const colX = blockX + cols.x[c.column];
      out[side] = { x: side === 'left' ? colX - COLUMN_GAP / 2 : colX + cols.width[c.column] + COLUMN_GAP / 2, y: c.rowBottom + ROW_GAP / 2 };
    }
    return out.left || out.right ? out : undefined;
  };
  const cellBlocks = [
    { cells: front, cols: frontCols, blockX: frontX, ch: channels.front },
    { cells: rear, cols: rearCols, blockX: rearX, ch: channels.rear },
  ];
  const detours = new Map<LegBox, NonNullable<LegAnchor['detour']>>();
  for (const { cells, cols, blockX, ch } of cellBlocks) {
    // Only rows with side devices have neighbours in the way.
    if (cells.every((c) => c.column === 'middle')) continue;
    for (const c of cells) {
      for (const l of c.d.legs) {
        const dt = detourOf(cells, cols, blockX, ch, c, l);
        if (dt) detours.set(l, dt);
      }
    }
  }
  for (const d of devices) {
    const outerSide = outerSideOf(d);
    for (const l of d.legs) {
      const k = endpointKey(l.ep);
      epByKey.set(k, l);
      // Every cable drops just below its own connector, then runs sideways to the channel (never across other ports).
      // Lines end at the connector's bottom edge, so they never cover its label.
      const detour = detours.get(l);
      anchors.set(k, { x: l.x + l.w / 2, y: l.y + l.h, gapAbove: d.y - ROW_GAP / 2, gapBelow: d.y + d.h + ROW_GAP / 2, face: d.face,
        exitY: l.y + l.h + 2, ...(outerSide ? { outerSide } : {}), ...(detour ? { detour } : {}) });
    }
  }
  const assemblies = compatibleCableAssemblies(lib, design);
  const assembliesByRunId = new Map<string, ResolvedCableAssembly[]>();
  for (const asm of assemblies) {
    let list = assembliesByRunId.get(asm.runId);
    if (!list) {
      list = [];
      assembliesByRunId.set(asm.runId, list);
    }
    list.push(asm);
  }
  const routableRuns: RoutableCableRun[] = [];
  const fromSideByAssemblyId = new Map<string, 'a' | 'b'>();
  const assemblyEnds = new Map<string, { from: readonly CableEndpoint[]; to: readonly CableEndpoint[] }>();
  for (const c of design.cables) {
    if (!unfiltered && filter.hiddenCables.has(c.mediaId)) continue;
    const asms = assembliesByRunId.get(c.id);
    if (asms) {
      for (const asm of asms) {
        if (!unfiltered && [...asm.from, ...asm.to].some((e) => !deviceShown(e.placementId, filter))) continue;
        routableRuns.push({
          id: asm.id,
          runId: c.id,
          mediaId: asm.mediaId,
          route: c.route,
          quantity: 1,
          lengthM: c.lengthM,
          from: [...asm.from],
          to: [...asm.to],
        });
        fromSideByAssemblyId.set(asm.id, asm.fromSide ?? 'a');
        assemblyEnds.set(asm.id, { from: asm.from, to: asm.to });
      }
      continue;
    }
    if (!unfiltered && !runShown(lib, c, filter)) continue;
    routableRuns.push(c);
    fromSideByAssemblyId.set(c.id, cableRunEndOrientation(lib, design, c).fromSide);
    assemblyEnds.set(c.id, { from: c.from, to: c.to });
  }
  const keyOf = (ep: CableEndpoint) => endpointKey(canonicalEndpoint(lib, design, ep));
  const pairsOf = (r: CableRun) =>
    cableConnectorPairs(
      lib.cableMedia.get(r.mediaId),
      r.from.length,
      r.to.length,
      fromSideByAssemblyId.get(r.id) ?? cableRunEndOrientation(lib, design, r).fromSide,
    );
  const topRuns = countTopBandRuns(routableRuns, anchors, keyOf, channels, BAND_Y, undefined, pairsOf);
  const topExtra = Math.max(0, topRuns - 1) * TOP_BAND_STEP;
  if (topExtra > 0) {
    for (const d of devices) {
      d.y += topExtra;
      d.ports.forEach((pt) => { pt.y += topExtra; });
      d.legs.forEach((l) => { l.y += topExtra; });
      d.titles.forEach((t) => { t.y += topExtra; });
    }
    for (const a of anchors.values()) {
      a.y += topExtra;
      a.gapAbove += topExtra;
      a.gapBelow += topExtra;
      if (a.exitY !== undefined) a.exitY += topExtra;
      if (a.detour) {
        a.detour = {
          ...(a.detour.left ? { left: { x: a.detour.left.x, y: a.detour.left.y + topExtra } } : {}),
          ...(a.detour.right ? { right: { x: a.detour.right.x, y: a.detour.right.y + topExtra } } : {}),
        };
      }
    }
    if (channels.front.blockBottom !== undefined) channels.front.blockBottom += topExtra;
    if (channels.rear.blockBottom !== undefined) channels.rear.blockBottom += topExtra;
  }
  const topY = SECTION_H + topExtra;
  const lines = routeCablingLines(routableRuns, anchors, keyOf, channels, BAND_Y + topExtra, undefined, pairsOf);
  // Tall enough for every device and every routed line (lines below the last device turn in the gap under it, clear of the channel caption).
  const height = Math.max(y + topExtra, topY + 30, ...devices.map((d) => d.y + d.h + ROW_GAP),
    ...lines.flatMap((l) => l.points.map(([, py]) => py + 14)));
  return {
    faces, used, cross, runColor, devices,
    frontLeftSide, frontRightSide, rearLeftSide, rearRightSide,
    leftSide, rightSide, legOrder, epByKey, assemblyEnds, lines,
    frontLeftX, frontX, frontRightX, dividerX, leftX, rearX, rightX,
    topY, width, height, channels,
  };
}

/** One connector block: fill, outline and its three text lines (lanes / reach / connector). */
function LegBlock({ l, fill, ink, stroke, strokeWidth, cross }: { l: LegBox; fill: string; ink: string; stroke: string; strokeWidth: number; cross: boolean }) {
  const { leg, x, y, w, h } = l;
  const lines = [leg.mode, leg.reach, genderedConnector(leg.connector, leg.cableGender)].filter((s): s is string => !!s);
  const cx = x + w / 2;
  const y0 = y + h / 2 - ((lines.length - 1) * 9) / 2 + 3;
  return (
    <>
      <rect data-k={endpointKey(l.ep)} x={x} y={y} width={w} height={h} rx={2} fill={fill} stroke={stroke} strokeWidth={strokeWidth} pointerEvents={fill === 'none' ? 'all' : undefined} />
      {cross && <text x={x + w - 2} y={y + 8} fontSize={8} fontWeight={700} textAnchor="end" fill={ink} pointerEvents="none">⇄</text>}
      {lines.map((s, k) => (
        <text key={k} x={cx} y={y0 + k * 9} fontSize={Math.min(8, (w - 4) / Math.max(1, s.length * 0.58))} fontWeight={k === 0 ? 700 : 500}
          textAnchor="middle" fill={ink} opacity={k === 0 ? 1 : 0.85} pointerEvents="none">{s}</text>
      ))}
    </>
  );
}

/** Dark / other themes: the cabling view's own fixed dark device palette. */
const DARK_DEVICE = { fill: '#1e293b', stroke: '#475569', text: '#cbd5e1' };
/** Cross-rack connectors not yet cabled: a teal of their own (light theme: a light teal), set off from the rest. */
const CROSS_FILL = { light: '#a5f3fc', dark: '#0e7490' } as const;
/** Connector fill as in the rack elevation's port glyph: cable color (tinted on light), cross-rack teal, or empty. */
const legFill = (L: CablingLayout, k: string, ls: LegStyle, light: boolean) => {
  const runId = L.used.get(k);
  return runId ? ls.tint(L.runColor.get(runId)!) : L.cross.has(k) ? CROSS_FILL[light ? 'light' : 'dark'] : light ? ls.empty : '#334155';
};
/** Connector text: dark on a cable color (and on light cross-rack teal), else the scheme's empty-cell ink. */
const legInk = (L: CablingLayout, k: string, ls: LegStyle, light: boolean) =>
  L.used.has(k) || (light && L.cross.has(k)) ? '#0f172a' : L.cross.has(k) ? '#e2e8f0' : ls.emptyInk;

/**
 * The selection-independent drawing: device boxes, ports, connectors and cable lines. Memoized on the layout, so
 * selecting, dragging or highlighting never re-renders these thousands of elements; events are delegated
 * (`data-k` = connector key, `data-run` = run id).
 */
const CablingBase = memo(function CablingBase({ L, light }: { L: CablingLayout; light: boolean }) {
  const ls = LEG_STYLE[light ? 'light' : 'dark'];
  return (
    <>
      {L.devices.map((d) => {
        // Same category colors as the rack elevation (theme-scheme aware): device block, ports on the paper color.
        const cs = light ? categoryStyle(d.device.category) : DARK_DEVICE;
        return (
          <g key={`${d.face}:${d.p.id}`}>
            <rect x={d.x + 2} y={d.y} width={d.w - 2} height={d.h} rx={4} fill={cs.fill} stroke={cs.stroke} />
            <text x={d.x + 8} y={d.y + 17} fontSize={12} fontWeight={700} fill={light ? cs.text : '#f8fafc'}>{d.p.label}</text>
            <text x={d.x + 8} y={d.y + 30} fontSize={9} fill={cs.text} opacity={light ? 0.8 : undefined}>
              {d.device.name.length > 24 ? `${d.device.name.slice(0, 23)}…` : d.device.name}
            </text>
            {d.legs.length === 0 && <text x={d.x + 8} y={d.y + d.h - 4} fontSize={8} fill={light ? cs.text : '#94a3b8'} opacity={light ? 0.6 : undefined}>{`no ${d.face} ports`}</text>}
            {d.titles.map((t) => <text key={t.key} x={t.x} y={t.y} fontSize={9} fontWeight={600} fill={light ? cs.text : '#e2e8f0'}>{t.text}</text>)}
            {d.ports.map((pt) => (
              <g key={`${pt.group.id}/${pt.index}`}>
                {/* Port colors as in the rack elevation: tinted by breakout fan-out (pluggable) or role, dark text. */}
                <rect x={pt.x} y={pt.y} width={pt.w} height={pt.h} rx={2}
                  fill={light ? (ROLE_TRAITS[pt.group.role].pluggable ? modeColor(pt.mode, true) : roleColor(pt.group.role, true)) : '#0f172a'}
                  stroke={light ? '#0f172a' : '#475569'} />
                <text x={pt.x + pt.w / 2} y={pt.y + 9} fontSize={9} fontWeight={700} textAnchor="middle" fill={light ? '#0f172a' : '#e2e8f0'}>{portName(pt.group, pt.index)}</text>
              </g>
            ))}
            {d.legs.map((l) => {
              const k = endpointKey(l.ep);
              return <LegBlock key={k} l={l} fill={legFill(L, k, ls, light)} ink={legInk(L, k, ls, light)} stroke={light ? ls.line : '#0f172a'} strokeWidth={1} cross={L.cross.has(k)} />;
            })}
          </g>
        );
      })}
      {/* Assigned cables: one line per A-B connector pair, in the cable's colour. */}
      {L.lines.map((ln) => (
        <polyline key={ln.key} data-run={ln.runId} data-asm={ln.assemblyId} points={ln.points.map((pt) => pt.join(',')).join(' ')} fill="none"
          stroke={light ? ls.tint(L.runColor.get(ln.runId)!) : L.runColor.get(ln.runId)} strokeOpacity={light ? undefined : 0.85} strokeWidth={1.5} strokeLinejoin="round" style={{ cursor: 'pointer' }} />
      ))}
    </>
  );
});

/**
 * Cabling view: every device's face drawn like its faceplate, each port split into its connector legs with
 * what runs on them. Press on a connector and drag to select several (dragging from a selected one deselects).
 * The selection splits into A (first device) and B (other devices); only cables that fit both ends are offered,
 * and the chosen one repeats in faceplate order.
 */
const BOTH: readonly PortFace[] = ['front', 'rear'];

export function CablingView({ ref, lib, design, editor, selectedCableId, onSelectCable, filter = NO_FILTER, faces = BOTH }: Props) {
  const [selection, setSelection] = useState<CableEndpoint[]>([]);
  const [route, setRoute] = useState<CableRoute | 'auto'>('auto');
  const [mediaId, setMediaId] = useState('');
  const [message, setMessage] = useState<string>();
  const drag = useRef<{ adding: boolean; keys: Set<string>; cableId: string | undefined } | undefined>(undefined);
  const [hover, setHover] = useState<string>();

  // Escape clears the highlighted run and the selection once higher UI layers are closed (ignored while typing in a field).
  useEscapeLayer('selection', true, (e) => {
    if (isEditableEscapeTarget(e.target)) return false;
    if (drag.current === undefined && selectedCableId === undefined && selection.length === 0) {
      return false;
    }
    drag.current = undefined;
    onSelectCable(undefined);
    setSelection([]);
    return true;
  });

  useEffect(() => {
    const up = () => { drag.current = undefined; };
    window.addEventListener('pointerup', up);
    return () => window.removeEventListener('pointerup', up);
  }, []);

  // Filters hide device boxes and cable polylines only; port occupancy, issues and edits always use the full design.
  const unmounted = useMemo(() => design.placements.filter((p) => isUnmountedPlacement(lib, design, p)), [lib, design]);
  const L = useMemo(
    () => (isUnfiltered(filter) ? cablingLayout(lib, design, faces) : computeCablingLayout(lib, design, faces, filter)),
    [lib, design, faces, filter],
  );
  const light = useTheme().scheme === 'light';
  const { used, cross, devices, legOrder, epByKey, leftX, frontX, rearX, rightX, width, height, channels } = L;
  const activeSelection = selection.filter((e) => epByKey.has(endpointKey(e)));
  const selected = new Set(activeSelection.map(endpointKey));
  const focus = focusedRuns(design.cables, used, selected, selectedCableId);
  const focusedLines = L.lines.filter((ln) => focus.has(ln.runId));
  const focusedLegs = [...L.used].filter(([, r]) => focus.has(r)).map(([k]) => epByKey.get(k)).filter((l): l is LegBox => !!l);
  const showFocusVeil = focusedLines.length > 0 || focusedLegs.length > 0;

  // A/B split by device, each placement's connectors sorted in faceplate order so repeats pair 1↔1, 2↔2…
  const byFaceplate = (eps: CableEndpoint[]) => {
    const pOrder = new Map<string, number>();
    for (const ep of eps) if (!pOrder.has(ep.placementId)) pOrder.set(ep.placementId, pOrder.size);
    return [...eps].sort((x, z) =>
      (pOrder.get(x.placementId)! - pOrder.get(z.placementId)!)
      || ((legOrder.get(endpointKey(x)) ?? 0) - (legOrder.get(endpointKey(z)) ?? 0)),
    );
  };
  const split = splitSelection(activeSelection, lib, design);
  const a = byFaceplate(split.a);
  const b = byFaceplate(split.b);
  const cables = applicableCables(lib, design, a, b);
  const media = pickDefaultCable(cables, mediaId, a.length > 0 && b.length > 0, (m) =>
    planCable(lib, design, a, b, m.id, route),
  );
  const plan = activeSelection.length && media ? planCable(lib, design, a, b, media.id, route) : undefined;
  const takenEp = activeSelection.find((e) => used.has(endpointKey(e)));
  const crossEp = !takenEp ? activeSelection.find((e) => cross.has(endpointKey(e))) : undefined;
  const assignError = takenEp
    ? `${endpointLabel(design, takenEp)} is already connected`
    : crossEp
      ? `${endpointLabel(design, crossEp)} is a cross-rack port`
      : plan?.error;
  const plannedMaxLen = plan && !plan.error && media
    ? Math.max(0, ...plan.runs.map((r) => estimateLengthM(lib, design, r) ?? 0))
    : 0;
  const plannedReachLim = plan && !plan.error && media && !isDirectAttach(media.type) && media.type !== 'power'
    ? minEndpointReach([...a, ...b].map((e) => endpointLeg(lib, design, e)))
    : undefined;
  const planOverLength = media?.maxLengthM && plannedMaxLen > media.maxLengthM
    ? `${media.name} length ${plannedMaxLen} m exceeds max ${media.maxLengthM} m`
    : plannedReachLim && plannedMaxLen > plannedReachLim.reachM
      ? `${media!.name} length ${plannedMaxLen} m exceeds ${plannedReachLim.opticName} max reach ${plannedReachLim.reachM} m`
      : undefined;
  const aIds = new Set(a.map((e) => e.placementId));
  const bIds = new Set(b.map((e) => e.placementId));
  const sideOf = (id: string) => (aIds.has(id) ? 'A' : bIds.has(id) ? 'B' : undefined);

  const hasSelectedConnectorForRun = (keys: ReadonlySet<string>, cableId: string | undefined): boolean => {
    if (cableId === undefined) return false;
    for (const key of keys) {
      if (used.get(key) === cableId) return true;
    }
    return false;
  };
  const setSel = (ep: CableEndpoint, on: boolean) => {
    const key = endpointKey(ep);
    setSelection((cur) => {
      const has = cur.some((e) => endpointKey(e) === key);
      if (on && !has) return [...cur, ep];
      if (!on && has) return cur.filter((e) => endpointKey(e) !== key);
      return cur;
    });
  };
  const clearSelection = () => {
    drag.current = undefined;
    setSelection([]);
    if (selectedCableId !== undefined) onSelectCable(undefined);
  };
  const down = (ep: CableEndpoint, e: PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    setMessage(undefined);
    // Cabled connectors select like free ones (click toggles, drag extends); selecting one also opens its run.
    // Selecting/deselecting connectors clears any active cable-run focus not backed by a selected connector.
    const key = endpointKey(ep);
    const runId = used.get(key);
    const adding = !selected.has(key);
    const nextKeys = new Set(selected);
    if (adding) nextKeys.add(key);
    else nextKeys.delete(key);
    const nextCableId =
      runId !== undefined && adding
        ? runId
        : hasSelectedConnectorForRun(nextKeys, selectedCableId)
          ? selectedCableId
          : undefined;
    drag.current = { adding, keys: nextKeys, cableId: nextCableId };
    setSel(ep, adding);
    if (nextCableId !== selectedCableId) onSelectCable(nextCableId);
  };
  const enter = (ep: CableEndpoint) => {
    const cur = drag.current;
    if (!cur) return;
    const key = endpointKey(ep);
    if (cur.keys.has(key) === cur.adding) return;
    if (cur.adding) cur.keys.add(key);
    else cur.keys.delete(key);
    setSel(ep, cur.adding);
    if (cur.cableId !== undefined && !hasSelectedConnectorForRun(cur.keys, cur.cableId)) {
      cur.cableId = undefined;
      onSelectCable(undefined);
    }
  };
  const target = (e: { target: EventTarget }) => (e.target as Element).closest('[data-k],[data-run]');
  const basePointerDown = (e: PointerEvent) => {
    const t = target(e);
    const k = t?.getAttribute('data-k');
    const run = t?.getAttribute('data-run');
    if (k) { const l = epByKey.get(k); if (l) down(l.ep, e); }
    else if (run) { drag.current = undefined; onSelectCable(run === selectedCableId ? undefined : run); }
    else { drag.current = undefined; onSelectCable(undefined); setSelection([]); }
  };
  const basePointerOver = (e: PointerEvent) => {
    const t = target(e);
    const k = t?.getAttribute('data-k');
    const run = t?.getAttribute('data-run');
    if (k) {
      const l = epByKey.get(k);
      if (l) enter(l.ep);
      const runId = used.get(k);
      setHover(l && `${endpointLabel(design, l.ep)} · ${l.leg.label}${runId ? ' · cabled' : ''}${cross.has(k) ? ' · cross-rack' : ''}`);
    } else if (run) {
      const asm = t?.getAttribute('data-asm');
      const ends = (asm ? L.assemblyEnds.get(asm) : undefined) ?? design.cables.find((x) => x.id === run);
      setHover(ends && `${ends.from.map((x) => endpointLabel(design, x)).join(', ')} ↔ ${ends.to.map((x) => endpointLabel(design, x)).join(', ')}`);
    } else setHover(undefined);
  };

  // Cross-rack: toggles the mark on the selection (all marked -> unmark, else mark all).
  const allCross = activeSelection.length > 0 && activeSelection.every((e) => cross.has(endpointKey(e)));
  const markCrossRack = () => {
    const r = toggleCrossRack(design, activeSelection, lib);
    if (r.error) { setMessage(r.error); return; }
    drag.current = undefined;
    editor.setCrossRack(r.crossRack);
    setMessage(`${activeSelection.length} connector${activeSelection.length > 1 ? 's' : ''} ${allCross ? 'unmarked' : 'marked cross-rack'}`);
    setSelection([]);
    if (selectedCableId !== undefined) onSelectCable(undefined);
  };

  const assign = () => {
    if (!plan || plan.error) return;
    drag.current = undefined;
    const last = editor.addCables(plan.runs).at(-1);
    setMessage(`${plan.runs.length} cable${plan.runs.length > 1 ? 's' : ''} assigned`);
    setSelection([]);
    onSelectCable(last);
  };

  return (
    <div className="cabling-view">
      <CanvasSubbar>
        <div className="cabling-bar">
          <SelectField label={`Cable (${cables.length} fit)`} value={media?.id ?? ''}
            options={cables.length ? cables.map((m) => ({ value: m.id, label: m.name })) : [{ value: '', label: 'No cable fits the selection' }]}
            disabled={!cables.length} onChange={setMediaId} />
          <SelectField<CableRoute | 'auto'> label="Route" value={route}
            options={[{ value: 'auto', label: 'auto (shorter)' }, { value: 'left', label: 'Left side' }, { value: 'right', label: 'Right side' }]}
            onChange={setRoute} />
          <span className="cabling-count muted">{`A ${a.length} · B ${b.length}`}</span>
          <Button variant="primary" disabled={!plan || !!plan.error} onClick={assign}>
            {plan && !plan.error ? `Assign ${plan.runs.length} cable${plan.runs.length > 1 ? 's' : ''}` : 'Assign'}
          </Button>
          <Button disabled={!activeSelection.length} onClick={markCrossRack}
            title="Cross-rack ports leave the rack: no in-rack cable; DC Layout assigns trunk cables to them">
            {allCross ? 'Unmark cross-rack' : 'Mark cross-rack'}
          </Button>
          <Button disabled={!activeSelection.length} onClick={clearSelection}>Clear</Button>
          {assignError && <span className="warn">{assignError}</span>}
          {!assignError && planOverLength && <span className="warn">{planOverLength}</span>}
          {unmounted.length > 0 && (
            <span className="warn">
              {lib.racks.get(design.templateId)
                ? `⚠ ${unmounted.length} unmounted (${unmounted.map((p) => p.label).join(', ')}) — remount in Elevation`
                : `⚠ Unknown rack template "${design.templateId}" — select a Rack template in the inspector`}
            </span>
          )}
          {message && <span className="muted">{message}</span>}
          <span className="cabling-status">
            <span className="muted">{`${cross.size} cross-rack`}</span>
            {hover && <span className="cabling-hover muted" title={hover}>{hover}</span>}
          </span>
        </div>
        <p className="cabling-help muted">Front and rear side by side (power inlets and PDU outlets included). Press on a connector and drag to select several; drag from a selected one to deselect. Selected devices are split into [A] and [B]; the cable repeats in port order. Click a cabled connector to open its run.</p>
      </CanvasSubbar>
      <svg ref={ref} viewBox={`0 0 ${width} ${height}`} width={width} className="drawing" style={{ touchAction: 'none' }}>
        {/* Clicking empty space clears the highlighted run and the connector selection. */}
        <rect width={width} height={height} fill={paint.paper} onPointerDown={() => { drag.current = undefined; onSelectCable(undefined); setSelection([]); }} />
        {L.frontLeftSide.length > 0 && <text x={L.frontLeftX + 4} y={14} fontSize={11} fontWeight={700} fill={paint.ink}>LEFT</text>}
        {L.faces.includes('front') && <text x={frontX + 4} y={14} fontSize={12} fontWeight={700} fill={paint.ink}>FRONT</text>}
        {L.frontRightSide.length > 0 && <text x={L.frontRightX + 4} y={14} fontSize={11} fontWeight={700} fill={paint.ink}>RIGHT</text>}
        {L.rearLeftSide.length > 0 && <text x={leftX + 4} y={14} fontSize={11} fontWeight={700} fill={paint.ink}>LEFT</text>}
        {L.faces.includes('rear') && <text x={rearX + 4} y={14} fontSize={12} fontWeight={700} fill={paint.ink}>REAR</text>}
        {L.rearRightSide.length > 0 && <text x={rightX + 4} y={14} fontSize={11} fontWeight={700} fill={paint.ink}>RIGHT</text>}
        {/* Each face block's own left / right cable channels: labelled only, on the same paper as the rest. */}
        {L.faces.flatMap((f) => [channels[f].left, channels[f].right]).map((x) => (
          <g key={`ch${x}`}>
            {!light && <rect x={x} y={L.topY} width={CHANNEL_W} height={height - L.topY} fill={paint.inkMuted} fillOpacity={0.06} />}
            <text x={x + CHANNEL_W / 2} y={height - 4} fontSize={8} textAnchor="middle" fill={paint.inkMuted}>cable channel</text>
          </g>
        ))}
        {/* Front half | rear half (each with its own channels and 0U side strips). */}
        {L.faces.length === 2 && <line x1={L.dividerX} y1={0} x2={L.dividerX} y2={height} stroke={paint.inkMuted} strokeDasharray="4 3" />}
        {devices.length === 0 && (
          <text x={10} y={SECTION_H + 16} fontSize={12} fill={paint.inkMuted}>
            {!lib.racks.get(design.templateId)
              ? `Unknown rack template "${design.templateId}" — select a Rack template in the inspector.`
              : L.faces.length === 1 && design.placements.some((p) => !isUnmountedPlacement(lib, design, p) && hasCablePorts(lib, design, p) && deviceShown(p.id, filter))
                ? `No devices on the ${L.faces[0]} face.`
                : filter.hiddenDevices.size > 0 && design.placements.some((p) => !isUnmountedPlacement(lib, design, p) && hasCablePorts(lib, design, p))
                  ? 'All devices hidden by the Devices filter.'
                  : unmounted.length > 0
                    ? 'No mounted devices placed (remount unmounted devices in Elevation).'
                    : 'No devices placed.'}
          </text>
        )}
        <g onPointerDown={basePointerDown} onPointerOver={basePointerOver} onPointerLeave={() => setHover(undefined)}>
          <CablingBase L={L} light={light} />
        </g>
        {/* Overlay (cheap, re-rendered on selection): veil over everything when runs are highlighted, then the
            highlighted runs, A/B device outlines and the selected connectors on top. */}
        <g pointerEvents="none">
          {showFocusVeil && <rect width={width} height={height} fill={paint.paper} fillOpacity={0.6} />}
          {focusedLines.map((ln) => (
            <polyline key={ln.key} points={ln.points.map((pt) => pt.join(',')).join(' ')} fill="none"
              stroke={L.runColor.get(ln.runId)} strokeWidth={3.5} strokeLinejoin="round" />
          ))}
          {focusedLegs.map((l) => {
            const k = endpointKey(l.ep);
            return <LegBlock key={`f${k}`} l={l} fill={legFill(L, k, LEG_STYLE[light ? 'light' : 'dark'], light)} ink="#0f172a" stroke="#fff" strokeWidth={2} cross={cross.has(k)} />;
          })}
          {devices.filter((d) => sideOf(d.p.id)).map((d) => (
            <g key={`ab${d.face}:${d.p.id}`}>
              <rect x={d.x + 2} y={d.y} width={d.w - 2} height={d.h} rx={4} fill="none" stroke={paint.selection} strokeWidth={2} />
              <text x={d.x + 8} y={d.y + 17} fontSize={12} fontWeight={700} fill={paint.selection} dx={-2} dy={-20 + 9}>{`[${sideOf(d.p.id)}]`}</text>
            </g>
          ))}
          {selection.map((ep) => epByKey.get(endpointKey(ep))).filter((l): l is LegBox => !!l).map((l) => (
            <LegBlock key={`s${endpointKey(l.ep)}`} l={l} fill={paint.selection} ink="#0f172a" stroke="#fff" strokeWidth={2.5} cross={cross.has(endpointKey(l.ep))} />
          ))}
        </g>
      </svg>
    </div>
  );
}
