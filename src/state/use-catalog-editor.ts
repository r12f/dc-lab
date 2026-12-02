import type { CatalogItem } from '../domain/catalog-item';
import { withoutPassThroughTwins } from '../domain/device/ports';
import { slugify, uniqueId } from '../domain/ids';
import { genericVariantId, type ItemTarget, type ItemVariant } from '../domain/items/types';
import type { ItemCollection } from '../domain/library/library';
import type { Project } from '../domain/project/types';
import type { PropertyValue } from '../domain/properties/types';
import { useAppStore } from './store';
import type { ModuleTab } from './ui-slice';

type CatalogKey = 'devices' | 'racks' | 'optics' | 'cableMedia';

const KEY_TO_TARGET: Record<CatalogKey, ItemTarget> = {
  devices: 'device',
  racks: 'rack',
  optics: 'optic',
  cableMedia: 'cable',
};

/**
 * Returns all IDs that must not be reused when creating or duplicating an item in `key`:
 * live catalog IDs, hidden built-ins, and any foreign-key references still present in `project`
 * (such as `rackDesigns[].templateId` after deleting a custom rack template), preventing `+ New`
 * from silently hijacking existing designs onto an unrelated newly created item.
 */
export function reservedCatalogIds(project: Project, key: CatalogKey, liveIds: readonly string[]): string[] {
  const out = new Set<string>(liveIds);
  for (const h of project.hiddenBuiltins) out.add(h);
  if (key === 'racks') {
    for (const d of project.rackDesigns) {
      if (d.templateId) out.add(d.templateId);
    }
  } else if (key === 'devices') {
    for (const d of project.rackDesigns) {
      for (const p of d.placements) if (p.deviceId) out.add(p.deviceId);
    }
    for (const l of project.layouts) {
      for (const c of l.colos) {
        for (const f of c.facilities) if (f.deviceId) out.add(f.deviceId);
      }
    }
  } else if (key === 'optics') {
    for (const d of project.rackDesigns) {
      for (const p of d.placements) {
        for (const s of Object.values(p.portSettings ?? {})) if (s.opticId) out.add(s.opticId);
        for (const s of Object.values(p.groupSettings ?? {})) if (s.opticId) out.add(s.opticId);
      }
    }
  } else if (key === 'cableMedia') {
    for (const d of project.rackDesigns) {
      for (const c of d.cables) if (c.mediaId) out.add(c.mediaId);
      for (const p of d.placements) {
        for (const s of Object.values(p.portSettings ?? {})) if (s.cableId) out.add(s.cableId);
        for (const s of Object.values(p.groupSettings ?? {})) if (s.cableId) out.add(s.cableId);
      }
    }
    for (const l of project.layouts) {
      for (const c of l.crossCables ?? []) if (c.mediaId) out.add(c.mediaId);
    }
  }
  return [...out];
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
  const srcGid = genericVariantId(src.id);
  const copyGid = genericVariantId(copy.id);
  const savedGeneric = project.variants.find((v) => v.id === srcGid && v.itemId === src.id);
  const effectiveGenericProps: Record<string, PropertyValue> = savedGeneric
    ? { ...src.properties, ...savedGeneric.properties }
    : { ...src.properties, ...project.builtinProperties[src.id], ...project.builtinProperties[srcGid] };

  const usedIds = new Set<string>(project.variants.map((v) => v.id));
  usedIds.add(copyGid);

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
    upsertVariant({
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
    if (v.itemId !== src.id || v.id === srcGid) continue;
    const nextId = uniqueId(slugify(`${copy.id}-item`), [...usedIds]);
    usedIds.add(nextId);
    const cloned = structuredClone(v);
    upsertVariant({
      ...cloned,
      id: nextId,
      itemId: copy.id,
      target,
      name: [cloned.vendor, cloned.model].filter(Boolean).join(' ') || nextId,
    });
  }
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
    const src = collection.get(id);
    if (!src) return;
    const project = useAppStore.getState().project;
    const withProfiles =
      key === 'devices' && project.builtinProfiles[id]
        ? ({ ...src, ...project.builtinProfiles[id] } as T)
        : src;
    const cloned = structuredClone(key === 'devices' ? (withoutPassThroughTwins(withProfiles as never) as T) : withProfiles);
    const srcProps = (cloned as T & { properties?: Record<string, PropertyValue> }).properties;
    delete (cloned as T & { properties?: Record<string, PropertyValue> }).properties;
    const taken = reservedCatalogIds(project, key, collection.ids());
    const copy: T = {
      ...cloned,
      id: uniqueId(slugify(`${src.id}-copy`), taken),
      name: `${src.name} (copy)`,
    };
    save(copy);
    duplicateCatalogItemVariants(
      useAppStore.getState().project,
      (v) => upsert('variants', v),
      KEY_TO_TARGET[key],
      { id: src.id, name: src.name, properties: srcProps },
      copy,
    );
    select(tab, copy.id);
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
