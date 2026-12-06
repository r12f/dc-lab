import type { StateCreator } from 'zustand';
import { BUILTIN_CATALOG } from '../catalog';
import { reconcileDesignPorts } from '../domain/design/cross-rack';
import { basePlacementId } from '../domain/design/placement';
import type { Placement } from '../domain/design/types';
import { pruneDeviceProfileSettings } from '../domain/device/port-settings';
import { normalizeDeviceForCategory } from '../domain/device/categories';
import type { BreakoutProfile, DeviceDefinition, PortSetting } from '../domain/device/types';
import { GENERIC_SUFFIX, genericVariantId, isGenericVariant, type ItemTarget, type ItemVariant } from '../domain/items/types';
import { pruneCrossCables } from '../domain/layout/cross-cables';
import { normalizeFacilityForKind } from '../domain/layout/facility-load';
import { removeAssignments } from '../domain/layout/remove';
import type { DesignLookup } from '../domain/layout/tiles';
import type { DcLayout, Facility } from '../domain/layout/types';
import { Library, type CatalogSet } from '../domain/library/library';
import { isActiveCable, normalizeCableForType } from '../domain/optics/cable-types';
import type { CableMedia } from '../domain/optics/types';
import type { Project } from '../domain/project/types';
import {
  LIST_KEY_TO_SECTION,
  newProjectFolder,
  renameItemInFolder,
  type FolderSection,
  type ProjectFolder,
} from '../domain/project/folder';
import { pruneProjectPropertyValues, pruneStoredPropertyValues } from '../domain/project/property-cleanup';
import {
  cascadeRackDesignRename,
  isKebabCaseId,
  isProjectItemKey,
  projectItemIdProblem,
  renameProjectItem,
  type ProjectItemKey,
  type RenameProjectItemResult,
} from '../domain/project/rename';
import { mergeProjects } from '../domain/project/serializer';
import type { PropertyDef, PropertyValue } from '../domain/properties/types';
import { isAllowedPropertyValueForTarget, normalizePropertyDef, withValue } from '../domain/properties/properties';
import { footprintTiles } from '../domain/rack/side-elements';
import { normalizeRack, type RackTemplate } from '../domain/rack/types';
import { normalizeTopology } from '../domain/topo/diagram';
import { setTopologyBom, topologyBom, type Topology } from '../domain/topo/virtual';
import type { FileSlice } from './file-slice';
import { layoutSessionKeyOf, useLayoutSession } from './layout-session';
import { useTraces } from './traces';
import { useTopoExport } from './topo-export';
import type { ModuleTab, UiSlice } from './ui-slice';

export type ListKey = 'devices' | 'racks' | 'optics' | 'cableMedia' | 'variants' | 'rackDesigns' | 'layouts' | 'topologies';
export {
  isKebabCaseId,
  isProjectItemKey,
  projectItemIdProblem,
  renameProjectItem,
  type ProjectItemKey,
  type RenameProjectItemResult,
};
type CatalogKey = 'devices' | 'racks' | 'optics' | 'cableMedia';
type ItemOf<K extends ListKey> = Project[K][number];

const CATALOG_TARGET: Partial<Record<ListKey, ItemTarget>> = {
  devices: 'device',
  racks: 'rack',
  optics: 'optic',
  cableMedia: 'cable',
};

const CABLING_KEYS: ReadonlySet<ListKey> = new Set(['devices', 'racks', 'optics', 'cableMedia', 'rackDesigns']);

function cleanBomPicks(
  picks: Record<string, string> | undefined,
  deletedTypeId: string | undefined,
  shouldDropVariant: (variantId: string) => boolean,
): Record<string, string> | undefined {
  if (!picks) return undefined;
  const next: Record<string, string> = {};
  let changed = false;
  for (const [k, v] of Object.entries(picks)) {
    const typeDeleted = !!deletedTypeId && (k === deletedTypeId || k.startsWith(`${deletedTypeId}@`));
    if (typeDeleted || shouldDropVariant(v)) {
      changed = true;
    } else {
      next[k] = v;
    }
  }
  if (!changed) return picks;
  return Object.keys(next).length ? next : undefined;
}

function cleanBomSiAdjustable(
  siMap: Record<string, boolean> | undefined,
  deletedTypeId: string | undefined,
  shouldDropVariant: (variantId: string) => boolean,
): Record<string, boolean> | undefined {
  if (!siMap) return undefined;
  const next: Record<string, boolean> = {};
  let changed = false;
  for (const [k, v] of Object.entries(siMap)) {
    const typeDeleted = !!deletedTypeId && (k === deletedTypeId || k.startsWith(`${deletedTypeId}@`));
    const hashIdx = k.lastIndexOf('#');
    const fixedVariantId = hashIdx >= 0 ? k.slice(hashIdx + 1) : '';
    if (typeDeleted || (fixedVariantId !== '' && shouldDropVariant(fixedVariantId))) {
      changed = true;
    } else {
      next[k] = v;
    }
  }
  if (!changed) return siMap;
  return Object.keys(next).length ? next : undefined;
}

function pruneVariantRefs(
  project: Project,
  deletedTypeId: string | undefined,
  shouldDropVariant: (variantId: string) => boolean,
): Project {
  let designsChanged = false;
  const rackDesigns = project.rackDesigns.map((d) => {
    let next = d;
    let cablesChanged = false;
    const cables = next.cables.map((c) => {
      if (!c.itemId || !shouldDropVariant(c.itemId)) return c;
      cablesChanged = true;
      const { itemId: _i, ...rest } = c;
      void _i;
      return rest;
    });
    let placementsChanged = false;
    const placements = next.placements.map((p) => {
      const legacyItemId = (p as { itemId?: string }).itemId;
      if (!legacyItemId || !shouldDropVariant(legacyItemId)) return p;
      placementsChanged = true;
      const { itemId: _i, ...rest } = p as Placement & { itemId?: string };
      void _i;
      return rest;
    });
    if (cablesChanged || placementsChanged) {
      next = {
        ...next,
        ...(cablesChanged ? { cables } : {}),
        ...(placementsChanged ? { placements } : {}),
      };
    }
    const bomItems = cleanBomPicks(next.bomItems, deletedTypeId, shouldDropVariant);
    const bomSiAdjustable = cleanBomSiAdjustable(next.bomSiAdjustable, deletedTypeId, shouldDropVariant);
    if (bomItems !== next.bomItems || bomSiAdjustable !== next.bomSiAdjustable) {
      next = { ...next, bomItems, bomSiAdjustable };
    }
    if (next !== d) designsChanged = true;
    return next;
  });

  let layoutsChanged = false;
  const layouts = project.layouts.map((l) => {
    let next = l;
    let colosChanged = false;
    const colos = next.colos.map((c) => {
      if (c.facilities.length === 0) return c;
      let facChanged = false;
      const facilities = c.facilities.map((f) => {
        const legacyItemId = (f as { itemId?: string }).itemId;
        if (!legacyItemId || !shouldDropVariant(legacyItemId)) return f;
        facChanged = true;
        const { itemId: _i, ...rest } = f as Facility & { itemId?: string };
        void _i;
        return rest;
      });
      if (!facChanged) return c;
      colosChanged = true;
      return { ...c, facilities };
    });
    if (colosChanged) next = { ...next, colos };
    const bomItems = cleanBomPicks(next.bomItems, deletedTypeId, shouldDropVariant);
    const bomSiAdjustable = cleanBomSiAdjustable(next.bomSiAdjustable, deletedTypeId, shouldDropVariant);
    if (bomItems !== next.bomItems || bomSiAdjustable !== next.bomSiAdjustable) {
      next = { ...next, bomItems, bomSiAdjustable };
    }
    if (next !== l) layoutsChanged = true;
    return next;
  });

  let toposChanged = false;
  const topologies = project.topologies.map((t) => {
    const curBom = topologyBom(t.source);
    if (!curBom?.items) return t;
    const items = cleanBomPicks(curBom.items, deletedTypeId, shouldDropVariant);
    if (items === curBom.items) return t;
    const nextSource = setTopologyBom(t.source, items ? { ...curBom, items } : undefined);
    if (nextSource === t.source) return t;
    toposChanged = true;
    return { ...t, source: nextSource };
  });

  if (!designsChanged && !layoutsChanged && !toposChanged) return project;
  return {
    ...project,
    ...(designsChanged ? { rackDesigns } : {}),
    ...(layoutsChanged ? { layouts } : {}),
    ...(toposChanged ? { topologies } : {}),
  };
}

