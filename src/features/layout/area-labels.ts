import { trayRect } from '../../domain/layout/floor-plan';
import type { FloorPlan } from '../../domain/layout/floor-plan';
import type { Aisle, CableTray, Rect } from '../../domain/layout/types';

export interface AreaLabelPlacement {
  cx: number;
  cy: number;
  fontSize: number;
  vertical: boolean;
}

export interface AreaLabelBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface AreaLabelsPlan {
  aisles: ReadonlyMap<string, AreaLabelPlacement>;
  trays: ReadonlyMap<string, AreaLabelPlacement>;
}

const MAX_FONT_MM = 220;
const CROSS_FONT_RATIO = 0.45;
const CHAR_WIDTH_RATIO = 0.58;
const LINE_HEIGHT_RATIO = 1.4;
const EDGE_PAD_MM = 80;
const LABEL_GAP_MM = 120;
const CROSS_GAP_MM = 40;
const FLOATING_BAND_PAD_MM = 40;
const MIN_AVOID_FONT_MM = 55;

type Interval = readonly [number, number];

export function aisleLabelText(aisle: Pick<Aisle, 'kind' | 'widthMm'>, cross?: boolean): string {
  return `${aisle.kind}${cross ? ' cross' : ''} aisle ${aisle.widthMm} mm`;
}

export function trayLabelText(tray: Pick<CableTray, 'kind' | 'floating'>): string {
  return `${tray.kind} tray (${tray.floating ? 'floating' : 'overhead'})`;
}

function estimatedTextLen(label: string, fontSize: number): number {
  return Math.max(1, label.length) * fontSize * CHAR_WIDTH_RATIO;
}

function slotPad(slotLen: number): number {
  return Math.min(EDGE_PAD_MM, slotLen * 0.05);
}

function fitFontInSlot(label: string, slotLen: number, crossLen: number): number {
  const usableLen = Math.max(1, slotLen - 2 * slotPad(slotLen));
  const maxByCross = Math.min(MAX_FONT_MM, crossLen * CROSS_FONT_RATIO);
  const maxByLong = usableLen / Math.max(1, label.length * CHAR_WIDTH_RATIO);
  return Math.max(1, Math.min(maxByCross, maxByLong));
}

export function fitAreaLabel(
  rect: Rect,
  label: string,
  opts?: { axis?: 'x' | 'y'; labelAt?: number; slot?: Interval },
): AreaLabelPlacement {
  const vertical = opts?.axis ? opts.axis === 'y' : rect.depthMm > rect.widthMm;
  const longStart = vertical ? rect.y : rect.x;
  const longLen = vertical ? rect.depthMm : rect.widthMm;
  const crossMid = vertical ? rect.x + rect.widthMm / 2 : rect.y + rect.depthMm / 2;
  const crossLen = vertical ? rect.widthMm : rect.depthMm;

  const slotStart = opts?.slot ? opts.slot[0] : longStart;
  const slotEnd = opts?.slot ? opts.slot[1] : longStart + longLen;
  const slotLen = Math.max(1, slotEnd - slotStart);
  const pad = slotPad(slotLen);
  const fontSize = fitFontInSlot(label, slotLen, crossLen);
  const halfText = estimatedTextLen(label, fontSize) / 2;

  const desired = opts?.slot
    ? slotStart + slotLen * (opts.labelAt ?? 0.5)
    : longStart + longLen * (opts?.labelAt ?? 0.5);
  const minCenter = slotStart + pad + halfText;
  const maxCenter = slotEnd - pad - halfText;
  const center =
    minCenter <= maxCenter
      ? Math.max(minCenter, Math.min(maxCenter, desired))
      : (slotStart + slotEnd) / 2;

  return {
    cx: vertical ? crossMid : center,
    cy: vertical ? center : crossMid,
    fontSize,
    vertical,
  };
}

export function labelBounds(placement: AreaLabelPlacement, label: string): AreaLabelBox {
  const halfLen = estimatedTextLen(label, placement.fontSize) / 2;
  const halfH = (placement.fontSize * LINE_HEIGHT_RATIO) / 2;
  if (placement.vertical) {
    return {
      x0: placement.cx - halfH,
      y0: placement.cy - halfLen,
      x1: placement.cx + halfH,
      y1: placement.cy + halfLen,
    };
  }
  return {
    x0: placement.cx - halfLen,
    y0: placement.cy - halfH,
    x1: placement.cx + halfLen,
    y1: placement.cy + halfH,
  };
}

