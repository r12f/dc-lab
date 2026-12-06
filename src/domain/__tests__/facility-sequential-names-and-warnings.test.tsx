import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { newLayout, withColo } from '../layout/factory';
import { addFacilityNear, addRowAfter } from '../layout/insert';
import { assignTiles } from '../layout/assign';
import { duplicateElements } from '../layout/duplicate';
import { computeFacilityLoads } from '../layout/facility-load';
import { computeDcMetrics } from '../layout/metrics';
import { RowFeedsSummary } from '../../features/layout/feeds-form';
import { WarningList } from '../../ui/stat-grid';

describe('DC Layout sequential facility names on + Add / Duplicate and duplicate-safe WarningList keys', () => {
  it('assigns sequential PDU 1 / PDU 2, CRAH 1 / CRAH 2, and Facility 1 / Facility 2 names on addFacilityNear and duplicateElements', () => {
    let l = newLayout('dc1', 'Hall 1');

    const p1 = addFacilityNear(l, 'pdu');
    l = p1.layout;
    const p2 = addFacilityNear(l, 'pdu', p1.id);
    l = p2.layout;
    expect(l.colos[0]!.facilities.map((f) => f.name)).toEqual(['PDU 1', 'PDU 2']);

    // Duplicating PDU 1 produces PDU 3 and deep-clones rowIds independently
    l = withColo(l, {
      facilities: l.colos[0]!.facilities.map((f) => (f.id === p1.id ? { ...f, rowIds: ['row1'] } : f)),
    });
    const dupPdu = duplicateElements(l, 'facility', [p1.id]);
    l = dupPdu.layout;
    const p3 = l.colos[0]!.facilities.find((f) => f.id === dupPdu.ids[0])!;
    expect(p3.name).toBe('PDU 3');
    expect(p3.rowIds).toEqual(['row1']);
    expect(p3.rowIds).not.toBe(l.colos[0]!.facilities[0]!.rowIds);

    // Custom facility name duplication increments sequentially ("North UPS" -> "North UPS 2" -> "North UPS 3")
    l = withColo(l, {
      facilities: l.colos[0]!.facilities.map((f) => (f.id === p3.id ? { ...f, name: 'North UPS' } : f)),
    });
    const customDup1 = duplicateElements(l, 'facility', [p3.id]);
    const customDup2 = duplicateElements(customDup1.layout, 'facility', [customDup1.ids[0]]);
    expect(customDup1.layout.colos[0]!.facilities.find((f) => f.id === customDup1.ids[0])?.name).toBe('North UPS 2');
    expect(customDup2.layout.colos[0]!.facilities.find((f) => f.id === customDup2.ids[0])?.name).toBe('North UPS 3');

    // Cooling and Other sequential names
    const c1 = addFacilityNear(l, 'cooling');
    l = c1.layout;
    const dupCooling = duplicateElements(l, 'facility', [c1.id]);
    l = dupCooling.layout;
    expect(l.colos[0]!.facilities.filter((f) => f.kind === 'cooling').map((f) => f.name)).toEqual(['CRAH 1', 'CRAH 2']);

    const o1 = addFacilityNear(l, 'other');
    l = o1.layout;
    const o2 = addFacilityNear(l, 'other', o1.id);
    l = o2.layout;
    expect(l.colos[0]!.facilities.filter((f) => f.kind === 'other').map((f) => f.name)).toEqual(['Facility 1', 'Facility 2']);
  });

  it('renders distinct PDU 1, PDU 2 feed summaries on dual-fed rows and never emits duplicate React keys in WarningList', () => {
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());
    const design = newDesign('d1', 'Switch Rack', 'network-42ru-600');
    design.placements.push(newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 10, face: 'front' }));
    const designs = (id: string) => (id === 'd1' ? design : undefined);

    let l = newLayout('dc1', 'Hall 1');
    const r1 = addRowAfter(l);
    l = assignTiles(lib, designs, r1.layout, [{ rowId: r1.id, tile: 0 }], 'd1').layout;

    const p1 = addFacilityNear(l, 'pdu');
    l = withColo(p1.layout, {
      facilities: p1.layout.colos[0]!.facilities.map((f) => (f.id === p1.id ? { ...f, capacityKw: 1, rowIds: [r1.id] } : f)),
    });
    const dup = duplicateElements(l, 'facility', [p1.id]);
    l = dup.layout;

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

    // Even if a user manually renames both PDUs to the exact same name "PDU", WarningList keys must be unique
    const sameNameLayout = withColo(l, {
      facilities: l.colos[0]!.facilities.map((f) => ({ ...f, name: 'PDU' })),
    });
    const dupWarnings = computeFacilityLoads(lib, designs, sameNameLayout).warnings;
    expect(dupWarnings).toEqual([
      'PDU: feeds 1.4 kW but max is 1 kW',
      'PDU: feeds 1.4 kW but max is 1 kW',
    ]);

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const ulElement = WarningList({ warnings: dupWarnings }) as unknown as { props: { children: { key: string }[] } };
      const keys = ulElement.props.children.map((child) => child.key);
      expect(new Set(keys).size).toBe(dupWarnings.length);
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });
});
