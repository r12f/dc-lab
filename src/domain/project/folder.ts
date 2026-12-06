import { DESIGN_SCHEMA, LEGACY_DESIGN_SCHEMA } from '../design/types';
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
import { parseYaml } from '../topo/yaml';
import { parseYamlData, stringifyYamlData } from '../yaml';
import {
  compareFolderPaths,
  defaultPathForGlob,
  directoryForGlob,
  isProjectFolderEntry,
  isValidFolderDataPath,
  matchFolderGlob,
  matchGlobPaths,
  PROJECT_FOLDER_ENTRIES,
  PROJECT_FOLDER_ENTRY,
  PROJECT_FOLDER_ENTRY_JSON,
  PROJECT_FOLDER_ENTRY_YAML,
  validateFolderGlob,
} from './glob';
import { pruneProjectPropertyValues } from './property-cleanup';
import { humanizePropertyId, inferPropertyType, normalizeProjectWithReport } from './serializer';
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
  directoryForGlob,
  isProjectFolderEntry,
  isValidFolderDataPath,
  matchFolderGlob,
  matchGlobPaths,
  PROJECT_FOLDER_ENTRIES,
  PROJECT_FOLDER_ENTRY,
  PROJECT_FOLDER_ENTRY_JSON,
  PROJECT_FOLDER_ENTRY_YAML,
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

export const PER_DESIGN_SECTIONS = ['racks', 'layouts', 'topologies'] as const;

export type PerDesignSection = (typeof PER_DESIGN_SECTIONS)[number];

const PER_DESIGN_SECTION_SET: ReadonlySet<FolderSection> = new Set(PER_DESIGN_SECTIONS);

export function isPerDesignSection(section: FolderSection): section is PerDesignSection {
  return PER_DESIGN_SECTION_SET.has(section);
}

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

export type FolderFileFormat = 'yaml' | 'json';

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
  readonly builtinProfiles?: Record<string, BuiltinProfiles>;
}

/**
 * On-disk form of a matched data file:
 * - `items`: `{ schema, items: [...] }` multi-item file (items carry no `schema`);
 * - `design`: single per-design file (`racks`, `layouts`) with `schema` at top and `id` = file stem;
 * - `topology`: raw topology YAML DSL file (`topologies`) with `id` = file stem;
 * - `single`: legacy bare-item file (multi-item section) or legacy JSON-wrapped single topology;
 * - `array`: legacy array-of-items file (multi-item or legacy multi-design section).
 */
export type FolderFileForm = 'items' | 'design' | 'topology' | 'single' | 'array';

export interface FolderMatchedFile {
  readonly path: string;
  readonly section: FolderSection;
  readonly entryIndex: number;
  readonly text: string;
  readonly lastModified: number;
  readonly format: FolderFileFormat;
  readonly form: FolderFileForm;
  readonly itemIds: readonly string[];
}

