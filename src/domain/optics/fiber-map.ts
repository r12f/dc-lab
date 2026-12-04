import { isFiber, isFiberShuffle } from './cable-types';
import { defaultFibers, genderedConnector } from './connectors';
import type { CableEnd, CableMedia } from './types';

/** One fiber path: A connector/fiber -> B connector/fiber (all 1-based). */
export interface FiberLink {
  a: { connector: number; fiber: number };
  b: { connector: number; fiber: number };
}

export interface FiberSummary {
  links: FiberLink[];
  /** Fibers on each end that carry nothing (asymmetric cables). */
  unusedA: number;
  unusedB: number;
  /** Fibers between each (A connector, B connector) pair: pairs[i][j]. */
  pairs: number[][];
}

const perConnector = (e: CableEnd) => e.fibers ?? defaultFibers(e.connector) ?? 0;

/** Position after polarity on the B side of a connector with `n` fibers. */
function polarize(pos: number, n: number, polarity: CableMedia['polarity']): number {
  if (polarity === 'B') return n + 1 - pos;
  if (polarity === 'C') return pos % 2 === 1 ? Math.min(n, pos + 1) : pos - 1;
  return pos;
}

/**
 * Fiber map of a cable. Straight: fibers numbered across connectors in order, cut at the shorter end.
 * Shuffle: A connector i sends equal groups to every B connector j, landing in B connector j at group i.
 */
export function fiberMap(c: CableMedia): FiberSummary {
  const { a, b } = c.ends;
  const fa = perConnector(a);
  const fb = perConnector(b);
  const totalA = a.count * fa;
  const totalB = b.count * fb;
  const links: FiberLink[] = [];
  const shuffle = isFiberShuffle(c);
  if (shuffle && a.count > 0 && b.count > 0) {
    const group = Math.min(Math.floor(fa / b.count), Math.floor(fb / a.count));
    for (let i = 0; i < a.count; i++) {
      for (let j = 0; j < b.count; j++) {
        for (let k = 0; k < group; k++) {
          const bPos = i * group + k + 1;
          links.push({ a: { connector: i + 1, fiber: j * group + k + 1 }, b: { connector: j + 1, fiber: polarize(bPos, fb, c.polarity) } });
        }
      }
    }
  } else {
    const used = Math.min(totalA, totalB);
    for (let n = 0; n < used; n++) {
      const bPos = (n % fb) + 1;
      links.push({ a: { connector: Math.floor(n / fa) + 1, fiber: (n % fa) + 1 }, b: { connector: Math.floor(n / fb) + 1, fiber: polarize(bPos, fb, c.polarity) } });
    }
  }
  const pairs = Array.from({ length: a.count }, () => Array<number>(b.count).fill(0));
  for (const l of links) pairs[l.a.connector - 1][l.b.connector - 1]++;
  return { links, unusedA: totalA - links.length, unusedB: totalB - links.length, pairs };
}

/**
 * Connector pairs `(i, j)` (`0`-based) between `n` A-side connectors and `m` B-side connectors:
 * - `shuffle = true`: all-to-all mesh (`[0..n-1] × [0..m-1]`);
 * - `shuffle = false`: straight in-order interval overlap (`1:1` when `n === m`, `1:k` / `k:1` when one count divides
 *   the other, and ordered proportional overlap such as `8` pairs for `4 × 6` when neither divides the other).
 */
export function cablePairs(n: number, m: number, shuffle = false): [number, number][] {
  const out: [number, number][] = [];
  if (n <= 0 || m <= 0) return out;
  if (shuffle) {
    for (let i = 0; i < n; i++) for (let j = 0; j < m; j++) out.push([i, j]);
    return out;
  }
  for (let i = 0; i < n; i++) {
    const jStart = Math.floor((i * m) / n);
    const jEnd = Math.floor(((i + 1) * m - 1) / n);
    for (let j = jStart; j <= jEnd; j++) out.push([i, j]);
  }
  return out;
}

export interface CableConnectorSpan {
  readonly fromIndex: number;
  readonly toIndex: number;
  /** `'fiber'` = 0-based physical fiber positions `[lo, hi)`; `'norm'` = normalized `[0, 1)` connector fraction. */
  readonly unit: 'fiber' | 'norm';
  readonly fromLo: number;
  readonly fromHi: number;
  readonly fromTotal: number;
  readonly toLo: number;
  readonly toHi: number;
  readonly toTotal: number;
}

function buildStraightNormSpans(n: number, m: number): CableConnectorSpan[] {
  const out: CableConnectorSpan[] = [];
  if (n <= 0 || m <= 0) return out;
  for (let i = 0; i < n; i++) {
    const jStart = Math.floor((i * m) / n);
    const jEnd = Math.floor(((i + 1) * m - 1) / n);
    for (let j = jStart; j <= jEnd; j++) {
      const gLo = Math.max(i * m, j * n);
      const gHi = Math.min((i + 1) * m, (j + 1) * n);
      if (gLo < gHi) {
        out.push({
          fromIndex: i,
          toIndex: j,
          unit: 'norm',
          fromLo: (gLo - i * m) / m,
          fromHi: (gHi - i * m) / m,
          fromTotal: 1,
          toLo: (gLo - j * n) / n,
          toHi: (gHi - j * n) / n,
          toTotal: 1,
        });
      }
    }
  }
  return out;
}