function subtractIntervals(start: number, end: number, obstacles: readonly Interval[]): Interval[] {
  const clipped: [number, number][] = [];
  for (const [a, b] of obstacles) {
    const lo = Math.max(start, a);
    const hi = Math.min(end, b);
    if (hi > lo) clipped.push([lo, hi]);
  }
  if (clipped.length === 0) return end > start + 1 ? [[start, end]] : [];
  clipped.sort((u, v) => u[0] - v[0]);

  const out: Interval[] = [];
  let cursor = start;
  for (const [lo, hi] of clipped) {
    if (lo > cursor + 1) out.push([cursor, lo]);
    if (hi > cursor) cursor = hi;
  }
  if (end > cursor + 1) out.push([cursor, end]);
  return out;
}

interface LaneItem {
  kind: 'aisle' | 'tray';
  id: string;
  order: number;
  rect: Rect;
  label: string;
  preferredAt: number;
  crossMid: number;
  crossLen: number;
  maxFont: number;
}

function groupByCrossLane(items: readonly LaneItem[]): LaneItem[][] {
  if (items.length <= 1) return items.length ? [[...items]] : [];
  const sorted = [...items].sort((a, b) => a.crossMid - b.crossMid);
  const groups: LaneItem[][] = [[sorted[0]!]];
  let groupMaxEdge = sorted[0]!.crossMid + (sorted[0]!.maxFont * LINE_HEIGHT_RATIO) / 2;

  for (let i = 1; i < sorted.length; i++) {
    const item = sorted[i]!;
    const minEdge = item.crossMid - (item.maxFont * LINE_HEIGHT_RATIO) / 2;
    const maxEdge = item.crossMid + (item.maxFont * LINE_HEIGHT_RATIO) / 2;
    if (minEdge - groupMaxEdge < CROSS_GAP_MM) {
      groups[groups.length - 1]!.push(item);
      if (maxEdge > groupMaxEdge) groupMaxEdge = maxEdge;
    } else {
      groups.push([item]);
      groupMaxEdge = maxEdge;
    }
  }
  for (const g of groups) g.sort((a, b) => a.order - b.order);
  return groups;
}

function chooseGapsForLane(
  items: readonly LaneItem[],
  gaps: readonly Interval[],
  longStart: number,
  longLen: number,
): Interval[] | undefined {
  if (gaps.length < items.length) return undefined;

  if (items.length === 1) {
    const item = items[0]!;
    const target = longStart + longLen * item.preferredAt;
    let bestGap: Interval | undefined;
    let bestFont = -1;
    let bestDist = Infinity;
    for (const g of gaps) {
      const f = fitFontInSlot(item.label, g[1] - g[0], item.crossLen);
      const dist = Math.abs((g[0] + g[1]) / 2 - target);
      if (f > bestFont + 2 || (Math.abs(f - bestFont) <= 2 && dist < bestDist)) {
        bestFont = f;
        bestDist = dist;
        bestGap = g;
      }
    }
    return bestGap && bestFont >= MIN_AVOID_FONT_MM ? [bestGap] : undefined;
  }

  if (items.length === 2) {
    const [a, b] = items as [LaneItem, LaneItem];
    const targetA = longStart + longLen * a.preferredAt;
    const targetB = longStart + longLen * b.preferredAt;
    let bestPair: [Interval, Interval] | undefined;
    let bestMinFont = -1;
    let bestDist = Infinity;
    for (let i = 0; i < gaps.length; i++) {
      const gi = gaps[i]!;
      const fa = fitFontInSlot(a.label, gi[1] - gi[0], a.crossLen);
      for (let j = i + 1; j < gaps.length; j++) {
        const gj = gaps[j]!;
        const fb = fitFontInSlot(b.label, gj[1] - gj[0], b.crossLen);
        const minF = Math.min(fa, fb);
        const dist = Math.abs((gi[0] + gi[1]) / 2 - targetA) + Math.abs((gj[0] + gj[1]) / 2 - targetB);
        if (minF > bestMinFont + 2 || (Math.abs(minF - bestMinFont) <= 2 && dist < bestDist)) {
          bestMinFont = minF;
          bestDist = dist;
          bestPair = [gi, gj];
        }
      }
    }
    return bestPair && bestMinFont >= MIN_AVOID_FONT_MM ? bestPair : undefined;
  }

  const ranked = [...gaps]
    .sort((u, v) => (v[1] - v[0]) - (u[1] - u[0]))
    .slice(0, items.length)
    .sort((u, v) => u[0] - v[0]);
  const minFont = Math.min(...items.map((it, idx) => fitFontInSlot(it.label, ranked[idx]![1] - ranked[idx]![0], it.crossLen)));
  return minFont >= MIN_AVOID_FONT_MM ? ranked : undefined;
}

