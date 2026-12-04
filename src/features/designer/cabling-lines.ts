import type { CableEndpoint, CableRoute, CableRun } from '../../domain/design/types';
import { cablePairs } from '../../domain/optics/fiber-map';

export type CablingFace = 'front' | 'rear';

/** A connector on the cabling view: its centre, the gaps above / below its device box, and its face block. */
export interface LegAnchor {
  x: number;
  y: number;
  /** y of the free gap just above / below the device box (where stubs turn toward the channel). */
  gapAbove: number;
  gapBelow: number;
  /** Face block the connector is drawn in; its cables use that block's own left / right channels. */
  face: CablingFace;
  /** Turns sideways to the channel at this y (just below the connector, side PDU strips) instead of via a device gap. */
  exitY?: number;
  /**
   * Side of `face`'s block for a 0U side strip (`leftSide` / `rightSide`) sitting outside that side's channel.
   * When a run routes to the opposite channel (`run.route !== outerSide`), the stub enters `channels[face][outerSide]`
   * and crosses above or below `face`'s device block instead of cutting across its device cards.
   */
  outerSide?: CableRoute;
  /**
   * Per route side: another device box of the same row stands between the connector and that channel (a sidepod
   * panel beside a switch). The line then runs along its exit y to `x` (the gap between the row's device columns),
   * drops to `y` (the gap below the row) and runs to the channel there — never across the neighbour's ports.
   */
  detour?: Partial<Record<CableRoute, { x: number; y: number }>>;
}

/** Cable channels of one face block: x where its left / right channel starts, and their width. */
export interface FaceChannels {
  left: number;
  right: number;
  width: number;
  /** Bottom y of the face block's device rows (when present, same-face opposite-channel runs may cross below it). */
  blockBottom?: number;
}

export interface RoutableCableRun extends CableRun {
  /** Logical `CableRun.id` in `design.cables` when `id` is a per-assembly id (`<runId>#<n>`). */
  runId?: string;
}

export interface CablingLine {
  key: string;
  runId: string;
  /** Assembly id (`run.id` on single-cable runs, `<runId>#<n>` on expanded multi-cable assemblies). */
  assemblyId?: string;
  /** Orthogonal polyline: connector -> device gap -> channel lane (-> top band -> other face's lane) -> connector. */
  points: [number, number][];
  a: CableEndpoint;
  b: CableEndpoint;
}

/** Vertical spacing between nested horizontal cross-over tracks in the top band. */
export const TOP_BAND_STEP = 4;
const BOTTOM_BAND_GAP = 10;
const BOTTOM_BAND_STEP = 4;

type CrossBand =
  | { readonly kind: 'top' }
  | { readonly kind: 'bottom'; readonly face: CablingFace };

interface PlacedPair {
  i: number;
  j: number;
  a: LegAnchor;
  b: LegAnchor;
  fa: CableEndpoint;
  tb: CableEndpoint;
  sa: CableRoute;
  sb: CableRoute;
  ya: number;
  yb: number;
  crosses: boolean;
}

interface PlacedRun {
  idx: number;
  run: RoutableCableRun;
  pairs: PlacedPair[];
  crossBand?: CrossBand;
  crossYs: number[];
}

const turnY = (a: LegAnchor) => (a.exitY !== undefined ? a.exitY : a.y - a.gapAbove <= a.gapBelow - a.y ? a.gapAbove : a.gapBelow);
/** Channel side an endpoint physically exits into: a 0U side strip always exits into its own adjacent channel. */
const anchorSide = (a: LegAnchor, route: CableRoute): CableRoute => a.outerSide ?? route;
/** y where the line reaches its lane: the row gap after a detour, else where it turns sideways. */
const entryY = (a: LegAnchor, side: CableRoute) => a.detour?.[side]?.y ?? turnY(a);
/** From the connector to where the line runs sideways into its lane (around a neighbour box when needed). */
const leave = (a: LegAnchor, side: CableRoute): [number, number][] => {
  const y = turnY(a);
  const d = a.detour?.[side];
  return d ? [[a.x, a.y], [a.x, y], [d.x, y], [d.x, d.y]] : [[a.x, a.y], [a.x, y]];
};

