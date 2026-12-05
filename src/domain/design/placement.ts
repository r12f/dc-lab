import type { DeviceDefinition, PortFace } from '../device/types';
import { categoryPickerLabel, isRepeatable, traitsOf } from '../device/categories';
import { repeatCount, sizedDevice } from './sizing';
import type { RackTemplate } from '../rack/types';
import { acceptsLabel, sideAccepts, sideMountSpan, sidePriority, sideSlotProblem, slotInRack, type SideElement, type SideSlot } from '../rack/side-elements';
import { unitsIn } from '../units';
import type { Library } from '../library/library';
import type { Mount, Placement, RackDesign } from './types';

export interface UnitSpan {
  bottom: number;
  top: number;
  faces: PortFace[];
}

export function isFullDepth(device: DeviceDefinition, rack: RackTemplate): boolean {
  return device.depthMm > rack.depthMm / 2;
}

export function sameMount(a: Mount, b: Mount): boolean {
  if (a.kind === 'rack') {
    return b.kind === 'rack' && a.position === b.position && a.face === b.face;
  }
  const _: 'side' = a.kind;
  void _;
  return b.kind === 'side' && a.elementId === b.elementId && a.slot === b.slot;
}

/** Units and faces a rack-mounted device blocks; undefined for side mounts. */
export function spanOf(device: DeviceDefinition, rack: RackTemplate, mount: Mount): UnitSpan | undefined {
  if (mount.kind !== 'rack') return undefined;
  const units = Math.max(1, unitsIn(device.height, rack.unitSystem));
  const faces: PortFace[] = isFullDepth(device, rack) ? ['front', 'rear'] : [mount.face];
  return { bottom: mount.position, top: mount.position + units - 1, faces };
}

/**
 * RU devices go into RU racks, OU devices into OU racks (19" vs 21" mounting); 0U devices (side-mounted
 * PDUs, patch panels) and side-only devices (sidepod patch panels) fit either: they mount beside the rails.
 */
export function unitSystemProblem(device: DeviceDefinition, rack: RackTemplate): string | undefined {
  const traits = traitsOf(device.category);
  if (device.height.units === 0 || device.height.system === rack.unitSystem || traits.filler || traits.sideOnly) return undefined;
  return `${device.height.system} device does not fit a ${rack.unitSystem} rack`;
}

/**
 * True when the device mounts only in a side-element slot: a 0U device (vertical PDU) or a side-only category
 * (sidepod patch panel). Such devices default to, and are recovered into, a free side slot.
 */
export function needsSideSlot(device: Pick<DeviceDefinition, 'category' | 'height'>): boolean {
  return device.height.units === 0 || !!traitsOf(device.category).sideOnly;
}

/** Slot `n` (1-based) of a side element, if it exists. */
export function sideSlotOf(el: Pick<SideElement, 'slots'>, n: number): SideSlot | undefined {
  return Number.isInteger(n) && n >= 1 ? el.slots[n - 1] : undefined;
}

/** True when the device (0U: any height) fits the slot's height, in the rack's units. */
export function fitsSideSlot(device: Pick<DeviceDefinition, 'height'>, slot: SideSlot, rack: Pick<RackTemplate, 'unitSystem'>): boolean {
  return unitsIn(device.height, rack.unitSystem) <= slot.units;
}

/**
 * 1-based bottom unit (`RU` / `OU`) occupied by `p` on `design`: `mount.position` for rack-body placements, or
 * `sideMountSpan(slot, deviceUnits).position` for side-element placements (`undefined` when the template or side slot
 * does not exist).
 */
export function mountedUnitPosition(
  lib: Library,
  design: Pick<RackDesign, 'templateId'>,
  p: Pick<Placement, 'deviceId' | 'mount'>,
): number | undefined {
  if (p.mount.kind === 'rack') return p.mount.position;
  const rack = lib.racks.get(design.templateId);
  if (!rack) return undefined;
  const mount = p.mount;
  const el = rack.sideElements.find((e) => e.id === mount.elementId);
  const slot = el && sideSlotOf(el, mount.slot);
  if (!slot) return undefined;
  const dev = lib.devices.get(p.deviceId);
  return sideMountSpan(slot, dev ? unitsIn(dev.height, rack.unitSystem) : 0).position;
}

/** Devices that can go into `rack` (non-facility, same unit system or 0U). */
export function fitsRackUnits(device: DeviceDefinition, rack: RackTemplate): boolean {
  return !traitsOf(device.category).facility && !unitSystemProblem(device, rack);
}

