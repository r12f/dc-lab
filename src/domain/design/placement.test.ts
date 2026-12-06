import { describe, expect, it } from 'vitest';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { traitsOf } from '../device/categories';
import type { DeviceDefinition } from '../device/types';
import type { SideSlot } from '../rack/side-elements';
import { reconcileDesignPorts, toggleCrossRack } from './cross-rack';
import { designIssues } from './issues';
import { computeRackMetrics } from './metrics';
import {
  defaultMount,
  duplicatePlacement,
  expandPlacements,
  firstFreePosition,
  fitsRackUnits,
  isUnmountedPlacement,
  newPlacement,
  nextLabel,
  placementProblem,
  recoveryMount,
  spanOf,
} from './placement';
import type { Placement } from './types';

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

describe('repeatable placements expansion, labeling, and cross-rack reconciliation', () => {
  it('stacks repeated instances with sequential labels and prunes removed copies when repeat shrinks', () => {
    const frame = rackFrame({ id: 'net-42ru', units: 42 });
    const srv = device({
      id: 'rep-srv',
      category: 'server',
      repeatable: true,
      height: { units: 2, system: 'RU' },
      ports: [portGroup({ id: 'p1', label: 'NIC', formFactor: 'QSFP112', count: 2, speedGbps: 400, lanes: 4 })],
    });
    const lib = library({ devices: [srv], racks: [frame] });

    const srvPlacement = {
      ...newPlacement('pl-srv', srv.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
      repeat: 4,
    };
    const design = rackDesign({
      id: 'compute-rack',
      name: 'Compute Rack',
      templateId: frame.id,
      placements: [srvPlacement],
    });

    const expanded = expandPlacements(lib, design);
    expect(
      expanded.map((p) => ({ id: p.id, label: p.label, pos: p.mount.kind === 'rack' ? p.mount.position : -1 })),
    ).toEqual([
      { id: 'pl-srv', label: 'SRV1', pos: 1 },
      { id: 'pl-srv@2', label: 'SRV2', pos: 3 },
      { id: 'pl-srv@3', label: 'SRV3', pos: 5 },
      { id: 'pl-srv@4', label: 'SRV4', pos: 7 },
    ]);
    expect(nextLabel(design, 'SRV')).toBe('SRV5');

    const marked = toggleCrossRack(
      design,
      expanded.flatMap((inst) => [
        { placementId: inst.id, portRef: 'p1/1' },
        { placementId: inst.id, portRef: 'p1/2' },
      ]),
      lib,
    );
    expect(marked.error).toBeUndefined();

    const shrunk = reconcileDesignPorts(lib, {
      ...design,
      crossRack: marked.crossRack,
      placements: [{ ...srvPlacement, repeat: 2 }],
    });
    expect(shrunk.crossRack?.map((e) => e.placementId)).toEqual(['pl-srv', 'pl-srv', 'pl-srv@2', 'pl-srv@2']);
  });
});

describe('rack placement', () => {
  const sw2u = device({ id: 'sw-2u', height: { units: 2, system: 'RU' }, depthMm: 700 });
  const sw1u = device({ id: 'sw-1u', height: { units: 1, system: 'RU' } });
  const srv8u = device({ id: 'srv-8u', category: 'server', height: { units: 8, system: 'RU' } });
  const pdu0u = device({ id: 'pdu-0u', category: 'pdu', height: { units: 0, system: 'RU' } });
  const ouShelf = device({ id: 'ps-ou', category: 'power-shelf', height: { units: 1, system: 'OU' } });
  const filler = device({ id: 'filler-1u', category: 'blanking-panel', height: { units: 1, system: 'RU' } });
  const lib = library({ devices: [sw2u, sw1u, srv8u, pdu0u, ouShelf, filler] });

  it('detects unit overlaps, out-of-bounds slots, and finds the next free unit', () => {
    const d = rackDesign({
      id: 'd',
      templateId: 'network-42ru-600-sidepods',
      placements: [newPlacement('p1', sw2u.id, 'SW1', { kind: 'rack', position: 1, face: 'front' })],
    });
    expect(placementProblem(lib, d, sw2u, { kind: 'rack', position: 2, face: 'rear' })).toMatch(/Overlaps/);
    expect(firstFreePosition(lib, d, sw2u)).toBe(3);
    expect(placementProblem(lib, d, sw2u, { kind: 'rack', position: 42, face: 'front' })).toMatch(/Does not fit/);
  });

  it('defaults zero-U PDUs to a free side slot and rejects incompatible, occupied, or missing side slots', () => {
    const d = rackDesign({
      id: 'd',
      templateId: 'network-42ru-600-sidepods',
      placements: [newPlacement('p2', pdu0u.id, 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 })],
    });
    expect(defaultMount(lib, d, pdu0u)).toEqual({ kind: 'side', elementId: 'pdu-bay-r', slot: 1 });
    expect(placementProblem(lib, d, sw2u, { kind: 'side', elementId: 'pdu-bay-l', slot: 1 })).toMatch(/does not accept/);
    expect(placementProblem(lib, d, sw2u, { kind: 'side', elementId: 'sidepod-r', slot: 1 })).toBeUndefined();
    expect(placementProblem(lib, d, pdu0u, { kind: 'side', elementId: 'pdu-bay-l', slot: 1 })).toMatch(/occupied/);
    expect(placementProblem(lib, d, sw2u, { kind: 'side', elementId: 'sidepod-r', slot: 2 })).toMatch(/no slot/);

    const cmRack = rackFrame({
      id: 'rack-cm',
      units: 42,
      sideElements: [
        {
          id: 'cm',
          name: 'Cable manager',
          side: 'right',
          widthMm: 150,
          depthMm: 1000,
          slots: [],
          weightKg: 0,
          accepts: [],
          faces: 'front',
        },
      ],
    });
    const cmLib = library({ devices: [sw2u], racks: [cmRack] });
    const cmDesign = rackDesign({ id: 'd-cm', templateId: cmRack.id });
    expect(placementProblem(cmLib, cmDesign, sw2u, { kind: 'side', elementId: 'cm', slot: 1 })).toMatch(
      /does not accept|no slot/,
    );
  });

  it('enforces RU and OU compatibility while allowing size-adjustable fillers in both unit systems', () => {
    const ruRack = lib.racks.get('network-42ru-600')!;
    const ouRack = lib.racks.get('orv3-44ou')!;
    expect(fitsRackUnits(sw1u, ruRack)).toBe(true);
    expect(fitsRackUnits(ouShelf, ruRack)).toBe(false);
    expect(fitsRackUnits(ouShelf, ouRack)).toBe(true);
    expect(fitsRackUnits(sw1u, ouRack)).toBe(false);
    expect(fitsRackUnits(filler, ouRack)).toBe(true);

    const d = rackDesign({ id: 'd', templateId: ruRack.id });
    expect(placementProblem(lib, d, ouShelf, { kind: 'rack', position: 1, face: 'front' })).toBe(
      'OU device does not fit a RU rack',
    );
  });

  it('computes single-unit spans for fillers and checks top-of-rack bounds for multi-U servers', () => {
    const ruRack = lib.racks.get('network-42ru-600')!;
    expect(spanOf(filler, ruRack, { kind: 'rack', position: 5, face: 'front' })).toMatchObject({ bottom: 5, top: 5 });

    const withFiller = rackDesign({
      id: 'd',
      templateId: ruRack.id,
      placements: [newPlacement('b', filler.id, 'BP1', { kind: 'rack', position: 5, face: 'front' })],
    });
    expect(computeRackMetrics(lib, withFiller).usedUnits).toBe(1);

    const empty = rackDesign({ id: 'e', templateId: ruRack.id });
    expect(placementProblem(lib, empty, srv8u, { kind: 'rack', position: 35, face: 'front' })).toBeUndefined();
    expect(placementProblem(lib, empty, srv8u, { kind: 'rack', position: 36, face: 'front' })).toMatch(/Does not fit/);
  });

  it('duplicates a placement above the source with deep-cloned settings and falls back to the nearest free unit', () => {
    const d = rackDesign({
      id: 'd',
      templateId: 'network-42ru-600',
      placements: [
        {
          ...newPlacement('a', sw2u.id, 'SW1', { kind: 'rack', position: 10, face: 'front' }),
          breakoutProfileId: 'x',
          groupSettings: { data: { mode: '2x400G' } },
        },
      ],
    });
    const copy = duplicatePlacement(lib, d, 'a', 'b')!;
    expect(copy).toMatchObject({
      id: 'b',
      label: 'SW2',
      deviceId: sw2u.id,
      breakoutProfileId: 'x',
      groupSettings: { data: { mode: '2x400G' } },
      mount: { kind: 'rack', position: 12, face: 'front' },
    });
    copy.groupSettings.data!.mode = '1x800G';
    expect(d.placements[0]!.groupSettings.data!.mode).toBe('2x400G');

    const top = lib.racks.get('network-42ru-600')!.units;
    const topRack = rackDesign({
      id: 'full',
      templateId: 'network-42ru-600',
      placements: [newPlacement('a', sw1u.id, 'MS1', { kind: 'rack', position: top, face: 'front' })],
    });
    expect(duplicatePlacement(lib, topRack, 'a', 'b')?.mount).toMatchObject({ position: top - 1 });
    for (let i = 1; i < top; i++) {
      topRack.placements.push(newPlacement(`f${i}`, sw1u.id, `X${i}`, { kind: 'rack', position: i, face: 'front' }));
    }
    expect(duplicatePlacement(lib, topRack, 'a', 'b')).toBeUndefined();
  });
});
