import { describe, expect, it } from 'vitest';
import { normalizeProject } from './serializer';

describe('normalizeProject legacy migrations', () => {
  it('migrates legacy connector and breakout fields on cable media to ends and mapping', () => {
    const normalized = normalizeProject({
      cableMedia: [
        { id: 'x', type: 'fiber-sm', connector: 'MPO-12', fiberCount: 8, breakout: { count: 4, connector: 'LC' }, color: '#fff' },
        { id: 'y', type: 'fiber-sm', connector: 'LC', color: '#fff' },
      ],
    });
    expect(normalized.cableMedia[0]).toMatchObject({
      mapping: 'straight',
      ends: { a: { count: 1, connector: 'MPO-12', fibers: 8 }, b: { count: 4, connector: 'LC', fibers: 2 } },
    });
    expect(normalized.cableMedia[1]!.ends).toEqual({
      a: { count: 1, connector: 'LC' },
      b: { count: 1, connector: 'LC' },
    });
  });

  it('defaults missing cable run route to left and initializes empty endpoints', () => {
    const normalized = normalizeProject({
      rackDesigns: [{ id: 'd', placements: [], cables: [{ id: 'c', lengthM: 3 }] }],
    });
    expect(normalized.rackDesigns[0]!.cables[0]).toMatchObject({ route: 'left', lengthM: 3, from: [], to: [] });
  });

  it('strips legacy cableId fields from loaded device breakout profiles', () => {
    const normalized = normalizeProject({
      devices: [
        {
          id: 'd',
          ports: [],
          breakoutProfiles: [{ id: 'a', groupDefaults: { g: { mode: '1x800G', cableId: 'x' } }, overrides: {} }],
        },
      ],
    });
    expect(normalized.devices[0]!.breakoutProfiles[0]!.groupDefaults.g).toEqual({ mode: '1x800G' });
  });
});
