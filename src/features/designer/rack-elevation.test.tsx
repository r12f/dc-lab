import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ViewFilter } from '../../domain/design/device-filter';
import { newPlacement } from '../../domain/design/placement';
import { onFace } from '../../domain/rack/side-elements';
import { rackGeometry, sideSlotRect, unitTopY } from '../../drawing/rack-geometry';
import { device, library, portGroup, project, rackDesign } from '../../test/builders';
import type { FakeElement } from '../../test/dom';
import { click, clickButton, render, renderModule, setInputValue } from '../../test/ui';
import { estimateElevationTextWidth, rackDeviceOnFace, RackElevation } from './rack-elevation';
import { CableTypeMenu } from './device-filter-menu';

function parseViewBox(raw: string | null) {
  expect(raw, 'Expected viewBox attribute').toBeTruthy();
  const [x = 0, y = 0, width = 0, height = 0] = raw!.trim().split(/\s+/).map(Number);
  return { x, y, width, height, right: x + width, bottom: y + height };
}

function elevationPointToClient(svg: FakeElement, svgX: number, svgY: number) {
  const ctm = svg.getScreenCTM()!;
  return { clientX: svgX * ctm.a + ctm.e, clientY: svgY * ctm.d + ctm.f };
}

describe('RackElevation', () => {
  const mgmtSw = device({
    id: 'sw-mgmt',
    height: { units: 1 },
    psus: { count: 2, inlet: 'C14', ratedW: 300 },
    ports: [portGroup({ id: 'copper', formFactor: 'RJ45', count: 8, speedGbps: 1, lanes: 1 })],
  });
  const blanking = device({ id: 'bp', category: 'blanking-panel', height: { units: 1 } });
  const dualFaceSrv = device({
    id: 'dual-face-srv',
    category: 'server',
    height: { units: 2 },
    ports: [
      portGroup({ id: 'fmgmt', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1, face: 'front' }),
      portGroup({ id: 'rmgmt', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1, face: 'rear' }),
    ],
  });
  const longNamedSwitch = device({
    id: 'long-sw',
    name: '48x1G RJ45 + 4x100G QSFP28 Redundant OOB Management Switch (Busbar)',
    height: { units: 1 },
    psus: { count: 2, inlet: 'Busbar', ratedW: 300 },
  });
  const srv2u = device({ id: 'srv-2u', category: 'server', height: { units: 2 } });
  const repSrv2u = device({ id: 'rep-srv-2u', category: 'server', height: { units: 2 }, repeatable: true });
  const lib = library({ devices: [mgmtSw, blanking, dualFaceSrv, longNamedSwitch, srv2u, repSrv2u] });

  it('draws devices with rear ports on the rear face and omits blanking panels on the rear', () => {
    const d = rackDesign({ id: 'd', templateId: 'network-42ru-600' });
    const ms = newPlacement('ms', mgmtSw.id, 'MS1', { kind: 'rack', position: 1, face: 'front' });
    const bp = newPlacement('bp', blanking.id, 'BP1', { kind: 'rack', position: 2, face: 'front' });
    d.placements.push(ms, bp);

    expect(rackDeviceOnFace(lib, d, ms, 'front')).toBe(true);
    expect(rackDeviceOnFace(lib, d, ms, 'rear')).toBe(true);
    expect(rackDeviceOnFace(lib, d, bp, 'rear')).toBe(false);
  });

  it('preserves dual-face cable routes when an unrelated switch is hidden via ViewFilter', () => {
    const dDual = rackDesign({
      id: 'd-dual',
      templateId: 'network-42ru-600',
      placements: [
        newPlacement('dual', dualFaceSrv.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('swA', mgmtSw.id, 'SWA', { kind: 'rack', position: 10, face: 'front' }),
        newPlacement('swB', mgmtSw.id, 'SWB', { kind: 'rack', position: 12, face: 'front' }),
      ],
      cables: [
        { id: 'c-front', mediaId: 'cat6a', route: 'left', quantity: 1, from: [{ placementId: 'swA', portRef: 'copper/1' }], to: [{ placementId: 'dual', portRef: 'fmgmt/1' }] },
        { id: 'c-rear', mediaId: 'cat6a', route: 'right', quantity: 1, from: [{ placementId: 'swB', portRef: 'copper/1' }], to: [{ placementId: 'dual', portRef: '' }] },
      ],
    });
    const filter: ViewFilter = { hiddenDevices: new Set(['swA']), hiddenCables: new Set() };
    const html = renderToStaticMarkup(
      <RackElevation lib={lib} design={dDual} filter={filter} onSelect={() => {}} onSelectCable={() => {}} onDropDevice={() => {}} onMove={() => {}} />,
    );
    expect(html.match(/SRV1 ↔ SWB · 1 cable · right side/g) ?? []).toHaveLength(2);

    const unknownMediaDesign = rackDesign({
      id: 'd-unknown-media',
      templateId: 'network-42ru-600',
      placements: [
        newPlacement('swA', mgmtSw.id, 'SWA', { kind: 'rack', position: 10, face: 'front' }),
        newPlacement('swB', mgmtSw.id, 'SWB', { kind: 'rack', position: 12, face: 'front' }),
      ],
      cables: [
        { id: 'c-missing', mediaId: 'deleted-cable-id', route: 'left', quantity: 1, from: [{ placementId: 'swA', portRef: 'copper/1' }], to: [{ placementId: 'swB', portRef: 'copper/1' }] },
        { id: 'c-known', mediaId: 'cat6a', route: 'right', quantity: 1, from: [{ placementId: 'swA', portRef: 'copper/2' }], to: [{ placementId: 'swB', portRef: 'copper/2' }] },
      ],
    });
    const unknownHtml = renderToStaticMarkup(
      <RackElevation lib={lib} design={unknownMediaDesign} onSelect={() => {}} onSelectCable={() => {}} onDropDevice={() => {}} onMove={() => {}} />,
    );
    expect(unknownHtml).toContain('1× deleted-cable-id');
    const menuHtml = renderToStaticMarkup(
      <CableTypeMenu lib={lib} design={unknownMediaDesign} filter={{ hiddenDevices: new Set(), hiddenCables: new Set() }} onChange={() => {}} />,
    );
    expect(menuHtml).toContain('Cables 2/2');
  });

  it('expands unmounted callout width and viewBox across two-face, single-face, and showInfo modes without clipping any rect', () => {
    const design = rackDesign({
      id: 'power-rack',
      templateId: 'power-rack-48ru',
      placements: [newPlacement('sw1', longNamedSwitch.id, 'SW1', { kind: 'rack', position: 49, face: 'front' })],
    });
    const expectedLabel = `SW1 · ${longNamedSwitch.name} — Does not fit (units 49-49 of 48)`;

    for (const faces of [['front', 'rear'] as const, ['front'] as const, ['rear'] as const]) {
      for (const showInfo of [true, false]) {
        const html = renderToStaticMarkup(
          <RackElevation lib={lib} design={design} faces={faces} showInfo={showInfo} onSelect={() => {}} onSelectCable={() => {}} onDropDevice={() => {}} onMove={() => {}} />,
        );
        const vb = parseViewBox(/viewBox="([^"]+)"/.exec(html)?.[1] ?? null);
        expect(html).toContain(expectedLabel);
        const rectMatch = /<g data-unmounted="true">[\s\S]*?<rect x="0" y="[^"]+" width="(\d+(?:\.\d+)?)"/.exec(html);
        expect(rectMatch).toBeTruthy();
        const cardW = Number(rectMatch![1]);
        expect(cardW).toBeGreaterThanOrEqual(estimateElevationTextWidth(expectedLabel, 10, 600) + 16);
        expect(cardW).toBeGreaterThan(640);
        expect(vb.right).toBeGreaterThanOrEqual(cardW + 10);

        for (const m of html.matchAll(/<rect\b([^>]*)(?:\/>|><\/rect>)/g)) {
          const attrs = m[1]!;
          const x = Number(/\bx="(-?\d+(?:\.\d+)?)"/.exec(attrs)?.[1] ?? 0);
          const y = Number(/\by="(-?\d+(?:\.\d+)?)"/.exec(attrs)?.[1] ?? 0);
          const w = Number(/\bwidth="(-?\d+(?:\.\d+)?)"/.exec(attrs)?.[1] ?? 0);
          const h = Number(/\bheight="(-?\d+(?:\.\d+)?)"/.exec(attrs)?.[1] ?? 0);
          expect(x).toBeGreaterThanOrEqual(vb.x);
          expect(x + w).toBeLessThanOrEqual(vb.right);
          expect(y).toBeGreaterThanOrEqual(vb.y);
          expect(y + h).toBeLessThanOrEqual(vb.bottom);
        }
      }
    }
  });

  it('draws full stacked footprints while dragging repeated fillers and repeatable multi-U devices across RU and OU racks', async () => {
    const ruDesign = rackDesign({
      id: 'd-ru',
      templateId: 'server-48ru-800',
      placements: [
        newPlacement('p-obs', srv2u.id, 'SRV1', { kind: 'rack', position: 20, face: 'front' }),
        { ...newPlacement('p-bp', blanking.id, 'BP1', { kind: 'rack', position: 10, face: 'front' }), repeat: 3 },
        { ...newPlacement('p-rep', repSrv2u.id, 'SRV2', { kind: 'rack', position: 1, face: 'front' }), repeat: 3 },
      ],
    });
    const ouDesign = rackDesign({
      id: 'd-ou',
      templateId: 'orw-48ou',
      placements: [{ ...newPlacement('p-ou-bp', blanking.id, 'BP1', { kind: 'rack', position: 5, face: 'front' }), repeat: 4 }],
    });

    const view = await render(
      <RackElevation lib={lib} design={ruDesign} onSelect={() => {}} onSelectCable={() => {}} onDropDevice={() => {}} onMove={() => {}} />,
    );
    const ruRack = lib.racks.get('server-48ru-800')!;
    const geoFront = rackGeometry({ ...ruRack, sideElements: ruRack.sideElements.filter((e) => onFace(e, 'front')) }, 0);
    const geoRear = rackGeometry({ ...ruRack, sideElements: ruRack.sideElements.filter((e) => onFace(e, 'rear')) }, 0);
    const panelW = geoFront.width + 20;
    const frontX = geoFront.originX + geoFront.railW + geoFront.bodyW / 2;
    const rearX = panelW + geoRear.originX + geoRear.railW + geoRear.bodyW / 2;
    const getSvg = () => view.container.querySelector('svg.drawing')!;
    const getPreviewRects = () => view.container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('data-export') === 'skip');

    const bpGroup = view.container.queryAll((el) => el.tagName === 'title' && el.textContent.startsWith('BP1 —'))[0]!.parentElement!;
    const bpStart = elevationPointToClient(getSvg(), frontX, unitTopY(geoFront, ruRack, 10) + geoFront.unitPx / 2);
    const bpCollide = elevationPointToClient(getSvg(), frontX, unitTopY(geoFront, ruRack, 19) + geoFront.unitPx / 2);
    const bpRearValid = elevationPointToClient(getSvg(), rearX, unitTopY(geoRear, ruRack, 30) + geoRear.unitPx / 2);

    act(() => {
      bpGroup.dispatch('pointerdown', { bubbles: true, button: 0, pointerId: 2, clientX: bpStart.clientX, clientY: bpStart.clientY });
      getSvg().dispatch('pointermove', { bubbles: true, buttons: 1, pointerId: 2, clientX: bpCollide.clientX, clientY: bpCollide.clientY });
    });
    expect(getPreviewRects()).toHaveLength(1);
    expect(getPreviewRects()[0]!.getAttribute('y')).toBe(String(unitTopY(geoFront, ruRack, 21)));
    expect(getPreviewRects()[0]!.getAttribute('height')).toBe(String(3 * geoFront.unitPx));
    expect(getPreviewRects()[0]!.getAttribute('stroke')).toBe('var(--status-danger)');

    act(() => {
      getSvg().dispatch('pointermove', { bubbles: true, buttons: 1, pointerId: 2, clientX: bpRearValid.clientX, clientY: bpRearValid.clientY });
    });
    expect(getPreviewRects()[0]!.getAttribute('x')).toBe(String(geoRear.originX + geoRear.railW));
    expect(getPreviewRects()[0]!.getAttribute('y')).toBe(String(unitTopY(geoRear, ruRack, 32)));
    expect(getPreviewRects()[0]!.getAttribute('height')).toBe(String(3 * geoRear.unitPx));
    expect(getPreviewRects()[0]!.getAttribute('stroke')).toBe('var(--canvas-selection)');
    act(() => {
      getSvg().dispatch('pointerup', { bubbles: true, button: 0, pointerId: 2, clientX: bpRearValid.clientX, clientY: bpRearValid.clientY });
    });

    const repGroup = view.container.queryAll((el) => el.tagName === 'title' && el.textContent.startsWith('SRV2 —'))[0]!.parentElement!;
    const repStart = elevationPointToClient(getSvg(), frontX, unitTopY(geoFront, ruRack, 1) + geoFront.unitPx / 2);
    const repValid = elevationPointToClient(getSvg(), frontX, unitTopY(geoFront, ruRack, 25) + geoFront.unitPx / 2);
    act(() => {
      repGroup.dispatch('pointerdown', { bubbles: true, button: 0, pointerId: 3, clientX: repStart.clientX, clientY: repStart.clientY });
      getSvg().dispatch('pointermove', { bubbles: true, buttons: 1, pointerId: 3, clientX: repValid.clientX, clientY: repValid.clientY });
    });
    expect(getPreviewRects()[0]!.getAttribute('y')).toBe(String(unitTopY(geoFront, ruRack, 30)));
    expect(getPreviewRects()[0]!.getAttribute('height')).toBe(String(6 * geoFront.unitPx));
    expect(getPreviewRects()[0]!.getAttribute('stroke')).toBe('var(--canvas-selection)');
    act(() => {
      getSvg().dispatch('pointerup', { bubbles: true, button: 0, pointerId: 3, clientX: repValid.clientX, clientY: repValid.clientY });
    });

    view.rerender(
      <RackElevation lib={lib} design={ouDesign} onSelect={() => {}} onSelectCable={() => {}} onDropDevice={() => {}} onMove={() => {}} />,
    );
    const ouRack = lib.racks.get('orw-48ou')!;
    const ouGeo = rackGeometry({ ...ouRack, sideElements: ouRack.sideElements.filter((e) => onFace(e, 'front')) }, 0);
    const ouFrontX = ouGeo.originX + ouGeo.railW + ouGeo.bodyW / 2;
    const ouBpGroup = view.container.queryAll((el) => el.tagName === 'title' && el.textContent.startsWith('BP1 —'))[0]!.parentElement!;
    const ouStart = elevationPointToClient(getSvg(), ouFrontX, unitTopY(ouGeo, ouRack, 5) + ouGeo.unitPx / 2);
    const ouHover = elevationPointToClient(getSvg(), ouFrontX, unitTopY(ouGeo, ouRack, 15) + ouGeo.unitPx / 2);
    act(() => {
      ouBpGroup.dispatch('pointerdown', { bubbles: true, button: 0, pointerId: 4, clientX: ouStart.clientX, clientY: ouStart.clientY });
      getSvg().dispatch('pointermove', { bubbles: true, buttons: 1, pointerId: 4, clientX: ouHover.clientX, clientY: ouHover.clientY });
    });
    expect(getPreviewRects()[0]!.getAttribute('y')).toBe(String(unitTopY(ouGeo, ouRack, 18)));
    expect(getPreviewRects()[0]!.getAttribute('height')).toBe(String(4 * ouGeo.unitPx));
    expect(getPreviewRects()[0]!.getAttribute('stroke')).toBe('var(--canvas-selection)');
  });

  it('falls back to getBoundingClientRect and viewBox coordinates when svg.getScreenCTM returns null', async () => {
    const sw = device({ id: 'sw-1u', name: '1U Switch', height: { units: 1, system: 'RU' } });
    const lib = library({ devices: [sw] });
    const design = rackDesign({
      id: 'd-fallback',
      templateId: 'network-42ru-600',
      placements: [newPlacement('p1', sw.id, 'SW1', { kind: 'rack', position: 10, face: 'front' })],
    });
    const moved: unknown[] = [];
    const view = await render(
      <div className="canvas-zoom" style={{ zoom: 0.5 }}>
        <RackElevation
          lib={lib}
          design={design}
          onSelect={() => {}}
          onSelectCable={() => {}}
          onDropDevice={() => {}}
          onMove={(_id, mount) => moved.push(mount)}
        />
      </div>,
    );

    const svg = view.container.queryAll((el) => el.tagName === 'svg' && el.classList.contains('drawing'))[0]!;
    svg.getScreenCTM = () => null;
    const swGroup = view.container.queryAll((el) => el.tagName === 'title' && el.textContent.startsWith('SW1 —'))[0]!
      .parentElement!;

    act(() => {
      swGroup.dispatch('pointerdown', { bubbles: true, button: 0, pointerId: 1, clientX: 200, clientY: 400 });
      svg.dispatch('pointermove', { bubbles: true, buttons: 1, pointerId: 1, clientX: 200, clientY: 200 });
      svg.dispatch('pointerup', { bubbles: true, button: 0, pointerId: 1, clientX: 200, clientY: 200 });
    });
    expect(moved).toHaveLength(1);
  });
});

