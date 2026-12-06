import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { toggleCrossRack } from '../../domain/design/cross-rack';
import { newPlacement } from '../../domain/design/placement';
import { assignTiles } from '../../domain/layout/assign';
import { planCrossCables } from '../../domain/layout/cross-cables';
import { newColo, newLayout, newRow, withColo } from '../../domain/layout/factory';
import { addRowAfter } from '../../domain/layout/insert';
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
});
