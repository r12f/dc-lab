import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { usedConnectors } from '../domain/design/cable-assign';
import { compatibleCableAssemblies } from '../domain/design/cabling';
import { designIssues } from '../domain/design/issues';
import { assignTiles } from '../domain/layout/assign';
import { planCrossCables } from '../domain/layout/cross-cables';
import type { DesignLookup } from '../domain/layout/tiles';
import { traceDrawing } from '../domain/layout/topo-trace';
import type { DcLayout } from '../domain/layout/types';
import { cableLinks } from '../features/designer/cable-routes';
import { DesignerModule } from '../features/designer/designer-module';
import { DevicesModule } from '../features/devices/devices-module';
import { LayoutModule } from '../features/layout/layout-module';
import { useTraces } from '../state/traces';
import { device, library, portGroup, project } from '../test/builders';
import type { FakeElement } from '../test/dom';
import { cleanup, clickButton, renderModule, setCheckbox, setInputValue, setSelectValue } from '../test/ui';

afterEach(() => {
  cleanup();
  useTraces.getState().clear();
  useTraces.getState().setHidePass(false);
});

function selectByLabelText(scope: FakeElement, labelText: string, predicate: (opt: FakeElement) => boolean): void {
  const lbl = scope.queryAll(
    (el) =>
      el.tagName === 'LABEL' &&
      (el.querySelector('.field-label')?.textContent?.trim() ?? el.firstChild?.textContent?.trim()) === labelText,
  )[0];
  expect(lbl, `Expected select label "${labelText}"`).toBeDefined();
  const sel = lbl!.querySelector('select')!;
  const opt = sel.options.find(predicate);
  expect(opt, `Expected option in "${labelText}"`).toBeDefined();
  setSelectValue(sel, opt!.value);
}

function inputByLabelText(scope: FakeElement, labelText: string, value: string): void {
  const lbl = scope.queryAll((el) => {
    if (el.tagName !== 'LABEL') return false;
    const text = el.querySelector('.field-label')?.textContent?.trim() ?? el.firstChild?.textContent?.trim() ?? '';
    return text === labelText || text.startsWith(labelText);
  })[0];
  expect(lbl, `Expected input label "${labelText}"`).toBeDefined();
  const inp = lbl!.querySelector('input')!;
  act(() => {
    inp.focus();
  });
  setInputValue(inp, value);
  act(() => {
    inp.blur();
  });
}