function spansOverlap(a: UnitSpan, b: UnitSpan): boolean {
  return a.bottom <= b.top && b.bottom <= a.top && a.faces.some((f) => b.faces.includes(f));
}

/**
 * True when `p` cannot be drawn at a physical unit or side-element slot on the design's rack template:
 * missing template, room-level facility or invalid 0U device, removed/incompatible side element (`!sideAccepts`),
 * unknown side slot (not in `el.slots`), a slot reaching outside the rack, a device too tall for its slot, a
 * side-only device on the rack body, RU/OU unit-system mismatch, or rack unit span outside `1..rack.units`.
 */
export function isUnmountedPlacement(lib: Library, design: RackDesign, p: Placement): boolean {
  const rack = lib.racks.get(design.templateId);
  if (!rack) return true;
  const raw = lib.devices.get(p.deviceId);
  if (raw) {
    const traits = traitsOf(raw.category);
    if (traits.facility) return true;
    if (raw.height.units === 0 && !traits.allowsZeroU) return true;
  }
  const mount = p.mount;
  if (mount.kind === 'side') {
    const el = rack.sideElements.find((e) => e.id === mount.elementId);
    const slot = el && sideSlotOf(el, mount.slot);
    if (!el || !slot || !slotInRack(slot, rack.units)) return true;
    return Boolean(raw && (!sideAccepts(el, raw) || !fitsSideSlot(raw, slot, rack)));
  }
  if (raw && traitsOf(raw.category).sideOnly) return true;
  const sized = raw ? sizedDevice(raw, rack, p.repeat, p.mount) : undefined;
  if (sized && unitSystemProblem(sized, rack)) return true;
  const units = sized ? Math.max(1, unitsIn(sized.height, rack.unitSystem)) : 1;
  const bottom = mount.position;
  const top = bottom + units - 1;
  return bottom < 1 || top > rack.units;
}

function placementRackRepeat(design: RackDesign, id: string | undefined): number | undefined {
  const p = id ? design.placements.find((x) => x.id === id) : undefined;
  return p && p.mount.kind === 'rack' ? p.repeat : undefined;
}

/** Why `device` cannot go at `mount` in `design` (ignoring `ignoreId`), or undefined if it fits. */
export function placementProblem(
  lib: Library,
  design: RackDesign,
  device: DeviceDefinition,
  mount: Mount,
  ignoreId?: string,
  /** Copies of a repeatable device; defaults to the rack-mounted placement being moved, else 1. */
  repeat = placementRackRepeat(design, ignoreId),
): string | undefined {
  const rack = lib.racks.get(design.templateId);
  if (!rack) return 'Unknown rack template';
  const resolved = lib.devices.get(device.id) ?? device;
  const traits = traitsOf(resolved.category);
  if (traits.facility) {
    return `${categoryPickerLabel(resolved.category)} is room-level facility equipment, not rack-mounted`;
  }
  if (resolved.height.units === 0 && !traits.allowsZeroU) {
    return `${categoryPickerLabel(resolved.category)} height must be at least 1 ${resolved.height.system}`;
  }
  if (mount.kind === 'side') {
    const el = rack.sideElements.find((e) => e.id === mount.elementId);
    if (!el) return 'Unknown side element';
    if (!sideAccepts(el, resolved)) return `${el.name} does not accept ${traits.label} (takes ${acceptsLabel(el)})`;
    const slot = sideSlotOf(el, mount.slot);
    if (!slot) return `${el.name} has no slot ${mount.slot}`;
    const slotProblem = sideSlotProblem(el, mount.slot, rack);
    if (slotProblem) return slotProblem;
    if (!fitsSideSlot(resolved, slot, rack)) return `Too tall for ${el.name} slot ${mount.slot} (${slot.units}${rack.unitSystem})`;
    const taken = design.placements.some(
      (p) =>
        p.id !== ignoreId &&
        !isUnmountedPlacement(lib, design, p) &&
        p.mount.kind === 'side' &&
        p.mount.elementId === mount.elementId &&
        p.mount.slot === mount.slot,
    );
    return taken ? 'Side slot occupied' : undefined;
  }
  if (traits.sideOnly) return `${categoryPickerLabel(resolved.category)} mounts only in a side element slot (sidepod), not on the rack body`;
  device = sizedDevice(resolved, rack, repeat, mount);
  if (device.height.units === 0) return '0U device mounts in a side element (PDU bay / sidepod), not in the rack body';
  const sys = unitSystemProblem(device, rack);
  if (sys) return sys;
  const span = spanOf(device, rack, mount);
  if (!span) return undefined;
  if (span.bottom < 1 || span.top > rack.units) return `Does not fit (units ${span.bottom}-${span.top} of ${rack.units})`;
  for (const other of design.placements) {
    if (other.id === ignoreId || isUnmountedPlacement(lib, design, other)) continue;
    const od = lib.devices.get(other.deviceId);
    const os = od && spanOf(sizedDevice(od, rack, other.repeat, other.mount), rack, other.mount);
    if (os && spansOverlap(span, os)) return `Overlaps ${other.label}`;
  }
  return undefined;
}

