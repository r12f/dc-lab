import { describe, expect, it } from 'vitest';
import { bomColumnReactKeys, isBuiltinBomColumn } from './columns';

describe('BOM column React keys and builtin detection', () => {
  it('deduplicates bomColumnReactKeys and distinguishes built-in columns from colliding custom property headers', () => {
    expect(
      bomColumnReactKeys([
        { key: 'item', header: 'Item' },
        { key: 'prop:a', header: 'Property 2' },
        { key: 'prop:b', header: 'Property 2' },
        { key: 'prop:a', header: 'Property 2' },
        { header: 'Custom' },
        { header: 'Custom' },
      ]),
    ).toEqual(['item', 'prop:a', 'prop:b', 'prop:a#2', 'col:Custom', 'col:Custom#2']);

    expect(isBuiltinBomColumn({ key: 'qty', header: 'Qty' }, 'qty', 'Qty')).toBe(true);
    expect(isBuiltinBomColumn({ key: 'prop:p1', header: 'Qty' }, 'qty', 'Qty')).toBe(false);
    expect(isBuiltinBomColumn({ header: 'Qty' }, 'qty', 'Qty')).toBe(true);
  });
});
