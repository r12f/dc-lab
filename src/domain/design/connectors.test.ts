import { describe, expect, it } from 'vitest';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { effectiveLengthM, estimateLengthM } from './cabling';
import { cableIssues, endpointLegs, trimCableRunForMedia } from './connectors';
import { newPlacement } from './placement';
import type { CableRun, RackDesign } from './types';
import { BUILTIN_CATALOG } from '../../catalog';
import { buildRackBom } from '../bom/rack-bom';
import { buildRackBomTree } from '../bom/rack-bom-tree';
import { bomTreeToCsv } from '../bom/csv';
import { newLayout } from '../layout/factory';
import { buildDcBom } from '../layout/metrics';
import { usedConnectors } from './cable-assign';
import { designIssues } from './issues';
import { computeRackMetrics } from './metrics';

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

describe('cableIssues and trimCableRunForMedia', () => {
  const swOsfp = device({
    id: 'sw-osfp',
    name: 'OSFP Switch',
    height: { units: 2 },
    power: { typicalW: 1000, maxW: 1500 },
    ports: [
      portGroup({
        id: 'osfp',
        formFactor: 'OSFP',
        heatSink: 'IHS',
        count: 8,
        speedGbps: 800,
        lanes: 8,
        breakoutModes: ['1x800G', '2x400G', '4x200G'],
      }),
    ],
  });
  const swQsfpdd = device({
    id: 'sw-qsfpdd',
    name: 'QSFP-DD Switch',
    height: { units: 1 },
    psus: { count: 2, inlet: 'C14', ratedW: 1000 },
    ports: [
      portGroup({
        id: 'qsfpdd',
        formFactor: 'QSFP-DD',
        count: 8,
        speedGbps: 400,
        lanes: 8,
        breakoutModes: ['1x400G', '2x200G', '4x100G', '1x100G'],
      }),
    ],
  });
  const pduH = device({
    id: 'pdu-h',
    category: 'pdu',
    height: { units: 2 },
    ports: [portGroup({ id: 'bank-a', role: 'outlet', formFactor: 'C13', count: 6 })],
  });
  const lib = library({ devices: [swOsfp, swQsfpdd, pduH] });

  it('flags male trunk ends on female-taking transceiver ports', () => {
    const sw = {
      ...newPlacement('sw', swOsfp.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
      groupSettings: { osfp: { mode: '2x400G', reach: '2xDR4' } },
    };
    const d = rackDesign({ id: 'd', templateId: 'network-42ru-600', placements: [sw] });
    const run: CableRun = {
      id: 'r',
      mediaId: 'mpo8-160f-trunk-smf',
      route: 'left',
      quantity: 1,
      from: [{ placementId: 'sw', portRef: 'osfp/1', connector: 1 }],
      to: [{ placementId: 'sw', portRef: 'osfp/2', connector: 1 }],
    };
    expect(cableIssues(lib, { ...d, cables: [run] }, run)).toContain('A SW1 osfp/1.1: male cable end, port takes female MPO-12');
    const female = { ...run, mediaId: 'mpo8-smf' };
    expect(cableIssues(lib, { ...d, cables: [female] }, female)).toEqual([]);
  });

  it('flags duplicate bound connectors, speed mismatches, fiber mode mismatches, and DAC-vs-optic connector mismatches', () => {
    const checkRack = rackDesign({
      id: 'check-rack',
      templateId: 'network-42ru-600',
      placements: [
        newPlacement('sw1', swQsfpdd.id, 'SW1', { kind: 'rack', position: 40, face: 'front' }),
        {
          ...newPlacement('sw2', swQsfpdd.id, 'SW2', { kind: 'rack', position: 38, face: 'front' }),
          groupSettings: { qsfpdd: { mode: '1x100G' } },
        },
        newPlacement('pdu1', pduH.id, 'PDU1', { kind: 'rack', position: 2, face: 'front' }),
      ],
    });
    const dac1: CableRun = {
      id: 'c1',
      mediaId: 'dac-400g-qsfpdd',
      from: [{ placementId: 'sw1', portRef: 'qsfpdd/1' }],
      to: [{ placementId: 'sw2', portRef: 'qsfpdd/1' }],
      route: 'left',
      quantity: 1,
    };
    const dac2: CableRun = {
      id: 'c2',
      mediaId: 'dac-400g-qsfpdd',
      from: [{ placementId: 'sw1', portRef: 'qsfpdd/1' }],
      to: [{ placementId: 'sw2', portRef: 'qsfpdd/2' }],
      route: 'left',
      quantity: 1,
    };
    const pwr1: CableRun = {
      id: 'p1',
      mediaId: 'power-c13-c14',
      from: [{ placementId: 'sw1', portRef: 'psu/1' }],
      to: [{ placementId: 'pdu1', portRef: 'bank-a/1' }],
      route: 'left',
      quantity: 1,
    };
    const pwr2: CableRun = {
      id: 'p2',
      mediaId: 'power-c13-c14',
      from: [{ placementId: 'sw1', portRef: 'psu/1' }],
      to: [{ placementId: 'pdu1', portRef: 'bank-a/2' }],
      route: 'right',
      quantity: 1,
    };
    checkRack.cables.push(dac1, dac2, pwr1, pwr2);

    expect(cableIssues(lib, checkRack, dac1)).toEqual([
      'B SW2 qsfpdd/1 runs at 100G, cable end is 400G',
      'SW1 qsfpdd/1 is already connected',
    ]);
    expect(cableIssues(lib, checkRack, dac2)).toEqual([
      'B SW2 qsfpdd/2 runs at 100G, cable end is 400G',
      'SW1 qsfpdd/1 is already connected',
    ]);
    expect(cableIssues(lib, checkRack, pwr1)).toContain('SW1 psu/1 is already connected');
    expect(cableIssues(lib, checkRack, pwr2)).toContain('SW1 psu/1 is already connected');
    expect(designIssues(lib, checkRack).count).toBeGreaterThanOrEqual(6);

    const fiberRack = rackDesign({
      id: 'fiber-rack',
      templateId: 'network-42ru-600',
      placements: [
        { ...newPlacement('sw1', swQsfpdd.id, 'SW1', { kind: 'rack', position: 40, face: 'front' }), groupSettings: { qsfpdd: { reach: 'SR4' } } },
        { ...newPlacement('sw2', swQsfpdd.id, 'SW2', { kind: 'rack', position: 38, face: 'front' }), groupSettings: { qsfpdd: { reach: 'DR4' } } },
      ],
      cables: [
        {
          id: 'f1',
          mediaId: 'mpo12-smf',
          from: [{ placementId: 'sw1', portRef: 'qsfpdd/1', connector: 1 }],
          to: [{ placementId: 'sw2', portRef: 'qsfpdd/1', connector: 1 }],
          route: 'left',
          quantity: 1,
        },
      ],
    });
    expect(cableIssues(lib, fiberRack, fiberRack.cables[0]!)).toEqual(['A SW1 qsfpdd/1.1 (SR4) takes MMF, cable is SMF']);

    const mmfOnSmf: CableRun = {
      id: 'f2',
      mediaId: 'mpo12-mmf',
      from: [{ placementId: 'sw2', portRef: 'qsfpdd/2', connector: 1 }],
      to: [{ placementId: 'sw2', portRef: 'qsfpdd/3', connector: 1 }],
      route: 'left',
      quantity: 1,
    };
    expect(cableIssues(lib, { ...fiberRack, cables: [mmfOnSmf] }, mmfOnSmf)).toEqual([
      'A SW2 qsfpdd/2.1 (DR4) takes SMF, cable is MMF',
      'B SW2 qsfpdd/3.1 (DR4) takes SMF, cable is MMF',
    ]);

    const missingMedia: CableRun = {
      id: 'f-unknown',
      mediaId: 'deleted-cable-id',
      from: [{ placementId: 'sw1', portRef: 'qsfpdd/1', connector: 1 }],
      to: [{ placementId: 'sw2', portRef: 'qsfpdd/1', connector: 1 }],
      route: 'left',
      quantity: 1,
    };
    expect(cableIssues(lib, { ...fiberRack, cables: [missingMedia] }, missingMedia)).toEqual([
      'Unknown cable deleted-cable-id',
    ]);

    const dacWithOptic: RackDesign = {
      ...checkRack,
      cables: [dac1],
      placements: checkRack.placements.map((p) =>
        p.id === 'sw1'
          ? { ...p, groupSettings: { qsfpdd: { reach: 'FR4' } } }
          : p.id === 'sw2'
            ? { ...p, groupSettings: {} }
            : p,
      ),
    };
    expect(cableIssues(lib, dacWithOptic, dac1)).toEqual(['A SW1 qsfpdd/1 is LC, cable end is QSFP-DD']);
  });

  it('flags bound runs with quantity > 1 while allowing unbound Port: any runs with quantity > 1', () => {
    const design = rackDesign({
      id: 'd1',
      templateId: 'network-42ru-600',
      placements: [
        newPlacement('sw1', swOsfp.id, 'SW1', { kind: 'rack', position: 10, face: 'front' }),
        newPlacement('sw2', swOsfp.id, 'SW2', { kind: 'rack', position: 12, face: 'front' }),
      ],
    });
    const unboundRun: CableRun = {
      id: 'u1',
      mediaId: 'aec-800g',
      route: 'left',
      quantity: 4,
      from: [{ placementId: 'sw1', portRef: '' }],
      to: [{ placementId: 'sw2', portRef: '' }],
    };
    expect(cableIssues(lib, { ...design, cables: [unboundRun] }, unboundRun)).toEqual([]);

    const boundOverQty: CableRun = {
      id: 'b1',
      mediaId: 'aec-800g',
      route: 'left',
      quantity: 4,
      from: [{ placementId: 'sw1', portRef: 'osfp/1' }],
      to: [{ placementId: 'sw2', portRef: 'osfp/1' }],
    };
    const overDesign = { ...design, cables: [boundOverQty] };
    expect(cableIssues(lib, overDesign, boundOverQty)).toEqual([
      'SW1 osfp/1 is already connected',
      'SW2 osfp/1 is already connected',
    ]);
    expect(designIssues(lib, overDesign).count).toBe(2);
  });

  it('flags manual lengthM <= 0 while still billing the cable and active power via estimated length', () => {
    const variantLib = library({
      devices: [swOsfp],
      variants: [
        {
          id: 'aec-800g-vendora',
          name: 'VendorA SKU-AEC-800',
          target: 'cable',
          itemId: 'aec-800g',
          vendor: 'VendorA',
          model: 'SKU-AEC-800',
          specs: { typicalW: 10 },
          properties: {},
        },
      ],
    });
    const zeroLenRun: CableRun = {
      id: 'r2',
      mediaId: 'aec-800g',
      route: 'left',
      quantity: 1,
      lengthM: 0,
      from: [{ placementId: 'sw1', portRef: 'osfp/2' }],
      to: [{ placementId: 'sw2', portRef: 'osfp/2' }],
    };
    const design = rackDesign({
      id: 'd1',
      templateId: 'network-42ru-600',
      placements: [
        newPlacement('sw1', swOsfp.id, 'SW1', { kind: 'rack', position: 10, face: 'front' }),
        newPlacement('sw2', swOsfp.id, 'SW2', { kind: 'rack', position: 12, face: 'front' }),
      ],
      cables: [zeroLenRun],
      bomItems: { 'aec-800g': 'aec-800g-vendora' },
    });

    expect(cableIssues(variantLib, design, zeroLenRun)).toContain('800G OSFP AEC: cable length must be greater than 0 m');
    expect(designIssues(variantLib, design).count).toBe(1);
    expect(computeRackMetrics(variantLib, design).typicalW).toBe(swOsfp.power.typicalW * 2 + 20);

    const rackLine = buildRackBom(variantLib, design).find((l) => l.itemTypeId === 'aec-800g')!;
    expect(rackLine).toMatchObject({ qty: 1, unitW: 20 });
    expect(bomTreeToCsv(buildRackBomTree(variantLib, design)!)).toContain('2,800G OSFP AEC 1 m,Cable,VendorA SKU-AEC-800,1,,20,20,');

    const layout = newLayout('dc1', 'DC 1');
    layout.colos[0]!.rows = [{ id: 'row1', name: 'Row 1', tileCount: 2, tileWidthMm: 600, tileDepthMm: 1000, powerBudgetKw: 50, frontFacing: 'east' }];
    layout.colos[0]!.sequence = ['row1'];
    layout.assignments = [{ id: 'a1', rowId: 'row1', startTile: 0, designId: 'd1', label: 'R1' }];
    const dcLine = buildDcBom(variantLib, (id) => (id === 'd1' ? design : undefined), layout).find((l) => l.itemTypeId === 'aec-800g')!;
    expect(dcLine).toMatchObject({ qty: 1, unitW: 20 });
  });

  it('flags in-rack runs exceeding cable maxLengthM or transceiver reachM and clears when within limit', () => {
    const dacRun: CableRun = {
      id: 'c-dac',
      mediaId: 'dac-800g',
      from: [{ placementId: 'sw1', portRef: 'osfp/1' }],
      to: [{ placementId: 'sw2', portRef: 'osfp/1' }],
      route: 'left',
      quantity: 1,
    };
    const design = rackDesign({
      id: 'net-42',
      templateId: 'network-42ru-600',
      placements: [
        newPlacement('sw1', swOsfp.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('sw2', swOsfp.id, 'SW2', { kind: 'rack', position: 41, face: 'front' }),
      ],
      cables: [dacRun],
    });

    expect(effectiveLengthM(lib, design, dacRun)).toBe(3);
    expect(cableIssues(lib, design, dacRun)).toEqual(['800G OSFP DAC length 3 m exceeds max 2 m']);
    expect(designIssues(lib, design).cables.get('c-dac')).toEqual(['800G OSFP DAC length 3 m exceeds max 2 m']);

    expect(designIssues(lib, { ...design, cables: [{ ...dacRun, mediaId: 'aec-800g' }] }).count).toBe(0);
    const manualOver: RackDesign = { ...design, cables: [{ ...dacRun, mediaId: 'aec-800g', lengthM: 10 }] };
    expect(cableIssues(lib, manualOver, manualOver.cables[0]!)).toEqual(['800G OSFP AEC length 10 m exceeds max 7 m']);

    const closeDesign: RackDesign = {
      ...design,
      placements: [design.placements[0]!, { ...design.placements[1]!, mount: { kind: 'rack', position: 3, face: 'front' } }],
    };
    expect(effectiveLengthM(lib, closeDesign, dacRun)).toBe(1);
    expect(designIssues(lib, closeDesign).count).toBe(0);

    const mmf12 = BUILTIN_CATALOG.cableMedia.find((c) => c.id === 'mpo12-mmf')!;
    const srOptic = BUILTIN_CATALOG.optics.find((o) => o.id === 'osfp-800g-2xsr4-ihs')!;
    const srDesign = rackDesign({
      id: 'sr-rack',
      templateId: 'network-42ru-600',
      placements: [
        { ...newPlacement('sw1', swOsfp.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }), groupSettings: { osfp: { mode: '2x400G', reach: '2xSR4', opticId: srOptic.id } } },
        { ...newPlacement('sw2', swOsfp.id, 'SW2', { kind: 'rack', position: 10, face: 'front' }), groupSettings: { osfp: { mode: '2x400G', reach: '2xSR4', opticId: srOptic.id } } },
      ],
      cables: [
        {
          id: 'c-mmf-over',
          mediaId: mmf12.id,
          from: [{ placementId: 'sw1', portRef: 'osfp/1', connector: 1 }],
          to: [{ placementId: 'sw2', portRef: 'osfp/1', connector: 1 }],
          route: 'left',
          lengthM: 120,
          quantity: 1,
        },
      ],
    });
    expect(cableIssues(lib, srDesign, srDesign.cables[0]!)).toEqual([
      `${mmf12.name} length 120 m exceeds ${srOptic.name} max reach ${srOptic.reachM} m`,
    ]);
    expect(designIssues(lib, { ...srDesign, cables: [{ ...srDesign.cables[0]!, lengthM: 30 }] }).count).toBe(0);
  });

  it('flags vanished ports when a device shrinks and unlocks peer outlets in usedConnectors', () => {
    const shrunkSw = device({
      id: 'custom-sw',
      name: 'Custom Switch',
      psus: { count: 2, inlet: 'Busbar', ratedW: 1000 },
      ports: [portGroup({ id: 'data', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const pdu = device({
      id: 'pdu-0u',
      category: 'pdu',
      height: { units: 0 },
      ports: [portGroup({ id: 'bank-a', role: 'outlet', formFactor: 'C13', count: 6 })],
    });
    const shrunkLib = library({ devices: [shrunkSw, pdu] });
    const design = rackDesign({
      id: 'd-shrunk',
      templateId: 'network-42ru-600',
      placements: [
        newPlacement('pdu1', pdu.id, 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
        newPlacement('sw1', shrunkSw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('sw2', shrunkSw.id, 'SW2', { kind: 'rack', position: 2, face: 'front' }),
      ],
      cables: [
        {
          id: 'c-data8',
          mediaId: 'aec-800g',
          from: [{ placementId: 'sw2', portRef: 'data/8' }],
          to: [{ placementId: 'sw1', portRef: 'data/8' }],
          route: 'left',
          quantity: 1,
        },
        {
          id: 'c-psu1',
          mediaId: 'power-c13-c14',
          from: [{ placementId: 'sw2', portRef: 'psu/1' }],
          to: [{ placementId: 'pdu1', portRef: 'bank-a/1' }],
          route: 'left',
          quantity: 1,
        },
      ],
    });

    expect(cableIssues(shrunkLib, design, design.cables[0]!)).toEqual([
      'A SW2 data/8: port does not exist on Custom Switch',
      'B SW1 data/8: port does not exist on Custom Switch',
    ]);
    expect(usedConnectors(design, shrunkLib).has('pdu1|bank-a/1|')).toBe(false);
  });

  it('trims excess unbound endpoints when switching to a narrower reverse-oriented breakout cable', () => {
    const gpu = device({
      id: 'gpu-4x200',
      category: 'server',
      ports: [portGroup({ id: 'fe', formFactor: 'QSFP56', count: 4, speedGbps: 200, lanes: 4 })],
    });
    const trimLib = library({ devices: [gpu, swQsfpdd] });
    const design = rackDesign({
      id: 'd-trim',
      templateId: 'network-48ru-600',
      placements: [
        newPlacement('gpu1', gpu.id, 'GPU1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('sw1', swQsfpdd.id, 'SW1', { kind: 'rack', position: 10, face: 'front' }),
      ],
    });
    const wideUnbound: CableRun = {
      id: 'c-trim',
      mediaId: 'dac-400g-qsfpdd-2x200g',
      from: [
        { placementId: 'gpu1', portRef: '' },
        { placementId: 'gpu1', portRef: '' },
        { placementId: 'gpu1', portRef: '' },
        { placementId: 'gpu1', portRef: '' },
      ],
      to: [{ placementId: 'sw1', portRef: '' }],
      route: 'left',
      quantity: 1,
    };
    const trimmed = trimCableRunForMedia(trimLib, design, wideUnbound);
    expect(trimmed.from).toHaveLength(2);
    expect(trimmed.to).toHaveLength(1);
  });

  it('validates MTP-12F cables cleanly on MPO-12 OSFP transceivers', () => {
    const mtpCable = {
      schema: 'dc-lab/cable@1' as const,
      id: 'mtp12-smf',
      name: 'MTP-12F SMF patch',
      type: 'fiber-sm' as const,
      fiberCount: 12,
      mapping: 'straight' as const,
      polarity: 'B' as const,
      color: '#38bdf8',
      ends: {
        a: { count: 1, connector: 'MTP-12', gender: 'female' as const },
        b: { count: 1, connector: 'MTP-12', gender: 'female' as const },
      },
    };
    const sw = device({
      id: 'sw-osfp-mtp',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8, heatSink: 'IHS' })],
    });
    const mtpLib = library({ devices: [sw], cableMedia: [mtpCable] });
    const dr8Optic = mtpLib.optics
      .items()
      .find(
        (o) =>
          (o.packaging ?? 'module') === 'module' &&
          /^MPO-12$/i.test(o.fiberConnector) &&
          o.formFactor === 'OSFP' &&
          o.speedGbps === 800,
      )!;
    const design = rackDesign({
      id: 'd-mtp',
      name: 'MTP Test Rack',
      templateId: 'network-42ru-600',
      placements: [
        {
          id: 'sw1',
          deviceId: sw.id,
          label: 'SW1',
          mount: { kind: 'rack', position: 10, face: 'front' },
          portSettings: {},
          groupSettings: { osfp: { mode: '1x800G', reach: dr8Optic.reach, opticId: dr8Optic.id } },
        },
        {
          id: 'sw2',
          deviceId: sw.id,
          label: 'SW2',
          mount: { kind: 'rack', position: 14, face: 'front' },
          portSettings: {},
          groupSettings: { osfp: { mode: '1x800G', reach: dr8Optic.reach, opticId: dr8Optic.id } },
        },
      ],
      cables: [
        {
          id: 'mtp-run',
          mediaId: mtpCable.id,
          route: 'left',
          quantity: 1,
          from: [{ placementId: 'sw1', portRef: 'osfp/1' }],
          to: [{ placementId: 'sw2', portRef: 'osfp/1' }],
        },
      ],
    });
    expect(cableIssues(mtpLib, design, design.cables[0]!)).toEqual([]);
  });
});
