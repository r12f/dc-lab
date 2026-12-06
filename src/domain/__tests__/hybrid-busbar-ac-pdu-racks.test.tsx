import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { RackElevation } from '../../features/designer/rack-elevation';
import { RackSummaryPanel } from '../../features/designer/rack-summary-panel';
import { DcSummaryPanel } from '../../features/layout/dc-summary-panel';
import { LayoutCanvas } from '../../features/layout/layout-canvas';
import { rackSummary } from '../../features/layout/rack-summary';
import { TilePanel } from '../../features/layout/tile-panel';
import type { LayoutEditor } from '../../features/layout/use-layout-editor';
import {
  buildGeneratedLayoutCommit,
  GenerateLayoutDialog,
} from '../../features/topo/generate-layout-dialog';
import { newDesign } from '../design/factory';
import { designIssues } from '../design/issues';
import { computeRackMetrics } from '../design/metrics';
import { newPlacement } from '../design/placement';
import type { RackDesign } from '../design/types';
import type { ItemVariant } from '../items/types';
import { crossCablePowerSplitByAssignment, crossPairLengths } from '../layout/cross-cables';
import { newLayout } from '../layout/factory';
import { floorWarnings } from '../layout/floor-plan';
import { synthesizeDcLayoutFromTopo } from '../layout/from-topo';
import { infraGroups } from '../layout/infra';
import { buildDcBom, computeDcMetrics } from '../layout/metrics';
import type { DesignLookup } from '../layout/tiles';
import type { DcLayout } from '../layout/types';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { parseVirtual, type Topology } from '../topo/virtual';
import { formatPower } from '../units';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';

const noopEditor = {
  addRow: () => undefined,
  addAisle: () => undefined,
  addCrossAisle: () => undefined,
  addTray: () => undefined,
  addFloating: () => undefined,
  moveFloatingTray: () => {},
  addFacility: () => undefined,
  updateElement: () => {},
  updateElements: () => {},
  duplicate: () => [],
  removeElement: () => {},
  removeElements: () => {},
  reorder: () => {},
  setSequence: () => {},
  moveTray: () => {},
  moveFacility: () => {},
  assign: () => undefined,
  assignTiles: () => ({ layout: newLayout('x', 'X'), ids: [], skipped: [] }),
  duplicateRacks: () => ({ layout: newLayout('x', 'X'), ids: [], skipped: [] }),
  unassign: () => {},
  unassignAll: () => {},
  moveRacks: () => undefined,
  changeDesign: () => ({ changed: 0, skipped: [] }),
  relabel: () => {},
  setServes: () => {},
  setRoom: () => {},
  setColoRoomById: () => {},
  setWhitespace: () => {},
  rename: () => {},
  addColo: () => undefined,
  duplicateColos: () => [],
  removeColos: () => {},
  moveColo: () => {},
  moveColos: () => {},
  renameColo: () => {},
  renameColoById: () => {},
  setColoPowerBudget: () => {},
  setColoPowerBudgetById: () => {},
  setColosPowerBudget: () => {},
  setColoPosition: () => {},
  setFacilityLinks: () => {},
  rotateView: () => {},
  addDoor: () => undefined,
  moveDoor: () => {},
  setCrossCables: () => {},
  pickBomItem: () => {},
  setSiAdjustable: () => {},
  undo: () => {},
  redo: () => {},
} satisfies LayoutEditor;

