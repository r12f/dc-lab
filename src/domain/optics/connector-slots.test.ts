import { describe, expect, it } from 'vitest';
import { connectorSlots } from './connector-slots';

describe('connectorSlots', () => {
  it('shows every connector on short ends up to 8 connectors', () => {
    expect(connectorSlots(4)).toEqual([0, 1, 2, 3]);
    expect(connectorSlots(8)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it('elides the middle on long ends while keeping first 4 and last 3 connectors', () => {
    expect(connectorSlots(20)).toEqual([0, 1, 2, 3, { gap: 13 }, 17, 18, 19]);
    expect(connectorSlots(9)).toEqual([0, 1, 2, 3, { gap: 2 }, 6, 7, 8]);
  });
});
