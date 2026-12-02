import { describe, expect, it } from 'vitest';
import { computeFloorPlan } from '../layout/floor-plan';
import { cableFibers, clipStart, crossPairLengths, crossRackLayout, crossRoute, traceBundles } from '../layout/cross-cables';
import { buildDcBom, buildDcBomGroups } from '../layout/metrics';
import { Library } from '../library/library';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import type { RackDesign } from '../design/types';
import { emptyProject } from '../project/types';
import { withColo } from '../layout/factory';
import type { DcLayout } from '../layout/types';

// Two rows with a hot aisle between them, an aisle tray over it and a floating tray across both rows.
const layout: DcLayout = {
  id: 'l', name: 'L', assignments: [],
  colos: [{
    id: 'colo-1', name: 'C01', x: 0, y: 0,
    room: { widthMm: 20000, depthMm: 20000 }, whitespace: { x: 1000, y: 1000, widthMm: 18000, depthMm: 18000 },
    facilities: [], doors: [],
    rows: [
      { id: 'r1', name: 'R1', tileCount: 10, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 0, frontFacing: 'west' },
      { id: 'r2', name: 'R2', tileCount: 10, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 0, frontFacing: 'east' },
    ],
    aisles: [{ id: 'h', kind: 'hot', widthMm: 1200 }],
    sequence: ['r1', 'h', 'r2'],
    trays: [
      { id: 't1', kind: 'data', widthMm: 300, overId: 'h' },
      { id: 't2', kind: 'data', widthMm: 300, floating: true, fromId: 'r1', toId: 'r2', y: 4000 },
      { id: 'p', kind: 'power', widthMm: 300, overId: 'h', offsetMm: 400 },
    ],
  }],
};