function buildShuffleNormSpans(n: number, m: number): CableConnectorSpan[] {
  const out: CableConnectorSpan[] = [];
  if (n <= 0 || m <= 0) return out;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < m; j++) {
      out.push({
        fromIndex: i,
        toIndex: j,
        unit: 'norm',
        fromLo: j / m,
        fromHi: (j + 1) / m,
        fromTotal: 1,
        toLo: i / n,
        toHi: (i + 1) / n,
        toTotal: 1,
      });
    }
  }
  return out;
}

function transposeSpans(spans: readonly CableConnectorSpan[]): CableConnectorSpan[] {
  const rev: CableConnectorSpan[] = spans.map((s) => ({
    fromIndex: s.toIndex,
    toIndex: s.fromIndex,
    unit: s.unit,
    fromLo: s.toLo,
    fromHi: s.toHi,
    fromTotal: s.toTotal,
    toLo: s.fromLo,
    toHi: s.fromHi,
    toTotal: s.fromTotal,
  }));
  rev.sort((x, y) => x.fromIndex - y.fromIndex || x.toIndex - y.toIndex);
  return rev;
}

interface CachedNativePairs {
  readonly type: CableMedia['type'];
  readonly mapping: CableMedia['mapping'];
  readonly aCount: number;
  readonly aConnector: string;
  readonly aFibers: number | undefined;
  readonly bCount: number;
  readonly bConnector: string;
  readonly bFibers: number | undefined;
  readonly forward: readonly [number, number][];
  readonly reverse: readonly [number, number][];
  readonly forwardSpans: readonly CableConnectorSpan[];
  readonly reverseSpans: readonly CableConnectorSpan[];
}

const nativePairsCache = new WeakMap<CableMedia, CachedNativePairs>();

function getNativeCableTopology(c: CableMedia): CachedNativePairs {
  const { a, b } = c.ends;
  const cur = nativePairsCache.get(c);
  if (
    cur &&
    cur.type === c.type &&
    cur.mapping === c.mapping &&
    cur.aCount === a.count &&
    cur.aConnector === a.connector &&
    cur.aFibers === a.fibers &&
    cur.bCount === b.count &&
    cur.bConnector === b.connector &&
    cur.bFibers === b.fibers
  ) {
    return cur;
  }
  const fa = perConnector(a);
  const fb = perConnector(b);
  let forwardSpans: CableConnectorSpan[];
  if (isFiberShuffle(c)) {
    const group = a.count > 0 && b.count > 0 && fa > 0 && fb > 0 ? Math.min(Math.floor(fa / b.count), Math.floor(fb / a.count)) : 0;
    if (group > 0) {
      forwardSpans = [];
      for (let i = 0; i < a.count; i++) {
        for (let j = 0; j < b.count; j++) {
          forwardSpans.push({
            fromIndex: i,
            toIndex: j,
            unit: 'fiber',
            fromLo: j * group,
            fromHi: (j + 1) * group,
            fromTotal: fa,
            toLo: i * group,
            toHi: (i + 1) * group,
            toTotal: fb,
          });
        }
      }
    } else {
      forwardSpans = buildShuffleNormSpans(a.count, b.count);
    }
  } else if (isFiber(c.type) && fa > 0 && fb > 0) {
    const used = Math.min(a.count * fa, b.count * fb);
    if (used > 0) {
      forwardSpans = [];
      for (let i = 0; i < a.count; i++) {
        const aStart = i * fa;
        if (aStart >= used) break;
        const aEnd = Math.min((i + 1) * fa, used);
        const jStart = Math.floor(aStart / fb);
        const jEnd = Math.floor((aEnd - 1) / fb);
        for (let j = jStart; j <= jEnd && j < b.count; j++) {
          const gLo = Math.max(aStart, j * fb);
          const gHi = Math.min(aEnd, (j + 1) * fb);
          if (gLo < gHi) {
            forwardSpans.push({
              fromIndex: i,
              toIndex: j,
              unit: 'fiber',
              fromLo: gLo - i * fa,
              fromHi: gHi - i * fa,
              fromTotal: fa,
              toLo: gLo - j * fb,
              toHi: gHi - j * fb,
              toTotal: fb,
            });
          }
        }
      }
    } else {
      forwardSpans = buildStraightNormSpans(a.count, b.count);
    }
  } else {
    forwardSpans = buildStraightNormSpans(a.count, b.count);
  }
  const reverseSpans = transposeSpans(forwardSpans);
  const forward: [number, number][] = forwardSpans.map((s) => [s.fromIndex, s.toIndex]);
  const reverse: [number, number][] = reverseSpans.map((s) => [s.fromIndex, s.toIndex]);
  const next: CachedNativePairs = {
    type: c.type,
    mapping: c.mapping,
    aCount: a.count,
    aConnector: a.connector,
    aFibers: a.fibers,
    bCount: b.count,
    bConnector: b.connector,
    bFibers: b.fibers,
    forward,
    reverse,
    forwardSpans,
    reverseSpans,
  };
  nativePairsCache.set(c, next);
  return next;
}

