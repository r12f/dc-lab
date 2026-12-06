import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { toggleCrossRack } from '../../domain/design/cross-rack';
import { newPlacement } from '../../domain/design/placement';
import { assignTiles } from '../../domain/layout/assign';
import { planCrossCables } from '../../domain/layout/cross-cables';
import { addDoor } from '../../domain/layout/doors';
import { newAisle, newFacility, newFloatingTray, newLayout, newRow, newTray, withColo } from '../../domain/layout/factory';
import { resizeRoom } from '../../domain/layout/geometry';
import { addAisleAfter, addRowAfter, addTrayOver } from '../../domain/layout/insert';
import type { DcLayout, ViewRotation } from '../../domain/layout/types';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { paint } from '../../theme/paint';
import { LayoutCanvas } from './layout-canvas';
import type { LayoutEditor } from './use-layout-editor';

const noopEditor = {
  addRow: () => undefined,
  addAisle: () => undefined,
  addCrossAisle: () => undefined,
  addTray: () => undefined,
  addFloating: () => undefined,
  moveFloatingTray: () => {},
  addFacility: () => undefined,
  updateElement: () => {},
  updateElements: () => {},
  duplicate: () => [],
  removeElement: () => {},
  removeElements: () => {},
  reorder: () => {},
  setSequence: () => {},
  moveTray: () => {},
  moveFacility: () => {},
  assign: () => undefined,
  assignTiles: () => ({ layout: newLayout('x', 'X'), ids: [], skipped: [] }),
  duplicateRacks: () => ({ layout: newLayout('x', 'X'), ids: [], skipped: [] }),
  unassign: () => {},
  unassignAll: () => {},
  moveRacks: () => undefined,
  changeDesign: () => ({ changed: 0, skipped: [] }),
  relabel: () => {},
  setServes: () => {},
  setRoom: () => {},
  setColoRoomById: () => {},
  setWhitespace: () => {},
  rename: () => {},
  addColo: () => undefined,
  duplicateColos: () => [],
  removeColos: () => {},
  moveColo: () => {},
  moveColos: () => {},
  renameColo: () => {},
  renameColoById: () => {},
  setColoPowerBudget: () => {},
  setColoPowerBudgetById: () => {},
  setColosPowerBudget: () => {},
  setColoPosition: () => {},
  setFacilityLinks: () => {},
  rotateView: () => {},
  addDoor: () => undefined,
  moveDoor: () => {},
  setCrossCables: () => {},
  pickBomItem: () => {},
  setSiAdjustable: () => {},
  undo: () => {},
  redo: () => {},
} satisfies LayoutEditor;

