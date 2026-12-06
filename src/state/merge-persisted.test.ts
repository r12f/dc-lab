import { describe, expect, it } from 'vitest';
import { project } from '../test/builders';
import { mergePersisted } from './merge-persisted';

describe('mergePersisted', () => {
  it('restores the module tab but ignores a project stored by older versions', () => {
    const old = {
      schema: 'dc-lab/project@1',
      name: 'Old',
      devices: [],
      racks: [],
      optics: [],
      cableMedia: [],
      rackDesigns: [],
      layouts: [],
    };
    const current = project();
    const state = mergePersisted({ project: old, tab: 'designer' }, { project: current, tab: 'devices' });
    expect(state.tab).toBe('designer');
    expect(state.project).toBe(current);
  });
});
