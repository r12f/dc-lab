import { describe, expect, it } from 'vitest';
import { allValues, drawnValues, pick, sliceTopo, withGaps } from './slice';
import { parseVirtual } from './virtual';
import { SAMPLE_TOPOLOGY } from './sample';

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

describe('slice', () => {
  it('picks first, second and last, and marks the gaps', () => {
    expect(pick(['1', '2', '3', '4'])).toEqual(['1', '2', '4']);
    expect(pick(['1', '2'])).toEqual(['1', '2']);
    expect(withGaps(['1', '2', '4'], ['1', '2', '3', '4'])).toEqual(['1', '2', null, '4']);
    expect(withGaps(['2', '3'], ['1', '2', '3', '4'])).toEqual([null, '2', '3', null]);
  });

  it('follows a map: first, second, last targets, each with its mapped sources in map order', () => {
    const v = parseVirtual(SAMPLE_TOPOLOGY);
    const s = sliceTopo(
      v,
      new Map([
        ['server', ['su']],
        ['t0', ['plane', 'su']],
        ['t1', ['plane']],
        ['t2', ['plane']],
      ]),
    );
    expect(s.get('t1')!.get('plane')!.values).toEqual(['1', '2', '4']);
    expect(s.get('t0')!.get('plane')!.values).toEqual(['1', '5', '2', '6', '4', '8']);
    expect(s.get('t0')!.get('plane')!.order).toEqual(['1', '5', '2', '6', '3', '7', '4', '8']);
    expect(s.get('server')!.get('su')!.values).toEqual(['1', '2', '4']);
    expect(s.get('t0')!.get('su')!.values).toEqual(['1', '2', '4']);
  });
});
