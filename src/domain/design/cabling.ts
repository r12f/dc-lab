import type { Library } from '../library/library';
import type { RackTemplate } from '../rack/types';
import { elementsOn, isInternal } from '../rack/side-elements';
import { UNIT_MM, unitsIn } from '../units';
import type { CableEndpoint, CableRoute, CableRun, Placement, RackDesign } from './types';
import { basePlacementId, findPlacementInstance, isUnmountedPlacement, isUnmountedPlacementInstance, resolveBasePlacement } from './placement';
import { placedDevice, repeatCount } from './sizing';
import { findProfile } from '../device/breakout';
import { resolvePort, type ResolvedPort } from '../device/port-settings';
import type { PortGroup } from '../device/types';
import { cablePortRefs, findGroup, parsePortRef } from '../device/ports';
import type { CableMedia } from '../optics/types';
import { endFits, portLegs, type PortLeg } from '../ports/legs';
import { portCableFits } from '../ports/optic-match';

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

const DEFAULT_ORIENTATION = { fromSide: 'a' as const, toSide: 'b' as const };

interface EndpointSnap {
  ref: CableEndpoint;
  placementId: string;
  portRef: string;
  connector: number | undefined;
}

interface RunSnap {
  ref: CableRun;
  mediaId: string;
  quantity: number;
  lengthM: number | undefined;
  route: CableRoute;
  fromRef: CableEndpoint[];
  fromSnap: EndpointSnap[];
  toRef: CableEndpoint[];
  toSnap: EndpointSnap[];
}

interface PlacementPortSlot {
  portRef: string;
  group: PortGroup;
  resolved: ResolvedPort | undefined;
  leg: PortLeg;
  totalCap: number;
  nonCrossCap: number;
}

interface UnboundDemand {
  srcId: string;
  media: CableMedia;
  side: 'a' | 'b';
  remaining: number;
}

interface CompatibleCablesCacheEntry {
  templateId: string;
  placementsRef: Placement[];
  placementsSnap: Placement[];
  profileIds: (string | undefined)[];
  groupSettingsSnap: Placement['groupSettings'][];
  portSettingsSnap: Placement['portSettings'][];
  mountsSnap: Placement['mount'][];
  repeatsSnap: (number | undefined)[];
  cablesRef: CableRun[];
  cablesSnap: RunSnap[];
  crossRackRef: CableEndpoint[] | undefined;
  crossRackSnap: EndpointSnap[] | undefined;
  inDesign: Set<CableRun>;
  compatibleRuns: Set<CableRun>;
  wiredByPlacement: Map<string, Map<string, number>>;
  runOrientation: Map<CableRun, { fromSide: 'a' | 'b'; toSide: 'a' | 'b' }>;
}

const compatibleCablesCache = new WeakMap<Library, WeakMap<RackDesign, CompatibleCablesCacheEntry>>();

function snapEndpoints(eps: readonly CableEndpoint[]): EndpointSnap[] {
  return eps.map((e) => ({
    ref: e,
    placementId: e.placementId,
    portRef: e.portRef,
    connector: e.connector,
  }));
}

function sameEndpoints(
  live: readonly CableEndpoint[],
  ref: readonly CableEndpoint[],
  snap: readonly EndpointSnap[],
): boolean {
  return (
    live === ref &&
    live.length === snap.length &&
    live.every(
      (e, i) =>
        e === snap[i].ref &&
        e.placementId === snap[i].placementId &&
        e.portRef === snap[i].portRef &&
        e.connector === snap[i].connector,
    )
  );
}

function slotBaseTier(s: PlacementPortSlot, media: CableMedia): number {
  const r = s.resolved;
  if (r?.cableId === media.id) return 0;
  const typeMatches = Boolean(r && portCableFits(s.group, media, r.optic, r.reach, r.mode));
  if (r?.cableId && typeMatches) return 1;
  if (!r?.cableId && r?.reach && typeMatches) return 2;
  if (!r?.cableId && typeMatches) return 3;
  return 4;
}

function resolveSrcPortLegs(
  lib: Library,
  src: Placement,
  portRef: string,
  legsBySrcPort?: Map<string, PortLeg[] | null>,
): PortLeg[] | null {
  const cacheKey = `${src.id}#${portRef}`;
  if (legsBySrcPort) {
    const cached = legsBySrcPort.get(cacheKey);
    if (cached !== undefined) return cached;
  }
  const d = lib.devices.get(src.deviceId);
  const ref = d ? parsePortRef(portRef) : undefined;
  const g = d && ref && ref.index >= 1 ? findGroup(d, ref.groupId) : undefined;
  let legs: PortLeg[] | null;
  if (!d || !ref || !g || ref.index > g.count) {
    legs = null;
  } else {
    const resolved = resolvePort(lib, d, portRef, findProfile(d, src.breakoutProfileId), {
      port: src.portSettings[portRef],
      group: src.groupSettings[ref.groupId],
    });
    legs = portLegs(g, resolved);
  }
  legsBySrcPort?.set(cacheKey, legs);
  return legs;
}

