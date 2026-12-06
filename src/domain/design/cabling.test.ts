import { describe, expect, it } from 'vitest';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import type { SideSlot } from '../rack/side-elements';
import { estimateLengthM } from './cabling';
import { newPlacement } from './placement';
import type { CableEndpoint, CableRun } from './types';

describe('in-rack cable length estimation', () => {
  it('routes sidepod cables directly to the rack channel without adding internal PDU bay width', () => {
    const frame = rackFrame({
      id: 'rack-sidepods',
      units: 42,
      widthMm: 600,
      sideElements: [
        {
          id: 'pdu-bay-l',
          name: 'PDU Bay L',
          side: 'left',
          widthMm: 100,
          depthMm: 1000,
          slots: [{ position: 1, units: 42 }],
          weightKg: 5,
          accepts: ['pdu'],
          faces: 'rear',
          inside: true,
        },
        {
          id: 'sidepod-l',
          name: 'Sidepod L',
          side: 'left',
          widthMm: 300,
          depthMm: 1000,
          slots: [{ position: 1, units: 42 }],
          weightKg: 40,
          faces: 'both',
        },
      ],
    });
    const sw = device({ id: 'sw', height: { units: 1 } });
    const lib = library({ devices: [sw], racks: [frame] });

    const design = rackDesign({
      id: 'd',
      templateId: frame.id,
      placements: [
        newPlacement('s', sw.id, 'S', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
        newPlacement('r', sw.id, 'R', { kind: 'rack', position: 35, face: 'front' }),
      ],
    });

    expect(
      estimateLengthM(lib, design, {
        from: [{ placementId: 's', portRef: '' }],
        to: [{ placementId: 'r', portRef: '' }],
        route: 'left',
      }),
    ).toBe(1);
  });

  it('uses explicit side-slot heights and vertical PDU outlet heights for cable length estimates', () => {
    const twoUnitSlots: SideSlot[] = Array.from({ length: 24 }, (_, i) => ({ position: 47 - 2 * i, units: 2 }));
    const frame = rackFrame({
      id: 'rack-48-pods',
      units: 48,
      widthMm: 600,
      sideElements: [
        {
          id: 'pdu-bay-l',
          name: 'PDU bay L',
          side: 'left',
          widthMm: 100,
          depthMm: 1000,
          slots: [{ position: 1, units: 48 }],
          weightKg: 5,
          accepts: ['pdu'],
          faces: 'rear',
          inside: true,
        },
        {
          id: 'sidepod-l',
          name: 'Sidepod L',
          side: 'left',
          widthMm: 300,
          depthMm: 1000,
          slots: twoUnitSlots,
          weightKg: 40,
          faces: 'both',
        },
        {
          id: 'sidepod-r',
          name: 'Sidepod R',
          side: 'right',
          widthMm: 300,
          depthMm: 1000,
          slots: twoUnitSlots,
          weightKg: 40,
          faces: 'both',
        },
      ],
    });
    const sw = device({
      id: 'sw-2ru',
      category: 'switch',
      height: { units: 2 },
      ports: [portGroup({ id: 'p', formFactor: 'MMC-16', count: 8, speedGbps: 0, lanes: 16 })],
    });
    const panel = device({
      id: 'spp-2ru',
      category: 'sidepod-patch-panel',
      height: { units: 2 },
      ports: [portGroup({ id: 'f1', formFactor: 'MMC-16', count: 6, speedGbps: 0, lanes: 16, connectorsPerPort: 6 })],
    });
    const vPdu = device({
      id: 'pdu-v',
      category: 'pdu',
      height: { units: 0 },
      ports: [
        portGroup({ id: 'bank-a-c13', role: 'outlet', formFactor: 'C13', count: 8, bank: 'A', phase: 'L1', breakerA: 20 }),
        portGroup({ id: 'bank-b-c13', role: 'outlet', formFactor: 'C13', count: 8, bank: 'B', phase: 'L2', breakerA: 20 }),
        portGroup({ id: 'bank-c-c19', role: 'outlet', formFactor: 'C19', count: 8, bank: 'C', phase: 'L3', breakerA: 20 }),
      ],
    });
    const lib = library({ devices: [sw, panel, vPdu], racks: [frame] });

    const design = rackDesign({
      id: 'd',
      templateId: frame.id,
      placements: [
        newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 35, face: 'front' }),
        newPlacement('pl1', panel.id, 'SPP1', { kind: 'side', elementId: 'sidepod-l', slot: 7 }),
        newPlacement('pr1', panel.id, 'SPP2', { kind: 'side', elementId: 'sidepod-r', slot: 7 }),
        newPlacement('pl2', panel.id, 'SPP3', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
        newPlacement('pdu1', vPdu.id, 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
      ],
    });

    const ep = (placementId: string, portRef: string, connector?: number): CableEndpoint => ({
      placementId,
      portRef,
      ...(connector ? { connector } : {}),
    });
    const run = (id: string, from: CableEndpoint, to: CableEndpoint, route: CableRun['route']): CableRun => ({
      id,
      from: [from],
      to: [to],
      route,
      mediaId: 'mmc-smf',
      quantity: 1,
    });

    expect(estimateLengthM(lib, design, run('a', ep('sw1', 'p/1'), ep('pl1', 'f1/1', 1), 'left'))).toBe(1);
    expect(estimateLengthM(lib, design, run('b', ep('sw1', 'p/2'), ep('pr1', 'f1/1', 1), 'right'))).toBe(1);
    expect(estimateLengthM(lib, design, run('c', ep('sw1', 'p/1'), ep('pl2', 'f1/1', 1), 'left'))).toBe(1.5);

    const topPduLen = estimateLengthM(lib, design, run('p1', ep('pdu1', 'bank-a-c13/1'), ep('sw1', ''), 'left'));
    const botPduLen = estimateLengthM(lib, design, run('p2', ep('pdu1', 'bank-c-c19/7'), ep('sw1', ''), 'left'));
    expect(topPduLen).toBe(1.5);
    expect(botPduLen).toBeGreaterThan(topPduLen!);
  });
});
