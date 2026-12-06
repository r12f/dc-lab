import { describe, expect, it } from 'vitest';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import type { DeviceDefinition } from '../device/types';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { parseVirtual } from '../topo/virtual';
import {
  cageOf,
  compatibleLinkCables,
  dataPorts,
  hardwareProblems,
  topoHardware,
} from '../topo/hardware';
import { estimateTopoBom } from '../topo/bom';
import { connectionsToCsv, expandTopoConnections } from '../topo/connections';
import { portLayout } from '../topo/ports';
import { DEFAULT_OPTIONS, layoutDiagram } from '../topo/diagram';

const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());

describe('Topo Builder port pools targeting port groups whose id ends in a digit', () => {
  it('resolves qsfp28{1-16} on switch-32x100g-qsfp28 to qsfp28/1..qsfp28/16 with zero problems, BOM cages, and CSV mapping', () => {
    const source = `schema: dc-lab/topology@1
name: Acme 100G pod

device_set_groups:
  server:
    role: server
    count: 16
    device_type: server-2u-2s
    ports:
      nic: p1

  t0:
    role: tor
    count: 1
    device_type: switch-32x100g-qsfp28
    ports:
      down: qsfp28{1-16}

topo:
  - name: server-t0
    from: { group: server, ports: nic }
    to:   { group: t0,     ports: down }
    pattern: { type: mesh, per_pair: 1 }
`;
    const v = parseVirtual(source);
    const hw = topoHardware(lib, v);

    expect(v.problems).toEqual([]);
    expect(hardwareProblems(lib, v, hw)).toEqual([]);
    expect(hw.get('t0')?.profile?.id).toBe('default');
    expect(hw.get('t0')?.ports.get('qsfp281')?.cage).toBe('qsfp28/1');
    expect(hw.get('t0')?.ports.get('qsfp2816')?.cage).toBe('qsfp28/16');

    const bom = estimateTopoBom(lib, v, {}, hw);
    const t0Est = bom.groups.find((g) => g.group.name === 't0');
    expect(t0Est?.pools[0]?.cages).toBe(16);

    const conns = expandTopoConnections(lib, v, hw);
    expect(conns).toHaveLength(16);
    expect(conns[0]).toMatchObject({ toPoolPort: 'qsfp281', toDevicePort: 'qsfp28/1' });
    expect(conns[15]).toMatchObject({ toPoolPort: 'qsfp2816', toDevicePort: 'qsfp28/16' });
  });

  it('wires fiber housing fc2{1-8} to fc2/1..fc2/8 rather than fc1/21..fc1/28, and matches fc2/{1-8} in Connections CSV', () => {
    const makeSource = (poolExpr: string) => `schema: dc-lab/topology@1
name: Acme patch panel

device_set_groups:
  t0:
    role: tor
    count: 1
    device_type: switch-64x800g-osfp
    ports:
      up: { ports: "osfp{1-8}", optic: osfp-800g-2xdr4-ihs }

  pp:
    role: patch
    count: 1
    device_type: fiber-housing-2ru-144xmpo8
    ports:
      front: ${poolExpr}

topo:
  - name: t0-pp
    from: { group: t0, ports: up }
    to:   { group: pp, ports: front }
    pattern: { type: mesh, per_pair: 8 }
`;
    const vBare = parseVirtual(makeSource('fc2{1-8}'));
    const hwBare = topoHardware(lib, vBare);
    expect(vBare.problems).toEqual([]);
    expect(hardwareProblems(lib, vBare, hwBare)).toEqual([]);

    const connsBare = expandTopoConnections(lib, vBare, hwBare);
    expect(connsBare.map((c) => [c.toPoolPort, c.toDevicePort])).toEqual([
      ['fc21', 'fc2/1'],
      ['fc22', 'fc2/2'],
      ['fc23', 'fc2/3'],
      ['fc24', 'fc2/4'],
      ['fc25', 'fc2/5'],
      ['fc26', 'fc2/6'],
      ['fc27', 'fc2/7'],
      ['fc28', 'fc2/8'],
    ]);

    const csvBare = connectionsToCsv(connsBare);
    expect(csvBare).toContain(',fc21,fc2/1,');
    expect(csvBare).not.toContain(',fc1/21,');

    const vDelim = parseVirtual(makeSource('fc2/{1-8}'));
    const hwDelim = topoHardware(lib, vDelim);
    expect(hardwareProblems(lib, vDelim, hwDelim)).toEqual([]);
    const connsDelim = expandTopoConnections(lib, vDelim, hwDelim);
    expect(connsDelim.map((c) => c.toDevicePort)).toEqual(connsBare.map((c) => c.toDevicePort));
  });

  it('distinguishes front vs rear fiber housing cassettes without false overlaps and catches duplicate bare/delimited refs', () => {
    const source = `schema: dc-lab/topology@1
name: fiber-cassettes

device_set_groups:
  pp1:
    role: patch
    count: 1
    device_type: fiber-housing-2ru-144xmpo8
    ports:
      c1_hi: fc1{21-28}
      c2_lo: fc2{1-8}
      rear2: rc2{1-8}
  pp2:
    role: patch
    count: 1
    device_type: fiber-housing-2ru-144xmpo8
    ports:
      rear2: rc2{1-8}

topo:
  - name: trunk
    from: { group: pp1, ports: rear2 }
    to:   { group: pp2, ports: rear2 }
    pattern: { type: mesh, per_pair: 8 }
    cable: mpo8-160f-trunk-smf
`;
    const v = parseVirtual(source);
    const hw = topoHardware(lib, v);
    expect(hardwareProblems(lib, v, hw)).toEqual([]);
    expect(hw.get('pp1')?.ports.get('fc121')?.cage).toBe('fc1/21');
    expect(hw.get('pp1')?.ports.get('fc21')?.cage).toBe('fc2/1');
    expect(hw.get('pp1')?.ports.get('rc21')?.cage).toBe('rc2/1');
    expect(compatibleLinkCables(lib, v, v.links[0], hw).map((c) => c.id)).toEqual(['mpo8-160f-trunk-smf']);

    const dupSource = `schema: dc-lab/topology@1
name: dup-bare-delim
device_set_groups:
  t0:
    role: tor
    count: 1
    device_type: switch-32x100g-qsfp28
    ports:
      a: qsfp281
      b: qsfp28/1
`;
    const vDup = parseVirtual(dupSource);
    const hwDup = topoHardware(lib, vDup);
    expect(hardwareProblems(lib, vDup, hwDup).some((p) => p.message.includes('overlaps'))).toBe(true);
  });

  it('resolves every built-in device with digit-ending port group ids and rejects out-of-range indices without fallback', () => {
    const cases: [string, string, string][] = [
      ['server-2u-2s', 'qsfp281', 'qsfp28/1'],
      ['server-2u-2s', 'qsfp28/1', 'qsfp28/1'],
      ['switch-32x100g-qsfp28', 'qsfp2801', 'qsfp28/1'],
      ['switch-32x100g-qsfp28', 'qsfp2832', 'qsfp28/32'],
      ['switch-64x100g-qsfp28', 'qsfp2864', 'qsfp28/64'],
      ['switch-48x25g-8x100g', 'sfp2848', 'sfp28/48'],
      ['switch-48x25g-8x100g', 'qsfp288', 'qsfp28/8'],
      ['switch-48x1g-mgmt', 'rj4548', 'rj45/48'],
      ['console-server-48', 'uplink-rj451', 'uplink-rj45/1'],
      ['console-server-48', 'uplink-rj45/2', 'uplink-rj45/2'],
      ['fiber-housing-2ru-144xmpo8', 'fc436', 'fc4/36'],
      ['fiber-housing-2ru-144xmpo8', 'rc312', 'rc3/12'],
      ['fiber-housing-2ru-96xmpo8', 'fc324', 'fc3/24'],
      ['fiber-housing-2ru-288xmmc16', 'ft818', 'ft8/18'],
      ['fiber-housing-2ru-288xmmc16', 'fb39', 'fb3/9'],
      ['fiber-housing-2ru-288xmmc16', 'rt11', 'rt1/1'],
      ['fiber-housing-80xmmc16', 'fm410', 'fm4/10'],
      ['fiber-housing-80xmmc16', 'rm25', 'rm2/5'],
    ];

    for (const [deviceId, portName, expectedRef] of cases) {
      const d = lib.devices.get(deviceId)!;
      expect(cageOf(d, dataPorts(d), portName)?.ref, `${deviceId}:${portName}`).toBe(expectedRef);
    }

    // Generic sequential prefix `qsfp{1-32}` still resolves element `qsfp28` to data port 28 (`qsfp28/28`).
    const sw32 = lib.devices.get('switch-32x100g-qsfp28')!;
    const sw32Data = dataPorts(sw32);
    expect(cageOf(sw32, sw32Data, 'qsfp28')?.ref).toBe('qsfp28/28');

    // Out-of-range digit-ending group ports never fall back to positional data ports.
    expect(cageOf(sw32, sw32Data, 'qsfp280')).toBeUndefined();
    expect(cageOf(sw32, sw32Data, 'qsfp2833')).toBeUndefined();
    const sw48 = lib.devices.get('switch-48x25g-8x100g')!;
    expect(cageOf(sw48, dataPorts(sw48), 'qsfp289')).toBeUndefined();
    const fh = lib.devices.get('fiber-housing-2ru-144xmpo8')!;
    expect(cageOf(fh, dataPorts(fh), 'fc237')).toBeUndefined();
    expect(cageOf(fh, dataPorts(fh), 'fc20')).toBeUndefined();
  });

  it('handles breakout lanes on digit-ending port groups and lays out compact port grids', () => {
    const breakoutLib = new Library(
      BUILTIN_CATALOG_FOR_TESTS,
      emptyProject(),
      [],
      {},
      {
        'switch-32x100g-qsfp28': {
          breakoutProfiles: [
            { id: 'all-4x25g', name: 'All 4x25G', groupDefaults: { qsfp28: { mode: '4x25G' } }, overrides: {} },
          ],
          defaultProfileId: 'all-4x25g',
        },
      },
    );
    const source = `schema: dc-lab/topology@1
name: qsfp28-breakout

device_set_groups:
  t0:
    role: tor
    count: 1
    device_type: switch-32x100g-qsfp28
    ports:
      down: qsfp28{1-16}{a-d}
`;
    const v = parseVirtual(source);
    const hw = topoHardware(breakoutLib, v);
    expect(hardwareProblems(breakoutLib, v, hw)).toEqual([]);
    expect(hw.get('t0')?.ports.get('qsfp281a')).toMatchObject({ cage: 'qsfp28/1', mode: '4x25G', fanout: 4, speedGbps: 25 });
    expect(hw.get('t0')?.ports.get('qsfp2816d')).toMatchObject({ cage: 'qsfp28/16', mode: '4x25G', fanout: 4, speedGbps: 25 });

    const dev = breakoutLib.devices.get('switch-32x100g-qsfp28')!;
    const groupIds = dev.ports.map((p) => p.id);
    const layout = portLayout(v.groups[0], groupIds);
    expect(layout.cols).toHaveLength(16);
    expect(layout.cols[0]).toBe('qsfp281');
    expect(layout.cols[15]).toBe('qsfp2816');
    expect(layout.rows).toEqual(['a', 'b', 'c', 'd']);
    expect(layout.cells).toHaveLength(64);

    const diag = layoutDiagram(v, DEFAULT_OPTIONS, {}, { t0: dev.name }, { t0: groupIds });
    expect(diag.boxes[0].grids[0].cols).toHaveLength(16);
  });

  it('reports ambiguous undelimited names across overlapping port groups instead of miswiring, and accepts "/" disambiguation', () => {
    const customHousing: DeviceDefinition = {
      schema: 'dc-lab/device@1',
      id: 'custom-12cassette',
      name: 'Custom 12-Cassette Housing',
      category: 'patch-panel',
      height: { units: 2, system: 'RU' },
      depthMm: 0,
      weightKg: 0,
      power: { typicalW: 0, maxW: 0 },
      ports: [
        {
          id: 'fc1',
          label: 'Front C1',
          role: 'data',
          formFactor: 'MPO-8',
          count: 12,
          speedGbps: 0,
          lanes: 8,
          face: 'front',
          rows: 2,
          breakoutModes: [],
          cableGender: 'female',
        },
        {
          id: 'fc12',
          label: 'Front C12',
          role: 'data',
          formFactor: 'MPO-8',
          count: 12,
          speedGbps: 0,
          lanes: 8,
          face: 'front',
          rows: 2,
          breakoutModes: [],
          cableGender: 'female',
        },
      ],
      breakoutProfiles: [],
    };
    const customAlpha: DeviceDefinition = {
      schema: 'dc-lab/device@1',
      id: 'custom-alpha-overlap',
      name: 'Custom Alpha Overlap',
      category: 'switch',
      height: { units: 1, system: 'RU' },
      depthMm: 0,
      weightKg: 0,
      power: { typicalW: 0, maxW: 0 },
      ports: [
        { id: 'a', label: 'A', role: 'data', formFactor: 'QSFP28', count: 10, speedGbps: 100, lanes: 4, face: 'front', rows: 1, breakoutModes: [] },
        { id: 'a1', label: 'A1', role: 'data', formFactor: 'QSFP28', count: 10, speedGbps: 100, lanes: 4, face: 'front', rows: 1, breakoutModes: [] },
      ],
      breakoutProfiles: [],
    };
    const customLib = new Library(BUILTIN_CATALOG_FOR_TESTS, {
      ...emptyProject(),
      devices: [customHousing, customAlpha],
    });

    // Even though fc1 only has 12 ports, `fc121` could be out-of-range `fc1/21` or `fc12/1`: report ambiguity instead of silently wiring.
    const ambigSource = `schema: dc-lab/topology@1
name: ambig-cassettes
device_set_groups:
  pp:
    role: patch
    count: 1
    device_type: custom-12cassette
    ports:
      front: fc12{1-4}
`;
    const vAmbig = parseVirtual(ambigSource);
    const hwAmbig = topoHardware(customLib, vAmbig);
    const probsAmbig = hardwareProblems(customLib, vAmbig, hwAmbig).map((p) => p.message);
    expect(probsAmbig.some((m) => m.includes('ambiguous') && m.includes('fc1/21') && m.includes('fc12/1'))).toBe(true);
    expect(hwAmbig.get('pp')?.ports.size).toBe(0);

    // Delimited form disambiguates cleanly.
    const clearSource = `schema: dc-lab/topology@1
name: clear-cassettes
device_set_groups:
  pp:
    role: patch
    count: 1
    device_type: custom-12cassette
    ports:
      c1: fc1/{1-4}
      c12: fc12/{1-4}
`;
    const vClear = parseVirtual(clearSource);
    const hwClear = topoHardware(customLib, vClear);
    expect(hardwareProblems(customLib, vClear, hwClear)).toEqual([]);
    expect(hwClear.get('pp')?.ports.get('fc1/1')?.cage).toBe('fc1/1');
    expect(hwClear.get('pp')?.ports.get('fc12/1')?.cage).toBe('fc12/1');

    // `a` + `a1` overlap: `a12` is ambiguous (`a/12` vs `a1/2`), whereas `a1/2` resolves and `a/12` reports no such port.
    const alphaDev = customLib.devices.get('custom-alpha-overlap')!;
    expect(cageOf(alphaDev, dataPorts(alphaDev), 'a12')).toBeUndefined();
    expect(cageOf(alphaDev, dataPorts(alphaDev), 'a1/2')?.ref).toBe('a1/2');
    expect(cageOf(alphaDev, dataPorts(alphaDev), 'a/12')).toBeUndefined();
    const vAlpha = parseVirtual(`schema: dc-lab/topology@1
name: alpha-ambig
device_set_groups:
  sw:
    role: tor
    count: 1
    device_type: custom-alpha-overlap
    ports:
      p: a12
`);
    const alphaProbs = hardwareProblems(customLib, vAlpha, topoHardware(customLib, vAlpha)).map((p) => p.message);
    expect(alphaProbs.some((m) => m.includes('ambiguous') && m.includes('a/12') && m.includes('a1/2'))).toBe(true);
  });
});
