import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { planPointToClient } from '../../features/layout/plan-point';
import { TraceView } from '../../features/layout/trace-view';
import { useTraces } from '../../state/traces';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import type { RackDesign } from '../design/types';
import { assignTiles } from '../layout/assign';
import { newLayout } from '../layout/factory';
import { computeFloorPlan } from '../layout/floor-plan';
import { addRowAfter } from '../layout/insert';
import {
  bypassPassThrough,
  cableConnectorPairs,
  cableConnectorSpans,
  reconcileTrace,
  traceDrawing,
  tracePortKey,
  traceTopology,
  type TopoTrace,
} from '../layout/topo-trace';
import type { DcLayout } from '../layout/types';
import { Library } from '../library/library';
import { SHIPPED_CATALOG, emptyProjectWithTestDevices } from './catalog-fixture';
import { installFakeDom, restoreFakeDomGlobals } from './layout-pointer-test-dom';

let unmountActiveRoot: (() => Promise<void>) | undefined;
let resetAppStore: (() => void) | undefined;

afterEach(async () => {
  await unmountActiveRoot?.();
  unmountActiveRoot = undefined;
  resetAppStore?.();
  resetAppStore = undefined;
  useTraces.getState().clear();
  useTraces.getState().setHidePass(false);
  restoreFakeDomGlobals();
  vi.restoreAllMocks();
});

function buildYBreakoutFixture(mode: 'two-planes' | 'shared-switch', reversedComputeY = false) {
  const computeRack: RackDesign = {
    ...newDesign('d-compute', 'Compute Rack', 'network-48ru-600', 'CMP'),
    placements: [
      newPlacement('pp1', 'fiber-housing-2ru-288xmmc16', 'PP1', { kind: 'rack', position: 45, face: 'front' }),
      {
        ...newPlacement('srv1', 'gpu-tray-1ru-lc-4x800g', 'SRV1', { kind: 'rack', position: 10, face: 'front' }),
        groupSettings: { be: { mode: '1x800G', reach: 'DR4', opticId: 'osfp-800g-dr4' } },
      },
      {
        ...newPlacement('srv2', 'gpu-tray-1ru-lc-4x800g', 'SRV2', { kind: 'rack', position: 12, face: 'front' }),
        groupSettings: { be: { mode: '1x800G', reach: 'DR4', opticId: 'osfp-800g-dr4' } },
      },
    ],
    crossRack: [{ placementId: 'pp1', portRef: 'rt1/1' }],
    cables: [
      reversedComputeY
        ? {
            id: 'c-cmp-y',
            mediaId: 'mmc16-2xmpo8-y-smf',
            route: 'left',
            quantity: 1,
            from: [
              { placementId: 'srv1', portRef: 'be/1' },
              { placementId: 'srv2', portRef: 'be/1' },
            ],
            to: [{ placementId: 'pp1', portRef: 'ft1/1' }],
          }
        : {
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
  };

  const switchRack: RackDesign =
    mode === 'two-planes'
      ? {
          ...newDesign('d-switch', 'Switch Rack', 'network-48ru-600', 'SWR'),
          placements: [
            newPlacement('pp1', 'fiber-housing-2ru-288xmmc16', 'PP1', { kind: 'rack', position: 45, face: 'front' }),
            {
              ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 30, face: 'front' }),
              groupSettings: { osfp: { mode: '1x800G', reach: 'DR4', opticId: 'osfp-800g-dr4-ihs' } },
            },
            {
              ...newPlacement('sw2', 'switch-64x800g-osfp', 'SW2', { kind: 'rack', position: 32, face: 'front' }),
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
                { placementId: 'sw2', portRef: 'osfp/1' },
              ],
            },
          ],
        }
      : {
          ...newDesign('d-switch', 'Switch Rack', 'network-48ru-600', 'SWR'),
          placements: [
            newPlacement('pp1', 'fiber-housing-2ru-288xmmc16', 'PP1', { kind: 'rack', position: 45, face: 'front' }),
            {
              ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 30, face: 'front' }),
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
        };

  const project = { ...emptyProjectWithTestDevices(), rackDesigns: [computeRack, switchRack] };
  const lib = new Library(SHIPPED_CATALOG, project);
  const designs = (id: string) =>
    id === computeRack.id ? computeRack : id === switchRack.id ? switchRack : undefined;

  const rowAdded = addRowAfter(newLayout('lay-1', 'Main DC'));
  let layout = assignTiles(lib, designs, rowAdded.layout, [{ rowId: rowAdded.id!, tile: 0 }], computeRack.id).layout;
  layout = assignTiles(lib, designs, layout, [{ rowId: rowAdded.id!, tile: 1 }], switchRack.id).layout;
  const rCompute = layout.assignments[0]!.id;
  const rSwitch = layout.assignments[1]!.id;
  layout = {
    ...layout,
    assignments: layout.assignments.map((a, idx) => ({ ...a, label: idx === 0 ? 'R01-01' : 'R01-02' })),
    crossCables: [
      {
        id: 'xc-mmc',
        mediaId: 'mmc-smf',
        from: [{ assignmentId: rCompute, placementId: 'pp1', portRef: 'rt1/1' }],
        to: [{ assignmentId: rSwitch, placementId: 'pp1', portRef: 'rt1/1' }],
      },
    ],
  };
  project.layouts = [layout];
  return { lib, project, designs, layout, rCompute, rSwitch };
}

