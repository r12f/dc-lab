import { act } from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CATALOG_DEVICE_FIXTURES, SHIPPED_CATALOG } from './catalog-fixture';
import { createRawDirectory, loadExampleFolder } from './example-project';
import { FakeElement, installFakeDom, restoreFakeDomGlobals } from './layout-pointer-test-dom';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { newLayout, withColo } from '../layout/factory';
import {
  evaluatePhysicalTopoMapping,
  synthesizeDcLayoutFromTopo,
  type SynthesizedDeviceLabel,
  type SynthesizedGroupMapping,
} from '../layout/from-topo';
import type { DesignLookup } from '../layout/tiles';
import { traceTopology, type TopoTrace } from '../layout/topo-trace';
import { Library } from '../library/library';
import { loadProjectFolder, planFolderSave, PROJECT_FOLDER_SCHEMA } from '../project/folder';
import { stringifyYamlData } from '../yaml';
import { renameProjectItem } from '../project/rename';
import { setGroupField, topoDoc } from '../topo/edit';
import { parseVirtual, TOPOLOGY_SCHEMA, topologyName, type Topology } from '../topo/virtual';
import { parseYaml } from '../topo/yaml';
import { DesignInspector } from '../../features/designer/design-inspector';
import { DesignerModule } from '../../features/designer/designer-module';
import { DcInspector, LayoutInspector } from '../../features/layout/layout-inspector';
import { LayoutModule } from '../../features/layout/layout-module';
import { buildGeneratedLayoutCommit } from '../../features/topo/generate-layout-dialog';
import { TopoInspector } from '../../features/topo/topo-inspector';
import { TopoModule } from '../../features/topo/topo-module';
import type { FolderRef } from '../../io/file-gateway';
import { selectItemSource } from '../../state/file-slice';
import { useAppStore } from '../../state/store';
import { useTraces } from '../../state/traces';
import { filterSidebarItems } from '../../ui/sidebar-tree';

(FakeElement.prototype as unknown as { oninput: null }).oninput = null;

function setInputText(input: FakeElement, nextValue: string): void {
  if (!input.type) input.type = 'text';
  const prev = input.value === nextValue ? `${nextValue}__prev` : input.value;
  input.focus();
  (input as unknown as { _valueTracker?: { setValue(v: string): void } })._valueTracker?.setValue(prev);
  Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(input, nextValue);
  input.dispatch('input', { bubbles: true });
}