/** Lowest free rack position for a device on `face`, if any. */
export function firstFreePosition(
  lib: Library,
  design: RackDesign,
  device: DeviceDefinition,
  face: PortFace = 'front',
  ignoreId?: string,
  repeat = placementRackRepeat(design, ignoreId),
): number | undefined {
  const rack = lib.racks.get(design.templateId);
  if (!rack) return undefined;
  for (let pos = 1; pos <= rack.units; pos++) {
    if (!placementProblem(lib, design, device, { kind: 'rack', position: pos, face }, ignoreId, repeat)) return pos;
  }
  return undefined;
}

export interface PlacementInstance extends Placement {
  /** Original placement id in `design.placements` (`p.id`). */
  sourcePlacementId: string;
  /** 0-based copy index (`0 .. copyCount - 1`, bottom to top). */
  copyIndex: number;
  /** Total stacked copies in the source placement (`>= 1`). */
  copyCount: number;
}

/** Strips an `@<copyNum>` (`copyNum >= 2`) instance suffix back to the source placement id. */
export function basePlacementId(placementId: string): string {
  const m = /^(.*)@(\d+)$/.exec(placementId);
  return m && Number(m[2]) >= 2 ? m[1] : placementId;
}

/** Instance id for 0-based `copyIndex` (`0` -> `placementId`, `k > 0` -> `${placementId}@${k + 1}`). */
export function placementInstanceId(placementId: string, copyIndex: number): string {
  return copyIndex <= 0 ? placementId : `${placementId}@${copyIndex + 1}`;
}

/** Source placement in `design.placements` for `placementId` (literal match first, else `basePlacementId`). */
export function resolveBasePlacement(design: RackDesign, placementId: string): Placement | undefined {
  return (
    design.placements.find((p) => p.id === placementId) ??
    design.placements.find((p) => p.id === basePlacementId(placementId))
  );
}

function repeatedLabelsFor(
  label: string,
  count: number,
  takenLabels: Set<string>,
): string[] {
  if (count <= 1) return [label];
  const m = /^(.*?)(\d+)$/.exec(label);
  if (m) {
    const prefix = m[1];
    const pad = m[2].length;
    const start = Number(m[2]);
    const cands = Array.from({ length: count }, (_, k) => `${prefix}${String(start + k).padStart(pad, '0')}`);
    if (cands.slice(1).every((c) => !takenLabels.has(c))) {
      for (let k = 1; k < cands.length; k++) takenLabels.add(cands[k]);
      return cands;
    }
  }
  const fallback = Array.from({ length: count }, (_, k) => `${label}#${k + 1}`);
  for (const f of fallback) takenLabels.add(f);
  return fallback;
}

/** Human-readable instance label (`SRV1`..`SRVN`) for `placementId` in `design`, even without `lib`. */
export function placementInstanceLabel(design: RackDesign, placementId: string): string | undefined {
  const src = resolveBasePlacement(design, placementId);
  if (!src) return undefined;
  let copyIndex = 0;
  if (placementId !== src.id) {
    const m = /^(.*)@(\d+)$/.exec(placementId);
    if (!m || m[1] !== src.id) return undefined;
    copyIndex = Number(m[2]) - 1;
  }
  const total = src.mount.kind === 'rack' ? Math.max(1, Math.floor(src.repeat ?? 1)) : 1;
  if (copyIndex < 0 || copyIndex >= total) return undefined;
  if (total <= 1) return src.label;
  const taken = new Set(design.placements.map((p) => p.label));
  for (const p of design.placements) {
    const n = p.mount.kind === 'rack' ? Math.max(1, Math.floor(p.repeat ?? 1)) : 1;
    const labels = repeatedLabelsFor(p.label, n, taken);
    if (p.id === src.id) return labels[copyIndex];
  }
  return undefined;
}

interface ExpandedCacheEntry {
  placementsRef: Placement[];
  snap: Placement[];
  repeats: (number | undefined)[];
  labels: string[];
  positions: number[];
  mountTargets: string[];
  list: PlacementInstance[];
  byId: Map<string, PlacementInstance>;
}

