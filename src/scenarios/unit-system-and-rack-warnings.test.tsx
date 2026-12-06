import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { bomTreeToCsv } from '../domain/bom/csv';
import { buildRackBom } from '../domain/bom/rack-bom';
import { buildRackBomTree, treeLines } from '../domain/bom/rack-bom-tree';
import { effectiveLengthM, estimateLengthM } from '../domain/design/cabling';
import { cableIssues } from '../domain/design/connectors';
import { designIssues } from '../domain/design/issues';
import { computeRackMetrics } from '../domain/design/metrics';
import { isUnmountedPlacement, newPlacement, placementProblem } from '../domain/design/placement';
import type { CableRun, RackDesign } from '../domain/design/types';
import { newLayout } from '../domain/layout/factory';
import { computeFloorPlan } from '../domain/layout/floor-plan';
import { synthesizeDcLayoutFromTopo } from '../domain/layout/from-topo';
import { addRowAfter } from '../domain/layout/insert';
import { buildDcBom, computeDcMetrics } from '../domain/layout/metrics';
import type { RackTemplate } from '../domain/rack/types';
import { hardwareProblems, rackDesignProblems, topoHardware } from '../domain/topo/hardware';
import { parseVirtual } from '../domain/topo/virtual';
import { rackGeometry } from '../drawing/rack-geometry';
import { routeCables } from '../features/designer/cable-routes';
import { CablingView } from '../features/designer/cabling-view';
import { DesignInspector } from '../features/designer/design-inspector';
import { placementRect } from '../features/designer/placed-device';
import { RackElevation } from '../features/designer/rack-elevation';
import { RackSummaryPanel } from '../features/designer/rack-summary-panel';
import type { DesignEditor } from '../features/designer/use-design-editor';
import { DcSummaryPanel } from '../features/layout/dc-summary-panel';
import { rackSummary } from '../features/layout/rack-summary';
import { RowDrawing } from '../features/layout/row-drawing';
import { GenerateLayoutDialog } from '../features/topo/generate-layout-dialog';
import { compatibleGroupRackDesigns, TopoInspector } from '../features/topo/topo-inspector';
import { device, library, portGroup, rackDesign, rackFrame } from '../test/builders';

const noopEditor: DesignEditor = {
  addDevice: () => ({}),
  moveTo: () => undefined,
  setRepeat: () => undefined,
  updatePlacement: () => {},
  duplicatePlacement: () => ({}),
  removePlacement: () => {},
  addCable: () => '',
  addCables: () => [],
  updateCable: () => {},
  removeCable: () => {},
  setCrossRack: () => {},
  rename: () => {},
  setAbbr: () => {},
  setTemplate: () => {},
  pickBomItem: () => {},
  setSiAdjustable: () => {},
};

