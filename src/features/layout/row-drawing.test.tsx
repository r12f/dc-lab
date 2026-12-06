import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { computeRackMetrics } from '../../domain/design/metrics';
import { newPlacement } from '../../domain/design/placement';
import type { ItemVariant } from '../../domain/items/types';
import { assignTiles } from '../../domain/layout/assign';
import { crossPairLengths } from '../../domain/layout/cross-cables';
import { newLayout, newRow, withColo } from '../../domain/layout/factory';
import { computeFloorPlan } from '../../domain/layout/floor-plan';
import { computeDcMetrics } from '../../domain/layout/metrics';
import { updateRows } from '../../domain/layout/move';
import type { DcLayout } from '../../domain/layout/types';
import { formatPower } from '../../domain/units';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { rackSummary } from './rack-summary';
import { RowDrawing } from './row-drawing';

describe('RowDrawing', () => {
  it('flags out-of-bounds racks in row SVG and rackSummary when Row Tiles is reduced', () => {
    const sw = device({ id: 'sw-1', category: 'switch' });
    const frame = rackFrame({ id: 'net-42', units: 42 });
    const lib = library({ devices: [sw], racks: [frame] });
    const netDesign = rackDesign({
      id: 'net',
      name: 'Net Rack',
      templateId: frame.id,
      placements: [newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const designs = (id: string) => (id === 'net' ? netDesign : undefined);

    let l: DcLayout = withColo(newLayout('dc1', 'Hall 1'), {
      rows: [newRow('r2', 'Row 2')],
      sequence: ['r2'],
    });
    l = assignTiles(
      lib,
      designs,
      l,
      [
        { rowId: 'r2', tile: 1 },
        { rowId: 'r2', tile: 4 },
      ],
      'net',
    ).layout;
    expect(computeDcMetrics(lib, designs, l).warnings).toEqual([]);

    l = updateRows(l, ['r2'], { tileCount: 2 });

    const metrics = computeDcMetrics(lib, designs, l);
    expect(metrics.warnings).toContain('C01-Row2-05: Needs 1 tiles; outside Row 2 (tile 5 of 2)');
    expect(metrics.rows[0]!.hasProblem).toBe(true);

    const outOfBoundsRack = l.assignments.find((a) => a.label === 'C01-Row2-05')!;
    expect(rackSummary(lib, designs, outOfBoundsRack, l)).toContain('⚠ Needs 1 tiles; outside Row 2 (tile 5 of 2)');

    const plan = computeFloorPlan(l);
    const rowRect = plan.rects.get('r2')!;
    const svg = renderToStaticMarkup(
      createElement(
        'svg',
        null,
        createElement(RowDrawing, {
          lib,
          designs,
          layout: l,
          row: l.colos[0]!.rows[0]!,
          rect: rowRect,
          powerW: metrics.rows[0]!.typicalW,
          onSelect: () => {},
          onHeaderPointerDown: () => {},
          onRackPointerDown: () => {},
          onRackHover: () => {},
        }),
      ),
    );
    expect(svg).toContain('data-rack-problem="true"');
    expect(svg).toContain('C01-Row2-05 — ⚠ Needs 1 tiles; outside Row 2 (tile 5 of 2)');
  });

  it('renders IT rack tile power including cross-rack active cable wattage', () => {
    const aocSku: ItemVariant = {
      id: 'aoc-800g-12w',
      name: 'AOC-800G-12W',
      target: 'cable',
      itemId: 'aoc-800g',
      vendor: 'Acme',
      model: 'AOC-800G-12W',
      specs: { typicalW: 12 },
      properties: {},
    };
    const frame = rackFrame({ id: 'srv-48ru', units: 48, widthMm: 800 });
    const sw = device({
      id: 'sw',
      category: 'switch',
      power: { typicalW: 1000, maxW: 1400 },
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 8, speedGbps: 800, lanes: 8 })],
    });
    const lib = library({ devices: [sw], racks: [frame], variants: [aocSku] });
    const d = rackDesign({
      id: 'd1',
      name: 'Rack 1',
      templateId: frame.id,
      placements: [newPlacement('sw', sw.id, 'SW1', { kind: 'rack', position: 10, face: 'front' })],
      crossRack: [5, 6, 7, 8].map((idx) => ({ placementId: 'sw', portRef: `osfp/${idx}` })),
    });
    const designs = (id: string) => (id === d.id ? d : undefined);
    const baseRackM = computeRackMetrics(lib, d);

    const baseLayout: DcLayout = {
      id: 'dc-tile',
      name: 'DC Tile',
      colos: [
        {
          id: 'colo-1',
          name: 'C01',
          x: 0,
          y: 0,
          room: { widthMm: 20000, depthMm: 20000 },
          whitespace: { x: 1000, y: 1000, widthMm: 18000, depthMm: 18000 },
          doors: [],
          aisles: [{ id: 'hot1', kind: 'hot', widthMm: 1200 }],
          rows: [
            { id: 'r1', name: 'Row 1', tileCount: 10, tileWidthMm: 600, tileDepthMm: 1200, frontFacing: 'west', powerBudgetKw: 50 },
            { id: 'r2', name: 'Row 2', tileCount: 10, tileWidthMm: 600, tileDepthMm: 1200, frontFacing: 'east', powerBudgetKw: 50 },
          ],
          sequence: ['r1', 'hot1', 'r2'],
          trays: [{ id: 't1', kind: 'data', widthMm: 300, overId: 'hot1' }],
          facilities: [],
        },
      ],
      assignments: [
        { id: 'a1', designId: d.id, rowId: 'r1', startTile: 0, label: 'R1' },
        { id: 'a2', designId: d.id, rowId: 'r2', startTile: 0, label: 'R2' },
      ],
      crossCables: [5, 6, 7, 8].map((idx, i) => ({
        id: `xc${i + 1}`,
        mediaId: 'aoc-800g',
        from: [{ assignmentId: 'a1', placementId: 'sw', portRef: `osfp/${idx}` }],
        to: [{ assignmentId: 'a2', placementId: 'sw', portRef: `osfp/${idx}` }],
      })),
    };
    const len = crossPairLengths(lib, designs, baseLayout).get('a1|a2')!;
    const layout: DcLayout = { ...baseLayout, bomItems: { [`aoc-800g@${len}`]: aocSku.id } };

    const plan = computeFloorPlan(layout);
    const rowRect = plan.rects.get('r1')!;
    const rowMetrics = computeDcMetrics(lib, designs, layout).rows[0]!;
    const svg = renderToStaticMarkup(
      <svg>
        <RowDrawing
          lib={lib}
          designs={designs}
          layout={layout}
          row={layout.colos[0]!.rows[0]!}
          rect={rowRect}
          powerW={rowMetrics.typicalW}
          onSelect={() => {}}
          onHeaderPointerDown={() => {}}
          onRackPointerDown={() => {}}
          onRackHover={() => {}}
        />
      </svg>,
    );

    expect(svg).toContain(`>${formatPower(baseRackM.typicalW + 48)}<`);
    expect(svg).not.toContain(`>${formatPower(baseRackM.typicalW)}<`);
  });
});
