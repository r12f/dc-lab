import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { rackGeometry } from '../../drawing/rack-geometry';
import { PlacedDevice } from '../../features/designer/placed-device';
import { rackSummary } from '../../features/layout/rack-summary';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { buildRackBom } from '../bom/rack-bom';
import { normalizeProject } from '../project/serializer';
import { computeRackMetrics } from './metrics';
import { portItemCounts } from './optics';
import { duplicatePlacement, newPlacement, recoveryMount } from './placement';
import { placedDevice, repeatCount, sizedDevice } from './sizing';

describe('side-mounted repeat clamping across sizing, metrics, BOM, and migration', () => {
  it('treats any side-mounted placement with stale repeat > 1 as 1 copy across domain helpers and cleans it on load', () => {
    const rack = rackFrame({
      id: 'rack-48-pods',
      units: 48,
      sideElements: [
        {
          id: 'sidepod-l',
          name: 'Sidepod L',
          side: 'left',
          widthMm: 300,
          depthMm: 1000,
          slots: [{ position: 1, units: 48 }],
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
    const tightRack = rackFrame({ id: 'rack-42', units: 42, sideElements: [] });
    const blanking = device({ id: 'blanking-panel', category: 'blanking-panel', height: { units: 1 } });
    const patchPanel = device({
      id: 'acme-2ru-pp',
      name: 'Acme 2RU Patch Panel',
      category: 'patch-panel',
      height: { units: 2 },
      weightKg: 3,
      power: { typicalW: 25, maxW: 40 },
      repeatable: true,
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const lib = library({ devices: [patchPanel, blanking], racks: [rack, tightRack] });

    const staleSide = {
      ...newPlacement('pp1', patchPanel.id, 'PP1', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
      repeat: 4,
      groupSettings: { osfp: { reach: 'AEC', cableId: 'aec-800g' } },
    };
    const design = rackDesign({ id: 'd-stale', name: 'Stale Side Repeat', abbr: 'SSR', templateId: rack.id, placements: [staleSide] });

    expect(repeatCount(patchPanel, staleSide.repeat, staleSide.mount)).toBe(1);
    expect(sizedDevice(patchPanel, rack, staleSide.repeat, staleSide.mount).height.units).toBe(2);
    expect(placedDevice(lib, design, staleSide)?.height.units).toBe(2);
    expect(placedDevice(lib, design, staleSide)?.weightKg).toBe(3);
    expect(placedDevice(lib, design, staleSide)?.power.typicalW).toBe(25);

    const counts = portItemCounts(lib, placedDevice(lib, design, staleSide)!, staleSide, design);
    expect(counts.cablePlugs.get('aec-800g')).toBe(4);

    const m = computeRackMetrics(lib, design);
    expect(m.deviceCount).toBe(1);
    expect(m.deviceWeightKg).toBe(3);

    const bom = buildRackBom(lib, design);
    expect(bom.find((l) => l.key === `device:${patchPanel.id}`)).toMatchObject({ qty: 1, unitW: 25, notes: ['PP1'] });

    const summary = rackSummary(lib, (id) => (id === design.id ? design : undefined), {
      id: 'a1',
      designId: design.id,
      rowId: 'r1',
      startTile: 0,
      label: 'R01',
    });
    expect(summary).toContain('  1× Acme 2RU Patch Panel');

    const geo = rackGeometry(rack, 0);
    const svgHtml = renderToStaticMarkup(
      <svg>
        <PlacedDevice
          placement={staleSide}
          device={placedDevice(lib, design, staleSide)!}
          rack={rack}
          geo={geo}
          selected={false}
          ghost={false}
          dragging={false}
          onPointerDown={() => {}}
        />
      </svg>,
    );
    expect(svgHtml).not.toContain('×4');

    const dup = duplicatePlacement(lib, design, staleSide.id, 'pp2');
    expect(dup?.mount).toEqual({ kind: 'side', elementId: 'sidepod-r', slot: 1 });
    expect(dup?.repeat).toBeUndefined();

    const tightRackDesign = rackDesign({
      id: 'd-tight',
      templateId: tightRack.id,
      placements: [
        { ...newPlacement('fill', blanking.id, 'BP1', { kind: 'rack', position: 3, face: 'front' }), repeat: 40 },
        { ...newPlacement('rear-fill', blanking.id, 'BP2', { kind: 'rack', position: 1, face: 'rear' }), repeat: 42 },
        { ...staleSide, mount: { kind: 'side', elementId: 'removed-pod', slot: 1 } },
      ],
    });
    expect(recoveryMount(lib, tightRackDesign, tightRackDesign.placements[2]!)).toEqual({
      kind: 'rack',
      position: 1,
      face: 'front',
    });

    const loaded = normalizeProject({
      schema: 'dc-lab/project@1',
      devices: [
        { ...patchPanel, id: 'spp-saved', category: 'sidepod-patch-panel', repeatable: true },
        { ...patchPanel, id: 'zerou-saved', height: { units: 0, system: 'RU' }, repeatable: true },
      ],
      rackDesigns: [
        {
          id: 'd-saved',
          name: 'Saved Design',
          templateId: rack.id,
          placements: [staleSide],
          cables: [],
        },
      ],
    });
    expect('repeatable' in loaded.devices[0]!).toBe(false);
    expect('repeatable' in loaded.devices[1]!).toBe(false);
    expect(loaded.rackDesigns[0]!.placements[0]!.repeat).toBeUndefined();
  });
});
