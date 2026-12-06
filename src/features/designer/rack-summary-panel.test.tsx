import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { computeRackMetrics } from '../../domain/design/metrics';
import { newPlacement } from '../../domain/design/placement';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { paint } from '../../theme/paint';
import { computeCablingLayout } from './cabling-view';
import { RackSummaryPanel } from './rack-summary-panel';

describe('RackSummaryPanel', () => {
  it('displays repeated device counts and aggregated power', () => {
    const frame = rackFrame({ id: 'net-42ru', units: 42 });
    const srv = device({
      id: 'rep-srv',
      name: 'Repeatable Server',
      category: 'server',
      repeatable: true,
      height: { units: 1, system: 'RU' },
      weightKg: 20,
      power: { typicalW: 500, maxW: 1000 },
    });
    const lib = library({ devices: [srv], racks: [frame] });
    const design = rackDesign({
      id: 'compute-rack',
      name: 'Compute Rack',
      templateId: frame.id,
      placements: [
        { ...newPlacement('pl-srv', srv.id, 'SRV1', { kind: 'rack', position: 1, face: 'front' }), repeat: 4 },
      ],
    });

    const html = renderToStaticMarkup(<RackSummaryPanel lib={lib} design={design} />);
    expect(html).toContain('Devices');
    expect(html).toContain('>4<');
    expect(html).toContain('2.00 kW');
  });

  const swOsfp = device({
    id: 'sw-osfp',
    height: { units: 2 },
    weightKg: 25,
    power: { typicalW: 1600, maxW: 2800 },
    ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', heatSink: 'IHS', count: 8, speedGbps: 800, lanes: 8, breakoutModes: ['1x800G', '2x400G', '4x200G'] })],
  });
  const swQsfpdd = device({
    id: 'sw-qsfpdd',
    ports: [portGroup({ id: 'qsfpdd', formFactor: 'QSFP-DD', count: 8, speedGbps: 400, lanes: 8, breakoutModes: ['1x400G', '1x200G'] })],
  });
  const pdu0u = device({
    id: 'pdu-9kw',
    name: '0U Single-Phase PDU 9kW',
    category: 'pdu',
    height: { units: 0 },
    power: { typicalW: 0, maxW: 0, capacityW: 9000 },
    ports: [portGroup({ id: 'bank-a', role: 'outlet', formFactor: 'C13', count: 6 })],
  });

  it('omits .stat.warn when rack maxPowerW and maxLoadKg are 0 (unrated) and warns when rated limits are exceeded', () => {
    const baseRack = BUILTIN_CATALOG.racks.find((r) => r.id === 'network-42ru-600')!;
    const unratedRack = rackFrame({ ...structuredClone(baseRack), id: 'unrated-rack', maxPowerW: 0, maxLoadKg: 0 });
    const tightRack = rackFrame({ ...structuredClone(baseRack), id: 'tight-rack', maxPowerW: 1000, maxLoadKg: 10 });
    const lib = library({ devices: [swOsfp], racks: [unratedRack, tightRack] });

    const unratedDesign = rackDesign({
      id: 'd-unrated',
      templateId: unratedRack.id,
      placements: [newPlacement('sw1', swOsfp.id, 'SW1', { kind: 'rack', position: 1, face: 'front' })],
    });
    const tightDesign = rackDesign({ ...unratedDesign, id: 'd-tight', templateId: tightRack.id });

    expect(computeRackMetrics(lib, unratedDesign).warnings).toEqual([]);
    expect(renderToStaticMarkup(<RackSummaryPanel lib={lib} design={unratedDesign} />)).not.toContain('stat warn');

    expect(computeRackMetrics(lib, tightDesign).warnings).toHaveLength(2);
    const tightHtml = renderToStaticMarkup(<RackSummaryPanel lib={lib} design={tightDesign} />);
    expect(tightHtml.match(/class="stat warn"/g) ?? []).toHaveLength(2);
  });

  it('surfaces over-length cable warnings, missing side-element warnings, supply-capacity highlights, and shared port-attached cables', () => {
    const baseRack = BUILTIN_CATALOG.racks.find((r) => r.id === 'network-42ru-600')!;
    const noLeftBayRack = rackFrame({
      ...structuredClone(baseRack),
      id: 'no-left-bay',
      sideElements: baseRack.sideElements.filter((e) => e.id !== 'pdu-bay-l'),
    });
    const lib = library({ devices: [swOsfp, swQsfpdd, pdu0u], racks: [noLeftBayRack] });

    const overLenDesign = rackDesign({
      id: 'd-len',
      templateId: 'network-42ru-600',
      placements: [
        newPlacement('sw1', swOsfp.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('sw2', swOsfp.id, 'SW2', { kind: 'rack', position: 41, face: 'front' }),
      ],
      cables: [
        { id: 'c-dac', mediaId: 'dac-800g', from: [{ placementId: 'sw1', portRef: 'osfp/1' }], to: [{ placementId: 'sw2', portRef: 'osfp/1' }], route: 'left', quantity: 1 },
      ],
    });
    expect(computeCablingLayout(lib, overLenDesign, ['front', 'rear']).runColor.get('c-dac')).toBe(paint.danger);
    expect(renderToStaticMarkup(<RackSummaryPanel lib={lib} design={overLenDesign} />)).toContain(
      'SW1 osfp/1 → SW2 osfp/1: 800G OSFP DAC length 3 m exceeds max 2 m',
    );

    const missingBayDesign = rackDesign({
      id: 'd-missing-bay',
      templateId: noLeftBayRack.id,
      placements: [
        newPlacement('pdu1', pdu0u.id, 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
        newPlacement('pdu2', pdu0u.id, 'PDU2', { kind: 'side', elementId: 'pdu-bay-r', slot: 1 }),
        newPlacement('sw1', swOsfp.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('sw2', swOsfp.id, 'SW2', { kind: 'rack', position: 3, face: 'front' }),
        newPlacement('sw3', swOsfp.id, 'SW3', { kind: 'rack', position: 5, face: 'front' }),
        newPlacement('sw4', swOsfp.id, 'SW4', { kind: 'rack', position: 7, face: 'front' }),
      ],
      cables: [
        { id: 'c-psu1', mediaId: 'power-c13-c14', from: [{ placementId: 'sw1', portRef: 'psu/1' }], to: [{ placementId: 'pdu1', portRef: 'bank-a/1' }], route: 'left', quantity: 1 },
      ],
    });
    const missingHtml = renderToStaticMarkup(<RackSummaryPanel lib={lib} design={missingBayDesign} />);
    expect(missingHtml).toContain('PDU1: Unknown side element');
    expect(missingHtml).toContain('SW1 psu/1 → PDU1 bank-a/1: B PDU1 bank-a/1: PDU1 is in unknown side element &quot;pdu-bay-l&quot;');
    expect(missingHtml).toMatch(/<div class="stat warn"><div class="stat-label">Supply capacity<\/div><div class="stat-value">9\.00 kW<\/div><\/div>/);

    const breakoutDesign = rackDesign({
      id: 'd-portcable',
      templateId: 'network-42ru-600',
      placements: [
        { ...newPlacement('sw1', swOsfp.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }), groupSettings: { osfp: { mode: '4x200G', reach: 'DR4', opticId: 'osfp-800g-dr4-ihs', cableId: 'mpo12-4xlc-smf-breakout' } } },
        { ...newPlacement('sw2', swQsfpdd.id, 'SW2', { kind: 'rack', position: 3, face: 'front' }), groupSettings: { qsfpdd: { mode: '1x200G', reach: 'FR4', opticId: 'qsfp56-200g-fr4', cableId: 'mpo12-4xlc-smf-breakout' } } },
      ],
    });
    const breakoutHtml = renderToStaticMarkup(<RackSummaryPanel lib={lib} design={breakoutDesign} />);
    expect(breakoutHtml).toContain('Port-attached cables');
    expect(breakoutHtml).toContain('MPO-12F to 4x LC SMF breakout (8F, Type B)');
  });

  it('uses the raised Typical W demand floor when a vendor SKU Typical W exceeds Max W', () => {
    const sw = device({ id: 'edge-sw', name: 'Acme Edge Switch', power: { typicalW: 300, maxW: 500 } });
    const pdu = device({
      id: 'edge-pdu',
      category: 'pdu',
      height: { units: 1 },
      power: { typicalW: 0, maxW: 0, capacityW: 750 },
    });
    const frame = rackFrame({ id: 'rack-700', name: 'Acme 700W Rack', maxPowerW: 700 });
    const lib = library({
      devices: [sw, pdu],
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
      placements: [
        newPlacement('sw1', sw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        newPlacement('pdu1', pdu.id, 'PDU1', { kind: 'rack', position: 2, face: 'rear' }),
      ],
      bomItems: { [sw.id]: 'acme-sku-100' },
    });

    const html = renderToStaticMarkup(<RackSummaryPanel lib={lib} design={design} />);
    expect(html).toContain('Max power 900 W exceeds rack rating 700 W');
    expect(html).toContain('Max power 900 W exceeds supply capacity 750 W');
  });
});
