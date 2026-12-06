import { act, Profiler } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { BUILTIN_CATALOG } from '../catalog';
import { assignTiles, duplicateRacks } from '../domain/layout/assign';
import { buildLayoutDerived } from '../domain/layout/derived';
import { computeFacilityLoads } from '../domain/layout/facility-load';
import { computeFloorPlan } from '../domain/layout/floor-plan';
import { buildAssignmentIndex, infraGroups, infraWarnings } from '../domain/layout/infra';
import { buildDcBomGroups, computeDcMetrics } from '../domain/layout/metrics';
import { moveAssignments, relabelAssignment } from '../domain/layout/move';
import { removeAssignments } from '../domain/layout/remove';
import type { DesignLookup } from '../domain/layout/tiles';
import type { Colo, DcLayout } from '../domain/layout/types';
import { Library } from '../domain/library/library';
import type { Project } from '../domain/project/types';
import { parseVirtual } from '../domain/topo/virtual';
import { LayoutModule } from '../features/layout/layout-module';
import { planPointToClient } from '../features/layout/plan-point';
import { RACK_DRAG_TYPE } from '../features/layout/rack-palette';
import { resolveTileFromPlanY, setRowRenderListener } from '../features/layout/row-drawing';
import { buildGeneratedLayoutCommit } from '../features/topo/generate-layout-dialog';
import { useTraces } from '../state/traces';
import type { FakeDomEvent, FakeElement, FakeNode } from '../test/dom';
import { loadExampleProject } from '../test/examples';
import { cleanup, click, clickButton, renderModule } from '../test/ui';

type CpuSnap = { user: number; system: number };
const threadCpu = (globalThis as { process?: { threadCpuUsage?: (prev?: CpuSnap) => CpuSnap } }).process?.threadCpuUsage;

function measureCpuMs(fn: () => void): number {
  const c0 = typeof threadCpu === 'function' ? threadCpu() : undefined;
  const w0 = performance.now();
  fn();
  const wallMs = performance.now() - w0;
  const cDiff = c0 && typeof threadCpu === 'function' ? threadCpu(c0) : undefined;
  return cDiff ? (cDiff.user + cDiff.system) / 1000 : wallMs;
}

const refBuf = new Int32Array(524_288);
for (let i = 0; i < refBuf.length; i += 1) refBuf[i] = (i * 2654435761) | 0;

function measureRefCpuMs(): number {
  return measureCpuMs(() => {
    let acc = 1;
    for (let i = 0; i < 1_000_000; i += 1) {
      acc = (Math.imul(acc, 1664525) + refBuf[(acc ^ (i * 17)) & 524_287]! + 1013904223) | 0;
    }
    if (acc === 42) expect(acc).toBe(42);
  });
}

function measureNormalizedCpuMs(fn: () => void): number {
  const rb = measureRefCpuMs();
  const cpuMs = measureCpuMs(fn);
  const ra = measureRefCpuMs();
  const throttle = Math.max(1, ((rb + ra) * 0.5) / 8.0);
  return cpuMs / throttle;
}

function makeRackDragTransfer(designId: string) {
  return {
    types: [RACK_DRAG_TYPE],
    dropEffect: 'none',
    getData: (type: string) => (type === RACK_DRAG_TYPE ? designId : ''),
  };
}

function dispatchExtraEvent(
  target: FakeElement,
  type: string,
  extra: Record<string, unknown>,
): FakeDomEvent & Record<string, unknown> {
  const chain: FakeNode[] = [];
  for (let cur: FakeNode | null = target; cur; cur = cur.parentNode) chain.push(cur);
  let stopped = false;
  const ev = {
    type,
    bubbles: true,
    cancelable: true,
    defaultPrevented: false,
    button: 0,
    buttons: type === 'pointerup' ? 0 : 1,
    detail: 1,
    pointerId: 1,
    clientX: 0,
    clientY: 0,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    target,
    srcElement: target,
    currentTarget: null as unknown,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      stopped = true;
    },
    ...extra,
  } as FakeDomEvent & Record<string, unknown>;
  ev.nativeEvent = ev;

  for (let i = chain.length - 1; i >= 0 && !stopped; i -= 1) {
    ev.currentTarget = chain[i]!;
    chain[i]!.invokeListeners(type, true, ev);
  }
  for (let i = 0; i < chain.length && !stopped; i += 1) {
    ev.currentTarget = chain[i]!;
    chain[i]!.invokeListeners(type, false, ev);
  }
  return ev;
}

