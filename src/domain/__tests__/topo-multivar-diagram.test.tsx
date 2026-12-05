import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TopoDiagramView } from '../../features/topo/topo-diagram';
import {
  DEFAULT_OPTIONS,
  groupDevices,
  layoutDiagram,
  type DevBox,
  type GroupBox,
  type SetBox,
  type TopoDiagram,
} from '../topo/diagram';
import { sliceTopo } from '../topo/slice';
import { parseVirtual } from '../topo/virtual';

function collectSetLabels(box: SetBox): string[] {
  const out: string[] = [];
  if (box.label) out.push(box.label);
  for (const child of box.sets) {
    out.push(...collectSetLabels(child));
  }
  return out;
}

function resolveLineEndpoints(
  diagram: TopoDiagram,
  linkIdx: number,
  fromGroup: string,
  toGroup: string,
): [DevBox, DevBox][] {
  const boxA = diagram.boxes.find((b) => b.group.name === fromGroup)!;
  const boxB = diagram.boxes.find((b) => b.group.name === toGroup)!;
  const devsA = groupDevices(boxA);
  const devsB = groupDevices(boxB);
  const aBelow = boxB.y + boxB.h / 2 < boxA.y + boxA.h / 2;

  return diagram.lines
    .filter((ln) => ln.link === linkIdx && !ln.bundle)
    .map((ln) => {
      const da = devsA.find(
        (d) =>
          Math.abs(d.x + d.w / 2 - ln.from[0]) < 0.5 &&
          Math.abs((aBelow ? d.y : d.y + d.h) - ln.from[1]) < 0.5,
      );
      const db = devsB.find(
        (d) =>
          Math.abs(d.x + d.w / 2 - ln.to[0]) < 0.5 &&
          Math.abs((aBelow ? d.y + d.h : d.y) - ln.to[1]) < 0.5,
      );
      expect(da, `missing from DevBox at (${ln.from[0]}, ${ln.from[1]})`).toBeDefined();
      expect(db, `missing to DevBox at (${ln.to[0]}, ${ln.to[1]})`).toBeDefined();
      return [da!, db!];
    });
}

