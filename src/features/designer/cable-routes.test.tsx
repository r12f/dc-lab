import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { toggleCrossRack } from '../../domain/design/cross-rack';
import type { ViewFilter } from '../../domain/design/device-filter';
import { designIssues } from '../../domain/design/issues';
import { newPlacement } from '../../domain/design/placement';
import type { PortFace } from '../../domain/device/types';
import { sizedDevice } from '../../domain/design/sizing';
import type { RackDesign } from '../../domain/design/types';
import { newSideElement, onFace } from '../../domain/rack/side-elements';
import type { RackTemplate } from '../../domain/rack/types';
import { rackGeometry, type RackGeometry, type Rect } from '../../drawing/rack-geometry';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { cableGutter, cableLinks, elevationBypassPadding, endpointFace, LANE_MIN, routeCables, type RoutedLink } from './cable-routes';
import { placementRect } from './placed-device';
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

interface Segment {
  readonly a: [number, number];
  readonly b: [number, number];
}

function polylineSegments(paths: [number, number][][]): Segment[] {
  const out: Segment[] = [];
  for (const pts of paths) {
    for (let i = 0; i + 1 < pts.length; i++) {
      const a = pts[i]!;
      const b = pts[i + 1]!;
      if (Math.hypot(b[0] - a[0], b[1] - a[1]) > 1e-6) out.push({ a, b });
    }
  }
  return out;
}

function segmentEntersRectInterior(seg: Segment, r: Rect, eps = 0.25): boolean {
  const xMin = r.x + eps;
  const xMax = r.x + r.w - eps;
  const yMin = r.y + eps;
  const yMax = r.y + r.h - eps;
  if (xMin >= xMax || yMin >= yMax) return false;
  const dx = seg.b[0] - seg.a[0];
  const dy = seg.b[1] - seg.a[1];
  let t0 = 0;
  let t1 = 1;
  const clip = (p: number, q: number): boolean => {
    if (Math.abs(p) < 1e-9) return q > 0;
    const t = q / p;
    if (p < 0) {
      if (t > t1) return false;
      if (t > t0) t0 = t;
    } else {
      if (t < t0) return false;
      if (t < t1) t1 = t;
    }
    return true;
  };
  if (
    !clip(-dx, seg.a[0] - xMin) ||
    !clip(dx, xMax - seg.a[0]) ||
    !clip(-dy, seg.a[1] - yMin) ||
    !clip(dy, yMax - seg.a[1])
  ) {
    return false;
  }
  return t1 - t0 > 1e-6;
}

