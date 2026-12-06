import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { buildRackBom } from '../bom/rack-bom';
import type { ItemVariant } from '../items/types';
import type { CableMedia } from '../optics/types';
import { computeRackMetrics } from './metrics';
import { newPlacement } from './placement';
import type { RackDesign } from './types';

describe('computeRackMetrics', () => {
  it('includes in-rack active cable power, checks supply capacity warnings, and avoids double-counting wired port-attached legs', () => {
    const aecSku: ItemVariant = {
      id: 'aec-800g-9w',
      name: 'AEC-800G-9W',
      target: 'cable',
      itemId: 'aec-800g',
      vendor: 'Acme',
      model: 'AEC-800G-9W',
      specs: { typicalW: 9 },
      properties: {},
    };
    const aecCopyMedia: CableMedia = {
      schema: 'dc-lab/cable@1',
      id: 'aec-800g-copy',
      name: '800G OSFP AEC (copy)',
      type: 'aec',
      color: '#60a5fa',
      ends: { a: { count: 1, connector: 'OSFP' }, b: { count: 1, connector: 'OSFP' } },
      mapping: 'straight',
      speedGbps: 800,
      powerWPerEnd: 9,
      maxLengthM: 7,
    };

    const frame = rackFrame({ id: 'srv-48ru', units: 48, widthMm: 800, maxPowerW: 30000 });
    const srv = device({
      id: 'gpu-srv',
      category: 'server',
      height: { units: 8, system: 'RU' },
      power: { typicalW: 6000, maxW: 8000 },
      ports: [portGroup({ id: 'be', label: 'BE', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const sw = device({
      id: 'sw-800',
      category: 'switch',
      height: { units: 2, system: 'RU' },
      power: { typicalW: 1000, maxW: 1400 },
      ports: [portGroup({ id: 'osfp', label: 'OSFP', formFactor: 'OSFP', count: 16, speedGbps: 800, lanes: 8 })],
    });
    const tightPdu = device({
      id: 'tight-pdu',
      name: 'Tight Rack PDU',
      category: 'pdu',
      height: { units: 2, system: 'RU' },
      power: { typicalW: 0, maxW: 0, capacityW: srv.power.maxW + sw.power.maxW + 20 },
    });

    const lib = library({
      devices: [srv, sw, tightPdu],
      racks: [frame],
      cableMedia: [aecCopyMedia],
      variants: [aecSku],
    });

    const d = rackDesign({
      id: 'd1',
      name: 'GPU Rack 1',
      templateId: frame.id,
      bomItems: { 'aec-800g@1.5': aecSku.id },
      placements: [
        newPlacement('srv', srv.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('sw', sw.id, 'SW1', { kind: 'rack', position: 10, face: 'front' }),
      ],
      cables: [
        {
          id: 'c1',
          mediaId: 'aec-800g',
          from: [{ placementId: 'srv', portRef: 'be/1' }],
          to: [{ placementId: 'sw', portRef: 'osfp/1' }],
          route: 'left',
          lengthM: 1.5,
          quantity: 1,
        },
        {
          id: 'c2',
          mediaId: 'aec-800g',
          from: [{ placementId: 'srv', portRef: 'be/2' }],
          to: [{ placementId: 'sw', portRef: 'osfp/2' }],
          route: 'left',
          lengthM: 1.5,
          quantity: 1,
        },
        {
          id: 'c3',
          mediaId: 'aec-800g-copy',
          from: [{ placementId: 'srv', portRef: 'be/3' }],
          to: [{ placementId: 'sw', portRef: 'osfp/3' }],
          route: 'right',
          lengthM: 1.5,
          quantity: 1,
        },
        {
          id: 'c4',
          mediaId: 'aec-800g-copy',
          from: [{ placementId: 'srv', portRef: 'be/4' }],
          to: [{ placementId: 'sw', portRef: 'osfp/4' }],
          route: 'right',
          lengthM: 1.5,
          quantity: 1,
        },
      ],
    });

    const m = computeRackMetrics(lib, d);
    expect(m.typicalW).toBe(srv.power.typicalW + sw.power.typicalW + 72);
    expect(m.maxW).toBe(srv.power.maxW + sw.power.maxW + 72);

    const withPdu: RackDesign = {
      ...d,
      placements: [...d.placements, newPlacement('pdu', tightPdu.id, 'PDU1', { kind: 'rack', position: 20, face: 'front' })],
    };
    expect(computeRackMetrics(lib, withPdu).warnings.some((w) => w.includes('exceeds supply capacity'))).toBe(true);

    const withGroupAec: RackDesign = {
      ...d,
      bomItems: { ...d.bomItems, 'aec-800g': aecSku.id },
      placements: d.placements.map((p) =>
        p.id === 'sw' ? { ...p, groupSettings: { osfp: { reach: 'AEC', cableId: 'aec-800g' } } } : p,
      ),
    };
    const portCableLine = buildRackBom(lib, withGroupAec).find((l) => l.key === 'portcable:aec-800g')!;
    expect(portCableLine.qty).toBe(12);
    expect(portCableLine.unitW).toBe(9);
    const mNoDouble = computeRackMetrics(lib, withGroupAec);
    expect(mNoDouble.typicalW).toBe(srv.power.typicalW + sw.power.typicalW + 72 + 12 * 9);
  });

  it('counts all N repeated hardware instances in metrics, RackSummaryPanel, and BOM while excluding reserved fillers', () => {
    const frame = rackFrame({ id: 'net-42ru', units: 42 });
    const srv = device({
      id: 'rep-srv',
      name: 'Repeatable Server',
      category: 'server',
      repeatable: true,
      height: { units: 1, system: 'RU' },
      weightKg: 20,
      power: { typicalW: 500, maxW: 1000 },
    });
    const reserved = device({ id: 'reserved', name: 'Empty (Reserved)', category: 'reserved', weightKg: 0 });
    const lib = library({ devices: [srv, reserved], racks: [frame] });

    const placement = { ...newPlacement('pl-srv', srv.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }), repeat: 4 };
    const computeRack = rackDesign({
      id: 'compute-rack',
      name: 'Compute Rack',
      templateId: frame.id,
      abbr: 'CMP',
      placements: [placement],
    });

    expect(computeRackMetrics(lib, computeRack)).toMatchObject({
      usedUnits: 4,
      totalUnits: 42,
      deviceCount: 4,
      typicalW: 2000,
      maxW: 4000,
      deviceWeightKg: 80,
      warnings: [],
    });

    const bom = buildRackBom(lib, computeRack);
    expect(bom.find((l) => l.key === `device:${srv.id}`)).toMatchObject({
      qty: 4,
      unitW: 500,
      notes: ['SRV1 x4'],
    });

    const rsv = { ...newPlacement('pl-rsv', reserved.id, 'RSV1', { kind: 'rack', position: 10, face: 'front' }), repeat: 6 };
    const withReserved: RackDesign = { ...computeRack, placements: [...computeRack.placements, rsv] };
    expect(computeRackMetrics(lib, withReserved)).toMatchObject({
      usedUnits: 10,
      deviceCount: 4,
      typicalW: 2000,
      maxW: 4000,
      deviceWeightKg: 80,
    });
  });

  it('sums device power, optic power, supply capacity, and used rack units', () => {
    const optic = BUILTIN_CATALOG.optics.find((o) => o.id === 'osfp-800g-2xdr4-ihs')!;
    const sw = device({
      id: 'sw-osfp',
      height: { units: 2, system: 'RU' },
      power: { typicalW: 1600, maxW: 2800 },
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 8, speedGbps: 800, lanes: 8 })],
    });
    const pdu = device({
      id: 'pdu-0u',
      category: 'pdu',
      height: { units: 0, system: 'RU' },
      power: { typicalW: 50, maxW: 100, capacityW: 22000 },
    });
    const lib = library({ devices: [sw, pdu] });

    const d = rackDesign({
      id: 'd',
      templateId: 'network-42ru-600-sidepods',
      placements: [
        { ...newPlacement('p1', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }), groupSettings: { osfp: { opticId: optic.id } } },
        newPlacement('p2', pdu.id, 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
      ],
    });

    const metrics = computeRackMetrics(lib, d);
    expect(metrics.typicalW).toBe(sw.power.typicalW + pdu.power.typicalW + 8 * optic.powerW);
    expect(metrics.supplyCapacityW).toBe(22000);
    expect(metrics.usedUnits).toBe(2);
  });

  it('excludes invalidly placed PDUs and CDUs from supply and cooling capacity', () => {
    const baseRack = BUILTIN_CATALOG.racks.find((r) => r.id === 'network-42ru-600')!;
    const customRack = rackFrame({ ...structuredClone(baseRack), id: 'custom-rack', name: 'Custom Rack' });
    const pdu = device({
      id: 'pdu-9kw',
      category: 'pdu',
      height: { units: 0 },
      power: { typicalW: 0, maxW: 0, capacityW: 9000 },
    });
    const sw = device({
      id: 'sw-heavy',
      height: { units: 2 },
      power: { typicalW: 1600, maxW: 2800 },
    });
    const cdu = device({
      id: 'cdu-70kw',
      category: 'cdu',
      height: { units: 4 },
      power: { typicalW: 0, maxW: 0 },
      cooling: { capacityKw: 70, pumpW: 1000 },
    });

    const design = rackDesign({
      id: 'd-supply',
      templateId: customRack.id,
      placements: [
        newPlacement('pdu1', pdu.id, 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
        newPlacement('pdu2', pdu.id, 'PDU2', { kind: 'side', elementId: 'pdu-bay-r', slot: 1 }),
        newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('sw2', sw.id, 'SW2', { kind: 'rack', position: 3, face: 'front' }),
        newPlacement('sw3', sw.id, 'SW3', { kind: 'rack', position: 5, face: 'front' }),
        newPlacement('sw4', sw.id, 'SW4', { kind: 'rack', position: 7, face: 'front' }),
      ],
    });

    const validLib = library({ devices: [pdu, sw, cdu], racks: [customRack] });
    const validMetrics = computeRackMetrics(validLib, design);
    expect(validMetrics.maxW).toBe(11200);
    expect(validMetrics.supplyCapacityW).toBe(18000);
    expect(validMetrics.warnings).toEqual([]);

    const rackAcceptsNone = {
      ...customRack,
      sideElements: customRack.sideElements.map((e) => (e.id === 'pdu-bay-l' ? { ...e, accepts: [] } : e)),
    };
    const noneMetrics = computeRackMetrics(library({ devices: [pdu, sw, cdu], racks: [rackAcceptsNone] }), design);
    expect(noneMetrics.supplyCapacityW).toBe(9000);
    expect(noneMetrics.warnings).toContain('PDU1: PDU bay L does not accept PDU (takes nothing)');
    expect(noneMetrics.warnings).toContain('Max power 11.20 kW exceeds supply capacity 9.00 kW');

    const rackZeroSlots = {
      ...customRack,
      sideElements: customRack.sideElements.map((e) => (e.id === 'pdu-bay-l' ? { ...e, slots: [] } : e)),
    };
    const zeroSlotsMetrics = computeRackMetrics(library({ devices: [pdu, sw, cdu], racks: [rackZeroSlots] }), design);
    expect(zeroSlotsMetrics.supplyCapacityW).toBe(9000);
    expect(zeroSlotsMetrics.warnings).toContain('PDU1: PDU bay L has no slot 1');
    expect(zeroSlotsMetrics.warnings).toContain('Max power 11.20 kW exceeds supply capacity 9.00 kW');

    const rackMissingBay = {
      ...customRack,
      sideElements: customRack.sideElements.filter((e) => e.id !== 'pdu-bay-l'),
    };
    const missingMetrics = computeRackMetrics(library({ devices: [pdu, sw, cdu], racks: [rackMissingBay] }), design);
    expect(missingMetrics.deviceCount).toBe(5);
    expect(missingMetrics.supplyCapacityW).toBe(9000);

    const badCduDesign = rackDesign({
      id: 'd-cdu',
      templateId: customRack.id,
      placements: [newPlacement('cdu1', cdu.id, 'CDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 })],
    });
    const badCduMetrics = computeRackMetrics(validLib, badCduDesign);
    expect(badCduMetrics.coolingCapacityKw).toBe(0);
    expect(badCduMetrics.warnings).toContain('CDU1: PDU bay L does not accept CDU (takes PDU)');
  });
});
