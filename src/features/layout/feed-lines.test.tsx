import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { newPlacement } from '../../domain/design/placement';
import { newFacility, newLayout, newRow, withColo } from '../../domain/layout/factory';
import type { DcLayout, ViewRotation } from '../../domain/layout/types';
import { device, library, rackDesign, rackFrame } from '../../test/builders';
import { LayoutCanvas } from './layout-canvas';
import type { LayoutViewItem } from './layout-view';
import type { LayoutEditor } from './use-layout-editor';

const noopEditor = {} as unknown as LayoutEditor;

interface ParsedFeedLink {
  title: string;
  d: string;
  sx: number;
  sy: number;
  cx: number;
  cy: number;
  tx: number;
  ly: number;
  rotDeg: number;
  rectX: number;
  rectY: number;
  rectW: number;
  rectH: number;
  label: string;
}

interface ScreenBox {
  title: string;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

function parseFeedLinks(svgMarkup: string): ParsedFeedLink[] {
  const out: ParsedFeedLink[] = [];
  const groupRe =
    /<g><path d="([^"]+)"[^>]*?(?:\/>|><\/path>)<circle cx="([^"]+)" cy="([^"]+)"[^>]*?(?:\/>|><\/circle>)<g transform="translate\(([^ )]+) ([^ )]+)\)(?: rotate\(([^)]+)\))?"><rect x="([^"]+)" y="([^"]+)" width="([^"]+)" height="([^"]+)"[^>]*?(?:\/>|><\/rect>)<text[^>]*>([^<]+)<\/text><\/g><title>([^<]+)<\/title><\/g>/g;
  let m: RegExpExecArray | null;
  while ((m = groupRe.exec(svgMarkup)) !== null) {
    const d = m[1]!;
    const startMatch = d.match(/^M([^,]+),([^\s]+)/);
    expect(startMatch).not.toBeNull();
    out.push({
      d,
      sx: Number(startMatch![1]),
      sy: Number(startMatch![2]),
      cx: Number(m[2]),
      cy: Number(m[3]),
      tx: Number(m[4]),
      ly: Number(m[5]),
      rotDeg: m[6] ? Number(m[6]) : 0,
      rectX: Number(m[7]),
      rectY: Number(m[8]),
      rectW: Number(m[9]),
      rectH: Number(m[10]),
      label: m[11]!,
      title: m[12]!,
    });
  }
  return out;
}

function planToScreen(px: number, py: number, rotation: ViewRotation, roomW: number, roomD: number): { x: number; y: number } {
  switch (rotation) {
    case 90:
      return { x: roomD - py, y: px };
    case 180:
      return { x: roomW - px, y: roomD - py };
    case 270:
      return { x: py, y: roomW - px };
    default:
      return { x: px, y: py };
  }
}

function pillScreenBox(link: ParsedFeedLink, rotation: ViewRotation, roomW: number, roomD: number): ScreenBox {
  const rad = (link.rotDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const corners = [
    [link.rectX, link.rectY],
    [link.rectX + link.rectW, link.rectY],
    [link.rectX + link.rectW, link.rectY + link.rectH],
    [link.rectX, link.rectY + link.rectH],
  ].map(([u, v]) => {
    const px = link.tx + u! * cos - v! * sin;
    const py = link.ly + u! * sin + v! * cos;
    return planToScreen(px, py, rotation, roomW, roomD);
  });
  return {
    title: link.title,
    minX: Math.min(...corners.map((c) => c.x)),
    maxX: Math.max(...corners.map((c) => c.x)),
    minY: Math.min(...corners.map((c) => c.y)),
    maxY: Math.max(...corners.map((c) => c.y)),
  };
}

function expectBoxesDisjointAndInViewBox(boxes: readonly ScreenBox[], svgMarkup: string): void {
  const vbMatch = svgMarkup.match(/viewBox="([^"]+)"/);
  expect(vbMatch).not.toBeNull();
  const [vbX, vbY, vbW, vbH] = vbMatch![1]!.split(/\s+/).map(Number);
  for (let i = 0; i < boxes.length; i++) {
    const a = boxes[i]!;
    expect(a.minX, `${a.title} minX inside viewBox`).toBeGreaterThanOrEqual(vbX!);
    expect(a.maxX, `${a.title} maxX inside viewBox`).toBeLessThanOrEqual(vbX! + vbW!);
    expect(a.minY, `${a.title} minY inside viewBox`).toBeGreaterThanOrEqual(vbY!);
    expect(a.maxY, `${a.title} maxY inside viewBox`).toBeLessThanOrEqual(vbY! + vbH!);
    for (let j = i + 1; j < boxes.length; j++) {
      const b = boxes[j]!;
      const overlapX = Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX);
      const overlapY = Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY);
      expect(
        overlapX <= 0 || overlapY <= 0,
        `Expected disjoint pills for "${a.title}" and "${b.title}", got overlap (${overlapX.toFixed(1)}, ${overlapY.toFixed(1)})`,
      ).toBe(true);
    }
  }
}