describe('LayoutCanvas rotated resize and tray cursors', () => {
  it('aligns aisle resize handles, cross-aisle resize handles, and floating trays with their on-screen drag axis across all rotations', () => {
    const lib = library();
    const row1 = { ...newRow('row-1', 'Row 1'), tileCount: 10 };
    const row2 = { ...newRow('row-2', 'Row 2'), tileCount: 10 };
    const aisle = newAisle('aisle-1');
    const crossAisle = { ...newAisle('cross-1'), cross: true };
    const aisleTray = newTray('tray-aisle', 'aisle-1');
    const floatingTray = {
      id: 'tray-float',
      kind: 'data' as const,
      widthMm: 300,
      floating: true,
      fromId: 'row-1',
      toId: 'aisle-1',
      y: 3000,
    };

    const renderAt = (viewRotation: ViewRotation) =>
      renderToStaticMarkup(
        <LayoutCanvas
          lib={lib}
          designs={() => undefined}
          layout={{
            ...withColo(newLayout('dc-rot', 'Rotation Test'), {
              rows: [row1, row2],
              aisles: [aisle, crossAisle],
              sequence: ['row-1', 'aisle-1', 'cross-1', 'row-2'],
              trays: [aisleTray, floatingTray],
            }),
            viewRotation,
          }}
          editor={noopEditor}
          onSelect={() => {}}
        />,
      );

    for (const rot of [0, 180] as const) {
      const html = renderAt(rot);
      const handleCursors = [...html.matchAll(/class="resize-handle"[^>]*style="cursor:([^";]+)"/g)].map((m) => m[1]);
      expect(handleCursors).toEqual(['ew-resize', 'ns-resize']);
      expect(html).toMatch(/style="cursor:move"[^>]*>.*?data tray \(overhead\)/);
      expect(html).toMatch(/style="cursor:ns-resize"[^>]*>.*?data tray \(floating\)/);
    }

    for (const rot of [90, 270] as const) {
      const html = renderAt(rot);
      const handleCursors = [...html.matchAll(/class="resize-handle"[^>]*style="cursor:([^";]+)"/g)].map((m) => m[1]);
      expect(handleCursors).toEqual(['ns-resize', 'ew-resize']);
      expect(html).toMatch(/style="cursor:move"[^>]*>.*?data tray \(overhead\)/);
      expect(html).toMatch(/style="cursor:ew-resize"[^>]*>.*?data tray \(floating\)/);
    }
  });

  it('highlights an out-of-room rack area border in danger paint after shrinking the room', () => {
    const lib = library();
    const withDoor = addDoor(newLayout('l1', 'Hall 1')).layout;
    const base = withColo(withDoor, {
      rows: [newRow('r1', 'Row 1'), newRow('r2', 'Row 2')],
      aisles: [newAisle('a1')],
      sequence: ['r1', 'a1', 'r2'],
      facilities: [{ ...newFacility('pdu-1', 'pdu', 9500, 400, 'PDU 1') }],
      trays: [newFloatingTray('ft-1', 'r1', 'r2', 14800)],
    });
    const shrunk = resizeRoom(base, { widthMm: 5000, depthMm: 10000 });
    const svgHtml = renderToStaticMarkup(
      <LayoutCanvas lib={lib} designs={() => undefined} layout={shrunk} editor={noopEditor} onSelect={() => {}} />,
    );
    expect(svgHtml).toContain(`stroke="${paint.danger}"`);
  });

  it('marks invalid imported racks with data-rack-problem and renders (unnamed row) for blank row names', () => {
    const sw = device({ id: 'sw-1', category: 'switch' });
    const frame = rackFrame({ id: 'net-42', units: 42 });
    const lib = library({ devices: [sw], racks: [frame] });
    const leaf = rackDesign({ id: 'leaf', name: 'Leaf Rack', templateId: frame.id, abbr: 'LF' });
    const designs = (id: string) => (id === 'leaf' ? leaf : undefined);

    const importedLayout: DcLayout = {
      ...withColo(newLayout('dc-imp', 'Imported Hall'), {
        rows: [newRow('r1', 'Row 1'), newRow('r2', 'Row 1'), newRow('r3', '')],
        sequence: ['r1', 'r2', 'r3'],
      }),
      assignments: [
        { id: 'a1', rowId: 'r1', startTile: 0, designId: 'leaf', label: '' },
        { id: 'a2', rowId: 'r1', startTile: 1, designId: 'leaf', label: 'TOR-01' },
        { id: 'a3', rowId: 'r2', startTile: 0, designId: 'leaf', label: 'TOR-01' },
      ],
    };

    const canvasHtml = renderToStaticMarkup(
      <LayoutCanvas lib={lib} designs={designs} layout={importedLayout} editor={noopEditor} onSelect={() => {}} />,
    );
    expect([...canvasHtml.matchAll(/data-rack-problem="true"/g)]).toHaveLength(3);
    expect(canvasHtml).toContain('(unnamed row)');
  });

  it('draws a 5-point cross-rack trace polyline over a wide pod aisle tray', () => {
    const sw = device({
      id: 'sw-osfp',
      category: 'switch',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const frame = rackFrame({ id: 'net-42', units: 42 });
    const lib = library({ devices: [sw], racks: [frame] });
    const design = rackDesign({
      id: 'switch-rack',
      name: 'Switch Rack',
      templateId: frame.id,
      abbr: 'SW',
      placements: [
        {
          ...newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
          groupSettings: { osfp: { reach: 'AOC' } },
        },
      ],
    });
    design.crossRack = toggleCrossRack(design, [{ placementId: 'sw1', portRef: 'osfp/1' }], lib).crossRack;
    const designs = (id: string) => (id === design.id ? design : undefined);

    let l: DcLayout = withColo(newLayout('pod-hall', 'Pod Hall'), {
      room: { widthMm: 10000, depthMm: 10000 },
      whitespace: { x: 3000, y: 2000, widthMm: 6000, depthMm: 6000 },
    });
    const r1 = addRowAfter(l);
    l = r1.layout;
    const a1 = addAisleAfter(l, r1.id, false);
    l = a1.layout;
    l = addTrayOver(l, a1.id).layout;
    const r2 = addRowAfter(l, a1.id);
    l = r2.layout;
    const x1 = addAisleAfter(l, r2.id, true);
    l = x1.layout;
    l = addTrayOver(l, x1.id).layout;
    const r3 = addRowAfter(l, x1.id);
    l = r3.layout;
    l = withColo(l, {
      rows: l.colos[0]!.rows.map((r) => ({ ...r, tileCount: 3 })),
      aisles: l.colos[0]!.aisles.map((a) => (a.id === a1.id ? { ...a, widthMm: 2400 } : a)),
    });
    l = assignTiles(
      lib,
      designs,
      l,
      [
        { rowId: r2.id, tile: 0 },
        { rowId: r3.id, tile: 0 },
      ],
      design.id,
    ).layout;
    const row2Rack = l.assignments.find((a) => a.rowId === r2.id)!;
    const row3Rack = l.assignments.find((a) => a.rowId === r3.id)!;
    const planned = planCrossCables(
      lib,
      designs,
      l,
      [{ assignmentId: row2Rack.id, placementId: 'sw1', portRef: 'osfp/1' }],
      [{ assignmentId: row3Rack.id, placementId: 'sw1', portRef: 'osfp/1' }],
      'aoc-800g',
    );
    l = { ...l, crossCables: [{ id: 'xc-1', ...planned.cables[0]! }] };

    const canvasSvg = renderToStaticMarkup(
      <LayoutCanvas lib={lib} designs={designs} layout={l} editor={noopEditor} onSelect={() => {}} />,
    );
    expect(canvasSvg).toContain('points="6600,2300 5400,2300 5400,4700 3600,4700 3600,5600"');
  });

  it('renders A/B and B-only crossSides badges without React duplicate-key warnings', () => {
    const frame = rackFrame({ id: 'net-42', units: 42 });
    const lib = library({ racks: [frame] });
    const design = rackDesign({ id: 'tor-rack', name: 'Tor Rack', templateId: frame.id });
    const lookup = (id: string) => (id === 'tor-rack' ? design : undefined);
    const baseRow = addRowAfter(newLayout('dc-1', 'DC 1'));
    const dcLayout: DcLayout = {
      ...baseRow.layout,
      assignments: [
        { id: 'r', rowId: baseRow.id!, startTile: 0, designId: 'tor-rack', label: 'Row1-01' },
        { id: 'r2', rowId: baseRow.id!, startTile: 1, designId: 'tor-rack', label: 'Row1-02' },
      ],
    };

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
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
  });

  it('keeps aisle, overhead tray, floating tray, rack, and rack-area labels from overlapping on short aisles', () => {
    interface TextBox {
      text: string;
      x0: number;
      y0: number;
      x1: number;
      y1: number;
      fontSize: number;
    }
    const parseTextBoxes = (svg: string): TextBox[] => {
      const out: TextBox[] = [];
      for (const m of svg.matchAll(/<text\b([^>]*)>([^<]*)<\/text>/g)) {
        const attrs = m[1]!;
        const text = m[2]!.trim();
        if (!text) continue;
        const num = (name: string) => {
          const hit = attrs.match(new RegExp(`\\b${name}="([^"]+)"`));
          return hit ? Number(hit[1]) : NaN;
        };
        const x = num('x');
        const y = num('y');
        const fontSize = num('font-size');
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(fontSize)) continue;
        const rotated = /transform="rotate\(-?90\b/.test(attrs) || /transform="rotate\(-?270\b/.test(attrs);
        const anchoredStart = !/text-anchor="middle"/.test(attrs);
        const textLen = text.length * fontSize * 0.52;
        const lineH = fontSize * 1.3;
        if (rotated) {
          out.push({ text, x0: x - lineH / 2, y0: y - textLen / 2, x1: x + lineH / 2, y1: y + textLen / 2, fontSize });
        } else if (anchoredStart) {
          out.push({ text, x0: x, y0: y - lineH * 0.85, x1: x + textLen, y1: y + lineH * 0.25, fontSize });
        } else {
          out.push({ text, x0: x - textLen / 2, y0: y - lineH / 2, x1: x + textLen / 2, y1: y + lineH / 2, fontSize });
        }
      }
      return out;
    };
    const boxesOverlap = (a: TextBox, b: TextBox) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;

    const lib = library();
    for (const tiles of [5, 8, 10]) {
      const depthMm = tiles * 600;
      const layout = withColo(newLayout(`short-${tiles}`, 'Short Hall'), {
        whitespace: { x: 3000, y: 2000, widthMm: 14000, depthMm },
        rows: [
          { ...newRow('r1', 'Row 1'), tileCount: tiles },
          { ...newRow('r2', 'Row 2'), tileCount: tiles },
        ],
        aisles: [newAisle('a1')],
        sequence: ['r1', 'a1', 'r2'],
        trays: [newTray('t1', 'a1')],
      });
      for (const forExport of [false, true]) {
        const html = renderToStaticMarkup(
          <LayoutCanvas lib={lib} designs={() => undefined} layout={layout} forExport={forExport} editor={noopEditor} onSelect={() => {}} />,
        );
        const boxes = parseTextBoxes(html);
        const aisleBox = boxes.find((b) => b.text === 'cold aisle 1200 mm')!;
        const trayBox = boxes.find((b) => b.text === 'data tray (overhead)')!;
        const captionBox = boxes.find((b) => b.text.startsWith('Rack area '))!;
        expect(aisleBox).toBeDefined();
        expect(trayBox).toBeDefined();
        expect(captionBox).toBeDefined();
        expect(boxesOverlap(aisleBox, trayBox)).toBe(false);
        expect(boxesOverlap(trayBox, captionBox)).toBe(false);
        expect(aisleBox.y0).toBeGreaterThanOrEqual(2000);
        expect(aisleBox.y1).toBeLessThanOrEqual(2000 + depthMm);
        expect(trayBox.y0).toBeGreaterThanOrEqual(2000);
        expect(trayBox.y1).toBeLessThanOrEqual(2000 + depthMm);
      }
    }

    const frame = rackFrame({ id: 'it-42', units: 42 });
    const rackLib = library({ racks: [frame] });
    const design = rackDesign({ id: 'srv-rack', name: 'Server Rack', templateId: frame.id, abbr: 'SRV' });
    const lookup = (id: string) => (id === design.id ? design : undefined);
    const smallGenerated: DcLayout = {
      ...withColo(newLayout('small-topo', 'Small Topo'), {
        room: { widthMm: 12000, depthMm: 7000 },
        whitespace: { x: 3000, y: 2000, widthMm: 6000, depthMm: 3000 },
        rows: [
          { ...newRow('r1', 'R01'), tileCount: 5 },
          { ...newRow('r2', 'R02'), tileCount: 5 },
        ],
        aisles: [newAisle('a1'), { ...newAisle('a2'), kind: 'hot' }, newAisle('a3')],
        sequence: ['a1', 'r1', 'a2', 'r2', 'a3'],
        trays: [
          newTray('t1', 'a1'),
          newTray('t2', 'a2'),
          newTray('t3', 'a3'),
          { id: 'tf1', kind: 'data', widthMm: 300, floating: true, fromId: 'a1', toId: 'a3', y: 3350 },
        ],
      }),
      assignments: [
        { id: 'as-1', rowId: 'r1', startTile: 1, designId: design.id, label: 'R01-02' },
        { id: 'as-2', rowId: 'r1', startTile: 2, designId: design.id, label: 'R01-03' },
        { id: 'as-3', rowId: 'r2', startTile: 1, designId: design.id, label: 'R02-02' },
        { id: 'as-4', rowId: 'r2', startTile: 2, designId: design.id, label: 'R02-03' },
      ],
    };
    const smallHtml = renderToStaticMarkup(
      <LayoutCanvas lib={rackLib} designs={lookup} layout={smallGenerated} editor={noopEditor} onSelect={() => {}} />,
    );
    const smallBoxes = parseTextBoxes(smallHtml);
    const floatBox = smallBoxes.find((b) => b.text === 'data tray (floating)')!;
    expect(floatBox).toBeDefined();
    const rackTextBoxes = smallBoxes.filter((b) => b.text === 'R01-03' || b.text === 'R02-03' || b.text === 'SRV');
    expect(rackTextBoxes.length).toBeGreaterThan(0);
    for (const rb of rackTextBoxes) {
      expect(boxesOverlap(floatBox, rb)).toBe(false);
    }
    const aisleAndOverhead = smallBoxes.filter((b) => b.text.includes('aisle') || b.text === 'data tray (overhead)');
    for (let i = 0; i < aisleAndOverhead.length; i++) {
      expect(boxesOverlap(floatBox, aisleAndOverhead[i]!)).toBe(false);
      for (let j = i + 1; j < aisleAndOverhead.length; j++) {
        expect(boxesOverlap(aisleAndOverhead[i]!, aisleAndOverhead[j]!)).toBe(false);
      }
    }

    const multiTrayLayout = withColo(newLayout('multi-tray', 'Multi Tray'), {
      whitespace: { x: 3000, y: 2000, widthMm: 6000, depthMm: 3000 },
      rows: [
        { ...newRow('r1', 'Row 1'), tileCount: 5 },
        { ...newRow('r2', 'Row 2'), tileCount: 5 },
      ],
      aisles: [newAisle('a1')],
      sequence: ['r1', 'a1', 'r2'],
      trays: [newTray('t1', 'a1'), { ...newTray('t2', 'a1'), kind: 'power' }],
    });
    const multiBoxes = parseTextBoxes(
      renderToStaticMarkup(
        <LayoutCanvas lib={lib} designs={() => undefined} layout={multiTrayLayout} editor={noopEditor} onSelect={() => {}} />,
      ),
    );
    const multiLabels = multiBoxes.filter((b) => b.text === 'cold aisle 1200 mm' || b.text.endsWith('(overhead)'));
    expect(multiLabels).toHaveLength(3);
    for (let i = 0; i < multiLabels.length; i++) {
      for (let j = i + 1; j < multiLabels.length; j++) {
        expect(boxesOverlap(multiLabels[i]!, multiLabels[j]!)).toBe(false);
      }
    }
  });
});
