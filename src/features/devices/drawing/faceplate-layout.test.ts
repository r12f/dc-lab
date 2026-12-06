import { describe, expect, it } from 'vitest';
import { withPassThrough } from '../../../domain/device/ports';
import { device, portGroup } from '../../../test/builders';
import { layoutFace } from './faceplate-layout';

describe('layoutFace', () => {
  it('mirrors pass-through rear port positions horizontally relative to the front faceplate', () => {
    const panel = withPassThrough(
      device({
        id: 'panel-mirror',
        category: 'patch-panel',
        ports: [1, 2, 3, 4].map((n) =>
          portGroup({
            id: `fm${n}`,
            label: `M${n}`,
            formFactor: 'MMC-16',
            count: 10,
            speedGbps: 0,
            lanes: 16,
            rows: 3,
            holes: [1, 2],
            passThrough: { rearId: `rm${n}`, rearLabel: `Rear M${n}`, rearCableGender: 'female' },
          }),
        ),
      }),
    );
    const front = layoutFace(panel, 'front');
    const rear = layoutFace(panel, 'rear', front.width);
    const at = (layout: typeof front, ref: string) => layout.ports.find((p) => p.ref === ref)!;
    for (const i of [1, 5, 7, 10]) {
      const f = at(front, `fm1/${i}`);
      const r = at(rear, `rm1/${i}`);
      expect(r.y).toBe(f.y);
      expect(r.x + r.w / 2).toBeCloseTo(front.width - (f.x + f.w / 2), 5);
    }
  });

  it('lays out row-configured rear PSUs along one horizontal row', () => {
    const shelf = device({
      id: 'shelf-row-psu',
      category: 'power-shelf',
      height: { units: 3, system: 'RU' },
      psus: { count: 6, layout: 'row', inlet: 'Busbar', ratedW: 18000 },
    });
    const psus = layoutFace(shelf, 'rear').psus;
    expect(psus).toHaveLength(6);
    expect(new Set(psus.map((b) => b.y)).size).toBe(1);
  });
});
