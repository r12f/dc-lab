import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newOptic } from '../../domain/optics/factory';
import { cableBomToCsv, deviceBomToCsv, estimateTopoBom, linkPickKey, topoBomColumns, unifiedTopoBomToCsv, type TopoBomSettings, withTopoBomPick } from '../../domain/topo/bom';
import * as connMod from '../../domain/topo/connections';
import { connectionsToCsv, expandTopoConnections, streamTopoConnectionsCsv } from '../../domain/topo/connections';
import { addLink, setGroupField, setLinkField } from '../../domain/topo/edit';
import { topoHardware } from '../../domain/topo/hardware';
import { SAMPLE_TOPOLOGY } from '../../domain/topo/sample';
import { parseVirtual } from '../../domain/topo/virtual';
import { device, library, portGroup, project } from '../../test/builders';
import { decodeStream } from '../../test/stream';
import { cleanup, click, clickButton, findElements, render, renderModule, selectOptionsOf } from '../../test/ui';
import { TopoBomActions, TopoBomPane, connectionsExportDisabledReason, deviceBomStem } from './topo-bom';
import { act, type ReactNode } from 'react';
import { DEVICE_TEMPLATES } from '../../domain/device/templates';
import type { ItemVariant } from '../../domain/items/types';
import type { PropertyDef } from '../../domain/properties/types';
import { useAppStore } from '../../state/store';
import { isTopoExportLocked, useTopoExport } from '../../state/topo-export';
import { installFakeDom, type FakeElement } from '../../test/dom';
import { BomTable } from '../../ui/bom-table';
import { lineTotalW } from '../../domain/bom/types';
import * as connectionsMod from '../../domain/topo/connections';
import * as hardwareMod from '../../domain/topo/hardware';
import * as yamlMod from '../../domain/topo/yaml';
import { formatPower } from '../../domain/units';
import { TopoConnectionsSection } from './topo-connections';
import { TopoInspector } from './topo-inspector';

function makeSwitch800() {
  return device({
    id: 'sw-64x800g',
    name: '64x800G OSFP Switch',
    category: 'switch',
    power: { typicalW: 1600, maxW: 2800 },
    ports: [
      portGroup({
        id: 'osfp',
        formFactor: 'OSFP',
        heatSink: 'IHS',
        count: 64,
        speedGbps: 800,
        lanes: 8,
        breakoutModes: ['2x400G', '4x200G'],
      }),
    ],
  });
}

function makeSwitch400() {
  return device({
    id: 'sw-32x400g',
    name: '32x400G QSFP-DD Switch',
    category: 'switch',
    power: { typicalW: 0, maxW: 0 },
    ports: [portGroup({ id: 'qsfpdd', formFactor: 'QSFP-DD', count: 32, speedGbps: 400, lanes: 8 })],
  });
}

