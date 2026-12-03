import type { Library } from '../library/library';
import type { CableEndpoint, CableRun, Mount, Placement, RackDesign } from '../design/types';
import { compatibleCableAssemblies } from '../design/cabling';
import { resolvedPortLegs } from '../design/cross-rack';
import { cableGroupsOnFace, drawOrder, formatPortRef } from '../device/ports';
import type { DeviceCategory, DeviceDefinition, PortGroup, PortSetting } from '../device/types';
import type { CrossRackCable, DcLayout, RackAssignment, Row } from './types';
import { displayRackLabel } from './assign';
import type { DesignLookup } from './tiles';
import {
  expandPlacements,
  isUnmountedPlacement,
  placementInstanceLabel,
  type PlacementInstance,
} from '../design/placement';
import { placedDevice } from '../design/sizing';
import { unitsIn } from '../units';
import { CATEGORY_TRAITS } from '../device/categories';
import { cableConnectorPairs, cablePairs } from '../optics/fiber-map';
import { crossCableEndOrientation, pruneCrossCables } from './cross-cables';

export { cableConnectorPairs, cablePairs };

/** A port of a device in a rack of the layout. */
export interface TracePort { assignmentId: string; placementId: string; portRef: string; connector?: number }

/** A picked port (or individual connector leg on a multi-receptacle port) within a rack side. */
export interface TracePortPick { placementId: string; portRef: string; connector?: number }

/** One end of a trace: a rack and the ports picked in it (any devices, any ports); none picked = the whole rack. */
export interface TraceSide { assignmentId: string; ports?: TracePortPick[] }

/** `cable` = in-rack cable, `cross` = cross-rack cable, `pass` = a pass-through panel's front port to its rear twin. */
export type TraceLinkKind = 'cable' | 'cross' | 'pass';

/** `cable` = the physical cable it rides on (`<rack>/<run id>`, `x/<cross cable id>`), so links count as cables. */
export interface TraceLink { a: string; b: string; kind: TraceLinkKind; mediaId?: string; cable?: string }

/** A traced topology, kept for the session (not saved in the project). */
export interface TopoTrace {
  id: string;
  name: string;
  /** True when explicitly renamed via `useTraces.rename`; otherwise `name` tracks live rack/device labels. */
  customName?: boolean;
  layoutId: string;
  a: TraceSide;
  b?: TraceSide;
  /** Keys (`tracePortKey`) of the A side's ports. */
  start: string[];
  links: TraceLink[];
}

/**
 * Key of a port in the trace graph. Ports with several connectors (e.g. a 2xDR4+ / 2xFR4 dual-receptacle optic or
 * a housing slot with 2x MMC-16) are separate per connector (`~1`, `~2`): leg A of a port only carries cables on leg A,
 * and connector A of a pass-through slot only continues to connector A on the other face.
 */
export const tracePortKey = (p: TracePort, connector?: number) => {
  const c = connector ?? p.connector;
  return `${p.assignmentId}#${p.placementId}#${p.portRef}${c ? `~${c}` : ''}`;
};

function groupOfRef(portRef: string): string {
  const slash = portRef.indexOf('/');
  const tilde = portRef.indexOf('~');
  const end = slash >= 0 && tilde >= 0 ? Math.min(slash, tilde) : slash >= 0 ? slash : tilde;
  return end < 0 ? portRef : portRef.slice(0, end);
}

function assignmentIdOfKey(key: string): string {
  const h1 = key.indexOf('#');
  return h1 < 0 ? key : key.slice(0, h1);
}

function deviceKey(portKey: string): string {
  const h1 = portKey.indexOf('#');
  if (h1 < 0) return `${portKey}#`;
  const h2 = portKey.indexOf('#', h1 + 1);
  return h2 < 0 ? portKey : portKey.slice(0, h2);
}

function canonLinkKey(a: string, b: string, kind: string): string {
  return a <= b ? `${a}|${b}|${kind}` : `${b}|${a}|${kind}`;
}

export function parseTracePortKey(key: string): TracePort {
  const h1 = key.indexOf('#');
  if (h1 < 0) return { assignmentId: key, placementId: '', portRef: '' };
  const h2 = key.indexOf('#', h1 + 1);
  const assignmentId = key.slice(0, h1);
  const placementId = h2 < 0 ? key.slice(h1 + 1) : key.slice(h1 + 1, h2);
  const raw = h2 < 0 ? '' : key.slice(h2 + 1);
  const tilde = raw.indexOf('~');
  if (tilde < 0) return { assignmentId, placementId, portRef: raw };
  const c = Number(raw.slice(tilde + 1));
  return {
    assignmentId,
    placementId,
    portRef: raw.slice(0, tilde),
    ...(Number.isInteger(c) && c >= 1 ? { connector: c } : {}),
  };
}

/** Devices with pass-through port groups (fiber housings, RJ45 coupler panels…): port i continues on the other face. */
export const hasPassThrough = (d: DeviceDefinition | undefined) => !!d?.ports.some((g) => g.passThrough);

const POWER_ROLES = new Set<PortGroup['role']>(['inlet', 'outlet']);
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

