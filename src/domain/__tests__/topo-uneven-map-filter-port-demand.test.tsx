import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { isSelfInstanceLink, parseVirtual } from '../topo/virtual';
import { expandVirtualLinks } from '../topo/expand';
import { portUse } from '../topo/ports';
import { estimateTopoBom } from '../topo/bom';
import { connectionsToCsv, expandTopoConnections, streamTopoConnectionsCsv } from '../topo/connections';
import { DEFAULT_OPTIONS, layoutDiagram } from '../topo/diagram';
import { ruleText } from '../topo/rule';
import { hardwareProblems, topoHardware } from '../topo/hardware';
import { TopoDiagramView } from '../../features/topo/topo-diagram';
import { TopoBomPane } from '../../features/topo/topo-bom';

function decodeStreamedCsv(lib: Library, v: ReturnType<typeof parseVirtual>): string {
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  for (const { chunk } of streamTopoConnectionsCsv(lib, v)) {
    chunks.push(decoder.decode(chunk, { stream: true }));
  }
  const tail = decoder.decode();
  if (tail) chunks.push(tail);
  return chunks.join('');
}

describe('Topo Builder per-device link port demand on uneven sizes, map, and filtered links', () => {
  const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());

  it('Repro A: round-robin onto uneven sizes flags undersized tail spine pool and counts <= 4 ports/cages/optics when sized', () => {
    const makeUnevenRrYaml = (spinePool: string) => `schema: dc-lab/topology@1
name: acme-uneven-rr

device_set_groups:
  leaf:
    role: leaf
    count: 16
    device_type: switch-32x400g-qsfpdd
    partitions:
      - { key: su, count: 2 }
    ports:
      up: { ports: "qsfpdd1", optic: qsfpdd-400g-dr4 }

  spine:
    role: spine
    count: 6
    device_type: switch-32x400g-qsfpdd
    partitions:
      - { key: su, sizes: { "1": 4, "2": 2 } }
    ports:
      down: { ports: "${spinePool}", optic: qsfpdd-400g-dr4 }

topo:
  - name: leaf-spine
    from: { group: leaf,  key: "\${su}", ports: up }
    to:   { group: spine, key: "\${su}", ports: down }
    pattern: { type: round-robin, per_pair: 1 }
    cable: mpo12-smf
`;

    // 1. Undersized `qsfpdd{1-3}` reports pool overflow in `topo.right.problems` (`su 2` needs 4 ports on `spine-5..6`):
    const undersized = parseVirtual(makeUnevenRrYaml('qsfpdd{1-3}'));
    expect(undersized.problems.map((p) => p.message)).toEqual([
      'leaf-spine: each spine device needs 4 ports, pool down has 3',
    ]);
    expect(undersized.links[0]).toMatchObject({
      links: 16,
      pairs: 2,
      fromPorts: 1,
      toPorts: 4,
      fromPortsExact: true,
      toPortsExact: false,
    });

    // 2. Sized `qsfpdd{1-8}` validates cleanly, marks `4/8 used` & `each spine <= 4 down` in `topo.canvas.viewport`,
    //    bills `<= 4` ports/cages (`spine down 6 x <=4 = 24`, `40` total optics) in `topo.bottom.hardware` / `topo.bottom.device-bom`,
    //    and exports all 16 connection rows with non-empty destination port/mode/optic/speed cells:
    const sizedSrc = makeUnevenRrYaml('qsfpdd{1-8}');
    const sized = parseVirtual(sizedSrc);
    expect(sized.problems).toEqual([]);
    const hw = topoHardware(lib, sized);
    expect(hardwareProblems(lib, sized, hw)).toEqual([]);

    const spineGroup = sized.groups.find((g) => g.name === 'spine')!;
    expect(portUse(spineGroup, sized).used.get('down')).toBe(4);
    expect(ruleText(sized.links[0])).toEqual([
      'leaf-spine · 16 links',
      'leaf su k → spine su k · round-robin 8 over 3 · each leaf 1 up · each spine ≤ 4 down',
    ]);

    const diagram = layoutDiagram(sized, DEFAULT_OPTIONS, {}, {
      leaf: lib.devices.get('switch-32x400g-qsfpdd')!.name,
      spine: lib.devices.get('switch-32x400g-qsfpdd')!.name,
    });
    const svgHtml = renderToStaticMarkup(
      <TopoDiagramView topo={sized} diagram={diagram} view={{}} onView={() => {}} onSelect={() => {}} />,
    );
    expect(svgHtml).toContain('▼ down 4/8 used');
    expect(svgHtml).toContain('each leaf 1 up · each spine ≤ 4 down');

    const bom = estimateTopoBom(lib, sized, {}, hw);
    expect(bom.links).toBe(16);
    expect(bom.groups.map((g) => g.pools[0])).toEqual([
      {
        pool: 'up',
        ports: 1,
        speedGbps: 400,
        cages: 1,
        exact: true,
        optics: [{ opticId: 'qsfpdd-400g-dr4', perDevice: 1, total: 16 }],
      },
      {
        pool: 'down',
        ports: 4,
        speedGbps: 400,
        cages: 4,
        exact: false,
        optics: [{ opticId: 'qsfpdd-400g-dr4', perDevice: 4, total: 24 }],
      },
    ]);
    expect(bom.lines.find((l) => l.key === 'optic:qsfpdd-400g-dr4')).toMatchObject({
      qty: 40,
      notes: ['leaf up 16 × 1 + spine down 6 × ≤4'],
    });

    const bomHtml = renderToStaticMarkup(
      <TopoBomPane
        lib={lib}
        topo={sized}
        hardware={hw}
        source={sizedSrc}
        settings={{}}
        filename="acme-uneven-rr"
        onChange={() => {}}
      />,
    );
    expect(bomHtml).toContain('<div class="stat-label">Optics</div><div class="stat-value">40</div>');
    expect(bomHtml).toContain('<td>down</td><td class="num">400G</td><td class="num">≤ 4</td><td class="num">≤ 4</td><td>400G QSFP-DD DR4</td><td class="num">≤ 24</td>');
    expect(bomHtml).toContain('leaf up 16 × 1 + spine down 6 × ≤4');

    const rows = expandTopoConnections(lib, sized, hw);
    expect(rows).toHaveLength(16);
    for (const r of rows) {
      expect(r.toPoolPort).not.toBe('');
      expect(r.toDevicePort).not.toBe('');
      expect(r.toMode).toBe('1x400G');
      expect(r.toOpticName).toBe('400G QSFP-DD DR4');
      expect(r.speedGbps).toBe(400);
    }
    expect(rows.slice(14).map((r) => [r.toDeviceId, r.toPoolPort, r.toDevicePort])).toEqual([
      ['spine-5', 'qsfpdd4', 'qsfpdd/4'],
      ['spine-6', 'qsfpdd4', 'qsfpdd/4'],
    ]);
    expect(decodeStreamedCsv(lib, sized).trimEnd()).toBe(connectionsToCsv(rows));
  });

  it('Repro B: map consolidating uneven tail sets validates exact 8-port pool and bills 32 optics (never 2x 48)', () => {
    const makeUnevenMapYaml = (t1Pool: string) => `schema: dc-lab/topology@1
name: acme-uneven-map

device_set_groups:
  t0:
    role: tor
    count: 16
    device_type: switch-32x400g-qsfpdd
    partitions:
      - { key: su, sizes: { "1": 8, "2-3": 4 } }
    ports:
      up: { ports: "qsfpdd1", optic: qsfpdd-400g-dr4 }

  t1:
    role: spine
    count: 2
    device_type: switch-32x400g-qsfpdd
    partitions:
      - { key: pod, count: 2 }
    ports:
      down: { ports: "${t1Pool}", optic: qsfpdd-400g-dr4 }

topo:
  - name: t0-t1
    from: { group: t0, key: "\${su}", ports: up }
    to:   { group: t1, key: "\${pod}", ports: down }
    map:
      - { from: ["1"], to: "1" }
      - { from: ["2", "3"], to: "2" }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo12-smf
`;

    // 1. Exact `qsfpdd{1-8}` passes with `No problems.` (`each t1 8 down`, `8/8 used`):
    const exactFitSrc = makeUnevenMapYaml('qsfpdd{1-8}');
    const exactFit = parseVirtual(exactFitSrc);
    expect(exactFit.problems).toEqual([]);
    const exactHw = topoHardware(lib, exactFit);
    expect(hardwareProblems(lib, exactFit, exactHw)).toEqual([]);
    expect(exactFit.links[0]).toMatchObject({
      links: 16,
      pairs: 3,
      fanIn: 2,
      fromPorts: 1,
      toPorts: 8,
      fromPortsExact: true,
      toPortsExact: true,
    });
    expect(ruleText(exactFit.links[0])).toEqual([
      't0-t1 · 16 links',
      '2 t0 sus → 1 t1 pod (map) · mesh 5.3 x 1 per pair · each t0 1 up · each t1 8 down',
    ]);

    const exactRows = expandTopoConnections(lib, exactFit, exactHw);
    expect(exactRows).toHaveLength(16);
    expect(exactRows.every((r) => r.toPoolPort !== '' && r.toDevicePort !== '' && r.speedGbps === 400)).toBe(true);

    // 2. Widening `t1` `down` to `qsfpdd{1-16}` still counts exact `8` ports/cages per `t1` switch (`2 x 8 = 16`, `32` total optics):
    const wideSrc = makeUnevenMapYaml('qsfpdd{1-16}');
    const wide = parseVirtual(wideSrc);
    expect(wide.problems).toEqual([]);
    const wideHw = topoHardware(lib, wide);
    const wideBom = estimateTopoBom(lib, wide, {}, wideHw);
    expect(wideBom.groups.find((g) => g.group.name === 't1')!.pools[0]).toEqual({
      pool: 'down',
      ports: 8,
      speedGbps: 400,
      cages: 8,
      exact: true,
      optics: [{ opticId: 'qsfpdd-400g-dr4', perDevice: 8, total: 16 }],
    });
    expect(wideBom.lines.find((l) => l.key === 'optic:qsfpdd-400g-dr4')).toMatchObject({
      qty: 32,
      notes: ['t0 up 16 × 1 + t1 down 2 × 8'],
    });

    const wideDiagram = layoutDiagram(wide, DEFAULT_OPTIONS, {}, {
      t0: lib.devices.get('switch-32x400g-qsfpdd')!.name,
      t1: lib.devices.get('switch-32x400g-qsfpdd')!.name,
    });
    const wideSvg = renderToStaticMarkup(
      <TopoDiagramView topo={wide} diagram={wideDiagram} view={{}} onView={() => {}} onSelect={() => {}} />,
    );
    expect(wideSvg).toContain('▼ down 8/16 used');
    expect(wideSvg).toContain('each t0 1 up · each t1 8 down');

    const wideBomHtml = renderToStaticMarkup(
      <TopoBomPane
        lib={lib}
        topo={wide}
        hardware={wideHw}
        source={wideSrc}
        settings={{}}
        filename="acme-uneven-map"
        onChange={() => {}}
      />,
    );
    expect(wideBomHtml).toContain('<div class="stat-label">Optics</div><div class="stat-value">32</div>');
    expect(wideBomHtml).toContain('<td>down</td><td class="num">400G</td><td class="num">8</td><td class="num">8</td><td>400G QSFP-DD DR4</td><td class="num">16</td>');
    expect(wideBomHtml).toContain('t0 up 16 × 1 + t1 down 2 × 8');
  });

  it('matches brute-force expandVirtualLinks per-device port usage across filtered uneven sets, mapped fan-out/round-robin, unkeyed->uneven round-robin, and complementary multi-link shared pools', () => {
    const scenarios: { label: string; yaml: string }[] = [
      {
        label: 'to filter excludes larger unpaired uneven from set on mesh',
        yaml: `schema: dc-lab/topology@1
name: filter-excludes-large-from
device_set_groups:
  t0:
    role: tor
    count: 16
    device_type: switch-32x400g-qsfpdd
    partitions:
      - { key: su, sizes: { "1": 12, "2": 4 } }
    ports:
      up: { ports: "qsfpdd{1-4}", optic: qsfpdd-400g-dr4 }
  t1:
    role: spine
    count: 2
    device_type: switch-32x400g-qsfpdd
    partitions:
      - { key: su, count: 2 }
    ports:
      down: { ports: "qsfpdd{1-4}", optic: qsfpdd-400g-dr4 }
topo:
  - name: tail-only
    from: { group: t0, key: "\${su}", ports: up }
    to:   { group: t1, key: "\${su}", filters: { su: "2" }, ports: down }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo12-smf
`,
      },
      {
        label: 'from filter excludes larger unpaired uneven to set on mesh',
        yaml: `schema: dc-lab/topology@1
name: filter-excludes-large-to
device_set_groups:
  t0:
    role: tor
    count: 8
    partitions:
      - { key: su, count: 2 }
    ports:
      up: p{1-2}
  t1:
    role: spine
    count: 10
    partitions:
      - { key: su, sizes: { "1": 8, "2": 2 } }
    ports:
      down: p{1-4}
topo:
  - name: tail-up
    from: { group: t0, key: "\${su}", filters: { su: "2" }, ports: up }
    to:   { group: t1, key: "\${su}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
`,
      },
      {
        label: 'mapped round-robin consolidating uneven from sets onto uneven to sets + mapped fan-out',
        yaml: `schema: dc-lab/topology@1
name: mapped-rr-and-fanout
device_set_groups:
  src:
    role: tor
    count: 14
    partitions:
      - { key: su, sizes: { "1": 8, "2": 3, "3": 3 } }
    ports:
      up: u{1-2}
      fan: f{1-5}
  dst:
    role: spine
    count: 15
    partitions:
      - { key: pod, sizes: { "1": 2, "2": 3, "3": 10 } }
    ports:
      down: d{1-4}
      in: i{1-8}
topo:
  - name: consol-rr
    from: { group: src, key: "\${su}", ports: up }
    to:   { group: dst, key: "\${pod}", ports: down }
    map:
      - { from: ["1"], to: "1" }
      - { from: ["2", "3"], to: "2" }
    pattern: { type: round-robin, per_pair: 1 }
  - name: fanout-mesh
    from: { group: src, key: "\${su}", ports: fan }
    to:   { group: dst, key: "\${pod}", ports: in }
    map:
      - { from: ["1"], to: "1" }
      - { from: ["1"], to: "2" }
    pattern: { type: mesh, per_pair: 1 }
`,
      },
      {
        label: 'unkeyed from -> keyed uneven to round-robin uses min destination set size',
        yaml: `schema: dc-lab/topology@1
name: unkeyed-to-uneven-rr
device_set_groups:
  spine:
    role: spine
    count: 4
    ports:
      down: d{1-2}
  leaf:
    role: leaf
    count: 6
    partitions:
      - { key: pod, sizes: { "1": 5, "2": 1 } }
    ports:
      up: u{1-4}
topo:
  - name: s-l-rr
    from: { group: spine, ports: down }
    to:   { group: leaf, key: "\${pod}", ports: up }
    pattern: { type: round-robin, per_pair: 1 }
`,
      },
      {
        label: 'complementary uneven multi-link shared pool and disjoint mapped multi-link shared pool',
        yaml: `schema: dc-lab/topology@1
name: complementary-shared-pools
device_set_groups:
  a:
    role: leaf
    count: 20
    partitions:
      - { key: su, sizes: { "1": 16, "2": 4 } }
    ports: { up: p1 }
  b:
    role: leaf
    count: 16
    partitions:
      - { key: su, count: 2 }
    ports: { up: p1 }
  spine:
    role: spine
    count: 6
    device_type: switch-32x400g-qsfpdd
    partitions:
      - { key: su, sizes: { "1": 4, "2": 2 } }
    ports:
      down: { ports: "qsfpdd{1-6}", optic: qsfpdd-400g-dr4 }
  m_src:
    role: tor
    count: 8
    partitions:
      - { key: su, count: 2 }
    ports:
      up: u{1-4}
  m_dst1:
    role: spine
    count: 4
    partitions:
      - { key: pod, count: 1 }
    ports: { down: d{1-4} }
  m_dst2:
    role: spine
    count: 4
    partitions:
      - { key: pod, count: 1 }
    ports: { down: d{1-4} }
topo:
  - name: a-spine
    from: { group: a,     key: "\${su}", ports: up }
    to:   { group: spine, key: "\${su}", ports: down }
    pattern: { type: round-robin, per_pair: 1 }
  - name: b-spine
    from: { group: b,     key: "\${su}", ports: up }
    to:   { group: spine, key: "\${su}", ports: down }
    pattern: { type: round-robin, per_pair: 1 }
  - name: m-su1
    from: { group: m_src,  key: "\${su}", ports: up }
    to:   { group: m_dst1, key: "\${pod}", ports: down }
    map: [ { from: ["1"], to: "1" } ]
    pattern: { type: mesh, per_pair: 1 }
  - name: m-su2
    from: { group: m_src,  key: "\${su}", ports: up }
    to:   { group: m_dst2, key: "\${pod}", ports: down }
    map: [ { from: ["2"], to: "1" } ]
    pattern: { type: mesh, per_pair: 1 }
`,
      },
      {
        label: 'intra-group uneven mesh and mapped cross-plane shared pool',
        yaml: `schema: dc-lab/topology@1
name: intra-uneven-and-mapped
device_set_groups:
  peer_grp:
    role: tor
    count: 6
    partitions:
      - { key: su, sizes: { "1": 4, "2": 2 } }
    ports:
      peer: p{1-3}
      inter: q{1-8}
topo:
  - name: uneven-self-mesh
    from: { group: peer_grp, key: "\${su}", ports: peer }
    to:   { group: peer_grp, key: "\${su}", ports: peer }
    pattern: { type: mesh, per_pair: 1 }
  - name: mapped-cross-su
    from: { group: peer_grp, key: "\${su}", ports: inter }
    to:   { group: peer_grp, key: "\${su}", ports: inter }
    map: [ { from: ["1"], to: "2" } ]
    pattern: { type: mesh, per_pair: 1 }
`,
      },
    ];

    for (const { label, yaml } of scenarios) {
      const v = parseVirtual(yaml);
      expect(v.problems, `${label}: unexpected parse/pool problems`).toEqual([]);

      const byName = new Map(v.groups.map((g) => [g.name, g]));
      const rawMap = expandVirtualLinks(v.groups, v.links);
      const poolMemberTotals = new Map<string, Int32Array>();
      for (const g of v.groups) {
        for (const pool of Object.keys(g.pools)) {
          poolMemberTotals.set(`${g.name}\u0000${pool}`, new Int32Array(g.count));
        }
      }

      for (const link of v.links) {
        const pairs = rawMap.get(link) ?? [];
        const ga = byName.get(link.from.group)!;
        const gb = byName.get(link.to.group)!;
        const fromCounts = new Int32Array(ga.count);
        const toCounts = new Int32Array(gb.count);
        const poolFrom = poolMemberTotals.get(`${ga.name}\u0000${link.from.ports}`)!;
        const poolTo = poolMemberTotals.get(`${gb.name}\u0000${link.to.ports}`)!;

        for (const p of pairs) {
          expect(p.fromPoolPort, `${label} (${link.name}) fromPoolPort overflow`).not.toBe('');
          expect(p.toPoolPort, `${label} (${link.name}) toPoolPort overflow`).not.toBe('');
          fromCounts[p.fromMemberIdx] += 1;
          toCounts[p.toMemberIdx] += 1;
          poolFrom[p.fromMemberIdx] += 1;
          poolTo[p.toMemberIdx] += 1;
        }

        expect(link.links, `${label} (${link.name}) links`).toBe(pairs.length);

        const sameSharedSelfMesh =
          ga.name === gb.name &&
          link.from.ports === link.to.ports &&
          isSelfInstanceLink(link) &&
          link.pattern === 'mesh';

        if (sameSharedSelfMesh) {
          const combined = Array.from({ length: ga.count }, (_, m) => fromCounts[m] + toCounts[m]);
          const maxCombined = Math.max(0, ...combined);
          const allEqual = combined.every((c) => c === maxCombined);
          expect(link.fromPorts, `${label} (${link.name}) self-mesh ports`).toBe(maxCombined);
          expect(link.fromPortsExact, `${label} (${link.name}) self-mesh exact`).toBe(allEqual);
        } else {
          const maxFrom = Math.max(0, ...fromCounts);
          const maxTo = Math.max(0, ...toCounts);
          expect(link.fromPorts, `${label} (${link.name}) fromPorts`).toBe(maxFrom);
          expect(link.toPorts, `${label} (${link.name}) toPorts`).toBe(maxTo);
          expect(link.fromPortsExact, `${label} (${link.name}) fromPortsExact`).toBe(
            Array.from(fromCounts).every((c) => c === maxFrom),
          );
          expect(link.toPortsExact, `${label} (${link.name}) toPortsExact`).toBe(
            Array.from(toCounts).every((c) => c === maxTo),
          );
        }
      }

      const bom = estimateTopoBom(lib, v, {});
      for (const g of v.groups) {
        const use = portUse(g, v);
        const groupBom = bom.groups.find((gb) => gb.group.name === g.name)!;
        for (const pool of Object.keys(g.pools)) {
          const totals = Array.from(poolMemberTotals.get(`${g.name}\u0000${pool}`)!);
          const expectedMax = Math.max(0, ...totals);
          const expectedExact = totals.every((c) => c === expectedMax);
          expect(use.used.get(pool), `${label} (${g.name}.${pool}) portUse`).toBe(expectedMax);
          const poolEst = groupBom.pools.find((pe) => pe.pool === pool)!;
          expect(poolEst.ports, `${label} (${g.name}.${pool}) bom ports`).toBe(expectedMax);
          expect(poolEst.exact, `${label} (${g.name}.${pool}) bom exact`).toBe(expectedExact);
        }
      }
    }
  });
});
