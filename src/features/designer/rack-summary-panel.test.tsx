import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { newPlacement } from '../../domain/design/placement';
import { device, library, rackDesign, rackFrame } from '../../test/builders';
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
});
