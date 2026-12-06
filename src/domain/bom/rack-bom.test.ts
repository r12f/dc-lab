import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { device, library, portGroup, rackDesign } from '../../test/builders';
import { planCable } from '../design/cable-assign';
import { computeRackMetrics } from '../design/metrics';
import { newPlacement } from '../design/placement';
import type { RackDesign } from '../design/types';
import type { Library } from '../library/library';
import type { CableMedia } from '../optics/types';
import { buildRackBom } from './rack-bom';
import { buildRackBomTree, treeLines } from './rack-bom-tree';
import { lineTotalW } from './types';

function assertBomTreeParity(lib: Library, design: RackDesign): void {
  const flat = buildRackBom(lib, design);
  const tree = buildRackBomTree(lib, design)!;
  const lines = treeLines(tree);
  const metrics = computeRackMetrics(lib, design);

  for (const kind of ['rack', 'device', 'optic', 'cable'] as const) {
    const flatQty = flat.filter((x) => x.kind === kind).reduce((s, x) => s + x.qty, 0);
    const treeQty = lines.filter((x) => x.kind === kind).reduce((s, x) => s + x.qty, 0);
    expect(treeQty, `qty parity for kind=${kind}`).toBe(flatQty);
  }

  const flatW = flat.reduce((s, x) => s + lineTotalW(x), 0);
  const treeW = lines.reduce((s, x) => s + lineTotalW(x), 0);
  expect(treeW).toBe(flatW);
  expect(treeW).toBe(metrics.typicalW);
}

