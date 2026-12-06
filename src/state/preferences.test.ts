import { describe, expect, it } from 'vitest';
import { DEFAULT_PANES, inspectorWidthFor } from './preferences';

describe('inspectorWidthFor', () => {
  it('defaults Rack Designer and DC Layout wider than the shared inspector and prefers per-module width once set', () => {
    expect(inspectorWidthFor('designer', DEFAULT_PANES, {})).toBe(640);
    expect(inspectorWidthFor('designer', DEFAULT_PANES, { designer: 800 })).toBe(800);
    expect(inspectorWidthFor('layout', DEFAULT_PANES, {})).toBe(640);
    expect(inspectorWidthFor('layout', DEFAULT_PANES, { layout: 760 })).toBe(760);
    expect(inspectorWidthFor('devices', DEFAULT_PANES, {})).toBe(DEFAULT_PANES.inspector);
    expect(inspectorWidthFor(undefined, { ...DEFAULT_PANES, inspector: 500 }, {})).toBe(500);
  });
});
