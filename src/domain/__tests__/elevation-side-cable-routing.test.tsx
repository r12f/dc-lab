import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SHIPPED_CATALOG, emptyProjectWithTestDevices, CATALOG_DEVICE_FIXTURES } from './catalog-fixture';
import { FakeElement, FakeNode, installFakeDom, restoreFakeDomGlobals } from './layout-pointer-test-dom';
import { Library } from '../library/library';
import { DEVICE_TEMPLATES } from '../device/templates';
import type { CableRoute } from '../design/types';
import type { DeviceDefinition, PortFace } from '../device/types';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { sizedDevice } from '../design/sizing';
import { designIssues } from '../design/issues';
import { onFace } from '../rack/side-elements';
import { rackGeometry, type RackGeometry, type Rect } from '../../drawing/rack-geometry';
import {
  cableGutter,
  elevationBypassPadding,
  routeCables,
  type RoutedLink,
} from '../../features/designer/cable-routes';
import { placementRect } from '../../features/designer/placed-device';
import { RackElevation } from '../../features/designer/rack-elevation';

let cleanupFn: (() => void | Promise<void>) | undefined;

afterEach(async () => {
  if (cleanupFn) {
    const fn = cleanupFn;
    cleanupFn = undefined;
    await fn();
  }
  restoreFakeDomGlobals();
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
      if (Math.hypot(b[0] - a[0], b[1] - a[1]) > 1e-6) {
        out.push({ a, b });
      }
    }
  }
  return out;
}

function parseSvgPathSegments(d: string): Segment[] {
  const subpaths = d
    .split('M')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map((sub) =>
      sub.split('L').map((pair): [number, number] => {
        const [x, y] = pair.split(',').map(Number);
        return [x!, y!];
      }),
    );
  return polylineSegments(subpaths);
}

/**
 * Returns true if segment `seg` enters the strict interior `(r.x + eps, r.x + r.w - eps) x (r.y + eps, r.y + r.h - eps)`
 * of axis-aligned rectangle `r` (Liang-Barsky clipping).
 */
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

  const o1 = orient(s1.a, s1.b, s2.a);
  const o2 = orient(s1.a, s1.b, s2.b);
  const o3 = orient(s2.a, s2.b, s1.a);
  const o4 = orient(s2.a, s2.b, s1.b);
  const eps = 1e-6;
  if (Math.abs(o1) > eps || Math.abs(o2) > eps || Math.abs(o3) > eps || Math.abs(o4) > eps) return false;

  const overlap1D = (a0: number, a1: number, b0: number, b1: number) =>
    Math.min(Math.max(a0, a1), Math.max(b0, b1)) - Math.max(Math.min(a0, a1), Math.min(b0, b1)) > 1e-4;
  const dx = Math.abs(s1.b[0] - s1.a[0]);
  const dy = Math.abs(s1.b[1] - s1.a[1]);
  return dx >= dy
    ? overlap1D(s1.a[0], s1.b[0], s2.a[0], s2.b[0])
    : overlap1D(s1.a[1], s1.b[1], s2.a[1], s2.b[1]);
}

function makeSidepodPanelDef(id = 'dev-acme-2ru-sidepod'): DeviceDefinition {
  const base = DEVICE_TEMPLATES.find((t) => t.id === 'patch-panel')!.build(id);
  return {
    ...base,
    name: 'Acme 2RU Sidepod Panel',
    category: 'sidepod-patch-panel',
    height: { units: 2, system: 'RU' },
    ports: base.ports.map((p) =>
      p.id === 'mpo'
        ? {
            ...p,
            count: 4,
            cableGender: 'female',
            passThrough: p.passThrough
              ? { ...p.passThrough, rearCableGender: 'female' }
              : { rearId: 'mpo-r', rearLabel: 'MPO (rear)', rearCableGender: 'female' },
          }
        : p,
    ),
  };
}

