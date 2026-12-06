import { describe, expect, it } from 'vitest';
import { create } from 'zustand';
import { renderToStaticMarkup } from 'react-dom/server';
import { CATALOG_DEVICE_FIXTURES, SHIPPED_CATALOG } from './catalog-fixture';
import { Library } from '../library/library';
import { emptyProject, type Project } from '../project/types';
import { slugify, uniqueId } from '../ids';
import { newCable, newOptic, connectorMismatch, withOpticFormFactor } from '../optics/factory';
import { DEVICE_TEMPLATES } from '../device/templates';
import { normalizePortGroup } from '../device/ports';
import { findProfile } from '../device/breakout';
import { resolvePort } from '../device/port-settings';
import { compatibleCables, portConnectors } from '../ports/optic-match';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { computeRackMetrics } from '../design/metrics';
import { buildRackBom } from '../bom/rack-bom';
import { buildRackBomTree } from '../bom/rack-bom-tree';
import { newLayout, newRow, withColo } from '../layout/factory';
import { buildDcBom, computeDcMetrics } from '../layout/metrics';
import { parseVirtual } from '../topo/virtual';
import { topoHardware } from '../topo/hardware';
import { estimateTopoBom } from '../topo/bom';
import { PortSettingFields } from '../../ui/port-setting-fields';
import { DeviceDrawing } from '../../features/devices/drawing/device-drawing';
import { createProjectSlice, type ProjectSlice } from '../../state/project-slice';

