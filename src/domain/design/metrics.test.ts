import { describe, expect, it } from 'vitest';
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
});
