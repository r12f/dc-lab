import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { parseVirtual } from '../topo/virtual';
import { portUse } from '../topo/ports';
import { estimateTopoBom } from '../topo/bom';
import { connectionsToCsv, expandTopoConnections } from '../topo/connections';
import { layoutDiagram } from '../topo/diagram';
import { ruleText } from '../topo/rule';
import { hardwareProblems } from '../topo/hardware';
import { TopoDiagramView } from '../../features/topo/topo-diagram';

describe('Topo Builder intra-group mesh/round-robin and cumulative shared-pool validation', () => {
  const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());

  it('counts (n - 1) * per_pair ports per device for intra-group mesh without duplicate errors or optic overcount', () => {
    const exactSrc = `schema: dc-lab/topology@1
name: peer-mesh
device_set_groups:
  t0:
    role: tor
    count: 4
    device_type: switch-32x800g-osfp
    ports:
      peer:
        ports: osfp{1-3}
        optic: osfp-800g-dr4-ihs
topo:
  - name: t0-mesh
    from: { group: t0, ports: peer }
    to:   { group: t0, ports: peer }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo12-smf
`;
    const exact = parseVirtual(exactSrc);
    expect(exact.problems).toEqual([]);
    expect(hardwareProblems(lib, exact)).toEqual([]);
    expect(exact.links[0]).toMatchObject({ links: 6, fromPorts: 3, toPorts: 3 });

    // Undersized 2-port pool reports a single non-duplicate shortage of 3 ports
    const undersized = parseVirtual(exactSrc.replace('osfp{1-3}', 'osfp{1-2}'));
    expect(undersized.problems.map((p) => p.message)).toEqual([
      't0-mesh: each t0 device needs 3 ports, pool peer has 2',
    ]);

    // Larger 8-port pool marks 3/8 used (not 8/8) and bills 12 optics (4 x 3) matching 6 cables (12 ends)
    const roomy = parseVirtual(exactSrc.replace('osfp{1-3}', 'osfp{1-8}'));
    expect(roomy.problems).toEqual([]);
    const use = portUse(roomy.groups[0], roomy);
    expect(use.used.get('peer')).toBe(3);

    const bom = estimateTopoBom(lib, roomy, {});
    const opticLine = bom.lines.find((l) => l.kind === 'optic')!;
    expect(opticLine.qty).toBe(12);
    expect(opticLine.notes).toEqual(['t0 peer 4 × 3']);
    expect(bom.cableBom[0]).toMatchObject({ link: 't0-mesh', links: 6, qty: 6 });

    expect(ruleText(roomy.links[0])).toEqual([
      't0-mesh · 6 links',
      'all t0 → all t0 · mesh 4 x 4 per pair · each t0 3 peer',
    ]);
  });

  it('renders intra-group links and rule labels on layoutDiagram and TopoDiagramView (expanded and collapsed)', () => {
    const v = parseVirtual(`schema: dc-lab/topology@1
name: peer-mesh
device_set_groups:
  t0:
    role: tor
    count: 4
    device_type: switch-32x800g-osfp
    ports:
      peer:
        ports: osfp{1-8}
        optic: osfp-800g-dr4-ihs
topo:
  - name: t0-mesh
    from: { group: t0, ports: peer }
    to:   { group: t0, ports: peer }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo12-smf
`);
    const diagram = layoutDiagram(v);
    const gridPool = diagram.boxes[0].grids.flatMap((g) => g.pools).find((p) => p.name === 'peer')!;
    expect(gridPool).toMatchObject({ name: 'peer', ports: 8, used: 3 });

    // 3 drawn slice devices (1, 2, 4) -> 3 undirected intra-group arcs, plus 1 rule anchor
    expect(diagram.lines.filter((l) => l.link === 0)).toHaveLength(3);
    expect(diagram.rules).toHaveLength(1);
    expect(diagram.rules[0].link).toBe(0);
    // Diagram height fits both the self-arcs and rule label without clipping
    for (const line of diagram.lines) {
      if (line.arcY !== undefined) {
        const peakY = 0.25 * line.from[1] + 0.75 * line.arcY;
        expect(peakY).toBeGreaterThan(diagram.boxes[0].y + diagram.boxes[0].h);
        expect(peakY).toBeLessThan(diagram.height);
      }
    }
    expect(diagram.rules[0].y + 16).toBeLessThanOrEqual(diagram.height);

    const svgHtml = renderToStaticMarkup(
      <TopoDiagramView topo={v} diagram={diagram} view={{}} onView={() => {}} onSelect={() => {}} />,
    );
    expect(svgHtml).toContain('t0-mesh · 6 links');
    expect(svgHtml).toContain('peer 3/8 used');
    expect(svgHtml).toContain('<path ');

    // Collapsed group still renders a bundle arc and rule anchor
    const collapsedDiagram = layoutDiagram(v, undefined, { collapsed: ['t0'] });
    expect(collapsedDiagram.lines).toHaveLength(1);
    expect(collapsedDiagram.lines[0]).toMatchObject({ link: 0, bundle: true });
    expect(collapsedDiagram.rules).toHaveLength(1);
  });

  it('wires intra-group round-robin as a peer ring (t0-1 -> t0-2 -> t0-3 -> t0-4 -> t0-1) instead of self-loops', () => {
    const ring = parseVirtual(`schema: dc-lab/topology@1
name: tor-ring
device_set_groups:
  t0:
    role: tor
    count: 4
    device_type: switch-32x800g-osfp
    ports:
      east: { ports: osfp1, optic: osfp-800g-dr4-ihs }
      west: { ports: osfp2, optic: osfp-800g-dr4-ihs }
topo:
  - name: t0-ring
    from: { group: t0, ports: east }
    to:   { group: t0, ports: west }
    pattern: { type: round-robin, per_pair: 1 }
    cable: mpo12-smf
`);
    expect(ring.problems).toEqual([]);
    expect(ring.links[0]).toMatchObject({ links: 4, fromPorts: 1, toPorts: 1 });

    const rows = expandTopoConnections(lib, ring);
    expect(rows.map((r) => `${r.fromDeviceId} -> ${r.toDeviceId}`)).toEqual([
      't0-1 -> t0-2',
      't0-2 -> t0-3',
      't0-3 -> t0-4',
      't0-4 -> t0-1',
    ]);
    expect(rows.every((r) => r.fromPoolPort === 'osfp1' && r.toPoolPort === 'osfp2')).toBe(true);

    const ringDiagram = layoutDiagram(ring);
    expect(ringDiagram.lines.length).toBeGreaterThan(0);
    // Drawn lines never self-loop from a device back to the identical X coordinate
    expect(ringDiagram.lines.every((l) => l.from[0] !== l.to[0])).toBe(true);

    // Single-pool intra-group round-robin counts 2 ports per device (1 outgoing + 1 incoming)
    const singlePoolRing = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 4
    ports:
      ring: osfp{1-2}
topo:
  - name: t0-ring
    from: { group: t0, ports: ring }
    to:   { group: t0, ports: ring }
    pattern: { type: round-robin, per_pair: 1 }
`);
    expect(singlePoolRing.problems).toEqual([]);
    expect(portUse(singlePoolRing.groups[0], singlePoolRing).used.get('ring')).toBe(2);

    const tooSmallSinglePool = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 4
    ports:
      ring: osfp1
topo:
  - name: t0-ring
    from: { group: t0, ports: ring }
    to:   { group: t0, ports: ring }
    pattern: { type: round-robin, per_pair: 1 }
`);
    expect(tooSmallSinglePool.problems).toHaveLength(1);
    expect(tooSmallSinglePool.problems[0].message).toContain('needs 2 ports, pool ring has 1');
  });

  it('flags cumulative port-pool overflow across multiple links while allowing disjoint filtered subsets', () => {
    const overflow = parseVirtual(`schema: dc-lab/topology@1
name: shared-pool
device_set_groups:
  t0:
    role: tor
    count: 4
    device_type: switch-32x800g-osfp
    ports:
      up: { ports: "osfp{1-8}", optic: osfp-800g-dr4-ihs }
  t1a:
    role: leaf
    count: 6
    device_type: switch-32x800g-osfp
    ports:
      down: { ports: "osfp{1-4}", optic: osfp-800g-dr4-ihs }
  t1b:
    role: leaf
    count: 6
    device_type: switch-32x800g-osfp
    ports:
      down: { ports: "osfp{1-4}", optic: osfp-800g-dr4-ihs }
topo:
  - { name: t0-t1a, from: { group: t0, ports: up }, to: { group: t1a, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-smf }
  - { name: t0-t1b, from: { group: t0, ports: up }, to: { group: t1b, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-smf }
`);
    expect(overflow.problems).toHaveLength(1);
    expect(overflow.problems[0].message).toMatch(/t0.*up.*12 ports.*8/);

    // Sizing up pool to 12 ports resolves the overflow and fills every CSV port cell
    const sized = parseVirtual(`schema: dc-lab/topology@1
name: shared-pool
device_set_groups:
  t0:
    role: tor
    count: 4
    device_type: switch-32x800g-osfp
    ports:
      up: { ports: "osfp{1-12}", optic: osfp-800g-dr4-ihs }
  t1a:
    role: leaf
    count: 6
    device_type: switch-32x800g-osfp
    ports:
      down: { ports: "osfp{1-4}", optic: osfp-800g-dr4-ihs }
  t1b:
    role: leaf
    count: 6
    device_type: switch-32x800g-osfp
    ports:
      down: { ports: "osfp{1-4}", optic: osfp-800g-dr4-ihs }
topo:
  - { name: t0-t1a, from: { group: t0, ports: up }, to: { group: t1a, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-smf }
  - { name: t0-t1b, from: { group: t0, ports: up }, to: { group: t1b, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-smf }
`);
    expect(sized.problems).toEqual([]);
    const csv = connectionsToCsv(expandTopoConnections(lib, sized));
    expect(csv).not.toContain(',,,,');

    // Disjoint filtered subsets on a shared pool (6 ports for su=1, 6 ports for su=2) fit inside an 8-port pool
    const disjointShared = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 8
    partitions: [ { key: su, count: 2 } ]
    ports:
      up: osfp{1-8}
  t1a:
    role: leaf
    count: 6
    ports:
      down: osfp{1-4}
  t1b:
    role: leaf
    count: 6
    ports:
      down: osfp{1-4}
topo:
  - { name: t0-su1, from: { group: t0, filters: { su: "1" }, ports: up }, to: { group: t1a, ports: down }, pattern: { type: mesh, per_pair: 1 } }
  - { name: t0-su2, from: { group: t0, filters: { su: "2" }, ports: up }, to: { group: t1b, ports: down }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(disjointShared.problems).toEqual([]);
  });

  it('handles partitioned intra-group meshes/rings, mapped cross-partition links, stacked multi-tier rules, and mixed intra+inter pool overflow', () => {
    // A. Partitioned intra-SU mesh and ring
    const suMesh = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 8
    partitions: [ { key: su, count: 2 } ]
    ports:
      peer: osfp{1-3}
topo:
  - name: su-mesh
    from: { group: t0, key: "\${su}", ports: peer }
    to:   { group: t0, key: "\${su}", ports: peer }
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(suMesh.problems).toEqual([]);
    expect(suMesh.links[0]).toMatchObject({ links: 12, pairs: 2, fromPorts: 3, toPorts: 3 });
    const suMeshDiag = layoutDiagram(suMesh);
    expect(suMeshDiag.boxes[0].nesting).toEqual(['su']);
    expect(suMeshDiag.lines).toHaveLength(6);

    const suRing = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 8
    partitions: [ { key: su, count: 2 } ]
    ports:
      east: osfp1
      west: osfp2
topo:
  - name: su-ring
    from: { group: t0, key: "\${su}", ports: east }
    to:   { group: t0, key: "\${su}", ports: west }
    pattern: { type: round-robin, per_pair: 1 }
`);
    expect(suRing.problems).toEqual([]);
    expect(expandTopoConnections(lib, suRing).map((r) => `${r.fromDeviceId}->${r.toDeviceId}`)).toEqual([
      't0-1->t0-2', 't0-2->t0-3', 't0-3->t0-4', 't0-4->t0-1',
      't0-5->t0-6', 't0-6->t0-7', 't0-7->t0-8', 't0-8->t0-5',
    ]);

    // B. Mapped cross-partition link within one group (plane 1 -> plane 2: disjoint subsets of size 2)
    const mappedCrossPlane = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 4
    partitions: [ { key: plane, count: 2 } ]
    ports:
      inter: osfp{1-2}
topo:
  - name: plane-bridge
    from: { group: t0, key: "\${plane}", ports: inter }
    to:   { group: t0, key: "\${plane}", ports: inter }
    map: [ { from: ["1"], to: "2" } ]
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(mappedCrossPlane.problems).toEqual([]);
    expect(mappedCrossPlane.links[0]).toMatchObject({ links: 4, fromPorts: 2, toPorts: 2 });
    expect(portUse(mappedCrossPlane.groups[0], mappedCrossPlane).used.get('inter')).toBe(2);

    // C & D. Multi-tier diagram rule stacking + mixed intra-group & inter-group shared pool overflow (3 + 6 = 9 > 8)
    const multiTier = parseVirtual(`device_set_groups:
  server:
    role: compute
    count: 4
    ports: { nic: eth{1-4} }
  t0:
    role: tor
    count: 4
    ports: { down: osfp{1-4}, up: osfp{5-12} }
  t1:
    role: leaf
    count: 6
    ports: { down: osfp{1-4} }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: mesh, per_pair: 1 } }
  - { name: t0-peer,   from: { group: t0, ports: up },       to: { group: t0, ports: up },   pattern: { type: mesh, per_pair: 1 } }
  - { name: t0-t1,     from: { group: t0, ports: up },       to: { group: t1, ports: down }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(multiTier.problems.map((p) => p.message)).toEqual([
      'group t0: pool up needs 9 ports per device across t0-peer, t0-t1, pool up has 8',
    ]);
    const mtDiag = layoutDiagram(multiTier);
    expect(mtDiag.rules).toHaveLength(3);
    const [rServerT0, rT0Peer] = mtDiag.rules;
    expect(Math.abs(rServerT0.y - rT0Peer.y)).toBeGreaterThanOrEqual(40);
  });
});
