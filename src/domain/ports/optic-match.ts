import type { Library } from '../library/library';
import type { PortGroup } from '../device/types';
import type { CableMedia, ConnectorGender, OpticDefinition } from '../optics/types';
import { parseMode } from '../device/breakout';
import { formFactorSpec, heatSinkOf, moduleFits } from './form-factors';
import { connectorsMate, genderFits, isMultiFiber, matingGender, MODULE_FACE_GENDER } from '../optics/connectors';
import { isDirectAttach } from '../optics/cable-types';

/** Total port speed of a breakout mode ("2x400G" -> 800). */
export function modeTotalGbps(mode: string): number {
  const m = parseMode(mode);
  return m ? m.fanout * m.speedGbps : 0;
}

/** True when the group is a CPO/NPO fiber port (no pluggable module). */
export function isEnginePort(group: PortGroup): boolean {
  return !!group.opticalEngine || formFactorSpec(group.formFactor).kind === 'fiber';
}

/** A transceiver fits a cage: form factor accepted and the same heat sink (IHS / RHS never mix). */
export function opticFitsCage(group: PortGroup, o: OpticDefinition): boolean {
  return moduleFits(group.formFactor, o.formFactor) && heatSinkOf(group) === heatSinkOf(o);
}

/** Modules that fit the cage and run at the mode's total speed. */
export function compatibleOptics(lib: Library, group: PortGroup, mode: string): OpticDefinition[] {
  if (isEnginePort(group)) return [];
  // Laser-source cages carry no data rate: any module of the cage form factor fits.
  if (group.role === 'laser') return lib.optics.items().filter((o) => opticFitsCage(group, o));
  const total = modeTotalGbps(mode);
  return lib.optics.items().filter((o) => opticFitsCage(group, o) && o.speedGbps === total);
}

/** Reach classes that are direct-attach cables, not transceivers. */
const DIRECT_REACH: Record<string, CableMedia['type']> = { DAC: 'copper-dac', AEC: 'aec', AOC: 'aoc' };

/** The direct-attach cable type a reach class stands for ("DAC" -> copper-dac), if any. */
export function directAttachType(reach: string | undefined): CableMedia['type'] | undefined {
  return reach ? DIRECT_REACH[reach.toUpperCase()] : undefined;
}

/** Per-plug speed (Gbps) on `side` of a direct-attach cable (`400G -> 2x 200G` has `400` on `a`, `200` on `b`). */
export function directAttachPlugGbps(media: CableMedia, side: 'a' | 'b'): number {
  const count = Math.max(1, media.ends[side].count);
  return media.speedGbps ? media.speedGbps / count : 0;
}

/** True when `side` of a direct-attach cable plugs into `cageFormFactor` (backward-compatible cages allowed) at `portGbps`. */
export function directAttachEndFits(
  media: CableMedia,
  side: 'a' | 'b',
  cageFormFactor: string,
  portGbps: number,
): boolean {
  if (!isDirectAttach(media.type)) return false;
  if (formFactorSpec(cageFormFactor).kind !== 'cage') return false;
  if (!moduleFits(cageFormFactor, media.ends[side].connector)) return false;
  const plugGbps = directAttachPlugGbps(media, side);
  return !plugGbps || !portGbps || plugGbps === portGbps;
}

/**
 * Which end of a direct-attach cable plugs into `group` at `mode`: `'a'` or `'b'` when the cable's two ends are
 * asymmetric (different per-plug speeds, connectors, or plug counts), or `'sym'` when both ends are interchangeable.
 */
export function directAttachMatchedSide(media: CableMedia, group: PortGroup, mode: string): 'a' | 'b' | 'sym' {
  const portGbps = modeTotalGbps(mode);
  const aFits = directAttachEndFits(media, 'a', group.formFactor, portGbps);
  const bFits = directAttachEndFits(media, 'b', group.formFactor, portGbps);
  if (aFits && !bFits) return 'a';
  if (bFits && !aFits) return 'b';
  if (aFits && bFits) {
    if (media.ends.a.connector !== media.ends.b.connector) {
      if (media.ends.a.connector === group.formFactor) return 'a';
      if (media.ends.b.connector === group.formFactor) return 'b';
    }
    if (media.ends.a.count !== media.ends.b.count) {
      return media.ends.a.count <= media.ends.b.count ? 'a' : 'b';
    }
  }
  return 'sym';
}

