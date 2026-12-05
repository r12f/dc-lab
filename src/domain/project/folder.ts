import { DESIGN_SCHEMA } from '../design/types';
import { withoutPassThroughTwins } from '../device/ports';
import { DEVICE_SCHEMA, type DeviceDefinition } from '../device/types';
import { slugify, uniqueId, uniqueName } from '../ids';
import { genericVariantId, ITEM_SCHEMA } from '../items/types';
import { LAYOUT_SCHEMA, LEGACY_LAYOUT_SCHEMA } from '../layout/types';
import { CABLE_SCHEMA, OPTIC_SCHEMA } from '../optics/types';
import { normalizePropertyDef } from '../properties/properties';
import type { PropertyDef, PropertyTarget, PropertyType, PropertyValue } from '../properties/types';
import { RACK_SCHEMA } from '../rack/types';
import { normalizeTopology } from '../topo/diagram';
import { TOPOLOGY_SCHEMA, type Topology } from '../topo/virtual';
import {
  compareFolderPaths,
  defaultPathForGlob,
  isValidFolderDataPath,
  matchFolderGlob,
  matchGlobPaths,
  PROJECT_FOLDER_ENTRY,
  validateFolderGlob,
} from './glob';
import { pruneProjectPropertyValues } from './property-cleanup';
import { humanizePropertyId, inferPropertyType, normalizeProject } from './serializer';
import {
  emptyProject,
  PROJECT_FOLDER_SCHEMA,
  PROJECT_SCHEMA,
  type BuiltinProfiles,
  type Project,
} from './types';

export {
  compareFolderPaths,
  defaultPathForGlob,
  isValidFolderDataPath,
  matchFolderGlob,
  matchGlobPaths,
  PROJECT_FOLDER_ENTRY,
  PROJECT_FOLDER_SCHEMA,
  validateFolderGlob,
};

export const FOLDER_SECTIONS = [
  'devices',
  'optics',
  'cables',
  'rack_frames',
  'racks',
  'items',
  'layouts',
  'topologies',
] as const;

export type FolderSection = (typeof FOLDER_SECTIONS)[number];

export type ProjectListKey =
  | 'devices'
  | 'optics'
  | 'cableMedia'
  | 'racks'
  | 'rackDesigns'
  | 'variants'
  | 'layouts'
  | 'topologies';

export const SECTION_TO_LIST_KEY: Readonly<Record<FolderSection, ProjectListKey>> = {
  devices: 'devices',
  optics: 'optics',
  cables: 'cableMedia',
  rack_frames: 'racks',
  racks: 'rackDesigns',
  items: 'variants',
  layouts: 'layouts',
  topologies: 'topologies',
};

export const LIST_KEY_TO_SECTION: Readonly<Record<ProjectListKey, FolderSection>> = {
  devices: 'devices',
  optics: 'optics',
  cableMedia: 'cables',
  racks: 'rack_frames',
  rackDesigns: 'racks',
  variants: 'items',
  layouts: 'layouts',
  topologies: 'topologies',
};

export const SECTION_SCHEMAS: Readonly<Record<FolderSection, string>> = {
  devices: DEVICE_SCHEMA,
  optics: OPTIC_SCHEMA,
  cables: CABLE_SCHEMA,
  rack_frames: RACK_SCHEMA,
  racks: DESIGN_SCHEMA,
  items: ITEM_SCHEMA,
  layouts: LAYOUT_SCHEMA,
  topologies: TOPOLOGY_SCHEMA,
};

const LEGACY_DESIGN_SCHEMA = 'dc-lab/design@1';

const SECTION_ALLOWED_SCHEMAS: Readonly<Record<FolderSection, readonly string[]>> = {
  devices: [DEVICE_SCHEMA],
  optics: [OPTIC_SCHEMA],
  cables: [CABLE_SCHEMA],
  rack_frames: [RACK_SCHEMA],
  racks: [DESIGN_SCHEMA, LEGACY_DESIGN_SCHEMA],
  items: [ITEM_SCHEMA],
  layouts: [LAYOUT_SCHEMA, LEGACY_LAYOUT_SCHEMA],
  topologies: [TOPOLOGY_SCHEMA],
};

const CATALOG_SECTION_TARGET: Partial<Record<FolderSection, PropertyTarget>> = {
  devices: 'device',
  optics: 'optic',
  cables: 'cable',
  rack_frames: 'rack',
};

const VALID_PROPERTY_TYPES: ReadonlySet<PropertyType> = new Set(['text', 'number', 'boolean', 'select']);

const MANIFEST_META_KEYS = new Set([
  'schema',
  'name',
  'propertyDefs',
  'builtinProperties',
  'builtinProfiles',
]);

const FOLDER_SECTION_SET: ReadonlySet<string> = new Set(FOLDER_SECTIONS);

export interface FolderSectionEntry {
  readonly schema: string;
  readonly path: string;
}

export type FolderSectionsMap = {
  readonly [K in FolderSection]: readonly FolderSectionEntry[];
};

export interface FolderManifest extends FolderSectionsMap {
  readonly schema: typeof PROJECT_FOLDER_SCHEMA;
  readonly name: string;
  readonly propertyDefs: PropertyDef[];
  readonly builtinProperties: Record<string, Record<string, PropertyValue>>;
  readonly builtinProfiles: Record<string, BuiltinProfiles>;
}

export type FolderFileForm = 'single' | 'array';

export interface FolderMatchedFile {
  readonly path: string;
  readonly section: FolderSection;
  readonly entryIndex: number;
  readonly text: string;
  readonly lastModified: number;
  readonly form: FolderFileForm;
  readonly itemIds: readonly string[];
}

interface ManifestBaseline {
  readonly name: string;
  readonly propertyDefsJson: string;
  readonly builtinPropertiesJson: string;
  readonly builtinProfilesJson: string;
  readonly sectionsJson: string;
  readonly onDisk: boolean;
}

export interface ProjectFolder {
  readonly manifest: FolderManifest;
  readonly manifestText?: string;
  readonly files: readonly FolderMatchedFile[];
  readonly itemFiles: Readonly<Record<FolderSection, Readonly<Record<string, string>>>>;
  /** Internal load-time snapshots used to avoid rewriting untouched files when another file is saved. */
  readonly _baseline?: {
    readonly manifest: ManifestBaseline;
    readonly fileItemsJson: Readonly<Record<string, readonly string[]>>;
    readonly unindexedItemsJson?: Readonly<Record<FolderSection, readonly string[]>>;
  };
}

export interface FolderFileRead {
  readonly text: string;
  readonly lastModified: number;
}

export interface ProjectDirectory {
  list(): Promise<readonly string[]>;
  read(path: string): Promise<FolderFileRead>;
}

export type FolderProblemKind =
  | 'missing-manifest'
  | 'invalid-json'
  | 'invalid-manifest'
  | 'unknown-section'
  | 'invalid-glob'
  | 'invalid-data-file'
  | 'schema-mismatch'
  | 'missing-id'
  | 'duplicate-id';

export interface FolderProblem {
  readonly kind: FolderProblemKind;
  readonly file: string;
  readonly firstFile?: string;
  readonly message: string;
}

export interface LoadedProjectFolder {
  readonly project: Project;
  readonly folder: ProjectFolder;
  readonly problems: FolderProblem[];
}

export interface FolderWrite {
  readonly path: string;
  readonly text: string;
}

export interface PlannedFolderOverwrite {
  /** Existing candidate data files in `dir` matched by the prior `main.dclab.json` or `nextManifest`. */
  readonly matchedPaths: readonly string[];
  /** Existing matched data files in `dir` not rewritten by `writes` that must be removed on overwrite. */
  readonly removePaths: readonly string[];
}

