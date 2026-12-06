import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { toggleCrossRack } from '../design/cross-rack';
import type { RackDesign } from '../design/types';
import { newLayout, withColo } from '../layout/factory';
import { addAisleAfter, addRowAfter, addTrayOver } from '../layout/insert';
import { assignTiles } from '../layout/assign';
import { computeFloorPlan, floorWarnings, trayRect, trayRunsEastWest } from '../layout/floor-plan';
import {
  clipStart,
  crossCableWarnings,
  crossPairLengths,
  crossTraces,
  estimateRackPairLengthM,
  hasRackPairTrayRoute,
  planCrossCables,
} from '../layout/cross-cables';
import { buildDcBom, computeDcMetrics } from '../layout/metrics';
import { bomToCsv } from '../bom/csv';
import type { DcLayout } from '../layout/types';
import { CrossTraces } from '../../features/layout/cross-traces';
import { CrossCablingPanel } from '../../features/layout/cross-cabling-panel';
import { DcSummaryPanel } from '../../features/layout/dc-summary-panel';
import { LayoutCanvas } from '../../features/layout/layout-canvas';
import type { LayoutEditor } from '../../features/layout/use-layout-editor';
import { ViewRotationContext } from '../../features/layout/view-context';
import { paint } from '../../theme/paint';

const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());

const noopLayoutEditor = {} as unknown as LayoutEditor;

function buildSwitchRack(): RackDesign {
  const d = newDesign('switch-rack', 'Switch Rack', 'network-42ru-600', 'SW');
  d.placements.push({
    ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
    groupSettings: { osfp: { reach: 'AOC' } },
  });
  d.crossRack = toggleCrossRack(
    d,
    [
      { placementId: 'sw1', portRef: 'osfp/1' },
      { placementId: 'sw1', portRef: 'osfp/2' },
    ],
    lib,
  ).crossRack;
  return d;
}

/** Builds the exact multi-pod hall from the issue repro (Pod 1: Row 1 + Cold aisle + Tray + Row 2; Cross aisle + Tray; Pod 2: Row 3). */
function buildPodHall(coldAisleWidthMm: number, tileCount = 3): {
  design: RackDesign;
  designs: (id: string) => RackDesign | undefined;
  layout: DcLayout;
  podAisleId: string;
  podTrayId: string;
  crossAisleId: string;
  crossTrayId: string;
  row2RackId: string;
  row3RackId: string;
} {
  const design = buildSwitchRack();
  const designs = (id: string) => (id === design.id ? design : undefined);

  let l: DcLayout = withColo(newLayout('pod-hall', 'Pod Hall'), {
    room: { widthMm: 10000, depthMm: 10000 },
    whitespace: { x: 3000, y: 2000, widthMm: 6000, depthMm: 6000 },
  });
  const r1 = addRowAfter(l);
  l = r1.layout;
  const a1 = addAisleAfter(l, r1.id, false);
  l = a1.layout;
  const t1 = addTrayOver(l, a1.id);
  l = t1.layout;
  const r2 = addRowAfter(l, a1.id);
  l = r2.layout;
  const x1 = addAisleAfter(l, r2.id, true);
  l = x1.layout;
  const tx = addTrayOver(l, x1.id);
  l = tx.layout;
  const r3 = addRowAfter(l, x1.id);
  l = r3.layout;

  l = withColo(l, {
    rows: l.colos[0]!.rows.map((r) => ({ ...r, tileCount })),
    aisles: l.colos[0]!.aisles.map((a) => (a.id === a1.id ? { ...a, widthMm: coldAisleWidthMm } : a)),
  });

  l = assignTiles(
    lib,
    designs,
    l,
    [
      { rowId: r2.id, tile: 0 },
      { rowId: r3.id, tile: 0 },
    ],
    design.id,
  ).layout;

  const row2Rack = l.assignments.find((a) => a.rowId === r2.id)!;
  const row3Rack = l.assignments.find((a) => a.rowId === r3.id)!;
  const planned = planCrossCables(
    lib,
    designs,
    l,
    [{ assignmentId: row2Rack.id, placementId: 'sw1', portRef: 'osfp/1' }],
    [{ assignmentId: row3Rack.id, placementId: 'sw1', portRef: 'osfp/1' }],
    'aoc-800g',
  );
  expect(planned.error).toBeUndefined();
  l = {
    ...l,
    crossCables: [{ id: 'xc-1', ...planned.cables[0]! }],
  };

  return {
    design,
    designs,
    layout: l,
    podAisleId: a1.id,
    podTrayId: t1.id!,
    crossAisleId: x1.id,
    crossTrayId: tx.id!,
    row2RackId: row2Rack.id,
    row3RackId: row3Rack.id,
  };
}

