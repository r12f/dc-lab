import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { SAMPLE_TOPOLOGY } from '../topo/sample';
import { parseVirtual } from '../topo/virtual';
import { parseYaml, type YamlValue } from '../topo/yaml';
import { renamePartition, setGroupField, topoDoc } from '../topo/edit';
import { buildGroupDevices, deviceIdProblems, previewGroupIds, topoDeviceIdMap } from '../topo/devices';
import { expandTopoConnections } from '../topo/connections';
import { DEFAULT_OPTIONS, layoutDiagram, renamePartitionInOptions, shownNesting } from '../topo/diagram';
import { topoHardware } from '../topo/hardware';
import { canAcceptPartitionKey, TopoInspector } from '../../features/topo/topo-inspector';
import { TopoBomPane } from '../../features/topo/topo-bom';

describe('Topo Builder partition key rename', () => {
  const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());

  it('keeps link keys, filters, id_format, and 672 port connections valid on the starter topology repro', () => {
    // Exact repro format "{group.id}-{su}-{set.device.index}" -> Preview: t0-1-1 … t0-4-1 (no unknown variable error)
    const withReproFmt = setGroupField(SAMPLE_TOPOLOGY, 't0', ['id_format'], '{group.id}-{su}-{set.device.index}');
    const vReproBefore = parseVirtual(withReproFmt);
    expect(vReproBefore.problems).toEqual([]);
    expect(deviceIdProblems(vReproBefore).some((p) => p.message.includes('unknown variable'))).toBe(false);
    expect(previewGroupIds(buildGroupDevices(vReproBefore.groups.find((g) => g.name === 't0')!, vReproBefore))).toEqual({
      first: 't0-1-1',
      last: 't0-4-1',
      count: 32,
    });
    expect(expandTopoConnections(lib, vReproBefore)).toHaveLength(672);

    // Rename Partition 1 key on t0 ("su" -> "pod") and on t2 ("plane" -> "pod")
    const afterT0 = renamePartition(withReproFmt, 't0', 0, 'pod');
    const afterT2 = renamePartition(afterT0, 't2', 0, 'pod');

    const vAfter = parseVirtual(afterT2);
    expect(vAfter.problems).toEqual([]);
    expect(deviceIdProblems(vAfter).some((p) => p.message.includes('unknown variable'))).toBe(false);

    // server keeps "su" on server-t0.from, while t0 uses "${pod}" on server-t0.to
    const serverT0 = vAfter.links.find((l) => l.name === 'server-t0')!;
    expect(serverT0.from).toMatchObject({ group: 'server', key: '${su}', ports: 'nic' });
    expect(serverT0.to).toMatchObject({ group: 't0', key: '${pod}', ports: 'down' });
    expect(serverT0.links).toBe(512);

    // t1 keeps "${plane}" on t1-t2.from, while t2 filter updates from "plane.index" to "pod.index"
    const t1T2 = vAfter.links.find((l) => l.name === 't1-t2')!;
    expect(t1T2.from).toMatchObject({ group: 't1', key: '${plane}', ports: 'up' });
    expect(t1T2.to.filters).toEqual({ 'pod.index': '1-3' });
    expect(t1T2.links).toBe(32);
    expect(afterT2).toContain('    to:   { group: t2, filters: { pod.index: 1-3 }, ports: down }');

    // t0 id_format updates to "{group.id}-{pod}-{set.device.index}" and preserves Preview: t0-1-1 … t0-4-1
    const t0After = vAfter.groups.find((g) => g.name === 't0')!;
    expect(t0After.idFormat).toBe('{group.id}-{pod}-{set.device.index}');
    expect(previewGroupIds(buildGroupDevices(t0After, vAfter))).toEqual({
      first: 't0-1-1',
      last: 't0-4-1',
      count: 32,
    });

    // Unique per-device format "{group.id}-{su}-{plane}" also stays 100% clean (0 deviceIdProblems) across both renames
    const uniqueSrc = renamePartition(
      setGroupField(SAMPLE_TOPOLOGY, 't0', ['id_format'], '{group.id}-{su}-{plane}'),
      't0',
      0,
      'pod',
    );
    const vUnique = parseVirtual(uniqueSrc);
    expect(vUnique.problems).toEqual([]);
    expect(deviceIdProblems(vUnique)).toEqual([]);

    // All 672 connections and diagram layout stay intact
    const conns = expandTopoConnections(lib, vAfter, topoHardware(lib, vAfter), topoDeviceIdMap(vUnique));
    expect(conns).toHaveLength(672);
    expect(conns[0].toDeviceId).toBe('t0-1-1');
    const diagram = layoutDiagram(vAfter);
    expect(diagram.lines.length).toBeGreaterThan(0);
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

    // Rejects renaming to an existing sibling partition key ("rail") on the same group
    expect(renamePartition(complexYaml, 'leaf', 0, 'rail')).toBe(complexYaml);

    // Renaming "su" -> "scale-unit" on "leaf" updates leaf's references while leaving spine's "su" untouched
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

    // Physical connection expansion resolves hyphenated `${scale-unit}` and `${scale-unit}.${rail}` instance keys:
    // leaf-spine: scale-unit=1 & scale-unit.index=1-4 selects 4 leaves across rails 1..2 (4 connections); leaf-self: 2 * C(8, 2) = 56 connections.
    const complexConns = expandTopoConnections(lib, v);
    expect(complexConns.filter((c) => c.linkName === 'leaf-spine')).toHaveLength(4);
    expect(complexConns.filter((c) => c.linkName === 'leaf-self')).toHaveLength(56);
    expect(complexConns).toHaveLength(60);

    // Starter topology with hyphenated `scale-unit` on t0 also preserves all 672 expanded connections
    const hyphenStarter = parseVirtual(renamePartition(SAMPLE_TOPOLOGY, 't0', 0, 'scale-unit'));
    expect(hyphenStarter.problems).toEqual([]);
    expect(expandTopoConnections(lib, hyphenStarter)).toHaveLength(672);

    const doc = parseYaml(renamed) as {
      mapping: { group: string; members: { select: Record<string, string>; set_keys: Record<string, string> }[] }[];
    };
    expect(doc.mapping[0].members[0]).toEqual({
      select: { su: '*' },
      set_keys: { 'scale-unit': '${label.su}', rail: '${set.scale-unit.index}' },
    });
    expect(doc.mapping[1].members[0]).toEqual({
      select: { su: '*' },
      set_keys: { su: '${label.su}', rail: '${set.su.index}' },
    });
  });

  it('updates active diagram partition splits via renamePartitionInOptions and renders updated TopoInspector & TopoBomPane', () => {
    const opts0 = {
      ...DEFAULT_OPTIONS,
      partition: { t0: 'plane>su', server: 'su' },
    };
    const opts1 = renamePartitionInOptions(opts0, 't0', 'su', 'pod');
    expect(opts1.partition).toEqual({ t0: 'plane>pod', server: 'su' });
    expect(renamePartitionInOptions(opts0, 't2', 'plane', 'pod')).toBe(opts0);

    const src0 = setGroupField(SAMPLE_TOPOLOGY, 't0', ['id_format'], '{group.id}-{su}-{set.device.index}');
    const rawT0 = (topoDoc(src0).device_set_groups as Record<string, Record<string, YamlValue>>).t0;
    const rawParts = rawT0.partitions as YamlValue[];

    // Sibling partition key "plane" on t0 is rejected; "pod" and "scale-unit" are accepted; invalid characters rejected
    expect(canAcceptPartitionKey(rawParts, 0, 'plane')).toBe(false);
    expect(canAcceptPartitionKey(rawParts, 0, 'pod')).toBe(true);
    expect(canAcceptPartitionKey(rawParts, 0, 'scale-unit')).toBe(true);
    expect(canAcceptPartitionKey(rawParts, 0, '123bad')).toBe(false);

    const nextSrc = renamePartition(renamePartition(src0, 't0', 0, 'pod'), 't2', 0, 'pod');
    const v1 = parseVirtual(nextSrc);
    expect(v1.problems).toEqual([]);
    expect(shownNesting(v1.groups.find((g) => g.name === 't0')!, opts1, v1)).toBe('plane>pod');

    const updatedInspectorHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={nextSrc}
        virtual={v1}
        hardware={topoHardware(lib, v1)}
        selection={{ kind: 'group', name: 't0' }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(updatedInspectorHtml).toContain('aria-label="Partition 1 key"');
    expect(updatedInspectorHtml).toContain('value="pod"');
    expect(updatedInspectorHtml).toContain('Preview: t0-1-1 … t0-4-1');
    expect(updatedInspectorHtml).toContain('{pod}');
    expect(updatedInspectorHtml).toContain('{pod.index}');

    const bomHtml = renderToStaticMarkup(
      <TopoBomPane
        lib={lib}
        topo={v1}
        hardware={topoHardware(lib, v1)}
        settings={{}}
        filename="test"
        height={300}
        onChange={() => {}}
      />,
    );
    expect(bomHtml).toContain('<div class="stat-label">Links</div><div class="stat-value">672</div>');
    expect(bomHtml).toContain('<h3>Device BOM</h3>');
    expect(bomHtml).toContain('<h3>Link BOM</h3>');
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
      expect(parsed.groups[0].partitions[0]).toMatchObject({ key: 'pod', count: 4, size: 2 });
      expect(parsed.groups[0].idFormat).toBe('{group.id}-{device.index}');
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
    expect(v.links[0].from).toMatchObject({
      group: 'leaf',
      key: '${pod}',
      filters: { pod: '1', 'pod.index': '1-4', plane: '1' },
    });
    expect(expandTopoConnections(lib, v)).toHaveLength(2);

    const doc = parseYaml(afterBoth) as {
      mapping: { group: string; members: { set_keys: Record<string, string> }[] }[];
    };
    expect(doc.mapping[0].members[0].set_keys).toEqual({
      pod: '${label.rack}',
      plane: '${set.pod.index}',
    });
  });
});
