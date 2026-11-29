import { DEVICE_SCHEMA, type DeviceDefinition } from '../device/types';
import { withoutPassThroughTwins } from '../device/ports';
import { RACK_SCHEMA } from '../rack/types';
import { CABLE_SCHEMA, OPTIC_SCHEMA } from '../optics/types';
import { DESIGN_SCHEMA } from '../design/types';
import { LAYOUT_SCHEMA } from '../layout/types';
import { ITEM_SCHEMA } from '../items/types';
import { TOPOLOGY_SCHEMA } from '../topo/virtual';
import { migrateProjectJson } from './migrate';
import { emptyProject, PROJECT_SCHEMA, type Project } from './types';

export function serializeProject(project: Project): string {
  const devices = project.devices.some((d) => d.ports.some((g) => g.passThroughOf))
    ? project.devices.map(withoutPassThroughTwins)
    : project.devices;
  return JSON.stringify(devices === project.devices ? project : { ...project, devices }, null, 2);
}

/** Serializes a single device definition (`dc-lab/device@1`), omitting runtime-derived `passThroughOf` twin port groups. */
export function serializeDevice(device: DeviceDefinition): string {
  const clean = withoutPassThroughTwins(device) as DeviceDefinition & { schema?: string };
  const { schema: _s, ...rest } = clean;
  void _s;
  return JSON.stringify({ schema: DEVICE_SCHEMA, ...rest }, null, 2);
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
  [LAYOUT_SCHEMA]: 'layouts',
  [TOPOLOGY_SCHEMA]: 'topologies',
};

export type OpenedFileKind = 'project' | 'item';

export interface ParsedOpenedFile {
  project: Project;
  kind: OpenedFileKind;
}

/**
 * Parses a project file (`dc-lab/project@1`) or a single item file into a Project,
 * reporting whether the source file is a project file or a single-item file.
 */
export function parseOpenedFile(text: string): ParsedOpenedFile {
  const data: unknown = JSON.parse(text);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Not a JSON object');
  const obj = data as Record<string, unknown>;
  if (obj.schema === PROJECT_SCHEMA) return { project: normalizeProject(obj), kind: 'project' };
  const key = typeof obj.schema === 'string' ? ITEM_SCHEMAS[obj.schema] : undefined;
  if (!key) throw new Error(`Unrecognised file schema "${String(obj.schema)}"`);
  return { project: normalizeProject({ [key]: [obj] }), kind: 'item' };
}

/**
 * Parses a project file or a single item file into a Project.
 * Single items are wrapped into an otherwise empty project.
 */
export function parseProjectFile(text: string): Project {
  return parseOpenedFile(text).project;
}

/** Builds a current-version Project from any (possibly older) project-shaped JSON. */
export function normalizeProject(raw: Record<string, unknown>): Project {
  const obj = migrateProjectJson(raw);
  const p = emptyProject(typeof obj.name === 'string' ? obj.name : undefined);
  for (const k of LIST_KEYS) if (Array.isArray(obj[k])) (p[k] as unknown[]) = obj[k] as unknown[];
  // Built-ins cannot be deleted; ones hidden by older versions come back.
  p.hiddenBuiltins = [];
  p.propertyDefs = (obj.propertyDefs as Project['propertyDefs']) ?? [];
  p.builtinProperties = (obj.builtinProperties as Project['builtinProperties']) ?? {};
  p.builtinProfiles = (obj.builtinProfiles as Project['builtinProfiles']) ?? {};
  return p;
}

function mergeById<T extends { id: string }>(base: T[], incoming: T[]): T[] {
  const ids = new Set(incoming.map((i) => i.id));
  return [...base.filter((b) => !ids.has(b.id)), ...incoming];
}

/** Merges every list of `incoming` into `base`; same id is replaced. */
export function mergeProjects(base: Project, incoming: Project): Project {
  const out = { ...base };
  for (const k of LIST_KEYS) (out[k] as { id: string }[]) = mergeById(base[k] as { id: string }[], incoming[k] as { id: string }[]);
  out.hiddenBuiltins = [];
  out.propertyDefs = mergeById(base.propertyDefs, incoming.propertyDefs);
  out.builtinProperties = { ...base.builtinProperties, ...incoming.builtinProperties };
  out.builtinProfiles = { ...base.builtinProfiles, ...incoming.builtinProfiles };
  return out;
}
