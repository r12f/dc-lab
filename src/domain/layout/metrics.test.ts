import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DcSummaryPanel } from '../../features/layout/dc-summary-panel';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { bomToCsv } from '../bom/csv';
import { lineTotalW } from '../bom/types';
import { computeRackMetrics } from '../design/metrics';
import { newPlacement } from '../design/placement';
import type { ItemVariant } from '../items/types';
import type { PropertyDef } from '../properties/types';
import { crossPairLengths } from './cross-cables';
import { newLayout, newRow, withColo } from './factory';
import { buildDcBom, buildDcBomGroups, computeDcMetrics } from './metrics';
import type { DcLayout } from './types';

describe('DC Layout BOM multi-design vendor items and SI-may-adjust separation', () => {
  const frame = rackFrame({ id: 'rack-48', name: 'Network Rack 48RU', units: 48 });
  const sw = device({
    id: 'sw-osfp',
    name: '800G OSFP Switch',
    ports: [
      portGroup({
        id: 'osfp',
        formFactor: 'OSFP',
        heatSink: 'IHS',
        count: 8,
        speedGbps: 800,
        lanes: 8,
        breakoutModes: ['1x800G', '2x400G'],
      }),
    ],
    breakoutProfiles: [
      { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
      {
        id: 'all-2x400g',
        name: '2x400G',
        groupDefaults: { osfp: { mode: '2x400G', reach: '2xDR4+', opticId: 'osfp-800g-2xdr4-ihs' } },
        overrides: {},
      },
    ],
  });

  const skuDef: PropertyDef = {
    id: 'sku',
    name: 'SKU',
    type: 'text',
    appliesTo: ['rack', 'device', 'optic', 'cable'],
    showInBom: true,
  };

  const rackVendorR: ItemVariant = {
    id: 'rack-vendorr-48u',
    name: 'VendorR Rack-48U',
    target: 'rack',
    itemId: frame.id,
    vendor: 'VendorR',
    model: 'Rack-48U',
    properties: { sku: 'SKU-RACK-48' },
  };
  const swAcmeA: ItemVariant = {
    id: 'sw-acme-6400a',
    name: 'Acme SW-6400A',
    target: 'device',
    itemId: sw.id,
    vendor: 'Acme',
    model: 'SW-6400A',
    properties: { sku: 'SKU-SW-A' },
    specs: { typicalW: 1900, maxW: 2400 },
  };
  const swVendorB: ItemVariant = {
    id: 'sw-vendorb-6400b',
    name: 'VendorB SW-6400B',
    target: 'device',
    itemId: sw.id,
    vendor: 'VendorB',
    model: 'SW-6400B',
    properties: { sku: 'SKU-SW-B' },
    specs: { typicalW: 2300, maxW: 2800 },
  };
  const optVendorB: ItemVariant = {
    id: 'opt-vendorb-2dr4',
    name: 'VendorB OSFP-800G-2DR4',
    target: 'optic',
    itemId: 'osfp-800g-2xdr4-ihs',
    vendor: 'VendorB',
    model: 'OSFP-800G-2DR4',
    properties: { sku: 'SKU-OPT-B' },
    specs: { typicalW: 16 },
  };
  const optAcme: ItemVariant = {
    id: 'opt-acme-2dr4',
    name: 'Acme OSFP-800G-2DR4',
    target: 'optic',
    itemId: 'osfp-800g-2xdr4-ihs',
    vendor: 'Acme',
    model: 'OSFP-800G-2DR4',
    properties: { sku: 'SKU-OPT-A' },
    specs: { typicalW: 14 },
  };
  const aecVendorB: ItemVariant = {
    id: 'aec-vendorb-18w',
    name: 'VendorB AEC 800G',
    target: 'cable',
    itemId: 'aec-800g',
    vendor: 'VendorB',
    model: 'AEC-800G-18W',
    properties: { sku: 'SKU-AEC-B' },
    specs: { typicalW: 18 },
  };
  const aecAcme: ItemVariant = {
    id: 'aec-acme-12w',
    name: 'Acme AEC 800G',
    target: 'cable',
    itemId: 'aec-800g',
    vendor: 'Acme',
    model: 'AEC-800G-12W',
    properties: { sku: 'SKU-AEC-A' },
    specs: { typicalW: 12 },
  };

  const lib = library({
    devices: [sw],
    racks: [frame],
    variants: [rackVendorR, swAcmeA, swVendorB, optVendorB, optAcme, aecVendorB, aecAcme],
  });

  it('preserves distinct vendor SKUs, SKU properties, SI-may-adjust, and power across designs regardless of tile order', () => {
    const lfa = rackDesign({
      id: 'lfa',
      name: 'Backend Leaf Rack',
      abbr: 'LFA',
      templateId: frame.id,
      placements: [
        {
          ...newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 24, face: 'front' }),
          breakoutProfileId: 'all-2x400g',
        },
      ],
      bomItems: { [sw.id]: swAcmeA.id, 'osfp-800g-2xdr4-ihs': optVendorB.id },
      bomSiAdjustable: { [sw.id]: true },
    });

    const lfb = rackDesign({
      id: 'lfb',
      name: 'Frontend Leaf Rack',
      abbr: 'LFB',
      templateId: frame.id,
      placements: [
        {
          ...newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 24, face: 'front' }),
          breakoutProfileId: 'all-2x400g',
        },
      ],
      bomItems: { [sw.id]: swVendorB.id, 'osfp-800g-2xdr4-ihs': optAcme.id },
    });

    const expectedLfaW = 1900 + 8 * 16;
    const expectedLfbW = 2300 + 8 * 14;
    const expectedTotalW = expectedLfaW + expectedLfbW;
    expect(computeRackMetrics(lib, lfa).typicalW).toBe(expectedLfaW);
    expect(computeRackMetrics(lib, lfb).typicalW).toBe(expectedLfbW);

    const designs = (id: string) => (id === lfa.id ? lfa : id === lfb.id ? lfb : undefined);
    const makeLayout = (firstId: string, secondId: string) => ({
      ...withColo(newLayout('dc-leaf', 'New DC layout'), {
        rows: [
          {
            id: 'r1',
            name: 'Row 1',
            tileCount: 20,
            tileWidthMm: 600,
            tileDepthMm: 1200,
            powerBudgetKw: 400,
            frontFacing: 'east' as const,
          },
        ],
        sequence: ['r1'],
      }),
      assignments: [
        { id: 'a1', rowId: 'r1', startTile: 0, designId: firstId, label: 'T1' },
        { id: 'a2', rowId: 'r1', startTile: 1, designId: secondId, label: 'T2' },
      ],
    });

    const lfbFirst = makeLayout(lfb.id, lfa.id);
    const lfaFirst = makeLayout(lfa.id, lfb.id);

    expect(computeDcMetrics(lib, designs, lfbFirst).typicalW).toBe(expectedTotalW);
    expect(computeDcMetrics(lib, designs, lfaFirst).typicalW).toBe(expectedTotalW);

    const bomLfbFirst = buildDcBom(lib, designs, lfbFirst);
    const bomLfaFirst = buildDcBom(lib, designs, lfaFirst);
    expect(bomLfbFirst).toEqual(bomLfaFirst);
    expect(new Set(bomLfbFirst.map((l) => l.key)).size).toBe(bomLfbFirst.length);
    expect(bomLfbFirst.reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(expectedTotalW);

    const inRack = buildDcBomGroups(lib, designs, lfbFirst).inRack;
    expect(
      inRack.map((l) => ({
        item: l.item,
        vendorModel: l.vendorModel,
        sku: l.properties?.sku,
        qty: l.qty,
        siAdjustable: !!l.siAdjustable,
        unitW: l.unitW,
        totalW: lineTotalW(l),
      })),
    ).toEqual([
      {
        item: 'Network Rack 48RU',
        vendorModel: 'Generic Network Rack 48RU',
        sku: undefined,
        qty: 2,
        siAdjustable: false,
        unitW: 0,
        totalW: 0,
      },
      {
        item: '800G OSFP Switch',
        vendorModel: 'Acme SW-6400A',
        sku: 'SKU-SW-A',
        qty: 1,
        siAdjustable: true,
        unitW: 1900,
        totalW: 1900,
      },
      {
        item: '800G OSFP Switch',
        vendorModel: 'VendorB SW-6400B',
        sku: 'SKU-SW-B',
        qty: 1,
        siAdjustable: false,
        unitW: 2300,
        totalW: 2300,
      },
      {
        item: '800G OSFP 2xDR4+ IHS',
        vendorModel: 'Acme OSFP-800G-2DR4',
        sku: 'SKU-OPT-A',
        qty: 8,
        siAdjustable: false,
        unitW: 14,
        totalW: 112,
      },
      {
        item: '800G OSFP 2xDR4+ IHS',
        vendorModel: 'VendorB OSFP-800G-2DR4',
        sku: 'SKU-OPT-B',
        qty: 8,
        siAdjustable: false,
        unitW: 16,
        totalW: 128,
      },
    ]);

    const csv = bomToCsv(bomLfbFirst, [skuDef]);
    expect(csv).toContain('800G OSFP Switch,Switch,Acme SW-6400A,SKU-SW-A,1,Yes,1900,1900,SW1');
    expect(csv).toContain('800G OSFP Switch,Switch,VendorB SW-6400B,SKU-SW-B,1,,2300,2300,SW1');
    expect(csv).toContain('800G OSFP 2xDR4+ IHS,Optic,VendorB OSFP-800G-2DR4,SKU-OPT-B,8,,16,128,');
    expect(csv).toContain('800G OSFP 2xDR4+ IHS,Optic,Acme OSFP-800G-2DR4,SKU-OPT-A,8,,14,112,');

    const html = renderToStaticMarkup(createElement(DcSummaryPanel, { lib, designs, layout: lfbFirst }));
    expect(html).toContain('Acme SW-6400A');
    expect(html).toContain('VendorB SW-6400B');
    expect(html).toContain('VendorB OSFP-800G-2DR4');
    expect(html).toContain('Acme OSFP-800G-2DR4');
    expect(html).toContain('4.44 kW');
  });

  it('separates rack frames, port-attached cables with per-design cross-rack deductions, in-rack cables, Generic vs SKU, and SI-only differences', () => {
    const dA = rackDesign({
      id: 'da',
      name: 'Rack A',
      templateId: frame.id,
      placements: [
        {
          ...newPlacement('sw', sw.id, 'SWA', { kind: 'rack', position: 24, face: 'front' }),
          groupSettings: { osfp: { reach: 'AEC', cableId: 'aec-800g' } },
        },
      ],
      crossRack: [{ placementId: 'sw', portRef: 'osfp/1' }],
      cables: [{ id: 'c1', from: [], to: [], route: 'left', mediaId: 'aec-800g', quantity: 2, lengthM: 2 }],
      bomItems: { [frame.id]: rackVendorR.id, 'aec-800g': aecVendorB.id, 'aec-800g@2': aecVendorB.id },
      bomSiAdjustable: { 'aec-800g@2': true },
    });

    const dB = rackDesign({
      id: 'db',
      name: 'Rack B',
      templateId: frame.id,
      placements: [
        {
          ...newPlacement('sw', sw.id, 'SWB', { kind: 'rack', position: 24, face: 'front' }),
          groupSettings: { osfp: { reach: 'AEC', cableId: 'aec-800g' } },
        },
      ],
      crossRack: [{ placementId: 'sw', portRef: 'osfp/1' }],
      cables: [{ id: 'c1', from: [], to: [], route: 'left', mediaId: 'aec-800g', quantity: 3, lengthM: 2 }],
      bomItems: { 'aec-800g': aecAcme.id, 'aec-800g@2': aecVendorB.id },
    });

    const designs = (id: string) => (id === dA.id ? dA : id === dB.id ? dB : undefined);
    const layout = {
      ...withColo(newLayout('dc2', 'Hall 2'), {
        rows: [
          {
            id: 'r1',
            name: 'Row 1',
            tileCount: 8,
            tileWidthMm: 600,
            tileDepthMm: 1200,
            powerBudgetKw: 200,
            frontFacing: 'east' as const,
          },
        ],
        sequence: ['r1'],
      }),
      assignments: [
        { id: 'a1', rowId: 'r1', startTile: 0, designId: dA.id, label: 'R1' },
        { id: 'a2', rowId: 'r1', startTile: 1, designId: dB.id, label: 'R2' },
      ],
      crossCables: [
        {
          id: 'xc1',
          mediaId: 'aoc-800g',
          from: [{ assignmentId: 'a1', placementId: 'sw', portRef: 'osfp/1' }],
          to: [{ assignmentId: 'a2', placementId: 'sw', portRef: 'osfp/1' }],
        },
      ],
    };

    const bom = buildDcBom(lib, designs, layout);
    const metrics = computeDcMetrics(lib, designs, layout);
    expect(bom.reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(metrics.typicalW);

    expect(bom.filter((l) => l.kind === 'rack').map((l) => [l.vendorModel, l.qty, l.properties?.sku])).toEqual([
      ['Generic Network Rack 48RU', 1, undefined],
      ['VendorR Rack-48U', 1, 'SKU-RACK-48'],
    ]);

    expect(
      bom
        .filter((l) => l.notes.includes('port-attached'))
        .map((l) => [l.vendorModel, l.qty, l.unitW, lineTotalW(l)]),
    ).toEqual([
      ['Acme AEC-800G-12W', 7, 12, 84],
      ['VendorB AEC-800G-18W', 7, 18, 126],
    ]);

    expect(
      bom
        .filter((l) => l.item === '800G OSFP AEC 2 m')
        .map((l) => [l.vendorModel, l.qty, !!l.siAdjustable, l.unitW]),
    ).toEqual([
      ['VendorB AEC-800G-18W', 2, true, 36],
      ['VendorB AEC-800G-18W', 3, false, 36],
    ]);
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
