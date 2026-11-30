import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { SHIPPED_CATALOG } from './catalog-fixture';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { parseOpenedFile } from '../project/serializer';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { floorWarnings } from '../layout/floor-plan';
import { buildDcBom, computeDcMetrics } from '../layout/metrics';
import type { DesignLookup } from '../layout/tiles';
import { parseVirtual, TOPOLOGY_SCHEMA, type Topology } from '../topo/virtual';
import { DEFAULT_OPTIONS, layoutDiagram } from '../topo/diagram';
import { topoDoc } from '../topo/edit';
import { useAppStore } from '../../state/store';
import { applyGeneratedLayoutToStore, TopoDiagramPane } from '../../features/topo/topo-module';
import {
  buildGeneratedLayoutCommit,
  GenerateLayoutDialog,
} from '../../features/topo/generate-layout-dialog';

const RAW_EXAMPLES = import.meta.glob('../../../examples/**/*', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

const RAIL_512SU_RAW = Object.entries(RAW_EXAMPLES).find(([p]) =>
  p.endsWith('/rail-32plane-512su-8x100g.dclab.json'),
)![1];

describe('Topo Builder Generate Layout toolbar, modal preview, YAML write-back, and DC Layout navigation', () => {
  it('renders Generate Layout in TopoModule toolbar, disables it with tooltip on invalid/empty YAML, and commits layout + YAML + navigation', () => {
    const prev = useAppStore.getState().project;
    try {
      const srvRack = {
        ...newDesign('srv-rack-16', 'Server Compute Rack', 'server-48ru-800', 'SRV'),
        placements: Array.from({ length: 16 }, (_, i) =>
          newPlacement(`s${i + 1}`, 'server-2u-2s', `SRV${i + 1}`, { kind: 'rack', position: 1 + i * 2, face: 'front' }),
        ),
      };
      const torRack = {
        ...newDesign('tor-rack-8', 'ToR Leaf Rack', 'network-48ru-600', 'TOR'),
        placements: Array.from({ length: 8 }, (_, i) =>
          newPlacement(`sw${i + 1}`, 'switch-64x800g-osfp', `SW${i + 1}`, { kind: 'rack', position: 1 + i * 3, face: 'front' }),
        ),
      };

      const validTopo: Topology = {
        schema: TOPOLOGY_SCHEMA,
        id: 'pod-topo',
        name: 'Pod Alpha',
        source: [
          'topology: pod-alpha',
          'version: 1',
          '# Preserve top comment',
          'dc:',
          '  id: dc-west',
          '  row_blocks: 2',
          'device_set_groups:',
          '  server:',
          '    role: server',
          '    count: 32',
          '    device_type: server-2u-2s',
          '    rack_design: srv-rack-16',
          '    partitions:',
          '      - { key: su, count: 2 }',
          '    ports:',
          '      nic: qsfp28_{1-4}',
          '  t0:',
          '    role: tor',
          '    count: 8',
          '    device_type: switch-64x800g-osfp',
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
        schema: TOPOLOGY_SCHEMA,
        id: 'empty-topo',
        name: 'Empty Topo',
        source: 'topology: empty\nversion: 1\ndevice_set_groups: {}\ntopo: []\n',
      };

      const brokenYamlTopo: Topology = {
        schema: TOPOLOGY_SCHEMA,
        id: 'broken-topo',
        name: 'Broken Topo',
        source: 'topology: [\n',
      };

      useAppStore.getState().setProject({
        ...emptyProject('Test Project'),
        rackDesigns: [srvRack, torRack],
        topologies: [validTopo, emptyGroupsTopo, brokenYamlTopo],
      });

      // 1. Valid topology: Generate Layout button is enabled in toolbar
      const virtual = parseVirtual(validTopo.source);
      const htmlValid = renderToStaticMarkup(
        <TopoDiagramPane
          topoId={validTopo.id}
          topoName={validTopo.name}
          virtual={virtual}
          diagram={layoutDiagram(virtual, DEFAULT_OPTIONS)}
          options={DEFAULT_OPTIONS}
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

      // 2. Empty groups topology: Generate Layout button is disabled with explanatory tooltip
      const emptyVirtual = parseVirtual(emptyGroupsTopo.source);
      const htmlEmpty = renderToStaticMarkup(
        <TopoDiagramPane
          topoId={emptyGroupsTopo.id}
          topoName={emptyGroupsTopo.name}
          virtual={emptyVirtual}
          diagram={layoutDiagram(emptyVirtual, DEFAULT_OPTIONS)}
          options={DEFAULT_OPTIONS}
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

      // 3. Broken YAML topology: Generate Layout button is disabled with explanatory tooltip
      const brokenVirtual = parseVirtual(brokenYamlTopo.source);
      const htmlBroken = renderToStaticMarkup(
        <TopoDiagramPane
          topoId={brokenYamlTopo.id}
          topoName={brokenYamlTopo.name}
          virtual={brokenVirtual}
          diagram={layoutDiagram(brokenVirtual, DEFAULT_OPTIONS)}
          options={DEFAULT_OPTIONS}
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

      // 4. Render GenerateLayoutDialog on validTopo: defaults Layout name = topo.name ("Pod Alpha") and Row blocks = 2 from virtual.dc
      const lib = new Library(SHIPPED_CATALOG, useAppStore.getState().project);
      const dialogHtml = renderToStaticMarkup(
        <GenerateLayoutDialog
          topo={validTopo}
          virtual={virtual}
          lib={lib}
          rackDesigns={[srvRack, torRack]}
          existingLayouts={[]}
          onCancel={() => {}}
          onConfirm={() => {}}
        />,
      );
      expect(dialogHtml).toContain('value="Pod Alpha"');
      expect(dialogHtml).toContain('value="2"');
      expect(dialogHtml).toContain('Server Compute Rack');
      expect(dialogHtml).toContain('ToR Leaf Rack');
      expect(dialogHtml).toContain('Avg cable length');
      expect(dialogHtml).toMatch(/aria-label="Write back device_labels"[^>]*checked=""/);
      expect(dialogHtml).toMatch(/<button[^>]*>Generate<\/button>/);

      // 5. Build commit, apply to store, and verify layout creation, lossless YAML write-back, and navigation to DC Layout
      useAppStore.getState().setTab('topo');
      const commit1 = buildGeneratedLayoutCommit({
        topo: validTopo,
        virtual,
        lib,
        rackDesigns: [srvRack, torRack],
        existingLayouts: [],
        layoutName: validTopo.name,
        dcSpec: virtual.dc,
      });
      applyGeneratedLayoutToStore(validTopo.id, commit1);
      expect(useAppStore.getState().tab).toBe('layout');
      expect(useAppStore.getState().selected.layout).toBe(commit1.layout.id);
      expect(useAppStore.getState().project.layouts).toHaveLength(1);
      expect(useAppStore.getState().project.topologies.find((t) => t.id === validTopo.id)?.source).toBe(commit1.nextSource);
      expect(commit1.replacedExisting).toBe(false);
      expect(commit1.layout.name).toBe('Pod Alpha');
      expect(commit1.nextSource).toContain('# Preserve top comment');
      expect(commit1.nextSource).toContain('id: dc-west');
      expect(commit1.nextSource).toContain('device_labels:');
      expect(commit1.nextSource).toContain('mapping:');
      expect(parseVirtual(commit1.nextSource).problems).toEqual([]);
      const parsedDoc = topoDoc(commit1.nextSource);
      expect(parsedDoc.dc).toMatchObject({
        id: 'dc-west',
        row_blocks: 2,
      });

      // Replacing an existing layout with the same trimmed name preserves its id
      const commitReplace = buildGeneratedLayoutCommit({
        topo: validTopo,
        virtual,
        lib,
        rackDesigns: [srvRack, torRack],
        existingLayouts: [commit1.layout],
        layoutName: '  Pod Alpha  ',
        dcSpec: { ...virtual.dc, rowsPerBlock: 4 },
      });
      expect(commitReplace.replacedExisting).toBe(true);
      expect(commitReplace.layout.id).toBe(commit1.layout.id);

      // Unchecking writeBackDeviceLabels leaves topology YAML untouched
      const commitNoWriteBack = buildGeneratedLayoutCommit({
        topo: validTopo,
        virtual,
        lib,
        rackDesigns: [srvRack, torRack],
        existingLayouts: [],
        layoutName: 'Pod Alpha Separate',
        dcSpec: virtual.dc,
        writeBackDeviceLabels: false,
      });
      expect(commitNoWriteBack.nextSource).toBe(validTopo.source);

      // Existing layout of the same trimmed name renders overwrite confirmation and gates Replace Layout until checked
      const overwriteDialogHtml = renderToStaticMarkup(
        <GenerateLayoutDialog
          topo={validTopo}
          virtual={virtual}
          lib={lib}
          rackDesigns={[srvRack, torRack]}
          existingLayouts={[commit1.layout]}
          onCancel={() => {}}
          onConfirm={() => {}}
        />,
      );
      expect(overwriteDialogHtml).toContain('aria-label="Confirm overwrite existing layout"');
      expect(overwriteDialogHtml).toMatch(/<button[^>]*disabled=""[^>]*>Replace Layout<\/button>/);
    } finally {
      useAppStore.getState().setProject(prev);
    }
  });

  it('previews spare-slot warnings (100 servers across 6 x 18-server racks) and shared multi-tier ToR racks accurately', () => {
    const compute18 = {
      ...newDesign('cmp-18', 'Compute 18-Node Rack', 'mgx-48ru', 'CMP'),
      placements: Array.from({ length: 18 }, (_, i) =>
        newPlacement(`g${i + 1}`, 'gpu-tray-1ru-lc-4x800g', `GPU${i + 1}`, { kind: 'rack', position: 1 + i, face: 'front' }),
      ),
    };
    const cduSidecar = {
      ...newDesign('cdu-110', 'CDU Sidecar 110kW', 'cdu-rack-sidecar', 'CDU'),
      placements: [newPlacement('cdu1', 'cdu-in-row-sidecar-110kw', 'CDU1', { kind: 'rack', position: 1, face: 'front' })],
    };
    // Shared multi-tier rack holding both 4x 100G switches (mgmt_tor) and 2x 800G switches (data_tor)
    const sharedTorRack = {
      ...newDesign('shared-tor', 'Shared Multi-Tier ToR Rack', 'network-48ru-600', 'MTR'),
      placements: [
        ...Array.from({ length: 4 }, (_, i) =>
          newPlacement(`m${i + 1}`, 'switch-64x100g-qsfp28', `M${i + 1}`, { kind: 'rack', position: 1 + i * 3, face: 'front' }),
        ),
        ...Array.from({ length: 2 }, (_, i) =>
          newPlacement(`d${i + 1}`, 'switch-64x800g-osfp', `D${i + 1}`, { kind: 'rack', position: 20 + i * 3, face: 'front' }),
        ),
      ],
    };

    const rackDesigns = [compute18, sharedTorRack, cduSidecar];
    const designs: DesignLookup = (id) => rackDesigns.find((d) => d.id === id);
    const lib = new Library(SHIPPED_CATALOG, emptyProject());

    const topo: Topology = {
      schema: TOPOLOGY_SCHEMA,
      id: 'mixed-topo',
      name: 'Mixed Pod',
      source: [
        'topology: mixed-pod',
        'version: 1',
        'device_set_groups:',
        '  server:',
        '    role: server',
        '    count: 100',
        '    device_type: gpu-tray-1ru-lc-4x800g',
        '    rack_design: cmp-18',
        '    ports:',
        '      be: be1',
        '  mgmt_tor:',
        '    role: tor',
        '    count: 8',
        '    device_type: switch-64x100g-qsfp28',
        '    rack_design: shared-tor',
        '    ports:',
        '      down: qsfp28_{1-50}',
        '  data_tor:',
        '    role: leaf',
        '    count: 4',
        '    device_type: switch-64x800g-osfp',
        '    rack_design: shared-tor',
        '    ports:',
        '      down: osfp{1-50}',
        'topo:',
        '  - name: srv-data',
        '    from: { group: server, ports: be }',
        '    to:   { group: data_tor, ports: down }',
        '    pattern: { type: round-robin, per_pair: 1 }',
        '',
      ].join('\n'),
    };

    const virtual = parseVirtual(topo.source);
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

    // 100 servers / 18 per rack = 6 racks with 8 unused spare slots + Shared badge for mgmt_tor + data_tor
    expect(dialogHtml).toContain('100 → 6 racks');
    expect(dialogHtml).toContain('8 spare');
    expect(dialogHtml).toContain('unused spare devices');
    expect(dialogHtml).toMatch(/Shared\s*\(mgmt_tor \+ data_tor\)/);

    const commit = buildGeneratedLayoutCommit({
      topo,
      virtual,
      lib,
      rackDesigns,
      existingLayouts: [],
      layoutName: topo.name,
    });
    expect(floorWarnings(commit.layout)).toEqual([]);
    expect(computeDcMetrics(lib, designs, commit.layout).warnings).toEqual([]);
    expect(parseVirtual(commit.nextSource).problems).toEqual([]);
  });

  it('generates layout, writes YAML, and computes DC metrics + BOM on examples/rail-32plane-512su-8x100g.dclab.json without hang', () => {
    const { project } = parseOpenedFile(RAIL_512SU_RAW);
    const lib = new Library(
      SHIPPED_CATALOG,
      project,
      project.hiddenBuiltins,
      project.builtinProperties,
      project.builtinProfiles,
    );
    const topo = project.topologies[0];
    const virtual = parseVirtual(topo.source);
    const designs: DesignLookup = (id) => project.rackDesigns.find((d) => d.id === id);

    const t0 = performance.now();
    const commit = buildGeneratedLayoutCommit({
      topo,
      virtual,
      lib,
      rackDesigns: project.rackDesigns,
      existingLayouts: project.layouts,
      layoutName: topo.name,
    });
    const reParsed = parseVirtual(commit.nextSource);
    const metrics = computeDcMetrics(lib, designs, commit.layout);
    const bom = buildDcBom(lib, designs, commit.layout);
    const elapsedMs = performance.now() - t0;

    expect(reParsed.problems).toEqual([]);
    expect(floorWarnings(commit.layout)).toEqual([]);
    expect(metrics.warnings).toEqual([]);
    expect(metrics.rackCount).toBeGreaterThan(10_000);
    expect(bom.length).toBeGreaterThan(0);
    expect(elapsedMs).toBeLessThan(1500);
  });
});
