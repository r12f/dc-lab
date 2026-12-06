import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { planCable } from '../../domain/design/cable-assign';
import { toggleCrossRack } from '../../domain/design/cross-rack';
import { newPlacement } from '../../domain/design/placement';
import type { CableRun, Placement, RackDesign } from '../../domain/design/types';
import { assignTiles } from '../../domain/layout/assign';
import { planCrossCables } from '../../domain/layout/cross-cables';
import { newLayout, newRow, withColo } from '../../domain/layout/factory';
import { computeFloorPlan } from '../../domain/layout/floor-plan';
import { addRowAfter } from '../../domain/layout/insert';
import type { DesignLookup } from '../../domain/layout/tiles';
import {
  TRACE_BOX_MIN_XY,
  traceDrawing,
  traceTopology,
  type TopoTrace,
} from '../../domain/layout/topo-trace';
import type { DcLayout } from '../../domain/layout/types';
import { useTraces } from '../../state/traces';
import { device, library, portGroup, project, rackDesign, rackFrame } from '../../test/builders';
import { click, clickButton, renderModule } from '../../test/ui';
import { planPointToClient } from './plan-point';
import { TraceView } from './trace-view';

interface BadgeBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

afterEach(() => {
  useTraces.getState().clear();
  useTraces.getState().setHidePass(false);
  vi.restoreAllMocks();
});

