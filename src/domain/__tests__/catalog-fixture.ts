import type { CatalogSet } from '../library/library';
import type { DeviceDefinition } from '../device/types';
import type { RackTemplate } from '../rack/types';
import type { CableMedia, OpticDefinition } from '../optics/types';
import { emptyProject, type Project } from '../project/types';

/** The built-in catalog for tests (same files the app bundles). */
function load<T>(kind: string): T[] {
  const modules = import.meta.glob('../../catalog/*/*.json', { eager: true }) as Record<string, { default: unknown }>;
  return Object.entries(modules).filter(([k]) => k.includes(`/catalog/${kind}/`)).map(([, m]) => m.default as T);
}

/** Test-only device fixtures (moved from the old built-in device catalog plus feature-test devices); not shipped. */
function catalogDeviceFixtures(): DeviceDefinition[] {
  const modules = import.meta.glob('./fixtures/catalog-devices/*.json', { eager: true }) as Record<string, { default: unknown }>;
  return Object.values(modules).map((m) => m.default as DeviceDefinition);
}

function fixtures(): DeviceDefinition[] {
  const modules = import.meta.glob('./fixtures/devices/*.json', { eager: true }) as Record<string, { default: unknown }>;
  return Object.values(modules).map((m) => m.default as DeviceDefinition);
}

export const CATALOG_DEVICE_FIXTURES: DeviceDefinition[] = catalogDeviceFixtures();

/** The shipped built-in catalog, exactly as the app bundles it. */
export const SHIPPED_CATALOG: CatalogSet = {
  devices: [],
  racks: load<RackTemplate>('racks'),
  optics: load<OpticDefinition>('optics'),
  cableMedia: load<CableMedia>('cables'),
};

export const BUILTIN_CATALOG_FOR_TESTS: CatalogSet = {
  devices: [...CATALOG_DEVICE_FIXTURES, ...fixtures()],
  racks: load<RackTemplate>('racks'),
  optics: load<OpticDefinition>('optics'),
  cableMedia: load<CableMedia>('cables'),
};

export function emptyProjectWithTestDevices(name?: string): Project {
  return { ...emptyProject(name), devices: CATALOG_DEVICE_FIXTURES.map((d) => structuredClone(d)) };
}
