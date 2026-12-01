import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TopoDiagramView } from '../../features/topo/topo-diagram';
import {
  DEFAULT_OPTIONS,
  groupDevices,
  layoutDiagram,
  M,
  type DevBox,
  type DiagramOptions,
  type GroupBox,
  type SetBox,
} from '../topo/diagram';
import { expandVirtualLinks } from '../topo/expand';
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
  'topology: four-su-fabric',
  'version: 1',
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

  it('documents the set-box rule and caption format in spec/10-topology-compiler.md with no leftover collapse text', async () => {
    const fsMod = (await import(/* @vite-ignore */ `${'node:'}fs/promises`)) as {
      readFile(path: URL, encoding: 'utf8'): Promise<string>;
    };
    const spec = await fsMod.readFile(new URL('../../../spec/10-topology-compiler.md', import.meta.url), 'utf8');
    expect(spec).not.toContain('labelled by the value');
    expect(spec).toContain('<key> <drawn sets> x <devices per drawn set>');
    expect(spec).toContain('su 4 x 32 › plane 32 x 1');
    expect(spec).toContain('plane 32 x 4');
    expect(spec).toContain('plane 1 · 1 dev');
  });
});
