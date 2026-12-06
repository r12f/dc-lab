import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { create } from 'zustand';
import { buildRackBom } from '../domain/bom/rack-bom';
import { buildRackBomTree, treeLines } from '../domain/bom/rack-bom-tree';
import { designIssues } from '../domain/design/issues';
import { computeRackMetrics } from '../domain/design/metrics';
import { newPlacement } from '../domain/design/placement';
import { uniqueId } from '../domain/ids';
import { computeFloorPlan } from '../domain/layout/floor-plan';
import { synthesizeDcLayoutFromTopo } from '../domain/layout/from-topo';
import { assignmentRole } from '../domain/layout/infra';
import { buildDcBom, computeDcMetrics } from '../domain/layout/metrics';
import { spanOf, tilesUsed } from '../domain/layout/tiles';
import { newRack } from '../domain/rack/types';
import { hardwareProblems, rackDesignProblems, topoHardware } from '../domain/topo/hardware';
import { parseVirtual } from '../domain/topo/virtual';
import { CablingView } from '../features/designer/cabling-view';
import { DesignInspector } from '../features/designer/design-inspector';
import { DeviceFilterMenu } from '../features/designer/device-filter-menu';
import { RackElevation } from '../features/designer/rack-elevation';
import { RackSummaryPanel } from '../features/designer/rack-summary-panel';
import type { DesignEditor } from '../features/designer/use-design-editor';
import { DcSummaryPanel } from '../features/layout/dc-summary-panel';
import { rackSummary } from '../features/layout/rack-summary';
import { RowDrawing } from '../features/layout/row-drawing';
import { compatibleGroupRackDesigns } from '../features/topo/topo-inspector';
import { createProjectSlice, type ProjectSlice } from '../state/project-slice';
import { reservedCatalogIds } from '../state/use-catalog-editor';
import { device, library, portGroup, project, rackDesign } from '../test/builders';

function makeNoopEditor(onSetTemplate?: (templateId: string) => void): DesignEditor {
  return {
    addDevice: () => ({}),
    moveTo: () => undefined,
    setRepeat: () => undefined,
    updatePlacement: () => {},
    duplicatePlacement: () => ({}),
    removePlacement: () => {},
    addCable: () => 'c1',
    addCables: () => [],
    updateCable: () => {},
    removeCable: () => {},
    setCrossRack: () => {},
    rename: () => {},
    setAbbr: () => {},
    setTemplate: onSetTemplate ?? (() => {}),
    pickBomItem: () => {},
    setSiAdjustable: () => {},
  };
}