function buildHybridReproDesigns() {
  const hybridRack: RackDesign = {
    ...newDesign('acme-mgx-hybrid', 'Acme MGX Hybrid', 'mgx-48ru-pdu-sidepods', 'AMGX'),
    placements: [
      newPlacement('pdu-1', 'pdu-vertical-3ph', 'PDU1', {
        kind: 'side',
        elementId: 'pdu-bay-l',
        slot: 1,
      }),
      newPlacement('srv-1', 'gpu-server-8ru-4x800g', 'SRV1', {
        kind: 'rack',
        position: 1,
        face: 'front',
      }),
      newPlacement('srv-2', 'gpu-server-8ru-4x800g', 'SRV2', {
        kind: 'rack',
        position: 9,
        face: 'front',
      }),
      ...Array.from({ length: 8 }, (_, i) =>
        newPlacement(`gpu-${i + 1}`, 'gpu-tray-1ru-lc-4x800g', `GPU${i + 1}`, {
          kind: 'rack',
          position: 17 + i,
          face: 'front',
        }),
      ),
    ],
  };

  const torRack: RackDesign = {
    ...newDesign('tor-rack', 'ToR Rack', 'network-48ru-600-sidepods', 'TRK'),
    placements: [
      newPlacement('pdu-1', 'pdu-vertical-3ph', 'PDU1', {
        kind: 'side',
        elementId: 'pdu-bay-l',
        slot: 1,
      }),
      newPlacement('sw-1', 'switch-64x800g-osfp', 'SW1', {
        kind: 'rack',
        position: 1,
        face: 'front',
      }),
      newPlacement('sw-2', 'switch-64x800g-osfp', 'SW2', {
        kind: 'rack',
        position: 3,
        face: 'front',
      }),
    ],
  };

  const powerSidecar: RackDesign = {
    ...newDesign('power-sidecar', 'Power Sidecar', 'power-rack-48ru', 'PWR'),
    placements: [
      newPlacement('ps-1', 'power-shelf-mgx-110kw', 'PS1', {
        kind: 'rack',
        position: 1,
        face: 'front',
      }),
      newPlacement('ps-2', 'power-shelf-mgx-110kw', 'PS2', {
        kind: 'rack',
        position: 4,
        face: 'front',
      }),
    ],
  };

  const cduSidecar: RackDesign = {
    ...newDesign('cdu-sidecar', 'CDU Sidecar', 'cdu-rack-sidecar', 'CDU'),
    placements: [
      newPlacement('cdu-1', 'cdu-in-row-sidecar-110kw', 'CDU1', {
        kind: 'rack',
        position: 1,
        face: 'front',
      }),
    ],
  };

  return { hybridRack, torRack, powerSidecar, cduSidecar };
}

