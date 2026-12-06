import { describe, expect, it } from 'vitest';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import type { DeviceDefinition } from '../device/types';
import { compatibleCables, directAttachCables, reachOptions } from '../ports/optic-match';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { applicableCables, planCable } from '../design/cable-assign';
import { designIssues } from '../design/issues';
import { buildRackBom } from '../bom/rack-bom';
import { buildRackBomTree, treeLines } from '../bom/rack-bom-tree';
import { newLayout, withColo } from '../layout/factory';
import { applicableCrossCables, planCrossCables } from '../layout/cross-cables';
import { buildDcBom } from '../layout/metrics';

describe('Breakout DACs and backward-compatible cage DAC/AEC/AOC connections', () => {
  const srv2x200g: DeviceDefinition = {
    id: 'srv-2u-2x200g-qsfp56',
    name: '2U Server (2x200G QSFP56)',
    category: 'server',
    height: { units: 2, system: 'RU' },
    depthMm: 800,
    weightKg: 24,
    power: { typicalW: 600, maxW: 800 },
    ports: [
      {
        id: 'nic',
        label: 'DATA',
        role: 'data',
        formFactor: 'QSFP56',
        count: 2,
        speedGbps: 200,
        lanes: 4,
        face: 'front',
        rows: 1,
        breakoutModes: [],
      },
    ],
    breakoutProfiles: [{ id: 'default', name: 'Default', groupDefaults: {}, overrides: {} }],
    defaultProfileId: 'default',
  };

  const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, {
    ...emptyProject(),
    devices: [srv2x200g],
  });

  it('offers DAC and breakout DAC on 200G QSFP56 (and backward-compatible QSFP112 / QSFP-DD @ 200G) in port settings', () => {
    const qsfp56 = srv2x200g.ports[0];
    expect(reachOptions(lib, qsfp56, '1x200G')).toContain('DAC');
    expect(directAttachCables(lib, qsfp56, '1x200G').map((c) => c.id)).toEqual(['dac-400g-qsfpdd-2x200g']);
    expect(compatibleCables(lib, qsfp56, undefined, 'DAC', '1x200G').map((c) => c.id)).toEqual([
      'dac-400g-qsfpdd-2x200g',
    ]);

    // Backward-compatible QSFP112 and QSFP-DD cages running 1x200G also accept the 2x200G QSFP56 breakout plugs
    const trayFe = lib.devices.get('gpu-tray-1ru-lc-4x800g')!.ports.find((g) => g.id === 'fe')!;
    expect(trayFe.formFactor).toBe('QSFP112');
    expect(reachOptions(lib, trayFe, '1x200G')).toContain('DAC');
    expect(directAttachCables(lib, trayFe, '1x200G').map((c) => c.id)).toContain('dac-400g-qsfpdd-2x200g');

    // Backward-compatible QSFP112 cage running 1x100G accepts 100G QSFP28 DAC & AOC
    expect(reachOptions(lib, trayFe, '1x100G')).toEqual(expect.arrayContaining(['DAC', 'AOC']));
    expect(directAttachCables(lib, trayFe, '1x100G').map((c) => c.id)).toEqual(['aoc-100g', 'dac-100g']);
  });

  it('wires 400G->2x200G breakout DAC and backward-compatible 100G QSFP28 DAC in QSFP112 in Rack Designer Cabling (both A->B and B->A)', () => {
    const d = newDesign('pod-rack', 'Pod Rack A', 'network-48ru-600');
    d.placements.push(
      {
        ...newPlacement('sw1', 'switch-32x400g-qsfpdd', 'SW1', { kind: 'rack', position: 42, face: 'front' }),
        groupSettings: { qsfpdd: { mode: '2x200G', reach: '' } },
      },
      {
        ...newPlacement('srv1', srv2x200g.id, 'SRV1', { kind: 'rack', position: 10, face: 'front' }),
        groupSettings: { nic: { reach: '' } },
      },
      {
        ...newPlacement('srv2', 'gpu-tray-1ru-lc-4x800g', 'SRV2', { kind: 'rack', position: 14, face: 'front' }),
        groupSettings: { fe: { mode: '1x100G', reach: 'DAC', cableId: 'dac-100g' }, be: { mode: '1x200G', reach: '' } },
      },
      newPlacement('sw2', 'switch-64x100g-qsfp28', 'SW2', { kind: 'rack', position: 44, face: 'front' }),
    );

    const swQdd1 = { placementId: 'sw1', portRef: 'qsfpdd/1' };
    const srvNic1 = { placementId: 'srv1', portRef: 'nic/1' };
    const srvNic2 = { placementId: 'srv1', portRef: 'nic/2' };

    // Case 1: Breakout DAC between 1x 400G (2x200G) QSFP-DD and 2x 200G QSFP56 in both A->B and B->A orders
    expect(applicableCables(lib, d, [srvNic1], []).map((c) => c.id)).toContain('dac-400g-qsfpdd-2x200g');
    expect(applicableCables(lib, d, [swQdd1], [srvNic1, srvNic2]).map((c) => c.id)).toEqual([
      'dac-400g-qsfpdd-2x200g',
    ]);
    expect(applicableCables(lib, d, [srvNic1, srvNic2], [swQdd1]).map((c) => c.id)).toEqual([
      'dac-400g-qsfpdd-2x200g',
    ]);

    const abPlan = planCable(lib, d, [swQdd1], [srvNic1, srvNic2], 'dac-400g-qsfpdd-2x200g', 'auto');
    expect(abPlan.error).toBeUndefined();
    expect(abPlan.runs).toHaveLength(1);
    expect(abPlan.runs[0]).toMatchObject({
      mediaId: 'dac-400g-qsfpdd-2x200g',
      from: [swQdd1],
      to: [srvNic1, srvNic2],
      quantity: 1,
    });

    const baPlan = planCable(lib, d, [srvNic1, srvNic2], [swQdd1], 'dac-400g-qsfpdd-2x200g', 'auto');
    expect(baPlan.error).toBeUndefined();
    expect(baPlan.reversed).toBe(true);
    expect(baPlan.runs[0]).toMatchObject({
      mediaId: 'dac-400g-qsfpdd-2x200g',
      from: [swQdd1],
      to: [srvNic1, srvNic2],
    });

    // Breakout DAC also fits 2x QSFP112 @ 1x200G ports (backward-compatible cages on breakout end)
    const trayFe200_1 = { placementId: 'srv2', portRef: 'fe/1' };
    const trayFe200_2 = { placementId: 'srv2', portRef: 'fe/2' };
    const dWith200Fe = {
      ...d,
      placements: d.placements.map((p) =>
        p.id === 'srv2'
          ? { ...p, portSettings: { 'fe/1': { mode: '1x200G', reach: '' }, 'fe/2': { mode: '1x200G', reach: '' } } }
          : p,
      ),
    };
    expect(
      applicableCables(lib, dWith200Fe, [{ placementId: 'sw1', portRef: 'qsfpdd/2' }], [trayFe200_1, trayFe200_2]).map(
        (c) => c.id,
      ),
    ).toEqual(['dac-400g-qsfpdd-2x200g']);

    // Case 2: Backward-compatible 100G QSFP28 DAC / AOC in QSFP112 @ 100G <-> 100G QSFP28 switch
    const srv2Fe1 = { placementId: 'srv2', portRef: 'fe/1' };
    const sw2P1 = { placementId: 'sw2', portRef: 'qsfp28/1' };
    expect(applicableCables(lib, d, [srv2Fe1], []).map((c) => c.id)).toEqual(['aoc-100g', 'dac-100g']);
    expect(applicableCables(lib, d, [srv2Fe1], [sw2P1]).map((c) => c.id)).toEqual(['aoc-100g', 'dac-100g']);
    expect(applicableCables(lib, d, [sw2P1], [srv2Fe1]).map((c) => c.id)).toEqual(['aoc-100g', 'dac-100g']);

    const dac100Plan = planCable(lib, d, [srv2Fe1], [sw2P1], 'dac-100g', 'auto');
    expect(dac100Plan.error).toBeUndefined();
    expect(dac100Plan.runs).toHaveLength(1);

    // Negative checks: QSFP-DD 400G trunk plug never fits a QSFP28 100G cage, and 100G DAC never fits a 400G cage
    expect(applicableCables(lib, d, [swQdd1], [sw2P1])).toEqual([]);

    // Assigned runs produce zero design issues
    const wiredDesign = {
      ...d,
      cables: [
        { id: 'r1', ...abPlan.runs[0] },
        { id: 'r2', ...dac100Plan.runs[0] },
      ],
    };
    expect(designIssues(lib, wiredDesign).count).toBe(0);
  });

  it('wires breakout DAC and backward-compatible cage DAC in DC Layout Cross-rack Cabling and counts shared unwired breakout DACs accurately', () => {
    const rackSw = newDesign('r-sw', 'Switch Rack', 'network-48ru-600');
    rackSw.placements.push(
      {
        ...newPlacement('sw1', 'switch-32x400g-qsfpdd', 'SW1', { kind: 'rack', position: 42, face: 'front' }),
        groupSettings: { qsfpdd: { mode: '2x200G', reach: '' } },
      },
      newPlacement('sw2', 'switch-64x100g-qsfp28', 'SW2', { kind: 'rack', position: 44, face: 'front' }),
    );
    rackSw.crossRack = [
      { placementId: 'sw1', portRef: 'qsfpdd/1' },
      { placementId: 'sw2', portRef: 'qsfp28/1' },
    ];

    const rackSrv = newDesign('r-srv', 'Server Rack', 'network-48ru-600');
    rackSrv.placements.push(
      {
        ...newPlacement('srv1', srv2x200g.id, 'SRV1', { kind: 'rack', position: 10, face: 'front' }),
        groupSettings: { nic: { reach: 'DAC', cableId: 'dac-400g-qsfpdd-2x200g' } },
      },
      {
        ...newPlacement('srv2', 'gpu-tray-1ru-lc-4x800g', 'SRV2', { kind: 'rack', position: 14, face: 'front' }),
        groupSettings: { fe: { mode: '1x100G', reach: 'DAC', cableId: 'dac-100g' } },
      },
    );
    rackSrv.crossRack = [
      { placementId: 'srv1', portRef: 'nic/1' },
      { placementId: 'srv1', portRef: 'nic/2' },
      { placementId: 'srv2', portRef: 'fe/1' },
    ];

    // Unwired on `rackSrv`: 2x 200G QSFP56 ports share 1x `dac-400g-qsfpdd-2x200g` (not 2!), and 2x 100G fe ports use 2x `dac-100g`.
    const srvBom = buildRackBom(lib, rackSrv);
    expect(srvBom.find((l) => l.key === 'portcable:dac-400g-qsfpdd-2x200g')?.qty).toBe(1);
    expect(srvBom.find((l) => l.key === 'portcable:dac-100g')?.qty).toBe(2);
    const srvTreeLines = treeLines(buildRackBomTree(lib, rackSrv));
    expect(srvTreeLines.find((l) => l.itemTypeId === 'dac-400g-qsfpdd-2x200g')?.qty).toBe(1);

    const designs = (id: string) => (id === rackSw.id ? rackSw : id === rackSrv.id ? rackSrv : undefined);
    const layout = {
      ...withColo(newLayout('dc1', 'Hall 1'), {
        rows: [{ id: 'r1', name: 'Row 1', tileCount: 8, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 200, frontFacing: 'east' as const }],
        sequence: ['r1'],
      }),
      assignments: [
        { id: 'a-sw', rowId: 'r1', startTile: 0, designId: rackSw.id, label: 'Row1-01' },
        { id: 'a-srv', rowId: 'r1', startTile: 1, designId: rackSrv.id, label: 'Row1-02' },
      ],
    };

    const xSwQdd1 = { assignmentId: 'a-sw', placementId: 'sw1', portRef: 'qsfpdd/1' };
    const xSrvNic1 = { assignmentId: 'a-srv', placementId: 'srv1', portRef: 'nic/1' };
    const xSrvNic2 = { assignmentId: 'a-srv', placementId: 'srv1', portRef: 'nic/2' };
    const xSrv2Fe1 = { assignmentId: 'a-srv', placementId: 'srv2', portRef: 'fe/1' };
    const xSw2P1 = { assignmentId: 'a-sw', placementId: 'sw2', portRef: 'qsfp28/1' };

    expect(applicableCrossCables(lib, designs, layout, [xSwQdd1], [xSrvNic1, xSrvNic2]).map((c) => c.id)).toEqual([
      'dac-400g-qsfpdd-2x200g',
    ]);
    expect(applicableCrossCables(lib, designs, layout, [xSrvNic1, xSrvNic2], [xSwQdd1]).map((c) => c.id)).toEqual([
      'dac-400g-qsfpdd-2x200g',
    ]);
    expect(applicableCrossCables(lib, designs, layout, [xSrv2Fe1], [xSw2P1]).map((c) => c.id)).toEqual([
      'aoc-100g',
      'dac-100g',
    ]);

    const crossBreakout = planCrossCables(lib, designs, layout, [xSrvNic1, xSrvNic2], [xSwQdd1], 'dac-400g-qsfpdd-2x200g');
    expect(crossBreakout.error).toBeUndefined();
    expect(crossBreakout.cables).toEqual([
      { mediaId: 'dac-400g-qsfpdd-2x200g', from: [xSwQdd1], to: [xSrvNic1, xSrvNic2] },
    ]);

    const crossDac100 = planCrossCables(lib, designs, layout, [xSrv2Fe1], [xSw2P1], 'dac-100g');
    expect(crossDac100.error).toBeUndefined();
    expect(crossDac100.cables).toHaveLength(1);

    // Once wired cross-rack, the shared `portcable:dac-400g-qsfpdd-2x200g` is deducted to 0 and `portcable:dac-100g` drops from 2 to 1
    const wiredLayout = {
      ...layout,
      crossCables: [
        { id: 'xc1', ...crossBreakout.cables[0] },
        { id: 'xc2', ...crossDac100.cables[0] },
      ],
    };
    const dcBom = buildDcBom(lib, designs, wiredLayout);
    expect(dcBom.find((l) => l.key === 'portcable:dac-400g-qsfpdd-2x200g')).toBeUndefined();
    expect(dcBom.find((l) => l.key === 'portcable:dac-100g')?.qty).toBe(1);
    expect(dcBom.filter((l) => l.notes.includes('cross-rack')).map((l) => [l.itemTypeId, l.qty])).toEqual([
      ['dac-100g', 1],
      ['dac-400g-qsfpdd-2x200g', 1],
    ]);
  });
});
