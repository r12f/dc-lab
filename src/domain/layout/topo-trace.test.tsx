import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TraceView } from '../../features/layout/trace-view';
import { useTraces } from '../../state/traces';
import { device, library, portGroup, project, rackDesign, rackFrame } from '../../test/builders';
import { cleanup, clickButton, renderModule } from '../../test/ui';
import { compatibleCableAssemblies } from '../design/cabling';
import { expandPlacements, newPlacement } from '../design/placement';
import type { RackDesign } from '../design/types';
import { newCable } from '../optics/factory';
import type { CableMedia } from '../optics/types';
import { assignTiles } from './assign';
import { crossRackLayout, planCrossCables } from './cross-cables';
import { newLayout } from './factory';
import { addRowAfter } from './insert';
import { type TopoTrace, bypassPassThrough, rackPortLayout, reconcileTrace, traceDrawing, tracePortKey, traceTopology } from './topo-trace';
import type { DcLayout } from './types';
import { BUILTIN_CATALOG } from '../../catalog';
import { computeCablingLayout } from '../../features/designer/cabling-view';
import { placementConnectors } from '../design/cable-assign';
import { toggleCrossRack } from '../design/cross-rack';
import type { PortFace } from '../device/types';
import { newSideElement } from '../rack/side-elements';
import type { DesignLookup } from './tiles';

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
  cleanup();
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

