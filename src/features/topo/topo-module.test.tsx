import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { newPlacement } from '../../domain/design/placement';
import * as bomMod from '../../domain/topo/bom';
import * as diagramMod from '../../domain/topo/diagram';
import { setDcField, setGroupField } from '../../domain/topo/edit';
import * as hardwareMod from '../../domain/topo/hardware';
import { SAMPLE_TOPOLOGY } from '../../domain/topo/sample';
import { parseVirtual, setTopologyName, topologyName, type Topology } from '../../domain/topo/virtual';
import * as yamlMod from '../../domain/topo/yaml';
import { device, library, portGroup, project, rackDesign } from '../../test/builders';
import { renderModule } from '../../test/ui';
import { buildGeneratedLayoutCommit } from './generate-layout-dialog';
import {
  BOM_HEIGHT_DEFAULT,
  BOM_HEIGHT_MAX,
  BOM_HEIGHT_MIN,
  CODE_WIDTH_DEFAULT,
  CODE_WIDTH_MAX,
  CODE_WIDTH_MIN,
  TopoDiagramPane,
  applyGeneratedLayoutToStore,
  clampBomHeight,
  clampCodeWidth,
} from './topo-module';

afterEach(() => {
  vi.restoreAllMocks();
});

function makeResizeDevices() {
  const gpu = device({
    id: 'gpu-4x400g',
    name: 'GPU 4x400G',
    category: 'server',
    height: { units: 1 },
    power: { typicalW: 5400, maxW: 6600 },
    psus: undefined,
    ports: [
      portGroup({ id: 'fe', label: 'FRONTEND', formFactor: 'QSFP112', count: 4, speedGbps: 400, lanes: 4, breakoutModes: ['2x200G', '4x100G'] }),
    ],
    breakoutProfiles: [
      { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
      { id: 'fe-4x100g', name: 'Frontend 4x100G', groupDefaults: { fe: { mode: '4x100G', reach: 'DR4' } }, overrides: {} },
    ],
  });
  const sw = device({
    id: 'sw-64x800g',
    name: '64x800G Switch',
    category: 'switch',
    height: { units: 2 },
    power: { typicalW: 1600, maxW: 2800 },
    ports: [
      portGroup({
        id: 'osfp',
        label: 'OSFP',
        formFactor: 'OSFP',
        heatSink: 'IHS',
        count: 64,
        speedGbps: 800,
        lanes: 8,
        rows: 4,
        breakoutModes: ['2x400G', '4x200G', '8x100G'],
      }),
    ],
    breakoutProfiles: [
      { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
      { id: 'all-8x100g', name: 'All 8x100G', groupDefaults: { osfp: { mode: '8x100G', reach: '2xDR4+' } }, overrides: {} },
    ],
  });
  return { gpu, sw };
}

const MULTI_TIER_TOPO = `schema: dc-lab/topology@1
name: clos-pod
device_set_groups:
  server:
    role: server
    count: 64
    partitions:
      - { key: pod, count: 4 }
      - { key: su, count: 4, per: [pod] }
    device_type: gpu-4x400g
    ports:
      nic: { ports: "fe1{a-d}", optic: qsfp112-400g-dr4 }
  t0:
    role: tor
    count: 64
    partitions:
      - { key: pod, count: 4 }
      - { key: su, count: 4, per: [pod] }
    device_type: sw-64x800g
    ports:
      down: { ports: "osfp1{a-d}", optic: osfp-800g-2xdr4-ihs }
      up:   { ports: "osfp2{a-d}", optic: osfp-800g-2xdr4-ihs }
  t1:
    role: leaf
    count: 16
    partitions:
      - { key: pod, count: 4 }
    device_type: sw-64x800g
    ports:
      down: { ports: "osfp{1-4}{a-d}", optic: osfp-800g-2xdr4-ihs }
      up:   { ports: "osfp{5-8}{a-d}", optic: osfp-800g-2xdr4-ihs }
  t2:
    role: spine
    count: 4
    device_type: sw-64x800g
    ports:
      down: { ports: "osfp{1-16}{a-d}", optic: osfp-800g-2xdr4-ihs }
topo:
  - name: server-t0
    from: { group: server, key: "\${pod}-\${su}", ports: nic }
    to:   { group: t0, key: "\${pod}-\${su}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo8-4x4-shuffle-smf
  - name: t0-t1
    from: { group: t0, key: "\${pod}", ports: up }
    to:   { group: t1, key: "\${pod}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo8-4x4-shuffle-smf
  - name: t1-t2
    from: { group: t1, ports: up }
    to:   { group: t2, ports: down }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo8-4x4-shuffle-smf
`;

describe('TopoModule layout, splitters, Generate Layout toolbar, and problem surfacing', () => {
  it('clamps BOM height to [60, 1200] and Code width to [240, 1600]', () => {
    expect(clampBomHeight(BOM_HEIGHT_DEFAULT)).toBe(300);
    expect(clampBomHeight(10)).toBe(BOM_HEIGHT_MIN);
    expect(clampBomHeight(60)).toBe(60);
    expect(clampBomHeight(485.4)).toBe(485);
    expect(clampBomHeight(2400)).toBe(BOM_HEIGHT_MAX);

    expect(clampCodeWidth(CODE_WIDTH_DEFAULT)).toBe(560);
    expect(clampCodeWidth(80)).toBe(CODE_WIDTH_MIN);
    expect(clampCodeWidth(240)).toBe(240);
    expect(clampCodeWidth(720.6)).toBe(721);
    expect(clampCodeWidth(5000)).toBe(CODE_WIDTH_MAX);
  });

  it('updates BOM height and Code width (including clamping, sequential drags, and double-click reset) with 0 domain recomputations', async () => {
    const { gpu, sw } = makeResizeDevices();
    const { usePreferences } = await import('../../state/preferences');
    const prevCollapsed = usePreferences.getState().collapsed;
    usePreferences.setState({ collapsed: { ...prevCollapsed, topoCode: false } });

    try {
      const compatSpy = vi.spyOn(hardwareMod, 'compatibleLinkCables');
      const bomSpy = vi.spyOn(bomMod, 'estimateTopoBom');
      const diagramSpy = vi.spyOn(diagramMod, 'layoutDiagram');
      const yamlSpy = vi.spyOn(yamlMod, 'parseYaml');

      const { doc, container } = await renderModule(
        async () => {
          const { TopoModule } = await import('./topo-module');
          return <TopoModule />;
        },
        {
          project: project({
            devices: [gpu, sw],
            topologies: [{ id: 'clos-pod', source: MULTI_TIER_TOPO }],
          }),
          selected: { topo: 'clos-pod' },
        },
      );

      expect(bomSpy).toHaveBeenCalledTimes(1);
      expect(diagramSpy).toHaveBeenCalledTimes(1);
      expect(compatSpy).toHaveBeenCalledTimes(3);

      const linkLabel = container.queryAll((el) => el.textContent === 'server-t0')[0]!;
      expect(linkLabel).toBeDefined();
      act(() => {
        linkLabel.dispatch('click');
      });

      const splitEl = container.queryAll((el) => el.classList.contains('topo-split'))[0]!;
      const bomSplitter = container.queryAll((el) => el.getAttribute('aria-label') === 'BOM height')[0]!;
      const codeSplitter = container.queryAll((el) => el.getAttribute('aria-label') === 'Code width')[0]!;
      expect(splitEl.style.getPropertyValue('--topo-bom-h')).toBe('300px');
      expect(splitEl.style.getPropertyValue('--topo-code-w')).toBe('560px');

      compatSpy.mockClear();
      bomSpy.mockClear();
      diagramSpy.mockClear();
      yamlSpy.mockClear();

      act(() => {
        bomSplitter.dispatch('pointerdown', { button: 0, pointerId: 1, clientY: 600 });
        expect(doc.body.classList.contains('resizing-rows')).toBe(true);

        bomSplitter.dispatch('pointermove', { pointerId: 1, buttons: 1, clientY: 540 });
        expect(splitEl.style.getPropertyValue('--topo-bom-h')).toBe('360px');

        bomSplitter.dispatch('pointermove', { pointerId: 1, buttons: 1, clientY: 450 });
        expect(splitEl.style.getPropertyValue('--topo-bom-h')).toBe('450px');

        bomSplitter.dispatch('pointermove', { pointerId: 1, buttons: 1, clientY: -2000 });
        expect(splitEl.style.getPropertyValue('--topo-bom-h')).toBe('1200px');

        bomSplitter.dispatch('pointermove', { pointerId: 1, buttons: 1, clientY: 2000 });
        expect(splitEl.style.getPropertyValue('--topo-bom-h')).toBe('60px');

        bomSplitter.dispatch('pointermove', { pointerId: 1, buttons: 1, clientY: 480 });
        bomSplitter.dispatch('pointerup', { pointerId: 1, clientY: 480 });
        expect(doc.body.classList.contains('resizing-rows')).toBe(false);
        expect(splitEl.style.getPropertyValue('--topo-bom-h')).toBe('420px');
      });

      act(() => {
        bomSplitter.dispatch('pointerdown', { button: 0, pointerId: 2, clientY: 500 });
        bomSplitter.dispatch('pointermove', { pointerId: 2, buttons: 1, clientY: 470 });
        bomSplitter.dispatch('pointerup', { pointerId: 2, clientY: 470 });
        expect(splitEl.style.getPropertyValue('--topo-bom-h')).toBe('450px');

        bomSplitter.dispatch('dblclick');
        expect(splitEl.style.getPropertyValue('--topo-bom-h')).toBe('300px');
      });

      act(() => {
        codeSplitter.dispatch('pointerdown', { button: 0, pointerId: 3, clientX: 560 });
        expect(doc.body.classList.contains('resizing')).toBe(true);

        codeSplitter.dispatch('pointermove', { pointerId: 3, buttons: 1, clientX: 640 });
        expect(splitEl.style.getPropertyValue('--topo-code-w')).toBe('640px');

        codeSplitter.dispatch('pointermove', { pointerId: 3, buttons: 1, clientX: 50 });
        expect(splitEl.style.getPropertyValue('--topo-code-w')).toBe('240px');

        codeSplitter.dispatch('pointermove', { pointerId: 3, buttons: 1, clientX: 2800 });
        expect(splitEl.style.getPropertyValue('--topo-code-w')).toBe('1600px');

        codeSplitter.dispatch('pointermove', { pointerId: 3, buttons: 1, clientX: 680 });
        codeSplitter.dispatch('pointerup', { pointerId: 3, clientX: 680 });
        expect(doc.body.classList.contains('resizing')).toBe(false);
        expect(splitEl.style.getPropertyValue('--topo-code-w')).toBe('680px');
      });

      act(() => {
        codeSplitter.dispatch('pointerdown', { button: 0, pointerId: 4, clientX: 680 });
        codeSplitter.dispatch('pointermove', { pointerId: 4, buttons: 1, clientX: 720 });
        codeSplitter.dispatch('pointerup', { pointerId: 4, clientX: 720 });
        expect(splitEl.style.getPropertyValue('--topo-code-w')).toBe('720px');

        codeSplitter.dispatch('dblclick');
        expect(splitEl.style.getPropertyValue('--topo-code-w')).toBe('560px');
      });

      expect(compatSpy).toHaveBeenCalledTimes(0);
      expect(bomSpy).toHaveBeenCalledTimes(0);
      expect(diagramSpy).toHaveBeenCalledTimes(0);
      expect(yamlSpy).toHaveBeenCalledTimes(0);
    } finally {
      usePreferences.setState({ collapsed: prevCollapsed });
    }
  });

  it('enables or disables Generate Layout in TopoDiagramPane and commits layout + YAML write-back atomically in one undo step', async () => {
    const srvDev = device({
      id: 'srv-2u',
      name: '2U Server',
      category: 'server',
      height: { units: 2 },
      power: { typicalW: 0, maxW: 0 },
      ports: [portGroup({ id: 'qsfp28', formFactor: 'QSFP28', count: 4, speedGbps: 100, lanes: 4 })],
    });
    const swDev = device({
      id: 'sw-osfp',
      name: '64x800G Switch',
      category: 'switch',
      height: { units: 2 },
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 16, speedGbps: 800, lanes: 8 })],
    });
    const srvRack = rackDesign({
      id: 'srv-rack-16',
      name: 'Server Compute Rack',
      templateId: 'server-48ru-800',
      abbr: 'SRV',
      placements: Array.from({ length: 16 }, (_, i) =>
        newPlacement(`s${i + 1}`, srvDev.id, `SRV${i + 1}`, { kind: 'rack', position: 1 + i * 2, face: 'front' }),
      ),
    });
    const torRack = rackDesign({
      id: 'tor-rack-8',
      name: 'ToR Leaf Rack',
      templateId: 'network-48ru-600',
      abbr: 'TOR',
      placements: Array.from({ length: 8 }, (_, i) =>
        newPlacement(`sw${i + 1}`, swDev.id, `SW${i + 1}`, { kind: 'rack', position: 1 + i * 3, face: 'front' }),
      ),
    });

    const validTopo: Topology = {
      id: 'pod-topo',
      source: [
        'schema: dc-lab/topology@1',
        'name: Pod Alpha',
        'dc:',
        '  id: dc-west',
        '  row_blocks: 2',
        'device_set_groups:',
        '  server:',
        '    role: server',
        '    count: 32',
        `    device_type: ${srvDev.id}`,
        '    rack_design: srv-rack-16',
        '    partitions:',
        '      - { key: su, count: 2 }',
        '    ports:',
        '      nic: qsfp28_{1-4}',
        '  t0:',
        '    role: tor',
        '    count: 8',
        `    device_type: ${swDev.id}`,
        '    rack_design: tor-rack-8',
        '    partitions:',
        '      - { key: su, count: 2 }',
        '    ports:',
        '      down: osfp{1-16}',
        'topo:',
        '  - name: server-t0',
        '    from: { group: server, key: "${su}", ports: nic }',
        '    to:   { group: t0,     key: "${su}", ports: down }',
        '    pattern: { type: mesh, per_pair: 1 }',
        '    cable: dac-100g',
        '',
      ].join('\n'),
    };
    const emptyGroupsTopo: Topology = {
      id: 'empty-topo',
      source: 'schema: dc-lab/topology@1\nname: empty\ndevice_set_groups: {}\ntopo: []\n',
    };
    const brokenYamlTopo: Topology = {
      id: 'broken-topo',
      source: 'schema: dc-lab/topology@1\nname: [\n',
    };

    const virtual = parseVirtual(validTopo.source);
    const htmlValid = renderToStaticMarkup(
      <TopoDiagramPane
        topoId={validTopo.id}
        topoName={topologyName(validTopo.source) || validTopo.id}
        virtual={virtual}
        diagram={diagramMod.layoutDiagram(virtual, diagramMod.DEFAULT_OPTIONS)}
        options={diagramMod.DEFAULT_OPTIONS}
        view={undefined}
        selection={undefined}
        canLink={true}
        yamlValid={true}
        generateDisabledReason={undefined}
        onAdd={() => {}}
        onGenerateLayout={() => {}}
        onOptionsChange={() => {}}
        onViewChange={() => {}}
        onSelect={() => {}}
      />,
    );
    expect(htmlValid).toMatch(/<button[^>]*>Generate Layout<\/button>/);
    expect(htmlValid).not.toMatch(/<button[^>]*disabled=""[^>]*>Generate Layout<\/button>/);

    const emptyVirtual = parseVirtual(emptyGroupsTopo.source);
    const htmlEmpty = renderToStaticMarkup(
      <TopoDiagramPane
        topoId={emptyGroupsTopo.id}
        topoName={topologyName(emptyGroupsTopo.source) || emptyGroupsTopo.id}
        virtual={emptyVirtual}
        diagram={diagramMod.layoutDiagram(emptyVirtual, diagramMod.DEFAULT_OPTIONS)}
        options={diagramMod.DEFAULT_OPTIONS}
        view={undefined}
        selection={undefined}
        canLink={false}
        yamlValid={true}
        generateDisabledReason="Add at least one device set group before generating a layout"
        onAdd={() => {}}
        onGenerateLayout={() => {}}
        onOptionsChange={() => {}}
        onViewChange={() => {}}
        onSelect={() => {}}
      />,
    );
    expect(htmlEmpty).toMatch(/<button[^>]*disabled=""[^>]*title="[^"]*device set group[^"]*"[^>]*>Generate Layout<\/button>/i);

    const brokenVirtual = parseVirtual(brokenYamlTopo.source);
    const htmlBroken = renderToStaticMarkup(
      <TopoDiagramPane
        topoId={brokenYamlTopo.id}
        topoName={topologyName(brokenYamlTopo.source) || brokenYamlTopo.id}
        virtual={brokenVirtual}
        diagram={diagramMod.layoutDiagram(brokenVirtual, diagramMod.DEFAULT_OPTIONS)}
        options={diagramMod.DEFAULT_OPTIONS}
        view={undefined}
        selection={undefined}
        canLink={false}
        yamlValid={false}
        generateDisabledReason="Fix the YAML problems before generating a layout"
        onAdd={() => {}}
        onGenerateLayout={() => {}}
        onOptionsChange={() => {}}
        onViewChange={() => {}}
        onSelect={() => {}}
      />,
    );
    expect(htmlBroken).toMatch(/<button[^>]*disabled=""[^>]*title="[^"]*YAML[^"]*"[^>]*>Generate Layout<\/button>/i);

    const { useAppStore } = await import('../../state/store');
    const prev = useAppStore.getState();
    try {
      const proj = project({
        devices: [srvDev, swDev],
        rackDesigns: [srvRack, torRack],
        topologies: [validTopo, emptyGroupsTopo, brokenYamlTopo],
      });
      useAppStore.getState().setProject(proj);
      useAppStore.getState().setTab('topo');
      const lib = library(proj);
      const commit1 = buildGeneratedLayoutCommit({
        topo: validTopo,
        virtual,
        lib,
        rackDesigns: [srvRack, torRack],
        existingLayouts: [],
        layoutName: topologyName(validTopo.source) || validTopo.id,
        dcSpec: virtual.dc,
      });
      applyGeneratedLayoutToStore(validTopo.id, commit1);
      expect(useAppStore.getState().tab).toBe('layout');
      expect(useAppStore.getState().selected.layout).toBe(commit1.layout.id);
      expect(useAppStore.getState().project.layouts).toHaveLength(1);
      expect(useAppStore.getState().project.topologies.find((t) => t.id === validTopo.id)?.source).toBe(commit1.nextSource);
      expect(useAppStore.getState().past).toHaveLength(1);

      useAppStore.getState().undo();
      expect(useAppStore.getState().project.layouts).toHaveLength(0);
      expect(useAppStore.getState().project.topologies.find((t) => t.id === validTopo.id)?.source).toBe(validTopo.source);

      useAppStore.getState().redo();
      expect(useAppStore.getState().project.layouts).toHaveLength(1);
      expect(useAppStore.getState().selected.layout).toBe(commit1.layout.id);
      expect(useAppStore.getState().project.topologies.find((t) => t.id === validTopo.id)?.source).toBe(commit1.nextSource);
    } finally {
      useAppStore.setState(prev);
    }
  });

  it('renders Topology name only in topo.left-top.meta, DC spec fields in order with summary in topo.left-bottom.dc-spec, and surfaces device ID and partition problems in topo.right.problems', async () => {
    const { useAppStore } = await import('../../state/store');
    const { TopoModule } = await import('./topo-module');
    const initial = useAppStore.getInitialState();
    const prevProject = initial.project;
    const prevSelected = initial.selected;

    try {
      let topoSrc = `schema: dc-lab/topology@1
name: pod-alpha
device_set_groups:
  g1:
    role: compute
    count: 2
    id_format: "fixed-id"
    ports:
      p: e{1-2}
  g2:
    role: leaf
    count: 1
    id_format: "{dc.id}-{bogus.var}"
    ports:
      p: e{1-2}
`;
      topoSrc = setDcField(topoSrc, 'id', 'dc-north');
      topoSrc = setDcField(topoSrc, 'colo_rows', 4);
      topoSrc = setDcField(topoSrc, 'colo_columns', 8);
      topoSrc = setDcField(topoSrc, 'colo_power_kw', 30000);
      topoSrc = setDcField(topoSrc, 'row_blocks', 4);
      topoSrc = setDcField(topoSrc, 'rows_per_block', 10);
      topoSrc = setDcField(topoSrc, 'tiles_per_row', 40);
      topoSrc = setDcField(topoSrc, 'row_power_kw', 750);

      const nextProject = project({
        topologies: [{ id: 'topo-test', source: setTopologyName(topoSrc, 'Pod Alpha') }],
      });
      const nextSelected = { ...prevSelected, topo: 'topo-test' };
      Object.assign(initial, { project: nextProject, selected: nextSelected });
      useAppStore.setState({ project: nextProject, selected: nextSelected });

      const html = renderToStaticMarkup(<TopoModule />);
      const metaMatch = /<div class="pad topo-name">([\s\S]*?)<\/div>/.exec(html);
      expect(metaMatch).not.toBeNull();
      expect(metaMatch![1]).toContain('aria-label="Topology name"');
      expect(metaMatch![1]).not.toContain('aria-label="DC id"');
      expect(metaMatch![1]).not.toContain('Colo rows');
      expect(html).not.toContain('topo-dc-grid');

      expect(html).toContain('<h3>DC spec</h3>');
      expect(html).not.toContain('aria-label="Colos"');
      const dcOrder = [
        'aria-label="DC id"',
        'aria-label="Colo rows"',
        'aria-label="Colo columns"',
        'aria-label="Colo power (kW)"',
        'aria-label="Row blocks"',
        'aria-label="Rows / block"',
        'aria-label="Tiles / row"',
        'aria-label="Row power (kW)"',
      ].map((needle) => html.indexOf(needle));
      expect(dcOrder[0]).toBeGreaterThan(-1);
      for (let i = 1; i < dcOrder.length; i++) {
        expect(dcOrder[i]).toBeGreaterThan(dcOrder[i - 1]!);
      }
      expect(html).toContain('placeholder="topo-test"');
      expect(html).toMatch(/aria-label="DC id"[^>]*value="dc-north"/);
      expect(html).toMatch(/aria-label="Colo rows"[^>]*value="4"/);
      expect(html).toMatch(/aria-label="Colo columns"[^>]*value="8"/);
      expect(html).toMatch(/aria-label="Colo power \(kW\)"[^>]*value="30000"/);
      expect(html).toMatch(/aria-label="Row blocks"[^>]*value="4"/);
      expect(html).toMatch(/aria-label="Rows \/ block"[^>]*value="10"/);
      expect(html).toMatch(/aria-label="Tiles \/ row"[^>]*value="40"/);
      expect(html).toMatch(/aria-label="Row power \(kW\)"[^>]*value="750"/);
      expect(html).toMatch(
        /aria-label="DC summary"[^>]*>4 × 8 = 32 colos × 40 rows × 40 tiles · 30,000 kW per colo · 960,000 kW DC<\/p>/,
      );
      expect(html).toContain('group g1: duplicate device id &quot;fixed-id&quot;');
      expect(html).toContain('group g2: id_format &quot;{dc.id}-{bogus.var}&quot; uses unknown variable &quot;{bogus.var}&quot;');

      const unclosedSrc = setGroupField(SAMPLE_TOPOLOGY, 't0', ['id_format'], 'tor-{device.index');
      const unmatchedSrc = setGroupField(unclosedSrc, 't1', ['id_format'], 'leaf-device.index}');
      const badProject = project({
        topologies: [
          { id: 'topo-malformed', source: setTopologyName(unmatchedSrc, 'Malformed') },
          {
            id: 'topo-part-problems',
            source: `schema: dc-lab/topology@1
name: part-problems
device_set_groups:
  server:
    role: server
    count: 129024
    partitions:
      - { key: su, sizes: { "1-511": 252, "512": 126 } }
    ports:
      nic: p{1-8}
  g_bad:
    role: tor
    count: 24
    partitions:
      - { key: plane, count: 4, per: su }
      - { key: su, count: 2 }
      - { key: pod, count: 3, per: missing }
      - { key: rack, count: 2, per: [plane, su] }
    ports:
      p: e1
`,
          },
        ],
      });

      const malformedSel = { ...prevSelected, topo: 'topo-malformed' };
      Object.assign(initial, { project: badProject, selected: malformedSel });
      useAppStore.setState({ project: badProject, selected: malformedSel });
      const malformedHtml = renderToStaticMarkup(<TopoModule />);
      expect(malformedHtml).toContain('unclosed &quot;{&quot;');
      expect(malformedHtml).toContain('unmatched &quot;}&quot;');

      const partSel = { ...prevSelected, topo: 'topo-part-problems' };
      Object.assign(initial, { project: badProject, selected: partSel });
      useAppStore.setState({ project: badProject, selected: partSel });
      const partHtml = renderToStaticMarkup(<TopoModule />);
      expect(partHtml).toContain('group server: partition su sizes add up to 128898, count is 129024');
      expect(partHtml).toContain('group g_bad: partition plane: per &quot;su&quot; must name a partition written above it');
      expect(partHtml).toContain('group g_bad: partition pod: per &quot;missing&quot; is not a partition key of g_bad');
      expect(partHtml).toContain('group g_bad: partition rack: per takes one parent key; nest partitions as a chain instead');
    } finally {
      Object.assign(initial, { project: prevProject, selected: prevSelected });
      useAppStore.setState({ project: prevProject, selected: prevSelected });
    }
  });
});
