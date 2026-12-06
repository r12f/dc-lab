import { describe, expect, it } from 'vitest';
import { device, library, portGroup } from '../../test/builders';
import { findProfile } from './breakout';
import { resolvePort } from './port-settings';

describe('resolvePort', () => {
  it('resolves the default mode and matching transceiver fiber connector from a device profile', () => {
    const srv = device({
      id: 'srv-q28',
      category: 'server',
      ports: [portGroup({ id: 'nic', formFactor: 'QSFP28', count: 1, speedGbps: 100, lanes: 4 })],
      breakoutProfiles: [
        { id: 'default', name: 'Default', groupDefaults: { nic: { mode: '1x100G', reach: 'PSM4' } }, overrides: {} },
      ],
    });
    const lib = library({ devices: [srv] });
    const resolved = resolvePort(lib, srv, 'nic/1', findProfile(srv))!;
    expect([resolved.mode, resolved.optic?.fiberConnector]).toEqual(['1x100G', 'MPO-12']);
  });

  it('resolves a default switch port at native max speed with an empty cage', () => {
    const sw = device({
      id: 'sw-osfp',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8, heatSink: 'IHS' })],
    });
    const lib = library({ devices: [sw] });
    const resolved = resolvePort(lib, sw, 'osfp/1', findProfile(sw))!;
    expect([resolved.mode, resolved.reach, resolved.optic]).toEqual(['1x800G', undefined, undefined]);
  });

  it('auto-picks an MPO optic for a DR-class default reach and matches reach-specific connectors', () => {
    const osfpSw = device({
      id: 'sw-osfp',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 8, speedGbps: 800, lanes: 8, heatSink: 'IHS' })],
      breakoutProfiles: [
        { id: 'default', name: 'Default', groupDefaults: { osfp: { reach: '2xDR4' } }, overrides: {} },
      ],
    });
    const qsfp28Sw = device({
      id: 'sw-qsfp28',
      ports: [portGroup({ id: 'qsfp28', formFactor: 'QSFP28', count: 4, speedGbps: 100, lanes: 4 })],
    });
    const lib = library({ devices: [osfpSw, qsfp28Sw] });

    const drDefault = resolvePort(lib, osfpSw, 'osfp/1', findProfile(osfpSw))!;
    expect(drDefault.optic?.fiberConnector).toMatch(/MPO/);

    const autoFr4 = resolvePort(lib, osfpSw, 'osfp/5', {
      id: 'fr4',
      name: 'FR4',
      groupDefaults: { osfp: { reach: '2xFR4' } },
      overrides: {},
    });
    expect(autoFr4?.optic?.id).toBe('osfp-800g-2xfr4-ihs');
    expect(autoFr4?.autoOptic).toBe(true);

    const at100g = (reach: string) =>
      resolvePort(lib, qsfp28Sw, 'qsfp28/1', {
        id: 'x',
        name: 'x',
        groupDefaults: { qsfp28: { reach } },
        overrides: {},
      })!.optic;
    expect(at100g('PSM4')?.fiberConnector).toBe('MPO-12');
    expect(at100g('DR1')?.fiberConnector).toBe('LC');
  });

  it('auto-picks a backward-compatible QSFP28 LR4 module in an 800G QSFP-DD cage at 100G', () => {
    const qddSw = device({
      id: 'sw-qdd',
      ports: [
        portGroup({
          id: 'qdd',
          formFactor: 'QSFP-DD',
          count: 4,
          speedGbps: 800,
          lanes: 8,
          breakoutModes: ['2x400G', '4x200G', '8x100G'],
        }),
      ],
      breakoutProfiles: [
        { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
        {
          id: 'mixed-compat',
          name: 'Mixed',
          groupDefaults: { qdd: { mode: '1x800G', reach: '2xFR4' } },
          overrides: { 'qdd/1': { mode: '1x100G', reach: 'LR4' } },
        },
      ],
    });
    const lib = library({ devices: [qddSw] });
    const profile = findProfile(qddSw, 'mixed-compat');

    const port1 = resolvePort(lib, qddSw, 'qdd/1', profile);
    expect(port1?.mode).toBe('1x100G');
    expect(port1?.optic?.id).toBe('qsfp28-100g-lr4');
    expect(resolvePort(lib, qddSw, 'qdd/3', profile)?.optic?.id).toBe('qsfpdd-800g-2xfr4');
  });

  it('resolves CPO engine ports with no optic module and ELSFP laser cages with laser modules', () => {
    const cpoSw = device({
      id: 'sw-cpo',
      ports: [
        portGroup({
          id: 'mpo',
          formFactor: 'MMC-16',
          count: 4,
          speedGbps: 800,
          lanes: 8,
          opticalEngine: 'cpo',
          cableGender: undefined,
          reaches: ['DR8', '2xDR4'],
          breakoutModes: ['2x400G'],
        }),
        portGroup({ id: 'els', role: 'laser', formFactor: 'ELSFP', count: 4 }),
      ],
      breakoutProfiles: [
        { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
        {
          id: 'all-2x400g-dr4',
          name: 'All 2x400G DR4',
          groupDefaults: {
            mpo: { mode: '2x400G', reach: '2xDR4', cableId: 'mmc-smf' },
            els: { opticId: 'elsfp-laser' },
          },
          overrides: {},
        },
      ],
    });
    const lib = library({ devices: [cpoSw] });
    const profile = findProfile(cpoSw, 'all-2x400g-dr4');

    const enginePort = resolvePort(lib, cpoSw, 'mpo/1', profile);
    expect(enginePort).toMatchObject({ mode: '2x400G', reach: '2xDR4', cableId: 'mmc-smf' });
    expect(enginePort?.optic).toBeUndefined();

    const laserPort = resolvePort(lib, cpoSw, 'els/1', profile);
    expect(laserPort?.optic?.id).toBe('elsfp-laser');
  });
});
