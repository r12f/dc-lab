import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { designIssues } from '../domain/design/issues';
import { computeRackMetrics } from '../domain/design/metrics';
import { newPlacement } from '../domain/design/placement';
import type { RackDesign } from '../domain/design/types';
import type { ItemVariant } from '../domain/items/types';
import { crossCablePowerSplitByAssignment, crossPairLengths } from '../domain/layout/cross-cables';
import { floorWarnings } from '../domain/layout/floor-plan';
import { synthesizeDcLayoutFromTopo } from '../domain/layout/from-topo';
import { infraGroups } from '../domain/layout/infra';
import { buildDcBom, computeDcMetrics } from '../domain/layout/metrics';
import type { DesignLookup } from '../domain/layout/tiles';
import type { DcLayout } from '../domain/layout/types';
import { parseVirtual, type Topology } from '../domain/topo/virtual';
import { formatPower } from '../domain/units';
import { RackElevation } from '../features/designer/rack-elevation';
import { RackSummaryPanel } from '../features/designer/rack-summary-panel';
import { DcSummaryPanel } from '../features/layout/dc-summary-panel';
import { LayoutCanvas } from '../features/layout/layout-canvas';
import { rackSummary } from '../features/layout/rack-summary';
import { TilePanel } from '../features/layout/tile-panel';
import type { LayoutEditor } from '../features/layout/use-layout-editor';
import { buildGeneratedLayoutCommit, GenerateLayoutDialog } from '../features/topo/generate-layout-dialog';
import { device, library, portGroup, rackDesign, rackFrame } from '../test/builders';

const noopEditor = {} as unknown as LayoutEditor;

