import { act, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { FakeElement, installFakeDom, restoreFakeDomGlobals } from './layout-pointer-test-dom';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { migrateRack } from '../project/migrate';
import { normalizeProject } from '../project/serializer';
import { equalSideSlots, nextFreeSideSlot, normalizeSideElement, sideSlotProblem, type SideSlot } from '../rack/side-elements';
import type { RackTemplate } from '../rack/types';
import type { DeviceDefinition, PortGroup } from '../device/types';
import { traitsOf } from '../device/categories';
import { stackedConnectorRow } from '../device/ports';
import { newDesign } from '../design/factory';
import { defaultMount, isUnmountedPlacement, newPlacement, placementProblem, recoveryMount } from '../design/placement';
import { estimateLengthM } from '../design/cabling';
import { endpointKey } from '../design/cross-rack';
import type { CableEndpoint, CableRun, RackDesign } from '../design/types';
import { rackGeometry, sideBox, sideSlotAt, sideSlotRect, unitTopY } from '../../drawing/rack-geometry';
import { placementRect } from '../../features/designer/placed-device';
import { computeCablingLayout } from '../../features/designer/cabling-view';
import { SideElementsEditor } from '../../features/racks/side-elements-editor';

// Test-local fixtures: a 2RU sidepod patch panel (six 6-connector top-down MMC ports + two plain ones on a second
// face row, all passing through to female rear adapters) and a 2RU switch with MMC ports.
const mmc = (g: Partial<PortGroup> & Pick<PortGroup, 'id' | 'label' | 'count'>): PortGroup => ({
  role: 'data', formFactor: 'MMC-16', speedGbps: 0, lanes: 16, face: 'front', rows: 1, breakoutModes: [], cableGender: 'male', ...g,
});
const panel: DeviceDefinition = {
  id: 'test-spp-2ru', name: 'Test sidepod panel 2RU', category: 'sidepod-patch-panel',
  height: { units: 2, system: 'RU' }, depthMm: 100, weightKg: 0, power: { typicalW: 0, maxW: 0 }, breakoutProfiles: [],
  ports: [
    mmc({ id: 'f1', label: 'Front 1-6', count: 6, connectorsPerPort: 6, connectorLayout: 'stacked-top-down',
      passThrough: { rearId: 'r1', rearLabel: 'Rear 1-6', rearCableGender: 'female' } }),
    mmc({ id: 'f2', label: 'Front 7-8', count: 2, faceRow: 1, firstNumber: 7, connectorLayout: 'side-by-side',
      passThrough: { rearId: 'r2', rearLabel: 'Rear 7-8', rearCableGender: 'female' } }),
  ],
};
// Same panel, connectors numbered bottom-up: the layout must flip.
const panelBottomUp: DeviceDefinition = {
  ...panel, id: 'test-spp-2ru-up', ports: panel.ports.map((g) => (g.id === 'f1' ? { ...g, connectorLayout: 'stacked' } : g)),
};
const switch2ru: DeviceDefinition = {
  id: 'test-sw-2ru', name: 'Test switch 2RU', category: 'switch',
  height: { units: 2, system: 'RU' }, depthMm: 600, weightKg: 0, power: { typicalW: 0, maxW: 0 }, breakoutProfiles: [],
  ports: [mmc({ id: 'p', label: 'Ports', count: 8, rows: 2 }), mmc({ id: 'm', label: 'Rear', count: 2, face: 'rear' })],
};

/** 48RU rack whose sidepods hold 24 two-unit slots each, top first: slot 7 = RU 35–36. */
const base = BUILTIN_CATALOG_FOR_TESTS.racks.find((r) => r.id === 'network-48ru-600-sidepods')!;
const twoUnitSlots: SideSlot[] = Array.from({ length: 24 }, (_, i) => ({ position: 47 - 2 * i, units: 2 }));
const rack: RackTemplate = {
  ...structuredClone(base), id: 'test-48ru-pods', name: 'Test 48RU pods',
  sideElements: base.sideElements.map((e) => (e.id.startsWith('sidepod') ? { ...e, slots: twoUnitSlots } : e)),
};
const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, { ...emptyProject(), devices: [panel, panelBottomUp, switch2ru], racks: [rack] });

