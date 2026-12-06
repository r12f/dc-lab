import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { hardwareProblems, topoHardware } from '../../domain/topo/hardware';
import { parseVirtual } from '../../domain/topo/virtual';
import { device, library, portGroup } from '../../test/builders';
import { TopoEditor } from './topo-editor';

describe('TopoEditor problem list', () => {
  it('renders shared-cage optic conflict problems instead of the empty placeholder', () => {
    const swOsfp = device({
      id: 'sw-64x800g',
      name: '64x800G OSFP Switch',
      category: 'switch',
      height: { units: 2 },
      ports: [
        portGroup({
          id: 'osfp',
          formFactor: 'OSFP',
          heatSink: 'IHS',
          count: 64,
          speedGbps: 800,
          lanes: 8,
          breakoutModes: ['2x400G'],
        }),
      ],
      breakoutProfiles: [
        { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
        { id: 'all-2x400g', name: 'All 2x400G', groupDefaults: { osfp: { mode: '2x400G', reach: '2xDR4' } }, overrides: {} },
      ],
    });
    const lib = library({ devices: [swOsfp] });
    const conflictingYaml = `device_set_groups:
  t0:
    role: tor
    count: 2
    device_type: ${swOsfp.id}
    ports:
      down: { ports: "osfp{1-4}a", optic: osfp-800g-2xdr4-ihs }
      up:   { ports: "osfp{1-4}b", optic: osfp-800g-2xfr4-ihs }
`;
    const v = parseVirtual(conflictingYaml);
    const problems = [...v.problems, ...hardwareProblems(lib, v, topoHardware(lib, v))];
    const html = renderToStaticMarkup(<TopoEditor value={conflictingYaml} problems={problems} onChange={() => {}} />);
    expect(html).not.toContain('No problems.');
    expect(html).toContain(
      'group t0: pool up: 800G OSFP 2xFR4 IHS conflicts with 800G OSFP 2xDR4+ IHS in pool down on cage osfp/1 (and 3 more)',
    );
  });
});
