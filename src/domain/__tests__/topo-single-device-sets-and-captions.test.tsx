import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TopoDiagramView } from '../../features/topo/topo-diagram';
import { TopoInspector } from '../../features/topo/topo-inspector';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import {
  DEFAULT_OPTIONS,
  groupDevices,
  layoutDiagram,
  M,
  nestingChoices,
  type DevBox,
  type DiagramOptions,
  type GroupBox,
  type SetBox,
} from '../topo/diagram';
import { expandVirtualLinks } from '../topo/expand';
import { topoHardware } from '../topo/hardware';
import { analyzeGroupPartitions } from '../topo/partitions';
import { allValues } from '../topo/slice';
import { parseVirtual, type VGroup, type VirtualTopo } from '../topo/virtual';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';

function findDevAtPoint(devs: readonly DevBox[], pt: [number, number]): DevBox {
  const hit = devs.find(
    (d) => Math.abs(d.x + d.w / 2 - pt[0]) < 0.5 && (Math.abs(d.y - pt[1]) < 0.5 || Math.abs(d.y + d.h - pt[1]) < 0.5),
  );
  if (!hit) {
    throw new Error(`No DevBox found at (${pt[0]}, ${pt[1]})`);
  }
  return hit;
}

function assertNonOverlappingSets(box: SetBox): void {
  for (let i = 0; i + 1 < box.sets.length; i++) {
    expect(box.sets[i].x + box.sets[i].w + M.gap).toBeLessThanOrEqual(box.sets[i + 1].x);
  }
  for (const child of box.sets) {
    if (child.label) {
      expect(child.w).toBeGreaterThanOrEqual(Math.ceil(child.label.length * 6.2) + 2 * M.set.pad);
    }
    assertNonOverlappingSets(child);
  }
}

function assertInducedSubgraphLines(v: VirtualTopo, options: DiagramOptions): number[] {
  const diagram = layoutDiagram(v, options);
  const expanded = expandVirtualLinks(v.groups, v.links);
  const devsByGroup = new Map<string, DevBox[]>(diagram.boxes.map((b: GroupBox) => [b.group.name, groupDevices(b)]));

  return v.links.map((link, linkIdx) => {
    const fromDevs = devsByGroup.get(link.from.group) ?? [];
    const toDevs = devsByGroup.get(link.to.group) ?? [];
    const drawnFrom = new Set(fromDevs.map((d) => d.memberIdx).filter((m): m is number => m !== undefined));
    const drawnTo = new Set(toDevs.map((d) => d.memberIdx).filter((m): m is number => m !== undefined));

    const actualPairs = diagram.lines
      .filter((ln) => ln.link === linkIdx)
      .map((ln) => {
        const da = findDevAtPoint(fromDevs, ln.from);
        const db = findDevAtPoint(toDevs, ln.to);
        return `${da.memberIdx}->${db.memberIdx}`;
      })
      .sort();

    const expectedSet = new Set<string>();
    for (const rp of expanded.get(link) ?? []) {
      if (drawnFrom.has(rp.fromMemberIdx) && drawnTo.has(rp.toMemberIdx)) {
        expectedSet.add(`${rp.fromMemberIdx}->${rp.toMemberIdx}`);
      }
    }
    expect(actualPairs, `link ${link.name} (${JSON.stringify(options.partition)})`).toEqual([...expectedSet].sort());
    return actualPairs.length;
  });
}