function segmentsProperlyCross(s1: Segment, s2: Segment): boolean {
  const orient = (p: [number, number], q: [number, number], r: [number, number]) =>
    (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  const o1 = orient(s1.a, s1.b, s2.a);
  const o2 = orient(s1.a, s1.b, s2.b);
  const o3 = orient(s2.a, s2.b, s1.a);
  const o4 = orient(s2.a, s2.b, s1.b);
  const eps = 1e-6;
  return ((o1 > eps && o2 < -eps) || (o1 < -eps && o2 > eps)) && ((o3 > eps && o4 < -eps) || (o3 < -eps && o4 > eps));
}

function segmentsCollinearlyOverlap(s1: Segment, s2: Segment): boolean {
  const orient = (p: [number, number], q: [number, number], r: [number, number]) =>
    (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  const eps = 1e-6;
  if (
    Math.abs(orient(s1.a, s1.b, s2.a)) > eps ||
    Math.abs(orient(s1.a, s1.b, s2.b)) > eps ||
    Math.abs(orient(s2.a, s2.b, s1.a)) > eps ||
    Math.abs(orient(s2.a, s2.b, s1.b)) > eps
  ) {
    return false;
  }
  const overlap1D = (a0: number, a1: number, b0: number, b1: number) =>
    Math.min(Math.max(a0, a1), Math.max(b0, b1)) - Math.max(Math.min(a0, a1), Math.min(b0, b1)) > 1e-4;
  return Math.abs(s1.b[0] - s1.a[0]) >= Math.abs(s1.b[1] - s1.a[1])
    ? overlap1D(s1.a[0], s1.b[0], s2.a[0], s2.b[0])
    : overlap1D(s1.a[1], s1.b[1], s2.a[1], s2.b[1]);
}

function assertLinksClearObstaclesAndDoNotCross(
  lib: ReturnType<typeof library>,
  design: RackDesign,
  face: PortFace,
  geo: RackGeometry,
  links: readonly RoutedLink[],
  opts?: { allowGutterCrossings?: boolean },
): void {
  const rack = lib.racks.get(design.templateId)!;
  const rackBodyRect: Rect = { x: geo.originX + geo.railW, y: geo.originY - 4, w: geo.bodyW, h: geo.bodyH + 8 };
  const leftRailRect: Rect = { x: geo.originX, y: geo.originY - 4, w: geo.railW, h: geo.bodyH + 8 };
  const rightRailRect: Rect = { x: geo.originX + geo.railW + geo.bodyW, y: geo.originY - 4, w: geo.railW, h: geo.bodyH + 8 };

  const placedRects = design.placements.flatMap((p) => {
    const raw = lib.devices.get(p.deviceId);
    if (!raw) return [];
    if (p.mount.kind === 'side') {
      const el = rack.sideElements.find((e) => e.id === (p.mount as { elementId: string }).elementId);
      if (!el || !onFace(el, face)) return [];
    }
    const r = placementRect(p, sizedDevice(raw, rack, p.repeat), rack, geo);
    return r.w > 0 ? [{ p, rect: r }] : [];
  });

  const railLabelRects: Rect[] = [];
  for (let u = 1; u <= rack.units; u++) {
    const y0 = geo.originY + (rack.units - u) * geo.unitPx;
    railLabelRects.push(
      { x: geo.originX + 2, y: y0 + 7, w: geo.railW - 4, h: 8.5 },
      { x: geo.originX + geo.railW + geo.bodyW + 2, y: y0 + 7, w: geo.railW - 4, h: 8.5 },
    );
  }
  const sideHeaderRects: Rect[] = geo.sideBoxes.map((b) => ({ x: b.x, y: geo.originY - 15, w: b.w, h: 11 }));

  for (const rl of links) {
    expect(rl.paths.length).toBeGreaterThanOrEqual(3);
    const segs = polylineSegments(rl.paths);
    expect(segs.length).toBeGreaterThan(0);

    const ownSideElementIds = new Set(
      rl.link.placementIds.flatMap((pid) => {
        const pl = design.placements.find((p) => p.id === pid);
        return pl?.mount.kind === 'side' ? [pl.mount.elementId] : [];
      }),
    );
    const hasRailEndpointOnSide = (side: 'left' | 'right') =>
      rl.link.route === side &&
      rl.link.placementIds.some((pid) => design.placements.find((p) => p.id === pid)?.mount.kind === 'rack');

    for (const seg of segs) {
      expect(segmentEntersRectInterior(seg, rackBodyRect)).toBe(false);
      for (const { rect } of placedRects) expect(segmentEntersRectInterior(seg, rect)).toBe(false);
      for (const sBox of geo.sideBoxes) {
        if (!ownSideElementIds.has(sBox.element.id)) expect(segmentEntersRectInterior(seg, sBox)).toBe(false);
      }
      if (!hasRailEndpointOnSide('left')) expect(segmentEntersRectInterior(seg, leftRailRect)).toBe(false);
      if (!hasRailEndpointOnSide('right')) expect(segmentEntersRectInterior(seg, rightRailRect)).toBe(false);
      for (const lr of railLabelRects) expect(segmentEntersRectInterior(seg, lr, 0.05)).toBe(false);
      for (const hr of sideHeaderRects) expect(segmentEntersRectInterior(seg, hr, 0.05)).toBe(false);
      expect(Math.min(seg.a[1], seg.b[1])).toBeGreaterThanOrEqual(38 - 1e-6);
      expect(Math.max(seg.a[1], seg.b[1])).toBeLessThanOrEqual(geo.height - 18 + 1e-6);
    }
  }

  const inLeftGutter = (x: number) => x >= geo.originX - geo.gutter - 8 && x <= geo.originX + geo.railW + 1e-6;
  const inRightGutter = (x: number) =>
    x >= geo.originX + geo.railW + geo.bodyW - 1e-6 && x <= geo.originX + geo.railW * 2 + geo.bodyW + geo.gutter + 8;
  const crossingInMainGutter = (s1: Segment, s2: Segment) => {
    const s1Vert = Math.abs(s1.a[0] - s1.b[0]) < 1e-6;
    const s2Vert = Math.abs(s2.a[0] - s2.b[0]) < 1e-6;
    if (s1Vert === s2Vert) return false;
    const crossX = s1Vert ? s1.a[0] : s2.a[0];
    return inLeftGutter(crossX) || inRightGutter(crossX);
  };

  for (let i = 0; i < links.length; i++) {
    const segsA = polylineSegments(links[i]!.paths);
    const pidsA = new Set(links[i]!.link.placementIds);
    const [aY0, aY1] = [links[i]!.paths[0]![0]![1], links[i]!.paths[0]![1]![1]];
    for (let j = i + 1; j < links.length; j++) {
      const segsB = polylineSegments(links[j]!.paths);
      const sharesEndpoint = links[j]!.link.placementIds.some((id) => pidsA.has(id));
      const [bY0, bY1] = [links[j]!.paths[0]![0]![1], links[j]!.paths[0]![1]![1]];
      const strictlyStaggeredSpines =
        links[i]!.link.route === links[j]!.link.route &&
        ((aY0 < bY0 - 1e-6 && bY0 < aY1 - 1e-6 && aY1 < bY1 - 1e-6) ||
          (bY0 < aY0 - 1e-6 && aY0 < bY1 - 1e-6 && bY1 < aY1 - 1e-6));

      for (const sa of segsA) {
        for (const sb of segsB) {
          const skipGutterCross =
            (opts?.allowGutterCrossings || strictlyStaggeredSpines) && crossingInMainGutter(sa, sb);
          if (!skipGutterCross) expect(segmentsProperlyCross(sa, sb)).toBe(false);
          if (!sharesEndpoint) expect(segmentsCollinearlyOverlap(sa, sb)).toBe(false);
        }
      }
    }
  }
}

describe('Elevation obstacle-free side bay and sidepod cable routing', () => {
  const sidepodPanel = device({
    id: 'dev-acme-2ru-sidepod',
    name: 'Acme 2RU Sidepod Panel',
    category: 'sidepod-patch-panel',
    height: { units: 2 },
    ports: [
      portGroup({
        id: 'mpo',
        label: 'MPO',
        formFactor: 'MPO-12',
        count: 4,
        speedGbps: 0,
        lanes: 12,
        cableGender: 'female',
        passThrough: { rearId: 'mpo-r', rearLabel: 'MPO (rear)', rearCableGender: 'female' },
      }),
    ],
  });
  const srvDef = device({
    id: 'srv-2u-rt',
    name: '2U Server',
    category: 'server',
    height: { units: 2 },
    psus: { count: 2, inlet: 'C14', ratedW: 1200 },
    ports: [portGroup({ id: 'qsfp28', formFactor: 'QSFP28', count: 2, speedGbps: 100, lanes: 4, face: 'front' })],
    breakoutProfiles: [
      { id: 'default', name: 'Default', groupDefaults: { qsfp28: { opticId: 'qsfp28-100g-psm4' } }, overrides: {} },
    ],
  });
  const pduDef = device({
    id: 'pdu-1ph-rt',
    name: '0U Single-Phase PDU',
    category: 'pdu',
    height: { units: 0 },
    ports: [portGroup({ id: 'bank-a-c13', role: 'outlet', formFactor: 'C13', count: 12, bank: 'A', phase: 'L1', breakerA: 20 })],
  });

  const makeSidepodRack = (id: string, slotCount = 1) =>
    rackFrame({
      id,
      units: 48,
      widthMm: 600,
      depthMm: 1200,
      sideElements: [
        { id: 'pdu-bay-l', name: 'PDU bay L', side: 'left', widthMm: 100, depthMm: 1200, slots: [{ position: 1, units: 48 }], weightKg: 5, accepts: ['pdu'], faces: 'rear', inside: true },
        { id: 'pdu-bay-r', name: 'PDU bay R', side: 'right', widthMm: 100, depthMm: 1200, slots: [{ position: 1, units: 48 }], weightKg: 5, accepts: ['pdu'], faces: 'rear', inside: true },
        { id: 'sidepod-l', name: 'Sidepod L', side: 'left', widthMm: 300, depthMm: 1200, slots: Array.from({ length: slotCount }, (_, i) => ({ position: 47 - 2 * i, units: 2 })), weightKg: 40, faces: 'both' },
        { id: 'sidepod-r', name: 'Sidepod R', side: 'right', widthMm: 300, depthMm: 1200, slots: Array.from({ length: slotCount }, (_, i) => ({ position: 47 - 2 * i, units: 2 })), weightKg: 40, faces: 'both' },
      ],
    });

  it('routes PDU and sidepod runs around intervening side bays, rails, and rail devices for both left and right channels', () => {
    const rack = makeSidepodRack('rk-48-sidepods', 1);
    const lib = library({ racks: [rack], devices: [sidepodPanel, srvDef, pduDef] });

    for (const route of ['left', 'right'] as const) {
      const design = rackDesign({
        id: `d-${route}`,
        templateId: rack.id,
        placements: [
          newPlacement('srv1', srvDef.id, 'SRV1', { kind: 'rack', face: 'front', position: 47 }),
          newPlacement('pdu1', pduDef.id, 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
          newPlacement('pdu2', pduDef.id, 'PDU2', { kind: 'side', elementId: 'pdu-bay-r', slot: 1 }),
          newPlacement('spp1', sidepodPanel.id, 'SPP1', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
          newPlacement('spp2', sidepodPanel.id, 'SPP2', { kind: 'side', elementId: 'sidepod-r', slot: 1 }),
        ],
        cables: [
          { id: 'c-pdu1-srv1', mediaId: 'power-c13-c14', quantity: 1, route, from: [{ placementId: 'pdu1', portRef: 'bank-a-c13/1' }], to: [{ placementId: 'srv1', portRef: 'psu/1' }] },
          { id: 'c-pdu2-srv1', mediaId: 'power-c13-c14', quantity: 1, route, from: [{ placementId: 'pdu2', portRef: 'bank-a-c13/1' }], to: [{ placementId: 'srv1', portRef: 'psu/2' }] },
          { id: 'c-spp1-srv1', mediaId: 'mpo12-smf', quantity: 1, route, from: [{ placementId: 'spp1', portRef: 'mpo-r/2' }], to: [{ placementId: 'srv1', portRef: 'qsfp28/1' }] },
          { id: 'c-spp1-spp2', mediaId: 'mpo12-smf', quantity: 1, route, from: [{ placementId: 'spp1', portRef: 'mpo-r/1' }], to: [{ placementId: 'spp2', portRef: 'mpo-r/1' }] },
        ],
      });
      expect(designIssues(lib, design).count).toBe(0);

      const gutter = cableGutter(lib, design, 16);
      const bypass = elevationBypassPadding(lib, design, rack, gutter);
      expect(bypass.topBand).toBeGreaterThan(0);
      expect(bypass.bottomBand).toBe(0);

      for (const face of ['front', 'rear'] as const) {
        const faceRack = { ...rack, sideElements: rack.sideElements.filter((e) => onFace(e, face)) };
        const geo = rackGeometry(faceRack, gutter, {
          topBand: bypass.topBand,
          bottomBand: bypass.bottomBand,
          riserGaps: bypass.riserGapsByFace[face],
        });
        const routed = routeCables(lib, design, rack, geo, face);
        if (face === 'rear') {
          expect(routed).toHaveLength(4);
        } else {
          expect(routed).toHaveLength(1);
          if (route === 'left') {
            expect(routed[0]!.paths.slice(1).every((pts) => pts.length === 2)).toBe(true);
          } else {
            expect(routed[0]!.paths.slice(1).some((pts) => pts.length === 4)).toBe(true);
          }
        }
        assertLinksClearObstaclesAndDoNotCross(lib, design, face, geo, routed);
      }

      const markupNoInfo = renderToStaticMarkup(
        <RackElevation
          lib={lib}
          design={design}
          onSelect={() => {}}
          onSelectCable={() => {}}
          onDropDevice={() => {}}
          onMove={() => {}}
          showInfo={false}
        />,
      );
      const vbMatch = /viewBox="([^"]+)"/.exec(markupNoInfo);
      expect(vbMatch).not.toBeNull();
      const [, vbYStr, , vbHStr] = vbMatch![1]!.split(/\s+/);
      const vbTop = Number(vbYStr);
      const vbBottom = vbTop + Number(vbHStr);
      for (const d of [...markupNoInfo.matchAll(/<path[^>]*d="([^"]+)"/g)].map((m) => m[1]!)) {
        for (const m of d.matchAll(/[ML]-?\d+(?:\.\d+)?,(-?\d+(?:\.\d+)?)/g)) {
          const y = Number(m[1]);
          expect(y).toBeGreaterThanOrEqual(vbTop);
          expect(y).toBeLessThanOrEqual(vbBottom);
        }
      }
    }
  });

  it('routes bottom-of-rack sidepod runs in the clear bottom band, keeps intra-bay loops local, and avoids self-overlap on multi-slot breakouts', () => {
    const rack = makeSidepodRack('multi-slot-48ru-sidepods', 24);
    const lib = library({ racks: [rack], devices: [sidepodPanel, srvDef, pduDef] });
    const bottomSlotNum = 24;

    const localDesign = rackDesign({
      id: 'd-local',
      templateId: rack.id,
      placements: [
        newPlacement('l-spp1', sidepodPanel.id, 'SPP1', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
        newPlacement('l-spp2', sidepodPanel.id, 'SPP2', { kind: 'side', elementId: 'sidepod-l', slot: 3 }),
      ],
      cables: [
        { id: 'c-loop', mediaId: 'mpo12-smf', quantity: 1, route: 'left', from: [{ placementId: 'l-spp1', portRef: 'mpo-r/1' }], to: [{ placementId: 'l-spp1', portRef: 'mpo-r/2' }] },
        { id: 'c-intra', mediaId: 'mpo12-smf', quantity: 1, route: 'right', from: [{ placementId: 'l-spp1', portRef: 'mpo-r/3' }], to: [{ placementId: 'l-spp2', portRef: 'mpo-r/1' }] },
      ],
    });
    const localGutter = cableGutter(lib, localDesign, 16);
    const localBypass = elevationBypassPadding(lib, localDesign, rack, localGutter);
    expect(localBypass.topBand).toBe(0);
    expect(localBypass.bottomBand).toBe(0);
    expect(localBypass.riserGapsByFace.rear.get('sidepod-l')).toBeGreaterThan(12);
    const localRearGeo = rackGeometry(
      { ...rack, sideElements: rack.sideElements.filter((e) => onFace(e, 'rear')) },
      localGutter,
      { riserGaps: localBypass.riserGapsByFace.rear },
    );
    const localRouted = routeCables(lib, localDesign, rack, localRearGeo, 'rear');
    expect(localRouted).toHaveLength(2);
    assertLinksClearObstaclesAndDoNotCross(lib, localDesign, 'rear', localRearGeo, localRouted);

    const mixDesign = rackDesign({
      id: 'd-mix',
      templateId: rack.id,
      placements: [
        newPlacement('m-srv1', srvDef.id, 'SRV1', { kind: 'rack', face: 'front', position: 1 }),
        newPlacement('m-srv2', srvDef.id, 'SRV2', { kind: 'rack', face: 'front', position: 3 }),
        newPlacement('m-spp1', sidepodPanel.id, 'SPP1', { kind: 'side', elementId: 'sidepod-l', slot: bottomSlotNum }),
        newPlacement('m-spp2', sidepodPanel.id, 'SPP2', { kind: 'side', elementId: 'sidepod-l', slot: bottomSlotNum - 1 }),
        newPlacement('m-spp3', sidepodPanel.id, 'SPP3', { kind: 'side', elementId: 'sidepod-r', slot: bottomSlotNum }),
        newPlacement('m-spp4', sidepodPanel.id, 'SPP4', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
        newPlacement('m-pdu1', pduDef.id, 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
        newPlacement('m-pdu2', pduDef.id, 'PDU2', { kind: 'side', elementId: 'pdu-bay-r', slot: 1 }),
      ],
      cables: [
        { id: 'c-pwr-1', mediaId: 'power-c13-c14', quantity: 1, route: 'left', from: [{ placementId: 'm-pdu1', portRef: 'bank-a-c13/1' }], to: [{ placementId: 'm-srv1', portRef: 'psu/1' }] },
        { id: 'c-pwr-2', mediaId: 'power-c13-c14', quantity: 1, route: 'right', from: [{ placementId: 'm-pdu2', portRef: 'bank-a-c13/1' }], to: [{ placementId: 'm-srv1', portRef: 'psu/2' }] },
        { id: 'c-pwr-3', mediaId: 'power-c13-c14', quantity: 1, route: 'left', from: [{ placementId: 'm-pdu1', portRef: 'bank-a-c13/2' }], to: [{ placementId: 'm-srv2', portRef: 'psu/1' }] },
        { id: 'c-pwr-4', mediaId: 'power-c13-c14', quantity: 1, route: 'right', from: [{ placementId: 'm-pdu2', portRef: 'bank-a-c13/2' }], to: [{ placementId: 'm-srv2', portRef: 'psu/2' }] },
        { id: 'c-bot-l-srv', mediaId: 'mpo12-smf', quantity: 1, route: 'left', from: [{ placementId: 'm-spp1', portRef: 'mpo-r/1' }], to: [{ placementId: 'm-srv1', portRef: 'qsfp28/1' }] },
        { id: 'c-bot-l2-srv', mediaId: 'mpo12-smf', quantity: 1, route: 'left', from: [{ placementId: 'm-spp2', portRef: 'mpo-r/1' }], to: [{ placementId: 'm-srv2', portRef: 'qsfp28/1' }] },
        { id: 'c-bot-l-r', mediaId: 'mpo12-smf', quantity: 1, route: 'left', from: [{ placementId: 'm-spp1', portRef: 'mpo-r/2' }], to: [{ placementId: 'm-spp3', portRef: 'mpo-r/1' }] },
        { id: 'c-top-to-bot', mediaId: 'mpo12-smf', quantity: 1, route: 'left', from: [{ placementId: 'm-spp4', portRef: 'mpo-r/1' }], to: [{ placementId: 'm-spp3', portRef: 'mpo-r/2' }] },
      ],
    });
    expect(designIssues(lib, mixDesign).count).toBe(0);

    const mixGutter = cableGutter(lib, mixDesign, 16);
    const mixBypass = elevationBypassPadding(lib, mixDesign, rack, mixGutter);
    expect(mixBypass.topBand).toBeGreaterThan(0);
    expect(mixBypass.bottomBand).toBeGreaterThan(0);

    const mixRearGeo = rackGeometry(
      { ...rack, sideElements: rack.sideElements.filter((e) => onFace(e, 'rear')) },
      mixGutter,
      { topBand: mixBypass.topBand, bottomBand: mixBypass.bottomBand, riserGaps: mixBypass.riserGapsByFace.rear },
    );
    const mixRouted = routeCables(lib, mixDesign, rack, mixRearGeo, 'rear');
    expect(mixRouted).toHaveLength(8);
    assertLinksClearObstaclesAndDoNotCross(lib, mixDesign, 'rear', mixRearGeo, mixRouted, {
      allowGutterCrossings: true,
    });

    const yBreakout = lib.cableMedia.items().find((c) => c.ends.a.count >= 1 && c.ends.b.count >= 2)!;
    const breakoutDesign = rackDesign({
      id: 'd-breakout-sidepod',
      templateId: rack.id,
      placements: [
        newPlacement('b-srv', srvDef.id, 'SRV1', { kind: 'rack', face: 'front', position: 47 }),
        newPlacement('b-spp1', sidepodPanel.id, 'SPP1', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
        newPlacement('b-spp2', sidepodPanel.id, 'SPP2', { kind: 'side', elementId: 'sidepod-l', slot: 2 }),
      ],
      cables: [
        {
          id: 'c-breakout',
          mediaId: yBreakout.id,
          quantity: 1,
          route: 'left',
          from: [{ placementId: 'b-srv', portRef: 'qsfp28/1' }],
          to: [
            { placementId: 'b-spp1', portRef: 'mpo-r/1' },
            { placementId: 'b-spp2', portRef: 'mpo-r/1' },
          ],
        },
      ],
    });
    const bGutter = cableGutter(lib, breakoutDesign, 16);
    const bBypass = elevationBypassPadding(lib, breakoutDesign, rack, bGutter);
    const bRearGeo = rackGeometry(
      { ...rack, sideElements: rack.sideElements.filter((e) => onFace(e, 'rear')) },
      bGutter,
      { topBand: bBypass.topBand, bottomBand: bBypass.bottomBand, riserGaps: bBypass.riserGapsByFace.rear },
    );
    const bRouted = routeCables(lib, breakoutDesign, rack, bRearGeo, 'rear');
    expect(bRouted).toHaveLength(1);
    assertLinksClearObstaclesAndDoNotCross(lib, breakoutDesign, 'rear', bRearGeo, bRouted);
    const bSegs = polylineSegments(bRouted[0]!.paths);
    for (let i = 0; i < bSegs.length; i++) {
      for (let j = i + 1; j < bSegs.length; j++) {
        expect(segmentsCollinearlyOverlap(bSegs[i]!, bSegs[j]!)).toBe(false);
      }
    }
  });
});
