import type { DeviceCategory, DeviceDefinition } from '../device/types';
import type { Library } from '../library/library';
import { computeRackMetrics, type RackMetrics } from '../design/metrics';
import { coloOfBand, isDcLayout, type Colo, type DcLayout, type Facility, type FacilityKind } from './types';
import type { DesignLookup } from './tiles';
import { crossCablePowerByAssignment } from './cross-cables';
import { assignmentRole } from './infra';

/** Device categories valid as the item (`deviceId`) of each facility kind (`other` takes no device item). */
export const FACILITY_ITEM_CATEGORIES: Partial<Record<FacilityKind, readonly DeviceCategory[]>> = {
  pdu: ['dc-pdu'],
  cooling: ['chiller', 'cdu'],
};

/** Resolves a facility's valid device item when its category matches `f.kind`; otherwise `undefined`. */
export function facilityDevice(lib: Library, f: Facility): DeviceDefinition | undefined {
  if (!f.deviceId) return undefined;
  const cats = FACILITY_ITEM_CATEGORIES[f.kind];
  if (!cats) return undefined;
  const d = lib.devices.get(f.deviceId);
  return d && cats.includes(d.category) ? d : undefined;
}

/** Warning when a PDU or cooling facility references a `deviceId` absent from `lib.devices`. */
export function facilityUnknownDeviceWarning(lib: Library, f: Facility, prefix?: string): string | undefined {
  if (!f.deviceId || !FACILITY_ITEM_CATEGORIES[f.kind]) return undefined;
  if (lib.devices.get(f.deviceId)) return undefined;
  return `${prefix ?? f.name}: unknown device "${f.deviceId}"`;
}

/** Normalizes a facility for its `kind`: clears incompatible `deviceId` and inapplicable `rowIds` / `aisleIds`, preserving unknown `deviceId` references. */
export function normalizeFacilityForKind(lib: Library | undefined, f: Facility): Facility {
  const cats = FACILITY_ITEM_CATEGORIES[f.kind];
  const dev = f.deviceId && lib ? lib.devices.get(f.deviceId) : undefined;
  const validDevice = f.deviceId ? (!cats ? false : !dev || cats.includes(dev.category)) : true;
  const nextDeviceId = validDevice ? f.deviceId : undefined;
  const nextRowIds = f.kind === 'pdu' ? f.rowIds : undefined;
  const nextAisleIds = f.kind === 'cooling' ? f.aisleIds : undefined;
  if (nextDeviceId === f.deviceId && nextRowIds === f.rowIds && nextAisleIds === f.aisleIds) return f;
  return {
    ...f,
    deviceId: nextDeviceId,
    rowIds: nextRowIds,
    aisleIds: nextAisleIds,
  };
}

/**
 * Facility loads, computed from the racks — never typed in:
 * - a row's power demand = max power of its racks except power racks (they pass power on to the IT racks);
 * - a PDU facility feeds the rows it lists; a row fed by n PDUs takes 1/n of its demand from each;
 * - a hot aisle's heat = demand of the rows exhausting into it (rear side) minus the capacity of the in-row
 *   chillers in those rows (chillers draw power, counted in their row's demand);
 * - a cooling facility serves the hot aisles it lists; an aisle served by n units puts 1/n of its heat on each.
 */
export interface FacilityLoads {
  rowDemandKw: Map<string, number>;
  /** Hot aisle id -> heat load after chillers (kW). */
  aisleHeatKw: Map<string, number>;
  /** Hot aisle id -> chiller capacity taking heat out of it (kW). */
  aisleChillerKw: Map<string, number>;
  /** Facility id -> load (kW) and per-row / per-aisle share. */
  facility: Map<string, { loadKw: number; capacityKw?: number; shares: { id: string; kw: number }[] }>;
  warnings: string[];
}

