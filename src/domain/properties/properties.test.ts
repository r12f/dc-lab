import { describe, expect, it } from 'vitest';
import { coerce, formatValue, nextPropertyName, valueOf } from './properties';
import type { PropertyDef } from './types';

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