/** Cable ports of a device on both faces; power inlets / outlets only when `power` is set. */
function devicePorts(device: DeviceDefinition, power: boolean): string[] {
  const out: string[] = [];
  for (const face of ['front', 'rear'] as const) {
    for (const g of cableGroupsOnFace(device, face)) {
      if (!power && POWER_ROLES.has(g.role)) continue;
      for (let i = 1; i <= g.count; i++) out.push(formatPortRef({ groupId: g.id, index: i }));
    }
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ memoized indices

class Deque<T> {
  private buf: (T | undefined)[];
  private head = 0;
  private tail = 0;
  private sizeCount = 0;

  constructor(initialCap = 64) {
    let cap = 16;
    while (cap < initialCap) cap <<= 1;
    this.buf = new Array<T | undefined>(cap);
  }

  get length(): number {
    return this.sizeCount;
  }

  push(item: T): void {
    if (this.sizeCount === this.buf.length) this.grow();
    this.buf[this.tail] = item;
    this.tail = (this.tail + 1) & (this.buf.length - 1);
    this.sizeCount += 1;
  }

  unshift(item: T): void {
    if (this.sizeCount === this.buf.length) this.grow();
    this.head = (this.head - 1) & (this.buf.length - 1);
    this.buf[this.head] = item;
    this.sizeCount += 1;
  }

  shift(): T | undefined {
    if (this.sizeCount === 0) return undefined;
    const item = this.buf[this.head];
    this.buf[this.head] = undefined;
    this.head = (this.head + 1) & (this.buf.length - 1);
    this.sizeCount -= 1;
    return item;
  }

  private grow(): void {
    const oldLen = this.buf.length;
    const next = new Array<T | undefined>(oldLen << 1);
    for (let i = 0; i < this.sizeCount; i++) {
      next[i] = this.buf[(this.head + i) & (oldLen - 1)];
    }
    this.buf = next;
    this.head = 0;
    this.tail = this.sizeCount;
  }
}

interface DeviceRoleInfo {
  transitGroupIds: ReadonlySet<string>;
  passGroupIds: ReadonlySet<string>;
  isPassDevice: boolean;
}

const deviceRoleCache = new WeakMap<DeviceDefinition, DeviceRoleInfo>();

function getDeviceRoleInfo(d: DeviceDefinition): DeviceRoleInfo {
  const existing = deviceRoleCache.get(d);
  if (existing) return existing;
  const transit = new Set<string>();
  for (const face of ['front', 'rear'] as const) {
    for (const g of cableGroupsOnFace(d, face)) {
      if (g.role === 'data' && !g.passThrough && !g.passThroughOf) transit.add(g.id);
    }
  }
  const pass = new Set<string>();
  let isPassDevice = false;
  for (const g of d.ports) {
    if (g.passThrough) isPassDevice = true;
    if (g.passThrough || g.passThroughOf) pass.add(g.id);
  }
  const info: DeviceRoleInfo = {
    transitGroupIds: transit.size ? transit : EMPTY_STRING_SET,
    passGroupIds: pass.size ? pass : EMPTY_STRING_SET,
    isPassDevice,
  };
  deviceRoleCache.set(d, info);
  return info;
}

interface EndpointSnap {
  ref: CableEndpoint;
  placementId: string;
  portRef: string;
  connector: number | undefined;
}

interface PortSettingsSnap {
  ref: Record<string, PortSetting> | undefined;
  entries: readonly (readonly [string, PortSetting, string | undefined, string | undefined, string | undefined, string | undefined])[];
}

interface PlacementSnap {
  ref: Placement;
  id: string;
  deviceId: string;
  label: string;
  repeat: number | undefined;
  breakoutProfileId: string | undefined;
  mountRef: Mount;
  mountKind: Mount['kind'];
  mountPos: number;
  mountAux: string;
  portSettings: PortSettingsSnap;
  groupSettings: PortSettingsSnap;
}

interface RunSnap {
  ref: CableRun;
  id: string;
  mediaId: string;
  quantity: number;
  lengthM: number | undefined;
  route: CableRun['route'];
  fromRef: CableEndpoint[];
  fromSnap: EndpointSnap[];
  toRef: CableEndpoint[];
  toSnap: EndpointSnap[];
}

interface DesignCableLinkTemplate {
  aSuffix: string;
  bSuffix: string;
  mediaId: string;
  runId: string;
}

interface DesignPassThroughPair {
  frontSuffix: string;
  rearSuffix: string;
}

function snapEndpoints(eps: readonly CableEndpoint[]): EndpointSnap[] {
  return eps.map((e) => ({
    ref: e,
    placementId: e.placementId,
    portRef: e.portRef,
    connector: e.connector,
  }));
}

function sameEndpoints(live: readonly CableEndpoint[], ref: readonly CableEndpoint[], snap: readonly EndpointSnap[]): boolean {
  if (live !== ref || live.length !== snap.length) return false;
  for (let i = 0; i < live.length; i++) {
    const e = live[i];
    const s = snap[i];
    if (e !== s.ref || e.placementId !== s.placementId || e.portRef !== s.portRef || e.connector !== s.connector) return false;
  }
  return true;
}

function sameOptionalEndpoints(
  live: readonly CableEndpoint[] | undefined,
  ref: readonly CableEndpoint[] | undefined,
  snap: readonly EndpointSnap[] | undefined,
): boolean {
  if (live === undefined && ref === undefined) return true;
  if (!live || !ref || !snap) return false;
  return sameEndpoints(live, ref, snap);
}

function snapSettings(map: Record<string, PortSetting> | undefined): PortSettingsSnap {
  if (!map) return { ref: undefined, entries: [] };
  const keys = Object.keys(map);
  if (!keys.length) return { ref: map, entries: [] };
  return {
    ref: map,
    entries: keys.map((k) => {
      const v = map[k];
      return [k, v, v.mode, v.reach, v.opticId, v.cableId] as const;
    }),
  };
}

function sameSettings(live: Record<string, PortSetting> | undefined, snap: PortSettingsSnap): boolean {
  if (live !== snap.ref) return false;
  if (!live) return true;
  const keys = Object.keys(live);
  if (keys.length !== snap.entries.length) return false;
  for (let i = 0; i < snap.entries.length; i++) {
    const [k, vRef, mode, reach, opticId, cableId] = snap.entries[i];
    if (!Object.hasOwn(live, k)) return false;
    const v = live[k];
    if (v !== vRef || v.mode !== mode || v.reach !== reach || v.opticId !== opticId || v.cableId !== cableId) return false;
  }
  return true;
}

function snapPlacement(p: Placement): PlacementSnap {
  const m = p.mount;
  return {
    ref: p,
    id: p.id,
    deviceId: p.deviceId,
    label: p.label,
    repeat: p.repeat,
    breakoutProfileId: p.breakoutProfileId,
    mountRef: m,
    mountKind: m.kind,
    mountPos: m.kind === 'rack' ? m.position : m.slot,
    mountAux: m.kind === 'rack' ? m.face : m.elementId,
    portSettings: snapSettings(p.portSettings),
    groupSettings: snapSettings(p.groupSettings),
  };
}

function samePlacement(p: Placement, s: PlacementSnap): boolean {
  const m = p.mount;
  return (
    p === s.ref &&
    p.id === s.id &&
    p.deviceId === s.deviceId &&
    p.label === s.label &&
    p.repeat === s.repeat &&
    p.breakoutProfileId === s.breakoutProfileId &&
    m === s.mountRef &&
    m.kind === s.mountKind &&
    (m.kind === 'rack' ? m.position : m.slot) === s.mountPos &&
    (m.kind === 'rack' ? m.face : m.elementId) === s.mountAux &&
    sameSettings(p.portSettings, s.portSettings) &&
    sameSettings(p.groupSettings, s.groupSettings)
  );
}

let nextDesignTraceInfoId = 1;

class DesignTraceInfo {
  readonly id = nextDesignTraceInfoId++;
  readonly templateId: string;
  readonly name: string;
  readonly hasRack: boolean;
  readonly placementsRef: Placement[];
  readonly placementsSnap: PlacementSnap[];
  readonly cablesRef: CableRun[];
  readonly cablesSnap: RunSnap[];
  readonly crossRackRef: CableEndpoint[] | undefined;
  readonly crossRackSnap: EndpointSnap[] | undefined;
  readonly expanded: readonly PlacementInstance[];
  readonly byPlacementId: ReadonlyMap<string, PlacementInstance>;
  readonly mountedById: ReadonlyMap<string, PlacementInstance>;

  private readonly lib: Library;
  private readonly design: RackDesign;
  private readonly legsCountCache = new Map<string, number>();
  private inRackLinksCache?: readonly DesignCableLinkTemplate[];
  private passPairsCache?: readonly DesignPassThroughPair[];
  private defaultSideSuffixesCache?: readonly string[];

  constructor(lib: Library, design: RackDesign) {
    this.lib = lib;
    this.design = design;
    this.templateId = design.templateId;
    this.name = design.name;
    this.hasRack = Boolean(lib.racks.get(design.templateId));
    this.placementsRef = design.placements;
    this.placementsSnap = design.placements.map(snapPlacement);
    this.cablesRef = design.cables;
    this.cablesSnap = design.cables.map((c) => ({
      ref: c,
      id: c.id,
      mediaId: c.mediaId,
      quantity: c.quantity,
      lengthM: c.lengthM,
      route: c.route,
      fromRef: c.from,
      fromSnap: snapEndpoints(c.from),
      toRef: c.to,
      toSnap: snapEndpoints(c.to),
    }));
    this.crossRackRef = design.crossRack;
    this.crossRackSnap = design.crossRack ? snapEndpoints(design.crossRack) : undefined;

    const unmountedSrcIds = this.hasRack
      ? new Set(design.placements.filter((p) => isUnmountedPlacement(lib, design, p)).map((p) => p.id))
      : EMPTY_STRING_SET;
    const expanded = expandPlacements(lib, design);
    const byId = new Map<string, PlacementInstance>();
    const mounted = new Map<string, PlacementInstance>();
    for (const inst of expanded) {
      byId.set(inst.id, inst);
      if (!unmountedSrcIds.has(inst.sourcePlacementId)) mounted.set(inst.id, inst);
    }
    this.expanded = expanded;
    this.byPlacementId = byId;
    this.mountedById = mounted;
  }

  matches(design: RackDesign): boolean {
    if (
      this.templateId !== design.templateId ||
      this.name !== design.name ||
      this.placementsRef !== design.placements ||
      this.placementsSnap.length !== design.placements.length ||
      this.cablesRef !== design.cables ||
      this.cablesSnap.length !== design.cables.length ||
      !sameOptionalEndpoints(design.crossRack, this.crossRackRef, this.crossRackSnap)
    ) {
      return false;
    }
    for (let i = 0; i < design.placements.length; i++) {
      if (!samePlacement(design.placements[i], this.placementsSnap[i])) return false;
    }
    for (let i = 0; i < design.cables.length; i++) {
      const c = design.cables[i];
      const s = this.cablesSnap[i];
      if (
        c !== s.ref ||
        c.id !== s.id ||
        c.mediaId !== s.mediaId ||
        c.quantity !== s.quantity ||
        c.lengthM !== s.lengthM ||
        c.route !== s.route ||
        !sameEndpoints(c.from, s.fromRef, s.fromSnap) ||
        !sameEndpoints(c.to, s.toRef, s.toSnap)
      ) {
        return false;
      }
    }
    return true;
  }

  portLegsCount(placementId: string, portRef: string): number {
    if (!portRef) return 0;
    const ck = `${placementId}#${portRef}`;
    const cached = this.legsCountCache.get(ck);
    if (cached !== undefined) return cached;
    const legs = resolvedPortLegs(this.lib, this.design, placementId, portRef);
    const n = legs ? Math.max(1, legs.length) : 0;
    this.legsCountCache.set(ck, n);
    return n;
  }

  endpointExists(e: CableEndpoint): boolean {
    if (!this.mountedById.has(e.placementId)) return false;
    const n = this.portLegsCount(e.placementId, e.portRef);
    if (n <= 0) return false;
    return e.connector === undefined || (e.connector >= 1 && e.connector <= n);
  }

  endSuffix(e: CableEndpoint): string {
    const multi = this.portLegsCount(e.placementId, e.portRef) > 1;
    const c = multi ? e.connector ?? 1 : undefined;
    return `${e.placementId}#${e.portRef}${c ? `~${c}` : ''}`;
  }

  getInRackLinks(): readonly DesignCableLinkTemplate[] {
    if (this.inRackLinksCache) return this.inRackLinksCache;
    if (!this.design.cables.length) {
      this.inRackLinksCache = [];
      return this.inRackLinksCache;
    }
    const out: DesignCableLinkTemplate[] = [];
    const seen = new Set<string>();
    const assemblies = compatibleCableAssemblies(this.lib, this.design);
    for (let aIdx = 0; aIdx < assemblies.length; aIdx++) {
      const asm = assemblies[aIdx];
      const m = this.lib.cableMedia.get(asm.mediaId);
      const pairs = cableConnectorPairs(m, asm.from.length, asm.to.length, asm.fromSide ?? 'a');
      for (let k = 0; k < pairs.length; k++) {
        const [i, j] = pairs[k];
        const x = asm.from[i];
        const y = asm.to[j];
        if (!x?.portRef || !y?.portRef) continue;
        if (!this.endpointExists(x) || !this.endpointExists(y)) continue;
        const aSuffix = this.endSuffix(x);
        const bSuffix = this.endSuffix(y);
        if (aSuffix === bSuffix) continue;
        const dk = canonLinkKey(aSuffix, bSuffix, 'cable');
        if (seen.has(dk)) continue;
        seen.add(dk);
        out.push({ aSuffix, bSuffix, mediaId: asm.mediaId, runId: asm.id });
      }
    }
    this.inRackLinksCache = out;
    return out;
  }

  getPassThroughPairs(): readonly DesignPassThroughPair[] {
    if (this.passPairsCache) return this.passPairsCache;
    const out: DesignPassThroughPair[] = [];
    for (const p of this.expanded) {
      const d = this.lib.devices.get(p.deviceId);
      if (!d || !getDeviceRoleInfo(d).isPassDevice) continue;
      for (const g of d.ports) {
        if (!g.passThrough) continue;
        const twin = d.ports.find((x) => x.passThroughOf === g.id);
        const rearGroupId = twin?.id ?? (g.passThrough.rearId.trim() || `${g.id}-r`);
        for (let i = 1; i <= g.count; i++) {
          const frontRef = formatPortRef({ groupId: g.id, index: i });
          const rearRef = formatPortRef({ groupId: rearGroupId, index: i });
          const n = Math.max(this.portLegsCount(p.id, frontRef), this.portLegsCount(p.id, rearRef));
          if (n > 1) {
            for (let c = 1; c <= n; c++) {
              out.push({ frontSuffix: `${p.id}#${frontRef}~${c}`, rearSuffix: `${p.id}#${rearRef}~${c}` });
            }
          } else {
            out.push({ frontSuffix: `${p.id}#${frontRef}`, rearSuffix: `${p.id}#${rearRef}` });
          }
        }
      }
    }
    this.passPairsCache = out;
    return out;
  }

  getDefaultSidePortSuffixes(): readonly string[] {
    if (this.defaultSideSuffixesCache) return this.defaultSideSuffixesCache;
    const out: string[] = [];
    const seen = new Set<string>();
    const pushSuffix = (s: string) => {
      if (seen.has(s)) return;
      seen.add(s);
      out.push(s);
    };
    for (const p of this.expanded) {
      if (!this.mountedById.has(p.id)) continue;
      const d = placedDevice(this.lib, this.design, p);
      if (!d) continue;
      for (const portRef of devicePorts(d, false)) {
        const n = this.portLegsCount(p.id, portRef);
        if (n <= 0) continue;
        if (n === 1) pushSuffix(`${p.id}#${portRef}`);
        else for (let c = 1; c <= n; c++) pushSuffix(`${p.id}#${portRef}~${c}`);
      }
    }
    this.defaultSideSuffixesCache = out;
    return out;
  }
}

const designTraceCache = new WeakMap<Library, WeakMap<RackDesign, DesignTraceInfo>>();

function getDesignTraceInfo(lib: Library, design: RackDesign): DesignTraceInfo {
  let perLib = designTraceCache.get(lib);
  if (!perLib) {
    perLib = new WeakMap();
    designTraceCache.set(lib, perLib);
  }
  const cur = perLib.get(design);
  if (cur && cur.matches(design)) return cur;
  const next = new DesignTraceInfo(lib, design);
  perLib.set(design, next);
  return next;
}

interface ColoSnap {
  readonly coloRef: DcLayout['colos'][number];
  readonly coloName: string;
  readonly rowsRef: Row[];
  readonly rowsLen: number;
  readonly firstRow: Row | undefined;
  readonly lastRow: Row | undefined;
}

interface LayoutIndex {
  readonly gen: number;
  readonly layoutId: string;
  readonly assignmentsRef: RackAssignment[];
  readonly assignmentsLen: number;
  readonly firstAssignment: RackAssignment | undefined;
  readonly lastAssignment: RackAssignment | undefined;
  readonly colosRef: DcLayout['colos'];
  readonly coloSnaps: readonly ColoSnap[];
  readonly assignmentById: ReadonlyMap<string, RackAssignment>;
  readonly assignmentOrder: ReadonlyMap<string, number>;
  readonly rowById: ReadonlyMap<string, Row>;
  readonly coloByRowId: ReadonlyMap<string, DcLayout['colos'][number]>;
}

let nextLayoutIndexGen = 1;
const layoutIndexCache = new WeakMap<DcLayout, LayoutIndex>();

function sameColoSnaps(colos: DcLayout['colos'], snaps: readonly ColoSnap[]): boolean {
  if (colos.length !== snaps.length) return false;
  for (let i = 0; i < colos.length; i++) {
    const c = colos[i];
    const s = snaps[i];
    if (c === s.coloRef) continue;
    const rows = c.rows;
    if (
      c.name !== s.coloName ||
      rows !== s.rowsRef ||
      rows.length !== s.rowsLen ||
      rows[0] !== s.firstRow ||
      rows[rows.length - 1] !== s.lastRow
    ) {
      return false;
    }
  }
  return true;
}

function getLayoutIndex(layout: DcLayout): LayoutIndex {
  const asg = layout.assignments;
  const colos = layout.colos ?? [];
  const cur = layoutIndexCache.get(layout);
  if (
    cur &&
    cur.layoutId === layout.id &&
    cur.assignmentsRef === asg &&
    cur.assignmentsLen === asg.length &&
    cur.firstAssignment === asg[0] &&
    cur.lastAssignment === asg[asg.length - 1] &&
    (cur.colosRef === colos || sameColoSnaps(colos, cur.coloSnaps))
  ) {
    return cur;
  }
  const assignmentById = new Map<string, RackAssignment>();
  const assignmentOrder = new Map<string, number>();
  for (let i = 0; i < asg.length; i++) {
    const a = asg[i];
    assignmentById.set(a.id, a);
    assignmentOrder.set(a.id, i);
  }
  const rowById = new Map<string, Row>();
  const coloByRowId = new Map<string, DcLayout['colos'][number]>();
  const coloSnaps: ColoSnap[] = [];
  for (let ci = 0; ci < colos.length; ci++) {
    const c = colos[ci];
    const rows = c.rows;
    coloSnaps.push({
      coloRef: c,
      coloName: c.name,
      rowsRef: rows,
      rowsLen: rows.length,
      firstRow: rows[0],
      lastRow: rows[rows.length - 1],
    });
    for (let ri = 0; ri < rows.length; ri++) {
      rowById.set(rows[ri].id, rows[ri]);
      coloByRowId.set(rows[ri].id, c);
    }
  }
  const next: LayoutIndex = {
    gen: nextLayoutIndexGen++,
    layoutId: layout.id,
    assignmentsRef: asg,
    assignmentsLen: asg.length,
    firstAssignment: asg[0],
    lastAssignment: asg[asg.length - 1],
    colosRef: colos,
    coloSnaps,
    assignmentById,
    assignmentOrder,
    rowById,
    coloByRowId,
  };
  layoutIndexCache.set(layout, next);
  return next;
}

interface CheckedDesignSnap {
  designId: string;
  designRef: RackDesign | undefined;
  infoId: number;
  crossRackRef: CableEndpoint[] | undefined;
  crossRackSnap: EndpointSnap[] | undefined;
}

function captureCheckedDesign(lib: Library, designId: string, d: RackDesign | undefined): CheckedDesignSnap {
  if (!d) {
    return { designId, designRef: undefined, infoId: 0, crossRackRef: undefined, crossRackSnap: undefined };
  }
  const info = getDesignTraceInfo(lib, d);
  return {
    designId,
    designRef: d,
    infoId: info.id,
    crossRackRef: d.crossRack,
    crossRackSnap: d.crossRack ? snapEndpoints(d.crossRack) : undefined,
  };
}

function checkedDesignsMatch(lib: Library, designs: DesignLookup, snaps: readonly CheckedDesignSnap[]): boolean {
  for (let i = 0; i < snaps.length; i++) {
    const s = snaps[i];
    const cur = designs(s.designId);
    if (cur !== s.designRef) return false;
    if (cur) {
      if (getDesignTraceInfo(lib, cur).id !== s.infoId) return false;
      if (!sameOptionalEndpoints(cur.crossRack, s.crossRackRef, s.crossRackSnap)) return false;
    }
  }
  return true;
}

interface CrossCableSnap {
  ref: CrossRackCable;
  id: string;
  mediaId: string;
  fromRef: CrossRackCable['from'];
  fromAssignIds: readonly string[];
  fromSnap: EndpointSnap[];
  toRef: CrossRackCable['to'];
  toAssignIds: readonly string[];
  toSnap: EndpointSnap[];
}

interface IndexedCrossCable {
  cable: CrossRackCable;
  order: number;
  fromSide: 'a' | 'b';
}

interface CrossIndex {
  readonly gen: number;
  readonly layoutGen: number;
  readonly crossCablesRef: CrossRackCable[] | undefined;
  readonly crossCablesSnap: readonly CrossCableSnap[];
  readonly checkedDesigns: readonly CheckedDesignSnap[];
  readonly items: readonly IndexedCrossCable[];
  readonly byRack: ReadonlyMap<string, readonly IndexedCrossCable[]>;
}

const EMPTY_CROSS_BY_RACK: ReadonlyMap<string, readonly IndexedCrossCable[]> = new Map();
let nextCrossIndexGen = 1;
const crossIndexCache = new WeakMap<Library, WeakMap<DcLayout, CrossIndex>>();

function sameCrossCables(live: CrossRackCable[] | undefined, ref: CrossRackCable[] | undefined, snap: readonly CrossCableSnap[]): boolean {
  if (live !== ref) return false;
  if (!live) return snap.length === 0;
  if (live.length !== snap.length) return false;
  for (let i = 0; i < live.length; i++) {
    const c = live[i];
    const s = snap[i];
    if (
      c !== s.ref ||
      c.id !== s.id ||
      c.mediaId !== s.mediaId ||
      !sameEndpoints(c.from, s.fromRef, s.fromSnap) ||
      !sameEndpoints(c.to, s.toRef, s.toSnap)
    ) {
      return false;
    }
    for (let j = 0; j < c.from.length; j++) if (c.from[j].assignmentId !== s.fromAssignIds[j]) return false;
    for (let j = 0; j < c.to.length; j++) if (c.to[j].assignmentId !== s.toAssignIds[j]) return false;
  }
  return true;
}

function getCrossIndex(lib: Library, designs: DesignLookup, layout: DcLayout, layoutIdx: LayoutIndex): CrossIndex {
  let perLib = crossIndexCache.get(lib);
  if (!perLib) {
    perLib = new WeakMap();
    crossIndexCache.set(lib, perLib);
  }
  const rawCross = layout.crossCables;
  const cur = perLib.get(layout);
  if (
    cur &&
    cur.layoutGen === layoutIdx.gen &&
    sameCrossCables(rawCross, cur.crossCablesRef, cur.crossCablesSnap) &&
    checkedDesignsMatch(lib, designs, cur.checkedDesigns)
  ) {
    return cur;
  }

  if (!rawCross?.length) {
    const emptyEntry: CrossIndex = {
      gen: nextCrossIndexGen++,
      layoutGen: layoutIdx.gen,
      crossCablesRef: rawCross,
      crossCablesSnap: [],
      checkedDesigns: [],
      items: [],
      byRack: EMPTY_CROSS_BY_RACK,
    };
    perLib.set(layout, emptyEntry);
    return emptyEntry;
  }

  const touchedDesignIds = new Set<string>();
  for (let i = 0; i < rawCross.length; i++) {
    const c = rawCross[i];
    for (let j = 0; j < c.from.length; j++) {
      const a = layoutIdx.assignmentById.get(c.from[j].assignmentId);
      if (a) touchedDesignIds.add(a.designId);
    }
    for (let j = 0; j < c.to.length; j++) {
      const a = layoutIdx.assignmentById.get(c.to[j].assignmentId);
      if (a) touchedDesignIds.add(a.designId);
    }
  }
  const checkedDesigns = [...touchedDesignIds].map((id) => captureCheckedDesign(lib, id, designs(id)));
  const pruned = pruneCrossCables(designs, layout, lib).crossCables ?? [];
  const items: IndexedCrossCable[] = [];
  const byRack = new Map<string, IndexedCrossCable[]>();
  for (let i = 0; i < pruned.length; i++) {
    const c = pruned[i];
    const ia = c.from[0]?.assignmentId;
    const ib = c.to[0]?.assignmentId;
    if (!ia || !ib || ia === ib) continue;
    const fromSide = crossCableEndOrientation(lib, designs, layout, c, layoutIdx.assignmentById).fromSide;
    const item: IndexedCrossCable = { cable: c, order: i, fromSide };
    items.push(item);
    let la = byRack.get(ia);
    if (!la) {
      la = [];
      byRack.set(ia, la);
    }
    la.push(item);
    let lb = byRack.get(ib);
    if (!lb) {
      lb = [];
      byRack.set(ib, lb);
    }
    lb.push(item);
  }
  const next: CrossIndex = {
    gen: nextCrossIndexGen++,
    layoutGen: layoutIdx.gen,
    crossCablesRef: rawCross,
    crossCablesSnap: rawCross.map((c) => ({
      ref: c,
      id: c.id,
      mediaId: c.mediaId,
      fromRef: c.from,
      fromAssignIds: c.from.map((e) => e.assignmentId),
      fromSnap: snapEndpoints(c.from),
      toRef: c.to,
      toAssignIds: c.to.map((e) => e.assignmentId),
      toSnap: snapEndpoints(c.to),
    })),
    checkedDesigns,
    items,
    byRack,
  };
  perLib.set(layout, next);
  return next;
}

class LayoutTraceContext {
  readonly lib: Library;
  readonly designs: DesignLookup;
  readonly layout: DcLayout;
  readonly layoutIdx: LayoutIndex;
  private readonly designById = new Map<string, RackDesign | null>();
  private readonly infoByDesignId = new Map<string, DesignTraceInfo | null>();
  private crossIdx?: CrossIndex;

  constructor(lib: Library, designs: DesignLookup, layout: DcLayout) {
    this.lib = lib;
    this.designs = designs;
    this.layout = layout;
    this.layoutIdx = getLayoutIndex(layout);
  }

  designOfId(designId: string): RackDesign | undefined {
    const cached = this.designById.get(designId);
    if (cached !== undefined) return cached ?? undefined;
    const d = this.designs(designId);
    this.designById.set(designId, d ?? null);
    return d;
  }

  designInfo(designId: string): DesignTraceInfo | undefined {
    const cached = this.infoByDesignId.get(designId);
    if (cached !== undefined) return cached ?? undefined;
    const d = this.designOfId(designId);
    const info = d ? getDesignTraceInfo(this.lib, d) : undefined;
    this.infoByDesignId.set(designId, info ?? null);
    return info;
  }

  designInfoForRack(assignmentId: string): DesignTraceInfo | undefined {
    const a = this.layoutIdx.assignmentById.get(assignmentId);
    return a ? this.designInfo(a.designId) : undefined;
  }

  getCross(): CrossIndex {
    if (!this.crossIdx) {
      this.crossIdx = getCrossIndex(this.lib, this.designs, this.layout, this.layoutIdx);
    }
    return this.crossIdx;
  }

  snapshotConsultedDesigns(): CheckedDesignSnap[] {
    const snaps: CheckedDesignSnap[] = [];
    for (const [designId, d] of this.designById) {
      snaps.push(captureCheckedDesign(this.lib, designId, d ?? undefined));
    }
    return snaps;
  }
}

// ------------------------------------------------------------------------------------------------ domain helpers

/**
 * Number of physical cable connectors on a placed device's port (0 when the placement/device/port does not exist,
 * 1 for single-connector / empty-cage ports, 2+ for multi-receptacle optics like 2xDR4+ or multi-connector slots).
 */
export function portConnectorCount(lib: Library, design: RackDesign, placementId: string, portRef: string): number {
  return getDesignTraceInfo(lib, design).portLegsCount(placementId, portRef);
}

/** Normalizes and filters picked side ports against the rack design's current placements and per-port connector legs. */
export function normalizeTracePicks(
  lib: Library,
  design: RackDesign | undefined,
  ports: readonly TracePortPick[] | undefined,
): TracePortPick[] {
  if (!design || !ports?.length) return [];
  const dInfo = getDesignTraceInfo(lib, design);
  const out: TracePortPick[] = [];
  const seen = new Set<string>();
  const push = (pick: TracePortPick) => {
    const k = `${pick.placementId}#${pick.portRef}#${pick.connector ?? ''}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push(pick);
  };
  for (const p of ports) {
    if (!dInfo.mountedById.has(p.placementId)) continue;
    const n = dInfo.portLegsCount(p.placementId, p.portRef);
    if (n <= 0) continue;
    if (n === 1) {
      if (p.connector === undefined || p.connector === 1) push({ placementId: p.placementId, portRef: p.portRef });
    } else if (p.connector === undefined) {
      for (let c = 1; c <= n; c++) push({ placementId: p.placementId, portRef: p.portRef, connector: c });
    } else if (p.connector >= 1 && p.connector <= n) {
      push({ placementId: p.placementId, portRef: p.portRef, connector: p.connector });
    }
  }
  return out;
}

function sidePortsWithCtx(ctx: LayoutTraceContext, side: TraceSide): string[] {
  const a = ctx.layoutIdx.assignmentById.get(side.assignmentId);
  if (!a) return [];
  const dInfo = ctx.designInfo(a.designId);
  if (!dInfo) return [];
  if (!side.ports?.length) {
    return dInfo.getDefaultSidePortSuffixes().map((s) => `${a.id}#${s}`);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  const pushKey = (k: string) => {
    if (seen.has(k)) return;
    seen.add(k);
    out.push(k);
  };
  for (const x of side.ports) {
    if (!dInfo.mountedById.has(x.placementId)) continue;
    const n = dInfo.portLegsCount(x.placementId, x.portRef);
    if (n <= 0) continue;
    const base = { assignmentId: a.id, placementId: x.placementId, portRef: x.portRef };
    if (n === 1) {
      if (x.connector === undefined || x.connector === 1) pushKey(tracePortKey(base));
    } else if (x.connector !== undefined) {
      if (x.connector >= 1 && x.connector <= n) pushKey(tracePortKey(base, x.connector));
    } else {
      for (let i = 1; i <= n; i++) pushKey(tracePortKey(base, i));
    }
  }
  return out;
}

/**
 * Ports of a trace side: the picked ports; none picked = every data / mgmt / console port of every device in the
 * rack (power inlets and outlets count only when picked).
 */
export function sidePorts(lib: Library, designs: DesignLookup, layout: DcLayout, side: TraceSide): string[] {
  return sidePortsWithCtx(new LayoutTraceContext(lib, designs, layout), side);
}

type Adj = Map<string, { to: string; link: TraceLink }[]>;

export interface RackPortDevice {
  placement: Placement;
  faces: { face: 'front' | 'rear'; groups: PortGroup[] }[];
}

/**
 * Every cable port of a rack's devices, laid out like its cabling view: rack devices top to bottom, then side
 * devices; each face's groups in drawing order. Devices without cable ports (fillers) are left out.
 */
export function rackPortLayout(lib: Library, design: RackDesign): RackPortDevice[] {
  const dInfo = getDesignTraceInfo(lib, design);
  const rack = lib.racks.get(design.templateId);
  const top = (p: Placement) => {
    if (p.mount.kind !== 'rack') return -Infinity;
    const d = placedDevice(lib, design, p);
    return p.mount.position + (d && rack ? Math.max(1, unitsIn(d.height, rack.unitSystem)) : 1) - 1;
  };
  const out: RackPortDevice[] = [];
  for (const p of [...dInfo.expanded].sort((a, b) => top(b) - top(a))) {
    if (!dInfo.mountedById.has(p.id)) continue;
    const device = placedDevice(lib, design, p);
    if (!device) continue;
    const faces = (['front', 'rear'] as const)
      .map((face) => ({ face, groups: drawOrder(cableGroupsOnFace(device, face)) }))
      .filter((f) => f.groups.length);
    if (faces.length) out.push({ placement: p, faces });
  }
  return out;
}

function buildSubgraph(
  ctx: LayoutTraceContext,
  soloSides: readonly ReadonlySet<string>[] = [],
  rackScope?: ReadonlySet<string>,
): { adj: Adj; links: TraceLink[] } {
  const adj: Adj = new Map();
  const links: TraceLink[] = [];
  const seen = new Set<string>();
  const add = (link: TraceLink) => {
    if (link.a === link.b) return;
    const k = canonLinkKey(link.a, link.b, link.kind);
    if (seen.has(k)) return;
    seen.add(k);
    links.push(link);
    let la = adj.get(link.a);
    if (!la) {
      la = [];
      adj.set(link.a, la);
    }
    la.push({ to: link.b, link });
    let lb = adj.get(link.b);
    if (!lb) {
      lb = [];
      adj.set(link.b, lb);
    }
    lb.push({ to: link.a, link });
  };

  const racks: RackAssignment[] =
    rackScope === undefined
      ? ctx.layout.assignments
      : [...rackScope]
          .filter((id) => ctx.layoutIdx.assignmentOrder.has(id))
          .sort((x, y) => ctx.layoutIdx.assignmentOrder.get(x)! - ctx.layoutIdx.assignmentOrder.get(y)!)
          .map((id) => ctx.layoutIdx.assignmentById.get(id)!);

  for (let rIdx = 0; rIdx < racks.length; rIdx++) {
    const a = racks[rIdx];
    const dInfo = ctx.designInfo(a.designId);
    if (!dInfo) continue;
    const inRack = dInfo.getInRackLinks();
    for (let i = 0; i < inRack.length; i++) {
      const t = inRack[i];
      add({
        kind: 'cable',
        mediaId: t.mediaId,
        cable: `${a.id}/${t.runId}`,
        a: `${a.id}#${t.aSuffix}`,
        b: `${a.id}#${t.bSuffix}`,
      });
    }
  }

  if (ctx.layout.crossCables?.length) {
    const cross = ctx.getCross();
    let crossList: readonly IndexedCrossCable[];
    if (rackScope === undefined) {
      crossList = cross.items;
    } else {
      const byOrder = new Map<number, IndexedCrossCable>();
      for (const aid of rackScope) {
        const incident = cross.byRack.get(aid);
        if (!incident) continue;
        for (let i = 0; i < incident.length; i++) {
          byOrder.set(incident[i].order, incident[i]);
        }
      }
      crossList = [...byOrder.entries()].sort((u, v) => u[0] - v[0]).map((u) => u[1]);
    }
    for (let cIdx = 0; cIdx < crossList.length; cIdx++) {
      const { cable: c, fromSide } = crossList[cIdx];
      const ia = c.from[0]?.assignmentId;
      const ib = c.to[0]?.assignmentId;
      if (!ia || !ib || ia === ib) continue;
      const infoA = ctx.designInfoForRack(ia);
      const infoB = ctx.designInfoForRack(ib);
      if (!infoA || !infoB) continue;
      const m = ctx.lib.cableMedia.get(c.mediaId);
      const pairs = cableConnectorPairs(m, c.from.length, c.to.length, fromSide);
      const cableId = `x/${c.id}`;
      for (let k = 0; k < pairs.length; k++) {
        const [i, j] = pairs[k];
        const x = c.from[i];
        const y = c.to[j];
        if (!x?.portRef || !y?.portRef) continue;
        if (!infoA.endpointExists(x) || !infoB.endpointExists(y)) continue;
        add({
          kind: 'cross',
          mediaId: c.mediaId,
          cable: cableId,
          a: `${ia}#${infoA.endSuffix(x)}`,
          b: `${ib}#${infoB.endSuffix(y)}`,
        });
      }
    }
  }

  const cabled = new Set(adj.keys());
  const hasSolo = soloSides.length > 0;
  for (let rIdx = 0; rIdx < racks.length; rIdx++) {
    const a = racks[rIdx];
    const dInfo = ctx.designInfo(a.designId);
    if (!dInfo) continue;
    // Pass-through groups (from the device model): port i continues as port i of its other face when cabled on both
    // faces (or when one face was explicitly picked alone and its twin face has a physical cable).
    const pairs = dInfo.getPassThroughPairs();
    for (let i = 0; i < pairs.length; i++) {
      const pa = `${a.id}#${pairs[i].frontSuffix}`;
      const pb = `${a.id}#${pairs[i].rearSuffix}`;
      const ca = cabled.has(pa);
      const cb = cabled.has(pb);
      if (!ca && !cb) continue;
      const bothCabled = ca && cb;
      const soloBridged =
        !bothCabled &&
        hasSolo &&
        ((cb && soloSides.some((s) => s.has(pa) && !s.has(pb))) ||
          (ca && soloSides.some((s) => s.has(pb) && !s.has(pa))));
      if (bothCabled || soloBridged) {
        add({ kind: 'pass', a: pa, b: pb });
      }
    }
  }
  return { adj, links };
}

/** Port graph of the whole layout: in-rack cables, cross-rack cables and active pass-through twins. */
export function traceGraph(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
  soloSides: readonly ReadonlySet<string>[] = [],
): Adj {
  return buildSubgraph(new LayoutTraceContext(lib, designs, layout), soloSides).adj;
}

/**
 * Node of the walk a port belongs to: its device for data ports (traffic crosses a switch / server from any data port
 * to any other), else the port itself (pass-through ports continue only to their twin; mgmt / console / power ports
 * are endpoints).
 */
type NodeOf = (portKey: string) => string;

function pinnedDevicesForCtx(ctx: LayoutTraceContext, sides: readonly (TraceSide | undefined)[]): Set<string> {
  const pinned = new Set<string>();
  for (const side of sides) {
    if (!side?.ports?.length) continue;
    const a = ctx.layoutIdx.assignmentById.get(side.assignmentId);
    const design = a && ctx.designOfId(a.designId);
    const dInfo = a && ctx.designInfo(a.designId);
    if (!a || !design || !dInfo) continue;
    const pickedKeys = new Set(sidePortsWithCtx(ctx, side));
    const touchedPlacements = new Set(side.ports.map((p) => p.placementId));
    for (const pid of touchedPlacements) {
      const pl = dInfo.byPlacementId.get(pid);
      const d = pl && placedDevice(ctx.lib, design, pl);
      if (!pl || !d) continue;
      let hasUnpickedDataLeg = false;
      for (const face of ['front', 'rear'] as const) {
        for (const g of cableGroupsOnFace(d, face)) {
          if (g.role !== 'data' || g.passThrough || g.passThroughOf) continue;
          for (let i = 1; i <= g.count; i++) {
            const portRef = formatPortRef({ groupId: g.id, index: i });
            const n = dInfo.portLegsCount(pid, portRef);
            const base = { assignmentId: a.id, placementId: pid, portRef };
            if (n > 1) {
              for (let k = 1; k <= n; k++) {
                if (!pickedKeys.has(tracePortKey(base, k))) {
                  hasUnpickedDataLeg = true;
                  break;
                }
              }
            } else if (!pickedKeys.has(tracePortKey(base))) {
              hasUnpickedDataLeg = true;
            }
            if (hasUnpickedDataLeg) break;
          }
          if (hasUnpickedDataLeg) break;
        }
        if (hasUnpickedDataLeg) break;
      }
      if (hasUnpickedDataLeg) pinned.add(`${a.id}#${pid}`);
    }
  }
  return pinned;
}

function nodeFnCtx(ctx: LayoutTraceContext, pinnedDevices: ReadonlySet<string> = EMPTY_STRING_SET): NodeOf {
  // assignment#placement -> port group id -> whether traffic crosses the device through it: DATA ports only, unless
  // the user explicitly picked a subset of ports/legs on that device (in which case only the picked legs act as endpoints).
  // Mgmt, console and power ports are reached but never transited; pass-through groups only continue to their own twin port.
  return (k) => {
    const h1 = k.indexOf('#');
    if (h1 < 0) return k;
    const h2 = k.indexOf('#', h1 + 1);
    if (h2 < 0) return k;
    const dev = k.slice(0, h2);
    if (pinnedDevices.has(dev)) return k;
    const aid = k.slice(0, h1);
    const pid = k.slice(h1 + 1, h2);
    const dInfo = ctx.designInfoForRack(aid);
    const pl = dInfo?.byPlacementId.get(pid);
    const d = pl ? ctx.lib.devices.get(pl.deviceId) : undefined;
    if (!d) return k;
    return getDeviceRoleInfo(d).transitGroupIds.has(groupOfRef(k.slice(h2 + 1))) ? dev : k;
  };
}

/**
 * Breadth-first walk from `start`: a port reached joins the set; reaching a device (any port of it) reaches all its
 * cabled ports, so the walk goes through switches and servers. A port already in the set is not walked again. Returns
 * the ports reached and every link walked.
 */
function expand(adj: Adj, start: string[], nodeOf: NodeOf): { ports: Set<string>; links: TraceLink[] } {
  const members = new Map<string, string[]>();
  for (const k of adj.keys()) {
    const n = nodeOf(k);
    let list = members.get(n);
    if (!list) {
      list = [];
      members.set(n, list);
    }
    list.push(k);
  }
  const ports = new Set<string>();
  const nodes = new Set<string>();
  const links = new Set<TraceLink>();
  const queue: string[] = [];
  const reach = (k: string) => {
    if (ports.has(k)) return;
    ports.add(k);
    queue.push(k);
    const n = nodeOf(k);
    if (nodes.has(n)) return;
    nodes.add(n);
    const ms = members.get(n);
    if (ms) for (let i = 0; i < ms.length; i++) reach(ms[i]);
  };
  for (let i = 0; i < start.length; i++) reach(start[i]);
  for (let qi = 0; qi < queue.length; qi++) {
    const u = queue[qi];
    const edges = adj.get(u);
    if (!edges) continue;
    for (let i = 0; i < edges.length; i++) {
      links.add(edges[i].link);
      reach(edges[i].to);
    }
  }
  return { ports, links: [...links] };
}

/**
 * Distance from the nodes of `start` to every node reached, counted in DEVICES crossed (node-weighted, 0-1 breadth
 * first): pass-through ports and the nodes of the two sides themselves weigh 0, so SW -> FH -> trunk -> FH -> SW is
 * one hop, as on the drawing.
 */
function hops(adj: Adj, start: string[], nodeOf: NodeOf, free: ReadonlySet<string>): Map<string, number> {
  const members = new Map<string, string[]>();
  for (const k of adj.keys()) {
    const n = nodeOf(k);
    let list = members.get(n);
    if (!list) {
      list = [];
      members.set(n, list);
    }
    list.push(k);
  }
  const dist = new Map<string, number>();
  const deque = new Deque<string>(start.length + 16);
  for (const n of new Set(start.map(nodeOf))) {
    dist.set(n, free.has(n) ? 0 : 1);
    deque.push(n);
  }
  while (deque.length) {
    const n = deque.shift()!;
    const dn = dist.get(n)!;
    const ms = members.get(n);
    if (!ms) continue;
    for (let i = 0; i < ms.length; i++) {
      const edges = adj.get(ms[i]);
      if (!edges) continue;
      for (let j = 0; j < edges.length; j++) {
        const m = nodeOf(edges[j].to);
        const w = free.has(m) ? 0 : 1;
        if (dn + w >= (dist.get(m) ?? Infinity)) continue;
        dist.set(m, dn + w);
        if (w === 0) deque.unshift(m);
        else deque.push(m);
      }
    }
  }
  return dist;
}

function reachableRacksFrom(ctx: LayoutTraceContext, startRackId: string): Set<string> {
  const visited = new Set<string>();
  if (!ctx.layoutIdx.assignmentById.has(startRackId)) return visited;
  visited.add(startRackId);
  if (!ctx.layout.crossCables?.length) return visited;
  const byRack = ctx.getCross().byRack;
  const queue = [startRackId];
  for (let qi = 0; qi < queue.length; qi++) {
    const cur = queue[qi];
    const incident = byRack.get(cur);
    if (!incident) continue;
    for (let i = 0; i < incident.length; i++) {
      const c = incident[i].cable;
      const ia = c.from[0]?.assignmentId;
      const ib = c.to[0]?.assignmentId;
      if (ia && !visited.has(ia) && ctx.layoutIdx.assignmentById.has(ia)) {
        visited.add(ia);
        queue.push(ia);
      }
      if (ib && !visited.has(ib) && ctx.layoutIdx.assignmentById.has(ib)) {
        visited.add(ib);
        queue.push(ib);
      }
    }
  }
  return visited;
}

function traceTopologyWithCtx(
  ctx: LayoutTraceContext,
  a: TraceSide,
  b?: TraceSide,
): { start: string[]; links: TraceLink[] } {
  const start = sidePortsWithCtx(ctx, a);
  if (!start.length) return { start, links: [] };
  const end = b ? sidePortsWithCtx(ctx, b) : undefined;
  if (b && (!end || !end.length)) return { start, links: [] };

  const reachable = reachableRacksFrom(ctx, a.assignmentId);
  if (b && !reachable.has(b.assignmentId)) return { start, links: [] };

  const soloSides: ReadonlySet<string>[] = [];
  if (a.ports?.length) soloSides.push(new Set(start));
  if (b?.ports?.length && end) soloSides.push(new Set(end));
  const { adj, links: subgraphLinks } = buildSubgraph(ctx, soloSides, reachable);
  const pinned = pinnedDevicesForCtx(ctx, [a, b]);
  const nodeOf = nodeFnCtx(ctx, pinned);
  if (!b || !end) return { start, links: expand(adj, start, nodeOf).links };

  const free = new Set<string>();
  for (let i = 0; i < subgraphLinks.length; i++) {
    const l = subgraphLinks[i];
    if (l.kind === 'pass') {
      free.add(l.a);
      free.add(l.b);
    }
  }
  for (let i = 0; i < start.length; i++) free.add(nodeOf(start[i]));
  for (let i = 0; i < end.length; i++) free.add(nodeOf(end[i]));

  const dA = hops(adj, start, nodeOf, free);
  const dB = hops(adj, end, nodeOf, free);
  let goal = Infinity;
  for (const n of new Set(end.map(nodeOf))) {
    const d = dA.get(n) ?? Infinity;
    if (d < goal) goal = d;
  }
  // A link u-v is on a shortest path when the devices crossed from A up to u plus from v on to B add up to the goal.
  if (!Number.isFinite(goal)) return { start, links: [] };
  // Inside each side, everything cabled within it is shown too (a rack side's servers behind its fiber housing):
  // the path reaches the side's nearest port, the side's own links show how it fans out to the rest.
  const sideA = new Set(start);
  const sideB = new Set(end);
  const seen = new Set<TraceLink>();
  for (let i = 0; i < subgraphLinks.length; i++) {
    const l = subgraphLinks[i];
    const u = nodeOf(l.a);
    const v = nodeOf(l.b);
    const on = (x: string, y: string) => (dA.get(x) ?? Infinity) + (dB.get(y) ?? Infinity) === goal;
    const within = (s: Set<string>) => s.has(l.a) && s.has(l.b);
    if (on(u, v) || on(v, u) || within(sideA) || within(sideB)) seen.add(l);
  }
  return { start, links: [...seen] };
}

/**
 * Traces from side A outward, breadth first, over cables, cross-rack cables, pass-through panels and through devices
 * (a switch reached on one port continues on all its others). Without B: everything connected to A. With B: the
 * SHORTEST paths from A to B, counted in devices crossed (fiber housings / pass-through ports cost nothing): a link is
 * kept when the devices from A up to one end plus from the other end on to B equal the A-to-B distance.
 */
export function traceTopology(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
  a: TraceSide,
  b?: TraceSide,
): { start: string[]; links: TraceLink[] } {
  return traceTopologyWithCtx(new LayoutTraceContext(lib, designs, layout), a, b);
}

function traceSideLabelWithCtx(ctx: LayoutTraceContext, side: TraceSide): string {
  const a = ctx.layoutIdx.assignmentById.get(side.assignmentId);
  const row = a ? ctx.layoutIdx.rowById.get(a.rowId) : undefined;
  const d = a && ctx.designOfId(a.designId);
  const dInfo = a && ctx.designInfo(a.designId);
  const validPorts = normalizeTracePicks(ctx.lib, d, side.ports);
  const devs = [...new Set(validPorts.map((x) => x.placementId))].map(
    (id) => (d ? (dInfo?.byPlacementId.get(id)?.label ?? placementInstanceLabel(d, id)) : undefined) ?? id,
  );
  const n = validPorts.length;
  return [
    a ? displayRackLabel(a, row) : '?',
    devs.length ? `${devs.slice(0, 2).join(', ')}${devs.length > 2 ? '…' : ''}` : '',
    n ? `${n}p` : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

/** Human-readable label for one side of a trace (`Rack` or `Rack · SW1 · 2p`), using current rack and placement labels. */
export function traceSideLabel(lib: Library, designs: DesignLookup, layout: DcLayout, side: TraceSide): string {
  return traceSideLabelWithCtx(new LayoutTraceContext(lib, designs, layout), side);
}

export function defaultTraceName(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
  a: TraceSide,
  b?: TraceSide,
): string {
  const ctx = new LayoutTraceContext(lib, designs, layout);
  return `${traceSideLabelWithCtx(ctx, a)} → ${b ? traceSideLabelWithCtx(ctx, b) : 'all'}`;
}

export function traceDisplayName(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
  trace: Pick<TopoTrace, 'name' | 'customName' | 'a' | 'b'>,
): string {
  if (trace.customName) return trace.name;
  const ctx = new LayoutTraceContext(lib, designs, layout);
  if (!ctx.layoutIdx.assignmentById.has(trace.a.assignmentId)) return trace.name;
  if (trace.b && !ctx.layoutIdx.assignmentById.has(trace.b.assignmentId)) return trace.name;
  return `${traceSideLabelWithCtx(ctx, trace.a)} → ${trace.b ? traceSideLabelWithCtx(ctx, trace.b) : 'all'}`;
}

function samePicks(a: readonly TracePortPick[] | undefined, b: readonly TracePortPick[] | undefined): boolean {
  const la = a?.length ?? 0;
  const lb = b?.length ?? 0;
  if (la !== lb) return false;
  for (let i = 0; i < la; i++) {
    const pa = a![i];
    const pb = b![i];
    if (pa.placementId !== pb.placementId || pa.portRef !== pb.portRef || pa.connector !== pb.connector) return false;
  }
  return true;
}

function sameSide(a: TraceSide | undefined, b: TraceSide | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.assignmentId === b.assignmentId && samePicks(a.ports, b.ports);
}

function sameStrings(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function sameLinks(a: readonly TraceLink[], b: readonly TraceLink[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x.a !== y.a || x.b !== y.b || x.kind !== y.kind || x.mediaId !== y.mediaId || x.cable !== y.cable) return false;
  }
  return true;
}

function resolveLiveSideWithCtx(ctx: LayoutTraceContext, side: TraceSide): TraceSide | undefined {
  const a = ctx.layoutIdx.assignmentById.get(side.assignmentId);
  const d = a && ctx.designOfId(a.designId);
  if (!a || !d) return undefined;
  if (!side.ports?.length) return { assignmentId: a.id };
  const validPorts = normalizeTracePicks(ctx.lib, d, side.ports);
  if (!validPorts.length) return undefined;
  return { assignmentId: a.id, ports: validPorts };
}

interface ReconcileCacheEntry {
  layoutGen: number;
  crossGen: number;
  traceName: string;
  traceCustomName: boolean | undefined;
  startRef: string[];
  startLen: number;
  linksRef: TraceLink[];
  linksLen: number;
  rackALabel: string;
  rackBLabel: string;
  checkedDesigns: readonly CheckedDesignSnap[];
  result: TopoTrace | undefined;
}

const reconcileTraceCache = new WeakMap<Library, WeakMap<DcLayout, WeakMap<TopoTrace, ReconcileCacheEntry>>>();

function sideRackLabel(layoutIdx: LayoutIndex, assignmentId: string | undefined): string {
  if (!assignmentId) return '';
  const a = layoutIdx.assignmentById.get(assignmentId);
  if (!a) return '';
  return displayRackLabel(a, layoutIdx.rowById.get(a.rowId));
}

function reconcileTraceWithCtx(ctx: LayoutTraceContext, trace: TopoTrace): TopoTrace | undefined {
  if (trace.layoutId !== ctx.layout.id) return undefined;
  let perLib = reconcileTraceCache.get(ctx.lib);
  if (!perLib) {
    perLib = new WeakMap();
    reconcileTraceCache.set(ctx.lib, perLib);
  }
  let perLayout = perLib.get(ctx.layout);
  if (!perLayout) {
    perLayout = new WeakMap();
    perLib.set(ctx.layout, perLayout);
  }
  const crossGen = ctx.getCross().gen;
  const rackALabel = sideRackLabel(ctx.layoutIdx, trace.a.assignmentId);
  const rackBLabel = sideRackLabel(ctx.layoutIdx, trace.b?.assignmentId);
  const cur = perLayout.get(trace);
  if (
    cur &&
    cur.layoutGen === ctx.layoutIdx.gen &&
    cur.crossGen === crossGen &&
    cur.traceName === trace.name &&
    cur.traceCustomName === trace.customName &&
    cur.startRef === trace.start &&
    cur.startLen === trace.start.length &&
    cur.linksRef === trace.links &&
    cur.linksLen === trace.links.length &&
    cur.rackALabel === rackALabel &&
    cur.rackBLabel === rackBLabel &&
    checkedDesignsMatch(ctx.lib, ctx.designs, cur.checkedDesigns)
  ) {
    return cur.result;
  }

  const compute = (): TopoTrace | undefined => {
    const nextA = resolveLiveSideWithCtx(ctx, trace.a);
    if (!nextA) return undefined;
    let nextB: TraceSide | undefined;
    if (trace.b) {
      nextB = resolveLiveSideWithCtx(ctx, trace.b);
      if (!nextB) return undefined;
    }
    const live = traceTopologyWithCtx(ctx, nextA, nextB);
    if (!live.links.length) return undefined;
    const nextName = trace.customName
      ? trace.name
      : `${traceSideLabelWithCtx(ctx, nextA)} → ${nextB ? traceSideLabelWithCtx(ctx, nextB) : 'all'}`;
    if (
      nextName === trace.name &&
      sameSide(nextA, trace.a) &&
      sameSide(nextB, trace.b) &&
      sameStrings(live.start, trace.start) &&
      sameLinks(live.links, trace.links)
    ) {
      return trace;
    }
    return {
      ...trace,
      name: nextName,
      a: nextA,
      ...(nextB ? { b: nextB } : { b: undefined }),
      start: live.start,
      links: live.links,
    };
  };

  const result = compute();
  const entry: ReconcileCacheEntry = {
    layoutGen: ctx.layoutIdx.gen,
    crossGen,
    traceName: trace.name,
    traceCustomName: trace.customName,
    startRef: trace.start,
    startLen: trace.start.length,
    linksRef: trace.links,
    linksLen: trace.links.length,
    rackALabel,
    rackBLabel,
    checkedDesigns: ctx.snapshotConsultedDesigns(),
    result,
  };
  perLayout.set(trace, entry);
  if (result && result !== trace) {
    perLayout.set(result, {
      ...entry,
      traceName: result.name,
      traceCustomName: result.customName,
      startRef: result.start,
      startLen: result.start.length,
      linksRef: result.links,
      linksLen: result.links.length,
    });
  }
  return result;
}

/**
 * Reconciles a saved session trace against live layout cabling, rack designs, and labels:
 * - Recomputes `start` and `links` so deleted/rewired cables and removed peer racks update immediately.
 * - Refreshes `name` from current rack and device labels unless `customName` was set via `rename`.
 * - Returns `undefined` when side A/B was deleted, all picked ports vanished, or 0 live links remain.
 */
export function reconcileTrace(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
  trace: TopoTrace,
): TopoTrace | undefined {
  if (trace.layoutId !== layout.id) return undefined;
  return reconcileTraceWithCtx(new LayoutTraceContext(lib, designs, layout), trace);
}

export function reconcileLayoutTraces(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
  traces: readonly TopoTrace[],
): TopoTrace[] {
  let hasForLayout = false;
  for (let i = 0; i < traces.length; i++) {
    if (traces[i].layoutId === layout.id) {
      hasForLayout = true;
      break;
    }
  }
  if (!hasForLayout) return [];
  const ctx = new LayoutTraceContext(lib, designs, layout);
  const out: TopoTrace[] = [];
  for (let i = 0; i < traces.length; i++) {
    const t = traces[i];
    if (t.layoutId !== layout.id) continue;
    const next = reconcileTraceWithCtx(ctx, t);
    if (next) out.push(next);
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ drawing layout

export interface TraceNode {
  /** `assignmentId#placementId`, or `rack:assignmentId@column` for a collapsed rack. */
  key: string;
  assignmentId: string;
  placementId: string;
  rack: string;
  label: string;
  /** Second line: the device type, or a collapsed rack's device summary. */
  sub: string;
  device?: DeviceDefinition;
  /** Collapsed rack block: the devices it stands for. */
  devices?: number;
  /** Hops (device to device) from side A. */
  column: number;
  side?: 'a' | 'b';
  ports: number;
  x: number; y: number; w: number; h: number;
}

/**
 * One line of the drawing: the cables of ONE cable type between two boxes. `count` = ports joined (the larger of the
 * two ends' distinct port counts; a shuffle's all-to-all pairs count once), `cables` = physical cables.
 * `index` / `of`: this line among the lines of the same box pair (parallel lines are offset).
 * `lane` (bracketed same-column or horizontally overlapping edges): bracket lane left of the column, 0 = innermost; lanes never overlap.
 */
export interface TraceEdge {
  a: string; b: string; mediaId: string; media: string; color: string; count: number; cables: number; kinds: TraceLinkKind[];
  index: number; of: number; lane?: number;
}

export interface TraceRackBox {
  /** Collapse key of the block: `assignmentId@column`, or `design:designId@column` for merged racks of one design. */
  key: string;
  /** Racks in this block (more than 1 = a design group holding every rack of one design in the column). */
  racks: number;
  /** 0 = top level (a design group, or a rack alone in its design), 1 = a rack inside an open design group. */
  level: 0 | 1;
  assignmentId: string;
  label: string;
  collapsed: boolean;
  devices: number;
  x: number; y: number; w: number; h: number;
}

export interface TraceDrawing {
  nodes: TraceNode[];
  edges: TraceEdge[];
  racks: TraceRackBox[];
  width: number;
  height: number;
  totalDevices: number;
  totalCables: number;
  totalPorts: number;
  mediaIds: readonly string[];
}

export interface TraceLegendItem {
  mediaId: string;
  fullLabel: string;
  label: string;
  x: number;
  y: number;
  width: number;
}

export interface TraceHeaderLayout {
  summaryText: string;
  titleHeight: number;
  svgWidth: number;
  svgHeight: number;
  legend: TraceLegendItem[];
}

export interface TraceLineBadge {
  x: number;
  y: number;
  rectX: number;
  rectY: number;
  width: number;
  height: number;
  text: string;
}

export interface TraceRoutedLine {
  e: TraceEdge;
  pts: { x: number; y: number }[];
  badge: TraceLineBadge;
}

export const TRACE_GEOM = { nodeW: 200, nodeH: 44, colGap: 140, rowGap: 14, rackPad: 10, rackHead: 22, margin: 24, lane: 10, groupPad: 8 } as const;

/** Minimum X/Y coordinate (SVG units) for moved blocks and their left-side bracket cable lines / count badges. */
export const TRACE_BOX_MIN_XY = 4;

/** Gap between parallel lines of one box pair (one per cable type). */
const TRACE_PARALLEL_LINE_GAP = 9;
const TRACE_BRACKET_GAP = 24;
const TRACE_BADGE_HEIGHT = 14;
const TRACE_BADGE_STROKE_W = 1.5;
const TRACE_BADGE_PAD_X = 2.5;
const TRACE_BADGE_PAD_Y = 3.5;
const TRACE_LINE_CASING_STROKE_W = 5;

const LEGEND_SWATCH_TEXT_X = 28;
const LEGEND_GAP = 20;
const LEGEND_ROW_H = 18;
const LEGEND_WRAP_MIN_W = 800;

function traceCharEmWidth(ch: string): number {
  const code = ch.codePointAt(0) ?? 0;
  if (code >= 0x2e80 || (code >= 0x1100 && code <= 0x11ff)) return 1.05;
  if (ch === 'W' || ch === 'M' || ch === '@' || ch === '%' || ch === '→' || ch === '↔' || ch === '…') return 0.95;
  if (
    ch === 'w' ||
    ch === 'm' ||
    ch === 'O' ||
    ch === 'Q' ||
    ch === 'G' ||
    ch === 'D' ||
    ch === 'H' ||
    ch === 'N' ||
    ch === 'U'
  ) {
    return 0.8;
  }
  if (code >= 65 && code <= 90) return 0.72;
  if (code >= 48 && code <= 57) return 0.64;
  if (" .,:;'|!ilI/()-·[]".includes(ch)) return 0.36;
  return 0.58;
}

/** Conservative pixel width upper bound for SVG sans-serif `<text>` so `viewBox` never clips titles or legends. */
export function estimateTraceTextWidth(text: string, fontSize: number, bold = false): number {
  let em = 0;
  for (const ch of text) em += traceCharEmWidth(ch);
  return Math.ceil(em * fontSize * (bold ? 1.08 : 1.04) + 6);
}

function traceMediaLabel(lib: Library, mediaId: string): string {
  return lib.cableMedia.get(mediaId)?.name ?? (mediaId ? mediaId.replace(/^via:/, 'via ') : 'unknown cable');
}

/**
 * Lays out the trace summary heading and cable-type legend above `y = 0` and widens/grows the SVG bounds so neither
 * long headings nor multi-cable legends clip horizontally or vertically (on screen or in `Export SVG`).
 */
export function layoutTraceHeader(lib: Library, d: TraceDrawing, heading: string): TraceHeaderLayout {
  const G = TRACE_GEOM;
  const summaryText = `${heading} · ${d.totalDevices} devices · ${d.totalCables} cables · ${d.totalPorts} ports`;
  const headerMinWidth = G.margin * 2 + estimateTraceTextWidth(summaryText, 14, true);
  const wrapWidth = Math.max(d.width, headerMinWidth, LEGEND_WRAP_MIN_W);

  const placed: { mediaId: string; fullLabel: string; label: string; width: number; x: number; row: number }[] = [];
  let curX = G.margin;
  let curRow = 0;
  let maxLegendRight = 0;
  for (let i = 0; i < d.mediaIds.length; i++) {
    const mediaId = d.mediaIds[i];
    const fullLabel = traceMediaLabel(lib, mediaId);
    const label = fullLabel.length > 34 ? `${fullLabel.slice(0, 33)}…` : fullLabel;
    const width = LEGEND_SWATCH_TEXT_X + estimateTraceTextWidth(label, 11, false);
    if (curX > G.margin && curX + width + G.margin > wrapWidth) {
      curRow += 1;
      curX = G.margin;
    }
    const x = curX;
    placed.push({ mediaId, fullLabel, label, width, x, row: curRow });
    if (x + width > maxLegendRight) maxLegendRight = x + width;
    curX = x + width + LEGEND_GAP;
  }

  const rowCount = placed.length > 0 ? curRow + 1 : 0;
  const titleHeight = 50 + Math.max(0, rowCount - 1) * LEGEND_ROW_H;
  const legend: TraceLegendItem[] = placed.map((it) => ({
    mediaId: it.mediaId,
    fullLabel: it.fullLabel,
    label: it.label,
    x: it.x,
    y: -titleHeight + 38 + it.row * LEGEND_ROW_H,
    width: it.width,
  }));
  const svgWidth = Math.ceil(
    Math.max(d.width, headerMinWidth, maxLegendRight > 0 ? maxLegendRight + G.margin : 0),
  );
  return {
    summaryText,
    titleHeight,
    svgWidth,
    svgHeight: d.height + titleHeight,
    legend,
  };
}

/** Rack blocks with more devices than this start collapsed. */
export const TRACE_COLLAPSE_OVER = 8;

function passGroupLookupCtx(ctx: LayoutTraceContext | undefined): (portKey: string) => boolean {
  if (!ctx) return () => false;
  return (portKey: string) => {
    const h1 = portKey.indexOf('#');
    if (h1 < 0) return false;
    const h2 = portKey.indexOf('#', h1 + 1);
    if (h2 < 0) return false;
    const aid = portKey.slice(0, h1);
    const pid = portKey.slice(h1 + 1, h2);
    const dInfo = ctx.designInfoForRack(aid);
    const pl = dInfo?.byPlacementId.get(pid);
    const d = pl ? ctx.lib.devices.get(pl.deviceId) : undefined;
    return d ? getDeviceRoleInfo(d).passGroupIds.has(groupOfRef(portKey.slice(h2 + 1))) : false;
  };
}

function bypassPassThroughWithLookup(
  lib: Library,
  links: TraceLink[],
  isModelPass: (portKey: string) => boolean,
): TraceLink[] {
  const pass = new Set<string>();
  for (const l of links) {
    if (l.kind === 'pass') {
      pass.add(l.a);
      pass.add(l.b);
      continue;
    }
    if (isModelPass(l.a)) pass.add(l.a);
    if (isModelPass(l.b)) pass.add(l.b);
  }
  if (!pass.size) return links;
  // Union-find over pass-through ports joined by any link between two of them.
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    const p = parent.get(x) ?? x;
    if (p === x) return x;
    const r = find(p);
    parent.set(x, r);
    return r;
  };
  for (const l of links) if (pass.has(l.a) && pass.has(l.b)) parent.set(find(l.a), find(l.b));
  // Sides of a chain: pass-through ports joined WITHOUT crossing a panel (a cable between two housings, not the
  // front ↔ rear step). Two ends meet only through a panel — ends on the same side (S1 and S2 on the two legs of one Y
  // cable into the same housing port) are not linked to each other.
  const sideParent = new Map<string, string>();
  const sideOf = (x: string): string => {
    const p = sideParent.get(x) ?? x;
    if (p === x) return x;
    const r = sideOf(p);
    sideParent.set(x, r);
    return r;
  };
  for (const l of links) if (l.kind !== 'pass' && pass.has(l.a) && pass.has(l.b)) sideParent.set(sideOf(l.a), sideOf(l.b));
  // Per chain: the outside ports touching it (with the side they touch), the cable types, whether any part is cross-rack.
  const chains = new Map<string, { ends: Map<string, Set<string>>; media: Set<string>; cross: boolean }>();
  const chain = (k: string) => {
    const r = find(k);
    let c = chains.get(r);
    if (!c) {
      c = { ends: new Map(), media: new Set(), cross: false };
      chains.set(r, c);
    }
    return c;
  };
  const out: TraceLink[] = [];
  for (const l of links) {
    const pa = pass.has(l.a);
    const pb = pass.has(l.b);
    if (!pa && !pb) {
      out.push(l);
      continue;
    }
    const c = chain(pa ? l.a : l.b);
    if (pa !== pb) {
      const end = pa ? l.b : l.a;
      let s = c.ends.get(end);
      if (!s) {
        s = new Set();
        c.ends.set(end, s);
      }
      s.add(sideOf(pa ? l.a : l.b));
    }
    if (l.mediaId) c.media.add(lib.cableMedia.get(l.mediaId)?.name ?? l.mediaId);
    if (l.kind === 'cross') c.cross = true;
  }
  for (const [r, c] of chains) {
    const ends = [...c.ends.keys()].sort();
    const via = [...c.media].sort().join(' + ') || 'pass-through';
    for (let i = 0; i < ends.length; i++) {
      for (let j = i + 1; j < ends.length; j++) {
        // Same side only (no panel between them): not connected through the chain.
        const si = c.ends.get(ends[i])!;
        const sj = c.ends.get(ends[j])!;
        if (si.size === sj.size && [...si].every((s) => sj.has(s))) continue;
        out.push({
          a: ends[i],
          b: ends[j],
          kind: c.cross ? 'cross' : 'cable',
          mediaId: `via:${via}`,
          cable: `chain/${r}/${ends[i]}/${ends[j]}`,
        });
      }
    }
  }
  return out;
}

/**
 * Links with the pass-through devices (fiber housings, patch panels) taken out: every chain of pass-through ports
 * (front ↔ rear twins, trunks between housings) is followed, and the ports at its two ends — a switch / server port on
 * each side — get one direct link. Its type names the cables of the chain ("Y cable → trunk → Y cable"), cross-rack
 * when any part was. Links that touch no pass-through port are kept as they are.
 */
export function bypassPassThrough(
  lib: Library,
  links: TraceLink[],
  designs?: DesignLookup,
  layout?: DcLayout,
): TraceLink[] {
  const ctx = designs && layout ? new LayoutTraceContext(lib, designs, layout) : undefined;
  return bypassPassThroughWithLookup(lib, links, passGroupLookupCtx(ctx));
}

/** "7x Console Server, 5x Switch": device count per category, largest first. */
function summary(nodes: readonly TraceNode[]): string {
  const n = new Map<DeviceCategory | 'other', number>();
  for (const x of nodes) {
    const c = x.device?.category ?? 'other';
    n.set(c, (n.get(c) ?? 0) + 1);
  }
  return [...n]
    .sort((a, b) => b[1] - a[1])
    .map(([c, k]) => `${k}x ${c === 'other' ? c : (CATEGORY_TRAITS[c]?.label ?? c)}`)
    .join(', ');
}

interface PreparedDevEdge {
  a: string;
  b: string;
  mediaId: string;
  portSpan: number;
  cables: ReadonlySet<string>;
  kinds: readonly TraceLinkKind[];
}

interface PreparedTraceDrawing {
  readonly empty: boolean;
  readonly devNodes: readonly TraceNode[];
  readonly devEdges: readonly PreparedDevEdge[];
  readonly designIdByRack: ReadonlyMap<string, string>;
  readonly designNameById: ReadonlyMap<string, string>;
  readonly racksPerDesign: ReadonlyMap<string, ReadonlySet<string>>;
  readonly maxCol: number;
  readonly defaultCollapsedKeys: readonly string[];
  readonly totalDevices: number;
  readonly totalCables: number;
  readonly totalPorts: number;
  readonly mediaIds: readonly string[];
}

interface PreparedDrawingCacheEntry {
  layoutGen: number;
  crossGen: number;
  startRef: string[];
  startLen: number;
  linksRef: TraceLink[];
  linksLen: number;
  rackLabelsSnap: readonly (readonly [string, string, string])[];
  checkedDesigns: readonly CheckedDesignSnap[];
  prepared: PreparedTraceDrawing;
}

const preparedDrawingCache = new WeakMap<
  Library,
  WeakMap<DcLayout, WeakMap<TopoTrace, Map<boolean, PreparedDrawingCacheEntry>>>
>();

function rackLabelsMatch(
  layoutIdx: LayoutIndex,
  snap: readonly (readonly [string, string, string])[],
): boolean {
  for (let i = 0; i < snap.length; i++) {
    const [aid, label, designId] = snap[i];
    const a = layoutIdx.assignmentById.get(aid);
    const curDesignId = a?.designId ?? '';
    const curLabel = a ? displayRackLabel(a, layoutIdx.rowById.get(a.rowId)) : '';
    if (curDesignId !== designId || curLabel !== label) return false;
  }
  return true;
}

function getPreparedTraceDrawing(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
  trace0: TopoTrace,
  hidePass: boolean,
): PreparedTraceDrawing {
  const ctx = new LayoutTraceContext(lib, designs, layout);
  const crossGen = ctx.getCross().gen;

  let perLib = preparedDrawingCache.get(lib);
  if (!perLib) {
    perLib = new WeakMap();
    preparedDrawingCache.set(lib, perLib);
  }
  let perLayout = perLib.get(layout);
  if (!perLayout) {
    perLayout = new WeakMap();
    perLib.set(layout, perLayout);
  }
  let perTrace = perLayout.get(trace0);
  if (!perTrace) {
    perTrace = new Map();
    perLayout.set(trace0, perTrace);
  }
  const cur = perTrace.get(hidePass);
  if (
    cur &&
    cur.layoutGen === ctx.layoutIdx.gen &&
    cur.crossGen === crossGen &&
    cur.startRef === trace0.start &&
    cur.startLen === trace0.start.length &&
    cur.linksRef === trace0.links &&
    cur.linksLen === trace0.links.length &&
    rackLabelsMatch(ctx.layoutIdx, cur.rackLabelsSnap) &&
    checkedDesignsMatch(lib, designs, cur.checkedDesigns)
  ) {
    return cur.prepared;
  }

  const G = TRACE_GEOM;
  // Drop links in previously saved session traces whose rack assignment, placed device, port, or physical cable was deleted.
  const validPortKey = (portKey: string): boolean => {
    const { assignmentId, placementId, portRef, connector } = parseTracePortKey(portKey);
    const dInfo = ctx.designInfoForRack(assignmentId);
    if (!dInfo || !dInfo.mountedById.has(placementId)) return false;
    const n = dInfo.portLegsCount(placementId, portRef);
    return n > 0 && (connector === undefined || (connector >= 1 && connector <= n));
  };

  const touchedRacks = new Set<string>();
  if (ctx.layoutIdx.assignmentById.has(trace0.a.assignmentId)) touchedRacks.add(trace0.a.assignmentId);
  if (trace0.b && ctx.layoutIdx.assignmentById.has(trace0.b.assignmentId)) touchedRacks.add(trace0.b.assignmentId);
  for (let i = 0; i < trace0.start.length; i++) {
    const aid = assignmentIdOfKey(trace0.start[i]);
    if (ctx.layoutIdx.assignmentById.has(aid)) touchedRacks.add(aid);
  }
  for (let i = 0; i < trace0.links.length; i++) {
    const l = trace0.links[i];
    const ia = assignmentIdOfKey(l.a);
    const ib = assignmentIdOfKey(l.b);
    if (ctx.layoutIdx.assignmentById.has(ia)) touchedRacks.add(ia);
    if (ctx.layoutIdx.assignmentById.has(ib)) touchedRacks.add(ib);
  }

  const liveStart = trace0.start.filter(validPortKey);
  const liveEnd = trace0.b ? sidePortsWithCtx(ctx, trace0.b) : undefined;
  const soloSides: ReadonlySet<string>[] = [];
  if (trace0.a.ports?.length) soloSides.push(new Set(sidePortsWithCtx(ctx, trace0.a)));
  if (trace0.b?.ports?.length && liveEnd) soloSides.push(new Set(liveEnd));

  const liveSub = buildSubgraph(ctx, soloSides, touchedRacks);
  const liveByKey = new Map<string, TraceLink>();
  const liveLinksByCable = new Map<string, TraceLink[]>();
  for (let i = 0; i < liveSub.links.length; i++) {
    const link = liveSub.links[i];
    if (link.cable) {
      let list = liveLinksByCable.get(link.cable);
      if (!list) {
        list = [];
        liveLinksByCable.set(link.cable, list);
      }
      list.push(link);
    }
    liveByKey.set(canonLinkKey(link.a, link.b, link.kind), link);
  }

  const existingLinks: TraceLink[] = [];
  const existingSeen = new Set<string>();
  const pushExisting = (link: TraceLink) => {
    const k = canonLinkKey(link.a, link.b, link.kind);
    if (existingSeen.has(k)) return;
    existingSeen.add(k);
    existingLinks.push(link);
  };
  let shiftedInRackCable = false;
  for (let i = 0; i < trace0.links.length; i++) {
    const l = trace0.links[i];
    if (l.cable && !liveLinksByCable.has(l.cable)) continue;
    if (validPortKey(l.a) && validPortKey(l.b)) {
      const curLink = liveByKey.get(canonLinkKey(l.a, l.b, l.kind));
      if (curLink) {
        pushExisting(
          l.cable && curLink.cable === l.cable && curLink.mediaId !== l.mediaId
            ? { ...l, mediaId: curLink.mediaId }
            : l,
        );
        continue;
      }
    }
    if (l.kind === 'cable' && l.cable) {
      const shifted = liveLinksByCable.get(l.cable);
      if (shifted) {
        shiftedInRackCable = true;
        for (let j = 0; j < shifted.length; j++) pushExisting(shifted[j]);
      }
    }
  }
  if (shiftedInRackCable && trace0.links.some((l) => l.kind === 'pass')) {
    const cabledEndpoints = new Set<string>();
    for (let i = 0; i < existingLinks.length; i++) {
      const l = existingLinks[i];
      if (l.kind !== 'pass') {
        cabledEndpoints.add(l.a);
        cabledEndpoints.add(l.b);
      }
    }
    for (let i = 0; i < liveSub.links.length; i++) {
      const l = liveSub.links[i];
      if (l.kind === 'pass' && (cabledEndpoints.has(l.a) || cabledEndpoints.has(l.b))) {
        pushExisting(l);
      }
    }
  }

  // Filter to links still reachable from `liveStart` (and `sideB` when `start` still reaches `end`) so cut hops drop cleanly.
  const pinned = pinnedDevicesForCtx(ctx, [trace0.a, trace0.b]);
  const liveWalkNode = nodeFnCtx(ctx, pinned);
  const subAdj: Adj = new Map();
  for (let i = 0; i < existingLinks.length; i++) {
    const l = existingLinks[i];
    let la = subAdj.get(l.a);
    if (!la) {
      la = [];
      subAdj.set(l.a, la);
    }
    la.push({ to: l.b, link: l });
    let lb = subAdj.get(l.b);
    if (!lb) {
      lb = [];
      subAdj.set(l.b, lb);
    }
    lb.push({ to: l.a, link: l });
  }
  const reachedFromStart = expand(subAdj, liveStart, liveWalkNode);
  const reachedLinks = new Set<TraceLink>(reachedFromStart.links);
  if (liveEnd) {
    const reachedNodes = new Set<string>();
    for (const p of reachedFromStart.ports) reachedNodes.add(liveWalkNode(p));
    let reachesB = false;
    for (let i = 0; i < liveEnd.length; i++) {
      if (reachedNodes.has(liveWalkNode(liveEnd[i]))) {
        reachesB = true;
        break;
      }
    }
    if (!reachesB) {
      reachedLinks.clear();
    } else {
      const sideBSet = new Set(liveEnd);
      for (let i = 0; i < existingLinks.length; i++) {
        const l = existingLinks[i];
        if (sideBSet.has(l.a) && sideBSet.has(l.b)) reachedLinks.add(l);
      }
    }
  }

  const liveLinks = existingLinks.filter((l) => reachedLinks.has(l));
  const isModelPass = passGroupLookupCtx(ctx);
  const explicitPass = new Set<string>();
  if (hidePass) {
    for (let i = 0; i < liveLinks.length; i++) {
      const l = liveLinks[i];
      if (l.kind === 'pass') {
        explicitPass.add(l.a);
        explicitPass.add(l.b);
      }
    }
  }
  const isPassPort = (k: string) => explicitPass.has(k) || isModelPass(k);
  const traceLinks = hidePass ? bypassPassThroughWithLookup(lib, liveLinks, isModelPass) : liveLinks;
  const traceStart = hidePass ? liveStart.filter((k) => !isPassPort(k)) : liveStart;

  const ports = new Map<string, Set<string>>();
  const touch = (k: string) => {
    const d = deviceKey(k);
    let s = ports.get(d);
    if (!s) {
      s = new Set();
      ports.set(d, s);
    }
    s.add(k);
  };
  for (let i = 0; i < traceLinks.length; i++) {
    touch(traceLinks[i].a);
    touch(traceLinks[i].b);
  }

  let prepared: PreparedTraceDrawing;
  if (!ports.size) {
    prepared = {
      empty: true,
      devNodes: [],
      devEdges: [],
      designIdByRack: new Map(),
      designNameById: new Map(),
      racksPerDesign: new Map(),
      maxCol: 0,
      defaultCollapsedKeys: [],
      totalDevices: 0,
      totalCables: 0,
      totalPorts: 0,
      mediaIds: [],
    };
  } else {
    const startDevs = new Set<string>();
    for (let i = 0; i < traceStart.length; i++) {
      const dk = deviceKey(traceStart[i]);
      if (ports.has(dk)) startDevs.add(dk);
    }
    const bSide = new Set<string>();
    if (trace0.b && liveEnd) {
      for (let i = 0; i < liveEnd.length; i++) {
        const k = liveEnd[i];
        if (!(hidePass && isPassPort(k))) bSide.add(deviceKey(k));
      }
    }

    // Device-level edges (internal pass-through twin links are not physical cables and are not drawn) + device adjacency.
    const rawDevEdges = new Map<
      string,
      {
        a: string;
        b: string;
        mediaId: string;
        ends: [Set<string>, Set<string>];
        selfEndsByCable?: Map<string, [Set<string>, Set<string>]>;
        cables: Set<string>;
        kinds: TraceLinkKind[];
      }
    >();
    const devNeighbors = new Map<string, Set<string>>();
    const addDevNeighbor = (u: string, v: string) => {
      let s = devNeighbors.get(u);
      if (!s) {
        s = new Set();
        devNeighbors.set(u, s);
      }
      s.add(v);
    };
    for (let i = 0; i < traceLinks.length; i++) {
      const l = traceLinks[i];
      if (l.kind === 'pass' || l.a === l.b) continue;
      const x = deviceKey(l.a);
      const y = deviceKey(l.b);
      if (x !== y) {
        addDevNeighbor(x, y);
        addDevNeighbor(y, x);
      }
      const a = x <= y ? x : y;
      const b = x <= y ? y : x;
      const mediaId = l.mediaId ?? '';
      const ek = `${a}|${b}|${mediaId}`;
      let e = rawDevEdges.get(ek);
      if (!e) {
        e = { a, b, mediaId, ends: [new Set(), new Set()], cables: new Set(), kinds: [] };
        rawDevEdges.set(ek, e);
      }
      if (x === y && l.cable) {
        const selfGroupKey =
          l.cable.startsWith('chain/') && l.cable.endsWith(`/${l.a}/${l.b}`)
            ? l.cable.slice(0, -(l.a.length + l.b.length + 2))
            : l.cable;
        if (!e.selfEndsByCable) e.selfEndsByCable = new Map();
        let pair = e.selfEndsByCable.get(selfGroupKey);
        if (!pair) {
          pair = [new Set(), new Set()];
          e.selfEndsByCable.set(selfGroupKey, pair);
        }
        pair[0].add(l.a);
        pair[1].add(l.b);
      } else if (x === a) {
        e.ends[0].add(l.a);
        e.ends[1].add(l.b);
      } else {
        e.ends[0].add(l.b);
        e.ends[1].add(l.a);
      }
      if (l.cable) e.cables.add(l.cable);
      if (!e.kinds.includes(l.kind)) e.kinds.push(l.kind);
    }

    // Columns: devices crossed from A, measured on the PORT graph (a housing is many independent ports, not one hub).
    const walkNode = liveWalkNode;
    const passPort = new Set<string>();
    const portAdj = new Map<string, string[]>();
    for (let i = 0; i < traceLinks.length; i++) {
      const l = traceLinks[i];
      if (l.kind === 'pass') {
        passPort.add(l.a);
        passPort.add(l.b);
      }
      let la = portAdj.get(l.a);
      if (!la) {
        la = [];
        portAdj.set(l.a, la);
      }
      la.push(l.b);
      let lb = portAdj.get(l.b);
      if (!lb) {
        lb = [];
        portAdj.set(l.b, lb);
      }
      lb.push(l.a);
    }
    const members = new Map<string, string[]>();
    for (const k of portAdj.keys()) {
      const n = walkNode(k);
      let list = members.get(n);
      if (!list) {
        list = [];
        members.set(n, list);
      }
      list.push(k);
    }
    const startNodes = new Set(traceStart.map(walkNode));
    const dist = new Map<string, number>();
    const dq = new Deque<string>(startNodes.size + 16);
    for (const n of startNodes) {
      if (members.has(n)) {
        dist.set(n, 0);
        dq.push(n);
      }
    }
    while (dq.length) {
      const n = dq.shift()!;
      const dn = dist.get(n)!;
      const ms = members.get(n);
      if (!ms) continue;
      for (let i = 0; i < ms.length; i++) {
        const neighbors = portAdj.get(ms[i]);
        if (!neighbors) continue;
        for (let j = 0; j < neighbors.length; j++) {
          const m = walkNode(neighbors[j]);
          const wm = passPort.has(m) || startNodes.has(m) ? 0 : 1;
          const c = dn + wm;
          if (c >= (dist.get(m) ?? Infinity)) continue;
          dist.set(m, c);
          if (wm === 0) dq.unshift(m);
          else dq.push(m);
        }
      }
    }

    const col = new Map<string, number>();
    for (const k of ports.keys()) col.set(k, Infinity);
    for (const [n, c] of dist) {
      const dk = deviceKey(n);
      const prev = col.get(dk);
      if (prev !== undefined && c < prev) col.set(dk, c);
    }

    // A pass-through device sits with the device it serves in its rack (nearest column), not where its far side lands.
    for (const k of ports.keys()) {
      const sep = k.indexOf('#');
      const aid = k.slice(0, sep);
      const pid = k.slice(sep + 1);
      const dInfo = ctx.designInfoForRack(aid);
      const pl = dInfo?.byPlacementId.get(pid);
      const dev = pl ? lib.devices.get(pl.deviceId) : undefined;
      if (!dev || !getDeviceRoleInfo(dev).isPassDevice) continue;
      let best = Infinity;
      const peers = devNeighbors.get(k);
      if (peers) {
        for (const peer of peers) {
          if (peer !== k && assignmentIdOfKey(peer) === aid) {
            const pc = col.get(peer) ?? Infinity;
            if (pc < best) best = pc;
          }
        }
      }
      if (Number.isFinite(best)) col.set(k, best);
    }

    // Devices only reached over an endpoint port (a mgmt switch cabled to servers' BMC ports) sit one column after the
    // device they hang off.
    const colQueue: string[] = [];
    for (const [k, c] of col) {
      if (Number.isFinite(c)) colQueue.push(k);
    }
    for (let qi = 0; qi < colQueue.length; qi++) {
      const u = colQueue[qi];
      const cu = col.get(u)!;
      const peers = devNeighbors.get(u);
      if (!peers) continue;
      for (const v of peers) {
        if (!Number.isFinite(col.get(v))) {
          col.set(v, cu + 1);
          colQueue.push(v);
        }
      }
    }
    for (const [k, c] of col) if (!Number.isFinite(c)) col.set(k, 0);

    const devNodes: TraceNode[] = [];
    const designIdByRack = new Map<string, string>();
    const designNameById = new Map<string, string>();
    let maxCol = 0;
    for (const [key, set] of ports) {
      const sep = key.indexOf('#');
      const assignmentId = key.slice(0, sep);
      const placementId = key.slice(sep + 1);
      const a = ctx.layoutIdx.assignmentById.get(assignmentId);
      const row = a ? ctx.layoutIdx.rowById.get(a.rowId) : undefined;
      const designId = a?.designId ?? '';
      designIdByRack.set(assignmentId, designId);
      const dInfo = designId ? ctx.designInfo(designId) : undefined;
      if (designId && dInfo && !designNameById.has(designId)) {
        designNameById.set(designId, dInfo.name);
      }
      const p = dInfo?.byPlacementId.get(placementId);
      const device = p ? lib.devices.get(p.deviceId) : undefined;
      const column = col.get(key) ?? 0;
      if (column > maxCol) maxCol = column;
      devNodes.push({
        key,
        assignmentId,
        placementId,
        rack: a ? displayRackLabel(a, row) : assignmentId,
        label: p?.label ?? placementId,
        sub: device?.name ?? '',
        device,
        column,
        side: startDevs.has(key) ? 'a' : bSide.has(key) ? 'b' : undefined,
        ports: set.size,
        x: 0,
        y: 0,
        w: G.nodeW,
        h: G.nodeH,
      });
    }

    const racksPerDesign = new Map<string, Set<string>>();
    const countPerRackCol = new Map<string, number>();
    for (let i = 0; i < devNodes.length; i++) {
      const n = devNodes[i];
      const g = `design:${designIdByRack.get(n.assignmentId) ?? ''}@${n.column}`;
      let s = racksPerDesign.get(g);
      if (!s) {
        s = new Set();
        racksPerDesign.set(g, s);
      }
      s.add(n.assignmentId);
      const rk = `${n.assignmentId}@${n.column}`;
      countPerRackCol.set(rk, (countPerRackCol.get(rk) ?? 0) + 1);
    }

    const defaultCollapsedKeys: string[] = [];
    for (const [g, s] of racksPerDesign) {
      if (s.size > 1) defaultCollapsedKeys.push(g);
    }
    for (const [rk, cnt] of countPerRackCol) {
      if (cnt > TRACE_COLLAPSE_OVER) defaultCollapsedKeys.push(rk);
    }

    const devEdges: PreparedDevEdge[] = [];
    const distinctCables = new Set<string>();
    let fallbackCables = 0;
    let totalPorts = 0;
    const mediaSet = new Set<string>();
    for (const e of rawDevEdges.values()) {
      let selfCableSpan = 0;
      if (e.selfEndsByCable) {
        for (const [sa, sb] of e.selfEndsByCable.values()) {
          selfCableSpan += Math.max(sa.size, sb.size);
        }
      }
      const portSpan = selfCableSpan + Math.max(e.ends[0].size, e.ends[1].size);
      devEdges.push({
        a: e.a,
        b: e.b,
        mediaId: e.mediaId,
        portSpan,
        cables: e.cables,
        kinds: e.kinds,
      });
      const edgeCables = e.cables.size || portSpan;
      if (portSpan <= 0 || edgeCables <= 0) continue;
      totalPorts += portSpan;
      mediaSet.add(e.mediaId);
      if (e.cables.size > 0) {
        for (const c of e.cables) distinctCables.add(c);
      } else {
        fallbackCables += portSpan;
      }
    }
    const mediaIds = [...mediaSet].sort((x, y) => {
      const nx = traceMediaLabel(lib, x);
      const ny = traceMediaLabel(lib, y);
      return nx < ny ? -1 : nx > ny ? 1 : x < y ? -1 : x > y ? 1 : 0;
    });

    prepared = {
      empty: false,
      devNodes,
      devEdges,
      designIdByRack,
      designNameById,
      racksPerDesign,
      maxCol,
      defaultCollapsedKeys,
      totalDevices: devNodes.length,
      totalCables: distinctCables.size + fallbackCables,
      totalPorts,
      mediaIds,
    };
  }

  const rackLabelsSnap: (readonly [string, string, string])[] = [];
  for (const aid of touchedRacks) {
    const a = ctx.layoutIdx.assignmentById.get(aid);
    rackLabelsSnap.push([aid, a ? displayRackLabel(a, ctx.layoutIdx.rowById.get(a.rowId)) : '', a?.designId ?? '']);
  }
  perTrace.set(hidePass, {
    layoutGen: ctx.layoutIdx.gen,
    crossGen,
    startRef: trace0.start,
    startLen: trace0.start.length,
    linksRef: trace0.links,
    linksLen: trace0.links.length,
    rackLabelsSnap,
    checkedDesigns: ctx.snapshotConsultedDesigns(),
    prepared,
  });
  return prepared;
}

/** Collapse keys (`assignmentId@column`) of the blocks that start collapsed: those with many devices. */
export function defaultCollapsed(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
  trace: TopoTrace,
  hidePass = false,
): Set<string> {
  // Design groups start collapsed, and so do big racks (seen when a group is opened).
  return new Set(getPreparedTraceDrawing(lib, designs, layout, trace, hidePass).defaultCollapsedKeys);
}

/**
 * Device-level picture of a trace: one box per device that has a traced port, in columns by hops from side A,
 * devices of one rack stacked in a rack block; one edge per device pair with its port count and cable types. A
 * collapsed block shows one summary box; its devices' edges attach to it (summed), edges inside it are dropped.
 * Same-column edges bracket out to the left on lanes that never overlap; columns widen to fit the lanes.
 */
export function traceDrawing(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
  trace0: TopoTrace,
  collapsed: ReadonlySet<string> = new Set(),
  hidePass = false,
): TraceDrawing {
  const G = TRACE_GEOM;
  const prepared = getPreparedTraceDrawing(lib, designs, layout, trace0, hidePass);
  if (prepared.empty) {
    return {
      nodes: [],
      edges: [],
      racks: [],
      width: 360,
      height: G.margin * 2,
      totalDevices: 0,
      totalCables: 0,
      totalPorts: 0,
      mediaIds: [],
    };
  }

  const devNodes: TraceNode[] = prepared.devNodes.map((n) => ({ ...n, x: 0, y: 0 }));
  const designOf = (rid: string) => prepared.designIdByRack.get(rid) ?? '';
  const groupOf = (n: TraceNode) => {
    const g = `design:${designOf(n.assignmentId)}@${n.column}`;
    return (prepared.racksPerDesign.get(g)?.size ?? 0) > 1 ? g : undefined;
  };
  const rackKey = (n: TraceNode) => `${n.assignmentId}@${n.column}`;
  // A node stands for: its collapsed design group, else its collapsed rack, else itself.
  const blockKey = (n: TraceNode) => {
    const g = groupOf(n);
    return g && collapsed.has(g) ? g : collapsed.has(rackKey(n)) ? rackKey(n) : undefined;
  };

  const nodeOf = new Map<string, TraceNode>();
  const nodes: TraceNode[] = [];
  const blocks = new Map<string, TraceNode[]>();
  for (let i = 0; i < devNodes.length; i++) {
    const n = devNodes[i];
    const bk = blockKey(n);
    if (!bk) {
      nodes.push(n);
      nodeOf.set(n.key, n);
      continue;
    }
    let list = blocks.get(bk);
    if (!list) {
      list = [];
      blocks.set(bk, list);
    }
    list.push(n);
  }
  for (const [bk, devs] of blocks) {
    const f = devs[0];
    let hasSideA = false;
    let hasSideB = false;
    let totalPorts = 0;
    const rackIds = new Set<string>();
    for (let i = 0; i < devs.length; i++) {
      const d = devs[i];
      if (d.side === 'a') hasSideA = true;
      else if (d.side === 'b') hasSideB = true;
      totalPorts += d.ports;
      rackIds.add(d.assignmentId);
    }
    const nRacks = rackIds.size;
    const node: TraceNode = {
      ...f,
      key: `sum:${bk}`,
      placementId: '',
      label: nRacks > 1 ? `${nRacks} racks · ${devs.length} devices` : `${devs.length} devices`,
      sub: summary(devs),
      device: undefined,
      devices: devs.length,
      side: hasSideA ? 'a' : hasSideB ? 'b' : undefined,
      ports: totalPorts,
    };
    nodes.push(node);
    for (let i = 0; i < devs.length; i++) nodeOf.set(devs[i].key, node);
  }

  const edgeMap = new Map<string, TraceEdge>();
  const cablesOf = new Map<string, Set<string>>();
  for (let i = 0; i < prepared.devEdges.length; i++) {
    const e = prepared.devEdges[i];
    const nx = nodeOf.get(e.a)!;
    const ny = nodeOf.get(e.b)!;
    const x = nx.key;
    const y = ny.key;
    if (x === y && nx.devices !== undefined) continue;
    const a = x <= y ? x : y;
    const b = x <= y ? y : x;
    const ek = `${a}|${b}|${e.mediaId}`;
    let t = edgeMap.get(ek);
    if (!t) {
      const m = lib.cableMedia.get(e.mediaId);
      t = {
        a,
        b,
        mediaId: e.mediaId,
        media: m?.name ?? e.mediaId.replace(/^via:/, ''),
        color: m?.color ?? '#64748b',
        count: 0,
        cables: 0,
        kinds: [],
        index: 0,
        of: 1,
      };
      edgeMap.set(ek, t);
    }
    t.count += e.portSpan;
    let seenCables = cablesOf.get(ek);
    if (!seenCables) {
      seenCables = new Set();
      cablesOf.set(ek, seenCables);
    }
    for (const c of e.cables) seenCables.add(c);
    // Links traced before cables were tracked carry no cable id: count their ports instead, never 0.
    t.cables = seenCables.size || t.count;
    for (let j = 0; j < e.kinds.length; j++) {
      const k = e.kinds[j];
      if (!t.kinds.includes(k)) t.kinds.push(k);
    }
  }
  // A line with nothing on it is not drawn.
  const edges = [...edgeMap.values()]
    .filter((e) => e.count > 0 && e.cables > 0)
    .sort((x, y) => (x.a < y.a ? -1 : x.a > y.a ? 1 : x.b < y.b ? -1 : x.b > y.b ? 1 : x.media.localeCompare(y.media)));
  // Parallel lines of one box pair: numbered for the offset.
  const perPair = new Map<string, TraceEdge[]>();
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i];
    const pk = `${e.a}|${e.b}`;
    let list = perPair.get(pk);
    if (!list) {
      list = [];
      perPair.set(pk, list);
    }
    list.push(e);
  }
  for (const list of perPair.values()) {
    for (let i = 0; i < list.length; i++) {
      list[i].index = i;
      list[i].of = list.length;
    }
  }

  // Rows: per column, top-level blocks (design groups / lone racks) by their first rack label; inside a group, racks by
  // label; devices by label.
  const racks: TraceRackBox[] = [];
  const racksByCol: TraceRackBox[][] = Array.from({ length: prepared.maxCol + 1 }, () => []);
  const devNodesByCol: TraceNode[][] = Array.from({ length: prepared.maxCol + 1 }, () => []);
  for (let i = 0; i < devNodes.length; i++) devNodesByCol[devNodes[i].column].push(devNodes[i]);
  const byLabel = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });
  const W = G.nodeW + 2 * G.rackPad;
  let height = 0;
  for (let c = 0; c <= prepared.maxCol; c++) {
    const inCol = devNodesByCol[c];
    const tops = new Map<string, TraceNode[]>();
    for (let i = 0; i < inCol.length; i++) {
      const n = inCol[i];
      const t = groupOf(n) ?? rackKey(n);
      let list = tops.get(t);
      if (!list) {
        list = [];
        tops.set(t, list);
      }
      list.push(n);
    }
    let y = G.margin;
    /** One rack block: header, then its devices or its summary node. */
    const rackBlock = (rk: string, devs: TraceNode[], level: 0 | 1) => {
      const top = y;
      y += G.rackHead;
      const shown = collapsed.has(rk) ? [nodeOf.get(devs[0].key)!] : devs.sort((p, q) => byLabel(p.label, q.label));
      for (let i = 0; i < shown.length; i++) {
        shown[i].y = y;
        y += G.nodeH + G.rowGap;
      }
      y += G.rackPad - G.rowGap;
      // A rack alone names its design ("GPU Compute Rack · Row1-09"); inside a design group the group already does.
      const dn = prepared.designNameById.get(designOf(devs[0].assignmentId));
      const box: TraceRackBox = {
        key: rk,
        assignmentId: devs[0].assignmentId,
        label: level === 0 && dn ? `${dn} · ${devs[0].rack}` : devs[0].rack,
        collapsed: collapsed.has(rk),
        racks: 1,
        level,
        devices: devs.length,
        x: 0,
        y: top,
        w: W,
        h: y - top,
      };
      racks.push(box);
      racksByCol[c].push(box);
    };
    for (const [tk, devs] of [...tops].sort((a, b) => byLabel(a[1][0].rack, b[1][0].rack))) {
      if (!tk.startsWith('design:')) {
        rackBlock(tk, devs, 0);
        y += G.rowGap * 2;
        continue;
      }
      const designName = prepared.designNameById.get(tk.slice(7, tk.lastIndexOf('@')));
      const nRacks = new Set(devs.map((n) => n.assignmentId)).size;
      const top = y;
      y += G.rackHead;
      if (collapsed.has(tk)) {
        const n = nodeOf.get(devs[0].key)!;
        n.y = y;
        y += G.nodeH + G.rackPad;
      } else {
        const perRack = new Map<string, TraceNode[]>();
        for (let i = 0; i < devs.length; i++) {
          const n = devs[i];
          let list = perRack.get(n.assignmentId);
          if (!list) {
            list = [];
            perRack.set(n.assignmentId, list);
          }
          list.push(n);
        }
        for (const rd of [...perRack.values()].sort((a, b) => byLabel(a[0].rack, b[0].rack))) {
          rackBlock(rackKey(rd[0]), rd, 1);
          y += G.rowGap;
        }
        y += G.groupPad - G.rowGap;
      }
      const groupBox: TraceRackBox = {
        key: tk,
        assignmentId: devs[0].assignmentId,
        label: `${nRacks}x ${designName ?? 'rack'}`,
        collapsed: collapsed.has(tk),
        racks: nRacks,
        level: 0,
        devices: devs.length,
        x: 0,
        y: top,
        w: W + 2 * G.groupPad,
        h: y - top,
      };
      racks.push(groupBox);
      racksByCol[c].push(groupBox);
      y += G.rowGap * 2;
    }
    height = Math.max(height, y);
  }

  // Lanes for same-column edges: shortest first, each on the innermost lane free over its span.
  const byKey = new Map(nodes.map((n) => [n.key, n]));
  const lanesOf = new Map<number, [number, number][][]>();
  const same = edges
    .filter((e) => byKey.get(e.a)!.column === byKey.get(e.b)!.column)
    .map((e) => {
      const p = byKey.get(e.a)!;
      const q = byKey.get(e.b)!;
      return { e, c: p.column, lo: Math.min(p.y, q.y), hi: Math.max(p.y + p.h, q.y + q.h) };
    })
    .sort(compareBracketEdgeOrder);
  for (let i = 0; i < same.length; i++) {
    const s = same[i];
    const lanes = lanesOf.get(s.c) ?? [];
    let k = lanes.findIndex((l) => l.every(([lo, hi]) => s.hi < lo || s.lo > hi));
    if (k < 0) {
      k = lanes.length;
      lanes.push([]);
    }
    lanes[k].push([s.lo, s.hi]);
    lanesOf.set(s.c, lanes);
    s.e.lane = k;
  }

  // Columns: left bracket room (lanes) + rack block, then the gap to the next column.
  const nodesByCol: TraceNode[][] = Array.from({ length: prepared.maxCol + 1 }, () => []);
  for (let i = 0; i < nodes.length; i++) nodesByCol[nodes[i].column].push(nodes[i]);
  let x = G.margin;
  for (let c = 0; c <= prepared.maxCol; c++) {
    x += G.rackPad + 12 + (lanesOf.get(c)?.length ?? 0) * G.lane;
    // Every column reserves the group padding, so devices line up whether or not they sit in a group.
    const colRacks = racksByCol[c];
    for (let i = 0; i < colRacks.length; i++) {
      const r = colRacks[i];
      r.x = r.racks > 1 ? x : x + G.groupPad;
    }
    const colNodes = nodesByCol[c];
    for (let i = 0; i < colNodes.length; i++) {
      colNodes[i].x = x + G.groupPad + G.rackPad;
    }
    x += W + 2 * G.groupPad + (c < prepared.maxCol ? G.colGap : 0);
  }
  return {
    nodes,
    edges,
    racks,
    width: x + G.margin,
    height: height + G.margin,
    totalDevices: prepared.totalDevices,
    totalCables: prepared.totalCables,
    totalPorts: prepared.totalPorts,
    mediaIds: prepared.mediaIds,
  };
}

function compareBracketEdgeOrder(
  u: { lo: number; hi: number; e: TraceEdge },
  v: { lo: number; hi: number; e: TraceEdge },
): number {
  return (
    u.hi - u.lo - (v.hi - v.lo) ||
    u.lo - v.lo ||
    u.e.index - v.e.index ||
    (u.e.a < v.e.a ? -1 : u.e.a > v.e.a ? 1 : u.e.b < v.e.b ? -1 : u.e.b > v.e.b ? 1 : u.e.mediaId.localeCompare(v.e.mediaId))
  );
}

function traceBadgeLeftClearance(cables: number): number {
  const digits = `${cables}`.length;
  return Math.ceil(Math.max(TRACE_LINE_CASING_STROKE_W / 2, 4 + digits * 3.6 + TRACE_BADGE_STROKE_W / 2));
}

function makeLineBadge(cx: number, cy: number, cables: number): TraceLineBadge {
  const text = `${cables}`;
  const width = 8 + text.length * 7.2;
  return {
    x: cx,
    y: cy,
    rectX: cx - 4 - text.length * 3.6,
    rectY: cy - TRACE_BADGE_HEIGHT / 2,
    width,
    height: TRACE_BADGE_HEIGHT,
    text,
  };
}

function badgesCollide(a: TraceLineBadge, b: TraceLineBadge): boolean {
  return (
    a.rectX < b.rectX + b.width + TRACE_BADGE_PAD_X &&
    a.rectX + a.width + TRACE_BADGE_PAD_X > b.rectX &&
    a.rectY < b.rectY + b.height + TRACE_BADGE_PAD_Y &&
    a.rectY + a.height + TRACE_BADGE_PAD_Y > b.rectY
  );
}

function badgeOverlapScore(cand: TraceLineBadge, placed: readonly TraceLineBadge[]): number {
  let score = 0;
  for (let i = 0; i < placed.length; i++) {
    const b = placed[i];
    const ox =
      Math.min(cand.rectX + cand.width + TRACE_BADGE_PAD_X, b.rectX + b.width + TRACE_BADGE_PAD_X) -
      Math.max(cand.rectX, b.rectX);
    const oy =
      Math.min(cand.rectY + cand.height + TRACE_BADGE_PAD_Y, b.rectY + b.height + TRACE_BADGE_PAD_Y) -
      Math.max(cand.rectY, b.rectY);
    if (ox > 0 && oy > 0) score += ox * oy;
  }
  return score;
}

function placeBadgeAlongY(
  cx: number,
  cables: number,
  yPref: number,
  yLo: number,
  yHi: number,
  placed: TraceLineBadge[],
): TraceLineBadge {
  const baseY = Math.max(yLo, Math.min(yHi, yPref));
  const maxStep = Math.ceil(Math.max(baseY - yLo, yHi - baseY));
  let best = makeLineBadge(cx, baseY, cables);
  let bestScore = badgeOverlapScore(best, placed);
  if (bestScore === 0) {
    placed.push(best);
    return best;
  }
  for (let step = 2; step <= maxStep; step += 2) {
    for (const dir of [1, -1] as const) {
      const raw = baseY + dir * step;
      if (raw < yLo - 1e-6 || raw > yHi + 1e-6) continue;
      const cy = Math.max(yLo, Math.min(yHi, raw));
      const cand = makeLineBadge(cx, cy, cables);
      if (placed.every((b) => !badgesCollide(cand, b))) {
        placed.push(cand);
        return cand;
      }
      const score = badgeOverlapScore(cand, placed);
      if (score < bestScore) {
        bestScore = score;
        best = cand;
      }
    }
  }
  placed.push(best);
  return best;
}

interface PlannedBracketEdge {
  lane: number;
  trunkX: number;
  memberNodeIndices: readonly number[];
}

function planBracketEdges(
  nodes: readonly { key: string; x: number; y: number; w: number; h: number }[],
  racks: readonly { x: number; y: number; w: number; h: number }[],
  edges: readonly TraceEdge[],
): ReadonlyMap<number, PlannedBracketEdge> {
  const G = TRACE_GEOM;
  const nodeIdxByKey = new Map<string, number>();
  for (let i = 0; i < nodes.length; i++) nodeIdxByKey.set(nodes[i].key, i);

  interface BracketItem {
    edgeIdx: number;
    e: TraceEdge;
    ip: number;
    iq: number;
    minNodeX: number;
    maxNodeRight: number;
    lo: number;
    hi: number;
    lane: number;
  }
  const items: BracketItem[] = [];
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i];
    const ia = nodeIdxByKey.get(e.a);
    const ib = nodeIdxByKey.get(e.b);
    if (ia === undefined || ib === undefined) continue;
    const na = nodes[ia];
    const nb = nodes[ib];
    const aFirst = na.x < nb.x || (na.x === nb.x && (na.y < nb.y || (na.y === nb.y && na.key <= nb.key)));
    const ip = aFirst ? ia : ib;
    const iq = aFirst ? ib : ia;
    const p = nodes[ip];
    const q = nodes[iq];
    if (q.x >= p.x + p.w + TRACE_BRACKET_GAP) continue;
    items.push({
      edgeIdx: i,
      e,
      ip,
      iq,
      minNodeX: Math.min(p.x, q.x),
      maxNodeRight: Math.max(p.x + p.w, q.x + q.w),
      lo: Math.min(p.y, q.y),
      hi: Math.max(p.y + p.h, q.y + q.h),
      lane: 0,
    });
  }
  if (!items.length) return new Map();

  // Union bracket edges whose horizontal column spans and vertical spans both overlap.
  const parent = items.map((_, i) => i);
  const find = (i: number): number => {
    let r = i;
    while (parent[r] !== r) r = parent[r];
    let c = i;
    while (parent[c] !== r) {
      const next = parent[c];
      parent[c] = r;
      c = next;
    }
    return r;
  };
  for (let i = 0; i < items.length; i++) {
    const u = items[i];
    for (let j = i + 1; j < items.length; j++) {
      const v = items[j];
      const xOverlaps = Math.min(u.maxNodeRight, v.maxNodeRight) + TRACE_BRACKET_GAP > Math.max(u.minNodeX, v.minNodeX);
      const yOverlaps = u.lo <= v.hi && v.lo <= u.hi;
      if (xOverlaps && yOverlaps) {
        parent[find(i)] = find(j);
      }
    }
  }

  const groups = new Map<number, BracketItem[]>();
  for (let i = 0; i < items.length; i++) {
    const root = find(i);
    let list = groups.get(root);
    if (!list) {
      list = [];
      groups.set(root, list);
    }
    list.push(items[i]);
  }

  const out = new Map<number, PlannedBracketEdge>();
  for (const group of groups.values()) {
    group.sort(compareBracketEdgeOrder);
    const lanes: [number, number][][] = [];
    const nodeIdxSet = new Set<number>();
    let groupMinNodeX = Infinity;
    let groupMaxNodeRight = -Infinity;
    let groupLoY = Infinity;
    let groupHiY = -Infinity;
    for (let i = 0; i < group.length; i++) {
      const s = group[i];
      let k = lanes.findIndex((l) => l.every(([lo, hi]) => s.hi < lo || s.lo > hi));
      if (k < 0) {
        k = lanes.length;
        lanes.push([]);
      }
      lanes[k].push([s.lo, s.hi]);
      s.lane = k;
      nodeIdxSet.add(s.ip);
      nodeIdxSet.add(s.iq);
      if (s.minNodeX < groupMinNodeX) groupMinNodeX = s.minNodeX;
      if (s.maxNodeRight > groupMaxNodeRight) groupMaxNodeRight = s.maxNodeRight;
      if (s.lo < groupLoY) groupLoY = s.lo;
      if (s.hi > groupHiY) groupHiY = s.hi;
    }

    // Also include intermediate nodes/racks sitting inside the vertical stack so brackets route left of all of them.
    const bandLeft = groupMinNodeX - G.rackPad;
    const bandRight = groupMaxNodeRight + G.rackPad;
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (n.y > groupHiY || n.y + n.h < groupLoY) continue;
      const overlapX = Math.min(n.x + n.w, bandRight) - Math.max(n.x, bandLeft);
      if (overlapX > 20) {
        nodeIdxSet.add(i);
        if (n.x < groupMinNodeX) groupMinNodeX = n.x;
      }
    }
    let minMemberRackX = Infinity;
    for (let i = 0; i < racks.length; i++) {
      const r = racks[i];
      if (r.y > groupHiY || r.y + r.h < groupLoY) continue;
      const overlapX = Math.min(r.x + r.w, bandRight) - Math.max(r.x, bandLeft);
      if (overlapX > 20 && r.x < minMemberRackX) minMemberRackX = r.x;
    }

    const leftAnchor = Math.min(groupMinNodeX - G.rackPad - 12, minMemberRackX - 4);
    const memberNodeIndices = [...nodeIdxSet];
    for (let i = 0; i < group.length; i++) {
      const s = group[i];
      out.set(s.edgeIdx, {
        lane: s.lane,
        trunkX: leftAnchor - s.lane * G.lane,
        memberNodeIndices,
      });
    }
  }
  return out;
}

