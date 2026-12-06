import { describe, expect, it } from 'vitest';
import { coerce, formatValue, valueOf } from './properties';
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
