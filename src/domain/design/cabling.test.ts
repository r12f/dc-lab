import { describe, expect, it } from 'vitest';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import type { SideSlot } from '../rack/side-elements';
import { cableRunEndOrientation, compatibleCableAssemblies, compatibleWiredLegsByPort, effectiveLengthM, estimateLengthM, isCompatibleCableRun } from './cabling';
import { newPlacement } from './placement';
import type { CableEndpoint, CableRun, RackDesign } from './types';
import { buildRackBom } from '../bom/rack-bom';
import { buildRackBomTree, treeLines } from '../bom/rack-bom-tree';
import type { ItemVariant } from '../items/types';
import { newLayout } from '../layout/factory';
import { addRowAfter } from '../layout/insert';
import { buildDcBom, computeDcMetrics } from '../layout/metrics';
import { traceTopology } from '../layout/topo-trace';
import { newCable } from '../optics/factory';
import type { CableMedia } from '../optics/types';
import { cableIssues } from './connectors';
import { reconcileDesignPorts, toggleCrossRack } from './cross-rack';
import { designIssues, rackDesignCableWarnings } from './issues';
import { computeRackMetrics } from './metrics';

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

describe('in-rack cabling lengths', () => {
  const sw = device({
    id: 'sw-400',
    ports: [portGroup({ id: 'qsfpdd', formFactor: 'QSFP-DD', count: 8, speedGbps: 400, lanes: 8 })],
  });
  const mgmt = device({
    id: 'sw-mgmt',
    ports: [portGroup({ id: 'rj45', formFactor: 'RJ45', count: 8, speedGbps: 1, lanes: 1 })],
    psus: { count: 2, inlet: 'C14', ratedW: 300 },
  });
  const pdu0u = device({
    id: 'pdu-0u',
    category: 'pdu',
    height: { units: 0 },
    ports: [
      portGroup({ id: 'bank-a', role: 'outlet', formFactor: 'C13', count: 12, bank: 'A', phase: 'L1', breakerA: 20 }),
      portGroup({ id: 'bank-b', role: 'outlet', formFactor: 'C13', count: 12, bank: 'B', phase: 'L2', breakerA: 20 }),
    ],
  });
  const lib = library({ devices: [sw, mgmt, pdu0u] });

  it('estimates rack-to-rack and side-mounted lengths and honors manual length overrides in BOM', () => {
    const d = rackDesign({
      id: 'd',
      templateId: 'network-42ru-600-sidepods',
      placements: [
        { ...newPlacement('a', sw.id, 'A', { kind: 'rack', position: 1, face: 'front' }), groupSettings: { qsfpdd: { reach: 'FR4' } } },
        { ...newPlacement('b', sw.id, 'B', { kind: 'rack', position: 21, face: 'front' }), groupSettings: { qsfpdd: { reach: 'FR4' } } },
        newPlacement('s', mgmt.id, 'S', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
      ],
    });
    const run = (from: string, to: string, route: 'left' | 'right'): CableRun => ({
      id: 'c',
      from: [{ placementId: from, portRef: '' }],
      to: [{ placementId: to, portRef: '' }],
      route,
      mediaId: 'lc-smf',
      quantity: 2,
    });

    expect(estimateLengthM(lib, d, run('a', 'b', 'left'))).toBe(2);
    const near = estimateLengthM(lib, d, run('s', 'a', 'left'))!;
    const far = estimateLengthM(lib, d, run('s', 'a', 'right'))!;
    expect(far - near).toBeGreaterThanOrEqual(0.5);

    expect(effectiveLengthM(lib, d, { ...run('a', 'b', 'left'), lengthM: 5 })).toBe(5);
    const bom = buildRackBom(lib, { ...d, cables: [run('a', 'b', 'left')] });
    const line = bom.find((l) => l.kind === 'cable')!;
    expect(line.item).toBe('LC to LC SMF duplex patch (2F) 2 m');
    expect(line.qty).toBe(2);
    expect(line.lengthM).toBe(4);
  });

  it('uses outlet height on a vertical 0U PDU strip so a top outlet is shorter to a top device than a bottom outlet', () => {
    const rack = lib.racks.get('network-48ru-600')!;
    const bay = rack.sideElements.find((e) => e.accepts?.includes('pdu'))!;
    const d = rackDesign({
      id: 'd-pdu',
      templateId: rack.id,
      placements: [
        newPlacement('pdu', pdu0u.id, 'PDU1', { kind: 'side', elementId: bay.id, slot: 1 }),
        newPlacement('sw', mgmt.id, 'MS1', { kind: 'rack', position: rack.units, face: 'rear' }),
      ],
    });
    const len = (portRef: string) =>
      estimateLengthM(lib, d, { route: bay.side, from: [{ placementId: 'pdu', portRef }], to: [{ placementId: 'sw', portRef: 'psu/1' }] })!;
    expect(len('bank-a/1')).toBeLessThan(len('bank-b/12'));
  });
});

describe('in-rack cable compatibility filtering', () => {
  const acmeAec: CableMedia = {
    ...newCable('vendora-800g-osfp-aec'),
    name: 'VendorA 800G OSFP AEC',
    type: 'aec',
    speedGbps: 800,
    powerWPerEnd: 10,
    ends: { a: { count: 1, connector: 'OSFP' }, b: { count: 1, connector: 'OSFP' } },
  };
  const aec400: CableMedia = { ...acmeAec, id: 'vendora-400g-osfp-aec', name: 'VendorA 400G OSFP AEC', speedGbps: 400 };
  const maleMpo16Patch: CableMedia = {
    ...newCable('mpo16m-mpo16m-smf'),
    name: 'MPO-16M to MPO-16M SMF patch',
    type: 'fiber-sm',
    fiberCount: 16,
    ends: {
      a: { count: 1, connector: 'MPO-16', fibers: 16, gender: 'male' },
      b: { count: 1, connector: 'MPO-16', fibers: 16, gender: 'male' },
    },
  };
  const swOsfp = device({
    id: 'sw-osfp',
    power: { typicalW: 1600, maxW: 2800 },
    ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 12, speedGbps: 800, lanes: 8 })],
  });
  const mpo8Housing = device({
    id: 'fh-mpo8',
    category: 'patch-panel',
    ports: [
      portGroup({
        id: 'fc1',
        formFactor: 'MPO-8',
        count: 12,
        speedGbps: 0,
        lanes: 8,
        cableGender: 'female',
        passThrough: { rearId: 'rc1', rearLabel: 'RC1', rearCableGender: 'male' },
      }),
    ],
  });
  const lib = library({ devices: [swOsfp, mpo8Housing], cableMedia: [acmeAec, aec400, maleMpo16Patch] });

  it('excludes incompatible runs across fault kinds, preserves port-attached counts, and blocks pass-through activation', () => {
    const withPortAttached = rackDesign({
      id: 'pa-rack',
      templateId: 'network-48ru-600',
      placements: [
        { ...newPlacement('sw1', swOsfp.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }), groupSettings: { osfp: { reach: 'DR8', cableId: 'mpo16-smf' } } },
        { ...newPlacement('sw2', swOsfp.id, 'SW2', { kind: 'rack', position: 3, face: 'front' }), groupSettings: { osfp: { reach: 'DR8', cableId: 'mpo16-smf' } } },
      ],
      cables: [
        {
          id: 'stale-aec',
          mediaId: acmeAec.id,
          from: [{ placementId: 'sw2', portRef: 'osfp/1', connector: 1 }],
          to: [{ placementId: 'sw1', portRef: 'osfp/1', connector: 1 }],
          route: 'left',
          quantity: 1,
        },
      ],
    });
    const paBom = buildRackBom(lib, withPortAttached);
    expect(paBom.find((l) => l.key === 'portcable:mpo16-smf')?.qty).toBe(24);
    expect(paBom.some((l) => l.itemTypeId === acmeAec.id)).toBe(false);

    const mixed: RackDesign = rackDesign({
      id: 'mix-rack',
      templateId: 'network-48ru-600',
      placements: [
        {
          ...newPlacement('sw1', swOsfp.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
          portSettings: {
            'osfp/1': { reach: 'DR8' },
            'osfp/2': { reach: 'AEC' },
            'osfp/3': { reach: 'AEC' },
            'osfp/4': { reach: 'AEC' },
            'osfp/5': { reach: 'DR8' },
            'osfp/6': { reach: 'DR8' },
            'osfp/7': { reach: 'DR8' },
            'osfp/8': { reach: 'AEC' },
            'osfp/9': { reach: 'AEC' },
          },
        },
        {
          ...newPlacement('sw2', swOsfp.id, 'SW2', { kind: 'rack', position: 3, face: 'front' }),
          portSettings: {
            'osfp/1': { reach: 'DR8' },
            'osfp/2': { reach: 'AEC' },
            'osfp/3': { reach: 'DR8' },
            'osfp/4': { reach: 'AEC' },
            'osfp/5': { reach: 'DR8' },
            'osfp/6': { reach: 'DR8' },
            'osfp/7': { reach: 'DR8' },
            'osfp/8': { reach: 'AEC' },
          },
        },
      ],
      cables: [
        { id: 'bad-both', mediaId: acmeAec.id, from: [{ placementId: 'sw1', portRef: 'osfp/1', connector: 1 }], to: [{ placementId: 'sw2', portRef: 'osfp/1', connector: 1 }], route: 'left', quantity: 1 },
        { id: 'ok-aec', mediaId: acmeAec.id, from: [{ placementId: 'sw1', portRef: 'osfp/2' }], to: [{ placementId: 'sw2', portRef: 'osfp/2' }], route: 'left', quantity: 1 },
        { id: 'bad-one-end', mediaId: acmeAec.id, from: [{ placementId: 'sw1', portRef: 'osfp/3' }], to: [{ placementId: 'sw2', portRef: 'osfp/3', connector: 1 }], route: 'left', quantity: 1 },
        { id: 'bad-speed', mediaId: aec400.id, from: [{ placementId: 'sw1', portRef: 'osfp/4' }], to: [{ placementId: 'sw2', portRef: 'osfp/4' }], route: 'left', quantity: 1 },
        { id: 'bad-fiber', mediaId: 'mpo16-mmf', from: [{ placementId: 'sw1', portRef: 'osfp/5', connector: 1 }], to: [{ placementId: 'sw2', portRef: 'osfp/5', connector: 1 }], route: 'left', quantity: 1 },
        { id: 'bad-gender', mediaId: maleMpo16Patch.id, from: [{ placementId: 'sw1', portRef: 'osfp/6', connector: 1 }], to: [{ placementId: 'sw2', portRef: 'osfp/6', connector: 1 }], route: 'left', quantity: 1 },
        { id: 'bad-leg', mediaId: 'mpo16-smf', from: [{ placementId: 'sw1', portRef: 'osfp/7', connector: 2 }], to: [{ placementId: 'sw2', portRef: 'osfp/7', connector: 1 }], route: 'left', quantity: 1 },
        { id: 'bad-count', mediaId: acmeAec.id, from: [{ placementId: 'sw1', portRef: 'osfp/8' }, { placementId: 'sw1', portRef: 'osfp/9' }], to: [{ placementId: 'sw2', portRef: 'osfp/8' }], route: 'left', quantity: 1 },
        { id: 'bad-unknown', mediaId: 'deleted-cable-id', from: [{ placementId: 'sw1', portRef: 'osfp/10' }], to: [{ placementId: 'sw2', portRef: 'osfp/10' }], route: 'left', quantity: 1 },
      ],
    });

    expect(mixed.cables.filter((c) => isCompatibleCableRun(lib, mixed, c)).map((c) => c.id)).toEqual(['ok-aec']);
    const mixedMetrics = computeRackMetrics(lib, mixed);
    expect(mixedMetrics.typicalW).toBe(3220);
    expect(mixedMetrics.maxW).toBe(5620);
    expect(buildRackBom(lib, mixed).filter((l) => l.kind === 'cable')).toMatchObject([{ itemTypeId: acmeAec.id, qty: 1, unitW: 20 }]);

    const row = addRowAfter(newLayout('mix-hall', 'Mixed Hall'));
    const mixLayout = { ...row.layout, assignments: [{ id: 'r1', rowId: row.id!, startTile: 0, designId: mixed.id, label: 'Row1-01' }] };
    expect(traceTopology(lib, (id) => (id === mixed.id ? mixed : undefined), mixLayout, { assignmentId: 'r1' }).links).toEqual([
      { kind: 'cable', mediaId: acmeAec.id, cable: 'r1/ok-aec', a: 'r1#sw1#osfp/2', b: 'r1#sw2#osfp/2' },
    ]);

    const fhDesign = rackDesign({
      id: 'fh-rack',
      templateId: 'network-48ru-600',
      placements: [
        newPlacement('sw1', swOsfp.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('pp1', mpo8Housing.id, 'PP1', { kind: 'rack', position: 40, face: 'front' }),
      ],
      cables: [
        { id: 'bad-fh', mediaId: 'mpo8-smf', from: [{ placementId: 'sw1', portRef: 'osfp/1' }], to: [{ placementId: 'pp1', portRef: 'fc1/1' }], route: 'left', quantity: 1 },
      ],
    });
    const fhLayout = { ...row.layout, assignments: [{ id: 'r-fh', rowId: row.id!, startTile: 0, designId: fhDesign.id, label: 'Row1-01' }] };
    expect(traceTopology(lib, (id) => (id === fhDesign.id ? fhDesign : undefined), fhLayout, { assignmentId: 'r-fh' }).links).toEqual([]);
  });
});