function defaultPairFits(
  a: LaneItem,
  b: LaneItem,
  longStart: number,
  longEnd: number,
): boolean {
  const longLen = longEnd - longStart;
  const centerA = longStart + longLen * a.preferredAt;
  const centerB = longStart + longLen * b.preferredAt;
  const halfA = estimatedTextLen(a.label, a.maxFont) / 2;
  const halfB = estimatedTextLen(b.label, b.maxFont) / 2;
  return (
    centerA - halfA >= longStart + EDGE_PAD_MM &&
    centerB + halfB <= longEnd - EDGE_PAD_MM &&
    centerB - halfB >= centerA + halfA + LABEL_GAP_MM
  );
}

function pickBestFloatingPlacement(
  rect: Rect,
  label: string,
  intervals: readonly Interval[],
): AreaLabelPlacement | undefined {
  if (intervals.length === 0) return undefined;
  const preferredX = rect.x + rect.widthMm * 0.8;
  let best: AreaLabelPlacement | undefined;
  let bestDist = Infinity;
  for (const slot of intervals) {
    const p = fitAreaLabel(rect, label, { axis: 'x', labelAt: 0.5, slot });
    const dist = Math.abs(p.cx - preferredX);
    if (!best || p.fontSize > best.fontSize * 1.05 || (p.fontSize >= best.fontSize * 0.95 && dist < bestDist)) {
      best = p;
      bestDist = dist;
    }
  }
  return best;
}

