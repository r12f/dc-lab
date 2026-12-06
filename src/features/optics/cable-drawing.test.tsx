import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { fiberMap } from '../../domain/optics/fiber-map';
import type { CableMedia } from '../../domain/optics/types';
import { library } from '../../test/builders';
import { CableDrawing, conductorPairs } from './cable-drawing';

describe('CableDrawing and conductorPairs', () => {
  const lib = library();

  it('connects at least one A-B line for every shipped cable and uses every end on direct-attach cables', () => {
    for (const c of lib.cableMedia.items()) {
      const matrix = conductorPairs(c, fiberMap(c).pairs);
      expect(matrix.flat().some((n) => n > 0), c.id).toBe(true);
      if (c.type === 'copper-dac' || c.type === 'aec' || c.type === 'aoc') {
        expect(matrix.every((row) => row.some((n) => n > 0)), `${c.id} A`).toBe(true);
        expect(matrix[0]!.map((_, b) => matrix.some((row) => row[b]! > 0)).every(Boolean), `${c.id} B`).toBe(true);
      }
    }
  });

  it('connects A1 to both B ends on a 1->2 breakout DAC', () => {
    const breakoutDac = lib.cableMedia.get('dac-400g-qsfpdd-2x200g')!;
    expect(conductorPairs(breakoutDac, fiberMap(breakoutDac).pairs)).toEqual([[1, 1]]);
  });

  it('never prints shuffle on a DAC carrying a stale shuffle mapping field', () => {
    const staleDac: CableMedia = {
      schema: 'dc-lab/cable@1',
      id: 'dac-stale-shuffle',
      name: '800G 4x OSFP DAC',
      type: 'copper-dac',
      speedGbps: 800,
      mapping: 'shuffle',
      color: '#38bdf8',
      ends: {
        a: { count: 4, connector: 'OSFP' },
        b: { count: 4, connector: 'OSFP' },
      },
    };
    const html = renderToStaticMarkup(<CableDrawing cable={staleDac} />);
    expect(html).not.toContain('shuffle');
    expect(html).toContain('DAC · 800G · A 4x OSFP → B 4x OSFP');
  });
});