/**
 * Routes every drawn edge (same-column / overlapping left brackets and cross-column elbows) together with its
 * non-overlapping cable-count badge geometry so live rendering, drag boundary clamping, and `Export SVG` share one source of truth.
 */
export function layoutTraceLines(d: TraceDrawing): TraceRoutedLine[] {
  if (!d.edges.length) return [];
  const byKey = new Map(d.nodes.map((n) => [n.key, n]));
  const G = TRACE_GEOM;
  const types = d.mediaIds;
  const typeIdx = new Map(types.map((m, i) => [m, i]));
  const parStep = Math.min(TRACE_PARALLEL_LINE_GAP, 32 / Math.max(1, types.length - 1));
  const brackets = planBracketEdges(d.nodes, d.racks, d.edges);
  const placedBadges: TraceLineBadge[] = [];
  const routed = new Array<TraceRoutedLine | undefined>(d.edges.length);

  // Partition left-border attachment Y slots on any node that also carries same-device loopback / hairpin brackets so
  // peer links entering that node's left edge never cross its self-loop trunk or collide with its cable-count badge.
  const selfIndicesByNode = new Map<string, number[]>();
  for (let i = 0; i < d.edges.length; i++) {
    const e = d.edges[i];
    if (e.a === e.b && byKey.has(e.a) && brackets.has(i)) {
      let list = selfIndicesByNode.get(e.a);
      if (!list) {
        list = [];
        selfIndicesByNode.set(e.a, list);
      }
      list.push(i);
    }
  }
  const peerLeftY = new Map<string, number>();
  const selfLoopGeom = new Map<number, { py: number; qy: number; yMid: number; yLo: number; yHi: number }>();
  if (selfIndicesByNode.size > 0) {
    for (const [nodeKey, selfIndices] of selfIndicesByNode) {
      const n = byKey.get(nodeKey)!;
      selfIndices.sort((ia, ib) => d.edges[ia].index - d.edges[ib].index || ia - ib);
      const upperPeers: number[] = [];
      const lowerPeers: number[] = [];
      const nCy = n.y + n.h / 2;
      for (let i = 0; i < d.edges.length; i++) {
        const e = d.edges[i];
        if (e.a === e.b || (e.a !== nodeKey && e.b !== nodeKey)) continue;
        const na = byKey.get(e.a);
        const nb = byKey.get(e.b);
        if (!na || !nb) continue;
        let other: TraceNode;
        if (brackets.has(i)) {
          other = e.a === nodeKey ? nb : na;
        } else {
          const [p, q] = [na, nb].sort((u, v) => u.x - v.x || u.y - v.y || (u.key < v.key ? -1 : 1));
          if (q.key !== nodeKey) continue;
          other = p;
        }
        if (other.y + other.h / 2 <= nCy) upperPeers.push(i);
        else lowerPeers.push(i);
      }
      const byMediaOrder = (ia: number, ib: number) =>
        (typeIdx.get(d.edges[ia].mediaId) ?? 0) - (typeIdx.get(d.edges[ib].mediaId) ?? 0) || ia - ib;
      upperPeers.sort(byMediaOrder);
      lowerPeers.sort(byMediaOrder);

      const U = upperPeers.length;
      const L = lowerPeers.length;
      const S = selfIndices.length;
      if (U > 0 && L === 0) {
        for (let k = 0; k < U; k++) {
          peerLeftY.set(`${upperPeers[k]}:${nodeKey}`, U === 1 ? n.y + 8 : n.y + 5 + (k * 6) / (U - 1));
        }
        const yMid = S === 1 ? n.y + 29 : n.y + 27.5;
        for (let idx = 0; idx < S; idx++) {
          const half = S === 1 ? 9 : 8.5 + (idx * 4) / (S - 1);
          selfLoopGeom.set(selfIndices[idx], {
            py: yMid - half,
            qy: yMid + half,
            yMid,
            yLo: S === 1 ? yMid - 2 : yMid - 9,
            yHi: S === 1 ? yMid + 2 : yMid + 9,
          });
        }
      } else if (U === 0 && L > 0) {
        for (let k = 0; k < L; k++) {
          peerLeftY.set(`${lowerPeers[k]}:${nodeKey}`, L === 1 ? n.y + 36 : n.y + 33 + (k * 6) / (L - 1));
        }
        const yMid = S === 1 ? n.y + 15 : n.y + 16.5;
        for (let idx = 0; idx < S; idx++) {
          const half = S === 1 ? 9 : 8.5 + (idx * 4) / (S - 1);
          selfLoopGeom.set(selfIndices[idx], {
            py: yMid - half,
            qy: yMid + half,
            yMid,
            yLo: S === 1 ? yMid - 2 : yMid - 9,
            yHi: S === 1 ? yMid + 2 : yMid + 9,
          });
        }
      } else if (U > 0 && L > 0) {
        for (let k = 0; k < U; k++) {
          peerLeftY.set(`${upperPeers[k]}:${nodeKey}`, U === 1 ? n.y + 6.5 : n.y + 4.5 + (k * 4) / (U - 1));
        }
        for (let k = 0; k < L; k++) {
          peerLeftY.set(`${lowerPeers[k]}:${nodeKey}`, L === 1 ? n.y + 37.5 : n.y + 35.5 + (k * 4) / (L - 1));
        }
        const yMid = nCy;
        for (let idx = 0; idx < S; idx++) {
          const half = S === 1 ? 9 : 8 + (idx * 3.5) / (S - 1);
          selfLoopGeom.set(selfIndices[idx], {
            py: yMid - half,
            qy: yMid + half,
            yMid,
            yLo: S === 1 ? yMid - 2 : yMid - 9,
            yHi: S === 1 ? yMid + 2 : yMid + 9,
          });
        }
      } else {
        const yMid = nCy;
        for (let idx = 0; idx < S; idx++) {
          const half = S === 1 ? 12 : 12 + (idx * 5) / (S - 1);
          selfLoopGeom.set(selfIndices[idx], {
            py: yMid - half,
            qy: yMid + half,
            yMid,
            yLo: S === 1 ? yMid - 5 : yMid - 9,
            yHi: S === 1 ? yMid + 5 : yMid + 9,
          });
        }
      }
    }
  }

  // 1. Route side-by-side S-elbow edges first.
  const minBracketLeftByNodeIdx = new Map<number, { lo: number; hi: number; left: number }[]>();
  for (const [bIdx, br] of brackets) {
    const be = d.edges[bIdx];
    const bna = byKey.get(be.a);
    const bnb = byKey.get(be.b);
    if (!bna || !bnb) continue;
    const lo = Math.min(bna.y, bnb.y);
    const hi = Math.max(bna.y + bna.h, bnb.y + bnb.h);
    const left = br.trunkX - traceBadgeLeftClearance(be.cables);
    for (let m = 0; m < br.memberNodeIndices.length; m++) {
      const ni = br.memberNodeIndices[m];
      let list = minBracketLeftByNodeIdx.get(ni);
      if (!list) {
        list = [];
        minBracketLeftByNodeIdx.set(ni, list);
      }
      list.push({ lo, hi, left });
    }
  }
  const nodeIndexMap = new Map<string, number>();
  for (let i = 0; i < d.nodes.length; i++) nodeIndexMap.set(d.nodes[i].key, i);

  for (let i = 0; i < d.edges.length; i++) {
    if (brackets.has(i)) continue;
    const e = d.edges[i];
    const na = byKey.get(e.a);
    const nb = byKey.get(e.b);
    if (!na || !nb) continue;
    const [p, q] = [na, nb].sort((m, n) => m.x - n.x || m.y - n.y || (m.key < n.key ? -1 : 1));
    const off = ((typeIdx.get(e.mediaId) ?? 0) - (types.length - 1) / 2) * parStep;
    const py = p.y + p.h / 2 + off;
    const qy = peerLeftY.get(`${i}:${q.key}`) ?? q.y + q.h / 2 + off;
    const mx = (p.x + p.w + q.x) / 2 + off;
    const pts = [
      { x: p.x + p.w, y: py },
      { x: mx, y: py },
      { x: mx, y: qy },
      { x: q.x, y: qy },
    ];
    let baseBranchX = q.x - G.rackPad - 18;
    const qIdx = nodeIndexMap.get(q.key);
    const qSpans = qIdx !== undefined ? minBracketLeftByNodeIdx.get(qIdx) : undefined;
    if (qSpans) {
      const eClear = traceBadgeLeftClearance(e.cables);
      for (let s = 0; s < qSpans.length; s++) {
        const sp = qSpans[s];
        if (qy + TRACE_BADGE_HEIGHT / 2 >= sp.lo && qy - TRACE_BADGE_HEIGHT / 2 <= sp.hi) {
          const cleared = sp.left - 4 - eClear;
          if (cleared < baseBranchX) baseBranchX = cleared;
        }
      }
      if (Math.abs(qy - py) < 20) {
        baseBranchX = Math.max(p.x + p.w + 4 + eClear, baseBranchX);
      }
    }
    const branchX = baseBranchX - e.index * 28;
    const branchBadge = makeLineBadge(branchX, qy, e.cables);
    let badge: TraceLineBadge;
    if (
      (branchBadge.rectX >= mx + 4 || Math.abs(qy - py) < 20) &&
      placedBadges.every((b) => !badgesCollide(branchBadge, b))
    ) {
      badge = branchBadge;
      placedBadges.push(badge);
    } else if (Math.abs(qy - py) >= 20) {
      const yTop = Math.min(py, qy);
      const yBot = Math.max(py, qy);
      const pad = Math.min(9, (yBot - yTop) / 2);
      badge = placeBadgeAlongY(mx, e.cables, (py + qy) / 2, yTop + pad, yBot - pad, placedBadges);
    } else {
      badge = branchBadge;
      placedBadges.push(badge);
    }
    routed[i] = { e, pts, badge };
  }

  // 2. Route bracket edges in lane order (innermost first) so vertical trunks and count badges never overlap.
  const bracketIndices = [...brackets.keys()].sort((ia, ib) => {
    const ba = brackets.get(ia)!;
    const bb = brackets.get(ib)!;
    return ba.lane - bb.lane || ia - ib;
  });
  for (let k = 0; k < bracketIndices.length; k++) {
    const i = bracketIndices[k];
    const br = brackets.get(i)!;
    const e = d.edges[i];
    const na = byKey.get(e.a);
    const nb = byKey.get(e.b);
    if (!na || !nb) continue;
    if (na.key === nb.key) {
      const sg = selfLoopGeom.get(i)!;
      const pts = [
        { x: na.x, y: sg.py },
        { x: br.trunkX, y: sg.py },
        { x: br.trunkX, y: sg.qy },
        { x: na.x, y: sg.qy },
      ];
      const yPref = e.of > 1 ? sg.yMid + (br.lane % 2 === 0 ? -9 : 9) : sg.yMid;
      const badge = placeBadgeAlongY(br.trunkX, e.cables, yPref, sg.yLo, sg.yHi, placedBadges);
      routed[i] = { e, pts, badge };
      continue;
    }
    const [p, q] = [na, nb].sort((m, n) => m.x - n.x || m.y - n.y || (m.key < n.key ? -1 : 1));
    const off = ((typeIdx.get(e.mediaId) ?? 0) - (types.length - 1) / 2) * parStep;
    const py = peerLeftY.get(`${i}:${p.key}`) ?? p.y + p.h / 2 + off;
    const qy = peerLeftY.get(`${i}:${q.key}`) ?? q.y + q.h / 2 + off;
    const pts = [
      { x: p.x, y: py },
      { x: br.trunkX, y: py },
      { x: br.trunkX, y: qy },
      { x: q.x, y: qy },
    ];
    const yTop = Math.min(py, qy);
    const yBot = Math.max(py, qy);
    const pad = Math.min(9, (yBot - yTop) / 2);
    const yLo = yTop + pad;
    const yHi = yBot - pad;
    const boxMidY = (p.y + p.h / 2 + q.y + q.h / 2) / 2;
    const yPref = e.of > 1 && yHi - yLo >= 18 ? boxMidY + (br.lane % 2 === 0 ? -9 : 9) : (py + qy) / 2;
    const badge = placeBadgeAlongY(br.trunkX, e.cables, yPref, yLo, yHi, placedBadges);
    routed[i] = { e, pts, badge };
  }

  return routed.filter((x): x is TraceRoutedLine => x !== undefined);
}

