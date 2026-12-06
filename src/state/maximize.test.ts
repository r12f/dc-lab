import { describe, expect, it } from 'vitest';
import { useMaximize } from './maximize';

describe('useMaximize', () => {
  it('starts restored and toggles maximized state', () => {
    expect(useMaximize.getState().maximized).toBe(false);
    useMaximize.getState().setMaximized(true);
    expect(useMaximize.getState().maximized).toBe(true);
    useMaximize.getState().setMaximized(false);
    expect(useMaximize.getState().maximized).toBe(false);
  });
});
