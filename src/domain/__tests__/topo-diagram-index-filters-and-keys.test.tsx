import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TopoDiagramView } from '../../features/topo/topo-diagram';
import {
  DEFAULT_OPTIONS,
  groupDevices,
  layoutDiagram,
  nestingChoices,
  type DevBox,
  type DiagramOptions,
  type GroupBox,
} from '../topo/diagram';
import { expandVirtualLinks } from '../topo/expand';
import { analyzeGroupPartitions } from '../topo/partitions';
import { ruleText } from '../topo/rule';
import { parseVirtual, type VirtualTopo } from '../topo/virtual';

function findDevAtPoint(devs: readonly DevBox[], pt: [number, number]): DevBox {
  const hit = devs.find(
    (d) => Math.abs(d.x + d.w / 2 - pt[0]) < 0.5 && (Math.abs(d.y - pt[1]) < 0.5 || Math.abs(d.y + d.h - pt[1]) < 0.5),
  );
  if (!hit) {
    throw new Error(`No DevBox found at (${pt[0]}, ${pt[1]})`);
  }
  return hit;
}

/**
 * Verify that for every `mesh` link in `v`, the device-to-device lines drawn by `layoutDiagram(v, options)`
 * form the exact induced subgraph of `expandVirtualLinks(v.groups, v.links)` over the drawn `DevBox` members.
 */
function expectMeshDiagramMatchesExpandedSubgraph(v: VirtualTopo, options: DiagramOptions = DEFAULT_OPTIONS): void {
  const diagram = layoutDiagram(v, options);
  const expanded = expandVirtualLinks(v.groups, v.links);
  const devsByGroup = new Map<string, DevBox[]>(
    diagram.boxes.map((b: GroupBox) => [b.group.name, groupDevices(b)]),
  );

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
        const da = findDevAtPoint(fromDevs, ln.from);
        const db = findDevAtPoint(toDevs, ln.to);
        const a = da.memberIdx!;
        const b = db.memberIdx!;
        return sameGroup ? `${Math.min(a, b)}<->${Math.max(a, b)}` : `${a}->${b}`;
      })
      .sort();

    const rawPairs = expanded.get(link) ?? [];
    const expectedSet = new Set<string>();
    for (const rp of rawPairs) {
      if (!drawnFromMembers.has(rp.fromMemberIdx) || !drawnToMembers.has(rp.toMemberIdx)) continue;
      const key = sameGroup
        ? `${Math.min(rp.fromMemberIdx, rp.toMemberIdx)}<->${Math.max(rp.fromMemberIdx, rp.toMemberIdx)}`
        : `${rp.fromMemberIdx}->${rp.toMemberIdx}`;
      expectedSet.add(key);
    }
    // Note: on directed non-self-instance intra-group meshes (e.g. `map: 1 -> 2` and `2 -> 1`), count directed pairs if multiplicities can exceed 1.
    if (!sameGroup) {
      expect(actualPairs, `link ${link.name} (${JSON.stringify(options.partition)})`).toEqual([...expectedSet].sort());
    } else {
      expect(new Set(actualPairs), `intra-group link ${link.name}`).toEqual(expectedSet);
    }
  });
}