describe('pass-through Port: any allocation', () => {
  const srv = device({
    id: 'srv-4x800',
    category: 'server',
    height: { units: 4 },
    ports: [portGroup({ id: 'be', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8, face: 'rear' })],
  });
  const swOsfp = device({
    id: 'sw-osfp',
    ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 12, speedGbps: 800, lanes: 8 })],
  });
  const swMgmt = device({
    id: 'sw-mgmt',
    ports: [portGroup({ id: 'copper', formFactor: 'RJ45', count: 8, speedGbps: 1, lanes: 1 })],
  });
  const mpo8Housing = device({
    id: 'fh-mpo8',
    category: 'patch-panel',
    height: { units: 2 },
    ports: [
      portGroup({
        id: 'fc1',
        formFactor: 'MPO-8',
        count: 12,
        speedGbps: 0,
        lanes: 8,
        cableGender: 'female',
        passThrough: { rearId: 'rc1', rearLabel: 'RC1', rearCableGender: 'male' },
      }),
      portGroup({
        id: 'fc2',
        formFactor: 'MPO-8',
        count: 12,
        speedGbps: 0,
        lanes: 8,
        cableGender: 'female',
        passThrough: { rearId: 'rc2', rearLabel: 'RC2', rearCableGender: 'male' },
      }),
    ],
  });
  const sameGenderMpoPanel = device({
    id: 'vendora-mpo12-coupler',
    category: 'patch-panel',
    ports: [
      portGroup({
        id: 'mpo',
        formFactor: 'MPO-12',
        count: 12,
        speedGbps: 0,
        lanes: 12,
        cableGender: 'female',
        passThrough: { rearId: 'mpo-r', rearLabel: 'MPO (rear)' },
      }),
    ],
  });
  const rj45Coupler = device({
    id: 'vendora-rj45-coupler',
    category: 'patch-panel',
    ports: [
      portGroup({
        id: 'rj45',
        formFactor: 'RJ45',
        count: 12,
        speedGbps: 0,
        lanes: 1,
        passThrough: { rearId: 'rj45-r', rearLabel: 'RJ45 (rear)' },
      }),
    ],
  });
  const stackedSidepod = device({
    id: 'vendora-stacked-spp',
    category: 'sidepod-patch-panel',
    height: { units: 2 },
    ports: [
      portGroup({
        id: 'mmc',
        formFactor: 'MMC-16',
        count: 4,
        connectorsPerPort: 6,
        connectorLayout: 'stacked-top-down',
        speedGbps: 0,
        lanes: 16,
        cableGender: 'male',
        passThrough: { rearId: 'mmc-r', rearLabel: 'MMC-16 (rear)', rearCableGender: 'female' },
      }),
    ],
  });
  const mmcHousing = device({
    id: 'fh-mmc',
    category: 'patch-panel',
    ports: [
      portGroup({
        id: 'fm1',
        formFactor: 'MMC-16',
        count: 4,
        connectorsPerPort: 4,
        speedGbps: 0,
        lanes: 16,
        cableGender: 'female',
      }),
    ],
  });
  const yCableMpo12: CableMedia = {
    ...newCable('vendora-mpo12-y'),
    name: 'VendorA MPO-12F 1x2 Y-cable',
    type: 'fiber-sm',
    fiberCount: 12,
    ends: {
      a: { count: 1, connector: 'MPO-12', gender: 'female', fibers: 12 },
      b: { count: 2, connector: 'MPO-12', gender: 'female', fibers: 12 },
    },
  };
  const lib = library({
    devices: [srv, swOsfp, swMgmt, mpo8Housing, sameGenderMpoPanel, rj45Coupler, stackedSidepod, mmcHousing],
    cableMedia: [yCableMpo12],
  });

  it('pairs opposite-gender non-initial cassettes and columns, opposite-face bound ports, spillover, stacked legs, and RJ45 couplers', () => {
    const housingRack = rackDesign({
      id: 'housing-rack',
      templateId: 'network-48ru-600',
      placements: [
        { ...newPlacement('srv1', srv.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }), groupSettings: { be: { reach: 'DR4' } } },
        { ...newPlacement('srv2', srv.id, 'SRV2', { kind: 'rack', position: 9, face: 'front' }), groupSettings: { be: { reach: 'DR4' } } },
        newPlacement('pp1', mpo8Housing.id, 'PP1', { kind: 'rack', position: 45, face: 'front' }),
      ],
      crossRack: [
        ...[7, 8, 9, 10].map((i) => ({ placementId: 'pp1', portRef: `rc1/${i}`, connector: 1 })),
        ...[1, 2, 3, 4].map((i) => ({ placementId: 'pp1', portRef: `rc2/${i}`, connector: 1 })),
      ],
      cables: [
        { id: 'c-srv1', mediaId: 'mpo8-smf', from: [{ placementId: 'srv1', portRef: '' }], to: [{ placementId: 'pp1', portRef: '' }], route: 'left', quantity: 4 },
        { id: 'c-srv2', mediaId: 'mpo8-smf', from: [{ placementId: 'pp1', portRef: '' }], to: [{ placementId: 'srv2', portRef: '' }], route: 'right', quantity: 4 },
      ],
    });
    const housingAsms = compatibleCableAssemblies(lib, housingRack);
    expect(housingAsms.filter((a) => a.runId === 'c-srv1').flatMap((a) => a.to.map((e) => e.portRef))).toEqual(['fc1/7', 'fc1/8', 'fc1/9', 'fc1/10']);
    expect(housingAsms.filter((a) => a.runId === 'c-srv2').flatMap((a) => a.from.map((e) => e.portRef))).toEqual(['fc2/1', 'fc2/2', 'fc2/3', 'fc2/4']);

    const inRackPatch = rackDesign({
      id: 'inrack-patch',
      templateId: 'network-48ru-600',
      placements: [
        { ...newPlacement('srv1', srv.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }), groupSettings: { be: { reach: 'DR4' } } },
        { ...newPlacement('srv2', srv.id, 'SRV2', { kind: 'rack', position: 9, face: 'front' }), groupSettings: { be: { reach: 'DR4' } } },
        { ...newPlacement('sw1', swOsfp.id, 'SW1', { kind: 'rack', position: 20, face: 'front' }), groupSettings: { osfp: { reach: 'DR4' } } },
        { ...newPlacement('pp1', sameGenderMpoPanel.id, 'PP1', { kind: 'rack', position: 42, face: 'front' }), groupSettings: { mpo: { cableId: 'mpo12-smf' } } },
      ],
      cables: [
        { id: 'u-srv1-4', mediaId: 'mpo12-smf', from: [{ placementId: 'srv1', portRef: '' }], to: [{ placementId: 'pp1', portRef: '' }], route: 'left', quantity: 4 },
        { id: 'u-srv2-2', mediaId: 'mpo12-smf', from: [{ placementId: 'srv2', portRef: '' }], to: [{ placementId: 'pp1', portRef: '' }], route: 'left', quantity: 2 },
        ...[1, 2, 3, 4].map((i) => ({
          id: `b-sw-${i}`,
          mediaId: 'mpo12-smf',
          from: [{ placementId: 'sw1', portRef: `osfp/${i}`, connector: 1 }],
          to: [{ placementId: 'pp1', portRef: `mpo/${i + 4}`, connector: 1 }],
          route: 'right' as const,
          quantity: 1,
        })),
      ],
    });
    expect(designIssues(lib, inRackPatch).count).toBe(0);
    const irpAsms = compatibleCableAssemblies(lib, inRackPatch);
    expect(irpAsms.filter((a) => a.runId === 'u-srv1-4').flatMap((a) => a.to.map((e) => e.portRef))).toEqual(['mpo-r/5', 'mpo-r/6', 'mpo-r/7', 'mpo-r/8']);
    expect(irpAsms.filter((a) => a.runId === 'u-srv2-2').flatMap((a) => a.to.map((e) => e.portRef))).toEqual(['mpo/1', 'mpo/2']);
    expect(compatibleWiredLegsByPort(lib, inRackPatch, 'pp1').get('mpo-r/5')).toBe(1);
    expect(compatibleWiredLegsByPort(lib, inRackPatch, 'pp1').get('mpo/1')).toBe(1);

    const singleSpill = rackDesign({
      id: 'spill-single',
      templateId: 'network-48ru-600',
      placements: [
        { ...newPlacement('sw1', swOsfp.id, 'SW1', { kind: 'rack', position: 20, face: 'front' }), groupSettings: { osfp: { reach: 'DR4' } } },
        newPlacement('pp1', sameGenderMpoPanel.id, 'PP1', { kind: 'rack', position: 42, face: 'front' }),
      ],
      crossRack: [1, 2, 3, 4].map((i) => ({ placementId: 'pp1', portRef: `mpo/${i}`, connector: 1 })),
      cables: [{ id: 'c-spill-6', mediaId: 'mpo12-smf', from: [{ placementId: 'sw1', portRef: '' }], to: [{ placementId: 'pp1', portRef: '' }], route: 'left', quantity: 6 }],
    });
    expect(compatibleCableAssemblies(lib, singleSpill).flatMap((a) => a.to.map((e) => e.portRef))).toEqual([
      'mpo-r/1', 'mpo-r/2', 'mpo-r/3', 'mpo-r/4', 'mpo/5', 'mpo/6',
    ]);

    const sidepodDesign = rackDesign({
      id: 'spp-rack',
      templateId: 'network-48ru-600-sidepods',
      placements: [
        newPlacement('spp1', stackedSidepod.id, 'SPP1', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
        newPlacement('fh1', mmcHousing.id, 'FH1', { kind: 'rack', position: 40, face: 'front' }),
      ],
      crossRack: [
        { placementId: 'spp1', portRef: 'mmc/2', connector: 3 },
        { placementId: 'spp1', portRef: 'mmc/2', connector: 4 },
      ],
      cables: [{ id: 'c-spp-2', mediaId: 'mmc-smf', from: [{ placementId: 'fh1', portRef: '' }], to: [{ placementId: 'spp1', portRef: '' }], route: 'left', quantity: 2 }],
    });
    expect(isCompatibleCableRun(lib, sidepodDesign, sidepodDesign.cables[0]!)).toBe(true);
    expect(compatibleCableAssemblies(lib, sidepodDesign).flatMap((a) => a.to)).toEqual([
      { placementId: 'spp1', portRef: 'mmc-r/2', connector: 3 },
      { placementId: 'spp1', portRef: 'mmc-r/2', connector: 4 },
    ]);

    const rj45Base = rackDesign({
      id: 'rj45-rack',
      templateId: 'network-42ru-600',
      placements: [
        newPlacement('sw1', swMgmt.id, 'SW1', { kind: 'rack', position: 20, face: 'front' }),
        newPlacement('pp1', rj45Coupler.id, 'PP1', { kind: 'rack', position: 42, face: 'front' }),
      ],
    });
    const rj45Design: RackDesign = {
      ...rj45Base,
      crossRack: toggleCrossRack(rj45Base, [{ placementId: 'pp1', portRef: 'rj45/3' }, { placementId: 'pp1', portRef: 'rj45/4' }], lib).crossRack,
      cables: [{ id: 'c-rj45-2', mediaId: 'cat6a', from: [{ placementId: 'sw1', portRef: '' }], to: [{ placementId: 'pp1', portRef: '' }], route: 'left', quantity: 2 }],
    };
    expect(compatibleCableAssemblies(lib, rj45Design).flatMap((a) => a.to)).toEqual([
      { placementId: 'pp1', portRef: 'rj45-r/3' },
      { placementId: 'pp1', portRef: 'rj45-r/4' },
    ]);
  });

  it('prevents same-run self-looping on loopback, Y-cable, and half-bound pass-through allocations', () => {
    const baseGuard = rackDesign({
      id: 'self-guard',
      templateId: 'network-42ru-600',
      placements: [
        { ...newPlacement('sw1', swOsfp.id, 'SW1', { kind: 'rack', position: 20, face: 'front' }), groupSettings: { osfp: { reach: 'DR4' } } },
        newPlacement('pp1', sameGenderMpoPanel.id, 'PP1', { kind: 'rack', position: 42, face: 'front' }),
      ],
    });

    const loopGuard: RackDesign = {
      ...baseGuard,
      cables: [{ id: 'loop-pp1', mediaId: 'mpo12-smf', from: [{ placementId: 'pp1', portRef: '' }], to: [{ placementId: 'pp1', portRef: '' }], route: 'left', quantity: 2 }],
    };
    expect(
      compatibleCableAssemblies(lib, loopGuard).map((a) => ({
        id: a.id,
        from: a.from.map((e) => e.portRef),
        to: a.to.map((e) => e.portRef),
      })),
    ).toEqual([
      { id: 'loop-pp1#1', from: ['mpo/1'], to: ['mpo/3'] },
      { id: 'loop-pp1#2', from: ['mpo/2'], to: ['mpo/4'] },
    ]);

    const yGuard: RackDesign = {
      ...baseGuard,
      cables: [
        {
          id: 'y-pp1',
          mediaId: yCableMpo12.id,
          from: [{ placementId: 'sw1', portRef: '' }],
          to: [{ placementId: 'pp1', portRef: '' }, { placementId: 'pp1', portRef: '' }],
          route: 'right',
          quantity: 1,
        },
      ],
    };
    expect(compatibleCableAssemblies(lib, yGuard).map((a) => ({ from: a.from.map((e) => e.portRef), to: a.to.map((e) => e.portRef) }))).toEqual([
      { from: ['osfp/1'], to: ['mpo/1', 'mpo/2'] },
    ]);

    const halfLoop: RackDesign = {
      ...baseGuard,
      cables: [
        { id: 'half-loop', mediaId: 'mpo12-smf', from: [{ placementId: 'pp1', portRef: 'mpo/1', connector: 1 }], to: [{ placementId: 'pp1', portRef: '' }], route: 'left', quantity: 1 },
      ],
    };
    expect(compatibleCableAssemblies(lib, halfLoop).map((a) => ({ from: a.from.map((e) => e.portRef), to: a.to.map((e) => e.portRef) }))).toEqual([
      { from: ['mpo/1'], to: ['mpo/2'] },
    ]);
  });
});