describe('CPO ELSFP laser module resolution, cage heat-sink filtering, and deleted optic/cable profile cleanup', () => {
  it('filters ELSFP laser modules by cage heat sink, ignores speedGbps on 0G laser cages, populates the faceplate, and bills laser modules across Rack, DC, and Topo BOMs', () => {
    // 1. Both UI-normalized (`withOpticFormFactor`) and raw `speedGbps: 800` ELSFP modules work cleanly:
    const uiElsfp = {
      ...withOpticFormFactor(newOptic('elsfp-ui', 'module'), 'ELSFP'),
      name: 'Acme ELSFP Laser 12W',
      powerW: 12,
    };
    expect(uiElsfp).toMatchObject({
      formFactor: 'ELSFP',
      speedGbps: 0,
      reach: 'ELS',
      fiberConnector: '',
      reachM: 0,
      powerW: 12,
    });
    expect(connectorMismatch(uiElsfp)).toBeUndefined();

    const rawSpeedElsfp = {
      ...newOptic('elsfp-raw-800g', 'module'),
      name: 'Acme Raw 800G ELSFP 12W',
      formFactor: 'ELSFP',
      powerW: 12, // retains speedGbps: 800, reach: 'DR8', fiberConnector: 'MPO-16'
    };
    const ihsElsfp = {
      ...uiElsfp,
      id: 'elsfp-ihs',
      name: 'Acme ELSFP IHS 14W',
      heatSink: 'IHS' as const,
      powerW: 14,
    };

    const cpo = DEVICE_TEMPLATES.find((t) => t.id === 'switch-cpo')!.build('acme-cpo-switch');
    cpo.name = 'Acme CPO Switch';
    // Configure 8x ELSFP cages (RHS default):
    cpo.ports = cpo.ports.map((g) => (g.id === 'els' ? { ...g, count: 8 } : g));
    cpo.breakoutProfiles = [
      {
        id: 'default',
        name: 'Default',
        groupDefaults: {
          data: { mode: '1x800G', reach: 'DR8' },
          els: { opticId: rawSpeedElsfp.id },
        },
        overrides: {},
      },
    ];

    const project: Project = {
      ...emptyProject(),
      optics: [uiElsfp, rawSpeedElsfp, ihsElsfp],
      devices: [cpo],
    };
    const lib = new Library(SHIPPED_CATALOG, project);
    const elsGroup = cpo.ports.find((g) => g.id === 'els')!;

    // 2. LaserModuleField offers RHS ELSFP modules for RHS cages and excludes IHS ELSFP modules:
    const rhsFieldHtml = renderToStaticMarkup(
      <PortSettingFields
        profile
        lib={lib}
        group={elsGroup}
        value={{}}
        onChange={() => {}}
      />,
    );
    expect(rhsFieldHtml).toContain('ELSFP external laser source');
    expect(rhsFieldHtml).toContain('Acme ELSFP Laser 12W');
    expect(rhsFieldHtml).toContain('Acme Raw 800G ELSFP 12W');
    expect(rhsFieldHtml).not.toContain('Acme ELSFP IHS 14W');

    // Switching the ELSFP cage group to IHS preserves heatSink in normalizePortGroup and offers only IHS ELSFP modules:
    const ihsGroup = normalizePortGroup({ ...elsGroup, heatSink: 'IHS' });
    expect(ihsGroup.heatSink).toBe('IHS');
    const ihsFieldHtml = renderToStaticMarkup(
      <PortSettingFields
        profile
        lib={lib}
        group={ihsGroup}
        value={{ opticId: rawSpeedElsfp.id }}
        onChange={() => {}}
      />,
    );
    expect(ihsFieldHtml).toContain('Acme ELSFP IHS 14W');
    expect(ihsFieldHtml).toContain('Acme Raw 800G ELSFP 12W (incompatible)');
    expect(ihsFieldHtml).not.toContain('ELSFP external laser source');

    // 3. Port resolution on 0G laser cages ignores `speedGbps: 800` and never exposes cable connectors:
    const profile = findProfile(cpo);
    const resolvedEls1 = resolvePort(lib, cpo, 'els/1', profile);
    expect(resolvedEls1?.optic?.id).toBe(rawSpeedElsfp.id);
    expect(portConnectors(elsGroup, resolvedEls1?.optic)).toBeUndefined();
    expect(compatibleCables(lib, elsGroup, resolvedEls1?.optic)).toEqual([]);

    // 4. Devices faceplate SVG visibly populates ELSFP cages (vs empty cages):
    const populatedSvg = renderToStaticMarkup(
      <DeviceDrawing
        device={cpo}
        ctx={{
          lib,
          resolve: (r) => resolvePort(lib, cpo, r, profile),
          selectedPorts: new Set(),
        }}
      />,
    );
    expect(populatedSvg).toContain('Module Acme Raw 800G ELSFP 12W');
    expect(populatedSvg).toContain('ELS 12W');

    const emptyCpo = {
      ...cpo,
      breakoutProfiles: [{ id: 'default', name: 'Default', groupDefaults: {}, overrides: {} }],
    };
    const emptySvg = renderToStaticMarkup(
      <DeviceDrawing
        device={emptyCpo}
        ctx={{
          lib,
          resolve: (r) => resolvePort(lib, emptyCpo, r, findProfile(emptyCpo)),
          selectedPorts: new Set(),
        }}
      />,
    );
    expect(emptySvg).not.toContain('ELS 12W');

    // 5. Rack Designer BOM, BOM tree, and metrics bill 8 x 12 W = 96 W (2600 + 96 = 2696 W -> 2.70 kW):
    const rackDesign = newDesign('switch-rack', 'Switch Rack', 'network-42ru-600');
    rackDesign.placements.push(newPlacement('p-cpo', cpo.id, 'CPO1', { kind: 'rack', position: 1, face: 'front' }));
    const rackBom = buildRackBom(lib, rackDesign);
    const rackEls = rackBom.find((l) => l.itemTypeId === rawSpeedElsfp.id);
    expect(rackEls).toMatchObject({ qty: 8, unitW: 12 });
    const rackTree = buildRackBomTree(lib, rackDesign)!;
    const cpoNode = rackTree.children[0]!.children.find((n) => n.line?.itemTypeId === cpo.id)!;
    expect(cpoNode.children.find((n) => n.line?.itemTypeId === rawSpeedElsfp.id)?.line).toMatchObject({
      qty: 8,
      unitW: 12,
    });
    const metrics = computeRackMetrics(lib, rackDesign);
    expect(metrics.typicalW).toBe(2696);
    expect(metrics.maxW).toBe(3296);

    // 6. DC Layout BOM & metrics aggregate the ELSFP laser modules across assigned racks:
    const layout = {
      ...withColo(newLayout('hall-1', 'Hall 1'), {
        rows: [newRow('row-1', 'Row 1')],
        sequence: ['row-1'],
      }),
      assignments: [
        { id: 'a1', rowId: 'row-1', startTile: 0, designId: rackDesign.id, label: 'Row1-01' },
        { id: 'a2', rowId: 'row-1', startTile: 1, designId: rackDesign.id, label: 'Row1-02' },
      ],
    };
    const dcLookup = (id: string) => (id === rackDesign.id ? rackDesign : undefined);
    expect(buildDcBom(lib, dcLookup, layout).find((l) => l.itemTypeId === rawSpeedElsfp.id)).toMatchObject({
      qty: 16,
      unitW: 12,
    });
    expect(computeDcMetrics(lib, dcLookup, layout).typicalW).toBe(5392);

    // 7. Topo Builder BOM bills 2 switches x 8 ELSFP = 16 modules at 12 W:
    const yaml = `schema: dc-lab/topology@1
name: cpo-test
device_set_groups:
  t0:
    role: tor
    count: 2
    device_type: acme-cpo-switch
    ports:
      up: p{1-2}
  t1:
    role: leaf
    count: 2
    device_type: switch-64x800g-osfp
    ports:
      down: { ports: "p{1-2}", optic: osfp-800g-dr8-ihs }
topo:
  - name: t0-t1
    from: { group: t0, ports: up }
    to: { group: t1, ports: down }
    pattern: { type: mesh, per_pair: 1 }
    cable: mmc-mpo16-smf
`;
    const v = parseVirtual(yaml);
    const hw = topoHardware(lib, v);
    const topoBom = estimateTopoBom(lib, v, {}, hw);
    expect(topoBom.lines.find((l) => l.itemTypeId === rawSpeedElsfp.id)).toMatchObject({
      qty: 16,
      unitW: 12,
    });
  });

  it('scrubs deleted opticId and cableId from built-in and custom BreakoutProfiles on delete and project load so recreated IDs never hijack ports', () => {
    const useStore = create<ProjectSlice>()((...a) => createProjectSlice(...a));
    const makeLib = () => {
      const p = useStore.getState().project;
      return new Library(SHIPPED_CATALOG, p, p.hiddenBuiltins, p.builtinProperties, p.builtinProfiles);
    };

    // 1. Create custom optic (`id: "new-optic"`) and custom cable (`id: "new-cable"`) using the app's exact slug generator:
    const firstOpticId = uniqueId(slugify('new-optic'), makeLib().optics.ids());
    expect(firstOpticId).toBe('new-optic');
    useStore.getState().upsert('optics', {
      ...newOptic(firstOpticId, 'module'),
      name: 'Acme 800G OSFP DR8',
      heatSink: 'IHS',
      powerW: 25,
    });

    const firstCableId = uniqueId(slugify('new-cable'), makeLib().cableMedia.ids());
    expect(firstCableId).toBe('new-cable');
    useStore.getState().upsert('cableMedia', {
      ...newCable(firstCableId),
      name: 'Acme Patch Cord',
    });

    // 2. Pin `new-optic` on two project switches (`switch-64x800g-osfp` and a custom switch),
    //    while also keeping an explicit empty-cage override (`opticId: ""`) to verify `""` sentinel preservation:
    const baseSw = CATALOG_DEVICE_FIXTURES.find((d) => d.id === 'switch-64x800g-osfp')!;
    useStore.getState().upsert('devices', {
      ...structuredClone(baseSw),
      defaultProfileId: 'default',
      breakoutProfiles: [
        {
          id: 'default',
          name: 'Default',
          groupDefaults: {
            osfp: { reach: 'DR8', opticId: firstOpticId },
          },
          overrides: {
            'osfp/1': { opticId: firstOpticId },
            'osfp/2': { reach: '', opticId: '' },
          },
        },
      ],
    });

    const customSw = DEVICE_TEMPLATES.find((t) => t.id === 'switch')!.build('custom-sw');
    customSw.breakoutProfiles = [
      {
        id: 'default',
        name: 'Default',
        groupDefaults: {
          data: { reach: 'DR8', opticId: firstOpticId },
        },
        overrides: {
          'data/1': { opticId: firstOpticId },
        },
      },
    ];
    useStore.getState().upsert('devices', customSw);

    const design = newDesign('switch-rack', 'Switch Rack', 'network-42ru-600');
    const placedSw = newPlacement('p1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' });
    placedSw.portSettings = { 'osfp/3': { cableId: firstCableId } };
    placedSw.groupSettings = { osfp: { cableId: firstCableId } };
    design.placements.push(placedSw);
    useStore.getState().upsert('rackDesigns', design);

    // Initially, 63 ports of `switch-64x800g-osfp` use `Acme 800G OSFP DR8` (`osfp/2` is explicitly empty):
    expect(buildRackBom(makeLib(), useStore.getState().project.rackDesigns[0]!).find((l) => l.itemTypeId === firstOpticId)?.qty).toBe(63);

    // 3. Delete `new-optic` and `new-cable`:
    useStore.getState().remove('optics', firstOpticId);
    useStore.getState().remove('cableMedia', firstCableId);

    const afterDelete = useStore.getState().project;
    const swBp = afterDelete.devices.find((d) => d.id === 'switch-64x800g-osfp')!.breakoutProfiles[0]!;
    expect(swBp.groupDefaults.osfp).toEqual({ reach: 'DR8' });
    expect('opticId' in swBp.groupDefaults.osfp!).toBe(false);
    expect(swBp.overrides['osfp/1']).toBeUndefined();
    expect(swBp.overrides['osfp/2']).toEqual({ reach: '', opticId: '' });

    const customBp = afterDelete.devices.find((d) => d.id === 'custom-sw')!.breakoutProfiles[0]!;
    expect(customBp.groupDefaults.data).toEqual({ reach: 'DR8' });
    expect(customBp.overrides['data/1']).toBeUndefined();

    expect(afterDelete.rackDesigns[0]!.placements[0]!.portSettings).toEqual({});
    expect(afterDelete.rackDesigns[0]!.placements[0]!.groupSettings).toEqual({});

    // 4. Create an unrelated new optic (`Acme Experimental Optic`) — it reuses `"new-optic"` and MUST NOT hijack `switch-64x800g-osfp`!
    const recycledOpticId = uniqueId(slugify('new-optic'), makeLib().optics.ids());
    expect(recycledOpticId).toBe('new-optic');
    useStore.getState().upsert('optics', {
      ...newOptic(recycledOpticId, 'module'),
      name: 'Acme Experimental Optic',
      heatSink: 'IHS',
      powerW: 15,
    });

    const finalLib = makeLib();
    const finalBom = buildRackBom(finalLib, useStore.getState().project.rackDesigns[0]!);
    expect(finalBom.find((l) => l.itemTypeId === recycledOpticId)).toBeUndefined();
    expect(finalBom.find((l) => l.itemTypeId === 'osfp-800g-dr8-ihs')?.qty).toBe(63);

    // 5. Loading a previously saved project with dangling `opticId` in device profiles heals on `setProject`:
    const dirtyLoaded: Project = {
      ...emptyProject('Dirty'),
      devices: [
        {
          ...structuredClone(baseSw),
          defaultProfileId: 'default',
          breakoutProfiles: [
            {
              id: 'default',
              name: 'Default',
              groupDefaults: { osfp: { reach: 'DR8', opticId: 'new-optic' } },
              overrides: { 'osfp/1': { opticId: 'new-optic' } },
            },
          ],
        },
      ],
    };
    useStore.getState().setProject(dirtyLoaded);
    const healedBp = useStore.getState().project.devices[0]!.breakoutProfiles[0]!;
    expect(healedBp.groupDefaults.osfp).toEqual({ reach: 'DR8' });
    expect(healedBp.overrides).toEqual({});
  });
});
