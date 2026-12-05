import { normalizeTopology } from '../topo/diagram';
import { renameRackDesignInTopo } from '../topo/edit';
import type { Project } from './types';

export const PROJECT_ITEM_KEYS = ['rackDesigns', 'layouts', 'topologies'] as const;
export type ProjectItemKey = (typeof PROJECT_ITEM_KEYS)[number];

export function isProjectItemKey(key: string): key is ProjectItemKey {
  return key === 'rackDesigns' || key === 'layouts' || key === 'topologies';
}

const KEBAB_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function isKebabCaseId(id: string): boolean {
  return KEBAB_ID_RE.test(id);
}

const ITEM_LABELS: Record<ProjectItemKey, string> = {
  rackDesigns: 'Rack design',
  layouts: 'Layout',
  topologies: 'Topology',
};

/**
 * Validates `newId` as a replacement `id` for `oldId` inside `items` (`project[key]`):
 * must be non-empty lowercase kebab-case (`[a-z0-9]+(?:-[a-z0-9]+)*`) and unused by any other item in that list.
 */
export function validateProjectItemId(
  items: readonly { readonly id: string }[],
  oldId: string,
  newId: string,
): string | undefined {
  if (!newId) return 'Id cannot be empty';
  if (!isKebabCaseId(newId)) {
    return 'Id must be lowercase kebab-case (a-z, 0-9, hyphens)';
  }
  if (newId === oldId) return undefined;
  if (items.some((item) => item.id === newId)) {
    return `Id "${newId}" is already in use`;
  }
  return undefined;
}

export function projectItemIdProblem(
  project: Project,
  key: ProjectItemKey,
  oldId: string,
  newId: string,
): string | undefined {
  return validateProjectItemId(project[key], oldId, newId);
}

export interface RenameProjectItemResult {
  project: Project;
  error?: string;
}

/** Cascades a rack design ID rename (`from -> to`) across all layout assignments and topology YAML sources. */
export function cascadeRackDesignRename(project: Project, from: string, to: string): Project {
  if (!from || !to || from === to) return project;

  let layoutsChanged = false;
  const layouts = project.layouts.map((l) => {
    if (!l.assignments.some((a) => a.designId === from)) return l;
    layoutsChanged = true;
    return {
      ...l,
      assignments: l.assignments.map((a) => (a.designId === from ? { ...a, designId: to } : a)),
    };
  });

  let toposChanged = false;
  const topologies = project.topologies.map((t) => {
    const nextSource = renameRackDesignInTopo(t.source, from, to);
    if (nextSource === t.source) return t;
    toposChanged = true;
    return normalizeTopology({ ...t, source: nextSource }, t.source);
  });

  if (!layoutsChanged && !toposChanged) return project;
  return {
    ...project,
    ...(layoutsChanged ? { layouts } : {}),
    ...(toposChanged ? { topologies } : {}),
  };
}

/**
 * Renames an item's `id` (`oldId -> newId`) in `project[key]` (`rackDesigns`, `layouts`, `topologies`) and updates
 * every in-project reference (`layouts[].assignments[].designId` and lossless `topologies[].source` edits for
 * `rackDesigns`). Rejects non-kebab-case, missing `oldId`, or duplicate `newId` with `{ project, error }` and no change.
 */
export function renameProjectItem(
  project: Project,
  key: ProjectItemKey,
  oldId: string,
  newId: string,
): RenameProjectItemResult {
  const list = project[key];
  const problem = validateProjectItemId(list, oldId, newId);
  if (problem) return { project, error: problem };

  if (!list.some((item) => item.id === oldId)) {
    return { project, error: `${ITEM_LABELS[key]} "${oldId}" not found` };
  }

  if (oldId === newId) return { project };

  if (key === 'rackDesigns') {
    const rackDesigns = project.rackDesigns.map((d) => (d.id === oldId ? { ...d, id: newId } : d));
    return {
      project: cascadeRackDesignRename({ ...project, rackDesigns }, oldId, newId),
    };
  }

  if (key === 'layouts') {
    const layouts = project.layouts.map((l) => (l.id === oldId ? { ...l, id: newId } : l));
    return { project: { ...project, layouts } };
  }

  const topologies = project.topologies.map((t) => (t.id === oldId ? { ...t, id: newId } : t));
  return { project: { ...project, topologies } };
}
