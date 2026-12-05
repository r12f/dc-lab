import { memo } from 'react';
import type { FolderSection } from '../domain/project/folder';
import { selectItemSource, type CatalogFolderSection } from '../state/file-slice';
import { useAppStore } from '../state/store';

export interface ItemSourceProps {
  readonly section: FolderSection;
  readonly itemId: string;
  readonly builtin?: boolean;
  readonly ownerSection?: CatalogFolderSection;
}

/** Shared read-only inspector line showing which project-folder file an item lives in (`devices.right.source`). */
export const ItemSource = memo(function ItemSource({ section, itemId, builtin, ownerSection }: ItemSourceProps) {
  const source = useAppStore((s) => selectItemSource(s, section, itemId, builtin, ownerSection));
  return <p className="muted item-source">{`Source: ${source}`}</p>;
});
