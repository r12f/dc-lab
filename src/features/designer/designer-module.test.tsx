import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { PortFace } from '../../domain/device/types';
import { onFace } from '../../domain/rack/side-elements';
import { rackGeometry, unitTopY } from '../../drawing/rack-geometry';
import { device, library, portGroup, project } from '../../test/builders';
import type { FakeElement } from '../../test/dom';
import { clickButton, renderModule, setInputValue, setSelectValue } from '../../test/ui';
import { DesignerModule } from './designer-module';
import { estimateElevationTextWidth } from './rack-elevation';

function selectOptionByText(scope: FakeElement, labelText: string, predicate: (opt: FakeElement) => boolean): void {
  const lbl = scope.queryAll(
    (el) =>
      el.tagName === 'LABEL' &&
      (el.querySelector('.field-label')?.textContent?.trim() === labelText || el.firstChild?.textContent?.trim() === labelText),
  )[0];
  expect(lbl, `Expected select label "${labelText}"`).toBeDefined();
  const sel = lbl!.querySelector('select')!;
  const opt = sel.options.find(predicate);
  expect(opt, `Expected matching option in "${labelText}"`).toBeDefined();
  setSelectValue(sel, opt!.value);
}

function parseViewBox(raw: string | null) {
  expect(raw, 'Expected viewBox attribute').toBeTruthy();
  const [x = 0, y = 0, width = 0, height = 0] = raw!.trim().split(/\s+/).map(Number);
  return { x, y, width, height, right: x + width, bottom: y + height };
}

function elevationPointToClient(svg: FakeElement, svgX: number, svgY: number) {
  const ctm = svg.getScreenCTM()!;
  return { clientX: svgX * ctm.a + ctm.e, clientY: svgY * ctm.d + ctm.f };
}

