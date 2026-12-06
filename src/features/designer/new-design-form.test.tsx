import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { newDesign } from '../../domain/design/factory';
import { newPlacement } from '../../domain/design/placement';
import { synthesizeDcLayoutFromTopo } from '../../domain/layout/from-topo';
import { rackRole } from '../../domain/rack/types';
import { parseVirtual } from '../../domain/topo/virtual';
import { device, library, portGroup } from '../../test/builders';
import { defaultRackTemplateId, NewDesignForm, orderedRackTemplatesForNewDesign } from './new-design-form';

describe('NewDesignForm default rack template ordering', () => {
  it('defaults to a standard RU IT rack ahead of infrastructure racks and synthesizes matching topo layouts', () => {
    const leafSwitch = device({
      id: 'leaf-switch',
      ports: [portGroup({ id: 'osfp', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8 })],
    });
    const lib = library({ devices: [leafSwitch] });
    const allRacks = lib.racks.items();
    expect(allRacks[0]?.id).toBe('cdu-rack-sidecar');

    const defaultId = defaultRackTemplateId(allRacks);
    expect(defaultId).toBe('network-42ru-600');
    const defaultTpl = lib.racks.get(defaultId)!;
    expect(rackRole(defaultTpl.kind)).toBe('it');
    expect(defaultTpl.unitSystem).toBe('RU');

    const ordered = orderedRackTemplatesForNewDesign(allRacks);
    const firstInfraIdx = ordered.findIndex((r) => rackRole(r.kind) !== 'it');
    const lastItIdx = ordered.map((r) => rackRole(r.kind) === 'it').lastIndexOf(true);
    expect(firstInfraIdx).toBeGreaterThan(lastItIdx);

    const formHtml = renderToStaticMarkup(<NewDesignForm lib={lib} onCreate={() => {}} onCancel={() => {}} />);
    expect(formHtml).toMatch(/<option value="network-42ru-600" selected="">Network Rack 42RU<\/option>/);
    expect(formHtml).not.toMatch(/<option value="cdu-rack-sidecar" selected="">/);

    const ouOnly = allRacks.filter((r) => r.unitSystem === 'OU' || rackRole(r.kind) !== 'it');
    expect(defaultRackTemplateId(ouOnly)).toBe('orv3-44ou');
    const infraOnly = allRacks.filter((r) => rackRole(r.kind) !== 'it');
    expect(defaultRackTemplateId(infraOnly)).toBe('cdu-rack-sidecar');

    const leafRack = {
      ...newDesign('leaf-switch-rack', 'Leaf Switch Rack', defaultId, 'LEAF'),
      placements: [newPlacement('sw1', leafSwitch.id, 'SW1', { kind: 'rack', position: 1, face: 'front' })],
    };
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
    ].join('\n');
    const virtual = parseVirtual(source);
    expect(virtual.problems).toEqual([]);

    const res = synthesizeDcLayoutFromTopo({ topo: virtual, rackDesigns: [leafRack], lib });
    expect(res.layout.assignments).toHaveLength(4);
    expect(res.groupPlans[0]?.designId).toBe('leaf-switch-rack');
    expect(res.groupPlans[0]?.rackCount).toBe(4);
  });
});
