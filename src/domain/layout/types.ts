export const LAYOUT_SCHEMA = 'dc-lab/layout@2';
export const LEGACY_LAYOUT_SCHEMA = 'dc-lab/layout@1';

/** Side of a (vertical) row facing the cold aisle. */
export type RowFront = 'east' | 'west';

export interface Rect {
  x: number;
  y: number;
  widthMm: number;
  depthMm: number;
}

/** A vertical (north–south) row of rack tiles; positioned by the colo sequence. */
export interface Row {
  id: string;
  name: string;
  tileCount: number;
  /** Tile pitch along the row (north–south). */
  tileWidthMm: number;
  /** Row depth across (east–west). */
  tileDepthMm: number;
  powerBudgetKw: number;
  frontFacing: RowFront;
}

/**
 * A hot or cold aisle; positioned by the colo sequence. A lengthwise aisle runs between rows of a row block and
 * spans its depth. A **cross aisle** (`cross`) runs east–west across the whole rack area and splits the sequence
 * into row blocks (rows of rows) stacked north to south; `widthMm` is then its north–south width.
 */
export interface Aisle {
  id: string;
  kind: 'hot' | 'cold';
  widthMm: number;
  cross?: boolean;
}

/**
 * Overhead cable tray, two sorts:
 * - **aisle tray** (`overId`): runs along an aisle or cross aisle, its full length, centred on it and shifted
 *   `offsetMm` across it (+ = east / south);
 * - **floating tray** (`floating`): runs **across the rows** (east–west, over the rack tops), from band `fromId` to
 *   band `toId` (rows / aisles, edges included), at `y` (north edge, mm) — placed freely north–south.
 */
export interface CableTray {
  id: string;
  kind: 'data' | 'power';
  widthMm: number;
  /** Aisle tray: aisle / cross aisle it runs along. */
  overId?: string;
  offsetMm?: number;
  /** Floating tray across the rows. */
  floating?: boolean;
  fromId?: string;
  toId?: string;
  y?: number;
}

export type FacilityKind = 'pdu' | 'cooling' | 'other';

/** Support equipment around the rack area (power distribution, cooling units…). */
export interface Facility extends Rect {
  id: string;
  kind: FacilityKind;
  name: string;
  /** Device item this facility is (DC PDU, cooling unit); supplies the default max power. */
  deviceId?: string;
  /** Max power (kW): PDU supply / cooling capacity. Unset = the device item's value. */
  capacityKw?: number;
  /** PDU: rows it feeds. Each row's demand is computed and split evenly over the PDUs feeding it. */
  rowIds?: string[];
  /** Cooling: hot aisles it serves. Each aisle's heat is computed and split evenly over its units. */
  aisleIds?: string[];
}

export type Wall = 'north' | 'south' | 'east' | 'west';

export type ViewRotation = 0 | 90 | 180 | 270;

/** A door in a room wall: `offsetMm` from the wall's west (north/south walls) or north (east/west walls) end. */
export interface Door {
  id: string;
  name: string;
  wall: Wall;
  offsetMm: number;
  widthMm: number;
  /** Main entrance (drawn bolder) vs other doors (fire exit, loading). */
  kind: 'entry' | 'exit';
  /** How it opens; default swing in. */
  swing?: DoorSwing;
}

export type DoorSwing = 'in' | 'out' | 'slide-left' | 'slide-right';

export interface RackAssignment {
  id: string;
  rowId: string;
  startTile: number;
  designId: string;
  label: string;
  /** Power / CDU racks only: ids of the IT racks this rack serves (default: the adjacent IT racks in its row). */
  serves?: string[];
}

/** One end connector of a cross-rack cable: a cross-rack connector of a rack placed in the layout. */
export interface CrossRackEnd {
  /** Rack (assignment) in this layout. */
  assignmentId: string;
  placementId: string;
  portRef: string;
  connector?: number;
}

/** A cable between two racks of the layout (trunk), from cross-rack connectors of rack A to those of rack B. */
export interface CrossRackCable {
  id: string;
  mediaId: string;
  from: CrossRackEnd[];
  to: CrossRackEnd[];
}

