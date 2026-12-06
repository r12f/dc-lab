import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import type { RackTemplate } from '../rack/types';
import { newDesign } from '../design/factory';
import { isUnmountedPlacement, newPlacement, placementProblem } from '../design/placement';
import { effectiveLengthM, estimateLengthM } from '../design/cabling';
import { cableIssues } from '../design/connectors';
import { computeRackMetrics } from '../design/metrics';
import { designIssues } from '../design/issues';
import type { CableRun, RackDesign } from '../design/types';
import { buildRackBom } from '../bom/rack-bom';
import { buildRackBomTree, treeLines } from '../bom/rack-bom-tree';
import { bomTreeToCsv } from '../bom/csv';
import { newLayout } from '../layout/factory';
import { addRowAfter } from '../layout/insert';
import { computeFloorPlan } from '../layout/floor-plan';
import { buildDcBom, computeDcMetrics } from '../layout/metrics';
import { synthesizeDcLayoutFromTopo } from '../layout/from-topo';
import { hardwareProblems, rackDesignProblems, topoHardware } from '../topo/hardware';
import { parseVirtual } from '../topo/virtual';
import { rackGeometry } from '../../drawing/rack-geometry';
import { RackElevation } from '../../features/designer/rack-elevation';
import { CablingView } from '../../features/designer/cabling-view';
import { DesignInspector } from '../../features/designer/design-inspector';
import { RackSummaryPanel } from '../../features/designer/rack-summary-panel';
import { placementRect } from '../../features/designer/placed-device';
import { routeCables } from '../../features/designer/cable-routes';
import type { DesignEditor } from '../../features/designer/use-design-editor';
import { DcSummaryPanel } from '../../features/layout/dc-summary-panel';
import { RowDrawing } from '../../features/layout/row-drawing';
import { rackSummary } from '../../features/layout/rack-summary';
import { compatibleGroupRackDesigns, TopoInspector } from '../../features/topo/topo-inspector';
import { GenerateLayoutDialog } from '../../features/topo/generate-layout-dialog';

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

