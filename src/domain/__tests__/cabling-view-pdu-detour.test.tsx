import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { SHIPPED_CATALOG, emptyProjectWithTestDevices } from './catalog-fixture';
import { FakeElement, installFakeDom, restoreFakeDomGlobals } from './layout-pointer-test-dom';
import { Library } from '../library/library';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { endpointKey } from '../design/cable-assign';
import { designIssues } from '../design/issues';
import type { CableEndpoint, CableRoute, CableRun, RackDesign } from '../design/types';
import { CablingView, computeCablingLayout } from '../../features/designer/cabling-view';
import { countTopBandRuns, routeCablingLines, type LegAnchor } from '../../features/designer/cabling-lines';
import type { DesignEditor } from '../../features/designer/use-design-editor';

let unmountActiveRoot: (() => Promise<void>) | null = null;

afterEach(async () => {
  if (unmountActiveRoot) {
    await unmountActiveRoot();
    unmountActiveRoot = null;
  }
  restoreFakeDomGlobals();
});

const noopEditor: DesignEditor = {
  addDevice: () => ({}),
  moveTo: () => undefined,
  setRepeat: () => undefined,
  updatePlacement: () => {},
  duplicatePlacement: () => ({}),
  removePlacement: () => {},
  addCable: () => '',
  addCables: () => [],
  updateCable: () => {},
  removeCable: () => {},
  setCrossRack: () => {},
  rename: () => {},
  setAbbr: () => {},
  pickBomItem: () => {},
  setSiAdjustable: () => {},
};

function matchesEndpoint(target: CableEndpoint, candidate: CableEndpoint): boolean {
  return (
    target.placementId === candidate.placementId &&
    target.portRef === candidate.portRef &&
    (candidate.connector === undefined || target.connector === undefined || target.connector === candidate.connector)
  );
}

