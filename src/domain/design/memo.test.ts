import { describe, expect, it } from 'vitest';
import { device, library, rackDesign } from '../../test/builders';
import { designIssues } from './issues';
import { computeRackMetrics } from './metrics';
import { newPlacement } from './placement';

describe('derived design memoization', () => {
  it('returns the same reference for an unchanged design snapshot and recomputes on a new copy', () => {
    const sw = device({ id: 'sw', height: { units: 1 } });
    const lib = library({ devices: [sw] });
    const d = rackDesign({
      id: 'd',
      templateId: 'network-42ru-600',
      placements: [newPlacement('m1', sw.id, 'M1', { kind: 'rack', position: 1, face: 'front' })],
    });

    expect(computeRackMetrics(lib, d)).toBe(computeRackMetrics(lib, d));
    expect(designIssues(lib, d)).toBe(designIssues(lib, d));

    const updated = {
      ...d,
      placements: [...d.placements, newPlacement('m2', sw.id, 'M2', { kind: 'rack', position: 2, face: 'front' })],
    };
    expect(computeRackMetrics(lib, updated).deviceCount).toBe(2);
    expect(computeRackMetrics(lib, d).deviceCount).toBe(1);
  });
});
