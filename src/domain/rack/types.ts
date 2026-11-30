import type { CatalogItem } from '../catalog-item';
import type { UnitSystem } from '../units';
import { normalizeSideElement, type SideElement } from './side-elements';

export const RACK_SCHEMA = 'dc-lab/rack@1';

export type RackKind = 'network' | 'server' | 'mgx' | 'orv3' | 'orw' | 'power' | 'cdu' | 'chiller' | 'custom';

export const RACK_KINDS: Record<RackKind, string> = {
  network: 'Network rack',
  server: 'Server rack',
  mgx: 'MGX rack',
  orv3: 'ORv3 rack',
  orw: 'ORW rack',
  power: 'Power rack',
  cdu: 'CDU rack',
  chiller: 'In-row chiller',
  custom: 'Custom',
};

import type { HasProperties } from '../properties/types';

/** What a rack does in the DC: IT (draws power, makes heat) or infrastructure serving neighbouring IT racks. */
export type RackRole = 'it' | 'power' | 'cdu' | 'chiller';

export function rackRole(kind: RackKind): RackRole {
  return kind === 'power' || kind === 'cdu' || kind === 'chiller' ? kind : 'it';
}

export interface RackTemplate extends CatalogItem, HasProperties {
  schema?: typeof RACK_SCHEMA;
  kind: RackKind;
  units: number;
  unitSystem: UnitSystem;
  widthMm: number;
  depthMm: number;
  heightMm: number;
  emptyWeightKg: number;
  maxLoadKg: number;
  maxPowerW: number;
  /** Boxes attached to the left/right of the rack body, ordered from the body outward. */
  sideElements: SideElement[];
  notes?: string;
}

export function newRack(id: string): RackTemplate {
  return {
    schema: RACK_SCHEMA,
    id,
    name: 'New rack',
    kind: 'custom',
    units: 42,
    unitSystem: 'RU',
    widthMm: 600,
    depthMm: 1200,
    heightMm: 2000,
    emptyWeightKg: 150,
    maxLoadKg: 1000,
    maxPowerW: 15000,
    sideElements: [],
  };
}

/** Enforces positive dimensions (`units`, `widthMm`, `depthMm`, `heightMm` >= 1) and non-negative weights / power (`>= 0`). */
export function normalizeRack(r: RackTemplate): RackTemplate {
  const units = typeof r.units === 'number' ? (Number.isFinite(r.units) ? Math.max(1, Math.round(r.units)) : 1) : r.units;
  const widthMm = typeof r.widthMm === 'number' ? (Number.isFinite(r.widthMm) ? Math.max(1, r.widthMm) : 1) : r.widthMm;
  const depthMm = typeof r.depthMm === 'number' ? (Number.isFinite(r.depthMm) ? Math.max(1, r.depthMm) : 1) : r.depthMm;
  const heightMm = typeof r.heightMm === 'number' ? (Number.isFinite(r.heightMm) ? Math.max(1, r.heightMm) : 1) : r.heightMm;
  const emptyWeightKg =
    typeof r.emptyWeightKg === 'number' ? (Number.isFinite(r.emptyWeightKg) ? Math.max(0, r.emptyWeightKg) : 0) : r.emptyWeightKg;
  const maxLoadKg = typeof r.maxLoadKg === 'number' ? (Number.isFinite(r.maxLoadKg) ? Math.max(0, r.maxLoadKg) : 0) : r.maxLoadKg;
  const maxPowerW = typeof r.maxPowerW === 'number' ? (Number.isFinite(r.maxPowerW) ? Math.max(0, r.maxPowerW) : 0) : r.maxPowerW;
  let sidesChanged = false;
  const sideElements = Array.isArray(r.sideElements)
    ? r.sideElements.map((e) => {
        const ne = normalizeSideElement(e);
        if (ne !== e) sidesChanged = true;
        return ne;
      })
    : r.sideElements;
  if (
    units === r.units &&
    widthMm === r.widthMm &&
    depthMm === r.depthMm &&
    heightMm === r.heightMm &&
    emptyWeightKg === r.emptyWeightKg &&
    maxLoadKg === r.maxLoadKg &&
    maxPowerW === r.maxPowerW &&
    !sidesChanged
  ) {
    return r;
  }
  return {
    ...r,
    units,
    widthMm,
    depthMm,
    heightMm,
    emptyWeightKg,
    maxLoadKg,
    maxPowerW,
    sideElements,
  };
}
