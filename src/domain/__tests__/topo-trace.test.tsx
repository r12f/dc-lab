import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Library } from '../library/library';
import { BUILTIN_CATALOG_FOR_TESTS, emptyProjectWithTestDevices } from './catalog-fixture';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import type { RackDesign } from '../design/types';
import type { DcLayout } from '../layout/types';
import { newLayout } from '../layout/factory';
import { addRowAfter } from '../layout/insert';
import { changeDesigns } from '../layout/move';
import { applicableCrossCables, crossEndKey, planCrossCables, pruneCrossCables, usedCrossEnds } from '../layout/cross-cables';
import { buildDcBom } from '../layout/metrics';
import { bypassPassThrough, cablePairs, defaultCollapsed, moveBlocks, portConnectorCount, rackPortLayout, reconcileTrace, topBlockOf, traceDrawing, traceTopology, tracePortKey } from '../layout/topo-trace';
import { planCable } from '../design/cable-assign';
import { toggleCrossRack } from '../design/cross-rack';
import { CrossCablingPanel, type CrossSides } from '../../features/layout/cross-cabling-panel';
import { LayoutCanvas } from '../../features/layout/layout-canvas';
import type { LayoutEditor } from '../../features/layout/use-layout-editor';
import { TraceView } from '../../features/layout/trace-view';
import { TracePanel } from '../../features/layout/trace-panel';
import { useAppStore } from '../../state/store';

const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProjectWithTestDevices());
const SW = 'switch-32x400g-qsfpdd';
const FH = 'fiber-housing-80xmmc16';

