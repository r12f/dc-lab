import { describe, expect, it } from 'vitest';
import { newAisle, newCrossAisle, newFacility, newFloatingTray, newLayout, newRow, newTray, withColo } from './factory';
import { floorWarnings } from './floor-plan';
import {
  addAisleAfter,
  addFacilityNear,
  addFloatingTray,
  addRowAfter,
  addTrayOver,
  canAddTray,
  insertAnchor,
} from './insert';
import type { DcLayout } from './types';

function sampleLayout(): DcLayout {
  return {
    ...withColo(newLayout('l', 'L'), {
      rows: [newRow('r1', 'Row 1'), newRow('r2', 'Row 2')],
      aisles: [newAisle('a1'), newAisle('a2')],
      sequence: ['r1', 'a1', 'r2', 'a2'],
      trays: [newTray('t1', 'a1')],
      facilities: [{ ...newFacility('pdu', 'pdu', 1000, 500) }],
    }),
    assignments: [{ id: 'x', rowId: 'r2', startTile: 0, designId: 'd', label: 'Row2-01' }],
  };
}

describe('insert layout elements relative to selection', () => {
  it('appends rows at the east end when nothing is selected', () => {
    const l = sampleLayout();
    expect(addRowAfter(l, insertAnchor(l, undefined).after).layout.colos[0]!.sequence.at(-1)).toMatch(/^row/);
  });

  it('inserts a row or aisle immediately after a selected row', () => {
    const l = sampleLayout();
    const a = insertAnchor(l, { kind: 'row', ids: ['r1'] });
    const r = addRowAfter(l, a.after);
    expect(r.layout.colos[0]!.sequence).toEqual(['r1', r.id, 'a1', 'r2', 'a2']);
    expect(r.layout.colos[0]!.rows.find((x) => x.id === r.id)?.name).toBe('Row 3');
    const s = addAisleAfter(l, a.after);
    expect(s.layout.colos[0]!.sequence).toEqual(['r1', s.id, 'a1', 'r2', 'a2']);
  });

  it('anchors after the easternmost element when multiple elements are selected', () => {
    const l = sampleLayout();
    expect(insertAnchor(l, { kind: 'aisle', ids: ['a2', 'a1'] }).after).toBe('a2');
  });

  it('anchors after the containing row when a tile or assignment is selected', () => {
    const l = sampleLayout();
    expect(insertAnchor(l, { kind: 'tile', tiles: [{ rowId: 'r1', tile: 3 }] }).after).toBe('r1');
    expect(insertAnchor(l, { kind: 'assignment', ids: ['x'] }).after).toBe('r2');
  });

  it('places trays over the selected aisle, adjacent aisle for a row or tray, or first bare aisle', () => {
    const l = sampleLayout();
    expect(addTrayOver(l, insertAnchor(l, { kind: 'aisle', ids: ['a2'] }).overId).layout.colos[0]!.trays.at(-1)?.overId).toBe('a2');
    expect(insertAnchor(l, { kind: 'row', ids: ['r2'] }).overId).toBe('a2');
    expect(insertAnchor(l, { kind: 'tray', ids: ['t1'] }).overId).toBe('a2');
    expect(addTrayOver(l).layout.colos[0]!.trays.at(-1)?.overId).toBe('a2');
  });

  it('places floating trays across selected rows or across the first row block by default', () => {
    const l = withColo(newLayout('l', 'L'), {
      rows: [newRow('r1', 'Row 1'), newRow('r2', 'Row 2'), newRow('r3', 'Row 3'), newRow('r4', 'Row 4')],
      aisles: [newAisle('a1'), newAisle('a2'), newCrossAisle('x1')],
      sequence: ['r1', 'a1', 'r2', 'x1', 'r3', 'a2', 'r4'],
    });
    const r = addFloatingTray(
      l,
      insertAnchor(l, { kind: 'tile', tiles: [{ rowId: 'r4', tile: 2 }, { rowId: 'r3', tile: 2 }] }).rows,
      9000,
    );
    expect(r.layout.colos[0]!.trays.at(-1)).toMatchObject({ floating: true, fromId: 'r3', toId: 'r4', y: 9000 });
    expect(addFloatingTray(l).layout.colos[0]!.trays.at(-1)).toMatchObject({ fromId: 'r1', toId: 'r2' });
  });

  it('clamps floating trays added from a south-wall tray anchor inside the room', () => {
    const layout = withColo(newLayout('dc', 'Hall'), {
      rows: [newRow('row1', 'Row 1'), newRow('row2', 'Row 2')],
      sequence: ['row1', 'row2'],
      trays: [newFloatingTray('ft-south', 'row1', 'row2', 15700)],
    });

    const anchor = insertAnchor(layout, { kind: 'tray', ids: ['ft-south'] });
    const added = addFloatingTray(layout, anchor.rows, anchor.y);
    const addedTray = added.layout.colos[0]!.trays.find((t) => t.id === added.id)!;
    expect(addedTray.y).toBe(15700);
    expect(floorWarnings(added.layout)).toEqual([]);
  });

  it('supports adding an aisle tray onto a cross-aisle-only layout via addTrayOver and canAddTray', () => {
    const crossOnly = withColo(newLayout('l-cross', 'Cross Only'), {
      rows: [newRow('r1', 'Row 1'), newRow('r2', 'Row 2')],
      aisles: [newCrossAisle('c1')],
      sequence: ['r1', 'c1', 'r2'],
    });
    expect(canAddTray(crossOnly)).toBe(true);
    const added = addTrayOver(crossOnly);
    expect(added.id).toBeDefined();
    expect(added.layout.colos[0]!.trays).toHaveLength(1);
    expect(added.layout.colos[0]!.trays[0]!.overId).toBe('c1');
  });

  it('places facilities next to the selected facility and assigns sequential default names by kind', () => {
    const l = sampleLayout();
    const r = addFacilityNear(l, 'cooling', insertAnchor(l, { kind: 'facility', ids: ['pdu'] }).facilityId);
    const f = r.layout.colos[0]!.facilities.find((x) => x.id === r.id)!;
    expect(f.y).toBe(500);
    expect(f.x).toBe(1000 + 1200 + 200);

    let seq = newLayout('dc1', 'Hall 1');
    const p1 = addFacilityNear(seq, 'pdu');
    seq = p1.layout;
    seq = addFacilityNear(seq, 'pdu', p1.id).layout;
    expect(seq.colos[0]!.facilities.map((x) => x.name)).toEqual(['PDU 1', 'PDU 2']);

    const o1 = addFacilityNear(seq, 'other');
    seq = o1.layout;
    seq = addFacilityNear(seq, 'other', o1.id).layout;
    expect(seq.colos[0]!.facilities.filter((x) => x.kind === 'other').map((x) => x.name)).toEqual([
      'Facility 1',
      'Facility 2',
    ]);
  });
});