function assertMetricsMatch(
  actual: ReturnType<typeof computeDcMetrics>,
  expected: ReturnType<typeof computeDcMetrics>,
): void {
  expect(actual.rackCount).toBe(expected.rackCount);
  expect(actual.typicalW).toBeCloseTo(expected.typicalW, 5);
  expect(actual.maxW).toBeCloseTo(expected.maxW, 5);
  expect(actual.weightKg).toBeCloseTo(expected.weightKg, 5);
  expect(actual.warnings).toEqual(expected.warnings);
  expect(actual.rows).toEqual(expected.rows);
  expect(actual.colos).toHaveLength(expected.colos.length);
  for (let i = 0; i < actual.colos.length; i++) {
    const ac = actual.colos[i]!;
    const ec = expected.colos[i]!;
    expect({ ...ac, weightKg: 0, typicalW: 0, maxW: 0 }).toEqual({ ...ec, weightKg: 0, typicalW: 0, maxW: 0 });
    expect(ac.typicalW).toBeCloseTo(ec.typicalW, 5);
    expect(ac.maxW).toBeCloseTo(ec.maxW, 5);
    expect(ac.weightKg).toBeCloseTo(ec.weightKg, 5);
  }
}

afterEach(() => {
  vi.useRealTimers();
  setRowRenderListener(undefined);
  cleanup();
  vi.restoreAllMocks();
  useTraces.getState().clear();
});

