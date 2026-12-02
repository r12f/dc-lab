import { slugify } from '../../domain/ids';
import { isGenericVariant } from '../../domain/items/types';
import type { Library } from '../../domain/library/library';
import type { SidebarItem } from '../../ui/sidebar';
import { variantLabel } from '../../domain/items/variants';
import { toItemKey } from './item-key';

function isAutoVariantId(itemId: string, variantId: string): boolean {
  if (isGenericVariant({ id: variantId })) return true;
  const base = slugify(`${itemId}-item`);
  if (variantId === base) return true;
  if (!variantId.startsWith(`${base}-`)) return false;
  return /^\d+$/.test(variantId.slice(base.length + 1));
}

/** Sidebar children of an item type: its items, Generic first, with vendor / model as the name. */
export function variantChildren(lib: Library, itemId: string, path: string[]): SidebarItem[] {
  const def = lib.variants.defaultOf(itemId); // the Generic item
  return lib.variants.of(itemId)
    .map((v) => ({
      id: toItemKey(v.id),
      matchId: isAutoVariantId(itemId, v.id) ? '' : v.id,
      name: variantLabel(v) || v.id,
      path,
      badge: v.id === def?.id ? 'generic' : undefined,
      keywords: `${v.vendor} ${v.model}`,
    }))
    .sort((a, b) => Number(!a.badge) - Number(!b.badge) || a.name.localeCompare(b.name));
}
