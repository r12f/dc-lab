import { describe, expect, it } from 'vitest';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { reconcileDesignPorts, toggleCrossRack } from './cross-rack';
import { computeRackMetrics } from './metrics';
import {
  defaultMount,
  duplicatePlacement,
  expandPlacements,
  firstFreePosition,
  fitsRackUnits,
  newPlacement,
  nextLabel,
  placementProblem,
  spanOf,
} from './placement';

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
    expect(placementProblem(lib, d, pdu0u, { kind: 'side', elementId: 'pdu-bay-l', slot: 1 })).toMatch(/occupied/);
    expect(placementProblem(lib, d, sw2u, { kind: 'side', elementId: 'sidepod-r', slot: 2 })).toMatch(/no slot/);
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
