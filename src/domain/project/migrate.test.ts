import { describe, expect, it } from 'vitest';
import { withPassThrough } from '../device/ports';
import type { DeviceDefinition } from '../device/types';
import { migrateCable, migrateDevice } from './migrate';

describe('legacy device and cable migrations', () => {
  it('migrates legacy front and rear patch-panel copies into front pass-through groups and leaves asymmetric panels untouched', () => {
    const grp = (id: string, face: string, gender: string) => ({
      id,
      label: id,
      role: 'data',
      formFactor: 'MPO-8',
      count: 6,
      speedGbps: 0,
      lanes: 8,
      face,
      rows: 1,
      breakoutModes: [],
      cableGender: gender,
    });
    const old = {
      id: 'pp',
      name: 'PP',
      category: 'patch-panel',
      ports: [grp('f1', 'front', 'female'), grp('f2', 'front', 'female'), grp('r1', 'rear', 'male'), grp('r2', 'rear', 'male')],
      breakoutProfiles: [],
    };
    const migrated = migrateDevice(old) as unknown as DeviceDefinition;
    expect(migrated.ports.map((g) => [g.id, g.passThrough?.rearId, g.passThrough?.rearCableGender])).toEqual([
      ['f1', 'r1', 'male'],
      ['f2', 'r2', 'male'],
    ]);
    const shown = withPassThrough(migrated);
    expect(shown.ports.filter((g) => g.face === 'rear').map((g) => g.id)).toEqual(['r1', 'r2']);

    const odd = { ...old, ports: [grp('f1', 'front', 'female'), { ...grp('r1', 'rear', 'male'), count: 4 }] };
    expect((migrateDevice(odd) as unknown as DeviceDefinition).ports.some((g) => g.passThrough)).toBe(false);
  });

  it('migrates legacy port gender field to cableGender', () => {
    const migrated = migrateDevice({
      id: 'x',
      ports: [{ id: 'f', formFactor: 'MMC-16', role: 'data', gender: 'male' }],
      breakoutProfiles: [],
    });
    const ports = migrated.ports as Record<string, unknown>[];
    expect(ports[0]).toMatchObject({ cableGender: 'male' });
    expect(ports[0]!.gender).toBeUndefined();
  });

  it('resets stale shuffle mapping on non-fiber DAC cables to straight', () => {
    const migrated = migrateCable({
      schema: 'dc-lab/cable@1',
      id: 'dac-stale',
      name: '800G 4x OSFP DAC',
      type: 'copper-dac',
      speedGbps: 800,
      mapping: 'shuffle',
      color: '#38bdf8',
      ends: {
        a: { count: 4, connector: 'OSFP' },
        b: { count: 4, connector: 'OSFP' },
      },
    });
    expect(migrated.mapping).toBe('straight');
  });
});