describe('TraceView block header click jitter vs drag', () => {
  it('expands and collapses rack and design-group headers on 1-4px clicks without shifting blocks or enabling Reset layout', async () => {
    const frame = rackFrame({ id: 'rack-48', kind: 'network', units: 48 });
    const osfpSwitch = device({
      id: 'sw-osfp',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 16, speedGbps: 800, lanes: 8 })],
    });
    const placements: Placement[] = Array.from({ length: 9 }, (_, i) => ({
      id: `sw-${i + 1}`,
      deviceId: osfpSwitch.id,
      label: `SW${i + 1}`,
      mount: { kind: 'rack' as const, position: i * 2 + 1, face: 'front' as const },
      portSettings: {},
      groupSettings: {},
    }));
    const cables: CableRun[] = Array.from({ length: 8 }, (_, i) => ({
      id: `c-${i + 2}`,
      mediaId: 'dac-800g',
      route: 'left',
      quantity: 1,
      from: [{ placementId: 'sw-1', portRef: `osfp/${i + 1}` }],
      to: [{ placementId: `sw-${i + 2}`, portRef: 'osfp/1' }],
    }));
    const design: RackDesign = rackDesign({
      id: 'asr',
      name: 'Acme Switch Rack',
      abbr: 'ASR',
      templateId: frame.id,
      placements,
      cables,
      crossRack: [
        { placementId: 'sw-1', portRef: 'osfp/10' },
        { placementId: 'sw-1', portRef: 'osfp/11' },
        { placementId: 'sw-1', portRef: 'osfp/12' },
      ],
    });

    const row = newRow('row-1', 'Row1');
    const layout: DcLayout = {
      ...withColo(newLayout('layout-1', 'New DC layout'), { rows: [row], sequence: [row.id] }),
      assignments: [
        { id: 'r1', rowId: row.id, startTile: 1, designId: design.id, label: 'C01-Row1-01' },
        { id: 'r2', rowId: row.id, startTile: 2, designId: design.id, label: 'C01-Row1-02' },
        { id: 'r3', rowId: row.id, startTile: 3, designId: design.id, label: 'C01-Row1-03' },
        { id: 'r4', rowId: row.id, startTile: 4, designId: design.id, label: 'C01-Row1-04' },
      ],
      crossCables: [
        {
          id: 'xc-12',
          mediaId: 'aoc-800g',
          from: [{ assignmentId: 'r1', placementId: 'sw-1', portRef: 'osfp/10' }],
          to: [{ assignmentId: 'r2', placementId: 'sw-1', portRef: 'osfp/10' }],
        },
        {
          id: 'xc-23',
          mediaId: 'aoc-800g',
          from: [{ assignmentId: 'r2', placementId: 'sw-1', portRef: 'osfp/11' }],
          to: [{ assignmentId: 'r3', placementId: 'sw-1', portRef: 'osfp/11' }],
        },
        {
          id: 'xc-24',
          mediaId: 'aoc-800g',
          from: [{ assignmentId: 'r2', placementId: 'sw-1', portRef: 'osfp/12' }],
          to: [{ assignmentId: 'r4', placementId: 'sw-1', portRef: 'osfp/11' }],
        },
      ],
    };

    const proj = project({ devices: [osfpSwitch], racks: [frame], rackDesigns: [design], layouts: [layout] });
    const view = await renderModule(
      async () => {
        const { LayoutModule } = await import('./layout-module');
        return <LayoutModule />;
      },
      {
        project: proj,
        tab: 'layout',
        selected: { layout: layout.id },
      },
    );
    const { doc, container } = view;
    const win = doc.defaultView;

    try {
      const coloEntry = container.queryAll(
        (el) => el.classList.contains('sidebar-subitem') && el.textContent.includes('C01'),
      )[0];
      if (coloEntry) click(coloEntry);
      clickButton(container, 'Tracing');

      const lib = library(proj);
      const designs = (id: string) => (id === design.id ? design : undefined);
      const traced = traceTopology(lib, designs, layout, { assignmentId: 'r1' });
      act(() => {
        useTraces.getState().add({
          id: 'trace-1',
          name: 'C01-Row1-01 → all',
          layoutId: layout.id,
          a: { assignmentId: 'r1' },
          ...traced,
        });
      });

      const getZoomLabel = () =>
        container.queryAll((el) => el.tagName === 'BUTTON' && el.classList.contains('zoom-level'))[0]?.textContent.trim();
      const getResetBtn = () =>
        container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '↺ Reset layout')[0]!;
      const findHeader = (labelSnippet: string) =>
        container.queryAll(
          (el) =>
            el.tagName === 'g' &&
            el.style.getPropertyValue('cursor') === 'pointer' &&
            el.textContent.includes(labelSnippet),
        )[0];

      const fitPct = Number.parseInt(getZoomLabel() ?? '100', 10);
      expect(fitPct).toBeLessThan(100);
      expect(getResetBtn().disabled).toBe(true);

      const rackHeader0 = findHeader('Acme Switch Rack · C01-Row1-01');
      expect(rackHeader0).toBeDefined();
      expect(rackHeader0!.textContent).toContain('▸ ');
      const rackRectBefore = rackHeader0!.querySelector('rect')!;
      const xBefore = Number(rackRectBefore.getAttribute('x'));
      const yBefore = Number(rackRectBefore.getAttribute('y'));

      act(() => {
        rackHeader0!.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 342, clientY: 162 });
        win.dispatch('pointermove', { buttons: 1, pointerId: 1, clientX: 343, clientY: 163 });
        win.dispatch('pointerup', { button: 0, pointerId: 1, clientX: 343, clientY: 163 });
        rackHeader0!.dispatch('click', { button: 0, clientX: 343, clientY: 163 });
      });

      const unmovedExpandedRack = traceDrawing(
        lib,
        designs,
        layout,
        useTraces.getState().traces[0]!,
        new Set(['design:asr@2', 'r2@1']),
        false,
      ).racks.find((r) => r.key === 'r1@0')!;
      const rackHeaderExpanded = findHeader('Acme Switch Rack · C01-Row1-01')!;
      expect(rackHeaderExpanded.textContent).toContain('▾ ');
      expect(container.textContent).toContain('A · SW9');
      expect(getResetBtn().disabled).toBe(true);
      expect(useTraces.getState().offsets['trace-1'] ?? {}).toEqual({});
      expect(Number(rackHeaderExpanded.querySelector('rect')!.getAttribute('x'))).toBe(unmovedExpandedRack.x);
      expect(Number(rackHeaderExpanded.querySelector('rect')!.getAttribute('y'))).toBe(unmovedExpandedRack.y);

      while (getZoomLabel() !== '25%') {
        clickButton(container, '−');
      }
      expect(getZoomLabel()).toBe('25%');

      const rackHeaderAt25 = findHeader('Acme Switch Rack · C01-Row1-01')!;
      act(() => {
        rackHeaderAt25.dispatch('pointerdown', { button: 0, pointerId: 2, clientX: 200, clientY: 120 });
        win.dispatch('pointermove', { buttons: 1, pointerId: 2, clientX: 203, clientY: 122 });
        win.dispatch('pointerup', { button: 0, pointerId: 2, clientX: 203, clientY: 122 });
        rackHeaderAt25.dispatch('click', { button: 0, clientX: 203, clientY: 122 });
      });

      const rackHeaderReCollapsed = findHeader('Acme Switch Rack · C01-Row1-01')!;
      expect(rackHeaderReCollapsed.textContent).toContain('▸ ');
      expect(Number(rackHeaderReCollapsed.querySelector('rect')!.getAttribute('x'))).toBe(xBefore);
      expect(Number(rackHeaderReCollapsed.querySelector('rect')!.getAttribute('y'))).toBe(yBefore);
      expect(getResetBtn().disabled).toBe(true);
      expect(useTraces.getState().offsets['trace-1'] ?? {}).toEqual({});

      const groupHeader0 = findHeader('2x Acme Switch Rack');
      expect(groupHeader0).toBeDefined();
      expect(groupHeader0!.textContent).toContain('▸ ');
      act(() => {
        groupHeader0!.dispatch('pointerdown', { button: 0, pointerId: 3, clientX: 410, clientY: 140 });
        win.dispatch('pointermove', { buttons: 1, pointerId: 3, clientX: 411, clientY: 140 });
        win.dispatch('pointerup', { button: 0, pointerId: 3, clientX: 411, clientY: 140 });
        groupHeader0!.dispatch('click', { button: 0, clientX: 411, clientY: 140 });
      });
      expect(findHeader('2x Acme Switch Rack')!.textContent).toContain('▾ ');
      expect(getResetBtn().disabled).toBe(true);

      const innerRackHeader = findHeader('C01-Row1-03');
      expect(innerRackHeader).toBeDefined();
      expect(innerRackHeader!.textContent).toContain('▾ ');
      act(() => {
        innerRackHeader!.dispatch('pointerdown', { button: 0, pointerId: 4, clientX: 415, clientY: 175 });
        win.dispatch('pointermove', { buttons: 1, pointerId: 4, clientX: 416, clientY: 176 });
        win.dispatch('pointerup', { button: 0, pointerId: 4, clientX: 416, clientY: 176 });
        innerRackHeader!.dispatch('click', { button: 0, clientX: 416, clientY: 176 });
      });
      expect(findHeader('C01-Row1-03')!.textContent).toContain('▸ ');
      expect(getResetBtn().disabled).toBe(true);
      expect(useTraces.getState().offsets['trace-1'] ?? {}).toEqual({});

      const innerRackCollapsed = findHeader('C01-Row1-03')!;
      act(() => {
        innerRackCollapsed.dispatch('pointerdown', { button: 0, pointerId: 41, clientX: 415, clientY: 175 });
        win.dispatch('pointermove', { buttons: 1, pointerId: 41, clientX: 416, clientY: 175 });
        win.dispatch('pointerup', { button: 0, pointerId: 41, clientX: 416, clientY: 175 });
        innerRackCollapsed.dispatch('click', { button: 0, clientX: 416, clientY: 175 });
      });
      expect(findHeader('C01-Row1-03')!.textContent).toContain('▾ ');
      expect(getResetBtn().disabled).toBe(true);
      expect(useTraces.getState().offsets['trace-1'] ?? {}).toEqual({});

      const rackForCancel = findHeader('Acme Switch Rack · C01-Row1-01')!;
      act(() => {
        rackForCancel.dispatch('pointerdown', { button: 0, pointerId: 5, clientX: 200, clientY: 120 });
        win.dispatch('pointermove', { buttons: 1, pointerId: 5, clientX: 240, clientY: 150 });
        win.dispatch('pointermove', { buttons: 1, pointerId: 5, clientX: 200, clientY: 120 });
        win.dispatch('pointerup', { button: 0, pointerId: 5, clientX: 200, clientY: 120 });
        rackForCancel.dispatch('click', { button: 0, clientX: 200, clientY: 120 });
      });
      expect(findHeader('Acme Switch Rack · C01-Row1-01')!.textContent).toContain('▸ ');
      expect(getResetBtn().disabled).toBe(true);
      expect(useTraces.getState().offsets['trace-1'] ?? {}).toEqual({});

      const rackForPointerCancel = findHeader('Acme Switch Rack · C01-Row1-01')!;
      act(() => {
        rackForPointerCancel.dispatch('pointerdown', { button: 0, pointerId: 6, clientX: 200, clientY: 120 });
        win.dispatch('pointermove', { buttons: 1, pointerId: 6, clientX: 250, clientY: 160 });
        win.dispatch('pointercancel', { pointerId: 6 });
      });
      expect(getResetBtn().disabled).toBe(true);
      expect(useTraces.getState().offsets['trace-1'] ?? {}).toEqual({});

      const rackForDrag = findHeader('Acme Switch Rack · C01-Row1-01')!;
      act(() => {
        rackForDrag.dispatch('pointerdown', { button: 0, pointerId: 7, clientX: 200, clientY: 120 });
        win.dispatch('pointermove', { buttons: 1, pointerId: 7, clientX: 225, clientY: 135 });
        win.dispatch('pointerup', { button: 0, pointerId: 7, clientX: 225, clientY: 135 });
        rackForDrag.dispatch('click', { button: 0, clientX: 225, clientY: 135 });
      });
      expect(findHeader('Acme Switch Rack · C01-Row1-01')!.textContent).toContain('▸ ');
      expect(getResetBtn().disabled).toBe(false);
      expect(useTraces.getState().offsets['trace-1']?.['r1@0']).toEqual({ dx: 100, dy: 60 });

      const draggedRackHeader = findHeader('Acme Switch Rack · C01-Row1-01')!;
      act(() => {
        draggedRackHeader.dispatch('pointerdown', { button: 0, pointerId: 8, clientX: 225, clientY: 135 });
        win.dispatch('pointermove', { buttons: 1, pointerId: 8, clientX: 226, clientY: 136 });
        win.dispatch('pointerup', { button: 0, pointerId: 8, clientX: 226, clientY: 136 });
        draggedRackHeader.dispatch('click', { button: 0, clientX: 226, clientY: 136 });
      });
      expect(findHeader('Acme Switch Rack · C01-Row1-01')!.textContent).toContain('▾ ');
      expect(useTraces.getState().offsets['trace-1']?.['r1@0']).toEqual({ dx: 100, dy: 60 });

      const expandedDraggedHeader = findHeader('Acme Switch Rack · C01-Row1-01')!;
      act(() => {
        expandedDraggedHeader.dispatch('pointerdown', { button: 0, pointerId: 9, clientX: 225, clientY: 135 });
        win.dispatch('pointermove', { buttons: 1, pointerId: 9, clientX: 200, clientY: 120 });
        win.dispatch('pointerup', { button: 0, pointerId: 9, clientX: 200, clientY: 120 });
        expandedDraggedHeader.dispatch('click', { button: 0, clientX: 200, clientY: 120 });
      });
      expect(findHeader('Acme Switch Rack · C01-Row1-01')!.textContent).toContain('▾ ');
      expect(useTraces.getState().offsets['trace-1']).toEqual({});
      expect(getResetBtn().disabled).toBe(true);
    } finally {
      view.unmount();
    }
  });
});

