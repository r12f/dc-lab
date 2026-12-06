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
import { crossPairLengths, planCrossCables } from './cross-cables';
import { newColo, newFacility, newLayout, newRow, withColo } from './factory';
import { buildDcBom, buildDcBomGroups, computeDcMetrics } from './metrics';
import type { DcLayout } from './types';
import { buildRackBom } from '../bom/rack-bom';
import { toggleCrossRack } from '../design/cross-rack';
import { assignTiles } from './assign';
import { addRowAfter } from './insert';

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

  it('uses human-readable category labels and device or SKU power on DC floor facilities, keeping DC BOM and DcMetrics aligned', () => {
    const frame48 = rackFrame({ id: 'rk-48', units: 48 });
    const gpuServer = device({
      id: 'gpu-srv',
      name: '8RU GPU Server',
      category: 'server',
      height: { units: 8 },
      power: { typicalW: 8500, maxW: 10200 },
      ports: [],
    });
    const inRackCdu = device({
      id: 'cdu-in-rack-70kw-1200w',
      name: 'In-Rack CDU 70kW (1.2kW Pump)',
      category: 'cdu',
      height: { units: 4 },
      depthMm: 800,
      weightKg: 65,
      repeatable: true,
      power: { typicalW: 0, maxW: 0 },
      cooling: { capacityKw: 70, pumpW: 1200 },
    });
    const inRowChiller = device({
      id: 'chiller-40kw-pump',
      name: 'In-Row Chiller 40kW (500W + 800W Pump)',
      category: 'chiller',
      height: { units: 48 },
      depthMm: 1000,
      weightKg: 180,
      power: { typicalW: 500, maxW: 700 },
      cooling: { capacityKw: 40, pumpW: 800 },
    });
    const floorPdu = device({
      id: 'dc-pdu-500kw',
      name: 'Floor PDU 500kW (1.5kW Loss)',
      category: 'dc-pdu',
      height: { units: 0 },
      depthMm: 800,
      weightKg: 420,
      power: { typicalW: 1500, maxW: 2500, capacityW: 500_000 },
    });
    const cduVendorSku: ItemVariant = {
      id: 'cdu-sku-1500w',
      name: 'CoolCorp CDU-70',
      target: 'device',
      itemId: inRackCdu.id,
      vendor: 'CoolCorp',
      model: 'CDU-70-PRO',
      properties: {},
      specs: { typicalW: 1500, maxW: 1800 },
    };
    const floorPduVendorSku: ItemVariant = {
      id: 'pdu-sku-1100w',
      name: 'PowerCo FPDU-500',
      target: 'device',
      itemId: floorPdu.id,
      vendor: 'PowerCo',
      model: 'FPDU-500-HE',
      properties: {},
      specs: { typicalW: 1100, maxW: 2000 },
    };
    const lib = library({
      racks: [frame48],
      devices: [gpuServer, inRackCdu, inRowChiller, floorPdu],
      variants: [cduVendorSku, floorPduVendorSku],
    });
    const design = rackDesign({
      id: 'd1',
      name: 'Liquid GPU Rack',
      abbr: 'LGRK',
      templateId: frame48.id,
      placements: [
        newPlacement('srv1', gpuServer.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('cdu1', inRackCdu.id, 'CDU1', { kind: 'rack', position: 9, face: 'front' }),
      ],
    });
    const designs = (id: string) => (id === design.id ? design : undefined);

    const floorLayout: DcLayout = {
      ...withColo(newLayout('dc1', 'Hall 1'), {
        rows: [
          {
            id: 'r1',
            name: 'Row 1',
            tileCount: 8,
            tileWidthMm: 600,
            tileDepthMm: 1200,
            powerBudgetKw: 100,
            frontFacing: 'east' as const,
          },
        ],
        sequence: ['r1'],
        facilities: [
          { ...newFacility('fpdu1', 'pdu', 0, 0), name: 'FPDU-1', deviceId: floorPdu.id, rowIds: ['r1'] },
          { ...newFacility('fpdu2', 'pdu', 800, 0), name: 'FPDU-2', deviceId: floorPdu.id, rowIds: ['r1'] },
          { ...newFacility('fcdu', 'cooling', 1600, 0), name: 'FCDU-1', deviceId: inRackCdu.id },
          { ...newFacility('fch', 'cooling', 2400, 0), name: 'FCH-1', deviceId: inRowChiller.id },
        ],
      }),
      assignments: [
        { id: 'a1', rowId: 'r1', startTile: 0, designId: design.id, label: 'R1' },
        { id: 'a2', rowId: 'r1', startTile: 2, designId: design.id, label: 'R2' },
      ],
    };

    const groups = buildDcBomGroups(lib, designs, floorLayout);
    expect(groups.inRack.find((l) => l.key === `device:${inRackCdu.id}`)).toMatchObject({
      category: 'CDU',
      qty: 2,
      unitW: 1200,
    });
    expect(
      groups.dc.facilities.map((l) => ({
        key: l.key,
        category: l.category,
        qty: l.qty,
        unitW: l.unitW,
        totalW: lineTotalW(l),
      })),
    ).toEqual([
      { key: `dcfloor:${floorPdu.id}`, category: 'PDU (room-level)', qty: 2, unitW: 1500, totalW: 3000 },
      { key: `dcfloor:${inRackCdu.id}`, category: 'CDU', qty: 1, unitW: 1200, totalW: 1200 },
      { key: `dcfloor:${inRowChiller.id}`, category: 'Chiller', qty: 1, unitW: 1300, totalW: 1300 },
    ]);

    const dcBom = buildDcBom(lib, designs, floorLayout);
    const dcMetrics = computeDcMetrics(lib, designs, floorLayout);
    expect(dcMetrics.rows[0]!.typicalW).toBe(19_400);
    expect(dcMetrics.typicalW).toBe(24_900);
    expect(dcBom.reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(dcMetrics.typicalW);

    const dcCsv = bomToCsv(dcBom);
    expect(dcCsv).toContain('Floor PDU 500kW (1.5kW Loss),PDU (room-level),');
    expect(dcCsv).not.toContain(',dc-pdu,');
    expect(dcCsv).not.toContain(',cdu,');
    expect(dcCsv).not.toContain(',chiller,');

    const skuLayout: DcLayout = {
      ...floorLayout,
      bomItems: {
        [floorPdu.id]: floorPduVendorSku.id,
        [inRackCdu.id]: cduVendorSku.id,
      },
    };
    const skuGroups = buildDcBomGroups(lib, designs, skuLayout);
    expect(skuGroups.dc.facilities.map((l) => [l.key, l.vendorModel, l.unitW])).toEqual([
      [`dcfloor:${floorPdu.id}`, 'PowerCo FPDU-500-HE', 1100],
      [`dcfloor:${inRackCdu.id}`, 'CoolCorp CDU-70-PRO', 1500],
      [`dcfloor:${inRowChiller.id}`, `Generic ${inRowChiller.name}`, 1300],
    ]);
    const skuBom = buildDcBom(lib, designs, skuLayout);
    expect(skuBom.reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(computeDcMetrics(lib, designs, skuLayout).typicalW);
  });
});