function makeFeedFixture() {
  const server = device({
    id: 'srv-8u',
    category: 'server',
    height: { units: 8 },
    power: { typicalW: 8_500, maxW: 10_200 },
  });
  const frame = rackFrame({ id: 'rack-48', units: 48, maxPowerW: 140_000 });
  const lib = library({ devices: [server], racks: [frame] });
  const gpuRack = rackDesign({
    id: 'gpu-rack',
    name: 'GPU Rack',
    templateId: frame.id,
    abbr: 'R',
    placements: [
      newPlacement('srv-1', server.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
      newPlacement('srv-2', server.id, 'SRV2', { kind: 'rack', position: 9, face: 'front' }),
    ],
  });
  const designs = (id: string) => (id === gpuRack.id ? gpuRack : undefined);

  const row1 = { ...newRow('row-1', 'Row 1'), frontFacing: 'west' as const };
  const row2 = { ...newRow('row-2', 'Row 2'), frontFacing: 'east' as const };
  const baseLayout: DcLayout = {
    ...withColo(newLayout('dc-1', 'New DC layout'), {
      whitespace: { x: 1600, y: 2000, widthMm: 16800, depthMm: 12000 },
      rows: [row1, row2],
      aisles: [
        { id: 'cold-1', kind: 'cold', widthMm: 1200 },
        { id: 'hot-1', kind: 'hot', widthMm: 1600 },
      ],
      sequence: ['cold-1', 'row-1', 'hot-1', 'row-2'],
      facilities: [
        {
          ...newFacility('pdu-1', 'pdu', 2000, 200, 'PDU 1'),
          widthMm: 2200,
          depthMm: 1000,
          rowIds: ['row-1'],
        },
        {
          ...newFacility('pdu-2', 'pdu', 2000, 15200, 'PDU 2'),
          widthMm: 2200,
          depthMm: 1000,
          rowIds: ['row-1'],
        },
        {
          ...newFacility('crah-1', 'cooling', 4000, 15100, 'CRAH 1'),
          widthMm: 1600,
          depthMm: 1000,
          aisleIds: ['hot-1'],
        },
      ],
    }),
    assignments: [
      { id: 'a-1', rowId: 'row-1', startTile: 0, designId: gpuRack.id, label: 'C01-Row1-01' },
      { id: 'a-2', rowId: 'row-1', startTile: 1, designId: gpuRack.id, label: 'C01-Row1-02' },
    ],
  };
  return { lib, designs, baseLayout, server, frame };
}

describe('FeedLines floor-plan facility feeds', () => {
  it('anchors south PDUs and cooling units to the south end of rows and hot aisles without crossing tiles or aisles', () => {
    const { lib, designs, baseLayout } = makeFeedFixture();
    const svg = renderToStaticMarkup(
      <LayoutCanvas lib={lib} designs={designs} layout={baseLayout} editor={noopEditor} onSelect={() => {}} />,
    );
    const links = parseFeedLinks(svg);
    expect(links).toHaveLength(3);

    const pdu1 = links.find((l) => l.title.startsWith('PDU 1 → Row 1:'))!;
    const pdu2 = links.find((l) => l.title.startsWith('PDU 2 → Row 1:'))!;
    const crah1 = links.find((l) => l.title.startsWith('CRAH 1 → hot aisle:'))!;

    expect(pdu1.label).toBe('20.4 kW');
    expect(pdu2.label).toBe('20.4 kW');
    expect(crah1.label).toBe('40.8 kW');

    expect(pdu1.cy).toBe(960);
    expect(pdu1.sy).toBeLessThanOrEqual(960);
    expect(pdu1.ly).toBeLessThan(960);

    expect(pdu2.cy).toBe(14000);
    expect(pdu2.sy).toBe(15200);
    expect(pdu2.ly).toBeGreaterThan(14000);
    expect(pdu2.ly).toBeLessThan(15200);

    expect(crah1.cy).toBe(14000);
    expect(crah1.sy).toBe(15100);
    expect(crah1.ly).toBeGreaterThan(14000);
    expect(crah1.ly).toBeLessThan(15100);

    const colo = baseLayout.colos[0]!;
    const boxes = links.map((l) => pillScreenBox(l, 0, colo.room.widthMm, colo.room.depthMm));
    expectBoxesDisjointAndInViewBox(boxes, svg);
  });

  it('lands north PDU feed lines on the visible row boundary when Row labels are hidden, including SVG export', () => {
    const { lib, designs, baseLayout } = makeFeedFixture();
    const hidden: ReadonlySet<LayoutViewItem> = new Set(['row-labels']);

    for (const forExport of [false, true]) {
      const svg = renderToStaticMarkup(
        <LayoutCanvas
          lib={lib}
          designs={designs}
          layout={baseLayout}
          forExport={forExport}
          hidden={hidden}
          editor={noopEditor}
          onSelect={() => {}}
        />,
      );
      expect(svg).not.toContain('2/20 tiles');

      const links = parseFeedLinks(svg);
      const pdu1 = links.find((l) => l.title.startsWith('PDU 1 → Row 1:'))!;
      const pdu2 = links.find((l) => l.title.startsWith('PDU 2 → Row 1:'))!;
      const crah1 = links.find((l) => l.title.startsWith('CRAH 1 → hot aisle:'))!;

      expect(pdu1.sy).toBe(1200);
      expect(pdu1.cy).toBe(2000);
      expect(pdu1.ly).toBeGreaterThan(1200);
      expect(pdu1.ly).toBeLessThan(2000);

      expect(pdu2.cy).toBe(14000);
      expect(crah1.cy).toBe(14000);
    }
  });

  it('keeps upright kW pills disjoint and inside viewBox across 0°, 90°, 180°, and 270° rotations for multi-facility rows and narrow aisles', () => {
    const { lib, designs, baseLayout } = makeFeedFixture();
    const colo0 = baseLayout.colos[0]!;

    const crowdedBase: DcLayout = withColo(baseLayout, {
      aisles: [
        { id: 'cold-1', kind: 'cold', widthMm: 1200 },
        { id: 'hot-1', kind: 'hot', widthMm: 600 },
      ],
      facilities: [
        { ...newFacility('p-n1', 'pdu', 1200, 200, 'PDU N1'), capacityKw: 500, rowIds: ['row-1'] },
        { ...newFacility('p-n2', 'pdu', 2600, 200, 'PDU N2'), capacityKw: 500, rowIds: ['row-1'] },
        { ...newFacility('p-n3', 'pdu', 4000, 200, 'PDU N3'), capacityKw: 500, rowIds: ['row-1'] },
        { ...newFacility('p-n4', 'pdu', 5400, 200, 'PDU N4'), capacityKw: 500, rowIds: ['row-1'] },
        { ...newFacility('p-s1', 'pdu', 1600, 15000, 'PDU S1'), capacityKw: 500, rowIds: ['row-1'] },
        { ...newFacility('p-s2', 'pdu', 3200, 15000, 'PDU S2'), capacityKw: 500, rowIds: ['row-1'] },
        { ...newFacility('k-s1', 'cooling', 4800, 15000, 'CRAH S1'), widthMm: 1400, depthMm: 800, aisleIds: ['hot-1'] },
        { ...newFacility('k-s2', 'cooling', 6400, 15000, 'CRAH S2'), widthMm: 1400, depthMm: 800, aisleIds: ['hot-1'] },
        { ...newFacility('k-s3', 'cooling', 8000, 15000, 'CRAH S3'), widthMm: 1400, depthMm: 800, aisleIds: ['hot-1'] },
      ],
    });

    for (const viewRotation of [0, 90, 180, 270] as const) {
      for (const hideLabels of [false, true]) {
        const svg = renderToStaticMarkup(
          <LayoutCanvas
            lib={lib}
            designs={designs}
            layout={{ ...crowdedBase, viewRotation }}
            hidden={hideLabels ? new Set<LayoutViewItem>(['row-labels']) : undefined}
            editor={noopEditor}
            onSelect={() => {}}
          />,
        );
        const links = parseFeedLinks(svg);
        expect(links).toHaveLength(9);
        for (const link of links) {
          expect(link.rotDeg).toBe(viewRotation ? -viewRotation : 0);
        }
        const boxes = links.map((l) => pillScreenBox(l, viewRotation, colo0.room.widthMm, colo0.room.depthMm));
        expectBoxesDisjointAndInViewBox(boxes, svg);
      }
    }
  });

  it('connects a mid-hall facility between two row blocks to the facing ends of each block', () => {
    const { lib, designs } = makeFeedFixture();
    const rowNorth = { ...newRow('r-north', 'Row N'), tileCount: 8, frontFacing: 'west' as const };
    const rowSouth = { ...newRow('r-south', 'Row S'), tileCount: 8, frontFacing: 'west' as const };
    const layout: DcLayout = withColo(newLayout('dc-blocks', 'Two-block DC'), {
      whitespace: { x: 3000, y: 2000, widthMm: 14000, depthMm: 12000 },
      rows: [rowNorth, rowSouth],
      aisles: [{ id: 'x-aisle', kind: 'cold', widthMm: 2400, cross: true }],
      sequence: ['r-north', 'x-aisle', 'r-south'],
      facilities: [
        {
          ...newFacility('pdu-mid', 'pdu', 400, 7400, 'PDU Mid'),
          rowIds: ['r-north', 'r-south'],
        },
      ],
    });

    const svg = renderToStaticMarkup(
      <LayoutCanvas lib={lib} designs={designs} layout={layout} editor={noopEditor} onSelect={() => {}} />,
    );
    const links = parseFeedLinks(svg);
    expect(links).toHaveLength(2);
    const toNorth = links.find((l) => l.title.startsWith('PDU Mid → Row N:'))!;
    const toSouth = links.find((l) => l.title.startsWith('PDU Mid → Row S:'))!;

    expect(toNorth.cy).toBe(6800);
    expect(toSouth.cy).toBe(9200 - 1040);
  });

  it('widens kW pills for 4-digit kW loads and keeps them disjoint across all rotations', () => {
    const { lib, server, frame } = makeFeedFixture();
    const denseRack = rackDesign({
      id: 'dense-rack',
      name: 'Dense GPU Rack',
      templateId: frame.id,
      abbr: 'DG',
      placements: Array.from({ length: 6 }, (_, i) =>
        newPlacement(`s-${i}`, server.id, `S${i + 1}`, { kind: 'rack', position: 1 + i * 8, face: 'front' }),
      ),
    });
    const designs = (id: string) => (id === denseRack.id ? denseRack : undefined);
    const row1 = { ...newRow('row-1', 'Row 1'), tileCount: 20, frontFacing: 'west' as const };
    const assignments = Array.from({ length: 20 }, (_, i) => ({
      id: `a-${i}`,
      rowId: 'row-1',
      startTile: i,
      designId: denseRack.id,
      label: `C01-Row1-${String(i + 1).padStart(2, '0')}`,
    }));
    const layoutBase: DcLayout = {
      ...withColo(newLayout('dc-dense', 'Dense DC'), {
        rows: [row1],
        aisles: [{ id: 'hot-1', kind: 'hot', widthMm: 600 }],
        sequence: ['row-1', 'hot-1'],
        facilities: [
          { ...newFacility('p-1', 'pdu', 2000, 15000, 'PDU 1'), rowIds: ['row-1'] },
          { ...newFacility('k-1', 'cooling', 3600, 15000, 'CRAH 1'), widthMm: 1200, depthMm: 800, aisleIds: ['hot-1'] },
          { ...newFacility('k-2', 'cooling', 5000, 15000, 'CRAH 2'), widthMm: 1200, depthMm: 800, aisleIds: ['hot-1'] },
        ],
      }),
      assignments,
    };
    const colo = layoutBase.colos[0]!;

    for (const viewRotation of [0, 90, 180, 270] as const) {
      const svg = renderToStaticMarkup(
        <LayoutCanvas
          lib={lib}
          designs={designs}
          layout={{ ...layoutBase, viewRotation }}
          editor={noopEditor}
          onSelect={() => {}}
        />,
      );
      const links = parseFeedLinks(svg);
      const pduLink = links.find((l) => l.title.startsWith('PDU 1 → Row 1:'))!;
      expect(pduLink.label).toBe('1224.0 kW');
      expect(pduLink.rectW).toBeGreaterThan(720);
      const boxes = links.map((l) => pillScreenBox(l, viewRotation, colo.room.widthMm, colo.room.depthMm));
      expectBoxesDisjointAndInViewBox(boxes, svg);
    }
  });
});
