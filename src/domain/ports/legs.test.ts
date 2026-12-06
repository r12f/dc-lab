import { describe, expect, it } from 'vitest';
import { device, library, portGroup } from '../../test/builders';
import { resolvePort } from '../device/port-settings';
import { portLegs } from './legs';

describe('portLegs', () => {
  it('exposes a single leg using the cage form factor when no optic is installed', () => {
    const sw = device({
      id: 'sw-osfp',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const lib = library({ devices: [sw] });
    const resolved = resolvePort(lib, sw, 'osfp/1', { id: 'p', name: 'P', groupDefaults: { osfp: { reach: '' } }, overrides: {} })!;
    expect(portLegs(resolved.group, resolved).map((l) => l.connector)).toEqual(['OSFP']);
  });
});