function scrubPortSettingsRefs(
  map: Record<string, PortSetting> | undefined,
  dropOptic: (opticId: string) => boolean,
  dropCable: (cableId: string) => boolean,
): Record<string, PortSetting> | undefined {
  if (!map) return map;
  let changed = false;
  const next: Record<string, PortSetting> = {};
  for (const [k, s] of Object.entries(map)) {
    const clearOptic = Boolean(s.opticId && dropOptic(s.opticId));
    const clearCable = Boolean(s.cableId && dropCable(s.cableId));
    if (!clearOptic && !clearCable) {
      next[k] = s;
      continue;
    }
    changed = true;
    const { opticId, cableId, ...rest } = s;
    const cleaned: PortSetting = {
      ...rest,
      ...(!clearOptic && opticId !== undefined ? { opticId } : {}),
      ...(!clearCable && cableId !== undefined ? { cableId } : {}),
    };
    if (Object.keys(cleaned).length > 0) next[k] = cleaned;
  }
  return changed ? next : map;
}

function scrubBreakoutProfilesRefs(
  profiles: readonly BreakoutProfile[],
  dropOptic: (opticId: string) => boolean,
  dropCable: (cableId: string) => boolean,
): BreakoutProfile[] {
  let changed = false;
  const next = profiles.map((bp) => {
    const groupDefaults = scrubPortSettingsRefs(bp.groupDefaults, dropOptic, dropCable) ?? bp.groupDefaults;
    const overrides = scrubPortSettingsRefs(bp.overrides, dropOptic, dropCable) ?? bp.overrides;
    if (groupDefaults === bp.groupDefaults && overrides === bp.overrides) return bp;
    changed = true;
    return { ...bp, groupDefaults, overrides };
  });
  return changed ? next : (profiles as BreakoutProfile[]);
}

function pruneCatalogSettingRefs(
  project: Project,
  dropOptic: (opticId: string) => boolean,
  dropCable: (cableId: string) => boolean,
): Project {
  let devicesChanged = false;
  const devices = project.devices.map((d) => {
    if (!d.breakoutProfiles.length) return d;
    const breakoutProfiles = scrubBreakoutProfilesRefs(d.breakoutProfiles, dropOptic, dropCable);
    if (breakoutProfiles === d.breakoutProfiles) return d;
    devicesChanged = true;
    return { ...d, breakoutProfiles };
  });

  let designsChanged = false;
  const rackDesigns = project.rackDesigns.map((d) => {
    let pChanged = false;
    const placements = d.placements.map((p) => {
      const portSettings = scrubPortSettingsRefs(p.portSettings, dropOptic, dropCable) ?? p.portSettings;
      const groupSettings = scrubPortSettingsRefs(p.groupSettings, dropOptic, dropCable);
      if (portSettings === p.portSettings && groupSettings === p.groupSettings) return p;
      pChanged = true;
      return { ...p, portSettings, ...(groupSettings !== undefined ? { groupSettings } : {}) };
    });
    if (!pChanged) return d;
    designsChanged = true;
    return { ...d, placements };
  });

  if (!devicesChanged && !designsChanged) return project;
  return {
    ...project,
    ...(devicesChanged ? { devices } : {}),
    ...(designsChanged ? { rackDesigns } : {}),
  };
}

function pruneMissingVariantRefs(project: Project, builtin: CatalogSet = BUILTIN_CATALOG): Project {
  const cleanedProps = pruneProjectPropertyValues(project, builtin);
  const lib = new Library(builtin, cleanedProps, cleanedProps.hiddenBuiltins, cleanedProps.builtinProperties, cleanedProps.builtinProfiles);
  const cleanedSettings = pruneCatalogSettingRefs(
    cleanedProps,
    (opticId) => !lib.optics.get(opticId),
    (cableId) => !lib.cableMedia.get(cableId),
  );
  const prunedVariants = pruneVariantRefs(
    cleanedSettings,
    undefined,
    (vId) => !vId.endsWith(GENERIC_SUFFIX) && !lib.variants.get(vId),
  );
  let toposChanged = false;
  const topologies = prunedVariants.topologies.map((t) => {
    const next = normalizeTopology(t);
    if (next !== t) toposChanged = true;
    return next;
  });
  return toposChanged ? { ...prunedVariants, topologies } : prunedVariants;
}

/** Reconciles rack-design port/cross-rack endpoints and prunes invalidated or incompatible `crossCables` across DC layouts. */
function syncLayoutCrossCables(project: Project, deletedCableMediaId?: string, builtin: CatalogSet = BUILTIN_CATALOG): Project {
  if (!project.rackDesigns.length && !project.layouts.length) return project;
  const lib = new Library(builtin, project, project.hiddenBuiltins, project.builtinProperties, project.builtinProfiles);
  let designsChanged = false;
  const rackDesigns = project.rackDesigns.map((d) => {
    let base = d;
    if (base.fallbackTileWidth !== undefined && lib.racks.get(base.templateId)) {
      const { fallbackTileWidth: _fw, ...rest } = base;
      void _fw;
      base = rest;
    }
    const next = reconcileDesignPorts(lib, base);
    if (next !== d) designsChanged = true;
    return next;
  });
  const designById = new Map(rackDesigns.map((d) => [d.id, d]));
  const designs: DesignLookup = (id) => designById.get(id);
  let layoutsChanged = false;
  const layouts = project.layouts.map((l) => {
    let next = pruneCrossCables(designs, l, lib);
    let colosChanged = false;
    const colos = next.colos.map((c) => {
      if (c.facilities.length === 0) return c;
      let facChanged = false;
      const facilities = c.facilities.map((f) => {
        const nf = normalizeFacilityForKind(lib, f);
        if (nf !== f) facChanged = true;
        return nf;
      });
      if (!facChanged) return c;
      colosChanged = true;
      return { ...c, facilities };
    });
    if (colosChanged) next = { ...next, colos };
    if (deletedCableMediaId && next.crossCables?.some((c) => c.mediaId === deletedCableMediaId)) {
      next = { ...next, crossCables: next.crossCables.filter((c) => c.mediaId !== deletedCableMediaId) };
    }
    if (next !== l) layoutsChanged = true;
    return next;
  });
  if (!designsChanged && !layoutsChanged) return project;
  return {
    ...project,
    ...(designsChanged ? { rackDesigns } : {}),
    ...(layoutsChanged ? { layouts } : {}),
  };
}

function nextLayoutEpoch(epochs: Record<string, number>, id: string): Record<string, number> {
  const prev = Object.hasOwn(epochs, id) ? epochs[id] : 0;
  return { ...epochs, [id]: prev + 1 };
}

function syncSessionTraces(project: Project, builtin: CatalogSet = BUILTIN_CATALOG): void {
  if (!useTraces.getState().traces.length) return;
  const lib = new Library(builtin, project, project.hiddenBuiltins, project.builtinProperties, project.builtinProfiles);
  const designById = new Map(project.rackDesigns.map((d) => [d.id, d]));
  const designs: DesignLookup = (id) => designById.get(id);
  useTraces.getState().reconcile(lib, designs, project.layouts);
}

