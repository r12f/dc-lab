import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { create } from 'zustand';
import { BUILTIN_CATALOG } from '../../catalog';
import { createProjectSlice, type ProjectSlice } from '../../state/project-slice';
import { Library } from '../library/library';
import { DEVICE_TEMPLATES } from '../device/templates';
import { newProfile } from '../device/factory';
import { uniqueId } from '../ids';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { computeRackMetrics } from '../design/metrics';
import { buildRackBom } from '../bom/rack-bom';
import { buildRackBomTree } from '../bom/rack-bom-tree';
import { bomTreeToCsv } from '../bom/csv';
import { newLayout } from '../layout/factory';
import { addRowAfter } from '../layout/insert';
import { buildDcBom } from '../layout/metrics';
import { RackSummaryPanel } from '../../features/designer/rack-summary-panel';

function makeStore() {
  return create<ProjectSlice>()((...a) => createProjectSlice(...a));
}

function makeLib(s: ProjectSlice): Library {
  const { project } = s;
  return new Library(BUILTIN_CATALOG, project, project.hiddenBuiltins, project.builtinProperties, project.builtinProfiles);
}

describe('Breakout profile deletion/reset cleanup, port-shrink override pruning, and unrated rack stat highlights', () => {
  it('clears orphaned placement breakoutProfileId on Delete profile and Reset to built-in profiles so new profiles never hijack placed devices', () => {
    const useStore = makeStore();
    const swId = 'switch-64x800g-osfp';
    const baseSw = BUILTIN_CATALOG.devices.find((d) => d.id === swId)!;

    // 1. Add non-default profile 'profile' (DR8) to built-in 64x800G OSFP Switch (2PSU):
    const pDr8Id = uniqueId('profile', baseSw.breakoutProfiles.map((p) => p.id));
    expect(pDr8Id).toBe('profile');
    const pDr8 = { ...newProfile(pDr8Id, 'New profile'), groupDefaults: { osfp: { reach: 'DR8' } } };
    useStore.getState().setBuiltinProfiles(swId, {
      defaultProfileId: baseSw.defaultProfileId,
      breakoutProfiles: [...baseSw.breakoutProfiles, pDr8],
    });

    // 2. Place SW1 with breakoutProfileId = 'profile' in Rack Designer and assign rack in DC Layout:
    const design = newDesign('rack-1', 'New rack design', 'network-42ru-600');
    design.placements.push({
      ...newPlacement('sw1', swId, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
      breakoutProfileId: pDr8Id,
    });
    useStore.getState().upsert('rackDesigns', design);

    const rowAdded = addRowAfter(newLayout('dc-1', 'Hall 1'));
    useStore.getState().upsert('layouts', {
      ...rowAdded.layout,
      assignments: [{ id: 'a1', rowId: rowAdded.id!, startTile: 0, designId: design.id, label: 'Row 1 #1' }],
    });

    // Baseline: 64x DR8 transceivers billed in Rack BOM and DC BOM:
    let lib = makeLib(useStore.getState());
    expect(buildRackBom(lib, useStore.getState().project.rackDesigns[0]).find((l) => l.category === 'Optic')?.qty).toBe(64);
    expect(buildDcBom(lib, (id) => useStore.getState().project.rackDesigns.find((d) => d.id === id), useStore.getState().project.layouts[0]).find((l) => l.category === 'Optic')?.qty).toBe(64);

    // 3a. Delete 'profile' on the built-in switch -> SW1.breakoutProfileId clears to undefined:
    useStore.getState().setBuiltinProfiles(swId, {
      defaultProfileId: baseSw.defaultProfileId,
      breakoutProfiles: baseSw.breakoutProfiles,
    });
    expect(useStore.getState().project.rackDesigns[0].placements[0].breakoutProfileId).toBeUndefined();

    // 3b. Re-add a new non-default profile (again getting id = 'profile', with 2xSR4) -> SW1 stays on Device default (0 optics)!
    const pSr4Id = uniqueId('profile', baseSw.breakoutProfiles.map((p) => p.id));
    expect(pSr4Id).toBe('profile');
    const pSr4 = { ...newProfile(pSr4Id, 'New profile'), groupDefaults: { osfp: { reach: '2xSR4' } } };
    useStore.getState().setBuiltinProfiles(swId, {
      defaultProfileId: baseSw.defaultProfileId,
      breakoutProfiles: [...baseSw.breakoutProfiles, pSr4],
    });
    lib = makeLib(useStore.getState());
    const afterDeleteDesign = useStore.getState().project.rackDesigns[0];
    expect(afterDeleteDesign.placements[0].breakoutProfileId).toBeUndefined();
    expect(buildRackBom(lib, afterDeleteDesign).filter((l) => l.category === 'Optic')).toEqual([]);
    const csvAfterDelete = bomTreeToCsv(buildRackBomTree(lib, afterDeleteDesign)!);
    expect(csvAfterDelete).not.toContain('2xSR4');
    expect(buildDcBom(lib, (id) => useStore.getState().project.rackDesigns.find((d) => d.id === id), useStore.getState().project.layouts[0]).filter((l) => l.category === 'Optic')).toEqual([]);

    // 4. Assign 'profile' explicitly to SW1 again, then click 'Reset to built-in profiles' (setBuiltinProfiles(swId, undefined)):
    useStore.getState().update('rackDesigns', design.id, (d) => ({
      ...d,
      placements: d.placements.map((p) => ({ ...p, breakoutProfileId: pSr4Id })),
    }));
    expect(useStore.getState().project.rackDesigns[0].placements[0].breakoutProfileId).toBe('profile');

    useStore.getState().setBuiltinProfiles(swId, undefined);
    expect(useStore.getState().project.rackDesigns[0].placements[0].breakoutProfileId).toBeUndefined();

    // Adding another '+ Profile' ('profile' = 2xSR4) after reset also leaves SW1 untouched on Device default:
    useStore.getState().setBuiltinProfiles(swId, {
      defaultProfileId: baseSw.defaultProfileId,
      breakoutProfiles: [...baseSw.breakoutProfiles, pSr4],
    });
    lib = makeLib(useStore.getState());
    const afterResetDesign = useStore.getState().project.rackDesigns[0];
    expect(afterResetDesign.placements[0].breakoutProfileId).toBeUndefined();
    expect(buildRackBom(lib, afterResetDesign).filter((l) => l.category === 'Optic')).toEqual([]);
  });

  it('prunes stale placement portSettings/groupSettings and device profile overrides when ports are shrunk or port groups are removed', () => {
    const useStore = makeStore();
    const swTpl = DEVICE_TEMPLATES.find((t) => t.id === 'switch')!;
    const customSw = swTpl.build('custom-sw'); // data/1..32 + mgmt/1
    customSw.breakoutProfiles = [
      {
        id: 'default',
        name: 'Default',
        groupDefaults: { data: { reach: 'DR8' }, mgmt: { mode: '1x1G' } },
        overrides: { 'data/1': { reach: '2xSR4' }, 'data/32': { reach: '2xSR4' }, 'mgmt/1': { mode: '1x1G' } },
      },
      { id: 'temp', name: 'Temp', groupDefaults: {}, overrides: {} },
    ];
    useStore.getState().upsert('devices', customSw);

    const design = newDesign('rack-2', 'Custom rack', 'network-42ru-600');
    design.placements.push({
      ...newPlacement('sw1', customSw.id, 'SW1', { kind: 'rack', position: 1, face: 'front' }),
      breakoutProfileId: 'temp',
      groupSettings: { data: { reach: 'DR8' }, mgmt: { mode: '1x1G' } },
      portSettings: { 'data/1': { reach: '2xFR4' }, 'data/32': { reach: '2xSR4' }, 'mgmt/1': { mode: '1x1G' } },
    });
    useStore.getState().upsert('rackDesigns', design);

    // Shrink 'data' from 32 -> 16 ports, remove 'mgmt' port group, and delete 'temp' profile:
    useStore.getState().update('devices', customSw.id, (dev) => ({
      ...dev,
      ports: dev.ports.filter((g) => g.id !== 'mgmt').map((g) => (g.id === 'data' ? { ...g, count: 16 } : g)),
      breakoutProfiles: dev.breakoutProfiles.filter((bp) => bp.id !== 'temp'),
    }));

    const savedDev = useStore.getState().project.devices[0];
    expect(savedDev.breakoutProfiles[0].groupDefaults).toEqual({ data: { reach: 'DR8' } });
    expect(savedDev.breakoutProfiles[0].overrides).toEqual({ 'data/1': { reach: '2xSR4' } });

    const savedPlacement = useStore.getState().project.rackDesigns[0].placements[0];
    expect(savedPlacement.breakoutProfileId).toBeUndefined();
    expect(savedPlacement.groupSettings).toEqual({ data: { reach: 'DR8' } });
    expect(savedPlacement.portSettings).toEqual({ 'data/1': { reach: '2xFR4' } });

    // Regrow 'data' back to 32 ports -> data/32 inherits group setting ('DR8'), not stale '2xSR4':
    useStore.getState().update('devices', customSw.id, (dev) => ({
      ...dev,
      ports: dev.ports.map((g) => (g.id === 'data' ? { ...g, count: 32 } : g)),
    }));
    const regrownBom = buildRackBom(makeLib(useStore.getState()), useStore.getState().project.rackDesigns[0]);
    expect(regrownBom.filter((l) => l.category === 'Optic').map((l) => [l.itemTypeId, l.qty])).toEqual([
      ['osfp-800g-2xfr4', 1],
      ['osfp-800g-dr8', 31],
    ]);
  });

  it('omits .stat.warn on Max power and Payload / limit when rack maxPowerW or maxLoadKg is 0 (unrated) and warns when > 0 limits are exceeded', () => {
    const useStore = makeStore();
    const baseRack = BUILTIN_CATALOG.racks.find((r) => r.id === 'network-42ru-600')!;
    const unratedRack = { ...structuredClone(baseRack), id: 'unrated-rack', name: 'Unrated Rack', maxPowerW: 0, maxLoadKg: 0 };
    const tightRack = { ...structuredClone(baseRack), id: 'tight-rack', name: 'Tight Rack', maxPowerW: 1000, maxLoadKg: 10 };
    useStore.getState().upsert('racks', unratedRack);
    useStore.getState().upsert('racks', tightRack);

    const unratedDesign = newDesign('d-unrated', 'Unrated Design', unratedRack.id);
    unratedDesign.placements.push(newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }));

    const tightDesign = newDesign('d-tight', 'Tight Design', tightRack.id);
    tightDesign.placements.push(newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }));

    const lib = makeLib(useStore.getState());

    // Unrated (0 W / 0 kg): 0 warnings AND 0 .stat.warn elements!
    expect(computeRackMetrics(lib, unratedDesign).warnings).toEqual([]);
    const unratedHtml = renderToStaticMarkup(<RackSummaryPanel lib={lib} design={unratedDesign} />);
    expect(unratedHtml).not.toContain('stat warn');

    // Tight rated rack (1000 W / 10 kg): both warnings AND two .stat.warn elements!
    expect(computeRackMetrics(lib, tightDesign).warnings).toHaveLength(2);
    const tightHtml = renderToStaticMarkup(<RackSummaryPanel lib={lib} design={tightDesign} />);
    const warnMatches = tightHtml.match(/class="stat warn"/g) ?? [];
    expect(warnMatches).toHaveLength(2);
  });
});