describe('Pod aisle overhead tray orientation and unrouted cross-rack cable handling', () => {
  it('keeps pod aisle overhead trays running north–south into the Cross aisle tray when aisle width exceeds row depth', () => {
    // 1. Baseline: Cold aisle = 1200 mm, 3 tiles (1800 mm deep) -> 10.5 m route along Pod 1 Cold aisle tray -> Cross aisle tray
    const narrow = buildPodHall(1200, 3);
    const narrowPlan = computeFloorPlan(narrow.layout);
    expect(floorWarnings(narrow.layout)).toEqual([]);
    expect(trayRunsEastWest(narrowPlan, narrow.layout.colos[0]!.trays[0]!)).toBe(false);
    expect(trayRunsEastWest(narrowPlan, narrow.layout.colos[0]!.trays[1]!)).toBe(true);
    expect(trayRect(narrowPlan, narrow.layout.colos[0]!.trays[0]!)).toEqual({
      x: 4500,
      y: 2000,
      widthMm: 600,
      depthMm: 1800,
    });
    const narrowTraces = crossTraces(lib, narrow.designs, narrow.layout, narrowPlan);
    expect(narrowTraces).toHaveLength(1);
    expect(narrowTraces[0]!.unrouted).toBeUndefined();
    expect(narrowTraces[0]!.points.map((p) => `${p.x},${p.y}`).join(' ')).toBe(
      '5400,2300 4800,2300 4800,4700 3600,4700 3600,5600',
    );
    expect(crossPairLengths(lib, narrow.designs, narrow.layout, narrowPlan).get(narrowTraces[0]!.key)).toBe(10.5);

    // 2. Wide Cold aisle = 2400 mm (> 1800 mm row depth, zero floor warnings):
    //    Pod 1's overhead tray MUST stay north–south (`600 × 1800`), intersect the Cross aisle tray at `(5400, 4700)`,
    //    and size `DC BOM` / CSV to `11.5 m` (never flipping east–west or collapsing to `3600,5900 3600,5900` / `5 m`!).
    const wide = buildPodHall(2400, 3);
    const widePlan = computeFloorPlan(wide.layout);
    expect(floorWarnings(wide.layout)).toEqual([]);
    expect(trayRunsEastWest(widePlan, wide.layout.colos[0]!.trays[0]!)).toBe(false);
    expect(trayRect(widePlan, wide.layout.colos[0]!.trays[0]!)).toEqual({
      x: 5100,
      y: 2000,
      widthMm: 600,
      depthMm: 1800,
    });

    const wideTraces = crossTraces(lib, wide.designs, wide.layout, widePlan);
    expect(wideTraces).toHaveLength(1);
    expect(wideTraces[0]!.unrouted).toBeUndefined();
    expect(wideTraces[0]!.points.map((p) => `${p.x},${p.y}`).join(' ')).toBe(
      '6600,2300 5400,2300 5400,4700 3600,4700 3600,5600',
    );
    expect(hasRackPairTrayRoute(lib, wide.designs, wide.layout, wide.row2RackId, wide.row3RackId, widePlan)).toBe(true);
    expect(estimateRackPairLengthM(lib, wide.designs, wide.layout, wide.row2RackId, wide.row3RackId, widePlan)).toBe(11.5);
    expect(crossCableWarnings(lib, wide.designs, wide.layout, widePlan)).toEqual([]);
    expect(computeDcMetrics(lib, wide.designs, wide.layout).warnings).toEqual([]);

    const bom = buildDcBom(lib, wide.designs, wide.layout);
    const crossLine = bom.find((l) => l.notes.includes('cross-rack'))!;
    expect(crossLine).toMatchObject({
      item: '800G OSFP AOC 11.5 m',
      qty: 1,
      lengthM: 11.5,
    });
    expect(bomToCsv(bom)).toContain('800G OSFP AOC 11.5 m,Cable,Generic 800G OSFP AOC,1,');

    // `LayoutCanvas` renders Pod 1's overhead tray vertically (`rotate(-90)`) and draws the full 5-point trace polyline:
    const canvasSvg = renderToStaticMarkup(
      <LayoutCanvas
        lib={lib}
        designs={wide.designs}
        layout={wide.layout}
        editor={noopLayoutEditor}
        onSelect={() => {}}
      />,
    );
    expect(canvasSvg).toContain('points="6600,2300 5400,2300 5400,4700 3600,4700 3600,5600"');

    // 3. Even on a 1-tile (`600 mm` deep) pod where tray `widthMm === depthMm === 600` (and `aisle.widthMm = 2400`),
    //    Pod 1's tray still runs north–south and intersects the Cross aisle tray:
    const singleTile = buildPodHall(2400, 1);
    const singleTilePlan = computeFloorPlan(singleTile.layout);
    expect(trayRunsEastWest(singleTilePlan, singleTile.layout.colos[0]!.trays[0]!)).toBe(false);
    expect(trayRect(singleTilePlan, singleTile.layout.colos[0]!.trays[0]!)).toEqual({
      x: 5100,
      y: 2000,
      widthMm: 600,
      depthMm: 600,
    });
    const singleTileTraces = crossTraces(lib, singleTile.designs, singleTile.layout, singleTilePlan);
    expect(singleTileTraces[0]!.unrouted).toBeUndefined();
    expect(singleTileTraces[0]!.points.some((p) => p.x === 5400 && p.y === 3500)).toBe(true);

    // 4. Conversely, a Cross aisle tray in a narrow rack area (`ws.widthMm = 1200 < cross.widthMm = 1800`) still runs east–west:
    const narrowWsLayout: DcLayout = withColo(narrow.layout, {
      whitespace: { ...narrow.layout.colos[0]!.whitespace, widthMm: 1200 },
    });
    const narrowWsPlan = computeFloorPlan(narrowWsLayout);
    const crossTray = narrowWsLayout.colos[0]!.trays.find((t) => t.id === narrow.crossTrayId)!;
    expect(trayRunsEastWest(narrowWsPlan, crossTray)).toBe(true);
    expect(trayRect(narrowWsPlan, crossTray)).toMatchObject({ widthMm: 1200, depthMm: 600 });
  });

  it('clips diagonal fallback traces at rack edges, bills full horizontal distance, and warns in layout.right.bom-metrics and layout.right.cabling-panel when cross-row cables have no connected tray route', () => {
    const base = buildPodHall(2400, 3);

    // Direct unit check on `clipStart` with a diagonal ray exiting a rack box:
    const box = { x: 6600, y: 2000, widthMm: 1200, depthMm: 600 };
    const clipped = clipStart(
      [
        { x: 7200, y: 2300 },
        { x: 3600, y: 5900 },
      ],
      box,
    );
    expect(clipped).toEqual([
      { x: 6900, y: 2600 },
      { x: 3600, y: 5900 },
    ]);

    // Remove the Cross aisle tray so Pod 1's Cold aisle tray has no connected path to Row 3 in Block 1:
    const disconnectedLayout: DcLayout = withColo(base.layout, {
      trays: base.layout.colos[0]!.trays.filter((t) => t.id !== base.crossTrayId),
    });
    const discPlan = computeFloorPlan(disconnectedLayout);

    expect(
      hasRackPairTrayRoute(lib, base.designs, disconnectedLayout, base.row2RackId, base.row3RackId, discPlan),
    ).toBe(false);

    const traces = crossTraces(lib, base.designs, disconnectedLayout, discPlan);
    expect(traces).toHaveLength(1);
    expect(traces[0]!.unrouted).toBe(true);
    // Clipped straight line between `Row2-01` south edge `(6900, 2600)` and `Row3-01` north edge `(3900, 5600)` — never `3600,5900 3600,5900`!
    expect(traces[0]!.points).toEqual([
      { x: 6900, y: 2600 },
      { x: 3900, y: 5600 },
    ]);

    // Horizontal Manhattan span = |3900 - 6900| + |5600 - 2600| = 6000 mm = 6.0 m; + 4.0 m rack heights + 1.0 m slack = 11 m (never 5 m!)
    expect(estimateRackPairLengthM(lib, base.designs, disconnectedLayout, base.row2RackId, base.row3RackId, discPlan)).toBe(11);
    const discBom = buildDcBom(lib, base.designs, disconnectedLayout);
    expect(discBom.find((l) => l.notes.includes('cross-rack'))).toMatchObject({
      item: '800G OSFP AOC 11 m',
      qty: 1,
      lengthM: 11,
    });
    expect(bomToCsv(discBom)).toContain('800G OSFP AOC 11 m,Cable,Generic 800G OSFP AOC,1,');

    const expectedWarn = 'C01-Row2-01 ↔ C01-Row3-01: no connected data tray route (1 cable, 11 m direct fallback)';
    expect(crossCableWarnings(lib, base.designs, disconnectedLayout, discPlan)).toEqual([expectedWarn]);
    expect(computeDcMetrics(lib, base.designs, disconnectedLayout).warnings).toContain(expectedWarn);

    // `CrossTraces` draws unrouted traces in `paint.danger` with dashed stroke:
    const tracesSvg = renderToStaticMarkup(
      <svg>
        <ViewRotationContext.Provider value={0}>
          <CrossTraces
            lib={lib}
            designs={base.designs}
            layout={disconnectedLayout}
            plan={discPlan}
            onHover={() => {}}
          />
        </ViewRotationContext.Provider>
      </svg>,
    );
    expect(tracesSvg).toContain('points="6900,2600 3900,5600"');
    expect(tracesSvg).toContain(`stroke="${paint.danger}"`);
    expect(tracesSvg).toContain('stroke-dasharray="8 5"');

    // Both `DcSummaryPanel` (`layout.right.bom-metrics`) and `CrossCablingPanel` (`layout.right.cabling-panel`) surface the warning:
    const dcSummaryHtml = renderToStaticMarkup(
      <DcSummaryPanel lib={lib} designs={base.designs} layout={disconnectedLayout} />,
    );
    expect(dcSummaryHtml).toContain(expectedWarn);
    expect(dcSummaryHtml).toContain('800G OSFP AOC 11 m');

    const crossPanelHtml = renderToStaticMarkup(
      <CrossCablingPanel
        lib={lib}
        designs={base.designs}
        layout={disconnectedLayout}
        sides={{ a: base.row2RackId, b: base.row3RackId }}
        onSides={() => {}}
        onChange={() => {}}
      />,
    );
    expect(crossPanelHtml).toContain('11 m direct fallback');
    expect(crossPanelHtml).toContain('No connected data tray route (11 m direct fallback)');
    expect(crossPanelHtml).toContain(expectedWarn);

    // Same-row cross-rack cables without trays remain unflagged:
    const sameRowLayout: DcLayout = {
      ...withColo(disconnectedLayout, { trays: [] }),
      assignments: [
        disconnectedLayout.assignments.find((a) => a.id === base.row2RackId)!,
        {
          id: 'r2-tile3',
          rowId: disconnectedLayout.assignments.find((a) => a.id === base.row2RackId)!.rowId,
          startTile: 2,
          designId: base.design.id,
          label: 'Row2-03',
        },
      ],
      crossCables: [
        {
          id: 'xc-same-row',
          mediaId: 'aoc-800g',
          from: [{ assignmentId: base.row2RackId, placementId: 'sw1', portRef: 'osfp/1' }],
          to: [{ assignmentId: 'r2-tile3', placementId: 'sw1', portRef: 'osfp/1' }],
        },
      ],
    };
    expect(crossTraces(lib, base.designs, sameRowLayout)[0]!.unrouted).toBeUndefined();
    expect(crossCableWarnings(lib, base.designs, sameRowLayout)).toEqual([]);
  });
});