const FOUR_SU_TOPOLOGY = [
  'schema: dc-lab/topology@1',
  'name: four-su-fabric',
  '',
  'device_set_groups:',
  '  server:',
  '    role: server',
  '    count: 224',
  '    partitions:',
  '      - { key: su, count: 4 }',
  '      - { key: rack, count: 14, per: su }',
  '    ports:',
  '      be: p{1-32}',
  '      oob: oob1',
  '',
  '  t0:',
  '    role: tor',
  '    count: 128',
  '    partitions:',
  '      - { key: su, count: 4 }',
  '      - { key: plane, count: 32, per: su }',
  '    ports:',
  '      down: d{1-56}',
  '      up: u{1-32}',
  '',
  '  t1:',
  '    role: leaf',
  '    count: 32',
  '    partitions:',
  '      - { key: plane, count: 32 }',
  '    ports:',
  '      down: d{1-4}',
  '',
  '  mgmt:',
  '    role: mgmt',
  '    count: 56',
  '    partitions:',
  '      - { key: su, count: 4 }',
  '      - { key: rack, count: 14, per: su }',
  '    ports:',
  '      down: p{1-4}',
  '',
  'topo:',
  '  - name: server-t0',
  '    from: { group: server, key: "${su}", ports: be }',
  '    to:   { group: t0,     key: "${su}", ports: down }',
  '    pattern: { type: mesh, per_pair: 1 }',
  '',
  '  - name: t0-t1',
  '    from: { group: t0, key: "${plane}", ports: up }',
  '    to:   { group: t1, key: "${plane}", ports: down }',
  '    pattern: { type: mesh, per_pair: 1 }',
  '',
  '  - name: server-mgmt',
  '    from: { group: server, key: "${su}.${rack}", ports: oob }',
  '    to:   { group: mgmt,   key: "${su}.${rack}", ports: down }',
  '    pattern: { type: mesh, per_pair: 1 }',
  '',
].join('\n');

