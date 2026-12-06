import { describe, expect, it } from 'vitest';
import { device, library, portGroup } from '../../test/builders';
import { estimateTopoBom } from './bom';
import { expandTopoConnections, streamTopoConnectionsCsv } from './connections';
import { buildGroupDevices, deviceIdProblems, previewGroupIds, supportedIdVariables } from './devices';
import { planLinkInstanceSlices } from './expand';
import { hardwareProblems, topoHardware } from './hardware';
import { analyzeGroupPartitions } from './partitions';
import { parseVirtual } from './virtual';

describe('single-parent partition forest, flat splits, and range-keyed sizes', () => {
  const gpuTray = device({
    id: 'gpu-tray-4x800g',
    name: 'GPU Tray 4x800G',
    category: 'server',
    ports: [
      portGroup({
        id: 'be',
        label: 'BE',
        formFactor: 'OSFP',
        heatSink: 'RHS',
        count: 4,
        speedGbps: 800,
        lanes: 8,
        breakoutModes: ['2x400G', '4x200G', '8x100G'],
      }),
    ],
    breakoutProfiles: [
      { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
      { id: 'be-2x400g', name: 'All 2x400G', groupDefaults: { be: { mode: '2x400G' } }, overrides: {} },
    ],
  });
  const osfpSwitch = device({
    id: 'sw-64x800g',
    name: '64x800G Switch',
    category: 'switch',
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
      { id: 'all-2x400g', name: 'All 2x400G', groupDefaults: { osfp: { mode: '2x400G' } }, overrides: {} },
    ],
  });
  const lib = library({ devices: [gpuTray, osfpSwitch] });

  it('splits flat partitions independently over member order at 129,024-device scale and pairs 18 servers per rack', () => {
    const yaml = `schema: dc-lab/topology@1
name: flat-129k
dc:
  id: dc1
device_set_groups:
  server:
    role: server
    count: 129024
    device_type: gpu-tray-4x800g
    id_format: "{dc.id}-su{su:3}-r{rack:4}-u{rack.index:2}"
    partitions:
      - { key: su, count: 512 }
      - { key: rack, count: 7168 }
    ports:
      be: { ports: "be1{a,b}", optic: osfp-800g-2xdr4 }
      fe: { ports: "be2a", optic: osfp-800g-2xdr4 }
  be_t0:
    role: tor
    count: 2048
    device_type: sw-64x800g
    id_format: "{dc.id}-su{su:3}-be{su.index:2}"
    partitions:
      - { key: su, count: 512 }
    ports:
      down: { ports: "osfp{1-63}{a,b}", optic: osfp-800g-2xdr4-ihs }
  fe_tor:
    role: tor
    count: 7168
    device_type: sw-64x800g
    id_format: "{dc.id}-r{rack:4}-fe"
    partitions:
      - { key: rack, count: 7168 }
    ports:
      down: { ports: "osfp{1-9}{a,b}", optic: osfp-800g-2xdr4-ihs }
topo:
  - name: server-be
    from: { group: server, key: "\${su}", ports: be }
    to:   { group: be_t0,  key: "\${su}", ports: down }
    pattern: { type: round-robin, per_pair: 2 }
    cable: mpo12-smf
  - name: server-fe
    from: { group: server, key: "\${rack}", ports: fe }
    to:   { group: fe_tor, key: "\${rack}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo12-smf
`;
    const v = parseVirtual(yaml);
    expect(v.problems).toEqual([]);
    expect(deviceIdProblems(v)).toEqual([]);

    const server = v.groups.find((g) => g.name === 'server')!;
    expect(server.partitions.map((p) => ({ key: p.key, count: p.count, size: p.size, per: p.per }))).toEqual([
      { key: 'su', count: 512, size: 252, per: undefined },
      { key: 'rack', count: 7168, size: 18, per: undefined },
    ]);

    expect(previewGroupIds(server, v)).toEqual({
      count: 129_024,
      first: 'dc1-su001-r0001-u01',
      last: 'dc1-su512-r7168-u18',
    });

    const devices = buildGroupDevices(server, v);
    expect(devices).toHaveLength(129_024);

    const su1 = devices.slice(0, 252);
    expect(su1.every((d) => d.partitionValues.su === '1')).toBe(true);
    expect(devices[252].partitionValues.su).toBe('2');
    expect([...new Set(su1.map((d) => d.partitionValues.rack))]).toEqual(
      Array.from({ length: 14 }, (_, i) => String(i + 1)),
    );

    const rack14 = devices.filter((d) => d.partitionValues.rack === '14');
    expect(rack14.map((d) => d.deviceIndex)).toEqual(Array.from({ length: 18 }, (_, i) => 235 + i));
    expect(rack14.map((d) => d.partitionIndices.rack)).toEqual(Array.from({ length: 18 }, (_, i) => i + 1));
    expect(rack14.map((d) => d.partitionIndices.su)).toEqual(Array.from({ length: 18 }, (_, i) => 235 + i));

    const feLink = v.links.find((l) => l.name === 'server-fe')!;
    expect(feLink).toMatchObject({ links: 129_024, fromPorts: 1, toPorts: 18 });
    const groupByName = new Map(v.groups.map((g) => [g.name, g]));
    const feSlices = planLinkInstanceSlices(groupByName, feLink);
    expect(feSlices).toHaveLength(7168);
    expect(Array.from(feSlices[13].fromDevs)).toEqual(Array.from({ length: 18 }, (_, i) => 234 + i));
    expect(Array.from(feSlices[13].toDevs)).toEqual([13]);

    const beLink = v.links.find((l) => l.name === 'server-be')!;
    expect(beLink).toMatchObject({ links: 258_048, fromPorts: 2, toPorts: 126 });

    const hw = topoHardware(lib, v);
    expect(hardwareProblems(lib, v, hw)).toEqual([]);
    const bom = estimateTopoBom(lib, v, {}, hw);
    expect(bom.links).toBe(258_048 + 129_024);
    const firstChunk = streamTopoConnectionsCsv(lib, v, { hardware: hw }).next().value!;
    expect(firstChunk.totalRows).toBe(258_048 + 129_024);
  });

  it('chains region > pod > rack with inherited scope', () => {
    const v = parseVirtual(`device_set_groups:
  server:
    role: server
    count: 24
    id_format: "reg{region}-pod{pod}-rack{rack}-u{rack.index}"
    partitions:
      - { key: region, count: 2 }
      - { key: pod, count: 3, per: region }
      - { key: rack, count: 2, per: pod }
    ports: { nic: p1 }
  tor:
    role: tor
    count: 12
    partitions:
      - { key: region, count: 2 }
      - { key: pod, count: 3, per: region }
      - { key: rack, count: 2, per: pod }
    ports: { down: p{1-2} }
topo:
  - name: srv-tor
    from: { group: server, key: "\${region}.\${pod}.\${rack}", ports: nic }
    to:   { group: tor,    key: "\${region}.\${pod}.\${rack}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
`);
    expect(v.problems).toEqual([]);
    expect(deviceIdProblems(v)).toEqual([]);

    const srv = v.groups[0];
    expect(srv.partitions.map((p) => ({ key: p.key, count: p.count, size: p.size, per: p.per }))).toEqual([
      { key: 'region', count: 2, size: 12, per: undefined },
      { key: 'pod', count: 3, size: 4, per: 'region' },
      { key: 'rack', count: 2, size: 2, per: 'pod' },
    ]);

    const devs = buildGroupDevices(srv, v);
    expect(devs).toHaveLength(24);
    const leafSets = new Set(devs.map((d) => `${d.partitionValues.region}.${d.partitionValues.pod}.${d.partitionValues.rack}`));
    expect(leafSets.size).toBe(12);
    expect(new Set(devs.map((d) => d.id)).size).toBe(24);
    expect(devs.every((d) => d.partitionIndices.rack === 1 || d.partitionIndices.rack === 2)).toBe(true);

    const vars = new Map(supportedIdVariables(srv, v).map((h) => [h.token, h.example]));
    expect(vars.get('{region.index}')).toBe('1..12');
    expect(vars.get('{pod.index}')).toBe('1..4');
    expect(vars.get('{rack.index}')).toBe('1..2');

    expect(v.links[0].links).toBe(24);
    expect(expandTopoConnections(lib, v)).toHaveLength(24);
  });

  it('normalizes legacy per list to scalar and rejects invalid per chains or non-divisible splits', () => {
    const parsedLegacy = parseVirtual(`device_set_groups:
  t0:
    role: tor
    count: 8
    partitions:
      - { key: su, count: 2 }
      - { key: plane, count: 4, per: [su] }
    ports: { p: e1 }
`);
    expect(parsedLegacy.problems).toEqual([]);
    expect(parsedLegacy.groups[0].partitions[1].per).toBe('su');

    const multiPer = parseVirtual(`device_set_groups:
  leaf:
    role: leaf
    count: 24
    partitions:
      - { key: region, count: 2 }
      - { key: pod, count: 3, per: region }
      - { key: rack, count: 2, per: [region, pod] }
    ports: { p: e1 }
`);
    expect(multiPer.problems.map((p) => p.message)).toEqual([
      'group leaf: partition rack: per takes one parent key; nest partitions as a chain instead',
    ]);

    const badPer = parseVirtual(`device_set_groups:
  g_unknown:
    role: tor
    count: 8
    partitions: [ { key: plane, count: 4, per: missing } ]
    ports: { p: e1 }
  g_forward:
    role: tor
    count: 8
    partitions: [ { key: plane, count: 4, per: su }, { key: su, count: 2 } ]
    ports: { p: e1 }
  g_self:
    role: tor
    count: 8
    partitions: [ { key: su, count: 2, per: su } ]
    ports: { p: e1 }
`);
    expect(badPer.problems.map((p) => p.message)).toEqual([
      'group g_unknown: partition plane: per "missing" is not a partition key of g_unknown',
      'group g_forward: partition plane: per "su" must name a partition written above it',
      'group g_self: partition su: per "su" forms a cycle',
    ]);

    const nonDiv = parseVirtual(`device_set_groups:
  flat_bad:
    role: server
    count: 100
    partitions: [ { key: rack, count: 18 } ]
    ports: { p: e1 }
  chain_bad:
    role: server
    count: 24
    partitions: [ { key: su, count: 4 }, { key: rack, count: 4, per: su } ]
    ports: { p: e1 }
`);
    expect(nonDiv.problems.map((p) => p.message)).toEqual([
      'group flat_bad: partition rack: 100 devices do not split into 18 equal sets (give sizes)',
      'group chain_bad: partition rack: 6 devices per su set do not split into 4 equal sets (give sizes)',
    ]);
  });

  it('expands range and comma keys in sizes, supports sizes + per, and rejects invalid sizes maps', () => {
    const rangeValid = parseVirtual(`device_set_groups:
  server:
    role: server
    count: 128898
    partitions: [ { key: su, sizes: { "1-511": 252, "512": 126 } } ]
    ports: { nic: p1 }
  comma_group:
    role: server
    count: 270
    partitions: [ { key: zone, sizes: { "1-3,7": 54, east: 54 } } ]
    ports: { nic: p1 }
  chained_sizes:
    role: server
    count: 144
    partitions: [ { key: pod, count: 2 }, { key: rack, sizes: { "1-2": 27, "3": 18 }, per: pod } ]
    ports: { nic: p1 }
`);
    expect(rangeValid.problems).toEqual([]);
    expect(deviceIdProblems(rangeValid)).toEqual([]);

    const srv = rangeValid.groups[0];
    expect(srv.partitions[0].count).toBe(512);
    expect(srv.partitions[0].sizes?.['1']).toBe(252);
    expect(srv.partitions[0].sizes?.['511']).toBe(252);
    expect(srv.partitions[0].sizes?.['512']).toBe(126);
    expect(previewGroupIds(srv, rangeValid)).toEqual({
      count: 128_898,
      first: 'server-1',
      last: 'server-128898',
    });

    const commaDevs = buildGroupDevices(rangeValid.groups[1], rangeValid);
    expect(commaDevs).toHaveLength(270);
    expect([...new Set(commaDevs.map((d) => d.partitionValues.zone))]).toEqual(['1', '2', '3', '7', 'east']);

    const chainedDevs = buildGroupDevices(rangeValid.groups[2], rangeValid);
    expect(chainedDevs).toHaveLength(144);
    expect(chainedDevs[0].partitionValues).toEqual({ pod: '1', rack: '1' });
    expect(chainedDevs[26].partitionValues).toEqual({ pod: '1', rack: '1' });
    expect(chainedDevs[27].partitionValues).toEqual({ pod: '1', rack: '2' });
    expect(chainedDevs[54].partitionValues).toEqual({ pod: '1', rack: '3' });
    expect(chainedDevs[71].partitionValues).toEqual({ pod: '1', rack: '3' });
    expect(chainedDevs[72].partitionValues).toEqual({ pod: '2', rack: '1' });
    expect(chainedDevs[143].partitionValues).toEqual({ pod: '2', rack: '3' });
    expect(chainedDevs[143].partitionIndices).toEqual({ pod: 72, rack: 18 });

    const badSizes = parseVirtual(`device_set_groups:
  overlap:
    role: server
    count: 40
    partitions: [ { key: su, sizes: { "1-3": 10, "2-4": 10 } } ]
    ports: { p: e1 }
  reversed:
    role: server
    count: 30
    partitions: [ { key: su, sizes: { "5-3": 10 } } ]
    ports: { p: e1 }
  as_list:
    role: server
    count: 72
    partitions: [ { key: su, sizes: [54, 18] } ]
    ports: { p: e1 }
  bad_root_sum:
    role: server
    count: 100
    partitions: [ { key: su, sizes: { "1-3": 20 } } ]
    ports: { p: e1 }
  bad_per_sum:
    role: server
    count: 144
    partitions: [ { key: pod, count: 2 }, { key: rack, sizes: { "1-2": 54, "3": 36 }, per: pod } ]
    ports: { p: e1 }
`);
    expect(badSizes.problems.map((p) => p.message)).toEqual([
      'group overlap: partition su: sizes value "2" overlaps across "1-3" and "2-4"',
      'group reversed: partition su: sizes range "5-3" is reversed',
      'group as_list: partition su: sizes must be a map, not a list',
      'group bad_root_sum: partition su sizes add up to 60, count is 100',
      'group bad_per_sum: partition rack sizes add up to 144, each pod set has 72 devices',
    ]);
  });

  it('resolves GroupPartitionModel.nthMatchingMember identically to brute-force enumeration across chains, flat splits, and uneven intervals', () => {
    const fixtures = [
      parseVirtual(`device_set_groups:
  g:
    role: server
    count: 24
    partitions:
      - { key: region, count: 2 }
      - { key: pod, count: 3, per: region }
      - { key: rack, count: 2, per: pod }
    ports: { p: e1 }
`).groups[0],
      parseVirtual(`device_set_groups:
  g:
    role: server
    count: 36
    partitions:
      - { key: su, sizes: { east: 24, west: 12 } }
      - { key: rack, count: 6 }
    ports: { p: e1 }
`).groups[0],
      parseVirtual(`device_set_groups:
  g:
    role: server
    count: 36
    partitions:
      - { key: su, count: 2 }
      - { key: rack, count: 3 }
    ports: { p: e1 }
`).groups[0],
      parseVirtual(`device_set_groups:
  g:
    role: server
    count: 16
    partitions:
      - { key: pod, count: 2 }
      - { key: rack, sizes: { "1-2": 3, "3": 2 }, per: pod }
    ports: { p: e1 }
`).groups[0],
    ];

    for (const g of fixtures) {
      const model = analyzeGroupPartitions(g)!;
      expect(model).toBeDefined();
      const allCoords = Array.from({ length: model.total }, (_, m) => model.coordAt(m).partitionValues);
      const keys = g.partitions.map((p) => p.key);

      const querySets: Record<string, string>[] = [{}];
      for (const k of keys) {
        for (const v of [...new Set(allCoords.map((c) => c[k]))]) querySets.push({ [k]: v });
      }
      for (let i = 0; i < keys.length; i++) {
        for (let j = 0; j < keys.length; j++) {
          if (i === j) continue;
          const k1 = keys[i];
          const k2 = keys[j];
          for (const v1 of [...new Set(allCoords.map((c) => c[k1]))]) {
            for (const v2 of [...new Set(allCoords.map((c) => c[k2]))]) {
              querySets.push({ [k1]: v1, [k2]: v2 });
            }
          }
        }
      }
      if (keys.length === 3) {
        querySets.push({ [keys[0]]: '2', [keys[1]]: '3', [keys[2]]: '1' });
      }

      for (const q of querySets) {
        const brute: number[] = [];
        for (let m = 0; m < model.total; m++) {
          if (Object.entries(q).every(([k, v]) => allCoords[m][k] === v)) brute.push(m);
        }
        expect(model.countMatchingSubset(q)).toBe(brute.length);
        expect(model.nthMatchingMember(q, 0)).toBeUndefined();
        expect(model.nthMatchingMember(q, brute.length + 1)).toBeUndefined();
        for (let ord = 1; ord <= brute.length; ord++) {
          expect(model.nthMatchingMember(q, ord)).toBe(brute[ord - 1]);
        }
      }

      expect(model.nthMatchingMember({ constructor: '1' }, 1)).toBeUndefined();
      expect(model.nthMatchingMember({ [keys[0]]: '999' }, 1)).toBeUndefined();
    }
  });
});