describe('hybrid DC busbar + AC PDU racks across Rack Designer, Generate DC Layout, and DC Layout', () => {
  it('evaluates AC cord load against AC PDUs separately from DC busbar load and provisions 1 Power Sidecar (177.6 kW / 219.6 kW) with zero warnings', () => {
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());
    const { hybridRack, torRack, powerSidecar, cduSidecar } = buildHybridReproDesigns();
    const rackDesigns = [hybridRack, torRack, powerSidecar, cduSidecar];
    const designs: DesignLookup = (id) => rackDesigns.find((d) => d.id === id);

    // 1. Rack Designer metrics & UI: 20.40 kW AC cord <= 34.60 kW AC PDU, 59.20 kW DC busbar, 79.60 kW <= 240.00 kW rating.
    const hm = computeRackMetrics(lib, hybridRack);
    expect(hm.typicalW).toBe(66_600);
    expect(hm.maxW).toBe(79_600);
    expect(hm.busbarTypicalW).toBe(49_600);
    expect(hm.busbarMaxW).toBe(59_200);
    expect(hm.cordTypicalW).toBe(17_000);
    expect(hm.cordMaxW).toBe(20_400);
    expect(hm.supplyCapacityW).toBe(34_600);
    expect(hm.cordSupplyCapacityW).toBe(34_600);
    expect(hm.busbarSupplyCapacityW).toBe(0);
    expect(hm.rackMaxPowerW).toBe(240_000);
    expect(hm.warnings).toEqual([]);
    expect(designIssues(lib, hybridRack).count).toBe(0);

    const designerSummaryHtml = renderToStaticMarkup(
      <RackSummaryPanel lib={lib} design={hybridRack} />,
    );
    expect(designerSummaryHtml).toContain(
      '<div class="stat "><div class="stat-label">Supply capacity</div><div class="stat-value">34.60 kW</div></div>',
    );
    expect(designerSummaryHtml).not.toContain('stat warn');
    expect(designerSummaryHtml).not.toContain('exceeds supply capacity');

    const elevationHtml = renderToStaticMarkup(
      <RackElevation
        lib={lib}
        design={hybridRack}
        onSelect={() => {}}
        onSelectCable={() => {}}
        onDropDevice={() => {}}
        onMove={() => {}}
      />,
    );
    expect(elevationHtml).not.toContain('exceeds supply capacity');

    // 2. Generate DC Layout (topo.canvas.toolbar): 24 GPU trays -> 3 hybrid racks (3 × 59.20 = 177.60 kW busbar <= 219.60 kW) -> 1 Power Sidecar.
    const source = [
      'schema: dc-lab/topology@1',
      'name: acme-mgx-hybrid-cluster',
      '',
      'dc:',
      '  row_blocks: 1',
      '  rows_per_block: 1',
      '  tiles_per_row: 16',
      '  row_power_kw: 400',
      '',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 24',
      '    device_type: gpu-tray-1ru-lc-4x800g',
      '    ports:',
      '      nic:',
      '        ports: be1',
      '        optic: osfp-800g-dr8-ihs',
      '',
      '  t0:',
      '    role: tor',
      '    count: 2',
      '    device_type: switch-64x800g-osfp',
      '    ports:',
      '      down:',
      '        ports: etp{1-12}',
      '        optic: osfp-800g-dr8-ihs',
      '',
      'topo:',
      '  - name: server-t0',
      '    from: { group: server, ports: nic }',
      '    to:   { group: t0,     ports: down }',
      '    pattern: { type: round-robin, per_pair: 1 }',
      '    cable: mpo12-smf',
    ].join('\n');

    const topo: Topology = {
      id: 'acme-mgx-hybrid-cluster',
      source,
    };
    const virtual = parseVirtual(source, topo.id);
    expect(virtual.problems).toEqual([]);

    // 3 AMGX + 1 TRK + 3 CDU + 1 PWR = 8 total racks (not 9 with 2 PWR sidecars).
    const dialogHtml = renderToStaticMarkup(
      <GenerateLayoutDialog
        topo={topo}
        virtual={virtual}
        lib={lib}
        rackDesigns={rackDesigns}
        existingLayouts={[]}
        onCancel={() => {}}
        onConfirm={() => {}}
      />,
    );
    expect(dialogHtml).toContain('<div class="stat-label">Total racks</div><div class="stat-value">8</div>');

    const { layout } = buildGeneratedLayoutCommit({
      topo,
      virtual,
      lib,
      rackDesigns,
      existingLayouts: [],
      layoutName: 'acme-mgx-hybrid-cluster',
    });

    expect(floorWarnings(layout)).toEqual([]);
    const dcMetrics = computeDcMetrics(lib, designs, layout);
    expect(dcMetrics.warnings).toEqual([]);
    expect(dcMetrics.rackCount).toBe(8);

    const pwrRacks = layout.assignments.filter((a) => a.designId === 'power-sidecar');
    const cduRacks = layout.assignments.filter((a) => a.designId === 'cdu-sidecar');
    const amgxRacks = layout.assignments.filter((a) => a.designId === 'acme-mgx-hybrid');
    const trkRacks = layout.assignments.filter((a) => a.designId === 'tor-rack');
    expect(pwrRacks).toHaveLength(1);
    expect(cduRacks).toHaveLength(3);
    expect(amgxRacks).toHaveLength(3);
    expect(trkRacks).toHaveLength(1);

    const amgxIds = amgxRacks.map((a) => a.id);
    const amgxLabels = amgxRacks.map((a) => a.label);
    expect(pwrRacks[0].serves).toEqual(amgxIds);

    expect(infraGroups(lib, designs, layout, 'power')).toMatchObject([
      {
        role: 'power',
        infraIds: [pwrRacks[0].id],
        itIds: amgxIds,
        capacityKw: 219.6,
        loadKw: 177.6,
        ok: true,
      },
    ]);
    expect(infraGroups(lib, designs, layout, 'cdu')).toMatchObject([
      {
        role: 'cdu',
        itIds: amgxIds,
        capacityKw: 330,
        loadKw: 238.8,
        ok: true,
      },
    ]);

    // 3. DC Layout canvas, hover summary, TilePanel, DcSummaryPanel, and DC BOM have zero warnings and exact counts.
    const canvasHtml = renderToStaticMarkup(
      <LayoutCanvas
        lib={lib}
        designs={designs}
        layout={layout}
        editor={noopEditor}
        onSelect={() => {}}
      />,
    );
    expect(canvasHtml).not.toContain('data-rack-problem="true"');
    expect(canvasHtml).not.toContain('exceeds supply capacity');

    for (const a of amgxRacks) {
      expect(rackSummary(lib, designs, a, layout).some((line) => line.startsWith('⚠'))).toBe(false);
    }

    const pwrInspectorHtml = renderToStaticMarkup(
      <TilePanel
        lib={lib}
        designs={designs}
        layout={layout}
        editor={noopEditor}
        selection={{ kind: 'assignment', ids: [pwrRacks[0].id] }}
        onSelect={() => {}}
      />,
    );
    expect(pwrInspectorHtml).toContain('Group supply 219.6 kW vs IT max 177.6 kW');

    const dcSummaryHtml = renderToStaticMarkup(
      <DcSummaryPanel lib={lib} designs={designs} layout={layout} />,
    );
    expect(dcSummaryHtml).toContain(`Power ${pwrRacks[0].label}`);
    expect(dcSummaryHtml).toContain(amgxLabels.join(', '));
    expect(dcSummaryHtml).toContain('219.6 / 177.6 kW');
    expect(dcSummaryHtml).toContain('330.0 / 238.8 kW');
    expect(dcSummaryHtml).not.toContain('exceeds supply capacity');

    const bom = buildDcBom(lib, designs, layout);
    const qtyByItem = new Map(bom.map((l) => [l.item, l.qty]));
    expect(qtyByItem.get('Power Rack 48RU')).toBe(1);
    expect(qtyByItem.get('3RU 110kW Power Shelf')).toBe(2);
    expect(qtyByItem.get('CDU Sidecar Rack 48RU (in-row)')).toBe(3);
    expect(qtyByItem.get('In-Row Liquid-to-Air CDU Sidecar 110kW')).toBe(3);
    expect(qtyByItem.get('MGX Rack 48RU (PDU+SidePods)')).toBe(3);
    expect(qtyByItem.get('8RU 8-GPU Server (4x800G OSFP)')).toBe(6);
    expect(qtyByItem.get('1RU Liquid-Cooled GPU Compute Tray (4x800G OSFP)')).toBe(24);
  });

  it('still flags genuine AC PDU overloads and undersized in-rack busbar power shelves on hybrid racks, while billing only unserved busbar demand to Power Sidecars', () => {
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());
    const { hybridRack, powerSidecar, cduSidecar } = buildHybridReproDesigns();

    // 1. Overloaded AC PDU: 4 × 8RU GPU Server (40.80 kW AC cord load > 34.60 kW AC PDU) + 8 × 1RU GPU Tray (59.20 kW busbar).
    const acOverloadedHybrid: RackDesign = {
      ...hybridRack,
      id: 'hybrid-ac-overload',
      placements: [
        ...hybridRack.placements,
        newPlacement('srv-3', 'gpu-server-8ru-4x800g', 'SRV3', {
          kind: 'rack',
          position: 25,
          face: 'front',
        }),
        newPlacement('srv-4', 'gpu-server-8ru-4x800g', 'SRV4', {
          kind: 'rack',
          position: 33,
          face: 'front',
        }),
      ],
    };
    const acOverM = computeRackMetrics(lib, acOverloadedHybrid);
    expect(acOverM.cordMaxW).toBe(40_800);
    expect(acOverM.busbarMaxW).toBe(59_200);
    expect(acOverM.warnings).toEqual(['Max AC power 40.80 kW exceeds supply capacity 34.60 kW']);

    const acOverSummaryHtml = renderToStaticMarkup(
      <RackSummaryPanel lib={lib} design={acOverloadedHybrid} />,
    );
    expect(acOverSummaryHtml).toContain(
      '<div class="stat warn"><div class="stat-label">Supply capacity</div><div class="stat-value">34.60 kW</div></div>',
    );
    expect(acOverSummaryHtml).toContain('Max AC power 40.80 kW exceeds supply capacity 34.60 kW');

    // 2. Undersized in-rack busbar shelf: 1 × 110kW Power Shelf (109.80 kW < 118.40 kW busbar across 16 trays) + 2 × 8RU Server (20.40 kW <= 34.60 kW AC PDU).
    const busbarOverloadedHybrid: RackDesign = {
      ...hybridRack,
      id: 'hybrid-busbar-under',
      placements: [
        ...hybridRack.placements,
        ...Array.from({ length: 8 }, (_, i) =>
          newPlacement(`gpu-${i + 9}`, 'gpu-tray-1ru-lc-4x800g', `GPU${i + 9}`, {
            kind: 'rack',
            position: 25 + i,
            face: 'front',
          }),
        ),
        newPlacement('ps-small', 'power-shelf-mgx-110kw', 'PS1', {
          kind: 'rack',
          position: 45,
          face: 'front',
        }),
      ],
    };
    const bbOverM = computeRackMetrics(lib, busbarOverloadedHybrid);
    expect(bbOverM.busbarMaxW).toBe(118_400);
    expect(bbOverM.busbarSupplyCapacityW).toBe(109_800);
    expect(bbOverM.cordMaxW).toBe(20_400);
    expect(bbOverM.cordSupplyCapacityW).toBe(34_600);
    expect(bbOverM.warnings).toEqual(['Max busbar power 118.40 kW exceeds supply capacity 109.80 kW']);

    // Unserved busbar demand per rack = 118.40 - 109.80 = 8.60 kW; across 2 racks = 17.20 kW (fits a single 109.8 kW shelf sidecar).
    const singleShelfPwr: RackDesign = {
      ...powerSidecar,
      id: 'pwr-110',
      placements: [powerSidecar.placements[0]],
    };
    const subDesigns = [busbarOverloadedHybrid, singleShelfPwr, cduSidecar];
    const subLookup: DesignLookup = (id) => subDesigns.find((d) => d.id === id);
    const subTopo = parseVirtual(
      [
        'schema: dc-lab/topology@1',
        'name: partial-shelf-hybrid',
        'dc:',
        '  row_blocks: 1',
        '  rows_per_block: 1',
        '  tiles_per_row: 16',
        '  row_power_kw: 400',
        'device_set_groups:',
        '  server:',
        '    role: server',
        '    count: 32',
        '    device_type: gpu-tray-1ru-lc-4x800g',
        '    ports:',
        '      nic: be1',
        'topo: []',
      ].join('\n'),
    );
    const res = synthesizeDcLayoutFromTopo({
      topo: subTopo,
      rackDesigns: subDesigns,
      lib,
    });
    const pwrAssigned = res.layout.assignments.filter((a) => a.designId === 'pwr-110');
    expect(pwrAssigned).toHaveLength(1);
    expect(infraGroups(lib, subLookup, res.layout, 'power')).toMatchObject([
      {
        role: 'power',
        capacityKw: 109.8,
        loadKw: 17.2,
        ok: true,
      },
    ]);
  });

  it('attributes cross-rack active cable power to AC cord vs DC busbar endpoints on hybrid racks, including zero-net swaps', () => {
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
      id: 'aoc-800g-9w',
      name: 'AOC-800G-9W',
      target: 'cable',
      itemId: 'aoc-800g',
      vendor: 'Acme',
      model: 'AOC-800G-9W',
      specs: { typicalW: 9 },
      properties: {},
    };
    const basePdu = BUILTIN_CATALOG_FOR_TESTS.devices.find((d) => d.id === 'pdu-vertical-3ph')!;
    // Tight AC PDU: 20,420 W (covers 2 × 10,200 W = 20,400 W AC servers alone, exceeded by +36 W of cross-rack AOC on SRV1).
    const tightAcPdu = {
      ...basePdu,
      id: 'pdu-tight-20420w',
      name: 'Tight 20.42kW PDU',
      power: { typicalW: 0, maxW: 0, capacityW: 20_420 },
    };
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, {
      ...emptyProject(),
      devices: [tightAcPdu],
      variants: [aecSku, aocSku],
    });

    const { hybridRack, powerSidecar } = buildHybridReproDesigns();
    const hybridCross: RackDesign = {
      ...hybridRack,
      id: 'hybrid-cross',
      bomItems: { 'aec-800g': aecSku.id },
      placements: hybridRack.placements.map((p) => {
        if (p.id === 'pdu-1') return { ...p, deviceId: tightAcPdu.id };
        // Pre-attach 4 × 9W AEC plugs (+36 W) on busbar tray gpu-1 be/1..4 so replacing them with passive DAC deducts 36 W from busbar.
        if (p.id === 'gpu-1') {
          return {
            ...p,
            portSettings: Object.fromEntries(
              [1, 2, 3, 4].map((idx) => [`be/${idx}`, { reach: 'AEC', cableId: 'aec-800g' }]),
            ),
          };
        }
        return p;
      }),
      crossRack: [
        ...[1, 2, 3, 4].map((idx) => ({ placementId: 'gpu-1', portRef: `be/${idx}` })),
        ...[1, 2, 3, 4].map((idx) => ({ placementId: 'srv-1', portRef: `be/${idx}` })),
      ],
    };
    const designs: DesignLookup = (id) =>
      id === hybridCross.id ? hybridCross : id === powerSidecar.id ? powerSidecar : undefined;

    const baseM = computeRackMetrics(lib, hybridCross);
    expect(baseM.cordMaxW).toBe(20_400);
    expect(baseM.busbarMaxW).toBe(59_236);
    expect(baseM.warnings).toEqual([]);

    const rawLayout: DcLayout = {
      id: 'dc-hybrid-cross',
      name: 'DC Hybrid Cross',
      colos: [{
        id: 'colo-1',
        name: 'C01',
        x: 0,
        y: 0,
        room: { widthMm: 20_000, depthMm: 20_000 },
        whitespace: { x: 1000, y: 1000, widthMm: 18_000, depthMm: 18_000 },
        doors: [],
        aisles: [{ id: 'hot-1', kind: 'hot', widthMm: 1200 }],
        rows: [
          { id: 'r1', name: 'R01', tileCount: 10, tileWidthMm: 600, tileDepthMm: 1200, frontFacing: 'west', powerBudgetKw: 200 },
          { id: 'r2', name: 'R02', tileCount: 10, tileWidthMm: 600, tileDepthMm: 1200, frontFacing: 'east', powerBudgetKw: 200 },
        ],
        sequence: ['r1', 'hot-1', 'r2'],
        trays: [{ id: 't1', kind: 'data', widthMm: 300, overId: 'hot-1' }],
        facilities: [],
      }],
      assignments: [
        { id: 'a1', designId: hybridCross.id, rowId: 'r1', startTile: 0, label: 'R01-01' },
        { id: 'a2', designId: hybridCross.id, rowId: 'r2', startTile: 0, label: 'R02-01' },
        { id: 'p1', designId: powerSidecar.id, rowId: 'r1', startTile: 2, label: 'R01-03', serves: ['a1'] },
      ],
      // Passive DAC replaces 4 × 9W AEC on busbar gpu-1 (-36 W busbar), while 9W/end AOC adds +36 W on AC srv-1 (+36 W cord -> 0 W net total!).
      crossCables: [
        ...[1, 2, 3, 4].map((idx) => ({
          id: `dac-${idx}`,
          mediaId: 'dac-800g',
          from: [{ assignmentId: 'a1', placementId: 'gpu-1', portRef: `be/${idx}` }],
          to: [{ assignmentId: 'a2', placementId: 'gpu-1', portRef: `be/${idx}` }],
        })),
        ...[1, 2, 3, 4].map((idx) => ({
          id: `aoc-${idx}`,
          mediaId: 'aoc-800g',
          from: [{ assignmentId: 'a1', placementId: 'srv-1', portRef: `be/${idx}` }],
          to: [{ assignmentId: 'a2', placementId: 'srv-1', portRef: `be/${idx}` }],
        })),
      ],
    };
    const len = crossPairLengths(lib, designs, rawLayout).get('a1|a2')!;
    const layout: DcLayout = {
      ...rawLayout,
      bomItems: { [`aoc-800g@${len}`]: aocSku.id },
    };

    const split = crossCablePowerSplitByAssignment(lib, designs, layout);
    expect(split.get('a1')).toEqual({ totalW: 0, busbarW: -36, cordW: 36 });

    // Even with totalW === 0, +36 W on AC cord-fed srv-1 pushes AC cord load to 20,436 W > 20,420 W PDU, while busbar drops to 59.20 kW.
    const expectedWarn = `Max AC power ${formatPower(20_436)} exceeds supply capacity ${formatPower(20_420)}`;
    const dcM = computeDcMetrics(lib, designs, layout);
    expect(dcM.warnings).toContain(`R01-01: ${expectedWarn}`);
    expect(rackSummary(lib, designs, layout.assignments[0], layout)).toContain(`⚠ ${expectedWarn}`);
    expect(infraGroups(lib, designs, layout, 'power')[0].loadKw).toBeCloseTo(59.2, 6);
  });
});
