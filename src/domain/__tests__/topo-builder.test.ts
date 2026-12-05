import { describe, expect, it } from 'vitest';
import { parseYaml, YamlError } from '../topo/yaml';
import { expandPorts, parseVirtual, poolPorts, type VirtualTopo } from '../topo/virtual';
import { DEFAULT_OPTIONS, groupDevices, layoutDiagram, M, type GroupBox } from '../topo/diagram';
import { pick, sliceTopo, withGaps } from '../topo/slice';
import { portLayout, portUse } from '../topo/ports';
import { ruleText } from '../topo/rule';
import {
  buildUnifiedTopoBomLines,
  CABLE_BOM_CSV_HEADERS,
  cableBomToCsv,
  estimateTopoBom,
  linkPickKey,
  topoBomColumns,
  topologyBom,
  unifiedTopoBomToCsv,
  withTopoBomPick,
} from '../topo/bom';
import { connectionsToCsv, expandTopoConnections } from '../topo/connections';
import { compatibleLinkCables, hardwareProblems, orientLinkCable, topoHardware } from '../topo/hardware';
import { SAMPLE_TOPOLOGY } from '../topo/sample';
import { normalizeProject, serializeProject } from '../project/serializer';
import { emptyProject } from '../project/types';
import { Library } from '../library/library';
import type { ItemVariant } from '../items/types';
import type { BreakoutProfile, PortSetting } from '../device/types';
import type { CableMedia } from '../optics/types';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';

describe('topology YAML reader', () => {
  it('reads block maps, lists, flow collections and comments', () => {
    const v = parseYaml(`a: 1   # one
b:
  - { x: "\${su}", y: [1, "2"] }
  - name: n
    k: v
c: [p{1-4},
    q]
`);
    expect(v).toEqual({ a: 1, b: [{ x: '${su}', y: [1, '2'] }, { name: 'n', k: 'v' }], c: ['p{1-4}', 'q'] });
  });
  it('reports the line of an error', () => {
    expect(() => parseYaml('a: 1\n  b: 2\n')).toThrow(YamlError);
    try { parseYaml('a: 1\nb: { x: 1\n'); } catch (e) { expect((e as YamlError).line).toBe(2); }
  });
});

describe('port pools', () => {
  it('expands braces left to right, keeps zero padding, nested lists in order', () => {
    expect(expandPorts('etp{1-2}{a-c}')).toEqual(['etp1a', 'etp1b', 'etp1c', 'etp2a', 'etp2b', 'etp2c']);
    expect(expandPorts('E5/{1,7}/1')).toEqual(['E5/1/1', 'E5/7/1']);
    expect(expandPorts('p{01-03}')).toEqual(['p01', 'p02', 'p03']);
    expect(poolPorts([['a{1-2}', 'b'], 'c'])).toEqual(['a1', 'a2', 'b', 'c']);
  });
});

