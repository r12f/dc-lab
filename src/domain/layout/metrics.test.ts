import { describe, expect, it } from 'vitest';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { bomToCsv } from '../bom/csv';
import { buildRackBom } from '../bom/rack-bom';
import { lineTotalW } from '../bom/types';
import { toggleCrossRack } from '../design/cross-rack';
import { computeRackMetrics } from '../design/metrics';
import { newPlacement } from '../design/placement';
import type { RackDesign } from '../design/types';
import type { ItemVariant } from '../items/types';
import type { CableMedia } from '../optics/types';
import { assignTiles } from './assign';
import { crossPairLengths, planCrossCables } from './cross-cables';
import { computeFacilityLoads } from './facility-load';
import { newLayout, withColo } from './factory';
import { infraGroups } from './infra';
import { addRowAfter } from './insert';
import { buildDcBom, buildDcBomGroups, computeDcMetrics } from './metrics';
import type { DcLayout } from './types';

describe('DC metrics and DC BOM active cable power', () => {
  const aecSku: ItemVariant = {
    id: 'aec-800g-9w',
    name: 'AEC-800G-9W',
    target: 'cable',
    itemId: 'aec-800g',
    vendor: 'Acme',
    model: 'AEC-800G-9W',
    specs: { typicalW: 9 },
    properties: {},
  };
  const aocSku: ItemVariant = {
    id: 'aoc-800g-12w',
    name: 'AOC-800G-12W',
    target: 'cable',
    itemId: 'aoc-800g',
    vendor: 'Acme',
    model: 'AOC-800G-12W',
    specs: { typicalW: 12 },
    properties: {},
  };

  function makeActiveCableSetup() {
    const itFrame = rackFrame({ id: 'srv-48ru', units: 48, widthMm: 800, maxPowerW: 30000 });
    const busbarFrame = rackFrame({ id: 'mgx-48ru', kind: 'mgx', units: 48, widthMm: 600, maxPowerW: 120000 });
    const cduFrame = rackFrame({ id: 'cdu-sidecar', kind: 'cdu', units: 48, widthMm: 600 });
    const powerFrame = rackFrame({ id: 'pwr-sidecar', kind: 'power', units: 48, widthMm: 600 });

    const srv = device({
      id: 'gpu-srv',
      category: 'server',
      height: { units: 8, system: 'RU' },
      power: { typicalW: 6000, maxW: 8000 },
      ports: [portGroup({ id: 'be', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const sw = device({
      id: 'sw-800',
      category: 'switch',
      height: { units: 2, system: 'RU' },
      power: { typicalW: 1000, maxW: 1400 },
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 16, speedGbps: 800, lanes: 8 })],
    });
    const busbarTray = device({
      id: 'busbar-tray',
      category: 'server',
      height: { units: 1, system: 'RU' },
      power: { typicalW: 3000, maxW: 4000 },
      psus: { count: 1, inlet: 'Busbar', ratedW: 4500 },
      ports: [portGroup({ id: 'be', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
    });

    const lib = library({
      devices: [srv, sw, busbarTray],
      racks: [itFrame, busbarFrame, cduFrame, powerFrame],
      variants: [aecSku, aocSku],
    });

    const d = rackDesign({
      id: 'd1',
      name: 'GPU Rack 1',
      templateId: itFrame.id,
      bomItems: { 'aec-800g@1.5': aecSku.id },
      placements: [
        newPlacement('srv', srv.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('sw', sw.id, 'SW1', { kind: 'rack', position: 10, face: 'front' }),
      ],
      cables: [1, 2, 3, 4].map((idx) => ({
        id: `c${idx}`,
        mediaId: 'aec-800g',
        from: [{ placementId: 'srv', portRef: `be/${idx}` }],
        to: [{ placementId: 'sw', portRef: `osfp/${idx}` }],
        route: idx <= 2 ? 'left' : 'right',
        lengthM: 1.5,
        quantity: 1,
      })),
      crossRack: [5, 6, 7, 8].map((idx) => ({ placementId: 'sw', portRef: `osfp/${idx}` })),
    });

    return { lib, d, busbarTray, busbarFrame, cduFrame, powerFrame };
  }

  it('includes cross-rack active cable power in DC BOM, DC totals, row budgets, facility PDU loads, and sidecar infraGroups', () => {
    const { lib, d, busbarTray, busbarFrame, cduFrame, powerFrame } = makeActiveCableSetup();
    const designs = (id: string) => (id === d.id ? d : undefined);
    const baseRackM = computeRackMetrics(lib, d);

    const baseLayout: DcLayout = {
      id: 'dc1',
      name: 'DC 1',
      colos: [
        {
          id: 'colo-1',
          name: 'C01',
          x: 0,
          y: 0,
          room: { widthMm: 20000, depthMm: 20000 },
          whitespace: { x: 1000, y: 1000, widthMm: 18000, depthMm: 18000 },
          doors: [],
          aisles: [{ id: 'hot1', kind: 'hot', widthMm: 1200 }],
          rows: [
            {
              id: 'r1',
              name: 'Row 1',
              tileCount: 10,
              tileWidthMm: 600,
              tileDepthMm: 1200,
              frontFacing: 'west',
              powerBudgetKw: (baseRackM.typicalW + 30) / 1000,
            },
            {
              id: 'r2',
              name: 'Row 2',
              tileCount: 10,
              tileWidthMm: 600,
              tileDepthMm: 1200,
              frontFacing: 'east',
              powerBudgetKw: 50,
            },
          ],
          sequence: ['r1', 'hot1', 'r2'],
          trays: [{ id: 't1', kind: 'data', widthMm: 300, overId: 'hot1' }],
          facilities: [
            {
              id: 'pdu1',
              kind: 'pdu',
              name: 'PDU-1',
              x: 0,
              y: 0,
              widthMm: 600,
              depthMm: 600,
              rowIds: ['r1'],
              capacityKw: (baseRackM.maxW + 20) / 1000,
            },
            {
              id: 'pdu2',
              kind: 'pdu',
              name: 'PDU-2',
              x: 1000,
              y: 0,
              widthMm: 600,
              depthMm: 600,
              rowIds: ['r2'],
              capacityKw: 50,
            },
          ],
        },
      ],
      assignments: [
        { id: 'a1', designId: d.id, rowId: 'r1', startTile: 0, label: 'R1' },
        { id: 'a2', designId: d.id, rowId: 'r2', startTile: 0, label: 'R2' },
      ],
      crossCables: [5, 6, 7, 8].map((idx, i) => ({
        id: `xc${i + 1}`,
        mediaId: 'aoc-800g',
        from: [{ assignmentId: 'a1', placementId: 'sw', portRef: `osfp/${idx}` }],
        to: [{ assignmentId: 'a2', placementId: 'sw', portRef: `osfp/${idx}` }],
      })),
    };

    const len = crossPairLengths(lib, designs, baseLayout).get('a1|a2')!;
    const layout: DcLayout = { ...baseLayout, bomItems: { [`aoc-800g@${len}`]: aocSku.id } };

    const groups = buildDcBomGroups(lib, designs, layout);
    expect(groups.dc.crossRack).toHaveLength(1);
    expect(groups.dc.crossRack[0]).toMatchObject({
      item: `800G OSFP AOC ${len} m`,
      vendorModel: 'Acme AOC-800G-12W',
      qty: 4,
      unitW: 24,
    });
    expect(lineTotalW(groups.dc.crossRack[0]!)).toBe(96);
    expect(bomToCsv(buildDcBom(lib, designs, layout))).toContain(
      `800G OSFP AOC ${len} m,Cable,Acme AOC-800G-12W,4,,24,96,cross-rack`,
    );

    const dcM = computeDcMetrics(lib, designs, layout);
    expect(dcM.rows[0]!.typicalW).toBe(baseRackM.typicalW + 48);
    expect(dcM.rows[1]!.typicalW).toBe(baseRackM.typicalW + 48);
    expect(dcM.typicalW).toBe(2 * baseRackM.typicalW + 96);
    expect(dcM.maxW).toBe(2 * baseRackM.maxW + 96);
    expect(dcM.warnings.some((w) => w.startsWith('Row 1:') && w.includes('exceeds'))).toBe(true);
    expect(dcM.warnings.some((w) => w.startsWith('PDU-1: feeds') && w.includes('but max is'))).toBe(true);

    const loads = computeFacilityLoads(lib, designs, layout);
    expect(loads.rowDemandKw.get('r1')).toBeCloseTo((baseRackM.maxW + 48) / 1000, 6);
    expect(loads.rowDemandKw.get('r2')).toBeCloseTo((baseRackM.maxW + 48) / 1000, 6);

    const cduSidecarDesign = rackDesign({ id: 'cdu', name: 'CDU Sidecar', templateId: cduFrame.id });
    const powerSidecarDesign = rackDesign({ id: 'pwr', name: 'Power Sidecar', templateId: powerFrame.id });
    const busbarRackDesign = rackDesign({
      id: 'd-busbar',
      name: 'Busbar GPU Rack',
      templateId: busbarFrame.id,
      placements: [newPlacement('tray', busbarTray.id, 'GPU1', { kind: 'rack', position: 1, face: 'front' })],
      crossRack: [1, 2, 3, 4].map((idx) => ({ placementId: 'tray', portRef: `be/${idx}` })),
    });
    const busbarRackM = computeRackMetrics(lib, busbarRackDesign);
    const designsWithSidecars = (id: string) =>
      id === d.id
        ? d
        : id === busbarRackDesign.id
          ? busbarRackDesign
          : id === 'cdu'
            ? cduSidecarDesign
            : id === 'pwr'
              ? powerSidecarDesign
              : undefined;
    const layoutWithSidecar: DcLayout = {
      ...layout,
      assignments: [
        ...layout.assignments,
        { id: 'c1', designId: 'cdu', rowId: 'r1', startTile: 2, label: 'CDU1', serves: ['a1'] },
        { id: 'b1', designId: busbarRackDesign.id, rowId: 'r1', startTile: 3, label: 'BB1' },
        { id: 'b2', designId: busbarRackDesign.id, rowId: 'r2', startTile: 3, label: 'BB2' },
        { id: 'p1', designId: 'pwr', rowId: 'r1', startTile: 4, label: 'PWR1', serves: ['b1'] },
      ],
      crossCables: [
        ...(layout.crossCables ?? []),
        ...[1, 2, 3, 4].map((idx, i) => ({
          id: `xcb${i + 1}`,
          mediaId: 'aoc-800g',
          from: [{ assignmentId: 'b1', placementId: 'tray', portRef: `be/${idx}` }],
          to: [{ assignmentId: 'b2', placementId: 'tray', portRef: `be/${idx}` }],
        })),
      ],
    };
    const bLen = crossPairLengths(lib, designsWithSidecars, layoutWithSidecar).get('b1|b2')!;
    const layoutWithSidecarSku: DcLayout = {
      ...layoutWithSidecar,
      bomItems: { ...layoutWithSidecar.bomItems, [`aoc-800g@${bLen}`]: aocSku.id },
    };

    const cduGroups = infraGroups(lib, designsWithSidecars, layoutWithSidecarSku, 'cdu');
    expect(cduGroups).toHaveLength(1);
    expect(cduGroups[0]!.loadKw).toBeCloseTo((baseRackM.maxW + 48) / 1000, 6);
    const pwrGroups = infraGroups(lib, designsWithSidecars, layoutWithSidecarSku, 'power');
    expect(pwrGroups).toHaveLength(1);
    expect(pwrGroups[0]!.loadKw).toBeCloseTo((busbarRackM.busbarMaxW + 48) / 1000, 6);
  });

  it('deducts cross-rack-wired port-attached legs from portcable lines in buildDcBom and omits zero-qty lines', () => {
    const { lib, d: base } = makeActiveCableSetup();
    const withGroupAec: RackDesign = {
      ...base,
      bomItems: { ...base.bomItems, 'aec-800g': aecSku.id },
      placements: base.placements.map((p) =>
        p.id === 'sw' ? { ...p, groupSettings: { osfp: { reach: 'AEC', cableId: 'aec-800g' } } } : p,
      ),
    };
    const designs = (id: string) => (id === withGroupAec.id ? withGroupAec : undefined);

    const baseLayout: DcLayout = {
      id: 'dc-bom-deduct',
      name: 'DC BOM Deduct',
      colos: [
        {
          id: 'colo-1',
          name: 'C01',
          x: 0,
          y: 0,
          room: { widthMm: 20000, depthMm: 20000 },
          whitespace: { x: 1000, y: 1000, widthMm: 18000, depthMm: 18000 },
          doors: [],
          aisles: [{ id: 'hot1', kind: 'hot', widthMm: 1200 }],
          rows: [
            { id: 'r1', name: 'Row 1', tileCount: 10, tileWidthMm: 600, tileDepthMm: 1200, frontFacing: 'west', powerBudgetKw: 50 },
            { id: 'r2', name: 'Row 2', tileCount: 10, tileWidthMm: 600, tileDepthMm: 1200, frontFacing: 'east', powerBudgetKw: 50 },
          ],
          sequence: ['r1', 'hot1', 'r2'],
          trays: [{ id: 't1', kind: 'data', widthMm: 300, overId: 'hot1' }],
          facilities: [],
        },
      ],
      assignments: [
        { id: 'a1', designId: withGroupAec.id, rowId: 'r1', startTile: 0, label: 'R1' },
        { id: 'a2', designId: withGroupAec.id, rowId: 'r2', startTile: 0, label: 'R2' },
        { id: 'a3', designId: withGroupAec.id, rowId: 'r1', startTile: 2, label: 'R3' },
      ],
      crossCables: [5, 6, 7, 8].map((idx, i) => ({
        id: `xc${i + 1}`,
        mediaId: 'aoc-800g',
        from: [{ assignmentId: 'a1', placementId: 'sw', portRef: `osfp/${idx}` }],
        to: [{ assignmentId: 'a2', placementId: 'sw', portRef: `osfp/${idx}` }],
      })),
    };
    const len = crossPairLengths(lib, designs, baseLayout).get('a1|a2')!;
    const layout: DcLayout = { ...baseLayout, bomItems: { [`aoc-800g@${len}`]: aocSku.id } };

    const dcBom = buildDcBom(lib, designs, layout);
    const portCable = dcBom.find((l) => l.key === 'portcable:aec-800g')!;
    expect(portCable.qty).toBe(28);
    expect(portCable.unitW).toBe(9);
    expect(lineTotalW(portCable)).toBe(28 * 9);

    const groups = buildDcBomGroups(lib, designs, layout);
    expect(groups.inRack.find((l) => l.key === 'portcable:aec-800g')?.qty).toBe(28);
    expect(groups.dc.crossRack[0]).toMatchObject({ qty: 4, unitW: 24 });
    expect(bomToCsv(dcBom)).toContain(`800G OSFP AEC,Cable,Acme AEC-800G-9W,28,,9,${28 * 9},port-attached`);
    expect(dcBom.reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(computeDcMetrics(lib, designs, layout).typicalW);

    const onlyCrossPortAec: RackDesign = {
      ...base,
      id: 'd-zero',
      bomItems: { ...base.bomItems, 'aec-800g': aecSku.id },
      placements: base.placements.map((p) =>
        p.id === 'sw'
          ? {
              ...p,
              portSettings: Object.fromEntries(
                [5, 6, 7, 8].map((idx) => [`osfp/${idx}`, { reach: 'AEC' as const, cableId: 'aec-800g' }]),
              ),
            }
          : p,
      ),
    };
    const zeroLayout: DcLayout = {
      ...layout,
      assignments: [
        { id: 'a1', designId: onlyCrossPortAec.id, rowId: 'r1', startTile: 0, label: 'R1' },
        { id: 'a2', designId: onlyCrossPortAec.id, rowId: 'r2', startTile: 0, label: 'R2' },
      ],
    };
    const zeroBom = buildDcBom(lib, (id) => (id === onlyCrossPortAec.id ? onlyCrossPortAec : undefined), zeroLayout);
    expect(zeroBom.find((l) => l.key === 'portcable:aec-800g')).toBeUndefined();
  });
});

describe('breakout port-attached cable aggregation across racks', () => {
  const breakoutAec4x100: CableMedia = {
    schema: 'dc-lab/cable@1',
    id: 'vendora-400g-4x100g-aec',
    name: 'VendorA 400G 4x100G AEC',
    type: 'aec',
    mapping: 'straight',
    color: '#8b5cf6',
    speedGbps: 400,
    powerWPerEnd: 10,
    ends: { a: { connector: 'QSFP-DD', count: 1 }, b: { connector: 'QSFP28', count: 4 } },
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

  function makeBreakoutFixture(selectCableOnSwitch = false) {
    const frame = rackFrame({ id: 'net-42ru', units: 42, widthMm: 600, depthMm: 1200, heightMm: 2000 });
    const sw = device({
      id: 'sw-400',
      category: 'switch',
      power: { typicalW: 0, maxW: 0 },
      ports: [
        portGroup({
          id: 'qsfpdd',
          label: 'QSFP-DD',
          formFactor: 'QSFP-DD',
          count: 8,
          speedGbps: 400,
          lanes: 4,
          breakoutModes: ['4x100G'],
        }),
      ],
    });
    const srv = device({
      id: 'srv-100',
      category: 'server',
      height: { units: 2, system: 'RU' },
      power: { typicalW: 0, maxW: 0 },
      ports: [portGroup({ id: 'qsfp28', label: 'QSFP28', formFactor: 'QSFP28', count: 1, speedGbps: 100, lanes: 4 })],
    });
    const lib = library({
      devices: [sw, srv],
      racks: [frame],
      cableMedia: [breakoutAec4x100],
      variants: [skuVendorA12W, skuVendorB8W],
    });

    const switchRack = rackDesign({
      id: 'switch-rack',
      name: 'Switch Rack',
      templateId: frame.id,
      abbr: 'SW',
      placements: [
        {
          ...newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 42, face: 'front' }),
          groupSettings: { qsfpdd: { mode: '4x100G', reach: '' } },
          ...(selectCableOnSwitch
            ? { portSettings: { 'qsfpdd/1': { mode: '4x100G', reach: 'AEC', cableId: breakoutAec4x100.id } } }
            : {}),
        },
      ],
    });
    switchRack.crossRack = toggleCrossRack(switchRack, [{ placementId: 'sw1', portRef: 'qsfpdd/1' }], lib).crossRack;

    const serverRack = rackDesign({
      id: 'server-rack',
      name: 'Server Rack',
      templateId: frame.id,
      abbr: 'SRV',
      placements: [1, 2, 3, 4, 5].map((i) => ({
        ...newPlacement(`srv${i}`, srv.id, `SRV${i}`, { kind: 'rack', position: (i - 1) * 2 + 1, face: 'front' }),
        groupSettings: { qsfp28: { reach: 'AEC' as const, cableId: breakoutAec4x100.id } },
      })),
    });
    serverRack.crossRack = toggleCrossRack(
      serverRack,
      [1, 2, 3, 4, 5].map((i) => ({ placementId: `srv${i}`, portRef: 'qsfp28/1' })),
      lib,
    ).crossRack;

    const designs = (id: string) => (id === switchRack.id ? switchRack : id === serverRack.id ? serverRack : undefined);
    const r1 = addRowAfter(newLayout('cluster-hall', 'Cluster Hall'));
    let layout: DcLayout = withColo(r1.layout, {
      rows: r1.layout.colos[0]!.rows.map((r) => ({ ...r, tileCount: 3, powerBudgetKw: 400 })),
    });
    layout = assignTiles(lib, designs, layout, [{ rowId: r1.id, tile: 0 }], switchRack.id).layout;
    layout = assignTiles(
      lib,
      designs,
      layout,
      [
        { rowId: r1.id, tile: 1 },
        { rowId: r1.id, tile: 2 },
      ],
      serverRack.id,
    ).layout;
    const [swRack, srvRack1, srvRack2] = layout.assignments;
    return { lib, switchRack, serverRack, designs, layout, swRackId: swRack!.id, srvRack1Id: srvRack1!.id, srvRack2Id: srvRack2!.id };
  }

  it('aggregates fractional breakout usage across racks before ceiling and keeps DC BOM watts aligned before and after cross-rack cabling', () => {
    const { lib, serverRack, designs, layout, swRackId, srvRack2Id } = makeBreakoutFixture(false);

    const singleSrvCable = buildRackBom(lib, serverRack).find((l) => l.key === `portcable:${breakoutAec4x100.id}`)!;
    expect(singleSrvCable).toMatchObject({ qty: 2, unitW: 25 });
    expect(lineTotalW(singleSrvCable)).toBe(50);
    expect(computeRackMetrics(lib, serverRack).typicalW).toBe(50);

    const preMetrics = computeDcMetrics(lib, designs, layout);
    expect(preMetrics.typicalW).toBe(100);
    expect(preMetrics.rows[0]!.typicalW).toBe(100);

    const preBom = buildDcBom(lib, designs, layout);
    const prePortCable = preBom.find((l) => l.key === `portcable:${breakoutAec4x100.id}`)!;
    expect(prePortCable).toMatchObject({ qty: 3, unitW: 33.33 });
    expect(lineTotalW(prePortCable)).toBe(100);
    expect(preBom.reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(preMetrics.typicalW);
    expect(bomToCsv(preBom)).toContain(
      'VendorA 400G 4x100G AEC,Cable,Generic VendorA 400G 4x100G AEC,3,,33.33,100,port-attached',
    );

    const planned = planCrossCables(
      lib,
      designs,
      layout,
      [{ assignmentId: swRackId, placementId: 'sw1', portRef: 'qsfpdd/1' }],
      [1, 2, 3, 4].map((i) => ({ assignmentId: srvRack2Id, placementId: `srv${i}`, portRef: 'qsfp28/1' })),
      breakoutAec4x100.id,
    );
    expect(planned.error).toBeUndefined();
    const wiredLayout: DcLayout = { ...layout, crossCables: [{ id: 'xc-1', ...planned.cables[0]! }] };

    const postMetrics = computeDcMetrics(lib, designs, wiredLayout);
    expect(postMetrics.typicalW).toBe(110);
    expect(postMetrics.rows[0]!.typicalW).toBe(110);

    const postGroups = buildDcBomGroups(lib, designs, wiredLayout);
    const inRackCable = postGroups.inRack.find((l) => l.key === `portcable:${breakoutAec4x100.id}`)!;
    expect(inRackCable).toMatchObject({ qty: 2, unitW: 30 });
    expect(lineTotalW(inRackCable)).toBe(60);

    const crossCable = postGroups.dc.crossRack[0]!;
    expect(crossCable).toMatchObject({ qty: 1, unitW: 50 });
    expect(lineTotalW(crossCable)).toBe(50);

    const postBom = buildDcBom(lib, designs, wiredLayout);
    expect(postBom.reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(postMetrics.typicalW);
    expect(bomToCsv(postBom)).toContain(
      'VendorA 400G 4x100G AEC,Cable,Generic VendorA 400G 4x100G AEC,2,,30,60,port-attached',
    );
  });

  it('pairs trunk and breakout legs across racks independent of design ID order and keeps distinct SKUs separate', () => {
    const { lib, switchRack, serverRack, designs, layout, swRackId, srvRack2Id } = makeBreakoutFixture(true);

    const metrics = computeDcMetrics(lib, designs, layout);
    expect(metrics.typicalW).toBe(110);
    const bom = buildDcBom(lib, designs, layout);
    const portCable = bom.find((l) => l.key === `portcable:${breakoutAec4x100.id}`)!;
    expect(portCable).toMatchObject({ qty: 3, unitW: 36.67 });
    expect(lineTotalW(portCable)).toBe(110);
    expect(bom.reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(metrics.typicalW);

    const swLast: RackDesign = { ...switchRack, id: 'zz-switch-rack' };
    const designsRev = (id: string) => (id === swLast.id ? swLast : id === serverRack.id ? serverRack : undefined);
    const layoutRev: DcLayout = {
      ...layout,
      assignments: layout.assignments.map((a) => (a.designId === switchRack.id ? { ...a, designId: swLast.id } : a)),
    };
    expect(buildDcBom(lib, designsRev, layoutRev)).toEqual(bom);

    const planned = planCrossCables(
      lib,
      designs,
      layout,
      [{ assignmentId: swRackId, placementId: 'sw1', portRef: 'qsfpdd/1' }],
      [1, 2, 3, 4].map((i) => ({ assignmentId: srvRack2Id, placementId: `srv${i}`, portRef: 'qsfp28/1' })),
      breakoutAec4x100.id,
    );
    const wiredLayout: DcLayout = { ...layout, crossCables: [{ id: 'xc-1', ...planned.cables[0]! }] };
    const wiredBom = buildDcBom(lib, designs, wiredLayout);
    const wiredPortCable = wiredBom.find((l) => l.key === `portcable:${breakoutAec4x100.id}`)!;
    expect(wiredPortCable).toMatchObject({ qty: 2, unitW: 30 });
    expect(lineTotalW(wiredPortCable)).toBe(60);
    expect(wiredBom.reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(computeDcMetrics(lib, designs, wiredLayout).typicalW);

    const srvA: RackDesign = { ...serverRack, id: 'srv-a', bomItems: { [breakoutAec4x100.id]: skuVendorA12W.id } };
    const srvB: RackDesign = { ...serverRack, id: 'srv-b', bomItems: { [breakoutAec4x100.id]: skuVendorB8W.id } };
    const skuDesigns = (id: string) => (id === srvA.id ? srvA : id === srvB.id ? srvB : undefined);
    const r1 = addRowAfter(newLayout('sku-hall', 'SKU Hall'));
    let skuLayout: DcLayout = withColo(r1.layout, {
      rows: r1.layout.colos[0]!.rows.map((r) => ({ ...r, tileCount: 2 })),
    });
    skuLayout = assignTiles(lib, skuDesigns, skuLayout, [{ rowId: r1.id, tile: 0 }], srvA.id).layout;
    skuLayout = assignTiles(lib, skuDesigns, skuLayout, [{ rowId: r1.id, tile: 1 }], srvB.id).layout;

    expect(computeDcMetrics(lib, skuDesigns, skuLayout).typicalW).toBe(100);
    const skuBom = buildDcBom(lib, skuDesigns, skuLayout);
    expect(skuBom.reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(100);
    expect(
      skuBom
        .filter((l) => l.notes.includes('port-attached'))
        .map((l) => [l.vendorModel, l.qty, l.unitW, lineTotalW(l)]),
    ).toEqual([
      ['VendorA AEC-4x100G-12W', 2, 30, 60],
      ['VendorB AEC-4x100G-8W', 2, 20, 40],
    ]);
  });
});
