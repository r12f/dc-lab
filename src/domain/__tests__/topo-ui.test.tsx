import { isValidElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { Library } from '../library/library';
import { emptyProject, type Project } from '../project/types';
import type { ItemVariant } from '../items/types';
import { parseVirtual, setTopologyName } from '../topo/virtual';
import { topoHardware } from '../topo/hardware';
import { setDcId, setGroupField, setLinkField } from '../topo/edit';
import { estimateTopoBom, linkPickKey, withTopoBomPick, type TopoBomSettings } from '../topo/bom';
import { lineTotalW } from '../bom/types';
import { formatPower } from '../units';
import * as connectionsMod from '../topo/connections';
import { SAMPLE_TOPOLOGY } from '../topo/sample';
import { useAppStore } from '../../state/store';
import { TopoModule } from '../../features/topo/topo-module';
import { TopoInspector, insertIdVariable } from '../../features/topo/topo-inspector';
import { TopoBomActions, TopoBomPane } from '../../features/topo/topo-bom';
import { TopoConnectionsSection } from '../../features/topo/topo-connections';

function findButtonByText(node: ReactNode, text: string): { disabled?: boolean; onClick?: () => void } | undefined {
  if (!node || typeof node !== 'object') return undefined;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findButtonByText(child, text);
      if (hit) return hit;
    }
    return undefined;
  }
  if (!isValidElement(node)) return undefined;
  const props = node.props as { children?: ReactNode; disabled?: boolean; onClick?: () => void };
  if (typeof props.onClick === 'function' && props.children === text) {
    return props;
  }
  return findButtonByText(props.children, text);
}

interface SelectElementHit {
  ariaLabel?: string;
  disabled?: boolean;
  title?: string;
  value?: string;
  onChange?: (e: { target: { value: string } }) => void;
}

function findSelectByAriaLabel(node: ReactNode, ariaLabel: string): SelectElementHit | undefined {
  if (!node || typeof node !== 'object') return undefined;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findSelectByAriaLabel(child, ariaLabel);
      if (hit) return hit;
    }
    return undefined;
  }
  if (!isValidElement(node)) return undefined;
  const props = node.props as {
    children?: ReactNode;
    'aria-label'?: string;
    disabled?: boolean;
    title?: string;
    value?: string;
    onChange?: (e: { target: { value: string } }) => void;
  };
  if (node.type === 'select' && props['aria-label'] === ariaLabel) {
    return {
      ariaLabel: props['aria-label'],
      disabled: props.disabled,
      title: props.title,
      value: props.value,
      onChange: props.onChange,
    };
  }
  return findSelectByAriaLabel(props.children, ariaLabel);
}

