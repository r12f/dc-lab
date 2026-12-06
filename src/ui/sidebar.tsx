import { useState, type ReactNode } from 'react';
import { Button } from './button';
import { Splitter } from './splitter';
import { DEFAULT_SIDEBAR_LIST_HEIGHT, usePreferences } from '../state/preferences';
import { buildTree, countItems, filterSidebarItems, type SidebarItem, type TreeNode } from './sidebar-tree';

export type { SidebarItem } from './sidebar-tree';

interface Props {
  title: string;
  items: SidebarItem[];
  selectedId?: string;
  /** Optional secondary active id for sub-items (e.g. active colo under the selected DC layout). */
  activeSubId?: string;
  onSelect(id: string): void;
  onNew?(): void;
  onDuplicate?(id: string): void;
  /** False for items that cannot be duplicated (Generic items); the duplicate button is disabled with the reason. */
  canDuplicate?(id: string): boolean;
  cannotDuplicateReason?: string;
  onDelete?(id: string): void;
  /** False for items that cannot be deleted (built-ins); the delete button is disabled with the reason. */
  canDelete?(id: string): boolean;
  cannotDeleteReason?: string;
  /** Rendered under the title (forms, palettes). */
  header?: ReactNode;
  /** Rendered under the action bar. */
  footer?: ReactNode;
  /** Lower pane under the item list (e.g. the device palette); the list/pane boundary is draggable. */
  lower?: ReactNode;
  emptyText?: string;
  filterable?: boolean;
  /** Folders start collapsed (folders holding the selected item still open). */
  defaultCollapsed?: boolean;
  /** Items with children start expanded (e.g. DC › colo tree). */
  defaultExpandItems?: boolean;
}

interface TreeProps {
  node: TreeNode;
  depth: number;
  ancestorKeys: readonly string[];
  selectedId?: string;
  activeSubId?: string;
  /** Explicit open/closed overrides for folder keys. */
  folderOpen: ReadonlyMap<string, boolean>;
  defaultCollapsed: boolean;
  defaultExpandItems: boolean;
  /** Folder keys on the path to the selected item. */
  selectedPath: ReadonlySet<string>;
  /** Explicit open/closed overrides for items with children. */
  itemOpen: ReadonlyMap<string, boolean>;
  /** Parent item ids matched only via nested child items (auto-expanded while filtered). */
  narrowedIds: ReadonlySet<string>;
  forceOpen: boolean;
  onToggle(key: string, currentlyOpen: boolean, ancestorKeys: readonly string[]): void;
  onExpand(id: string, currentlyOpen: boolean): void;
  onSelect(id: string): void;
}

function ItemRow({ item, depth, selectedId, activeSubId, open, onExpand, onSelect }: {
  item: SidebarItem;
  depth: number;
  selectedId?: string;
  activeSubId?: string;
  open: boolean;
  onExpand(id: string, currentlyOpen: boolean): void;
  onSelect(id: string): void;
}) {
  const kids = item.children ?? [];
  const pad = 12 + depth * 12;
  const itemLabel = item.name.trim() || item.id;
  return (
    <>
      <div className={`sidebar-item ${item.id === selectedId ? 'active' : ''}`} style={{ paddingLeft: pad }} onClick={() => onSelect(item.id)}>
        {kids.length > 0
          ? <span className="caret" onClick={(e) => { e.stopPropagation(); onExpand(item.id, open); }}>{open ? '▾' : '▸'}</span>
          : <span className="caret" />}
        <span className="sidebar-item-name">{itemLabel}</span>
        {item.badge && <span className="badge">{item.badge}</span>}
      </div>
      {open && kids.map((c) => (
        <div key={c.id} className={`sidebar-item sidebar-subitem ${c.id === selectedId || c.id === activeSubId ? 'active' : ''}`}
          style={{ paddingLeft: pad + 26 }} onClick={() => onSelect(c.id)}>
          <span className="sidebar-item-name">{c.name.trim() || c.id}</span>
          {c.badge && <span className="badge">{c.badge}</span>}
        </div>
      ))}
    </>
  );
}

