import type { Library } from '../library/library';
import { isCoolingCategory, traitsOf } from '../device/categories';
import type { BreakoutProfile, DeviceDefinition, PortGroup } from '../device/types';
import { isUnmountedPlacement, unitSystemProblem } from '../design/placement';
import type { RackDesign } from '../design/types';
import type { CableEnd, CableMedia, OpticDefinition } from '../optics/types';
import { rackRole } from '../rack/types';
import { parseMode } from '../device/breakout';
import { resolvePort, type ResolvedPort } from '../device/port-settings';
import {
  cablesPerPort,
  compatibleCables,
  directAttachType,
  expectedCableGender,
  fiberTypeFor,
  isEnginePort,
  legsForReach,
  modeTotalGbps,
  opticFitsCage,
} from '../ports/optic-match';
import { formFactorSpec, heatSinkOf, moduleFits } from '../ports/form-factors';
import { isDirectAttach, isFiberShuffle } from '../optics/cable-types';
import { connectorsMate, defaultFibers, genderFits, isMultiFiber, matingGender, MODULE_FACE_GENDER } from '../optics/connectors';
import { pigtailFiberMismatch } from '../optics/factory';
import { fiberMap } from '../optics/fiber-map';
import { formatGbps } from '../units';
import { expandVirtualLink, expandVirtualLinks, type RawPortPair } from './expand';
import { analyzeGroupPartitions } from './partitions';
import {
  isSelfInstanceLink,
  keyVars,
  matchPoolPort,
  portNumber,
  type GroupPortCandidate,
  type Problem,
  type VEnd,
  type VGroup,
  type VLink,
  type VirtualTopo,
} from './virtual';

/** A topology port on its device type: the device port (cage) it sits in and the cage's breakout. */
export interface DevicePort {
  /** Device port, `<port group id>/<index>`: the data port of the name's number. */
  cage: string;
  /** Port group of the cage. */
  group: PortGroup;
  /** Breakout mode of the cage under the matched profile ("2x400G"). */
  mode: string;
  /** Effective optical reach under the matched profile (e.g. "2xDR4" or "SR8" on CPO/NPO engine ports). */
  reach?: string;
  /** Ways the cage is broken out, and the speed of each. */
  fanout: number;
  speedGbps: number;
}

/** A group's members as their device type, running the breakout profile that gives the group's ports. */
export interface GroupHardware {
  device?: DeviceDefinition;
  /** Breakout profile of the device type matched to the group's ports; none fits: undefined. */
  profile?: BreakoutProfile;
  /** Topology port name -> device port, under `profile`. */
  ports: Map<string, DevicePort>;
  problems: Problem[];
}

type DataPorts = { ref: string; group: PortGroup }[];

/** "x" or "x (and 3 more)". */
const firstOf = (xs: string[]) => `${xs[0]}${xs.length > 1 ? ` (and ${xs.length - 1} more)` : ''}`;

interface CachedDevicePorts {
  data: DataPorts;
  byGroupId: Map<string, PortGroup>;
}

const devicePortsCache = new WeakMap<DeviceDefinition, CachedDevicePorts>();

function getDevicePortsInfo(device: DeviceDefinition): CachedDevicePorts {
  let cached = devicePortsCache.get(device);
  if (!cached) {
    const data = device.ports
      .filter((g) => g.role === 'data')
      .flatMap((g) => Array.from({ length: g.count }, (_, i) => ({ ref: `${g.id}/${i + 1}`, group: g })));
    const byGroupId = new Map(device.ports.map((g) => [g.id, g]));
    cached = { data, byGroupId };
    devicePortsCache.set(device, cached);
  }
  return cached;
}

/** True when `design` uses an IT rack template (`rackRole(tpl.kind) === 'it'`), rather than a CDU, power, or chiller infrastructure template. */
export function isItRackDesign(lib: Library, design: RackDesign): boolean {
  const tpl = lib.racks.get(design.templateId);
  return Boolean(tpl && rackRole(tpl.kind) === 'it');
}

/** True when `d` is IT, network, optical-patch, or console equipment eligible for a topology `device_set_group` (excludes power-distribution, cooling, facility, and filler hardware). */
export function isTopoGroupDevice(d: DeviceDefinition): boolean {
  const traits = traitsOf(d.category);
  if (traits.suppliesPower || traits.filler || traits.facility || isCoolingCategory(d.category)) return false;
  return d.ports.some((p) => p.count > 0 && p.role !== 'outlet' && p.role !== 'inlet' && p.role !== 'laser');
}

/** A device type's data ports in front-panel order (its data port groups in order, each port in order). */
export function dataPorts(device: DeviceDefinition): DataPorts {
  return getDevicePortsInfo(device).data;
}

type DevicePoolPortResolution =
  | {
      readonly kind: 'resolved';
      readonly parsed: { prefix: string; n: number; lane?: number };
      readonly cage: { ref: string; group: PortGroup };
    }
  | { readonly kind: 'no-number' }
  | { readonly kind: 'no-such-port'; readonly parsed: { prefix: string; n: number; lane?: number } }
  | { readonly kind: 'ambiguous'; readonly candidates: readonly GroupPortCandidate[] };

function resolveDevicePoolPort(
  byGroupId: ReadonlyMap<string, PortGroup>,
  data: DataPorts,
  name: string,
): DevicePoolPortResolution {
  const matched = matchPoolPort(name, byGroupId);
  if (matched.kind === 'none') return { kind: 'no-number' };
  if (matched.kind === 'ambiguous') return { kind: 'ambiguous', candidates: matched.candidates };
  if (matched.kind === 'group') {
    const own = byGroupId.get(matched.groupId);
    const parsed = {
      prefix: matched.prefix,
      n: matched.n,
      ...(matched.lane !== undefined ? { lane: matched.lane } : {}),
    };
    if (own && matched.n >= 1 && matched.n <= own.count) {
      return { kind: 'resolved', parsed, cage: { ref: `${own.id}/${matched.n}`, group: own } };
    }
    return { kind: 'no-such-port', parsed };
  }
  const cage = data[matched.parsed.n - 1];
  return cage ? { kind: 'resolved', parsed: matched.parsed, cage } : { kind: 'no-such-port', parsed: matched.parsed };
}

function formatAmbiguousCandidate(c: GroupPortCandidate): string {
  return `${c.groupId}/${c.n}${c.lane !== undefined ? String.fromCharCode(97 + c.lane) : ''}`;
}

/**
 * The device port (cage) a pool port names: `<groupId><n>` or `<groupId>/<n>` -> port `n` of that port group
 * (including port group ids ending in a digit such as `qsfp281` or `fc21`); any other prefix -> the data port of that
 * number in front-panel order (`etp12b` -> the 12th). Undefined: no number, ambiguous, or no such port.
 */
export function cageOf(device: DeviceDefinition, data: DataPorts, name: string): { ref: string; group: PortGroup } | undefined {
  const res = resolveDevicePoolPort(getDevicePortsInfo(device).byGroupId, data, name);
  return res.kind === 'resolved' ? res.cage : undefined;
}

/** Port groups of the cages a pool's ports sit in. */
export function poolCageGroups(device: DeviceDefinition, g: VGroup, pool: string, data = dataPorts(device)): PortGroup[] {
  const { byGroupId } = getDevicePortsInfo(device);
  const out: PortGroup[] = [];
  const seen = new Set<PortGroup>();
  for (const n of g.poolNames[pool] ?? []) {
    const res = resolveDevicePoolPort(byGroupId, data, n);
    if (res.kind === 'resolved' && !seen.has(res.cage.group)) {
      seen.add(res.cage.group);
      out.push(res.cage.group);
    }
  }
  return out;
}

interface ParsedPoolPort {
  name: string;
  resolution: DevicePoolPortResolution;
  num: { prefix: string; n: number; lane?: number } | undefined;
  cage: { ref: string; group: PortGroup } | undefined;
}

/** Pool ports that name no device port (no number, ambiguous across port groups, or no port of that number). */
function numberProblems(
  device: DeviceDefinition,
  g: VGroup,
  data: DataPorts,
  parsedByPool: ReadonlyMap<string, readonly ParsedPoolPort[]>,
): Problem[] {
  const problems: Problem[] = [];
  for (const [pool] of Object.entries(g.poolNames)) {
    const entries = parsedByPool.get(pool) ?? [];
    const none: string[] = [];
    const past: string[] = [];
    const ambigNames: string[] = [];
    let firstAmbigRefs: string[] | undefined;
    for (const e of entries) {
      if (e.resolution.kind === 'no-number') none.push(e.name);
      else if (e.resolution.kind === 'ambiguous') {
        ambigNames.push(e.name);
        if (!firstAmbigRefs) firstAmbigRefs = e.resolution.candidates.map(formatAmbiguousCandidate);
      } else if (e.resolution.kind === 'no-such-port') past.push(e.name);
    }
    if (none.length) problems.push({ message: `group ${g.name}: pool ${pool} port ${firstOf(none)} has no port number` });
    if (ambigNames.length && firstAmbigRefs) {
      problems.push({
        message: `group ${g.name}: pool ${pool} port ${firstOf(ambigNames)} is ambiguous (matches ${firstAmbigRefs.join(' or ')}; use "/" such as ${firstAmbigRefs[0]})`,
      });
    }
    if (past.length) problems.push({ message: `group ${g.name}: pool ${pool} names ${firstOf(past)}, ${device.name} has no such port (${data.length} data ports)` });
  }
  return problems;
}

/** True when `o` is an external laser source module (`ELSFP` / `ELS`) rather than a data-port transceiver. */
export function isLaserSourceOptic(o: OpticDefinition): boolean {
  return o.formFactor === 'ELSFP' || o.reach === 'ELS';
}

/**
 * Maximum breakout port fanout `o` physically supports:
 * - `4`-lane parallel MPO interfaces (`DR4`, `PSM4`, `SR4`, `VR4`) expose `legs * 4` optical lanes unless `o` is a
 *   single-port `>= 800G` transceiver (`legs === 1 && o.speedGbps >= 800`, e.g. `800G DR4+`), which runs `1x`;
 * - all other interfaces (duplex WDM/coherent `FR*`, `LR*`, `ER*`, `ZR*`, `DR1`, `SR`, `LH`, `1000BASE-T`, and
 *   single-receptacle `DR8`/`SR8`/`VR8` MPO-16 trunks) expose one independent port per optical leg (`legs`).
 */
export function maxOpticBreakoutFanout(
  o: Pick<OpticDefinition, 'speedGbps' | 'reach' | 'fiberConnector'>,
): number {
  const rawConn = o.fiberConnector?.trim() ?? '';
  const multMatch = /^(\d+)x\s*(.+)$/i.exec(rawConn);
  const connCount = multMatch ? Math.max(1, Number(multMatch[1])) : 1;
  const connType = (multMatch ? multMatch[2] : rawConn).trim();
  const legs = Math.max(1, connCount, legsForReach(o.reach) ?? 1);
  const reachRest = o.reach.trim().replace(/^\d+x\s*/i, '');
  const baseToken = reachRest.split(/[\s-]/)[0].replace(/\+$/, '').toUpperCase();
  const isParallel4 =
    /^(DR4|PSM4|SR4|VR4)$/.test(baseToken) &&
    (!connType || isMultiFiber(connType));
  if (isParallel4 && (legs > 1 || o.speedGbps < 800)) {
    return legs * 4;
  }
  return legs;
}

/** True when transceiver `o` carries `mode` (both total cage bandwidth `>= modeTotalGbps(mode)` and breakout fanout). */
export function opticSupportsBreakoutMode(
  o: Pick<OpticDefinition, 'speedGbps' | 'reach' | 'fiberConnector'>,
  mode: string,
): boolean {
  const m = parseMode(mode);
  if (!m || m.speedGbps <= 0) return true;
  if (o.speedGbps < m.fanout * m.speedGbps) return false;
  if (m.fanout <= 1) return true;
  const maxFanout = maxOpticBreakoutFanout(o);
  return m.fanout <= maxFanout && maxFanout % m.fanout === 0;
}

/** True when `o` is a pluggable transceiver that physically fits every cage group in `poolCages`. */
function opticPhysicallyFitsPoolCages(o: OpticDefinition, poolCages: readonly PortGroup[]): boolean {
  if (isLaserSourceOptic(o) || pigtailFiberMismatch(o) || poolCages.length === 0) return false;
  for (const cg of poolCages) {
    if (
      isEnginePort(cg) ||
      formFactorSpec(cg.formFactor).kind !== 'cage' ||
      cg.role === 'laser' ||
      !moduleFits(cg.formFactor, o.formFactor) ||
      !opticFitsCage(cg, o) ||
      o.speedGbps > cg.speedGbps
    ) {
      return false;
    }
  }
  return true;
}

/** Optics set on a group's pools: known, fitting the cages, matching heat sink, and no faster than the cage. */
function poolOpticProblems(lib: Library, g: VGroup, device: DeviceDefinition | undefined, data: DataPorts): Problem[] {
  const problems: Problem[] = [];
  const say = (message: string) => problems.push({ message: `group ${g.name}: pool ${message}` });
  const cages = (pool: string) => (device && isTopoGroupDevice(device) ? poolCageGroups(device, g, pool, data) : []);
  for (const [pool, id] of Object.entries(g.poolOptics)) {
    const o = lib.optics.get(id);
    if (!o) { say(`${pool} optic "${id}" is not in Optics & Cables`); continue; }
    if (isLaserSourceOptic(o)) { say(`${pool}: ${o.name} is a laser source module, not a transceiver`); continue; }
    const fiberErr = pigtailFiberMismatch(o);
    if (fiberErr) say(`${pool}: ${o.name}: ${fiberErr.replace(/\.$/, '')}`);
    if (!device) continue;
    const poolCages = cages(pool);
    if (poolCages.length === 0) {
      say(`${pool}: ${o.name} cannot be used because pool ${pool} resolves no cages on ${device.name}`);
      continue;
    }
    for (const cg of poolCages) {
      if (isEnginePort(cg) || formFactorSpec(cg.formFactor).kind !== 'cage' || cg.role === 'laser') {
        say(`${pool}: ${o.name} does not fit the ${cg.formFactor} ports (not pluggable cages)`);
      } else if (!moduleFits(cg.formFactor, o.formFactor)) say(`${pool}: ${o.name} does not fit the ${cg.formFactor} cages`);
      else if (!opticFitsCage(cg, o)) say(`${pool}: ${o.name} is ${heatSinkOf(o)}, the ${cg.formFactor} cages ${heatSinkOf(cg)}`);
      else if (o.speedGbps > cg.speedGbps) say(`${pool}: ${o.name} is ${formatGbps(o.speedGbps)}, the ${cg.formFactor} cages ${formatGbps(cg.speedGbps)}`);
    }
  }
  return problems;
}

interface LinkSideInfo {
  readonly end: VEnd;
  readonly group: VGroup;
  readonly device?: DeviceDefinition;
  readonly cages: PortGroup[];
  readonly resolvedPorts: DevicePort[];
  readonly opticId?: string;
  readonly optic?: OpticDefinition;
  readonly poolOpticInvalid: boolean;
  readonly portsUnresolved: boolean;
  readonly poolPortsOverlap: boolean;
  readonly sharedCageOpticConflict?: { readonly pool: string; readonly cages: readonly string[] };
}

interface CachedGroupPoolInfo {
  readonly cages: PortGroup[];
  readonly resolvedPorts: DevicePort[];
  readonly portsUnresolved: boolean;
}

const groupPoolInfoCache = new WeakMap<VGroup, WeakMap<object, Map<string, CachedGroupPoolInfo>>>();
const NO_GHW_SENTINEL = {};

function buildLinkSide(lib: Library, end: VEnd, group: VGroup, ghw: GroupHardware | undefined): LinkSideInfo {
  const ghwKey: object = ghw ?? NO_GHW_SENTINEL;
  let byGhw = groupPoolInfoCache.get(group);
  if (!byGhw) {
    byGhw = new WeakMap();
    groupPoolInfoCache.set(group, byGhw);
  }
  let byPool = byGhw.get(ghwKey);
  if (!byPool) {
    byPool = new Map();
    byGhw.set(ghwKey, byPool);
  }
  let info = byPool.get(end.ports);
  if (!info) {
    const device = ghw?.device;
    const validDevice = Boolean(device && isTopoGroupDevice(device));
    const poolNames = group.poolNames[end.ports] ?? [];
    const cages = validDevice && device ? poolCageGroups(device, group, end.ports) : [];
    const resolvedPorts = poolNames
      .map((n) => ghw?.ports.get(n))
      .filter((p): p is DevicePort => !!p);
    const portsUnresolved =
      poolNames.length === 0 ||
      (Boolean(group.deviceType) && (!validDevice || resolvedPorts.length !== poolNames.length));
    info = { cages, resolvedPorts, portsUnresolved };
    byPool.set(end.ports, info);
  }
  const opticId = group.poolOptics[end.ports];
  const device = group.deviceType ? (ghw?.device ?? lib.devices.get(group.deviceType)) : undefined;
  const overlapState = resolveGroupPortOverlaps(lib, group, ghw, device);
  const poolPortsOverlap = overlapState.invalidPools.has(end.ports);
  const cageState = resolveGroupPoolCageState(lib, group, ghw, device);
  const inheritedOpticId = !opticId ? cageState.inheritedOpticByPool.get(end.ports) : undefined;
  const effectiveOpticId = opticId ?? inheritedOpticId;
  const optic = effectiveOpticId ? lib.optics.get(effectiveOpticId) : undefined;
  const poolOpticInvalid = Boolean(opticId && (!optic || !cageState.validOpticPools.has(end.ports)));
  let sharedCageOpticConflict: { readonly pool: string; readonly cages: readonly string[] } | undefined;
  if (!opticId && cageState.anyConfiguredOpticByCage.size > 0) {
    const refs =
      overlapState.nonCollidingCageRefsByPool.get(end.ports) ??
      resolvePoolHardwareInfo(lib, group, end.ports, device).cageRefs;
    let conflictPool: string | undefined;
    const sharedCages: string[] = [];
    for (let i = 0; i < refs.length; i++) {
      const owner = cageState.anyConfiguredOpticByCage.get(refs[i]);
      if (!owner || owner.pool === end.ports) continue;
      if (!conflictPool) conflictPool = owner.pool;
      if (owner.pool === conflictPool) sharedCages.push(refs[i]);
    }
    if (conflictPool && sharedCages.length > 0) {
      sharedCageOpticConflict = { pool: conflictPool, cages: sharedCages };
    }
  }
  return {
    end,
    group,
    device: ghw?.device,
    cages: info.cages,
    resolvedPorts: info.resolvedPorts,
    opticId,
    optic,
    poolOpticInvalid,
    portsUnresolved: info.portsUnresolved,
    poolPortsOverlap,
    ...(sharedCageOpticConflict ? { sharedCageOpticConflict } : {}),
  };
}

function endpointPoolProblem(linkName: string, side: LinkSideInfo): string | undefined {
  if (side.poolPortsOverlap) {
    return `${linkName}: ${side.group.name} ${side.end.ports} has overlapping or duplicate ports`;
  }
  if (side.poolOpticInvalid) {
    const label = side.optic ? side.optic.name : (side.opticId ?? '');
    return `${linkName}: ${label} is incompatible with ${side.group.name} ${side.end.ports}`;
  }
  if (side.portsUnresolved) {
    const onDev = side.group.deviceType ? ` on ${side.device?.name ?? side.group.deviceType}` : '';
    return `${linkName}: ${side.group.name} ${side.end.ports} ports do not resolve${onDev}`;
  }
  return undefined;
}

function isCopperPatchCable(c: CableMedia): boolean {
  return (
    c.type === 'other' &&
    formFactorSpec(c.ends.a.connector).kind === 'copper' &&
    formFactorSpec(c.ends.b.connector).kind === 'copper'
  );
}

function isDataCable(c: CableMedia): boolean {
  if (c.type === 'power') return false;
  if (c.type === 'other') return isCopperPatchCable(c);
  return true;
}

const compatCableIdsCache = new WeakMap<Library, WeakMap<PortGroup, Map<OpticDefinition | undefined, Set<string>>>>();

function getCompatibleCableIdSet(lib: Library, cg: PortGroup, optic?: OpticDefinition): Set<string> {
  let byCg = compatCableIdsCache.get(lib);
  if (!byCg) {
    byCg = new WeakMap();
    compatCableIdsCache.set(lib, byCg);
  }
  let byOptic = byCg.get(cg);
  if (!byOptic) {
    byOptic = new Map();
    byCg.set(cg, byOptic);
  }
  let ids = byOptic.get(optic);
  if (!ids) {
    ids = new Set(compatibleCables(lib, cg, optic).map((x) => x.id));
    byOptic.set(optic, ids);
  }
  return ids;
}

