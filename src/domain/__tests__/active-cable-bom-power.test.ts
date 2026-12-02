import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { computeRackMetrics } from '../design/metrics';
import { buildRackBom } from '../bom/rack-bom';
import { buildRackBomTree, treeLines } from '../bom/rack-bom-tree';
import { bomColumns } from '../bom/columns';
import { bomToCsv, bomTreeToCsv } from '../bom/csv';
import { lineTotalW } from '../bom/types';
import { crossCablePowerByAssignment, crossPairLengths } from '../layout/cross-cables';
import { buildDcBom, buildDcBomGroups, computeDcMetrics } from '../layout/metrics';
import { computeFacilityLoads } from '../layout/facility-load';
import { infraGroups } from '../layout/infra';
import { computeFloorPlan } from '../layout/floor-plan';
import { RowDrawing } from '../../features/layout/row-drawing';
import { rackSummary } from '../../features/layout/rack-summary';
import { formatPower } from '../units';
import type { CableMedia } from '../optics/types';
import type { ItemVariant } from '../items/types';
import type { CableRun, RackDesign } from '../design/types';
import type { DcLayout } from '../layout/types';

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

const aecCopyMedia: CableMedia = {
  schema: 'dc-lab/cable@1',
  id: 'aec-800g-copy',
  name: '800G OSFP AEC (copy)',
  type: 'aec',
  color: '#60a5fa',
  ends: {
    a: { count: 1, connector: 'OSFP' },
    b: { count: 1, connector: 'OSFP' },
  },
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
  ends: {
    a: { count: 1, connector: 'OSFP' },
    b: { count: 2, connector: 'QSFP-DD' },
  },
  mapping: 'straight',
  speedGbps: 800,
  powerWPerEnd: 7,
  maxLengthM: 5,
};

const aocLowWattSku: ItemVariant = {
  id: 'aoc-800g-6w',
  name: 'AOC-800G-6W',
  target: 'cable',
  itemId: 'aoc-800g',
  vendor: 'Acme',
  model: 'AOC-800G-6W',
  specs: { typicalW: 6 },
  properties: {},
};

function makeTestLib(): Library {
  return new Library(BUILTIN_CATALOG_FOR_TESTS, {
    ...emptyProject(),
    cableMedia: [aecCopyMedia, aecBreakoutMedia],
    variants: [aecSku, aecFixedSku, aocSku, aocLowWattSku],
  });
}

function makeGpuRackDesign(id = 'd1', name = 'GPU Rack 1'): RackDesign {
  const d = newDesign(id, name, 'server-48ru-800');
  const srv = newPlacement('srv', 'gpu-server-8ru-4x800g', 'SRV1', { kind: 'rack', position: 1, face: 'front' });
  const sw = newPlacement('sw', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 10, face: 'front' });
  d.placements.push(srv, sw);
  const runs: CableRun[] = [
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
  ];
  d.cables.push(...runs);
  d.bomItems = { 'aec-800g@1.5': aecSku.id };
  d.crossRack = [5, 6, 7, 8].map((idx) => ({ placementId: 'sw', portRef: `osfp/${idx}` }));
  return d;
}

