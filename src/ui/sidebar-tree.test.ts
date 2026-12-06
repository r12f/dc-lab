import { describe, expect, it } from 'vitest';
import { filterSidebarItems, matchesFilter, type SidebarItem } from './sidebar-tree';

describe('filterSidebarItems and matchesFilter', () => {
  const nestedItems: SidebarItem[] = [
    {
      id: 'dc-layout',
      name: 'New DC layout',
      path: [],
      badge: '1 racks',
      children: [
        { id: 'colo\u0000dc-layout\u0000colo-1', matchId: '', name: 'C01', path: [], keywords: '', badge: '0 racks' },
        {
          id: 'colo\u0000dc-layout\u0000colo-2',
          matchId: '',
          name: 'C02',
          path: [],
          keywords: 'Row 1 C02-Row1-01',
          badge: '1 racks',
        },
        { id: 'colo\u0000dc-layout\u0000colo-3', matchId: '', name: 'C03', path: [], keywords: '', badge: '0 racks' },
        { id: 'colo\u0000dc-layout\u0000colo-4', matchId: '', name: 'C04', path: [], keywords: '', badge: '0 racks' },
      ],
    },
    {
      id: 'switch-64x800g-osfp',
      name: '64x800G OSFP Switch (2PSU)',
      path: ['Switch'],
      keywords: 'switch',
      children: [
        {
          id: 'item:switch-64x800g-osfp--generic',
          matchId: '',
          name: 'Generic 64x800G OSFP Switch (2PSU)',
          path: ['Switch'],
          badge: 'generic',
          keywords: 'Generic 64x800G OSFP Switch (2PSU)',
        },
        {
          id: 'item:switch-64x800g-osfp-item',
          matchId: '',
          name: 'Acme ASW-800',
          path: ['Switch'],
          keywords: 'Acme ASW-800',
        },
        {
          id: 'item:switch-64x800g-osfp-item-2',
          matchId: '',
          name: 'Beta BSW-800',
          path: ['Switch'],
          keywords: 'Beta BSW-800',
        },
      ],
    },
  ];

  it('preserves all children when the parent item matches itself and narrows children when only sub-items match', () => {
    const parentDc = filterSidebarItems(nestedItems, 'New DC layout');
    expect(parentDc.hasFilter).toBe(true);
    expect([...parentDc.narrowedIds]).toEqual([]);
    expect(parentDc.items.map((i) => i.id)).toEqual(['dc-layout']);
    expect(parentDc.items[0]!.children?.map((c) => c.name)).toEqual(['C01', 'C02', 'C03', 'C04']);

    const parentSw = filterSidebarItems(nestedItems, '64x800G');
    expect([...parentSw.narrowedIds]).toEqual([]);
    expect(parentSw.items[0]!.children?.map((c) => c.name)).toEqual([
      'Generic 64x800G OSFP Switch (2PSU)',
      'Acme ASW-800',
      'Beta BSW-800',
    ]);

    for (const q of ['C02', 'C02-Row1-01', 'Row 1', 'New DC C02']) {
      const res = filterSidebarItems(nestedItems, q);
      expect([...res.narrowedIds], q).toEqual(['dc-layout']);
      expect(res.items.map((i) => i.id), q).toEqual(['dc-layout']);
      expect(res.items[0]!.children?.map((c) => c.name), q).toEqual(['C02']);
      expect(matchesFilter(nestedItems[0]!, q), q).toBe(true);
    }

    for (const q of ['BSW-800', 'Beta', '64x800G BSW-800', 'Switch Beta']) {
      const res = filterSidebarItems(nestedItems, q);
      expect([...res.narrowedIds], q).toEqual(['switch-64x800g-osfp']);
      expect(res.items.map((i) => i.id), q).toEqual(['switch-64x800g-osfp']);
      expect(res.items[0]!.children?.map((c) => c.name), q).toEqual(['Beta BSW-800']);
      expect(matchesFilter(nestedItems[1]!, q), q).toBe(true);
    }

    for (const q of ['C01 C04', 'Acme Beta', 'ASW-800 BSW-800', 'colo-1', 'item:']) {
      const res = filterSidebarItems(nestedItems, q);
      expect(res.items, q).toEqual([]);
      expect(matchesFilter(nestedItems[0]!, q), q).toBe(false);
      expect(matchesFilter(nestedItems[1]!, q), q).toBe(false);
    }
  });
});
