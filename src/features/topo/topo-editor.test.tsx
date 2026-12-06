import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { newPlacement } from '../../domain/design/placement';
import { setGroupField } from '../../domain/topo/edit';
import { hardwareProblems, topoHardware } from '../../domain/topo/hardware';
import { SAMPLE_TOPOLOGY } from '../../domain/topo/sample';
import { parseVirtual } from '../../domain/topo/virtual';
import { device, library, portGroup, rackDesign, rackFrame } from '../../test/builders';
import { TopoEditor } from './topo-editor';

describe('TopoEditor problem display', () => {
  it('renders overlapping active port problems and non-IT rack_design problems instead of No problems.', () => {
    const sw = device({
      id: 'sw-800g',
      name: '64x800G Switch',
      category: 'switch',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', heatSink: 'IHS', count: 64, speedGbps: 800, lanes: 8 })],
    });
    const cduFrame = rackFrame({ id: 'cdu-frame', name: 'CDU Sidecar', kind: 'cdu' });
    const lib = library({ devices: [sw], racks: [cduFrame] });

    const overlapYaml = `schema: dc-lab/topology@1
name: overlap
device_set_groups:
  t0:
    role: tor
    count: 2
    device_type: sw-800g
    ports:
      down: { ports: osfp{1-4}, optic: osfp-800g-dr4-ihs }
      up:   { ports: osfp{4-7}, optic: osfp-800g-dr4-ihs }
`;
    const vOverlap = parseVirtual(overlapYaml);
    const overlapProblems = [...vOverlap.problems, ...hardwareProblems(lib, vOverlap)];
    const overlapHtml = renderToStaticMarkup(
      <TopoEditor value={overlapYaml} problems={overlapProblems} onChange={() => {}} />,
    );
    expect(overlapHtml).not.toContain('No problems.');
    expect(overlapHtml).toContain('group t0: pool up: port osfp4 overlaps pool down (osfp/4)');

    const cduDesign = rackDesign({
      id: 'cdu-cooling-sidecar',
      name: 'CDU Cooling Sidecar',
      templateId: 'cdu-frame',
      abbr: 'CDU',
      placements: [newPlacement('sw1', 'sw-800g', 'SW1', { kind: 'rack', position: 1, face: 'front' })],
    });
    let rackSrc = setGroupField(SAMPLE_TOPOLOGY, 't0', ['device_type'], 'sw-800g');
    rackSrc = setGroupField(rackSrc, 't0', ['rack_design'], 'cdu-cooling-sidecar');
    const vRack = parseVirtual(rackSrc);
    const rackProblems = hardwareProblems(lib, vRack, topoHardware(lib, vRack), [cduDesign]);
    const rackHtml = renderToStaticMarkup(<TopoEditor value={rackSrc} problems={rackProblems} onChange={() => {}} />);
    expect(rackHtml).not.toContain('No problems.');
    expect(rackHtml).toContain('uses an infrastructure (cdu) rack template instead of an IT rack template');
  });
});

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
