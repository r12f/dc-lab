import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { DEVICE_TEMPLATES } from '../device/templates';
import { validateDevice } from '../device/validate';
import { compatibleCables } from '../ports/optic-match';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { buildRackBom } from '../bom/rack-bom';
import { parseVirtual } from '../topo/virtual';
import { compatibleLinkCables, hardwareProblems, topoHardware } from '../topo/hardware';
import { estimateTopoBom, unifiedTopoBomToCsv } from '../topo/bom';
import { TopoBomPane } from '../../features/topo/topo-bom';
import type { CableMedia } from '../optics/types';

describe('CPO/NPO switch templates cableGender, Topo Builder ELSFP laser modules, and CPO/NPO reach fiber matching', () => {
  it('initializes valid cableGender on CPO switch and NPO switch templates with zero out-of-the-box validation errors', () => {
    const baseLib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());
    const cpoTpl = DEVICE_TEMPLATES.find((t) => t.id === 'switch-cpo')!;
    const npoTpl = DEVICE_TEMPLATES.find((t) => t.id === 'switch-npo')!;

    const cpo = cpoTpl.build('new-switch-cpo');
    const npo = npoTpl.build('new-switch-npo');

    expect(validateDevice(cpo)).toEqual([]);
    expect(validateDevice(npo)).toEqual([]);
    expect(cpo.ports[0].cableGender).toBe('male');
    expect(npo.ports[0].cableGender).toBe('male');

    // Out of the box, CPO MMC-16 accepts male MMC-16M cables and rejects female-only MMC-16F patch cords
    const cpoCableIds = compatibleCables(baseLib, cpo.ports[0], undefined, '2xDR4', '2x400G').map((c) => c.id);
    expect(cpoCableIds).toContain('mmc16-2xmpo8-y-smf');
    expect(cpoCableIds).not.toContain('mmc-smf');
  });

  it('includes ELSFP external laser source modules and power in Topo Builder Device BOM and Export BOM CSV', () => {
    const cpo = DEVICE_TEMPLATES.find((t) => t.id === 'switch-cpo')!.build('new-switch-cpo');
    cpo.ports[0].cableGender = 'male';
    cpo.breakoutProfiles = [
      {
        id: 'default',
        name: 'Default',
        groupDefaults: {
          data: { mode: '2x400G', reach: '2xDR4' },
          els: { opticId: 'elsfp-laser' },
        },
        overrides: {},
      },
    ];

    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, {
      ...emptyProject(),
      devices: [cpo],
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

    // Verify Rack Designer parity (16 ELSFP modules per switch)
    const rackDesign = newDesign('r1', 'Rack 1', 'network-42ru-600');
    rackDesign.placements.push(newPlacement('sw1', cpo.id, 'SW1', { kind: 'rack', position: 10, face: 'front' }));
    const rackElsLine = buildRackBom(lib, rackDesign).find((l) => l.itemTypeId === 'elsfp-laser');
    expect(rackElsLine?.qty).toBe(16);

    const yaml = `schema: dc-lab/topology@1
name: cpo-fabric
device_set_groups:
  t0:
    role: tor
    count: 2
    device_type: new-switch-cpo
    ports:
      up: p{1-2}{a,b}
  t1:
    role: leaf
    count: 2
    device_type: switch-64x800g-osfp
    ports:
      down: { ports: "p{1-2}{a,b}", optic: osfp-800g-2xdr4-ihs }
topo:
  - name: t0-t1
    from: { group: t0, ports: up }
    to: { group: t1, ports: down }
    pattern: { type: mesh, per_pair: 2 }
    cable: mmc16-2xmpo8-y-smf
`;
    const v = parseVirtual(yaml);
    expect(v.problems).toEqual([]);
    const hw = topoHardware(lib, v);
    expect(hardwareProblems(lib, v, hw)).toEqual([]);

    // Default Generic item: 32 ELSFP modules across 2 CPO switches
    const bomGeneric = estimateTopoBom(lib, v, {}, hw);
    const elsGeneric = bomGeneric.lines.find((l) => l.itemTypeId === 'elsfp-laser');
    expect(elsGeneric).toMatchObject({
      key: 'optic:elsfp-laser',
      kind: 'optic',
      item: 'ELSFP external laser source',
      qty: 32,
      notes: ['t0 els 2 × 16'],
    });

    const csvGeneric = unifiedTopoBomToCsv(lib, bomGeneric);
    expect(csvGeneric).toContain('ELSFP external laser source,Optic,Generic ELSFP external laser source,32,t0 els 2 × 16,0,0');

    // Picked vendor SKU with 15 W per ELSFP module reflects unitW = 15 and totalW = 480 in Device BOM and TopoBomPane
    const bomRated = estimateTopoBom(lib, v, { items: { 'elsfp-laser': 'elsfp-laser-acme' } }, hw);
    const elsRated = bomRated.lines.find((l) => l.itemTypeId === 'elsfp-laser')!;
    expect(elsRated).toMatchObject({
      vendorModel: 'Acme ELS-15W',
      qty: 32,
      unitW: 15,
    });

    const paneHtml = renderToStaticMarkup(
      <TopoBomPane
        lib={lib}
        topo={v}
        hardware={hw}
        source={yaml}
        settings={{ items: { 'elsfp-laser': 'elsfp-laser-acme' } }}
        filename="cpo-fabric"
        onChange={() => {}}
      />,
    );
    expect(paneHtml).toContain('ELSFP external laser source');
    expect(paneHtml).toContain('36'); // 32 ELSFP + 4 OSFP optics in StatGrid
  });

  it('enforces single-mode vs multimode fiber compatibility from CPO/NPO engine reach in Topo Builder', () => {
    const mmcYOm4: CableMedia = {
      schema: 'dc-lab/cable@1',
      id: 'mmc16-2xmpo8-y-om4',
      name: 'MMC-16M to 2x MPO-8F MMF (OM4) breakout (16F, Type B)',
      type: 'fiber-mm',
      fiberCount: 16,
      mapping: 'straight',
      polarity: 'B',
      color: '#22d3ee',
      ends: {
        a: { count: 1, connector: 'MMC-16', fibers: 16, gender: 'male' },
        b: { count: 2, connector: 'MPO-8', fibers: 8, gender: 'female' },
      },
    };
    const mmcPatchMaleSmf: CableMedia = {
      schema: 'dc-lab/cable@1',
      id: 'mmc16m-smf',
      name: 'MMC-16M to MMC-16M SMF patch (16F, Type B)',
      type: 'fiber-sm',
      fiberCount: 16,
      mapping: 'straight',
      polarity: 'B',
      color: '#a3e635',
      ends: {
        a: { count: 1, connector: 'MMC-16', fibers: 16, gender: 'male' },
        b: { count: 1, connector: 'MMC-16', fibers: 16, gender: 'male' },
      },
    };
    const mmcPatchMaleOm4: CableMedia = {
      ...mmcPatchMaleSmf,
      id: 'mmc16m-om4',
      name: 'MMC-16M to MMC-16M MMF (OM4) patch (16F, Type B)',
      type: 'fiber-mm',
    };

    const cpoSmf = DEVICE_TEMPLATES.find((t) => t.id === 'switch-cpo')!.build('cpo-smf');
    cpoSmf.ports[0].cableGender = 'male';
    cpoSmf.ports[0].reaches = ['DR8', 'SR8', '2xDR4', '2xSR4'];
    cpoSmf.breakoutProfiles = [
      { id: 'smf', name: 'SMF DR8', groupDefaults: { data: { mode: '1x800G', reach: 'DR8' } }, overrides: {} },
    ];

    const cpoMmf = structuredClone(cpoSmf);
    cpoMmf.id = 'cpo-mmf';
    cpoMmf.name = 'CPO MMF Switch';
    cpoMmf.breakoutProfiles = [
      { id: 'mmf', name: 'MMF SR8', groupDefaults: { data: { mode: '1x800G', reach: 'SR8' } }, overrides: {} },
    ];

    const cpoDefaultSmf = DEVICE_TEMPLATES.find((t) => t.id === 'switch-cpo')!.build('cpo-default-smf');
    cpoDefaultSmf.breakoutProfiles = [{ id: 'default', name: 'Default', groupDefaults: {}, overrides: {} }];

    const cpoMixedUnset = structuredClone(cpoDefaultSmf);
    cpoMixedUnset.id = 'cpo-mixed-unset';
    cpoMixedUnset.ports[0].reaches = ['DR8', 'SR8'];

    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, {
      ...emptyProject(),
      devices: [cpoSmf, cpoMmf, cpoDefaultSmf, cpoMixedUnset],
      cableMedia: [mmcYOm4, mmcPatchMaleSmf, mmcPatchMaleOm4],
    });

    // 1. SMF CPO profile (DR8) accepts SMF cable and rejects MMF cable
    const smfTopo = parseVirtual(`device_set_groups:
  a: { role: tor, count: 1, device_type: cpo-smf, ports: { up: p1 } }
  b: { role: leaf, count: 1, device_type: cpo-smf, ports: { down: p1 } }
topo:
  - { name: a-b, from: { group: a, ports: up }, to: { group: b, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mmc16m-om4 }
`);
    const smfHw = topoHardware(lib, smfTopo);
    expect(hardwareProblems(lib, smfTopo, smfHw)).toHaveLength(1);
    expect(compatibleLinkCables(lib, smfTopo, smfTopo.links[0], smfHw).map((c) => c.id)).toContain('mmc16m-smf');
    expect(compatibleLinkCables(lib, smfTopo, smfTopo.links[0], smfHw).map((c) => c.id)).not.toContain('mmc16m-om4');

    // 2. MMF CPO profile (SR8) accepts MMF cable and rejects SMF cable
    const mmfTopo = parseVirtual(`device_set_groups:
  a: { role: tor, count: 1, device_type: cpo-mmf, ports: { up: p1 } }
  b: { role: leaf, count: 1, device_type: cpo-mmf, ports: { down: p1 } }
topo:
  - { name: a-b, from: { group: a, ports: up }, to: { group: b, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mmc16m-smf }
`);
    const mmfHw = topoHardware(lib, mmfTopo);
    expect(hardwareProblems(lib, mmfTopo, mmfHw)).toHaveLength(1);
    expect(compatibleLinkCables(lib, mmfTopo, mmfTopo.links[0], mmfHw).map((c) => c.id)).toContain('mmc16m-om4');
    expect(compatibleLinkCables(lib, mmfTopo, mmfTopo.links[0], mmfHw).map((c) => c.id)).not.toContain('mmc16m-smf');

    // 3. Unset profile reach falls back to uniform `group.reaches` fiber type (all SMF -> SMF only; mixed SMF+MMF -> either)
    const defaultSmfTopo = parseVirtual(`device_set_groups:
  a: { role: tor, count: 1, device_type: cpo-default-smf, ports: { up: p1 } }
  b: { role: leaf, count: 1, device_type: cpo-default-smf, ports: { down: p1 } }
topo:
  - { name: a-b, from: { group: a, ports: up }, to: { group: b, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mmc16m-om4 }
`);
    const defaultSmfHw = topoHardware(lib, defaultSmfTopo);
    expect(hardwareProblems(lib, defaultSmfTopo, defaultSmfHw)).toHaveLength(1);
    expect(compatibleLinkCables(lib, defaultSmfTopo, defaultSmfTopo.links[0], defaultSmfHw).map((c) => c.id)).toContain('mmc16m-smf');
    expect(compatibleLinkCables(lib, defaultSmfTopo, defaultSmfTopo.links[0], defaultSmfHw).map((c) => c.id)).not.toContain('mmc16m-om4');

    const mixedUnsetTopo = parseVirtual(`device_set_groups:
  a: { role: tor, count: 1, device_type: cpo-mixed-unset, ports: { up: p1 } }
  b: { role: leaf, count: 1, device_type: cpo-mixed-unset, ports: { down: p1 } }
topo:
  - { name: a-b, from: { group: a, ports: up }, to: { group: b, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mmc16m-om4 }
`);
    const mixedUnsetHw = topoHardware(lib, mixedUnsetTopo);
    expect(hardwareProblems(lib, mixedUnsetTopo, mixedUnsetHw)).toEqual([]);
    expect(compatibleLinkCables(lib, mixedUnsetTopo, mixedUnsetTopo.links[0], mixedUnsetHw).map((c) => c.id)).toEqual(
      expect.arrayContaining(['mmc16m-smf', 'mmc16m-om4']),
    );
  });
});
