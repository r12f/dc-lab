import { describe, expect, it } from 'vitest';
import { library } from '../../test/builders';
import { expandTopoConnections } from './connections';
import { buildGroupDevices, deviceIdProblems, previewGroupIds, topoDeviceIdMap } from './devices';
import { layoutDiagram } from './diagram';
import { addGroup, addLink, deleteGroup, linksOfGroup, newGroupName, newLinkName, renameGroup, renamePartition, renamePool, setDcId, setGroupField, setLinkField, readPartitionSizesEntries, setDcField, setPartitionSizes, setPartitionSplit, setPhysicalTopoSections, topoDoc, type GeneratedDeviceLabel, type GeneratedGroupMapping } from './edit';
import { topoHardware } from './hardware';
import { SAMPLE_TOPOLOGY } from './sample';
import { parseVirtual } from './virtual';
import { parseYaml } from './yaml';

const SRC = `schema: dc-lab/topology@1
name: demo

# groups
device_set_groups:
  server:
    role: nic   # the role
    count: 4
    partitions:
      - { key: pod, count: 2 }
      # second level
      - { key: pair, sizes: { "1": 3, "2": 1 } }
    ports:
      nic: p{1-2}        # both NICs

  tor:
    role: T0
    count: 2
    partitions: [ { key: pod, count: 2 } ]
    ports: { down: etp{1-4}{a,b}, up: etp{5-8} }

  flat: { role: x, count: 1, ports: { p: q{1-2} } }

topo:
  - name: server-tor             # each server to its pod's tor
    from: { group: server, key: "\${pod}", ports: nic }
    to:   { group: tor,    key: "\${pod}", ports: down }
    pattern: { type: mesh, per_pair: 1 }

  - { name: tor-flat, from: { group: tor, ports: up }, to: { group: flat, ports: p }, pattern: { type: mesh, per_pair: 1 } }

# 3. MAPPING
mapping:
  - group: server
    members: [ { select: { rack: "*" } } ]
`;

function changed(a: string, b: string): string[] {
  const x = a.split('\n');
  const y = b.split('\n');
  return y.flatMap((line, i) => (line !== x[i] ? [line] : []));
}

