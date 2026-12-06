import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { lineTotalW } from '../../domain/bom/types';
import type { ItemVariant } from '../../domain/items/types';
import { estimateTopoBom, linkPickKey, withTopoBomPick, type TopoBomSettings } from '../../domain/topo/bom';
import * as connectionsMod from '../../domain/topo/connections';
import { setLinkField } from '../../domain/topo/edit';
import * as hardwareMod from '../../domain/topo/hardware';
import { parseVirtual } from '../../domain/topo/virtual';
import * as yamlMod from '../../domain/topo/yaml';
import { formatPower } from '../../domain/units';
import { device, library, portGroup } from '../../test/builders';
import { findElements, render, selectOptionsOf } from '../../test/ui';
import { TopoBomActions, TopoBomPane } from './topo-bom';
import { TopoConnectionsSection } from './topo-connections';
import { TopoInspector } from './topo-inspector';

afterEach(() => {
  vi.restoreAllMocks();
});

function findReactButton(node: ReactNode, text: string) {
  return findElements(
    node,
    (el) => typeof el.props.onClick === 'function' && el.props.children === text,
  )[0]?.props as { disabled?: boolean; onClick?: () => void } | undefined;
}

function findReactSelect(node: ReactNode, ariaLabel: string) {
  return findElements(
    node,
    (el) => el.type === 'select' && el.props['aria-label'] === ariaLabel,
  )[0]?.props as
    | {
        disabled?: boolean;
        title?: string;
        value?: string;
        onChange?: (e: { target: { value: string } }) => void;
      }
    | undefined;
}

function makeBomDevices() {
  const gpu = device({
    id: 'gpu-4x400g',
    name: 'GPU 4x400G',
    category: 'server',
    height: { units: 1 },
    power: { typicalW: 5400, maxW: 6600 },
    psus: undefined,
    ports: [
      portGroup({ id: 'be', label: 'BACKEND', formFactor: 'OSFP', count: 4, speedGbps: 400, lanes: 4, breakoutModes: ['2x200G', '4x100G'] }),
      portGroup({ id: 'fe', label: 'FRONTEND', formFactor: 'QSFP112', count: 4, speedGbps: 400, lanes: 4, breakoutModes: ['2x200G', '4x100G'] }),
    ],
    breakoutProfiles: [
      { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
      { id: 'fe-200g', name: 'Frontend 1x200G', groupDefaults: { fe: { mode: '1x200G', reach: 'DR4' } }, overrides: {} },
      { id: 'fe-4x100g', name: 'Frontend 4x100G', groupDefaults: { fe: { mode: '4x100G', reach: 'DR4' } }, overrides: {} },
    ],
  });
  const swOsfp = device({
    id: 'sw-64x800g',
    name: '64x800G OSFP Switch',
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
      { id: 'all-2x400g', name: 'All 2x400G, 2xDR4', groupDefaults: { osfp: { mode: '2x400G', reach: '2xDR4' } }, overrides: {} },
      { id: 'all-4x200g', name: 'All 4x200G, 2xDR4+', groupDefaults: { osfp: { mode: '4x200G', reach: '2xDR4+' } }, overrides: {} },
      { id: 'all-8x100g', name: 'All 8x100G', groupDefaults: { osfp: { mode: '8x100G', reach: '2xDR4+' } }, overrides: {} },
    ],
  });
  const swQsfpdd = device({
    id: 'sw-32x400g',
    name: '32x400G QSFP-DD Switch',
    category: 'switch',
    height: { units: 1 },
    power: { typicalW: 0, maxW: 0 },
    ports: [portGroup({ id: 'qsfpdd', label: 'QSFP-DD', formFactor: 'QSFP-DD', count: 32, speedGbps: 400, lanes: 8 })],
  });
  return { gpu, swOsfp, swQsfpdd };
}

