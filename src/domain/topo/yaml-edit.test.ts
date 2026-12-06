import { describe, expect, it } from 'vitest';
import { deleteLink, setGroupField } from './edit';
import { parseVirtual } from './virtual';
import { parseYaml } from './yaml';
import { renameYamlKey, setYamlIn } from './yaml-edit';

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

describe('YAML edits in place', () => {
  it('sets a scalar on its own line, keeping its comment and every other line', () => {
    expect(parseVirtual(SRC).problems).toEqual([]);
    expect(changed(SRC, setYamlIn(SRC, ['device_set_groups', 'server', 'count'], 8))).toEqual(['    count: 8']);
    expect(changed(SRC, setYamlIn(SRC, ['device_set_groups', 'server', 'role'], 'GPU server'))).toEqual([
      '    role: GPU server   # the role',
    ]);
    expect(changed(SRC, setYamlIn(SRC, ['device_set_groups', 'server', 'ports', 'nic'], 'p{1-4}'))).toEqual([
      '      nic: p{1-4}        # both NICs',
    ]);
  });

  it('rewrites just the inline value a field sits in', () => {
    expect(changed(SRC, setYamlIn(SRC, ['device_set_groups', 'server', 'partitions', 0, 'count'], 4))).toEqual([
      '      - { key: pod, count: 4 }',
    ]);
    expect(changed(SRC, setYamlIn(SRC, ['topo', 0, 'to', 'group'], 'flat'))).toEqual([
      '    to:   { group: flat,    key: "${pod}", ports: down }',
    ]);
    expect(changed(SRC, setYamlIn(SRC, ['topo', 0, 'to', 'key'], '${pod}-x'))).toEqual([
      '    to:   { group: tor,    key: "${pod}-x", ports: down }',
    ]);
    expect(changed(SRC, setYamlIn(SRC, ['device_set_groups', 'tor', 'ports', 'up'], 'etp{5-6}'))).toEqual([
      '    ports: { down: etp{1-4}{a,b}, up: etp{5-6} }',
    ]);
    expect(changed(SRC, setYamlIn(SRC, ['device_set_groups', 'tor', 'ports', 'up'], 'a, b'))).toEqual([
      '    ports: { down: etp{1-4}{a,b}, up: "a, b" }',
    ]);
    expect(changed(SRC, setYamlIn(SRC, ['device_set_groups', 'tor', 'ports', 'mgmt'], 'eth0'))).toEqual([
      '    ports: { down: etp{1-4}{a,b}, up: etp{5-8}, mgmt: eth0 }',
    ]);
    expect(changed(SRC, setYamlIn(SRC, ['device_set_groups', 'tor', 'ports', 'down'], undefined))).toEqual([
      '    ports: { up: etp{5-8} }',
    ]);
    expect(changed(SRC, setYamlIn(SRC, ['topo', 1, 'pattern', 'per_pair'], 2))).toEqual([
      '  - { name: tor-flat, from: { group: tor, ports: up }, to: { group: flat, ports: p }, pattern: { type: mesh, per_pair: 2 } }',
    ]);
  });

  it('inserts a missing key where its order puts it; removing it restores the file', () => {
    const typed = setGroupField(SRC, 'tor', ['device_type'], 'sw-osfp');
    const lines = typed.split('\n');
    expect(lines[lines.indexOf('    device_type: sw-osfp') + 1]).toBe(
      '    ports: { down: etp{1-4}{a,b}, up: etp{5-8} }',
    );
    expect(setGroupField(typed, 'tor', ['device_type'], undefined)).toBe(SRC);

    const order = { order: ['role', 'count', 'partitions', 'spares', 'ports'] };
    const listed = setYamlIn(SRC, ['device_set_groups', 'server', 'spares'], [{ ports: 'p{3-4}', why: 'x' }], order);
    expect(listed).toContain('    spares:\n      - { ports: "p{3-4}", why: x }\n    ports:\n');
    expect(setYamlIn(listed, ['device_set_groups', 'server', 'spares'], undefined)).toBe(SRC);

    expect(changed(SRC, setGroupField(SRC, 'server', ['ports', 'nic'], { ports: 'p{1-2}', optic: 'o1' }))).toEqual([
      '      nic: { ports: "p{1-2}", optic: o1 }        # both NICs',
    ]);
    const block = setGroupField(SRC, 'server', ['ports', 'nic'], { ports: 'p{1-2}', optic: 'o1' }, { block: true });
    expect(block).toContain(
      '    ports:\n      nic:               # both NICs\n        ports: p{1-2}\n        optic: o1\n\n  tor:',
    );
    expect(setGroupField(block, 'server', ['ports', 'nic'], 'p{1-2}')).toBe(
      SRC.replace('      nic: p{1-2}        # both NICs', '      nic: p{1-2}'),
    );
  });

  it('appends and removes list items; a list emptied stays a list', () => {
    const more = setGroupField(SRC, 'server', ['partitions', 2], { key: 'x', count: 1 });
    expect(more).toContain('      - { key: pair, sizes: { "1": 3, "2": 1 } }\n      - { key: x, count: 1 }\n');
    expect(setGroupField(more, 'server', ['partitions', 2], undefined)).toBe(SRC);

    const none = deleteLink(deleteLink(SRC, 1), 0);
    expect((parseYaml(none) as { topo: unknown }).topo).toEqual([]);
    expect(none).toContain('topo: []\n\n# 3. MAPPING');
  });

  it('renames keys in blocks and inside flow maps', () => {
    expect(changed(SRC, renameYamlKey(SRC, ['device_set_groups', 'tor'], 'leaf'))).toEqual(['  leaf:']);
    expect(changed(SRC, renameYamlKey(SRC, ['device_set_groups', 'tor', 'ports', 'up'], 'uplink'))).toEqual([
      '    ports: { down: etp{1-4}{a,b}, uplink: etp{5-8} }',
    ]);
  });

  it('keeps CRLF line ends', () => {
    const crlf = SRC.replace(/\n/g, '\r\n');
    const out = setYamlIn(crlf, ['device_set_groups', 'server', 'count'], 8);
    expect(out).toBe(crlf.replace('    count: 4', '    count: 8'));
  });
});
