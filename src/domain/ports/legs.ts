import type { ResolvedPort } from '../device/port-settings';
import type { PortGroup } from '../device/types';
import { parseMode } from '../device/breakout';
import { formatGbps } from '../units';
import { directAttachEndFits, fiberTypeFor, portConnectors } from './optic-match';
import { connectorsMate, genderedConnector, genderFits, isMultiFiber } from '../optics/connectors';
import { isDirectAttach } from '../optics/cable-types';
import type { CableMedia, ConnectorGender } from '../optics/types';

/**
 * One physical cable connector of a port and the traffic it carries: a 2xDR4 module running 8x100G has two
 * legs, each "4x100G DR4" on an MPO-12. Ports without a module connector (empty cage, DAC/AEC/AOC, RJ45, LC
 * fiber ports) are a single leg whose connector is the port itself; `index` is then undefined.
 */
export interface PortLeg {
  /** 1-based leg (cable endpoint `connector`); undefined = the port itself. */
  index?: number;
  connector: string;
  /** Lanes on this leg: "4x100G", "400G"; empty for unrated ports. */
  mode: string;
  /** Reach class on this leg: "DR4" for each leg of a 2xDR4 module. */
  reach?: string;
  /** Explicit attached pigtail fiber type (`fiber-sm` / `fiber-mm`), if any. */
  fiberType?: 'fiber-sm' | 'fiber-mm';
  /** Max optical / transceiver reach in metres (`> 0`), from the plugged optic, pigtail, or CPO/NPO engine. */
  reachM?: number;
  /** Display name of the optic or CPO/NPO engine imposing `reachM` (e.g. `"800G OSFP 2xSR4 RHS"`, `"CPO DR8"`). */
  opticName?: string;
  /** "4x100G DR4 MPO-12". */
  label: string;
  /** Total speed of the port's mode (Gbps), for direct-attach cable speed checks. */
  portGbps: number;
  /** Gender of the cable end this leg takes (shown in the label: "MPO-12F" = plug a female end in). */
  cableGender?: ConnectorGender;
}

export interface EndpointReachLimit {
  reachM: number;
  opticName: string;
}

/** Tightest optical reach limit (`reachM > 0`) among attached endpoint legs, if any. */
export function minEndpointReach(legs: Iterable<PortLeg | undefined>): EndpointReachLimit | undefined {
  let best: EndpointReachLimit | undefined;
  for (const leg of legs) {
    if (!leg?.reachM || leg.reachM <= 0) continue;
    const opticName = leg.opticName ?? leg.reach ?? 'optic';
    if (!best || leg.reachM < best.reachM) {
      best = { reachM: leg.reachM, opticName };
    }
  }
  return best;
}

/** Standard IEEE optical reach (m) for native CPO/NPO optical engine ports (which have no pluggable optic item). */
export function engineReachM(reach: string | undefined, portGbps: number): number | undefined {
  if (!reach) return undefined;
  const trimmed = reach.trim();
  const mult = /^(\d+)x\s*(.+)$/i.exec(trimmed);
  const legCount = mult ? Math.max(1, Number(mult[1])) : 1;
  const core = (mult ? mult[2] : trimmed).replace(/\s+.*$/, '');
  const legGbps = portGbps > 0 ? portGbps / legCount : 0;
  if (/^VR\d*$/i.test(core)) return 50;
  const sr = /^SR(\d+)?$/i.test(core) ? /^SR(\d+)?$/i.exec(core) : null;
  if (sr) {
    const lanes = sr[1] ? Math.max(1, Number(sr[1])) : 1;
    return legGbps > 0 && legGbps / lanes >= 200 ? 50 : 100;
  }
  if (/^(DR\d*|PSM4)(\+|-2)$/i.test(core)) return 2000;
  if (/^(DR\d*|PSM4)$/i.test(core)) return 500;
  if (/^(FR\d*|CWDM4)\+?$/i.test(core)) return 2000;
  if (/^LR\d*-6$/i.test(core)) return 6000;
  if (/^LR\d*$/i.test(core)) return 10000;
  if (/^ER\d*$/i.test(core)) return 40000;
  if (/^ZR\d*$/i.test(core)) return 120000;
  return undefined;
}

