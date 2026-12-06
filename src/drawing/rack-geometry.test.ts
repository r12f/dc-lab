import { describe, expect, it } from 'vitest';
import { newPlacement } from '../domain/design/placement';
import type { SideSlot } from '../domain/rack/side-elements';
import { placementRect } from '../features/designer/placed-device';
import { device, rackFrame } from '../test/builders';
import { rackGeometry, sideBox, sideSlotAt, sideSlotRect, unitTopY } from './rack-geometry';

describe('rack geometry for side slots and RU-high side devices', () => {
  it('aligns side slots and side-mounted RU devices with the matching rack unit and pins to slot top in taller slots', () => {
    const twoUnitSlots: SideSlot[] = Array.from({ length: 24 }, (_, i) => ({ position: 47 - 2 * i, units: 2 }));
    const rack = rackFrame({
      id: 'rack-48-pods',
      units: 48,
      widthMm: 600,
      sideElements: [
        {
          id: 'sidepod-l',
          name: 'Sidepod L',
          side: 'left',
          widthMm: 300,
          depthMm: 1000,
          slots: twoUnitSlots,
          weightKg: 40,
          faces: 'both',
        },
        {
          id: 'sidepod-r',
          name: 'Sidepod R',
          side: 'right',
          widthMm: 300,
          depthMm: 1000,
          slots: [{ position: 1, units: 48 }],
          weightKg: 40,
          faces: 'both',
        },
      ],
    });
    const panel = device({ id: 'spp-2ru', category: 'sidepod-patch-panel', height: { units: 2 } });
    const sw = device({ id: 'sw-2ru', category: 'switch', height: { units: 2 } });

    const geo = rackGeometry(rack, 0);
    const box = sideBox(geo, 'sidepod-l')!;
    const slot = sideSlotRect(box, 7)!;
    expect(slot.y).toBeCloseTo(unitTopY(geo, rack, 36));
    expect(slot.h).toBeCloseTo(2 * geo.unitPx);
    expect(sideSlotAt(geo, slot.x + slot.w / 2, slot.y + slot.h / 2)).toEqual({ elementId: 'sidepod-l', slot: 7 });

    const plRect = placementRect(
      newPlacement('pl1', panel.id, 'SPP1', { kind: 'side', elementId: 'sidepod-l', slot: 7 }),
      panel,
      rack,
      geo,
    );
    const swRect = placementRect(
      newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 35, face: 'front' }),
      sw,
      rack,
      geo,
    );
    expect(plRect.y).toBeCloseTo(unitTopY(geo, rack, 36));
    expect(plRect.h).toBeCloseTo(2 * geo.unitPx);
    expect(swRect.y).toBeCloseTo(plRect.y);

    const tallRect = placementRect(
      newPlacement('t', panel.id, 'T', { kind: 'side', elementId: 'sidepod-r', slot: 1 }),
      panel,
      rack,
      geo,
    );
    expect(tallRect.y).toBeCloseTo(unitTopY(geo, rack, 48));
    expect(tallRect.h).toBeCloseTo(2 * geo.unitPx);
  });
});
