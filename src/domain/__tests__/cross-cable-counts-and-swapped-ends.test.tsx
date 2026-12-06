import { renderToStaticMarkup } from 'react-dom/server';
import { create } from 'zustand';
import { afterEach, describe, expect, it } from 'vitest';
import { CrossCablingPanel } from '../../features/layout/cross-cabling-panel';
import { rackSummary } from '../../features/layout/rack-summary';
import { TilePanel } from '../../features/layout/tile-panel';
import type { LayoutEditor } from '../../features/layout/use-layout-editor';
import { createProjectSlice, type ProjectSlice } from '../../state/project-slice';
import { useTraces } from '../../state/traces';
import { lineTotalW } from '../bom/types';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import type { RackDesign } from '../design/types';
import {
  cableFibers,
  crossCableEndOrientation,
  crossCablePowerByAssignment,
  crossCablePowerSplitByAssignment,
  crossEndKey,
  crossTraces,
  planCrossCables,
  pruneCrossCables,
  usedCrossEnds,
} from '../layout/cross-cables';
import { computeFacilityLoads } from '../layout/facility-load';
import { newLayout, withColo } from '../layout/factory';
import { infraGroups } from '../layout/infra';
import { buildDcBom, buildDcBomGroups, computeDcMetrics } from '../layout/metrics';
import { traceTopology } from '../layout/topo-trace';
import type { DcLayout } from '../layout/types';
import { Library } from '../library/library';
import type { CableMedia } from '../optics/types';
import { type Project } from '../project/types';
import { SHIPPED_CATALOG, emptyProjectWithTestDevices, CATALOG_DEVICE_FIXTURES } from './catalog-fixture';

const noopEditor = {
  addRow: () => undefined,
  addAisle: () => undefined,
  addCrossAisle: () => undefined,
  addTray: () => undefined,
  addFloating: () => undefined,
  moveFloatingTray: () => {},
  addFacility: () => undefined,
  updateElement: () => {},
  updateElements: () => {},
  duplicate: () => [],
  removeElement: () => {},
  removeElements: () => {},
  reorder: () => {},
  setSequence: () => {},
  moveTray: () => {},
  moveFacility: () => {},
  assign: () => undefined,
  assignTiles: () => ({ layout: newLayout('x', 'X'), ids: [], skipped: [] }),
  duplicateRacks: () => ({ layout: newLayout('x', 'X'), ids: [], skipped: [] }),
  unassign: () => {},
  unassignAll: () => {},
  moveRacks: () => undefined,
  changeDesign: () => ({ changed: 0, skipped: [] }),
  relabel: () => {},
  setServes: () => {},
  setRoom: () => {},
  setColoRoomById: () => {},
  setWhitespace: () => {},
  rename: () => {},
  addColo: () => undefined,
  duplicateColos: () => [],
  removeColos: () => {},
  moveColo: () => {},
  moveColos: () => {},
  renameColo: () => {},
  renameColoById: () => {},
  setColoPowerBudget: () => {},
  setColoPowerBudgetById: () => {},
  setColosPowerBudget: () => {},
  setColoPosition: () => {},
  setFacilityLinks: () => {},
  rotateView: () => {},
  addDoor: () => undefined,
  moveDoor: () => {},
  setCrossCables: () => {},
  pickBomItem: () => {},
  setSiAdjustable: () => {},
  undo: () => {},
  redo: () => {},
} satisfies LayoutEditor;

const makeStore = (initial?: Project) => {
  const store = create<ProjectSlice>()((...a) => createProjectSlice(...a));
  if (initial) store.getState().setProject(initial);
  return store;
};

const makeLib = (project: Project) =>
  new Library(
    SHIPPED_CATALOG,
    project,
    project.hiddenBuiltins,
    project.builtinProperties,
    project.builtinProfiles,
  );

