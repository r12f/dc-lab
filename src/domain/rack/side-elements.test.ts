import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { device, library, rackDesign, rackFrame } from '../../test/builders';
import { placementProblem } from '../design/placement';
import { migrateRack } from '../project/migrate';
import { normalizeProject } from '../project/serializer';
import {
  defaultSideElements,
  equalSideSlots,
  footprintTiles,
  isInternal,
  newSideElement,
  nextFreeSideSlot,
  normalizeSideElement,
  onFace,
  overallWidthMm,
  sideSlotProblem,
  type SideSlot,
} from './side-elements';

describe('side elements and explicit unit-range slots', () => {
  it('excludes internal PDU bays from overall rack width while including external sidepods', () => {
    const rack = rackFrame({
      id: 'rack-sidepods',
      widthMm: 600,
      sideElements: [
        {
          id: 'pdu-bay-l',
          name: 'PDU Bay L',
          side: 'left',
          widthMm: 100,
          depthMm: 1000,
          slots: [{ position: 1, units: 42 }],
          weightKg: 5,
          accepts: ['pdu'],
          faces: 'rear',
          inside: true,
        },
        {
          id: 'sidepod-l',
          name: 'Sidepod L',
          side: 'left',
          widthMm: 300,
          depthMm: 1000,
          slots: [{ position: 1, units: 42 }],
          weightKg: 40,
          faces: 'both',
        },
        {
          id: 'pdu-bay-r',
          name: 'PDU Bay R',
          side: 'right',
          widthMm: 100,
          depthMm: 1000,
          slots: [{ position: 1, units: 42 }],
          weightKg: 5,
          accepts: ['pdu'],
          faces: 'rear',
          inside: true,
        },
        {
          id: 'sidepod-r',
          name: 'Sidepod R',
          side: 'right',
          widthMm: 300,
          depthMm: 1000,
          slots: [{ position: 1, units: 42 }],
          weightKg: 40,
          faces: 'both',
        },
      ],
    });
    expect(rack.sideElements.filter(isInternal).map((e) => e.id)).toEqual(['pdu-bay-l', 'pdu-bay-r']);
    expect(overallWidthMm(rack.widthMm, rack.sideElements)).toBe(600 + 300 + 300);
  });

  it('migrates legacy equal-division slot counts to top-down unit ranges and preserves explicit slot lists', () => {
    expect(equalSideSlots(2, 48)).toEqual([
      { position: 25, units: 24 },
      { position: 1, units: 24 },
    ]);
    expect(equalSideSlots(1, 48)).toEqual([{ position: 1, units: 48 }]);
    expect(equalSideSlots(3, 42)).toEqual([
      { position: 29, units: 14 },
      { position: 15, units: 14 },
      { position: 1, units: 14 },
    ]);
    expect(equalSideSlots(0, 48)).toEqual([]);

    const migrated = migrateRack({
      id: 'x',
      units: 48,
      sideElements: [
        { id: 'pod', side: 'left', slots: 2 },
        { id: 'cm', side: 'right', slots: 0 },
      ],
    });
    expect((migrated.sideElements as { slots: SideSlot[] }[]).map((e) => e.slots)).toEqual([
      [
        { position: 25, units: 24 },
        { position: 1, units: 24 },
      ],
      [],
    ]);

    const proj = normalizeProject({
      racks: [{ id: 'y', units: 42, depthMm: 1000, sideElements: [{ id: 'pod', side: 'left', faces: 'both', slots: 3 }] }],
    });
    expect(proj.racks[0]!.sideElements[0]!.slots).toEqual(equalSideSlots(3, 42));

    const kept = [
      { position: 1, units: 2 },
      { position: 40, units: 2 },
    ];
    expect(
      migrateRack({ id: 'z', units: 48, sideElements: [{ id: 'pod', side: 'left', faces: 'both', slots: kept }] })
        .sideElements,
    ).toEqual([{ id: 'pod', side: 'left', faces: 'both', slots: kept }]);
  });

  it('sanitizes slots in place and flags out-of-rack and overlapping slots in sideSlotProblem and placementProblem', () => {
    const baseRack = rackFrame({
      id: 'rack-48',
      units: 48,
      sideElements: [
        {
          id: 'sidepod-l',
          name: 'Sidepod L',
          side: 'left',
          widthMm: 300,
          depthMm: 1000,
          slots: [],
          weightKg: 40,
          faces: 'both',
        },
      ],
    });
    const el = normalizeSideElement({
      ...baseRack.sideElements[0]!,
      slots: [
        { position: 46.6, units: 4 },
        { position: 0, units: 0 },
        { position: 10, units: 2 },
        { position: 11, units: 1 },
      ],
    });
    expect(el.slots).toEqual([
      { position: 47, units: 4 },
      { position: 1, units: 1 },
      { position: 10, units: 2 },
      { position: 11, units: 1 },
    ]);
    expect(sideSlotProblem(el, 1, baseRack)).toMatch(/slot 1 \(RU 47–50\) is outside the rack \(RU 1–48\)/);
    expect(sideSlotProblem(el, 2, baseRack)).toBeUndefined();
    expect(sideSlotProblem(el, 3, baseRack)).toMatch(/slot 3 \(RU 10–11\) overlaps slot 4 \(RU 11\)/);
    expect(nextFreeSideSlot(el, baseRack.units)).toEqual({ position: 46, units: 1 });

    const panel = device({ id: 'spp-2ru', category: 'sidepod-patch-panel', height: { units: 2 } });
    const badRack = { ...baseRack, id: 'bad', sideElements: [el] };
    const lib = library({ devices: [panel], racks: [badRack] });
    const design = rackDesign({ id: 'd', templateId: badRack.id });
    expect(placementProblem(lib, design, panel, { kind: 'side', elementId: 'sidepod-l', slot: 1 })).toMatch(
      /outside the rack/,
    );
    expect(placementProblem(lib, design, panel, { kind: 'side', elementId: 'sidepod-l', slot: 3 })).toMatch(
      /overlaps slot 4/,
    );
  });

  it('builds default side elements by rack kind, matches built-in rack templates, and checks face visibility and tile footprint', () => {
    const sides = (els: { side: string; inside?: boolean }[]) =>
      els.map((e) => `${e.side}:${e.inside ? 'pdu-bay' : 'sidepod'}`);

    const host = { depthMm: 1200, units: 48 };
    expect(sides(defaultSideElements('network', host))).toEqual(['left:pdu-bay', 'right:pdu-bay']);
    const withPods = defaultSideElements('network', host, true);
    expect(sides(withPods)).toEqual(['left:pdu-bay', 'left:sidepod', 'right:pdu-bay', 'right:sidepod']);
    for (const e of withPods) expect(e.slots).toEqual([{ position: 1, units: 48 }]);
    for (const k of ['server', 'mgx', 'orv3', 'orw']) expect(defaultSideElements(k, host)).toEqual([]);

    for (const r of BUILTIN_CATALOG.racks) {
      const pods = /\(PDU\+SidePods\)|\(w\/ Sidepods\)/.test(r.name);
      const pduBays = /\bw\/ PDU Bays\)/.test(r.name);
      const kind = pods || pduBays ? 'network' : r.kind;
      expect(sides(r.sideElements), r.id).toEqual(sides(defaultSideElements(kind, r, pods)));
      for (const e of r.sideElements) expect(e.slots, `${r.id} ${e.id}`).toEqual([{ position: 1, units: r.units }]);
    }

    const frame = rackFrame({ widthMm: 600, depthMm: 1200, units: 42 });
    expect(onFace(newSideElement('b', 'pdu-bay', 'left', frame), 'front')).toBe(false);
    expect(onFace(newSideElement('h', 'patch-panel-holder', 'left', frame), 'rear')).toBe(false);
    expect(onFace(newSideElement('s', 'sidepod', 'left', frame), 'rear')).toBe(true);
    const cm = newSideElement('cm', 'cable-manager', 'right', frame);
    expect(cm.slots).toEqual([]);
    expect(cm.accepts).toEqual([]);
    expect(onFace(cm, 'front')).toBe(true);

    expect(
      footprintTiles({
        widthMm: 600,
        depthMm: 1200,
        sideElements: defaultSideElements('network', host, true),
      }),
    ).toEqual({ wide: 2, deep: 2 });
  });

  it('computes half-tile footprint from body plus outside side elements while ignoring internal PDU bays', () => {
    const el = (kind: 'sidepod' | 'pdu-bay', widthMm: number) => ({
      id: kind,
      name: kind,
      side: 'left' as const,
      widthMm,
      depthMm: 1200,
      slots: [{ position: 1, units: 48 }],
      weightKg: 0,
      faces: 'both' as const,
      inside: kind === 'pdu-bay',
    });
    expect(
      footprintTiles({
        widthMm: 600,
        depthMm: 1200,
        sideElements: [el('pdu-bay', 100), el('sidepod', 300), el('sidepod', 300)],
      }),
    ).toEqual({ wide: 2, deep: 2 });
    expect(footprintTiles({ widthMm: 750, depthMm: 1068, sideElements: [] })).toEqual({ wide: 1.5, deep: 2 });
    expect(
      footprintTiles({
        widthMm: 600,
        depthMm: 1200,
        sideElements: [el('sidepod', 302), el('sidepod', 302)],
      }).wide,
    ).toBe(2.5);
  });
});