describe('reverse-oriented asymmetric and breakout in-rack cables', () => {
  const mmcPanel = device({
    id: 'pp-mmc',
    category: 'patch-panel',
    ports: [portGroup({ id: 'fm1', formFactor: 'MMC-16', count: 4, connectorsPerPort: 4, speedGbps: 0, lanes: 16, cableGender: 'male' })],
  });
  const mpo8Panel = device({
    id: 'pp-mpo8',
    category: 'patch-panel',
    ports: [portGroup({ id: 'fc1', formFactor: 'MPO-8', count: 8, speedGbps: 0, lanes: 8, cableGender: 'female' })],
  });
  const gpuTray = device({
    id: 'gpu-busbar',
    category: 'server',
    power: { typicalW: 2000, maxW: 3000 },
    psus: { count: 2, inlet: 'Busbar', ratedW: 2000 },
    ports: [portGroup({ id: 'fe', formFactor: 'QSFP56', count: 4, speedGbps: 200, lanes: 4 })],
  });
  const sw400 = device({
    id: 'sw-400',
    power: { typicalW: 500, maxW: 800 },
    psus: { count: 2, inlet: 'C14', ratedW: 1000 },
    ports: [portGroup({ id: 'qsfpdd', formFactor: 'QSFP-DD', count: 4, speedGbps: 400, lanes: 8, breakoutModes: ['1x400G', '2x200G'] })],
  });
  const sw800 = device({
    id: 'sw-800',
    ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8, breakoutModes: ['1x800G', '2x400G'] })],
  });
  const consoleSrv = device({
    id: 'con-srv',
    category: 'console-server',
    ports: [portGroup({ id: 'async', role: 'console', formFactor: '68-pin', count: 4, speedGbps: 0, lanes: 8 })],
  });
  const mgmtSw = device({
    id: 'mgmt-sw',
    ports: [portGroup({ id: 'rj45', formFactor: 'RJ45', count: 8, speedGbps: 1, lanes: 1 })],
  });
  const breakoutAec: CableMedia = {
    id: 'aec-400g-qsfpdd-2x200g',
    name: '400G QSFP-DD to 2x 200G QSFP56 breakout AEC',
    type: 'aec',
    speedGbps: 400,
    powerWPerEnd: 8,
    ends: { a: { count: 1, connector: 'QSFP-DD' }, b: { count: 2, connector: 'QSFP56' } },
    mapping: 'straight',
    maxLengthM: 7,
    color: '#0284c7',
  };
  const breakoutSku: ItemVariant = {
    id: 'aec-400g-2x200g-vendora',
    name: 'VendorA SKU-AEC400-2X200',
    target: 'cable',
    itemId: breakoutAec.id,
    vendor: 'VendorA',
    model: 'SKU-AEC400-2X200',
    specs: { typicalW: 10 },
    properties: {},
  };
  const lib = library({
    devices: [mmcPanel, mpo8Panel, gpuTray, sw400, sw800, consoleSrv, mgmtSw],
    cableMedia: [breakoutAec],
    variants: [breakoutSku],
  });

  it('keeps reverse-oriented asymmetric harnesses valid across Port: any, partial pin, and bound states and reserves bound ports first', () => {
    const baseRack = rackDesign({
      id: 'fiber-rack',
      templateId: 'network-42ru-600',
      placements: [
        newPlacement('pp1', mmcPanel.id, 'PP1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('pp2', mpo8Panel.id, 'PP2', { kind: 'rack', position: 2, face: 'front' }),
      ],
    });
    const states: CableRun[] = [
      { id: 'c1', mediaId: 'mmc16-to-mpo8-smf', from: [{ placementId: 'pp2', portRef: '' }], to: [{ placementId: 'pp1', portRef: '' }], route: 'left', quantity: 1 },
      { id: 'c1', mediaId: 'mmc16-to-mpo8-smf', from: [{ placementId: 'pp2', portRef: 'fc1/1', connector: 1 }], to: [{ placementId: 'pp1', portRef: '' }], route: 'left', quantity: 1 },
      { id: 'c1', mediaId: 'mmc16-to-mpo8-smf', from: [{ placementId: 'pp2', portRef: '' }], to: [{ placementId: 'pp1', portRef: 'fm1/1', connector: 1 }], route: 'left', quantity: 1 },
      { id: 'c1', mediaId: 'mmc16-to-mpo8-smf', from: [{ placementId: 'pp2', portRef: 'fc1/1', connector: 1 }], to: [{ placementId: 'pp1', portRef: 'fm1/1', connector: 1 }], route: 'left', quantity: 1 },
    ];
    const rowAdded = addRowAfter(newLayout('dc1', 'Hall 1'));
    const layout = { ...rowAdded.layout, assignments: [{ id: 'a1', rowId: rowAdded.id!, startTile: 0, designId: baseRack.id, label: 'Row1-01' }] };

    for (const run of states) {
      const design = reconcileDesignPorts(lib, { ...baseRack, cables: [run] });
      const activeRun = design.cables[0]!;
      expect(cableRunEndOrientation(lib, design, activeRun)).toEqual({ fromSide: 'b', toSide: 'a' });
      expect(isCompatibleCableRun(lib, design, activeRun)).toBe(true);
      expect(cableIssues(lib, design, activeRun)).toEqual([]);
      expect(designIssues(lib, design).count).toBe(0);
      expect(rackDesignCableWarnings(lib, design)).toEqual([]);

      expect(cableRunEndOrientation(lib, baseRack, activeRun)).toEqual({ fromSide: 'b', toSide: 'a' });
      expect(isCompatibleCableRun(lib, baseRack, activeRun)).toBe(true);
      expect(cableIssues(lib, baseRack, activeRun)).toEqual([]);

      expect(buildRackBom(lib, design).find((l) => l.itemTypeId === 'mmc16-to-mpo8-smf')).toMatchObject({ qty: 1 });
      const inRackGroup = buildRackBomTree(lib, design)!.children.find((n) => n.key === 'cables');
      expect(treeLines(inRackGroup).find((l) => l.itemTypeId === 'mmc16-to-mpo8-smf')).toMatchObject({ qty: 1 });

      const designs = (id: string) => (id === design.id ? design : undefined);
      expect(computeDcMetrics(lib, designs, layout).warnings).toEqual([]);
      expect(buildDcBom(lib, designs, layout).find((l) => l.itemTypeId === 'mmc16-to-mpo8-smf')).toMatchObject({ qty: 1 });
      const trace = traceTopology(
        lib,
        designs,
        layout,
        { assignmentId: 'a1', ports: [{ placementId: 'pp2', portRef: 'fc1/1' }] },
        { assignmentId: 'a1', ports: [{ placementId: 'pp1', portRef: 'fm1/1', connector: 1 }] },
      );
      expect(trace.links.some((l) => l.kind === 'cable' && l.mediaId === 'mmc16-to-mpo8-smf')).toBe(true);
    }

    const boundFirst: CableRun = {
      id: 'c-bound',
      mediaId: 'mmc16-to-mpo8-smf',
      from: [{ placementId: 'pp2', portRef: 'fc1/1', connector: 1 }],
      to: [{ placementId: 'pp1', portRef: 'fm1/1', connector: 1 }],
      route: 'left',
      quantity: 1,
    };
    const overAny: CableRun = {
      id: 'c-over',
      mediaId: 'mmc16-to-mpo8-smf',
      from: [{ placementId: 'pp2', portRef: '' }],
      to: [{ placementId: 'pp1', portRef: '' }],
      route: 'left',
      quantity: 8,
    };
    const withOver = { ...baseRack, cables: [boundFirst, overAny] };
    expect(isCompatibleCableRun(lib, withOver, boundFirst)).toBe(true);
    expect(isCompatibleCableRun(lib, withOver, overAny)).toBe(false);
    expect(cableIssues(lib, withOver, overAny)).toContain(
      'A PP2 needs 8 compatible in-rack port(s) for MMC-16M to MPO-8F SMF harness (8F, Type B), only 7 available (1 already connected)',
    );
  });

  it('splits busbar vs AC power and deducts port-attached cables on reverse breakout DAC/AEC, MPO->4xLC, and octal console runs', () => {
    const dacAecRack = rackDesign({
      id: 'pod',
      templateId: 'network-48ru-600',
      bomItems: { [breakoutAec.id]: breakoutSku.id },
      placements: [
        {
          ...newPlacement('gpu1', gpuTray.id, 'GPU1', { kind: 'rack', position: 1, face: 'front' }),
          portSettings: {
            'fe/1': { mode: '1x200G', reach: 'AEC', cableId: breakoutAec.id },
            'fe/2': { mode: '1x200G', reach: 'AEC', cableId: breakoutAec.id },
            'fe/3': { mode: '1x200G', reach: 'DAC', cableId: 'dac-400g-qsfpdd-2x200g' },
            'fe/4': { mode: '1x200G', reach: 'DAC', cableId: 'dac-400g-qsfpdd-2x200g' },
          },
        },
        {
          ...newPlacement('sw1', sw400.id, 'SW1', { kind: 'rack', position: 10, face: 'front' }),
          portSettings: {
            'qsfpdd/1': { mode: '2x200G', reach: 'AEC', cableId: breakoutAec.id },
            'qsfpdd/2': { mode: '2x200G', reach: 'DAC', cableId: 'dac-400g-qsfpdd-2x200g' },
          },
        },
      ],
      cables: [
        {
          id: 'c-aec-rev',
          mediaId: breakoutAec.id,
          itemId: breakoutSku.id,
          from: [{ placementId: 'gpu1', portRef: 'fe/1' }, { placementId: 'gpu1', portRef: 'fe/2' }],
          to: [{ placementId: 'sw1', portRef: 'qsfpdd/1' }],
          route: 'left',
          quantity: 1,
        },
        {
          id: 'c-dac-rev',
          mediaId: 'dac-400g-qsfpdd-2x200g',
          from: [{ placementId: 'gpu1', portRef: 'fe/3' }, { placementId: 'gpu1', portRef: 'fe/4' }],
          to: [{ placementId: 'sw1', portRef: 'qsfpdd/2' }],
          route: 'right',
          quantity: 1,
        },
      ],
    });

    for (const run of dacAecRack.cables) {
      expect(cableRunEndOrientation(lib, dacAecRack, run)).toEqual({ fromSide: 'b', toSide: 'a' });
      expect(isCompatibleCableRun(lib, dacAecRack, run)).toBe(true);
      expect(cableIssues(lib, dacAecRack, run)).toEqual([]);
    }

    const podBom = buildRackBom(lib, dacAecRack);
    expect(podBom.find((l) => l.key === `portcable:${breakoutAec.id}`)).toBeUndefined();
    expect(podBom.find((l) => l.key === 'portcable:dac-400g-qsfpdd-2x200g')).toBeUndefined();
    expect(podBom.find((l) => l.itemTypeId === breakoutAec.id)).toMatchObject({ qty: 1, unitW: 30 });
    expect(podBom.find((l) => l.itemTypeId === 'dac-400g-qsfpdd-2x200g')).toMatchObject({ qty: 1, unitW: 0 });
    expect(compatibleWiredLegsByPort(lib, dacAecRack, 'gpu1').get('fe/1')).toBe(1);
    expect(compatibleWiredLegsByPort(lib, dacAecRack, 'sw1').get('qsfpdd/1')).toBe(1);

    const metrics = computeRackMetrics(lib, dacAecRack);
    expect(metrics.busbarTypicalW).toBe(gpuTray.power.typicalW + 20);
    expect(metrics.cordTypicalW).toBe(sw400.power.typicalW + 10);
    expect(metrics.typicalW).toBe(gpuTray.power.typicalW + sw400.power.typicalW + 30);

    const optConsoleRack = rackDesign({
      id: 'opt-con',
      templateId: 'network-48ru-600',
      placements: [
        { ...newPlacement('sw-lc', sw800.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }), portSettings: { 'osfp/1': { mode: '2x400G', reach: '2xFR4' }, 'osfp/2': { mode: '2x400G', reach: '2xFR4' } } },
        { ...newPlacement('sw-mpo', sw400.id, 'SW2', { kind: 'rack', position: 5, face: 'front' }), portSettings: { 'qsfpdd/1': { reach: 'DR4' } } },
        newPlacement('con1', consoleSrv.id, 'CON1', { kind: 'rack', position: 10, face: 'front' }),
        newPlacement('mgmt1', mgmtSw.id, 'MGMT1', { kind: 'rack', position: 14, face: 'front' }),
      ],
      cables: [
        {
          id: 'c-lc-mpo',
          mediaId: 'mpo12-4xlc-smf-breakout',
          from: [
            { placementId: 'sw-lc', portRef: 'osfp/1', connector: 1 },
            { placementId: 'sw-lc', portRef: 'osfp/1', connector: 2 },
            { placementId: 'sw-lc', portRef: 'osfp/2', connector: 1 },
            { placementId: 'sw-lc', portRef: 'osfp/2', connector: 2 },
          ],
          to: [{ placementId: 'sw-mpo', portRef: 'qsfpdd/1', connector: 1 }],
          route: 'left',
          quantity: 1,
        },
        {
          id: 'c-octal',
          mediaId: 'async-octal-68pin-8xrj45',
          from: [{ placementId: 'mgmt1', portRef: 'rj45/1' }, { placementId: 'mgmt1', portRef: 'rj45/2' }],
          to: [{ placementId: 'con1', portRef: 'async/1' }],
          route: 'right',
          quantity: 1,
        },
      ],
    });
    expect(cableRunEndOrientation(lib, optConsoleRack, optConsoleRack.cables[0]!)).toEqual({ fromSide: 'b', toSide: 'a' });
    expect(isCompatibleCableRun(lib, optConsoleRack, optConsoleRack.cables[0]!)).toBe(true);
    expect(cableRunEndOrientation(lib, optConsoleRack, optConsoleRack.cables[1]!)).toEqual({ fromSide: 'b', toSide: 'a' });
    expect(isCompatibleCableRun(lib, optConsoleRack, optConsoleRack.cables[1]!)).toBe(true);
    expect(compatibleCableAssemblies(lib, optConsoleRack)).toHaveLength(2);

    const badRun: CableRun = {
      id: 'c-bad',
      mediaId: 'mmc16-to-mpo8-smf',
      from: [{ placementId: 'con1', portRef: 'async/2' }],
      to: [{ placementId: 'con1', portRef: 'async/3' }],
      route: 'left',
      quantity: 1,
    };
    const badDesign = { ...optConsoleRack, cables: [badRun] };
    expect(isCompatibleCableRun(lib, badDesign, badRun)).toBe(false);
    expect(cableIssues(lib, badDesign, badRun)).toContain('A CON1 async/2 is 68-pin, cable end is MMC-16');
  });
});
