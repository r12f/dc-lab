import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TraceView } from '../../features/layout/trace-view';
import { useTraces } from '../../state/traces';
import { device, library, portGroup, project, rackDesign, rackFrame } from '../../test/builders';
import { clickButton, renderModule } from '../../test/ui';
import { compatibleCableAssemblies } from '../design/cabling';
import { newPlacement } from '../design/placement';
import type { RackDesign } from '../design/types';
import { newCable } from '../optics/factory';
import type { CableMedia } from '../optics/types';
import { assignTiles } from './assign';
import { planCrossCables } from './cross-cables';
import { newLayout } from './factory';
import { addRowAfter } from './insert';
import { reconcileTrace, traceDrawing, tracePortKey, traceTopology, type TopoTrace } from './topo-trace';
import type { DcLayout } from './types';

function build4xMpo12To6xMpo8Trunk(mapping: CableMedia['mapping'] = 'straight'): CableMedia {
  return {
    ...newCable('mpo12-4x-to-mpo8-6x-smf'),
    name: '4x MPO-12F to 6x MPO-8F SMF trunk (48F, Type B)',
    type: 'fiber-sm',
    fiberCount: 48,
    mapping,
    polarity: 'B',
    ends: {
      a: { count: 4, connector: 'MPO-12', gender: 'female', fibers: 12 },
      b: { count: 6, connector: 'MPO-8', gender: 'female', fibers: 8 },
    },
  };
}

afterEach(() => {
  useTraces.getState().clear();
  useTraces.getState().setHidePass(false);
});

