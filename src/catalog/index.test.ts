import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG, getBuiltinCatalogErrors } from './index';

describe('built-in catalog initialization and trunk definitions', () => {
  it('initializes BUILTIN_CATALOG from per-item source files in Vitest setup', () => {
    expect(BUILTIN_CATALOG.devices).toEqual([]);
    expect(BUILTIN_CATALOG.optics).toHaveLength(82);
    expect(BUILTIN_CATALOG.cableMedia).toHaveLength(37);
    expect(BUILTIN_CATALOG.racks).toHaveLength(12);
    expect(getBuiltinCatalogErrors()).toEqual([]);
  });

  it('keeps multi-connector trunk fiber counts consistent with both ends and naming', () => {
    const trunkIds = [
      'mmc16-mpo8-160f-trunk-smf',
      'mmc16-288f-trunk-smf',
      'mmc16-144f-trunk-smf',
      'mpo8-160f-trunk-smf',
      'mpo24-288f-trunk-smf',
    ];
    for (const id of trunkIds) {
      const c = BUILTIN_CATALOG.cableMedia.find((x) => x.id === id)!;
      const { a, b } = c.ends;
      expect(a.count * a.fibers!, id).toBe(c.fiberCount);
      expect(b.count * b.fibers!, id).toBe(c.fiberCount);
      const gender = (end: typeof a) => (end.gender === 'male' ? 'M' : 'F');
      expect(c.name).toBe(
        `${a.count}x ${a.connector}${gender(a)} to ${b.count}x ${b.connector}${gender(b)} SMF trunk (${c.fiberCount}F, Type B)`,
      );
    }
  });
});