/**
 * A drawing with top-level blocks moved by their offsets (members — inner racks and device boxes — move with their
 * block), bracket lanes recomputed on the moved geometry, clamped so blocks, left-side bracket cable trunks, and
 * cable-count badges stay inside `x >= 4, y >= 4`, and with the right/bottom bounds grown to cover every block and badge.
 */
export function moveBlocks(d: TraceDrawing, offsets: Readonly<Record<string, { dx: number; dy: number }>>): TraceDrawing {
  const tops = d.racks.filter((r) => r.level === 0);
  if (!tops.length) return d;
  let hasAnyOffset = false;
  for (let i = 0; i < tops.length; i++) {
    const k = tops[i].key;
    if (Object.hasOwn(offsets, k)) {
      const o = offsets[k];
      if ((Number.isFinite(o.dx) && o.dx !== 0) || (Number.isFinite(o.dy) && o.dy !== 0)) {
        hasAnyOffset = true;
        break;
      }
    }
  }
  if (!hasAnyOffset) return d;

  const G = TRACE_GEOM;
  const inside = (b: { x: number; y: number; w: number; h: number }, t: TraceRackBox) =>
    b.x >= t.x - 0.5 && b.y >= t.y - 0.5 && b.x + b.w <= t.x + t.w + 0.5 && b.y + b.h <= t.y + t.h + 0.5;

  const dx = new Array<number>(tops.length);
  const dy = new Array<number>(tops.length);
  for (let i = 0; i < tops.length; i++) {
    const t = tops[i];
    const o = Object.hasOwn(offsets, t.key) ? offsets[t.key] : undefined;
    const rawDx = o && Number.isFinite(o.dx) ? o.dx : 0;
    const rawDy = o && Number.isFinite(o.dy) ? o.dy : 0;
    dx[i] = Math.max(TRACE_BOX_MIN_XY - t.x, rawDx);
    dy[i] = Math.max(TRACE_BOX_MIN_XY - t.y, rawDy);
  }

  const rackTopIdx = d.racks.map((r) => tops.findIndex((t) => inside(r, t)));
  const nodeTopIdx = d.nodes.map((n) => tops.findIndex((t) => inside(n, t)));

  if (d.edges.length > 0) {
    const nodeIdxByKey = new Map<string, number>();
    for (let i = 0; i < d.nodes.length; i++) nodeIdxByKey.set(d.nodes[i].key, i);
    const badgeClearances = d.edges.map((e) => traceBadgeLeftClearance(e.cables));

    for (let pass = 0; pass <= tops.length + 2; pass++) {
      let changed = false;
      const curRacks = d.racks.map((r, i) => {
        const ti = rackTopIdx[i];
        return ti < 0 ? r : { x: r.x + dx[ti], y: r.y + dy[ti], w: r.w, h: r.h };
      });
      const curNodes = d.nodes.map((n, i) => {
        const ti = nodeTopIdx[i];
        return ti < 0 ? n : { key: n.key, x: n.x + dx[ti], y: n.y + dy[ti], w: n.w, h: n.h };
      });
      const liveBrackets = planBracketEdges(curNodes, curRacks, d.edges);

      for (let i = 0; i < d.edges.length; i++) {
        const e = d.edges[i];
        const ia = nodeIdxByKey.get(e.a);
        const ib = nodeIdxByKey.get(e.b);
        if (ia === undefined || ib === undefined) continue;
        const badgeClearance = badgeClearances[i];
        const br = liveBrackets.get(i);
        if (br) {
          const deficit = TRACE_BOX_MIN_XY - (br.trunkX - badgeClearance);
          if (deficit > 0) {
            const minNodeX = TRACE_BOX_MIN_XY + G.rackPad + 12 + br.lane * G.lane + badgeClearance;
            let pushedAny = false;
            for (let m = 0; m < br.memberNodeIndices.length; m++) {
              const ni = br.memberNodeIndices[m];
              const ti = nodeTopIdx[ni];
              const liveX = d.nodes[ni].x + (ti >= 0 ? dx[ti] : 0);
              if (ti >= 0 && liveX < minNodeX) {
                dx[ti] += minNodeX - liveX;
                changed = true;
                pushedAny = true;
              }
            }
            if (!pushedAny) {
              for (let m = 0; m < br.memberNodeIndices.length; m++) {
                const ti = nodeTopIdx[br.memberNodeIndices[m]];
                if (ti >= 0) {
                  dx[ti] += deficit;
                  changed = true;
                }
              }
            }
          }
        } else {
          const na = curNodes[ia];
          const nb = curNodes[ib];
          const aFirst = na.x < nb.x || (na.x === nb.x && na.y <= nb.y);
          const qx = aFirst ? nb.x : na.x;
          const tq = nodeTopIdx[aFirst ? ib : ia];
          const minQx = TRACE_BOX_MIN_XY + G.rackPad + 18 + e.index * 28 + badgeClearance;
          if (qx < minQx && tq >= 0) {
            dx[tq] += minQx - qx;
            changed = true;
          }
        }
      }
      if (!changed) break;
    }
  }

  const racks = d.racks.map((r, i) => {
    const ti = rackTopIdx[i];
    if (ti < 0 || (dx[ti] === 0 && dy[ti] === 0)) return r;
    return { ...r, x: r.x + dx[ti], y: r.y + dy[ti] };
  });
  const nodes = d.nodes.map((n, i) => {
    const ti = nodeTopIdx[i];
    if (ti < 0 || (dx[ti] === 0 && dy[ti] === 0)) return n;
    return { ...n, x: n.x + dx[ti], y: n.y + dy[ti] };
  });
  const finalBrackets = planBracketEdges(nodes, racks, d.edges);
  const edges = d.edges.map((e, i) => {
    const nextLane = finalBrackets.get(i)?.lane;
    if (nextLane === e.lane) return e;
    if (nextLane === undefined) {
      const { lane: _drop, ...rest } = e;
      return rest;
    }
    return { ...e, lane: nextLane };
  });

  let right = d.width;
  let bottom = d.height;
  for (let i = 0; i < racks.length; i++) {
    const r = racks[i];
    if (r.x + r.w + G.margin > right) right = r.x + r.w + G.margin;
    if (r.y + r.h + G.margin > bottom) bottom = r.y + r.h + G.margin;
  }
  const prelim: TraceDrawing = { ...d, racks, nodes, edges, width: right, height: bottom };
  const lines = layoutTraceLines(prelim);
  for (let i = 0; i < lines.length; i++) {
    const b = lines[i].badge;
    if (b.rectX + b.width + G.margin > right) right = b.rectX + b.width + G.margin;
    if (b.rectY + b.height + G.margin > bottom) bottom = b.rectY + b.height + G.margin;
  }
  return right === prelim.width && bottom === prelim.height
    ? prelim
    : { ...prelim, width: Math.ceil(right), height: Math.ceil(bottom) };
}

/** Top-level block holding a box (a rack block, a group, or a device / summary node), for dragging. */
export function topBlockOf(d: TraceDrawing, b: { x: number; y: number; w: number; h: number }): TraceRackBox | undefined {
  return d.racks
    .filter((r) => r.level === 0)
    .find((t) => b.x >= t.x - 0.5 && b.y >= t.y - 0.5 && b.x + b.w <= t.x + t.w + 0.5 && b.y + b.h <= t.y + t.h + 0.5);
}
