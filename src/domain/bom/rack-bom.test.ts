import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { computeRackMetrics } from '../design/metrics';
import { portItemCounts } from '../design/optics';
import { newPlacement, placementProblem } from '../design/placement';
import type { Placement } from '../design/types';
import type { ItemVariant } from '../items/types';
import { buildDcBom, computeDcMetrics } from '../layout/metrics';
import type { DcLayout } from '../layout/types';
import { bomTreeToCsv } from './csv';
import { buildRackBom } from './rack-bom';
import { buildRackBomTree, treeLines } from './rack-bom-tree';
import { lineTotalW } from './types';

const rackPlacement = (id: string, deviceId: string, label: string, position: number, repeat?: number): Placement => ({
  ...newPlacement(id, deviceId, label, { kind: 'rack', position, face: 'front' }),
  ...(repeat ? { repeat } : {}),
});

describe('rack BOM and power for direct-attach cables', () => {
  it('counts active cable ends in power and BOM without creating optic lines', () => {
    const frame = rackFrame({ id: 'rack-42', units: 42 });
    const sw = device({
      id: 'sw-osfp',
      power: { typicalW: 600, maxW: 900 },
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 8, speedGbps: 800, lanes: 8 })],
    });
    const lib = library({ devices: [sw], racks: [frame] });

    const placement = {
      ...newPlacement('s', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
      groupSettings: { osfp: { reach: 'AEC', cableId: 'aec-800g' } },
    };
    const design = rackDesign({ id: 'd', templateId: frame.id, placements: [placement] });

    const metrics = computeRackMetrics(lib, design);
    const aec = lib.cableMedia.get('aec-800g')!;
    expect(metrics.typicalW).toBe(sw.power.typicalW + 8 * aec.powerWPerEnd!);
    expect(buildRackBom(lib, design).find((l) => l.item === aec.name)).toMatchObject({
      qty: 8,
      unitW: aec.powerWPerEnd,
    });
    expect(buildRackBom(lib, design).some((l) => l.kind === 'optic')).toBe(false);
  });
});

