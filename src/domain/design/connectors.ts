import type { Library } from '../library/library';
import { directAttachPlugGbps, fiberTypeFor, portConnectors } from '../ports/optic-match';
import { minEndpointReach, type PortLeg } from '../ports/legs';
import { formFactorSpec, moduleFits } from '../ports/form-factors';
import { isDirectAttach } from '../optics/cable-types';
import { connectorsMate, genderFits } from '../optics/connectors';
import { formatGbps, unitsIn } from '../units';
import { cableRunEndOrientation, effectiveLengthM, estimateLengthM, isCompatibleCableRun, unboundCableRunDiagnostics } from './cabling';
import { resolvePlacedPort } from './optics';
import { canonicalEndpoint, crossRackKeys, endpointKey, resolvedPortLegs } from './cross-rack';
import { findPlacementInstance, isUnmountedPlacement, placementInstanceLabel, placementProblem, resolveBasePlacement } from './placement';
import { placedDevice } from './sizing';
import type { CableEndpoint, CableRun, RackDesign } from './types';

/** Connector legs of a port of a placed device: e.g. 2 x MPO-12 for a 2xDR4 module. */
export function endpointLegs(lib: Library, design: RackDesign, placementId: string, portRef: string) {
  const p = findPlacementInstance(lib, design, placementId);
  const d = p && lib.devices.get(p.deviceId);
  if (!p || !d || !portRef) return undefined;
  const r = resolvePlacedPort(lib, d, p, portRef);
  return r ? portConnectors(r.group, r.optic) : undefined;
}

/** How many cable ends sit on each connector/port (placement + port + leg); > 1 = used twice. Cached per (lib, design). */
const usesCache = new WeakMap<Library, WeakMap<RackDesign, Map<string, number>>>();
function connectorUses(lib: Library, design: RackDesign): Map<string, number> {
  let byDesign = usesCache.get(lib);
  if (!byDesign) {
    byDesign = new WeakMap();
    usesCache.set(lib, byDesign);
  }
  let m = byDesign.get(design);
  if (!m) {
    m = new Map();
    for (const c of design.cables) {
      const qty = Math.max(1, c.quantity);
      for (const e of [...c.from, ...c.to]) {
        if (!e.portRef) continue;
        const k = endpointKey(canonicalEndpoint(lib, design, e));
        m.set(k, (m.get(k) ?? 0) + qty);
      }
    }
    byDesign.set(design, m);
  }
  return m;
}

const crossCache = new WeakMap<Library, WeakMap<RackDesign, Set<string>>>();
function cachedCrossRackKeys(lib: Library, design: RackDesign): Set<string> {
  let byDesign = crossCache.get(lib);
  if (!byDesign) {
    byDesign = new WeakMap();
    crossCache.set(lib, byDesign);
  }
  let s = byDesign.get(design);
  if (!s) {
    s = crossRackKeys(design, lib);
    byDesign.set(design, s);
  }
  return s;
}

/** Human-readable endpoint, e.g. "SW1 osfp/3.2" (leg 2 of port osfp/3). */
export function endpointLabel(design: RackDesign, ep: CableEndpoint): string {
  const lbl = placementInstanceLabel(design, ep.placementId);
  const port = ep.portRef ? ` ${ep.portRef}${ep.connector ? `.${ep.connector}` : ''}` : '';
  return `${lbl ?? '?'}${port}`;
}

/**
 * Trims unbound (`portRef === ''`) excess endpoints from the end of `eps` down to `maxCount` (at least 1).
 * Explicitly bound endpoints (`portRef !== ''`) are preserved so switching cables never silently drops wired ports.
 */
export function trimEndpointsForEndCount(eps: CableEndpoint[], maxCount: number): CableEndpoint[] {
  const max = Math.max(1, maxCount);
  if (eps.length <= max) return eps;
  const next = [...eps];
  for (let i = next.length - 1; i >= 0 && next.length > max; i--) {
    if (!next[i].portRef) next.splice(i, 1);
  }
  return next.length === eps.length ? eps : next;
}

/**
 * Trims unbound (`portRef === ''`) excess endpoints on `run.from` and `run.to` down to the active cable end counts
 * matched to each side (`cableRunEndOrientation`, probing with unbound tails trimmed to `1` when leftover unbound
 * endpoints from a wider cable exceed counts or block compatibility). Explicitly bound endpoints are always preserved.
 */