/**
 * Connected `(fromIndex, toIndex)` (`0`-based) connector pairs with their unpolarized per-connector fiber/lane spans
 * `[fromLo, fromHi)` <-> `[toLo, toHi)` for a cable run or cross-rack cable with `n` `from` endpoints and `m` `to`
 * endpoints oriented with `fromSide` (`'a'` = `ends.a -> ends.b`, `'b'` = reversed `ends.b -> ends.a`).
 */
export function cableConnectorSpans(
  media: CableMedia | undefined,
  n: number,
  m: number,
  fromSide: 'a' | 'b' = 'a',
): readonly CableConnectorSpan[] {
  if (n <= 0 || m <= 0) return [];
  if (!media) return buildStraightNormSpans(n, m);
  const toSide = fromSide === 'a' ? 'b' : 'a';
  const maxFrom = media.ends[fromSide].count;
  const maxTo = media.ends[toSide].count;
  if (maxFrom <= 0 || maxTo <= 0 || n > maxFrom || m > maxTo) {
    return isFiberShuffle(media) ? buildShuffleNormSpans(n, m) : buildStraightNormSpans(n, m);
  }
  const native = getNativeCableTopology(media);
  if (isFiberShuffle(media) && native.forwardSpans.length > 0 && native.forwardSpans[0].unit === 'norm' && (n < maxFrom || m < maxTo)) {
    return buildShuffleNormSpans(n, m);
  }
  const spans = fromSide === 'a' ? native.forwardSpans : native.reverseSpans;
  if (n === maxFrom && m === maxTo) return spans;
  const out: CableConnectorSpan[] = [];
  for (let k = 0; k < spans.length; k++) {
    const s = spans[k];
    if (s.fromIndex < n && s.toIndex < m) out.push(s);
  }
  return out;
}

/**
 * Connected `(fromIndex, toIndex)` (`0`-based) connector pairs for a cable run or cross-rack cable with `n` `from`
 * endpoints and `m` `to` endpoints oriented with `fromSide` (`'a'` = `ends.a -> ends.b`, `'b'` = reversed `ends.b -> ends.a`):
 * - optical shuffle cables (`isFiberShuffle`): all-to-all mesh (`n × m`);
 * - straight cables within the matched cable ends' connector counts: connected `(A, B)` pairs from `fiberMap(media)`
 *   (or straight lane pairs for non-fiber / zero-fiber media), transposed when `fromSide === 'b'` and restricted to
 *   `[0..n-1] × [0..m-1]` so conversion trunks (`4x MPO-12F` to `6x MPO-8F`), asymmetric unused-fiber trunks, and
 *   partially populated trunks match `Optics & Cables` (`optics.canvas.viewport`) 1:1;
 * - unknown media or over-count faulty runs (`n > maxFrom || m > maxTo`): straight `cablePairs(n, m, false)`.
 */
export function cableConnectorPairs(
  media: CableMedia | undefined,
  n: number,
  m: number,
  fromSide: 'a' | 'b' = 'a',
): [number, number][] {
  if (n <= 0 || m <= 0) return [];
  if (!media) return cablePairs(n, m, false);
  if (isFiberShuffle(media)) return cablePairs(n, m, true);
  const toSide = fromSide === 'a' ? 'b' : 'a';
  const maxFrom = media.ends[fromSide].count;
  const maxTo = media.ends[toSide].count;
  if (maxFrom <= 0 || maxTo <= 0 || n > maxFrom || m > maxTo) {
    return cablePairs(n, m, false);
  }
  const native = getNativeCableTopology(media);
  const pairs = fromSide === 'a' ? native.forward : native.reverse;
  if (n === maxFrom && m === maxTo) {
    return pairs.map(([i, j]): [number, number] => [i, j]);
  }
  const out: [number, number][] = [];
  for (let k = 0; k < pairs.length; k++) {
    const [i, j] = pairs[k];
    if (i < n && j < m) out.push([i, j]);
  }
  return out;
}

/** Short description of an end, e.g. "4x MPO-8 (male)". */
export function describeEnd(e: CableEnd): string {
  return `${e.count}x ${genderedConnector(e.connector, e.gender)}`;
}

/** "1x MMC-16 → 2x MPO-8 (Y)", "4x MPO-8 ⇄ 4x MPO-8 shuffle", "LC". */
export function cableSummary(c: CableMedia): string {
  const { a, b } = c.ends;
  const ca = genderedConnector(a.connector, a.gender);
  const cb = genderedConnector(b.connector, b.gender);
  const same = a.count === b.count && ca === cb;
  const shuffle = isFiberShuffle(c);
  if (same && a.count === 1 && (!isFiber(c.type) || c.mapping === 'straight')) return ca;
  const arrow = `${a.count}x ${ca} → ${b.count}x ${cb}`;
  return shuffle ? `${arrow} shuffle` : arrow;
}
