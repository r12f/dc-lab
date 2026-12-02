import type { CatalogItem } from '../domain/catalog-item';
import { withoutPassThroughTwins } from '../domain/device/ports';
import { slugify, uniqueId, uniqueIdAllocator } from '../domain/ids';
import { genericVariantId, type ItemTarget, type ItemVariant } from '../domain/items/types';
import type { ItemCollection } from '../domain/library/library';
import {
  reservedCatalogIds,
  reservedRackDesignIds,
  type CatalogKey,
} from '../domain/project/reserved-ids';
import type { Project } from '../domain/project/types';
import type { PropertyValue } from '../domain/properties/types';
import { useAppStore } from './store';
import type { ModuleTab } from './ui-slice';

export { reservedCatalogIds, reservedRackDesignIds, type CatalogKey };

const KEY_TO_TARGET: Record<CatalogKey, ItemTarget> = {
  devices: 'device',
  racks: 'rack',
  optics: 'optic',
  cableMedia: 'cable',
};

/**
 * Builds the cloned `Generic` variant (when custom properties or a saved generic variant exist)
 * and cloned vendor `ItemVariant`s from `src` onto `copy`.
 */
export function buildDuplicatedCatalogItemVariants(
  project: Project,
  target: ItemTarget,
  src: { id: string; name: string; properties?: Record<string, PropertyValue> },
  copy: { id: string; name: string },
): ItemVariant[] {
  const srcGid = genericVariantId(src.id);
  const copyGid = genericVariantId(copy.id);
  const savedGeneric = project.variants.find(
    (v) => v.target === target && v.id === srcGid && v.itemId === src.id,
  );
  const effectiveGenericProps: Record<string, PropertyValue> = savedGeneric
    ? { ...src.properties, ...savedGeneric.properties }
    : { ...src.properties, ...project.builtinProperties[src.id], ...project.builtinProperties[srcGid] };

  const allocVariantId = uniqueIdAllocator([...project.variants.map((v) => v.id), copyGid]);
  const variantIdBase = slugify(`${copy.id}-item`);
  const clonedVariants: ItemVariant[] = [];

  if (savedGeneric || Object.keys(effectiveGenericProps).length > 0) {
    const base = savedGeneric
      ? structuredClone(savedGeneric)
      : {
          id: copyGid,
          name: `Generic ${copy.name}`,
          target,
          itemId: copy.id,
          vendor: 'Generic',
          model: copy.name,
        };
    const isDefaultGenericModel = base.vendor === 'Generic' && base.model === src.name;
    const nextModel = isDefaultGenericModel ? copy.name : base.model;
    const nextName = [base.vendor, nextModel].filter(Boolean).join(' ') || copyGid;
    clonedVariants.push({
      ...base,
      id: copyGid,
      itemId: copy.id,
      target,
      model: nextModel,
      name: nextName,
      properties: structuredClone(effectiveGenericProps),
    });
  }

  for (const v of project.variants) {
    if (v.target !== target || v.itemId !== src.id || v.id === srcGid) continue;
    const nextId = allocVariantId(variantIdBase);
    const cloned = structuredClone(v);
    clonedVariants.push({
      ...cloned,
      id: nextId,
      itemId: copy.id,
      target,
      name: [cloned.vendor, cloned.model].filter(Boolean).join(' ') || nextId,
    });
  }

  return clonedVariants;
}

/**
 * Copies the `Generic` item's effective custom properties / specs (including `builtinProperties` on built-ins)
 * and any vendor `ItemVariant`s from `src` onto `copy`.
 */
export function duplicateCatalogItemVariants(
  project: Project,
  upsertVariant: (v: ItemVariant) => void,
  target: ItemTarget,
  src: { id: string; name: string; properties?: Record<string, PropertyValue> },
  copy: { id: string; name: string },
): void {
  for (const v of buildDuplicatedCatalogItemVariants(project, target, src, copy)) {
    upsertVariant(v);
  }
}

/** Prepares a duplicated catalog item and all of its cloned `ItemVariant`s so they can be committed atomically. */
export function prepareCatalogItemDuplicate<T extends CatalogItem>(
  project: Project,
  key: CatalogKey,
  collection: ItemCollection<T>,
  id: string,
): { copy: T; variants: ItemVariant[] } | undefined {
  const src =
    collection.get(id) ??
    (project[key] as unknown as T[]).find((i) => i.id === id);
  if (!src) return undefined;
  const withProfiles =
    key === 'devices' && project.builtinProfiles[id]
      ? ({ ...src, ...project.builtinProfiles[id] } as T)
      : src;
  const cloned = structuredClone(
    key === 'devices' ? (withoutPassThroughTwins(withProfiles as never) as T) : withProfiles,
  );
  const srcProps = (cloned as T & { properties?: Record<string, PropertyValue> }).properties;
  delete (cloned as T & { properties?: Record<string, PropertyValue> }).properties;
  const taken = reservedCatalogIds(project, key, collection.ids());
  const copy: T = {
    ...cloned,
    id: uniqueId(slugify(`${src.id}-copy`), taken),
    name: `${src.name} (copy)`,
  };
  const variants = buildDuplicatedCatalogItemVariants(
    project,
    KEY_TO_TARGET[key],
    { id: src.id, name: src.name, properties: srcProps },
    copy,
  );
  return { copy, variants };
}

/**
 * Selection + CRUD for a catalog kind (built-in shadowed by project items).
 * Built-in items are read-only; editing goes through `duplicate`.
 * Deleting a built-in hides it in this project.
 */
export function useCatalogEditor<T extends CatalogItem>(key: CatalogKey, tab: ModuleTab, collection: ItemCollection<T>) {
  const selectedId = useAppStore((s) => s.selected[tab]);
  const select = useAppStore((s) => s.select);
  const upsert = useAppStore((s) => s.upsert);
  const commitCatalogDuplicate = useAppStore((s) => s.commitCatalogDuplicate);
  const remove = useAppStore((s) => s.remove);

  const selected = collection.get(selectedId);
  const readOnly = !!selectedId && collection.sourceOf(selectedId) === 'builtin';

  // Derived pass-through twins (device port groups) are never stored.
  const save = (item: T) => upsert(key, (key === 'devices' ? withoutPassThroughTwins(item as never) : item) as never);
  /** Creates an item from `build(id)` with a unique id derived from `baseId`. */
  const create = (baseId: string, build: (id: string) => T) => {
    const taken = reservedCatalogIds(useAppStore.getState().project, key, collection.ids());
    const item = build(uniqueId(slugify(baseId), taken));
    save(item);
    select(tab, item.id);
  };
  const duplicate = (id: string) => {
    const prepared = prepareCatalogItemDuplicate(useAppStore.getState().project, key, collection, id);
    if (!prepared) return;
    commitCatalogDuplicate(key, prepared.copy as never, prepared.variants, { tab, id: prepared.copy.id });
  };
  const del = (id: string) => {
    // Built-in items ship with the app and cannot be deleted.
    if (collection.sourceOf(id) === 'builtin') return;
    remove(key, id);
    select(tab, undefined);
  };
  return {
    selected,
    selectedId,
    readOnly,
    canDelete: (id: string) => collection.sourceOf(id) === 'project',
    select: (id: string | undefined) => select(tab, id),
    save,
    create,
    duplicate,
    del,
  };
}