export function trimCableRunForMedia(
  lib: Library,
  design: RackDesign,
  run: CableRun,
): { from: CableEndpoint[]; to: CableEndpoint[] } {
  const media = lib.cableMedia.get(run.mediaId);
  if (!media) return { from: run.from, to: run.to };
  const minCount = Math.max(1, Math.min(media.ends.a.count, media.ends.b.count));
  if (run.from.length <= minCount && run.to.length <= minCount) {
    return { from: run.from, to: run.to };
  }
  if (media.ends.a.count === media.ends.b.count) {
    return {
      from: trimEndpointsForEndCount(run.from, media.ends.a.count),
      to: trimEndpointsForEndCount(run.to, media.ends.b.count),
    };
  }
  let orient = cableRunEndOrientation(lib, design, run);
  const fitsCounts =
    run.from.length <= media.ends[orient.fromSide].count &&
    run.to.length <= media.ends[orient.toSide].count;
  if (!fitsCounts || !isCompatibleCableRun(lib, design, run)) {
    const trimmedFrom = trimEndpointsForEndCount(run.from, 1);
    const trimmedTo = trimEndpointsForEndCount(run.to, 1);
    if (trimmedFrom !== run.from || trimmedTo !== run.to) {
      const trimmedRun = { ...run, from: trimmedFrom, to: trimmedTo };
      if (!fitsCounts || isCompatibleCableRun(lib, design, trimmedRun)) {
        orient = cableRunEndOrientation(lib, design, trimmedRun);
      }
    }
  }
  return {
    from: trimEndpointsForEndCount(run.from, media.ends[orient.fromSide].count),
    to: trimEndpointsForEndCount(run.to, media.ends[orient.toSide].count),
  };
}

/**
 * Problems with a run: connector/cage mismatch, direct-attach speed mismatch, SMF/MMF fiber mismatch,
 * max cable length exceeded, too many endpoints, pinned-to-pinned gender, cross-rack port collision, or ports/legs used twice.
 */