describe('TopoBomPane, TopoConnectionsSection, and TopoBomActions', () => {
  it('memoizes compatibleLinkCables in TopoBomPane and TopoInspector across unrelated re-renders', async () => {
    const { gpu, swOsfp } = makeBomDevices();
    const lib = library({ devices: [gpu, swOsfp] });
    const multiTierTopo = `schema: dc-lab/topology@1
name: clos-pod
device_set_groups:
  server:
    role: server
    count: 64
    partitions:
      - { key: pod, count: 4 }
      - { key: su, count: 4, per: [pod] }
    device_type: ${gpu.id}
    ports: { nic: { ports: "fe1{a-d}", optic: qsfp112-400g-dr4 } }
  t0:
    role: tor
    count: 64
    partitions:
      - { key: pod, count: 4 }
      - { key: su, count: 4, per: [pod] }
    device_type: ${swOsfp.id}
    ports:
      down: { ports: "osfp1{a-d}", optic: osfp-800g-2xdr4-ihs }
      up:   { ports: "osfp2{a-d}", optic: osfp-800g-2xdr4-ihs }
  t1:
    role: leaf
    count: 16
    partitions:
      - { key: pod, count: 4 }
    device_type: ${swOsfp.id}
    ports:
      down: { ports: "osfp{1-4}{a-d}", optic: osfp-800g-2xdr4-ihs }
      up:   { ports: "osfp{5-8}{a-d}", optic: osfp-800g-2xdr4-ihs }
  t2:
    role: spine
    count: 4
    device_type: ${swOsfp.id}
    ports:
      down: { ports: "osfp{1-16}{a-d}", optic: osfp-800g-2xdr4-ihs }
topo:
  - { name: server-t0, from: { group: server, key: "\${pod}-\${su}", ports: nic }, to: { group: t0, key: "\${pod}-\${su}", ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo8-4x4-shuffle-smf }
  - { name: t0-t1, from: { group: t0, key: "\${pod}", ports: up }, to: { group: t1, key: "\${pod}", ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo8-4x4-shuffle-smf }
  - { name: t1-t2, from: { group: t1, ports: up }, to: { group: t2, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo8-4x4-shuffle-smf }
`;
    const virtual = parseVirtual(multiTierTopo);
    const hw = hardwareMod.topoHardware(lib, virtual);
    const compatSpy = vi.spyOn(hardwareMod, 'compatibleLinkCables');

    const makeEl = (filename: string, yamlValid: boolean, height: number) => (
      <div>
        <TopoInspector
          lib={lib}
          source={multiTierTopo}
          virtual={virtual}
          hardware={hw}
          selection={{ kind: 'link', index: 0 }}
          onSelect={() => {}}
          onSource={() => {}}
        />
        <TopoBomPane
          lib={lib}
          topo={virtual}
          hardware={hw}
          yamlValid={yamlValid}
          settings={{}}
          onChange={() => {}}
          filename={filename}
          height={height}
        />
      </div>
    );

    const { rerender } = await render(makeEl('clos-pod', true, 300));
    expect(compatSpy).toHaveBeenCalledTimes(4);
    compatSpy.mockClear();

    const yamlSpy = vi.spyOn(yamlMod, 'parseYaml');
    rerender(makeEl('clos-pod-renamed', false, 420));
    rerender(makeEl('clos-pod-renamed', true, 520));
    expect(compatSpy).toHaveBeenCalledTimes(0);
    expect(yamlSpy).toHaveBeenCalledTimes(0);
  });

  it('renders unified Device BOM + Link BOM pane, supports inline Cable and per-link SKU pickers, exports CSVs, disables on broken/empty YAML, and checks 4x4 fanout UI', () => {
    const { gpu, swOsfp } = makeBomDevices();
    const variants: ItemVariant[] = [
      {
        id: 'aec-generic-800g-pn',
        name: '800G Active Cable 2m PN',
        target: 'cable',
        itemId: 'aec-800g',
        vendor: 'Generic Optics Co',
        model: 'CAB-AEC-800G-2M',
        properties: {},
        specs: { typicalW: 6 },
      },
      {
        id: 'aec-generic-800g-5m-pn',
        name: '800G Active Cable 5m PN',
        target: 'cable',
        itemId: 'aec-800g',
        vendor: 'Generic Interconnect Co',
        model: 'CAB-AEC-800G-5M',
        properties: {},
        specs: { typicalW: 9 },
      },
      {
        id: 'mpo12-patch-pn',
        name: 'MPO-12 Patch 5m PN',
        target: 'cable',
        itemId: 'mpo12-smf',
        vendor: 'Generic Fiber Co',
        model: 'FBR-MPO12-SMF-5M',
        properties: {},
      },
      {
        id: 'mpo12-patch-30m-pn',
        name: 'MPO-12 Patch 30m PN',
        target: 'cable',
        itemId: 'mpo12-smf',
        vendor: 'Generic Fiber Co',
        model: 'FBR-MPO12-SMF-30M',
        properties: {},
      },
    ];
    const lib = library({ devices: [gpu, swOsfp], variants });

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
    device_type: ${gpu.id}
    ports:
      be: { ports: "be{1-4}", optic: osfp-400g-dr4 }
      fe: { ports: "fe{1-4}", optic: qsfp112-400g-dr4-2km }
  be_sw:
    role: rail-leaf
    count: 8
    id_format: "{dc.id}-be-sw-{device.index:2}"
    partitions:
      - { key: su, count: 4 }
    device_type: ${swOsfp.id}
    ports:
      down: { ports: "osfp{1-32}{a,b}", optic: osfp-800g-2xdr4-ihs }
  fe_sw:
    role: fe-leaf
    count: 8
    id_format: "{dc.id}-fe-sw-{device.index:2}"
    partitions:
      - { key: su, count: 4 }
    device_type: ${swOsfp.id}
    ports:
      down: { ports: "osfp{1-32}{a,c}", optic: osfp-800g-2xdr4-ihs }
  core_leaf:
    role: core-leaf
    count: 8
    id_format: "{dc.id}-core-leaf-{device.index:2}"
    device_type: ${swOsfp.id}
    ports:
      up: osfp{1-8}
      peer: osfp{9-12}
  spine:
    role: spine
    count: 2
    id_format: "{dc.id}-spine-{device.index:2}"
    device_type: ${swOsfp.id}
    ports:
      down: osfp{1-32}
      peer: osfp{33-48}
topo:
  - { name: srv-be, from: { group: srv, key: "\${su}", ports: be }, to: { group: be_sw, key: "\${su}", ports: down }, pattern: { type: mesh, per_pair: 2 }, cable: mpo12-smf }
  - { name: srv-fe, from: { group: srv, key: "\${su}", ports: fe }, to: { group: fe_sw, key: "\${su}", ports: down }, pattern: { type: mesh, per_pair: 2 }, cable: mpo12-smf }
  - { name: be-spine, from: { group: core_leaf, ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 4 }, cable: aec-800g }
  - { name: peer-link, from: { group: core_leaf, ports: peer }, to: { group: spine, ports: peer }, pattern: { type: mesh, per_pair: 2 } }
`;
    let currentSrc = initialSrc;
    let v = parseVirtual(currentSrc);
    expect(v.problems).toEqual([]);
    let hw = hardwareMod.topoHardware(lib, v);
    let settings: TopoBomSettings = {
      items: {
        [linkPickKey('srv-be')]: 'mpo12-patch-pn',
        [linkPickKey('srv-fe')]: 'mpo12-patch-30m-pn',
        [linkPickKey('be-spine')]: 'aec-generic-800g-pn',
      },
    };

    const expandSpy = vi.spyOn(connectionsMod, 'expandTopoConnections');
    const streamSpy = vi.spyOn(connectionsMod, 'streamTopoConnectionsCsv');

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

    expect(html0).toContain('<h2>Estimated BOM From Virtual Topo</h2>');
    expect(html0).not.toContain('class="subtabs"');
    expect(html0).not.toContain('Port Connections');
    expect(expandSpy).not.toHaveBeenCalled();
    expect(streamSpy).not.toHaveBeenCalled();

    const hwIdx = html0.indexOf('<h3>Hardware per group</h3>');
    const devIdx = html0.indexOf('<h3>Device BOM</h3>');
    const linkIdx = html0.indexOf('<h3>Link BOM</h3>');
    expect(hwIdx).toBeGreaterThan(-1);
    expect(devIdx).toBeGreaterThan(hwIdx);
    expect(linkIdx).toBeGreaterThan(devIdx);

    const deviceBomSlice = html0.slice(devIdx, linkIdx);
    expect(deviceBomSlice).toContain('>Optic<');
    expect(deviceBomSlice).not.toContain('>Cable<');
    expect(deviceBomSlice).not.toContain('800G OSFP AEC');
    expect(deviceBomSlice).not.toContain('MPO-12 SMF');

    const linkBomSlice = html0.slice(linkIdx);
    expect(html0).toContain('>Export BOM CSV<');
    expect(html0).toContain('>Export Connections CSV<');
    expect(html0).not.toContain('>Export CSV<');
    expect(html0).not.toContain('>Export Link BOM CSV<');
    expect(linkBomSlice).toContain('aria-label="Cable for srv-be"');
    expect(linkBomSlice).toContain('aria-label="Cable for peer-link"');
    expect(linkBomSlice).toContain('Generic Fiber Co FBR-MPO12-SMF-5M');
    expect(linkBomSlice).toContain('Generic Fiber Co FBR-MPO12-SMF-30M');
    expect(linkBomSlice).toContain('Generic Optics Co CAB-AEC-800G-2M');

    const bom0 = estimateTopoBom(lib, v, settings);
    expect(html0).toContain('<div class="stat-label">Cables</div><div class="stat-value">576</div>');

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

    const peerCableSelect = findReactSelect(connTree0, 'Cable for peer-link');
    expect(peerCableSelect?.disabled).toBe(false);
    expect(peerCableSelect?.value).toBe('');
    peerCableSelect!.onChange!({ target: { value: 'aec-800g' } });

    v = parseVirtual(currentSrc);
    hw = hardwareMod.topoHardware(lib, v);
    expect(v.links[3]).toMatchObject({ name: 'peer-link', cable: 'aec-800g', links: 32 });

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
    findReactSelect(connTree1, 'Cable PN for peer-link')!.onChange!({ target: { value: 'aec-generic-800g-5m-pn' } });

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

    const expectedTotalPower = bom2.lines.reduce((w, l) => w + lineTotalW(l), 0) + 768 + 576;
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
    expect(html2).toContain('<div class="stat-label">Cables</div><div class="stat-value">608</div>');
    expect(html2).toContain(`<div class="stat-label">Typical power</div><div class="stat-value">${formatPower(expectedTotalPower)}</div>`);

    const downloads: { filename: string; text: string; mime?: string }[] = [];
    const actionsTree0 = TopoBomActions({
      lib,
      topo: parseVirtual(initialSrc),
      bom: bom0,
      filename: 'cluster-su',
      download: (fn, text, mime) => downloads.push({ filename: fn, text, mime }),
    });
    findReactButton(actionsTree0, 'Export BOM CSV')!.onClick!();
    expect(downloads).toHaveLength(1);
    expect(downloads[0]!.filename).toBe('cluster-su-bom.csv');
    expect(downloads[0]!.mime).toBe('text/csv');
    expect(downloads[0]!.text.split('\n')[0]).toBe('Item,Category,Vendor / Model (PN),Qty,Derivation,Power/pcs,Total W');
    expect(downloads[0]!.text).toContain('peer-link (no cable),Cable,,32,peer-link 32,0,0');

    const actionsTree2 = TopoBomActions({
      lib,
      topo: v,
      hardware: hw,
      bom: bom2,
      filename: 'cluster-su',
      download: (fn, text, mime) => downloads.push({ filename: fn, text, mime }),
    });
    findReactButton(actionsTree2, 'Export BOM CSV')!.onClick!();
    expect(downloads).toHaveLength(2);
    expect(downloads[1]!.text).toContain(',Switch,');
    expect(downloads[1]!.text).toContain(',Optic,');
    expect(downloads[1]!.text).toContain('Generic Fiber Co FBR-MPO12-SMF-5M,256,srv-be 256,0,0');
    expect(downloads[1]!.text).toContain('Generic Fiber Co FBR-MPO12-SMF-30M,256,srv-fe 256,0,0');
    expect(downloads[1]!.text).toContain('800G OSFP AEC,Cable,Generic Optics Co CAB-AEC-800G-2M,64,be-spine 64,12,768');
    expect(downloads[1]!.text).toContain('800G OSFP AEC,Cable,Generic Interconnect Co CAB-AEC-800G-5M,32,peer-link 32,18,576');

    expect(expandSpy).not.toHaveBeenCalled();
    expect(streamSpy).not.toHaveBeenCalled();
    findReactButton(actionsTree2, 'Export Connections CSV')!.onClick!();
    expect(expandSpy).not.toHaveBeenCalled();
    expect(streamSpy).toHaveBeenCalledTimes(1);

    const inFlightTree = TopoBomActions({
      lib,
      topo: v,
      hardware: hw,
      bom: bom2,
      filename: 'cluster-su',
      exportingProgress: 42,
      download: (fn, text, mime) => downloads.push({ filename: fn, text, mime }),
    });
    const inFlightBtn = findReactButton(inFlightTree, 'Exporting Connections (42%)…')!;
    expect(inFlightBtn.disabled).toBe(true);
    inFlightBtn.onClick!();
    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect(downloads).toHaveLength(3);
    expect(downloads[2]!.filename).toBe('cluster-su-connections.csv');
    const csvLines = downloads[2]!.text.split('\n');
    expect(csvLines[0]).toMatch(/,Speed,Cable ID,Cable,Cable PN$/);
    expect(csvLines).toHaveLength(609);
    expect(downloads[2]!.text).toContain('srv-be,dc9-gpu-001,srv,compute,be,be1,be/1,1x400G,');
    expect(downloads[2]!.text).toContain(',srv-be-001,"MPO-12F to MPO-12F SMF patch (12F, Type B)",Generic Fiber Co FBR-MPO12-SMF-5M');
    expect(downloads[2]!.text).toContain(',peer-link-01,800G OSFP AEC,Generic Interconnect Co CAB-AEC-800G-5M');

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
    findReactSelect(connTree2, 'Cable for peer-link')!.onChange!({ target: { value: '' } });
    expect(parseVirtual(currentSrc).links[3]!.cable).toBeUndefined();

    const incompatUnknownSrc = setLinkField(setLinkField(initialSrc, 0, ['cable'], 'lc-smf'), 1, ['cable'], 'ghost-cable');
    const vBadCable = parseVirtual(incompatUnknownSrc);
    const brokenHtml = renderToStaticMarkup(
      <TopoBomPane
        lib={lib}
        topo={vBadCable}
        hardware={hardwareMod.topoHardware(lib, vBadCable)}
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

    const emptyTopo = parseVirtual('schema: dc-lab/topology@1\nname: empty\ndevice_set_groups:\n  a: { role: compute, count: 2, ports: { p: e1 } }\n');
    const emptyHtml = renderToStaticMarkup(
      <TopoBomPane lib={lib} topo={emptyTopo} settings={{}} filename="empty" height={240} onChange={() => {}} />,
    );
    expect(emptyHtml).toContain('No links defined.');
    expect(emptyHtml).toMatch(/<button[^>]*disabled=""[^>]*>Export Connections CSV<\/button>/);

    const fanoutSrc = `schema: dc-lab/topology@1
name: shuffle-pod
device_set_groups:
  server: { role: server, count: 4, device_type: ${gpu.id}, ports: { nic: { ports: "fe1{a-d}", optic: qsfp112-400g-dr4 } } }
  t0: { role: tor, count: 4, device_type: ${swOsfp.id}, ports: { down: { ports: "osfp1{a-d}", optic: osfp-800g-2xdr4-ihs } } }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo8-smf }
`;
    const vFanout = parseVirtual(fanoutSrc);
    const hwFanout = hardwareMod.topoHardware(lib, vFanout);
    const linkPanelHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={fanoutSrc}
        virtual={vFanout}
        hardware={hwFanout}
        selection={{ kind: 'link', index: 0 }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(linkPanelHtml).toContain(`${lib.cableMedia.get('mpo8-smf')!.name} (incompatible)`);
    expect(linkPanelHtml).toContain('<option value="mpo8-4x4-shuffle-smf">4x MPO-8F to 4x MPO-8F SMF shuffle (32F, Type B)</option>');
    expect(linkPanelHtml).not.toContain('value="mpo12-smf"');

    const bomFanout = estimateTopoBom(lib, vFanout, {});
    expect(bomFanout.cableBom[0]!.qty).toBe(0);
    const fanoutDownloads: { filename: string; text: string }[] = [];
    const fanoutBomHtml = renderToStaticMarkup(
      TopoConnectionsSection({
        lib,
        topo: vFanout,
        hardware: hwFanout,
        totalLinks: bomFanout.links,
        cableBom: bomFanout.cableBom,
        filename: 'shuffle-pod',
        yamlValid: true,
        onPick: () => {},
        download: (fn, text) => fanoutDownloads.push({ filename: fn, text }),
      }),
    );
    expect(fanoutBomHtml).toContain(`${lib.cableMedia.get('mpo8-smf')!.name} (incompatible)`);
    expect(fanoutBomHtml).toContain('<div class="topo-cable-qty"><span>0</span></div>');

    const fanoutActions = TopoBomActions({
      lib,
      topo: vFanout,
      hardware: hwFanout,
      bom: bomFanout,
      filename: 'shuffle-pod',
      download: (fn, text) => fanoutDownloads.push({ filename: fn, text }),
    });
    findReactButton(fanoutActions, 'Export Connections CSV')!.onClick!();
    expect(fanoutDownloads).toHaveLength(1);
    const fanoutCsvLines = fanoutDownloads[0]!.text.split('\n');
    expect(fanoutCsvLines).toHaveLength(17);
    expect(fanoutCsvLines.slice(1).every((line) => line.endsWith(',,,'))).toBe(true);
  });

  it('renders inherited, conflicting, and oversubscribed shared-cage pool optics cleanly in TopoBomPane and TopoBomActions', () => {
    const { swOsfp, swQsfpdd } = makeBomDevices();
    const dr4Sku: ItemVariant = {
      id: 'sku-2xdr4-16w',
      name: 'Acme 2xDR4+',
      target: 'optic',
      itemId: 'osfp-800g-2xdr4-ihs',
      vendor: 'Acme',
      model: 'SKU-2XDR4',
      properties: {},
      specs: { typicalW: 16 },
    };
    const lib = library({ devices: [swOsfp, swQsfpdd], variants: [dr4Sku] });

    const stripedYaml = `schema: dc-lab/topology@1
name: acme-pod
device_set_groups:
  server: { role: server, count: 8, device_type: ${swQsfpdd.id}, ports: { nic: { ports: qsfpdd1, optic: qsfpdd-400g-dr4 } } }
  t0:
    role: tor
    count: 2
    device_type: ${swOsfp.id}
    ports:
      down: osfp{1-4}a
      up: { ports: "osfp{1-4}b", optic: osfp-800g-2xdr4-ihs }
  spine: { role: spine, count: 1, device_type: ${swQsfpdd.id}, ports: { down: { ports: "qsfpdd{1-8}", optic: qsfpdd-400g-dr4 } } }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: round-robin, per_pair: 1 } }
  - { name: t0-spine, from: { group: t0, ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 4 }, cable: mpo12-smf }
`;
    const v = parseVirtual(stripedYaml);
    const hw = hardwareMod.topoHardware(lib, v);
    const bomPaneHtml = renderToStaticMarkup(
      <TopoBomPane lib={lib} topo={v} hardware={hw} source={stripedYaml} settings={{}} filename="acme-pod" onChange={() => {}} />,
    );
    expect(bomPaneHtml).toContain('<div class="stat-label">Optics</div><div class="stat-value">24</div>');
    expect(bomPaneHtml).toContain('<div class="stat-label">Cables</div><div class="stat-value">8</div>');
    expect(bomPaneHtml).toContain('<td>down</td><td class="num">400G</td><td class="num">4</td><td class="num">4</td><td>800G OSFP 2xDR4+ IHS</td><td class="num">8</td>');
    expect(bomPaneHtml).toContain('<td>up</td><td class="num">400G</td><td class="num">4</td><td class="num">0</td><td>800G OSFP 2xDR4+ IHS</td><td class="num"></td>');
    expect(selectOptionsOf(bomPaneHtml, 'Cable for server-t0')).toEqual([
      'no cable',
      'MPO-12F to MPO-12F SMF patch (12F, Type B)',
      'MPO-8F to MPO-8F SMF patch (8F, Type B)',
    ]);

    const conflictYaml = `device_set_groups:
  server: { role: server, count: 8, device_type: ${swQsfpdd.id}, ports: { nic: { ports: qsfpdd1, optic: qsfpdd-400g-dr4 } } }
  t0:
    role: tor
    count: 2
    device_type: ${swOsfp.id}
    ports:
      down: { ports: "osfp{1-4}a", optic: osfp-800g-2xdr4-ihs }
      up:   { ports: "osfp{1-4}b", optic: osfp-800g-2xfr4-ihs }
  spine: { role: spine, count: 1, device_type: ${swQsfpdd.id}, ports: { down: { ports: "qsfpdd{1-8}", optic: qsfpdd-400g-fr4 } } }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: round-robin, per_pair: 1 }, cable: mpo12-smf }
  - { name: t0-spine, from: { group: t0, ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 4 }, cable: lc-smf }
