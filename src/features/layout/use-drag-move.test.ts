import { describe, expect, it } from 'vitest';
import { aisleWidth } from './use-drag-move';

describe('aisleWidth', () => {
  it('snaps dragged width to 100 mm increments and clamps to at least 300 mm', () => {
    expect(aisleWidth(1200, 260)).toBe(1500);
    expect(aisleWidth(1200, -2000)).toBe(300);
  });
});
