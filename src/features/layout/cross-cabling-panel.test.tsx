import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { toggleCrossRack } from '../../domain/design/cross-rack';
import { newPlacement } from '../../domain/design/placement';
import type { RackDesign } from '../../domain/design/types';
import { assignTiles } from '../../domain/layout/assign';
import { applicableCrossCables, crossRackLayout, estimateRackPairLengthM, planCrossCables } from '../../domain/layout/cross-cables';
import { newLayout, withColo } from '../../domain/layout/factory';
import { addAisleAfter, addRowAfter, addTrayOver } from '../../domain/layout/insert';
import { traceTopology } from '../../domain/layout/topo-trace';
import type { CrossRackCable, DcLayout } from '../../domain/layout/types';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { FakeElement } from '../../test/dom';
import { click, render, setSelectValue } from '../../test/ui';
import { CrossCablingPanel, type CrossSides } from './cross-cabling-panel';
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

describe('CrossCablingPanel interactive sweep and port warnings', () => {
  it('keeps compatible cables selectable and reports mismatch and occupied-port warnings during interactive sweeps', async () => {
    const frame = rackFrame({ id: 'rack-42', units: 42 });
    const qsfp28Switch = device({
      id: 'sw-q28',
      ports: [portGroup({ id: 'qsfp28', formFactor: 'QSFP28', count: 8, speedGbps: 100, lanes: 4 })],
    });
    const lib = library({ devices: [qsfp28Switch], racks: [frame] });

    const design = rackDesign({
      id: 'd-repro',
      templateId: frame.id,
      placements: [newPlacement('sw2', qsfp28Switch.id, 'SW2', { kind: 'rack', position: 2, face: 'front' })],
      crossRack: [5, 6, 7, 8].map((i) => ({ placementId: 'sw2', portRef: `qsfp28/${i}` })),
    });
    const designs = (id: string) => (id === design.id ? design : undefined);
    const rowAdded = addRowAfter(newLayout('dc-repro', 'New layout'));
    let liveLayout: DcLayout = assignTiles(
      lib,
      designs,
      rowAdded.layout,
      [
        { rowId: rowAdded.id!, tile: 0 },
        { rowId: rowAdded.id!, tile: 3 },
      ],
      design.id,
    ).layout;
    let sides: CrossSides = {
      a: liveLayout.assignments[0]!.id,
      b: liveLayout.assignments[1]!.id,
    };

    const makePanel = () => (
      <CrossCablingPanel
        lib={lib}
        designs={designs}
        layout={liveLayout}
        sides={sides}
        onSides={(next) => {
          sides = next;
          view.rerender(makePanel());
        }}
        onChange={(crossCables: CrossRackCable[]) => {
          liveLayout = { ...liveLayout, crossCables };
          view.rerender(makePanel());
        }}
      />
    );

    const view = await render(makePanel());
    const { doc, container } = view;

    const sideCols = () => container.queryAll((el) => el.classList.contains('cross-side'));
    const findCrossPort = (sideIdx: 0 | 1, labelText: string) => {
      const btn = sideCols()[sideIdx]!.queryAll(
        (el) => el.tagName === 'BUTTON' && el.classList.contains('cross-port') && el.textContent === labelText,
      )[0];
      expect(btn, `missing cross-port button ${labelText} on side ${sideIdx}`).toBeDefined();
      return btn!;
    };
    const clickCrossPort = (sideIdx: 0 | 1, labelText: string) => {
      const btn = findCrossPort(sideIdx, labelText);
      const neighbour = findCrossPort(sideIdx, labelText === '5' ? '6' : '5');
      act(() => {
        btn.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 100, clientY: 200 });
        neighbour.dispatch('pointerover', { pointerId: 1, clientX: 100, clientY: 200 });
        doc.defaultView.dispatch('pointerup', { pointerId: 1, clientX: 100, clientY: 200 });
      });
    };

    clickCrossPort(0, '5');
    clickCrossPort(0, '6');
    clickCrossPort(1, '5');

    const crossSelect = () => container.queryAll((el) => el.tagName === 'SELECT')[0]!;
    const crossLabels = () => container.queryAll((el) => el.tagName === 'LABEL').map((el) => el.textContent);
    const crossWarns = () =>
      container.queryAll((el) => el.classList.contains('warn')).map((el) => el.textContent);
    const crossButtons = () => container.queryAll((el) => el.tagName === 'BUTTON');

    expect(crossLabels()[0]).toContain('Cable (2 fit · 6.5 m route)');
    expect(crossSelect().disabled).toBe(false);
    expect(crossSelect().options.map((o) => o.textContent)).toEqual([
      '100G QSFP28 AOC',
      '100G QSFP28 DAC (max 3 m < 6.5 m)',
    ]);
    expect(crossWarns()).toEqual(['2 cable(s) on A but 1 on B']);
    expect(crossButtons().find((b) => b.textContent.startsWith('Assign'))!.disabled).toBe(true);

    clickCrossPort(1, '6');
    expect(crossWarns()).toEqual([]);
    const assign2Btn = crossButtons().find((b) => b.textContent === 'Assign 2 cables')!;
    expect(assign2Btn.disabled).toBe(false);
    click(assign2Btn);
    expect(liveLayout.crossCables).toHaveLength(2);

    clickCrossPort(0, '5');
    clickCrossPort(1, '7');
    expect(crossLabels()[0]).toContain('Cable (2 fit · 6.5 m route)');
    expect(crossWarns()).toEqual(['qsfp28/5 already has a cable']);
    expect(crossButtons().find((b) => b.textContent.startsWith('Assign'))!.disabled).toBe(true);
  });
});

