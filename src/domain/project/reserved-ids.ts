import type { PortSetting } from '../device/types';
import type { ItemTarget } from '../items/types';
import { parseYaml, withoutComment, type YamlValue } from '../topo/yaml';
import type { Topology } from '../topo/virtual';
import type { Project } from './types';

export type CatalogKey = 'devices' | 'racks' | 'optics' | 'cableMedia';

const KEY_TO_TARGET: Record<CatalogKey, ItemTarget> = {
  devices: 'device',
  racks: 'rack',
  optics: 'optic',
  cableMedia: 'cable',
};

export interface TopologyReferencedIds {
  readonly devices: ReadonlySet<string>;
  readonly optics: ReadonlySet<string>;
  readonly cableMedia: ReadonlySet<string>;
  readonly rackDesigns: ReadonlySet<string>;
}

type YamlObj = { [k: string]: YamlValue };
const isObj = (v: YamlValue | undefined): v is YamlObj =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function addScalarRef(target: Set<string>, v: YamlValue | undefined): void {
  if (v === undefined || v === null || typeof v === 'object') return;
  const trimmed = String(v).trim();
  if (trimmed) target.add(trimmed);
}

function unquoteFallbackScalar(raw: string): string {
  const s = raw.trim();
  if (!s || s === '~' || s === 'null') return '';
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    return s
      .slice(1, -1)
      .replace(/\\(["\\nt])/g, (_, c: string) => (c === 'n' ? '\n' : c === 't' ? '\t' : c))
      .trim();
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1).replace(/''/g, "'").trim();
  }
  return s;
}

const FALLBACK_TOPO_REF_RE =
  /(?:^|[{,\s])(?:"(device_type|rack_design|optic|cable)"|'(device_type|rack_design|optic|cable)'|(device_type|rack_design|optic|cable))\s*:\s*("[^"\\]*(?:\\.[^"\\]*)*"|'[^']*'|[^,#}\]\s]+)/g;

function extractFallbackTopologyRefs(
  source: string,
  devices: Set<string>,
  optics: Set<string>,
  cableMedia: Set<string>,
  rackDesigns: Set<string>,
): void {
  for (const rawLine of source.split(/\r?\n/)) {
    const line = withoutComment(rawLine);
    if (!line.trim()) continue;
    FALLBACK_TOPO_REF_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = FALLBACK_TOPO_REF_RE.exec(line)) !== null) {
      const key = m[1] ?? m[2] ?? m[3];
      const val = unquoteFallbackScalar(m[4] ?? '');
      if (!val) continue;
      if (key === 'device_type') devices.add(val);
      else if (key === 'rack_design') rackDesigns.add(val);
      else if (key === 'optic') optics.add(val);
      else if (key === 'cable') cableMedia.add(val);
    }
  }
}

const topoRefsCache = new WeakMap<
  Pick<Topology, 'source'>,
  { readonly source: string; readonly refs: TopologyReferencedIds }
>();

function collectOneTopologyReferencedIds(topo: Pick<Topology, 'source'>): TopologyReferencedIds {
  const cached = topoRefsCache.get(topo);
  if (cached && cached.source === topo.source) return cached.refs;

  const devices = new Set<string>();
  const optics = new Set<string>();
  const cableMedia = new Set<string>();
  const rackDesigns = new Set<string>();

  try {
    const doc = parseYaml(topo.source);
    if (isObj(doc)) {
      if (isObj(doc.device_set_groups)) {
        for (const g of Object.values(doc.device_set_groups)) {
          if (!isObj(g)) continue;
          addScalarRef(devices, g.device_type);
          addScalarRef(rackDesigns, g.rack_design);
          if (isObj(g.ports)) {
            for (const rawPool of Object.values(g.ports)) {
              if (isObj(rawPool)) addScalarRef(optics, rawPool.optic);
            }
          }
        }
      }
      if (Array.isArray(doc.topo)) {
        for (const entry of doc.topo) {
          if (isObj(entry)) addScalarRef(cableMedia, entry.cable);
        }
      }
    }
  } catch {
    extractFallbackTopologyRefs(topo.source, devices, optics, cableMedia, rackDesigns);
  }

  const refs: TopologyReferencedIds = { devices, optics, cableMedia, rackDesigns };
  topoRefsCache.set(topo, { source: topo.source, refs });
  return refs;
}

/**
 * Collects catalog and rack-design IDs referenced across `topologies` (`device_type`, `rack_design`,
 * pool `optic`, and link `cable`), including incomplete groups/links and mid-edit unparseable YAML.
 */
export function collectTopologyReferencedIds(
  topologies: readonly Pick<Topology, 'source'>[],
): TopologyReferencedIds {
  const devices = new Set<string>();
  const optics = new Set<string>();
  const cableMedia = new Set<string>();
  const rackDesigns = new Set<string>();

  for (const t of topologies) {
    const one = collectOneTopologyReferencedIds(t);
    for (const id of one.devices) devices.add(id);
    for (const id of one.optics) optics.add(id);
    for (const id of one.cableMedia) cableMedia.add(id);
    for (const id of one.rackDesigns) rackDesigns.add(id);
  }

  return { devices, optics, cableMedia, rackDesigns };
}

function collectPortSettingField(
  out: Set<string>,
  map: Record<string, PortSetting> | undefined,
  field: 'opticId' | 'cableId',
): void {
  if (!map) return;
  for (const s of Object.values(map)) {
    const id = s[field];
    if (id) out.add(id);
  }
}

/**
 * Returns all IDs that must not be reused when creating or duplicating an item in `key`:
 * live catalog IDs, hidden built-ins, and any foreign-key references still present in `project`
 * (including `topologies[]` YAML `device_type` / pool `optic` / link `cable` references and
 * `rackDesigns[].templateId`), preventing `+ New` or `Duplicate` from silently hijacking existing
 * topologies, designs, or layouts onto an unrelated newly created item.
 */
export function reservedCatalogIds(
  project: Project,
  key: CatalogKey,
  liveIds: readonly string[] = [],
): string[] {
  const out = new Set<string>(liveIds);
  for (const item of project[key]) {
    if (item.id) out.add(item.id);
  }
  for (const h of project.hiddenBuiltins) out.add(h);
  const target = KEY_TO_TARGET[key];
  for (const v of project.variants) {
    if (v.target === target && v.itemId) out.add(v.itemId);
  }

  if (key === 'racks') {
    for (const d of project.rackDesigns) {
      if (d.templateId) out.add(d.templateId);
    }
  } else if (key === 'devices') {
    for (const d of project.rackDesigns) {
      for (const p of d.placements) if (p.deviceId) out.add(p.deviceId);
    }
    for (const l of project.layouts) {
      for (const c of l.colos) {
        for (const f of c.facilities) if (f.deviceId) out.add(f.deviceId);
      }
    }
    for (const id of collectTopologyReferencedIds(project.topologies).devices) {
      out.add(id);
    }
  } else if (key === 'optics') {
    for (const d of project.rackDesigns) {
      for (const p of d.placements) {
        collectPortSettingField(out, p.portSettings, 'opticId');
        collectPortSettingField(out, p.groupSettings, 'opticId');
      }
    }
    for (const dev of project.devices) {
      for (const bp of dev.breakoutProfiles) {
        collectPortSettingField(out, bp.groupDefaults, 'opticId');
        collectPortSettingField(out, bp.overrides, 'opticId');
      }
    }
    for (const entry of Object.values(project.builtinProfiles)) {
      for (const bp of entry.breakoutProfiles) {
        collectPortSettingField(out, bp.groupDefaults, 'opticId');
        collectPortSettingField(out, bp.overrides, 'opticId');
      }
    }
    for (const id of collectTopologyReferencedIds(project.topologies).optics) {
      out.add(id);
    }
  } else if (key === 'cableMedia') {
    for (const d of project.rackDesigns) {
      for (const c of d.cables) if (c.mediaId) out.add(c.mediaId);
      for (const p of d.placements) {
        collectPortSettingField(out, p.portSettings, 'cableId');
        collectPortSettingField(out, p.groupSettings, 'cableId');
      }
    }
    for (const dev of project.devices) {
      for (const bp of dev.breakoutProfiles) {
        collectPortSettingField(out, bp.groupDefaults, 'cableId');
        collectPortSettingField(out, bp.overrides, 'cableId');
      }
    }
    for (const entry of Object.values(project.builtinProfiles)) {
      for (const bp of entry.breakoutProfiles) {
        collectPortSettingField(out, bp.groupDefaults, 'cableId');
        collectPortSettingField(out, bp.overrides, 'cableId');
      }
    }
    for (const l of project.layouts) {
      for (const c of l.crossCables ?? []) if (c.mediaId) out.add(c.mediaId);
    }
    for (const id of collectTopologyReferencedIds(project.topologies).cableMedia) {
      out.add(id);
    }
  }

  return [...out];
}

/**
 * Returns all `RackDesign` IDs that must not be reused when creating or duplicating a rack design:
 * live `rackDesigns` IDs plus any `rack_design` references in `project.topologies` or `designId`
 * references in `project.layouts`.
 */
export function reservedRackDesignIds(
  project: Project,
  liveIds: readonly string[] = [],
): string[] {
  const out = new Set<string>(liveIds);
  for (const d of project.rackDesigns) {
    if (d.id) out.add(d.id);
  }
  for (const l of project.layouts) {
    for (const a of l.assignments) {
      if (a.designId) out.add(a.designId);
    }
  }
  for (const id of collectTopologyReferencedIds(project.topologies).rackDesigns) {
    out.add(id);
  }
  return [...out];
}
