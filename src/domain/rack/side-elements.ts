import type { DeviceDefinition, DeviceCategory } from '../device/types';
import { DEVICE_CATEGORIES, traitsOf } from '../device/categories';
import { uniqueName } from '../ids';
import type { UnitSystem } from '../units';

export type SideName = 'left' | 'right';

/** Rack faces a side space is open to. */
export type SideFaces = 'both' | 'front' | 'rear';

/**
 * A mounting position inside a side element: the unit it starts at (`position`, 1 = bottom of the rack) and its
 * height (`units`), both in the rack's unit system (RU or OU).
 */
export interface SideSlot {
  position: number;
  units: number;
}

/**
 * A space attached to the left or right of the rack body. All spaces are the same thing — a box of some width that
 * may hold some devices — told apart only by their fields:
 * - `accepts`: device categories that mount in it (missing = any; empty = none, e.g. a cable manager or side panel);
 * - `faces`: open to the front, the rear or both (a PDU bay / manifold / busbar: rear; a cable manager: front);
 * - `inside`: sits inside the rack enclosure (between rails and side panel) and adds no width to the footprint.
 * The rack's overall width is the body plus every space not `inside`.
 */
export interface SideElement {
  id: string;
  name: string;
  side: SideName;
  widthMm: number;
  depthMm: number;
  /**
   * Mounting positions inside the box. A placement names its slot by the 1-based index in this list, in stored
   * order — never re-sorted (that would move mounted devices to other slots).
   */
  slots: SideSlot[];
  weightKg: number;
  accepts?: DeviceCategory[];
  faces: SideFaces;
  inside?: boolean;
}

/** The rack a side element is built for: its depth, and its height for a full-height slot. */
export interface SideHost {
  depthMm: number;
  units: number;
}

/** Presets for "+ Left / + Right": starting values only — every field stays editable. */
export interface SidePreset {
  label: string;
  /** `fullHeightSlot`: one slot over the whole rack height; otherwise no slot (a space only). */
  values: Omit<SideElement, 'id' | 'name' | 'side' | 'depthMm' | 'slots'> & { fullHeightSlot: boolean };
}

export const SIDE_PRESETS = {
  sidepod: { label: 'Sidepod', values: { widthMm: 300, fullHeightSlot: true, weightKg: 40, faces: 'both' } },
  'pdu-bay': { label: 'PDU bay', values: { widthMm: 100, fullHeightSlot: true, weightKg: 5, faces: 'rear', inside: true, accepts: ['pdu'] } },
  'cable-manager': { label: 'Cable manager', values: { widthMm: 150, fullHeightSlot: false, weightKg: 15, faces: 'front', accepts: [] } },
  'patch-panel-holder': { label: 'Patch panel holder', values: { widthMm: 150, fullHeightSlot: true, weightKg: 10, faces: 'front', accepts: ['patch-panel'] } },
  'side-panel': { label: 'Side panel', values: { widthMm: 20, fullHeightSlot: false, weightKg: 15, faces: 'both', accepts: [] } },
  manifold: { label: 'Manifold', values: { widthMm: 100, fullHeightSlot: false, weightKg: 20, faces: 'rear', inside: true, accepts: [] } },
  'power-busbar': { label: 'Power busbar', values: { widthMm: 80, fullHeightSlot: false, weightKg: 15, faces: 'rear', inside: true, accepts: [] } },
} satisfies Record<string, SidePreset>;
export type SidePresetId = keyof typeof SIDE_PRESETS;
export const SIDE_PRESET_IDS = Object.keys(SIDE_PRESETS) as SidePresetId[];

export const FACE_LABELS: Record<SideFaces, string> = { both: 'Front + rear', front: 'Front only', rear: 'Rear only' };

/** Network racks: a PDU bay on each side; `sidepods` adds a sidepod outside each bay ("(w/ Sidepods)" templates). */
export function defaultSideElements(kind: string, rack: SideHost, sidepods = false): SideElement[] {
  if (kind !== 'network') return [];
  return (['left', 'right'] as const).flatMap((side) => {
    const s = side === 'left' ? 'l' : 'r';
    const bay = newSideElement(`pdu-bay-${s}`, 'pdu-bay', side, rack);
    return sidepods ? [bay, newSideElement(`sidepod-${s}`, 'sidepod', side, rack)] : [bay];
  });
}

export function newSideElement(
  id: string,
  preset: SidePresetId,
  side: SideName,
  rack: SideHost,
  existingNames: Iterable<string> = [],
): SideElement {
  const p: SidePreset = SIDE_PRESETS[preset];
  const { fullHeightSlot, ...values } = structuredClone(p.values);
  const baseName = `${p.label} ${side === 'left' ? 'L' : 'R'}`;
  return {
    id, name: uniqueName(baseName, existingNames), side, depthMm: rack.depthMm, ...values,
    slots: fullHeightSlot ? [{ position: 1, units: rack.units }] : [],
  };
}