export function cableIssues(lib: Library, design: RackDesign, run: CableRun): string[] {
  const media = lib.cableMedia.get(run.mediaId);
  if (!media) return [`Unknown cable ${run.mediaId}`];
  const rack = lib.racks.get(design.templateId);
  const issues: string[] = [];
  if (run.quantity <= 0) {
    issues.push(`${media.name}: cable quantity must be at least 1`);
  }
  const orient = cableRunEndOrientation(lib, design, run);
  const attachedLegs: PortLeg[] = [];
  let hasUnmountedEndpoint = false;
  const check = (ep: CableEndpoint, side: 'A' | 'B') => {
    const p = findPlacementInstance(lib, design, ep.placementId);
    const src = resolveBasePlacement(design, ep.placementId);
    if (!p || !src) {
      issues.push(`${side}: unknown device placement "${ep.placementId}"`);
      hasUnmountedEndpoint = true;
      return;
    }
    const label = `${side} ${endpointLabel(design, ep)}`;
    const d = placedDevice(lib, design, src);
    if (!d) {
      issues.push(`${label}: unknown device "${src.deviceId}"`);
      hasUnmountedEndpoint = true;
      return;
    }
    const mount = src.mount;
    if (mount.kind === 'side' && rack) {
      const el = rack.sideElements.find((e) => e.id === mount.elementId);
      if (!el) {
        issues.push(`${label}: ${src.label} is in unknown side element "${mount.elementId}"`);
        hasUnmountedEndpoint = true;
      } else if (mount.slot < 1 || mount.slot > el.slots) {
        issues.push(`${label}: ${el.name} has no slot ${mount.slot}`);
        hasUnmountedEndpoint = true;
      } else if (isUnmountedPlacement(lib, design, src)) {
        const prob = placementProblem(lib, design, d, mount, src.id, src.repeat);
        issues.push(`${label}: ${prob ?? `${src.label} is unmounted`}`);
        hasUnmountedEndpoint = true;
      }
    } else if (mount.kind === 'rack' && rack && isUnmountedPlacement(lib, design, src)) {
      const prob = placementProblem(lib, design, d, mount, src.id, src.repeat);
      if (prob && !prob.startsWith('Does not fit (')) {
        issues.push(`${label}: ${prob}`);
      } else {
        const units = Math.max(1, unitsIn(d.height, rack.unitSystem));
        const bottom = mount.position;
        const top = bottom + units - 1;
        issues.push(`${label}: ${src.label} does not fit (units ${bottom}-${top} of ${rack.units})`);
      }
      hasUnmountedEndpoint = true;
    }
    if (!ep.portRef) return;
    const sideKey = side === 'A' ? orient.fromSide : orient.toSide;
    const end = media.ends[sideKey];
    const legs = resolvedPortLegs(lib, design, ep.placementId, ep.portRef);
    if (!legs || !legs.length) {
      issues.push(`${label}: port does not exist on ${d.name}`);
      return;
    }
    if (ep.connector && ep.connector > legs.length) issues.push(`${label}: port has ${legs.length} connector(s)`);
    const leg = ep.connector ? legs[ep.connector - 1] ?? legs[0] : legs[0];
    if (!leg) return;
    attachedLegs.push(leg);
    if (isDirectAttach(media.type)) {
      if (formFactorSpec(leg.connector).kind !== 'cage' || !moduleFits(leg.connector, end.connector)) {
        issues.push(`${label} is ${leg.connector}, cable end is ${end.connector}`);
      } else {
        const plugGbps = directAttachPlugGbps(media, sideKey);
        if (plugGbps && leg.portGbps && plugGbps !== leg.portGbps) {
          issues.push(`${label} runs at ${formatGbps(leg.portGbps)}, cable end is ${formatGbps(plugGbps)}`);
        }
      }
      if (!genderFits(end.gender, leg.cableGender, end.connector)) {
        issues.push(`${label}: ${end.gender} cable end, port takes ${leg.cableGender} ${leg.connector}`);
      }
      return;
    }
    if (!connectorsMate(leg.connector, end.connector)) issues.push(`${label} is ${leg.connector}, cable end is ${end.connector}`);
    if (!genderFits(end.gender, leg.cableGender, end.connector)) {
      issues.push(`${label}: ${end.gender} cable end, port takes ${leg.cableGender} ${leg.connector}`);
    }
    const expectedFiber = fiberTypeFor(leg.reach);
    if (expectedFiber && media.type.startsWith('fiber') && media.type !== expectedFiber) {
      const want = expectedFiber === 'fiber-mm' ? 'MMF' : 'SMF';
      const got = media.type === 'fiber-mm' ? 'MMF' : 'SMF';
      issues.push(`${label} (${leg.reach}) takes ${want}, cable is ${got}`);
    } else if (leg.fiberType && media.type.startsWith('fiber') && media.type !== leg.fiberType) {
      const want = leg.fiberType === 'fiber-mm' ? 'MMF' : 'SMF';
      const got = media.type === 'fiber-mm' ? 'MMF' : 'SMF';
      issues.push(`${label} pigtail takes ${want}, cable is ${got}`);
    }
  };
  run.from.forEach((ep) => check(ep, 'A'));
  run.to.forEach((ep) => check(ep, 'B'));
  const unboundDiag = unboundCableRunDiagnostics(lib, design, run);
  if (unboundDiag.issues.length > 0) issues.push(...unboundDiag.issues);
  if (unboundDiag.attachedLegs.length > 0) attachedLegs.push(...unboundDiag.attachedLegs);
  const maxFrom = media.ends[orient.fromSide].count;
  const maxTo = media.ends[orient.toSide].count;
  if (run.from.length > maxFrom) {
    issues.push(`${run.from.length} A ends but cable has ${maxFrom} ${orient.fromSide.toUpperCase()} connector(s)`);
  }
  if (run.to.length > maxTo) {
    issues.push(`${run.to.length} B ends but cable has ${maxTo} ${orient.toSide.toUpperCase()} connector(s)`);
  }
  const estLen = run.lengthM === undefined ? estimateLengthM(lib, design, run) : undefined;
  if (run.lengthM !== undefined && run.lengthM <= 0) {
    issues.push(`${media.name}: cable length must be greater than 0 m`);
  } else if (!hasUnmountedEndpoint && run.lengthM === undefined && (run.from.length > 0 || run.to.length > 0) && estLen === undefined) {
    issues.push(`${media.name}: cannot estimate cable length`);
  }
  const len = run.lengthM !== undefined ? run.lengthM : (estLen ?? effectiveLengthM(lib, design, run));
  if (media.maxLengthM && len > media.maxLengthM) {
    issues.push(`${media.name} length ${len} m exceeds max ${media.maxLengthM} m`);
  }
  if (!isDirectAttach(media.type) && media.type !== 'power') {
    const reachLim = minEndpointReach(attachedLegs);
    if (reachLim && len > reachLim.reachM) {
      issues.push(`${media.name} length ${len} m exceeds ${reachLim.opticName} max reach ${reachLim.reachM} m`);
    }
  }
  const uses = connectorUses(lib, design);
  const cross = cachedCrossRackKeys(lib, design);
  for (const ep of [...run.from, ...run.to]) {
    if (!ep.portRef) continue;
    const k = endpointKey(canonicalEndpoint(lib, design, ep));
    if ((uses.get(k) ?? 0) > 1) issues.push(`${endpointLabel(design, ep)} is already connected`);
    if (cross.has(k)) issues.push(`${endpointLabel(design, ep)} is a cross-rack port`);
  }
  return [...new Set(issues)];
}
