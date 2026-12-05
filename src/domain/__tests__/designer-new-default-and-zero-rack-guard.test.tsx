import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { SHIPPED_CATALOG } from './catalog-fixture';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { rackRole } from '../rack/types';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { synthesizeDcLayoutFromTopo } from '../layout/from-topo';
import { parseVirtual, type Topology } from '../topo/virtual';
import {
  defaultRackTemplateId,
  NewDesignForm,
  orderedRackTemplatesForNewDesign,
} from '../../features/designer/new-design-form';
import {
  buildGeneratedLayoutCommit,
  GenerateLayoutDialog,
} from '../../features/topo/generate-layout-dialog';

describe('Rack Designer + New default IT template & Generate Layout 0-rack guard', () => {
  it('defaults NewDesignForm to a standard RU IT rack instead of CDU Sidecar Rack and matches Generate Layout cleanly', () => {
    const lib = new Library(SHIPPED_CATALOG, emptyProject());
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

    const formHtml = renderToStaticMarkup(
      <NewDesignForm lib={lib} onCreate={() => {}} onCancel={() => {}} />,
    );
    expect(formHtml).toMatch(/<option value="network-42ru-600" selected="">Network Rack 42RU<\/option>/);
    expect(formHtml).not.toMatch(/<option value="cdu-rack-sidecar" selected="">/);

    // Fallback chain: OU IT rack -> non-IT rack
    const ouOnly = allRacks.filter((r) => r.unitSystem === 'OU' || rackRole(r.kind) !== 'it');
    expect(defaultRackTemplateId(ouOnly)).toBe('orv3-44ou');
    const infraOnly = allRacks.filter((r) => rackRole(r.kind) !== 'it');
    expect(defaultRackTemplateId(infraOnly)).toBe('cdu-rack-sidecar');

    // Creating a switch rack design from the default template matches Generate Layout as 4 -> 4 racks
    const leafRack = {
      ...newDesign('leaf-switch-rack', 'Leaf Switch Rack', defaultId, 'LEAF'),
      placements: [
        newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
      ],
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
      '    device_type: switch-64x800g-osfp',
      '    ports:',
      '      up: osfp{1-4}',
    ].join('\n');
    const virtual = parseVirtual(source);
    expect(virtual.problems).toEqual([]);

    const res = synthesizeDcLayoutFromTopo({
      topo: virtual,
      rackDesigns: [leafRack],
      lib,
    });
    expect(res.layout.assignments).toHaveLength(4);
    expect(res.groupPlans[0]?.designId).toBe('leaf-switch-rack');
    expect(res.groupPlans[0]?.rackCount).toBe(4);
  });

  it('disables Generate when Total racks is 0, warns on infrastructure-template designs, and refuses to wipe existing device_labels / mapping', () => {
    const lib = new Library(SHIPPED_CATALOG, emptyProject());
    const source = [
      'schema: dc-lab/topology@1',
      'name: Leaf Pod',
      'dc:',
      '  id: pod1',
      'device_set_groups:',
      '  leaf:',
      '    role: leaf',
      '    count: 4',
      '    device_type: switch-64x800g-osfp',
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
    const topo: Topology = {
      id: 'leaf-pod',
      source,
    };
    const virtual = parseVirtual(source, topo.id);
    expect(virtual.problems).toEqual([]);

    // Misconfigured switch design on a CDU sidecar rack template
    const accidentalCduSwitchRack = {
      ...newDesign('leaf-on-cdu', 'Leaf Switch Rack', 'cdu-rack-sidecar', 'LEAF'),
      placements: [
        newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
      ],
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

    // Defense-in-depth: buildGeneratedLayoutCommit preserves existing YAML when 0 racks are synthesized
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
