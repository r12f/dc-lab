import { describe, expect, it } from 'vitest';
import { duplicateElements } from './duplicate';
import { newLayout, withColo } from './factory';
import { addFacilityNear } from './insert';

describe('duplicateElements facility naming and cloning', () => {
  it('increments default and custom facility names sequentially and clones rowIds independently', () => {
    let l = newLayout('dc1', 'Hall 1');
    const p1 = addFacilityNear(l, 'pdu');
    l = p1.layout;
    const p2 = addFacilityNear(l, 'pdu', p1.id);
    l = p2.layout;

    l = withColo(l, {
      facilities: l.colos[0]!.facilities.map((f) => (f.id === p1.id ? { ...f, rowIds: ['row1'] } : f)),
    });
    const dupPdu = duplicateElements(l, 'facility', [p1.id]);
    l = dupPdu.layout;
    const p3 = l.colos[0]!.facilities.find((f) => f.id === dupPdu.ids[0])!;
    expect(p3.name).toBe('PDU 3');
    expect(p3.rowIds).toEqual(['row1']);
    expect(p3.rowIds).not.toBe(l.colos[0]!.facilities[0]!.rowIds);

    l = withColo(l, {
      facilities: l.colos[0]!.facilities.map((f) => (f.id === p3.id ? { ...f, name: 'North UPS' } : f)),
    });
    const customDup1 = duplicateElements(l, 'facility', [p3.id]);
    const customDup2 = duplicateElements(customDup1.layout, 'facility', [customDup1.ids[0]!]);
    expect(customDup1.layout.colos[0]!.facilities.find((f) => f.id === customDup1.ids[0])?.name).toBe('North UPS 2');
    expect(customDup2.layout.colos[0]!.facilities.find((f) => f.id === customDup2.ids[0])?.name).toBe('North UPS 3');

    const c1 = addFacilityNear(l, 'cooling');
    const dupCooling = duplicateElements(c1.layout, 'facility', [c1.id]);
    expect(
      dupCooling.layout.colos[0]!.facilities.filter((f) => f.kind === 'cooling').map((f) => f.name),
    ).toEqual(['CRAH 1', 'CRAH 2']);
  });
});