/** Top unit of a slot (inclusive). */
export const slotTop = (s: SideSlot): number => s.position + s.units - 1;

/** "RU 27–28" (a one-unit range: "RU 27"). */
export function unitRangeLabel(s: SideSlot, system: UnitSystem): string {
  return s.units > 1 ? `${system} ${s.position}–${slotTop(s)}` : `${system} ${s.position}`;
}

/** A slot in pickers and messages: "Sidepod L, slot 3 (RU 27–28)" (its range is left out when the slot does not exist). */
export function sideSlotLabel(el: Pick<SideElement, 'name' | 'slots'>, n: number, system: UnitSystem): string {
  const s = el.slots[n - 1];
  const range = s ? ` (${unitRangeLabel(s, system)})` : '';
  return `${el.name}, slot ${n}${range}`;
}

/**
 * The older `slots: n` (a count): n equal divisions of the full rack height, slot 1 at the top. Slot k covers units
 * floor((n-k)·U/n)+1 … floor((n-k+1)·U/n) of a U-unit rack; 0 = no slot.
 */
export function equalSideSlots(n: number, rackUnits: number): SideSlot[] {
  const count = Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0;
  return Array.from({ length: count }, (_, i) => {
    const k = i + 1;
    const bottom = Math.floor(((count - k) * rackUnits) / count) + 1;
    const top = Math.floor(((count - k + 1) * rackUnits) / count);
    return { position: bottom, units: Math.max(1, top - bottom + 1) };
  });
}

const slotsOverlap = (a: SideSlot, b: SideSlot): boolean => a.position <= slotTop(b) && b.position <= slotTop(a);

/** True when the slot lies inside the rack's units. */
export const slotInRack = (s: SideSlot, rackUnits: number): boolean => s.position >= 1 && slotTop(s) <= rackUnits;

/**
 * What is wrong with slot `n` (1-based) of `el` on a rack: it reaches outside the rack's units, or it overlaps another
 * slot of the element. Slots are never moved or clamped to fix this — the Racks editor and the placements report it.
 */
export function sideSlotProblem(
  el: Pick<SideElement, 'name' | 'slots'>,
  n: number,
  rack: { units: number; unitSystem: UnitSystem },
): string | undefined {
  const s = el.slots[n - 1];
  if (!s) return undefined;
  if (!slotInRack(s, rack.units)) {
    return `${el.name} slot ${n} (${unitRangeLabel(s, rack.unitSystem)}) is outside the rack (${unitRangeLabel({ position: 1, units: rack.units }, rack.unitSystem)})`;
  }
  const other = el.slots.findIndex((o, i) => i !== n - 1 && slotsOverlap(s, o));
  return other < 0 ? undefined : `${el.name} slot ${n} (${unitRangeLabel(s, rack.unitSystem)}) overlaps slot ${other + 1} (${unitRangeLabel(el.slots[other], rack.unitSystem)})`;
}

/**
 * Units a side-mounted device takes in its slot: a 0U device (vertical PDU) fills the slot; a device `deviceUnits`
 * high (e.g. a 2RU sidepod patch panel) sits at the TOP of the slot. Drawing and cable lengths both use this.
 */
export function sideMountSpan(slot: SideSlot, deviceUnits: number): SideSlot {
  if (deviceUnits <= 0) return slot;
  return { position: slotTop(slot) - deviceUnits + 1, units: deviceUnits };
}

/** A new one-unit slot at the highest unit no slot of the element covers, if any. */
export function nextFreeSideSlot(el: Pick<SideElement, 'slots'>, rackUnits: number): SideSlot | undefined {
  for (let u = rackUnits; u >= 1; u--) {
    if (!el.slots.some((s) => s.position <= u && u <= slotTop(s))) return { position: u, units: 1 };
  }
  return undefined;
}

/** Elements on one side, ordered from the rack body outward. */
export function elementsOn(elements: readonly SideElement[], side: SideName): SideElement[] {
  return elements.filter((e) => e.side === side);
}

/** True when the device's category may mount in the space. */
export const sideAccepts = (e: Pick<SideElement, 'accepts'>, device: Pick<DeviceDefinition, 'category'>): boolean =>
  !traitsOf(device.category).facility && (!e.accepts || e.accepts.includes(device.category));

/** Categories a space accepts, for display: "any", "none" or the labels. */
export function acceptsLabel(e: Pick<SideElement, 'accepts'>): string {
  if (!e.accepts) return 'any device';
  if (e.accepts.length === 0) return 'nothing';
  return e.accepts.map((c) => traitsOf(c).label).join(', ');
}

/** Default-placement order: the most specific space first (a PDU bay before a sidepod that takes anything). */
export const sidePriority = (e: Pick<SideElement, 'accepts'>): number => e.accepts?.length ?? DEVICE_CATEGORIES.length;

