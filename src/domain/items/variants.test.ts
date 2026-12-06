import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { bomToCsv } from '../bom/csv';
import { buildRackBom } from '../bom/rack-bom';
import { computeRackMetrics } from '../design/metrics';
import { newPlacement } from '../design/placement';
import type { DeviceDefinition } from '../device/types';
import { computeFacilityLoads } from '../layout/facility-load';
import { newFacility, newLayout, withColo } from '../layout/factory';
import { addAisleAfter, addRowAfter } from '../layout/insert';
import { buildDcBom, computeDcMetrics } from '../layout/metrics';
import type { DcLayout } from '../layout/types';
import { CABLE_SCHEMA, OPTIC_SCHEMA, type CableMedia, type OpticDefinition } from '../optics/types';
import { estimateTopoBom, unifiedTopoBomToCsv } from '../topo/bom';
import { topoHardware } from '../topo/hardware';
import { parseVirtual } from '../topo/virtual';
import { genericVariantId, type ItemVariant } from './types';
import {
  cableAssemblyPowerW,
  cablePowerWPerEnd,
  configuredDeviceMaxW,
  deviceMaxW,
  deviceTypicalW,
  validateItemVariant,
  withCableSpecs,
  withItemSpecs,
  withOpticSpecs,
} from './variants';