function assertObstacleFreeCablingLayout(layout: ReturnType<typeof computeCablingLayout>): void {
  const allLegs = layout.devices.flatMap((d) => d.legs);
  const leftSet = new Set(layout.leftSide);
  const rightSet = new Set(layout.rightSide);

  const ownsCard = (d: (typeof layout.devices)[number], ep: CableEndpoint): boolean => {
    if (d.p.id !== ep.placementId) return false;
    return d.legs.some((l) => matchesEndpoint(l.ep, ep));
  };

  for (const line of layout.lines) {
    expect(line.points.length, line.key).toBeGreaterThanOrEqual(4);
    const [p0, p1] = line.points;
    expect(p1![0], `${line.key} initial stub x`).toBe(p0![0]);
    expect(p1![1], `${line.key} initial stub drops below connector`).toBeGreaterThan(p0![1]);

    const pn = line.points.at(-1)!;
    const pn1 = line.points.at(-2)!;
    expect(pn1[0], `${line.key} final stub x`).toBe(pn[0]);
    expect(pn1[1], `${line.key} final stub drops below connector`).toBeGreaterThan(pn[1]);

    for (let i = 0; i + 1 < line.points.length; i++) {
      const [x1, y1] = line.points[i]!;
      const [x2, y2] = line.points[i + 1]!;
      const [loX, hiX] = x1 < x2 ? [x1, x2] : [x2, x1];
      const [loY, hiY] = y1 < y2 ? [y1, y2] : [y2, y1];

      // Stay clear of top headings (`y = 14`) and bottom `cable channel` captions (`y = height - 4`).
      expect(loY, `${line.key} seg ${i} clears top headings`).toBeGreaterThanOrEqual(19);
      expect(hiY, `${line.key} seg ${i} clears bottom channel caption`).toBeLessThanOrEqual(layout.height - 14);

      // Never cross or graze any unrelated connector box (1 px clearance).
      const crossedLeg = allLegs.find(
        (l) =>
          !matchesEndpoint(l.ep, line.a) &&
          !matchesEndpoint(l.ep, line.b) &&
          hiX > l.x - 1 &&
          loX < l.x + l.w + 1 &&
          hiY > l.y - 1 &&
          loY < l.y + l.h + 1,
      );
      expect(crossedLeg && endpointKey(crossedLeg.ep), `${line.key} seg ${i} connector clearance`).toBeUndefined();

      // Never cross or graze any unrelated device card (`<rect x={d.x + 2} y={d.y} width={d.w - 2} height={d.h} />`).
      const crossedCard = layout.devices.find((d) => {
        if (ownsCard(d, line.a) || ownsCard(d, line.b)) return false;
        const cardX0 = d.x + 2;
        const cardX1 = d.x + d.w;
        return hiX > cardX0 - 1 && loX < cardX1 + 1 && hiY > d.y - 1 && loY < d.y + d.h + 1;
      });
      expect(
        crossedCard && `${leftSet.has(crossedCard) ? 'left' : rightSet.has(crossedCard) ? 'right' : crossedCard.face}:${crossedCard.p.label}`,
        `${line.key} seg ${i} device card clearance`,
      ).toBeUndefined();
    }
  }

  // Distinct runs never share collinear overlapping vertical channel spines or horizontal cross-over tracks.
  type Seg = { runId: string; fixed: number; lo: number; hi: number };
  const vertChannelSegs: Seg[] = [];
  const horizCrossSegs: Seg[] = [];
  const channelRanges = [
    [layout.channels.front.left, layout.channels.front.left + layout.channels.front.width],
    [layout.channels.front.right, layout.channels.front.right + layout.channels.front.width],
    [layout.channels.rear.left, layout.channels.rear.left + layout.channels.rear.width],
    [layout.channels.rear.right, layout.channels.rear.right + layout.channels.rear.width],
  ] as const;
  const inAnyChannel = (x: number) => channelRanges.some(([a, b]) => x > a && x < b);

  for (const line of layout.lines) {
    for (let i = 1; i + 2 < line.points.length; i++) {
      const [x1, y1] = line.points[i]!;
      const [x2, y2] = line.points[i + 1]!;
      if (x1 === x2 && y1 !== y2 && inAnyChannel(x1)) {
        vertChannelSegs.push({ runId: line.runId, fixed: x1, lo: Math.min(y1, y2), hi: Math.max(y1, y2) });
      } else if (y1 === y2 && x1 !== x2 && inAnyChannel(x1) && inAnyChannel(x2)) {
        horizCrossSegs.push({ runId: line.runId, fixed: y1, lo: Math.min(x1, x2), hi: Math.max(x1, x2) });
      }
    }
  }

  for (let i = 0; i < vertChannelSegs.length; i++) {
    for (let j = i + 1; j < vertChannelSegs.length; j++) {
      const a = vertChannelSegs[i]!;
      const b = vertChannelSegs[j]!;
      if (a.runId === b.runId || Math.abs(a.fixed - b.fixed) > 1e-6) continue;
      const overlap = Math.min(a.hi, b.hi) - Math.max(a.lo, b.lo);
      expect(overlap, `vertical channel overlap between ${a.runId} and ${b.runId} at x=${a.fixed}`).toBeLessThanOrEqual(0);
    }
  }

  for (let i = 0; i < horizCrossSegs.length; i++) {
    for (let j = i + 1; j < horizCrossSegs.length; j++) {
      const a = horizCrossSegs[i]!;
      const b = horizCrossSegs[j]!;
      if (a.runId === b.runId || Math.abs(a.fixed - b.fixed) > 1e-6) continue;
      const overlap = Math.min(a.hi, b.hi) - Math.max(a.lo, b.lo);
      expect(overlap, `horizontal cross-over overlap between ${a.runId} and ${b.runId} at y=${a.fixed}`).toBeLessThanOrEqual(0);
    }
  }
}