describe('Topo Builder UI: DC/device ID hints, link cable picker, and unified Device BOM + Link BOM pane', () => {
  const customAec6W: ItemVariant = {
    id: 'aec-generic-800g-pn',
    name: '800G Active Cable 2m PN',
    target: 'cable',
    itemId: 'aec-800g',
    vendor: 'Generic Optics Co',
    model: 'CAB-AEC-800G-2M',
    properties: {},
    specs: { typicalW: 6 },
  };
  const customAec9W: ItemVariant = {
    id: 'aec-generic-800g-5m-pn',
    name: '800G Active Cable 5m PN',
    target: 'cable',
    itemId: 'aec-800g',
    vendor: 'Generic Interconnect Co',
    model: 'CAB-AEC-800G-5M',
    properties: {},
    specs: { typicalW: 9 },
  };
  const customMpoShort: ItemVariant = {
    id: 'mpo12-patch-pn',
    name: 'MPO-12 Patch 5m PN',
    target: 'cable',
    itemId: 'mpo12-smf',
    vendor: 'Generic Fiber Co',
    model: 'FBR-MPO12-SMF-5M',
    properties: {},
  };
  const customMpoLong: ItemVariant = {
    id: 'mpo12-patch-30m-pn',
    name: 'MPO-12 Patch 30m PN',
    target: 'cable',
    itemId: 'mpo12-smf',
    vendor: 'Generic Fiber Co',
    model: 'FBR-MPO12-SMF-30M',
    properties: {},
  };

  const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, {
    ...emptyProject(),
    variants: [customAec6W, customAec9W, customMpoShort, customMpoLong],
  });

  it('renders Topology name only in topo.left-top.meta, DC spec in topo.left-bottom.dc-spec when idle, commits setDcId, and surfaces deviceIdProblems in the editor', () => {
    const initial = useAppStore.getInitialState();
    const prevProject = initial.project;
    const prevSelected = initial.selected;
    try {
      const badIdSource = `schema: dc-lab/topology@1
name: pod-alpha
dc:
  id: dc-east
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
      const nextProject: Project = {
        ...emptyProject(),
        topologies: [
          {
            id: 'topo-test',
            source: setTopologyName(badIdSource, 'Pod Alpha'),
          },
        ],
      };
      const nextSelected = { ...prevSelected, topo: 'topo-test' };
      Object.assign(initial, { project: nextProject, selected: nextSelected });
      useAppStore.setState({ project: nextProject, selected: nextSelected });

      const html = renderToStaticMarkup(<TopoModule />);
      const metaMatch = /<div class="pad topo-name">([\s\S]*?)<\/div>/.exec(html);
      expect(metaMatch).not.toBeNull();
      expect(metaMatch![1]).toContain('aria-label="Topology name"');
      expect(metaMatch![1]).not.toContain('aria-label="DC id"');
      expect(html).toContain('<h3>DC spec</h3>');
      expect(html).toContain('aria-label="DC id"');
      expect(html).toContain('placeholder="topo-test"');
      expect(html).toContain('value="dc-east"');
      // Both deviceIdProblems surface immediately in TopoEditor's problem list.
      expect(html).toContain('group g1: duplicate device id &quot;fixed-id&quot;');
      expect(html).toContain('group g2: id_format &quot;{dc.id}-{bogus.var}&quot; uses unknown variable &quot;{bogus.var}&quot;');

      // Rewriting dc.id updates YAML in place and removes `dc` when cleared.
      const updated = setDcId(badIdSource, 'dc-west-2');
      expect(parseVirtual(updated).dc).toEqual({ id: 'dc-west-2' });
      const cleared = setDcId(updated, '   ');
      expect(parseVirtual(cleared).dc).toBeUndefined();
      expect(cleared).not.toContain('\ndc:');
    } finally {
      Object.assign(initial, { project: prevProject, selected: prevSelected });
      useAppStore.setState({ project: prevProject, selected: prevSelected });
    }
  });

  it('renders Device ID format, multi-partition variable hint chips, :N padding hint, and live range preview in GroupPanel', () => {
    let src = setDcId(SAMPLE_TOPOLOGY, 'us-west-1');
    let v = parseVirtual(src);
    let hw = topoHardware(lib, v);

    const initialHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={src}
        virtual={v}
        hardware={hw}
        selection={{ kind: 'group', name: 't0' }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );

    expect(initialHtml).toContain('aria-label="Device ID format"');
    expect(initialHtml).toContain('placeholder="{group.id}-{device.index}"');
    // Default preview for t0 (32 devices): t0-1 … t0-32
    expect(initialHtml).toContain('Preview: t0-1 … t0-32');

    // All built-in tokens, both partition keys (`su`, `plane`) and their `.index` tokens, plus `:N` padding hint.
    for (const token of [
      '{dc.id}',
      '{topology.id}',
      '{group.id}',
      '{group.role}',
      '{device.index}',
      '{set.index}',
      '{set.device.index}',
      '{su}',
      '{su.index}',
      '{plane}',
      '{plane.index}',
      '{set.index:3}',
    ]) {
      expect(initialHtml).toContain(`>${token}</button>`);
    }

    // Building an id_format with insertIdVariable (chip clicks) and writing via setGroupField updates YAML & preview.
    let fmt = '';
    fmt = insertIdVariable(fmt, '{dc.id}');
    fmt = insertIdVariable(fmt, '-');
    fmt = insertIdVariable(fmt, '{group.role}');
    fmt = insertIdVariable(fmt, '-su');
    fmt = insertIdVariable(fmt, '{su}');
    fmt = insertIdVariable(fmt, '-p');
    fmt = insertIdVariable(fmt, '{plane}');
    fmt = insertIdVariable(fmt, '-');
    fmt = insertIdVariable(fmt, '{set.device.index:2}');
    expect(fmt).toBe('{dc.id}-{group.role}-su{su}-p{plane}-{set.device.index:2}');

    src = setGroupField(src, 't0', ['id_format'], fmt);
    v = parseVirtual(src);
    hw = topoHardware(lib, v);
    expect(v.problems).toEqual([]);
    expect(v.groups.find((g) => g.name === 't0')?.idFormat).toBe(fmt);

    const updatedHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={src}
        virtual={v}
        hardware={hw}
        selection={{ kind: 'group', name: 't0' }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(updatedHtml).toContain(`value="${fmt}"`);
    expect(updatedHtml).toContain('Preview: us-west-1-tor-su1-p1-01 … us-west-1-tor-su4-p8-01');

    // Clearing id_format removes `id_format:` from the group in YAML.
    const clearedSrc = setGroupField(src, 't0', ['id_format'], undefined);
    expect(parseVirtual(clearedSrc).groups.find((g) => g.name === 't0')?.idFormat).toBeUndefined();

    // Unbalanced braces/brackets or single quotes in id_format or dc.id are quoted in YAML so parseVirtual succeeds,
    // GroupPanel stays mounted in TopoInspector, and deviceIdProblems surfaces unclosed/unmatched brace diagnostics in TopoModule.
    for (const malformed of ['tor-{device.index', 'tor-device.index}', 't0-{{set.index:3}', "pod's-{device.index}"]) {
      const malformedSrc = setGroupField(setDcId(SAMPLE_TOPOLOGY, "dc's-{1"), 't0', ['id_format'], malformed);
      const parsed = parseVirtual(malformedSrc);
      expect(parsed.problems).toEqual([]);
      expect(parsed.dc).toEqual({ id: "dc's-{1" });
      expect(parsed.groups.find((g) => g.name === 't0')?.idFormat).toBe(malformed);

      const inspectorHtml = renderToStaticMarkup(
        <TopoInspector
          lib={lib}
          source={malformedSrc}
          virtual={parsed}
          hardware={topoHardware(lib, parsed)}
          selection={{ kind: 'group', name: 't0' }}
          onSelect={() => {}}
          onSource={() => {}}
        />,
      );
      expect(inspectorHtml).toContain('aria-label="Device ID format"');
    }

    const initial = useAppStore.getInitialState();
    const prevProject = initial.project;
    const prevSelected = initial.selected;
    try {
      const unclosedSrc = setGroupField(SAMPLE_TOPOLOGY, 't0', ['id_format'], 'tor-{device.index');
      const unmatchedSrc = setGroupField(unclosedSrc, 't1', ['id_format'], 'leaf-device.index}');
      const nextProject: Project = {
        ...emptyProject(),
        topologies: [{ id: 'topo-malformed', source: setTopologyName(unmatchedSrc, 'Malformed') }],
      };
      const nextSelected = { ...prevSelected, topo: 'topo-malformed' };
      Object.assign(initial, { project: nextProject, selected: nextSelected });
      useAppStore.setState({ project: nextProject, selected: nextSelected });

      const moduleHtml = renderToStaticMarkup(<TopoModule />);
      expect(moduleHtml).toContain('unclosed &quot;{&quot;');
      expect(moduleHtml).toContain('unmatched &quot;}&quot;');
    } finally {
      Object.assign(initial, { project: prevProject, selected: prevSelected });
      useAppStore.setState({ project: prevProject, selected: prevSelected });
    }
  });

  it('renders LinkPanel Cable picker with compatible cables, incompatible/unknown fallbacks, and rewrites YAML in place', () => {
    const baseSrc = `schema: dc-lab/topology@1
name: link-cable-ui
device_set_groups:
  leaf:
    role: leaf
    count: 2
    device_type: switch-64x800g-osfp
    ports:
      up: { ports: "osfp{1-2}{a,b}", optic: osfp-800g-2xdr4-ihs }
      raw: osfp{3-4}
  spine:
    role: spine
    count: 2
    device_type: switch-64x800g-osfp
    ports:
      down: { ports: "osfp{1-2}{a,b}", optic: osfp-800g-2xdr4-ihs }
      raw: osfp{3-4}
topo:
  - { name: opt-link, from: { group: leaf, ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 1 } }
  - { name: dac-link, from: { group: leaf, ports: raw }, to: { group: spine, ports: raw }, pattern: { type: mesh, per_pair: 1 } }
`;
    const v0 = parseVirtual(baseSrc);
    const hw0 = topoHardware(lib, v0);
    const dacHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={baseSrc}
        virtual={v0}
        hardware={hw0}
        selection={{ kind: 'link', index: 1 }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(dacHtml).toContain('aria-label="Link cable"');
    expect(dacHtml).toMatch(/<option value=""[^>]*>no cable<\/option>/);
    expect(dacHtml).toContain('<option value="aec-800g">800G OSFP AEC</option>');
    expect(dacHtml).toContain('<option value="dac-800g">800G OSFP DAC</option>');
    expect(dacHtml).not.toContain('value="lc-smf"');

    // Selecting a cable rewrites only that link spec in YAML.
    const withCableSrc = setLinkField(baseSrc, 0, ['cable'], 'mpo12-smf');
    expect(parseVirtual(withCableSrc).links[0].cable).toBe('mpo12-smf');

    // Setting an incompatible known cable shows `(incompatible)`; unknown cable ID shows `(unknown)`.
    const incompatSrc = setLinkField(baseSrc, 0, ['cable'], 'lc-smf');
    const vIncompat = parseVirtual(incompatSrc);
    const incompatHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={incompatSrc}
        virtual={vIncompat}
        hardware={topoHardware(lib, vIncompat)}
        selection={{ kind: 'link', index: 0 }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(incompatHtml).toContain(`${lib.cableMedia.get('lc-smf')!.name} (incompatible)`);

    const unknownSrc = setLinkField(baseSrc, 0, ['cable'], 'missing-cable-id');
    const vUnknown = parseVirtual(unknownSrc);
    const unknownHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={unknownSrc}
        virtual={vUnknown}
        hardware={topoHardware(lib, vUnknown)}
        selection={{ kind: 'link', index: 0 }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(unknownHtml).toContain('missing-cable-id (unknown)');
  });

  it('uses a single full-width grid column for .topo-insp-gear pool optic selector', async () => {
    const fsMod = (await import(/* @vite-ignore */ `${'node:'}fs/promises`)) as {
      readFile(path: URL, encoding: 'utf8'): Promise<string>;
    };
    const appCss = await fsMod.readFile(new URL('../../styles/app.css', import.meta.url), 'utf8');
    const gearRule = /\.topo-insp-gear\s*\{([^}]*)\}/.exec(appCss)?.[1] ?? '';
    const gearSelectRule = /\.topo-insp-gear\s+select\s*\{([^}]*)\}/.exec(appCss)?.[1] ?? '';
    expect(gearRule).toContain('grid-column: 1 / -1');
    expect(gearRule).toContain('grid-template-columns: minmax(0, 1fr);');
    expect(gearRule).not.toContain('minmax(0, 1fr) minmax(0, 1fr)');
    expect(gearSelectRule).toContain('width: 100%');
  });

  it('renders unified Estimated BOM From Virtual Topo pane (Hardware per group -> Device BOM -> Link BOM), excludes cables from Device BOM, and supports inline Cable & per-link SKU pickers + CSV exports', () => {
    // 608 total links across 4 link specs:
    // - srv-be & srv-fe share `mpo12-smf` with independent per-link PNs
    // - be-spine & east-west share `aec-800g` initially with `east-west` unset (`no cable`), then set via inline `<select>`
    const initialSrc = `schema: dc-lab/topology@1
name: cluster-su
dc:
  id: dc9
device_set_groups:
  srv:
    role: compute
    count: 64
    id_format: "{dc.id}-gpu-{device.index:3}"
    partitions:
      - { key: su, count: 4 }
    device_type: gpu-tray-1ru-lc-4x800g
    ports:
      be: { ports: "be{1-2}{a,b}", optic: osfp-800g-2xdr4 }
      fe: { ports: "fe{1-2}", optic: qsfp112-400g-dr4-2km }
  be_sw:
    role: rail-leaf
    count: 8
    id_format: "{dc.id}-be-sw-{device.index:2}"
    partitions:
      - { key: su, count: 4 }
    device_type: switch-64x800g-osfp
    ports:
      down: { ports: "osfp{1-32}{a,b}", optic: osfp-800g-2xdr4-ihs }
  fe_sw:
    role: fe-leaf
    count: 8
    id_format: "{dc.id}-fe-sw-{device.index:2}"
    partitions:
      - { key: su, count: 4 }
    device_type: switch-64x800g-osfp
    ports:
      down: { ports: "osfp{1-16}{a,b}", optic: osfp-800g-2xdr4-ihs }
  core_leaf:
    role: core-leaf
    count: 8
    id_format: "{dc.id}-core-leaf-{device.index:2}"
    device_type: switch-64x800g-osfp
    ports:
      up: osfp{1-8}
      peer: osfp{9-12}
  spine:
    role: spine
    count: 2
    id_format: "{dc.id}-spine-{device.index:2}"
    device_type: switch-64x800g-osfp
    ports:
      down: osfp{1-32}
      peer: osfp{33-48}
topo:
  - { name: srv-be, from: { group: srv, key: "\${su}", ports: be }, to: { group: be_sw, key: "\${su}", ports: down }, pattern: { type: mesh, per_pair: 2 }, cable: mpo12-smf }
  - { name: srv-fe, from: { group: srv, key: "\${su}", ports: fe }, to: { group: fe_sw, key: "\${su}", ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-smf }
  - { name: be-spine, from: { group: core_leaf, ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 4 }, cable: aec-800g }
  - { name: peer-link, from: { group: core_leaf, ports: peer }, to: { group: spine, ports: peer }, pattern: { type: mesh, per_pair: 2 } }
`;
    let currentSrc = initialSrc;
    let v = parseVirtual(currentSrc);
    expect(v.problems).toEqual([]);
    let hw = topoHardware(lib, v);
    let settings: TopoBomSettings = {
      items: {
        [linkPickKey('srv-be')]: 'mpo12-patch-pn',
        [linkPickKey('srv-fe')]: 'mpo12-patch-30m-pn',
        [linkPickKey('be-spine')]: 'aec-generic-800g-pn',
      },
    };

    const expandSpy = vi.spyOn(connectionsMod, 'expandTopoConnections');
    const streamSpy = vi.spyOn(connectionsMod, 'streamTopoConnectionsCsv');
    try {
      const html0 = renderToStaticMarkup(
        <TopoBomPane
          lib={lib}
          topo={v}
          hardware={hw}
          source={currentSrc}
          settings={settings}
          filename="cluster-su"
          height={320}
          onChange={() => {}}
        />,
      );

      // 1. Single unified view: header `Estimated BOM From Virtual Topo`, zero sub-tabs (`Port Connections` removed).
      expect(html0).toContain('<h2>Estimated BOM From Virtual Topo</h2>');
      expect(html0).not.toContain('class="subtabs"');
      expect(html0).not.toContain('Port Connections');
      expect(expandSpy).not.toHaveBeenCalled();
      expect(streamSpy).not.toHaveBeenCalled();

      // 2. Three stacked sections in exact order: `Hardware per group` -> `Device BOM` -> `Link BOM`.
      const hwIdx = html0.indexOf('<h3>Hardware per group</h3>');
      const devIdx = html0.indexOf('<h3>Device BOM</h3>');
      const linkIdx = html0.indexOf('<h3>Link BOM</h3>');
      expect(hwIdx).toBeGreaterThan(-1);
      expect(devIdx).toBeGreaterThan(hwIdx);
      expect(linkIdx).toBeGreaterThan(devIdx);

      // 3. `Device BOM` excludes cables completely (`>Cable<` category cell never appears inside `Device BOM`).
      const deviceBomSlice = html0.slice(devIdx, linkIdx);
      expect(deviceBomSlice).toContain('>Optic<');
      expect(deviceBomSlice).not.toContain('>Cable<');
      expect(deviceBomSlice).not.toContain('800G OSFP AEC');
      expect(deviceBomSlice).not.toContain('MPO-12 SMF');

      // 4. `Link BOM` renders all 4 link specs, including `peer-link` with no `cable` set (`no cable` selected + compatible options).
      const linkBomSlice = html0.slice(linkIdx);
      expect(html0).toContain('>Export BOM CSV<');
      expect(html0).toContain('>Export Connections CSV<');
      expect(html0).not.toContain('>Export CSV<');
      expect(html0).not.toContain('>Export Link BOM CSV<');
      expect(linkBomSlice).toContain('aria-label="Cable for srv-be"');
      expect(linkBomSlice).toContain('aria-label="Cable for srv-fe"');
      expect(linkBomSlice).toContain('aria-label="Cable for be-spine"');
      expect(linkBomSlice).toContain('aria-label="Cable for peer-link"');
      expect(linkBomSlice).toContain('Generic Fiber Co FBR-MPO12-SMF-5M');
      expect(linkBomSlice).toContain('Generic Fiber Co FBR-MPO12-SMF-30M');
      expect(linkBomSlice).toContain('Generic Optics Co CAB-AEC-800G-2M');

      // 5. Selecting `aec-800g` on `peer-link` via `<select aria-label="Cable for peer-link">` rewrites `topo[3].cable` in YAML,
      //    and picking a distinct 9W/end SKU (`aec-generic-800g-5m-pn`) on `peer-link` keeps `be-spine` on its 6W/end SKU.
      const bom0 = estimateTopoBom(lib, v, settings);
      // Initial Cables stat = 256 + 128 + 64 + 0 = 448
      expect(html0).toContain('<div class="stat-label">Cables</div><div class="stat-value">448</div>');

      const connTree0 = TopoConnectionsSection({
        lib,
        topo: v,
        hardware: hw,
        totalLinks: bom0.links,
        cableBom: bom0.cableBom,
        filename: 'cluster-su',
        yamlValid: true,
        onLinkCable: (idx, cableId) => {
          currentSrc = setLinkField(currentSrc, idx, ['cable'], cableId);
        },
        onPick: (key, itemId, cableId) => {
          settings = { ...settings, items: withTopoBomPick(v, settings.items, key, itemId, cableId) };
        },
      });

      const peerCableSelect = findSelectByAriaLabel(connTree0, 'Cable for peer-link');
      expect(peerCableSelect).toBeDefined();
      expect(peerCableSelect?.disabled).toBe(false);
      expect(peerCableSelect?.value).toBe('');
      peerCableSelect!.onChange!({ target: { value: 'aec-800g' } });

      v = parseVirtual(currentSrc);
      hw = topoHardware(lib, v);
      expect(v.links[3]).toMatchObject({ name: 'peer-link', cable: 'aec-800g', links: 32 });

      // Pick the 9W/end SKU (`18 W/pcs`) on `peer-link` while `be-spine` keeps the 6W/end SKU (`12 W/pcs`).
      const bom1 = estimateTopoBom(lib, v, settings);
      const connTree1 = TopoConnectionsSection({
        lib,
        topo: v,
        hardware: hw,
        totalLinks: bom1.links,
        cableBom: bom1.cableBom,
        filename: 'cluster-su',
        yamlValid: true,
        onLinkCable: (idx, cableId) => {
          currentSrc = setLinkField(currentSrc, idx, ['cable'], cableId);
        },
        onPick: (key, itemId, cableId) => {
          settings = { ...settings, items: withTopoBomPick(v, settings.items, key, itemId, cableId) };
        },
      });
      const peerPnSelect = findSelectByAriaLabel(connTree1, 'Cable PN for peer-link');
      expect(peerPnSelect).toBeDefined();
      peerPnSelect!.onChange!({ target: { value: 'aec-generic-800g-5m-pn' } });

      const bom2 = estimateTopoBom(lib, v, settings);
      expect(bom2.cableBom.find((r) => r.link === 'be-spine')).toMatchObject({
        itemId: 'aec-generic-800g-pn',
        vendorModel: 'Generic Optics Co CAB-AEC-800G-2M',
        qty: 64,
        unitW: 12,
        totalW: 768,
      });
      expect(bom2.cableBom.find((r) => r.link === 'peer-link')).toMatchObject({
        itemId: 'aec-generic-800g-5m-pn',
        vendorModel: 'Generic Interconnect Co CAB-AEC-800G-5M',
        qty: 32,
        unitW: 18,
        totalW: 576,
      });

      // Verify `StatGrid` `Cables` (256 + 128 + 64 + 32 = 480) and `Typical power` (Device BOM power + 768 + 576, zero double-counting).
      const expectedDevicePower = bom2.lines.reduce((w, l) => w + lineTotalW(l), 0);
      const expectedTotalPower = expectedDevicePower + 768 + 576;
      const html2 = renderToStaticMarkup(
        <TopoBomPane
          lib={lib}
          topo={v}
          hardware={hw}
          source={currentSrc}
          settings={settings}
          filename="cluster-su"
          height={320}
          onChange={() => {}}
        />,
      );
      expect(html2).toContain('<div class="stat-label">Cables</div><div class="stat-value">480</div>');
      expect(html2).toContain(`<div class="stat-label">Typical power</div><div class="stat-value">${formatPower(expectedTotalPower)}</div>`);

      // 6. Unified `Export BOM CSV` (`<filename>-bom.csv`) and `Export Connections CSV` (`<filename>-connections.csv`) in `.topo-bom-head`.
      const downloads: { filename: string; text: string; mime?: string }[] = [];
      const actionsTree0 = TopoBomActions({
        lib,
        topo: parseVirtual(initialSrc),
        bom: bom0,
        filename: 'cluster-su',
        download: (fn, text, mime) => downloads.push({ filename: fn, text, mime }),
      });
      // When `peer-link` has no cable set (`bom0`), unified BOM CSV includes `peer-link (no cable)` placeholder!
      findButtonByText(actionsTree0, 'Export BOM CSV')!.onClick!();
      expect(downloads).toHaveLength(1);
      expect(downloads[0].filename).toBe('cluster-su-bom.csv');
      expect(downloads[0].mime).toBe('text/csv');
      expect(downloads[0].text.split('\n')[0]).toBe('Item,Category,Vendor / Model (PN),Qty,Derivation,Power/pcs,Total W');
      expect(downloads[0].text).toContain('peer-link (no cable),Cable,,32,peer-link 32,0,0');

      const actionsTree2 = TopoBomActions({
        lib,
        topo: v,
        hardware: hw,
        bom: bom2,
        filename: 'cluster-su',
        download: (fn, text, mime) => downloads.push({ filename: fn, text, mime }),
      });
      findButtonByText(actionsTree2, 'Export BOM CSV')!.onClick!();
      expect(downloads).toHaveLength(2);
      expect(downloads[1].filename).toBe('cluster-su-bom.csv');
      expect(downloads[1].text).toContain(',Switch,');
      expect(downloads[1].text).toContain(',Optic,');
      expect(downloads[1].text).toContain('MPO-12F to MPO-12F SMF patch (12F, Type B)');
      expect(downloads[1].text).toContain('Generic Fiber Co FBR-MPO12-SMF-5M,256,srv-be 256,0,0');
      expect(downloads[1].text).toContain('Generic Fiber Co FBR-MPO12-SMF-30M,128,srv-fe 128,0,0');
      expect(downloads[1].text).toContain('800G OSFP AEC,Cable,Generic Optics Co CAB-AEC-800G-2M,64,be-spine 64,12,768');
      expect(downloads[1].text).toContain('800G OSFP AEC,Cable,Generic Interconnect Co CAB-AEC-800G-5M,32,peer-link 32,18,576');

      expect(expandSpy).not.toHaveBeenCalled();
      expect(streamSpy).not.toHaveBeenCalled();
      findButtonByText(actionsTree2, 'Export Connections CSV')!.onClick!();
      expect(expandSpy).not.toHaveBeenCalled();
      expect(streamSpy).toHaveBeenCalledTimes(1);

      // In-flight streaming state disables the button and displays live percentage progress, preventing duplicate clicks:
      const inFlightTree = TopoBomActions({
        lib,
        topo: v,
        hardware: hw,
        bom: bom2,
        filename: 'cluster-su',
        exportingProgress: 42,
        download: (fn, text, mime) => downloads.push({ filename: fn, text, mime }),
      });
      const inFlightBtn = findButtonByText(inFlightTree, 'Exporting Connections (42%)…')!;
      expect(inFlightBtn).toBeDefined();
      expect(inFlightBtn.disabled).toBe(true);
      inFlightBtn.onClick!();
      expect(streamSpy).toHaveBeenCalledTimes(1);
      expect(downloads).toHaveLength(3);
      expect(downloads[2].filename).toBe('cluster-su-connections.csv');
      const csvLines = downloads[2].text.split('\n');
      expect(csvLines[0]).toMatch(/,Speed,Cable ID,Cable,Cable PN$/);
      expect(csvLines).toHaveLength(481); // header + all 480 connections
      expect(downloads[2].text).toContain('srv-be,dc9-gpu-001,srv,compute,be,be1a,be/1 (lane a),2x400G,');
      expect(downloads[2].text).toContain(',srv-be-001,"MPO-12F to MPO-12F SMF patch (12F, Type B)",Generic Fiber Co FBR-MPO12-SMF-5M');
      expect(downloads[2].text).toContain(',srv-fe-001,"MPO-12F to MPO-12F SMF patch (12F, Type B)",Generic Fiber Co FBR-MPO12-SMF-30M');
      expect(downloads[2].text).toContain('be-spine,dc9-core-leaf-01,core_leaf,core-leaf,up,osfp5,osfp/5,1x800G,,dc9-spine-02');
      expect(downloads[2].text).toContain(',be-spine-01,800G OSFP AEC,Generic Optics Co CAB-AEC-800G-2M');
      expect(downloads[2].text).toContain(',peer-link-01,800G OSFP AEC,Generic Interconnect Co CAB-AEC-800G-5M');

      const connTree2 = TopoConnectionsSection({
        lib,
        topo: v,
        hardware: hw,
        totalLinks: bom2.links,
        cableBom: bom2.cableBom,
        filename: 'cluster-su',
        yamlValid: true,
        onLinkCable: (idx, cableId) => {
          currentSrc = setLinkField(currentSrc, idx, ['cable'], cableId);
        },
        onPick: () => {},
      });

      // Clearing `peer-link` cable back to `""` (`no cable`) removes `cable:` from `topo[3]` in YAML.
      findSelectByAriaLabel(connTree2, 'Cable for peer-link')!.onChange!({ target: { value: '' } });
      expect(parseVirtual(currentSrc).links[3].cable).toBeUndefined();

      // 7. Broken YAML syntax disables every `Cable` `<select>` with `title="Fix the YAML problems first"`,
      //    and incompatible / unknown cable IDs preserve fallback `<option>` labels in `Link BOM`.
      const incompatUnknownSrc = setLinkField(setLinkField(initialSrc, 0, ['cable'], 'lc-smf'), 1, ['cable'], 'ghost-cable');
      const vBadCable = parseVirtual(incompatUnknownSrc);
      const brokenHtml = renderToStaticMarkup(
        <TopoBomPane
          lib={lib}
          topo={vBadCable}
          hardware={topoHardware(lib, vBadCable)}
          source={'schema: dc-lab/topology@1\nname: broken\ntopo: [ { unclosed\n'}
          settings={{}}
          filename="broken"
          height={260}
          onChange={() => {}}
        />,
      );
      expect(brokenHtml).toMatch(/<select[^>]*aria-label="Cable for srv-be"[^>]*title="Fix the YAML problems first"[^>]*disabled=""/);
      expect(brokenHtml).toContain(`${lib.cableMedia.get('lc-smf')!.name} (incompatible)`);
      expect(brokenHtml).toContain('ghost-cable (unknown)');

      // 8. Empty `topo:` renders `"No links defined."` and disables `Export Connections CSV`.
      const emptyTopo = parseVirtual('schema: dc-lab/topology@1\nname: empty\ndevice_set_groups:\n  a: { role: compute, count: 2, ports: { p: e1 } }\n');
      const emptyHtml = renderToStaticMarkup(
        <TopoBomPane
          lib={lib}
          topo={emptyTopo}
          settings={{}}
          filename="empty"
          height={240}
          onChange={() => {}}
        />,
      );
      expect(emptyHtml).toContain('No links defined.');
      expect(emptyHtml).toMatch(/<button[^>]*disabled=""[^>]*>Export Connections CSV<\/button>/);

      // 9. `server-t0` 4x4 cross-fanout UI check across `LinkPanel` + `Link BOM` + `Export Connections CSV`:
      //    offers only `mpo8-4x4-shuffle-smf`, marks `mpo8-smf` `(incompatible)` with `Qty = 0`, and exports blank `Cable` / `Cable PN`.
      const fanout4x4Src = `schema: dc-lab/topology@1
name: shuffle-pod
device_set_groups:
  server:
    role: server
    count: 4
    device_type: gpu-tray-1ru-lc-4x800g
    ports:
      nic: { ports: "fe1{a-d}", optic: qsfp112-400g-dr4 }
  t0:
    role: tor
    count: 4
    device_type: switch-64x800g-osfp
    ports:
      down: { ports: "osfp1{a-d}", optic: osfp-800g-2xdr4-ihs }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo8-smf }
`;
      const fanoutLib = new Library(
        BUILTIN_CATALOG_FOR_TESTS,
        emptyProject(),
        [],
        {},
        {
          'gpu-tray-1ru-lc-4x800g': {
            defaultProfileId: 'default',
            breakoutProfiles: [
              { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
              { id: 'fe-4x100g', name: 'Frontend 4x100G', groupDefaults: { fe: { mode: '4x100G', reach: 'DR4' } }, overrides: {} },
            ],
          },
        },
      );
      const vFanout = parseVirtual(fanout4x4Src);
      const hwFanout = topoHardware(fanoutLib, vFanout);
      const linkPanelHtml = renderToStaticMarkup(
        <TopoInspector
          lib={fanoutLib}
          source={fanout4x4Src}
          virtual={vFanout}
          hardware={hwFanout}
          selection={{ kind: 'link', index: 0 }}
          onSelect={() => {}}
          onSource={() => {}}
        />,
      );
      expect(linkPanelHtml).toContain(`${fanoutLib.cableMedia.get('mpo8-smf')!.name} (incompatible)`);
      expect(linkPanelHtml).toContain('<option value="mpo8-4x4-shuffle-smf">4x MPO-8F to 4x MPO-8F SMF shuffle (32F, Type B)</option>');
      expect(linkPanelHtml).not.toContain('value="mpo12-smf"');
      expect(linkPanelHtml).not.toContain('value="mpo8-2x2-shuffle-smf"');
      expect(linkPanelHtml).not.toContain('value="mpo8-4x2-shuffle-smf"');

      const bomFanout = estimateTopoBom(fanoutLib, vFanout, {});
      expect(bomFanout.cableBom[0].qty).toBe(0);
      const fanoutDownloads: { filename: string; text: string }[] = [];
      const fanoutConnTree = TopoConnectionsSection({
        lib: fanoutLib,
        topo: vFanout,
        hardware: hwFanout,
        totalLinks: bomFanout.links,
        cableBom: bomFanout.cableBom,
        filename: 'shuffle-pod',
        yamlValid: true,
        onPick: () => {},
        download: (fn, text) => fanoutDownloads.push({ filename: fn, text }),
      });
      const fanoutBomHtml = renderToStaticMarkup(fanoutConnTree);
      expect(fanoutBomHtml).toContain(`${fanoutLib.cableMedia.get('mpo8-smf')!.name} (incompatible)`);
      expect(fanoutBomHtml).toContain('<option value="mpo8-4x4-shuffle-smf">4x MPO-8F to 4x MPO-8F SMF shuffle (32F, Type B)</option>');
      expect(fanoutBomHtml).not.toContain('value="mpo12-smf"');
      expect(fanoutBomHtml).toContain('<div class="topo-cable-qty"><span>0</span></div>');

      const fanoutActions = TopoBomActions({
        lib: fanoutLib,
        topo: vFanout,
        hardware: hwFanout,
        bom: bomFanout,
        filename: 'shuffle-pod',
        download: (fn, text) => fanoutDownloads.push({ filename: fn, text }),
      });
      findButtonByText(fanoutActions, 'Export Connections CSV')!.onClick!();
      expect(fanoutDownloads).toHaveLength(1);
      const fanoutCsvLines = fanoutDownloads[0].text.split('\n');
      expect(fanoutCsvLines[0]).toMatch(/,Speed,Cable ID,Cable,Cable PN$/);
      expect(fanoutCsvLines).toHaveLength(17);
      expect(fanoutCsvLines.slice(1).every((line) => line.endsWith(',,,'))).toBe(true);
    } finally {
      expandSpy.mockRestore();
      streamSpy.mockRestore();
    }
  });
});