/** Number of plugs on the end of `media` that plugs into `group` at `mode` (e.g. `2` on the `2x 200G` breakout side). */
export function directAttachEndCount(media: CableMedia, group: PortGroup, mode: string): number {
  const side = directAttachMatchedSide(media, group, mode);
  if (side === 'a') return Math.max(1, media.ends.a.count);
  if (side === 'b') return Math.max(1, media.ends.b.count);
  const portGbps = modeTotalGbps(mode);
  const aFits = directAttachEndFits(media, 'a', group.formFactor, portGbps);
  const bFits = directAttachEndFits(media, 'b', group.formFactor, portGbps);
  if (aFits && bFits) return Math.max(1, Math.min(media.ends.a.count, media.ends.b.count));
  return 1;
}

/**
 * Which end of `media` attaches to a port with `(group, optic, reach, mode)`:
 * - `'a'` or `'b'` when the cable's two ends are asymmetric (different connectors, genders, per-plug speeds, or
 *   connector counts);
 * - `'sym'` when both ends are interchangeable (`ends.a.count === ends.b.count` and both fit identically).
 */
export function portCableMatchedSide(
  media: CableMedia,
  group: PortGroup,
  optic?: OpticDefinition,
  reach?: string,
  mode?: string,
): 'a' | 'b' | 'sym' {
  if (!optic && isDirectAttach(media.type)) {
    return directAttachMatchedSide(media, group, mode ?? `1x${group.speedGbps}G`);
  }
  const connector = cableConnector(group, optic, reach);
  const gender = expectedCableGender(group, optic);
  const fits = (e: CableMedia['ends']['a']) =>
    !connector || (connectorsMate(e.connector, connector) && genderFits(e.gender, gender, e.connector));
  const aFits = fits(media.ends.a);
  const bFits = fits(media.ends.b);
  if (aFits && !bFits) return 'a';
  if (bFits && !aFits) return 'b';
  if (aFits && bFits) {
    if (media.ends.a.count !== media.ends.b.count) {
      const m = mode ? parseMode(mode) : undefined;
      if (m && m.speedGbps > 0) {
        const linksPerLeg = m.fanout / cablesPerPort(group, optic);
        if (linksPerLeg > 1) {
          return media.ends.a.count < media.ends.b.count ? 'a' : 'b';
        }
        return media.ends.a.count > media.ends.b.count ? 'a' : 'b';
      }
      if (connector && media.ends.a.connector !== media.ends.b.connector) {
        const portConn = connector.trim().toUpperCase();
        if (media.ends.a.connector.trim().toUpperCase() === portConn) return 'a';
        if (media.ends.b.connector.trim().toUpperCase() === portConn) return 'b';
      }
      if (gender && media.ends.a.gender !== media.ends.b.gender) {
        if (media.ends.a.gender === gender) return 'a';
        if (media.ends.b.gender === gender) return 'b';
      }
      return media.ends.a.count >= media.ends.b.count ? 'a' : 'b';
    }
    if (connector && media.ends.a.connector !== media.ends.b.connector) {
      const portConn = connector.trim().toUpperCase();
      if (media.ends.a.connector.trim().toUpperCase() === portConn) return 'a';
      if (media.ends.b.connector.trim().toUpperCase() === portConn) return 'b';
    }
    if (gender && media.ends.a.gender !== media.ends.b.gender) {
      if (media.ends.a.gender === gender) return 'a';
      if (media.ends.b.gender === gender) return 'b';
    }
  }
  return 'sym';
}

/**
 * Number of connectors on the end of `media` that attaches to `(group, optic, reach, mode)`
 * (e.g. `18` on an `18x MMC-16F` trunk, `4` on the `4x LC` fanout end of an `MPO-12 -> 4x LC` breakout,
 * or `1` on the `MPO-12` trunk end).
 */
