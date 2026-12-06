import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { parseVirtual } from '../topo/virtual';
import { compatibleLinkCables, hardwareProblems, planLinkCables, topoHardware } from '../topo/hardware';
import { cableBomToCsv, estimateTopoBom, unifiedTopoBomToCsv } from '../topo/bom';
import { connectionsToCsv, expandTopoConnections } from '../topo/connections';
import { TopoBomPane } from '../../features/topo/topo-bom';
import { TopoInspector } from '../../features/topo/topo-inspector';

const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());

describe('Topo Builder OCS and native fiber ports', () => {
  it('accepts lc-smf on 64x64 Optical Circuit Switch, omits 1x0G mode, and populates BOM and Connections CSV Speed and Cable IDs', () => {
    const source = `schema: dc-lab/topology@1
name: ocs-spine
device_set_groups:
  t1:
    role: leaf
    count: 4
    device_type: switch-32x400g-qsfpdd
    ports:
      up: { ports: "p{1-4}", optic: qsfpdd-400g-fr4 }
  ocs:
    role: ocs
    count: 2
    device_type: ocs-64x64
    ports:
      west: lc{1-8}
topo:
  - name: t1-ocs
    from: { group: t1, ports: up }
    to: { group: ocs, ports: west }
    pattern: { type: mesh, per_pair: 2 }
    cable: lc-smf
`;
    const v = parseVirtual(source);
    const hw = topoHardware(lib, v);

    expect(v.problems).toEqual([]);
    expect(hardwareProblems(lib, v, hw)).toEqual([]);
    expect(compatibleLinkCables(lib, v, v.links[0], hw).map((c) => c.id)).toEqual(['lc-smf']);

    const bom = estimateTopoBom(lib, v, {}, hw);
    expect(bom.groups.find((g) => g.group.name === 'ocs')?.pools[0]?.speedGbps).toBeUndefined();
    expect(bom.cableBom).toHaveLength(1);
    expect(bom.cableBom[0]).toMatchObject({
      link: 't1-ocs',
      fromMode: '1x400G',
      toMode: '',
      links: 16,
      cableId: 'lc-smf',
      perCable: 1,
      qty: 16,
      derivation: 't1-ocs 16',
    });

    const bomCsv = unifiedTopoBomToCsv(lib, bom);
    expect(bomCsv).toContain('LC to LC SMF duplex patch (2F),Cable,Generic LC to LC SMF duplex patch (2F),16,t1-ocs 16,0,0');
    expect(cableBomToCsv(lib, bom.cableBom)).not.toContain('1x0G');

    const conns = expandTopoConnections(lib, v, hw);
    expect(conns).toHaveLength(16);
    expect(conns.every((r) => r.fromMode === '1x400G' && r.toMode === '' && r.speedGbps === 400)).toBe(true);
    expect(conns.map((r) => r.cableInstanceId)).toEqual(
      Array.from({ length: 16 }, (_, i) => `t1-ocs-${String(i + 1).padStart(2, '0')}`),
    );

    const pnMap = new Map(bom.cableBom.map((r) => [r.linkIndex, r.perCable !== undefined ? r.vendorModel : '']));
    const connCsvLines = connectionsToCsv(conns, pnMap).split('\n');
    expect(connCsvLines[1]).toBe(
      '1,t1-ocs,t1-1,t1,leaf,up,p1,qsfpdd/1,1x400G,400G QSFP-DD FR4,ocs-1,ocs,ocs,west,lc1,lc/1,,,400G,t1-ocs-01,LC to LC SMF duplex patch (2F),Generic LC to LC SMF duplex patch (2F)',
    );
    expect(connCsvLines[16]).toBe(
      '16,t1-ocs,t1-4,t1,leaf,up,p4,qsfpdd/4,1x400G,400G QSFP-DD FR4,ocs-2,ocs,ocs,west,lc8,lc/8,,,400G,t1-ocs-16,LC to LC SMF duplex patch (2F),Generic LC to LC SMF duplex patch (2F)',
    );

    const html = renderToStaticMarkup(
      <TopoBomPane
        lib={lib}
        topo={v}
        hardware={hw}
        source={source}
        settings={{}}
        filename="ocs-spine"
        onChange={() => {}}
      />,
    );
    expect(html).toContain('LC to LC SMF duplex patch (2F)');
    expect(html).not.toContain('(incompatible)');
    expect(html).not.toContain('1x0G');
  });

  it('supports mpo12-4xlc-smf-breakout into OCS and preserves rated breakout profile selection across mixed rated + unrated links', () => {
    const breakoutSource = `schema: dc-lab/topology@1
name: dr4-ocs
device_set_groups:
  leaf:
    role: leaf
    count: 1
    device_type: switch-64x800g-osfp
    ports:
      up: { ports: "p1{a-h}", optic: osfp-800g-2xdr4-ihs }
  ocs:
    role: ocs
    count: 1
    device_type: ocs-64x64
    ports:
      west: lc{1-8}
topo:
  - name: leaf-ocs
    from: { group: leaf, ports: up }
    to: { group: ocs, ports: west }
    pattern: { type: mesh, per_pair: 8 }
    cable: mpo12-4xlc-smf-breakout
`;
    const v = parseVirtual(breakoutSource);
    const hw = topoHardware(lib, v);
    expect(hardwareProblems(lib, v, hw)).toEqual([]);
    expect(compatibleLinkCables(lib, v, v.links[0], hw).map((c) => c.id)).toEqual(['mpo12-4xlc-smf-breakout']);

    const planned = planLinkCables(lib, v, v.links[0], lib.cableMedia.get('mpo12-4xlc-smf-breakout')!, hw);
    expect(planned).toMatchObject({ perCable: 4, qty: 2 });

    const conns = expandTopoConnections(lib, v, hw);
    expect(conns).toHaveLength(8);
    expect(conns.map((c) => c.cableInstanceId)).toEqual([
      'leaf-ocs-01',
      'leaf-ocs-01',
      'leaf-ocs-01',
      'leaf-ocs-01',
      'leaf-ocs-02',
      'leaf-ocs-02',
      'leaf-ocs-02',
      'leaf-ocs-02',
    ]);
    expect(conns.every((c) => c.speedGbps === 100 && c.toMode === '')).toBe(true);

    // Linking a multi-profile switch to both a 400G peer and an unrated OCS must still match the 400G profile cleanly.
    const mixedLib = new Library(
      BUILTIN_CATALOG_FOR_TESTS,
      emptyProject(),
      [],
      {},
      {
        'switch-32x400g-qsfpdd': {
          breakoutProfiles: [
            { id: 'p200', name: 'Compat 200G', groupDefaults: { qsfpdd: { mode: '1x200G' } }, overrides: {} },
            { id: 'default', name: 'Default 400G', groupDefaults: {}, overrides: {} },
          ],
          defaultProfileId: 'p200',
        },
      },
    );

    const mixedSource = `schema: dc-lab/topology@1
name: mixed-ocs
device_set_groups:
  leaf:
    role: leaf
    count: 1
    device_type: switch-32x400g-qsfpdd
    ports:
      spine_up: { ports: p1, optic: qsfpdd-400g-dr4 }
      ocs_up:   { ports: p2, optic: qsfpdd-400g-fr4 }
  spine:
    role: spine
    count: 1
    device_type: gpu-tray-1ru-lc-4x800g
    ports:
      down: { ports: fe1, optic: qsfp112-400g-dr4 }
  ocs:
    role: ocs
    count: 1
    device_type: ocs-64x64
    ports:
      west: lc1
topo:
  - name: leaf-spine
    from: { group: leaf, ports: spine_up }
    to: { group: spine, ports: down }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo8-smf
  - name: leaf-ocs
    from: { group: leaf, ports: ocs_up }
    to: { group: ocs, ports: west }
    pattern: { type: mesh, per_pair: 1 }
    cable: lc-smf
`;
    const mv = parseVirtual(mixedSource);
    const mhw = topoHardware(mixedLib, mv);
    expect(mhw.get('leaf')?.profile?.id).toBe('default');
    expect(hardwareProblems(mixedLib, mv, mhw)).toEqual([]);
  });

  it('validates fiber housing front/rear pass-through cableGender, empty breakoutProfiles devices, unrated-to-unrated blank Speed, and hides optics on native fiber pools', () => {
    const housingSource = `schema: dc-lab/topology@1
name: structured-fiber
device_set_groups:
  sw:
    role: leaf
    count: 2
    device_type: switch-64x800g-osfp
    ports:
      up: { ports: "p{1-2}{a,b}", optic: osfp-800g-2xdr4-ihs }
  fh1:
    role: patch-panel
    count: 1
    device_type: fiber-housing-2ru-144xmpo8
    ports:
      front: fc1/{1-8}
      rear: rc1/{1-8}
  fh2:
    role: patch-panel
    count: 1
    device_type: fiber-housing-2ru-144xmpo8
    ports:
      rear: rc1/{1-8}
  ocs_big:
    role: ocs
    count: 1
    device_type: ocs-300x300
    ports:
      east: lc{1-4}
  ocs_std:
    role: ocs
    count: 1
    device_type: ocs-64x64
    ports:
      west: lc{1-4}
topo:
  - name: sw-fh1
    from: { group: sw, ports: up }
    to: { group: fh1, ports: front }
    pattern: { type: mesh, per_pair: 4 }
    cable: mpo8-smf
  - name: fh1-fh2
    from: { group: fh1, ports: rear }
    to: { group: fh2, ports: rear }
    pattern: { type: mesh, per_pair: 8 }
    cable: mpo8-160f-trunk-smf
  - name: ocs-ocs
    from: { group: ocs_std, ports: west }
    to: { group: ocs_big, ports: east }
    pattern: { type: mesh, per_pair: 4 }
    cable: lc-smf
`;
    const v = parseVirtual(housingSource);
    const hw = topoHardware(lib, v);
    expect(hardwareProblems(lib, v, hw)).toEqual([]);

    // Front MPO-8 ports take female patch cords (`mpo8-smf`), not male trunks; rear pass-through ports take male trunks (`mpo8-160f-trunk-smf`).
    const frontCompat = compatibleLinkCables(lib, v, v.links[0], hw).map((c) => c.id);
    expect(frontCompat).toContain('mpo8-smf');
    expect(frontCompat).not.toContain('mpo8-160f-trunk-smf');

    const rearCompat = compatibleLinkCables(lib, v, v.links[1], hw).map((c) => c.id);
    expect(rearCompat).toEqual(['mpo8-160f-trunk-smf']);
    expect(planLinkCables(lib, v, v.links[1], lib.cableMedia.get('mpo8-160f-trunk-smf')!, hw)?.qty).toBe(1);

    // Passive OCS-to-OCS link (`ocs-300x300` has `breakoutProfiles: []`) accepts both SMF and MMF LC patches and leaves Speed blank (`""`, not `"0G"`).
    expect(compatibleLinkCables(lib, v, v.links[2], hw).map((c) => c.id)).toEqual(['lc-om4', 'lc-smf']);
    const conns = expandTopoConnections(lib, v, hw);
    const passiveConns = conns.filter((c) => c.linkName === 'ocs-ocs');
    expect(passiveConns).toHaveLength(4);
    expect(passiveConns.every((c) => c.fromMode === '' && c.toMode === '' && c.speedGbps === undefined)).toBe(true);
    const passiveCsv = connectionsToCsv(passiveConns);
    expect(passiveCsv).not.toContain(',0G,');
    expect(passiveCsv).not.toContain('1x0G');

    // Inspector offers only `no optic` on native fiber pools even if a custom optic uses formFactor "LC".
    const customOpticLib = new Library(BUILTIN_CATALOG_FOR_TESTS, {
      ...emptyProject(),
      optics: [
        {
          schema: 'dc-lab/optic@1',
          id: 'custom-lc-mod',
          name: 'Custom LC Module',
          packaging: 'module',
          formFactor: 'LC',
          speedGbps: 0,
          reach: 'LR',
          fiberConnector: 'LC',
          reachM: 1000,
          powerW: 0,
        },
      ],
    });
    const inspHtml = renderToStaticMarkup(
      <TopoInspector
        lib={customOpticLib}
        source={housingSource}
        virtual={v}
        hardware={hw}
        selection={{ kind: 'group', name: 'ocs_std' }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(inspHtml).toContain('aria-label="Pool west optic"');
    expect(inspHtml).toContain('>no optic</option></select>');
    expect(inspHtml).not.toContain('Custom LC Module');
  });
});
