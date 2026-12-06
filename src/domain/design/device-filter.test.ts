import { describe, expect, it } from 'vitest';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { visibleCables, visibleDesign, type ViewFilter } from './device-filter';
import { newPlacement } from './placement';

describe('rack designer view filters', () => {
  const frame = rackFrame({ id: 'rack-42', units: 42 });
  const sw = device({
    id: 'sw-mgmt',
    ports: [portGroup({ id: 'rj45', role: 'mgmt', formFactor: 'RJ45', count: 4, speedGbps: 1, lanes: 1 })],
  });
  const lib = library({ devices: [sw], racks: [frame] });
  const filter = (devices: string[] = [], cables: string[] = []): ViewFilter => ({
    hiddenDevices: new Set(devices),
    hiddenCables: new Set(cables),
  });
  const ep = (placementId: string, i = 1) => ({ placementId, portRef: `rj45/${i}` });

  const design = rackDesign({
    id: 'd',
    templateId: frame.id,
    placements: [
      newPlacement('a', sw.id, 'A', { kind: 'rack', position: 1, face: 'front' }),
      newPlacement('b', sw.id, 'B', { kind: 'rack', position: 2, face: 'front' }),
      newPlacement('c', sw.id, 'C', { kind: 'rack', position: 3, face: 'front' }),
    ],
    cables: [
      { id: 'ab', from: [ep('a')], to: [ep('b')], route: 'left', mediaId: 'cat6a', quantity: 1 },
      { id: 'bc', from: [ep('b')], to: [ep('c')], route: 'left', mediaId: 'cat6a', quantity: 1 },
      { id: 'pw', from: [ep('a', 2)], to: [ep('b', 2)], route: 'left', mediaId: 'power-c13-c14', quantity: 1 },
    ],
    crossRack: [ep('c')],
  });

  it('hides devices and every link or cross-rack mark touching them', () => {
    const visible = visibleDesign(lib, design, filter(['c']));
    expect(visible.placements.map((p) => p.id)).toEqual(['a', 'b']);
    expect(visible.cables.map((c) => c.id)).toEqual(['ab', 'pw']);
    expect(visible.crossRack).toEqual([]);
  });

  it('returns the original design reference when nothing is hidden', () => {
    expect(visibleDesign(lib, design, filter())).toBe(design);
    expect(visibleCables(lib, design, filter())).toBe(design);
  });

  it('keeps all placements in elevation cable filter while dropping cables touching hidden devices', () => {
    const visible = visibleCables(lib, design, filter(['c']));
    expect(visible.placements).toHaveLength(3);
    expect(visible.cables.map((c) => c.id)).toEqual(['ab', 'pw']);
  });

  it('drops runs of hidden cable media in both views', () => {
    expect(visibleCables(lib, design, filter([], ['power-c13-c14'])).cables.map((c) => c.id)).toEqual(['ab', 'bc']);
    expect(visibleDesign(lib, design, filter([], ['cat6a'])).cables.map((c) => c.id)).toEqual(['pw']);
  });
});