function dacEndProblem(linkName: string, c: CableMedia, cableEnd: CableEnd, side: LinkSideInfo): string | undefined {
  if (side.opticId) {
    return `${linkName}: ${c.name} plugs into the cage itself, so ${side.group.name} ${side.end.ports} takes no optic`;
  }
  if (side.sharedCageOpticConflict) {
    const { pool: otherPool, cages: sharedCages } = side.sharedCageOpticConflict;
    return `${linkName}: ${c.name} plugs into the cage itself, so ${side.group.name} ${otherPool} takes no optic on cage ${firstOf([...sharedCages])}`;
  }
  if (!side.device || !side.cages.length) return undefined;
  for (const cg of side.cages) {
    if (
      formFactorSpec(cg.formFactor).kind !== 'cage' ||
      isEnginePort(cg) ||
      cg.role === 'laser' ||
      !moduleFits(cg.formFactor, cableEnd.connector)
    ) {
      return `${linkName}: ${c.name} does not plug into the ${cg.formFactor} cages of ${side.group.name} ${side.end.ports}`;
    }
  }
  if (c.speedGbps) {
    const plugGbps = c.speedGbps / Math.max(1, cableEnd.count);
    if (side.resolvedPorts.length > 0) {
      const badPort = side.resolvedPorts.find((dp) => dp.mode !== '' && modeTotalGbps(dp.mode) !== plugGbps);
      if (badPort) {
        return `${linkName}: ${c.name} runs ${formatGbps(plugGbps)} per plug, ${side.group.name} ${side.end.ports} runs ${badPort.mode}`;
      }
    } else {
      const badCg = side.cages.find((cg) => cg.speedGbps > 0 && plugGbps > cg.speedGbps);
      if (badCg) {
        return `${linkName}: ${c.name} runs ${formatGbps(plugGbps)} per plug, ${side.group.name} ${side.end.ports} cages are ${formatGbps(badCg.speedGbps)}`;
      }
    }
  }
  return undefined;
}

function enginePortFiberType(dp: Pick<DevicePort, 'group' | 'reach'>): 'fiber-sm' | 'fiber-mm' | undefined {
  if (dp.reach) return fiberTypeFor(dp.reach);
  if (!dp.group.opticalEngine || !dp.group.reaches?.length) return undefined;
  const types = [...new Set(dp.group.reaches.map(fiberTypeFor).filter((t): t is 'fiber-sm' | 'fiber-mm' => !!t))];
  return types.length === 1 ? types[0] : undefined;
}

function patchEndProblem(
  lib: Library,
  linkName: string,
  c: CableMedia,
  cableEnd: CableEnd,
  side: LinkSideInfo,
): string | undefined {
  const copperPatch = isCopperPatchCable(c);
  if (side.optic) {
    if (copperPatch) {
      return `${linkName}: ${c.name} does not fit ${side.optic.name} on ${side.group.name} ${side.end.ports}`;
    }
    const conn = side.optic.fiberConnector.replace(/^\d+x\s*/i, '');
    if (!conn || !connectorsMate(cableEnd.connector, conn)) {
      return `${linkName}: ${c.name} does not fit ${side.optic.name} on ${side.group.name} ${side.end.ports}`;
    }
    const expGender = side.cages.length
      ? expectedCableGender(side.cages[0], side.optic)
      : side.optic.packaging === 'pigtail'
        ? matingGender(side.optic.pigtail?.gender)
        : isMultiFiber(conn)
          ? matingGender(MODULE_FACE_GENDER)
          : undefined;
    if (!genderFits(cableEnd.gender, expGender, cableEnd.connector)) {
      return `${linkName}: ${c.name} does not fit ${side.optic.name} on ${side.group.name} ${side.end.ports}`;
    }
    const reachFiber = fiberTypeFor(side.optic.reach);
    const pigtailFiber = side.optic.packaging === 'pigtail' ? side.optic.pigtail?.fiberType : undefined;
    if (
      c.type.startsWith('fiber') &&
      ((reachFiber && c.type !== reachFiber) || (pigtailFiber && c.type !== pigtailFiber))
    ) {
      return `${linkName}: ${c.name} does not fit ${side.optic.name} on ${side.group.name} ${side.end.ports}`;
    }
    for (const cg of side.cages) {
      if (!getCompatibleCableIdSet(lib, cg, side.optic).has(c.id)) {
        return `${linkName}: ${c.name} does not fit ${side.optic.name} on ${side.group.name} ${side.end.ports}`;
      }
    }
    return undefined;
  }

  if (side.cages.length > 0) {
    if (side.cages.every((cg) => formFactorSpec(cg.formFactor).kind === 'copper')) {
      const ok =
        copperPatch &&
        side.cages.every((cg) => connectorsMate(cableEnd.connector, cg.formFactor) && genderFits(cableEnd.gender, cg.cableGender, cableEnd.connector));
      return ok ? undefined : `${linkName}: ${c.name} does not fit ${side.group.name} ${side.end.ports}`;
    }
    if (side.cages.every((cg) => isEnginePort(cg))) {
      const fiberOk =
        !c.type.startsWith('fiber') ||
        side.resolvedPorts.every((dp) => {
          const reqFiber = enginePortFiberType(dp);
          return !reqFiber || c.type === reqFiber;
        });
      const ok =
        !copperPatch &&
        fiberOk &&
        side.cages.every(
          (cg) =>
            connectorsMate(cableEnd.connector, cg.formFactor) &&
            genderFits(cableEnd.gender, expectedCableGender(cg), cableEnd.connector) &&
            getCompatibleCableIdSet(lib, cg).has(c.id),
        );
      return ok ? undefined : `${linkName}: ${c.name} does not fit ${side.group.name} ${side.end.ports}`;
    }
  }

  return copperPatch
    ? `${linkName}: ${c.name} does not fit ${side.group.name} ${side.end.ports}`
    : `${linkName}: ${c.name} needs an optic in ${side.group.name} ${side.end.ports}`;
}

function isPassivePort(dp: Pick<DevicePort, 'group' | 'speedGbps'>): boolean {
  return dp.speedGbps === 0 && !dp.group.opticalEngine;
}

/**
 * Duplex optical lane capacity (`fibers / 2`) of one physical connector on a passive port
 * (`MMC-16` -> 8, `MPO-12` -> 6, `MPO-8` -> 4, `LC` -> 1; non-fiber passive port -> 1).
 */
function passiveReceptacleLanes(group: PortGroup): number {
  if (formFactorSpec(group.formFactor).kind !== 'fiber') return 1;
  const cpp = Math.max(1, group.connectorsPerPort ?? 1);
  const fibers =
    defaultFibers(group.formFactor) ??
    (group.lanes >= cpp ? Math.floor(group.lanes / cpp) : group.lanes);
  return fibers > 0 ? Math.max(1, Math.floor(fibers / 2)) : 1;
}

function resolvePortReceptacleSpec(
  poolPort: string,
  dp: DevicePort,
  optic: OpticDefinition | undefined,
  directAttach: boolean,
): { recIdx: number; lpr: number; physCount: number } {
  const laneIdx = portNumber(poolPort)?.lane ?? 0;
  if (isPassivePort(dp)) {
    return { recIdx: laneIdx, lpr: passiveReceptacleLanes(dp.group), physCount: 1 };
  }
  const r = directAttach ? 1 : cablesPerPort(dp.group, optic);
  const lpr = dp.fanout / r;
  const recIdx = lpr > 0 ? Math.floor(laneIdx / lpr) : 0;
  const physCount = lpr < 1 ? Math.max(1, Math.round(1 / lpr)) : 1;
  return { recIdx, lpr, physCount };
}

interface OrientedSideCapacity {
  readonly active?: number;
  readonly passiveMax?: number;
}

function sideOrientedCapacity(
  port: DevicePort | undefined,
  optic: OpticDefinition | undefined,
  cableEnd: CableEnd,
  directAttach: boolean,
): OrientedSideCapacity {
  if (!port) return {};
  if (isPassivePort(port)) {
    return { passiveMax: Math.max(1, cableEnd.count) * passiveReceptacleLanes(port.group) };
  }
  const r = directAttach ? 1 : cablesPerPort(port.group, optic);
  return { active: (cableEnd.count * port.fanout) / r };
}

function resolveOrientedLinksPerCable(
  cable: CableMedia,
  fromCap: OrientedSideCapacity,
  toCap: OrientedSideCapacity,
  fromEnd: CableEnd,
  toEnd: CableEnd,
): number {
  if (fromCap.active !== undefined && toCap.active !== undefined) {
    return Math.min(fromCap.active, toCap.active);
  }
  if (fromCap.active !== undefined) {
    return toCap.passiveMax !== undefined ? Math.min(fromCap.active, toCap.passiveMax) : fromCap.active;
  }
  if (toCap.active !== undefined) {
    return fromCap.passiveMax !== undefined ? Math.min(toCap.active, fromCap.passiveMax) : toCap.active;
  }
  if (fromCap.passiveMax !== undefined || toCap.passiveMax !== undefined) {
    const base = cablePlugInfo(cable).pairCount;
    return Math.min(base, fromCap.passiveMax ?? base, toCap.passiveMax ?? base);
  }
  return Math.max(1, Math.min(fromEnd.count, toEnd.count));
}

function orientedLinksPerCable(
  cable: CableMedia,
  sideA: LinkSideInfo,
  sideB: LinkSideInfo,
  fromEnd: CableEnd,
  toEnd: CableEnd,
  directAttach: boolean,
): number {
  return resolveOrientedLinksPerCable(
    cable,
    sideOrientedCapacity(sideA.resolvedPorts[0], sideA.optic, fromEnd, directAttach),
    sideOrientedCapacity(sideB.resolvedPorts[0], sideB.optic, toEnd, directAttach),
    fromEnd,
    toEnd,
  );
}

function linkSpeedProblem(
  link: VLink,
  ga: VGroup,
  gb: VGroup,
  hw: ReadonlyMap<string, GroupHardware>,
): string | undefined {
  const ha = hw.get(ga.name);
  const hb = hw.get(gb.name);
  const sa = ha ? poolSpeeds(ga, ha, link.from.ports) : [];
  const sb = hb ? poolSpeeds(gb, hb, link.to.ports) : [];
  if (sa.length && sb.length && !(sa.length === 1 && sb.length === 1 && sa[0] === sb[0])) {
    return `${link.name}: ${link.from.group} ${link.from.ports} runs ${sa.map(formatGbps).join('/')}, ${link.to.group} ${link.to.ports} ${sb.map(formatGbps).join('/')}`;
  }
  return undefined;
}

interface CablePlugInfo {
  readonly a: number;
  readonly b: number;
  /** Per-pair lane divisor applied to an `ends.a` receptacle's capacity (`1 / aDiv` per connected `ends.b` receptacle). */
  readonly aDiv: number;
  /** Per-pair lane divisor applied to an `ends.b` receptacle's capacity (`1 / bDiv` per connected `ends.a` receptacle). */
  readonly bDiv: number;
  /** Connected `(ends.a, ends.b)` connector pairs across one assembly of `cable`. */
  readonly pairCount: number;
}

const cablePlugCache = new WeakMap<CableMedia, CablePlugInfo>();

function cablePlugInfo(cable: CableMedia): CablePlugInfo {
  const cached = cablePlugCache.get(cable);
  if (cached) return cached;

  const aCount = Math.max(1, cable.ends.a.count);
  const bCount = Math.max(1, cable.ends.b.count);
  let a: number;
  let b: number;
  let pairCount: number;

  if (isDirectAttach(cable.type)) {
    a = aCount;
    b = bCount;
    pairCount = Math.max(1, Math.min(aCount, bCount));
  } else {
    const fm = fiberMap(cable);
    if (fm.links.length === 0) {
      if (isFiberShuffle(cable)) {
        a = aCount;
        b = bCount;
        pairCount = aCount * bCount;
      } else {
        const gcd = (x: number, y: number): number => (y === 0 ? x : gcd(y, x % y));
        const g = gcd(aCount, bCount);
        a = aCount / g;
        b = bCount / g;
        pairCount = Math.max(1, Math.min(aCount, bCount));
      }
    } else {
      let nonZeroPairs = 0;
      for (let i = 0; i < aCount; i++) {
        const row = fm.pairs[i] ?? [];
        for (let j = 0; j < bCount; j++) {
          if ((row[j] ?? 0) > 0) nonZeroPairs++;
        }
      }
      pairCount = Math.max(1, nonZeroPairs);
      const visitedA = new Uint8Array(aCount);
      const visitedB = new Uint8Array(bCount);
      let maxA = 1;
      let maxB = 1;
      for (let i = 0; i < aCount; i++) {
        if (visitedA[i]) continue;
        const hasEdge = fm.pairs[i]?.some((f) => f > 0) ?? false;
        if (!hasEdge) continue;
        let compA = 0;
        let compB = 0;
        const qA: number[] = [i];
        const qB: number[] = [];
        visitedA[i] = 1;
        while (qA.length > 0 || qB.length > 0) {
          while (qA.length > 0) {
            const u = qA.pop()!;
            compA++;
            const row = fm.pairs[u] ?? [];
            for (let v = 0; v < bCount; v++) {
              if (row[v] > 0 && !visitedB[v]) {
                visitedB[v] = 1;
                qB.push(v);
              }
            }
          }
          while (qB.length > 0) {
            const v = qB.pop()!;
            compB++;
            for (let u = 0; u < aCount; u++) {
              if ((fm.pairs[u]?.[v] ?? 0) > 0 && !visitedA[u]) {
                visitedA[u] = 1;
                qA.push(u);
              }
            }
          }
        }
        if (compA > maxA) maxA = compA;
        if (compB > maxB) maxB = compB;
      }
      a = maxA;
      b = maxB;
    }
  }

  let aDiv = b;
  let bDiv = a;
  if (!isDirectAttach(cable.type) && isFiberShuffle(cable)) {
    const fa = cable.ends.a.fibers ?? defaultFibers(cable.ends.a.connector) ?? 0;
    const fb = cable.ends.b.fibers ?? defaultFibers(cable.ends.b.connector) ?? 0;
    if (cable.ends.a.count > 0 && cable.ends.b.count > 0 && fa > 0 && fb > 0) {
      const group = Math.min(Math.floor(fa / cable.ends.b.count), Math.floor(fb / cable.ends.a.count));
      if (group <= 0) {
        aDiv = Number.POSITIVE_INFINITY;
        bDiv = Number.POSITIVE_INFINITY;
      } else if (connectorsMate(cable.ends.a.connector, cable.ends.b.connector)) {
        const d = Math.max(a, b);
        aDiv = d;
        bDiv = d;
      } else {
        aDiv = Math.max(b, Math.ceil(fa / group));
        bDiv = Math.max(a, Math.ceil(fb / group));
      }
    }
  }

  const res: CablePlugInfo = { a, b, aDiv, bDiv, pairCount };
  cablePlugCache.set(cable, res);
  return res;
}

/**
 * Connected plug-component dimensions `(a, b)` of `cable` in its native `ends.a -> ends.b` orientation:
 * - direct-attach (`DAC` / `AEC` / `AOC`): `(ends.a.count, ends.b.count)` (`1×1` straight, `1×K` / `K×1` breakout);
 * - optical cables (`fiberMap(cable).links.length > 0`): largest connected component `(A_c, B_c)` of `fiberMap(cable).pairs`
 *   (`1×1` for `1x1` patch and `NxN` straight trunks, `1×K` / `K×1` for breakouts and `N×(K·N)` breakout trunks, `A×B` for shuffles);
 * - copper patch cables without fiber lanes (`Cat6A`): `(1, 1)` for equal-count straight cables, else reduced ratio.
 */
export function cablePlugComponent(cable: CableMedia): { a: number; b: number } {
  const { a, b } = cablePlugInfo(cable);
  return { a, b };
}

export interface ReceptacleMultiPair {
  readonly lanes: number;
  readonly fromLanesPerReceptacle?: number;
  readonly toLanesPerReceptacle?: number;
}

const EMPTY_MULTI_PAIRS: readonly ReceptacleMultiPair[] = [];

export interface ReceptacleComponent {
  readonly uSize: number;
  readonly vSize: number;
  readonly uPhys?: number;
  readonly vPhys?: number;
  readonly links?: number;
  readonly minFromPairCap?: number;
  readonly minToPairCap?: number;
  readonly multiPairs: readonly ReceptacleMultiPair[];
}

export interface ComponentRun {
  readonly uPhys: number;
  readonly vPhys: number;
  readonly links: number;
  readonly repeat: number;
}

export interface LinkCableRunPlan {
  readonly sliceCount: number;
  readonly sliceRuns: readonly ComponentRun[];
}

/** Physical receptacle bipartite multigraph of an expanded `VLink`. */
export interface LinkReceptacleGraph {
  readonly usedFromReceptacles: number;
  readonly usedToReceptacles: number;
  readonly components: readonly ReceptacleComponent[];
  readonly runPlan?: LinkCableRunPlan;
}

const EMPTY_RECEPTACLE_GRAPH: LinkReceptacleGraph = {
  usedFromReceptacles: 0,
  usedToReceptacles: 0,
  components: [],
  runPlan: { sliceCount: 0, sliceRuns: [] },
};

function appendComponentRun(
  runs: ComponentRun[],
  uPhys: number,
  vPhys: number,
  links: number,
  repeat = 1,
): void {
  if (repeat <= 0) return;
  const last = runs[runs.length - 1];
  if (last && last.uPhys === uPhys && last.vPhys === vPhys && last.links === links) {
    runs[runs.length - 1] = { uPhys, vPhys, links, repeat: last.repeat + repeat };
  } else {
    runs.push({ uPhys, vPhys, links, repeat });
  }
}

function compressComponentRuns(comps: readonly ReceptacleComponent[]): ComponentRun[] {
  if (comps.length === 0) return [];
  if (comps.length === 1) {
    const c = comps[0];
    return [{ uPhys: c.uPhys ?? c.uSize, vPhys: c.vPhys ?? c.vSize, links: c.links ?? Math.max(c.uSize, c.vSize), repeat: 1 }];
  }
  const runs: ComponentRun[] = [];
  for (let i = 0; i < comps.length; i++) {
    const c = comps[i];
    appendComponentRun(runs, c.uPhys ?? c.uSize, c.vPhys ?? c.vSize, c.links ?? Math.max(c.uSize, c.vSize), 1);
  }
  return runs;
}

interface PoolReceptacleTable {
  readonly slotCount: number;
  readonly localCount: number;
  readonly slotToLocal: Int32Array;
  readonly localLpr: readonly (number | undefined)[];
  readonly localPhys: Int32Array;
  readonly portToLocal: Map<string, number>;
}

const poolReceptacleTableCache = new WeakMap<VGroup, WeakMap<object, Map<string, PoolReceptacleTable>>>();

function buildPoolReceptacleTable(
  group: VGroup,
  pool: string,
  optic: OpticDefinition | undefined,
  ghw: GroupHardware | undefined,
  directAttach: boolean,
): PoolReceptacleTable {
  const ghwKey: object = ghw ?? NO_GHW_SENTINEL;
  const cacheKey = `${pool}\u0000${directAttach ? '1' : `0:${optic?.id ?? ''}:${optic?.fiberConnector ?? ''}`}`;
  let byGhw = poolReceptacleTableCache.get(group);
  if (!byGhw) {
    byGhw = new WeakMap();
    poolReceptacleTableCache.set(group, byGhw);
  }
  let byKey = byGhw.get(ghwKey);
  if (!byKey) {
    byKey = new Map();
    byGhw.set(ghwKey, byKey);
  }
  const cached = byKey.get(cacheKey);
  if (cached) return cached;

  const names = group.poolNames[pool] ?? [];
  const slotToLocal = new Int32Array(names.length);
  const localKeyToId = new Map<string, number>();
  const localLpr: (number | undefined)[] = [];
  const localPhysArr: number[] = [];
  const portToLocal = new Map<string, number>();

  for (let at = 0; at < names.length; at++) {
    const poolPort = names[at];
    const dp = poolPort ? ghw?.ports.get(poolPort) : undefined;
    let localKey: string;
    let lpr: number | undefined;
    let physCount = 1;

    if (!dp) {
      localKey = `p\u0000${poolPort}`;
    } else {
      const spec = resolvePortReceptacleSpec(poolPort, dp, optic, directAttach);
      lpr = spec.lpr;
      localKey = `c\u0000${dp.cage}\u0000${spec.recIdx}`;
      physCount = spec.physCount;
    }

    let id = localKeyToId.get(localKey);
    if (id === undefined) {
      id = localLpr.length;
      localKeyToId.set(localKey, id);
      localLpr.push(lpr);
      localPhysArr.push(physCount);
    }
    slotToLocal[at] = id;
    if (!portToLocal.has(poolPort)) {
      portToLocal.set(poolPort, id);
    }
  }

  const table: PoolReceptacleTable = {
    slotCount: names.length,
    localCount: localLpr.length,
    slotToLocal,
    localLpr,
    localPhys: Int32Array.from(localPhysArr),
    portToLocal,
  };
  byKey.set(cacheKey, table);
  return table;
}

/**
 * Shared integer bipartite multigraph -> connected-components kernel used by both symmetry-quotient slices
 * and general raw-pair expansion.
 */
