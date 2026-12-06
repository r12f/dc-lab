import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { buildLayoutDerived } from '../layout/derived';
import { computeFacilityLoads, facilityCapacityKw, normalizeFacilityForKind } from '../layout/facility-load';
import { buildDcBomGroups, computeDcMetrics } from '../layout/metrics';
import { newFacility, newLayout, withColo } from '../layout/factory';
import type { DcLayout } from '../layout/types';
import { Library } from '../library/library';
import { loadProjectFolder, planFolderSave } from '../project/folder';
import { emptyProject } from '../project/types';
import { LayoutInspector } from '../../features/layout/layout-inspector';
import type { LayoutEditor } from '../../features/layout/use-layout-editor';
import { useAppStore } from '../../state/store';
import { CATALOG_DEVICE_FIXTURES } from './catalog-fixture';
import { createRawDirectory } from './example-project';

const baselineState = {
  project: useAppStore.getInitialState().project,
  selected: structuredClone(useAppStore.getInitialState().selected),
};

afterEach(() => {
  Object.assign(useAppStore.getInitialState(), {
    project: baselineState.project,
    selected: structuredClone(baselineState.selected),
  });
  useAppStore.setState({
    project: baselineState.project,
    selected: structuredClone(baselineState.selected),
  });
});

const noopLayoutEditor: LayoutEditor = {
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
};

const LEGACY_MANIFEST = [
  'schema: dc-lab/project@2',
  'name: Untitled project',
  'propertyDefs: []',
  'builtinProperties: {}',
  'builtinProfiles: {}',
  'devices:',
  '  - { schema: dc-lab/device@1, path: devices/default.yaml }',
  '  - { schema: dc-lab/device@1, path: devices/*.yaml }',
  'optics:',
  '  - { schema: dc-lab/optic@1, path: optics/default.yaml }',
  '  - { schema: dc-lab/optic@1, path: optics/*.yaml }',
  'cables:',
  '  - { schema: dc-lab/cable@1, path: cables/default.yaml }',
  '  - { schema: dc-lab/cable@1, path: cables/*.yaml }',
  'rack_frames:',
  '  - { schema: dc-lab/rack@1, path: rack_frames/default.yaml }',
  '  - { schema: dc-lab/rack@1, path: rack_frames/*.yaml }',
  'racks:',
  '  - { schema: dc-lab/rack-design@1, path: racks/*.yaml }',
  'items:',
  '  - { schema: dc-lab/item@1, path: items/default.yaml }',
  '  - { schema: dc-lab/item@1, path: items/*.yaml }',
  'layouts:',
  '  - { schema: dc-lab/layout@2, path: layouts/*.yaml }',
  'topologies:',
  '  - { schema: dc-lab/topology@1, path: topologies/*.yaml }',
  '',
].join('\n');

const LEGACY_LAYOUT = [
  'schema: dc-lab/layout@2',
  'name: New DC layout',
  'colos:',
  '  - id: colo-1',
  '    name: C01',
  '    x: 0',
  '    "y": 0',
  '    room: { widthMm: 20000, depthMm: 16000 }',
  '    whitespace: { x: 3000, "y": 2000, widthMm: 14000, depthMm: 12000 }',
  '    facilities:',
  '      - { id: pdu, kind: pdu, name: PDU 1, x: 200, "y": 200, widthMm: 1200, depthMm: 800, deviceId: dc-pdu-floor }',
  '      - { id: cooling, kind: cooling, name: CRAH 1, x: 1600, "y": 200, widthMm: 2400, depthMm: 900, deviceId: chiller-in-row }',
  '    rows: []',
  '    aisles: []',
  '    sequence: []',
  '    trays: []',
  '    doors: []',
  'assignments: []',
  '',
].join('\n');