/** Removes an item from `project[key]` and cascades cleanup of child vendor Items and dependent design/layout references. */
export function cascadeCatalogRemoval(
  project: Project,
  key: ListKey,
  id: string,
  builtin: CatalogSet = BUILTIN_CATALOG,
): Project {
  const deletedRack = key === 'racks' ? project.racks.find((r) => r.id === id) : undefined;
  let nextProject: Project = {
    ...project,
    [key]: (project[key] as { id: string }[]).filter((i) => i.id !== id),
  };
  if (key === 'rackDesigns') {
    let layoutsChanged = false;
    const layouts = nextProject.layouts.map((l) => {
      const removedIds = l.assignments.filter((a) => a.designId === id).map((a) => a.id);
      if (!removedIds.length) return l;
      layoutsChanged = true;
      return removeAssignments(l, removedIds);
    });
    if (layoutsChanged) nextProject = { ...nextProject, layouts };
    return syncLayoutCrossCables(nextProject, undefined, builtin);
  }
  if (key === 'variants') {
    const removed = new Set([id]);
    return pruneVariantRefs(nextProject, undefined, (vId) => removed.has(vId));
  }

  const target = CATALOG_TARGET[key];
  if (!target) return nextProject;

  const catalogKey = key as CatalogKey;
  const restoredBuiltin = builtin[catalogKey].find((b) => b.id === id);
  if (restoredBuiltin) {
    if (key === 'cableMedia' && !isActiveCable((restoredBuiltin as CableMedia).type)) {
      let variantsChanged = false;
      const variants = nextProject.variants.map((v) => {
        if (v.target !== 'cable' || v.itemId !== id || v.specs?.typicalW === undefined) return v;
        variantsChanged = true;
        const { typicalW: _tw, ...restSpecs } = v.specs;
        void _tw;
        return { ...v, specs: Object.keys(restSpecs).length ? restSpecs : undefined };
      });
      if (variantsChanged) nextProject = { ...nextProject, variants };
    }
    return syncLayoutCrossCables(nextProject, undefined, builtin);
  }

  const removedVariantIds = new Set<string>([genericVariantId(id)]);
  for (const v of nextProject.variants) {
    if (v.target === target && v.itemId === id) removedVariantIds.add(v.id);
  }
  const variants = nextProject.variants.filter((v) => !(v.target === target && v.itemId === id));
  if (variants.length !== nextProject.variants.length) {
    nextProject = { ...nextProject, variants };
  }

  const rackDesigns = nextProject.rackDesigns.map((d) => {
    let next = d;
    if (key === 'devices') {
      const removedPlacements = new Set(d.placements.filter((p) => p.deviceId === id).map((p) => p.id));
      if (removedPlacements.size > 0) {
        const crossRack = d.crossRack?.filter((e) => !removedPlacements.has(basePlacementId(e.placementId)));
        next = {
          ...next,
          placements: d.placements.filter((p) => !removedPlacements.has(p.id)),
          crossRack,
          cables: d.cables.filter((c) => [...c.from, ...c.to].every((t) => !removedPlacements.has(basePlacementId(t.placementId)))),
        };
      }
    } else if (key === 'cableMedia') {
      const cables = d.cables.filter((c) => c.mediaId !== id);
      if (cables.length !== d.cables.length) {
        next = { ...next, cables };
      }
    } else if (key === 'racks' && d.templateId === id && deletedRack) {
      const fallbackTileWidth = footprintTiles(deletedRack).wide;
      if (d.fallbackTileWidth !== fallbackTileWidth) {
        next = { ...next, fallbackTileWidth };
      }
    }
    return next;
  });
  if (rackDesigns.some((d, i) => d !== nextProject.rackDesigns[i])) {
    nextProject = { ...nextProject, rackDesigns };
  }

  if (key === 'optics') {
    nextProject = pruneCatalogSettingRefs(nextProject, (opticId) => opticId === id, () => false);
  } else if (key === 'cableMedia') {
    nextProject = pruneCatalogSettingRefs(nextProject, () => false, (cableId) => cableId === id);
  }

  if (key === 'devices') {
    const layouts = nextProject.layouts.map((l) =>
      l.colos.some((c) => c.facilities.some((f) => f.deviceId === id))
        ? {
            ...l,
            colos: l.colos.map((c) =>
              c.facilities.some((f) => f.deviceId === id)
                ? { ...c, facilities: c.facilities.map((f) => (f.deviceId === id ? { ...f, deviceId: undefined } : f)) }
                : c,
            ),
          }
        : l,
    );
    if (layouts.some((l, i) => l !== nextProject.layouts[i])) {
      nextProject = { ...nextProject, layouts };
    }
  }

  nextProject = pruneVariantRefs(nextProject, id, (vId) => removedVariantIds.has(vId));

  if (key === 'cableMedia') return syncLayoutCrossCables(nextProject, id, builtin);
  if (CABLING_KEYS.has(key)) return syncLayoutCrossCables(nextProject, undefined, builtin);
  return nextProject;
}

const MAX_UNDO_HISTORY = 50;

function pushPast(past: readonly Project[], current: Project): Project[] {
  return past.length >= MAX_UNDO_HISTORY
    ? [...past.slice(past.length - MAX_UNDO_HISTORY + 1), current]
    : [...past, current];
}

function structuralEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!structuralEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.hasOwn(objB, key) || !structuralEqual(objA[key], objB[key])) return false;
  }
  return true;
}

const ITEM_KEY_PREFIX = 'item:';

function catalogIdsOf(project: Project, key: CatalogKey, builtin: CatalogSet = BUILTIN_CATALOG): Set<string> {
  const hidden = new Set(project.hiddenBuiltins);
  const out = new Set<string>();
  for (const b of builtin[key]) {
    if (!hidden.has(b.id)) out.add(b.id);
  }
  for (const p of project[key]) {
    out.add(p.id);
  }
  return out;
}

function hasLiveVariantForTargets(
  project: Project,
  targets: ReadonlySet<ItemTarget>,
  ownerIdsByTarget: Readonly<Record<ItemTarget, ReadonlySet<string>>>,
  variantId: string,
): boolean {
  const saved = project.variants.find((v) => targets.has(v.target) && v.id === variantId);
  if (saved) return ownerIdsByTarget[saved.target].has(saved.itemId);
  if (!variantId.endsWith(GENERIC_SUFFIX) || project.hiddenBuiltins.includes(variantId)) return false;
  const ownerId = variantId.slice(0, -GENERIC_SUFFIX.length);
  for (const t of targets) {
    if (ownerIdsByTarget[t].has(ownerId)) return true;
  }
  return false;
}

function reconcileSingleCatalogTabSelection(
  current: string | undefined,
  target: 'device' | 'rack',
  key: 'devices' | 'racks',
  nextProject: Project,
  prevProject: Project,
  ownerIdsByTarget: Readonly<Record<ItemTarget, ReadonlySet<string>>>,
  prevVariantIds: ReadonlySet<string>,
): string | undefined {
  const prevIds = catalogIdsOf(prevProject, key);
  const nextIds = ownerIdsByTarget[target];
  const addedId = [...nextIds].find((id) => !prevIds.has(id));
  if (addedId) return addedId;
  const addedVariant = nextProject.variants.find(
    (v) => v.target === target && !isGenericVariant(v) && !prevVariantIds.has(v.id) && nextIds.has(v.itemId),
  );
  if (addedVariant) return `${ITEM_KEY_PREFIX}${addedVariant.id}`;
  if (!current) return undefined;
  if (current.startsWith(ITEM_KEY_PREFIX)) {
    const vid = current.slice(ITEM_KEY_PREFIX.length);
    const targetSet = new Set<ItemTarget>([target]);
    if (hasLiveVariantForTargets(nextProject, targetSet, ownerIdsByTarget, vid)) return current;
    const prevVariant = prevProject.variants.find((v) => v.target === target && v.id === vid);
    return prevVariant && nextIds.has(prevVariant.itemId) ? prevVariant.itemId : undefined;
  }
  return nextIds.has(current) ? current : undefined;
}

function reconcileOpticsTabSelection(
  current: string | undefined,
  nextProject: Project,
  prevProject: Project,
  ownerIdsByTarget: Readonly<Record<ItemTarget, ReadonlySet<string>>>,
  prevVariantIds: ReadonlySet<string>,
): string | undefined {
  const prevOptics = catalogIdsOf(prevProject, 'optics');
  const prevCables = catalogIdsOf(prevProject, 'cableMedia');
  const nextOptics = ownerIdsByTarget.optic;
  const nextCables = ownerIdsByTarget.cable;
  const addedOptic = [...nextOptics].find((id) => !prevOptics.has(id));
  if (addedOptic) return `optic:${addedOptic}`;
  const addedCable = [...nextCables].find((id) => !prevCables.has(id));
  if (addedCable) return `cable:${addedCable}`;
  const addedVariant = nextProject.variants.find(
    (v) =>
      (v.target === 'optic' || v.target === 'cable') &&
      !isGenericVariant(v) &&
      !prevVariantIds.has(v.id) &&
      ownerIdsByTarget[v.target].has(v.itemId),
  );
  if (addedVariant) return `${ITEM_KEY_PREFIX}${addedVariant.id}`;
  if (!current) return undefined;
  if (current.startsWith('optic:')) {
    return nextOptics.has(current.slice('optic:'.length)) ? current : undefined;
  }
  if (current.startsWith('cable:')) {
    return nextCables.has(current.slice('cable:'.length)) ? current : undefined;
  }
  if (current.startsWith(ITEM_KEY_PREFIX)) {
    const vid = current.slice(ITEM_KEY_PREFIX.length);
    const targetSet = new Set<ItemTarget>(['optic', 'cable']);
    if (hasLiveVariantForTargets(nextProject, targetSet, ownerIdsByTarget, vid)) return current;
    const prevVariant = prevProject.variants.find(
      (v) => (v.target === 'optic' || v.target === 'cable') && v.id === vid,
    );
    return prevVariant && ownerIdsByTarget[prevVariant.target].has(prevVariant.itemId)
      ? `${prevVariant.target}:${prevVariant.itemId}`
      : undefined;
  }
  return undefined;
}

