import { describe, expect, it } from 'vitest';
import { create } from 'zustand';
import { BUILTIN_CATALOG } from '../../catalog';
import { CATALOG_DEVICE_FIXTURES } from './catalog-fixture';
import { createProjectSlice, type ProjectSlice } from '../../state/project-slice';
import { Library } from '../library/library';
import { newPortGroup, newProfile } from '../device/factory';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { designIssues } from '../design/issues';
import { buildRackBom } from '../bom/rack-bom';
import { buildRackBomTree } from '../bom/rack-bom-tree';
import { bomTreeToCsv } from '../bom/csv';
import { newLayout } from '../layout/factory';
import { addRowAfter } from '../layout/insert';
import { buildDcBom } from '../layout/metrics';

function makeStore() {
  return create<ProjectSlice>()((...a) => createProjectSlice(...a));
}

function makeLib(s: ProjectSlice): Library {
  const { project } = s;
  return new Library(BUILTIN_CATALOG, project, project.hiddenBuiltins, project.builtinProperties, project.builtinProfiles);
}

describe('Deleting project-shadowed built-in catalog items reconciles rackDesigns and DC layouts', () => {
  it('prunes phantom cables, cross-rack marks, crossCables, and stale profile/mode overrides when a device loses a port group or breakout profile', () => {
    const useStore = makeStore();
    const swId = 'switch-32x400g-qsfpdd';
    const baseSw = CATALOG_DEVICE_FIXTURES.find((d) => d.id === swId)!;

    // Start with a 32x400G QSFP-DD Switch carrying an extra QSFP28 port group ('ports'), an extra mode ('16x25G'), and 'profile':
    const extraGroup = { ...newPortGroup('ports'), formFactor: 'QSFP28', speedGbps: 100, lanes: 4, count: 4 };
    const extendedSw = {
      ...structuredClone(baseSw),
      ports: [
        ...structuredClone(baseSw.ports).map((g) =>
          g.id === 'qsfpdd' ? { ...g, breakoutModes: [...g.breakoutModes, '16x25G'] } : g,
        ),
        extraGroup,
      ],
      breakoutProfiles: [...structuredClone(baseSw.breakoutProfiles), newProfile('profile', 'New profile')],
    };
    useStore.getState().upsert('devices', extendedSw);

    // Build Rack Design with SW1 & SW2 wired on 'ports/1' with 100G QSFP28 AOC and 'ports/2' marked cross-rack:
    const design = newDesign('rack-1', 'New rack design', 'network-42ru-600');
    design.placements.push(
      {
        ...newPlacement('sw1', swId, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
        breakoutProfileId: 'profile',
        groupSettings: { ports: { reach: 'AOC' }, qsfpdd: { mode: '16x25G' } },
        portSettings: { 'ports/1': { reach: 'AOC' }, 'qsfpdd/1': { mode: '16x25G' } },
      },
      {
        ...newPlacement('sw2', swId, 'SW2', { kind: 'rack', position: 3, face: 'front' }),
        groupSettings: { qsfpdd: { mode: '2x200G' } },
      },
    );
    design.cables.push({
      id: 'c1',
      mediaId: 'aoc-100g',
      from: [{ placementId: 'sw1', portRef: 'ports/1' }],
      to: [{ placementId: 'sw2', portRef: 'ports/1' }],
      route: 'left',
      quantity: 1,
    });
    design.crossRack = [{ placementId: 'sw1', portRef: 'ports/2' }];
    useStore.getState().upsert('rackDesigns', design);

    // Place two racks in DC Layout and wire SW1 ports/2 across racks with 100G QSFP28 AOC:
    const rowAdded = addRowAfter(newLayout('dc-1', 'New DC layout'));
    useStore.getState().upsert('layouts', {
      ...rowAdded.layout,
      assignments: [
        { id: 'a1', rowId: rowAdded.id!, startTile: 0, designId: design.id, label: 'Row 1 #1' },
        { id: 'a2', rowId: rowAdded.id!, startTile: 1, designId: design.id, label: 'Row 1 #2' },
      ],
      crossCables: [
        {
          id: 'xc1',
          mediaId: 'aoc-100g',
          from: [{ assignmentId: 'a1', placementId: 'sw1', portRef: 'ports/2' }],
          to: [{ assignmentId: 'a2', placementId: 'sw1', portRef: 'ports/2' }],
        },
      ],
    });

    // Baseline while extended: 0 design issues, 100G QSFP28 AOC present in Rack BOM and DC BOM:
    let lib = makeLib(useStore.getState());
    expect(designIssues(lib, useStore.getState().project.rackDesigns[0]).count).toBe(0);
    expect(buildRackBom(lib, useStore.getState().project.rackDesigns[0]).some((l) => l.itemTypeId === 'aoc-100g')).toBe(true);
    expect(useStore.getState().project.layouts[0].crossCables).toHaveLength(1);

    // Replace switch definition with baseSw (removing 'ports', '16x25G', and 'profile'):
    useStore.getState().upsert('devices', structuredClone(baseSw));

    lib = makeLib(useStore.getState());
    const revertedDesign = useStore.getState().project.rackDesigns[0];
    const revertedLayout = useStore.getState().project.layouts[0];
    const sw1 = revertedDesign.placements[0];

    expect(lib.devices.sourceOf(swId)).toBe('project');
    expect(designIssues(lib, revertedDesign).count).toBe(0);
    expect(revertedDesign.cables).toEqual([]);
    expect(revertedDesign.crossRack).toEqual([]);
    expect(sw1.breakoutProfileId).toBeUndefined();
    expect(sw1.groupSettings).toEqual({});
    expect(sw1.portSettings).toEqual({});
    expect(revertedDesign.placements[1].groupSettings).toEqual({ qsfpdd: { mode: '2x200G' } });
    expect(revertedLayout.crossCables ?? []).toEqual([]);

    expect(buildRackBom(lib, revertedDesign).filter((l) => l.kind === 'cable')).toEqual([]);
    const rackCsv = bomTreeToCsv(buildRackBomTree(lib, revertedDesign)!);
    expect(rackCsv).not.toContain('100G QSFP28 AOC');
    expect(buildDcBom(lib, (id) => (id === revertedDesign.id ? revertedDesign : undefined), revertedLayout).filter((l) => l.kind === 'cable')).toEqual([]);
  });

  it('reconciles connector legs, crossCables, and passive variant power when reverting shadowed optics and cableMedia', () => {
    const useStore = makeStore();
    const sw64 = CATALOG_DEVICE_FIXTURES.find((d) => d.id === 'switch-64x800g-osfp')!;
    useStore.getState().upsert('devices', structuredClone(sw64));

    // 1. Shadow built-in single-leg 'osfp-800g-dr8-ihs' (MPO-16) as a 2-leg '2x MPO-12' optic:
    const opticId = 'osfp-800g-dr8-ihs';
    const builtinOptic = BUILTIN_CATALOG.optics.find((o) => o.id === opticId)!;
    useStore.getState().upsert('optics', {
      ...structuredClone(builtinOptic),
      fiberConnector: '2x MPO-12',
    });

    // 2. Shadow built-in passive 'mpo12-smf' as an active cable and attach a vendor variant with typicalW:
    const cableId = 'mpo12-smf';
    const builtinCable = BUILTIN_CATALOG.cableMedia.find((c) => c.id === cableId)!;
    useStore.getState().upsert('cableMedia', {
      ...structuredClone(builtinCable),
      type: 'aoc',
      powerWPerEnd: 8,
    });
    useStore.getState().upsert('variants', {
      id: 'var-mpo12-custom',
      name: 'Acme ACM-MPO12',
      target: 'cable',
      itemId: cableId,
      vendor: 'Acme',
      model: 'ACM-MPO12',
      specs: { typicalW: 12 },
      properties: {},
    });

    const design = newDesign('rack-2', 'Optic test rack', 'network-42ru-600');
    design.placements.push({
      ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
      portSettings: { 'osfp/1': { reach: 'DR8', opticId } },
    });
    design.crossRack = [
      { placementId: 'sw1', portRef: 'osfp/1', connector: 1 },
      { placementId: 'sw1', portRef: 'osfp/1', connector: 2 },
    ];
    useStore.getState().upsert('rackDesigns', design);

    const rowAdded = addRowAfter(newLayout('dc-2', 'Optic test hall'));
    useStore.getState().upsert('layouts', {
      ...rowAdded.layout,
      assignments: [
        { id: 'a1', rowId: rowAdded.id!, startTile: 0, designId: design.id, label: 'Row 1 #1' },
        { id: 'a2', rowId: rowAdded.id!, startTile: 1, designId: design.id, label: 'Row 1 #2' },
      ],
      crossCables: [
        {
          id: 'xc-mpo12',
          mediaId: cableId,
          from: [{ assignmentId: 'a1', placementId: 'sw1', portRef: 'osfp/1', connector: 1 }],
          to: [{ assignmentId: 'a2', placementId: 'sw1', portRef: 'osfp/1', connector: 1 }],
        },
      ],
    });
    expect(useStore.getState().project.layouts[0].crossCables).toHaveLength(1);

    // Revert shadowed cableMedia 'mpo12-smf' back to built-in passive SMF -> strips typicalW on variant:
    useStore.getState().remove('cableMedia', cableId);
    expect(useStore.getState().project.variants[0].specs).toBeUndefined();

    // Revert shadowed optic 'osfp-800g-dr8-ihs' back to built-in MPO-16 -> leg .2 mark pruned and incompatible mpo12-smf crossCable pruned:
    useStore.getState().remove('optics', opticId);
    expect(useStore.getState().project.rackDesigns[0].crossRack).toEqual([
      { placementId: 'sw1', portRef: 'osfp/1', connector: 1 },
    ]);
    expect(useStore.getState().project.layouts[0].crossCables ?? []).toEqual([]);
  });
});