function buildComponentsFromIntPairs(
  pairsU: Int32Array | readonly number[],
  pairsV: Int32Array | readonly number[],
  edgeCount: number,
  uLprOf: (uKey: number) => number | undefined,
  uPhysOf: (uKey: number) => number,
  vLprOf: (vKey: number) => number | undefined,
  vPhysOf: (vKey: number) => number,
): LinkReceptacleGraph {
  if (edgeCount === 0) return EMPTY_RECEPTACLE_GRAPH;

  const uKeyToDense = new Map<number, number>();
  const vKeyToDense = new Map<number, number>();
  const uDenseLpr: (number | undefined)[] = [];
  const vDenseLpr: (number | undefined)[] = [];
  const uDensePhys: number[] = [];
  const vDensePhys: number[] = [];
  const uAdjTargets: number[][] = [];
  const uAdjLanes: number[][] = [];
  const uAdjIndexMaps: (Map<number, number> | undefined)[] = [];
  const vAdjTargets: number[][] = [];

  let usedFromReceptacles = 0;
  let usedToReceptacles = 0;

  for (let e = 0; e < edgeCount; e++) {
    const uKey = pairsU[e];
    const vKey = pairsV[e];

    let u = uKeyToDense.get(uKey);
    if (u === undefined) {
      u = uDenseLpr.length;
      uKeyToDense.set(uKey, u);
      uDenseLpr.push(uLprOf(uKey));
      const pU = uPhysOf(uKey);
      uDensePhys.push(pU);
      usedFromReceptacles += pU;
      uAdjTargets.push([]);
      uAdjLanes.push([]);
      uAdjIndexMaps.push(undefined);
    }

    let v = vKeyToDense.get(vKey);
    if (v === undefined) {
      v = vDenseLpr.length;
      vKeyToDense.set(vKey, v);
      vDenseLpr.push(vLprOf(vKey));
      const pV = vPhysOf(vKey);
      vDensePhys.push(pV);
      usedToReceptacles += pV;
      vAdjTargets.push([]);
    }

    const targets = uAdjTargets[u];
    const lanes = uAdjLanes[u];
    let idxMap = uAdjIndexMaps[u];
    const pos = idxMap ? (idxMap.get(v) ?? -1) : targets.indexOf(v);
    if (pos === -1) {
      const nextPos = targets.length;
      targets.push(v);
      lanes.push(1);
      vAdjTargets[v].push(u);
      if (idxMap) {
        idxMap.set(v, nextPos);
      } else if (targets.length === 16) {
        idxMap = new Map();
        for (let k = 0; k < targets.length; k++) idxMap.set(targets[k], k);
        uAdjIndexMaps[u] = idxMap;
      }
    } else {
      lanes[pos] += 1;
    }
  }

  const uTotal = uDenseLpr.length;
  const vTotal = vDenseLpr.length;
  const visitedU = new Uint8Array(uTotal);
  const visitedV = new Uint8Array(vTotal);
  const qU = new Int32Array(uTotal);
  const qV = new Int32Array(vTotal);
  const components: ReceptacleComponent[] = [];

  for (let uStart = 0; uStart < uTotal; uStart++) {
    if (visitedU[uStart]) continue;
    visitedU[uStart] = 1;
    let uHead = 0;
    let uTail = 0;
    let vHead = 0;
    let vTail = 0;
    qU[uTail++] = uStart;

    while (uHead < uTail || vHead < vTail) {
      while (uHead < uTail) {
        const u = qU[uHead++];
        const targets = uAdjTargets[u];
        for (let k = 0; k < targets.length; k++) {
          const v = targets[k];
          if (!visitedV[v]) {
            visitedV[v] = 1;
            qV[vTail++] = v;
          }
        }
      }
      while (vHead < vTail) {
        const v = qV[vHead++];
        const rev = vAdjTargets[v];
        for (let k = 0; k < rev.length; k++) {
          const u = rev[k];
          if (!visitedU[u]) {
            visitedU[u] = 1;
            qU[uTail++] = u;
          }
        }
      }
    }

    let multiPairs: ReceptacleMultiPair[] | undefined;
    let minFromPairCap: number | undefined;
    let minToPairCap: number | undefined;
    let uPhys = 0;
    let vPhys = 0;
    let links = 0;
    for (let idx = 0; idx < vTail; idx++) {
      vPhys += vDensePhys[qV[idx]];
    }
    for (let idx = 0; idx < uTail; idx++) {
      const u = qU[idx];
      const pU = uDensePhys[u];
      uPhys += pU;
      const fromLpr = uDenseLpr[u];
      const targets = uAdjTargets[u];
      const lanes = uAdjLanes[u];
      for (let k = 0; k < targets.length; k++) {
        const ln = lanes[k];
        links += ln;
        const v = targets[k];
        const toLpr = vDenseLpr[v];
        const pV = vDensePhys[v];
        const fromCap = fromLpr !== undefined ? fromLpr * pV : undefined;
        const toCap = toLpr !== undefined ? toLpr * pU : undefined;
        if (fromCap !== undefined && (minFromPairCap === undefined || fromCap < minFromPairCap)) {
          minFromPairCap = fromCap;
        }
        if (toCap !== undefined && (minToPairCap === undefined || toCap < minToPairCap)) {
          minToPairCap = toCap;
        }
        if (ln > 1) {
          multiPairs ??= [];
          multiPairs.push({
            lanes: ln,
            fromLanesPerReceptacle: fromCap,
            toLanesPerReceptacle: toCap,
          });
        }
      }
    }
    components.push({
      uSize: uTail,
      vSize: vTail,
      uPhys,
      vPhys,
      links,
      ...(minFromPairCap !== undefined ? { minFromPairCap } : {}),
      ...(minToPairCap !== undefined ? { minToPairCap } : {}),
      multiPairs: multiPairs ?? EMPTY_MULTI_PAIRS,
    });
  }

  return {
    usedFromReceptacles,
    usedToReceptacles,
    components,
    runPlan: { sliceCount: components.length > 0 ? 1 : 0, sliceRuns: compressComponentRuns(components) },
  };
}

export function componentShapeKey(c: ReceptacleComponent): string {
  const base = `${c.uSize}x${c.vSize}:${c.minFromPairCap ?? ''}:${c.minToPairCap ?? ''}`;
  if (c.multiPairs.length === 0) return base;
  const mp = c.multiPairs
    .map((m) => `${m.lanes}:${m.fromLanesPerReceptacle ?? ''}:${m.toLanesPerReceptacle ?? ''}`)
    .join(',');
  return `${base}|${mp}`;
}

function dedupComponentShapes(comps: readonly ReceptacleComponent[]): ReceptacleComponent[] {
  const out: ReceptacleComponent[] = [];
  const seen = new Set<string>();
  for (const c of comps) {
    const k = componentShapeKey(c);
    if (!seen.has(k)) {
      seen.add(k);
      out.push(c);
    }
  }
  return out;
}

type UniformLinkPlan =
  | {
      kind: 'inter';
      sliceCount: number;
      sFrom: number;
      sTo: number;
      curA: number;
      curB: number;
      pattern: 'mesh' | 'round-robin';
      perPair: number;
    }
  | {
      kind: 'intra';
      sliceCount: number;
      sInst: number;
      curA: number;
      curB: number;
      samePool: boolean;
      pattern: 'mesh' | 'round-robin';
      perPair: number;
    };

interface UniformEndSpec {
  instanceCount: number;
  instanceSize: number;
  literals: string[];
  counts: number[];
}

function parseUniformEndSpec(g: VGroup, keyTemplate: string | undefined): UniformEndSpec | undefined {
  const model = analyzeGroupPartitions(g);
  if (!model || !model.allEqual) return undefined;
  if (!keyTemplate) {
    return { instanceCount: 1, instanceSize: g.count, literals: [''], counts: [] };
  }
  const vars = keyVars(keyTemplate);
  if (!vars.length) return undefined;
  const seen = new Set<string>();
  const counts: number[] = [];
  for (const vName of vars) {
    if (seen.has(vName) || vName.endsWith('.index')) return undefined;
    const ap = model.byKey.get(vName);
    if (!ap) return undefined;
    seen.add(vName);
    counts.push(ap.count);
  }
  if (!model.areOnSingleChain(vars)) return undefined;
  const literals = keyTemplate.split(/\$\{[\w.-]+\}/);
  if (literals.length !== vars.length + 1) return undefined;
  // Adjacent numeric variables must have at least one non-digit separator to prevent key collisions (`1`+`12` vs `11`+`2`).
  for (let i = 1; i < literals.length - 1; i++) {
    if (!/\D/.test(literals[i])) return undefined;
  }
  const instanceCount = counts.reduce((acc, c) => acc * c, 1);
  if (instanceCount <= 0 || g.count % instanceCount !== 0) return undefined;
  return { instanceCount, instanceSize: g.count / instanceCount, literals, counts };
}

interface TopologyLinkPlans {
  plans: (UniformLinkPlan | undefined)[];
  uniformPoolCursorAtStep: Map<string, number>[];
}

const topoLinkPlanCache = new WeakMap<VirtualTopo, TopologyLinkPlans>();

function computeTopologyLinkPlans(v: VirtualTopo): TopologyLinkPlans {
  let cached = topoLinkPlanCache.get(v);
  if (cached) return cached;

  const byName = new Map(v.groups.map((g) => [g.name, g]));
  // Pool cursor state: number >= 0 when all members of `group` have identical cursor on `pool`; -1 when non-uniform.
  const poolCursors = new Map<string, number>();
  const getCursor = (groupName: string, pool: string): number => poolCursors.get(`${groupName}\u0000${pool}`) ?? 0;
  const setCursor = (groupName: string, pool: string, val: number): void => {
    poolCursors.set(`${groupName}\u0000${pool}`, val);
  };

  const plans: (UniformLinkPlan | undefined)[] = [];
  const uniformPoolCursorAtStep: Map<string, number>[] = [];

  for (const link of v.links) {
    uniformPoolCursorAtStep.push(new Map(poolCursors));
    const ga = byName.get(link.from.group);
    const gb = byName.get(link.to.group);
    if (!ga || !gb || link.perPair <= 0 || !Number.isInteger(link.perPair)) {
      plans.push(undefined);
      continue;
    }

    const plan = tryBuildSingleUniformPlan(ga, gb, link, getCursor, setCursor);
    plans.push(plan);
  }

  cached = { plans, uniformPoolCursorAtStep };
  topoLinkPlanCache.set(v, cached);
  return cached;
}

function tryBuildSingleUniformPlan(
  ga: VGroup,
  gb: VGroup,
  link: VLink,
  getCursor: (groupName: string, pool: string) => number,
  setCursor: (groupName: string, pool: string, val: number) => void,
): UniformLinkPlan | undefined {
  const poolKeyA = link.from.ports;
  const poolKeyB = link.to.ports;
  const curA = getCursor(ga.name, poolKeyA);
  const curB = getCursor(gb.name, poolKeyB);
  const pCountA = (ga.poolNames[poolKeyA] ?? []).length;
  const pCountB = (gb.poolNames[poolKeyB] ?? []).length;

  const markDirty = (): undefined => {
    setCursor(ga.name, poolKeyA, -1);
    setCursor(gb.name, poolKeyB, -1);
    return undefined;
  };

  if (curA < 0 || curB < 0) return markDirty();
  if (Object.keys(link.from.filters).length > 0 || Object.keys(link.to.filters).length > 0 || link.map.length > 0) {
    return markDirty();
  }

  const fromSpec = parseUniformEndSpec(ga, link.from.key);
  const toSpec = parseUniformEndSpec(gb, link.to.key);
  if (!fromSpec || !toSpec) return markDirty();

  const perPair = link.perPair;

  // Intra-group self-instance link (`mesh` or `round-robin` ring inside each instance).
  if (ga.name === gb.name) {
    if (!isSelfInstanceLink(link) || fromSpec.instanceSize <= 256) {
      if (!isSelfInstanceLink(link)) return markDirty();
    } else {
      return markDirty();
    }
    const sInst = fromSpec.instanceSize;
    const samePool = poolKeyA === poolKeyB;
    if (sInst <= 1) {
      return {
        kind: 'intra',
        sliceCount: 0,
        sInst,
        curA,
        curB,
        samePool,
        pattern: link.pattern,
        perPair,
      };
    }
    const endsPerDev = link.pattern === 'mesh' ? (sInst - 1) * perPair : perPair;
    if (samePool) {
      if (curA + 2 * endsPerDev > pCountA) return markDirty();
      setCursor(ga.name, poolKeyA, curA + 2 * endsPerDev);
    } else {
      if (curA + endsPerDev > pCountA || curB + endsPerDev > pCountB) return markDirty();
      setCursor(ga.name, poolKeyA, curA + endsPerDev);
      setCursor(gb.name, poolKeyB, curB + endsPerDev);
    }
    return {
      kind: 'intra',
      sliceCount: fromSpec.instanceCount,
      sInst,
      curA,
      curB,
      samePool,
      pattern: link.pattern,
      perPair,
    };
  }

  // Inter-group link (`ga.name !== gb.name`).
  let sliceCount: number;
  let sFrom: number;
  let sTo: number;
  let allFromMatched: boolean;
  let allToMatched: boolean;

  if (!link.from.key && !link.to.key) {
    sliceCount = 1;
    sFrom = ga.count;
    sTo = gb.count;
    allFromMatched = true;
    allToMatched = true;
  } else if (link.from.key && !link.to.key) {
    sliceCount = 1;
    sFrom = ga.count;
    sTo = gb.count;
    allFromMatched = true;
    allToMatched = true;
  } else if (!link.from.key && link.to.key) {
    if (link.pattern === 'mesh') {
      sliceCount = 1;
      sFrom = ga.count;
      sTo = gb.count;
      allFromMatched = true;
      allToMatched = true;
    } else {
      return markDirty();
    }
  } else {
    // Both `link.from.key` and `link.to.key` are set.
    if (
      fromSpec.literals.length !== toSpec.literals.length ||
      !fromSpec.literals.every((lit, idx) => lit === toSpec.literals[idx])
    ) {
      return markDirty();
    }
    sliceCount = 1;
    for (let i = 0; i < fromSpec.counts.length; i++) {
      sliceCount *= Math.min(fromSpec.counts[i], toSpec.counts[i]);
    }
    sFrom = fromSpec.instanceSize;
    sTo = toSpec.instanceSize;
    allFromMatched = sliceCount === fromSpec.instanceCount;
    allToMatched = sliceCount === toSpec.instanceCount;
  }

  if (sliceCount <= 0 || sFrom <= 0 || sTo <= 0) {
    return { kind: 'inter', sliceCount: 0, sFrom: 0, sTo: 0, curA, curB, pattern: link.pattern, perPair };
  }

  const deltaFrom = link.pattern === 'mesh' ? sTo * perPair : perPair;
  const q = Math.floor(sFrom / sTo);
  const rem = sFrom % sTo;
  const maxDeltaTo = link.pattern === 'mesh' ? sFrom * perPair : (q + (rem > 0 ? 1 : 0)) * perPair;
  const exactUniformTo = link.pattern === 'mesh' || rem === 0;

  if (curA + deltaFrom > pCountA || curB + maxDeltaTo > pCountB) {
    return markDirty();
  }

  setCursor(ga.name, poolKeyA, allFromMatched ? curA + deltaFrom : -1);
  setCursor(gb.name, poolKeyB, allToMatched && exactUniformTo ? curB + maxDeltaTo : -1);

  return {
    kind: 'inter',
    sliceCount,
    sFrom,
    sTo,
    curA,
    curB,
    pattern: link.pattern,
    perPair,
  };
}

function partitionIndicesBySharedReceptacles(
  memberCount: number,
  perPair: number,
  startCursor: number,
  table: PoolReceptacleTable,
): number[][] {
  const parent = new Int32Array(memberCount);
  for (let i = 0; i < memberCount; i++) parent[i] = i;
  const find = (x: number): number => {
    let r = x;
    while (parent[r] !== r) r = parent[r];
    let c = x;
    while (c !== r) {
      const nxt = parent[c];
      parent[c] = r;
      c = nxt;
    }
    return r;
  };
  const owner = new Int32Array(table.localCount).fill(-1);
  for (let i = 0; i < memberCount; i++) {
    const base = startCursor + i * perPair;
    for (let k = 0; k < perPair; k++) {
      const r = table.slotToLocal[base + k];
      const prev = owner[r];
      if (prev === -1) {
        owner[r] = i;
      } else {
        const ra = find(prev);
        const rb = find(i);
        if (ra !== rb) {
          if (ra < rb) parent[rb] = ra;
          else parent[ra] = rb;
        }
      }
    }
  }

  const buckets = new Map<number, number[]>();
  for (let i = 0; i < memberCount; i++) {
    const root = find(i);
    const list = buckets.get(root);
    if (list) list.push(i);
    else buckets.set(root, [i]);
  }
  return [...buckets.values()];
}

function uniqueBlockRepresentatives(
  blocks: readonly number[][],
  perPair: number,
  startCursor: number,
  table: PoolReceptacleTable,
): { reps: number[][]; repOfBlock: number[] } {
  const reps: number[][] = [];
  const sigToRep = new Map<string, number>();
  const repOfBlock: number[] = new Array(blocks.length);
  for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
    const blk = blocks[bIdx];
    let sig: string;
    if (blk.length === 1 && perPair === 1) {
      const r = table.slotToLocal[startCursor + blk[0]];
      sig = `0:${table.localLpr[r] ?? ''}:${table.localPhys[r]}`;
    } else {
      const relabel = new Map<number, number>();
      const parts: string[] = [];
      for (let idx = 0; idx < blk.length; idx++) {
        const m = blk[idx];
        const base = startCursor + m * perPair;
        for (let k = 0; k < perPair; k++) {
          const r = table.slotToLocal[base + k];
          let norm = relabel.get(r);
          if (norm === undefined) {
            norm = relabel.size;
            relabel.set(r, norm);
          }
          parts.push(`${norm}:${table.localLpr[r] ?? ''}:${table.localPhys[r]}`);
        }
        parts.push('|');
      }
      sig = parts.join(',');
    }
    let repIdx = sigToRep.get(sig);
    if (repIdx === undefined) {
      repIdx = reps.length;
      sigToRep.set(sig, repIdx);
      reps.push(blk);
    }
    repOfBlock[bIdx] = repIdx;
  }
  return { reps, repOfBlock };
}

function collapseIndexRuns(indices: readonly number[]): { rep: number; count: number }[] {
  const out: { rep: number; count: number }[] = [];
  for (let i = 0; i < indices.length; i++) {
    const rep = indices[i];
    const last = out[out.length - 1];
    if (last && last.rep === rep) {
      out[out.length - 1] = { rep, count: last.count + 1 };
    } else {
      out.push({ rep, count: 1 });
    }
  }
  return out;
}

function evalRoundRobinStar(
  tableA: PoolReceptacleTable,
  curA: number,
  tableB: PoolReceptacleTable,
  curB: number,
  fromCount: number,
  perPair: number,
): LinkReceptacleGraph {
  const edgeCount = fromCount * perPair;
  if (edgeCount === 0) return EMPTY_RECEPTACLE_GRAPH;
  const pairsU = new Int32Array(edgeCount);
  const pairsV = new Int32Array(edgeCount);
  const rCountA = Math.max(1, tableA.localCount);
  let e = 0;
  for (let i = 0; i < fromCount; i++) {
    for (let k = 0; k < perPair; k++) {
      const rA = tableA.slotToLocal[curA + k];
      const rB = tableB.slotToLocal[curB + e];
      pairsU[e] = i * rCountA + rA;
      pairsV[e] = rB;
      e++;
    }
  }
  return buildComponentsFromIntPairs(
    pairsU,
    pairsV,
    edgeCount,
    (uKey) => tableA.localLpr[uKey % rCountA],
    (uKey) => tableA.localPhys[uKey % rCountA],
    (vKey) => tableB.localLpr[vKey],
    (vKey) => tableB.localPhys[vKey],
  );
}

