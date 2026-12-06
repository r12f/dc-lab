import { describe, expect, it } from 'vitest';
import { planCrossCables } from '../layout/cross-cables';
import { cableConnectorPairs, traceTopology } from '../layout/topo-trace';
import { Library } from '../library/library';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { emptyProject } from '../project/types';
import { newCable } from '../optics/factory';
import type { CableMedia } from '../optics/types';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { toggleCrossRack } from '../design/cross-rack';
import type { RackDesign } from '../design/types';
import { newLayout } from '../layout/factory';
import type { CrossRackEnd, DcLayout } from '../layout/types';

// Rack A: 16 switches, each with a 100G PSM4 (MPO) service port. Rack B: a 288x MMC-16 housing.
const sw: RackDesign = {
  id: 'sw', name: 'sw', templateId: 'network-48ru-600', cables: [],
  placements: Array.from({ length: 16 }, (_, i) => ({
    id: `s${i + 1}`, deviceId: 'switch-64x1600g-osfp', label: `S${i + 1}`, mount: { kind: 'rack', position: 1 + 2 * i, face: 'front' },
    portSettings: { 'service/1': { opticId: 'qsfp28-100g-psm4' } }, groupSettings: {},
  })),
  crossRack: Array.from({ length: 16 }, (_, i) => ({ placementId: `s${i + 1}`, portRef: 'service/1', connector: 1 })),
} as unknown as RackDesign;
const fh: RackDesign = {
  id: 'fh', name: 'fh', templateId: 'network-48ru-600', cables: [],
  placements: [{ id: 'h', deviceId: 'fiber-housing-2ru-288xmmc16', label: 'FH1', mount: { kind: 'rack', position: 40, face: 'front' }, portSettings: {}, groupSettings: {} }],
  crossRack: Array.from({ length: 20 }, (_, i) => ({ placementId: 'h', portRef: `rt1/${i + 1}`, connector: 1 })),
} as unknown as RackDesign;
const layout: DcLayout = {
  ...newLayout('l', 'L'),
  assignments: [{ id: 'A', rowId: 'r', startTile: 0, designId: 'sw', label: 'A' }, { id: 'B', rowId: 'r', startTile: 1, designId: 'fh', label: 'B' }],
};
const designs = (id: string) => [sw, fh].find((d) => d.id === id);

