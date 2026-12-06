import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { create } from 'zustand';
import { newPlacement } from '../domain/design/placement';
import { assignTiles } from '../domain/layout/assign';
import { crossEndKey, crossTraces, usedCrossEnds } from '../domain/layout/cross-cables';
import { newLayout, newRow, withColo } from '../domain/layout/factory';
import { computeFloorPlan } from '../domain/layout/floor-plan';
import { computeDcMetrics } from '../domain/layout/metrics';
import { tilesUsed } from '../domain/layout/tiles';
import { tracePortKey } from '../domain/layout/topo-trace';
import type { DcLayout } from '../domain/layout/types';
import { RowDrawing } from '../features/layout/row-drawing';
import { createProjectSlice, type ProjectSlice } from '../state/project-slice';
import { useTraces } from '../state/traces';
import { createUiSlice, type UiSlice } from '../state/ui-slice';
import { device, library, portGroup, project, rackDesign, rackFrame } from '../test/builders';

const useTestStore = create<ProjectSlice & UiSlice>()((...a) => ({
  ...createProjectSlice(...a),
  ...createUiSlice(...a),
}));

describe('rack design deletion cascade', () => {
  const swDev = device({
    id: 'sw-400g',
    category: 'switch',
    ports: [portGroup({ id: 'qsfpdd', formFactor: 'QSFP-DD', count: 4, speedGbps: 400, lanes: 8 })],
  });
  const netFrame = rackFrame({ id: 'net-42', units: 42 });
  const pwrFrame = rackFrame({ id: 'pwr-48', kind: 'power', units: 48 });

  beforeEach(() => {
    useTestStore.getState().setProject(
      project({
        name: 'Test Project',
        devices: [swDev],
        racks: [netFrame, pwrFrame],
      }),
    );
    useTraces.getState().clear();
  });

  it('removes DC layout assignments, cross-rack cables, sidecar serves, and traces when deleting a rack design', () => {
    const store = useTestStore.getState();

    const edgeRack = rackDesign({
      id: 'edge-rack',
      name: 'Edge Rack',
      templateId: netFrame.id,
      abbr: 'EDG',
      placements: [newPlacement('sw1', swDev.id, 'SW1', { kind: 'rack', position: 40, face: 'front' })],
      crossRack: [{ placementId: 'sw1', portRef: 'qsfpdd/1' }],
    });
    const peerRack = rackDesign({
      id: 'peer-rack',
      name: 'Peer Rack',
      templateId: netFrame.id,
      abbr: 'PER',
      placements: [newPlacement('sw1', swDev.id, 'SW1', { kind: 'rack', position: 40, face: 'front' })],
      crossRack: [{ placementId: 'sw1', portRef: 'qsfpdd/1' }],
    });
    const pwrRack = rackDesign({
      id: 'pwr-rack',
      name: 'Power Sidecar',
      templateId: pwrFrame.id,
      abbr: 'PWR',
    });

    store.upsert('rackDesigns', edgeRack);
    store.upsert('rackDesigns', peerRack);
    store.upsert('rackDesigns', pwrRack);
    store.select('designer', 'edge-rack');

    const row = { ...newRow('row-1', 'Row 1'), tileCount: 10 };
    const layout: DcLayout = {
      ...withColo(newLayout('dc-1', 'New DC layout'), {
        rows: [row],
        sequence: ['row-1'],
      }),
      assignments: [
        { id: 'r1', rowId: 'row-1', startTile: 0, designId: 'edge-rack', label: 'Row1-01' },
        { id: 'r2', rowId: 'row-1', startTile: 1, designId: 'pwr-rack', label: 'Row1-02', serves: ['r1'] },
        { id: 'r3', rowId: 'row-1', startTile: 2, designId: 'peer-rack', label: 'Row1-03' },
      ],
      crossCables: [
        {
          id: 'xc-1',
          mediaId: 'aec-400g-qsfpdd',
          from: [{ assignmentId: 'r1', placementId: 'sw1', portRef: 'qsfpdd/1' }],
          to: [{ assignmentId: 'r3', placementId: 'sw1', portRef: 'qsfpdd/1' }],
        },
      ],
    };
    store.upsert('layouts', layout);

    const startKey = tracePortKey({ assignmentId: 'r1', placementId: 'sw1', portRef: 'qsfpdd/1' });
    const endKey = tracePortKey({ assignmentId: 'r3', placementId: 'sw1', portRef: 'qsfpdd/1' });
    useTraces.getState().add({
      id: 'trace-1',
      layoutId: 'dc-1',
      name: 'Row1-01 -> Row1-03',
      a: { assignmentId: 'r1' },
      b: { assignmentId: 'r3' },
      start: [startKey],
      links: [
        {
          a: startKey,
          b: endKey,
          kind: 'cross',
          mediaId: 'aec-400g-qsfpdd',
          cable: 'x/xc-1',
        },
      ],
    });
    expect(useTraces.getState().traces).toHaveLength(1);

    useTestStore.getState().remove('rackDesigns', 'edge-rack');

    const afterState = useTestStore.getState();
    expect(afterState.selected.designer).toBeUndefined();

    const afterProject = afterState.project;
    const lib = library(afterProject);
    const designs = (id: string) => afterProject.rackDesigns.find((d) => d.id === id);
    const updatedLayout = afterProject.layouts[0]!;

    expect(updatedLayout.assignments.map((a) => a.id)).toEqual(['r2', 'r3']);
    expect(updatedLayout.assignments.find((a) => a.id === 'r2')?.serves).toBeUndefined();
    expect(updatedLayout.crossCables).toEqual([]);
    expect(crossTraces(lib, designs, updatedLayout)).toEqual([]);
    expect(
      usedCrossEnds(updatedLayout, designs).has(
        crossEndKey({ assignmentId: 'r3', placementId: 'sw1', portRef: 'qsfpdd/1' }),
      ),
    ).toBe(false);
    expect(useTraces.getState().traces).toEqual([]);

    const metrics = computeDcMetrics(lib, designs, updatedLayout);
    expect(metrics.rackCount).toBe(2);
    expect(metrics.rows[0]!.tilesUsed).toBe(2);
    expect(tilesUsed(lib, designs, updatedLayout.assignments)).toBe(2);

    const plan = computeFloorPlan(updatedLayout);
    const rowHtml = renderToStaticMarkup(
      <svg>
        <RowDrawing
          lib={lib}
          designs={designs}
          layout={updatedLayout}
          row={updatedLayout.colos[0]!.rows[0]!}
          rect={plan.rects.get('row-1')!}
          powerW={metrics.rows[0]!.typicalW}
          onSelect={() => {}}
          onHeaderPointerDown={() => {}}
          onRackPointerDown={() => {}}
          onRackHover={() => {}}
        />
      </svg>,
    );
    expect(rowHtml).toContain('2/10 tiles');
    expect(rowHtml).not.toContain('Row1-01');

    const reassigned = assignTiles(lib, designs, updatedLayout, [{ rowId: 'row-1', tile: 0 }], 'peer-rack');
    expect(reassigned.ids).toHaveLength(1);
    expect(reassigned.skipped).toEqual([]);

    store.upsert('rackDesigns', rackDesign({ id: 'edge-rack', name: 'Replacement Edge Rack', templateId: netFrame.id, abbr: 'NEW' }));
    expect(useTestStore.getState().project.layouts[0]!.assignments.some((a) => a.designId === 'edge-rack')).toBe(false);
  });
});