function checkCableRunCompatible(
  lib: Library,
  design: RackDesign,
  run: CableRun,
  hasRack: boolean,
  srcById?: ReadonlyMap<string, Placement>,
  unmountedSrcIds?: ReadonlySet<string>,
  legsBySrcPort?: Map<string, PortLeg[] | null>,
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
      const legs = resolveSrcPortLegs(lib, src, ep.portRef, legsBySrcPort);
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
  const crs = design.crossRack;
  if (
    cur &&
    cur.templateId === design.templateId &&
    cur.placementsRef === pls &&
    cur.placementsSnap.length === pls.length &&
    cur.cablesRef === cbs &&
    cur.cablesSnap.length === cbs.length &&
    cur.crossRackRef === crs &&
    (crs === undefined || (cur.crossRackSnap !== undefined && sameEndpoints(crs, cur.crossRackRef!, cur.crossRackSnap))) &&
    cbs.every(
      (c, i) =>
        cur.cablesSnap[i].ref === c &&
        cur.cablesSnap[i].mediaId === c.mediaId &&
        cur.cablesSnap[i].quantity === c.quantity &&
        cur.cablesSnap[i].lengthM === c.lengthM &&
        cur.cablesSnap[i].route === c.route &&
        sameEndpoints(c.from, cur.cablesSnap[i].fromRef, cur.cablesSnap[i].fromSnap) &&
        sameEndpoints(c.to, cur.cablesSnap[i].toRef, cur.cablesSnap[i].toSnap),
    ) &&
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
  const legsBySrcPort = new Map<string, PortLeg[] | null>();
  const inDesign = new Set<CableRun>(cbs);
  const compatibleRuns = new Set<CableRun>();
  const wiredByPlacement = new Map<string, Map<string, number>>();
  const runOrientation = new Map<CableRun, { fromSide: 'a' | 'b'; toSide: 'a' | 'b' }>();
  const runsWithUnbound: CableRun[] = [];
  const hasCrossMarks = Boolean(crs && crs.length > 0);
  const boundInRackKeys = hasCrossMarks ? new Set<string>() : undefined;

  for (const run of cbs) {
    if (!checkCableRunCompatible(lib, design, run, hasRack, srcById, unmountedSrcIds, legsBySrcPort)) continue;
    compatibleRuns.add(run);
    const hasEffectiveLen = (run.from.length > 0 && run.to.length > 0) || (run.lengthM !== undefined && run.lengthM > 0);
    if (hasRack && !hasEffectiveLen) continue;
    let runHasUnbound = false;
    for (const ep of [...run.from, ...run.to]) {
      if (!ep.portRef) {
        runHasUnbound = true;
        continue;
      }
      const pid = basePlacementId(ep.placementId);
      let byPort = wiredByPlacement.get(pid);
      if (!byPort) {
        byPort = new Map();
        wiredByPlacement.set(pid, byPort);
      }
      byPort.set(ep.portRef, (byPort.get(ep.portRef) ?? 0) + run.quantity);
      if (boundInRackKeys) {
        const legs = legsBySrcPort.get(`${pid}#${ep.portRef}`);
        const canonConn =
          legs && legs.length === 1
            ? legs[0].index
            : legs && legs.length > 1
              ? ep.connector ?? 1
              : ep.connector;
        boundInRackKeys.add(`${ep.placementId}|${ep.portRef}|${canonConn ?? ''}`);
      }
    }
    if (runHasUnbound) runsWithUnbound.push(run);
  }

  if (runsWithUnbound.length > 0) {
    const crossUnboundBySrcPort = new Map<string, number>();
    if (crs && crs.length > 0 && boundInRackKeys) {
      const marksByInstPort = new Map<
        string,
        { instId: string; src: Placement; portRef: string; marks: CableEndpoint[] }
      >();
      for (const m of crs) {
        if (!m.portRef) continue;
        const inst = findPlacementInstance(lib, design, m.placementId);
        if (!inst) continue;
        const src = srcById.get(inst.sourcePlacementId);
        if (!src || unmountedSrcIds?.has(src.id)) continue;
        const k = `${m.placementId}|${m.portRef}`;
        let group = marksByInstPort.get(k);
        if (!group) {
          group = { instId: m.placementId, src, portRef: m.portRef, marks: [] };
          marksByInstPort.set(k, group);
        }
        group.marks.push(m);
      }
      for (const { instId, src, portRef, marks } of marksByInstPort.values()) {
        const legs = resolveSrcPortLegs(lib, src, portRef, legsBySrcPort);
        if (!legs || !legs.length) continue;
        let count = 0;
        if (legs.length === 1) {
          if (
            marks.some((m) => m.connector === undefined || m.connector === 1) &&
            !boundInRackKeys.has(`${instId}|${portRef}|${legs[0].index ?? ''}`)
          ) {
            count = 1;
          }
        } else {
          const allMarked = marks.some((m) => m.connector === undefined);
          for (let idx = 1; idx <= legs.length; idx++) {
            if (
              (allMarked || marks.some((m) => m.connector === idx)) &&
              !boundInRackKeys.has(`${instId}|${portRef}|${idx}`)
            ) {
              count += 1;
            }
          }
        }
        if (count > 0) {
          const sk = `${src.id}#${portRef}`;
          crossUnboundBySrcPort.set(sk, (crossUnboundBySrcPort.get(sk) ?? 0) + count);
        }
      }
    }

    const slotsBySrcId = new Map<string, PlacementPortSlot[]>();
    const getSlots = (srcId: string): PlacementPortSlot[] => {
      const existing = slotsBySrcId.get(srcId);
      if (existing) return existing;
      const src = srcById.get(srcId);
      const d = src && !unmountedSrcIds?.has(src.id) ? lib.devices.get(src.deviceId) : undefined;
      if (!src || !d) {
        slotsBySrcId.set(srcId, []);
        return [];
      }
      const copies = repeatCount(d, src.repeat);
      const profile = findProfile(d, src.breakoutProfileId);
      const out: PlacementPortSlot[] = [];
      for (const portRef of cablePortRefs(d)) {
        const ref = parsePortRef(portRef);
        const group = ref && ref.index >= 1 ? findGroup(d, ref.groupId) : undefined;
        if (!ref || !group || ref.index > group.count) continue;
        const resolved = resolvePort(lib, d, portRef, profile, {
          port: src.portSettings[portRef],
          group: src.groupSettings[ref.groupId],
        });
        const legs = portLegs(group, resolved);
        if (!legsBySrcPort.has(`${src.id}#${portRef}`)) {
          legsBySrcPort.set(`${src.id}#${portRef}`, legs);
        }
        if (!legs.length) continue;
        const totalCap = copies * legs.length;
        const crossUnbound = crossUnboundBySrcPort.get(`${src.id}#${portRef}`) ?? 0;
        out.push({
          portRef,
          group,
          resolved,
          leg: legs[0],
          totalCap,
          nonCrossCap: Math.max(0, totalCap - crossUnbound),
        });
      }
      slotsBySrcId.set(srcId, out);
      return out;
    };

    const epFitsSide = (media: CableMedia, ep: CableEndpoint, side: 'a' | 'b'): boolean => {
      const srcId = basePlacementId(ep.placementId);
      if (ep.portRef) {
        const src = srcById.get(srcId);
        const legs = src ? resolveSrcPortLegs(lib, src, ep.portRef, legsBySrcPort) : null;
        if (!legs || !legs.length) return false;
        const leg = ep.connector !== undefined ? legs[ep.connector - 1] : legs[0];
        return endFits(media, side, leg);
      }
      return getSlots(srcId).some((s) => endFits(media, side, s.leg));
    };

    const demands: UnboundDemand[] = [];
    const pushSideDemands = (run: CableRun, media: CableMedia, eps: readonly CableEndpoint[], side: 'a' | 'b') => {
      const unbound = eps.filter((e) => !e.portRef);
      if (!unbound.length) return;
      const boundCount = eps.length - unbound.length;
      const endCount = Math.max(1, media.ends[side].count);
      const totalPlugs = run.quantity * Math.max(0, endCount - boundCount);
      if (totalPlugs <= 0) return;
      const m = unbound.length;
      const q = Math.floor(totalPlugs / m);
      const rem = totalPlugs % m;
      for (let i = 0; i < m; i++) {
        const need = q + (i < rem ? 1 : 0);
        if (need > 0) {
          demands.push({ srcId: basePlacementId(unbound[i].placementId), media, side, remaining: need });
        }
      }
    };

    for (const run of runsWithUnbound) {
      const media = lib.cableMedia.get(run.mediaId);
      if (!media) continue;
      const forwardFits =
        run.from.every((ep) => epFitsSide(media, ep, 'a')) &&
        run.to.every((ep) => epFitsSide(media, ep, 'b'));
      const canReverse =
        !forwardFits &&
        run.from.length <= media.ends.b.count &&
        run.to.length <= media.ends.a.count &&
        run.from.every((ep) => epFitsSide(media, ep, 'b')) &&
        run.to.every((ep) => epFitsSide(media, ep, 'a'));
      const orient = canReverse ? { fromSide: 'b' as const, toSide: 'a' as const } : DEFAULT_ORIENTATION;
      runOrientation.set(run, orient);
      pushSideDemands(run, media, run.from, orient.fromSide);
      pushSideDemands(run, media, run.to, orient.toSide);
    }

    for (let pass = 0; pass < 10; pass++) {
      if (!demands.some((d) => d.remaining > 0)) break;
      const allowCross = pass >= 5;
      const targetTier = pass % 5;
      for (const d of demands) {
        if (d.remaining <= 0) continue;
        const slots = getSlots(d.srcId);
        if (!slots.length) continue;
        let byPort = wiredByPlacement.get(d.srcId);
        for (const s of slots) {
          if (d.remaining <= 0) break;
          const cap = allowCross ? s.totalCap : s.nonCrossCap;
          const used = byPort?.get(s.portRef) ?? 0;
          const avail = cap - used;
          if (avail <= 0) continue;
          if (!endFits(d.media, d.side, s.leg)) continue;
          if (slotBaseTier(s, d.media) !== targetTier) continue;
          const take = Math.min(d.remaining, avail);
          if (!byPort) {
            byPort = new Map();
            wiredByPlacement.set(d.srcId, byPort);
          }
          byPort.set(s.portRef, used + take);
          d.remaining -= take;
        }
      }
    }
  }

  const entry: CompatibleCablesCacheEntry = {
    templateId: design.templateId,
    placementsRef: pls,
    placementsSnap: [...pls],
    profileIds: pls.map((p) => p.breakoutProfileId),
    groupSettingsSnap: pls.map((p) => p.groupSettings),
    portSettingsSnap: pls.map((p) => p.portSettings),
    mountsSnap: pls.map((p) => p.mount),
    repeatsSnap: pls.map((p) => p.repeat),
    cablesRef: cbs,
    cablesSnap: cbs.map((c) => ({
      ref: c,
      mediaId: c.mediaId,
      quantity: c.quantity,
      lengthM: c.lengthM,
      route: c.route,
      fromRef: c.from,
      fromSnap: snapEndpoints(c.from),
      toRef: c.to,
      toSnap: snapEndpoints(c.to),
    })),
    crossRackRef: crs,
    crossRackSnap: crs ? snapEndpoints(crs) : undefined,
    inDesign,
    compatibleRuns,
    wiredByPlacement,
    runOrientation,
  };
  perLib.set(design, entry);
  return entry;
}

/**
 * Resolves which cable end (`'a'` / `'b'`) attaches to `run.from` and `run.to` (defaulting to `'a'` on `from` and
 * `'b'` on `to`, and flipping to `'b'` -> `'a'` when unbound `portRef === ''` endpoints on an asymmetric cable fit
 * only in reverse orientation).
 */
export function cableRunEndOrientation(
  lib: Library,
  design: RackDesign,
  run: CableRun,
): { fromSide: 'a' | 'b'; toSide: 'a' | 'b' } {
  if (design.cables.length > 0) {
    const idx = getCompatibleCablesIndex(lib, design);
    const cached = idx.runOrientation.get(run);
    if (cached) return cached;
    if (idx.inDesign.has(run)) return DEFAULT_ORIENTATION;
  }
  const hasUnbound = run.from.some((e) => !e.portRef) || run.to.some((e) => !e.portRef);
  if (!hasUnbound) return DEFAULT_ORIENTATION;
  const media = lib.cableMedia.get(run.mediaId);
  if (!media) return DEFAULT_ORIENTATION;
  const tempDesign: RackDesign = { ...design, cables: [run] };
  return getCompatibleCablesIndex(lib, tempDesign).runOrientation.get(run) ?? DEFAULT_ORIENTATION;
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

/**
 * Wired leg count per `portRef` on `placementId` across all compatible mounted in-rack `design.cables` (including
 * unbound `portRef === ''` device-level runs matched against the placement's compatible ports).
 */
export function compatibleWiredLegsByPort(
  lib: Library,
  design: RackDesign | undefined,
  placementId: string,
): ReadonlyMap<string, number> {
  if (!design || design.cables.length === 0) return EMPTY_WIRED_PORT_MAP;
  return getCompatibleCablesIndex(lib, design).wiredByPlacement.get(placementId) ?? EMPTY_WIRED_PORT_MAP;
}
