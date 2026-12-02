import { GENERIC_SUFFIX } from '../items/types';
import type { CatalogSet } from '../library/library';
import { isAllowedPropertyValueForTarget, normalizePropertyDef } from '../properties/properties';
import type { PropertyTarget, PropertyValue } from '../properties/types';
import type { Project } from './types';

export type CatalogIdSet = Pick<CatalogSet, 'devices' | 'racks' | 'optics' | 'cableMedia'>;

function catalogTargetOf(
  rawId: string,
  project: CatalogIdSet,
  builtin?: CatalogIdSet,
): PropertyTarget | undefined {
  const baseId = rawId.endsWith(GENERIC_SUFFIX) ? rawId.slice(0, -GENERIC_SUFFIX.length) : rawId;
  if (project.devices.some((d) => d.id === baseId) || builtin?.devices.some((d) => d.id === baseId)) return 'device';
  if (project.racks.some((r) => r.id === baseId) || builtin?.racks.some((r) => r.id === baseId)) return 'rack';
  if (project.optics.some((o) => o.id === baseId) || builtin?.optics.some((o) => o.id === baseId)) return 'optic';
  if (project.cableMedia.some((c) => c.id === baseId) || builtin?.cableMedia.some((c) => c.id === baseId)) return 'cable';
  return undefined;
}

/** Strips stored values of property `id` across `variants`, `racks`, and `builtinProperties` unless `keep(val, target)` returns true. */
export function pruneStoredPropertyValues(
  project: Project,
  id: string,
  keep?: (v: PropertyValue, target: PropertyTarget | undefined) => boolean,
  builtin?: CatalogIdSet,
): Project {
  let variantsChanged = false;
  const variants = project.variants.map((v) => {
    if (!v.properties || !Object.hasOwn(v.properties, id) || (keep && keep(v.properties[id], v.target))) return v;
    variantsChanged = true;
    const { [id]: _removed, ...rest } = v.properties;
    void _removed;
    return { ...v, properties: rest };
  });

  let racksChanged = false;
  const racks = project.racks.map((r) => {
    if (!r.properties || !Object.hasOwn(r.properties, id) || (keep && keep(r.properties[id], 'rack'))) return r;
    racksChanged = true;
    const { [id]: _removed, ...rest } = r.properties;
    void _removed;
    return { ...r, properties: Object.keys(rest).length ? rest : undefined };
  });

  let builtinChanged = false;
  const builtinProperties: Project['builtinProperties'] = {};
  for (const [itemId, props] of Object.entries(project.builtinProperties)) {
    const target = catalogTargetOf(itemId, project, builtin);
    if (!Object.hasOwn(props, id) || (keep && keep(props[id], target))) {
      builtinProperties[itemId] = props;
      continue;
    }
    builtinChanged = true;
    const { [id]: _removed, ...rest } = props;
    void _removed;
    if (Object.keys(rest).length > 0) builtinProperties[itemId] = rest;
  }

  if (!variantsChanged && !racksChanged && !builtinChanged) return project;
  return {
    ...project,
    ...(variantsChanged ? { variants } : {}),
    ...(racksChanged ? { racks } : {}),
    ...(builtinChanged ? { builtinProperties } : {}),
  };
}

/** Normalizes `project.propertyDefs` and prunes stored values whose target is excluded by `appliesTo` or whose value is invalid for `def`. */
export function pruneProjectPropertyValues(project: Project, builtin?: CatalogIdSet): Project {
  if (project.propertyDefs.length === 0) return project;
  let defsChanged = false;
  const propertyDefs = project.propertyDefs.map((raw) => {
    const norm = normalizePropertyDef(raw);
    if (
      norm.appliesTo !== raw.appliesTo ||
      norm.unit !== raw.unit ||
      norm.options !== raw.options ||
      norm.defaultValue !== raw.defaultValue
    ) {
      defsChanged = true;
      return norm;
    }
    return raw;
  });
  let out = defsChanged ? { ...project, propertyDefs } : project;
  for (const def of out.propertyDefs) {
    out = pruneStoredPropertyValues(
      out,
      def.id,
      (v, target) => isAllowedPropertyValueForTarget(def, v, target),
      builtin,
    );
  }
  return out;
}