export interface FolderUnreadableFile {
  readonly path: string;
  readonly section: FolderSection;
  readonly entryIndex: number;
  readonly lastModified?: number;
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
  /** Manifest entry file path (`main.dclab.yaml` or `main.dclab.json`). */
  readonly entryPath: string;
  readonly manifest: FolderManifest;
  readonly manifestText?: string;
  readonly files: readonly FolderMatchedFile[];
  /** Matched data files on disk that failed to load during `loadProjectFolder`. */
  readonly unreadableFiles?: readonly FolderUnreadableFile[];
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
  | 'duplicate-manifest'
  | 'invalid-json'
  | 'invalid-yaml'
  | 'invalid-manifest'
  | 'unknown-section'
  | 'invalid-glob'
  | 'invalid-data-file'
  | 'schema-mismatch'
  | 'missing-id'
  | 'id-mismatch'
  | 'duplicate-id'
  | 'unknown-device';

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

export interface FolderSavePlan {
  readonly writes: FolderWrite[];
  readonly deletes: string[];
}

export interface PlannedFolderOverwrite {
  /** Existing candidate data files in `dir` matched by the prior entry manifest or `nextManifest`. */
  readonly matchedPaths: readonly string[];
  /** Existing matched data files (or superseded entry file) in `dir` not rewritten by `writes` that must be removed on overwrite. */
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

function parseFileFormat(path: string): { readonly format: FolderFileFormat; readonly extLen: number } | undefined {
  const lower = path.toLowerCase();
  if (lower.endsWith('.yaml')) return { format: 'yaml', extLen: 5 };
  if (lower.endsWith('.yml')) return { format: 'yaml', extLen: 4 };
  if (lower.endsWith('.json')) return { format: 'json', extLen: 5 };
  return undefined;
}

export function defaultFormatForSection(section: FolderSection): FolderFileFormat {
  return section === 'topologies' ? 'yaml' : 'json';
}

function formatForPath(path: string, fallback: FolderFileFormat = 'json'): FolderFileFormat {
  return parseFileFormat(path)?.format ?? fallback;
}

function fileStemOf(path: string, extLen: number): string {
  const slash = path.lastIndexOf('/');
  const base = slash >= 0 ? path.slice(slash + 1) : path;
  return extLen > 0 ? base.slice(0, -extLen) : base;
}

function formatJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function formatDocument(value: unknown, format: FolderFileFormat): string {
  return format === 'json' ? formatJson(value) : stringifyYamlData(value);
}

function parseDocumentByFormat(
  text: string,
  format: FolderFileFormat,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly kind: 'invalid-json' | 'invalid-yaml'; readonly error: string } {
  try {
    return {
      ok: true,
      value: format === 'json' ? JSON.parse(text) : parseYamlData(text),
    };
  } catch (err) {
    return {
      ok: false,
      kind: format === 'json' ? 'invalid-json' : 'invalid-yaml',
      error: errorMessage(err),
    };
  }
}

export function defaultSectionEntries(section: FolderSection): FolderSectionEntry[] {
  const schema = SECTION_SCHEMAS[section];
  const ext = defaultFormatForSection(section);
  if (isPerDesignSection(section)) {
    return [{ schema, path: `${section}/*.${ext}` }];
  }
  return [
    { schema, path: `${section}/default.${ext}` },
    { schema, path: `${section}/*.${ext}` },
  ];
}

function fallbackOverwriteSectionEntries(section: FolderSection): FolderSectionEntry[] {
  const schema = SECTION_SCHEMAS[section];
  return [
    { schema, path: `${section}/default.json` },
    { schema, path: `${section}/*.json` },
    { schema, path: `${section}/default.yaml` },
    { schema, path: `${section}/*.yaml` },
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
  const hasBuiltinProfiles = Object.keys(project.builtinProfiles).length > 0;
  return {
    schema: PROJECT_FOLDER_SCHEMA,
    name: project.name,
    propertyDefs: project.propertyDefs,
    builtinProperties: project.builtinProperties,
    ...(hasBuiltinProfiles ? { builtinProfiles: project.builtinProfiles } : {}),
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

function emptyFolder(manifestText?: string, entryPath: string = PROJECT_FOLDER_ENTRY): ProjectFolder {
  const proj = emptyProject();
  const sections = defaultSectionsMap();
  const manifest = buildManifest(proj, sections);
  return {
    entryPath,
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

const FATAL_MANIFEST_PROBLEM_KINDS: ReadonlySet<FolderProblemKind> = new Set([
  'missing-manifest',
  'duplicate-manifest',
  'invalid-json',
  'invalid-yaml',
  'invalid-manifest',
  'unknown-section',
  'invalid-glob',
  'schema-mismatch',
]);

/** True when `problems` includes any fatal manifest problem on `main.dclab.yaml` or `main.dclab.json`. */
export function hasManifestProblem(problems: readonly FolderProblem[]): boolean {
  return problems.some((p) => isProjectFolderEntry(p.file) && FATAL_MANIFEST_PROBLEM_KINDS.has(p.kind));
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

function stripItemSchema(obj: Record<string, unknown>): Record<string, unknown> {
  if (!('schema' in obj)) return obj;
  const { schema: _s, ...rest } = obj;
  void _s;
  return rest;
}

function serializeMultiItemDocument(
  section: FolderSection,
  items: readonly { id: string }[],
): Record<string, unknown> {
  return {
    schema: SECTION_SCHEMAS[section],
    items: items.map((item) => stripItemSchema(serializeFolderItem(section, item))),
  };
}

function serializePerDesignDocument(
  section: 'racks' | 'layouts',
  item: { id: string },
): Record<string, unknown> {
  const obj = serializeFolderItem(section, item);
  const { schema: _s, id: _id, ...rest } = obj;
  void _s;
  void _id;
  return { schema: SECTION_SCHEMAS[section], ...rest };
}

function serializeTopologySource(item: { id: string }): string {
  return normalizeTopology(item as Topology).source;
}

function baselineKeyForItem(section: FolderSection, item: { id: string }): string {
  if (section === 'topologies') {
    return serializeTopologySource(item);
  }
  if (section === 'racks' || section === 'layouts') {
    return JSON.stringify(serializePerDesignDocument(section, item));
  }
  return JSON.stringify(serializeFolderItem(section, item));
}

function isNativePerDesignFile(file: FolderMatchedFile): boolean {
  if (file.section === 'topologies') return file.form === 'topology';
  if (file.section === 'racks' || file.section === 'layouts') return file.form === 'design';
  return false;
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

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function parseTopologyYamlDocument(
  text: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: string } {
  try {
    return { ok: true, value: parseYamlData(text) };
  } catch (dataErr) {
    try {
      return { ok: true, value: parseYaml(text) };
    } catch {
      return { ok: false, error: errorMessage(dataErr) };
    }
  }
}

/**
 * Loads a project folder (`main.dclab.yaml` or `main.dclab.json` + glob-matched data files) over `dir`.
 * Returns `{ project, folder, problems }` with the same normalization as `normalizeProject`.
 */
export async function loadProjectFolder(dir: ProjectDirectory): Promise<LoadedProjectFolder> {
  const problems: FolderProblem[] = [];
  const listedPaths = await dir.list();
  const uniquePaths = [...new Set(listedPaths)];

  const hasYamlEntry = uniquePaths.includes(PROJECT_FOLDER_ENTRY_YAML);
  const hasJsonEntry = uniquePaths.includes(PROJECT_FOLDER_ENTRY_JSON);

  if (hasYamlEntry && hasJsonEntry) {
    problems.push({
      kind: 'duplicate-manifest',
      file: PROJECT_FOLDER_ENTRY_YAML,
      firstFile: PROJECT_FOLDER_ENTRY_JSON,
      message: `Both ${PROJECT_FOLDER_ENTRY_YAML} and ${PROJECT_FOLDER_ENTRY_JSON} are present; keep only one entry file`,
    });
    return { project: emptyProject(), folder: emptyFolder(), problems };
  }

  if (!hasYamlEntry && !hasJsonEntry) {
    problems.push({
      kind: 'missing-manifest',
      file: PROJECT_FOLDER_ENTRY,
      message: `${PROJECT_FOLDER_ENTRY}: entry file not found`,
    });
    return { project: emptyProject(), folder: emptyFolder(), problems };
  }

  const entryPath = hasYamlEntry ? PROJECT_FOLDER_ENTRY_YAML : PROJECT_FOLDER_ENTRY_JSON;
  const entryFormat: FolderFileFormat = hasYamlEntry ? 'yaml' : 'json';

  let manifestRead: FolderFileRead;
  try {
    manifestRead = await dir.read(entryPath);
  } catch (err) {
    problems.push({
      kind: 'missing-manifest',
      file: entryPath,
      message: `${entryPath}: failed to read entry file (${errorMessage(err)})`,
    });
    return { project: emptyProject(), folder: emptyFolder(undefined, entryPath), problems };
  }

  const parsedManifest = parseDocumentByFormat(manifestRead.text, entryFormat);
  if (!parsedManifest.ok) {
    problems.push({
      kind: parsedManifest.kind,
      file: entryPath,
      message: `${entryPath}: invalid ${entryFormat.toUpperCase()} (${parsedManifest.error})`,
    });
    return { project: emptyProject(), folder: emptyFolder(manifestRead.text, entryPath), problems };
  }

  const parsedManifestRaw = parsedManifest.value;
  if (!isPlainObject(parsedManifestRaw)) {
    problems.push({
      kind: 'invalid-manifest',
      file: entryPath,
      message: `${entryPath}: expected an object`,
    });
    return { project: emptyProject(), folder: emptyFolder(manifestRead.text, entryPath), problems };
  }

  if (parsedManifestRaw.schema !== PROJECT_FOLDER_SCHEMA) {
    problems.push({
      kind: 'schema-mismatch',
      file: entryPath,
      message: `${entryPath}: expected schema "${PROJECT_FOLDER_SCHEMA}", got "${String(parsedManifestRaw.schema)}"`,
    });
    return { project: emptyProject(), folder: emptyFolder(manifestRead.text, entryPath), problems };
  }

  if (parsedManifestRaw.name !== undefined && typeof parsedManifestRaw.name !== 'string') {
    problems.push({
      kind: 'invalid-manifest',
      file: entryPath,
      message: `${entryPath}: "name" must be a string`,
    });
  }

  let validPropertyDefs: Record<string, unknown>[] | undefined;
  if (parsedManifestRaw.propertyDefs !== undefined) {
    if (!Array.isArray(parsedManifestRaw.propertyDefs)) {
      problems.push({
        kind: 'invalid-manifest',
        file: entryPath,
        message: `${entryPath}: "propertyDefs" must be an array`,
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
            file: entryPath,
            message: `${entryPath}: invalid entry in "propertyDefs"`,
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
        file: entryPath,
        message: `${entryPath}: "builtinProperties" must be an object`,
      });
    } else {
      validBuiltinProperties = {};
      for (const [itemId, rawProps] of Object.entries(parsedManifestRaw.builtinProperties)) {
        if (!isPlainObject(rawProps)) {
          problems.push({
            kind: 'invalid-manifest',
            file: entryPath,
            message: `${entryPath}: "builtinProperties.${itemId}" must be an object`,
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
        file: entryPath,
        message: `${entryPath}: "builtinProfiles" must be an object`,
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
            file: entryPath,
            message: `${entryPath}: "builtinProfiles.${itemId}" must be a valid profile object`,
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
        file: entryPath,
        message: `${entryPath}: unknown section "${key}"`,
      });
      continue;
    }
    sectionOrder.push(key);
    seenSections.add(key);

    const rawEntries = parsedManifestRaw[key];
    if (!Array.isArray(rawEntries)) {
      problems.push({
        kind: 'invalid-manifest',
        file: entryPath,
        message: `${entryPath}: section "${key}" must be an array of { schema, path } entries`,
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
          file: entryPath,
          message: `${entryPath}: invalid entry in section "${key}" (expected { schema, path })`,
        });
        continue;
      }
      if (!SECTION_ALLOWED_SCHEMAS[key].includes(rawEntry.schema)) {
        problems.push({
          kind: 'schema-mismatch',
          file: entryPath,
          message: `${entryPath}: entry schema "${rawEntry.schema}" does not match section "${key}"`,
        });
        continue;
      }
      const globProblem = validateFolderGlob(rawEntry.path);
      if (globProblem !== undefined) {
        problems.push({
          kind: 'invalid-glob',
          file: entryPath,
          message: `${entryPath}: invalid glob "${rawEntry.path}" in section "${key}" (${globProblem})`,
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
  const claimedPaths = new Set<string>(PROJECT_FOLDER_ENTRIES);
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
    format: FolderFileFormat;
    form: FolderFileForm;
    itemIds: string[];
    hasEmbeddedFields: boolean;
  }

  const pendingFiles: PendingFile[] = [];
  const pendingFileByPath = new Map<string, PendingFile>();
  const unreadableFiles: FolderUnreadableFile[] = [];
  const embeddedBundles: EmbeddedCatalogBundle[] = [];
  const seenIdBySection = new Map<FolderSection, Map<string, string>>(
    FOLDER_SECTIONS.map((s) => [s, new Map<string, string>()]),
  );

  const registerLoadedItem = (
    section: FolderSection,
    listKey: ProjectListKey,
    filePath: string,
    pending: PendingFile,
    seenIds: Map<string, string>,
    rawItem: Record<string, unknown>,
    itemId: string,
    effectiveSchema: string,
  ): void => {
    const firstFile = seenIds.get(itemId);
    if (firstFile !== undefined) {
      problems.push({
        kind: 'duplicate-id',
        file: filePath,
        firstFile,
        message:
          firstFile === filePath
            ? `Duplicate id "${itemId}" within ${filePath}`
            : `Duplicate id "${itemId}" in ${filePath} (already defined in ${firstFile})`,
      });
      return;
    }
    seenIds.set(itemId, filePath);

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
      const { variants: _ev, propertyDefs: _epd, schema: _prevS, ...restRawItem } = rawItem;
      void _ev;
      void _epd;
      void _prevS;
      migratedSchemaItem = { schema: effectiveSchema, ...restRawItem, id: itemId };
    } else if (section === 'racks') {
      const { schema: _prevS, id: _prevId, ...restRawItem } = rawItem;
      void _prevS;
      void _prevId;
      migratedSchemaItem = {
        schema: effectiveSchema === LEGACY_DESIGN_SCHEMA ? DESIGN_SCHEMA : effectiveSchema,
        id: itemId,
        ...restRawItem,
      };
    } else if (section === 'layouts') {
      const { schema: _prevS, id: _prevId, ...restRawItem } = rawItem;
      void _prevS;
      void _prevId;
      migratedSchemaItem = { schema: effectiveSchema, id: itemId, ...restRawItem };
    } else if (section === 'topologies') {
      migratedSchemaItem = { ...rawItem, id: itemId };
    } else {
      const { schema: _prevS, ...restRawItem } = rawItem;
      void _prevS;
      migratedSchemaItem = { schema: effectiveSchema, ...restRawItem, id: itemId };
    }

    if (hasEmbeddedFields && catalogTarget !== undefined) {
      embeddedBundles.push({
        target: catalogTarget,
        itemId,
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
  };

  const addPendingFile = (
    filePath: string,
    section: FolderSection,
    entryIndex: number,
    fileRead: FolderFileRead,
    format: FolderFileFormat,
    form: FolderFileForm,
  ): PendingFile => {
    const pending: PendingFile = {
      path: filePath,
      section,
      entryIndex,
      text: fileRead.text,
      lastModified: fileRead.lastModified,
      format,
      form,
      itemIds: [],
      hasEmbeddedFields: false,
    };
    pendingFiles.push(pending);
    pendingFileByPath.set(filePath, pending);
    return pending;
  };

  const loadItemArray = (
    section: FolderSection,
    listKey: ProjectListKey,
    entrySchema: string,
    filePath: string,
    pending: PendingFile,
    seenIds: Map<string, string>,
    rawItems: readonly unknown[],
    inheritedFileSchema?: string,
  ): void => {
    for (const rawItem of rawItems) {
      if (!isPlainObject(rawItem)) {
        problems.push({
          kind: 'invalid-data-file',
          file: filePath,
          message: `${filePath}: item must be an object`,
        });
        continue;
      }
      if (inheritedFileSchema !== undefined) {
        if (rawItem.schema !== undefined && !itemMatchesEntrySchema(section, entrySchema, rawItem.schema)) {
          problems.push({
            kind: 'schema-mismatch',
            file: filePath,
            message: `${filePath}: item schema "${String(rawItem.schema)}" does not match entry schema "${entrySchema}"`,
          });
          continue;
        }
      } else if (!itemMatchesEntrySchema(section, entrySchema, rawItem.schema)) {
        problems.push({
          kind: 'schema-mismatch',
          file: filePath,
          message: `${filePath}: item schema "${String(rawItem.schema)}" does not match entry schema "${entrySchema}"`,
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
      const effectiveSchema =
        typeof rawItem.schema === 'string' ? rawItem.schema : (inheritedFileSchema as string);
      registerLoadedItem(section, listKey, filePath, pending, seenIds, rawItem, rawId, effectiveSchema);
    }
  };

  for (const section of sectionOrder) {
    const entries = sections[section];
    const seenIds = seenIdBySection.get(section)!;
    const listKey = SECTION_TO_LIST_KEY[section];

    for (let entryIndex = 0; entryIndex < entries.length; entryIndex += 1) {
      const entry = entries[entryIndex];
      const unclaimed = candidatePaths.filter((p) => !claimedPaths.has(p));
      const matched = matchGlobPaths(entry.path, unclaimed);
      for (const p of matched) claimedPaths.add(p);

      const fileReadsByPath = new Map<string, FolderFileRead>();
      for (const filePath of matched) {
        const fmt = parseFileFormat(filePath);
        if (!fmt) {
          problems.push({
            kind: 'invalid-data-file',
            file: filePath,
            message: `${filePath}: unsupported file format (expected .yaml, .yml, or .json)`,
          });
          continue;
        }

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
        fileReadsByPath.set(filePath, fileRead);

        const stem = fileStemOf(filePath, fmt.extLen);

        if (section === 'topologies') {
          if (fmt.format === 'yaml') {
            const parsed = parseTopologyYamlDocument(fileRead.text);
            if (!parsed.ok) {
              problems.push({
                kind: 'invalid-yaml',
                file: filePath,
                message: `${filePath}: invalid YAML (${parsed.error})`,
              });
              continue;
            }
            const doc = parsed.value;
            if (Array.isArray(doc)) {
              const pending = addPendingFile(filePath, section, entryIndex, fileRead, fmt.format, 'array');
              loadItemArray(section, listKey, entry.schema, filePath, pending, seenIds, doc);
              continue;
            }

            if (!isPlainObject(doc)) {
              problems.push({
                kind: 'invalid-data-file',
                file: filePath,
                message: `${filePath}: expected a topology YAML document`,
              });
              continue;
            }

            // Rare legacy YAML-wrapped topology object `{ schema, id, source }`
            if (
              typeof doc.source === 'string' &&
              !('device_set_groups' in doc) &&
              !('topo' in doc)
            ) {
              if (!itemMatchesEntrySchema(section, entry.schema, doc.schema)) {
                problems.push({
                  kind: 'schema-mismatch',
                  file: filePath,
                  message: `${filePath}: file schema "${String(doc.schema)}" does not match entry schema "${entry.schema}"`,
                });
                continue;
              }
              const itemId = typeof doc.id === 'string' && doc.id.length > 0 ? doc.id : doc.id === undefined ? stem : '';
              if (itemId.length === 0) {
                problems.push({
                  kind: 'missing-id',
                  file: filePath,
                  message: `${filePath}: item is missing a non-empty string "id"`,
                });
                continue;
              }
              const pending = addPendingFile(filePath, section, entryIndex, fileRead, fmt.format, 'single');
              registerLoadedItem(section, listKey, filePath, pending, seenIds, doc, itemId, doc.schema as string);
              continue;
            }

            // Native topology DSL file: id = file stem, source = file text
            if (!itemMatchesEntrySchema(section, entry.schema, doc.schema)) {
              problems.push({
                kind: 'schema-mismatch',
                file: filePath,
                message: `${filePath}: file schema "${String(doc.schema)}" does not match entry schema "${entry.schema}"`,
              });
              continue;
            }
            if (stem.length === 0) {
              problems.push({
                kind: 'missing-id',
                file: filePath,
                message: `${filePath}: file name stem is empty`,
              });
              continue;
            }
            if (doc.id !== undefined && (typeof doc.id !== 'string' || doc.id !== stem)) {
              problems.push({
                kind: 'id-mismatch',
                file: filePath,
                message: `${filePath}: item id "${String(doc.id)}" does not match file name "${stem}"`,
              });
              continue;
            }
            const firstFile = seenIds.get(stem);
            if (firstFile !== undefined) {
              problems.push({
                kind: 'duplicate-id',
                file: filePath,
                firstFile,
                message: `Duplicate id "${stem}" in ${filePath} (already defined in ${firstFile})`,
              });
              continue;
            }
            seenIds.set(stem, filePath);
            addPendingFile(filePath, section, entryIndex, fileRead, fmt.format, 'topology');
            const topoItem: Record<string, unknown> = { id: stem, source: fileRead.text };
            (topoItem as Record<symbol, SourceTag>)[SOURCE_TAG] = { section, filePath };
            rawLists.topologies.push(topoItem);
            continue;
          }

          // Legacy JSON-wrapped topology file (`.json`)
          const parsed = parseDocumentByFormat(fileRead.text, 'json');
          if (!parsed.ok) {
            problems.push({
              kind: parsed.kind,
              file: filePath,
              message: `${filePath}: invalid JSON (${parsed.error})`,
            });
            continue;
          }
          const parsedData = parsed.value;
          if (Array.isArray(parsedData)) {
            const pending = addPendingFile(filePath, section, entryIndex, fileRead, 'json', 'array');
            loadItemArray(section, listKey, entry.schema, filePath, pending, seenIds, parsedData);
            continue;
          }
          if (isPlainObject(parsedData) && Array.isArray(parsedData.items)) {
            if (!itemMatchesEntrySchema(section, entry.schema, parsedData.schema)) {
              problems.push({
                kind: 'schema-mismatch',
                file: filePath,
                message: `${filePath}: file schema "${String(parsedData.schema)}" does not match entry schema "${entry.schema}"`,
              });
              continue;
            }
            const pending = addPendingFile(filePath, section, entryIndex, fileRead, 'json', 'array');
            loadItemArray(section, listKey, entry.schema, filePath, pending, seenIds, parsedData.items, parsedData.schema as string);
            continue;
          }
          if (isPlainObject(parsedData)) {
            if (!itemMatchesEntrySchema(section, entry.schema, parsedData.schema)) {
              problems.push({
                kind: 'schema-mismatch',
                file: filePath,
                message: `${filePath}: file schema "${String(parsedData.schema)}" does not match entry schema "${entry.schema}"`,
              });
              continue;
            }
            const itemId =
              typeof parsedData.id === 'string' && parsedData.id.length > 0
                ? parsedData.id
                : parsedData.id === undefined
                  ? stem
                  : '';
            if (itemId.length === 0) {
              problems.push({
                kind: 'missing-id',
                file: filePath,
                message: `${filePath}: item is missing a non-empty string "id"`,
              });
              continue;
            }
            const pending = addPendingFile(filePath, section, entryIndex, fileRead, 'json', 'single');
            registerLoadedItem(section, listKey, filePath, pending, seenIds, parsedData, itemId, parsedData.schema as string);
            continue;
          }

          problems.push({
            kind: 'invalid-data-file',
            file: filePath,
            message: `${filePath}: expected a topology object or array of topologies`,
          });
          continue;
        }

        // Non-topology sections: parse by format (`.json` vs `.yaml`/`.yml`)
        const parsed = parseDocumentByFormat(fileRead.text, fmt.format);
        if (!parsed.ok) {
          problems.push({
            kind: parsed.kind,
            file: filePath,
            message: `${filePath}: invalid ${fmt.format.toUpperCase()} (${parsed.error})`,
          });
          continue;
        }
        const parsedData = parsed.value;

        if (isPerDesignSection(section)) {
          // `racks` and `layouts`
          if (Array.isArray(parsedData)) {
            const pending = addPendingFile(filePath, section, entryIndex, fileRead, fmt.format, 'array');
            loadItemArray(section, listKey, entry.schema, filePath, pending, seenIds, parsedData);
            continue;
          }
          if (isPlainObject(parsedData) && Array.isArray(parsedData.items)) {
            if (!itemMatchesEntrySchema(section, entry.schema, parsedData.schema)) {
              problems.push({
                kind: 'schema-mismatch',
                file: filePath,
                message: `${filePath}: file schema "${String(parsedData.schema)}" does not match entry schema "${entry.schema}"`,
              });
              continue;
            }
            const pending = addPendingFile(filePath, section, entryIndex, fileRead, fmt.format, 'array');
            loadItemArray(section, listKey, entry.schema, filePath, pending, seenIds, parsedData.items, parsedData.schema as string);
            continue;
          }
          if (isPlainObject(parsedData)) {
            if (!itemMatchesEntrySchema(section, entry.schema, parsedData.schema)) {
              problems.push({
                kind: 'schema-mismatch',
                file: filePath,
                message: `${filePath}: file schema "${String(parsedData.schema)}" does not match entry schema "${entry.schema}"`,
              });
              continue;
            }
            if (stem.length === 0) {
              problems.push({
                kind: 'missing-id',
                file: filePath,
                message: `${filePath}: file name stem is empty`,
              });
              continue;
            }
            if (parsedData.id !== undefined && (typeof parsedData.id !== 'string' || parsedData.id !== stem)) {
              problems.push({
                kind: 'id-mismatch',
                file: filePath,
                message: `${filePath}: item id "${String(parsedData.id)}" does not match file name "${stem}"`,
              });
              continue;
            }
            const firstFile = seenIds.get(stem);
            if (firstFile !== undefined) {
              problems.push({
                kind: 'duplicate-id',
                file: filePath,
                firstFile,
                message: `Duplicate id "${stem}" in ${filePath} (already defined in ${firstFile})`,
              });
              continue;
            }
            const pending = addPendingFile(filePath, section, entryIndex, fileRead, fmt.format, 'design');
            registerLoadedItem(section, listKey, filePath, pending, seenIds, parsedData, stem, parsedData.schema as string);
            continue;
          }

          problems.push({
            kind: 'invalid-data-file',
            file: filePath,
            message: `${filePath}: expected a design object or array of designs`,
          });
          continue;
        }

        // Multi-item sections (`devices`, `optics`, `cables`, `rack_frames`, `items`)
        if (isPlainObject(parsedData) && 'items' in parsedData && !('id' in parsedData)) {
          if (!Array.isArray(parsedData.items)) {
            problems.push({
              kind: 'invalid-data-file',
              file: filePath,
              message: `${filePath}: "items" must be an array`,
            });
            continue;
          }
          if (!itemMatchesEntrySchema(section, entry.schema, parsedData.schema)) {
            problems.push({
              kind: 'schema-mismatch',
              file: filePath,
              message: `${filePath}: file schema "${String(parsedData.schema)}" does not match entry schema "${entry.schema}"`,
            });
            continue;
          }
          const pending = addPendingFile(filePath, section, entryIndex, fileRead, fmt.format, 'items');
          loadItemArray(section, listKey, entry.schema, filePath, pending, seenIds, parsedData.items, parsedData.schema as string);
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
            message: `${filePath}: expected { schema, items }, an item object, or an array of items`,
          });
          continue;
        }

        const pending = addPendingFile(filePath, section, entryIndex, fileRead, fmt.format, form);
        loadItemArray(section, listKey, entry.schema, filePath, pending, seenIds, rawItems);
      }

      for (const filePath of matched) {
        if (!pendingFileByPath.has(filePath)) {
          const read = fileReadsByPath.get(filePath);
          unreadableFiles.push({
            path: filePath,
            section,
            entryIndex,
            ...(read !== undefined ? { lastModified: read.lastModified } : {}),
          });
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

  const { project: normalized, migration } = normalizeProjectWithReport(rawProject);
  for (const deviceId of migration.droppedProfileDeviceIds) {
    problems.push({
      kind: 'unknown-device',
      file: entryPath,
      message: `${entryPath}: dropped "builtinProfiles.${deviceId}" because device "${deviceId}" is not in the project`,
    });
  }
  for (const deviceId of migration.droppedPropertyDeviceIds) {
    problems.push({
      kind: 'unknown-device',
      file: entryPath,
      message: `${entryPath}: dropped "builtinProperties" for unknown device "${deviceId}"`,
    });
  }
  const mergedProfileDeviceIdSet = new Set(migration.mergedProfileDeviceIds);
  const mergedPropertyVariantIdSet = new Set(
    migration.mergedPropertyDeviceIds.map((id) => genericVariantId(id)),
  );
  const migratedBuiltinDevices =
    migration.mergedProfileDeviceIds.length > 0 ||
    migration.mergedPropertyDeviceIds.length > 0 ||
    migration.droppedProfileDeviceIds.length > 0 ||
    migration.droppedPropertyDeviceIds.length > 0;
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
        unindexedItemsJson[section].push(baselineKeyForItem(section, cleanItem as { id: string }));
      }
      byId.set(id, cleanItem as { id: string });
      cleanList.push(cleanItem);
    }

    (normalized[listKey] as unknown[]) = cleanList;
  }

  const fileItemsJson: Record<string, readonly string[]> = {};
  const files: FolderMatchedFile[] = pendingFiles.map((pf) => {
    const byId = normalizedItemBySecAndId.get(pf.section)!;
    const matchedFile: FolderMatchedFile = {
      path: pf.path,
      section: pf.section,
      entryIndex: pf.entryIndex,
      text: pf.text,
      lastModified: pf.lastModified,
      format: pf.format,
      form: pf.form,
      itemIds: pf.itemIds,
    };
    const isLegacyPerDesign = isPerDesignSection(pf.section) && !isNativePerDesignFile(matchedFile);
    const hasMergedLegacyDevice =
      (pf.section === 'devices' && pf.itemIds.some((id) => mergedProfileDeviceIdSet.has(id))) ||
      (pf.section === 'items' && pf.itemIds.some((id) => mergedPropertyVariantIdSet.has(id)));
    if (!pf.hasEmbeddedFields && !isLegacyPerDesign && !hasMergedLegacyDevice) {
      fileItemsJson[pf.path] = pf.itemIds.map((id) =>
        baselineKeyForItem(pf.section, byId.get(id)!),
      );
    }
    return matchedFile;
  });

  const manifestBaselineDefs =
    embeddedBundles.length === 0
      ? normalized.propertyDefs
      : pruneProjectPropertyValues({ ...emptyProject(), propertyDefs: manifestOnlyDefs }).propertyDefs;

  const manifest = buildManifest(normalized, sections);
  const folder: ProjectFolder = {
    entryPath,
    manifest,
    manifestText: manifestRead.text,
    files,
    ...(unreadableFiles.length > 0 ? { unreadableFiles } : {}),
    itemFiles,
    _baseline: {
      manifest: buildManifestBaseline(
        {
          ...normalized,
          propertyDefs: manifestBaselineDefs,
          ...(migratedBuiltinDevices
            ? {
                builtinProperties: (validBuiltinProperties ?? {}) as Project['builtinProperties'],
                builtinProfiles: (validBuiltinProfiles ?? {}) as unknown as Project['builtinProfiles'],
              }
            : {}),
        },
        sections,
        true,
      ),
      fileItemsJson,
      unindexedItemsJson,
    },
  };

  return { project: normalized, folder, problems };
}

function collectBlockedPaths(folder: ProjectFolder): ReadonlySet<string> {
  const blocked = new Set<string>();
  for (const f of folder.files) blocked.add(f.path);
  for (const u of folder.unreadableFiles ?? []) blocked.add(u.path);
  return blocked;
}

function resolveFirstMatchedOrDefaultPath(
  section: FolderSection,
  entries: readonly FolderSectionEntry[],
  sectionFiles: readonly FolderMatchedFile[],
  blockedPaths: ReadonlySet<string>,
): string {
  const knownPaths = sectionFiles.map((f) => f.path);
  for (const entry of entries) {
    if (validateFolderGlob(entry.path) !== undefined) continue;
    const matched = knownPaths.filter((p) => matchFolderGlob(entry.path, p)).sort(compareFolderPaths);
    if (matched.length > 0) return matched[0];
  }
  const ext = defaultFormatForSection(section);
  let firstValidFallback: string | undefined;
  for (const entry of entries) {
    if (validateFolderGlob(entry.path) !== undefined) continue;
    const base = defaultPathForGlob(entry.path, ext);
    if (firstValidFallback === undefined) firstValidFallback = base;
    if (!blockedPaths.has(base)) return base;
    for (let n = 2; n <= blockedPaths.size + 2; n += 1) {
      const candidate = defaultPathForGlob(entry.path, ext, `default-${n}`);
      if (candidate === base || !matchFolderGlob(entry.path, candidate)) break;
      if (!blockedPaths.has(candidate)) return candidate;
    }
  }
  return firstValidFallback ?? `${section}/default.${ext}`;
}

function resolvePerDesignDir(
  section: PerDesignSection,
  entries: readonly FolderSectionEntry[],
): string {
  for (const entry of entries) {
    if (validateFolderGlob(entry.path) !== undefined) continue;
    return directoryForGlob(entry.path);
  }
  return section;
}

function resolvePerDesignNewPath(
  section: PerDesignSection,
  entries: readonly FolderSectionEntry[],
  itemId: string,
): string {
  const dir = resolvePerDesignDir(section, entries);
  const ext = defaultFormatForSection(section);
  return dir ? `${dir}/${itemId}.${ext}` : `${itemId}.${ext}`;
}

export interface ResolvedFolderItemFile {
  readonly path: string;
  readonly isNew: boolean;
}

/** Resolves the target file path for a new item in `section` using `planFolderSave`'s new-item rule. */
export function resolveNewFolderItemPath(
  folder: ProjectFolder,
  section: FolderSection,
  itemId?: string,
): string {
  const rawEntries = folder.manifest[section];
  const entries = rawEntries.every((e) => validateFolderGlob(e.path) !== undefined)
    ? defaultSectionEntries(section)
    : rawEntries;
  if (isPerDesignSection(section)) {
    const id = itemId && itemId.length > 0 ? itemId : 'default';
    return resolvePerDesignNewPath(section, entries, id);
  }
  const secFiles = folder.files.filter((f) => f.section === section);
  return resolveFirstMatchedOrDefaultPath(section, entries, secFiles, collectBlockedPaths(folder));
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
  return { path: resolveNewFolderItemPath(folder, section, itemId), isNew: true };
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Updates `folder` after an item is renamed from `oldId` to `newId` in `section`:
 * - for multi-item sections, keeps the item in its original file and slot;
 * - for per-design sections (`racks`, `layouts`, `topologies`), the file name IS the id, so `folder`
 *   is left unchanged — on Save the old file is deleted and `<dir>/<newId>.json` (or `.yaml` for
 *   topologies) is written (and Undo restores the original file binding).
 */
export function renameItemInFolder(
  folder: ProjectFolder,
  section: FolderSection,
  oldId: string,
  newId: string,
): ProjectFolder {
  if (oldId === newId || isPerDesignSection(section)) return folder;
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

interface PlannedCreatedFile {
  readonly path: string;
  readonly entryIndex: number;
  readonly format: FolderFileFormat;
  readonly form: FolderFileForm;
  readonly items: readonly { id: string }[];
}

interface PlannedSectionBucket {
  readonly section: FolderSection;
  readonly entries: readonly FolderSectionEntry[];
  readonly existingFiles: readonly {
    readonly file: FolderMatchedFile;
    readonly orderedItems: readonly { id: string }[];
  }[];
  readonly createdFiles: readonly PlannedCreatedFile[];
  readonly deletedPaths: readonly string[];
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
  const blockedPaths = collectBlockedPaths(folder);

  const buckets: PlannedSectionBucket[] = [];

  for (const section of FOLDER_SECTIONS) {
    const listKey = SECTION_TO_LIST_KEY[section];
    const list = project[listKey] as readonly { id: string }[];
    const secFiles = filesBySection.get(section)!;
    const secItemMap = folder.itemFiles[section];

    if (isPerDesignSection(section)) {
      const nativeFiles = secFiles.filter(isNativePerDesignFile);
      const legacyFiles = secFiles.filter((f) => !isNativePerDesignFile(f));
      const nativeFileByPath = new Map<string, FolderMatchedFile>(nativeFiles.map((f) => [f.path, f]));

      const currentById = new Map<string, { id: string }>();
      const newOrMigratedItems: { id: string }[] = [];
      const seenIds = new Set<string>();

      for (const item of list) {
        if (seenIds.has(item.id)) continue;
        seenIds.add(item.id);
        currentById.set(item.id, item);

        const assignedPath = Object.hasOwn(secItemMap, item.id) ? secItemMap[item.id] : undefined;
        if (assignedPath !== undefined && nativeFileByPath.has(assignedPath)) {
          continue;
        }
        newOrMigratedItems.push(item);
      }

      const existingFiles: { readonly file: FolderMatchedFile; readonly orderedItems: readonly { id: string }[] }[] = [];
      const deletedPaths: string[] = [];

      for (const f of nativeFiles) {
        const stemId = f.itemIds[0];
        const liveItem =
          stemId !== undefined &&
          Object.hasOwn(secItemMap, stemId) &&
          secItemMap[stemId] === f.path
            ? currentById.get(stemId)
            : undefined;
        if (liveItem) {
          existingFiles.push({ file: f, orderedItems: [liveItem] });
        } else {
          deletedPaths.push(f.path);
        }
      }

      for (const f of legacyFiles) {
        deletedPaths.push(f.path);
      }

      let entries = nextSections[section];
      if (
        newOrMigratedItems.length > 0 &&
        entries.every((e) => validateFolderGlob(e.path) !== undefined)
      ) {
        entries = defaultSectionEntries(section);
        nextSections[section] = entries;
      }

      const targetDir = resolvePerDesignDir(section, entries);
      const createdFormat = defaultFormatForSection(section);
      const createdForm: FolderFileForm = section === 'topologies' ? 'topology' : 'design';
      const createdFiles: PlannedCreatedFile[] = [];

      if (newOrMigratedItems.length > 0) {
        const firstNewPath = targetDir
          ? `${targetDir}/${newOrMigratedItems[0]!.id}.${createdFormat}`
          : `${newOrMigratedItems[0]!.id}.${createdFormat}`;
        if (!entries.some((e) => matchFolderGlob(e.path, firstNewPath))) {
          const fallbackGlob = targetDir ? `${targetDir}/*.${createdFormat}` : `*.${createdFormat}`;
          entries = [...entries, { schema: SECTION_SCHEMAS[section], path: fallbackGlob }];
          nextSections[section] = entries;
        }

        for (const item of newOrMigratedItems) {
          const targetPath = targetDir
            ? `${targetDir}/${item.id}.${createdFormat}`
            : `${item.id}.${createdFormat}`;
          createdFiles.push({
            path: targetPath,
            entryIndex: Math.max(
              0,
              entries.findIndex((e) => matchFolderGlob(e.path, targetPath)),
            ),
            format: createdFormat,
            form: createdForm,
            items: [item],
          });
        }
      }

      buckets.push({ section, entries, existingFiles, createdFiles, deletedPaths });
      continue;
    }

    // Multi-item section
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
        newItems.map((item) => baselineKeyForItem(section, item)),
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
        ? resolveFirstMatchedOrDefaultPath(section, entries, secFiles, blockedPaths)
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

    const createdFiles: PlannedCreatedFile[] =
      newTargetPath !== undefined && !knownFilePaths.has(newTargetPath)
        ? [
            {
              path: newTargetPath,
              entryIndex: Math.max(
                0,
                entries.findIndex((e) => matchFolderGlob(e.path, newTargetPath)),
              ),
              format: formatForPath(newTargetPath),
              form: 'items',
              items: effectiveNewItems,
            },
          ]
        : [];

    buckets.push({ section, entries, existingFiles, createdFiles, deletedPaths: [] });
  }

  return { nextSections, buckets };
}

function formatPlannedFileText(
  section: FolderSection,
  items: readonly { id: string }[],
  format: FolderFileFormat,
): string {
  if (section === 'topologies') {
    return serializeTopologySource(items[0]!);
  }
  if (section === 'racks' || section === 'layouts') {
    return formatDocument(serializePerDesignDocument(section, items[0]!), format);
  }
  return formatDocument(serializeMultiItemDocument(section, items), format);
}

/**
 * Plans the minimal file writes and deletes `{ writes, deletes }` needed to save `project` into `folder`:
 * - multi-item sections (`devices`, `optics`, `cables`, `rack_frames`, `items`):
 *   existing items stay in their file in file order, new items go to the first matched file (or fallback),
 *   saved files use `{ schema, items }` (with no per-item `schema`) in the file's format, and emptied files
 *   are rewritten with `items: []` (never deleted);
 * - per-design sections (`racks`, `layouts`, `topologies`):
 *   one design per file with `id` = file stem (`id` not written, `schema` once at top; topologies written as
 *   their raw YAML source byte-for-byte), new designs written to `<dir of first entry>/<id>.json` (or `.yaml`
 *   for topologies), deleted or renamed designs delete their old file, and legacy multi-design / JSON-wrapped
 *   files migrate to per-design files and are deleted;
 * - untouched files in the current layout produce 0 writes and 0 deletes;
 * - entry manifest (`main.dclab.yaml` or `main.dclab.json`) is written in its existing format only when changed.
 */
export function planFolderSave(folder: ProjectFolder, project: Project): FolderSavePlan {
  const { nextSections, buckets } = planSectionBuckets(folder, project);
  const dataWrites: FolderWrite[] = [];
  const rawDeletes: string[] = [];

  for (const { section, existingFiles, createdFiles, deletedPaths } of buckets) {
    for (const { file: f, orderedItems } of existingFiles) {
      const baselineJson =
        folder._baseline && Object.hasOwn(folder._baseline.fileItemsJson, f.path)
          ? folder._baseline.fileItemsJson[f.path]
          : undefined;
      if (baselineJson !== undefined) {
        const nextJson = orderedItems.map((item) => baselineKeyForItem(section, item));
        if (arraysEqual(baselineJson, nextJson)) continue;
      }

      const nextText = formatPlannedFileText(section, orderedItems, f.format);
      if (nextText !== f.text) {
        dataWrites.push({ path: f.path, text: nextText });
      }
    }

    for (const created of createdFiles) {
      dataWrites.push({
        path: created.path,
        text: formatPlannedFileText(section, created.items, created.format),
      });
    }

    rawDeletes.push(...deletedPaths);
  }

  const writes: FolderWrite[] = [];
  const entryPath = folder.entryPath || PROJECT_FOLDER_ENTRY;
  const entryFormat = formatForPath(entryPath);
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
    const nextManifestText = formatDocument(nextManifest, entryFormat);
    if (nextManifestText !== folder.manifestText) {
      writes.push({ path: entryPath, text: nextManifestText });
    }
  }

  writes.push(...dataWrites);

  const writtenPaths = new Set(writes.map((w) => w.path));
  const deletes = [...new Set(rawDeletes)]
    .filter((p) => !writtenPaths.has(p))
    .sort(compareFolderPaths);

  return { writes, deletes };
}

/**
 * Converts a `Project` (such as a `dc-lab/project@1` file) into a JSON project folder (`main.dclab.json`),
 * keeping topologies in YAML:
 * - multi-item sections (`devices`, `optics`, `cables`, `rack_frames`, `items`): `<s>/default.json` + `<s>/*.json`,
 *   non-empty sections written to `<s>/default.json` as `{ schema, items }` without per-item `schema`;
 * - per-design sections (`racks`, `layouts`): one entry `<s>/*.json`, each design written to `<s>/<id>.json`;
 * - `topologies`: one entry `topologies/*.yaml`, each topology written to `topologies/<id>.yaml` as raw YAML DSL.
 */
export function projectToFolder(project: Project): {
  folder: ProjectFolder;
  writes: FolderWrite[];
} {
  const sections: FolderSectionsMap = defaultSectionsMap();
  const entryPath = PROJECT_FOLDER_ENTRY;
  const entryFormat = formatForPath(entryPath);
  const manifest = buildManifest(project, sections);
  const manifestText = formatDocument(manifest, entryFormat);
  const writes: FolderWrite[] = [{ path: entryPath, text: manifestText }];
  const files: FolderMatchedFile[] = [];
  const itemFiles = emptyItemFiles();
  const fileItemsJson: Record<string, readonly string[]> = {};

  for (const section of FOLDER_SECTIONS) {
    const listKey = SECTION_TO_LIST_KEY[section];
    const list = project[listKey] as readonly { id: string }[];
    if (list.length === 0) continue;

    const deduped: { id: string }[] = [];
    const seenIds = new Set<string>();
    for (const item of list) {
      if (seenIds.has(item.id)) continue;
      seenIds.add(item.id);
      deduped.push(item);
    }

    const sectionFormat = defaultFormatForSection(section);

    if (isPerDesignSection(section)) {
      const form: FolderFileForm = section === 'topologies' ? 'topology' : 'design';
      for (const item of deduped) {
        const path = `${section}/${item.id}.${sectionFormat}`;
        const text = formatPlannedFileText(section, [item], sectionFormat);
        writes.push({ path, text });
        files.push({
          path,
          section,
          entryIndex: 0,
          text,
          lastModified: 0,
          format: sectionFormat,
          form,
          itemIds: [item.id],
        });
        itemFiles[section][item.id] = path;
        fileItemsJson[path] = [baselineKeyForItem(section, item)];
      }
      continue;
    }

    const path = `${section}/default.${sectionFormat}`;
    const text = formatPlannedFileText(section, deduped, sectionFormat);
    const itemIds = deduped.map((item) => item.id);

    writes.push({ path, text });
    files.push({
      path,
      section,
      entryIndex: 0,
      text,
      lastModified: 0,
      format: sectionFormat,
      form: 'items',
      itemIds,
    });
    for (const id of itemIds) {
      itemFiles[section][id] = path;
    }
    fileItemsJson[path] = deduped.map((item) => baselineKeyForItem(section, item));
  }

  const folder: ProjectFolder = {
    entryPath,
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
 * Creates a brand-new empty JSON project folder (`main.dclab.json` with no data files until sections become non-empty).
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
 * Pure helper that advances `folder` after `writes` (or `{ writes, deletes }`) from `planFolderSave(folder, project)`
 * have been flushed to disk, so subsequent `planFolderSave(updatedFolder, project)` yields 0 writes and 0 deletes.
 */
export function applyFolderWrites(
  folder: ProjectFolder,
  project: Project,
  writesOrPlan: readonly FolderWrite[] | FolderSavePlan,
  lastModifiedByPath: Readonly<Record<string, number>> = {},
): ProjectFolder {
  const writes: readonly FolderWrite[] = Array.isArray(writesOrPlan)
    ? writesOrPlan
    : (writesOrPlan as FolderSavePlan).writes;
  const deleteSet = new Set<string>(
    Array.isArray(writesOrPlan) ? [] : (writesOrPlan as FolderSavePlan).deletes,
  );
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

  for (const { section, existingFiles, createdFiles } of buckets) {
    for (const { file: f, orderedItems } of existingFiles) {
      const itemIds = orderedItems.map((i) => i.id);
      for (const id of itemIds) nextItemFiles[section][id] = f.path;

      const writtenText = writeMap.get(f.path);
      const nextForm: FolderFileForm =
        writtenText !== undefined && !isPerDesignSection(section) ? 'items' : f.form;
      const nextLastModified = Object.hasOwn(lastModifiedByPath, f.path)
        ? lastModifiedByPath[f.path]
        : f.lastModified;

      nextFileItemsJson[f.path] = orderedItems.map((i) => baselineKeyForItem(section, i));
      nextFiles.push({
        path: f.path,
        section,
        entryIndex: f.entryIndex,
        text: writtenText ?? f.text,
        lastModified: nextLastModified,
        format: f.format,
        form: nextForm,
        itemIds,
      });
    }

    for (const created of createdFiles) {
      const itemIds = created.items.map((i) => i.id);
      for (const id of itemIds) nextItemFiles[section][id] = created.path;
      const writtenText =
        writeMap.get(created.path) ??
        formatPlannedFileText(section, created.items, created.format);
      const nextLastModified = Object.hasOwn(lastModifiedByPath, created.path)
        ? lastModifiedByPath[created.path]
        : 0;
      nextFileItemsJson[created.path] = created.items.map((i) => baselineKeyForItem(section, i));
      nextFiles.push({
        path: created.path,
        section,
        entryIndex: created.entryIndex,
        text: writtenText,
        lastModified: nextLastModified,
        format: created.format,
        form: created.form,
        itemIds,
      });
    }

    const list = project[SECTION_TO_LIST_KEY[section]] as readonly { id: string }[];
    nextUnindexedItemsJson[section] = list
      .filter((i) => !Object.hasOwn(nextItemFiles[section], i.id))
      .map((i) => baselineKeyForItem(section, i));
  }

  const entryPath = folder.entryPath || PROJECT_FOLDER_ENTRY;
  const nextManifest = buildManifest(project, nextSections);
  const nextManifestText = writeMap.get(entryPath) ?? folder.manifestText;
  const remainingUnreadableFiles = folder.unreadableFiles?.filter(
    (u) => !writeMap.has(u.path) && !deleteSet.has(u.path),
  );

  return {
    entryPath,
    manifest: nextManifest,
    ...(nextManifestText !== undefined ? { manifestText: nextManifestText } : {}),
    files: nextFiles,
    ...(remainingUnreadableFiles && remainingUnreadableFiles.length > 0
      ? { unreadableFiles: remainingUnreadableFiles }
      : {}),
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
 * (matching either the existing entry manifest's section globs or `nextManifest`'s effective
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

  const globs = new Set<string>();
  let readExistingManifest = false;

  for (const existingEntry of PROJECT_FOLDER_ENTRIES) {
    if (!uniquePaths.includes(existingEntry)) continue;
    try {
      const existingManifestRead = await dir.read(existingEntry);
      const parsedRes = parseDocumentByFormat(existingManifestRead.text, formatForPath(existingEntry));
      if (!parsedRes.ok) continue;
      const parsed = parsedRes.value;
      if (isPlainObject(parsed) && parsed.schema === PROJECT_FOLDER_SCHEMA) {
        readExistingManifest = true;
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
    if (!readExistingManifest) {
      for (const fallbackEntry of fallbackOverwriteSectionEntries(section)) {
        globs.add(fallbackEntry.path);
      }
    }
  }

  const patterns = [...globs];
  const matchedPaths = candidatePaths
    .filter((path) => patterns.some((pattern) => matchFolderGlob(pattern, path)))
    .sort(compareFolderPaths);
  const writtenPaths = new Set(writes.map((w) => w.path));
  const removePaths = matchedPaths.filter((path) => !writtenPaths.has(path));

  // If overwriting switches between `main.dclab.json` and `main.dclab.yaml`, remove the superseded entry file.
  const writesEntry = writes.some((w) => isProjectFolderEntry(w.path));
  if (writesEntry) {
    for (const existingEntry of PROJECT_FOLDER_ENTRIES) {
      if (uniquePaths.includes(existingEntry) && !writtenPaths.has(existingEntry)) {
        removePaths.push(existingEntry);
      }
    }
    removePaths.sort(compareFolderPaths);
  }

  return { matchedPaths, removePaths };
}