export function portCableEndCount(
  media: CableMedia,
  group: PortGroup,
  optic?: OpticDefinition,
  reach?: string,
  mode?: string,
): number {
  if (!optic && isDirectAttach(media.type)) {
    return directAttachEndCount(media, group, mode ?? `1x${group.speedGbps}G`);
  }
  const side = portCableMatchedSide(media, group, optic, reach, mode);
  if (side === 'a') return Math.max(1, media.ends.a.count);
  if (side === 'b') return Math.max(1, media.ends.b.count);
  const connector = cableConnector(group, optic, reach);
  const gender = expectedCableGender(group, optic);
  const fits = (e: CableMedia['ends']['a']) =>
    !connector || (connectorsMate(e.connector, connector) && genderFits(e.gender, gender, e.connector));
  if (fits(media.ends.a) && fits(media.ends.b)) {
    return Math.max(1, Math.min(media.ends.a.count, media.ends.b.count));
  }
  return 1;
}

/** DAC / AEC / AOC cables with an end whose plug fits the cage and whose per-plug speed matches the mode. */
export function directAttachCables(lib: Library, group: PortGroup, mode: string, reach?: string): CableMedia[] {
  if (isEnginePort(group) || group.role === 'laser') return [];
  const total = modeTotalGbps(mode);
  const type = directAttachType(reach);
  return lib.cableMedia.items().filter(
    (c) =>
      isDirectAttach(c.type) &&
      (!type || c.type === type) &&
      (directAttachEndFits(c, 'a', group.formFactor, total) || directAttachEndFits(c, 'b', group.formFactor, total)),
  );
}

/**
 * Module type of a reach class: variants of one optical interface share a type — "2xDR4+" (2 km), "2xDR4 LPO"
 * are 2xDR4, "DR4-2" is DR4 — and the 4-lane parallel SMF family is one type: PSM4 at <= 100G, DR4 above.
 * Matching key only; show it with `moduleTypeLabel`.
 */
export function moduleType(reach: string | undefined): string | undefined {
  if (!reach) return undefined;
  const t = reach.trim().replace(/[\s-].*$/, '').replace(/\+$/, '');
  return t.replace(/PSM4$/i, 'DR4');
}

/** Name of a module type on a port: the 4-lane parallel SMF type is PSM4 on <= 100G ports, DR4 above. */
export function moduleTypeLabel(type: string | undefined, portSpeedGbps: number): string | undefined {
  return type === 'DR4' && portSpeedGbps <= 100 ? 'PSM4' : type;
}

/**
 * Modules of one type for a cage: the cage takes the form factor (QSFP-DD takes QSFP56/28; QSFP28 does not
 * take QSFP-DD), same module type, speed <= the physical port speed. Fastest first.
 */
export function modulesOfType(lib: Library, group: PortGroup, type: string): OpticDefinition[] {
  if (isEnginePort(group)) return [];
  const t = moduleType(type);
  return lib.optics.items()
    .filter((o) => opticFitsCage(group, o) && o.speedGbps <= group.speedGbps && moduleType(o.reach) === t)
    .sort((a, b) => b.speedGbps - a.speedGbps || a.name.localeCompare(b.name));
}

/**
 * Module types available for a port: engine reaches for CPO/NPO; otherwise the types of every module the cage
 * takes at <= port speed, plus DAC / AEC / AOC when a direct-attach cable of that kind fits the cage at the mode.
 */
export function reachOptions(lib: Library, group: PortGroup, mode: string): string[] {
  if (isEnginePort(group)) return group.reaches ?? [];
  const direct = Object.keys(DIRECT_REACH).filter((r) => directAttachCables(lib, group, mode, r).length);
  const types = lib.optics.items()
    .filter((o) => o.reach && opticFitsCage(group, o) && o.speedGbps <= group.speedGbps)
    .map((o) => moduleTypeLabel(moduleType(o.reach), group.speedGbps)!);
  return [...new Set([...direct, ...types])];
}

/**
 * The module used on a port: a pinned module if it fits cage + speed (+ reach when set),
 * otherwise the first catalog module matching cage + speed + reach.
 */
