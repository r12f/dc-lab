import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { RackSummaryPanel } from '../../features/designer/rack-summary-panel';
import { DcSummaryPanel } from '../../features/layout/dc-summary-panel';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { computeRackMetrics } from '../design/metrics';
import { newPlacement } from '../design/placement';
import type { RackDesign } from '../design/types';
import type { ItemVariant } from '../items/types';
import { assignTiles } from '../layout/assign';
import { newLayout } from '../layout/factory';
import { addRowAfter } from '../layout/insert';
import { buildDcBom, computeDcMetrics } from '../layout/metrics';
import type { Library } from '../library/library';
import type { CableMedia } from '../optics/types';
import type { PropertyDef } from '../properties/types';
import { bomTreeToCsv } from './csv';
import { buildRackBom } from './rack-bom';
import { buildRackBomTree, treeLines } from './rack-bom-tree';
import { lineTotalW } from './types';

describe('rack BOM tree pairing and aggregation for breakout port-attached cables', () => {
  const frame = rackFrame({
    id: 'rack-42',
    name: 'Network Rack 42RU',
    kind: 'network',
    units: 42,
    sideElements: [
      {
        id: 'pdu-bay-l',
        name: 'PDU bay L',
        side: 'left',
        widthMm: 100,
        depthMm: 1000,
        slots: [{ position: 1, units: 42 }],
        weightKg: 5,
        accepts: ['pdu'],
        faces: 'rear',
        inside: true,
      },
      {
        id: 'pdu-bay-r',
        name: 'PDU bay R',
        side: 'right',
        widthMm: 100,
        depthMm: 1000,
        slots: [{ position: 1, units: 42 }],
        weightKg: 5,
        accepts: ['pdu'],
        faces: 'rear',
        inside: true,
      },
    ],
  });

  const vPdu = device({
    id: 'pdu-v',
    name: '0U 3-Phase PDU',
    category: 'pdu',
    height: { units: 0 },
    power: { typicalW: 0, maxW: 0, capacityW: 34600 },
  });
  const qsfpddSwitch = device({
    id: 'sw-qsfpdd',
    name: '32x400G QSFP-DD Switch',
    category: 'switch',
    power: { typicalW: 0, maxW: 0 },
    ports: [
      portGroup({
        id: 'qsfpdd',
        formFactor: 'QSFP-DD',
        count: 4,
        speedGbps: 400,
        lanes: 8,
        breakoutModes: ['1x400G', '4x100G', '1x100G'],
      }),
    ],
  });
  const osfpSwitch = device({
    id: 'sw-osfp',
    name: '64x800G OSFP Switch',
    category: 'switch',
    power: { typicalW: 0, maxW: 0 },
    ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
  });
  const gpuServer = device({
    id: 'srv-gpu',
    name: '8RU 8-GPU Server',
    category: 'server',
    height: { units: 8 },
    power: { typicalW: 8500, maxW: 10000 },
    ports: [
      portGroup({ id: 'be', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 }),
      portGroup({ id: 'ibmgmt', formFactor: 'QSFP28', count: 2, speedGbps: 100, lanes: 4 }),
    ],
  });
  const server2u = device({
    id: 'srv-2u',
    name: '2U Server',
    category: 'server',
    height: { units: 2 },
    power: { typicalW: 0, maxW: 0 },
    ports: [portGroup({ id: 'qsfp28', formFactor: 'QSFP28', count: 1, speedGbps: 100, lanes: 4 })],
  });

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

  const lib = library({
    devices: [vPdu, qsfpddSwitch, osfpSwitch, gpuServer, server2u],
    racks: [frame],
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

  it('bills 1 assembly when 1 trunk and 4 breakout plugs span switch and heterogeneous server rows, matching DC BOM', () => {
    const podRack = rackDesign({
      id: 'pod-rack',
      name: 'Pod Rack',
      abbr: 'APR',
      templateId: frame.id,
      placements: [
        newPlacement('pdu1', vPdu.id, 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
        {
          ...newPlacement('sw1', qsfpddSwitch.id, 'SW1', { kind: 'rack', position: 41, face: 'front' }),
          portSettings: { 'qsfpdd/1': { mode: '4x100G', reach: 'AEC', cableId: breakoutAec4x100.id } },
        },
        {
          ...newPlacement('srv1', gpuServer.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
          groupSettings: { ibmgmt: { reach: 'AEC', cableId: breakoutAec4x100.id } },
        },
        {
          ...newPlacement('srv2', server2u.id, 'SRV2', { kind: 'rack', position: 9, face: 'front' }),
          groupSettings: { qsfp28: { reach: 'AEC', cableId: breakoutAec4x100.id } },
        },
        {
          ...newPlacement('srv3', server2u.id, 'SRV3', { kind: 'rack', position: 11, face: 'front' }),
          groupSettings: { qsfp28: { reach: 'AEC', cableId: breakoutAec4x100.id } },
        },
      ],
    });

    const metrics = computeRackMetrics(lib, podRack);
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
      '2,8RU 8-GPU Server,Server,Generic 8RU 8-GPU Server,1,,8500,8500,SRV1',
      '1,PDU bay L,,,,,,,',
      '2,0U 3-Phase PDU,PDU,Generic 0U 3-Phase PDU,1,,0,0,PDU1',
      '1,PDU bay R,,,,,,,',
      '1,Port-attached cables,,,,,,,',
      '2,VendorA 400G 4x100G AEC,Cable,Generic VendorA 400G 4x100G AEC,1,,50,50,port-attached',
    ]);

    const rackHtml = renderToStaticMarkup(
      <RackSummaryPanel lib={lib} design={podRack} onPick={() => {}} onSiAdjustable={() => {}} />,
    );
    expect(rackHtml).toContain('8.55 kW');
    expect(rackHtml).toContain('Port-attached cables');
    expect(rackHtml).toContain('VendorA 400G 4x100G AEC');
    expect(rackHtml).toContain('>50 W<');
    expect(rackHtml).toContain('VendorB AEC-400G-4X100-12W');

    const r1 = addRowAfter(newLayout('hall-1', 'Pod Hall'));
    const designs = (id: string) => (id === podRack.id ? podRack : undefined);
    const layout = assignTiles(lib, designs, r1.layout, [{ rowId: r1.id, tile: 0 }], podRack.id).layout;
    const dcBom = buildDcBom(lib, designs, layout);
    const dcCable = dcBom.find((l) => l.key === `portcable:${breakoutAec4x100.id}`)!;
    expect(dcCable).toMatchObject({ qty: 1, unitW: 50 });
    expect(lineTotalW(dcCable)).toBe(50);
    expect(computeDcMetrics(lib, designs, layout).typicalW).toBe(8550);

    const dcHtml = renderToStaticMarkup(<DcSummaryPanel lib={lib} designs={designs} layout={layout} />);
    expect(dcHtml).toContain('8.55 kW');
    expect(dcHtml).toContain('>50 W<');
  });

  it('pairs partial breakouts, pools B-end-only rows and symmetric 2x2 cables, and preserves SKU, SI, and in-rack deductions', () => {
    const twoEndRack = rackDesign({
      id: 'two-end',
      templateId: frame.id,
      placements: [
        {
          ...newPlacement('sw1', qsfpddSwitch.id, 'SW1', { kind: 'rack', position: 41, face: 'front' }),
          portSettings: { 'qsfpdd/1': { mode: '4x100G', reach: 'AEC', cableId: breakoutAec4x100.id } },
        },
        {
          ...newPlacement('srv1', server2u.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
          groupSettings: { qsfp28: { reach: 'AEC', cableId: breakoutAec4x100.id } },
        },
      ],
    });
    assertBomTreeMatchesFlatAndMetrics(lib, twoEndRack);
    const twoEndCable = treeLines(buildRackBomTree(lib, twoEndRack)).find(
      (l) => l.itemTypeId === breakoutAec4x100.id,
    )!;
    expect(twoEndCable).toMatchObject({ qty: 1, unitW: 20 });
    expect(lineTotalW(twoEndCable)).toBe(20);

    const serversOnlyRack = rackDesign({
      id: 'srv-only',
      templateId: frame.id,
      placements: [
        {
          ...newPlacement('srv1', gpuServer.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
          groupSettings: { ibmgmt: { reach: 'AEC', cableId: breakoutAec4x100.id } },
        },
        {
          ...newPlacement('srv2', server2u.id, 'SRV2', { kind: 'rack', position: 9, face: 'front' }),
          groupSettings: { qsfp28: { reach: 'AEC', cableId: breakoutAec4x100.id } },
        },
        {
          ...newPlacement('srv3', server2u.id, 'SRV3', { kind: 'rack', position: 11, face: 'front' }),
          groupSettings: { qsfp28: { reach: 'AEC', cableId: breakoutAec4x100.id } },
        },
      ],
    });
    assertBomTreeMatchesFlatAndMetrics(lib, serversOnlyRack);
    const srvOnlyCable = treeLines(buildRackBomTree(lib, serversOnlyRack)).find(
      (l) => l.itemTypeId === breakoutAec4x100.id,
    )!;
    expect(srvOnlyCable).toMatchObject({ qty: 1, unitW: 40 });
    expect(lineTotalW(srvOnlyCable)).toBe(40);

    const symMultiRack = rackDesign({
      id: 'sym-multi',
      templateId: frame.id,
      placements: [
        {
          ...newPlacement('sw1', osfpSwitch.id, 'SW1', { kind: 'rack', position: 41, face: 'front' }),
          portSettings: { 'osfp/1': { reach: 'AEC', cableId: symShuffleAec2x2.id } },
        },
        {
          ...newPlacement('srv1', gpuServer.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
          portSettings: { 'be/1': { reach: 'AEC', cableId: symShuffleAec2x2.id } },
        },
      ],
    });
    assertBomTreeMatchesFlatAndMetrics(lib, symMultiRack);
    const symMultiCable = treeLines(buildRackBomTree(lib, symMultiRack)).find(
      (l) => l.itemTypeId === symShuffleAec2x2.id,
    )!;
    expect(symMultiCable).toMatchObject({ qty: 1, unitW: 18 });
    expect(lineTotalW(symMultiCable)).toBe(18);

    const mixedRack: RackDesign = rackDesign({
      id: 'mixed-rack',
      templateId: frame.id,
      bomItems: { [breakoutAec4x100.id]: skuBreakout12W.id },
      bomSiAdjustable: { [breakoutAec4x100.id]: true },
      placements: [
        {
          ...newPlacement('sw1', qsfpddSwitch.id, 'SW1', { kind: 'rack', position: 41, face: 'front' }),
          portSettings: {
            'qsfpdd/1': { mode: '4x100G', reach: 'AEC', cableId: breakoutAec4x100.id },
            'qsfpdd/2': { mode: '4x100G', reach: 'AEC', cableId: breakoutAec4x100.id },
            'qsfpdd/3': { mode: '1x100G', reach: 'DAC', cableId: 'dac-100g' },
          },
        },
        {
          ...newPlacement('srv1', gpuServer.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
          groupSettings: { ibmgmt: { reach: 'AEC', cableId: breakoutAec4x100.id } },
        },
        ...[1, 2, 3, 4, 5].map((i) => ({
          ...newPlacement(`s2u-${i}`, server2u.id, `SRV${i + 1}`, {
            kind: 'rack' as const,
            position: 9 + (i - 1) * 2,
            face: 'front' as const,
          }),
          groupSettings: { qsfp28: { reach: 'AEC', cableId: breakoutAec4x100.id } },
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
    });

    assertBomTreeMatchesFlatAndMetrics(lib, mixedRack);
    const mixedTree = buildRackBomTree(lib, mixedRack)!;
    const swNode = mixedTree.children[0]!.children.find((n) => n.line?.itemTypeId === qsfpddSwitch.id)!;
    expect(swNode.children.map((c) => [c.line?.itemTypeId, c.line?.qty])).toEqual([['dac-100g', 1]]);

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
