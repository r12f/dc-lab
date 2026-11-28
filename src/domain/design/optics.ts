import { cablePowerWPerEnd } from '../items/variants';
import { bomItem } from './bom-items';
import type { DeviceDefinition } from '../device/types';
import type { Library } from '../library/library';
import { allPortRefs, parsePortRef } from '../device/ports';
import { findProfile } from '../device/breakout';
import { resolvePort, type ResolvedPort } from '../device/port-settings';
import type { Placement, RackDesign } from './types';
import { cablesPerPort } from '../ports/optic-match';

/** Effective setting of one port of a placed device (instance > profile). */
export function resolvePlacedPort(lib: Library, device: DeviceDefinition, placement: Placement, portRef: string): ResolvedPort | undefined {
  const ref = parsePortRef(portRef);
  return resolvePort(lib, device, portRef, findProfile(device, placement.breakoutProfileId), {
    port: placement.portSettings[portRef],
    group: ref ? placement.groupSettings[ref.groupId] : undefined,
  });
}

export interface PortItemCounts {
  optics: Map<string, number>;
  cables: Map<string, number>;
}

function wiredLegsByPort(design: RackDesign | undefined, placementId: string): Map<string, number> {
  const counts = new Map<string, number>();
  if (!design) return counts;
  for (const run of design.cables) {
    for (const ep of [...run.from, ...run.to]) {
      if (ep.placementId === placementId && ep.portRef) {
        counts.set(ep.portRef, (counts.get(ep.portRef) ?? 0) + run.quantity);
      }
    }
  }
  return counts;
}

/**
 * Optic module and port-attached cable counts over every port of the placement.
 * When `design` is supplied, legs already wired by `design.cables` are excluded from port-attached `cables`
 * so cabled runs are not double-counted in the BOM or rack power metrics.
 */
export function portItemCounts(
  lib: Library,
  device: DeviceDefinition,
  placement: Placement,
  design?: RackDesign,
): PortItemCounts {
  const optics = new Map<string, number>();
  const cables = new Map<string, number>();
  const wired = wiredLegsByPort(design, placement.id);
  for (const ref of allPortRefs(device)) {
    const r = resolvePlacedPort(lib, device, placement, ref);
    if (r?.optic) optics.set(r.optic.id, (optics.get(r.optic.id) ?? 0) + 1);
    if (r?.cableId) {
      const unwired = Math.max(0, cablesPerPort(r.group, r.optic) - (wired.get(ref) ?? 0));
      if (unwired > 0) cables.set(r.cableId, (cables.get(r.cableId) ?? 0) + unwired);
    }
  }
  return { optics, cables };
}

/** Power drawn by active direct-attach cable ends (AEC retimers, AOC optics) plugged into the placement's ports. */
export function activeCableW(lib: Library, design: RackDesign, device: DeviceDefinition, placement: Placement): number {
  let w = 0;
  for (const [cableId, n] of portItemCounts(lib, device, placement, design).cables) {
    w += cablePowerWPerEnd(bomItem(lib, design, cableId), lib.cableMedia.get(cableId)) * n;
  }
  return w;
}

/** opticId -> count for every port of the placement. */
export function opticCounts(lib: Library, device: DeviceDefinition, placement: Placement): Map<string, number> {
  return portItemCounts(lib, device, placement).optics;
}
