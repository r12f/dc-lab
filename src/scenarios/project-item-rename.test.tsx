import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { newPlacement } from '../domain/design/placement';
import { newLayout, withColo } from '../domain/layout/factory';
import { traceTopology, type TopoTrace } from '../domain/layout/topo-trace';
import { loadProjectFolder, planFolderSave, PROJECT_FOLDER_SCHEMA } from '../domain/project/folder';
import { parseVirtual, TOPOLOGY_SCHEMA, topologyName, type Topology } from '../domain/topo/virtual';
import { stringifyYamlData } from '../domain/yaml';
import { DesignInspector } from '../features/designer/design-inspector';
import { DcInspector, LayoutInspector } from '../features/layout/layout-inspector';
import { TopoInspector } from '../features/topo/topo-inspector';
import type { FolderRef } from '../io/file-gateway';
import { selectItemSource } from '../state/file-slice';
import { useTraces } from '../state/traces';
import { device, library, portGroup, project, rackDesign } from '../test/builders';
import { createRawDirectory } from '../test/examples';
import { renderModule, setInputValue } from '../test/ui';
import { filterSidebarItems } from '../ui/sidebar-tree';

describe('project item Id and Name editing across Designer, DC Layout, and Topo Builder', () => {
  it('updates folder bindings, selection, session traces, and layoutEpochs in one undo step and restores everything on undo/redo', async () => {
    const { useAppStore } = await import('../state/store');
    const prevStore = useAppStore.getState();
    const prevTraces = useTraces.getState();
    try {
      const sw = device({
        id: 'sw-400g',
        name: '400G Switch',
        ports: [portGroup({ id: 'qsfpdd', label: 'QSFP-DD', formFactor: 'QSFP-DD', count: 4, speedGbps: 400, lanes: 8 })],
      });
      const srvDesign = rackDesign({
        id: 'srv-rack',
        name: 'Server Rack',
        templateId: 'network-48ru-600',
        abbr: 'SRV',
        placements: [newPlacement('sw-1', sw.id, 'SW1', { kind: 'rack', position: 40, face: 'front' })],
        crossRack: [{ placementId: 'sw-1', portRef: 'qsfpdd/1', connector: 1 }],
      });
      const leafDesign = rackDesign({
        id: 'leaf-rack',
        name: 'Leaf Rack',
        templateId: 'network-48ru-600',
        abbr: 'T0',
        placements: [newPlacement('sw-1', sw.id, 'SW1', { kind: 'rack', position: 40, face: 'front' })],
        crossRack: [{ placementId: 'sw-1', portRef: 'qsfpdd/1', connector: 1 }],
      });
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
          `    device_type: ${sw.id}`,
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
          'devices/default.yaml': stringifyYamlData({ schema: 'dc-lab/device@1', items: [sw] }),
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

      const lib0 = library(project0);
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

      expect(useAppStore.getState().renameItem('rackDesigns', 'srv-rack', 'Bad Id')).toBeTruthy();
      expect(useAppStore.getState().renameItem('rackDesigns', 'srv-rack', 'leaf-rack')).toContain('already in use');
      expect(useAppStore.getState().past).toHaveLength(0);
      expect(useAppStore.getState().project).toBe(project0);

      expect(useAppStore.getState().renameItem('rackDesigns', 'srv-rack', 'compute-rack')).toBeUndefined();
      expect(useAppStore.getState().past).toHaveLength(1);
      expect(useAppStore.getState().selected.designer).toBe('compute-rack');
      expect(selectItemSource(useAppStore.getState(), 'racks', 'compute-rack')).toBe('racks/compute-rack.json (new)');
      expect(useAppStore.getState().project.layouts[0]!.assignments[0]!.designId).toBe('compute-rack');
      expect(useAppStore.getState().project.topologies[0]!.source).toContain('rack_design: compute-rack');

      expect(useAppStore.getState().renameItem('layouts', 'dc-alpha', 'dc-prime')).toBeUndefined();
      expect(useAppStore.getState().past).toHaveLength(2);
      expect(useAppStore.getState().selected.layout).toBe('dc-prime');
      expect(selectItemSource(useAppStore.getState(), 'layouts', 'dc-prime')).toBe('layouts/dc-prime.json (new)');
      expect(useAppStore.getState().layoutEpochs).toEqual({ 'dc-prime': 2, 'dc-beta': 1 });
      expect(useTraces.getState().traces.map((t) => ({ id: t.id, layoutId: t.layoutId }))).toEqual([
        { id: sampleTrace.id, layoutId: 'dc-prime' },
      ]);
      expect(useTraces.getState().openId).toBe(sampleTrace.id);
      expect(useTraces.getState().offsets[sampleTrace.id]).toEqual({ blk: { dx: 12, dy: -8 } });

      expect(useAppStore.getState().renameItem('topologies', 'pod-fabric', 'spine-leaf-v2')).toBeUndefined();
      expect(useAppStore.getState().past).toHaveLength(3);
      expect(useAppStore.getState().selected.topo).toBe('spine-leaf-v2');
      expect(selectItemSource(useAppStore.getState(), 'topologies', 'spine-leaf-v2')).toBe(
        'topologies/spine-leaf-v2.yaml (new)',
      );

      const renamePlan = planFolderSave(useAppStore.getState().folder!, useAppStore.getState().project);
      expect(renamePlan.writes.map((w) => w.path)).toEqual(
        expect.arrayContaining([
          'racks/compute-rack.json',
          'layouts/dc-prime.json',
          'topologies/spine-leaf-v2.yaml',
        ]),
      );
      expect(renamePlan.deletes).toEqual([
        'layouts/dc-alpha.yaml',
        'racks/srv-rack.yaml',
        'topologies/pod-fabric.yaml',
      ]);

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

  it('renders Id and Name fields in SSR inspectors, falls back to id in left lists, and filters by name and id', async () => {
    const designNamed = rackDesign({ id: 'rack-named-id', name: 'Named Compute Rack', templateId: 'server-48ru-800', abbr: 'GPU' });
    const designUnnamed = rackDesign({ id: 'rack-fallback-id', name: '', templateId: 'server-48ru-800', abbr: 'SRV' });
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

    const proj = project({
      rackDesigns: [designNamed, designUnnamed],
      layouts: [layoutNamed, layoutUnnamed],
      topologies: [topoNamed, topoUnnamed],
    });
    const lib = library(proj);

    const { useAppStore } = await import('../state/store');
    const [{ DesignerModule }, { LayoutModule }, { TopoModule }] = await Promise.all([
      import('../features/designer/designer-module'),
      import('../features/layout/layout-module'),
      import('../features/topo/topo-module'),
    ]);

    const prevStore = useAppStore.getState();
    const initialStore = useAppStore.getInitialState();
    const savedInitial = {
      project: initialStore.project,
      selected: structuredClone(initialStore.selected),
    };
    try {
      const patch = {
        project: proj,
        selected: {
          ...prevStore.selected,
          designer: 'rack-named-id',
          layout: 'layout-named-id',
          topo: 'topo-named-id',
        },
      };
      Object.assign(initialStore, patch);
      useAppStore.setState(patch);

      const designerHtml = renderToStaticMarkup(<DesignerModule />);
      expect(designerHtml).toContain('<span class="field-label">Id</span><input aria-label="Id" spellCheck="false" value="rack-named-id"');
      expect(designerHtml).toContain('<span class="field-label">Name</span><input value="Named Compute Rack"');
      expect(designerHtml).not.toContain('Design name');
      expect(designerHtml).toContain('<span class="sidebar-item-name">Named Compute Rack</span>');
      expect(designerHtml).toContain('<span class="sidebar-item-name">rack-fallback-id</span>');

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
          designs={(id) => proj.rackDesigns.find((d) => d.id === id)}
          layout={layoutNamed}
          coloId={layoutNamed.colos[0]!.id}
          editor={dummyLayoutEditor}
          onSelect={() => {}}
        />,
      );
      expect(coloInspectorHtml).toContain('<span class="field-label">Id</span><input aria-label="Id" spellCheck="false" value="layout-named-id"');
      expect(coloInspectorHtml).toContain('<span class="field-label">Name</span><input value="Named West Campus"');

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
            designs={(id) => proj.rackDesigns.find((d) => d.id === id)}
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

      const topoHtml = renderToStaticMarkup(<TopoModule />);
      expect(topoHtml).toContain('<span class="field-label">Id</span><input aria-label="Id" spellCheck="false" value="topo-named-id"');
      expect(topoHtml).not.toContain('<span class="field-label">Name</span>');
      expect(topoHtml).toContain('<span class="sidebar-item-name">Named Clos Fabric</span>');
      expect(topoHtml).toContain('<span class="sidebar-item-name">topo-fallback-id</span>');

      for (const items of [
        proj.rackDesigns.map((d) => ({ id: d.id, name: d.name.trim() || d.id, path: [] })),
        proj.layouts.map((l) => ({ id: l.id, name: l.name.trim() || l.id, path: [] })),
        proj.topologies.map((t) => ({ id: t.id, name: topologyName(t.source).trim() || t.id, path: [] })),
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
    const d1 = rackDesign({ id: 'tor-rack-a', name: 'Leaf Rack Alpha', templateId: 'network-48ru-600', abbr: 'T0' });
    const d2 = rackDesign({ id: 'tor-rack-b', name: 'Leaf Rack Beta', templateId: 'network-48ru-600', abbr: 'T1' });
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

    const view = await renderModule(
      async () => {
        const { DesignerModule } = await import('../features/designer/designer-module');
        return <DesignerModule />;
      },
      {
        project: project({
          rackDesigns: [d1, d2],
          layouts: [l1],
          topologies: [t1],
        }),
        selected: {
          designer: 'tor-rack-a',
          layout: 'dc-one',
          topo: 'fabric-one',
        },
      },
    );

    const { container, getState, rerender } = view;
    const findIdInput = () =>
      container.queryAll((el) => el.tagName === 'INPUT' && el.getAttribute('aria-label') === 'Id')[0]!;
    const findNameInput = () =>
      container
        .queryAll((el) => el.tagName === 'LABEL' && el.querySelector('.field-label')?.textContent === 'Name')[0]!
        .querySelector('input')!;
    const findErrors = () =>
      container.queryAll((el) => el.classList.contains('error')).map((el) => el.textContent);

    setInputValue(findIdInput(), 'tor-rack-v2');
    expect(getState().project.rackDesigns[0]!.id).toBe('tor-rack-a');
    expect(getState().past).toHaveLength(0);

    act(() => {
      findIdInput().dispatch('keydown', { key: 'Enter', bubbles: true });
    });
    expect(getState().project.rackDesigns[0]!.id).toBe('tor-rack-v2');
    expect(getState().project.layouts[0]!.assignments[0]!.designId).toBe('tor-rack-v2');
    expect(getState().project.topologies[0]!.source).toContain('rack_design: tor-rack-v2');
    expect(getState().past).toHaveLength(1);
    expect(findErrors()).toEqual([]);

    setInputValue(findNameInput(), '');
    const sidebarItemLabels = container
      .querySelector('.sidebar-list')!
      .queryAll((el) => el.classList.contains('sidebar-item-name'))
      .map((el) => el.textContent);
    expect(sidebarItemLabels).toContain('tor-rack-v2');

    const pastBeforeInvalid = getState().past.length;
    setInputValue(findIdInput(), 'tor-rack-b');
    act(() => {
      findIdInput().dispatch('keydown', { key: 'Enter', bubbles: true });
    });
    act(() => {
      findIdInput().blur();
    });
    expect(findErrors().some((msg) => msg.includes('already in use'))).toBe(true);
    expect(getState().project.rackDesigns[0]!.id).toBe('tor-rack-v2');
    expect(getState().past).toHaveLength(pastBeforeInvalid);

    act(() => {
      findIdInput().dispatch('keydown', { key: 'Escape', bubbles: true });
    });
    expect(findIdInput().value).toBe('tor-rack-v2');
    expect(findErrors()).toEqual([]);

    setInputValue(findIdInput(), 'Bad_ID');
    act(() => {
      findIdInput().blur();
    });
    expect(findErrors().some((msg) => msg.includes('kebab-case'))).toBe(true);
    expect(getState().project.rackDesigns[0]!.id).toBe('tor-rack-v2');

    const [{ LayoutModule }, { TopoModule }] = await Promise.all([
      import('../features/layout/layout-module'),
      import('../features/topo/topo-module'),
    ]);

    rerender(<LayoutModule />);
    setInputValue(findIdInput(), 'dc-west-campus');
    act(() => {
      findIdInput().blur();
    });
    expect(getState().project.layouts[0]!.id).toBe('dc-west-campus');
    expect(getState().selected.layout).toBe('dc-west-campus');

    rerender(<TopoModule />);
    setInputValue(findIdInput(), 'fabric-west-v2');
    act(() => {
      findIdInput().blur();
    });
    expect(getState().project.topologies[0]!.id).toBe('fabric-west-v2');
    expect(getState().selected.topo).toBe('fabric-west-v2');

    const filterInput = container.queryAll(
      (el) => el.tagName === 'INPUT' && el.getAttribute('placeholder') === 'Filter…',
    )[0]!;
    setInputValue(filterInput, 'fabric-west-v2');
    const listNamesById = container
      .queryAll((el) => el.classList.contains('sidebar-item-name'))
      .map((el) => el.textContent);
    expect(listNamesById).toContain('Fabric One');
  });
});