describe('Rack Designer Cabling view obstacle detouring for opposite-channel 0U side-mounted PDUs', () => {
  const lib = new Library(SHIPPED_CATALOG, emptyProjectWithTestDevices());

  it('detours left-routed PDU2 and right-routed PDU1 power cords around REAR device cards and PSU connector boxes without overlap', () => {
    const design = newDesign('d-pdu', 'Dual PDU Server Rack', 'mgx-48ru-pdu-sidepods', 'DPSR');
    design.placements.push(
      newPlacement('srv1', 'server-2u-2s', 'SRV1', { kind: 'rack', position: 1, face: 'front' }),
      newPlacement('srv2', 'server-2u-2s', 'SRV2', { kind: 'rack', position: 3, face: 'front' }),
      newPlacement('srv3', 'server-2u-2s', 'SRV3', { kind: 'rack', position: 5, face: 'front' }),
      newPlacement('pdu1', 'pdu-vertical-1ph-9kw', 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
      newPlacement('pdu2', 'pdu-vertical-1ph-9kw', 'PDU2', { kind: 'side', elementId: 'pdu-bay-r', slot: 1 }),
    );
    const run = (id: string, pdu: string, outlet: number, srv: string, psu: number, route: CableRoute): CableRun => ({
      id,
      mediaId: 'power-c13-c14',
      route,
      quantity: 1,
      from: [{ placementId: pdu, portRef: `bank-a-c13/${outlet}` }],
      to: [{ placementId: srv, portRef: `psu/${psu}` }],
    });

    // Exact repro: all 6 redundant A/B power cords routed via `left` (PDU2 crosses from right side to rear left channel).
    design.cables.push(
      run('c-a3', 'pdu1', 1, 'srv3', 1, 'left'),
      run('c-b3', 'pdu2', 1, 'srv3', 2, 'left'),
      run('c-a2', 'pdu1', 3, 'srv2', 1, 'left'),
      run('c-b2', 'pdu2', 3, 'srv2', 2, 'left'),
      run('c-a1', 'pdu1', 5, 'srv1', 1, 'left'),
      run('c-b1', 'pdu2', 5, 'srv1', 2, 'left'),
    );
    expect(designIssues(lib, design).count).toBe(0);

    for (const faces of [['front', 'rear'], ['rear']] as const) {
      const layout = computeCablingLayout(lib, design, faces);
      expect(layout.lines).toHaveLength(6);
      assertObstacleFreeCablingLayout(layout);

      // Verify PDU2 left-routed cords enter `channels.rear.right` first, cross outside the REAR card stack, and enter `channels.rear.left`.
      const rearCards = layout.devices.filter((d) => d.face === 'rear' && d.p.id.startsWith('srv'));
      const rearTop = Math.min(...rearCards.map((d) => d.y));
      const rearBottom = Math.max(...rearCards.map((d) => d.y + d.h));
      for (const id of ['c-b3', 'c-b2', 'c-b1']) {
        const ln = layout.lines.find((l) => l.runId === id)!;
        expect(ln.points).toHaveLength(8);
        const rightLaneX = ln.points[2]![0];
        const crossY = ln.points[3]![1];
        const leftLaneX = ln.points[4]![0];
        expect(rightLaneX).toBeGreaterThan(layout.channels.rear.right);
        expect(rightLaneX).toBeLessThan(layout.channels.rear.right + layout.channels.rear.width);
        expect(leftLaneX).toBeGreaterThan(layout.channels.rear.left);
        expect(leftLaneX).toBeLessThan(layout.channels.rear.left + layout.channels.rear.width);
        expect(crossY < rearTop || crossY > rearBottom).toBe(true);
      }
    }

    // Symmetric case: right-routed cords from PDU1 (`PDU bay L`) + right-routed cords from PDU2, plus reversed endpoint order (`SRV -> PDU`).
    const symmetric: RackDesign = {
      ...design,
      cables: [
        { ...run('r-a3', 'pdu1', 1, 'srv3', 1, 'right'), from: [{ placementId: 'srv3', portRef: 'psu/1' }], to: [{ placementId: 'pdu1', portRef: 'bank-a-c13/1' }] },
        run('r-a2', 'pdu1', 2, 'srv2', 1, 'right'),
        run('r-a1', 'pdu1', 5, 'srv1', 1, 'right'),
        run('r-b3', 'pdu2', 1, 'srv3', 2, 'right'),
        run('r-b2', 'pdu2', 3, 'srv2', 2, 'right'),
        run('r-b1', 'pdu2', 5, 'srv1', 2, 'right'),
      ],
    };
    expect(designIssues(lib, symmetric).count).toBe(0);
    const symLayout = computeCablingLayout(lib, symmetric, ['front', 'rear']);
    expect(symLayout.lines).toHaveLength(6);
    assertObstacleFreeCablingLayout(symLayout);
  });

  it('nests multiple top-band and bottom-band crossings cleanly in a tall rack and with front-PSU / sidepod devices', () => {
    const design = newDesign('d-tall', 'Tall Mixed Rack', 'mgx-48ru-pdu-sidepods', 'TMR');
    for (let i = 1; i <= 10; i++) {
      design.placements.push(
        // Rear-mount SRV10 so its PSU inlets appear on FRONT in Cabling view, exercising FRONT <-> opposite-side PDU routing too.
        newPlacement(`srv${i}`, 'server-2u-2s', `SRV${i}`, {
          kind: 'rack',
          position: (i - 1) * 2 + 1,
          face: i === 10 ? 'rear' : 'front',
        }),
      );
    }
    design.placements.push(
      newPlacement('pdu1', 'pdu-vertical-1ph-9kw', 'PDU1', { kind: 'side', elementId: 'pdu-bay-l', slot: 1 }),
      newPlacement('pdu2', 'pdu-vertical-1ph-9kw', 'PDU2', { kind: 'side', elementId: 'pdu-bay-r', slot: 1 }),
    );

    // Top servers (`SRV10` on FRONT, `SRV9`, `SRV8`, `SRV7` near top of REAR) + bottom servers (`SRV2`, `SRV1` near bottom of REAR)
    // all wired to opposite-side PDUs, including same-row PDU outlets (`bank-a-c13/1` and `bank-a-c13/2`).
    design.cables.push(
      { id: 'top-front', mediaId: 'power-c13-c14', route: 'left', quantity: 1, from: [{ placementId: 'srv10', portRef: 'psu/1' }], to: [{ placementId: 'pdu2', portRef: 'bank-a-c13/1' }] },
      { id: 'top-rear-1', mediaId: 'power-c13-c14', route: 'left', quantity: 1, from: [{ placementId: 'pdu2', portRef: 'bank-a-c13/2' }], to: [{ placementId: 'srv9', portRef: 'psu/2' }] },
      { id: 'top-rear-2', mediaId: 'power-c13-c14', route: 'left', quantity: 1, from: [{ placementId: 'pdu2', portRef: 'bank-a-c13/3' }], to: [{ placementId: 'srv8', portRef: 'psu/2' }] },
      { id: 'top-rear-3', mediaId: 'power-c13-c14', route: 'right', quantity: 1, from: [{ placementId: 'pdu1', portRef: 'bank-a-c13/1' }], to: [{ placementId: 'srv7', portRef: 'psu/1' }] },
      { id: 'bot-rear-1', mediaId: 'power-c13-c14', route: 'left', quantity: 1, from: [{ placementId: 'pdu2', portRef: 'bank-b-c13/9' }], to: [{ placementId: 'srv2', portRef: 'psu/2' }] },
      { id: 'bot-rear-2', mediaId: 'power-c13-c14', route: 'left', quantity: 1, from: [{ placementId: 'pdu2', portRef: 'bank-b-c13/11' }], to: [{ placementId: 'srv1', portRef: 'psu/2' }] },
    );
    expect(designIssues(lib, design).count).toBe(0);

    const layout = computeCablingLayout(lib, design, ['front', 'rear']);
    expect(layout.lines).toHaveLength(6);
    expect(layout.topY).toBeGreaterThan(22);
    assertObstacleFreeCablingLayout(layout);

    // Top servers cross in nested top-band tracks (`< layout.topY`), while bottom servers cross below `rear.blockBottom` (`> blockBottom`).
    const topCrossYs = ['top-front', 'top-rear-1', 'top-rear-2', 'top-rear-3'].map(
      (id) => layout.lines.find((l) => l.runId === id)!.points[3]![1],
    );
    for (const cy of topCrossYs) {
      expect(cy).toBeGreaterThanOrEqual(19);
      expect(cy).toBeLessThan(layout.topY);
    }
    expect(new Set(topCrossYs).size).toBe(4);

    const botCrossYs = ['bot-rear-1', 'bot-rear-2'].map(
      (id) => layout.lines.find((l) => l.runId === id)!.points[3]![1],
    );
    for (const cy of botCrossYs) {
      expect(cy).toBeGreaterThan(layout.channels.rear.blockBottom!);
    }
    expect(new Set(botCrossYs).size).toBe(2);

    const svgHtml = renderToStaticMarkup(
      <CablingView lib={lib} design={design} editor={noopEditor} onSelectCable={() => {}} />,
    );
    expect((svgHtml.match(/<polyline\b/g) ?? []).length).toBe(6);
  });

  it('handles direct routeCablingLines outerSide anchors including same-strip opposite-route loopbacks', () => {
    const anchors = new Map<string, LegAnchor>([
      ['pduR|1', { x: 420, y: 60, gapAbove: 20, gapBelow: 300, face: 'rear', exitY: 62, outerSide: 'right' }],
      ['pduR|2', { x: 420, y: 110, gapAbove: 20, gapBelow: 300, face: 'rear', exitY: 112, outerSide: 'right' }],
      ['srv|1', { x: 220, y: 80, gapAbove: 30, gapBelow: 95, face: 'rear', exitY: 82 }],
    ]);
    const channels = {
      front: { left: 0, right: 80, width: 40 },
      rear: { left: 100, right: 340, width: 60, blockBottom: 260 },
    };
    const runs: CableRun[] = [
      { id: 'cross', route: 'left', mediaId: 'power-c13-c14', quantity: 1, from: [{ placementId: 'pduR', portRef: '1' }], to: [{ placementId: 'srv', portRef: '1' }] },
      { id: 'loop', route: 'left', mediaId: 'mpo8-smf', quantity: 1, from: [{ placementId: 'pduR', portRef: '1' }], to: [{ placementId: 'pduR', portRef: '2' }] },
    ];
    expect(countTopBandRuns(runs, anchors, (e) => `${e.placementId}|${e.portRef}`, channels, 19)).toBe(1);
    const lines = routeCablingLines(runs, anchors, (e) => `${e.placementId}|${e.portRef}`, channels, 19);
    expect(lines).toHaveLength(2);
    // Same-strip loopback stays in `rear.right` (`340..400`) without crossing the rear device block (`160..340`).
    const loopPts = lines.find((l) => l.runId === 'loop')!.points;
    expect(loopPts).toHaveLength(6);
    expect(loopPts[2]![0]).toBeGreaterThan(340);
    expect(loopPts[2]![0]).toBeLessThan(400);
  });

  it('wires redundant PDU1/PDU2 power cords via + Cable in DesignerModule and renders detoured polylines in Cabling view', async () => {
    const { doc, container } = installFakeDom();
    const { createRoot } = await import('react-dom/client');
    const { useAppStore } = await import('../../state/store');
    const { DesignerModule } = await import('../../features/designer/designer-module');

    const prevState = useAppStore.getState();
    const prevProject = prevState.project;
    const prevSelected = prevState.selected;

    try {
      useAppStore.getState().setProject(emptyProjectWithTestDevices());
      const root = createRoot(container as unknown as Element);
      unmountActiveRoot = async () => {
        act(() => {
          root.unmount();
        });
      };

      await act(async () => {
        root.render(<DesignerModule />);
      });

      // 1. Create design on `MGX Rack 48RU (PDU+SidePods)`
      act(() => {
        container
          .queryAll((el) => el.tagName === 'BUTTON' && el.closest('.sidebar-head') !== null && el.textContent.trim() === '+ New')[0]!
          .click();
      });
      const templateSelect = container.queryAll((el) => el.tagName === 'SELECT' && el.closest('.sidebar') !== null)[0]!;
      const mgxOpt = templateSelect.options.find((o) => o.textContent.includes('MGX Rack 48RU (PDU+SidePods)'))!;
      act(() => {
        Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(templateSelect, mgxOpt.value);
        templateSelect.dispatch('change', { bubbles: true });
      });
      act(() => {
        container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Create')[0]!.click();
      });

      // 2. Double-click `2U Server` × 3 and `0U Single-Phase PDU 9kW 240V` × 2
      for (let i = 0; i < 3; i++) {
        act(() => {
          container
            .queryAll((el) => el.classList.contains('palette-item') && el.textContent.includes('2U Server'))[0]!
            .dispatch('dblclick', { bubbles: true });
        });
      }
      for (let i = 0; i < 2; i++) {
        act(() => {
          container
            .queryAll((el) => el.classList.contains('palette-item') && el.textContent.includes('0U Single-Phase PDU 9kW 240V'))[0]!
            .dispatch('dblclick', { bubbles: true });
        });
      }

      // 3. Switch to `Cabling` view, set `Route = Left side`, and assign redundant A/B cords from PDU1 and PDU2
      act(() => {
        container
          .queryAll((el) => el.tagName === 'BUTTON' && el.closest('.canvas-toolbar') !== null && el.textContent.trim() === 'Cabling')[0]!
          .click();
      });

      const routeSelect = container.queryAll(
        (el) => el.tagName === 'SELECT' && el.closest('.cabling-bar') !== null && el.options.some((o) => o.value === 'left'),
      )[0]!;
      act(() => {
        Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!.call(routeSelect, 'left');
        routeSelect.dispatch('change', { bubbles: true });
      });

      const d0 = useAppStore.getState().project.rackDesigns[0]!;
      const byLabel = new Map(d0.placements.map((p) => [p.label, p.id]));
      const clickLeg = (label: string, portRef: string) => {
        const key = `${byLabel.get(label)!}|${portRef}|`;
        const rect = container.queryAll((el) => el.tagName === 'rect' && el.getAttribute('data-k') === key)[0]!;
        expect(rect, key).toBeDefined();
        act(() => {
          rect.dispatch('pointerdown', { bubbles: true, button: 0 });
          doc.defaultView.dispatch('pointerup', { bubbles: true });
        });
      };

      // Assign A-side cords (`PDU1` -> `SRV3/2/1 psu/1` on `left`)
      clickLeg('PDU1', 'bank-a-c13/1');
      clickLeg('PDU1', 'bank-a-c13/3');
      clickLeg('PDU1', 'bank-a-c13/5');
      clickLeg('SRV3', 'psu/1');
      clickLeg('SRV2', 'psu/1');
      clickLeg('SRV1', 'psu/1');
      act(() => {
        container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Assign 3 cables')[0]!.click();
      });

      // Assign B-side cords (`PDU2` -> `SRV3/2/1 psu/2` on `left`)
      clickLeg('PDU2', 'bank-a-c13/1');
      clickLeg('PDU2', 'bank-a-c13/3');
      clickLeg('PDU2', 'bank-a-c13/5');
      clickLeg('SRV3', 'psu/2');
      clickLeg('SRV2', 'psu/2');
      clickLeg('SRV1', 'psu/2');
      act(() => {
        container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Assign 3 cables')[0]!.click();
      });

      // Clear focus so base polylines are inspected directly
      act(() => {
        doc.defaultView.dispatch('keydown', { key: 'Escape', bubbles: true });
      });

      const liveDesign = useAppStore.getState().project.rackDesigns[0]!;
      expect(liveDesign.cables).toHaveLength(6);
      const pdu2Id = byLabel.get('PDU2')!;
      const pdu2RunIds = liveDesign.cables
        .filter((c) => [...c.from, ...c.to].some((e) => e.placementId === pdu2Id))
        .map((c) => c.id);
      expect(pdu2RunIds).toHaveLength(3);

      const polylines = container.queryAll((el) => el.tagName === 'polyline' && el.hasAttribute('data-run'));
      expect(polylines).toHaveLength(6);

      // None of the rendered SVG polylines for PDU2 slice horizontally across `REAR` (`x = 853.5..1072.5, y = 22..252`).
      for (const id of pdu2RunIds) {
        const poly = polylines.find((el) => el.getAttribute('data-run') === id)!;
        const pts = (poly.getAttribute('points') ?? '')
          .trim()
          .split(/\s+/)
          .map((pair) => pair.split(',').map(Number) as [number, number]);
        expect(pts).toHaveLength(8);
        for (let i = 0; i + 1 < pts.length; i++) {
          const [x1, y1] = pts[i]!;
          const [x2, y2] = pts[i + 1]!;
          if (y1 === y2 && Math.min(x1, x2) < 853.5 && Math.max(x1, x2) > 1072.5) {
            expect(y1 < 22 || y1 > 252).toBe(true);
          }
        }
      }
    } finally {
      if (unmountActiveRoot) {
        await unmountActiveRoot();
        unmountActiveRoot = null;
      }
      useAppStore.setState({ project: prevProject, selected: prevSelected });
    }
  });
});
