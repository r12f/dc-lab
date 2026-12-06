import { describe, expect, it } from 'vitest';
import { LAYOUT_VIEW_ITEMS } from './layout-view';

describe('LAYOUT_VIEW_ITEMS', () => {
  it('offers trays, floating trays, row labels, and cables in order', () => {
    expect(LAYOUT_VIEW_ITEMS.map((i) => i.id)).toEqual(['trays', 'floating-trays', 'row-labels', 'cables']);
  });
});
