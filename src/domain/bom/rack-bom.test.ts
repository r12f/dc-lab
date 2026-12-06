import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { planCable } from '../design/cable-assign';
import { computeRackMetrics } from '../design/metrics';
import { portItemCounts } from '../design/optics';
import { newPlacement, placementProblem } from '../design/placement';
import type { CableRun, Placement, RackDesign } from '../design/types';
import type { ItemVariant } from '../items/types';
import { buildDcBom, computeDcMetrics } from '../layout/metrics';
import type { DcLayout } from '../layout/types';
import type { Library } from '../library/library';
import type { CableMedia } from '../optics/types';
import { bomColumns, SI_HEADER } from './columns';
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

describe('rack BOM active cable and breakout power', () => {
  it('computes Unit W and Total W for SKU override, cable default, fixed item, active breakout, and passive DAC runs', () => {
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
    const aecFixedSku: ItemVariant = {
      id: 'aec-800g-11w',
      name: 'AEC-800G-11W',
      target: 'cable',
      itemId: 'aec-800g',
      vendor: 'Acme',
      model: 'AEC-800G-11W',
      specs: { typicalW: 11 },
      properties: {},
    };
    const aecCopyMedia: CableMedia = {
      schema: 'dc-lab/cable@1',
      id: 'aec-800g-copy',
      name: '800G OSFP AEC (copy)',
      type: 'aec',
      color: '#60a5fa',
      ends: { a: { count: 1, connector: 'OSFP' }, b: { count: 1, connector: 'OSFP' } },
      mapping: 'straight',
      speedGbps: 800,
      powerWPerEnd: 9,
      maxLengthM: 7,
    };
    const aecBreakoutMedia: CableMedia = {
      schema: 'dc-lab/cable@1',
      id: 'aec-800g-2x400g',
      name: '800G to 2x400G OSFP AEC',
      type: 'aec',
      color: '#38bdf8',
      ends: { a: { count: 1, connector: 'OSFP' }, b: { count: 2, connector: 'QSFP-DD' } },
      mapping: 'straight',
      speedGbps: 800,
      powerWPerEnd: 7,
      maxLengthM: 5,
    };

    const frame = rackFrame({ id: 'srv-48ru', units: 48, widthMm: 800 });
    const gpuSrv = device({
      id: 'gpu-srv',
      name: 'GPU Server',
      category: 'server',
      height: { units: 8, system: 'RU' },
      power: { typicalW: 6000, maxW: 8000 },
      ports: [portGroup({ id: 'be', label: 'BE', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const sw800 = device({
      id: 'sw-800',
      name: '800G Switch',
      category: 'switch',
      height: { units: 2, system: 'RU' },
      power: { typicalW: 1000, maxW: 1400 },
      ports: [portGroup({ id: 'osfp', label: 'OSFP', formFactor: 'OSFP', count: 16, speedGbps: 800, lanes: 8 })],
    });
    const sw400 = device({
      id: 'sw-400',
      name: '400G Switch',
      category: 'switch',
      ports: [portGroup({ id: 'qsfpdd', label: 'QSFP-DD', formFactor: 'QSFP-DD', count: 8, speedGbps: 400, lanes: 4 })],
    });

    const lib = library({
      devices: [gpuSrv, sw800, sw400],
      racks: [frame],
      cableMedia: [aecCopyMedia, aecBreakoutMedia],
      variants: [aecSku, aecFixedSku],
    });

    const d = rackDesign({
      id: 'd1',
      name: 'GPU Rack 1',
      templateId: frame.id,
      bomItems: { 'aec-800g@1.5': aecSku.id },
      placements: [
        newPlacement('srv', gpuSrv.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('sw', sw800.id, 'SW1', { kind: 'rack', position: 10, face: 'front' }),
        newPlacement('sw400', sw400.id, 'SW2', { kind: 'rack', position: 12, face: 'front' }),
      ],
      cables: [
        {
          id: 'c1',
          mediaId: 'aec-800g',
          from: [{ placementId: 'srv', portRef: 'be/1' }],
          to: [{ placementId: 'sw', portRef: 'osfp/1' }],
          route: 'left',
          lengthM: 1.5,
          quantity: 1,
        },
        {
          id: 'c2',
          mediaId: 'aec-800g',
          from: [{ placementId: 'srv', portRef: 'be/2' }],
          to: [{ placementId: 'sw', portRef: 'osfp/2' }],
          route: 'left',
          lengthM: 1.5,
          quantity: 1,
        },
        {
          id: 'c3',
          mediaId: 'aec-800g-copy',
          from: [{ placementId: 'srv', portRef: 'be/3' }],
          to: [{ placementId: 'sw', portRef: 'osfp/3' }],
          route: 'right',
          lengthM: 1.5,
          quantity: 1,
        },
        {
          id: 'c4',
          mediaId: 'aec-800g-copy',
          from: [{ placementId: 'srv', portRef: 'be/4' }],
          to: [{ placementId: 'sw', portRef: 'osfp/4' }],
          route: 'right',
          lengthM: 1.5,
          quantity: 1,
        },
        {
          id: 'c5',
          mediaId: 'aec-800g',
          from: [{ placementId: 'sw', portRef: 'osfp/9' }],
          to: [{ placementId: 'sw', portRef: 'osfp/10' }],
          route: 'left',
          lengthM: 1.5,
          quantity: 1,
          itemId: aecFixedSku.id,
        },
        {
          id: 'c6',
          mediaId: 'aec-800g-2x400g',
          from: [{ placementId: 'sw', portRef: 'osfp/11' }],
          to: [
            { placementId: 'sw400', portRef: 'qsfpdd/1' },
            { placementId: 'sw400', portRef: 'qsfpdd/2' },
          ],
          route: 'left',
          lengthM: 2,
          quantity: 2,
        },
        {
          id: 'c7',
          mediaId: 'dac-800g',
          from: [{ placementId: 'sw', portRef: 'osfp/14' }],
          to: [{ placementId: 'sw', portRef: 'osfp/15' }],
          route: 'left',
          lengthM: 1,
          quantity: 2,
        },
      ],
    });

    const flat = buildRackBom(lib, d).filter((l) => l.kind === 'cable');
    const byKey = new Map(flat.map((l) => [l.key, l]));

    expect(byKey.get('cable:aec-800g@1.5')).toMatchObject({ qty: 2, unitW: 18 });
    expect(lineTotalW(byKey.get('cable:aec-800g@1.5')!)).toBe(36);

    expect(byKey.get('cable:aec-800g-copy@1.5')).toMatchObject({ qty: 2, unitW: 18 });
    expect(lineTotalW(byKey.get('cable:aec-800g-copy@1.5')!)).toBe(36);

    expect(byKey.get(`cable:aec-800g@1.5#${aecFixedSku.id}`)).toMatchObject({ qty: 1, unitW: 22, itemFixed: true });

    expect(byKey.get('cable:aec-800g-2x400g@2')).toMatchObject({ qty: 2, unitW: 21 });
    expect(lineTotalW(byKey.get('cable:aec-800g-2x400g@2')!)).toBe(42);

    const uiTotalCol = bomColumns([]).find((c) => c.header === 'Total W')!;
    expect(byKey.get('cable:dac-800g@1')).toMatchObject({ qty: 2, unitW: 0 });
    expect(uiTotalCol.cell(byKey.get('cable:dac-800g@1')!)).toBe('');
    expect(uiTotalCol.cell(byKey.get('cable:aec-800g@1.5')!)).toBe(36);

    const tree = buildRackBomTree(lib, d)!;
    const treeCableMap = new Map(treeLines(tree).filter((l) => l.kind === 'cable').map((l) => [l.key, l]));
    expect(treeCableMap.get('cable:aec-800g@1.5')).toMatchObject({ qty: 2, unitW: 18 });
    expect(treeCableMap.get('cable:aec-800g-copy@1.5')).toMatchObject({ qty: 2, unitW: 18 });

    const csv = bomTreeToCsv(tree);
    expect(csv).toContain('2,800G OSFP AEC 1.5 m,Cable,Acme AEC-800G-9W,2,,18,36,');
    expect(csv).toContain('2,800G OSFP AEC (copy) 1.5 m,Cable,Generic 800G OSFP AEC (copy),2,,18,36,');
  });

  it('pairs trunk and breakout unwired port-attached cables within one rack without double-billing Qty', () => {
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
    const frame = rackFrame({ id: 'net-42ru', units: 42 });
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
    const lib = library({ devices: [sw, srv], racks: [frame], cableMedia: [breakoutAec4x100] });

    const combinedRack = rackDesign({
      id: 'combined',
      name: 'Combined Rack',
      templateId: frame.id,
      placements: [
        {
          ...newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 42, face: 'front' }),
          portSettings: { 'qsfpdd/1': { mode: '4x100G', reach: 'AEC', cableId: breakoutAec4x100.id } },
        },
        ...[1, 2, 3, 4].map((i) => ({
          ...newPlacement(`srv${i}`, srv.id, `SRV${i}`, {
            kind: 'rack' as const,
            position: (i - 1) * 2 + 1,
            face: 'front' as const,
          }),
          groupSettings: { qsfp28: { reach: 'AEC' as const, cableId: breakoutAec4x100.id } },
        })),
      ],
    });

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
    expect(combinedTreeLines.reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(50);
  });
});

function assertBomTreeParity(lib: Library, design: RackDesign): void {
  const flat = buildRackBom(lib, design);
  const tree = buildRackBomTree(lib, design)!;
  const lines = treeLines(tree);
  const metrics = computeRackMetrics(lib, design);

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

describe('buildRackBom', () => {
  const optic = BUILTIN_CATALOG.optics.find((o) => o.id === 'osfp-800g-2xdr4-ihs')!;
  const swOsfp = device({
    id: 'sw-osfp',
    name: '8x800G OSFP Switch',
    ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', heatSink: 'IHS', count: 8, speedGbps: 800, lanes: 8, breakoutModes: ['1x800G', '2x400G', '4x200G'] })],
  });
  const swQsfpdd = device({
    id: 'sw-qsfpdd',
    name: '32x400G QSFP-DD Switch',
    ports: [portGroup({ id: 'qsfpdd', formFactor: 'QSFP-DD', count: 32, speedGbps: 400, lanes: 8, breakoutModes: ['1x400G', '1x200G', '4x100G'] })],
  });
  const swSfp = device({
    id: 'sw-sfp',
    ports: [portGroup({ id: 'sfp28', formFactor: 'SFP28', count: 32, speedGbps: 25, lanes: 1, breakoutModes: ['1x25G', '1x10G'] })],
  });
  const swMgmt = device({
    id: 'sw-mgmt',
    ports: [portGroup({ id: 'rj45', formFactor: 'RJ45', count: 48, speedGbps: 1, lanes: 1 })],
  });
  const muxPanel = device({
    id: 'mux-panel',
    category: 'patch-panel',
    ports: [portGroup({ id: 'p68', formFactor: 'RJ45', count: 16, speedGbps: 0, lanes: 1 })],
  });
  const mmcHousing = device({
    id: 'fh-mmc',
    category: 'patch-panel',
    height: { units: 2 },
    ports: [
      portGroup({ id: 'ft1', formFactor: 'MMC-16', count: 18, speedGbps: 0, lanes: 16, cableGender: 'male', passThrough: { rearId: 'rt1', rearLabel: 'RT1', rearCableGender: 'female' } }),
      portGroup({ id: 'ft2', formFactor: 'MMC-16', count: 18, speedGbps: 0, lanes: 16, cableGender: 'male', passThrough: { rearId: 'rt2', rearLabel: 'RT2', rearCableGender: 'female' } }),
    ],
  });
  const mpo8Housing = device({
    id: 'fh-mpo8',
    category: 'patch-panel',
    height: { units: 2 },
    ports: [
      portGroup({ id: 'fc1', formFactor: 'MPO-8', count: 36, speedGbps: 0, lanes: 8, cableGender: 'female', passThrough: { rearId: 'rc1', rearLabel: 'RC1', rearCableGender: 'male' } }),
      portGroup({ id: 'fc2', formFactor: 'MPO-8', count: 36, speedGbps: 0, lanes: 8, cableGender: 'female' }),
    ],
  });
  const pdu0u = device({ id: 'pdu-0u', category: 'pdu', height: { units: 0 } });
  const mmfBreakout4xLc: CableMedia = {
    schema: 'dc-lab/cable@1',
    id: 'mpo12-4xlc-mmf-breakout',
    name: 'MPO-12F to 4x LC MMF (OM4) breakout (8F, Type B)',
    type: 'fiber-mm',
    fiberCount: 8,
    mapping: 'straight',
    polarity: 'B',
    color: '#22d3ee',
    ends: {
      a: { count: 1, connector: 'MPO-12', fibers: 8, gender: 'female' },
      b: { count: 4, connector: 'LC', fibers: 2 },
    },
  };
  const lib = library({
    devices: [swOsfp, swQsfpdd, swSfp, swMgmt, muxPanel, mmcHousing, mpo8Housing, pdu0u],
    cableMedia: [mmfBreakout4xLc],
  });

  it('includes devices and per-port optics in flat BOM totals', () => {
    const d = rackDesign({
      id: 'd',
      templateId: 'network-42ru-600-sidepods',
      placements: [
        { ...newPlacement('p1', swOsfp.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }), groupSettings: { osfp: { mode: '2x400G', reach: '2xDR4', opticId: optic.id } } },
        newPlacement('p2', pdu0u.id, 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
      ],
    });
    const bom = buildRackBom(lib, d);
    expect(bom.find((l) => l.kind === 'optic')?.qty).toBe(8);
    expect(bom.filter((l) => l.kind === 'device')).toHaveLength(2);
  });

  it('consolidates paired breakout port-attached cables and deducts in-rack wired legs before rounding', () => {
    const por = rackDesign({
      id: 'por',
      templateId: 'network-42ru-600',
      placements: [
        { ...newPlacement('pp1', mmcHousing.id, 'PP1', { kind: 'rack', position: 41, face: 'front' }), groupSettings: { rt1: { cableId: 'mmc16-288f-trunk-smf' } } },
        { ...newPlacement('tg1', swOsfp.id, 'TG1', { kind: 'rack', position: 39, face: 'front' }), groupSettings: { osfp: { mode: '4x200G', reach: 'DR4', opticId: 'osfp-800g-dr4-ihs', cableId: 'mpo12-4xlc-smf-breakout' } } },
        { ...newPlacement('sw1', swQsfpdd.id, 'SW1', { kind: 'rack', position: 37, face: 'front' }), groupSettings: { qsfpdd: { mode: '1x200G', reach: 'FR4', opticId: 'qsfp56-200g-fr4', cableId: 'mpo12-4xlc-smf-breakout' } } },
      ],
    });
    assertBomTreeParity(lib, por);
    const flat = buildRackBom(lib, por);
    expect(flat.find((l) => l.key === 'portcable:mmc16-288f-trunk-smf')?.qty).toBe(1);
    expect(flat.find((l) => l.key === 'portcable:mpo12-4xlc-smf-breakout')?.qty).toBe(8);

    const planned = planCable(
      lib,
      por,
      [{ placementId: 'tg1', portRef: 'osfp/1' }],
      [1, 2, 3, 4].map((i) => ({ placementId: 'sw1', portRef: `qsfpdd/${i}` })),
      'mpo12-4xlc-smf-breakout',
      'left',
    );
    expect(planned.error).toBeUndefined();
    const wired = { ...por, cables: [{ id: 'r1', ...planned.runs[0]! }] };
    assertBomTreeParity(lib, wired);
    const wiredFlat = buildRackBom(lib, wired);
    expect(wiredFlat.find((l) => l.key === 'portcable:mpo12-4xlc-smf-breakout')?.qty).toBe(7);
    expect(wiredFlat.find((l) => l.key.startsWith('cable:mpo12-4xlc-smf-breakout@'))?.qty).toBe(1);
  });

  it('divides and pairs multi-connector trunks, Y-cables, shuffles, MMF breakouts, and octal copper port-attached cables', () => {
    const trunkShuffleRack = rackDesign({
      id: 'ts-rack',
      templateId: 'network-42ru-600',
      placements: [
        {
          ...newPlacement('pp-mmc', mmcHousing.id, 'PP1', { kind: 'rack', position: 41, face: 'front' }),
          groupSettings: {
            rt1: { cableId: 'mmc16-144f-trunk-smf' },
            rt2: { cableId: 'mmc16-mpo8-160f-trunk-smf' },
            ft1: { cableId: 'mmc16-2xmpo8-y-smf' },
            ft2: { cableId: 'mmc16-to-mpo8-smf' },
          },
        },
        {
          ...newPlacement('pp-mpo', mpo8Housing.id, 'PP2', { kind: 'rack', position: 39, face: 'front' }),
          groupSettings: {
            rc1: { cableId: 'mpo8-160f-trunk-smf' },
            fc1: { cableId: 'mmc16-mpo8-160f-trunk-smf' },
            fc2: { cableId: 'mmc16-2xmpo8-y-smf' },
          },
        },
        {
          ...newPlacement('sw-dr4', swQsfpdd.id, 'SW1', { kind: 'rack', position: 37, face: 'front' }),
          groupSettings: { qsfpdd: { reach: 'DR4', cableId: 'mpo8-4x4-shuffle-smf' } },
          portSettings: Object.fromEntries(Array.from({ length: 18 }, (_, i) => [`qsfpdd/${i + 1}`, { reach: 'DR4', cableId: 'mmc16-to-mpo8-smf' }])),
        },
      ],
    });
    assertBomTreeParity(lib, trunkShuffleRack);
    const tsBom = buildRackBom(lib, trunkShuffleRack);
    expect(tsBom.find((l) => l.key === 'portcable:mmc16-144f-trunk-smf')?.qty).toBe(2);
    expect(tsBom.find((l) => l.key === 'portcable:mpo8-160f-trunk-smf')?.qty).toBe(2);
    expect(tsBom.find((l) => l.key === 'portcable:mmc16-mpo8-160f-trunk-smf')?.qty).toBe(2);
    expect(tsBom.find((l) => l.key === 'portcable:mmc16-2xmpo8-y-smf')?.qty).toBe(18);
    expect(tsBom.find((l) => l.key === 'portcable:mmc16-to-mpo8-smf')?.qty).toBe(18);
    expect(tsBom.find((l) => l.key === 'portcable:mpo8-4x4-shuffle-smf')?.qty).toBe(4);

    const mixedMediaRack = rackDesign({
      id: 'mm-rack',
      templateId: 'network-42ru-600',
      placements: [
        { ...newPlacement('sw-spine', swOsfp.id, 'TG1', { kind: 'rack', position: 41, face: 'front' }), groupSettings: { osfp: { mode: '4x200G', reach: '2xDR4', cableId: 'mpo8-4x2-shuffle-smf' } } },
        { ...newPlacement('sw-leaf', swQsfpdd.id, 'SW1', { kind: 'rack', position: 39, face: 'front' }), groupSettings: { qsfpdd: { mode: '1x200G', reach: 'DR4', cableId: 'mpo8-4x2-shuffle-smf' } } },
        {
          ...newPlacement('sw-mmf-a', swQsfpdd.id, 'SW2', { kind: 'rack', position: 37, face: 'front' }),
          portSettings: Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`qsfpdd/${i + 1}`, { mode: '4x100G', reach: 'SR4', cableId: mmfBreakout4xLc.id }])),
        },
        {
          ...newPlacement('sw-mmf-b', swSfp.id, 'SW3', { kind: 'rack', position: 35, face: 'front' }),
          portSettings: Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`sfp28/${i + 1}`, { mode: '1x10G', reach: 'SR', cableId: mmfBreakout4xLc.id }])),
        },
        { ...newPlacement('sw-mgmt', swMgmt.id, 'MGMT1', { kind: 'rack', position: 33, face: 'front' }), groupSettings: { rj45: { cableId: 'async-octal-68pin-8xrj45' } } },
        { ...newPlacement('mux1', muxPanel.id, 'MUX1', { kind: 'rack', position: 31, face: 'front' }), groupSettings: { p68: { cableId: 'async-octal-68pin-8xrj45' } } },
      ],
    });
    assertBomTreeParity(lib, mixedMediaRack);
    const mmBom = buildRackBom(lib, mixedMediaRack);
    expect(mmBom.find((l) => l.key === 'portcable:mpo8-4x2-shuffle-smf')?.qty).toBe(8);
    expect(mmBom.find((l) => l.key === `portcable:${mmfBreakout4xLc.id}`)?.qty).toBe(8);
    expect(mmBom.find((l) => l.key === 'portcable:async-octal-68pin-8xrj45')?.qty).toBe(8);
  });

  it('resolves BOM vendor/model and item properties from picked variants or falls back to Generic', () => {
    const sw = device({ id: 'sw-osfp', name: 'OSFP Switch' });
    const frame = rackFrame({ id: 'rack-42' });
    const acme = {
      id: 'a1',
      name: 'Acme X',
      target: 'device' as const,
      itemId: sw.id,
      vendor: 'Acme',
      model: 'SW-6400',
      properties: { lead: 12 },
    };
    const lib = library({
      devices: [sw],
      racks: [frame],
      variants: [acme],
      builtinProperties: { [`${sw.id}--generic`]: { lead: 3 } },
    });
    const d = rackDesign({
      id: 'd',
      templateId: frame.id,
      placements: [
        newPlacement('p1', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('p2', sw.id, 'SW2', { kind: 'rack', position: 3, face: 'front' }),
      ],
    });
    const lines = (x: typeof d) =>
      buildRackBom(lib, x)
        .filter((l) => l.kind === 'device')
        .map((l) => [l.vendorModel, l.qty, l.properties?.lead, l.pickKey, l.itemId]);

    expect(lines(d)).toEqual([['Generic OSFP Switch', 2, 3, sw.id, `${sw.id}--generic`]]);
    expect(lines({ ...d, bomItems: { [sw.id]: 'a1' } })).toEqual([['Acme SW-6400', 2, 12, sw.id, 'a1']]);
  });

  it('uses a picked rack template vendor item on the rack frame line in flat and tree BOMs', () => {
    const frame = rackFrame({ id: 'rk-42', name: '42RU Frame', units: 42 });
    const base = library({ racks: [frame] });
    expect(base.variants.of(frame.id)[0]?.target).toBe('rack');

    const item: ItemVariant = {
      id: 'r1',
      name: 'Acme RK-48',
      target: 'rack',
      itemId: frame.id,
      vendor: 'Acme',
      model: 'RK-48',
      properties: { pn: 'P-1' },
    };
    const libWithItem = library({ racks: [frame], variants: [item] });
    const d = rackDesign({ id: 'd', name: 'D', templateId: frame.id, bomItems: { [frame.id]: item.id } });
    const flat = buildRackBom(libWithItem, d).find((l) => l.kind === 'rack')!;
    expect([flat.vendorModel, flat.properties?.pn]).toEqual(['Acme RK-48', 'P-1']);
    const frameNode = buildRackBomTree(libWithItem, d)!.children[0]!.line!;
    expect([frameNode.vendorModel, frameNode.properties?.pn]).toEqual(['Acme RK-48', 'P-1']);
  });

  it('separates cable runs with fixed itemId from BOM-picked lines and exposes SI-adjustable flags', () => {
    const frame = rackFrame({ id: 'rk-42', units: 42 });
    const cord = (id: string, model: string): ItemVariant => ({
      id,
      name: model,
      target: 'cable',
      itemId: 'mpo8-smf',
      vendor: 'V',
      model,
      properties: {},
    });
    const run = (id: string, itemId?: string): CableRun => ({
      id,
      from: [],
      to: [],
      route: 'left',
      mediaId: 'mpo8-smf',
      lengthM: 2,
      quantity: 1,
      ...(itemId ? { itemId } : {}),
    });
    const libWithCords = library({ racks: [frame], variants: [cord('red', 'RED'), cord('blue', 'BLUE')] });
    const baseDesign = rackDesign({
      id: 'd',
      name: 'D',
      templateId: frame.id,
      cables: [run('a', 'red'), run('b'), run('c')],
      bomItems: { 'mpo8-smf@2': 'blue' },
    });

    const lines = buildRackBom(libWithCords, baseDesign)
      .filter((l) => l.kind === 'cable')
      .map((l) => [l.vendorModel, l.qty, !!l.itemFixed, l.pickKey]);
    expect(lines).toEqual([
      ['V RED', 1, true, undefined],
      ['V BLUE', 2, false, 'mpo8-smf@2'],
    ]);
    expect(
      treeLines(buildRackBomTree(libWithCords, baseDesign))
        .filter((l) => l.kind === 'cable')
        .map((l) => l.vendorModel)
        .sort(),
    ).toEqual(['V BLUE', 'V RED']);

    const withSi = { ...baseDesign, bomSiAdjustable: { 'mpo8-smf@2': true } };
    const siLines = buildRackBom(libWithCords, withSi).filter((l) => l.kind === 'cable');
    expect(siLines.map((l) => [l.vendorModel, !!l.siAdjustable])).toEqual([
      ['V RED', false],
      ['V BLUE', true],
    ]);
    const col = bomColumns([]).find((c) => c.header === SI_HEADER)!;
    expect(siLines.map((l) => col.cell(l))).toEqual(['', 'Yes']);
  });
});

describe('CDU and Chiller pump power and repeatable cooling scaling', () => {
  const frame48 = rackFrame({ id: 'rk-48', units: 48 });
  const chillerFrame = rackFrame({ id: 'rk-chiller', units: 48 });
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
  const lib = library({
    racks: [frame48, chillerFrame],
    devices: [gpuServer, inRackCdu, inRowChiller],
    variants: [cduVendorSku],
  });

  it('includes CDU and Chiller pumpW in Rack BOM, Rack BOM Tree, and CSV exports, matching computeRackMetrics', () => {
    const d = rackDesign({
      id: 'lgrk',
      name: 'Liquid GPU Rack',
      abbr: 'LGRK',
      templateId: frame48.id,
      placements: [
        rackPlacement('srv1', gpuServer.id, 'SRV1', 1),
        rackPlacement('cdu1', inRackCdu.id, 'CDU1', 9),
      ],
    });

    const m = computeRackMetrics(lib, d);
    expect(m.typicalW).toBe(8500 + 1200);
    expect(m.coolingCapacityKw).toBe(70);

    const bom = buildRackBom(lib, d);
    const cduLine = bom.find((l) => l.itemTypeId === inRackCdu.id)!;
    expect(cduLine).toMatchObject({ category: 'CDU', qty: 1, unitW: 1200 });
    expect(lineTotalW(cduLine)).toBe(1200);
    expect(bom.reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(m.typicalW);

    const tree = buildRackBomTree(lib, d)!;
    const treeCdu = treeLines(tree).find((l) => l.itemTypeId === inRackCdu.id)!;
    expect(treeCdu.unitW).toBe(1200);
    expect(lineTotalW(treeCdu)).toBe(1200);
    expect(bomTreeToCsv(tree)).toContain(
      '2,In-Rack CDU 70kW (1.2kW Pump),CDU,Generic In-Rack CDU 70kW (1.2kW Pump),1,,1200,1200,CDU1',
    );

    const chillerRack = rackDesign({
      id: 'chrk',
      name: 'Chiller Rack',
      templateId: chillerFrame.id,
      placements: [rackPlacement('ch1', inRowChiller.id, 'CH1', 1)],
    });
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

  it('scales cooling capacity and pump power on repeatable CDUs and honors vendor SKU power overrides without double-counting pumpW', () => {
    const repeated = rackDesign({
      id: 'lgrk2',
      name: 'Liquid GPU Rack x2 CDU',
      templateId: frame48.id,
      placements: [
        rackPlacement('srv1', gpuServer.id, 'SRV1', 1),
        rackPlacement('cdu1', inRackCdu.id, 'CDU1', 9, 2),
      ],
    });

    const m = computeRackMetrics(lib, repeated);
    expect(m.usedUnits).toBe(8 + 8);
    expect(m.coolingCapacityKw).toBe(140);
    expect(m.typicalW).toBe(8500 + 2 * 1200);

    const bom = buildRackBom(lib, repeated);
    const cduLine = bom.find((l) => l.itemTypeId === inRackCdu.id)!;
    expect(cduLine).toMatchObject({ qty: 2, unitW: 1200 });
    expect(lineTotalW(cduLine)).toBe(2400);
    expect(bom.reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(m.typicalW);

    const withSku = { ...repeated, bomItems: { [inRackCdu.id]: cduVendorSku.id } };
    const skuMetrics = computeRackMetrics(lib, withSku);
    expect(skuMetrics.coolingCapacityKw).toBe(140);
    expect(skuMetrics.typicalW).toBe(8500 + 2 * 1500);
    expect(skuMetrics.maxW).toBe(10200 + 2 * 1800);
    const skuLine = buildRackBom(lib, withSku).find((l) => l.itemTypeId === inRackCdu.id)!;
    expect(skuLine).toMatchObject({ vendorModel: 'CoolCorp CDU-70-PRO', qty: 2, unitW: 1500 });
    expect(lineTotalW(skuLine)).toBe(3000);
  });
});