describe('topology edits', () => {
  it('renames a group with the link ends and mapping entries naming it', () => {
    const out = renameGroup(SRC, 'tor', 'leaf');
    const d = parseYaml(out) as { topo: { from: { group: string }; to: { group: string } }[] };
    expect([d.topo[0]!.to.group, d.topo[1]!.from.group]).toEqual(['leaf', 'leaf']);
    expect(parseVirtual(out).problems).toEqual([]);
    expect(renameGroup(SRC, 'server', 'gpu')).toContain('mapping:\n  - group: gpu\n');
  });

  it('renames a pool with the link ends using it', () => {
    const out = renamePool(SRC, 'server', 'nic', 'eth');
    expect(changed(SRC, out)).toEqual([
      '      eth: p{1-2}        # both NICs',
      '    from: { group: server, key: "${pod}", ports: eth }',
    ]);
    expect(parseVirtual(out).problems).toEqual([]);
  });

  it('deletes a group with its links and mapping entries', () => {
    expect(linksOfGroup(SRC, 'tor')).toEqual([0, 1]);
    const out = deleteGroup(SRC, 'server');
    const d = parseYaml(out) as { device_set_groups: object; topo: unknown[]; mapping: unknown[] };
    expect([Object.keys(d.device_set_groups), d.topo.length, d.mapping]).toEqual([['tor', 'flat'], 1, []]);
  });

  it("adds groups and links in the file's style, creating their sections when missing", () => {
    const name = newGroupName(SRC);
    const g = addGroup(SRC, name, { role: 'x', count: 2, ports: { p: 'p{1-4}' } });
    expect(g).toContain(
      '  flat: { role: x, count: 1, ports: { p: q{1-2} } }\n\n  group:\n    role: x\n    count: 2\n    ports:\n      p: p{1-4}\n\ntopo:',
    );

    const link = {
      name: newLinkName(SRC),
      from: { group: 'server', ports: 'nic' },
      to: { group: 'flat', ports: 'p' },
      pattern: { type: 'mesh', per_pair: 1 },
    };
    const l = addLink(SRC, link);
    expect(l.index).toBe(2);
    expect(l.source).toContain(
      'per_pair: 1 } }\n\n  - name: link\n    from: { group: server, ports: nic }\n    to: { group: flat, ports: p }\n    pattern: { type: mesh, per_pair: 1 }\n\n# 3. MAPPING',
    );
    expect((parseYaml(l.source) as { topo: unknown[] }).topo[2]).toEqual(link);

    const fresh = addLink(
      addGroup('schema: dc-lab/topology@1\nname: t\n', 'a', { role: 'r', count: 1, ports: { p: 'p1' } }),
      { ...link, from: { group: 'a', ports: 'p' }, to: { group: 'a', ports: 'p' } },
    ).source;
    expect(fresh).toBe(
      'schema: dc-lab/topology@1\nname: t\ndevice_set_groups:\n  a:\n    role: r\n    count: 1\n    ports:\n      p: p1\ntopo:\n  - name: link\n    from: { group: a, ports: p }\n    to: { group: a, ports: p }\n    pattern: { type: mesh, per_pair: 1 }\n',
    );
  });

  it('sets link fields, dc.id, id_format, and collapses pools back to plain ports when optic is cleared', () => {
    expect(changed(SRC, setLinkField(SRC, 0, ['pattern', 'type'], 'round-robin'))).toEqual([
      '    pattern: { type: round-robin, per_pair: 1 }',
    ]);
    expect(changed(SRC, setLinkField(SRC, 0, ['name'], 'st'))).toEqual([
      "  - name: st             # each server to its pod's tor",
    ]);

    const cabled0 = setLinkField(SRC, 0, ['cable'], 'mpo12-smf');
    expect(cabled0).toContain('    pattern: { type: mesh, per_pair: 1 }\n    cable: mpo12-smf\n');
    expect(setLinkField(cabled0, 0, ['cable'], undefined)).toBe(SRC);

    const cabled1 = setLinkField(SRC, 1, ['cable'], 'dac-800g');
    expect(changed(SRC, cabled1)).toEqual([
      '  - { name: tor-flat, from: { group: tor, ports: up }, to: { group: flat, ports: p }, pattern: { type: mesh, per_pair: 1 }, cable: dac-800g }',
    ]);

    const withDc = setDcId(SRC, 'us-west-2');
    expect(parseVirtual(withDc).dc).toEqual({ id: 'us-west-2' });
    expect(withDc.indexOf('dc:')).toBeGreaterThan(withDc.indexOf('name: demo'));
    expect(withDc.indexOf('dc:')).toBeLessThan(withDc.indexOf('device_set_groups:'));
    expect(parseVirtual(setDcId(withDc, 'eu-central-1')).dc).toEqual({ id: 'eu-central-1' });
    expect(setDcId(withDc, '')).toBe(SRC);
    expect(setDcId(withDc, undefined)).toBe(SRC);

    const withFmt = setGroupField(SRC, 'server', ['id_format'], '{dc.id}-{group.role}-{device.index:2}');
    expect(parseVirtual(withFmt).groups[0]!.idFormat).toBe('{dc.id}-{group.role}-{device.index:2}');
    expect(setGroupField(withFmt, 'server', ['id_format'], undefined)).toBe(SRC);

    const withOptic = setGroupField(SRC, 'server', ['ports', 'nic'], { ports: 'p{1-2}', optic: 'o1' });
    expect(setGroupField(withOptic, 'server', ['ports', 'nic', 'optic'], undefined)).toBe(SRC);
  });

  it('writes link filters as a flow map on block-formatted link ends and restores YAML on removal', () => {
    const blockLinkYaml = `schema: dc-lab/topology@1
name: block-link
device_set_groups:
  a:
    role: leaf
    count: 16
    partitions:
      - { key: su, count: 4 }
    ports:
      up: etp{1-16}
  b:
    role: spine
    count: 16
    partitions:
      - { key: su, count: 4 }
    ports:
      down: etp{1-16}
topo:
  - name: a-b
    from:
      group: a
      ports: up
    to:
      group: b
      ports: down
    pattern:
      type: mesh
      per_pair: 1
`;
    const withFilter = setLinkField(blockLinkYaml, 0, ['from', 'filters', 'su.index'], '1-3');
    expect(withFilter).toContain('    from:\n      group: a\n      ports: up\n      filters: { su.index: 1-3 }\n');
    expect(setLinkField(withFilter, 0, ['from', 'filters', 'su.index'], undefined)).toBe(blockLinkYaml);
  });
});

