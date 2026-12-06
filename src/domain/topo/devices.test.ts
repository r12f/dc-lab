import { describe, expect, it } from 'vitest';
import { buildGroupDevices, createGroupIdPreviewer, previewGroupIds } from './devices';
import { parseVirtual } from './virtual';

describe('createGroupIdPreviewer', () => {
  it('matches buildGroupDevices endpoints across equal, uneven sizes, nested per, singleton, and blank templates', () => {
    const topo = parseVirtual(`schema: dc-lab/topology@1
name: preview-parity
dc:
  id: dc9
device_set_groups:
  single:
    role: oob
    count: 1
    ports: { p: e1 }
  uneven:
    role: compute
    count: 72
    partitions:
      - { key: pod, sizes: { a: 54, b: 18 } }
      - { key: rack, count: 3, per: [pod] }
    ports: { p: e1 }
`);
    for (const g of topo.groups) {
      const preview = createGroupIdPreviewer(g, topo);
      for (const fmt of [
        undefined,
        '',
        '{dc.id}-{topology.id}-{group.id}-{group.role}-{device.index:3}-{set.index:2}-{set.device.index:2}',
        '{dc.id}-{pod}-{pod.index:2}-{rack}-{rack.index:2}',
      ]) {
        const expected = previewGroupIds(buildGroupDevices({ ...g, idFormat: fmt }, topo));
        expect(preview(fmt)).toEqual(expected);
      }
    }
  });
});
