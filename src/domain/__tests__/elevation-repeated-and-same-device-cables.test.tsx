import { act } from 'react';
import { emptyProjectWithTestDevices, CATALOG_DEVICE_FIXTURES } from './catalog-fixture';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { bodyX, rackGeometry, unitTopY } from '../../drawing/rack-geometry';
import { cableGutter, cableLinks, LANE_MIN, routeCables } from '../../features/designer/cable-routes';
import { planCable } from '../design/cable-assign';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { DEVICE_TEMPLATES } from '../device/templates';
import type { DeviceDefinition } from '../device/types';
import { Library } from '../library/library';
import { onFace } from '../rack/side-elements';
import { FakeElement, FakeNode, installFakeDom, restoreFakeDomGlobals } from './layout-pointer-test-dom';

let cleanupFn: (() => void | Promise<void>) | undefined;

afterEach(async () => {
  if (cleanupFn) {
    const fn = cleanupFn;
    cleanupFn = undefined;
    await fn();
  }
  restoreFakeDomGlobals();
});

function buildRepeatableSwitch(id = 'rep-switch-1ru'): DeviceDefinition {
  const base = DEVICE_TEMPLATES.find((t) => t.id === 'switch')!.build(id);
  return { ...base, repeatable: true };
}

describe('Rack Designer Elevation cable routing for repeated placement copies and same-device ports', () => {
  it('routes intra-stack cables between repeated placement copies at each copy unit and widens gutters per copy link', () => {
    const repSw = buildRepeatableSwitch();
    const lib = new Library(BUILTIN_CATALOG, { ...emptyProjectWithTestDevices(), devices: [...CATALOG_DEVICE_FIXTURES, repSw] });
    const rack = lib.racks.get('network-42ru-600')!;
    const geo = rackGeometry(rack, 34);

    const design = newDesign('d-rep', 'Stack Rack', rack.id);
    const sw = newPlacement('sw', repSw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' });
    sw.repeat = 3;
    const pp = newPlacement('pp', 'fiber-housing-2ru-144xmpo8', 'PP1', { kind: 'rack', position: 10, face: 'front' });
    design.placements.push(sw, pp);

    const c12 = planCable(
      lib,
      design,
      [{ placementId: 'sw', portRef: 'data/1' }],
      [{ placementId: 'sw@2', portRef: 'data/1' }],
      'dac-800g',
      'left',
    );
    const c23 = planCable(
      lib,
      design,
      [{ placementId: 'sw@2', portRef: 'data/2' }],
      [{ placementId: 'sw@3', portRef: 'data/2' }],
      'dac-800g',
      'left',
    );
    expect(c12.error).toBeUndefined();
    expect(c23.error).toBeUndefined();
    design.cables.push(
      { id: 'c12', ...c12.runs[0]! },
      { id: 'c23', ...c23.runs[0]! },
    );

    const links = cableLinks(lib, design);
    expect(links.map((l) => [l.placementIds.join('|'), l.route, l.faces.join('+')])).toEqual([
      ['sw|sw@2', 'left', 'front'],
      ['sw@2|sw@3', 'left', 'front'],
    ]);

    const frontRoutes = routeCables(lib, design, rack, geo, 'front');
    expect(frontRoutes).toHaveLength(2);
    expect(routeCables(lib, design, rack, geo, 'rear')).toHaveLength(0);

    const leftBodyEdge = bodyX(geo);
    const yU1 = unitTopY(geo, rack, 1) + 4;
    const yU2 = unitTopY(geo, rack, 2) + 4;
    const yU3 = unitTopY(geo, rack, 3) + 4;

    const r12 = frontRoutes.find((r) => r.link.key.startsWith('sw|sw@2#'))!;
    expect(r12.paths[0]).toEqual([
      [r12.paths[0]![0]![0], yU2],
      [r12.paths[0]![0]![0], yU1],
    ]);
    expect(r12.paths.slice(1).map((pts) => pts[0])).toEqual([
      [leftBodyEdge, yU1],
      [leftBodyEdge, yU2],
    ]);

    const r23 = frontRoutes.find((r) => r.link.key.startsWith('sw@2|sw@3#'))!;
    expect(r23.paths[0]).toEqual([
      [r23.paths[0]![0]![0], yU3],
      [r23.paths[0]![0]![0], yU2],
    ]);
    expect(r23.paths.slice(1).map((pts) => pts[0])).toEqual([
      [leftBodyEdge, yU2],
      [leftBodyEdge, yU3],
    ]);

    // Many repeated copies cabled to an aggregation switch widen the side channel so every copy lane stays >= LANE_MIN apart.
    const dense = newDesign('d-dense', 'Dense Stack', rack.id);
    const stack = newPlacement('srv', repSw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' });
    stack.repeat = 30;
    const agg = newPlacement('agg', repSw.id, 'TOR1', { kind: 'rack', position: 42, face: 'front' });
    dense.placements.push(stack, agg);
    for (let k = 0; k < 30; k++) {
      const instId = k === 0 ? 'srv' : `srv@${k + 1}`;
      dense.cables.push({
        id: `up-${k + 1}`,
        from: [{ placementId: instId, portRef: 'data/1' }],
        to: [{ placementId: 'agg', portRef: `data/${k + 1}` }],
        route: 'left',
        mediaId: 'dac-800g',
        quantity: 1,
      });
    }
    const wideGutter = cableGutter(lib, dense, 34);
    expect(wideGutter).toBeGreaterThan(34);
    const denseLanes = routeCables(lib, dense, rack, rackGeometry(rack, wideGutter), 'front')
      .map((r) => r.paths[0]![0]![0])
      .sort((a, b) => a - b);
    expect(denseLanes).toHaveLength(30);
    for (let i = 1; i < denseLanes.length; i++) {
      expect(denseLanes[i]! - denseLanes[i - 1]!).toBeGreaterThanOrEqual(LANE_MIN - 1e-9);
    }
  });

  it('draws same-device hairpins without crossing peer links or drawing single-ended rear-PDU links on the front face', () => {
    const repSw = buildRepeatableSwitch();
    const frontOnlyPanel: DeviceDefinition = {
      ...DEVICE_TEMPLATES.find((t) => t.id === 'patch-panel')!.build('front-only-pp'),
      name: 'Half-depth Front Patch Panel',
      depthMm: 150,
      ports: [
        {
          id: 'lc',
          label: 'LC',
          role: 'data',
          formFactor: 'LC',
          count: 12,
          speedGbps: 0,
          lanes: 2,
          face: 'front',
          rows: 1,
          breakoutModes: [],
        },
      ],
    };
    const lib = new Library(BUILTIN_CATALOG, { ...emptyProjectWithTestDevices(), devices: [...CATALOG_DEVICE_FIXTURES, repSw, frontOnlyPanel] });
    const rack = lib.racks.get('network-42ru-600')!;
    const rackFront = { ...rack, sideElements: rack.sideElements.filter((e) => onFace(e, 'front')) };
    const rackRear = { ...rack, sideElements: rack.sideElements.filter((e) => onFace(e, 'rear')) };
    const geoFront = rackGeometry(rackFront, 34);
    const geoRear = rackGeometry(rackRear, 34);

    const d = newDesign('d-loop', 'Loop Rack', rack.id);
    const sw = newPlacement('sw', repSw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' });
    sw.repeat = 3;
    const pp = newPlacement('pp', 'fiber-housing-2ru-144xmpo8', 'PP1', { kind: 'rack', position: 10, face: 'front' });
    const fpp = newPlacement('fpp', frontOnlyPanel.id, 'PP2', { kind: 'rack', position: 20, face: 'front' });
    const pdu = newPlacement('pdu', 'pdu-vertical-3ph', 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 });
    d.placements.push(sw, pp, fpp, pdu);

    d.cables.push(
      // Middle copy SW2 (`sw@2` at U2) has a same-device loopback plus peer links to SW1 (below) and SW3 (above) on `left`.
      {
        id: 'sw2-self',
        from: [{ placementId: 'sw@2', portRef: 'data/1' }],
        to: [{ placementId: 'sw@2', portRef: 'data/2' }],
        route: 'left',
        mediaId: 'dac-800g',
        quantity: 1,
      },
      {
        id: 'sw2-down',
        from: [{ placementId: 'sw@2', portRef: 'data/3' }],
        to: [{ placementId: 'sw', portRef: 'data/3' }],
        route: 'left',
        mediaId: 'dac-800g',
        quantity: 1,
      },
      {
        id: 'sw2-up',
        from: [{ placementId: 'sw@2', portRef: 'data/4' }],
        to: [{ placementId: 'sw@3', portRef: 'data/4' }],
        route: 'left',
        mediaId: 'dac-800g',
        quantity: 1,
      },
      // 2RU fiber housing PP1 has a front hairpin on `right` and a rear hairpin on `right`.
      {
        id: 'pp-front',
        from: [{ placementId: 'pp', portRef: 'fc1/1' }],
        to: [{ placementId: 'pp', portRef: 'fc1/2' }],
        route: 'right',
        mediaId: 'mpo8-smf',
        quantity: 1,
      },
      {
        id: 'pp-rear',
        from: [{ placementId: 'pp', portRef: 'rc1/1' }],
        to: [{ placementId: 'pp', portRef: 'rc1/2' }],
        route: 'right',
        mediaId: 'mpo8-smf',
        quantity: 1,
      },
      // Half-depth front-only panel with `Port: any` loopback: drawn on front, omitted on rear where PP2 is not visible.
      {
        id: 'fpp-any',
        from: [{ placementId: 'fpp', portRef: '' }],
        to: [{ placementId: 'fpp', portRef: '' }],
        route: 'right',
        mediaId: 'lc-smf',
        quantity: 1,
      },
      // Rear-only PDU bay to front RJ45 port: 2-device link whose PDU end is absent on front — must NOT draw as a self-loop on front.
      {
        id: 'pdu-mgmt',
        from: [{ placementId: 'pdu', portRef: 'mgmt/1' }],
        to: [{ placementId: 'sw', portRef: 'mgmt/1' }],
        route: 'left',
        mediaId: 'cat6a',
        quantity: 1,
      },
    );

    const front = routeCables(lib, d, rack, geoFront, 'front');
    const rear = routeCables(lib, d, rack, geoRear, 'rear');

    expect(front.map((r) => r.link.runs[0]!.id).sort()).toEqual([
      'fpp-any',
      'pp-front',
      'sw2-down',
      'sw2-self',
      'sw2-up',
    ]);
    expect(rear.map((r) => r.link.runs[0]!.id).sort()).toEqual(['pdu-mgmt', 'pp-rear']);

    // Verify SW2 self-loop sits in the innermost left lane (closest to the rack frame) with 2 distinct stubs inside U2,
    // and never crosses SW2->SW1 (downward) or SW2->SW3 (upward).
    const sw2Self = front.find((r) => r.link.runs[0]!.id === 'sw2-self')!;
    const sw2Down = front.find((r) => r.link.runs[0]!.id === 'sw2-down')!;
    const sw2Up = front.find((r) => r.link.runs[0]!.id === 'sw2-up')!;

    const selfLaneX = sw2Self.paths[0]![0]![0];
    const downLaneX = sw2Down.paths[0]![0]![0];
    const upLaneX = sw2Up.paths[0]![0]![0];
    expect(selfLaneX).toBeLessThan(geoFront.originX);
    expect(selfLaneX).toBeGreaterThan(downLaneX);
    expect(selfLaneX).toBeGreaterThan(upLaneX);

    const u2Top = unitTopY(geoFront, rack, 2);
    const [selfSpine, selfStubTop, selfStubBottom] = sw2Self.paths;
    expect(selfSpine![1]![1] - selfSpine![0]![1]).toBeGreaterThanOrEqual(8);
    expect(selfStubTop![0]![1]).toBeGreaterThan(u2Top);
    expect(selfStubBottom![0]![1]).toBeLessThan(u2Top + geoFront.unitPx);
  });

  it('renders, highlights, selects, filters, and exports Elevation routes for repeated copies and same-device runs end-to-end', async () => {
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
      if (!target) {
        const available = (scope ?? container).queryAll((el) => el.tagName === 'BUTTON').map((b) => b.textContent.trim());
        throw new Error(`Expected button "${text}", found: ${JSON.stringify(available)}`);
      }
      expect(target.disabled).toBe(false);
      target.click();
    };

    // 1. Devices: create `+ New` -> `Switch`, check `Repeatable` in `devices.right.general`.
    act(() => {
      const sidebarHead = container.querySelector('.sidebar-head')!;
      clickButton('+ New', sidebarHead);
    });
    act(() => {
      const switchItem = doc.body.queryAll(
        (el) => el.classList.contains('menu-item') && el.textContent.startsWith('SwitchData ports'),
      )[0]!;
      switchItem.click();
    });
    act(() => {
      const repCheck = container
        .queryAll((el) => el.tagName === 'LABEL' && el.textContent.trim() === 'Repeatable')[0]!
        .querySelector('input')!;
      repCheck.checked = true;
      repCheck.dispatch('click', { bubbles: true });
    });

    // 2. Switch to `Rack Designer`, create `+ New` -> `Create`, double-click `New switch` (`SW1` at U1).
    useAppStore.getState().setTab('designer');
    act(() => {
      root.render(<DesignerModule />);
    });
    act(() => {
      const sidebarHead = container.querySelector('.sidebar-head')!;
      clickButton('+ New', sidebarHead);
    });
    act(() => {
      clickButton('Create');
    });
    act(() => {
      const newSwPalette = container.queryAll(
        (el) => el.classList.contains('palette-item') && el.textContent.includes('New switch'),
      )[0]!;
      newSwPalette.dispatch('dblclick', { bubbles: true });
    });

    // 3. Open `Device` tab, set `Repeat` to `2` (`SW1` at U1, `SW2` at U2), double-click `2RU 144x MPO-8 Fiber Housing (24x 6P)` (`PP1` at U3-U4).
    act(() => {
      const inspector = container.querySelector('.inspector')!;
      clickButton('Device', inspector);
    });
    act(() => {
      const repInput = container
        .queryAll((el) => el.tagName === 'LABEL' && el.closest('.inspector-inner') !== null && el.textContent.startsWith('Repeat'))[0]!
        .querySelector('input')!;
      repInput.focus();
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(repInput, '2');
      repInput.dispatch('input', { bubbles: true });
    });
    act(() => {
      const repInput = container
        .queryAll((el) => el.tagName === 'LABEL' && el.closest('.inspector-inner') !== null && el.textContent.startsWith('Repeat'))[0]!
        .querySelector('input')!;
      repInput.blur();
    });
    act(() => {
      const ppPalette = container.queryAll(
        (el) => el.classList.contains('palette-item') && el.textContent.includes('2RU 144x MPO-8 Fiber Housing (24x 6P)'),
      )[0]!;
      ppPalette.dispatch('dblclick', { bubbles: true });
    });

    // 4. Switch to `Cabling`, assign `SW1 data/1 -> SW2 data/1` (`800G OSFP DAC`, `Left side`) and `PP1 fc1/1 -> PP1 fc1/2` (`MPO-8F to MPO-8F SMF patch`, `Right side`).
    act(() => {
      clickButton('Cabling');
    });

    const swId = useAppStore.getState().project.rackDesigns[0]!.placements[0]!.id;
    const ppId = useAppStore.getState().project.rackDesigns[0]!.placements[1]!.id;

    const clickConnectorLeg = (dataK: string) => {
      const g = container.queryAll((el) => el.getAttribute('data-k') === dataK)[0];
      expect(g, `Expected connector leg "${dataK}"`).toBeDefined();
      g!.dispatch('pointerdown', { bubbles: true, button: 0, pointerId: 1 });
      doc.defaultView.dispatch('pointerup', { bubbles: true, button: 0, pointerId: 1 });
    };

    const setToolbarSelectByOptionText = (substr: string) => {
      const sel = container
        .queryAll((el) => el.tagName === 'SELECT' && el.options.some((o) => o.textContent.includes(substr)))[0];
      expect(sel, `Expected select with option containing "${substr}"`).toBeDefined();
      const opt = sel!.options.find((o) => o.textContent.includes(substr))!;
      Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(sel, opt.value);
      sel!.dispatch('change', { bubbles: true });
    };

    act(() => {
      clickConnectorLeg(`${swId}|data/1|`);
      clickConnectorLeg(`${swId}@2|data/1|`);
    });
    act(() => {
      setToolbarSelectByOptionText('800G OSFP DAC');
      setToolbarSelectByOptionText('Left side');
    });
    act(() => {
      clickButton('Assign 1 cable');
    });

    // Selecting free connectors on PP1 clears the previous cable focus and prepares the same-device hairpin.
    act(() => {
      clickConnectorLeg(`${ppId}|fc1/1|1`);
      clickConnectorLeg(`${ppId}|fc1/2|1`);
    });
    act(() => {
      setToolbarSelectByOptionText('MPO-8F to MPO-8F SMF patch (8F, Type B)');
      setToolbarSelectByOptionText('Right side');
    });
    act(() => {
      clickButton('Assign 1 cable');
    });

    expect(useAppStore.getState().project.rackDesigns[0]!.cables).toHaveLength(2);
    expect(container.textContent).toContain('Cables (2)');

    // 5. Switch back to `Elevation` and inspect rendered cable route `<path>` elements and selection highlights.
    act(() => {
      clickButton('Elevation');
    });

    const getHitPaths = () =>
      container.queryAll((el) => el.tagName === 'path' && el.getAttribute('stroke') === 'transparent');
    const getSelectionCasings = () =>
      container.queryAll(
        (el) =>
          el.tagName === 'path' &&
          el.getAttribute('stroke') === 'var(--canvas-selection)' &&
          el.getAttribute('stroke-width') === '3',
      );
    const getColoredLinePaths = () =>
      container.queryAll(
        (el) =>
          el.tagName === 'path' &&
          el.getAttribute('fill') === 'none' &&
          el.getAttribute('stroke') !== 'transparent' &&
          el.getAttribute('stroke') !== 'var(--canvas-selection)' &&
          el.getAttribute('stroke') !== 'var(--status-danger)',
      );

    // Both `SW1 <-> SW2` (left) and `PP1 <-> PP1` (right) are drawn on Front (and 0 on Rear since both are front-only).
    expect(getHitPaths()).toHaveLength(2);
    expect(getColoredLinePaths()).toHaveLength(2);
    const hitTitles = getHitPaths().map((p) => p.textContent).sort();
    expect(hitTitles).toEqual([
      'PP1 ↔ PP1 · 1 cable · right side\n1× MPO-8F to MPO-8F SMF patch (8F, Type B)',
      'SW1 ↔ SW2 · 1 cable · left side\n1× 800G OSFP DAC',
    ]);

    // Clear active selection by pressing on the canvas paper background, then select each run in `designer.right.cables`.
    act(() => {
      const paper = container.queryAll(
        (el) => el.tagName === 'rect' && el.getAttribute('fill') === 'var(--canvas-paper)',
      )[0]!;
      paper.dispatch('pointerdown', { bubbles: true, button: 0 });
    });
    expect(getSelectionCasings()).toHaveLength(0);

    // Open `SW1 data/1 -> SW2 data/1` in `Cables` inspector: highlights `SW1 <-> SW2` and dims `PP1 <-> PP1`.
    const detailsCards = () =>
      container.queryAll((el) => el.tagName === 'DETAILS' && el.classList.contains('card'));
    expect(detailsCards()).toHaveLength(2);

    act(() => {
      const swDetails = detailsCards().find((d) => d.textContent.includes('SW1 data/1 → SW2 data/1'))!;
      swDetails.open = true;
      swDetails.dispatch('toggle', { bubbles: false });
    });
    expect(getSelectionCasings()).toHaveLength(1);
    const swHit = getHitPaths().find((p) => p.textContent.startsWith('SW1 ↔ SW2'))!;
    expect(getSelectionCasings()[0]!.getAttribute('d')).toBe(swHit.getAttribute('d'));
    // Unselected `PP1 <-> PP1` line is dimmed (`stroke-opacity="0.12"`).
    expect(
      getColoredLinePaths().some((p) => p.getAttribute('stroke-opacity') === '0.12'),
    ).toBe(true);

    // Select `PP1 fc1/1.1 -> PP1 fc1/2.1` by clicking its hit-target `<path>` directly on Elevation:
    act(() => {
      const ppHit = getHitPaths().find((p) => p.textContent.startsWith('PP1 ↔ PP1'))!;
      ppHit.dispatch('pointerdown', { bubbles: true, button: 0 });
    });
    expect(getSelectionCasings()).toHaveLength(1);
    const ppHitAfter = getHitPaths().find((p) => p.textContent.startsWith('PP1 ↔ PP1'))!;
    expect(getSelectionCasings()[0]!.getAttribute('d')).toBe(ppHitAfter.getAttribute('d'));
    const ppDetails = detailsCards().find((d) => d.textContent.includes('PP1 fc1/1'))!;
    expect(ppDetails.open).toBe(true);

    // 6. Exercise `Devices 2/2 ▾` and `Cables 2/2 ▾` filters on Elevation:
    const fullWidth = Number(container.querySelector('.drawing')!.getAttribute('width'));
    expect(fullWidth).toBeCloseTo(1237.6, 1);

    act(() => {
      clickButton('Devices 2/2 ▾');
    });
    act(() => {
      const swCheck = container
        .queryAll((el) => el.classList.contains('check') && el.querySelector('span')?.textContent === 'SW1')[0]!
        .querySelector('input')!;
      swCheck.checked = false;
      swCheck.dispatch('click', { bubbles: true });
    });
    expect(getHitPaths().map((p) => p.textContent.split(' · ')[0])).toEqual(['PP1 ↔ PP1']);

    act(() => {
      clickButton('None');
    });
    expect(getHitPaths()).toHaveLength(0);
    // Hiding all runs collapses the side cable gutters.
    expect(Number(container.querySelector('.drawing')!.getAttribute('width'))).toBeLessThan(fullWidth);

    act(() => {
      clickButton('All');
    });
    expect(getHitPaths()).toHaveLength(2);
    expect(Number(container.querySelector('.drawing')!.getAttribute('width'))).toBeCloseTo(fullWidth, 1);
    act(() => {
      clickButton('Devices 2/2 ▾');
    });

    act(() => {
      clickButton('Cables 2/2 ▾');
    });
    act(() => {
      const dacCheck = container
        .queryAll((el) => el.classList.contains('check') && el.textContent.includes('800G OSFP DAC'))[0]!
        .querySelector('input')!;
      dacCheck.checked = false;
      dacCheck.dispatch('click', { bubbles: true });
    });
    expect(getHitPaths().map((p) => p.textContent.split(' · ')[0])).toEqual(['PP1 ↔ PP1']);
    act(() => {
      clickButton('All');
    });
    expect(getHitPaths()).toHaveLength(2);

    // Faulty cable run (manual length over DAC 5 m max) renders a `var(--status-danger)` casing on its Elevation link:
    act(() => {
      const d = useAppStore.getState().project.rackDesigns[0]!;
      useAppStore.getState().update('rackDesigns', d.id, (cur) => ({
        ...cur,
        cables: cur.cables.map((c, idx) => (idx === 0 ? { ...c, lengthM: 25 } : c)),
      }));
    });
    expect(
      container.queryAll(
        (el) => el.tagName === 'path' && el.getAttribute('stroke') === 'var(--status-danger)',
      ),
    ).toHaveLength(1);
    act(() => {
      const d = useAppStore.getState().project.rackDesigns[0]!;
      useAppStore.getState().update('rackDesigns', d.id, (cur) => ({
        ...cur,
        cables: cur.cables.map((c, idx) => (idx === 0 ? { ...c, lengthM: undefined } : c)),
      }));
    });
    expect(
      container.queryAll(
        (el) => el.tagName === 'path' && el.getAttribute('stroke') === 'var(--status-danger)',
      ),
    ).toHaveLength(0);

    // 7. Export standalone SVG and verify both route paths serialize with resolved CSS variables.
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
      for (const name of ['xmlns', 'width', 'height', 'viewBox', 'd', 'fill', 'stroke', 'stroke-width']) {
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
      for (const name of ['xmlns', 'width', 'height', 'viewBox', 'd', 'fill', 'stroke', 'stroke-width', 'data-export']) {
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
      return this.queryAll((el) => el.matchesSelector(sel));
    };
    proto.remove = function remove(this: FakeElement) {
      this.parentNode?.removeChild(this);
    };
    Object.defineProperty(proto, 'viewBox', {
      configurable: true,
      get(this: FakeElement) {
        const [x = 0, y = 0, width = 0, height = 0] = (this.getAttribute('viewBox') ?? '0 0 0 0').trim().split(/\s+/).map(Number);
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
      return 'blob:elevation-export';
    });
    const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    try {
      act(() => {
        clickButton('Export SVG');
      });
      expect(exportedBlobs).toHaveLength(1);
      const xml = await exportedBlobs[0]!.text();
      expect(xml).toContain('SW1 ↔ SW2 · 1 cable · left side');
      expect(xml).toContain('PP1 ↔ PP1 · 1 cable · right side');
      expect(xml).not.toContain('var(--');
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
