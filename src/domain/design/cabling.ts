import type { Library } from '../library/library';
import type { RackTemplate } from '../rack/types';
import { elementsOn, isInternal } from '../rack/side-elements';
import { UNIT_MM, unitsIn } from '../units';
import type { CableEndpoint, CableRoute, CableRun, Placement, RackDesign } from './types';
import { basePlacementId, findPlacementInstance, isUnmountedPlacement, isUnmountedPlacementInstance, resolveBasePlacement } from './placement';
import { placedDevice } from './sizing';
import { findProfile } from '../device/breakout';
import { resolvePort } from '../device/port-settings';
import { findGroup, parsePortRef } from '../device/ports';
import { endFits, portLegs, type PortLeg } from '../ports/legs';

/** Slack for bend radius at both ends; rounding up to ROUND_M adds the rest (0.5 m slack on top double-counted it). */
const SLACK_M = 0.2;
const ROUND_M = 0.5;

/** Physical position of an endpoint: height above the rack floor (mm) and horizontal distance to each channel (mm). */
interface EndpointPos {
  heightMm: number;
  toChannelMm: Record<CableRoute, number>;
}

function endpointPos(lib: Library, design: RackDesign, rack: RackTemplate, ep: CableEndpoint): EndpointPos | undefined {
  if (isUnmountedPlacementInstance(lib, design, ep.placementId)) return undefined;
  const p = findPlacementInstance(lib, design, ep.placementId);
  const d = p && placedDevice(lib, design, p);
  if (!p || !d) return undefined;
  const unitMm = UNIT_MM[rack.unitSystem];
  const totalMm = rack.units * unitMm;
  const half = rack.widthMm / 2;
  if (p.mount.kind === 'rack') {
    const units = Math.max(1, unitsIn(d.height, rack.unitSystem));
    if (p.mount.position < 1 || p.mount.position + units - 1 > rack.units) return undefined;
    return { heightMm: (p.mount.position - 1 + units / 2) * unitMm, toChannelMm: { left: half, right: half } };
  }
  const mount = p.mount;
  const el = rack.sideElements.find((e) => e.id === mount.elementId);
  if (!el || mount.slot < 1 || mount.slot > el.slots) return undefined;
  const slotH = totalMm / Math.max(1, el.slots);
  // A vertical PDU's outlets run down the strip in port order: an outlet sits at its own height, not the strip's middle.
  const outlets = d.ports.filter((g) => g.role === 'outlet');
  const ref = parsePortRef(ep.portRef);
  const og = ref && outlets.find((g) => g.id === ref.groupId);
  const nOut = outlets.reduce((n, g) => n + g.count, 0);
  const at = og && ref ? outlets.slice(0, outlets.indexOf(og)).reduce((n, g) => n + g.count, 0) + ref.index - 1 : undefined;
  const top = totalMm - (mount.slot - 1) * slotH;
  const heightMm = at !== undefined && nOut > 0 ? top - ((at + 0.5) / nOut) * slotH : top - slotH / 2;
  // Distance from the element centre to the body edge on its side, through nearer elements.
  const same = elementsOn(rack.sideElements, el.side);
  // Internal elements (PDU bays) sit inside the enclosure and add no distance for elements outside them.
  const inner = same.slice(0, same.indexOf(el)).filter((e) => !isInternal(e)).reduce((n, e) => n + e.widthMm, 0) + el.widthMm / 2;
  const toChannelMm: Record<CableRoute, number> = el.side === 'left'
    ? { left: inner, right: inner + rack.widthMm }
    : { right: inner, left: inner + rack.widthMm };
  return { heightMm, toChannelMm };
}

/** Estimated length of one cable of a run (m), to its farthest B end, rounded up to 0.5 m; undefined if an endpoint is missing. */
export function estimateLengthM(lib: Library, design: RackDesign, run: Pick<CableRun, 'from' | 'to' | 'route'>): number | undefined {
  const rack = lib.racks.get(design.templateId);
  if (!rack) return undefined;
  const as = run.from.map((ep) => endpointPos(lib, design, rack, ep));
  const bs = run.to.map((ep) => endpointPos(lib, design, rack, ep));
  if (as.length === 0 || bs.length === 0 || [...as, ...bs].some((x) => !x)) return undefined;
  // A multi-connector cable is as long as its farthest A-B pair.
  const route = run.route;
  const mm = Math.max(...as.flatMap((a) => bs.map((b) => a!.toChannelMm[route] + b!.toChannelMm[route] + Math.abs(a!.heightMm - b!.heightMm))));
  return Math.ceil((mm / 1000 + SLACK_M) / ROUND_M) * ROUND_M;
}