/** One room (colo) placed on the DC plan, holding its own rows, aisles, trays, facilities, and doors. */
export interface Colo {
  id: string;
  name: string;
  /** Top-left position of the colo's room on the DC plan (mm). */
  x: number;
  y: number;
  /** Colo IT power limit (kW); unset = no limit. */
  powerBudgetKw?: number;
  room: { widthMm: number; depthMm: number };
  /** Rack area inside the room; rows and aisles are packed inside it. */
  whitespace: Rect;
  facilities: Facility[];
  rows: Row[];
  aisles: Aisle[];
  /** Row and aisle ids from west to east; a cross aisle starts the next row block (south). */
  sequence: string[];
  trays: CableTray[];
  /** Doors in the room walls. */
  doors: Door[];
}

export interface DcLayout {
  schema?: typeof LAYOUT_SCHEMA;
  id: string;
  name: string;
  colos: Colo[];
  assignments: RackAssignment[];
  /** View rotation, clockwise degrees (display only; the plan itself stays north-up). Default 0. */
  viewRotation?: ViewRotation;
  /** Cables between racks, on the racks' cross-rack connectors. */
  crossCables?: CrossRackCable[];
  /**
   * Items picked in the DC BOM for DC items: pick key -> item (vendor product) id. Cross-rack cables: `<cable id>@<length m>`
   * (one cable type at one length), falling back to the cable id; floor equipment (facility items): the item type id.
   * No pick = the item type's Generic item.
   */
  bomItems?: Record<string, string>;
  /**
   * "SI may adjust" flags picked in the DC BOM for DC items: `siKey` -> `true`
   * (`<cable id>@<length m>` for cross-rack cables, item type id for facility items).
   */
  bomSiAdjustable?: Record<string, boolean>;
}

/** Type guard distinguishing a DC layout (`colos`) from a single `Colo` (`room`). */
export function isDcLayout(src: Colo | DcLayout): src is DcLayout {
  return 'colos' in src;
}

export function firstColo(layout: Pick<DcLayout, 'colos'>): Colo | undefined {
  return layout.colos[0];
}

/** Resolves `coloId` within `layout.colos`, falling back to `layout.colos[0]`. */
export function findColo(layout: Pick<DcLayout, 'colos'>, coloId?: string): Colo | undefined {
  if (coloId) {
    const found = layout.colos.find((c) => c.id === coloId);
    if (found) return found;
  }
  return layout.colos[0];
}

export function coloOfRow(layout: Pick<DcLayout, 'colos'>, rowId: string): Colo | undefined {
  return layout.colos.find((c) => c.rows.some((r) => r.id === rowId));
}

export function coloOfBand(layout: Pick<DcLayout, 'colos'>, bandId: string): Colo | undefined {
  return layout.colos.find((c) => c.rows.some((r) => r.id === bandId) || c.aisles.some((a) => a.id === bandId));
}

export function coloOfElement(layout: Pick<DcLayout, 'colos'>, id: string): Colo | undefined {
  return layout.colos.find(
    (c) =>
      c.rows.some((r) => r.id === id) ||
      c.aisles.some((a) => a.id === id) ||
      c.trays.some((t) => t.id === id) ||
      c.facilities.some((f) => f.id === id) ||
      c.doors.some((d) => d.id === id),
  );
}

/** Applies `fn` to the colo matching `coloId` (only allocating a new layout if the colo changed). */
export function updateColo(layout: DcLayout, coloId: string, fn: (c: Colo) => Colo): DcLayout {
  let changed = false;
  const colos = layout.colos.map((c) => {
    if (c.id !== coloId) return c;
    const next = fn(c);
    if (next !== c) changed = true;
    return next;
  });
  return changed ? { ...layout, colos } : layout;
}

export function buildRowMaps(layout: Pick<DcLayout, 'colos'>): {
  rowById: Map<string, Row>;
  coloByRowId: Map<string, Colo>;
} {
  const rowById = new Map<string, Row>();
  const coloByRowId = new Map<string, Colo>();
  for (const c of layout.colos ?? []) {
    for (const r of c.rows) {
      rowById.set(r.id, r);
      coloByRowId.set(r.id, c);
    }
  }
  return { rowById, coloByRowId };
}
