import { describe, expect, it } from 'vitest';
import { coerce, formatValue, nextPropertyName, normalizePropertyDef, parseChoices, valueOf } from './properties';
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

describe('custom property values', () => {
  const lead: PropertyDef = {
    id: 'lead',
    name: 'Lead time',
    appliesTo: ['device'],
    type: 'number',
    unit: 'weeks',
    showInBom: true,
    defaultValue: 8,
  };
  const flag: PropertyDef = {
    id: 'certified',
    name: 'Certified',
    appliesTo: ['device'],
    type: 'boolean',
    showInBom: false,
  };

  it('coerces raw inputs, falls back to defaults, and formats units and booleans', () => {
    expect(coerce(lead, '12')).toBe(12);
    expect(coerce(lead, '')).toBeUndefined();
    expect(valueOf({}, lead)).toBe(8);
    expect(formatValue(lead, 12)).toBe('12 weeks');
    expect(formatValue(flag, true)).toBe('Yes');
  });
});

describe('nextPropertyName', () => {
  it('allocates Property N names without colliding across deletions, renames, whitespace, or case differences', () => {
    expect(nextPropertyName([])).toBe('Property 1');
    expect(nextPropertyName([{ name: 'Property 1' }])).toBe('Property 2');
    expect(nextPropertyName([{ name: 'Property 2' }])).toBe('Property 3');
    expect(nextPropertyName([{ name: '  property 2  ' }, { name: 'Property 3' }])).toBe('Property 4');
    expect(nextPropertyName([{ name: 'Zone' }])).toBe('Property 2');
  });
});
