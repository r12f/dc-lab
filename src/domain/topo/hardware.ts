import type { Library } from '../library/library';
import type { BreakoutProfile, DeviceDefinition, PortGroup } from '../device/types';
import type { CableEnd, CableMedia, OpticDefinition } from '../optics/types';
import { parseMode } from '../device/breakout';
import { resolvePort } from '../device/port-settings';
import {
  cablesPerPort,
  compatibleCables,
  directAttachType,
  expectedCableGender,
  fiberTypeFor,
  isEnginePort,
  modeTotalGbps,
  opticFitsCage,
} from '../ports/optic-match';
import { formFactorSpec, heatSinkOf, moduleFits } from '../ports/form-factors';
import { isDirectAttach } from '../optics/cable-types';
import { connectorsMate, genderFits, isMultiFiber, matingGender, MODULE_FACE_GENDER } from '../optics/connectors';
import { fiberMap } from '../optics/fiber-map';
import { formatGbps } from '../units';
import { expandVirtualLink, expandVirtualLinks, type RawPortPair } from './expand';
import { portNumber, type Problem, type VEnd, type VGroup, type VLink, type VirtualTopo } from './virtual';

/** A topology port on its device type: the device port (cage) it sits in and the cage's breakout. */
export interface DevicePort {
  /** Device port, `<port group id>/<index>`: the data port of the name's number. */
  cage: string;
  /** Port group of the cage. */
  group: PortGroup;
  /** Breakout mode of the cage under the matched profile ("2x400G"). */
  mode: string;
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

/** A device type's data ports in front-panel order (its data port groups in order, each port in order). */
export function dataPorts(device: DeviceDefinition): DataPorts {
  return device.ports.filter((g) => g.role === 'data')
    .flatMap((g) => Array.from({ length: g.count }, (_, i) => ({ ref: `${g.id}/${i + 1}`, group: g })));
}

/**
 * The device port (cage) a pool port names: `fe1` -> port 1 of port group `fe`; any other prefix -> the data port of
 * that number in front-panel order (`etp12b` -> the 12th). Undefined: no number, or no such port.
 */
export function cageOf(device: DeviceDefinition, data: DataPorts, name: string): { ref: string; group: PortGroup } | undefined {
  const p = portNumber(name);
  if (!p) return undefined;
  const own = device.ports.find((g) => g.id === p.prefix);
  if (own) return p.n >= 1 && p.n <= own.count ? { ref: `${own.id}/${p.n}`, group: own } : undefined;
  return data[p.n - 1];
}

/** Port groups of the cages a pool's ports sit in. */
export function poolCageGroups(device: DeviceDefinition, g: VGroup, pool: string, data = dataPorts(device)): PortGroup[] {
  return [...new Set((g.poolNames[pool] ?? []).map((n) => cageOf(device, data, n)?.group).filter((x): x is PortGroup => !!x))];
}

/** Pool ports that name no device port (no number, or no port of that number). */
function numberProblems(device: DeviceDefinition, g: VGroup, data: DataPorts): Problem[] {
  const problems: Problem[] = [];
  for (const [pool, names] of Object.entries(g.poolNames)) {
    const none = names.filter((n) => !portNumber(n));
    const past = names.filter((n) => !!portNumber(n) && !cageOf(device, data, n));
    if (none.length) problems.push({ message: `group ${g.name}: pool ${pool} port ${firstOf(none)} has no port number` });
    if (past.length) problems.push({ message: `group ${g.name}: pool ${pool} names ${firstOf(past)}, ${device.name} has no such port (${data.length} data ports)` });
  }
  return problems;
}

/** Optics set on a group's pools: known, fitting the cages, matching heat sink, and no faster than the cage. */
function poolOpticProblems(lib: Library, g: VGroup, device: DeviceDefinition | undefined, data: DataPorts): Problem[] {
  const problems: Problem[] = [];
  const say = (message: string) => problems.push({ message: `group ${g.name}: pool ${message}` });
  const cages = (pool: string) => (device ? poolCageGroups(device, g, pool, data) : []);
  for (const [pool, id] of Object.entries(g.poolOptics)) {
    const o = lib.optics.get(id);
    if (!o) { say(`${pool} optic "${id}" is not in Optics & Cables`); continue; }
    for (const cg of cages(pool)) {
      if (!moduleFits(cg.formFactor, o.formFactor)) say(`${pool}: ${o.name} does not fit the ${cg.formFactor} cages`);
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
}

function buildLinkSide(lib: Library, end: VEnd, group: VGroup, ghw: GroupHardware | undefined): LinkSideInfo {
  const device = ghw?.device;
  const cages = device ? poolCageGroups(device, group, end.ports) : [];
  const resolvedPorts = (group.poolNames[end.ports] ?? [])
    .map((n) => ghw?.ports.get(n))
    .filter((p): p is DevicePort => !!p);
  const opticId = group.poolOptics[end.ports];
  const optic = opticId ? lib.optics.get(opticId) : undefined;
  return { end, group, device, cages, resolvedPorts, opticId, optic };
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

function dacEndProblem(linkName: string, c: CableMedia, cableEnd: CableEnd, side: LinkSideInfo): string | undefined {
  if (side.opticId) {
    return `${linkName}: ${c.name} plugs into the cage itself, so ${side.group.name} ${side.end.ports} takes no optic`;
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
      const badPort = side.resolvedPorts.find((dp) => modeTotalGbps(dp.mode) !== plugGbps);
      if (badPort) {
        return `${linkName}: ${c.name} runs ${formatGbps(plugGbps)} per plug, ${side.group.name} ${side.end.ports} runs ${badPort.mode}`;
      }
    } else {
      const badCg = side.cages.find((cg) => plugGbps > cg.speedGbps);
      if (badCg) {
        return `${linkName}: ${c.name} runs ${formatGbps(plugGbps)} per plug, ${side.group.name} ${side.end.ports} cages are ${formatGbps(badCg.speedGbps)}`;
      }
    }
  }
  return undefined;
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
    if (!genderFits(cableEnd.gender, expGender)) {
      return `${linkName}: ${c.name} does not fit ${side.optic.name} on ${side.group.name} ${side.end.ports}`;
    }
    const fiber = fiberTypeFor(side.optic.reach);
    if (fiber && c.type.startsWith('fiber') && c.type !== fiber) {
      return `${linkName}: ${c.name} does not fit ${side.optic.name} on ${side.group.name} ${side.end.ports}`;
    }
    for (const cg of side.cages) {
      if (!compatibleCables(lib, cg, side.optic).some((x) => x.id === c.id)) {
        return `${linkName}: ${c.name} does not fit ${side.optic.name} on ${side.group.name} ${side.end.ports}`;
      }
    }
    return undefined;
  }

  if (side.cages.length > 0) {
    if (side.cages.every((cg) => formFactorSpec(cg.formFactor).kind === 'copper')) {
      const ok =
        copperPatch &&
        side.cages.every((cg) => connectorsMate(cableEnd.connector, cg.formFactor) && genderFits(cableEnd.gender, cg.cableGender));
      return ok ? undefined : `${linkName}: ${c.name} does not fit ${side.group.name} ${side.end.ports}`;
    }
    if (side.cages.every((cg) => isEnginePort(cg))) {
      const ok =
        !copperPatch &&
        side.cages.every(
          (cg) =>
            connectorsMate(cableEnd.connector, cg.formFactor) &&
            genderFits(cableEnd.gender, expectedCableGender(cg)) &&
            compatibleCables(lib, cg).some((x) => x.id === c.id),
        );
      return ok ? undefined : `${linkName}: ${c.name} does not fit ${side.group.name} ${side.end.ports}`;
    }
  }

  return copperPatch
    ? `${linkName}: ${c.name} does not fit ${side.group.name} ${side.end.ports}`
    : `${linkName}: ${c.name} needs an optic in ${side.group.name} ${side.end.ports}`;
}

function sideLinksPerEnd(side: LinkSideInfo, cableEnd: CableEnd): number | undefined {
  const port = side.resolvedPorts[0];
  if (!port) return undefined;
  return (cableEnd.count * port.fanout) / cablesPerPort(port.group, side.optic);
}

function orientedLinksPerCable(sideA: LinkSideInfo, sideB: LinkSideInfo, fromEnd: CableEnd, toEnd: CableEnd): number {
  const fromPer = sideLinksPerEnd(sideA, fromEnd);
  const toPer = sideLinksPerEnd(sideB, toEnd);
  return fromPer !== undefined && toPer !== undefined
    ? Math.min(fromPer, toPer)
    : (fromPer ?? toPer ?? Math.max(1, Math.min(fromEnd.count, toEnd.count)));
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

/**
 * Connected plug-component dimensions `(a, b)` of `cable` in its native `ends.a -> ends.b` orientation:
 * - direct-attach (`DAC` / `AEC` / `AOC`): `(ends.a.count, ends.b.count)` (`1×1` straight, `1×K` / `K×1` breakout);
 * - optical cables (`fiberMap(cable).links.length > 0`): largest connected component `(A_c, B_c)` of `fiberMap(cable).pairs`
 *   (`1×1` for `1x1` patch and `NxN` straight trunks, `1×K` / `K×1` for breakouts and `N×(K·N)` breakout trunks, `A×B` for shuffles);
 * - copper patch cables without fiber lanes (`Cat6A`): `(1, 1)` for equal-count straight cables, else reduced ratio.
 */
export function cablePlugComponent(cable: CableMedia): { a: number; b: number } {
  const aCount = Math.max(1, cable.ends.a.count);
  const bCount = Math.max(1, cable.ends.b.count);
  if (isDirectAttach(cable.type)) {
    return { a: aCount, b: bCount };
  }
  const fm = fiberMap(cable);
  if (fm.links.length === 0) {
    if (cable.mapping === 'shuffle') return { a: aCount, b: bCount };
    const gcd = (x: number, y: number): number => (y === 0 ? x : gcd(y, x % y));
    const g = gcd(aCount, bCount);
    return { a: aCount / g, b: bCount / g };
  }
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
  return { a: maxA, b: maxB };
}

interface ReceptacleComponent {
  readonly uSize: number;
  readonly vSize: number;
  readonly multiPairs: readonly {
    readonly lanes: number;
    readonly fromLanesPerReceptacle?: number;
    readonly toLanesPerReceptacle?: number;
  }[];
}

/** Physical receptacle bipartite multigraph of an expanded `VLink`. */
export interface LinkReceptacleGraph {
  readonly usedFromReceptacles: number;
  readonly usedToReceptacles: number;
  readonly components: readonly ReceptacleComponent[];
}

function resolveEndpointReceptacle(
  optic: OpticDefinition | undefined,
  ghw: GroupHardware | undefined,
  directAttach: boolean,
  memberIdx: number,
  poolPort: string,
  fallbackIdx: number,
): { key: string; lpr?: number; physCount: number } {
  const dp = poolPort ? ghw?.ports.get(poolPort) : undefined;
  if (!dp) {
    return {
      key: poolPort ? `${memberIdx}\u0000p\u0000${poolPort}` : `${memberIdx}\u0000u\u0000${fallbackIdx}`,
      physCount: 1,
    };
  }
  const r = directAttach ? 1 : cablesPerPort(dp.group, optic);
  const lpr = dp.fanout / r;
  const laneIdx = portNumber(poolPort)?.lane ?? 0;
  const recIdx = lpr > 0 ? Math.floor(laneIdx / lpr) : 0;
  return {
    key: `${memberIdx}\u0000c\u0000${dp.cage}\u0000${recIdx}`,
    lpr,
    physCount: lpr < 1 ? Math.max(1, Math.round(1 / lpr)) : 1,
  };
}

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
  const byName = new Map(v.groups.map((g) => [g.name, g]));
  const ga = byName.get(link.from.group);
  const gb = byName.get(link.to.group);
  if (!ga || !gb) return { usedFromReceptacles: 0, usedToReceptacles: 0, components: [] };

  const pairs = rawPairs ?? expandVirtualLink(v, link);
  if (!pairs.length) return { usedFromReceptacles: 0, usedToReceptacles: 0, components: [] };

  const ghwA = hw.get(ga.name);
  const ghwB = hw.get(gb.name);
  const opticA = ga.poolOptics[link.from.ports] ? lib.optics.get(ga.poolOptics[link.from.ports]) : undefined;
  const opticB = gb.poolOptics[link.to.ports] ? lib.optics.get(gb.poolOptics[link.to.ports]) : undefined;

  const uMeta = new Map<string, { lpr?: number; physCount: number }>();
  const vMeta = new Map<string, { lpr?: number; physCount: number }>();
  const uAdj = new Map<string, Map<string, number>>();
  const vAdj = new Map<string, string[]>();

  for (let i = 0; i < pairs.length; i++) {
    const p = pairs[i];
    const u = resolveEndpointReceptacle(opticA, ghwA, directAttach, p.fromMemberIdx, p.fromPoolPort, i);
    const vNode = resolveEndpointReceptacle(opticB, ghwB, directAttach, p.toMemberIdx, p.toPoolPort, i);
    if (!uMeta.has(u.key)) uMeta.set(u.key, { lpr: u.lpr, physCount: u.physCount });
    if (!vMeta.has(vNode.key)) vMeta.set(vNode.key, { lpr: vNode.lpr, physCount: vNode.physCount });

    let neighbors = uAdj.get(u.key);
    if (!neighbors) {
      neighbors = new Map<string, number>();
      uAdj.set(u.key, neighbors);
    }
    const prev = neighbors.get(vNode.key) ?? 0;
    neighbors.set(vNode.key, prev + 1);
    if (prev === 0) {
      const rev = vAdj.get(vNode.key);
      if (rev) rev.push(u.key);
      else vAdj.set(vNode.key, [u.key]);
    }
  }

  let usedFromReceptacles = 0;
  for (const m of uMeta.values()) usedFromReceptacles += m.physCount;
  let usedToReceptacles = 0;
  for (const m of vMeta.values()) usedToReceptacles += m.physCount;

  const visitedU = new Set<string>();
  const visitedV = new Set<string>();
  const components: ReceptacleComponent[] = [];

  for (const uStart of uAdj.keys()) {
    if (visitedU.has(uStart)) continue;
    const compU: string[] = [];
    const compV: string[] = [];
    const qU: string[] = [uStart];
    const qV: string[] = [];
    visitedU.add(uStart);

    while (qU.length > 0 || qV.length > 0) {
      while (qU.length > 0) {
        const uKey = qU.pop()!;
        compU.push(uKey);
        for (const vKey of uAdj.get(uKey)?.keys() ?? []) {
          if (!visitedV.has(vKey)) {
            visitedV.add(vKey);
            qV.push(vKey);
          }
        }
      }
      while (qV.length > 0) {
        const vKey = qV.pop()!;
        compV.push(vKey);
        for (const uKey of vAdj.get(vKey) ?? []) {
          if (!visitedU.has(uKey)) {
            visitedU.add(uKey);
            qU.push(uKey);
          }
        }
      }
    }

    const multiPairs: {
      lanes: number;
      fromLanesPerReceptacle?: number;
      toLanesPerReceptacle?: number;
    }[] = [];
    for (const uKey of compU) {
      const fromLpr = uMeta.get(uKey)?.lpr;
      for (const [vKey, lanes] of uAdj.get(uKey) ?? []) {
        if (lanes > 1) {
          multiPairs.push({
            lanes,
            fromLanesPerReceptacle: fromLpr,
            toLanesPerReceptacle: vMeta.get(vKey)?.lpr,
          });
        }
      }
    }
    components.push({ uSize: compU.length, vSize: compV.length, multiPairs });
  }

  return { usedFromReceptacles, usedToReceptacles, components };
}

function receptacleFanoutProblem(
  link: VLink,
  cable: CableMedia,
  aComp: number,
  bComp: number,
  graph: LinkReceptacleGraph,
): string | undefined {
  for (const comp of graph.components) {
    if (comp.uSize > aComp || comp.vSize > bComp) {
      return `${link.name}: ${cable.name} connects ${aComp}×${bComp} receptacles per assembly, ${link.from.group} ${link.from.ports} → ${link.to.group} ${link.to.ports} fans out ${comp.uSize}×${comp.vSize}`;
    }
    for (const mp of comp.multiPairs) {
      if (bComp > 1 && mp.fromLanesPerReceptacle !== undefined) {
        const maxLanes = Math.floor(mp.fromLanesPerReceptacle / bComp);
        if (mp.lanes > maxLanes) {
          return `${link.name}: ${cable.name} carries at most ${maxLanes} lane${maxLanes === 1 ? '' : 's'} per receptacle pair, ${link.from.group} ${link.from.ports} → ${link.to.group} ${link.to.ports} runs ${mp.lanes} parallel links per pair`;
        }
      }
      if (aComp > 1 && mp.toLanesPerReceptacle !== undefined) {
        const maxLanes = Math.floor(mp.toLanesPerReceptacle / aComp);
        if (mp.lanes > maxLanes) {
          return `${link.name}: ${cable.name} carries at most ${maxLanes} lane${maxLanes === 1 ? '' : 's'} per receptacle pair, ${link.from.group} ${link.from.ports} → ${link.to.group} ${link.to.ports} runs ${mp.lanes} parallel links per pair`;
        }
      }
    }
  }
  return undefined;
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
  if (!isDataCable(cable)) {
    return { fromEnd: cable.ends.a, toEnd: cable.ends.b, problem: `${link.name}: ${cable.name} is not a data cable` };
  }

  const sideA = buildLinkSide(lib, link.from, ga, hw.get(ga.name));
  const sideB = buildLinkSide(lib, link.to, gb, hw.get(gb.name));
  if ((sideA.opticId && !sideA.optic) || (sideB.opticId && !sideB.optic)) {
    return { fromEnd: cable.ends.a, toEnd: cable.ends.b, problem: `${link.name}: unknown pool optic` };
  }

  const direct = isDirectAttach(cable.type);
  const endErr = (ce: CableEnd, side: LinkSideInfo): string | undefined =>
    direct ? dacEndProblem(link.name, cable, ce, side) : patchEndProblem(lib, link.name, cable, ce, side);

  const baseComp = cablePlugComponent(cable);
  const symmetric = cable.ends.a.count === cable.ends.b.count && baseComp.a === baseComp.b;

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
  const abCap = abEndOk ? orientedLinksPerCable(sideA, sideB, cable.ends.a, cable.ends.b) : -1;
  const baCap = baEndOk ? orientedLinksPerCable(sideA, sideB, cable.ends.b, cable.ends.a) : -1;
  const preferredEndChosen = abEndOk && (!baEndOk || abCap >= baCap) ? abPair : baPair;

  const speedErr = linkSpeedProblem(link, ga, gb, hw);
  if (speedErr) return { ...preferredEndChosen, problem: speedErr };

  const graph = precomputedGraph ?? buildLinkReceptacleGraph(lib, v, link, direct, hw, rawPairs);
  const abFanoutErr = abEndOk ? receptacleFanoutProblem(link, cable, baseComp.a, baseComp.b, graph) : undefined;
  const baFanoutErr = baEndOk ? receptacleFanoutProblem(link, cable, baseComp.b, baseComp.a, graph) : undefined;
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

/** Validate every `link.cable` across `v.links` against both ends' pools, cages, modes, optics, and receptacle fanout. */
function mediaProblems(lib: Library, v: VirtualTopo, hw: ReadonlyMap<string, GroupHardware>): Problem[] {
  const byName = new Map(v.groups.map((g) => [g.name, g]));
  const expandedByLink = expandVirtualLinks(v.groups, v.links);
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
    const speedErr = linkSpeedProblem(link, ga, gb, hw);
    const oriented = orientLinkCable(lib, v, link, c, hw, expandedByLink.get(link));
    if (oriented.problem && oriented.problem !== speedErr) problems.push({ message: oriented.problem });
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
  if (!ga || !gb || linkSpeedProblem(link, ga, gb, hw)) return [];

  const rawPairs = expandVirtualLink(v, link);
  let optGraph: LinkReceptacleGraph | undefined;
  let dacGraph: LinkReceptacleGraph | undefined;
  const graphFor = (direct: boolean): LinkReceptacleGraph => {
    if (direct) {
      dacGraph ??= buildLinkReceptacleGraph(lib, v, link, true, hw, rawPairs);
      return dacGraph;
    }
    optGraph ??= buildLinkReceptacleGraph(lib, v, link, false, hw, rawPairs);
    return optGraph;
  };

  return lib.cableMedia
    .items()
    .filter((c) => !orientLinkCable(lib, v, link, c, hw, rawPairs, graphFor(isDirectAttach(c.type))).problem)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Topology ports of a group under one breakout profile: a port's number picks the data port (cage), whose mode the
 * profile gives as a Rack Designer placement with that profile gets it (`resolvePort`). A cage broken out n ways
 * holds sub-ports `<port>a` … (lane letters a, b, …); unbroken (fanout 1), the plain name.
 */
function resolveGroup(lib: Library, device: DeviceDefinition, g: VGroup, profile: BreakoutProfile, data: DataPorts): Map<string, DevicePort> {
  const ports = new Map<string, DevicePort>();
  for (const names of Object.values(g.poolNames)) {
    for (const name of names) {
      const num = portNumber(name);
      const d = num && cageOf(device, data, name);
      if (!num || !d || ports.has(name)) continue;
      const port = resolvePort(lib, device, d.ref, profile);
      const m = port && parseMode(port.mode);
      if (!port || !m) continue;
      if (m.fanout > 1 ? num.lane === undefined || num.lane >= m.fanout : num.lane !== undefined) continue;
      ports.set(name, { cage: d.ref, group: d.group, mode: port.mode, fanout: m.fanout, speedGbps: m.speedGbps });
    }
  }
  return ports;
}

/**
 * A profile that gives a group's ports; how many cages the group uses it leaves unset (native defaults), and how
 * many it fits a module in that no port of the group uses.
 */
interface Fit { profile: BreakoutProfile; ports: Map<string, DevicePort>; unset: number; spare: number }

/** What the group's ports need that a profile does not give (undefined: it gives them all). */
function misfit(lib: Library, g: VGroup, ports: Map<string, DevicePort>): string | undefined {
  for (const names of Object.values(g.poolNames)) {
    const p = names.find((n) => !ports.has(n));
    if (p !== undefined) return `no port ${p}`;
  }
  // A pool's optic carries its cages' mode: an 800G module runs 2x400G or 8x100G, a 400G module 1x400G or 1x200G.
  for (const [pool, id] of Object.entries(g.poolOptics)) {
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
function closeness(lib: Library, device: DeviceDefinition, profile: BreakoutProfile, data: DataPorts, ports: Map<string, DevicePort>): Pick<Fit, 'unset' | 'spare'> {
  const busy = new Map([...ports.values()].map((p) => [p.cage, p.group]));
  let unset = 0;
  for (const [ref, group] of busy) if (!profile.overrides[ref] && !profile.groupDefaults[group.id]) unset++;
  let spare = 0;
  for (const { ref } of data) {
    if (busy.has(ref)) continue;
    const r = resolvePort(lib, device, ref, profile);
    if (r && (r.optic || directAttachType(r.reach))) spare++;
  }
  return { unset, spare };
}

/** Speeds of a pool's ports on the device type (empty without one). */
export function poolSpeeds(g: VGroup, hw: Pick<GroupHardware, 'ports'>, pool: string): number[] {
  return [...new Set((g.poolNames[pool] ?? []).map((p) => hw.ports.get(p)?.speedGbps).filter((s): s is number => s !== undefined))];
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
    return sa.length === 1 && sb.length === 1 && sa[0] === sb[0];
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
  const out = new Map<string, GroupHardware>();
  const fits = new Map<string, Fit[]>();
  for (const g of v.groups) {
    const problems: Problem[] = [];
    const device = lib.devices.get(g.deviceType);
    if (g.deviceType && !device) problems.push({ message: `group ${g.name}: device type "${g.deviceType}" is not in the Devices module` });
    const data = device ? dataPorts(device) : [];
    problems.push(...poolOpticProblems(lib, g, device, data));
    out.set(g.name, { device, ports: new Map(), problems });
    if (!device || !Object.keys(g.poolNames).length) continue;
    const numbers = numberProblems(device, g, data);
    if (numbers.length) { problems.push(...numbers); continue; }
    const ok: Fit[] = [];
    const missed = new Map<string, string[]>();
    for (const profile of device.breakoutProfiles) {
      const ports = resolveGroup(lib, device, g, profile, data);
      const why = misfit(lib, g, ports);
      if (why === undefined) ok.push({ profile, ports, ...closeness(lib, device, profile, data, ports) });
      else missed.set(why, [...(missed.get(why) ?? []), `"${profile.name}"`]);
    }
    if (ok.length) fits.set(g.name, ok.sort((a, b) => a.unset - b.unset || a.spare - b.spare));
    else {
      const each = [...missed].map(([why, profiles]) => `${profiles.join(', ')}: ${why}`).join('; ');
      problems.push({ message: `group ${g.name}: no breakout profile of ${device.name} gives its ports (${each})` });
    }
  }
  for (const [name, f] of chooseFits(v, fits)) out.set(name, { ...out.get(name)!, profile: f.profile, ports: f.ports });
  return out;
}

/**
 * Problems that need the Devices and Optics & Cables modules: each group's hardware; link ends that run at different
 * speeds; and each link's cable validated against both ends' pools, cages, modes, optics, and receptacle fanout.
 */
export function hardwareProblems(lib: Library, v: VirtualTopo, hw = topoHardware(lib, v)): Problem[] {
  const problems = [...hw.values()].flatMap((h) => h.problems);
  const byName = new Map(v.groups.map((g) => [g.name, g]));
  for (const l of v.links) {
    const ga = byName.get(l.from.group); const gb = byName.get(l.to.group);
    const err = ga && gb ? linkSpeedProblem(l, ga, gb, hw) : undefined;
    if (err) problems.push({ message: err });
  }
  problems.push(...mediaProblems(lib, v, hw));
  return problems;
}