describe('Topo Builder diagram (topo.canvas.viewport): <key>.index filters and ${<key>.index} key variables', () => {
  it('draws lines only to matching outer-partition <key>.index subsets on flat-nested multi-partition groups (su.index: 5-8 vs 1-4)', () => {
    const makeSuIndexFilterYaml = (suIndexRange: string) => `schema: dc-lab/topology@1
name: acme-su-index-filter

device_set_groups:
  server:
    role: server
    count: 16
    partitions:
      - { key: su, count: 2 }
      - { key: rack, count: 4 }
    ports:
      oob: oob1

  collector:
    role: mgmt
    count: 2
    partitions:
      - { key: su, count: 2 }
    ports:
      down: p{1-8}

topo:
  - name: collector-rack-subset
    from: { group: collector, key: "\${su}", ports: down }
    to:   { group: server,    key: "\${su}", filters: { su.index: ${suIndexRange} }, ports: oob }
    pattern: { type: mesh, per_pair: 1 }
`;

    // 1. `su.index: 5-8` -> only rack 2 (members 4..7 in su 1) and rack 4 (members 12..15 in su 2)
    const vHigh = parseVirtual(makeSuIndexFilterYaml('5-8'));
    expect(vHigh.problems).toEqual([]);
    expect(vHigh.links[0].links).toBe(8);

    const dHigh = layoutDiagram(vHigh);
    const collectorsHigh = groupDevices(dHigh.boxes.find((b) => b.group.name === 'collector')!);
    const serversHigh = groupDevices(dHigh.boxes.find((b) => b.group.name === 'server')!);
    expect(dHigh.lines).toHaveLength(6);
    expect(
      dHigh.lines.map((ln) => {
        const c = findDevAtPoint(collectorsHigh, ln.from);
        const s = findDevAtPoint(serversHigh, ln.to);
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
    expectMeshDiagramMatchesExpandedSubgraph(vHigh);

    const svgHigh = renderToStaticMarkup(
      <TopoDiagramView topo={vHigh} diagram={dHigh} view={{}} onView={() => {}} onSelect={() => {}} />,
    );
    expect(svgHigh).toContain('collector-rack-subset · 8 links');
    expect(svgHigh).toMatch(/<g pointer-events="none"><path [^>]*d="M /);

    // 2. `su.index: 1-4` -> only rack 1 (members 0..3 in su 1) and rack 3 (members 8..11 in su 2), never rack 2 or rack 4
    const vLow = parseVirtual(makeSuIndexFilterYaml('1-4'));
    expect(vLow.problems).toEqual([]);
    expect(vLow.links[0].links).toBe(8);

    const dLow = layoutDiagram(vLow);
    const collectorsLow = groupDevices(dLow.boxes.find((b) => b.group.name === 'collector')!);
    const serversLow = groupDevices(dLow.boxes.find((b) => b.group.name === 'server')!);
    expect(dLow.lines).toHaveLength(6);
    expect(
      dLow.lines.map((ln) => {
        const c = findDevAtPoint(collectorsLow, ln.from);
        const s = findDevAtPoint(serversLow, ln.to);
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
    expectMeshDiagramMatchesExpandedSubgraph(vLow);
    const srvGroup = vHigh.groups.find((g) => g.name === 'server')!;
    for (const split of ['', ...nestingChoices(srvGroup)]) {
      expectMeshDiagramMatchesExpandedSubgraph(vHigh, { partition: { server: split }, ports: true });
      expectMeshDiagramMatchesExpandedSubgraph(vLow, { partition: { server: split }, ports: true });
    }
  });

  it('filters 1-device-per-set groups accurately on <key>.index across all partition splits in topo.canvas.slice-bar', () => {
    const v = parseVirtual(`schema: dc-lab/topology@1
name: single-dev-set-filter

device_set_groups:
  t0:
    role: tor
    count: 8
    partitions:
      - { key: su, count: 2 }
      - { key: plane, count: 4, per: su }
    ports:
      up: p1

  collector:
    role: mgmt
    count: 2
    partitions:
      - { key: su, count: 2 }
    ports:
      down: p{1-2}

topo:
  - name: t0-first-two-planes
    from: { group: t0,        key: "\${su}", filters: { su.index: 1-2 }, ports: up }
    to:   { group: collector, key: "\${su}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(v.problems).toEqual([]);
    expect(v.links[0].links).toBe(4);

    const t0Group = v.groups.find((g) => g.name === 't0')!;
    for (const split of [undefined, '', ...nestingChoices(t0Group)]) {
      const opts: DiagramOptions = {
        partition: split === undefined ? {} : { t0: split },
        ports: true,
      };
      expectMeshDiagramMatchesExpandedSubgraph(v, opts);
      const d = layoutDiagram(v, opts);
      const t0Devs = groupDevices(d.boxes.find((b) => b.group.name === 't0')!);
      for (const ln of d.lines) {
        const src = findDevAtPoint(t0Devs, ln.from);
        expect(src.indices?.su).toBeLessThanOrEqual(2);
      }
      if (split !== '') {
        // Drawn plane 4 (`su.index = 4`) is excluded in every partitioned view, leaving 2 lines per SU = 4 lines.
        expect(d.lines).toHaveLength(4);
      }
    }

    // Out-of-range `plane.index: 2` on a 1-device-per-plane group (`plane.index` is always 1) draws 0 lines matching `links = 0`.
    const zeroMatch = parseVirtual(`device_set_groups:
  a:
    role: tor
    count: 4
    partitions: [ { key: plane, count: 4 } ]
    ports: { up: p1 }
  b:
    role: spine
    count: 4
    partitions: [ { key: plane, count: 4 } ]
    ports: { down: p1 }
topo:
  - name: none-match
    from: { group: a, key: "\${plane}", filters: { plane.index: 2 }, ports: up }
    to:   { group: b, key: "\${plane}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(zeroMatch.problems).toEqual([]);
    expect(zeroMatch.links[0].links).toBe(0);
    expect(layoutDiagram(zeroMatch).lines).toHaveLength(0);
  });

  it('pairs ${<key>.index} link keys 1-to-1 with peer partition keys instead of drawing an all-to-all mesh', () => {
    const v = parseVirtual(`schema: dc-lab/topology@1
name: acme-su-index-key

device_set_groups:
  t0:
    role: tor
    count: 8
    partitions:
      - { key: su, count: 2 }
      - { key: plane, count: 4, per: su }
    ports:
      up: p1

  t1:
    role: spine
    count: 4
    partitions:
      - { key: plane, count: 4 }
    ports:
      down: p{1-2}

topo:
  - name: t0-t1-by-index
    from: { group: t0, key: "\${su.index}", ports: up }
    to:   { group: t1, key: "\${plane}",    ports: down }
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(v.problems).toEqual([]);
    expect(v.links[0].links).toBe(8);
    expect(ruleText(v.links[0])).toEqual([
      't0-t1-by-index · 8 links',
      't0 su.index k → t1 plane k · mesh 2 x 1 per pair · each t0 1 up · each t1 2 down',
    ]);

    const d = layoutDiagram(v);
    const t0Devs = groupDevices(d.boxes.find((b) => b.group.name === 't0')!);
    const t1Devs = groupDevices(d.boxes.find((b) => b.group.name === 't1')!);
    expect(t0Devs).toHaveLength(6);
    expect(t1Devs).toHaveLength(3);
    // 6 1-to-1 lines (3 sampled planes per SU), NOT 6 x 3 = 18 all-to-all lines!
    expect(d.lines).toHaveLength(6);
    for (const ln of d.lines) {
      const da = findDevAtPoint(t0Devs, ln.from);
      const db = findDevAtPoint(t1Devs, ln.to);
      expect(String(da.indices?.su)).toBe(db.values.plane);
    }

    const t0Group = v.groups.find((g) => g.name === 't0')!;
    for (const split of ['', ...nestingChoices(t0Group)]) {
      expectMeshDiagramMatchesExpandedSubgraph(v, { partition: { t0: split }, ports: true });
    }

    // When `t1` has more planes (`8`) than `t0`'s `su.index` max (`4`), `sliceTopo` slices `t1` to `1, 2, 4` (with trailing `…`).
    const widerPeer = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 8
    partitions: [ { key: su, count: 2 } ]
    ports: { up: p1 }
  t1:
    role: spine
    count: 8
    partitions: [ { key: plane, count: 8 } ]
    ports: { down: p{1-2} }
topo:
  - name: t0-t1
    from: { group: t0, key: "\${su.index}", ports: up }
    to:   { group: t1, key: "\${plane}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(widerPeer.problems.map((p) => p.message)).toEqual([
      't0-t1: t1 has no matching t0 instance for plane 5, 6, 7, 8',
    ]);
    const widerDiag = layoutDiagram(widerPeer);
    const widerT1Box = widerDiag.boxes.find((b) => b.group.name === 't1')!;
    expect(widerT1Box.body.sets.map((s) => s.label)).toEqual(['plane 1 · 1 dev', 'plane 2 · 1 dev', 'plane 4 · 1 dev']);
    expect(groupDevices(widerT1Box).map((x) => x.values.plane)).toEqual(['1', '2', '4']);
    expect(groupDevices(widerT1Box).map((x) => x.label)).toEqual(['1', '1', '1']);
    expect(widerT1Box.body.ellipses).toHaveLength(2);
    expect(widerDiag.lines).toHaveLength(6);
    expectMeshDiagramMatchesExpandedSubgraph(widerPeer);

    // Conversely, when `t0`'s `su.index` max (`8`) exceeds `t1`'s `plane` count (`4`), `t1` keeps its full `1, 2, 4` slice.
    const narrowerPeer = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 16
    partitions: [ { key: su, count: 2 } ]
    ports: { up: p1 }
  t1:
    role: spine
    count: 4
    partitions: [ { key: plane, count: 4 } ]
    ports: { down: p{1-2} }
topo:
  - name: t0-t1
    from: { group: t0, key: "\${su.index}", filters: { su.index: 1-4 }, ports: up }
    to:   { group: t1, key: "\${plane}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(narrowerPeer.problems).toEqual([]);
    const narrowerDiag = layoutDiagram(narrowerPeer);
    const narrowerT1Box = narrowerDiag.boxes.find((b) => b.group.name === 't1')!;
    expect(narrowerT1Box.body.sets.map((s) => s.label)).toEqual(['plane 1 · 1 dev', 'plane 2 · 1 dev', 'plane 4 · 1 dev']);
    expect(groupDevices(narrowerT1Box).map((x) => x.values.plane)).toEqual(['1', '2', '4']);
    expect(groupDevices(narrowerT1Box).map((x) => x.label)).toEqual(['1', '1', '1']);
    expectMeshDiagramMatchesExpandedSubgraph(narrowerPeer);
  });

  it('matches expandVirtualLinks across composite keys, literal-prefixed keys, mapped ${<key>.index}, fan-out maps, uneven sizes, and intra-group links', () => {
    // 1. Composite `${su}.${rail}` + `su.index` filter
    const composite = parseVirtual(`device_set_groups:
  leaf:
    role: tor
    count: 16
    partitions:
      - { key: su, count: 2 }
      - { key: rail, count: 4, per: su }
    ports: { up: p1 }
  spine:
    role: spine
    count: 8
    partitions:
      - { key: su, count: 2 }
      - { key: rail, count: 4, per: su }
    ports: { down: p{1-2} }
topo:
  - name: leaf-spine
    from: { group: leaf,  key: "\${su}.\${rail}", filters: { su: "1", su.index: 1-4 }, ports: up }
    to:   { group: spine, key: "\${su}.\${rail}", filters: { su: "1" }, ports: down }
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(composite.problems).toEqual([]);
    expect(composite.links[0].links).toBe(4);
    expectMeshDiagramMatchesExpandedSubgraph(composite);
    expect(layoutDiagram(composite).lines).toHaveLength(4);

    // 2. Mapped `${su.index}` -> `${plane}` + fan-out `map` (`"1"` -> `"1"` and `"1"` -> `"2"`)
    const mappedIdx = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 16
    partitions:
      - { key: su, count: 2 }
    ports: { up: p{1-2} }
  t1:
    role: spine
    count: 4
    partitions:
      - { key: plane, count: 4 }
    ports: { down: p{1-4} }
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
    // In each SU (`su 1, 2`), drawn `t0` devices are `1, 2, 8`: `1 -> plane 1`, `1 -> plane 2`, `2 -> plane 2`, `8 -> plane 4` = 4 lines/SU = 8 lines.
    expect(layoutDiagram(mappedIdx).lines).toHaveLength(8);

    // 3. Uneven `sizes` with `per` + `<key>.index` filter and `${<key>.index}` key
    const uneven = parseVirtual(`device_set_groups:
  server:
    role: server
    count: 16
    partitions:
      - { key: pod, count: 2 }
      - { key: rack, sizes: { "1-2": 3, "3": 2 }, per: pod }
    ports: { oob: p1 }
  collector:
    role: mgmt
    count: 8
    partitions:
      - { key: slot, count: 8 }
    ports: { down: p{1-2} }
topo:
  - name: uneven-idx
    from: { group: server,    key: "\${pod.index}", filters: { pod.index: 4-8 }, ports: oob }
    to:   { group: collector, key: "\${slot}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(uneven.problems).toEqual([]);
    expectMeshDiagramMatchesExpandedSubgraph(uneven);

    // 4. Intra-group mesh & round-robin ring keyed by `${su.index}`
    const intraIdx = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 12
    partitions:
      - { key: su, count: 3 }
    ports:
      mesh_p: p{1-2}
      east: e1
      west: w1
topo:
  - name: cross-su-peer-mesh
    from: { group: t0, key: "\${su.index}", ports: mesh_p }
    to:   { group: t0, key: "\${su.index}", ports: mesh_p }
    pattern: { type: mesh, per_pair: 1 }
  - name: cross-su-peer-ring
    from: { group: t0, key: "\${su.index}", ports: east }
    to:   { group: t0, key: "\${su.index}", ports: west }
    pattern: { type: round-robin, per_pair: 1 }
`);
    expect(intraIdx.problems).toEqual([]);
    expectMeshDiagramMatchesExpandedSubgraph(intraIdx);
    const intraDiag = layoutDiagram(intraIdx);
    const intraDevs = groupDevices(intraDiag.boxes[0]);
    // 3 drawn `su.index` instances (`1, 2, 4`), each with 3 drawn SUs (`su 1, 2, 3`):
    // - mesh: 3 instances x C(3, 2) = 9 undirected arcs
    // - ring: 3 instances x 3 directed steps = 9 directed arcs, all matching `su.index` with zero self-loops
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

  it('resolves GroupPartitionModel.nthMatchingMember identically to brute-force enumeration across equal chains, flat splits, and uneven intervals', () => {
    const fixtures = [
      // 3-level equal chain (`24` devices)
      parseVirtual(`device_set_groups:
  g:
    role: server
    count: 24
    partitions:
      - { key: region, count: 2 }
      - { key: pod, count: 3, per: region }
      - { key: rack, count: 2, per: pod }
    ports: { p: e1 }
`).groups[0],
      // Flat-nested equal + intervals (`36` devices)
      parseVirtual(`device_set_groups:
  g:
    role: server
    count: 36
    partitions:
      - { key: su, sizes: { east: 24, west: 12 } }
      - { key: rack, count: 6 }
    ports: { p: e1 }
`).groups[0],
      // Non-nested periodic flat splits (`36 = 2x18 = 3x12`)
      parseVirtual(`device_set_groups:
  g:
    role: server
    count: 36
    partitions:
      - { key: su, count: 2 }
      - { key: rack, count: 3 }
    ports: { p: e1 }
`).groups[0],
      // Chained uneven `sizes` (`16` devices)
      parseVirtual(`device_set_groups:
  g:
    role: server
    count: 16
    partitions:
      - { key: pod, count: 2 }
      - { key: rack, sizes: { "1-2": 3, "3": 2 }, per: pod }
    ports: { p: e1 }
`).groups[0],
    ];

    for (const g of fixtures) {
      const model = analyzeGroupPartitions(g)!;
      expect(model).toBeDefined();
      const allCoords = Array.from({ length: model.total }, (_, m) => model.coordAt(m).partitionValues);
      const keys = g.partitions.map((p) => p.key);

      const querySets: Record<string, string>[] = [{}];
      for (const k of keys) {
        const vals = [...new Set(allCoords.map((c) => c[k]))];
        for (const v of vals) querySets.push({ [k]: v });
      }
      for (let i = 0; i < keys.length; i++) {
        for (let j = 0; j < keys.length; j++) {
          if (i === j) continue;
          const k1 = keys[i];
          const k2 = keys[j];
          const vals1 = [...new Set(allCoords.map((c) => c[k1]))];
          const vals2 = [...new Set(allCoords.map((c) => c[k2]))];
          for (const v1 of vals1) {
            for (const v2 of vals2) {
              querySets.push({ [k1]: v1, [k2]: v2 });
            }
          }
        }
      }
      if (keys.length === 3) {
        querySets.push({ [keys[0]]: '2', [keys[1]]: '3', [keys[2]]: '1' });
      }

      for (const q of querySets) {
        const brute: number[] = [];
        for (let m = 0; m < model.total; m++) {
          if (Object.entries(q).every(([k, v]) => allCoords[m][k] === v)) {
            brute.push(m);
          }
        }
        expect(model.countMatchingSubset(q)).toBe(brute.length);
        expect(model.nthMatchingMember(q, 0)).toBeUndefined();
        expect(model.nthMatchingMember(q, brute.length + 1)).toBeUndefined();
        for (let ord = 1; ord <= brute.length; ord++) {
          expect(model.nthMatchingMember(q, ord)).toBe(brute[ord - 1]);
        }
      }

      expect(model.nthMatchingMember({ constructor: '1' }, 1)).toBeUndefined();
      expect(model.nthMatchingMember({ [keys[0]]: '999' }, 1)).toBeUndefined();
    }
  });
});
