import type { Library } from '../../domain/library/library';
import { GENERIC_SUFFIX, type ItemTarget, type ItemVariant } from '../../domain/items/types';
import { slugify, uniqueId } from '../../domain/ids';
import { useAppStore } from '../../state/store';

/** Commands on items (vendor products) of item types. */
export function useItemVariants(lib: Library) {
  const upsert = useAppStore((s) => s.upsert);
  const remove = useAppStore((s) => s.remove);
  const variants = useAppStore((s) => s.project.variants);

  const save = (v: ItemVariant) => upsert('variants', { ...v, name: [v.vendor, v.model].filter(Boolean).join(' ') || v.id });

  /** Synthesized generic items of built-in item types are fixed (only their property values are editable). */
  const isReadOnly = (v: ItemVariant, itemTypeBuiltin: boolean) => itemTypeBuiltin && lib.variants.isSynthesized(v.id);

  const add = (target: ItemTarget, itemId: string): string => {
    const id = uniqueId(slugify(`${itemId}-item`), lib.variants.ids());
    save({ id, name: id, target, itemId, vendor: '', model: '', properties: {} });
    return id;
  };
  const duplicate = (v: ItemVariant): string => {
    const id = uniqueId(slugify(`${v.itemId}-item`), lib.variants.ids());
    save({ ...structuredClone(v), id, model: v.model ? `${v.model} (copy)` : '' });
    return id;
  };
  /** Vendor items saved in the project can be deleted; an item type's Generic item (`<itemId>--generic`) cannot. */
  const canDelete = (v: ItemVariant) => !v.id.endsWith(GENERIC_SUFFIX) && variants.some((x) => x.id === v.id);
  const del = (v: ItemVariant) => {
    if (canDelete(v)) remove('variants', v.id);
  };
  return { save, add, duplicate, del, canDelete, isReadOnly };
}

export type ItemVariantCommands = ReturnType<typeof useItemVariants>;