`;
    const vConf = parseVirtual(conflictYaml);
    const confHtml = renderToStaticMarkup(
      <TopoBomPane
        lib={lib}
        topo={vConf}
        hardware={hardwareMod.topoHardware(lib, vConf)}
        source={conflictYaml}
        settings={{}}
        filename="conflict"
        onChange={() => {}}
      />,
    );
    expect(confHtml).toContain('800G OSFP 2xFR4 IHS (incompatible)');
    expect(confHtml).toContain('LC to LC SMF duplex patch (2F) (incompatible)');
    expect(confHtml).toContain('<div class="stat-label">Cables</div><div class="stat-value">8</div>');

    const oversubYaml = `schema: dc-lab/topology@1
name: oversub
device_set_groups:
  server: { role: server, count: 8, device_type: ${swQsfpdd.id}, ports: { nic: { ports: "p{1-2}", optic: qsfpdd-400g-dr4 } } }
  t0:
    role: tor
    count: 2
    device_type: ${swOsfp.id}
    ports:
      down: etp{1-4}a
      up: { ports: "etp{1-4}b", optic: osfp-800g-2xdr4-ihs }
  spine: { role: spine, count: 2, device_type: ${swQsfpdd.id}, ports: { down: { ports: "p{1-2}", optic: qsfpdd-400g-dr4 } } }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: round-robin, per_pair: 1 }, cable: mpo12-smf }
  - { name: t0-spine, from: { group: t0, ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-smf }
`;
    const vOver = parseVirtual(oversubYaml);
    const overHtml = renderToStaticMarkup(
      <TopoBomPane
        lib={lib}
        topo={vOver}
        hardware={hardwareMod.topoHardware(lib, vOver)}
        source={oversubYaml}
        settings={{ items: { 'osfp-800g-2xdr4-ihs': 'sku-2xdr4-16w' } }}
        filename="oversub"
        onChange={() => {}}
      />,
    );
    expect(overHtml).toContain('<div class="stat-label">Typical power</div><div class="stat-value">3.33 kW</div>');
    expect(overHtml).not.toContain('not set');
    expect(overHtml).toContain('<td class="num">8</td><td>t0 down 2 × 4</td><td class="num">16 W</td><td class="num">128 W</td>');

    const meshDownYaml = setLinkField(oversubYaml, 0, ['pattern', 'type'], 'mesh');
    const vMesh = parseVirtual(meshDownYaml);
    const meshHtml = renderToStaticMarkup(
      <TopoBomPane
        lib={lib}
        topo={vMesh}
        hardware={hardwareMod.topoHardware(lib, vMesh)}
        source={meshDownYaml}
        settings={{}}
        filename="oversub"
        onChange={() => {}}
      />,
    );
    expect(meshHtml).toContain('<div class="stat-label">Optics</div><div class="stat-value">28</div>');
    expect(meshHtml).toContain('<td>down</td><td class="num">400G</td><td class="num">≤ 4</td><td class="num">≤ 4</td><td>800G OSFP 2xDR4+ IHS</td><td class="num">≤ 8</td>');
  });
});