describe('active cable (AEC / AOC) power in Rack Designer and DC Layout BOMs and metrics', () => {
  it('computes Unit W and Total W for in-rack AEC/AOC assemblies (SKU override, cable type default, fixed item, breakout, passive)', () => {
    const lib = makeTestLib();
    const d = makeGpuRackDesign();
    d.placements.push(newPlacement('sw400', 'switch-32x400g-qsfpdd', 'SW2', { kind: 'rack', position: 12, face: 'front' }));
    d.cables.push(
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
    );

    const flat = buildRackBom(lib, d).filter((l) => l.kind === 'cable');
    const byKey = new Map(flat.map((l) => [l.key, l]));

    // 2x 800G OSFP AEC 1.5 m with picked 9 W/end SKU -> Unit W = 18, Total W = 36
    expect(byKey.get('cable:aec-800g@1.5')).toMatchObject({ qty: 2, unitW: 18 });
    expect(lineTotalW(byKey.get('cable:aec-800g@1.5')!)).toBe(36);

    // 2x 800G OSFP AEC (copy) 1.5 m with 9 W/end on the cable type (Generic item) -> Unit W = 18, Total W = 36
    expect(byKey.get('cable:aec-800g-copy@1.5')).toMatchObject({ qty: 2, unitW: 18 });
    expect(lineTotalW(byKey.get('cable:aec-800g-copy@1.5')!)).toBe(36);

    // Fixed item override (11 W/end * 2 ends = 22 W)
    expect(byKey.get(`cable:aec-800g@1.5#${aecFixedSku.id}`)).toMatchObject({ qty: 1, unitW: 22, itemFixed: true });

    // 1-to-2 active breakout cable (7 W/end * 3 ends = 21 W/assembly, qty 2 -> Total W = 42)
    expect(byKey.get('cable:aec-800g-2x400g@2')).toMatchObject({ qty: 2, unitW: 21 });
    expect(lineTotalW(byKey.get('cable:aec-800g-2x400g@2')!)).toBe(42);

    // Passive copper DAC stays 0 W (blank in UI Total W column)
    const uiTotalCol = bomColumns([]).find((c) => c.header === 'Total W')!;
    expect(byKey.get('cable:dac-800g@1')).toMatchObject({ qty: 2, unitW: 0 });
    expect(uiTotalCol.cell(byKey.get('cable:dac-800g@1')!)).toBe('');
    expect(uiTotalCol.cell(byKey.get('cable:aec-800g@1.5')!)).toBe(36);

    // Tree BOM and CSV export match flat BOM power figures
    const tree = buildRackBomTree(lib, d)!;
    const treeCableMap = new Map(treeLines(tree).filter((l) => l.kind === 'cable').map((l) => [l.key, l]));
    expect(treeCableMap.get('cable:aec-800g@1.5')).toMatchObject({ qty: 2, unitW: 18 });
    expect(treeCableMap.get('cable:aec-800g-copy@1.5')).toMatchObject({ qty: 2, unitW: 18 });

    const csv = bomTreeToCsv(tree);
    expect(csv).toContain('2,800G OSFP AEC 1.5 m,Cable,Acme AEC-800G-9W,2,,18,36,');
    expect(csv).toContain('2,800G OSFP AEC (copy) 1.5 m,Cable,Generic 800G OSFP AEC (copy),2,,18,36,');
  });

  it('includes in-rack active cable power in computeRackMetrics, capacity warnings, and avoids double-counting with port settings', () => {
    const lib = makeTestLib();
    const d = makeGpuRackDesign();
    const srv = lib.devices.get('gpu-server-8ru-4x800g')!;
    const sw = lib.devices.get('switch-64x800g-osfp')!;

    // Base devices + 2x18 W + 2x18 W = +72 W
    const m = computeRackMetrics(lib, d);
    expect(m.typicalW).toBe(srv.power.typicalW + sw.power.typicalW + 72);
    expect(m.maxW).toBe(srv.power.maxW + sw.power.maxW + 72);

    // Active cable power triggers supply capacity warning when in-rack AC PDU capacity sits between device maxW and device+cable maxW
    const basePdu = lib.devices.get('pdu-horizontal-2ru-3ph')!;
    const tightPduLib = new Library(BUILTIN_CATALOG_FOR_TESTS, {
      ...emptyProject(),
      cableMedia: [aecCopyMedia],
      variants: [aecSku],
      devices: [
        {
          ...basePdu,
          id: 'tight-pdu',
          name: 'Tight Rack PDU',
          power: { typicalW: 0, maxW: 0, capacityW: srv.power.maxW + sw.power.maxW + 20 },
        },
      ],
    });
    const withPdu: RackDesign = {
      ...d,
      placements: [
        ...d.placements,
        newPlacement('pdu', 'tight-pdu', 'PDU1', { kind: 'rack', position: 20, face: 'front' }),
      ],
    };
    expect(computeRackMetrics(tightPduLib, withPdu).warnings.some((w) => w.includes('exceeds supply capacity'))).toBe(true);

    // Setting Reach = AEC on SW1's port group while osfp/1..4 are wired in design.cables does NOT double-count those 4 ends
    const withGroupAec: RackDesign = {
      ...d,
      bomItems: { ...d.bomItems, 'aec-800g': aecSku.id },
      placements: d.placements.map((p) =>
        p.id === 'sw' ? { ...p, groupSettings: { osfp: { reach: 'AEC', cableId: 'aec-800g' } } } : p,
      ),
    };
    const portCableLine = buildRackBom(lib, withGroupAec).find((l) => l.key === 'portcable:aec-800g')!;
    // 64 total OSFP ports on SW1 minus 4 ports wired in design.cables = 60 unwired port-attached ends
    expect(portCableLine.qty).toBe(60);
    expect(portCableLine.unitW).toBe(9);
    const mNoDouble = computeRackMetrics(lib, withGroupAec);
    expect(mNoDouble.typicalW).toBe(srv.power.typicalW + sw.power.typicalW + 72 + 60 * 9);
  });

  it('includes cross-rack AOC/AEC power in DC BOM, DC totals, row budgets, facility PDU loads, sidecars, and rack summaries', () => {
    const lib = makeTestLib();
    const d = makeGpuRackDesign();
    const designs = (id: string) => (id === d.id ? d : undefined);
    const baseRackM = computeRackMetrics(lib, d);

    const baseLayout: DcLayout = {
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
      }],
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
    const layout: DcLayout = {
      ...baseLayout,
      bomItems: { [`aoc-800g@${len}`]: aocSku.id },
    };

    // 1. DC BOM Cross-rack cables: 4x 800G OSFP AOC -> Unit W = 24, Total W = 96
    const groups = buildDcBomGroups(lib, designs, layout);
    expect(groups.dc.crossRack).toHaveLength(1);
    expect(groups.dc.crossRack[0]).toMatchObject({
      item: `800G OSFP AOC ${len} m`,
      vendorModel: 'Acme AOC-800G-12W',
      qty: 4,
      unitW: 24,
    });
    expect(lineTotalW(groups.dc.crossRack[0])).toBe(96);

    const dcCsv = bomToCsv(buildDcBom(lib, designs, layout));
    expect(dcCsv).toContain(`800G OSFP AOC ${len} m,Cable,Acme AOC-800G-12W,4,,24,96,cross-rack`);

    // 2. DC metrics: 4 ends in R1 (+48 W) and 4 ends in R2 (+48 W), +96 W across the DC
    const dcM = computeDcMetrics(lib, designs, layout);
    expect(dcM.rows[0].typicalW).toBe(baseRackM.typicalW + 48);
    expect(dcM.rows[1].typicalW).toBe(baseRackM.typicalW + 48);
    expect(dcM.typicalW).toBe(2 * baseRackM.typicalW + 96);
    expect(dcM.maxW).toBe(2 * baseRackM.maxW + 96);

    // Row 1 budget and PDU-1 capacity are both exceeded once the +48 W cross-rack AOC draw is accounted for
    expect(dcM.warnings.some((w) => w.startsWith('Row 1:') && w.includes('exceeds'))).toBe(true);
    expect(dcM.warnings.some((w) => w.startsWith('PDU-1: feeds') && w.includes('but max is'))).toBe(true);

    // 3. Facility PDU demand and rack hover summary reflect each rack's +48 W cross-rack share
    const loads = computeFacilityLoads(lib, designs, layout);
    expect(loads.rowDemandKw.get('r1')).toBeCloseTo((baseRackM.maxW + 48) / 1000, 6);
    expect(loads.rowDemandKw.get('r2')).toBeCloseTo((baseRackM.maxW + 48) / 1000, 6);

    const summaryLines = rackSummary(lib, designs, layout.assignments[0], layout);
    expect(summaryLines).toContain(
      `Power ${formatPower(baseRackM.typicalW + 48)} typ / ${formatPower(baseRackM.maxW + 48)} max`,
    );

    // 4. Sidecar CDU / Power infraGroups include cross-rack active plug power on served IT racks
    const cduSidecarDesign = newDesign('cdu', 'CDU Sidecar', 'cdu-rack-sidecar');
    const powerSidecarDesign = newDesign('pwr', 'Power Sidecar', 'power-rack-48ru');
    const busbarRackDesign: RackDesign = {
      ...newDesign('d-busbar', 'Busbar GPU Rack', 'mgx-48ru'),
      placements: [
        newPlacement('tray', 'gpu-tray-1ru-lc-4x800g', 'GPU1', { kind: 'rack', position: 1, face: 'front' }),
      ],
      crossRack: [1, 2, 3, 4].map((idx) => ({ placementId: 'tray', portRef: `be/${idx}` })),
    };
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
    expect(cduGroups[0].loadKw).toBeCloseTo((baseRackM.maxW + 48) / 1000, 6);
    const pwrGroups = infraGroups(lib, designsWithSidecars, layoutWithSidecarSku, 'power');
    expect(pwrGroups).toHaveLength(1);
    expect(pwrGroups[0].loadKw).toBeCloseTo((busbarRackM.busbarMaxW + 48) / 1000, 6);
  });

  it('replaces port-attached cable power when cross-rack ports use 0 W or lower-wattage cables', () => {
    const lib = makeTestLib();
    const base = makeGpuRackDesign();
    const withGroupAec: RackDesign = {
      ...base,
      bomItems: { ...base.bomItems, 'aec-800g': aecSku.id },
      placements: base.placements.map((p) =>
        p.id === 'sw' ? { ...p, groupSettings: { osfp: { reach: 'AEC', cableId: 'aec-800g' } } } : p,
      ),
    };
    const designs = (id: string) => (id === withGroupAec.id ? withGroupAec : undefined);
    const baseRackM = computeRackMetrics(lib, withGroupAec);

    const makeCrossLayout = (mediaId: string, bomItems?: Record<string, string>): DcLayout => ({
      id: 'dc-delta',
      name: 'DC Delta',
      colos: [{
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
      }],
      assignments: [
        { id: 'a1', designId: withGroupAec.id, rowId: 'r1', startTile: 0, label: 'R1' },
        { id: 'a2', designId: withGroupAec.id, rowId: 'r2', startTile: 0, label: 'R2' },
      ],
      crossCables: [5, 6, 7, 8].map((idx, i) => ({
        id: `xc${i + 1}`,
        mediaId,
        from: [{ assignmentId: 'a1', placementId: 'sw', portRef: `osfp/${idx}` }],
        to: [{ assignmentId: 'a2', placementId: 'sw', portRef: `osfp/${idx}` }],
      })),
      bomItems,
    });

    // 1. Passive 0 W/end DAC replaces 4x 9 W/end port-attached AEC ends per rack (-36 W/rack)
    const dacLayout = makeCrossLayout('dac-800g');
    const dacDelta = crossCablePowerByAssignment(lib, designs, dacLayout);
    expect(dacDelta.get('a1')).toBe(-36);
    expect(dacDelta.get('a2')).toBe(-36);
    expect(computeDcMetrics(lib, designs, dacLayout).typicalW).toBe(2 * (baseRackM.typicalW - 36));

    // 2. Generic 0 W/end AOC before DC BOM SKU selection also deducts 36 W/rack
    const genericAocLayout = makeCrossLayout('aoc-800g');
    expect(crossCablePowerByAssignment(lib, designs, genericAocLayout).get('a1')).toBe(-36);

    // 3. Lower-wattage 6 W/end AOC SKU against 9 W/end port-attached AEC yields -12 W/rack (4 * (6 - 9))
    const len = crossPairLengths(lib, designs, genericAocLayout).get('a1|a2')!;
    const lowWattLayout = makeCrossLayout('aoc-800g', { [`aoc-800g@${len}`]: aocLowWattSku.id });
    const lowDelta = crossCablePowerByAssignment(lib, designs, lowWattLayout);
    expect(lowDelta.get('a1')).toBe(-12);
    expect(lowDelta.get('a2')).toBe(-12);
    expect(computeDcMetrics(lib, designs, lowWattLayout).typicalW).toBe(2 * (baseRackM.typicalW - 12));
  });

  it('deducts cross-rack-wired port-attached legs from portcable lines in buildDcBom and omits zero-qty lines', () => {
    const lib = makeTestLib();
    const base = makeGpuRackDesign();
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
      colos: [{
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
      }],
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
    const layout: DcLayout = {
      ...baseLayout,
      bomItems: { [`aoc-800g@${len}`]: aocSku.id },
    };

    // 3 racks * 60 unwired port-attached legs = 180, minus 4 cross-rack legs on R1 and 4 on R2 (R3 unconnected) = 172
    const dcBom = buildDcBom(lib, designs, layout);
    const portCable = dcBom.find((l) => l.key === 'portcable:aec-800g')!;
    expect(portCable.qty).toBe(172);
    expect(portCable.unitW).toBe(9);
    expect(lineTotalW(portCable)).toBe(172 * 9);

    const groups = buildDcBomGroups(lib, designs, layout);
    expect(groups.inRack.find((l) => l.key === 'portcable:aec-800g')?.qty).toBe(172);
    expect(groups.dc.crossRack[0]).toMatchObject({ qty: 4, unitW: 24 });
    expect(bomToCsv(dcBom)).toContain('800G OSFP AEC,Cable,Acme AEC-800G-9W,172,,9,1548,port-attached');

    // DC BOM total watts matches computeDcMetrics typicalW across the 3 racks
    const bomTotalW = dcBom.reduce((sum, l) => sum + lineTotalW(l), 0);
    expect(bomTotalW).toBe(computeDcMetrics(lib, designs, layout).typicalW);

    // When all unwired port-attached ports are wired cross-rack (net qty = 0), portcable line is omitted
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
    const zeroBom = buildDcBom(
      lib,
      (id) => (id === onlyCrossPortAec.id ? onlyCrossPortAec : undefined),
      zeroLayout,
    );
    expect(zeroBom.find((l) => l.key === 'portcable:aec-800g')).toBeUndefined();
  });

  it('re-evaluates rackSummary rack-rating and supply-capacity warnings against m.maxW + crossW', () => {
    const baseLib = makeTestLib();
    const baseDesign = makeGpuRackDesign();
    const baseRackM = computeRackMetrics(baseLib, baseDesign);
    const baseRackTemplate = baseLib.racks.get('server-48ru-800')!;
    const basePdu = baseLib.devices.get('pdu-horizontal-2ru-3ph')!;

    // Set both rackMaxPowerW and AC PDU supplyCapacityW to baseRackM.maxW + 20 (safe alone, exceeded with +48 W cross-rack AOC)
    const capW = baseRackM.maxW + 20;
    const customLib = new Library(BUILTIN_CATALOG_FOR_TESTS, {
      ...emptyProject(),
      cableMedia: [aecCopyMedia],
      variants: [aecSku, aocSku],
      racks: [{ ...baseRackTemplate, id: 'tight-rack', maxPowerW: capW }],
      devices: [{ ...basePdu, id: 'tight-pdu', name: 'Tight PDU', power: { typicalW: 0, maxW: 0, capacityW: capW } }],
    });
    const d: RackDesign = {
      ...baseDesign,
      templateId: 'tight-rack',
      placements: [
        ...baseDesign.placements,
        newPlacement('pdu', 'tight-pdu', 'PDU1', { kind: 'rack', position: 20, face: 'front' }),
      ],
    };
    const designs = (id: string) => (id === d.id ? d : undefined);

    const baseLayout: DcLayout = {
      id: 'dc-warn',
      name: 'DC Warn',
      colos: [{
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
      }],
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
    const len = crossPairLengths(customLib, designs, baseLayout).get('a1|a2')!;
    const layout: DcLayout = {
      ...baseLayout,
      bomItems: { [`aoc-800g@${len}`]: aocSku.id },
    };

    expect(rackSummary(customLib, designs, layout.assignments[0]).some((l) => l.startsWith('⚠'))).toBe(false);

    const summary = rackSummary(customLib, designs, layout.assignments[0], layout);
    expect(summary).toContain(
      `⚠ Max power ${formatPower(baseRackM.maxW + 48)} exceeds rack rating ${formatPower(capW)}`,
    );
    expect(summary).toContain(
      `⚠ Max power ${formatPower(baseRackM.maxW + 48)} exceeds supply capacity ${formatPower(capW)}`,
    );
  });

  it('renders cross-rack active cable power on IT rack floor-plan tiles in RowDrawing', () => {
    const lib = makeTestLib();
    const d = makeGpuRackDesign();
    const designs = (id: string) => (id === d.id ? d : undefined);
    const baseRackM = computeRackMetrics(lib, d);

    const baseLayout: DcLayout = {
      id: 'dc-tile',
      name: 'DC Tile',
      colos: [{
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
      }],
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
    const layout: DcLayout = {
      ...baseLayout,
      bomItems: { [`aoc-800g@${len}`]: aocSku.id },
    };

    const plan = computeFloorPlan(layout);
    const rowRect = plan.rects.get('r1')!;
    const rowMetrics = computeDcMetrics(lib, designs, layout).rows[0];
    const svg = renderToStaticMarkup(
      createElement(
        'svg',
        null,
        createElement(RowDrawing, {
          lib,
          designs,
          layout,
          row: layout.colos[0]!.rows[0]!,
          rect: rowRect,
          powerW: rowMetrics.typicalW,
          onSelect: () => {},
          onHeaderPointerDown: () => {},
          onRackPointerDown: () => {},
          onRackHover: () => {},
        }),
      ),
    );

    expect(svg).toContain(`>${formatPower(baseRackM.typicalW + 48)}<`);
    expect(svg).not.toContain(`>${formatPower(baseRackM.typicalW)}<`);
  });
});
