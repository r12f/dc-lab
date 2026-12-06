import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { create } from 'zustand';
import { lineTotalW } from '../domain/bom/types';
import { newPlacement } from '../domain/design/placement';
import {
  crossCableEndOrientation,
  crossCablePowerByAssignment,
  crossCablePowerSplitByAssignment,
  crossEndKey,
  crossTraces,
  planCrossCables,
  pruneCrossCables,
  usedCrossEnds,
} from '../domain/layout/cross-cables';
import { computeFacilityLoads } from '../domain/layout/facility-load';
import { newLayout, withColo } from '../domain/layout/factory';
import { infraGroups } from '../domain/layout/infra';
import { addRowAfter } from '../domain/layout/insert';
import { buildDcBom, buildDcBomGroups, computeDcMetrics } from '../domain/layout/metrics';
import { traceTopology } from '../domain/layout/topo-trace';
import type { DcLayout } from '../domain/layout/types';
import type { CableMedia } from '../domain/optics/types';
import type { Project } from '../domain/project/types';
import { CrossCablingPanel } from '../features/layout/cross-cabling-panel';
import { rackSummary } from '../features/layout/rack-summary';
import { TilePanel } from '../features/layout/tile-panel';
import type { LayoutEditor } from '../features/layout/use-layout-editor';
import { createProjectSlice, type ProjectSlice } from '../state/project-slice';
import { useAppStore } from '../state/store';
import { useTraces } from '../state/traces';
import { device, library, portGroup, project, rackDesign, rackFrame } from '../test/builders';

const noopEditor = {} as unknown as LayoutEditor;

const makeStore = (initial: Project) => {
  const store = create<ProjectSlice>()((...a) => createProjectSlice(...a));
  store.getState().setProject(initial);
  return store;
};

afterEach(() => {
  useTraces.getState().clear();
});