describe('partition key rename', () => {
  const lib = library();

  it('updates link keys, filters, id_format, and preserves 672 connections on starter topology', () => {
    const withFmt = setGroupField(SAMPLE_TOPOLOGY, 't0', ['id_format'], '{group.id}-{su}-{set.device.index}');
    const vBefore = parseVirtual(withFmt);
    expect(vBefore.problems).toEqual([]);
    expect(deviceIdProblems(vBefore).some((p) => p.message.includes('unknown variable'))).toBe(false);
    expect(previewGroupIds(buildGroupDevices(vBefore.groups.find((g) => g.name === 't0')!, vBefore))).toEqual({
      first: 't0-1-1',
      last: 't0-4-1',
      count: 32,
    });
    expect(expandTopoConnections(lib, vBefore)).toHaveLength(672);

    const afterT0 = renamePartition(withFmt, 't0', 0, 'pod');
    const afterT2 = renamePartition(afterT0, 't2', 0, 'pod');
    const vAfter = parseVirtual(afterT2);
    expect(vAfter.problems).toEqual([]);
    expect(deviceIdProblems(vAfter).some((p) => p.message.includes('unknown variable'))).toBe(false);

    const serverT0 = vAfter.links.find((l) => l.name === 'server-t0')!;
    expect(serverT0.from).toMatchObject({ group: 'server', key: '${su}', ports: 'nic' });
    expect(serverT0.to).toMatchObject({ group: 't0', key: '${pod}', ports: 'down' });
    expect(serverT0.links).toBe(512);

    const t1T2 = vAfter.links.find((l) => l.name === 't1-t2')!;
    expect(t1T2.from).toMatchObject({ group: 't1', key: '${plane}', ports: 'up' });
    expect(t1T2.to.filters).toEqual({ 'pod.index': '1-3' });
    expect(t1T2.links).toBe(32);
    expect(afterT2).toContain('    to:   { group: t2, filters: { pod.index: 1-3 }, ports: down }');

    const t0After = vAfter.groups.find((g) => g.name === 't0')!;
    expect(t0After.idFormat).toBe('{group.id}-{pod}-{set.device.index}');
    expect(previewGroupIds(buildGroupDevices(t0After, vAfter))).toEqual({
      first: 't0-1-1',
      last: 't0-4-1',
      count: 32,
    });

    const uniqueSrc = renamePartition(
      setGroupField(SAMPLE_TOPOLOGY, 't0', ['id_format'], '{group.id}-{su}-{plane}'),
      't0',
      0,
      'pod',
    );
    const vUnique = parseVirtual(uniqueSrc);
    expect(vUnique.problems).toEqual([]);
    expect(deviceIdProblems(vUnique)).toEqual([]);

    const conns = expandTopoConnections(lib, vAfter, topoHardware(lib, vAfter), topoDeviceIdMap(vUnique));
    expect(conns).toHaveLength(672);
    expect(conns[0]!.toDeviceId).toBe('t0-1-1');
    expect(layoutDiagram(vAfter).lines.length).toBeGreaterThan(0);
  });

  it('updates composite keys, hyphenated keys, padded id_format tokens, sibling per lists, and mapping set_keys without touching physical labels', () => {
    const complexYaml = `schema: dc-lab/topology@1
name: fabric
device_set_groups:
  leaf:
    role: leaf
    count: 16
    id_format: "{dc.id}-{su:2}-{su.index:3}-{set.index:2}-{set.device.index:2}-{su_other}"
    partitions:
      - { key: su, count: 2 }
      - { key: rail, count: 4, per: [su] }
    ports:
      up: etp{1-8}
      peer: etp{9-16}
  spine:
    role: spine
    count: 8
    partitions:
      - { key: su, count: 2 }
      - { key: rail, count: 4, per: [su] }
    ports:
      down: etp{1-16}
topo:
  - name: leaf-spine
    from: { group: leaf, key: "\${su}.\${rail}", filters: { su: "1", su.index: 1-4 }, ports: up }
    to:   { group: spine, key: "\${su}.\${rail}", filters: { su: "1" }, ports: down }
    pattern: { type: mesh, per_pair: 1 }
  - name: leaf-self
    from: { group: leaf, key: "\${su}", ports: peer }
    to:   { group: leaf, key: "\${su}", ports: peer }
    pattern: { type: mesh, per_pair: 1 }
mapping:
  - group: leaf
    members:
      - { select: { su: "*" }, set_keys: { su: "\${label.su}", rail: "\${set.su.index}" } }
  - group: spine
    members:
      - { select: { su: "*" }, set_keys: { su: "\${label.su}", rail: "\${set.su.index}" } }
`;

    expect(renamePartition(complexYaml, 'leaf', 0, 'rail')).toBe(complexYaml);

    const renamed = renamePartition(complexYaml, 'leaf', 0, 'scale-unit');
    const v = parseVirtual(renamed);
    expect(v.problems).toEqual([]);

    const leaf = v.groups.find((g) => g.name === 'leaf')!;
    expect(leaf.partitions.map((p) => ({ key: p.key, per: p.per }))).toEqual([
      { key: 'scale-unit', per: undefined },
      { key: 'rail', per: 'scale-unit' },
    ]);
    expect(renamed).toContain('per: scale-unit');
    expect(renamed).not.toContain('[scale-unit]');
    expect(leaf.idFormat).toBe('{dc.id}-{scale-unit:2}-{scale-unit.index:3}-{set.index:2}-{set.device.index:2}-{su_other}');

    const leafSpine = v.links.find((l) => l.name === 'leaf-spine')!;
    expect(leafSpine.from.key).toBe('${scale-unit}.${rail}');
    expect(leafSpine.from.filters).toEqual({ 'scale-unit': '1', 'scale-unit.index': '1-4' });
    expect(leafSpine.to.key).toBe('${su}.${rail}');
    expect(leafSpine.to.filters).toEqual({ su: '1' });

    const leafSelf = v.links.find((l) => l.name === 'leaf-self')!;
    expect(leafSelf.from.key).toBe('${scale-unit}');
    expect(leafSelf.to.key).toBe('${scale-unit}');

    const complexConns = expandTopoConnections(lib, v);
    expect(complexConns.filter((c) => c.linkName === 'leaf-spine')).toHaveLength(4);
    expect(complexConns.filter((c) => c.linkName === 'leaf-self')).toHaveLength(56);
    expect(complexConns).toHaveLength(60);

    const hyphenStarter = parseVirtual(renamePartition(SAMPLE_TOPOLOGY, 't0', 0, 'scale-unit'));
    expect(hyphenStarter.problems).toEqual([]);
    expect(expandTopoConnections(lib, hyphenStarter)).toHaveLength(672);

    const doc = parseYaml(renamed) as {
      mapping: { group: string; members: { select: Record<string, string>; set_keys: Record<string, string> }[] }[];
    };
    expect(doc.mapping[0]!.members[0]).toEqual({
      select: { su: '*' },
      set_keys: { 'scale-unit': '${label.su}', rail: '${set.scale-unit.index}' },
    });
    expect(doc.mapping[1]!.members[0]).toEqual({
      select: { su: '*' },
      set_keys: { su: '${label.su}', rail: '${set.su.index}' },
    });
  });

  it('populates missing or empty partition keys and rewrites numeric or boolean scalar partition keys', () => {
    for (const partLine of ['- { count: 4 }', '- { key: "", count: 4 }', '- key:\n        count: 4']) {
      const missingKeyYaml = `schema: dc-lab/topology@1
name: missing-key
device_set_groups:
  t0:
    role: tor
    count: 8
    id_format: "{group.id}-{device.index}"
    partitions:
      ${partLine}
    ports:
      down: p{1-4}
topo: []
`;
      expect(parseVirtual(missingKeyYaml).problems.map((p) => p.message)).toContain('group t0: partition needs a key');
      const populated = renamePartition(missingKeyYaml, 't0', 0, 'pod');
      expect(populated).not.toBe(missingKeyYaml);
      const parsed = parseVirtual(populated);
      expect(parsed.problems).toEqual([]);
      expect(parsed.groups[0]!.partitions[0]).toMatchObject({ key: 'pod', count: 4, size: 2 });
      expect(parsed.groups[0]!.idFormat).toBe('{group.id}-{device.index}');
    }

    const numericKeyYaml = `schema: dc-lab/topology@1
name: scalar-keys
device_set_groups:
  leaf:
    role: leaf
    count: 8
    id_format: "{group.id}-{1}-{1.index:2}"
    partitions:
      - { key: 1, count: 2 }
      - { key: true, count: 2, per: [1] }
    ports:
      up: p{1-8}
  spine:
    role: spine
    count: 2
    partitions:
      - { key: pod, count: 2 }
    ports:
      down: p{1-8}
topo:
  - name: leaf-spine
    from: { group: leaf, key: "\${1}", filters: { "1": "1", "1.index": 1-4, "true": "1" }, ports: up }
    to:   { group: spine, key: "\${pod}", filters: { pod: "1" }, ports: down }
    pattern: { type: mesh, per_pair: 1 }
mapping:
  - group: leaf
    members:
      - { select: { rack: "*" }, set_keys: { "1": "\${label.rack}", "true": "\${set.1.index}" } }
`;
    const afterNumeric = renamePartition(numericKeyYaml, 'leaf', 0, 'pod');
    const afterBoth = renamePartition(afterNumeric, 'leaf', 1, 'plane');
    const v = parseVirtual(afterBoth);
    expect(v.problems).toEqual([]);

    const leaf = v.groups.find((g) => g.name === 'leaf')!;
    expect(leaf.partitions.map((p) => ({ key: p.key, per: p.per }))).toEqual([
      { key: 'pod', per: undefined },
      { key: 'plane', per: 'pod' },
    ]);
    expect(afterBoth).toContain('per: pod');
    expect(afterBoth).not.toContain('[pod]');
    expect(leaf.idFormat).toBe('{group.id}-{pod}-{pod.index:2}');
    expect(v.links[0]!.from).toMatchObject({
      group: 'leaf',
      key: '${pod}',
      filters: { pod: '1', 'pod.index': '1-4', plane: '1' },
    });
    expect(expandTopoConnections(lib, v)).toHaveLength(2);

    const doc = parseYaml(afterBoth) as {
      mapping: { group: string; members: { set_keys: Record<string, string> }[] }[];
    };
    expect(doc.mapping[0]!.members[0]!.set_keys).toEqual({
      pod: '${label.rack}',
      plane: '${set.pod.index}',
    });
  });
});

