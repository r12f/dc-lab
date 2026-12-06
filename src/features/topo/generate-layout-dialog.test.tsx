import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { newDesign } from '../../domain/design/factory';
import { newPlacement } from '../../domain/design/placement';
import { parseVirtual, type Topology } from '../../domain/topo/virtual';
import { device, library, portGroup } from '../../test/builders';
import { buildGeneratedLayoutCommit, GenerateLayoutDialog } from './generate-layout-dialog';

describe('GenerateLayoutDialog zero-rack guard', () => {
  it('disables Generate when total racks is 0, warns on infrastructure-template designs, and preserves existing YAML', () => {
    const leafSwitch = device({
      id: 'leaf-switch',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const lib = library({ devices: [leafSwitch] });

    const source = [
      'schema: dc-lab/topology@1',
      'name: Leaf Pod',
      'dc:',
      '  id: pod1',
      'device_set_groups:',
      '  leaf:',
      '    role: leaf',
      '    count: 4',
      `    device_type: ${leafSwitch.id}`,
      '    ports:',
      '      up: osfp{1-4}',
      'device_labels:',
      '  - name: rack',
      '    values:',
      '      - value: R01-01',
      '        match: { group: leaf }',
      'mapping:',
      '  - group: leaf',
      '    members:',
      '      - select: { rack: R01-01 }',
    ].join('\n');
    const topo: Topology = { id: 'leaf-pod', source };
    const virtual = parseVirtual(source, topo.id);
    expect(virtual.problems).toEqual([]);

    const accidentalCduSwitchRack = {
      ...newDesign('leaf-on-cdu', 'Leaf Switch Rack', 'cdu-rack-sidecar', 'LEAF'),
      placements: [newPlacement('sw1', leafSwitch.id, 'SW1', { kind: 'rack', position: 1, face: 'front' })],
    };

    const dialogHtml = renderToStaticMarkup(
      <GenerateLayoutDialog
        topo={topo}
        virtual={virtual}
        lib={lib}
        rackDesigns={[accidentalCduSwitchRack]}
        existingLayouts={[]}
        onCancel={() => {}}
        onConfirm={() => {}}
      />,
    );
    expect(dialogHtml).toContain('Unmapped (no matching rack design)');
    expect(dialogHtml).toContain('uses an infrastructure (cdu) rack template');
    expect(dialogHtml).toContain('Cannot generate an empty layout');
    expect(dialogHtml).toMatch(/<button[^>]*disabled=""[^>]*>Generate<\/button>/);

    const commitZero = buildGeneratedLayoutCommit({
      topo,
      virtual,
      lib,
      rackDesigns: [accidentalCduSwitchRack],
      existingLayouts: [],
      layoutName: 'Leaf Pod',
      writeBackDeviceLabels: true,
    });
    expect(commitZero.layout.assignments).toHaveLength(0);
    expect(commitZero.nextSource).toBe(source);
    expect(commitZero.nextSource).toContain('value: R01-01');
    expect(commitZero.nextSource).not.toContain('device_labels: []');
    expect(commitZero.nextSource).not.toContain('mapping: []');
  });
});
