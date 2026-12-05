import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { estimateTopoBom } from '../topo/bom';
import { expandTopoConnections, streamTopoConnectionsCsv } from '../topo/connections';
import { buildGroupDevices, deviceIdProblems, previewGroupIds, supportedIdVariables } from '../topo/devices';
import { DEFAULT_OPTIONS, layoutDiagram, nestingChoices, shownNesting, type SetBox } from '../topo/diagram';
import { renamePartition, setGroupField } from '../topo/edit';
import { planLinkInstanceSlices } from '../topo/expand';
import { hardwareProblems, topoHardware } from '../topo/hardware';
import { parseVirtual } from '../topo/virtual';

function collectSetLabels(box: SetBox): string[] {
  const out: string[] = [];
  if (box.label) out.push(box.label);
  for (const child of box.sets) {
    out.push(...collectSetLabels(child));
  }
  return out;
}

describe('single-parent partition forest, flat splits, and range-keyed sizes', () => {
  const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());

  it('splits flat partitions independently over member order at 129,024-device scale and pairs 18 servers per rack', () => {
    const yaml = `schema: dc-lab/topology@1
name: flat-129k
dc:
  id: dc1
device_set_groups:
  server:
    role: server
    count: 129024
    device_type: gpu-tray-1ru-lc-4x800g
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
    device_type: switch-64x800g-osfp
    id_format: "{dc.id}-su{su:3}-be{su.index:2}"
    partitions:
      - { key: su, count: 512 }
    ports:
      down: { ports: "osfp{1-63}{a,b}", optic: osfp-800g-2xdr4-ihs }
  fe_tor:
    role: tor
    count: 7168
    device_type: switch-64x800g-osfp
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

    const preview = previewGroupIds(server, v);
    expect(preview).toEqual({
      count: 129_024,
      first: 'dc1-su001-r0001-u01',
      last: 'dc1-su512-r7168-u18',
    });

    const devices = buildGroupDevices(server, v);
    expect(devices).toHaveLength(129_024);

    // su 1 = members 1..252 = racks 1..14
    const su1 = devices.slice(0, 252);
    expect(su1.every((d) => d.partitionValues.su === '1')).toBe(true);
    expect(devices[252].partitionValues.su).toBe('2');
    expect([...new Set(su1.map((d) => d.partitionValues.rack))]).toEqual(
      Array.from({ length: 14 }, (_, i) => String(i + 1)),
    );

    // rack 14 = members 235..252 (1-based deviceIndex)
    const rack14 = devices.filter((d) => d.partitionValues.rack === '14');
    expect(rack14.map((d) => d.deviceIndex)).toEqual(Array.from({ length: 18 }, (_, i) => 235 + i));
    expect(rack14.map((d) => d.partitionIndices.rack)).toEqual(Array.from({ length: 18 }, (_, i) => i + 1));
    expect(rack14.map((d) => d.partitionIndices.su)).toEqual(Array.from({ length: 18 }, (_, i) => 235 + i));

    // Link key "${rack}" pairs the 18 servers of each rack with that rack's peer TOR.
    const feLink = v.links.find((l) => l.name === 'server-fe')!;
    expect(feLink.links).toBe(129_024);
    expect(feLink.fromPorts).toBe(1);
    expect(feLink.toPorts).toBe(18);
    const groupByName = new Map(v.groups.map((g) => [g.name, g]));
    const feSlices = planLinkInstanceSlices(groupByName, feLink);
    expect(feSlices).toHaveLength(7168);
    const slice14 = feSlices[13];
    expect(Array.from(slice14.fromDevs)).toEqual(Array.from({ length: 18 }, (_, i) => 234 + i));
    expect(Array.from(slice14.toDevs)).toEqual([13]);

    // Link key "${su}" pairs the 252 servers of each SU round-robin across the 4 be_t0 switches of that SU (252 * 2 * 512 = 258,048).
    const beLink = v.links.find((l) => l.name === 'server-be')!;
    expect(beLink.links).toBe(258_048);
    expect(beLink.fromPorts).toBe(2);
    expect(beLink.toPorts).toBe(126);

    const hw = topoHardware(lib, v);
    expect(hardwareProblems(lib, v, hw)).toEqual([]);
    const bom = estimateTopoBom(lib, v, {}, hw);
    expect(bom.links).toBe(258_048 + 129_024);
    const firstChunk = streamTopoConnectionsCsv(lib, v, { hardware: hw }).next().value!;
    expect(firstChunk.totalRows).toBe(258_048 + 129_024);
  });

  it('draws flat finer partitions nested inside coarser ones with zero 0.0 dev sets and lines for every link', () => {
    const yaml = `schema: dc-lab/topology@1
name: flat-diagram
device_set_groups:
  server:
    role: server
    count: 129024
    partitions:
      - { key: su, count: 512 }
      - { key: rack, count: 7168 }
    ports:
      be: p1
      fe: p2
  be_t0:
    role: tor
    count: 512
    partitions:
      - { key: su, count: 512 }
    ports:
      down: p{1-252}
  fe_tor:
    role: tor
    count: 7168
    partitions:
      - { key: rack, count: 7168 }
    ports:
      down: p{1-18}
topo:
  - name: server-be
    from: { group: server, key: "\${su}", ports: be }
    to:   { group: be_t0,  key: "\${su}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
  - name: server-fe
    from: { group: server, key: "\${rack}", ports: fe }
    to:   { group: fe_tor, key: "\${rack}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
`;
    const v = parseVirtual(yaml);
    expect(v.problems).toEqual([]);
    const server = v.groups.find((g) => g.name === 'server')!;
    expect(nestingChoices(server)).toEqual(['su', 'rack', 'su>rack']);
    expect(shownNesting(server, DEFAULT_OPTIONS, v)).toBe('su>rack');

    const diagram = layoutDiagram(v, DEFAULT_OPTIONS, {}, {});
    const allLabels = diagram.boxes.flatMap((b) => collectSetLabels(b.body));
    expect(allLabels.some((lbl) => lbl.includes('0.0 dev') || lbl.includes(' 0 dev'))).toBe(false);

    const serverBox = diagram.boxes.find((b) => b.group.name === 'server')!;
    expect(serverBox.caption).toBe('su 512 x 252 › rack 7168 x 18');
    expect(serverBox.body.sets.map((s) => s.label)).toEqual([
      'su 1 · 252 dev',
      'su 2 · 252 dev',
      'su 512 · 252 dev',
    ]);
    expect(serverBox.body.sets[0].sets[0].sets.map((s) => s.label)).toEqual([
      'rack 1 · 18 dev',
      'rack 2 · 18 dev',
      'rack 14 · 18 dev',
    ]);
    expect(serverBox.body.sets[1].sets[0].sets.map((s) => s.label)).toEqual([
      'rack 15 · 18 dev',
      'rack 16 · 18 dev',
      'rack 28 · 18 dev',
    ]);
    expect(serverBox.body.sets[2].sets[0].sets.map((s) => s.label)).toEqual([
      'rack 7155 · 18 dev',
      'rack 7156 · 18 dev',
      'rack 7168 · 18 dev',
    ]);

    // Every link spec touching `server` draws non-empty lines.
    expect(v.links).toHaveLength(2);
    v.links.forEach((lnk, linkIdx) => {
      expect(diagram.lines.filter((ln) => ln.link === linkIdx).length, `${lnk.name} should draw lines`).toBeGreaterThan(0);
    });

    // Non-nesting flat splits (e.g. count: 36, su: 2 of 18, rack: 3 of 12 — rack 2 straddles su 1 / su 2) draw only the chosen split without 0.0 dev.
    const nonNesting = parseVirtual(`device_set_groups:
  server:
    role: server
    count: 36
    partitions:
      - { key: su, count: 2 }
      - { key: rack, count: 3 }
    ports: { a: p1, b: p2 }
  t_su:
    role: tor
    count: 2
    partitions: [ { key: su, count: 2 } ]
    ports: { d: p{1-18} }
  t_rack:
    role: tor
    count: 3
    partitions: [ { key: rack, count: 3 } ]
    ports: { d: p{1-12} }
topo:
  - { name: by-su, from: { group: server, key: "\${su}", ports: a }, to: { group: t_su, key: "\${su}", ports: d }, pattern: { type: mesh, per_pair: 1 } }
  - { name: by-rack, from: { group: server, key: "\${rack}", ports: b }, to: { group: t_rack, key: "\${rack}", ports: d }, pattern: { type: mesh, per_pair: 1 } }
`);
    expect(nonNesting.problems).toEqual([]);
    expect(buildGroupDevices(nonNesting.groups[0])).toHaveLength(36);
    expect(nestingChoices(nonNesting.groups[0])).toEqual(['su', 'rack']);
    const nonNestDiag = layoutDiagram(nonNesting, DEFAULT_OPTIONS, {}, {});
    const nonNestLabels = nonNestDiag.boxes.flatMap((b) => collectSetLabels(b.body));
    expect(nonNestLabels.some((lbl) => lbl.includes('0.0 dev'))).toBe(false);
    expect(nonNestDiag.boxes[0].body.sets.map((s) => s.label)).toEqual(['su 1 · 18 dev', 'su 2 · 18 dev']);
    nonNesting.links.forEach((lnk, linkIdx) => {
      expect(nonNestDiag.lines.filter((ln) => ln.link === linkIdx).length, `${lnk.name} should draw lines`).toBeGreaterThan(0);
    });
  });

  it('chains region > pod > rack with inherited scope (12 leaf rack sets of 2 devices = 24 devices)', () => {
    const v = parseVirtual(`device_set_groups:
  server:
    role: server
    count: 24
    id_format: "reg{region}-pod{pod}-rack{rack}-u{rack.index}"
    partitions:
      - { key: region, count: 2 }
      - { key: pod, count: 3, per: region }
      - { key: rack, count: 2, per: pod }
    ports:
      nic: p1
  tor:
    role: tor
    count: 12
    partitions:
      - { key: region, count: 2 }
      - { key: pod, count: 3, per: region }
      - { key: rack, count: 2, per: pod }
    ports:
      down: p{1-2}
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

  it('reads per: [su] as scalar per: su, emits scalar form on edits, and rejects invalid per / non-divisible splits', () => {
    const legacy = `device_set_groups:
  t0:
    role: tor
    count: 8
    partitions:
      - { key: su, count: 2 }
      - { key: plane, count: 4, per: [su] }
    ports: { p: e1 }
`;
    const parsedLegacy = parseVirtual(legacy);
    expect(parsedLegacy.problems).toEqual([]);
    expect(parsedLegacy.groups[0].partitions[1].per).toBe('su');

    // Renaming parent or child partition emits scalar `per: pod` (never `[pod]`).
    const renamedParent = renamePartition(legacy, 't0', 0, 'pod');
    expect(renamedParent).toContain('per: pod');
    expect(renamedParent).not.toContain('[pod]');
    const renamedChild = renamePartition(legacy, 't0', 1, 'rail');
    expect(renamedChild).toContain('per: su');
    expect(renamedChild).not.toContain('[su]');
    const editedPer = setGroupField(legacy, 't0', ['partitions', 1, 'per'], ['su']);
    expect(editedPer).toContain('per: su');
    expect(editedPer).not.toContain('[su]');

    // Two-item `per` list reports exact required error message.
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

    // Unknown parent, forward reference, self-cycle, and 2-node cycle are reported cleanly.
    const badPer = parseVirtual(`device_set_groups:
  g_unknown:
    role: tor
    count: 8
    partitions:
      - { key: plane, count: 4, per: missing }
    ports: { p: e1 }
  g_forward:
    role: tor
    count: 8
    partitions:
      - { key: plane, count: 4, per: su }
      - { key: su, count: 2 }
    ports: { p: e1 }
  g_self:
    role: tor
    count: 8
    partitions:
      - { key: su, count: 2, per: su }
    ports: { p: e1 }
`);
    expect(badPer.problems.map((p) => p.message)).toEqual([
      'group g_unknown: partition plane: per "missing" is not a partition key of g_unknown',
      'group g_forward: partition plane: per "su" must name a partition written above it',
      'group g_self: partition su: per "su" forms a cycle',
    ]);

    // Non-divisible flat and chained splits report group, key, and numbers.
    const nonDiv = parseVirtual(`device_set_groups:
  flat_bad:
    role: server
    count: 100
    partitions:
      - { key: rack, count: 18 }
    ports: { p: e1 }
  chain_bad:
    role: server
    count: 24
    partitions:
      - { key: su, count: 4 }
      - { key: rack, count: 4, per: su }
    ports: { p: e1 }
`);
    expect(nonDiv.problems.map((p) => p.message)).toEqual([
      'group flat_bad: partition rack: 100 devices do not split into 18 equal sets (give sizes)',
      'group chain_bad: partition rack: 6 devices per su set do not split into 4 equal sets (give sizes)',
    ]);
  });

  it('expands range and comma keys in sizes, supports sizes + per, and rejects overlaps, reversed ranges, lists, and mismatched sums', () => {
    const rangeValid = parseVirtual(`device_set_groups:
  server:
    role: server
    count: 128898
    partitions:
      - { key: su, sizes: { "1-511": 252, "512": 126 } }
    ports: { nic: p1 }
  comma_group:
    role: server
    count: 270
    partitions:
      - { key: zone, sizes: { "1-3,7": 54, east: 54 } }
    ports: { nic: p1 }
  chained_sizes:
    role: server
    count: 144
    partitions:
      - { key: pod, count: 2 }
      - { key: rack, sizes: { "1-2": 27, "3": 18 }, per: pod }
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

    const diag = layoutDiagram(rangeValid, DEFAULT_OPTIONS, {}, {});
    expect(diag.boxes[0].body.sets.map((s) => s.label)).toEqual([
      'su 1 · 252 dev',
      'su 2 · 252 dev',
      'su 512 · 126 dev',
    ]);

    // Invalid range / list / sum cases
    const badSizes = parseVirtual(`device_set_groups:
  overlap:
    role: server
    count: 40
    partitions:
      - { key: su, sizes: { "1-3": 10, "2-4": 10 } }
    ports: { p: e1 }
  reversed:
    role: server
    count: 30
    partitions:
      - { key: su, sizes: { "5-3": 10 } }
    ports: { p: e1 }
  as_list:
    role: server
    count: 72
    partitions:
      - { key: su, sizes: [54, 18] }
    ports: { p: e1 }
  bad_root_sum:
    role: server
    count: 100
    partitions:
      - { key: su, sizes: { "1-3": 20 } }
    ports: { p: e1 }
  bad_per_sum:
    role: server
    count: 144
    partitions:
      - { key: pod, count: 2 }
      - { key: rack, sizes: { "1-2": 54, "3": 36 }, per: pod }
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
});
