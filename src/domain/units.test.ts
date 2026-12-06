import { describe, expect, it } from 'vitest';
import { formatGbps } from './units';

describe('formatGbps', () => {
  it('formats speeds below 1000G in G and switches to T from 1000G upward', () => {
    expect(formatGbps(800)).toBe('800G');
    expect(formatGbps(1600)).toBe('1.6T');
    expect(formatGbps(3200)).toBe('3.2T');
  });
});
