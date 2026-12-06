import { describe, expect, it } from 'vitest';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { estimateLengthM } from './cabling';
import { cableIssues, endpointLegs } from './connectors';
import { newPlacement } from './placement';
import type { CableRun } from './types';

describe('connector-level cabling validation', () => {
  const frame = rackFrame({ id: 'rack-42', units: 42 });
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
  });
  const lib = library({ devices: [osfpSwitch], racks: [frame] });

  const sw1 = {
    ...newPlacement('sw', osfpSwitch.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
    groupSettings: { osfp: { mode: '2x400G', reach: '2xDR4' } },
  };
  const sw2 = {
    ...newPlacement('sv', osfpSwitch.id, 'SW2', { kind: 'rack', position: 10, face: 'front' }),
    groupSettings: { osfp: { mode: '2x400G', reach: '2xFR4' } },
  };
  const design = rackDesign({ id: 'd', templateId: frame.id, placements: [sw1, sw2] });
  const ep = (placementId: string, portRef: string, connector?: number) => ({ placementId, portRef, connector });

  it('reports two MPO-12 legs on a 2xDR4 port', () => {
    expect(endpointLegs(lib, design, 'sw', 'osfp/1')).toEqual({
      count: 2,
      connector: 'MPO-12',
      cableGender: 'female',
    });
  });

  it('allows separate runs on each leg of a port and flags leg reuse', () => {
    const r1: CableRun = {
      id: 'a',
      from: [ep('sw', 'osfp/1', 1)],
      to: [ep('sw', 'osfp/2', 1)],
      route: 'left',
      mediaId: 'mpo12-smf',
      quantity: 1,
    };
    const r2: CableRun = {
      id: 'b',
      from: [ep('sw', 'osfp/1', 2)],
      to: [ep('sw', 'osfp/2', 2)],
      route: 'left',
      mediaId: 'mpo12-smf',
      quantity: 1,
    };
    const r3: CableRun = {
      id: 'c',
      from: [ep('sw', 'osfp/1', 2)],
      to: [ep('sw', 'osfp/3', 1)],
      route: 'left',
      mediaId: 'mpo12-smf',
      quantity: 1,
    };
    const wired = { ...design, cables: [r1, r2, r3] };
    expect(cableIssues(lib, wired, r1)).toEqual([]);
    expect(cableIssues(lib, wired, r3)).toContain('SW1 osfp/1.2 is already connected');
  });

  it('validates breakout connector types and B-end fanout limits and estimates length', () => {
    const run: CableRun = {
      id: 'x',
      from: [ep('sw', 'osfp/1', 1)],
      to: [ep('sv', 'osfp/1', 1), ep('sv', 'osfp/1', 2), ep('sv', 'osfp/2', 1), ep('sv', 'osfp/2', 2)],
      mediaId: 'mpo12-4xlc-smf-breakout',
      route: 'right',
      quantity: 1,
    };
    expect(cableIssues(lib, { ...design, cables: [run] }, run)).toEqual([]);

    const bad = { ...run, to: [...run.to, ep('sv', 'osfp/3', 1)], from: [ep('sv', 'osfp/4', 1)] };
    const issues = cableIssues(lib, { ...design, cables: [bad] }, bad);
    expect(issues).toContain('A SW2 osfp/4.1 is LC, cable end is MPO-12');
    expect(issues).toContain('5 B ends but cable has 4 B connector(s)');
    expect(estimateLengthM(lib, design, run)).toBeGreaterThan(0);
  });
});
