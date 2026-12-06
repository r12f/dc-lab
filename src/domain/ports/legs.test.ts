import { describe, expect, it } from 'vitest';
import { device, library, portGroup } from '../../test/builders';
import { resolvePort } from '../device/port-settings';
import { legMode, legReach, portLegs } from './legs';

describe('port legs', () => {
  const osfpSwitch = device({
    id: 'sw-osfp',
    ports: [
      portGroup({
        id: 'osfp',
        formFactor: 'OSFP',
        count: 4,
        speedGbps: 800,
        lanes: 8,
        breakoutModes: ['1x800G', '2x400G', '8x100G'],
      }),
    ],
  });
  const mgmtSwitch = device({
    id: 'sw-mgmt',
    ports: [portGroup({ id: 'rj45', role: 'mgmt', formFactor: 'RJ45', count: 4, speedGbps: 1, lanes: 1 })],
  });
  const lib = library({ devices: [osfpSwitch, mgmtSwitch] });

  it('splits mode and reach across multi-connector optics', () => {
    expect(legMode('8x100G', 2)).toBe('4x100G');
    expect(legMode('1x800G', 2)).toBe('400G');
    expect(legMode('2x400G', 2)).toBe('400G');
    expect(legReach('2xDR4', 2)).toBe('DR4');
    expect(legReach('DR8', 1)).toBe('DR8');

    const resolved = resolvePort(lib, osfpSwitch, 'osfp/1', {
      id: 'p',
      name: 'p',
      groupDefaults: { osfp: { mode: '8x100G', reach: '2xDR4' } },
      overrides: {},
    });
    expect(portLegs(osfpSwitch.ports[0]!, resolved).map((l) => l.label)).toEqual([
      '4x100G DR4 MPO-12F',
      '4x100G DR4 MPO-12F',
    ]);
  });

  it('represents a port without an optic as a single unindexed leg on the port connector', () => {
    const rj45 = mgmtSwitch.ports[0]!;
    const legs = portLegs(rj45, resolvePort(lib, mgmtSwitch, 'rj45/1'));
    expect(legs).toHaveLength(1);
    expect(legs[0]!.index).toBeUndefined();
    expect(legs[0]).toMatchObject({ connector: 'RJ45', mode: '1G' });
  });
});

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

  it('exposes two indexed legs on a fiber port with two stacked MMC-16 connectors', () => {
    const g = portGroup({
      id: 'fm1',
      label: 'M1',
      formFactor: 'MMC-16',
      count: 10,
      speedGbps: 0,
      lanes: 32,
      rows: 3,
      cableGender: 'male',
      connectorsPerPort: 2,
      connectorLayout: 'stacked',
    });
    expect(portLegs(g, { mode: '' } as never).map((l) => [l.index, l.label])).toEqual([
      [1, 'MMC-16M'],
      [2, 'MMC-16M'],
    ]);
  });
});
