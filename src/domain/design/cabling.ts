import type { Library } from '../library/library';
import type { RackTemplate } from '../rack/types';
import { elementsOn, isInternal, sideMountSpan } from '../rack/side-elements';
import type { CableEndpoint, CableRoute, CableRun, Placement, RackDesign } from './types';
import {
  basePlacementId,
  expandPlacements,
  findPlacementInstance,
  isUnmountedPlacement,
  isUnmountedPlacementInstance,
  placementInstanceLabel,
  resolveBasePlacement,
  sideSlotOf,
  type PlacementInstance,
} from './placement';
import { placedDevice } from './sizing';
import { findProfile } from '../device/breakout';
import { resolvePort, type ResolvedPort } from '../device/port-settings';
import type { PortGroup } from '../device/types';
import { cablePortRefs, findGroup, formatPortRef, parsePortRef, withPassThrough } from '../device/ports';
import { isDirectAttach } from '../optics/cable-types';
import { genderedConnector } from '../optics/connectors';
import type { CableMedia } from '../optics/types';
import { endFits, portLegs, type PortLeg } from '../ports/legs';
import { directAttachPlugGbps, portCableFits } from '../ports/optic-match';
import { formatGbps, UNIT_MM, unitsIn } from '../units';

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
  const half = rack.widthMm / 2;
  if (p.mount.kind === 'rack') {
    const units = Math.max(1, unitsIn(d.height, rack.unitSystem));
    if (p.mount.position < 1 || p.mount.position + units - 1 > rack.units) return undefined;
    return { heightMm: (p.mount.position - 1 + units / 2) * unitMm, toChannelMm: { left: half, right: half } };
  }
  const mount = p.mount;
  const el = rack.sideElements.find((e) => e.id === mount.elementId);
  const slot = el && sideSlotOf(el, mount.slot);
  if (!el || !slot) return undefined;
  // Same geometry as the elevation: a 0U strip fills its slot, an RU-high device sits at the top of it.
  const span = sideMountSpan(slot, unitsIn(d.height, rack.unitSystem));
  const spanH = span.units * unitMm;
  const top = (span.position - 1 + span.units) * unitMm;
  // A vertical PDU's outlets run down the strip in port order: an outlet sits at its own height, not the strip's middle.
  const outlets = d.height.units === 0 ? d.ports.filter((g) => g.role === 'outlet') : [];
  const ref = parsePortRef(ep.portRef);
  const og = ref && outlets.find((g) => g.id === ref.groupId);
  const nOut = outlets.reduce((n, g) => n + g.count, 0);
  const at = og && ref ? outlets.slice(0, outlets.indexOf(og)).reduce((n, g) => n + g.count, 0) + ref.index - 1 : undefined;
  // An RU-high device (sidepod patch panel): its middle, like a rack device.
  const heightMm = at !== undefined && nOut > 0 ? top - ((at + 0.5) / nOut) * spanH : top - spanH / 2;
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
const REVERSE_ORIENTATION = { fromSide: 'b' as const, toSide: 'a' as const };

function cableEndsDiffer(media: CableMedia): boolean {
  return (
    media.ends.a.count !== media.ends.b.count ||
    media.ends.a.connector !== media.ends.b.connector ||
    media.ends.a.gender !== media.ends.b.gender ||
    media.ends.a.fibers !== media.ends.b.fibers ||
    (isDirectAttach(media.type) && directAttachPlugGbps(media, 'a') !== directAttachPlugGbps(media, 'b'))
  );
}

export interface UnboundCableDiagnostics {
  readonly issues: readonly string[];
  readonly attachedLegs: readonly PortLeg[];
}

export interface ResolvedCableAssembly {
  /** Unique cable assembly id within the design (`run.id` when `quantity === 1`, `${run.id}#${index + 1}` when `quantity > 1`). */
  readonly id: string;
  readonly runId: string;
  readonly mediaId: string;
  readonly from: readonly CableEndpoint[];
  readonly to: readonly CableEndpoint[];
  /** Cable end (`'a'` by default, `'b'` when an asymmetric cable is oriented in reverse) attached to `from`. */
  readonly fromSide?: 'a' | 'b';
}

const EMPTY_ASSEMBLIES: readonly ResolvedCableAssembly[] = [];

const EMPTY_UNBOUND_DIAGNOSTICS: UnboundCableDiagnostics = {
  issues: [],
  attachedLegs: [],
};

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
  srcId: string;
  portRef: string;
  sk: string;
  group: PortGroup;
  resolved: ResolvedPort | undefined;
  leg: PortLeg;
  legs: readonly PortLeg[];
  legsCount: number;
  totalCap: number;
  peerPortRef: string | undefined;
  peerLegs: readonly PortLeg[] | undefined;
}

interface CompatibleCablesCacheEntry {
  templateId: string;
  placementsRef: Placement[];
  placementsSnap: Placement[];
  deviceIdsSnap: string[];
  labelsSnap: string[];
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
  compatibleAssemblies: readonly ResolvedCableAssembly[];
  wiredByPlacement: Map<string, Map<string, number>>;
  runOrientation: Map<CableRun, { fromSide: 'a' | 'b'; toSide: 'a' | 'b' }>;
  unboundDiagnostics: Map<CableRun, UnboundCableDiagnostics>;
}