export function pickOptic(lib: Library, group: PortGroup, mode: string, reach?: string, opticId?: string): OpticDefinition | undefined {
  if (opticId) {
    // A pinned module: laser-source cages ignore speedGbps/reach and match cage form factor + heat sink;
    // regular transceiver cages also check <= port speed and chosen module type when set.
    const pinned = lib.optics.get(opticId);
    const ok =
      pinned &&
      opticFitsCage(group, pinned) &&
      (group.role === 'laser' ||
        (pinned.speedGbps <= group.speedGbps && (!reach || moduleType(pinned.reach) === moduleType(reach))));
    if (ok) return pinned;
  }
  if (group.role === 'laser') return undefined;
  // DAC / AEC / AOC: the cable plugs into the cage itself, no transceiver.
  if (!reach || directAttachType(reach)) return undefined;
  // Auto: the module of that type running the mode's speed, else the fastest of that type the port takes.
  // Among equals: the plain pluggable module over pigtail / LPO variants, then the exact reach.
  const total = modeTotalGbps(mode);
  const rank = (o: OpticDefinition) => (o.packaging === 'pigtail' ? 4 : 0) + (/LPO/i.test(o.reach) ? 2 : 0) + (o.reach === reach ? 0 : 1);
  const of = modulesOfType(lib, group, reach);
  const atSpeed = of.filter((o) => o.speedGbps === total).sort((a, b) => rank(a) - rank(b));
  return atSpeed[0] ?? of[0];
}

/**
 * Cable connector a reach class implies (one per module leg): parallel optics (DR4, PSM4, SR4, DR8, SR8 and
 * their 2x variants) use MPO (MPO-8 / MPO-12 mate; 8-lane = MPO-16); duplex optics (DR1, FR4, LR4, ER4, ZR,
 * SR/LR/ER of SFP) use LC. Undefined for unknown / direct-attach reaches.
 */
export function connectorForReach(reach: string | undefined): string | undefined {
  if (!reach) return undefined;
  const base = reach.trim().toUpperCase().replace(/^\d+X\s*/, '').split(/[\s-]/)[0].replace(/\+$/, '');
  if (/^(DR|SR|VR)8$/.test(base)) return 'MPO-16';
  if (/^(DR4|PSM4|SR4|VR4)$/.test(base)) return 'MPO-12';
  if (/^(DR1?|FR\d*|LR\d*|ER\d*|ZR|SR|LH)$/.test(base)) return 'LC';
  return undefined;
}

/** Number of optical legs a reach class implies ("2xDR4+" -> 2, "DR8" -> 1); undefined when reach has no known optical connector. */
export function legsForReach(reach: string | undefined): number | undefined {
  if (!connectorForReach(reach) || !reach) return undefined;
  const n = Number(/^(\d+)x/i.exec(reach.trim())?.[1]);
  return n > 0 ? n : 1;
}

/**
 * Connector a cable must have on this port: the port itself (CPO/NPO), the module's fiber connector, the one an
 * optical reach implies, or — no module in the cage — the cage form factor (a DAC / AEC / AOC plugs in there).
 */
export function cableConnector(group: PortGroup, optic?: OpticDefinition, reach?: string): string | undefined {
  if (isEnginePort(group)) return group.formFactor;
  if (!optic) return connectorForReach(reach) ?? group.formFactor;
  return optic.fiberConnector ? optic.fiberConnector.replace(/^\d+x\s*/i, '') : optic.formFactor;
}

/** Cable connectors on the face of one port: count x connector (e.g. 2x DR4 module -> 2 x MPO-12). */
export interface PortConnectors {
  count: number;
  connector: string;
  /** Gender of the cable end this connector takes (fiber port setting; female into a module face; pigtail: opposite of its leg). */
  cableGender?: ConnectorGender;
}

/**
 * Physical cable connectors a port exposes: the module's fiber connector(s), or — for CPO/NPO fiber ports —
 * the port itself, which is one connector whatever the reach (an MMC-16 carries 2xDR4 on its 16 fibers;
 * split it with a Y-cable). None for DAC/AOC/laser or an empty cage.
 */
export function portConnectors(group: PortGroup, optic?: OpticDefinition): PortConnectors | undefined {
  if (group.role === 'laser') return undefined;
  const connector = isEnginePort(group) ? group.formFactor : optic?.fiberConnector.replace(/^\d+x\s*/i, '');
  if (!connector) return undefined;
  return { count: cablesPerPort(group, optic), connector, cableGender: expectedCableGender(group, optic) };
}

