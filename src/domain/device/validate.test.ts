import { describe, expect, it } from 'vitest';
import { device, portGroup } from '../../test/builders';
import type { DeviceDefinition } from './types';
import { validateDevice } from './validate';

describe('validateDevice', () => {
  it('flags 0U height on categories that do not allow 0U mounting', () => {
    const sw = device({ id: 'sw', category: 'switch', height: { units: 1 } });
    expect(validateDevice(sw)).toEqual([]);

    const zeroUSwitch: DeviceDefinition = { ...sw, height: { units: 0, system: 'RU' } };
    expect(validateDevice(zeroUSwitch)).toContain('Switch height must be at least 1 RU');
  });

  it('flags colliding and blank pass-through other-face group ids', () => {
    const clash = device({
      id: 'pp-clash',
      category: 'patch-panel',
      ports: [
        portGroup({ id: 'ports', label: 'PORTS', formFactor: 'LC', count: 8, speedGbps: 0, lanes: 1, passThrough: { rearId: 'rear' } }),
        portGroup({ id: 'ports-2', label: 'PORTS-2', formFactor: 'LC', count: 8, speedGbps: 0, lanes: 1, passThrough: { rearId: 'rear' } }),
      ],
    });
    expect(validateDevice(clash)).toContain('PORTS-2: other-face id "rear" is already used');

    const blankRear: DeviceDefinition = {
      ...clash,
      ports: [{ ...clash.ports[0]!, passThrough: { rearId: '' } }],
    };
    expect(validateDevice(blankRear)).toContain('PORTS: other-face group id is required');
  });
});