const compatibleCablesCache = new WeakMap<Library, WeakMap<RackDesign, CompatibleCablesCacheEntry>>();

function describeCableEndForIssue(media: CableMedia, side: 'a' | 'b'): string {
  const end = media.ends[side];
  const conn = genderedConnector(end.connector, end.gender);
  if (isDirectAttach(media.type)) {
    const gbps = directAttachPlugGbps(media, side);
    return gbps > 0 ? `${formatGbps(gbps)} ${conn}` : conn;
  }
  if (media.type === 'fiber-sm') return `${conn} SMF`;
  if (media.type === 'fiber-mm') return `${conn} MMF`;
  return conn;
}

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

function slotRoleRank(g: PortGroup): number {
  if (g.role === 'data') return g.passThroughOf ? 1 : 0;
  if (g.role === 'service') return 2;
  if (g.role === 'mgmt') return 3;
  if (g.role === 'console') return 4;
  return 5;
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
  const raw = lib.devices.get(src.deviceId);
  const d = raw ? withPassThrough(raw) : undefined;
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

interface BoundOrientEval {
  orient: { fromSide: 'a' | 'b'; toSide: 'a' | 'b' };
  ok: boolean;
  countsFit: boolean;
  compatibleEndpointCount: number;
}

function evaluateBoundCableRun(
  lib: Library,
  design: RackDesign,
  run: CableRun,
  hasRack: boolean,
  srcById?: ReadonlyMap<string, Placement>,
  unmountedSrcIds?: ReadonlySet<string>,
  legsBySrcPort?: Map<string, PortLeg[] | null>,
): BoundOrientEval {
  const media = lib.cableMedia.get(run.mediaId);
  if (!media) {
    return { orient: DEFAULT_ORIENTATION, ok: false, countsFit: false, compatibleEndpointCount: 0 };
  }
  const evalSide = (
    eps: readonly CableEndpoint[],
    side: 'a' | 'b',
  ): { allFit: boolean; compatibleCount: number } => {
    let allFit = true;
    let compatibleCount = 0;
    for (const ep of eps) {
      const inst = findPlacementInstance(lib, design, ep.placementId);
      if (!inst) {
        allFit = false;
        continue;
      }
      const src = srcById ? srcById.get(inst.sourcePlacementId) : resolveBasePlacement(design, ep.placementId);
      if (!src || (hasRack && (unmountedSrcIds ? unmountedSrcIds.has(src.id) : isUnmountedPlacement(lib, design, src)))) {
        allFit = false;
        continue;
      }
      const d = lib.devices.get(src.deviceId);
      if (!d || !ep.portRef) {
        allFit = false;
        continue;
      }
      const legs = resolveSrcPortLegs(lib, src, ep.portRef, legsBySrcPort);
      if (!legs || !legs.length || (ep.connector !== undefined && (ep.connector < 1 || ep.connector > legs.length))) {
        allFit = false;
        continue;
      }
      const leg = ep.connector !== undefined ? legs[ep.connector - 1] : legs[0];
      if (!endFits(media, side, leg)) {
        allFit = false;
        continue;
      }
      compatibleCount += 1;
    }
    return { allFit, compatibleCount };
  };

  const evalOrient = (
    orient: { fromSide: 'a' | 'b'; toSide: 'a' | 'b' },
  ): BoundOrientEval & { endpointsFit: boolean } => {
    const countsFit =
      run.from.length <= media.ends[orient.fromSide].count &&
      run.to.length <= media.ends[orient.toSide].count;
    const fromRes = evalSide(run.from, orient.fromSide);
    const toRes = evalSide(run.to, orient.toSide);
    const endpointsFit = countsFit && fromRes.allFit && toRes.allFit;
    return {
      orient,
      ok: run.quantity > 0 && endpointsFit,
      countsFit,
      compatibleEndpointCount: fromRes.compatibleCount + toRes.compatibleCount,
      endpointsFit,
    };
  };

  const fwd = evalOrient(DEFAULT_ORIENTATION);
  if (fwd.endpointsFit || !cableEndsDiffer(media)) return fwd;
  const rev = evalOrient(REVERSE_ORIENTATION);
  if (
    rev.endpointsFit ||
    (rev.countsFit && !fwd.countsFit && rev.compatibleEndpointCount > 0) ||
    (rev.countsFit === fwd.countsFit && rev.compatibleEndpointCount > fwd.compatibleEndpointCount)
  ) {
    return rev;
  }
  return fwd;
}

function canonicalLegIndex(legs: readonly PortLeg[] | null | undefined, connector: number | undefined): number | undefined {
  if (!legs || !legs.length) return connector;
  if (legs.length === 1) return legs[0].index;
  return connector ?? 1;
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
        cur.deviceIdsSnap[i] === p.deviceId &&
        cur.labelsSnap[i] === p.label &&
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
  const assembliesByRun = new Map<CableRun, readonly ResolvedCableAssembly[]>();
  const wiredByPlacement = new Map<string, Map<string, number>>();
  const runOrientation = new Map<CableRun, { fromSide: 'a' | 'b'; toSide: 'a' | 'b' }>();
  const unboundDiagnostics = new Map<CableRun, UnboundCableDiagnostics>();
  const boundInRackKeys = new Set<string>();
  const boundLegsBySrcPort = new Map<string, number>();
  const runsWithUnbound: CableRun[] = [];
  const usedAssemblyIds = new Set<string>();

  const nextAssemblyId = (preferred: string): string => {
    if (!usedAssemblyIds.has(preferred)) {
      usedAssemblyIds.add(preferred);
      return preferred;
    }
    let suffix = 2;
    while (usedAssemblyIds.has(`${preferred}~${suffix}`)) suffix += 1;
    const id = `${preferred}~${suffix}`;
    usedAssemblyIds.add(id);
    return id;
  };

  const addWiredPortCount = (srcId: string, portRef: string, add: number) => {
    let byPort = wiredByPlacement.get(srcId);
    if (!byPort) {
      byPort = new Map();
      wiredByPlacement.set(srcId, byPort);
    }
    byPort.set(portRef, (byPort.get(portRef) ?? 0) + add);
  };

  for (const run of cbs) {
    const hasUnbound = run.from.some((e) => !e.portRef) || run.to.some((e) => !e.portRef);
    if (hasUnbound) {
      runsWithUnbound.push(run);
      continue;
    }
    const boundRes = evaluateBoundCableRun(lib, design, run, hasRack, srcById, unmountedSrcIds, legsBySrcPort);
    runOrientation.set(run, boundRes.orient);
    if (!boundRes.ok) continue;
    compatibleRuns.add(run);
    if (run.from.length > 0 && run.to.length > 0) {
      assembliesByRun.set(run, [
        {
          id: nextAssemblyId(run.id),
          runId: run.id,
          mediaId: run.mediaId,
          from: run.from,
          to: run.to,
          fromSide: boundRes.orient.fromSide,
        },
      ]);
    }
    const hasEffectiveLen = (run.from.length > 0 && run.to.length > 0) || (run.lengthM !== undefined && run.lengthM > 0);
    if (hasRack && !hasEffectiveLen) continue;
    for (const ep of [...run.from, ...run.to]) {
      if (!ep.portRef) continue;
      const pid = basePlacementId(ep.placementId);
      addWiredPortCount(pid, ep.portRef, run.quantity);
      const sk = `${pid}#${ep.portRef}`;
      const legs = legsBySrcPort.get(sk);
      const canonConn = canonicalLegIndex(legs, ep.connector);
      const legKey = `${ep.placementId}|${ep.portRef}|${canonConn ?? ''}`;
      if (!boundInRackKeys.has(legKey)) {
        boundInRackKeys.add(legKey);
        boundLegsBySrcPort.set(sk, (boundLegsBySrcPort.get(sk) ?? 0) + 1);
      }
    }
  }

  if (runsWithUnbound.length > 0) {
    const crossLegKeys = new Set<string>();
    const crossUnboundBySrcPort = new Map<string, number>();
    if (crs && crs.length > 0) {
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
          if (marks.some((m) => m.connector === undefined || m.connector === 1)) {
            const legKey = `${instId}|${portRef}|${legs[0].index ?? ''}`;
            crossLegKeys.add(legKey);
            if (!boundInRackKeys.has(legKey)) count = 1;
          }
        } else {
          const allMarked = marks.some((m) => m.connector === undefined);
          for (let idx = 1; idx <= legs.length; idx++) {
            if (allMarked || marks.some((m) => m.connector === idx)) {
              const legKey = `${instId}|${portRef}|${idx}`;
              crossLegKeys.add(legKey);
              if (!boundInRackKeys.has(legKey)) count += 1;
            }
          }
        }
        if (count > 0) {
          const sk = `${src.id}#${portRef}`;
          crossUnboundBySrcPort.set(sk, (crossUnboundBySrcPort.get(sk) ?? 0) + count);
        }
      }
    }

    const usedLegKeys = new Set<string>(boundInRackKeys);
    for (const lk of crossLegKeys) usedLegKeys.add(lk);

    const instancesBySrcId = new Map<string, PlacementInstance[]>();
    for (const inst of expandPlacements(lib, design)) {
      if (hasRack && unmountedSrcIds?.has(inst.sourcePlacementId)) continue;
      let list = instancesBySrcId.get(inst.sourcePlacementId);
      if (!list) {
        list = [];
        instancesBySrcId.set(inst.sourcePlacementId, list);
      }
      list.push(inst);
    }

    const slotsBySrcId = new Map<string, PlacementPortSlot[]>();
    const getSlots = (srcId: string): PlacementPortSlot[] => {
      const existing = slotsBySrcId.get(srcId);
      if (existing) return existing;
      const src = srcById.get(srcId);
      const rawDev = src && !unmountedSrcIds?.has(src.id) ? lib.devices.get(src.deviceId) : undefined;
      const d = rawDev ? withPassThrough(rawDev) : undefined;
      const insts = src ? instancesBySrcId.get(src.id) : undefined;
      if (!src || !d || !insts || !insts.length) {
        slotsBySrcId.set(srcId, []);
        return [];
      }
      let peerGroupByGroup: Map<string, string> | undefined;
      for (const g of d.ports) {
        if (g.passThroughOf) {
          peerGroupByGroup ??= new Map();
          peerGroupByGroup.set(g.id, g.passThroughOf);
          peerGroupByGroup.set(g.passThroughOf, g.id);
        }
      }
      const copies = insts.length;
      const profile = findProfile(d, src.breakoutProfileId);
      const out: PlacementPortSlot[] = [];
      for (const portRef of cablePortRefs(d)) {
        const ref = parsePortRef(portRef);
        const group = ref && ref.index >= 1 ? findGroup(d, ref.groupId) : undefined;
        if (!ref || !group || ref.index > group.count || group.role === 'laser') continue;
        const resolved = resolvePort(lib, d, portRef, profile, {
          port: src.portSettings[portRef],
          group: src.groupSettings[ref.groupId],
        });
        const legs = portLegs(group, resolved);
        const sk = `${src.id}#${portRef}`;
        if (!legsBySrcPort.has(sk)) {
          legsBySrcPort.set(sk, legs);
        }
        if (!legs.length) continue;
        const peerGroupId = peerGroupByGroup?.get(group.id);
        out.push({
          srcId: src.id,
          portRef,
          sk,
          group,
          resolved,
          leg: legs[0],
          legs,
          legsCount: legs.length,
          totalCap: copies * legs.length,
          peerPortRef: peerGroupId !== undefined ? formatPortRef({ groupId: peerGroupId, index: ref.index }) : undefined,
          peerLegs: undefined,
        });
      }
      if (peerGroupByGroup) {
        for (const s of out) {
          if (s.peerPortRef !== undefined) {
            s.peerLegs = legsBySrcPort.get(`${src.id}#${s.peerPortRef}`) ?? undefined;
          }
        }
      }
      out.sort((a, b) => slotRoleRank(a.group) - slotRoleRank(b.group));
      slotsBySrcId.set(srcId, out);
      return out;
    };

    const unboundUsedBySrcPort = new Map<string, number>();

    interface UnboundRequest {
      unboundOrder: number;
      instId: string;
      need: number;
    }

    interface SideDemand {
      sideKey: 'from' | 'to';
      uiSide: 'A' | 'B';
      cableSide: 'a' | 'b';
      srcId: string;
      displayLabel: string;
      need: number;
      requests: UnboundRequest[];
    }

    interface OrientResult {
      orient: { fromSide: 'a' | 'b'; toSide: 'a' | 'b' };
      ok: boolean;
      countsFit: boolean;
      compatibleEndpointCount: number;
      issues: string[];
      allocatedLegs: PortLeg[];
      slotDelta: Map<PlacementPortSlot, number>;
      newBoundLegKeys: { sk: string; legKey: string }[];
      takenLegKeys: Set<string>;
      allocatedBySideUnbound: Map<string, CableEndpoint[]>;
    }

    const isLiveMountedEndpoint = (ep: CableEndpoint): { instId: string; src: Placement } | undefined => {
      const inst = findPlacementInstance(lib, design, ep.placementId);
      if (!inst) return undefined;
      const src = srcById.get(inst.sourcePlacementId);
      if (!src || (hasRack && unmountedSrcIds?.has(src.id))) return undefined;
      if (!lib.devices.get(src.deviceId)) return undefined;
      return { instId: inst.id, src };
    };

    for (const run of runsWithUnbound) {
      if (run.quantity <= 0) {
        runOrientation.set(run, DEFAULT_ORIENTATION);
        unboundDiagnostics.set(run, EMPTY_UNBOUND_DIAGNOSTICS);
        continue;
      }
      const media = lib.cableMedia.get(run.mediaId);
      if (!media) continue;

      const hasInvalidPlacement = [...run.from, ...run.to].some((ep) => !isLiveMountedEndpoint(ep));
      const isOpticalOrCopper = !isDirectAttach(media.type) && media.type !== 'power';
      const fiberRunLen = isOpticalOrCopper
        ? run.lengthM !== undefined && run.lengthM > 0
          ? run.lengthM
          : hasRack
            ? estimateLengthM(lib, design, run) ?? 0
            : 0
        : 0;

      const evaluateOrientation = (orient: { fromSide: 'a' | 'b'; toSide: 'a' | 'b' }): OrientResult => {
        const countsFit =
          run.from.length <= media.ends[orient.fromSide].count &&
          run.to.length <= media.ends[orient.toSide].count;
        let boundEndpointsFit = true;
        let compatibleEndpointCount = 0;
        const extraBoundBySrcPort = new Map<string, number>();
        const seenBoundKeys = new Set<string>();
        const newBoundLegKeys: { sk: string; legKey: string }[] = [];

        const checkBoundSide = (eps: readonly CableEndpoint[], cableSide: 'a' | 'b') => {
          for (const ep of eps) {
            if (!ep.portRef) continue;
            const resolvedEp = isLiveMountedEndpoint(ep);
            if (!resolvedEp) {
              boundEndpointsFit = false;
              continue;
            }
            const { src } = resolvedEp;
            const legs = resolveSrcPortLegs(lib, src, ep.portRef, legsBySrcPort);
            if (
              !legs ||
              !legs.length ||
              (ep.connector !== undefined && (ep.connector < 1 || ep.connector > legs.length))
            ) {
              boundEndpointsFit = false;
              continue;
            }
            const leg = ep.connector !== undefined ? legs[ep.connector - 1] : legs[0];
            if (!endFits(media, cableSide, leg)) {
              boundEndpointsFit = false;
              continue;
            }
            compatibleEndpointCount += 1;
            const sk = `${src.id}#${ep.portRef}`;
            const canonConn = canonicalLegIndex(legs, ep.connector);
            const legKey = `${ep.placementId}|${ep.portRef}|${canonConn ?? ''}`;
            if (!boundInRackKeys.has(legKey) && !seenBoundKeys.has(legKey)) {
              seenBoundKeys.add(legKey);
              newBoundLegKeys.push({ sk, legKey });
              if (!crossLegKeys.has(legKey)) {
                extraBoundBySrcPort.set(sk, (extraBoundBySrcPort.get(sk) ?? 0) + 1);
              }
            }
          }
        };

        checkBoundSide(run.from, orient.fromSide);
        checkBoundSide(run.to, orient.toSide);

        const buildSideDemands = (
          eps: readonly CableEndpoint[],
          sideKey: 'from' | 'to',
          uiSide: 'A' | 'B',
          cableSide: 'a' | 'b',
        ): SideDemand[] => {
          const unboundAll = eps.filter((e) => !e.portRef);
          if (!unboundAll.length) return [];
          const boundCount = eps.length - unboundAll.length;
          const endCount = Math.max(1, media.ends[cableSide].count);
          const plugsPerCable = Math.max(unboundAll.length, endCount - boundCount);
          const totalPlugs = run.quantity * plugsPerCable;
          const m = unboundAll.length;
          const q = Math.floor(totalPlugs / m);
          const rem = totalPlugs % m;
          const bySrc = new Map<string, SideDemand>();
          for (let i = 0; i < m; i++) {
            const ep = unboundAll[i];
            const need = q + (i < rem ? 1 : 0);
            if (need <= 0) continue;
            const resolvedEp = isLiveMountedEndpoint(ep);
            if (!resolvedEp) continue;
            const { instId, src } = resolvedEp;
            if (getSlots(src.id).some((s) => endFits(media, cableSide, s.leg))) {
              compatibleEndpointCount += 1;
            }
            const req: UnboundRequest = { unboundOrder: i, instId, need };
            const existing = bySrc.get(src.id);
            if (existing) {
              existing.need += need;
              existing.requests.push(req);
            } else {
              bySrc.set(src.id, {
                sideKey,
                uiSide,
                cableSide,
                srcId: src.id,
                displayLabel: placementInstanceLabel(design, ep.placementId) ?? src.label,
                need,
                requests: [req],
              });
            }
          }
          return [...bySrc.values()];
        };

        const demands = [
          ...buildSideDemands(run.from, 'from', 'A', orient.fromSide),
          ...buildSideDemands(run.to, 'to', 'B', orient.toSide),
        ];

        const issues: string[] = [];
        const allocatedLegs: PortLeg[] = [];
        const slotDelta = new Map<PlacementPortSlot, number>();
        const takenLegKeys = new Set<string>();
        const allocatedBySideUnbound = new Map<string, CableEndpoint[]>();
        let allUnboundFit = true;

        const slotBreakdown = (s: PlacementPortSlot) => {
          const boundCap = Math.min(
            s.totalCap,
            (boundLegsBySrcPort.get(s.sk) ?? 0) + (extraBoundBySrcPort.get(s.sk) ?? 0),
          );
          const crossCap = Math.min(s.totalCap - boundCap, crossUnboundBySrcPort.get(s.sk) ?? 0);
          const priorUnbound = unboundUsedBySrcPort.get(s.sk) ?? 0;
          const priorUsed = Math.min(s.totalCap - crossCap, boundCap + priorUnbound);
          const availBeforeRun = Math.max(0, s.totalCap - crossCap - priorUsed);
          const takenThisRun = slotDelta.get(s) ?? 0;
          const availNow = Math.max(0, availBeforeRun - takenThisRun);
          return { crossCap, priorUsed, takenThisRun, availNow };
        };

        for (const dem of demands) {
          const matchingSlots = getSlots(dem.srcId).filter((s) => endFits(media, dem.cableSide, s.leg));
          if (matchingSlots.length === 0) {
            allUnboundFit = false;
            issues.push(
              `${dem.uiSide} ${dem.displayLabel} has no compatible ports for ${media.name} (${describeCableEndForIssue(media, dem.cableSide)})`,
            );
            continue;
          }

          let crossMarked = 0;
          let priorConnected = 0;
          let sameRunTaken = 0;
          let availNow = 0;
          let hasMultiLeg = false;
          for (const s of matchingSlots) {
            if (s.legsCount > 1) hasMultiLeg = true;
            const b = slotBreakdown(s);
            crossMarked += b.crossCap;
            priorConnected += b.priorUsed;
            sameRunTaken += b.takenThisRun;
            availNow += b.availNow;
          }

          if (dem.need > availNow) {
            allUnboundFit = false;
            const unitNoun = hasMultiLeg ? 'connector(s)' : 'port(s)';
            const reasons: string[] = [];
            if (priorConnected > 0) reasons.push(`${priorConnected} already connected`);
            if (crossMarked > 0) reasons.push(`${crossMarked} marked cross-rack`);
            const suffix = reasons.length > 0 ? ` (${reasons.join(', ')})` : '';
            if (sameRunTaken > 0) {
              issues.push(
                `A/B ${dem.displayLabel} needs ${sameRunTaken + dem.need} compatible in-rack ${unitNoun} for ${media.name}, only ${availNow + sameRunTaken} available${suffix}`,
              );
            } else {
              issues.push(
                `${dem.uiSide} ${dem.displayLabel} needs ${dem.need} compatible in-rack ${unitNoun} for ${media.name}, only ${availNow} available${suffix}`,
              );
            }
            if (
              fiberRunLen > 0 &&
              matchingSlots.every((s) => s.leg.reachM !== undefined && s.leg.reachM > 0 && fiberRunLen > s.leg.reachM)
            ) {
              let longestReachSlot = matchingSlots[0]!;
              for (const s of matchingSlots) {
                if ((s.leg.reachM ?? 0) > (longestReachSlot.leg.reachM ?? 0)) longestReachSlot = s;
              }
              allocatedLegs.push(longestReachSlot.leg);
            }
            continue;
          }

          const reachPasses = fiberRunLen > 0 ? [false, true] : [true];
          const peerPasses =
            usedLegKeys.size > 0 && matchingSlots.some((s) => s.peerPortRef !== undefined && !!s.peerLegs?.length)
              ? [true, false]
              : [false];
          const hasActivePassThroughPeer = (instId: string, s: PlacementPortSlot, lIdx: number): boolean => {
            const peerPortRef = s.peerPortRef;
            const peerLegs = s.peerLegs;
            if (!peerPortRef || !peerLegs || !peerLegs.length) return false;
            const isPeerLegActive = (peerLeg: PortLeg): boolean => {
              const peerLk = `${instId}|${peerPortRef}|${peerLeg.index ?? ''}`;
              return usedLegKeys.has(peerLk) && !seenBoundKeys.has(peerLk) && !takenLegKeys.has(peerLk);
            };
            if (peerLegs.length === s.legs.length) return isPeerLegActive(peerLegs[lIdx]);
            if (s.legs.length === 1) return peerLegs.some(isPeerLegActive);
            if (peerLegs.length === 1) return isPeerLegActive(peerLegs[0]);
            return lIdx < peerLegs.length ? isPeerLegActive(peerLegs[lIdx]) : false;
          };
          const allInsts = instancesBySrcId.get(dem.srcId) ?? [];
          for (const req of dem.requests) {
            const pickedEndpoints: CableEndpoint[] = [];
            let remNeed = req.need;
            const primaryInsts = allInsts.filter((x) => x.id === req.instId);
            const overflowInsts = allInsts.length > primaryInsts.length ? allInsts.filter((x) => x.id !== req.instId) : [];

            const allocateFromInstances = (insts: readonly PlacementInstance[]) => {
              if (!insts.length || remNeed <= 0) return;
              for (const allowShortReach of reachPasses) {
                if (remNeed <= 0) break;
                for (const requirePairedPeer of peerPasses) {
                  if (remNeed <= 0) break;
                  for (let targetTier = 0; targetTier < 5 && remNeed > 0; targetTier++) {
                    for (const inst of insts) {
                      if (remNeed <= 0) break;
                      for (const s of matchingSlots) {
                        if (remNeed <= 0) break;
                        if (requirePairedPeer && (!s.peerPortRef || !s.peerLegs?.length)) continue;
                        if (slotBaseTier(s, media) !== targetTier) continue;
                        if (!allowShortReach && s.leg.reachM && s.leg.reachM > 0 && s.leg.reachM < fiberRunLen) continue;
                        let tookOnSlot = false;
                        for (let lIdx = 0; lIdx < s.legs.length && remNeed > 0; lIdx++) {
                          const leg = s.legs[lIdx];
                          const lk = `${inst.id}|${s.portRef}|${leg.index ?? ''}`;
                          if (usedLegKeys.has(lk) || seenBoundKeys.has(lk) || takenLegKeys.has(lk)) continue;
                          if (requirePairedPeer && !hasActivePassThroughPeer(inst.id, s, lIdx)) continue;
                          takenLegKeys.add(lk);
                          slotDelta.set(s, (slotDelta.get(s) ?? 0) + 1);
                          pickedEndpoints.push(
                            s.legs.length > 1
                              ? { placementId: inst.id, portRef: s.portRef, connector: leg.index ?? lIdx + 1 }
                              : leg.index !== undefined
                                ? { placementId: inst.id, portRef: s.portRef, connector: leg.index }
                                : { placementId: inst.id, portRef: s.portRef },
                          );
                          tookOnSlot = true;
                          remNeed -= 1;
                        }
                        if (tookOnSlot) {
                          allocatedLegs.push(s.leg);
                        }
                      }
                    }
                  }
                }
              }
            };

            allocateFromInstances(primaryInsts);
            if (remNeed > 0) allocateFromInstances(overflowInsts);
            allocatedBySideUnbound.set(`${dem.sideKey}:${req.unboundOrder}`, pickedEndpoints);
          }
        }

        const ok = !hasInvalidPlacement && countsFit && boundEndpointsFit && allUnboundFit;
        return {
          orient,
          ok,
          countsFit,
          compatibleEndpointCount,
          issues,
          allocatedLegs,
          slotDelta,
          newBoundLegKeys,
          takenLegKeys,
          allocatedBySideUnbound,
        };
      };

      let chosen = evaluateOrientation(DEFAULT_ORIENTATION);
      if (!chosen.ok && cableEndsDiffer(media)) {
        const rev = evaluateOrientation(REVERSE_ORIENTATION);
        if (
          rev.ok ||
          (rev.countsFit && !chosen.countsFit && rev.compatibleEndpointCount > 0) ||
          (rev.countsFit === chosen.countsFit && rev.compatibleEndpointCount > chosen.compatibleEndpointCount)
        ) {
          chosen = rev;
        }
      }

      runOrientation.set(run, chosen.orient);
      unboundDiagnostics.set(
        run,
        chosen.issues.length > 0 || chosen.allocatedLegs.length > 0
          ? { issues: chosen.issues, attachedLegs: chosen.allocatedLegs }
          : EMPTY_UNBOUND_DIAGNOSTICS,
      );

      if (chosen.ok) {
        compatibleRuns.add(run);
        const hasEffectiveLen =
          (run.from.length > 0 && run.to.length > 0) || (run.lengthM !== undefined && run.lengthM > 0);
        if (!hasRack || hasEffectiveLen) {
          for (const ep of [...run.from, ...run.to]) {
            if (!ep.portRef) continue;
            addWiredPortCount(basePlacementId(ep.placementId), ep.portRef, run.quantity);
          }
          for (const { sk, legKey } of chosen.newBoundLegKeys) {
            if (!boundInRackKeys.has(legKey)) {
              boundInRackKeys.add(legKey);
              usedLegKeys.add(legKey);
              if (crossLegKeys.has(legKey)) {
                const prevCross = crossUnboundBySrcPort.get(sk) ?? 0;
                if (prevCross > 1) crossUnboundBySrcPort.set(sk, prevCross - 1);
                else crossUnboundBySrcPort.delete(sk);
              }
              boundLegsBySrcPort.set(sk, (boundLegsBySrcPort.get(sk) ?? 0) + 1);
            }
          }
          for (const [slot, take] of chosen.slotDelta) {
            unboundUsedBySrcPort.set(slot.sk, (unboundUsedBySrcPort.get(slot.sk) ?? 0) + take);
            addWiredPortCount(slot.srcId, slot.portRef, take);
          }
          for (const lk of chosen.takenLegKeys) {
            usedLegKeys.add(lk);
          }
          if (run.from.length > 0 && run.to.length > 0) {
            const materializeSide = (
              eps: readonly CableEndpoint[],
              sideKey: 'from' | 'to',
              cableSide: 'a' | 'b',
            ): readonly (readonly CableEndpoint[])[] => {
              const unboundPositions: number[] = [];
              for (let i = 0; i < eps.length; i++) {
                if (!eps[i].portRef) unboundPositions.push(i);
              }
              const m = unboundPositions.length;
              if (m === 0) {
                return Array.from({ length: run.quantity }, () => eps);
              }
              const boundCount = eps.length - m;
              const endCount = Math.max(1, media.ends[cableSide].count);
              const plugsPerCable = Math.max(m, endCount - boundCount);
              const allocs = Array.from(
                { length: m },
                (_, u) => chosen.allocatedBySideUnbound.get(`${sideKey}:${u}`) ?? [],
              );
              const cursors = new Array<number>(m).fill(0);
              const unboundOrderByEpIndex = new Map<number, number>();
              for (let u = 0; u < m; u++) unboundOrderByEpIndex.set(unboundPositions[u], u);

              const perCable: CableEndpoint[][] = [];
              const countsForCable = new Array<number>(m);
              for (let qIdx = 0; qIdx < run.quantity; qIdx++) {
                countsForCable.fill(0);
                const startP = qIdx * plugsPerCable;
                const endP = startP + plugsPerCable;
                for (let p = startP; p < endP; p++) {
                  countsForCable[p % m] += 1;
                }
                const resolved: CableEndpoint[] = [];
                for (let i = 0; i < eps.length; i++) {
                  const ep = eps[i];
                  if (ep.portRef) {
                    resolved.push(ep);
                    continue;
                  }
                  const u = unboundOrderByEpIndex.get(i)!;
                  const take = countsForCable[u];
                  const list = allocs[u];
                  const curAt = cursors[u];
                  for (let t = 0; t < take && curAt + t < list.length; t++) {
                    resolved.push(list[curAt + t]);
                  }
                  cursors[u] = curAt + take;
                }
                perCable.push(resolved);
              }
              return perCable;
            };

            const fromPerCable = materializeSide(run.from, 'from', chosen.orient.fromSide);
            const toPerCable = materializeSide(run.to, 'to', chosen.orient.toSide);
            const runAssemblies: ResolvedCableAssembly[] = [];
            for (let qIdx = 0; qIdx < run.quantity; qIdx++) {
              const preferredId = run.quantity > 1 ? `${run.id}#${qIdx + 1}` : run.id;
              runAssemblies.push({
                id: nextAssemblyId(preferredId),
                runId: run.id,
                mediaId: run.mediaId,
                from: fromPerCable[qIdx],
                to: toPerCable[qIdx],
                fromSide: chosen.orient.fromSide,
              });
            }
            assembliesByRun.set(run, runAssemblies);
          }
        }
      }
    }
  }

  const compatibleAssemblies: ResolvedCableAssembly[] = [];
  for (const run of cbs) {
    const asms = assembliesByRun.get(run);
    if (asms) {
      for (let i = 0; i < asms.length; i++) compatibleAssemblies.push(asms[i]);
    }
  }

  const entry: CompatibleCablesCacheEntry = {
    templateId: design.templateId,
    placementsRef: pls,
    placementsSnap: [...pls],
    deviceIdsSnap: pls.map((p) => p.deviceId),
    labelsSnap: pls.map((p) => p.label),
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
    compatibleAssemblies,
    wiredByPlacement,
    runOrientation,
    unboundDiagnostics,
  };
  perLib.set(design, entry);
  return entry;
}

