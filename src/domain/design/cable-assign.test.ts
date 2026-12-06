import { describe, expect, it } from 'vitest';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { applicableCables, endpointLeg, pickDefaultCable, planCable, splitSelection } from './cable-assign';
import { designIssues } from './issues';
import { newPlacement } from './placement';
import type { CableEndpoint, RackDesign } from './types';

describe('in-rack cable assignment', () => {
  const frame = rackFrame({ id: 'rack-48', units: 48 });

  const leg = (placementId: string, portRef: string, connector?: number): CableEndpoint => ({
    placementId,
    portRef,
    connector,
  });

  it('filters applicable cables by connector, fiber mode, and copper interface', () => {
    const osfpSwitch = device({
      id: 'sw-osfp',
      ports: [
        portGroup({
          id: 'osfp',
          formFactor: 'OSFP',
          count: 4,
          speedGbps: 800,
          lanes: 8,
          breakoutModes: ['1x800G', '2x400G'],
        }),
      ],
      breakoutProfiles: [
        { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
        { id: 'all-2x400g', name: '2x400G', groupDefaults: { osfp: { mode: '2x400G', reach: '2xDR4' } }, overrides: {} },
      ],
    });
    const mgmtSwitch = device({
      id: 'sw-mgmt',
      ports: [portGroup({ id: 'rj45', role: 'mgmt', formFactor: 'RJ45', count: 4, speedGbps: 1, lanes: 1 })],
    });
    const lib = library({ devices: [osfpSwitch, mgmtSwitch], racks: [frame] });

    const design = rackDesign({
      id: 'd',
      templateId: frame.id,
      placements: [
        {
          ...newPlacement('a', osfpSwitch.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
          breakoutProfileId: 'all-2x400g',
        },
        {
          ...newPlacement('b', osfpSwitch.id, 'SW2', { kind: 'rack', position: 3, face: 'front' }),
          breakoutProfileId: 'all-2x400g',
        },
        newPlacement('m', mgmtSwitch.id, 'M1', { kind: 'rack', position: 5, face: 'front' }),
      ],
    });

    expect(endpointLeg(lib, design, leg('a', 'osfp/1', 1))?.label).toBe('400G DR4 MPO-12F');
    const ids = applicableCables(lib, design, [leg('a', 'osfp/1', 1)], [leg('b', 'osfp/1', 1)]).map((c) => c.id);
    expect(ids).toContain('mpo12-smf');
    expect(ids).not.toContain('mpo12-mmf');
    expect(ids).not.toContain('lc-smf');
    expect(ids.some((id) => id.startsWith('dac'))).toBe(false);

    expect(applicableCables(lib, design, [leg('m', 'rj45/1')], [leg('m', 'rj45/2')]).map((c) => c.id)).toEqual([
      'cat6a',
    ]);
  });

  it('reverses an optical breakout cable when the fanout LC side is selected first', () => {
    const osfpSwitch = device({
      id: 'sw-osfp',
      ports: [
        portGroup({
          id: 'osfp',
          formFactor: 'OSFP',
          count: 4,
          speedGbps: 800,
          lanes: 8,
          breakoutModes: ['2x400G'],
        }),
      ],
      breakoutProfiles: [
        { id: 'all-2x400g', name: '2x400G', groupDefaults: { osfp: { mode: '2x400G', reach: '2xDR4' } }, overrides: {} },
      ],
    });
    const sfp28Switch = device({
      id: 'sw-sfp28',
      ports: [portGroup({ id: 'sfp28', formFactor: 'SFP28', count: 4, speedGbps: 25, lanes: 1 })],
    });
    const lib = library({ devices: [osfpSwitch, sfp28Switch], racks: [frame] });

    const design = rackDesign({
      id: 'd2',
      templateId: frame.id,
      placements: [
        {
          ...newPlacement('a', osfpSwitch.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
          breakoutProfileId: 'all-2x400g',
        },
        {
          ...newPlacement('s', sfp28Switch.id, 'L1', { kind: 'rack', position: 5, face: 'front' }),
          groupSettings: { sfp28: { reach: 'LR' } },
        },
      ],
    });

    const lc = [1, 2, 3, 4].map((i) => leg('s', `sfp28/${i}`));
    expect(lc.map((e) => endpointLeg(lib, design, e)?.label)).toEqual(Array(4).fill('25G LR LC'));

    const plan = planCable(lib, design, lc, [leg('a', 'osfp/1', 1)], 'mpo12-4xlc-smf-breakout', 'left');
    expect(plan.error).toBeUndefined();
    expect(plan.reversed).toBe(true);
    expect(plan.runs[0]!.from[0]!.placementId).toBe('a');
    expect(plan.runs[0]!.to).toHaveLength(4);
  });

  it('plans breakout DAC and backward-compatible cage DAC runs in both A->B and B->A orders with zero issues', () => {
    const qsfpddSwitch = device({
      id: 'sw-qsfpdd',
      ports: [
        portGroup({
          id: 'qsfpdd',
          formFactor: 'QSFP-DD',
          count: 4,
          speedGbps: 400,
          lanes: 8,
          breakoutModes: ['1x400G', '2x200G'],
        }),
      ],
    });
    const qsfp28Switch = device({
      id: 'sw-qsfp28',
      ports: [portGroup({ id: 'qsfp28', formFactor: 'QSFP28', count: 4, speedGbps: 100, lanes: 4 })],
    });
    const qsfp56Server = device({
      id: 'srv-qsfp56',
      category: 'server',
      height: { units: 2 },
      ports: [portGroup({ id: 'nic', formFactor: 'QSFP56', count: 2, speedGbps: 200, lanes: 4 })],
    });
    const qsfp112Tray = device({
      id: 'tray-qsfp112',
      category: 'server',
      ports: [
        portGroup({
          id: 'fe',
          formFactor: 'QSFP112',
          count: 4,
          speedGbps: 400,
          lanes: 4,
          breakoutModes: ['1x400G', '1x200G', '1x100G'],
        }),
      ],
    });
    const lib = library({
      devices: [qsfpddSwitch, qsfp28Switch, qsfp56Server, qsfp112Tray],
      racks: [frame],
    });

    const design = rackDesign({
      id: 'pod-rack',
      templateId: frame.id,
      placements: [
        {
          ...newPlacement('sw1', qsfpddSwitch.id, 'SW1', { kind: 'rack', position: 42, face: 'front' }),
          groupSettings: { qsfpdd: { mode: '2x200G', reach: '' } },
        },
        {
          ...newPlacement('srv1', qsfp56Server.id, 'SRV1', { kind: 'rack', position: 10, face: 'front' }),
          groupSettings: { nic: { reach: '' } },
        },
        {
          ...newPlacement('srv2', qsfp112Tray.id, 'SRV2', { kind: 'rack', position: 14, face: 'front' }),
          groupSettings: { fe: { mode: '1x100G', reach: 'DAC', cableId: 'dac-100g' } },
        },
        newPlacement('sw2', qsfp28Switch.id, 'SW2', { kind: 'rack', position: 44, face: 'front' }),
      ],
    });

    const swQdd1 = leg('sw1', 'qsfpdd/1');
    const srvNic1 = leg('srv1', 'nic/1');
    const srvNic2 = leg('srv1', 'nic/2');

    expect(applicableCables(lib, design, [srvNic1], []).map((c) => c.id)).toContain('dac-400g-qsfpdd-2x200g');
    expect(applicableCables(lib, design, [swQdd1], [srvNic1, srvNic2]).map((c) => c.id)).toEqual([
      'dac-400g-qsfpdd-2x200g',
    ]);
    expect(applicableCables(lib, design, [srvNic1, srvNic2], [swQdd1]).map((c) => c.id)).toEqual([
      'dac-400g-qsfpdd-2x200g',
    ]);

    const abPlan = planCable(lib, design, [swQdd1], [srvNic1, srvNic2], 'dac-400g-qsfpdd-2x200g', 'auto');
    expect(abPlan.error).toBeUndefined();
    expect(abPlan.runs).toHaveLength(1);
    expect(abPlan.runs[0]).toMatchObject({
      mediaId: 'dac-400g-qsfpdd-2x200g',
      from: [swQdd1],
      to: [srvNic1, srvNic2],
      quantity: 1,
    });

    const baPlan = planCable(lib, design, [srvNic1, srvNic2], [swQdd1], 'dac-400g-qsfpdd-2x200g', 'auto');
    expect(baPlan.error).toBeUndefined();
    expect(baPlan.reversed).toBe(true);
    expect(baPlan.runs[0]).toMatchObject({
      mediaId: 'dac-400g-qsfpdd-2x200g',
      from: [swQdd1],
      to: [srvNic1, srvNic2],
    });

    const trayFe200_1 = leg('srv2', 'fe/3');
    const trayFe200_2 = leg('srv2', 'fe/4');
    const designWith200Fe = {
      ...design,
      placements: design.placements.map((p) =>
        p.id === 'srv2'
          ? { ...p, portSettings: { 'fe/3': { mode: '1x200G', reach: '' }, 'fe/4': { mode: '1x200G', reach: '' } } }
          : p,
      ),
    };
    expect(
      applicableCables(lib, designWith200Fe, [leg('sw1', 'qsfpdd/2')], [trayFe200_1, trayFe200_2]).map((c) => c.id),
    ).toEqual(['dac-400g-qsfpdd-2x200g']);

    const srv2Fe1 = leg('srv2', 'fe/1');
    const sw2P1 = leg('sw2', 'qsfp28/1');
    expect(applicableCables(lib, design, [srv2Fe1], []).map((c) => c.id)).toEqual(['aoc-100g', 'dac-100g']);
    expect(applicableCables(lib, design, [srv2Fe1], [sw2P1]).map((c) => c.id)).toEqual(['aoc-100g', 'dac-100g']);
    expect(applicableCables(lib, design, [sw2P1], [srv2Fe1]).map((c) => c.id)).toEqual(['aoc-100g', 'dac-100g']);

    const dac100Plan = planCable(lib, design, [srv2Fe1], [sw2P1], 'dac-100g', 'auto');
    expect(dac100Plan.error).toBeUndefined();
    expect(dac100Plan.runs).toHaveLength(1);

    expect(applicableCables(lib, design, [swQdd1], [sw2P1])).toEqual([]);

    const wiredDesign = {
      ...design,
      cables: [
        { id: 'r1', ...abPlan.runs[0]! },
        { id: 'r2', ...dac100Plan.runs[0]! },
      ],
    };
    expect(designIssues(lib, wiredDesign).count).toBe(0);
  });

  it('keeps compatible cables selectable and reports exact A/B mismatch, fanout, occupied, and cross-rack errors', () => {
    const qsfp28Switch = device({
      id: 'sw-q28',
      ports: [portGroup({ id: 'qsfp28', formFactor: 'QSFP28', count: 8, speedGbps: 100, lanes: 4 })],
      psus: { count: 2, inlet: 'C14', ratedW: 1000 },
    });
    const qsfpddSwitch = device({
      id: 'sw-qdd',
      ports: [portGroup({ id: 'qsfpdd', formFactor: 'QSFP-DD', count: 4, speedGbps: 400, lanes: 8 })],
    });
    const sfp28Switch = device({
      id: 'sw-sfp28',
      ports: [portGroup({ id: 'sfp28', formFactor: 'SFP28', count: 8, speedGbps: 25, lanes: 1 })],
    });
    const osfpSwitch = device({
      id: 'sw-osfp',
      ports: [
        portGroup({
          id: 'osfp',
          formFactor: 'OSFP',
          count: 4,
          speedGbps: 800,
          lanes: 8,
          breakoutModes: ['1x800G', '2x400G'],
        }),
      ],
      breakoutProfiles: [
        { id: 'all-2x400g', name: '2x400G', groupDefaults: { osfp: { mode: '2x400G', reach: '2xDR4' } }, overrides: {} },
      ],
    });
    const srv = device({
      id: 'srv-q28',
      category: 'server',
      height: { units: 2 },
      ports: [portGroup({ id: 'qsfp28', formFactor: 'QSFP28', count: 2, speedGbps: 100, lanes: 4 })],
    });
    const lib = library({
      devices: [qsfp28Switch, qsfpddSwitch, sfp28Switch, osfpSwitch, srv],
      racks: [frame],
    });

    const d = rackDesign({
      id: 'd-q28',
      templateId: frame.id,
      placements: [
        newPlacement('sw1', qsfp28Switch.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('sw2', qsfp28Switch.id, 'SW2', { kind: 'rack', position: 2, face: 'front' }),
      ],
    });
    const ep = (placementId: string, idx: number): CableEndpoint => ({ placementId, portRef: `qsfp28/${idx}` });
    const a4 = [1, 2, 3, 4].map((i) => ep('sw2', i));
    const b3 = [1, 2, 3].map((i) => ep('sw1', i));

    expect(applicableCables(lib, d, a4, b3).map((m) => m.id)).toEqual(['aoc-100g', 'dac-100g']);
    const mismatchPlan = planCable(lib, d, a4, b3, 'aoc-100g', 'auto');
    expect(mismatchPlan.error).toBe('4 cable(s) on A but 3 on B');
    expect(mismatchPlan.reversed).toBeUndefined();

    const withWiredAndCross: RackDesign = {
      ...d,
      cables: [{ id: 'c1', mediaId: 'dac-100g', route: 'left', quantity: 1, from: [ep('sw2', 1)], to: [ep('sw1', 1)] }],
      crossRack: [ep('sw2', 5)],
    };
    expect(applicableCables(lib, withWiredAndCross, a4, b3).map((m) => m.id)).toEqual(['aoc-100g', 'dac-100g']);
    expect(planCable(lib, withWiredAndCross, a4, b3, 'aoc-100g', 'auto').error).toBe('qsfp28/1 is already connected');
    expect(
      applicableCables(lib, withWiredAndCross, [ep('sw2', 5), ep('sw2', 6)], [ep('sw1', 6)]).map((m) => m.id),
    ).toEqual(['aoc-100g', 'dac-100g']);
    expect(planCable(lib, withWiredAndCross, [ep('sw2', 5), ep('sw2', 6)], [ep('sw1', 6)], 'aoc-100g', 'auto').error).toBe(
      'qsfp28/5 is a cross-rack port',
    );

    const brk = rackDesign({
      id: 'd-brk',
      templateId: frame.id,
      placements: [
        {
          ...newPlacement('tor', qsfpddSwitch.id, 'TOR1', { kind: 'rack', position: 40, face: 'front' }),
          groupSettings: { qsfpdd: { opticId: 'qsfpdd-400g-dr4' } },
        },
        {
          ...newPlacement('srv', sfp28Switch.id, 'L1', { kind: 'rack', position: 2, face: 'front' }),
          groupSettings: { sfp28: { reach: 'LR' } },
        },
      ],
    });
    const mpo1: CableEndpoint[] = [{ placementId: 'tor', portRef: 'qsfpdd/1', connector: 1 }];
    const lc3: CableEndpoint[] = [1, 2, 3].map((i) => ({ placementId: 'srv', portRef: `sfp28/${i}` }));
    const lc8: CableEndpoint[] = [1, 2, 3, 4, 5, 6, 7, 8].map((i) => ({ placementId: 'srv', portRef: `sfp28/${i}` }));

    expect(applicableCables(lib, brk, mpo1, lc3).map((m) => m.id)).toContain('mpo12-4xlc-smf-breakout');
    expect(planCable(lib, brk, mpo1, lc3, 'mpo12-4xlc-smf-breakout', 'auto').error).toBe(
      '3 B connectors is not a multiple of 4 (cable B end)',
    );
    expect(applicableCables(lib, brk, lc3, mpo1).map((m) => m.id)).toContain('mpo12-4xlc-smf-breakout');
    expect(planCable(lib, brk, lc3, mpo1, 'mpo12-4xlc-smf-breakout', 'auto').error).toBe(
      '3 A connectors is not a multiple of 4 (cable B end)',
    );
    expect(planCable(lib, brk, lc8, mpo1, 'mpo12-4xlc-smf-breakout', 'auto').error).toBe('2 cable(s) on A but 1 on B');

    const mpoRack = rackDesign({
      id: 'd-mpo',
      templateId: frame.id,
      placements: [
        {
          ...newPlacement('a', osfpSwitch.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
          breakoutProfileId: 'all-2x400g',
        },
        {
          ...newPlacement('b', osfpSwitch.id, 'SW2', { kind: 'rack', position: 3, face: 'front' }),
          breakoutProfileId: 'all-2x400g',
        },
      ],
    });
    const mpoA1: CableEndpoint[] = [{ placementId: 'a', portRef: 'osfp/1', connector: 1 }];
    const mpoB1: CableEndpoint[] = [{ placementId: 'b', portRef: 'osfp/1', connector: 1 }];
    const mpoCables = applicableCables(lib, mpoRack, mpoA1, mpoB1);
    expect(mpoCables[0]?.id).toBe('mpo8-2x2-shuffle-smf');
    expect(pickDefaultCable(mpoCables, '', true, (m) => planCable(lib, mpoRack, mpoA1, mpoB1, m.id, 'auto'))?.id).toBe(
      'mpo12-smf',
    );
    expect(
      pickDefaultCable(mpoCables, 'mpo8-4x4-shuffle-smf', true, (m) => planCable(lib, mpoRack, mpoA1, mpoB1, m.id, 'auto'))
        ?.id,
    ).toBe('mpo8-4x4-shuffle-smf');

    const multi = rackDesign({ id: 'd-multi', templateId: frame.id });
    for (let i = 1; i <= 4; i++) {
      multi.placements.push({
        ...newPlacement(`srv${i}`, srv.id, `SRV${i}`, { kind: 'rack', position: i * 2, face: 'front' }),
        groupSettings: { qsfp28: { reach: '' } },
      });
    }
    for (let i = 1; i <= 3; i++) {
      multi.placements.push(newPlacement(`sw${i}`, qsfp28Switch.id, `SW${i}`, { kind: 'rack', position: 20 + i, face: 'front' }));
    }
    const split = splitSelection(
      [
        ...[1, 2, 3, 4].map((i) => ({ placementId: `srv${i}`, portRef: 'qsfp28/1' })),
        ...[1, 2, 3].map((i) => ({ placementId: `sw${i}`, portRef: 'qsfp28/1' })),
      ],
      lib,
      multi,
    );
    expect([split.a.length, split.b.length]).toEqual([4, 3]);
    expect(applicableCables(lib, multi, split.a, split.b).map((m) => m.id)).toEqual(['aoc-100g', 'dac-100g']);

    expect(applicableCables(lib, d, [ep('sw2', 1)], [{ placementId: 'sw1', portRef: 'psu/1' }])).toEqual([]);
  });
});