describe('Topo Builder diagram: one-device partition set boxes and group captions', () => {
  it('draws labelled set boxes for every 1-device level on the 4-su topology while keeping device coords and link counts unchanged', () => {
    const v = parseVirtual(FOUR_SU_TOPOLOGY);
    expect(v.problems).toEqual([]);

    const opts: DiagramOptions = { partition: { t0: 'su>plane' }, ports: true };
    const diagram = layoutDiagram(v, opts);
    const box = (name: string) => diagram.boxes.find((b) => b.group.name === name)!;

    // 1. t0 (`su › plane`): `su 1 · 32 dev`, `su 2 · 32 dev`, `su 4 · 32 dev`, each holding `plane 1 · 1 dev`, `plane 2 · 1 dev`, `plane 32 · 1 dev` -> device `1`
    const t0Box = box('t0');
    expect(t0Box.nesting).toEqual(['su', 'plane']);
    expect(t0Box.caption).toBe('su 4 x 32 › plane 32 x 1');
    expect(t0Box.body.sets.map((s) => s.label)).toEqual(['su 1 · 32 dev', 'su 2 · 32 dev', 'su 4 · 32 dev']);
    expect(t0Box.body.ellipses).toHaveLength(1);
    for (const [suIdx, suVal] of ['1', '2', '4'].entries()) {
      const suSet = t0Box.body.sets[suIdx];
      const innerRow = suSet.sets[0];
      expect(innerRow.sets.map((s) => s.label)).toEqual(['plane 1 · 1 dev', 'plane 2 · 1 dev', 'plane 32 · 1 dev']);
      expect(innerRow.ellipses).toHaveLength(1);
      for (const [plIdx, plVal] of ['1', '2', '32'].entries()) {
        const plSet = innerRow.sets[plIdx];
        const devRow = plSet.sets[0];
        expect(devRow.ellipses).toEqual([]);
        expect(devRow.devices).toHaveLength(1);
        expect(devRow.devices[0]).toMatchObject({
          label: '1',
          title: 'device 1 of 1',
          values: { su: suVal, plane: plVal },
          indices: { su: Number(plVal), plane: 1 },
          memberIdx: (Number(suVal) - 1) * 32 + (Number(plVal) - 1),
          index: 1,
        });
      }
    }

    // 2. t1 (`plane`): `plane 1 · 1 dev`, `plane 2 · 1 dev`, `plane 32 · 1 dev` -> device `1`
    const t1Box = box('t1');
    expect(t1Box.nesting).toEqual(['plane']);
    expect(t1Box.caption).toBe('plane 32 x 1');
    expect(t1Box.body.sets.map((s) => s.label)).toEqual(['plane 1 · 1 dev', 'plane 2 · 1 dev', 'plane 32 · 1 dev']);
    expect(t1Box.body.ellipses).toHaveLength(1);
    expect(groupDevices(t1Box).map((d) => ({ label: d.label, plane: d.values.plane, memberIdx: d.memberIdx }))).toEqual([
      { label: '1', plane: '1', memberIdx: 0 },
      { label: '1', plane: '2', memberIdx: 1 },
      { label: '1', plane: '32', memberIdx: 31 },
    ]);

    // 3. mgmt (`su › rack`): `rack 1 · 1 dev`, `rack 2 · 1 dev`, `rack 14 · 1 dev` inside each drawn `su`
    const mgmtBox = box('mgmt');
    expect(mgmtBox.nesting).toEqual(['su', 'rack']);
    expect(mgmtBox.caption).toBe('su 4 x 14 › rack 14 x 1');
    expect(mgmtBox.body.sets.map((s) => s.label)).toEqual(['su 1 · 14 dev', 'su 2 · 14 dev', 'su 4 · 14 dev']);
    for (const [suIdx, suVal] of ['1', '2', '4'].entries()) {
      const innerRow = mgmtBox.body.sets[suIdx].sets[0];
      expect(innerRow.sets.map((s) => s.label)).toEqual(['rack 1 · 1 dev', 'rack 2 · 1 dev', 'rack 14 · 1 dev']);
      expect(innerRow.ellipses).toHaveLength(1);
      for (const [rkIdx, rkVal] of ['1', '2', '14'].entries()) {
        const devRow = innerRow.sets[rkIdx].sets[0];
        expect(devRow.devices).toHaveLength(1);
        expect(devRow.devices[0]).toMatchObject({
          label: '1',
          values: { su: suVal, rack: rkVal },
          indices: { su: Number(rkVal), rack: 1 },
          memberIdx: (Number(suVal) - 1) * 14 + (Number(rkVal) - 1),
          index: 1,
        });
      }
    }

    // 4. Sibling set boxes fit their labels without colliding, and line counts + endpoints match expanded subgraph
    for (const b of diagram.boxes) {
      assertNonOverlappingSets(b.body);
    }
    // server-t0: 3 drawn su * (3 racks * 3 servers = 9) * 3 t0 = 81
    // t0-t1: 3 drawn planes * 3 su * 1 t1 = 9
    // server-mgmt: 3 drawn su * 3 drawn racks * 3 servers * 1 mgmt = 27
    expect(assertInducedSubgraphLines(v, opts)).toEqual([81, 9, 27]);
    expect(assertInducedSubgraphLines(v, DEFAULT_OPTIONS)).toEqual([81, 9, 27]);

    const svg = renderToStaticMarkup(
      <TopoDiagramView topo={v} diagram={diagram} view={{}} onView={() => {}} onSelect={() => {}} />,
    );
    expect(svg).toContain('by su 4 x 32 › plane 32 x 1');
    expect(svg).toContain('by plane 32 x 1');
    expect(svg).toContain('by su 4 x 14 › rack 14 x 1');
    expect(svg).toContain('plane 1 · 1 dev');
    expect(svg).toContain('plane 2 · 1 dev');
    expect(svg).toContain('plane 32 · 1 dev');
    expect(svg).toContain('rack 1 · 1 dev');
    expect(svg).toContain('rack 14 · 1 dev');
  });

  it('computes drawn set counts and devices per drawn set in captions across single, chained, reverse, skipped-ancestor, flat, and uneven nestings', () => {
    const v = parseVirtual(FOUR_SU_TOPOLOGY);
    const captionOf = (group: string, split: string) =>
      layoutDiagram(v, { partition: { [group]: split }, ports: false }).boxes.find((b) => b.group.name === group)!
        .caption;

    // t0 (`count: 128`, `su: 4`, `plane: 32, per: su`):
    expect(captionOf('t0', 'plane')).toBe('plane 32 x 4');
    expect(captionOf('t0', 'su>plane')).toBe('su 4 x 32 › plane 32 x 1');
    expect(captionOf('t0', 'plane>su')).toBe('plane 32 x 4 › su 4 x 1');
    expect(captionOf('t0', 'su')).toBe('su 4 x 32');
    expect(captionOf('t0', '')).toBe('devices');

    // Verify `t0` split by `plane` alone actually draws 4-device `plane` sets (`1, 2, …, 4`)
    const planeOnlyT0 = layoutDiagram(v, { partition: { t0: 'plane' }, ports: false }).boxes.find(
      (b) => b.group.name === 't0',
    )!;
    expect(planeOnlyT0.body.sets.map((s) => s.label)).toEqual([
      'plane 1 · 4 dev',
      'plane 2 · 4 dev',
      'plane 32 · 4 dev',
    ]);
    expect(planeOnlyT0.body.sets[0].sets[0].devices.map((d) => d.label)).toEqual(['1', '2', '4']);
    expect(assertInducedSubgraphLines(v, { partition: { t0: 'plane' }, ports: false })).toEqual([81, 9, 27]);

    // mgmt (`count: 56`, `su: 4`, `rack: 14, per: su`):
    expect(captionOf('mgmt', 'rack')).toBe('rack 14 x 4');
    expect(captionOf('mgmt', 'su>rack')).toBe('su 4 x 14 › rack 14 x 1');

    // 3-level chain (`region: 2`, `pod: 3, per: region`, `rack: 2, per: pod`, `count: 24`):
    const chain3 = parseVirtual(`device_set_groups:
  g:
    role: server
    count: 24
    partitions:
      - { key: region, count: 2 }
      - { key: pod, count: 3, per: region }
      - { key: rack, count: 2, per: pod }
    ports: { p: e1 }
`);
    const chainCap = (split: string) => layoutDiagram(chain3, { partition: { g: split }, ports: false }).boxes[0].caption;
    expect(chainCap('rack')).toBe('rack 2 x 12');
    expect(chainCap('pod>rack')).toBe('pod 3 x 8 › rack 2 x 4');
    expect(chainCap('region>rack')).toBe('region 2 x 12 › rack 2 x 6');
    expect(chainCap('region>pod')).toBe('region 2 x 12 › pod 3 x 4');

    // Uneven `sizes` keep showing the key name only (both standalone and paired with an equal key):
    const uneven = parseVirtual(`device_set_groups:
  flat_uneven:
    role: server
    count: 98
    partitions:
      - { key: su, sizes: { "1-3": 28, "4": 14 } }
      - { key: rack, count: 7 }
    ports: { p: e1 }
  chained_uneven:
    role: tor
    count: 6
    partitions:
      - { key: su, count: 2 }
      - { key: plane, sizes: { "1": 1, "2": 1, "3": 1 }, per: su }
    ports: { p: e1 }
`);
    expect(uneven.problems).toEqual([]);
    const flatBox = layoutDiagram(uneven, { partition: { flat_uneven: 'su>rack' }, ports: false }).boxes[0];
    expect(flatBox.caption).toBe('su › rack 7 x 14');
    expect(layoutDiagram(uneven, { partition: { flat_uneven: 'su' }, ports: false }).boxes[0].caption).toBe('su');

    const chainedBox = layoutDiagram(uneven, { partition: { chained_uneven: 'su>plane' }, ports: false }).boxes[1];
    expect(chainedBox.caption).toBe('su 2 x 3 › plane');
    expect(chainedBox.body.sets[0].sets[0].sets.map((s) => s.label)).toEqual([
      'plane 1 · 1 dev',
      'plane 2 · 1 dev',
      'plane 3 · 1 dev',
    ]);
  });

  it('omits false uniform or fractional set sizes when an equal partition splits an uneven sizes parent, matching brute-force subset counts across all nesting choices', () => {
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());

    // 1. Repro 1 (`pod` `48 / 16 / 16` + `plane: 8 per pod`, previously rendered `by pod › plane 8 x 3.3`):
    const unevenPodPlanesSrc = `schema: dc-lab/topology@1
name: uneven-pod-planes
device_set_groups:
  t0:
    role: tor
    count: 80
    device_type: switch-64x800g-osfp
    partitions:
      - { key: pod, sizes: { a: 48, b: 16, c: 16 } }
      - { key: plane, count: 8, per: pod }
    ports:
      up: osfp/{1-8}
  t1:
    role: spine
    count: 8
    device_type: switch-64x800g-osfp
    partitions:
      - { key: plane, count: 8 }
    ports:
      down: osfp/{1-30}
topo:
  - name: t0-t1
    from: { group: t0, key: "\${plane}", ports: up }
    to:   { group: t1, key: "\${plane}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
    cable: dac-800g
`;
    const vPodPlanes = parseVirtual(unevenPodPlanesSrc);
    expect(vPodPlanes.problems).toEqual([]);

    const podPlaneDiag = layoutDiagram(vPodPlanes, { partition: { t0: 'pod>plane' }, ports: true }, {}, {
      t0: '64x800G OSFP Switch (2PSU)',
      t1: '64x800G OSFP Switch (2PSU)',
    });
    const t0PodPlane = podPlaneDiag.boxes.find((b) => b.group.name === 't0')!;
    expect(t0PodPlane.caption).toBe('pod › plane');
    expect(t0PodPlane.body.sets.map((s) => s.label)).toEqual(['pod a · 48 dev', 'pod b · 16 dev', 'pod c · 16 dev']);
    expect(t0PodPlane.body.sets[0].sets[0].sets.map((s) => s.label)).toEqual([
      'plane 1 · 6 dev',
      'plane 2 · 6 dev',
      'plane 8 · 6 dev',
    ]);
    expect(t0PodPlane.body.sets[1].sets[0].sets.map((s) => s.label)).toEqual([
      'plane 1 · 2 dev',
      'plane 2 · 2 dev',
      'plane 8 · 2 dev',
    ]);

    const svg = renderToStaticMarkup(
      <TopoDiagramView topo={vPodPlanes} diagram={podPlaneDiag} view={{}} onView={() => {}} onSelect={() => {}} />,
    );
    expect(svg).toContain('by pod › plane<');
    expect(svg).not.toContain('8 x 3.3');

    const inspectorHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={unevenPodPlanesSrc}
        virtual={vPodPlanes}
        hardware={topoHardware(lib, vPodPlanes)}
        selection={{ kind: 'group', name: 't0' }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(inspectorHtml).toMatch(/aria-label="Partition 1 size"[^>]*>—<\/span>/);
    expect(inspectorHtml).toMatch(/aria-label="Partition 2 size"[^>]*>—<\/span>/);

    // Split by `plane` alone draws 8 equal 10-device plane sets (`6 + 2 + 2 = 10`), and `plane>pod` pairs `plane 8 x 10 › pod`:
    const t0PlaneOnly = layoutDiagram(vPodPlanes, { partition: { t0: 'plane' }, ports: false }).boxes.find(
      (b) => b.group.name === 't0',
    )!;
    expect(t0PlaneOnly.caption).toBe('plane 8 x 10');
    expect(t0PlaneOnly.body.sets.map((s) => s.label)).toEqual([
      'plane 1 · 10 dev',
      'plane 2 · 10 dev',
      'plane 8 · 10 dev',
    ]);
    expect(
      layoutDiagram(vPodPlanes, { partition: { t0: 'plane>pod' }, ports: false }).boxes.find(
        (b) => b.group.name === 't0',
      )!.caption,
    ).toBe('plane 8 x 10 › pod');

    // 2. Repro 2 (`count: 64`, `pod: { a: 48, b: 16 }`, `plane: 8 per pod`, previously rendered false integer `plane 8 x 4` when sets have 6 and 2):
    const v64 = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 64
    partitions:
      - { key: pod, sizes: { a: 48, b: 16 } }
      - { key: plane, count: 8, per: pod }
    ports: { up: osfp1 }
`);
    expect(v64.problems).toEqual([]);
    const t0Box64 = layoutDiagram(v64, { partition: { t0: 'pod>plane' }, ports: false }).boxes[0];
    expect(t0Box64.caption).toBe('pod › plane');
    expect(t0Box64.body.sets[0].sets[0].sets[0].label).toBe('plane 1 · 6 dev');
    expect(t0Box64.body.sets[1].sets[0].sets[0].label).toBe('plane 1 · 2 dev');

    // 3. Partially populated 512-SU range (`su: { "1-511": 252, "512": 126 }`, `rack: 7 per su`, previously rendered `su › rack 7 x 36.0`):
    const v512 = parseVirtual(`device_set_groups:
  server:
    role: server
    count: 128898
    partitions:
      - { key: su, sizes: { "1-511": 252, "512": 126 } }
      - { key: rack, count: 7, per: su }
    ports: { nic: p1 }
`);
    expect(v512.problems).toEqual([]);
    expect(layoutDiagram(v512, { partition: { server: 'su>rack' }, ports: false }).boxes[0].caption).toBe('su › rack');
    expect(layoutDiagram(v512, { partition: { server: 'rack' }, ports: false }).boxes[0].caption).toBe(
      'rack 7 x 18414',
    );

    // 4. Named `sizes` parent with uniform set sizes (`east: 16, west: 16`, `plane: 8 per pod` -> every pod plane has 2 devices, matching `Size: 2`):
    const namedEqualSrc = `device_set_groups:
  t0:
    role: tor
    count: 32
    partitions:
      - { key: pod, sizes: { east: 16, west: 16 } }
      - { key: plane, count: 8, per: pod }
    ports: { up: osfp1 }
`;
    const vNamedEqual = parseVirtual(namedEqualSrc);
    expect(vNamedEqual.problems).toEqual([]);
    expect(layoutDiagram(vNamedEqual, { partition: { t0: 'pod>plane' }, ports: false }).boxes[0].caption).toBe(
      'pod › plane 8 x 2',
    );
    const namedEqualInspector = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={namedEqualSrc}
        virtual={vNamedEqual}
        hardware={topoHardware(lib, vNamedEqual)}
        selection={{ kind: 'group', name: 't0' }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(namedEqualInspector).toMatch(/aria-label="Partition 1 size"[^>]*>—<\/span>/);
    expect(namedEqualInspector).toMatch(/aria-label="Partition 2 size"[^>]*>2<\/span>/);

    // 5. Brute-force subset-size oracle across 3-level uneven chains, reverse chains, sibling `per` splits, and synthetic 0-sized entries:
    const vMatrix = parseVirtual(`device_set_groups:
  uneven_root_chain:
    role: tor
    count: 80
    partitions:
      - { key: region, sizes: { a: 48, b: 16, c: 16 } }
      - { key: pod, count: 2, per: region }
      - { key: plane, count: 4, per: pod }
    ports: { p: e1 }
  uneven_mid_chain:
    role: tor
    count: 20
    partitions:
      - { key: region, count: 2 }
      - { key: pod, sizes: { x: 6, y: 4 }, per: region }
      - { key: plane, count: 2, per: pod }
    ports: { p: e1 }
  sibling_per_uneven:
    role: tor
    count: 64
    partitions:
      - { key: pod, sizes: { a: 48, b: 16 } }
      - { key: rack, count: 2, per: pod }
      - { key: plane, count: 8, per: pod }
    ports: { p: e1 }
`);
    expect(vMatrix.problems).toEqual([]);

    const syntheticZeroGroup: VGroup = {
      name: 'synthetic_zero',
      role: 'tor',
      count: 12,
      partitions: [
        { key: 'pod', count: 3, size: 0, sizes: { east: 6, empty: 0, west: 6 } },
        { key: 'plane', count: 2, size: 0, per: 'pod' },
      ],
      poolOptics: {},
      pools: { p: 1 },
      poolSlots: {},
      poolNames: { p: ['e1'] },
    };
    const allMatrixTopos: VirtualTopo[] = [
      vMatrix,
      { id: 'synthetic', name: 'synthetic', groups: [syntheticZeroGroup], links: [], problems: [] },
    ];

    const assertMatchesBruteForceCaptionOracle = (topo: VirtualTopo, g: VGroup) => {
      const model = analyzeGroupPartitions(g)!;
      expect(model).toBeDefined();
      for (const choice of ['', ...nestingChoices(g)]) {
        const box = layoutDiagram(topo, { partition: { [g.name]: choice }, ports: false }).boxes.find(
          (b) => b.group.name === g.name,
        )!;
        if (choice === '') {
          expect(box.caption).toBe('devices');
          continue;
        }
        const keys = choice.split('>');
        const expectedSegments = keys.map((k, idx) => {
          const p = g.partitions.find((x) => x.key === k)!;
          if (p.sizes) return k;
          const sizes = new Set<number>();
          if (idx === 0) {
            for (const v0 of allValues(g, k)) {
              sizes.add(model.countMatchingSubset({ [k]: v0 }));
            }
          } else {
            const k0 = keys[0];
            if (model.flatNestsInside(k0, k)) {
              for (const v0 of allValues(g, k0)) {
                if (model.countMatchingSubset({ [k0]: v0 }) === 0) continue;
                const span = model.nestedInnerValues(k0, v0, k)!;
                const innerVals =
                  span.rangeStart !== undefined && span.rangeEnd !== undefined
                    ? Array.from({ length: span.rangeEnd - span.rangeStart + 1 }, (_, i) => String(span.rangeStart! + i))
                    : [...(span.values ?? [])];
                for (const v1 of innerVals) {
                  sizes.add(model.countMatchingSubset({ [k0]: v0, [k]: v1 }));
                }
              }
            } else {
              for (const v0 of allValues(g, k0)) {
                for (const v1 of allValues(g, k)) {
                  sizes.add(model.countMatchingSubset({ [k0]: v0, [k]: v1 }));
                }
              }
            }
          }
          const only = sizes.size === 1 ? [...sizes][0] : undefined;
          return only !== undefined && Number.isSafeInteger(only) && only >= 1 ? `${k} ${p.count} x ${only}` : k;
        });
        expect(box.caption, `${g.name} split "${choice}"`).toBe(expectedSegments.join(' › '));
        expect(box.caption).not.toMatch(/\d+\.\d+/);

        // Also check that every drawn SetBox at a uniform level displays that exact integer count:
        keys.forEach((k, idx) => {
          const seg = expectedSegments[idx];
          const m = /^.+ \d+ x (\d+)$/.exec(seg);
          if (!m) return;
          const expectedFmt = Number(m[1]).toLocaleString('en-US');
          const drawnBoxes = idx === 0 ? box.body.sets : box.body.sets.flatMap((s) => s.sets[0]?.sets ?? []);
          for (const sb of drawnBoxes) {
            expect(sb.label).toMatch(new RegExp(`^${k} .+ · ${expectedFmt} dev$`));
          }
        });
      }
    };

    for (const topo of allMatrixTopos) {
      for (const g of topo.groups) {
        assertMatchesBruteForceCaptionOracle(topo, g);
      }
    }

    // Spot-check key 3-level reverse & skipped-middle captions explicitly:
    const matrixCap = (group: string, split: string) =>
      layoutDiagram(vMatrix, { partition: { [group]: split }, ports: false }).boxes.find((b) => b.group.name === group)!
        .caption;
    expect(matrixCap('uneven_root_chain', 'region>pod')).toBe('region › pod');
    expect(matrixCap('uneven_root_chain', 'region>plane')).toBe('region › plane');
    expect(matrixCap('uneven_root_chain', 'pod>plane')).toBe('pod 2 x 40 › plane 4 x 10');
    expect(matrixCap('uneven_root_chain', 'plane>pod')).toBe('plane 4 x 20 › pod 2 x 10');
    expect(matrixCap('uneven_mid_chain', 'pod>plane')).toBe('pod › plane');
    expect(matrixCap('uneven_mid_chain', 'pod>region')).toBe('pod › region');
    expect(matrixCap('uneven_mid_chain', 'region>plane')).toBe('region 2 x 10 › plane 2 x 5');
    expect(matrixCap('uneven_mid_chain', 'plane>region')).toBe('plane 2 x 10 › region 2 x 5');
    expect(matrixCap('sibling_per_uneven', 'rack>plane')).toBe('rack 2 x 32 › plane 8 x 8');
  });

  it('documents the set-box rule and caption format in spec/l12/topology-compiler.md with no leftover collapse text', async () => {
    const fsMod = (await import(/* @vite-ignore */ `${'node:'}fs/promises`)) as {
      readFile(path: URL, encoding: 'utf8'): Promise<string>;
    };
    const spec = await fsMod.readFile(new URL('../../../spec/l12/topology-compiler.md', import.meta.url), 'utf8');
    expect(spec).not.toContain('labelled by the value');
    expect(spec).toContain('<key> <drawn sets> x <devices per drawn set>');
    expect(spec).toContain('su 4 x 32 › plane 32 x 1');
    expect(spec).toContain('pod › plane');
    expect(spec).toContain('plane 32 x 4');
    expect(spec).toContain('plane 1 · 1 dev');
  });
});