function assertLinksClearObstaclesAndDoNotCross(
  lib: Library,
  design: ReturnType<typeof newDesign>,
  face: PortFace,
  geo: RackGeometry,
  links: readonly RoutedLink[],
  opts?: { allowGutterCrossings?: boolean },
) {
  const rack = lib.racks.get(design.templateId)!;
  const rackBodyRect: Rect = {
    x: geo.originX + geo.railW,
    y: geo.originY - 4,
    w: geo.bodyW,
    h: geo.bodyH + 8,
  };
  const leftRailRect: Rect = {
    x: geo.originX,
    y: geo.originY - 4,
    w: geo.railW,
    h: geo.bodyH + 8,
  };
  const rightRailRect: Rect = {
    x: geo.originX + geo.railW + geo.bodyW,
    y: geo.originY - 4,
    w: geo.railW,
    h: geo.bodyH + 8,
  };

  // Collect every placed device rect on this face.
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

  // Rail RU number glyph boxes on both rails: centered vertically around `y0 + unitPx - 8` (`[y0 + 7, y0 + 15.5]`).
  const railLabelRects: Rect[] = [];
  for (let u = 1; u <= rack.units; u++) {
    const y0 = geo.originY + (rack.units - u) * geo.unitPx;
    railLabelRects.push(
      { x: geo.originX + 2, y: y0 + 7, w: geo.railW - 4, h: 8.5 },
      { x: geo.originX + geo.railW + geo.bodyW + 2, y: y0 + 7, w: geo.railW - 4, h: 8.5 },
    );
  }

  // Side-element header label boxes above `box.y = geo.originY - 4` (`[geo.originY - 15, geo.originY - 4]`).
  const sideHeaderRects: Rect[] = geo.sideBoxes.map((b) => ({
    x: b.x,
    y: geo.originY - 15,
    w: b.w,
    h: 11,
  }));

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
    const hasRailEndpointOnSide = (side: CableRoute) =>
      rl.link.route === side &&
      rl.link.placementIds.some((pid) => design.placements.find((p) => p.id === pid)?.mount.kind === 'rack');

    for (const seg of segs) {
      expect(
        segmentEntersRectInterior(seg, rackBodyRect),
        `Link ${rl.link.key} crossed rack body with segment ${JSON.stringify(seg)}`,
      ).toBe(false);

      for (const { p, rect } of placedRects) {
        expect(
          segmentEntersRectInterior(seg, rect),
          `Link ${rl.link.key} crossed device ${p.label} (${JSON.stringify(rect)}) with segment ${JSON.stringify(seg)}`,
        ).toBe(false);
      }

      for (const sBox of geo.sideBoxes) {
        if (ownSideElementIds.has(sBox.element.id)) continue;
        expect(
          segmentEntersRectInterior(seg, sBox),
          `Link ${rl.link.key} crossed unrelated side bay "${sBox.element.name}" (${JSON.stringify(sBox)}) with segment ${JSON.stringify(seg)}`,
        ).toBe(false);
      }

      if (!hasRailEndpointOnSide('left')) {
        expect(
          segmentEntersRectInterior(seg, leftRailRect),
          `Link ${rl.link.key} crossed left rail with segment ${JSON.stringify(seg)}`,
        ).toBe(false);
      }
      if (!hasRailEndpointOnSide('right')) {
        expect(
          segmentEntersRectInterior(seg, rightRailRect),
          `Link ${rl.link.key} crossed right rail with segment ${JSON.stringify(seg)}`,
        ).toBe(false);
      }

      for (const lr of railLabelRects) {
        expect(
          segmentEntersRectInterior(seg, lr, 0.05),
          `Link ${rl.link.key} crossed rail RU label ${JSON.stringify(lr)} with segment ${JSON.stringify(seg)}`,
        ).toBe(false);
      }
      for (const hr of sideHeaderRects) {
        expect(
          segmentEntersRectInterior(seg, hr, 0.05),
          `Link ${rl.link.key} crossed side bay header ${JSON.stringify(hr)} with segment ${JSON.stringify(seg)}`,
        ).toBe(false);
      }

      expect(Math.min(seg.a[1], seg.b[1])).toBeGreaterThanOrEqual(38 - 1e-6);
      expect(Math.max(seg.a[1], seg.b[1])).toBeLessThanOrEqual(geo.height - 18 + 1e-6);
    }
  }

  const inLeftGutter = (x: number) => x >= geo.originX - geo.gutter - 8 && x <= geo.originX + geo.railW + 1e-6;
  const inRightGutter = (x: number) =>
    x >= geo.originX + geo.railW + geo.bodyW - 1e-6 &&
    x <= geo.originX + geo.railW * 2 + geo.bodyW + geo.gutter + 8;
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
          if (!skipGutterCross) {
            expect(
              segmentsProperlyCross(sa, sb),
              `Link ${links[i]!.link.key} (${JSON.stringify(sa)}) properly crossed ${links[j]!.link.key} (${JSON.stringify(sb)})`,
            ).toBe(false);
          }
          if (!sharesEndpoint) {
            expect(
              segmentsCollinearlyOverlap(sa, sb),
              `Disjoint links ${links[i]!.link.key} (${JSON.stringify(sa)}) and ${links[j]!.link.key} (${JSON.stringify(sb)}) overlapped collinearly`,
            ).toBe(false);
          }
        }
      }
    }
  }
}

