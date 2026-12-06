import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import type { CableMedia } from '../optics/types';
import type { ItemVariant } from '../items/types';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { toggleCrossRack } from '../design/cross-rack';
import { computeRackMetrics } from '../design/metrics';
import type { RackDesign } from '../design/types';
import { BomBuilder } from '../bom/bom-builder';
import { buildRackBom } from '../bom/rack-bom';
import { buildRackBomTree, treeLines } from '../bom/rack-bom-tree';
import { bomToCsv } from '../bom/csv';
import { lineTotalW } from '../bom/types';
import { newLayout, withColo } from '../layout/factory';
import { addRowAfter } from '../layout/insert';
import { assignTiles } from '../layout/assign';
import { planCrossCables } from '../layout/cross-cables';
import { buildDcBom, buildDcBomGroups, computeDcMetrics } from '../layout/metrics';
import type { DcLayout } from '../layout/types';
import { DcSummaryPanel } from '../../features/layout/dc-summary-panel';

const breakoutAec4x100: CableMedia = {
  schema: 'dc-lab/cable@1',
  id: 'vendora-400g-4x100g-aec',
  name: 'VendorA 400G 4x100G AEC',
  type: 'aec',
  mapping: 'straight',
  color: '#8b5cf6',
  speedGbps: 400,
  powerWPerEnd: 10,
  ends: {
    a: { connector: 'QSFP-DD', count: 1 },
    b: { connector: 'QSFP28', count: 4 },
  },
};

const skuVendorA12W: ItemVariant = {
  id: 'sku-vendora-12w',
  name: 'VendorA 400G-4x100G-12W',
  target: 'cable',
  itemId: breakoutAec4x100.id,
  vendor: 'VendorA',
  model: 'AEC-4x100G-12W',
  specs: { typicalW: 12 },
};

const skuVendorB8W: ItemVariant = {
  id: 'sku-vendorb-8w',
  name: 'VendorB 400G-4x100G-8W',
  target: 'cable',
  itemId: breakoutAec4x100.id,
  vendor: 'VendorB',
  model: 'AEC-4x100G-8W',
  specs: { typicalW: 8 },
};

const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, {
  ...emptyProject(),
  cableMedia: [breakoutAec4x100],
  variants: [skuVendorA12W, skuVendorB8W],
});

function buildClusterDesigns(selectCableOnSwitch = false): {
  switchRack: RackDesign;
  serverRack: RackDesign;
  designs: (id: string) => RackDesign | undefined;
} {
  const switchRack = newDesign('switch-rack', 'Switch Rack', 'network-42ru-600', 'SW');
  switchRack.placements.push({
    ...newPlacement('sw1', 'switch-32x400g-qsfpdd', 'SW1', { kind: 'rack', position: 42, face: 'front' }),
    groupSettings: { qsfpdd: { mode: '4x100G', reach: '' } },
    ...(selectCableOnSwitch
      ? { portSettings: { 'qsfpdd/1': { mode: '4x100G', reach: 'AEC', cableId: breakoutAec4x100.id } } }
      : {}),
  });
  switchRack.crossRack = toggleCrossRack(
    switchRack,
    [{ placementId: 'sw1', portRef: 'qsfpdd/1' }],
    lib,
  ).crossRack;

  const serverRack = newDesign('server-rack', 'Server Rack', 'network-42ru-600', 'SRV');
  for (let i = 1; i <= 5; i++) {
    serverRack.placements.push({
      ...newPlacement(`srv${i}`, 'server-2u-2s', `SRV${i}`, {
        kind: 'rack',
        position: (i - 1) * 2 + 1,
        face: 'front',
      }),
      groupSettings: { qsfp28: { reach: 'AEC', cableId: breakoutAec4x100.id } },
    });
  }
  serverRack.crossRack = toggleCrossRack(
    serverRack,
    [1, 2, 3, 4, 5].map((i) => ({ placementId: `srv${i}`, portRef: 'qsfp28/1' })),
    lib,
  ).crossRack;

  const designs = (id: string) =>
    id === switchRack.id ? switchRack : id === serverRack.id ? serverRack : undefined;
  return { switchRack, serverRack, designs };
}