/** True when the space is shown on (and reached from) that rack face. */
export const onFace = (e: Pick<SideElement, 'faces'>, face: 'front' | 'rear'): boolean => e.faces === 'both' || e.faces === face;

/** True when the element sits inside the rack enclosure (PDU bay) and takes no floor space. */
export const isInternal = (e: Pick<SideElement, 'inside'>): boolean => !!e.inside;

const wholeUnit = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? Math.max(1, Math.round(v)) : 1);

/**
 * Slots with whole positions and heights of at least 1 (non-finite -> 1). A slot is never dropped, moved inside the
 * rack or reordered: that would shift the slot numbers placements use. Unchanged input is returned as is.
 */
export function normalizeSideSlots(slots: SideSlot[]): SideSlot[] {
  if (!Array.isArray(slots)) return [];
  let changed = false;
  const out = slots.map((s: Partial<SideSlot> | undefined): SideSlot => {
    const position = wholeUnit(s?.position);
    const units = wholeUnit(s?.units);
    if (s && position === s.position && units === s.units) return { ...s, position, units };
    changed = true;
    return { position, units };
  });
  return changed ? out : slots;
}

/** Footprints, presets, and numeric bounds for side elements. */
export function normalizeSideElement(e: SideElement): SideElement {
  const widthMm = typeof e.widthMm === 'number' ? (Number.isFinite(e.widthMm) ? Math.max(1, e.widthMm) : 1) : e.widthMm;
  const depthMm = typeof e.depthMm === 'number' ? (Number.isFinite(e.depthMm) ? Math.max(1, e.depthMm) : 1) : e.depthMm;
  const slots = normalizeSideSlots(e.slots);
  const weightKg = typeof e.weightKg === 'number' ? (Number.isFinite(e.weightKg) ? Math.max(0, e.weightKg) : 0) : e.weightKg;
  if (widthMm === e.widthMm && depthMm === e.depthMm && slots === e.slots && weightKg === e.weightKg) return e;
  return { ...e, widthMm, depthMm, slots, weightKg };
}

/** Footprint width: rack body plus the side elements outside it (internal ones such as PDU bays excluded). */
export function overallWidthMm(bodyWidthMm: number, elements: readonly SideElement[]): number {
  return bodyWidthMm + elements.filter((e) => !isInternal(e)).reduce((n, e) => n + e.widthMm, 0);
}

/** Raised-floor tile edge (mm). */
export const FLOOR_TILE_MM = 600;

/** Tiles for a length: rounded up to whole tiles, or half tiles when `half` (a row's rack pitch). */
const tilesFor = (mm: number, half: boolean) => {
  const t = mm / FLOOR_TILE_MM;
  return Math.max(half ? 0.5 : 1, half ? Math.ceil(t * 2 - 1e-9) / 2 : Math.ceil(t - 1e-9));
};

/**
 * Floor tiles a rack takes — **computed, not set**: wide = overall width (body + side elements outside it) over the
 * 600 mm tile, rounded up to half a tile (two 900 mm racks share 3 tiles); deep = rack depth, rounded up to whole tiles.
 * E.g. 600 mm body + 2 x 300 mm sidepods = 1200 mm = 2 tiles.
 */
export function footprintTiles(rack: { widthMm: number; depthMm: number; sideElements: readonly SideElement[] }): { wide: number; deep: number } {
  return { wide: tilesFor(overallWidthMm(rack.widthMm, rack.sideElements), true), deep: tilesFor(rack.depthMm, false) };
}

/** Old `kind` field -> the equivalent fields (pdu-bay: inside, rear, PDUs; cable-manager: front, nothing; other: zero-U). */
export function migrateSideKind(e: Record<string, unknown>): Record<string, unknown> {
  if (!('kind' in e)) return e.faces ? e : { ...e, faces: 'both' };
  const { kind, ...rest } = e;
  const zeroU = DEVICE_CATEGORIES.filter((c) => traitsOf(c).allowsZeroU);
  const by: Record<string, Partial<SideElement>> = {
    sidepod: { faces: 'both' },
    'pdu-bay': { faces: 'rear', inside: true, accepts: ['pdu'] },
    'cable-manager': { faces: 'front', accepts: [] },
    other: { faces: 'both', accepts: zeroU },
  };
  return { ...rest, ...(by[String(kind)] ?? { faces: 'both' }) };
}

/** Older `slots: n` (a count of equal full-height divisions) -> the slot list, on a rack of `rackUnits` units. */
export function migrateSideSlots(e: Record<string, unknown>, rackUnits: number): Record<string, unknown> {
  return Array.isArray(e.slots) ? e : { ...e, slots: equalSideSlots(Number(e.slots ?? 0), rackUnits) };
}