export function planAreaLabels({
  plan,
  aisleById,
  trays,
  rackRects = [],
}: {
  plan: FloorPlan;
  aisleById: ReadonlyMap<string, Aisle>;
  trays: readonly CableTray[];
  rackRects?: readonly Rect[];
}): AreaLabelsPlan {
  const aislePlacements = new Map<string, AreaLabelPlacement>();
  const trayPlacements = new Map<string, AreaLabelPlacement>();

  const aisleTraysByBand = new Map<string, { tray: CableTray; rect: Rect }[]>();
  const floatingTrays: { tray: CableTray; rect: Rect }[] = [];

  for (const tray of trays) {
    const rect = trayRect(plan, tray);
    if (!rect) continue;
    if (tray.floating) {
      floatingTrays.push({ tray, rect });
    } else if (tray.overId) {
      const list = aisleTraysByBand.get(tray.overId) ?? [];
      list.push({ tray, rect });
      aisleTraysByBand.set(tray.overId, list);
    }
  }

  const placedAisleAndOverheadBoxes: AreaLabelBox[] = [];

  for (const b of plan.bands) {
    if (b.kind !== 'aisle') continue;
    const aisle = aisleById.get(b.id);
    if (!aisle) continue;

    const vertical = !b.cross;
    const axis: 'x' | 'y' = vertical ? 'y' : 'x';
    const longStart = vertical ? b.rect.y : b.rect.x;
    const longLen = vertical ? b.rect.depthMm : b.rect.widthMm;
    const longEnd = longStart + longLen;

    const items: LaneItem[] = [
      {
        kind: 'aisle',
        id: aisle.id,
        order: 0,
        rect: b.rect,
        label: aisleLabelText(aisle, b.cross),
        preferredAt: 0.5,
        crossMid: vertical ? b.rect.x + b.rect.widthMm / 2 : b.rect.y + b.rect.depthMm / 2,
        crossLen: vertical ? b.rect.widthMm : b.rect.depthMm,
        maxFont: Math.min(MAX_FONT_MM, (vertical ? b.rect.widthMm : b.rect.depthMm) * CROSS_FONT_RATIO),
      },
    ];

    const bandTrays = aisleTraysByBand.get(b.id) ?? [];
    bandTrays.forEach(({ tray, rect }, idx) => {
      const crossLen = vertical ? rect.widthMm : rect.depthMm;
      items.push({
        kind: 'tray',
        id: tray.id,
        order: idx + 1,
        rect,
        label: trayLabelText(tray),
        preferredAt: 0.8,
        crossMid: vertical ? rect.x + rect.widthMm / 2 : rect.y + rect.depthMm / 2,
        crossLen,
        maxFont: Math.min(MAX_FONT_MM, crossLen * CROSS_FONT_RATIO),
      });
    });

    const floatingObs: Interval[] = [];
    if (vertical) {
      for (const { rect: ft } of floatingTrays) {
        if (ft.x < b.rect.x + b.rect.widthMm && b.rect.x < ft.x + ft.widthMm) {
          floatingObs.push([ft.y - FLOATING_BAND_PAD_MM, ft.y + ft.depthMm + FLOATING_BAND_PAD_MM]);
        }
      }
    }
    const floatingGaps = floatingObs.length ? subtractIntervals(longStart, longEnd, floatingObs) : [];

    for (const lane of groupByCrossLane(items)) {
      const gapSlots = floatingGaps.length ? chooseGapsForLane(lane, floatingGaps, longStart, longLen) : undefined;
      if (gapSlots) {
        lane.forEach((item, idx) => {
          const p = fitAreaLabel(item.rect, item.label, { axis, labelAt: 0.5, slot: gapSlots[idx] });
          (item.kind === 'aisle' ? aislePlacements : trayPlacements).set(item.id, p);
          placedAisleAndOverheadBoxes.push(labelBounds(p, item.label));
        });
        continue;
      }

      if (lane.length === 1) {
        const item = lane[0]!;
        const p = fitAreaLabel(item.rect, item.label, { axis, labelAt: item.preferredAt });
        (item.kind === 'aisle' ? aislePlacements : trayPlacements).set(item.id, p);
        placedAisleAndOverheadBoxes.push(labelBounds(p, item.label));
        continue;
      }

      if (lane.length === 2 && defaultPairFits(lane[0]!, lane[1]!, longStart, longEnd)) {
        for (const item of lane) {
          const p = fitAreaLabel(item.rect, item.label, { axis, labelAt: item.preferredAt });
          (item.kind === 'aisle' ? aislePlacements : trayPlacements).set(item.id, p);
          placedAisleAndOverheadBoxes.push(labelBounds(p, item.label));
        }
        continue;
      }

      const step = longLen / lane.length;
      lane.forEach((item, idx) => {
        const slot: Interval = [longStart + idx * step, longStart + (idx + 1) * step];
        const p = fitAreaLabel(item.rect, item.label, { axis, labelAt: 0.5, slot });
        (item.kind === 'aisle' ? aislePlacements : trayPlacements).set(item.id, p);
        placedAisleAndOverheadBoxes.push(labelBounds(p, item.label));
      });
    }
  }

  const placedFloatingBoxes: AreaLabelBox[] = [];

  for (const { tray, rect } of floatingTrays) {
    const label = trayLabelText(tray);
    const cy = rect.y + rect.depthMm / 2;
    const maxFont = Math.min(MAX_FONT_MM, rect.depthMm * CROSS_FONT_RATIO);
    const halfH = (maxFont * LINE_HEIGHT_RATIO) / 2;
    const yLo = cy - halfH;
    const yHi = cy + halfH;

    const hardObs: Interval[] = [];
    for (const r of rackRects) {
      if (r.y < yHi && yLo < r.y + r.depthMm) {
        hardObs.push([r.x, r.x + r.widthMm]);
      }
    }
    for (const fb of placedFloatingBoxes) {
      if (fb.y0 < yHi && yLo < fb.y1) {
        hardObs.push([fb.x0 - CROSS_GAP_MM, fb.x1 + CROSS_GAP_MM]);
      }
    }

    const softObs: Interval[] = [];
    for (const pb of placedAisleAndOverheadBoxes) {
      if (pb.y0 < yHi && yLo < pb.y1) {
        softObs.push([pb.x0 - CROSS_GAP_MM, pb.x1 + CROSS_GAP_MM]);
      }
    }

    const x0 = rect.x;
    const x1 = rect.x + rect.widthMm;
    const bestAll = pickBestFloatingPlacement(rect, label, subtractIntervals(x0, x1, [...hardObs, ...softObs]));
    let chosen: AreaLabelPlacement;
    if (bestAll && bestAll.fontSize >= MIN_AVOID_FONT_MM) {
      chosen = bestAll;
    } else {
      const bestNoRacks = pickBestFloatingPlacement(rect, label, subtractIntervals(x0, x1, hardObs));
      if (bestNoRacks && bestNoRacks.fontSize >= MIN_AVOID_FONT_MM) {
        chosen = bestNoRacks;
      } else {
        chosen = fitAreaLabel(rect, label, { axis: 'x', labelAt: 0.8 });
      }
    }

    trayPlacements.set(tray.id, chosen);
    placedFloatingBoxes.push(labelBounds(chosen, label));
  }

  return { aisles: aislePlacements, trays: trayPlacements };
}