function reconcileSelectedAfterHistory(
  selected: UiSlice['selected'] | undefined,
  nextProject: Project,
  prevProject: Project,
  renamedLayoutIds?: ReadonlySet<string>,
): Partial<Pick<UiSlice, 'selected'>> {
  if (!selected) return {};
  const ownerIdsByTarget: Record<ItemTarget, Set<string>> = {
    device: catalogIdsOf(nextProject, 'devices'),
    rack: catalogIdsOf(nextProject, 'racks'),
    optic: catalogIdsOf(nextProject, 'optics'),
    cable: catalogIdsOf(nextProject, 'cableMedia'),
  };
  const prevVariantIds = new Set(prevProject.variants.map((v) => v.id));
  const devices = reconcileSingleCatalogTabSelection(
    selected.devices,
    'device',
    'devices',
    nextProject,
    prevProject,
    ownerIdsByTarget,
    prevVariantIds,
  );
  const racks = reconcileSingleCatalogTabSelection(
    selected.racks,
    'rack',
    'racks',
    nextProject,
    prevProject,
    ownerIdsByTarget,
    prevVariantIds,
  );
  const optics = reconcileOpticsTabSelection(
    selected.optics,
    nextProject,
    prevProject,
    ownerIdsByTarget,
    prevVariantIds,
  );
  const prevLayoutIds = new Set(prevProject.layouts.map((l) => l.id));
  const addedLayout = nextProject.layouts.find(
    (l) => !prevLayoutIds.has(l.id) && !renamedLayoutIds?.has(l.id),
  );
  const layout = addedLayout
    ? addedLayout.id
    : selected.layout && nextProject.layouts.some((l) => l.id === selected.layout)
      ? selected.layout
      : nextProject.layouts[0]?.id;
  const designer =
    selected.designer && nextProject.rackDesigns.some((d) => d.id === selected.designer)
      ? selected.designer
      : undefined;
  const topo =
    selected.topo && nextProject.topologies.some((t) => t.id === selected.topo)
      ? selected.topo
      : undefined;
  if (
    devices === selected.devices &&
    racks === selected.racks &&
    optics === selected.optics &&
    layout === selected.layout &&
    designer === selected.designer &&
    topo === selected.topo
  ) {
    return {};
  }
  return { selected: { ...selected, devices, racks, optics, layout, designer, topo } };
}

function normalizeProjectListItem<K extends ListKey>(key: K, item: ItemOf<K>, prevSource?: string): ItemOf<K> {
  if (key === 'cableMedia') return normalizeCableForType(item as CableMedia) as ItemOf<K>;
  if (key === 'devices') return pruneDeviceProfileSettings(normalizeDeviceForCategory(item as DeviceDefinition)) as ItemOf<K>;
  if (key === 'racks') return normalizeRack(item as RackTemplate) as ItemOf<K>;
  if (key === 'topologies') return normalizeTopology(item as Topology, prevSource) as ItemOf<K>;
  return item;
}

function reconcileLayoutEpochsAfterHistory(
  epochs: Record<string, number>,
  prevProject: Project,
  nextProject: Project,
): Record<string, number> {
  const prevIds = new Set(prevProject.layouts.map((l) => l.id));
  const nextIds = new Set(nextProject.layouts.map((l) => l.id));
  let out = epochs;
  for (const id of prevIds) {
    if (!nextIds.has(id)) out = nextLayoutEpoch(out, id);
  }
  for (const id of nextIds) {
    if (!prevIds.has(id)) out = nextLayoutEpoch(out, id);
  }
  return out;
}

interface FolderRenameOp {
  readonly key: ListKey;
  readonly section: FolderSection;
  readonly from: string;
  readonly to: string;
}

const folderRenamesByPrev = new WeakMap<Project, readonly FolderRenameOp[]>();
const layoutEpochsByPrev = new WeakMap<
  Project,
  { readonly before: Record<string, number>; readonly after: Record<string, number> }
>();

function renameLayoutEpoch(
  epochs: Record<string, number>,
  from: string,
  to: string,
): Record<string, number> {
  if (!from || !to || from === to) return epochs;
  const hadFrom = Object.hasOwn(epochs, from);
  const hadTo = Object.hasOwn(epochs, to);
  if (!hadFrom && !hadTo) return epochs;
  const fromEpoch = hadFrom ? epochs[from] : 0;
  const toEpoch = hadTo ? Math.max(fromEpoch, epochs[to] + 1) : fromEpoch;
  const { [from]: _dropped, ...rest } = epochs;
  void _dropped;
  return { ...rest, [to]: toEpoch };
}

function applySelectionRenames(
  selected: UiSlice['selected'] | undefined,
  ops: readonly FolderRenameOp[] | undefined,
  reverse = false,
): UiSlice['selected'] | undefined {
  if (!selected || !ops || ops.length === 0) return selected;
  let cur = selected;
  if (reverse) {
    for (let i = ops.length - 1; i >= 0; i -= 1) {
      const patched = reconcileSelectedForItemRename(cur, ops[i].key, ops[i].to, ops[i].from);
      if (patched.selected) cur = patched.selected;
    }
  } else {
    for (const op of ops) {
      const patched = reconcileSelectedForItemRename(cur, op.key, op.from, op.to);
      if (patched.selected) cur = patched.selected;
    }
  }
  return cur;
}

function applyTraceRenames(ops: readonly FolderRenameOp[] | undefined, reverse = false): void {
  if (!ops || ops.length === 0) return;
  if (reverse) {
    for (let i = ops.length - 1; i >= 0; i -= 1) {
      if (ops[i].key === 'layouts') {
        useTraces.getState().renameLayout(ops[i].to, ops[i].from);
      }
    }
  } else {
    for (const op of ops) {
      if (op.key === 'layouts') {
        useTraces.getState().renameLayout(op.from, op.to);
      }
    }
  }
}

function applyLayoutSessionRenames(
  projectEpoch: number,
  beforeEpochs: Readonly<Record<string, number>>,
  afterEpochs: Readonly<Record<string, number>>,
  ops: readonly FolderRenameOp[] | undefined,
  reverse = false,
): void {
  if (!ops || ops.length === 0) return;
  if (reverse) {
    for (let i = ops.length - 1; i >= 0; i -= 1) {
      if (ops[i].key === 'layouts') {
        useLayoutSession.getState().renameSessionKey(
          layoutSessionKeyOf(projectEpoch, beforeEpochs, ops[i].to),
          layoutSessionKeyOf(projectEpoch, afterEpochs, ops[i].from),
        );
      }
    }
  } else {
    for (const op of ops) {
      if (op.key === 'layouts') {
        useLayoutSession.getState().renameSessionKey(
          layoutSessionKeyOf(projectEpoch, beforeEpochs, op.from),
          layoutSessionKeyOf(projectEpoch, afterEpochs, op.to),
        );
      }
    }
  }
}

function applyFolderRenames(
  folder: ProjectFolder | undefined,
  ops: readonly FolderRenameOp[] | undefined,
  reverse = false,
): ProjectFolder | undefined {
  if (!folder || !ops || ops.length === 0) return folder;
  let cur = folder;
  if (reverse) {
    for (let i = ops.length - 1; i >= 0; i -= 1) {
      cur = renameItemInFolder(cur, ops[i].section, ops[i].to, ops[i].from);
    }
  } else {
    for (const op of ops) {
      cur = renameItemInFolder(cur, op.section, op.from, op.to);
    }
  }
  return cur;
}

function renameBomPickMap(
  picks: Record<string, string> | undefined,
  oldTypeId: string | undefined,
  newTypeId: string | undefined,
  oldVariantId: string | undefined,
  newVariantId: string | undefined,
): Record<string, string> | undefined {
  if (!picks) return picks;
  let changed = false;
  const next: Record<string, string> = {};
  for (const [k, v] of Object.entries(picks)) {
    let nk = k;
    if (oldTypeId && newTypeId) {
      if (k === oldTypeId) nk = newTypeId;
      else if (k.startsWith(`${oldTypeId}@`)) nk = `${newTypeId}${k.slice(oldTypeId.length)}`;
    }
    const nv = oldVariantId && newVariantId && v === oldVariantId ? newVariantId : v;
    if (nk !== k || nv !== v) changed = true;
    next[nk] = nv;
  }
  return changed ? next : picks;
}

function renameBomSiMap(
  siMap: Record<string, boolean> | undefined,
  oldTypeId: string | undefined,
  newTypeId: string | undefined,
  oldVariantId: string | undefined,
  newVariantId: string | undefined,
): Record<string, boolean> | undefined {
  if (!siMap) return siMap;
  let changed = false;
  const next: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(siMap)) {
    const hashIdx = k.lastIndexOf('#');
    const prefix = hashIdx >= 0 ? k.slice(0, hashIdx) : k;
    const suffix = hashIdx >= 0 ? k.slice(hashIdx + 1) : undefined;
    let np = prefix;
    if (oldTypeId && newTypeId) {
      if (prefix === oldTypeId) np = newTypeId;
      else if (prefix.startsWith(`${oldTypeId}@`)) np = `${newTypeId}${prefix.slice(oldTypeId.length)}`;
    }
    const ns = suffix !== undefined && oldVariantId && newVariantId && suffix === oldVariantId ? newVariantId : suffix;
    const nk = ns !== undefined ? `${np}#${ns}` : np;
    if (nk !== k) changed = true;
    next[nk] = v;
  }
  return changed ? next : siMap;
}

