import { setBuiltinCatalog, setBuiltinCatalogErrors } from './catalog';
import type { CableMedia, OpticDefinition } from './domain/optics/types';
import type { RackTemplate } from './domain/rack/types';

function loadSorted<T extends { id: string }>(modules: Record<string, unknown>): T[] {
  return Object.values(modules)
    .map((m) => (m as { default: T }).default)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

setBuiltinCatalog({
  racks: loadSorted<RackTemplate>(import.meta.glob('./catalog/racks/*.json', { eager: true })),
  optics: loadSorted<OpticDefinition>(import.meta.glob('./catalog/optics/*.json', { eager: true })),
  cableMedia: loadSorted<CableMedia>(import.meta.glob('./catalog/cables/*.json', { eager: true })),
});
setBuiltinCatalogErrors([]);
