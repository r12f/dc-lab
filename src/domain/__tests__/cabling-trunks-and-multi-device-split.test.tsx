import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { applicableCables, placementConnectors, planCable, splitSelection } from '../design/cable-assign';
import type { CableEndpoint, CableRun } from '../design/types';
import { routeCablingLines, type LegAnchor } from '../../features/designer/cabling-lines';
import { CablingView } from '../../features/designer/cabling-view';
import type { DesignEditor } from '../../features/designer/use-design-editor';

const noopEditor: DesignEditor = {
  rename: () => {},
  setAbbr: () => {},
  addDevice: () => ({}),
  duplicatePlacement: () => ({}),
  moveTo: () => undefined,
  updatePlacement: () => {},
  setRepeat: () => undefined,
  removePlacement: () => {},
  setCrossRack: () => {},
  addCable: () => '',
  addCables: () => [],
  updateCable: () => {},
  removeCable: () => {},
  pickBomItem: () => {},
  setSiAdjustable: () => {},
};

describe('Rack Designer Cabling straight trunk routing and multi-device splitSelection', () => {
  const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());

  it('routes straight multi-connector trunks 1:1 or 1:k (18 lines for 18x18, 20 for 10x20) while keeping N x M for shuffles', () => {
    const d = newDesign('d1', 'Trunk Rack', 'network-48ru-600', 'TRK');
    d.placements.push(
      newPlacement('pp1', 'fiber-housing-80xmmc16', 'PP1', { kind: 'rack', position: 46, face: 'front' }),
      newPlacement('pp2', 'fiber-housing-80xmmc16', 'PP2', { kind: 'rack', position: 44, face: 'front' }),
    );
    const pp1Rear = placementConnectors(lib, d, d.placements[0], 'rear').slice(0, 18);
    const pp2Rear = placementConnectors(lib, d, d.placements[1], 'rear').slice(0, 18);
    const plan = planCable(lib, d, pp1Rear, pp2Rear, 'mmc16-288f-trunk-smf', 'left');
    expect(plan.error).toBeUndefined();
    expect(plan.runs).toHaveLength(1);

    const withTrunk = {
      ...d,
      cables: [{ ...plan.runs[0], id: 'c1' }],
    };

    const svgHtml = renderToStaticMarkup(
      <CablingView lib={lib} design={withTrunk} editor={noopEditor} onSelectCable={() => {}} />,
    );
    const polylineCount = (svgHtml.match(/<polyline\b/g) ?? []).length;
    expect(polylineCount).toBe(18);

    // Direct unit check on routeCablingLines for 10x20 straight trunk vs 4x4 shuffle
    const anchors = new Map<string, LegAnchor>();
    const keyOf = (e: CableEndpoint) => `${e.placementId}|${e.portRef}`;
    for (let i = 1; i <= 20; i++) {
      anchors.set(`a|p/${i}`, { x: 100 + i * 5, y: 30, gapAbove: 10, gapBelow: 50, face: 'front' });
      anchors.set(`b|p/${i}`, { x: 100 + i * 5, y: 130, gapAbove: 110, gapBelow: 150, face: 'front' });
    }
    const channels = { front: { left: 0, right: 400, width: 60 }, rear: { left: 500, right: 900, width: 60 } };

    const trunk10x20: CableRun = {
      id: 't10x20',
      mediaId: 'mmc16-mpo8-160f-trunk-smf',
      route: 'left',
      quantity: 1,
      from: Array.from({ length: 10 }, (_, i) => ({ placementId: 'a', portRef: `p/${i + 1}` })),
      to: Array.from({ length: 20 }, (_, i) => ({ placementId: 'b', portRef: `p/${i + 1}` })),
    };
    const shuffle4x4: CableRun = {
      id: 's4x4',
      mediaId: 'mpo8-4x4-shuffle-smf',
      route: 'right',
      quantity: 1,
      from: Array.from({ length: 4 }, (_, i) => ({ placementId: 'a', portRef: `p/${i + 1}` })),
      to: Array.from({ length: 4 }, (_, i) => ({ placementId: 'b', portRef: `p/${i + 1}` })),
    };

    const routed = routeCablingLines(
      [trunk10x20, shuffle4x4],
      anchors,
      keyOf,
      channels,
      5,
      (r) => lib.cableMedia.get(r.mediaId)?.mapping === 'shuffle',
    );

    const tLines = routed.filter((l) => l.runId === 't10x20');
    const sLines = routed.filter((l) => l.runId === 's4x4');
    expect(tLines).toHaveLength(20);
    expect([tLines[0].a.portRef, tLines[0].b.portRef]).toEqual(['p/1', 'p/1']);
    expect([tLines[1].a.portRef, tLines[1].b.portRef]).toEqual(['p/1', 'p/2']);
    expect([tLines[19].a.portRef, tLines[19].b.portRef]).toEqual(['p/10', 'p/20']);
    expect(sLines).toHaveLength(16);
  });

  it('splits 4 servers + 4 switches into A 4 · B 4 across grouped, reversed, and interleaved click orders for 4x4 shuffles and 1:1 cables', () => {
    const d = newDesign('d2', 'Rail Rack', 'network-48ru-600', 'RAIL');
    for (let i = 1; i <= 4; i++) {
      d.placements.push({
        ...newPlacement(`srv${i}`, 'gpu-tray-1ru-lc-4x800g', `SRV${i}`, { kind: 'rack', position: i, face: 'front' }),
        groupSettings: { be: { opticId: 'osfp-800g-2xdr4' } },
      });
    }
    for (let i = 1; i <= 4; i++) {
      d.placements.push({
        ...newPlacement(`sw${i}`, 'switch-64x800g-osfp', `SW${i}`, { kind: 'rack', position: 20 + i * 2, face: 'front' }),
        groupSettings: { osfp: { opticId: 'osfp-800g-2xdr4-ihs' } },
      });
    }

    const srvEps = [1, 2, 3, 4].map((i) => ({ placementId: `srv${i}`, portRef: 'be/1', connector: 1 }));
    const swEps = [1, 2, 3, 4].map((i) => ({ placementId: `sw${i}`, portRef: 'osfp/1', connector: 1 }));
    const interleaved = [0, 1, 2, 3].flatMap((k) => [srvEps[k], swEps[k]]);

    for (const sel of [[...srvEps, ...swEps], [...swEps, ...srvEps], interleaved]) {
      const split = splitSelection(sel, lib, d);
      expect(split.a).toHaveLength(4);
      expect(split.b).toHaveLength(4);
      const fits = applicableCables(lib, d, split.a, split.b).map((m) => m.id);
      expect(fits).toContain('mpo8-4x4-shuffle-smf');
      expect(fits).toContain('mpo8-smf');

      const shufflePlan = planCable(lib, d, split.a, split.b, 'mpo8-4x4-shuffle-smf', 'auto');
      expect(shufflePlan.error).toBeUndefined();
      expect(shufflePlan.runs).toHaveLength(1);
    }

    // Mid-selection (4 servers + 2 switches clicked so far): keeps A = 4 servers, B = 2 switches instead of mixing SRV4 into B
    const mid = splitSelection([...srvEps, swEps[0], swEps[1]], lib, d);
    expect(mid.a.map((e) => e.placementId)).toEqual(['srv1', 'srv2', 'srv3', 'srv4']);
    expect(mid.b.map((e) => e.placementId)).toEqual(['sw1', 'sw2']);
  });

  it('supports homogeneous 8-switch 4x4 splits and server-first N -> 1 breakouts / OOB / PDU multi-device selections', () => {
    // 1. Homogeneous 8 switches (all switch-64x800g-osfp): 4 vs 4
    const swRack = newDesign('d3', 'Switch Rack', 'network-48ru-600-sidepods', 'SW');
    swRack.placements.push(
      newPlacement('pdu-a', 'pdu-vertical-3ph', 'PDU-A', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
      ...Array.from({ length: 8 }, (_, i) =>
        newPlacement(`sw${i + 1}`, 'switch-64x800g-osfp', `SW${i + 1}`, { kind: 'rack', position: 4 + i * 3, face: 'front' }),
      ),
    );
    const eightSwPorts = Array.from({ length: 8 }, (_, i) => ({ placementId: `sw${i + 1}`, portRef: 'osfp/1' }));
    const swSplit = splitSelection(eightSwPorts, lib, swRack);
    expect([swSplit.a.length, swSplit.b.length]).toEqual([4, 4]);
    expect(applicableCables(lib, swRack, swSplit.a, swSplit.b).map((m) => m.id)).toContain('dac-800g');

    // 2. 4 switches PSU inlets clicked first, then 4 PDU C19 outlets on PDU-A -> A 4 · B 4 -> power-c19-c20
    const psuInlets = [1, 2, 3, 4].map((i) => ({ placementId: `sw${i}`, portRef: 'psu/1' }));
    const pduOutlets = [
      { placementId: 'pdu-a', portRef: 'bank-a-c19/1' },
      { placementId: 'pdu-a', portRef: 'bank-a-c19/2' },
      { placementId: 'pdu-a', portRef: 'bank-a-c19/3' },
      { placementId: 'pdu-a', portRef: 'bank-b-c19/1' },
    ];
    const pduSplit = splitSelection([...psuInlets, ...pduOutlets], lib, swRack);
    expect([pduSplit.a.length, pduSplit.b.length]).toEqual([4, 4]);
    expect(applicableCables(lib, swRack, pduSplit.a, pduSplit.b).map((m) => m.id)).toEqual(['power-c19-c20']);

    // 3. Server-first 4 -> 1 breakout: 4 servers (LC 100G DR1) clicked BEFORE 1 ToR switch (MPO-12 4x100G DR4)
    const brkRack = newDesign('d4', 'Breakout Rack', 'network-48ru-600', 'BRK');
    for (let i = 1; i <= 4; i++) {
      brkRack.placements.push({
        ...newPlacement(`srv${i}`, 'server-2u-2s', `SRV${i}`, { kind: 'rack', position: (i - 1) * 2 + 1, face: 'front' }),
        groupSettings: { qsfp28: { reach: 'DR1', opticId: 'qsfp28-100g-dr' } },
      });
    }
    brkRack.placements.push({
      ...newPlacement('tor1', 'switch-32x400g-qsfpdd', 'TOR1', { kind: 'rack', position: 40, face: 'front' }),
      groupSettings: { qsfpdd: { opticId: 'qsfpdd-400g-dr4' } },
    });

    const srvLc = [1, 2, 3, 4].map((i) => ({ placementId: `srv${i}`, portRef: 'qsfp28/1' }));
    const torMpo = [{ placementId: 'tor1', portRef: 'qsfpdd/1' }];
    const brkSplit = splitSelection([...srvLc, ...torMpo], lib, brkRack);
    expect([brkSplit.a.length, brkSplit.b.length]).toEqual([4, 1]);
    const brkFits = applicableCables(lib, brkRack, brkSplit.a, brkSplit.b).map((m) => m.id);
    expect(brkFits).toContain('mpo12-4xlc-smf-breakout');
    const brkPlan = planCable(lib, brkRack, brkSplit.a, brkSplit.b, 'mpo12-4xlc-smf-breakout', 'auto');
    expect(brkPlan.error).toBeUndefined();
    expect(brkPlan.reversed).toBe(true);
    expect(brkPlan.runs).toHaveLength(1);
  });
});
