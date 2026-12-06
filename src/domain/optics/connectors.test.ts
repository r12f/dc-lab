import { describe, expect, it } from 'vitest';
import { connectorsMate } from './connectors';

describe('connectorsMate', () => {
  it('mates compatible MPO and MMC families while rejecting incompatible pin counts', () => {
    expect(connectorsMate('MPO-8', 'MPO-12')).toBe(true);
    expect(connectorsMate('MMC', 'MMC-16')).toBe(true);
    expect(connectorsMate('MPO-16', 'MPO-12')).toBe(false);
  });
});