function makeHybridFixture(extraDevices: ReturnType<typeof device>[] = [], variants: ItemVariant[] = []) {
  const verticalPdu = device({
    id: 'pdu-0u-3ph',
    name: '0U 3-Phase Vertical PDU',
    category: 'pdu',
    height: { units: 0 },
    power: { typicalW: 0, maxW: 0, capacityW: 34_600 },
  });
  const acServer = device({
    id: 'gpu-srv-8u',
    name: '8RU 8-GPU Server (4x800G OSFP)',
    category: 'server',
    height: { units: 8 },
    power: { typicalW: 8_500, maxW: 10_200 },
    psus: { count: 4, inlet: 'C19', ratedW: 3_000 },
    ports: [portGroup({ id: 'be', label: 'BE', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
  });
  const busbarTray = device({
    id: 'gpu-tray-lc-1u',
    name: '1RU Liquid-Cooled GPU Compute Tray (4x800G OSFP)',
    category: 'server',
    height: { units: 1 },
    power: { typicalW: 6_200, maxW: 7_400 },
    psus: { count: 2, inlet: 'Busbar', ratedW: 0 },
    ports: [portGroup({ id: 'be', label: 'BE', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
  });
  const sw = device({
    id: 'sw-64x800g',
    name: '64x800G OSFP Switch',
    category: 'switch',
    height: { units: 2 },
    power: { typicalW: 1_600, maxW: 2_800 },
    ports: [portGroup({ id: 'osfp', label: 'OSFP', formFactor: 'OSFP', count: 64, speedGbps: 800, lanes: 8 })],
  });
  const powerShelf110 = device({
    id: 'ps-110kw',
    name: '3RU 110kW Power Shelf',
    category: 'power-shelf',
    height: { units: 3 },
    power: { typicalW: 0, maxW: 0, capacityW: 109_800 },
  });
  const powerShelf33 = device({
    id: 'ps-33kw',
    name: '1RU 33kW Power Shelf',
    category: 'power-shelf',
    height: { units: 1 },
    power: { typicalW: 0, maxW: 0, capacityW: 33_000 },
  });
  const cduDev = device({
    id: 'cdu-110kw',
    name: 'In-Row Liquid-to-Air CDU Sidecar 110kW',
    category: 'cdu',
    height: { units: 42 },
    power: { typicalW: 0, maxW: 0 },
    cooling: { capacityKw: 110, pumpW: 2_000 },
  });

  const pduBayLeft = {
    id: 'pdu-bay-l',
    name: 'PDU Bay L',
    side: 'left' as const,
    widthMm: 60,
    depthMm: 100,
    weightKg: 0,
    slots: [{ position: 1, units: 48 }],
    accepts: ['pdu' as const],
    faces: 'rear' as const,
    inside: true,
  };
  const mgxHybridFrame = rackFrame({
    id: 'mgx-48-hybrid',
    name: 'MGX Rack 48RU (PDU+SidePods)',
    units: 48,
    maxPowerW: 240_000,
    sideElements: [pduBayLeft],
  });
  const netFrame = rackFrame({
    id: 'net-48-pdu',
    name: 'Network Rack 48RU',
    units: 48,
    maxPowerW: 40_000,
    sideElements: [pduBayLeft],
  });
  const powerFrame = rackFrame({ id: 'power-48', name: 'Power Rack 48RU', kind: 'power', units: 48 });
  const cduFrame = rackFrame({ id: 'cdu-48', name: 'CDU Sidecar Rack 48RU (in-row)', kind: 'cdu', units: 48 });

  const lib = library({
    devices: [verticalPdu, acServer, busbarTray, sw, powerShelf110, powerShelf33, cduDev, ...extraDevices],
    racks: [mgxHybridFrame, netFrame, powerFrame, cduFrame],
    variants,
  });

  const hybridRack = rackDesign({
    id: 'acme-mgx-hybrid',
    name: 'Acme MGX Hybrid',
    templateId: mgxHybridFrame.id,
    abbr: 'AMGX',
    placements: [
      newPlacement('pdu-1', verticalPdu.id, 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
      newPlacement('srv-1', acServer.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
      newPlacement('srv-2', acServer.id, 'SRV2', { kind: 'rack', position: 9, face: 'front' }),
      ...Array.from({ length: 8 }, (_, i) =>
        newPlacement(`gpu-${i + 1}`, busbarTray.id, `GPU${i + 1}`, { kind: 'rack', position: 17 + i, face: 'front' }),
      ),
    ],
  });
  const torRack = rackDesign({
    id: 'tor-rack',
    name: 'ToR Rack',
    templateId: netFrame.id,
    abbr: 'TRK',
    placements: [
      newPlacement('pdu-1', verticalPdu.id, 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
      newPlacement('sw-1', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
      newPlacement('sw-2', sw.id, 'SW2', { kind: 'rack', position: 3, face: 'front' }),
    ],
  });
  const powerSidecar = rackDesign({
    id: 'power-sidecar',
    name: 'Power Sidecar',
    templateId: powerFrame.id,
    abbr: 'PWR',
    placements: [
      newPlacement('ps-1', powerShelf110.id, 'PS1', { kind: 'rack', position: 1, face: 'front' }),
      newPlacement('ps-2', powerShelf110.id, 'PS2', { kind: 'rack', position: 4, face: 'front' }),
    ],
  });
  const cduSidecar = rackDesign({
    id: 'cdu-sidecar',
    name: 'CDU Sidecar',
    templateId: cduFrame.id,
    abbr: 'CDU',
    placements: [newPlacement('cdu-1', cduDev.id, 'CDU1', { kind: 'rack', position: 1, face: 'front' })],
  });

  return { lib, verticalPdu, acServer, busbarTray, sw, powerShelf110, powerShelf33, cduDev, hybridRack, torRack, powerSidecar, cduSidecar };
}

describe('hybrid DC busbar + AC PDU racks across Rack Designer, Generate DC Layout, and DC Layout', () => {
  it('evaluates AC cord load separately from DC busbar load and provisions 1 Power Sidecar with zero warnings', () => {
    const { lib, busbarTray, sw, hybridRack, torRack, powerSidecar, cduSidecar } = makeHybridFixture();
    const rackDesigns = [hybridRack, torRack, powerSidecar, cduSidecar];
    const designs: DesignLookup = (id) => rackDesigns.find((d) => d.id === id);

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

    const designerSummaryHtml = renderToStaticMarkup(<RackSummaryPanel lib={lib} design={hybridRack} />);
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

    const source = [
      'schema: dc-lab/topology@1',
      'name: acme-mgx-hybrid-cluster',
      'dc:',
      '  row_blocks: 1',
      '  rows_per_block: 1',
      '  tiles_per_row: 16',
      '  row_power_kw: 400',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 24',
      `    device_type: ${busbarTray.id}`,
      '    ports:',
      '      nic:',
      '        ports: be1',
      '        optic: osfp-800g-dr8-ihs',
      '  t0:',
      '    role: tor',
      '    count: 2',
      `    device_type: ${sw.id}`,
      '    ports:',
      '      down:',
      '        ports: osfp{1-12}',
      '        optic: osfp-800g-dr8-ihs',
      'topo:',
      '  - name: server-t0',
      '    from: { group: server, ports: nic }',
      '    to:   { group: t0,     ports: down }',
      '    pattern: { type: round-robin, per_pair: 1 }',
      '    cable: mpo12-smf',
    ].join('\n');

    const topo: Topology = { id: 'acme-mgx-hybrid-cluster', source };
    const virtual = parseVirtual(source, topo.id);
    expect(virtual.problems).toEqual([]);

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
    expect(pwrRacks[0]!.serves).toEqual(amgxIds);
    expect(infraGroups(lib, designs, layout, 'power')).toMatchObject([
      { role: 'power', infraIds: [pwrRacks[0]!.id], itIds: amgxIds, capacityKw: 219.6, loadKw: 177.6, ok: true },
    ]);
    expect(infraGroups(lib, designs, layout, 'cdu')).toMatchObject([
      { role: 'cdu', itIds: amgxIds, capacityKw: 330, loadKw: 238.8, ok: true },
    ]);

    const canvasHtml = renderToStaticMarkup(
      <LayoutCanvas lib={lib} designs={designs} layout={layout} editor={noopEditor} onSelect={() => {}} />,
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
        selection={{ kind: 'assignment', ids: [pwrRacks[0]!.id] }}
        onSelect={() => {}}
      />,
    );
    expect(pwrInspectorHtml).toContain('Group supply 219.6 kW vs IT max 177.6 kW');

    const dcSummaryHtml = renderToStaticMarkup(<DcSummaryPanel lib={lib} designs={designs} layout={layout} />);
    expect(dcSummaryHtml).toContain(`Power ${pwrRacks[0]!.label}`);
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

  it('flags AC PDU overloads and undersized in-rack busbar power shelves while billing only unserved busbar demand to Power Sidecars', () => {
    const { lib, acServer, busbarTray, powerShelf33, hybridRack, powerSidecar, cduSidecar } = makeHybridFixture();

    const acOverloadedHybrid: RackDesign = {
      ...hybridRack,
      id: 'hybrid-ac-overload',
      placements: [
        ...hybridRack.placements,
        newPlacement('srv-3', acServer.id, 'SRV3', { kind: 'rack', position: 25, face: 'front' }),
        newPlacement('srv-4', acServer.id, 'SRV4', { kind: 'rack', position: 33, face: 'front' }),
      ],
    };
    const acOverM = computeRackMetrics(lib, acOverloadedHybrid);
    expect(acOverM.cordMaxW).toBe(40_800);
    expect(acOverM.busbarMaxW).toBe(59_200);
    expect(acOverM.warnings).toEqual(['Max AC power 40.80 kW exceeds supply capacity 34.60 kW']);

    const acOverSummaryHtml = renderToStaticMarkup(<RackSummaryPanel lib={lib} design={acOverloadedHybrid} />);
    expect(acOverSummaryHtml).toContain(
      '<div class="stat warn"><div class="stat-label">Supply capacity</div><div class="stat-value">34.60 kW</div></div>',
    );
    expect(acOverSummaryHtml).toContain('Max AC power 40.80 kW exceeds supply capacity 34.60 kW');

    const busbarOverloadedHybrid: RackDesign = {
      ...hybridRack,
      id: 'hybrid-busbar-under',
      placements: [
        ...hybridRack.placements,
        newPlacement('ps-small', powerShelf33.id, 'PS1', { kind: 'rack', position: 45, face: 'front' }),
      ],
    };
    const bbOverM = computeRackMetrics(lib, busbarOverloadedHybrid);
    expect(bbOverM.busbarMaxW).toBe(59_200);
    expect(bbOverM.busbarSupplyCapacityW).toBe(33_000);
    expect(bbOverM.cordMaxW).toBe(20_400);
    expect(bbOverM.cordSupplyCapacityW).toBe(34_600);
    expect(bbOverM.warnings).toEqual(['Max busbar power 59.20 kW exceeds supply capacity 33.00 kW']);

    const singleShelfPwr: RackDesign = { ...powerSidecar, id: 'pwr-110', placements: [powerSidecar.placements[0]!] };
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
        '    count: 16',
        `    device_type: ${busbarTray.id}`,
        '    ports:',
        '      nic: be1',
        'topo: []',
      ].join('\n'),
    );
    const res = synthesizeDcLayoutFromTopo({ topo: subTopo, rackDesigns: subDesigns, lib });
    expect(res.layout.assignments.filter((a) => a.designId === 'pwr-110')).toHaveLength(1);
    expect(infraGroups(lib, subLookup, res.layout, 'power')).toMatchObject([
      { role: 'power', capacityKw: 109.8, loadKw: 52.4, ok: true },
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
    const tightAcPdu = device({
      id: 'pdu-tight-20420w',
      name: 'Tight 20.42kW PDU',
      category: 'pdu',
      height: { units: 0 },
      power: { typicalW: 0, maxW: 0, capacityW: 20_420 },
    });
    const { lib, hybridRack, powerSidecar } = makeHybridFixture([tightAcPdu], [aecSku, aocSku]);

    const hybridCross: RackDesign = {
      ...hybridRack,
      id: 'hybrid-cross',
      bomItems: { 'aec-800g': aecSku.id },
      placements: hybridRack.placements.map((p) => {
        if (p.id === 'pdu-1') return { ...p, deviceId: tightAcPdu.id };
        if (p.id === 'gpu-1') {
          return {
            ...p,
            portSettings: Object.fromEntries([1, 2, 3, 4].map((idx) => [`be/${idx}`, { reach: 'AEC', cableId: 'aec-800g' }])),
          };
        }
        return p;
      }),
      crossRack: [
        ...[1, 2, 3, 4].map((idx) => ({ placementId: 'gpu-1', portRef: `be/${idx}` })),
        ...[1, 2, 3, 4].map((idx) => ({ placementId: 'srv-1', portRef: `be/${idx}` })),
      ],
    };
    const designs: DesignLookup = (id) => (id === hybridCross.id ? hybridCross : id === powerSidecar.id ? powerSidecar : undefined);

    const baseM = computeRackMetrics(lib, hybridCross);
    expect(baseM.cordMaxW).toBe(20_400);
    expect(baseM.busbarMaxW).toBe(59_236);
    expect(baseM.warnings).toEqual([]);

    const rawLayout: DcLayout = {
      id: 'dc-hybrid-cross',
      name: 'DC Hybrid Cross',
      colos: [
        {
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
        },
      ],
      assignments: [
        { id: 'a1', designId: hybridCross.id, rowId: 'r1', startTile: 0, label: 'R01-01' },
        { id: 'a2', designId: hybridCross.id, rowId: 'r2', startTile: 0, label: 'R02-01' },
        { id: 'p1', designId: powerSidecar.id, rowId: 'r1', startTile: 2, label: 'R01-03', serves: ['a1'] },
      ],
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
    const layout: DcLayout = { ...rawLayout, bomItems: { [`aoc-800g@${len}`]: aocSku.id } };

    const split = crossCablePowerSplitByAssignment(lib, designs, layout);
    expect(split.get('a1')).toEqual({ totalW: 0, busbarW: -36, cordW: 36 });

    const expectedWarn = `Max AC power ${formatPower(20_436)} exceeds supply capacity ${formatPower(20_420)}`;
    expect(computeDcMetrics(lib, designs, layout).warnings).toContain(`R01-01: ${expectedWarn}`);
    expect(rackSummary(lib, designs, layout.assignments[0]!, layout)).toContain(`⚠ ${expectedWarn}`);
    expect(infraGroups(lib, designs, layout, 'power')[0]!.loadKw).toBeCloseTo(59.2, 6);
  });
});
