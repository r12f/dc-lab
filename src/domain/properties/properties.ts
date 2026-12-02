import { PROPERTY_TARGETS, type HasProperties, type PropertyDef, type PropertyTarget, type PropertyValue } from './types';

const VALID_TARGETS: ReadonlySet<PropertyTarget> = new Set(PROPERTY_TARGETS.map((t) => t.id));

export function defsFor(defs: readonly PropertyDef[], target: PropertyTarget): PropertyDef[] {
  return defs.filter((d) => d.appliesTo.includes(target));
}

/** Parses comma-separated choice options, trimming whitespace, dropping blanks, and preserving order without duplicates. */
export function parseChoices(raw: string): string[] {
  return [...new Set(raw.split(',').map((s) => s.trim()).filter(Boolean))];
}

/** True when `v` is a non-empty value valid for `def`'s type (and `def.options` when `def.type === 'select'`). */
export function isValidPropertyValue(
  def: Pick<PropertyDef, 'type' | 'options'>,
  v: PropertyValue | undefined,
): boolean {
  if (v === undefined || v === '') return false;
  if (def.type === 'text') return typeof v === 'string' && v !== '';
  if (def.type === 'number') return typeof v === 'number' && Number.isFinite(v);
  if (def.type === 'boolean') return typeof v === 'boolean';
  if (def.type === 'select') return typeof v === 'string' && v !== '' && (def.options ?? []).includes(v);
  return false;
}

/** True when `v` is valid for `def` and `def.appliesTo` includes `target` (or is non-empty when `target` is unknown). */
export function isAllowedPropertyValueForTarget(
  def: Pick<PropertyDef, 'appliesTo' | 'type' | 'options'>,
  v: PropertyValue | undefined,
  target: PropertyTarget | undefined,
): boolean {
  const targetAllowed = target !== undefined ? def.appliesTo.includes(target) : def.appliesTo.length > 0;
  return targetAllowed && isValidPropertyValue(def, v);
}

/** Strips inapplicable fields (`unit`, `options`), normalizes `appliesTo`, and drops incompatible `defaultValue` for `def.type`. */
export function normalizePropertyDef(def: PropertyDef): PropertyDef {
  const rawTargets = Array.isArray(def.appliesTo) ? def.appliesTo : [];
  const cleanTargets = [...new Set(rawTargets.filter((t): t is PropertyTarget => VALID_TARGETS.has(t)))];
  const appliesTo =
    Array.isArray(def.appliesTo) &&
    cleanTargets.length === rawTargets.length &&
    cleanTargets.every((t, i) => t === rawTargets[i])
      ? def.appliesTo
      : cleanTargets;
  const next: PropertyDef = { ...def, appliesTo };
  if (next.type !== 'number' || !next.unit) delete next.unit;
  if (next.type !== 'select') delete next.options;
  if (next.defaultValue !== undefined && !isValidPropertyValue(next, next.defaultValue)) {
    delete next.defaultValue;
  }
  return next;
}

/** Value of a property on an item, ignoring wrong-type/invalid values and falling back to a valid definition default. */
export function valueOf(item: HasProperties | undefined, def: PropertyDef): PropertyValue | undefined {
  const v = item?.properties?.[def.id];
  if (isValidPropertyValue(def, v)) return v;
  return isValidPropertyValue(def, def.defaultValue) ? def.defaultValue : undefined;
}

/** Display text of a value: yes/no for booleans, unit suffix for numbers; empty when invalid. */
export function formatValue(def: PropertyDef, v: PropertyValue | undefined): string {
  if (!isValidPropertyValue(def, v)) return '';
  if (def.type === 'boolean') return v ? 'Yes' : 'No';
  if (def.type === 'number' && def.unit) return `${v} ${def.unit}`;
  return String(v);
}

/** Coerces raw input to the property type ('' or invalid input clears to `undefined`). */
export function coerce(def: PropertyDef, raw: string | number | boolean): PropertyValue | undefined {
  if (raw === '') return undefined;
  if (def.type === 'boolean') {
    if (raw === true || raw === 'true') return true;
    if (raw === false || raw === 'false') return false;
    return undefined;
  }
  if (def.type === 'number') {
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined;
    const s = String(raw).trim();
    if (!s) return undefined;
    const n = Number(s);
    return Number.isFinite(n) ? n : undefined;
  }
  if (def.type === 'select') {
    const s = String(raw);
    return (def.options ?? []).includes(s) ? s : undefined;
  }
  return String(raw);
}

/** `properties` with `id` set to `value` (removed when undefined). */
export function withValue(
  properties: Record<string, PropertyValue> | undefined, id: string, value: PropertyValue | undefined,
): Record<string, PropertyValue> {
  const next = { ...properties };
  if (value === undefined) delete next[id];
  else next[id] = value;
  return next;
}

export function newPropertyDef(id: string, name: string, appliesTo: PropertyTarget[]): PropertyDef {
  return { id, name, appliesTo, type: 'text', showInBom: false };
}

/** Next free `"Property N"` name across project property definitions. */
export function nextPropertyName(defs: readonly Pick<PropertyDef, 'name'>[]): string {
  const used = new Set<string>();
  for (const d of defs) {
    const t = d.name.trim().toLowerCase();
    if (t) used.add(t);
  }
  let n = defs.length + 1;
  while (used.has(`property ${n}`)) n++;
  return `Property ${n}`;
}