describe('DesignerModule elevation interactions', () => {
  it('draws rear-only and cross-face Port: any cables on the right elevation faces and exports SVG cleanly', async () => {
    const gpuSrv = device({
      id: 'srv-gpu-8u',
      name: '8RU 8-GPU Server',
      category: 'server',
      height: { units: 8 },
      psus: { count: 6, inlet: 'C20', ratedW: 2000 },
      ports: [
        portGroup({ id: 'be', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8, face: 'rear' }),
        portGroup({ id: 'bmc', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1, face: 'rear' }),
      ],
    });
    const pduH = device({
      id: 'pdu-2u',
      name: '2RU 3-Phase PDU',
      category: 'pdu',
      height: { units: 2 },
      ports: [portGroup({ id: 'out', role: 'outlet', formFactor: 'C19', count: 12, face: 'rear' })],
    });
    const mgmtSw = device({
      id: 'sw-mgmt',
      name: 'Management Switch',
      height: { units: 1 },
      ports: [portGroup({ id: 'copper', formFactor: 'RJ45', count: 16, speedGbps: 1, lanes: 1, face: 'front' })],
    });

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const view = await renderModule(<DesignerModule />, {
      project: project({ devices: [gpuSrv, pduH, mgmtSw] }),
      tab: 'designer',
    });

    try {
      clickButton(view.container.querySelector('.sidebar-head')!, '+ New');
      const nameInput = view.container
        .queryAll((el) => el.tagName === 'LABEL' && el.querySelector('.field-label')?.textContent?.trim() === 'Name')[0]!
        .querySelector('input')!;
      setInputValue(nameInput, 'Compute Rack');
      selectOptionByText(view.container, 'Rack template', (o) => o.textContent.trim() === 'Network Rack 42RU');
      clickButton(view.container, 'Create');

      for (const itemName of [gpuSrv.name, pduH.name, mgmtSw.name]) {
        const item = view.container.queryAll((el) => el.classList.contains('palette-item') && el.textContent.includes(itemName))[0]!;
        act(() => {
          item.dispatch('dblclick', { bubbles: true });
        });
      }

      const inspector = () => view.container.querySelector('.inspector')!;
      clickButton(inspector(), (el) => el.textContent.trim().startsWith('Cables'), 'Cables tab');
      clickButton(inspector(), '+ Cable');

      const openCard = () => view.container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!;
      selectOptionByText(openCard(), 'Cable', (o) => o.value === 'power-c19-c20');
      selectOptionByText(openCard(), 'A device', (o) => o.textContent.startsWith('PDU1 ·'));
      selectOptionByText(openCard(), 'B device', (o) => o.textContent.startsWith('SRV1 ·'));
      selectOptionByText(openCard(), 'Route', (o) => o.value === 'left');
      const qtyInput = openCard().queryAll((el) => el.tagName === 'LABEL' && el.firstChild?.textContent?.trim() === 'Quantity')[0]!.querySelector('input')!;
      setInputValue(qtyInput, '2');

      expect(view.container.textContent).toContain('PDU1 → SRV1 · left · ×2');
      expect(view.container.textContent).not.toContain('problem');

      const getFacePanel = (face: PortFace): FakeElement => {
        const svg = view.container.querySelector('.drawing')!;
        return svg.childNodes
          .filter((n): n is FakeElement => n instanceof Object && 'tagName' in n && (n as FakeElement).tagName.toLowerCase() === 'g')
          .find((g) => g.queryAll((el) => el.tagName.toLowerCase() === 'text' && el.textContent.endsWith(` — ${face}`)).length > 0)!;
      };
      const getPanelHitTitles = (face: PortFace) =>
        getFacePanel(face).queryAll((el) => el.tagName === 'path' && el.getAttribute('stroke') === 'transparent').map((p) => p.textContent);
      const getSelectedPathsOnFace = (face: PortFace) =>
        getFacePanel(face).queryAll((el) => el.tagName === 'path' && el.getAttribute('stroke-width') === '1.75');
      const getSelectionCasingsOnFace = (face: PortFace) =>
        getFacePanel(face).queryAll(
          (el) => el.tagName === 'path' && el.getAttribute('stroke') === 'var(--canvas-selection)' && el.getAttribute('stroke-width') === '3',
        );

      expect(getPanelHitTitles('front')).toEqual([]);
      expect(getSelectedPathsOnFace('front')).toHaveLength(0);
      expect(getPanelHitTitles('rear')).toEqual(['SRV1 ↔ PDU1 · 2 cables · left side\n2× C19-C20 power cord']);
      expect(getSelectedPathsOnFace('rear')).toHaveLength(1);
      expect(getSelectionCasingsOnFace('rear')).toHaveLength(1);

      clickButton(inspector(), '+ Cable');
      selectOptionByText(openCard(), 'Cable', (o) => o.value === 'cat6a');
      selectOptionByText(openCard(), 'A device', (o) => o.textContent.startsWith('SW1 ·'));
      const aPortSel = openCard().queryAll((el) => el.tagName === 'LABEL' && el.firstChild?.textContent?.trim() === 'Port')[0]!.querySelector('select')!;
      setSelectValue(aPortSel, 'copper/1');
      selectOptionByText(openCard(), 'B device', (o) => o.textContent.startsWith('SRV1 ·'));
      selectOptionByText(openCard(), 'Route', (o) => o.value === 'right');

      expect(view.container.textContent).toContain('SW1 copper/1 → SRV1 · right · ×1');
      expect(getPanelHitTitles('front')).toEqual(['SRV1 ↔ SW1 · 1 cable · right side\n1× Cat6A patch']);
      expect(getSelectedPathsOnFace('front')).toHaveLength(1);
      expect(getPanelHitTitles('rear').sort()).toEqual([
        'SRV1 ↔ PDU1 · 2 cables · left side\n2× C19-C20 power cord',
        'SRV1 ↔ SW1 · 1 cable · right side\n1× Cat6A patch',
      ]);
      expect(getFacePanel('rear').queryAll((el) => el.tagName === 'path' && el.getAttribute('stroke-opacity') === '0.12')).toHaveLength(1);

      const exportedBlobs: Blob[] = [];
      const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
        if (obj instanceof Blob) exportedBlobs.push(obj);
        return 'blob:elevation-port-any';
      });
      const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
      try {
        clickButton(view.container, 'Export SVG');
        expect(exportedBlobs).toHaveLength(1);
        const xml = await exportedBlobs[0]!.text();
        expect(xml.match(/SRV1 ↔ PDU1 · 2 cables · left side/g) ?? []).toHaveLength(1);
        expect(xml.match(/SRV1 ↔ SW1 · 1 cable · right side/g) ?? []).toHaveLength(2);
        expect(xml).not.toContain('var(--');
      } finally {
        createUrlSpy.mockRestore();
        revokeUrlSpy.mockRestore();
      }
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });

  it('encloses long unmounted callouts in two-face view and widens single-face viewBox and Export SVG for warnings and callouts', async () => {
    const shelf = device({
      id: 'ps-15kw',
      name: '15kW Power Shelf',
      category: 'power-shelf',
      height: { units: 1 },
      power: { typicalW: 0, maxW: 0, capacityW: 15000 },
    });
    const acPdu = device({
      id: 'pdu-ac',
      name: '2RU 3-Phase PDU',
      category: 'pdu',
      height: { units: 2 },
      power: { typicalW: 0, maxW: 0, capacityW: 34600 },
    });
    const gpuTray = device({
      id: 'gpu-1u',
      name: '1RU Liquid-Cooled GPU Tray',
      category: 'server',
      height: { units: 1 },
      power: { typicalW: 5000, maxW: 7400 },
      psus: { count: 2, inlet: 'Busbar', ratedW: 7400 },
    });
    const longSw = device({
      id: 'sw-busbar',
      name: '48x1G RJ45 + 4x100G QSFP28 Management Switch (Busbar)',
      height: { units: 1 },
      power: { typicalW: 500, maxW: 800 },
      psus: { count: 2, inlet: 'Busbar', ratedW: 800 },
    });

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const view = await renderModule(<DesignerModule />, {
      project: project({ devices: [shelf, acPdu, gpuTray, longSw] }),
      tab: 'designer',
    });

    try {
      clickButton(view.container.querySelector('.sidebar-head')!, '+ New');
      selectOptionByText(view.container, 'Rack template', (o) => o.textContent.trim() === 'Power Rack 48RU');
      clickButton(view.container, 'Create');

      for (const [name, count] of [[shelf.name, 1], [acPdu.name, 1], [gpuTray.name, 4], [longSw.name, 1]] as const) {
        for (let i = 0; i < count; i++) {
          const item = view.container.queryAll((el) => el.classList.contains('palette-item') && el.textContent.includes(name))[0]!;
          act(() => {
            item.dispatch('dblclick', { bubbles: true });
          });
        }
      }

      const inspector = () => view.container.querySelector('.inspector')!;
      clickButton(inspector(), 'Device');
      const bottomInput = inspector()
        .queryAll((el) => el.tagName === 'LABEL' && el.querySelector('.field-label')?.textContent?.trim() === 'Bottom unit')[0]!
        .querySelector('input')!;
      act(() => {
        bottomInput.focus();
      });
      setInputValue(bottomInput, '48');
      act(() => {
        bottomInput.blur();
      });

      selectOptionByText(inspector(), 'Rack template', (o) => o.textContent.trim() === 'Network Rack 42RU');

      const expectedUnmountedLabel = `SW1 · ${longSw.name} — Does not fit (units 48-48 of 42)`;
      const expectedBusbarWarn = '⚠ Max busbar power 29.60 kW exceeds supply capacity 15.00 kW';
      const expectedRatingWarn = '⚠ Max power 29.60 kW exceeds rack rating 17.30 kW';
      const expectedUnmountedHeading = '⚠ Unmounted devices (1) — click to select, move, or remove:';
      const getSvg = () => view.container.querySelector('.canvas-scroll')!.querySelector('svg')!;

      const vb2Face = parseViewBox(getSvg().getAttribute('viewBox'));
      const unmounted2 = getSvg().queryAll((el) => el.tagName === 'g' && el.getAttribute('data-unmounted') === 'true')[0]!;
      expect(unmounted2.queryAll((el) => el.tagName === 'text')[1]!.textContent).toBe(expectedUnmountedLabel);
      const cardW = Number(unmounted2.querySelector('rect')!.getAttribute('width'));
      expect(cardW).toBeGreaterThanOrEqual(estimateElevationTextWidth(expectedUnmountedLabel, 10, 600) + 16);
      expect(cardW).toBeGreaterThan(500);
      expect(cardW).toBeLessThanOrEqual(vb2Face.right - 10);

      const toggleViewFace = (faceLabel: string) => {
        clickButton(view.container, (el) => el.textContent.trim().startsWith('Views '), 'Views menu');
        const row = view.container.querySelector('.dropdown-menu')!.queryAll((el) => el.tagName === 'LABEL' && el.textContent.trim() === faceLabel)[0]!;
        act(() => {
          row.querySelector('input')!.click();
        });
        clickButton(view.container, (el) => el.textContent.trim().startsWith('Views '), 'Close Views menu');
      };

      toggleViewFace('Rear');
      const vb1Front = parseViewBox(getSvg().getAttribute('viewBox'));
      expect(vb1Front.right).toBeGreaterThanOrEqual(cardW + 10);
      expect(vb1Front.right).toBeGreaterThanOrEqual(estimateElevationTextWidth(expectedBusbarWarn, 10, 700) + 10);
      expect(vb1Front.right).toBeGreaterThanOrEqual(estimateElevationTextWidth(expectedUnmountedHeading, 10, 700) + 10);
      expect(Number(getSvg().getAttribute('width'))).toBeCloseTo(vb1Front.width * 1.4, 5);
      const allTexts = getSvg().queryAll((el) => el.tagName === 'text').map((t) => t.textContent);
      expect(allTexts).toContain(expectedRatingWarn);
      expect(allTexts).toContain(expectedBusbarWarn);
      expect(allTexts).toContain(expectedUnmountedLabel);

      const exportedBlobs: Blob[] = [];
      const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
        if (obj instanceof Blob) exportedBlobs.push(obj);
        return 'blob:elevation-single-face';
      });
      const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
      try {
        clickButton(view.container, 'Export SVG');
        const xml = await exportedBlobs[0]!.text();
        const exportedVb = parseViewBox(/<svg\b[^>]*viewBox="([^"]+)"/.exec(xml)?.[1] ?? null);
        expect(exportedVb.width).toBe(vb1Front.width);
        expect(exportedVb.right).toBeGreaterThanOrEqual(cardW + 10);
        expect(xml).toContain(`width="${Math.round(vb1Front.width * 1.4)}"`);
        expect(xml).toContain(expectedBusbarWarn);
        expect(xml).toContain(expectedUnmountedLabel);
        expect(xml).not.toContain('var(--');
      } finally {
        createUrlSpy.mockRestore();
        revokeUrlSpy.mockRestore();
      }

      toggleViewFace('Rear');
      toggleViewFace('Front');
      const vb1Rear = parseViewBox(getSvg().getAttribute('viewBox'));
      expect(vb1Rear.right).toBeGreaterThanOrEqual(54 + estimateElevationTextWidth(expectedBusbarWarn, 10, 700) + 10);
      expect(vb1Rear.right).toBeGreaterThanOrEqual(cardW + 10);

      toggleViewFace('Front');
      toggleViewFace('Rear');
      act(() => {
        const cardGroup = getSvg().queryAll((el) => el.tagName === 'g' && el.getAttribute('data-unmounted') === 'true')[0]!.queryAll((el) => el.tagName === 'g')[0]!;
        cardGroup.dispatch('pointerdown', { bubbles: true, button: 0 });
      });
      clickButton(inspector(), 'Remove device');
      expect(getSvg().queryAll((el) => el.tagName === 'g' && el.getAttribute('data-unmounted') === 'true')).toHaveLength(0);
      const vbWarnOnly = parseViewBox(getSvg().getAttribute('viewBox'));
      expect(vbWarnOnly.width).toBeGreaterThan(320);
      expect(vbWarnOnly.right).toBeGreaterThanOrEqual(estimateElevationTextWidth(expectedBusbarWarn, 10, 700) + 10);
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });

  it('draws a full multi-U drop-target preview across colliding, valid, and top-overhanging slots and commits on release', async () => {
    const srv2u = device({ id: 'srv-2u', name: '2U Server', category: 'server', height: { units: 2 } });
    const cdu4u = device({ id: 'cdu-4u', name: '4U In-Rack CDU', category: 'cdu', height: { units: 4 } });

    const view = await renderModule(<DesignerModule />, {
      project: project({ devices: [srv2u, cdu4u] }),
      tab: 'designer',
    });

    clickButton(view.container.querySelector('.sidebar-head')!, '+ New');
    selectOptionByText(view.container.querySelector('.sidebar')!, 'Rack template', (o) => o.value === 'server-48ru-800');
    clickButton(view.container, 'Create');

    const setBottomUnit = (unit: number) => {
      clickButton(view.container.querySelector('.inspector')!, 'Device');
      const input = view.container
        .queryAll((el) => el.tagName === 'LABEL' && el.closest('.inspector-inner') !== null && el.textContent.startsWith('Bottom unit'))[0]!
        .querySelector('input')!;
      act(() => {
        input.focus();
      });
      setInputValue(input, String(unit));
      act(() => {
        input.blur();
      });
    };

    for (const [name, unit] of [[srv2u.name, 40], [cdu4u.name, 44]] as const) {
      const item = view.container.queryAll((el) => el.classList.contains('palette-item') && el.textContent.includes(name))[0]!;
      act(() => {
        item.dispatch('dblclick', { bubbles: true });
      });
      setBottomUnit(unit);
    }

    const lib = library(view.getState().project);
    const rack = lib.racks.get('server-48ru-800')!;
    const geoFront = rackGeometry({ ...rack, sideElements: rack.sideElements.filter((e) => onFace(e, 'front')) }, 0);
    const bodyCenterX = geoFront.originX + geoFront.railW + geoFront.bodyW / 2;
    const getSvg = () => view.container.querySelector('svg.drawing')!;
    const getPreviewRects = () => view.container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('data-export') === 'skip');
    const cduGroup = view.container.queryAll((el) => el.tagName === 'title' && el.textContent.startsWith('CDU1 —'))[0]!.parentElement!;

    const startPt = elevationPointToClient(getSvg(), bodyCenterX, unitTopY(geoFront, rack, 44) + geoFront.unitPx / 2);
    const hoverU38 = elevationPointToClient(getSvg(), bodyCenterX, unitTopY(geoFront, rack, 38) + geoFront.unitPx / 2);
    const hoverU35 = elevationPointToClient(getSvg(), bodyCenterX, unitTopY(geoFront, rack, 35) + geoFront.unitPx / 2);
    const hoverU46 = elevationPointToClient(getSvg(), bodyCenterX, unitTopY(geoFront, rack, 46) + geoFront.unitPx / 2);

    act(() => {
      cduGroup.dispatch('pointerdown', { bubbles: true, button: 0, pointerId: 1, clientX: startPt.clientX, clientY: startPt.clientY });
      getSvg().dispatch('pointermove', { bubbles: true, buttons: 1, pointerId: 1, clientX: hoverU38.clientX, clientY: hoverU38.clientY });
    });
    expect(getPreviewRects()).toHaveLength(1);
    expect(getPreviewRects()[0]!.getAttribute('y')).toBe(String(unitTopY(geoFront, rack, 41)));
    expect(getPreviewRects()[0]!.getAttribute('height')).toBe(String(4 * geoFront.unitPx));
    expect(getPreviewRects()[0]!.getAttribute('stroke')).toBe('var(--status-danger)');

    act(() => {
      getSvg().dispatch('pointermove', { bubbles: true, buttons: 1, pointerId: 1, clientX: hoverU35.clientX, clientY: hoverU35.clientY });
    });
    expect(getPreviewRects()[0]!.getAttribute('y')).toBe(String(unitTopY(geoFront, rack, 38)));
    expect(getPreviewRects()[0]!.getAttribute('stroke')).toBe('var(--canvas-selection)');

    act(() => {
      getSvg().dispatch('pointermove', { bubbles: true, buttons: 1, pointerId: 1, clientX: hoverU46.clientX, clientY: hoverU46.clientY });
    });
    expect(getPreviewRects()[0]!.getAttribute('y')).toBe(String(unitTopY(geoFront, rack, 49)));
    expect(getPreviewRects()[0]!.getAttribute('stroke')).toBe('var(--status-danger)');

    act(() => {
      getSvg().dispatch('pointermove', { bubbles: true, buttons: 1, pointerId: 1, clientX: hoverU35.clientX, clientY: hoverU35.clientY });
      getSvg().dispatch('pointerup', { bubbles: true, button: 0, pointerId: 1, clientX: hoverU35.clientX, clientY: hoverU35.clientY });
    });
    expect(getPreviewRects()).toHaveLength(0);
    expect(view.getState().project.rackDesigns[0]!.placements.find((p) => p.label === 'CDU1')!.mount).toEqual({
      kind: 'rack',
      position: 35,
      face: 'front',
    });
  });
});
