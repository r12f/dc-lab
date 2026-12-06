import { describe, expect, it } from 'vitest';
import { EXAMPLE_FILES_BY_REL_PATH } from '../../test/examples';
import {
  DEFAULT_OPTIONS,
  groupDevices,
  layoutDiagram,
  M,
  nestingChoices,
  shownNesting,
  type DevBox,
  type DiagramOptions,
  type GroupBox,
  type SetBox,
} from './diagram';
import { expandVirtualLinks } from './expand';
import { SAMPLE_TOPOLOGY } from './sample';
import { parseVirtual, type VirtualTopo } from './virtual';

function collectSetLabels(box: SetBox): string[] {
  const out: string[] = [];
  if (box.label) out.push(box.label);
  for (const child of box.sets) out.push(...collectSetLabels(child));
  return out;
}

function findDevAtPoint(devs: readonly DevBox[], pt: [number, number]): DevBox {
  const hit = devs.find(
    (d) => Math.abs(d.x + d.w / 2 - pt[0]) < 0.5 && (Math.abs(d.y - pt[1]) < 0.5 || Math.abs(d.y + d.h - pt[1]) < 0.5),
  );
  if (!hit) throw new Error(`No DevBox found at (${pt[0]}, ${pt[1]})`);
  return hit;
}

function expectMeshDiagramMatchesExpandedSubgraph(v: VirtualTopo, options: DiagramOptions = DEFAULT_OPTIONS): void {
  const diagram = layoutDiagram(v, options);
  const expanded = expandVirtualLinks(v.groups, v.links);
  const devsByGroup = new Map<string, DevBox[]>(diagram.boxes.map((b: GroupBox) => [b.group.name, groupDevices(b)]));

  v.links.forEach((link, linkIdx) => {
    if (link.pattern !== 'mesh') return;
    const fromDevs = devsByGroup.get(link.from.group) ?? [];
    const toDevs = devsByGroup.get(link.to.group) ?? [];
    const drawnFromMembers = new Set(fromDevs.map((d) => d.memberIdx).filter((m): m is number => m !== undefined));
    const drawnToMembers = new Set(toDevs.map((d) => d.memberIdx).filter((m): m is number => m !== undefined));
    const sameGroup = link.from.group === link.to.group;

    const actualPairs = diagram.lines
      .filter((ln) => ln.link === linkIdx)
      .map((ln) => {
        const a = findDevAtPoint(fromDevs, ln.from).memberIdx!;
        const b = findDevAtPoint(toDevs, ln.to).memberIdx!;
        return sameGroup ? `${Math.min(a, b)}<->${Math.max(a, b)}` : `${a}->${b}`;
      })
      .sort();

    const expectedSet = new Set<string>();
    for (const rp of expanded.get(link) ?? []) {
      if (!drawnFromMembers.has(rp.fromMemberIdx) || !drawnToMembers.has(rp.toMemberIdx)) continue;
      const key = sameGroup
        ? `${Math.min(rp.fromMemberIdx, rp.toMemberIdx)}<->${Math.max(rp.fromMemberIdx, rp.toMemberIdx)}`
        : `${rp.fromMemberIdx}->${rp.toMemberIdx}`;
      expectedSet.add(key);
    }
    if (!sameGroup) {
      expect(actualPairs, `link ${link.name} (${JSON.stringify(options.partition)})`).toEqual([...expectedSet].sort());
    } else {
      expect(new Set(actualPairs), `intra-group link ${link.name}`).toEqual(expectedSet);
    }
  });
}