function Tree(props: TreeProps) {
  const {
    node,
    depth,
    ancestorKeys,
    selectedId,
    activeSubId,
    folderOpen,
    defaultCollapsed,
    defaultExpandItems,
    selectedPath,
    itemOpen,
    narrowedIds,
    forceOpen,
    onExpand,
    onSelect,
  } = props;
  const indent = { paddingLeft: 12 + depth * 12 };
  return (
    <>
      {node.folders.map((f) => {
        const base = defaultCollapsed ? selectedPath.has(f.key) : true;
        const open = forceOpen || (folderOpen.get(f.key) ?? base);
        return (
          <div key={f.key}>
            <div className="tree-folder" style={indent} onClick={() => props.onToggle(f.key, open, ancestorKeys)}>
              <span className="caret">{open ? '▾' : '▸'}</span>
              <span className="sidebar-item-name">{f.label}</span>
              <span className="badge">{countItems(f)}</span>
            </div>
            {open && <Tree {...props} node={f} depth={depth + 1} ancestorKeys={[...ancestorKeys, f.key]} />}
          </div>
        );
      })}
      {node.items.map((i) => {
        const hasSelectedChild = Boolean(
          (selectedId && i.children?.some((c) => c.id === selectedId)) ||
          (activeSubId && i.children?.some((c) => c.id === activeSubId)),
        );
        const baseOpen = defaultExpandItems || hasSelectedChild;
        const open = narrowedIds.has(i.id) || (itemOpen.get(i.id) ?? baseOpen);
        return (
          <ItemRow
            key={i.id}
            item={i}
            depth={depth}
            selectedId={selectedId}
            activeSubId={activeSubId}
            onExpand={onExpand}
            onSelect={onSelect}
            open={open}
          />
        );
      })}
    </>
  );
}

/** Two stacked chevrons: pointing apart = expand all, pointing together = collapse all. */
function ChevronsIcon({ out = false }: { out?: boolean }) {
  const d = out ? 'M4 6l4-3 4 3M4 10l4 3 4-3' : 'M4 3l4 3 4-3M4 13l4-3 4 3';
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ display: 'block' }}>
      <path d={d} />
    </svg>
  );
}

