import { describe, expect, it } from 'vitest';
import { device, library, project, rackDesign, rackFrame } from '../../test/builders';
import { bomToCsv } from '../bom/csv';
import { buildRackBom } from '../bom/rack-bom';
import { computeRackMetrics } from '../design/metrics';
import { newPlacement } from '../design/placement';
import { canBeRepeatable, categoryFolder, isRepeatable, normalizeDeviceForCategory, traitsOf } from './categories';
import { DEVICE_TEMPLATES } from './templates';

describe('normalizeDeviceForCategory', () => {
  it('clears category-incompatible cooling, supply capacity, and PDU fields and clamps 0U height', () => {
    const frame = rackFrame({ id: 'rack-42', units: 42 });
    const cdu = device({
      id: 'cdu-copy',
      name: 'In-Rack CDU (copy)',
      category: 'cdu',
      height: { units: 4 },
      cooling: { capacityKw: 7, pumpW: 1200 },
    });

    const asSwitch = normalizeDeviceForCategory({
      ...cdu,
      category: 'switch',
      power: { ...cdu.power, typicalW: 500, maxW: 600 },
    });
    expect('cooling' in asSwitch).toBe(false);
    expect(JSON.stringify(asSwitch)).not.toContain('cooling');
    expect(JSON.stringify(asSwitch)).not.toContain('pumpW');

    const proj = project({ devices: [asSwitch], racks: [frame] });
    const lib = library(proj);
    const design = rackDesign({
      id: 'd1',
      templateId: frame.id,
      placements: [newPlacement('p1', asSwitch.id, 'SW1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const metrics = computeRackMetrics(lib, design);
    expect(metrics.typicalW).toBe(500);
    expect(metrics.maxW).toBe(600);
    expect(metrics.coolingCapacityKw).toBe(0);

    const bom = buildRackBom(lib, design);
    expect(bom.find((l) => l.itemTypeId === asSwitch.id)?.unitW).toBe(500);
    const csv = bomToCsv(bom, proj.propertyDefs);
    expect(csv).toContain(',1,,500,500,SW1');
    expect(csv).not.toContain('1700');

    const vPdu = device({
      id: 'vpdu-copy',
      name: 'Vertical PDU (copy)',
      category: 'pdu',
      height: { units: 0 },
      power: { typicalW: 30, maxW: 50, capacityW: 34600 },
      pdu: { phases: 3, voltageV: 415, inputCurrentA: 48, inputPlug: 'IEC 60309 63A' },
    });
    expect(vPdu.height.units).toBe(0);
    expect(vPdu.power.capacityW).toBe(34600);
    expect(vPdu.pdu).toBeDefined();

    const pduAsSwitch = normalizeDeviceForCategory({ ...vPdu, category: 'switch' });
    expect(pduAsSwitch.height.units).toBe(1);
    expect('capacityW' in pduAsSwitch.power).toBe(false);
    expect('pdu' in pduAsSwitch).toBe(false);

    const pduAsRoomPdu = normalizeDeviceForCategory({ ...vPdu, category: 'dc-pdu' });
    expect(pduAsRoomPdu.height.units).toBe(0);
    expect(pduAsRoomPdu.power.capacityW).toBe(vPdu.power.capacityW);
    expect('pdu' in pduAsRoomPdu).toBe(false);
  });

  it('classifies filler categories under Misc, marks them repeatable by default, and exposes filler templates', () => {
    for (const c of ['blanking-panel', 'brush-panel', 'stiffener', 'reserved'] as const) {
      expect(isRepeatable({ category: c })).toBe(true);
      expect(categoryFolder(c)).toBe('Misc');
    }
    expect(categoryFolder('patch-panel')).toBe('Patch / Fiber Housing');
    expect(isRepeatable({ category: 'patch-panel' })).toBe(false);
    expect(traitsOf('reserved')).toMatchObject({ label: 'Empty (Reserved)', filler: 'reserved' });
    expect(DEVICE_TEMPLATES.map((t) => t.id)).toEqual(
      expect.arrayContaining(['blanking-panel', 'stiffener', 'brush-panel', 'reserved']),
    );

    const optInSwitch = device({ id: 'sw-var', category: 'switch', repeatable: true });
    const fixedBlanking = device({ id: 'bp-fixed', category: 'blanking-panel', repeatable: false });
    expect(isRepeatable(optInSwitch)).toBe(true);
    expect(isRepeatable(fixedBlanking)).toBe(false);

    const repPatch = device({ id: 'pp-2ru', category: 'patch-panel', height: { units: 2 }, repeatable: true });
    expect(canBeRepeatable(repPatch)).toBe(true);
    const asSidepod = normalizeDeviceForCategory({ ...repPatch, category: 'sidepod-patch-panel' });
    expect('repeatable' in asSidepod).toBe(false);
    expect(canBeRepeatable(asSidepod)).toBe(false);
    expect(isRepeatable({ ...asSidepod, repeatable: true })).toBe(false);

    const asZeroU = normalizeDeviceForCategory({ ...repPatch, height: { units: 0, system: 'RU' } });
    expect('repeatable' in asZeroU).toBe(false);
    expect(canBeRepeatable(asZeroU)).toBe(false);
    expect(isRepeatable({ ...asZeroU, repeatable: true })).toBe(false);

    const vPdu = device({ id: 'v-pdu', category: 'pdu', height: { units: 0 } });
    const dcPdu = device({ id: 'dc-pdu', category: 'dc-pdu', height: { units: 0 } });
    expect(isRepeatable({ ...vPdu, repeatable: true })).toBe(false);
    expect(isRepeatable({ ...dcPdu, height: { units: 2, system: 'RU' }, repeatable: true })).toBe(false);
  });
});
