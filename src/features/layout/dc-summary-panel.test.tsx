import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { newPlacement } from '../../domain/design/placement';
import { assignTiles } from '../../domain/layout/assign';
import { duplicateElements } from '../../domain/layout/duplicate';
import { newLayout, newRow, withColo } from '../../domain/layout/factory';
import type { DcLayout } from '../../domain/layout/types';
import { device, library, rackDesign, rackFrame } from '../../test/builders';
import { DcSummaryPanel } from './dc-summary-panel';

describe('DcSummaryPanel', () => {
  it('displays separate power sidecar groups and overload warnings after duplicating a row', () => {
    const powerShelf = device({
      id: 'ps-110',
      category: 'power-shelf',
      height: { units: 3 },
      power: { typicalW: 0, maxW: 0, capacityW: 109_800 },
    });
    const gpuTray = device({
      id: 'gpu-1u',
      category: 'server',
      height: { units: 1 },
      power: { typicalW: 6_200, maxW: 7_400 },
      psus: undefined,
    });
    const powerFrame = rackFrame({ id: 'pwr-48', kind: 'power', units: 48 });
    const itFrame = rackFrame({ id: 'it-48', units: 48, maxPowerW: 140_000 });
    const lib = library({ devices: [powerShelf, gpuTray], racks: [powerFrame, itFrame] });
    const rackAt = (u: number) => ({ kind: 'rack' as const, position: u, face: 'front' as const });

    const powerRack = rackDesign({
      id: 'pwr-rack',
      name: 'Power Rack',
      templateId: powerFrame.id,
      abbr: 'PWR',
      placements: [newPlacement('ps-1', powerShelf.id, 'Power Shelf 1', rackAt(1))],
    });
    const computeRack = rackDesign({
      id: 'cmp-rack',
      name: 'Compute Rack',
      templateId: itFrame.id,
      abbr: 'CMP',
      placements: Array.from({ length: 8 }, (_, idx) =>
        newPlacement(`gpu-${idx + 1}`, gpuTray.id, `GPU ${idx + 1}`, rackAt(idx + 1)),
      ),
    });
    const designs = (id: string) => (id === powerRack.id ? powerRack : id === computeRack.id ? computeRack : undefined);

    let l: DcLayout = withColo(newLayout('hall-1', 'Hall 1'), {
      rows: [
        { ...newRow('row1', 'Row 1'), tileCount: 2 },
        { ...newRow('row2', 'Row 2'), tileCount: 1 },
      ],
      sequence: ['row1', 'row2'],
    });
    l = assignTiles(lib, designs, l, [{ rowId: 'row1', tile: 0 }], 'pwr-rack').layout;
    l = assignTiles(lib, designs, l, [{ rowId: 'row1', tile: 1 }, { rowId: 'row2', tile: 0 }], 'cmp-rack').layout;
    const [r1Pwr, r1Cmp, r2Cmp] = l.assignments;
    l = {
      ...l,
      assignments: l.assignments.map((a) => (a.id === r1Pwr!.id ? { ...a, serves: [r1Cmp!.id, r2Cmp!.id] } : a)),
    };

    const dup = duplicateElements(l, 'row', ['row1']);
    const html = renderToStaticMarkup(createElement(DcSummaryPanel, { lib, designs, layout: dup.layout }));

    expect(html).toContain('Power C01-Row1-01');
    expect(html).toContain('C01-Row1-02, C01-Row2-01');
    expect(html).toContain('109.8 / 118.4 kW');
    expect(html).toContain('Power C01-Row3-01');
    expect(html).toContain('109.8 / 59.2 kW');
    expect(html).not.toContain('Power C01-Row1-01 + C01-Row3-01');
    expect(html).toContain('C01-Row1-01: supply 109.80 kW &lt; 118.40 kW max of C01-Row1-02, C01-Row2-01');
  });

  it('counts occupied tiles consistently on standalone layouts with an unknown rack design', () => {
    const lib = library();
    const row = { ...newRow('row-1', 'Row 1'), tileCount: 10 };
    const standaloneLayout: DcLayout = {
      ...withColo(newLayout('dc-standalone', 'Standalone Layout'), {
        rows: [row],
        sequence: ['row-1'],
      }),
      assignments: [{ id: 'r1', rowId: 'row-1', startTile: 0, designId: 'missing-design', label: 'Row1-01' }],
    };

    const html = renderToStaticMarkup(
      createElement(DcSummaryPanel, { lib, designs: () => undefined, layout: standaloneLayout }),
    );
    expect(html).toContain('1 / 10');
  });
});