describe('RU/OU unit-system and SideElement Accepts invalidation and DC Layout rack warnings', () => {
  const swDef = device({
    id: 'sw-64-us',
    name: '64x800G OSFP Switch (2PSU)',
    category: 'switch',
    height: { units: 2, system: 'RU' },
    weightKg: 28,
    power: { typicalW: 1600, maxW: 2800 },
    psus: { count: 2, inlet: 'C20', ratedW: 2000 },
    ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 64, speedGbps: 800, lanes: 8 })],
  });
  const pduDef = device({
    id: 'pdu-3ph-us',
    name: '0U 3-Phase PDU 34.6kW 415V 60A',
    category: 'pdu',
    height: { units: 0, system: 'RU' },
    power: { typicalW: 0, maxW: 0, capacityW: 34_600 },
    ports: [portGroup({ id: 'bank-a-c19', role: 'outlet', formFactor: 'C19', count: 6, bank: 'A', phase: 'L1', breakerA: 20 })],
  });
  const acmeRuRack = rackFrame({
    id: 'acme-custom-rack',
    name: 'Acme Custom Rack',
    units: 42,
    unitSystem: 'RU',
    maxLoadKg: 1360,
    maxPowerW: 30_000,
    sideElements: [
      { id: 'pdu-bay-l', name: 'PDU bay L', side: 'left', widthMm: 100, depthMm: 1000, slots: [{ position: 1, units: 42 }], weightKg: 5, accepts: ['pdu'], faces: 'rear', inside: true },
      { id: 'pdu-bay-r', name: 'PDU bay R', side: 'right', widthMm: 100, depthMm: 1000, slots: [{ position: 1, units: 42 }], weightKg: 5, accepts: ['pdu'], faces: 'rear', inside: true },
    ],
  });

  it('treats RU-in-OU, OU-in-RU, and SideElement Accepts-rejected placements as unmounted across Elevation, Cabling, inspector, metrics, and BOM', () => {
    const leafRack: RackDesign = rackDesign({
      id: 'leaf-rack',
      name: 'Leaf Rack',
      abbr: 'LF',
      templateId: acmeRuRack.id,
      placements: [
        newPlacement('sw1', swDef.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('pdu1', pduDef.id, 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
      ],
      cables: [
        {
          id: 'c-pwr',
          mediaId: 'power-c19-c20',
          from: [{ placementId: 'sw1', portRef: 'psu/1' }],
          to: [{ placementId: 'pdu1', portRef: 'bank-a-c19/1' }],
          route: 'left',
          lengthM: 2,
          quantity: 1,
        },
      ],
    });

    const libValid = library({ racks: [acmeRuRack], devices: [swDef, pduDef] });
    const validMetrics = computeRackMetrics(libValid, leafRack);
    expect([validMetrics.usedUnits, validMetrics.deviceCount, validMetrics.typicalW, validMetrics.maxW, validMetrics.supplyCapacityW]).toEqual([
      2, 2, 1600, 2800, 34_600,
    ]);
    expect(validMetrics.warnings).toEqual([]);
    expect(designIssues(libValid, leafRack).count).toBe(0);

    const acmeOuNoPduLeft: RackTemplate = {
      ...acmeRuRack,
      unitSystem: 'OU',
      sideElements: acmeRuRack.sideElements.map((e) => (e.id === 'pdu-bay-l' ? { ...e, accepts: [] } : e)),
    };
    const libEdited = library({ racks: [acmeOuNoPduLeft], devices: [swDef, pduDef] });

    expect(leafRack.placements.map((p) => [p.label, isUnmountedPlacement(libEdited, leafRack, p)])).toEqual([
      ['SW1', true],
      ['PDU1', true],
    ]);

    const m = computeRackMetrics(libEdited, leafRack);
    expect([m.usedUnits, m.totalUnits, m.deviceCount, m.typicalW, m.maxW, m.supplyCapacityW, m.deviceWeightKg]).toEqual([
      0, 42, 0, 0, 0, 0, 0,
    ]);
    expect(m.warnings).toEqual([
      'SW1: RU device does not fit a OU rack',
      'PDU1: PDU bay L does not accept PDU (takes nothing)',
    ]);

    const flatBom = buildRackBom(libEdited, leafRack);
    const treeBom = buildRackBomTree(libEdited, leafRack)!;
    expect(flatBom.map((l) => [l.kind, l.item, l.qty])).toEqual([['rack', 'Acme Custom Rack', 1]]);
    expect(treeLines(treeBom).map((l) => [l.kind, l.item, l.qty])).toEqual([['rack', 'Acme Custom Rack', 1]]);
    const csv = bomTreeToCsv(treeBom);
    expect(csv).not.toContain('64x800G OSFP Switch');
    expect(csv).not.toContain('0U 3-Phase PDU');

    const summaryHtml = renderToStaticMarkup(<RackSummaryPanel lib={libEdited} design={leafRack} />);
    expect(summaryHtml).toContain('0 / 42');
    expect(summaryHtml).toContain('0 / 1360 kg');
    expect(summaryHtml).toContain('SW1: RU device does not fit a OU rack');
    expect(summaryHtml).toContain('PDU1: PDU bay L does not accept PDU (takes nothing)');
    expect(summaryHtml).not.toContain('64x800G OSFP Switch (2PSU)');
    expect(summaryHtml).not.toContain('0U 3-Phase PDU 34.6kW 415V 60A');

    expect(estimateLengthM(libEdited, leafRack, leafRack.cables[0]!)).toBeUndefined();
    expect(effectiveLengthM(libEdited, leafRack, leafRack.cables[0]!)).toBe(0);
    expect(cableIssues(libEdited, leafRack, leafRack.cables[0]!)).toEqual([
      'A SW1 psu/1: RU device does not fit a OU rack',
      'B PDU1 bank-a-c19/1: PDU bay L does not accept PDU (takes nothing)',
    ]);

    const geo = rackGeometry(acmeOuNoPduLeft, 34);
    expect(placementRect(leafRack.placements[0]!, swDef, acmeOuNoPduLeft, geo)).toEqual({ x: 0, y: 0, w: 0, h: 0 });
    expect(placementRect(leafRack.placements[1]!, pduDef, acmeOuNoPduLeft, geo)).toEqual({ x: 0, y: 0, w: 0, h: 0 });
    expect(routeCables(libEdited, leafRack, acmeOuNoPduLeft, geo)).toEqual([]);

    const elevHtml = renderToStaticMarkup(
      <RackElevation
        lib={libEdited}
        design={leafRack}
        onSelect={() => {}}
        onSelectCable={() => {}}
        onDropDevice={() => {}}
        onMove={() => {}}
      />,
    );
    expect(elevHtml).toContain('Acme Custom Rack · 0/42 OU · 0 W typ');
    expect(elevHtml).not.toContain('2/42 OU');
    expect(elevHtml).toContain('data-unmounted="true"');
    expect(elevHtml).toContain('Unmounted devices (2)');
    expect(elevHtml).toContain('SW1 · 64x800G OSFP Switch (2PSU) — RU device does not fit a OU rack');
    expect(elevHtml).toContain('PDU1 · 0U 3-Phase PDU 34.6kW 415V 60A — PDU bay L does not accept PDU (takes nothing)');

    const cablingHtml = renderToStaticMarkup(
      <CablingView lib={libEdited} design={leafRack} editor={noopEditor} onSelectCable={() => {}} />,
    );
    expect(cablingHtml).toContain('2 unmounted (SW1, PDU1)');
    expect(cablingHtml).toContain('No mounted devices placed (remount unmounted devices in Elevation).');

    const deviceListHtml = renderToStaticMarkup(
      <DesignInspector
        lib={libEdited}
        design={leafRack}
        editor={noopEditor}
        tab="placement"
        onSelectPlacement={() => {}}
        onTabChange={() => {}}
        onSelectCable={() => {}}
        onError={() => {}}
      />,
    );
    expect(deviceListHtml).toContain('Unmounted devices');
    expect(deviceListHtml).toContain('SW1 · 64x800G OSFP Switch (2PSU) ⚠');
    expect(deviceListHtml).toContain('PDU1 · 0U 3-Phase PDU 34.6kW 415V 60A ⚠');

    const pduInspectorHtml = renderToStaticMarkup(
      <DesignInspector
        lib={libEdited}
        design={leafRack}
        editor={noopEditor}
        placementId="pdu1"
        tab="placement"
        onSelectPlacement={() => {}}
        onTabChange={() => {}}
        onSelectCable={() => {}}
        onError={() => {}}
      />,
    );
    expect(pduInspectorHtml).toContain('PDU bay L, slot 1 (OU 1–42) (incompatible)');
    expect(pduInspectorHtml).toContain('Move to free side slot: PDU bay R, slot 1 (OU 1–42)');

    const rackAcceptsPatch: RackTemplate = {
      ...acmeOuNoPduLeft,
      sideElements: acmeOuNoPduLeft.sideElements.map((e) => (e.id === 'pdu-bay-l' ? { ...e, accepts: ['patch-panel'] } : e)),
    };
    const zeroUPatch = device({ id: 'patch-0u-custom', category: 'patch-panel', height: { units: 0, system: 'RU' } });
    const libPatch = library({ racks: [rackAcceptsPatch], devices: [swDef, pduDef, zeroUPatch] });
    expect(placementProblem(libPatch, leafRack, zeroUPatch, { kind: 'side', elementId: 'pdu-bay-l', slot: 1 })).toBeUndefined();

    const ouPowerShelf = device({
      id: 'acme-power-shelf-33kw-ou',
      name: 'Acme 1OU Power Shelf 33kW',
      category: 'power-shelf',
      height: { units: 1, system: 'OU' },
      power: { typicalW: 0, maxW: 0, capacityW: 33_000 },
    });
    const libOuShelf = library({ racks: [acmeRuRack], devices: [ouPowerShelf] });
    const ouInRuDesign = rackDesign({
      id: 'ou-in-ru',
      templateId: acmeRuRack.id,
      placements: [newPlacement('ps1', ouPowerShelf.id, 'PS1', { kind: 'rack', position: 1, face: 'front' })],
    });
    expect(isUnmountedPlacement(libOuShelf, ouInRuDesign, ouInRuDesign.placements[0]!)).toBe(true);
    const ouInRuMetrics = computeRackMetrics(libOuShelf, ouInRuDesign);
    expect([ouInRuMetrics.usedUnits, ouInRuMetrics.deviceCount, ouInRuMetrics.supplyCapacityW]).toEqual([0, 0, 0]);
    expect(ouInRuMetrics.warnings).toContain('PS1: OU device does not fit a RU rack');
    expect(buildRackBom(libOuShelf, ouInRuDesign).filter((l) => l.kind === 'device')).toEqual([]);
  });

  it('rejects unit-system-incompatible rack designs in Topo Builder Rack design matching, rackDesignProblems, and Generate DC Layout', () => {
    const acmeOuRack: RackTemplate = { ...acmeRuRack, unitSystem: 'OU' };
    const leafOuRack = rackDesign({
      id: 'leaf-rack',
      name: 'Leaf Rack',
      abbr: 'LF',
      templateId: acmeOuRack.id,
      placements: [newPlacement('sw1', swDef.id, 'SW1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const lib = library({ racks: [acmeOuRack], devices: [swDef] });
    const rackDesigns = [leafOuRack];

    const autoTopoYaml = [
      'schema: dc-lab/topology@1',
      'name: ou-mismatch-pod',
      'device_set_groups:',
      '  leaf:',
      '    role: leaf',
      '    count: 2',
      `    device_type: ${swDef.id}`,
      '    ports:',
      '      up: ["osfp/{1-2}"]',
      'topo: []',
      '',
    ].join('\n');
    const virtualAuto = parseVirtual(autoTopoYaml);
    const hwAuto = topoHardware(lib, virtualAuto);

    expect(compatibleGroupRackDesigns(lib, rackDesigns, swDef.id)).toEqual([]);
    expect(
      renderToStaticMarkup(
        <TopoInspector
          lib={lib}
          rackDesigns={rackDesigns}
          source={autoTopoYaml}
          virtual={virtualAuto}
          hardware={hwAuto}
          selection={{ kind: 'group', name: 'leaf' }}
          onSelect={() => {}}
          onSource={() => {}}
        />,
      ),
    ).not.toContain('Leaf Rack (1 placement)');

    const synAuto = synthesizeDcLayoutFromTopo({
      topo: virtualAuto,
      rackDesigns,
      lib,
      layoutId: 'ou-mismatch-pod',
      layoutName: 'ou-mismatch-pod',
    });
    expect(synAuto.layout.assignments).toHaveLength(0);
    expect(synAuto.groupPlans[0]?.rackCount).toBe(0);
    expect(synAuto.warnings).toContain(
      `Group "leaf" (2 × ${swDef.id}): rack design "Leaf Rack" uses a OU rack template, which does not fit RU device "${swDef.id}".`,
    );

    const dialogHtml = renderToStaticMarkup(
      <GenerateLayoutDialog
        topo={{ id: 'ou-mismatch-pod', source: autoTopoYaml }}
        virtual={virtualAuto}
        lib={lib}
        rackDesigns={rackDesigns}
        existingLayouts={[]}
        onCancel={() => {}}
        onConfirm={() => {}}
      />,
    );
    expect(dialogHtml).toContain('Unmapped (no matching rack design)');
    expect(dialogHtml).toContain('2 → 0 racks');
    expect(dialogHtml).toContain('uses a OU rack template, which does not fit RU device');
    expect(dialogHtml).toMatch(/<button[^>]*disabled=""[^>]*>Generate<\/button>/);

    const explicitTopoYaml = autoTopoYaml.replace(
      `    device_type: ${swDef.id}\n`,
      `    device_type: ${swDef.id}\n    rack_design: leaf-rack\n`,
    );
    const virtualExplicit = parseVirtual(explicitTopoYaml);
    const hwExplicit = topoHardware(lib, virtualExplicit);
    const expectedMsg = `group leaf: rack_design "Leaf Rack" (leaf-rack) uses a OU rack template, which does not fit RU device 64x800G OSFP Switch (2PSU) (${swDef.id})`;
    expect(rackDesignProblems(lib, virtualExplicit, rackDesigns).map((p) => p.message)).toEqual([expectedMsg]);
    expect(hardwareProblems(lib, virtualExplicit, hwExplicit, rackDesigns).map((p) => p.message)).toContain(expectedMsg);
    expect(
      renderToStaticMarkup(
        <TopoInspector
          lib={lib}
          rackDesigns={rackDesigns}
          source={explicitTopoYaml}
          virtual={virtualExplicit}
          hardware={hwExplicit}
          selection={{ kind: 'group', name: 'leaf' }}
          onSelect={() => {}}
          onSource={() => {}}
        />,
      ),
    ).toContain('Leaf Rack (incompatible)');
  });

  it('surfaces active rack-design placement, power overload, and in-rack cable maxLengthM warnings on the DC Layout floorplan, tooltips, and totals', () => {
    const acmeOuNoPduLeft: RackTemplate = {
      ...acmeRuRack,
      unitSystem: 'OU',
      sideElements: acmeRuRack.sideElements.map((e) => (e.id === 'pdu-bay-l' ? { ...e, accepts: [] } : e)),
    };
    const tightPowerRack: RackTemplate = {
      ...acmeRuRack,
      id: 'tight-power-rack',
      name: 'Tight Power Rack 42RU',
      maxPowerW: 2000,
    };
    const standardRuRack: RackTemplate = { ...acmeRuRack, id: 'standard-42ru' };
    const lib = library({ racks: [acmeOuNoPduLeft, tightPowerRack, standardRuRack], devices: [swDef, pduDef] });

    const leafRack = rackDesign({
      id: 'leaf-rack',
      templateId: acmeOuNoPduLeft.id,
      placements: [
        newPlacement('sw1', swDef.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('pdu1', pduDef.id, 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
      ],
    });
    const overloadRack = rackDesign({
      id: 'overload-rack',
      templateId: tightPowerRack.id,
      placements: [newPlacement('sw1', swDef.id, 'SW1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const overLengthCableRun: CableRun = {
      id: 'c-dac-over',
      mediaId: 'dac-800g',
      from: [{ placementId: 'sw1', portRef: 'osfp/1' }],
      to: [{ placementId: 'sw2', portRef: 'osfp/1' }],
      route: 'left',
      quantity: 1,
    };
    const cableErrorRack = rackDesign({
      id: 'cable-err-rack',
      templateId: standardRuRack.id,
      placements: [
        newPlacement('sw1', swDef.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('sw2', swDef.id, 'SW2', { kind: 'rack', position: 41, face: 'front' }),
      ],
      cables: [overLengthCableRun],
    });

    const allDesigns = [leafRack, overloadRack, cableErrorRack];
    const designs = (id: string) => allDesigns.find((d) => d.id === id);
    const rowAdded = addRowAfter(newLayout('dc-errors', 'Validation Hall'));
    const rowId = rowAdded.id!;
    const layout = {
      ...rowAdded.layout,
      assignments: [
        { id: 'a1', rowId, startTile: 0, designId: leafRack.id, label: 'R01-01' },
        { id: 'a2', rowId, startTile: 1, designId: leafRack.id, label: 'R01-02' },
        { id: 'a3', rowId, startTile: 2, designId: overloadRack.id, label: 'R01-03' },
        { id: 'a4', rowId, startTile: 3, designId: cableErrorRack.id, label: 'R01-04' },
      ],
    };

    const dcM = computeDcMetrics(lib, designs, layout);
    expect(dcM.rows[0]?.hasProblem).toBe(true);
    expect(dcM.warnings).toEqual([
      'R01-01: SW1: RU device does not fit a OU rack',
      'R01-01: PDU1: PDU bay L does not accept PDU (takes nothing)',
      'R01-02: SW1: RU device does not fit a OU rack',
      'R01-02: PDU1: PDU bay L does not accept PDU (takes nothing)',
      'R01-03: Max power 2.80 kW exceeds rack rating 2.00 kW',
      'R01-04: SW1 osfp/1 → SW2 osfp/1: 800G OSFP DAC length 3 m exceeds max 2 m',
    ]);
    expect(
      buildDcBom(lib, designs, layout)
        .filter((l) => l.kind === 'device')
        .map((l) => [l.item, l.qty]),
    ).toEqual([['64x800G OSFP Switch (2PSU)', 3]]);

    const dcSummaryHtml = renderToStaticMarkup(<DcSummaryPanel lib={lib} designs={designs} layout={layout} />);
    expect(dcSummaryHtml).toContain('R01-01: SW1: RU device does not fit a OU rack');
    expect(dcSummaryHtml).toContain('R01-01: PDU1: PDU bay L does not accept PDU (takes nothing)');
    expect(dcSummaryHtml).toContain('R01-03: Max power 2.80 kW exceeds rack rating 2.00 kW');
    expect(dcSummaryHtml).toContain('R01-04: SW1 osfp/1 → SW2 osfp/1: 800G OSFP DAC length 3 m exceeds max 2 m');

    const plan = computeFloorPlan(layout);
    const rowSvg = renderToStaticMarkup(
      createElement(
        'svg',
        null,
        createElement(RowDrawing, {
          lib,
          designs,
          layout,
          row: layout.colos[0]!.rows[0]!,
          rect: plan.rects.get(rowId)!,
          powerW: dcM.rows[0]!.typicalW,
          onSelect: () => {},
          onHeaderPointerDown: () => {},
          onRackPointerDown: () => {},
          onRackHover: () => {},
        }),
      ),
    );
    expect([...rowSvg.matchAll(/data-rack-problem="true"/g)]).toHaveLength(4);
    expect(rowSvg).toContain('R01-01 — ⚠ SW1: RU device does not fit a OU rack');
    expect(rowSvg).toContain('⚠ PDU1: PDU bay L does not accept PDU (takes nothing)');
    expect(rowSvg).toContain('R01-03 — ⚠ Max power 2.80 kW exceeds rack rating 2.00 kW');
    expect(rowSvg).toContain('R01-04 — ⚠ SW1 osfp/1 → SW2 osfp/1: 800G OSFP DAC length 3 m exceeds max 2 m');

    expect(rackSummary(lib, designs, layout.assignments[0]!, layout)).toContain(
      '⚠ PDU1: PDU bay L does not accept PDU (takes nothing)',
    );
    expect(rackSummary(lib, designs, layout.assignments[3]!, layout)).toContain(
      '⚠ SW1 osfp/1 → SW2 osfp/1: 800G OSFP DAC length 3 m exceeds max 2 m',
    );
  });
});