describe('cross-rack routing', () => {
  const plan = computeFloorPlan(layout);
  it('enters the nearest tray, follows it and leaves at the point nearest the far rack', () => {
    const a = { x: 1600, y: 1300 };
    const b = { x: 4000, y: 6700 };
    const pts = crossRoute(layout, plan, a, b);
    expect(pts[0]).toEqual(a);
    expect(pts[pts.length - 1]).toEqual(b);
    // every segment is horizontal or vertical
    for (let i = 1; i < pts.length; i++) expect(pts[i].x === pts[i - 1].x || pts[i].y === pts[i - 1].y).toBe(true);
    // runs along the aisle tray centre (x = 2800)
    expect(pts.some((p) => p.x === 2800)).toBe(true);
  });
  it('enters the aisle tray beside the row, even when a floating tray runs over the rack', () => {
    // Rack in row 1 right under the floating tray (y 4150): still enters the aisle tray (x 2800) at its own height.
    const pts = crossRoute(layout, plan, { x: 1600, y: 4150 }, { x: 4000, y: 9700 });
    expect(pts[1]).toEqual({ x: 2800, y: 4150 });
    expect(pts.every((p) => p.y === 4150 || p.x === 2800 || p.y === 9700)).toBe(true);
  });
  it('an aisle tray meets a tray along the cross aisle it ends at', () => {
    // Cross aisle north of both rows with a tray along it; aisle trays over two aisles end at its south edge.
    const l: DcLayout = withColo(layout, {
      rows: [...layout.colos[0]!.rows, { id: 'r3', name: 'R3', tileCount: 10, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 0, frontFacing: 'west' }],
      aisles: [{ id: 'h', kind: 'hot', widthMm: 1200 }, { id: 'c', kind: 'cold', widthMm: 1200 }, { id: 'x', kind: 'cold', widthMm: 1800, cross: true }],
      sequence: ['x', 'r1', 'h', 'r2', 'c', 'r3'],
      trays: [
        { id: 't1', kind: 'data', widthMm: 300, overId: 'h' },
        { id: 't3', kind: 'data', widthMm: 300, overId: 'c' },
        { id: 'tx', kind: 'data', widthMm: 300, overId: 'x' },
      ],
    });
    const p = computeFloorPlan(l);
    const xMid = 1000 + 1800 / 2;
    const pts = crossRoute(l, p, { x: 1600, y: 5000 }, { x: 6400, y: 5000 });
    // up aisle tray h, across along the cross aisle centre, down aisle tray c
    expect(pts.some((q) => q.y === xMid && q.x === 2800)).toBe(true);
    expect(pts.some((q) => q.y === xMid && q.x === 5200)).toBe(true);
  });
  it('switches trays at their crossing', () => {
    // Only the floating tray at one end: floating tray -> crossing -> aisle tray.
    const only = withColo(layout, { trays: layout.colos[0]!.trays.filter((t) => t.id !== 't1') });
    const pts = crossRoute(withColo(only, { trays: [...only.colos[0]!.trays, { id: 'tb', kind: 'data' as const, widthMm: 300, overId: 'h' }] }), plan, { x: 1600, y: 4150 }, { x: 4000, y: 9700 });
    expect(pts).toContainEqual({ x: 2800, y: 4150 });
  });
  it('falls back to a straight line without trays', () => {
    const pts = crossRoute(withColo(layout, { trays: [] }), plan, { x: 0, y: 0 }, { x: 10, y: 10 });
    expect(pts).toEqual([{ x: 0, y: 0 }, { x: 10, y: 10 }]);
  });
  it('counts fibers from the cable', () => {
    expect(cableFibers({ fiberCount: 160 } as never)).toBe(160);
    expect(cableFibers({ ends: { a: { count: 2, connector: 'MPO-8', fibers: 8 } } } as never)).toBe(16);
  });
  it('lays out a housing rear like its faceplate: all modules, right to left', () => {
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());
    const design: RackDesign = {
      id: 'd', name: 'D', abbr: 'D', templateId: lib.racks.items()[0].id, cables: [],
      placements: [{ id: 'fh', deviceId: 'fiber-housing-80xmmc16', label: 'FH1', mount: { kind: 'rack', position: 1, face: 'front' }, portSettings: {}, groupSettings: {} }],
      crossRack: [{ placementId: 'fh', portRef: 'rm2/1', connector: 1 }],
    };
    const [dev] = crossRackLayout(lib, design);
    expect(dev.faces.map((f) => f.face)).toEqual(['rear']);
    expect(dev.faces[0].groups.map((g) => [g.group.id, g.ports.size])).toEqual([['rm4', 0], ['rm3', 0], ['rm2', 1], ['rm1', 0]]);
  });
  it('starts a trace at the rack edge, not its centre', () => {
    const box = { x: 0, y: 0, widthMm: 1200, depthMm: 600 };
    expect(clipStart([{ x: 600, y: 300 }, { x: 2000, y: 300 }, { x: 2000, y: 5000 }], box))
      .toEqual([{ x: 1200, y: 300 }, { x: 2000, y: 300 }, { x: 2000, y: 5000 }]);
  });
  it('counts traces on shared runs', () => {
    const b = traceBundles([
      { key: 'p', points: [{ x: 0, y: 0 }, { x: 0, y: 1000 }, { x: 500, y: 1000 }] },
      { key: 'q', points: [{ x: 0, y: 400 }, { x: 0, y: 1000 }] },
      { key: 'r', points: [{ x: 0, y: 600 }, { x: 0, y: 2000 }] },
    ]);
    expect(b.map((x) => [x.a.y, x.b.y, x.keys.join('')])).toEqual([[400, 600, 'pq'], [600, 1000, 'pqr']]);
  });
  it('a trace from a rack in a row starts at the midpoint of the rack edge facing the tray', () => {
    const box = { x: 7800, y: 3600, widthMm: 1200, depthMm: 600 };
    const pts = clipStart([{ x: 8400, y: 3900 }, { x: 9600, y: 3900 }, { x: 9600, y: 9000 }], box);
    expect(pts[0]).toEqual({ x: 9000, y: 3900 });
  });
  it('puts cross-rack cables in the DC BOM, one line per cable type and estimated length', () => {
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());
    const rack = lib.racks.items()[0];
    const mmc = lib.cableMedia.items().find((m) => m.ends.a.connector === 'MMC-16' && m.ends.b.connector === 'MMC-16')!;
    const design: RackDesign = {
      id: 'd', name: 'D', abbr: 'D', templateId: rack.id, cables: [],
      placements: [{ id: 'fh', deviceId: 'fiber-housing-80xmmc16', label: 'FH1', mount: { kind: 'rack', position: 1, face: 'front' }, portSettings: {}, groupSettings: {} }],
      crossRack: [1, 2].map((c) => ({ placementId: 'fh', portRef: 'rm1/1', connector: c })),
    };
    const designs = (id: string) => (id === 'd' ? design : undefined);
    const l: DcLayout = {
      ...layout,
      assignments: [{ id: 'a', rowId: 'r1', startTile: 0, designId: 'd', label: 'A' }, { id: 'b', rowId: 'r2', startTile: 5, designId: 'd', label: 'B' }],
      crossCables: [1, 2].map((c) => ({ id: `x${c}`, mediaId: mmc.id,
        from: [{ assignmentId: 'a', placementId: 'fh', portRef: 'rm1/1', connector: c }],
        to: [{ assignmentId: 'b', placementId: 'fh', portRef: 'rm1/1', connector: c }] })),
    };
    const len = crossPairLengths(lib, designs, l).get('a|b')!;
    expect(len).toBeGreaterThan(2 * rack.heightMm / 1000);
    const lines = buildDcBom(lib, designs, l).filter((x) => x.notes.includes('cross-rack'));
    expect(lines.map((x) => [x.item, x.qty])).toEqual([[`${mmc.name} ${len} m`, 2]]);
    // An item picked in the DC BOM for that cable type and length is used on the line.
    const pick = lib.variants.of(mmc.id).find((v) => !v.id.endsWith('--generic'));
    if (pick) {
      const picked = buildDcBom(lib, designs, { ...l, bomItems: { [`${mmc.id}@${len}`]: pick.id } }).find((x) => x.notes.includes('cross-rack'))!;
      expect(picked.itemId).toBe(pick.id);
    }
    expect(lines[0].pickKey).toBe(`${mmc.id}@${len}`);
    const g = buildDcBomGroups(lib, designs, l);
    expect(g.dc.crossRack.map((x) => x.key)).toEqual(lines.map((x) => x.key));
    expect(g.inRack.some((x) => x.notes.includes('cross-rack'))).toBe(false);
  });
  it('lists floor equipment (facilities with an item) as pickable DC items', () => {
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());
    const pdu = lib.devices.items().find((d) => d.category === 'dc-pdu')!;
    const l: DcLayout = withColo(layout, { facilities: [
      { id: 'f1', kind: 'pdu', name: 'PDU-A', deviceId: pdu.id, x: 0, y: 0, widthMm: 600, depthMm: 600 },
      { id: 'f2', kind: 'pdu', name: 'PDU-B', deviceId: pdu.id, x: 0, y: 0, widthMm: 600, depthMm: 600 },
      { id: 'f3', kind: 'other', name: 'Desk', x: 0, y: 0, widthMm: 600, depthMm: 600 },
    ] });
    const g = buildDcBomGroups(lib, () => undefined, l);
    expect(g.dc.facilities.map((x) => [x.itemTypeId, x.qty, x.pickKey])).toEqual([[pdu.id, 2, pdu.id]]);
    expect(g.inRack).toEqual([]);
  });
});