const ep = (placementId: string, portRef: string, connector?: number): CableEndpoint => ({ placementId, portRef, ...(connector ? { connector } : {}) });
const run = (id: string, from: CableEndpoint, to: CableEndpoint, route: CableRun['route']): CableRun =>
  ({ id, from: [from], to: [to], route, mediaId: 'mmc-smf', quantity: 1 });

/** SW1 at RU 35–36, PL1 / PR1 in the sidepods' RU 35–36 slots, PL2 alone at RU 47–48, a vertical PDU, fiber runs. */
function fixtureDesign(panelId = panel.id): RackDesign {
  const d = newDesign('d', 'Pods', rack.id);
  d.placements.push(
    newPlacement('sw1', switch2ru.id, 'SW1', { kind: 'rack', position: 35, face: 'front' }),
    newPlacement('pl1', panelId, 'SPP1', { kind: 'side', elementId: 'sidepod-l', slot: 7 }),
    newPlacement('pr1', panelId, 'SPP2', { kind: 'side', elementId: 'sidepod-r', slot: 7 }),
    newPlacement('pl2', panelId, 'SPP3', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
    newPlacement('pdu1', 'pdu-vertical-3ph', 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
  );
  d.cables.push(
    run('c1', ep('sw1', 'p/1'), ep('pl1', 'f1/1', 1), 'left'),
    run('c2', ep('sw1', 'p/2'), ep('pr1', 'f1/1', 1), 'right'),
    run('c3', ep('sw1', 'p/3'), ep('pl1', 'f1/2', 3), 'left'),
  );
  return d;
}

describe('side element slots: explicit unit ranges', () => {
  it('migrates the old equal-division slot count to unit ranges, slot 1 at the top', () => {
    expect(equalSideSlots(2, 48)).toEqual([{ position: 25, units: 24 }, { position: 1, units: 24 }]);
    expect(equalSideSlots(1, 48)).toEqual([{ position: 1, units: 48 }]);
    expect(equalSideSlots(3, 42)).toEqual([{ position: 29, units: 14 }, { position: 15, units: 14 }, { position: 1, units: 14 }]);
    expect(equalSideSlots(0, 48)).toEqual([]);
    // Stand-alone rack files and project racks migrate with their own height.
    const migrated = migrateRack({ id: 'x', units: 48, sideElements: [{ id: 'pod', side: 'left', slots: 2 }, { id: 'cm', side: 'right', slots: 0 }] });
    expect((migrated.sideElements as { slots: SideSlot[] }[]).map((e) => e.slots)).toEqual([[{ position: 25, units: 24 }, { position: 1, units: 24 }], []]);
    const p = normalizeProject({ racks: [{ id: 'y', units: 42, depthMm: 1000, sideElements: [{ id: 'pod', side: 'left', faces: 'both', slots: 3 }] }] });
    expect(p.racks[0].sideElements[0].slots).toEqual(equalSideSlots(3, 42));
    // Already a list: kept as stored (order included).
    const kept = [{ position: 1, units: 2 }, { position: 40, units: 2 }];
    expect(migrateRack({ id: 'z', units: 48, sideElements: [{ id: 'pod', side: 'left', faces: 'both', slots: kept }] }).sideElements).toEqual([
      { id: 'pod', side: 'left', faces: 'both', slots: kept },
    ]);
  });

  it('sanitises slots without moving them, and reports out-of-rack and overlapping slots', () => {
    const el = normalizeSideElement({ ...rack.sideElements[1], slots: [{ position: 46.6, units: 4 }, { position: 0, units: 0 }, { position: 10, units: 2 }, { position: 11, units: 1 }] });
    expect(el.slots).toEqual([{ position: 47, units: 4 }, { position: 1, units: 1 }, { position: 10, units: 2 }, { position: 11, units: 1 }]);
    expect(sideSlotProblem(el, 1, rack)).toMatch(/slot 1 \(RU 47–50\) is outside the rack \(RU 1–48\)/);
    expect(sideSlotProblem(el, 2, rack)).toBeUndefined();
    expect(sideSlotProblem(el, 3, rack)).toMatch(/slot 3 \(RU 10–11\) overlaps slot 4 \(RU 11\)/);
    expect(nextFreeSideSlot(el, rack.units)).toEqual({ position: 46, units: 1 });
    // A device in a bad slot has a placement problem.
    const bad: RackTemplate = { ...rack, id: 'bad', sideElements: rack.sideElements.map((e) => (e.id === 'sidepod-l' ? el : e)) };
    const l2 = new Library(BUILTIN_CATALOG_FOR_TESTS, { ...emptyProject(), devices: [panel], racks: [bad] });
    const d = newDesign('d', 'D', 'bad');
    expect(placementProblem(l2, d, panel, { kind: 'side', elementId: 'sidepod-l', slot: 1 })).toMatch(/outside the rack/);
    expect(placementProblem(l2, d, panel, { kind: 'side', elementId: 'sidepod-l', slot: 3 })).toMatch(/overlaps slot 4/);
  });

  afterEach(() => restoreFakeDomGlobals());

  it('the Racks editor adds, edits and removes slots in place (slot numbers are list order)', async () => {
    const { container } = installFakeDom();
    const { createRoot } = await import('react-dom/client');
    const root = createRoot(container as unknown as Element);
    let latest: RackTemplate = { ...rack, sideElements: [{ ...rack.sideElements[1], slots: [{ position: 35, units: 2 }] }] };
    function Harness() {
      const [r, setR] = useState(latest);
      return <SideElementsEditor rack={r} onChange={(n) => { latest = n; setR(n); }} selectedId="sidepod-l" onSelect={() => {}} />;
    }
    act(() => root.render(<Harness />));
    const byLabel = (label: string) => container.queryAll((el) => el.getAttribute('aria-label') === label)[0]!;
    const type = (inp: FakeElement, text: string) => act(() => {
      inp.focus();
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(inp, text);
      inp.dispatch('input', { bubbles: true });
    });
    // + Slot: one unit at the highest unit no slot covers.
    act(() => container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '+ Slot')[0]!.click());
    expect(latest.sideElements[0].slots).toEqual([{ position: 35, units: 2 }, { position: 48, units: 1 }]);
    type(byLabel('Slot 2 bottom RU'), '47');
    type(byLabel('Slot 2 height'), '2');
    expect(latest.sideElements[0].slots).toEqual([{ position: 35, units: 2 }, { position: 47, units: 2 }]);
    // Past the rack top: kept as typed and marked, never clamped.
    type(byLabel('Slot 2 height'), '3');
    expect(latest.sideElements[0].slots[1]).toEqual({ position: 47, units: 3 });
    expect(container.textContent).toContain('⚠ RU 47–49');
    act(() => byLabel('Remove slot 1').click());
    expect(latest.sideElements[0].slots).toEqual([{ position: 47, units: 3 }]);
    act(() => root.unmount());
  });

  it('the Racks editor lists each slot with its unit range, bottom unit, height and a remove button', () => {
    const el = { ...rack.sideElements[1], slots: [{ position: 35, units: 2 }, { position: 47, units: 4 }] };
    const html = renderToStaticMarkup(
      <SideElementsEditor rack={{ ...rack, sideElements: [el] }} onChange={() => {}} selectedId={el.id} onSelect={() => {}} />,
    );
    expect(html).toContain('Slots (2)');
    expect(html).toContain('RU 35–36');
    expect(html).toContain('aria-label="Slot 1 bottom RU"');
    expect(html).toContain('aria-label="Slot 2 height"');
    expect(html).toContain('aria-label="Remove slot 2"');
    expect(html).toContain('⚠ RU 47–50');
    expect(html).toContain('+ Slot');
  });
});

describe('sidepod patch panels', () => {
  it('mount only in a side slot that is tall enough', () => {
    expect(traitsOf('sidepod-patch-panel')).toMatchObject({ label: 'Sidepod Patch Panel', labelPrefix: 'SPP', allowsZeroU: false, sideOnly: true });
    const d = fixtureDesign();
    // Rack body: rejected with a clear message, and drawn as unmounted.
    expect(placementProblem(lib, d, panel, { kind: 'rack', position: 10, face: 'front' })).toMatch(/mounts only in a side element slot/);
    const onRails = { ...newDesign('r', 'R', rack.id), placements: [newPlacement('x', panel.id, 'SPP9', { kind: 'rack', position: 10, face: 'front' })] };
    expect(isUnmountedPlacement(lib, onRails, onRails.placements[0])).toBe(true);
    expect(recoveryMount(lib, onRails, onRails.placements[0])).toEqual({ kind: 'side', elementId: 'sidepod-l', slot: 1 });
    // A free two-unit slot is fine; an occupied one is not.
    expect(placementProblem(lib, d, panel, { kind: 'side', elementId: 'sidepod-l', slot: 8 })).toBeUndefined();
    expect(placementProblem(lib, d, panel, { kind: 'side', elementId: 'sidepod-l', slot: 7 })).toBe('Side slot occupied');
    // Too tall: a one-unit slot.
    const short: RackTemplate = { ...rack, id: 'short', sideElements: rack.sideElements.map((e) => (e.id === 'sidepod-l' ? { ...e, slots: [{ position: 48, units: 1 }, { position: 45, units: 2 }] } : e)) };
    const l2 = new Library(BUILTIN_CATALOG_FOR_TESTS, { ...emptyProject(), devices: [panel], racks: [short] });
    const empty = newDesign('e', 'E', 'short');
    expect(placementProblem(l2, empty, panel, { kind: 'side', elementId: 'sidepod-l', slot: 1 })).toBe('Too tall for Sidepod L slot 1 (1RU)');
    // The default mount skips the PDU bay (takes PDUs only) and the short slot.
    expect(defaultMount(l2, empty, panel)).toEqual({ kind: 'side', elementId: 'sidepod-l', slot: 2 });
    // 0U devices still fill any slot.
    expect(placementProblem(l2, empty, lib.devices.get('pdu-vertical-3ph')!, { kind: 'side', elementId: 'pdu-bay-l', slot: 1 })).toBeUndefined();
  });

  it('draws a slot and an RU-high side device at their own units, level with the rack device beside them', () => {
    const d = fixtureDesign();
    const geo = rackGeometry(rack, 0);
    const box = sideBox(geo, 'sidepod-l')!;
    const slot = sideSlotRect(box, 7)!;
    expect(slot.y).toBeCloseTo(unitTopY(geo, rack, 36));
    expect(slot.h).toBeCloseTo(2 * geo.unitPx);
    expect(sideSlotAt(geo, slot.x + slot.w / 2, slot.y + slot.h / 2)).toEqual({ elementId: 'sidepod-l', slot: 7 });
    const placed = (id: string) => {
      const p = d.placements.find((x) => x.id === id)!;
      return placementRect(p, lib.devices.get(p.deviceId)!, rack, geo);
    };
    expect(placed('pl1').y).toBeCloseTo(unitTopY(geo, rack, 36));
    expect(placed('pl1').h).toBeCloseTo(2 * geo.unitPx);
    expect(placed('sw1').y).toBeCloseTo(placed('pl1').y);
    // An RU-high device in a taller slot (the built-in full-height sidepod slot) sits at the slot's top.
    const fullGeo = rackGeometry(base, 0);
    const tallRect = placementRect(newPlacement('t', panel.id, 'T', { kind: 'side', elementId: 'sidepod-r', slot: 1 }), panel, base, fullGeo);
    expect(tallRect.y).toBeCloseTo(unitTopY(fullGeo, base, 48));
    expect(tallRect.h).toBeCloseTo(2 * fullGeo.unitPx);
  });

  it('estimates cable lengths from the same geometry', () => {
    const d = fixtureDesign();
    // Same height as the switch: sidepod centre 150 mm + half body 300 mm + 0 vertical + 0.2 m slack -> 1.0 m.
    expect(estimateLengthM(lib, d, run('a', ep('sw1', 'p/1'), ep('pl1', 'f1/1', 1), 'left'))).toBe(1);
    expect(estimateLengthM(lib, d, run('b', ep('sw1', 'p/2'), ep('pr1', 'f1/1', 1), 'right'))).toBe(1);
    // RU 47–48 is 12 RU higher: 450 + 533 mm + 0.2 m -> 1.5 m.
    expect(estimateLengthM(lib, d, run('c', ep('sw1', 'p/1'), ep('pl2', 'f1/1', 1), 'left'))).toBe(1.5);
    // Vertical PDU outlets keep their own heights down the full-height bay slot: the top one is nearer the switch.
    expect(estimateLengthM(lib, d, run('p1', ep('pdu1', 'bank-a-c13/1'), ep('sw1', ''), 'left'))).toBe(1.5);
    expect(estimateLengthM(lib, d, run('p2', ep('pdu1', 'bank-c-c19/7'), ep('sw1', ''), 'left'))).toBe(2.5);
  });
});

describe("connector layout 'stacked-top-down'", () => {
  it('puts connector 1 at the top and counts down; stacked keeps 1 at the bottom', () => {
    expect([1, 2, 3].map((k) => stackedConnectorRow({ connectorLayout: 'stacked-top-down' }, k, 3))).toEqual([0, 1, 2]);
    expect([1, 2, 3].map((k) => stackedConnectorRow({ connectorLayout: 'stacked' }, k, 3))).toEqual([2, 1, 0]);
    const ys = (panelId: string) => {
      const layout = computeCablingLayout(lib, fixtureDesign(panelId), ['front', 'rear']);
      const dev = layout.devices.find((x) => x.p.id === 'pl1' && x.face === 'front')!;
      return [1, 2, 3, 4, 5, 6].map((c) => dev.legs.find((l) => l.ep.portRef === 'f1/1' && l.ep.connector === c)!.y);
    };
    const down = ys(panel.id);
    expect(down).toEqual([...down].sort((a, b) => a - b));
    expect(new Set(down).size).toBe(6);
    expect(ys(panelBottomUp.id)).toEqual([...down].reverse());
  });
});

describe('Cabling view: RU-high side devices share the row of the rack devices they overlap', () => {
  const layout = computeCablingLayout(lib, fixtureDesign(), ['front', 'rear']);
  const box = (id: string, face: 'front' | 'rear') => layout.devices.find((x) => x.p.id === id && x.face === face)!;

  it('left panel | switch | right panel in one row, in both blocks, rows aligned', () => {
    for (const face of ['front', 'rear'] as const) {
      const [pl, sw, pr] = [box('pl1', face), box('sw1', face), box('pr1', face)];
      expect(pl && sw && pr, face).toBeTruthy();
      expect(pl.y, face).toBe(sw.y);
      expect(pr.y, face).toBe(sw.y);
      expect(pl.x + pl.w, face).toBeLessThan(sw.x);
      expect(sw.x + sw.w, face).toBeLessThan(pr.x);
    }
    expect(box('pl1', 'rear').y).toBe(box('pl1', 'front').y);
    // The rear block shows the panel's pass-through rear adapters.
    expect(box('pl1', 'rear').legs.some((l) => l.ep.portRef.startsWith('r1/'))).toBe(true);
    // A panel overlapping no rack device gets its own row, in top-unit order (RU 47–48 above RU 35–36).
    expect(box('pl2', 'front').y + box('pl2', 'front').h).toBeLessThan(box('sw1', 'front').y);
    // Vertical PDUs stay strips beside the rear block.
    expect(layout.leftSide.map((x) => x.p.id)).toEqual(['pdu1']);
    expect(layout.devices.filter((x) => x.p.id === 'pl1')).toHaveLength(2);
  });

  it('lines drop below their connector and never cross or graze another connector', () => {
    const legs = layout.devices.flatMap((x) => x.legs);
    expect(layout.lines.map((l) => l.runId).sort()).toEqual(['c1', 'c2', 'c3']);
    for (const line of layout.lines) {
      const [p0, p1] = line.points;
      expect(p1[0], line.key).toBe(p0[0]);
      expect(p1[1], line.key).toBeGreaterThan(p0[1]);
      // The line's own connectors (an end without a connector number is the port's only connector).
      const own = (l: (typeof legs)[number]) => [line.a, line.b].some((e) =>
        e.placementId === l.ep.placementId && e.portRef === l.ep.portRef && (e.connector === undefined || e.connector === l.ep.connector));
      for (let i = 0; i + 1 < line.points.length; i++) {
        const [[x1, y1], [x2, y2]] = [line.points[i], line.points[i + 1]];
        // 1 px clearance: a line running along a connector's edge counts as crossing it.
        const crossed = legs.find((l) => !own(l)
          && Math.max(x1, x2) > l.x - 1 && Math.min(x1, x2) < l.x + l.w + 1 && Math.max(y1, y2) > l.y - 1 && Math.min(y1, y2) < l.y + l.h + 1);
        expect(crossed && endpointKey(crossed.ep), `${line.key} segment ${i}`).toBeUndefined();
      }
    }
  });
});
