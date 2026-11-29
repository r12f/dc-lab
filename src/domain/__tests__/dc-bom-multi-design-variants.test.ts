import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { SHIPPED_CATALOG } from './catalog-fixture';
import type { ItemVariant } from '../items/types';
import type { PropertyDef } from '../properties/types';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { computeRackMetrics } from '../design/metrics';
import { bomToCsv } from '../bom/csv';
import { lineTotalW } from '../bom/types';
import { newLayout } from '../layout/factory';
import { buildDcBom, buildDcBomGroups, computeDcMetrics } from '../layout/metrics';
import { DcSummaryPanel } from '../../features/layout/dc-summary-panel';

describe('DC Layout BOM multi-design vendor item and SI-may-adjust preservation', () => {
  const mspnDef: PropertyDef = {
    id: 'mspn',
    name: 'MSPN',
    type: 'text',
    appliesTo: ['rack', 'device', 'optic', 'cable'],
    showInBom: true,
  };

  const rackRittal: ItemVariant = {
    id: 'rack-rittal-48u',
    name: 'Rittal TS IT 48U',
    target: 'rack',
    itemId: 'network-48ru-600',
    vendor: 'Rittal',
    model: 'TS-IT-48U',
    properties: { mspn: 'M-RITTAL-48' },
  };

  const swArista: ItemVariant = {
    id: 'sw-arista-7060x6',
    name: 'Arista 7060X6-64PE',
    target: 'device',
    itemId: 'switch-64x800g-osfp',
    vendor: 'Arista',
    model: '7060X6-64PE',
    properties: { mspn: 'M-ARISTA-64' },
    specs: { typicalW: 1900, maxW: 2400 },
  };

  const swNvidia: ItemVariant = {
    id: 'sw-nvidia-sn5600',
    name: 'NVIDIA SN5600',
    target: 'device',
    itemId: 'switch-64x800g-osfp',
    vendor: 'NVIDIA',
    model: 'SN5600',
    properties: { mspn: 'M-NVDA-5600' },
    specs: { typicalW: 2300, maxW: 2800 },
  };

  const optInnolight: ItemVariant = {
    id: 'opt-inno-2dr4',
    name: 'InnoLight T-OS800-2DR4',
    target: 'optic',
    itemId: 'osfp-800g-2xdr4-ihs',
    vendor: 'InnoLight',
    model: 'T-OS800-2DR4',
    properties: { mspn: 'M-INNO-2DR4' },
    specs: { typicalW: 16 },
  };

  const optFinisar: ItemVariant = {
    id: 'opt-fin-2dr4',
    name: 'Finisar FTCE-800G-2DR4',
    target: 'optic',
    itemId: 'osfp-800g-2xdr4-ihs',
    vendor: 'Finisar',
    model: 'FTCE-800G-2DR4',
    properties: { mspn: 'M-FIN-2DR4' },
    specs: { typicalW: 14 },
  };

  const aecCredo: ItemVariant = {
    id: 'aec-credo-18w',
    name: 'Credo AEC 800G',
    target: 'cable',
    itemId: 'aec-800g',
    vendor: 'Credo',
    model: 'CAC800-18W',
    properties: { mspn: 'M-CREDO-AEC' },
    specs: { typicalW: 18 },
  };

  const aecAmphenol: ItemVariant = {
    id: 'aec-amphenol-12w',
    name: 'Amphenol AEC 800G',
    target: 'cable',
    itemId: 'aec-800g',
    vendor: 'Amphenol',
    model: 'AMP800-12W',
    properties: { mspn: 'M-AMPH-AEC' },
    specs: { typicalW: 12 },
  };

  const baseProject = emptyProject();
  const lib = new Library(SHIPPED_CATALOG, {
    ...baseProject,
    variants: [rackRittal, swArista, swNvidia, optInnolight, optFinisar, aecCredo, aecAmphenol],
  });

  it('preserves distinct vendor SKUs, MSPN properties, SI may adjust, and power across Backend/Frontend Leaf Racks regardless of tile order', () => {
    const blrk = newDesign('blrk', 'Backend Leaf Rack', 'network-48ru-600');
    blrk.abbr = 'BLRK';
    blrk.placements.push({
      ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 24, face: 'front' }),
      breakoutProfileId: 'all-2x400g',
    });
    blrk.bomItems = {
      'switch-64x800g-osfp': swArista.id,
      'osfp-800g-2xdr4-ihs': optInnolight.id,
    };
    blrk.bomSiAdjustable = {
      'switch-64x800g-osfp': true,
    };

    const flrk = newDesign('flrk', 'Frontend Leaf Rack', 'network-48ru-600');
    flrk.abbr = 'FLRK';
    flrk.placements.push({
      ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 24, face: 'front' }),
      breakoutProfileId: 'all-2x400g',
    });
    flrk.bomItems = {
      'switch-64x800g-osfp': swNvidia.id,
      'osfp-800g-2xdr4-ihs': optFinisar.id,
    };

    expect(computeRackMetrics(lib, blrk).typicalW).toBe(1900 + 64 * 16); // 2924 W
    expect(computeRackMetrics(lib, flrk).typicalW).toBe(2300 + 64 * 14); // 3196 W

    const designs = (id: string) => (id === blrk.id ? blrk : id === flrk.id ? flrk : undefined);
    const makeLayout = (firstId: string, secondId: string) => ({
      ...newLayout('dc-leaf', 'New DC layout'),
      rows: [{ id: 'r1', name: 'Row 1', tileCount: 20, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 400, frontFacing: 'east' as const }],
      sequence: ['r1'],
      assignments: [
        { id: 'a1', rowId: 'r1', startTile: 0, designId: firstId, label: 'T1' },
        { id: 'a2', rowId: 'r1', startTile: 1, designId: secondId, label: 'T2' },
      ],
    });

    const flrkFirst = makeLayout(flrk.id, blrk.id);
    const blrkFirst = makeLayout(blrk.id, flrk.id);

    const metricsFlrkFirst = computeDcMetrics(lib, designs, flrkFirst);
    const metricsBlrkFirst = computeDcMetrics(lib, designs, blrkFirst);
    expect(metricsFlrkFirst.typicalW).toBe(6120);
    expect(metricsBlrkFirst.typicalW).toBe(6120);

    const bomFlrkFirst = buildDcBom(lib, designs, flrkFirst);
    const bomBlrkFirst = buildDcBom(lib, designs, blrkFirst);

    // Order-independent BOM lines and unique React row keys
    expect(bomFlrkFirst).toEqual(bomBlrkFirst);
    expect(new Set(bomFlrkFirst.map((l) => l.key)).size).toBe(bomFlrkFirst.length);
    expect(bomFlrkFirst.reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(6120);

    const inRack = buildDcBomGroups(lib, designs, flrkFirst).inRack;
    expect(
      inRack.map((l) => ({
        item: l.item,
        vendorModel: l.vendorModel,
        mspn: l.properties?.mspn,
        qty: l.qty,
        siAdjustable: !!l.siAdjustable,
        unitW: l.unitW,
        totalW: lineTotalW(l),
      })),
    ).toEqual([
      {
        item: 'Network Rack 48RU',
        vendorModel: 'Generic Network Rack 48RU',
        mspn: undefined,
        qty: 2,
        siAdjustable: false,
        unitW: 0,
        totalW: 0,
      },
      {
        item: '64x800G OSFP Switch (2PSU)',
        vendorModel: 'Arista 7060X6-64PE',
        mspn: 'M-ARISTA-64',
        qty: 1,
        siAdjustable: true,
        unitW: 1900,
        totalW: 1900,
      },
      {
        item: '64x800G OSFP Switch (2PSU)',
        vendorModel: 'NVIDIA SN5600',
        mspn: 'M-NVDA-5600',
        qty: 1,
        siAdjustable: false,
        unitW: 2300,
        totalW: 2300,
      },
      {
        item: '800G OSFP 2xDR4+ IHS',
        vendorModel: 'Finisar FTCE-800G-2DR4',
        mspn: 'M-FIN-2DR4',
        qty: 64,
        siAdjustable: false,
        unitW: 14,
        totalW: 896,
      },
      {
        item: '800G OSFP 2xDR4+ IHS',
        vendorModel: 'InnoLight T-OS800-2DR4',
        mspn: 'M-INNO-2DR4',
        qty: 64,
        siAdjustable: false,
        unitW: 16,
        totalW: 1024,
      },
    ]);

    const csv = bomToCsv(bomFlrkFirst, [mspnDef]);
    expect(csv).toContain('64x800G OSFP Switch (2PSU),Switch,Arista 7060X6-64PE,M-ARISTA-64,1,Yes,1900,1900,SW1');
    expect(csv).toContain('64x800G OSFP Switch (2PSU),Switch,NVIDIA SN5600,M-NVDA-5600,1,,2300,2300,SW1');
    expect(csv).toContain('800G OSFP 2xDR4+ IHS,Optic,InnoLight T-OS800-2DR4,M-INNO-2DR4,64,,16,1024,');
    expect(csv).toContain('800G OSFP 2xDR4+ IHS,Optic,Finisar FTCE-800G-2DR4,M-FIN-2DR4,64,,14,896,');

    // DcSummaryPanel renders all 4 distinct vendor models and 6.12 kW without duplicate React keys.
    const html = renderToStaticMarkup(createElement(DcSummaryPanel, { lib, designs, layout: flrkFirst }));
    expect(html).toContain('Arista 7060X6-64PE');
    expect(html).toContain('NVIDIA SN5600');
    expect(html).toContain('InnoLight T-OS800-2DR4');
    expect(html).toContain('Finisar FTCE-800G-2DR4');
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
      'network-48ru-600': rackRittal.id,
      'aec-800g': aecCredo.id,
      'aec-800g@2': aecCredo.id,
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
      // Leave rack frame Generic on Rack B while Rack A picks Rittal
      'aec-800g': aecAmphenol.id,
      'aec-800g@2': aecCredo.id, // Same SKU as Rack A on `aec-800g@2`, but `siAdjustable` is false!
    };

    const designs = (id: string) => (id === dA.id ? dA : id === dB.id ? dB : undefined);
    const layout = {
      ...newLayout('dc2', 'Hall 2'),
      rows: [{ id: 'r1', name: 'Row 1', tileCount: 8, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 200, frontFacing: 'east' as const }],
      sequence: ['r1'],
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

    // Rack frames: 1x Generic + 1x Rittal TS-IT-48U
    expect(bom.filter((l) => l.kind === 'rack').map((l) => [l.vendorModel, l.qty, l.properties?.mspn])).toEqual([
      ['Generic Network Rack 48RU', 1, undefined],
      ['Rittal TS-IT-48U', 1, 'M-RITTAL-48'],
    ]);

    // Port-attached AECs: each switch had 64 ports minus 1 cross-wired port = 63 legs on each distinct SKU (12 W/end vs 18 W/end)
    expect(
      bom
        .filter((l) => l.notes.includes('port-attached'))
        .map((l) => [l.vendorModel, l.qty, l.unitW, lineTotalW(l)]),
    ).toEqual([
      ['Amphenol AMP800-12W', 63, 12, 756],
      ['Credo CAC800-18W', 63, 18, 1134],
    ]);

    // In-rack 2m AEC cables: same Credo SKU, separated because Rack A has SI may adjust = true (qty 2) and Rack B has false (qty 3)
    expect(
      bom
        .filter((l) => l.item === '800G OSFP AEC 2 m')
        .map((l) => [l.vendorModel, l.qty, !!l.siAdjustable, l.unitW]),
    ).toEqual([
      ['Credo CAC800-18W', 2, true, 36],
      ['Credo CAC800-18W', 3, false, 36],
    ]);
  });
});