function renamePortSettingsMap(
  map: Record<string, PortSetting> | undefined,
  oldOpticId: string | undefined,
  newOpticId: string | undefined,
  oldCableId: string | undefined,
  newCableId: string | undefined,
): Record<string, PortSetting> | undefined {
  if (!map) return map;
  let changed = false;
  const next: Record<string, PortSetting> = {};
  for (const [k, s] of Object.entries(map)) {
    const nextOptic = oldOpticId && newOpticId && s.opticId === oldOpticId ? newOpticId : s.opticId;
    const nextCable = oldCableId && newCableId && s.cableId === oldCableId ? newCableId : s.cableId;
    if (nextOptic !== s.opticId || nextCable !== s.cableId) {
      changed = true;
      next[k] = {
        ...s,
        ...(nextOptic !== undefined ? { opticId: nextOptic } : {}),
        ...(nextCable !== undefined ? { cableId: nextCable } : {}),
      };
    } else {
      next[k] = s;
    }
  }
  return changed ? next : map;
}

function cascadeItemRename(
  project: Project,
  key: ListKey,
  from: string,
  to: string,
): { project: Project; extraRenames: FolderRenameOp[] } {
  const extraRenames: FolderRenameOp[] = [];
  let next = project;

  if (key === 'variants') {
    let designsChanged = false;
    const rackDesigns = next.rackDesigns.map((d) => {
      const bomItems = renameBomPickMap(d.bomItems, undefined, undefined, from, to);
      const bomSiAdjustable = renameBomSiMap(d.bomSiAdjustable, undefined, undefined, from, to);
      const cables = d.cables.map((c) => (c.itemId === from ? { ...c, itemId: to } : c));
      const cablesChanged = cables.some((c, i) => c !== d.cables[i]);
      if (bomItems === d.bomItems && bomSiAdjustable === d.bomSiAdjustable && !cablesChanged) return d;
      designsChanged = true;
      return { ...d, bomItems, bomSiAdjustable, ...(cablesChanged ? { cables } : {}) };
    });
    let layoutsChanged = false;
    const layouts = next.layouts.map((l) => {
      const bomItems = renameBomPickMap(l.bomItems, undefined, undefined, from, to);
      const bomSiAdjustable = renameBomSiMap(l.bomSiAdjustable, undefined, undefined, from, to);
      if (bomItems === l.bomItems && bomSiAdjustable === l.bomSiAdjustable) return l;
      layoutsChanged = true;
      return { ...l, bomItems, bomSiAdjustable };
    });
    let toposChanged = false;
    const topologies = next.topologies.map((t) => {
      const curBom = topologyBom(t.source);
      if (!curBom?.items) return t;
      const items = renameBomPickMap(curBom.items, undefined, undefined, from, to);
      if (items === curBom.items) return t;
      const nextSource = setTopologyBom(t.source, items ? { ...curBom, items } : undefined);
      if (nextSource === t.source) return t;
      toposChanged = true;
      return { ...t, source: nextSource };
    });
    if (designsChanged || layoutsChanged || toposChanged) {
      next = {
        ...next,
        ...(designsChanged ? { rackDesigns } : {}),
        ...(layoutsChanged ? { layouts } : {}),
        ...(toposChanged ? { topologies } : {}),
      };
    }
    return { project: next, extraRenames };
  }

  if (key === 'rackDesigns') {
    return { project: cascadeRackDesignRename(next, from, to), extraRenames };
  }

  const target = CATALOG_TARGET[key];
  if (!target) return { project: next, extraRenames };

  const oldGid = genericVariantId(from);
  const newGid = genericVariantId(to);
  let variantsChanged = false;
  let renamedGenericVariant = false;
  const variants = next.variants.map((v) => {
    if (v.target !== target || v.itemId !== from) return v;
    variantsChanged = true;
    if (v.id === oldGid && !next.variants.some((x) => x.id === newGid)) {
      renamedGenericVariant = true;
      return { ...v, id: newGid, itemId: to };
    }
    return { ...v, itemId: to };
  });
  if (renamedGenericVariant) {
    extraRenames.push({ key: 'variants', section: 'items', from: oldGid, to: newGid });
  }

  const oldOptic = key === 'optics' ? from : undefined;
  const newOptic = key === 'optics' ? to : undefined;
  const oldCable = key === 'cableMedia' ? from : undefined;
  const newCable = key === 'cableMedia' ? to : undefined;

  let devicesChanged = false;
  const devices =
    oldOptic || oldCable
      ? next.devices.map((d) => {
          if (!d.breakoutProfiles.length) return d;
          let bpChanged = false;
          const breakoutProfiles = d.breakoutProfiles.map((bp) => {
            const groupDefaults =
              renamePortSettingsMap(bp.groupDefaults, oldOptic, newOptic, oldCable, newCable) ?? bp.groupDefaults;
            const overrides =
              renamePortSettingsMap(bp.overrides, oldOptic, newOptic, oldCable, newCable) ?? bp.overrides;
            if (groupDefaults === bp.groupDefaults && overrides === bp.overrides) return bp;
            bpChanged = true;
            return { ...bp, groupDefaults, overrides };
          });
          if (!bpChanged) return d;
          devicesChanged = true;
          return { ...d, breakoutProfiles };
        })
      : next.devices;

  let designsChanged = false;
  const rackDesigns = next.rackDesigns.map((d) => {
    let cur = d;
    if (key === 'racks' && cur.templateId === from) {
      cur = { ...cur, templateId: to };
    }
    if (key === 'devices' || oldOptic || oldCable) {
      let pChanged = false;
      const placements = cur.placements.map((p) => {
        const deviceId = key === 'devices' && p.deviceId === from ? to : p.deviceId;
        const portSettings =
          renamePortSettingsMap(p.portSettings, oldOptic, newOptic, oldCable, newCable) ?? p.portSettings;
        const groupSettings = renamePortSettingsMap(p.groupSettings, oldOptic, newOptic, oldCable, newCable);
        if (deviceId === p.deviceId && portSettings === p.portSettings && groupSettings === p.groupSettings) return p;
        pChanged = true;
        return {
          ...p,
          deviceId,
          portSettings,
          ...(groupSettings !== undefined ? { groupSettings } : {}),
        };
      });
      if (pChanged) cur = { ...cur, placements };
    }
    if (key === 'cableMedia' && cur.cables.some((c) => c.mediaId === from)) {
      cur = {
        ...cur,
        cables: cur.cables.map((c) => (c.mediaId === from ? { ...c, mediaId: to } : c)),
      };
    }
    const bomItems = renameBomPickMap(
      cur.bomItems,
      from,
      to,
      renamedGenericVariant ? oldGid : undefined,
      renamedGenericVariant ? newGid : undefined,
    );
    const bomSiAdjustable = renameBomSiMap(
      cur.bomSiAdjustable,
      from,
      to,
      renamedGenericVariant ? oldGid : undefined,
      renamedGenericVariant ? newGid : undefined,
    );
    if (bomItems !== cur.bomItems || bomSiAdjustable !== cur.bomSiAdjustable) {
      cur = { ...cur, bomItems, bomSiAdjustable };
    }
    if (cur !== d) designsChanged = true;
    return cur;
  });

  let layoutsChanged = false;
  const layouts = next.layouts.map((l) => {
    let cur = l;
    if (key === 'devices' && cur.colos.some((c) => c.facilities.some((f) => f.deviceId === from))) {
      cur = {
        ...cur,
        colos: cur.colos.map((c) =>
          c.facilities.some((f) => f.deviceId === from)
            ? { ...c, facilities: c.facilities.map((f) => (f.deviceId === from ? { ...f, deviceId: to } : f)) }
            : c,
        ),
      };
    }
    if (key === 'cableMedia' && cur.crossCables?.some((c) => c.mediaId === from)) {
      cur = {
        ...cur,
        crossCables: cur.crossCables.map((c) => (c.mediaId === from ? { ...c, mediaId: to } : c)),
      };
    }
    const bomItems = renameBomPickMap(
      cur.bomItems,
      from,
      to,
      renamedGenericVariant ? oldGid : undefined,
      renamedGenericVariant ? newGid : undefined,
    );
    const bomSiAdjustable = renameBomSiMap(
      cur.bomSiAdjustable,
      from,
      to,
      renamedGenericVariant ? oldGid : undefined,
      renamedGenericVariant ? newGid : undefined,
    );
    if (bomItems !== cur.bomItems || bomSiAdjustable !== cur.bomSiAdjustable) {
      cur = { ...cur, bomItems, bomSiAdjustable };
    }
    if (cur !== l) layoutsChanged = true;
    return cur;
  });

  let toposChanged = false;
  const topologies = next.topologies.map((t) => {
    const curBom = topologyBom(t.source);
    if (!curBom?.items) return t;
    const items = renameBomPickMap(
      curBom.items,
      from,
      to,
      renamedGenericVariant ? oldGid : undefined,
      renamedGenericVariant ? newGid : undefined,
    );
    if (items === curBom.items) return t;
    const nextSource = setTopologyBom(t.source, items ? { ...curBom, items } : undefined);
    if (nextSource === t.source) return t;
    toposChanged = true;
    return { ...t, source: nextSource };
  });

  if (variantsChanged || devicesChanged || designsChanged || layoutsChanged || toposChanged) {
    next = {
      ...next,
      ...(variantsChanged ? { variants } : {}),
      ...(devicesChanged ? { devices } : {}),
      ...(designsChanged ? { rackDesigns } : {}),
      ...(layoutsChanged ? { layouts } : {}),
      ...(toposChanged ? { topologies } : {}),
    };
  }
  return { project: next, extraRenames };
}