describe('virtual topology', () => {
  const v = parseVirtual(SAMPLE_TOPOLOGY);
  it('parses the sample with no problems', () => {
    expect(v.problems).toEqual([]);
    expect(v.groups.map((g) => `${g.name}:${g.count}`)).toEqual(['server:64', 't0:32', 't1:16', 't2:8']);
    expect(v.groups.find((g) => g.name === 't0')?.pools).toEqual({ down: 16, up: 8 });
  });
  it('counts the links each spec generates', () => {
    const n = Object.fromEntries(v.links.map((l) => [l.name, l.links]));
    // 4 su x 16 servers x 8 T0; 4 T1 planes x (2 x 4 T0) x 4 T1; 16 T1 x 2 per pair.
    expect(n).toEqual({ 'server-t0': 512, 't0-t1': 128, 't1-t2': 32 });
  });
  it("derives a partition's set size from the counts; a written size is not a partition key", () => {
    const v = parseVirtual(`device_set_groups:
  a: { role: x, count: 12, partitions: [ { key: pod, count: 3 }, { key: rack, count: 2, per: [pod] } ], ports: { p: e1 } }
  b: { role: y, count: 10, partitions: [ { key: k, count: 4 } ], ports: { p: e1 } }
  c: { role: z, count: 8, partitions: [ { key: k, count: 2, size: 4 } ], ports: { p: e1 } }
`);
    // 12 / 3 pods; 4 per pod / 2 racks.
    expect(v.groups[0].partitions.map((p) => p.size)).toEqual([4, 2]);
    expect(v.problems.map((p) => p.message).filter((m) => m.startsWith('group'))).toEqual([
      'group b: partition k: 10 devices do not split into 4 equal sets (give sizes)',
      'group c: partition k takes key, count, sizes, per, not size',
    ]);
  });
  it('reports undefined groups, pools, keys and partition sizes', () => {
    const bad = parseVirtual(`device_set_groups:
  a: { role: x, count: 10, partitions: [ { key: k, count: 3 } ], ports: { p: e{1-4} } }
topo:
  - name: l
    from: { group: a, key: "\${z}", ports: q }
    to:   { group: b, ports: p }
    map: [ { from: [1], to: "1" } ]
    pattern: { type: star }
`).problems.map((p) => p.message);
    expect(bad).toEqual(expect.arrayContaining([
      'group a: partition k: 10 devices do not split into 3 equal sets (give sizes)',
      'l: from group a has no port pool "q"',
      'l: from key uses ${z}, not a partition key of a',
      'l: to group "b" is not defined',
      'l: pattern type must be mesh or round-robin',
      'l: map values must be strings ("1", not 1)',
    ]));
  });
  it('sizes ports per device by the largest of uneven sets', () => {
    const u = parseVirtual(`device_set_groups:
  s: { role: x, count: 72, partitions: [ { key: p, sizes: { "1": 54, "2": 18 } } ], ports: { n: e{1-2} } }
  t: { role: y, count: 4, partitions: [ { key: p, count: 2 } ], ports: { d: e{1-60} } }
topo:
  - { name: l, from: { group: s, key: "\${p}", ports: n }, to: { group: t, key: "\${p}", ports: d }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(u.problems).toEqual([]);
    expect(u.links[0].toPorts).toBe(54);
  });
  it('flags a pool too small for the pattern', () => {
    const p = parseVirtual(`device_set_groups:
  a: { role: x, count: 4, ports: { p: e{1-2} } }
  b: { role: y, count: 3, ports: { p: e{1-8} } }
topo:
  - { name: l, from: { group: a, ports: p }, to: { group: b, ports: p }, pattern: { type: mesh, per_pair: 1 } }
`).problems.map((x) => x.message);
    expect(p).toEqual(['l: each a device needs 3 ports, pool p has 2']);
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
    const s = sliceTopo(v, new Map([['server', ['su']], ['t0', ['plane', 'su']], ['t1', ['plane']], ['t2', ['plane']]]));
    expect(s.get('t1')!.get('plane')!.values).toEqual(['1', '2', '4']);
    expect(s.get('t0')!.get('plane')!.values).toEqual(['1', '5', '2', '6', '4', '8']);
    expect(s.get('t0')!.get('plane')!.order).toEqual(['1', '5', '2', '6', '3', '7', '4', '8']);
    // server-t0 by su, no map: the same su values on both ends.
    expect(s.get('server')!.get('su')!.values).toEqual(['1', '2', '4']);
    expect(s.get('t0')!.get('su')!.values).toEqual(['1', '2', '4']);
  });
});

describe('ports', () => {
  const v = parseVirtual(SAMPLE_TOPOLOGY);
  const t0 = v.groups.find((g) => g.name === 't0')!;
  it('lays out every port of a device: a column per number, a row per lane, the full cage', () => {
    const l = portLayout(t0);
    expect(l.cols).toEqual(['etp1', 'etp2', 'etp3', 'etp4', 'etp5', 'etp6', 'etp7', 'etp8', 'etp9', 'etp10']);
    expect(l.rows).toEqual(['a', 'b', 'c', 'd']);
    expect(l.cells).toHaveLength(40);
    expect(l.cells.find((c) => c.port === 'etp10c')).toEqual({ port: 'etp10c', col: 9, row: 2 });
    // No lane suffix: rows of 64 in pool order.
    const server = portLayout(v.groups.find((g) => g.name === 'server')!);
    expect([server.cols.length, server.rows.length]).toEqual([8, 1]);
  });
  it('fills each pool in order, link specs in topo order', () => {
    const u = portUse(t0, v);
    expect(u.used.get('down')).toBe(16);
    expect(u.used.get('up')).toBe(4);
    expect(['etp9a', 'etp9b', 'etp9c', 'etp9d', 'etp10a'].map((p) => u.owner.get(p))).toEqual([1, 1, 1, 1, undefined]);
  });
});

describe('rule text', () => {
  it('states pairing, pattern, devices per pair and ports per device', () => {
    const v = parseVirtual(SAMPLE_TOPOLOGY);
    const r = Object.fromEntries(v.links.map((l) => [l.name, ruleText(l)]));
    expect(r['t0-t1']).toEqual(['t0-t1 · 128 links', '2 t0 planes → 1 t1 plane (map) · mesh 4 x 4 per pair · each t0 4 up · each t1 8 down']);
    expect(r['server-t0'][1]).toBe('server su k → t0 su k · mesh 16 x 8 per pair · each server 8 nic · each t0 16 down');
    expect(r['t1-t2'][1]).toMatch(/^each t1 plane → all t2 plane\.index 1-3 · round-robin/);
  });
});

describe('diagram', () => {
  const v = parseVirtual(SAMPLE_TOPOLOGY);
  const d = layoutDiagram(v);
  const box = (n: string, dd = d) => dd.boxes.find((b) => b.group.name === n)!;
  const sets = (b: GroupBox) => b.body.sets.map((s) => s.label.split(' · ')[0]);
  const labels = (b: GroupBox) => groupDevices(b).map((x) => x.label);
  it('stacks tiers bottom-up from the link direction', () => {
    expect(box('server').y).toBeGreaterThan(box('t0').y);
    expect(box('t0').y).toBeGreaterThan(box('t1').y);
    expect(box('t1').y).toBeGreaterThan(box('t2').y);
    expect(d.rules).toHaveLength(3);
    // Rules sharing a tier gap do not overlap.
    const ys = d.rules.map((r) => r.y);
    expect(new Set(ys).size).toBe(ys.length);
  });
  it('splits a group by the mapped key, then the key it is reached by; three values at most', () => {
    expect(box('t0').nesting).toEqual(['plane', 'su']);
    expect(sets(box('t1'))).toEqual(['plane 1', 'plane 2', 'plane 4']);
    expect(box('t1').body.ellipses).toHaveLength(1);
    expect(sets(box('t0'))).toEqual(['plane 1', 'plane 5', 'plane 2', 'plane 6', 'plane 4', 'plane 8']);
    // One-device su sets inside a t0 plane draw set boxes holding device 1; 16 servers per su labelled 1, 2, ..., 16.
    expect(box('t0').caption).toBe('plane 8 x 4 › su 4 x 1');
    expect(box('t0').body.sets[0].sets[0].sets.map((s) => s.label)).toEqual(['su 1 · 1 dev', 'su 2 · 1 dev', 'su 4 · 1 dev']);
    expect(labels(box('t0')).slice(0, 3)).toEqual(['1', '1', '1']);
    expect(groupDevices(box('t0')).slice(0, 3).map((x) => x.values.su)).toEqual(['1', '2', '4']);
    expect(sets(box('server'))).toEqual(['su 1', 'su 2', 'su 4']);
    expect(labels(box('server')).slice(0, 3)).toEqual(['1', '2', '16']);
  });
  it('draws device-to-device lines following the key, the map and the pattern', () => {
    const n = (li: number) => d.lines.filter((p) => p.link === li).length;
    // server-t0: per drawn su, 3 servers x 6 drawn t0 devices; t0-t1 mesh: per t1 plane, 6 t0 x 3 t1.
    expect(n(0)).toBe(54);
    expect(n(1)).toBe(54);
    // t1-t2 round-robin: each drawn t1 device to one t2 device, t2 1-3 of a plane only.
    const t12 = d.lines.filter((p) => p.link === 2);
    expect(t12).toHaveLength(9);
    const t2 = groupDevices(box('t2'));
    expect(t12.every((p) => Number(t2.find((x) => Math.abs(x.x + x.w / 2 - p.to[0]) < 1)!.label) <= 3)).toBe(true);
  });
  it('draws the port grids: up pools above the sets, down pools below, same columns', () => {
    const t0 = box('t0');
    const top = t0.grids.find((q) => q.side === 'top')!; const bottom = t0.grids.find((q) => q.side === 'bottom')!;
    expect(top.cols).toEqual(bottom.cols);
    expect(top.x).toBe(bottom.x);
    expect(top.y).toBeLessThan(t0.body.y);
    expect(bottom.y).toBeGreaterThan(t0.body.y);
    expect(top.pools).toEqual([{ name: 'up', ports: 8, used: 4, slots: 1 }]);
    expect(bottom.pools).toEqual([{ name: 'down', ports: 16, used: 16, slots: 2 }]);
    // Each edge marks its own pool; the other edge's ports are 'other'.
    expect(top.cells.find((c) => c.port === 'etp1a')).toMatchObject({ other: 'down', otherUsed: true });
    // Free up ports show as unused on the bottom edge too.
    expect(bottom.cells.find((c) => c.port === 'etp10a')).toMatchObject({ other: 'up', otherUsed: false });
    expect(top.cells.find((c) => c.port === 'etp9a')).toMatchObject({ pool: 'up', link: 1 });
  });
  it('moves a box by its saved offset and grows the drawing to hold it', () => {
    const m = layoutDiagram(v, DEFAULT_OPTIONS, { offsets: { t2: { dx: 400, dy: 30 } } });
    expect(box('t2', m).x).toBe(box('t2').x + 400);
    expect(box('t2', m).y).toBe(box('t2').y + 30);
    expect(m.width).toBeGreaterThanOrEqual(box('t2', m).x + box('t2', m).w);
    // Lines follow: t1-t2 lines end on the moved t2 devices.
    const t2 = groupDevices(box('t2', m));
    expect(m.lines.filter((p) => p.link === 2).every((p) => t2.some((x) => Math.abs(x.x + x.w / 2 - p.to[0]) < 1))).toBe(true);
    // Never past the top-left corner.
    expect(box('t2', layoutDiagram(v, DEFAULT_OPTIONS, { offsets: { t2: { dx: -9999, dy: -9999 } } })).x).toBe(4);
  });
  it('collapses a box to its header; its links become one line per spec to the box edge', () => {
    const c = layoutDiagram(v, DEFAULT_OPTIONS, { collapsed: ['t1'] });
    const t1 = box('t1', c);
    expect(t1.collapsed).toBe(true);
    expect([t1.grids, groupDevices(t1)]).toEqual([[], []]);
    expect(t1.h).toBeLessThan(box('t1').h);
    const touching = c.lines.filter((p) => p.link === 1 || p.link === 2);
    expect(touching).toHaveLength(2);
    expect(touching.every((p) => p.bundle)).toBe(true);
    // Lines not touching it stay device to device.
    expect(c.lines.filter((p) => p.link === 0).every((p) => !p.bundle)).toBe(true);
  });
  it('names the device type in the box header, which grows a line', () => {
    const d = layoutDiagram(v, DEFAULT_OPTIONS, {}, { t1: '64x800G OSFP Switch (2PSU)' });
    const [plain, named] = [box('t1'), box('t1', d)];
    expect([plain.device, plain.head, named.device, named.head]).toEqual([undefined, M.head, '64x800G OSFP Switch (2PSU)', M.head + M.headLine]);
    expect([named.body.y - plain.body.y, named.h - plain.h]).toEqual([M.headLine, M.headLine]);
    expect(box('t1', layoutDiagram(v, DEFAULT_OPTIONS, { collapsed: ['t1'] }, { t1: 'X' })).h).toBe(M.head + M.headLine);
  });
  it('lets the split be chosen per group, and the port grids hidden', () => {
    const e = layoutDiagram(v, { partition: { t0: 'su>plane', server: '' }, ports: false });
    expect(sets(box('t0', e))).toEqual(['su 1', 'su 2', 'su 4']);
    expect(box('t0', e).grids).toEqual([]);
    expect(box('server', e).nesting).toEqual([]);
    expect(labels(box('server', e))).toEqual(['1', '2', '64']);
  });
});

describe('device type, pool optics and cables: the breakout profile is matched to the ports', () => {
  // Test-local item (made-up vendor, model and power) and breakout profiles.
  const sw: ItemVariant = { id: 'sw-x', name: 'SW', target: 'device', itemId: 'switch-64x800g-osfp', vendor: 'V', model: 'SW', properties: {}, specs: { typicalW: 100 } };
  const aecVar: ItemVariant = { id: 'aec-x', name: 'AEC', target: 'cable', itemId: 'aec-800g', vendor: 'VendorB', model: 'AEC, "800G"', properties: {}, specs: { typicalW: 7 } };
  const profile = (id: string, name: string, groupDefaults: Record<string, PortSetting>, overrides: Record<string, PortSetting> = {}): BreakoutProfile =>
    ({ id, name, groupDefaults, overrides });
  const O = 'osfp-800g-2xdr4-ihs';
  const Q = 'qsfp112-400g-dr4';
  const cages = (from: number, to: number, s: PortSetting) => Object.fromEntries(Array.from({ length: to - from + 1 }, (_, i) => [`osfp/${from + i}`, s]));
  const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, { ...emptyProject(), variants: [sw, aecVar] }, [], {}, {
    'switch-64x800g-osfp': { defaultProfileId: 'default', breakoutProfiles: [
      profile('default', 'Default', {}),
      profile('w2', 'All 2x400G', { osfp: { mode: '2x400G', opticId: O } }),
      profile('w8', 'All 8x100G', { osfp: { mode: '8x100G', opticId: O } }),
      profile('n800', 'All 1x800G', { osfp: { opticId: O } }),
      profile('u2', 'Uplinks 2x400G', {}, cages(5, 8, { mode: '2x400G', opticId: O })),
      profile('d4', 'Down 4x200G, up 2x400G', {}, { ...cages(1, 4, { mode: '4x200G', opticId: O }), ...cages(5, 8, { mode: '2x400G', opticId: O }) }),
    ] },
    'server-gpu-8u': { defaultProfileId: 'default', breakoutProfiles: [
      profile('default', 'Default', {}),
      profile('s4', 'All 4x100G', { fe: { mode: '4x100G', opticId: Q } }),
      profile('s1', 'All 1x200G', { fe: { mode: '1x200G', opticId: Q } }),
    ] },
  });
  const swName = lib.devices.get('switch-64x800g-osfp')!.name;
  const matched = (vv: VirtualTopo) => Object.fromEntries([...topoHardware(lib, vv)].map(([n, h]) => [n, h.profile?.name]));
  const v = parseVirtual(`device_set_groups:
  s:
    role: server
    count: 8
    device_type: server-gpu-8u
    partitions: [ { key: pod, count: 2 } ]
    ports: { nic: { ports: fe{1-2}{a-b}, optic: ${Q} } }
  t:
    role: tor
    count: 4
    device_type: switch-64x800g-osfp
    partitions: [ { key: pod, count: 2 } ]
    ports:
      down: { ports: etp{1-4}{a-b}, optic: ${O} }
      up:
        ports: etp{5-8}{a-b}
        optic: ${O}
  u:
    role: spine
    count: 2
    device_type: switch-64x800g-osfp
    ports: { down: { ports: etp{1-8}a, optic: ${O} } }
topo:
  - { name: s-t, from: { group: s, key: "\${pod}", ports: nic }, to: { group: t, key: "\${pod}", ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo8-2x2-shuffle-smf }
  - { name: t-u, from: { group: t, ports: up }, to: { group: u, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo8-2x2-shuffle-smf }
`);

  it('parses dc.id, id_format, pool optics, and link cables; rejects pool cable and unknown keys', () => {
    expect(v.problems).toEqual([]);
    const [s, t] = v.groups;
    expect([s.poolNames.nic, s.poolOptics, t.poolOptics, v.links.map((l) => l.cable)])
      .toEqual([['fe1a', 'fe1b', 'fe2a', 'fe2b'], { nic: Q }, { down: O, up: O }, ['mpo8-2x2-shuffle-smf', 'mpo8-2x2-shuffle-smf']]);

    const withDc = parseVirtual(`schema: dc-lab/topology@1
name: cluster-a
dc: { id: us-east-1 }
device_set_groups:
  a: { role: compute, count: 2, id_format: "{dc.id}-{group.role}-{device.index:2}", ports: { p: e1 } }
`);
    expect(withDc.problems).toEqual([]);
    expect(withDc.dc).toEqual({ id: 'us-east-1' });
    expect(withDc.groups[0].idFormat).toBe('{dc.id}-{group.role}-{device.index:2}');

    const bad = parseVirtual(`dc:
  id: dc1
  region: west
device_set_groups:
  a: { role: w, count: 1, device_type: x, port_map: [ { ports: q1, device_ports: osfp/1 } ], ports: { p: q1 } }
  b: { role: w, count: 1, ports: { r: { optic: o1 }, s: { ports: q3, cable: mpo12-smf } } }
topo:
  - { name: ab, from: { group: a, ports: p }, to: { group: b, ports: s }, pattern: { type: mesh, per_pair: 1 }, bogus: 1 }
`);
    expect(bad.problems.map((p) => p.message)).toEqual([
      'dc takes id, colo_rows, colo_columns, colo_power_kw, row_blocks, rows_per_block, tiles_per_row, row_power_kw, not region',
      'group a takes role, count, id_format, partitions, device_type, rack_design, row_position, ports, not port_map',
      'group b: pool r has no ports',
      'group b: pool s takes ports, optic, not cable',
      'ab takes name, from, to, pattern, map, cable, not bogus',
    ]);
    expect(parseVirtual('dc: bad\ndevice_set_groups:\n  a: { role: w, count: 1, ports: { p: q1 } }\n').problems.map((p) => p.message))
      .toEqual(['dc: must be a map']);
  });
  it("puts a pool port on its device port by number: its port group's, else the n-th data port", () => {
    const hw = topoHardware(lib, v);
    expect(hw.get('s')!.ports.get('fe2b')).toMatchObject({ cage: 'fe/2', mode: '4x100G', fanout: 4, speedGbps: 100 });
    expect(hw.get('t')!.ports.get('etp3b')).toMatchObject({ cage: 'osfp/3', mode: '8x100G', fanout: 8, speedGbps: 100 });
    // The GPU server's 8 OSFP NICs come first among its data ports: p9 is fe/1.
    const w = parseVirtual('device_set_groups:\n  g: { role: g, count: 1, device_type: server-gpu-8u, ports: { a: p9, b: nic8 } }\n');
    expect([...topoHardware(lib, w).get('g')!.ports].map(([n, p]) => [n, p.cage])).toEqual([['p9', 'fe/1'], ['nic8', 'nic/8']]);
  });
  it('matches each group a profile giving its ports, with both ends of every link at one speed', () => {
    // t alone fits "Down 4x200G, up 2x400G" best (no spare modules), but its servers run 100G: All 8x100G.
    expect(matched(v)).toEqual({ s: 'All 4x100G', t: 'All 8x100G', u: 'All 8x100G' });
    expect(hardwareProblems(lib, v)).toEqual([]);
    // Alone, the profile fitting the fewest modules no port uses wins.
    const w = parseVirtual('device_set_groups:\n  x: { role: x, count: 1, device_type: switch-64x800g-osfp, ports: { up: etp{5-8}{a,b} } }\n');
    expect(matched(w)).toEqual({ x: 'Uplinks 2x400G' });
  });
  it("needs a pool's optic to carry its cages' mode, and no faster than the cages", () => {
    const w = parseVirtual(`device_set_groups:
  a: { role: a, count: 1, device_type: server-gpu-8u, ports: { p: { ports: fe1, optic: qsfp56-200g-dr4 } } }
  b: { role: b, count: 1, device_type: server-gpu-8u, ports: { p: { ports: fe1, optic: qsfp28-100g-psm4 } } }
  k: { role: k, count: 1, device_type: switch-64x800g-osfp, ports: { p: { ports: etp1{a,b}, optic: osfp-1600g-2xdr4-ihs } } }
`);
    // A 200G module runs fe1 at 1x200G, not the native 400G.
    expect(matched(w).a).toBe('All 1x200G');
    const gpu = lib.devices.get('server-gpu-8u')!.name;
    expect(hardwareProblems(lib, w).map((p) => p.message)).toEqual([
      `group b: no breakout profile of ${gpu} gives its ports ("Default": p has 100G optics, fe/1 runs 1x400G; "All 4x100G": no port fe1; "All 1x200G": p has 100G optics, fe/1 runs 1x200G)`,
      `group k: pool p: ${lib.optics.get('osfp-1600g-2xdr4-ihs')!.name} is 1.6T, the OSFP cages 800G`,
    ]);
  });
  it('validates pool optics and two-ended link cables (fiber, DAC/AEC, Cat6A, breakout, and mismatched ends)', () => {
    const w = parseVirtual(`device_set_groups:
  a:
    role: a
    count: 1
    device_type: switch-64x800g-osfp
    ports:
      p1: { ports: etp1, optic: nope }
      p2: { ports: etp2, optic: ${Q} }
      p3: { ports: etp3, optic: osfp-800g-2xdr4 }
      p4: etp4
      p5: { ports: etp5, optic: ${O} }
      p6: etp6
      p7: { ports: etp7, optic: ${O} }
      p8: etp8
  b:
    role: b
    count: 1
    device_type: switch-64x800g-osfp
    ports:
      p4: etp4
      p5: etp5
      p6: { ports: etp6, optic: ${O} }
      p7: { ports: etp7, optic: ${O} }
      p8: etp8
topo:
  - { name: l-unknown, from: { group: a, ports: p4 }, to: { group: b, ports: p4 }, pattern: { type: mesh, per_pair: 1 }, cable: nope }
  - { name: l-power,   from: { group: a, ports: p4 }, to: { group: b, ports: p4 }, pattern: { type: mesh, per_pair: 1 }, cable: power-c13-c14 }
  - { name: l-console, from: { group: a, ports: p4 }, to: { group: b, ports: p4 }, pattern: { type: mesh, per_pair: 1 }, cable: async-octal-68pin-8xrj45 }
  - { name: l-dac-opt, from: { group: a, ports: p5 }, to: { group: b, ports: p5 }, pattern: { type: mesh, per_pair: 1 }, cable: dac-800g }
  - { name: l-no-opt,  from: { group: a, ports: p6 }, to: { group: b, ports: p6 }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-smf }
  - { name: l-bad-con, from: { group: a, ports: p7 }, to: { group: b, ports: p7 }, pattern: { type: mesh, per_pair: 1 }, cable: lc-smf }
  - { name: l-bad-bo,  from: { group: a, ports: p7 }, to: { group: b, ports: p7 }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-4xlc-smf-breakout }
  - { name: l-bad-dac, from: { group: a, ports: p8 }, to: { group: b, ports: p8 }, pattern: { type: mesh, per_pair: 1 }, cable: dac-400g-qsfpdd-2x200g }
`);
    const name = (id: string) => lib.optics.get(id)?.name ?? lib.cableMedia.get(id)!.name;
    expect(hardwareProblems(lib, w).map((p) => p.message).filter((m) => !m.startsWith('group a: no breakout profile'))).toEqual([
      'group a: pool p1 optic "nope" is not in Optics & Cables',
      `group a: pool p2: ${name(Q)} does not fit the OSFP cages`,
      `group a: pool p3: ${name('osfp-800g-2xdr4')} is RHS, the OSFP cages IHS`,
      'l-unknown: cable "nope" is not in Optics & Cables',
      `l-power: ${name('power-c13-c14')} is not a data cable`,
      `l-console: ${name('async-octal-68pin-8xrj45')} is not a data cable`,
      `l-dac-opt: ${name('dac-800g')} plugs into the cage itself, so a p5 takes no optic`,
      `l-no-opt: ${name('mpo12-smf')} needs an optic in a p6`,
      `l-bad-con: ${name('lc-smf')} does not fit ${name(O)} on a p7`,
      `l-bad-bo: ${name('mpo12-4xlc-smf-breakout')} does not fit ${name(O)} on b p7`,
      `l-bad-dac: ${name('dac-400g-qsfpdd-2x200g')} does not plug into the OSFP cages of a p8`,
    ]);

    // Valid two-ended links: DAC/AEC, native RJ45 Cat6A, and asymmetric MPO-to-4xLC breakout in both A->B and B->A orientations.
    const valid = parseVirtual(`device_set_groups:
  sw1: { role: leaf, count: 1, device_type: switch-64x800g-osfp, ports: { p: etp1 } }
  sw2: { role: spine, count: 1, device_type: switch-64x800g-osfp, ports: { p: etp1 } }
  oob1: { role: oob, count: 1, device_type: switch-48x1g-4x100g-mgmt, ports: { c: copper{1-2} } }
  oob2: { role: oob, count: 1, device_type: switch-48x1g-4x100g-mgmt, ports: { c: copper{1-2} } }
  mpo_sw: { role: agg, count: 1, device_type: switch-64x800g-osfp, ports: { d1: { ports: etp1{a-d}, optic: ${O} }, d2: { ports: etp2{a-d}, optic: ${O} } } }
  lc_sw:  { role: tor, count: 4, device_type: switch-64x100g-qsfp28, ports: { u1: { ports: etp1, optic: qsfp28-100g-dr }, u2: { ports: etp2, optic: qsfp28-100g-dr } } }
topo:
  - { name: dac-link, from: { group: sw1, ports: p }, to: { group: sw2, ports: p }, pattern: { type: mesh, per_pair: 1 }, cable: aec-800g }
  - { name: rj-link,  from: { group: oob1, ports: c }, to: { group: oob2, ports: c }, pattern: { type: round-robin, per_pair: 2 }, cable: cat6a }
  - { name: bo-ab,    from: { group: mpo_sw, ports: d1 }, to: { group: lc_sw, ports: u1 }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-4xlc-smf-breakout }
  - { name: bo-ba,    from: { group: lc_sw, ports: u2 }, to: { group: mpo_sw, ports: d2 }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-4xlc-smf-breakout }
`);
    expect(valid.problems).toEqual([]);
    expect(hardwareProblems(lib, valid)).toEqual([]);
    expect(compatibleLinkCables(lib, valid, valid.links[0]).map((c) => c.id).sort()).toEqual(['aec-800g', 'aoc-800g', 'dac-800g']);
    expect(compatibleLinkCables(lib, valid, valid.links[1]).map((c) => c.id)).toEqual(['cat6a']);
    expect(compatibleLinkCables(lib, valid, valid.links[2]).map((c) => c.id)).toContain('mpo12-4xlc-smf-breakout');
    expect(compatibleLinkCables(lib, valid, valid.links[3]).map((c) => c.id)).toContain('mpo12-4xlc-smf-breakout');
    const validBom = estimateTopoBom(lib, valid, { items: { 'aec-800g': 'aec-x' } });
    expect(validBom.cables.map((c) => [c.link.name, c.perCable, c.qty])).toEqual([
      ['dac-link', 1, 1],
      ['rj-link', 1, 2],
      ['bo-ab', 4, 1],
      ['bo-ba', 4, 1],
    ]);
    // Active AEC cable carries 2 * 7 = 14 W per cable, custom vendor/PN pick (legacy cableId fallback -> per-link key), and RFC-4180 CSV escaping.
    expect(validBom.cableBom[0]).toMatchObject({
      linkIndex: 0,
      link: 'dac-link',
      cableId: 'aec-800g',
      pickKey: 'link:dac-link',
      itemId: 'aec-x',
      vendorModel: 'VendorB AEC, "800G"',
      unitW: 14,
      totalW: 14,
    });
    expect(cableBomToCsv(lib, validBom.cableBom)).toContain('"VendorB AEC, ""800G""",1,dac-link 1,14,14');
  });
  it('orients asymmetric-count same-family cables (mpo8-4x2-shuffle-smf) to maximize links per cable in either link order', () => {
    const shuf = lib.cableMedia.get('mpo8-4x2-shuffle-smf')!;
    const shuffleTopo = parseVirtual(`device_set_groups:
  tray:
    role: compute
    count: 16
    partitions: [ { key: pod, count: 4 } ]
    device_type: server-gpu-8u
    ports:
      fe1: { ports: "fe1{a,b}", optic: ${Q} }
      fe2: { ports: "fe2{a,b}", optic: ${Q} }
  fe_leaf:
    role: fe-leaf
    count: 8
    partitions: [ { key: pod, count: 4 } ]
    device_type: switch-64x800g-osfp
    ports:
      d1: { ports: "osfp1{a-d}", optic: ${O} }
      d2: { ports: "osfp1{e-h}", optic: ${O} }
topo:
  - { name: tray-to-leaf, from: { group: tray, key: "\${pod}", ports: fe1 }, to: { group: fe_leaf, key: "\${pod}", ports: d1 }, pattern: { type: mesh, per_pair: 1 }, cable: mpo8-4x2-shuffle-smf }
  - { name: leaf-to-tray, from: { group: fe_leaf, key: "\${pod}", ports: d2 }, to: { group: tray, key: "\${pod}", ports: fe2 }, pattern: { type: mesh, per_pair: 1 }, cable: mpo8-4x2-shuffle-smf }
`);
    expect(shuffleTopo.problems).toEqual([]);
    expect(hardwareProblems(lib, shuffleTopo)).toEqual([]);
    const oAb = orientLinkCable(lib, shuffleTopo, shuffleTopo.links[0], shuf);
    const oBa = orientLinkCable(lib, shuffleTopo, shuffleTopo.links[1], shuf);
    expect([oAb.fromEnd.count, oAb.toEnd.count, oAb.problem]).toEqual([4, 2, undefined]);
    expect([oBa.fromEnd.count, oBa.toEnd.count, oBa.problem]).toEqual([2, 4, undefined]);

    const shufBom = estimateTopoBom(lib, shuffleTopo, {});
    expect(shufBom.cables.map((c) => [c.link.name, c.perCable, c.qty])).toEqual([
      ['tray-to-leaf', 8, 4],
      ['leaf-to-tray', 8, 4],
    ]);
    expect(shufBom.cableBom.map((r) => [r.link, r.perCable, r.qty, r.derivation])).toEqual([
      ['tray-to-leaf', 8, 4, 'tray-to-leaf 32 ÷ 8'],
      ['leaf-to-tray', 8, 4, 'leaf-to-tray 32 ÷ 8'],
    ]);
  });
  it('excludes cables from compatibleLinkCables on lane-speed-mismatched links without duplicating speed diagnostics', () => {
    const mismatch = parseVirtual(`device_set_groups:
  sw400:
    role: leaf
    count: 1
    device_type: switch-32x800g-osfp
    ports:
      dac_p: osfp1{a,b}
      opt_p: { ports: osfp2{a,b}, optic: ${O} }
  sw100:
    role: spine
    count: 1
    device_type: switch-64x800g-osfp
    ports:
      dac_p: etp1{a-h}
      opt_p: { ports: etp2{a-h}, optic: ${O} }
topo:
  - { name: dac-mis, from: { group: sw400, ports: dac_p }, to: { group: sw100, ports: dac_p }, pattern: { type: round-robin, per_pair: 2 }, cable: aec-800g }
  - { name: opt-mis, from: { group: sw400, ports: opt_p }, to: { group: sw100, ports: opt_p }, pattern: { type: round-robin, per_pair: 2 }, cable: mpo12-smf }
`);
    expect(mismatch.problems).toEqual([]);
    expect(compatibleLinkCables(lib, mismatch, mismatch.links[0])).toEqual([]);
    expect(compatibleLinkCables(lib, mismatch, mismatch.links[1])).toEqual([]);
    expect(orientLinkCable(lib, mismatch, mismatch.links[0], lib.cableMedia.get('aec-800g')!).problem)
      .toBe('dac-mis: sw400 dac_p runs 400G, sw100 dac_p 100G');
    expect(hardwareProblems(lib, mismatch).map((p) => p.message)).toEqual([
      'dac-mis: sw400 dac_p runs 400G, sw100 dac_p 100G',
      'opt-mis: sw400 opt_p runs 400G, sw100 opt_p 100G',
    ]);
  });
  it('omits rejected link cables from purchase lines while keeping zero-qty CableBomRow entries', () => {
    const invalidCables = parseVirtual(`device_set_groups:
  a_raw:
    role: leaf
    count: 2
    device_type: switch-32x800g-osfp
    ports:
      raw: osfp{1-2}
  b_raw:
    role: spine
    count: 2
    device_type: switch-64x800g-osfp
    ports:
      raw: etp{1-2}
  a_brk:
    role: leaf
    count: 2
    device_type: switch-32x800g-osfp
    ports:
      opt: { ports: osfp{1-2}{a,b}, optic: ${O} }
      s400: osfp{3-4}{a,b}
  b_brk:
    role: spine
    count: 2
    device_type: switch-64x800g-osfp
    ports:
      opt: { ports: etp{1-2}{a-h}, optic: ${O} }
      s100: etp{3-4}{a-h}
topo:
  - { name: bad-pwr, from: { group: a_raw, ports: raw }, to: { group: b_raw, ports: raw }, pattern: { type: mesh, per_pair: 1 }, cable: power-c13-c14 }
  - { name: bad-con, from: { group: a_brk, ports: opt }, to: { group: b_brk, ports: opt }, pattern: { type: mesh, per_pair: 1 }, cable: lc-smf }
  - { name: bad-spd, from: { group: a_brk, ports: s400 }, to: { group: b_brk, ports: s100 }, pattern: { type: mesh, per_pair: 1 }, cable: aec-800g }
`);
    expect(invalidCables.problems).toEqual([]);
    const name = (id: string) => lib.optics.get(id)?.name ?? lib.cableMedia.get(id)!.name;
    expect(hardwareProblems(lib, invalidCables).map((p) => p.message)).toEqual([
      'bad-con: a_brk opt runs 400G, b_brk opt 100G',
      'bad-spd: a_brk s400 runs 400G, b_brk s100 100G',
      `bad-pwr: ${name('power-c13-c14')} is not a data cable`,
      `bad-con: ${name('lc-smf')} does not fit ${name(O)} on a_brk opt`,
    ]);

    const badBom = estimateTopoBom(lib, invalidCables, { items: { 'aec-800g': 'aec-x' } });
    expect(badBom.cables).toEqual([]);
    expect(badBom.lines.filter((l) => l.kind === 'cable')).toEqual([]);
    expect(badBom.cableBom.map((r) => ({
      link: r.link,
      cableId: r.cableId,
      perCable: r.perCable,
      qty: r.qty,
      derivation: r.derivation,
      totalW: r.totalW,
    }))).toEqual([
      { link: 'bad-pwr', cableId: 'power-c13-c14', perCable: undefined, qty: 0, derivation: '', totalW: 0 },
      { link: 'bad-con', cableId: 'lc-smf', perCable: undefined, qty: 0, derivation: '', totalW: 0 },
      { link: 'bad-spd', cableId: 'aec-800g', perCable: undefined, qty: 0, derivation: '', totalW: 0 },
    ]);
  });
  it('takes a shipped profile (the spec example)', () => {
    const plain = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());
    const s = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 2
    device_type: switch-64x800g-osfp
    ports:
      down: { ports: "etp{33-64}{a,b}", optic: ${O} }
      up:   { ports: "etp{1-32}{a,b}", optic: ${O} }
`);
    const hw = topoHardware(plain, s).get('t0')!;
    expect(hardwareProblems(plain, s)).toEqual([]);
    expect([hw.profile?.name, hw.ports.get('etp33b')?.cage, hw.ports.get('etp33b')?.speedGbps]).toEqual(['All 2x400G, 2xDR4', 'osfp/33', 400]);
  });
  it('reports a group no profile fits, ports the device lacks, and link ends no choice brings to one speed', () => {
    const bad = parseVirtual(`device_set_groups:
  z: { role: z, count: 1, device_type: switch-64x800g-osfp, ports: { p: etp1{a-p} } }
  c: { role: c, count: 1, device_type: switch-64x800g-osfp, ports: { p: etp{64-66}, q: mgmt } }
  y: { role: y, count: 1, device_type: no-such-device, ports: { p: q1 } }
  a: { role: a, count: 2, device_type: server-gpu-8u, ports: { nic: { ports: fe1, optic: ${Q} } } }
  b: { role: b, count: 1, device_type: switch-64x800g-osfp, ports: { d: etp1{a-h} } }
topo:
  - { name: ab, from: { group: a, ports: nic }, to: { group: b, ports: d }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(bad.problems).toEqual([]);
    expect(hardwareProblems(lib, bad).map((p) => p.message)).toEqual([
      `group z: no breakout profile of ${swName} gives its ports ("Default", "All 1x800G", "Uplinks 2x400G": no port etp1a; "All 2x400G": no port etp1c; "All 8x100G": no port etp1i; "Down 4x200G, up 2x400G": no port etp1e)`,
      `group c: pool p names etp65 (and 1 more), ${swName} has no such port (64 data ports)`,
      'group c: pool q port mgmt has no port number',
      'group y: device type "no-such-device" is not in the Devices module',
      // a: the profile setting fe (1x200G; the 400G module carries it) wins over native 400G.
      'ab: a nic runs 200G, b d 100G',
    ]);
  });

  const bom = estimateTopoBom(lib, v, { items: { 'switch-64x800g-osfp': 'sw-x' } });
  it("estimates optics from each pool's optic: one per cage its used ports sit in", () => {
    const pools = Object.fromEntries(bom.groups.flatMap((g) => g.pools.map((p) => [`${g.group.name}.${p.pool}`,
      [p.ports, p.speedGbps, p.cages, p.optics.map((o) => `${o.opticId} ${o.perDevice} ${o.total}`), p.exact]])));
    expect(pools).toEqual({
      's.nic': [2, 100, 1, [`${Q} 1 8`], true],
      't.down': [4, 100, 2, [`${O} 2 8`], true],
      't.up': [2, 100, 1, [`${O} 1 4`], true],
      'u.down': [4, 100, 4, [`${O} 4 8`], true],
    });
    expect(bom.groups.map((g) => g.profileName)).toEqual(['All 4x100G', 'All 8x100G', 'All 8x100G']);
  });
  it('counts the cables of each link spec over the links one cable carries (bounded by active receptacles), builds CableBomRow entries, and exports CSV', () => {
    // s-t: 2x2 MPO-8 shuffle across 8 server receptacles and 8 TOR receptacles (2 lanes used per 4-lane MPO -> 8 ÷ 2 = 4 assemblies).
    // t-u: 2x2 MPO-8 shuffle from 4 TOR receptacles to 8 spine receptacles (8 ÷ 2 = 4 assemblies).
    expect(bom.cables.map((c) => [c.link.name, c.cableId, c.perCable, c.qty])).toEqual([
      ['s-t', 'mpo8-2x2-shuffle-smf', 8, 4],
      ['t-u', 'mpo8-2x2-shuffle-smf', 8, 4],
    ]);
    expect(bom.cableBom).toHaveLength(2);
    expect(bom.cableBom[0]).toMatchObject({
      link: 's-t',
      fromGroup: 's',
      fromRole: 'server',
      fromDeviceType: 'server-gpu-8u',
      fromPool: 'nic',
      fromMode: '4x100G',
      fromOpticId: Q,
      toGroup: 't',
      toRole: 'tor',
      toDeviceType: 'switch-64x800g-osfp',
      toPool: 'down',
      toMode: '8x100G',
      toOpticId: O,
      links: 16,
      cableId: 'mpo8-2x2-shuffle-smf',
      pickKey: 'link:s-t',
      perCable: 8,
      qty: 4,
      derivation: 's-t 8 receptacles ÷ 2',
      unitW: 0,
      totalW: 0,
    });
    const csv = cableBomToCsv(lib, bom.cableBom);
    expect(csv.split('\n')[0]).toBe(CABLE_BOM_CSV_HEADERS.join(','));
    expect(csv).toContain('s-t,s,server,');
    expect(csv).toContain(',4,s-t 8 receptacles ÷ 2,0,0');
  });
  it('merges Device BOM lines by device/optic type (excluding cables) and supports independent per-link cable SKU picks', () => {
    expect(bom.lines.map((l) => [l.key, l.qty, l.notes[0]])).toEqual([
      ['device:server-gpu-8u', 8, 's 8'],
      ['device:switch-64x800g-osfp', 6, 't 4 + u 2'],
      [`optic:${Q}`, 8, 's nic 8 × 1'],
      [`optic:${O}`, 20, 't down 4 × 2 + t up 4 × 1 + u down 2 × 4'],
    ]);
    expect(bom.lines.every((l) => l.kind !== 'cable')).toBe(true);
    const swLine = bom.lines[1];
    expect([swLine.vendorModel, swLine.unitW, swLine.pickKey, swLine.itemId]).toEqual(['V SW', 100, 'switch-64x800g-osfp', 'sw-x']);
    expect(bom.lines[0].itemId).toMatch(/--generic$/);
    expect(bom.links).toBe(24);

    // Independent per-link SKU picks on two links sharing `aec-800g`, plus stale-pick ignore when cable changes.
    const aec9: ItemVariant = { id: 'aec-9w', name: 'AEC 9W', target: 'cable', itemId: 'aec-800g', vendor: 'VendorB', model: 'AEC-9W', properties: {}, specs: { typicalW: 9 } };
    const dualLib = new Library(BUILTIN_CATALOG_FOR_TESTS, { ...emptyProject(), variants: [sw, aecVar, aec9] });
    const dualAec = parseVirtual(`device_set_groups:
  a: { role: leaf, count: 2, device_type: switch-64x800g-osfp, ports: { p1: etp{1-2}, p2: etp{3-4} } }
  b: { role: spine, count: 2, device_type: switch-64x800g-osfp, ports: { p1: etp{1-2}, p2: etp{3-4} } }
topo:
  - { name: east, from: { group: a, ports: p1 }, to: { group: b, ports: p1 }, pattern: { type: mesh, per_pair: 1 }, cable: aec-800g }
  - { name: west, from: { group: a, ports: p2 }, to: { group: b, ports: p2 }, pattern: { type: mesh, per_pair: 1 }, cable: aec-800g }
`);
    // Legacy `items['aec-800g']` applies to both links until overridden per link via `withTopoBomPick`.
    let items: Record<string, string> | undefined = { 'aec-800g': 'aec-x' };
    items = withTopoBomPick(dualAec, items, linkPickKey('west'), 'aec-9w', 'aec-800g');
    expect(items).toEqual({ 'link:east': 'aec-x', 'link:west': 'aec-9w' });
    const dualBom = estimateTopoBom(dualLib, dualAec, { items });
    expect(dualBom.cableBom.map((r) => [r.link, r.itemId, r.unitW, r.qty, r.totalW])).toEqual([
      ['east', 'aec-x', 14, 4, 56],
      ['west', 'aec-9w', 18, 4, 72],
    ]);

    // Switching `west` to passive `dac-800g` ignores stale `'link:west': 'aec-9w'` (`itemId !== 'dac-800g'`).
    const switched = parseVirtual(dualAec.links.length ? `device_set_groups:
  a: { role: leaf, count: 2, device_type: switch-64x800g-osfp, ports: { p1: etp{1-2}, p2: etp{3-4} } }
  b: { role: spine, count: 2, device_type: switch-64x800g-osfp, ports: { p1: etp{1-2}, p2: etp{3-4} } }
topo:
  - { name: east, from: { group: a, ports: p1 }, to: { group: b, ports: p1 }, pattern: { type: mesh, per_pair: 1 }, cable: aec-800g }
  - { name: west, from: { group: a, ports: p2 }, to: { group: b, ports: p2 }, pattern: { type: mesh, per_pair: 1 }, cable: dac-800g }
` : '');
    const switchedBom = estimateTopoBom(dualLib, switched, { items });
    expect(switchedBom.cableBom[1]).toMatchObject({
      link: 'west',
      cableId: 'dac-800g',
      itemId: 'dac-800g--generic',
      unitW: 0,
      totalW: 0,
    });
  });
  it('lists a group without a device type by its role; uneven sets give an upper bound', () => {
    const u = parseVirtual(`device_set_groups:
  s: { role: x, count: 72, partitions: [ { key: p, sizes: { "1": 54, "2": 18 } } ], ports: { n: e{1-2} } }
  t:
    role: y
    count: 4
    device_type: switch-64x800g-osfp
    partitions: [ { key: p, count: 2 } ]
    ports: { d: { ports: e{1-60}, optic: ${O} } }
topo:
  - { name: l, from: { group: s, key: "\${p}", ports: n }, to: { group: t, key: "\${p}", ports: d }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(hardwareProblems(lib, u)).toEqual([]);
    const b = estimateTopoBom(lib, u, {});
    // Both run the cages at 1x800G; the profile that sets them wins over native defaults.
    expect(b.groups[1].profileName).toBe('All 1x800G');
    expect(b.lines.map((l) => [l.item, l.qty, l.notes[0]])).toEqual([
      ['x (no device type)', 72, 's 72'],
      [swName, 4, 't 4'],
      [lib.optics.get(O)!.name, 216, 't d 4 × ≤54'],
    ]);
    // 54 + 54 + 18 + 18 links: the t0 switches of the small set use 18 ports, not 54.
    expect(b.groups.map((g) => g.pools[0].exact)).toEqual([true, false]);
  });
  it('counts a cage two pools share once, under the first pool', () => {
    const u = parseVirtual(`device_set_groups:
  x:
    role: x
    count: 1
    device_type: switch-64x800g-osfp
    ports: { a: { ports: etp1{a-b}, optic: ${O} }, b: { ports: etp1{c-d}, optic: ${O} } }
  y: { role: y, count: 2, ports: { p: q{1-4} } }
topo:
  - { name: l1, from: { group: x, ports: a }, to: { group: y, ports: p }, pattern: { type: mesh, per_pair: 1 } }
  - { name: l2, from: { group: x, ports: b }, to: { group: y, ports: p }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(estimateTopoBom(lib, u, {}).groups[0].pools.map((p) => [p.pool, p.ports, p.cages, p.optics.length])).toEqual([['a', 2, 1, 1], ['b', 2, 0, 0]]);
  });
  it('shows the derivation column and Qty with thousands separators', () => {
    expect(topoBomColumns([]).map((c) => c.header)).toEqual(['Item', 'Category', 'Vendor / Model (PN)', 'Qty', 'Derivation', 'Power/pcs', 'Total W']);
    const optic = lib.optics.get(O)!.name;
    expect(topoBomColumns([]).map((c) => c.cell(bom.lines[3]))).toEqual([optic, 'Optic', `Generic ${optic}`, '20', 't down 4 × 2 + t up 4 × 1 + u down 2 × 4', '', '']);
    // Power of one piece (the picked item's typical W), then Qty x that; both shown as power in the table.
    expect(topoBomColumns([]).slice(-2).map((c) => [c.cell(bom.lines[1]), c.power])).toEqual([[100, true], [600, true]]);
    expect(topoBomColumns([]).find((c) => c.header === 'Qty')!.cell({ ...bom.lines[0], qty: 16384 })).toBe('16,384');
  });

  it('validates physical receptacle fanout and shuffle topology (4x4, 2x2, 1x1, 2xDR4+ dual-receptacle, 1x4 LC breakout, DAC breakout, partial pods, and CSV export)', () => {
    // Include a female-to-female 20x MPO-8 straight trunk so we verify straight trunks decompose into 1x1 fiberMap components too.
    const femaleStraightTrunk: CableMedia = {
      schema: 'dc-lab/cable@1',
      id: 'mpo8f-20x20-trunk-smf',
      name: '20x MPO-8F to 20x MPO-8F SMF straight trunk (160F, Type B)',
      type: 'fiber-sm',
      fiberCount: 160,
      mapping: 'straight',
      polarity: 'B',
      color: '#3b82f6',
      ends: {
        a: { count: 20, connector: 'MPO-8', fibers: 8, gender: 'female' },
        b: { count: 20, connector: 'MPO-8', fibers: 8, gender: 'female' },
      },
    };
    const mpoPatchSku: ItemVariant = {
      id: 'mpo8-patch-sku',
      name: 'MPO-8 Patch SKU',
      target: 'cable',
      itemId: 'mpo8-smf',
      vendor: 'Generic Fiber',
      model: 'PATCH-MPO8-SMF',
      properties: {},
    };
    const fanoutLib = new Library(
      BUILTIN_CATALOG_FOR_TESTS,
      { ...emptyProject(), cableMedia: [femaleStraightTrunk], variants: [mpoPatchSku] },
      [],
      {},
      {
        'switch-64x800g-osfp': {
          defaultProfileId: 'default',
          breakoutProfiles: [
            profile('default', 'Default', {}),
            profile('w2', 'All 2x400G', { osfp: { mode: '2x400G', opticId: O } }),
            profile('w8', 'All 8x100G', { osfp: { mode: '8x100G', opticId: O } }),
          ],
        },
        'server-gpu-8u': {
          defaultProfileId: 'default',
          breakoutProfiles: [
            profile('default', 'Default', {}),
            profile('s4', 'All 4x100G', { fe: { mode: '4x100G', opticId: Q } }),
            profile('s200', 'All 1x200G', { fe: { mode: '1x200G' } }),
          ],
        },
        'switch-32x400g-qsfpdd': {
          defaultProfileId: 'default',
          breakoutProfiles: [
            profile('default', 'Default', {}),
            profile('q2', 'All 2x200G', { qsfpdd: { mode: '2x200G' } }),
          ],
        },
      },
    );

    // 1. 4x100G QSFP112 DR4 (`server` `nic`) <-> 4 x 8x100G OSFP 2xDR4+ IHS (`t0` `down`) (`4x4` cross-fanout):
    //    `compatibleLinkCables` offers ONLY `mpo8-4x4-shuffle-smf` (excluding `mpo8-smf`, `mpo12-smf`, straight trunks,
    //    `mpo12-4xlc-smf-breakout`, `mpo8-2x2-shuffle-smf`, and `mpo8-4x2-shuffle-smf`).
    const mesh4x4Src = (cableLine = '') => `device_set_groups:
  server:
    role: server
    count: 4
    device_type: server-gpu-8u
    ports:
      nic: { ports: "fe1{a-d}", optic: ${Q} }
  t0:
    role: tor
    count: 4
    device_type: switch-64x800g-osfp
    ports:
      down: { ports: "etp1{a-d}", optic: ${O} }
topo:
  - name: server-t0
    from: { group: server, ports: nic }
    to:   { group: t0, ports: down }
    pattern: { type: mesh, per_pair: 1 }${cableLine ? `\n    cable: ${cableLine}` : ''}
`;
    const v4x4 = parseVirtual(mesh4x4Src());
    expect(v4x4.problems).toEqual([]);
    expect(hardwareProblems(fanoutLib, v4x4)).toEqual([]);
    expect(compatibleLinkCables(fanoutLib, v4x4, v4x4.links[0]).map((c) => c.id)).toEqual(['mpo8-4x4-shuffle-smf']);

    // Setting `cable: mpo8-smf` on the 4x4 mesh reports a `hardwareProblems` error, sets `Link BOM` `qty = 0`,
    // and leaves `Cable` / `Cable PN` blank in `expandTopoConnections` / `connectionsToCsv`.
    const v4x4Bad = parseVirtual(mesh4x4Src('mpo8-smf'));
    expect(hardwareProblems(fanoutLib, v4x4Bad).map((p) => p.message)).toEqual([
      `server-t0: ${fanoutLib.cableMedia.get('mpo8-smf')!.name} connects 1×1 receptacles per assembly, server nic → t0 down fans out 4×4`,
    ]);
    const bad4x4Bom = estimateTopoBom(fanoutLib, v4x4Bad, { items: { [linkPickKey('server-t0')]: 'mpo8-patch-sku' } });
    expect(bad4x4Bom.cableBom[0]).toMatchObject({
      link: 'server-t0',
      cableId: 'mpo8-smf',
      qty: 0,
      derivation: '',
      totalW: 0,
    });
    const bad4x4Rows = expandTopoConnections(fanoutLib, v4x4Bad);
    expect(bad4x4Rows).toHaveLength(16);
    expect(bad4x4Rows.every((r) => r.cableId === '' && r.cableName === '')).toBe(true);
    const bad4x4Csv = connectionsToCsv(
      bad4x4Rows,
      new Map(bad4x4Bom.cableBom.map((r) => [r.linkIndex, r.vendorModel])),
    );
    const bad4x4DataLines = bad4x4Csv.split('\n').slice(1);
    expect(bad4x4DataLines).toHaveLength(16);
    expect(bad4x4DataLines.every((line) => line.endsWith(',,'))).toBe(true);

    // Valid `mpo8-4x4-shuffle-smf` passes with 0 problems and `qty = 1` (`16 ÷ 16`).
    const v4x4Good = parseVirtual(mesh4x4Src('mpo8-4x4-shuffle-smf'));
    expect(hardwareProblems(fanoutLib, v4x4Good)).toEqual([]);
    expect(estimateTopoBom(fanoutLib, v4x4Good, {}).cableBom[0]).toMatchObject({
      cableId: 'mpo8-4x4-shuffle-smf',
      perCable: 16,
      qty: 1,
    });

    // 2. 2x2 (`per_pair: 2` -> `mpo8-2x2-shuffle-smf` ONLY; rejects `4x4`, `4x2`, and `1x1` patches).
    const v2x2 = parseVirtual(`device_set_groups:
  server:
    role: server
    count: 2
    device_type: server-gpu-8u
    ports:
      nic: { ports: "fe1{a-d}", optic: ${Q} }
  t0:
    role: tor
    count: 2
    device_type: switch-64x800g-osfp
    ports:
      down: { ports: "etp1{a-d}", optic: ${O} }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: mesh, per_pair: 2 } }
`);
    expect(compatibleLinkCables(fanoutLib, v2x2, v2x2.links[0]).map((c) => c.id)).toEqual(['mpo8-2x2-shuffle-smf']);
    expect(orientLinkCable(fanoutLib, v2x2, v2x2.links[0], fanoutLib.cableMedia.get('mpo8-4x4-shuffle-smf')!).problem)
      .toContain('carries at most 1 lane per receptacle pair, server nic → t0 down runs 2 parallel links per pair');

    // 3. 1x1 (`per_pair: 4` -> `mpo8-smf` / `mpo12-smf` / female straight trunk `1x1`, rejecting all shuffles).
    const v1x1 = parseVirtual(`device_set_groups:
  server:
    role: server
    count: 1
    device_type: server-gpu-8u
    ports:
      nic: { ports: "fe1{a-d}", optic: ${Q} }
  t0:
    role: tor
    count: 1
    device_type: switch-64x800g-osfp
    ports:
      down: { ports: "etp1{a-d}", optic: ${O} }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: mesh, per_pair: 4 } }
`);
    expect(compatibleLinkCables(fanoutLib, v1x1, v1x1.links[0]).map((c) => c.id)).toEqual([
      'mpo8f-20x20-trunk-smf',
      'mpo12-smf',
      'mpo8-smf',
    ]);
    expect(compatibleLinkCables(lib, v1x1, v1x1.links[0]).map((c) => c.id)).toEqual(['mpo12-smf', 'mpo8-smf']);
    expect(orientLinkCable(fanoutLib, v1x1, v1x1.links[0], fanoutLib.cableMedia.get('mpo8-2x2-shuffle-smf')!).problem)
      .toContain('carries at most 2 lanes per receptacle pair, server nic → t0 down runs 4 parallel links per pair');

    // 4. `2xDR4+` dual-receptacle:
    //    - `2x400G` (`1` lane per MPO receptacle -> `etp1a` and `etp1b` sit on separate receptacles `#0` and `#1`, so `mpo12-smf` is valid);
    //    - `8x100G` (`4` lanes per MPO receptacle -> `etp1{a-d}` -> t0-1 and `etp1{e-h}` -> t0-2 sit on `#0` and `#1`, so `mpo12-smf` is valid).
    const shippedLib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());
    const dual2x400 = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 2
    device_type: switch-64x800g-osfp
    ports:
      up: { ports: "etp1{a,b}", optic: ${O} }
  spine:
    role: spine
    count: 2
    device_type: switch-64x800g-osfp
    ports:
      down: { ports: "etp1{a,b}", optic: ${O} }
topo:
  - { name: t0-spine, from: { group: t0, ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-smf }
`);
    expect(hardwareProblems(shippedLib, dual2x400)).toEqual([]);
    expect(compatibleLinkCables(shippedLib, dual2x400, dual2x400.links[0]).map((c) => c.id)).toContain('mpo12-smf');

    const dual8x100 = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 1
    device_type: switch-64x800g-osfp
    ports:
      up: { ports: "etp1{a-h}", optic: ${O} }
  spine:
    role: spine
    count: 2
    device_type: switch-64x800g-osfp
    ports:
      down: { ports: "etp1{a-d}", optic: ${O} }
topo:
  - { name: t0-spine, from: { group: t0, ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 4 }, cable: mpo12-smf }
`);
    expect(hardwareProblems(shippedLib, dual8x100)).toEqual([]);
    expect(compatibleLinkCables(shippedLib, dual8x100, dual8x100.links[0]).map((c) => c.id)).toEqual(['mpo12-smf', 'mpo8-smf']);

    // 5. `1x4` LC breakout (`mpo12-4xlc-smf-breakout`): valid on `1x4`, rejected on `2x2` cross-fanout (`|U_c| > 1 && |V_c| > 1`).
    const dualLc200g = {
      schema: 'dc-lab/optic@1' as const,
      id: 'qsfpdd-400g-4xlr-test',
      name: '400G QSFP-DD 4x100G-LR (LC)',
      packaging: 'module' as const,
      formFactor: 'QSFP-DD',
      speedGbps: 400,
      reach: '4xLR',
      fiberConnector: 'LC',
      reachM: 2000,
      powerW: 5,
    };
    const boLib = new Library(
      BUILTIN_CATALOG_FOR_TESTS,
      { ...emptyProject(), optics: [dualLc200g] },
      [],
      {},
      {
        'server-gpu-8u': {
          defaultProfileId: 'default',
          breakoutProfiles: [
            profile('default', 'Default', {}),
            profile('s4', 'All 4x100G', { fe: { mode: '4x100G', opticId: Q } }),
          ],
        },
        'switch-32x400g-qsfpdd': {
          defaultProfileId: 'default',
          breakoutProfiles: [
            profile('default', 'Default', {}),
            profile('lc2', 'All 4x100G', { qsfpdd: { mode: '4x100G' } }),
          ],
        },
      },
    );
    const boValid = parseVirtual(`device_set_groups:
  server:
    role: server
    count: 2
    device_type: server-gpu-8u
    ports:
      nic: { ports: "fe1{a-d}", optic: ${Q} }
  t0:
    role: tor
    count: 4
    device_type: switch-64x100g-qsfp28
    ports:
      down: { ports: "etp{1-2}", optic: qsfp28-100g-dr }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: mesh, per_pair: 1 } }
`);
    // Each `t0` uses `etp1` (for `server-1`) and `etp2` (for `server-2`) -> two independent `1x4` components, so `mpo12-4xlc-smf-breakout` is valid.
    expect(compatibleLinkCables(boLib, boValid, boValid.links[0]).map((c) => c.id)).toEqual(['mpo12-4xlc-smf-breakout']);

    const boCrossRejected = parseVirtual(`device_set_groups:
  server:
    role: server
    count: 2
    device_type: server-gpu-8u
    ports:
      nic: { ports: "fe1{a,b}", optic: ${Q} }
  t0:
    role: tor
    count: 2
    device_type: switch-32x400g-qsfpdd
    ports:
      down: { ports: "qsfpdd1{a,b}", optic: qsfpdd-400g-4xlr-test }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-4xlc-smf-breakout }
`);
    expect(compatibleLinkCables(boLib, boCrossRejected, boCrossRejected.links[0])).toEqual([]);
    expect(hardwareProblems(boLib, boCrossRejected).map((p) => p.message)).toEqual([
      `server-t0: ${boLib.cableMedia.get('mpo12-4xlc-smf-breakout')!.name} connects 1×4 receptacles per assembly, server nic → t0 down fans out 2×2`,
    ]);

    // 6. `1x1` vs breakout DAC on broken-out cages:
    //    - `2x200G` QSFP-DD -> 2 x `1x200G` servers: `dac-400g-qsfpdd-2x200g` valid;
    //    - 2 x `2x200G` QSFP-DD switches cross-meshed (`2x2`): `dac-400g-qsfpdd` (`1x1`) rejected, whereas `1x1` (`per_pair: 2`) accepts `dac-400g-qsfpdd`.
    const dacBreakout = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 1
    device_type: switch-32x400g-qsfpdd
    ports:
      down: "qsfpdd1{a,b}"
  server:
    role: server
    count: 2
    device_type: server-gpu-8u
    ports:
      nic: fe1
topo:
  - { name: server-t0, from: { group: t0, ports: down }, to: { group: server, ports: nic }, pattern: { type: mesh, per_pair: 1 }, cable: dac-400g-qsfpdd-2x200g }
`);
    expect(hardwareProblems(fanoutLib, dacBreakout)).toEqual([]);
    expect(compatibleLinkCables(fanoutLib, dacBreakout, dacBreakout.links[0]).map((c) => c.id)).toEqual(['dac-400g-qsfpdd-2x200g']);

    const dacCross2x2 = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 2
    device_type: switch-32x400g-qsfpdd
    ports:
      up: "qsfpdd1{a,b}"
  spine:
    role: spine
    count: 2
    device_type: switch-32x400g-qsfpdd
    ports:
      down: "qsfpdd1{a,b}"
topo:
  - { name: t0-spine, from: { group: t0, ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: dac-400g-qsfpdd }
`);
    expect(compatibleLinkCables(fanoutLib, dacCross2x2, dacCross2x2.links[0])).toEqual([]);
    expect(hardwareProblems(fanoutLib, dacCross2x2).map((p) => p.message)).toEqual([
      `t0-spine: ${fanoutLib.cableMedia.get('dac-400g-qsfpdd')!.name} connects 1×1 receptacles per assembly, t0 up → spine down fans out 2×2`,
    ]);

    const dacPair1x1 = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 1
    device_type: switch-32x400g-qsfpdd
    ports:
      up: "qsfpdd1{a,b}"
  spine:
    role: spine
    count: 1
    device_type: switch-32x400g-qsfpdd
    ports:
      down: "qsfpdd1{a,b}"
topo:
  - { name: t0-spine, from: { group: t0, ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 2 }, cable: dac-400g-qsfpdd }
`);
    expect(hardwareProblems(fanoutLib, dacPair1x1)).toEqual([]);
    expect(compatibleLinkCables(fanoutLib, dacPair1x1, dacPair1x1.links[0]).map((c) => c.id)).toContain('dac-400g-qsfpdd');

    // 7. Partially populated shuffle pods (`2` su pods x [2 servers x 4 t0] = 16 links, `usedToReceptacles = 8`):
    //    `estimateCables` counts `Math.ceil(8 / 4) = 2` `mpo8-4x4-shuffle-smf` assemblies rather than `Math.ceil(16 / 16) = 1`.
    const partialShufflePods = parseVirtual(`device_set_groups:
  server:
    role: server
    count: 4
    partitions: [ { key: su, count: 2 } ]
    device_type: server-gpu-8u
    ports:
      nic: { ports: "fe1{a-d}", optic: ${Q} }
  t0:
    role: tor
    count: 8
    partitions: [ { key: su, count: 2 } ]
    device_type: switch-64x800g-osfp
    ports:
      down: { ports: "etp1{a,b}", optic: ${O} }
topo:
  - { name: server-t0, from: { group: server, key: "\${su}", ports: nic }, to: { group: t0, key: "\${su}", ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo8-4x4-shuffle-smf }
`);
    expect(hardwareProblems(fanoutLib, partialShufflePods)).toEqual([]);
    const partialBom = estimateTopoBom(fanoutLib, partialShufflePods, {});
    expect(partialBom.cableBom[0]).toMatchObject({
      link: 'server-t0',
      cableId: 'mpo8-4x4-shuffle-smf',
      perCable: 16,
      qty: 2,
      derivation: 'server-t0 8 receptacles ÷ 4',
    });

    // 8. Unresolved peer group (`no device_type` yet on `t0` with `optic` set):
    //    `server`'s resolved `4x100G` DR4 receptacle fanning out to 4 peer endpoints still rejects `mpo8-smf` (`1x4`).
    const unresolvedPeer = parseVirtual(`device_set_groups:
  server:
    role: server
    count: 1
    device_type: server-gpu-8u
    ports:
      nic: { ports: "fe1{a-d}", optic: ${Q} }
  t0:
    role: tor
    count: 4
    ports:
      down: { ports: p1, optic: qsfp28-100g-psm4 }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo8-smf }
`);
    expect(hardwareProblems(fanoutLib, unresolvedPeer).map((p) => p.message)).toEqual([
      `server-t0: ${fanoutLib.cableMedia.get('mpo8-smf')!.name} connects 1×1 receptacles per assembly, server nic → t0 down fans out 1×4`,
    ]);
  });

  it('unifies Device + Link BOM CSV and assigns globally unique physical Cable IDs in Connections CSV with strict 1:1 BOM Qty conservation', () => {
    const skuAecA: ItemVariant = {
      id: 'aec-acme-a',
      name: 'Acme AEC 2M',
      target: 'cable',
      itemId: 'aec-800g',
      vendor: 'Acme',
      model: 'SKU-AEC-2M',
      properties: { sku: 'ACME-2M' },
      specs: { typicalW: 6 },
    };
    const skuAecB: ItemVariant = {
      id: 'aec-acme-b',
      name: 'Acme AEC 5M',
      target: 'cable',
      itemId: 'aec-800g',
      vendor: 'Acme',
      model: 'SKU-AEC-5M',
      properties: { sku: 'ACME-5M' },
      specs: { typicalW: 10 },
    };
    const skuSw: ItemVariant = {
      id: 'sw-acme-64',
      name: 'Acme Switch',
      target: 'device',
      itemId: 'switch-64x800g-osfp',
      vendor: 'Acme',
      model: 'SKU-SW-64',
      properties: { sku: 'ACME-SW64' },
      specs: {},
    };
    const skuOptic: ItemVariant = {
      id: 'opt-acme-dr4',
      name: 'Acme Optic',
      target: 'optic',
      itemId: Q,
      vendor: 'Acme',
      model: 'SKU-OPT-DR4',
      properties: { sku: 'ACME-DR4' },
      specs: {},
    };
    const propDefs: import('../properties/types').PropertyDef[] = [
      { id: 'sku', name: 'SKU', type: 'text', appliesTo: ['device', 'optic', 'cable'], showInBom: true },
    ];

    const mpo12Trunk8x = {
      ...BUILTIN_CATALOG_FOR_TESTS.cableMedia.find((c) => c.id === 'mpo12-smf')!,
      id: 'mpo12-8x-trunk-smf',
      name: '8x MPO-12F to 8x MPO-12F SMF trunk (96F, Type B)',
      fiberCount: 96,
      ends: {
        a: { count: 8, connector: 'MPO-12' as const, gender: 'female' as const, polish: 'APC' as const },
        b: { count: 8, connector: 'MPO-12' as const, gender: 'female' as const, polish: 'APC' as const },
      },
    };

    const testLib = new Library(
      BUILTIN_CATALOG_FOR_TESTS,
      {
        ...emptyProject(),
        cableMedia: [mpo12Trunk8x],
        variants: [skuAecA, skuAecB, skuSw, skuOptic],
      },
      [],
      {},
      {
        'server-gpu-8u': {
          defaultProfileId: 'd',
          breakoutProfiles: [
            { id: 'd', name: 'All 4x100G', groupDefaults: { fe: { mode: '4x100G', reach: 'DR4' } }, overrides: {} },
            { id: 'lc100', name: '1x100G LR', groupDefaults: { fe: { mode: '1x100G', reach: 'LR' } }, overrides: {} },
          ],
        },
        'switch-64x800g-osfp': {
          defaultProfileId: 'd',
          breakoutProfiles: [
            { id: 'd', name: 'All 8x100G', groupDefaults: { osfp: { mode: '8x100G', reach: '2xDR4' } }, overrides: {} },
            { id: 'dr8', name: 'All 1x800G 2xDR4', groupDefaults: { osfp: { mode: '1x800G', reach: '2xDR4' } }, overrides: {} },
            { id: 'dac800', name: 'All 1x800G DAC', groupDefaults: { osfp: { mode: '1x800G', reach: '' } }, overrides: {} },
          ],
        },
        'switch-32x400g-qsfpdd': {
          defaultProfileId: 'd',
          breakoutProfiles: [
            { id: 'd', name: '1x400G DR4', groupDefaults: { qsfpdd: { mode: '1x400G', reach: 'DR4' } }, overrides: {} },
          ],
        },
      },
    );

    const complexTopo = parseVirtual(`device_set_groups:
  server:
    role: server
    count: 8
    partitions: [ { key: su, count: 2 } ]
    device_type: server-gpu-8u
    ports:
      nic: { ports: "fe1{a-d}", optic: ${Q} }
      par: { ports: "fe2{a-d}", optic: ${Q} }
  t0:
    role: tor
    count: 8
    partitions: [ { key: su, count: 2 } ]
    device_type: switch-64x800g-osfp
    ports:
      down: { ports: "etp1{a-d}", optic: ${O} }
      par:  { ports: "etp2{a-d}", optic: ${O} }
  lc_srv:
    role: server
    count: 2
    device_type: server-gpu-8u
    ports:
      nic: { ports: "fe1{a-d}", optic: ${Q} }
  bo_tor:
    role: tor
    count: 4
    device_type: switch-64x100g-qsfp28
    ports:
      down: { ports: "etp{1-2}", optic: qsfp28-100g-dr }
  trunk_a:
    role: tor
    count: 1
    device_type: switch-32x400g-qsfpdd
    ports:
      up: { ports: "qsfpdd{1-12}", optic: qsfpdd-400g-dr4 }
  trunk_b:
    role: spine
    count: 1
    device_type: switch-32x400g-qsfpdd
    ports:
      down: { ports: "qsfpdd{1-12}", optic: qsfpdd-400g-dr4 }
  dr4_a:
    role: tor
    count: 1
    device_type: switch-64x800g-osfp
    ports:
      up: { ports: "etp{1-2}", optic: ${O} }
  dr4_b:
    role: spine
    count: 1
    device_type: switch-64x800g-osfp
    ports:
      down: { ports: "etp{1-2}", optic: ${O} }
  aec_sw:
    role: spine
    count: 2
    device_type: switch-64x800g-osfp
    ports:
      p1: etp1
      p2: etp2
      p3: etp3
      p4: etp4
  untyped:
    role: edge
    count: 2
    ports:
      ext: p1
topo:
  - { name: server-t0, from: { group: server, key: "\${su}", ports: nic }, to: { group: t0, key: "\${su}", ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo8-4x4-shuffle-smf }
  - { name: par-mpo, from: { group: server, ports: par, filters: { su: 1 } }, to: { group: t0, ports: par, filters: { su: 1 } }, pattern: { type: round-robin, per_pair: 4 }, cable: mpo8-smf }
  - { name: bo-lc, from: { group: lc_srv, ports: nic }, to: { group: bo_tor, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-4xlc-smf-breakout }
  - { name: trunk-link, from: { group: trunk_a, ports: up }, to: { group: trunk_b, ports: down }, pattern: { type: mesh, per_pair: 12 }, cable: mpo12-8x-trunk-smf }
  - { name: dual-dr4, from: { group: dr4_a, ports: up }, to: { group: dr4_b, ports: down }, pattern: { type: mesh, per_pair: 2 }, cable: mpo8-smf }
  - { name: aec-east, from: { group: aec_sw, ports: p1 }, to: { group: aec_sw, ports: p1 }, pattern: { type: mesh, per_pair: 1 }, cable: aec-800g }
  - { name: aec-west, from: { group: aec_sw, ports: p2 }, to: { group: aec_sw, ports: p2 }, pattern: { type: mesh, per_pair: 1 }, cable: aec-800g }
  - { name: aec-long, from: { group: aec_sw, ports: p3 }, to: { group: aec_sw, ports: p3 }, pattern: { type: mesh, per_pair: 1 }, cable: aec-800g }
  - { name: bad-cable, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: round-robin, per_pair: 1 }, cable: dac-800g }
  - { name: unconfigured-ext, from: { group: untyped, ports: ext }, to: { group: untyped, ports: ext }, pattern: { type: mesh, per_pair: 1 } }
`);

    const hw = topoHardware(testLib, complexTopo);
    const bomComplex = estimateTopoBom(
      testLib,
      complexTopo,
      {
        items: {
          'switch-64x800g-osfp': 'sw-acme-64',
          [Q]: 'opt-acme-dr4',
          [linkPickKey('aec-east')]: 'aec-acme-a',
          [linkPickKey('aec-west')]: 'aec-acme-a',
          [linkPickKey('aec-long')]: 'aec-acme-b',
        },
      },
      hw,
    );

    const conns = expandTopoConnections(testLib, complexTopo, hw);
    const byLink = (name: string) => conns.filter((c) => c.linkName === name);

    // 1. 4x4 shuffle (`2` su pods x 16 connections): Pod 1 shares `server-t0-01`, Pod 2 shares `server-t0-02`!
    const shuffleConns = byLink('server-t0');
    expect(shuffleConns).toHaveLength(32);
    expect(new Set(shuffleConns.slice(0, 16).map((c) => c.cableInstanceId))).toEqual(new Set(['server-t0-01']));
    expect(new Set(shuffleConns.slice(16, 32).map((c) => c.cableInstanceId))).toEqual(new Set(['server-t0-02']));

    // 2. 4 parallel 100G lanes per MPO pair (`4` pairs x 4 lanes = 16 connections -> `par-mpo-01..04`, 4 rows each):
    const parConns = byLink('par-mpo');
    expect(parConns).toHaveLength(16);
    expect(new Set(parConns.slice(0, 4).map((c) => c.cableInstanceId))).toEqual(new Set(['par-mpo-01']));
    expect(new Set(parConns.slice(4, 8).map((c) => c.cableInstanceId))).toEqual(new Set(['par-mpo-02']));
    expect(new Set(parConns.slice(8, 12).map((c) => c.cableInstanceId))).toEqual(new Set(['par-mpo-03']));
    expect(new Set(parConns.slice(12, 16).map((c) => c.cableInstanceId))).toEqual(new Set(['par-mpo-04']));

    // 3. 1x4 LC breakout (`8` connections across 2 QSFP-DD cages -> `bo-lc-01` x4, `bo-lc-02` x4):
    const boConns = byLink('bo-lc');
    expect(boConns).toHaveLength(8);
    expect(boConns.slice(0, 4).map((c) => c.cableInstanceId)).toEqual(['bo-lc-01', 'bo-lc-01', 'bo-lc-01', 'bo-lc-01']);
    expect(boConns.slice(4, 8).map((c) => c.cableInstanceId)).toEqual(['bo-lc-02', 'bo-lc-02', 'bo-lc-02', 'bo-lc-02']);

    // 4. 8x MPO-12 trunk (`12` 1x400G links -> first 8 share `trunk-link-01`, remaining 4 share `trunk-link-02`):
    const trunkConns = byLink('trunk-link');
    expect(trunkConns).toHaveLength(12);
    expect(new Set(trunkConns.slice(0, 8).map((c) => c.cableInstanceId))).toEqual(new Set(['trunk-link-01']));
    expect(new Set(trunkConns.slice(8, 12).map((c) => c.cableInstanceId))).toEqual(new Set(['trunk-link-02']));

    // 5. 1x800G over 2xDR4 (`perCable = 0.5` -> 2 consecutive IDs per connection joined by `"; "`):
    const dualDr4Conns = byLink('dual-dr4');
    expect(dualDr4Conns.map((c) => c.cableInstanceId)).toEqual([
      'dual-dr4-01; dual-dr4-02',
      'dual-dr4-03; dual-dr4-04',
    ]);

    // 6. Incompatible (`bad-cable`) and unconfigured (`unconfigured-ext`) links are present with empty `cableInstanceId`:
    expect(byLink('bad-cable').length).toBeGreaterThan(0);
    expect(byLink('bad-cable').every((c) => c.cableInstanceId === '' && c.cableName === '')).toBe(true);
    expect(byLink('unconfigured-ext')).toHaveLength(1);
    expect(byLink('unconfigured-ext')[0].cableInstanceId).toBe('');

    // 7. Strict 1:1 Conservation Invariant: per-link and global distinct `Cable ID` tokens === `Link BOM` `qty`!
    const allDistinctCableIds = new Set<string>();
    for (const row of bomComplex.cableBom) {
      const linkTokens = new Set<string>();
      for (const c of conns) {
        if (c.linkIndex !== row.linkIndex || !c.cableInstanceId) continue;
        for (const tok of c.cableInstanceId.split('; ')) {
          if (tok) {
            linkTokens.add(tok);
            allDistinctCableIds.add(tok);
          }
        }
      }
      expect(linkTokens.size, `Link "${row.link}" distinct Cable IDs must equal Link BOM qty`).toBe(row.qty);
    }
    const totalBomCables = bomComplex.cableBom.reduce((sum, r) => sum + r.qty, 0);
    expect(allDistinctCableIds.size).toBe(totalBomCables);

    // Verify `connectionsToCsv` includes `Cable ID` column right before `Cable` + `Cable PN`:
    const cablePnByLink = new Map(
      bomComplex.cableBom.map((row) => [row.linkIndex, row.perCable !== undefined ? row.vendorModel : '']),
    );
    const connCsv = connectionsToCsv(conns, cablePnByLink);
    expect(connCsv.split('\n')[0]).toContain(',Speed,Cable ID,Cable,Cable PN');
    expect(connCsv).toContain(',100G,server-t0-01,');
    expect(connCsv).toContain(',800G,dual-dr4-01; dual-dr4-02,');

    // 8. Duplicate link names in YAML disambiguate `<linkPrefix>` cleanly so `Cable ID`s remain globally unique:
    const dupLinksTopo = parseVirtual(`device_set_groups:
  a: { role: tor, count: 2, device_type: switch-64x800g-osfp, ports: { p1: etp1, p2: etp2, p3: etp3 } }
  b: { role: spine, count: 2, device_type: switch-64x800g-osfp, ports: { p1: etp1, p2: etp2, p3: etp3 } }
topo:
  - { name: dup,   from: { group: a, ports: p1 }, to: { group: b, ports: p1 }, pattern: { type: round-robin, per_pair: 1 }, cable: aec-800g }
  - { name: dup,   from: { group: a, ports: p2 }, to: { group: b, ports: p2 }, pattern: { type: round-robin, per_pair: 1 }, cable: aec-800g }
  - { name: dup-2, from: { group: a, ports: p3 }, to: { group: b, ports: p3 }, pattern: { type: round-robin, per_pair: 1 }, cable: aec-800g }
`);
    const dupConns = expandTopoConnections(testLib, dupLinksTopo);
    const dupIds = dupConns.map((c) => c.cableInstanceId);
    expect(dupIds).toEqual(['dup-01', 'dup-02', 'dup-3-01', 'dup-3-02', 'dup-2-01', 'dup-2-02']);
    expect(new Set(dupIds).size).toBe(6);

    // 9. Unified BOM CSV (`buildUnifiedTopoBomLines` / `unifiedTopoBomToCsv`):
    //    - Includes devices, untyped-group placeholder (`edge (no device type)`), and optics
    //    - Merges `aec-east` + `aec-west` (`aec-acme-a`, `Qty = 2`, `Derivation = "aec-east 1 + aec-west 1"`, `12 W/pcs`, `Total W = 24`)
    //    - Keeps `aec-long` (`aec-acme-b`, `Qty = 1`, `20 W/pcs`, `Total W = 20`) on its own row
    //    - Emits `unconfigured-ext (no cable)` placeholder (`Category = Cable`, `Qty = 1`, `0 W`)
    //    - Omits `bad-cable` (`qty === 0`)
    const unifiedLines = buildUnifiedTopoBomLines(testLib, bomComplex);
    expect(unifiedLines.find((l) => l.item === 'edge (no device type)')).toMatchObject({ qty: 2, unitW: 0 });
    expect(unifiedLines.find((l) => l.itemId === 'aec-acme-a')).toMatchObject({
      kind: 'cable',
      category: 'Cable',
      vendorModel: 'Acme SKU-AEC-2M',
      qty: 2,
      notes: ['aec-east 1 + aec-west 1'],
      unitW: 12,
    });
    expect(unifiedLines.find((l) => l.itemId === 'aec-acme-b')).toMatchObject({
      kind: 'cable',
      category: 'Cable',
      vendorModel: 'Acme SKU-AEC-5M',
      qty: 1,
      notes: ['aec-long 1'],
      unitW: 20,
    });
    expect(unifiedLines.find((l) => l.item === 'unconfigured-ext (no cable)')).toMatchObject({
      kind: 'cable',
      category: 'Cable',
      qty: 1,
      notes: ['unconfigured-ext 1'],
      unitW: 0,
    });
    expect(unifiedLines.some((l) => l.notes.some((n) => n.includes('bad-cable')))).toBe(false);

    const unifiedCsv = unifiedTopoBomToCsv(testLib, bomComplex, propDefs);
    expect(unifiedCsv.split('\n')[0]).toBe('Item,Category,Vendor / Model (PN),SKU,Qty,Derivation,Power/pcs,Total W');
    expect(unifiedCsv).toContain('Switch,Acme SKU-SW-64,ACME-SW64,');
    expect(unifiedCsv).toContain('Optic,Acme SKU-OPT-DR4,ACME-DR4,');
    expect(unifiedCsv).toContain('800G OSFP AEC,Cable,Acme SKU-AEC-2M,ACME-2M,2,aec-east 1 + aec-west 1,12,24');
    expect(unifiedCsv).toContain('800G OSFP AEC,Cable,Acme SKU-AEC-5M,ACME-5M,1,aec-long 1,20,20');
    expect(unifiedCsv).toContain('unconfigured-ext (no cable),Cable,,,1,unconfigured-ext 1,0,0');
  });
});

describe('topologies in the project file', () => {
  it('round-trips and defaults to an empty list', () => {
    expect(emptyProject().topologies).toEqual([]);
    const p = {
      ...emptyProject(),
      topologies: [
        {
          id: 't',
          source: [
            'schema: dc-lab/topology@1',
            'name: T',
            'device_set_groups:',
            '  a: { role: leaf, count: 1, ports: { p: p1 } }',
            '  b: { role: spine, count: 1, ports: { p: p1 } }',
            'view:',
            '  offsets:',
            '    a:',
            '      dx: 10',
            '      dy: -5',
            '  collapsed:',
            '    - b',
            'bom:',
            '  items:',
            '    dev: item',
            '',
          ].join('\n'),
        },
      ],
    };
    expect(normalizeProject(JSON.parse(serializeProject(p))).topologies).toEqual(p.topologies);
    expect(normalizeProject({}).topologies).toEqual([]);
  });
  it('drops device types and optics older files picked in the BOM pane (they are in the YAML now)', () => {
    const t = (bom: object) => normalizeProject({ topologies: [{ id: 't', name: 'T', source: '', bom }] }).topologies[0];
    expect(topologyBom(t({ devices: { a: 'd' }, optics: { 'a.p': 'o' }, items: { d: 'i' } }).source)).toEqual({ items: { d: 'i' } });
    expect(topologyBom(t({ devices: { a: 'd' } }).source)).toBeUndefined();
    expect('bom' in t({ devices: { a: 'd' }, items: { d: 'i' } })).toBe(false);
  });
});