describe('DC Layout Topo tracing with multi-end breakout cables on pass-through patch panels', () => {
  it('Case 1 (two leaf planes): single-server trace follows only its own fiber slice to SW1 without leaking into SRV2 or SW2', () => {
    for (const reversed of [false, true]) {
      const { lib, designs, layout, rCompute, rSwitch } = buildYBreakoutFixture('two-planes', reversed);

      const srv1Trace = traceTopology(lib, designs, layout, {
        assignmentId: rCompute,
        ports: [{ placementId: 'srv1', portRef: 'be/1' }],
      });
      // Only 5 links: SRV1<->PP1(front), PP1(pass), PP1<->PP2(cross), PP2(pass), PP2(front)<->SW1.
      expect(srv1Trace.links).toHaveLength(5);
      expect(srv1Trace.links.some((l) => l.a.includes('#srv2#') || l.b.includes('#srv2#'))).toBe(false);
      expect(srv1Trace.links.some((l) => l.a.includes('#sw2#') || l.b.includes('#sw2#'))).toBe(false);

      const tSrv1: TopoTrace = {
        id: 't-srv1',
        name: 'R01-01 · SRV1 · 1p → all',
        layoutId: layout.id,
        a: { assignmentId: rCompute, ports: [{ placementId: 'srv1', portRef: 'be/1' }] },
        ...srv1Trace,
      };
      const fmtNode = (n: { rack: string; side?: 'a' | 'b'; label: string; column: number }) =>
        `${n.rack}:${n.side ? `${n.side.toUpperCase()} · ` : ''}${n.label}@${n.column}`;
      const fullDraw = traceDrawing(lib, designs, layout, tSrv1, new Set(), false);
      expect(fullDraw.nodes.map(fmtNode).sort()).toEqual([
        'R01-01:A · SRV1@0',
        'R01-01:PP1@0',
        'R01-02:PP1@1',
        'R01-02:SW1@1',
      ]);

      const hiddenDraw = traceDrawing(lib, designs, layout, tSrv1, new Set(), true);
      expect({
        devices: hiddenDraw.totalDevices,
        cables: hiddenDraw.totalCables,
        ports: hiddenDraw.totalPorts,
      }).toEqual({ devices: 2, cables: 1, ports: 1 });
      expect(hiddenDraw.nodes.map(fmtNode).sort()).toEqual([
        'R01-01:A · SRV1@0',
        'R01-02:SW1@1',
      ]);
      expect(hiddenDraw.edges).toHaveLength(1);
      expect(hiddenDraw.edges[0]).toMatchObject({ cables: 1, count: 1, kinds: ['cross'] });

      // Second server port traces exclusively to SW2 on fibers 9..16.
      const srv2Trace = traceTopology(lib, designs, layout, {
        assignmentId: rCompute,
        ports: [{ placementId: 'srv2', portRef: 'be/1' }],
      });
      expect(srv2Trace.links).toHaveLength(5);
      expect(srv2Trace.links.some((l) => l.a.includes('#srv1#') || l.b.includes('#srv1#'))).toBe(false);
      expect(srv2Trace.links.some((l) => l.a.includes('#sw1#') || l.b.includes('#sw1#'))).toBe(false);

      // SRV1 -> SRV2 across disjoint planes SW1 / SW2 has no path (never hairpins on local PP1).
      const srv1ToSrv2Disjoint = traceTopology(
        lib,
        designs,
        layout,
        { assignmentId: rCompute, ports: [{ placementId: 'srv1', portRef: 'be/1' }] },
        { assignmentId: rCompute, ports: [{ placementId: 'srv2', portRef: 'be/1' }] },
      );
      expect(srv1ToSrv2Disjoint.links).toEqual([]);

      // Whole-rack trace with `Hide pass-through` pairs SRV1<->SW1 and SRV2<->SW2 (2 links, not a 2x2 4-link mesh).
      const wholeRack = traceTopology(lib, designs, layout, { assignmentId: rCompute });
      const bypassedPairs = bypassPassThrough(lib, wholeRack.links, designs, layout)
        .map((l) => [l.a, l.b].sort().join(' <-> '))
        .sort();
      expect(bypassedPairs).toEqual([
        `${rCompute}#srv1#be/1 <-> ${rSwitch}#sw1#osfp/1`,
        `${rCompute}#srv2#be/1 <-> ${rSwitch}#sw2#osfp/1`,
      ]);
    }
  });

  it('Case 2 (shared leaf switch SW1): SRV1 -> SRV2 traverses through pass-through panels to SW1 and back in both Full and Hide pass-through views', async () => {
    const { lib, project, designs, layout, rCompute } = buildYBreakoutFixture('shared-switch');

    const srv1ToSrv2 = traceTopology(
      lib,
      designs,
      layout,
      { assignmentId: rCompute, ports: [{ placementId: 'srv1', portRef: 'be/1' }] },
      { assignmentId: rCompute, ports: [{ placementId: 'srv2', portRef: 'be/1' }] },
    );
    expect(srv1ToSrv2.links).toHaveLength(7);
    expect(srv1ToSrv2.links.some((l) => l.a.includes('#sw1#osfp/1') || l.b.includes('#sw1#osfp/1'))).toBe(true);
    expect(srv1ToSrv2.links.some((l) => l.a.includes('#sw1#osfp/2') || l.b.includes('#sw1#osfp/2'))).toBe(true);

    const traceObj: TopoTrace = {
      id: 't-case2',
      name: 'R01-01 · SRV1 · 1p → R01-01 · SRV2 · 1p',
      layoutId: layout.id,
      a: { assignmentId: rCompute, ports: [{ placementId: 'srv1', portRef: 'be/1' }] },
      b: { assignmentId: rCompute, ports: [{ placementId: 'srv2', portRef: 'be/1' }] },
      ...srv1ToSrv2,
    };

    const fmtNode = (n: { rack: string; side?: 'a' | 'b'; label: string; column: number }) =>
      `${n.rack}:${n.side ? `${n.side.toUpperCase()} · ` : ''}${n.label}@${n.column}`;
    const fullDraw = traceDrawing(lib, designs, layout, traceObj, new Set(), false);
    expect({
      devices: fullDraw.totalDevices,
      cables: fullDraw.totalCables,
      ports: fullDraw.totalPorts,
    }).toEqual({ devices: 5, cables: 3, ports: 5 });
    expect(fullDraw.nodes.map(fmtNode).sort()).toEqual([
      'R01-01:A · SRV1@0',
      'R01-01:B · SRV2@2',
      'R01-01:PP1@0',
      'R01-02:PP1@1',
      'R01-02:SW1@1',
    ]);

    const hiddenDraw = traceDrawing(lib, designs, layout, traceObj, new Set(), true);
    expect({
      devices: hiddenDraw.totalDevices,
      cables: hiddenDraw.totalCables,
      ports: hiddenDraw.totalPorts,
    }).toEqual({ devices: 3, cables: 2, ports: 2 });
    expect(hiddenDraw.nodes.map(fmtNode).sort()).toEqual([
      'R01-01:A · SRV1@0',
      'R01-01:B · SRV2@2',
      'R01-02:SW1@1',
    ]);

    // Cutting the cross-rack trunk drops the path cleanly instead of falling back to a local PP1 hairpin.
    const layoutCut: DcLayout = { ...layout, crossCables: [] };
    expect(reconcileTrace(lib, designs, layoutCut, traceObj)).toBeUndefined();
    const cutDraw = traceDrawing(lib, designs, layoutCut, traceObj, new Set(), false);
    expect(cutDraw.totalDevices).toBe(0);
    expect(cutDraw.nodes).toEqual([]);

    // End-to-end interactive UI flow through LayoutModule + TracePanel + Hide pass-through toggle.
    const { container } = installFakeDom();
    const { createRoot } = await import('react-dom/client');
    const { useAppStore } = await import('../../state/store');
    const { LayoutModule } = await import('../../features/layout/layout-module');

    resetAppStore = () => useAppStore.getState().setProject(emptyProjectWithTestDevices());
    useAppStore.getState().setProject(project);
    useAppStore.getState().setTab('layout');
    useAppStore.getState().select('layout', layout.id);

    const root = createRoot(container as unknown as Element);
    unmountActiveRoot = async () => {
      await act(async () => {
        root.unmount();
      });
      await new Promise((r) => setTimeout(r, 0));
    };

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      act(() => {
        root.render(<LayoutModule />);
      });

      const clickBtn = (label: string) => {
        const btn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === label)[0];
        expect(btn, `Expected button "${label}"`).toBeDefined();
        btn.dispatch('click');
      };

      act(() => {
        clickBtn('Tracing');
      });

      const c01 = layout.colos[0]!;
      const c01Plan = computeFloorPlan(c01);
      const rack0 = layout.assignments[0]!;
      const row0 = c01.rows.find((r) => r.id === rack0.rowId)!;
      const rowRect = c01Plan.rects.get(row0.id)!;
      const hitRect = container.queryAll((el) => el.getAttribute('data-row-hit') === row0.id)[0]!;
      expect(hitRect).toBeDefined();
      const svg = hitRect.closest('svg')!;
      const { clientX, clientY } = planPointToClient(
        svg as unknown as SVGSVGElement,
        rowRect.x + rowRect.widthMm / 2,
        rowRect.y + (rack0.startTile + 0.5) * row0.tileWidthMm,
      );
      act(() => {
        hitRect.dispatch('pointerdown', { button: 0, clientX, clientY });
      });
      act(() => {
        svg.dispatch('pointerup', { button: 0, clientX, clientY });
      });

      act(() => {
        clickBtn('Set A = R01-01');
      });
      act(() => {
        clickBtn('Set B = R01-01');
      });

      // Pick SRV1 port 1 (`be/1`) on Side A and SRV2 port 1 (`be/1`) on Side B via TracePanel port buttons (`1`).
      const srv1HeaderBtns = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('SRV1'));
      const srv2HeaderBtns = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('SRV2'));
      expect(srv1HeaderBtns.length).toBeGreaterThanOrEqual(2);
      expect(srv2HeaderBtns.length).toBeGreaterThanOrEqual(2);
      act(() => {
        srv1HeaderBtns[0]!.dispatch('click');
      });
      act(() => {
        srv2HeaderBtns[1]!.dispatch('click');
      });
      act(() => {
        clickBtn('⌖ Trace');
      });

      expect(container.textContent).toContain('7 links traced.');
      expect(container.textContent).toContain('SW1');
      expect(container.textContent).toContain('5 devices · 3 cables · 5 ports');

      act(() => {
        clickBtn('Hide pass-through');
      });
      expect(container.textContent).toContain('3 devices · 2 cables · 2 ports');
      expect(container.textContent).toContain('SW1');
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });

  it('preserves per-leg continuity across conversion trunks, asymmetric 16F->8F harnesses, 2-arg bypassPassThrough, and non-fiber octal breakouts', () => {
    const lib = new Library(SHIPPED_CATALOG, emptyProjectWithTestDevices());

    // 1. Every shipped cable's `cableConnectorSpans` matches `cableConnectorPairs` in both orientations.
    for (const c of SHIPPED_CATALOG.cableMedia) {
      const n = c.ends.a.count;
      const m = c.ends.b.count;
      expect(cableConnectorSpans(c, n, m, 'a').map((s) => [s.fromIndex, s.toIndex])).toEqual(
        cableConnectorPairs(c, n, m, 'a'),
      );
      expect(cableConnectorSpans(c, m, n, 'b').map((s) => [s.fromIndex, s.toIndex])).toEqual(
        cableConnectorPairs(c, m, n, 'b'),
      );
    }

    // 2. 2-arg `bypassPassThrough(lib, links)` with two Y-cables across a 16F trunk pairs s1<->sw1 and s2<->sw2 (no 2x2 mesh).
    const pk = (r: string, pl: string, pr: string) => tracePortKey({ assignmentId: r, placementId: pl, portRef: pr });
    const yChainLinks = [
      { a: pk('r1', 'fh', 'fm1/1'), b: pk('r1', 's1', 'p/1'), kind: 'cable' as const, mediaId: 'mmc16-2xmpo8-y-smf', cable: 'y1' },
      { a: pk('r1', 'fh', 'fm1/1'), b: pk('r1', 's2', 'p/1'), kind: 'cable' as const, mediaId: 'mmc16-2xmpo8-y-smf', cable: 'y1' },
      { a: pk('r1', 'fh', 'fm1/1'), b: pk('r1', 'fh', 'rm1/1'), kind: 'pass' as const },
      { a: pk('r1', 'fh', 'rm1/1'), b: pk('r2', 'fh', 'rm1/1'), kind: 'cross' as const, mediaId: 'mmc-smf', cable: 'xc' },
      { a: pk('r2', 'fh', 'rm1/1'), b: pk('r2', 'fh', 'fm1/1'), kind: 'pass' as const },
      { a: pk('r2', 'fh', 'fm1/1'), b: pk('r2', 'sw1', 'osfp/1'), kind: 'cable' as const, mediaId: 'mmc16-2xmpo8-y-smf', cable: 'y2' },
      { a: pk('r2', 'fh', 'fm1/1'), b: pk('r2', 'sw2', 'osfp/1'), kind: 'cable' as const, mediaId: 'mmc16-2xmpo8-y-smf', cable: 'y2' },
    ];
    expect(
      bypassPassThrough(lib, yChainLinks)
        .map((l) => [l.a, l.b].map((x) => x.split('#')[1]).sort().join('-'))
        .sort(),
    ).toEqual(['s1-sw1', 's2-sw2']);

    // 3. Asymmetric 16F->8F harness (`mmc16-to-mpo8-smf`, fibers 9..16 dark) across 16F trunk to Y-cable reaches SW1 only, not dark SW2.
    const { designs: baseDesigns, layout: baseLayout, rCompute, rSwitch } = buildYBreakoutFixture('two-planes');
    const cmpDesign = baseDesigns('d-compute')!;
    const asymCmpDesign: RackDesign = {
      ...cmpDesign,
      cables: [
        {
          id: 'c-asym',
          mediaId: 'mmc16-to-mpo8-smf',
          route: 'left',
          quantity: 1,
          from: [{ placementId: 'pp1', portRef: 'ft1/1' }],
          to: [{ placementId: 'srv1', portRef: 'be/1' }],
        },
      ],
    };
    const asymLookup = (id: string) => (id === asymCmpDesign.id ? asymCmpDesign : baseDesigns(id));
    const asymSrv1 = traceTopology(lib, asymLookup, baseLayout, {
      assignmentId: rCompute,
      ports: [{ placementId: 'srv1', portRef: 'be/1' }],
    });
    expect(asymSrv1.links.some((l) => l.a.includes('#sw1#') || l.b.includes('#sw1#'))).toBe(true);
    expect(asymSrv1.links.some((l) => l.a.includes('#sw2#') || l.b.includes('#sw2#'))).toBe(false);

    // Dark SW2 leg (fibers 9..16) stops at Compute Rack PP1 ft1/1 and disappears when pass-through panels are hidden.
    const darkSw2 = traceTopology(lib, asymLookup, baseLayout, {
      assignmentId: rSwitch,
      ports: [{ placementId: 'sw2', portRef: 'osfp/1' }],
    });
    expect(darkSw2.links.some((l) => l.a.includes('#srv1#') || l.b.includes('#srv1#'))).toBe(false);
    const darkSw2Trace: TopoTrace = {
      id: 't-dark',
      name: 'SW2 → all',
      layoutId: baseLayout.id,
      a: { assignmentId: rSwitch, ports: [{ placementId: 'sw2', portRef: 'osfp/1' }] },
      ...darkSw2,
    };
    const darkFullSvg = renderToStaticMarkup(
      <TraceView lib={lib} designs={asymLookup} layout={baseLayout} trace={darkSw2Trace} />,
    );
    expect(darkFullSvg).not.toContain('SRV1');
    const darkHiddenDraw = traceDrawing(lib, asymLookup, baseLayout, darkSw2Trace, new Set(), true);
    expect({
      devices: darkHiddenDraw.totalDevices,
      cables: darkHiddenDraw.totalCables,
      ports: darkHiddenDraw.totalPorts,
    }).toEqual({ devices: 0, cables: 0, ports: 0 });

    // 4. `mmc16-mpo8-160f-trunk-smf` (`10x MMC-16F -> 20x MPO-8F`): Y-cable on Compute Rack PP1 ft1/1 across 160F breakout
    // trunk to MPO-8 housing PP2 (`fc1/1`, `fc1/2` -> `rc1/1` SW1, `rc1/2` SW2 via MPO-8M->F patch) isolates SRV1->SW1 and SRV2->SW2.
    const mpo8M2FPatch = {
      ...SHIPPED_CATALOG.cableMedia.find((c) => c.id === 'mpo8-smf')!,
      id: 'mpo8-m2f-smf',
      name: 'MPO-8M to MPO-8F SMF patch',
      ends: {
        a: { count: 1, connector: 'MPO-8', gender: 'male' as const, fibers: 8 },
        b: { count: 1, connector: 'MPO-8', gender: 'female' as const, fibers: 8 },
      },
    };
    const btLib = new Library(SHIPPED_CATALOG, { ...emptyProjectWithTestDevices(), cableMedia: [mpo8M2FPatch] });
    const mpo8SwitchRack: RackDesign = {
      ...newDesign('d-sw-mpo8', 'MPO8 Switch Rack', 'network-48ru-600', 'SWM'),
      placements: [
        newPlacement('pp1', 'fiber-housing-2ru-144xmpo8', 'PP1', { kind: 'rack', position: 45, face: 'front' }),
        {
          ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 30, face: 'front' }),
          groupSettings: { osfp: { mode: '1x800G', reach: 'DR4', opticId: 'osfp-800g-dr4-ihs' } },
        },
        {
          ...newPlacement('sw2', 'switch-64x800g-osfp', 'SW2', { kind: 'rack', position: 32, face: 'front' }),
          groupSettings: { osfp: { mode: '1x800G', reach: 'DR4', opticId: 'osfp-800g-dr4-ihs' } },
        },
      ],
      crossRack: [1, 2].map((i) => ({ placementId: 'pp1', portRef: `fc1/${i}` })),
      cables: [
        {
          id: 'c-sw1',
          mediaId: mpo8M2FPatch.id,
          route: 'left',
          quantity: 1,
          from: [{ placementId: 'pp1', portRef: 'rc1/1' }],
          to: [{ placementId: 'sw1', portRef: 'osfp/1' }],
        },
        {
          id: 'c-sw2',
          mediaId: mpo8M2FPatch.id,
          route: 'left',
          quantity: 1,
          from: [{ placementId: 'pp1', portRef: 'rc1/2' }],
          to: [{ placementId: 'sw2', portRef: 'osfp/1' }],
        },
      ],
    };
    const breakoutTrunkLookup = (id: string) =>
      id === mpo8SwitchRack.id ? mpo8SwitchRack : baseDesigns(id);
    const breakoutTrunkLayout: DcLayout = {
      ...baseLayout,
      assignments: baseLayout.assignments.map((a, idx) =>
        idx === 1 ? { ...a, designId: mpo8SwitchRack.id } : a,
      ),
      crossCables: [
        {
          id: 'xc-160f',
          mediaId: 'mmc16-mpo8-160f-trunk-smf',
          from: [{ assignmentId: rCompute, placementId: 'pp1', portRef: 'rt1/1' }],
          to: [
            { assignmentId: rSwitch, placementId: 'pp1', portRef: 'fc1/1' },
            { assignmentId: rSwitch, placementId: 'pp1', portRef: 'fc1/2' },
          ],
        },
      ],
    };
    const btSrv1 = traceTopology(btLib, breakoutTrunkLookup, breakoutTrunkLayout, {
      assignmentId: rCompute,
      ports: [{ placementId: 'srv1', portRef: 'be/1' }],
    });
    expect(btSrv1.links.some((l) => l.a.includes('#sw1#') || l.b.includes('#sw1#'))).toBe(true);
    expect(btSrv1.links.some((l) => l.a.includes('#sw2#') || l.b.includes('#sw2#'))).toBe(false);
    expect(btSrv1.links.some((l) => l.a.includes('#srv2#') || l.b.includes('#srv2#'))).toBe(false);

    // 5. `mmc16-2x-to-mpo8-4x-shuffle-smf` (`2x MMC-16M -> 4x MPO-8F` 4F shuffle): tracing SRV1 (`b[0]`: 4F on ft1/1 [0..4)
    // and 4F on ft1/2 [0..4)) does not hairpin back into SRV2..SRV4 on the same housing face.
    const shuffleCmpRack: RackDesign = {
      ...cmpDesign,
      crossRack: [
        { placementId: 'pp1', portRef: 'rt1/1' },
        { placementId: 'pp1', portRef: 'rt1/2' },
      ],
      cables: [
        {
          id: 'c-shuf',
          mediaId: 'mmc16-2x-to-mpo8-4x-shuffle-smf',
          route: 'left',
          quantity: 1,
          from: [
            { placementId: 'pp1', portRef: 'ft1/1' },
            { placementId: 'pp1', portRef: 'ft1/2' },
          ],
          to: [
            { placementId: 'srv1', portRef: 'be/1' },
            { placementId: 'srv1', portRef: 'be/2' },
            { placementId: 'srv2', portRef: 'be/1' },
            { placementId: 'srv2', portRef: 'be/2' },
          ],
        },
      ],
    };
    const shufRes = traceTopology(
      lib,
      (id) => (id === shuffleCmpRack.id ? shuffleCmpRack : baseDesigns(id)),
      { ...baseLayout, crossCables: [] },
      { assignmentId: rCompute, ports: [{ placementId: 'srv1', portRef: 'be/1' }] },
    );
    expect(shufRes.links).toHaveLength(2);
    expect(shufRes.links.some((l) => l.a.includes('#srv2#') || l.b.includes('#srv2#'))).toBe(false);
    expect(shufRes.links.some((l) => l.a.includes('#be/2') || l.b.includes('#be/2'))).toBe(false);

    // 4. Non-fiber octal async console breakout (`async-octal-68pin-8xrj45`): SW1 console/1 does not hairpin at CR1 async/1 to SW2 console/1.
    const oobRack: RackDesign = {
      ...newDesign('d-oob', 'OOB Rack', 'network-48ru-600', 'OOB'),
      placements: [
        newPlacement('cr1', 'console-router-24async', 'CR1', { kind: 'rack', position: 40, face: 'front' }),
        newPlacement('sw1', 'switch-48x1g-mgmt', 'SW1', { kind: 'rack', position: 20, face: 'front' }),
        newPlacement('sw2', 'switch-48x1g-mgmt', 'SW2', { kind: 'rack', position: 22, face: 'front' }),
      ],
      cables: [
        {
          id: 'c-octal',
          mediaId: 'async-octal-68pin-8xrj45',
          route: 'left',
          quantity: 1,
          from: [{ placementId: 'cr1', portRef: 'async/1' }],
          to: [
            { placementId: 'sw1', portRef: 'console/1' },
            { placementId: 'sw2', portRef: 'console/1' },
          ],
        },
      ],
    };
    const rowOob = addRowAfter(newLayout('lay-oob', 'OOB DC'));
    const oobLayout = assignTiles(
      lib,
      () => oobRack,
      rowOob.layout,
      [{ rowId: rowOob.id!, tile: 0 }],
      oobRack.id,
    ).layout;
    const oobRackId = oobLayout.assignments[0]!.id;
    const sw1ConsoleTrace = traceTopology(lib, () => oobRack, oobLayout, {
      assignmentId: oobRackId,
      ports: [{ placementId: 'sw1', portRef: 'console/1' }],
    });
    expect(sw1ConsoleTrace.links).toHaveLength(1);
    expect(sw1ConsoleTrace.links[0]?.a.includes('#sw2#') || sw1ConsoleTrace.links[0]?.b.includes('#sw2#')).toBe(false);
    expect(
      traceTopology(
        lib,
        () => oobRack,
        oobLayout,
        { assignmentId: oobRackId, ports: [{ placementId: 'sw1', portRef: 'console/1' }] },
        { assignmentId: oobRackId, ports: [{ placementId: 'sw2', portRef: 'console/1' }] },
      ).links,
    ).toEqual([]);
  });
});
