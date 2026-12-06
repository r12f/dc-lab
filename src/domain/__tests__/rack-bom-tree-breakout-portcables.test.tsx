import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import type { CableMedia } from '../optics/types';
import type { ItemVariant } from '../items/types';
import type { PropertyDef } from '../properties/types';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { computeRackMetrics } from '../design/metrics';
import type { RackDesign } from '../design/types';
import { buildRackBom } from '../bom/rack-bom';
import { buildRackBomTree, treeLines } from '../bom/rack-bom-tree';
import { bomTreeToCsv } from '../bom/csv';
import { lineTotalW } from '../bom/types';
import { newLayout } from '../layout/factory';
import { addRowAfter } from '../layout/insert';
import { assignTiles } from '../layout/assign';
import { buildDcBom, computeDcMetrics } from '../layout/metrics';
import { RackSummaryPanel } from '../../features/designer/rack-summary-panel';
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

const symShuffleAec2x2: CableMedia = {
  schema: 'dc-lab/cable@1',
  id: 'vendora-1600g-2x800g-aec',
  name: 'VendorA 1.6T 2x800G OSFP AEC',
  type: 'aec',
  mapping: 'straight',
  color: '#0ea5e9',
  speedGbps: 1600,
  powerWPerEnd: 9,
  ends: {
    a: { connector: 'OSFP', count: 2 },
    b: { connector: 'OSFP', count: 2 },
  },
};

const skuBreakout12W: ItemVariant = {
  id: 'sku-breakout-12w',
  name: 'VendorB 400G-4x100G-12W',
  target: 'cable',
  itemId: breakoutAec4x100.id,
  vendor: 'VendorB',
  model: 'AEC-400G-4X100-12W',
  specs: { typicalW: 12 },
  properties: { sku: 'PN-AEC-4X100' },
};

const skuPropDef: PropertyDef = {
  id: 'sku',
  name: 'SKU',
  type: 'text',
  appliesTo: ['cable'],
  showInBom: true,
};

const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, {
  ...emptyProject(),
  cableMedia: [breakoutAec4x100, symShuffleAec2x2],
  variants: [skuBreakout12W],
});

function assertBomTreeMatchesFlatAndMetrics(l: Library, design: RackDesign): void {
  const flat = buildRackBom(l, design);
  const tree = buildRackBomTree(l, design)!;
  const lines = treeLines(tree);
  const metrics = computeRackMetrics(l, design);

  for (const kind of ['rack', 'device', 'optic', 'cable'] as const) {
    const flatQty = flat.filter((x) => x.kind === kind).reduce((s, x) => s + x.qty, 0);
    const treeQty = lines.filter((x) => x.kind === kind).reduce((s, x) => s + x.qty, 0);
    expect(treeQty, `qty parity for kind=${kind}`).toBe(flatQty);
  }

  const flatW = flat.reduce((s, x) => s + lineTotalW(x), 0);
  const treeW = lines.reduce((s, x) => s + lineTotalW(x), 0);
  expect(treeW).toBe(flatW);
  expect(treeW).toBe(metrics.typicalW);
}

