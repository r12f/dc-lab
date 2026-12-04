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

/**
 * Routes every assigned cable as in the elevation, front and rear each with their own left and right channels:
 * out of each connector to its exit (`exitY`, else the gap above or below its device, the nearer), around a
 * neighbouring box of the same row when one is in the way (`detour`), sideways to the route's channel of its own
 * face block, along its lane, and back in. A front-rear run goes up its lane to the band above the
 * devices, across to the other face's channel on the same route side, and down its lane there.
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
  const turn = (a: LegAnchor) => (a.exitY !== undefined ? a.exitY : a.y - a.gapAbove <= a.gapBelow - a.y ? a.gapAbove : a.gapBelow);
  /** y where the line reaches its lane: the row gap after a detour, else where it turns sideways. */
  const entry = (a: LegAnchor, side: CableRoute) => a.detour?.[side]?.y ?? turn(a);
  /** From the connector to where the line runs sideways into its lane (around a neighbour box when needed). */
  const leave = (a: LegAnchor, side: CableRoute): [number, number][] => {
    const y = turn(a);
    const d = a.detour?.[side];
    return d ? [[a.x, a.y], [a.x, y], [d.x, y], [d.x, d.y]] : [[a.x, a.y], [a.x, y]];
  };
  const placed = runs.map((run) => {
    const rawPairs = pairsForRun ? pairsForRun(run) : cablePairs(run.from.length, run.to.length, isShuffle?.(run) ?? false);
    const pairs = rawPairs
      .map(([i, j]) => {
        const fa = run.from[i];
        const tb = run.to[j];
        const a = anchors.get(keyOf(fa));
        const b = anchors.get(keyOf(tb));
        return a && b ? { i, j, a, b, fa, tb } : undefined;
      })
      .filter((x): x is NonNullable<typeof x> => !!x);
    const cross = pairs.some((p) => p.a.face !== p.b.face);
    const ys = pairs.flatMap((p) => [entry(p.a, run.route), entry(p.b, run.route)]);
    // A front-rear run climbs to the band: its span reaches from its lowest end to the band.
    const span = ys.length ? Math.max(...ys) - (cross ? bandY : Math.min(...ys)) : 0;
    return { run, pairs, span, faces: new Set(pairs.flatMap((p) => [p.a.face, p.b.face])) };
  }).filter((r) => r.pairs.length);

  // Lane x per (face, run): nested per face block and route side.
  const laneOf = new Map<string, number>();
  for (const face of ['front', 'rear'] as const) {
    const ch = channels[face];
    for (const side of ['left', 'right'] as const) {
      const list = placed.filter((r) => r.run.route === side && r.faces.has(face)).sort((a, b) => a.span - b.span);
      const step = Math.min(4, (ch.width - 8) / Math.max(1, list.length));
      list.forEach(({ run }, n) => {
        // Innermost lane sits next to the block's devices; outer lanes move away from them.
        laneOf.set(`${face}|${run.id}`, side === 'left' ? ch.left + ch.width - 4 - n * step : ch.right + 4 + n * step);
      });
    }
  }

  const out: CablingLine[] = [];
  for (const { run, pairs } of placed) {
    for (const p of pairs) {
      const ya = entry(p.a, run.route);
      const yb = entry(p.b, run.route);
      const la = laneOf.get(`${p.a.face}|${run.id}`)!;
      const lb = laneOf.get(`${p.b.face}|${run.id}`)!;
      const mid: [number, number][] = p.a.face === p.b.face
        ? [[la, ya], [la, yb]]
        : [[la, ya], [la, bandY], [lb, bandY], [lb, yb]];
      const logicalRunId = run.runId ?? run.id;
      out.push({
        key: `${run.id}:${p.i}:${p.j}`, runId: logicalRunId, assemblyId: run.id, a: p.fa, b: p.tb,
        points: [...leave(p.a, run.route), ...mid, ...leave(p.b, run.route).reverse()],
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
