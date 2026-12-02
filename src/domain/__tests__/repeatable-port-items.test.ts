import { describe, expect, it } from 'vitest';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { computeRackMetrics } from '../design/metrics';
import { portItemCounts } from '../design/optics';
import { buildRackBom } from '../bom/rack-bom';
import { buildRackBomTree, treeLines } from '../bom/rack-bom-tree';
import { bomTreeToCsv } from '../bom/csv';
import { lineTotalW } from '../bom/types';
import { buildDcBom, computeDcMetrics } from '../layout/metrics';
import type { DeviceDefinition } from '../device/types';
import type { ItemVariant } from '../items/types';
import type { DcLayout } from '../layout/types';

describe('repeatable placements (Repeat > 1) scale optics and port-attached cables in BOM and rack/DC metrics', () => {
  const baseLib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());
  const shippedTray = baseLib.devices.get('gpu-tray-1ru-lc-4x800g')!;
  const beGroupId = shippedTray.ports.find((g) => g.formFactor === 'OSFP')!.id;

  const repeatableTray: DeviceDefinition = {
    ...shippedTray,
    id: 'gpu-tray-rep',
    name: '1RU Liquid-Cooled GPU Compute Tray (Repeatable)',
    repeatable: true,
  };

  const dr8Sku: ItemVariant = {
    id: 'dr8-8w',
    name: 'DR8-800G-8W',
    target: 'optic',
    itemId: 'osfp-800g-dr8',
    vendor: 'Acme',
    model: 'DR8-800G-8W',
    specs: { typicalW: 8 },
    properties: {},
  };

  const aecSku: ItemVariant = {
    id: 'aec-9w',
    name: 'AEC-800G-9W',
    target: 'cable',
    itemId: 'aec-800g',
    vendor: 'Acme',
    model: 'AEC-800G-9W',
    specs: { typicalW: 9 },
    properties: {},
  };

  const opticWithWeight = {
    ...baseLib.optics.get('osfp-800g-dr8')!,
    weightKg: 0.05,
  };

  const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, {
    ...emptyProject(),
    devices: [repeatableTray],
    optics: [opticWithWeight],
    variants: [dr8Sku, aecSku],
  });

  it('scales plugged optics (qty, power, weight) by Repeat = 8 across Rack BOM, BOM Tree CSV, RackMetrics, and 2-rack DC Layout', () => {
    const d = newDesign('d-opt', '8-Tray GPU Rack', 'network-48ru-600');
    const srv = newPlacement('srv1', repeatableTray.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' });
    srv.repeat = 8;
    srv.groupSettings = { [beGroupId]: { reach: 'DR8', opticId: 'osfp-800g-dr8' } };
    d.placements.push(srv);
    d.bomItems = { 'osfp-800g-dr8': dr8Sku.id };

    // 1. Flat Rack BOM: 8 trays and 8 * 4 = 32 optics (32 * 8 W = 256 W)
    const bom = buildRackBom(lib, d);
    const devLine = bom.find((l) => l.key === `device:${repeatableTray.id}`)!;
    const optLine = bom.find((l) => l.key === 'optic:osfp-800g-dr8')!;
    expect(devLine).toMatchObject({ qty: 8, unitW: repeatableTray.power.typicalW, notes: ['SRV1 x8'] });
    expect(optLine).toMatchObject({ qty: 32, unitW: 8 });
    expect(lineTotalW(optLine)).toBe(256);

    // 2. Tree Rack BOM & CSV export
    const tree = buildRackBomTree(lib, d)!;
    const treeOptic = treeLines(tree).find((l) => l.kind === 'optic')!;
    expect(treeOptic).toMatchObject({ qty: 32, unitW: 8 });
    const csv = bomTreeToCsv(tree);
    expect(csv).toContain('3,800G OSFP DR8 RHS,Optic,Acme DR8-800G-8W,32,,8,256,');

    // 3. RackMetrics: 8 * chassis typical/max W + 32 * 8 W, and 8 * chassis weight + 32 * 0.05 kg
    const rm = computeRackMetrics(lib, d);
    expect(rm.usedUnits).toBe(8);
    expect(rm.typicalW).toBe(8 * repeatableTray.power.typicalW + 32 * 8);
    expect(rm.maxW).toBe(8 * repeatableTray.power.maxW + 32 * 8);
    expect(rm.deviceWeightKg).toBeCloseTo(8 * repeatableTray.weightKg + 32 * 0.05, 6);

    // 4. DC Layout with 2 assigned racks: 16 trays and 64 optics (512 W optic draw)
    const layout: DcLayout = {
      id: 'dc1',
      name: 'DC 1',
      colos: [{
        id: 'colo-1',
        name: 'C01',
        x: 0,
        y: 0,
        room: { widthMm: 20000, depthMm: 20000 },
        whitespace: { x: 1000, y: 1000, widthMm: 18000, depthMm: 18000 },
        doors: [],
        facilities: [],
        aisles: [],
        trays: [],
        rows: [{ id: 'r1', name: 'Row 1', tileCount: 10, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 200, frontFacing: 'west' }],
        sequence: ['r1'],
      }],
      assignments: [
        { id: 'a1', designId: d.id, rowId: 'r1', startTile: 0, label: 'R1' },
        { id: 'a2', designId: d.id, rowId: 'r1', startTile: 1, label: 'R2' },
      ],
    };
    const designs = (id: string) => (id === d.id ? d : undefined);
    const dcBom = buildDcBom(lib, designs, layout);
    expect(dcBom.find((l) => l.key === `device:${repeatableTray.id}`)).toMatchObject({ qty: 16 });
    expect(dcBom.find((l) => l.key === 'optic:osfp-800g-dr8')).toMatchObject({ qty: 64, unitW: 8 });

    const dcM = computeDcMetrics(lib, designs, layout);
    expect(dcM.typicalW).toBe(16 * repeatableTray.power.typicalW + 64 * 8);
    expect(dcM.maxW).toBe(16 * repeatableTray.power.maxW + 64 * 8);
  });

  it('scales port-attached cables (AEC / MPO trunks) by Repeat = 8 and leaves non-repeatable placements at 1x', () => {
    const d = newDesign('d-aec', '8-Tray AEC Rack', 'network-48ru-600');
    const srv = newPlacement('srv1', repeatableTray.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' });
    srv.repeat = 8;
    srv.groupSettings = { [beGroupId]: { reach: 'AEC', cableId: 'aec-800g' } };
    d.placements.push(srv);
    d.bomItems = { 'aec-800g': aecSku.id };

    const bom = buildRackBom(lib, d);
    const cableLine = bom.find((l) => l.key === 'portcable:aec-800g')!;
    expect(cableLine).toMatchObject({ qty: 32, unitW: 9 });
    expect(lineTotalW(cableLine)).toBe(288);

    const rm = computeRackMetrics(lib, d);
    expect(rm.typicalW).toBe(8 * repeatableTray.power.typicalW + 32 * 9);
    expect(rm.maxW).toBe(8 * repeatableTray.power.maxW + 32 * 9);

    // Non-repeatable device ignores accidental `repeat > 1` (`repeatCount === 1`)
    const nonRepPlacement = { ...srv, deviceId: shippedTray.id, repeat: 8 };
    const nonRepCounts = portItemCounts(lib, shippedTray, nonRepPlacement);
    expect(nonRepCounts.cables.get('aec-800g')).toBe(4);
  });
});