describe('DC Layout Topo tracing for straight conversion trunks', () => {
  it('traces 8 links for in-rack, Port: any, cross-rack, single-port, and reconcileTrace flows', async () => {
    const frame = rackFrame({ id: 'rack-42', units: 42 });
    const osfpSwitch = device({
      id: 'sw-osfp',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', heatSink: 'IHS', count: 16, speedGbps: 800, lanes: 8 })],
    });
    const fiberHousing = device({
      id: 'fiber-housing',
      category: 'patch-panel',
      height: { units: 2 },
      ports: [
        portGroup({
          id: 'fc1',
          formFactor: 'MPO-8',
          count: 16,
          speedGbps: 0,
          lanes: 8,
          cableGender: 'female',
          passThrough: { rearId: 'rc1', rearLabel: 'Rear C1', rearCableGender: 'male' },
        }),
      ],
    });
    const trunk = build4xMpo12To6xMpo8Trunk('straight');
    const design = rackDesign({
      id: 'd-rack',
      name: 'New rack design',
      abbr: 'NRD',
      templateId: frame.id,
      placements: [
        newPlacement('pp1', fiberHousing.id, 'PP1', { kind: 'rack', position: 40, face: 'front' }),
        {
          ...newPlacement('sw1', osfpSwitch.id, 'SW1', { kind: 'rack', position: 20, face: 'front' }),
          groupSettings: { osfp: { opticId: 'osfp-800g-dr4-ihs' } },
        },
      ],
      cables: [
        {
          id: 'c1',
          mediaId: trunk.id,
          route: 'left',
          quantity: 1,
          from: [1, 2, 3, 4].map((i) => ({ placementId: 'sw1', portRef: `osfp/${i}` })),
          to: [1, 2, 3, 4, 5, 6].map((i) => ({ placementId: 'pp1', portRef: `fc1/${i}` })),
        },
      ],
    });

    const proj = project({ devices: [osfpSwitch, fiberHousing], racks: [frame], cableMedia: [trunk], rackDesigns: [design] });
    const lib = library(proj);
    const designs = (id: string) => (id === design.id ? design : undefined);

    const rowAdded = addRowAfter(newLayout('lay-1', 'Main DC'));
    const dcLayout: DcLayout = assignTiles(lib, designs, rowAdded.layout, [{ rowId: rowAdded.id!, tile: 0 }], design.id).layout;
    proj.layouts = [dcLayout];
    const rackId = dcLayout.assignments[0]!.id;

    const wholeTrace = traceTopology(lib, designs, dcLayout, { assignmentId: rackId });
    expect(wholeTrace.links).toHaveLength(8);
    expect(wholeTrace.links.map((l) => [l.a.split('#')[2], l.b.split('#')[2]])).toEqual([
      ['osfp/1', 'fc1/1'],
      ['osfp/1', 'fc1/2'],
      ['osfp/2', 'fc1/2'],
      ['osfp/2', 'fc1/3'],
      ['osfp/3', 'fc1/4'],
      ['osfp/3', 'fc1/5'],
      ['osfp/4', 'fc1/5'],
      ['osfp/4', 'fc1/6'],
    ]);

    const ppAllPicks = [1, 2, 3, 4, 5, 6].map((i) => ({ placementId: 'pp1', portRef: `fc1/${i}` }));
    const port1Component = traceTopology(lib, designs, dcLayout, {
      assignmentId: rackId,
      ports: [{ placementId: 'sw1', portRef: 'osfp/1' }],
    });
    expect(port1Component.links).toHaveLength(2);
    expect(port1Component.links.map((l) => (l.a.includes('#pp1#') ? l.a : l.b)).sort()).toEqual([
      tracePortKey({ assignmentId: rackId, placementId: 'pp1', portRef: 'fc1/1' }),
      tracePortKey({ assignmentId: rackId, placementId: 'pp1', portRef: 'fc1/2' }),
    ]);

    const port1ToPp = traceTopology(
      lib,
      designs,
      dcLayout,
      { assignmentId: rackId, ports: [{ placementId: 'sw1', portRef: 'osfp/1' }] },
      { assignmentId: rackId, ports: ppAllPicks },
    );
    expect(port1ToPp.links).toHaveLength(2);
    expect(port1ToPp.links.map((l) => (l.a.includes('#pp1#') ? l.a : l.b)).sort()).toEqual([
      tracePortKey({ assignmentId: rackId, placementId: 'pp1', portRef: 'fc1/1' }),
      tracePortKey({ assignmentId: rackId, placementId: 'pp1', portRef: 'fc1/2' }),
    ]);

    const port3ToPp = traceTopology(
      lib,
      designs,
      dcLayout,
      { assignmentId: rackId, ports: [{ placementId: 'sw1', portRef: 'osfp/3' }] },
      { assignmentId: rackId, ports: ppAllPicks },
    );
    expect(port3ToPp.links).toHaveLength(2);
    expect(port3ToPp.links.map((l) => (l.a.includes('#pp1#') ? l.a : l.b)).sort()).toEqual([
      tracePortKey({ assignmentId: rackId, placementId: 'pp1', portRef: 'fc1/4' }),
      tracePortKey({ assignmentId: rackId, placementId: 'pp1', portRef: 'fc1/5' }),
    ]);

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { LayoutModule } = await import('../../features/layout/layout-module');
    const view = await renderModule(<LayoutModule />, {
      project: proj,
      tab: 'layout',
      selected: { layout: dcLayout.id },
    });
    try {
      const { container } = view;

      clickButton(container, 'Tracing');
      clickButton(container, (el) => el.getAttribute('aria-label') === 'Reset zoom', 'Reset zoom');
      const tile = container.querySelector(`[data-rack-assignment="${rackId}"]`)!;
      expect(tile).toBeDefined();
      const svg = tile.closest('svg')!;
      act(() => {
        tile.dispatch('pointerdown', { button: 0, clientX: 10, clientY: 10 });
      });
      act(() => {
        svg.dispatch('pointerup', { button: 0, clientX: 10, clientY: 10 });
      });

      clickButton(container, 'Set A = C01-Row1-01');
      clickButton(container, '⌖ Trace');

      expect(container.textContent).toContain('8 links traced.');
      expect(container.textContent).not.toContain('24 links traced.');
      expect(container.textContent).toContain('C01-Row1-01 → all · 2 devices · 1 cables · 6 ports');
      expect(useTraces.getState().traces[0]?.links).toHaveLength(8);
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      errSpy.mockRestore();
    }

    const unboundDesign: RackDesign = {
      ...design,
      cables: [
        {
          id: 'c-any',
          mediaId: trunk.id,
          route: 'left',
          quantity: 2,
          from: [{ placementId: 'sw1', portRef: '' }],
          to: [{ placementId: 'pp1', portRef: '' }],
        },
      ],
    };
    expect(compatibleCableAssemblies(lib, unboundDesign)).toHaveLength(2);
    expect(
      traceTopology(lib, (id) => (id === unboundDesign.id ? unboundDesign : undefined), dcLayout, { assignmentId: rackId })
        .links,
    ).toHaveLength(16);

    const crossRackA = rackDesign({
      id: 'd-ca',
      abbr: 'HSR',
      templateId: frame.id,
      placements: [newPlacement('pp1', fiberHousing.id, 'PP1', { kind: 'rack', position: 40, face: 'front' })],
      crossRack: [1, 2, 3, 4, 5, 6].map((i) => ({ placementId: 'pp1', portRef: `fc1/${i}` })),
    });
    const crossRackB = rackDesign({
      id: 'd-cb',
      abbr: 'SWR',
      templateId: frame.id,
      placements: [
        {
          ...newPlacement('sw1', osfpSwitch.id, 'SW1', { kind: 'rack', position: 20, face: 'front' }),
          groupSettings: { osfp: { opticId: 'osfp-800g-dr4-ihs' } },
        },
      ],
      crossRack: [1, 2, 3, 4].map((i) => ({ placementId: 'sw1', portRef: `osfp/${i}` })),
    });
    const lookupCross = (id: string) =>
      id === crossRackA.id ? crossRackA : id === crossRackB.id ? crossRackB : undefined;
    let twoRackLayout = assignTiles(lib, lookupCross, rowAdded.layout, [{ rowId: rowAdded.id!, tile: 0 }], crossRackA.id).layout;
    twoRackLayout = assignTiles(lib, lookupCross, twoRackLayout, [{ rowId: rowAdded.id!, tile: 1 }], crossRackB.id).layout;
    const [rA, rB] = twoRackLayout.assignments;
    expect(
      planCrossCables(
        lib,
        lookupCross,
        twoRackLayout,
        [1, 2, 3, 4, 5, 6].map((i) => ({ assignmentId: rA!.id, placementId: 'pp1', portRef: `fc1/${i}` })),
        [1, 2, 3, 4].map((i) => ({ assignmentId: rB!.id, placementId: 'sw1', portRef: `osfp/${i}` })),
        trunk.id,
      ).error,
    ).toBeUndefined();

    const manualReversedCross: DcLayout = {
      ...twoRackLayout,
      crossCables: [
        {
          id: 'xc-rev',
          mediaId: trunk.id,
          from: [1, 2, 3, 4, 5, 6].map((i) => ({ assignmentId: rA!.id, placementId: 'pp1', portRef: `fc1/${i}` })),
          to: [1, 2, 3, 4].map((i) => ({ assignmentId: rB!.id, placementId: 'sw1', portRef: `osfp/${i}` })),
        },
      ],
    };
    expect(traceTopology(lib, lookupCross, manualReversedCross, { assignmentId: rA!.id }, { assignmentId: rB!.id }).links).toHaveLength(
      8,
    );
    expect(
      traceTopology(
        lib,
        lookupCross,
        manualReversedCross,
        { assignmentId: rA!.id, ports: [{ placementId: 'pp1', portRef: 'fc1/2' }] },
        { assignmentId: rB!.id },
      ).links,
    ).toHaveLength(2);

    const shuffleLib = library({ ...proj, cableMedia: [build4xMpo12To6xMpo8Trunk('shuffle')] });
    const shuffleRes = traceTopology(shuffleLib, designs, dcLayout, { assignmentId: rackId });
    expect(shuffleRes.links).toHaveLength(24);
    const savedShuffleTrace: TopoTrace = {
      id: 'tr-live',
      name: 'C01-Row1-01 → all',
      layoutId: dcLayout.id,
      a: { assignmentId: rackId },
      ...shuffleRes,
    };
    const reconciled = reconcileTrace(lib, designs, dcLayout, savedShuffleTrace);
    expect(reconciled?.links).toHaveLength(8);
    const drawnFromStale = traceDrawing(lib, designs, dcLayout, savedShuffleTrace);
    expect(drawnFromStale.edges).toHaveLength(1);
    expect(drawnFromStale.edges[0]).toMatchObject({ cables: 1, count: 6 });
    const traceSvg = renderToStaticMarkup(<TraceView lib={lib} designs={designs} layout={dcLayout} trace={reconciled!} />);
    expect(traceSvg).toContain('2 devices · 1 cables · 6 ports');
  });
});