describe('Project item Id and Name editing, reference cascading, validation, undo/redo, and SSR/UI', () => {
  it('cascades rack design id renames across multi-colo layouts and topology rack_design / mapping text while keeping Generate Layout mapping problems [] on the example', async () => {
    const loaded = await loadExampleFolder();
    const baseProject = loaded.project;
    const lib = new Library(SHIPPED_CATALOG, baseProject);

    // Scale to 4 SUs so full physical synthesis + mapping write-back runs quickly while exercising all 3 groups + sidecars.
    const scaledSource0 = baseProject.topologies[0]!.source
      .replace('count: 131072', 'count: 1024')
      .replace('count: 16384', 'count: 128')
      .replace('count: 8192', 'count: 64')
      .replaceAll('count: 512', 'count: 4');
    // Pin explicit `rack_design` on `server` and `t0` with comments preserved.
    let pinnedSource = setGroupField(scaledSource0, 'server', ['rack_design'], 'nvl72-800g-compute-rack');
    pinnedSource = setGroupField(pinnedSource, 't0', ['rack_design'], 't0-leaf-rack-8x64x800g');

    const pinnedTopo: Topology = {
      ...baseProject.topologies[0]!,
      source: pinnedSource,
    };
    const commit = buildGeneratedLayoutCommit({
      topo: pinnedTopo,
      virtual: parseVirtual(pinnedTopo.source),
      lib,
      rackDesigns: baseProject.rackDesigns,
      existingLayouts: [],
      layoutName: 'Rail Pod Layout',
      dcSpec: { id: 'dc1', coloRows: 1, coloColumns: 2, rowBlocks: 2, rowsPerBlock: 8, tilesPerRow: 24, rowPowerKw: 2750 },
    });
    expect(commit.synthesis.problems).toEqual([]);
    expect(commit.layout.colos).toHaveLength(2);
    expect(commit.nextSource).toContain('rack_design: nvl72-800g-compute-rack');
    expect(commit.nextSource).toContain('rack_design: t0-leaf-rack-8x64x800g');
    expect(commit.nextSource).toContain('\nmapping:\n');

    // Second topology exercising inline `mapping.members[].select.rack_design` and `device_labels[].values[].match.rack_design`.
    const secondaryTopo: Topology = {
      id: 'aux-topo',
      source: [
        '# Header comment kept verbatim',
        'schema: dc-lab/topology@1',
        'name: Aux Fabric',
        'device_set_groups:',
        '  compute: { role: server, count: 18, device_type: gb200-compute-tray-1u, rack_design: nvl72-800g-compute-rack, ports: { nic: "nic{1-8}" } }',
        'device_labels:',
        '  - name: rack_design',
        '    values:',
        '      - { value: nvl72-800g-compute-rack, match: { rack_design: nvl72-800g-compute-rack } }',
        'mapping:',
        '  - group: compute',
        '    rack_design: nvl72-800g-compute-rack',
        '    members:',
        '      - { select: { rack_design: nvl72-800g-compute-rack } }',
        '',
      ].join('\n'),
    };

    const projectWithLayout = {
      ...baseProject,
      layouts: [commit.layout],
      topologies: [{ ...pinnedTopo, source: commit.nextSource }, secondaryTopo],
    };

    // Rename `nvl72-800g-compute-rack` -> `compute-rack-next` and `t0-leaf-rack-8x64x800g` -> `tor-leaf-rack-next`.
    const r1 = renameProjectItem(projectWithLayout, 'rackDesigns', 'nvl72-800g-compute-rack', 'compute-rack-next');
    expect(r1.error).toBeUndefined();
    const r2 = renameProjectItem(r1.project, 'rackDesigns', 't0-leaf-rack-8x64x800g', 'tor-leaf-rack-next');
    expect(r2.error).toBeUndefined();

    const renamedProject = r2.project;
    expect(renamedProject.rackDesigns.map((d) => d.id)).toEqual([
      'cdu-sidecar-110kw',
      'compute-rack-next',
      'tor-leaf-rack-next',
      't1-spine-rack-8x64x800g',
    ]);

    // Every assignment across both colos updated cleanly.
    const renamedLayout = renamedProject.layouts[0]!;
    const assignedDesignIds = new Set(renamedLayout.assignments.map((a) => a.designId));
    expect(assignedDesignIds.has('nvl72-800g-compute-rack')).toBe(false);
    expect(assignedDesignIds.has('t0-leaf-rack-8x64x800g')).toBe(false);
    expect(assignedDesignIds.has('compute-rack-next')).toBe(true);
    expect(assignedDesignIds.has('tor-leaf-rack-next')).toBe(true);

    // Primary topology YAML updated losslessly (comments, `device_labels`, and `mapping` intact).
    const nextMainTopoSource = renamedProject.topologies[0]!.source;
    expect(nextMainTopoSource).toContain('rack_design: compute-rack-next');
    expect(nextMainTopoSource).toContain('rack_design: tor-leaf-rack-next');
    expect(nextMainTopoSource).not.toContain('nvl72-800g-compute-rack');
    expect(nextMainTopoSource).not.toContain('t0-leaf-rack-8x64x800g');

    // Secondary topology `rack_design` and `mapping` / `device_labels` references updated losslessly with comments preserved.
    const nextAuxSource = renamedProject.topologies[1]!.source;
    expect(nextAuxSource.startsWith('# Header comment kept verbatim\n')).toBe(true);
    expect(nextAuxSource).not.toContain('nvl72-800g-compute-rack');
    const auxDoc = topoDoc(nextAuxSource);
    expect(auxDoc).toMatchObject({
      device_set_groups: {
        compute: { rack_design: 'compute-rack-next' },
      },
      device_labels: [
        {
          name: 'rack_design',
          values: [{ value: 'compute-rack-next', match: { rack_design: 'compute-rack-next' } }],
        },
      ],
      mapping: [
        {
          group: 'compute',
          rack_design: 'compute-rack-next',
          members: [{ select: { rack_design: 'compute-rack-next' } }],
        },
      ],
    });

    // Evaluating the existing generated `device_labels` + `mapping` against the renamed layout & rackDesigns yields `[]` problems!
    const parsedMainDoc = parseYaml(nextMainTopoSource) as unknown as {
      device_labels: SynthesizedDeviceLabel[];
      mapping: SynthesizedGroupMapping[];
    };
    const designsLookup: DesignLookup = (id) => renamedProject.rackDesigns.find((d) => d.id === id);
    const evalExisting = evaluatePhysicalTopoMapping(
      lib,
      designsLookup,
      renamedLayout,
      parseVirtual(nextMainTopoSource),
      parsedMainDoc.device_labels,
      parsedMainDoc.mapping,
    );
    expect(evalExisting.problems).toEqual([]);
    expect(evalExisting.byGroup.get('server')).toHaveLength(1024);
    expect(evalExisting.byGroup.get('t0')).toHaveLength(128);
    expect(evalExisting.byGroup.get('t1')).toHaveLength(64);

    // Re-running Generate Layout (`synthesizeDcLayoutFromTopo` + `evaluatePhysicalTopoMapping`) after rename also yields `[]` problems!
    const resynth = synthesizeDcLayoutFromTopo({
      topo: parseVirtual(nextMainTopoSource),
      rackDesigns: renamedProject.rackDesigns,
      lib,
    });
    expect(resynth.problems).toEqual([]);
    const evalResynth = evaluatePhysicalTopoMapping(
      lib,
      designsLookup,
      resynth.layout,
      parseVirtual(nextMainTopoSource),
      resynth.deviceLabels,
      resynth.mapping,
    );
    expect(evalResynth.problems).toEqual([]);
  });

  it('rejects invalid kebab-case and duplicate ids with a clear error and zero project change', async () => {
    const { project } = await loadExampleFolder();
    const l1 = newLayout('dc-west', 'West DC');
    const l2 = newLayout('dc-east', 'East DC');
    const t2: Topology = { id: 'mesh-topo', source: 'schema: dc-lab/topology@1\nname: Mesh\n' };
    const seeded = {
      ...project,
      layouts: [l1, l2],
      topologies: [...project.topologies, t2],
    };

    for (const badId of ['', 'DC-West', 'dc_west', 'dc west', '-dc-west', 'dc-west-', 'dc--west', 'dc/west']) {
      for (const [key, oldId] of [
        ['rackDesigns', 'nvl72-800g-compute-rack'],
        ['layouts', 'dc-west'],
        ['topologies', 'rail-32plane-512su-8x100g'],
      ] as const) {
        const res = renameProjectItem(seeded, key, oldId, badId);
        expect(res.error).toBeTruthy();
        expect(res.project).toBe(seeded);
      }
    }

    // Duplicate IDs within the same list are rejected with no change.
    const dupRack = renameProjectItem(seeded, 'rackDesigns', 'nvl72-800g-compute-rack', 't0-leaf-rack-8x64x800g');
    expect(dupRack.error).toContain('already in use');
    expect(dupRack.project).toBe(seeded);

    const dupLayout = renameProjectItem(seeded, 'layouts', 'dc-west', 'dc-east');
    expect(dupLayout.error).toContain('already in use');
    expect(dupLayout.project).toBe(seeded);

    const dupTopo = renameProjectItem(seeded, 'topologies', 'rail-32plane-512su-8x100g', 'mesh-topo');
    expect(dupTopo.error).toContain('already in use');
    expect(dupTopo.project).toBe(seeded);

    // Same ID is a clean no-op.
    const noop = renameProjectItem(seeded, 'layouts', 'dc-west', 'dc-west');
    expect(noop.error).toBeUndefined();
    expect(noop.project).toBe(seeded);
  });

  it('updates folder bindings, selection, session traces, and layoutEpochs in one undo step and restores everything on undo/redo', async () => {
    const prevStore = useAppStore.getState();
    const prevTraces = useTraces.getState();
    try {
      const srvDesign = {
        ...newDesign('srv-rack', 'Server Rack', 'network-48ru-600', 'SRV'),
        placements: [newPlacement('sw-1', 'switch-32x400g-qsfpdd', 'SW1', { kind: 'rack', position: 40, face: 'front' })],
        crossRack: [{ placementId: 'sw-1', portRef: 'qsfpdd/1', connector: 1 }],
      };
      const leafDesign = {
        ...newDesign('leaf-rack', 'Leaf Rack', 'network-48ru-600', 'T0'),
        placements: [newPlacement('sw-1', 'switch-32x400g-qsfpdd', 'SW1', { kind: 'rack', position: 40, face: 'front' })],
        crossRack: [{ placementId: 'sw-1', portRef: 'qsfpdd/1', connector: 1 }],
      };
      const baseLayoutA = withColo(newLayout('dc-alpha', 'Alpha DC'), {
        rows: [
          {
            id: 'row-1',
            name: 'R01',
            tileCount: 24,
            tileWidthMm: 600,
            tileDepthMm: 1200,
            powerBudgetKw: 400,
            frontFacing: 'west',
          },
        ],
        sequence: ['row-1'],
      });
      const layoutA = {
        ...baseLayoutA,
        assignments: [
          { id: 'a1', rowId: 'row-1', startTile: 0, designId: 'srv-rack', label: 'C01-R01-01' },
          { id: 'a2', rowId: 'row-1', startTile: 1, designId: 'leaf-rack', label: 'C01-R01-02' },
        ],
        crossCables: [
          {
            id: 'xc-1',
            mediaId: 'dac-400g-qsfpdd',
            from: [{ assignmentId: 'a1', placementId: 'sw-1', portRef: 'qsfpdd/1', connector: 1 }],
            to: [{ assignmentId: 'a2', placementId: 'sw-1', portRef: 'qsfpdd/1', connector: 1 }],
          },
        ],
      };
      const layoutB = newLayout('dc-beta', 'Beta DC');
      const topoA: Topology = {
        id: 'pod-fabric',
        source: [
          'schema: dc-lab/topology@1',
          'name: Pod Fabric',
          'device_set_groups:',
          '  server:',
          '    role: tor',
          '    count: 1',
          '    device_type: switch-32x400g-qsfpdd',
          '    rack_design: srv-rack',
          '    ports:',
          '      nic: qsfpdd1',
          '',
        ].join('\n'),
      };

      const { id: _srvId, ...srvDesignBody } = srvDesign;
      const { id: _leafId, ...leafDesignBody } = leafDesign;
      const { id: _layAId, ...layoutABody } = layoutA;
      const { id: _layBId, ...layoutBBody } = layoutB;
      void _srvId;
      void _leafId;
      void _layAId;
      void _layBId;
      const sw32 = CATALOG_DEVICE_FIXTURES.find((d) => d.id === 'switch-32x400g-qsfpdd')!;
      const loaded = await loadProjectFolder(
        createRawDirectory({
          'main.dclab.yaml': stringifyYamlData({
            schema: PROJECT_FOLDER_SCHEMA,
            name: 'Rename Folder Test',
            devices: [{ schema: 'dc-lab/device@1', path: 'devices/*.yaml' }],
            racks: [{ schema: 'dc-lab/rack-design@1', path: 'racks/*.yaml' }],
            layouts: [{ schema: 'dc-lab/layout@2', path: 'layouts/*.yaml' }],
            topologies: [{ schema: TOPOLOGY_SCHEMA, path: 'topologies/*.yaml' }],
          }),
          'devices/default.yaml': stringifyYamlData({ schema: 'dc-lab/device@1', items: [sw32] }),
          'racks/srv-rack.yaml': stringifyYamlData(srvDesignBody),
          'racks/leaf-rack.yaml': stringifyYamlData(leafDesignBody),
          'layouts/dc-alpha.yaml': stringifyYamlData(layoutABody),
          'layouts/dc-beta.yaml': stringifyYamlData(layoutBBody),
          'topologies/pod-fabric.yaml': topoA.source,
        }),
      );
      expect(loaded.problems).toEqual([]);
      const project0 = loaded.project;
      const folder0 = loaded.folder;

      const folderRef: FolderRef = { kind: 'directory', name: 'rename-folder' };
      useAppStore.setState({
        file: folderRef,
        project: project0,
        past: [],
        future: [],
        folder: folder0,
        layoutEpochs: { 'dc-alpha': 2, 'dc-beta': 1 },
        selected: {
          ...prevStore.selected,
          designer: 'srv-rack',
          layout: 'dc-alpha',
          topo: 'pod-fabric',
        },
      });

      const lib0 = new Library(SHIPPED_CATALOG, project0);
      const traced = traceTopology(
        lib0,
        (id: string) => project0.rackDesigns.find((d) => d.id === id),
        project0.layouts[0]!,
        { assignmentId: 'a1' },
      );
      expect(traced.links.length).toBeGreaterThan(0);
      const sampleTrace: TopoTrace = {
        id: 'trace-1',
        name: 'C01-R01-01 → all',
        layoutId: 'dc-alpha',
        a: { assignmentId: 'a1' },
        ...traced,
      };
      useTraces.setState({
        traces: [sampleTrace],
        openId: sampleTrace.id,
        offsets: { [sampleTrace.id]: { blk: { dx: 12, dy: -8 } } },
      });

      // 1. Invalid / duplicate renames in the store make zero changes and push zero undo steps.
      expect(useAppStore.getState().renameItem('rackDesigns', 'srv-rack', 'Bad Id')).toBeTruthy();
      expect(useAppStore.getState().renameItem('rackDesigns', 'srv-rack', 'leaf-rack')).toContain('already in use');
      expect(useAppStore.getState().past).toHaveLength(0);
      expect(useAppStore.getState().project).toBe(project0);

      // 2. Rename rack design (`srv-rack` -> `compute-rack`) in 1 undo step.
      expect(useAppStore.getState().renameItem('rackDesigns', 'srv-rack', 'compute-rack')).toBeUndefined();
      expect(useAppStore.getState().past).toHaveLength(1);
      expect(useAppStore.getState().selected.designer).toBe('compute-rack');
      expect(selectItemSource(useAppStore.getState(), 'racks', 'compute-rack')).toBe('racks/compute-rack.yaml (new)');
      expect(useAppStore.getState().project.layouts[0]!.assignments[0]!.designId).toBe('compute-rack');
      expect(useAppStore.getState().project.topologies[0]!.source).toContain('rack_design: compute-rack');

      // 3. Rename layout (`dc-alpha` -> `dc-prime`) in 1 undo step; traces, selection, folder, and epochs follow.
      expect(useAppStore.getState().renameItem('layouts', 'dc-alpha', 'dc-prime')).toBeUndefined();
      expect(useAppStore.getState().past).toHaveLength(2);
      expect(useAppStore.getState().selected.layout).toBe('dc-prime');
      expect(selectItemSource(useAppStore.getState(), 'layouts', 'dc-prime')).toBe('layouts/dc-prime.yaml (new)');
      expect(useAppStore.getState().layoutEpochs).toEqual({ 'dc-prime': 2, 'dc-beta': 1 });
      expect(useTraces.getState().traces.map((t) => ({ id: t.id, layoutId: t.layoutId }))).toEqual([
        { id: sampleTrace.id, layoutId: 'dc-prime' },
      ]);
      expect(useTraces.getState().openId).toBe(sampleTrace.id);
      expect(useTraces.getState().offsets[sampleTrace.id]).toEqual({ blk: { dx: 12, dy: -8 } });

      // 4. Rename topology (`pod-fabric` -> `spine-leaf-v2`) in 1 undo step.
      expect(useAppStore.getState().renameItem('topologies', 'pod-fabric', 'spine-leaf-v2')).toBeUndefined();
      expect(useAppStore.getState().past).toHaveLength(3);
      expect(useAppStore.getState().selected.topo).toBe('spine-leaf-v2');
      expect(selectItemSource(useAppStore.getState(), 'topologies', 'spine-leaf-v2')).toBe(
        'topologies/spine-leaf-v2.yaml (new)',
      );

      // Save plan writes the 3 renamed per-design files and deletes the 3 old files.
      const renamePlan = planFolderSave(useAppStore.getState().folder!, useAppStore.getState().project);
      expect(renamePlan.writes.map((w) => w.path)).toEqual(
        expect.arrayContaining([
          'racks/compute-rack.yaml',
          'layouts/dc-prime.yaml',
          'topologies/spine-leaf-v2.yaml',
        ]),
      );
      expect(renamePlan.deletes).toEqual([
        'layouts/dc-alpha.yaml',
        'racks/srv-rack.yaml',
        'topologies/pod-fabric.yaml',
      ]);

      // 5. Undo all 3 steps one by one and verify everything is restored at each boundary.
      useAppStore.getState().undo();
      expect(useAppStore.getState().selected.topo).toBe('pod-fabric');
      expect(selectItemSource(useAppStore.getState(), 'topologies', 'pod-fabric')).toBe('topologies/pod-fabric.yaml');

      useAppStore.getState().undo();
      expect(useAppStore.getState().selected.layout).toBe('dc-alpha');
      expect(selectItemSource(useAppStore.getState(), 'layouts', 'dc-alpha')).toBe('layouts/dc-alpha.yaml');
      expect(useAppStore.getState().layoutEpochs).toEqual({ 'dc-alpha': 2, 'dc-beta': 1 });
      expect(useTraces.getState().traces[0]!.layoutId).toBe('dc-alpha');
      expect(useTraces.getState().openId).toBe(sampleTrace.id);

      useAppStore.getState().undo();
      expect(useAppStore.getState().project).toBe(project0);
      expect(useAppStore.getState().selected.designer).toBe('srv-rack');
      expect(selectItemSource(useAppStore.getState(), 'racks', 'srv-rack')).toBe('racks/srv-rack.yaml');
      expect(planFolderSave(useAppStore.getState().folder!, useAppStore.getState().project)).toEqual({
        writes: [],
        deletes: [],
      });

      // 6. Redo all 3 steps restores renamed IDs, references, folder bindings, selection, traces, and epochs.
      useAppStore.getState().redo();
      useAppStore.getState().redo();
      useAppStore.getState().redo();
      expect(useAppStore.getState().selected.designer).toBe('compute-rack');
      expect(useAppStore.getState().selected.layout).toBe('dc-prime');
      expect(useAppStore.getState().selected.topo).toBe('spine-leaf-v2');
      expect(useAppStore.getState().layoutEpochs).toEqual({ 'dc-prime': 2, 'dc-beta': 1 });
      expect(useTraces.getState().traces[0]!.layoutId).toBe('dc-prime');
    } finally {
      useTraces.setState(prevTraces);
      useAppStore.setState(prevStore);
    }
  });

  it('renders Id and Name fields in SSR inspectors, shows name with id fallback in left lists/trees, and filters by name and id', () => {
    const prevStore = useAppStore.getState();
    const initialStore = useAppStore.getInitialState();
    const savedInitial = {
      project: initialStore.project,
      selected: structuredClone(initialStore.selected),
    };
    try {
      const designNamed = newDesign('rack-named-id', 'Named Compute Rack', 'server-48ru-800', 'GPU');
      const designUnnamed = newDesign('rack-fallback-id', '', 'server-48ru-800', 'SRV');
      const layoutNamed = newLayout('layout-named-id', 'Named West Campus');
      const layoutUnnamed = newLayout('layout-fallback-id', '   ');
      const topoNamed: Topology = {
        id: 'topo-named-id',
        source: 'schema: dc-lab/topology@1\nname: Named Clos Fabric\n',
      };
      const topoUnnamed: Topology = {
        id: 'topo-fallback-id',
        source: 'schema: dc-lab/topology@1\nname: ""\n',
      };

      const project = {
        ...prevStore.project,
        rackDesigns: [designNamed, designUnnamed],
        layouts: [layoutNamed, layoutUnnamed],
        topologies: [topoNamed, topoUnnamed],
      };
      const lib = new Library(SHIPPED_CATALOG, project);

      const patch = {
        project,
        selected: {
          ...prevStore.selected,
          designer: 'rack-named-id',
          layout: 'layout-named-id',
          topo: 'topo-named-id',
        },
      };
      Object.assign(initialStore, patch);
      useAppStore.setState(patch);

      // 1. Rack Designer SSR: `Id` and `Name` (no `Design name`), list shows name or id fallback.
      const designerHtml = renderToStaticMarkup(<DesignerModule />);
      expect(designerHtml).toContain('<span class="field-label">Id</span><input aria-label="Id" spellCheck="false" value="rack-named-id"');
      expect(designerHtml).toContain('<span class="field-label">Name</span><input value="Named Compute Rack"');
      expect(designerHtml).not.toContain('Design name');
      expect(designerHtml).toContain('<span class="sidebar-item-name">Named Compute Rack</span>');
      expect(designerHtml).toContain('<span class="sidebar-item-name">rack-fallback-id</span>');

      // 2. DC Layout SSR (both DC overview and colo LayoutInspector): `Layout` section has `Id` and `Name`, tree shows name or id fallback.
      const layoutHtml = renderToStaticMarkup(<LayoutModule />);
      expect(layoutHtml).toContain('<h3>Layout</h3>');
      expect(layoutHtml).toContain('<span class="field-label">Id</span><input aria-label="Id" spellCheck="false" value="layout-named-id"');
      expect(layoutHtml).toContain('<span class="field-label">Name</span><input value="Named West Campus"');
      expect(layoutHtml).toContain('<span class="sidebar-item-name">Named West Campus</span>');
      expect(layoutHtml).toContain('<span class="sidebar-item-name">layout-fallback-id</span>');

      const dummyLayoutEditor = new Proxy({}, { get: () => () => {} }) as Parameters<typeof LayoutInspector>[0]['editor'];
      const coloInspectorHtml = renderToStaticMarkup(
        <LayoutInspector
          lib={lib}
          designs={(id) => project.rackDesigns.find((d) => d.id === id)}
          layout={layoutNamed}
          coloId={layoutNamed.colos[0]!.id}
          editor={dummyLayoutEditor}
          onSelect={() => {}}
        />,
      );
      expect(coloInspectorHtml).toContain('<span class="field-label">Id</span><input aria-label="Id" spellCheck="false" value="layout-named-id"');
      expect(coloInspectorHtml).toContain('<span class="field-label">Name</span><input value="Named West Campus"');

      // Also verify direct `DesignInspector`, `DcInspector`, and `TopoInspector` SSR markup.
      const dummyDesignEditor = new Proxy({}, { get: () => () => {} }) as Parameters<typeof DesignInspector>[0]['editor'];
      expect(
        renderToStaticMarkup(
          <DesignInspector
            lib={lib}
            design={designNamed}
            editor={dummyDesignEditor}
            onSelectPlacement={() => {}}
            tab="summary"
            onTabChange={() => {}}
            onSelectCable={() => {}}
            onError={() => {}}
          />,
        ),
      ).toContain('aria-label="Id" spellCheck="false" value="rack-named-id"');
      expect(
        renderToStaticMarkup(
          <DcInspector
            lib={lib}
            designs={(id) => project.rackDesigns.find((d) => d.id === id)}
            layout={layoutNamed}
            editor={dummyLayoutEditor}
            selectedColoIds={[]}
            onSelectColos={() => {}}
            onOpenColo={() => {}}
          />,
        ),
      ).toContain('aria-label="Id" spellCheck="false" value="layout-named-id"');
      expect(
        renderToStaticMarkup(
          <TopoInspector
            lib={lib}
            topoId={topoNamed.id}
            source={topoNamed.source}
            virtual={parseVirtual(topoNamed.source, topoNamed.id)}
            hardware={new Map()}
            onSelect={() => {}}
            onSource={() => {}}
          />,
        ),
      ).toContain('aria-label="Id" spellCheck="false" value="topo-named-id"');

      // 3. Topo Builder SSR: inspector has `Id` (and no `Name` field inside `.topo-insp`), list shows name or id fallback.
      const topoHtml = renderToStaticMarkup(<TopoModule />);
      expect(topoHtml).toContain('<span class="field-label">Id</span><input aria-label="Id" spellCheck="false" value="topo-named-id"');
      expect(topoHtml).not.toContain('<span class="field-label">Name</span>');
      expect(topoHtml).toContain('<span class="sidebar-item-name">Named Clos Fabric</span>');
      expect(topoHtml).toContain('<span class="sidebar-item-name">topo-fallback-id</span>');

      // 4. Sidebar filter matches both `name` and `id` across all three lists.
      for (const items of [
        project.rackDesigns.map((d) => ({ id: d.id, name: d.name.trim() || d.id, path: [] })),
        project.layouts.map((l) => ({ id: l.id, name: l.name.trim() || l.id, path: [] })),
        project.topologies.map((t) => ({ id: t.id, name: topologyName(t.source).trim() || t.id, path: [] })),
      ]) {
        expect(filterSidebarItems(items, 'named').items).toHaveLength(1);
        expect(filterSidebarItems(items, items[0]!.id).items.map((x) => x.id)).toEqual([items[0]!.id]);
        expect(filterSidebarItems(items, items[1]!.id).items.map((x) => x.id)).toEqual([items[1]!.id]);
      }
    } finally {
      Object.assign(initialStore, savedInitial);
      useAppStore.setState(prevStore);
    }
  });

  it('commits Id edits on Enter and blur, shows inline errors on invalid/duplicate ids without mutating state, and filters left lists live', async () => {
    const prevStore = useAppStore.getState();
    const { doc, container } = installFakeDom();
    doc.defaultView.getSelection = () => ({ anchorNode: null, anchorOffset: 0, focusNode: null, focusOffset: 0 });
    const origCreateElement = doc.createElement.bind(doc);
    doc.createElement = (tag: string) => {
      const el = origCreateElement(tag);
      const st = el.style as Record<string, unknown>;
      st.setProperty = (k: string, v: string | null) => {
        if (v === null || v === '') delete st[k];
        else st[k] = String(v);
      };
      st.getPropertyValue = (k: string) => (typeof st[k] === 'string' ? (st[k] as string) : '');
      st.removeProperty = (k: string) => {
        const prev = typeof st[k] === 'string' ? (st[k] as string) : '';
        delete st[k];
        return prev;
      };
      return el;
    };
    const { createRoot } = await import('react-dom/client');
    let root: Root | undefined;
    try {
      const d1 = newDesign('tor-rack-a', 'Leaf Rack Alpha', 'network-48ru-600', 'T0');
      const d2 = newDesign('tor-rack-b', 'Leaf Rack Beta', 'network-48ru-600', 'T1');
      const l1 = {
        ...newLayout('dc-one', 'Campus One'),
        assignments: [{ id: 'a1', rowId: 'r1', startTile: 0, designId: 'tor-rack-a', label: 'C01-R01-01' }],
      };
      const t1: Topology = {
        id: 'fabric-one',
        source: [
          'schema: dc-lab/topology@1',
          'name: Fabric One',
          'device_set_groups:',
          '  t0:',
          '    role: tor',
          '    count: 1',
          '    rack_design: tor-rack-a',
          '    ports:',
          '      p: p1',
          '',
        ].join('\n'),
      };

      useAppStore.setState({
        project: {
          ...prevStore.project,
          rackDesigns: [d1, d2],
          layouts: [l1],
          topologies: [t1],
        },
        past: [],
        future: [],
        selected: {
          ...prevStore.selected,
          designer: 'tor-rack-a',
          layout: 'dc-one',
          topo: 'fabric-one',
        },
      });

      root = createRoot(container as unknown as Element);
      act(() => {
        root!.render(<DesignerModule />);
      });

      const findIdInput = () =>
        container.queryAll((el) => el.tagName === 'INPUT' && el.getAttribute('aria-label') === 'Id')[0]!;
      const findNameInput = () =>
        container
          .queryAll(
            (el) =>
              el.tagName === 'LABEL' &&
              el.querySelector('.field-label')?.textContent === 'Name',
          )[0]!
          .querySelector('input')!;
      const findErrors = () =>
        container.queryAll((el) => el.classList.contains('error')).map((el) => el.textContent);

      // Typing a valid draft does not mutate store until Enter / blur.
      act(() => {
        setInputText(findIdInput(), 'tor-rack-v2');
      });
      expect(useAppStore.getState().project.rackDesigns[0]!.id).toBe('tor-rack-a');
      expect(useAppStore.getState().past).toHaveLength(0);

      // Pressing Enter commits in 1 undo step and cascades to layout + topology!
      act(() => {
        findIdInput().dispatch('keydown', { key: 'Enter', bubbles: true });
      });
      expect(useAppStore.getState().project.rackDesigns[0]!.id).toBe('tor-rack-v2');
      expect(useAppStore.getState().project.layouts[0]!.assignments[0]!.designId).toBe('tor-rack-v2');
      expect(useAppStore.getState().project.topologies[0]!.source).toContain('rack_design: tor-rack-v2');
      expect(useAppStore.getState().past).toHaveLength(1);
      expect(findErrors()).toEqual([]);

      // Editing `Name` to empty falls back to showing `Id` (`tor-rack-v2`) in the left list.
      act(() => {
        setInputText(findNameInput(), '');
      });
      const sidebarItemLabels = container
        .querySelector('.sidebar-list')!
        .queryAll((el) => el.classList.contains('sidebar-item-name'))
        .map((el) => el.textContent);
      expect(sidebarItemLabels).toContain('tor-rack-v2');

      // Duplicate ID (`tor-rack-b`) surfaces an inline error and rejects on Enter/blur with no change.
      const pastBeforeInvalid = useAppStore.getState().past.length;
      act(() => {
        setInputText(findIdInput(), 'tor-rack-b');
        findIdInput().dispatch('keydown', { key: 'Enter', bubbles: true });
        findIdInput().blur();
      });
      expect(findErrors().some((msg) => msg.includes('already in use'))).toBe(true);
      expect(useAppStore.getState().project.rackDesigns[0]!.id).toBe('tor-rack-v2');
      expect(useAppStore.getState().past).toHaveLength(pastBeforeInvalid);

      // Escape reverts the invalid draft and clears the inline error.
      act(() => {
        findIdInput().dispatch('keydown', { key: 'Escape', bubbles: true });
      });
      expect(findIdInput().value).toBe('tor-rack-v2');
      expect(findErrors()).toEqual([]);

      // Invalid kebab-case (`Bad_ID`) shows inline error and makes no change on blur.
      act(() => {
        setInputText(findIdInput(), 'Bad_ID');
        findIdInput().blur();
      });
      expect(findErrors().some((msg) => msg.includes('kebab-case'))).toBe(true);
      expect(useAppStore.getState().project.rackDesigns[0]!.id).toBe('tor-rack-v2');

      // Valid ID committed via blur in `LayoutModule` and `TopoModule`.
      act(() => {
        root!.render(<LayoutModule />);
      });
      act(() => {
        setInputText(findIdInput(), 'dc-west-campus');
      });
      act(() => {
        findIdInput().blur();
      });
      expect(useAppStore.getState().project.layouts[0]!.id).toBe('dc-west-campus');
      expect(useAppStore.getState().selected.layout).toBe('dc-west-campus');

      act(() => {
        root!.render(<TopoModule />);
      });
      act(() => {
        setInputText(findIdInput(), 'fabric-west-v2');
      });
      act(() => {
        findIdInput().blur();
      });
      expect(useAppStore.getState().project.topologies[0]!.id).toBe('fabric-west-v2');
      expect(useAppStore.getState().selected.topo).toBe('fabric-west-v2');

      // Left sidebar Filter input matches both `name` and `id`.
      const filterInput = container.queryAll(
        (el) => el.tagName === 'INPUT' && el.getAttribute('placeholder') === 'Filter…',
      )[0]!;
      act(() => {
        setInputText(filterInput, 'fabric-west-v2');
      });
      const listNamesById = container
        .queryAll((el) => el.classList.contains('sidebar-item-name'))
        .map((el) => el.textContent);
      expect(listNamesById).toContain('Fabric One');
    } finally {
      if (root) {
        act(() => {
          root!.unmount();
        });
      }
      restoreFakeDomGlobals();
      useAppStore.setState(prevStore);
    }
  });
});