function parseRenderedPolylines(svg: string): { stroke: string; pts: [number, number][] }[] {
  const out: { stroke: string; pts: [number, number][] }[] = [];
  for (const m of svg.matchAll(/<polyline\b([^>]*)\/?>/g)) {
    const attrs = m[1] ?? '';
    const stroke = attrs.match(/\bstroke="([^"]+)"/)?.[1] ?? '';
    if (!stroke.startsWith('var(--lay-trace')) continue;
    const rawPts = attrs.match(/\bpoints="([^"]+)"/)?.[1] ?? '';
    const pts = rawPts
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((pair) => {
        const [x, y] = pair.split(',').map(Number);
        return [x!, y!] as [number, number];
      });
    out.push({ stroke, pts });
  }
  return out;
}

function parseRenderedBadges(svg: string): { text: string; box: BadgeBox }[] {
  const out: { text: string; box: BadgeBox }[] = [];
  for (const m of svg.matchAll(
    /<g><title>[^<]*<\/title><rect\b([^>]*?)(?:\/>|><\/rect>)<text[^>]*>([^<]+)<\/text><\/g>/g,
  )) {
    const attrs = m[1] ?? '';
    if (/\brx="([^"]+)"/.exec(attrs)?.[1] !== '7') continue;
    const x = Number(/\bx="([^"]+)"/.exec(attrs)?.[1]);
    const y = Number(/\by="([^"]+)"/.exec(attrs)?.[1]);
    const width = Number(/\bwidth="([^"]+)"/.exec(attrs)?.[1]);
    const height = Number(/\bheight="([^"]+)"/.exec(attrs)?.[1]);
    out.push({ box: { x, y, width, height }, text: m[2]! });
  }
  return out;
}

function assertNoOverlappingVerticalSegments(polylines: { stroke: string; pts: [number, number][] }[]): void {
  const verticals: { x: number; lo: number; hi: number }[] = [];
  for (const pl of polylines) {
    for (let i = 1; i < pl.pts.length; i++) {
      const [x0, y0] = pl.pts[i - 1]!;
      const [x1, y1] = pl.pts[i]!;
      if (Math.abs(x0 - x1) < 1e-6 && Math.abs(y0 - y1) > 1e-6) {
        verticals.push({ x: x0, lo: Math.min(y0, y1), hi: Math.max(y0, y1) });
      }
    }
  }
  for (let i = 0; i < verticals.length; i++) {
    for (let j = i + 1; j < verticals.length; j++) {
      const a = verticals[i]!;
      const b = verticals[j]!;
      const yOverlap = Math.min(a.hi, b.hi) - Math.max(a.lo, b.lo);
      if (yOverlap > 0) {
        expect(Math.abs(a.x - b.x)).toBeGreaterThanOrEqual(8);
      }
    }
  }
}

function assertNoOverlappingBadges(badges: { text: string; box: BadgeBox }[]): void {
  for (let i = 0; i < badges.length; i++) {
    for (let j = i + 1; j < badges.length; j++) {
      const a = badges[i]!.box;
      const b = badges[j]!.box;
      const overlapX = Math.min(a.x + a.width + 1.5, b.x + b.width + 1.5) - Math.max(a.x, b.x);
      const overlapY = Math.min(a.y + a.height + 1.5, b.y + b.height + 1.5) - Math.max(a.y, b.y);
      expect(
        overlapX <= 0 || overlapY <= 0,
        `Expected badges "${badges[i]!.text}" (${JSON.stringify(a)}) and "${badges[j]!.text}" (${JSON.stringify(b)}) not to overlap`,
      ).toBe(true);
    }
  }
}

