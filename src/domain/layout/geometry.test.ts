import { describe, expect, it } from 'vitest';
import { newLayout } from './factory';
import { clampToRoom, snap } from './geometry';

describe('layout geometry', () => {
  it('snaps coordinates to grid increments and clamps rectangles inside the room', () => {
    expect(snap(1234)).toBe(1200);
    expect(clampToRoom(newLayout('l', 'L'), -500, 99999, 1200, 800)).toEqual({ x: 0, y: 16000 - 800 });
  });
});