function evaluateUniformLinkPlan(
  plan: UniformLinkPlan,
  tableA: PoolReceptacleTable,
  tableB: PoolReceptacleTable,
): LinkReceptacleGraph {
  if (plan.sliceCount <= 0) return EMPTY_RECEPTACLE_GRAPH;

  if (plan.kind === 'intra') {
    const { sliceCount, sInst, curA, curB, samePool, pattern, perPair } = plan;
    if (sInst <= 1) return EMPTY_RECEPTACLE_GRAPH;
    const pairCount = pattern === 'mesh' ? (sInst * (sInst - 1)) / 2 : sInst;
    const edgeCount = pairCount * perPair;
    const pairsU = new Int32Array(edgeCount);
    const pairsV = new Int32Array(edgeCount);
    const curFrom = new Int32Array(sInst).fill(curA);
    const curTo = samePool ? curFrom : new Int32Array(sInst).fill(curB);
    const rCountA = Math.max(1, tableA.localCount);
    const rCountB = Math.max(1, tableB.localCount);
    let e = 0;

    if (pattern === 'mesh') {
      for (let i = 0; i < sInst; i++) {
        for (let j = i + 1; j < sInst; j++) {
          for (let k = 0; k < perPair; k++) {
            const rA = tableA.slotToLocal[curFrom[i]++];
            const rB = tableB.slotToLocal[curTo[j]++];
            pairsU[e] = i * rCountA + rA;
            pairsV[e] = j * rCountB + rB;
            e++;
          }
        }
      }
    } else {
      for (let i = 0; i < sInst; i++) {
        const j = (i + 1) % sInst;
        for (let k = 0; k < perPair; k++) {
          const rA = tableA.slotToLocal[curFrom[i]++];
          const rB = tableB.slotToLocal[curTo[j]++];
          pairsU[e] = i * rCountA + rA;
          pairsV[e] = j * rCountB + rB;
          e++;
        }
      }
    }

    const single = buildComponentsFromIntPairs(
      pairsU,
      pairsV,
      edgeCount,
      (uKey) => tableA.localLpr[uKey % rCountA],
      (uKey) => tableA.localPhys[uKey % rCountA],
      (vKey) => tableB.localLpr[vKey % rCountB],
      (vKey) => tableB.localPhys[vKey % rCountB],
    );
    return {
      usedFromReceptacles: sliceCount * single.usedFromReceptacles,
      usedToReceptacles: sliceCount * single.usedToReceptacles,
      components: single.components,
      runPlan: { sliceCount, sliceRuns: single.runPlan?.sliceRuns ?? [] },
    };
  }

  const { sliceCount, sFrom, sTo, curA, curB, pattern, perPair } = plan;
  if (sFrom <= 0 || sTo <= 0) return EMPTY_RECEPTACLE_GRAPH;

  if (pattern === 'round-robin') {
    const q = Math.floor(sFrom / sTo);
    const rem = sFrom % sTo;
    const starHi = rem > 0 ? evalRoundRobinStar(tableA, curA, tableB, curB, q + 1, perPair) : undefined;
    const starLo = q > 0 && sTo > rem ? evalRoundRobinStar(tableA, curA, tableB, curB, q, perPair) : undefined;
    const usedFromPerSlice =
      rem * (starHi?.usedFromReceptacles ?? 0) + (sTo - rem) * (starLo?.usedFromReceptacles ?? 0);
    const usedToPerSlice =
      rem * (starHi?.usedToReceptacles ?? 0) + (sTo - rem) * (starLo?.usedToReceptacles ?? 0);
    const hiComps = starHi?.components ?? [];
    const loComps = starLo?.components ?? [];
    const maxComps = Math.max(hiComps.length, loComps.length);
    const sliceRuns: ComponentRun[] = [];
    for (let idx = 0; idx < maxComps; idx++) {
      if (idx < hiComps.length) {
        const c = hiComps[idx];
        appendComponentRun(sliceRuns, c.uPhys ?? c.uSize, c.vPhys ?? c.vSize, c.links ?? 1, rem);
      }
      if (idx < loComps.length) {
        const c = loComps[idx];
        appendComponentRun(sliceRuns, c.uPhys ?? c.uSize, c.vPhys ?? c.vSize, c.links ?? 1, sTo - rem);
      }
    }
    const components = dedupComponentShapes([...hiComps, ...loComps]);
    return {
      usedFromReceptacles: sliceCount * usedFromPerSlice,
      usedToReceptacles: sliceCount * usedToPerSlice,
      components,
      runPlan: { sliceCount, sliceRuns },
    };
  }

  // Uniform inter-group `mesh`: exact `I_block × J_block` symmetry quotient.
  const seenA = new Uint8Array(tableA.localCount);
  let physOneA = 0;
  const endA = curA + sTo * perPair;
  for (let at = curA; at < endA; at++) {
    const r = tableA.slotToLocal[at];
    if (!seenA[r]) {
      seenA[r] = 1;
      physOneA += tableA.localPhys[r];
    }
  }

  const seenB = new Uint8Array(tableB.localCount);
  let physOneB = 0;
  const endB = curB + sFrom * perPair;
  for (let at = curB; at < endB; at++) {
    const r = tableB.slotToLocal[at];
    if (!seenB[r]) {
      seenB[r] = 1;
      physOneB += tableB.localPhys[r];
    }
  }

  const iBlocks = partitionIndicesBySharedReceptacles(sFrom, perPair, curB, tableB);
  const jBlocks = partitionIndicesBySharedReceptacles(sTo, perPair, curA, tableA);
  const { reps: iReps, repOfBlock: repOfI } = uniqueBlockRepresentatives(iBlocks, perPair, curB, tableB);
  const { reps: jReps, repOfBlock: repOfJ } = uniqueBlockRepresentatives(jBlocks, perPair, curA, tableA);

  const rCountA = Math.max(1, tableA.localCount);
  const rCountB = Math.max(1, tableB.localCount);
  const allComps: ReceptacleComponent[] = [];
  const cellRuns: ComponentRun[][][] = Array.from({ length: iReps.length }, () => new Array(jReps.length));

  for (let ri = 0; ri < iReps.length; ri++) {
    const iBlk = iReps[ri];
    for (let rj = 0; rj < jReps.length; rj++) {
      const jBlk = jReps[rj];
      const edgeCount = iBlk.length * jBlk.length * perPair;
      const pairsU = new Int32Array(edgeCount);
      const pairsV = new Int32Array(edgeCount);
      let e = 0;
      for (let ii = 0; ii < iBlk.length; ii++) {
        const i = iBlk[ii];
        for (let jj = 0; jj < jBlk.length; jj++) {
          const j = jBlk[jj];
          for (let k = 0; k < perPair; k++) {
            const rA = tableA.slotToLocal[curA + j * perPair + k];
            const rB = tableB.slotToLocal[curB + i * perPair + k];
            pairsU[e] = ii * rCountA + rA;
            pairsV[e] = jj * rCountB + rB;
            e++;
          }
        }
      }
      const cellGraph = buildComponentsFromIntPairs(
        pairsU,
        pairsV,
        edgeCount,
        (uKey) => tableA.localLpr[uKey % rCountA],
        (uKey) => tableA.localPhys[uKey % rCountA],
        (vKey) => tableB.localLpr[vKey % rCountB],
        (vKey) => tableB.localPhys[vKey % rCountB],
      );
      cellRuns[ri][rj] = [...(cellGraph.runPlan?.sliceRuns ?? [])];
      for (const c of cellGraph.components) allComps.push(c);
    }
  }

  const iRepRuns = collapseIndexRuns(repOfI);
  const jRepRuns = collapseIndexRuns(repOfJ);
  const sliceRuns: ComponentRun[] = [];
  for (let irIdx = 0; irIdx < iRepRuns.length; irIdx++) {
    const ir = iRepRuns[irIdx];
    const rowSingleRun = jRepRuns.length === 1 && cellRuns[ir.rep][jRepRuns[0].rep].length === 1;
    if (rowSingleRun) {
      const jr = jRepRuns[0];
      const cr = cellRuns[ir.rep][jr.rep][0];
      appendComponentRun(sliceRuns, cr.uPhys, cr.vPhys, cr.links, ir.count * jr.count * cr.repeat);
    } else {
      for (let rep = 0; rep < ir.count; rep++) {
        for (let jrIdx = 0; jrIdx < jRepRuns.length; jrIdx++) {
          const jr = jRepRuns[jrIdx];
          const crs = cellRuns[ir.rep][jr.rep];
          if (crs.length === 1) {
            const cr = crs[0];
            appendComponentRun(sliceRuns, cr.uPhys, cr.vPhys, cr.links, jr.count * cr.repeat);
          } else {
            for (let jRep = 0; jRep < jr.count; jRep++) {
              for (let cIdx = 0; cIdx < crs.length; cIdx++) {
                const cr = crs[cIdx];
                appendComponentRun(sliceRuns, cr.uPhys, cr.vPhys, cr.links, cr.repeat);
              }
            }
          }
        }
      }
    }
  }

  return {
    usedFromReceptacles: sliceCount * sFrom * physOneA,
    usedToReceptacles: sliceCount * sTo * physOneB,
    components: dedupComponentShapes(allComps),
    runPlan: { sliceCount, sliceRuns },
  };
}

interface EncodedRawPairs {
  readonly pairsU: readonly number[];
  readonly pairsV: readonly number[];
  readonly uLprOf: (uKey: number) => number | undefined;
  readonly uPhysOf: (uKey: number) => number;
  readonly vLprOf: (vKey: number) => number | undefined;
  readonly vPhysOf: (vKey: number) => number;
}

function encodeRawPairsReceptacles(
  ga: VGroup,
  gb: VGroup,
  tableA: PoolReceptacleTable,
  tableB: PoolReceptacleTable,
  opticA: OpticDefinition | undefined,
  opticB: OpticDefinition | undefined,
  ghwA: GroupHardware | undefined,
  ghwB: GroupHardware | undefined,
  directAttach: boolean,
  pairs: readonly RawPortPair[],
): EncodedRawPairs {
  const extraLprA: (number | undefined)[] = [];
  const extraPhysA: number[] = [];
  const extraPortMapA = new Map<string, number>();

  const extraLprB: (number | undefined)[] = [];
  const extraPhysB: number[] = [];
  const extraPortMapB = new Map<string, number>();

  const resolveAdHocLocal = (
    poolPort: string,
    table: PoolReceptacleTable,
    optic: OpticDefinition | undefined,
    ghw: GroupHardware | undefined,
    extraMap: Map<string, number>,
    extraLpr: (number | undefined)[],
    extraPhys: number[],
  ): number => {
    const known = table.portToLocal.get(poolPort);
    if (known !== undefined) return known;
    const existing = extraMap.get(poolPort);
    if (existing !== undefined) return existing;

    const dp = ghw?.ports.get(poolPort);
    let lpr: number | undefined;
    let phys = 1;
    let canonicalKey = `p\u0000${poolPort}`;
    if (dp) {
      const spec = resolvePortReceptacleSpec(poolPort, dp, optic, directAttach);
      lpr = spec.lpr;
      canonicalKey = `c\u0000${dp.cage}\u0000${spec.recIdx}`;
      phys = spec.physCount;
    }
    let id = extraMap.get(canonicalKey);
    if (id === undefined) {
      id = table.localCount + extraLpr.length;
      extraLpr.push(lpr);
      extraPhys.push(phys);
      extraMap.set(canonicalKey, id);
    }
    extraMap.set(poolPort, id);
    return id;
  };

  // Pre-scan any unknown non-empty ports so `stride` is fixed before encoding integer keys.
  for (let i = 0; i < pairs.length; i++) {
    const p = pairs[i];
    if (p.fromPoolPort && !tableA.portToLocal.has(p.fromPoolPort)) {
      resolveAdHocLocal(p.fromPoolPort, tableA, opticA, ghwA, extraPortMapA, extraLprA, extraPhysA);
    }
    if (p.toPoolPort && !tableB.portToLocal.has(p.toPoolPort)) {
      resolveAdHocLocal(p.toPoolPort, tableB, opticB, ghwB, extraPortMapB, extraLprB, extraPhysB);
    }
  }

  const strideA = Math.max(1, tableA.localCount + extraLprA.length);
  const strideB = Math.max(1, tableB.localCount + extraLprB.length);
  let maxMemberA = Math.max(1, ga.count);
  let maxMemberB = Math.max(1, gb.count);
  for (let i = 0; i < pairs.length; i++) {
    if (pairs[i].fromMemberIdx >= maxMemberA) maxMemberA = pairs[i].fromMemberIdx + 1;
    if (pairs[i].toMemberIdx >= maxMemberB) maxMemberB = pairs[i].toMemberIdx + 1;
  }
  const overflowBaseA = maxMemberA * strideA;
  const overflowBaseB = maxMemberB * strideB;

  const pairsU: number[] = new Array(pairs.length);
  const pairsV: number[] = new Array(pairs.length);

  for (let i = 0; i < pairs.length; i++) {
    const p = pairs[i];
    if (!p.fromPoolPort) {
      pairsU[i] = overflowBaseA + i;
    } else {
      const locA = tableA.portToLocal.get(p.fromPoolPort) ?? extraPortMapA.get(p.fromPoolPort)!;
      pairsU[i] = p.fromMemberIdx * strideA + locA;
    }

    if (!p.toPoolPort) {
      pairsV[i] = overflowBaseB + i;
    } else {
      const locB = tableB.portToLocal.get(p.toPoolPort) ?? extraPortMapB.get(p.toPoolPort)!;
      pairsV[i] = p.toMemberIdx * strideB + locB;
    }
  }

  return {
    pairsU,
    pairsV,
    uLprOf: (uKey) => {
      if (uKey >= overflowBaseA) return undefined;
      const loc = uKey % strideA;
      return loc < tableA.localCount ? tableA.localLpr[loc] : extraLprA[loc - tableA.localCount];
    },
    uPhysOf: (uKey) => {
      if (uKey >= overflowBaseA) return 1;
      const loc = uKey % strideA;
      return loc < tableA.localCount ? tableA.localPhys[loc] : extraPhysA[loc - tableA.localCount];
    },
    vLprOf: (vKey) => {
      if (vKey >= overflowBaseB) return undefined;
      const loc = vKey % strideB;
      return loc < tableB.localCount ? tableB.localLpr[loc] : extraLprB[loc - tableB.localCount];
    },
    vPhysOf: (vKey) => {
      if (vKey >= overflowBaseB) return 1;
      const loc = vKey % strideB;
      return loc < tableB.localCount ? tableB.localPhys[loc] : extraPhysB[loc - tableB.localCount];
    },
  };
}

function buildRawPairsReceptacleGraph(
  ga: VGroup,
  gb: VGroup,
  link: VLink,
  tableA: PoolReceptacleTable,
  tableB: PoolReceptacleTable,
  opticA: OpticDefinition | undefined,
  opticB: OpticDefinition | undefined,
  ghwA: GroupHardware | undefined,
  ghwB: GroupHardware | undefined,
  directAttach: boolean,
  pairs: readonly RawPortPair[],
): LinkReceptacleGraph {
  void link;
  if (!pairs.length) return EMPTY_RECEPTACLE_GRAPH;
  const enc = encodeRawPairsReceptacles(ga, gb, tableA, tableB, opticA, opticB, ghwA, ghwB, directAttach, pairs);
  return buildComponentsFromIntPairs(
    enc.pairsU,
    enc.pairsV,
    pairs.length,
    enc.uLprOf,
    enc.uPhysOf,
    enc.vLprOf,
    enc.vPhysOf,
  );
}

const lazyExpandedLinksCache = new WeakMap<VirtualTopo, Map<VLink, RawPortPair[]>>();

function getLazyExpandedLinks(v: VirtualTopo): Map<VLink, RawPortPair[]> {
  let cached = lazyExpandedLinksCache.get(v);
  if (!cached) {
    cached = expandVirtualLinks(v.groups, v.links);
    lazyExpandedLinksCache.set(v, cached);
  }
  return cached;
}

const linkGraphCache = new WeakMap<
  VirtualTopo,
  WeakMap<Library, WeakMap<ReadonlyMap<string, GroupHardware>, Map<string, LinkReceptacleGraph>>>
>();

/**
 * Group a link's expanded port pairs into physical receptacles on `from` and `to` and decompose into connected components.
 */
export function buildLinkReceptacleGraph(
  lib: Library,
  v: VirtualTopo,
  link: VLink,
  directAttach: boolean,
  hw: ReadonlyMap<string, GroupHardware>,
  rawPairs?: readonly RawPortPair[],
): LinkReceptacleGraph {
  const isCanonicalLink = rawPairs === undefined && v.links[link.index] === link;
  if (isCanonicalLink) {
    const existing = linkGraphCache.get(v)?.get(lib)?.get(hw)?.get(`${link.index}:${directAttach ? 1 : 0}`);
    if (existing) return existing;
  }

  const byName = new Map(v.groups.map((g) => [g.name, g]));
  const ga = byName.get(link.from.group);
  const gb = byName.get(link.to.group);
  if (!ga || !gb) return EMPTY_RECEPTACLE_GRAPH;

  const ghwA = hw.get(ga.name);
  const ghwB = hw.get(gb.name);
  const opticA = resolveEffectivePoolOptic(lib, ga, link.from.ports, ghwA);
  const opticB = resolveEffectivePoolOptic(lib, gb, link.to.ports, ghwB);
  const tableA = buildPoolReceptacleTable(ga, link.from.ports, opticA, ghwA, directAttach);
  const tableB = buildPoolReceptacleTable(gb, link.to.ports, opticB, ghwB, directAttach);

  let result: LinkReceptacleGraph | undefined;

  if (rawPairs === undefined) {
    const topoPlans = computeTopologyLinkPlans(v);
    let plan: UniformLinkPlan | undefined;
    if (isCanonicalLink) {
      plan = topoPlans.plans[link.index];
    } else if (link.index >= 0 && link.index < topoPlans.uniformPoolCursorAtStep.length) {
      const snap = topoPlans.uniformPoolCursorAtStep[link.index];
      const tempCursors = new Map(snap);
      plan = tryBuildSingleUniformPlan(
        ga,
        gb,
        link,
        (gn, pl) => tempCursors.get(`${gn}\u0000${pl}`) ?? 0,
        (gn, pl, val) => {
          tempCursors.set(`${gn}\u0000${pl}`, val);
        },
      );
    }
    if (plan) {
      result = evaluateUniformLinkPlan(plan, tableA, tableB);
    }
  }

  if (!result) {
    const pairs =
      rawPairs ??
      (isCanonicalLink ? (getLazyExpandedLinks(v).get(link) ?? []) : expandVirtualLink(v, link));
    result = buildRawPairsReceptacleGraph(ga, gb, link, tableA, tableB, opticA, opticB, ghwA, ghwB, directAttach, pairs);
  }

  if (isCanonicalLink) {
    let byLib = linkGraphCache.get(v);
    if (!byLib) {
      byLib = new WeakMap();
      linkGraphCache.set(v, byLib);
    }
    let byHw = byLib.get(lib);
    if (!byHw) {
      byHw = new WeakMap();
      byLib.set(lib, byHw);
    }
    let byKey = byHw.get(hw);
    if (!byKey) {
      byKey = new Map();
      byHw.set(hw, byKey);
    }
    byKey.set(`${link.index}:${directAttach ? 1 : 0}`, result);
  }

  return result;
}

function formatLaneCapacityProblem(link: VLink, cable: CableMedia, maxLanes: number, lanes: number): string {
  const capText = `${maxLanes} lane${maxLanes === 1 ? '' : 's'}`;
  const runText = lanes === 1 ? '1 link' : `${lanes} parallel links`;
  return `${link.name}: ${cable.name} carries at most ${capText} per receptacle pair, ${link.from.group} ${link.from.ports} → ${link.to.group} ${link.to.ports} runs ${runText} per pair`;
}

function receptacleFanoutProblem(
  link: VLink,
  cable: CableMedia,
  aComp: number,
  bComp: number,
  fromDiv: number,
  toDiv: number,
  graph: LinkReceptacleGraph,
): string | undefined {
  for (const comp of graph.components) {
    if (comp.uSize > aComp || comp.vSize > bComp) {
      return `${link.name}: ${cable.name} connects ${aComp}×${bComp} receptacles per assembly, ${link.from.group} ${link.from.ports} → ${link.to.group} ${link.to.ports} fans out ${comp.uSize}×${comp.vSize}`;
    }
    for (const mp of comp.multiPairs) {
      if (fromDiv > 1 && mp.fromLanesPerReceptacle !== undefined) {
        const maxLanes = Math.floor(mp.fromLanesPerReceptacle / fromDiv);
        if (mp.lanes > maxLanes) {
          return formatLaneCapacityProblem(link, cable, maxLanes, mp.lanes);
        }
      }
      if (toDiv > 1 && mp.toLanesPerReceptacle !== undefined) {
        const maxLanes = Math.floor(mp.toLanesPerReceptacle / toDiv);
        if (mp.lanes > maxLanes) {
          return formatLaneCapacityProblem(link, cable, maxLanes, mp.lanes);
        }
      }
    }
    if (fromDiv > 1 && comp.minFromPairCap !== undefined && comp.minFromPairCap < fromDiv) {
      return formatLaneCapacityProblem(link, cable, 0, 1);
    }
    if (toDiv > 1 && comp.minToPairCap !== undefined && comp.minToPairCap < toDiv) {
      return formatLaneCapacityProblem(link, cable, 0, 1);
    }
  }
  return undefined;
}

interface PrecomputedLinkContext {
  readonly ga: VGroup;
  readonly gb: VGroup;
  readonly sideA: LinkSideInfo;
  readonly sideB: LinkSideInfo;
  readonly speedErr?: string;
}

function orientLinkCableWithContext(
  lib: Library,
  v: VirtualTopo,
  link: VLink,
  cable: CableMedia,
  hw: ReadonlyMap<string, GroupHardware>,
  ctx: PrecomputedLinkContext,
  rawPairs?: readonly RawPortPair[],
  precomputedGraph?: LinkReceptacleGraph,
  getGraph?: (direct: boolean) => LinkReceptacleGraph,
): { fromEnd: CableEnd; toEnd: CableEnd; problem?: string } {
  const { ga, gb, sideA, sideB, speedErr } = ctx;
  if (!(link.from.ports in ga.pools) || !(link.to.ports in gb.pools)) {
    return { fromEnd: cable.ends.a, toEnd: cable.ends.b, problem: `${link.name}: undefined link end` };
  }
  if (!isDataCable(cable)) {
    return { fromEnd: cable.ends.a, toEnd: cable.ends.b, problem: `${link.name}: ${cable.name} is not a data cable` };
  }
  if ((sideA.opticId && !sideA.optic) || (sideB.opticId && !sideB.optic)) {
    return { fromEnd: cable.ends.a, toEnd: cable.ends.b, problem: `${link.name}: unknown pool optic` };
  }

  const direct = isDirectAttach(cable.type);
  const endErr = (ce: CableEnd, side: LinkSideInfo): string | undefined =>
    direct ? dacEndProblem(link.name, cable, ce, side) : patchEndProblem(lib, link.name, cable, ce, side);

  const plugInfo = cablePlugInfo(cable);
  const symmetric =
    cable.ends.a.count === cable.ends.b.count &&
    plugInfo.a === plugInfo.b &&
    plugInfo.aDiv === plugInfo.bDiv;

  const aFromErr = endErr(cable.ends.a, sideA);
  const bToErr = endErr(cable.ends.b, sideB);
  const abEndOk = !aFromErr && !bToErr;

  let baEndOk = false;
  let bFromErr: string | undefined;
  let aToErr: string | undefined;
  if (!abEndOk || !symmetric) {
    bFromErr = endErr(cable.ends.b, sideA);
    aToErr = endErr(cable.ends.a, sideB);
    baEndOk = !bFromErr && !aToErr;
  }

  if (!abEndOk && !baEndOk) {
    if (!aFromErr) return { fromEnd: cable.ends.a, toEnd: cable.ends.b, problem: bToErr };
    if (bFromErr !== undefined && !bFromErr) return { fromEnd: cable.ends.b, toEnd: cable.ends.a, problem: aToErr };
    return { fromEnd: cable.ends.a, toEnd: cable.ends.b, problem: aFromErr ?? bToErr };
  }

  const abPair = { fromEnd: cable.ends.a, toEnd: cable.ends.b };
  const baPair = { fromEnd: cable.ends.b, toEnd: cable.ends.a };
  const abCap = abEndOk ? orientedLinksPerCable(cable, sideA, sideB, cable.ends.a, cable.ends.b, direct) : -1;
  const baCap = baEndOk ? orientedLinksPerCable(cable, sideA, sideB, cable.ends.b, cable.ends.a, direct) : -1;
  const preferredEndChosen = abEndOk && (!baEndOk || abCap >= baCap) ? abPair : baPair;

  if (speedErr) return { ...preferredEndChosen, problem: speedErr };

  const endpointErr = endpointPoolProblem(link.name, sideA) ?? endpointPoolProblem(link.name, sideB);
  if (endpointErr) return { ...preferredEndChosen, problem: endpointErr };

  const graph = precomputedGraph ?? (getGraph ? getGraph(direct) : buildLinkReceptacleGraph(lib, v, link, direct, hw, rawPairs));
  const abFanoutErr = abEndOk
    ? receptacleFanoutProblem(link, cable, plugInfo.a, plugInfo.b, plugInfo.aDiv, plugInfo.bDiv, graph)
    : undefined;
  const baFanoutErr = baEndOk
    ? receptacleFanoutProblem(link, cable, plugInfo.b, plugInfo.a, plugInfo.bDiv, plugInfo.aDiv, graph)
    : undefined;
  const abOk = abEndOk && !abFanoutErr;
  const baOk = baEndOk && !baFanoutErr;

  if (abOk && baOk) {
    return baCap > abCap ? baPair : abPair;
  }
  if (abOk) return abPair;
  if (baOk) return baPair;

  const fanoutErr = preferredEndChosen === abPair ? abFanoutErr : baFanoutErr;
  return { ...preferredEndChosen, problem: fanoutErr };
}