function makeTraceUiDevices() {
  const gpuSrv = device({
    id: 'gpu-srv',
    category: 'server',
    height: { units: 1 },
    ports: [portGroup({ id: 'be', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8, breakoutModes: ['2x400G'] })],
  });
  const sw800 = device({
    id: 'sw-800',
    category: 'switch',
    height: { units: 2 },
    ports: [
      portGroup({ id: 'osfp', formFactor: 'OSFP', heatSink: 'IHS', count: 8, speedGbps: 800, lanes: 8 }),
      portGroup({ id: 'mgmt', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1 }),
    ],
  });
  const mgmtSw = device({
    id: 'mgmt-sw',
    category: 'switch',
    height: { units: 1 },
    ports: [
      portGroup({ id: 'copper', formFactor: 'RJ45', count: 8, speedGbps: 1, lanes: 1 }),
      portGroup({ id: 'uplink', formFactor: 'QSFP28', count: 4, speedGbps: 100, lanes: 4 }),
    ],
  });
  const fhMmc = device({
    id: 'fh-mmc',
    category: 'patch-panel',
    height: { units: 2 },
    ports: [
      portGroup({
        id: 'ft1',
        label: 'FT1',
        formFactor: 'MMC-16',
        count: 4,
        speedGbps: 0,
        lanes: 16,
        cableGender: 'male',
        passThrough: { rearId: 'rt1', rearLabel: 'RT1', rearCableGender: 'female' },
      }),
    ],
  });
  const fhMpo = device({
    id: 'fh-mpo',
    category: 'patch-panel',
    height: { units: 2 },
    ports: [
      portGroup({
        id: 'fc1',
        label: 'FC1',
        formFactor: 'MPO-8',
        count: 8,
        speedGbps: 0,
        lanes: 8,
        cableGender: 'female',
        passThrough: { rearId: 'rc1', rearLabel: 'RC1', rearCableGender: 'male' },
      }),
    ],
  });
  const netFrame = rackFrame({ id: 'net-48', units: 48 });
  return { gpuSrv, sw800, mgmtSw, fhMmc, fhMpo, netFrame };
}

