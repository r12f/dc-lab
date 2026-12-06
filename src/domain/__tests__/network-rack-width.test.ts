import { describe, expect, it } from 'vitest';
import { normalizeProject } from '../project/serializer';

describe('network racks', () => {
  it('designs on the old 48RU 800 mm template move to the 600 mm one', () => {
    const p = normalizeProject({ rackDesigns: [{ id: 'd', name: 'D', templateId: 'network-48ru-800', placements: [], cables: [] }] });
    expect(p.rackDesigns[0].templateId).toBe('network-48ru-600');
  });
});