describe('cross-module Devices, Rack Designer, and DC Layout cabling and tracing scenarios', () => {
  it('allocates Port: any runs onto opposite-face pass-through peers of marked cross-rack ports and traces end-to-end with Hide pass-through', async () => {
    const gpuSrv = device({
      id: 'gpu-srv',
      name: '8RU GPU Server',
      category: 'server',
      height: { units: 8 },
      ports: [portGroup({ id: 'be', label: 'BACKEND', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8, face: 'rear' })],
    });

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const view = await renderModule(<DevicesModule />, {
      project: project({ devices: [gpuSrv] }),
      tab: 'devices',
    });

    try {
      clickButton(view.container.querySelector('.sidebar-head')!, '+ New');
      const tplItem = view.container.queryAll((el) => el.classList.contains('menu-item') && el.textContent.includes('Patch / Fiber Housing'))[0]!;
      act(() => {
        tplItem.click();
      });
      inputByLabelText(view.container, 'Name', 'VendorA 1RU MPO-12 Patch Panel');
      selectByLabelText(view.container, 'Takes cable connector', (o) => o.value === 'female');

      const createdPanel = view.getState().project.devices.at(-1)!;
      expect(createdPanel.ports[0]?.cableGender).toBe('female');
      expect(createdPanel.ports[0]?.passThrough).toEqual({ rearId: 'mpo-r', rearLabel: 'MPO (rear)' });

      act(() => {
        view.getState().setTab('designer');
      });
      view.rerender(<DesignerModule />);
      clickButton(view.container.querySelector('.sidebar-head')!, '+ New');
      inputByLabelText(view.container, 'Name', 'Compute Structured Rack');
      inputByLabelText(view.container, 'Abbreviation (≤ 4)', 'CSR');
      selectByLabelText(view.container, 'Rack template', (o) => o.textContent.trim() === 'Network Rack 42RU');
      clickButton(view.container, 'Create');

      for (const name of [gpuSrv.name, 'VendorA 1RU MPO-12 Patch Panel']) {
        const item = view.container.queryAll((el) => el.classList.contains('palette-item') && el.textContent.includes(name))[0]!;
        act(() => {
          item.dispatch('dblclick', { bubbles: true });
        });
      }
      const inspector = () => view.container.querySelector('.inspector')!;
      clickButton(inspector(), (el) => el.textContent.trim().startsWith('Device'), 'Device tab');
      inputByLabelText(inspector(), 'Bottom unit', '42');

      const designBefore = view.getState().project.rackDesigns[0]!;
      const srvPlacement = designBefore.placements.find((p) => p.label === 'SRV1')!;
      const ppPlacement = designBefore.placements.find((p) => p.label === 'PP1')!;
      expect(ppPlacement.mount).toEqual({ kind: 'rack', position: 42, face: 'front' });

      const srvText = view.container.queryAll((el) => el.tagName === 'text' && el.textContent.includes('SRV1'))[0]!;
      act(() => {
        srvText.dispatch('pointerdown', { bubbles: true, button: 0, clientX: 50, clientY: 50 });
        srvText.dispatch('pointerup', { bubbles: true, button: 0, clientX: 50, clientY: 50 });
        srvText.click();
      });
      const beDetails = view.container.queryAll((el) => el.tagName === 'DETAILS' && (el.querySelector('summary')?.textContent.includes('BACKEND') ?? false))[0]!;
      selectByLabelText(beDetails, 'Module Type', (o) => o.value === 'DR4');

      clickButton(view.container, (el) => el.textContent.trim().startsWith('Cabling'), 'Cabling view');
      for (let i = 1; i <= 4; i++) {
        const rect = view.container.queryAll((el) => el.getAttribute('data-k') === `${ppPlacement.id}|mpo/${i}|1`)[0]!;
        act(() => {
          rect.dispatch('pointerdown', { bubbles: true, button: 0 });
          view.doc.defaultView.dispatch('pointerup', { bubbles: true, button: 0 });
        });
      }
      clickButton(view.container, 'Mark cross-rack');
      expect(view.container.textContent).toContain('4 cross-rack');

      clickButton(inspector(), (el) => el.textContent.trim().startsWith('Cables'), 'Cables tab');
      clickButton(inspector(), '+ Cable');
      const openCard = () => view.container.queryAll((el) => el.tagName === 'DETAILS' && el.open)[0]!;
      selectByLabelText(openCard(), 'Cable', (o) => o.value === 'mpo12-smf');
      selectByLabelText(openCard(), 'A device', (o) => o.textContent.startsWith('SRV1 ·'));
      selectByLabelText(openCard(), 'B device', (o) => o.textContent.startsWith('PP1 ·'));
      selectByLabelText(openCard(), 'Route', (o) => o.value === 'left');
      inputByLabelText(openCard(), 'Quantity', '4');

      expect(view.container.textContent).toContain('SRV1 → PP1 · left · ×4');
      expect(view.container.textContent).not.toContain('problem');

      const liveLib = library(view.getState().project);
      const liveDesign = view.getState().project.rackDesigns[0]!;
      expect(designIssues(liveLib, liveDesign).count).toBe(0);
      expect(
        compatibleCableAssemblies(liveLib, liveDesign).map((a) => ({
          from: a.from.map((e) => `${e.portRef}:${e.connector ?? ''}`),
          to: a.to.map((e) => `${e.portRef}:${e.connector ?? ''}`),
        })),
      ).toEqual([
        { from: ['be/1:1'], to: ['mpo-r/1:1'] },
        { from: ['be/2:1'], to: ['mpo-r/2:1'] },
        { from: ['be/3:1'], to: ['mpo-r/3:1'] },
        { from: ['be/4:1'], to: ['mpo-r/4:1'] },
      ]);
      const used = usedConnectors(liveDesign, liveLib);
      for (let i = 1; i <= 4; i++) {
        expect(used.has(`${ppPlacement.id}|mpo-r/${i}|1`)).toBe(true);
        expect(used.has(`${ppPlacement.id}|mpo/${i + 4}|1`)).toBe(false);
      }

      const rearHeading = view.container.queryAll((el) => el.tagName === 'text' && el.textContent === 'REAR')[0]!;
      const rearBlockX = Number(rearHeading.getAttribute('x')) - 4;
      const polylines = view.container.queryAll((el) => el.tagName === 'polyline' && el.getAttribute('data-run') !== null);
      expect(polylines).toHaveLength(4);
      for (const poly of polylines) {
        const xs = (poly.getAttribute('points') ?? '').trim().split(/\s+/).map((pt) => Number(pt.split(',')[0]));
        expect(Math.min(...xs)).toBeGreaterThan(rearBlockX - 80);
      }
      expect(cableLinks(liveLib, liveDesign)).toMatchObject([{ placementIds: [ppPlacement.id, srvPlacement.id].sort(), faces: ['rear'] }]);

      act(() => {
        view.getState().setTab('layout');
      });
      view.rerender(<LayoutModule />);
      clickButton(view.container.querySelector('.sidebar-head')!, '+ New');
      act(() => {
        view.container.queryAll((el) => el.classList.contains('sidebar-subitem') && el.textContent.includes('C01'))[0]!.click();
      });
      clickButton(view.container, '+ Add ▾');
      act(() => {
        view.container.queryAll((el) => el.classList.contains('dropdown-item') && el.textContent.startsWith('Row'))[0]!.click();
      });

      const layoutWithRow = view.getState().project.layouts[0]!;
      const rowId = layoutWithRow.colos[0]!.rows[0]!.id;
      const lookupCsr: DesignLookup = (id) => (id === liveDesign.id ? liveDesign : undefined);
      const assigned = assignTiles(liveLib, lookupCsr, layoutWithRow, [{ rowId, tile: 0 }, { rowId, tile: 1 }], liveDesign.id).layout;
      const [r1, r2] = assigned.assignments;
      const crossPlanned = planCrossCables(
        liveLib,
        lookupCsr,
        assigned,
        [1, 2, 3, 4].map((i) => ({ assignmentId: r1!.id, placementId: ppPlacement.id, portRef: `mpo/${i}`, connector: 1 })),
        [1, 2, 3, 4].map((i) => ({ assignmentId: r2!.id, placementId: ppPlacement.id, portRef: `mpo/${i}`, connector: 1 })),
        'mpo12-smf',
      );
      expect(crossPlanned.error).toBeUndefined();
      const cabledLayout: DcLayout = { ...assigned, crossCables: crossPlanned.cables.map((c, idx) => ({ id: `xc-${idx + 1}`, ...c })) };
      act(() => {
        view.getState().update('layouts', cabledLayout.id, () => cabledLayout);
      });

      const selectRackTile = (rackLabel: string) => {
        const tile = view.container.queryAll((el) => el.tagName === 'text' && el.textContent === rackLabel)[0]!;
        const svg = tile.closest('svg')!;
        act(() => {
          tile.dispatch('pointerdown', { bubbles: true, button: 0, clientX: 10, clientY: 10 });
          svg.dispatch('pointerup', { bubbles: true, button: 0, clientX: 10, clientY: 10 });
        });
      };

      clickButton(view.container, 'Tracing');
      clickButton(view.container, '+');
      clickButton(view.container, '+');
      selectRackTile('C01-Row1-01');
      clickButton(view.container, 'Set A = C01-Row1-01');
      selectRackTile('C01-Row1-02');
      clickButton(view.container, 'Set B = C01-Row1-02');
      clickButton(view.container, '⌖ Trace');

      expect(view.container.textContent).toContain('20 links traced.');
      expect(view.container.textContent).toContain('C01-Row1-01 → C01-Row1-02 · 4 devices · 12 cables · 12 ports');
      const activeTrace = useTraces.getState().traces[0]!;
      expect(traceDrawing(liveLib, lookupCsr, cabledLayout, activeTrace, new Set(), false).edges.map((e) => e.cables)).toEqual([4, 4, 4]);

      clickButton(view.container, 'Hide pass-through');
      expect(view.container.textContent).toContain('C01-Row1-01 → C01-Row1-02 · 2 devices · 4 cables · 4 ports');
      expect(view.container.textContent).not.toContain('0 devices · 0 cables · 0 ports');
      const hidden = traceDrawing(liveLib, lookupCsr, cabledLayout, activeTrace, new Set(), true);
      expect(hidden.nodes.map((n) => n.label).sort()).toEqual(['SRV1', 'SRV1']);
      expect(hidden.edges).toMatchObject([{ cables: 4, count: 4, kinds: ['cross'] }]);
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });

  it('renders, selects, filters, flags danger, and exports Elevation routes for repeated copies and same-device runs end-to-end', async () => {
    const mpoHousing = device({
      id: 'fh-mpo8',
      name: '2RU MPO-8 Fiber Housing',
      category: 'patch-panel',
      height: { units: 2 },
      ports: [
        portGroup({
          id: 'fc1',
          formFactor: 'MPO-8',
          count: 12,
          speedGbps: 0,
          lanes: 8,
          cableGender: 'female',
          passThrough: { rearId: 'rc1', rearLabel: 'RC1', rearCableGender: 'male' },
        }),
      ],
    });

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const view = await renderModule(<DevicesModule />, {
      project: project({ devices: [mpoHousing] }),
      tab: 'devices',
    });

    try {
      clickButton(view.container.querySelector('.sidebar-head')!, '+ New');
      act(() => {
        view.doc.body.queryAll((el) => el.classList.contains('menu-item') && el.textContent.startsWith('SwitchData ports'))[0]!.click();
      });
      const repCheck = view.container.queryAll((el) => el.tagName === 'LABEL' && el.textContent.trim() === 'Repeatable')[0]!.querySelector('input')!;
      setCheckbox(repCheck, true);

      act(() => {
        view.getState().setTab('designer');
      });
      view.rerender(<DesignerModule />);
      clickButton(view.container.querySelector('.sidebar-head')!, '+ New');
      clickButton(view.container, 'Create');

      act(() => {
        view.container.queryAll((el) => el.classList.contains('palette-item') && el.textContent.includes('New switch'))[0]!.dispatch('dblclick', { bubbles: true });
      });
      clickButton(view.container.querySelector('.inspector')!, 'Device');
      inputByLabelText(view.container.querySelector('.inspector-inner')!, 'Repeat', '2');
      act(() => {
        view.container.queryAll((el) => el.classList.contains('palette-item') && el.textContent.includes(mpoHousing.name))[0]!.dispatch('dblclick', { bubbles: true });
      });

      clickButton(view.container, 'Cabling');
      const swId = view.getState().project.rackDesigns[0]!.placements[0]!.id;
      const ppId = view.getState().project.rackDesigns[0]!.placements[1]!.id;

      const clickLeg = (dataK: string) => {
        const g = view.container.queryAll((el) => el.getAttribute('data-k') === dataK)[0]!;
        act(() => {
          g.dispatch('pointerdown', { bubbles: true, button: 0, pointerId: 1 });
          view.doc.defaultView.dispatch('pointerup', { bubbles: true, button: 0, pointerId: 1 });
        });
      };
      const pickSelectWithOption = (substr: string) => {
        const sel = view.container.queryAll((el) => el.tagName === 'SELECT' && el.options.some((o) => o.textContent.includes(substr)))[0]!;
        const opt = sel.options.find((o) => o.textContent.includes(substr))!;
        setSelectValue(sel, opt.value);
      };

      clickLeg(`${swId}|data/1|`);
      clickLeg(`${swId}@2|data/1|`);
      pickSelectWithOption('800G OSFP DAC');
      pickSelectWithOption('Left side');
      clickButton(view.container, 'Assign 1 cable');

      clickLeg(`${ppId}|fc1/1|1`);
      clickLeg(`${ppId}|fc1/2|1`);
      pickSelectWithOption('MPO-8F to MPO-8F SMF patch (8F, Type B)');
      pickSelectWithOption('Right side');
      clickButton(view.container, 'Assign 1 cable');
      expect(view.getState().project.rackDesigns[0]!.cables).toHaveLength(2);

      clickButton(view.container, 'Elevation');
      const getHitPaths = () => view.container.queryAll((el) => el.tagName === 'path' && el.getAttribute('stroke') === 'transparent');
      const getCasings = () =>
        view.container.queryAll(
          (el) => el.tagName === 'path' && el.getAttribute('stroke') === 'var(--canvas-selection)' && el.getAttribute('stroke-width') === '3',
        );
      const getColoredLines = () =>
        view.container.queryAll(
          (el) =>
            el.tagName === 'path' &&
            el.getAttribute('fill') === 'none' &&
            el.getAttribute('stroke') !== 'transparent' &&
            el.getAttribute('stroke') !== 'var(--canvas-selection)' &&
            el.getAttribute('stroke') !== 'var(--status-danger)',
        );

      expect(getHitPaths()).toHaveLength(2);
      expect(getHitPaths().map((p) => p.textContent).sort()).toEqual([
        'PP1 ↔ PP1 · 1 cable · right side\n1× MPO-8F to MPO-8F SMF patch (8F, Type B)',
        'SW1 ↔ SW2 · 1 cable · left side\n1× 800G OSFP DAC',
      ]);

      act(() => {
        view.container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('fill') === 'var(--canvas-paper)')[0]!.dispatch('pointerdown', { bubbles: true, button: 0 });
      });
      expect(getCasings()).toHaveLength(0);

      const detailsCards = () => view.container.queryAll((el) => el.tagName === 'DETAILS' && el.classList.contains('card'));
      act(() => {
        const swDetails = detailsCards().find((d) => d.textContent.includes('SW1 data/1 → SW2 data/1'))!;
        swDetails.open = true;
        swDetails.dispatch('toggle', { bubbles: false });
      });
      expect(getCasings()).toHaveLength(1);
      expect(getColoredLines().some((p) => p.getAttribute('stroke-opacity') === '0.12')).toBe(true);

      act(() => {
        getHitPaths().find((p) => p.textContent.startsWith('PP1 ↔ PP1'))!.dispatch('pointerdown', { bubbles: true, button: 0 });
      });
      expect(detailsCards().find((d) => d.textContent.includes('PP1 fc1/1'))!.open).toBe(true);

      const fullWidth = Number(view.container.querySelector('.drawing')!.getAttribute('width'));
      clickButton(view.container, 'Devices 2/2 ▾');
      setCheckbox(view.container.queryAll((el) => el.classList.contains('check') && el.querySelector('span')?.textContent === 'SW1')[0]!.querySelector('input')!, false);
      expect(getHitPaths().map((p) => p.textContent.split(' · ')[0])).toEqual(['PP1 ↔ PP1']);
      clickButton(view.container, 'None');
      expect(getHitPaths()).toHaveLength(0);
      expect(Number(view.container.querySelector('.drawing')!.getAttribute('width'))).toBeLessThan(fullWidth);
      clickButton(view.container, 'All');
      expect(getHitPaths()).toHaveLength(2);
      clickButton(view.container, 'Devices 2/2 ▾');

      clickButton(view.container, 'Cables 2/2 ▾');
      setCheckbox(view.container.queryAll((el) => el.classList.contains('check') && el.textContent.includes('800G OSFP DAC'))[0]!.querySelector('input')!, false);
      expect(getHitPaths().map((p) => p.textContent.split(' · ')[0])).toEqual(['PP1 ↔ PP1']);
      clickButton(view.container, 'All');

      act(() => {
        const d = view.getState().project.rackDesigns[0]!;
        view.getState().update('rackDesigns', d.id, (cur) => ({ ...cur, cables: cur.cables.map((c, idx) => (idx === 0 ? { ...c, lengthM: 25 } : c)) }));
      });
      expect(view.container.queryAll((el) => el.tagName === 'path' && el.getAttribute('stroke') === 'var(--status-danger)')).toHaveLength(1);
      act(() => {
        const d = view.getState().project.rackDesigns[0]!;
        view.getState().update('rackDesigns', d.id, (cur) => ({ ...cur, cables: cur.cables.map((c, idx) => (idx === 0 ? { ...c, lengthM: undefined } : c)) }));
      });
      expect(view.container.queryAll((el) => el.tagName === 'path' && el.getAttribute('stroke') === 'var(--status-danger)')).toHaveLength(0);

      const exportedBlobs: Blob[] = [];
      const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
        if (obj instanceof Blob) exportedBlobs.push(obj);
        return 'blob:elevation-export';
      });
      const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
      try {
        clickButton(view.container, 'Export SVG');
        const xml = await exportedBlobs[0]!.text();
        expect(xml).toContain('SW1 ↔ SW2 · 1 cable · left side');
        expect(xml).toContain('PP1 ↔ PP1 · 1 cable · right side');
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
});
