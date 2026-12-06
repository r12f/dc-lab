import { describe, expect, it } from 'vitest';
import { device, library, rackDesign, rackFrame } from '../../test/builders';
import { newPlacement } from '../design/placement';
import type { ItemVariant } from '../items/types';
import { assignTiles } from './assign';
import { buildLayoutDerived } from './derived';
import { newFacility, newLayout, withColo } from './factory';
import { computeDcMetrics } from './metrics';
import type { DcLayout } from './types';

describe('buildLayoutDerived facility SKU invalidation', () => {
  it('recomputes facility power and weight across Generic, SKU switch, rack add, and Undo/Redo back to undefined bomItems', () => {
    const floorPdu = device({
      id: 'dc-pdu-floor',
      name: 'DC Floor PDU',
      category: 'dc-pdu',
      weightKg: 0,
      power: { typicalW: 0, maxW: 0, capacityW: 300_000 },
    });
    const sw = device({ id: 'sw-1', category: 'switch', power: { typicalW: 300, maxW: 500 }, weightKg: 10 });
    const frame = rackFrame({ id: 'net-42ru' });
    const pduSkuA: ItemVariant = {
      id: 'acme-pdu-500',
      name: 'Acme PDU-500',
      target: 'device',
      itemId: floorPdu.id,
      vendor: 'Acme',
      model: 'PDU-500',
      properties: {},
      specs: { typicalW: 8000, maxW: 12000, weightKg: 950 },
    };
    const pduSkuB: ItemVariant = {
      id: 'vendorb-pdu-800',
      name: 'VendorB PDU-800',
      target: 'device',
      itemId: floorPdu.id,
      vendor: 'VendorB',
      model: 'PDU-800',
      properties: {},
      specs: { typicalW: 5000, maxW: 7500, weightKg: 620 },
    };

    const rack = rackDesign({
      id: 'd-it',
      name: 'IT Rack',
      templateId: frame.id,
      abbr: 'IT',
      placements: [newPlacement('p-sw', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const lib = library({ devices: [floorPdu, sw], racks: [frame], variants: [pduSkuA, pduSkuB] });
    const designs = (id: string) => (id === rack.id ? rack : undefined);

    const baseLayout = withColo(newLayout('dc-1', 'Hall 1'), {
      rows: [
        {
          id: 'row-1',
          name: 'R01',
          tileCount: 20,
          tileWidthMm: 600,
          tileDepthMm: 1200,
          powerBudgetKw: 400,
          frontFacing: 'west',
        },
      ],
      sequence: ['row-1'],
      facilities: [{ ...newFacility('f-pdu-1', 'pdu', 500, 500, 'PDU 1'), deviceId: floorPdu.id }],
    });

    const d0 = buildLayoutDerived(lib, designs, baseLayout);
    expect(d0.metrics).toEqual(computeDcMetrics(lib, designs, baseLayout));
    expect(d0.metrics).toMatchObject({ typicalW: 0, maxW: 0, weightKg: 0 });

    const pickedA: DcLayout = { ...baseLayout, bomItems: { [floorPdu.id]: pduSkuA.id } };
    const d1 = buildLayoutDerived(lib, designs, pickedA, d0);
    expect(d1.metrics).toEqual(computeDcMetrics(lib, designs, pickedA));
    expect(d1.metrics).toMatchObject({ typicalW: 8000, maxW: 12000, weightKg: 950 });

    const pickedB: DcLayout = { ...baseLayout, bomItems: { [floorPdu.id]: pduSkuB.id } };
    const d2 = buildLayoutDerived(lib, designs, pickedB, d1);
    expect(d2.metrics).toEqual(computeDcMetrics(lib, designs, pickedB));
    expect(d2.metrics).toMatchObject({ typicalW: 5000, maxW: 7500, weightKg: 620 });

    const dUndo = buildLayoutDerived(lib, designs, baseLayout, d2);
    expect(dUndo.metrics).toEqual(computeDcMetrics(lib, designs, baseLayout));
    expect(dUndo.metrics).toMatchObject({ typicalW: 0, maxW: 0, weightKg: 0 });

    const dRedo = buildLayoutDerived(lib, designs, pickedA, dUndo);
    expect(dRedo.metrics).toMatchObject({ typicalW: 8000, maxW: 12000, weightKg: 950 });

    const withRack = assignTiles(lib, designs, pickedA, [{ rowId: 'row-1', tile: 0 }], rack.id).layout;
    const dWithRack = buildLayoutDerived(lib, designs, withRack, dRedo);
    expect(dWithRack.metrics).toEqual(computeDcMetrics(lib, designs, withRack));

    const withRackNoSku: DcLayout = { ...withRack, bomItems: undefined };
    const dWithRackNoSku = buildLayoutDerived(lib, designs, withRackNoSku, dWithRack);
    expect(dWithRackNoSku.metrics).toEqual(computeDcMetrics(lib, designs, withRackNoSku));
    expect(dWithRackNoSku.metrics.typicalW).toBe(dWithRack.metrics.typicalW - 8000);
    expect(dWithRackNoSku.metrics.maxW).toBe(dWithRack.metrics.maxW - 12000);
    expect(dWithRackNoSku.metrics.weightKg).toBeCloseTo(dWithRack.metrics.weightKg - 950, 6);
  });
});