/** Length used for the BOM: positive manual override if set, else the estimate (0 when it cannot be estimated or touches an unmounted placement). */
export function effectiveLengthM(lib: Library, design: RackDesign, run: CableRun): number {
  if (!lib.racks.get(design.templateId)) return 0;
  for (const ep of [...run.from, ...run.to]) {
    const p = resolveBasePlacement(design, ep.placementId);
    if (p && (isUnmountedPlacement(lib, design, p) || isUnmountedPlacementInstance(lib, design, ep.placementId))) return 0;
  }
  const manual = run.lengthM !== undefined && run.lengthM > 0 ? run.lengthM : undefined;
  return manual ?? estimateLengthM(lib, design, run) ?? 0;
}

const EMPTY_WIRED_PORT_MAP: ReadonlyMap<string, number> = new Map();

interface CompatibleCablesCacheEntry {
  templateId: string;
  placementsSnap: Placement[];
  profileIds: (string | undefined)[];
  groupSettingsSnap: Placement['groupSettings'][];
  portSettingsSnap: Placement['portSettings'][];
  mountsSnap: Placement['mount'][];
  repeatsSnap: (number | undefined)[];
  cablesSnap: CableRun[];
  inDesign: Set<CableRun>;
  compatibleRuns: Set<CableRun>;
  wiredByPlacement: Map<string, Map<string, number>>;
}

const compatibleCablesCache = new WeakMap<Library, WeakMap<RackDesign, CompatibleCablesCacheEntry>>();

function checkCableRunCompatible(
  lib: Library,
  design: RackDesign,
  run: CableRun,
  hasRack: boolean,
  srcById?: ReadonlyMap<string, Placement>,
  unmountedSrcIds?: ReadonlySet<string>,
  legsByEndpoint?: Map<string, PortLeg[] | null>,
): boolean {
  if (run.quantity <= 0) return false;
  const media = lib.cableMedia.get(run.mediaId);
  if (!media) return false;
  if (run.from.length > media.ends.a.count || run.to.length > media.ends.b.count) return false;
  const checkSide = (eps: readonly CableEndpoint[], side: 'a' | 'b'): boolean => {
    for (const ep of eps) {
      const inst = findPlacementInstance(lib, design, ep.placementId);
      if (!inst) return false;
      const src = srcById ? srcById.get(inst.sourcePlacementId) : resolveBasePlacement(design, ep.placementId);
      if (!src) return false;
      if (hasRack && (unmountedSrcIds ? unmountedSrcIds.has(src.id) : isUnmountedPlacement(lib, design, src))) {
        return false;
      }
      const d = lib.devices.get(src.deviceId);
      if (!d) return false;
      if (!ep.portRef) continue;
      let legs: PortLeg[] | null | undefined;
      const cacheKey = legsByEndpoint ? `${ep.placementId}#${ep.portRef}` : '';
      if (legsByEndpoint) legs = legsByEndpoint.get(cacheKey);
      if (legs === undefined) {
        const ref = parsePortRef(ep.portRef);
        const g = ref && ref.index >= 1 ? findGroup(d, ref.groupId) : undefined;
        if (!ref || !g || ref.index > g.count) {
          legs = null;
        } else {
          const resolved = resolvePort(lib, d, ep.portRef, findProfile(d, inst.breakoutProfileId), {
            port: inst.portSettings[ep.portRef],
            group: inst.groupSettings[ref.groupId],
          });
          legs = portLegs(g, resolved);
        }
        if (legsByEndpoint) legsByEndpoint.set(cacheKey, legs);
      }
      if (!legs || !legs.length) return false;
      if (ep.connector !== undefined && (ep.connector < 1 || ep.connector > legs.length)) return false;
      const leg = ep.connector !== undefined ? legs[ep.connector - 1] : legs[0];
      if (!endFits(media, side, leg)) return false;
    }
    return true;
  };
  return checkSide(run.from, 'a') && checkSide(run.to, 'b');
}

