import { describe, expect, it } from 'vitest';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import type { DeviceDefinition } from '../device/types';
import type { ItemVariant } from '../items/types';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { computeRackMetrics } from '../design/metrics';
import { buildRackBom } from '../bom/rack-bom';
import { buildRackBomTree, treeLines } from '../bom/rack-bom-tree';
import { bomToCsv, bomTreeToCsv } from '../bom/csv';
import { lineTotalW } from '../bom/types';
import { newFacility, newLayout, withColo } from '../layout/factory';
import { buildDcBom, buildDcBomGroups, computeDcMetrics } from '../layout/metrics';

describe('CDU/Chiller pump power, repeatable cooling scaling, and DC floor facility BOM', () => {
  const inRackCdu: DeviceDefinition = {
    id: 'cdu-in-rack-70kw-1200w',
    name: 'In-Rack CDU 70kW (1.2kW Pump)',
    category: 'cdu',
    height: { units: 4, system: 'RU' },
    depthMm: 800,
    weightKg: 65,
    repeatable: true,
    power: { typicalW: 0, maxW: 0 },
    cooling: { capacityKw: 70, pumpW: 1200 },
    ports: [],
    breakoutProfiles: [],
  };

  const inRowChiller: DeviceDefinition = {
    id: 'chiller-40kw-pump',
    name: 'In-Row Chiller 40kW (500W + 800W Pump)',
    category: 'chiller',
    height: { units: 48, system: 'RU' },
    depthMm: 1000,
    weightKg: 180,
    power: { typicalW: 500, maxW: 700 },
    cooling: { capacityKw: 40, pumpW: 800 },
    ports: [],
    breakoutProfiles: [],
  };

  const floorPdu: DeviceDefinition = {
    id: 'dc-pdu-500kw',
    name: 'Floor PDU 500kW (1.5kW Loss)',
    category: 'dc-pdu',
    height: { units: 0, system: 'RU' },
    depthMm: 800,
    weightKg: 420,
    power: { typicalW: 1500, maxW: 2500, capacityW: 500_000 },
    ports: [],
    breakoutProfiles: [],
  };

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

  const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, {
    ...emptyProject(),
    devices: [inRackCdu, inRowChiller, floorPdu],
    variants: [cduVendorSku, floorPduVendorSku],
  });

  it('includes CDU and Chiller pumpW in Rack BOM, Rack BOM Tree, and CSV exports, matching computeRackMetrics', () => {
    const d = newDesign('lgrk', 'Liquid GPU Rack', 'mgx-48ru');
    d.abbr = 'LGRK';
    d.placements.push(
      newPlacement('srv1', 'gpu-server-8ru-4x800g', 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
      newPlacement('cdu1', inRackCdu.id, 'CDU1', { kind: 'rack', position: 9, face: 'front' }),
    );

    const m = computeRackMetrics(lib, d);
    expect(m.typicalW).toBe(8500 + 1200);
    expect(m.coolingCapacityKw).toBe(70);

    const bom = buildRackBom(lib, d);
    const cduLine = bom.find((l) => l.itemTypeId === inRackCdu.id)!;
    expect(cduLine).toMatchObject({
      category: 'CDU',
      qty: 1,
      unitW: 1200,
    });
    expect(lineTotalW(cduLine)).toBe(1200);
    expect(bom.reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(m.typicalW);

    const tree = buildRackBomTree(lib, d)!;
    const treeCdu = treeLines(tree).find((l) => l.itemTypeId === inRackCdu.id)!;
    expect(treeCdu.unitW).toBe(1200);
    expect(lineTotalW(treeCdu)).toBe(1200);
    const csv = bomTreeToCsv(tree);
    expect(csv).toContain('2,In-Rack CDU 70kW (1.2kW Pump),CDU,Generic In-Rack CDU 70kW (1.2kW Pump),1,,1200,1200,CDU1');

    // Chiller with both base typicalW (500 W) and pumpW (800 W) reports 1300 W in both metrics and BOM.
    const chillerRack = newDesign('chrk', 'Chiller Rack', 'chiller-rack-in-row');
    chillerRack.placements.push(newPlacement('ch1', inRowChiller.id, 'CH1', { kind: 'rack', position: 1, face: 'front' }));
    const chMetrics = computeRackMetrics(lib, chillerRack);
    expect(chMetrics.typicalW).toBe(1300);
    expect(chMetrics.maxW).toBe(1500);
    expect(chMetrics.coolingCapacityKw).toBe(40);
    expect(buildRackBom(lib, chillerRack).find((l) => l.itemTypeId === inRowChiller.id)).toMatchObject({
      category: 'Chiller',
      qty: 1,
      unitW: 1300,
    });
  });

  it('scales cooling capacity and pump power on repeatable CDUs and honors vendor SKU typicalW/maxW overrides without double-counting pumpW', () => {
    const repeated = newDesign('lgrk2', 'Liquid GPU Rack x2 CDU', 'mgx-48ru');
    repeated.placements.push(
      newPlacement('srv1', 'gpu-server-8ru-4x800g', 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
      { ...newPlacement('cdu1', inRackCdu.id, 'CDU1', { kind: 'rack', position: 9, face: 'front' }), repeat: 2 },
    );

    const m = computeRackMetrics(lib, repeated);
    expect(m.usedUnits).toBe(8 + 8);
    expect(m.coolingCapacityKw).toBe(140);
    expect(m.typicalW).toBe(8500 + 2 * 1200);

    const bom = buildRackBom(lib, repeated);
    const cduLine = bom.find((l) => l.itemTypeId === inRackCdu.id)!;
    expect(cduLine).toMatchObject({ qty: 2, unitW: 1200 });
    expect(lineTotalW(cduLine)).toBe(2400);
    expect(bom.reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(m.typicalW);

    // Selecting a vendor SKU with `specs: { typicalW: 1500, maxW: 1800 }` overrides unit power (does NOT add 1200 W pumpW again).
    const withSku = { ...repeated, bomItems: { [inRackCdu.id]: cduVendorSku.id } };
    const skuMetrics = computeRackMetrics(lib, withSku);
    expect(skuMetrics.coolingCapacityKw).toBe(140);
    expect(skuMetrics.typicalW).toBe(8500 + 2 * 1500);
    expect(skuMetrics.maxW).toBe(10200 + 2 * 1800);
    const skuLine = buildRackBom(lib, withSku).find((l) => l.itemTypeId === inRackCdu.id)!;
    expect(skuLine).toMatchObject({
      vendorModel: 'CoolCorp CDU-70-PRO',
      qty: 2,
      unitW: 1500,
    });
    expect(lineTotalW(skuLine)).toBe(3000);
  });

  it('uses human-readable category labels and device/SKU power on DC floor facilities, keeping DC BOM and DcMetrics aligned', () => {
    const rackDesign = newDesign('d1', 'Liquid GPU Rack', 'mgx-48ru');
    rackDesign.abbr = 'LGRK';
    rackDesign.placements.push(
      newPlacement('srv1', 'gpu-server-8ru-4x800g', 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
      newPlacement('cdu1', inRackCdu.id, 'CDU1', { kind: 'rack', position: 9, face: 'front' }),
    );
    const designs = (id: string) => (id === rackDesign.id ? rackDesign : undefined);

    const baseLayout = {
      ...withColo(newLayout('dc1', 'Hall 1'), {
        rows: [{ id: 'r1', name: 'Row 1', tileCount: 8, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 100, frontFacing: 'east' as const }],
        sequence: ['r1'],
        facilities: [
          { ...newFacility('fpdu1', 'pdu', 0, 0), name: 'FPDU-1', deviceId: floorPdu.id, rowIds: ['r1'] },
          { ...newFacility('fpdu2', 'pdu', 800, 0), name: 'FPDU-2', deviceId: floorPdu.id, rowIds: ['r1'] },
          { ...newFacility('fcdu', 'cooling', 1600, 0), name: 'FCDU-1', deviceId: inRackCdu.id },
          { ...newFacility('fch', 'cooling', 2400, 0), name: 'FCH-1', deviceId: inRowChiller.id },
        ],
      }),
      assignments: [
        { id: 'a1', rowId: 'r1', startTile: 0, designId: rackDesign.id, label: 'R1' },
        { id: 'a2', rowId: 'r1', startTile: 2, designId: rackDesign.id, label: 'R2' },
      ],
    };

    const groups = buildDcBomGroups(lib, designs, baseLayout);
    expect(groups.inRack.find((l) => l.key === `device:${inRackCdu.id}`)).toMatchObject({
      category: 'CDU',
      qty: 2,
      unitW: 1200,
    });
    expect(groups.dc.facilities.map((l) => ({ key: l.key, category: l.category, qty: l.qty, unitW: l.unitW, totalW: lineTotalW(l) }))).toEqual([
      { key: `dcfloor:${floorPdu.id}`, category: 'PDU (room-level)', qty: 2, unitW: 1500, totalW: 3000 },
      { key: `dcfloor:${inRackCdu.id}`, category: 'CDU', qty: 1, unitW: 1200, totalW: 1200 },
      { key: `dcfloor:${inRowChiller.id}`, category: 'Chiller', qty: 1, unitW: 1300, totalW: 1300 },
    ]);

    const dcBom = buildDcBom(lib, designs, baseLayout);
    const dcMetrics = computeDcMetrics(lib, designs, baseLayout);
    // Row 1 typicalW reflects its 2 racks (2 * 9700 = 19400 W); hall typicalW matches total DC BOM power (19400 + 3000 + 1200 + 1300 = 24900 W).
    expect(dcMetrics.rows[0].typicalW).toBe(19_400);
    expect(dcMetrics.typicalW).toBe(24_900);
    expect(dcBom.reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(dcMetrics.typicalW);

    const dcCsv = bomToCsv(dcBom);
    expect(dcCsv).toContain('Floor PDU 500kW (1.5kW Loss),PDU (room-level),');
    expect(dcCsv).not.toContain(',dc-pdu,');
    expect(dcCsv).not.toContain(',cdu,');
    expect(dcCsv).not.toContain(',chiller,');

    // Picking vendor SKUs on floor facilities in `layout.bomItems` updates both `DC BOM` and `computeDcMetrics`.
    const skuLayout = {
      ...baseLayout,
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