describe('DC Layout facilities referencing devices absent from the project', () => {
  const floorPdu = CATALOG_DEVICE_FIXTURES.find((d) => d.id === 'dc-pdu-floor')!;
  const inRowChiller = CATALOG_DEVICE_FIXTURES.find((d) => d.id === 'chiller-in-row')!;

  it('preserves facility deviceId across folder load, setProject, unrelated edits, and save, and restores links once devices are added back', async () => {
    const dir = createRawDirectory({
      'main.dclab.yaml': LEGACY_MANIFEST,
      'layouts/dc-layout.yaml': LEGACY_LAYOUT,
    });
    const loaded = await loadProjectFolder(dir);
    expect(loaded.problems).toEqual([]);

    useAppStore.getState().setProject(loaded.project);
    const inStore = useAppStore.getState().project;
    expect(inStore.layouts[0]!.colos[0]!.facilities.map((f) => [f.id, f.deviceId])).toEqual([
      ['pdu', 'dc-pdu-floor'],
      ['cooling', 'chiller-in-row'],
    ]);

    // Zero-diff save right after opening: opening does not silently modify layouts/dc-layout.yaml.
    expect(planFolderSave(loaded.folder, inStore)).toEqual({ writes: [], deletes: [] });

    // Unrelated edit (renaming PDU 1 -> PDU A) keeps deviceId on both PDU A and untouched CRAH 1.
    const lib = new Library(BUILTIN_CATALOG, inStore);
    useAppStore.getState().update('layouts', 'dc-layout', (l) => ({
      ...l,
      colos: l.colos.map((c) => ({
        ...c,
        facilities: c.facilities.map((f) =>
          f.id === 'pdu' ? normalizeFacilityForKind(lib, { ...f, name: 'PDU A' }) : f,
        ),
      })),
    }));

    const afterEdit = useAppStore.getState().project;
    expect(afterEdit.layouts[0]!.colos[0]!.facilities.map((f) => [f.name, f.deviceId])).toEqual([
      ['PDU A', 'dc-pdu-floor'],
      ['CRAH 1', 'chiller-in-row'],
    ]);

    const savePlan = planFolderSave(loaded.folder, afterEdit);
    expect(savePlan.writes.map((w) => w.path)).toEqual(['layouts/dc-layout.yaml']);
    const savedYaml = savePlan.writes[0]!.text;
    expect(savedYaml).toContain('name: PDU A');
    expect(savedYaml).toContain('deviceId: dc-pdu-floor');
    expect(savedYaml).toContain('deviceId: chiller-in-row');

    // Adding the devices back later restores facility links, item capacities, and DC BOM Facility Items.
    const ratedFloorPdu = { ...floorPdu, power: { ...floorPdu.power, capacityW: 500_000 } };
    const ratedChiller = { ...inRowChiller, cooling: { capacityKw: 80, pumpW: 0 } };
    useAppStore.getState().upsert('devices', ratedFloorPdu);
    useAppStore.getState().upsert('devices', ratedChiller);
    const restoredProject = useAppStore.getState().project;
    const restoredLib = new Library(BUILTIN_CATALOG, restoredProject);
    const restoredLayout = restoredProject.layouts[0]!;
    const designs = () => undefined;

    expect(computeFacilityLoads(restoredLib, designs, restoredLayout).warnings).toEqual([]);
    expect(computeDcMetrics(restoredLib, designs, restoredLayout).warnings).toEqual([]);
    expect(buildLayoutDerived(restoredLib, designs, restoredLayout).metrics.warnings).toEqual([]);
    expect(facilityCapacityKw(restoredLib, restoredLayout.colos[0]!.facilities[0]!)).toBe(500);
    expect(facilityCapacityKw(restoredLib, restoredLayout.colos[0]!.facilities[1]!)).toBe(80);
    expect(buildDcBomGroups(restoredLib, designs, restoredLayout).dc.facilities.map((l) => l.item)).toEqual([
      floorPdu.name,
      inRowChiller.name,
    ]);
  });

  it('reports unknown facility devices in computeFacilityLoads, computeDcMetrics, buildLayoutDerived, and LayoutInspector', () => {
    const pdu = { ...newFacility('pdu', 'pdu', 200, 200, 'PDU 1'), deviceId: 'dc-pdu-floor' };
    const cooling = { ...newFacility('cooling', 'cooling', 1600, 200, 'CRAH 1'), deviceId: 'chiller-in-row' };
    const layout: DcLayout = withColo(newLayout('dc-layout', 'New DC layout'), {
      facilities: [pdu, cooling],
    });
    const project = { ...emptyProject('Missing Facility Devices'), layouts: [layout] };
    const lib = new Library(BUILTIN_CATALOG, project);
    const designs = () => undefined;

    const expectedWarnings = [
      'PDU 1: unknown device "dc-pdu-floor"',
      'CRAH 1: unknown device "chiller-in-row"',
    ];
    expect(computeFacilityLoads(lib, designs, layout).warnings).toEqual(expectedWarnings);
    const metrics = computeDcMetrics(lib, designs, layout);
    expect(metrics.warnings).toEqual(expectedWarnings);
    expect(metrics.colos[0]?.hasProblem).toBe(true);

    const derived = buildLayoutDerived(lib, designs, layout);
    expect(derived.facilityLoads.warnings).toEqual(expectedWarnings);
    expect(derived.metrics.warnings).toEqual(expectedWarnings);
    expect(derived.metrics.colos[0]?.hasProblem).toBe(true);

    // Multi-colo warning prefix matches facility overload convention.
    const multiColoLayout: DcLayout = {
      ...layout,
      colos: [
        layout.colos[0]!,
        { ...layout.colos[0]!, id: 'colo-2', name: 'C02', x: 25000, facilities: [] },
      ],
    };
    expect(computeDcMetrics(lib, designs, multiColoLayout).warnings).toEqual([
      'C01 · PDU 1: unknown device "dc-pdu-floor"',
      'C01 · CRAH 1: unknown device "chiller-in-row"',
    ]);
    expect(buildLayoutDerived(lib, designs, multiColoLayout).metrics.warnings).toEqual([
      'C01 · PDU 1: unknown device "dc-pdu-floor"',
      'C01 · CRAH 1: unknown device "chiller-in-row"',
    ]);

    // Inspector shows the missing device id in the dropdown (not "(none)") and surfaces the warning.
    const pduHtml = renderToStaticMarkup(
      <LayoutInspector
        lib={lib}
        designs={designs}
        layout={layout}
        derived={derived}
        coloId="colo-1"
        editor={noopLayoutEditor}
        selection={{ kind: 'facility', ids: ['pdu'] }}
        onSelect={() => {}}
      />,
    );
    expect(pduHtml).toContain('dc-pdu-floor (not in Devices)');
    expect(pduHtml).toContain('PDU 1: unknown device &quot;dc-pdu-floor&quot;');
    expect(pduHtml).toContain('CRAH 1: unknown device &quot;chiller-in-row&quot;');

    // Multi-selecting a missing-device PDU and an unassigned PDU shows "mixed" (not "(none)") and keeps the warning.
    const layoutWithSecondPdu: DcLayout = withColo(layout, {
      facilities: [...layout.colos[0]!.facilities, newFacility('pdu-2', 'pdu', 200, 1400, 'PDU 2')],
    });
    const mixedPduHtml = renderToStaticMarkup(
      <LayoutInspector
        lib={lib}
        designs={designs}
        layout={layoutWithSecondPdu}
        derived={buildLayoutDerived(lib, designs, layoutWithSecondPdu)}
        coloId="colo-1"
        editor={noopLayoutEditor}
        selection={{ kind: 'facility', ids: ['pdu', 'pdu-2'] }}
        onSelect={() => {}}
      />,
    );
    expect(mixedPduHtml).toContain('>mixed</option>');
    expect(mixedPduHtml).toContain('PDU 1: unknown device &quot;dc-pdu-floor&quot;');

    // Multi-selecting mixed kinds (PDU + Cooling) still displays both unknown-device warnings in Selection.
    const mixedKindHtml = renderToStaticMarkup(
      <LayoutInspector
        lib={lib}
        designs={designs}
        layout={layout}
        derived={derived}
        coloId="colo-1"
        editor={noopLayoutEditor}
        selection={{ kind: 'facility', ids: ['pdu', 'cooling'] }}
        onSelect={() => {}}
      />,
    );
    expect(mixedKindHtml).toContain('⚠ PDU 1: unknown device &quot;dc-pdu-floor&quot;');
    expect(mixedKindHtml).toContain('⚠ CRAH 1: unknown device &quot;chiller-in-row&quot;');
  });

  it('still clears deviceId when switching an unknown-device facility to Other or when a present device has an incompatible category', () => {
    const project = { ...emptyProject('Category Check'), devices: [inRowChiller] };
    const lib = new Library(BUILTIN_CATALOG, project);

    const unknownPdu = { ...newFacility('pdu', 'pdu', 200, 200, 'PDU 1'), deviceId: 'dc-pdu-floor' };
    expect(normalizeFacilityForKind(lib, unknownPdu).deviceId).toBe('dc-pdu-floor');
    expect(normalizeFacilityForKind(lib, { ...unknownPdu, kind: 'other' }).deviceId).toBeUndefined();

    // Known chiller assigned to a PDU facility is incompatible and still cleared.
    const wrongCategoryPdu = { ...newFacility('pdu-2', 'pdu', 200, 200, 'PDU 2'), deviceId: inRowChiller.id };
    expect(normalizeFacilityForKind(lib, wrongCategoryPdu).deviceId).toBeUndefined();
  });
});
