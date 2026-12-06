import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { computeRackMetrics } from './metrics';
import { newPlacement } from './placement';

describe('computeRackMetrics', () => {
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