const SOURCE_TAG = Symbol('folderItemSource');

interface SourceTag {
  readonly section: FolderSection;
  readonly filePath: string;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function isFolderSection(key: string): key is FolderSection {
  return FOLDER_SECTION_SET.has(key);
}

function formatJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export function defaultSectionEntries(section: FolderSection): FolderSectionEntry[] {
  const schema = SECTION_SCHEMAS[section];
  return [
    { schema, path: `${section}/default.json` },
    { schema, path: `${section}/*.json` },
  ];
}

function emptyItemFiles(): Record<FolderSection, Record<string, string>> {
  return {
    devices: {},
    optics: {},
    cables: {},
    rack_frames: {},
    racks: {},
    items: {},
    layouts: {},
    topologies: {},
  };
}

function defaultSectionsMap(): Record<FolderSection, FolderSectionEntry[]> {
  return {
    devices: defaultSectionEntries('devices'),
    optics: defaultSectionEntries('optics'),
    cables: defaultSectionEntries('cables'),
    rack_frames: defaultSectionEntries('rack_frames'),
    racks: defaultSectionEntries('racks'),
    items: defaultSectionEntries('items'),
    layouts: defaultSectionEntries('layouts'),
    topologies: defaultSectionEntries('topologies'),
  };
}

function emptySectionsMap(): Record<FolderSection, FolderSectionEntry[]> {
  return {
    devices: [],
    optics: [],
    cables: [],
    rack_frames: [],
    racks: [],
    items: [],
    layouts: [],
    topologies: [],
  };
}

function extractSections(manifest: FolderSectionsMap): FolderSectionsMap {
  return {
    devices: manifest.devices.map((e) => ({ schema: e.schema, path: e.path })),
    optics: manifest.optics.map((e) => ({ schema: e.schema, path: e.path })),
    cables: manifest.cables.map((e) => ({ schema: e.schema, path: e.path })),
    rack_frames: manifest.rack_frames.map((e) => ({ schema: e.schema, path: e.path })),
    racks: manifest.racks.map((e) => ({ schema: e.schema, path: e.path })),
    items: manifest.items.map((e) => ({ schema: e.schema, path: e.path })),
    layouts: manifest.layouts.map((e) => ({ schema: e.schema, path: e.path })),
    topologies: manifest.topologies.map((e) => ({ schema: e.schema, path: e.path })),
  };
}

function buildManifest(
  project: Pick<Project, 'name' | 'propertyDefs' | 'builtinProperties' | 'builtinProfiles'>,
  sections: FolderSectionsMap,
): FolderManifest {
  return {
    schema: PROJECT_FOLDER_SCHEMA,
    name: project.name,
    propertyDefs: project.propertyDefs,
    builtinProperties: project.builtinProperties,
    builtinProfiles: project.builtinProfiles,
    devices: sections.devices,
    optics: sections.optics,
    cables: sections.cables,
    rack_frames: sections.rack_frames,
    racks: sections.racks,
    items: sections.items,
    layouts: sections.layouts,
    topologies: sections.topologies,
  };
}

function buildManifestBaseline(
  project: Pick<Project, 'name' | 'propertyDefs' | 'builtinProperties' | 'builtinProfiles'>,
  sections: FolderSectionsMap,
  onDisk: boolean,
): ManifestBaseline {
  return {
    name: project.name,
    propertyDefsJson: JSON.stringify(project.propertyDefs),
    builtinPropertiesJson: JSON.stringify(project.builtinProperties),
    builtinProfilesJson: JSON.stringify(project.builtinProfiles),
    sectionsJson: JSON.stringify(extractSections(sections)),
    onDisk,
  };
}

function emptyFolder(manifestText?: string): ProjectFolder {
  const proj = emptyProject();
  const sections = defaultSectionsMap();
  const manifest = buildManifest(proj, sections);
  return {
    manifest,
    ...(manifestText !== undefined ? { manifestText } : {}),
    files: [],
    itemFiles: emptyItemFiles(),
    _baseline: {
      manifest: buildManifestBaseline(proj, sections, false),
      fileItemsJson: {},
    },
  };
}

/** True when `problems` includes any problem on the folder entry manifest (`main.dclab.json`). */
export function hasManifestProblem(problems: readonly FolderProblem[]): boolean {
  return problems.some((p) => p.file === PROJECT_FOLDER_ENTRY);
}

function itemMatchesEntrySchema(
  section: FolderSection,
  entrySchema: string,
  itemSchema: unknown,
): boolean {
  if (typeof itemSchema !== 'string') return false;
  if (itemSchema === entrySchema) return true;
  if (entrySchema === SECTION_SCHEMAS[section]) {
    return SECTION_ALLOWED_SCHEMAS[section].includes(itemSchema);
  }
  return false;
}

/** Applies per-item save transforms (`withoutPassThroughTwins`, `normalizeTopology`), strips standalone export bundles on catalog items, and ensures canonical `schema`. */
export function serializeFolderItem(section: FolderSection, item: { id: string }): Record<string, unknown> {
  let transformed: unknown = item;
  if (section === 'devices') {
    transformed = withoutPassThroughTwins(item as DeviceDefinition);
  } else if (section === 'topologies') {
    transformed = normalizeTopology(item as Topology);
  }
  const canonicalSchema = SECTION_SCHEMAS[section];
  const obj = transformed as Record<string, unknown>;
  if (Object.hasOwn(CATALOG_SECTION_TARGET, section)) {
    if (
      obj.schema === canonicalSchema &&
      !('variants' in obj) &&
      !('propertyDefs' in obj) &&
      !('properties' in obj) &&
      !('vendor' in obj) &&
      !('model' in obj)
    ) {
      return obj;
    }
    const {
      schema: _prevSchema,
      variants: _variants,
      propertyDefs: _propertyDefs,
      properties: _properties,
      vendor: _vendor,
      model: _model,
      ...rest
    } = obj;
    void _prevSchema;
    void _variants;
    void _propertyDefs;
    void _properties;
    void _vendor;
    void _model;
    return { schema: canonicalSchema, ...rest };
  }
  if (obj.schema === canonicalSchema) return obj;
  const { schema: _prevSchema, ...rest } = obj;
  void _prevSchema;
  return { schema: canonicalSchema, ...rest };
}

interface EmbeddedCatalogBundle {
  readonly target: PropertyTarget;
  readonly itemId: string;
  readonly itemObj: Record<string, unknown>;
  readonly rawVariants: readonly unknown[];
  readonly rawPropertyDefs: readonly unknown[];
}

function parseRawPropertyDefs(rawList: unknown): PropertyDef[] {
  if (!Array.isArray(rawList)) return [];
  const out: PropertyDef[] = [];
  for (const raw of rawList) {
    if (
      !isPlainObject(raw) ||
      typeof raw.id !== 'string' ||
      raw.id.length === 0 ||
      typeof raw.name !== 'string'
    ) {
      continue;
    }
    const rawType = raw.type;
    const type: PropertyType =
      typeof rawType === 'string' && VALID_PROPERTY_TYPES.has(rawType as PropertyType)
        ? (rawType as PropertyType)
        : 'text';
    out.push(
      normalizePropertyDef({
        ...(raw as unknown as PropertyDef),
        type,
        showInBom: Boolean(raw.showInBom),
      }),
    );
  }
  return out;
}

function areDefsCompatible(a: PropertyDef, b: PropertyDef): boolean {
  if (a.type !== b.type) return false;
  if (a.type === 'number' && (a.unit ?? '') !== (b.unit ?? '')) return false;
  return true;
}

function mergeCompatibleDef(existing: PropertyDef, incoming: PropertyDef): PropertyDef {
  const appliesTo = [...new Set([...existing.appliesTo, ...incoming.appliesTo])];
  const options =
    existing.type === 'select'
      ? [...new Set([...(existing.options ?? []), ...(incoming.options ?? [])])]
      : undefined;
  return normalizePropertyDef({
    ...existing,
    appliesTo,
    ...(options !== undefined ? { options } : {}),
  });
}

function reconcileEmbeddedCatalogBundles(
  bundles: readonly EmbeddedCatalogBundle[],
  manifestDefs: readonly PropertyDef[],
  rawVariantsList: Record<string, unknown>[],
): PropertyDef[] {
  const mergedDefs: PropertyDef[] = manifestDefs.map((d) => ({
    ...d,
    appliesTo: [...d.appliesTo],
    ...(d.options ? { options: [...d.options] } : {}),
  }));
  const authoredDefIds = new Set<string>(mergedDefs.map((d) => d.id));

  const explicitVariantById = new Map<string, Record<string, unknown>>();
  for (const v of rawVariantsList) {
    if (typeof v.id === 'string' && v.id.length > 0) {
      explicitVariantById.set(v.id, v);
    }
  }
  const usedVariantIds = new Set<string>(explicitVariantById.keys());

  for (const bundle of bundles) {
    const propIdMap = new Map<string, string>();

    for (const incoming of parseRawPropertyDefs(bundle.rawPropertyDefs)) {
      const normName = incoming.name.trim().toLowerCase();
      const sameIdIdx = mergedDefs.findIndex((d) => d.id === incoming.id);
      if (sameIdIdx >= 0) {
        const existing = mergedDefs[sameIdIdx]!;
        if (existing.name.trim().toLowerCase() === normName && areDefsCompatible(existing, incoming)) {
          mergedDefs[sameIdIdx] = mergeCompatibleDef(existing, incoming);
          authoredDefIds.add(existing.id);
          propIdMap.set(incoming.id, existing.id);
          continue;
        }
        const sameNameIdx = mergedDefs.findIndex(
          (d) => d.name.trim().toLowerCase() === normName && areDefsCompatible(d, incoming),
        );
        if (sameNameIdx >= 0) {
          const matched = mergedDefs[sameNameIdx]!;
          mergedDefs[sameNameIdx] = mergeCompatibleDef(matched, incoming);
          authoredDefIds.add(matched.id);
          propIdMap.set(incoming.id, matched.id);
          continue;
        }
        const newId = uniqueId(slugify(incoming.name) || incoming.id, mergedDefs.map((d) => d.id));
        const newName = uniqueName(incoming.name, mergedDefs.map((d) => d.name));
        mergedDefs.push({ ...incoming, id: newId, name: newName });
        authoredDefIds.add(newId);
        propIdMap.set(incoming.id, newId);
      } else {
        const sameNameIdx = mergedDefs.findIndex(
          (d) => d.name.trim().toLowerCase() === normName && areDefsCompatible(d, incoming),
        );
        if (sameNameIdx >= 0) {
          const matched = mergedDefs[sameNameIdx]!;
          mergedDefs[sameNameIdx] = mergeCompatibleDef(matched, incoming);
          authoredDefIds.add(matched.id);
          propIdMap.set(incoming.id, matched.id);
          continue;
        }
        const newName = uniqueName(incoming.name, mergedDefs.map((d) => d.name));
        mergedDefs.push(newName === incoming.name ? incoming : { ...incoming, name: newName });
        authoredDefIds.add(incoming.id);
        propIdMap.set(incoming.id, incoming.id);
      }
    }

    const remapAndEnsureProps = (rawProps: unknown): Record<string, PropertyValue> | undefined => {
      if (!isPlainObject(rawProps)) return undefined;
      const out: Record<string, PropertyValue> = {};
      for (const [rawKey, rawVal] of Object.entries(rawProps)) {
        if (
          typeof rawVal !== 'string' &&
          typeof rawVal !== 'number' &&
          typeof rawVal !== 'boolean'
        ) {
          continue;
        }
        let key = propIdMap.get(rawKey) ?? rawKey;
        if (rawVal !== '') {
          const existingIdx = mergedDefs.findIndex((d) => d.id === key);
          if (existingIdx >= 0) {
            const existing = mergedDefs[existingIdx]!;
            if (!authoredDefIds.has(key) && !existing.appliesTo.includes(bundle.target)) {
              const inferred = inferPropertyType(rawVal);
              if (existing.type === inferred) {
                mergedDefs[existingIdx] = {
                  ...existing,
                  appliesTo: [...existing.appliesTo, bundle.target],
                };
              } else {
                const newKey = uniqueId(key, mergedDefs.map((d) => d.id));
                mergedDefs.push({
                  id: newKey,
                  name: uniqueName(humanizePropertyId(rawKey), mergedDefs.map((d) => d.name)),
                  appliesTo: [bundle.target],
                  type: inferred,
                  showInBom: true,
                });
                key = newKey;
              }
            }
          } else {
            mergedDefs.push({
              id: key,
              name: uniqueName(humanizePropertyId(rawKey), mergedDefs.map((d) => d.name)),
              appliesTo: [bundle.target],
              type: inferPropertyType(rawVal),
              showInBom: true,
            });
          }
        }
        out[key] = rawVal;
      }
      return out;
    };

    const gid = genericVariantId(bundle.itemId);
    if (explicitVariantById.has(gid)) {
      delete bundle.itemObj.properties;
    } else if (isPlainObject(bundle.itemObj.properties)) {
      bundle.itemObj.properties = remapAndEnsureProps(bundle.itemObj.properties);
    }

    for (const rv of bundle.rawVariants) {
      if (!isPlainObject(rv) || typeof rv.id !== 'string' || rv.id.length === 0) continue;
      const isGen = rv.id.endsWith('--generic');
      const remappedProps = isPlainObject(rv.properties)
        ? remapAndEnsureProps(rv.properties)
        : undefined;
      const desiredId = isGen
        ? gid
        : typeof rv.itemId === 'string' &&
            rv.itemId.length > 0 &&
            rv.itemId !== bundle.itemId &&
            rv.id.startsWith(`${rv.itemId}-`)
          ? `${bundle.itemId}${rv.id.slice(rv.itemId.length)}`
          : rv.id;

      const explicitExisting = explicitVariantById.get(desiredId);
      if (
        explicitExisting !== undefined &&
        (isGen ||
          (explicitExisting.target === bundle.target &&
            explicitExisting.itemId === bundle.itemId))
      ) {
        continue;
      }

      let finalId = desiredId;
      if (usedVariantIds.has(finalId)) {
        if (isGen) continue;
        finalId = uniqueId(desiredId, usedVariantIds);
      }
      usedVariantIds.add(finalId);

      const { schema: _s, properties: _p, ...restVariant } = rv;
      void _s;
      void _p;
      rawVariantsList.push({
        ...restVariant,
        id: finalId,
        target: bundle.target,
        itemId: bundle.itemId,
        ...(remappedProps !== undefined ? { properties: remappedProps } : {}),
      });
    }
  }

  return mergedDefs;
}

function formatDataFileValue(
  items: readonly Record<string, unknown>[],
  form: FolderFileForm,
): unknown {
  if (items.length === 0) return [];
  if (form === 'single' && items.length === 1) return items[0];
  return items;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Loads a project folder (`main.dclab.json` + glob-matched data files) over `dir`.
 * Returns `{ project, folder, problems }` with the same normalization as `normalizeProject`.
 */
export async function loadProjectFolder(dir: ProjectDirectory): Promise<LoadedProjectFolder> {
  const problems: FolderProblem[] = [];
  const listedPaths = await dir.list();
  const uniquePaths = [...new Set(listedPaths)];

  if (!uniquePaths.includes(PROJECT_FOLDER_ENTRY)) {
    problems.push({
      kind: 'missing-manifest',
      file: PROJECT_FOLDER_ENTRY,
      message: `${PROJECT_FOLDER_ENTRY}: entry file not found`,
    });
    return { project: emptyProject(), folder: emptyFolder(), problems };
  }

  let manifestRead: FolderFileRead;
  try {
    manifestRead = await dir.read(PROJECT_FOLDER_ENTRY);
  } catch (err) {
    problems.push({
      kind: 'missing-manifest',
      file: PROJECT_FOLDER_ENTRY,
      message: `${PROJECT_FOLDER_ENTRY}: failed to read entry file (${errorMessage(err)})`,
    });
    return { project: emptyProject(), folder: emptyFolder(), problems };
  }

  let parsedManifestRaw: unknown;
  try {
    parsedManifestRaw = JSON.parse(manifestRead.text);
  } catch (err) {
    problems.push({
      kind: 'invalid-json',
      file: PROJECT_FOLDER_ENTRY,
      message: `${PROJECT_FOLDER_ENTRY}: invalid JSON (${errorMessage(err)})`,
    });
    return { project: emptyProject(), folder: emptyFolder(manifestRead.text), problems };
  }

  if (!isPlainObject(parsedManifestRaw)) {
    problems.push({
      kind: 'invalid-manifest',
      file: PROJECT_FOLDER_ENTRY,
      message: `${PROJECT_FOLDER_ENTRY}: expected a JSON object`,
    });
    return { project: emptyProject(), folder: emptyFolder(manifestRead.text), problems };
  }

  if (parsedManifestRaw.schema !== PROJECT_FOLDER_SCHEMA) {
    problems.push({
      kind: 'schema-mismatch',
      file: PROJECT_FOLDER_ENTRY,
      message: `${PROJECT_FOLDER_ENTRY}: expected schema "${PROJECT_FOLDER_SCHEMA}", got "${String(parsedManifestRaw.schema)}"`,
    });
    return { project: emptyProject(), folder: emptyFolder(manifestRead.text), problems };
  }

  if (parsedManifestRaw.name !== undefined && typeof parsedManifestRaw.name !== 'string') {
    problems.push({
      kind: 'invalid-manifest',
      file: PROJECT_FOLDER_ENTRY,
      message: `${PROJECT_FOLDER_ENTRY}: "name" must be a string`,
    });
  }

  let validPropertyDefs: Record<string, unknown>[] | undefined;
  if (parsedManifestRaw.propertyDefs !== undefined) {
    if (!Array.isArray(parsedManifestRaw.propertyDefs)) {
      problems.push({
        kind: 'invalid-manifest',
        file: PROJECT_FOLDER_ENTRY,
        message: `${PROJECT_FOLDER_ENTRY}: "propertyDefs" must be an array`,
      });
    } else {
      validPropertyDefs = [];
      for (const rawDef of parsedManifestRaw.propertyDefs) {
        if (
          !isPlainObject(rawDef) ||
          typeof rawDef.id !== 'string' ||
          rawDef.id.length === 0 ||
          typeof rawDef.name !== 'string'
        ) {
          problems.push({
            kind: 'invalid-manifest',
            file: PROJECT_FOLDER_ENTRY,
            message: `${PROJECT_FOLDER_ENTRY}: invalid entry in "propertyDefs"`,
          });
          continue;
        }
        validPropertyDefs.push(rawDef);
      }
    }
  }

  let validBuiltinProperties: Record<string, Record<string, unknown>> | undefined;
  if (parsedManifestRaw.builtinProperties !== undefined) {
    if (!isPlainObject(parsedManifestRaw.builtinProperties)) {
      problems.push({
        kind: 'invalid-manifest',
        file: PROJECT_FOLDER_ENTRY,
        message: `${PROJECT_FOLDER_ENTRY}: "builtinProperties" must be a JSON object`,
      });
    } else {
      validBuiltinProperties = {};
      for (const [itemId, rawProps] of Object.entries(parsedManifestRaw.builtinProperties)) {
        if (!isPlainObject(rawProps)) {
          problems.push({
            kind: 'invalid-manifest',
            file: PROJECT_FOLDER_ENTRY,
            message: `${PROJECT_FOLDER_ENTRY}: "builtinProperties.${itemId}" must be a JSON object`,
          });
          continue;
        }
        validBuiltinProperties[itemId] = rawProps;
      }
    }
  }

  let validBuiltinProfiles: Record<string, Record<string, unknown>> | undefined;
  if (parsedManifestRaw.builtinProfiles !== undefined) {
    if (!isPlainObject(parsedManifestRaw.builtinProfiles)) {
      problems.push({
        kind: 'invalid-manifest',
        file: PROJECT_FOLDER_ENTRY,
        message: `${PROJECT_FOLDER_ENTRY}: "builtinProfiles" must be a JSON object`,
      });
    } else {
      validBuiltinProfiles = {};
      for (const [itemId, rawProfile] of Object.entries(parsedManifestRaw.builtinProfiles)) {
        if (
          !isPlainObject(rawProfile) ||
          (rawProfile.breakoutProfiles !== undefined &&
            (!Array.isArray(rawProfile.breakoutProfiles) ||
              rawProfile.breakoutProfiles.some((bp) => !isPlainObject(bp))))
        ) {
          problems.push({
            kind: 'invalid-manifest',
            file: PROJECT_FOLDER_ENTRY,
            message: `${PROJECT_FOLDER_ENTRY}: "builtinProfiles.${itemId}" must be a valid profile object`,
          });
          continue;
        }
        validBuiltinProfiles[itemId] = rawProfile;
      }
    }
  }

  const sections = emptySectionsMap();
  const sectionOrder: FolderSection[] = [];
  const seenSections = new Set<FolderSection>();

  for (const key of Object.keys(parsedManifestRaw)) {
    if (MANIFEST_META_KEYS.has(key)) continue;
    if (!isFolderSection(key)) {
      problems.push({
        kind: 'unknown-section',
        file: PROJECT_FOLDER_ENTRY,
        message: `${PROJECT_FOLDER_ENTRY}: unknown section "${key}"`,
      });
      continue;
    }
    sectionOrder.push(key);
    seenSections.add(key);

    const rawEntries = parsedManifestRaw[key];
    if (!Array.isArray(rawEntries)) {
      problems.push({
        kind: 'invalid-manifest',
        file: PROJECT_FOLDER_ENTRY,
        message: `${PROJECT_FOLDER_ENTRY}: section "${key}" must be an array of { schema, path } entries`,
      });
      continue;
    }

    for (const rawEntry of rawEntries) {
      if (
        !isPlainObject(rawEntry) ||
        typeof rawEntry.schema !== 'string' ||
        typeof rawEntry.path !== 'string'
      ) {
        problems.push({
          kind: 'invalid-manifest',
          file: PROJECT_FOLDER_ENTRY,
          message: `${PROJECT_FOLDER_ENTRY}: invalid entry in section "${key}" (expected { schema, path })`,
        });
        continue;
      }
      if (!SECTION_ALLOWED_SCHEMAS[key].includes(rawEntry.schema)) {
        problems.push({
          kind: 'schema-mismatch',
          file: PROJECT_FOLDER_ENTRY,
          message: `${PROJECT_FOLDER_ENTRY}: entry schema "${rawEntry.schema}" does not match section "${key}"`,
        });
        continue;
      }
      const globProblem = validateFolderGlob(rawEntry.path);
      if (globProblem !== undefined) {
        problems.push({
          kind: 'invalid-glob',
          file: PROJECT_FOLDER_ENTRY,
          message: `${PROJECT_FOLDER_ENTRY}: invalid glob "${rawEntry.path}" in section "${key}" (${globProblem})`,
        });
        continue;
      }
      sections[key].push({ schema: rawEntry.schema, path: rawEntry.path });
    }
  }

  for (const sec of FOLDER_SECTIONS) {
    if (!seenSections.has(sec)) sectionOrder.push(sec);
  }

  const candidatePaths = uniquePaths.filter(isValidFolderDataPath);
  const claimedPaths = new Set<string>([PROJECT_FOLDER_ENTRY]);
  const rawLists: Record<ProjectListKey, Record<string, unknown>[]> = {
    devices: [],
    optics: [],
    cableMedia: [],
    racks: [],
    rackDesigns: [],
    variants: [],
    layouts: [],
    topologies: [],
  };

  interface PendingFile {
    path: string;
    section: FolderSection;
    entryIndex: number;
    text: string;
    lastModified: number;
    form: FolderFileForm;
    itemIds: string[];
    hasEmbeddedFields: boolean;
  }

  const pendingFiles: PendingFile[] = [];
  const pendingFileByPath = new Map<string, PendingFile>();
  const embeddedBundles: EmbeddedCatalogBundle[] = [];
  const seenIdBySection = new Map<FolderSection, Map<string, string>>(
    FOLDER_SECTIONS.map((s) => [s, new Map<string, string>()]),
  );

  for (const section of sectionOrder) {
    const entries = sections[section];
    const seenIds = seenIdBySection.get(section)!;
    const listKey = SECTION_TO_LIST_KEY[section];

    for (let entryIndex = 0; entryIndex < entries.length; entryIndex += 1) {
      const entry = entries[entryIndex];
      const unclaimed = candidatePaths.filter((p) => !claimedPaths.has(p));
      const matched = matchGlobPaths(entry.path, unclaimed);
      for (const p of matched) claimedPaths.add(p);

      for (const filePath of matched) {
        let fileRead: FolderFileRead;
        try {
          fileRead = await dir.read(filePath);
        } catch (err) {
          problems.push({
            kind: 'invalid-data-file',
            file: filePath,
            message: `${filePath}: failed to read file (${errorMessage(err)})`,
          });
          continue;
        }

        let parsedData: unknown;
        try {
          parsedData = JSON.parse(fileRead.text);
        } catch (err) {
          problems.push({
            kind: 'invalid-json',
            file: filePath,
            message: `${filePath}: invalid JSON (${errorMessage(err)})`,
          });
          continue;
        }

        let form: FolderFileForm;
        let rawItems: unknown[];
        if (Array.isArray(parsedData)) {
          form = 'array';
          rawItems = parsedData;
        } else if (isPlainObject(parsedData)) {
          form = 'single';
          rawItems = [parsedData];
        } else {
          problems.push({
            kind: 'invalid-data-file',
            file: filePath,
            message: `${filePath}: expected an item object or array of items`,
          });
          continue;
        }
        const pending: PendingFile = {
          path: filePath,
          section,
          entryIndex,
          text: fileRead.text,
          lastModified: fileRead.lastModified,
          form,
          itemIds: [],
          hasEmbeddedFields: false,
        };
        pendingFiles.push(pending);
        pendingFileByPath.set(filePath, pending);

        for (const rawItem of rawItems) {
          if (!isPlainObject(rawItem)) {
            problems.push({
              kind: 'invalid-data-file',
              file: filePath,
              message: `${filePath}: item must be a JSON object`,
            });
            continue;
          }
          if (!itemMatchesEntrySchema(section, entry.schema, rawItem.schema)) {
            problems.push({
              kind: 'schema-mismatch',
              file: filePath,
              message: `${filePath}: item schema "${String(rawItem.schema)}" does not match entry schema "${entry.schema}"`,
            });
            continue;
          }
          const rawId = rawItem.id;
          if (typeof rawId !== 'string' || rawId.length === 0) {
            problems.push({
              kind: 'missing-id',
              file: filePath,
              message: `${filePath}: item is missing a non-empty string "id"`,
            });
            continue;
          }

          const firstFile = seenIds.get(rawId);
          if (firstFile !== undefined) {
            problems.push({
              kind: 'duplicate-id',
              file: filePath,
              firstFile,
              message:
                firstFile === filePath
                  ? `Duplicate id "${rawId}" within ${filePath}`
                  : `Duplicate id "${rawId}" in ${filePath} (already defined in ${firstFile})`,
            });
            continue;
          }
          seenIds.set(rawId, filePath);

          const catalogTarget = CATALOG_SECTION_TARGET[section];
          const hasEmbeddedFields =
            catalogTarget !== undefined &&
            ('variants' in rawItem ||
              'propertyDefs' in rawItem ||
              'properties' in rawItem ||
              'vendor' in rawItem ||
              'model' in rawItem);
          if (hasEmbeddedFields) {
            pending.hasEmbeddedFields = true;
          }

          let migratedSchemaItem: Record<string, unknown>;
          if (catalogTarget !== undefined && ('variants' in rawItem || 'propertyDefs' in rawItem)) {
            const { variants: _ev, propertyDefs: _epd, ...restRawItem } = rawItem;
            void _ev;
            void _epd;
            migratedSchemaItem = { ...restRawItem };
          } else if (section === 'racks' && rawItem.schema === LEGACY_DESIGN_SCHEMA) {
            migratedSchemaItem = { ...rawItem, schema: DESIGN_SCHEMA };
          } else {
            migratedSchemaItem = { ...rawItem };
          }

          if (hasEmbeddedFields && catalogTarget !== undefined) {
            embeddedBundles.push({
              target: catalogTarget,
              itemId: rawId,
              itemObj: migratedSchemaItem,
              rawVariants: Array.isArray(rawItem.variants) ? rawItem.variants : [],
              rawPropertyDefs: Array.isArray(rawItem.propertyDefs) ? rawItem.propertyDefs : [],
            });
          }

          (migratedSchemaItem as Record<symbol, SourceTag>)[SOURCE_TAG] = {
            section,
            filePath,
          };
          rawLists[listKey].push(migratedSchemaItem);
        }
      }
    }
  }

  const manifestOnlyDefs = parseRawPropertyDefs(validPropertyDefs);
  const reconciledPropertyDefs =
    embeddedBundles.length > 0
      ? reconcileEmbeddedCatalogBundles(embeddedBundles, manifestOnlyDefs, rawLists.variants)
      : undefined;

  const rawProject: Record<string, unknown> = {
    schema: PROJECT_SCHEMA,
    ...(typeof parsedManifestRaw.name === 'string' ? { name: parsedManifestRaw.name } : {}),
    ...rawLists,
    ...(reconciledPropertyDefs !== undefined
      ? { propertyDefs: reconciledPropertyDefs }
      : validPropertyDefs !== undefined
        ? { propertyDefs: validPropertyDefs }
        : {}),
    ...(validBuiltinProperties !== undefined ? { builtinProperties: validBuiltinProperties } : {}),
    ...(validBuiltinProfiles !== undefined ? { builtinProfiles: validBuiltinProfiles } : {}),
  };

  const normalized = normalizeProject(rawProject);
  const itemFiles = emptyItemFiles();
  const normalizedItemBySecAndId = new Map<FolderSection, Map<string, { id: string }>>(
    FOLDER_SECTIONS.map((s) => [s, new Map()]),
  );

  const unindexedItemsJson: Record<FolderSection, string[]> = {
    devices: [],
    optics: [],
    cables: [],
    rack_frames: [],
    racks: [],
    items: [],
    layouts: [],
    topologies: [],
  };

  for (const section of FOLDER_SECTIONS) {
    const listKey = SECTION_TO_LIST_KEY[section];
    const list = normalized[listKey] as unknown as Record<string | symbol, unknown>[];
    const cleanList: unknown[] = [];
    const byId = normalizedItemBySecAndId.get(section)!;
    const postSeen = new Map<string, string>();

    for (const item of list) {
      const tag = item[SOURCE_TAG] as SourceTag | undefined;
      let cleanItem = item;
      if (Object.getOwnPropertySymbols(item).includes(SOURCE_TAG)) {
        cleanItem = { ...item };
        delete cleanItem[SOURCE_TAG];
      }
      const id = String(cleanItem.id);
      if (tag && tag.section === section) {
        const prevFile = postSeen.get(id);
        if (prevFile !== undefined) {
          problems.push({
            kind: 'duplicate-id',
            file: tag.filePath,
            firstFile: prevFile,
            message:
              prevFile === tag.filePath
                ? `Duplicate id "${id}" within ${tag.filePath}`
                : `Duplicate id "${id}" in ${tag.filePath} (already defined in ${prevFile})`,
          });
          continue;
        }
        postSeen.set(id, tag.filePath);
        itemFiles[section][id] = tag.filePath;
        pendingFileByPath.get(tag.filePath)?.itemIds.push(id);
      } else if (section === 'items') {
        if (cleanItem.schema !== ITEM_SCHEMA) {
          const { schema: _s, ...restItem } = cleanItem;
          void _s;
          cleanItem = { schema: ITEM_SCHEMA, ...restItem };
        }
      } else {
        unindexedItemsJson[section].push(
          JSON.stringify(serializeFolderItem(section, cleanItem as { id: string })),
        );
      }
      byId.set(id, cleanItem as { id: string });
      cleanList.push(cleanItem);
    }

    (normalized[listKey] as unknown[]) = cleanList;
  }

  const fileItemsJson: Record<string, readonly string[]> = {};
  const files: FolderMatchedFile[] = pendingFiles.map((pf) => {
    const byId = normalizedItemBySecAndId.get(pf.section)!;
    if (!pf.hasEmbeddedFields) {
      fileItemsJson[pf.path] = pf.itemIds.map((id) =>
        JSON.stringify(serializeFolderItem(pf.section, byId.get(id)!)),
      );
    }
    return {
      path: pf.path,
      section: pf.section,
      entryIndex: pf.entryIndex,
      text: pf.text,
      lastModified: pf.lastModified,
      form: pf.form,
      itemIds: pf.itemIds,
    };
  });

  const manifestBaselineDefs =
    embeddedBundles.length === 0
      ? normalized.propertyDefs
      : pruneProjectPropertyValues({ ...emptyProject(), propertyDefs: manifestOnlyDefs }).propertyDefs;

  const manifest = buildManifest(normalized, sections);
  const folder: ProjectFolder = {
    manifest,
    manifestText: manifestRead.text,
    files,
    itemFiles,
    _baseline: {
      manifest: buildManifestBaseline(
        { ...normalized, propertyDefs: manifestBaselineDefs },
        sections,
        true,
      ),
      fileItemsJson,
      unindexedItemsJson,
    },
  };

  return { project: normalized, folder, problems };
}

function resolveFirstMatchedOrDefaultPath(
  section: FolderSection,
  entries: readonly FolderSectionEntry[],
  sectionFiles: readonly FolderMatchedFile[],
): string {
  const knownPaths = sectionFiles.map((f) => f.path);
  for (const entry of entries) {
    if (validateFolderGlob(entry.path) !== undefined) continue;
    const matched = knownPaths.filter((p) => matchFolderGlob(entry.path, p)).sort(compareFolderPaths);
    if (matched.length > 0) return matched[0];
  }
  for (const entry of entries) {
    if (validateFolderGlob(entry.path) !== undefined) continue;
    return defaultPathForGlob(entry.path);
  }
  return `${section}/default.json`;
}

export interface ResolvedFolderItemFile {
  readonly path: string;
  readonly isNew: boolean;
}

/** Resolves the target file path for a new item in `section` using `planFolderSave`'s new-item rule. */
export function resolveNewFolderItemPath(folder: ProjectFolder, section: FolderSection): string {
  const rawEntries = folder.manifest[section];
  const entries = rawEntries.every((e) => validateFolderGlob(e.path) !== undefined)
    ? defaultSectionEntries(section)
    : rawEntries;
  const secFiles = folder.files.filter((f) => f.section === section);
  return resolveFirstMatchedOrDefaultPath(section, entries, secFiles);
}

/**
 * Resolves which file in `folder` holds `(section, itemId)`:
 * - `{ path, isNew: false }` when `itemId` is indexed in an existing matched file of `section`;
 * - `{ path, isNew: true }` with `planFolderSave`'s target path when `itemId` is not saved on disk yet.
 */
export function resolveFolderItemFile(
  folder: ProjectFolder,
  section: FolderSection,
  itemId: string,
): ResolvedFolderItemFile {
  const secMap = folder.itemFiles[section];
  if (Object.hasOwn(secMap, itemId)) {
    const existingPath = secMap[itemId];
    if (folder.files.some((f) => f.section === section && f.path === existingPath)) {
      return { path: existingPath, isNew: false };
    }
  }
  return { path: resolveNewFolderItemPath(folder, section), isNew: true };
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Updates `folder` so an item renamed from `oldId` to `newId` in `section` stays in its original file
 * and preserves its position in that file's item order.
 */
export function renameItemInFolder(
  folder: ProjectFolder,
  section: FolderSection,
  oldId: string,
  newId: string,
): ProjectFolder {
  if (oldId === newId) return folder;
  const secMap = folder.itemFiles[section];
  if (!Object.hasOwn(secMap, oldId)) return folder;
  const filePath = secMap[oldId];

  const nextSecMap: Record<string, string> = {};
  for (const [id, p] of Object.entries(secMap)) {
    if (id === oldId) continue;
    nextSecMap[id] = p;
  }
  nextSecMap[newId] = filePath;

  let filesChanged = false;
  const nextFiles = folder.files.map((f) => {
    if (f.section !== section || f.path !== filePath || !f.itemIds.includes(oldId)) return f;
    filesChanged = true;
    const replaced: string[] = [];
    for (const id of f.itemIds) {
      const mapped = id === oldId ? newId : id;
      if (!replaced.includes(mapped)) replaced.push(mapped);
    }
    return { ...f, itemIds: replaced };
  });

  return {
    ...folder,
    ...(filesChanged ? { files: nextFiles } : {}),
    itemFiles: {
      ...folder.itemFiles,
      [section]: nextSecMap,
    },
  };
}

interface PlannedSectionBucket {
  readonly section: FolderSection;
  readonly entries: readonly FolderSectionEntry[];
  readonly existingFiles: readonly {
    readonly file: FolderMatchedFile;
    readonly orderedItems: readonly { id: string }[];
  }[];
  readonly createdFile?: {
    readonly path: string;
    readonly entryIndex: number;
    readonly items: readonly { id: string }[];
  };
}

function planSectionBuckets(
  folder: ProjectFolder,
  project: Project,
): {
  readonly nextSections: FolderSectionsMap;
  readonly buckets: readonly PlannedSectionBucket[];
} {
  const nextSections: Record<FolderSection, readonly FolderSectionEntry[]> = {
    devices: folder.manifest.devices,
    optics: folder.manifest.optics,
    cables: folder.manifest.cables,
    rack_frames: folder.manifest.rack_frames,
    racks: folder.manifest.racks,
    items: folder.manifest.items,
    layouts: folder.manifest.layouts,
    topologies: folder.manifest.topologies,
  };

  const filesBySection = new Map<FolderSection, FolderMatchedFile[]>(
    FOLDER_SECTIONS.map((s) => [s, []]),
  );
  for (const f of folder.files) {
    filesBySection.get(f.section)!.push(f);
  }

  const buckets: PlannedSectionBucket[] = [];

  for (const section of FOLDER_SECTIONS) {
    const listKey = SECTION_TO_LIST_KEY[section];
    const list = project[listKey] as readonly { id: string }[];
    const secFiles = filesBySection.get(section)!;
    const secItemMap = folder.itemFiles[section];
    const knownFilePaths = new Set(secFiles.map((f) => f.path));

    const currentById = new Map<string, { id: string }>();
    const assignedExtraByFile = new Map<string, { id: string }[]>();
    const newItems: { id: string }[] = [];
    const seenIds = new Set<string>();

    for (const item of list) {
      if (seenIds.has(item.id)) continue;
      seenIds.add(item.id);
      currentById.set(item.id, item);

      if (Object.hasOwn(secItemMap, item.id) && knownFilePaths.has(secItemMap[item.id])) {
        const assignedPath = secItemMap[item.id];
        let bucket = assignedExtraByFile.get(assignedPath);
        if (!bucket) {
          bucket = [];
          assignedExtraByFile.set(assignedPath, bucket);
        }
        bucket.push(item);
      } else {
        newItems.push(item);
      }
    }

    let effectiveNewItems = newItems;
    const unindexedBaseline = folder._baseline?.unindexedItemsJson?.[section];
    if (
      unindexedBaseline &&
      unindexedBaseline.length > 0 &&
      arraysEqual(
        unindexedBaseline,
        newItems.map((item) => JSON.stringify(serializeFolderItem(section, item))),
      )
    ) {
      effectiveNewItems = [];
    }

    let entries = nextSections[section];
    if (
      effectiveNewItems.length > 0 &&
      entries.every((e) => validateFolderGlob(e.path) !== undefined)
    ) {
      entries = defaultSectionEntries(section);
      nextSections[section] = entries;
    }

    const newTargetPath =
      effectiveNewItems.length > 0
        ? resolveFirstMatchedOrDefaultPath(section, entries, secFiles)
        : undefined;

    const existingFiles = secFiles.map((f) => {
      const orderedItems: { id: string }[] = [];
      const placedIds = new Set<string>();

      for (const id of f.itemIds) {
        if (
          !placedIds.has(id) &&
          Object.hasOwn(secItemMap, id) &&
          secItemMap[id] === f.path &&
          currentById.has(id)
        ) {
          orderedItems.push(currentById.get(id)!);
          placedIds.add(id);
        }
      }

      for (const item of assignedExtraByFile.get(f.path) ?? []) {
        if (!placedIds.has(item.id)) {
          orderedItems.push(item);
          placedIds.add(item.id);
        }
      }

      if (newTargetPath === f.path) {
        for (const item of effectiveNewItems) {
          if (!placedIds.has(item.id)) {
            orderedItems.push(item);
            placedIds.add(item.id);
          }
        }
      }

      return { file: f, orderedItems };
    });

    const createdFile =
      newTargetPath !== undefined && !knownFilePaths.has(newTargetPath)
        ? {
            path: newTargetPath,
            entryIndex: Math.max(
              0,
              entries.findIndex((e) => matchFolderGlob(e.path, newTargetPath)),
            ),
            items: effectiveNewItems,
          }
        : undefined;

    buckets.push({ section, entries, existingFiles, ...(createdFile ? { createdFile } : {}) });
  }

  return { nextSections, buckets };
}

/**
 * Plans the minimal file writes `{ path, text }[]` needed to save `project` into `folder`:
 * - existing items stay in their file in file order, with new items appended;
 * - new items go to the first file matched by their section's entries in order, or to the first entry's
 *   fallback path (`** /` removed, `*` -> `default`);
 * - emptied files are written as `[]\n` (never deleted);
 * - single-object files stay single with 1 item and become arrays when a 2nd item lands in them;
 * - data files are written only when their items changed and their new text differs from loaded text;
 * - `main.dclab.json` is written only when `name`, inline settings, or sections changed.
 */
export function planFolderSave(folder: ProjectFolder, project: Project): FolderWrite[] {
  const { nextSections, buckets } = planSectionBuckets(folder, project);
  const dataWrites: FolderWrite[] = [];

  for (const { section, existingFiles, createdFile } of buckets) {
    for (const { file: f, orderedItems } of existingFiles) {
      const serializedItems = orderedItems.map((item) => serializeFolderItem(section, item));
      const baselineJson =
        folder._baseline && Object.hasOwn(folder._baseline.fileItemsJson, f.path)
          ? folder._baseline.fileItemsJson[f.path]
          : undefined;
      if (baselineJson !== undefined) {
        const nextJson = serializedItems.map((item) => JSON.stringify(item));
        if (arraysEqual(baselineJson, nextJson)) continue;
      }

      const nextText = formatJson(formatDataFileValue(serializedItems, f.form));
      if (nextText !== f.text) {
        dataWrites.push({ path: f.path, text: nextText });
      }
    }

    if (createdFile) {
      const serializedNew = createdFile.items.map((item) => serializeFolderItem(section, item));
      dataWrites.push({
        path: createdFile.path,
        text: formatJson(serializedNew),
      });
    }
  }

  const writes: FolderWrite[] = [];
  const nextManifest = buildManifest(project, nextSections);
  const mb = folder._baseline?.manifest;
  const manifestChanged =
    mb === undefined
      ? true
      : !mb.onDisk ||
        project.name !== mb.name ||
        JSON.stringify(project.propertyDefs) !== mb.propertyDefsJson ||
        JSON.stringify(project.builtinProperties) !== mb.builtinPropertiesJson ||
        JSON.stringify(project.builtinProfiles) !== mb.builtinProfilesJson ||
        JSON.stringify(extractSections(nextSections)) !== mb.sectionsJson;

  if (manifestChanged) {
    const nextManifestText = formatJson(nextManifest);
    if (nextManifestText !== folder.manifestText) {
      writes.push({ path: PROJECT_FOLDER_ENTRY, text: nextManifestText });
    }
  }

  writes.push(...dataWrites);
  return writes;
}

/**
 * Converts a `Project` (such as a `dc-lab/project@1` file) into a project folder with
 * `<section>/default.json` and `<section>/*.json` entries per section, writing each non-empty
 * section's items to `<section>/default.json`.
 */
export function projectToFolder(project: Project): {
  folder: ProjectFolder;
  writes: FolderWrite[];
} {
  const sections: FolderSectionsMap = defaultSectionsMap();

  const manifest = buildManifest(project, sections);
  const manifestText = formatJson(manifest);
  const writes: FolderWrite[] = [{ path: PROJECT_FOLDER_ENTRY, text: manifestText }];
  const files: FolderMatchedFile[] = [];
  const itemFiles = emptyItemFiles();
  const fileItemsJson: Record<string, readonly string[]> = {};

  for (const section of FOLDER_SECTIONS) {
    const listKey = SECTION_TO_LIST_KEY[section];
    const list = project[listKey] as readonly { id: string }[];
    if (list.length === 0) continue;

    const path = `${section}/default.json`;
    const serializedItems = list.map((item) => serializeFolderItem(section, item));
    const text = formatJson(serializedItems);
    const itemIds = list.map((item) => item.id);

    writes.push({ path, text });
    files.push({
      path,
      section,
      entryIndex: 0,
      text,
      lastModified: 0,
      form: 'array',
      itemIds,
    });
    for (const id of itemIds) {
      itemFiles[section][id] = path;
    }
    fileItemsJson[path] = serializedItems.map((item) => JSON.stringify(item));
  }

  const folder: ProjectFolder = {
    manifest,
    manifestText,
    files,
    itemFiles,
    _baseline: {
      manifest: buildManifestBaseline(project, sections, true),
      fileItemsJson,
    },
  };

  return { folder, writes };
}

/**
 * Creates a brand-new empty project folder (`main.dclab.json` with `<section>/default.json` and
 * `<section>/*.json` per section, and no data files until sections become non-empty).
 */
export function newProjectFolder(name = 'Untitled project'): {
  project: Project;
  folder: ProjectFolder;
  writes: FolderWrite[];
} {
  const project = emptyProject(name);
  const { folder, writes } = projectToFolder(project);
  return { project, folder, writes };
}

/**
 * Pure helper that advances `folder` after `writes` from `planFolderSave(folder, project)` have been
 * flushed to disk, so subsequent `planFolderSave(updatedFolder, project)` yields 0 writes.
 */
export function applyFolderWrites(
  folder: ProjectFolder,
  project: Project,
  writes: readonly FolderWrite[],
  lastModifiedByPath: Readonly<Record<string, number>> = {},
): ProjectFolder {
  const writeMap = new Map<string, string>(writes.map((w) => [w.path, w.text]));
  const { nextSections, buckets } = planSectionBuckets(folder, project);

  const nextFiles: FolderMatchedFile[] = [];
  const nextItemFiles = emptyItemFiles();
  const nextFileItemsJson: Record<string, readonly string[]> = {};
  const nextUnindexedItemsJson: Record<FolderSection, readonly string[]> = {
    devices: [],
    optics: [],
    cables: [],
    rack_frames: [],
    racks: [],
    items: [],
    layouts: [],
    topologies: [],
  };

  for (const { section, existingFiles, createdFile } of buckets) {
    for (const { file: f, orderedItems } of existingFiles) {
      const itemIds = orderedItems.map((i) => i.id);
      for (const id of itemIds) nextItemFiles[section][id] = f.path;

      const writtenText = writeMap.get(f.path);
      const nextForm: FolderFileForm =
        writtenText !== undefined && (f.form === 'array' || orderedItems.length !== 1)
          ? 'array'
          : f.form;
      const nextLastModified = Object.hasOwn(lastModifiedByPath, f.path)
        ? lastModifiedByPath[f.path]
        : f.lastModified;

      nextFileItemsJson[f.path] = orderedItems.map((i) =>
        JSON.stringify(serializeFolderItem(section, i)),
      );
      nextFiles.push({
        path: f.path,
        section,
        entryIndex: f.entryIndex,
        text: writtenText ?? f.text,
        lastModified: nextLastModified,
        form: nextForm,
        itemIds,
      });
    }

    if (createdFile) {
      const itemIds = createdFile.items.map((i) => i.id);
      for (const id of itemIds) nextItemFiles[section][id] = createdFile.path;
      const writtenText =
        writeMap.get(createdFile.path) ??
        formatJson(createdFile.items.map((i) => serializeFolderItem(section, i)));
      const nextLastModified = Object.hasOwn(lastModifiedByPath, createdFile.path)
        ? lastModifiedByPath[createdFile.path]
        : 0;
      nextFileItemsJson[createdFile.path] = createdFile.items.map((i) =>
        JSON.stringify(serializeFolderItem(section, i)),
      );
      nextFiles.push({
        path: createdFile.path,
        section,
        entryIndex: createdFile.entryIndex,
        text: writtenText,
        lastModified: nextLastModified,
        form: 'array',
        itemIds,
      });
    }

    const list = project[SECTION_TO_LIST_KEY[section]] as readonly { id: string }[];
    nextUnindexedItemsJson[section] = list
      .filter((i) => !Object.hasOwn(nextItemFiles[section], i.id))
      .map((i) => JSON.stringify(serializeFolderItem(section, i)));
  }

  const nextManifest = buildManifest(project, nextSections);
  const nextManifestText = writeMap.get(PROJECT_FOLDER_ENTRY) ?? folder.manifestText;

  return {
    manifest: nextManifest,
    ...(nextManifestText !== undefined ? { manifestText: nextManifestText } : {}),
    files: nextFiles,
    itemFiles: nextItemFiles,
    _baseline: {
      manifest: buildManifestBaseline(project, nextSections, true),
      fileItemsJson: nextFileItemsJson,
      unindexedItemsJson: nextUnindexedItemsJson,
    },
  };
}

/**
 * Plans which existing project data files inside `dir` belong to an overwritten project folder
 * (matching either the existing `main.dclab.json` section globs or `nextManifest`'s effective
 * section globs) and which of them must be removed because `writes` does not rewrite them.
 */
export async function planFolderOverwrite(
  dir: ProjectDirectory,
  nextManifest: FolderSectionsMap,
  writes: readonly FolderWrite[],
): Promise<PlannedFolderOverwrite> {
  const uniquePaths = [...new Set(await dir.list())];
  const candidatePaths = uniquePaths.filter(
    (p) => isValidFolderDataPath(p) && !p.split('/').includes('.git'),
  );
  if (candidatePaths.length === 0) {
    return { matchedPaths: [], removePaths: [] };
  }

  const globs = new Set<string>();

  if (uniquePaths.includes(PROJECT_FOLDER_ENTRY)) {
    try {
      const existingManifestRead = await dir.read(PROJECT_FOLDER_ENTRY);
      const parsed = JSON.parse(existingManifestRead.text) as unknown;
      if (isPlainObject(parsed) && parsed.schema === PROJECT_FOLDER_SCHEMA) {
        for (const section of FOLDER_SECTIONS) {
          const rawEntries = parsed[section];
          if (!Array.isArray(rawEntries)) continue;
          for (const rawEntry of rawEntries) {
            if (
              isPlainObject(rawEntry) &&
              typeof rawEntry.schema === 'string' &&
              typeof rawEntry.path === 'string' &&
              SECTION_ALLOWED_SCHEMAS[section].includes(rawEntry.schema) &&
              validateFolderGlob(rawEntry.path) === undefined
            ) {
              globs.add(rawEntry.path);
            }
          }
        }
      }
    } catch {
      // Unreadable or malformed existing manifest: fall through to `nextManifest` globs.
    }
  }

  for (const section of FOLDER_SECTIONS) {
    const rawEntries = nextManifest[section];
    const effectiveEntries = rawEntries.every((e) => validateFolderGlob(e.path) !== undefined)
      ? defaultSectionEntries(section)
      : rawEntries;
    for (const entry of effectiveEntries) {
      if (validateFolderGlob(entry.path) === undefined) {
        globs.add(entry.path);
      }
    }
  }

  const patterns = [...globs];
  const matchedPaths = candidatePaths
    .filter((path) => patterns.some((pattern) => matchFolderGlob(pattern, path)))
    .sort(compareFolderPaths);
  const writtenPaths = new Set(writes.map((w) => w.path));
  const removePaths = matchedPaths.filter((path) => !writtenPaths.has(path));

  return { matchedPaths, removePaths };
}