describe('RU/OU unit-system & SideElement Accepts invalidation across Rack Designer, Topo Builder, and DC Layout', () => {
  it('treats RU-in-OU, OU-in-RU, and SideElement Accepts-rejected placements as unmounted across Elevation, Cabling, inspector, metrics, and BOM', () => {
    const baseRack = BUILTIN_CATALOG_FOR_TESTS.racks.find((r) => r.id === 'network-42ru-600')!;
    const acmeRuRack: RackTemplate = {
      ...structuredClone(baseRack),
      id: 'acme-custom-rack',
      name: 'Acme Custom Rack',
    };

    const leafRack: RackDesign = {
      ...newDesign('leaf-rack', 'Leaf Rack', acmeRuRack.id, 'LF'),
      placements: [
        newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('pdu1', 'pdu-vertical-3ph', 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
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
    };

    // Baseline before editing `Acme Custom Rack`: 2 RU switch + 34.6 kW PDU mounted cleanly, 0 warnings.
    const libValid = new Library(BUILTIN_CATALOG_FOR_TESTS, { ...emptyProject(), racks: [acmeRuRack] });
    const validMetrics = computeRackMetrics(libValid, leafRack);
    expect(validMetrics.usedUnits).toBe(2);
    expect(validMetrics.deviceCount).toBe(2);
    expect(validMetrics.typicalW).toBe(1600);
    expect(validMetrics.maxW).toBe(2800);
    expect(validMetrics.supplyCapacityW).toBe(34_600);
    expect(validMetrics.warnings).toEqual([]);
    expect(designIssues(libValid, leafRack).count).toBe(0);

    // Edit `Acme Custom Rack`: switch `Unit` from `RU` -> `OU`, and `PDU bay L` `Accepts` -> `Nothing (space only)`.
    const acmeOuNoPduLeft: RackTemplate = {
      ...acmeRuRack,
      unitSystem: 'OU',
      sideElements: acmeRuRack.sideElements.map((e) =>
        e.id === 'pdu-bay-l' ? { ...e, accepts: [] } : e,
      ),
    };
    const libEdited = new Library(BUILTIN_CATALOG_FOR_TESTS, { ...emptyProject(), racks: [acmeOuNoPduLeft] });

    // 1. Both placements are unmounted:
    expect(leafRack.placements.map((p) => [p.label, isUnmountedPlacement(libEdited, leafRack, p)])).toEqual([
      ['SW1', true],
      ['PDU1', true],
    ]);

    // 2. Metrics exclude both unmounted placements (0/42 OU, 0 devices, 0 W, 0 kg payload, 0 W supply) while keeping warnings:
    const m = computeRackMetrics(libEdited, leafRack);
    expect(m.usedUnits).toBe(0);
    expect(m.totalUnits).toBe(42);
    expect(m.deviceCount).toBe(0);
    expect(m.typicalW).toBe(0);
    expect(m.maxW).toBe(0);
    expect(m.supplyCapacityW).toBe(0);
    expect(m.deviceWeightKg).toBe(0);
    expect(m.warnings).toEqual([
      'SW1: RU device does not fit a OU rack',
      'PDU1: PDU bay L does not accept PDU (takes nothing)',
    ]);

    // 3. Rack BOM (flat, tree, and CSV) bills only the rack frame (never billing the rejected PDU alongside 0 W supply capacity):
    const flatBom = buildRackBom(libEdited, leafRack);
    const treeBom = buildRackBomTree(libEdited, leafRack)!;
    expect(flatBom.map((l) => [l.kind, l.item, l.qty])).toEqual([
      ['rack', 'Acme Custom Rack', 1],
    ]);
    expect(treeLines(treeBom).map((l) => [l.kind, l.item, l.qty])).toEqual([
      ['rack', 'Acme Custom Rack', 1],
    ]);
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

    // 4. In-rack cable touching unmounted SW1/PDU1 resolves to 0 m and reports exact unit-system / side-accepts reasons:
    expect(estimateLengthM(libEdited, leafRack, leafRack.cables[0]!)).toBeUndefined();
    expect(effectiveLengthM(libEdited, leafRack, leafRack.cables[0]!)).toBe(0);
    expect(cableIssues(libEdited, leafRack, leafRack.cables[0]!)).toEqual([
      'A SW1 psu/1: RU device does not fit a OU rack',
      'B PDU1 bank-a-c19/1: PDU bay L does not accept PDU (takes nothing)',
    ]);

    // 5. `RackElevation` (`designer.canvas.viewport`) omits both from rails/side bays, draws 0 cable stubs, and renders Unmounted devices (2):
    const geo = rackGeometry(acmeOuNoPduLeft, 34);
    const swDef = libEdited.devices.get('switch-64x800g-osfp')!;
    const pduDef = libEdited.devices.get('pdu-vertical-3ph')!;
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

    // 6. `CablingView` (`designer.canvas.viewport`) hides unmounted endpoints and shows the unmounted callout:
    const cablingHtml = renderToStaticMarkup(
      <CablingView lib={libEdited} design={leafRack} editor={noopEditor} onSelectCable={() => {}} />,
    );
    expect(cablingHtml).toContain('2 unmounted (SW1, PDU1)');
    expect(cablingHtml).toContain('No mounted devices placed (remount unmounted devices in Elevation).');

    // 7. `DesignInspector` (`designer.right.device`) lists both in Unmounted devices, marks `PDU bay L, slot 1 (incompatible)`, and offers `PDU bay R`:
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

    // 8. When `PDU bay L` is converted to `Accepts = Patch / Fiber Housing`, unmounted `PDU1` does not block mounting a valid 0U patch panel in slot 1:
    const rackAcceptsPatch: RackTemplate = {
      ...acmeOuNoPduLeft,
      sideElements: acmeOuNoPduLeft.sideElements.map((e) =>
        e.id === 'pdu-bay-l' ? { ...e, accepts: ['patch-panel'] } : e,
      ),
    };
    const zeroUPatch = {
      ...structuredClone(BUILTIN_CATALOG_FOR_TESTS.devices.find((d) => d.category === 'patch-panel')!),
      id: 'patch-0u-custom',
      height: { units: 0, system: 'RU' as const },
    };
    const libPatch = new Library(BUILTIN_CATALOG_FOR_TESTS, {
      ...emptyProject(),
      racks: [rackAcceptsPatch],
      devices: [zeroUPatch],
    });
    expect(
      placementProblem(libPatch, leafRack, zeroUPatch, { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
    ).toBeUndefined();

    // 9. Reverse direction (`OU` device in an `RU` rack):
    const ouPowerShelf = {
      ...structuredClone(BUILTIN_CATALOG_FOR_TESTS.devices.find((d) => d.id === 'power-shelf-mgx-110kw')!),
      id: 'acme-power-shelf-110kw-ou',
      name: 'Acme 1OU Power Shelf 110kW',
      height: { units: 1, system: 'OU' as const },
    };
    const libOuShelf = new Library(BUILTIN_CATALOG_FOR_TESTS, { ...emptyProject(), devices: [ouPowerShelf] });
    const ouInRuDesign: RackDesign = {
      ...newDesign('ou-in-ru', 'OU In RU Rack', 'network-42ru-600', 'OIR'),
      placements: [
        newPlacement('ps1', ouPowerShelf.id, 'PS1', { kind: 'rack', position: 1, face: 'front' }),
      ],
    };
    expect(isUnmountedPlacement(libOuShelf, ouInRuDesign, ouInRuDesign.placements[0]!)).toBe(true);
    const ouInRuMetrics = computeRackMetrics(libOuShelf, ouInRuDesign);
    expect(ouInRuMetrics.usedUnits).toBe(0);
    expect(ouInRuMetrics.deviceCount).toBe(0);
    expect(ouInRuMetrics.supplyCapacityW).toBe(0);
    expect(ouInRuMetrics.warnings).toContain('PS1: OU device does not fit a RU rack');
    expect(buildRackBom(libOuShelf, ouInRuDesign).filter((l) => l.kind === 'device')).toEqual([]);
  });

  it('rejects unit-system-incompatible rack designs in Topo Builder Rack design matching, rackDesignProblems, and Generate DC Layout', () => {
    const baseRack = BUILTIN_CATALOG_FOR_TESTS.racks.find((r) => r.id === 'network-42ru-600')!;
    const acmeOuRack: RackTemplate = {
      ...structuredClone(baseRack),
      id: 'acme-custom-rack',
      name: 'Acme Custom Rack',
      unitSystem: 'OU',
    };
    const leafOuRack: RackDesign = {
      ...newDesign('leaf-rack', 'Leaf Rack', acmeOuRack.id, 'LF'),
      placements: [
        newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
      ],
    };
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, { ...emptyProject(), racks: [acmeOuRack] });
    const rackDesigns = [leafOuRack];

    const autoTopoYaml = [
      'schema: dc-lab/topology@1',
      'name: ou-mismatch-pod',
      'device_set_groups:',
      '  leaf:',
      '    role: leaf',
      '    count: 2',
      '    device_type: switch-64x800g-osfp',
      '    ports:',
      '      up: ["osfp/{1-2}"]',
      'topo: []',
      '',
    ].join('\n');
    const virtualAuto = parseVirtual(autoTopoYaml);
    const hwAuto = topoHardware(lib, virtualAuto);

    // 1. `compatibleGroupRackDesigns` and `TopoInspector` (`topo.left-bottom.group-general`) exclude the OU rack design:
    expect(compatibleGroupRackDesigns(lib, rackDesigns, 'switch-64x800g-osfp')).toEqual([]);
    const autoInspHtml = renderToStaticMarkup(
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
    );
    expect(autoInspHtml).not.toContain('Leaf Rack (1 placement)');

    // 2. Under `Auto`, `synthesizeDcLayoutFromTopo` & `GenerateLayoutDialog` synthesize 0 racks, explain the OU vs RU mismatch, and disable Generate:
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
      'Group "leaf" (2 × switch-64x800g-osfp): rack design "Leaf Rack" uses a OU rack template, which does not fit RU device "switch-64x800g-osfp".',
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

    // 3. Explicit `rack_design: leaf-rack` marks `Leaf Rack (incompatible)` in `TopoInspector` and emits a `rackDesignProblems` diagnostic:
    const explicitTopoYaml = autoTopoYaml.replace(
      '    device_type: switch-64x800g-osfp\n',
      '    device_type: switch-64x800g-osfp\n    rack_design: leaf-rack\n',
    );
    const virtualExplicit = parseVirtual(explicitTopoYaml);
    const hwExplicit = topoHardware(lib, virtualExplicit);
    expect(rackDesignProblems(lib, virtualExplicit, rackDesigns).map((p) => p.message)).toEqual([
      'group leaf: rack_design "Leaf Rack" (leaf-rack) uses a OU rack template, which does not fit RU device 64x800G OSFP Switch (2PSU) (switch-64x800g-osfp)',
    ]);
    expect(hardwareProblems(lib, virtualExplicit, hwExplicit, rackDesigns).map((p) => p.message)).toContain(
      'group leaf: rack_design "Leaf Rack" (leaf-rack) uses a OU rack template, which does not fit RU device 64x800G OSFP Switch (2PSU) (switch-64x800g-osfp)',
    );
    const explicitInspHtml = renderToStaticMarkup(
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
    );
    expect(explicitInspHtml).toContain('Leaf Rack (incompatible)');
  });

  it('surfaces active rack-design placement, power/supply overload, and in-rack cable maxLengthM warnings on the DC Layout floorplan, tooltips, and DC totals', () => {
    const baseRack = BUILTIN_CATALOG_FOR_TESTS.racks.find((r) => r.id === 'network-42ru-600')!;
    const acmeOuNoPduLeft: RackTemplate = {
      ...structuredClone(baseRack),
      id: 'acme-custom-rack',
      name: 'Acme Custom Rack',
      unitSystem: 'OU',
      sideElements: baseRack.sideElements.map((e) =>
        e.id === 'pdu-bay-l' ? { ...e, accepts: [] } : e,
      ),
    };
    const tightPowerRack: RackTemplate = {
      ...structuredClone(baseRack),
      id: 'tight-power-rack',
      name: 'Tight Power Rack 42RU',
      maxPowerW: 2000,
    };
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, {
      ...emptyProject(),
      racks: [acmeOuNoPduLeft, tightPowerRack],
    });

    // Design 1: Invalidated RU switch + rejected PDU bay L placement (`0 W` mounted, 2 placement warnings)
    const leafRack: RackDesign = {
      ...newDesign('leaf-rack', 'Leaf Rack', acmeOuNoPduLeft.id, 'LF'),
      placements: [
        newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('pdu1', 'pdu-vertical-3ph', 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
      ],
    };

    // Design 2: Rack power rating overload (`2.80 kW` max > `2.00 kW` rack rating)
    const overloadRack: RackDesign = {
      ...newDesign('overload-rack', 'Overload Rack', tightPowerRack.id, 'OVR'),
      placements: [
        newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
      ],
    };

    // Design 3: In-rack cable `maxLengthM` violation (`dac-800g` 3 m between RU 1 and RU 41 > max 2 m)
    const overLengthCableRun: CableRun = {
      id: 'c-dac-over',
      mediaId: 'dac-800g',
      from: [{ placementId: 'sw1', portRef: 'osfp/1' }],
      to: [{ placementId: 'sw2', portRef: 'osfp/1' }],
      route: 'left',
      quantity: 1,
    };
    const cableErrorRack: RackDesign = {
      ...newDesign('cable-err-rack', 'Cable Error Rack', 'network-42ru-600', 'CER'),
      placements: [
        newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('sw2', 'switch-64x800g-osfp', 'SW2', { kind: 'rack', position: 41, face: 'front' }),
      ],
      cables: [overLengthCableRun],
    };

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

    // 1. `computeDcMetrics` & `DcSummaryPanel` (`layout.right.bom-metrics`) surface all active rack-design errors:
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

    // `DC BOM` excludes the unmounted switches and PDUs on `R01-01`/`R01-02`, billing only the 3 mounted switches on `R01-03`/`R01-04`:
    const dcBom = buildDcBom(lib, designs, layout);
    expect(dcBom.filter((l) => l.kind === 'device').map((l) => [l.item, l.qty])).toEqual([
      ['64x800G OSFP Switch (2PSU)', 3],
    ]);

    const dcSummaryHtml = renderToStaticMarkup(
      <DcSummaryPanel lib={lib} designs={designs} layout={layout} />,
    );
    expect(dcSummaryHtml).toContain('R01-01: SW1: RU device does not fit a OU rack');
    expect(dcSummaryHtml).toContain('R01-01: PDU1: PDU bay L does not accept PDU (takes nothing)');
    expect(dcSummaryHtml).toContain('R01-03: Max power 2.80 kW exceeds rack rating 2.00 kW');
    expect(dcSummaryHtml).toContain('R01-04: SW1 osfp/1 → SW2 osfp/1: 800G OSFP DAC length 3 m exceeds max 2 m');

    // 2. `RowDrawing` (`layout.canvas.viewport`) marks all 4 racks with `data-rack-problem="true"` and renders `!` badges + titles:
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

    // 3. `rackSummary` hover tooltips include in-rack cable violations alongside placement and power warnings:
    expect(rackSummary(lib, designs, layout.assignments[0]!, layout)).toContain(
      '⚠ PDU1: PDU bay L does not accept PDU (takes nothing)',
    );
    expect(rackSummary(lib, designs, layout.assignments[3]!, layout)).toContain(
      '⚠ SW1 osfp/1 → SW2 osfp/1: 800G OSFP DAC length 3 m exceeds max 2 m',
    );
  });
});
