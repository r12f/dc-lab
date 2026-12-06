import { describe, expect, it } from 'vitest';
import { device, library, portGroup, rackDesign } from '../../test/builders';
import { findGroup, PSU_GROUP_ID } from '../device/ports';
import { applicableCables, placementConnectors, planAssignments, planCable, splitSelection } from './cable-assign';
import { newPlacement } from './placement';

describe('in-rack cable assignment', () => {
  const sw400 = device({
    id: 'sw-400',
    ports: [
      portGroup({ id: 'qsfpdd', formFactor: 'QSFP-DD', count: 16, speedGbps: 400, lanes: 8, face: 'front' }),
      portGroup({ id: 'mgmt', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1, face: 'rear' }),
    ],
    psus: { count: 2, inlet: 'C14', ratedW: 1000 },
  });
  const sw800 = device({
    id: 'sw-800',
    ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8, face: 'front' })],
    psus: { count: 2, inlet: 'C20', ratedW: 2000 },
  });
  const pdu = device({
    id: 'pdu-c13',
    category: 'pdu',
    height: { units: 0 },
    ports: [portGroup({ id: 'bank-a', role: 'outlet', formFactor: 'C13', count: 6, face: 'front' })],
  });
  const lib = library({ devices: [sw400, sw800, pdu] });

  const baseDesign = rackDesign({
    id: 'd',
    templateId: 'network-42ru-600',
    placements: [
      newPlacement('a', sw400.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
      newPlacement('b', sw400.id, 'SW2', { kind: 'rack', position: 21, face: 'front' }),
      newPlacement('r', sw400.id, 'SW3', { kind: 'rack', position: 10, face: 'rear' }),
    ],
  });

  it('lists connectors per rack face and surfaces rear ports and PSU inlets from the front when rear-mounted', () => {
    const frontMounted = placementConnectors(lib, baseDesign, baseDesign.placements[0]!, 'front');
    expect(frontMounted.length).toBeGreaterThan(0);

    const rearPorts = sw400.ports.filter((g) => g.face === 'rear').reduce((n, g) => n + g.count, 0);
    const rearMountedFromFront = placementConnectors(lib, baseDesign, baseDesign.placements[2]!, 'front');
    expect(rearMountedFromFront.every((e) => findGroup(sw400, e.portRef.split('/')[0]!)?.face === 'rear')).toBe(true);
    expect(rearMountedFromFront.length).toBeGreaterThanOrEqual(rearPorts);
    expect(rearMountedFromFront.filter((e) => e.portRef.startsWith(`${PSU_GROUP_ID}/`))).toHaveLength(sw400.psus!.count);
  });

  it('matches power cords between PDU C13 outlets and C14 PSU inlets and tracks endpoint orientation', () => {
    const pduPlace = newPlacement('pdu', pdu.id, 'PDU1', { kind: 'rack', position: 30, face: 'rear' });
    const d = { ...baseDesign, placements: [...baseDesign.placements, pduPlace] };
    const outlet = { placementId: 'pdu', portRef: 'bank-a/1' };
    const inlet = { placementId: 'a', portRef: `${PSU_GROUP_ID}/1` };

    expect(applicableCables(lib, d, [outlet], [inlet]).map((m) => m.id)).toEqual(['power-c13-c14']);

    const direct = planCable(lib, d, [inlet], [outlet], 'power-c13-c14', 'left');
    expect(direct.error).toBeUndefined();
    expect(direct.reversed).toBeFalsy();
    expect(planCable(lib, d, [outlet], [inlet], 'power-c13-c14', 'left').reversed).toBe(true);
  });

  it('filters applicable power cords when only one inlet is selected', () => {
    const big = newPlacement('big', sw800.id, 'SW9', { kind: 'rack', position: 30, face: 'front' });
    const d = { ...baseDesign, placements: [...baseDesign.placements, big] };
    const fitsOne = (ep: { placementId: string; portRef: string }) => applicableCables(lib, d, [ep], []).map((m) => m.id);

    expect(fitsOne({ placementId: 'big', portRef: `${PSU_GROUP_ID}/1` })).toEqual(['power-c19-c20']);
    expect(fitsOne({ placementId: 'a', portRef: `${PSU_GROUP_ID}/1` })).toEqual(['power-c13-c14']);
  });

  it('offers only matching direct-attach cables between empty cages', () => {
    const d = rackDesign({
      id: 'empty-cage',
      templateId: 'network-42ru-600',
      placements: [
        { ...newPlacement('a', sw800.id, 'A', { kind: 'rack', position: 1, face: 'front' }), groupSettings: { osfp: { reach: '' } } },
        { ...newPlacement('b', sw800.id, 'B', { kind: 'rack', position: 10, face: 'front' }), groupSettings: { osfp: { reach: '' } } },
      ],
    });
    const ids = applicableCables(lib, d, [{ placementId: 'a', portRef: 'osfp/1' }], [{ placementId: 'b', portRef: 'osfp/1' }]).map(
      (c) => c.id,
    );
    const types = ids.map((id) => lib.cableMedia.get(id)!.type);
    expect(ids.length).toBeGreaterThan(0);
    expect(types.every((t) => ['copper-dac', 'aec', 'aoc'].includes(t))).toBe(true);
  });

  it('pairs repeated 1:1 selections in order and groups B ends for breakout cables', () => {
    const a = placementConnectors(lib, baseDesign, baseDesign.placements[0]!, 'front').slice(0, 10);
    const b = placementConnectors(lib, baseDesign, baseDesign.placements[1]!, 'front').slice(0, 10);
    const split = splitSelection([...a, ...b]);
    expect(split.a).toHaveLength(10);

    const plan = planAssignments(lib, baseDesign, split.a, split.b, 'lc-smf', 'left');
    expect(plan.error).toBeUndefined();
    expect(plan.runs).toHaveLength(10);
    expect(plan.runs[3]!.from[0]).toEqual(a[3]);
    expect(plan.runs[3]!.to[0]).toEqual(b[3]);

    const breakout = planAssignments(lib, baseDesign, a.slice(0, 2), b.slice(0, 8), 'mpo12-4xlc-smf-breakout', 'auto');
    expect(breakout.runs).toHaveLength(2);
    expect(breakout.runs[1]!.to).toEqual(b.slice(4, 8));
  });

  it('rejects mismatched selection counts and already-connected endpoints', () => {
    const a = placementConnectors(lib, baseDesign, baseDesign.placements[0]!, 'front').slice(0, 3);
    const b = placementConnectors(lib, baseDesign, baseDesign.placements[1]!, 'front').slice(0, 2);
    expect(planAssignments(lib, baseDesign, a, b, 'lc-smf', 'left').error).toMatch(/3 cable\(s\) on A but 2 on B/);

    const used = {
      ...baseDesign,
      cables: [{ id: 'c', from: [a[0]!], to: [b[0]!], route: 'left' as const, mediaId: 'lc-smf', quantity: 1 }],
    };
    expect(planAssignments(lib, used, a.slice(0, 1), b.slice(0, 1), 'lc-smf', 'left').error).toMatch(/already connected/);
  });
});
