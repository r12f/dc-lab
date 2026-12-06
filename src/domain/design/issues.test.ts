import { describe, expect, it } from 'vitest';
import { device, library, rackDesign } from '../../test/builders';
import { designIssues } from './issues';
import { newPlacement } from './placement';

describe('designIssues', () => {
  const sw2u = device({ id: 'sw-2u', height: { units: 2, system: 'RU' } });
  const ouShelf = device({ id: 'ps-ou', category: 'power-shelf', height: { units: 1, system: 'OU' } });
  const heavyLoad = device({
    id: 'load-8u',
    category: 'server',
    height: { units: 4, system: 'RU' },
    power: { typicalW: 9000, maxW: 12000 },
  });
  const lib = library({ devices: [sw2u, ouShelf, heavyLoad] });

  it('attaches overlap and unit-system errors to placements and power rating errors to the rack', () => {
    const d = rackDesign({
      id: 'd',
      templateId: 'network-42ru-600',
      placements: [
        newPlacement('a', sw2u.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('b', sw2u.id, 'SW2', { kind: 'rack', position: 2, face: 'front' }),
        newPlacement('c', ouShelf.id, 'PS1', { kind: 'rack', position: 20, face: 'front' }),
        newPlacement('g0', heavyLoad.id, 'GPU0', { kind: 'rack', position: 22, face: 'front' }),
        newPlacement('g1', heavyLoad.id, 'GPU1', { kind: 'rack', position: 27, face: 'front' }),
      ],
    });

    const issues = designIssues(lib, d);
    expect(issues.placements.get('a')?.[0]).toMatch(/Overlaps SW2/);
    expect(issues.placements.get('b')?.[0]).toMatch(/Overlaps SW1/);
    expect(issues.placements.get('c')?.[0]).toMatch(/OU device does not fit a RU rack/);
    expect(issues.rack.some((w) => /exceeds rack rating/.test(w))).toBe(true);
    expect(issues.rack.some((w) => w.startsWith('SW2:'))).toBe(false);
    expect(issues.count).toBeGreaterThanOrEqual(3);
  });

  it('reports zero issues for an empty design', () => {
    expect(designIssues(lib, rackDesign({ id: 'clean', templateId: 'network-42ru-600' })).count).toBe(0);
  });
});
