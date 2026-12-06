import { describe, expect, it } from 'vitest';
import { project, rackDesign } from '../../test/builders';
import { uniqueId } from '../ids';
import { newLayout } from '../layout/factory';
import { collectTopologyReferencedIds, reservedCatalogIds, reservedRackDesignIds } from './reserved-ids';

describe('reserved IDs across topologies and layouts', () => {
  it('reserves IDs from incomplete links, mid-edit syntactically invalid YAML, and standalone layouts, and frees IDs once unreferenced', () => {
    const incompleteAndBrokenTopos = [
      {
        source: `schema: dc-lab/topology@1
name: incomplete-links
device_set_groups:
  leaf:
    device_type: custom-leaf-sw
    rack_design: custom-leaf-rack
    ports:
      up:
        ports: "p{1-4}"
        optic: custom-leaf-optic
topo:
  - name: incomplete-link
    cable: custom-half-cable
`,
      },
      {
        source: `schema: dc-lab/topology@1
name: mid-edit-broken
# device_type: commented-out-switch
# optic: commented-out-optic
# cable: commented-out-cable
# rack_design: commented-out-rack-design
device_set_groups:
  spine:
    device_type: "broken-yaml-switch"
    rack_design: 'broken-yaml-rack-design'
    ports:
      down: { ports: "p{1-4}", optic: broken-yaml-optic }
topo:
  - name: broken-link
    cable: broken-yaml-cable
    syntax error line without colon
`,
      },
    ];

    const refs = collectTopologyReferencedIds(incompleteAndBrokenTopos);
    expect([...refs.devices].sort()).toEqual(['broken-yaml-switch', 'custom-leaf-sw']);
    expect([...refs.optics].sort()).toEqual(['broken-yaml-optic', 'custom-leaf-optic']);
    expect([...refs.cableMedia].sort()).toEqual(['broken-yaml-cable', 'custom-half-cable']);
    expect([...refs.rackDesigns].sort()).toEqual(['broken-yaml-rack-design', 'custom-leaf-rack']);

    const standaloneLayout = {
      ...newLayout('imported-dc', 'Imported DC'),
      assignments: [{ id: 'a1', rowId: 'r1', startTile: 0, designId: 'standalone-rack-design', label: 'R01-01' }],
    };

    const projectWithRefs = project({
      layouts: [standaloneLayout],
      topologies: incompleteAndBrokenTopos.map((t, idx) => ({
        id: `t-${idx}`,
        source: t.source,
      })),
    });

    expect(reservedCatalogIds(projectWithRefs, 'devices')).toContain('custom-leaf-sw');
    expect(reservedCatalogIds(projectWithRefs, 'devices')).toContain('broken-yaml-switch');
    expect(reservedCatalogIds(projectWithRefs, 'devices')).not.toContain('commented-out-switch');

    expect(reservedCatalogIds(projectWithRefs, 'optics')).toContain('custom-leaf-optic');
    expect(reservedCatalogIds(projectWithRefs, 'optics')).toContain('broken-yaml-optic');
    expect(reservedCatalogIds(projectWithRefs, 'optics')).not.toContain('commented-out-optic');

    expect(reservedCatalogIds(projectWithRefs, 'cableMedia')).toContain('custom-half-cable');
    expect(reservedCatalogIds(projectWithRefs, 'cableMedia')).toContain('broken-yaml-cable');
    expect(reservedCatalogIds(projectWithRefs, 'cableMedia')).not.toContain('commented-out-cable');

    expect(reservedRackDesignIds(projectWithRefs)).toContain('custom-leaf-rack');
    expect(reservedRackDesignIds(projectWithRefs)).toContain('broken-yaml-rack-design');
    expect(reservedRackDesignIds(projectWithRefs)).toContain('standalone-rack-design');
    expect(reservedRackDesignIds(projectWithRefs)).not.toContain('commented-out-rack-design');

    expect(uniqueId('standalone-rack-design', reservedRackDesignIds(projectWithRefs))).toBe('standalone-rack-design-2');

    const clearedProject = project({
      rackDesigns: [rackDesign({ id: 'other-design', name: 'Other design', templateId: 'network-42ru-600' })],
    });
    expect(uniqueId('custom-leaf-sw', reservedCatalogIds(clearedProject, 'devices'))).toBe('custom-leaf-sw');
    expect(uniqueId('custom-leaf-optic', reservedCatalogIds(clearedProject, 'optics'))).toBe('custom-leaf-optic');
    expect(uniqueId('custom-half-cable', reservedCatalogIds(clearedProject, 'cableMedia'))).toBe('custom-half-cable');
    expect(uniqueId('custom-leaf-rack', reservedRackDesignIds(clearedProject))).toBe('custom-leaf-rack');
  });
});
