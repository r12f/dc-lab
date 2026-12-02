import type { CatalogItem } from '../../domain/catalog-item';
import type { ItemCollection, Library } from '../../domain/library/library';
import { slugify, uniqueId } from '../../domain/ids';
import { useAppStore } from '../../state/store';
import { prepareCatalogItemDuplicate, reservedCatalogIds } from '../../state/use-catalog-editor';
import { fromKey, toKey, type CatalogRef, type OpticsCatalog } from './catalog-ref';

const STORE_KEY = { optic: 'optics', cable: 'cableMedia' } as const;

/** Selection + CRUD across the optic and cable catalogs (built-ins read-only, Duplicate to edit). */
export function useOpticsCatalog(lib: Library) {
  const key = useAppStore((s) => s.selected.optics);
  const select = useAppStore((s) => s.select);
  const upsert = useAppStore((s) => s.upsert);
  const commitCatalogDuplicate = useAppStore((s) => s.commitCatalogDuplicate);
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
    const storeKey = STORE_KEY[r.catalog];
    const prepared = prepareCatalogItemDuplicate(
      useAppStore.getState().project,
      storeKey,
      collection(r.catalog),
      r.id,
    );
    if (!prepared) return;
    commitCatalogDuplicate(storeKey, prepared.copy as never, prepared.variants, {
      tab: 'optics',
      id: toKey({ catalog: r.catalog, id: prepared.copy.id }),
    });
  };
  const del = (r: CatalogRef) => {
    // Built-in items ship with the app and cannot be deleted.
    if (collection(r.catalog).sourceOf(r.id) === 'builtin') return;
    remove(STORE_KEY[r.catalog], r.id);
    choose(undefined);
  };
  return { ref, readOnly, choose, save, create, duplicate, del, collection };
}
