import { describe, expect, it } from 'vitest';
import { device, portGroup } from '../../test/builders';
import { effectiveMode, findProfile, isModeAllowed, modesOf, validateProfile } from './breakout';

describe('breakout profiles and modes', () => {
  const osfpGroup = portGroup({
    id: 'osfp',
    formFactor: 'OSFP',
    count: 4,
    speedGbps: 800,
    lanes: 8,
    breakoutModes: ['1x800G', '2x400G', '4x200G', '8x100G'],
  });
  const sw = device({
    id: 'sw-osfp',
    ports: [osfpGroup],
    breakoutProfiles: [
      { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
      { id: 'all-2x400g', name: 'All 2x400G', groupDefaults: { osfp: { mode: '2x400G' } }, overrides: {} },
      {
        id: 'mixed',
        name: 'Mixed',
        groupDefaults: { osfp: { mode: '1x800G' } },
        overrides: { 'osfp/1': { mode: '8x100G' }, 'osfp/2': { mode: '4x200G' } },
      },
    ],
    defaultProfileId: 'default',
  });

  it('returns the default breakout profile when none is selected and resolves named profiles', () => {
    expect(findProfile(sw)?.id).toBe('default');
    expect(findProfile(sw, 'all-2x400g')?.id).toBe('all-2x400g');
    expect(findProfile(sw, 'mixed')?.id).toBe('mixed');
  });

  it('allows declared modes that fit native speed and rejects oversized modes', () => {
    expect(isModeAllowed(osfpGroup, '8x100G')).toBe(true);
    expect(isModeAllowed(osfpGroup, '1x800G')).toBe(true);
    expect(isModeAllowed(osfpGroup, '8x200G')).toBe(false);
  });

  it('resolves per-port overrides over group defaults and explicit overrides over profile settings', () => {
    const mixed = findProfile(sw, 'mixed')!;
    expect(effectiveMode(sw, 'osfp/1', mixed)).toBe('8x100G');
    expect(effectiveMode(sw, 'osfp/2', mixed)).toBe('4x200G');
    expect(effectiveMode(sw, 'osfp/3', mixed)).toBe('1x800G');
    expect(effectiveMode(sw, 'osfp/3', mixed, '2x400G')).toBe('2x400G');
  });

  it('validates breakout profiles against declared port group modes', () => {
    for (const profile of sw.breakoutProfiles) {
      expect(validateProfile(sw, profile)).toEqual([]);
    }
    const invalid = { id: 'bad', name: 'Bad', groupDefaults: { osfp: { mode: '8x200G' } }, overrides: {} };
    expect(validateProfile(sw, invalid).length).toBeGreaterThan(0);
  });

  it('lists native mode first followed by declared breakout modes in modesOf', () => {
    const qsfp28 = portGroup({
      id: 'q28',
      formFactor: 'QSFP28',
      count: 4,
      speedGbps: 100,
      lanes: 4,
      breakoutModes: ['2x50G', '4x25G', '4x10G'],
    });
    expect(modesOf(qsfp28)).toEqual(['1x100G', '2x50G', '4x25G', '4x10G', '1x40G']);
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