describe('topology YAML edits', () => {
  it('emits scalar per on partition renames and setGroupField edits', () => {
    const legacy = `device_set_groups:
  t0:
    role: tor
    count: 8
    partitions:
      - { key: su, count: 2 }
      - { key: plane, count: 4, per: [su] }
    ports: { p: e1 }
`;
    const renamedParent = renamePartition(legacy, 't0', 0, 'pod');
    expect(renamedParent).toContain('per: pod');
    expect(renamedParent).not.toContain('[pod]');

    const renamedChild = renamePartition(legacy, 't0', 1, 'rail');
    expect(renamedChild).toContain('per: su');
    expect(renamedChild).not.toContain('[su]');

    const editedPer = setGroupField(legacy, 't0', ['partitions', 1, 'per'], ['su']);
    expect(editedPer).toContain('per: su');
    expect(editedPer).not.toContain('[su]');
  });

  it('avoids default link <n> collisions when picking a new link name', () => {
    const unnamedOne = `schema: dc-lab/topology@1
name: t
device_set_groups:
  a: { role: leaf, count: 2, ports: { p: p1 } }
topo:
  - from: { group: a, ports: p }
    to: { group: a, ports: p }
    pattern: { type: mesh, per_pair: 1 }
`;
    expect(newLinkName(unnamedOne, 'link 1')).not.toBe('link 1');
  });
});