describe('item variant spec overrides and stale cooling guards', () => {
  const frame = rackFrame({ id: 'rack-42', units: 42 });

  it('overrides power and weight where set, inherits unset fields, and keeps maxW at least typicalW', () => {
    const base = device({
      id: 'sw-mgmt',
      power: { typicalW: 80, maxW: 120 },
      weightKg: 8,
    });
    const lib = library({
      devices: [base],
      racks: [frame],
      variants: [
        {
          id: 'sw-within-max',
          name: 'WithinMax',
          target: 'device',
          itemId: base.id,
          vendor: 'V',
          model: 'WM',
          specs: { typicalW: 60, weightKg: 5 },
        },
        {
          id: 'sw-above-max',
          name: 'AboveMax',
          target: 'device',
          itemId: base.id,
          vendor: 'V',
          model: 'A',
          specs: { typicalW: 150, weightKg: 5 },
        },
      ],
    });

    const design = rackDesign({
      id: 'd',
      templateId: frame.id,
      placements: [
        newPlacement('p', base.id, 'M1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('q', base.id, 'M2', { kind: 'rack', position: 2, face: 'front' }),
      ],
    });

    const generic = computeRackMetrics(lib, design);
    expect(generic.typicalW).toBe(2 * base.power.typicalW);

    const within = computeRackMetrics(lib, { ...design, bomItems: { [base.id]: 'sw-within-max' } });
    expect(within.typicalW).toBe(2 * 60);
    expect(within.maxW).toBe(2 * base.power.maxW);

    const above = computeRackMetrics(lib, { ...design, bomItems: { [base.id]: 'sw-above-max' } });
    expect(above.typicalW).toBe(2 * 150);
    expect(above.maxW).toBe(2 * 150);
    expect(above.deviceWeightKg).toBeCloseTo(2 * 5);
    expect(
      buildRackBom(lib, { ...design, bomItems: { [base.id]: 'sw-above-max' } })
        .filter((l) => l.kind === 'device')
        .map((l) => [l.unitW, l.qty]),
    ).toEqual([[150, 2]]);
  });

  it('ignores stale cooling specs on non-cooling categories in power helpers and rack metrics', () => {
    const staleSwitch: DeviceDefinition = {
      ...device({ id: 'stale-switch', category: 'switch', power: { typicalW: 500, maxW: 600 } }),
      cooling: { capacityKw: 7, pumpW: 1200 },
    };
    expect(deviceTypicalW(staleSwitch)).toBe(500);
    expect(deviceMaxW(staleSwitch)).toBe(600);
    expect(withItemSpecs(staleSwitch, undefined).power).toEqual({ typicalW: 500, maxW: 600 });

    const lib = library({ devices: [staleSwitch], racks: [frame] });
    const design = rackDesign({
      id: 'd1',
      templateId: frame.id,
      placements: [newPlacement('p1', staleSwitch.id, 'SW1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const metrics = computeRackMetrics(lib, design);
    expect(metrics.typicalW).toBe(500);
    expect(metrics.maxW).toBe(600);
    expect(metrics.coolingCapacityKw).toBe(0);
  });

  it('never bills active power on passive cables even with stale power fields across Rack, DC Layout, and Topo BOM', () => {
    const sw = device({
      id: 'sw-800g',
      power: { typicalW: 1600, maxW: 2800 },
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const stalePassiveCable: CableMedia = {
      ...structuredClone(BUILTIN_CATALOG.cableMedia.find((c) => c.id === 'aec-800g')!),
      id: 'aec-800g-copy',
      name: '800G OSFP AEC (copy)',
      type: 'copper-dac',
      powerWPerEnd: 10,
    };
    const staleVariant: ItemVariant = {
      id: 'aec-800g-copy-sku',
      name: 'Acme SKU',
      target: 'cable',
      itemId: stalePassiveCable.id,
      vendor: 'Acme',
      model: 'SKU-1',
      specs: { typicalW: 12 },
      properties: {},
    };
    expect(cablePowerWPerEnd(staleVariant, stalePassiveCable)).toBe(0);
    expect(cableAssemblyPowerW(staleVariant, stalePassiveCable)).toBe(0);

    const lib = library({
      devices: [sw],
      racks: [frame],
      cableMedia: [stalePassiveCable],
      variants: [staleVariant],
    });

    const sw1 = newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 10, face: 'front' });
    const sw2 = newPlacement('sw2', sw.id, 'SW2', { kind: 'rack', position: 12, face: 'front' });
    sw1.portSettings['osfp/1'] = { reach: 'DAC', cableId: stalePassiveCable.id };
    sw2.portSettings['osfp/1'] = { reach: 'DAC', cableId: stalePassiveCable.id };
    const design = rackDesign({
      id: 'd1',
      name: 'Rack 1',
      templateId: frame.id,
      placements: [sw1, sw2],
      bomItems: { [stalePassiveCable.id]: staleVariant.id },
      cables: [
        {
          id: 'run1',
          mediaId: stalePassiveCable.id,
          lengthM: 3,
          quantity: 1,
          route: 'left',
          from: [{ placementId: 'sw1', portRef: 'osfp/1' }],
          to: [{ placementId: 'sw2', portRef: 'osfp/1' }],
        },
      ],
    });

    expect(computeRackMetrics(lib, design).typicalW).toBe(sw.power.typicalW * 2);
    const rackBom = buildRackBom(lib, design);
    expect(rackBom.find((l) => l.itemTypeId === stalePassiveCable.id)!.unitW).toBe(0);
    expect(bomToCsv(rackBom)).toContain('800G OSFP AEC (copy) 3 m,Cable,Acme SKU-1,1,,0,0');

    const layout = newLayout('dc1', 'DC 1');
    layout.colos[0]!.rows = [
      { id: 'row1', name: 'Row 1', tileCount: 4, tileWidthMm: 600, tileDepthMm: 1000, powerBudgetKw: 50, frontFacing: 'east' },
    ];
    layout.colos[0]!.sequence = ['row1'];
    layout.assignments = [{ id: 'a1', rowId: 'row1', startTile: 0, designId: design.id, label: 'R1' }];
    layout.bomItems = { [stalePassiveCable.id]: staleVariant.id };
    const designs = (id: string) => (id === design.id ? design : undefined);
    expect(computeDcMetrics(lib, designs, layout).typicalW).toBe(sw.power.typicalW * 2);
    expect(buildDcBom(lib, designs, layout).find((l) => l.itemTypeId === stalePassiveCable.id)!.unitW).toBe(0);

    const topo = parseVirtual(`device_set_groups:
  a: { role: tor, count: 1, device_type: ${sw.id}, ports: { up: p1 } }
  b: { role: leaf, count: 1, device_type: ${sw.id}, ports: { down: p1 } }
topo:
  - { name: a-b, from: { group: a, ports: up }, to: { group: b, ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: ${stalePassiveCable.id} }
`);
    const topoBom = estimateTopoBom(lib, topo, { items: { [stalePassiveCable.id]: staleVariant.id } }, topoHardware(lib, topo));
    expect(topoBom.cableBom[0]!.unitW).toBe(0);
    expect(topoBom.cableBom[0]!.totalW).toBe(0);
    expect(unifiedTopoBomToCsv(lib, topoBom)).toContain('800G OSFP AEC (copy),Cable,Acme SKU-1,1,a-b 1,0,0');
  });

  it('flags Typical W > Max W on vendor SKUs and raises effective Max W for rack and DC facility checks', () => {
    const sw = device({
      id: 'acme-edge-switch',
      name: 'Acme Edge Switch',
      power: { typicalW: 300, maxW: 500 },
    });
    const psuShelf = device({
      id: 'acme-750w-pdu',
      name: 'Acme 750W Rack PDU',
      category: 'pdu',
      height: { units: 1 },
      power: { typicalW: 0, maxW: 0, capacityW: 750 },
    });
    const skuInheritedLowMax: ItemVariant = {
      id: 'acme-sku-100',
      name: 'Acme SKU-100',
      target: 'device',
      itemId: sw.id,
      vendor: 'Acme',
      model: 'SKU-100',
      properties: {},
      specs: { typicalW: 900 },
    };
    const skuExplicitLowMax: ItemVariant = {
      ...skuInheritedLowMax,
      id: 'acme-sku-200',
      name: 'Acme SKU-200',
      model: 'SKU-200',
      specs: { typicalW: 900, maxW: 600 },
    };
    const skuValidMax: ItemVariant = {
      ...skuInheritedLowMax,
      id: 'acme-sku-300',
      name: 'Acme SKU-300',
      model: 'SKU-300',
      specs: { typicalW: 900, maxW: 1200 },
    };
    const genericSku: ItemVariant = {
      id: genericVariantId(sw.id),
      name: `Generic ${sw.name}`,
      target: 'device',
      itemId: sw.id,
      vendor: 'Generic',
      model: sw.name,
      properties: {},
    };
    const rack700W = rackFrame({ id: 'acme-700w-rack', name: 'Acme 700W Rack', maxPowerW: 700 });
    const lib = library({
      devices: [sw, psuShelf],
      racks: [rack700W],
      variants: [skuInheritedLowMax, skuExplicitLowMax, skuValidMax],
    });

    expect(configuredDeviceMaxW(sw, skuInheritedLowMax)).toBe(500);
    expect(deviceTypicalW(sw, skuInheritedLowMax)).toBe(900);
    expect(deviceMaxW(sw, skuInheritedLowMax)).toBe(900);
    expect(withItemSpecs(sw, skuInheritedLowMax).power).toEqual({ typicalW: 900, maxW: 900 });
    expect(configuredDeviceMaxW(sw, skuExplicitLowMax)).toBe(600);
    expect(deviceMaxW(sw, skuExplicitLowMax)).toBe(900);

    expect(validateItemVariant(lib, skuInheritedLowMax)).toEqual(['Max power is below typical power']);
    expect(validateItemVariant(lib, skuExplicitLowMax)).toEqual(['Max power is below typical power']);
    expect(validateItemVariant(lib, skuValidMax)).toEqual([]);
    expect(validateItemVariant(lib, genericSku)).toEqual([]);

    const design = rackDesign({
      id: 'edge-rack',
      name: 'Edge Rack',
      templateId: rack700W.id,
      abbr: 'EDG',
      placements: [
        newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('pdu1', psuShelf.id, 'PDU1', { kind: 'rack', position: 2, face: 'rear' }),
      ],
      bomItems: { [sw.id]: skuInheritedLowMax.id },
    });
    const rm = computeRackMetrics(lib, design);
    expect(rm.typicalW).toBe(900);
    expect(rm.maxW).toBe(900);
    expect(rm.warnings).toContain('Max power 900 W exceeds rack rating 700 W');
    expect(rm.warnings).toContain('Max power 900 W exceeds supply capacity 750 W');

    const stepAisle = addAisleAfter(newLayout('dc-1', 'DC 1'));
    const hotAisleId = stepAisle.id!;
    const stepRow = addRowAfter(stepAisle.layout, hotAisleId);
    const rowId = stepRow.id!;
    const dcLayout: DcLayout = {
      ...withColo(stepRow.layout, {
        aisles: stepRow.layout.colos[0]!.aisles.map((a) => (a.id === hotAisleId ? { ...a, kind: 'hot' as const } : a)),
        rows: stepRow.layout.colos[0]!.rows.map((r) => (r.id === rowId ? { ...r, frontFacing: 'east' as const, tileCount: 10 } : r)),
        facilities: [
          { ...newFacility('pdu-1', 'pdu', 0, 0, 'PDU 1'), capacityKw: 0.7, rowIds: [rowId] },
          { ...newFacility('cooling-1', 'cooling', 2000, 0, 'Cooling 1'), capacityKw: 0.7, aisleIds: [hotAisleId] },
        ],
      }),
      assignments: [{ id: 'a1', rowId, startTile: 0, designId: design.id, label: 'EDG1' }],
    };
    const designs = (id: string) => (id === design.id ? design : undefined);

    const loads = computeFacilityLoads(lib, designs, dcLayout);
    expect(loads.rowDemandKw.get(rowId)).toBeCloseTo(0.9);
    expect(loads.aisleHeatKw.get(hotAisleId)).toBeCloseTo(0.9);
    expect(loads.warnings).toContain('PDU 1: feeds 0.9 kW but max is 0.7 kW');
    expect(loads.warnings).toContain('Cooling 1: cools 0.9 kW but max is 0.7 kW');

    const dm = computeDcMetrics(lib, designs, dcLayout);
    expect(dm.typicalW).toBe(900);
    expect(dm.maxW).toBe(900);
    expect(dm.rows[0]?.demandKw).toBeCloseTo(0.9);
    expect(dm.warnings).toContain('PDU 1: feeds 0.9 kW but max is 0.7 kW');
    expect(dm.warnings).toContain('Cooling 1: cools 0.9 kW but max is 0.7 kW');
  });

  it('synthesizes a Generic default variant for each item type, appends project variants, and respects hidden generic ids', () => {
    const sw = device({ id: 'sw-osfp', name: 'Test Switch' });
    const acme = {
      id: 'a1',
      name: 'Acme X',
      target: 'device' as const,
      itemId: sw.id,
      vendor: 'Acme',
      model: 'SW-6400',
      properties: { lead: 12 },
    };

    const emptyLib = library({ devices: [sw] });
    expect(emptyLib.variants.defaultOf(sw.id)).toMatchObject({
      id: `${sw.id}--generic`,
      vendor: 'Generic',
      target: 'device',
    });
    expect(emptyLib.variants.defaultOf('osfp-800g-2xdr4')?.target).toBe('optic');
    expect(emptyLib.variants.defaultOf('mpo8-smf')?.target).toBe('cable');

    const withAcme = library({ devices: [sw], variants: [acme] });
    expect(withAcme.variants.of(sw.id).map((v) => v.id)).toEqual([`${sw.id}--generic`, 'a1']);
    expect(withAcme.variants.defaultOf(sw.id)?.id).toBe(`${sw.id}--generic`);

    const deletedGeneric = library({
      devices: [sw],
      variants: [acme],
      hiddenBuiltins: [`${sw.id}--generic`],
    });
    expect(deletedGeneric.variants.of(sw.id).map((v) => v.id)).toEqual(['a1']);
  });

  it('handles 0 W overrides, unset active cable powerWPerEnd, and passive cable safety in withOpticSpecs and withCableSpecs', () => {
    const optic: OpticDefinition = {
      schema: OPTIC_SCHEMA,
      id: 'opt-1',
      name: 'Optic 1',
      formFactor: 'OSFP',
      reach: 'DR8',
      reachM: 500,
      speedGbps: 800,
      packaging: 'module',
      fiberConnector: 'MPO-12',
      powerW: 14,
    };
    const zeroOpticSku: ItemVariant = {
      id: 'opt-1-zero',
      name: 'Zero Optic',
      target: 'optic',
      itemId: optic.id,
      vendor: 'Acme',
      model: 'OPT-0',
      properties: {},
      specs: { typicalW: 0, weightKg: 0.08 },
    };
    expect(withOpticSpecs(optic, undefined)).toBe(optic);
    expect(withOpticSpecs(optic, zeroOpticSku)).toEqual({ ...optic, powerW: 0, weightKg: 0.08 });

    const unsetAec: CableMedia = {
      schema: CABLE_SCHEMA,
      id: 'aec-unset',
      name: 'Unset AEC',
      type: 'aec',
      speedGbps: 800,
      color: '#0ea5e9',
      mapping: 'straight',
      ends: { a: { count: 1, connector: 'OSFP' }, b: { count: 1, connector: 'OSFP' } },
    };
    const aecSku5W: ItemVariant = {
      id: 'aec-5w',
      name: 'AEC 5W',
      target: 'cable',
      itemId: unsetAec.id,
      vendor: 'Acme',
      model: 'AEC-5',
      properties: {},
      specs: { typicalW: 5 },
    };
    const aecSku0W: ItemVariant = { ...aecSku5W, id: 'aec-0w', specs: { typicalW: 0 } };
    expect(withCableSpecs(unsetAec, aecSku5W).powerWPerEnd).toBe(5);
    expect(withCableSpecs({ ...unsetAec, powerWPerEnd: 3.5 }, aecSku0W).powerWPerEnd).toBeUndefined();

    const passiveCable: CableMedia = { ...unsetAec, id: 'smf-1', type: 'fiber-sm' };
    expect(withCableSpecs(passiveCable, aecSku5W)).toBe(passiveCable);
  });
});