describe('RackElevation click jitter and no-op mount drag', () => {
  const testSwitch = device({
    id: 'sw-test',
    name: 'Test 800G Switch',
    category: 'switch',
    height: { units: 2 },
    psus: { count: 2, inlet: 'C20', ratedW: 2000 },
  });
  const testPdu = device({
    id: 'pdu-0u-test',
    name: 'Test 0U Vertical PDU',
    category: 'pdu',
    height: { units: 0 },
    power: { typicalW: 0, maxW: 0, capacityW: 34_600 },
  });

  async function mountDesignerWithProjectMenu() {
    const view = await renderModule(
      async () => {
        const [{ ProjectMenu }, { DesignerModule }] = await Promise.all([
          import('../../app/project-menu'),
          import('./designer-module'),
        ]);
        return (
          <>
            <ProjectMenu />
            <DesignerModule />
          </>
        );
      },
      {
        project: project({ devices: [testSwitch, testPdu] }),
        tab: 'designer',
      },
    );

    clickButton(
      view.container,
      (el) => el.closest('.sidebar-head') !== null && el.textContent.trim() === '+ New',
      '+ New rack design',
    );
    const nameInput = view.container.queryAll(
      (el) => el.tagName === 'INPUT' && el.closest('.sidebar') !== null && el.value === 'New rack design',
    )[0]!;
    setInputValue(nameInput, 'Acme Compute Rack');
    clickButton(view.container, 'Create');

    act(() => {
      view.container
        .queryAll((el) => el.classList.contains('palette-item') && el.textContent.includes(testSwitch.name))[0]!
        .dispatch('dblclick', { bubbles: true });
    });

    return view;
  }

  it('keeps Face, clean saved state, and undo history intact on 1-4px clicks and no-op drags, while committing intentional moves', async () => {
    const view = await mountDesignerWithProjectMenu();
    const { container, getState } = view;

    const zoomOutBtn = container.querySelector('button[aria-label="Zoom out"]')!;
    click(zoomOutBtn);
    click(zoomOutBtn);
    click(zoomOutBtn);
    expect(container.querySelector('.zoom-level')!.textContent.trim()).toBe('67%');

    clickButton(
      container,
      (el) => el.closest('.inspector') !== null && el.textContent.trim() === 'Device',
      'Device tab',
    );

    act(() => {
      getState().bindFile({ name: 'untitled-project.dclab.json' }, getState().project);
    });

    const isDirty = () => container.querySelectorAll('.file-dirty').length > 0;
    const getFaceSelectValue = () =>
      container
        .queryAll(
          (el) => el.tagName === 'LABEL' && el.closest('.inspector-inner') !== null && el.textContent.startsWith('Face'),
        )[0]!
        .querySelector('select')!.value;
    const getSw1Groups = () =>
      container
        .queryAll((el) => el.tagName === 'title' && el.textContent.startsWith('SW1 —'))
        .map((t) => t.parentElement!);
    const getSw1DashArrayPairs = () =>
      getSw1Groups().map((g) => g.querySelector('rect')!.getAttribute('stroke-dasharray'));

    const savedSnapshot = getState().project;
    const baselinePastLen = getState().past.length;
    expect(isDirty()).toBe(false);
    expect(getFaceSelectValue()).toBe('front');
    expect(getSw1DashArrayPairs()).toEqual([null, '4 2']);

    const lib = library(savedSnapshot);
    const design0 = savedSnapshot.rackDesigns[0]!;
    const rack = lib.racks.get(design0.templateId)!;
    const geoFront = rackGeometry({ ...rack, sideElements: rack.sideElements.filter((e) => onFace(e, 'front')) }, 0);
    const geoRear = rackGeometry({ ...rack, sideElements: rack.sideElements.filter((e) => onFace(e, 'rear')) }, 0);
    const panelW = geoFront.width + 20;
    const getSvg = () => container.querySelector('svg.drawing')!;

    const frontUnit1Svg = {
      x: geoFront.originX + geoFront.railW + geoFront.bodyW / 2,
      y: unitTopY(geoFront, rack, 1) + geoFront.unitPx / 2,
    };
    const rearUnit1Svg = {
      x: panelW + geoRear.originX + geoRear.railW + geoRear.bodyW / 2,
      y: unitTopY(geoRear, rack, 1) + geoRear.unitPx / 2,
    };

    act(() => {
      getSvg().querySelector('rect')!.dispatch('pointerdown', { bubbles: true, button: 0 });
    });
    expect(container.querySelector('button[aria-label="Delete device"]')!.disabled).toBe(true);

    const frontPt = elevationPointToClient(getSvg(), frontUnit1Svg.x, frontUnit1Svg.y);
    act(() => {
      getSw1Groups()[0]!.dispatch('pointerdown', {
        bubbles: true,
        button: 0,
        pointerId: 11,
        clientX: frontPt.clientX,
        clientY: frontPt.clientY,
      });
    });
    act(() => {
      getSvg().dispatch('pointermove', {
        bubbles: true,
        buttons: 1,
        pointerId: 11,
        clientX: frontPt.clientX + 1,
        clientY: frontPt.clientY,
      });
    });
    act(() => {
      getSvg().dispatch('pointerup', {
        bubbles: true,
        button: 0,
        pointerId: 11,
        clientX: frontPt.clientX + 1,
        clientY: frontPt.clientY,
      });
    });

    expect(container.querySelector('button[aria-label="Delete device"]')!.disabled).toBe(false);
    expect(getState().project).toBe(savedSnapshot);
    expect(isDirty()).toBe(false);
    expect(getState().past).toHaveLength(baselinePastLen);
    expect(getState().project.rackDesigns[0]!.placements[0]!.mount).toEqual({
      kind: 'rack',
      position: 1,
      face: 'front',
    });

    const rearPt = elevationPointToClient(getSvg(), rearUnit1Svg.x, rearUnit1Svg.y);
    for (const [jx, jy] of [
      [1, 0],
      [2, 2],
      [0, 4],
    ] as const) {
      act(() => {
        getSw1Groups()[1]!.dispatch('pointerdown', {
          bubbles: true,
          button: 0,
          pointerId: 12,
          clientX: rearPt.clientX,
          clientY: rearPt.clientY,
        });
      });
      act(() => {
        getSvg().dispatch('pointermove', {
          bubbles: true,
          buttons: 1,
          pointerId: 12,
          clientX: rearPt.clientX + jx,
          clientY: rearPt.clientY + jy,
        });
      });
      act(() => {
        getSvg().dispatch('pointerup', {
          bubbles: true,
          button: 0,
          pointerId: 12,
          clientX: rearPt.clientX + jx,
          clientY: rearPt.clientY + jy,
        });
      });
    }

    expect(getState().project).toBe(savedSnapshot);
    expect(isDirty()).toBe(false);
    expect(getState().past).toHaveLength(baselinePastLen);
    expect(getFaceSelectValue()).toBe('front');
    expect(getSw1DashArrayPairs()).toEqual([null, '4 2']);

    const frontUnit8Pt = elevationPointToClient(
      getSvg(),
      frontUnit1Svg.x,
      unitTopY(geoFront, rack, 8) + geoFront.unitPx / 2,
    );
    act(() => {
      getSw1Groups()[0]!.dispatch('pointerdown', {
        bubbles: true,
        button: 0,
        pointerId: 13,
        clientX: frontPt.clientX,
        clientY: frontPt.clientY,
      });
      getSvg().dispatch('pointermove', {
        bubbles: true,
        buttons: 1,
        pointerId: 13,
        clientX: frontUnit8Pt.clientX,
        clientY: frontUnit8Pt.clientY,
      });
    });
    expect(getSw1Groups()[0]!.getAttribute('opacity')).toBe('0.4');
    expect(container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('data-export') === 'skip')).toHaveLength(1);

    act(() => {
      getSvg().dispatch('pointermove', {
        bubbles: true,
        buttons: 1,
        pointerId: 13,
        clientX: frontPt.clientX + 6,
        clientY: frontPt.clientY,
      });
      getSvg().dispatch('pointerup', {
        bubbles: true,
        button: 0,
        pointerId: 13,
        clientX: frontPt.clientX + 6,
        clientY: frontPt.clientY,
      });
    });
    expect(getSw1Groups()[0]!.getAttribute('opacity')).toBe('1');
    expect(getState().project).toBe(savedSnapshot);
    expect(isDirty()).toBe(false);
    expect(getState().past).toHaveLength(baselinePastLen);

    const bottomUnitInput = container
      .queryAll(
        (el) => el.tagName === 'LABEL' && el.closest('.inspector-inner') !== null && el.textContent.startsWith('Bottom unit'),
      )[0]!
      .querySelector('input')!;
    act(() => bottomUnitInput.focus());
    setInputValue(bottomUnitInput, '0');
    act(() => bottomUnitInput.blur());
    expect(getState().project).toBe(savedSnapshot);
    expect(isDirty()).toBe(false);
    expect(getState().past).toHaveLength(baselinePastLen);

    act(() => {
      getSw1Groups()[0]!.dispatch('pointerdown', {
        bubbles: true,
        button: 0,
        pointerId: 14,
        clientX: frontPt.clientX,
        clientY: frontPt.clientY,
      });
      getSvg().dispatch('pointermove', {
        bubbles: true,
        buttons: 1,
        pointerId: 14,
        clientX: frontUnit8Pt.clientX,
        clientY: frontUnit8Pt.clientY,
      });
      getSvg().dispatch('pointercancel', { bubbles: true, pointerId: 14 });
    });
    expect(getState().project).toBe(savedSnapshot);
    expect(isDirty()).toBe(false);
    expect(getState().past).toHaveLength(baselinePastLen);

    act(() => {
      getSw1Groups()[0]!.dispatch('pointerdown', {
        bubbles: true,
        button: 0,
        pointerId: 15,
        clientX: frontPt.clientX,
        clientY: frontPt.clientY,
      });
      getSvg().dispatch('pointermove', {
        bubbles: true,
        buttons: 1,
        pointerId: 15,
        clientX: frontUnit8Pt.clientX,
        clientY: frontUnit8Pt.clientY,
      });
      getSvg().dispatch('pointerup', {
        bubbles: true,
        button: 0,
        pointerId: 15,
        clientX: frontUnit8Pt.clientX,
        clientY: frontUnit8Pt.clientY,
      });
    });
    expect(getState().project.rackDesigns[0]!.placements[0]!.mount).toEqual({
      kind: 'rack',
      position: 8,
      face: 'front',
    });
    expect(isDirty()).toBe(true);
    expect(getState().past).toHaveLength(baselinePastLen + 1);

    act(() => getState().undo());
    expect(getState().project).toBe(savedSnapshot);
    expect(isDirty()).toBe(false);

    const rearUnit4Pt = elevationPointToClient(
      getSvg(),
      rearUnit1Svg.x,
      unitTopY(geoRear, rack, 4) + geoRear.unitPx / 2,
    );
    act(() => {
      getSw1Groups()[0]!.dispatch('pointerdown', {
        bubbles: true,
        button: 0,
        pointerId: 16,
        clientX: frontPt.clientX,
        clientY: frontPt.clientY,
      });
      getSvg().dispatch('pointermove', {
        bubbles: true,
        buttons: 1,
        pointerId: 16,
        clientX: rearUnit4Pt.clientX,
        clientY: rearUnit4Pt.clientY,
      });
      getSvg().dispatch('pointerup', {
        bubbles: true,
        button: 0,
        pointerId: 16,
        clientX: rearUnit4Pt.clientX,
        clientY: rearUnit4Pt.clientY,
      });
    });
    expect(getState().project.rackDesigns[0]!.placements[0]!.mount).toEqual({
      kind: 'rack',
      position: 4,
      face: 'rear',
    });
    expect(getFaceSelectValue()).toBe('rear');
    expect(getSw1DashArrayPairs()).toEqual(['4 2', null]);

    const pduItem = container.queryAll(
      (el) => el.classList.contains('palette-item') && el.textContent.includes(testPdu.name),
    )[0]!;
    act(() => {
      pduItem.dispatch('dblclick', { bubbles: true });
    });
    const afterPduProject = getState().project;
    const pduPlacement = afterPduProject.rackDesigns[0]!.placements.find((p) => p.mount.kind === 'side')!;
    act(() => {
      getState().bindFile({ name: 'untitled-project.dclab.json' }, afterPduProject);
    });
    const pduPastLen = getState().past.length;

    const srcBox = geoRear.sideBoxes.find(
      (b) => pduPlacement.mount.kind === 'side' && b.element.id === pduPlacement.mount.elementId,
    )!;
    const dstBox = geoRear.sideBoxes.find((b) => b.element.id !== srcBox.element.id)!;
    const srcSlotRect = sideSlotRect(srcBox, 1)!;
    const dstSlotRect = sideSlotRect(dstBox, 1)!;

    const pduStartPt = elevationPointToClient(
      getSvg(),
      panelW + srcSlotRect.x + srcSlotRect.w / 2,
      srcSlotRect.y + srcSlotRect.h / 2,
    );
    const pduSameSlotLowerPt = elevationPointToClient(
      getSvg(),
      panelW + srcSlotRect.x + srcSlotRect.w / 2,
      srcSlotRect.y + srcSlotRect.h / 2 + 40,
    );
    const pduOtherBayPt = elevationPointToClient(
      getSvg(),
      panelW + dstSlotRect.x + dstSlotRect.w / 2,
      dstSlotRect.y + dstSlotRect.h / 2 + 30,
    );

    const findPduGroup = () =>
      container
        .queryAll((el) => el.tagName === 'title' && el.textContent.startsWith(`${pduPlacement.label} —`))[0]!
        .parentElement!;

    act(() => {
      findPduGroup().dispatch('pointerdown', {
        bubbles: true,
        button: 0,
        pointerId: 21,
        clientX: pduStartPt.clientX,
        clientY: pduStartPt.clientY,
      });
      getSvg().dispatch('pointermove', {
        bubbles: true,
        buttons: 1,
        pointerId: 21,
        clientX: pduSameSlotLowerPt.clientX,
        clientY: pduSameSlotLowerPt.clientY,
      });
      getSvg().dispatch('pointerup', {
        bubbles: true,
        button: 0,
        pointerId: 21,
        clientX: pduSameSlotLowerPt.clientX,
        clientY: pduSameSlotLowerPt.clientY,
      });
    });
    expect(getState().project).toBe(afterPduProject);
    expect(isDirty()).toBe(false);
    expect(getState().past).toHaveLength(pduPastLen);
    expect(container.querySelectorAll('.toolbar-msg')).toHaveLength(0);

    act(() => {
      findPduGroup().dispatch('pointerdown', {
        bubbles: true,
        button: 0,
        pointerId: 22,
        clientX: pduStartPt.clientX,
        clientY: pduStartPt.clientY,
      });
      getSvg().dispatch('pointermove', {
        bubbles: true,
        buttons: 1,
        pointerId: 22,
        clientX: pduOtherBayPt.clientX,
        clientY: pduOtherBayPt.clientY,
      });
      getSvg().dispatch('pointerup', {
        bubbles: true,
        button: 0,
        pointerId: 22,
        clientX: pduOtherBayPt.clientX,
        clientY: pduOtherBayPt.clientY,
      });
    });
    expect(getState().project.rackDesigns[0]!.placements.find((p) => p.id === pduPlacement.id)!.mount).toEqual({
      kind: 'side',
      elementId: dstBox.element.id,
      slot: 1,
    });
  });

  it('does not flip Face from front to rear when clicking a rear ghost device with 1px jitter at 100% zoom', async () => {
    const view = await mountDesignerWithProjectMenu();
    const { container, getState } = view;
    const lib = library(getState().project);
    const design0 = getState().project.rackDesigns[0]!;
    const rack = lib.racks.get(design0.templateId)!;
    const geoFront = rackGeometry({ ...rack, sideElements: rack.sideElements.filter((e) => onFace(e, 'front')) }, 0);
    const geoRear = rackGeometry({ ...rack, sideElements: rack.sideElements.filter((e) => onFace(e, 'rear')) }, 0);
    const panelW = geoFront.width + 20;
    const svgEl = container.querySelector('svg.drawing')!;
    const rearPt = elevationPointToClient(
      svgEl,
      panelW + geoRear.originX + geoRear.railW + geoRear.bodyW / 2,
      unitTopY(geoRear, rack, 1) + geoRear.unitPx / 2,
    );
    const [, rearGhostGroup] = container
      .queryAll((el) => el.tagName === 'title' && el.textContent.startsWith('SW1 —'))
      .map((t) => t.parentElement!);
    expect(rearGhostGroup).toBeDefined();

    act(() => {
      rearGhostGroup!.dispatch('pointerdown', {
        bubbles: true,
        button: 0,
        pointerId: 31,
        clientX: rearPt.clientX,
        clientY: rearPt.clientY,
      });
    });
    act(() => {
      svgEl.dispatch('pointermove', {
        bubbles: true,
        buttons: 1,
        pointerId: 31,
        clientX: rearPt.clientX + 1,
        clientY: rearPt.clientY,
      });
    });
    act(() => {
      svgEl.dispatch('pointerup', {
        bubbles: true,
        button: 0,
        pointerId: 31,
        clientX: rearPt.clientX + 1,
        clientY: rearPt.clientY,
      });
    });

    expect(getState().project.rackDesigns[0]!.placements[0]!.mount).toEqual({
      kind: 'rack',
      position: 1,
      face: 'front',
    });
  });
});