/**
 * Orient `cable` (`ends.a` / `ends.b`) onto `(link.from, link.to)`. Returns `{ fromEnd, toEnd, problem }`,
 * where `problem` is `undefined` iff `cable` validly connects both ends of `link` (including physical receptacle fanout).
 */
export function orientLinkCable(
  lib: Library,
  v: VirtualTopo,
  link: VLink,
  cable: CableMedia,
  hw: ReadonlyMap<string, GroupHardware> = topoHardware(lib, v),
  rawPairs?: readonly RawPortPair[],
  precomputedGraph?: LinkReceptacleGraph,
): { fromEnd: CableEnd; toEnd: CableEnd; problem?: string } {
  const byName = new Map(v.groups.map((g) => [g.name, g]));
  const ga = byName.get(link.from.group);
  const gb = byName.get(link.to.group);
  if (!ga || !gb || !(link.from.ports in ga.pools) || !(link.to.ports in gb.pools)) {
    return { fromEnd: cable.ends.a, toEnd: cable.ends.b, problem: `${link.name}: undefined link end` };
  }
  const sideA = buildLinkSide(lib, link.from, ga, hw.get(ga.name));
  const sideB = buildLinkSide(lib, link.to, gb, hw.get(gb.name));
  const speedErr = linkSpeedProblem(link, ga, gb, hw);
  return orientLinkCableWithContext(lib, v, link, cable, hw, { ga, gb, sideA, sideB, speedErr }, rawPairs, precomputedGraph);
}

/** Validate every `link.cable` across `v.links` against both ends' pools, cages, modes, optics, and receptacle fanout. */
function mediaProblems(lib: Library, v: VirtualTopo, hw: ReadonlyMap<string, GroupHardware>): Problem[] {
  const byName = new Map(v.groups.map((g) => [g.name, g]));
  const problems: Problem[] = [];
  for (const link of v.links) {
    if (!link.cable) continue;
    const c = lib.cableMedia.get(link.cable);
    if (!c) {
      problems.push({ message: `${link.name}: cable "${link.cable}" is not in Optics & Cables` });
      continue;
    }
    const ga = byName.get(link.from.group);
    const gb = byName.get(link.to.group);
    if (!ga || !gb || !(link.from.ports in ga.pools) || !(link.to.ports in gb.pools)) continue;
    const opticA = ga.poolOptics[link.from.ports];
    const opticB = gb.poolOptics[link.to.ports];
    // Unknown optic IDs are already reported per pool in `poolOpticProblems`; still flag DAC-vs-optic conflicts.
    if (!isDirectAttach(c.type) && isDataCable(c) && ((opticA && !lib.optics.get(opticA)) || (opticB && !lib.optics.get(opticB)))) {
      continue;
    }
    if (isDirectAttach(c.type)) {
      if (opticA) {
        problems.push({ message: `${link.name}: ${c.name} plugs into the cage itself, so ${ga.name} ${link.from.ports} takes no optic` });
        continue;
      }
      if (opticB) {
        problems.push({ message: `${link.name}: ${c.name} plugs into the cage itself, so ${gb.name} ${link.to.ports} takes no optic` });
        continue;
      }
    }
    const sideA = buildLinkSide(lib, link.from, ga, hw.get(ga.name));
    const sideB = buildLinkSide(lib, link.to, gb, hw.get(gb.name));
    const speedErr = linkSpeedProblem(link, ga, gb, hw);
    const endpointErr = endpointPoolProblem(link.name, sideA) ?? endpointPoolProblem(link.name, sideB);
    const oriented = orientLinkCable(lib, v, link, c, hw);
    if (oriented.problem && oriented.problem !== speedErr && oriented.problem !== endpointErr) {
      problems.push({ message: oriented.problem });
    }
  }
  return problems;
}

/** Cables in `lib` valid for both ends and physical receptacle fanout of `link`, sorted alphabetically by cable name. */
export function compatibleLinkCables(
  lib: Library,
  v: VirtualTopo,
  link: VLink,
  hw: ReadonlyMap<string, GroupHardware> = topoHardware(lib, v),
): CableMedia[] {
  const byName = new Map(v.groups.map((g) => [g.name, g]));
  const ga = byName.get(link.from.group);
  const gb = byName.get(link.to.group);
  const speedErr = ga && gb ? linkSpeedProblem(link, ga, gb, hw) : undefined;
  if (!ga || !gb || speedErr || !(link.from.ports in ga.pools) || !(link.to.ports in gb.pools)) return [];

  const sideA = buildLinkSide(lib, link.from, ga, hw.get(ga.name));
  const sideB = buildLinkSide(lib, link.to, gb, hw.get(gb.name));
  if (
    sideA.poolOpticInvalid ||
    sideB.poolOpticInvalid ||
    sideA.portsUnresolved ||
    sideB.portsUnresolved ||
    sideA.poolPortsOverlap ||
    sideB.poolPortsOverlap
  ) {
    return [];
  }
  const ctx: PrecomputedLinkContext = { ga, gb, sideA, sideB };

  let optGraph: LinkReceptacleGraph | undefined;
  let dacGraph: LinkReceptacleGraph | undefined;
  const graphFor = (direct: boolean): LinkReceptacleGraph => {
    if (direct) {
      dacGraph ??= buildLinkReceptacleGraph(lib, v, link, true, hw);
      return dacGraph;
    }
    optGraph ??= buildLinkReceptacleGraph(lib, v, link, false, hw);
    return optGraph;
  };

  return lib.cableMedia
    .items()
    .filter((c) => !orientLinkCableWithContext(lib, v, link, c, hw, ctx, undefined, undefined, graphFor).problem)
    .sort((a, b) => a.name.localeCompare(b.name));
}

interface ProfileCageResolution {
  resolved: ResolvedPort | undefined;
  parsedMode: { fanout: number; speedGbps: number } | undefined;
  hasModule: boolean;
}

const profileCageCache = new WeakMap<
  Library,
  WeakMap<DeviceDefinition, WeakMap<BreakoutProfile, Map<string, ProfileCageResolution>>>
>();

function getProfileCageMap(
  lib: Library,
  device: DeviceDefinition,
  profile: BreakoutProfile,
  data: DataPorts,
): Map<string, ProfileCageResolution> {
  let byDev = profileCageCache.get(lib);
  if (!byDev) {
    byDev = new WeakMap();
    profileCageCache.set(lib, byDev);
  }
  let byProf = byDev.get(device);
  if (!byProf) {
    byProf = new WeakMap();
    byDev.set(device, byProf);
  }
  let map = byProf.get(profile);
  if (map) return map;

  map = new Map<string, ProfileCageResolution>();
  const defaultByGroupId = new Map<string, ProfileCageResolution>();

  const buildEntry = (ref: string): ProfileCageResolution => {
    const resolved = resolvePort(lib, device, ref, profile);
    const parsedMode = resolved ? parseMode(resolved.mode) : undefined;
    const hasModule = Boolean(resolved && (resolved.optic || directAttachType(resolved.reach)));
    return { resolved, parsedMode, hasModule };
  };

  for (const g of device.ports) {
    for (let idx = 1; idx <= g.count; idx++) {
      const ref = `${g.id}/${idx}`;
      if (Object.hasOwn(profile.overrides, ref)) {
        map.set(ref, buildEntry(ref));
      } else {
        let groupDefault = defaultByGroupId.get(g.id);
        if (!groupDefault) {
          groupDefault = buildEntry(ref);
          defaultByGroupId.set(g.id, groupDefault);
        }
        map.set(ref, groupDefault);
      }
    }
  }
  // Ensure any data-port refs are covered (already covered above, kept as invariant).
  void data;
  byProf.set(profile, map);
  return map;
}

/**
 * Topology ports of a group under one breakout profile: a port's number picks the data port (cage), whose mode the
 * profile gives as a Rack Designer placement with that profile gets it (`resolvePort`). A cage broken out n ways
 * holds sub-ports `<port>a` … (lane letters a, b, …); unbroken (fanout 1), the plain name.
 */
function resolveGroup(
  uniquePoolPorts: readonly ParsedPoolPort[],
  cageMap: ReadonlyMap<string, ProfileCageResolution>,
): Map<string, DevicePort> {
  const ports = new Map<string, DevicePort>();
  for (const entry of uniquePoolPorts) {
    const { name, num, cage } = entry;
    if (!num || !cage) continue;
    const resolvedCage = cageMap.get(cage.ref);
    const port = resolvedCage?.resolved;
    const m = resolvedCage?.parsedMode;
    if (!port || !m) continue;
    const passive = m.speedGbps === 0 && !cage.group.opticalEngine;
    if (passive) {
      const maxConnectors = isEnginePort(cage.group) ? Math.max(1, cage.group.connectorsPerPort ?? 1) : 1;
      if (num.lane !== undefined && (maxConnectors <= 1 || num.lane >= maxConnectors)) continue;
    } else if (m.fanout > 1 ? num.lane === undefined || num.lane >= m.fanout : num.lane !== undefined) {
      continue;
    }
    ports.set(name, {
      cage: cage.ref,
      group: cage.group,
      mode: m.speedGbps > 0 ? port.mode : '',
      ...(port.reach ? { reach: port.reach } : {}),
      fanout: m.fanout,
      speedGbps: m.speedGbps,
    });
  }
  return ports;
}

/**
 * A profile that gives a group's ports; how many cages the group uses it leaves unset (native defaults), and how
 * many it fits a module in that no port of the group uses.
 */
interface Fit { profile: BreakoutProfile; ports: Map<string, DevicePort>; unset: number; spare: number }

/** What the group's ports need that a profile does not give (undefined: it gives them all). */
function misfit(
  lib: Library,
  g: VGroup,
  ports: Map<string, DevicePort>,
  cageFittingPools: ReadonlySet<string>,
): string | undefined {
  for (const names of Object.values(g.poolNames)) {
    const p = names.find((n) => !ports.has(n));
    if (p !== undefined) return `no port ${p}`;
  }
  // A pool's optic carries its cages' mode: an 800G module runs 2x400G or 8x100G, a 400G module 1x400G or 1x200G.
  for (const [pool, id] of Object.entries(g.poolOptics)) {
    if (!cageFittingPools.has(pool)) continue;
    const o = lib.optics.get(id);
    const off = o && (g.poolNames[pool] ?? []).map((n) => ports.get(n)!).find((p) => modeTotalGbps(p.mode) > o.speedGbps);
    if (o && off) return `${pool} has ${formatGbps(o.speedGbps)} optics, ${off.cage} runs ${off.mode}`;
  }
  return undefined;
}

/**
 * How closely a fitting profile is the group's configuration: used cages it leaves at native defaults (no setting
 * for the cage or its port group), and cages it fits a module in (an optic, or a direct-attach reach) the group
 * does not use.
 */
function closeness(
  profile: BreakoutProfile,
  data: DataPorts,
  ports: Map<string, DevicePort>,
  cageMap: ReadonlyMap<string, ProfileCageResolution>,
): Pick<Fit, 'unset' | 'spare'> {
  const busy = new Map<string, PortGroup>();
  for (const p of ports.values()) busy.set(p.cage, p.group);
  let unset = 0;
  for (const [ref, group] of busy) if (!profile.overrides[ref] && !profile.groupDefaults[group.id]) unset++;
  let spare = 0;
  for (const { ref } of data) {
    if (busy.has(ref)) continue;
    if (cageMap.get(ref)?.hasModule) spare++;
  }
  return { unset, spare };
}

/** Rated speeds (`> 0` Gbps) of a pool's ports on the device type (empty without one, or when unrated). */
export function poolSpeeds(g: VGroup, hw: Pick<GroupHardware, 'ports'>, pool: string): number[] {
  const names = g.poolNames[pool];
  if (!names || names.length === 0) return [];
  const out: number[] = [];
  for (let i = 0; i < names.length; i++) {
    const s = hw.ports.get(names[i])?.speedGbps;
    if (s !== undefined && s > 0 && !out.includes(s)) out.push(s);
  }
  return out;
}

/**
 * One fit per group so that both ends of every link run one speed (depth-first in group order, each group's fits in
 * preference order). No such choice: every group takes its first fit, and the link check reports the speeds.
 */
function chooseFits(v: VirtualTopo, fits: Map<string, Fit[]>): Map<string, Fit> {
  const byName = new Map(v.groups.map((g) => [g.name, g]));
  const names = [...fits.keys()];
  const chosen = new Map<string, Fit>();
  const speed = (group: string, pool: string, f: Fit) => poolSpeeds(byName.get(group)!, f, pool);
  const agrees = (group: string) => v.links.every((l) => {
    if (l.from.group !== group && l.to.group !== group) return true;
    const a = chosen.get(l.from.group); const b = chosen.get(l.to.group);
    if (!a || !b) return true;
    const sa = speed(l.from.group, l.from.ports, a); const sb = speed(l.to.group, l.to.ports, b);
    return !sa.length || !sb.length || (sa.length === 1 && sb.length === 1 && sa[0] === sb[0]);
  });
  let steps = 0;
  const search = (i: number): boolean => {
    if (i === names.length) return true;
    for (const f of fits.get(names[i])!) {
      if (++steps > 100_000) break;
      chosen.set(names[i], f);
      if (agrees(names[i]) && search(i + 1)) return true;
    }
    chosen.delete(names[i]);
    return false;
  };
  if (!search(0)) for (const n of names) chosen.set(n, fits.get(n)![0]);
  return chosen;
}

