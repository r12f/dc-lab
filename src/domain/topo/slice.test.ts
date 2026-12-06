import { describe, expect, it } from 'vitest';
import { allValues, drawnValues, pick, sliceTopo, withGaps } from './slice';
import { parseVirtual } from './virtual';

describe('topology diagram slicing', () => {
  it('computes O(1) numeric range slices identically to explicit 1..n arrays', () => {
    const vSmall = parseVirtual(`schema: dc-lab/topology@1
name: slice-eq
device_set_groups:
  a:
    role: nic
    count: 20
    partitions:
      - { key: su, count: 5 }
    ports: { p: "p{1-4}" }
  b:
    role: tor
    count: 12
    partitions:
      - { key: su, count: 4 }
    ports: { p: "p{1-8}" }
topo:
  - name: a-b
    from: { group: a, key: "\${su}", ports: p }
    to:   { group: b, key: "\${su}", ports: p }
    pattern: { type: mesh, per_pair: 1 }
`);
    const nesting = new Map([
      ['a', ['su']],
      ['b', ['su']],
    ]);
    const sl = sliceTopo(vSmall, nesting);
    for (const g of vSmall.groups) {
      const explicit = allValues(g, 'su');
      const sEntry = sl.get(g.name)?.get('su');
      expect(sEntry?.values).toEqual(['1', '2', '4']);
      expect(sEntry?.order).toEqual(explicit);
      expect(drawnValues(sl, g, 'su')).toEqual(withGaps(sEntry!.values, sEntry!.order));
      expect(drawnValues(new Map(), g, 'su')).toEqual(withGaps(pick(explicit), explicit));
    }
  });
});
