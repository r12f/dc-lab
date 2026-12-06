import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import type { ItemVariant } from '../items/types';
import type { PropertyDef } from '../properties/types';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { computeRackMetrics } from '../design/metrics';
import { bomToCsv } from '../bom/csv';
import { lineTotalW } from '../bom/types';
import { newLayout, withColo } from '../layout/factory';
import { buildDcBom, buildDcBomGroups, computeDcMetrics } from '../layout/metrics';
import { DcSummaryPanel } from '../../features/layout/dc-summary-panel';

describe('DC Layout BOM multi-design vendor item and SI-may-adjust preservation', () => {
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
    itemId: 'network-48ru-600',
    vendor: 'VendorR',
    model: 'Rack-48U',
    properties: { sku: 'SKU-RACK-48' },
  };

  const swAcmeA: ItemVariant = {
    id: 'sw-acme-6400a',
    name: 'Acme SW-6400A',
    target: 'device',
    itemId: 'switch-64x800g-osfp',
    vendor: 'Acme',
    model: 'SW-6400A',
    properties: { sku: 'SKU-SW-A' },
    specs: { typicalW: 1900, maxW: 2400 },
  };

  const swVendorB: ItemVariant = {
    id: 'sw-vendorb-6400b',
    name: 'VendorB SW-6400B',
    target: 'device',
    itemId: 'switch-64x800g-osfp',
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

  const baseProject = emptyProject();
  const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, {
    ...baseProject,
    variants: [rackVendorR, swAcmeA, swVendorB, optVendorB, optAcme, aecVendorB, aecAcme],
  });

  it('preserves distinct vendor SKUs, SKU properties, SI may adjust, and power across Backend/Frontend Leaf Racks regardless of tile order', () => {
    const lfa = newDesign('lfa', 'Backend Leaf Rack', 'network-48ru-600');
    lfa.abbr = 'LFA';
    lfa.placements.push({
      ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 24, face: 'front' }),
      breakoutProfileId: 'all-2x400g',
    });
    lfa.bomItems = {
      'switch-64x800g-osfp': swAcmeA.id,
      'osfp-800g-2xdr4-ihs': optVendorB.id,
    };
    lfa.bomSiAdjustable = {
      'switch-64x800g-osfp': true,
    };

    const lfb = newDesign('lfb', 'Frontend Leaf Rack', 'network-48ru-600');
    lfb.abbr = 'LFB';
    lfb.placements.push({
      ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 24, face: 'front' }),
      breakoutProfileId: 'all-2x400g',
    });
    lfb.bomItems = {
      'switch-64x800g-osfp': swVendorB.id,
      'osfp-800g-2xdr4-ihs': optAcme.id,
    };

    expect(computeRackMetrics(lib, lfa).typicalW).toBe(1900 + 64 * 16); // 2924 W
    expect(computeRackMetrics(lib, lfb).typicalW).toBe(2300 + 64 * 14); // 3196 W

    const designs = (id: string) => (id === lfa.id ? lfa : id === lfb.id ? lfb : undefined);
    const makeLayout = (firstId: string, secondId: string) => ({
      ...withColo(newLayout('dc-leaf', 'New DC layout'), {
        rows: [{ id: 'r1', name: 'Row 1', tileCount: 20, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 400, frontFacing: 'east' as const }],
        sequence: ['r1'],
      }),
      assignments: [
        { id: 'a1', rowId: 'r1', startTile: 0, designId: firstId, label: 'T1' },
        { id: 'a2', rowId: 'r1', startTile: 1, designId: secondId, label: 'T2' },
      ],
    });

    const lfbFirst = makeLayout(lfb.id, lfa.id);
    const lfaFirst = makeLayout(lfa.id, lfb.id);

    const metricsLfbFirst = computeDcMetrics(lib, designs, lfbFirst);
    const metricsLfaFirst = computeDcMetrics(lib, designs, lfaFirst);
    expect(metricsLfbFirst.typicalW).toBe(6120);
    expect(metricsLfaFirst.typicalW).toBe(6120);

    const bomLfbFirst = buildDcBom(lib, designs, lfbFirst);
    const bomLfaFirst = buildDcBom(lib, designs, lfaFirst);

    // Order-independent BOM lines and unique React row keys
    expect(bomLfbFirst).toEqual(bomLfaFirst);
    expect(new Set(bomLfbFirst.map((l) => l.key)).size).toBe(bomLfbFirst.length);
    expect(bomLfbFirst.reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(6120);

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
        item: '64x800G OSFP Switch (2PSU)',
        vendorModel: 'Acme SW-6400A',
        sku: 'SKU-SW-A',
        qty: 1,
        siAdjustable: true,
        unitW: 1900,
        totalW: 1900,
      },
      {
        item: '64x800G OSFP Switch (2PSU)',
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
        qty: 64,
        siAdjustable: false,
        unitW: 14,
        totalW: 896,
      },
      {
        item: '800G OSFP 2xDR4+ IHS',
        vendorModel: 'VendorB OSFP-800G-2DR4',
        sku: 'SKU-OPT-B',
        qty: 64,
        siAdjustable: false,
        unitW: 16,
        totalW: 1024,
      },
    ]);

    const csv = bomToCsv(bomLfbFirst, [skuDef]);
    expect(csv).toContain('64x800G OSFP Switch (2PSU),Switch,Acme SW-6400A,SKU-SW-A,1,Yes,1900,1900,SW1');
    expect(csv).toContain('64x800G OSFP Switch (2PSU),Switch,VendorB SW-6400B,SKU-SW-B,1,,2300,2300,SW1');
    expect(csv).toContain('800G OSFP 2xDR4+ IHS,Optic,VendorB OSFP-800G-2DR4,SKU-OPT-B,64,,16,1024,');
    expect(csv).toContain('800G OSFP 2xDR4+ IHS,Optic,Acme OSFP-800G-2DR4,SKU-OPT-A,64,,14,896,');

    // DcSummaryPanel renders all 4 distinct vendor models and 6.12 kW without duplicate React keys.
    const html = renderToStaticMarkup(createElement(DcSummaryPanel, { lib, designs, layout: lfbFirst }));
    expect(html).toContain('Acme SW-6400A');
    expect(html).toContain('VendorB SW-6400B');
    expect(html).toContain('VendorB OSFP-800G-2DR4');
    expect(html).toContain('Acme OSFP-800G-2DR4');
    expect(html).toContain('6.12 kW');
  });

  it('separates rack frames, port-attached cables (with per-design cross-rack deductions), in-rack cables, Generic vs SKU, and SI-only differences', () => {
    const dA = newDesign('da', 'Rack A', 'network-48ru-600');
    dA.placements.push({
      ...newPlacement('sw', 'switch-64x800g-osfp', 'SWA', { kind: 'rack', position: 24, face: 'front' }),
      groupSettings: { osfp: { reach: 'AEC', cableId: 'aec-800g' } },
    });
    dA.crossRack = [{ placementId: 'sw', portRef: 'osfp/1' }];
    dA.cables.push({ id: 'c1', from: [], to: [], route: 'left', mediaId: 'aec-800g', quantity: 2, lengthM: 2 });
    dA.bomItems = {
      'network-48ru-600': rackVendorR.id,
      'aec-800g': aecVendorB.id,
      'aec-800g@2': aecVendorB.id,
    };
    dA.bomSiAdjustable = {
      'aec-800g@2': true,
    };

    const dB = newDesign('db', 'Rack B', 'network-48ru-600');
    dB.placements.push({
      ...newPlacement('sw', 'switch-64x800g-osfp', 'SWB', { kind: 'rack', position: 24, face: 'front' }),
      groupSettings: { osfp: { reach: 'AEC', cableId: 'aec-800g' } },
    });
    dB.crossRack = [{ placementId: 'sw', portRef: 'osfp/1' }];
    dB.cables.push({ id: 'c1', from: [], to: [], route: 'left', mediaId: 'aec-800g', quantity: 3, lengthM: 2 });
    dB.bomItems = {
      // Leave rack frame Generic on Rack B while Rack A picks VendorR
      'aec-800g': aecAcme.id,
      'aec-800g@2': aecVendorB.id, // Same SKU as Rack A on `aec-800g@2`, but `siAdjustable` is false!
    };

    const designs = (id: string) => (id === dA.id ? dA : id === dB.id ? dB : undefined);
    const layout = {
      ...withColo(newLayout('dc2', 'Hall 2'), {
        rows: [{ id: 'r1', name: 'Row 1', tileCount: 8, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 200, frontFacing: 'east' as const }],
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

    // Rack frames: 1x Generic + 1x VendorR Rack-48U
    expect(bom.filter((l) => l.kind === 'rack').map((l) => [l.vendorModel, l.qty, l.properties?.sku])).toEqual([
      ['Generic Network Rack 48RU', 1, undefined],
      ['VendorR Rack-48U', 1, 'SKU-RACK-48'],
    ]);

    // Port-attached AECs: each switch had 64 ports minus 1 cross-wired port = 63 legs on each distinct SKU (12 W/end vs 18 W/end)
    expect(
      bom
        .filter((l) => l.notes.includes('port-attached'))
        .map((l) => [l.vendorModel, l.qty, l.unitW, lineTotalW(l)]),
    ).toEqual([
      ['Acme AEC-800G-12W', 63, 12, 756],
      ['VendorB AEC-800G-18W', 63, 18, 1134],
    ]);

    // In-rack 2m AEC cables: same VendorB SKU, separated because Rack A has SI may adjust = true (qty 2) and Rack B has false (qty 3)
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
