import { BUILTIN_CATALOG } from '../../catalog';
import { DEVICE_SCHEMA, type DeviceDefinition } from '../device/types';
import { withoutPassThroughTwins } from '../device/ports';
import { RACK_SCHEMA, type RackTemplate } from '../rack/types';
import { CABLE_SCHEMA, OPTIC_SCHEMA } from '../optics/types';
import { DESIGN_SCHEMA, LEGACY_DESIGN_SCHEMA } from '../design/types';
import { LAYOUT_SCHEMA, LEGACY_LAYOUT_SCHEMA } from '../layout/types';
import { GENERIC_SUFFIX, genericVariantId, isGenericVariant, ITEM_SCHEMA, type ItemVariant } from '../items/types';
import { uniqueName } from '../ids';
import { isValidPropertyValue, normalizePropertyDef } from '../properties/properties';
import type { PropertyDef, PropertyTarget, PropertyType, PropertyValue } from '../properties/types';
import { TOPOLOGY_SCHEMA } from '../topo/virtual';
import { normalizeTopology } from '../topo/diagram';
import { migrateProjectJson } from './migrate';
import { pruneProjectPropertyValues, type CatalogIdSet } from './property-cleanup';
import { emptyProject, PROJECT_SCHEMA, type Project } from './types';

const CATALOG_SCHEMA_TARGET: Partial<Record<string, PropertyTarget>> = {
  [DEVICE_SCHEMA]: 'device',
  [RACK_SCHEMA]: 'rack',
  [OPTIC_SCHEMA]: 'optic',
  [CABLE_SCHEMA]: 'cable',
};

function validDefsForExport(
  propertyDefs: readonly PropertyDef[] | undefined,
  target: PropertyTarget | undefined,
): Map<string, PropertyDef> | undefined {
  if (propertyDefs === undefined) return undefined;
  const byId = new Map<string, PropertyDef>();
  for (const raw of propertyDefs) {
    const def = normalizePropertyDef(raw);
    if (target === undefined || def.appliesTo.includes(target)) {
      byId.set(def.id, def);
    }
  }
  return byId;
}

