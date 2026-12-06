import { describe, expect, it } from 'vitest';
import { device, library, rackDesign, rackFrame } from '../../test/builders';
import type { DeviceDefinition } from '../device/types';
import { designIssues } from './issues';
import { computeRackMetrics } from './metrics';
import { defaultMount, isUnmountedPlacement, newPlacement, placementProblem, recoveryMount } from './placement';
import type { Placement } from './types';
import { traitsOf } from '../device/categories';
import type { SideSlot } from '../rack/side-elements';

const rackPlacement = (id: string, deviceId: string, label: string, position: number, repeat?: number): Placement => ({
  ...newPlacement(id, deviceId, label, { kind: 'rack', position, face: 'front' }),
  ...(repeat ? { repeat } : {}),
});

describe('placementProblem validation', () => {
  it('flags room-level facility PDUs and 0U non-allowsZeroU devices mounted in rails or sidepods', () => {
    const frame = rackFrame({
      id: 'rack-sidepods',
      units: 48,
      sideElements: [
        {
          id: 'sidepod-l',
          name: 'Left Sidepod',
          side: 'left',
          widthMm: 300,
          depthMm: 1000,
          slots: [{ position: 1, units: 48 }],
          weightKg: 40,
          faces: 'both',
        },
      ],
    });
    const roomPdu = device({ id: 'room-pdu', category: 'dc-pdu', height: { units: 0 } });
    const zeroUSwitch: DeviceDefinition = {
      ...device({ id: 'zero-u-switch', category: 'switch', height: { units: 1 } }),
      height: { units: 0, system: 'RU' },
    };
    const lib = library({ devices: [roomPdu, zeroUSwitch], racks: [frame] });

    const design = rackDesign({
      id: 'd1',
      templateId: frame.id,
      placements: [newPlacement('p1', roomPdu.id, 'SW1', { kind: 'rack', position: 1, face: 'front' })],
    });

    expect(placementProblem(lib, design, roomPdu, design.placements[0]!.mount, 'p1')).toMatch(
      /PDU \(room-level\).*room-level/i,
    );
    expect(placementProblem(lib, design, roomPdu, { kind: 'side', elementId: 'sidepod-l', slot: 1 })).toMatch(
      /PDU \(room-level\).*room-level/i,
    );

    const metrics = computeRackMetrics(lib, design);
    expect(metrics.warnings.some((w) => w.startsWith('SW1:') && /room-level/i.test(w))).toBe(true);
    const issues = designIssues(lib, design);
    expect(issues.count).toBe(1);
    expect(issues.placements.get('p1')?.[0]).toMatch(/room-level/i);

    expect(placementProblem(lib, design, zeroUSwitch, { kind: 'side', elementId: 'sidepod-l', slot: 1 })).toBe(
      'Switch height must be at least 1 RU',
    );
  });

  it('rejects 0U PDUs in the rack body, accepts PDU bays, and returns undefined when side slots are full or absent', () => {
    const frameWithBays = rackFrame({
      id: 'rack-bays',
      units: 42,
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
          id: 'pdu-bay-r',
          name: 'PDU Bay R',
          side: 'right',
          widthMm: 100,
          depthMm: 1000,
          slots: [{ position: 1, units: 42 }],
          weightKg: 5,
          accepts: ['pdu'],
          faces: 'rear',
          inside: true,
        },
      ],
    });
    const bareFrame = rackFrame({ id: 'rack-bare', units: 48, sideElements: [] });
    const vPdu = device({ id: 'pdu-v', category: 'pdu', height: { units: 0 } });
    const lib = library({ devices: [vPdu], racks: [frameWithBays, bareFrame] });

    const design = rackDesign({ id: 'd', templateId: frameWithBays.id });
    expect(placementProblem(lib, design, vPdu, { kind: 'rack', position: 1, face: 'front' })).toMatch(/side element/);
    expect(placementProblem(lib, design, vPdu, { kind: 'side', elementId: 'pdu-bay-l', slot: 1 })).toBeUndefined();
    expect(defaultMount(lib, design, vPdu)).toEqual({ kind: 'side', elementId: 'pdu-bay-l', slot: 1 });

    design.placements.push(
      newPlacement('l', vPdu.id, 'L', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
      newPlacement('r', vPdu.id, 'R', { kind: 'side', elementId: 'pdu-bay-r', slot: 1 }),
    );
    expect(defaultMount(lib, design, vPdu)).toBeUndefined();
    expect(defaultMount(lib, rackDesign({ id: 'm', templateId: bareFrame.id }), vPdu)).toBeUndefined();
  });

  it('checks filler and repeatable placement spans across RU and OU racks and rejects overlaps when growing', () => {
    const ruFrame = rackFrame({ id: 'rack-ru', units: 42, unitSystem: 'RU' });
    const ouFrame = rackFrame({ id: 'rack-ou', units: 44, unitSystem: 'OU' });
    const sw = device({ id: 'sw', category: 'switch', height: { units: 1 } });
    const blanking = device({ id: 'blanking', category: 'blanking-panel', height: { units: 1 }, weightKg: 0.5 });
    const stiffener = device({ id: 'stiffener', category: 'stiffener', height: { units: 1 } });
    const reserved = device({ id: 'reserved', category: 'reserved', height: { units: 1 } });
    const lib = library({ devices: [sw, blanking, stiffener, reserved], racks: [ruFrame, ouFrame] });

    const d1 = rackDesign({
      id: 'd1',
      templateId: ruFrame.id,
      placements: [rackPlacement('b', blanking.id, 'BP1', 1, 3)],
    });
    expect(placementProblem(lib, d1, sw, { kind: 'rack', position: 3, face: 'front' })).toMatch(/Overlaps BP1/);
    expect(placementProblem(lib, d1, sw, { kind: 'rack', position: 4, face: 'front' })).toBeUndefined();

    const ouDesign = rackDesign({ id: 'o', templateId: ouFrame.id });
    expect(placementProblem(lib, ouDesign, stiffener, { kind: 'rack', position: 1, face: 'front' })).toBeUndefined();

    const d2 = rackDesign({
      id: 'd2',
      templateId: ruFrame.id,
      placements: [rackPlacement('b', blanking.id, 'BP1', 1), rackPlacement('s', sw.id, 'SW1', 3)],
    });
    expect(placementProblem(lib, d2, blanking, d2.placements[0]!.mount, 'b', 2)).toBeUndefined();
    expect(placementProblem(lib, d2, blanking, d2.placements[0]!.mount, 'b', 3)).toMatch(/Overlaps SW1/);

    const d3 = rackDesign({
      id: 'd3',
      templateId: ruFrame.id,
      placements: [rackPlacement('r', reserved.id, 'RSV1', 10, 4)],
    });
    expect(placementProblem(lib, d3, sw, { kind: 'rack', position: 13, face: 'front' })).toBeTruthy();
  });

  it('mounts sidepod patch panels only in side slots that are free and tall enough', () => {
    expect(traitsOf('sidepod-patch-panel')).toMatchObject({
      label: 'Sidepod Patch Panel',
      labelPrefix: 'SPP',
      allowsZeroU: false,
      sideOnly: true,
    });
    const twoUnitSlots: SideSlot[] = Array.from({ length: 24 }, (_, i) => ({ position: 47 - 2 * i, units: 2 }));
    const rack = rackFrame({
      id: 'rack-48-pods',
      units: 48,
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
      ],
    });
    const panel = device({ id: 'spp-2ru', category: 'sidepod-patch-panel', height: { units: 2 } });
    const vPdu = device({ id: 'pdu-v', category: 'pdu', height: { units: 0 } });
    const lib = library({ devices: [panel, vPdu], racks: [rack] });

    const d = rackDesign({
      id: 'd',
      templateId: rack.id,
      placements: [newPlacement('pl1', panel.id, 'SPP1', { kind: 'side', elementId: 'sidepod-l', slot: 7 })],
    });
    expect(placementProblem(lib, d, panel, { kind: 'rack', position: 10, face: 'front' })).toMatch(
      /mounts only in a side element slot/,
    );
    const onRails = rackDesign({
      id: 'r',
      templateId: rack.id,
      placements: [newPlacement('x', panel.id, 'SPP9', { kind: 'rack', position: 10, face: 'front' })],
    });
    expect(isUnmountedPlacement(lib, onRails, onRails.placements[0]!)).toBe(true);
    expect(recoveryMount(lib, onRails, onRails.placements[0]!)).toEqual({
      kind: 'side',
      elementId: 'sidepod-l',
      slot: 1,
    });
    expect(placementProblem(lib, d, panel, { kind: 'side', elementId: 'sidepod-l', slot: 8 })).toBeUndefined();
    expect(placementProblem(lib, d, panel, { kind: 'side', elementId: 'sidepod-l', slot: 7 })).toBe('Side slot occupied');

    const shortRack = {
      ...rack,
      id: 'short',
      sideElements: rack.sideElements.map((e) =>
        e.id === 'sidepod-l' ? { ...e, slots: [{ position: 48, units: 1 }, { position: 45, units: 2 }] } : e,
      ),
    };
    const l2 = library({ devices: [panel, vPdu], racks: [shortRack] });
    const empty = rackDesign({ id: 'e', templateId: shortRack.id });
    expect(placementProblem(l2, empty, panel, { kind: 'side', elementId: 'sidepod-l', slot: 1 })).toBe(
      'Too tall for Sidepod L slot 1 (1RU)',
    );
    expect(defaultMount(l2, empty, panel)).toEqual({ kind: 'side', elementId: 'sidepod-l', slot: 2 });
    expect(placementProblem(l2, empty, vPdu, { kind: 'side', elementId: 'pdu-bay-l', slot: 1 })).toBeUndefined();
  });
});