describe('cross-rack cable media reconciliation, swapped ends, and store pruning', () => {
  it('prunes over-capacity cross-rack cables, reconciles saved traces, and frees ports when cable connector counts shrink', () => {
    const customHarness: CableMedia = {
      id: 'custom-lc-harness',
      name: 'Custom LC Harness',
      type: 'fiber-sm',
      fiberCount: 8,
      mapping: 'straight',
      color: '#60a5fa',
      ends: {
        a: { count: 4, connector: 'LC', fibers: 2 },
        b: { count: 4, connector: 'LC', fibers: 2 },
      },
    };
    const ocsDev = device({
      id: 'ocs-lc',
      category: 'ocs',
      ports: [portGroup({ id: 'lc', formFactor: 'LC', count: 8, speedGbps: 0, lanes: 2 })],
    });
    const frame = rackFrame({ id: 'net-42', units: 42 });
    const ocsRack = rackDesign({
      id: 'ocs-rack',
      name: 'OCS Rack',
      templateId: frame.id,
      abbr: 'OCS',
      placements: [newPlacement('ocs1', ocsDev.id, 'OCS1', { kind: 'rack', position: 1, face: 'front' })],
      crossRack: [1, 2, 3, 4].map((i) => ({ placementId: 'ocs1', portRef: `lc/${i}`, connector: 1 })),
    });
    const baseLayout: DcLayout = {
      ...withColo(newLayout('dc-ocs', 'OCS Hall'), {
        rows: [{ id: 'r1', name: 'Row1', tileCount: 8, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 100, frontFacing: 'east' }],
        aisles: [{ id: 'a1', kind: 'cold', widthMm: 1200 }],
        sequence: ['r1', 'a1'],
        trays: [{ id: 't1', kind: 'data', widthMm: 300, overId: 'a1' }],
      }),
      assignments: [
        { id: 'r1-01', rowId: 'r1', startTile: 0, designId: ocsRack.id, label: 'Row1-01' },
        { id: 'r1-02', rowId: 'r1', startTile: 1, designId: ocsRack.id, label: 'Row1-02' },
      ],
    };

    const initialProject = project({
      devices: [ocsDev],
      racks: [frame],
      cableMedia: [customHarness],
      rackDesigns: [ocsRack],
      layouts: [baseLayout],
    });
    const initLib = library(initialProject);
    const initDesigns = (id: string) => (id === ocsRack.id ? ocsRack : undefined);

    const endsA = [1, 2, 3].map((i) => ({ assignmentId: 'r1-01', placementId: 'ocs1', portRef: `lc/${i}`, connector: 1 }));
    const endsB = [1, 2, 3].map((i) => ({ assignmentId: 'r1-02', placementId: 'ocs1', portRef: `lc/${i}`, connector: 1 }));
    const planned = planCrossCables(initLib, initDesigns, baseLayout, endsA, endsB, customHarness.id);
    expect(planned.error).toBeUndefined();
    expect(planned.cables).toHaveLength(1);

    const wiredLayout: DcLayout = { ...baseLayout, crossCables: [{ id: 'xc-1', ...planned.cables[0]! }] };
    const store = makeStore({ ...initialProject, layouts: [wiredLayout] });
    const libBefore = library(store.getState().project);
    const layoutBefore = store.getState().project.layouts[0]!;
    const designs = (id: string) => store.getState().project.rackDesigns.find((d) => d.id === id);

    expect(layoutBefore.crossCables).toHaveLength(1);
    expect(buildDcBomGroups(libBefore, designs, layoutBefore).dc.crossRack).toMatchObject([{ itemTypeId: customHarness.id, qty: 1 }]);
    expect(usedCrossEnds(layoutBefore, designs, libBefore).size).toBe(6);

    const initialTrace = traceTopology(libBefore, designs, layoutBefore, { assignmentId: 'r1-01' });
    expect(initialTrace.links).toHaveLength(3);
    useTraces.getState().add({
      id: 'tr-1',
      name: 'Row1-01 → all',
      layoutId: layoutBefore.id,
      a: { assignmentId: 'r1-01' },
      start: initialTrace.start,
      links: initialTrace.links,
    });
    expect(useTraces.getState().traces).toHaveLength(1);

    const shrunkPatchCord: CableMedia = {
      ...customHarness,
      fiberCount: 2,
      ends: { a: { count: 1, connector: 'LC', fibers: 2 }, b: { count: 1, connector: 'LC', fibers: 2 } },
    };
    store.getState().upsert('cableMedia', shrunkPatchCord);

    const projectAfter = store.getState().project;
    const libAfter = library(projectAfter);
    const layoutAfter = projectAfter.layouts[0]!;
    const designsAfter = (id: string) => projectAfter.rackDesigns.find((d) => d.id === id);

    expect(layoutAfter.crossCables).toEqual([]);
    expect(useTraces.getState().traces).toEqual([]);
    expect(useTraces.getState().openId).toBeUndefined();

    expect(pruneCrossCables(designsAfter, wiredLayout, libAfter).crossCables).toEqual([]);
    expect(buildDcBomGroups(libAfter, designsAfter, wiredLayout).dc.crossRack).toEqual([]);
    expect(crossTraces(libAfter, designsAfter, wiredLayout)).toEqual([]);
    expect(traceTopology(libAfter, designsAfter, wiredLayout, { assignmentId: 'r1-01' }).links).toEqual([]);
    expect(usedCrossEnds(wiredLayout, designsAfter, libAfter).size).toBe(0);

    const panelBeforeHtml = renderToStaticMarkup(
      <CrossCablingPanel
        lib={libBefore}
        designs={designsAfter}
        layout={wiredLayout}
        sides={{ a: 'r1-01', b: 'r1-02' }}
        onSides={() => {}}
        onChange={() => {}}
      />,
    );
    expect(panelBeforeHtml).toContain('cross-port used');
    expect(panelBeforeHtml).toContain(' — cabled');

    const panelHtml = renderToStaticMarkup(
      <CrossCablingPanel
        lib={libAfter}
        designs={designsAfter}
        layout={wiredLayout}
        sides={{ a: 'r1-01', b: 'r1-02' }}
        onSides={() => {}}
        onChange={() => {}}
      />,
    );
    expect(panelHtml).not.toContain('cross-port used');
    expect(panelHtml).not.toContain(' — cabled');

    const replanned = planCrossCables(libAfter, designsAfter, layoutAfter, endsA, endsB, shrunkPatchCord.id);
    expect(replanned.error).toBeUndefined();
    expect(replanned.cables).toHaveLength(3);
  });

  it('retains asymmetric shrunk cables when reverse orientation fits endpoint counts, and prunes via store.update when neither fits', () => {
    const customBreakout: CableMedia = {
      id: 'custom-lc-breakout',
      name: 'Custom LC Breakout',
      type: 'fiber-sm',
      fiberCount: 8,
      mapping: 'straight',
      color: '#34d399',
      ends: { a: { count: 4, connector: 'LC', fibers: 2 }, b: { count: 4, connector: 'LC', fibers: 2 } },
    };
    const ocsDev = device({
      id: 'ocs-lc',
      category: 'ocs',
      ports: [portGroup({ id: 'lc', formFactor: 'LC', count: 8, speedGbps: 0, lanes: 2 })],
    });
    const frame = rackFrame({ id: 'net-42', units: 42 });
    const ocsRack = rackDesign({
      id: 'ocs-rack',
      name: 'OCS Rack',
      templateId: frame.id,
      abbr: 'OCS',
      placements: [newPlacement('ocs1', ocsDev.id, 'OCS1', { kind: 'rack', position: 1, face: 'front' })],
      crossRack: [1, 2, 3, 4].map((i) => ({ placementId: 'ocs1', portRef: `lc/${i}`, connector: 1 })),
    });
    const wiredLayout: DcLayout = {
      ...withColo(newLayout('dc-asym', 'Asym Hall'), {
        rows: [{ id: 'r1', name: 'Row1', tileCount: 6, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 100, frontFacing: 'east' }],
        sequence: ['r1'],
      }),
      assignments: [
        { id: 'r1-01', rowId: 'r1', startTile: 0, designId: ocsRack.id, label: 'Row1-01' },
        { id: 'r1-02', rowId: 'r1', startTile: 1, designId: ocsRack.id, label: 'Row1-02' },
      ],
      crossCables: [
        {
          id: 'xc-asym',
          mediaId: customBreakout.id,
          from: [{ assignmentId: 'r1-01', placementId: 'ocs1', portRef: 'lc/1', connector: 1 }],
          to: [1, 2, 3].map((i) => ({ assignmentId: 'r1-02', placementId: 'ocs1', portRef: `lc/${i}`, connector: 1 })),
        },
      ],
    };

    const store = makeStore(
      project({ devices: [ocsDev], racks: [frame], cableMedia: [customBreakout], rackDesigns: [ocsRack], layouts: [wiredLayout] }),
    );

    store.getState().update('cableMedia', customBreakout.id, (c) => ({
      ...c,
      ends: { ...c.ends, b: { ...c.ends.b, count: 1 } },
    }));
    const afterReverseFit = store.getState().project;
    const libRev = library(afterReverseFit);
    const designsRev = (id: string) => afterReverseFit.rackDesigns.find((d) => d.id === id);
    expect(afterReverseFit.layouts[0]!.crossCables).toHaveLength(1);
    expect(crossCableEndOrientation(libRev, designsRev, afterReverseFit.layouts[0]!, afterReverseFit.layouts[0]!.crossCables![0]!)).toEqual({
      fromSide: 'b',
      toSide: 'a',
    });

    store.getState().update('cableMedia', customBreakout.id, (c) => ({
      ...c,
      ends: { ...c.ends, a: { ...c.ends.a, count: 2 } },
    }));
    expect(store.getState().project.layouts[0]!.crossCables).toEqual([]);
  });

  it('keeps per-rack active cable power, busbar/PDU/CDU loads, and DC BOM watts aligned when asymmetric cable ends are swapped', () => {
    const customBreakoutAec: CableMedia = {
      id: 'custom-breakout-aec',
      name: 'Custom Breakout AEC',
      type: 'aec',
      mapping: 'straight',
      color: '#f59e0b',
      powerWPerEnd: 100,
      ends: { a: { count: 1, connector: 'OSFP' }, b: { count: 2, connector: 'OSFP' } },
    };
    const swDev = device({
      id: 'sw-osfp',
      category: 'switch',
      power: { typicalW: 1600, maxW: 2800 },
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const gpuTray = device({
      id: 'gpu-tray-lc',
      name: '1RU Liquid-Cooled GPU Compute Tray',
      category: 'server',
      power: { typicalW: 6200, maxW: 7400 },
      psus: { count: 2, inlet: 'Busbar', ratedW: 0 },
      ports: [portGroup({ id: 'be', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const powerShelf = device({
      id: 'ps-110',
      category: 'power-shelf',
      height: { units: 3 },
      power: { typicalW: 0, maxW: 0, capacityW: 109_800 },
    });
    const cduDev = device({
      id: 'cdu-110',
      category: 'cdu',
      cooling: { capacityKw: 110, pumpW: 2000 },
    });

    const netFrame = rackFrame({ id: 'net-42', units: 42 });
    const busbarFrame = rackFrame({ id: 'bb-48', units: 48, maxPowerW: 140_000 });
    const powerFrame = rackFrame({ id: 'power-48', kind: 'power', units: 48 });
    const cduFrame = rackFrame({ id: 'cdu-48', kind: 'cdu', units: 48 });

    const switchRack = rackDesign({
      id: 'switch-rack',
      name: 'Switch Rack',
      templateId: netFrame.id,
      abbr: 'SWR',
      placements: [newPlacement('sw1', swDev.id, 'SW1', { kind: 'rack', position: 20, face: 'front' })],
      crossRack: [
        { placementId: 'sw1', portRef: 'osfp/1' },
        { placementId: 'sw1', portRef: 'osfp/2' },
      ],
    });
    const busbarRack = rackDesign({
      id: 'busbar-rack',
      name: 'Busbar Rack',
      templateId: busbarFrame.id,
      abbr: 'BBR',
      placements: [newPlacement('gpu1', gpuTray.id, 'GPU1', { kind: 'rack', position: 1, face: 'front' })],
      crossRack: [
        { placementId: 'gpu1', portRef: 'be/1' },
        { placementId: 'gpu1', portRef: 'be/2' },
      ],
    });
    const powerSidecar = rackDesign({
      id: 'power-sidecar',
      name: 'Power Sidecar',
      templateId: powerFrame.id,
      abbr: 'PWR',
      placements: [newPlacement('ps1', powerShelf.id, 'PS1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const cduSidecar = rackDesign({
      id: 'cdu-sidecar',
      name: 'CDU Sidecar',
      templateId: cduFrame.id,
      abbr: 'CDU',
      placements: [newPlacement('cdu1', cduDev.id, 'CDU1', { kind: 'rack', position: 1, face: 'front' })],
    });

    const baseLayout: DcLayout = {
      ...withColo(newLayout('dc-aec', 'AEC Hall'), {
        rows: [
          { id: 'r1', name: 'Row1', tileCount: 8, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 100, frontFacing: 'west' },
          { id: 'r2', name: 'Row2', tileCount: 8, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 100, frontFacing: 'east' },
        ],
        aisles: [{ id: 'hot1', kind: 'hot', widthMm: 1200 }],
        sequence: ['r1', 'hot1', 'r2'],
        trays: [{ id: 't1', kind: 'data', widthMm: 300, overId: 'hot1' }],
        facilities: [
          { id: 'pdu-r1', kind: 'pdu', name: 'PDU-R1', x: 0, y: 0, widthMm: 600, depthMm: 600, capacityKw: 50, rowIds: ['r1'] },
          { id: 'pdu-r2', kind: 'pdu', name: 'PDU-R2', x: 1000, y: 0, widthMm: 600, depthMm: 600, capacityKw: 50, rowIds: ['r2'] },
        ],
      }),
      assignments: [
        { id: 'a-1port', rowId: 'r1', startTile: 0, designId: switchRack.id, label: 'Row1-01' },
        { id: 'a-2port', rowId: 'r2', startTile: 0, designId: switchRack.id, label: 'Row2-01' },
        { id: 'cdu-1', rowId: 'r1', startTile: 2, designId: cduSidecar.id, label: 'Row1-03', serves: ['a-1port'] },
        { id: 'cdu-2', rowId: 'r2', startTile: 2, designId: cduSidecar.id, label: 'Row2-03', serves: ['a-2port'] },
      ],
    };

    const initProject = project({
      devices: [swDev, gpuTray, powerShelf, cduDev],
      racks: [netFrame, busbarFrame, powerFrame, cduFrame],
      cableMedia: [customBreakoutAec],
      rackDesigns: [switchRack, busbarRack, powerSidecar, cduSidecar],
      layouts: [baseLayout],
    });
    const initLib = library(initProject);
    const initDesigns = (id: string) => initProject.rackDesigns.find((d) => d.id === id);

    const planned = planCrossCables(
      initLib,
      initDesigns,
      baseLayout,
      [{ assignmentId: 'a-1port', placementId: 'sw1', portRef: 'osfp/1' }],
      [
        { assignmentId: 'a-2port', placementId: 'sw1', portRef: 'osfp/1' },
        { assignmentId: 'a-2port', placementId: 'sw1', portRef: 'osfp/2' },
      ],
      customBreakoutAec.id,
    );
    expect(planned.error).toBeUndefined();
    expect(planned.cables).toHaveLength(1);

    const wiredLayout: DcLayout = { ...baseLayout, crossCables: [{ id: 'xc-aec', ...planned.cables[0]! }] };
    const store = makeStore({ ...initProject, layouts: [wiredLayout] });

    const assertPowerMatchesEnds = (expectedOrient: { fromSide: 'a' | 'b'; toSide: 'a' | 'b' }) => {
      const proj = store.getState().project;
      const lib = library(proj);
      const layout = proj.layouts[0]!;
      const designs = (id: string) => proj.rackDesigns.find((d) => d.id === id);

      expect(layout.crossCables).toHaveLength(1);
      expect(crossCableEndOrientation(lib, designs, layout, layout.crossCables![0]!)).toEqual(expectedOrient);

      const byAssign = crossCablePowerByAssignment(lib, designs, layout);
      expect(byAssign.get('a-1port')).toBe(100);
      expect(byAssign.get('a-2port')).toBe(200);

      const dcMetrics = computeDcMetrics(lib, designs, layout);
      expect(dcMetrics.warnings).toEqual([]);
      expect(dcMetrics.rows.find((r) => r.rowId === 'r1')?.typicalW).toBe(
        1700 + computeDcMetrics(lib, designs, { ...layout, assignments: [layout.assignments[2]!] }).typicalW,
      );
      expect(dcMetrics.rows.find((r) => r.rowId === 'r2')?.typicalW).toBe(
        1800 + computeDcMetrics(lib, designs, { ...layout, assignments: [layout.assignments[3]!] }).typicalW,
      );

      expect(rackSummary(lib, designs, layout.assignments[0]!, layout)).toContain('Power 1.70 kW typ / 2.90 kW max');
      expect(rackSummary(lib, designs, layout.assignments[1]!, layout)).toContain('Power 1.80 kW typ / 3.00 kW max');

      const tile1Html = renderToStaticMarkup(
        <TilePanel lib={lib} designs={designs} layout={layout} editor={noopEditor} selection={{ kind: 'assignment', ids: ['a-1port'] }} onSelect={() => {}} />,
      );
      const tile2Html = renderToStaticMarkup(
        <TilePanel lib={lib} designs={designs} layout={layout} editor={noopEditor} selection={{ kind: 'assignment', ids: ['a-2port'] }} onSelect={() => {}} />,
      );
      expect(tile1Html).toContain('1.70 kW');
      expect(tile2Html).toContain('1.80 kW');

      const facLoads = computeFacilityLoads(lib, designs, layout);
      const cduMaxKw = computeDcMetrics(lib, designs, { ...layout, assignments: [layout.assignments[2]!] }).maxW / 1000;
      expect(facLoads.rowDemandKw.get('r1')).toBeCloseTo(2.9 + cduMaxKw, 6);
      expect(facLoads.rowDemandKw.get('r2')).toBeCloseTo(3.0 + cduMaxKw, 6);

      const cduGroups = infraGroups(lib, designs, layout, 'cdu');
      expect(cduGroups.find((g) => g.infraIds.includes('cdu-1'))?.loadKw).toBeCloseTo(2.9, 6);
      expect(cduGroups.find((g) => g.infraIds.includes('cdu-2'))?.loadKw).toBeCloseTo(3.0, 6);

      const bom = buildDcBom(lib, designs, layout);
      expect(bom.reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(dcMetrics.typicalW);

      const trace = traceTopology(lib, designs, layout, { assignmentId: 'a-1port' });
      expect(trace.links).toHaveLength(2);
      expect(new Set(trace.links.map((l) => l.cable))).toEqual(new Set(['x/xc-aec']));
    };

    assertPowerMatchesEnds({ fromSide: 'a', toSide: 'b' });

    store.getState().upsert('cableMedia', {
      ...customBreakoutAec,
      ends: { a: { count: 2, connector: 'OSFP' }, b: { count: 1, connector: 'OSFP' } },
    });
    assertPowerMatchesEnds({ fromSide: 'b', toSide: 'a' });

    const projAfterSwap = store.getState().project;
    const libAfterSwap = library(projAfterSwap);
    const designsAfterSwap = (id: string) => projAfterSwap.rackDesigns.find((d) => d.id === id);
    const busbarLayout: DcLayout = {
      ...withColo(baseLayout, { facilities: [] }),
      assignments: [
        { id: 'bb-1port', rowId: 'r1', startTile: 0, designId: busbarRack.id, label: 'Row1-01' },
        { id: 'ac-2port', rowId: 'r2', startTile: 0, designId: switchRack.id, label: 'Row2-01' },
        { id: 'pwr-1', rowId: 'r1', startTile: 2, designId: powerSidecar.id, label: 'Row1-03', serves: ['bb-1port'] },
      ],
      crossCables: [
        {
          id: 'xc-bb',
          mediaId: customBreakoutAec.id,
          from: [{ assignmentId: 'bb-1port', placementId: 'gpu1', portRef: 'be/1' }],
          to: [
            { assignmentId: 'ac-2port', placementId: 'sw1', portRef: 'osfp/1' },
            { assignmentId: 'ac-2port', placementId: 'sw1', portRef: 'osfp/2' },
          ],
        },
      ],
    };
    const split = crossCablePowerSplitByAssignment(libAfterSwap, designsAfterSwap, busbarLayout);
    expect(split.get('bb-1port')).toEqual({ totalW: 100, busbarW: 100, cordW: 0 });
    expect(split.get('ac-2port')).toEqual({ totalW: 200, busbarW: 0, cordW: 200 });
    expect(
      usedCrossEnds(busbarLayout, designsAfterSwap, libAfterSwap).has(
        crossEndKey({ assignmentId: 'bb-1port', placementId: 'gpu1', portRef: 'be/1' }),
      ),
    ).toBe(true);
  });

  it('prunes stale crossCables in Zustand store when a crossRack port is unmarked on a rackDesign', () => {
    const sw = device({
      id: 'sw-400',
      category: 'switch',
      ports: [portGroup({ id: 'qsfpdd', formFactor: 'QSFP-DD', count: 4, speedGbps: 400, lanes: 8 })],
    });
    const frame = rackFrame({ id: 'net-42', units: 42 });
    const lib = library({ devices: [sw], racks: [frame] });
    const torRack = rackDesign({
      id: 'tor-rack',
      name: 'Tor Rack',
      templateId: frame.id,
      placements: [newPlacement('p-1', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' })],
      crossRack: [{ placementId: 'p-1', portRef: 'qsfpdd/1' }],
    });
    const leafRack = rackDesign({
      id: 'leaf-rack',
      name: 'Leaf Rack',
      templateId: frame.id,
      placements: [newPlacement('p-2', sw.id, 'SW2', { kind: 'rack', position: 3, face: 'front' })],
      crossRack: [{ placementId: 'p-2', portRef: 'qsfpdd/1' }],
    });
    const row = addRowAfter(newLayout('dc-1', 'DC 1'));
    const dcLayout: DcLayout = {
      ...row.layout,
      assignments: [
        { id: 'r', rowId: row.id!, startTile: 0, designId: 'tor-rack', label: 'Row1-01' },
        { id: 'r2', rowId: row.id!, startTile: 1, designId: 'leaf-rack', label: 'Row1-02' },
      ],
    };
    const lookup = (id: string) => (id === 'tor-rack' ? torRack : id === 'leaf-rack' ? leafRack : undefined);
    const plan = planCrossCables(
      lib,
      lookup,
      dcLayout,
      [{ assignmentId: 'r', placementId: 'p-1', portRef: 'qsfpdd/1' }],
      [{ assignmentId: 'r2', placementId: 'p-2', portRef: 'qsfpdd/1' }],
      'dac-400g-qsfpdd',
    );
    const wiredLayout: DcLayout = { ...dcLayout, crossCables: [{ id: 'xc-1', ...plan.cables[0]! }] };

    const prevProject = useAppStore.getState().project;
    try {
      useAppStore.getState().setProject(project({ devices: [sw], racks: [frame], rackDesigns: [torRack, leafRack], layouts: [wiredLayout] }));
      expect(useAppStore.getState().project.layouts[0]!.crossCables).toHaveLength(1);
      useAppStore.getState().update('rackDesigns', 'leaf-rack', (d) => ({
        ...d,
        crossRack: d.crossRack?.filter((e) => !(e.placementId === 'p-2' && e.portRef === 'qsfpdd/1')),
      }));
      expect(useAppStore.getState().project.layouts[0]!.crossCables).toEqual([]);
    } finally {
      useAppStore.getState().setProject(prevProject);
    }
  });
});
