import { describe, expect, it } from 'vitest';
import { device, library } from '../../test/builders';
import { buildLayoutDerived } from './derived';
import { computeFacilityLoads, normalizeFacilityForKind, rowHotAisle } from './facility-load';
import { newAisle, newCrossAisle, newFacility, newLayout, newRow, withColo } from './factory';
import { computeDcMetrics } from './metrics';
import type { DcLayout } from './types';

describe('rowHotAisle', () => {
  it('ignores cross aisles and resolves the rear hot aisle based on frontFacing', () => {
    const l = withColo(newLayout('l', 'L'), {
      rows: [newRow('r1', 'Row 1'), newRow('r2', 'Row 2'), newRow('r3', 'Row 3'), newRow('r4', 'Row 4')],
      aisles: [newAisle('a1'), { ...newAisle('a2'), kind: 'hot' }, newCrossAisle('x1')],
      sequence: ['r1', 'a1', 'r2', 'x1', 'r3', 'a2', 'r4'],
    });
    expect(rowHotAisle(l, 'r4')).toBeUndefined();
    const facingEast = withColo(l, {
      rows: l.colos[0]!.rows.map((r) => (r.id === 'r4' ? { ...r, frontFacing: 'east' } : r)),
    });
    expect(rowHotAisle(facingEast, 'r4')).toBe('a2');
  });
});

describe('facility unknown device warnings and normalization', () => {
  it('reports unknown facility devices in computeFacilityLoads, computeDcMetrics, and buildLayoutDerived', () => {
    const pdu = { ...newFacility('pdu', 'pdu', 200, 200, 'PDU 1'), deviceId: 'missing-pdu' };
    const cooling = { ...newFacility('cooling', 'cooling', 1600, 200, 'CRAH 1'), deviceId: 'missing-chiller' };
    const layout: DcLayout = withColo(newLayout('dc-layout', 'New DC layout'), {
      facilities: [pdu, cooling],
    });
    const lib = library();
    const designs = () => undefined;

    const expectedWarnings = [
      'PDU 1: unknown device "missing-pdu"',
      'CRAH 1: unknown device "missing-chiller"',
    ];
    expect(computeFacilityLoads(lib, designs, layout).warnings).toEqual(expectedWarnings);
    const metrics = computeDcMetrics(lib, designs, layout);
    expect(metrics.warnings).toEqual(expectedWarnings);
    expect(metrics.colos[0]?.hasProblem).toBe(true);

    const derived = buildLayoutDerived(lib, designs, layout);
    expect(derived.facilityLoads.warnings).toEqual(expectedWarnings);
    expect(derived.metrics.warnings).toEqual(expectedWarnings);
    expect(derived.metrics.colos[0]?.hasProblem).toBe(true);

    const multiColoLayout: DcLayout = {
      ...layout,
      colos: [
        layout.colos[0]!,
        { ...layout.colos[0]!, id: 'colo-2', name: 'C02', x: 25000, facilities: [] },
      ],
    };
    expect(computeDcMetrics(lib, designs, multiColoLayout).warnings).toEqual([
      'C01 · PDU 1: unknown device "missing-pdu"',
      'C01 · CRAH 1: unknown device "missing-chiller"',
    ]);
    expect(buildLayoutDerived(lib, designs, multiColoLayout).metrics.warnings).toEqual([
      'C01 · PDU 1: unknown device "missing-pdu"',
      'C01 · CRAH 1: unknown device "missing-chiller"',
    ]);
  });

  it('preserves unknown deviceId for matching kinds, clears it on kind=other, and clears incompatible known devices', () => {
    const chiller = device({ id: 'chiller-1', name: 'In-Row Chiller', category: 'chiller' });
    const lib = library({ devices: [chiller] });

    const unknownPdu = { ...newFacility('pdu', 'pdu', 200, 200, 'PDU 1'), deviceId: 'missing-pdu' };
    expect(normalizeFacilityForKind(lib, unknownPdu).deviceId).toBe('missing-pdu');
    expect(normalizeFacilityForKind(lib, { ...unknownPdu, kind: 'other' }).deviceId).toBeUndefined();

    const wrongCategoryPdu = { ...newFacility('pdu-2', 'pdu', 200, 200, 'PDU 2'), deviceId: chiller.id };
    expect(normalizeFacilityForKind(lib, wrongCategoryPdu).deviceId).toBeUndefined();
  });
});
