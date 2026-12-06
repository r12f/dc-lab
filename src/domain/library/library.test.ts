import { describe, expect, it } from 'vitest';
import { device, project } from '../../test/builders';
import { Library } from './library';

describe('Library', () => {
  it('merges builtinProfiles onto builtin devices, applies hiddenBuiltins, and lets project items shadow builtins', () => {
    const builtinSw = device({ id: 'sw-builtin', name: 'Builtin Switch' });
    const hiddenSw = device({ id: 'sw-hidden', name: 'Hidden Switch' });
    const shadowSw = device({ id: 'sw-builtin', name: 'Project Switch' });

    const lib = new Library(
      { devices: [builtinSw, hiddenSw], racks: [], optics: [], cableMedia: [] },
      project(),
      [hiddenSw.id],
      {},
      {
        [builtinSw.id]: {
          breakoutProfiles: [
            { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
            { id: 'custom', name: 'Custom', groupDefaults: { data: { mode: '2x400G' } }, overrides: {} },
          ],
          defaultProfileId: 'custom',
        },
      },
    );

    expect(lib.devices.get(hiddenSw.id)).toBeUndefined();
    expect(lib.devices.sourceOf(builtinSw.id)).toBe('builtin');
    expect(lib.devices.get(builtinSw.id)?.defaultProfileId).toBe('custom');

    const shadowed = new Library(
      { devices: [builtinSw], racks: [], optics: [], cableMedia: [] },
      project({ devices: [shadowSw] }),
    );
    expect(shadowed.devices.sourceOf(builtinSw.id)).toBe('project');
    expect(shadowed.devices.get(builtinSw.id)?.name).toBe('Project Switch');
  });
});
