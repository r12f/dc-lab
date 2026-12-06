import { describe, expect, it } from 'vitest';
import type { CableEndpoint, CableRun } from '../../domain/design/types';
import { library } from '../../test/builders';
import { countTopBandRuns, focusedRuns, routeCablingLines, type LegAnchor } from './cabling-lines';

const key = (e: CableEndpoint) => `${e.placementId}|${e.portRef}`;
const anchor = (x: number, y: number, top: number, bottom: number, face: 'front' | 'rear' = 'front'): LegAnchor => ({
  x,
  y,
  gapAbove: top,
  gapBelow: bottom,
  face,
});
const makeRun = (id: string, from: string, to: string, route: 'left' | 'right'): CableRun => ({
  id,
  route,
  mediaId: 'm',
  quantity: 1,
  from: [{ placementId: from, portRef: 'p/1' }],
  to: [{ placementId: to, portRef: 'p/1' }],
});

describe('routeCablingLines', () => {
  const anchors = new Map([
    ['a|p/1', anchor(200, 20, 5, 40)],
    ['b|p/1', anchor(300, 100, 85, 120)],
    ['c|p/1', anchor(250, 200, 185, 220)],
  ]);
  const channels = { front: { left: 0, right: 500, width: 90 }, rear: { left: 600, right: 1100, width: 90 } };

  it('turns at the nearer device gap and runs in the chosen side channel', () => {
    const [leftLine] = routeCablingLines([makeRun('r', 'a', 'b', 'left')], anchors, key, channels, 0);
    expect(leftLine!.points[0]).toEqual([200, 20]);
    expect(leftLine!.points[1]).toEqual([200, 5]);
    expect(leftLine!.points[2]![0]).toBeLessThan(90);
    expect(leftLine!.points.at(-1)).toEqual([300, 100]);

    const [rightLine] = routeCablingLines([makeRun('r', 'a', 'b', 'right')], anchors, key, channels, 0);
    expect(rightLine!.points[2]![0]).toBeGreaterThan(500);
  });

  it('nests lanes on one side with the longer run outside the shorter', () => {
    const lines = routeCablingLines(
      [makeRun('long', 'a', 'c', 'left'), makeRun('short', 'a', 'b', 'left')],
      anchors,
      key,
      channels,
      0,
    );
    const lane = (id: string) => lines.find((l) => l.runId === id)!.points[2]![0];
    expect(lane('long')).toBeLessThan(lane('short'));
  });

  it('draws one line per breakout B connector in the shared run lane', () => {
    const run: CableRun = {
      ...makeRun('y', 'a', 'b', 'right'),
      to: [
        { placementId: 'b', portRef: 'p/1' },
        { placementId: 'c', portRef: 'p/1' },
      ],
    };
    const lines = routeCablingLines([run], anchors, key, channels, 0);
    expect(lines).toHaveLength(2);
    expect(new Set(lines.map((l) => l.points[2]![0])).size).toBe(1);
  });

  it('uses separate front and rear channels and crosses at the top band for front-rear runs', () => {
    const faceAnchors = new Map([
      ['f|p/1', anchor(200, 20, 5, 40)],
      ['g|p/1', anchor(250, 100, 85, 120)],
      ['r|p/1', anchor(800, 100, 85, 120, 'rear')],
    ]);

    const [frontOnly] = routeCablingLines([makeRun('x', 'f', 'g', 'right')], faceAnchors, key, channels, 2);
    expect(frontOnly!.points[2]![0]).toBeGreaterThan(500);
    expect(frontOnly!.points[2]![0]).toBeLessThan(600);

    const [crossFace] = routeCablingLines([makeRun('x', 'f', 'r', 'left')], faceAnchors, key, channels, 2);
    const xs = crossFace!.points.map((p) => p[0]);
    expect(xs[2]).toBeLessThan(90);
    expect(crossFace!.points[3]).toEqual([xs[2], 2]);
    expect(xs[4]).toBeGreaterThan(600);
    expect(xs[4]).toBeLessThan(690);
  });

  it('drops side PDU outlets to exitY before going sideways rather than routing below the tall strip', () => {
    const sideAnchors = new Map<string, LegAnchor>([
      ['pdu', { x: 10, y: 300, gapAbove: 0, gapBelow: 2000, face: 'rear', exitY: 318 }],
      ['psu', { x: 200, y: 600, gapAbove: 590, gapBelow: 640, face: 'rear' }],
    ]);
    const run: CableRun = {
      id: 'r',
      route: 'left',
      mediaId: 'power-c19-c20',
      quantity: 1,
      from: [{ placementId: 'p', portRef: 'pdu' }],
      to: [{ placementId: 'd', portRef: 'psu' }],
    };
    const [line] = routeCablingLines(
      [run],
      sideAnchors,
      (e) => e.portRef,
      { front: { left: 0, right: 100, width: 40 }, rear: { left: 40, right: 300, width: 40 } },
      10,
    );
    expect(Math.max(...line!.points.map(([, y]) => y))).toBeLessThan(2000);
    expect(line!.points[1]).toEqual([10, 318]);
    expect(line!.points[2]![1]).toBe(318);
  });

  it('routes straight multi-connector trunks 1:k while expanding shuffles to N x M lines', () => {
    const lib = library();
    const trunkAnchors = new Map<string, LegAnchor>();
    for (let i = 1; i <= 20; i++) {
      trunkAnchors.set(`a|p/${i}`, { x: 100 + i * 5, y: 30, gapAbove: 10, gapBelow: 50, face: 'front' });
      trunkAnchors.set(`b|p/${i}`, { x: 100 + i * 5, y: 130, gapAbove: 110, gapBelow: 150, face: 'front' });
    }
    const trunkChannels = { front: { left: 0, right: 400, width: 60 }, rear: { left: 500, right: 900, width: 60 } };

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
      trunkAnchors,
      key,
      trunkChannels,
      5,
      (r) => lib.cableMedia.get(r.mediaId)?.mapping === 'shuffle',
    );
    const tLines = routed.filter((l) => l.runId === 't10x20');
    const sLines = routed.filter((l) => l.runId === 's4x4');
    expect(tLines).toHaveLength(20);
    expect([tLines[0]!.a.portRef, tLines[0]!.b.portRef]).toEqual(['p/1', 'p/1']);
    expect([tLines[1]!.a.portRef, tLines[1]!.b.portRef]).toEqual(['p/1', 'p/2']);
    expect([tLines[19]!.a.portRef, tLines[19]!.b.portRef]).toEqual(['p/10', 'p/20']);
    expect(sLines).toHaveLength(16);
  });

  it('handles outerSide anchors including same-strip opposite-route loopbacks and top-band counting', () => {
    const outerAnchors = new Map<string, LegAnchor>([
      ['pduR|1', { x: 420, y: 60, gapAbove: 20, gapBelow: 300, face: 'rear', exitY: 62, outerSide: 'right' }],
      ['pduR|2', { x: 420, y: 110, gapAbove: 20, gapBelow: 300, face: 'rear', exitY: 112, outerSide: 'right' }],
      ['srv|1', { x: 220, y: 80, gapAbove: 30, gapBelow: 95, face: 'rear', exitY: 82 }],
    ]);
    const outerChannels = {
      front: { left: 0, right: 80, width: 40 },
      rear: { left: 100, right: 340, width: 60, blockBottom: 260 },
    };
    const runs: CableRun[] = [
      {
        id: 'cross',
        route: 'left',
        mediaId: 'power-c13-c14',
        quantity: 1,
        from: [{ placementId: 'pduR', portRef: '1' }],
        to: [{ placementId: 'srv', portRef: '1' }],
      },
      {
        id: 'loop',
        route: 'left',
        mediaId: 'mpo8-smf',
        quantity: 1,
        from: [{ placementId: 'pduR', portRef: '1' }],
        to: [{ placementId: 'pduR', portRef: '2' }],
      },
    ];

    expect(countTopBandRuns(runs, outerAnchors, key, outerChannels, 19)).toBe(1);
    const lines = routeCablingLines(runs, outerAnchors, key, outerChannels, 19);
    expect(lines).toHaveLength(2);
    const loopPts = lines.find((l) => l.runId === 'loop')!.points;
    expect(loopPts).toHaveLength(6);
    expect(loopPts[2]![0]).toBeGreaterThan(340);
    expect(loopPts[2]![0]).toBeLessThan(400);
  });
});

describe('focusedRuns', () => {
  const runs = [makeRun('r1', 'a', 'b', 'left'), makeRun('r2', 'a', 'c', 'right'), makeRun('r3', 'b', 'c', 'left')];
  const used = new Map([
    ['a|p/1', 'r1'],
    ['b|p/2', 'r2'],
    ['c|p/3', 'r3'],
  ]);

  it('highlights every run on selected connectors plus the active inspector run', () => {
    expect([...focusedRuns(runs, used, ['a|p/1', 'b|p/2', 'x|free'])].sort()).toEqual(['r1', 'r2']);
    expect([...focusedRuns(runs, used, ['a|p/1'], 'r3')].sort()).toEqual(['r1', 'r3']);
  });

  it('highlights nothing when selection is empty or references a deleted run', () => {
    expect(focusedRuns(runs, used, []).size).toBe(0);
    expect(focusedRuns(runs, used, [], 'gone').size).toBe(0);
  });
});