function buildClusterHall(designs: (id: string) => RackDesign | undefined): {
  layout: DcLayout;
  rowId: string;
  swRackId: string;
  srvRack1Id: string;
  srvRack2Id: string;
} {
  const r1 = addRowAfter(newLayout('cluster-hall', 'Cluster Hall'));
  let layout: DcLayout = withColo(r1.layout, {
    rows: r1.layout.colos[0]!.rows.map((r) => ({ ...r, tileCount: 3, powerBudgetKw: 400 })),
  });
  layout = assignTiles(lib, designs, layout, [{ rowId: r1.id, tile: 0 }], 'switch-rack').layout;
  layout = assignTiles(
    lib,
    designs,
    layout,
    [
      { rowId: r1.id, tile: 1 },
      { rowId: r1.id, tile: 2 },
    ],
    'server-rack',
  ).layout;

  const [swRack, srvRack1, srvRack2] = layout.assignments;
  return {
    layout,
    rowId: r1.id,
    swRackId: swRack!.id,
    srvRack1Id: srvRack1!.id,
    srvRack2Id: srvRack2!.id,
  };
}

describe('Breakout port-attached cable (`portcable:*`) DC BOM quantities and active watts', () => {
  it('aggregates fractional breakout cable usage across racks before Math.ceil and keeps DC BOM Total W 1:1 with Row summary before and after cross-rack cabling', () => {
    const { serverRack, designs } = buildClusterDesigns(false);
    const { layout, swRackId, srvRack2Id } = buildClusterHall(designs);

    // Single `Server Rack`: 5x 100G server plugs -> ceil(5 / 4) = 2 cables, 50 W total (`unitW = 25`)
    const singleSrvBom = buildRackBom(lib, serverRack);
    const singleSrvCable = singleSrvBom.find((l) => l.key === `portcable:${breakoutAec4x100.id}`)!;
    expect(singleSrvCable).toMatchObject({ qty: 2, unitW: 25 });
    expect(lineTotalW(singleSrvCable)).toBe(50);
    expect(computeRackMetrics(lib, serverRack).typicalW).toBe(50);

    // Step 6 (before cross-rack cabling): 2x `Server Rack` = 10x 100G server plugs -> 10 / 4 = 2.5 -> Qty 3 (never 4!), Total W = 100 W
    const preMetrics = computeDcMetrics(lib, designs, layout);
    expect(preMetrics.typicalW).toBe(100);
    expect(preMetrics.rows[0]!.typicalW).toBe(100);

    const preBom = buildDcBom(lib, designs, layout);
    const prePortCable = preBom.find((l) => l.key === `portcable:${breakoutAec4x100.id}`)!;
    expect(prePortCable.qty).toBe(3);
    expect(prePortCable.unitW).toBe(33.33);
    expect(lineTotalW(prePortCable)).toBe(100);
    expect(preBom.reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(preMetrics.typicalW);
    expect(bomToCsv(preBom)).toContain(
      'VendorA 400G 4x100G AEC,Cable,Generic VendorA 400G 4x100G AEC,3,,33.33,100,port-attached',
    );

    const preSummaryHtml = renderToStaticMarkup(
      <DcSummaryPanel lib={lib} designs={designs} layout={layout} />,
    );
    expect(preSummaryHtml).toContain('100 W / 400.00 kW');
    expect(preSummaryHtml).toContain('>3<');
    expect(preSummaryHtml).toContain('>100 W<');

    // Step 7–8 (after wiring `Row1-01 SW1 qsfpdd/1` <-> `Row1-03 SRV1..SRV4 qsfp28/1` with 1x `VendorA 400G 4x100G AEC`):
    const planned = planCrossCables(
      lib,
      designs,
      layout,
      [{ assignmentId: swRackId, placementId: 'sw1', portRef: 'qsfpdd/1' }],
      [1, 2, 3, 4].map((i) => ({ assignmentId: srvRack2Id, placementId: `srv${i}`, portRef: 'qsfp28/1' })),
      breakoutAec4x100.id,
    );
    expect(planned.error).toBeUndefined();

    const wiredLayout: DcLayout = {
      ...layout,
      crossCables: [{ id: 'xc-1', ...planned.cables[0]! }],
    };

    const postMetrics = computeDcMetrics(lib, designs, wiredLayout);
    // 10 W switch plug + 40 W across 4 wired server plugs + 60 W across 6 remaining unwired server plugs = 110 W
    expect(postMetrics.typicalW).toBe(110);
    expect(postMetrics.rows[0]!.typicalW).toBe(110);

    const postGroups = buildDcBomGroups(lib, designs, wiredLayout);
    const inRackCable = postGroups.inRack.find((l) => l.key === `portcable:${breakoutAec4x100.id}`)!;
    // 6 remaining 100G server plugs -> ceil(6 / 4) = 2 cables (not 3!), Unit W = 30 (not stale 25!), Total W = 60 W (not 75 W!)
    expect(inRackCable).toMatchObject({
      qty: 2,
      unitW: 30,
    });
    expect(lineTotalW(inRackCable)).toBe(60);

    const crossCable = postGroups.dc.crossRack[0]!;
    expect(crossCable).toMatchObject({
      item: 'VendorA 400G 4x100G AEC 6 m',
      qty: 1,
      unitW: 50,
    });
    expect(lineTotalW(crossCable)).toBe(50);

    const postBom = buildDcBom(lib, designs, wiredLayout);
    // Total BOM watts = 60 W + 50 W = 110 W === Row summary 110 W (zero 15 W discrepancy!)
    expect(postBom.reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(postMetrics.typicalW);

    const postCsv = bomToCsv(postBom);
    expect(postCsv).toContain(
      'VendorA 400G 4x100G AEC,Cable,Generic VendorA 400G 4x100G AEC,2,,30,60,port-attached',
    );
    expect(postCsv).toContain(
      'VendorA 400G 4x100G AEC 6 m,Cable,Generic VendorA 400G 4x100G AEC,1,,50,50,cross-rack',
    );

    const postSummaryHtml = renderToStaticMarkup(
      <DcSummaryPanel lib={lib} designs={designs} layout={wiredLayout} />,
    );
    expect(postSummaryHtml).toContain('110 W / 400.00 kW');
    expect(postSummaryHtml).toContain('>60 W<');
    expect(postSummaryHtml).toContain('>50 W<');
  });

  it('pairs trunk and breakout ends without double-billing Qty or reusing one design unitW when selected on both Switch Rack and Server Rack', () => {
    const { switchRack, serverRack, designs } = buildClusterDesigns(true);
    const { layout, swRackId, srvRack2Id } = buildClusterHall(designs);

    // Before cross-rack cabling: `SW1 qsfpdd/1` has 1 trunk plug (10 W) and 2x `Server Rack` has 10 breakout plugs (100 W):
    // `max(1 / 1, 10 / 4) = 2.5 -> Qty = 3` (not 5 or 4!), `Total W = 110 W` (not 125 W or 50 W!), independent of rack design ID / tile order!
    const metrics = computeDcMetrics(lib, designs, layout);
    expect(metrics.typicalW).toBe(110);

    const bom = buildDcBom(lib, designs, layout);
    const portCable = bom.find((l) => l.key === `portcable:${breakoutAec4x100.id}`)!;
    expect(portCable.qty).toBe(3);
    expect(portCable.unitW).toBe(36.67);
    expect(lineTotalW(portCable)).toBe(110);
    expect(bom.reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(metrics.typicalW);

    // Reverse design IDs so `server-rack` sorts before `zz-switch-rack`: identical result!
    const swLast: RackDesign = { ...switchRack, id: 'zz-switch-rack' };
    const designsRev = (id: string) =>
      id === swLast.id ? swLast : id === serverRack.id ? serverRack : undefined;
    const layoutRev: DcLayout = {
      ...layout,
      assignments: layout.assignments.map((a) =>
        a.designId === switchRack.id ? { ...a, designId: swLast.id } : a,
      ),
    };
    expect(buildDcBom(lib, designsRev, layoutRev)).toEqual(bom);

    // After wiring `SW1 qsfpdd/1` <-> `Row1-03 SRV1..SRV4`: both the 1 switch trunk plug and 4 server breakout plugs are deducted,
    // leaving 0 trunk plugs + 6 server plugs -> Qty = 2, Unit W = 30, Total W = 60 W (+ 50 W cross-rack = 110 W)!
    const planned = planCrossCables(
      lib,
      designs,
      layout,
      [{ assignmentId: swRackId, placementId: 'sw1', portRef: 'qsfpdd/1' }],
      [1, 2, 3, 4].map((i) => ({ assignmentId: srvRack2Id, placementId: `srv${i}`, portRef: 'qsfp28/1' })),
      breakoutAec4x100.id,
    );
    const wiredLayout: DcLayout = {
      ...layout,
      crossCables: [{ id: 'xc-1', ...planned.cables[0]! }],
    };
    const wiredBom = buildDcBom(lib, designs, wiredLayout);
    const wiredPortCable = wiredBom.find((l) => l.key === `portcable:${breakoutAec4x100.id}`)!;
    expect(wiredPortCable).toMatchObject({ qty: 2, unitW: 30 });
    expect(lineTotalW(wiredPortCable)).toBe(60);
    expect(wiredBom.reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(
      computeDcMetrics(lib, designs, wiredLayout).typicalW,
    );

    // Single-rack `buildRackBom` with both `SW1` (1 trunk plug) and `SRV1..SRV4` (4 breakout plugs) unwired in the same rack:
    // `max(1 / 1, 4 / 4) = 1` cable (not 2!), `50 W` total!
    const combinedRack = newDesign('combined', 'Combined Rack', 'network-42ru-600');
    combinedRack.placements.push(
      {
        ...newPlacement('sw1', 'switch-32x400g-qsfpdd', 'SW1', { kind: 'rack', position: 42, face: 'front' }),
        portSettings: { 'qsfpdd/1': { mode: '4x100G', reach: 'AEC', cableId: breakoutAec4x100.id } },
      },
      ...[1, 2, 3, 4].map((i) => ({
        ...newPlacement(`srv${i}`, 'server-2u-2s', `SRV${i}`, {
          kind: 'rack' as const,
          position: (i - 1) * 2 + 1,
          face: 'front' as const,
        }),
        groupSettings: { qsfp28: { reach: 'AEC', cableId: breakoutAec4x100.id } },
      })),
    );
    const combinedBom = buildRackBom(lib, combinedRack);
    const combinedCable = combinedBom.find((l) => l.key === `portcable:${breakoutAec4x100.id}`)!;
    expect(combinedCable).toMatchObject({ qty: 1, unitW: 50 });
    expect(lineTotalW(combinedCable)).toBe(50);
    const combinedTreeLines = treeLines(buildRackBomTree(lib, combinedRack));
    expect(
      combinedTreeLines
        .filter((l) => l.itemTypeId === breakoutAec4x100.id)
        .map((l) => ({ key: l.key, qty: l.qty, unitW: l.unitW, totalW: lineTotalW(l) })),
    ).toEqual([{ key: `portcable:${breakoutAec4x100.id}`, qty: 1, unitW: 50, totalW: 50 }]);
    const treeCableSumW = combinedTreeLines.reduce((sum, l) => sum + lineTotalW(l), 0);
    expect(treeCableSumW).toBe(50);
  });

  it('keeps distinct vendor SKUs separate while conserving exact watts in buildDcBom and BomBuilder', () => {
    const { serverRack } = buildClusterDesigns(false);
    const srvA: RackDesign = {
      ...serverRack,
      id: 'srv-a',
      bomItems: { [breakoutAec4x100.id]: skuVendorA12W.id },
    };
    const srvB: RackDesign = {
      ...serverRack,
      id: 'srv-b',
      bomItems: { [breakoutAec4x100.id]: skuVendorB8W.id },
    };
    const designs = (id: string) => (id === srvA.id ? srvA : id === srvB.id ? srvB : undefined);

    const r1 = addRowAfter(newLayout('sku-hall', 'SKU Hall'));
    let layout: DcLayout = withColo(r1.layout, {
      rows: r1.layout.colos[0]!.rows.map((r) => ({ ...r, tileCount: 2 })),
    });
    layout = assignTiles(lib, designs, layout, [{ rowId: r1.id, tile: 0 }], srvA.id).layout;
    layout = assignTiles(lib, designs, layout, [{ rowId: r1.id, tile: 1 }], srvB.id).layout;

    const metrics = computeDcMetrics(lib, designs, layout);
    // 5 * 12 W + 5 * 8 W = 60 + 40 = 100 W
    expect(metrics.typicalW).toBe(100);
    const dcBom = buildDcBom(lib, designs, layout);
    expect(dcBom.reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(100);
    expect(
      dcBom
        .filter((l) => l.notes.includes('port-attached'))
        .map((l) => [l.vendorModel, l.qty, l.unitW, lineTotalW(l)]),
    ).toEqual([
      ['VendorA AEC-4x100G-12W', 2, 30, 60],
      ['VendorB AEC-4x100G-8W', 2, 20, 40],
    ]);

    // Direct BomBuilder check when merging lines with different unitW / totalW:
    const builder = new BomBuilder();
    builder.add({
      key: 'k1',
      kind: 'cable',
      item: 'Breakout Cable',
      category: 'Cable',
      vendorModel: 'Generic',
      qty: 1,
      unitW: 10,
      notes: [],
    });
    builder.add({
      key: 'k1',
      kind: 'cable',
      item: 'Breakout Cable',
      category: 'Cable',
      vendorModel: 'Generic',
      qty: 2,
      unitW: 33.33,
      totalW: 66.67,
      notes: [],
    });
    const merged = builder.build()[0]!;
    expect(merged.qty).toBe(3);
    expect(lineTotalW(merged)).toBeCloseTo(76.67, 5);
  });
});