describe('TraceView and interactive tracing', () => {
  it('traces shared-switch pass-through breakout interactively and toggles Hide pass-through in LayoutModule', async () => {
    const devs = makeTraceUiDevices();
    const computeRack = rackDesign({
      id: 'd-compute',
      name: 'Compute Rack',
      templateId: devs.netFrame.id,
      abbr: 'CMP',
      placements: [
        newPlacement('pp1', devs.fhMmc.id, 'PP1', { kind: 'rack', position: 45, face: 'front' }),
        {
          ...newPlacement('srv1', devs.gpuSrv.id, 'SRV1', { kind: 'rack', position: 10, face: 'front' }),
          groupSettings: { be: { mode: '1x800G', reach: 'DR4', opticId: 'osfp-800g-dr4' } },
        },
        {
          ...newPlacement('srv2', devs.gpuSrv.id, 'SRV2', { kind: 'rack', position: 12, face: 'front' }),
          groupSettings: { be: { mode: '1x800G', reach: 'DR4', opticId: 'osfp-800g-dr4' } },
        },
      ],
      crossRack: [{ placementId: 'pp1', portRef: 'rt1/1' }],
      cables: [
        {
          id: 'c-cmp-y',
          mediaId: 'mmc16-2xmpo8-y-smf',
          route: 'left',
          quantity: 1,
          from: [{ placementId: 'pp1', portRef: 'ft1/1' }],
          to: [
            { placementId: 'srv1', portRef: 'be/1' },
            { placementId: 'srv2', portRef: 'be/1' },
          ],
        },
      ],
    });
    const switchRack = rackDesign({
      id: 'd-switch',
      name: 'Switch Rack',
      templateId: devs.netFrame.id,
      abbr: 'SWR',
      placements: [
        newPlacement('pp1', devs.fhMmc.id, 'PP1', { kind: 'rack', position: 45, face: 'front' }),
        {
          ...newPlacement('sw1', devs.sw800.id, 'SW1', { kind: 'rack', position: 30, face: 'front' }),
          groupSettings: { osfp: { mode: '1x800G', reach: 'DR4', opticId: 'osfp-800g-dr4-ihs' } },
        },
      ],
      crossRack: [{ placementId: 'pp1', portRef: 'rt1/1' }],
      cables: [
        {
          id: 'c-sw-y',
          mediaId: 'mmc16-2xmpo8-y-smf',
          route: 'left',
          quantity: 1,
          from: [{ placementId: 'pp1', portRef: 'ft1/1' }],
          to: [
            { placementId: 'sw1', portRef: 'osfp/1' },
            { placementId: 'sw1', portRef: 'osfp/2' },
          ],
        },
      ],
    });

    const baseProj = project({
      devices: [devs.gpuSrv, devs.sw800, devs.fhMmc],
      racks: [devs.netFrame],
      rackDesigns: [computeRack, switchRack],
    });
    const lib = library(baseProj);
    const designs: DesignLookup = (id) =>
      id === computeRack.id ? computeRack : id === switchRack.id ? switchRack : undefined;
    const rowAdded = addRowAfter(newLayout('lay-1', 'Main DC'));
    let layout = assignTiles(lib, designs, rowAdded.layout, [{ rowId: rowAdded.id!, tile: 0 }], computeRack.id).layout;
    layout = assignTiles(lib, designs, layout, [{ rowId: rowAdded.id!, tile: 1 }], switchRack.id).layout;
    const [rCompute, rSwitch] = layout.assignments;
    layout = {
      ...layout,
      assignments: layout.assignments.map((a, idx) => ({ ...a, label: idx === 0 ? 'R01-01' : 'R01-02' })),
      crossCables: [
        {
          id: 'xc-mmc',
          mediaId: 'mmc-smf',
          from: [{ assignmentId: rCompute!.id, placementId: 'pp1', portRef: 'rt1/1' }],
          to: [{ assignmentId: rSwitch!.id, placementId: 'pp1', portRef: 'rt1/1' }],
        },
      ],
    };

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { container } = await renderModule(
      async () => {
        const { LayoutModule } = await import('./layout-module');
        return <LayoutModule />;
      },
      {
        project: { ...baseProj, layouts: [layout] },
        tab: 'layout',
        selected: { layout: layout.id },
      },
    );

    clickButton(container, 'Tracing');
    const c01 = layout.colos[0]!;
    const c01Plan = computeFloorPlan(c01);
    const rack0 = layout.assignments[0]!;
    const row0 = c01.rows.find((r) => r.id === rack0.rowId)!;
    const rowRect = c01Plan.rects.get(row0.id)!;
    const hitRect = container.queryAll((el) => el.getAttribute('data-row-hit') === row0.id)[0]!;
    const svg = hitRect.closest('svg')!;
    const { clientX, clientY } = planPointToClient(
      svg as unknown as SVGSVGElement,
      rowRect.x + rowRect.widthMm / 2,
      rowRect.y + (rack0.startTile + 0.5) * row0.tileWidthMm,
    );
    act(() => {
      hitRect.dispatch('pointerdown', { button: 0, clientX, clientY });
      svg.dispatch('pointerup', { button: 0, clientX, clientY });
    });

    clickButton(container, 'Set A = R01-01');
    clickButton(container, 'Set B = R01-01');

    const srv1HeaderBtns = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('SRV1'));
    const srv2HeaderBtns = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('SRV2'));
    expect(srv1HeaderBtns.length).toBeGreaterThanOrEqual(2);
    expect(srv2HeaderBtns.length).toBeGreaterThanOrEqual(2);
    click(srv1HeaderBtns[0]!);
    click(srv2HeaderBtns[1]!);
    clickButton(container, '⌖ Trace');

    expect(container.textContent).toContain('7 links traced.');
    expect(container.textContent).toContain('SW1');
    expect(container.textContent).toContain('5 devices · 3 cables · 5 ports');

    clickButton(container, 'Hide pass-through');
    expect(container.textContent).toContain('3 devices · 2 cables · 2 ports');
    expect(container.textContent).toContain('SW1');
    expect(errSpy).not.toHaveBeenCalled();

    const asymCmp = {
      ...computeRack,
      cables: [
        {
          id: 'c-asym',
          mediaId: 'mmc16-to-mpo8-smf',
          route: 'left' as const,
          quantity: 1,
          from: [{ placementId: 'pp1', portRef: 'ft1/1' }],
          to: [{ placementId: 'srv1', portRef: 'be/1' }],
        },
      ],
    };
    const asymLookup: DesignLookup = (id) => (id === asymCmp.id ? asymCmp : designs(id));
    const darkSw2 = traceTopology(lib, asymLookup, layout, {
      assignmentId: rSwitch!.id,
      ports: [{ placementId: 'sw1', portRef: 'osfp/2' }],
    });
    const darkSvg = renderToStaticMarkup(
      <TraceView
        lib={lib}
        designs={asymLookup}
        layout={layout}
        trace={{
          id: 't-dark',
          name: 'SW1 → all',
          layoutId: layout.id,
          a: { assignmentId: rSwitch!.id, ports: [{ placementId: 'sw1', portRef: 'osfp/2' }] },
          ...darkSw2,
        }}
      />,
    );
    expect(darkSvg).not.toContain('SRV1');
  });

  it('updates bracket lanes and badges live during pointer drag, exports clean SVG, and restores on Reset layout', async () => {
    const devs = makeTraceUiDevices();
    const baseProj = project({ devices: [devs.sw800], racks: [devs.netFrame] });
    const lib = library(baseProj);

    let leafDesign = rackDesign({
      id: 'leaf-rack',
      name: 'Leaf Rack',
      templateId: devs.netFrame.id,
      abbr: 'LR',
      placements: [newPlacement('sw-1', devs.sw800.id, 'SW1', { kind: 'rack', position: 20, face: 'front' })],
    });
    leafDesign = {
      ...leafDesign,
      crossRack: toggleCrossRack(
        leafDesign,
        [
          { placementId: 'sw-1', portRef: 'osfp/1' },
          { placementId: 'sw-1', portRef: 'osfp/2' },
          { placementId: 'sw-1', portRef: 'mgmt/1' },
        ],
        lib,
      ).crossRack,
    };
    const designs: DesignLookup = (id) => (id === leafDesign.id ? leafDesign : undefined);
    const row = addRowAfter(newLayout('dc-1', 'Campus DC'));
    let layout = assignTiles(
      lib,
      designs,
      row.layout,
      [
        { rowId: row.id!, tile: 0 },
        { rowId: row.id!, tile: 1 },
      ],
      leafDesign.id,
    ).layout;
    const [r1, r2] = layout.assignments;

    const osfpPlan = planCrossCables(
      lib,
      designs,
      layout,
      [
        { assignmentId: r1!.id, placementId: 'sw-1', portRef: 'osfp/1' },
        { assignmentId: r1!.id, placementId: 'sw-1', portRef: 'osfp/2' },
      ],
      [
        { assignmentId: r2!.id, placementId: 'sw-1', portRef: 'osfp/1' },
        { assignmentId: r2!.id, placementId: 'sw-1', portRef: 'osfp/2' },
      ],
      'dac-800g',
    );
    const mgmtPlan = planCrossCables(
      lib,
      designs,
      layout,
      [{ assignmentId: r1!.id, placementId: 'sw-1', portRef: 'mgmt/1' }],
      [{ assignmentId: r2!.id, placementId: 'sw-1', portRef: 'mgmt/1' }],
      'cat6a',
    );
    layout = {
      ...layout,
      crossCables: [
        ...osfpPlan.cables.map((c, idx) => ({ id: `xc-dac-${idx + 1}`, ...c })),
        ...mgmtPlan.cables.map((c, idx) => ({ id: `xc-cat6a-${idx + 1}`, ...c })),
      ],
    };

    const traced = traceTopology(lib, designs, layout, { assignmentId: r1!.id });
    const trace: TopoTrace = {
      id: 'trace-dual',
      name: `${r1!.label} → all`,
      layoutId: layout.id,
      a: { assignmentId: r1!.id },
      ...traced,
    };

    const sideBySideSvg = renderToStaticMarkup(
      <TraceView lib={lib} designs={designs} layout={layout} trace={trace} initialCollapsed={new Set()} />,
    );
    const sidePolylines = parseRenderedPolylines(sideBySideSvg);
    const sideBadges = parseRenderedBadges(sideBySideSvg);
    expect(sidePolylines).toHaveLength(2);
    expect(sideBadges.map((b) => b.text).sort()).toEqual(['1', '2']);
    assertNoOverlappingVerticalSegments(sidePolylines);
    assertNoOverlappingBadges(sideBadges);

    const exportedBlobs: Blob[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      if (obj instanceof Blob) exportedBlobs.push(obj);
      return 'blob:trace-drag-export';
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    const { doc, container } = await renderModule(
      async () => {
        const { LayoutModule } = await import('./layout-module');
        return <LayoutModule />;
      },
      {
        project: { ...baseProj, rackDesigns: [leafDesign], layouts: [layout] },
        tab: 'layout',
        selected: { layout: layout.id },
      },
    );

    const coloItem = container.queryAll(
      (el) => el.classList.contains('sidebar-subitem') && el.textContent.includes('C01'),
    )[0];
    if (coloItem) click(coloItem);
    clickButton(container, 'Tracing');
    act(() => {
      useTraces.getState().add(trace);
    });

    const getZoomLabel = () =>
      container.queryAll((el) => el.tagName === 'BUTTON' && el.classList.contains('zoom-level'))[0]?.textContent.trim();
    while (getZoomLabel() !== '100%') {
      clickButton(container, '+');
    }
    expect(getZoomLabel()).toBe('100%');

    const findRackHeader = (snippet: string) =>
      container.queryAll(
        (el) => el.tagName === 'g' && el.style.cursor === 'pointer' && el.textContent.includes(snippet),
      )[0]!;

    const hdr1 = findRackHeader('Leaf Rack · C01-Row1-01');
    act(() => {
      hdr1.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 80, clientY: 80 });
      doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 1, clientX: 130, clientY: 80 });
      doc.defaultView.dispatch('pointerup', { button: 0, pointerId: 1, clientX: 130, clientY: 80 });
    });

    const hdr2 = findRackHeader('Leaf Rack · C01-Row1-02');
    act(() => {
      hdr2.dispatch('pointerdown', { button: 0, pointerId: 2, clientX: 480, clientY: 80 });
      doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 2, clientX: 132, clientY: 191 });
    });

    const readLiveCanvasLinesAndBadges = () => {
      const traceSvg = container.queryAll(
        (el) => el.tagName === 'svg' && el.textContent.includes('Leaf Rack · C01-Row1-01'),
      )[0]!;
      const polylines = traceSvg
        .queryAll((el) => el.tagName === 'polyline' && (el.getAttribute('stroke') ?? '').startsWith('var(--lay-trace'))
        .map((el) => ({
          stroke: el.getAttribute('stroke')!,
          pts: (el.getAttribute('points') ?? '')
            .trim()
            .split(/\s+/)
            .map((pair) => pair.split(',').map(Number) as [number, number]),
        }));
      const badges = traceSvg
        .queryAll((el) => el.tagName === 'rect' && el.getAttribute('height') === '14' && el.getAttribute('rx') === '7')
        .map((rectEl) => ({
          text: rectEl.parentElement?.querySelector('text')?.textContent ?? '',
          box: {
            x: Number(rectEl.getAttribute('x')),
            y: Number(rectEl.getAttribute('y')),
            width: Number(rectEl.getAttribute('width')),
            height: 14,
          },
        }));
      return { polylines, badges };
    };

    const midDrag = readLiveCanvasLinesAndBadges();
    expect(midDrag.polylines).toHaveLength(2);
    expect(midDrag.polylines.map((p) => p.pts[1]![0])).toEqual([92, 82]);
    assertNoOverlappingVerticalSegments(midDrag.polylines);
    assertNoOverlappingBadges(midDrag.badges);

    act(() => {
      doc.defaultView.dispatch('pointerup', { button: 0, pointerId: 2, clientX: 132, clientY: 191 });
    });

    const committed = readLiveCanvasLinesAndBadges();
    expect(committed.polylines.map((p) => p.pts[1]![0])).toEqual([92, 82]);
    assertNoOverlappingVerticalSegments(committed.polylines);
    assertNoOverlappingBadges(committed.badges);

    clickButton(container, 'Export SVG');
    expect(exportedBlobs).toHaveLength(1);
    const exportedBadges = parseRenderedBadges(await exportedBlobs[0]!.text());
    expect(exportedBadges.map((b) => b.text).sort()).toEqual(['1', '2']);
    assertNoOverlappingBadges(exportedBadges);

    clickButton(container, '↺ Reset layout');
    const resetBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '↺ Reset layout')[0]!;
    expect(resetBtn.disabled).toBe(true);
    const afterReset = readLiveCanvasLinesAndBadges();
    expect(afterReset.polylines.map((p) => p.pts[1]![0]).sort((a, b) => a - b)).toEqual([358.5, 367.5]);
    assertNoOverlappingBadges(afterReset.badges);
  });

  it('traces whole-rack and single-device same-device hairpins in LayoutModule and keeps left-clamped SVG badges in bounds', async () => {
    const devs = makeTraceUiDevices();
    const baseProj = project({ devices: [devs.mgmtSw, devs.fhMpo], racks: [devs.netFrame] });
    const lib = library(baseProj);

    const design = rackDesign({
      id: 'new-rack-design',
      name: 'New rack design',
      templateId: devs.netFrame.id,
      placements: [
        newPlacement('sw1', devs.mgmtSw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('sw2', devs.mgmtSw.id, 'SW2', { kind: 'rack', position: 2, face: 'front' }),
        newPlacement('pp1', devs.fhMpo.id, 'PP1', { kind: 'rack', position: 40, face: 'front' }),
      ],
    });
    const c1 = planCable(lib, design, [{ placementId: 'sw2', portRef: 'copper/1' }], [{ placementId: 'sw1', portRef: 'copper/1' }], 'cat6a', 'left');
    const c2 = planCable(lib, design, [{ placementId: 'sw2', portRef: 'copper/2' }], [{ placementId: 'sw2', portRef: 'copper/3' }], 'cat6a', 'left');
    const c3 = planCable(lib, design, [{ placementId: 'pp1', portRef: 'fc1/1' }], [{ placementId: 'pp1', portRef: 'fc1/2' }], 'mpo8-smf', 'left');
    design.cables.push({ id: 'c1', ...c1.runs[0]! }, { id: 'c2', ...c2.runs[0]! }, { id: 'c3', ...c3.runs[0]! });

    const designs: DesignLookup = (id) => (id === design.id ? design : undefined);
    const row = addRowAfter(newLayout('dc-1', 'New DC layout'));
    const layout = assignTiles(lib, designs, row.layout, [{ rowId: row.id!, tile: 0 }], design.id).layout;

    const staticTrace = traceTopology(lib, designs, layout, { assignmentId: layout.assignments[0]!.id });
    const staticSvg = renderToStaticMarkup(
      <TraceView
        lib={lib}
        designs={designs}
        layout={layout}
        trace={{ id: 't-static', name: 'Static', layoutId: layout.id, a: { assignmentId: layout.assignments[0]!.id }, ...staticTrace }}
      />,
    );
    expect(staticSvg.match(/<polyline/g)!.length).toBe(3 * 3);

    const exportedBlobs: Blob[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      if (obj instanceof Blob) exportedBlobs.push(obj);
      return 'blob:same-device-trace-export';
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const { doc, container } = await renderModule(
      async () => {
        const { LayoutModule } = await import('./layout-module');
        return <LayoutModule />;
      },
      {
        project: { ...baseProj, rackDesigns: [design], layouts: [layout] },
        tab: 'layout',
        selected: { layout: layout.id },
      },
    );

    clickButton(container, 'Tracing');
    const getZoomLabel = () =>
      container.queryAll((el) => el.tagName === 'BUTTON' && el.classList.contains('zoom-level'))[0]?.textContent.trim();
    while (getZoomLabel() !== '100%') {
      clickButton(container, '+');
    }

    const tile = container.queryAll(
      (el) => el.tagName.toLowerCase() === 'text' && el.textContent === 'C01-Row1-01',
    )[0]!;
    const planSvg = tile.closest('svg')!;
    act(() => {
      tile.dispatch('pointerdown', { button: 0, clientX: 10, clientY: 10 });
      planSvg.dispatch('pointerup', { button: 0, clientX: 10, clientY: 10 });
    });
    clickButton(container, 'Set A = C01-Row1-01');
    clickButton(container, '⌖ Trace');

    expect(container.textContent).toContain('3 links traced.');
    expect(container.textContent).toContain('C01-Row1-01 → all · 3 devices · 3 cables · 3 ports');
    expect(container.textContent).toContain('Cat6A patch');
    expect(container.textContent).toContain('MPO-8F to MPO-8F SMF patch');
    expect(
      container.queryAll(
        (el) => el.tagName.toLowerCase() === 'polyline' && (el.getAttribute('stroke') ?? '').startsWith('var(--lay-trace'),
      ),
    ).toHaveLength(3);

    clickButton(container, '☐ PP1');
    expect(container.textContent).toContain('16 picked');
    clickButton(container, '⌖ Trace');

    expect(container.textContent).toContain('1 links traced.');
    expect(container.textContent).toContain('C01-Row1-01 · PP1 · 16p → all · 1 devices · 1 cables · 1 ports');
    expect(container.textContent).not.toContain('0 cables · 0 ports');
    expect(container.textContent).toContain('MPO-8F to MPO-8F SMF patch');

    const pp1Polylines = container.queryAll(
      (el) => el.tagName.toLowerCase() === 'polyline' && (el.getAttribute('stroke') ?? '').startsWith('var(--lay-trace'),
    );
    expect(pp1Polylines).toHaveLength(1);
    const pts = (pp1Polylines[0]!.getAttribute('points') ?? '')
      .trim()
      .split(/\s+/)
      .map((pair) => pair.split(',').map(Number) as [number, number]);
    expect(pts).toHaveLength(4);
    expect(pts[1]![0]).toBeLessThan(pts[0]![0] - 20);
    expect(pts[2]![1] - pts[1]![1]).toBe(24);
    expect(container.textContent).toContain('1 × MPO-8F to MPO-8F SMF patch (8F, Type B) · 1 port');

    while (getZoomLabel() !== '100%') {
      clickButton(container, '+');
    }
    const hdr = container.queryAll(
      (el) => el.tagName.toLowerCase() === 'g' && el.style.cursor === 'pointer' && el.textContent.includes('C01-Row1-01'),
    )[0]!;
    act(() => {
      hdr.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 120, clientY: 40 });
      doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 1, clientX: -200, clientY: 40 });
      doc.defaultView.dispatch('pointerup', { button: 0, pointerId: 1, clientX: -200, clientY: 40 });
    });

    clickButton(container, 'Export SVG');
    expect(exportedBlobs).toHaveLength(1);
    const exportedXml = await exportedBlobs[0]!.text();
    expect(exportedXml).toContain('C01-Row1-01 · PP1 · 16p → all · 1 devices · 1 cables · 1 ports');
    expect(exportedXml).toContain('MPO-8F to MPO-8F SMF patch');
    const badgeRectTag = [...exportedXml.matchAll(/<rect\b([^>]*?)\/>/g)].find((m) => /\brx="7"/.test(m[1]!));
    expect(badgeRectTag).toBeDefined();
    const exportedBadgeX = Number(/\bx="([^"]+)"/.exec(badgeRectTag![1]!)?.[1]);
    expect(exportedBadgeX - 0.75).toBeGreaterThanOrEqual(TRACE_BOX_MIN_XY);
    expect(errSpy).not.toHaveBeenCalled();
  });

  it('renders SVG polylines per cable type, updates relabeled rack titles, and renders dual-receptacle trace totals', () => {
    const sw400 = device({
      id: 'sw-400',
      category: 'switch',
      ports: [portGroup({ id: 'qsfpdd', formFactor: 'QSFP-DD', count: 4, speedGbps: 400, lanes: 8 })],
    });
    const sw800 = device({
      id: 'sw-800',
      category: 'switch',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8, breakoutModes: ['2x400G'] })],
    });
    const fh = device({
      id: 'fh-mmc',
      category: 'patch-panel',
      ports: [
        portGroup({
          id: 'fm1',
          label: 'FM1',
          formFactor: 'MMC-16',
          count: 4,
          speedGbps: 0,
          lanes: 16,
          cableGender: 'male',
          passThrough: { rearId: 'rm1', rearLabel: 'RM1', rearCableGender: 'female' },
        }),
      ],
    });
    const frame = rackFrame({ id: 'net-42', units: 42 });
    const lib = library({ devices: [sw400, sw800, fh], racks: [frame] });

    const d1 = rackDesign({
      id: 'd1',
      name: 'd1',
      templateId: frame.id,
      placements: [
        { ...newPlacement('sw', sw400.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }), portSettings: { 'qsfpdd/1': { reach: 'DR4' } } },
        newPlacement('sw2', sw400.id, 'SW2', { kind: 'rack', position: 3, face: 'front' }),
        newPlacement('fh', fh.id, 'FH1', { kind: 'rack', position: 40, face: 'front' }),
      ],
      crossRack: [{ placementId: 'fh', portRef: 'rm1/1', connector: 1 }],
      cables: [
        { id: 'c1', from: [{ placementId: 'fh', portRef: 'fm1/1', connector: 1 }], to: [{ placementId: 'sw', portRef: 'qsfpdd/1', connector: 1 }], route: 'left', mediaId: 'mmc16-to-mpo8-smf', quantity: 1 },
        { id: 'c2', from: [{ placementId: 'sw', portRef: 'qsfpdd/2' }], to: [{ placementId: 'sw2', portRef: 'qsfpdd/2' }], route: 'left', mediaId: 'dac-400g-qsfpdd', quantity: 1 },
      ],
    });
    const d3 = rackDesign({
      id: 'd3',
      name: 'd3',
      templateId: frame.id,
      placements: [
        { ...newPlacement('sw', sw400.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }), portSettings: { 'qsfpdd/1': { reach: 'DR4' } } },
        newPlacement('fh', fh.id, 'FH1', { kind: 'rack', position: 40, face: 'front' }),
      ],
      crossRack: [{ placementId: 'fh', portRef: 'rm1/1', connector: 1 }],
      cables: [
        { id: 'c1', from: [{ placementId: 'fh', portRef: 'fm1/1', connector: 1 }], to: [{ placementId: 'sw', portRef: 'qsfpdd/1', connector: 1 }], route: 'left', mediaId: 'mmc16-to-mpo8-smf', quantity: 1 },
      ],
    });
    const designs: DesignLookup = (id) => (id === 'd1' ? d1 : id === 'd3' ? d3 : undefined);
    const layout = {
      id: 'l',
      assignments: [
        { id: 'r1', rowId: 'x', startTile: 0, designId: 'd1', label: 'R1' },
        { id: 'r3', rowId: 'x', startTile: 2, designId: 'd3', label: 'R3' },
      ],
      crossCables: [{ id: 'xc', mediaId: 'mmc-smf', from: [{ assignmentId: 'r1', placementId: 'fh', portRef: 'rm1/1', connector: 1 }], to: [{ assignmentId: 'r3', placementId: 'fh', portRef: 'rm1/1', connector: 1 }] }],
    } as unknown as DcLayout;

    const r = traceTopology(lib, designs, layout, { assignmentId: 'r1' });
    const trace: TopoTrace = { id: 't', name: 'R1 → all', layoutId: 'l', a: { assignmentId: 'r1' }, ...r };
    const d = traceDrawing(lib, designs, layout, trace);
    const svg = renderToStaticMarkup(<TraceView lib={lib} designs={designs} layout={layout} trace={trace} />);
    expect(svg.match(/<polyline/g)!.length).toBe(d.edges.length * 3);
    const dacEdge = d.edges.find((e) => e.mediaId === 'dac-400g-qsfpdd')!;
    expect(svg).toContain(`1 × ${dacEdge.media}`);

    const layoutWithoutTrunk = {
      ...layout,
      assignments: layout.assignments.map((a) => (a.id === 'r1' ? { ...a, label: 'Core-01' } : a)),
      crossCables: [],
    } as unknown as DcLayout;
    const svgAfterRelabel = renderToStaticMarkup(<TraceView lib={lib} designs={designs} layout={layoutWithoutTrunk} trace={trace} />);
    expect(svgAfterRelabel).toContain('Core-01 → all ·');
    expect(svgAfterRelabel).not.toContain('R1 → all ·');

    const spine = rackDesign({
      id: 'spine-rack',
      name: 'Spine Rack',
      templateId: frame.id,
      placements: [
        { ...newPlacement('sw1', sw800.id, 'SW1', { kind: 'rack', position: 40, face: 'front' }), groupSettings: { osfp: { mode: '2x400G', reach: '2xDR4' } } },
        { ...newPlacement('sw2', sw800.id, 'SW2', { kind: 'rack', position: 38, face: 'front' }), groupSettings: { osfp: { mode: '2x400G', reach: '2xDR4' } } },
      ],
    });
    const inRackPlan = planCable(
      lib,
      spine,
      [{ placementId: 'sw1', portRef: 'osfp/1', connector: 1 }, { placementId: 'sw1', portRef: 'osfp/1', connector: 2 }],
      [{ placementId: 'sw2', portRef: 'osfp/1', connector: 1 }, { placementId: 'sw2', portRef: 'osfp/1', connector: 2 }],
      'mpo8-smf',
      'left',
    );
    inRackPlan.runs.forEach((run, idx) => spine.cables.push({ id: `ir-${idx + 1}`, ...run }));
    spine.crossRack = toggleCrossRack(
      spine,
      [{ placementId: 'sw1', portRef: 'osfp/2', connector: 1 }, { placementId: 'sw1', portRef: 'osfp/2', connector: 2 }],
      lib,
    ).crossRack;

    const row = addRowAfter(newLayout('dc-spine', 'DC Spine'));
    const baseSpineLayout: DcLayout = {
      ...row.layout,
      assignments: [
        { id: 'r1', rowId: row.id!, startTile: 0, designId: 'spine-rack', label: 'Row1-01' },
        { id: 'r2', rowId: row.id!, startTile: 1, designId: 'spine-rack', label: 'Row1-02' },
      ],
    };
    const spineLookup: DesignLookup = (id) => (id === 'spine-rack' ? spine : undefined);
    const xPlan = planCrossCables(
      lib,
      spineLookup,
      baseSpineLayout,
      [{ assignmentId: 'r1', placementId: 'sw1', portRef: 'osfp/2', connector: 1 }, { assignmentId: 'r1', placementId: 'sw1', portRef: 'osfp/2', connector: 2 }],
      [{ assignmentId: 'r2', placementId: 'sw1', portRef: 'osfp/2', connector: 1 }, { assignmentId: 'r2', placementId: 'sw1', portRef: 'osfp/2', connector: 2 }],
      'mpo8-smf',
    );
    const spineLayout: DcLayout = {
      ...baseSpineLayout,
      crossCables: xPlan.cables.map((c, idx) => ({ id: `xc-${idx + 1}`, ...c })),
    };
    const full = traceTopology(lib, spineLookup, spineLayout, { assignmentId: 'r1' });
    const spineTrace: TopoTrace = { id: 'trace-spine', name: 'Row1-01 → all', layoutId: spineLayout.id, a: { assignmentId: 'r1' }, ...full };
    const dualSvg = renderToStaticMarkup(
      <TraceView lib={lib} designs={spineLookup} layout={spineLayout} trace={spineTrace} initialCollapsed={new Set()} />,
    );
    expect(dualSvg).toContain('Row1-01 → all · 4 devices · 6 cables · 6 ports');
    expect(dualSvg).toContain('2 × MPO-8F to MPO-8F SMF patch (8F, Type B) · 2 ports · cross-rack');
    expect(dualSvg).toContain('2 × MPO-8F to MPO-8F SMF patch (8F, Type B) · 2 ports<');
  });
});