const expandedCache = new WeakMap<Library, WeakMap<RackDesign, ExpandedCacheEntry>>();

function getExpandedIndex(lib: Library, design: RackDesign): ExpandedCacheEntry {
  let perLib = expandedCache.get(lib);
  if (!perLib) {
    perLib = new WeakMap();
    expandedCache.set(lib, perLib);
  }
  const cur = perLib.get(design);
  const pls = design.placements;
  if (
    cur &&
    cur.placementsRef === pls &&
    cur.snap.length === pls.length &&
    pls.every(
      (p, i) =>
        cur.snap[i] === p &&
        cur.repeats[i] === p.repeat &&
        cur.labels[i] === p.label &&
        cur.positions[i] === (p.mount.kind === 'rack' ? p.mount.position : p.mount.slot) &&
        cur.mountTargets[i] === (p.mount.kind === 'rack' ? p.mount.face : p.mount.elementId),
    )
  ) {
    return cur;
  }

  const rack = lib.racks.get(design.templateId);
  const takenLabels = new Set(pls.map((p) => p.label));
  const list: PlacementInstance[] = [];
  const byId = new Map<string, PlacementInstance>();

  for (const p of pls) {
    const raw = lib.devices.get(p.deviceId);
    const n = raw && p.mount.kind === 'rack' ? repeatCount(raw, p.repeat) : 1;
    if (n <= 1 || p.mount.kind !== 'rack') {
      const inst: PlacementInstance = {
        ...p,
        repeat: undefined,
        sourcePlacementId: p.id,
        copyIndex: 0,
        copyCount: 1,
      };
      list.push(inst);
      byId.set(inst.id, inst);
      continue;
    }
    const perCopyUnits = raw
      ? rack
        ? Math.max(1, unitsIn(sizedDevice(raw, rack, 1).height, rack.unitSystem))
        : Math.max(1, raw.height.units)
      : 1;
    const labels = repeatedLabelsFor(p.label, n, takenLabels);
    for (let k = 0; k < n; k++) {
      const id = placementInstanceId(p.id, k);
      const inst: PlacementInstance = {
        ...p,
        id,
        label: labels[k],
        mount: { kind: 'rack', position: p.mount.position + k * perCopyUnits, face: p.mount.face },
        repeat: undefined,
        sourcePlacementId: p.id,
        copyIndex: k,
        copyCount: n,
      };
      list.push(inst);
      byId.set(id, inst);
    }
  }

  const entry: ExpandedCacheEntry = {
    placementsRef: pls,
    snap: [...pls],
    repeats: pls.map((p) => p.repeat),
    labels: pls.map((p) => p.label),
    positions: pls.map((p) => (p.mount.kind === 'rack' ? p.mount.position : p.mount.slot)),
    mountTargets: pls.map((p) => (p.mount.kind === 'rack' ? p.mount.face : p.mount.elementId)),
    list,
    byId,
  };
  perLib.set(design, entry);
  return entry;
}

/**
 * Expands every placement in `design` into its individual physical device instances (`1` for normal or side-mounted
 * placements, `repeatCount(device, p.repeat)` stacked bottom-to-top for rack-mounted repeatable placements).
 */
export function expandPlacements(lib: Library, design: RackDesign): PlacementInstance[] {
  return getExpandedIndex(lib, design).list;
}

/** O(1) lookup of a single expanded physical placement instance (`p.id` or `${p.id}@${copyNum}`) in `design`. */
export function findPlacementInstance(lib: Library, design: RackDesign, placementId: string): PlacementInstance | undefined {
  return getExpandedIndex(lib, design).byId.get(placementId);
}

/** True when `placementId` does not resolve to a live instance or its source placement is unmounted on the rack template. */
export function isUnmountedPlacementInstance(lib: Library, design: RackDesign, placementId: string): boolean {
  const inst = findPlacementInstance(lib, design, placementId);
  if (!inst) return true;
  const src = design.placements.find((p) => p.id === inst.sourcePlacementId);
  return !src || isUnmountedPlacement(lib, design, src);
}

export function nextLabel(design: RackDesign, prefix: string): string {
  const used = new Set<string>();
  for (const p of design.placements) {
    used.add(p.label);
    const r = p.mount.kind === 'rack' ? Math.max(1, Math.floor(p.repeat ?? 1)) : 1;
    if (r > 1) {
      const m = /^(.*?)(\d+)$/.exec(p.label);
      if (m) {
        const base = Number(m[2]);
        const pad = m[2].length;
        for (let k = 1; k < r; k++) used.add(`${m[1]}${String(base + k).padStart(pad, '0')}`);
      }
    }
  }
  let i = 1;
  while (used.has(`${prefix}${i}`)) i++;
  return `${prefix}${i}`;
}

