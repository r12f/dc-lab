import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { newPlacement } from '../../domain/design/placement';
import { assignTiles } from '../../domain/layout/assign';
import { duplicateElements } from '../../domain/layout/duplicate';
import { newLayout, withColo } from '../../domain/layout/factory';
import { addFacilityNear, addRowAfter } from '../../domain/layout/insert';
import { computeDcMetrics } from '../../domain/layout/metrics';
import { device, library, rackDesign, rackFrame } from '../../test/builders';
import { RowFeedsSummary } from './feeds-form';

describe('RowFeedsSummary', () => {
  it('renders distinct sequential PDU feed names on dual-fed rows and reports overload warnings per PDU', () => {
    const frame = rackFrame({ id: 'net-42ru', units: 42 });
    const sw = device({ id: 'sw', category: 'switch', power: { typicalW: 1000, maxW: 2800 } });
    const lib = library({ devices: [sw], racks: [frame] });
    const design = rackDesign({
      id: 'd1',
      name: 'Switch Rack',
      templateId: frame.id,
      placements: [newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 10, face: 'front' })],
    });
    const designs = (id: string) => (id === design.id ? design : undefined);

    let l = newLayout('dc1', 'Hall 1');
    const r1 = addRowAfter(l);
    l = assignTiles(lib, designs, r1.layout, [{ rowId: r1.id, tile: 0 }], design.id).layout;

    const p1 = addFacilityNear(l, 'pdu');
    l = withColo(p1.layout, {
      facilities: p1.layout.colos[0]!.facilities.map((f) =>
        f.id === p1.id ? { ...f, capacityKw: 1, rowIds: [r1.id] } : f,
      ),
    });
    l = duplicateElements(l, 'facility', [p1.id]).layout;

    const rowHtml = renderToStaticMarkup(
      <RowFeedsSummary lib={lib} designs={designs} layout={l} row={l.colos[0]!.rows[0]!} />,
    );
    expect(rowHtml).toContain('PDU 1, PDU 2');
    expect(rowHtml).not.toContain('PDU, PDU');

    const metrics = computeDcMetrics(lib, designs, l);
    expect(metrics.warnings).toEqual([
      'PDU 1: feeds 1.4 kW but max is 1 kW',
      'PDU 2: feeds 1.4 kW but max is 1 kW',
    ]);
  });
});
