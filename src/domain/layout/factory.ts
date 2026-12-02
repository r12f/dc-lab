import type { Aisle, CableTray, Colo, DcLayout, Facility, FacilityKind, Row } from './types';
import { findColo, LAYOUT_SCHEMA, updateColo } from './types';

/** 20 x 16 m room with a 14 x 12 m rack area in the middle; facilities go around it. */
export function newColo(id = 'colo-1', name = 'C01', x = 0, y = 0): Colo {
  return {
    id,
    name,
    x,
    y,
    room: { widthMm: 20000, depthMm: 16000 },
    whitespace: { x: 3000, y: 2000, widthMm: 14000, depthMm: 12000 },
    facilities: [],
    rows: [],
    aisles: [],
    sequence: [],
    trays: [],
    doors: [],
  };
}

/** One-colo DC with a 20 x 16 m hall (`C01` at `0, 0`). */
export function newLayout(id: string, name: string): DcLayout {
  return {
    schema: LAYOUT_SCHEMA,
    id,
    name,
    colos: [newColo()],
    assignments: [],
  };
}

/** Patch a colo (default: first colo) in `layout`, creating `C01` if none exists. */
export function withColo(layout: DcLayout, patch: Partial<Colo>, coloId?: string): DcLayout {
  const target = findColo(layout, coloId);
  if (!target) return { ...layout, colos: [{ ...newColo(), ...patch }] };
  return updateColo(layout, target.id, (c) => ({ ...c, ...patch }));
}

/** A vertical row of 20 x 600 mm tiles, 1200 mm deep. */
export function newRow(id: string, name: string): Row {
  return { id, name, tileCount: 20, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 400, frontFacing: 'west' };
}

export function newAisle(id: string): Aisle {
  return { id, kind: 'cold', widthMm: 1200 };
}

/** Aisle between row blocks: east–west across the rack area, cold, 1800 mm. */
export function newCrossAisle(id: string): Aisle {
  return { id, kind: 'cold', widthMm: 1800, cross: true };
}

export function newTray(id: string, overId: string): CableTray {
  return { id, kind: 'data', overId, widthMm: 600 };
}

/** Floating tray across the rows from `fromId` to `toId`, north edge at `y`. */
export function newFloatingTray(id: string, fromId: string, toId: string, y: number): CableTray {
  return { id, kind: 'data', widthMm: 300, floating: true, fromId, toId, y };
}

export const FACILITY_PREFIX: Record<FacilityKind, string> = {
  pdu: 'PDU',
  cooling: 'CRAH',
  other: 'Facility',
};

const FACILITY_DEFAULTS: Record<FacilityKind, { widthMm: number; depthMm: number }> = {
  pdu: { widthMm: 1200, depthMm: 800 },
  cooling: { widthMm: 2400, depthMm: 900 },
  other: { widthMm: 1200, depthMm: 1200 },
};

/** Next free sequential name for a facility of `kind` ("PDU 1", "PDU 2", "CRAH 1", "CRAH 2", "Facility 1"…). */
export function nextFacilityName(facilities: readonly Pick<Facility, 'kind' | 'name'>[], kind: FacilityKind): string {
  const prefix = FACILITY_PREFIX[kind];
  const used = new Set(facilities.map((f) => f.name));
  let n = facilities.filter((f) => f.kind === kind).length + 1;
  while (used.has(`${prefix} ${n}`)) n++;
  return `${prefix} ${n}`;
}

export function newFacility(id: string, kind: FacilityKind, x: number, y: number, name = FACILITY_PREFIX[kind]): Facility {
  const d = FACILITY_DEFAULTS[kind];
  return { id, kind, name, x, y, widthMm: d.widthMm, depthMm: d.depthMm };
}