function reconcileSelectedForItemRename(
  selected: UiSlice['selected'] | undefined,
  key: ListKey,
  from: string,
  to: string,
): Partial<Pick<UiSlice, 'selected'>> {
  if (!selected) return {};
  const oldGidKey = `${ITEM_KEY_PREFIX}${genericVariantId(from)}`;
  const newGidKey = `${ITEM_KEY_PREFIX}${genericVariantId(to)}`;
  let next = selected;
  if (key === 'devices') {
    if (selected.devices === from) next = { ...next, devices: to };
    else if (selected.devices === oldGidKey) next = { ...next, devices: newGidKey };
  } else if (key === 'racks') {
    if (selected.racks === from) next = { ...next, racks: to };
    else if (selected.racks === oldGidKey) next = { ...next, racks: newGidKey };
  } else if (key === 'optics') {
    if (selected.optics === `optic:${from}`) next = { ...next, optics: `optic:${to}` };
    else if (selected.optics === oldGidKey) next = { ...next, optics: newGidKey };
  } else if (key === 'cableMedia') {
    if (selected.optics === `cable:${from}`) next = { ...next, optics: `cable:${to}` };
    else if (selected.optics === oldGidKey) next = { ...next, optics: newGidKey };
  } else if (key === 'variants') {
    const oldItemKey = `${ITEM_KEY_PREFIX}${from}`;
    const newItemKey = `${ITEM_KEY_PREFIX}${to}`;
    if (selected.devices === oldItemKey) next = { ...next, devices: newItemKey };
    if (selected.racks === oldItemKey) next = { ...next, racks: newItemKey };
    if (selected.optics === oldItemKey) next = { ...next, optics: newItemKey };
  } else if (key === 'rackDesigns' && selected.designer === from) {
    next = { ...next, designer: to };
  } else if (key === 'layouts' && selected.layout === from) {
    next = { ...next, layout: to };
  } else if (key === 'topologies' && selected.topo === from) {
    next = { ...next, topo: to };
  }
  return next === selected ? {} : { selected: next };
}

export interface ProjectSlice {
  project: Project;
  /** Undo snapshots prior to `project` (reset on `setProject`). */
  past: Project[];
  /** Redo snapshots following `undo` (cleared on new mutations or `setProject`). */
  future: Project[];
  /** Monotonic counter incremented whenever `setProject` replaces the active project (`New`, `Open`, `Reload`). */
  projectEpoch: number;
  /** Per-layout generation counter incremented when a layout is created or deleted so recreated IDs never inherit stale UI state. */
  layoutEpochs: Record<string, number>;
  setProject(project: Project): void;
  importProject(incoming: Project): void;
  renameProject(name: string): void;
  upsert<K extends ListKey>(key: K, item: ItemOf<K>): void;
  /** Atomically commits a duplicated catalog item together with its cloned `ItemVariant`s as one undoable step. */
  commitCatalogDuplicate<K extends CatalogKey>(
    key: K,
    item: ItemOf<K>,
    variants: readonly ItemVariant[],
    selection?: { tab: ModuleTab; id: string },
  ): void;
  update<K extends ListKey>(key: K, id: string, fn: (item: ItemOf<K>) => ItemOf<K>): void;
  /**
   * Renames an item's `id` in `project[key]`, cascading all references and updating `folder` (`renameItemInFolder`),
   * selection, session traces, and `layoutEpochs` in one undo step. Returns an error message if rejected.
   */
  renameItem(key: ListKey, oldId: string, newId: string): string | undefined;
  remove(key: ListKey, id: string): void;
  /** Atomically commits a synthesized or replaced `DcLayout` together with its topology YAML write-back as one undoable step. */
  commitGeneratedLayout(layout: DcLayout, topoId: string, nextSource: string): void;
  /** Starts (or continues for the same `key`) an undo coalescing session so consecutive typed edits record one undo step. */
  beginUndoGroup(key?: unknown): void;
  /** Ends the active undo coalescing session, dropping any net-zero edit whose final project matches its baseline. */
  endUndoGroup(): void;
  undo(): void;
  redo(): void;
  upsertPropertyDef(def: PropertyDef): void;
  removePropertyDef(id: string): void;
  /** Sets a custom property value on a built-in rack/optic/cable (stored in the project). */
  setBuiltinProperty(itemId: string, propertyId: string, value: PropertyValue | undefined): void;
}

export const createProjectSlice: StateCreator<
  ProjectSlice & Partial<Pick<UiSlice, 'selected'>> & Partial<Pick<FileSlice, 'folder'>>,
  [],
  [],
  ProjectSlice
