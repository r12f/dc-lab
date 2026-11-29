import type { StateCreator } from 'zustand';
import { pruneCrossCables } from '../domain/layout/cross-cables';
import type { DesignLookup } from '../domain/layout/tiles';
import { emptyProject, type BuiltinProfiles, type Project } from '../domain/project/types';
import { mergeProjects } from '../domain/project/serializer';
import type { PropertyDef, PropertyValue } from '../domain/properties/types';
import { withValue } from '../domain/properties/properties';
import { useTraces } from './traces';
import type { UiSlice } from './ui-slice';

export type ListKey = 'devices' | 'racks' | 'optics' | 'cableMedia' | 'variants' | 'rackDesigns' | 'layouts' | 'topologies';
type ItemOf<K extends ListKey> = Project[K][number];

/** Prunes invalidated `crossCables` across all DC layouts whenever rack designs (or deleted custom cables) change. */
function syncLayoutCrossCables(project: Project, deletedCableMediaId?: string): Project {
  if (!project.layouts.length) return project;
  const designById = new Map(project.rackDesigns.map((d) => [d.id, d]));
  const designs: DesignLookup = (id) => designById.get(id);
  let changed = false;
  const layouts = project.layouts.map((l) => {
    let next = pruneCrossCables(designs, l);
    if (deletedCableMediaId && next.crossCables?.some((c) => c.mediaId === deletedCableMediaId)) {
      next = { ...next, crossCables: next.crossCables.filter((c) => c.mediaId !== deletedCableMediaId) };
    }
    if (next !== l) changed = true;
    return next;
  });
  return changed ? { ...project, layouts } : project;
}

function nextLayoutEpoch(epochs: Record<string, number>, id: string): Record<string, number> {
  const prev = Object.hasOwn(epochs, id) ? epochs[id] : 0;
  return { ...epochs, [id]: prev + 1 };
}

export interface ProjectSlice {
  project: Project;
  /** Monotonic counter incremented whenever `setProject` replaces the active project (`New`, `Open`, `Reload`). */
  projectEpoch: number;
  /** Per-layout generation counter incremented when a layout is created or deleted so recreated IDs never inherit stale UI state. */
  layoutEpochs: Record<string, number>;
  setProject(project: Project): void;
  importProject(incoming: Project): void;
  renameProject(name: string): void;
  upsert<K extends ListKey>(key: K, item: ItemOf<K>): void;
  update<K extends ListKey>(key: K, id: string, fn: (item: ItemOf<K>) => ItemOf<K>): void;
  remove(key: ListKey, id: string): void;
  upsertPropertyDef(def: PropertyDef): void;
  removePropertyDef(id: string): void;
  /** Sets a custom property value on a built-in device/rack (stored in the project). */
  setBuiltinProperty(itemId: string, propertyId: string, value: PropertyValue | undefined): void;
  /** Saves the breakout profiles of a built-in device (undefined = back to the built-in ones). */
  setBuiltinProfiles(deviceId: string, profiles: BuiltinProfiles | undefined): void;
}

export const createProjectSlice: StateCreator<ProjectSlice & Partial<Pick<UiSlice, 'selected'>>, [], [], ProjectSlice> = (set) => ({
  project: emptyProject(),
  projectEpoch: 0,
  layoutEpochs: {},
  setProject: (project) => {
    useTraces.getState().clear();
    set((s) => ({
      project,
      projectEpoch: s.projectEpoch + 1,
      layoutEpochs: {},
      ...(s.selected
        ? {
            selected: {
              ...s.selected,
              designer: project.rackDesigns.some((d) => d.id === s.selected?.designer) ? s.selected.designer : undefined,
              layout: project.layouts.some((l) => l.id === s.selected?.layout) ? s.selected.layout : undefined,
              topo: project.topologies.some((t) => t.id === s.selected?.topo) ? s.selected.topo : undefined,
            },
          }
        : {}),
    }));
  },
  importProject: (incoming) => set((s) => ({ project: mergeProjects(s.project, incoming) })),
  renameProject: (name) => set((s) => ({ project: { ...s.project, name } })),
  upsert: (key, item) =>
    set((s) => {
      const list = s.project[key] as { id: string }[];
      const exists = list.some((i) => i.id === item.id);
      const nextList = exists ? list.map((i) => (i.id === item.id ? item : i)) : [...list, item];
      const nextProject = { ...s.project, [key]: nextList };
      return {
        project: key === 'rackDesigns' ? syncLayoutCrossCables(nextProject) : nextProject,
        ...(key === 'layouts' && !exists ? { layoutEpochs: nextLayoutEpoch(s.layoutEpochs, item.id) } : {}),
      };
    }),
  update: (key, id, fn) =>
    set((s) => {
      const list = s.project[key] as { id: string }[];
      const nextList = list.map((i) => (i.id === id ? (fn as (x: unknown) => { id: string })(i) : i));
      const nextProject = { ...s.project, [key]: nextList };
      return { project: key === 'rackDesigns' ? syncLayoutCrossCables(nextProject) : nextProject };
    }),
  remove: (key, id) => {
    if (key === 'layouts') useTraces.getState().removeLayout(id);
    set((s) => {
      const nextProject = { ...s.project, [key]: (s.project[key] as { id: string }[]).filter((i) => i.id !== id) };
      if (key === 'rackDesigns') return { project: syncLayoutCrossCables(nextProject) };
      if (key === 'cableMedia') return { project: syncLayoutCrossCables(nextProject, id) };
      if (key === 'layouts') {
        return {
          project: nextProject,
          layoutEpochs: nextLayoutEpoch(s.layoutEpochs, id),
          ...(s.selected && s.selected.layout === id ? { selected: { ...s.selected, layout: undefined } } : {}),
        };
      }
      return { project: nextProject };
    });
  },
  upsertPropertyDef: (def) =>
    set((s) => {
      const defs = s.project.propertyDefs;
      const next = defs.some((d) => d.id === def.id) ? defs.map((d) => (d.id === def.id ? def : d)) : [...defs, def];
      return { project: { ...s.project, propertyDefs: next } };
    }),
  removePropertyDef: (id) =>
    set((s) => ({ project: { ...s.project, propertyDefs: s.project.propertyDefs.filter((d) => d.id !== id) } })),
  setBuiltinProperty: (itemId, propertyId, value) =>
    set((s) => ({
      project: {
        ...s.project,
        builtinProperties: { ...s.project.builtinProperties, [itemId]: withValue(s.project.builtinProperties[itemId], propertyId, value) },
      },
    })),
  setBuiltinProfiles: (deviceId, profiles) =>
    set((s) => {
      const next = { ...s.project.builtinProfiles };
      if (profiles) next[deviceId] = profiles; else delete next[deviceId];
      return { project: { ...s.project, builtinProfiles: next } };
    }),
});
