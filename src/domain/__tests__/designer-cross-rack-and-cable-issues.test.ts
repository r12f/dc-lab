import { afterEach, describe, expect, it } from 'vitest';
import { Library } from '../library/library';
import { SHIPPED_CATALOG, emptyProjectWithTestDevices } from './catalog-fixture';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { planCable } from '../design/cable-assign';
import { cableIssues } from '../design/connectors';
import { crossRackKeys, reconcileCrossRack, toggleCrossRack } from '../design/cross-rack';
import { designIssues } from '../design/issues';
import type { CableRun, RackDesign } from '../design/types';
import { newLayout } from '../layout/factory';
import { addRowAfter } from '../layout/insert';
import { crossCablePowerByAssignment, crossRackLayout, planCrossCables, pruneCrossCables } from '../layout/cross-cables';
import { buildDcBom } from '../layout/metrics';
import { traceTopology } from '../layout/topo-trace';
import type { DcLayout } from '../layout/types';
import { computeCablingLayout } from '../../features/designer/cabling-view';
import { useAppStore } from '../../state/store';

const lib = new Library(SHIPPED_CATALOG, emptyProjectWithTestDevices());

afterEach(() => {
  useAppStore.getState().setProject(emptyProjectWithTestDevices());
});

describe('Rack Designer port optic/speed changes vs cross-rack marks & in-rack cable checks', () => {
  it('Part A: keeps cross-rack marks visible/unmarkable, blocks dual in-rack cabling, and prunes incompatible cross-rack cables after Module Type -> FR4', () => {
    const torRack = newDesign('tor-rack', 'Tor Rack', 'network-42ru-600');
    torRack.placements.push(
      newPlacement('sw1', 'switch-32x400g-qsfpdd', 'SW1', { kind: 'rack', position: 40, face: 'front' }),
      newPlacement('sw2', 'switch-32x400g-qsfpdd', 'SW2', { kind: 'rack', position: 38, face: 'front' }),
    );
    const markTor = toggleCrossRack(torRack, [{ placementId: 'sw1', portRef: 'qsfpdd/2' }], lib);
    expect(markTor.error).toBeUndefined();
    torRack.crossRack = markTor.crossRack;

    const peerRack = newDesign('peer-rack', 'Peer Rack', 'network-42ru-600');
    peerRack.placements.push(
      newPlacement('sw1', 'switch-32x400g-qsfpdd', 'SW1', { kind: 'rack', position: 40, face: 'front' }),
    );
    peerRack.crossRack = toggleCrossRack(peerRack, [{ placementId: 'sw1', portRef: 'qsfpdd/1' }], lib).crossRack;

    const rowAdded = addRowAfter(newLayout('dc-layout', 'New DC layout'));
    const rowId = rowAdded.id!;
    const baseLayout: DcLayout = {
      ...rowAdded.layout,
      assignments: [
        { id: 'r1', rowId, startTile: 0, designId: 'tor-rack', label: 'Row1-01' },
        { id: 'r2', rowId, startTile: 1, designId: 'peer-rack', label: 'Row1-02' },
      ],
    };
    const initialLookup = (id: string) => ({ 'tor-rack': torRack, 'peer-rack': peerRack } as Record<string, RackDesign>)[id];
    const xPlan = planCrossCables(
      lib,
      initialLookup,
      baseLayout,
      [{ assignmentId: 'r1', placementId: 'sw1', portRef: 'qsfpdd/2' }],
      [{ assignmentId: 'r2', placementId: 'sw1', portRef: 'qsfpdd/1' }],
      'aec-400g-qsfpdd',
    );
    expect(xPlan.error).toBeUndefined();
    const wiredLayout: DcLayout = {
      ...baseLayout,
      crossCables: [{ id: 'xc-1', ...xPlan.cables[0] }],
    };

    useAppStore.getState().setProject({
      ...emptyProjectWithTestDevices(),
      rackDesigns: [torRack, peerRack],
      layouts: [wiredLayout],
    });

    // Before changing Module Type: 400G QSFP-DD AEC cross-rack cable is present and billed in DC BOM.
    const lookupFromStore = (id: string) => useAppStore.getState().project.rackDesigns.find((d) => d.id === id);
    expect(buildDcBom(lib, lookupFromStore, useAppStore.getState().project.layouts[0]).some((l) => l.itemTypeId === 'aec-400g-qsfpdd')).toBe(true);

    // Change SW1 and SW2 on Tor Rack to `Module Type = FR4` (`LC` fiber transceiver).
    useAppStore.getState().update('rackDesigns', 'tor-rack', (d) => ({
      ...d,
      placements: d.placements.map((p) => ({
        ...p,
        groupSettings: { ...p.groupSettings, qsfpdd: { reach: 'FR4' } },
      })),
    }));

    const updatedTor = useAppStore.getState().project.rackDesigns.find((d) => d.id === 'tor-rack')!;
    const updatedLayout = useAppStore.getState().project.layouts[0];

    // 1. Cross-rack mark migrated from port-level (`connector: undefined`) to `connector: 1` (`LC` leg):
    //    `⇄` badge stays visible in CablingView (`cross.size === 1`) and `toggleCrossRack` unmarks it cleanly.
    expect(updatedTor.crossRack).toEqual([{ placementId: 'sw1', portRef: 'qsfpdd/2', connector: 1 }]);
    const cabLayout = computeCablingLayout(lib, updatedTor, ['front', 'rear']);
    expect(cabLayout.cross.has('sw1|qsfpdd/2|1')).toBe(true);
    expect(cabLayout.cross.size).toBe(1);
    expect(crossRackLayout(lib, updatedTor)[0]?.faces[0]?.groups[0]?.ports.get(2)).toEqual([1]);

    // 2. While marked cross-rack, assigning an in-rack LC patch to `SW1` port 2 is rejected (`is a cross-rack port`).
    const blockedInRack = planCable(
      lib,
      updatedTor,
      [{ placementId: 'sw1', portRef: 'qsfpdd/2', connector: 1 }],
      [{ placementId: 'sw2', portRef: 'qsfpdd/2', connector: 1 }],
      'lc-smf',
      'auto',
    );
    expect(blockedInRack.error).toBe('qsfpdd/2.1 is a cross-rack port');

    // 3. Incompatible `400G QSFP-DD AEC` cross-rack copper cable was pruned from DC Layout, DC BOM, power, and traces!
    expect(updatedLayout.crossCables).toEqual([]);
    const dcBom = buildDcBom(lib, lookupFromStore, updatedLayout);
    expect(dcBom.find((l) => l.itemTypeId === 'qsfpdd-400g-fr4')?.qty).toBe(64);
    expect(dcBom.some((l) => l.itemTypeId === 'aec-400g-qsfpdd')).toBe(false);
    expect(crossCablePowerByAssignment(lib, lookupFromStore, updatedLayout).size).toBe(0);
    expect(traceTopology(lib, lookupFromStore, updatedLayout, { assignmentId: 'r1' }).links).toEqual([]);

    // 4. Selecting `SW1` port 2 and clicking `Unmark cross-rack` removes the mark, after which in-rack LC cabling succeeds.
    const unmarked = toggleCrossRack(updatedTor, [{ placementId: 'sw1', portRef: 'qsfpdd/2', connector: 1 }], lib);
    expect(unmarked.error).toBeUndefined();
    expect(unmarked.crossRack).toEqual([]);
    const afterUnmark = { ...updatedTor, crossRack: unmarked.crossRack };
    const allowedInRack = planCable(
      lib,
      afterUnmark,
      [{ placementId: 'sw1', portRef: 'qsfpdd/2', connector: 1 }],
      [{ placementId: 'sw2', portRef: 'qsfpdd/2', connector: 1 }],
      'lc-smf',
      'auto',
    );
    expect(allowedInRack.error).toBeUndefined();
    expect(allowedInRack.runs).toHaveLength(1);
  });

  it('reconciles cross-rack marks across multi-leg (None -> 2xDR4 -> FR4 -> None) transitions and prunes speed/fiber-mismatched crossCables', () => {
    const d = newDesign('r-osfp', 'OSFP Rack', 'network-42ru-600');
    const sw = newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 40, face: 'front' });
    d.placements.push(sw);
    d.crossRack = [{ placementId: 'sw1', portRef: 'osfp/1' }];

    // None (empty cage) -> 2x400G 2xDR4 (2x MPO-12 legs): port-level mark expands to both legs.
    const d2Leg: RackDesign = {
      ...d,
      placements: [{ ...sw, groupSettings: { osfp: { mode: '2x400G', reach: '2xDR4' } } }],
    };
    const marks2Leg = reconcileCrossRack(lib, d2Leg);
    expect(marks2Leg).toEqual([
      { placementId: 'sw1', portRef: 'osfp/1', connector: 1 },
      { placementId: 'sw1', portRef: 'osfp/1', connector: 2 },
    ]);

    // 2xDR4 -> DR8 (1x MPO-16 leg): collapses cleanly to connector 1.
    const d1Leg: RackDesign = {
      ...d2Leg,
      crossRack: marks2Leg,
      placements: [{ ...sw, groupSettings: { osfp: { mode: '1x800G', reach: 'DR8' } } }],
    };
    const marks1Leg = reconcileCrossRack(lib, d1Leg);
    expect(marks1Leg).toEqual([{ placementId: 'sw1', portRef: 'osfp/1', connector: 1 }]);

    // DR8 -> None (empty cage): collapses cleanly back to port-level `{ placementId, portRef }`.
    const dEmpty: RackDesign = {
      ...d1Leg,
      crossRack: marks1Leg,
      placements: [{ ...sw, groupSettings: {} }],
    };
    expect(reconcileCrossRack(lib, dEmpty)).toEqual([{ placementId: 'sw1', portRef: 'osfp/1' }]);
    expect(crossRackKeys(d1Leg, lib).has('sw1|osfp/1|1')).toBe(true);

    // Cross-rack cable speed & SMF/MMF compatibility pruning:
    const rA = newDesign('ra', 'Rack A', 'network-42ru-600');
    rA.placements.push({
      ...newPlacement('sw', 'switch-32x400g-qsfpdd', 'SW1', { kind: 'rack', position: 40, face: 'front' }),
      groupSettings: { qsfpdd: { reach: 'DR4' } },
    });
    rA.crossRack = [{ placementId: 'sw', portRef: 'qsfpdd/1', connector: 1 }];

    const rB = newDesign('rb', 'Rack B', 'network-42ru-600');
    rB.placements.push({
      ...newPlacement('sw', 'switch-32x400g-qsfpdd', 'SW1', { kind: 'rack', position: 40, face: 'front' }),
      groupSettings: { qsfpdd: { reach: 'DR4' } },
    });
    rB.crossRack = [{ placementId: 'sw', portRef: 'qsfpdd/1', connector: 1 }];

    const row = addRowAfter(newLayout('l', 'L'));
    const layout: DcLayout = {
      ...row.layout,
      assignments: [
        { id: 'a1', rowId: row.id!, startTile: 0, designId: 'ra', label: 'Row1-01' },
        { id: 'a2', rowId: row.id!, startTile: 1, designId: 'rb', label: 'Row1-02' },
      ],
      crossCables: [
        {
          id: 'xc-smf',
          mediaId: 'mpo12-smf',
          from: [{ assignmentId: 'a1', placementId: 'sw', portRef: 'qsfpdd/1', connector: 1 }],
          to: [{ assignmentId: 'a2', placementId: 'sw', portRef: 'qsfpdd/1', connector: 1 }],
        },
      ],
    };
    // Compatible SMF reach change (`DR4` -> `DR4+` via `4x100G` mode): MPO-12 SMF cable stays valid!
    const rA4x100Smf: RackDesign = {
      ...rA,
      placements: [{ ...rA.placements[0], groupSettings: { qsfpdd: { mode: '4x100G', reach: 'DR4' } } }],
    };
    expect(pruneCrossCables((id) => (id === 'ra' ? rA4x100Smf : rB), layout, lib).crossCables).toHaveLength(1);

    // Incompatible fiber reach change (`DR4` SMF -> `SR4` MMF): MPO-12 SMF cross-rack cable is pruned!
    const rAMmf: RackDesign = {
      ...rA,
      placements: [{ ...rA.placements[0], groupSettings: { qsfpdd: { reach: 'SR4' } } }],
    };
    expect(pruneCrossCables((id) => (id === 'ra' ? rAMmf : rB), layout, lib).crossCables).toEqual([]);
  });

  it('Part B: flags duplicate DAC / power ports, direct-attach speed mismatches, SMF/MMF fiber mismatches, and cross-rack collisions', () => {
    // 1. Check Rack: duplicate `SW1 qsfpdd/1` DAC port + `400G QSFP-DD DAC` connected to `100G`-configured `SW2`
    const checkRack = newDesign('check-rack', 'Check Rack', 'network-42ru-600');
    checkRack.placements.push(
      newPlacement('sw1', 'switch-32x400g-qsfpdd', 'SW1', { kind: 'rack', position: 40, face: 'front' }),
      {
        ...newPlacement('sw2', 'switch-32x400g-qsfpdd', 'SW2', { kind: 'rack', position: 38, face: 'front' }),
        groupSettings: { qsfpdd: { mode: '1x100G' } },
      },
      newPlacement('pdu1', 'pdu-horizontal-2ru-3ph', 'PDU1', { kind: 'rack', position: 2, face: 'front' }),
    );
    const dacRun1: CableRun = {
      id: 'c1',
      mediaId: 'dac-400g-qsfpdd',
      from: [{ placementId: 'sw1', portRef: 'qsfpdd/1' }],
      to: [{ placementId: 'sw2', portRef: 'qsfpdd/1' }],
      route: 'left',
      quantity: 1,
    };
    const dacRun2: CableRun = {
      id: 'c2',
      mediaId: 'dac-400g-qsfpdd',
      from: [{ placementId: 'sw1', portRef: 'qsfpdd/1' }],
      to: [{ placementId: 'sw2', portRef: 'qsfpdd/2' }],
      route: 'left',
      quantity: 1,
    };
    const pwrRun1: CableRun = {
      id: 'p1',
      mediaId: 'power-c13-c14',
      from: [{ placementId: 'sw1', portRef: 'psu/1' }],
      to: [{ placementId: 'pdu1', portRef: 'bank-a/1' }],
      route: 'left',
      quantity: 1,
    };
    const pwrRun2: CableRun = {
      id: 'p2',
      mediaId: 'power-c13-c14',
      from: [{ placementId: 'sw1', portRef: 'psu/1' }],
      to: [{ placementId: 'pdu1', portRef: 'bank-a/2' }],
      route: 'right',
      quantity: 1,
    };
    checkRack.cables.push(dacRun1, dacRun2, pwrRun1, pwrRun2);

    expect(cableIssues(lib, checkRack, dacRun1)).toEqual([
      'B SW2 qsfpdd/1 runs at 100G, cable end is 400G',
      'SW1 qsfpdd/1 is already connected',
    ]);
    expect(cableIssues(lib, checkRack, dacRun2)).toEqual([
      'B SW2 qsfpdd/2 runs at 100G, cable end is 400G',
      'SW1 qsfpdd/1 is already connected',
    ]);
    expect(cableIssues(lib, checkRack, pwrRun1)).toContain('SW1 psu/1 is already connected');
    expect(cableIssues(lib, checkRack, pwrRun2)).toContain('SW1 psu/1 is already connected');
    expect(designIssues(lib, checkRack).count).toBeGreaterThanOrEqual(6);

    // 2. FiberCheck Rack: MPO-12F SMF patch wired between DR4 (SMF) switches -> SW1 changed to SR4 (MMF)
    const fiberRack = newDesign('fiber-rack', 'FiberCheck Rack', 'network-42ru-600');
    fiberRack.placements.push(
      {
        ...newPlacement('sw1', 'switch-32x400g-qsfpdd', 'SW1', { kind: 'rack', position: 40, face: 'front' }),
        groupSettings: { qsfpdd: { reach: 'DR4' } },
      },
      {
        ...newPlacement('sw2', 'switch-32x400g-qsfpdd', 'SW2', { kind: 'rack', position: 38, face: 'front' }),
        groupSettings: { qsfpdd: { reach: 'DR4' } },
      },
    );
    const smfRun: CableRun = {
      id: 'f1',
      mediaId: 'mpo12-smf',
      from: [{ placementId: 'sw1', portRef: 'qsfpdd/1', connector: 1 }],
      to: [{ placementId: 'sw2', portRef: 'qsfpdd/1', connector: 1 }],
      route: 'left',
      quantity: 1,
    };
    fiberRack.cables.push(smfRun);
    expect(designIssues(lib, fiberRack).count).toBe(0);

    const fiberMismatchRack: RackDesign = {
      ...fiberRack,
      placements: fiberRack.placements.map((p) =>
        p.id === 'sw1' ? { ...p, groupSettings: { qsfpdd: { reach: 'SR4' } } } : p,
      ),
    };
    expect(cableIssues(lib, fiberMismatchRack, smfRun)).toEqual([
      'A SW1 qsfpdd/1.1 (SR4) takes MMF, cable is SMF',
    ]);
    expect(designIssues(lib, fiberMismatchRack).count).toBe(1);

    // 3. Inserting a fiber optic (`FR4` LC) into a port wired with a `400G QSFP-DD DAC` flags connector mismatch
    const dacWithOpticRack: RackDesign = {
      ...checkRack,
      cables: [dacRun1],
      placements: checkRack.placements.map((p) =>
        p.id === 'sw1'
          ? { ...p, groupSettings: { qsfpdd: { reach: 'FR4' } } }
          : p.id === 'sw2'
            ? { ...p, groupSettings: {} }
            : p,
      ),
    };
    expect(cableIssues(lib, dacWithOpticRack, dacRun1)).toEqual([
      'A SW1 qsfpdd/1 is LC, cable end is QSFP-DD',
    ]);
  });
});