function resolvePlacedRuns(
  runs: readonly RoutableCableRun[],
  anchors: Map<string, LegAnchor>,
  keyOf: (ep: CableEndpoint) => string,
  channels: Record<CablingFace, FaceChannels>,
  bandY: number,
  isShuffle?: (run: CableRun) => boolean,
  pairsForRun?: (run: CableRun) => readonly (readonly [number, number])[],
): PlacedRun[] {
  return runs.flatMap((run, idx): PlacedRun[] => {
    const rawPairs = pairsForRun ? pairsForRun(run) : cablePairs(run.from.length, run.to.length, isShuffle?.(run) ?? false);
    const pairs: PlacedPair[] = [];
    for (const [i, j] of rawPairs) {
      const fa = run.from[i];
      const tb = run.to[j];
      if (!fa || !tb) continue;
      const a = anchors.get(keyOf(fa));
      const b = anchors.get(keyOf(tb));
      if (!a || !b) continue;
      const sa = anchorSide(a, run.route);
      const sb = anchorSide(b, run.route);
      pairs.push({
        i, j, a, b, fa, tb, sa, sb,
        ya: entryY(a, sa),
        yb: entryY(b, sb),
        crosses: a.face !== b.face || sa !== sb,
      });
    }
    if (pairs.length === 0) return [];
    const crossPairs = pairs.filter((p) => p.crosses);
    if (crossPairs.length === 0) return [{ idx, run, pairs, crossYs: [] }];
    const crossYs = crossPairs.flatMap((p) => [p.ya, p.yb]);
    const sameFace = crossPairs[0]!.a.face;
    const allSameFace = crossPairs.every((p) => p.a.face === sameFace && p.b.face === sameFace);
    const blockBottom = allSameFace ? channels[sameFace].blockBottom : undefined;
    if (blockBottom !== undefined) {
      const bottomBase = blockBottom + BOTTOM_BAND_GAP;
      const topDist = crossYs.reduce((s, y) => s + Math.abs(y - bandY), 0);
      const bottomDist = crossYs.reduce((s, y) => s + Math.abs(bottomBase - y), 0);
      if (bottomDist < topDist) {
        return [{ idx, run, pairs, crossBand: { kind: 'bottom', face: sameFace }, crossYs }];
      }
    }
    return [{ idx, run, pairs, crossBand: { kind: 'top' }, crossYs }];
  });
}

/** Number of runs that cross in the top band above the device blocks (used to reserve nested track clearance). */
export function countTopBandRuns(
  runs: readonly RoutableCableRun[],
  anchors: Map<string, LegAnchor>,
  keyOf: (ep: CableEndpoint) => string,
  channels: Record<CablingFace, FaceChannels>,
  bandY: number,
  isShuffle?: (run: CableRun) => boolean,
  pairsForRun?: (run: CableRun) => readonly (readonly [number, number])[],
): number {
  return resolvePlacedRuns(runs, anchors, keyOf, channels, bandY, isShuffle, pairsForRun)
    .filter((r) => r.crossBand?.kind === 'top').length;
}

/**
 * Routes every assigned cable as in the elevation, front and rear each with their own left and right channels:
 * out of each connector to its exit (`exitY`, else the gap above or below its device, the nearer), around a
 * neighbouring box of the same row when one is in the way (`detour`), sideways to its channel (`outerSide` for a 0U
 * side strip, else the run's route channel on its face block), along its lane, and back in. Runs whose ends use
 * different channels cross in nested horizontal tracks — at the top band for front-rear runs, and at whichever of the
 * top band or the gap below the block's devices is shorter for opposite-channel 0U side strips.
 * Per channel, runs get nested lanes by vertical span (shortest innermost), so runs in one channel never cross.
 */