describe('rackPortLayout and pass-through tracing', () => {
  const passPanel = device({
    id: 'pp-pass',
    category: 'patch-panel',
    ports: [
      portGroup({
        id: 'mpo',
        label: 'MPO',
        formFactor: 'MPO-12',
        count: 4,
        speedGbps: 0,
        lanes: 12,
        cableGender: 'female',
        passThrough: { rearId: 'mpo-r', rearLabel: 'MPO (rear)', rearCableGender: 'female' },
      }),
    ],
  });
  const sidepodPanel = device({ ...passPanel, id: 'spp-pass', category: 'sidepod-patch-panel' });

  it('groups rear-mounted rail devices and single-face side-element devices under physical rack faces matching Cabling view', () => {
    const base = BUILTIN_CATALOG.racks.find((r) => r.id === 'network-48ru-600-sidepods')!;
    const splitRack = rackFrame({
      ...structuredClone(base),
      id: 'split-face-sidepods',
      sideElements: base.sideElements.map((el) => {
        if (el.id === 'sidepod-l') return { ...el, faces: 'front' };
        if (el.id === 'sidepod-r') return { ...el, faces: 'rear' };
        return el;
      }),
    });
    const lib = library({ devices: [passPanel, sidepodPanel], racks: [splitRack] });

    const baseSfr = rackDesign({
      id: 'sfr',
      templateId: splitRack.id,
      placements: [
        newPlacement('spp1', sidepodPanel.id, 'SPP1', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
        newPlacement('spp2', sidepodPanel.id, 'SPP2', { kind: 'side', elementId: 'sidepod-r', slot: 1 }),
        newPlacement('pp1', passPanel.id, 'PP1', { kind: 'rack', position: 48, face: 'rear' }),
      ],
    });
    const sfr: RackDesign = {
      ...baseSfr,
      crossRack: toggleCrossRack(
        baseSfr,
        [
          { placementId: 'spp1', portRef: 'mpo/1', connector: 1 },
          { placementId: 'spp1', portRef: 'mpo-r/1', connector: 1 },
          { placementId: 'pp1', portRef: 'mpo-r/1', connector: 1 },
          { placementId: 'pp1', portRef: 'mpo/1', connector: 1 },
          { placementId: 'spp2', portRef: 'mpo/1', connector: 1 },
          { placementId: 'spp2', portRef: 'mpo-r/1', connector: 1 },
        ],
        lib,
      ).crossRack,
    };

    const cabling = computeCablingLayout(lib, sfr, ['front', 'rear']);
    const cablingByFace = (face: PortFace) =>
      cabling.devices
        .filter((d) => d.face === face)
        .map((d) => [d.p.label, [...new Set(d.legs.map((l) => l.ep.portRef.split('/')[0]!))]] as const);
    expect(cablingByFace('front')).toEqual([['PP1', ['mpo-r']], ['SPP1', ['mpo', 'mpo-r']]]);
    expect(cablingByFace('rear')).toEqual([['PP1', ['mpo']], ['SPP2', ['mpo', 'mpo-r']]]);

    expect(crossRackLayout(lib, sfr).map((d) => [d.placement.label, d.faces.map((f) => [f.face, f.groups.map((g) => g.group.id)])])).toEqual([
      ['PP1', [['front', ['mpo-r']], ['rear', ['mpo']]]],
      ['SPP1', [['front', ['mpo', 'mpo-r']]]],
      ['SPP2', [['rear', ['mpo', 'mpo-r']]]],
    ]);

    const traceDevs = rackPortLayout(lib, sfr);
    expect(traceDevs.map((d) => [d.placement.label, d.faces.map((f) => [f.face, f.groups.map((g) => g.id)])])).toEqual([
      ['PP1', [['front', ['mpo-r']], ['rear', ['mpo']]]],
      ['SPP1', [['front', ['mpo', 'mpo-r']]]],
      ['SPP2', [['rear', ['mpo', 'mpo-r']]]],
    ]);

    for (const p of expandPlacements(lib, sfr)) {
      const td = traceDevs.find((d) => d.placement.id === p.id)!;
      for (const face of ['front', 'rear'] as const) {
        const fromTraceLayout = (td.faces.find((f) => f.face === face)?.groups ?? []).flatMap((g) =>
          Array.from({ length: g.count }, (_, i) => `${g.id}/${i + 1}`),
        );
        const fromConnectors = placementConnectors(lib, sfr, p, face).map((e) => e.portRef);
        expect(fromTraceLayout, `${p.label} ${face}`).toEqual(fromConnectors);
      }
    }
  });

  it('orders multi-row mirrored rear pass-through groups and flips repeatable rear-mounted servers and single-face side slots', () => {
    const base = BUILTIN_CATALOG.racks.find((r) => r.id === 'network-48ru-600-sidepods')!;
    const holderFront = { ...newSideElement('holder-l', 'patch-panel-holder', 'left', { depthMm: 1200, units: 48 }), faces: 'front' as const };
    const customRack = rackFrame({
      ...structuredClone(base),
      id: 'rack-mixed',
      sideElements: [
        ...base.sideElements.map((el) => {
          if (el.id === 'pdu-bay-l') return { ...el, faces: 'front' as const };
          if (el.id === 'pdu-bay-r') return { ...el, faces: 'rear' as const };
          return el;
        }),
        holderFront,
      ],
    });
    const repSrv = device({
      id: 'rep-srv',
      category: 'server',
      height: { units: 2 },
      repeatable: true,
      psus: { count: 2, inlet: 'C14', ratedW: 800 },
      ports: [
        portGroup({ id: 'qsfp28', formFactor: 'QSFP28', count: 2, speedGbps: 100, lanes: 4, face: 'front' }),
        portGroup({ id: 'bmc', role: 'mgmt', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1, face: 'front' }),
      ],
    });
    const twoRowHousing = device({
      id: 'fh-2row',
      category: 'patch-panel',
      height: { units: 2 },
      ports: [
        portGroup({ id: 'ft1', formFactor: 'MMC-16', count: 2, speedGbps: 0, lanes: 16, faceRow: 0, cableGender: 'male', passThrough: { rearId: 'rt1', rearLabel: 'RT1', rearCableGender: 'female' } }),
        portGroup({ id: 'ft2', formFactor: 'MMC-16', count: 2, speedGbps: 0, lanes: 16, faceRow: 0, cableGender: 'male', passThrough: { rearId: 'rt2', rearLabel: 'RT2', rearCableGender: 'female' } }),
        portGroup({ id: 'fb1', formFactor: 'MMC-16', count: 2, speedGbps: 0, lanes: 16, faceRow: 1, cableGender: 'male', passThrough: { rearId: 'rb1', rearLabel: 'RB1', rearCableGender: 'female' } }),
        portGroup({ id: 'fb2', formFactor: 'MMC-16', count: 2, speedGbps: 0, lanes: 16, faceRow: 1, cableGender: 'male', passThrough: { rearId: 'rb2', rearLabel: 'RB2', rearCableGender: 'female' } }),
      ],
    });
    const pdu0u = device({
      id: 'pdu-0u',
      category: 'pdu',
      height: { units: 0 },
      ports: [portGroup({ id: 'bank-a', role: 'outlet', formFactor: 'C13', count: 6 })],
    });
    const lib = library({ devices: [repSrv, twoRowHousing, sidepodPanel, pdu0u], racks: [customRack] });

    const design = rackDesign({
      id: 'd-mixed',
      templateId: customRack.id,
      placements: [
        { ...newPlacement('srv', repSrv.id, 'SRV1', { kind: 'rack', position: 1, face: 'rear' }), repeat: 2 },
        newPlacement('fh-rail', twoRowHousing.id, 'FH1', { kind: 'rack', position: 45, face: 'rear' }),
        newPlacement('fh-holder', twoRowHousing.id, 'FH2', { kind: 'side', elementId: 'holder-l', slot: 1 }),
        newPlacement('spp3', sidepodPanel.id, 'SPP3', { kind: 'side', elementId: 'sidepod-r', slot: 1 }),
        newPlacement('pdu-f', pdu0u.id, 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
        newPlacement('pdu-r', pdu0u.id, 'PDU2', { kind: 'side', elementId: 'pdu-bay-r', slot: 1 }),
      ],
    });

    const byLabel = new Map(rackPortLayout(lib, design).map((d) => [d.placement.label, d.faces]));
    for (const label of ['SRV1', 'SRV2']) {
      const faces = byLabel.get(label)!;
      expect(faces.find((f) => f.face === 'front')!.groups.map((g) => g.id)).toEqual(['psu']);
      expect(faces.find((f) => f.face === 'rear')!.groups.map((g) => g.id)).toEqual(['qsfp28', 'bmc']);
    }

    const fh1 = byLabel.get('FH1')!;
    expect(fh1.find((f) => f.face === 'front')!.groups.map((g) => g.id)).toEqual(['rt2', 'rt1', 'rb2', 'rb1']);
    expect(fh1.find((f) => f.face === 'rear')!.groups.map((g) => g.id)).toEqual(['ft1', 'ft2', 'fb1', 'fb2']);

    const fh2 = byLabel.get('FH2')!;
    expect(fh2.map((f) => f.face)).toEqual(['front']);
    expect(fh2[0]!.groups.map((g) => g.id)).toEqual(['ft1', 'ft2', 'fb1', 'fb2', 'rt2', 'rt1', 'rb2', 'rb1']);

    expect(byLabel.get('SPP3')!.map((f) => [f.face, f.groups.map((g) => g.id)])).toEqual([
      ['front', ['mpo']],
      ['rear', ['mpo-r']],
    ]);
    expect(byLabel.get('PDU1')!.map((f) => [f.face, f.groups.map((g) => g.id)])).toEqual([['front', ['bank-a']]]);
    expect(byLabel.get('PDU2')!.map((f) => [f.face, f.groups.map((g) => g.id)])).toEqual([['rear', ['bank-a']]]);
  });

  it('traces and collapses pass-through paths across non-initial rear trunk cassettes', () => {
    const srv = device({
      id: 'srv-4x800',
      category: 'server',
      height: { units: 4 },
      ports: [portGroup({ id: 'be', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8, face: 'rear' })],
    });
    const mpo8Housing = device({
      id: 'fh-mpo8',
      category: 'patch-panel',
      height: { units: 2 },
      ports: [
        portGroup({ id: 'fc1', formFactor: 'MPO-8', count: 12, speedGbps: 0, lanes: 8, cableGender: 'female', passThrough: { rearId: 'rc1', rearLabel: 'RC1', rearCableGender: 'male' } }),
        portGroup({ id: 'fc2', formFactor: 'MPO-8', count: 12, speedGbps: 0, lanes: 8, cableGender: 'female', passThrough: { rearId: 'rc2', rearLabel: 'RC2', rearCableGender: 'male' } }),
      ],
    });
    const lib = library({ devices: [srv, mpo8Housing] });

    const rearCassette2 = [7, 8, 9, 10].map((i) => ({ placementId: 'pp1', portRef: `rc1/${i}`, connector: 1 }));
    const rearCol2 = [1, 2, 3, 4].map((i) => ({ placementId: 'pp1', portRef: `rc2/${i}`, connector: 1 }));
    const housingRack = rackDesign({
      id: 'housing-rack',
      templateId: 'network-48ru-600',
      placements: [
        { ...newPlacement('srv1', srv.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }), groupSettings: { be: { reach: 'DR4' } } },
        { ...newPlacement('srv2', srv.id, 'SRV2', { kind: 'rack', position: 9, face: 'front' }), groupSettings: { be: { reach: 'DR4' } } },
        newPlacement('pp1', mpo8Housing.id, 'PP1', { kind: 'rack', position: 45, face: 'front' }),
      ],
      crossRack: [...rearCassette2, ...rearCol2],
      cables: [
        { id: 'c-srv1', mediaId: 'mpo8-smf', from: [{ placementId: 'srv1', portRef: '' }], to: [{ placementId: 'pp1', portRef: '' }], route: 'left', quantity: 4 },
        { id: 'c-srv2', mediaId: 'mpo8-smf', from: [{ placementId: 'pp1', portRef: '' }], to: [{ placementId: 'srv2', portRef: '' }], route: 'right', quantity: 4 },
      ],
    });

    const rowRes = addRowAfter(newLayout('dc-hsr', 'Hall HSR'));
    const lookup: DesignLookup = (id) => (id === housingRack.id ? housingRack : undefined);
    const twoHsr = assignTiles(lib, lookup, rowRes.layout, [{ rowId: rowRes.id!, tile: 0 }, { rowId: rowRes.id!, tile: 1 }], housingRack.id).layout;
    const [hr1, hr2] = twoHsr.assignments;
    const allRearTrunkRefs = [...rearCassette2, ...rearCol2].map((e) => e.portRef);
    const hsrLayout: DcLayout = {
      ...twoHsr,
      crossCables: [
        {
          id: 'trunk-non-initial',
          mediaId: 'mpo8-160f-trunk-smf',
          from: allRearTrunkRefs.map((portRef) => ({ assignmentId: hr1!.id, placementId: 'pp1', portRef, connector: 1 })),
          to: allRearTrunkRefs.map((portRef) => ({ assignmentId: hr2!.id, placementId: 'pp1', portRef, connector: 1 })),
        },
      ],
    };

    const traced = traceTopology(lib, lookup, hsrLayout, { assignmentId: hr1!.id }, { assignmentId: hr2!.id });
    const bypassed = bypassPassThrough(lib, traced.links, lookup, hsrLayout);
    expect(bypassed).toHaveLength(8);
    expect(bypassed.every((l) => l.kind === 'cross')).toBe(true);

    const traceObj: TopoTrace = { id: 't-hsr', name: 'C01-Row1-01 → C01-Row1-02', layoutId: hsrLayout.id, a: { assignmentId: hr1!.id }, b: { assignmentId: hr2!.id }, ...traced };
    const shownSvg = renderToStaticMarkup(<TraceView lib={lib} designs={lookup} layout={hsrLayout} trace={traceObj} />);
    expect(shownSvg).toContain('6 devices · 17 cables · 24 ports');

    const hiddenDraw = traceDrawing(lib, lookup, hsrLayout, traceObj, new Set(), true);
    expect(hiddenDraw.nodes.map((n) => n.label).sort()).toEqual(['SRV1', 'SRV1', 'SRV2', 'SRV2']);
    expect(hiddenDraw.edges).toMatchObject([{ cables: 4, count: 4, kinds: ['cross'] }, { cables: 4, count: 4, kinds: ['cross'] }]);
  });
});
