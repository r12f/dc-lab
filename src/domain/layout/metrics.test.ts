import { describe, expect, it } from 'vitest';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { crossPairLengths } from './cross-cables';
import { newLayout, newRow, withColo } from './factory';
import { buildDcBom, buildDcBomGroups, computeDcMetrics } from './metrics';
import type { DcLayout } from './types';

const baseLayout: DcLayout = {
  id: 'l',
  name: 'L',
  assignments: [],
  colos: [
    {
      id: 'colo-1',
      name: 'C01',
      x: 0,
      y: 0,
      room: { widthMm: 20000, depthMm: 20000 },
      whitespace: { x: 1000, y: 1000, widthMm: 18000, depthMm: 18000 },
      facilities: [],
      doors: [],
      rows: [
        { id: 'r1', name: 'R1', tileCount: 10, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 0, frontFacing: 'west' },
        { id: 'r2', name: 'R2', tileCount: 10, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 0, frontFacing: 'east' },
      ],
      aisles: [{ id: 'h', kind: 'hot', widthMm: 1200 }],
      sequence: ['r1', 'h', 'r2'],
      trays: [{ id: 't1', kind: 'data', widthMm: 300, overId: 'h' }],
    },
  ],
};

describe('DC metrics and BOM', () => {
  it('groups cross-rack cables in the DC BOM by media type and estimated length and honors picked items', () => {
    const housing = device({
      id: 'housing-mmc',
      category: 'patch-panel',
      ports: [
        portGroup({
          id: 'fm1',
          label: 'FM1',
          formFactor: 'MMC-16',
          count: 4,
          speedGbps: 0,
          lanes: 32,
          cableGender: 'male',
          connectorsPerPort: 2,
          passThrough: { rearId: 'rm1', rearLabel: 'RM1', rearCableGender: 'female' },
        }),
      ],
    });
    const frame = rackFrame({ id: 'rack-1', heightMm: 2200 });
    const lib = library({ devices: [housing], racks: [frame] });
    const mmc = lib.cableMedia.items().find((m) => m.ends.a.connector === 'MMC-16' && m.ends.b.connector === 'MMC-16')!;
    const design = rackDesign({
      id: 'd',
      name: 'D',
      abbr: 'D',
      templateId: frame.id,
      placements: [
        {
          id: 'fh',
          deviceId: housing.id,
          label: 'FH1',
          mount: { kind: 'rack', position: 1, face: 'front' },
          portSettings: {},
          groupSettings: {},
        },
      ],
      crossRack: [1, 2].map((c) => ({ placementId: 'fh', portRef: 'rm1/1', connector: c })),
    });
    const designs = (id: string) => (id === 'd' ? design : undefined);
    const l: DcLayout = {
      ...baseLayout,
      assignments: [
        { id: 'a', rowId: 'r1', startTile: 0, designId: 'd', label: 'A' },
        { id: 'b', rowId: 'r2', startTile: 5, designId: 'd', label: 'B' },
      ],
      crossCables: [1, 2].map((c) => ({
        id: `x${c}`,
        mediaId: mmc.id,
        from: [{ assignmentId: 'a', placementId: 'fh', portRef: 'rm1/1', connector: c }],
        to: [{ assignmentId: 'b', placementId: 'fh', portRef: 'rm1/1', connector: c }],
      })),
    };

    const len = crossPairLengths(lib, designs, l).get('a|b')!;
    expect(len).toBeGreaterThan((2 * frame.heightMm) / 1000);
    const lines = buildDcBom(lib, designs, l).filter((x) => x.notes.includes('cross-rack'));
    expect(lines.map((x) => [x.item, x.qty])).toEqual([[`${mmc.name} ${len} m`, 2]]);

    const pick = lib.variants.of(mmc.id).find((v) => !v.id.endsWith('--generic'));
    if (pick) {
      const picked = buildDcBom(lib, designs, { ...l, bomItems: { [`${mmc.id}@${len}`]: pick.id } }).find((x) =>
        x.notes.includes('cross-rack'),
      )!;
      expect(picked.itemId).toBe(pick.id);
    }
    expect(lines[0]!.pickKey).toBe(`${mmc.id}@${len}`);
    const g = buildDcBomGroups(lib, designs, l);
    expect(g.dc.crossRack.map((x) => x.key)).toEqual(lines.map((x) => x.key));
    expect(g.inRack.some((x) => x.notes.includes('cross-rack'))).toBe(false);
  });

  it('lists floor facilities with a deviceId as pickable DC BOM items', () => {
    const dcPdu = device({ id: 'dc-pdu-1', category: 'dc-pdu', power: { typicalW: 0, maxW: 0, capacityW: 200_000 } });
    const lib = library({ devices: [dcPdu] });
    const l: DcLayout = withColo(baseLayout, {
      facilities: [
        { id: 'f1', kind: 'pdu', name: 'PDU-A', deviceId: dcPdu.id, x: 0, y: 0, widthMm: 600, depthMm: 600 },
        { id: 'f2', kind: 'pdu', name: 'PDU-B', deviceId: dcPdu.id, x: 0, y: 0, widthMm: 600, depthMm: 600 },
        { id: 'f3', kind: 'other', name: 'Desk', x: 0, y: 0, widthMm: 600, depthMm: 600 },
      ],
    });
    const g = buildDcBomGroups(lib, () => undefined, l);
    expect(g.dc.facilities.map((x) => [x.itemTypeId, x.qty, x.pickKey])).toEqual([[dcPdu.id, 2, dcPdu.id]]);
    expect(g.inRack).toEqual([]);
  });

  it('counts occupied tiles and warns on standalone layouts with an unknown rack design', () => {
    const lib = library();
    const row = { ...newRow('row-1', 'Row 1'), tileCount: 10 };
    const standaloneLayout: DcLayout = {
      ...withColo(newLayout('dc-standalone', 'Standalone Layout'), {
        rows: [row],
        sequence: ['row-1'],
      }),
      assignments: [{ id: 'r1', rowId: 'row-1', startTile: 0, designId: 'missing-design', label: 'Row1-01' }],
    };

    const metrics = computeDcMetrics(lib, () => undefined, standaloneLayout);
    expect(metrics.rackCount).toBe(1);
    expect(metrics.rows[0]!.tilesUsed).toBe(1);
    expect(metrics.rows[0]!.hasProblem).toBe(true);
    expect(metrics.warnings).toContain('Row1-01: unknown rack design');
  });

  it('flags imported blank and duplicate row names and rack labels', () => {
    const sw = device({ id: 'sw-1', category: 'switch' });
    const frame = rackFrame({ id: 'net-42', units: 42 });
    const lib = library({ devices: [sw], racks: [frame] });
    const leaf = rackDesign({
      id: 'leaf',
      name: 'Leaf Rack',
      templateId: frame.id,
      abbr: 'LF',
      placements: [
        { id: 'sw1', deviceId: sw.id, label: 'SW1', mount: { kind: 'rack', position: 40, face: 'front' }, portSettings: {}, groupSettings: {} },
      ],
    });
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

    const metrics = computeDcMetrics(lib, designs, importedLayout);
    expect(metrics.warnings).toEqual([
      'Duplicate row name "Row 1"',
      'Row 1 tile 1: rack label cannot be empty',
      'Duplicate rack label "TOR-01"',
      'Unnamed row: row name cannot be empty',
    ]);
    expect(metrics.rows.every((r) => r.hasProblem)).toBe(true);
  });
});