function withCandidateRun(design: RackDesign, run: CableRun): RackDesign {
  const idx = design.cables.findIndex((x) => x.id === run.id);
  const cables =
    idx >= 0 ? design.cables.map((x, i) => (i === idx ? run : x)) : [...design.cables, run];
  return { ...design, cables };
}

/**
 * Resolves which cable end (`'a'` / `'b'`) attaches to `run.from` and `run.to` (defaulting to `'a'` on `from` and
 * `'b'` on `to`, and flipping to `'b'` -> `'a'` when an asymmetric cable's bound or `Port: any` endpoints fit in
 * reverse orientation).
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
  const media = lib.cableMedia.get(run.mediaId);
  if (!media || !cableEndsDiffer(media)) return DEFAULT_ORIENTATION;
  const hasUnbound = run.from.some((e) => !e.portRef) || run.to.some((e) => !e.portRef);
  if (!hasUnbound) {
    return evaluateBoundCableRun(lib, design, run, Boolean(lib.racks.get(design.templateId))).orient;
  }
  return getCompatibleCablesIndex(lib, withCandidateRun(design, run)).runOrientation.get(run) ?? DEFAULT_ORIENTATION;
}

/**
 * Compatibility and available non-cross-rack port-capacity diagnostics (plus allocated `PortLeg`s for optical reach
 * checks) for any unbound `Port: any` (`portRef === ''`) endpoints on `run`.
 */
