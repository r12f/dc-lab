import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { newPlacement } from '../../domain/design/placement';
import { assignTiles } from '../../domain/layout/assign';
import { newLayout, newRow, withColo } from '../../domain/layout/factory';
import { computeFloorPlan } from '../../domain/layout/floor-plan';
import { computeDcMetrics } from '../../domain/layout/metrics';
import { updateRows } from '../../domain/layout/move';
import type { DcLayout } from '../../domain/layout/types';
import { device, library, rackDesign, rackFrame } from '../../test/builders';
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
});
