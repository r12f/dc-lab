import { describe, expect, it } from 'vitest';
import { device, library, portGroup, rackDesign } from '../../test/builders';
import { newPlacement } from '../design/placement';
import { bomTreeToCsv } from './csv';
import { buildRackBom } from './rack-bom';
import { buildRackBomTree, treeLines } from './rack-bom-tree';

describe('buildRackBomTree', () => {
  const swOsfp = device({
    id: 'sw-osfp',
    name: '64x800G OSFP Switch',
    height: { units: 2 },
    power: { typicalW: 0, maxW: 0 },
    ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 8, speedGbps: 800, lanes: 8, breakoutModes: ['1x800G', '4x200G'] })],
  });
  const swQsfpdd = device({
    id: 'sw-qsfpdd',
    name: '32x400G QSFP-DD Switch',
    power: { typicalW: 0, maxW: 0 },
    ports: [portGroup({ id: 'qsfpdd', formFactor: 'QSFP-DD', count: 32, speedGbps: 400, lanes: 8, breakoutModes: ['1x400G', '1x200G'] })],
  });
  const mmcHousing = device({
    id: 'fh-mmc',
    name: '2RU MMC-16 Fiber Housing',
    category: 'patch-panel',
    height: { units: 2 },
    ports: [
      portGroup({
        id: 'ft1',
        formFactor: 'MMC-16',
        count: 18,
        speedGbps: 0,
        lanes: 16,
        cableGender: 'male',
        passThrough: { rearId: 'rt1', rearLabel: 'RT1', rearCableGender: 'female' },
      }),
    ],
  });
  const reserved = device({ id: 'rsv-2u', category: 'reserved', height: { units: 2 } });
  const pdu0u = device({ id: 'pdu-0u', name: '0U Vertical PDU', category: 'pdu', height: { units: 0 } });
  const lib = library({ devices: [swOsfp, swQsfpdd, mmcHousing, reserved, pdu0u] });

  it('groups frame devices, side elements, excludes reserved space, and matches flat BOM totals', () => {
    const d = rackDesign({
      id: 'd',
      name: 'D',
      templateId: 'network-42ru-600',
      placements: [
        newPlacement('s1', swOsfp.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('s2', swOsfp.id, 'SW2', { kind: 'rack', position: 3, face: 'front' }),
        newPlacement('r', reserved.id, 'RSV1', { kind: 'rack', position: 10, face: 'front' }),
        newPlacement('p', pdu0u.id, 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
      ],
    });
    const tree = buildRackBomTree(lib, d)!;
    expect([tree.label, tree.line]).toEqual(['D', undefined]);
    expect(tree.children.map((c) => c.label)).toEqual(['Rack frame — Network Rack 42RU', 'PDU bay L', 'PDU bay R']);
    expect(tree.children[0]!.line).toMatchObject({ kind: 'rack', item: 'Network Rack 42RU', qty: 1 });
    expect(tree.children[0]!.children.map((c) => [c.label, c.line?.qty, c.line?.notes])).toEqual([
      [swOsfp.name, 2, ['SW1', 'SW2']],
    ]);
    expect(tree.children[1]!.children.map((c) => c.label)).toEqual([pdu0u.name]);

    const sum = (ls: { kind: string; qty: number }[], k: string) => ls.filter((l) => l.kind === k).reduce((n, l) => n + l.qty, 0);
    const flat = buildRackBom(lib, d);
    for (const k of ['rack', 'device', 'optic', 'cable']) {
      expect(sum(treeLines(tree), k), k).toBe(sum(flat, k));
    }
  });

  it('lifts shared port-attached breakout cables into a rack-level group and nests single-device cables under that device', () => {
    const por = rackDesign({
      id: 'por',
      name: 'Pod Optical Rack',
      templateId: 'network-42ru-600',
      placements: [
        { ...newPlacement('pp1', mmcHousing.id, 'PP1', { kind: 'rack', position: 41, face: 'front' }), groupSettings: { rt1: { cableId: 'mmc16-288f-trunk-smf' } } },
        { ...newPlacement('tg1', swOsfp.id, 'TG1', { kind: 'rack', position: 39, face: 'front' }), groupSettings: { osfp: { mode: '4x200G', reach: 'DR4', opticId: 'osfp-800g-dr4-ihs', cableId: 'mpo12-4xlc-smf-breakout' } } },
        { ...newPlacement('sw1', swQsfpdd.id, 'SW1', { kind: 'rack', position: 37, face: 'front' }), groupSettings: { qsfpdd: { mode: '1x200G', reach: 'FR4', opticId: 'qsfp56-200g-fr4', cableId: 'mpo12-4xlc-smf-breakout' } } },
      ],
    });
    const tree = buildRackBomTree(lib, por)!;
    const portCablesGroup = tree.children.find((n) => n.key === 'port-cables');
    expect(portCablesGroup?.label).toBe('Port-attached cables');
    expect(portCablesGroup?.children.map((c) => [c.line?.itemTypeId, c.line?.qty])).toEqual([
      ['mpo12-4xlc-smf-breakout', 8],
    ]);
    expect(bomTreeToCsv(tree)).toContain('1,Port-attached cables,,,,,,,');

    const swOnlyRack = {
      ...por,
      placements: por.placements.map((p) =>
        p.id === 'tg1' ? { ...p, groupSettings: { osfp: { mode: '4x200G', reach: 'DR4', opticId: 'osfp-800g-dr4-ihs' } } } : p,
      ),
    };
    const swOnlyTree = buildRackBomTree(lib, swOnlyRack)!;
    expect(swOnlyTree.children.find((n) => n.key === 'port-cables')).toBeUndefined();
    const swNode = swOnlyTree.children[0]!.children.find((n) => n.line?.itemTypeId === swQsfpdd.id)!;
    expect(swNode.children.find((c) => c.line?.itemTypeId === 'mpo12-4xlc-smf-breakout')?.line?.qty).toBe(8);
  });
});
