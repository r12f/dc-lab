import { describe, expect, it } from 'vitest';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { newDesign } from '../design/factory';
import { defaultMount, placementProblem } from '../design/placement';
import { defaultSideElements, newSideElement, footprintTiles, onFace } from '../rack/side-elements';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { normalizeProject } from '../project/serializer';
import type { DeviceDefinition } from '../device/types';
import type { RackTemplate } from '../rack/types';
import pdu from './fixtures/catalog-devices/pdu-vertical-3ph.json';
import sw from './fixtures/catalog-devices/switch-64x800g-osfp.json';
import rack from '../../catalog/racks/network-42ru-600.json';

const r = rack as unknown as RackTemplate;
const withSides: RackTemplate = {
  ...r,
  sideElements: [
    newSideElement('bay', 'pdu-bay', 'left', r),
    newSideElement('pod', 'sidepod', 'right', r),
    newSideElement('cm', 'cable-manager', 'right', r),
  ],
};
const lib = new Library(
  { devices: [pdu as unknown as DeviceDefinition, sw as unknown as DeviceDefinition], racks: [withSides], optics: [], cableMedia: [] },
  emptyProject(),
);

describe('default side elements', () => {
  it('network racks: a PDU bay on each side (+ a sidepod each with sidepods); server racks: none', () => {
    const host = { depthMm: 1200, units: 48 };
    expect(defaultSideElements('network', host).map((e) => `${e.side}:${e.inside ? 'pdu-bay' : 'sidepod'}`)).toEqual(['left:pdu-bay', 'right:pdu-bay']);
    const els = defaultSideElements('network', host, true);
    expect(els.map((e) => `${e.side}:${e.inside ? 'pdu-bay' : 'sidepod'}`)).toEqual(['left:pdu-bay', 'left:sidepod', 'right:pdu-bay', 'right:sidepod']);
    // PDU bays and sidepods hold one full-height slot.
    for (const e of els) expect(e.slots).toEqual([{ position: 1, units: 48 }]);
    for (const k of ['server', 'mgx', 'orv3', 'orw']) expect(defaultSideElements(k, host)).toEqual([]);
  });
  it('built-in templates follow the defaults', () => {
    const sides = (els: { side: string; inside?: boolean }[]) => els.map((e) => `${e.side}:${e.inside ? 'pdu-bay' : 'sidepod'}`);
    // "(PDU+SidePods)" / "(w/ Sidepods)" variants carry network-rack side elements with sidepods (MGX too);
    // "(w/ PDU Bays)" variants carry network-rack PDU bays without sidepods.
    for (const r of BUILTIN_CATALOG_FOR_TESTS.racks) {
      const pods = /\(PDU\+SidePods\)|\(w\/ Sidepods\)/.test(r.name);
      const pduBays = /\bw\/ PDU Bays\)/.test(r.name);
      const kind = pods || pduBays ? 'network' : r.kind;
      expect(sides(r.sideElements), r.id).toEqual(sides(defaultSideElements(kind, r, pods)));
      // Built-in PDU bays and sidepods: one slot over the whole rack.
      for (const e of r.sideElements) expect(e.slots, `${r.id} ${e.id}`).toEqual([{ position: 1, units: r.units }]);
    }
  });
  const sides = (els: { side: string; inside?: boolean }[]) => els.map((e) => `${e.side}:${e.inside ? 'pdu-bay' : 'sidepod'}`);
  it('MGX (PDU+SidePods) is an MGX rack with a PDU bay + sidepod on each side, 2 tiles wide', () => {
    const r = BUILTIN_CATALOG_FOR_TESTS.racks.find((x) => x.id === 'mgx-48ru-pdu-sidepods')!;
    expect(r.kind).toBe('mgx');
    expect(sides(r.sideElements)).toEqual(['left:pdu-bay', 'left:sidepod', 'right:pdu-bay', 'right:sidepod']);
    expect(footprintTiles(r)).toEqual({ wide: 2, deep: 2 }); // 600 + 2x300 mm sidepods = 1200 mm = 2 tiles
  });
});

describe('side elements', () => {
  const design = newDesign('d', 'D', withSides.id);
  it('PDU defaults to the first accepting slot', () => {
    expect(defaultMount(lib, design, lib.devices.get(pdu.id)!)).toEqual({ kind: 'side', elementId: 'bay', slot: 1 });
  });
  it('kind decides what fits', () => {
    const s = lib.devices.get(sw.id)!;
    expect(placementProblem(lib, design, s, { kind: 'side', elementId: 'bay', slot: 1 })).toMatch(/does not accept/);
    expect(placementProblem(lib, design, s, { kind: 'side', elementId: 'pod', slot: 1 })).toBeUndefined();
    expect(placementProblem(lib, design, s, { kind: 'side', elementId: 'cm', slot: 1 })).toMatch(/does not accept|no slot/);
  });
  it('a space is just width + what it accepts + faces + inside; old kinds load as those fields', () => {
    const p = normalizeProject({ racks: [{ id: 'x', depthMm: 1000, units: 42, sideElements: [
      { id: 'b', name: 'B', kind: 'pdu-bay', side: 'left', widthMm: 100, depthMm: 1000, slots: 1, weightKg: 0 },
      { id: 'c', name: 'C', kind: 'cable-manager', side: 'right', widthMm: 150, depthMm: 1000, slots: 0, weightKg: 0 },
      { id: 's', name: 'S', kind: 'sidepod', side: 'right', widthMm: 300, depthMm: 1000, slots: 1, weightKg: 0 },
    ] }] });
    const [b, c, sp] = p.racks[0].sideElements;
    expect(b).toMatchObject({ faces: 'rear', inside: true, accepts: ['pdu'] });
    expect(c).toMatchObject({ faces: 'front', accepts: [] });
    expect(sp).toMatchObject({ faces: 'both' });
    expect(sp).not.toHaveProperty('accepts');
    for (const e of p.racks[0].sideElements) expect(e).not.toHaveProperty('kind');
    // Width: body + spaces not inside.
    expect(footprintTiles({ widthMm: 600, depthMm: 1000, sideElements: p.racks[0].sideElements }).wide).toBe(2);
  });
  it('faces decide where a space and its devices show: rear-only PDU bay, front-only holder', () => {
    expect(onFace(newSideElement('b', 'pdu-bay', 'left', r), 'front')).toBe(false);
    expect(onFace(newSideElement('h', 'patch-panel-holder', 'left', r), 'rear')).toBe(false);
    expect(onFace(newSideElement('s', 'sidepod', 'left', r), 'rear')).toBe(true);
  });
  it('migrates legacy sidePods and side mounts', () => {
    const p = normalizeProject({
      racks: [{ id: 'x', depthMm: 1000, units: 42, sidePods: { left: 2, right: 0 } }],
      rackDesigns: [{ id: 'd', placements: [{ id: 'p', mount: { kind: 'side', side: 'left', slot: 2 }, portSettings: {}, groupSettings: {} }] }],
    });
    expect(p.racks[0].sideElements).toHaveLength(1);
    // 2 pod slots = the top and the bottom half of the rack (slot 1 at the top).
    expect(p.racks[0].sideElements[0]).toMatchObject({ id: 'sidepod-left', slots: [{ position: 22, units: 21 }, { position: 1, units: 21 }], side: 'left' });
    expect(p.rackDesigns[0].placements[0].mount).toEqual({ kind: 'side', elementId: 'sidepod-left', slot: 2 });
  });
});