describe('Topo Builder diagram slicing and device pairing on multi-variable partition link keys', () => {
  it('slices mapped multi-variable chained keys (key: "${su}.${plane}" with map) without 0 dev sets and wires exact mapped planes', () => {
    const yaml = `schema: dc-lab/topology@1
name: acme-mapped-chain

device_set_groups:
  t0:
    role: tor
    count: 8
    partitions:
      - { key: su, count: 2 }
      - { key: plane, count: 4, per: su }
    ports:
      up: p{1-4}

  t1:
    role: leaf
    count: 4
    partitions:
      - { key: plane, count: 4 }
    ports:
      down: p{1-8}

topo:
  - name: t0-t1
    from: { group: t0, key: "\${su}.\${plane}", ports: up }
    to:   { group: t1, key: "\${plane}", ports: down }
    map:
      - { from: ["1.1", "2.1"], to: "1" }
      - { from: ["1.2", "2.2"], to: "2" }
      - { from: ["1.3", "2.3"], to: "3" }
      - { from: ["1.4", "2.4"], to: "4" }
    pattern: { type: mesh, per_pair: 1 }
`;
    const v = parseVirtual(yaml);
    expect(v.problems).toEqual([]);
    expect(v.links[0].links).toBe(8);

    const sl = sliceTopo(v, new Map([['t0', ['su', 'plane']], ['t1', ['plane']]]));
    expect(sl.get('t1')?.get('plane')?.values).toEqual(['1', '2', '4']);
    expect(sl.get('t0')?.get('su')?.values).toEqual(['1', '2']);
    expect(sl.get('t0')?.get('plane')?.values).toEqual(['1', '2', '4']);

    const diagram = layoutDiagram(v, DEFAULT_OPTIONS, {}, {});
    const allLabels = diagram.boxes.flatMap((b) => collectSetLabels(b.body));
    expect(allLabels.some((lbl) => lbl.includes(' 0 dev') || lbl.includes('0.0 dev'))).toBe(false);

    const t0Box: GroupBox = diagram.boxes.find((b) => b.group.name === 't0')!;
    const t1Box: GroupBox = diagram.boxes.find((b) => b.group.name === 't1')!;
    expect(t0Box.nesting).toEqual(['su', 'plane']);
    expect(t0Box.body.sets.map((s) => s.label)).toEqual(['su 1 · 4 dev', 'su 2 · 4 dev']);
    expect(groupDevices(t0Box).map((d) => `${d.values.su}.${d.values.plane}`)).toEqual([
      '1.1',
      '1.2',
      '1.4',
      '2.1',
      '2.2',
      '2.4',
    ]);
    expect(groupDevices(t1Box).map((d) => d.values.plane)).toEqual(['1', '2', '4']);

    const pairs = resolveLineEndpoints(diagram, 0, 't0', 't1');
    expect(pairs).toHaveLength(6);
    expect(pairs.map(([da, db]) => `${da.values.su}.${da.values.plane}->${db.values.plane}`)).toEqual([
      '1.1->1',
      '1.2->2',
      '1.4->4',
      '2.1->1',
      '2.2->2',
      '2.4->4',
    ]);

    const svgHtml = renderToStaticMarkup(
      <TopoDiagramView topo={v} diagram={diagram} view={{}} onView={() => {}} onSelect={() => {}} />,
    );
    expect(svgHtml).toContain('su 1 · 4 dev');
    expect(svgHtml).toContain('su 2 · 4 dev');
    expect(svgHtml).not.toContain('0 dev');
    expect(svgHtml).toContain('<path ');

    // Verify all alternative `Groups ▾` splits on `t0` (`plane>su`, `plane`, `su`, `none`) render 0 `0 dev` boxes and valid lines.
    for (const split of ['plane>su', 'plane', 'su', '']) {
      const alt = layoutDiagram(v, { partition: { t0: split }, ports: true }, {}, {});
      const labels = alt.boxes.flatMap((b) => collectSetLabels(b.body));
      expect(labels.some((lbl) => lbl.includes(' 0 dev') || lbl.includes('0.0 dev')), `split="${split}"`).toBe(false);
      const altPairs = resolveLineEndpoints(alt, 0, 't0', 't1');
      expect(altPairs.length, `split="${split}" lines`).toBeGreaterThan(0);
      if (split.includes('plane')) {
        expect(altPairs.every(([da, db]) => da.values.plane === db.values.plane)).toBe(true);
      }
    }
  });

  it('wires unmapped multi-variable chained keys (key: "${su}-${rack}") 1-to-1 per (su, rack) and preserves rack pairing when switched to by rack', () => {
    const yaml = `schema: dc-lab/topology@1
name: acme-chained-rack-mgmt

device_set_groups:
  server:
    role: server
    count: 12
    partitions:
      - { key: su, count: 2 }
      - { key: rack, count: 3, per: su }
    ports:
      bmc: bmc1

  mgmt:
    role: mgmt
    count: 6
    partitions:
      - { key: su, count: 2 }
      - { key: rack, count: 3, per: su }
    ports:
      down: p{1-2}

topo:
  - name: mgmt-server
    from: { group: mgmt,   key: "\${su}-\${rack}", ports: down }
    to:   { group: server, key: "\${su}-\${rack}", ports: bmc }
    pattern: { type: mesh, per_pair: 1 }
`;
    const v = parseVirtual(yaml);
    expect(v.problems).toEqual([]);
    expect(v.links[0].links).toBe(12);

    const diagram = layoutDiagram(v, DEFAULT_OPTIONS, {}, {});
    const pairs = resolveLineEndpoints(diagram, 0, 'mgmt', 'server');
    expect(pairs).toHaveLength(12);
    for (const [dm, ds] of pairs) {
      expect(dm.values.su).toBe(ds.values.su);
      expect(dm.values.rack).toBe(ds.values.rack);
    }

    // Degree check: each mgmt switch uses exactly 2 lines (matching `down: p{1-2}`), each server uses 1 line (`bmc: bmc1`).
    const mgmtDegree = new Map<DevBox, number>();
    const serverDegree = new Map<DevBox, number>();
    for (const [dm, ds] of pairs) {
      mgmtDegree.set(dm, (mgmtDegree.get(dm) ?? 0) + 1);
      serverDegree.set(ds, (serverDegree.get(ds) ?? 0) + 1);
    }
    expect([...mgmtDegree.values()]).toEqual([2, 2, 2, 2, 2, 2]);
    expect([...serverDegree.values()]).toEqual(new Array(12).fill(1));

    // Switching either or both groups to `by rack` keeps pairing strictly within matching racks (never cross-wiring racks).
    for (const partition of [
      { mgmt: 'rack' },
      { server: 'rack' },
      { mgmt: 'rack', server: 'rack' },
    ] as Record<string, string>[]) {
      const byRackDiag = layoutDiagram(v, { partition, ports: true }, {}, {});
      const rackPairs = resolveLineEndpoints(byRackDiag, 0, 'mgmt', 'server');
      expect(rackPairs.length).toBeGreaterThan(0);
      for (const [dm, ds] of rackPairs) {
        expect(dm.values.rack).toBe(ds.values.rack);
      }
    }

    // Switching either or both groups to `by su` keeps pairing strictly within matching SUs.
    for (const partition of [
      { mgmt: 'su' },
      { server: 'su' },
      { mgmt: 'su', server: 'su' },
    ] as Record<string, string>[]) {
      const bySuDiag = layoutDiagram(v, { partition, ports: true }, {}, {});
      const suPairs = resolveLineEndpoints(bySuDiag, 0, 'mgmt', 'server');
      expect(suPairs.length).toBeGreaterThan(0);
      for (const [dm, ds] of suPairs) {
        expect(dm.values.su).toBe(ds.values.su);
      }
    }
  });

  it('handles asymmetric per-SU mapped planes, 3-level chains, intra-group multi-var meshes, and .index link keys', () => {
    // 1. Asymmetric map where SU 1 maps planes 1..4 and SU 2 maps planes 5..8 onto t1 planes 1..4
    const asym = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 16
    partitions:
      - { key: su, count: 2 }
      - { key: plane, count: 8, per: su }
    ports: { up: p1 }
  t1:
    role: leaf
    count: 4
    partitions:
      - { key: plane, count: 4 }
    ports: { down: p{1-2} }
topo:
  - name: asym-map
    from: { group: t0, key: "\${su}.\${plane}", ports: up }
    to:   { group: t1, key: "\${plane}", ports: down }
    map:
      - { from: ["1.1", "2.5"], to: "1" }
      - { from: ["1.2", "2.6"], to: "2" }
      - { from: ["1.3", "2.7"], to: "3" }
      - { from: ["1.4", "2.8"], to: "4" }
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(asym.problems).toEqual([]);
    const asymDiag = layoutDiagram(asym);
    const asymT0Devs = groupDevices(asymDiag.boxes.find((b) => b.group.name === 't0')!);
    expect(asymT0Devs.map((d) => `${d.values.su}.${d.values.plane}`)).toEqual([
      '1.1',
      '1.2',
      '1.4',
      '2.5',
      '2.6',
      '2.8',
    ]);
    const asymPairs = resolveLineEndpoints(asymDiag, 0, 't0', 't1');
    expect(asymPairs.map(([da, db]) => `${da.values.su}.${da.values.plane}->${db.values.plane}`)).toEqual([
      '1.1->1',
      '1.2->2',
      '1.4->4',
      '2.5->1',
      '2.6->2',
      '2.8->4',
    ]);

    // 2. 3-level chain (`region > pod > rack` with `key: "${region}.${pod}.${rack}"`) drawn at 2 levels (`region > pod`)
    const chain3 = parseVirtual(`device_set_groups:
  server:
    role: server
    count: 24
    partitions:
      - { key: region, count: 2 }
      - { key: pod, count: 3, per: region }
      - { key: rack, count: 2, per: pod }
    ports: { nic: p1 }
  tor:
    role: tor
    count: 12
    partitions:
      - { key: region, count: 2 }
      - { key: pod, count: 3, per: region }
      - { key: rack, count: 2, per: pod }
    ports: { down: p{1-2} }
topo:
  - name: srv-tor
    from: { group: server, key: "\${region}.\${pod}.\${rack}", ports: nic }
    to:   { group: tor,    key: "\${region}.\${pod}.\${rack}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(chain3.problems).toEqual([]);
    const chain3Diag = layoutDiagram(chain3);
    const chain3Pairs = resolveLineEndpoints(chain3Diag, 0, 'server', 'tor');
    expect(chain3Pairs.length).toBeGreaterThan(0);
    for (const [ds, dt] of chain3Pairs) {
      expect(ds.values.region).toBe(dt.values.region);
      expect(ds.values.pod).toBe(dt.values.pod);
    }

    // 3. Intra-group multi-variable mesh (`key: "${su}-${rack}"` with 2 TORs per rack -> 6 arcs across 6 racks, never cross-rack)
    const intraRack = parseVirtual(`device_set_groups:
  tor:
    role: tor
    count: 12
    partitions:
      - { key: su, count: 2 }
      - { key: rack, count: 3, per: su }
    ports: { peer: p1 }
topo:
  - name: rack-peer
    from: { group: tor, key: "\${su}-\${rack}", ports: peer }
    to:   { group: tor, key: "\${su}-\${rack}", ports: peer }
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(intraRack.problems).toEqual([]);
    const intraDiag = layoutDiagram(intraRack);
    expect(intraDiag.lines).toHaveLength(6);

    // 4. `.index` variable in link key (`from.key: "${su.index}"` -> `to.key: "${plane}"`) wires device k of each SU to plane k
    const railByIndex = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 8
    partitions:
      - { key: su, count: 2 }
    ports: { up: p1 }
  t1:
    role: leaf
    count: 4
    partitions:
      - { key: plane, count: 4 }
    ports: { down: p{1-2} }
topo:
  - name: rail-up
    from: { group: t0, key: "\${su.index}", ports: up }
    to:   { group: t1, key: "\${plane}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(railByIndex.problems).toEqual([]);
    const railDiag = layoutDiagram(railByIndex);
    const railPairs = resolveLineEndpoints(railDiag, 0, 't0', 't1');
    expect(railPairs.map(([da, db]) => `${da.values.su}#${da.index}->${db.values.plane}`)).toEqual([
      '1#1->1',
      '1#2->2',
      '1#4->4',
      '2#1->1',
      '2#2->2',
      '2#4->4',
    ]);
  });
});