function cleanPropertyMapForExport(
  props: Record<string, PropertyValue> | undefined,
  validDefsById: ReadonlyMap<string, PropertyDef> | undefined,
): Record<string, PropertyValue> | undefined {
  if (!props) return undefined;
  if (!validDefsById) return Object.keys(props).length > 0 ? props : undefined;
  const out: Record<string, PropertyValue> = {};
  for (const [k, v] of Object.entries(props)) {
    const def = validDefsById.get(k);
    if (def && isValidPropertyValue(def, v)) out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function referencedPropertyDefs(
  propMaps: readonly (Record<string, PropertyValue> | undefined)[],
  propertyDefs: readonly PropertyDef[] | undefined,
  target?: PropertyTarget,
): PropertyDef[] {
  if (!propertyDefs || propertyDefs.length === 0) return [];
  const usedIds = new Set<string>();
  for (const m of propMaps) {
    if (!m) continue;
    for (const k of Object.keys(m)) usedIds.add(k);
  }
  if (usedIds.size === 0) return [];
  return propertyDefs
    .map(normalizePropertyDef)
    .filter((d) => usedIds.has(d.id) && (target === undefined || d.appliesTo.includes(target)));
}

function cleanExportedVariants(
  itemId: string,
  effProps: Record<string, PropertyValue> | undefined,
  variants: readonly ItemVariant[] | undefined,
  validDefsById: ReadonlyMap<string, PropertyDef> | undefined,
): Omit<ItemVariant, 'schema'>[] {
  if (!variants || variants.length === 0) return [];
  const out: Omit<ItemVariant, 'schema'>[] = [];
  for (const v of variants) {
    if (v.itemId !== itemId) continue;
    if (isGenericVariant(v)) {
      if (!v.specs || Object.keys(v.specs).length === 0) continue;
      const { schema: _s, properties: _vp, ...rest } = v;
      void _s;
      void _vp;
      out.push({
        ...rest,
        ...(effProps && Object.keys(effProps).length > 0 ? { properties: effProps } : {}),
      });
      continue;
    }
    const { schema: _s, properties: vProps, ...rest } = v;
    void _s;
    if (validDefsById) {
      const cleanedProps = cleanPropertyMapForExport(vProps, validDefsById);
      out.push({
        ...rest,
        ...(cleanedProps ? { properties: cleanedProps } : {}),
      });
    } else {
      out.push({
        ...rest,
        ...(vProps !== undefined ? { properties: vProps } : {}),
      });
    }
  }
  return out;
}

export function serializeProject(project: Project): string {
  const devices = project.devices.some((d) => d.ports.some((g) => g.passThroughOf))
    ? project.devices.map(withoutPassThroughTwins)
    : project.devices;
  let toposChanged = false;
  const topologies = project.topologies.map((t) => {
    const next = normalizeTopology(t);
    if (next !== t) toposChanged = true;
    return next;
  });
  return JSON.stringify(
    devices === project.devices && !toposChanged
      ? project
      : {
          ...project,
          ...(devices !== project.devices ? { devices } : {}),
          ...(toposChanged ? { topologies } : {}),
        },
    null,
    2,
  );
}

/** Serializes a standalone catalog item (`dc-lab/optic@1`, `dc-lab/cable@1`, etc.), including effective custom properties, child vendor `variants`, and their property definitions. */
export function serializeCatalogItem<T extends { id: string; properties?: Record<string, PropertyValue> }>(
  schema: string,
  item: T,
  properties?: Record<string, PropertyValue>,
  propertyDefs?: readonly PropertyDef[],
  variants?: readonly ItemVariant[],
): string {
  const { schema: _s, properties: ownProps, propertyDefs: _pd, variants: _v, ...rest } = item as T & {
    schema?: string;
    propertyDefs?: unknown;
    variants?: unknown;
  };
  void _s;
  void _pd;
  void _v;
  const target = CATALOG_SCHEMA_TARGET[schema];
  const validDefsById = validDefsForExport(propertyDefs, target);
  const effProps = cleanPropertyMapForExport(properties ?? ownProps, validDefsById);
  const hasProps = !!effProps && Object.keys(effProps).length > 0;
  const exportedVariants = cleanExportedVariants(item.id, hasProps ? effProps : undefined, variants, validDefsById);
  const usedDefs = referencedPropertyDefs(
    [hasProps ? effProps : undefined, ...exportedVariants.map((v) => v.properties)],
    propertyDefs,
    target,
  );
  return JSON.stringify(
    {
      schema,
      ...rest,
      ...(hasProps ? { properties: effProps } : {}),
      ...(exportedVariants.length > 0 ? { variants: exportedVariants } : {}),
      ...(usedDefs.length > 0 ? { propertyDefs: usedDefs } : {}),
    },
    null,
    2,
  );
}

/** Serializes a single device definition (`dc-lab/device@1`), omitting runtime-derived `passThroughOf` twin port groups and including effective custom properties and vendor items. */
export function serializeDevice(
  device: DeviceDefinition,
  properties?: Record<string, PropertyValue>,
  propertyDefs?: readonly PropertyDef[],
  variants?: readonly ItemVariant[],
): string {
  return serializeCatalogItem(DEVICE_SCHEMA, withoutPassThroughTwins(device), properties, propertyDefs, variants);
}

/** Serializes a single rack template (`dc-lab/rack@1`), including effective custom properties and vendor items when present. */
export function serializeRack(
  rack: RackTemplate,
  properties?: Record<string, PropertyValue>,
  propertyDefs?: readonly PropertyDef[],
  variants?: readonly ItemVariant[],
): string {
  return serializeCatalogItem(RACK_SCHEMA, rack, properties, propertyDefs, variants);
}

type ListKey = 'devices' | 'racks' | 'optics' | 'cableMedia' | 'variants' | 'rackDesigns' | 'layouts' | 'topologies';
const LIST_KEYS: ListKey[] = ['devices', 'racks', 'optics', 'cableMedia', 'variants', 'rackDesigns', 'layouts', 'topologies'];

/** Single-item file schema -> project list it belongs to. */
const ITEM_SCHEMAS: Record<string, ListKey> = {
  [DEVICE_SCHEMA]: 'devices',
  [RACK_SCHEMA]: 'racks',
  [OPTIC_SCHEMA]: 'optics',
  [CABLE_SCHEMA]: 'cableMedia',
  [ITEM_SCHEMA]: 'variants',
  [DESIGN_SCHEMA]: 'rackDesigns',
  [LEGACY_DESIGN_SCHEMA]: 'rackDesigns',
  [LAYOUT_SCHEMA]: 'layouts',
  [LEGACY_LAYOUT_SCHEMA]: 'layouts',
  [TOPOLOGY_SCHEMA]: 'topologies',
};

export type OpenedFileKind = 'project' | 'item';
export type OpenedEntityTab = 'devices' | 'racks' | 'optics' | 'designer' | 'layout' | 'topo';

export interface OpenedEntityRef {
  tab: OpenedEntityTab;
  selectionId: string;
}

export interface ParsedOpenedFile {
  project: Project;
  kind: OpenedFileKind;
  openedEntity?: OpenedEntityRef;
  problems?: readonly string[];
}

export interface LegacyBuiltinDeviceMigration {
  readonly mergedProfileDeviceIds: readonly string[];
  readonly mergedPropertyDeviceIds: readonly string[];
  readonly droppedProfileDeviceIds: readonly string[];
  readonly droppedPropertyDeviceIds: readonly string[];
}

function migrateLegacyBuiltinDevices(
  project: Project,
  builtin: CatalogIdSet = BUILTIN_CATALOG,
): { readonly project: Project; readonly migration: LegacyBuiltinDeviceMigration } {
  const mergedProfileDeviceIds: string[] = [];
  const mergedPropertyDeviceIds: string[] = [];
  const droppedProfileDeviceIds: string[] = [];
  const droppedPropertyDeviceIds: string[] = [];

  const profileEntries = Object.entries(project.builtinProfiles);
  const propertyEntries = Object.entries(project.builtinProperties);
  if (profileEntries.length === 0 && propertyEntries.length === 0) {
    return {
      project,
      migration: {
        mergedProfileDeviceIds,
        mergedPropertyDeviceIds,
        droppedProfileDeviceIds,
        droppedPropertyDeviceIds,
      },
    };
  }

  let devices = project.devices;
  const deviceIndexById = new Map<string, number>(devices.map((d, i) => [d.id, i]));

  if (profileEntries.length > 0) {
    let devicesCloned = false;
    for (const [deviceId, entry] of profileEntries) {
      const idx = deviceIndexById.get(deviceId);
      if (idx === undefined) {
        droppedProfileDeviceIds.push(deviceId);
        continue;
      }
      if (!devicesCloned) {
        devices = [...devices];
        devicesCloned = true;
      }
      const target = devices[idx]!;
      const rawProfiles = Array.isArray(entry.breakoutProfiles) ? entry.breakoutProfiles : [];
      const requestedDefault = entry.defaultProfileId ?? target.defaultProfileId;
      const hasValidDefault = Boolean(requestedDefault && rawProfiles.some((bp) => bp.id === requestedDefault));
      const breakoutProfiles = hasValidDefault
        ? rawProfiles
        : rawProfiles.some((bp) => bp.id === 'default')
          ? rawProfiles
          : [...rawProfiles, { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} }];
      const defaultProfileId = hasValidDefault ? requestedDefault : 'default';
      devices[idx] = {
        ...target,
        breakoutProfiles,
        defaultProfileId,
      };
      mergedProfileDeviceIds.push(deviceId);
    }
  }

  let variants = project.variants;
  let builtinProperties = project.builtinProperties;

  if (propertyEntries.length > 0) {
    const nonDeviceIds = new Set<string>([
      ...builtin.racks.map((r) => r.id),
      ...builtin.optics.map((o) => o.id),
      ...builtin.cableMedia.map((c) => c.id),
      ...project.racks.map((r) => r.id),
      ...project.optics.map((o) => o.id),
      ...project.cableMedia.map((c) => c.id),
    ]);

    const nextBuiltinProperties: Project['builtinProperties'] = {};
    const pendingBareProps = new Map<string, Record<string, PropertyValue>>();
    const pendingGenericProps = new Map<string, Record<string, PropertyValue>>();
    const droppedSet = new Set<string>();
    let builtinPropsChanged = false;

    for (const [rawKey, rawProps] of propertyEntries) {
      const isGeneric = rawKey.endsWith(GENERIC_SUFFIX);
      const baseId = isGeneric ? rawKey.slice(0, -GENERIC_SUFFIX.length) : rawKey;
      if (nonDeviceIds.has(baseId)) {
        nextBuiltinProperties[rawKey] = rawProps;
        continue;
      }
      builtinPropsChanged = true;
      if (deviceIndexById.has(baseId)) {
        if (isGeneric) {
          pendingGenericProps.set(baseId, { ...(pendingGenericProps.get(baseId) ?? {}), ...rawProps });
        } else {
          pendingBareProps.set(baseId, { ...(pendingBareProps.get(baseId) ?? {}), ...rawProps });
        }
        if (!mergedPropertyDeviceIds.includes(baseId)) {
          mergedPropertyDeviceIds.push(baseId);
        }
      } else if (!droppedSet.has(baseId)) {
        droppedSet.add(baseId);
        droppedPropertyDeviceIds.push(baseId);
      }
    }

    if (builtinPropsChanged) {
      builtinProperties = nextBuiltinProperties;
    }

    if (mergedPropertyDeviceIds.length > 0) {
      let variantsCloned = false;
      const variantIndexById = new Map<string, number>(variants.map((v, i) => [v.id, i]));
      for (const deviceId of mergedPropertyDeviceIds) {
        const mergedIncoming: Record<string, PropertyValue> = {
          ...(pendingBareProps.get(deviceId) ?? {}),
          ...(pendingGenericProps.get(deviceId) ?? {}),
        };
        if (Object.keys(mergedIncoming).length === 0) continue;
        const dev = devices[deviceIndexById.get(deviceId)!]!;
        const gid = genericVariantId(deviceId);
        if (!variantsCloned) {
          variants = [...variants];
          variantsCloned = true;
        }
        const existingIdx = variantIndexById.get(gid);
        if (existingIdx !== undefined) {
          const existing = variants[existingIdx]!;
          variants[existingIdx] = {
            ...existing,
            properties: { ...mergedIncoming, ...existing.properties },
          };
        } else {
          variantIndexById.set(gid, variants.length);
          variants.push({
            schema: ITEM_SCHEMA,
            id: gid,
            name: `Generic ${dev.name}`,
            target: 'device',
            itemId: dev.id,
            vendor: 'Generic',
            model: dev.name,
            properties: mergedIncoming,
          });
        }
      }
    }
  }

  return {
    project: {
      ...project,
      devices,
      variants,
      builtinProperties,
      builtinProfiles: {},
    },
    migration: {
      mergedProfileDeviceIds,
      mergedPropertyDeviceIds,
      droppedProfileDeviceIds,
      droppedPropertyDeviceIds,
    },
  };
}

export function humanizePropertyId(id: string): string {
  const spaced = id.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!spaced) return id;
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export function inferPropertyType(value: PropertyValue): PropertyType {
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number' && Number.isFinite(value)) return 'number';
  return 'text';
}

function ensureOpenedItemPropertyDefs(project: Project): Project {
  const authoredIds = new Set(project.propertyDefs.map((d) => d.id));
  const byId = new Map<string, PropertyDef>(project.propertyDefs.map((d) => [d.id, normalizePropertyDef(d)]));
  let changed = false;

  const ensureForMap = (props: Record<string, PropertyValue> | undefined, target: PropertyTarget) => {
    if (!props) return;
    for (const [id, val] of Object.entries(props)) {
      if (val === undefined || val === '') continue;
      const existing = byId.get(id);
      if (existing) {
        if (!authoredIds.has(id) && !existing.appliesTo.includes(target)) {
          byId.set(id, { ...existing, appliesTo: [...existing.appliesTo, target] });
          changed = true;
        }
      } else {
        byId.set(id, {
          id,
          name: uniqueName(humanizePropertyId(id), [...byId.values()].map((d) => d.name)),
          appliesTo: [target],
          type: inferPropertyType(val),
          showInBom: true,
        });
        changed = true;
      }
    }
  };

  for (const v of project.variants) ensureForMap(v.properties, v.target);
  for (const r of project.racks) ensureForMap(r.properties, 'rack');
  return changed ? { ...project, propertyDefs: [...byId.values()] } : project;
}

function openedEntityOf(key: ListKey, p: Project): OpenedEntityRef | undefined {
  switch (key) {
    case 'devices':
      return p.devices[0] ? { tab: 'devices', selectionId: p.devices[0].id } : undefined;
    case 'racks':
      return p.racks[0] ? { tab: 'racks', selectionId: p.racks[0].id } : undefined;
    case 'optics':
      if (p.optics[0]) return { tab: 'optics', selectionId: `optic:${p.optics[0].id}` };
      if (p.cableMedia[0]) return { tab: 'optics', selectionId: `cable:${p.cableMedia[0].id}` };
      return undefined;
    case 'cableMedia':
      return p.cableMedia[0] ? { tab: 'optics', selectionId: `cable:${p.cableMedia[0].id}` } : undefined;
    case 'variants': {
      const v = p.variants[0];
      if (!v) return undefined;
      const tab: OpenedEntityTab = v.target === 'device' ? 'devices' : v.target === 'rack' ? 'racks' : 'optics';
      return { tab, selectionId: `item:${v.id}` };
    }
    case 'rackDesigns':
      return p.rackDesigns[0] ? { tab: 'designer', selectionId: p.rackDesigns[0].id } : undefined;
    case 'layouts':
      return p.layouts[0] ? { tab: 'layout', selectionId: p.layouts[0].id } : undefined;
    case 'topologies':
      return p.topologies[0] ? { tab: 'topo', selectionId: p.topologies[0].id } : undefined;
  }
}

/**
 * Parses a project file (`dc-lab/project@1`) or a single item file into a Project,
 * reporting whether the source file is a project file or a single-item file.
 */
export function parseOpenedFile(text: string): ParsedOpenedFile {
  const data: unknown = JSON.parse(text);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Not a JSON object');
  const obj = data as Record<string, unknown>;
  if (obj.schema === PROJECT_SCHEMA) {
    const { project, migration } = normalizeProjectWithReport(obj);
    const problems: string[] = [
      ...migration.droppedProfileDeviceIds.map(
        (id) => `Dropped "builtinProfiles.${id}" because device "${id}" is not in the project`,
      ),
      ...migration.droppedPropertyDeviceIds.map(
        (id) => `Dropped "builtinProperties" for unknown device "${id}"`,
      ),
    ];
    return { project, kind: 'project', ...(problems.length > 0 ? { problems } : {}) };
  }
  const key = typeof obj.schema === 'string' ? ITEM_SCHEMAS[obj.schema] : undefined;
  if (!key) throw new Error(`Unrecognised file schema "${String(obj.schema)}"`);
  const { propertyDefs: rawPropertyDefs, variants: rawVariants, ...restObj } = obj;
  const entityObj = restObj.schema === LEGACY_DESIGN_SCHEMA ? { ...restObj, schema: DESIGN_SCHEMA } : restObj;
  const normalized = normalizeProject({
    [key]: [entityObj],
    ...(key !== 'variants' && Array.isArray(rawVariants) ? { variants: rawVariants } : {}),
    ...(Array.isArray(rawPropertyDefs) ? { propertyDefs: rawPropertyDefs } : {}),
  });
  const project = ensureOpenedItemPropertyDefs(normalized);
  return { project, kind: 'item', openedEntity: openedEntityOf(key, project) };
}

/**
 * Parses a project file or a single item file into a Project.
 * Single items are wrapped into an otherwise empty project.
 */
export function parseProjectFile(text: string): Project {
  return parseOpenedFile(text).project;
}

/** Builds a current-version Project from any (possibly older) project-shaped JSON, returning any legacy built-in device migration findings. */
export function normalizeProjectWithReport(
  raw: Record<string, unknown>,
  builtin: CatalogIdSet = BUILTIN_CATALOG,
): { readonly project: Project; readonly migration: LegacyBuiltinDeviceMigration } {
  const obj = migrateProjectJson(raw);
  const p = emptyProject(typeof obj.name === 'string' ? obj.name : undefined);
  for (const k of LIST_KEYS) if (Array.isArray(obj[k])) (p[k] as unknown[]) = obj[k] as unknown[];
  // Built-ins cannot be deleted; ones hidden by older versions come back.
  p.hiddenBuiltins = [];
  p.propertyDefs = (obj.propertyDefs as Project['propertyDefs']) ?? [];
  p.builtinProperties = (obj.builtinProperties as Project['builtinProperties']) ?? {};
  p.builtinProfiles = (obj.builtinProfiles as Project['builtinProfiles']) ?? {};
  p.topologies = p.topologies.map((t) => normalizeTopology(t));
  const { project: migrated, migration } = migrateLegacyBuiltinDevices(p, builtin);
  return { project: pruneProjectPropertyValues(migrated, builtin), migration };
}

/** Builds a current-version Project from any (possibly older) project-shaped JSON. */
export function normalizeProject(raw: Record<string, unknown>): Project {
  return normalizeProjectWithReport(raw).project;
}

function mergeById<T extends { id: string }>(base: T[], incoming: T[]): T[] {
  const ids = new Set(incoming.map((i) => i.id));
  return [...base.filter((b) => !ids.has(b.id)), ...incoming];
}

/** Merges every list of `incoming` into `base`; same id is replaced. */
export function mergeProjects(base: Project, incoming: Project): Project {
  const out = { ...base };
  for (const k of LIST_KEYS) (out[k] as { id: string }[]) = mergeById(base[k] as { id: string }[], incoming[k] as { id: string }[]);
  out.topologies = out.topologies.map((t) => normalizeTopology(t));
  out.hiddenBuiltins = [];
  out.propertyDefs = mergeById(base.propertyDefs, incoming.propertyDefs);
  out.builtinProperties = { ...base.builtinProperties, ...incoming.builtinProperties };
  out.builtinProfiles = { ...base.builtinProfiles, ...incoming.builtinProfiles };
  return pruneProjectPropertyValues(out);
}
