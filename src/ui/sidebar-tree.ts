export interface SidebarItem {
  id: string;
  name: string;
  /** Tree path of folders, e.g. ["Generic", "Switch"]. */
  path: string[];
  badge?: string;
  /** Extra text matched by the filter (vendor, model, id…). */
  keywords?: string;
  /** Identifier matched by the filter; defaults to `id` (pass `""` when `id` is an internal key). */
  matchId?: string;
  /** Sort keys per path level (parallel to `path`); folders without one sort by label. */
  pathOrder?: (number | string)[];
  /** Sort key among siblings; defaults to the name. */
  order?: number | string;
  /** Selectable sub-items shown under this item when it is expanded (e.g. vendor items of an item type). */
  children?: SidebarItem[];
}

type SortKey = number | string;

export interface TreeNode {
  key: string;
  label: string;
  order?: SortKey;
  folders: TreeNode[];
  items: SidebarItem[];
}

/** Numbers before strings; numbers ascending, strings by locale. */
function compareKeys(a: SortKey, b: SortKey): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'number') return -1;
  if (typeof b === 'number') return 1;
  return a.localeCompare(b);
}

/** Builds a folder tree from item paths; folders and items sort by their order key, else by label. */
export function buildTree(items: SidebarItem[]): TreeNode {
  const root: TreeNode = { key: '', label: '', folders: [], items: [] };
  for (const item of items) {
    let node = root;
    for (const [i, part] of item.path.entries()) {
      let next = node.folders.find((f) => f.label === part);
      if (!next) {
        next = { key: `${node.key}/${part}`, label: part, order: item.pathOrder?.[i], folders: [], items: [] };
        node.folders.push(next);
      }
      node = next;
    }
    node.items.push(item);
  }
  const itemLabel = (i: SidebarItem) => i.name.trim() || i.id;
  const sort = (n: TreeNode) => {
    n.folders.sort((a, b) => compareKeys(a.order ?? a.label, b.order ?? b.label) || a.label.localeCompare(b.label));
    n.items.sort((a, b) => compareKeys(a.order ?? itemLabel(a), b.order ?? itemLabel(b)) || itemLabel(a).localeCompare(itemLabel(b)));
    n.folders.forEach(sort);
  };
  sort(root);
  return root;
}

export function countItems(node: TreeNode): number {
  return node.items.length + node.folders.reduce((n, f) => n + countItems(f), 0);
}

export interface FilteredSidebarItems {
  items: SidebarItem[];
  /** Parent item ids included only via matching nested `children` (auto-expanded while filtered). */
  narrowedIds: ReadonlySet<string>;
  hasFilter: boolean;
}

const EMPTY_NARROWED: ReadonlySet<string> = new Set();

function parseFilterTerms(filter: string): string[] {
  return filter.toLowerCase().split(/\s+/).filter(Boolean);
}

function ownHaystack(item: SidebarItem): string {
  return [item.name, ...item.path, item.keywords ?? '', item.matchId ?? item.id].join(' ').toLowerCase();
}

function filterSidebarItem(
  item: SidebarItem,
  terms: readonly string[],
  ancestorHay = '',
): { item: SidebarItem; narrowed: boolean } | undefined {
  const selfHay = ancestorHay ? `${ancestorHay} ${ownHaystack(item)}` : ownHaystack(item);
  if (terms.every((t) => selfHay.includes(t))) {
    return { item, narrowed: false };
  }
  const kids = item.children;
  if (!kids || kids.length === 0) return undefined;
  const matchedKids: SidebarItem[] = [];
  for (const child of kids) {
    const res = filterSidebarItem(child, terms, selfHay);
    if (res) matchedKids.push(res.item);
  }
  if (matchedKids.length === 0) return undefined;
  return {
    item: { ...item, children: matchedKids },
    narrowed: true,
  };
}

/** Filters items against whitespace-separated terms, narrowing `children` when only specific sub-items match. */
export function filterSidebarItems(items: SidebarItem[], filter: string): FilteredSidebarItems {
  const terms = parseFilterTerms(filter);
  if (terms.length === 0) {
    return { items, narrowedIds: EMPTY_NARROWED, hasFilter: false };
  }
  const matched: SidebarItem[] = [];
  const narrowedIds = new Set<string>();
  for (const item of items) {
    const res = filterSidebarItem(item, terms);
    if (!res) continue;
    matched.push(res.item);
    if (res.narrowed) narrowedIds.add(res.item.id);
  }
  return { items: matched, narrowedIds, hasFilter: true };
}

/** Case-insensitive match of every whitespace-separated term against name, path, keywords, or a single child. */
export function matchesFilter(item: SidebarItem, filter: string): boolean {
  const terms = parseFilterTerms(filter);
  if (terms.length === 0) return true;
  return filterSidebarItem(item, terms) !== undefined;
}

