import { describe, expect, it } from 'vitest';
import type { ViewRotation } from '../../domain/layout/types';
import { planPointToClient, resolvePlanPoint } from './plan-point';

function makeFallbackSvg(viewBox: string, width: string): SVGSVGElement {
  return {
    getAttribute: (name: string) => (name === 'viewBox' ? viewBox : name === 'width' ? width : null),
    querySelector: () => null,
    getScreenCTM: () => null,
  } as unknown as SVGSVGElement;
}

describe('planPointToClient and resolvePlanPoint fallback', () => {
  it('round-trips plan millimetres through viewport coordinates across all rotations without getScreenCTM', () => {
    const svg = makeFallbackSvg('-1200 -1200 22400 18400', '2240');
    const roomW = 20000;
    const roomD = 16000;
    const pt = { x: 4500, y: 3200 };

    for (const rot of [0, 90, 180, 270] as ViewRotation[]) {
      const client = planPointToClient(svg, pt.x, pt.y, rot, roomW, roomD);
      const back = resolvePlanPoint(svg, client.clientX, client.clientY, rot, roomW, roomD);
      expect(back.x).toBeCloseTo(pt.x, 6);
      expect(back.y).toBeCloseTo(pt.y, 6);
    }
  });
});