describe('Custom Rack template deletion consistency, non-hijacking + New IDs, and Rack template recovery', () => {
  it('preserves DC Layout footprint, excludes unmounted placements from BOM/power, surfaces missing-template warnings, prevents new-rack hijack, and recovers cleanly on template switch', () => {
    const sw = device({
      id: 'sw-64-del',
      name: '64x800G OSFP Switch (2PSU)',
      category: 'switch',
      height: { units: 2 },
      power: { typicalW: 1600, maxW: 2800 },
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 64, speedGbps: 800, lanes: 8 })],
    });
    const store = create<ProjectSlice>()((...a) => createProjectSlice(...a));
    store.getState().setProject(project({ devices: [sw] }));

    const acmeWideRack = { ...newRack('new-rack'), name: 'Acme Wide Rack 48RU', units: 48, widthMm: 900 };
    store.getState().upsert('racks', acmeWideRack);

    const computeRack = rackDesign({
      id: 'compute-rack',
      name: 'Compute Rack',
      abbr: 'CMP',
      templateId: 'new-rack',
      placements: [newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 45, face: 'front' })],
      bomItems: { 'new-rack': 'new-rack--generic' },
      bomSiAdjustable: { 'new-rack': true },
    });
    store.getState().upsert('rackDesigns', computeRack);

    const topoYaml = `schema: dc-lab/topology@1
name: pod-a
device_set_groups:
  leaf:
    role: leaf
    count: 2
    device_type: ${sw.id}
    rack_design: compute-rack
    ports:
      up: ["osfp/{1-2}"]
topo: []
`;
    const virtual = parseVirtual(topoYaml);
    const libBefore = library(store.getState().project);
    const synBefore = synthesizeDcLayoutFromTopo({
      topo: virtual,
      rackDesigns: store.getState().project.rackDesigns,
      lib: libBefore,
      layoutId: 'pod-a',
      layoutName: 'pod-a',
    });
    expect(synBefore.warnings).toEqual([]);
    store.getState().upsert('layouts', synBefore.layout);

    const designsLookup = () => {
      const byId = new Map(store.getState().project.rackDesigns.map((d) => [d.id, d]));
      return (id: string) => byId.get(id);
    };

    const dcBefore = computeDcMetrics(libBefore, designsLookup(), store.getState().project.layouts[0]!);
    expect(dcBefore.rows[0]?.tilesUsed).toBe(3);
    expect(dcBefore.typicalW).toBe(3200);
    expect(dcBefore.warnings).toEqual([]);

    store.getState().remove('racks', 'new-rack');

    const libDeleted = library(store.getState().project);
    const strandedDesign = store.getState().project.rackDesigns[0]!;
    const layoutAfterDelete = store.getState().project.layouts[0]!;
    expect(strandedDesign.fallbackTileWidth).toBe(1.5);

    const rmDeleted = computeRackMetrics(libDeleted, strandedDesign);
    expect([rmDeleted.totalUnits, rmDeleted.usedUnits, rmDeleted.deviceCount, rmDeleted.typicalW, rmDeleted.maxW, rmDeleted.deviceWeightKg]).toEqual([
      0, 0, 0, 0, 0, 0,
    ]);
    expect(rmDeleted.warnings).toEqual(['Unknown rack template "new-rack"']);
    expect(designIssues(libDeleted, strandedDesign).count).toBe(1);

    expect(buildRackBom(libDeleted, strandedDesign)).toEqual([]);
    const treeDeleted = buildRackBomTree(libDeleted, strandedDesign);
    expect(treeDeleted).toEqual({ key: 'design:compute-rack', label: 'Compute Rack', children: [] });
    expect(treeLines(treeDeleted)).toEqual([]);

    const summaryDeletedHtml = renderToStaticMarkup(
      <RackSummaryPanel lib={libDeleted} design={strandedDesign} onPick={() => {}} onSiAdjustable={() => {}} />,
    );
    expect(summaryDeletedHtml).toContain('bom-tree');
    expect(summaryDeletedHtml).toContain('Compute Rack');
    expect(summaryDeletedHtml).toContain('— empty');
    expect(summaryDeletedHtml).toContain('Unknown rack template &quot;new-rack&quot;');

    expect(
      renderToStaticMarkup(
        <RackElevation
          lib={libDeleted}
          design={strandedDesign}
          onSelect={() => {}}
          onSelectCable={() => {}}
          onDropDevice={() => {}}
          onMove={() => {}}
        />,
      ),
    ).toContain('Unknown rack template &quot;new-rack&quot; — select a Rack template in the inspector.');

    const cablingHtml = renderToStaticMarkup(
      <CablingView lib={libDeleted} design={strandedDesign} editor={makeNoopEditor()} onSelectCable={() => {}} />,
    );
    expect(cablingHtml).toContain('Unknown rack template &quot;new-rack&quot; — select a Rack template in the inspector.');
    expect(cablingHtml).not.toContain('remount unmounted devices in Elevation');

    expect(
      renderToStaticMarkup(
        <DeviceFilterMenu
          lib={libDeleted}
          design={strandedDesign}
          filter={{ hiddenDevices: new Set(), hiddenCables: new Set() }}
          onChange={() => {}}
        />,
      ),
    ).toContain('Devices 0/0');

    const inspectorHtml = renderToStaticMarkup(
      <DesignInspector
        lib={libDeleted}
        design={strandedDesign}
        editor={makeNoopEditor()}
        tab="summary"
        onTabChange={() => {}}
        onSelectPlacement={() => {}}
        onSelectCable={() => {}}
        onError={() => {}}
      />,
    );
    expect(inspectorHtml).toContain('Rack template');
    expect(inspectorHtml).toContain('new-rack (missing)');
    expect(inspectorHtml).toContain('Unknown rack template &quot;new-rack&quot; — select a rack template above.');

    const lookupDeleted = designsLookup();
    expect(spanOf(libDeleted, lookupDeleted, layoutAfterDelete.assignments[0]!)).toEqual({ start: 0, end: 1.5 });
    expect(spanOf(libDeleted, lookupDeleted, layoutAfterDelete.assignments[1]!)).toEqual({ start: 1.5, end: 3 });
    expect(tilesUsed(libDeleted, lookupDeleted, layoutAfterDelete.assignments)).toBe(3);

    const dcDeleted = computeDcMetrics(libDeleted, lookupDeleted, layoutAfterDelete);
    expect([dcDeleted.rackCount, dcDeleted.rows[0]?.tilesUsed, dcDeleted.rows[0]?.hasProblem, dcDeleted.typicalW, dcDeleted.maxW, dcDeleted.weightKg]).toEqual([
      2, 3, true, 0, 0, 0,
    ]);
    expect(dcDeleted.warnings).toEqual([
      'C01-R01-01: Unknown rack template "new-rack"',
      'C01-R01-02: Unknown rack template "new-rack"',
    ]);
    expect(buildDcBom(libDeleted, lookupDeleted, layoutAfterDelete)).toEqual([]);

    const dcSummaryHtml = renderToStaticMarkup(
      <DcSummaryPanel lib={libDeleted} designs={lookupDeleted} layout={layoutAfterDelete} />,
    );
    expect(dcSummaryHtml).toContain('3 / 8');
    expect(dcSummaryHtml).toContain('C01-R01-01: Unknown rack template &quot;new-rack&quot;');

    const plan = computeFloorPlan(layoutAfterDelete);
    const rowSvg = renderToStaticMarkup(
      createElement(
        'svg',
        null,
        createElement(RowDrawing, {
          lib: libDeleted,
          designs: lookupDeleted,
          layout: layoutAfterDelete,
          row: layoutAfterDelete.colos[0]!.rows[0]!,
          rect: plan.rects.get(layoutAfterDelete.colos[0]!.rows[0]!.id)!,
          powerW: dcDeleted.rows[0]!.typicalW,
          onSelect: () => {},
          onHeaderPointerDown: () => {},
          onRackPointerDown: () => {},
          onRackHover: () => {},
        }),
      ),
    );
    expect(rowSvg).toContain('data-rack-problem="true"');
    expect(rowSvg).toContain('3/8 tiles');

    const tipDeleted = rackSummary(libDeleted, lookupDeleted, layoutAfterDelete.assignments[0]!, layoutAfterDelete);
    expect(tipDeleted).toContain('Units 0/0 · 0 device(s)');
    expect(tipDeleted).toContain('⚠ Unknown rack template "new-rack"');

    expect(
      compatibleGroupRackDesigns(libDeleted, store.getState().project.rackDesigns, sw.id).some(
        (x) => x.design.id === 'compute-rack',
      ),
    ).toBe(false);
    expect(rackDesignProblems(libDeleted, virtual, store.getState().project.rackDesigns)).toEqual([
      { message: 'group leaf: rack_design "Compute Rack" (compute-rack) references unknown rack template "new-rack"' },
    ]);
    expect(
      hardwareProblems(libDeleted, virtual, topoHardware(libDeleted, virtual), store.getState().project.rackDesigns).map(
        (p) => p.message,
      ),
    ).toContain('group leaf: rack_design "Compute Rack" (compute-rack) references unknown rack template "new-rack"');

    const synDeleted = synthesizeDcLayoutFromTopo({
      topo: virtual,
      rackDesigns: store.getState().project.rackDesigns,
      lib: libDeleted,
      layoutId: 'pod-a-2',
      layoutName: 'pod-a-2',
    });
    expect(synDeleted.warnings).toContain(
      'Group "leaf": rack design "Compute Rack" (compute-rack) references unknown rack template "new-rack".',
    );

    const takenRackIds = reservedCatalogIds(store.getState().project, 'racks', libDeleted.racks.ids());
    expect(takenRackIds).toContain('new-rack');
    const nextRackId = uniqueId('new-rack', takenRackIds);
    expect(nextRackId).toBe('new-rack-2');

    store.getState().upsert('racks', { ...newRack(nextRackId), name: 'Acme CDU Frame', kind: 'cdu', units: 20 });
    const libAfterNewCdu = library(store.getState().project);
    const lookupAfterNewCdu = designsLookup();
    expect(store.getState().project.rackDesigns[0]?.templateId).toBe('new-rack');
    expect(assignmentRole(libAfterNewCdu, lookupAfterNewCdu, layoutAfterDelete.assignments[0]!)).toBe('it');
    const dcAfterNewCdu = computeDcMetrics(libAfterNewCdu, lookupAfterNewCdu, store.getState().project.layouts[0]!);
    expect(dcAfterNewCdu.warnings).toEqual([
      'C01-R01-01: Unknown rack template "new-rack"',
      'C01-R01-02: Unknown rack template "new-rack"',
    ]);
    expect(dcAfterNewCdu.warnings.some((w) => w.includes('serves no IT rack'))).toBe(false);
    expect(buildDcBom(libAfterNewCdu, lookupAfterNewCdu, store.getState().project.layouts[0]!)).toEqual([]);

    store.getState().update('rackDesigns', 'compute-rack', (d) => {
      const { fallbackTileWidth: _fw, ...rest } = d;
      void _fw;
      return { ...rest, templateId: 'server-48ru-800', bomItems: undefined, bomSiAdjustable: undefined };
    });

    const libRecovered = library(store.getState().project);
    const recoveredDesign = store.getState().project.rackDesigns[0]!;
    expect(recoveredDesign.fallbackTileWidth).toBeUndefined();
    expect('fallbackTileWidth' in recoveredDesign).toBe(false);

    const rmRecovered = computeRackMetrics(libRecovered, recoveredDesign);
    expect([rmRecovered.usedUnits, rmRecovered.totalUnits, rmRecovered.deviceCount, rmRecovered.typicalW]).toEqual([
      2, 48, 1, 1600,
    ]);
    expect(rmRecovered.warnings).toEqual([]);

    const summaryRecoveredHtml = renderToStaticMarkup(
      <RackSummaryPanel lib={libRecovered} design={recoveredDesign} onPick={() => {}} onSiAdjustable={() => {}} />,
    );
    expect(summaryRecoveredHtml).toContain('Rack frame — Server Rack 48RU');
    expect(summaryRecoveredHtml).toContain('class="bom-pick"');

    const dcRecovered = computeDcMetrics(libRecovered, designsLookup(), store.getState().project.layouts[0]!);
    expect(dcRecovered.rows[0]?.tilesUsed).toBe(3);
    expect(dcRecovered.typicalW).toBe(3200);
    expect(dcRecovered.warnings).toEqual([]);
    expect(buildDcBom(libRecovered, designsLookup(), store.getState().project.layouts[0]!).map((l) => [l.item, l.qty])).toEqual([
      ['Server Rack 48RU (800mm, w/ PDU Bays)', 2],
      ['64x800G OSFP Switch (2PSU)', 2],
    ]);
  });
});