describe('cross-rack trunk on fewer connectors than its legs', () => {
  it('one 10x MMC-16 / 20x MPO-8 trunk on 10 housing ports and 16 service ports (4 MPO legs spare, 16 1:2 trace links)', () => {
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());
    const mmc: CrossRackEnd[] = Array.from({ length: 10 }, (_, i) => ({ assignmentId: 'B', placementId: 'h', portRef: `rt1/${i + 1}`, connector: 1 }));
    const mpo: CrossRackEnd[] = Array.from({ length: 16 }, (_, i) => ({ assignmentId: 'A', placementId: `s${i + 1}`, portRef: 'service/1', connector: 1 }));
    const plan = planCrossCables(lib, designs, layout, mpo, mmc, 'mmc16-mpo8-160f-trunk-smf');
    expect(plan.error).toBeUndefined();
    expect(plan.cables).toHaveLength(1);
    expect(plan.cables[0].from).toHaveLength(10);
    expect(plan.cables[0].to).toHaveLength(16);

    // Tracing the partial 10 -> 16 trunk maps MMC 0..7 -> MPO 0..15 (16 links, leaving housing ports 9 & 10 spare)
    // instead of a 10 x 16 = 160 all-to-all mesh.
    const wired: DcLayout = { ...layout, crossCables: [{ id: 'xc-trunk', ...plan.cables[0] }] };
    const traced = traceTopology(lib, designs, wired, { assignmentId: 'B' });
    expect(traced.links).toHaveLength(16);
  });

  it('rejects unequal or non-proportional A/B connector counts on trunks, shuffles, and breakouts while accepting proportional partial trunks', () => {
    const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());

    let ppAndSw = newDesign('pp-sw', 'Housing & Switch Rack', 'network-48ru-600', 'PSW');
    ppAndSw.placements.push(
      newPlacement('pp1', 'fiber-housing-2ru-144xmpo8', 'PP1', { kind: 'rack', position: 44, face: 'front' }),
      {
        ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 40, face: 'front' }),
        breakoutProfileId: 'all-2x400g',
      },
      newPlacement('ocs1', 'ocs-64x64', 'OCS1', { kind: 'rack', position: 36, face: 'front' }),
    );
    ppAndSw = {
      ...ppAndSw,
      crossRack: toggleCrossRack(
        ppAndSw,
        [
          ...[1, 2, 3, 4].map((i) => ({ placementId: 'pp1', portRef: `rc1/${i}`, connector: 1 })),
          { placementId: 'sw1', portRef: 'osfp/1', connector: 1 },
          { placementId: 'sw1', portRef: 'osfp/1', connector: 2 },
          { placementId: 'sw1', portRef: 'osfp/2', connector: 1 },
          { placementId: 'sw1', portRef: 'osfp/2', connector: 2 },
          ...[1, 2, 3, 4].map((i) => ({ placementId: 'ocs1', portRef: `lc/${i}`, connector: 1 })),
        ],
        lib,
      ).crossRack,
    };

    const twoRacks: DcLayout = {
      ...newLayout('dc-counts', 'Counts DC'),
      assignments: [
        { id: 'rA', rowId: 'r', startTile: 0, designId: ppAndSw.id, label: 'C01-Row1-01' },
        { id: 'rB', rowId: 'r', startTile: 1, designId: ppAndSw.id, label: 'C01-Row2-01' },
      ],
    };
    const lookup = (id: string) => (id === ppAndSw.id ? ppAndSw : designs(id));

    // 1. 20x20 straight trunk: 3 on A vs 2 on B is rejected; 3 vs 3 is accepted as 1 partial trunk (17 spare legs).
    const ppEnd = (assignmentId: string, idx: number): CrossRackEnd => ({
      assignmentId,
      placementId: 'pp1',
      portRef: `rc1/${idx}`,
      connector: 1,
    });
    const trunk3vs2 = planCrossCables(
      lib,
      lookup,
      twoRacks,
      [ppEnd('rA', 1), ppEnd('rA', 2), ppEnd('rA', 3)],
      [ppEnd('rB', 1), ppEnd('rB', 2)],
      'mpo8-160f-trunk-smf',
    );
    expect(trunk3vs2.cables).toEqual([]);
    expect(trunk3vs2.error).toBe('3 connector(s) on A but 2 on B');

    const trunk3vs3 = planCrossCables(
      lib,
      lookup,
      twoRacks,
      [ppEnd('rA', 1), ppEnd('rA', 2), ppEnd('rA', 3)],
      [ppEnd('rB', 1), ppEnd('rB', 2), ppEnd('rB', 3)],
      'mpo8-160f-trunk-smf',
    );
    expect(trunk3vs3.error).toBeUndefined();
    expect(trunk3vs3.cables).toHaveLength(1);

    // Legacy / persisted unbalanced 3 -> 2 straight trunk still pairs 1:1 (2 links), never a 3 x 2 = 6 mesh.
    const legacyUnbalanced: DcLayout = {
      ...twoRacks,
      crossCables: [
        {
          id: 'xc-legacy',
          mediaId: 'mpo8-160f-trunk-smf',
          from: [ppEnd('rA', 1), ppEnd('rA', 2), ppEnd('rA', 3)],
          to: [ppEnd('rB', 1), ppEnd('rB', 2)],
        },
      ],
    };
    expect(traceTopology(lib, lookup, legacyUnbalanced, { assignmentId: 'rA' }).links).toHaveLength(2);
    expect(cableConnectorPairs(lib.cableMedia.get('mpo8-160f-trunk-smf'), 3, 2, 'a')).toEqual([
      [0, 0],
      [1, 1],
    ]);

    // 2. Shuffle cables (2x2, 4x2, 4x4): 2 on A vs 1 on B is rejected on all shuffles; 2 vs 2 on 4x4 shuffle is rejected.
    const swEnd = (assignmentId: string, port: number, leg: 1 | 2): CrossRackEnd => ({
      assignmentId,
      placementId: 'sw1',
      portRef: `osfp/${port}`,
      connector: leg,
    });
    expect(
      planCrossCables(lib, lookup, twoRacks, [swEnd('rA', 1, 1), swEnd('rA', 1, 2)], [swEnd('rB', 1, 1)], 'mpo8-2x2-shuffle-smf').error,
    ).toBe('1 B connectors is not a multiple of 2 (cable B end)');
    expect(
      planCrossCables(lib, lookup, twoRacks, [swEnd('rA', 1, 1), swEnd('rA', 1, 2)], [swEnd('rB', 1, 1)], 'mpo8-4x2-shuffle-smf').error,
    ).toBe('2 A connectors is not a multiple of 4 (cable A end)');
    expect(
      planCrossCables(lib, lookup, twoRacks, [swEnd('rA', 1, 1), swEnd('rA', 1, 2)], [swEnd('rB', 1, 1)], 'mpo8-4x4-shuffle-smf').error,
    ).toBe('2 A connectors is not a multiple of 4 (cable A end)');
    expect(
      planCrossCables(
        lib,
        lookup,
        twoRacks,
        [swEnd('rA', 1, 1), swEnd('rA', 1, 2)],
        [swEnd('rB', 1, 1), swEnd('rB', 1, 2)],
        'mpo8-4x4-shuffle-smf',
      ).error,
    ).toBe('2 A connectors is not a multiple of 4 (cable A end)');

    // 3. 1 -> 4 breakout cable: 1 MPO-12 on A vs 3 LC on B is rejected; 1 vs 4 is accepted.
    const lcEnd = (assignmentId: string, idx: number): CrossRackEnd => ({
      assignmentId,
      placementId: 'ocs1',
      portRef: `lc/${idx}`,
      connector: 1,
    });
    expect(
      planCrossCables(
        lib,
        lookup,
        twoRacks,
        [swEnd('rA', 1, 1)],
        [lcEnd('rB', 1), lcEnd('rB', 2), lcEnd('rB', 3)],
        'mpo12-4xlc-smf-breakout',
      ).error,
    ).toBe('3 B connectors is not a multiple of 4 (cable B end)');
    expect(
      planCrossCables(
        lib,
        lookup,
        twoRacks,
        [swEnd('rA', 1, 1)],
        [lcEnd('rB', 1), lcEnd('rB', 2), lcEnd('rB', 3), lcEnd('rB', 4)],
        'mpo12-4xlc-smf-breakout',
      ).error,
    ).toBeUndefined();

    // 4. 10x MMC-16 -> 20x MPO-8 asymmetric trunk: proportional 8:16 succeeds, non-proportional 3:5 and 9:16 fail.
    const mmcEnds = (n: number): CrossRackEnd[] =>
      Array.from({ length: n }, (_, i) => ({ assignmentId: 'B', placementId: 'h', portRef: `rt1/${i + 1}`, connector: 1 }));
    const mpoEnds = (n: number): CrossRackEnd[] =>
      Array.from({ length: n }, (_, i) => ({ assignmentId: 'A', placementId: `s${i + 1}`, portRef: 'service/1', connector: 1 }));
    expect(planCrossCables(lib, designs, layout, mpoEnds(16), mmcEnds(8), 'mmc16-mpo8-160f-trunk-smf').error).toBeUndefined();
    expect(planCrossCables(lib, designs, layout, mpoEnds(5), mmcEnds(3), 'mmc16-mpo8-160f-trunk-smf').error).toBe(
      '5 connector(s) on A but 3 on B (2:1 cable)',
    );
    expect(planCrossCables(lib, designs, layout, mpoEnds(16), mmcEnds(9), 'mmc16-mpo8-160f-trunk-smf').error).toBe(
      '16 connector(s) on A but 9 on B (2:1 cable)',
    );

    // 5. Straight 4x MPO-12F -> 6x MPO-8F conversion trunk: rejects non-proportional partial counts (3:3, 2:2) while
    // accepting proportional 2:3 partial trunks (forward and reversed) and tracing only the 4 connected fiber-overlap pairs.
    const convTrunk: CableMedia = {
      ...newCable('mpo12-4x-to-mpo8-6x-smf'),
      name: '4x MPO-12F to 6x MPO-8F SMF trunk (48F, Type B)',
      type: 'fiber-sm',
      fiberCount: 48,
      mapping: 'straight',
      polarity: 'B',
      ends: {
        a: { count: 4, connector: 'MPO-12', gender: 'female', fibers: 12 },
        b: { count: 6, connector: 'MPO-8', gender: 'female', fibers: 8 },
      },
    };
    const convLib = new Library(BUILTIN_CATALOG_FOR_TESTS, { ...emptyProject(), cableMedia: [convTrunk] });
    const mpo12Rack: RackDesign = {
      ...newDesign('d-m12', 'MPO-12 Switch Rack', 'network-42ru-600', 'M12'),
      placements: [
        {
          ...newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 20, face: 'front' }),
          groupSettings: { osfp: { opticId: 'osfp-800g-dr4-ihs' } },
        },
      ],
      crossRack: [1, 2, 3, 4].map((i) => ({ placementId: 'sw1', portRef: `osfp/${i}`, connector: 1 })),
    };
    const mpo8Rack: RackDesign = {
      ...newDesign('d-m8', 'MPO-8 Housing Rack', 'network-42ru-600', 'M8'),
      placements: [newPlacement('pp1', 'fiber-housing-2ru-144xmpo8', 'PP1', { kind: 'rack', position: 40, face: 'front' })],
      crossRack: [1, 2, 3, 4, 5, 6].map((i) => ({ placementId: 'pp1', portRef: `fc1/${i}`, connector: 1 })),
    };
    const convLookup = (id: string) => (id === mpo12Rack.id ? mpo12Rack : id === mpo8Rack.id ? mpo8Rack : undefined);
    const convLayout: DcLayout = {
      ...newLayout('dc-conv', 'Conv DC'),
      assignments: [
        { id: 'cA', rowId: 'r', startTile: 0, designId: mpo12Rack.id, label: 'C01-Row1-01' },
        { id: 'cB', rowId: 'r', startTile: 1, designId: mpo8Rack.id, label: 'C01-Row2-01' },
      ],
    };
    const m12Ends = (n: number): CrossRackEnd[] =>
      Array.from({ length: n }, (_, i) => ({ assignmentId: 'cA', placementId: 'sw1', portRef: `osfp/${i + 1}`, connector: 1 }));
    const m8Ends = (n: number): CrossRackEnd[] =>
      Array.from({ length: n }, (_, i) => ({ assignmentId: 'cB', placementId: 'pp1', portRef: `fc1/${i + 1}`, connector: 1 }));

    expect(planCrossCables(convLib, convLookup, convLayout, m12Ends(3), m8Ends(3), convTrunk.id).error).toBe(
      '3 connector(s) on A but 3 on B (2:3 cable)',
    );
    expect(planCrossCables(convLib, convLookup, convLayout, m12Ends(2), m8Ends(2), convTrunk.id).error).toBe(
      '2 connector(s) on A but 2 on B (2:3 cable)',
    );
    const partialConvFwd = planCrossCables(convLib, convLookup, convLayout, m12Ends(2), m8Ends(3), convTrunk.id);
    expect(partialConvFwd.error).toBeUndefined();
    expect(partialConvFwd.cables).toHaveLength(1);
    const partialConvRev = planCrossCables(convLib, convLookup, convLayout, m8Ends(3), m12Ends(2), convTrunk.id);
    expect(partialConvRev.error).toBeUndefined();
    expect(partialConvRev.cables).toHaveLength(1);

    const wiredPartialConv: DcLayout = {
      ...convLayout,
      crossCables: [{ id: 'xc-conv-2x3', ...partialConvFwd.cables[0]! }],
    };
    const convTraced = traceTopology(convLib, convLookup, wiredPartialConv, { assignmentId: 'cA' });
    expect(convTraced.links.map((l) => [l.a.split('#')[2], l.b.split('#')[2]])).toEqual([
      ['osfp/1', 'fc1/1'],
      ['osfp/1', 'fc1/2'],
      ['osfp/2', 'fc1/2'],
      ['osfp/2', 'fc1/3'],
    ]);
  });
});
