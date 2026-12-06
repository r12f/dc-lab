import { describe, expect, it } from 'vitest';
import { newLinkName, renamePartition, setGroupField } from './edit';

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
