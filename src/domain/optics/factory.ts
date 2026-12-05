import { connectorsMate, isMultiFiber } from './connectors';
import type { CableMedia, OpticDefinition, OpticPackaging, Pigtail } from './types';
import { connectorForReach, fiberTypeFor, legsForReach } from '../ports/optic-match';

/** `fiberConnector` implied by a pigtail: "MPO-12" for one leg, "2x MPO-12" for two. */
export function pigtailConnector(p: Pigtail): string {
  return p.count > 1 ? `${p.count}x ${p.connector}` : p.connector;
}

/** Parse a `fiberConnector` string ("2x MPO-12" -> `{ count: 2, connector: "MPO-12" }`, "LC" -> `{ count: 1, connector: "LC" }`). */
export function parseFiberConnector(fiberConnector: string | undefined): { count: number; connector: string } | undefined {
  const raw = fiberConnector?.trim();
  if (!raw) return undefined;
  const m = /^(\d+)x\s*(.+)$/i.exec(raw);
  if (m) {
    const count = Math.max(1, Number(m[1]));
    const connector = m[2].trim();
    return connector ? { count, connector } : undefined;
  }
  return { count: 1, connector: raw };
}

/** Default pigtail specification derived from an optic's current `fiberConnector` and `reach`. */
export function defaultPigtailFor(o: Pick<OpticDefinition, 'fiberConnector' | 'reach'>): Pigtail {
  const parsed = parseFiberConnector(o.fiberConnector);
  const count = parsed?.count ?? legsForReach(o.reach) ?? 1;
  const connector = parsed?.connector ?? connectorForReach(o.reach) ?? 'MPO-12';
  const fiberType = fiberTypeFor(o.reach) ?? 'fiber-sm';
  return {
    count,
    connector,
    fiberType,
    lengthM: 1,
    ...(isMultiFiber(connector) ? { gender: 'female' } : {}),
  };
}

/** Applies a pigtail change and keeps `fiberConnector` in sync. */
export function withPigtail(o: OpticDefinition, pigtail: Pigtail): OpticDefinition {
  return { ...o, pigtail, fiberConnector: pigtailConnector(pigtail) };
}

/** Switches packaging; converting a module to pigtail preserves/derives its leg count, connector, gender, and fiber type. */
export function withPackaging(o: OpticDefinition, packaging: OpticPackaging): OpticDefinition {
  if (packaging === 'module') {
    const rest = { ...o, packaging };
    delete rest.pigtail;
    return rest;
  }
  return withPigtail({ ...o, packaging }, o.pigtail ?? defaultPigtailFor(o));
}

/**
 * Applies a `reach` edit to a module or pigtail optic:
 * - known optical reaches update connector, leg count, multi-fiber gender default (`female`), and `fiber-sm` / `fiber-mm`;
 * - unknown or partial reaches preserve the current connector / pigtail settings.
 */
export function withOpticReach(o: OpticDefinition, reach: string): OpticDefinition {
  const c = connectorForReach(reach);
  if (!c) return { ...o, reach };
  const count = legsForReach(reach) ?? 1;
  if (o.packaging === 'pigtail') {
    const prev = o.pigtail ?? defaultPigtailFor({ ...o, reach });
    const connector = prev.connector && connectorsMate(prev.connector, c) ? prev.connector : c;
    const fiberType = fiberTypeFor(reach) ?? prev.fiberType;
    const nextPigtail: Pigtail = {
      count,
      connector,
      fiberType,
      lengthM: prev.lengthM,
      ...(isMultiFiber(connector) ? { gender: prev.gender ?? 'female' } : {}),
    };
    return withPigtail({ ...o, reach }, nextPigtail);
  }
  const fiberConnector = count > 1 ? `${count}x ${c}` : c;
  return { ...o, reach, fiberConnector };
}

/**
 * Applies a `formFactor` edit to an optic: switching a pluggable module into `ELSFP` (external laser source)
 * resets untouched transceiver defaults (`800G DR8 MPO-16 500m`) to `0G ELS` with no front fiber connector.
 */
export function withOpticFormFactor(o: OpticDefinition, formFactor: string): OpticDefinition {
  if (
    formFactor === 'ELSFP' &&
    o.formFactor !== 'ELSFP' &&
    o.packaging === 'module' &&
    o.speedGbps === 800 &&
    o.reach === 'DR8' &&
    o.fiberConnector === 'MPO-16' &&
    o.reachM === 500
  ) {
    return { ...o, formFactor: 'ELSFP', speedGbps: 0, reach: 'ELS', fiberConnector: '', reachM: 0 };
  }
  return { ...o, formFactor };
}

/** Connector or leg-count mismatch against `o.reach` (applies to both `module` and `pigtail` optics). */
export function connectorMismatch(o: OpticDefinition): string | undefined {
  const want = connectorForReach(o.reach);
  const parsed = parseFiberConnector(o.fiberConnector);
  if (!want || !parsed) return undefined;
  const wantLegs = legsForReach(o.reach) ?? 1;
  const label = want === 'MPO-12' ? 'MPO-8/12' : want;
  if (!connectorsMate(want, parsed.connector)) {
    return `${o.reach} uses ${wantLegs > 1 ? `${wantLegs}x ${label}` : label}, not ${o.fiberConnector}.`;
  }
  if (parsed.count !== wantLegs) {
    return `${o.reach} uses ${wantLegs} ${wantLegs === 1 ? 'leg' : 'legs'} (${wantLegs > 1 ? `${wantLegs}x ${label}` : label}), not ${parsed.count} (${o.fiberConnector}).`;
  }
  return undefined;
}

/** Pigtail `fiberType` (`Single-mode` vs `Multimode`) mismatch against a known optical `o.reach`. */
export function pigtailFiberMismatch(o: OpticDefinition): string | undefined {
  if (o.packaging !== 'pigtail' || !o.pigtail) return undefined;
  if (!connectorForReach(o.reach)) return undefined;
  const want = fiberTypeFor(o.reach);
  if (!want || o.pigtail.fiberType === want) return undefined;
  const wantLabel = want === 'fiber-mm' ? 'Multimode (MMF)' : 'Single-mode (SMF)';
  const haveLabel = o.pigtail.fiberType === 'fiber-mm' ? 'Multimode (MMF)' : 'Single-mode (SMF)';
  return `${o.reach} uses ${wantLabel} fiber, not ${haveLabel}.`;
}

export function newOptic(id: string, packaging: OpticPackaging): OpticDefinition {
  const base: OpticDefinition = {
    id, name: packaging === 'pigtail' ? 'New pigtail optic' : 'New optic module', packaging,
    formFactor: 'OSFP', speedGbps: 800, reach: 'DR8', fiberConnector: 'MPO-16', reachM: 500, powerW: 15,
  };
  return packaging === 'pigtail' ? withPackaging(base, 'pigtail') : base;
}

export function newCable(id: string): CableMedia {
  return {
    id, name: 'New cable', type: 'fiber-sm', fiberCount: 2, mapping: 'straight', color: '#60a5fa',
    ends: { a: { count: 1, connector: 'LC', fibers: 2 }, b: { count: 1, connector: 'LC', fibers: 2 } },
  };
}
