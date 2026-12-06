import { describe, expect, it } from 'vitest';
import { device } from '../../test/builders';
import type { DeviceDefinition } from './types';
import { validateDevice } from './validate';

describe('validateDevice', () => {
  it('flags 0U height on categories that do not allow 0U mounting', () => {
    const sw = device({ id: 'sw', category: 'switch', height: { units: 1 } });
    expect(validateDevice(sw)).toEqual([]);

    const zeroUSwitch: DeviceDefinition = { ...sw, height: { units: 0, system: 'RU' } };
    expect(validateDevice(zeroUSwitch)).toContain('Switch height must be at least 1 RU');
  });
});