describe('topology diagram layout', () => {
  const v = parseVirtual(SAMPLE_TOPOLOGY);
  const d = layoutDiagram(v);
  const box = (n: string, dd = d) => dd.boxes.find((b) => b.group.name === n)!;
  const sets = (b: GroupBox) => b.body.sets.map((s) => s.label.split(' · ')[0]);
  const labels = (b: GroupBox) => groupDevices(b).map((x) => x.label);

  it('stacks tiers bottom-up from the link direction without overlapping rules', () => {
    expect(box('server').y).toBeGreaterThan(box('t0').y);
    expect(box('t0').y).toBeGreaterThan(box('t1').y);
    expect(box('t1').y).toBeGreaterThan(box('t2').y);
    expect(d.rules).toHaveLength(3);
    const ys = d.rules.map((r) => r.y);
    expect(new Set(ys).size).toBe(ys.length);
  });

  it('splits a group by the mapped key, then the key it is reached by; three values at most', () => {
    expect(box('t0').nesting).toEqual(['plane', 'su']);
    expect(sets(box('t1'))).toEqual(['plane 1', 'plane 2', 'plane 4']);
    expect(box('t1').body.ellipses).toHaveLength(1);
    expect(sets(box('t0'))).toEqual(['plane 1', 'plane 5', 'plane 2', 'plane 6', 'plane 4', 'plane 8']);
    expect(box('t0').caption).toBe('plane 8 x 4 › su 4 x 1');
    expect(box('t0').body.sets[0].sets[0].sets.map((s) => s.label)).toEqual([
      'su 1 · 1 dev',
      'su 2 · 1 dev',
      'su 4 · 1 dev',
    ]);
    expect(labels(box('t0')).slice(0, 3)).toEqual(['1', '1', '1']);
    expect(groupDevices(box('t0')).slice(0, 3).map((x) => x.values.su)).toEqual(['1', '2', '4']);
    expect(sets(box('server'))).toEqual(['su 1', 'su 2', 'su 4']);
    expect(labels(box('server')).slice(0, 3)).toEqual(['1', '2', '16']);
  });

  it('draws device-to-device lines following the key, the map and the pattern', () => {
    const n = (li: number) => d.lines.filter((p) => p.link === li).length;
    expect(n(0)).toBe(54);
    expect(n(1)).toBe(54);
    const t12 = d.lines.filter((p) => p.link === 2);
    expect(t12).toHaveLength(9);
    const t2 = groupDevices(box('t2'));
    expect(t12.every((p) => Number(t2.find((x) => Math.abs(x.x + x.w / 2 - p.to[0]) < 1)!.label) <= 3)).toBe(true);
  });

  it('draws the port grids: up pools above the sets, down pools below, same columns', () => {
    const t0 = box('t0');
    const top = t0.grids.find((q) => q.side === 'top')!;
    const bottom = t0.grids.find((q) => q.side === 'bottom')!;
    expect(top.cols).toEqual(bottom.cols);
    expect(top.x).toBe(bottom.x);
    expect(top.y).toBeLessThan(t0.body.y);
    expect(bottom.y).toBeGreaterThan(t0.body.y);
    expect(top.pools).toEqual([{ name: 'up', ports: 8, used: 4, slots: 1 }]);
    expect(bottom.pools).toEqual([{ name: 'down', ports: 16, used: 16, slots: 2 }]);
    expect(top.cells.find((c) => c.port === 'etp1a')).toMatchObject({ other: 'down', otherUsed: true });
    expect(bottom.cells.find((c) => c.port === 'etp10a')).toMatchObject({ other: 'up', otherUsed: false });
    expect(top.cells.find((c) => c.port === 'etp9a')).toMatchObject({ pool: 'up', link: 1 });
  });

  it('moves a box by its saved offset, grows the drawing, and clamps to the top-left border', () => {
    const m = layoutDiagram(v, DEFAULT_OPTIONS, { offsets: { t2: { dx: 400, dy: 30 } } });
    expect(box('t2', m).x).toBe(box('t2').x + 400);
    expect(box('t2', m).y).toBe(box('t2').y + 30);
    expect(m.width).toBeGreaterThanOrEqual(box('t2', m).x + box('t2', m).w);
    const t2 = groupDevices(box('t2', m));
    expect(m.lines.filter((p) => p.link === 2).every((p) => t2.some((x) => Math.abs(x.x + x.w / 2 - p.to[0]) < 1))).toBe(
      true,
    );
    expect(box('t2', layoutDiagram(v, DEFAULT_OPTIONS, { offsets: { t2: { dx: -9999, dy: -9999 } } })).x).toBe(4);
  });

  it('collapses a box to its header and bundles its incident links', () => {
    const c = layoutDiagram(v, DEFAULT_OPTIONS, { collapsed: ['t1'] });
    const t1 = box('t1', c);
    expect(t1.collapsed).toBe(true);
    expect([t1.grids, groupDevices(t1)]).toEqual([[], []]);
    expect(t1.h).toBeLessThan(box('t1').h);
    const touching = c.lines.filter((p) => p.link === 1 || p.link === 2);
    expect(touching).toHaveLength(2);
    expect(touching.every((p) => p.bundle)).toBe(true);
    expect(c.lines.filter((p) => p.link === 0).every((p) => !p.bundle)).toBe(true);
  });

  it('names the device type in the box header and lets splits and port grids be configured per group', () => {
    const namedDiag = layoutDiagram(v, DEFAULT_OPTIONS, {}, { t1: '64x800G OSFP Switch' });
    const [plain, named] = [box('t1'), box('t1', namedDiag)];
    expect([plain.device, plain.head, named.device, named.head]).toEqual([
      undefined,
      M.head,
      '64x800G OSFP Switch',
      M.head + M.headLine,
    ]);
    expect([named.body.y - plain.body.y, named.h - plain.h]).toEqual([M.headLine, M.headLine]);
    expect(box('t1', layoutDiagram(v, DEFAULT_OPTIONS, { collapsed: ['t1'] }, { t1: 'X' })).h).toBe(M.head + M.headLine);

    const custom = layoutDiagram(v, { partition: { t0: 'su>plane', server: '' }, ports: false });
    expect(sets(box('t0', custom))).toEqual(['su 1', 'su 2', 'su 4']);
    expect(box('t0', custom).grids).toEqual([]);
    expect(box('server', custom).nesting).toEqual([]);
    expect(labels(box('server', custom))).toEqual(['1', '2', '64']);
  });

  it('draws flat finer partitions nested inside coarser ones and handles non-nesting flat splits without 0.0 dev sets', () => {
    const nested = parseVirtual(`schema: dc-lab/topology@1
name: flat-diagram
device_set_groups:
  server:
    role: server
    count: 129024
    partitions: [ { key: su, count: 512 }, { key: rack, count: 7168 } ]
    ports: { be: p1, fe: p2 }
  be_t0:
    role: tor
    count: 512
    partitions: [ { key: su, count: 512 } ]
    ports: { down: p{1-252} }
  fe_tor:
    role: tor
    count: 7168
    partitions: [ { key: rack, count: 7168 } ]
    ports: { down: p{1-18} }
topo:
  - { name: server-be, from: { group: server, key: "\${su}", ports: be }, to: { group: be_t0, key: "\${su}", ports: down }, pattern: { type: mesh, per_pair: 1 } }
  - { name: server-fe, from: { group: server, key: "\${rack}", ports: fe }, to: { group: fe_tor, key: "\${rack}", ports: down }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(nested.problems).toEqual([]);
    const server = nested.groups.find((g) => g.name === 'server')!;
    expect(nestingChoices(server)).toEqual(['su', 'rack', 'su>rack']);
    expect(shownNesting(server, DEFAULT_OPTIONS, nested)).toBe('su>rack');

    const diagram = layoutDiagram(nested, DEFAULT_OPTIONS, {}, {});
    expect(diagram.boxes.flatMap((b) => collectSetLabels(b.body)).some((lbl) => lbl.includes('0.0 dev') || lbl.includes(' 0 dev'))).toBe(
      false,
    );
    const serverBox = diagram.boxes.find((b) => b.group.name === 'server')!;
    expect(serverBox.caption).toBe('su 512 x 252 › rack 7168 x 18');
    expect(serverBox.body.sets.map((s) => s.label)).toEqual(['su 1 · 252 dev', 'su 2 · 252 dev', 'su 512 · 252 dev']);
    expect(serverBox.body.sets[0].sets[0].sets.map((s) => s.label)).toEqual([
      'rack 1 · 18 dev',
      'rack 2 · 18 dev',
      'rack 14 · 18 dev',
    ]);
    expect(serverBox.body.sets[1].sets[0].sets.map((s) => s.label)).toEqual([
      'rack 15 · 18 dev',
      'rack 16 · 18 dev',
      'rack 28 · 18 dev',
    ]);
    expect(serverBox.body.sets[2].sets[0].sets.map((s) => s.label)).toEqual([
      'rack 7155 · 18 dev',
      'rack 7156 · 18 dev',
      'rack 7168 · 18 dev',
    ]);
    nested.links.forEach((lnk, linkIdx) => {
      expect(diagram.lines.filter((ln) => ln.link === linkIdx).length, `${lnk.name} should draw lines`).toBeGreaterThan(0);
    });

    const nonNesting = parseVirtual(`device_set_groups:
  server: { role: server, count: 36, partitions: [ { key: su, count: 2 }, { key: rack, count: 3 } ], ports: { a: p1, b: p2 } }
  t_su: { role: tor, count: 2, partitions: [ { key: su, count: 2 } ], ports: { d: p{1-18} } }
  t_rack: { role: tor, count: 3, partitions: [ { key: rack, count: 3 } ], ports: { d: p{1-12} } }
topo:
  - { name: by-su, from: { group: server, key: "\${su}", ports: a }, to: { group: t_su, key: "\${su}", ports: d }, pattern: { type: mesh, per_pair: 1 } }
  - { name: by-rack, from: { group: server, key: "\${rack}", ports: b }, to: { group: t_rack, key: "\${rack}", ports: d }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(nestingChoices(nonNesting.groups[0])).toEqual(['su', 'rack']);
    const nonNestDiag = layoutDiagram(nonNesting, DEFAULT_OPTIONS, {}, {});
    expect(nonNestDiag.boxes.flatMap((b) => collectSetLabels(b.body)).some((lbl) => lbl.includes('0.0 dev'))).toBe(false);
    expect(nonNestDiag.boxes[0].body.sets.map((s) => s.label)).toEqual(['su 1 · 18 dev', 'su 2 · 18 dev']);
    nonNesting.links.forEach((lnk, linkIdx) => {
      expect(nonNestDiag.lines.filter((ln) => ln.link === linkIdx).length, `${lnk.name} should draw lines`).toBeGreaterThan(0);
    });

    const rangeSizes = parseVirtual(`device_set_groups:
  server:
    role: server
    count: 128898
    partitions: [ { key: su, sizes: { "1-511": 252, "512": 126 } } ]
    ports: { nic: p1 }
`);
    expect(layoutDiagram(rangeSizes, DEFAULT_OPTIONS, {}, {}).boxes[0].body.sets.map((s) => s.label)).toEqual([
      'su 1 · 252 dev',
      'su 2 · 252 dev',
      'su 512 · 126 dev',
    ]);
  });

  it('shows trailing ellipsis on larger unmatched groups and on scaled example topologies', () => {
    const mismatch = parseVirtual(`schema: dc-lab/topology@1
device_set_groups:
  server: { role: server, count: 32, partitions: [ { key: su, count: 4 } ], ports: { nic: p{1-4} } }
  t0:
    role: tor
    count: 8
    partitions: [ { key: su, count: 2 }, { key: plane, count: 4, per: su } ]
    ports: { down: etp{1-8} }
topo:
  - { name: server-t0, from: { group: server, key: "\${su}", ports: nic }, to: { group: t0, key: "\${su}", ports: down }, pattern: { type: mesh, per_pair: 1 } }
`);
    const diag = layoutDiagram(mismatch, DEFAULT_OPTIONS);
    expect(diag.boxes.find((b) => b.group.name === 'server')!.body.sets.map((s) => s.label)).toEqual([
      'su 1 · 8 dev',
      'su 2 · 8 dev',
    ]);
    expect(diag.boxes.find((b) => b.group.name === 'server')!.body.ellipses).toHaveLength(1);
    expect(diag.boxes.find((b) => b.group.name === 't0')!.body.ellipses).toHaveLength(0);

    const baseYaml = EXAMPLE_FILES_BY_REL_PATH.get(
      'rail-32plane-512su-8x100g/topologies/rail-32plane-512su-8x100g.yaml',
    )!;
    const grownYaml = baseYaml
      .replace('count: 131072', 'count: 262144')
      .replace('{ key: su, count: 512 }', '{ key: su, count: 1024 }');
    const grownDiag = layoutDiagram(parseVirtual(grownYaml), DEFAULT_OPTIONS);
    const grownSrv = grownDiag.boxes.find((b) => b.group.name === 'server')!;
    expect(grownSrv.body.sets.map((s) => s.label)).toEqual(['su 1 · 256 dev', 'su 2 · 256 dev', 'su 512 · 256 dev']);
    expect(grownSrv.body.ellipses).toHaveLength(2);
  });

  it('draws lines only to matching outer-partition <key>.index subsets on flat-nested groups', () => {
    const makeYaml = (suIndexRange: string) => `schema: dc-lab/topology@1
device_set_groups:
  server:
    role: server
    count: 16
    partitions: [ { key: su, count: 2 }, { key: rack, count: 4 } ]
    ports: { oob: oob1 }
  collector:
    role: mgmt
    count: 2
    partitions: [ { key: su, count: 2 } ]
    ports: { down: p{1-8} }
topo:
  - name: collector-rack-subset
    from: { group: collector, key: "\${su}", ports: down }
    to:   { group: server,    key: "\${su}", filters: { su.index: ${suIndexRange} }, ports: oob }
    pattern: { type: mesh, per_pair: 1 }
`;

    const vHigh = parseVirtual(makeYaml('5-8'));
    expect(vHigh.problems).toEqual([]);
    const dHigh = layoutDiagram(vHigh);
    const cHigh = groupDevices(dHigh.boxes.find((b) => b.group.name === 'collector')!);
    const sHigh = groupDevices(dHigh.boxes.find((b) => b.group.name === 'server')!);
    expect(
      dHigh.lines.map((ln) => {
        const c = findDevAtPoint(cHigh, ln.from);
        const s = findDevAtPoint(sHigh, ln.to);
        return `c${c.values.su}->r${s.values.rack}:d${s.label}(su.idx=${s.indices?.su})`;
      }),
    ).toEqual([
      'c1->r2:d1(su.idx=5)',
      'c1->r2:d2(su.idx=6)',
      'c1->r2:d4(su.idx=8)',
      'c2->r4:d1(su.idx=5)',
      'c2->r4:d2(su.idx=6)',
      'c2->r4:d4(su.idx=8)',
    ]);

    const vLow = parseVirtual(makeYaml('1-4'));
    const dLow = layoutDiagram(vLow);
    const cLow = groupDevices(dLow.boxes.find((b) => b.group.name === 'collector')!);
    const sLow = groupDevices(dLow.boxes.find((b) => b.group.name === 'server')!);
    expect(
      dLow.lines.map((ln) => {
        const c = findDevAtPoint(cLow, ln.from);
        const s = findDevAtPoint(sLow, ln.to);
        return `c${c.values.su}->r${s.values.rack}:d${s.label}(su.idx=${s.indices?.su})`;
      }),
    ).toEqual([
      'c1->r1:d1(su.idx=1)',
      'c1->r1:d2(su.idx=2)',
      'c1->r1:d4(su.idx=4)',
      'c2->r3:d1(su.idx=1)',
      'c2->r3:d2(su.idx=2)',
      'c2->r3:d4(su.idx=4)',
    ]);

    const srvGroup = vHigh.groups.find((g) => g.name === 'server')!;
    for (const split of ['', ...nestingChoices(srvGroup)]) {
      expectMeshDiagramMatchesExpandedSubgraph(vHigh, { partition: { server: split }, ports: true });
      expectMeshDiagramMatchesExpandedSubgraph(vLow, { partition: { server: split }, ports: true });
    }
  });

  it('filters 1-device-per-set groups accurately on <key>.index across all partition splits', () => {
    const topo = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 8
    partitions: [ { key: su, count: 2 }, { key: plane, count: 4, per: su } ]
    ports: { up: p1 }
  collector:
    role: mgmt
    count: 2
    partitions: [ { key: su, count: 2 } ]
    ports: { down: p{1-2} }
topo:
  - name: t0-first-two-planes
    from: { group: t0, key: "\${su}", filters: { su.index: 1-2 }, ports: up }
    to:   { group: collector, key: "\${su}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(topo.problems).toEqual([]);
    expect(topo.links[0].links).toBe(4);

    const t0Group = topo.groups.find((g) => g.name === 't0')!;
    for (const split of [undefined, '', ...nestingChoices(t0Group)]) {
      const opts: DiagramOptions = { partition: split === undefined ? {} : { t0: split }, ports: true };
      expectMeshDiagramMatchesExpandedSubgraph(topo, opts);
      const diag = layoutDiagram(topo, opts);
      const t0Devs = groupDevices(diag.boxes.find((b) => b.group.name === 't0')!);
      for (const ln of diag.lines) {
        expect(findDevAtPoint(t0Devs, ln.from).indices?.su).toBeLessThanOrEqual(2);
      }
      if (split !== '') expect(diag.lines).toHaveLength(4);
    }

    const zeroMatch = parseVirtual(`device_set_groups:
  a: { role: tor, count: 4, partitions: [ { key: plane, count: 4 } ], ports: { up: p1 } }
  b: { role: spine, count: 4, partitions: [ { key: plane, count: 4 } ], ports: { down: p1 } }
topo:
  - { name: none-match, from: { group: a, key: "\${plane}", filters: { plane.index: 2 }, ports: up }, to: { group: b, key: "\${plane}", ports: down }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(zeroMatch.problems).toEqual([]);
    expect(zeroMatch.links[0].links).toBe(0);
    expect(layoutDiagram(zeroMatch).lines).toHaveLength(0);
  });

  it('pairs ${<key>.index} link keys 1-to-1 with peer partition keys across wider and narrower peers', () => {
    const topo = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 8
    partitions: [ { key: su, count: 2 }, { key: plane, count: 4, per: su } ]
    ports: { up: p1 }
  t1:
    role: spine
    count: 4
    partitions: [ { key: plane, count: 4 } ]
    ports: { down: p{1-2} }
topo:
  - { name: t0-t1-by-index, from: { group: t0, key: "\${su.index}", ports: up }, to: { group: t1, key: "\${plane}", ports: down }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(topo.problems).toEqual([]);
    const diag = layoutDiagram(topo);
    const t0Devs = groupDevices(diag.boxes.find((b) => b.group.name === 't0')!);
    const t1Devs = groupDevices(diag.boxes.find((b) => b.group.name === 't1')!);
    expect(diag.lines).toHaveLength(6);
    for (const ln of diag.lines) {
      expect(String(findDevAtPoint(t0Devs, ln.from).indices?.su)).toBe(findDevAtPoint(t1Devs, ln.to).values.plane);
    }
    for (const split of ['', ...nestingChoices(topo.groups[0])]) {
      expectMeshDiagramMatchesExpandedSubgraph(topo, { partition: { t0: split }, ports: true });
    }

    const widerPeer = parseVirtual(`device_set_groups:
  t0: { role: tor, count: 8, partitions: [ { key: su, count: 2 } ], ports: { up: p1 } }
  t1: { role: spine, count: 8, partitions: [ { key: plane, count: 8 } ], ports: { down: p{1-2} } }
topo:
  - { name: t0-t1, from: { group: t0, key: "\${su.index}", ports: up }, to: { group: t1, key: "\${plane}", ports: down }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(widerPeer.problems.map((p) => p.message)).toEqual([
      't0-t1: t1 has no matching t0 instance for plane 5, 6, 7, 8',
    ]);
    const widerDiag = layoutDiagram(widerPeer);
    const widerT1 = widerDiag.boxes.find((b) => b.group.name === 't1')!;
    expect(widerT1.body.sets.map((s) => s.label)).toEqual(['plane 1 · 1 dev', 'plane 2 · 1 dev', 'plane 4 · 1 dev']);
    expect(widerT1.body.ellipses).toHaveLength(2);
    expect(widerDiag.lines).toHaveLength(6);
    expectMeshDiagramMatchesExpandedSubgraph(widerPeer);

    const narrowerPeer = parseVirtual(`device_set_groups:
  t0: { role: tor, count: 16, partitions: [ { key: su, count: 2 } ], ports: { up: p1 } }
  t1: { role: spine, count: 4, partitions: [ { key: plane, count: 4 } ], ports: { down: p{1-2} } }
topo:
  - { name: t0-t1, from: { group: t0, key: "\${su.index}", filters: { su.index: 1-4 }, ports: up }, to: { group: t1, key: "\${plane}", ports: down }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(narrowerPeer.problems).toEqual([]);
    const narrowerDiag = layoutDiagram(narrowerPeer);
    expect(narrowerDiag.boxes.find((b) => b.group.name === 't1')!.body.sets.map((s) => s.label)).toEqual([
      'plane 1 · 1 dev',
      'plane 2 · 1 dev',
      'plane 4 · 1 dev',
    ]);
    expectMeshDiagramMatchesExpandedSubgraph(narrowerPeer);
  });

  it('matches expandVirtualLinks across composite keys, mapped index keys, uneven sizes, and intra-group links', () => {
    const composite = parseVirtual(`device_set_groups:
  leaf: { role: tor, count: 16, partitions: [ { key: su, count: 2 }, { key: rail, count: 4, per: su } ], ports: { up: p1 } }
  spine: { role: spine, count: 8, partitions: [ { key: su, count: 2 }, { key: rail, count: 4, per: su } ], ports: { down: p{1-2} } }
topo:
  - { name: leaf-spine, from: { group: leaf, key: "\${su}.\${rail}", filters: { su: "1", su.index: 1-4 }, ports: up }, to: { group: spine, key: "\${su}.\${rail}", filters: { su: "1" }, ports: down }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(composite.problems).toEqual([]);
    expectMeshDiagramMatchesExpandedSubgraph(composite);
    expect(layoutDiagram(composite).lines).toHaveLength(4);

    const mappedIdx = parseVirtual(`device_set_groups:
  t0: { role: tor, count: 16, partitions: [ { key: su, count: 2 } ], ports: { up: p{1-2} } }
  t1: { role: spine, count: 4, partitions: [ { key: plane, count: 4 } ], ports: { down: p{1-4} } }
topo:
  - name: mapped-su-index
    from: { group: t0, key: "\${su.index}", ports: up }
    to:   { group: t1, key: "\${plane}", ports: down }
    map:
      - { from: ["1", "5"], to: "1" }
      - { from: ["1", "2"], to: "2" }
      - { from: ["4", "8"], to: "4" }
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(mappedIdx.problems).toEqual([]);
    expectMeshDiagramMatchesExpandedSubgraph(mappedIdx);
    expect(layoutDiagram(mappedIdx).lines).toHaveLength(8);

    const uneven = parseVirtual(`device_set_groups:
  server: { role: server, count: 16, partitions: [ { key: pod, count: 2 }, { key: rack, sizes: { "1-2": 3, "3": 2 }, per: pod } ], ports: { oob: p1 } }
  collector: { role: mgmt, count: 8, partitions: [ { key: slot, count: 8 } ], ports: { down: p{1-2} } }
topo:
  - { name: uneven-idx, from: { group: server, key: "\${pod.index}", filters: { pod.index: 4-8 }, ports: oob }, to: { group: collector, key: "\${slot}", ports: down }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(uneven.problems).toEqual([]);
    expectMeshDiagramMatchesExpandedSubgraph(uneven);

    const intraIdx = parseVirtual(`device_set_groups:
  t0: { role: tor, count: 12, partitions: [ { key: su, count: 3 } ], ports: { mesh_p: p{1-2}, east: e1, west: w1 } }
topo:
  - { name: cross-su-peer-mesh, from: { group: t0, key: "\${su.index}", ports: mesh_p }, to: { group: t0, key: "\${su.index}", ports: mesh_p }, pattern: { type: mesh, per_pair: 1 } }
  - { name: cross-su-peer-ring, from: { group: t0, key: "\${su.index}", ports: east }, to: { group: t0, key: "\${su.index}", ports: west }, pattern: { type: round-robin, per_pair: 1 } }
`);
    expect(intraIdx.problems).toEqual([]);
    expectMeshDiagramMatchesExpandedSubgraph(intraIdx);
    const intraDiag = layoutDiagram(intraIdx);
    const intraDevs = groupDevices(intraDiag.boxes[0]);
    expect(intraDiag.lines.filter((l) => l.link === 0)).toHaveLength(9);
    const ringLines = intraDiag.lines.filter((l) => l.link === 1);
    expect(ringLines).toHaveLength(9);
    for (const ln of ringLines) {
      const da = findDevAtPoint(intraDevs, ln.from);
      const db = findDevAtPoint(intraDevs, ln.to);
      expect(da).not.toBe(db);
      expect(da.indices?.su).toBe(db.indices?.su);
    }
  });
});
