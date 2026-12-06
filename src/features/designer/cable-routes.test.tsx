import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { toggleCrossRack } from '../../domain/design/cross-rack';
import type { ViewFilter } from '../../domain/design/device-filter';
import { designIssues } from '../../domain/design/issues';
import { newPlacement } from '../../domain/design/placement';
import { newSideElement, onFace } from '../../domain/rack/side-elements';
import type { RackTemplate } from '../../domain/rack/types';
import { rackGeometry } from '../../drawing/rack-geometry';
import { device, library, portGroup, rackDesign } from '../../test/builders';
import { cableGutter, cableLinks, endpointFace, LANE_MIN, routeCables } from './cable-routes';
import { RackElevation } from './rack-elevation';

describe('Elevation cable face routing for sidepod endpoints', () => {
  it('resolves bound, Port: any, over-capacity, hairpin, single-face holder, and gutter faces for side-mounted devices', () => {
    const passThroughSidepodPanel = device({
      id: 'spp-dual',
      name: '2RU Pass-Through Sidepod Panel',
      category: 'sidepod-patch-panel',
      height: { units: 2 },
      ports: [
        portGroup({
          id: 'mpo',
          label: 'MPO',
          formFactor: 'MPO-8',
          count: 4,
          speedGbps: 0,
          lanes: 8,
          cableGender: 'male',
          passThrough: { rearId: 'mpo-r', rearLabel: 'MPO (rear)', rearCableGender: 'female' },
        }),
      ],
    });
    const symmetricSidepodPanel = device({
      ...passThroughSidepodPanel,
      id: 'spp-sym',
      name: '2RU Symmetric Sidepod Panel',
      ports: [
        portGroup({
          id: 'mpo',
          label: 'MPO',
          formFactor: 'MPO-8',
          count: 1,
          speedGbps: 0,
          lanes: 8,
          cableGender: 'female',
          passThrough: { rearId: 'mpo-r', rearLabel: 'MPO (rear)', rearCableGender: 'female' },
        }),
      ],
    });
    const rearOnlySidepodPanel = device({
      id: 'spp-rear-only',
      name: '2RU Rear-Only Sidepod Panel',
      category: 'sidepod-patch-panel',
      height: { units: 2 },
      ports: [
        portGroup({
          id: 'rmpo',
          label: 'Rear MPO',
          formFactor: 'MPO-8',
          count: 4,
          speedGbps: 0,
          lanes: 8,
          face: 'rear',
          cableGender: 'female',
        }),
      ],
    });
    const fiberHousing = device({
      id: 'fiber-housing-2ru',
      name: '2RU Fiber Housing',
      category: 'patch-panel',
      height: { units: 2 },
      ports: [
        portGroup({
          id: 'fc1',
          label: 'Front C1',
          formFactor: 'MPO-8',
          count: 12,
          speedGbps: 0,
          lanes: 8,
          cableGender: 'female',
          passThrough: { rearId: 'rc1', rearLabel: 'Rear C1', rearCableGender: 'male' },
        }),
      ],
    });
    const vPdu = device({
      id: 'pdu-v',
      category: 'pdu',
      height: { units: 0 },
      ports: [portGroup({ id: 'bank-a-c13', role: 'outlet', formFactor: 'C13', count: 8, bank: 'A', phase: 'L1', breakerA: 20 })],
    });

    const baseSidepodRack = BUILTIN_CATALOG.racks.find((r) => r.id === 'network-48ru-600-sidepods')!;
    const multiSlotSidepodRack: RackTemplate = {
      ...structuredClone(baseSidepodRack),
      id: 'custom-48ru-sidepods-and-holder',
      sideElements: [
        ...baseSidepodRack.sideElements.map((e) =>
          e.id.startsWith('sidepod-')
            ? { ...e, slots: Array.from({ length: 16 }, (_, i) => ({ position: 47 - 2 * i, units: 2 })) }
            : e,
        ),
        newSideElement('holder-l', 'patch-panel-holder', 'left', baseSidepodRack),
      ],
    };

    const lib = library({
      devices: [passThroughSidepodPanel, symmetricSidepodPanel, rearOnlySidepodPanel, fiberHousing, vPdu],
      racks: [multiSlotSidepodRack],
    });
    const rack = lib.racks.get(multiSlotSidepodRack.id)!;
    const rackFront = { ...rack, sideElements: rack.sideElements.filter((e) => onFace(e, 'front')) };
    const rackRear = { ...rack, sideElements: rack.sideElements.filter((e) => onFace(e, 'rear')) };
    const geoFront = rackGeometry(rackFront, 34);
    const geoRear = rackGeometry(rackRear, 34);

    const d1 = rackDesign({
      id: 'd1',
      templateId: rack.id,
      placements: [
        newPlacement('sppL', passThroughSidepodPanel.id, 'SPP1', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
        newPlacement('sppR', passThroughSidepodPanel.id, 'SPP2', { kind: 'side', elementId: 'sidepod-r', slot: 1 }),
        newPlacement('sppRearOnly', rearOnlySidepodPanel.id, 'SPP3', { kind: 'side', elementId: 'sidepod-l', slot: 2 }),
        newPlacement('ppRail', fiberHousing.id, 'PP1', { kind: 'rack', position: 47, face: 'front' }),
        newPlacement('ppRearMount', fiberHousing.id, 'PP2', { kind: 'rack', position: 45, face: 'rear' }),
        newPlacement('ppHolder', fiberHousing.id, 'PP3', { kind: 'side', elementId: 'holder-l', slot: 1 }),
        newPlacement('pduL', vPdu.id, 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
      ],
      cables: [
        {
          id: 'rear-pods',
          mediaId: 'mpo8-smf',
          route: 'right',
          quantity: 1,
          from: [{ placementId: 'sppL', portRef: 'mpo-r/1' }],
          to: [{ placementId: 'sppR', portRef: 'mpo-r/1' }],
        },
        {
          id: 'front-rail-to-rear-pod',
          mediaId: 'mpo8-smf',
          route: 'left',
          quantity: 1,
          from: [{ placementId: 'ppRail', portRef: 'fc1/1' }],
          to: [{ placementId: 'sppL', portRef: 'mpo-r/2' }],
        },
        {
          id: 'rear-mount-to-rear-pod',
          mediaId: 'mpo8-smf',
          route: 'left',
          quantity: 1,
          from: [{ placementId: 'ppRearMount', portRef: 'fc1/1' }],
          to: [{ placementId: 'sppRearOnly', portRef: 'rmpo/1' }],
        },
        {
          id: 'spp2-rear-hairpin',
          mediaId: 'mpo8-smf',
          route: 'right',
          quantity: 1,
          from: [{ placementId: 'sppR', portRef: 'mpo-r/2' }],
          to: [{ placementId: 'sppR', portRef: 'mpo-r/3' }],
        },
        {
          id: 'pods-port-any-rear',
          mediaId: 'mpo8-smf',
          route: 'right',
          quantity: 1,
          from: [{ placementId: 'sppL', portRef: '' }],
          to: [{ placementId: 'sppR', portRef: '' }],
        },
      ],
    });

    expect(endpointFace(lib, d1, { placementId: 'sppL', portRef: 'mpo/1' })).toBe('front');
    expect(endpointFace(lib, d1, { placementId: 'sppL', portRef: 'mpo-r/1' })).toBe('rear');
    expect(endpointFace(lib, d1, { placementId: 'sppL', portRef: '' })).toBeUndefined();
    expect(endpointFace(lib, d1, { placementId: 'sppRearOnly', portRef: '' })).toBe('rear');
    expect(endpointFace(lib, d1, { placementId: 'ppHolder', portRef: 'rc1/1' })).toBe('front');
    expect(endpointFace(lib, d1, { placementId: 'pduL', portRef: 'bank-a-c13/1' })).toBe('rear');

    expect(designIssues(lib, d1).count).toBe(0);
    expect(routeCables(lib, d1, rack, geoFront, 'front').map((r) => r.link.runs.map((x) => x.id).join(',')).sort()).toEqual([
      'front-rail-to-rear-pod',
    ]);
    expect(
      routeCables(lib, d1, rack, geoRear, 'rear')
        .flatMap((r) => r.link.runs.map((x) => x.id))
        .sort(),
    ).toEqual([
      'front-rail-to-rear-pod',
      'pods-port-any-rear',
      'rear-mount-to-rear-pod',
      'rear-pods',
      'spp2-rear-hairpin',
    ]);

    const dSym = rackDesign({
      id: 'd-sym',
      templateId: rack.id,
      placements: [
        newPlacement('s1', symmetricSidepodPanel.id, 'SPP1', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
        newPlacement('s2', symmetricSidepodPanel.id, 'SPP2', { kind: 'side', elementId: 'sidepod-r', slot: 1 }),
        newPlacement('ppA', fiberHousing.id, 'PPA', { kind: 'rack', position: 47, face: 'front' }),
        newPlacement('ppB', fiberHousing.id, 'PPB', { kind: 'rack', position: 45, face: 'front' }),
      ],
      cables: [
        {
          id: 'front-pods',
          mediaId: 'mpo8-smf',
          route: 'left',
          quantity: 1,
          from: [{ placementId: 's1', portRef: 'mpo/1' }],
          to: [{ placementId: 's2', portRef: 'mpo/1' }],
        },
        {
          id: 'cross-pods',
          mediaId: 'mpo8-smf',
          route: 'right',
          quantity: 1,
          from: [{ placementId: 's2', portRef: 'mpo-r/1' }],
          to: [{ placementId: 'ppA', portRef: 'fc1/1' }],
        },
        {
          id: 'spill-rear-pod',
          mediaId: 'mpo8-smf',
          route: 'left',
          quantity: 1,
          from: [{ placementId: 'ppB', portRef: 'fc1/1' }],
          to: [{ placementId: 's1', portRef: '' }],
        },
      ],
    });
    expect(designIssues(lib, dSym).count).toBe(0);
    expect(cableLinks(lib, dSym).map((l) => [l.runs[0]!.id, l.faces.join('+')]).sort()).toEqual([
      ['cross-pods', 'front+rear'],
      ['front-pods', 'front'],
      ['spill-rear-pod', 'front+rear'],
    ]);

    const hideS2: ViewFilter = { hiddenDevices: new Set(['s2']), hiddenCables: new Set() };
    expect(routeCables(lib, dSym, rack, geoFront, 'front', hideS2).map((r) => r.link.runs[0]!.id)).toEqual([
      'spill-rear-pod',
    ]);
    expect(routeCables(lib, dSym, rack, geoRear, 'rear', hideS2).map((r) => r.link.runs[0]!.id)).toEqual([
      'spill-rear-pod',
    ]);

    const symHtml = renderToStaticMarkup(
      <RackElevation
        lib={lib}
        design={dSym}
        onSelect={() => {}}
        onSelectCable={() => {}}
        onDropDevice={() => {}}
        onMove={() => {}}
      />,
    );
    expect(symHtml.match(/SPP1 ↔ SPP2 · 1 cable · left side/g) ?? []).toHaveLength(1);
    expect(symHtml.match(/PPA ↔ SPP2 · 1 cable · right side/g) ?? []).toHaveLength(2);
    expect(symHtml.match(/PPB ↔ SPP1 · 1 cable · left side/g) ?? []).toHaveLength(2);

    const dFaultyBase = rackDesign({
      id: 'd-faulty-pods',
      templateId: rack.id,
      placements: [
        newPlacement('sppL', passThroughSidepodPanel.id, 'SPP1', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
        newPlacement('sppR', passThroughSidepodPanel.id, 'SPP2', { kind: 'side', elementId: 'sidepod-r', slot: 1 }),
        newPlacement('ppRail', fiberHousing.id, 'PP1', { kind: 'rack', position: 47, face: 'front' }),
      ],
    });
    const dFaulty = {
      ...dFaultyBase,
      crossRack: toggleCrossRack(
        dFaultyBase,
        [1, 2, 3, 4].map((i) => ({ placementId: 'sppL', portRef: `mpo-r/${i}` })),
        lib,
      ).crossRack,
      cables: [
        {
          id: 'over-rear-pods',
          mediaId: 'mpo8-smf',
          route: 'right' as const,
          quantity: 1,
          from: [{ placementId: 'sppL', portRef: '' }],
          to: [{ placementId: 'sppR', portRef: '' }],
        },
        {
          id: 'over-cross-pod',
          mediaId: 'mpo8-smf',
          route: 'left' as const,
          quantity: 1,
          from: [{ placementId: 'ppRail', portRef: 'fc1/1' }],
          to: [{ placementId: 'sppL', portRef: '' }],
        },
      ],
    };
    expect(designIssues(lib, dFaulty).cables.has('over-rear-pods')).toBe(true);
    expect(designIssues(lib, dFaulty).cables.has('over-cross-pod')).toBe(true);
    expect(routeCables(lib, dFaulty, rack, geoFront, 'front').map((r) => r.link.runs[0]!.id)).toEqual([
      'over-cross-pod',
    ]);
    expect(routeCables(lib, dFaulty, rack, geoRear, 'rear').map((r) => r.link.runs[0]!.id).sort()).toEqual([
      'over-cross-pod',
      'over-rear-pods',
    ]);

    const highDensitySym = device({
      ...symmetricSidepodPanel,
      id: 'spp-sym-16',
      ports: [
        portGroup({
          id: 'mpo',
          label: 'MPO',
          formFactor: 'MPO-8',
          count: 16,
          speedGbps: 0,
          lanes: 8,
          cableGender: 'female',
          passThrough: { rearId: 'mpo-r', rearLabel: 'MPO (rear)', rearCableGender: 'female' },
        }),
      ],
    });
    const libGutter = library({ devices: [highDensitySym], racks: [multiSlotSidepodRack] });
    const dGutter = rackDesign({
      id: 'd-gutter-pods',
      templateId: rack.id,
      placements: [
        newPlacement('hubL', highDensitySym.id, 'HUB', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
      ],
    });
    for (let i = 1; i <= 15; i++) {
      const pid = `sp${i}`;
      dGutter.placements.push(
        newPlacement(pid, highDensitySym.id, `SPP${i}`, { kind: 'side', elementId: 'sidepod-r', slot: i }),
      );
      dGutter.cables.push(
        {
          id: `f-${i}`,
          mediaId: 'mpo8-smf',
          route: 'right',
          quantity: 1,
          from: [{ placementId: 'hubL', portRef: `mpo/${i}` }],
          to: [{ placementId: pid, portRef: 'mpo/1' }],
        },
        {
          id: `r-${i}`,
          mediaId: 'mpo8-smf',
          route: 'right',
          quantity: 1,
          from: [{ placementId: 'hubL', portRef: `mpo-r/${i}` }],
          to: [{ placementId: pid, portRef: 'mpo-r/1' }],
        },
      );
    }
    expect(designIssues(libGutter, dGutter).count).toBe(0);
    expect(cableGutter(libGutter, dGutter, 34)).toBeCloseTo(10 + 15 * LANE_MIN, 5);
  });
});
