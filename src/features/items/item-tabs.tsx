import { useState, type ReactNode } from 'react';
import type { CatalogFolderSection } from '../../state/file-slice';
import { ItemSource } from '../../ui/item-source';
import { Tabs } from '../../ui/tabs';

interface Props {
  /** Item editor (an item is open) or the item list. */
  items: ReactNode;
  itemCount: number;
  /** An item (not the item type) is selected: the Items tab is shown. */
  itemSelected: boolean;
  /** Selected item id (`dc-lab/item@1`) when `itemSelected` is true. */
  selectedItemId?: string;
  /** True when the selected item is a library-synthesized generic item of a built-in type. */
  selectedItemBuiltin?: boolean;
  /** Parent catalog section for disambiguating synthesized generic items. */
  ownerSection?: CatalogFolderSection;
  /** Back to the item type (deselects the item). */
  onLeaveItem(): void;
  /** The item type editor. */
  children: ReactNode;
}

/** Inspector with an "Item type" tab and a separate "Items (n)" tab (Devices, Optics & Cables, Racks). */
export function ItemTabs({
  items,
  itemCount,
  itemSelected,
  selectedItemId,
  selectedItemBuiltin,
  ownerSection,
  onLeaveItem,
  children,
}: Props) {
  const [tab, setTab] = useState<'type' | 'items'>(itemSelected ? 'items' : 'type');
  if (itemSelected && tab !== 'items') {
    setTab('items');
  }
  // Opening an item (from the sidebar or the list) shows the Items tab.
  const showItems = tab === 'items' || itemSelected;
  return (
    <div className="inspector-inner">
      <Tabs<'type' | 'items'> tabs={[{ id: 'type', label: 'Item type' }, { id: 'items', label: `Items (${itemCount})` }]}
        value={showItems ? 'items' : 'type'} onChange={(t) => { setTab(t); if (t === 'type') onLeaveItem(); }} />
      {showItems && itemSelected && selectedItemId !== undefined && (
        <ItemSource section="items" itemId={selectedItemId} builtin={selectedItemBuiltin} ownerSection={ownerSection} />
      )}
      {showItems ? items : children}
    </div>
  );
}