/** Max power of a facility (kW): its own setting, else its device item's supply capacity. */
export function facilityCapacityKw(lib: Library, f: Facility): number | undefined {
  if (f.capacityKw !== undefined) return f.capacityKw;
  const d = facilityDevice(lib, f);
  if (!d) return undefined;
  const kw = f.kind === 'pdu' ? (d.power.capacityW ?? 0) / 1000 : (d.cooling?.capacityKw ?? 0);
  return kw || undefined;
}

/** Hot aisle a row exhausts into: the band on its rear side, if it is a hot aisle. */
export function rowHotAisle(src: Colo | DcLayout, rowId: string): string | undefined {
  const c = isDcLayout(src) ? coloOfBand(src, rowId) : src;
  if (!c) return undefined;
  const row = c.rows.find((r) => r.id === rowId);
  const i = c.sequence.indexOf(rowId);
  if (!row || i < 0) return undefined;
  // Front faces east -> rear (exhaust) is west = previous band in the west-to-east sequence.
  const id = c.sequence[row.frontFacing === 'east' ? i - 1 : i + 1];
  return c.aisles.find((a) => a.id === id && a.kind === 'hot' && !a.cross)?.id;
}

export function computeFacilityLoads(lib: Library, rawDesigns: DesignLookup, l: DcLayout): FacilityLoads {
  const designs = (id: string) => rawDesigns(id);
  const cache = new Map<string, { m: RackMetrics | undefined; role: ReturnType<typeof assignmentRole> }>();
  const infoOf = (a: DcLayout['assignments'][number]) => {
    let entry = cache.get(a.designId);
    if (!entry) {
      const d = designs(a.designId);
      entry = { m: d && computeRackMetrics(lib, d), role: assignmentRole(lib, () => d, a) };
      cache.set(a.designId, entry);
    }
    return entry;
  };
  const rowDemandKw = new Map<string, number>();
  const rowChillerKw = new Map<string, number>();
  const crossPower = crossCablePowerByAssignment(lib, designs, l);
  for (const c of l.colos) {
    for (const r of c.rows) {
      rowDemandKw.set(r.id, 0);
      rowChillerKw.set(r.id, 0);
    }
  }
  for (const a of l.assignments) {
    const { m, role } = infoOf(a);
    if (!m || role === 'power' || !rowDemandKw.has(a.rowId)) continue;
    const crossW = crossPower.get(a.id) ?? 0;
    rowDemandKw.set(a.rowId, rowDemandKw.get(a.rowId)! + (m.maxW + crossW) / 1000);
    if (role === 'chiller') rowChillerKw.set(a.rowId, rowChillerKw.get(a.rowId)! + m.coolingCapacityKw);
  }

  const aisleHeatKw = new Map<string, number>();
  const aisleChillerKw = new Map<string, number>();
  const warnings: string[] = [];
  const facility: FacilityLoads['facility'] = new Map();
  const multiColo = l.colos.length > 1;

  for (const c of l.colos) {
    const hotNonCrossIds = new Set<string>();
    for (const a of c.aisles.filter((x) => x.kind === 'hot')) {
      aisleHeatKw.set(a.id, 0);
      aisleChillerKw.set(a.id, 0);
      if (!a.cross) hotNonCrossIds.add(a.id);
    }
    const seqIdx = new Map(c.sequence.map((id, idx) => [id, idx]));
    for (const r of c.rows) {
      const idx = seqIdx.get(r.id);
      const neighborId = idx !== undefined ? c.sequence[r.frontFacing === 'east' ? idx - 1 : idx + 1] : undefined;
      const hot = neighborId && hotNonCrossIds.has(neighborId) ? neighborId : undefined;
      if (!hot) continue;
      aisleHeatKw.set(hot, aisleHeatKw.get(hot)! + rowDemandKw.get(r.id)!);
      aisleChillerKw.set(hot, aisleChillerKw.get(hot)! + rowChillerKw.get(r.id)!);
    }
    for (const a of c.aisles.filter((x) => x.kind === 'hot')) {
      aisleHeatKw.set(a.id, Math.max(0, aisleHeatKw.get(a.id)! - aisleChillerKw.get(a.id)!));
    }

    const coloRowTargets = new Map(c.rows.map((r) => [r.id, rowDemandKw.get(r.id) ?? 0]));
    const coloAisleTargets = new Map(
      c.aisles.filter((a) => a.kind === 'hot').map((a) => [a.id, aisleHeatKw.get(a.id) ?? 0]),
    );
    const share = (
      kind: 'pdu' | 'cooling',
      targets: Map<string, number>,
      linksOf: (f: Facility) => string[] | undefined,
    ) => {
      const fs = c.facilities.filter((f) => f.kind === kind);
      const fanIn = new Map<string, number>();
      for (const f of fs) for (const id of linksOf(f) ?? []) if (targets.has(id)) fanIn.set(id, (fanIn.get(id) ?? 0) + 1);
      for (const f of fs) {
        const shares = (linksOf(f) ?? [])
          .filter((id) => targets.has(id))
          .map((id) => ({ id, kw: targets.get(id)! / fanIn.get(id)! }));
        const loadKw = shares.reduce((n, s) => n + s.kw, 0);
        const capacityKw = facilityCapacityKw(lib, f);
        facility.set(f.id, { loadKw, capacityKw, shares });
        const prefix = multiColo ? `${c.name.trim() || c.id} · ${f.name}` : f.name;
        const unknownWarning = facilityUnknownDeviceWarning(lib, f, prefix);
        if (unknownWarning) warnings.push(unknownWarning);
        const what = kind === 'pdu' ? 'feeds' : 'cools';
        if (capacityKw !== undefined && loadKw > capacityKw + 1e-9) {
          warnings.push(`${prefix}: ${what} ${loadKw.toFixed(1)} kW but max is ${capacityKw} kW`);
        }
      }
    };
    share('pdu', coloRowTargets, (f) => f.rowIds);
    share('cooling', coloAisleTargets, (f) => f.aisleIds);
  }
  return { rowDemandKw, aisleHeatKw, aisleChillerKw, facility, warnings };
}

