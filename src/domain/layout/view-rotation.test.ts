import { describe, expect, it } from 'vitest';
import {
  axisResizeCursor,
  labelAngle,
  northCompassTransform,
  planTransform,
  rotateBy,
  viewSize,
} from './view-rotation';

describe('view rotation', () => {
  it('steps by 90 degrees in both directions and wraps around 360', () => {
    expect(rotateBy(undefined, 90)).toBe(90);
    expect(rotateBy(270, 90)).toBe(0);
    expect(rotateBy(0, -90)).toBe(270);
  });

  it('keeps the plan origin and swaps width and depth at 90 and 270 degrees', () => {
    expect(viewSize(90, 20000, 16000)).toEqual({ w: 16000, h: 20000 });
    expect(planTransform(90, 20000, 16000)).toBe('translate(16000 0) rotate(90)');
    expect(planTransform(0, 1, 1)).toBe('');
  });

  it('rotates the North compass clockwise in lockstep with the plan', () => {
    expect(northCompassTransform(0, 19750, -680)).toBe('translate(19750 -680) rotate(0)');
    expect(northCompassTransform(90, 15750, -680)).toBe('translate(15750 -680) rotate(90)');
    expect(northCompassTransform(180, 19750, -680, 1)).toBe('translate(19750 -680) rotate(180)');
    expect(northCompassTransform(270, 35500, -1056, 2)).toBe('translate(35500 -1056) scale(2) rotate(270)');
  });

  it('keeps upright labels horizontal and flips along-axis labels to stay readable', () => {
    expect(labelAngle(90, 'upright')).toBe(-90);
    expect(90 + labelAngle(90, 'along', -90)).toBe(0);
    expect(180 + labelAngle(180, 'along', 0)).toBe(0);
    expect(270 + labelAngle(270, 'along', 0)).toBe(-90);
  });

  it('maps plan resize axes to on-screen cursors across all rotations', () => {
    expect(axisResizeCursor(0, 'x')).toBe('ew-resize');
    expect(axisResizeCursor(0, 'y')).toBe('ns-resize');
    expect(axisResizeCursor(90, 'x')).toBe('ns-resize');
    expect(axisResizeCursor(90, 'y')).toBe('ew-resize');
    expect(axisResizeCursor(180, 'x')).toBe('ew-resize');
    expect(axisResizeCursor(180, 'y')).toBe('ns-resize');
    expect(axisResizeCursor(270, 'x')).toBe('ns-resize');
    expect(axisResizeCursor(270, 'y')).toBe('ew-resize');
  });
});