describe('buildRackBom', () => {
  const optic = BUILTIN_CATALOG.optics.find((o) => o.id === 'osfp-800g-2xdr4-ihs')!;
  const swOsfp = device({
    id: 'sw-osfp',
    name: '8x800G OSFP Switch',
    ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', heatSink: 'IHS', count: 8, speedGbps: 800, lanes: 8, breakoutModes: ['1x800G', '2x400G', '4x200G'] })],
  });
  const swQsfpdd = device({
    id: 'sw-qsfpdd',
    name: '32x400G QSFP-DD Switch',
    ports: [portGroup({ id: 'qsfpdd', formFactor: 'QSFP-DD', count: 32, speedGbps: 400, lanes: 8, breakoutModes: ['1x400G', '1x200G', '4x100G'] })],
  });
  const swSfp = device({
    id: 'sw-sfp',
    ports: [portGroup({ id: 'sfp28', formFactor: 'SFP28', count: 32, speedGbps: 25, lanes: 1, breakoutModes: ['1x25G', '1x10G'] })],
  });
  const swMgmt = device({
    id: 'sw-mgmt',
    ports: [portGroup({ id: 'rj45', formFactor: 'RJ45', count: 48, speedGbps: 1, lanes: 1 })],
  });
  const muxPanel = device({
    id: 'mux-panel',
    category: 'patch-panel',
    ports: [portGroup({ id: 'p68', formFactor: 'RJ45', count: 16, speedGbps: 0, lanes: 1 })],
  });
  const mmcHousing = device({
    id: 'fh-mmc',
    category: 'patch-panel',
    height: { units: 2 },
    ports: [
      portGroup({ id: 'ft1', formFactor: 'MMC-16', count: 18, speedGbps: 0, lanes: 16, cableGender: 'male', passThrough: { rearId: 'rt1', rearLabel: 'RT1', rearCableGender: 'female' } }),
      portGroup({ id: 'ft2', formFactor: 'MMC-16', count: 18, speedGbps: 0, lanes: 16, cableGender: 'male', passThrough: { rearId: 'rt2', rearLabel: 'RT2', rearCableGender: 'female' } }),
    ],
  });
  const mpo8Housing = device({
    id: 'fh-mpo8',
    category: 'patch-panel',
    height: { units: 2 },
    ports: [
      portGroup({ id: 'fc1', formFactor: 'MPO-8', count: 36, speedGbps: 0, lanes: 8, cableGender: 'female', passThrough: { rearId: 'rc1', rearLabel: 'RC1', rearCableGender: 'male' } }),
      portGroup({ id: 'fc2', formFactor: 'MPO-8', count: 36, speedGbps: 0, lanes: 8, cableGender: 'female' }),
    ],
  });
  const pdu0u = device({ id: 'pdu-0u', category: 'pdu', height: { units: 0 } });
  const mmfBreakout4xLc: CableMedia = {
    schema: 'dc-lab/cable@1',
    id: 'mpo12-4xlc-mmf-breakout',
    name: 'MPO-12F to 4x LC MMF (OM4) breakout (8F, Type B)',
    type: 'fiber-mm',
    fiberCount: 8,
    mapping: 'straight',
    polarity: 'B',
    color: '#22d3ee',
    ends: {
      a: { count: 1, connector: 'MPO-12', fibers: 8, gender: 'female' },
      b: { count: 4, connector: 'LC', fibers: 2 },
    },
  };
  const lib = library({
    devices: [swOsfp, swQsfpdd, swSfp, swMgmt, muxPanel, mmcHousing, mpo8Housing, pdu0u],
    cableMedia: [mmfBreakout4xLc],
  });

  it('includes devices and per-port optics in flat BOM totals', () => {
    const d = rackDesign({
      id: 'd',
      templateId: 'network-42ru-600-sidepods',
      placements: [
        { ...newPlacement('p1', swOsfp.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }), groupSettings: { osfp: { mode: '2x400G', reach: '2xDR4', opticId: optic.id } } },
        newPlacement('p2', pdu0u.id, 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
      ],
    });
    const bom = buildRackBom(lib, d);
    expect(bom.find((l) => l.kind === 'optic')?.qty).toBe(8);
    expect(bom.filter((l) => l.kind === 'device')).toHaveLength(2);
  });

  it('consolidates paired breakout port-attached cables and deducts in-rack wired legs before rounding', () => {
    const por = rackDesign({
      id: 'por',
      templateId: 'network-42ru-600',
      placements: [
        { ...newPlacement('pp1', mmcHousing.id, 'PP1', { kind: 'rack', position: 41, face: 'front' }), groupSettings: { rt1: { cableId: 'mmc16-288f-trunk-smf' } } },
        { ...newPlacement('tg1', swOsfp.id, 'TG1', { kind: 'rack', position: 39, face: 'front' }), groupSettings: { osfp: { mode: '4x200G', reach: 'DR4', opticId: 'osfp-800g-dr4-ihs', cableId: 'mpo12-4xlc-smf-breakout' } } },
        { ...newPlacement('sw1', swQsfpdd.id, 'SW1', { kind: 'rack', position: 37, face: 'front' }), groupSettings: { qsfpdd: { mode: '1x200G', reach: 'FR4', opticId: 'qsfp56-200g-fr4', cableId: 'mpo12-4xlc-smf-breakout' } } },
      ],
    });
    assertBomTreeParity(lib, por);
    const flat = buildRackBom(lib, por);
    expect(flat.find((l) => l.key === 'portcable:mmc16-288f-trunk-smf')?.qty).toBe(1);
    expect(flat.find((l) => l.key === 'portcable:mpo12-4xlc-smf-breakout')?.qty).toBe(8);

    const planned = planCable(
      lib,
      por,
      [{ placementId: 'tg1', portRef: 'osfp/1' }],
      [1, 2, 3, 4].map((i) => ({ placementId: 'sw1', portRef: `qsfpdd/${i}` })),
      'mpo12-4xlc-smf-breakout',
      'left',
    );
    expect(planned.error).toBeUndefined();
    const wired = { ...por, cables: [{ id: 'r1', ...planned.runs[0]! }] };
    assertBomTreeParity(lib, wired);
    const wiredFlat = buildRackBom(lib, wired);
    expect(wiredFlat.find((l) => l.key === 'portcable:mpo12-4xlc-smf-breakout')?.qty).toBe(7);
    expect(wiredFlat.find((l) => l.key.startsWith('cable:mpo12-4xlc-smf-breakout@'))?.qty).toBe(1);
  });

  it('divides and pairs multi-connector trunks, Y-cables, shuffles, MMF breakouts, and octal copper port-attached cables', () => {
    const trunkShuffleRack = rackDesign({
      id: 'ts-rack',
      templateId: 'network-42ru-600',
      placements: [
        {
          ...newPlacement('pp-mmc', mmcHousing.id, 'PP1', { kind: 'rack', position: 41, face: 'front' }),
          groupSettings: {
            rt1: { cableId: 'mmc16-144f-trunk-smf' },
            rt2: { cableId: 'mmc16-mpo8-160f-trunk-smf' },
            ft1: { cableId: 'mmc16-2xmpo8-y-smf' },
            ft2: { cableId: 'mmc16-to-mpo8-smf' },
          },
        },
        {
          ...newPlacement('pp-mpo', mpo8Housing.id, 'PP2', { kind: 'rack', position: 39, face: 'front' }),
          groupSettings: {
            rc1: { cableId: 'mpo8-160f-trunk-smf' },
            fc1: { cableId: 'mmc16-mpo8-160f-trunk-smf' },
            fc2: { cableId: 'mmc16-2xmpo8-y-smf' },
          },
        },
        {
          ...newPlacement('sw-dr4', swQsfpdd.id, 'SW1', { kind: 'rack', position: 37, face: 'front' }),
          groupSettings: { qsfpdd: { reach: 'DR4', cableId: 'mpo8-4x4-shuffle-smf' } },
          portSettings: Object.fromEntries(Array.from({ length: 18 }, (_, i) => [`qsfpdd/${i + 1}`, { reach: 'DR4', cableId: 'mmc16-to-mpo8-smf' }])),
        },
      ],
    });
    assertBomTreeParity(lib, trunkShuffleRack);
    const tsBom = buildRackBom(lib, trunkShuffleRack);
    expect(tsBom.find((l) => l.key === 'portcable:mmc16-144f-trunk-smf')?.qty).toBe(2);
    expect(tsBom.find((l) => l.key === 'portcable:mpo8-160f-trunk-smf')?.qty).toBe(2);
    expect(tsBom.find((l) => l.key === 'portcable:mmc16-mpo8-160f-trunk-smf')?.qty).toBe(2);
    expect(tsBom.find((l) => l.key === 'portcable:mmc16-2xmpo8-y-smf')?.qty).toBe(18);
    expect(tsBom.find((l) => l.key === 'portcable:mmc16-to-mpo8-smf')?.qty).toBe(18);
    expect(tsBom.find((l) => l.key === 'portcable:mpo8-4x4-shuffle-smf')?.qty).toBe(4);

    const mixedMediaRack = rackDesign({
      id: 'mm-rack',
      templateId: 'network-42ru-600',
      placements: [
        { ...newPlacement('sw-spine', swOsfp.id, 'TG1', { kind: 'rack', position: 41, face: 'front' }), groupSettings: { osfp: { mode: '4x200G', reach: '2xDR4', cableId: 'mpo8-4x2-shuffle-smf' } } },
        { ...newPlacement('sw-leaf', swQsfpdd.id, 'SW1', { kind: 'rack', position: 39, face: 'front' }), groupSettings: { qsfpdd: { mode: '1x200G', reach: 'DR4', cableId: 'mpo8-4x2-shuffle-smf' } } },
        {
          ...newPlacement('sw-mmf-a', swQsfpdd.id, 'SW2', { kind: 'rack', position: 37, face: 'front' }),
          portSettings: Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`qsfpdd/${i + 1}`, { mode: '4x100G', reach: 'SR4', cableId: mmfBreakout4xLc.id }])),
        },
        {
          ...newPlacement('sw-mmf-b', swSfp.id, 'SW3', { kind: 'rack', position: 35, face: 'front' }),
          portSettings: Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`sfp28/${i + 1}`, { mode: '1x10G', reach: 'SR', cableId: mmfBreakout4xLc.id }])),
        },
        { ...newPlacement('sw-mgmt', swMgmt.id, 'MGMT1', { kind: 'rack', position: 33, face: 'front' }), groupSettings: { rj45: { cableId: 'async-octal-68pin-8xrj45' } } },
        { ...newPlacement('mux1', muxPanel.id, 'MUX1', { kind: 'rack', position: 31, face: 'front' }), groupSettings: { p68: { cableId: 'async-octal-68pin-8xrj45' } } },
      ],
    });
    assertBomTreeParity(lib, mixedMediaRack);
    const mmBom = buildRackBom(lib, mixedMediaRack);
    expect(mmBom.find((l) => l.key === 'portcable:mpo8-4x2-shuffle-smf')?.qty).toBe(8);
    expect(mmBom.find((l) => l.key === `portcable:${mmfBreakout4xLc.id}`)?.qty).toBe(8);
    expect(mmBom.find((l) => l.key === 'portcable:async-octal-68pin-8xrj45')?.qty).toBe(8);
  });
});
