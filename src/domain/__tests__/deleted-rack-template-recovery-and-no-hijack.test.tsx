import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { create } from 'zustand';
import { describe, expect, it } from 'vitest';
import { SHIPPED_CATALOG, emptyProjectWithTestDevices } from './catalog-fixture';
import { Library } from '../library/library';
import { newRack } from '../rack/types';
import { uniqueId } from '../ids';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { computeRackMetrics } from '../design/metrics';
import { designIssues } from '../design/issues';
import { buildRackBom } from '../bom/rack-bom';
import { buildRackBomTree, treeLines } from '../bom/rack-bom-tree';
import { computeDcMetrics, buildDcBom } from '../layout/metrics';
import { computeFloorPlan } from '../layout/floor-plan';
import { assignmentRole } from '../layout/infra';
import { spanOf, tilesUsed } from '../layout/tiles';
import { synthesizeDcLayoutFromTopo } from '../layout/from-topo';
import { parseVirtual } from '../topo/virtual';
import { hardwareProblems, rackDesignProblems, topoHardware } from '../topo/hardware';
import { createProjectSlice, type ProjectSlice } from '../../state/project-slice';
import { reservedCatalogIds } from '../../state/use-catalog-editor';
import { DesignInspector } from '../../features/designer/design-inspector';
import { RackElevation } from '../../features/designer/rack-elevation';
import { CablingView } from '../../features/designer/cabling-view';
import { RackSummaryPanel } from '../../features/designer/rack-summary-panel';
import { DeviceFilterMenu } from '../../features/designer/device-filter-menu';
import type { DesignEditor } from '../../features/designer/use-design-editor';
import { DcSummaryPanel } from '../../features/layout/dc-summary-panel';
import { RowDrawing } from '../../features/layout/row-drawing';
import { rackSummary } from '../../features/layout/rack-summary';
import { compatibleGroupRackDesigns } from '../../features/topo/topo-inspector';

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
    const store = create<ProjectSlice>()((...a) => createProjectSlice(...a));
    store.getState().setProject(emptyProjectWithTestDevices());

    // 1. Create custom 900 mm (1.5-tile) 48RU rack template with default id 'new-rack':
    const acmeWideRack = {
      ...newRack('new-rack'),
      name: 'Acme Wide Rack 48RU',
      units: 48,
      widthMm: 900,
    };
    store.getState().upsert('racks', acmeWideRack);

    // 2. Create Compute Rack on 'new-rack' with SW1 at U45-46:
    const computeRack = {
      ...newDesign('compute-rack', 'Compute Rack', 'new-rack', 'CMP'),
      placements: [
        newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 45, face: 'front' }),
      ],
      bomItems: { 'new-rack': 'new-rack--generic' },
      bomSiAdjustable: { 'new-rack': true },
    };
    store.getState().upsert('rackDesigns', computeRack);

    // 3. Synthesize 2-rack DC Layout from pod-a topology (`R01` uses `3 / 8` tiles: `[0, 1.5)` and `[1.5, 3)`):
    const topoYaml = `schema: dc-lab/topology@1
name: pod-a
device_set_groups:
  leaf:
    role: leaf
    count: 2
    device_type: switch-64x800g-osfp
    rack_design: compute-rack
    ports:
      up: ["osfp/{1-2}"]
topo: []
`;
    const virtual = parseVirtual(topoYaml);
    const libBefore = new Library(SHIPPED_CATALOG, store.getState().project);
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

    // 4. Delete custom rack template 'new-rack' in Racks:
    store.getState().remove('racks', 'new-rack');

    const libDeleted = new Library(SHIPPED_CATALOG, store.getState().project);
    const strandedDesign = store.getState().project.rackDesigns[0]!;
    const layoutAfterDelete = store.getState().project.layouts[0]!;
    expect(strandedDesign.fallbackTileWidth).toBe(1.5);

    // 4a. Rack Designer metrics, issues, BOM, Elevation, Cabling, Filter menu, and DesignInspector stay 100% consistent:
    const rmDeleted = computeRackMetrics(libDeleted, strandedDesign);
    expect(rmDeleted.totalUnits).toBe(0);
    expect(rmDeleted.usedUnits).toBe(0);
    expect(rmDeleted.deviceCount).toBe(0);
    expect(rmDeleted.typicalW).toBe(0);
    expect(rmDeleted.maxW).toBe(0);
    expect(rmDeleted.deviceWeightKg).toBe(0);
    expect(rmDeleted.warnings).toEqual(['Unknown rack template "new-rack"']);
    expect(designIssues(libDeleted, strandedDesign).count).toBe(1);

    expect(buildRackBom(libDeleted, strandedDesign)).toEqual([]);
    const treeDeleted = buildRackBomTree(libDeleted, strandedDesign);
    expect(treeDeleted).toEqual({ key: 'design:compute-rack', label: 'Compute Rack', children: [] });
    expect(treeLines(treeDeleted)).toEqual([]);

    const summaryDeletedHtml = renderToStaticMarkup(
      <RackSummaryPanel
        lib={libDeleted}
        design={strandedDesign}
        onPick={() => {}}
        onSiAdjustable={() => {}}
      />,
    );
    expect(summaryDeletedHtml).toContain('bom-tree');
    expect(summaryDeletedHtml).toContain('Compute Rack');
    expect(summaryDeletedHtml).toContain('— empty');
    expect(summaryDeletedHtml).toContain('Unknown rack template &quot;new-rack&quot;');

    const elevHtml = renderToStaticMarkup(
      <RackElevation
        lib={libDeleted}
        design={strandedDesign}
        onSelect={() => {}}
        onSelectCable={() => {}}
        onDropDevice={() => {}}
        onMove={() => {}}
      />,
    );
    expect(elevHtml).toContain('Unknown rack template &quot;new-rack&quot; — select a Rack template in the inspector.');

    const cablingHtml = renderToStaticMarkup(
      <CablingView lib={libDeleted} design={strandedDesign} editor={makeNoopEditor()} onSelectCable={() => {}} />,
    );
    expect(cablingHtml).toContain('Unknown rack template &quot;new-rack&quot; — select a Rack template in the inspector.');
    expect(cablingHtml).not.toContain('remount unmounted devices in Elevation');

    const filterHtml = renderToStaticMarkup(
      <DeviceFilterMenu
        lib={libDeleted}
        design={strandedDesign}
        filter={{ hiddenDevices: new Set(), hiddenCables: new Set() }}
        onChange={() => {}}
      />,
    );
    expect(filterHtml).toContain('Devices 0/0');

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

    // 4b. DC Layout preserves 1.5-tile widths (`3 / 8` tiles, zero half-tile gap), bills 0 W / 0 items, and flags warnings:
    const lookupDeleted = designsLookup();
    expect(spanOf(libDeleted, lookupDeleted, layoutAfterDelete.assignments[0]!)).toEqual({ start: 0, end: 1.5 });
    expect(spanOf(libDeleted, lookupDeleted, layoutAfterDelete.assignments[1]!)).toEqual({ start: 1.5, end: 3 });
    expect(tilesUsed(libDeleted, lookupDeleted, layoutAfterDelete.assignments)).toBe(3);

    const dcDeleted = computeDcMetrics(libDeleted, lookupDeleted, layoutAfterDelete);
    expect(dcDeleted.rackCount).toBe(2);
    expect(dcDeleted.rows[0]?.tilesUsed).toBe(3);
    expect(dcDeleted.rows[0]?.hasProblem).toBe(true);
    expect(dcDeleted.typicalW).toBe(0);
    expect(dcDeleted.maxW).toBe(0);
    expect(dcDeleted.weightKg).toBe(0);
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

    // 4c. Topo Builder excludes the missing-template design from compatible pickers and reports an explicit problem:
    expect(
      compatibleGroupRackDesigns(libDeleted, store.getState().project.rackDesigns, 'switch-64x800g-osfp').some(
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

    // 5. Clicking `+ New` in Racks (`reservedCatalogIds`) allocates 'new-rack-2' and NEVER hijacks Compute Rack onto Acme CDU Frame:
    const takenRackIds = reservedCatalogIds(store.getState().project, 'racks', libDeleted.racks.ids());
    expect(takenRackIds).toContain('new-rack');
    const nextRackId = uniqueId('new-rack', takenRackIds);
    expect(nextRackId).toBe('new-rack-2');

    const acmeCduFrame = {
      ...newRack(nextRackId),
      name: 'Acme CDU Frame',
      kind: 'cdu' as const,
      units: 20,
    };
    store.getState().upsert('racks', acmeCduFrame);

    const libAfterNewCdu = new Library(SHIPPED_CATALOG, store.getState().project);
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

    // 6. Re-targeting Compute Rack via `Rack template` (`server-48ru-800`, 48RU, 1.5 tiles) recovers everything cleanly:
    store.getState().update('rackDesigns', 'compute-rack', (d) => {
      const { fallbackTileWidth: _fw, ...rest } = d;
      void _fw;
      return {
        ...rest,
        templateId: 'server-48ru-800',
        bomItems: undefined,
        bomSiAdjustable: undefined,
      };
    });

    const libRecovered = new Library(SHIPPED_CATALOG, store.getState().project);
    const recoveredDesign = store.getState().project.rackDesigns[0]!;
    expect(recoveredDesign.fallbackTileWidth).toBeUndefined();
    expect('fallbackTileWidth' in recoveredDesign).toBe(false);

    const rmRecovered = computeRackMetrics(libRecovered, recoveredDesign);
    expect(rmRecovered.usedUnits).toBe(2);
    expect(rmRecovered.totalUnits).toBe(48);
    expect(rmRecovered.deviceCount).toBe(1);
    expect(rmRecovered.typicalW).toBe(1600);
    expect(rmRecovered.warnings).toEqual([]);

    const summaryRecoveredHtml = renderToStaticMarkup(
      <RackSummaryPanel
        lib={libRecovered}
        design={recoveredDesign}
        onPick={() => {}}
        onSiAdjustable={() => {}}
      />,
    );
    expect(summaryRecoveredHtml).toContain('Rack frame — Server Rack 48RU');
    expect(summaryRecoveredHtml).toContain('class="bom-pick"');

    const dcRecovered = computeDcMetrics(libRecovered, designsLookup(), store.getState().project.layouts[0]!);
    expect(dcRecovered.rows[0]?.tilesUsed).toBe(3);
    expect(dcRecovered.typicalW).toBe(3200);
    expect(dcRecovered.warnings).toEqual([]);
    const dcBomRecovered = buildDcBom(libRecovered, designsLookup(), store.getState().project.layouts[0]!);
    expect(dcBomRecovered.map((l) => [l.item, l.qty])).toEqual([
      ['Server Rack 48RU (800mm, w/ PDU Bays)', 2],
      ['64x800G OSFP Switch (2PSU)', 2],
    ]);
  });
});
