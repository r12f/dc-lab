import { describe, expect, it } from 'vitest';
import { nextSequentialLabel, rackLabel, sequentialLabelAllocator } from './assign';

describe('sequential label allocator', () => {
  it('matches stateless nextSequentialLabel across sparse gaps and repeated bases', () => {
    const initialLabels = ['Server 10', 'Tor 2', 'Tor 3'];
    const oracleLabels = new Set(initialLabels);
    const usedLabels = new Set(initialLabels);
    const allocSeq = sequentialLabelAllocator(usedLabels);
    const seqInputs = [
      'Server 10',
      'Server',
      'Server',
      'Server 2',
      'Tor',
      'Tor',
      'Tor 2',
      ...Array.from({ length: 15 }, (_, idx) => `Server ${idx + 1}`),
    ];
    for (const base of seqInputs) {
      const expected = nextSequentialLabel(oracleLabels, base);
      oracleLabels.add(expected);
      expect(allocSeq(base)).toBe(expected);
    }
    expect(usedLabels).toEqual(oracleLabels);
  });

  it('falls back to Row when rowName is empty or whitespace', () => {
    expect(rackLabel('', 0)).toBe('Row-01');
    expect(rackLabel('   ', 1)).toBe('Row-02');
  });
});
