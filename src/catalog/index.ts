import type { CatalogSet } from '../domain/library/library';
import { CABLE_SCHEMA, OPTIC_SCHEMA } from '../domain/optics/types';
import { RACK_SCHEMA } from '../domain/rack/types';

export type BuiltinCatalogKind = 'optics' | 'cableMedia' | 'racks';

export interface BuiltinCatalogFileSpec {
  readonly key: BuiltinCatalogKind;
  readonly file: string;
  readonly schema: typeof OPTIC_SCHEMA | typeof CABLE_SCHEMA | typeof RACK_SCHEMA;
  readonly label: string;
}

export const BUILTIN_CATALOG_SPECS: readonly BuiltinCatalogFileSpec[] = [
  { key: 'optics', file: 'catalog/optics.json', schema: OPTIC_SCHEMA, label: 'optics' },
  { key: 'cableMedia', file: 'catalog/cables.json', schema: CABLE_SCHEMA, label: 'cables' },
  { key: 'racks', file: 'catalog/rack_frames.json', schema: RACK_SCHEMA, label: 'rack frames' },
];

export interface CatalogLoadError {
  readonly kind: BuiltinCatalogKind;
  readonly file: string;
  readonly reason: string;
}

/**
 * Built-in catalog populated at startup from merged `catalog/*.json` files
 * (or initialized from source files by `src/test-setup.ts` in Vitest).
 */
export const BUILTIN_CATALOG: CatalogSet = {
  devices: [],
  racks: [],
  optics: [],
  cableMedia: [],
};

let catalogLoadErrors: readonly CatalogLoadError[] = [];

export function setBuiltinCatalog(next: Pick<CatalogSet, 'racks' | 'optics' | 'cableMedia'>): void {
  BUILTIN_CATALOG.devices = [];
  BUILTIN_CATALOG.racks = [...next.racks];
  BUILTIN_CATALOG.optics = [...next.optics];
  BUILTIN_CATALOG.cableMedia = [...next.cableMedia];
}

export function getBuiltinCatalogErrors(): readonly CatalogLoadError[] {
  return catalogLoadErrors;
}

export function setBuiltinCatalogErrors(errors: readonly CatalogLoadError[]): void {
  catalogLoadErrors = [...errors];
}