export function unboundCableRunDiagnostics(
  lib: Library,
  design: RackDesign,
  run: CableRun,
): UnboundCableDiagnostics {
  const hasUnbound = run.from.some((e) => !e.portRef) || run.to.some((e) => !e.portRef);
  if (!hasUnbound) return EMPTY_UNBOUND_DIAGNOSTICS;
  if (design.cables.length > 0) {
    const idx = getCompatibleCablesIndex(lib, design);
    if (idx.inDesign.has(run)) return idx.unboundDiagnostics.get(run) ?? EMPTY_UNBOUND_DIAGNOSTICS;
  }
  return getCompatibleCablesIndex(lib, withCandidateRun(design, run)).unboundDiagnostics.get(run) ?? EMPTY_UNBOUND_DIAGNOSTICS;
}

/**
 * True when `run`'s cable media exists in `lib`, `quantity > 0`, neither end exceeds the matched cable end's connector
 * count, every bound endpoint references a live mounted placement whose resolved port/connector leg fits that cable
 * end (in either `A -> B` or reversed `B -> A` orientation), and every unbound (`portRef === ''`) endpoint has
 * sufficient compatible non-cross-rack port capacity on its target placement; over-length runs remain compatible
 * (matching cross-rack `pruneCrossCables`).
 */
