import type { Library } from '../../domain/library/library';
import { isGenericVariant, type ItemTarget, type ItemVariant } from '../../domain/items/types';
import { slugify, uniqueId } from '../../domain/ids';
import { useAppStore } from '../../state/store';

export interface ItemVariantCommands {
  save(v: ItemVariant): void;
  add(target: ItemTarget, itemId: string): string;
  duplicate(v: ItemVariant): string;
  canDuplicate?(v: ItemVariant): boolean;
  del(v: ItemVariant): void;
  canDelete(v: ItemVariant): boolean;
  isReadOnly(v: ItemVariant, itemTypeBuiltin: boolean): boolean;
}

function itemTypeNameOf(lib: Library, v: ItemVariant): string | undefined {
  switch (v.target) {
    case 'device':
      return lib.devices.get(v.itemId)?.name;
    case 'rack':
      return lib.racks.get(v.itemId)?.name;
    case 'optic':
      return lib.optics.get(v.itemId)?.name;
    case 'cable':
      return lib.cableMedia.get(v.itemId)?.name;
  }
}

/** Commands on items (vendor products) of item types. */
export function useItemVariants(lib: Library) {
  const upsert = useAppStore((s) => s.upsert);
  const remove = useAppStore((s) => s.remove);
  const variants = useAppStore((s) => s.project.variants);

  const save = (v: ItemVariant) => {
    if (isGenericVariant(v)) {
      const model = itemTypeNameOf(lib, v) ?? (v.model || v.id);
      const { specs: _sp, ...rest } = v;
      void _sp;
      upsert('variants', { ...rest, vendor: 'Generic', model, name: `Generic ${model}` });
      return;
    }
    upsert('variants', { ...v, name: [v.vendor, v.model].filter(Boolean).join(' ') || v.id });
  };

  /** An item type's Generic item (`<itemId>--generic`) keeps its vendor, model, and spec overrides fixed (only custom properties are editable). */
  const isReadOnly = (v: ItemVariant, _itemTypeBuiltin: boolean) => {
    void _itemTypeBuiltin;
    return isGenericVariant(v);
  };

  const takenVariantIds = () => [
    ...lib.variants.ids(),
    ...useAppStore.getState().project.variants.map((x) => x.id),
  ];

  const add = (target: ItemTarget, itemId: string): string => {
    const id = uniqueId(slugify(`${itemId}-item`), takenVariantIds());
    save({ id, name: id, target, itemId, vendor: '', model: '', properties: {} });
    return id;
  };
  const canDuplicate = (v: ItemVariant) => !isGenericVariant(v);
  const duplicate = (v: ItemVariant): string => {
    if (!canDuplicate(v)) return v.id;
    const id = uniqueId(slugify(`${v.itemId}-item`), takenVariantIds());
    save({ ...structuredClone(v), id, model: v.model ? `${v.model} (copy)` : '' });
    return id;
  };
  /** Vendor items saved in the project can be deleted; an item type's Generic item (`<itemId>--generic`) cannot. */
  const canDelete = (v: ItemVariant) => !isGenericVariant(v) && variants.some((x) => x.id === v.id);
  const del = (v: ItemVariant) => {
    if (canDelete(v)) remove('variants', v.id);
  };
  return { save, add, duplicate, canDuplicate, del, canDelete, isReadOnly };
}
