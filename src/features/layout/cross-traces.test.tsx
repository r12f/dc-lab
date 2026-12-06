import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { toggleCrossRack } from '../../domain/design/cross-rack';
import { newPlacement } from '../../domain/design/placement';
import { assignTiles } from '../../domain/layout/assign';
import { planCrossCables } from '../../domain/layout/cross-cables';
import { newLayout, withColo } from '../../domain/layout/factory';
import { computeFloorPlan } from '../../domain/layout/floor-plan';
import { addAisleAfter, addRowAfter, addTrayOver } from '../../domain/layout/insert';
import type { DcLayout } from '../../domain/layout/types';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { paint } from '../../theme/paint';
import { CrossTraces } from './cross-traces';
import { ViewRotationContext } from './view-context';

describe('CrossTraces', () => {
  it('draws unrouted direct fallback traces clipped at rack edges with dashed danger stroke', () => {
    const sw = device({
      id: 'sw-osfp',
      category: 'switch',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const frame = rackFrame({ id: 'net-42', units: 42 });
    const lib = library({ devices: [sw], racks: [frame] });
    const design = rackDesign({
      id: 'switch-rack',
      name: 'Switch Rack',
      templateId: frame.id,
      abbr: 'SW',
      placements: [
        {
          ...newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
          groupSettings: { osfp: { reach: 'AOC' } },
        },
      ],
    });
    design.crossRack = toggleCrossRack(design, [{ placementId: 'sw1', portRef: 'osfp/1' }], lib).crossRack;
    const designs = (id: string) => (id === design.id ? design : undefined);

    let l: DcLayout = withColo(newLayout('pod-hall', 'Pod Hall'), {
      room: { widthMm: 10000, depthMm: 10000 },
      whitespace: { x: 3000, y: 2000, widthMm: 6000, depthMm: 6000 },
    });
    const r1 = addRowAfter(l);
    l = r1.layout;
    const a1 = addAisleAfter(l, r1.id, false);
    l = a1.layout;
    l = addTrayOver(l, a1.id).layout;
    const r2 = addRowAfter(l, a1.id);
    l = r2.layout;
    const x1 = addAisleAfter(l, r2.id, true);
    l = x1.layout;
    const r3 = addRowAfter(l, x1.id);
    l = r3.layout;
    l = withColo(l, {
      rows: l.colos[0]!.rows.map((r) => ({ ...r, tileCount: 3 })),
      aisles: l.colos[0]!.aisles.map((a) => (a.id === a1.id ? { ...a, widthMm: 2400 } : a)),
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
    l = { ...l, crossCables: [{ id: 'xc-1', ...planned.cables[0]! }] };

    const plan = computeFloorPlan(l);
    const tracesSvg = renderToStaticMarkup(
      <svg>
        <ViewRotationContext.Provider value={0}>
          <CrossTraces lib={lib} designs={designs} layout={l} plan={plan} onHover={() => {}} />
        </ViewRotationContext.Provider>
      </svg>,
    );
    expect(tracesSvg).toContain('points="6900,2600 3900,5600"');
    expect(tracesSvg).toContain(`stroke="${paint.danger}"`);
    expect(tracesSvg).toContain('stroke-dasharray="8 5"');
  });
});