> = (set, get) => {
  let undoGroup: { readonly key: unknown; baseline: Project | null } | null = null;

  const dropNetZeroPast = (s: { project: Project; past: Project[] }): Project[] => {
    const group = undoGroup;
    undoGroup = null;
    if (
      group &&
      group.baseline !== null &&
      s.past.length > 0 &&
      s.past[s.past.length - 1] === group.baseline &&
      structuralEqual(group.baseline, s.project)
    ) {
      return s.past.slice(0, -1);
    }
    return s.past;
  };

  const endActiveUndoGroup = (): void => {
    const group = undoGroup;
    undoGroup = null;
    if (!group || group.baseline === null) return;
    const baseline = group.baseline;
    set((s) => {
      if (
        s.past.length > 0 &&
        s.past[s.past.length - 1] === baseline &&
        structuralEqual(baseline, s.project)
      ) {
        return { project: baseline, past: s.past.slice(0, -1) };
      }
      return s;
    });
  };

  const recordHistory = (s: { project: Project; past: Project[] }): { past: Project[]; future: Project[] } => {
    if (undoGroup !== null) {
      if (undoGroup.baseline !== null) {
        return { past: s.past, future: [] };
      }
      undoGroup.baseline = s.project;
    }
    return { past: pushPast(s.past, s.project), future: [] };
  };

  const recordSeparateHistory = (s: { project: Project; past: Project[] }): { past: Project[]; future: Project[] } => ({
    past: pushPast(dropNetZeroPast(s), s.project),
    future: [],
  });

  return {
  project: newProjectFolder().project,
  past: [],
  future: [],
  projectEpoch: 0,
  layoutEpochs: {},
  setProject: (project) => {
    undoGroup = null;
    const nextProject = syncLayoutCrossCables(pruneMissingVariantRefs(project));
    useTraces.getState().clear();
    useTopoExport.getState().cancel();
    useLayoutSession.getState().clearProject();
    set((s) => ({
      project: nextProject,
      past: [],
      future: [],
      projectEpoch: s.projectEpoch + 1,
      layoutEpochs: {},
      ...(s.selected
        ? {
            selected: {
              ...s.selected,
              devices: undefined,
              racks: undefined,
              optics: undefined,
              designer: nextProject.rackDesigns.some((d) => d.id === s.selected?.designer) ? s.selected.designer : undefined,
              layout: nextProject.layouts.some((l) => l.id === s.selected?.layout) ? s.selected.layout : undefined,
              topo: nextProject.topologies.some((t) => t.id === s.selected?.topo) ? s.selected.topo : undefined,
            },
          }
        : {}),
    }));
  },
  importProject: (incoming) => {
    set((s) => ({
      project: syncLayoutCrossCables(pruneMissingVariantRefs(mergeProjects(s.project, incoming))),
      ...recordSeparateHistory(s),
    }));
    syncSessionTraces(get().project);
  },
  renameProject: (name) =>
    set((s) =>
      s.project.name === name
        ? s
        : { project: { ...s.project, name }, ...recordHistory(s) },
    ),
  upsert: (key, item) => {
    set((s) => {
      const normalized = normalizeProjectListItem(key, item);
      const list = s.project[key] as { id: string }[];
      const exists = list.some((i) => i.id === normalized.id);
      const nextList = exists ? list.map((i) => (i.id === normalized.id ? normalized : i)) : [...list, normalized];
      const target = CATALOG_TARGET[key];
      const clearOrphans =
        !exists &&
        target !== undefined &&
        !BUILTIN_CATALOG[key as CatalogKey].some((b) => b.id === normalized.id) &&
        s.project.variants.some((v) => v.target === target && v.itemId === normalized.id);
      const stripPassiveCablePower =
        key === 'cableMedia' &&
        !isActiveCable((normalized as CableMedia).type) &&
        s.project.variants.some((v) => v.target === 'cable' && v.itemId === normalized.id && v.specs?.typicalW !== undefined);
      let variants = s.project.variants;
      if (clearOrphans) {
        variants = variants.filter((v) => !(v.target === target && v.itemId === normalized.id));
      } else if (target !== undefined) {
        const gid = genericVariantId(normalized.id);
        const itemName = (normalized as { name?: string }).name ?? normalized.id;
        let variantsChanged = false;
        const synced = variants.map((v) => {
          let next = v;
          if (v.id === gid && v.itemId === normalized.id && (!v.vendor || v.vendor === 'Generic')) {
            const nextName = `Generic ${itemName}`;
            if (v.vendor !== 'Generic' || v.model !== itemName || v.name !== nextName) {
              next = { ...next, vendor: 'Generic', model: itemName, name: nextName };
            }
          }
          if (stripPassiveCablePower && next.target === 'cable' && next.itemId === normalized.id && next.specs?.typicalW !== undefined) {
            const { typicalW: _tw, ...restSpecs } = next.specs;
            void _tw;
            next = { ...next, specs: Object.keys(restSpecs).length ? restSpecs : undefined };
          }
          if (next !== v) variantsChanged = true;
          return next;
        });
        if (variantsChanged) variants = synced;
      }
      const nextProject: Project = {
        ...s.project,
        [key]: nextList,
        ...(variants !== s.project.variants ? { variants } : {}),
      };
      return {
        project: CABLING_KEYS.has(key) ? syncLayoutCrossCables(nextProject) : nextProject,
        ...recordHistory(s),
        ...(key === 'layouts' && !exists ? { layoutEpochs: nextLayoutEpoch(s.layoutEpochs, normalized.id) } : {}),
      };
    });
    syncSessionTraces(get().project);
  },
  commitCatalogDuplicate: (key, item, clonedVariants, selection) => {
    set((s) => {
      const normalized = normalizeProjectListItem(key, item);
      const list = s.project[key] as { id: string }[];
      const exists = list.some((i) => i.id === normalized.id);
      const nextList = exists ? list.map((i) => (i.id === normalized.id ? normalized : i)) : [...list, normalized];
      const target = CATALOG_TARGET[key]!;
      const clearOrphans =
        !exists &&
        !BUILTIN_CATALOG[key].some((b) => b.id === normalized.id) &&
        s.project.variants.some((v) => v.target === target && v.itemId === normalized.id);
      const baseVariants = clearOrphans
        ? s.project.variants.filter((v) => !(v.target === target && v.itemId === normalized.id))
        : s.project.variants;

      const gid = genericVariantId(normalized.id);
      const itemName = (normalized as { name?: string }).name ?? normalized.id;
      const isPassiveCable = key === 'cableMedia' && !isActiveCable((normalized as CableMedia).type);

      const normalizeIncomingVariant = (v: ItemVariant): ItemVariant => {
        let next = v;
        if (v.id === gid && v.itemId === normalized.id && (!v.vendor || v.vendor === 'Generic')) {
          const nextName = `Generic ${itemName}`;
          if (v.vendor !== 'Generic' || v.model !== itemName || v.name !== nextName) {
            next = { ...next, vendor: 'Generic', model: itemName, name: nextName };
          }
        }
        if (isPassiveCable && next.target === 'cable' && next.itemId === normalized.id && next.specs?.typicalW !== undefined) {
          const { typicalW: _tw, ...restSpecs } = next.specs;
          void _tw;
          next = { ...next, specs: Object.keys(restSpecs).length ? restSpecs : undefined };
        }
        return next;
      };

      let nextVariants = baseVariants;
      if (clonedVariants.length > 0) {
        const incomingById = new Map<string, ItemVariant>();
        for (const v of clonedVariants) {
          incomingById.set(v.id, normalizeIncomingVariant(v));
        }
        const merged: ItemVariant[] = [];
        const replaced = new Set<string>();
        for (const existing of baseVariants) {
          const replacement = incomingById.get(existing.id);
          if (replacement) {
            merged.push(replacement);
            replaced.add(existing.id);
          } else {
            merged.push(existing);
          }
        }
        for (const [id, v] of incomingById) {
          if (!replaced.has(id)) merged.push(v);
        }
        nextVariants = merged;
      }

      const nextProject: Project = {
        ...s.project,
        [key]: nextList,
        ...(nextVariants !== s.project.variants ? { variants: nextVariants } : {}),
      };
      return {
        project: syncLayoutCrossCables(nextProject),
        ...recordSeparateHistory(s),
        ...(selection && s.selected ? { selected: { ...s.selected, [selection.tab]: selection.id } } : {}),
      };
    });
    syncSessionTraces(get().project);
  },
  update: (key, id, fn) => {
    set((s) => {
      const list = s.project[key] as { id: string }[];
      let strippedPassiveCable = false;
      let listChanged = false;
      let renamedTo: string | undefined;
      const nextList = list.map((i) => {
        if (i.id !== id) return i;
        const updated = (fn as (x: unknown) => { id: string })(i);
        let candidate = updated;
        if (
          candidate.id !== id &&
          (typeof candidate.id !== 'string' ||
            candidate.id.length === 0 ||
            list.some((other) => other !== i && other.id === candidate.id))
        ) {
          candidate = { ...candidate, id };
        }
        let finalItem: { id: string } = candidate;
        if (key === 'cableMedia') {
          const norm = normalizeCableForType(candidate as CableMedia);
          if (!isActiveCable(norm.type)) strippedPassiveCable = true;
          finalItem = norm;
        } else if (key === 'devices') {
          finalItem = pruneDeviceProfileSettings(normalizeDeviceForCategory(candidate as DeviceDefinition));
        } else if (key === 'racks') {
          finalItem = normalizeRack(candidate as RackTemplate);
        } else if (key === 'topologies') {
          finalItem = normalizeTopology(candidate as Topology, (i as Topology).source);
        }
        if (finalItem.id !== id) renamedTo = finalItem.id;
        if (finalItem !== i) listChanged = true;
        return finalItem;
      });
      if (!listChanged) return s;
      const effectiveId = renamedTo ?? id;
      let variants = s.project.variants;
      if (
        strippedPassiveCable &&
        variants.some((v) => v.target === 'cable' && (v.itemId === id || v.itemId === effectiveId) && v.specs?.typicalW !== undefined)
      ) {
        variants = variants.map((v) => {
          if (v.target !== 'cable' || (v.itemId !== id && v.itemId !== effectiveId) || v.specs?.typicalW === undefined) return v;
          const { typicalW: _tw, ...restSpecs } = v.specs;
          void _tw;
          return { ...v, specs: Object.keys(restSpecs).length ? restSpecs : undefined };
        });
      }
      let nextProject: Project = {
        ...s.project,
        [key]: nextList,
        ...(variants !== s.project.variants ? { variants } : {}),
      };
      let nextFolder = s.folder;
      if (renamedTo !== undefined) {
        const cascaded = cascadeItemRename(nextProject, key, id, renamedTo);
        nextProject = cascaded.project;
        const ops: FolderRenameOp[] = [
          { key, section: LIST_KEY_TO_SECTION[key], from: id, to: renamedTo },
          ...cascaded.extraRenames,
        ];
        folderRenamesByPrev.set(s.project, ops);
        nextFolder = applyFolderRenames(s.folder, ops, false);
        if (key === 'layouts') {
          const nextEpochs = renameLayoutEpoch(s.layoutEpochs, id, renamedTo);
          layoutEpochsByPrev.set(s.project, { before: s.layoutEpochs, after: nextEpochs });
          useTraces.getState().renameLayout(id, renamedTo);
          useLayoutSession.getState().renameSessionKey(
            layoutSessionKeyOf(s.projectEpoch, s.layoutEpochs, id),
            layoutSessionKeyOf(s.projectEpoch, nextEpochs, renamedTo),
          );
        }
      }
      const nextEpochs =
        renamedTo !== undefined && key === 'layouts'
          ? layoutEpochsByPrev.get(s.project)?.after ?? s.layoutEpochs
          : s.layoutEpochs;
      return {
        project: CABLING_KEYS.has(key) ? syncLayoutCrossCables(nextProject) : nextProject,
        ...(renamedTo !== undefined ? recordSeparateHistory(s) : recordHistory(s)),
        ...(nextFolder !== s.folder ? { folder: nextFolder } : {}),
        ...(renamedTo !== undefined ? reconcileSelectedForItemRename(s.selected, key, id, renamedTo) : {}),
        ...(nextEpochs !== s.layoutEpochs ? { layoutEpochs: nextEpochs } : {}),
      };
    });
    syncSessionTraces(get().project);
  },
  renameItem: (key, oldId, newId) => {
    if (isProjectItemKey(key)) {
      let error: string | undefined;
      let changed = false;
      set((s) => {
        const res = renameProjectItem(s.project, key, oldId, newId);
        if (res.error) {
          error = res.error;
          return s;
        }
        if (res.project === s.project) return s;
        changed = true;
        const ops: FolderRenameOp[] = [{ key, section: LIST_KEY_TO_SECTION[key], from: oldId, to: newId }];
        folderRenamesByPrev.set(s.project, ops);
        const nextFolder = applyFolderRenames(s.folder, ops, false);
        let nextEpochs = s.layoutEpochs;
        if (key === 'layouts') {
          nextEpochs = renameLayoutEpoch(s.layoutEpochs, oldId, newId);
          layoutEpochsByPrev.set(s.project, { before: s.layoutEpochs, after: nextEpochs });
          useTraces.getState().renameLayout(oldId, newId);
          useLayoutSession.getState().renameSessionKey(
            layoutSessionKeyOf(s.projectEpoch, s.layoutEpochs, oldId),
            layoutSessionKeyOf(s.projectEpoch, nextEpochs, newId),
          );
        }
        return {
          project: CABLING_KEYS.has(key) ? syncLayoutCrossCables(res.project) : res.project,
          ...recordSeparateHistory(s),
          ...(nextFolder !== s.folder ? { folder: nextFolder } : {}),
          ...reconcileSelectedForItemRename(s.selected, key, oldId, newId),
          ...(nextEpochs !== s.layoutEpochs ? { layoutEpochs: nextEpochs } : {}),
        };
      });
      if (changed) {
        syncSessionTraces(get().project);
      }
      return error;
    }
    if (!newId || oldId === newId) return undefined;
    get().update(key, oldId, (item) => ({ ...item, id: newId }));
    return undefined;
  },
  remove: (key, id) => {
    if (key === 'layouts') useTraces.getState().removeLayout(id);
    set((s) => {
      const nextProject = cascadeCatalogRemoval(s.project, key, id);
      const historyPatch = nextProject !== s.project ? recordSeparateHistory(s) : {};
      if (key === 'layouts') {
        return {
          project: nextProject,
          ...historyPatch,
          layoutEpochs: nextLayoutEpoch(s.layoutEpochs, id),
          ...(s.selected && s.selected.layout === id ? { selected: { ...s.selected, layout: undefined } } : {}),
        };
      }
      if (key === 'rackDesigns' && s.selected?.designer === id) {
        return { project: nextProject, ...historyPatch, selected: { ...s.selected, designer: undefined } };
      }
      if (key === 'topologies' && s.selected?.topo === id) {
        return { project: nextProject, ...historyPatch, selected: { ...s.selected, topo: undefined } };
      }
      return { project: nextProject, ...historyPatch };
    });
    syncSessionTraces(get().project);
  },
  commitGeneratedLayout: (layout, topoId, nextSource) => {
    useLayoutSession.getState().resetView();
    set((s) => {
      const exists = s.project.layouts.some((l) => l.id === layout.id);
      const layouts = exists
        ? s.project.layouts.map((l) => (l.id === layout.id ? layout : l))
        : [...s.project.layouts, layout];
      let toposChanged = false;
      const topologies = s.project.topologies.map((t) => {
        if (t.id !== topoId || t.source === nextSource) return t;
        const nextTopo = normalizeTopology({ ...t, source: nextSource }, t.source);
        if (nextTopo !== t) toposChanged = true;
        return nextTopo;
      });
      const nextProject: Project = {
        ...s.project,
        layouts,
        ...(toposChanged ? { topologies } : {}),
      };
      return {
        project: nextProject,
        ...recordSeparateHistory(s),
        layoutEpochs: nextLayoutEpoch(s.layoutEpochs, layout.id),
        ...(s.selected ? { selected: { ...s.selected, layout: layout.id } } : {}),
      };
    });
    syncSessionTraces(get().project);
  },
  beginUndoGroup: (key) => {
    if (undoGroup !== null && key !== undefined && undoGroup.key === key) return;
    endActiveUndoGroup();
    undoGroup = { key: key ?? Symbol('undo-group'), baseline: null };
  },
  endUndoGroup: () => {
    endActiveUndoGroup();
  },
  undo: () => {
    endActiveUndoGroup();
    set((s) => {
      if (s.past.length === 0) return s;
      const prev = s.past[s.past.length - 1]!;
      const ops = folderRenamesByPrev.get(prev);
      applyTraceRenames(ops, true);
      const savedEpochs = layoutEpochsByPrev.get(prev);
      const layoutEpochs = savedEpochs
        ? savedEpochs.before
        : reconcileLayoutEpochsAfterHistory(s.layoutEpochs, s.project, prev);
      applyLayoutSessionRenames(s.projectEpoch, s.layoutEpochs, layoutEpochs, ops, true);
      const nextFolder = applyFolderRenames(s.folder, ops, true);
      const mappedSelected = applySelectionRenames(s.selected, ops, true);
      const renamedLayoutIds = ops
        ? new Set(ops.filter((op) => op.key === 'layouts').map((op) => op.from))
        : undefined;
      const reconciled = reconcileSelectedAfterHistory(mappedSelected, prev, s.project, renamedLayoutIds);
      const finalSelected = reconciled.selected ?? mappedSelected;
      return {
        project: prev,
        past: s.past.slice(0, -1),
        future: [s.project, ...s.future],
        ...(nextFolder !== s.folder ? { folder: nextFolder } : {}),
        ...(layoutEpochs !== s.layoutEpochs ? { layoutEpochs } : {}),
        ...(finalSelected !== s.selected ? { selected: finalSelected } : {}),
      };
    });
    syncSessionTraces(get().project);
  },
  redo: () => {
    endActiveUndoGroup();
    set((s) => {
      if (s.future.length === 0) return s;
      const [next, ...restFuture] = s.future;
      const ops = folderRenamesByPrev.get(s.project);
      applyTraceRenames(ops, false);
      const savedEpochs = layoutEpochsByPrev.get(s.project);
      const layoutEpochs = savedEpochs
        ? savedEpochs.after
        : reconcileLayoutEpochsAfterHistory(s.layoutEpochs, s.project, next!);
      applyLayoutSessionRenames(s.projectEpoch, s.layoutEpochs, layoutEpochs, ops, false);
      const nextFolder = applyFolderRenames(s.folder, ops, false);
      const mappedSelected = applySelectionRenames(s.selected, ops, false);
      const renamedLayoutIds = ops
        ? new Set(ops.filter((op) => op.key === 'layouts').map((op) => op.to))
        : undefined;
      const reconciled = reconcileSelectedAfterHistory(mappedSelected, next!, s.project, renamedLayoutIds);
      const finalSelected = reconciled.selected ?? mappedSelected;
      return {
        project: next!,
        past: pushPast(s.past, s.project),
        future: restFuture,
        ...(nextFolder !== s.folder ? { folder: nextFolder } : {}),
        ...(layoutEpochs !== s.layoutEpochs ? { layoutEpochs } : {}),
        ...(finalSelected !== s.selected ? { selected: finalSelected } : {}),
      };
    });
    syncSessionTraces(get().project);
  },
  upsertPropertyDef: (rawDef) =>
    set((s) => {
      const def = normalizePropertyDef(rawDef);
      const defs = s.project.propertyDefs;
      const nextDefs = defs.some((d) => d.id === def.id) ? defs.map((d) => (d.id === def.id ? def : d)) : [...defs, def];
      const nextProject = pruneStoredPropertyValues(
        { ...s.project, propertyDefs: nextDefs },
        def.id,
        (v, target) => isAllowedPropertyValueForTarget(def, v, target),
        BUILTIN_CATALOG,
      );
      return { project: nextProject, ...recordHistory(s) };
    }),
  removePropertyDef: (id) =>
    set((s) => ({
      project: pruneStoredPropertyValues(
        { ...s.project, propertyDefs: s.project.propertyDefs.filter((d) => d.id !== id) },
        id,
        undefined,
        BUILTIN_CATALOG,
      ),
      ...recordSeparateHistory(s),
    })),
  setBuiltinProperty: (itemId, propertyId, value) =>
    set((s) => {
      const nextBuiltin: Project['builtinProperties'] = { ...s.project.builtinProperties };
      const updated = withValue(nextBuiltin[itemId], propertyId, value);
      if (Object.keys(updated).length > 0) nextBuiltin[itemId] = updated;
      else delete nextBuiltin[itemId];

      // If writing to `<baseId>--generic`, clear any legacy duplicate key on `<baseId>` so edits/clears never split-brain.
      if (itemId.endsWith(GENERIC_SUFFIX)) {
        const baseId = itemId.slice(0, -GENERIC_SUFFIX.length);
        if (nextBuiltin[baseId] && propertyId in nextBuiltin[baseId]) {
          const cleanedBase = withValue(nextBuiltin[baseId], propertyId, undefined);
          if (Object.keys(cleanedBase).length > 0) nextBuiltin[baseId] = cleanedBase;
          else delete nextBuiltin[baseId];
        }
      }

      return {
        project: {
          ...s.project,
          builtinProperties: nextBuiltin,
        },
        ...recordHistory(s),
      };
    }),
  };
};
