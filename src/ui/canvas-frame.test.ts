import { describe, expect, it } from 'vitest';
import { fitZoom } from './canvas-frame';

describe('fitZoom', () => {
  it('scales down to fit the drawing width and caps zoom at 100%', () => {
    expect(fitZoom(1000, 4000)).toBe(0.25);
    expect(fitZoom(1000, 2000)).toBe(0.5);
    expect(fitZoom(1000, 500)).toBe(1);
  });
});