/** The share of a port mode on one of `legs` legs: 8x100G over 2 legs -> "4x100G"; 800G over 2 -> "400G". */
export function legMode(mode: string, legs: number): string {
  const m = parseMode(mode);
  if (!m || m.speedGbps === 0) return '';
  const per = m.fanout % legs === 0 ? { fanout: m.fanout / legs, speed: m.speedGbps } : { fanout: 1, speed: (m.fanout * m.speedGbps) / legs };
  return per.fanout === 1 ? formatGbps(per.speed) : `${per.fanout}x${formatGbps(per.speed)}`;
}

/** Reach of one leg: "2xDR4" over 2 legs -> "DR4"; otherwise unchanged. */
export function legReach(reach: string | undefined, legs: number): string | undefined {
  if (!reach) return undefined;
  const m = /^(\d+)x\s*(.+)$/i.exec(reach.trim());
  return m && Number(m[1]) === legs ? m[2] : reach;
}

export function portLegs(group: PortGroup, r: ResolvedPort | undefined): PortLeg[] {
  const mode = r?.mode ?? '';
  const m = parseMode(mode);
  const portGbps = m ? m.fanout * m.speedGbps : 0;
  let reachM: number | undefined;
  let opticName: string | undefined;
  if (r?.optic && r.optic.reachM > 0) {
    reachM = r.optic.reachM;
    opticName = r.optic.name;
  } else if (group.opticalEngine) {
    const effReach = r?.reach || (group.reaches?.length === 1 ? group.reaches[0] : undefined);
    const em = engineReachM(effReach, portGbps || group.speedGbps);
    if (em && effReach) {
      reachM = em;
      opticName = `${group.opticalEngine.toUpperCase()} ${effReach}`;
    }
  }
  const reachMeta = reachM ? { reachM, opticName } : {};
  const conns = r ? portConnectors(group, r.optic) : undefined;
  if (!conns) {
    const lm = legMode(mode, 1);
    const reach = r?.reach;
    const cableGender = isMultiFiber(group.formFactor) ? group.cableGender : undefined;
    return [{ connector: group.formFactor, mode: lm, reach, ...reachMeta, portGbps, cableGender,
      label: [lm, reach, genderedConnector(group.formFactor, cableGender)].filter(Boolean).join(' ') }];
  }
  const lm = legMode(mode, conns.count);
  const reach = legReach(r?.reach, conns.count);
  const fiberType = r?.optic?.packaging === 'pigtail' ? r.optic.pigtail?.fiberType : undefined;
  return Array.from({ length: conns.count }, (_, i) => ({
    index: i + 1, connector: conns.connector, mode: lm, reach, ...(fiberType ? { fiberType } : {}), ...reachMeta,
    portGbps, cableGender: conns.cableGender,
    label: [lm, reach, genderedConnector(conns.connector, conns.cableGender)].filter(Boolean).join(' '),
  }));
}

/** True when a cable end fits a leg: connector/cage mates; fiber type matches the reach; direct-attach per-plug speed matches. */
export function endFits(media: CableMedia, side: 'a' | 'b', leg: PortLeg | undefined): boolean {
  if (!leg) return false;
  const end = media.ends[side];
  if (!genderFits(end.gender, leg.cableGender, end.connector)) return false;
  if (isDirectAttach(media.type)) return directAttachEndFits(media, side, leg.connector, leg.portGbps);
  if (!connectorsMate(end.connector, leg.connector)) return false;
  const fiber = fiberTypeFor(leg.reach);
  return (!fiber || !media.type.startsWith('fiber') || media.type === fiber)
    && (!leg.fiberType || !media.type.startsWith('fiber') || media.type === leg.fiberType);
}