describe('Rack Designer BOM tree and CSV pairing & aggregation for breakout port-attached cables', () => {
  it('bills 1 assembly (50 W) instead of 3 when 1x QSFP-DD trunk and 4x QSFP28 breakout plugs span switch and heterogeneous server rows, matching DC BOM', () => {
    const podRack = newDesign('pod-rack', 'Pod Rack', 'network-42ru-600', 'APR');
    podRack.placements.push(
      newPlacement('pdu1', 'pdu-vertical-3ph', 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
      {
        ...newPlacement('sw1', 'switch-32x400g-qsfpdd', 'SW1', { kind: 'rack', position: 41, face: 'front' }),
        portSettings: {
          'qsfpdd/1': { mode: '4x100G', reach: 'AEC', cableId: breakoutAec4x100.id },
        },
      },
      {
        ...newPlacement('srv1', 'gpu-server-8ru-4x800g', 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
        groupSettings: {
          ibmgmt: { reach: 'AEC', cableId: breakoutAec4x100.id },
        },
      },
      {
        ...newPlacement('srv2', 'server-2u-2s', 'SRV2', { kind: 'rack', position: 9, face: 'front' }),
        groupSettings: {
          qsfp28: { reach: 'AEC', cableId: breakoutAec4x100.id },
        },
      },
      {
        ...newPlacement('srv3', 'server-2u-2s', 'SRV3', { kind: 'rack', position: 11, face: 'front' }),
        groupSettings: {
          qsfp28: { reach: 'AEC', cableId: breakoutAec4x100.id },
        },
      },
    );

    const metrics = computeRackMetrics(lib, podRack);
    // 8500 W GPU server + (1 trunk + 4 breakout = 5 plugs * 10 W) = 8550 W (8.55 kW)
    expect(metrics.typicalW).toBe(8550);
    expect(metrics.warnings).toEqual([]);

    assertBomTreeMatchesFlatAndMetrics(lib, podRack);

    const tree = buildRackBomTree(lib, podRack)!;
    const cableNodes = treeLines(tree).filter((l) => l.itemTypeId === breakoutAec4x100.id);
    expect(cableNodes).toHaveLength(1);
    expect(cableNodes[0]).toMatchObject({
      key: `portcable:${breakoutAec4x100.id}`,
      qty: 1,
      unitW: 50,
      notes: ['port-attached'],
      pickKey: breakoutAec4x100.id,
      siKey: breakoutAec4x100.id,
    });
    expect(lineTotalW(cableNodes[0]!)).toBe(50);

    // Consolidated under the Level-1 `Port-attached cables` group (never duplicated as Level-3 children of SW1/SRV1/SRV2-3)
    const portCablesGroup = tree.children.find((n) => n.key === 'port-cables');
    expect(portCablesGroup?.label).toBe('Port-attached cables');
    expect(portCablesGroup?.children.map((c) => [c.label, c.line?.qty, lineTotalW(c.line!)])).toEqual([
      ['VendorA 400G 4x100G AEC', 1, 50],
    ]);

    const csv = bomTreeToCsv(tree);
    expect(csv.split('\n')).toEqual([
      'Level,Item,Category,Vendor / Model (PN),Qty,SI may adjust,Unit W,Total W,Notes',
      '0,Pod Rack,,,,,,,',
      '1,Network Rack 42RU,Network rack,Generic Network Rack 42RU,1,,0,0,',
      '2,2U Server,Server,Generic 2U Server,2,,0,0,SRV2 SRV3',
      '2,32x400G QSFP-DD Switch,Switch,Generic 32x400G QSFP-DD Switch,1,,0,0,SW1',
      '2,8RU 8-GPU Server (4x800G OSFP),Server,Generic 8RU 8-GPU Server (4x800G OSFP),1,,8500,8500,SRV1',
      '1,PDU bay L,,,,,,,',
      '2,0U 3-Phase PDU 34.6kW 415V 60A,PDU,Generic 0U 3-Phase PDU 34.6kW 415V 60A,1,,0,0,PDU1',
      '1,PDU bay R,,,,,,,',
      '1,Port-attached cables,,,,,,,',
      '2,VendorA 400G 4x100G AEC,Cable,Generic VendorA 400G 4x100G AEC,1,,50,50,port-attached',
    ]);

    // RackSummaryPanel (`designer.right.bom-metrics`) renders Qty 1, 50 W, interactive SKU <select> & SI checkbox
    const rackHtml = renderToStaticMarkup(
      <RackSummaryPanel lib={lib} design={podRack} onPick={() => {}} onSiAdjustable={() => {}} />,
    );
    expect(rackHtml).toContain('8.55 kW');
    expect(rackHtml).toContain('Port-attached cables');
    expect(rackHtml).toContain('VendorA 400G 4x100G AEC');
    expect(rackHtml).toContain('>50 W<');
    expect(rackHtml).toContain('VendorB AEC-400G-4X100-12W');

    // Matches 1x placed Pod Rack in DC Layout (`layout.right.bom-metrics`)
    const r1 = addRowAfter(newLayout('hall-1', 'Pod Hall'));
    const layout = assignTiles(
      lib,
      (id) => (id === podRack.id ? podRack : undefined),
      r1.layout,
      [{ rowId: r1.id, tile: 0 }],
      podRack.id,
    ).layout;
    const dcBom = buildDcBom(lib, (id) => (id === podRack.id ? podRack : undefined), layout);
    const dcCable = dcBom.find((l) => l.key === `portcable:${breakoutAec4x100.id}`)!;
    expect(dcCable).toMatchObject({ qty: 1, unitW: 50 });
    expect(lineTotalW(dcCable)).toBe(50);
    expect(computeDcMetrics(lib, (id) => (id === podRack.id ? podRack : undefined), layout).typicalW).toBe(8550);
    const dcHtml = renderToStaticMarkup(
      <DcSummaryPanel lib={lib} designs={(id) => (id === podRack.id ? podRack : undefined)} layout={layout} />,
    );
    expect(dcHtml).toContain('8.55 kW');
    expect(dcHtml).toContain('>50 W<');
  });

  it('pairs 2-endpoint partial breakouts, pools heterogeneous B-end-only server rows, pools symmetric 2x2 cables, and preserves SKU/SI/in-rack deductions', () => {
    // 1. Two endpoints only (1 trunk plug on SW1 + 1 breakout plug on SRV2) -> Qty 1, 20 W (not Qty 2)
    const twoEndRack = newDesign('two-end', 'Two Endpoint Rack', 'network-42ru-600');
    twoEndRack.placements.push(
      {
        ...newPlacement('sw1', 'switch-32x400g-qsfpdd', 'SW1', { kind: 'rack', position: 41, face: 'front' }),
        portSettings: { 'qsfpdd/1': { mode: '4x100G', reach: 'AEC', cableId: breakoutAec4x100.id } },
      },
      {
        ...newPlacement('srv1', 'server-2u-2s', 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
        groupSettings: { qsfp28: { reach: 'AEC', cableId: breakoutAec4x100.id } },
      },
    );
    assertBomTreeMatchesFlatAndMetrics(lib, twoEndRack);
    const twoEndCable = treeLines(buildRackBomTree(lib, twoEndRack)).find(
      (l) => l.itemTypeId === breakoutAec4x100.id,
    )!;
    expect(twoEndCable).toMatchObject({ qty: 1, unitW: 20 });
    expect(lineTotalW(twoEndCable)).toBe(20);

    // 2. Heterogeneous B-end-only server rows without switch (2 plugs on 8RU GPU + 2 plugs on 2x 2U Server) -> Qty 1, 40 W (not Qty 2)
    const serversOnlyRack = newDesign('srv-only', 'Heterogeneous Server Rack', 'network-42ru-600');
    serversOnlyRack.placements.push(
      {
        ...newPlacement('srv1', 'gpu-server-8ru-4x800g', 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
        groupSettings: { ibmgmt: { reach: 'AEC', cableId: breakoutAec4x100.id } },
      },
      {
        ...newPlacement('srv2', 'server-2u-2s', 'SRV2', { kind: 'rack', position: 9, face: 'front' }),
        groupSettings: { qsfp28: { reach: 'AEC', cableId: breakoutAec4x100.id } },
      },
      {
        ...newPlacement('srv3', 'server-2u-2s', 'SRV3', { kind: 'rack', position: 11, face: 'front' }),
        groupSettings: { qsfp28: { reach: 'AEC', cableId: breakoutAec4x100.id } },
      },
    );
    assertBomTreeMatchesFlatAndMetrics(lib, serversOnlyRack);
    const srvOnlyCable = treeLines(buildRackBomTree(lib, serversOnlyRack)).find(
      (l) => l.itemTypeId === breakoutAec4x100.id,
    )!;
    expect(srvOnlyCable).toMatchObject({ qty: 1, unitW: 40 });
    expect(lineTotalW(srvOnlyCable)).toBe(40);

    // 3. Symmetric multi-plug cable (`2x OSFP <-> 2x OSFP`) across Switch + 8RU GPU Server (1 plug each) -> Qty 1, 18 W (not Qty 2)
    const symMultiRack = newDesign('sym-multi', 'Sym Multi Rack', 'network-42ru-600');
    symMultiRack.placements.push(
      {
        ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 41, face: 'front' }),
        portSettings: { 'osfp/1': { reach: 'AEC', cableId: symShuffleAec2x2.id } },
      },
      {
        ...newPlacement('srv1', 'gpu-server-8ru-4x800g', 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
        portSettings: { 'be/1': { reach: 'AEC', cableId: symShuffleAec2x2.id } },
      },
    );
    assertBomTreeMatchesFlatAndMetrics(lib, symMultiRack);
    const symMultiCable = treeLines(buildRackBomTree(lib, symMultiRack)).find(
      (l) => l.itemTypeId === symShuffleAec2x2.id,
    )!;
    expect(symMultiCable).toMatchObject({ qty: 1, unitW: 18 });
    expect(lineTotalW(symMultiCable)).toBe(18);

    // 4. Vendor SKU (12 W/end), custom SKU property, SI may adjust, unshared 1:1 port cable at Level 3, AND partial in-rack `design.cables` deduction
    const mixedRack: RackDesign = {
      ...newDesign('mixed-rack', 'Mixed Rack', 'network-42ru-600'),
      bomItems: { [breakoutAec4x100.id]: skuBreakout12W.id },
      bomSiAdjustable: { [breakoutAec4x100.id]: true },
      placements: [
        {
          ...newPlacement('sw1', 'switch-32x400g-qsfpdd', 'SW1', { kind: 'rack', position: 41, face: 'front' }),
          portSettings: {
            'qsfpdd/1': { mode: '4x100G', reach: 'AEC', cableId: breakoutAec4x100.id }, // wired below
            'qsfpdd/2': { mode: '4x100G', reach: 'AEC', cableId: breakoutAec4x100.id }, // unwired trunk (1 plug)
            'qsfpdd/3': { mode: '1x100G', reach: 'DAC', cableId: 'dac-100g' }, // unshared 1:1 DAC -> stays Level 3 under SW1
          },
        },
        {
          ...newPlacement('srv1', 'gpu-server-8ru-4x800g', 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
          groupSettings: { ibmgmt: { reach: 'AEC', cableId: breakoutAec4x100.id } }, // wired below (2 plugs)
        },
        ...[1, 2, 3, 4, 5].map((i) => ({
          ...newPlacement(`s2u-${i}`, 'server-2u-2s', `SRV${i + 1}`, {
            kind: 'rack' as const,
            position: 9 + (i - 1) * 2,
            face: 'front' as const,
          }),
          groupSettings: { qsfp28: { reach: 'AEC', cableId: breakoutAec4x100.id } }, // 2 wired + 3 unwired
        })),
      ],
      cables: [
        {
          id: 'run-1',
          mediaId: breakoutAec4x100.id,
          from: [{ placementId: 'sw1', portRef: 'qsfpdd/1' }],
          to: [
            { placementId: 'srv1', portRef: 'ibmgmt/1' },
            { placementId: 'srv1', portRef: 'ibmgmt/2' },
            { placementId: 's2u-1', portRef: 'qsfp28/1' },
            { placementId: 's2u-2', portRef: 'qsfp28/1' },
          ],
          route: 'left',
          lengthM: 2,
          quantity: 1,
        },
      ],
    };

    assertBomTreeMatchesFlatAndMetrics(lib, mixedRack);
    const mixedTree = buildRackBomTree(lib, mixedRack)!;
    // Unshared `dac-100g` remains at Level 3 under `32x400G QSFP-DD Switch`
    const swNode = mixedTree.children[0]!.children.find((n) => n.line?.itemTypeId === 'switch-32x400g-qsfpdd')!;
    expect(swNode.children.map((c) => [c.line?.itemTypeId, c.line?.qty])).toEqual([['dac-100g', 1]]);

    // Remaining unwired breakout plugs: 1 trunk on SW1 + 3 breakout on 2U Server = 4 plugs * 12 W = 48 W, Qty 1
    const mixedCsv = bomTreeToCsv(mixedTree, [skuPropDef]);
    expect(mixedCsv).toContain('3,100G QSFP28 DAC,Cable,Generic 100G QSFP28 DAC,,1,,0,0,port-attached');
    expect(mixedCsv).toContain(
      '2,VendorA 400G 4x100G AEC,Cable,VendorB AEC-400G-4X100-12W,PN-AEC-4X100,1,Yes,48,48,port-attached',
    );
    expect(mixedCsv).toContain(
      '2,VendorA 400G 4x100G AEC 2 m,Cable,VendorB AEC-400G-4X100-12W,PN-AEC-4X100,1,,60,60,',
    );
  });
});