function makeCrossDevices() {
  const sw1600 = device({
    id: 'sw-1600',
    category: 'switch',
    height: { units: 2 },
    ports: [
      portGroup({ id: 'osfp', formFactor: 'OSFP', count: 8, speedGbps: 1600, lanes: 8, breakoutModes: ['2x800G', '4x400G', '8x200G'] }),
      portGroup({ id: 'service', role: 'service', formFactor: 'QSFP28', count: 1, speedGbps: 100, lanes: 4 }),
    ],
  });
  const sw800 = device({
    id: 'sw-800',
    category: 'switch',
    height: { units: 2 },
    ports: [
      portGroup({
        id: 'osfp',
        formFactor: 'OSFP',
        heatSink: 'IHS',
        count: 8,
        speedGbps: 800,
        lanes: 8,
        breakoutModes: ['2x400G', '4x200G', '8x100G'],
      }),
    ],
    breakoutProfiles: [
      { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
      { id: 'all-2x400g', name: 'All 2x400G', groupDefaults: { osfp: { mode: '2x400G', reach: '2xDR4+' } }, overrides: {} },
    ],
  });
  const ocs = device({
    id: 'ocs-lc',
    category: 'ocs',
    height: { units: 2 },
    ports: [portGroup({ id: 'lc', formFactor: 'LC', count: 8, speedGbps: 0, lanes: 2 })],
  });
  const fhMmc = device({
    id: 'fh-mmc',
    category: 'patch-panel',
    height: { units: 2 },
    ports: [
      portGroup({
        id: 'ft1',
        label: 'FT1',
        formFactor: 'MMC-16',
        count: 4,
        speedGbps: 0,
        lanes: 16,
        cableGender: 'male',
        passThrough: { rearId: 'rt1', rearLabel: 'RT1', rearCableGender: 'female' },
      }),
    ],
  });
  const fhMpo = device({
    id: 'fh-mpo',
    category: 'patch-panel',
    height: { units: 2 },
    ports: [
      portGroup({
        id: 'fc1',
        label: 'FC1',
        formFactor: 'MPO-8',
        count: 8,
        speedGbps: 0,
        lanes: 8,
        subPorts: 4,
        cableGender: 'female',
        passThrough: { rearId: 'rc1', rearLabel: 'RC1', rearCableGender: 'male' },
      }),
    ],
  });
  const net42 = rackFrame({ id: 'net-42', units: 42, heightMm: 2000 });
  const net48 = rackFrame({ id: 'net-48', units: 48, heightMm: 2200 });
  const lib = library({ devices: [sw1600, sw800, ocs, fhMmc, fhMpo], racks: [net42, net48] });
  return { lib, sw1600, sw800, ocs, fhMmc, fhMpo, net42, net48 };
}

describe('CrossCablingPanel', () => {
  it('renders a one-leg port marked on connector 1 as a pickable button', () => {
    const { lib, sw1600, fhMmc, net48 } = makeCrossDevices();
    const rackOf = (id: string, deviceId: string, portRef: string): RackDesign =>
      rackDesign({
        id,
        name: id,
        templateId: net48.id,
        placements: [newPlacement(`${id}-d`, deviceId, 'D1', { kind: 'rack', position: 10, face: 'front' })],
        crossRack: [{ placementId: `${id}-d`, portRef, connector: 1 }],
      });
    const designs = [rackOf('sw', sw1600.id, 'service/1'), rackOf('fh', fhMmc.id, 'rt1/1')];
    const layout: DcLayout = {
      ...newLayout('l', 'L'),
      assignments: designs.map((d) => ({ id: `a-${d.id}`, rowId: 'r', startTile: 0, designId: d.id, label: d.id })),
    };
    const html = renderToStaticMarkup(
      <CrossCablingPanel
        lib={lib}
        designs={(id) => designs.find((d) => d.id === id)}
        layout={layout}
        sides={{ a: 'a-sw', b: 'a-fh' }}
        onSides={() => {}}
        onChange={() => {}}
      />,
    );
    expect(html.match(/<button[^>]*class="cross-port[^"]*"[^>]*>[^<]+<\/button>/g)?.length).toBe(2);
  });

  it('scopes candidate cables to set rack sides and suppresses over-length warnings until connectors are picked on both sides', async () => {
    const { lib, ocs, sw1600, sw800, net42 } = makeCrossDevices();

    const ocsRack = rackDesign({
      id: 'ocs-rack',
      name: 'OCS Rack',
      templateId: net42.id,
      abbr: 'OCS',
      placements: [newPlacement('ocs1', ocs.id, 'OCS1', { kind: 'rack', position: 20, face: 'front' })],
    });
    ocsRack.crossRack = toggleCrossRack(
      ocsRack,
      [1, 2, 3, 4].map((i) => ({ placementId: 'ocs1', portRef: `lc/${i}` })),
      lib,
    ).crossRack;

    const osfp1600Rack = rackDesign({
      id: 'osfp16-rack',
      name: '1.6T Spine Rack',
      templateId: net42.id,
      abbr: 'SPN',
      placements: [newPlacement('sw1', sw1600.id, 'SW1', { kind: 'rack', position: 20, face: 'front' })],
    });
    osfp1600Rack.crossRack = toggleCrossRack(
      osfp1600Rack,
      [1, 2].map((i) => ({ placementId: 'sw1', portRef: `osfp/${i}` })),
      lib,
    ).crossRack;

    const osfp800Rack = rackDesign({
      id: 'osfp8-rack',
      name: '800G Spine Rack',
      templateId: net42.id,
      abbr: 'SP8',
      placements: [newPlacement('sw1', sw800.id, 'SW1', { kind: 'rack', position: 20, face: 'front' })],
    });
    osfp800Rack.crossRack = toggleCrossRack(
      osfp800Rack,
      [1, 2].map((i) => ({ placementId: 'sw1', portRef: `osfp/${i}` })),
      lib,
    ).crossRack;

    const designs = (id: string) =>
      ({
        [ocsRack.id]: ocsRack,
        [osfp1600Rack.id]: osfp1600Rack,
        [osfp800Rack.id]: osfp800Rack,
      })[id];

    const withRow = addRowAfter(newLayout('dc-ocs', 'Optical Hall'));
    const rowId = withRow.id!;
    const withAisle = addAisleAfter(withRow.layout, rowId);
    const withTray = addTrayOver(withAisle.layout, withAisle.id!);
    let liveLayout: DcLayout = withColo(withTray.layout, {
      rows: withTray.layout.colos[0]!.rows.map((r) => (r.id === rowId ? { ...r, tileCount: 20 } : r)),
    });
    liveLayout = assignTiles(lib, designs, liveLayout, [{ rowId, tile: 0 }, { rowId, tile: 1 }], ocsRack.id).layout;
    liveLayout = assignTiles(lib, designs, liveLayout, [{ rowId, tile: 2 }, { rowId, tile: 3 }], osfp1600Rack.id).layout;
    liveLayout = assignTiles(lib, designs, liveLayout, [{ rowId, tile: 4 }, { rowId, tile: 15 }], osfp800Rack.id).layout;

    const [ocsA, ocsB, osfp16A, osfp16B, osfp8A, osfp8B] = liveLayout.assignments;
    expect(estimateRackPairLengthM(lib, designs, liveLayout, ocsA!.id, ocsB!.id)).toBe(7);
    expect(estimateRackPairLengthM(lib, designs, liveLayout, osfp16A!.id, osfp16B!.id)).toBe(7);
    expect(estimateRackPairLengthM(lib, designs, liveLayout, osfp8A!.id, osfp8B!.id)).toBeGreaterThan(7);

    expect(applicableCrossCables(lib, designs, liveLayout, [], [], {})).toEqual([]);
    expect(applicableCrossCables(lib, designs, liveLayout, [], [], { a: ocsA!.id }).map((c) => c.id)).toEqual([
      'lc-om4',
      'lc-smf',
      'mpo12-4xlc-smf-breakout',
    ]);
    expect(applicableCrossCables(lib, designs, liveLayout, [], [], { a: ocsA!.id, b: ocsB!.id }).map((c) => c.id)).toEqual([
      'lc-om4',
      'lc-smf',
    ]);
    expect(applicableCrossCables(lib, designs, liveLayout, [], [], { a: ocsA!.id, b: osfp16A!.id })).toEqual([]);

    let sides: CrossSides = {};
    const makePanel = () => (
      <CrossCablingPanel
        lib={lib}
        designs={designs}
        layout={liveLayout}
        sides={sides}
        onSides={(next) => {
          sides = next;
          view.rerender(makePanel());
        }}
        onChange={(crossCables: CrossRackCable[]) => {
          liveLayout = { ...liveLayout, crossCables };
          view.rerender(makePanel());
        }}
      />
    );
    const view = await render(makePanel());
    const { doc, container } = view;

    const cableSelect = () => container.queryAll((el) => el.tagName === 'SELECT')[0]!;
    const labels = () => container.queryAll((el) => el.tagName === 'LABEL').map((el) => el.textContent);
    const warns = () => container.queryAll((el) => el.classList.contains('warn')).map((el) => el.textContent);
    const sideCols = () => container.queryAll((el) => el.classList.contains('cross-side'));
    const clickPort = (sideIdx: 0 | 1, labelText: string) => {
      const btn = sideCols()[sideIdx]!.queryAll(
        (el) => el.tagName === 'BUTTON' && el.classList.contains('cross-port') && el.textContent === labelText,
      )[0];
      expect(btn, `missing cross-port button ${labelText} on side ${sideIdx}`).toBeDefined();
      act(() => {
        btn!.dispatch('pointerdown', { button: 0, pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 200 });
        doc.defaultView.dispatch('pointerup', { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 200 });
      });
    };

    expect(cableSelect().disabled).toBe(true);
    expect(warns()).toEqual([]);

    sides = { a: ocsA!.id, b: ocsB!.id };
    view.rerender(makePanel());
    expect(labels()[0]).toContain('Cable (2 fit · 7 m route)');
    expect(cableSelect().options.map((o) => o.textContent)).toEqual([
      'LC to LC MMF (OM4) duplex patch (2F)',
      'LC to LC SMF duplex patch (2F)',
    ]);
    expect(warns()).toEqual([]);

    clickPort(0, '1');
    expect(labels()[0]).toContain('Cable (2 fit · 7 m route)');
    expect(warns()).toEqual([]);

    clickPort(1, '1');
    expect(warns()).toEqual([]);
    const assign1 = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === 'Assign 1 cable')[0]!;
    expect(assign1.disabled).toBe(false);
    click(assign1);
    expect(liveLayout.crossCables).toHaveLength(1);
    expect(liveLayout.crossCables![0]!.mediaId).toBe('lc-om4');
    expect(labels()[0]).toContain('Cable (2 fit · 7 m route)');
    expect(warns()).toEqual([]);

    sides = { a: osfp16A!.id, b: osfp16B!.id };
    view.rerender(makePanel());
    expect(labels()[0]).toContain('Cable (2 fit · 7 m route)');
    expect(cableSelect().options.map((o) => o.textContent)).toEqual([
      '1.6T OSFP AEC (max 5 m < 7 m)',
      '1.6T OSFP DAC (max 1 m < 7 m)',
    ]);
    expect(warns()).toEqual([]);

    clickPort(0, '1');
    expect(warns()).toEqual([]);

    clickPort(1, '1');
    expect(warns()).toEqual(['1.6T OSFP AEC length 7 m exceeds max 5 m']);

    const clearB = sideCols()[1]!.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === 'clear 1')[0]!;
    click(clearB);
    expect(warns()).toEqual([]);

    sides = { a: osfp8A!.id, b: osfp8B!.id };
    view.rerender(makePanel());
    expect(cableSelect().value).toBe('aoc-800g');
    expect(warns()).toEqual([]);

    clickPort(0, '1');
    clickPort(1, '1');
    expect(cableSelect().value).toBe('aoc-800g');
    expect(warns()).toEqual([]);
  });

  it('keeps 1:1 cables selected and surfaces mismatch warnings on unequal A/B MPO-8 selections', async () => {
    const { lib, fhMpo, sw800, net48 } = makeCrossDevices();

    let mpoRack = rackDesign({
      id: 'mpo-rack',
      name: 'MPO Spine Rack',
      templateId: net48.id,
      abbr: 'MPO',
      placements: [
        newPlacement('pp1', fhMpo.id, 'PP1', { kind: 'rack', position: 44, face: 'front' }),
        {
          ...newPlacement('sw1', sw800.id, 'SW1', { kind: 'rack', position: 40, face: 'front' }),
          breakoutProfileId: 'all-2x400g',
        },
      ],
    });
    mpoRack = {
      ...mpoRack,
      crossRack: toggleCrossRack(
        mpoRack,
        [
          ...[1, 2, 3, 4].map((i) => ({ placementId: 'pp1', portRef: `rc1/${i}`, connector: 1 })),
          { placementId: 'sw1', portRef: 'osfp/1', connector: 1 },
          { placementId: 'sw1', portRef: 'osfp/1', connector: 2 },
          { placementId: 'sw1', portRef: 'osfp/2', connector: 1 },
          { placementId: 'sw1', portRef: 'osfp/2', connector: 2 },
        ],
        lib,
      ).crossRack,
    };

    const designs = (id: string) => (id === mpoRack.id ? mpoRack : undefined);
    const r1 = addRowAfter(newLayout('dc-mpo', 'MPO Hall'));
    const a1 = addAisleAfter(r1.layout, r1.id!);
    const t1 = addTrayOver(a1.layout, a1.id!);
    const r2 = addRowAfter(t1.layout, a1.id!);
    let liveLayout = assignTiles(
      lib,
      designs,
      r2.layout,
      [
        { rowId: r1.id!, tile: 0 },
        { rowId: r2.id!, tile: 0 },
      ],
      mpoRack.id,
    ).layout;
    const [rackA, rackB] = liveLayout.assignments;

    let sides: CrossSides = { a: rackA!.id, b: rackB!.id };
    const makePanel = () => (
      <CrossCablingPanel
        lib={lib}
        designs={designs}
        layout={liveLayout}
        sides={sides}
        onSides={(next) => {
          sides = next;
          view.rerender(makePanel());
        }}
        onChange={(crossCables: CrossRackCable[]) => {
          liveLayout = { ...liveLayout, crossCables };
          view.rerender(makePanel());
        }}
      />
    );
    const view = await render(makePanel());
    const { doc, container } = view;

    const cableSelect = () => container.queryAll((el) => el.tagName === 'SELECT')[0]!;
    const warns = () => container.queryAll((el) => el.classList.contains('warn')).map((el) => el.textContent);
    const assignBtn = () => container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.startsWith('Assign'))[0]!;
    const sideCols = () => container.queryAll((el) => el.classList.contains('cross-side'));
    const clickDevicePort = (sideIdx: 0 | 1, deviceLabel: string, portLabel: string) => {
      const dev = sideCols()[sideIdx]!.queryAll(
        (el) =>
          el.classList.contains('cross-device') &&
          el.queryAll((c) => c.classList.contains('cross-device-name') && c.textContent === deviceLabel).length > 0,
      )[0];
      expect(dev, `missing device ${deviceLabel} on side ${sideIdx}`).toBeDefined();
      const btn = dev!.queryAll(
        (el) => el.tagName === 'BUTTON' && el.classList.contains('cross-port') && el.textContent === portLabel,
      )[0];
      expect(btn, `missing port ${portLabel} on ${deviceLabel} side ${sideIdx}`).toBeDefined();
      act(() => {
        btn!.dispatch('pointerdown', { button: 0, pointerId: 1, pointerType: 'mouse', clientX: 50, clientY: 50 });
        doc.defaultView.dispatch('pointerup', { pointerId: 1, pointerType: 'mouse', clientX: 50, clientY: 50 });
      });
    };

    clickDevicePort(0, 'SW1', '1A');
    clickDevicePort(0, 'SW1', '1B');
    clickDevicePort(1, 'SW1', '1A');

    expect(['mpo12-smf', 'mpo8-smf']).toContain(cableSelect().value);
    expect(warns()).toEqual(['2 cable(s) on A but 1 on B']);
    expect(assignBtn().textContent).toBe('Assign');
    expect(assignBtn().disabled).toBe(true);

    setSelectValue(cableSelect(), 'mpo8-2x2-shuffle-smf');
    expect(warns()).toEqual(['1 B connectors is not a multiple of 2 (cable B end)']);
    expect(assignBtn().disabled).toBe(true);

    clickDevicePort(1, 'SW1', '1B');
    expect(warns()).toEqual([]);
    expect(assignBtn().textContent).toBe('Assign 1 cable');
    expect(assignBtn().disabled).toBe(false);

    for (const sideIdx of [0, 1] as const) {
      const clr = sideCols()[sideIdx]!.queryAll((el) => el.tagName === 'BUTTON' && el.textContent === 'clear 2')[0]!;
      click(clr);
    }
    setSelectValue(cableSelect(), '');

    clickDevicePort(0, 'PP1', '1A');
    clickDevicePort(0, 'PP1', '1B');
    clickDevicePort(0, 'PP1', '1C');
    clickDevicePort(1, 'PP1', '1A');
    clickDevicePort(1, 'PP1', '1B');

    expect(cableSelect().value).toBe('mpo8-160f-trunk-smf');
    expect(warns()).toEqual(['3 connector(s) on A but 2 on B']);
    expect(assignBtn().textContent).toBe('Assign');
    expect(assignBtn().disabled).toBe(true);

    clickDevicePort(1, 'PP1', '1C');
    expect(warns()).toEqual([]);
    expect(assignBtn().textContent).toBe('Assign 1 cable');
    expect(assignBtn().disabled).toBe(false);

    click(assignBtn());
    expect(liveLayout.crossCables).toHaveLength(1);
    const traced = traceTopology(lib, designs, liveLayout, { assignmentId: rackA!.id });
    expect(traced.links).toHaveLength(3);
  });

  it('renders per-port connector slots across mixed multi-connector, direct-attach, single-connector optic, and empty-cage ports', async () => {
    const { lib, sw800, net48 } = makeCrossDevices();

    let mixedRack = rackDesign({
      id: 'mixed-rack',
      name: 'New rack design',
      templateId: net48.id,
      abbr: 'NEW',
      placements: [
        {
          ...newPlacement('sw1', sw800.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
          portSettings: {
            'osfp/1': { reach: '2xDR4' },
            'osfp/2': { reach: 'AEC' },
            'osfp/3': { reach: 'DR8' },
            'osfp/5': { reach: '2xDR4' },
          },
        },
      ],
    });
    mixedRack = {
      ...mixedRack,
      crossRack: toggleCrossRack(
        mixedRack,
        [
          { placementId: 'sw1', portRef: 'osfp/1', connector: 1 },
          { placementId: 'sw1', portRef: 'osfp/1', connector: 2 },
          { placementId: 'sw1', portRef: 'osfp/2' },
          { placementId: 'sw1', portRef: 'osfp/3', connector: 1 },
          { placementId: 'sw1', portRef: 'osfp/4' },
        ],
        lib,
      ).crossRack,
    };

    let singleLegMarkedRack = rackDesign({
      id: 'half-2xdr4',
      name: 'Half 2xDR4',
      templateId: net48.id,
      abbr: 'HLF',
      placements: [
        {
          ...newPlacement('sw1', sw800.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
          portSettings: { 'osfp/1': { reach: '2xDR4' } },
        },
      ],
    });
    singleLegMarkedRack = {
      ...singleLegMarkedRack,
      crossRack: toggleCrossRack(singleLegMarkedRack, [{ placementId: 'sw1', portRef: 'osfp/1', connector: 1 }], lib).crossRack,
    };
    const halfRow = addRowAfter(newLayout('dc-half', 'Half Hall'));
    const halfLayout = assignTiles(
      lib,
      (id) => (id === singleLegMarkedRack.id ? singleLegMarkedRack : undefined),
      halfRow.layout,
      [
        { rowId: halfRow.id!, tile: 0 },
        { rowId: halfRow.id!, tile: 1 },
      ],
      singleLegMarkedRack.id,
    ).layout;
    const halfHtml = renderToStaticMarkup(
      <CrossCablingPanel
        lib={lib}
        designs={(id) => (id === singleLegMarkedRack.id ? singleLegMarkedRack : undefined)}
        layout={halfLayout}
        sides={{ a: halfLayout.assignments[0]!.id, b: halfLayout.assignments[1]!.id }}
        onSides={() => {}}
        onChange={() => {}}
      />,
    );
    expect(halfHtml).toContain('<button type="button" title="SW1 1A" class="cross-port">1A</button>');
    expect(halfHtml).toContain('title="1B — not cross-rack">1B</span>');
    expect(halfHtml).toContain('title="2 — not cross-rack">2</span>');
    expect(halfHtml).not.toContain('title="2A — not cross-rack"');

    const [crossDev] = crossRackLayout(lib, mixedRack);
    const osfpGroup = crossDev!.faces[0]!.groups.find((g) => g.group.id === 'osfp')!;
    expect(osfpGroup.portLegs.slice(0, 6)).toEqual([[1, 2], [undefined], [1], [undefined], [1, 2], [undefined]]);

    const designs = (id: string) => (id === mixedRack.id ? mixedRack : undefined);
    const r = addRowAfter(newLayout('dc-mixed', 'Mixed Hall'));
    let liveLayout = assignTiles(
      lib,
      designs,
      r.layout,
      [
        { rowId: r.id!, tile: 0 },
        { rowId: r.id!, tile: 1 },
      ],
      mixedRack.id,
    ).layout;
    const [rackA, rackB] = liveLayout.assignments;

    let sides: CrossSides = { a: rackA!.id, b: rackB!.id };
    const makePanel = () => (
      <CrossCablingPanel
        lib={lib}
        designs={designs}
        layout={liveLayout}
        sides={sides}
        onSides={(next) => {
          sides = next;
          view.rerender(makePanel());
        }}
        onChange={(crossCables: CrossRackCable[]) => {
          liveLayout = { ...liveLayout, crossCables };
          view.rerender(makePanel());
        }}
      />
    );
    const view = await render(makePanel());
    const { doc, container } = view;

    const sideCols = () => container.queryAll((el) => el.classList.contains('cross-side'));
    const assignBtn = () => container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.startsWith('Assign'))[0]!;
    const clickPort = (sideIdx: 0 | 1, portLabel: string) => {
      const btn = sideCols()[sideIdx]!.queryAll(
        (el) => el.tagName === 'BUTTON' && el.classList.contains('cross-port') && el.textContent === portLabel,
      )[0];
      expect(btn, `missing cross-port button ${portLabel} on side ${sideIdx}`).toBeDefined();
      act(() => {
        btn!.dispatch('pointerdown', { button: 0, pointerId: 1, pointerType: 'mouse', clientX: 50, clientY: 50 });
        doc.defaultView.dispatch('pointerup', { pointerId: 1, pointerType: 'mouse', clientX: 50, clientY: 50 });
      });
    };

    const osfpCells = sideCols()[0]!.queryAll((el) => el.classList.contains('cross-cell')).slice(0, 6);
    const describeCell = (cell: FakeElement) =>
      cell.childNodes
        .filter((n): n is FakeElement => n instanceof FakeElement)
        .map((el) => `${el.tagName}:${el.textContent}:${el.getAttribute('title')}`);

    expect(describeCell(osfpCells[0]!)).toEqual(['BUTTON:1A:SW1 1A', 'BUTTON:1B:SW1 1B']);
    expect(describeCell(osfpCells[1]!)).toEqual(['BUTTON:2:SW1 2']);
    expect(describeCell(osfpCells[2]!)).toEqual(['BUTTON:3:SW1 3']);
    expect(describeCell(osfpCells[3]!)).toEqual(['BUTTON:4:SW1 4']);
    expect(describeCell(osfpCells[4]!)).toEqual(['SPAN:5A:5A — not cross-rack', 'SPAN:5B:5B — not cross-rack']);
    expect(describeCell(osfpCells[5]!)).toEqual(['SPAN:6:6 — not cross-rack']);

    clickPort(0, '1A');
    clickPort(0, '1B');
    clickPort(1, '1A');
    clickPort(1, '1B');
    expect(assignBtn().textContent).toBe('Assign 2 cables');
    expect(assignBtn().disabled).toBe(false);
    click(assignBtn());

    clickPort(0, '2');
    clickPort(1, '2');
    expect(assignBtn().textContent).toBe('Assign 1 cable');
    click(assignBtn());

    clickPort(0, '3');
    clickPort(1, '3');
    expect(assignBtn().textContent).toBe('Assign 1 cable');
    click(assignBtn());

    clickPort(0, '4');
    clickPort(1, '4');
    expect(assignBtn().textContent).toBe('Assign 1 cable');
    click(assignBtn());

    expect(liveLayout.crossCables).toHaveLength(5);
    expect(liveLayout.crossCables!.map((c) => [c.from[0]!.portRef, c.from[0]!.connector])).toEqual([
      ['osfp/1', 1],
      ['osfp/1', 2],
      ['osfp/2', undefined],
      ['osfp/3', 1],
      ['osfp/4', undefined],
    ]);

    const updatedCells = sideCols()[0]!.queryAll((el) => el.classList.contains('cross-cell')).slice(0, 4);
    expect(describeCell(updatedCells[0]!)).toEqual(['BUTTON:1A:SW1 1A — cabled', 'BUTTON:1B:SW1 1B — cabled']);
    expect(describeCell(updatedCells[1]!)).toEqual(['BUTTON:2:SW1 2 — cabled']);
    expect(describeCell(updatedCells[2]!)).toEqual(['BUTTON:3:SW1 3 — cabled']);
    expect(describeCell(updatedCells[3]!)).toEqual(['BUTTON:4:SW1 4 — cabled']);

    const traced = traceTopology(lib, designs, liveLayout, { assignmentId: rackA!.id }, { assignmentId: rackB!.id });
    expect(traced.links.filter((l) => l.kind === 'cross')).toHaveLength(5);
  });

  it('falls back to a non-empty rack label in Set A/B controls when an imported assignment has a blank label', () => {
    const sw = device({
      id: 'sw-osfp',
      category: 'switch',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const frame = rackFrame({ id: 'net-42', units: 42 });
    const lib = library({ devices: [sw], racks: [frame] });
    const leaf = rackDesign({
      id: 'leaf',
      name: 'Leaf Rack',
      templateId: frame.id,
      abbr: 'LF',
      placements: [newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 40, face: 'front' })],
      crossRack: [{ placementId: 'sw1', portRef: 'osfp/1' }],
    });
    const designs = (id: string) => (id === 'leaf' ? leaf : undefined);

    const importedLayout: DcLayout = {
      ...withColo(newLayout('dc-imp', 'Imported Hall'), {
        rows: [
          { id: 'r1', name: 'Row 1', tileCount: 20, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 400, frontFacing: 'west' },
          { id: 'r2', name: 'Row 1', tileCount: 20, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 400, frontFacing: 'west' },
        ],
        sequence: ['r1', 'r2'],
      }),
      assignments: [{ id: 'a1', rowId: 'r1', startTile: 0, designId: 'leaf', label: '' }],
    };

    const cablingHtml = renderToStaticMarkup(
      <CrossCablingPanel
        lib={lib}
        designs={designs}
        layout={importedLayout}
        selectedRackId="a1"
        sides={{ a: 'a1' }}
        onSides={() => {}}
        onChange={() => {}}
      />,
    );
    expect(cablingHtml).toContain('Set A = C01-Row1-01');
    expect(cablingHtml).toContain('Set B = C01-Row1-01');
    expect(cablingHtml).toContain('C01-Row1-01 · Leaf Rack');
  });

  it('surfaces unrouted direct fallback warnings when cross-row cables have no connected tray route', () => {
    const sw = device({
      id: 'sw-osfp',
      category: 'switch',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const frame = rackFrame({ id: 'net-42', units: 42 });
    const lib = library({ devices: [sw], racks: [frame] });
    const design = rackDesign({
      id: 'switch-rack',
      name: 'Switch Rack',
      templateId: frame.id,
      abbr: 'SW',
      placements: [
        {
          ...newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
          groupSettings: { osfp: { reach: 'AOC' } },
        },
      ],
    });
    design.crossRack = toggleCrossRack(design, [{ placementId: 'sw1', portRef: 'osfp/1' }], lib).crossRack;
    const designs = (id: string) => (id === design.id ? design : undefined);

    let l: DcLayout = withColo(newLayout('pod-hall', 'Pod Hall'), {
      room: { widthMm: 10000, depthMm: 10000 },
      whitespace: { x: 3000, y: 2000, widthMm: 6000, depthMm: 6000 },
    });
    const r1 = addRowAfter(l);
    l = r1.layout;
    const a1 = addAisleAfter(l, r1.id, false);
    l = a1.layout;
    l = addTrayOver(l, a1.id).layout;
    const r2 = addRowAfter(l, a1.id);
    l = r2.layout;
    const x1 = addAisleAfter(l, r2.id, true);
    l = x1.layout;
    const r3 = addRowAfter(l, x1.id);
    l = r3.layout;
    l = withColo(l, {
      rows: l.colos[0]!.rows.map((r) => ({ ...r, tileCount: 3 })),
      aisles: l.colos[0]!.aisles.map((a) => (a.id === a1.id ? { ...a, widthMm: 2400 } : a)),
    });
    l = assignTiles(
      lib,
      designs,
      l,
      [
        { rowId: r2.id, tile: 0 },
        { rowId: r3.id, tile: 0 },
      ],
      design.id,
    ).layout;
    const row2Rack = l.assignments.find((a) => a.rowId === r2.id)!;
    const row3Rack = l.assignments.find((a) => a.rowId === r3.id)!;
    const planned = planCrossCables(
      lib,
      designs,
      l,
      [{ assignmentId: row2Rack.id, placementId: 'sw1', portRef: 'osfp/1' }],
      [{ assignmentId: row3Rack.id, placementId: 'sw1', portRef: 'osfp/1' }],
      'aoc-800g',
    );
    l = { ...l, crossCables: [{ id: 'xc-1', ...planned.cables[0]! }] };

    const crossPanelHtml = renderToStaticMarkup(
      <CrossCablingPanel
        lib={lib}
        designs={designs}
        layout={l}
        sides={{ a: row2Rack.id, b: row3Rack.id }}
        onSides={() => {}}
        onChange={() => {}}
      />,
    );
    expect(crossPanelHtml).toContain('11 m direct fallback');
    expect(crossPanelHtml).toContain('No connected data tray route (11 m direct fallback)');
    expect(crossPanelHtml).toContain('C01-Row2-01 ↔ C01-Row3-01: no connected data tray route (1 cable, 11 m direct fallback)');
  });

  it('warns and disables Assign on identical A/B sides and frees surviving ports when a peer device is deleted', () => {
    const sw = device({
      id: 'sw-400',
      category: 'switch',
      ports: [portGroup({ id: 'qsfpdd', formFactor: 'QSFP-DD', count: 4, speedGbps: 400, lanes: 8 })],
    });
    const frame = rackFrame({ id: 'net-42', units: 42 });
    const lib = library({ devices: [sw], racks: [frame] });
    const torRack = rackDesign({
      id: 'tor-rack',
      name: 'Tor Rack',
      templateId: frame.id,
      placements: [newPlacement('p-1', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' })],
      crossRack: [{ placementId: 'p-1', portRef: 'qsfpdd/1' }],
    });
    const leafRack = rackDesign({
      id: 'leaf-rack',
      name: 'Leaf Rack',
      templateId: frame.id,
      placements: [
        newPlacement('p-1', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('p-2', sw.id, 'SW2', { kind: 'rack', position: 3, face: 'front' }),
      ],
      crossRack: [
        { placementId: 'p-1', portRef: 'qsfpdd/1' },
        { placementId: 'p-2', portRef: 'qsfpdd/1' },
      ],
    });
    const lookup = (id: string) => (id === 'tor-rack' ? torRack : id === 'leaf-rack' ? leafRack : undefined);
    const baseRow = addRowAfter(newLayout('dc-1', 'DC 1'));
    const dcLayout: DcLayout = {
      ...baseRow.layout,
      assignments: [
        { id: 'r', rowId: baseRow.id!, startTile: 0, designId: 'tor-rack', label: 'Row1-01' },
        { id: 'r2', rowId: baseRow.id!, startTile: 1, designId: 'leaf-rack', label: 'Row1-02' },
      ],
    };

    const sameSideHtml = renderToStaticMarkup(
      <CrossCablingPanel
        lib={lib}
        designs={lookup}
        layout={dcLayout}
        selectedRackId="r"
        sides={{ a: 'r', b: 'r' } as CrossSides}
        onSides={() => {}}
        onChange={() => {}}
      />,
    );
    expect(sameSideHtml).toContain('Cross-rack cables must connect two different racks');
    expect(sameSideHtml).toMatch(/<button[^>]*disabled=""[^>]*>Assign<\/button>/);

    const planned = planCrossCables(
      lib,
      lookup,
      dcLayout,
      [{ assignmentId: 'r', placementId: 'p-1', portRef: 'qsfpdd/1' }],
      [{ assignmentId: 'r2', placementId: 'p-2', portRef: 'qsfpdd/1' }],
      'dac-400g-qsfpdd',
    );
    const wiredLayout: DcLayout = { ...dcLayout, crossCables: [{ id: 'xc-1', ...planned.cables[0]! }] };
    const leafWithoutSw2: RackDesign = {
      ...leafRack,
      placements: leafRack.placements.filter((p) => p.id !== 'p-2'),
      crossRack: leafRack.crossRack?.filter((e) => e.placementId !== 'p-2'),
    };
    const lookupAfterDelete = (id: string) => (id === 'tor-rack' ? torRack : id === 'leaf-rack' ? leafWithoutSw2 : undefined);

    const panelAfterDeleteHtml = renderToStaticMarkup(
      <CrossCablingPanel
        lib={lib}
        designs={lookupAfterDelete}
        layout={wiredLayout}
        sides={{ a: 'r', b: 'r2' }}
        onSides={() => {}}
        onChange={() => {}}
      />,
    );
    expect(panelAfterDeleteHtml).not.toContain('— cabled');
  });
});
