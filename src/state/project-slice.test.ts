import { describe, expect, it } from 'vitest';
import { create } from 'zustand';
import { newFacility, newLayout, withColo } from '../domain/layout/factory';
import { device } from '../test/builders';
import { createProjectSlice, type ProjectSlice } from './project-slice';

describe('ProjectSlice device category normalization', () => {
  it('strips cooling fields on category change and clears incompatible layout facility deviceId', () => {
    const useStore = create<ProjectSlice>()((...a) => createProjectSlice(...a));
    const customCdu = device({
      id: 'custom-cdu',
      category: 'cdu',
      cooling: { capacityKw: 7, pumpW: 1200 },
    });
    useStore.getState().upsert('devices', customCdu);
    useStore.getState().upsert(
      'layouts',
      withColo(newLayout('l1', 'Layout 1'), {
        facilities: [{ ...newFacility('f1', 'cooling', 0, 0, 'CRAH 1'), deviceId: 'custom-cdu' }],
      }),
    );

    useStore.getState().upsert('devices', { ...customCdu, category: 'switch' });
    const stored = useStore.getState().project.devices.find((d) => d.id === 'custom-cdu')!;
    expect('cooling' in stored).toBe(false);
    expect(useStore.getState().project.layouts[0]!.colos[0]!.facilities[0]!.deviceId).toBeUndefined();
  });
});