describe('fillers and repeatable placements in rack BOM and metrics', () => {
  const frame = rackFrame({ id: 'rack-42', units: 42 });

  it('scales filler weight, units, and BOM quantity by repeat and excludes reserved space from BOM and weight', () => {
    const blanking = device({
      id: 'blanking-panel',
      name: 'Blanking Panel',
      category: 'blanking-panel',
      height: { units: 1 },
      weightKg: 0.5,
    });
    const brush = device({
      id: 'brush-panel',
      name: 'Brush Panel',
      category: 'brush-panel',
      height: { units: 1 },
      weightKg: 0.3,
    });
    const reserved = device({
      id: 'reserved',
      name: 'Empty (Reserved)',
      category: 'reserved',
      height: { units: 1 },
      weightKg: 0,
    });
    const fixedBlanking = device({
      id: 'bp-fixed',
      name: 'Fixed Blanking',
      category: 'blanking-panel',
      height: { units: 1 },
      repeatable: false,
    });
    const repSwitch = device({
      id: 'sw-rep',
      name: 'Repeatable Switch',
      category: 'switch',
      height: { units: 1 },
      weightKg: 8,
      power: { typicalW: 120, maxW: 180 },
      repeatable: true,
    });
    const fixedSwitch = device({
      id: 'sw-fixed',
      name: 'Fixed Switch',
      category: 'switch',
      height: { units: 1 },
    });
    const lib = library({
      devices: [blanking, brush, reserved, fixedBlanking, repSwitch, fixedSwitch],
      racks: [frame],
    });

    const dBlank = rackDesign({
      id: 'd-blank',
      templateId: frame.id,
      placements: [rackPlacement('b', blanking.id, 'BP1', 1, 3)],
    });
    expect(computeRackMetrics(lib, dBlank)).toMatchObject({
      usedUnits: 3,
      deviceCount: 3,
      typicalW: 0,
      deviceWeightKg: 1.5,
    });
    expect(buildRackBom(lib, dBlank).find((l) => l.kind === 'device')).toMatchObject({
      item: 'Blanking Panel',
      category: 'Blanking Panel',
      qty: 3,
    });

    const dBrush = rackDesign({
      id: 'd-brush',
      templateId: frame.id,
      placements: [
        rackPlacement('a', brush.id, 'BR1', 1),
        rackPlacement('b', brush.id, 'BR2', 2, 2),
        rackPlacement('c', brush.id, 'BR3', 4, 2),
      ],
    });
    expect(
      buildRackBom(lib, dBrush)
        .filter((l) => l.kind === 'device')
        .map((l) => [l.item, l.qty]),
    ).toEqual([['Brush Panel', 5]]);

    const dReserved = rackDesign({
      id: 'd-rsv',
      templateId: frame.id,
      placements: [rackPlacement('r', reserved.id, 'RSV1', 10, 4)],
    });
    expect(computeRackMetrics(lib, dReserved)).toMatchObject({
      usedUnits: 4,
      deviceCount: 0,
      typicalW: 0,
      deviceWeightKg: 0,
    });
    expect(buildRackBom(lib, dReserved).filter((l) => l.kind === 'device')).toEqual([]);

    const dOptIn = rackDesign({
      id: 'd-optin',
      templateId: frame.id,
      placements: [rackPlacement('a', repSwitch.id, 'SW1', 1, 3), rackPlacement('b', fixedBlanking.id, 'BP1', 4, 3)],
    });
    expect(computeRackMetrics(lib, dOptIn).usedUnits).toBe(4);

    const dRep = rackDesign({
      id: 'd-rep',
      templateId: frame.id,
      placements: [rackPlacement('a', repSwitch.id, 'X1', 1, 6)],
    });
    expect(computeRackMetrics(lib, dRep)).toMatchObject({
      usedUnits: 6,
      deviceCount: 6,
      typicalW: repSwitch.power.typicalW * 6,
      deviceWeightKg: repSwitch.weightKg * 6,
    });
    expect(buildRackBom(lib, dRep).find((x) => x.kind === 'device')).toMatchObject({
      item: repSwitch.name,
      qty: 6,
      unitW: repSwitch.power.typicalW,
    });
    expect(placementProblem(lib, dRep, fixedSwitch, { kind: 'rack', position: 6, face: 'front' })).toMatch(/Overlaps X1/);

    const dNonRep = rackDesign({
      id: 'd-nonrep',
      templateId: frame.id,
      placements: [rackPlacement('b', fixedSwitch.id, 'SW1', 1, 6)],
    });
    expect(computeRackMetrics(lib, dNonRep)).toMatchObject({ usedUnits: 1, deviceCount: 1 });
  });

  it('scales plugged optics and port-attached cables by Repeat across Rack BOM, BOM Tree CSV, RackMetrics, and DC Layout', () => {
    const frame48 = rackFrame({ id: 'rack-48', units: 48 });
    const fixedTray = device({
      id: 'gpu-tray-fixed',
      name: '1RU GPU Compute Tray',
      category: 'server',
      height: { units: 1 },
      weightKg: 25,
      power: { typicalW: 3000, maxW: 3600 },
      ports: [portGroup({ id: 'be', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
      repeatable: false,
    });
    const repeatableTray = device({
      ...fixedTray,
      id: 'gpu-tray-rep',
      name: '1RU GPU Compute Tray (Repeatable)',
      repeatable: true,
    });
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
      ...BUILTIN_CATALOG.optics.find((o) => o.id === 'osfp-800g-dr8')!,
      weightKg: 0.05,
    };
    const lib = library({
      devices: [fixedTray, repeatableTray],
      racks: [frame48],
      optics: [opticWithWeight],
      variants: [dr8Sku, aecSku],
    });

    const dOpt = rackDesign({
      id: 'd-opt',
      name: '8-Tray GPU Rack',
      templateId: frame48.id,
      placements: [
        {
          ...rackPlacement('srv1', repeatableTray.id, 'SRV1', 1, 8),
          groupSettings: { be: { reach: 'DR8', opticId: 'osfp-800g-dr8' } },
        },
      ],
      bomItems: { 'osfp-800g-dr8': dr8Sku.id },
    });

    const bom = buildRackBom(lib, dOpt);
    expect(bom.find((l) => l.key === `device:${repeatableTray.id}`)).toMatchObject({
      qty: 8,
      unitW: repeatableTray.power.typicalW,
      notes: ['SRV1 x8'],
    });
    const optLine = bom.find((l) => l.key === 'optic:osfp-800g-dr8')!;
    expect(optLine).toMatchObject({ qty: 32, unitW: 8 });
    expect(lineTotalW(optLine)).toBe(256);

    const tree = buildRackBomTree(lib, dOpt)!;
    expect(treeLines(tree).find((l) => l.kind === 'optic')).toMatchObject({ qty: 32, unitW: 8 });
    expect(bomTreeToCsv(tree)).toContain('3,800G OSFP DR8 RHS,Optic,Acme DR8-800G-8W,32,,8,256,');

    const rm = computeRackMetrics(lib, dOpt);
    expect(rm.usedUnits).toBe(8);
    expect(rm.typicalW).toBe(8 * repeatableTray.power.typicalW + 32 * 8);
    expect(rm.maxW).toBe(8 * repeatableTray.power.maxW + 32 * 8);
    expect(rm.deviceWeightKg).toBeCloseTo(8 * repeatableTray.weightKg + 32 * 0.05, 6);

    const layout: DcLayout = {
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
          facilities: [],
          aisles: [],
          trays: [],
          rows: [
            {
              id: 'r1',
              name: 'Row 1',
              tileCount: 10,
              tileWidthMm: 600,
              tileDepthMm: 1200,
              powerBudgetKw: 200,
              frontFacing: 'west',
            },
          ],
          sequence: ['r1'],
        },
      ],
      assignments: [
        { id: 'a1', designId: dOpt.id, rowId: 'r1', startTile: 0, label: 'R1' },
        { id: 'a2', designId: dOpt.id, rowId: 'r1', startTile: 1, label: 'R2' },
      ],
    };
    const designs = (id: string) => (id === dOpt.id ? dOpt : undefined);
    const dcBom = buildDcBom(lib, designs, layout);
    expect(dcBom.find((l) => l.key === `device:${repeatableTray.id}`)).toMatchObject({ qty: 16 });
    expect(dcBom.find((l) => l.key === 'optic:osfp-800g-dr8')).toMatchObject({ qty: 64, unitW: 8 });

    const dcM = computeDcMetrics(lib, designs, layout);
    expect(dcM.typicalW).toBe(16 * repeatableTray.power.typicalW + 64 * 8);
    expect(dcM.maxW).toBe(16 * repeatableTray.power.maxW + 64 * 8);

    const dAec = rackDesign({
      id: 'd-aec',
      name: '8-Tray AEC Rack',
      templateId: frame48.id,
      placements: [
        {
          ...rackPlacement('srv1', repeatableTray.id, 'SRV1', 1, 8),
          groupSettings: { be: { reach: 'AEC', cableId: 'aec-800g' } },
        },
      ],
      bomItems: { 'aec-800g': aecSku.id },
    });
    const aecLine = buildRackBom(lib, dAec).find((l) => l.key === 'portcable:aec-800g')!;
    expect(aecLine).toMatchObject({ qty: 32, unitW: 9 });
    expect(lineTotalW(aecLine)).toBe(288);

    const aecMetrics = computeRackMetrics(lib, dAec);
    expect(aecMetrics.typicalW).toBe(8 * repeatableTray.power.typicalW + 32 * 9);
    expect(aecMetrics.maxW).toBe(8 * repeatableTray.power.maxW + 32 * 9);

    const nonRepPlacement = { ...dAec.placements[0]!, deviceId: fixedTray.id, repeat: 8 };
    expect(portItemCounts(lib, fixedTray, nonRepPlacement).cables.get('aec-800g')).toBe(4);
  });
});
