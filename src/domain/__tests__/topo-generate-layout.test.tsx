import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { SHIPPED_CATALOG } from './catalog-fixture';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import * as fromTopo from '../layout/from-topo';
import { floorWarnings } from '../layout/floor-plan';
import { buildDcBom, computeDcMetrics } from '../layout/metrics';
import type { DesignLookup } from '../layout/tiles';
import { parseVirtual, TOPOLOGY_SCHEMA, type Topology } from '../topo/virtual';
import { estimateTopoBom } from '../topo/bom';
import { expandTopoConnections } from '../topo/connections';
import { DEFAULT_OPTIONS, layoutDiagram } from '../topo/diagram';
import { topoDoc } from '../topo/edit';
import { useAppStore } from '../../state/store';
import { applyGeneratedLayoutToStore, TopoDiagramPane } from '../../features/topo/topo-module';
import { formatDcSpecSummary } from '../../features/topo/topo-inspector';
import {
  buildGeneratedLayoutCommit,
  GenerateLayoutDialog,
  type GeneratedLayoutCommit,
} from '../../features/topo/generate-layout-dialog';
import { loadExampleProject } from './example-project';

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
      //    and invokes `synthesizeDcLayoutFromTopo` once (no duplicate initial synthesis).
      const lib = new Library(SHIPPED_CATALOG, useAppStore.getState().project);
      const synthSpy = vi.spyOn(fromTopo, 'synthesizeDcLayoutFromTopo');
      let dialogHtml = '';
      try {
        dialogHtml = renderToStaticMarkup(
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
        expect(synthSpy).toHaveBeenCalledTimes(1);
      } finally {
        synthSpy.mockRestore();
      }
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
      expect(useAppStore.getState().past).toHaveLength(1);

      // Single undo reverts both the generated layout and the topology YAML write-back atomically; redo restores both
      useAppStore.getState().undo();
      expect(useAppStore.getState().project.layouts).toHaveLength(0);
      expect(useAppStore.getState().project.topologies.find((t) => t.id === validTopo.id)?.source).toBe(validTopo.source);
      useAppStore.getState().redo();
      expect(useAppStore.getState().project.layouts).toHaveLength(1);
      expect(useAppStore.getState().selected.layout).toBe(commit1.layout.id);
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

  it('generates layout, writes YAML, and computes DC metrics + BOM on examples/rail-32plane-512su-8x100g without hang', async () => {
    const project = await loadExampleProject();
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

    type CpuSnap = { user: number; system: number };
    const threadCpu = (globalThis as { process?: { threadCpuUsage?: (prev?: CpuSnap) => CpuSnap } }).process
      ?.threadCpuUsage;
    const cpuNowMs = (fn: () => void): { cpuMs: number; wallMs: number } => {
      const c0 = typeof threadCpu === 'function' ? threadCpu() : undefined;
      const w0 = performance.now();
      fn();
      const wallMs = performance.now() - w0;
      const cDiff = c0 && typeof threadCpu === 'function' ? threadCpu(c0) : undefined;
      return { cpuMs: cDiff ? (cDiff.user + cDiff.system) / 1000 : wallMs, wallMs };
    };

    const refBuf = new Int32Array(524_288);
    for (let i = 0; i < refBuf.length; i++) refBuf[i] = (i * 2654435761) | 0;
    const measureRefCpuMs = (): number =>
      cpuNowMs(() => {
        let acc = 1;
        for (let i = 0; i < 1_000_000; i++) {
          acc = (Math.imul(acc, 1664525) + refBuf[(acc ^ (i * 17)) & 524_287] + 1013904223) | 0;
        }
        if (acc === 42) expect(acc).toBe(42);
      }).cpuMs;
    const fullRb = measureRefCpuMs();

    let commit!: ReturnType<typeof buildGeneratedLayoutCommit>;
    let reParsed!: ReturnType<typeof parseVirtual>;
    let metrics!: ReturnType<typeof computeDcMetrics>;
    let bom!: ReturnType<typeof buildDcBom>;
    const fullTimed = cpuNowMs(() => {
      commit = buildGeneratedLayoutCommit({
        topo,
        virtual,
        lib,
        rackDesigns: project.rackDesigns,
        existingLayouts: project.layouts,
        layoutName: topo.name,
      });
      reParsed = parseVirtual(commit.nextSource);
      metrics = computeDcMetrics(lib, designs, commit.layout);
      bom = buildDcBom(lib, designs, commit.layout);
    });
    const fullRa = measureRefCpuMs();
    const fullThrottle = Math.max(1, ((fullRb + fullRa) * 0.5) / 8.0);

    expect(reParsed.problems).toEqual([]);
    expect(floorWarnings(commit.layout)).toEqual([]);
    expect(metrics.warnings).toEqual([]);
    expect(metrics.rackCount).toBeGreaterThan(10_000);
    expect(bom.length).toBeGreaterThan(0);
    expect(fullTimed.cpuMs / fullThrottle).toBeLessThan(1500);
    expect(fullTimed.wallMs).toBeLessThan(3000);

    // Editing `dcSpec` on the same `virtual` topology reuses the cached `RackGraph` and re-synthesizes in < 150 ms p50.
    const warmNormSamplesMs: number[] = [];
    const warmRawSamplesMs: number[] = [];
    let warmCommit!: ReturnType<typeof buildGeneratedLayoutCommit>;
    for (let i = 0; i < 3; i++) {
      const spec = i % 2 === 0
        ? { id: 'dc1', rowBlocks: 9, rowsPerBlock: 64, tilesPerRow: 48, rowPowerKw: 2750 }
        : { id: 'dc1', rowBlocks: 8, rowsPerBlock: 72, tilesPerRow: 48, rowPowerKw: 2750 };
      const rb = measureRefCpuMs();
      const timed = cpuNowMs(() => {
        warmCommit = buildGeneratedLayoutCommit({
          topo,
          virtual,
          lib,
          rackDesigns: project.rackDesigns,
          existingLayouts: project.layouts,
          layoutName: `${topo.name} 9x64`,
          dcSpec: spec,
          writeBackDeviceLabels: false,
        });
      });
      const ra = measureRefCpuMs();
      const throttle = Math.max(1, ((rb + ra) * 0.5) / 8.0);
      warmRawSamplesMs.push(timed.wallMs);
      warmNormSamplesMs.push(timed.cpuMs / throttle);
    }
    const sortedWarmNorm = [...warmNormSamplesMs].sort((a, b) => a - b);
    const sortedWarmRaw = [...warmRawSamplesMs].sort((a, b) => a - b);
    expect(sortedWarmNorm[Math.floor(sortedWarmNorm.length / 2)]).toBeLessThan(150);
    expect(sortedWarmRaw[Math.floor(sortedWarmRaw.length / 2)]).toBeLessThan(750);
    expect(warmCommit.layout.colos[0]!.rows).toHaveLength(576);
  }, 15_000);

  it('blocks insufficient DC grid/row/tile capacity in GenerateLayoutDialog, auto-sizes cleared fields, and previews all grid colos including empty rooms', async () => {
    class FakeStyle {
      private vars = new Map<string, string>();
      setProperty(k: string, v: string) {
        this.vars.set(k, v);
      }
      getPropertyValue(k: string): string {
        return this.vars.get(k) ?? '';
      }
    }

    class FakeEvent {
      type: string;
      bubbles: boolean;
      cancelable: boolean;
      defaultPrevented = false;
      stopped = false;
      target: unknown = null;
      srcElement: unknown = null;
      currentTarget: unknown = null;
      constructor(type: string, init?: { bubbles?: boolean; cancelable?: boolean }) {
        this.type = type;
        this.bubbles = init?.bubbles ?? false;
        this.cancelable = init?.cancelable ?? false;
      }
      preventDefault() {
        if (this.cancelable) this.defaultPrevented = true;
      }
      stopPropagation() {
        this.stopped = true;
      }
    }

    type Listener = (ev: FakeEvent) => void;

    class FakeNode {
      nodeType = 1;
      nodeName = 'DIV';
      tagName = 'DIV';
      namespaceURI = 'http://www.w3.org/1999/xhtml';
      parentNode: FakeElement | null = null;
      childNodes: FakeNode[] = [];
      ownerDocument: FakeDocument;
      private listeners = new Map<string, { fn: Listener; capture: boolean }[]>();

      constructor(doc: FakeDocument) {
        this.ownerDocument = doc;
      }
      get firstChild(): FakeNode | null {
        return this.childNodes[0] ?? null;
      }
      get nextSibling(): FakeNode | null {
        if (!this.parentNode) return null;
        const idx = this.parentNode.childNodes.indexOf(this);
        return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
      }
      appendChild<T extends FakeNode>(child: T): T {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = this as unknown as FakeElement;
        this.childNodes.push(child);
        return child;
      }
      insertBefore<T extends FakeNode>(child: T, refNode: FakeNode | null): T {
        if (!refNode) return this.appendChild(child);
        if (child.parentNode) child.parentNode.removeChild(child);
        const idx = this.childNodes.indexOf(refNode);
        if (idx < 0) return this.appendChild(child);
        child.parentNode = this as unknown as FakeElement;
        this.childNodes.splice(idx, 0, child);
        return child;
      }
      removeChild<T extends FakeNode>(child: T): T {
        const idx = this.childNodes.indexOf(child);
        if (idx >= 0) {
          this.childNodes.splice(idx, 1);
          child.parentNode = null;
        }
        return child;
      }
      addEventListener(type: string, fn: Listener, opts?: boolean | { capture?: boolean }) {
        const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
        const list = this.listeners.get(type) ?? [];
        list.push({ fn, capture });
        this.listeners.set(type, list);
      }
      removeEventListener(type: string, fn: Listener, opts?: boolean | { capture?: boolean }) {
        const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
        const list = this.listeners.get(type);
        if (!list) return;
        const idx = list.findIndex((l) => l.fn === fn && l.capture === capture);
        if (idx >= 0) list.splice(idx, 1);
      }
      dispatchEvent(ev: FakeEvent): boolean {
        if (!ev.target) ev.target = this;
        if (!ev.srcElement) ev.srcElement = this;
        const path: FakeNode[] = [];
        // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
        for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) path.push(cur);
        if (ev.bubbles && path[path.length - 1] !== this.ownerDocument) path.push(this.ownerDocument);
        for (let i = path.length - 1; i >= 0 && !ev.stopped; i -= 1) {
          const node = path[i]!;
          ev.currentTarget = node;
          for (const entry of [...(node.listeners.get(ev.type) ?? [])]) {
            if (entry.capture) entry.fn(ev);
          }
        }
        for (let i = 0; i < path.length && !ev.stopped; i += 1) {
          const node = path[i]!;
          ev.currentTarget = node;
          for (const entry of [...(node.listeners.get(ev.type) ?? [])]) {
            if (!entry.capture) entry.fn(ev);
          }
          if (!ev.bubbles) break;
        }
        return !ev.defaultPrevented;
      }
      get textContent(): string {
        return this.childNodes.map((c) => c.textContent).join('');
      }
      set textContent(v: string) {
        this.childNodes = [];
        if (v) this.appendChild(new FakeText(this.ownerDocument, v));
      }
    }

    class FakeText extends FakeNode {
      data: string;
      constructor(doc: FakeDocument, text: string) {
        super(doc);
        this.nodeType = 3;
        this.nodeName = '#text';
        this.tagName = '#text';
        this.data = text;
      }
      override get textContent(): string {
        return this.data;
      }
      override set textContent(v: string) {
        this.data = v;
      }
      get nodeValue(): string {
        return this.data;
      }
      set nodeValue(v: string) {
        this.data = v;
      }
    }

    class FakeElement extends FakeNode {
      attributes = new Map<string, string>();
      style = new FakeStyle();
      className = '';
      disabled = false;
      checked = false;
      selected = false;
      type = 'text';
      oninput: unknown = null;
      onchange: unknown = null;
      onclick: unknown = null;
      private _value = '';

      constructor(doc: FakeDocument, tag: string, ns?: string) {
        super(doc);
        const name = ns ? tag : tag.toUpperCase();
        this.nodeName = name;
        this.tagName = name;
        if (ns) this.namespaceURI = ns;
      }
      get value(): string {
        return this._value;
      }
      set value(v: string) {
        this._value = String(v);
      }
      setAttribute(k: string, v: string) {
        const s = String(v);
        this.attributes.set(k, s);
        if (k === 'class') this.className = s;
        if (k === 'type') this.type = s;
        if (k === 'value' && this.tagName !== 'OPTION') this._value = s;
        if (k === 'disabled') this.disabled = true;
      }
      removeAttribute(k: string) {
        this.attributes.delete(k);
        if (k === 'disabled') this.disabled = false;
      }
      getAttribute(k: string): string | null {
        return this.attributes.get(k) ?? null;
      }
      focus() {
        this.ownerDocument.activeElement = this;
        this.dispatchEvent(new FakeEvent('focusin', { bubbles: true }));
      }
      blur() {
        if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body;
        this.dispatchEvent(new FakeEvent('focusout', { bubbles: true }));
      }
      queryAll(pred: (el: FakeElement) => boolean, acc: FakeElement[] = []): FakeElement[] {
        for (const c of this.childNodes) {
          if (c instanceof FakeElement) {
            if (pred(c)) acc.push(c);
            c.queryAll(pred, acc);
          }
        }
        return acc;
      }
    }

    class FakeDocument extends FakeNode {
      body: FakeElement;
      documentElement: FakeElement;
      activeElement: FakeElement;
      defaultView: Record<string, unknown>;
      oninput: unknown = null;
      onclick: unknown = null;
      constructor(win: Record<string, unknown>) {
        super(null as unknown as FakeDocument);
        this.ownerDocument = this;
        this.nodeType = 9;
        this.nodeName = '#document';
        this.tagName = '#document';
        this.defaultView = win;
        this.documentElement = new FakeElement(this, 'html');
        this.body = new FakeElement(this, 'body');
        this.documentElement.appendChild(this.body);
        this.appendChild(this.documentElement);
        this.activeElement = this.body;
      }
      createElement(tag: string) {
        return new FakeElement(this, tag);
      }
      createElementNS(ns: string, tag: string) {
        return new FakeElement(this, tag, ns);
      }
      createTextNode(text: string) {
        return new FakeText(this, text);
      }
    }

    const serverRack = {
      ...newDesign('srv-rack-600', 'Server Rack', 'network-48ru-600', 'SRV'),
      placements: Array.from({ length: 4 }, (_, i) =>
        newPlacement(`srv-${i + 1}`, 'server-2u-2s', `SRV${i + 1}`, {
          kind: 'rack',
          position: 1 + i * 2,
          face: 'front',
        }),
      ),
    };
    const switchRack = {
      ...newDesign('sw-rack-600', 'Switch Rack', 'network-48ru-600', 'SW'),
      placements: [
        newPlacement('sw-1', 'switch-32x400g-qsfpdd', 'SW1', {
          kind: 'rack',
          position: 1,
          face: 'front',
        }),
      ],
    };
    const rackDesigns = [serverRack, switchRack];
    const designs: DesignLookup = (id) => rackDesigns.find((d) => d.id === id);
    const lib = new Library(SHIPPED_CATALOG, emptyProject());

    const acmeSource = [
      'topology: acme-pod',
      'version: 1',
      'dc:',
      '  id: hall-a',
      '  row_blocks: 1',
      '  rows_per_block: 2',
      '  tiles_per_row: 2',
      '  row_power_kw: 200',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 24',
      '    device_type: server-2u-2s',
      '    partitions:',
      '      - { key: su, count: 2 }',
      '    ports:',
      '      nic: eth1',
      '  t0:',
      '    role: tor',
      '    count: 2',
      '    device_type: switch-32x400g-qsfpdd',
      '    partitions:',
      '      - { key: su, count: 2 }',
      '    ports:',
      '      down: p{1-12}',
      'topo:',
      '  - name: server-t0',
      '    from: { group: server, key: "${su}", ports: nic }',
      '    to:   { group: t0,     key: "${su}", ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
      '    cable: dac-400g-qsfpdd',
    ].join('\n');
    const acmeTopo: Topology = {
      schema: TOPOLOGY_SCHEMA,
      id: 'acme-pod',
      name: 'acme-pod',
      source: acmeSource,
    };
    const acmeVirtual = parseVirtual(acmeSource);
    expect(acmeVirtual.problems).toEqual([]);

    const g = globalThis as Record<string, unknown>;
    const prevWin = g.window;
    const prevDoc = g.document;
    const prevAct = g.IS_REACT_ACT_ENVIRONMENT;

    const win: Record<string, unknown> = {
      Event: FakeEvent,
      HTMLElement: FakeElement,
      HTMLInputElement: FakeElement,
      HTMLIFrameElement: class {},
      Node: FakeNode,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    const doc = new FakeDocument(win);
    win.document = doc;
    g.window = win;
    g.document = doc;
    g.IS_REACT_ACT_ENVIRONMENT = true;

    const { createRoot } = await import('react-dom/client');
    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const root = createRoot(container as unknown as Element);

    let confirmedCommit: GeneratedLayoutCommit | undefined;
    const synthSpy = vi.spyOn(fromTopo, 'synthesizeDcLayoutFromTopo');

    try {
      act(() => {
        root.render(
          <GenerateLayoutDialog
            topo={acmeTopo}
            virtual={acmeVirtual}
            lib={lib}
            rackDesigns={rackDesigns}
            existingLayouts={[]}
            onCancel={() => {}}
            onConfirm={(c) => {
              confirmedCommit = c;
            }}
          />,
        );
      });

      // 1. When YAML `dc:` (`1 × 1` grid, `1 × 2 = 2` rows, `2` tiles/row) cannot fit 2 SUs (4 rows), initial mount synthesizes once,
      //    shows the blocking `needs 2 colos, the DC has 1 (1 × 1)` problem, and disables `Generate`.
      expect(synthSpy).toHaveBeenCalledTimes(1);

      const findInputByAria = (aria: string): FakeElement =>
        container.queryAll((el) => el.tagName === 'INPUT' && el.getAttribute('aria-label') === aria)[0]!;

      const coloRowsInput = findInputByAria('Dialog colo rows');
      const coloColumnsInput = findInputByAria('Dialog colo columns');
      const coloPowerKwInput = findInputByAria('Dialog colo power (kW)');
      const rowBlocksInput = findInputByAria('Dialog row blocks');
      const rowsPerBlockInput = findInputByAria('Dialog rows per block');
      const tilesPerRowInput = findInputByAria('Dialog tiles per row');
      const rowPowerKwInput = findInputByAria('Dialog row power (kW)');

      expect(coloRowsInput.getAttribute('placeholder')).toBe('1');
      expect(coloColumnsInput.getAttribute('placeholder')).toBe('1');
      expect(coloPowerKwInput.getAttribute('placeholder')).toBe('no limit');
      expect(coloRowsInput.value).toBe('');
      expect(coloColumnsInput.value).toBe('');
      expect(coloPowerKwInput.value).toBe('');

      for (const inp of [rowBlocksInput, rowsPerBlockInput, tilesPerRowInput, rowPowerKwInput]) {
        expect(inp.getAttribute('placeholder')).toBe('auto');
      }
      expect(rowBlocksInput.value).toBe('1');
      expect(rowsPerBlockInput.value).toBe('2');
      expect(tilesPerRowInput.value).toBe('2');
      expect(rowPowerKwInput.value).toBe('200');

      expect(container.textContent).toContain('needs 2 colos, the DC has 1 (1 × 1)');

      const findGenerateBtn = (): FakeElement =>
        container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Generate')[0]!;

      expect(findGenerateBtn().disabled).toBe(true);
      act(() => {
        findGenerateBtn().dispatchEvent(new FakeEvent('click', { bubbles: true, cancelable: true }));
      });
      expect(confirmedCommit).toBeUndefined();

      const setInputValue = (inp: FakeElement, next: string) => {
        const setter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!;
        act(() => {
          inp.focus();
          setter.call(inp, next);
          inp.dispatchEvent(new FakeEvent('input', { bubbles: true }));
        });
      };

      // 2. Setting `Colo rows = 1` alone (without `Colo columns`) shows `dc.colo_rows and dc.colo_columns go together` and stays disabled;
      //    completing `Colo columns = 2` enables `Generate` and places the 2 SUs across `C01` and `C02`.
      setInputValue(coloRowsInput, '1');
      expect(container.textContent).toContain('dc.colo_rows and dc.colo_columns go together');
      expect(findGenerateBtn().disabled).toBe(true);

      setInputValue(coloColumnsInput, '2');
      expect(findGenerateBtn().disabled).toBe(false);
      act(() => {
        findGenerateBtn().dispatchEvent(new FakeEvent('click', { bubbles: true, cancelable: true }));
      });
      expect(confirmedCommit).toBeDefined();
      expect(confirmedCommit!.layout.colos.map((c) => c.name)).toEqual(['C01', 'C02']);
      expect(floorWarnings(confirmedCommit!.layout)).toEqual([]);
      expect(computeDcMetrics(lib, designs, confirmedCommit!.layout).warnings).toEqual([]);
      const twoColoParsed = parseVirtual(confirmedCommit!.nextSource);
      expect(twoColoParsed.problems).toEqual([]);
      expect(twoColoParsed.dc).toEqual({
        id: 'hall-a',
        coloRows: 1,
        coloColumns: 2,
        rowBlocks: 1,
        rowsPerBlock: 2,
        tilesPerRow: 2,
        rowPowerKw: 200,
      });
      expect(formatDcSpecSummary(twoColoParsed.dc)).toBe('1 × 2 = 2 colos × 2 rows × 2 tiles · 400 kW per colo · 800 kW DC');

      // 3. Clearing `Colo rows`, `Colo columns`, `Row blocks`, and `Tiles / row` auto-sizes `1 × 1` to `2 rows · 8 tiles/row`
      //    and removes those keys from YAML `dc:`.
      confirmedCommit = undefined;
      setInputValue(coloRowsInput, '');
      setInputValue(coloColumnsInput, '');
      setInputValue(rowBlocksInput, '');
      setInputValue(tilesPerRowInput, '');

      expect(rowBlocksInput.value).toBe('');
      expect(tilesPerRowInput.value).toBe('');
      expect(findGenerateBtn().disabled).toBe(false);
      expect(container.textContent).toContain('2 rows · 8 tiles/row');

      act(() => {
        findGenerateBtn().dispatchEvent(new FakeEvent('click', { bubbles: true, cancelable: true }));
      });
      expect(confirmedCommit).toBeDefined();
      expect(confirmedCommit!.layout.colos[0]!.rows).toHaveLength(2);
      expect(confirmedCommit!.layout.colos[0]!.rows.every((r) => r.tileCount === 8)).toBe(true);
      const autoSizedParsed = parseVirtual(confirmedCommit!.nextSource);
      expect(autoSizedParsed.problems).toEqual([]);
      expect(autoSizedParsed.dc).toEqual({
        id: 'hall-a',
        rowsPerBlock: 2,
        rowPowerKw: 200,
      });

      // 4. Clearing `Rows / block` and `Row power (kW)` also auto-sizes synthesis while removing those keys from YAML `dc:`.
      confirmedCommit = undefined;
      setInputValue(rowsPerBlockInput, '');
      setInputValue(rowPowerKwInput, '');
      act(() => {
        findGenerateBtn().dispatchEvent(new FakeEvent('click', { bubbles: true, cancelable: true }));
      });
      expect(confirmedCommit).toBeDefined();
      expect(confirmedCommit!.synthesis.effectiveDcSpec.rowPowerKw).toBe(400);
      expect(confirmedCommit!.synthesis.effectiveDcSpec.tilesPerRow).toBe(8);
      const allClearedParsed = parseVirtual(confirmedCommit!.nextSource);
      expect(allClearedParsed.problems).toEqual([]);
      expect(allClearedParsed.dc).toEqual({
        id: 'hall-a',
      });

      // 4b. Setting `Colo rows = 1`, `Colo columns = 3`, and `Colo power (kW) = 25` previews all 3 colos (including empty `C03`)
      //     and writes `dc` keys back in canonical order (`id, colo_rows, colo_columns, colo_power_kw, ...`).
      confirmedCommit = undefined;
      setInputValue(coloRowsInput, '1');
      setInputValue(coloColumnsInput, '3');
      setInputValue(coloPowerKwInput, '25');
      setInputValue(rowBlocksInput, '1');
      setInputValue(rowsPerBlockInput, '2');
      setInputValue(tilesPerRowInput, '4');
      setInputValue(rowPowerKwInput, '200');

      const previewTable = container.queryAll(
        (el) => el.tagName === 'TABLE' && el.getAttribute('aria-label') === 'Per-colo layout preview',
      )[0]!;
      expect(previewTable).toBeDefined();
      expect(previewTable.textContent).toContain('C01');
      expect(previewTable.textContent).toContain('C02');
      expect(previewTable.textContent).toContain('C03');
      expect(previewTable.textContent).toContain('0 / 25 kW');
      expect(previewTable.textContent).toContain('Total (3 colos)');

      act(() => {
        findGenerateBtn().dispatchEvent(new FakeEvent('click', { bubbles: true, cancelable: true }));
      });
      expect(confirmedCommit).toBeDefined();
      expect(confirmedCommit!.layout.colos.map((c) => c.name)).toEqual(['C01', 'C02', 'C03']);
      expect(confirmedCommit!.layout.colos[2]!.rows).toHaveLength(2);
      expect(confirmedCommit!.synthesis.coloSummaries[2]!.rackCount).toBe(0);
      const multiColoParsed = parseVirtual(confirmedCommit!.nextSource);
      expect(multiColoParsed.problems).toEqual([]);
      expect(Object.keys(topoDoc(confirmedCommit!.nextSource).dc as Record<string, unknown>)).toEqual([
        'id',
        'colo_rows',
        'colo_columns',
        'colo_power_kw',
        'row_blocks',
        'rows_per_block',
        'tiles_per_row',
        'row_power_kw',
      ]);
      expect(multiColoParsed.dc).toEqual({
        id: 'hall-a',
        coloRows: 1,
        coloColumns: 3,
        coloPowerKw: 25,
        rowBlocks: 1,
        rowsPerBlock: 2,
        tilesPerRow: 4,
        rowPowerKw: 200,
      });
    } finally {
      synthSpy.mockRestore();
      act(() => {
        root.unmount();
      });
      g.window = prevWin;
      g.document = prevDoc;
      g.IS_REACT_ACT_ENVIRONMENT = prevAct;
    }

    // 5. `tiles_per_row` insufficient capacity (wide 2-tile rack on `tiles_per_row: 1`) returns a blocking problem without expanding rows/tiles.
    const wideServerRack = {
      ...newDesign('wide-srv-800', 'Wide 800mm Server Rack', 'server-48ru-800', 'WSRV'),
      placements: [
        newPlacement('wsrv-1', 'server-2u-2s', 'WSRV1', { kind: 'rack', position: 1, face: 'front' }),
      ],
    };
    const wideDesigns = [wideServerRack];
    const narrowHallSource = [
      'topology: narrow-hall',
      'version: 1',
      'dc:',
      '  id: narrow-a',
      '  row_blocks: 1',
      '  rows_per_block: 2',
      '  tiles_per_row: 1',
      '  row_power_kw: 200',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 2',
      '    device_type: server-2u-2s',
      '    ports:',
      '      nic: eth1',
      'topo: []',
    ].join('\n');
    const narrowTopo: Topology = {
      schema: TOPOLOGY_SCHEMA,
      id: 'narrow-hall',
      name: 'narrow-hall',
      source: narrowHallSource,
    };
    const narrowVirtual = parseVirtual(narrowHallSource);
    const wideCommit = buildGeneratedLayoutCommit({
      topo: narrowTopo,
      virtual: narrowVirtual,
      lib,
      rackDesigns: wideDesigns,
      existingLayouts: [],
      layoutName: 'narrow-hall',
    });
    expect(wideCommit.synthesis.problems.some((p) => p.includes('exceeding tiles_per_row (1)'))).toBe(true);
    expect(wideCommit.layout.colos).toEqual([]);
    expect(wideCommit.layout.assignments).toEqual([]);
    expect(wideCommit.nextSource).toBe(narrowHallSource);
  });

  it('honors group row_position (center vs ends) in GenerateLayoutDialog and buildGeneratedLayoutCommit', () => {
    const srvRack = {
      ...newDesign('srv-600', 'Server Rack', 'network-48ru-600', 'SRV'),
      placements: Array.from({ length: 16 }, (_, i) =>
        newPlacement(`s${i + 1}`, 'server-2u-2s', `SRV${i + 1}`, { kind: 'rack', position: 1 + i * 2, face: 'front' }),
      ),
    };
    const torRack = {
      ...newDesign('tor-600', 'ToR Rack', 'network-48ru-600', 'TOR'),
      placements: Array.from({ length: 4 }, (_, i) =>
        newPlacement(`t${i + 1}`, 'switch-64x800g-osfp', `TOR${i + 1}`, { kind: 'rack', position: 1 + i * 3, face: 'front' }),
      ),
    };
    const rackDesigns = [srvRack, torRack];
    const designs: DesignLookup = (id) => rackDesigns.find((d) => d.id === id);
    const lib = new Library(SHIPPED_CATALOG, emptyProject());

    const makeSource = (rowPosLine: string) =>
      [
        'topology: stamp-row-pos',
        'version: 1',
        'dc:',
        '  id: hall-rp',
        '  row_blocks: 2',
        '  rows_per_block: 2',
        '  tiles_per_row: 6',
        '  row_power_kw: 400',
        'device_set_groups:',
        '  server:',
        '    role: server',
        '    count: 256',
        '    device_type: server-2u-2s',
        '    rack_design: srv-600',
        '    partitions:',
        '      - { key: su, count: 4 }',
        '    ports:',
        '      nic: p{1-8}',
        '  t0:',
        '    role: tor',
        '    count: 32',
        '    device_type: switch-64x800g-osfp',
        '    rack_design: tor-600',
        ...(rowPosLine ? [`    ${rowPosLine}`] : []),
        '    partitions:',
        '      - { key: su, count: 4 }',
        '    ports:',
        '      down: osfp{1-64}',
        'topo:',
        '  - name: srv-t0',
        '    from: { group: server, key: "${su}", ports: nic }',
        '    to:   { group: t0,     key: "${su}", ports: down }',
        '    pattern: { type: mesh, per_pair: 1 }',
      ].join('\n');

    // 1. Default (`center`): each 6-tile SU row places 2 × TOR contiguously at middle tiles `[2, 3]` (1-based `[3, 4]`).
    const srcCenter = makeSource('');
    const virtCenter = parseVirtual(srcCenter);
    const commitCenter = buildGeneratedLayoutCommit({
      topo: { name: 'Stamp Center', source: srcCenter },
      virtual: virtCenter,
      lib,
      rackDesigns,
      existingLayouts: [],
      layoutName: 'Stamp Center',
    });
    expect(parseVirtual(commitCenter.nextSource).problems).toEqual([]);
    expect(computeDcMetrics(lib, designs, commitCenter.layout).warnings).toEqual([]);
    for (const row of commitCenter.layout.colos[0]!.rows) {
      const seq = commitCenter.layout.assignments
        .filter((a) => a.rowId === row.id)
        .sort((a, b) => a.startTile - b.startTile)
        .map((a) => a.designId);
      expect(seq).toEqual(['srv-600', 'srv-600', 'tor-600', 'tor-600', 'srv-600', 'srv-600']);
    }

    // 2. `row_position: ends`: each 6-tile SU row splits 2 × TOR symmetrically to `[0]` and `[5]` (1-based `[1]` and `[6]`).
    const srcEnds = makeSource('row_position: ends');
    const virtEnds = parseVirtual(srcEnds);
    const dialogEndsHtml = renderToStaticMarkup(
      <GenerateLayoutDialog
        topo={{ id: 't-ends', name: 'Stamp Ends', source: srcEnds }}
        virtual={virtEnds}
        lib={lib}
        rackDesigns={rackDesigns}
        existingLayouts={[]}
        onCancel={() => {}}
        onConfirm={() => {}}
      />,
    );
    expect(dialogEndsHtml).toContain('<div class="stat-label">Total racks</div><div class="stat-value">24</div>');

    const commitEnds = buildGeneratedLayoutCommit({
      topo: { name: 'Stamp Ends', source: srcEnds },
      virtual: virtEnds,
      lib,
      rackDesigns,
      existingLayouts: [],
      layoutName: 'Stamp Ends',
    });
    expect(commitEnds.nextSource).toContain('row_position: ends');
    expect(parseVirtual(commitEnds.nextSource).problems).toEqual([]);
    expect(computeDcMetrics(lib, designs, commitEnds.layout).warnings).toEqual([]);
    for (const row of commitEnds.layout.colos[0]!.rows) {
      const seq = commitEnds.layout.assignments
        .filter((a) => a.rowId === row.id)
        .sort((a, b) => a.startTile - b.startTile)
        .map((a) => a.designId);
      expect(seq).toEqual(['tor-600', 'srv-600', 'srv-600', 'srv-600', 'srv-600', 'tor-600']);
    }
    expect(commitEnds.synthesis.averageCableLengthM).toBeGreaterThan(commitCenter.synthesis.averageCableLengthM);
  });

  it('previews exact Cross-rack cables, Avg cable length, and partial-row centering in GenerateLayoutDialog for intra-group rings and multi-slice round-robin', () => {
    const switchRack = {
      ...newDesign('switch-rack', 'Switch Rack', 'network-48ru-600', 'SWR'),
      placements: [newPlacement('sw-1', 'switch-32x800g-osfp', 'SW-1', { kind: 'rack', position: 24, face: 'front' })],
    };
    const dualSwitchRack = {
      ...newDesign('dual-switch-rack', 'Dual Switch Rack', 'network-48ru-600', 'DSW'),
      placements: [
        newPlacement('sw-1', 'switch-32x800g-osfp', 'SW-1', { kind: 'rack', position: 20, face: 'front' }),
        newPlacement('sw-2', 'switch-32x800g-osfp', 'SW-2', { kind: 'rack', position: 24, face: 'front' }),
      ],
    };
    const rackDesigns = [switchRack, dualSwitchRack];
    const lib = new Library(SHIPPED_CATALOG, emptyProject());

    // 1. `acme-torus-ring`: Topo BOM bills 32 MPO-12 cables across 8 single-switch racks (`16 × 2`);
    //    `GenerateLayoutDialog` Preview displays `Cross-rack cables = 32`, non-zero `Avg cable length`, and centers `R02-03..04`.
    const ringYaml = [
      'topology: acme-torus-ring',
      'version: 1',
      'dc:',
      '  tiles_per_row: 6',
      'device_set_groups:',
      '  ring:',
      '    role: switch',
      '    count: 8',
      '    device_type: switch-32x800g-osfp',
      '    rack_design: switch-rack',
      '    ports:',
      '      peer:',
      '        ports: osfp{1-4}',
      '        optic: osfp-800g-2xdr4-ihs',
      'topo:',
      '  - name: ring-links',
      '    from: { group: ring, ports: peer }',
      '    to:   { group: ring, ports: peer }',
      '    pattern: { type: round-robin, per_pair: 2 }',
      '    cable: mpo12-smf',
    ].join('\n');

    const ringVirt = parseVirtual(ringYaml);
    expect(ringVirt.problems).toEqual([]);
    const ringBom = estimateTopoBom(lib, ringVirt, {});
    expect(ringBom.links).toBe(16);
    expect(ringBom.cableBom[0]?.qty).toBe(32);

    const ringDialogHtml = renderToStaticMarkup(
      <GenerateLayoutDialog
        topo={{ id: 'topo-ring', name: 'acme-torus-ring', source: ringYaml }}
        virtual={ringVirt}
        lib={lib}
        rackDesigns={rackDesigns}
        existingLayouts={[]}
        onCancel={() => {}}
        onConfirm={() => {}}
      />,
    );
    expect(ringDialogHtml).toContain('<div class="stat-label">Total racks</div><div class="stat-value">8</div>');
    expect(ringDialogHtml).toContain('<div class="stat-label">Cross-rack cables</div><div class="stat-value">32</div>');
    expect(ringDialogHtml).not.toContain('<div class="stat-label">Avg cable length</div><div class="stat-value">0.0 m</div>');

    const ringCommit = buildGeneratedLayoutCommit({
      topo: { name: 'acme-torus-ring', source: ringYaml },
      virtual: ringVirt,
      lib,
      rackDesigns,
      existingLayouts: [],
      layoutName: 'acme-torus-ring',
    });
    expect(
      ringCommit.layout.assignments
        .filter((a) => a.rowId === 'row-2')
        .sort((a, b) => a.startTile - b.startTile)
        .map((a) => a.label),
    ).toEqual(['C01-R02-03', 'C01-R02-04']);

    // 2. `acme-plane-rr`: `expandTopoConnections` pairs `t1-k <-> t2-k` (`k = 1..4`) inside 4 co-located `Dual Switch Rack`s;
    //    `GenerateLayoutDialog` Preview displays `Cross-rack cables = 0` and `Avg cable length = 0.0 m`.
    const planeRrYaml = [
      'topology: acme-plane-rr',
      'version: 1',
      'device_set_groups:',
      '  t1:',
      '    role: leaf',
      '    count: 4',
      '    device_type: switch-32x800g-osfp',
      '    rack_design: dual-switch-rack',
      '    partitions:',
      '      - { key: plane, count: 2 }',
      '    ports:',
      '      up: osfp{1-2}',
      '  t2:',
      '    role: spine',
      '    count: 4',
      '    device_type: switch-32x800g-osfp',
      '    rack_design: dual-switch-rack',
      '    ports:',
      '      down: osfp{1-2}',
      'topo:',
      '  - name: t1-t2',
      '    from: { group: t1, key: "${plane}", ports: up }',
      '    to:   { group: t2, ports: down }',
      '    pattern: { type: round-robin, per_pair: 1 }',
      '    cable: dac-800g',
    ].join('\n');

    const planeRrVirt = parseVirtual(planeRrYaml);
    expect(planeRrVirt.problems).toEqual([]);
    const conns = expandTopoConnections(lib, planeRrVirt);
    expect(conns.map((c) => `${c.fromDeviceId}<->${c.toDeviceId}`)).toEqual([
      't1-1<->t2-1',
      't1-2<->t2-2',
      't1-3<->t2-3',
      't1-4<->t2-4',
    ]);

    const planeRrDialogHtml = renderToStaticMarkup(
      <GenerateLayoutDialog
        topo={{ id: 'topo-plane-rr', name: 'acme-plane-rr', source: planeRrYaml }}
        virtual={planeRrVirt}
        lib={lib}
        rackDesigns={rackDesigns}
        existingLayouts={[]}
        onCancel={() => {}}
        onConfirm={() => {}}
      />,
    );
    expect(planeRrDialogHtml).toContain('<div class="stat-label">Total racks</div><div class="stat-value">4</div>');
    expect(planeRrDialogHtml).toContain('<div class="stat-label">Cross-rack cables</div><div class="stat-value">0</div>');
    expect(planeRrDialogHtml).toContain('<div class="stat-label">Avg cable length</div><div class="stat-value">0.0 m</div>');
  });

  it('keeps omitted YAML dc: fields blank (auto) in GenerateLayoutDialog so multi-colo splits auto-size per-colo rows and write back only present or user-set dc: keys', async () => {
    class FakeStyle {
      private vars = new Map<string, string>();
      setProperty(k: string, v: string) {
        this.vars.set(k, v);
      }
      getPropertyValue(k: string): string {
        return this.vars.get(k) ?? '';
      }
    }

    class FakeEvent {
      type: string;
      bubbles: boolean;
      cancelable: boolean;
      defaultPrevented = false;
      stopped = false;
      target: unknown = null;
      srcElement: unknown = null;
      currentTarget: unknown = null;
      constructor(type: string, init?: { bubbles?: boolean; cancelable?: boolean }) {
        this.type = type;
        this.bubbles = init?.bubbles ?? false;
        this.cancelable = init?.cancelable ?? false;
      }
      preventDefault() {
        if (this.cancelable) this.defaultPrevented = true;
      }
      stopPropagation() {
        this.stopped = true;
      }
    }

    type Listener = (ev: FakeEvent) => void;

    class FakeNode {
      nodeType = 1;
      nodeName = 'DIV';
      tagName = 'DIV';
      namespaceURI = 'http://www.w3.org/1999/xhtml';
      parentNode: FakeElement | null = null;
      childNodes: FakeNode[] = [];
      ownerDocument: FakeDocument;
      private listeners = new Map<string, { fn: Listener; capture: boolean }[]>();

      constructor(doc: FakeDocument) {
        this.ownerDocument = doc;
      }
      get firstChild(): FakeNode | null {
        return this.childNodes[0] ?? null;
      }
      get nextSibling(): FakeNode | null {
        if (!this.parentNode) return null;
        const idx = this.parentNode.childNodes.indexOf(this);
        return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
      }
      appendChild<T extends FakeNode>(child: T): T {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = this as unknown as FakeElement;
        this.childNodes.push(child);
        return child;
      }
      insertBefore<T extends FakeNode>(child: T, refNode: FakeNode | null): T {
        if (!refNode) return this.appendChild(child);
        if (child.parentNode) child.parentNode.removeChild(child);
        const idx = this.childNodes.indexOf(refNode);
        if (idx < 0) return this.appendChild(child);
        child.parentNode = this as unknown as FakeElement;
        this.childNodes.splice(idx, 0, child);
        return child;
      }
      removeChild<T extends FakeNode>(child: T): T {
        const idx = this.childNodes.indexOf(child);
        if (idx >= 0) {
          this.childNodes.splice(idx, 1);
          child.parentNode = null;
        }
        return child;
      }
      addEventListener(type: string, fn: Listener, opts?: boolean | { capture?: boolean }) {
        const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
        const list = this.listeners.get(type) ?? [];
        list.push({ fn, capture });
        this.listeners.set(type, list);
      }
      removeEventListener(type: string, fn: Listener, opts?: boolean | { capture?: boolean }) {
        const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
        const list = this.listeners.get(type);
        if (!list) return;
        const idx = list.findIndex((l) => l.fn === fn && l.capture === capture);
        if (idx >= 0) list.splice(idx, 1);
      }
      dispatchEvent(ev: FakeEvent): boolean {
        if (!ev.target) ev.target = this;
        if (!ev.srcElement) ev.srcElement = this;
        const path: FakeNode[] = [];
        // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
        for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) path.push(cur);
        if (ev.bubbles && path[path.length - 1] !== this.ownerDocument) path.push(this.ownerDocument);
        for (let i = path.length - 1; i >= 0 && !ev.stopped; i -= 1) {
          const node = path[i]!;
          ev.currentTarget = node;
          for (const entry of [...(node.listeners.get(ev.type) ?? [])]) {
            if (entry.capture) entry.fn(ev);
          }
        }
        for (let i = 0; i < path.length && !ev.stopped; i += 1) {
          const node = path[i]!;
          ev.currentTarget = node;
          for (const entry of [...(node.listeners.get(ev.type) ?? [])]) {
            if (!entry.capture) entry.fn(ev);
          }
          if (!ev.bubbles) break;
        }
        return !ev.defaultPrevented;
      }
      get textContent(): string {
        return this.childNodes.map((c) => c.textContent).join('');
      }
      set textContent(v: string) {
        this.childNodes = [];
        if (v) this.appendChild(new FakeText(this.ownerDocument, v));
      }
    }

    class FakeText extends FakeNode {
      data: string;
      constructor(doc: FakeDocument, text: string) {
        super(doc);
        this.nodeType = 3;
        this.nodeName = '#text';
        this.tagName = '#text';
        this.data = text;
      }
      override get textContent(): string {
        return this.data;
      }
      override set textContent(v: string) {
        this.data = v;
      }
      get nodeValue(): string {
        return this.data;
      }
      set nodeValue(v: string) {
        this.data = v;
      }
    }

    class FakeElement extends FakeNode {
      attributes = new Map<string, string>();
      style = new FakeStyle();
      className = '';
      disabled = false;
      checked = false;
      selected = false;
      type = 'text';
      oninput: unknown = null;
      onchange: unknown = null;
      onclick: unknown = null;
      private _value = '';

      constructor(doc: FakeDocument, tag: string, ns?: string) {
        super(doc);
        const name = ns ? tag : tag.toUpperCase();
        this.nodeName = name;
        this.tagName = name;
        if (ns) this.namespaceURI = ns;
      }
      get value(): string {
        return this._value;
      }
      set value(v: string) {
        this._value = String(v);
      }
      setAttribute(k: string, v: string) {
        const s = String(v);
        this.attributes.set(k, s);
        if (k === 'class') this.className = s;
        if (k === 'type') this.type = s;
        if (k === 'value' && this.tagName !== 'OPTION') this._value = s;
        if (k === 'disabled') this.disabled = true;
      }
      removeAttribute(k: string) {
        this.attributes.delete(k);
        if (k === 'disabled') this.disabled = false;
      }
      getAttribute(k: string): string | null {
        return this.attributes.get(k) ?? null;
      }
      focus() {
        this.ownerDocument.activeElement = this;
        this.dispatchEvent(new FakeEvent('focusin', { bubbles: true }));
      }
      blur() {
        if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body;
        this.dispatchEvent(new FakeEvent('focusout', { bubbles: true }));
      }
      queryAll(pred: (el: FakeElement) => boolean, acc: FakeElement[] = []): FakeElement[] {
        for (const c of this.childNodes) {
          if (c instanceof FakeElement) {
            if (pred(c)) acc.push(c);
            c.queryAll(pred, acc);
          }
        }
        return acc;
      }
    }

    class FakeDocument extends FakeNode {
      body: FakeElement;
      documentElement: FakeElement;
      activeElement: FakeElement;
      defaultView: Record<string, unknown>;
      oninput: unknown = null;
      onclick: unknown = null;
      constructor(win: Record<string, unknown>) {
        super(null as unknown as FakeDocument);
        this.ownerDocument = this;
        this.nodeType = 9;
        this.nodeName = '#document';
        this.tagName = '#document';
        this.defaultView = win;
        this.documentElement = new FakeElement(this, 'html');
        this.body = new FakeElement(this, 'body');
        this.documentElement.appendChild(this.body);
        this.appendChild(this.documentElement);
        this.activeElement = this.body;
      }
      createElement(tag: string) {
        return new FakeElement(this, tag);
      }
      createElementNS(ns: string, tag: string) {
        return new FakeElement(this, tag, ns);
      }
      createTextNode(text: string) {
        return new FakeText(this, text);
      }
    }

    const acmeSwitchRack = {
      ...newDesign('acme-switch-rack', 'Acme Switch Rack', 'network-42ru-600', 'ASR'),
      placements: [
        newPlacement('sw-1', 'switch-64x800g-osfp', 'SW1', {
          kind: 'rack',
          position: 1,
          face: 'front',
        }),
      ],
    };
    const rackDesigns = [acmeSwitchRack];
    const designs: DesignLookup = (id) => rackDesigns.find((d) => d.id === id);
    const lib = new Library(SHIPPED_CATALOG, emptyProject());

    const fabricSource = [
      'topology: acme-16su-fabric',
      'version: 1',
      'device_set_groups:',
      '  t0:',
      '    role: tor',
      '    count: 320',
      '    device_type: switch-64x800g-osfp',
      '    partitions:',
      '      - { key: su, count: 16 }',
      '    ports:',
      '      up: "osfp{1-4}"',
      '  t1:',
      '    role: spine',
      '    count: 64',
      '    device_type: switch-64x800g-osfp',
      '    partitions:',
      '      - { key: su, count: 16 }',
      '    ports:',
      '      down: "osfp{1-20}"',
      'topo:',
      '  - name: t0-t1',
      '    from: { group: t0, key: "${su}", ports: up }',
      '    to: { group: t1, key: "${su}", ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
    ].join('\n');
    const fabricTopo: Topology = {
      schema: TOPOLOGY_SCHEMA,
      id: 'acme-16su-fabric',
      name: 'acme-16su-fabric',
      source: fabricSource,
    };
    const fabricVirtual = parseVirtual(fabricSource);
    expect(fabricVirtual.problems).toEqual([]);
    expect(fabricVirtual.dc).toBeUndefined();

    const g = globalThis as Record<string, unknown>;
    const prevWin = g.window;
    const prevDoc = g.document;
    const prevAct = g.IS_REACT_ACT_ENVIRONMENT;

    const win: Record<string, unknown> = {
      Event: FakeEvent,
      HTMLElement: FakeElement,
      HTMLInputElement: FakeElement,
      HTMLIFrameElement: class {},
      Node: FakeNode,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    const doc = new FakeDocument(win);
    win.document = doc;
    g.window = win;
    g.document = doc;
    g.IS_REACT_ACT_ENVIRONMENT = true;

    const { createRoot } = await import('react-dom/client');
    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const root = createRoot(container as unknown as Element);

    let confirmedCommit: GeneratedLayoutCommit | undefined;
    const synthSpy = vi.spyOn(fromTopo, 'synthesizeDcLayoutFromTopo');

    try {
      act(() => {
        root.render(
          <GenerateLayoutDialog
            topo={fabricTopo}
            virtual={fabricVirtual}
            lib={lib}
            rackDesigns={rackDesigns}
            existingLayouts={[]}
            onCancel={() => {}}
            onConfirm={(c) => {
              confirmedCommit = c;
            }}
          />,
        );
      });

      // 1. Omitted YAML `dc:` fields open blank (`""`) rather than pre-filling single-colo auto-derived defaults,
      //    and initial mount still synthesizes only once.
      expect(synthSpy).toHaveBeenCalledTimes(1);

      const findInputByAria = (aria: string): FakeElement =>
        container.queryAll((el) => el.tagName === 'INPUT' && el.getAttribute('aria-label') === aria)[0]!;

      const coloRowsInput = findInputByAria('Dialog colo rows');
      const coloColumnsInput = findInputByAria('Dialog colo columns');
      const coloPowerKwInput = findInputByAria('Dialog colo power (kW)');
      const rowBlocksInput = findInputByAria('Dialog row blocks');
      const rowsPerBlockInput = findInputByAria('Dialog rows per block');
      const tilesPerRowInput = findInputByAria('Dialog tiles per row');
      const rowPowerKwInput = findInputByAria('Dialog row power (kW)');

      expect(coloRowsInput.value).toBe('');
      expect(coloColumnsInput.value).toBe('');
      expect(coloPowerKwInput.value).toBe('');
      expect(rowBlocksInput.value).toBe('');
      expect(rowsPerBlockInput.value).toBe('');
      expect(tilesPerRowInput.value).toBe('');
      expect(rowPowerKwInput.value).toBe('');
      expect(container.textContent).toContain('45.6 × 18.4 m (16 rows · 24 tiles/row)');

      const findGenerateBtn = (): FakeElement =>
        container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Generate')[0]!;

      // 2. Generating directly with all DC floorplan fields blank leaves `dc:` omitted in YAML.
      act(() => {
        findGenerateBtn().dispatchEvent(new FakeEvent('click', { bubbles: true, cancelable: true }));
      });
      expect(confirmedCommit).toBeDefined();
      expect(confirmedCommit!.layout.colos).toHaveLength(1);
      expect(confirmedCommit!.layout.colos[0]!.rows).toHaveLength(16);
      expect(topoDoc(confirmedCommit!.nextSource).dc).toBeUndefined();
      expect(parseVirtual(confirmedCommit!.nextSource).problems).toEqual([]);

      // 3. Setting `Colo power (kW)` to `500` on the default `1 × 1` grid blocks with `needs 2 colos, the DC has 1 (1 × 1)`;
      //    setting `Colo rows = 1`, `Colo columns = 2` auto-sizes per-colo rows to 13 (`2 colos × 38.4 × 18.4 m`)
      //    and writes back `colo_rows: 1, colo_columns: 2, colo_power_kw: 500` while keeping row fields unset (auto).
      const setInputValue = (inp: FakeElement, next: string) => {
        const setter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!;
        act(() => {
          inp.focus();
          setter.call(inp, next);
          inp.dispatchEvent(new FakeEvent('input', { bubbles: true }));
        });
      };

      confirmedCommit = undefined;
      setInputValue(coloPowerKwInput, '500');
      expect(container.textContent).toContain('needs 2 colos, the DC has 1 (1 × 1)');
      expect(findGenerateBtn().disabled).toBe(true);

      setInputValue(coloRowsInput, '1');
      setInputValue(coloColumnsInput, '2');
      expect(findGenerateBtn().disabled).toBe(false);
      expect(container.textContent).toContain('2 colos × 38.4 × 18.4 m (13 rows · 24 tiles/row)');
      expect(container.textContent).not.toContain('2 colos × 45.6 × 18.4 m (16 rows · 24 tiles/row)');

      act(() => {
        findGenerateBtn().dispatchEvent(new FakeEvent('click', { bubbles: true, cancelable: true }));
      });
      expect(confirmedCommit).toBeDefined();
      expect(confirmedCommit!.layout.colos.map((c) => c.name)).toEqual(['C01', 'C02']);
      expect(confirmedCommit!.layout.colos.map((c) => c.rows.length)).toEqual([13, 13]);
      expect(confirmedCommit!.synthesis.coloSummaries.map((s) => ({
        name: s.name,
        tilesUsed: s.tilesUsed,
        totalTiles: s.totalTiles,
        emptyRows: s.emptyRows,
      }))).toEqual([
        { name: 'C01', tilesUsed: 312, totalTiles: 312, emptyRows: 0 },
        { name: 'C02', tilesUsed: 72, totalTiles: 312, emptyRows: 10 },
      ]);
      expect(floorWarnings(confirmedCommit!.layout)).toEqual([]);
      expect(computeDcMetrics(lib, designs, confirmedCommit!.layout).warnings).toEqual([]);

      const splitParsed = parseVirtual(confirmedCommit!.nextSource);
      expect(splitParsed.problems).toEqual([]);
      expect(topoDoc(confirmedCommit!.nextSource).dc).toEqual({
        colo_rows: 1,
        colo_columns: 2,
        colo_power_kw: 500,
      });

      // 4. Partial YAML `dc:` (`id` + `tiles_per_row`) pre-fills only `Tiles / row`, leaves unset row fields blank,
      //    auto-sizes per-colo rows when `2 × 2` (`4` colos) is entered, and writes back only present + user-set keys.
      const partialSource = `dc:\n  id: dc-east\n  tiles_per_row: 24\n${fabricSource}`;
      const partialTopo: Topology = { ...fabricTopo, id: 'partial-dc', source: partialSource };
      const partialVirtual = parseVirtual(partialSource);
      expect(partialVirtual.problems).toEqual([]);

      confirmedCommit = undefined;
      act(() => {
        root.render(
          <GenerateLayoutDialog
            key="partial-dc"
            topo={partialTopo}
            virtual={partialVirtual}
            lib={lib}
            rackDesigns={rackDesigns}
            existingLayouts={[]}
            onCancel={() => {}}
            onConfirm={(c) => {
              confirmedCommit = c;
            }}
          />,
        );
      });

      expect(findInputByAria('Dialog colo rows').value).toBe('');
      expect(findInputByAria('Dialog colo columns').value).toBe('');
      expect(findInputByAria('Dialog colo power (kW)').value).toBe('');
      expect(findInputByAria('Dialog row blocks').value).toBe('');
      expect(findInputByAria('Dialog rows per block').value).toBe('');
      expect(findInputByAria('Dialog tiles per row').value).toBe('24');
      expect(findInputByAria('Dialog row power (kW)').value).toBe('');

      setInputValue(findInputByAria('Dialog colo rows'), '2');
      setInputValue(findInputByAria('Dialog colo columns'), '2');
      expect(container.textContent).toContain('4 colos × 16.8 × 18.4 m (4 rows · 24 tiles/row)');

      act(() => {
        findGenerateBtn().dispatchEvent(new FakeEvent('click', { bubbles: true, cancelable: true }));
      });
      expect(confirmedCommit).toBeDefined();
      expect(confirmedCommit!.synthesis.coloSummaries.every((s) => s.emptyRows === 0)).toBe(true);
      expect(topoDoc(confirmedCommit!.nextSource).dc).toEqual({
        id: 'dc-east',
        colo_rows: 2,
        colo_columns: 2,
        tiles_per_row: 24,
      });
    } finally {
      synthSpy.mockRestore();
      act(() => {
        root.unmount();
      });
      g.window = prevWin;
      g.document = prevDoc;
      g.IS_REACT_ACT_ENVIRONMENT = prevAct;
    }
  });

  it('renders dedicated ToR and Spine rack plans without Shared badge in GenerateLayoutDialog when t1 role does not substring-match Spine', () => {
    const srvRack = {
      ...newDesign('acme-server-rack', 'Acme Server Rack', 'mgx-48ru', 'SRV'),
      placements: Array.from({ length: 8 }, (_, i) =>
        newPlacement(`gpu${i + 1}`, 'gpu-tray-1ru-lc-4x800g', `GPU${i + 1}`, { kind: 'rack', position: i + 1, face: 'front' }),
      ),
    };
    const torRack = {
      ...newDesign('acme-tor-rack', 'Acme ToR Rack', 'network-42ru-600', 'TOR'),
      placements: Array.from({ length: 4 }, (_, i) =>
        newPlacement(`tor${i + 1}`, 'switch-64x800g-osfp', `TOR${i + 1}`, { kind: 'rack', position: 1 + i * 2, face: 'front' }),
      ),
    };
    const spineRack = {
      ...newDesign('acme-spine-rack', 'Acme Spine Rack', 'network-42ru-600', 'SPN'),
      placements: Array.from({ length: 2 }, (_, i) =>
        newPlacement(`spn${i + 1}`, 'switch-64x800g-osfp', `SPN${i + 1}`, { kind: 'rack', position: 1 + i * 2, face: 'front' }),
      ),
    };

    const source = [
      'topology: clos-pod',
      'version: 1',
      'dc:',
      '  colo_rows: 1',
      '  colo_columns: 2',
      '  colo_power_kw: 120',
      'device_set_groups:',
      '  server:',
      '    role: server',
      '    count: 32',
      '    device_type: gpu-tray-1ru-lc-4x800g',
      '    partitions:',
      '      - { key: su, count: 4 }',
      '    ports:',
      '      nic: be{1-4}',
      '  t0:',
      '    role: tor',
      '    count: 16',
      '    device_type: switch-64x800g-osfp',
      '    partitions:',
      '      - { key: su, count: 4 }',
      '    ports:',
      '      down: osfp{1-8}',
      '      up: { ports: "osfp{9-12}", optic: osfp-800g-dr8-ihs }',
      '  t1:',
      '    role: leaf',
      '    count: 4',
      '    device_type: switch-64x800g-osfp',
      '    ports:',
      '      down: { ports: "osfp{1-16}", optic: osfp-800g-dr8-ihs }',
      'topo:',
      '  - name: server-t0',
      '    from: { group: server, key: "${su}", ports: nic }',
      '    to:   { group: t0,     key: "${su}", ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
      '    cable: dac-800g',
      '  - name: t0-t1',
      '    from: { group: t0, ports: up }',
      '    to:   { group: t1, ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
      '    cable: mpo16-smf',
    ].join('\n');

    const virtual = parseVirtual(source);
    expect(virtual.problems).toEqual([]);
    const lib = new Library(SHIPPED_CATALOG, emptyProject());

    const html = renderToStaticMarkup(
      <GenerateLayoutDialog
        topo={{ id: 'clos-pod', name: 'Clos Pod', source }}
        virtual={virtual}
        lib={lib}
        rackDesigns={[srvRack, torRack, spineRack]}
        existingLayouts={[]}
        onCancel={() => {}}
        onConfirm={() => {}}
      />,
    );

    expect(html).not.toContain('Shared (');
    expect(html).toContain('Acme Server Rack');
    expect(html).toContain('Acme ToR Rack');
    expect(html).toContain('Acme Spine Rack');
    expect(html).toContain('32 → 4 racks');
    expect(html).toContain('16 → 4 racks');
    expect(html).toContain('4 → 2 racks');
    expect(html).toContain('118.4 / 120 kW');
    expect(html).toContain('112 / 120 kW');
  });

  it('removes pre-filled dc: floorplan fields from YAML when cleared to blank (auto) in GenerateLayoutDialog and preserves auto-sizing on reopen', async () => {
    class FakeStyle {
      private vars = new Map<string, string>();
      setProperty(k: string, v: string) {
        this.vars.set(k, v);
      }
      getPropertyValue(k: string): string {
        return this.vars.get(k) ?? '';
      }
    }

    class FakeEvent {
      type: string;
      bubbles: boolean;
      cancelable: boolean;
      defaultPrevented = false;
      stopped = false;
      target: unknown = null;
      srcElement: unknown = null;
      currentTarget: unknown = null;
      constructor(type: string, init?: { bubbles?: boolean; cancelable?: boolean }) {
        this.type = type;
        this.bubbles = init?.bubbles ?? false;
        this.cancelable = init?.cancelable ?? false;
      }
      preventDefault() {
        if (this.cancelable) this.defaultPrevented = true;
      }
      stopPropagation() {
        this.stopped = true;
      }
    }

    type Listener = (ev: FakeEvent) => void;

    class FakeNode {
      nodeType = 1;
      nodeName = 'DIV';
      tagName = 'DIV';
      namespaceURI = 'http://www.w3.org/1999/xhtml';
      parentNode: FakeElement | null = null;
      childNodes: FakeNode[] = [];
      ownerDocument: FakeDocument;
      private listeners = new Map<string, { fn: Listener; capture: boolean }[]>();

      constructor(doc: FakeDocument) {
        this.ownerDocument = doc;
      }
      get firstChild(): FakeNode | null {
        return this.childNodes[0] ?? null;
      }
      get nextSibling(): FakeNode | null {
        if (!this.parentNode) return null;
        const idx = this.parentNode.childNodes.indexOf(this);
        return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
      }
      appendChild<T extends FakeNode>(child: T): T {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = this as unknown as FakeElement;
        this.childNodes.push(child);
        return child;
      }
      insertBefore<T extends FakeNode>(child: T, refNode: FakeNode | null): T {
        if (!refNode) return this.appendChild(child);
        if (child.parentNode) child.parentNode.removeChild(child);
        const idx = this.childNodes.indexOf(refNode);
        if (idx < 0) return this.appendChild(child);
        child.parentNode = this as unknown as FakeElement;
        this.childNodes.splice(idx, 0, child);
        return child;
      }
      removeChild<T extends FakeNode>(child: T): T {
        const idx = this.childNodes.indexOf(child);
        if (idx >= 0) {
          this.childNodes.splice(idx, 1);
          child.parentNode = null;
        }
        return child;
      }
      addEventListener(type: string, fn: Listener, opts?: boolean | { capture?: boolean }) {
        const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
        const list = this.listeners.get(type) ?? [];
        list.push({ fn, capture });
        this.listeners.set(type, list);
      }
      removeEventListener(type: string, fn: Listener, opts?: boolean | { capture?: boolean }) {
        const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
        const list = this.listeners.get(type);
        if (!list) return;
        const idx = list.findIndex((l) => l.fn === fn && l.capture === capture);
        if (idx >= 0) list.splice(idx, 1);
      }
      dispatchEvent(ev: FakeEvent): boolean {
        if (!ev.target) ev.target = this;
        if (!ev.srcElement) ev.srcElement = this;
        const path: FakeNode[] = [];
        // eslint-disable-next-line @typescript-eslint/no-this-alias -- cursor walks parent chain from this
        for (let cur: FakeNode | null = this; cur; cur = cur.parentNode) path.push(cur);
        if (ev.bubbles && path[path.length - 1] !== this.ownerDocument) path.push(this.ownerDocument);
        for (let i = path.length - 1; i >= 0 && !ev.stopped; i -= 1) {
          const node = path[i]!;
          ev.currentTarget = node;
          for (const entry of [...(node.listeners.get(ev.type) ?? [])]) {
            if (entry.capture) entry.fn(ev);
          }
        }
        for (let i = 0; i < path.length && !ev.stopped; i += 1) {
          const node = path[i]!;
          ev.currentTarget = node;
          for (const entry of [...(node.listeners.get(ev.type) ?? [])]) {
            if (!entry.capture) entry.fn(ev);
          }
          if (!ev.bubbles) break;
        }
        return !ev.defaultPrevented;
      }
      get textContent(): string {
        return this.childNodes.map((c) => c.textContent).join('');
      }
      set textContent(v: string) {
        this.childNodes = [];
        if (v) this.appendChild(new FakeText(this.ownerDocument, v));
      }
    }

    class FakeText extends FakeNode {
      data: string;
      constructor(doc: FakeDocument, text: string) {
        super(doc);
        this.nodeType = 3;
        this.nodeName = '#text';
        this.tagName = '#text';
        this.data = text;
      }
      override get textContent(): string {
        return this.data;
      }
      override set textContent(v: string) {
        this.data = v;
      }
      get nodeValue(): string {
        return this.data;
      }
      set nodeValue(v: string) {
        this.data = v;
      }
    }

    class FakeElement extends FakeNode {
      attributes = new Map<string, string>();
      style = new FakeStyle();
      className = '';
      disabled = false;
      checked = false;
      selected = false;
      type = 'text';
      oninput: unknown = null;
      onchange: unknown = null;
      onclick: unknown = null;
      private _value = '';

      constructor(doc: FakeDocument, tag: string, ns?: string) {
        super(doc);
        const name = ns ? tag : tag.toUpperCase();
        this.nodeName = name;
        this.tagName = name;
        if (ns) this.namespaceURI = ns;
      }
      get value(): string {
        return this._value;
      }
      set value(v: string) {
        this._value = String(v);
      }
      setAttribute(k: string, v: string) {
        const s = String(v);
        this.attributes.set(k, s);
        if (k === 'class') this.className = s;
        if (k === 'type') this.type = s;
        if (k === 'value' && this.tagName !== 'OPTION') this._value = s;
        if (k === 'disabled') this.disabled = true;
        if (k === 'checked') this.checked = true;
      }
      removeAttribute(k: string) {
        this.attributes.delete(k);
        if (k === 'disabled') this.disabled = false;
        if (k === 'checked') this.checked = false;
      }
      getAttribute(k: string): string | null {
        return this.attributes.get(k) ?? null;
      }
      getAttributeNames(): string[] {
        return [...this.attributes.keys()];
      }
      focus() {
        this.ownerDocument.activeElement = this;
        this.dispatchEvent(new FakeEvent('focusin', { bubbles: true }));
      }
      blur() {
        if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body;
        this.dispatchEvent(new FakeEvent('focusout', { bubbles: true }));
      }
      queryAll(pred: (el: FakeElement) => boolean, acc: FakeElement[] = []): FakeElement[] {
        for (const c of this.childNodes) {
          if (c instanceof FakeElement) {
            if (pred(c)) acc.push(c);
            c.queryAll(pred, acc);
          }
        }
        return acc;
      }
    }

    class FakeDocument extends FakeNode {
      body: FakeElement;
      documentElement: FakeElement;
      activeElement: FakeElement;
      defaultView: Record<string, unknown>;
      oninput: unknown = null;
      onclick: unknown = null;
      constructor(win: Record<string, unknown>) {
        super(null as unknown as FakeDocument);
        this.ownerDocument = this;
        this.nodeType = 9;
        this.nodeName = '#document';
        this.tagName = '#document';
        this.defaultView = win;
        this.documentElement = new FakeElement(this, 'html');
        this.body = new FakeElement(this, 'body');
        this.documentElement.appendChild(this.body);
        this.appendChild(this.documentElement);
        this.activeElement = this.body;
      }
      createElement(tag: string) {
        return new FakeElement(this, tag);
      }
      createElementNS(ns: string, tag: string) {
        return new FakeElement(this, tag, ns);
      }
      createTextNode(text: string) {
        return new FakeText(this, text);
      }
    }

    const acmeSwitchRack = {
      ...newDesign('acme-switch-rack', 'Acme Switch Rack', 'network-42ru-600', 'SW'),
      placements: [
        newPlacement('sw-1', 'switch-64x800g-osfp', 'SW1', {
          kind: 'rack',
          position: 1,
          face: 'front',
        }),
      ],
    };
    const rackDesigns = [acmeSwitchRack];
    const designs: DesignLookup = (id) => rackDesigns.find((d) => d.id === id);
    const lib = new Library(SHIPPED_CATALOG, emptyProject());

    const prefilledSource = [
      'topology: acme-fabric',
      'version: 1',
      '',
      'dc:',
      '  colo_rows: 2',
      '  colo_columns: 2',
      '  row_blocks: 4',
      '  tiles_per_row: 16',
      '  row_power_kw: 300',
      '',
      'device_set_groups:',
      '  t0:',
      '    role: tor',
      '    count: 32',
      '    device_type: switch-64x800g-osfp',
      '    partitions:',
      '      - { key: su, count: 4 }',
      '    ports:',
      '      up: osfp{1-4}',
      '  t1:',
      '    role: spine',
      '    count: 8',
      '    device_type: switch-64x800g-osfp',
      '    partitions:',
      '      - { key: su, count: 4 }',
      '    ports:',
      '      down: osfp{1-16}',
      '',
      'topo:',
      '  - name: t0-t1',
      '    from: { group: t0, key: "${su}", ports: up }',
      '    to:   { group: t1, key: "${su}", ports: down }',
      '    pattern: { type: mesh, per_pair: 1 }',
      '',
    ].join('\n');
    const prefilledTopo: Topology = {
      schema: TOPOLOGY_SCHEMA,
      id: 'acme-fabric',
      name: 'New topology',
      source: prefilledSource,
    };
    const prefilledVirtual = parseVirtual(prefilledSource);
    expect(prefilledVirtual.problems).toEqual([]);

    const g = globalThis as Record<string, unknown>;
    const prevWin = g.window;
    const prevDoc = g.document;
    const prevAct = g.IS_REACT_ACT_ENVIRONMENT;

    const win: Record<string, unknown> = {
      Event: FakeEvent,
      HTMLElement: FakeElement,
      HTMLInputElement: FakeElement,
      HTMLIFrameElement: class {},
      Node: FakeNode,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    const doc = new FakeDocument(win);
    win.document = doc;
    g.window = win;
    g.document = doc;
    g.IS_REACT_ACT_ENVIRONMENT = true;

    const { createRoot } = await import('react-dom/client');
    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const root = createRoot(container as unknown as Element);

    let confirmedCommit: GeneratedLayoutCommit | undefined;

    try {
      act(() => {
        root.render(
          <GenerateLayoutDialog
            key="initial"
            topo={prefilledTopo}
            virtual={prefilledVirtual}
            lib={lib}
            rackDesigns={rackDesigns}
            existingLayouts={[]}
            onCancel={() => {}}
            onConfirm={(c) => {
              confirmedCommit = c;
            }}
          />,
        );
      });

      const findInputByAria = (aria: string): FakeElement =>
        container.queryAll((el) => el.tagName === 'INPUT' && el.getAttribute('aria-label') === aria)[0]!;
      const findButtonByText = (label: string): FakeElement =>
        container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === label)[0]!;
      const setInputValue = (inp: FakeElement, next: string) => {
        const setter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!;
        act(() => {
          inp.focus();
          setter.call(inp, next);
          inp.dispatchEvent(new FakeEvent('input', { bubbles: true }));
        });
      };

      expect(findInputByAria('Dialog colo rows').value).toBe('2');
      expect(findInputByAria('Dialog colo columns').value).toBe('2');
      expect(findInputByAria('Dialog colo power (kW)').value).toBe('');
      expect(findInputByAria('Dialog row blocks').value).toBe('4');
      expect(findInputByAria('Dialog rows per block').value).toBe('');
      expect(findInputByAria('Dialog tiles per row').value).toBe('16');
      expect(findInputByAria('Dialog row power (kW)').value).toBe('300');

      // 1. Set grid to `1 × 2`, clear pre-filled row floorplan fields to blank (`auto`), and enter `35` in `Colo power (kW)`.
      setInputValue(findInputByAria('Dialog colo rows'), '1');
      setInputValue(findInputByAria('Dialog colo columns'), '2');
      setInputValue(findInputByAria('Dialog row blocks'), '');
      setInputValue(findInputByAria('Dialog tiles per row'), '');
      setInputValue(findInputByAria('Dialog row power (kW)'), '');
      setInputValue(findInputByAria('Dialog colo power (kW)'), '35');

      expect(container.textContent).toContain('2 colos × 9.6 × 16.0 m (1 rows · 20 tiles/row)');

      act(() => {
        findButtonByText('Generate').dispatchEvent(new FakeEvent('click', { bubbles: true, cancelable: true }));
      });
      expect(confirmedCommit).toBeDefined();
      expect(confirmedCommit!.layout.colos.map((c) => c.name)).toEqual(['C01', 'C02']);
      expect(floorWarnings(confirmedCommit!.layout)).toEqual([]);
      expect(computeDcMetrics(lib, designs, confirmedCommit!.layout).warnings).toEqual([]);

      // Cleared row fields (`row_blocks`, `tiles_per_row`, `row_power_kw`) are removed from `dc:`, leaving `colo_rows`, `colo_columns`, and `colo_power_kw`.
      const afterGenerateParsed = parseVirtual(confirmedCommit!.nextSource);
      expect(afterGenerateParsed.problems).toEqual([]);
      expect(topoDoc(confirmedCommit!.nextSource).dc).toEqual({
        colo_rows: 1,
        colo_columns: 2,
        colo_power_kw: 35,
      });
      expect(formatDcSpecSummary(afterGenerateParsed.dc)).toBe('1 × 2 = 2 colos · 35 kW per colo · 70 kW DC');

      // 2. Reopening `GenerateLayoutDialog`, clearing `Colo rows` and `Colo columns` to blank (`1 × 1` default),
      //    and changing `Colo power (kW)` to `100` re-auto-sizes to 1 colo and removes `colo_rows` / `colo_columns`.
      const updatedTopo: Topology = { ...prefilledTopo, source: confirmedCommit!.nextSource };
      const firstLayout = confirmedCommit!.layout;
      confirmedCommit = undefined;

      act(() => {
        root.render(
          <GenerateLayoutDialog
            key="reopened"
            topo={updatedTopo}
            virtual={afterGenerateParsed}
            lib={lib}
            rackDesigns={rackDesigns}
            existingLayouts={[firstLayout]}
            onCancel={() => {}}
            onConfirm={(c) => {
              confirmedCommit = c;
            }}
          />,
        );
      });

      expect(findInputByAria('Dialog colo rows').value).toBe('1');
      expect(findInputByAria('Dialog colo columns').value).toBe('2');
      expect(findInputByAria('Dialog colo power (kW)').value).toBe('35');
      expect(findInputByAria('Dialog row blocks').value).toBe('');
      expect(findInputByAria('Dialog rows per block').value).toBe('');
      expect(findInputByAria('Dialog tiles per row').value).toBe('');
      expect(findInputByAria('Dialog row power (kW)').value).toBe('');

      setInputValue(findInputByAria('Dialog colo rows'), '');
      setInputValue(findInputByAria('Dialog colo columns'), '');
      setInputValue(findInputByAria('Dialog colo power (kW)'), '100');
      expect(container.textContent).not.toContain('2 colos ×');
      expect(container.textContent).toContain('2 rows · 20 tiles/row');

      // 3. Clearing `Colo power (kW)` too and confirming `Replace Layout` removes `dc:` completely when no `dc.id` is set.
      setInputValue(findInputByAria('Dialog colo power (kW)'), '');
      const overwriteCb = findInputByAria('Confirm overwrite existing layout');
      act(() => {
        Object.getOwnPropertyDescriptor(FakeElement.prototype, 'checked')?.set?.call(overwriteCb, true);
        overwriteCb.checked = true;
        overwriteCb.dispatchEvent(new FakeEvent('click', { bubbles: true, cancelable: true }));
      });
      act(() => {
        findButtonByText('Replace Layout').dispatchEvent(new FakeEvent('click', { bubbles: true, cancelable: true }));
      });
      expect(confirmedCommit).toBeDefined();
      expect(confirmedCommit!.replacedExisting).toBe(true);
      expect(parseVirtual(confirmedCommit!.nextSource).problems).toEqual([]);
      expect(topoDoc(confirmedCommit!.nextSource).dc).toBeUndefined();
    } finally {
      await act(async () => {
        root.unmount();
      });
      await new Promise((r) => setTimeout(r, 0));
      g.window = prevWin;
      g.document = prevDoc;
      g.IS_REACT_ACT_ENVIRONMENT = prevAct;
    }

    // 4. Explicit `row_blocks: 1, rows_per_block: 1` (`1` row in `1 × 1`) when topology needs 2 rows returns `needs 2 colos, the DC has 1 (1 × 1)`
    //    without mutating YAML, and inline flow-map `dc: { ... }` keeps inline flow formatting when cleared fields are replaced.
    const underSizedRowBlocksSource = prefilledSource.replace(
      'dc:\n  colo_rows: 2\n  colo_columns: 2\n  row_blocks: 4\n  tiles_per_row: 16\n  row_power_kw: 300',
      'dc:\n  row_blocks: 1\n  rows_per_block: 1\n  tiles_per_row: 20\n  row_power_kw: 300',
    );
    const underSizedRowBlocksVirt = parseVirtual(underSizedRowBlocksSource);
    const underSizedRowBlocksCommit = buildGeneratedLayoutCommit({
      topo: { name: 'New topology', source: underSizedRowBlocksSource },
      virtual: underSizedRowBlocksVirt,
      lib,
      rackDesigns,
      existingLayouts: [],
      layoutName: 'New topology',
      dcSpec: underSizedRowBlocksVirt.dc,
    });
    expect(underSizedRowBlocksCommit.synthesis.problems).toEqual(['needs 2 colos, the DC has 1 (1 × 1)']);
    expect(underSizedRowBlocksCommit.layout.assignments).toEqual([]);
    expect(underSizedRowBlocksCommit.nextSource).toBe(underSizedRowBlocksSource);

    const inlineFlowSource = prefilledSource.replace(
      'dc:\n  colo_rows: 2\\n  colo_columns: 2\\n  row_blocks: 4\\n  tiles_per_row: 16\\n  row_power_kw: 300'.replaceAll('\\n', '\n'),
      'dc: { colo_rows: 2, colo_columns: 2 }',
    );
    const inlineFlowVirt = parseVirtual(inlineFlowSource);
    const inlineFlowCommit = buildGeneratedLayoutCommit({
      topo: { name: 'New topology', source: inlineFlowSource },
      virtual: inlineFlowVirt,
      lib,
      rackDesigns,
      existingLayouts: [],
      layoutName: 'New topology',
      dcSpec: { coloPowerKw: 100 },
    });
    expect(inlineFlowCommit.nextSource).toContain('dc: { colo_power_kw: 100 }\n');
  });

  it('co-locates (t0 + fh0) and (t1 + fh1) into 4 shared racks with 1 cross-rack trunk in GenerateLayoutDialog when multiple tiers share one multi-device rack design', () => {
    const acmeSwitchRack = {
      ...newDesign('acme-switch-rack', 'Acme Switch Rack', 'network-42ru-600', 'ASR'),
      placements: [
        newPlacement('sw1', 'switch-32x400g-qsfpdd', 'SW1', { kind: 'rack', position: 40, face: 'front' }),
        newPlacement('fh1', 'fiber-housing-2ru-96xmpo8', 'FH1', { kind: 'rack', position: 37, face: 'front' }),
      ],
    };
    const rackDesigns = [acmeSwitchRack];
    const designs: DesignLookup = (id) => rackDesigns.find((d) => d.id === id);

    const source = [
      'topology: acme-structured-fabric',
      'version: 1',
      '',
      'device_set_groups:',
      '  t0:',
      '    role: tor',
      '    count: 2',
      '    device_type: switch-32x400g-qsfpdd',
      '    ports:',
      '      up:',
      '        ports: p{1-4}',
      '        optic: qsfpdd-400g-dr4',
      '',
      '  fh0:',
      '    role: patch-panel',
      '    count: 2',
      '    device_type: fiber-housing-2ru-96xmpo8',
      '    ports:',
      '      front: fc1/{1-4}',
      '      rear:  rc1/{1-4}',
      '',
      '  t1:',
      '    role: leaf',
      '    count: 2',
      '    device_type: switch-32x400g-qsfpdd',
      '    ports:',
      '      down:',
      '        ports: p{1-4}',
      '        optic: qsfpdd-400g-dr4',
      '',
      '  fh1:',
      '    role: patch-panel',
      '    count: 2',
      '    device_type: fiber-housing-2ru-96xmpo8',
      '    ports:',
      '      front: fc1/{1-4}',
      '      rear:  rc1/{1-4}',
      '',
      'topo:',
      '  - name: t0-fh0',
      '    from: { group: t0,  ports: up }',
      '    to:   { group: fh0, ports: front }',
      '    pattern: { type: round-robin, per_pair: 4 }',
      '    cable: mpo8-smf',
      '',
      '  - name: t1-fh1',
      '    from: { group: t1,  ports: down }',
      '    to:   { group: fh1, ports: front }',
      '    pattern: { type: round-robin, per_pair: 4 }',
      '    cable: mpo8-smf',
      '',
      '  - name: fh0-fh1',
      '    from: { group: fh0, ports: rear }',
      '    to:   { group: fh1, ports: rear }',
      '    pattern: { type: mesh, per_pair: 2 }',
      '    cable: mpo8-160f-trunk-smf',
    ].join('\n');

    const virtual = parseVirtual(source);
    expect(virtual.problems).toEqual([]);
    const lib = new Library(SHIPPED_CATALOG, emptyProject());

    const html = renderToStaticMarkup(
      <GenerateLayoutDialog
        topo={{ id: 'acme-structured-fabric', name: 'Acme Structured Fabric', source }}
        virtual={virtual}
        lib={lib}
        rackDesigns={rackDesigns}
        existingLayouts={[]}
        onCancel={() => {}}
        onConfirm={() => {}}
      />,
    );

    expect(html).not.toContain('placing excess groups in dedicated racks');
    expect(html).not.toContain('Shared (t0 + fh1)');
    expect(html).toContain('Shared (t0 + fh0)');
    expect(html).toContain('Shared (t1 + fh1)');
    expect(html).toContain('<div class="stat-label">Total racks</div><div class="stat-value">4</div>');
    expect(html).toContain('<div class="stat-label">Cross-rack cables</div><div class="stat-value">1</div>');

    const commit = buildGeneratedLayoutCommit({
      topo: { name: 'Acme Structured Fabric', source },
      virtual,
      lib,
      rackDesigns,
      existingLayouts: [],
      layoutName: 'Acme Structured Fabric',
    });

    expect(commit.synthesis.warnings).toEqual([]);
    expect(commit.layout.assignments).toHaveLength(4);
    expect(floorWarnings(commit.layout)).toEqual([]);
    expect(computeDcMetrics(lib, designs, commit.layout).warnings).toEqual([]);

    const dcBom = buildDcBom(lib, designs, commit.layout);
    expect(dcBom.filter((l) => l.kind === 'rack' || l.kind === 'device').map((l) => [l.item, l.qty])).toEqual([
      ['Network Rack 42RU', 4],
      ['2RU 96x MPO-8 Fiber Housing (24x 4P)', 4],
      ['32x400G QSFP-DD Switch', 4],
    ]);

    const parsedWritten = parseVirtual(commit.nextSource);
    expect(parsedWritten.problems).toEqual([]);
    const evalRes = fromTopo.evaluatePhysicalTopoMapping(
      lib,
      designs,
      commit.layout,
      virtual,
      commit.synthesis.deviceLabels,
      commit.synthesis.mapping,
    );
    expect(evalRes.problems).toEqual([]);
  });
});
