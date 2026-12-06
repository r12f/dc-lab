import { describe, expect, it } from 'vitest';
import { DEVICE_CATEGORIES } from '../domain/device/categories';
import { themeToCssVars } from './css-vars';
import { categoryStyle, LAYOUT_PAINT, layoutColorVars, RACK_FRAME, rackColorVars } from './paint';
import { THEMES } from './registry';

describe('rack and layout paint variables', () => {
  it('defines every rack frame and device category paint variable for both light and dark schemes', () => {
    const used = [
      ...Object.values(RACK_FRAME),
      ...DEVICE_CATEGORIES.flatMap((category) => Object.values(categoryStyle(category))),
    ].map((token) => /var\((--[^)]+)\)/.exec(token)![1]!);
    const light = rackColorVars('light');
    const dark = rackColorVars('dark');

    for (const key of used) {
      expect(light[key], key).toMatch(/^#/);
      expect(dark[key], key).toMatch(/^#/);
    }
    expect(dark['--rk-switch-fill']).not.toBe(light['--rk-switch-fill']);
  });

  it('defines every DC Layout rack and trace paint variable across all registered themes', () => {
    const used = [
      ...Object.values(LAYOUT_PAINT.rack).flatMap((rack) => Object.values(rack)),
      ...LAYOUT_PAINT.traces,
    ].map((token) => /var\((--[^)]+)\)/.exec(token)![1]!);

    for (const theme of THEMES) {
      const vars = themeToCssVars(theme);
      for (const key of used) {
        expect(vars[key], `${theme.id} ${key}`).toBeTruthy();
      }
    }
  });

  it('derives each theme layout palette from its scheme with six distinct IT rack colors', () => {
    for (const theme of THEMES) {
      const vars = themeToCssVars(theme);
      expect(vars['--lay-rack-it0']).toBe(layoutColorVars({ scheme: theme.scheme })['--lay-rack-it0']);
      expect(new Set([0, 1, 2, 3, 4, 5].map((i) => vars[`--lay-rack-it${i}`])).size).toBe(6);
    }
  });
});
