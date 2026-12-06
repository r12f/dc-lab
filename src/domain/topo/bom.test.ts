import { describe, expect, it } from 'vitest';
import type { ItemVariant } from '../items/types';
import { device, library, portGroup } from '../../test/builders';
import { estimateTopoBom, unifiedTopoBomToCsv } from './bom';
import { setGroupField, setLinkField } from './edit';
import { hardwareProblems, topoHardware } from './hardware';
import { parseVirtual } from './virtual';

function makeSharedCageLib() {
  const swQsfpdd = device({
    id: 'sw-32x400g',
    name: '32x400G QSFP-DD Switch',
    category: 'switch',
    height: { units: 1 },
    power: { typicalW: 0, maxW: 0 },
    ports: [
      portGroup({
        id: 'qsfpdd',
        label: 'QSFP-DD',
        formFactor: 'QSFP-DD',
        count: 32,
        speedGbps: 400,
        lanes: 8,
        rows: 2,
        breakoutModes: ['2x200G', '4x100G', '8x50G'],
      }),
    ],
  });
  const swOsfp = device({
    id: 'sw-64x800g',
    name: '64x800G OSFP Switch',
    category: 'switch',
    height: { units: 2 },
    power: { typicalW: 1600, maxW: 2800 },
    ports: [
      portGroup({
        id: 'osfp',
        label: 'OSFP',
        formFactor: 'OSFP',
        heatSink: 'IHS',
        count: 64,
        speedGbps: 800,
        lanes: 8,
        rows: 4,
        breakoutModes: ['2x400G', '4x200G', '8x100G'],
      }),
    ],
    breakoutProfiles: [
      { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
      {
        id: 'all-2x400g',
        name: 'All 2x400G, 2xDR4',
        groupDefaults: { osfp: { mode: '2x400G', reach: '2xDR4' } },
        overrides: {},
      },
    ],
  });
  const dr4Sku: ItemVariant = {
    id: 'sku-2xdr4-16w',
    name: 'Acme 2xDR4+',
    target: 'optic',
    itemId: 'osfp-800g-2xdr4-ihs',
    vendor: 'Acme',
    model: 'SKU-2XDR4',
    properties: {},
    specs: { typicalW: 16 },
  };
  const fr4Sku: ItemVariant = {
    id: 'sku-2xfr4-15w',
    name: 'Acme 2xFR4',
    target: 'optic',
    itemId: 'osfp-800g-2xfr4-ihs',
    vendor: 'Acme',
    model: 'SKU-2XFR4',
    properties: {},
    specs: { typicalW: 15 },
  };
  return {
    swQsfpdd,
    swOsfp,
    lib: library({ devices: [swQsfpdd, swOsfp], variants: [dr4Sku, fr4Sku] }),
  };
}

describe('estimateTopoBom and unifiedTopoBomToCsv for shared-cage breakout pools', () => {
  it('counts inherited shared-cage transceivers, preserves valid pools on mismatch, deduplicates partial overlap, and handles unset pools', () => {
    const { swQsfpdd, swOsfp, lib } = makeSharedCageLib();
    const stripedPod = `schema: dc-lab/topology@1
name: pod-shared
device_set_groups:
  server:
    role: server
    count: 8
    device_type: ${swQsfpdd.id}
    ports: { nic: qsfpdd1 }
  t0:
    role: tor
    count: 2
    device_type: ${swOsfp.id}
    ports:
      down: osfp{1-4}a
      up:
        ports: osfp{1-4}b
        optic: osfp-800g-2xdr4-ihs
  spine:
    role: spine
    count: 1
    device_type: ${swQsfpdd.id}
    ports:
      down: { ports: "qsfpdd{1-8}", optic: qsfpdd-400g-dr4 }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: round-robin, per_pair: 1 } }
  - { name: t0-spine, from: { group: t0, ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 4 }, cable: mpo12-smf }
`;
    const v = parseVirtual(stripedPod);
    const hw = topoHardware(lib, v);
    const bom = estimateTopoBom(lib, v, {}, hw);
    const t0Est = bom.groups.find((g) => g.group.name === 't0')!;
    expect(t0Est.profileName).toBe('All 2x400G, 2xDR4');
    expect(t0Est.pools).toEqual([
      {
        pool: 'down',
        ports: 4,
        speedGbps: 400,
        cages: 4,
        exact: true,
        optics: [{ opticId: 'osfp-800g-2xdr4-ihs', perDevice: 4, total: 8 }],
      },
      { pool: 'up', ports: 4, speedGbps: 400, cages: 0, exact: true, optics: [] },
    ]);
    expect(bom.lines.map((l) => [l.key, l.qty, l.notes[0]])).toEqual([
      [`device:${swQsfpdd.id}`, 9, 'server 8 + spine 1'],
      [`device:${swOsfp.id}`, 2, 't0 2'],
      ['optic:osfp-800g-2xdr4-ihs', 8, 't0 down 2 × 4'],
      ['optic:qsfpdd-400g-dr4', 8, 'spine down 1 × 8'],
    ]);

    const bomWithSku = estimateTopoBom(
      lib,
      v,
      { items: { 'osfp-800g-2xdr4-ihs': 'sku-2xdr4-16w', 'osfp-800g-2xfr4-ihs': 'sku-2xfr4-15w' } },
      hw,
    );
    expect(bomWithSku.lines.find((l) => l.key === 'optic:osfp-800g-2xdr4-ihs')).toMatchObject({
      qty: 8,
      unitW: 16,
      notes: ['t0 down 2 × 4'],
    });

    const badDown = setGroupField(stripedPod, 't0', ['ports', 'down'], { ports: 'osfp{1-4}a', optic: 'qsfpdd-400g-dr4' }, { block: true });
    const vBadDown = parseVirtual(badDown);
    const bomBadDown = estimateTopoBom(lib, vBadDown, {}, topoHardware(lib, vBadDown));
    expect(bomBadDown.groups.find((g) => g.group.name === 't0')!.pools).toEqual([
      { pool: 'down', ports: 4, speedGbps: 400, cages: 0, exact: true, optics: [] },
      {
        pool: 'up',
        ports: 4,
        speedGbps: 400,
        cages: 4,
        exact: true,
        optics: [{ opticId: 'osfp-800g-2xdr4-ihs', perDevice: 4, total: 8 }],
      },
    ]);
    expect(bomBadDown.lines.find((l) => l.key === 'optic:osfp-800g-2xdr4-ihs')?.qty).toBe(8);
    expect(bomBadDown.cableBom[1]!.qty).toBe(8);

    const partialOverlap = parseVirtual(`device_set_groups:
  server: { role: server, count: 16, device_type: ${swQsfpdd.id}, ports: { nic: qsfpdd1 } }
  t0:
    role: tor
    count: 2
    device_type: ${swOsfp.id}
    ports:
      down: osfp{1-8}a
      up: { ports: "osfp{1-4}b", optic: osfp-800g-2xdr4-ihs }
  spine: { role: spine, count: 1, device_type: ${swQsfpdd.id}, ports: { down: { ports: "qsfpdd{1-8}", optic: qsfpdd-400g-dr4 } } }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: round-robin, per_pair: 1 } }
  - { name: t0-spine, from: { group: t0, ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 4 }, cable: mpo12-smf }
`);
    const partialBom = estimateTopoBom(lib, partialOverlap, {});
    expect(partialBom.groups[1]!.pools).toEqual([
      { pool: 'down', ports: 8, speedGbps: 400, cages: 4, exact: true, optics: [] },
      {
        pool: 'up',
        ports: 4,
        speedGbps: 400,
        cages: 4,
        exact: true,
        optics: [{ opticId: 'osfp-800g-2xdr4-ihs', perDevice: 4, total: 8 }],
      },
    ]);

    const bothUnset = setGroupField(stripedPod, 't0', ['ports', 'up'], 'osfp{1-4}b');
    const vBothUnset = parseVirtual(bothUnset.replace('    cable: mpo12-smf\n', ''));
    expect(estimateTopoBom(lib, vBothUnset, {}).groups[1]!.pools.map((p) => [p.pool, p.cages, p.optics.length])).toEqual([
      ['down', 4, 0],
      ['up', 0, 0],
    ]);
  });

  it('excludes conflicting optics and cables from BOM/CSV and bills aligned or DAC-free links cleanly', () => {
    const { swQsfpdd, swOsfp, lib } = makeSharedCageLib();
    const conflictingYaml = `device_set_groups:
  server: { role: server, count: 8, device_type: ${swQsfpdd.id}, ports: { nic: { ports: qsfpdd1, optic: qsfpdd-400g-dr4 } } }
  t0:
    role: tor
    count: 2
    device_type: ${swOsfp.id}
    ports:
      down: { ports: "osfp{1-4}a", optic: osfp-800g-2xdr4-ihs }
      up:   { ports: "osfp{1-4}b", optic: osfp-800g-2xfr4-ihs }
  spine: { role: spine, count: 1, device_type: ${swQsfpdd.id}, ports: { down: { ports: "qsfpdd{1-8}", optic: qsfpdd-400g-fr4 } } }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: round-robin, per_pair: 1 }, cable: mpo12-smf }
  - { name: t0-spine, from: { group: t0, ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 4 }, cable: lc-smf }
`;
    const v = parseVirtual(conflictingYaml);
    const hw = topoHardware(lib, v);
    const bom = estimateTopoBom(lib, v, {}, hw);
    expect(bom.lines.map((l) => [l.key, l.qty, l.notes[0]])).toEqual([
      [`device:${swQsfpdd.id}`, 9, 'server 8 + spine 1'],
      [`device:${swOsfp.id}`, 2, 't0 2'],
      ['optic:qsfpdd-400g-dr4', 8, 'server nic 8 × 1'],
      ['optic:osfp-800g-2xdr4-ihs', 8, 't0 down 2 × 4'],
      ['optic:qsfpdd-400g-fr4', 8, 'spine down 1 × 8'],
    ]);
    expect(bom.lines.find((l) => l.key === 'optic:osfp-800g-2xfr4-ihs')).toBeUndefined();
    expect(bom.cableBom.map((r) => [r.link, r.cableId, r.qty, r.totalW])).toEqual([
      ['server-t0', 'mpo12-smf', 8, 0],
      ['t0-spine', 'lc-smf', 0, 0],
    ]);

    const bomCsv = unifiedTopoBomToCsv(lib, bom);
    expect(bomCsv).not.toContain('800G OSFP 2xFR4 IHS');
    expect(bomCsv).not.toContain('LC to LC SMF duplex patch (2F)');
    expect(bomCsv).toContain(
      '"MPO-12F to MPO-12F SMF patch (12F, Type B)",Cable,"Generic MPO-12F to MPO-12F SMF patch (12F, Type B)",8,server-t0 8,0,0',
    );

    const alignedYaml = conflictingYaml
      .replace('optic: osfp-800g-2xfr4-ihs', 'optic: osfp-800g-2xdr4-ihs')
      .replace('optic: qsfpdd-400g-fr4', 'optic: qsfpdd-400g-dr4')
      .replace('cable: lc-smf', 'cable: mpo12-smf');
    const vAligned = parseVirtual(alignedYaml);
    const hwAligned = topoHardware(lib, vAligned);
    expect(hardwareProblems(lib, vAligned, hwAligned)).toEqual([]);
    const alignedBom = estimateTopoBom(lib, vAligned, {}, hwAligned);
    expect(alignedBom.lines.find((l) => l.key === 'optic:osfp-800g-2xdr4-ihs')?.qty).toBe(8);
    expect(alignedBom.cableBom.map((r) => r.qty)).toEqual([8, 8]);

    const untypedConflict = parseVirtual(`device_set_groups:
  t0: { role: tor, count: 2, ports: { down: { ports: "osfp{1-2}a", optic: osfp-800g-2xdr4-ihs }, up: { ports: "osfp{1-2}b", optic: osfp-800g-2xfr4-ihs } } }
  spine: { role: spine, count: 1, ports: { down: { ports: "p{1-4}", optic: qsfpdd-400g-fr4 } } }
topo:
  - { name: t0-spine, from: { group: t0, ports: up }, to: { group: spine, ports: down }, pattern: { type: mesh, per_pair: 2 }, cable: lc-smf }
`);
    expect(estimateTopoBom(lib, untypedConflict, {}).cableBom[0]!.qty).toBe(0);

    const vDac = parseVirtual(`device_set_groups:
  server: { role: server, count: 1, device_type: ${swOsfp.id}, ports: { nic: osfp1a } }
  t0: { role: tor, count: 1, device_type: ${swOsfp.id}, ports: { down: osfp1a, up: { ports: osfp1b, optic: osfp-800g-2xdr4-ihs } } }
topo:
  - { name: server-t0, from: { group: server, ports: nic }, to: { group: t0, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: dac-800g }
`);
    expect(estimateTopoBom(lib, vDac, {}).cableBom[0]!.qty).toBe(0);
  });

  it('bills all occupied shared-cage transceivers when an un-opted sibling pool uses more cages, across reversed order, upper-bound fill, and 0-link opted pool', () => {
    const { swQsfpdd, swOsfp, lib } = makeSharedCageLib();
    const oversubPodYaml = `schema: dc-lab/topology@1
name: oversub-pod
device_set_groups:
  server:
    role: server
    count: 8
    device_type: ${swQsfpdd.id}
    ports: { nic: { ports: "p{1-2}", optic: qsfpdd-400g-dr4 } }
  t0:
    role: tor
    count: 2
    device_type: ${swOsfp.id}
    ports:
      down: etp{1-4}a
      up:
        ports: etp{1-4}b
        optic: osfp-800g-2xdr4-ihs
  spine:
    role: spine
    count: 2
    device_type: ${swQsfpdd.id}
    ports: { down: { ports: "p{1-2}", optic: qsfpdd-400g-dr4 } }
topo:
  - name: server-t0
    from: { group: server, ports: nic }
    to:   { group: t0,     ports: down }
    pattern: { type: round-robin, per_pair: 1 }
    cable: mpo12-smf
  - name: t0-spine
    from: { group: t0,    ports: up }
    to:   { group: spine, ports: down }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo12-smf
`;
    const v = parseVirtual(oversubPodYaml);
    const hw = topoHardware(lib, v);
    expect(hardwareProblems(lib, v, hw)).toEqual([]);

    const settings = { items: { 'osfp-800g-2xdr4-ihs': 'sku-2xdr4-16w' } };
    const bom = estimateTopoBom(lib, v, settings, hw);
    expect(bom.groups.find((g) => g.group.name === 't0')!.pools).toEqual([
      {
        pool: 'down',
        ports: 4,
        speedGbps: 400,
        cages: 4,
        exact: true,
        optics: [{ opticId: 'osfp-800g-2xdr4-ihs', perDevice: 4, total: 8 }],
      },
      { pool: 'up', ports: 2, speedGbps: 400, cages: 0, exact: true, optics: [] },
    ]);
    expect(bom.lines.map((l) => [l.key, l.qty, l.unitW, l.notes[0]])).toEqual([
      [`device:${swQsfpdd.id}`, 10, 0, 'server 8 + spine 2'],
      [`device:${swOsfp.id}`, 2, 1600, 't0 2'],
      ['optic:qsfpdd-400g-dr4', 12, 0, 'server nic 8 × 1 + spine down 2 × 2'],
      ['optic:osfp-800g-2xdr4-ihs', 8, 16, 't0 down 2 × 4'],
    ]);
    expect(unifiedTopoBomToCsv(lib, bom).split('\n')).toEqual([
      'Item,Category,Vendor / Model (PN),Qty,Derivation,Power/pcs,Total W',
      '32x400G QSFP-DD Switch,Switch,Generic 32x400G QSFP-DD Switch,10,server 8 + spine 2,0,0',
      '64x800G OSFP Switch,Switch,Generic 64x800G OSFP Switch,2,t0 2,1600,3200',
      '400G QSFP-DD DR4,Optic,Generic 400G QSFP-DD DR4,12,server nic 8 × 1 + spine down 2 × 2,0,0',
      '800G OSFP 2xDR4+ IHS,Optic,Acme SKU-2XDR4,8,t0 down 2 × 4,16,128',
      '"MPO-12F to MPO-12F SMF patch (12F, Type B)",Cable,"Generic MPO-12F to MPO-12F SMF patch (12F, Type B)",12,server-t0 8 + t0-spine 4,0,0',
    ]);

    const upFirstYaml = oversubPodYaml.replace(
      `    ports:\n      down: etp{1-4}a\n      up:\n        ports: etp{1-4}b\n        optic: osfp-800g-2xdr4-ihs`,
      `    ports:\n      up:\n        ports: etp{1-4}b\n        optic: osfp-800g-2xdr4-ihs\n      down: etp{1-4}a`,
    );
    const vUpFirst = parseVirtual(upFirstYaml);
    const bomUpFirst = estimateTopoBom(lib, vUpFirst, settings, topoHardware(lib, vUpFirst));
    expect(bomUpFirst.groups.find((g) => g.group.name === 't0')!.pools).toEqual([
      {
        pool: 'up',
        ports: 2,
        speedGbps: 400,
        cages: 2,
        exact: true,
        optics: [{ opticId: 'osfp-800g-2xdr4-ihs', perDevice: 2, total: 4 }],
      },
      {
        pool: 'down',
        ports: 4,
        speedGbps: 400,
        cages: 2,
        exact: true,
        optics: [{ opticId: 'osfp-800g-2xdr4-ihs', perDevice: 2, total: 4 }],
      },
    ]);
    expect(bomUpFirst.lines.find((l) => l.key === 'optic:osfp-800g-2xdr4-ihs')).toMatchObject({
      qty: 8,
      unitW: 16,
      notes: ['t0 up 2 × 2 + t0 down 2 × 2'],
    });

    const vMeshDown = parseVirtual(setLinkField(oversubPodYaml, 0, ['pattern', 'type'], 'mesh'));
    const bomMeshDown = estimateTopoBom(lib, vMeshDown, {}, topoHardware(lib, vMeshDown));
    expect(bomMeshDown.groups.find((g) => g.group.name === 't0')!.pools).toEqual([
      {
        pool: 'down',
        ports: 4,
        speedGbps: 400,
        cages: 4,
        exact: false,
        optics: [{ opticId: 'osfp-800g-2xdr4-ihs', perDevice: 4, total: 8 }],
      },
      { pool: 'up', ports: 2, speedGbps: 400, cages: 0, exact: true, optics: [] },
    ]);

    const downOnlyYaml = oversubPodYaml.replace(
      `  - name: t0-spine\n    from: { group: t0,    ports: up }\n    to:   { group: spine, ports: down }\n    pattern: { type: mesh, per_pair: 1 }\n    cable: mpo12-smf\n`,
      '',
    );
    const vDownOnly = parseVirtual(downOnlyYaml);
    const hwDownOnly = topoHardware(lib, vDownOnly);
    expect(hardwareProblems(lib, vDownOnly, hwDownOnly)).toEqual([]);
    expect(estimateTopoBom(lib, vDownOnly, {}, hwDownOnly).lines.find((l) => l.key === 'optic:osfp-800g-2xdr4-ihs')).toMatchObject({
      qty: 8,
      notes: ['t0 down 2 × 4'],
    });
  });
});
