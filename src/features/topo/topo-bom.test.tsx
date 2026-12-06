import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { newOptic } from '../../domain/optics/factory';
import { estimateTopoBom, unifiedTopoBomToCsv } from '../../domain/topo/bom';
import { connectionsToCsv, expandTopoConnections, streamTopoConnectionsCsv } from '../../domain/topo/connections';
import { addLink, setGroupField } from '../../domain/topo/edit';
import { topoHardware } from '../../domain/topo/hardware';
import { SAMPLE_TOPOLOGY } from '../../domain/topo/sample';
import { parseVirtual } from '../../domain/topo/virtual';
import { device, library, portGroup } from '../../test/builders';
import { decodeStream } from '../../test/stream';
import { clickButton, render } from '../../test/ui';
import { TopoBomActions, TopoBomPane } from './topo-bom';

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
