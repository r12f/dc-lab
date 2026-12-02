import type { CatalogItem } from '../../domain/catalog-item';
import type { ItemCollection, Library } from '../../domain/library/library';
import { slugify, uniqueId } from '../../domain/ids';
import type { PropertyValue } from '../../domain/properties/types';
import { useAppStore } from '../../state/store';
import { duplicateCatalogItemVariants, reservedCatalogIds } from '../../state/use-catalog-editor';
import { fromKey, toKey, type CatalogRef, type OpticsCatalog } from './catalog-ref';

const STORE_KEY = { optic: 'optics', cable: 'cableMedia' } as const;

/** Selection + CRUD across the optic and cable catalogs (built-ins read-only, Duplicate to edit). */
export function useOpticsCatalog(lib: Library) {
  const key = useAppStore((s) => s.selected.optics);
  const select = useAppStore((s) => s.select);
  const upsert = useAppStore((s) => s.upsert);
  const remove = useAppStore((s) => s.remove);

  const collection = (c: OpticsCatalog): ItemCollection<CatalogItem> =>
    (c === 'optic' ? lib.optics : lib.cableMedia) as unknown as ItemCollection<CatalogItem>;
  const ref = fromKey(key);
  const readOnly = !!ref && collection(ref.catalog).sourceOf(ref.id) === 'builtin';

  const choose = (r: CatalogRef | undefined) => select('optics', r && toKey(r));
  const save = (catalog: OpticsCatalog, item: CatalogItem) => upsert(STORE_KEY[catalog], item as never);
  const create = (catalog: OpticsCatalog, baseId: string, build: (id: string) => CatalogItem) => {
    const taken = reservedCatalogIds(useAppStore.getState().project, STORE_KEY[catalog], collection(catalog).ids());
    const item = build(uniqueId(slugify(baseId), taken));
    save(catalog, item);
    choose({ catalog, id: item.id });
  };
  const duplicate = (r: CatalogRef) => {
    const src = collection(r.catalog).get(r.id);
    if (!src) return;
    const project = useAppStore.getState().project;
    const cloned = structuredClone(src) as CatalogItem & { properties?: Record<string, PropertyValue> };
    const srcProps = cloned.properties;
    delete cloned.properties;
    const taken = reservedCatalogIds(project, STORE_KEY[r.catalog], collection(r.catalog).ids());
    const copy = { ...cloned, id: uniqueId(slugify(`${src.id}-copy`), taken), name: `${src.name} (copy)` };
    save(r.catalog, copy);
    duplicateCatalogItemVariants(
      useAppStore.getState().project,
      (v) => upsert('variants', v),
      r.catalog,
      { id: src.id, name: src.name, properties: srcProps },
      copy,
    );
    choose({ catalog: r.catalog, id: copy.id });
  };
  const del = (r: CatalogRef) => {
    // Built-in items ship with the app and cannot be deleted.
    if (collection(r.catalog).sourceOf(r.id) === 'builtin') return;
    remove(STORE_KEY[r.catalog], r.id);
    choose(undefined);
  };
  return { ref, readOnly, choose, save, create, duplicate, del, collection };
}