export function isCompatibleCableRun(lib: Library, design: RackDesign, run: CableRun): boolean {
  if (design.cables.length > 0) {
    const idx = getCompatibleCablesIndex(lib, design);
    if (idx.inDesign.has(run)) return idx.compatibleRuns.has(run);
  }
  const hasUnbound = run.from.some((e) => !e.portRef) || run.to.some((e) => !e.portRef);
  if (!hasUnbound) {
    return evaluateBoundCableRun(lib, design, run, Boolean(lib.racks.get(design.templateId))).ok;
  }
  return getCompatibleCablesIndex(lib, withCandidateRun(design, run)).compatibleRuns.has(run);
}

/**
 * Wired leg count per `portRef` on `placementId` across all compatible mounted in-rack `design.cables` (including
 * unbound `portRef === ''` device-level runs matched against the placement's compatible non-cross-rack ports).
 */
export function compatibleWiredLegsByPort(
  lib: Library,
  design: RackDesign | undefined,
  placementId: string,
): ReadonlyMap<string, number> {
  if (!design || design.cables.length === 0) return EMPTY_WIRED_PORT_MAP;
  return getCompatibleCablesIndex(lib, design).wiredByPlacement.get(placementId) ?? EMPTY_WIRED_PORT_MAP;
}

/**
 * Concrete per-cable endpoint assemblies across all compatible mounted in-rack `design.cables`, expanding `Port: any`
 * (`portRef === ''`) runs and `quantity > 1` runs onto disjoint compatible non-cross-rack ports and connector legs.
 */
export function compatibleCableAssemblies(
  lib: Library,
  design: RackDesign | undefined,
): readonly ResolvedCableAssembly[] {
  if (!design || design.cables.length === 0) return EMPTY_ASSEMBLIES;
  return getCompatibleCablesIndex(lib, design).compatibleAssemblies;
}