describe('Rack Designer Elevation obstacle-free side bay & sidepod cable routing', () => {
  it('routes PDU and sidepod runs around intervening side bays, rails, and rail devices for both left and right channels', () => {
    const sidepodDef = makeSidepodPanelDef();
    const lib = new Library(SHIPPED_CATALOG, {
      ...emptyProjectWithTestDevices(),
      devices: [...CATALOG_DEVICE_FIXTURES, sidepodDef],
    });
    const rack = lib.racks.items().find((r) => r.name === 'Network Rack 48RU (w/ Sidepods)')!;
    const srvDef = lib.devices.items().find((d) => d.name === '2U Server')!;
    const pduDef = lib.devices.items().find((d) => d.name === '0U Single-Phase PDU 9kW 240V')!;
    const c13Cable = lib.cableMedia.items().find((c) => c.name === 'C13-C14 power cord')!;
    const mpoCable = lib.cableMedia.items().find((c) => c.name.startsWith('MPO-12F to MPO-12F SMF patch'))!;

    const pduBayL = rack.sideElements.find((e) => e.name === 'PDU bay L')!;
    const pduBayR = rack.sideElements.find((e) => e.name === 'PDU bay R')!;
    const sidepodL = rack.sideElements.find((e) => e.name === 'Sidepod L')!;
    const sidepodR = rack.sideElements.find((e) => e.name === 'Sidepod R')!;

    for (const route of ['left', 'right'] as const) {
      const design = newDesign(`d-${route}`, 'Sidepod Elevation Routing', rack.id);
      const srv1 = newPlacement('srv1', srvDef.id, 'SRV1', { kind: 'rack', face: 'front', position: 47 });
      const pdu1 = newPlacement('pdu1', pduDef.id, 'PDU1', { kind: 'side', elementId: pduBayL.id, slot: 1 });
      const pdu2 = newPlacement('pdu2', pduDef.id, 'PDU2', { kind: 'side', elementId: pduBayR.id, slot: 1 });
      const spp1 = newPlacement('spp1', sidepodDef.id, 'SPP1', { kind: 'side', elementId: sidepodL.id, slot: 1 });
      const spp2 = newPlacement('spp2', sidepodDef.id, 'SPP2', { kind: 'side', elementId: sidepodR.id, slot: 1 });
      design.placements.push(srv1, pdu1, pdu2, spp1, spp2);

      design.cables.push(
        {
          id: 'c-pdu1-srv1',
          mediaId: c13Cable.id,
          quantity: 1,
          route,
          from: [{ placementId: pdu1.id, portRef: 'bank-a-c13/1' }],
          to: [{ placementId: srv1.id, portRef: 'psu/1' }],
        },
        {
          id: 'c-pdu2-srv1',
          mediaId: c13Cable.id,
          quantity: 1,
          route,
          from: [{ placementId: pdu2.id, portRef: 'bank-a-c13/1' }],
          to: [{ placementId: srv1.id, portRef: 'psu/2' }],
        },
        {
          id: 'c-spp1-srv1',
          mediaId: mpoCable.id,
          quantity: 1,
          route,
          from: [{ placementId: spp1.id, portRef: 'mpo-r/2' }],
          to: [{ placementId: srv1.id, portRef: 'qsfp28/1' }],
        },
        {
          id: 'c-spp1-spp2',
          mediaId: mpoCable.id,
          quantity: 1,
          route,
          from: [{ placementId: spp1.id, portRef: 'mpo-r/1' }],
          to: [{ placementId: spp2.id, portRef: 'mpo-r/1' }],
        },
      );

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
      const pathDs = [...markupNoInfo.matchAll(/<path[^>]*d="([^"]+)"/g)].map((m) => m[1]!);
      for (const d of pathDs) {
        for (const m of d.matchAll(/[ML]-?\d+(?:\.\d+)?,(-?\d+(?:\.\d+)?)/g)) {
          const y = Number(m[1]);
          expect(y).toBeGreaterThanOrEqual(vbTop);
          expect(y).toBeLessThanOrEqual(vbBottom);
        }
      }
    }
  });

  it('routes bottom-of-rack sidepod runs in the clear bottom band above the footer and keeps intra-bay loops local to the riser gap', () => {
    const sidepodDef = makeSidepodPanelDef();
    const baseRack = SHIPPED_CATALOG.racks.find((r) => r.name === 'Network Rack 48RU (w/ Sidepods)')!;
    const multiSlotRack = {
      ...structuredClone(baseRack),
      id: 'multi-slot-48ru-sidepods',
      sideElements: baseRack.sideElements.map((e) =>
        e.id.startsWith('sidepod-')
          ? {
              ...e,
              slots: Array.from({ length: 24 }, (_, i) => ({ position: 47 - 2 * i, units: 2 })),
            }
          : e,
      ),
    };
    const lib = new Library(SHIPPED_CATALOG, {
      ...emptyProjectWithTestDevices(),
      devices: [...CATALOG_DEVICE_FIXTURES, sidepodDef],
      racks: [multiSlotRack],
    });
    const rack = lib.racks.get(multiSlotRack.id)!;
    const srvDef = lib.devices.items().find((d) => d.name === '2U Server')!;
    const pduDef = lib.devices.items().find((d) => d.name === '0U Single-Phase PDU 9kW 240V')!;
    const c13Cable = lib.cableMedia.items().find((c) => c.name === 'C13-C14 power cord')!;
    const mpoCable = lib.cableMedia.items().find((c) => c.name.startsWith('MPO-12F to MPO-12F SMF patch'))!;
    const pduBayL = rack.sideElements.find((e) => e.name === 'PDU bay L')!;
    const pduBayR = rack.sideElements.find((e) => e.name === 'PDU bay R')!;
    const sidepodL = rack.sideElements.find((e) => e.name === 'Sidepod L')!;
    const sidepodR = rack.sideElements.find((e) => e.name === 'Sidepod R')!;
    const bottomSlotNum = sidepodL.slots.length; // slot 24 -> RU 1–2

    // 1. Pure intra-bay loopback + intra-bay slot-to-slot link in `Sidepod L`: stays inside `Sidepod L` riser gap (`topBand === 0`, `bottomBand === 0`).
    const localDesign = newDesign('d-local', 'Intra-Sidepod Local Riser', rack.id);
    const localSppA = newPlacement('l-spp1', sidepodDef.id, 'SPP1', { kind: 'side', elementId: sidepodL.id, slot: 1 });
    const localSppB = newPlacement('l-spp2', sidepodDef.id, 'SPP2', { kind: 'side', elementId: sidepodL.id, slot: 3 });
    localDesign.placements.push(localSppA, localSppB);
    localDesign.cables.push(
      {
        id: 'c-loop',
        mediaId: mpoCable.id,
        quantity: 1,
        route: 'left',
        from: [{ placementId: localSppA.id, portRef: 'mpo-r/1' }],
        to: [{ placementId: localSppA.id, portRef: 'mpo-r/2' }],
      },
      {
        id: 'c-intra',
        mediaId: mpoCable.id,
        quantity: 1,
        route: 'right',
        from: [{ placementId: localSppA.id, portRef: 'mpo-r/3' }],
        to: [{ placementId: localSppB.id, portRef: 'mpo-r/1' }],
      },
    );
    const localGutter = cableGutter(lib, localDesign, 16);
    const localBypass = elevationBypassPadding(lib, localDesign, rack, localGutter);
    expect(localBypass.topBand).toBe(0);
    expect(localBypass.bottomBand).toBe(0);
    expect(localBypass.riserGapsByFace.rear.get(sidepodL.id)).toBeGreaterThan(12);
    const localRearGeo = rackGeometry(
      { ...rack, sideElements: rack.sideElements.filter((e) => onFace(e, 'rear')) },
      localGutter,
      { riserGaps: localBypass.riserGapsByFace.rear },
    );
    const localRouted = routeCables(lib, localDesign, rack, localRearGeo, 'rear');
    expect(localRouted).toHaveLength(2);
    assertLinksClearObstaclesAndDoNotCross(lib, localDesign, 'rear', localRearGeo, localRouted);

    // 2. Bottom-of-rack (`RU 1–4`) detours + top-to-bottom cross-rack run (`SPP_top` -> `SPP_botR`).
    const mixDesign = newDesign('d-mix', 'Bottom and Cross-Band Sidepods', rack.id);
    const srvBot = newPlacement('m-srv1', srvDef.id, 'SRV1', { kind: 'rack', face: 'front', position: 1 });
    const srvBot2 = newPlacement('m-srv2', srvDef.id, 'SRV2', { kind: 'rack', face: 'front', position: 3 });
    const sppBotL = newPlacement('m-spp1', sidepodDef.id, 'SPP1', {
      kind: 'side',
      elementId: sidepodL.id,
      slot: bottomSlotNum,
    });
    const sppBotL2 = newPlacement('m-spp2', sidepodDef.id, 'SPP2', {
      kind: 'side',
      elementId: sidepodL.id,
      slot: bottomSlotNum - 1,
    });
    const sppBotR = newPlacement('m-spp3', sidepodDef.id, 'SPP3', {
      kind: 'side',
      elementId: sidepodR.id,
      slot: bottomSlotNum,
    });
    const sppTopL = newPlacement('m-spp4', sidepodDef.id, 'SPP4', {
      kind: 'side',
      elementId: sidepodL.id,
      slot: 1,
    });
    const pduL = newPlacement('m-pdu1', pduDef.id, 'PDU1', { kind: 'side', elementId: pduBayL.id, slot: 1 });
    const pduR = newPlacement('m-pdu2', pduDef.id, 'PDU2', { kind: 'side', elementId: pduBayR.id, slot: 1 });
    mixDesign.placements.push(srvBot, srvBot2, sppBotL, sppBotL2, sppBotR, sppTopL, pduL, pduR);

    mixDesign.cables.push(
      {
        id: 'c-pwr-1',
        mediaId: c13Cable.id,
        quantity: 1,
        route: 'left',
        from: [{ placementId: pduL.id, portRef: 'bank-a-c13/1' }],
        to: [{ placementId: srvBot.id, portRef: 'psu/1' }],
      },
      {
        id: 'c-pwr-2',
        mediaId: c13Cable.id,
        quantity: 1,
        route: 'right',
        from: [{ placementId: pduR.id, portRef: 'bank-a-c13/1' }],
        to: [{ placementId: srvBot.id, portRef: 'psu/2' }],
      },
      {
        id: 'c-pwr-3',
        mediaId: c13Cable.id,
        quantity: 1,
        route: 'left',
        from: [{ placementId: pduL.id, portRef: 'bank-a-c13/2' }],
        to: [{ placementId: srvBot2.id, portRef: 'psu/1' }],
      },
      {
        id: 'c-pwr-4',
        mediaId: c13Cable.id,
        quantity: 1,
        route: 'right',
        from: [{ placementId: pduR.id, portRef: 'bank-a-c13/2' }],
        to: [{ placementId: srvBot2.id, portRef: 'psu/2' }],
      },
      {
        id: 'c-bot-l-srv',
        mediaId: mpoCable.id,
        quantity: 1,
        route: 'left',
        from: [{ placementId: sppBotL.id, portRef: 'mpo-r/1' }],
        to: [{ placementId: srvBot.id, portRef: 'qsfp28/1' }],
      },
      {
        id: 'c-bot-l2-srv',
        mediaId: mpoCable.id,
        quantity: 1,
        route: 'left',
        from: [{ placementId: sppBotL2.id, portRef: 'mpo-r/1' }],
        to: [{ placementId: srvBot2.id, portRef: 'qsfp28/1' }],
      },
      {
        id: 'c-bot-l-r',
        mediaId: mpoCable.id,
        quantity: 1,
        route: 'left',
        from: [{ placementId: sppBotL.id, portRef: 'mpo-r/2' }],
        to: [{ placementId: sppBotR.id, portRef: 'mpo-r/1' }],
      },
      {
        id: 'c-top-to-bot',
        mediaId: mpoCable.id,
        quantity: 1,
        route: 'left',
        from: [{ placementId: sppTopL.id, portRef: 'mpo-r/1' }],
        to: [{ placementId: sppBotR.id, portRef: 'mpo-r/2' }],
      },
    );

    const mixIssues = designIssues(lib, mixDesign);
    expect({
      placements: [...mixIssues.placements.entries()],
      cables: [...mixIssues.cables.entries()],
      rack: mixIssues.rack,
    }).toEqual({ placements: [], cables: [], rack: [] });
    const mixGutter = cableGutter(lib, mixDesign, 16);
    const mixBypass = elevationBypassPadding(lib, mixDesign, rack, mixGutter);
    expect(mixBypass.topBand).toBeGreaterThan(0);
    expect(mixBypass.bottomBand).toBeGreaterThan(0);

    const mixRearGeo = rackGeometry(
      { ...rack, sideElements: rack.sideElements.filter((e) => onFace(e, 'rear')) },
      mixGutter,
      {
        topBand: mixBypass.topBand,
        bottomBand: mixBypass.bottomBand,
        riserGaps: mixBypass.riserGapsByFace.rear,
      },
    );
    const mixRouted = routeCables(lib, mixDesign, rack, mixRearGeo, 'rear');
    expect(mixRouted).toHaveLength(8);
    assertLinksClearObstaclesAndDoNotCross(lib, mixDesign, 'rear', mixRearGeo, mixRouted, {
      allowGutterCrossings: true,
    });

    // 3. Multi-device breakout touching two slots of the same blocked sidepod (`Sidepod L`, slots 1 & 2 -> `SRV1`)
    // emits a single non-folding riser leg with zero self-overlapping segments.
    const yBreakout = lib.cableMedia.items().find((c) => c.ends.a.count >= 1 && c.ends.b.count >= 2)!;
    const breakoutDesign = newDesign('d-breakout-sidepod', 'Breakout Multi-Slot Sidepod', rack.id);
    const bSrv = newPlacement('b-srv', srvDef.id, 'SRV1', { kind: 'rack', face: 'front', position: 47 });
    const bSpp1 = newPlacement('b-spp1', sidepodDef.id, 'SPP1', { kind: 'side', elementId: sidepodL.id, slot: 1 });
    const bSpp2 = newPlacement('b-spp2', sidepodDef.id, 'SPP2', { kind: 'side', elementId: sidepodL.id, slot: 2 });
    breakoutDesign.placements.push(bSrv, bSpp1, bSpp2);
    breakoutDesign.cables.push({
      id: 'c-breakout',
      mediaId: yBreakout.id,
      quantity: 1,
      route: 'left',
      from: [{ placementId: bSrv.id, portRef: 'qsfp28/1' }],
      to: [
        { placementId: bSpp1.id, portRef: 'mpo-r/1' },
        { placementId: bSpp2.id, portRef: 'mpo-r/1' },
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

  it('renders obstacle-free REAR Elevation cable polylines and exports clean standalone SVG through the full UI flow', async () => {
    const { doc, container } = installFakeDom();
    const [{ createRoot }, { useAppStore }, { DevicesModule }, { DesignerModule }] = await Promise.all([
      import('react-dom/client'),
      import('../../state/store'),
      import('../../features/devices/devices-module'),
      import('../../features/designer/designer-module'),
    ]);

    const prevApp = useAppStore.getState();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const root = createRoot(container as unknown as Element);

    cleanupFn = () => {
      act(() => {
        root.unmount();
      });
      errSpy.mockRestore();
      useAppStore.setState({
        project: prevApp.project,
        selected: prevApp.selected,
        file: prevApp.file,
        savedProject: prevApp.savedProject,
        past: prevApp.past,
        future: prevApp.future,
      });
    };

    useAppStore.getState().setProject(emptyProjectWithTestDevices());
    useAppStore.getState().setTab('devices');
    act(() => {
      root.render(<DevicesModule />);
    });

    const clickButton = (text: string, scope?: FakeElement) => {
      const target = (scope ?? container).queryAll(
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === text,
      )[0];
      expect(target, `Expected button "${text}"`).toBeDefined();
      expect(target!.disabled).toBe(false);
      target!.click();
    };

    const setSelectByLabel = (
      labelText: string,
      optionPredicate: (opt: FakeElement) => boolean,
      scope?: FakeElement,
    ) => {
      const lbl = (scope ?? container).queryAll(
        (el) =>
          el.tagName === 'LABEL' &&
          (el.querySelector('.field-label')?.textContent?.trim() === labelText ||
            el.childNodes[0]?.textContent?.trim() === labelText),
      )[0];
      expect(lbl, `Expected label "${labelText}"`).toBeDefined();
      const sel = lbl!.querySelector('select')!;
      const opt = sel.options.find(optionPredicate);
      expect(opt, `Expected option in "${labelText}"`).toBeDefined();
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(sel, opt!.value);
      sel.dispatch('change', { bubbles: true });
    };

    const setInputByLabel = (labelText: string, value: string, scope?: FakeElement) => {
      const getInput = () => {
        const lbl = (scope ?? container).queryAll(
          (el) =>
            el.tagName === 'LABEL' &&
            (el.querySelector('.field-label')?.textContent?.trim() === labelText ||
              el.childNodes[0]?.textContent?.trim() === labelText),
        )[0];
        expect(lbl, `Expected input label "${labelText}"`).toBeDefined();
        return lbl!.querySelector('input')!;
      };
      act(() => {
        const inp = getInput();
        if (!inp.type) inp.type = 'text';
        inp.focus();
        (inp as unknown as { _valueTracker?: { setValue(v: string): void } })._valueTracker?.setValue('');
        Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(inp, value);
        inp.dispatch('input', { bubbles: true });
      });
      act(() => {
        getInput().blur();
      });
    };

    // 1. Create `Acme 2RU Sidepod Panel` in `Devices`.
    act(() => {
      clickButton('+ New', container.querySelector('.sidebar-head')!);
    });
    act(() => {
      doc.body
        .queryAll((el) => el.classList.contains('menu-item') && el.textContent.startsWith('Patch / Fiber Housing'))[0]!
        .click();
    });
    setInputByLabel('Name', 'Acme 2RU Sidepod Panel', container.querySelector('.inspector')!);
    act(() => {
      setSelectByLabel('Category', (o) => o.value === 'sidepod-patch-panel', container.querySelector('.inspector')!);
    });
    setInputByLabel('Height', '2', container.querySelector('.inspector')!);
    act(() => {
      const mpoDetails = container.queryAll((el) => el.tagName === 'DETAILS' && el.textContent.includes('MPO'))[0]!;
      mpoDetails.open = true;
      mpoDetails.dispatch('toggle', { bubbles: false });
    });
    setInputByLabel('Count', '4', container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!);
    act(() => {
      const mpoDetails = container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!;
      setSelectByLabel('Takes cable connector', (o) => o.value === 'female', mpoDetails);
    });
    act(() => {
      const mpoDetails = container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!;
      setSelectByLabel('Other face takes', (o) => o.value === 'female', mpoDetails);
    });

    // 2. Switch to `Rack Designer` and create a design on `Network Rack 48RU (w/ Sidepods)`.
    useAppStore.getState().setTab('designer');
    act(() => {
      root.render(<DesignerModule />);
    });
    act(() => {
      clickButton('+ New', container.querySelector('.sidebar-head')!);
    });
    act(() => {
      setSelectByLabel('Rack template', (o) => o.textContent.trim() === 'Network Rack 48RU (w/ Sidepods)');
    });
    act(() => {
      clickButton('Create');
    });

    // 3. Place `2U Server` (`SRV1` at RU 47–48), `PDU1`, `PDU2`, `SPP1`, `SPP2`.
    const dblClickPalette = (name: string) => {
      act(() => {
        const item = container.queryAll(
          (el) =>
            el.classList.contains('palette-item') &&
            (el.querySelector('span')?.textContent?.trim() === name || el.textContent.includes(name)),
        )[0];
        expect(item, `Expected palette item "${name}"`).toBeDefined();
        item!.dispatch('dblclick', { bubbles: true });
      });
    };

    dblClickPalette('2U Server');
    act(() => {
      clickButton('Device', container.querySelector('.inspector')!);
    });
    setInputByLabel('Bottom unit', '47', container.querySelector('.inspector')!);
    dblClickPalette('0U Single-Phase PDU 9kW 240V');
    dblClickPalette('0U Single-Phase PDU 9kW 240V');
    dblClickPalette('Acme 2RU Sidepod Panel');
    dblClickPalette('Acme 2RU Sidepod Panel');

    // 4. Add all four runs on `Cables` (`Route = Left side`).
    act(() => {
      container
        .querySelector('.inspector')!
        .queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim().startsWith('Cables'))[0]!
        .click();
    });

    const addRun = (cableSub: string, devA: string, portA: string, devB: string, portB: string) => {
      act(() => {
        clickButton('+ Cable', container.querySelector('.inspector')!);
      });
      const openCard = () => container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!;
      act(() => {
        setSelectByLabel('Cable', (o) => o.textContent.includes(cableSub), openCard());
      });
      act(() => {
        setSelectByLabel('A device', (o) => o.textContent.includes(devA), openCard());
      });
      act(() => {
        setSelectByLabel('B device', (o) => o.textContent.includes(devB), openCard());
      });
      act(() => {
        setSelectByLabel('Route', (o) => o.value === 'left', openCard());
      });
      const selectEndpointPort = (which: 0 | 1, portVal: string) => {
        act(() => {
          const portLabels = openCard().queryAll(
            (el) =>
              el.tagName === 'LABEL' &&
              (el.querySelector('.field-label')?.textContent?.trim() === 'Port' ||
                el.childNodes[0]?.textContent?.trim() === 'Port'),
          );
          const sel = portLabels[which]!.querySelector('select')!;
          const opt = sel.options.find((o) => o.value === portVal);
          expect(opt, `Expected port "${portVal}"`).toBeDefined();
          Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(sel, opt!.value);
          sel.dispatch('change', { bubbles: true });
        });
      };
      selectEndpointPort(0, portA);
      selectEndpointPort(1, portB);
    };

    addRun('C13-C14 power cord', 'PDU1', 'bank-a-c13/1', 'SRV1', 'psu/1');
    addRun('C13-C14 power cord', 'PDU2', 'bank-a-c13/1', 'SRV1', 'psu/2');
    addRun('MPO-12F to MPO-12F SMF patch', 'SPP1', 'mpo-r/2', 'SRV1', 'qsfp28/1');
    addRun('MPO-12F to MPO-12F SMF patch', 'SPP1', 'mpo-r/1', 'SPP2', 'mpo-r/1');

    expect(container.querySelector('.toolbar-msg.error')).toBeNull();

    // 5. Inspect rendered REAR panel SVG paths and verify none enters `SRV1`, `PDU1`, `PDU2`, `SPP1`, or `SPP2`.
    const svg = container.querySelector('.drawing')!;
    const panelGroups = svg.childNodes.filter(
      (ch): ch is FakeElement => ch instanceof FakeElement && ch.tagName.toUpperCase() === 'G',
    );
    const rearGroup = panelGroups.find(
      (g) => g.queryAll((n) => n.tagName.toUpperCase() === 'TEXT' && n.textContent.endsWith('— rear')).length > 0,
    )!;
    expect(rearGroup).toBeDefined();

    const hitPaths = rearGroup.queryAll(
      (n) => n.tagName.toUpperCase() === 'PATH' && n.getAttribute('stroke') === 'transparent',
    );
    expect(hitPaths).toHaveLength(4);

    // Locate device rects inside `rearGroup` via placed label `<text>` parents (`PDU1` narrow bay vs `SRV1 · ...` wide).
    const deviceRects = ['SRV1', 'PDU1', 'PDU2', 'SPP1', 'SPP2'].map((tag) => {
      const txt = rearGroup.queryAll(
        (n) =>
          n.tagName.toUpperCase() === 'TEXT' && (n.textContent === tag || n.textContent.startsWith(`${tag} ·`)),
      )[0];
      expect(txt, `Expected device label "${tag}" on REAR`).toBeDefined();
      const grp = txt!.parentNode as FakeElement;
      const r = grp.querySelector('rect')!;
      return {
        tag,
        rect: {
          x: Number(r.getAttribute('x')),
          y: Number(r.getAttribute('y')),
          w: Number(r.getAttribute('width')),
          h: Number(r.getAttribute('height')),
        },
      };
    });

    for (const hp of hitPaths) {
      const title = hp.querySelector('title')?.textContent ?? '';
      const segs = parseSvgPathSegments(hp.getAttribute('d') ?? '');
      expect(segs.length).toBeGreaterThan(0);
      for (const dev of deviceRects) {
        for (const seg of segs) {
          expect(
            segmentEntersRectInterior(seg, dev.rect),
            `Rendered SVG cable "${title}" crossed device ${dev.tag} (${JSON.stringify(dev.rect)}) with ${JSON.stringify(seg)}`,
          ).toBe(false);
        }
      }
    }

    // 6. Export standalone SVG and verify all detoured REAR cable paths are serialized with resolved CSS variables.
    const g = globalThis as Record<string, unknown>;
    const prevGetComputedStyle = g.getComputedStyle;
    const prevXmlSerializer = g.XMLSerializer;
    const proto = FakeElement.prototype as FakeElement & {
      cloneNode?: (deep?: boolean) => FakeElement;
      querySelectorAll?: (sel: string) => FakeElement[];
      viewBox?: { baseVal: { x: number; y: number; width: number; height: number } };
      remove?: () => void;
    };
    const prevClone = proto.cloneNode;
    const prevQsa = proto.querySelectorAll;
    const prevRemove = proto.remove;
    const prevViewBoxDesc = Object.getOwnPropertyDescriptor(proto, 'viewBox');

    const serializeEl = (el: FakeElement): string => {
      const attrs: string[] = [];
      for (const name of ['xmlns', 'width', 'height', 'viewBox', 'transform', 'd', 'fill', 'stroke', 'stroke-width']) {
        const v = el.getAttribute(name);
        if (v !== null) attrs.push(` ${name}="${v}"`);
      }
      if (!el.childNodes.length) return `<${el.tagName}${attrs.join('')}/>`;
      const inner = el.childNodes
        .map((c: FakeNode) => (c instanceof FakeElement ? serializeEl(c) : c.nodeType === 3 ? c.textContent : ''))
        .join('');
      return `<${el.tagName}${attrs.join('')}>${inner}</${el.tagName}>`;
    };
    const cloneEl = (el: FakeElement): FakeElement => {
      const copy = el.ownerDocument.createElementNS(el.namespaceURI, el.tagName);
      for (const name of [
        'xmlns',
        'width',
        'height',
        'viewBox',
        'transform',
        'd',
        'fill',
        'stroke',
        'stroke-width',
        'data-export',
      ]) {
        const v = el.getAttribute(name);
        if (v !== null) copy.setAttribute(name, v);
      }
      for (const c of el.childNodes) {
        if (c instanceof FakeElement) copy.appendChild(cloneEl(c));
        else if (c.nodeType === 3) copy.appendChild(el.ownerDocument.createTextNode(c.textContent));
      }
      return copy;
    };

    proto.cloneNode = function cloneNode(this: FakeElement, deep = false) {
      return deep ? cloneEl(this) : this.ownerDocument.createElementNS(this.namespaceURI, this.tagName);
    };
    proto.querySelectorAll = function querySelectorAll(this: FakeElement, sel: string) {
      return this.queryAll((node: FakeElement) => node.matchesSelector(sel));
    };
    proto.remove = function remove(this: FakeElement) {
      this.parentNode?.removeChild(this);
    };
    Object.defineProperty(proto, 'viewBox', {
      configurable: true,
      get(this: FakeElement) {
        const [x = 0, y = 0, width = 0, height = 0] = (this.getAttribute('viewBox') ?? '0 0 0 0')
          .trim()
          .split(/\s+/)
          .map(Number);
        return { baseVal: { x, y, width, height } };
      },
    });
    g.getComputedStyle = () => ({ fontFamily: 'Inter, sans-serif', getPropertyValue: () => '#2563eb' });
    g.XMLSerializer = class {
      serializeToString(node: FakeElement): string {
        return serializeEl(node);
      }
    };

    const exportedBlobs: Blob[] = [];
    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      if (obj instanceof Blob) exportedBlobs.push(obj);
      return 'blob:sidepod-routing-export';
    });
    const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    try {
      act(() => {
        clickButton('Export SVG');
      });
      expect(exportedBlobs).toHaveLength(1);
      const exportedText = await exportedBlobs[0]!.text();
      expect(exportedText).not.toContain('var(--');
      for (const hp of hitPaths) {
        expect(exportedText).toContain(`d="${hp.getAttribute('d')}"`);
      }
    } finally {
      createUrlSpy.mockRestore();
      revokeUrlSpy.mockRestore();
      if (prevGetComputedStyle === undefined) delete g.getComputedStyle;
      else g.getComputedStyle = prevGetComputedStyle;
      if (prevXmlSerializer === undefined) delete g.XMLSerializer;
      else g.XMLSerializer = prevXmlSerializer;
      const mp = proto as unknown as Record<string, unknown>;
      if (prevClone === undefined) delete mp.cloneNode;
      else proto.cloneNode = prevClone;
      if (prevQsa === undefined) delete mp.querySelectorAll;
      else proto.querySelectorAll = prevQsa;
      if (prevRemove === undefined) delete mp.remove;
      else proto.remove = prevRemove;
      if (prevViewBoxDesc === undefined) delete mp.viewBox;
      else Object.defineProperty(proto, 'viewBox', prevViewBoxDesc);
    }

    expect(errSpy).not.toHaveBeenCalled();
  });
});