export function routeCablingLines(
  runs: readonly RoutableCableRun[],
  anchors: Map<string, LegAnchor>,
  keyOf: (ep: CableEndpoint) => string,
  channels: Record<CablingFace, FaceChannels>,
  bandY: number,
  isShuffle?: (run: CableRun) => boolean,
  pairsForRun?: (run: CableRun) => readonly (readonly [number, number])[],
): CablingLine[] {
  const placed = resolvePlacedRuns(runs, anchors, keyOf, channels, bandY, isShuffle, pairsForRun);

  const crossYByIdx = new Map<number, number>();
  const topRuns = placed
    .filter((r) => r.crossBand?.kind === 'top')
    .sort((a, b) => Math.max(...a.crossYs) - Math.max(...b.crossYs));
  const topStep = topRuns.length > 1 ? Math.min(TOP_BAND_STEP, Math.max(0, bandY) / (topRuns.length - 1)) : 0;
  topRuns.forEach((r, m) => {
    crossYByIdx.set(r.idx, bandY - m * topStep);
  });

  for (const face of ['front', 'rear'] as const) {
    const blockBottom = channels[face].blockBottom;
    if (blockBottom === undefined) continue;
    const bottomBase = blockBottom + BOTTOM_BAND_GAP;
    const bottomRuns = placed
      .filter((r) => r.crossBand?.kind === 'bottom' && r.crossBand.face === face)
      .sort(
        (a, b) =>
          Math.max(...a.crossYs.map((y) => Math.abs(bottomBase - y))) -
          Math.max(...b.crossYs.map((y) => Math.abs(bottomBase - y))),
      );
    bottomRuns.forEach((r, m) => {
      crossYByIdx.set(r.idx, bottomBase + m * BOTTOM_BAND_STEP);
    });
  }

  // Lane x per (face, side, run): nested per face block and channel side by vertical span in that channel.
  // Regular runs hug the device-block edge; opposite-route outer-strip bypasses hug the outer strip's edge.
  const laneOf = new Map<string, number>();
  for (const face of ['front', 'rear'] as const) {
    const ch = channels[face];
    for (const side of ['left', 'right'] as const) {
      const inChannel: { idx: number; route: CableRoute; span: number }[] = [];
      for (const r of placed) {
        const crossY = crossYByIdx.get(r.idx);
        const ys: number[] = [];
        for (const p of r.pairs) {
          if (p.a.face === face && p.sa === side) {
            ys.push(p.ya);
            if (p.crosses && crossY !== undefined) ys.push(crossY);
          }
          if (p.b.face === face && p.sb === side) {
            ys.push(p.yb);
            if (p.crosses && crossY !== undefined) ys.push(crossY);
          }
        }
        if (ys.length > 0) {
          inChannel.push({ idx: r.idx, route: r.run.route, span: Math.max(...ys) - Math.min(...ys) });
        }
      }
      const innerList = inChannel.filter((r) => r.route === side).sort((a, b) => a.span - b.span);
      const outerList = inChannel.filter((r) => r.route !== side).sort((a, b) => a.span - b.span);
      const total = innerList.length + outerList.length;
      const step = outerList.length > 0 && innerList.length > 0
        ? Math.min(4, (ch.width - 12) / total)
        : Math.min(4, (ch.width - 8) / Math.max(1, total));
      innerList.forEach(({ idx }, n) => {
        laneOf.set(
          `${face}|${side}|${idx}`,
          side === 'left' ? ch.left + ch.width - 4 - n * step : ch.right + 4 + n * step,
        );
      });
      outerList.forEach(({ idx }, m) => {
        laneOf.set(
          `${face}|${side}|${idx}`,
          side === 'left' ? ch.left + 4 + m * step : ch.right + ch.width - 4 - m * step,
        );
      });
    }
  }

  const out: CablingLine[] = [];
  for (const { idx, run, pairs } of placed) {
    const crossY = crossYByIdx.get(idx);
    for (const p of pairs) {
      const la = laneOf.get(`${p.a.face}|${p.sa}|${idx}`)!;
      const lb = laneOf.get(`${p.b.face}|${p.sb}|${idx}`)!;
      const mid: [number, number][] = !p.crosses
        ? [[la, p.ya], [la, p.yb]]
        : [[la, p.ya], [la, crossY!], [lb, crossY!], [lb, p.yb]];
      const logicalRunId = run.runId ?? run.id;
      out.push({
        key: `${run.id}:${p.i}:${p.j}`, runId: logicalRunId, assemblyId: run.id, a: p.fa, b: p.tb,
        points: [...leave(p.a, p.sa), ...mid, ...leave(p.b, p.sb).reverse()],
      });
    }
  }
  return out;
}

/**
 * Runs to highlight: every run on a selected connector plus the run selected in the inspector (if it still
 * exists). Hover does not change it. Empty = nothing highlighted.
 */
export function focusedRuns(runs: CableRun[], usedBy: Map<string, string>, selectedKeys: Iterable<string>, selected?: string): Set<string> {
  const out = new Set<string>();
  for (const k of selectedKeys) { const r = usedBy.get(k); if (r) out.add(r); }
  if (selected && runs.some((r) => r.id === selected)) out.add(selected);
  return out;
}