/**
 * Gender of the cable end a port takes: the fiber port's own setting; a module face is pinned, so it takes a
 * female end; a pigtail leg takes the opposite of its own gender.
 */
export function expectedCableGender(group: PortGroup, optic?: OpticDefinition): ConnectorGender | undefined {
  if (isEnginePort(group)) return isMultiFiber(group.formFactor) ? group.cableGender : undefined;
  if (!optic) return undefined;
  if (optic.packaging === 'pigtail') return isMultiFiber(optic.fiberConnector.replace(/^\d+x\s*/i, '')) ? matingGender(optic.pigtail?.gender) : undefined;
  return isMultiFiber(optic.fiberConnector.replace(/^\d+x\s*/i, '')) ? matingGender(MODULE_FACE_GENDER) : undefined;
}

/**
 * Cables needed per port: the multiplier of the module's fiber connector ("2x MPO-12" -> 2).
 * CPO/NPO fiber ports are a single connector: 1.
 */
export function cablesPerPort(group: PortGroup, optic?: OpticDefinition): number {
  if (isEnginePort(group)) return Math.max(1, group.connectorsPerPort ?? 1);
  const text = optic?.fiberConnector;
  const n = Number(/^(\d+)x/i.exec(text ?? '')?.[1]);
  return n > 0 ? n : 1;
}

/** Fiber type a reach class needs: SR/VR = multimode, every other optical reach = single-mode. */
export function fiberTypeFor(reach: string | undefined): 'fiber-sm' | 'fiber-mm' | undefined {
  const r = reach?.trim();
  if (!r || /DAC|AEC|AOC|ELS/i.test(r)) return undefined;
  return /SR|VR/i.test(r) ? 'fiber-mm' : 'fiber-sm';
}

/** True when `cable` fits a port with `(group, optic, reach, mode)` (connector, gender, fiber type, or direct-attach cage/speed/kind). */
export function portCableFits(
  group: PortGroup,
  cable: CableMedia,
  optic?: OpticDefinition,
  reach?: string,
  mode?: string,
): boolean {
  if (group.role === 'laser') return false;
  // Empty cage: only direct-attach cables plug in (of the reach's kind when one is set).
  if (!optic && formFactorSpec(group.formFactor).kind === 'cage' && !isEnginePort(group) && !connectorForReach(reach)) {
    if (!isDirectAttach(cable.type)) return false;
    const type = directAttachType(reach);
    if (type && cable.type !== type) return false;
    const total = modeTotalGbps(mode ?? `1x${group.speedGbps}G`);
    return (
      directAttachEndFits(cable, 'a', group.formFactor, total) ||
      directAttachEndFits(cable, 'b', group.formFactor, total)
    );
  }
  if (cable.type === 'power' || isDirectAttach(cable.type)) return false;
  const connector = cableConnector(group, optic, reach);
  const reachFiber = fiberTypeFor(optic?.reach ?? reach);
  const pigtailFiber = optic?.packaging === 'pigtail' ? optic.pigtail?.fiberType : undefined;
  const gender = expectedCableGender(group, optic);
  // An end fits when its connector mates and it is the gender the port takes.
  const endFits = (e: CableMedia['ends']['a']) =>
    !connector || (connectorsMate(e.connector, connector) && genderFits(e.gender, gender, e.connector));
  return (
    (endFits(cable.ends.a) || endFits(cable.ends.b)) &&
    (!reachFiber || !cable.type.startsWith('fiber') || cable.type === reachFiber) &&
    (!pigtailFiber || !cable.type.startsWith('fiber') || cable.type === pigtailFiber)
  );
}

/** Cables whose connector matches the port/module and whose fiber type matches the reach (and pigtail fiber when attached). */
export function compatibleCables(lib: Library, group: PortGroup, optic?: OpticDefinition, reach?: string, mode?: string): CableMedia[] {
  if (group.role === 'laser') return [];
  return lib.cableMedia.items().filter((c) => portCableFits(group, c, optic, reach, mode));
}
