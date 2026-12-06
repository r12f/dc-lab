import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { applicableCables, planAssignments, planCable } from '../domain/design/cable-assign';
import { toggleCrossRack } from '../domain/design/cross-rack';
import { newPlacement } from '../domain/design/placement';
import type { RackDesign } from '../domain/design/types';
import { applicableCrossCables, crossRackLayout, planCrossCables, pruneCrossCables } from '../domain/layout/cross-cables';
import { newLayout } from '../domain/layout/factory';
import { addRowAfter } from '../domain/layout/insert';
import { normalizeTracePicks, rackPortLayout, sidePorts, traceDrawing, traceTopology } from '../domain/layout/topo-trace';
import type { DcLayout } from '../domain/layout/types';
import { newSideElement } from '../domain/rack/side-elements';
import { CablingView, computeCablingLayout } from '../features/designer/cabling-view';
import { EndpointEditor } from '../features/designer/endpoint-editor';
import type { DesignEditor } from '../features/designer/use-design-editor';
import { CrossCablingPanel } from '../features/layout/cross-cabling-panel';
import { TracePanel } from '../features/layout/trace-panel';
import { device, library, portGroup, rackDesign, rackFrame } from '../test/builders';

const noopEditor: DesignEditor = {
  addDevice: () => ({}),
  moveTo: () => undefined,
  setRepeat: () => undefined,
  updatePlacement: () => {},
  duplicatePlacement: () => ({}),
  removePlacement: () => {},
  addCable: () => '',
  addCables: () => [],
  updateCable: () => {},
  removeCable: () => {},
  setCrossRack: () => {},
  rename: () => {},
  setAbbr: () => {},
  pickBomItem: () => {},
  setSiAdjustable: () => {},
};