describe('cross-rack cable connector-count bounds and swapped asymmetric cable ends', () => {
  afterEach(() => {
    useTraces.getState().clear();
  });

  it('prunes over-capacity cross-rack cables, reconciles saved traces, and frees ports when cable connector counts shrink below wired endpoints', () => {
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

    const ocsRack: RackDesign = {
      ...newDesign('ocs-rack', 'OCS Rack', 'network-42ru-600', 'OCS'),
      placements: [
        newPlacement('ocs1', 'ocs-64x64', 'OCS1', { kind: 'rack', position: 1, face: 'front' }),
      ],
      crossRack: [1, 2, 3, 4].map((i) => ({ placementId: 'ocs1', portRef: `lc/${i}`, connector: 1 })),
    };

    const baseLayout: DcLayout = {
      ...withColo(newLayout('dc-ocs', 'OCS Hall'), {
        rows: [
          { id: 'r1', name: 'Row1', tileCount: 8, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 100, frontFacing: 'east' },
        ],
        aisles: [{ id: 'a1', kind: 'cold', widthMm: 1200 }],
        sequence: ['r1', 'a1'],
        trays: [{ id: 't1', kind: 'data', widthMm: 300, overId: 'a1' }],
      }),
      assignments: [
        { id: 'r1-01', rowId: 'r1', startTile: 0, designId: ocsRack.id, label: 'Row1-01' },
        { id: 'r1-02', rowId: 'r1', startTile: 1, designId: ocsRack.id, label: 'Row1-02' },
      ],
    };

    const initialProject: Project = {
      ...emptyProjectWithTestDevices(),
      cableMedia: [customHarness],
      rackDesigns: [ocsRack],
      layouts: [baseLayout],
    };
    const initLib = makeLib(initialProject);
    const initDesigns = (id: string) => (id === ocsRack.id ? ocsRack : undefined);

    const endsA = [1, 2, 3].map((i) => ({ assignmentId: 'r1-01', placementId: 'ocs1', portRef: `lc/${i}`, connector: 1 }));
    const endsB = [1, 2, 3].map((i) => ({ assignmentId: 'r1-02', placementId: 'ocs1', portRef: `lc/${i}`, connector: 1 }));
    const planned = planCrossCables(initLib, initDesigns, baseLayout, endsA, endsB, customHarness.id);
    expect(planned.error).toBeUndefined();
    expect(planned.cables).toHaveLength(1);

    const wiredLayout: DcLayout = {
      ...baseLayout,
      crossCables: [{ id: 'xc-1', ...planned.cables[0]! }],
    };

    const store = makeStore({ ...initialProject, layouts: [wiredLayout] });
    const libBefore = makeLib(store.getState().project);
    const layoutBefore = store.getState().project.layouts[0]!;
    const designs = (id: string) => store.getState().project.rackDesigns.find((d) => d.id === id);

    expect(layoutBefore.crossCables).toHaveLength(1);
    expect(buildDcBomGroups(libBefore, designs, layoutBefore).dc.crossRack).toMatchObject([
      { itemTypeId: customHarness.id, qty: 1 },
    ]);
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

    // Shrink Custom LC Harness from 4x LC -> 4x LC (8F) down to 1x LC -> 1x LC (2F)
    const shrunkPatchCord: CableMedia = {
      ...customHarness,
      fiberCount: 2,
      ends: {
        a: { count: 1, connector: 'LC', fibers: 2 },
        b: { count: 1, connector: 'LC', fibers: 2 },
      },
    };
    store.getState().upsert('cableMedia', shrunkPatchCord);

    const projectAfter = store.getState().project;
    const libAfter = makeLib(projectAfter);
    const layoutAfter = projectAfter.layouts[0]!;
    const designsAfter = (id: string) => projectAfter.rackDesigns.find((d) => d.id === id);

    // Store reconciliation pruned the over-capacity 3-port run and reconciled the open trace
    expect(layoutAfter.crossCables).toEqual([]);
    expect(useTraces.getState().traces).toEqual([]);
    expect(useTraces.getState().openId).toBeUndefined();

    // Pure read helpers also prune raw un-reconciled layouts when given the updated library
    expect(pruneCrossCables(designsAfter, wiredLayout, libAfter).crossCables).toEqual([]);
    expect(buildDcBomGroups(libAfter, designsAfter, wiredLayout).dc.crossRack).toEqual([]);
    expect(crossTraces(libAfter, designsAfter, wiredLayout)).toEqual([]);
    expect(traceTopology(libAfter, designsAfter, wiredLayout, { assignmentId: 'r1-01' }).links).toEqual([]);
    expect(usedCrossEnds(wiredLayout, designsAfter, libAfter).size).toBe(0);

    // Cabling panel marks the 6 ports as used/cabled before shrinking, then frees all 6 after shrinking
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

  it('retains asymmetric shrunk cables when reverse orientation fits endpoint counts, and prunes via store.update when neither orientation fits', () => {
    const customBreakout: CableMedia = {
      id: 'custom-lc-breakout',
      name: 'Custom LC Breakout',
      type: 'fiber-sm',
      fiberCount: 8,
      mapping: 'straight',
      color: '#34d399',
      ends: {
        a: { count: 4, connector: 'LC', fibers: 2 },
        b: { count: 4, connector: 'LC', fibers: 2 },
      },
    };
    const ocsRack: RackDesign = {
      ...newDesign('ocs-rack', 'OCS Rack', 'network-42ru-600', 'OCS'),
      placements: [
        newPlacement('ocs1', 'ocs-64x64', 'OCS1', { kind: 'rack', position: 1, face: 'front' }),
      ],
      crossRack: [1, 2, 3, 4].map((i) => ({ placementId: 'ocs1', portRef: `lc/${i}`, connector: 1 })),
    };
    const wiredLayout: DcLayout = {
      ...withColo(newLayout('dc-asym', 'Asym Hall'), {
        rows: [
          { id: 'r1', name: 'Row1', tileCount: 6, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 100, frontFacing: 'east' },
        ],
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

    const store = makeStore({
      ...emptyProjectWithTestDevices(),
      cableMedia: [customBreakout],
      rackDesigns: [ocsRack],
      layouts: [wiredLayout],
    });

    // Shrinking B end to 1 while A end stays 4 keeps the 1 -> 3 run valid in reverse (B -> A) orientation
    store.getState().update('cableMedia', customBreakout.id, (c) => ({
      ...c,
      ends: { ...c.ends, b: { ...c.ends.b, count: 1 } },
    }));
    const afterReverseFit = store.getState().project;
    const libRev = makeLib(afterReverseFit);
    const designsRev = (id: string) => afterReverseFit.rackDesigns.find((d) => d.id === id);
    expect(afterReverseFit.layouts[0]!.crossCables).toHaveLength(1);
    expect(
      crossCableEndOrientation(libRev, designsRev, afterReverseFit.layouts[0]!, afterReverseFit.layouts[0]!.crossCables![0]!),
    ).toEqual({ fromSide: 'b', toSide: 'a' });

    // Shrinking A end to 2 (so 2x LC -> 1x LC) cannot fit 3 endpoints on Row1-02 in either orientation -> pruned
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
      ends: {
        a: { count: 1, connector: 'OSFP' },
        b: { count: 2, connector: 'OSFP' },
      },
    };

    const switchRack: RackDesign = {
      ...newDesign('switch-rack', 'Switch Rack', 'network-42ru-600', 'SWR'),
      placements: [
        newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 20, face: 'front' }),
      ],
      crossRack: [
        { placementId: 'sw1', portRef: 'osfp/1' },
        { placementId: 'sw1', portRef: 'osfp/2' },
      ],
    };

    const busbarRack: RackDesign = {
      ...newDesign('busbar-rack', 'Busbar Rack', 'mgx-48ru-pdu-sidepods', 'BBR'),
      placements: [
        newPlacement('gpu1', 'gpu-tray-1ru-lc-4x800g', 'GPU1', { kind: 'rack', position: 1, face: 'front' }),
      ],
      crossRack: [
        { placementId: 'gpu1', portRef: 'be/1' },
        { placementId: 'gpu1', portRef: 'be/2' },
      ],
    };

    const powerSidecar: RackDesign = {
      ...newDesign('power-sidecar', 'Power Sidecar', 'power-rack-48ru', 'PWR'),
      placements: [
        newPlacement('ps1', 'power-shelf-mgx-110kw', 'PS1', { kind: 'rack', position: 1, face: 'front' }),
      ],
    };

    const cduSidecar: RackDesign = {
      ...newDesign('cdu-sidecar', 'CDU Sidecar', 'cdu-rack-sidecar', 'CDU'),
      placements: [
        newPlacement('cdu1', 'cdu-in-row-sidecar-110kw', 'CDU1', { kind: 'rack', position: 1, face: 'front' }),
      ],
    };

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

    const initProject: Project = {
      ...emptyProjectWithTestDevices(),
      cableMedia: [customBreakoutAec],
      rackDesigns: [switchRack, busbarRack, powerSidecar, cduSidecar],
      layouts: [baseLayout],
    };
    const initLib = makeLib(initProject);
    const initDesigns = (id: string) => initProject.rackDesigns.find((d) => d.id === id);

    // Plan 1 port on Row1-01 and 2 ports on Row2-01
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

    const wiredLayout: DcLayout = {
      ...baseLayout,
      crossCables: [{ id: 'xc-aec', ...planned.cables[0]! }],
    };

    const store = makeStore({ ...initProject, layouts: [wiredLayout] });

    const assertPowerMatchesEnds = (expectedOrient: { fromSide: 'a' | 'b'; toSide: 'a' | 'b' }) => {
      const proj = store.getState().project;
      const lib = makeLib(proj);
      const layout = proj.layouts[0]!;
      const designs = (id: string) => proj.rackDesigns.find((d) => d.id === id);

      expect(layout.crossCables).toHaveLength(1);
      expect(crossCableEndOrientation(lib, designs, layout, layout.crossCables![0]!)).toEqual(expectedOrient);

      // 64x800G OSFP Switch has typicalW = 1600 W, maxW = 2800 W:
      // Row1-01 (1 port) = +100 W -> 1.70 kW typ / 2.90 kW max
      // Row2-01 (2 ports) = +200 W -> 1.80 kW typ / 3.00 kW max
      const byAssign = crossCablePowerByAssignment(lib, designs, layout);
      expect(byAssign.get('a-1port')).toBe(100);
      expect(byAssign.get('a-2port')).toBe(200);

      const dcMetrics = computeDcMetrics(lib, designs, layout);
      expect(dcMetrics.warnings).toEqual([]);
      expect(dcMetrics.rows.find((r) => r.rowId === 'r1')?.typicalW).toBe(1700 + computeDcMetrics(lib, designs, { ...layout, assignments: [layout.assignments[2]!] }).typicalW);
      expect(dcMetrics.rows.find((r) => r.rowId === 'r2')?.typicalW).toBe(1800 + computeDcMetrics(lib, designs, { ...layout, assignments: [layout.assignments[3]!] }).typicalW);

      expect(rackSummary(lib, designs, layout.assignments[0]!, layout)).toContain('Power 1.70 kW typ / 2.90 kW max');
      expect(rackSummary(lib, designs, layout.assignments[1]!, layout)).toContain('Power 1.80 kW typ / 3.00 kW max');

      const tile1Html = renderToStaticMarkup(
        <TilePanel
          lib={lib}
          designs={designs}
          layout={layout}
          editor={noopEditor}
          selection={{ kind: 'assignment', ids: ['a-1port'] }}
          onSelect={() => {}}
        />,
      );
      const tile2Html = renderToStaticMarkup(
        <TilePanel
          lib={lib}
          designs={designs}
          layout={layout}
          editor={noopEditor}
          selection={{ kind: 'assignment', ids: ['a-2port'] }}
          onSelect={() => {}}
        />,
      );
      expect(tile1Html).toContain('1.70 kW');
      expect(tile2Html).toContain('1.80 kW');

      // PDU row demand and CDU sidecar loads reflect 2.90 kW max on Row1-01 and 3.00 kW max on Row2-01
      const facLoads = computeFacilityLoads(lib, designs, layout);
      const cduMaxKw = (computeDcMetrics(lib, designs, { ...layout, assignments: [layout.assignments[2]!] }).maxW) / 1000;
      expect(facLoads.rowDemandKw.get('r1')).toBeCloseTo(2.9 + cduMaxKw, 6);
      expect(facLoads.rowDemandKw.get('r2')).toBeCloseTo(3.0 + cduMaxKw, 6);

      const cduGroups = infraGroups(lib, designs, layout, 'cdu');
      expect(cduGroups.find((g) => g.infraIds.includes('cdu-1'))?.loadKw).toBeCloseTo(2.9, 6);
      expect(cduGroups.find((g) => g.infraIds.includes('cdu-2'))?.loadKw).toBeCloseTo(3.0, 6);

      // DC BOM total watts matches computeDcMetrics.typicalW
      const bom = buildDcBom(lib, designs, layout);
      expect(bom.reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(dcMetrics.typicalW);

      // Tracing still connects Row1-01 to both ports on Row2-01 over 1 cross-rack cable
      const trace = traceTopology(lib, designs, layout, { assignmentId: 'a-1port' });
      expect(trace.links).toHaveLength(2);
      expect(new Set(trace.links.map((l) => l.cable))).toEqual(new Set(['x/xc-aec']));
    };

    // Before swap: A = 1x OSFP, B = 2x OSFP
    assertPowerMatchesEnds({ fromSide: 'a', toSide: 'b' });

    // Swap A end and B end on Custom Breakout AEC: A = 2x OSFP, B = 1x OSFP
    store.getState().upsert('cableMedia', {
      ...customBreakoutAec,
      ends: {
        a: { count: 2, connector: 'OSFP' },
        b: { count: 1, connector: 'OSFP' },
      },
    });
    assertPowerMatchesEnds({ fromSide: 'b', toSide: 'a' });

    // Also verify DC busbar power split (`busbarW` vs `cordW`) and Power Sidecar load on a swapped breakout cable
    const projAfterSwap = store.getState().project;
    const libAfterSwap = makeLib(projAfterSwap);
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
    expect(usedCrossEnds(busbarLayout, designsAfterSwap, libAfterSwap).has(crossEndKey({ assignmentId: 'bb-1port', placementId: 'gpu1', portRef: 'be/1' }))).toBe(true);
  });

  it('keeps port-attached breakout cable deductions and cableFibers invariant when asymmetric cable ends are swapped', () => {
    const speedBreakoutAec: CableMedia = {
      id: 'aec-800g-2x400g-custom',
      name: '800G to 2x400G OSFP Breakout AEC',
      type: 'aec',
      mapping: 'straight',
      color: '#ec4899',
      speedGbps: 800,
      powerWPerEnd: 50,
      ends: {
        a: { count: 1, connector: 'OSFP' },
        b: { count: 2, connector: 'OSFP' },
      },
    };

    const sw800Rack: RackDesign = {
      ...newDesign('sw-800', 'SW 800G Rack', 'network-42ru-600', 'S800'),
      placements: [
        {
          ...newPlacement('sw', 'switch-64x800g-osfp', 'SW', { kind: 'rack', position: 10, face: 'front' }),
          portSettings: {
            'osfp/1': { reach: 'AEC', cableId: speedBreakoutAec.id },
            'osfp/2': { reach: 'AEC', cableId: speedBreakoutAec.id },
          },
        },
      ],
      crossRack: [{ placementId: 'sw', portRef: 'osfp/1' }],
    };

    const leaf400Device = {
      ...structuredClone(CATALOG_DEVICE_FIXTURES.find((d) => d.id === 'switch-64x800g-osfp')!),
      id: 'switch-4x400g-osfp-custom',
      name: '4x400G OSFP Leaf Switch',
      ports: [
        {
          id: 'osfp',
          label: 'OSFP',
          role: 'data' as const,
          formFactor: 'OSFP',
          count: 4,
          speedGbps: 400,
          lanes: 4,
          face: 'front' as const,
          rows: 1,
          breakoutModes: [],
        },
      ],
      breakoutProfiles: [],
    };

    const leafRack: RackDesign = {
      ...newDesign('leaf-400', 'Leaf 400G Rack', 'network-42ru-600', 'L400'),
      placements: [
        {
          ...newPlacement('lf', leaf400Device.id, 'LF', { kind: 'rack', position: 10, face: 'front' }),
          groupSettings: { osfp: { reach: 'AEC', cableId: speedBreakoutAec.id } },
        },
      ],
      crossRack: [
        { placementId: 'lf', portRef: 'osfp/1' },
        { placementId: 'lf', portRef: 'osfp/2' },
      ],
    };

    const layout: DcLayout = {
      ...withColo(newLayout('dc-deduct', 'Deduct Hall'), {
        rows: [
          { id: 'r1', name: 'Row1', tileCount: 6, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 100, frontFacing: 'east' },
        ],
        sequence: ['r1'],
      }),
      assignments: [
        { id: 'a-800', rowId: 'r1', startTile: 0, designId: sw800Rack.id, label: 'Row1-01' },
        { id: 'a-400', rowId: 'r1', startTile: 1, designId: leafRack.id, label: 'Row1-02' },
      ],
      crossCables: [
        {
          id: 'xc-brk',
          mediaId: speedBreakoutAec.id,
          from: [{ assignmentId: 'a-800', placementId: 'sw', portRef: 'osfp/1' }],
          to: [
            { assignmentId: 'a-400', placementId: 'lf', portRef: 'osfp/1' },
            { assignmentId: 'a-400', placementId: 'lf', portRef: 'osfp/2' },
          ],
        },
      ],
    };

    const forwardProject: Project = {
      ...emptyProjectWithTestDevices(),
      devices: [...CATALOG_DEVICE_FIXTURES, leaf400Device],
      cableMedia: [speedBreakoutAec],
      rackDesigns: [sw800Rack, leafRack],
      layouts: [layout],
    };
    const swappedProject: Project = {
      ...forwardProject,
      cableMedia: [
        {
          ...speedBreakoutAec,
          ends: {
            a: { count: 2, connector: 'OSFP' },
            b: { count: 1, connector: 'OSFP' },
          },
        },
      ],
    };

    for (const proj of [forwardProject, swappedProject]) {
      const lib = makeLib(proj);
      const designs = (id: string) => proj.rackDesigns.find((d) => d.id === id);
      const dcM = computeDcMetrics(lib, designs, layout);
      const bom = buildDcBom(lib, designs, layout);
      // 1600W + 1600W switches + 1 unwired port-attached cable (3 plugs * 50W = 150W) + 1 cross-rack cable (150W) = 3500W
      expect(dcM.typicalW).toBe(3500);
      expect(bom.reduce((sum, l) => sum + lineTotalW(l), 0)).toBe(3500);
      expect(bom.find((l) => l.key === `portcable:${speedBreakoutAec.id}`)?.qty).toBe(1);
      expect(bom.find((l) => l.key.startsWith(`xcable:${speedBreakoutAec.id}@`))?.qty).toBe(1);
      expect(crossCablePowerByAssignment(lib, designs, layout).size).toBe(0);
    }

    // Asymmetric fiber cables without explicit `fiberCount` report identical connected fibers in both end orders
    const asymFiberForward: CableMedia = {
      id: 'asym-fiber',
      name: 'Asym Harness',
      type: 'fiber-sm',
      mapping: 'straight',
      color: '#38bdf8',
      ends: {
        a: { count: 1, connector: 'MMC-16', fibers: 16, gender: 'male' },
        b: { count: 1, connector: 'MPO-8', fibers: 8, gender: 'female' },
      },
    };
    const asymFiberSwapped: CableMedia = {
      ...asymFiberForward,
      ends: {
        a: asymFiberForward.ends.b,
        b: asymFiberForward.ends.a,
      },
    };
    const defaultFiberBreakout: CableMedia = {
      id: 'default-fiber-brk',
      name: 'Default LC Breakout',
      type: 'fiber-sm',
      mapping: 'straight',
      color: '#38bdf8',
      ends: {
        a: { count: 4, connector: 'LC' },
        b: { count: 1, connector: 'MPO-12', fibers: 8, gender: 'female' },
      },
    };
    expect(cableFibers(asymFiberForward)).toBe(8);
    expect(cableFibers(asymFiberSwapped)).toBe(8);
    expect(cableFibers(defaultFiberBreakout)).toBe(8);
    expect(cableFibers(speedBreakoutAec)).toBe(0);
  });
});