export function newPlacement(id: string, deviceId: string, label: string, mount: Mount): Placement {
  return { id, deviceId, label, mount, portSettings: {}, groupSettings: {} };
}

/**
 * A copy of a placement: same item, height, profile and port settings; next free label; mounted at the nearest
 * free spot — right above the source, else the closest free unit (side devices: first free side slot).
 * Cables are not copied. Undefined when the rack has no room.
 */
export function duplicatePlacement(lib: Library, design: RackDesign, id: string, newId: string): Placement | undefined {
  const src = design.placements.find((p) => p.id === id);
  const device = src && lib.devices.get(src.deviceId);
  const rack = lib.racks.get(design.templateId);
  if (!src || !device || !rack) return undefined;
  let mount: Mount | undefined;
  if (src.mount.kind === 'rack' && !needsSideSlot(device)) {
    const face = src.mount.face;
    const h = sizedDevice(device, rack, src.repeat).height.units;
    const fits = (pos: number) => pos >= 1 && pos <= rack.units
      && !placementProblem(lib, design, device, { kind: 'rack', position: pos, face }, undefined, src.repeat);
    const from = src.mount.position;
    const order = [from + h, ...Array.from({ length: rack.units }, (_, i) => i + 1)
      .sort((a, b) => Math.abs(a - from) - Math.abs(b - from) || b - a)];
    const pos = order.find(fits);
    if (pos !== undefined) mount = { kind: 'rack', position: pos, face };
  } else {
    mount = firstFreeSideSlot(lib, design, device);
  }
  if (!mount) return undefined;
  const label = nextLabel(design, src.label.replace(/\d+$/, '') || traitsOf(device.category).labelPrefix);
  const cloned = structuredClone(src);
  if (mount.kind !== 'rack' || !isRepeatable(device)) delete cloned.repeat;
  return { ...cloned, id: newId, label, mount };
}

/**
 * First free side-element slot that accepts the device and is tall enough for it (and is itself inside the rack and
 * clear of other slots); the most specific space (e.g. PDU bay) first, then slots in stored order.
 */
export function firstFreeSideSlot(
  lib: Library,
  design: RackDesign,
  device: DeviceDefinition,
  ignoreId?: string,
): Mount | undefined {
  const rack = lib.racks.get(design.templateId);
  if (!rack) return undefined;
  const ordered = [...rack.sideElements].sort((a, b) => sidePriority(a) - sidePriority(b));
  for (const el of ordered) {
    for (let slot = 1; slot <= el.slots.length; slot++) {
      const mount: Mount = { kind: 'side', elementId: el.id, slot };
      if (!placementProblem(lib, design, device, mount, ignoreId)) return mount;
    }
  }
  return undefined;
}

/**
 * Default mount: zero-U and side-only devices go to a free side slot that fits them (never the rack body), everything
 * else to the lowest free unit.
 */
export function defaultMount(lib: Library, design: RackDesign, device: DeviceDefinition): Mount | undefined {
  if (needsSideSlot(device)) return firstFreeSideSlot(lib, design, device);
  const pos = firstFreePosition(lib, design, device);
  return pos === undefined ? undefined : { kind: 'rack', position: pos, face: 'front' };
}

/**
 * Free mount to relocate an existing `placement` to when it has a mount problem: accounts for `placement.repeat`
 * (ignoring `placement` itself), keeps `0U` and side-only devices in side slots, and for rack placements searches the
 * placement's current `face` before falling back to the opposite face.
 */
export function recoveryMount(lib: Library, design: RackDesign, placement: Placement): Mount | undefined {
  const device = lib.devices.get(placement.deviceId);
  if (!device) return undefined;
  if (needsSideSlot(device)) return firstFreeSideSlot(lib, design, device, placement.id);
  if (placement.mount.kind === 'side' && repeatCount(device, placement.repeat, placement.mount) <= 1) {
    const side = firstFreeSideSlot(lib, design, device, placement.id);
    if (side) return side;
  }
  const effRepeat = repeatCount(device, placement.repeat, placement.mount);
  const faces: PortFace[] =
    placement.mount.kind === 'rack' && placement.mount.face === 'rear' ? ['rear', 'front'] : ['front', 'rear'];
  for (const face of faces) {
    const pos = firstFreePosition(lib, design, device, face, placement.id, effRepeat);
    if (pos !== undefined) return { kind: 'rack', position: pos, face };
  }
  return undefined;
}
