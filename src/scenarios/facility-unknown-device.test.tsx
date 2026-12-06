import { afterEach, describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../catalog';
import { buildLayoutDerived } from '../domain/layout/derived';
import { computeFacilityLoads, facilityCapacityKw, normalizeFacilityForKind } from '../domain/layout/facility-load';
import { buildDcBomGroups, computeDcMetrics } from '../domain/layout/metrics';
import { Library } from '../domain/library/library';
import { loadProjectFolder, planFolderSave } from '../domain/project/folder';
import { useAppStore } from '../state/store';
import { device } from '../test/builders';
import { createRawDirectory } from '../test/examples';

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

describe('Unknown facility device round-trip across folder load, edits, save, and device restoration', () => {
  it('preserves facility deviceId across folder load, unrelated edits, and save, and restores capacities once devices are added back', async () => {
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
    expect(planFolderSave(loaded.folder, inStore)).toEqual({ writes: [], deletes: [] });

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

    const ratedFloorPdu = device({
      id: 'dc-pdu-floor',
      name: 'DC Floor PDU',
      category: 'dc-pdu',
      power: { typicalW: 0, maxW: 0, capacityW: 500_000 },
    });
    const ratedChiller = device({
      id: 'chiller-in-row',
      name: 'In-Row Chiller',
      category: 'chiller',
      cooling: { capacityKw: 80, pumpW: 0 },
    });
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
      ratedFloorPdu.name,
      ratedChiller.name,
    ]);
  });
});
