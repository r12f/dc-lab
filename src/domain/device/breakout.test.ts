import { describe, expect, it } from 'vitest';
import { device, portGroup } from '../../test/builders';
import { findProfile, modesOf } from './breakout';

describe('findProfile', () => {
  it('returns the default breakout profile when none is selected and resolves named profiles', () => {
    const sw = device({
      id: 'sw-osfp',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
      breakoutProfiles: [
        { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
        { id: 'all-2x400g', name: 'All 2x400G', groupDefaults: { osfp: { mode: '2x400G' } }, overrides: {} },
        { id: 'mixed', name: 'Mixed', groupDefaults: {}, overrides: { 'osfp/1': { mode: '2x400G' } } },
      ],
      defaultProfileId: 'default',
    });

    expect(findProfile(sw)?.id).toBe('default');
    expect(findProfile(sw, 'all-2x400g')?.id).toBe('all-2x400g');
    expect(findProfile(sw, 'mixed')?.id).toBe('mixed');
  });

  it('offers native speeds of compatible older modules in modesOf', () => {
    const qdd = portGroup({
      id: 'qdd',
      formFactor: 'QSFP-DD',
      speedGbps: 800,
      lanes: 8,
      breakoutModes: ['2x400G', '4x200G', '8x100G'],
    });
    expect(modesOf(qdd)).toEqual(expect.arrayContaining(['1x800G', '2x400G', '1x400G', '1x200G', '1x100G', '1x40G']));
  });
});
