import { memo } from 'react';
import type { FolderSection } from '../domain/project/folder';
import { selectItemSource } from '../state/file-slice';
import { useAppStore } from '../state/store';

export interface ItemSourceProps {
  readonly section: FolderSection;
  readonly itemId: string;
  readonly builtin?: boolean;
}

/** Shared read-only inspector line showing which project-folder file an item lives in (`devices.right.source`). */
export const ItemSource = memo(function ItemSource({ section, itemId, builtin }: ItemSourceProps) {
  const source = useAppStore((s) => selectItemSource(s, section, itemId, builtin));
  return <p className="muted item-source">{`Source: ${source}`}</p>;
});
