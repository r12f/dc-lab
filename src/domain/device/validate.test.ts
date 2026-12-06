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

  it('flags negative PDU voltage and input current', () => {
    const pdu = device({
      id: 'pdu-3ph',
      category: 'pdu',
      height: { units: 0 },
      pdu: { phases: 3, voltageV: 415, inputCurrentA: 60, inputPlug: 'IEC 60309 60A' },
    });
    expect(validateDevice(pdu)).toEqual([]);
    expect(
      validateDevice({
        ...pdu,
        pdu: { ...pdu.pdu!, voltageV: -415, inputCurrentA: -60 },
      }),
    ).toEqual(['PDU voltage must be >= 0', 'PDU input current must be >= 0']);
  });
});
