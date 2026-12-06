import { describe, expect, it } from 'vitest';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { bomToCsv } from '../bom/csv';
import { buildRackBom } from '../bom/rack-bom';
import { toggleCrossRack } from '../design/cross-rack';
import { newPlacement } from '../design/placement';
import { assignTiles } from './assign';
import { crossPairLengths, planCrossCables } from './cross-cables';
import { newColo, newLayout, newRow, withColo } from './factory';
import { addRowAfter } from './insert';
import { buildDcBom, buildDcBomGroups, computeDcMetrics } from './metrics';
import type { DcLayout } from './types';

describe('DC Layout BOM and port-attached breakout cable pooling', () => {
  const swOsfp = device({
    id: 'tg-osfp',
    category: 'tester',
    power: { typicalW: 0, maxW: 0 },
    ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', heatSink: 'IHS', count: 8, speedGbps: 800, lanes: 8, breakoutModes: ['1x800G', '4x200G'] })],
  });
  const swQsfpdd = device({
    id: 'sw-qsfpdd',
    power: { typicalW: 0, maxW: 0 },
    ports: [portGroup({ id: 'qsfpdd', formFactor: 'QSFP-DD', count: 32, speedGbps: 400, lanes: 8, breakoutModes: ['1x400G', '1x200G'] })],
  });
  const mmcHousing = device({
    id: 'fh-mmc',
    category: 'patch-panel',
    height: { units: 2 },
    ports: [
      portGroup({
        id: 'ft1',
        formFactor: 'MMC-16',
        count: 18,
        speedGbps: 0,
        lanes: 16,
        cableGender: 'male',
        passThrough: { rearId: 'rt1', rearLabel: 'RT1', rearCableGender: 'female' },
      }),
    ],
  });
  const lib = library({ devices: [swOsfp, swQsfpdd, mmcHousing] });

  it('pools port-attached trunks and breakout cables across single-colo and multi-colo layouts and deducts wired cross-rack legs', () => {
    const por = rackDesign({
      id: 'por',
      templateId: 'network-42ru-600',
      placements: [
        { ...newPlacement('pp1', mmcHousing.id, 'PP1', { kind: 'rack', position: 41, face: 'front' }), groupSettings: { rt1: { cableId: 'mmc16-288f-trunk-smf' } } },
        { ...newPlacement('tg1', swOsfp.id, 'TG1', { kind: 'rack', position: 39, face: 'front' }), groupSettings: { osfp: { mode: '4x200G', reach: 'DR4', opticId: 'osfp-800g-dr4-ihs', cableId: 'mpo12-4xlc-smf-breakout' } } },
        { ...newPlacement('sw1', swQsfpdd.id, 'SW1', { kind: 'rack', position: 37, face: 'front' }), groupSettings: { qsfpdd: { mode: '1x200G', reach: 'FR4', opticId: 'qsfp56-200g-fr4', cableId: 'mpo12-4xlc-smf-breakout' } } },
      ],
    });
    const r0 = addRowAfter(newLayout('hall-por', 'Hall'));
    const singleLayout = assignTiles(lib, (id) => (id === por.id ? por : undefined), r0.layout, [{ rowId: r0.id!, tile: 0 }], por.id).layout;
    const singleBom = buildDcBom(lib, (id) => (id === por.id ? por : undefined), singleLayout);
    expect(singleBom.find((l) => l.key === 'portcable:mmc16-288f-trunk-smf')?.qty).toBe(1);
    expect(singleBom.find((l) => l.key === 'portcable:mpo12-4xlc-smf-breakout')?.qty).toBe(8);
    expect(bomToCsv(singleBom)).toContain('18x MMC-16F to 18x MMC-16F SMF trunk (288F, Type B)');

    const tgRack = rackDesign({
      id: 'tg-rack',
      templateId: 'network-42ru-600',
      placements: [
        { ...newPlacement('tg1', swOsfp.id, 'TG1', { kind: 'rack', position: 39, face: 'front' }), groupSettings: { osfp: { mode: '4x200G', reach: 'DR4', opticId: 'osfp-800g-dr4-ihs', cableId: 'mpo12-4xlc-smf-breakout' } } },
      ],
    });
    tgRack.crossRack = toggleCrossRack(tgRack, Array.from({ length: 8 }, (_, i) => ({ placementId: 'tg1', portRef: `osfp/${i + 1}` })), lib).crossRack;

    const swHalfRack = rackDesign({
      id: 'sw-half',
      templateId: 'network-42ru-600',
      placements: [
        {
          ...newPlacement('sw1', swQsfpdd.id, 'SW1', { kind: 'rack', position: 37, face: 'front' }),
          portSettings: Object.fromEntries(
            Array.from({ length: 18 }, (_, i) => [`qsfpdd/${i + 1}`, { mode: '1x200G', reach: 'FR4', opticId: 'qsfp56-200g-fr4', cableId: 'mpo12-4xlc-smf-breakout' }]),
          ),
        },
      ],
    });
    swHalfRack.crossRack = toggleCrossRack(swHalfRack, Array.from({ length: 18 }, (_, i) => ({ placementId: 'sw1', portRef: `qsfpdd/${i + 1}` })), lib).crossRack;
    expect(buildRackBom(lib, swHalfRack).find((l) => l.key === 'portcable:mpo12-4xlc-smf-breakout')?.qty).toBe(5);

    const designs = (id: string) => (id === tgRack.id ? tgRack : id === swHalfRack.id ? swHalfRack : undefined);
    const r = addRowAfter(newLayout('hall-x', 'Optical Hall'));
    let layout: DcLayout = withColo(r.layout, { rows: r.layout.colos[0]!.rows.map((row) => ({ ...row, tileCount: 3 })) });
    layout = assignTiles(lib, designs, layout, [{ rowId: r.id!, tile: 0 }], tgRack.id).layout;
    layout = assignTiles(lib, designs, layout, [{ rowId: r.id!, tile: 1 }, { rowId: r.id!, tile: 2 }], swHalfRack.id).layout;
    expect(buildDcBom(lib, designs, layout).find((l) => l.key === 'portcable:mpo12-4xlc-smf-breakout')?.qty).toBe(9);

    const [aTg, aSw1] = layout.assignments;
    const plannedCross = planCrossCables(
      lib,
      designs,
      layout,
      Array.from({ length: 8 }, (_, i) => ({ assignmentId: aSw1!.id, placementId: 'sw1', portRef: `qsfpdd/${i + 1}` })),
      [{ assignmentId: aTg!.id, placementId: 'tg1', portRef: 'osfp/1' }, { assignmentId: aTg!.id, placementId: 'tg1', portRef: 'osfp/2' }],
      'mpo12-4xlc-smf-breakout',
    );
    expect(plannedCross.error).toBeUndefined();
    const wiredLayout: DcLayout = { ...layout, crossCables: plannedCross.cables.map((c, idx) => ({ id: `xc-${idx + 1}`, ...c })) };
    expect(computeDcMetrics(lib, designs, wiredLayout).warnings).toEqual([]);
    const wiredGroups = buildDcBomGroups(lib, designs, wiredLayout);
    expect(wiredGroups.inRack.find((l) => l.key === 'portcable:mpo12-4xlc-smf-breakout')?.qty).toBe(7);
    expect(wiredGroups.dc.crossRack).toMatchObject([{ itemTypeId: 'mpo12-4xlc-smf-breakout', qty: 2 }]);

    const baseMulti = newLayout('multi-colo', 'Multi-Colo DC');
    const twoColo: DcLayout = { ...baseMulti, colos: [...baseMulti.colos, newColo('colo-2', 'C02', 25000, 0)] };
    const rc1 = addRowAfter(twoColo, undefined, 'colo-1');
    const rc2 = addRowAfter(rc1.layout, undefined, 'colo-2');
    let multiLayout = assignTiles(lib, designs, rc2.layout, [{ rowId: rc1.id!, tile: 0 }], tgRack.id).layout;
    multiLayout = assignTiles(lib, designs, multiLayout, [{ rowId: rc2.id!, tile: 0 }, { rowId: rc2.id!, tile: 1 }], swHalfRack.id).layout;
    expect(buildDcBom(lib, designs, multiLayout).find((l) => l.key === 'portcable:mpo12-4xlc-smf-breakout')?.qty).toBe(9);

    const [mcTg, mcSw1] = multiLayout.assignments;
    const plannedMulti = planCrossCables(
      lib,
      designs,
      multiLayout,
      Array.from({ length: 8 }, (_, i) => ({ assignmentId: mcSw1!.id, placementId: 'sw1', portRef: `qsfpdd/${i + 1}` })),
      [{ assignmentId: mcTg!.id, placementId: 'tg1', portRef: 'osfp/1' }, { assignmentId: mcTg!.id, placementId: 'tg1', portRef: 'osfp/2' }],
      'mpo12-4xlc-smf-breakout',
    );
    const wiredMulti: DcLayout = { ...multiLayout, crossCables: plannedMulti.cables.map((c, idx) => ({ id: `xcc-${idx + 1}`, ...c })) };
    expect(computeDcMetrics(lib, designs, wiredMulti).warnings).toEqual([]);
    const wiredMultiGroups = buildDcBomGroups(lib, designs, wiredMulti);
    expect(wiredMultiGroups.inRack.find((l) => l.key === 'portcable:mpo12-4xlc-smf-breakout')?.qty).toBe(7);
    expect(wiredMultiGroups.dc.crossRack).toMatchObject([{ itemTypeId: 'mpo12-4xlc-smf-breakout', qty: 2 }]);
  });
});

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
});
