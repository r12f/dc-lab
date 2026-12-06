import { describe, expect, it } from 'vitest';
import { fitZoom, stepZoom, ZOOM_STEPS } from './canvas-frame';

describe('fitZoom', () => {
  it('scales down to fit the drawing width and caps zoom at 100%', () => {
    expect(fitZoom(1000, 4000)).toBe(0.25);
    expect(fitZoom(1000, 2000)).toBe(0.5);
    expect(fitZoom(1000, 500)).toBe(1);
  });
});

describe('stepZoom', () => {
  it('steps in and out through ZOOM_STEPS and clamps at both ends', () => {
    expect(stepZoom(1, 1)).toBe(1.1);
    expect(stepZoom(1, -1)).toBe(0.9);
    expect(stepZoom(ZOOM_STEPS[0], -1)).toBe(ZOOM_STEPS[0]);
    expect(stepZoom(ZOOM_STEPS.at(-1)!, 1)).toBe(ZOOM_STEPS.at(-1));
  });
});
