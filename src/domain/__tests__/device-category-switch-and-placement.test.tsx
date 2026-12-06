import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { create } from 'zustand';
import { SHIPPED_CATALOG, emptyProjectWithTestDevices, CATALOG_DEVICE_FIXTURES } from './catalog-fixture';
import { Library } from '../library/library';
import * as categoriesMod from '../device/categories';
import type { DeviceDefinition } from '../device/types';
import { validateDevice } from '../device/validate';
import { deviceMaxW, deviceTypicalW, withItemSpecs } from '../items/variants';
import { newDesign } from '../design/factory';
import { newPlacement, placementProblem } from '../design/placement';
import { computeRackMetrics } from '../design/metrics';
import { designIssues } from '../design/issues';
import { buildRackBom } from '../bom/rack-bom';
import { bomToCsv } from '../bom/csv';
import { DeviceGeneralForm } from '../../features/devices/device-general-form';
import { createProjectSlice, type ProjectSlice } from '../../state/project-slice';
import { newFacility, newLayout, withColo } from '../layout/factory';

describe('Devices Category switching normalization, non-0U height enforcement, and room-level PDU rack validation', () => {
  it('clears hidden cooling, power.capacityW, and pdu fields and clamps 0U height when switching Category', () => {
    const normalize = (categoriesMod as unknown as {
      normalizeDeviceForCategory?: (d: DeviceDefinition) => DeviceDefinition;
    }).normalizeDeviceForCategory;
    expect(typeof normalize).toBe('function');

    // 1. CDU (7 kW, 1200 W pump) -> Switch (500 W typical, 600 W max)
    const cduCopy: DeviceDefinition = {
      ...structuredClone(CATALOG_DEVICE_FIXTURES.find((d) => d.id === 'cdu-in-rack-7kw')!),
      id: 'cdu-copy',
      name: 'In-Rack CDU (copy)',
      cooling: { capacityKw: 7, pumpW: 1200 },
    };
    const asSwitch = normalize!({
      ...cduCopy,
      category: 'switch',
      power: { ...cduCopy.power, typicalW: 500, maxW: 600 },
    });
    expect('cooling' in asSwitch).toBe(false);
    expect(JSON.stringify(asSwitch)).not.toContain('cooling');
    expect(JSON.stringify(asSwitch)).not.toContain('pumpW');

    const project = { ...emptyProjectWithTestDevices(), devices: [...CATALOG_DEVICE_FIXTURES, asSwitch] };
    const lib = new Library(SHIPPED_CATALOG, project);
    const design = {
      ...newDesign('d1', 'New rack design', 'network-42ru-600', 'NET'),
      placements: [newPlacement('p1', asSwitch.id, 'SW1', { kind: 'rack', position: 1, face: 'front' })],
    };
    const metrics = computeRackMetrics(lib, design);
    expect(metrics.typicalW).toBe(500);
    expect(metrics.maxW).toBe(600);
    expect(metrics.coolingCapacityKw).toBe(0);

    const bom = buildRackBom(lib, design);
    const swLine = bom.find((l) => l.itemTypeId === asSwitch.id)!;
    expect(swLine.unitW).toBe(500);
    const csv = bomToCsv(bom, project.propertyDefs);
    expect(csv).toContain(',1,,500,500,SW1');
    expect(csv).not.toContain('1700');

    // 2. 0U vertical PDU (34.6 kW capacity, 3-phase PDU input, 0 RU) -> Switch
    const vPduCopy: DeviceDefinition = {
      ...structuredClone(CATALOG_DEVICE_FIXTURES.find((d) => d.id === 'pdu-vertical-3ph')!),
      id: 'vpdu-copy',
      name: 'Vertical PDU (copy)',
    };
    expect(vPduCopy.height.units).toBe(0);
    expect(vPduCopy.power.capacityW).toBeGreaterThan(0);
    expect(vPduCopy.pdu).toBeDefined();

    const pduAsSwitch = normalize!({ ...vPduCopy, category: 'switch' });
    expect(pduAsSwitch.height.units).toBe(1);
    expect('capacityW' in pduAsSwitch.power).toBe(false);
    expect('pdu' in pduAsSwitch).toBe(false);

    // 3. PDU -> PDU (room-level) keeps supply capacityW (suppliesPower: true) while clearing rack PDU input
    const pduAsRoomPdu = normalize!({ ...vPduCopy, category: 'dc-pdu' });
    expect(pduAsRoomPdu.height.units).toBe(0);
    expect(pduAsRoomPdu.power.capacityW).toBe(vPduCopy.power.capacityW);
    expect('pdu' in pduAsRoomPdu).toBe(false);
  });

  it('defensively ignores stale cooling specs on non-cooling categories in deviceTypicalW, deviceMaxW, withItemSpecs, and computeRackMetrics', () => {
    const staleSwitch: DeviceDefinition = {
      ...structuredClone(CATALOG_DEVICE_FIXTURES.find((d) => d.id === 'switch-48x1g-mgmt')!),
      id: 'stale-switch',
      power: { typicalW: 500, maxW: 600 },
      cooling: { capacityKw: 7, pumpW: 1200 },
    };
    expect(deviceTypicalW(staleSwitch)).toBe(500);
    expect(deviceMaxW(staleSwitch)).toBe(600);
    expect(withItemSpecs(staleSwitch, undefined).power).toEqual({ typicalW: 500, maxW: 600 });

    const lib = new Library(SHIPPED_CATALOG, { ...emptyProjectWithTestDevices(), devices: [...CATALOG_DEVICE_FIXTURES, staleSwitch] });
    const design = {
      ...newDesign('d1', 'Rack 1', 'network-42ru-600', 'R1'),
      placements: [newPlacement('p1', staleSwitch.id, 'SW1', { kind: 'rack', position: 1, face: 'front' })],
    };
    const m = computeRackMetrics(lib, design);
    expect(m.typicalW).toBe(500);
    expect(m.maxW).toBe(600);
    expect(m.coolingCapacityKw).toBe(0);
  });

  it('enforces min=1 Height on non-0U categories in DeviceGeneralForm and flags 0U non-allowsZeroU devices in validateDevice while keeping shipped catalog valid', () => {
    for (const d of CATALOG_DEVICE_FIXTURES) {
      expect(validateDevice(d)).toEqual([]);
    }

    const sw = CATALOG_DEVICE_FIXTURES.find((d) => d.id === 'switch-64x800g-osfp')!;
    const vPdu = CATALOG_DEVICE_FIXTURES.find((d) => d.id === 'pdu-vertical-3ph')!;

    const swHtml = renderToStaticMarkup(<DeviceGeneralForm device={sw} onChange={() => {}} />);
    expect(swHtml).toMatch(/<span class="field-label">Height<\/span><input type="number"[^>]*min="1"/);

    const pduHtml = renderToStaticMarkup(<DeviceGeneralForm device={vPdu} onChange={() => {}} />);
    expect(pduHtml).toMatch(/<span class="field-label">Height<\/span><input type="number"[^>]*min="0"/);

    const zeroUSwitch: DeviceDefinition = { ...sw, height: { units: 0, system: 'RU' } };
    expect(validateDevice(zeroUSwitch)).toContain('Switch height must be at least 1 RU');
  });

  it('flags PDU (room-level) facility devices and 0U non-allowsZeroU devices mounted in Rack Designer rails or sidepods', () => {
    const roomPdu: DeviceDefinition = {
      ...structuredClone(CATALOG_DEVICE_FIXTURES.find((d) => d.id === 'cdu-in-rack-7kw')!),
      id: 'room-pdu-copy',
      category: 'dc-pdu',
      cooling: undefined,
    };
    const zeroUSwitch: DeviceDefinition = {
      ...structuredClone(CATALOG_DEVICE_FIXTURES.find((d) => d.id === 'switch-48x1g-mgmt')!),
      id: 'zero-u-switch',
      height: { units: 0, system: 'RU' },
    };

    const project = { ...emptyProjectWithTestDevices(), devices: [...CATALOG_DEVICE_FIXTURES, roomPdu, zeroUSwitch] };
    const lib = new Library(SHIPPED_CATALOG, project);

    const design = {
      ...newDesign('d1', 'New rack design', 'network-48ru-600-sidepods', 'NET'),
      placements: [
        newPlacement('p1', roomPdu.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
      ],
    };

    const prob = placementProblem(lib, design, roomPdu, design.placements[0].mount, 'p1');
    expect(prob).toMatch(/PDU \(room-level\).*room-level/i);
    expect(
      placementProblem(lib, design, roomPdu, { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
    ).toMatch(/PDU \(room-level\).*room-level/i);

    const metrics = computeRackMetrics(lib, design);
    expect(metrics.warnings.some((w) => w.startsWith('SW1:') && /room-level/i.test(w))).toBe(true);
    const issues = designIssues(lib, design);
    expect(issues.count).toBe(1);
    expect(issues.placements.get('p1')?.[0]).toMatch(/room-level/i);

    expect(
      placementProblem(lib, design, zeroUSwitch, { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
    ).toBe('Switch height must be at least 1 RU');
  });

  it('normalizes device category fields in ProjectSlice upsert/update and clears incompatible DC Layout facility deviceId', () => {
    const useStore = create<ProjectSlice>()((...a) => createProjectSlice(...a));
    const customCdu: DeviceDefinition = {
      ...structuredClone(CATALOG_DEVICE_FIXTURES.find((d) => d.id === 'cdu-in-rack-7kw')!),
      id: 'custom-cdu',
      cooling: { capacityKw: 7, pumpW: 1200 },
    };
    useStore.getState().upsert('devices', customCdu);
    useStore.getState().upsert('layouts', withColo(newLayout('l1', 'Layout 1'), {
      facilities: [{ ...newFacility('f1', 'cooling', 0, 0, 'CRAH 1'), deviceId: 'custom-cdu' }],
    }));

    // Switch custom-cdu to category 'switch' via upsert
    useStore.getState().upsert('devices', { ...customCdu, category: 'switch' });
    const stored = useStore.getState().project.devices.find((d) => d.id === 'custom-cdu')!;
    expect('cooling' in stored).toBe(false);
    expect(useStore.getState().project.layouts[0]!.colos[0]!.facilities[0]!.deviceId).toBeUndefined();
  });
});