/** Filterable, collapsible tree of items with New / Duplicate / Delete actions. */
export function Sidebar(props: Props) {
  const {
    title,
    items,
    selectedId,
    activeSubId,
    onSelect,
    onNew,
    onDuplicate,
    canDuplicate,
    cannotDuplicateReason = 'Generic items cannot be duplicated',
    onDelete,
    canDelete,
    cannotDeleteReason = 'Built-in items cannot be deleted',
    header,
    footer,
    emptyText,
    filterable,
    lower,
    defaultCollapsed = false,
    defaultExpandItems = false,
  } = props;
  const listHeight = usePreferences((s) => s.sidebarListHeight);
  const setListHeight = usePreferences((s) => s.setSidebarListHeight);
  const [filter, setFilter] = useState('');
  const [folderOpen, setFolderOpen] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const [itemOpen, setItemOpen] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const { items: visible, narrowedIds, hasFilter } = filterSidebarItems(items, filter);
  const selected = items.flatMap((i) => [i, ...(i.children ?? [])]).find((i) => i.id === selectedId);
  const selectedLabel = selected ? selected.name.trim() || selected.id : '';
  const selectedOwner = items.find((i) => i.id === selectedId || i.children?.some((c) => c.id === selectedId));
  const selectedPathKeys = (selectedOwner?.path ?? []).map((_, n, p) => `/${p.slice(0, n + 1).join('/')}`);
  const selectedPath = new Set(selectedPathKeys);

  const selectionSig = `${selectedId ?? ''}\u0000${activeSubId ?? ''}\u0000${selectedPathKeys.join('\u0000')}`;
  const [prevSelectionSig, setPrevSelectionSig] = useState(selectionSig);
  let activeFolderOpen = folderOpen;
  let activeItemOpen = itemOpen;
  if (prevSelectionSig !== selectionSig) {
    setPrevSelectionSig(selectionSig);
    if (selectedId !== undefined && selectedPathKeys.some((k) => folderOpen.get(k) === false)) {
      const next = new Map(folderOpen);
      for (const k of selectedPathKeys) {
        if (next.get(k) === false) next.delete(k);
      }
      activeFolderOpen = next;
      setFolderOpen(next);
    }
    if (selectedOwner && itemOpen.get(selectedOwner.id) === false && selectedOwner.children?.some((c) => c.id === selectedId || c.id === activeSubId)) {
      const next = new Map(itemOpen);
      next.delete(selectedOwner.id);
      activeItemOpen = next;
      setItemOpen(next);
    }
  }

  const expand = (id: string, currentlyOpen: boolean) =>
    setItemOpen((cur) => {
      const next = new Map(cur);
      next.set(id, !currentlyOpen);
      return next;
    });
  const toggle = (key: string, currentlyOpen: boolean, ancestorKeys: readonly string[]) =>
    setFolderOpen((c) => {
      const next = new Map(c);
      const nextOpen = !currentlyOpen;
      if (nextOpen) {
        for (const ancestor of ancestorKeys) next.set(ancestor, true);
      }
      next.set(key, nextOpen);
      return next;
    });

  const tree = buildTree(visible);
  const allFolderKeys = new Set<string>();
  const allExpandableItemIds: string[] = [];
  for (const item of items) {
    if (item.children?.length) allExpandableItemIds.push(item.id);
    for (let n = 0; n < item.path.length; n += 1) {
      allFolderKeys.add(`/${item.path.slice(0, n + 1).join('/')}`);
    }
  }
  /** Explicitly opens (or closes) every folder in the sidebar. */
  const setAll = (open: boolean) => {
    setFolderOpen(new Map([...allFolderKeys].map((k) => [k, open])));
    if (defaultExpandItems) {
      setItemOpen(new Map(allExpandableItemIds.map((id) => [id, open])));
    } else if (!open) {
      setItemOpen(new Map());
    }
  };

  return (
    <div className="sidebar-inner">
      <div className="sidebar-head">
        <h2 title={title}>{title}</h2>
        <div className="sidebar-head-actions">
          {onNew && <Button variant="primary" onClick={onNew}>+ New</Button>}
          {onDuplicate && (
            <Button className="btn-icon" aria-label="Duplicate"
              title={!selected ? 'Duplicate (select an item)' : canDuplicate && !canDuplicate(selected.id) ? cannotDuplicateReason : `Duplicate "${selectedLabel}"`}
              disabled={!selected || (!!canDuplicate && !canDuplicate(selected.id))}
              onClick={() => selected && (!canDuplicate || canDuplicate(selected.id)) && onDuplicate(selected.id)}>⧉</Button>
          )}
          {onDelete && (
            <Button className="btn-icon" variant="danger" aria-label="Delete"
              title={!selected ? 'Delete (select an item)' : canDelete && !canDelete(selected.id) ? cannotDeleteReason : `Delete "${selectedLabel}"`}
              disabled={!selected || (!!canDelete && !canDelete(selected.id))}
              onClick={() => selected && confirm(`Delete "${selectedLabel}"?`) && onDelete(selected.id)}>✕</Button>
          )}
        </div>
      </div>
      {header}
      {(() => {
        const list = (
          <>
            {filterable && (
              <div className="sidebar-filter">
                <input placeholder="Filter…" value={filter} onChange={(e) => setFilter(e.target.value)} />
                <Button className="btn-icon" title="Expand all" aria-label="Expand all" onClick={() => setAll(true)}><ChevronsIcon out /></Button>
                <Button className="btn-icon" title="Collapse all" aria-label="Collapse all" onClick={() => setAll(false)}><ChevronsIcon /></Button>
              </div>
            )}
            <div className="sidebar-list">
              {visible.length === 0 && <p className="muted pad">{items.length ? 'No matches.' : emptyText ?? 'Nothing here yet.'}</p>}
              <Tree node={tree} depth={0} ancestorKeys={[]} selectedId={selectedId} activeSubId={activeSubId}
                folderOpen={activeFolderOpen} defaultCollapsed={defaultCollapsed} defaultExpandItems={defaultExpandItems}
                selectedPath={selectedPath} itemOpen={activeItemOpen} narrowedIds={narrowedIds} forceOpen={hasFilter}
                onToggle={toggle} onExpand={expand} onSelect={onSelect} />
            </div>
          </>
        );
        if (!lower) return list;
        return (
          <>
            <div className="sidebar-split-top" style={{ height: listHeight }}>{list}</div>
            <Splitter orientation="horizontal" label="List height" width={listHeight} direction={1}
              onResize={setListHeight} onReset={() => setListHeight(DEFAULT_SIDEBAR_LIST_HEIGHT)} />
            <div className="sidebar-split-bottom">{lower}</div>
          </>
        );
      })()}
      {footer}
    </div>
  );
}
