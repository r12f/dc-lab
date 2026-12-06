import { describe, expect, it } from 'vitest';
import { device, library, rackDesign, rackFrame } from '../../test/builders';
import { newPlacement } from '../design/placement';
import { newFloatingTray, newLayout, newRow, newTray, withColo } from './factory';
import { infraWarnings } from './infra';
import { removeAssignments, removeLayoutElements } from './remove';
import type { DcLayout, RackAssignment } from './types';

describe('remove layout elements and assignments', () => {
  it('prunes deleted rack IDs from serves and crossCables without stranding adjacent sidecars', () => {
    const serverDev = device({ id: 'srv-2u', category: 'server', height: { units: 2 }, power: { typicalW: 500, maxW: 800 } });
    const cduDev = device({ id: 'cdu-110', category: 'cdu', height: { units: 48 }, cooling: { capacityKw: 110, pumpW: 0 } });
    const itFrame = rackFrame({ id: 'it-48', units: 48 });
    const cduFrame = rackFrame({ id: 'cdu-48', kind: 'cdu', units: 48 });
    const lib = library({ devices: [serverDev, cduDev], racks: [itFrame, cduFrame] });
    const rackAt = (u: number) => ({ kind: 'rack' as const, position: u, face: 'front' as const });

    const itDesign = rackDesign({
      id: 'it',
      name: 'IT',
      templateId: itFrame.id,
      placements: [newPlacement('s1', serverDev.id, 'Srv 1', rackAt(1))],
    });
    const cduDesign = rackDesign({
      id: 'cdu',
      name: 'CDU',
      templateId: cduFrame.id,
      placements: [newPlacement('c1', cduDev.id, 'CDU 1', rackAt(1))],
    });
    const designs = (id: string) => (id === 'it' ? itDesign : id === 'cdu' ? cduDesign : undefined);

    const assignments: RackAssignment[] = [
      { id: 'r1-it', rowId: 'row1', startTile: 0, designId: 'it', label: 'Row1-01' },
      { id: 'r2-it', rowId: 'row2', startTile: 0, designId: 'it', label: 'Row2-01' },
      { id: 'r2-cdu-only-r1', rowId: 'row2', startTile: 1, designId: 'cdu', label: 'Row2-02', serves: ['r1-it'] },
      { id: 'r2-cdu-both', rowId: 'row2', startTile: 3, designId: 'cdu', label: 'Row2-04', serves: ['r1-it', 'r2-it'] },
    ];

    const layout: DcLayout = {
      ...withColo(newLayout('l', 'Hall'), {
        rows: [newRow('row1', 'Row 1'), newRow('row2', 'Row 2')],
        sequence: ['row1', 'row2'],
        trays: [newTray('t-row1', 'row1'), newFloatingTray('ft-span', 'row1', 'row2', 2400)],
        facilities: [
          { id: 'pdu-1', kind: 'pdu', name: 'PDU 1', x: 500, y: 500, widthMm: 1000, depthMm: 800, rowIds: ['row1', 'row2'] },
        ],
      }),
      assignments,
      crossCables: [
        {
          id: 'xc-1',
          mediaId: 'mpo12-smf',
          from: [{ assignmentId: 'r1-it', placementId: 's1', portRef: 'p1' }],
          to: [{ assignmentId: 'r2-it', placementId: 's1', portRef: 'p1' }],
        },
      ],
    };

    const afterDelete = removeLayoutElements(layout, 'rows', ['row1']);
    expect(afterDelete.colos[0]!.rows.map((r) => r.id)).toEqual(['row2']);
    expect(afterDelete.colos[0]!.sequence).toEqual(['row2']);
    expect(afterDelete.colos[0]!.trays).toEqual([]);
    expect(afterDelete.colos[0]!.facilities[0]!.rowIds).toEqual(['row2']);
    expect(afterDelete.crossCables).toEqual([]);

    const cduAdjacent = afterDelete.assignments.find((a) => a.id === 'r2-cdu-only-r1')!;
    expect(cduAdjacent.serves).toBeUndefined();
    const cduExplicit = afterDelete.assignments.find((a) => a.id === 'r2-cdu-both')!;
    expect(cduExplicit.serves).toEqual(['r2-it']);
    expect(infraWarnings(lib, designs, afterDelete)).toEqual([]);

    const afterUnassign = removeAssignments(afterDelete, ['r2-it']);
    expect(afterUnassign.assignments.find((a) => a.id === 'r2-cdu-both')?.serves).toBeUndefined();
  });
});