// Rack 1: SW1 + SW2 joined by a DAC, SW1 port 1 -> housing front fm1/1. Rack 2: housing rear rm1/1 is trunked to
// rack 3's housing rear; rack 3's housing front fm1/1 -> SW3 port 1. SW4 (rack 3) is cabled to nothing.
function rack(id: string, withPeer: boolean): RackDesign {
  const d = newDesign(id, id, 'network-42ru-600');
  d.placements.push({
    ...newPlacement('sw', SW, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
    portSettings: { 'qsfpdd/1': { reach: 'DR4' } },
  });
  d.placements.push(newPlacement('fh', FH, 'FH1', { kind: 'rack', position: 40, face: 'front' }));
  d.crossRack = [
    { placementId: 'fh', portRef: 'rm1/1', connector: 1 },
    { placementId: 'fh', portRef: 'rm1/2', connector: 1 },
  ];
  d.cables.push({ id: 'c1', from: [{ placementId: 'fh', portRef: 'fm1/1', connector: 1 }], to: [{ placementId: 'sw', portRef: 'qsfpdd/1', connector: 1 }], route: 'left', mediaId: 'mmc16-to-mpo8-smf', quantity: 1 });
  if (withPeer) {
    d.placements.push(newPlacement('sw2', SW, 'SW2', { kind: 'rack', position: 3, face: 'front' }));
    d.cables.push({ id: 'c2', from: [{ placementId: 'sw', portRef: 'qsfpdd/2' }], to: [{ placementId: 'sw2', portRef: 'qsfpdd/2' }], route: 'left', mediaId: 'dac-400g-qsfpdd', quantity: 1 });
  } else {
    d.placements.push(newPlacement('sw4', SW, 'SW4', { kind: 'rack', position: 5, face: 'front' }));
  }
  return d;
}
const d1 = rack('d1', true);
const d3 = rack('d3', false);
const designs = (id: string) => ({ d1, d3 } as Record<string, RackDesign>)[id];
const layout = {
  id: 'l', assignments: [
    { id: 'r1', rowId: 'x', startTile: 0, designId: 'd1', label: 'R1' },
    { id: 'r3', rowId: 'x', startTile: 2, designId: 'd3', label: 'R3' },
  ],
  crossCables: [{ id: 'xc', mediaId: 'mmc-smf', from: [{ assignmentId: 'r1', placementId: 'fh', portRef: 'rm1/1', connector: 1 }], to: [{ assignmentId: 'r3', placementId: 'fh', portRef: 'rm1/1', connector: 1 }] }],
} as unknown as DcLayout;
const SW1 = Array.from({ length: 32 }, (_, i) => ({ placementId: 'sw', portRef: `qsfpdd/${i + 1}` }));
const key = (a: string, p: string, r: string) => tracePortKey({ assignmentId: a, placementId: p, portRef: r });

describe('topo tracing', () => {
  it('cable connector pairing: 1:1, 1:n fan-out, shuffle = all to all', () => {
    expect(cablePairs(2, 2)).toEqual([[0, 0], [1, 1]]);
    expect(cablePairs(2, 4)).toEqual([[0, 0], [0, 1], [1, 2], [1, 3]]);
    expect(cablePairs(2, 2, true)).toHaveLength(4);
  });
  it('without B: everything connected to A, through housings (front to rear) and cross-rack trunks', () => {
    const r = traceTopology(lib, designs, layout, { assignmentId: 'r1', ports: SW1 });
    const ends = new Set(r.links.flatMap((l) => [l.a, l.b]));
    expect(ends.has(key('r3', 'sw', 'qsfpdd/1'))).toBe(true);
    expect(ends.has(key('r1', 'sw2', 'qsfpdd/2'))).toBe(true);
    expect(r.links.map((l) => l.kind).sort()).toEqual(['cable', 'cable', 'cable', 'cross', 'pass', 'pass']);
  });
  it('with B: only links on paths to B (the DAC branch to SW2 is dropped)', () => {
    const r = traceTopology(lib, designs, layout, { assignmentId: 'r1', ports: SW1 }, { assignmentId: 'r3', ports: [{ placementId: 'sw', portRef: 'qsfpdd/1' }] });
    expect(r.links).toHaveLength(5);
    expect(r.links.some((l) => l.mediaId === 'dac-400g-qsfpdd')).toBe(false);
    // Unconnected B: no path.
    expect(traceTopology(lib, designs, layout, { assignmentId: 'r1', ports: SW1 }, { assignmentId: 'r3', ports: [{ placementId: 'sw4', portRef: 'qsfpdd/1' }] }).links).toEqual([]);
  });
  it('a rack side = all its devices; the drawing puts A devices in column 0 and renders to SVG', () => {
    const r = traceTopology(lib, designs, layout, { assignmentId: 'r1' });
    const t = { id: 't', name: 'R1 → all', layoutId: 'l', a: { assignmentId: 'r1' }, ...r };
    const d = traceDrawing(lib, designs, layout, t);
    expect(d.nodes.filter((n) => n.side === 'a').map((n) => n.label).sort()).toEqual(['FH1', 'SW1', 'SW2']);
    // Fiber housings add no level: r1 SW1 -> FH1 -> trunk -> r3 FH1 -> SW1 is one hop; each housing sits in the column
    // of the switch it serves.
    const colOf = (rack: string, label: string) => d.nodes.find((n) => n.label === label && n.assignmentId === rack)?.column;
    expect([colOf('r1', 'SW1'), colOf('r1', 'FH1'), colOf('r3', 'FH1'), colOf('r3', 'SW1')]).toEqual([0, 0, 1, 1]);
    const svg = renderToStaticMarkup(<TraceView lib={lib} designs={designs} layout={layout} trace={t} />);
    expect(svg.match(/<polyline/g)!.length).toBe(d.edges.length * 3);
    // One line per cable type between two boxes, with its cable count; hover tells count and type.
    const sw = d.edges.find((e) => e.mediaId === 'dac-400g-qsfpdd')!;
    expect(sw).toMatchObject({ cables: 1, count: 1, media: lib.cableMedia.get('dac-400g-qsfpdd')!.name });
    expect(svg).toContain(`1 × ${sw.media}`);
    expect(new Set(d.edges.map((e) => `${e.a}|${e.b}|${e.mediaId}`)).size).toBe(d.edges.length);
  });
  it('collapsed rack block: one summary node, its edges summed onto it, inner edges dropped; lanes never share', () => {
    const r = traceTopology(lib, designs, layout, { assignmentId: 'r1' });
    const t = { id: 't', name: 'x', layoutId: 'l', a: { assignmentId: 'r1' }, ...r };
    const open = traceDrawing(lib, designs, layout, t);
    const same = open.edges.filter((e) => e.lane !== undefined);
    expect(same.length).toBeGreaterThan(0);
    const shut = traceDrawing(lib, designs, layout, t, new Set(['r1@0']));
    const n = shut.nodes.filter((x) => x.assignmentId === 'r1' && x.column === 0);
    expect(n).toHaveLength(1);
    expect(n[0].devices).toBe(3);
    expect(n[0].sub).toMatch(/2x .*1x /);
    // Edges inside the collapsed block are gone (r1's same-column brackets).
    expect(shut.edges.some((e) => e.lane !== undefined && e.a.includes('r1') && e.b.includes('r1'))).toBe(false);
    expect(shut.racks.find((x) => x.key === 'r1@0')).toMatchObject({ collapsed: true, devices: 3 });
  });
  it('racks of one design in a column merge into one block', () => {
    // Two racks of design d3 reached from r1: make r3b a second rack of the same design, trunked like r3.
    const l2 = {
      ...layout,
      assignments: [...layout.assignments, { id: 'r3b', rowId: 'x', startTile: 4, designId: 'd3', label: 'R3B' }],
      crossCables: [...layout.crossCables!, { id: 'xc2', mediaId: 'mmc-smf', from: [{ assignmentId: 'r1', placementId: 'fh', portRef: 'rm1/2', connector: 1 }], to: [{ assignmentId: 'r3b', placementId: 'fh', portRef: 'rm1/1', connector: 1 }] }],
    } as DcLayout;
    const r = traceTopology(lib, designs, l2, { assignmentId: 'r1' });
    const t = { id: 't', name: 'x', layoutId: 'l', a: { assignmentId: 'r1' }, ...r };
    const init = defaultCollapsed(lib, designs, l2, t);
    expect([...init]).toContain('design:d3@1');
    const d = traceDrawing(lib, designs, l2, t, init);
    const block = d.racks.find((x) => x.key === 'design:d3@1')!;
    expect(block).toMatchObject({ racks: 2, label: '2x d3' });
    expect(d.nodes.filter((n) => n.column === 1)).toHaveLength(1);
    expect(d.racks.filter((x) => x.key.endsWith('@1')).map((x) => x.key)).toEqual(['design:d3@1']);
    // Opening the group: a group block around the two rack blocks.
    const open = traceDrawing(lib, designs, l2, t, new Set());
    const g = open.racks.find((x) => x.key === 'design:d3@1')!;
    const inner = open.racks.filter((x) => x.level === 1 && x.key.endsWith('@1'));
    expect(inner.map((x) => x.label).sort()).toEqual(['R3', 'R3B']);
    for (const r of inner) expect(r.x > g.x && r.y > g.y && r.x + r.w < g.x + g.w && r.y + r.h < g.y + g.h).toBe(true);
  });
  it('dragging a top-level block moves it with its racks and device boxes; the drawing grows to fit', () => {
    const r = traceTopology(lib, designs, layout, { assignmentId: 'r1' });
    const t = { id: 't', name: 'x', layoutId: 'l', a: { assignmentId: 'r1' }, ...r };
    const d = traceDrawing(lib, designs, layout, t, new Set());
    const node = d.nodes.find((n) => n.assignmentId === 'r3')!;
    const blk = topBlockOf(d, node)!;
    expect(blk.assignmentId).toBe('r3');
    const m = moveBlocks(d, { [blk.key]: { dx: 50, dy: 400 } });
    expect(m.racks.find((x) => x.key === blk.key)).toMatchObject({ x: blk.x + 50, y: blk.y + 400 });
    expect(m.nodes.find((n) => n.key === node.key)).toMatchObject({ x: node.x + 50, y: node.y + 400 });
    expect(m.nodes.filter((n) => n.assignmentId === 'r1')).toEqual(d.nodes.filter((n) => n.assignmentId === 'r1'));
    // A dragged block is found again where it is drawn (pressing it again to fold / drag must work).
    const movedNode = m.nodes.find((n) => n.key === node.key)!;
    expect(topBlockOf(m, movedNode)?.key).toBe(blk.key);
    expect(topBlockOf(m, m.racks.find((x) => x.key === blk.key)!)?.key).toBe(blk.key);
    expect(m.height).toBeGreaterThan(blk.y + 400 + blk.h);
  });
  it('every drawn line has cables on it; links without a cable id count by port, never 0', () => {
    const r = traceTopology(lib, designs, layout, { assignmentId: 'r1' });
    const old = {
      id: 't',
      name: 'x',
      layoutId: 'l',
      a: { assignmentId: 'r1' },
      start: r.start,
      links: r.links.map((l) => {
        const copy = { ...l };
        delete copy.cable;
        return copy;
      }),
    };
    for (const t of [{ ...old, links: r.links }, old]) {
      const d = traceDrawing(lib, designs, layout, t, new Set());
      expect(d.edges.length).toBeGreaterThan(0);
      for (const e of d.edges) expect(e.cables).toBeGreaterThan(0);
    }
  });
  it('walks through devices: SW2 (cabled only to SW1 by a DAC) reaches rack 3 via SW1 and the trunk', () => {
    const r = traceTopology(lib, designs, layout, { assignmentId: 'r1', ports: [{ placementId: 'sw2', portRef: 'qsfpdd/2' }] },
      { assignmentId: 'r3', ports: [{ placementId: 'sw', portRef: 'qsfpdd/1' }] });
    expect(r.links.map((l) => l.kind).sort()).toEqual(['cable', 'cable', 'cable', 'cross', 'pass', 'pass']);
  });
  it('with B: only shortest paths (a longer detour is not drawn)', () => {
    // Second, longer way from r1 SW1 to r3: none here, so the shortest-path set equals every A-B link found.
    const r = traceTopology(lib, designs, layout, { assignmentId: 'r1', ports: SW1 }, { assignmentId: 'r3', ports: [{ placementId: 'sw', portRef: 'qsfpdd/1' }] });
    expect(r.links.some((l) => l.mediaId === 'dac-400g-qsfpdd')).toBe(false);
  });
  it('a rack block alone is named by design and rack label; inside a design group by rack label only', () => {
    const r = traceTopology(lib, designs, layout, { assignmentId: 'r1' });
    const t = { id: 't', name: 'x', layoutId: 'l', a: { assignmentId: 'r1' }, ...r };
    const d = traceDrawing(lib, designs, layout, t, new Set());
    expect(d.racks.find((x) => x.key === 'r1@0')?.label).toBe('d1 · R1');
  });
  it('with B: a rack side shows its devices behind its fiber housing, not just the housing the path reaches', () => {
    // A = rack 1 (SW1, SW2, FH1), B = rack 3: the shortest path ends on the housings; SW1 -> FH1 and the SW1-SW2 DAC
    // inside the A rack are shown too.
    const r = traceTopology(lib, designs, layout, { assignmentId: 'r1' }, { assignmentId: 'r3' });
    const devs = new Set(r.links.flatMap((l) => [l.a, l.b]).filter((k) => k.startsWith('r1#')).map((k) => k.split('#')[1]));
    expect([...devs].sort()).toEqual(['fh', 'sw', 'sw2']);
  });
  it('mgmt / console / power ports are endpoints: traffic does not cross a switch through its mgmt port', () => {
    const r = traceTopology(lib, designs, layout, { assignmentId: 'r1', ports: [{ placementId: 'sw', portRef: 'mgmt/1' }] });
    expect(r.links).toEqual([]);
  });
  it('hiding pass-through devices: housings vanish, switch to switch through them is one direct link', () => {
    const r = traceTopology(lib, designs, layout, { assignmentId: 'r1', ports: SW1 }, { assignmentId: 'r3', ports: [{ placementId: 'sw', portRef: 'qsfpdd/1' }] });
    const by = bypassPassThrough(lib, r.links);
    expect(by).toHaveLength(1);
    expect(by[0]).toMatchObject({ a: key('r1', 'sw', 'qsfpdd/1'), b: key('r3', 'sw', 'qsfpdd/1'), kind: 'cross' });
    const t = { id: 't', name: 'x', layoutId: 'l', a: { assignmentId: 'r1', ports: SW1 }, ...r };
    const d = traceDrawing(lib, designs, layout, t, new Set(), true);
    expect(d.nodes.map((n) => n.label).sort()).toEqual(['SW1', 'SW1']);
    expect(d.edges).toHaveLength(1);
    expect(d.nodes.map((n) => n.column).sort()).toEqual([0, 1]);
  });
  it('hiding pass-through: two servers on the legs of one Y cable are not linked to each other', () => {
    // Y cable: housing fm1/1 -> S1 and S2; housing rm1/1 trunked to a switch port.
    const k = (pl: string, pr: string) => tracePortKey({ assignmentId: 'r', placementId: pl, portRef: pr });
    const links = [
      { a: k('fh', 'fm1/1'), b: k('s1', 'p/1'), kind: 'cable' as const, mediaId: 'mmc16-2xmpo8-y-smf', cable: 'y' },
      { a: k('fh', 'fm1/1'), b: k('s2', 'p/1'), kind: 'cable' as const, mediaId: 'mmc16-2xmpo8-y-smf', cable: 'y' },
      { a: k('fh', 'fm1/1'), b: k('fh', 'rm1/1'), kind: 'pass' as const },
      { a: k('fh', 'rm1/1'), b: k('sw', 'osfp/1'), kind: 'cable' as const, mediaId: 'mmc-smf', cable: 't' },
    ];
    const by = bypassPassThrough(lib, links).map((l) => [l.a, l.b].map((x) => x.split('#')[1]).sort().join('-')).sort();
    expect(by).toEqual(['s1-sw', 's2-sw']);
  });
  it('side picker layout lists every cable port of every device (not only cross-rack ones)', () => {
    const l = rackPortLayout(lib, d1);
    expect(l.map((x) => x.placement.label)).toEqual(['FH1', 'SW2', 'SW1']);
    const sw = l.find((x) => x.placement.id === 'sw')!;
    expect(sw.faces.flatMap((f) => f.groups).reduce((n, g) => n + g.count, 0)).toBeGreaterThanOrEqual(34);
    const html = renderToStaticMarkup(<TracePanel lib={lib} designs={designs} layout={layout}
      sides={{ a: { assignmentId: 'r1', ports: [{ placementId: 'sw', portRef: 'qsfpdd/1' }] } }} onSides={() => {}} />);
    expect(html.match(/class="cross-port selected"/g)).toHaveLength(1);
    expect(html.match(/class="cross-port/g)!.length).toBeGreaterThan(80 + 64);
  });

  it('uncabled rack with a pass-through fiber housing produces 0 traced links and never renders uncabled devices', () => {
    const uncb = newDesign('uncb', 'Uncabled Rack', 'network-48ru-600');
    uncb.placements.push(newPlacement('srv1', 'gpu-server-8ru-4x800g', 'SRV1', { kind: 'rack', position: 1, face: 'front' }));
    uncb.placements.push(newPlacement('pp1', 'fiber-housing-2ru-144xmpo8', 'PP1', { kind: 'rack', position: 45, face: 'front' }));

    const uncbDesigns = (id: string) => (id === 'uncb' ? uncb : undefined);
    const uncbLayout = {
      id: 'l-uncb',
      assignments: [{ id: 'row2-03', rowId: 'row2', startTile: 2, designId: 'uncb', label: 'Row2-03' }],
      crossCables: [],
    } as unknown as DcLayout;

    const r = traceTopology(lib, uncbDesigns, uncbLayout, { assignmentId: 'row2-03' });
    expect(r.links).toEqual([]);

    const emptyTrace = { id: 't-uncb', name: 'Row2-03 → all', layoutId: 'l-uncb', a: { assignmentId: 'row2-03' }, ...r };
    expect(traceDrawing(lib, uncbDesigns, uncbLayout, emptyTrace, new Set(), false).nodes).toEqual([]);
    expect(traceDrawing(lib, uncbDesigns, uncbLayout, emptyTrace, new Set(), true).nodes).toEqual([]);

    // Direct SW1 <-> SRV1 cable in a rack that also holds an uncabled PP1 must not drag PP1 onto the diagram.
    uncb.placements.push(newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 20, face: 'front' }));
    uncb.cables.push({
      id: 'direct-1',
      from: [{ placementId: 'sw1', portRef: 'osfp/1' }],
      to: [{ placementId: 'srv1', portRef: 'be/1' }],
      route: 'left',
      mediaId: 'dac-800g',
      quantity: 1,
    });
    const rDirect = traceTopology(lib, uncbDesigns, uncbLayout, { assignmentId: 'row2-03' });
    expect(rDirect.links).toHaveLength(1);
    const tDirect = { id: 't-dir', name: 'Row2-03 → all', layoutId: 'l-uncb', a: { assignmentId: 'row2-03' }, ...rDirect };
    expect(traceDrawing(lib, uncbDesigns, uncbLayout, tDirect, new Set(), false).nodes.map((n) => n.label).sort()).toEqual(['SRV1', 'SW1']);
  });

  it('trunk-only and partially patched structured-cabling traces count only cabled housing ports and hide cleanly without phantom devices', () => {
    const trunkPorts = Array.from({ length: 20 }, (_, i) => `rc1/${i + 1}`);

    const buildStructuredPair = (withPatchCords: boolean) => {
      const leaf = newDesign('lfrk', 'Leaf Rack', 'network-48ru-600');
      leaf.placements.push({
        ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 20, face: 'front' }),
        groupSettings: { osfp: { reach: 'DR4' } },
      });
      leaf.placements.push(newPlacement('pp1', 'fiber-housing-2ru-144xmpo8', 'PP1', { kind: 'rack', position: 45, face: 'front' }));
      leaf.crossRack = trunkPorts.map((portRef) => ({ placementId: 'pp1', portRef, connector: 1 }));

      const gpu = newDesign('gpur', 'GPU Rack', 'network-48ru-600');
      gpu.placements.push({
        ...newPlacement('srv1', 'gpu-server-8ru-4x800g', 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
        groupSettings: { be: { reach: 'DR4' } },
      });
      gpu.placements.push(newPlacement('pp1', 'fiber-housing-2ru-144xmpo8', 'PP1', { kind: 'rack', position: 45, face: 'front' }));
      gpu.crossRack = trunkPorts.map((portRef) => ({ placementId: 'pp1', portRef, connector: 1 }));

      if (withPatchCords) {
        for (let i = 1; i <= 4; i++) {
          leaf.cables.push({
            id: `lc-${i}`,
            from: [{ placementId: 'sw1', portRef: `osfp/${i}` }],
            to: [{ placementId: 'pp1', portRef: `fc1/${i}` }],
            route: 'left',
            mediaId: 'mpo8-smf',
            quantity: 1,
          });
          gpu.cables.push({
            id: `gc-${i}`,
            from: [{ placementId: 'pp1', portRef: `fc1/${i}` }],
            to: [{ placementId: 'srv1', portRef: `be/${i}` }],
            route: 'left',
            mediaId: 'mpo8-smf',
            quantity: 1,
          });
        }
      }

      const map: Record<string, RackDesign> = { lfrk: leaf, gpur: gpu };
      const pairLayout = {
        id: 'l-sc',
        assignments: [
          { id: 'row1-01', rowId: 'row1', startTile: 0, designId: 'lfrk', label: 'Row1-01' },
          { id: 'row2-01', rowId: 'row2', startTile: 0, designId: 'gpur', label: 'Row2-01' },
        ],
        crossCables: [
          {
            id: 'trunk-1',
            mediaId: 'mpo8-160f-trunk-smf',
            from: trunkPorts.map((portRef) => ({ assignmentId: 'row1-01', placementId: 'pp1', portRef, connector: 1 })),
            to: trunkPorts.map((portRef) => ({ assignmentId: 'row2-01', placementId: 'pp1', portRef, connector: 1 })),
          },
        ],
      } as unknown as DcLayout;
      return { lookup: (id: string) => map[id], pairLayout };
    };

    // 1. Trunk-only (20x MPO-8M trunk, no in-rack patch cords yet): 20 cross links, 20 ports per PP1, 0 phantom nodes when hidden.
    const trunkOnly = buildStructuredPair(false);
    const rTrunk = traceTopology(lib, trunkOnly.lookup, trunkOnly.pairLayout, { assignmentId: 'row1-01' }, { assignmentId: 'row2-01' });
    expect(rTrunk.links).toHaveLength(20);
    expect(rTrunk.links.every((l) => l.kind === 'cross')).toBe(true);

    const tTrunk = {
      id: 't-trunk',
      name: 'Row1-01 → Row2-01',
      layoutId: 'l-sc',
      a: { assignmentId: 'row1-01' },
      b: { assignmentId: 'row2-01' },
      ...rTrunk,
    };
    const dTrunkShown = traceDrawing(lib, trunkOnly.lookup, trunkOnly.pairLayout, tTrunk, new Set(), false);
    expect(dTrunkShown.nodes.map((n) => ({ key: n.key, side: n.side, ports: n.ports, column: n.column }))).toEqual([
      { key: 'row1-01#pp1', side: 'a', ports: 20, column: 0 },
      { key: 'row2-01#pp1', side: 'b', ports: 20, column: 1 },
    ]);

    const dTrunkHidden = traceDrawing(lib, trunkOnly.lookup, trunkOnly.pairLayout, tTrunk, new Set(), true);
    expect(dTrunkHidden.nodes).toEqual([]);
    expect(dTrunkHidden.edges).toEqual([]);
    expect(dTrunkHidden.racks).toEqual([]);

    // Picking a single unpatched front port fc1/1 whose rear rc1/1 is trunked still traces onto its trunk leg.
    const rSingleFront = traceTopology(
      lib,
      trunkOnly.lookup,
      trunkOnly.pairLayout,
      { assignmentId: 'row1-01', ports: [{ placementId: 'pp1', portRef: 'fc1/1' }] },
      { assignmentId: 'row2-01' },
    );
    expect(rSingleFront.links.map((l) => l.kind).sort()).toEqual(['cross', 'pass']);

    // 2. Patched 4 front ports + 20-port rear trunk: 8 cable + 20 cross + 8 active pass = 36 links; PP1 shows 24 cabled ports, not 288.
    const patched = buildStructuredPair(true);
    const rPatched = traceTopology(lib, patched.lookup, patched.pairLayout, { assignmentId: 'row1-01' }, { assignmentId: 'row2-01' });
    expect(rPatched.links).toHaveLength(36);
    expect(rPatched.links.filter((l) => l.kind === 'cable')).toHaveLength(8);
    expect(rPatched.links.filter((l) => l.kind === 'cross')).toHaveLength(20);
    expect(rPatched.links.filter((l) => l.kind === 'pass')).toHaveLength(8);

    const tPatched = {
      id: 't-patched',
      name: 'Row1-01 → Row2-01',
      layoutId: 'l-sc',
      a: { assignmentId: 'row1-01' },
      b: { assignmentId: 'row2-01' },
      ...rPatched,
    };
    const dPatchedShown = traceDrawing(lib, patched.lookup, patched.pairLayout, tPatched, new Set(), false);
    const portsByKey = Object.fromEntries(dPatchedShown.nodes.map((n) => [n.key, n.ports]));
    expect(portsByKey).toEqual({
      'row1-01#sw1': 4,
      'row1-01#pp1': 24,
      'row2-01#pp1': 24,
      'row2-01#srv1': 4,
    });

    const dPatchedHidden = traceDrawing(lib, patched.lookup, patched.pairLayout, tPatched, new Set(), true);
    expect(dPatchedHidden.nodes.map((n) => ({ key: n.key, ports: n.ports, column: n.column }))).toEqual([
      { key: 'row1-01#sw1', ports: 4, column: 0 },
      { key: 'row2-01#srv1', ports: 4, column: 1 },
    ]);
    expect(dPatchedHidden.edges).toHaveLength(1);
    expect(dPatchedHidden.edges[0]).toMatchObject({ count: 4, cables: 4 });
  });

  it('prevents same-rack self-cabling / duplicate-key canvas errors and cleans stale crossCables on device delete, cross-rack unmark, or design change', () => {
    const torRack = newDesign('tor-rack', 'Tor Rack', 'network-42ru-600');
    torRack.placements.push(newPlacement('p-1', SW, 'SW1', { kind: 'rack', position: 1, face: 'front' }));
    torRack.crossRack = [
      { placementId: 'p-1', portRef: 'qsfpdd/1' },
      { placementId: 'p-1', portRef: 'qsfpdd/2' },
    ];

    const leafRack = newDesign('leaf-rack', 'Leaf Rack', 'network-42ru-600');
    leafRack.placements.push(newPlacement('p-1', SW, 'SW1', { kind: 'rack', position: 1, face: 'front' }));
    leafRack.placements.push(newPlacement('p-2', SW, 'SW2', { kind: 'rack', position: 3, face: 'front' }));
    leafRack.crossRack = [
      { placementId: 'p-1', portRef: 'qsfpdd/1' },
      { placementId: 'p-1', portRef: 'qsfpdd/2' },
      { placementId: 'p-2', portRef: 'qsfpdd/1' },
      { placementId: 'p-2', portRef: 'qsfpdd/2' },
    ];

    const emptyRack = newDesign('empty-rack', 'Empty Rack', 'network-42ru-600');

    const baseRow = addRowAfter(newLayout('dc-1', 'DC 1'));
    const rowId = baseRow.id!;
    const dcLayout: DcLayout = {
      ...baseRow.layout,
      assignments: [
        { id: 'r', rowId, startTile: 0, designId: 'tor-rack', label: 'Row1-01' },
        { id: 'r2', rowId, startTile: 1, designId: 'leaf-rack', label: 'Row1-02' },
      ],
    };
    const lookup = (id: string) => ({ 'tor-rack': torRack, 'leaf-rack': leafRack, 'empty-rack': emptyRack } as Record<string, RackDesign>)[id];

    // 1. Same-rack / self-loop cabling is rejected in domain helpers and never logs React duplicate-key warnings on LayoutCanvas.
    const selfEnd1 = { assignmentId: 'r', placementId: 'p-1', portRef: 'qsfpdd/1' };
    const selfEnd2 = { assignmentId: 'r', placementId: 'p-1', portRef: 'qsfpdd/2' };
    expect(planCrossCables(lib, lookup, dcLayout, [selfEnd2], [selfEnd2], 'aec-400g-qsfpdd').error)
      .toBe('Cross-rack cables must connect two different racks');
    expect(planCrossCables(lib, lookup, dcLayout, [selfEnd1], [selfEnd2], 'aec-400g-qsfpdd').error)
      .toBe('Cross-rack cables must connect two different racks');
    expect(applicableCrossCables(lib, lookup, dcLayout, [selfEnd1], [selfEnd2])).toEqual([]);

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const noopEditor = {} as LayoutEditor;
      const sameRackSvg = renderToStaticMarkup(
        <LayoutCanvas lib={lib} designs={lookup} layout={dcLayout} editor={noopEditor} onSelect={() => {}} crossSides={['r', 'r']} />,
      );
      expect(errSpy).not.toHaveBeenCalled();
      expect(sameRackSvg).toContain('>A/B<');

      const bOnlySvg = renderToStaticMarkup(
        <LayoutCanvas lib={lib} designs={lookup} layout={dcLayout} editor={noopEditor} onSelect={() => {}} crossSides={[undefined, 'r2']} />,
      );
      expect(errSpy).not.toHaveBeenCalled();
      expect(bOnlySvg).toContain('>B<');
      expect(bOnlySvg).not.toContain('>A<');
    } finally {
      errSpy.mockRestore();
    }

    // CrossCablingPanel renders a clear warning and disables Assign if passed identical A/B rack sides.
    const sameSideHtml = renderToStaticMarkup(
      <CrossCablingPanel
        lib={lib}
        designs={lookup}
        layout={dcLayout}
        selectedRackId="r"
        sides={{ a: 'r', b: 'r' } as CrossSides}
        onSides={() => {}}
        onChange={() => {}}
      />,
    );
    expect(sameSideHtml).toContain('Cross-rack cables must connect two different racks');
    expect(sameSideHtml).toMatch(/<button[^>]*disabled=""[^>]*>Assign<\/button>/);

    // 2. Wire `Row1-01 SW1 1` <-> `Row1-02 SW2 1`, then delete `SW2` (`p-2`) in `Leaf Rack`:
    const endA = { assignmentId: 'r', placementId: 'p-1', portRef: 'qsfpdd/1' };
    const endBSw2 = { assignmentId: 'r2', placementId: 'p-2', portRef: 'qsfpdd/1' };
    const endBSw1 = { assignmentId: 'r2', placementId: 'p-1', portRef: 'qsfpdd/1' };
    const wiredPlan = planCrossCables(lib, lookup, dcLayout, [endA], [endBSw2], 'dac-400g-qsfpdd');
    expect(wiredPlan.error).toBeUndefined();

    const wiredLayout: DcLayout = {
      ...dcLayout,
      crossCables: [{ id: 'xc-1', ...wiredPlan.cables[0] }],
    };
    const traceBeforeDelete = {
      id: 'trace-before',
      name: 'Row1-01 → all',
      layoutId: wiredLayout.id,
      a: { assignmentId: 'r' },
      ...traceTopology(lib, lookup, wiredLayout, { assignmentId: 'r' }),
    };
    expect(traceBeforeDelete.links).toHaveLength(1);

    // Delete `SW2` (`p-2`) from `Leaf Rack` (even before store-level pruning runs on raw `wiredLayout`):
    const leafWithoutSw2: RackDesign = {
      ...leafRack,
      placements: leafRack.placements.filter((p) => p.id !== 'p-2'),
      crossRack: leafRack.crossRack?.filter((e) => e.placementId !== 'p-2'),
    };
    const lookupAfterDelete = (id: string) =>
      ({ 'tor-rack': torRack, 'leaf-rack': leafWithoutSw2, 'empty-rack': emptyRack } as Record<string, RackDesign>)[id];

    // Surviving `Row1-01 SW1 1` is immediately free (not `— cabled`) and can be re-wired to `Row1-02 SW1 1`!
    expect(usedCrossEnds(wiredLayout, lookupAfterDelete).has(crossEndKey(endA))).toBe(false);
    const panelAfterDeleteHtml = renderToStaticMarkup(
      <CrossCablingPanel
        lib={lib}
        designs={lookupAfterDelete}
        layout={wiredLayout}
        sides={{ a: 'r', b: 'r2' }}
        onSides={() => {}}
        onChange={() => {}}
      />,
    );
    expect(panelAfterDeleteHtml).not.toContain('— cabled');
    expect(applicableCrossCables(lib, lookupAfterDelete, wiredLayout, [endA], [endBSw1]).length).toBeGreaterThan(0);
    expect(planCrossCables(lib, lookupAfterDelete, wiredLayout, [endA], [endBSw1], 'dac-400g-qsfpdd').error).toBeUndefined();

    // `traceTopology` walks 0 links after `SW2` is deleted, and `traceDrawing` on `traceBeforeDelete` drops ghost `p-2`!
    expect(traceTopology(lib, lookupAfterDelete, wiredLayout, { assignmentId: 'r' }).links).toEqual([]);
    const drawingOfOldTrace = traceDrawing(lib, lookupAfterDelete, wiredLayout, traceBeforeDelete);
    expect(drawingOfOldTrace.nodes).toEqual([]);
    expect(drawingOfOldTrace.edges).toEqual([]);

    // Even if a corrupt design omitted removing `p-2` from `crossRack`, `pruneCrossCables` still drops it because `p-2` is absent from `placements`.
    const corruptLeaf: RackDesign = { ...leafRack, placements: leafRack.placements.filter((p) => p.id !== 'p-2') };
    expect(
      pruneCrossCables((id) => (id === 'tor-rack' ? torRack : id === 'leaf-rack' ? corruptLeaf : undefined), wiredLayout).crossCables,
    ).toEqual([]);

    // 3. `changeDesigns` in DC Layout and `update('rackDesigns', ...)` in Zustand store both prune stale `crossCables` in state.
    const changed = changeDesigns(lib, lookup, wiredLayout, ['r2'], 'empty-rack');
    expect(changed.changed).toBe(1);
    expect(changed.layout.crossCables).toEqual([]);

    const prevProject = useAppStore.getState().project;
    try {
      useAppStore.getState().setProject({
        ...emptyProjectWithTestDevices(),
        rackDesigns: [torRack, leafRack],
        layouts: [wiredLayout],
      });
      expect(useAppStore.getState().project.layouts[0].crossCables).toHaveLength(1);

      // Unmarking `qsfpdd/1` on `p-2` via `update('rackDesigns', ...)` immediately prunes `xc-1` from `project.layouts[0]`.
      useAppStore.getState().update('rackDesigns', 'leaf-rack', (d) => ({
        ...d,
        crossRack: d.crossRack?.filter((e) => !(e.placementId === 'p-2' && e.portRef === 'qsfpdd/1')),
      }));
      expect(useAppStore.getState().project.layouts[0].crossCables).toEqual([]);
    } finally {
      useAppStore.getState().setProject(prevProject);
    }
  });

  it('keeps dual-receptacle transceiver legs (2xDR4+, 2xFR4, 2xSR4, 2xLR4) distinct in TracePanel and traces all cabled links', () => {
    const spine = newDesign('spine-rack', 'Spine Rack', 'network-42ru-600');
    spine.placements.push(
      {
        ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 40, face: 'front' }),
        groupSettings: { osfp: { mode: '2x400G', reach: '2xDR4' } },
      },
      {
        ...newPlacement('sw2', 'switch-64x800g-osfp', 'SW2', { kind: 'rack', position: 38, face: 'front' }),
        groupSettings: { osfp: { mode: '2x400G', reach: '2xDR4' } },
      },
    );

    // Assign 2 in-rack MPO-8 SMF cables on SW1 1A, 1B <-> SW2 1A, 1B using the real planner.
    const inRackPlan = planCable(
      lib,
      spine,
      [
        { placementId: 'sw1', portRef: 'osfp/1', connector: 1 },
        { placementId: 'sw1', portRef: 'osfp/1', connector: 2 },
      ],
      [
        { placementId: 'sw2', portRef: 'osfp/1', connector: 1 },
        { placementId: 'sw2', portRef: 'osfp/1', connector: 2 },
      ],
      'mpo8-smf',
      'left',
    );
    expect(inRackPlan.error).toBeUndefined();
    expect(inRackPlan.runs).toHaveLength(2);
    inRackPlan.runs.forEach((r, idx) => spine.cables.push({ id: `ir-${idx + 1}`, ...r }));

    // Mark SW1 2A and 2B cross-rack.
    const crossMark = toggleCrossRack(
      spine,
      [
        { placementId: 'sw1', portRef: 'osfp/2', connector: 1 },
        { placementId: 'sw1', portRef: 'osfp/2', connector: 2 },
      ],
      lib,
    );
    expect(crossMark.error).toBeUndefined();
    spine.crossRack = crossMark.crossRack;

    const row = addRowAfter(newLayout('dc-spine', 'New DC layout'));
    const baseSpineLayout: DcLayout = {
      ...row.layout,
      assignments: [
        { id: 'r1', rowId: row.id!, startTile: 0, designId: 'spine-rack', label: 'Row1-01' },
        { id: 'r2', rowId: row.id!, startTile: 1, designId: 'spine-rack', label: 'Row1-02' },
      ],
    };
    const spineLookup = (id: string) => (id === 'spine-rack' ? spine : undefined);

    // Assign 2 cross-rack MPO-8 SMF cables on Row1-01 SW1 2A, 2B <-> Row1-02 SW1 2A, 2B.
    const xPlan = planCrossCables(
      lib,
      spineLookup,
      baseSpineLayout,
      [
        { assignmentId: 'r1', placementId: 'sw1', portRef: 'osfp/2', connector: 1 },
        { assignmentId: 'r1', placementId: 'sw1', portRef: 'osfp/2', connector: 2 },
      ],
      [
        { assignmentId: 'r2', placementId: 'sw1', portRef: 'osfp/2', connector: 1 },
        { assignmentId: 'r2', placementId: 'sw1', portRef: 'osfp/2', connector: 2 },
      ],
      'mpo8-smf',
    );
    expect(xPlan.error).toBeUndefined();
    expect(xPlan.cables).toHaveLength(2);
    const spineLayout: DcLayout = {
      ...baseSpineLayout,
      crossCables: xPlan.cables.map((c, idx) => ({ id: `xc-${idx + 1}`, ...c })),
    };

    // DC BOM has 4 in-rack MPO-8 cables + 2 cross-rack MPO-8 cables = 6 physical cables.
    const bom = buildDcBom(lib, spineLookup, spineLayout);
    const mpo8Qty = bom.filter((l) => l.itemTypeId === 'mpo8-smf').reduce((s, l) => s + l.qty, 0);
    expect(mpo8Qty).toBe(6);

    // 1. TracePanel renders distinct A/B sub-port buttons (`1A`, `1B`, `2A`, `2B`) and highlights only the picked leg (`1A`).
    const panelHtml = renderToStaticMarkup(
      <TracePanel
        lib={lib}
        designs={spineLookup}
        layout={spineLayout}
        sides={{
          a: {
            assignmentId: 'r1',
            ports: [{ placementId: 'sw1', portRef: 'osfp/1', connector: 1 }],
          },
        }}
        onSides={() => {}}
      />,
    );
    expect(panelHtml).toContain('title="SW1 OSFP 1A"');
    expect(panelHtml).toContain('title="SW1 OSFP 1B"');
    expect(panelHtml).toContain('title="SW1 OSFP 2A"');
    expect(panelHtml).toContain('title="SW1 OSFP 2B"');
    expect(panelHtml).toContain('>1A<');
    expect(panelHtml).toContain('>1B<');
    expect(panelHtml.match(/class="cross-port selected"/g)).toHaveLength(1);
    expect(panelHtml).toContain('1 picked');

    // 2. Whole-rack trace from Row1-01 walks all 6 physical cables (`4` in-rack + `2` cross-rack), matching DC BOM.
    const full = traceTopology(lib, spineLookup, spineLayout, { assignmentId: 'r1' });
    expect(full.links).toHaveLength(6);
    expect(full.links.filter((l) => l.kind === 'cable')).toHaveLength(4);
    expect(full.links.filter((l) => l.kind === 'cross')).toHaveLength(2);

    const traceObj = {
      id: 'trace-spine',
      name: 'Row1-01 → all',
      layoutId: spineLayout.id,
      a: { assignmentId: 'r1' },
      ...full,
    };
    const drawing = traceDrawing(lib, spineLookup, spineLayout, traceObj, new Set());
    expect(drawing.edges).toHaveLength(3);
    for (const e of drawing.edges) {
      expect(e).toMatchObject({ cables: 2, count: 2 });
    }
    const svg = renderToStaticMarkup(
      <TraceView lib={lib} designs={spineLookup} layout={spineLayout} trace={traceObj} initialCollapsed={new Set()} />,
    );
    expect(svg).toContain('Row1-01 → all · 4 devices · 6 cables · 6 ports');
    expect(svg).toContain('2 × MPO-8F to MPO-8F SMF patch (8F, Type B) · 2 ports · cross-rack');
    expect(svg).toContain('2 × MPO-8F to MPO-8F SMF patch (8F, Type B) · 2 ports<');

    // 3. Individual leg selection: picking only SW2 `1A` (`connector: 1`) on Row1-01 to SW2 `1B` (`connector: 2`) on Row1-02
    //    walks only the picked 1A/1B outer legs (1 + 2 + 1 = 4 links), and picking an uncabled leg (`3B`) walks 0 links.
    const singleLegAB = traceTopology(
      lib,
      spineLookup,
      spineLayout,
      { assignmentId: 'r1', ports: [{ placementId: 'sw2', portRef: 'osfp/1', connector: 1 }] },
      { assignmentId: 'r2', ports: [{ placementId: 'sw2', portRef: 'osfp/1', connector: 2 }] },
    );
    expect(singleLegAB.links).toHaveLength(4);
    expect(
      traceTopology(lib, spineLookup, spineLayout, {
        assignmentId: 'r1',
        ports: [{ placementId: 'sw1', portRef: 'osfp/3', connector: 2 }],
      }).links,
    ).toEqual([]);

    // 4. Other dual-receptacle transceiver classes (`2xFR4`, `2xSR4`, `2xLR4`) also resolve 2 independent legs per port.
    for (const reach of ['2xFR4', '2xSR4', '2xLR4'] as const) {
      const variantRack: RackDesign = {
        ...spine,
        placements: spine.placements.map((p) => ({
          ...p,
          groupSettings: { osfp: { mode: '2x400G', reach } },
        })),
      };
      expect(portConnectorCount(lib, variantRack, 'sw1', 'osfp/1')).toBe(2);
    }
  });

  it('drops deleted in-rack / cross-rack cables and cut downstream hops in traceDrawing & TraceView while updating relabeled rack titles', () => {
    const r = traceTopology(lib, designs, layout, { assignmentId: 'r1' });
    const savedTrace = { id: 't-stale', name: 'R1 → all', layoutId: 'l', a: { assignmentId: 'r1' }, ...r };

    // Remove the cross-rack trunk `xc` and relabel `r1` -> `Core-01`:
    // only the in-rack DAC (`SW1 <-> SW2`) inside `Core-01` remains reachable; `r3` and `FH1` (whose rear trunk is gone) drop out.
    const layoutWithoutTrunk = {
      ...layout,
      assignments: layout.assignments.map((a) => (a.id === 'r1' ? { ...a, label: 'Core-01' } : a)),
      crossCables: [],
    } as unknown as DcLayout;

    // Direct `traceDrawing` & `<TraceView>` on the previously saved `savedTrace` drop the deleted cross-rack cable and update the title.
    const dAfterCrossRemove = traceDrawing(lib, designs, layoutWithoutTrunk, savedTrace);
    expect(dAfterCrossRemove.nodes.some((n) => n.assignmentId === 'r3')).toBe(false);
    expect(dAfterCrossRemove.edges.some((e) => e.mediaId === 'mmc-smf')).toBe(false);
    const svgAfterRelabel = renderToStaticMarkup(
      <TraceView lib={lib} designs={designs} layout={layoutWithoutTrunk} trace={savedTrace} />,
    );
    expect(svgAfterRelabel).toContain('Core-01 → all ·');
    expect(svgAfterRelabel).not.toContain('R1 → all ·');

    // `reconcileTrace` updates `name` + `links` when links remain, preserves `customName`, and returns `undefined` when all cables are removed.
    const reconciled = reconcileTrace(lib, designs, layoutWithoutTrunk, savedTrace);
    expect(reconciled).toBeDefined();
    expect(reconciled!.name).toBe('Core-01 → all');
    expect(reconciled!.links.some((l) => l.kind === 'cross')).toBe(false);

    const customNamed = reconcileTrace(lib, designs, layoutWithoutTrunk, {
      ...savedTrace,
      name: 'Pinned Fabric View',
      customName: true,
    });
    expect(customNamed?.name).toBe('Pinned Fabric View');

    const emptyD1: RackDesign = { ...d1, cables: [] };
    const emptyDesigns = (id: string) => (id === 'd1' ? emptyD1 : designs(id));
    expect(traceDrawing(lib, emptyDesigns, layoutWithoutTrunk, savedTrace).edges).toEqual([]);
    expect(reconcileTrace(lib, emptyDesigns, layoutWithoutTrunk, savedTrace)).toBeUndefined();
  });
});
