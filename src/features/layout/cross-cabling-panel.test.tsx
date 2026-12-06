import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { toggleCrossRack } from '../../domain/design/cross-rack';
import { newPlacement } from '../../domain/design/placement';
import { assignTiles } from '../../domain/layout/assign';
import { planCrossCables } from '../../domain/layout/cross-cables';
import { newLayout, withColo } from '../../domain/layout/factory';
import { addRowAfter } from '../../domain/layout/insert';
import type { DcLayout } from '../../domain/layout/types';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { CrossCablingPanel } from './cross-cabling-panel';
import { TracePanel } from './trace-panel';

describe('CrossCablingPanel and TracePanel rendering', () => {
  const swOsfp = device({
    id: 'sw-osfp',
    ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
  });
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

  it('marks over-length cable options and surfaces over-length cross-rack warnings', () => {
    const lib = library({ devices: [swOsfp] });
    const rack = rackDesign({
      id: 'net-42',
      templateId: 'network-42ru-600',
      placements: [newPlacement('sw1', swOsfp.id, 'SW1', { kind: 'rack', position: 20, face: 'front' })],
    });
    rack.crossRack = toggleCrossRack(rack, [{ placementId: 'sw1', portRef: 'osfp/3' }], lib).crossRack;
    const designs = (id: string) => (id === rack.id ? rack : undefined);
    const baseRow = addRowAfter(newLayout('dc-1', 'Hall 1'));
    const rowId = baseRow.id!;
    const layout: DcLayout = {
      ...withColo(baseRow.layout, { rows: baseRow.layout.colos[0]!.rows.map((r) => (r.id === rowId ? { ...r, tileCount: 20 } : r)) }),
      assignments: [
        { id: 'r2', rowId, startTile: 1, designId: rack.id, label: 'Row1-02' },
        { id: 'r16', rowId, startTile: 15, designId: rack.id, label: 'Row1-16' },
      ],
    };
    const planned = planCrossCables(
      lib,
      designs,
      layout,
      [{ assignmentId: 'r2', placementId: 'sw1', portRef: 'osfp/3' }],
      [{ assignmentId: 'r16', placementId: 'sw1', portRef: 'osfp/3' }],
      'dac-800g',
    );
    const wired: DcLayout = { ...layout, crossCables: [{ id: 'xc-1', ...planned.cables[0]! }] };

    const html = renderToStaticMarkup(
      <CrossCablingPanel lib={lib} designs={designs} layout={wired} sides={{ a: 'r2', b: 'r16' }} onSides={() => {}} onChange={() => {}} />,
    );
    expect(html).toContain('13 m route');
    expect(html).toContain('800G OSFP DAC (max 2 m &lt; 13 m)');
    expect(html).toContain('Row1-02 ↔ Row1-16: 800G OSFP DAC length 13 m exceeds max 2 m');
  });

  it('renders explicit front and rear physical rack face labels in CrossCablingPanel and TracePanel', () => {
    const base = BUILTIN_CATALOG.racks.find((r) => r.id === 'network-48ru-600-sidepods')!;
    const splitRack = rackFrame({
      ...structuredClone(base),
      id: 'split-face',
      sideElements: base.sideElements.map((el) => {
        if (el.id === 'sidepod-l') return { ...el, faces: 'front' };
        if (el.id === 'sidepod-r') return { ...el, faces: 'rear' };
        return el;
      }),
    });
    const lib = library({ devices: [passPanel, sidepodPanel], racks: [splitRack] });
    const sfr = rackDesign({
      id: 'sfr',
      templateId: splitRack.id,
      placements: [
        newPlacement('spp1', sidepodPanel.id, 'SPP1', { kind: 'side', elementId: 'sidepod-l', slot: 1 }),
        newPlacement('spp2', sidepodPanel.id, 'SPP2', { kind: 'side', elementId: 'sidepod-r', slot: 1 }),
        newPlacement('pp1', passPanel.id, 'PP1', { kind: 'rack', position: 48, face: 'rear' }),
      ],
      crossRack: [
        { placementId: 'spp1', portRef: 'mpo/1', connector: 1 },
        { placementId: 'pp1', portRef: 'mpo-r/1', connector: 1 },
        { placementId: 'pp1', portRef: 'mpo/1', connector: 1 },
        { placementId: 'spp2', portRef: 'mpo/1', connector: 1 },
      ],
    });
    const rowAdded = addRowAfter(newLayout('dc-sfr', 'Split-Face Hall'));
    const dcLayout = assignTiles(lib, (id) => (id === sfr.id ? sfr : undefined), rowAdded.layout, [{ rowId: rowAdded.id!, tile: 0 }], sfr.id).layout;
    const rackId = dcLayout.assignments[0]!.id;

    const crossHtml = renderToStaticMarkup(
      <CrossCablingPanel lib={lib} designs={(id) => (id === sfr.id ? sfr : undefined)} layout={dcLayout} sides={{ a: rackId }} onSides={() => {}} onChange={() => {}} />,
    );
    expect(crossHtml).toContain('<div class="muted cross-face-name">front</div>');
    expect(crossHtml).toContain('<div class="muted cross-face-name">rear</div>');

    const oneFace = { ...sfr, crossRack: [{ placementId: 'pp1', portRef: 'mpo-r/1', connector: 1 }] };
    const oneFaceHtml = renderToStaticMarkup(
      <CrossCablingPanel
        lib={lib}
        designs={(id) => (id === oneFace.id ? oneFace : undefined)}
        layout={{ ...dcLayout, assignments: [{ ...dcLayout.assignments[0]!, designId: oneFace.id }] }}
        sides={{ a: rackId }}
        onSides={() => {}}
        onChange={() => {}}
      />,
    );
    expect(oneFaceHtml).toContain('<div class="cross-device-name">PP1</div><div class="cross-face"><div class="muted cross-face-name">front</div>');
    expect(oneFaceHtml).not.toContain('<div class="muted cross-face-name">rear</div>');

    const traceHtml = renderToStaticMarkup(
      <TracePanel lib={lib} designs={(id) => (id === sfr.id ? sfr : undefined)} layout={dcLayout} sides={{ a: { assignmentId: rackId } }} onSides={() => {}} />,
    );
    expect(traceHtml).toContain('PP1</button><div class="cross-face"><div class="muted cross-face-name">front</div><div class="cross-face-groups"><div class="cross-group"><div class="muted">MPO (rear)</div>');
    expect(traceHtml).toContain('SPP1</button><div class="cross-face"><div class="muted cross-face-name">front</div>');
    expect(traceHtml).toContain('SPP2</button><div class="cross-face"><div class="muted cross-face-name">rear</div>');
  });
});
