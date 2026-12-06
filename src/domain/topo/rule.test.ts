import { describe, expect, it } from 'vitest';
import { ruleText } from './rule';
import { SAMPLE_TOPOLOGY } from './sample';
import { parseVirtual } from './virtual';

describe('rule text', () => {
  it('states pairing, pattern, devices per pair and ports per device', () => {
    const v = parseVirtual(SAMPLE_TOPOLOGY);
    const r = Object.fromEntries(v.links.map((l) => [l.name, ruleText(l)]));
    expect(r['t0-t1']).toEqual([
      't0-t1 · 128 links',
      '2 t0 planes → 1 t1 plane (map) · mesh 4 x 4 per pair · each t0 4 up · each t1 8 down',
    ]);
    expect(r['server-t0'][1]).toBe(
      'server su k → t0 su k · mesh 16 x 8 per pair · each server 8 nic · each t0 16 down',
    );
    expect(r['t1-t2'][1]).toMatch(/^each t1 plane → all t2 plane\.index 1-3 · round-robin/);
  });

  it('describes unkeyed-to-keyed and index-keyed pairings', () => {
    const unkeyedToKeyed = parseVirtual(`device_set_groups:
  leaf:
    role: leaf
    count: 16
    partitions: [ { key: pod, count: 4 } ]
    ports: { up: p{1-4} }
  spine:
    role: spine
    count: 4
    ports: { down: p{1-16} }
topo:
  - name: spine-leaf
    from: { group: spine, ports: down }
    to:   { group: leaf, key: "\${pod}", ports: up }
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(ruleText(unkeyedToKeyed.links[0])).toEqual([
      'spine-leaf · 64 links',
      'all spine → each leaf pod · mesh 4 x 4 per pair · each spine 16 down · each leaf 4 up',
    ]);

    const byIndex = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 8
    partitions:
      - { key: su, count: 2 }
      - { key: plane, count: 4, per: su }
    ports: { up: p1 }
  t1:
    role: spine
    count: 4
    partitions: [ { key: plane, count: 4 } ]
    ports: { down: p{1-2} }
topo:
  - name: t0-t1-by-index
    from: { group: t0, key: "\${su.index}", ports: up }
    to:   { group: t1, key: "\${plane}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(ruleText(byIndex.links[0])).toEqual([
      't0-t1-by-index · 8 links',
      't0 su.index k → t1 plane k · mesh 2 x 1 per pair · each t0 1 up · each t1 2 down',
    ]);
  });
});