const COMMENTED_TOPO = `# Cluster header comment
schema: dc-lab/topology@1
name: pod-east

# Group definitions
device_set_groups:
  server:
    role: server         # compute nodes
    count: 32
    partitions:
      - { key: su, count: 2 }   # two scale units
    device_type: gpu-node
    ports:
      nic: { ports: "be{1-4}", optic: osfp-800g-dr8 }  # backend NICs

  t0:
    role: tor
    count: 4
    partitions:
      - { key: su, count: 2 }
      - { key: plane, count: 2, per: su }
    device_type: sw-osfp
    ports:
      down: { ports: "osfp{1-32}", optic: osfp-800g-dr8-ihs }

# Link rules
topo:
  - name: server-t0      # rail mesh inside each SU
    from: { group: server, key: "\${su}", ports: nic }
    to:   { group: t0,     key: "\${su}", ports: down }
    pattern: { type: mesh, per_pair: 2 }
    cable: mpo16-smf
`;

describe('topology lossless YAML editors', () => {
  it('round-trips setDcField, setDcId, setGroupField for rack_design/row_position, and setPhysicalTopoSections without disturbing comments', () => {
    let s = setDcField(COMMENTED_TOPO, 'tiles_per_row', 16);
    s = setDcField(s, 'row_power_kw', 195.5);
    s = setDcField(s, 'colo_power_kw', 30000);
    s = setDcField(s, 'id', 'dc-hall-a');
    s = setDcField(s, 'colo_columns', 8);
    s = setDcField(s, 'row_blocks', 2);
    s = setDcField(s, 'colo_rows', 4);
    s = setDcField(s, 'rows_per_block', 4);

    expect(s.indexOf('dc:')).toBeLessThan(s.indexOf('device_set_groups:'));
    const dcSection = s.slice(s.indexOf('dc:'), s.indexOf('device_set_groups:'));
    expect(dcSection).toBe(
      `dc:\n  id: dc-hall-a\n  colo_rows: 4\n  colo_columns: 8\n  colo_power_kw: 30000\n  row_blocks: 2\n  rows_per_block: 4\n  tiles_per_row: 16\n  row_power_kw: 195.5\n`,
    );
    expect(parseVirtual(s).dc).toEqual({
      id: 'dc-hall-a',
      coloRows: 4,
      coloColumns: 8,
      coloPowerKw: 30000,
      rowBlocks: 2,
      rowsPerBlock: 4,
      tilesPerRow: 16,
      rowPowerKw: 195.5,
    });

    s = setDcField(s, 'id', '');
    s = setDcField(s, 'colo_rows', '');
    s = setDcField(s, 'colo_columns', undefined);
    s = setDcField(s, 'colo_power_kw', undefined);
    s = setDcField(s, 'row_blocks', undefined);
    s = setDcField(s, 'rows_per_block', '');
    s = setDcField(s, 'tiles_per_row', undefined);
    expect(parseVirtual(s).dc).toEqual({ rowPowerKw: 195.5 });
    s = setDcField(s, 'row_power_kw', undefined);
    expect(s).toBe(COMMENTED_TOPO);

    const updatedId = setDcId(COMMENTED_TOPO, 'dc-west-2');
    expect(parseVirtual(updatedId).dc).toEqual({ id: 'dc-west-2' });
    const clearedId = setDcId(updatedId, '   ');
    expect(parseVirtual(clearedId).dc).toBeUndefined();
    expect(clearedId).not.toContain('\ndc:');

    const flowBase = `schema: dc-lab/topology@1\nname: pod-flow\ndc: { id: dc1, row_blocks: 4, tiles_per_row: 40 }\ndevice_set_groups:\n  a: { role: tor, count: 1, ports: { p: e1 } }\n`;
    let flowEdited = setDcField(flowBase, 'colo_power_kw', 30000);
    flowEdited = setDcField(flowEdited, 'colo_columns', 8);
    flowEdited = setDcField(flowEdited, 'colo_rows', 4);
    expect(flowEdited).toContain(
      'dc: { id: dc1, colo_rows: 4, colo_columns: 8, colo_power_kw: 30000, row_blocks: 4, tiles_per_row: 40 }\n',
    );
    flowEdited = setDcField(flowEdited, 'colo_rows', undefined);
    flowEdited = setDcField(flowEdited, 'colo_columns', '');
    flowEdited = setDcField(flowEdited, 'colo_power_kw', '');
    expect(flowEdited).toBe(flowBase);

    const withRack = setGroupField(COMMENTED_TOPO, 'server', ['rack_design'], 'gpu-rack-16');
    expect(withRack).toContain('    device_type: gpu-node\n    rack_design: gpu-rack-16\n    ports:\n');
    const withRackAndRowPos = setGroupField(withRack, 'server', ['row_position'], '  ends  ');
    expect(withRackAndRowPos).toContain(
      '    device_type: gpu-node\n    rack_design: gpu-rack-16\n    row_position: ends\n    ports:\n',
    );
    expect(parseVirtual(withRackAndRowPos).groups.find((g) => g.name === 'server')?.rowPosition).toBe('ends');
    expect(setGroupField(withRackAndRowPos, 'server', ['row_position'], '   ')).toBe(withRack);
    expect(setGroupField(withRackAndRowPos, 'server', ['row_position'], undefined)).toBe(withRack);
    expect(setGroupField(withRack, 'server', ['rack_design'], '')).toBe(COMMENTED_TOPO);

    const rowPosWithoutRack = setGroupField(COMMENTED_TOPO, 't0', ['row_position'], 'ends');
    expect(rowPosWithoutRack).toContain('    device_type: sw-osfp\n    row_position: ends\n    ports:\n');
    expect(setGroupField(rowPosWithoutRack, 't0', ['row_position'], '')).toBe(COMMENTED_TOPO);

    const deviceLabels: GeneratedDeviceLabel[] = [
      {
        name: 'su',
        values: [
          { value: '1', match: { location: ['R01-01', 'R01-02'] } },
          { value: '2', match: [{ location: 'R02-01', u: '{1-16}' }, { location: 'R02-02' }] },
        ],
      },
      {
        name: 'row_dir',
        values: [
          { value: 'asc', match: { location: 'R{r:01|03}-*' } },
          { value: 'desc', match: { location: 'R{r:02|04}-*' } },
        ],
      },
    ];
    const mapping: GeneratedGroupMapping[] = [
      {
        group: 'server',
        members: [{ select: { su: '*' }, set_keys: { su: '${label.su}' } }],
        order: [{ by: 'su' }, { by: 'location', dir: '${label.row_dir}' }, { by: 'u', dir: 'desc' }],
      },
      {
        group: 't0',
        members: [{ select: { su: '*' }, set_keys: { su: '${label.su}', plane: '${set.su.index}' } }],
        order: [{ by: 'su' }, { by: 'location' }, { by: 'u', dir: 'desc' }],
      },
    ];

    const withPhysical = setPhysicalTopoSections(COMMENTED_TOPO, { deviceLabels, mapping });
    expect(withPhysical.startsWith(`${COMMENTED_TOPO}\ndevice_labels:\n`)).toBe(true);
    expect(parseVirtual(withPhysical).problems).toEqual([]);

    const parsedDoc = topoDoc(withPhysical);
    expect(parsedDoc.device_labels).toEqual(deviceLabels);
    expect(parsedDoc.mapping).toEqual(mapping);

    expect(setPhysicalTopoSections(withPhysical, { deviceLabels, mapping })).toBe(withPhysical);

    const updatedMapping: GeneratedGroupMapping[] = [
      {
        group: 'server',
        members: [{ select: { su: '*' }, set_keys: { su: '${label.su}' } }],
      },
    ];
    const replaced = setPhysicalTopoSections(withPhysical, { deviceLabels: [deviceLabels[0]!], mapping: updatedMapping });
    expect(replaced.startsWith(`${COMMENTED_TOPO}\ndevice_labels:\n`)).toBe(true);
    const replacedDoc = topoDoc(replaced);
    expect(replacedDoc.device_labels).toEqual([deviceLabels[0]]);
    expect(replacedDoc.mapping).toEqual(updatedMapping);

    const renamedPart = renamePartition(withPhysical, 't0', 0, 'pod');
    expect(renamedPart).toContain('set_keys: { pod: "${label.su}", plane: "${set.pod.index}" }');
    const renamedGrp = renameGroup(renamedPart, 't0', 'leaf_tor');
    expect(renamedGrp).toContain('  - group: leaf_tor\n');

    expect(setPhysicalTopoSections(withPhysical, {})).toBe(COMMENTED_TOPO);
  });

  it('preserves comma-range keys, block-map partition comments, and CRLF line endings across sizes and split edits', () => {
    const blockYaml = `device_set_groups:
  server:
    role: server
    count: 270
    partitions:
      - key: zone      # zone key
        count: 5
        per: region    # parent key
    ports:
      nic: p1
`;
    const crlfBlock = blockYaml.replace(/\n/g, '\r\n');
    const unevenBlock = setPartitionSplit(crlfBlock, 'server', 0, {
      kind: 'sizes',
      entries: [
        ['1-3,7', 54],
        ['east', 54],
      ],
    });
    expect(unevenBlock).toContain('\r\n');
    expect(unevenBlock).toContain(
      '      - key: zone      # zone key\r\n        sizes: { "1-3,7": 54, east: 54 }\r\n        per: region    # parent key\r\n',
    );
    expect(readPartitionSizesEntries(unevenBlock, 'server', 0)).toEqual([
      ['1-3,7', 54],
      ['east', 54],
    ]);

    const updatedSizesBlock = setPartitionSizes(unevenBlock, 'server', 0, [
      ['1-4', 54],
      ['5', 54],
    ]);
    expect(readPartitionSizesEntries(updatedSizesBlock, 'server', 0)).toEqual([
      ['1-4', 54],
      ['5', 54],
    ]);

    const restoredBlock = setPartitionSplit(updatedSizesBlock, 'server', 0, { kind: 'count', count: 5 });
    expect(restoredBlock).toBe(crlfBlock);

    const chainedUneven = `device_set_groups:
  server:
    role: server
    count: 144
    partitions:
      - { key: su, count: 2 }
      - { key: rack, sizes: { "1-2": 27, "3": 18 }, per: su }
    ports:
      nic: p1
`;
    const renamed = renamePartition(chainedUneven, 'server', 0, 'pod');
    expect(renamed).toContain(
      '      - { key: pod, count: 2 }\n      - { key: rack, sizes: { "1-2": 27, "3": 18 }, per: pod }\n',
    );
    expect(readPartitionSizesEntries(renamed, 'server', 1)).toEqual([
      ['1-2', 27],
      ['3', 18],
    ]);
    expect(parseVirtual(renamed).problems).toEqual([]);
  });
});
