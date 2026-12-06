import { describe, expect, it } from 'vitest';
import { nextPropertyName } from './properties';

describe('nextPropertyName', () => {
  it('allocates Property N names without colliding across deletions, renames, whitespace, or case differences', () => {
    expect(nextPropertyName([])).toBe('Property 1');
    expect(nextPropertyName([{ name: 'Property 1' }])).toBe('Property 2');
    expect(nextPropertyName([{ name: 'Property 2' }])).toBe('Property 3');
    expect(nextPropertyName([{ name: '  property 2  ' }, { name: 'Property 3' }])).toBe('Property 4');
    expect(nextPropertyName([{ name: 'Zone' }])).toBe('Property 2');
  });
});