const DEFAULT_FALLBACK_PROFILES: readonly BreakoutProfile[] = [
  { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
];

interface CachedPoolResolution {
  readonly portsResolveOnDevice: boolean;
  readonly allPortsHaveCage: boolean;
  readonly cageRefs: readonly string[];
  readonly compatibleOptics: readonly OpticDefinition[];
  readonly compatibleOpticIds: ReadonlySet<string>;
}

const EMPTY_CAGE_REFS: readonly string[] = [];
const EMPTY_OPTICS: readonly OpticDefinition[] = [];
const EMPTY_OPTIC_ID_SET: ReadonlySet<string> = new Set<string>();
const validTransceiversCache = new WeakMap<Library, readonly OpticDefinition[]>();
const validTransceiverIdsCache = new WeakMap<Library, ReadonlySet<string>>();
const poolResolutionCache = new WeakMap<Library, WeakMap<VGroup, Map<string, CachedPoolResolution>>>();

function getValidTransceivers(lib: Library): readonly OpticDefinition[] {
  let cached = validTransceiversCache.get(lib);
  if (!cached) {
    cached = lib.optics
      .items()
      .filter((o) => !isLaserSourceOptic(o) && !pigtailFiberMismatch(o))
      .sort((a, b) => a.name.localeCompare(b.name));
    validTransceiversCache.set(lib, cached);
  }
  return cached;
}

function getValidTransceiverIdSet(lib: Library): ReadonlySet<string> {
  let cached = validTransceiverIdsCache.get(lib);
  if (!cached) {
    cached = new Set(getValidTransceivers(lib).map((o) => o.id));
    validTransceiverIdsCache.set(lib, cached);
  }
  return cached;
}

function resolvePoolHardwareInfo(
  lib: Library,
  g: VGroup,
  pool: string,
  device = g.deviceType ? lib.devices.get(g.deviceType) : undefined,
): CachedPoolResolution {
  let byGroup = poolResolutionCache.get(lib);
  if (!byGroup) {
    byGroup = new WeakMap();
    poolResolutionCache.set(lib, byGroup);
  }
  let byKey = byGroup.get(g);
  if (!byKey) {
    byKey = new Map();
    byGroup.set(g, byKey);
  }
  const cacheKey = `${device?.id ?? ''}\u0000${pool}`;
  const hit = byKey.get(cacheKey);
  if (hit) return hit;

  const names = g.poolNames[pool] ?? [];
  let res: CachedPoolResolution;
  if (names.length === 0) {
    res = {
      portsResolveOnDevice: false,
      allPortsHaveCage: false,
      cageRefs: EMPTY_CAGE_REFS,
      compatibleOptics: EMPTY_OPTICS,
      compatibleOpticIds: EMPTY_OPTIC_ID_SET,
    };
  } else if (!g.deviceType) {
    const cageRefs: string[] = [];
    const seenCages = new Set<string>();
    let allPortsHaveCage = true;
    for (const name of names) {
      const num = portNumber(name);
      if (!num) {
        allPortsHaveCage = false;
        continue;
      }
      const ref = `${num.prefix}${num.n}`;
      if (!seenCages.has(ref)) {
        seenCages.add(ref);
        cageRefs.push(ref);
      }
    }
    res = {
      portsResolveOnDevice: true,
      allPortsHaveCage,
      cageRefs,
      compatibleOptics: getValidTransceivers(lib),
      compatibleOpticIds: getValidTransceiverIdSet(lib),
    };
  } else if (!device || !isTopoGroupDevice(device)) {
    res = {
      portsResolveOnDevice: false,
      allPortsHaveCage: false,
      cageRefs: EMPTY_CAGE_REFS,
      compatibleOptics: EMPTY_OPTICS,
      compatibleOpticIds: EMPTY_OPTIC_ID_SET,
    };
  } else {
    const devPorts = getDevicePortsInfo(device);
    const inRangeParsed: ParsedPoolPort[] = [];
    const seenNames = new Set<string>();
    const seenGroups = new Set<PortGroup>();
    const cages: PortGroup[] = [];
    const cageRefs: string[] = [];
    const seenCages = new Set<string>();
    let allPortsHaveCage = true;
    for (const name of names) {
      const resolved = resolveDevicePoolPort(devPorts.byGroupId, devPorts.data, name);
      if (resolved.kind !== 'resolved') {
        allPortsHaveCage = false;
        continue;
      }
      const { parsed: num, cage } = resolved;
      if (!seenCages.has(cage.ref)) {
        seenCages.add(cage.ref);
        cageRefs.push(cage.ref);
      }
      if (!seenGroups.has(cage.group)) {
        seenGroups.add(cage.group);
        cages.push(cage.group);
      }
      if (!seenNames.has(name)) {
        seenNames.add(name);
        inRangeParsed.push({ name, resolution: resolved, num, cage });
      }
    }

    if (inRangeParsed.length === 0 || cages.length === 0) {
      res = {
        portsResolveOnDevice: false,
        allPortsHaveCage: false,
        cageRefs: EMPTY_CAGE_REFS,
        compatibleOptics: EMPTY_OPTICS,
        compatibleOpticIds: EMPTY_OPTIC_ID_SET,
      };
    } else {
      const profiles = device.breakoutProfiles.length ? device.breakoutProfiles : DEFAULT_FALLBACK_PROFILES;
      const fittingProfileModes: string[][] = [];
      for (const profile of profiles) {
        const cageMap = getProfileCageMap(lib, device, profile, devPorts.data);
        const resolved = resolveGroup(inRangeParsed, cageMap);
        if (resolved.size !== inRangeParsed.length) continue;
        const modesSet = new Set<string>();
        for (const dp of resolved.values()) {
          if (dp.mode) modesSet.add(dp.mode);
        }
        fittingProfileModes.push([...modesSet]);
      }

      if (fittingProfileModes.length === 0) {
        res = {
          portsResolveOnDevice: false,
          allPortsHaveCage,
          cageRefs,
          compatibleOptics: EMPTY_OPTICS,
          compatibleOpticIds: EMPTY_OPTIC_ID_SET,
        };
      } else if (
        cages.some((cg) => isEnginePort(cg) || formFactorSpec(cg.formFactor).kind !== 'cage' || cg.role === 'laser')
      ) {
        res = {
          portsResolveOnDevice: true,
          allPortsHaveCage,
          cageRefs,
          compatibleOptics: EMPTY_OPTICS,
          compatibleOpticIds: EMPTY_OPTIC_ID_SET,
        };
      } else {
        const compatibleOptics = getValidTransceivers(lib).filter(
          (o) =>
            cages.every((cg) => opticFitsCage(cg, o) && o.speedGbps <= cg.speedGbps) &&
            fittingProfileModes.some((modes) => modes.every((mode) => opticSupportsBreakoutMode(o, mode))),
        );
        res = {
          portsResolveOnDevice: true,
          allPortsHaveCage,
          cageRefs,
          compatibleOptics,
          compatibleOpticIds: new Set(compatibleOptics.map((o) => o.id)),
        };
      }
    }
  }

  byKey.set(cacheKey, res);
  return res;
}

interface CageOpticOwner {
  readonly pool: string;
  readonly opticId: string;
}

interface PoolOpticConflict {
  readonly pool: string;
  readonly opticId: string;
  readonly earlierPool: string;
  readonly earlierOpticId: string;
  readonly cages: readonly string[];
}

interface GroupPoolCageState {
  readonly validOpticPools: ReadonlySet<string>;
  readonly validPoolsByCage: ReadonlyMap<string, readonly CageOpticOwner[]>;
  readonly cageOpticOwners: ReadonlyMap<string, CageOpticOwner>;
  readonly inheritedOpticByPool: ReadonlyMap<string, string>;
  readonly anyConfiguredOpticByCage: ReadonlyMap<string, CageOpticOwner>;
  readonly conflicts: readonly PoolOpticConflict[];
}

const groupCageStateCache = new WeakMap<
  Library,
  WeakMap<VGroup, WeakMap<object, Map<string, GroupPoolCageState>>>
>();

function isOpticCompatibleWithPoolModes(
  g: VGroup,
  pool: string,
  o: OpticDefinition,
  hw?: Pick<GroupHardware, 'ports'>,
): boolean {
  if (!g.deviceType || !hw || hw.ports.size === 0) return true;
  const names = g.poolNames[pool] ?? [];
  for (let i = 0; i < names.length; i++) {
    const dp = hw.ports.get(names[i]);
    if (!dp || !opticSupportsBreakoutMode(o, dp.mode)) return false;
  }
  return true;
}

function isPoolOpticSelfValid(
  lib: Library,
  g: VGroup,
  pool: string,
  device: DeviceDefinition | undefined,
  hw?: Pick<GroupHardware, 'ports'>,
): boolean {
  const opticId = g.poolOptics[pool];
  if (!opticId) return false;
  const o = lib.optics.get(opticId);
  if (!o) return false;
  const info = resolvePoolHardwareInfo(lib, g, pool, device);
  if (!info.compatibleOpticIds.has(opticId)) return false;
  return isOpticCompatibleWithPoolModes(g, pool, o, hw);
}

export interface PoolPortCollision {
  readonly poolName: string;
  readonly slotIndex: number;
  readonly portName: string;
  readonly firstPoolName: string;
  readonly firstSlotIndex: number;
  readonly firstPortName: string;
  /** Physical port/connector label when resolved on a typed topology device (e.g. `osfp/4`, `osfp/1 (lane a)`). */
  readonly physicalLabel?: string;
}

export interface GroupPortOverlapState {
  readonly collisions: readonly PoolPortCollision[];
  readonly invalidPools: ReadonlySet<string>;
  readonly collidingSlotsByPool: ReadonlyMap<string, ReadonlySet<number>>;
  readonly nonCollidingCageRefsByPool: ReadonlyMap<string, readonly string[]>;
}

interface CagePortClaim {
  readonly poolName: string;
  readonly slotIndex: number;
  readonly portName: string;
  readonly lane: number | undefined;
  readonly cageLabel?: string;
  readonly slotLabel?: string;
}

const groupPortOverlapCache = new WeakMap<
  Library,
  WeakMap<VGroup, WeakMap<object, Map<string, GroupPortOverlapState>>>
>();

function isUntypedPassivePatchRole(role: string): boolean {
  const r = role.trim().toLowerCase();
  return r === 'patch' || r === 'patch-panel' || r === 'sidepod-patch-panel' || r === 'panel' || r === 'spp';
}

function lanesOverlap(a: number | undefined, b: number | undefined): boolean {
  return a === b || a === undefined || b === undefined;
}

/**
 * Resolves intra-pool duplicate active ports and cross-pool overlapping ports/lanes for `g`.
 * Multi-lane passive fiber housing receptacles (`passiveReceptacleLanes > 1`, or untyped passive patch roles without
 * `optic`) may legitimately repeat within a single pool to terminate multi-link cables, while distinct breakout
 * sub-ports (`osfp1a` vs `osfp1b`) or distinct passive connectors (`fm1_1a` vs `fm1_1b`) may share a physical cage.
 */
export function resolveGroupPortOverlaps(
  lib: Library,
  g: VGroup,
  hw?: GroupHardware,
  explicitDevice?: DeviceDefinition,
): GroupPortOverlapState {
  const device = explicitDevice ?? (g.deviceType ? (hw?.device ?? lib.devices.get(g.deviceType)) : undefined);
  const ghwKey: object = hw ?? NO_GHW_SENTINEL;
  const devKey = device?.id ?? '';

  let byGroup = groupPortOverlapCache.get(lib);
  if (!byGroup) {
    byGroup = new WeakMap();
    groupPortOverlapCache.set(lib, byGroup);
  }
  let byGhw = byGroup.get(g);
  if (!byGhw) {
    byGhw = new WeakMap();
    byGroup.set(g, byGhw);
  }
  let byDev = byGhw.get(ghwKey);
  if (!byDev) {
    byDev = new Map();
    byGhw.set(ghwKey, byDev);
  }
  const hit = byDev.get(devKey);
  if (hit) return hit;

  const isTypedTopo = Boolean(device && isTopoGroupDevice(device));
  const devPorts = isTypedTopo && device ? getDevicePortsInfo(device) : undefined;
  const untypedPassive = !g.deviceType && isUntypedPassivePatchRole(g.role);

  const claimsByCage = new Map<string, CagePortClaim[]>();
  const collisions: PoolPortCollision[] = [];
  const invalidPools = new Set<string>();
  const collidingSlotsByPool = new Map<string, Set<number>>();
  const nonCollidingCageRefsByPool = new Map<string, readonly string[]>();

  for (const [poolName, names] of Object.entries(g.poolNames)) {
    const nonCollidingRefs: string[] = [];
    const seenCageRefInPool = new Set<string>();
    const allowUntypedIntraRepeat = untypedPassive && !g.poolOptics[poolName];

    for (let s = 0; s < names.length; s++) {
      const portName = names[s];
      let cageKey: string;
      let poolCageRef: string | undefined;
      let lane: number | undefined;
      let cageLabel: string | undefined;
      let slotLabel: string | undefined;
      let allowIntraPoolRepeat: boolean;

      if (devPorts && device) {
        const resolved = resolveDevicePoolPort(devPorts.byGroupId, devPorts.data, portName);
        if (resolved.kind !== 'resolved') continue;
        const { parsed: num, cage } = resolved;
        const passive = cage.group.speedGbps === 0 && !cage.group.opticalEngine;
        if (passive) {
          const maxConnectors = isEnginePort(cage.group) ? Math.max(1, cage.group.connectorsPerPort ?? 1) : 1;
          if (num.lane !== undefined && (maxConnectors <= 1 || num.lane >= maxConnectors)) continue;
          const recIdx = maxConnectors > 1 ? Math.min(maxConnectors - 1, Math.max(0, num.lane ?? 0)) : 0;
          cageKey = cage.ref;
          poolCageRef = cage.ref;
          lane = recIdx;
          cageLabel = cage.ref;
          slotLabel = maxConnectors > 1 && num.lane !== undefined ? `${cage.ref}.${recIdx + 1}` : cage.ref;
          allowIntraPoolRepeat = passiveReceptacleLanes(cage.group) > 1;
        } else {
          cageKey = cage.ref;
          poolCageRef = cage.ref;
          lane = num.lane;
          cageLabel = cage.ref;
          slotLabel = num.lane !== undefined ? `${cage.ref} (lane ${String.fromCharCode(97 + num.lane)})` : cage.ref;
          allowIntraPoolRepeat = false;
        }
      } else {
        const num = portNumber(portName);
        if (num) {
          cageKey = `${num.prefix.toLowerCase()}#${num.n}`;
          poolCageRef = !g.deviceType ? `${num.prefix}${num.n}` : undefined;
          lane = num.lane;
        } else {
          const trimmed = portName.trim();
          if (!trimmed) continue;
          cageKey = `raw:${trimmed}`;
          poolCageRef = undefined;
          lane = undefined;
        }
        allowIntraPoolRepeat = allowUntypedIntraRepeat;
      }

      let claims = claimsByCage.get(cageKey);
      const first = claims?.find((c) => lanesOverlap(c.lane, lane));
      if (!first) {
        if (!claims) {
          claims = [];
          claimsByCage.set(cageKey, claims);
        }
        claims.push({ poolName, slotIndex: s, portName, lane, cageLabel, slotLabel });
        if (poolCageRef && !seenCageRefInPool.has(poolCageRef)) {
          seenCageRefInPool.add(poolCageRef);
          nonCollidingRefs.push(poolCageRef);
        }
        continue;
      }

      if (first.poolName === poolName && allowIntraPoolRepeat) {
        if (poolCageRef && !seenCageRefInPool.has(poolCageRef)) {
          seenCageRefInPool.add(poolCageRef);
          nonCollidingRefs.push(poolCageRef);
        }
        continue;
      }

      const physicalLabel = first.lane === lane ? (slotLabel ?? first.slotLabel) : (cageLabel ?? first.cageLabel);
      collisions.push({
        poolName,
        slotIndex: s,
        portName,
        firstPoolName: first.poolName,
        firstSlotIndex: first.slotIndex,
        firstPortName: first.portName,
        ...(physicalLabel ? { physicalLabel } : {}),
      });
      invalidPools.add(poolName);
      let slotSet = collidingSlotsByPool.get(poolName);
      if (!slotSet) {
        slotSet = new Set<number>();
        collidingSlotsByPool.set(poolName, slotSet);
      }
      slotSet.add(s);
    }

    nonCollidingCageRefsByPool.set(
      poolName,
      g.deviceType && !devPorts ? EMPTY_CAGE_REFS : nonCollidingRefs,
    );
  }

  const state: GroupPortOverlapState = {
    collisions,
    invalidPools,
    collidingSlotsByPool,
    nonCollidingCageRefsByPool,
  };
  byDev.set(devKey, state);
  return state;
}

function formatGroupPortOverlapProblems(g: VGroup, state: GroupPortOverlapState): Problem[] {
  if (state.collisions.length === 0) return [];
  const byPair = new Map<string, PoolPortCollision[]>();
  const seenKeyByPair = new Map<string, Set<string>>();
  for (let i = 0; i < state.collisions.length; i++) {
    const c = state.collisions[i];
    const pairKey = `${c.poolName}\u0000${c.firstPoolName}`;
    let seen = seenKeyByPair.get(pairKey);
    if (!seen) {
      seen = new Set<string>();
      seenKeyByPair.set(pairKey, seen);
    }
    const itemKey = `${c.portName}\u0000${c.firstPortName}\u0000${c.physicalLabel ?? ''}`;
    if (seen.has(itemKey)) continue;
    seen.add(itemKey);
    let list = byPair.get(pairKey);
    if (!list) {
      list = [];
      byPair.set(pairKey, list);
    }
    list.push(c);
  }

  const problems: Problem[] = [];
  for (const list of byPair.values()) {
    const first = list[0];
    const phys = first.physicalLabel ? ` (${first.physicalLabel})` : '';
    const suffix = list.length > 1 ? ` (and ${list.length - 1} more)` : '';
    let message: string;
    if (first.poolName === first.firstPoolName) {
      message =
        first.portName === first.firstPortName
          ? `group ${g.name}: pool ${first.poolName}: duplicate port ${first.portName}${phys}${suffix}`
          : `group ${g.name}: pool ${first.poolName}: port ${first.portName} overlaps ${first.firstPortName}${phys}${suffix}`;
    } else {
      message =
        first.portName === first.firstPortName
          ? `group ${g.name}: pool ${first.poolName}: port ${first.portName} overlaps pool ${first.firstPoolName}${phys}${suffix}`
          : `group ${g.name}: pool ${first.poolName}: port ${first.portName} overlaps ${first.firstPortName} in pool ${first.firstPoolName}${phys}${suffix}`;
    }
    problems.push({ message });
  }
  return problems;
}

function resolveGroupPoolCageState(
  lib: Library,
  g: VGroup,
  hw?: GroupHardware,
  explicitDevice?: DeviceDefinition,
): GroupPoolCageState {
  const device = explicitDevice ?? (g.deviceType ? (hw?.device ?? lib.devices.get(g.deviceType)) : undefined);
  const ghwKey: object = hw ?? NO_GHW_SENTINEL;
  const devKey = device?.id ?? '';

  let byGroup = groupCageStateCache.get(lib);
  if (!byGroup) {
    byGroup = new WeakMap();
    groupCageStateCache.set(lib, byGroup);
  }
  let byGhw = byGroup.get(g);
  if (!byGhw) {
    byGhw = new WeakMap();
    byGroup.set(g, byGhw);
  }
  let byDev = byGhw.get(ghwKey);
  if (!byDev) {
    byDev = new Map();
    byGhw.set(ghwKey, byDev);
  }
  const hit = byDev.get(devKey);
  if (hit) return hit;

  const overlapState = resolveGroupPortOverlaps(lib, g, hw, device);
  const validOpticPools = new Set<string>();
  const validPoolsByCage = new Map<string, CageOpticOwner[]>();
  const cageOpticOwners = new Map<string, CageOpticOwner>();
  const anyConfiguredOpticByCage = new Map<string, CageOpticOwner>();
  const conflicts: PoolOpticConflict[] = [];

  for (const pool of Object.keys(g.poolNames)) {
    const info = resolvePoolHardwareInfo(lib, g, pool, device);
    const cageRefs = overlapState.nonCollidingCageRefsByPool.get(pool) ?? info.cageRefs;
    const priorForPool = new Map<string, CageOpticOwner>();
    for (let i = 0; i < cageRefs.length; i++) {
      const c = cageRefs[i];
      const owner = cageOpticOwners.get(c);
      if (owner) priorForPool.set(c, owner);
    }

    const rawOpticId = g.poolOptics[pool];
    if (rawOpticId) {
      for (let i = 0; i < cageRefs.length; i++) {
        const c = cageRefs[i];
        if (!anyConfiguredOpticByCage.has(c)) {
          anyConfiguredOpticByCage.set(c, { pool, opticId: rawOpticId });
        }
      }
    }

    if (!rawOpticId || !isPoolOpticSelfValid(lib, g, pool, device, hw)) continue;

    let mismatchesByEarlierPool: Map<string, { earlierOpticId: string; cages: string[] }> | undefined;
    for (const [c, owner] of priorForPool) {
      if (owner.opticId === rawOpticId) continue;
      mismatchesByEarlierPool ??= new Map();
      let bucket = mismatchesByEarlierPool.get(owner.pool);
      if (!bucket) {
        bucket = { earlierOpticId: owner.opticId, cages: [] };
        mismatchesByEarlierPool.set(owner.pool, bucket);
      }
      bucket.cages.push(c);
    }

    if (mismatchesByEarlierPool) {
      for (const [earlierPool, { earlierOpticId, cages }] of mismatchesByEarlierPool) {
        conflicts.push({ pool, opticId: rawOpticId, earlierPool, earlierOpticId, cages });
      }
      continue;
    }

    validOpticPools.add(pool);
    const entry: CageOpticOwner = { pool, opticId: rawOpticId };
    for (let i = 0; i < cageRefs.length; i++) {
      const c = cageRefs[i];
      if (!cageOpticOwners.has(c)) {
        cageOpticOwners.set(c, entry);
      }
      const list = validPoolsByCage.get(c);
      if (list) list.push(entry);
      else validPoolsByCage.set(c, [entry]);
    }
  }

  const inheritedOpticByPool = new Map<string, string>();
  if (cageOpticOwners.size > 0) {
    for (const pool of Object.keys(g.poolNames)) {
      if (g.poolOptics[pool] || overlapState.invalidPools.has(pool)) continue;
      const info = resolvePoolHardwareInfo(lib, g, pool, device);
      const cageRefs = overlapState.nonCollidingCageRefsByPool.get(pool) ?? info.cageRefs;
      if (!info.portsResolveOnDevice || !info.allPortsHaveCage || cageRefs.length === 0) continue;
      if (g.deviceType && hw && hw.ports.size > 0) {
        const names = g.poolNames[pool] ?? [];
        if (names.some((n) => !hw.ports.has(n))) continue;
      }
      let sharedOpticId: string | undefined;
      let allOwnedSame = true;
      for (let i = 0; i < cageRefs.length; i++) {
        const owner = cageOpticOwners.get(cageRefs[i]);
        if (!owner) {
          allOwnedSame = false;
          break;
        }
        if (sharedOpticId === undefined) {
          sharedOpticId = owner.opticId;
        } else if (sharedOpticId !== owner.opticId) {
          allOwnedSame = false;
          break;
        }
      }
      if (!allOwnedSame || !sharedOpticId || !info.compatibleOpticIds.has(sharedOpticId)) continue;
      const sharedOptic = lib.optics.get(sharedOpticId);
      if (!sharedOptic || !isOpticCompatibleWithPoolModes(g, pool, sharedOptic, hw)) continue;
      inheritedOpticByPool.set(pool, sharedOpticId);
    }
  }

  const state: GroupPoolCageState = {
    validOpticPools,
    validPoolsByCage,
    cageOpticOwners,
    inheritedOpticByPool,
    anyConfiguredOpticByCage,
    conflicts,
  };
  byDev.set(devKey, state);
  return state;
}

/** Transceivers in `lib.optics` compatible with `g`'s `pool` cages, breakout modes, and any sibling shared-cage pool optics, sorted alphabetically by name. */
export function compatiblePoolOptics(
  lib: Library,
  g: VGroup,
  pool: string,
  device = g.deviceType ? lib.devices.get(g.deviceType) : undefined,
  hw?: GroupHardware,
): OpticDefinition[] {
  const info = resolvePoolHardwareInfo(lib, g, pool, device);
  if (info.compatibleOptics.length === 0) return [];
  const modeFiltered =
    g.deviceType && hw && hw.ports.size > 0
      ? info.compatibleOptics.filter((o) => isOpticCompatibleWithPoolModes(g, pool, o, hw))
      : info.compatibleOptics;
  if (modeFiltered.length === 0) return [];

  const { validPoolsByCage } = resolveGroupPoolCageState(lib, g, hw, device);
  if (validPoolsByCage.size === 0) return [...modeFiltered];

  let requiredOpticId: string | undefined;
  for (let i = 0; i < info.cageRefs.length; i++) {
    const owners = validPoolsByCage.get(info.cageRefs[i]);
    if (!owners) continue;
    for (let j = 0; j < owners.length; j++) {
      const owner = owners[j];
      if (owner.pool === pool) continue;
      if (requiredOpticId === undefined) {
        requiredOpticId = owner.opticId;
      } else if (requiredOpticId !== owner.opticId) {
        return [];
      }
    }
  }
  return requiredOpticId ? modeFiltered.filter((o) => o.id === requiredOpticId) : [...modeFiltered];
}

/** True when `pool` is non-empty and (when `g.deviceType` is set) all its ports resolve on `g.deviceType`. */
export function canResolvePoolPorts(lib: Library, g: VGroup, pool: string, hw?: GroupHardware): boolean {
  const device = g.deviceType ? (hw?.device ?? lib.devices.get(g.deviceType)) : undefined;
  return resolvePoolHardwareInfo(lib, g, pool, device).portsResolveOnDevice;
}

/** True when `g.poolOptics[pool]` exists, is compatible with `g`'s `device_type`, cages, and resolved port modes, and does not conflict with an earlier pool's optic on shared cages. */
export function isPoolOpticValid(lib: Library, g: VGroup, pool: string, hw?: GroupHardware): boolean {
  return resolveGroupPoolCageState(lib, g, hw).validOpticPools.has(pool);
}

/** Returns the `OpticDefinition` of `g.poolOptics[pool]` when set and compatible with `(g, pool, hw)`, else `undefined`. */
export function resolveValidPoolOptic(
  lib: Library,
  g: VGroup,
  pool: string,
  hw?: GroupHardware,
): OpticDefinition | undefined {
  const opticId = g.poolOptics[pool];
  if (!opticId) return undefined;
  return isPoolOpticValid(lib, g, pool, hw) ? lib.optics.get(opticId) : undefined;
}

/**
 * Returns the effective valid `OpticDefinition` serving `(g, pool, hw)`:
 * - when `g.poolOptics[pool]` is explicitly set, returns it iff valid (`resolveValidPoolOptic`), never falling back on conflict or incompatibility;
 * - when `g.poolOptics[pool]` is unset, returns the shared transceiver inherited from sibling pool(s) if every cage of `pool` carries the same valid transceiver.
 */
export function resolveEffectivePoolOptic(
  lib: Library,
  g: VGroup,
  pool: string,
  hw?: GroupHardware,
): OpticDefinition | undefined {
  const explicitId = g.poolOptics[pool];
  if (explicitId) {
    return isPoolOpticValid(lib, g, pool, hw) ? lib.optics.get(explicitId) : undefined;
  }
  const inheritedId = resolveGroupPoolCageState(lib, g, hw).inheritedOpticByPool.get(pool);
  return inheritedId ? lib.optics.get(inheritedId) : undefined;
}

const topoHardwareCache = new WeakMap<VirtualTopo, WeakMap<Library, Map<string, GroupHardware>>>();

/**
 * Every group's hardware. A pool port's number is its device port (`cageOf`), its lane letter the sub-port of the
 * cage's breakout. The topology names no breakout profile: each group runs a profile of its device type that gives
 * what its pools need — every pool port exists under the profile's modes, a pool's optic carries its cages' mode —
 * and both ends of every link run one speed (linked groups are matched together). Among profiles that fit, the one
 * leaving the fewest used cages at native defaults wins, then the one fitting the fewest modules in cages the group
 * does not use, then the device's profile order. A group no profile fits gets a problem naming, per profile, the
 * first need it misses. Optics come from the pools and cables from the links, never from the profile.
 */
export function topoHardware(lib: Library, v: VirtualTopo): Map<string, GroupHardware> {
  const cached = topoHardwareCache.get(v)?.get(lib);
  if (cached) return cached;

  const out = new Map<string, GroupHardware>();
  const fits = new Map<string, Fit[]>();
  for (const g of v.groups) {
    const problems: Problem[] = [];
    const device = lib.devices.get(g.deviceType);
    if (g.deviceType && !device) problems.push({ message: `group ${g.name}: device type "${g.deviceType}" is not in the Devices module` });
    else if (device && !isTopoGroupDevice(device)) {
      problems.push({
        message: `group ${g.name}: device type "${device.name}" (${device.id}) is ${traitsOf(device.category).label} hardware, not a topology device`,
      });
    }
    const devPorts = device ? getDevicePortsInfo(device) : undefined;
    const data = devPorts ? devPorts.data : [];
    problems.push(...poolOpticProblems(lib, g, device, data));
    out.set(g.name, { device, ports: new Map(), problems });
    if (!device || !isTopoGroupDevice(device) || !devPorts || !Object.keys(g.poolNames).length) continue;

    const parsedByPool = new Map<string, ParsedPoolPort[]>();
    const uniquePoolPorts: ParsedPoolPort[] = [];
    const seenPortNames = new Set<string>();
    for (const [pool, names] of Object.entries(g.poolNames)) {
      const list: ParsedPoolPort[] = [];
      for (const name of names) {
        const resolution = resolveDevicePoolPort(devPorts.byGroupId, data, name);
        const num =
          resolution.kind === 'resolved' || resolution.kind === 'no-such-port' ? resolution.parsed : undefined;
        const cage = resolution.kind === 'resolved' ? resolution.cage : undefined;
        const item: ParsedPoolPort = { name, resolution, num, cage };
        list.push(item);
        if (!seenPortNames.has(name)) {
          seenPortNames.add(name);
          uniquePoolPorts.push(item);
        }
      }
      parsedByPool.set(pool, list);
    }

    const numbers = numberProblems(device, g, data, parsedByPool);
    if (numbers.length) { problems.push(...numbers); continue; }
    const cageFittingPools = new Set<string>();
    for (const [pool, id] of Object.entries(g.poolOptics)) {
      const o = lib.optics.get(id);
      if (o && opticPhysicallyFitsPoolCages(o, poolCageGroups(device, g, pool, data))) {
        cageFittingPools.add(pool);
      }
    }
    const ok: Fit[] = [];
    const missed = new Map<string, string[]>();
    const profiles = device.breakoutProfiles.length ? device.breakoutProfiles : DEFAULT_FALLBACK_PROFILES;
    for (const profile of profiles) {
      const cageMap = getProfileCageMap(lib, device, profile, data);
      const ports = resolveGroup(uniquePoolPorts, cageMap);
      const why = misfit(lib, g, ports, cageFittingPools);
      if (why === undefined) ok.push({ profile, ports, ...closeness(profile, data, ports, cageMap) });
      else missed.set(why, [...(missed.get(why) ?? []), `"${profile.name}"`]);
    }
    if (ok.length) {
      const sorted = ok.sort((a, b) => a.unset - b.unset || a.spare - b.spare);
      const modeMatching = sorted.filter((f) => {
        for (const pool of cageFittingPools) {
          const o = lib.optics.get(g.poolOptics[pool]);
          if (!o) continue;
          const bad = (g.poolNames[pool] ?? []).some((n) => {
            const dp = f.ports.get(n);
            return !dp || !opticSupportsBreakoutMode(o, dp.mode);
          });
          if (bad) return false;
        }
        return true;
      });
      fits.set(g.name, modeMatching.length ? modeMatching : sorted);
    } else {
      const each = [...missed].map(([why, profiles]) => `${profiles.join(', ')}: ${why}`).join('; ');
      problems.push({ message: `group ${g.name}: no breakout profile of ${device.name} gives its ports (${each})` });
    }
  }
  for (const [name, f] of chooseFits(v, fits)) out.set(name, { ...out.get(name)!, profile: f.profile, ports: f.ports });
  for (const g of v.groups) {
    const ghw = out.get(g.name)!;
    if (ghw.device && isTopoGroupDevice(ghw.device) && ghw.ports.size > 0) {
      const data = dataPorts(ghw.device);
      for (const [pool, id] of Object.entries(g.poolOptics)) {
        const o = lib.optics.get(id);
        if (!o || !opticPhysicallyFitsPoolCages(o, poolCageGroups(ghw.device, g, pool, data))) continue;
        const badPort = (g.poolNames[pool] ?? [])
          .map((n) => ghw.ports.get(n))
          .find(
            (dp): dp is DevicePort =>
              !!dp && modeTotalGbps(dp.mode) <= o.speedGbps && !opticSupportsBreakoutMode(o, dp.mode),
          );
        if (badPort) {
          ghw.problems.push({
            message: `group ${g.name}: pool ${pool}: ${o.name} does not support ${badPort.mode} breakout`,
          });
        }
      }
    }
    ghw.problems.push(...formatGroupPortOverlapProblems(g, resolveGroupPortOverlaps(lib, g, ghw)));
    for (const c of resolveGroupPoolCageState(lib, g, ghw).conflicts) {
      const opticName = lib.optics.get(c.opticId)?.name ?? c.opticId;
      const earlierName = lib.optics.get(c.earlierOpticId)?.name ?? c.earlierOpticId;
      ghw.problems.push({
        message: `group ${g.name}: pool ${c.pool}: ${opticName} conflicts with ${earlierName} in pool ${c.earlierPool} on cage ${firstOf([...c.cages])}`,
      });
    }
  }

  let byLib = topoHardwareCache.get(v);
  if (!byLib) {
    byLib = new WeakMap();
    topoHardwareCache.set(v, byLib);
  }
  byLib.set(lib, out);
  return out;
}

/**
 * Validates optional per-group `rack_design` bindings against `projectRackDesigns`:
 * - referenced `RackDesign` must exist in `projectRackDesigns`;
 * - when `g.deviceType` is also set, the referenced `RackDesign` must have at least one mounted placement of `g.deviceType`
 *   (on the rack rails or in a compatible side-element slot).
 * Multiple groups may share the same `rack_design` (co-located multi-tier racks).
 */
export function rackDesignProblems(
  lib: Library,
  v: VirtualTopo,
  projectRackDesigns: readonly RackDesign[],
): Problem[] {
  const byId = new Map(projectRackDesigns.map((d) => [d.id, d]));
  const problems: Problem[] = [];
  for (const g of v.groups) {
    if (!g.rackDesign) continue;
    const design = byId.get(g.rackDesign);
    if (!design) {
      problems.push({ message: `group ${g.name}: rack_design "${g.rackDesign}" is not in Rack Designer` });
      continue;
    }
    const tpl = lib.racks.get(design.templateId);
    if (!tpl) {
      problems.push({
        message: `group ${g.name}: rack_design "${design.name}" (${design.id}) references unknown rack template "${design.templateId}"`,
      });
      continue;
    }
    if (!isItRackDesign(lib, design)) {
      const tplKind = tpl.kind;
      problems.push({
        message: `group ${g.name}: rack_design "${design.name}" (${design.id}) uses an infrastructure (${tplKind}) rack template instead of an IT rack template`,
      });
      continue;
    }
    if (g.deviceType) {
      const dev = lib.devices.get(g.deviceType);
      if (dev && unitSystemProblem(dev, tpl)) {
        problems.push({
          message: `group ${g.name}: rack_design "${design.name}" (${design.id}) uses a ${tpl.unitSystem} rack template, which does not fit ${dev.height.system} device ${dev.name} (${g.deviceType})`,
        });
        continue;
      }
      const hasRackMounted = design.placements.some(
        (p) => !isUnmountedPlacement(lib, design, p) && p.deviceId === g.deviceType,
      );
      if (!hasRackMounted) {
        const devDesc = dev ? `${dev.name} (${g.deviceType})` : g.deviceType;
        problems.push({
          message: `group ${g.name}: rack_design "${design.name}" (${design.id}) has no rack-mounted placement of ${devDesc}`,
        });
      }
    } else {
      const hasAnyItPlacement = design.placements.some((p) => {
        if (isUnmountedPlacement(lib, design, p)) return false;
        const dev = lib.devices.get(p.deviceId);
        return !dev || isTopoGroupDevice(dev);
      });
      if (!hasAnyItPlacement) {
        problems.push({
          message: `group ${g.name}: rack_design "${design.name}" (${design.id}) has no rack-mounted IT device placements`,
        });
      }
    }
  }
  return problems;
}

/**
 * Problems that need the Devices, Optics & Cables, and (when provided) Rack Designer modules: each group's hardware;
 * optional `rack_design` bindings; link ends that run at different speeds; and each link's cable validated against
 * both ends' pools, cages, modes, optics, and receptacle fanout.
 */
export function hardwareProblems(
  lib: Library,
  v: VirtualTopo,
  hw = topoHardware(lib, v),
  projectRackDesigns?: readonly import('../design/types').RackDesign[],
): Problem[] {
  const problems = [...hw.values()].flatMap((h) => h.problems);
  if (projectRackDesigns !== undefined) {
    problems.push(...rackDesignProblems(lib, v, projectRackDesigns));
  }
  const byName = new Map(v.groups.map((g) => [g.name, g]));
  for (const l of v.links) {
    const ga = byName.get(l.from.group); const gb = byName.get(l.to.group);
    const err = ga && gb ? linkSpeedProblem(l, ga, gb, hw) : undefined;
    if (err) problems.push({ message: err });
  }
  problems.push(...mediaProblems(lib, v, hw));
  return problems;
}

interface PackState {
  open: boolean;
  curU: number;
  curV: number;
  curL: number;
  assemblies: number;
}

function applyComponentRunToPackState(
  st: PackState,
  run: ComponentRun,
  maxU: number,
  maxV: number,
  maxL: number,
): void {
  const { uPhys, vPhys, links, repeat } = run;
  if (repeat <= 0) return;

  const singleAssemblies = Math.max(
    1,
    uPhys > 0 ? Math.ceil(uPhys / maxU) : 1,
    vPhys > 0 ? Math.ceil(vPhys / maxV) : 1,
    links > 0 ? Math.ceil(links / maxL) : 1,
  );
  if (singleAssemblies > 1) {
    st.open = false;
    st.curU = 0;
    st.curV = 0;
    st.curL = 0;
    st.assemblies += repeat * singleAssemblies;
    return;
  }

  let rem = repeat;
  if (st.open) {
    const fitU = uPhys > 0 ? Math.floor((maxU - st.curU) / uPhys) : rem;
    const fitV = vPhys > 0 ? Math.floor((maxV - st.curV) / vPhys) : rem;
    const fitL = links > 0 ? Math.floor((maxL - st.curL) / links) : rem;
    const fitInOpen = Math.max(0, Math.min(rem, fitU, fitV, fitL));
    if (fitInOpen > 0) {
      st.curU += fitInOpen * uPhys;
      st.curV += fitInOpen * vPhys;
      st.curL += fitInOpen * links;
      rem -= fitInOpen;
    }
    if (rem === 0) return;
    st.open = false;
    st.curU = 0;
    st.curV = 0;
    st.curL = 0;
  }

  const perCableComps = Math.max(
    1,
    Math.min(
      uPhys > 0 ? Math.floor(maxU / uPhys) : rem,
      vPhys > 0 ? Math.floor(maxV / vPhys) : rem,
      links > 0 ? Math.floor(maxL / links) : rem,
    ),
  );
  const fullCables = Math.floor((rem - 1) / perCableComps);
  const lastCount = rem - fullCables * perCableComps;
  st.assemblies += fullCables + 1;
  st.open = true;
  st.curU = lastCount * uPhys;
  st.curV = lastCount * vPhys;
  st.curL = lastCount * links;
}

function countPackedSliceRuns(
  plan: LinkCableRunPlan,
  maxU: number,
  maxV: number,
  maxL: number,
): number {
  const { sliceCount, sliceRuns } = plan;
  if (sliceCount <= 0 || sliceRuns.length === 0) return 0;

  const st: PackState = { open: false, curU: 0, curV: 0, curL: 0, assemblies: 0 };
  if (sliceRuns.length === 1) {
    const r = sliceRuns[0];
    applyComponentRunToPackState(st, { ...r, repeat: r.repeat * sliceCount }, maxU, maxV, maxL);
    return st.assemblies;
  }

  const seen = new Map<string, { slice: number; assemblies: number }>();
  let s = 0;
  while (s < sliceCount) {
    const stateKey = st.open ? `${st.curU},${st.curV},${st.curL}` : 'closed';
    const prev = seen.get(stateKey);
    if (prev !== undefined) {
      const cycleLen = s - prev.slice;
      const cycleAssemblies = st.assemblies - prev.assemblies;
      const cycles = Math.floor((sliceCount - s) / cycleLen);
      if (cycles > 0) {
        st.assemblies += cycles * cycleAssemblies;
        s += cycles * cycleLen;
        seen.clear();
        continue;
      }
    } else {
      seen.set(stateKey, { slice: s, assemblies: st.assemblies });
    }
    for (let i = 0; i < sliceRuns.length; i++) {
      applyComponentRunToPackState(st, sliceRuns[i], maxU, maxV, maxL);
    }
    s += 1;
  }
  return st.assemblies;
}

function sideCapacityForPool(
  lib: Library,
  g: VGroup | undefined,
  ghw: GroupHardware | undefined,
  pool: string,
  cableEnd: CableEnd,
  directAttach: boolean,
): OrientedSideCapacity {
  const port = g ? (g.poolNames[pool] ?? []).map((n) => ghw?.ports.get(n)).find((p) => !!p) : undefined;
  if (!port || !g) return {};
  const optic = resolveEffectivePoolOptic(lib, g, pool, ghw);
  return sideOrientedCapacity(port, optic, cableEnd, directAttach);
}

function computeLinkPerCable(
  lib: Library,
  ga: VGroup | undefined,
  gb: VGroup | undefined,
  link: VLink,
  hw: ReadonlyMap<string, GroupHardware>,
  cable: CableMedia,
  fromEnd: CableEnd,
  toEnd: CableEnd,
  directAttach: boolean,
): number {
  return resolveOrientedLinksPerCable(
    cable,
    sideCapacityForPool(lib, ga, hw.get(link.from.group), link.from.ports, fromEnd, directAttach),
    sideCapacityForPool(lib, gb, hw.get(link.to.group), link.to.ports, toEnd, directAttach),
    fromEnd,
    toEnd,
  );
}

export interface PlannedLinkCables {
  readonly fromEnd: CableEnd;
  readonly toEnd: CableEnd;
  readonly perCable: number;
  readonly qty: number;
  readonly receptacleBound?: { count: number; endCount: number };
}

/**
 * Orient `cable` on `link` and compute its exact physical assembly count (`qty`) and `perCable` capacity.
 * Returns `undefined` when `link.links === undefined` or `orientLinkCable` fails.
 */
export function planLinkCables(
  lib: Library,
  v: VirtualTopo,
  link: VLink,
  cable: CableMedia,
  hw: ReadonlyMap<string, GroupHardware>,
  groupByName?: ReadonlyMap<string, VGroup>,
): PlannedLinkCables | undefined {
  if (link.links === undefined) return undefined;
  const direct = isDirectAttach(cable.type);
  const graph = buildLinkReceptacleGraph(lib, v, link, direct, hw);
  const { fromEnd, toEnd, problem } = orientLinkCable(lib, v, link, cable, hw, undefined, graph);
  if (problem) return undefined;

  const byName = groupByName ?? new Map(v.groups.map((g) => [g.name, g]));
  const ga = byName.get(link.from.group);
  const gb = byName.get(link.to.group);
  const perCable = computeLinkPerCable(lib, ga, gb, link, hw, cable, fromEnd, toEnd, direct);

  if (link.links <= 0) {
    return { fromEnd, toEnd, perCable, qty: 0 };
  }

  const fromEndCount = Math.max(1, fromEnd.count);
  const toEndCount = Math.max(1, toEnd.count);
  const byLinks =
    perCable < 1 ? link.links * Math.max(1, Math.round(1 / perCable)) : Math.ceil(link.links / perCable);
  const byFrom = Math.ceil(graph.usedFromReceptacles / fromEndCount);
  const byTo = Math.ceil(graph.usedToReceptacles / toEndCount);
  const packedQty = graph.runPlan
    ? countPackedSliceRuns(graph.runPlan, fromEndCount, toEndCount, perCable)
    : Math.max(byFrom, byTo);
  const qty = perCable < 1 ? byLinks : Math.max(byLinks, packedQty);

  const receptacleBound =
    qty > byLinks
      ? byFrom >= byTo
        ? { count: graph.usedFromReceptacles, endCount: fromEndCount }
        : { count: graph.usedToReceptacles, endCount: toEndCount }
      : undefined;

  return {
    fromEnd,
    toEnd,
    perCable,
    qty,
    ...(receptacleBound ? { receptacleBound } : {}),
  };
}

/**
 * Resolve collision-free `<linkPrefix>` stems across `links` so `<linkPrefix>-<paddedDigits>` is globally unique:
 * keeps `link.name` untouched whenever it is unique across `links`, and appends `-<n>` only on duplicate names.
 */
export function resolveLinkCablePrefixes(links: readonly VLink[]): string[] {
  const bases = links.map((l) => l.name.trim() || `link-${l.index + 1}`);
  const counts = new Map<string, number>();
  for (const b of bases) {
    counts.set(b, (counts.get(b) ?? 0) + 1);
  }
  const taken = new Set<string>();
  for (const [b, c] of counts) {
    if (c === 1) taken.add(b);
  }
  return bases.map((b) => {
    if (!taken.has(b)) {
      taken.add(b);
      return b;
    }
    if ((counts.get(b) ?? 0) === 1) {
      return b;
    }
    let suffix = 2;
    let candidate = `${b}-${suffix}`;
    while (taken.has(candidate)) {
      suffix += 1;
      candidate = `${b}-${suffix}`;
    }
    taken.add(candidate);
    return candidate;
  });
}

function formatCableSeqId(prefix: string, seq: number, padWidth: number): string {
  return `${prefix}-${String(seq).padStart(padWidth, '0')}`;
}

/**
 * Validate `cable` on expanded `pairs` and assign physical `Cable ID`s (`<linkPrefix>-<paddedSeq>`) in `O(pairs)` time:
 * - `valid: false` -> empty `""` IDs;
 * - `perCable < 1` -> `k = Math.round(1 / perCable)` consecutive IDs per connection joined with `"; "`;
 * - `perCable >= 1` -> connected components of physical receptacles packed up to `(fromEnd.count, toEnd.count, perCable)`
 *   so co-bundled connections share the exact same `Cable ID` and total distinct IDs strictly equals `Link BOM` `qty`.
 */
export function assignLinkCableInstanceIds(
  lib: Library,
  v: VirtualTopo,
  link: VLink,
  cable: CableMedia,
  hw: ReadonlyMap<string, GroupHardware>,
  pairs: readonly RawPortPair[],
  linkPrefix: string,
): { valid: boolean; ids: string[]; qty: number } {
  const edgeCount = pairs.length;
  if (edgeCount === 0) return { valid: false, ids: [], qty: 0 };

  const byName = new Map(v.groups.map((g) => [g.name, g]));
  const ga = byName.get(link.from.group);
  const gb = byName.get(link.to.group);
  if (!ga || !gb) {
    return { valid: false, ids: new Array<string>(edgeCount).fill(''), qty: 0 };
  }

  const direct = isDirectAttach(cable.type);
  const ghwA = hw.get(ga.name);
  const ghwB = hw.get(gb.name);
  const opticA = resolveEffectivePoolOptic(lib, ga, link.from.ports, ghwA);
  const opticB = resolveEffectivePoolOptic(lib, gb, link.to.ports, ghwB);
  const tableA = buildPoolReceptacleTable(ga, link.from.ports, opticA, ghwA, direct);
  const tableB = buildPoolReceptacleTable(gb, link.to.ports, opticB, ghwB, direct);
  const enc = encodeRawPairsReceptacles(ga, gb, tableA, tableB, opticA, opticB, ghwA, ghwB, direct, pairs);

  // Build bipartite connected components and track each component's edge list in O(pairs) time.
  const uKeyToDense = new Map<number, number>();
  const vKeyToDense = new Map<number, number>();
  const uDenseLpr: (number | undefined)[] = [];
  const vDenseLpr: (number | undefined)[] = [];
  const uDensePhys: number[] = [];
  const vDensePhys: number[] = [];
  const uAdjTargets: number[][] = [];
  const uAdjLanes: number[][] = [];
  const uAdjIndexMaps: (Map<number, number> | undefined)[] = [];
  const vAdjTargets: number[][] = [];
  const uHeadEdge: number[] = [];
  const uTailEdge: number[] = [];
  const nextEdge = new Int32Array(edgeCount).fill(-1);

  let usedFromReceptacles = 0;
  let usedToReceptacles = 0;

  for (let e = 0; e < edgeCount; e++) {
    const uKey = enc.pairsU[e];
    const vKey = enc.pairsV[e];

    let u = uKeyToDense.get(uKey);
    if (u === undefined) {
      u = uDenseLpr.length;
      uKeyToDense.set(uKey, u);
      uDenseLpr.push(enc.uLprOf(uKey));
      const pU = enc.uPhysOf(uKey);
      uDensePhys.push(pU);
      usedFromReceptacles += pU;
      uAdjTargets.push([]);
      uAdjLanes.push([]);
      uAdjIndexMaps.push(undefined);
      uHeadEdge.push(e);
      uTailEdge.push(e);
    } else {
      nextEdge[uTailEdge[u]] = e;
      uTailEdge[u] = e;
    }

    let v = vKeyToDense.get(vKey);
    if (v === undefined) {
      v = vDenseLpr.length;
      vKeyToDense.set(vKey, v);
      vDenseLpr.push(enc.vLprOf(vKey));
      const pV = enc.vPhysOf(vKey);
      vDensePhys.push(pV);
      usedToReceptacles += pV;
      vAdjTargets.push([]);
    }

    const targets = uAdjTargets[u];
    const lanes = uAdjLanes[u];
    let idxMap = uAdjIndexMaps[u];
    const pos = idxMap ? (idxMap.get(v) ?? -1) : targets.indexOf(v);
    if (pos === -1) {
      const nextPos = targets.length;
      targets.push(v);
      lanes.push(1);
      vAdjTargets[v].push(u);
      if (idxMap) {
        idxMap.set(v, nextPos);
      } else if (targets.length === 16) {
        idxMap = new Map();
        for (let k = 0; k < targets.length; k++) idxMap.set(targets[k], k);
        uAdjIndexMaps[u] = idxMap;
      }
    } else {
      lanes[pos] += 1;
    }
  }

  const uTotal = uDenseLpr.length;
  const vTotal = vDenseLpr.length;
  const visitedU = new Uint8Array(uTotal);
  const visitedV = new Uint8Array(vTotal);
  const qU = new Int32Array(uTotal);
  const qV = new Int32Array(vTotal);
  const components: ReceptacleComponent[] = [];
  const compEdgeLists: number[][] = [];

  for (let uStart = 0; uStart < uTotal; uStart++) {
    if (visitedU[uStart]) continue;
    visitedU[uStart] = 1;
    let uHead = 0;
    let uTail = 0;
    let vHead = 0;
    let vTail = 0;
    qU[uTail++] = uStart;

    while (uHead < uTail || vHead < vTail) {
      while (uHead < uTail) {
        const u = qU[uHead++];
        const targets = uAdjTargets[u];
        for (let k = 0; k < targets.length; k++) {
          const v = targets[k];
          if (!visitedV[v]) {
            visitedV[v] = 1;
            qV[vTail++] = v;
          }
        }
      }
      while (vHead < vTail) {
        const v = qV[vHead++];
        const rev = vAdjTargets[v];
        for (let k = 0; k < rev.length; k++) {
          const u = rev[k];
          if (!visitedU[u]) {
            visitedU[u] = 1;
            qU[uTail++] = u;
          }
        }
      }
    }

    let multiPairs: ReceptacleMultiPair[] | undefined;
    let minFromPairCap: number | undefined;
    let minToPairCap: number | undefined;
    let uPhys = 0;
    let vPhys = 0;
    const compEdges: number[] = [];

    for (let idx = 0; idx < vTail; idx++) {
      vPhys += vDensePhys[qV[idx]];
    }
    for (let idx = 0; idx < uTail; idx++) {
      const u = qU[idx];
      const pU = uDensePhys[u];
      uPhys += pU;
      for (let e = uHeadEdge[u]; e !== -1; e = nextEdge[e]) {
        compEdges.push(e);
      }
      const fromLpr = uDenseLpr[u];
      const targets = uAdjTargets[u];
      const lanes = uAdjLanes[u];
      for (let k = 0; k < targets.length; k++) {
        const ln = lanes[k];
        const v = targets[k];
        const toLpr = vDenseLpr[v];
        const pV = vDensePhys[v];
        const fromCap = fromLpr !== undefined ? fromLpr * pV : undefined;
        const toCap = toLpr !== undefined ? toLpr * pU : undefined;
        if (fromCap !== undefined && (minFromPairCap === undefined || fromCap < minFromPairCap)) {
          minFromPairCap = fromCap;
        }
        if (toCap !== undefined && (minToPairCap === undefined || toCap < minToPairCap)) {
          minToPairCap = toCap;
        }
        if (ln > 1) {
          multiPairs ??= [];
          multiPairs.push({
            lanes: ln,
            fromLanesPerReceptacle: fromCap,
            toLanesPerReceptacle: toCap,
          });
        }
      }
    }

    components.push({
      uSize: uTail,
      vSize: vTail,
      uPhys,
      vPhys,
      links: compEdges.length,
      ...(minFromPairCap !== undefined ? { minFromPairCap } : {}),
      ...(minToPairCap !== undefined ? { minToPairCap } : {}),
      multiPairs: multiPairs ?? EMPTY_MULTI_PAIRS,
    });
    compEdgeLists.push(compEdges);
  }

  const graph: LinkReceptacleGraph = {
    usedFromReceptacles,
    usedToReceptacles,
    components,
    runPlan: { sliceCount: components.length > 0 ? 1 : 0, sliceRuns: compressComponentRuns(components) },
  };

  const { fromEnd, toEnd, problem } = orientLinkCable(lib, v, link, cable, hw, pairs, graph);
  if (problem) {
    return { valid: false, ids: new Array<string>(edgeCount).fill(''), qty: 0 };
  }

  const perCable = computeLinkPerCable(lib, ga, gb, link, hw, cable, fromEnd, toEnd, direct);

  if (perCable < 1) {
    const k = Math.max(1, Math.round(1 / perCable));
    const totalQty = edgeCount * k;
    const padWidth = Math.max(2, String(totalQty).length);
    const ids: string[] = new Array(edgeCount);
    let seq = 0;
    for (let e = 0; e < edgeCount; e++) {
      if (k === 1) {
        seq += 1;
        ids[e] = formatCableSeqId(linkPrefix, seq, padWidth);
      } else {
        const parts: string[] = new Array(k);
        for (let m = 0; m < k; m++) {
          seq += 1;
          parts[m] = formatCableSeqId(linkPrefix, seq, padWidth);
        }
        ids[e] = parts.join('; ');
      }
    }
    return { valid: true, ids, qty: totalQty };
  }

  const maxU = Math.max(1, fromEnd.count);
  const maxV = Math.max(1, toEnd.count);
  const maxL = perCable;
  const edgeAssembly = new Int32Array(edgeCount);
  let open = false;
  let curU = 0;
  let curV = 0;
  let curL = 0;
  let assemblies = 0;

    for (let cIdx = 0; cIdx < components.length; cIdx++) {
    const comp = components[cIdx];
    const compEdges = compEdgeLists[cIdx];
    const cUPhys = comp.uPhys ?? comp.uSize;
    const cVPhys = comp.vPhys ?? comp.vSize;
    const cLinks = comp.links ?? compEdges.length;
    const singleAssemblies = Math.max(
      1,
      cUPhys > 0 ? Math.ceil(cUPhys / maxU) : 1,
      cVPhys > 0 ? Math.ceil(cVPhys / maxV) : 1,
      cLinks > 0 ? Math.ceil(cLinks / maxL) : 1,
    );

    if (singleAssemblies > 1) {
      open = false;
      curU = 0;
      curV = 0;
      curL = 0;
      if (comp.uSize > 1) compEdges.sort((a, b) => a - b);
      const baseAssembly = assemblies + 1;
      assemblies += singleAssemblies;
      for (let idx = 0; idx < compEdges.length; idx++) {
        const bucket = Math.min(singleAssemblies - 1, Math.floor((idx * singleAssemblies) / compEdges.length));
        edgeAssembly[compEdges[idx]] = baseAssembly + bucket;
      }
      continue;
    }

    if (!open || curU + cUPhys > maxU || curV + cVPhys > maxV || curL + cLinks > maxL) {
      assemblies += 1;
      open = true;
      curU = cUPhys;
      curV = cVPhys;
      curL = cLinks;
    } else {
      curU += cUPhys;
      curV += cVPhys;
      curL += cLinks;
    }

    for (let idx = 0; idx < compEdges.length; idx++) {
      edgeAssembly[compEdges[idx]] = assemblies;
    }
  }

  const padWidth = Math.max(2, String(assemblies).length);
  const idTable: string[] = new Array(assemblies + 1);
  for (let a = 1; a <= assemblies; a++) {
    idTable[a] = formatCableSeqId(linkPrefix, a, padWidth);
  }
  const ids: string[] = new Array(edgeCount);
  for (let e = 0; e < edgeCount; e++) {
    ids[e] = idTable[edgeAssembly[e]];
  }
  return { valid: true, ids, qty: assemblies };
}

/** Mutable 5-integer cable-packing state carried across receptacle connected components and slices. */
export interface StreamingPackState {
  open: boolean;
  curU: number;
  curV: number;
  curL: number;
  assemblies: number;
}

/** Flat typed-array representation of physical receptacle connected components for a slice or link. */
export interface IndexedReceptacleComponents {
  readonly usedFromReceptacles: number;
  readonly usedToReceptacles: number;
  readonly components: ReceptacleComponent[];
  /** Concatenated local edge indices (`0 .. edgeCount - 1`) grouped by component `c` via `compOffsets[c .. c + 1]`. */
  readonly compEdgesFlat: Int32Array;
  readonly compOffsets: Int32Array;
}

/** Build `PoolReceptacleTable` pair for `(ga, link.from.ports)` and `(gb, link.to.ports)` on `cable`. */
export function buildStreamingPoolTables(
  lib: Library,
  ga: VGroup,
  gb: VGroup,
  link: VLink,
  cable: CableMedia,
  hw: ReadonlyMap<string, GroupHardware>,
): { direct: boolean; tableA: PoolReceptacleTable; tableB: PoolReceptacleTable } {
  const direct = isDirectAttach(cable.type);
  const ghwA = hw.get(ga.name);
  const ghwB = hw.get(gb.name);
  const opticA = resolveEffectivePoolOptic(lib, ga, link.from.ports, ghwA);
  const opticB = resolveEffectivePoolOptic(lib, gb, link.to.ports, ghwB);
  return {
    direct,
    tableA: buildPoolReceptacleTable(ga, link.from.ports, opticA, ghwA, direct),
    tableB: buildPoolReceptacleTable(gb, link.to.ports, opticB, ghwB, direct),
  };
}

/**
 * Build connected components and flat `compEdgesFlat` / `compOffsets` from slot typed arrays in `O(edgeCount)` time
 * without allocating `RawPortPair[]` or `number[][]` per-component JS arrays.
 */
export function buildIndexedComponentsFromSlots(
  edgeCount: number,
  fromMembers: Int32Array,
  fromSlots: Int32Array,
  toMembers: Int32Array,
  toSlots: Int32Array,
  maxMemberA: number,
  maxMemberB: number,
  tableA: PoolReceptacleTable,
  tableB: PoolReceptacleTable,
): IndexedReceptacleComponents {
  if (edgeCount === 0) {
    return {
      usedFromReceptacles: 0,
      usedToReceptacles: 0,
      components: [],
      compEdgesFlat: new Int32Array(0),
      compOffsets: new Int32Array([0]),
    };
  }

  const strideA = Math.max(1, tableA.localCount);
  const strideB = Math.max(1, tableB.localCount);
  const overflowBaseA = Math.max(1, maxMemberA) * strideA;
  const overflowBaseB = Math.max(1, maxMemberB) * strideB;

  const uKeyToDense = new Map<number, number>();
  const vKeyToDense = new Map<number, number>();
  const uDenseLpr: (number | undefined)[] = [];
  const vDenseLpr: (number | undefined)[] = [];
  const uDensePhys: number[] = [];
  const vDensePhys: number[] = [];
  const uAdjTargets: number[][] = [];
  const uAdjLanes: number[][] = [];
  const uAdjIndexMaps: (Map<number, number> | undefined)[] = [];
  const vAdjTargets: number[][] = [];
  const uHeadEdge: number[] = [];
  const uTailEdge: number[] = [];
  const nextEdge = new Int32Array(edgeCount).fill(-1);

  let usedFromReceptacles = 0;
  let usedToReceptacles = 0;

  for (let e = 0; e < edgeCount; e++) {
    const sA = fromSlots[e];
    const uKey = sA < tableA.slotCount ? fromMembers[e] * strideA + tableA.slotToLocal[sA] : overflowBaseA + e;
    const sB = toSlots[e];
    const vKey = sB < tableB.slotCount ? toMembers[e] * strideB + tableB.slotToLocal[sB] : overflowBaseB + e;

    let u = uKeyToDense.get(uKey);
    if (u === undefined) {
      u = uDenseLpr.length;
      uKeyToDense.set(uKey, u);
      const locA = uKey < overflowBaseA ? uKey % strideA : -1;
      uDenseLpr.push(locA >= 0 ? tableA.localLpr[locA] : undefined);
      const pU = locA >= 0 ? tableA.localPhys[locA] : 1;
      uDensePhys.push(pU);
      usedFromReceptacles += pU;
      uAdjTargets.push([]);
      uAdjLanes.push([]);
      uAdjIndexMaps.push(undefined);
      uHeadEdge.push(e);
      uTailEdge.push(e);
    } else {
      nextEdge[uTailEdge[u]] = e;
      uTailEdge[u] = e;
    }

    let v = vKeyToDense.get(vKey);
    if (v === undefined) {
      v = vDenseLpr.length;
      vKeyToDense.set(vKey, v);
      const locB = vKey < overflowBaseB ? vKey % strideB : -1;
      vDenseLpr.push(locB >= 0 ? tableB.localLpr[locB] : undefined);
      const pV = locB >= 0 ? tableB.localPhys[locB] : 1;
      vDensePhys.push(pV);
      usedToReceptacles += pV;
      vAdjTargets.push([]);
    }

    const targets = uAdjTargets[u];
    const lanes = uAdjLanes[u];
    let idxMap = uAdjIndexMaps[u];
    const pos = idxMap ? (idxMap.get(v) ?? -1) : targets.indexOf(v);
    if (pos === -1) {
      const nextPos = targets.length;
      targets.push(v);
      lanes.push(1);
      vAdjTargets[v].push(u);
      if (idxMap) {
        idxMap.set(v, nextPos);
      } else if (targets.length === 16) {
        idxMap = new Map();
        for (let k = 0; k < targets.length; k++) idxMap.set(targets[k], k);
        uAdjIndexMaps[u] = idxMap;
      }
    } else {
      lanes[pos] += 1;
    }
  }

  const uTotal = uDenseLpr.length;
  const vTotal = vDenseLpr.length;
  const visitedU = new Uint8Array(uTotal);
  const visitedV = new Uint8Array(vTotal);
  const qU = new Int32Array(uTotal);
  const qV = new Int32Array(vTotal);
  const components: ReceptacleComponent[] = [];
  const compEdgesFlat = new Int32Array(edgeCount);
  const offsetsList: number[] = [0];
  let flatWrite = 0;

  for (let uStart = 0; uStart < uTotal; uStart++) {
    if (visitedU[uStart]) continue;
    visitedU[uStart] = 1;
    let uHead = 0;
    let uTail = 0;
    let vHead = 0;
    let vTail = 0;
    qU[uTail++] = uStart;

    while (uHead < uTail || vHead < vTail) {
      while (uHead < uTail) {
        const u = qU[uHead++];
        const targets = uAdjTargets[u];
        for (let k = 0; k < targets.length; k++) {
          const v = targets[k];
          if (!visitedV[v]) {
            visitedV[v] = 1;
            qV[vTail++] = v;
          }
        }
      }
      while (vHead < vTail) {
        const v = qV[vHead++];
        const rev = vAdjTargets[v];
        for (let k = 0; k < rev.length; k++) {
          const u = rev[k];
          if (!visitedU[u]) {
            visitedU[u] = 1;
            qU[uTail++] = u;
          }
        }
      }
    }

    let multiPairs: ReceptacleMultiPair[] | undefined;
    let minFromPairCap: number | undefined;
    let minToPairCap: number | undefined;
    let uPhys = 0;
    let vPhys = 0;
    const startOff = flatWrite;

    for (let idx = 0; idx < vTail; idx++) {
      vPhys += vDensePhys[qV[idx]];
    }
    for (let idx = 0; idx < uTail; idx++) {
      const u = qU[idx];
      const pU = uDensePhys[u];
      uPhys += pU;
      for (let e = uHeadEdge[u]; e !== -1; e = nextEdge[e]) {
        compEdgesFlat[flatWrite++] = e;
      }
      const fromLpr = uDenseLpr[u];
      const targets = uAdjTargets[u];
      const lanes = uAdjLanes[u];
      for (let k = 0; k < targets.length; k++) {
        const ln = lanes[k];
        const v = targets[k];
        const toLpr = vDenseLpr[v];
        const pV = vDensePhys[v];
        const fromCap = fromLpr !== undefined ? fromLpr * pV : undefined;
        const toCap = toLpr !== undefined ? toLpr * pU : undefined;
        if (fromCap !== undefined && (minFromPairCap === undefined || fromCap < minFromPairCap)) {
          minFromPairCap = fromCap;
        }
        if (toCap !== undefined && (minToPairCap === undefined || toCap < minToPairCap)) {
          minToPairCap = toCap;
        }
        if (ln > 1) {
          multiPairs ??= [];
          multiPairs.push({
            lanes: ln,
            fromLanesPerReceptacle: fromCap,
            toLanesPerReceptacle: toCap,
          });
        }
      }
    }

    // Sort multi-uSize component edges once in ascending order (used iff `singleAssemblies > 1`).
    if (uTail > 1 && flatWrite - startOff > 1) {
      compEdgesFlat.subarray(startOff, flatWrite).sort();
    }

    components.push({
      uSize: uTail,
      vSize: vTail,
      uPhys,
      vPhys,
      links: flatWrite - startOff,
      ...(minFromPairCap !== undefined ? { minFromPairCap } : {}),
      ...(minToPairCap !== undefined ? { minToPairCap } : {}),
      multiPairs: multiPairs ?? EMPTY_MULTI_PAIRS,
    });
    offsetsList.push(flatWrite);
  }

  return {
    usedFromReceptacles,
    usedToReceptacles,
    components,
    compEdgesFlat,
    compOffsets: Int32Array.from(offsetsList),
  };
}

/** Advance `StreamingPackState` for one component `(cUPhys, cVPhys, cLinks)`, matching `assignLinkCableInstanceIds`. */
export function advanceStreamingPackState(
  st: StreamingPackState,
  cUPhys: number,
  cVPhys: number,
  cLinks: number,
  maxU: number,
  maxV: number,
  maxL: number,
): { singleAssemblies: number; baseAssembly: number } {
  const singleAssemblies = Math.max(
    1,
    cUPhys > 0 ? Math.ceil(cUPhys / maxU) : 1,
    cVPhys > 0 ? Math.ceil(cVPhys / maxV) : 1,
    cLinks > 0 ? Math.ceil(cLinks / maxL) : 1,
  );
  if (singleAssemblies > 1) {
    st.open = false;
    st.curU = 0;
    st.curV = 0;
    st.curL = 0;
    const baseAssembly = st.assemblies + 1;
    st.assemblies += singleAssemblies;
    return { singleAssemblies, baseAssembly };
  }
  if (!st.open || st.curU + cUPhys > maxU || st.curV + cVPhys > maxV || st.curL + cLinks > maxL) {
    st.assemblies += 1;
    st.open = true;
    st.curU = cUPhys;
    st.curV = cVPhys;
    st.curL = cLinks;
  } else {
    st.curU += cUPhys;
    st.curV += cVPhys;
    st.curL += cLinks;
  }
  return { singleAssemblies: 1, baseAssembly: st.assemblies };
}

/** Orient `cable` on `link` against pre-aggregated receptacle graph stats and return packing bounds `(maxU, maxV, perCable)`. */
export function orientStreamingLinkCable(
  lib: Library,
  v: VirtualTopo,
  ga: VGroup,
  gb: VGroup,
  link: VLink,
  cable: CableMedia,
  hw: ReadonlyMap<string, GroupHardware>,
  usedFromReceptacles: number,
  usedToReceptacles: number,
  components: readonly ReceptacleComponent[],
): { valid: boolean; maxU: number; maxV: number; perCable: number } {
  const deduped = dedupComponentShapes(components);
  const graph: LinkReceptacleGraph = {
    usedFromReceptacles,
    usedToReceptacles,
    components: deduped,
  };
  const { fromEnd, toEnd, problem } = orientLinkCable(lib, v, link, cable, hw, undefined, graph);
  if (problem) {
    return { valid: false, maxU: 1, maxV: 1, perCable: 1 };
  }
  const direct = isDirectAttach(cable.type);
  const perCable = computeLinkPerCable(lib, ga, gb, link, hw, cable, fromEnd, toEnd, direct);
  return {
    valid: true,
    maxU: Math.max(1, fromEnd.count),
    maxV: Math.max(1, toEnd.count),
    perCable,
  };
}

/** Pack `indexed` components into `edgeAssembly` (`0 .. edgeCount - 1`), mutating `st` across slices. */
export function packIndexedComponentsIntoAssemblies(
  indexed: IndexedReceptacleComponents,
  st: StreamingPackState,
  maxU: number,
  maxV: number,
  maxL: number,
  edgeAssembly: Int32Array,
): void {
  const { components, compEdgesFlat, compOffsets } = indexed;
  for (let cIdx = 0; cIdx < components.length; cIdx++) {
    const comp = components[cIdx];
    const start = compOffsets[cIdx];
    const end = compOffsets[cIdx + 1];
    const len = end - start;
    const cUPhys = comp.uPhys ?? comp.uSize;
    const cVPhys = comp.vPhys ?? comp.vSize;
    const cLinks = comp.links ?? len;
    const { singleAssemblies, baseAssembly } = advanceStreamingPackState(st, cUPhys, cVPhys, cLinks, maxU, maxV, maxL);
    if (singleAssemblies > 1) {
      for (let i = 0; i < len; i++) {
        const bucket = Math.min(singleAssemblies - 1, Math.floor((i * singleAssemblies) / len));
        edgeAssembly[compEdgesFlat[start + i]] = baseAssembly + bucket;
      }
    } else {
      for (let i = start; i < end; i++) {
        edgeAssembly[compEdgesFlat[i]] = baseAssembly;
      }
    }
  }
}
