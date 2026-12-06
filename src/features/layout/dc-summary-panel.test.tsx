import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { toggleCrossRack } from '../../domain/design/cross-rack';
import { newPlacement } from '../../domain/design/placement';
import { assignTiles } from '../../domain/layout/assign';
import { planCrossCables } from '../../domain/layout/cross-cables';
import { duplicateElements } from '../../domain/layout/duplicate';
import { newColo, newFacility, newLayout, newRow, withColo } from '../../domain/layout/factory';
import { addAisleAfter, addRowAfter } from '../../domain/layout/insert';
import type { Colo, DcLayout } from '../../domain/layout/types';
import type { CableMedia } from '../../domain/optics/types';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { DcSummaryPanel } from './dc-summary-panel';

describe('DcSummaryPanel', () => {
  it('renders aggregated breakout port-attached cable counts and watts before and after cross-rack cabling', () => {
    const breakoutAec4x100: CableMedia = {
      schema: 'dc-lab/cable@1',
      id: 'vendora-400g-4x100g-aec',
      name: 'VendorA 400G 4x100G AEC',
      type: 'aec',
      mapping: 'straight',
      color: '#8b5cf6',
      speedGbps: 400,
      powerWPerEnd: 10,
      ends: { a: { connector: 'QSFP-DD', count: 1 }, b: { connector: 'QSFP28', count: 4 } },
    };
    const frame = rackFrame({ id: 'net-42ru', units: 42 });
    const sw = device({
      id: 'sw-400',
      category: 'switch',
      power: { typicalW: 0, maxW: 0 },
      ports: [portGroup({ id: 'qsfpdd', formFactor: 'QSFP-DD', count: 4, speedGbps: 400, lanes: 4, breakoutModes: ['4x100G'] })],
    });
    const srv = device({
      id: 'srv-100',
      category: 'server',
      height: { units: 2, system: 'RU' },
      power: { typicalW: 0, maxW: 0 },
      ports: [portGroup({ id: 'qsfp28', formFactor: 'QSFP28', count: 1, speedGbps: 100, lanes: 4 })],
    });
    const lib = library({ devices: [sw, srv], racks: [frame], cableMedia: [breakoutAec4x100] });

    const switchRack = rackDesign({
      id: 'switch-rack',
      name: 'Switch Rack',
      templateId: frame.id,
      abbr: 'SW',
      placements: [
        {
          ...newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 42, face: 'front' }),
          groupSettings: { qsfpdd: { mode: '4x100G', reach: '' } },
        },
      ],
    });
    switchRack.crossRack = toggleCrossRack(switchRack, [{ placementId: 'sw1', portRef: 'qsfpdd/1' }], lib).crossRack;

    const serverRack = rackDesign({
      id: 'server-rack',
      name: 'Server Rack',
      templateId: frame.id,
      abbr: 'SRV',
      placements: [1, 2, 3, 4, 5].map((i) => ({
        ...newPlacement(`srv${i}`, srv.id, `SRV${i}`, { kind: 'rack', position: (i - 1) * 2 + 1, face: 'front' }),
        groupSettings: { qsfp28: { reach: 'AEC' as const, cableId: breakoutAec4x100.id } },
      })),
    });
    serverRack.crossRack = toggleCrossRack(
      serverRack,
      [1, 2, 3, 4, 5].map((i) => ({ placementId: `srv${i}`, portRef: 'qsfp28/1' })),
      lib,
    ).crossRack;

    const designs = (id: string) => (id === switchRack.id ? switchRack : id === serverRack.id ? serverRack : undefined);
    const r1 = addRowAfter(newLayout('cluster-hall', 'Cluster Hall'));
    let layout: DcLayout = withColo(r1.layout, {
      rows: r1.layout.colos[0]!.rows.map((r) => ({ ...r, tileCount: 3, powerBudgetKw: 400 })),
    });
    layout = assignTiles(lib, designs, layout, [{ rowId: r1.id, tile: 0 }], switchRack.id).layout;
    layout = assignTiles(
      lib,
      designs,
      layout,
      [
        { rowId: r1.id, tile: 1 },
        { rowId: r1.id, tile: 2 },
      ],
      serverRack.id,
    ).layout;

    const preHtml = renderToStaticMarkup(<DcSummaryPanel lib={lib} designs={designs} layout={layout} />);
    expect(preHtml).toContain('100 W / 400.00 kW');
    expect(preHtml).toContain('>3<');
    expect(preHtml).toContain('>100 W<');

    const [swRack, , srvRack2] = layout.assignments;
    const planned = planCrossCables(
      lib,
      designs,
      layout,
      [{ assignmentId: swRack!.id, placementId: 'sw1', portRef: 'qsfpdd/1' }],
      [1, 2, 3, 4].map((i) => ({ assignmentId: srvRack2!.id, placementId: `srv${i}`, portRef: 'qsfp28/1' })),
      breakoutAec4x100.id,
    );
    const wiredLayout: DcLayout = { ...layout, crossCables: [{ id: 'xc-1', ...planned.cables[0]! }] };

    const postHtml = renderToStaticMarkup(<DcSummaryPanel lib={lib} designs={designs} layout={wiredLayout} />);
    expect(postHtml).toContain('110 W / 400.00 kW');
    expect(postHtml).toContain('>60 W<');
    expect(postHtml).toContain('>50 W<');
  });

  it('renders per-colo summary rows and power budget warnings for multi-colo layouts', () => {
    const frame = rackFrame({ id: 'net-42ru', units: 42 });
    const srv = device({ id: 'srv', category: 'server', power: { typicalW: 3500, maxW: 4000 } });
    const lib = library({ devices: [srv], racks: [frame] });
    const rack = rackDesign({
      id: 'it-rack',
      name: 'IT Rack',
      templateId: frame.id,
      placements: [newPlacement('srv1', srv.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const designs = (id: string) => (id === rack.id ? rack : undefined);

    const colo1: Colo = {
      ...newColo('colo-1', 'C01', 0, 0),
      powerBudgetKw: 20,
      rows: [{ ...newRow('r1', 'R01'), tileCount: 10 }],
      sequence: ['r1'],
    };
    const colo2: Colo = {
      ...newColo('colo-2', 'C02', 25_000, 0),
      powerBudgetKw: 5,
      rows: [{ ...newRow('r2', 'R01'), tileCount: 10 }],
      sequence: ['r2'],
    };
    let dc: DcLayout = { ...newLayout('dc-multi', 'Campus Alpha'), colos: [colo1, colo2] };
    dc = assignTiles(lib, designs, dc, [{ rowId: 'r1', tile: 0 }], rack.id).layout;
    dc = assignTiles(
      lib,
      designs,
      dc,
      [
        { rowId: 'r2', tile: 0 },
        { rowId: 'r2', tile: 1 },
      ],
      rack.id,
    ).layout;

    const html = renderToStaticMarkup(<DcSummaryPanel lib={lib} designs={designs} layout={dc} />);
    expect(html).toContain('<th>Colo</th>');
    expect(html).toContain('<td>C01</td>');
    expect(html).toContain('<td>C02</td>');
    expect(html).toContain('exceeds 5 kW budget');
  });

  it('surfaces over-length cross-rack cable warnings and port-attached breakout cable lines', () => {
    const swOsfp = device({
      id: 'sw-osfp',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', heatSink: 'IHS', count: 8, speedGbps: 800, lanes: 8, breakoutModes: ['1x800G', '4x200G'] })],
    });
    const mmcHousing = device({
      id: 'fh-mmc',
      category: 'patch-panel',
      ports: [
        portGroup({
          id: 'ft1',
          formFactor: 'MMC-16',
          count: 18,
          speedGbps: 0,
          lanes: 16,
          cableGender: 'male',
          passThrough: { rearId: 'rt1', rearLabel: 'RT1', rearCableGender: 'female' },
        }),
      ],
    });
    const lib = library({ devices: [swOsfp, mmcHousing] });

    const rack = rackDesign({
      id: 'net-42',
      templateId: 'network-42ru-600',
      placements: [
        { ...newPlacement('pp1', mmcHousing.id, 'PP1', { kind: 'rack', position: 41, face: 'front' }), groupSettings: { rt1: { cableId: 'mmc16-288f-trunk-smf' } } },
        newPlacement('sw1', swOsfp.id, 'SW1', { kind: 'rack', position: 20, face: 'front' }),
      ],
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

    const html = renderToStaticMarkup(<DcSummaryPanel lib={lib} designs={designs} layout={wired} />);
    expect(html).toContain('Row1-02 ↔ Row1-16: 800G OSFP DAC length 13 m exceeds max 2 m');
    expect(html).toContain('18x MMC-16F to 18x MMC-16F SMF trunk (288F, Type B)');

    const assignedSingle = assignTiles(lib, designs, baseRow.layout, [{ rowId, tile: 0 }], rack.id).layout;
    expect(renderToStaticMarkup(<DcSummaryPanel lib={lib} designs={designs} layout={assignedSingle} />)).toContain(
      '18x MMC-16F to 18x MMC-16F SMF trunk (288F, Type B)',
    );
  });

  it('displays separate power sidecar groups and overload warnings after duplicating a row', () => {
    const powerShelf = device({
      id: 'ps-110',
      category: 'power-shelf',
      height: { units: 3 },
      power: { typicalW: 0, maxW: 0, capacityW: 109_800 },
    });
    const gpuTray = device({
      id: 'gpu-1u',
      category: 'server',
      height: { units: 1 },
      power: { typicalW: 6_200, maxW: 7_400 },
      psus: undefined,
    });
    const powerFrame = rackFrame({ id: 'pwr-48', kind: 'power', units: 48 });
    const itFrame = rackFrame({ id: 'it-48', units: 48, maxPowerW: 140_000 });
    const lib = library({ devices: [powerShelf, gpuTray], racks: [powerFrame, itFrame] });
    const rackAt = (u: number) => ({ kind: 'rack' as const, position: u, face: 'front' as const });

    const powerRack = rackDesign({
      id: 'pwr-rack',
      name: 'Power Rack',
      templateId: powerFrame.id,
      abbr: 'PWR',
      placements: [newPlacement('ps-1', powerShelf.id, 'Power Shelf 1', rackAt(1))],
    });
    const computeRack = rackDesign({
      id: 'cmp-rack',
      name: 'Compute Rack',
      templateId: itFrame.id,
      abbr: 'CMP',
      placements: Array.from({ length: 8 }, (_, idx) =>
        newPlacement(`gpu-${idx + 1}`, gpuTray.id, `GPU ${idx + 1}`, rackAt(idx + 1)),
      ),
    });
    const designs = (id: string) => (id === powerRack.id ? powerRack : id === computeRack.id ? computeRack : undefined);

    let l: DcLayout = withColo(newLayout('hall-1', 'Hall 1'), {
      rows: [
        { ...newRow('row1', 'Row 1'), tileCount: 2 },
        { ...newRow('row2', 'Row 2'), tileCount: 1 },
      ],
      sequence: ['row1', 'row2'],
    });
    l = assignTiles(lib, designs, l, [{ rowId: 'row1', tile: 0 }], 'pwr-rack').layout;
    l = assignTiles(lib, designs, l, [{ rowId: 'row1', tile: 1 }, { rowId: 'row2', tile: 0 }], 'cmp-rack').layout;
    const [r1Pwr, r1Cmp, r2Cmp] = l.assignments;
    l = {
      ...l,
      assignments: l.assignments.map((a) => (a.id === r1Pwr!.id ? { ...a, serves: [r1Cmp!.id, r2Cmp!.id] } : a)),
    };

    const dup = duplicateElements(l, 'row', ['row1']);
    const html = renderToStaticMarkup(createElement(DcSummaryPanel, { lib, designs, layout: dup.layout }));

    expect(html).toContain('Power C01-Row1-01');
    expect(html).toContain('C01-Row1-02, C01-Row2-01');
    expect(html).toContain('109.8 / 118.4 kW');
    expect(html).toContain('Power C01-Row3-01');
    expect(html).toContain('109.8 / 59.2 kW');
    expect(html).not.toContain('Power C01-Row1-01 + C01-Row3-01');
    expect(html).toContain('C01-Row1-01: supply 109.80 kW &lt; 118.40 kW max of C01-Row1-02, C01-Row2-01');
  });

  it('counts occupied tiles consistently on standalone layouts with an unknown rack design', () => {
    const lib = library();
    const row = { ...newRow('row-1', 'Row 1'), tileCount: 10 };
    const standaloneLayout: DcLayout = {
      ...withColo(newLayout('dc-standalone', 'Standalone Layout'), {
        rows: [row],
        sequence: ['row-1'],
      }),
      assignments: [{ id: 'r1', rowId: 'row-1', startTile: 0, designId: 'missing-design', label: 'Row1-01' }],
    };

    const html = renderToStaticMarkup(
      createElement(DcSummaryPanel, { lib, designs: () => undefined, layout: standaloneLayout }),
    );
    expect(html).toContain('1 / 10');
  });

  it('uses the raised vendor SKU Typical W demand floor in PDU feed and cooling load warnings', () => {
    const sw = device({ id: 'edge-sw', name: 'Acme Edge Switch', power: { typicalW: 300, maxW: 500 } });
    const frame = rackFrame({ id: 'rack-700', name: 'Acme 700W Rack', maxPowerW: 700 });
    const lib = library({
      devices: [sw],
      racks: [frame],
      variants: [
        {
          id: 'acme-sku-100',
          name: 'Acme SKU-100',
          target: 'device',
          itemId: sw.id,
          vendor: 'Acme',
          model: 'SKU-100',
          properties: {},
          specs: { typicalW: 900 },
        },
      ],
    });
    const design = rackDesign({
      id: 'edge-rack',
      name: 'Edge Rack',
      templateId: frame.id,
      abbr: 'EDG',
      placements: [newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' })],
      bomItems: { [sw.id]: 'acme-sku-100' },
    });
    const stepAisle = addAisleAfter(newLayout('dc-1', 'DC 1'));
    const hotAisleId = stepAisle.id!;
    const stepRow = addRowAfter(stepAisle.layout, hotAisleId);
    const rowId = stepRow.id!;
    const dcLayout: DcLayout = {
      ...withColo(stepRow.layout, {
        aisles: stepRow.layout.colos[0]!.aisles.map((a) => (a.id === hotAisleId ? { ...a, kind: 'hot' as const } : a)),
        rows: stepRow.layout.colos[0]!.rows.map((r) => (r.id === rowId ? { ...r, frontFacing: 'east' as const, tileCount: 10 } : r)),
        facilities: [
          { ...newFacility('pdu-1', 'pdu', 0, 0, 'PDU 1'), capacityKw: 0.7, rowIds: [rowId] },
          { ...newFacility('cooling-1', 'cooling', 2000, 0, 'Cooling 1'), capacityKw: 0.7, aisleIds: [hotAisleId] },
        ],
      }),
      assignments: [{ id: 'a1', rowId, startTile: 0, designId: design.id, label: 'EDG1' }],
    };

    const html = renderToStaticMarkup(
      <DcSummaryPanel lib={lib} designs={(id) => (id === design.id ? design : undefined)} layout={dcLayout} />,
    );
    expect(html).toContain('0.9 kW / 1 PDU');
    expect(html).toContain('PDU 1: feeds 0.9 kW but max is 0.7 kW');
    expect(html).toContain('Cooling 1: cools 0.9 kW but max is 0.7 kW');
  });
});
