import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import type { DeviceDefinition } from '../device/types';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { estimateTopoBom, unifiedTopoBomToCsv } from '../topo/bom';
import { connectionsToCsv, expandTopoConnections, streamTopoConnectionsCsv } from '../topo/connections';
import { compatibleLinkCables, hardwareProblems, orientLinkCable, planLinkCables, topoHardware } from '../topo/hardware';
import { parseVirtual } from '../topo/virtual';
import { synthesizeDcLayoutFromTopo } from '../layout/from-topo';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { TopoBomPane } from '../../features/topo/topo-bom';

function decodeStream(chunks: Iterable<{ chunk: Uint8Array }>): string {
  const decoder = new TextDecoder();
  const parts: string[] = [];
  for (const { chunk } of chunks) {
    parts.push(decoder.decode(chunk, { stream: true }));
  }
  const tail = decoder.decode();
  if (tail) parts.push(tail);
  return parts.join('');
}

describe('Topo Builder multi-connector passive fiber housings and sidepod patch panels', () => {
  const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());

  it('validates mmc16-2xmpo8-y-smf breakout and computes exact 1-per-link receptacle and BOM quantities on fiber-housing-80xmmc16', () => {
    const source = `schema: dc-lab/topology@1
name: Housing Repro
device_set_groups:
  leaf:
    role: leaf
    count: 1
    device_type: switch-64x800g-osfp
    ports:
      down:
        ports: p{1-2}
        optic: osfp-800g-dr4-ihs
  fh1:
    role: patch-panel
    count: 1
    device_type: fiber-housing-80xmmc16
    ports:
      front: [fm1_1, fm1_1]
      rear: rm1_{1-9}
      rear2: rm2_1
  fh2:
    role: patch-panel
    count: 1
    device_type: fiber-housing-80xmmc16
    ports:
      rear: rm1_{1-9}
      rear2: rm2_1
topo:
  - name: leaf-to-fh
    from: { group: leaf, ports: down }
    to: { group: fh1, ports: front }
    pattern: { type: round-robin, per_pair: 2 }
    cable: mmc16-2xmpo8-y-smf
  - name: fh-trunk-9x
    from: { group: fh1, ports: rear }
    to: { group: fh2, ports: rear }
    pattern: { type: mesh, per_pair: 9 }
    cable: mmc16-144f-trunk-smf
  - name: fh-patch-1
    from: { group: fh1, ports: rear2 }
    to: { group: fh2, ports: rear2 }
    pattern: { type: mesh, per_pair: 1 }
    cable: mmc-smf
`;
    const v = parseVirtual(source);
    expect(v.problems).toEqual([]);
    const hw = topoHardware(lib, v);
    expect(hardwareProblems(lib, v, hw)).toEqual([]);

    expect(compatibleLinkCables(lib, v, v.links[0], hw).map((c) => c.id)).toContain('mmc16-2xmpo8-y-smf');
    // 2x4 shuffle only allocates 4F/pair, which cannot carry an 8F 800G DR4+ link on `leaf`:
    expect(
      orientLinkCable(lib, v, v.links[0], lib.cableMedia.get('mmc16-2x-to-mpo8-4x-shuffle-smf')!, hw).problem,
    ).toContain('carries at most 0 lanes per receptacle pair');

    const bom = estimateTopoBom(lib, v, {}, hw);
    expect(bom.cableBom.map((r) => ({ link: r.link, links: r.links, perCable: r.perCable, qty: r.qty, derivation: r.derivation }))).toEqual([
      { link: 'leaf-to-fh', links: 2, perCable: 2, qty: 1, derivation: 'leaf-to-fh 2 ÷ 2' },
      { link: 'fh-trunk-9x', links: 9, perCable: 9, qty: 1, derivation: 'fh-trunk-9x 9 ÷ 9' },
      { link: 'fh-patch-1', links: 1, perCable: 1, qty: 1, derivation: 'fh-patch-1 1' },
    ]);
    expect(bom.cableBom.reduce((s, r) => s + r.qty, 0)).toBe(3);

    const html = renderToStaticMarkup(
      <TopoBomPane
        lib={lib}
        topo={v}
        hardware={hw}
        source={source}
        settings={{}}
        filename="housing-repro"
        onChange={() => {}}
      />,
    );
    expect(html).not.toContain('(incompatible)');
    expect(html).toContain('MMC-16M to 2x MPO-8F SMF breakout (16F, Type B)');
    expect(html).toContain('leaf-to-fh 2 ÷ 2');
    expect(html).toContain('fh-trunk-9x 9 ÷ 9');
    expect(html).toContain('fh-patch-1 1');

    const bomCsv = unifiedTopoBomToCsv(lib, bom);
    expect(bomCsv).toContain('"MMC-16M to 2x MPO-8F SMF breakout (16F, Type B)",Cable,"Generic MMC-16M to 2x MPO-8F SMF breakout (16F, Type B)",1,leaf-to-fh 2 ÷ 2,0,0');
    expect(bomCsv).toContain('"9x MMC-16F to 9x MMC-16F SMF trunk (144F, Type B)",Cable,"Generic 9x MMC-16F to 9x MMC-16F SMF trunk (144F, Type B)",1,fh-trunk-9x 9 ÷ 9,0,0');
    expect(bomCsv).toContain('"MMC-16F to MMC-16F SMF patch (16F, Type B)",Cable,"Generic MMC-16F to MMC-16F SMF patch (16F, Type B)",1,fh-patch-1 1,0,0');

    const conns = expandTopoConnections(lib, v, hw);
    expect(conns).toHaveLength(12);
    expect(conns.map((c) => c.cableInstanceId)).toEqual([
      'leaf-to-fh-01',
      'leaf-to-fh-01',
      ...Array(9).fill('fh-trunk-9x-01'),
      'fh-patch-1-01',
    ]);
    const pnMap = new Map(bom.cableBom.map((r) => [r.linkIndex, r.perCable !== undefined ? r.vendorModel : '']));
    const connCsv = connectionsToCsv(conns, pnMap);
    const streamedCsv = decodeStream(streamTopoConnectionsCsv(lib, v, { hardware: hw, cablePnByLink: pnMap }));
    expect(streamedCsv).toBe(connCsv);

    // DC Layout synthesis uses exact cable quantities from `estimateTopoBom` (`1 + 1 + 1 = 3` cables total).
    const leafRack = newDesign('leaf-rack', 'Leaf Rack', 'network-42ru-600', 'LR');
    leafRack.placements.push(newPlacement('l1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 20, face: 'front' }));
    const fhRack = newDesign('fh-rack', 'FH Rack', 'network-42ru-600', 'FHR');
    fhRack.placements.push(newPlacement('p1', 'fiber-housing-80xmmc16', 'FH1', { kind: 'rack', position: 40, face: 'front' }));
    const synth = synthesizeDcLayoutFromTopo({
      lib,
      topo: v,
      rackDesigns: [leafRack, fhRack],
      groupRackDesignOverrides: { leaf: leafRack.id, fh1: fhRack.id, fh2: fhRack.id },
    });
    expect(synth.problems).toEqual([]);
    expect(synth.cableStats.crossRackCables + synth.cableStats.inRackCables).toBe(3);
  });

  it('supports indexed connector sub-ports (a, b, ...) up to connectorsPerPort and rejects out-of-range sub-ports', () => {
    const indexedSource = `schema: dc-lab/topology@1
name: Indexed Dual-MMC Housing
device_set_groups:
  leaf:
    role: leaf
    count: 1
    device_type: switch-64x800g-osfp
    ports:
      down:
        ports: p{1-4}
        optic: osfp-800g-dr4-ihs
  fh_dual:
    role: patch-panel
    count: 1
    device_type: fiber-housing-80xmmc16
    ports:
      front: [fm1_1a, fm1_1a, fm1_1b, fm1_1b]
      rear: rm1_{1-9}{a,b}
  fh_single:
    role: patch-panel
    count: 1
    device_type: fiber-housing-2ru-288xmmc16
    ports:
      rear: rt1_{1-18}
topo:
  - name: leaf-fh-y
    from: { group: leaf, ports: down }
    to: { group: fh_dual, ports: front }
    pattern: { type: round-robin, per_pair: 4 }
    cable: mmc16-2xmpo8-y-smf
  - name: dual-to-single-288f
    from: { group: fh_dual, ports: rear }
    to: { group: fh_single, ports: rear }
    pattern: { type: mesh, per_pair: 18 }
    cable: mmc16-288f-trunk-smf
`;
    const v = parseVirtual(indexedSource);
    const hw = topoHardware(lib, v);
    expect(v.problems).toEqual([]);
    expect(hardwareProblems(lib, v, hw)).toEqual([]);

    const bom = estimateTopoBom(lib, v, {}, hw);
    expect(bom.cableBom.map((r) => [r.link, r.perCable, r.qty, r.derivation])).toEqual([
      ['leaf-fh-y', 2, 2, 'leaf-fh-y 4 ÷ 2'],
      ['dual-to-single-288f', 18, 1, 'dual-to-single-288f 18 ÷ 18'],
    ]);
    // 18 connector sub-ports on `fh_dual.rear` sit in 9 dual-connector housing ports (`cages = 9`).
    const dualGroup = bom.groups.find((g) => g.group.name === 'fh_dual')!;
    expect(dualGroup.pools.find((p) => p.pool === 'front')).toMatchObject({ ports: 4, cages: 1 });
    expect(dualGroup.pools.find((p) => p.pool === 'rear')).toMatchObject({ ports: 18, cages: 9 });

    const conns = expandTopoConnections(lib, v, hw);
    expect(conns.slice(0, 4).map((c) => [c.toDevicePort, c.cableInstanceId])).toEqual([
      ['fm1/1.1', 'leaf-fh-y-01'],
      ['fm1/1.1', 'leaf-fh-y-01'],
      ['fm1/1.2', 'leaf-fh-y-02'],
      ['fm1/1.2', 'leaf-fh-y-02'],
    ]);
    expect(conns[4]).toMatchObject({
      fromDevicePort: 'rm1/1.1',
      toDevicePort: 'rt1/1',
      cableInstanceId: 'dual-to-single-288f-01',
    });
    expect(conns[21]).toMatchObject({
      fromDevicePort: 'rm1/9.2',
      toDevicePort: 'rt1/18',
      cableInstanceId: 'dual-to-single-288f-01',
    });
    const pnMap = new Map(bom.cableBom.map((r) => [r.linkIndex, r.perCable !== undefined ? r.vendorModel : '']));
    expect(decodeStream(streamTopoConnectionsCsv(lib, v, { hardware: hw, cablePnByLink: pnMap }))).toBe(
      connectionsToCsv(conns, pnMap),
    );

    // Connector `c` (`lane = 2`) on a 2-connector port (`fiber-housing-80xmmc16`) and `a` on a 1-connector port (`fiber-housing-2ru-288xmmc16`) fail cleanly.
    const badDual = parseVirtual(`device_set_groups:
  fh: { role: patch-panel, count: 1, device_type: fiber-housing-80xmmc16, ports: { p: fm1_1c } }
topo: []
`);
    expect(hardwareProblems(lib, badDual)[0]?.message).toContain('no port fm1_1c');

    const badSingle = parseVirtual(`device_set_groups:
  fh: { role: patch-panel, count: 1, device_type: fiber-housing-2ru-288xmmc16, ports: { p: ft1_1a } }
topo: []
`);
    expect(hardwareProblems(lib, badSingle)[0]?.message).toContain('no port ft1_1a');
  });

  it('handles 6-connector sidepod patch panels (lanes = 16 per connector), 4x200G MMC-to-MPO shuffles, and 10xMMC-to-20xMPO passive trunks', () => {
    const sidepodPanel: DeviceDefinition = {
      schema: 'dc-lab/device@1',
      id: 'spp-2ru-6xmmc16',
      name: '2RU Sidepod Patch Panel (6x 6P MMC-16)',
      category: 'sidepod-patch-panel',
      height: { units: 2, system: 'RU' },
      depthMm: 100,
      weightKg: 0,
      power: { typicalW: 0, maxW: 0 },
      ports: [
        {
          id: 'sf',
          label: 'Front 1-10',
          role: 'data',
          formFactor: 'MMC-16',
          count: 10,
          speedGbps: 0,
          lanes: 16,
          face: 'front',
          rows: 1,
          breakoutModes: [],
          cableGender: 'male',
          connectorsPerPort: 6,
          connectorLayout: 'stacked-top-down',
          passThrough: { rearId: 'sr', rearLabel: 'Rear 1-10', rearCableGender: 'female' },
        },
      ],
      breakoutProfiles: [],
    };
    const customLib = new Library(BUILTIN_CATALOG_FOR_TESTS, { ...emptyProject(), devices: [sidepodPanel] });

    const source = `schema: dc-lab/topology@1
name: Sidepod Shuffle & Asymmetric Trunk
device_set_groups:
  tor:
    role: tor
    count: 2
    device_type: switch-64x800g-osfp
    ports:
      up:
        ports: osfp1{a-d}
        optic: osfp-800g-2xdr4-ihs
  spp:
    role: sidepod-patch-panel
    count: 1
    device_type: spp-2ru-6xmmc16
    ports:
      front: [sf1a, sf1b, sf1a, sf1b, sf1a, sf1b, sf1a, sf1b]
      rear: [sr{1-5}a, sr{1-5}a, sr{1-5}b, sr{1-5}b]
  mpo_fh:
    role: patch-panel
    count: 1
    device_type: fiber-housing-2ru-144xmpo8
    ports:
      front: fc1_{1-20}
topo:
  - name: tor-to-spp
    from: { group: tor, ports: up }
    to: { group: spp, ports: front }
    pattern: { type: round-robin, per_pair: 4 }
    cable: mmc16-2x-to-mpo8-4x-shuffle-smf
  - name: spp-to-mpo-trunk
    from: { group: spp, ports: rear }
    to: { group: mpo_fh, ports: front }
    pattern: { type: mesh, per_pair: 20 }
    cable: mmc16-mpo8-160f-trunk-smf
`;
    const v = parseVirtual(source);
    const hw = topoHardware(customLib, v);
    expect(v.problems).toEqual([]);
    expect(hardwareProblems(customLib, v, hw)).toEqual([]);

    expect(
      planLinkCables(customLib, v, v.links[0], customLib.cableMedia.get('mmc16-2x-to-mpo8-4x-shuffle-smf')!, hw),
    ).toMatchObject({ perCable: 8, qty: 1 });
    expect(
      planLinkCables(customLib, v, v.links[1], customLib.cableMedia.get('mmc16-mpo8-160f-trunk-smf')!, hw),
    ).toMatchObject({ perCable: 20, qty: 1 });
  });
});
