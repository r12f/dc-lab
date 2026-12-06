import { describe, expect, it } from 'vitest';
import { coerce, formatValue, normalizePropertyDef, parseChoices, valueOf } from './properties';
import type { PropertyDef } from './types';

describe('custom property definitions and value coercion', () => {
  it('parses comma-separated choices, coerces boolean/number/select values, normalizes defs, and guards wrong-type values', () => {
    expect(parseChoices('Tier 1, Tier 2, Tier 1, ')).toEqual(['Tier 1', 'Tier 2']);

    const boolDef: PropertyDef = {
      id: 'approved',
      name: 'Approved',
      appliesTo: ['device'],
      type: 'boolean',
      showInBom: true,
    };
    expect(coerce(boolDef, 'true')).toBe(true);
    expect(coerce(boolDef, 'false')).toBe(false);
    expect(coerce(boolDef, '')).toBeUndefined();
    expect(coerce(boolDef, 't')).toBeUndefined();

    const numDef: PropertyDef = {
      id: 'lead',
      name: 'Lead',
      appliesTo: ['device'],
      type: 'number',
      unit: 'days',
      showInBom: true,
    };
    expect(coerce(numDef, '1.5')).toBe(1.5);
    expect(coerce(numDef, '-2.5')).toBe(-2.5);
    expect(valueOf({ properties: { lead: 'StaleText' } }, numDef)).toBeUndefined();
    expect(formatValue(numDef, valueOf({ properties: { lead: 'StaleText' } }, numDef))).toBe('');

    const selectDef: PropertyDef = {
      id: 'tier',
      name: 'Tier',
      appliesTo: ['device'],
      type: 'select',
      options: ['Tier 1', 'Tier 2'],
      defaultValue: 'NotAChoice',
      unit: 'days',
      showInBom: true,
    };
    expect(coerce(selectDef, 'Tier 2')).toBe('Tier 2');
    expect(coerce(selectDef, 'Unknown')).toBeUndefined();

    const normalized = normalizePropertyDef(selectDef);
    expect(normalized.defaultValue).toBeUndefined();
    expect(normalized.unit).toBeUndefined();
  });
});
