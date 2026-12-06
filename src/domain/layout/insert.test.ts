import { describe, expect, it } from 'vitest';
import { newCrossAisle, newFloatingTray, newLayout, newRow, withColo } from './factory';
import { floorWarnings } from './floor-plan';
import { addFloatingTray, addTrayOver, canAddTray, insertAnchor } from './insert';

describe('insert layout elements', () => {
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
});