function pruneColoFacilityLinks(c: Colo): Colo {
  const rows = new Set(c.rows.map((r) => r.id));
  const aisles = new Set(c.aisles.map((a) => a.id));
  let changed = false;
  const facilities = c.facilities.map((f) => {
    const rowIds = f.rowIds?.filter((id) => rows.has(id));
    const aisleIds = f.aisleIds?.filter((id) => aisles.has(id));
    if (rowIds?.length === f.rowIds?.length && aisleIds?.length === f.aisleIds?.length) return f;
    changed = true;
    return { ...f, rowIds, aisleIds };
  });
  return changed ? { ...c, facilities } : c;
}

/** Removes links to rows / aisles that no longer exist in each colo. */
export function pruneFacilityLinks(l: DcLayout): DcLayout {
  let changed = false;
  const colos = l.colos.map((c) => {
    const next = pruneColoFacilityLinks(c);
    if (next !== c) changed = true;
    return next;
  });
  return changed ? { ...l, colos } : l;
}

/** PDUs feeding a row / cooling units serving an aisle. */
export const pdusOfRow = (src: Pick<Colo, 'facilities'> | Pick<DcLayout, 'colos'>, rowId: string): Facility[] => {
  const facilities = 'facilities' in src ? src.facilities : (coloOfBand(src, rowId)?.facilities ?? []);
  return facilities.filter((f) => f.kind === 'pdu' && f.rowIds?.includes(rowId));
};

export const coolersOfAisle = (src: Pick<Colo, 'facilities'> | Pick<DcLayout, 'colos'>, aisleId: string): Facility[] => {
  const facilities = 'facilities' in src ? src.facilities : (coloOfBand(src, aisleId)?.facilities ?? []);
  return facilities.filter((f) => f.kind === 'cooling' && f.aisleIds?.includes(aisleId));
};
