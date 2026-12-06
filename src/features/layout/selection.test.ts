import { describe, expect, it } from 'vitest';
import { clickTile } from './selection';

describe('clickTile', () => {
  it('toggles tiles with Ctrl, selects contiguous ranges with Shift, and replaces selection on plain click', () => {
    let s = clickTile(undefined, 'r1', 0, { toggle: false, range: false });
    s = clickTile(s, 'r1', 3, { toggle: false, range: true });
    expect(s?.kind === 'tile' && s.tiles.map((t) => t.tile).sort()).toEqual([0, 1, 2, 3]);
    s = clickTile(s, 'r1', 2, { toggle: true, range: false });
    expect(s?.kind === 'tile' && s.tiles.map((t) => t.tile).sort()).toEqual([0, 1, 3]);
    expect(clickTile(s, 'r1', 2, { toggle: false, range: false })).toEqual({
      kind: 'tile',
      tiles: [{ rowId: 'r1', tile: 2 }],
    });
  });
});