describe('TopoBomPane and TopoBomActions', () => {
  it('displays incompatible optics/cables, excludes them from StatGrid totals, and exports BOM and Connections CSVs', async () => {
    const customOptic = {
      ...newOptic('new-optic', 'module'),
      name: 'Acme 800G OSFP DR8',
      formFactor: 'OSFP',
      heatSink: 'IHS' as const,
      speedGbps: 800,
      reach: 'DR8',
      fiberConnector: 'MPO-16',
      powerW: 16,
    };
    const lib = library({
      devices: [makeSwitch800(), makeSwitch400()],
      optics: [customOptic],
    });

    const initialYaml = `schema: dc-lab/topology@1
name: pod-fabric
device_set_groups:
  t0:    { role: tor,   count: 2, device_type: sw-64x800g, ports: { up:   { ports: osfp{1-64},  optic: new-optic } } }
  leaf:  { role: leaf,  count: 4, device_type: sw-64x800g, ports: { down: { ports: osfp{1-32},  optic: new-optic }, up: { ports: osfp{33-64}, optic: new-optic } } }
  spine: { role: spine, count: 2, device_type: sw-64x800g, ports: { down: { ports: osfp{1-64},  optic: new-optic } } }
topo:
  - { name: t0-leaf,    from: { group: t0,   ports: up }, to: { group: leaf,  ports: down }, pattern: { type: mesh, per_pair: 16 }, cable: mpo16-smf }
  - { name: leaf-spine, from: { group: leaf, ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 16 }, cable: mpo16-smf }
`;
    const downsizedYaml = setGroupField(initialYaml, 'leaf', ['device_type'], 'sw-32x400g');
    const v1 = parseVirtual(downsizedYaml);
    const hw1 = topoHardware(lib, v1);
    const bom1 = estimateTopoBom(lib, v1, {}, hw1);

    const bomPaneHtml = renderToStaticMarkup(
      <TopoBomPane
        lib={lib}
        topo={v1}
        hardware={hw1}
        source={downsizedYaml}
        settings={{}}
        filename="pod-fabric"
        onChange={() => {}}
      />,
    );
    expect(bomPaneHtml).toContain('<div class="stat-label">Optics</div><div class="stat-value">256</div>');
    expect(bomPaneHtml).toContain('<div class="stat-label">Cables</div><div class="stat-value">0</div>');
    expect(bomPaneHtml).toContain('<div class="stat-label">Typical power</div><div class="stat-value">10.50 kW</div>');
    expect(bomPaneHtml).toContain('Acme 800G OSFP DR8 (incompatible)');
    expect(bomPaneHtml).toContain('MPO-16F to MPO-16F SMF patch (16F, Type B) (incompatible)');

    const downloads: { filename: string; text: string }[] = [];
    const actionsView = await render(
      <TopoBomActions
        lib={lib}
        topo={v1}
        hardware={hw1}
        bom={bom1}
        filename="pod-fabric"
        download={(fn, text) => downloads.push({ filename: fn, text })}
      />,
    );
    clickButton(actionsView.container, 'Export BOM CSV');
    clickButton(actionsView.container, 'Export Connections CSV');

    expect(downloads[0]!.filename).toBe('pod-fabric-bom.csv');
    expect(downloads[0]!.text).toBe(unifiedTopoBomToCsv(lib, bom1));
    expect(downloads[1]!.filename).toBe('pod-fabric-connections.csv');
    const cablePnByLink = new Map(
      bom1.cableBom.map((row) => [row.linkIndex, row.perCable !== undefined ? row.vendorModel : '']),
    );
    expect(downloads[1]!.text).toBe(connectionsToCsv(expandTopoConnections(lib, v1, hw1), cablePnByLink));
    expect(
      decodeStream(streamTopoConnectionsCsv(lib, v1, { hardware: hw1, cablePnByLink, targetChunkBytes: 512 })),
    ).toBe(downloads[1]!.text);
  });

  it('renders OCS without 1x0G, overlapping-port incompatible cables, unkeyed-map exclusion, and uneven <= vs exact counts', () => {
    const ocs = device({
      id: 'ocs-lc',
      category: 'ocs',
      power: { typicalW: 0, maxW: 0 },
      ports: [portGroup({ id: 'lc', formFactor: 'LC', count: 16, speedGbps: 0, lanes: 2 })],
    });
    const srv800 = device({
      id: 'srv-800g',
      category: 'server',
      ports: [portGroup({ id: 'be', formFactor: 'OSFP', heatSink: 'IHS', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const lib = library({ devices: [makeSwitch800(), makeSwitch400(), srv800, ocs] });

    const ocsSrc = `schema: dc-lab/topology@1
name: ocs-spine
device_set_groups:
  t1:  { role: leaf, count: 4, device_type: sw-32x400g, ports: { up: { ports: "p{1-4}", optic: qsfpdd-400g-fr4 } } }
  ocs: { role: ocs,  count: 2, device_type: ocs-lc,     ports: { west: lc{1-8} } }
topo:
  - { name: t1-ocs, from: { group: t1, ports: up }, to: { group: ocs, ports: west }, pattern: { type: mesh, per_pair: 2 }, cable: lc-smf }
`;
    const vOcs = parseVirtual(ocsSrc);
    const ocsHtml = renderToStaticMarkup(
      <TopoBomPane
        lib={lib}
        topo={vOcs}
        hardware={topoHardware(lib, vOcs)}
        source={ocsSrc}
        settings={{}}
        filename="ocs-spine"
        height={300}
        onChange={() => {}}
      />,
    );
    expect(ocsHtml).toContain('LC to LC SMF duplex patch (2F)');
    expect(ocsHtml).not.toContain('(incompatible)');
    expect(ocsHtml).not.toContain('1x0G');

    const overlapV = parseVirtual(`device_set_groups:
  server: { role: server, count: 4, device_type: srv-800g,   ports: { nic: { ports: be{1-2}, optic: osfp-800g-dr4-ihs } } }
  t0:
    role: tor
    count: 2
    device_type: sw-64x800g
    ports:
      down: { ports: osfp{1-4}, optic: osfp-800g-dr4-ihs }
      up:   { ports: osfp{4-7}, optic: osfp-800g-dr4-ihs }
  t1: { role: spine, count: 2, device_type: sw-64x800g, ports: { down: { ports: osfp{1-4}, optic: osfp-800g-dr4-ihs } } }
topo:
  - { name: srv-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo12-smf }
  - { name: t0-t1,  from: { group: t0,     ports: up },  to: { group: t1, ports: down }, pattern: { type: mesh, per_pair: 2 }, cable: mpo12-smf }
`);
    const overlapHtml = renderToStaticMarkup(
      <TopoBomPane
        lib={lib}
        topo={overlapV}
        hardware={topoHardware(lib, overlapV)}
        settings={{}}
        filename="overlap"
        onChange={() => {}}
      />,
    );
    expect(overlapHtml).toContain('MPO-12F to MPO-12F SMF patch (12F, Type B) (incompatible)');
    expect(overlapHtml).toContain('<div class="stat-label">Cables</div><div class="stat-value">8</div>');

    const unkeyedMapSrc = addLink(SAMPLE_TOPOLOGY, {
      name: 'link',
      from: { group: 'server', ports: 'nic' },
      to: { group: 't0', ports: 'down' },
      pattern: { type: 'mesh', per_pair: 1 },
      map: [
        { from: ['1', '2'], to: '1' },
        { from: ['3', '4'], to: '2' },
      ],
      cable: 'dac-800g',
    }).source;
    const vUnkeyed = parseVirtual(unkeyedMapSrc);
    const unkeyedHtml = renderToStaticMarkup(
      <TopoBomPane
        lib={lib}
        topo={vUnkeyed}
        hardware={topoHardware(lib, vUnkeyed)}
        source={unkeyedMapSrc}
        settings={{}}
        filename="repro"
        onChange={() => {}}
      />,
    );
    expect(unkeyedHtml).not.toContain('8,192');

    const unevenRrSrc = `device_set_groups:
  leaf:  { role: leaf,  count: 16, device_type: sw-32x400g, partitions: [ { key: su, count: 2 } ],                  ports: { up:   { ports: "qsfpdd1",     optic: qsfpdd-400g-dr4 } } }
  spine: { role: spine, count: 6,  device_type: sw-32x400g, partitions: [ { key: su, sizes: { "1": 4, "2": 2 } } ], ports: { down: { ports: "qsfpdd{1-8}", optic: qsfpdd-400g-dr4 } } }
topo:
  - { name: leaf-spine, from: { group: leaf, key: "\${su}", ports: up }, to: { group: spine, key: "\${su}", ports: down }, pattern: { type: round-robin, per_pair: 1 }, cable: mpo12-smf }
`;
    const vRr = parseVirtual(unevenRrSrc);
    const rrHtml = renderToStaticMarkup(
      <TopoBomPane
        lib={lib}
        topo={vRr}
        hardware={topoHardware(lib, vRr)}
        source={unevenRrSrc}
        settings={{}}
        filename="uneven-rr"
        onChange={() => {}}
      />,
    );
    expect(rrHtml).toContain('<div class="stat-label">Optics</div><div class="stat-value">40</div>');
    expect(rrHtml).toContain(
      '<td>down</td><td class="num">400G</td><td class="num">≤ 4</td><td class="num">≤ 4</td><td>400G QSFP-DD DR4</td><td class="num">≤ 24</td>',
    );
    expect(rrHtml).toContain('leaf up 16 × 1 + spine down 6 × ≤4');

    const unevenMapSrc = `device_set_groups:
  t0: { role: tor,   count: 16, device_type: sw-32x400g, partitions: [ { key: su, sizes: { "1": 8, "2-3": 4 } } ], ports: { up:   { ports: "qsfpdd1",      optic: qsfpdd-400g-dr4 } } }
  t1: { role: spine, count: 2,  device_type: sw-32x400g, partitions: [ { key: pod, count: 2 } ],                   ports: { down: { ports: "qsfpdd{1-16}", optic: qsfpdd-400g-dr4 } } }
topo:
  - name: t0-t1
    from: { group: t0, key: "\${su}", ports: up }
    to:   { group: t1, key: "\${pod}", ports: down }
    map:
      - { from: ["1"], to: "1" }
      - { from: ["2", "3"], to: "2" }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo12-smf
`;
    const vMap = parseVirtual(unevenMapSrc);
    const mapHtml = renderToStaticMarkup(
      <TopoBomPane
        lib={lib}
        topo={vMap}
        hardware={topoHardware(lib, vMap)}
        source={unevenMapSrc}
        settings={{}}
        filename="uneven-map"
        onChange={() => {}}
      />,
    );
    expect(mapHtml).toContain('<div class="stat-label">Optics</div><div class="stat-value">32</div>');
    expect(mapHtml).toContain(
      '<td>down</td><td class="num">400G</td><td class="num">8</td><td class="num">8</td><td>400G QSFP-DD DR4</td><td class="num">16</td>',
    );
    expect(mapHtml).toContain('t0 up 16 × 1 + t1 down 2 × 8');
  });
});

const O = 'osfp-800g-2xdr4-ihs';

function makeOsfpSwitch(id = 'sw-osfp', typicalW = 1600) {
  return device({
    id,
    name: '64x800G OSFP Switch',
    category: 'switch',
    power: { typicalW, maxW: typicalW + 400 },
    ports: [
      portGroup({
        id: 'osfp',
        label: 'OSFP',
        formFactor: 'OSFP',
        heatSink: 'IHS',
        count: 64,
        speedGbps: 800,
        lanes: 8,
        breakoutModes: ['2x400G', '4x200G', '8x100G'],
      }),
    ],
    breakoutProfiles: [
      { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
      { id: 'w2', name: 'All 2x400G', groupDefaults: { osfp: { mode: '2x400G', opticId: O } }, overrides: {} },
    ],
  });
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function findButtonProps(
  node: unknown,
  label: string,
): { disabled?: boolean; title?: string; onClick?: () => void } | undefined {
  if (!node || typeof node !== 'object') return undefined;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findButtonProps(child, label);
      if (found) return found;
    }
    return undefined;
  }
  const el = node as { type?: unknown; props?: Record<string, unknown> };
  if (typeof el.type === 'function') {
    return findButtonProps((el.type as (p: Record<string, unknown>) => unknown)(el.props ?? {}), label);
  }
  if (el.type === 'button' && el.props?.children === label) {
    return el.props as { disabled?: boolean; title?: string; onClick?: () => void };
  }
  return findButtonProps(el.props?.children, label);
}

beforeEach(() => {
  useTopoExport.getState().cancel();
});

afterEach(() => {
  cleanup();
  useTopoExport.getState().cancel();
});

describe('TopoBomPane rendering, custom properties, and CSV exports', () => {
  const sw = makeOsfpSwitch();
  const vendorAec: ItemVariant = {
    id: 'vendora-aec-2m',
    name: 'VendorA 2m 800G AEC',
    target: 'cable',
    itemId: 'aec-800g',
    vendor: 'VendorA',
    model: 'CAB-AEC-800G-2M',
    properties: { sku: 'SKU-AEC-2M', cable_lead_days: 14 },
    specs: { typicalW: 12 },
  };
  const vendorSwitch: ItemVariant = {
    id: 'vendorb-sw-64p',
    name: 'VendorB 64x800G Switch',
    target: 'device',
    itemId: 'sw-osfp',
    vendor: 'VendorB',
    model: 'SW-64X800G',
    properties: { sku: 'SKU-SW-64P', dev_only_tag: 'RACK-MOUNT' },
  };
  const allDefs: PropertyDef[] = [
    { id: 'sku', name: 'SKU', type: 'text', appliesTo: ['device', 'optic', 'cable'], showInBom: true },
    { id: 'cable_lead_days', name: 'Lead time', type: 'number', unit: 'd', appliesTo: ['cable'], showInBom: true, defaultValue: 7 },
    { id: 'dev_only_tag', name: 'Mounting', type: 'text', appliesTo: ['device'], showInBom: true },
    { id: 'internal_note', name: 'Internal note', type: 'text', appliesTo: ['cable'], showInBom: false },
  ];

  it('includes Show in BOM custom properties in Link BOM and unified Export BOM CSV while omitting partial export buttons', () => {
    const proj = project({ devices: [sw], variants: [vendorAec, vendorSwitch], propertyDefs: allDefs });
    const lib = library(proj);
    const src = setLinkField(SAMPLE_TOPOLOGY, 0, ['cable'], 'aec-800g');
    const v = parseVirtual(src);
    const settings: TopoBomSettings = {
      items: { 'sw-osfp': 'vendorb-sw-64p', [linkPickKey('server-t0')]: 'vendora-aec-2m' },
    };
    const bom = estimateTopoBom(lib, v, settings);

    const initial = useAppStore.getInitialState();
    const prevProject = initial.project;
    try {
      Object.assign(initial, { project: proj });
      useAppStore.setState({ project: proj });

      const html = renderToStaticMarkup(
        <TopoBomPane
          lib={lib}
          topo={v}
          source={src}
          settings={settings}
          filename="example-backend"
          height={320}
          onChange={() => {}}
        />,
      );
      expect(html).toContain('>Export BOM CSV<');
      expect(html).toContain('>Export Connections CSV<');
      expect(html).not.toContain('>Export CSV<');
      expect(html).not.toContain('>Export Link BOM CSV<');

      const linkSlice = html.slice(html.indexOf('<h3>Link BOM</h3>'));
      expect(linkSlice).toContain('<th>SKU</th>');
      expect(linkSlice).toContain('<th>Lead time</th>');
      expect(linkSlice).not.toContain('<th>Mounting</th>');
      expect(linkSlice).not.toContain('<th>Internal note</th>');
      expect(linkSlice).toContain('<td>SKU-AEC-2M</td>');
      expect(linkSlice).toContain('<td>14 d</td>');
      expect(linkSlice).not.toContain('<td>7 d</td>');

      let exportedFilename = '';
      let exportedCsv = '';
      const actionsTree = TopoBomActions({
        lib,
        topo: v,
        bom,
        defs: allDefs,
        filename: 'example-backend',
        download: (fn, text) => {
          exportedFilename = fn;
          exportedCsv = text;
        },
      });
      const exportButtons = findElements(actionsTree, (el) => el.type === 'button');
      expect(exportButtons.length).toBeGreaterThanOrEqual(0);
      findButtonProps(actionsTree, 'Export BOM CSV')!.onClick!();

      expect(exportedFilename).toBe('example-backend-bom.csv');
      expect(exportedCsv.split('\n')[0]).toBe(
        'Item,Category,Vendor / Model (PN),SKU,Lead time,Mounting,Qty,Derivation,Power/pcs,Total W',
      );
      expect(exportedCsv).toContain(
        '800G OSFP AEC,Cable,VendorA CAB-AEC-800G-2M,SKU-AEC-2M,14 d,,512,server-t0 512,24,12288',
      );
      expect(exportedCsv).toContain('t0-t1 (no cable),Cable,,,,,128,t0-t1 128,0,0');
      expect(exportedCsv).toContain('t1-t2 (no cable),Cable,,,,,32,t1-t2 32,0,0');
      expect(unifiedTopoBomToCsv(lib, bom, allDefs)).toBe(exportedCsv);
      expect(cableBomToCsv(lib, bom.cableBom, allDefs)).toContain('SKU-AEC-2M,14 d,512,server-t0 512,24,12288');
    } finally {
      Object.assign(initial, { project: prevProject });
      useAppStore.setState({ project: prevProject });
    }
  });

  it('exports Device BOM CSV via BomTable Export CSV button while preserving Rack BOM columns', async () => {
    const proj = project({ devices: [sw], variants: [vendorAec, vendorSwitch], propertyDefs: allDefs });
    const lib = library(proj);
    const v = parseVirtual('device_set_groups:\n  leaf: { role: tor, count: 1024, device_type: sw-osfp, ports: { down: osfp{1-32} } }\n');
    const bom = estimateTopoBom(lib, v, { items: { 'sw-osfp': 'vendorb-sw-64p' } });
    const cols = topoBomColumns(allDefs);
    const expectedCsv = deviceBomToCsv(bom.lines, allDefs);
    const downloads: { filename: string; text: string; mime?: string }[] = [];

    const view = await renderModule(
      <div>
        <BomTable
          lines={bom.lines}
          filename={deviceBomStem('dev-csv-test')}
          columns={cols}
          itemsOf={(id) => lib.variants.of(id)}
          onPick={() => {}}
          download={(fn, text, mime) => downloads.push({ filename: fn, text, mime })}
        />
        <BomTable
          lines={bom.lines}
          filename="rack-design-1"
          download={(fn, text, mime) => downloads.push({ filename: fn, text, mime })}
        />
      </div>,
      { project: proj },
    );

    const buttons = view.container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Export CSV');
    expect(buttons).toHaveLength(2);
    click(buttons[0]);
    expect(downloads[0]).toEqual({ filename: 'dev-csv-test-device-bom.csv', text: expectedCsv, mime: 'text/csv' });

    click(buttons[1]);
    expect(downloads[1].filename).toBe('rack-design-1-bom.csv');
    expect(downloads[1].text.split('\n')[0]).toBe(
      'Item,Category,Vendor / Model (PN),SKU,Lead time,Mounting,Qty,SI may adjust,Unit W,Total W,Notes',
    );
  });

  it('renders ELSFP laser module totals, multi-connector housing cables, and incompatible shuffle labels', () => {
    const cpo = DEVICE_TEMPLATES.find((t) => t.id === 'switch-cpo')!.build('new-switch-cpo');
    cpo.ports[0].cableGender = 'male';
    cpo.breakoutProfiles = [
      {
        id: 'default',
        name: 'Default',
        groupDefaults: { data: { mode: '2x400G', reach: '2xDR4' }, els: { opticId: 'elsfp-laser' } },
        overrides: {},
      },
    ];
    const dualMmc = device({
      id: 'fh-dual-mmc',
      name: 'Dual-MMC Housing',
      category: 'patch-panel',
      ports: [
        portGroup({
          id: 'fm1',
          label: 'FM1',
          formFactor: 'MMC-16',
          count: 10,
          speedGbps: 0,
          lanes: 16,
          cableGender: 'male',
          connectorsPerPort: 2,
          passThrough: { rearId: 'rm1', rearLabel: 'RM1', rearCableGender: 'female' },
        }),
        portGroup({
          id: 'fm2',
          label: 'FM2',
          formFactor: 'MMC-16',
          count: 10,
          speedGbps: 0,
          lanes: 16,
          cableGender: 'male',
          connectorsPerPort: 2,
          passThrough: { rearId: 'rm2', rearLabel: 'RM2', rearCableGender: 'female' },
        }),
      ],
    });
    const lib = library({
      devices: [cpo, sw, dualMmc],
      variants: [
        {
          id: 'elsfp-laser-acme',
          name: 'Acme ELS-15W',
          target: 'optic',
          itemId: 'elsfp-laser',
          vendor: 'Acme',
          model: 'ELS-15W',
          specs: { typicalW: 15 },
          properties: {},
        },
      ],
    });

    const cpoYaml = `device_set_groups:
  t0: { role: tor, count: 2, device_type: new-switch-cpo, ports: { up: p{1-2}{a,b} } }
  t1: { role: leaf, count: 2, device_type: sw-osfp, ports: { down: { ports: "p{1-2}{a,b}", optic: ${O} } } }
topo:
  - { name: t0-t1, from: { group: t0, ports: up }, to: { group: t1, ports: down }, pattern: { type: mesh, per_pair: 2 }, cable: mmc16-2xmpo8-y-smf }
`;
    const vCpo = parseVirtual(cpoYaml);
    const cpoHtml = renderToStaticMarkup(
      <TopoBomPane
        lib={lib}
        topo={vCpo}
        hardware={topoHardware(lib, vCpo)}
        source={cpoYaml}
        settings={{ items: { 'elsfp-laser': 'elsfp-laser-acme' } }}
        filename="cpo-fabric"
        onChange={() => {}}
      />,
    );
    expect(cpoHtml).toContain('ELSFP external laser source');
    expect(cpoHtml).toContain('36');

    const unresolvedYaml = `device_set_groups:
  a: { role: tor, count: 1, device_type: missing-device, ports: { up: { ports: p1, optic: unknown-optic } } }
  b: { role: leaf, count: 1, device_type: sw-osfp, ports: { down: osfp1{a,b} } }
topo:
  - { name: a-b, from: { group: a, ports: up }, to: { group: b, ports: down }, pattern: { type: mesh, per_pair: 1 } }
`;
    const unresolvedHtml = renderToStaticMarkup(
      <TopoBomPane lib={lib} topo={parseVirtual(unresolvedYaml)} settings={{}} filename="unresolved" onChange={() => {}} />,
    );
    expect(unresolvedHtml).toContain('missing-device (unknown)');
    expect(unresolvedHtml).toContain('unknown-optic (unknown)');

    const fhYaml = `device_set_groups:
  leaf: { role: leaf, count: 1, device_type: sw-osfp, ports: { down: { ports: p{1-2}, optic: osfp-800g-dr4-ihs } } }
  fh1: { role: patch-panel, count: 1, device_type: fh-dual-mmc, ports: { front: [fm1_1, fm1_1], rear: rm1_{1-9}, rear2: rm2_1 } }
  fh2: { role: patch-panel, count: 1, device_type: fh-dual-mmc, ports: { rear: rm1_{1-9}, rear2: rm2_1 } }
topo:
  - { name: leaf-to-fh, from: { group: leaf, ports: down }, to: { group: fh1, ports: front }, pattern: { type: round-robin, per_pair: 2 }, cable: mmc16-2xmpo8-y-smf }
  - { name: fh-trunk-9x, from: { group: fh1, ports: rear }, to: { group: fh2, ports: rear }, pattern: { type: mesh, per_pair: 9 }, cable: mmc16-144f-trunk-smf }
  - { name: fh-patch-1, from: { group: fh1, ports: rear2 }, to: { group: fh2, ports: rear2 }, pattern: { type: mesh, per_pair: 1 }, cable: mmc-smf }
`;
    const vFh = parseVirtual(fhYaml);
    const fhHtml = renderToStaticMarkup(
      <TopoBomPane
        lib={lib}
        topo={vFh}
        hardware={topoHardware(lib, vFh)}
        source={fhYaml}
        settings={{}}
        filename="housing-repro"
        onChange={() => {}}
      />,
    );
    expect(fhHtml).not.toContain('(incompatible)');
    expect(fhHtml).toContain('MMC-16M to 2x MPO-8F SMF breakout (16F, Type B)');
    expect(fhHtml).toContain('leaf-to-fh 2 ÷ 2');
    expect(fhHtml).toContain('fh-trunk-9x 9 ÷ 9');
    expect(fhHtml).toContain('fh-patch-1 1');

    const badShuffleYaml = `device_set_groups:
  t0: { role: tor, count: 4, device_type: sw-osfp, ports: { up: { ports: osfp{1-2}{a,b}, optic: ${O} } } }
  t1: { role: leaf, count: 4, device_type: sw-osfp, ports: { down: { ports: osfp{1-2}{a,b}, optic: ${O} } } }
topo:
  - { name: t0-t1, from: { group: t0, ports: up }, to: { group: t1, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo8-4x4-shuffle-smf }
`;
    const vBad = parseVirtual(badShuffleYaml);
    const badHtml = renderToStaticMarkup(
      <TopoBomPane
        lib={lib}
        topo={vBad}
        hardware={topoHardware(lib, vBad)}
        source={badShuffleYaml}
        settings={{}}
        filename="shuffle-2x400g"
        onChange={() => {}}
      />,
    );
    expect(selectOptionsOf(badHtml, 'Cable for t0-t1')).toEqual([
      'no cable',
      '4x MPO-8F to 4x MPO-8F SMF shuffle (32F, Type B) (incompatible)',
      'MPO-12F to MPO-12F SMF patch (12F, Type B)',
      'MPO-8F to MPO-8F SMF patch (8F, Type B)',
    ]);
  });

  it('keeps Export Connections CSV enabled on 3.6M-link topologies without eager expansion and guards duplicate clicks', () => {
    const lib = library({ devices: [sw] });
    const yaml36m = `schema: dc-lab/topology@1
name: rail-scale
dc: { id: dc1 }
device_set_groups:
  t0:
    role: tor
    count: 60000
    id_format: "{dc.id}-su{su:4}-t0-{set.device.index:3}"
    partitions: [ { key: su, count: 1000 } ]
    device_type: sw-osfp
    ports: { up: { ports: "osfp{1-60}", optic: osfp-800g-dr8-ihs } }
  t1:
    role: leaf
    count: 60000
    id_format: "{dc.id}-su{su:4}-t1-{set.device.index:3}"
    partitions: [ { key: su, count: 1000 } ]
    device_type: sw-osfp
    ports: { down: { ports: "osfp{1-60}", optic: osfp-800g-dr8-ihs } }
topo:
  - { name: t0-t1, from: { group: t0, key: "\${su}", ports: up }, to: { group: t1, key: "\${su}", ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo16-smf }
`;
    const expandSpy = vi.spyOn(connMod, 'expandTopoConnections');
    const streamSpy = vi.spyOn(connMod, 'streamTopoConnectionsCsv');
    try {
      const t0 = performance.now();
      const v = parseVirtual(yaml36m);
      const hw = topoHardware(lib, v);
      const bom = estimateTopoBom(lib, v, {}, hw);
      expect(bom.links).toBe(3_600_000);
      expect(connectionsExportDisabledReason(0)).toBe('Define at least one link in topo to export connections.');
      expect(connectionsExportDisabledReason(bom.links)).toBeUndefined();

      const html = renderToStaticMarkup(
        <TopoBomPane lib={lib} topo={v} hardware={hw} source={yaml36m} settings={{}} filename="rail-scale" onChange={() => {}} />,
      );
      expect(performance.now() - t0).toBeLessThan(200);
      expect(expandSpy).not.toHaveBeenCalled();
      expect(streamSpy).not.toHaveBeenCalled();
      expect(html).toMatch(/<button[^>]*>Export BOM CSV<\/button>/);
      expect(html).toMatch(/<button[^>]*>Export Connections CSV<\/button>/);
      expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>Export Connections CSV<\/button>/);
      expect(html).not.toContain('links max');

      let locked = false;
      let startedCount = 0;
      const lockedDownloads: string[] = [];
      const actionsTree = TopoBomActions({
        lib,
        topo: parseVirtual(
          'device_set_groups:\n  a: { role: tor, count: 1, ports: { p: e1 } }\n  b: { role: leaf, count: 1, ports: { p: e1 } }\ntopo:\n  - { name: l1, from: { group: a, ports: p }, to: { group: b, ports: p }, pattern: { type: mesh, per_pair: 1 } }\n',
        ),
        bom: { lines: [], cableBom: [], links: 1 },
        filename: 'tiny',
        isExportLocked: () => locked,
        download: (fn) => {
          startedCount += 1;
          locked = true;
          lockedDownloads.push(fn);
        },
      });
      const btn = findButtonProps(actionsTree, 'Export Connections CSV')!;
      expect(btn.disabled).toBe(false);
      btn.onClick!();
      btn.onClick!();
      expect(startedCount).toBe(1);
      expect(lockedDownloads).toEqual(['tiny-connections.csv']);
    } finally {
      expandSpy.mockRestore();
      streamSpy.mockRestore();
    }
  });
});

describe('TopoBomPane streaming export error handling and cross-unmount single-flight lock', () => {
  const sw = makeOsfpSwitch();
  const lib = library({ devices: [sw] });
  const scale200kYaml = `schema: dc-lab/topology@1
name: pod-200k
dc: { id: dc1 }
device_set_groups:
  t0:
    role: tor
    count: 4000
    id_format: "{dc.id}-su{su:4}-t0-{set.device.index:2}"
    partitions: [ { key: su, count: 1000 } ]
    device_type: sw-osfp
    ports: { up: { ports: "osfp{1-50}", optic: osfp-800g-dr8-ihs } }
  t1:
    role: leaf
    count: 4000
    id_format: "{dc.id}-su{su:4}-t1-{set.device.index:2}"
    partitions: [ { key: su, count: 1000 } ]
    device_type: sw-osfp
    ports: { down: { ports: "osfp{1-50}", optic: osfp-800g-dr8-ihs } }
topo:
  - { name: t0-t1, from: { group: t0, key: "\${su}", ports: up }, to: { group: t1, key: "\${su}", ports: down }, pattern: { type: mesh, per_pair: 10 }, cable: mpo16-smf }
`;

  it('catches QuotaExceededError and NotAllowedError, aborts partial writables, and alerts the user', async () => {
    const v = parseVirtual(scale200kYaml);
    const hw = topoHardware(lib, v);
    const alerts: string[] = [];
    let abortedWritable = false;

    const view = await render(
      <TopoBomPane lib={lib} topo={v} hardware={hw} source={scale200kYaml} settings={{}} filename="pod-200k" onChange={() => {}} />,
    );
    Object.assign(view.doc.defaultView, {
      showOpenFilePicker: async () => [],
      showSaveFilePicker: async () => ({
        createWritable: async () => ({
          write: async () => {
            throw new DOMException('Disk full', 'QuotaExceededError');
          },
          close: async () => {},
          abort: async () => {
            abortedWritable = true;
          },
        }),
      }),
    });
    (globalThis as Record<string, unknown>).alert = (msg: string) => alerts.push(msg);

    const findExportConnBtn = () =>
      view.container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('Connections'))[0];

    await act(async () => {
      findExportConnBtn().click();
      await flushMicrotasks();
      await flushMicrotasks();
    });

    expect(abortedWritable).toBe(true);
    expect(alerts).toEqual(['Export Connections CSV failed: QuotaExceededError: Disk full']);
    expect(findExportConnBtn().textContent).toBe('Export Connections CSV');
    expect(findExportConnBtn().disabled).toBe(false);
    expect(view.container.queryAll((el) => el.getAttribute('role') === 'alert')[0]?.textContent).toBe(
      'Export Connections CSV failed: QuotaExceededError: Disk full',
    );

    view.doc.defaultView.showSaveFilePicker = async () => {
      throw new DOMException('User cancelled', 'AbortError');
    };
    await act(async () => {
      findExportConnBtn().click();
      await flushMicrotasks();
      await flushMicrotasks();
    });
    expect(alerts).toHaveLength(1);
    expect(isTopoExportLocked()).toBe(false);

    view.doc.defaultView.showSaveFilePicker = async () => {
      throw new DOMException('Permission denied', 'NotAllowedError');
    };
    await act(async () => {
      findExportConnBtn().click();
      await flushMicrotasks();
      await flushMicrotasks();
    });
    expect(alerts).toEqual([
      'Export Connections CSV failed: QuotaExceededError: Disk full',
      'Export Connections CSV failed: NotAllowedError: Permission denied',
    ]);
  });

  it('preserves export progress and single-flight lock across unmount/remount and cancels cleanly on setProject', async () => {
    const v = parseVirtual(scale200kYaml);
    const hw = topoHardware(lib, v);
    const alerts: string[] = [];

    let activeStreams = 0;
    let maxConcurrentStreams = 0;
    let writeCalls = 0;
    let releaseBlockedWrite: (() => void) | undefined;
    let writableAborted = false;

    const { doc, container: container1, restore } = installFakeDom();
    const { createRoot } = await import('react-dom/client');
    const prevProject = useAppStore.getState().project;
    let root1: ReturnType<typeof createRoot> | null = null;
    let root2: ReturnType<typeof createRoot> | null = null;

    try {
      Object.assign(doc.defaultView, {
        showOpenFilePicker: async () => [],
        showSaveFilePicker: async () => ({
          createWritable: async () => {
            activeStreams += 1;
            if (activeStreams > maxConcurrentStreams) maxConcurrentStreams = activeStreams;
            return {
              write: async () => {
                writeCalls += 1;
                if (writeCalls === 2) {
                  await new Promise<void>((resolve) => {
                    releaseBlockedWrite = resolve;
                  });
                }
              },
              close: async () => {
                activeStreams -= 1;
              },
              abort: async () => {
                writableAborted = true;
                activeStreams -= 1;
              },
            };
          },
        }),
      });
      (globalThis as Record<string, unknown>).alert = (msg: string) => alerts.push(msg);

      root1 = createRoot(container1 as unknown as Element);
      act(() => {
        root1!.render(
          <TopoBomPane lib={lib} topo={v} hardware={hw} source={scale200kYaml} settings={{}} filename="pod-200k" onChange={() => {}} />,
        );
      });

      const btnOn = (c: FakeElement) =>
        c.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('Connections'))[0];

      await act(async () => {
        btnOn(container1).click();
        await flushMicrotasks();
      });
      expect(activeStreams).toBe(1);
      expect(isTopoExportLocked()).toBe(true);
      expect(btnOn(container1).disabled).toBe(true);
      expect(btnOn(container1).textContent).toMatch(/^Exporting Connections \(\d+%\)…$/);

      act(() => {
        root1!.unmount();
      });
      root1 = null;

      const container2 = doc.createElement('div');
      doc.body.appendChild(container2);
      root2 = createRoot(container2 as unknown as Element);
      act(() => {
        root2!.render(
          <TopoBomPane lib={lib} topo={v} hardware={hw} source={scale200kYaml} settings={{}} filename="other-topo" onChange={() => {}} />,
        );
      });

      const remountedBtn = btnOn(container2);
      expect(remountedBtn.disabled).toBe(true);
      expect(remountedBtn.textContent).toMatch(/^Exporting Connections \(\d+%\)…$/);
      expect(remountedBtn.getAttribute('title')).toContain('Exporting pod-200k-connections.csv');

      remountedBtn.disabled = false;
      await act(async () => {
        remountedBtn.click();
        await flushMicrotasks();
      });
      expect(maxConcurrentStreams).toBe(1);
      expect(activeStreams).toBe(1);

      await act(async () => {
        useAppStore.getState().setProject(project({ name: 'Fresh Project' }));
        releaseBlockedWrite?.();
        await flushMicrotasks();
        await flushMicrotasks();
      });

      expect(writableAborted).toBe(true);
      expect(alerts).toEqual([]);
      expect(isTopoExportLocked()).toBe(false);
      expect(btnOn(container2).disabled).toBe(false);
      expect(btnOn(container2).textContent).toBe('Export Connections CSV');
    } finally {
      if (root1) act(() => root1!.unmount());
      if (root2) act(() => root2!.unmount());
      useAppStore.getState().setProject(prevProject);
      restore();
    }
  });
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
  afterEach(() => {
    vi.restoreAllMocks();
  });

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