describe('Large DC Layout (512-SU, 20,992 racks, 567 rows) incremental updates, drop performance, and floor-plan interactions', () => {
  let lib: Library;
  let project512: Project;
  let designs: DesignLookup;
  let layout512: DcLayout;
  let c01: Colo;

  beforeAll(async () => {
    project512 = await loadExampleProject();
    lib = new Library(BUILTIN_CATALOG, project512);
    const byId = new Map(project512.rackDesigns.map((d) => [d.id, d]));
    designs = (id) => byId.get(id);

    const topo = project512.topologies[0]!;
    const virtual = parseVirtual(topo.source, topo.id);
    expect(virtual.problems).toEqual([]);

    const commit = buildGeneratedLayoutCommit({
      topo,
      virtual,
      lib,
      rackDesigns: project512.rackDesigns,
      existingLayouts: [],
      layoutName: virtual.name || topo.id,
    });
    layout512 = commit.layout;
    c01 = layout512.colos[0]!;

    expect(c01.name).toBe('C01');
    expect(c01.rows).toHaveLength(567);
    expect(c01.rows[0]!.tileCount).toBe(43);
    expect(layout512.assignments).toHaveLength(20_992);
  });

  it('incrementally updates derived row, colo, and DC figures with structural sharing across edits', () => {
    const initialDerived = buildLayoutDerived(lib, designs, layout512);
    assertMetricsMatch(initialDerived.metrics, computeDcMetrics(lib, designs, layout512));

    const refIndex0 = buildAssignmentIndex(layout512);
    const refPowerGroups = infraGroups(lib, designs, layout512, 'power', refIndex0);
    const refCduGroups = infraGroups(lib, designs, layout512, 'cdu', refIndex0);
    expect(initialDerived.infraTableRows).toHaveLength(refPowerGroups.length + refCduGroups.length);
    for (const g of refPowerGroups) {
      for (const id of g.infraIds) expect(initialDerived.powerGroupByInfraId.get(id)).toEqual(g);
    }
    for (const g of refCduGroups) {
      for (const id of g.infraIds) expect(initialDerived.cduGroupByInfraId.get(id)).toEqual(g);
    }
    expect(
      infraWarnings(lib, designs, layout512, refIndex0).every((w) => initialDerived.metrics.warnings.includes(w)),
    ).toBe(true);

    const row1 = c01.rows[0]!;
    const row2 = c01.rows[1]!;

    const added = assignTiles(lib, designs, layout512, [{ rowId: row1.id, tile: 0 }], 'nvl72-800g-compute-rack');
    expect(added.ids).toHaveLength(1);
    const newId = added.ids[0]!;

    const afterAdd = buildLayoutDerived(lib, designs, added.layout, initialDerived);
    expect([...afterAdd.recomputedRowIds]).toEqual([row1.id]);
    assertMetricsMatch(afterAdd.metrics, computeDcMetrics(lib, designs, added.layout));
    for (const r of c01.rows) {
      if (r.id === row1.id) {
        expect(afterAdd.rowsById.get(r.id)).not.toBe(initialDerived.rowsById.get(r.id));
      } else {
        expect(afterAdd.rowsById.get(r.id)).toBe(initialDerived.rowsById.get(r.id));
        expect(afterAdd.rowsById.get(r.id)!.metrics).toBe(initialDerived.rowsById.get(r.id)!.metrics);
        expect(afterAdd.index.byRow.get(r.id)).toBe(initialDerived.index.byRow.get(r.id));
      }
    }

    const movedSameRow = moveAssignments(lib, designs, added.layout, [newId], 0, 1);
    expect(movedSameRow.error).toBeUndefined();
    const afterIntraMove = buildLayoutDerived(lib, designs, movedSameRow.layout, afterAdd);
    expect([...afterIntraMove.recomputedRowIds]).toEqual([row1.id]);
    assertMetricsMatch(afterIntraMove.metrics, computeDcMetrics(lib, designs, movedSameRow.layout));

    const movedCrossRow = moveAssignments(lib, designs, movedSameRow.layout, [newId], 1, 0);
    expect(movedCrossRow.error).toBeUndefined();
    const afterCrossMove = buildLayoutDerived(lib, designs, movedCrossRow.layout, afterIntraMove);
    expect(new Set(afterCrossMove.recomputedRowIds)).toEqual(new Set([row1.id, row2.id]));
    assertMetricsMatch(afterCrossMove.metrics, computeDcMetrics(lib, designs, movedCrossRow.layout));

    const dup = duplicateRacks(lib, designs, movedCrossRow.layout, [newId]);
    const dupId = dup.ids[0]!;
    const afterDup = buildLayoutDerived(lib, designs, dup.layout, afterCrossMove);
    expect([...afterDup.recomputedRowIds]).toEqual([row2.id]);
    assertMetricsMatch(afterDup.metrics, computeDcMetrics(lib, designs, dup.layout));

    const peerInRow10 = dup.layout.assignments.find((a) => a.rowId === c01.rows[9]!.id)!;
    const collidedLayout: DcLayout = {
      ...dup.layout,
      assignments: dup.layout.assignments.map((a) => (a.id === dupId ? { ...a, label: peerInRow10.label } : a)),
    };
    const afterCollide = buildLayoutDerived(lib, designs, collidedLayout, afterDup);
    expect(new Set(afterCollide.recomputedRowIds)).toEqual(new Set([row2.id, c01.rows[9]!.id]));
    assertMetricsMatch(afterCollide.metrics, computeDcMetrics(lib, designs, collidedLayout));

    const resolvedLayout = relabelAssignment(collidedLayout, dupId, 'C01-R002-CUSTOM');
    const afterResolve = buildLayoutDerived(lib, designs, resolvedLayout, afterCollide);
    expect(new Set(afterResolve.recomputedRowIds)).toEqual(new Set([row2.id, c01.rows[9]!.id]));
    assertMetricsMatch(afterResolve.metrics, computeDcMetrics(lib, designs, resolvedLayout));

    const removedLayout = removeAssignments(resolvedLayout, [newId, dupId]);
    const afterRemove = buildLayoutDerived(lib, designs, removedLayout, afterResolve);
    expect([...afterRemove.recomputedRowIds]).toEqual([row2.id]);
    assertMetricsMatch(afterRemove.metrics, computeDcMetrics(lib, designs, removedLayout));
    const expectedFacilityLoads = computeFacilityLoads(lib, designs, removedLayout);
    expect(afterRemove.facilityLoads.rowDemandKw.size).toBe(expectedFacilityLoads.rowDemandKw.size);
    for (const [rid, kw] of expectedFacilityLoads.rowDemandKw) {
      expect(afterRemove.facilityLoads.rowDemandKw.get(rid)).toBeCloseTo(kw, 5);
    }

    const c02: Colo = {
      ...c01,
      id: 'colo-2',
      name: 'C02',
      x: c01.room.widthMm + 5000,
      rows: [{ ...row1, id: 'c2-r1', name: 'R001' }],
      aisles: [],
      trays: [],
      facilities: [],
      doors: [],
      sequence: ['c2-r1'],
    };
    const twoColoLayout: DcLayout = {
      ...layout512,
      colos: [c01, c02],
      assignments: [
        ...layout512.assignments,
        { id: 'c2-a1', rowId: 'c2-r1', startTile: 0, designId: 'nvl72-800g-compute-rack', label: 'C02-R001-01' },
      ],
    };
    const twoBase = buildLayoutDerived(lib, designs, twoColoLayout);
    const twoEdited = assignTiles(lib, designs, twoColoLayout, [{ rowId: row1.id, tile: 0 }], 'nvl72-800g-compute-rack');
    const twoAfter = buildLayoutDerived(lib, designs, twoEdited.layout, twoBase);
    expect([...twoAfter.recomputedColoIds]).toEqual([c01.id]);
    expect(twoAfter.colosById.get('colo-2')).toBe(twoBase.colosById.get('colo-2'));
    expect(twoAfter.metrics.colos[1]).toBe(twoBase.metrics.colos[1]);
    assertMetricsMatch(twoAfter.metrics, computeDcMetrics(lib, designs, twoEdited.layout));
    expect(buildDcBomGroups(lib, designs, twoEdited.layout).inRack.length).toBeGreaterThan(0);
  }, 15_000);

  it('keeps SVG element count bounded, opens C01 under 1s, and drops 10 racks under 100ms p50 while re-rendering only touched rows', async () => {
    const renderedRows: string[] = [];
    let commitCount = 0;
    setRowRenderListener((rowId) => {
      renderedRows.push(rowId);
    });

    const { container, getState } = await renderModule(
      <Profiler
        id="layout-perf"
        onRender={() => {
          commitCount += 1;
        }}
      >
        <LayoutModule />
      </Profiler>,
      {
        project: { ...project512, layouts: [layout512] },
        tab: 'layout',
        selected: { layout: layout512.id },
      },
    );
    const alertSpy = vi.fn();
    (globalThis as Record<string, unknown>).alert = alertSpy;

    const c01Sidebar = container.queryAll(
      (el) => el.classList.contains('sidebar-subitem') && el.textContent.includes('C01'),
    )[0]!;
    renderedRows.length = 0;
    const openMs = measureNormalizedCpuMs(() => {
      click(c01Sidebar);
    });
    expect(openMs).toBeLessThan(1000);
    expect(renderedRows).toHaveLength(567);

    expect(container.querySelector('.zoom-level')?.textContent).toBe('25%');

    const svg = container.queryAll((el) => el.tagName === 'svg' && el.classList.contains('drawing'))[0]!;
    expect(svg.queryAll(() => true).length).toBeLessThanOrEqual(20_000);
    expect(svg.queryAll((el) => el.getAttribute('data-row-hit') !== null)).toHaveLength(567);
    expect(
      svg.queryAll((el) => el.tagName === 'rect' && el.getAttribute('data-row-hit') === null && el.style.cursor === 'pointer'),
    ).toHaveLength(0);

    const plan = computeFloorPlan(c01);
    const r1 = c01.rows[0]!;
    const r2 = c01.rows[1]!;
    const r1Rect = plan.rects.get(r1.id)!;
    const r1Hit = svg.querySelector(`[data-row-hit="${r1.id}"]`)!;

    const dropOnRowTile = (hitEl: FakeElement, rowRect: typeof r1Rect, tileIdx: number, designId: string): number => {
      const { clientX, clientY } = planPointToClient(
        svg as unknown as SVGSVGElement,
        rowRect.x + rowRect.widthMm / 2,
        rowRect.y + (tileIdx + 0.5) * 600,
      );
      const dataTransfer = makeRackDragTransfer(designId);
      return measureCpuMs(() => {
        act(() => {
          const overEv = dispatchExtraEvent(hitEl, 'dragover', { clientX, clientY, dataTransfer });
          expect(overEv.defaultPrevented).toBe(true);
          dispatchExtraEvent(hitEl, 'drop', { clientX, clientY, dataTransfer });
        });
      });
    };

    renderedRows.length = 0;
    const firstDropMs = dropOnRowTile(r1Hit, r1Rect, 0, 'nvl72-800g-compute-rack');
    expect(renderedRows).toEqual([r1.id]);
    expect(getState().project.layouts[0]!.assignments).toHaveLength(20_993);

    renderedRows.length = 0;
    act(() => {
      getState().update('layouts', layout512.id, (l) => {
        const addedRack = l.assignments[l.assignments.length - 1]!;
        return moveAssignments(lib, designs, l, [addedRack.id], 0, 1).layout;
      });
    });
    expect(renderedRows).toEqual([r1.id]);

    renderedRows.length = 0;
    act(() => {
      getState().update('layouts', layout512.id, (l) => {
        const addedRack = l.assignments[l.assignments.length - 1]!;
        return moveAssignments(lib, designs, l, [addedRack.id], 1, 0).layout;
      });
    });
    expect(new Set(renderedRows)).toEqual(new Set([r1.id, r2.id]));

    const toolbar = container.querySelector('.canvas-toolbar')!;
    renderedRows.length = 0;
    clickButton(toolbar, 'Duplicate');
    expect(renderedRows).toEqual([r2.id]);
    expect(getState().project.layouts[0]!.assignments).toHaveLength(20_994);

    renderedRows.length = 0;
    clickButton(toolbar, 'Delete');
    expect(renderedRows).toEqual([r2.id]);
    expect(getState().project.layouts[0]!.assignments).toHaveLength(20_993);

    renderedRows.length = 0;
    act(() => {
      const lastId = getState().project.layouts[0]!.assignments.at(-1)!.id;
      getState().update('layouts', layout512.id, (l) => removeAssignments(l, [lastId]));
    });
    expect(renderedRows).toEqual([r2.id]);
    expect(getState().project.layouts[0]!.assignments).toHaveLength(20_992);

    const occupiedByRow = new Map<string, Set<number>>();
    for (const a of getState().project.layouts[0]!.assignments) {
      let set = occupiedByRow.get(a.rowId);
      if (!set) {
        set = new Set();
        occupiedByRow.set(a.rowId, set);
      }
      set.add(Math.floor(a.startTile));
    }
    const freeTargets: { rowId: string; tile: number }[] = [];
    for (const r of c01.rows) {
      const occ = occupiedByRow.get(r.id) ?? new Set<number>();
      for (let t = 0; t < r.tileCount; t++) {
        if (!occ.has(t)) {
          freeTargets.push({ rowId: r.id, tile: t });
          if (freeTargets.length >= 10) break;
        }
      }
      if (freeTargets.length >= 10) break;
    }
    expect(freeTargets).toHaveLength(10);

    const dropRb = measureRefCpuMs();
    const dropSamplesMs: number[] = [];
    for (const target of freeTargets) {
      renderedRows.length = 0;
      const hit = svg.querySelector(`[data-row-hit="${target.rowId}"]`)!;
      const rect = plan.rects.get(target.rowId)!;
      dropSamplesMs.push(dropOnRowTile(hit, rect, target.tile, 'nvl72-800g-compute-rack'));
      expect(renderedRows.length).toBeGreaterThanOrEqual(1);
      expect(renderedRows.length).toBeLessThanOrEqual(2);
    }
    const dropRa = measureRefCpuMs();
    const dropThrottle = Math.max(1, ((dropRb + dropRa) * 0.5) / 8.0);

    expect(firstDropMs).toBeGreaterThanOrEqual(0);
    expect(commitCount).toBeGreaterThan(10);
    expect(alertSpy).not.toHaveBeenCalled();
    expect(getState().project.layouts[0]!.assignments).toHaveLength(21_002);

    const sortedMs = [...dropSamplesMs].sort((a, b) => a - b);
    expect(sortedMs[Math.floor(sortedMs.length / 2)]! / dropThrottle).toBeLessThan(100);
  }, 15_000);

  it('preserves drop errors, multi-tile selection, hover tooltips, drag-move, and Cabling/Tracing picks at normal and fit zoom', async () => {
    const r1 = { ...c01.rows[0]!, tileCount: 10 };
    const r2 = { ...c01.rows[1]!, tileCount: 10 };
    const r3 = { ...c01.rows[2]!, tileCount: 10 };
    const smallColo: Colo = {
      ...c01,
      room: { widthMm: 16_000, depthMm: 10_000 },
      whitespace: { x: 1000, y: 1500, widthMm: 14_000, depthMm: 7000 },
      rows: [r1, r2, r3],
      aisles: c01.aisles.slice(0, 2),
      trays: c01.trays.slice(0, 2),
      facilities: [],
      doors: [],
      sequence: [r1.id, c01.aisles[0]!.id, r2.id, c01.aisles[1]!.id, r3.id],
    };
    const testLayout: DcLayout = {
      id: 'behav-layout',
      name: 'Behavior DC',
      colos: [smallColo],
      assignments: [
        { id: 'a1', rowId: r1.id, startTile: 2, designId: 'nvl72-800g-compute-rack', label: 'C01-R001-03' },
        { id: 'a2', rowId: r1.id, startTile: 4, designId: 'nvl72-800g-compute-rack', label: 'C01-R001-05' },
        { id: 'a3', rowId: r2.id, startTile: 2, designId: 'nvl72-800g-compute-rack', label: 'C01-R002-03' },
      ],
    };

    const { doc, container, getState } = await renderModule(<LayoutModule />, {
      project: { ...project512, layouts: [testLayout] },
      tab: 'layout',
      selected: { layout: testLayout.id },
    });
    doc.defaultView.setTimeout = (fn: () => void, ms?: number) => globalThis.setTimeout(fn, ms);
    doc.defaultView.clearTimeout = (id: ReturnType<typeof setTimeout>) => globalThis.clearTimeout(id);
    doc.defaultView.innerWidth = 1600;
    doc.defaultView.innerHeight = 1000;

    const alerts: string[] = [];
    (globalThis as Record<string, unknown>).alert = (msg: unknown) => {
      alerts.push(String(msg));
    };

    const c01Sub = container.queryAll((el) => el.classList.contains('sidebar-subitem') && el.textContent.includes('C01'))[0]!;
    click(c01Sub);
    const zoomResetBtn = container.querySelector('.zoom-level')!;
    click(zoomResetBtn);
    expect(zoomResetBtn.textContent).toBe('100%');

    const svg = container.queryAll((el) => el.tagName === 'svg' && el.classList.contains('drawing'))[0]!;
    const plan = computeFloorPlan(smallColo);
    const r1Rect = plan.rects.get(r1.id)!;
    const r2Rect = plan.rects.get(r2.id)!;
    const r3Rect = plan.rects.get(r3.id)!;

    expect(svg.queryAll((el) => el.getAttribute('data-rack-assignment') !== null)).toHaveLength(3);
    expect(svg.textContent).toContain('C01-R001-03');
    expect(svg.textContent).toContain('117.58 kW');
    expect(resolveTileFromPlanY(r1Rect, r1, r1Rect.y + 2.5 * r1.tileWidthMm)).toBe(2);

    const r1Hit = svg.querySelector(`[data-row-hit="${r1.id}"]`)!;
    const r2Hit = svg.querySelector(`[data-row-hit="${r2.id}"]`)!;
    const r3Hit = svg.querySelector(`[data-row-hit="${r3.id}"]`)!;
    const clientAt = (rect: typeof r1Rect, tile: number) =>
      planPointToClient(svg as unknown as SVGSVGElement, rect.x + rect.widthMm / 2, rect.y + (tile + 0.5) * r1.tileWidthMm);

    act(() => {
      dispatchExtraEvent(r1Hit, 'drop', { ...clientAt(r1Rect, 2), dataTransfer: makeRackDragTransfer('nvl72-800g-compute-rack') });
    });
    expect(alerts).toEqual(['0 racks assigned; skipped:\nR001 tile 3: taken by C01-R001-03']);
    expect(getState().project.layouts[0]!.assignments).toHaveLength(3);
    alerts.length = 0;

    act(() => {
      dispatchExtraEvent(r3Hit, 'drop', { ...clientAt(r3Rect, 6), dataTransfer: makeRackDragTransfer('nvl72-800g-compute-rack') });
    });
    expect(alerts).toEqual([]);
    expect(getState().project.layouts[0]!.assignments).toHaveLength(4);
    expect(getState().project.layouts[0]!.assignments.at(-1)).toMatchObject({
      rowId: r3.id,
      startTile: 6,
      designId: 'nvl72-800g-compute-rack',
    });

    act(() => {
      r2Hit.dispatch('click', clientAt(r2Rect, 0));
    });
    expect(container.textContent).toContain('R002 · tile 1');
    act(() => {
      r2Hit.dispatch('click', { ...clientAt(r2Rect, 1), shiftKey: true });
    });
    act(() => {
      r3Hit.dispatch('click', { ...clientAt(r3Rect, 0), ctrlKey: true });
    });
    expect(container.textContent).toContain('3 tiles selected · 3 free');

    const paletteItem = container.queryAll((el) => el.classList.contains('palette-item') && el.textContent.includes('GPU ·'))[0]!;
    click(paletteItem);
    clickButton(container, 'Assign 3 racks');
    expect(getState().project.layouts[0]!.assignments).toHaveLength(7);

    vi.useFakeTimers();
    const rackA1 = svg.querySelector('[data-rack-assignment="a1"]')!;
    act(() => {
      dispatchExtraEvent(rackA1, 'pointerover', { ...clientAt(r1Rect, 2), relatedTarget: null });
    });
    act(() => {
      vi.advanceTimersByTime(650);
    });
    const tipNormal = doc.body.queryAll((el) => el.classList.contains('tooltip'))[0];
    expect(tipNormal?.textContent).toContain('C01-R001-03');
    expect(tipNormal?.textContent).toContain('117.58 kW');
    act(() => {
      dispatchExtraEvent(rackA1, 'pointerout', { ...clientAt(r1Rect, 0), relatedTarget: null });
    });
    expect(doc.body.queryAll((el) => el.classList.contains('tooltip'))).toHaveLength(0);
    vi.useRealTimers();

    const rackA2 = svg.querySelector('[data-rack-assignment="a2"]')!;
    const rackA3 = svg.querySelector('[data-rack-assignment="a3"]')!;
    act(() => {
      rackA1.dispatch('pointerdown', { button: 0, ...clientAt(r1Rect, 2) });
      svg.dispatch('pointerup', { button: 0, ...clientAt(r1Rect, 2) });
    });
    act(() => {
      rackA2.dispatch('pointerdown', { button: 0, ctrlKey: true, ...clientAt(r1Rect, 4) });
      svg.dispatch('pointerup', { button: 0, ctrlKey: true, ...clientAt(r1Rect, 4) });
    });
    act(() => {
      rackA3.dispatch('pointerdown', { button: 0, shiftKey: true, ...clientAt(r2Rect, 2) });
      svg.dispatch('pointerup', { button: 0, shiftKey: true, ...clientAt(r2Rect, 2) });
    });
    expect(container.textContent).toContain('3 racks selected');

    click(svg.queryAll((el) => el.tagName === 'rect')[0]!);
    const pStart = clientAt(r1Rect, 2);
    const pCollide = clientAt(r1Rect, 4);
    const pDest = clientAt(r1Rect, 7);
    act(() => {
      svg.querySelector('[data-rack-assignment="a1"]')!.dispatch('pointerdown', { button: 0, ...pStart });
    });
    act(() => {
      svg.dispatch('pointermove', { buttons: 1, ...pCollide });
    });
    expect(svg.textContent).toContain('Cannot move here');
    act(() => {
      svg.dispatch('pointermove', { buttons: 1, ...pDest });
    });
    act(() => {
      svg.dispatch('pointerup', { button: 0, ...pDest });
    });
    expect(getState().project.layouts[0]!.assignments.find((a) => a.id === 'a1')?.startTile).toBe(7);

    const zoomOutBtn = container.querySelector('button[aria-label="Zoom out"]')!;
    while (zoomResetBtn.textContent !== '25%') {
      click(zoomOutBtn);
    }
    click(svg.queryAll((el) => el.tagName === 'rect')[0]!);
    expect(svg.queryAll((el) => el.getAttribute('data-rack-assignment') !== null)).toHaveLength(0);

    vi.useFakeTimers();
    act(() => {
      r1Hit.dispatch('pointermove', clientAt(r1Rect, 7));
    });
    act(() => {
      vi.advanceTimersByTime(650);
    });
    expect(doc.body.queryAll((el) => el.classList.contains('tooltip'))[0]?.textContent).toContain('C01-R001-08');
    act(() => {
      dispatchExtraEvent(r1Hit, 'pointerout', { ...clientAt(r1Rect, 0), relatedTarget: null });
    });
    expect(doc.body.queryAll((el) => el.classList.contains('tooltip'))).toHaveLength(0);
    vi.useRealTimers();

    act(() => {
      r1Hit.dispatch('pointerdown', { button: 0, ...clientAt(r1Rect, 7) });
      svg.dispatch('pointerup', { button: 0, ...clientAt(r1Rect, 7) });
    });
    act(() => {
      r1Hit.dispatch('pointerdown', { button: 0, ctrlKey: true, ...clientAt(r1Rect, 4) });
      svg.dispatch('pointerup', { button: 0, ctrlKey: true, ...clientAt(r1Rect, 4) });
    });
    expect(container.textContent).toContain('2 racks selected');

    click(svg.queryAll((el) => el.tagName === 'rect')[0]!);
    act(() => {
      r1Hit.dispatch('pointerdown', { button: 0, ...clientAt(r1Rect, 7) });
    });
    act(() => {
      svg.dispatch('pointermove', { buttons: 1, ...clientAt(r1Rect, 8) });
    });
    act(() => {
      svg.dispatch('pointerup', { button: 0, ...clientAt(r1Rect, 8) });
    });
    expect(getState().project.layouts[0]!.assignments.find((a) => a.id === 'a1')?.startTile).toBe(8);

    clickButton(container, 'Cabling');
    act(() => {
      r1Hit.dispatch('pointerdown', { button: 0, ...clientAt(r1Rect, 8) });
      svg.dispatch('pointerup', { button: 0, ...clientAt(r1Rect, 8) });
    });
    clickButton(container, 'Set A = C01-R001-09');
    act(() => {
      r2Hit.dispatch('pointerdown', { button: 0, ...clientAt(r2Rect, 2) });
      svg.dispatch('pointerup', { button: 0, ...clientAt(r2Rect, 2) });
    });
    clickButton(container, 'Set B = C01-R002-03');
    expect(svg.queryAll((el) => el.tagName === 'text' && el.textContent === 'A')).toHaveLength(1);
    expect(svg.queryAll((el) => el.tagName === 'text' && el.textContent === 'B')).toHaveLength(1);

    clickButton(container, 'Tracing');
    act(() => {
      r1Hit.dispatch('pointerdown', { button: 0, ...clientAt(r1Rect, 8) });
      svg.dispatch('pointerup', { button: 0, ...clientAt(r1Rect, 8) });
    });
    clickButton(container, 'Set A = C01-R001-09');
    expect(svg.queryAll((el) => el.tagName === 'text' && el.textContent === 'A')).toHaveLength(1);
  });
});