describe('Unmounted placement exclusion across cabling and tracing', () => {
  it('excludes unmounted placements from CablingView, EndpointEditor, CrossCablingPanel, TracePanel, and planners', () => {
    const shrunkRack = rackFrame({
      id: 'rk-shrunk-32',
      units: 32,
      sideElements: [newSideElement('sidepod-left', 'sidepod', 'left', { depthMm: 1000, units: 32 })],
    });
    const peerRack = rackFrame({ id: 'rk-peer-42', units: 42 });
    const sw = device({
      id: 'sw-osfp-unm',
      name: '64x800G OSFP Switch (2PSU)',
      category: 'switch',
      height: { units: 2 },
      psus: { count: 2, inlet: 'C20', ratedW: 2000 },
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 8, speedGbps: 800, lanes: 8 })],
    });
    const pdu = device({
      id: 'pdu-0u-unm',
      name: '0U Vertical PDU',
      category: 'pdu',
      height: { units: 0 },
      ports: [portGroup({ id: 'bank-a', role: 'outlet', formFactor: 'C19', count: 6, bank: 'A', phase: 'L1', breakerA: 20 })],
    });
    const lib = library({ racks: [shrunkRack, peerRack], devices: [sw, pdu] });

    const design = rackDesign({
      id: 'compute-rack',
      name: 'Compute Rack',
      abbr: 'CMP',
      templateId: shrunkRack.id,
      placements: [
        newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 41, face: 'front' }),
        newPlacement('sw2', sw.id, 'SW2', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('pdu1', pdu.id, 'PDU1', { kind: 'side', elementId: 'sidepod-left', slot: 1 }),
        newPlacement('pdu2', pdu.id, 'PDU2', { kind: 'side', elementId: 'sidepod-left', slot: 2 }),
      ],
      crossRack: [
        { placementId: 'sw1', portRef: 'osfp/1' },
        { placementId: 'sw2', portRef: 'osfp/1' },
      ],
    });

    const cLayout = computeCablingLayout(lib, design, ['front', 'rear']);
    expect(cLayout.devices.map((d) => `${d.face}:${d.p.label}`)).toEqual(['front:PDU1', 'front:SW2', 'rear:SW2']);
    expect(cLayout.cross.size).toBe(1);
    expect([...cLayout.cross]).toEqual(['sw2|osfp/1|']);

    const cablingHtml = renderToStaticMarkup(
      <CablingView lib={lib} design={design} editor={noopEditor} onSelectCable={() => {}} />,
    );
    expect(cablingHtml).toContain('⚠ 2 unmounted (SW1, PDU2) — remount in Elevation');
    expect(cablingHtml).toContain('>SW2<');
    expect(cablingHtml).toContain('>PDU1<');
    expect(cablingHtml).not.toContain('>SW1<');
    expect(cablingHtml).not.toContain('>PDU2<');

    expect(
      planAssignments(lib, design, [{ placementId: 'sw1', portRef: 'osfp/2' }], [{ placementId: 'sw2', portRef: 'osfp/2' }], 'dac-800g', 'auto').error,
    ).toBe('SW1 is unmounted');
    expect(
      planCable(lib, design, [{ placementId: 'sw1', portRef: 'osfp/2' }], [{ placementId: 'sw2', portRef: 'osfp/2' }], 'dac-800g', 'auto').error,
    ).toBe('SW1 is unmounted');
    expect(
      applicableCables(lib, design, [{ placementId: 'sw1', portRef: 'osfp/2' }], [{ placementId: 'sw2', portRef: 'osfp/2' }]),
    ).toEqual([]);
    expect(toggleCrossRack(design, [{ placementId: 'sw1', portRef: 'osfp/3' }], lib).error).toBe('SW1 is unmounted');
    expect(toggleCrossRack(design, [{ placementId: 'sw1', portRef: 'osfp/1' }], lib).error).toBeUndefined();

    const mountedEpHtml = renderToStaticMarkup(
      <EndpointEditor lib={lib} design={design} label="A" value={{ placementId: 'sw2', portRef: 'osfp/2' }} onChange={() => {}} />,
    );
    expect(mountedEpHtml).toContain('SW2 ·');
    expect(mountedEpHtml).toContain('PDU1 ·');
    expect(mountedEpHtml).not.toContain('SW1 ·');
    expect(mountedEpHtml).not.toContain('PDU2 ·');

    const unmountedEpHtml = renderToStaticMarkup(
      <EndpointEditor lib={lib} design={design} label="A" value={{ placementId: 'sw1', portRef: 'osfp/2' }} onChange={() => {}} />,
    );
    expect(unmountedEpHtml).toContain('SW1 · 64x800G OSFP Switch (2PSU) (unmounted)');

    expect(crossRackLayout(lib, design).map((d) => d.placement.label)).toEqual(['SW2']);

    const peerDesign = rackDesign({
      id: 'peer-rack',
      name: 'Peer Rack',
      abbr: 'PER',
      templateId: peerRack.id,
      placements: [newPlacement('peer-sw', sw.id, 'TOR1', { kind: 'rack', position: 1, face: 'front' })],
      crossRack: [
        { placementId: 'peer-sw', portRef: 'osfp/1' },
        { placementId: 'peer-sw', portRef: 'osfp/2' },
      ],
    });
    const designs = (id: string) => (id === design.id ? design : id === peerDesign.id ? peerDesign : undefined);
    const rowAdded = addRowAfter(newLayout('dc1', 'DC 1'));
    const rowId = rowAdded.id!;
    const dcLayout: DcLayout = {
      ...rowAdded.layout,
      assignments: [
        { id: 'r1', rowId, startTile: 0, designId: design.id, label: 'R1' },
        { id: 'r2', rowId, startTile: 1, designId: peerDesign.id, label: 'R2' },
      ],
      crossCables: [
        {
          id: 'xc-unmounted',
          mediaId: 'aec-800g',
          from: [{ assignmentId: 'r1', placementId: 'sw1', portRef: 'osfp/1' }],
          to: [{ assignmentId: 'r2', placementId: 'peer-sw', portRef: 'osfp/1' }],
        },
        {
          id: 'xc-mounted',
          mediaId: 'aec-800g',
          from: [{ assignmentId: 'r1', placementId: 'sw2', portRef: 'osfp/1' }],
          to: [{ assignmentId: 'r2', placementId: 'peer-sw', portRef: 'osfp/2' }],
        },
      ],
    };

    expect(pruneCrossCables(designs, dcLayout, lib).crossCables?.map((c) => c.id)).toEqual(['xc-mounted']);
    expect(
      applicableCrossCables(
        lib,
        designs,
        dcLayout,
        [{ assignmentId: 'r1', placementId: 'sw1', portRef: 'osfp/1' }],
        [{ assignmentId: 'r2', placementId: 'peer-sw', portRef: 'osfp/1' }],
      ),
    ).toEqual([]);
    expect(
      planCrossCables(
        lib,
        designs,
        dcLayout,
        [{ assignmentId: 'r1', placementId: 'sw1', portRef: 'osfp/1' }],
        [{ assignmentId: 'r2', placementId: 'peer-sw', portRef: 'osfp/1' }],
        'aec-800g',
      ).error,
    ).toMatch(/does not fit/);

    const crossPanelHtml = renderToStaticMarkup(
      <CrossCablingPanel
        lib={lib}
        designs={designs}
        layout={dcLayout}
        sides={{ a: 'r1', b: 'r2' }}
        onSides={() => {}}
        onChange={() => {}}
      />,
    );
    expect(crossPanelHtml).toContain('SW2');
    expect(crossPanelHtml).not.toContain('SW1');

    expect(rackPortLayout(lib, design).map((d) => d.placement.label)).toEqual(['SW2', 'PDU1']);
    expect(
      normalizeTracePicks(lib, design, [
        { placementId: 'sw1', portRef: 'osfp/1' },
        { placementId: 'sw2', portRef: 'osfp/1' },
      ]),
    ).toEqual([{ placementId: 'sw2', portRef: 'osfp/1' }]);
    const r1WholePorts = sidePorts(lib, designs, dcLayout, { assignmentId: 'r1' });
    expect(r1WholePorts.length).toBeGreaterThan(0);
    expect(r1WholePorts.every((k) => k.startsWith('r1#sw2#') || k.startsWith('r1#pdu1#'))).toBe(true);

    const designWithBrokenInRack: RackDesign = {
      ...design,
      cables: [
        {
          id: 'c-broken',
          mediaId: 'dac-800g',
          route: 'left',
          quantity: 1,
          from: [{ placementId: 'sw1', portRef: 'osfp/2' }],
          to: [{ placementId: 'sw2', portRef: 'osfp/2' }],
        },
      ],
    };
    const designsWithBroken = (id: string) =>
      id === design.id ? designWithBrokenInRack : id === peerDesign.id ? peerDesign : undefined;
    const traced = traceTopology(lib, designsWithBroken, dcLayout, { assignmentId: 'r1' });
    expect(traced.links.some((l) => l.a.includes('#sw1#') || l.b.includes('#sw1#'))).toBe(false);
    expect(
      traceDrawing(
        lib,
        designsWithBroken,
        dcLayout,
        { id: 't1', name: 'R1 → all', layoutId: dcLayout.id, a: { assignmentId: 'r1' }, ...traced },
        new Set(),
        false,
      ).nodes.map((n) => n.label),
    ).toEqual(['SW2', 'TOR1']);

    const tracePanelHtml = renderToStaticMarkup(
      <TracePanel lib={lib} designs={designs} layout={dcLayout} sides={{ a: { assignmentId: 'r1' } }} onSides={() => {}} />,
    );
    expect(tracePanelHtml).toContain('SW2');
    expect(tracePanelHtml).toContain('PDU1');
    expect(tracePanelHtml).not.toContain('SW1');
    expect(tracePanelHtml).not.toContain('PDU2');
  });
});