function getCompatibleCablesIndex(lib: Library, design: RackDesign): CompatibleCablesCacheEntry {
  let perLib = compatibleCablesCache.get(lib);
  if (!perLib) {
    perLib = new WeakMap();
    compatibleCablesCache.set(lib, perLib);
  }
  const cur = perLib.get(design);
  const pls = design.placements;
  const cbs = design.cables;
  if (
    cur &&
    cur.templateId === design.templateId &&
    cur.placementsSnap.length === pls.length &&
    cur.cablesSnap.length === cbs.length &&
    cbs.every((c, i) => cur.cablesSnap[i] === c) &&
    pls.every(
      (p, i) =>
        cur.placementsSnap[i] === p &&
        cur.profileIds[i] === p.breakoutProfileId &&
        cur.groupSettingsSnap[i] === p.groupSettings &&
        cur.portSettingsSnap[i] === p.portSettings &&
        cur.mountsSnap[i] === p.mount &&
        cur.repeatsSnap[i] === p.repeat,
    )
  ) {
    return cur;
  }
  const hasRack = Boolean(lib.racks.get(design.templateId));
  const srcById = new Map(pls.map((p) => [p.id, p]));
  const unmountedSrcIds = hasRack
    ? new Set(pls.filter((p) => isUnmountedPlacement(lib, design, p)).map((p) => p.id))
    : undefined;
  const legsByEndpoint = new Map<string, PortLeg[] | null>();
  const inDesign = new Set<CableRun>(cbs);
  const compatibleRuns = new Set<CableRun>();
  const wiredByPlacement = new Map<string, Map<string, number>>();

  for (const run of cbs) {
    if (!checkCableRunCompatible(lib, design, run, hasRack, srcById, unmountedSrcIds, legsByEndpoint)) continue;
    compatibleRuns.add(run);
    for (const ep of [...run.from, ...run.to]) {
      if (!ep.portRef) continue;
      const pid = basePlacementId(ep.placementId);
      let byPort = wiredByPlacement.get(pid);
      if (!byPort) {
        byPort = new Map();
        wiredByPlacement.set(pid, byPort);
      }
      byPort.set(ep.portRef, (byPort.get(ep.portRef) ?? 0) + run.quantity);
    }
  }

  const entry: CompatibleCablesCacheEntry = {
    templateId: design.templateId,
    placementsSnap: [...pls],
    profileIds: pls.map((p) => p.breakoutProfileId),
    groupSettingsSnap: pls.map((p) => p.groupSettings),
    portSettingsSnap: pls.map((p) => p.portSettings),
    mountsSnap: pls.map((p) => p.mount),
    repeatsSnap: pls.map((p) => p.repeat),
    cablesSnap: [...cbs],
    inDesign,
    compatibleRuns,
    wiredByPlacement,
  };
  perLib.set(design, entry);
  return entry;
}

/**
 * True when `run`'s cable media exists in `lib`, `quantity > 0`, neither end exceeds the cable's connector count,
 * and every endpoint references a live mounted placement whose resolved port/connector leg physically and
 * optically/electrically fits that cable end (`endFits`). Unbound (`portRef === ''`) device-level endpoints require
 * only a live mounted placement/device; over-length runs remain compatible (matching cross-rack `pruneCrossCables`).
 */
export function isCompatibleCableRun(lib: Library, design: RackDesign, run: CableRun): boolean {
  if (design.cables.length > 0) {
    const idx = getCompatibleCablesIndex(lib, design);
    if (idx.inDesign.has(run)) return idx.compatibleRuns.has(run);
  }
  return checkCableRunCompatible(lib, design, run, Boolean(lib.racks.get(design.templateId)));
}

/** Wired leg count per `portRef` on `placementId` across all compatible mounted in-rack `design.cables`. */
export function compatibleWiredLegsByPort(
  lib: Library,
  design: RackDesign | undefined,
  placementId: string,
): ReadonlyMap<string, number> {
  if (!design || design.cables.length === 0) return EMPTY_WIRED_PORT_MAP;
  return getCompatibleCablesIndex(lib, design).wiredByPlacement.get(placementId) ?? EMPTY_WIRED_PORT_MAP;
}
