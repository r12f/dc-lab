import { act } from 'react';
import { emptyProjectWithTestDevices } from './catalog-fixture';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import { newDesign } from '../design/factory';
import { toggleCrossRack } from '../design/cross-rack';
import { newPlacement } from '../design/placement';
import type { RackDesign } from '../design/types';
import { assignTiles } from '../layout/assign';
import { planCrossCables } from '../layout/cross-cables';
import { newLayout } from '../layout/factory';
import { addRowAfter } from '../layout/insert';
import type { DesignLookup } from '../layout/tiles';
import {
  layoutTraceHeader,
  layoutTraceLines,
  moveBlocks,
  TRACE_BOX_MIN_XY,
  TRACE_GEOM,
  traceDisplayName,
  traceDrawing,
  traceTopology,
  type TopoTrace,
} from '../layout/topo-trace';
import type { DcLayout } from '../layout/types';
import { Library } from '../library/library';
import { TraceView } from '../../features/layout/trace-view';
import { FakeElement, FakeNode, installFakeDom, restoreFakeDomGlobals } from './layout-pointer-test-dom';

interface BadgeBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

let cleanupFn: (() => void | Promise<void>) | undefined;

afterEach(async () => {
  if (cleanupFn) {
    const fn = cleanupFn;
    cleanupFn = undefined;
    await fn();
  }
  restoreFakeDomGlobals();
});

function patchExportSvgSupport(): () => void {
  const g = globalThis as Record<string, unknown>;
  const prevGetComputedStyle = g.getComputedStyle;
  const prevXmlSerializer = g.XMLSerializer;

  const escAttr = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const escText = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const attrNames = [
    'xmlns',
    'width',
    'height',
    'viewBox',
    'class',
    'style',
    'font-size',
    'font-family',
    'font-weight',
    'fill',
    'stroke',
    'stroke-width',
    'stroke-dasharray',
    'pointer-events',
    'data-export',
    'points',
    'x',
    'y',
    'rx',
    'x1',
    'y1',
    'x2',
    'y2',
    'transform',
    'text-anchor',
    'opacity',
  ];

  const serializeEl = (el: FakeElement): string => {
    const attrs: string[] = [];
    for (const name of attrNames) {
      const v = el.getAttribute(name);
      if (v !== null) attrs.push(` ${name}="${escAttr(v)}"`);
    }
    if (!el.childNodes.length) return `<${el.tagName}${attrs.join('')}/>`;
    const inner = el.childNodes
      .map((c: FakeNode) =>
        c instanceof FakeElement ? serializeEl(c) : c.nodeType === 3 ? escText(c.textContent) : '',
      )
      .join('');
    return `<${el.tagName}${attrs.join('')}>${inner}</${el.tagName}>`;
  };

  const cloneEl = (el: FakeElement): FakeElement => {
    const doc = el.ownerDocument;
    const isSvg = el.tagName === el.tagName.toLowerCase();
    const copy = doc.createElementNS(isSvg ? 'http://www.w3.org/2000/svg' : '', el.tagName);
    for (const name of attrNames) {
      const v = el.getAttribute(name);
      if (v !== null) copy.setAttribute(name, v);
    }
    for (const child of el.childNodes) {
      if (child instanceof FakeElement) copy.appendChild(cloneEl(child));
      else if (child.nodeType === 3) copy.appendChild(doc.createTextNode(child.textContent));
    }
    return copy;
  };

  const proto = FakeElement.prototype as FakeElement & {
    cloneNode?: (deep?: boolean) => FakeElement;
    querySelectorAll?: (sel: string) => FakeElement[];
    viewBox?: { baseVal: { x: number; y: number; width: number; height: number } };
    remove?: () => void;
  };
  const prevClone = proto.cloneNode;
  const prevQsa = proto.querySelectorAll;
  const prevRemove = proto.remove;
  const prevViewBoxDesc = Object.getOwnPropertyDescriptor(proto, 'viewBox');

  proto.cloneNode = function cloneNode(this: FakeElement, deep = false): FakeElement {
    const isSvg = this.tagName === this.tagName.toLowerCase();
    return deep ? cloneEl(this) : this.ownerDocument.createElementNS(isSvg ? 'http://www.w3.org/2000/svg' : '', this.tagName);
  };
  proto.querySelectorAll = function querySelectorAll(this: FakeElement, sel: string): FakeElement[] {
    return this.queryAll((el) => el.matchesSelector(sel));
  };
  proto.remove = function remove(this: FakeElement): void {
    this.parentNode?.removeChild(this);
  };
  Object.defineProperty(proto, 'viewBox', {
    configurable: true,
    get(this: FakeElement) {
      const raw = this.getAttribute('viewBox') ?? '0 0 0 0';
      const [x = 0, y = 0, width = 0, height = 0] = raw.trim().split(/\s+/).map(Number);
      return { baseVal: { x, y, width, height } };
    },
  });

  g.getComputedStyle = () => ({
    fontFamily: 'Inter, sans-serif',
    getPropertyValue: () => '#111827',
  });
  g.XMLSerializer = class {
    serializeToString(node: FakeElement): string {
      return serializeEl(node);
    }
  };

  return () => {
    if (prevGetComputedStyle === undefined) delete g.getComputedStyle;
    else g.getComputedStyle = prevGetComputedStyle;
    if (prevXmlSerializer === undefined) delete g.XMLSerializer;
    else g.XMLSerializer = prevXmlSerializer;
    const mutableProto = FakeElement.prototype as {
      cloneNode?: (deep?: boolean) => FakeElement;
      querySelectorAll?: (sel: string) => FakeElement[];
      remove?: () => void;
      viewBox?: unknown;
    };
    if (prevClone === undefined) delete mutableProto.cloneNode;
    else mutableProto.cloneNode = prevClone;
    if (prevQsa === undefined) delete mutableProto.querySelectorAll;
    else mutableProto.querySelectorAll = prevQsa;
    if (prevRemove === undefined) delete mutableProto.remove;
    else mutableProto.remove = prevRemove;
    if (prevViewBoxDesc === undefined) delete mutableProto.viewBox;
    else Object.defineProperty(mutableProto, 'viewBox', prevViewBoxDesc);
  };
}

function parseRenderedPolylines(svg: string): { stroke: string; pts: [number, number][] }[] {
  const out: { stroke: string; pts: [number, number][] }[] = [];
  for (const m of svg.matchAll(/<polyline\b([^>]*)\/?>/g)) {
    const attrs = m[1] ?? '';
    const stroke = attrs.match(/\bstroke="([^"]+)"/)?.[1] ?? '';
    if (!stroke.startsWith('var(--lay-trace')) continue;
    const rawPts = attrs.match(/\bpoints="([^"]+)"/)?.[1] ?? '';
    const pts = rawPts
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((pair) => {
        const [x, y] = pair.split(',').map(Number);
        return [x!, y!] as [number, number];
      });
    out.push({ stroke, pts });
  }
  return out;
}

function parseRenderedBadges(svg: string): { text: string; box: BadgeBox }[] {
  const out: { text: string; box: BadgeBox }[] = [];
  for (const m of svg.matchAll(
    /<g><title>[^<]*<\/title><rect\b([^>]*?)(?:\/>|><\/rect>)<text[^>]*>([^<]+)<\/text><\/g>/g,
  )) {
    const attrs = m[1] ?? '';
    if (/\brx="([^"]+)"/.exec(attrs)?.[1] !== '7') continue;
    const x = Number(/\bx="([^"]+)"/.exec(attrs)?.[1]);
    const y = Number(/\by="([^"]+)"/.exec(attrs)?.[1]);
    const width = Number(/\bwidth="([^"]+)"/.exec(attrs)?.[1]);
    const height = Number(/\bheight="([^"]+)"/.exec(attrs)?.[1]);
    out.push({
      box: { x, y, width, height },
      text: m[2]!,
    });
  }
  return out;
}

function assertNoOverlappingVerticalSegments(polylines: { stroke: string; pts: [number, number][] }[]): void {
  const verticals: { stroke: string; x: number; lo: number; hi: number }[] = [];
  for (const pl of polylines) {
    for (let i = 1; i < pl.pts.length; i++) {
      const [x0, y0] = pl.pts[i - 1]!;
      const [x1, y1] = pl.pts[i]!;
      if (Math.abs(x0 - x1) < 1e-6 && Math.abs(y0 - y1) > 1e-6) {
        verticals.push({ stroke: pl.stroke, x: x0, lo: Math.min(y0, y1), hi: Math.max(y0, y1) });
      }
    }
  }
  for (let i = 0; i < verticals.length; i++) {
    for (let j = i + 1; j < verticals.length; j++) {
      const a = verticals[i]!;
      const b = verticals[j]!;
      const yOverlap = Math.min(a.hi, b.hi) - Math.max(a.lo, b.lo);
      if (yOverlap > 0) {
        expect(Math.abs(a.x - b.x)).toBeGreaterThanOrEqual(8);
      }
    }
  }
}

function assertNoOverlappingBadges(badges: { text: string; box: BadgeBox }[]): void {
  for (let i = 0; i < badges.length; i++) {
    for (let j = i + 1; j < badges.length; j++) {
      const a = badges[i]!.box;
      const b = badges[j]!.box;
      const overlapX = Math.min(a.x + a.width + 1.5, b.x + b.width + 1.5) - Math.max(a.x, b.x);
      const overlapY = Math.min(a.y + a.height + 1.5, b.y + b.height + 1.5) - Math.max(a.y, b.y);
      expect(
        overlapX <= 0 || overlapY <= 0,
        `Expected badges "${badges[i]!.text}" (${JSON.stringify(a)}) and "${badges[j]!.text}" (${JSON.stringify(b)}) not to overlap`,
      ).toBe(true);
    }
  }
}

function buildDualCableCrossRackFixture() {
  const lib = new Library(BUILTIN_CATALOG, emptyProjectWithTestDevices());
  let leafDesign: RackDesign = {
    ...newDesign('leaf-rack', 'Leaf Rack', 'network-42ru-600'),
    abbr: 'LR',
  };
  leafDesign = {
    ...leafDesign,
    placements: [
      newPlacement('sw-1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 20, face: 'front' }),
    ],
  };
  const marked = toggleCrossRack(
    leafDesign,
    [
      { placementId: 'sw-1', portRef: 'osfp/1' },
      { placementId: 'sw-1', portRef: 'osfp/2' },
      { placementId: 'sw-1', portRef: 'mgmt/1' },
    ],
    lib,
  );
  expect(marked.error).toBeUndefined();
  leafDesign = { ...leafDesign, crossRack: marked.crossRack };

  const designs: DesignLookup = (id) => (id === leafDesign.id ? leafDesign : undefined);
  const row = addRowAfter(newLayout('dc-1', 'Campus DC'));
  let layout = assignTiles(
    lib,
    designs,
    row.layout,
    [
      { rowId: row.id!, tile: 0 },
      { rowId: row.id!, tile: 1 },
    ],
    leafDesign.id,
  ).layout;
  const [r1, r2] = layout.assignments;
  expect(r1?.label).toBe('C01-Row1-01');
  expect(r2?.label).toBe('C01-Row1-02');

  const osfpPlan = planCrossCables(
    lib,
    designs,
    layout,
    [
      { assignmentId: r1!.id, placementId: 'sw-1', portRef: 'osfp/1' },
      { assignmentId: r1!.id, placementId: 'sw-1', portRef: 'osfp/2' },
    ],
    [
      { assignmentId: r2!.id, placementId: 'sw-1', portRef: 'osfp/1' },
      { assignmentId: r2!.id, placementId: 'sw-1', portRef: 'osfp/2' },
    ],
    'dac-800g',
  );
  expect(osfpPlan.error).toBeUndefined();
  layout = {
    ...layout,
    crossCables: osfpPlan.cables.map((c, idx) => ({ id: `xc-dac-${idx + 1}`, ...c })),
  };

  const mgmtPlan = planCrossCables(
    lib,
    designs,
    layout,
    [{ assignmentId: r1!.id, placementId: 'sw-1', portRef: 'mgmt/1' }],
    [{ assignmentId: r2!.id, placementId: 'sw-1', portRef: 'mgmt/1' }],
    'cat6a',
  );
  expect(mgmtPlan.error).toBeUndefined();
  layout = {
    ...layout,
    crossCables: [
      ...(layout.crossCables ?? []),
      ...mgmtPlan.cables.map((c, idx) => ({ id: `xc-cat6a-${idx + 1}`, ...c })),
    ],
  };

  const traced = traceTopology(lib, designs, layout, { assignmentId: r1!.id });
  const trace: TopoTrace = {
    id: 'trace-dual',
    name: `${r1!.label} → all`,
    layoutId: layout.id,
    a: { assignmentId: r1!.id },
    ...traced,
  };
  return { lib, leafDesign, designs, layout, trace, r1: r1!, r2: r2! };
}

describe('DC Layout Topo tracing bracket lanes & cable-count badges on dragged cross-column blocks', () => {
  it('routes cross-column cable types onto distinct vertical bracket lanes with non-overlapping count badges when stacked vertically', () => {
    const { lib, designs, layout, trace, r1, r2 } = buildDualCableCrossRackFixture();
    const base = traceDrawing(lib, designs, layout, trace, new Set());
    expect(base.edges).toHaveLength(2);
    expect(base.edges.every((e) => e.lane === undefined)).toBe(true);

    // Side-by-side before drag: separated S-elbow vertical turns and non-overlapping badges "2" and "1".
    const sideBySideSvg = renderToStaticMarkup(
      <TraceView lib={lib} designs={designs} layout={layout} trace={trace} initialCollapsed={new Set()} />,
    );
    const sidePolylines = parseRenderedPolylines(sideBySideSvg);
    const sideBadges = parseRenderedBadges(sideBySideSvg);
    expect(sidePolylines).toHaveLength(2);
    expect(sideBadges.map((b) => b.text).sort()).toEqual(['1', '2']);
    assertNoOverlappingVerticalSegments(sidePolylines);
    assertNoOverlappingBadges(sideBadges);

    // Drag C01-Row1-01 right by +50px (to x = 104, y = 24) and C01-Row1-02 underneath it (to x = 104, y = 135).
    const rack1 = base.racks.find((r) => r.assignmentId === r1.id)!;
    const rack2 = base.racks.find((r) => r.assignmentId === r2.id)!;
    expect(rack1).toMatchObject({ x: 54, y: 24 });
    expect(rack2).toMatchObject({ x: 452, y: 24 });

    const moved = moveBlocks(base, {
      [rack1.key]: { dx: 104 - rack1.x, dy: 24 - rack1.y },
      [rack2.key]: { dx: 104 - rack2.x, dy: 135 - rack2.y },
    });

    // Base drawing edges stay immutable so Reset layout restores cleanly.
    expect(base.edges.every((e) => !('lane' in e))).toBe(true);
    expect(moved.edges.map((e) => e.lane)).toEqual([0, 1]);

    const lines = layoutTraceLines(moved);
    expect(lines).toHaveLength(2);
    const trunkXs = lines.map((ln) => ln.pts[1]!.x);
    expect(trunkXs).toEqual([92, 82]);
    expect(Math.abs(trunkXs[0]! - trunkXs[1]!)).toBe(TRACE_GEOM.lane);

    // Neither 1-digit badge overlaps the other badge nor covers the adjacent lane's colored vertical trunk.
    for (let i = 0; i < lines.length; i++) {
      const b = lines[i]!.badge;
      for (let j = 0; j < lines.length; j++) {
        if (i === j) continue;
        const otherTrunkX = lines[j]!.pts[1]!.x;
        expect(b.rectX + b.width + 0.75 < otherTrunkX - 1.1 || b.rectX - 0.75 > otherTrunkX + 1.1).toBe(true);
      }
    }
    assertNoOverlappingBadges(
      lines.map((ln) => ({
        text: ln.badge.text,
        box: { x: ln.badge.rectX, y: ln.badge.rectY, width: ln.badge.width, height: ln.badge.height },
      })),
    );
  });

  it('keeps multi-hop staggered tier stacks (Spine / Leaf / ToR) free of trunk collisions, box crossings, and badge overlaps, and clamps multi-lane stacks inside viewBox', () => {
    const lib = new Library(BUILTIN_CATALOG, emptyProjectWithTestDevices());
    const mkSwitchDesign = (id: string, name: string, abbr: string): RackDesign => {
      const base: RackDesign = {
        ...newDesign(id, name, 'network-42ru-600'),
        abbr,
        placements: [
          newPlacement('sw-1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 20, face: 'front' }),
        ],
      };
      const marked = toggleCrossRack(
        base,
        [
          ...Array.from({ length: 24 }, (_, i) => ({ placementId: 'sw-1', portRef: `osfp/${i + 1}` })),
          { placementId: 'sw-1', portRef: 'mgmt/1' },
        ],
        lib,
      );
      return { ...base, crossRack: marked.crossRack };
    };

    const spineDesign = mkSwitchDesign('spine-rack', 'Spine Rack', 'SR');
    const leafDesign = mkSwitchDesign('leaf-rack', 'Leaf Rack', 'LR');
    const torDesign = mkSwitchDesign('tor-rack', 'ToR Rack', 'TR');
    const map: Record<string, RackDesign> = {
      [spineDesign.id]: spineDesign,
      [leafDesign.id]: leafDesign,
      [torDesign.id]: torDesign,
    };
    const designs: DesignLookup = (id) => map[id];

    const row = addRowAfter(newLayout('dc-tiers', 'Tiered DC'));
    let layout: DcLayout = row.layout;
    layout = assignTiles(lib, designs, layout, [{ rowId: row.id!, tile: 0 }], spineDesign.id).layout;
    layout = assignTiles(lib, designs, layout, [{ rowId: row.id!, tile: 1 }], leafDesign.id).layout;
    layout = assignTiles(lib, designs, layout, [{ rowId: row.id!, tile: 2 }], torDesign.id).layout;
    const [sp, lf, tr] = layout.assignments;

    const addCross = (
      fromRack: string,
      fromPorts: string[],
      toRack: string,
      toPorts: string[],
      mediaId: string,
      prefix: string,
    ) => {
      const plan = planCrossCables(
        lib,
        designs,
        layout,
        fromPorts.map((portRef) => ({ assignmentId: fromRack, placementId: 'sw-1', portRef })),
        toPorts.map((portRef) => ({ assignmentId: toRack, placementId: 'sw-1', portRef })),
        mediaId,
      );
      expect(plan.error).toBeUndefined();
      layout = {
        ...layout,
        crossCables: [
          ...(layout.crossCables ?? []),
          ...plan.cables.map((c, idx) => ({ id: `${prefix}-${idx + 1}`, ...c })),
        ],
      };
    };

    // Spine <-> Leaf: 16x 800G OSFP DAC ("16", 2-digit badge) + 2x 800G OSFP AOC ("2") + 1x Cat6A ("1")
    const spLfOsfp = Array.from({ length: 16 }, (_, i) => `osfp/${i + 1}`);
    addCross(sp!.id, spLfOsfp, lf!.id, spLfOsfp, 'dac-800g', 'sp-lf-dac');
    addCross(sp!.id, ['osfp/17', 'osfp/18'], lf!.id, ['osfp/17', 'osfp/18'], 'aoc-800g', 'sp-lf-aoc');
    addCross(sp!.id, ['mgmt/1'], lf!.id, ['mgmt/1'], 'cat6a', 'sp-lf-mgmt');
    // Leaf <-> ToR: 4x 800G OSFP DAC ("4") + 2x 800G OSFP AOC ("2")
    addCross(lf!.id, ['osfp/19', 'osfp/20', 'osfp/21', 'osfp/22'], tr!.id, ['osfp/1', 'osfp/2', 'osfp/3', 'osfp/4'], 'dac-800g', 'lf-tr-dac');
    addCross(lf!.id, ['osfp/23', 'osfp/24'], tr!.id, ['osfp/5', 'osfp/6'], 'aoc-800g', 'lf-tr-aoc');
    // Direct Spine <-> ToR link: 2x 800G OSFP AOC ("2") spanning past the middle Leaf block
    addCross(sp!.id, ['osfp/19', 'osfp/20'], tr!.id, ['osfp/7', 'osfp/8'], 'aoc-800g', 'sp-tr-aoc');

    const traced = traceTopology(lib, designs, layout, { assignmentId: sp!.id });
    const trace: TopoTrace = {
      id: 'trace-tiers',
      name: `${sp!.label} → all`,
      layoutId: layout.id,
      a: { assignmentId: sp!.id },
      ...traced,
    };

    const base = traceDrawing(lib, designs, layout, trace, new Set());
    const spRack = base.racks.find((r) => r.assignmentId === sp!.id)!;
    const lfRack = base.racks.find((r) => r.assignmentId === lf!.id)!;
    const trRack = base.racks.find((r) => r.assignmentId === tr!.id)!;

    // 1. Staggered horizontal overlap (`x = 150`, middle Leaf further left at `x = 130`, ToR at `x = 158`):
    const staggered = moveBlocks(base, {
      [spRack.key]: { dx: 150 - spRack.x, dy: 24 - spRack.y },
      [lfRack.key]: { dx: 130 - lfRack.x, dy: 135 - lfRack.y },
      [trRack.key]: { dx: 158 - trRack.x, dy: 246 - trRack.y },
    });
    const staggeredLines = layoutTraceLines(staggered);
    expect(staggeredLines).toHaveLength(6);

    // Every bracket trunk sits strictly left of ALL three rack frames (never slicing through the x=130 Leaf rack).
    const minRackLeft = Math.min(...staggered.racks.map((r) => r.x));
    expect(minRackLeft).toBe(130);
    for (const ln of staggeredLines) {
      const trunkX = ln.pts[1]!.x;
      expect(trunkX).toBeLessThanOrEqual(minRackLeft - 12);
      expect(ln.badge.rectX - 0.75).toBeGreaterThanOrEqual(TRACE_BOX_MIN_XY);
    }
    assertNoOverlappingVerticalSegments(
      staggeredLines.map((ln) => ({
        stroke: ln.e.mediaId,
        pts: ln.pts.map((p) => [p.x, p.y] as [number, number]),
      })),
    );
    assertNoOverlappingBadges(
      staggeredLines.map((ln) => ({
        text: ln.badge.text,
        box: { x: ln.badge.rectX, y: ln.badge.rectY, width: ln.badge.width, height: ln.badge.height },
      })),
    );

    // 2. Dragged hard left (`dx = -900`): left-boundary clamp reserves all 6 dynamic bracket lanes + badge clearances (`>= 4`).
    const atLeftStop = moveBlocks(base, {
      [spRack.key]: { dx: -900, dy: 24 - spRack.y },
      [lfRack.key]: { dx: -900, dy: 135 - lfRack.y },
      [trRack.key]: { dx: -900, dy: 246 - trRack.y },
    });
    const wallHeader = layoutTraceHeader(lib, atLeftStop, traceDisplayName(lib, designs, layout, trace));
    const wallLines = layoutTraceLines(atLeftStop);
    for (const ln of wallLines) {
      const trunkX = ln.pts[1]!.x;
      expect(trunkX - 2.5).toBeGreaterThanOrEqual(TRACE_BOX_MIN_XY);
      expect(ln.badge.rectX - 0.75).toBeGreaterThanOrEqual(TRACE_BOX_MIN_XY);
      expect(ln.badge.rectX + ln.badge.width).toBeLessThanOrEqual(wallHeader.svgWidth);
    }
    assertNoOverlappingVerticalSegments(
      wallLines.map((ln) => ({
        stroke: ln.e.mediaId,
        pts: ln.pts.map((p) => [p.x, p.y] as [number, number]),
      })),
    );
    assertNoOverlappingBadges(
      wallLines.map((ln) => ({
        text: ln.badge.text,
        box: { x: ln.badge.rectX, y: ln.badge.rectY, width: ln.badge.width, height: ln.badge.height },
      })),
    );
  });

  it('updates bracket lanes and badges live during pointer drag in LayoutModule, exports clean SVG, and restores on Reset layout', async () => {
    const { doc, container } = installFakeDom();
    const restoreExport = patchExportSvgSupport();
    const [{ createRoot }, { useAppStore }, { useTraces }, { LayoutModule }] = await Promise.all([
      import('react-dom/client'),
      import('../../state/store'),
      import('../../state/traces'),
      import('../../features/layout/layout-module'),
    ]);

    const prevApp = useAppStore.getState();
    const { leafDesign, layout, trace } = buildDualCableCrossRackFixture();
    const exportedBlobs: Blob[] = [];
    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      if (obj instanceof Blob) exportedBlobs.push(obj);
      return 'blob:trace-drag-export';
    });
    const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    const root = createRoot(container as unknown as Element);
    cleanupFn = () => {
      act(() => {
        root.unmount();
      });
      createUrlSpy.mockRestore();
      revokeUrlSpy.mockRestore();
      restoreExport();
      useTraces.getState().clear();
      useAppStore.setState({
        project: prevApp.project,
        selected: prevApp.selected,
        file: prevApp.file,
        savedProject: prevApp.savedProject,
        past: prevApp.past,
        future: prevApp.future,
      });
    };

    useTraces.getState().clear();
    useAppStore.getState().setProject({
      ...emptyProjectWithTestDevices(),
      rackDesigns: [leafDesign],
      layouts: [layout],
    });
    useAppStore.getState().setTab('layout');
    useAppStore.getState().select('layout', layout.id);

    act(() => {
      root.render(<LayoutModule />);
    });

    const clickBtn = (label: string) => {
      const btn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === label)[0];
      expect(btn, `Expected button "${label}"`).toBeDefined();
      expect(btn!.disabled).toBe(false);
      btn!.click();
    };

    act(() => {
      const coloItem = container.queryAll(
        (el) => el.classList.contains('sidebar-subitem') && el.textContent.includes('C01'),
      )[0];
      if (coloItem) coloItem.click();
    });
    act(() => {
      clickBtn('Tracing');
    });
    act(() => {
      useTraces.getState().add(trace);
    });

    // Step zoom to 100% so 1 client px === 1 SVG unit.
    const getZoomLabel = () =>
      container.queryAll((el) => el.tagName === 'BUTTON' && el.classList.contains('zoom-level'))[0]?.textContent.trim();
    while (getZoomLabel() !== '100%') {
      act(() => {
        clickBtn('+');
      });
    }
    expect(getZoomLabel()).toBe('100%');

    const findRackHeader = (snippet: string) =>
      container.queryAll(
        (el) =>
          el.tagName === 'g' &&
          el.style.cursor === 'pointer' &&
          el.textContent.includes(snippet),
      )[0]!;

    // 1. Drag C01-Row1-01 right by +50px (54 -> 104).
    const hdr1 = findRackHeader('Leaf Rack · C01-Row1-01');
    act(() => {
      hdr1.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 80, clientY: 80 });
      doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 1, clientX: 130, clientY: 80 });
      doc.defaultView.dispatch('pointerup', { button: 0, pointerId: 1, clientX: 130, clientY: 80 });
    });

    // 2. Begin dragging C01-Row1-02 left by -348px and down by +111px (452,24 -> 104,135) — verify MID-DRAG live preview!
    const hdr2 = findRackHeader('Leaf Rack · C01-Row1-02');
    act(() => {
      hdr2.dispatch('pointerdown', { button: 0, pointerId: 2, clientX: 480, clientY: 80 });
      doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 2, clientX: 132, clientY: 191 });
    });

    const readLiveCanvasLinesAndBadges = () => {
      const traceSvg = container.queryAll((el) => el.tagName === 'svg' && el.textContent.includes('Leaf Rack · C01-Row1-01'))[0]!;
      const polylines = traceSvg
        .queryAll((el) => el.tagName === 'polyline' && (el.getAttribute('stroke') ?? '').startsWith('var(--lay-trace'))
        .map((el) => ({
          stroke: el.getAttribute('stroke')!,
          pts: (el.getAttribute('points') ?? '')
            .trim()
            .split(/\s+/)
            .map((pair) => pair.split(',').map(Number) as [number, number]),
        }));
      const badges = traceSvg
        .queryAll((el) => el.tagName === 'rect' && el.getAttribute('height') === '14' && el.getAttribute('rx') === '7')
        .map((rectEl) => ({
          text: rectEl.parentElement?.querySelector('text')?.textContent ?? '',
          box: {
            x: Number(rectEl.getAttribute('x')),
            y: Number(rectEl.getAttribute('y')),
            width: Number(rectEl.getAttribute('width')),
            height: 14,
          },
        }));
      return { polylines, badges };
    };

    const midDrag = readLiveCanvasLinesAndBadges();
    expect(midDrag.polylines).toHaveLength(2);
    expect(midDrag.polylines.map((p) => p.pts[1]![0])).toEqual([92, 82]);
    assertNoOverlappingVerticalSegments(midDrag.polylines);
    assertNoOverlappingBadges(midDrag.badges);

    // 3. Release pointerup to commit offset -> verify committed SVG & Export SVG.
    act(() => {
      doc.defaultView.dispatch('pointerup', { button: 0, pointerId: 2, clientX: 132, clientY: 191 });
    });

    const committed = readLiveCanvasLinesAndBadges();
    expect(committed.polylines.map((p) => p.pts[1]![0])).toEqual([92, 82]);
    assertNoOverlappingVerticalSegments(committed.polylines);
    assertNoOverlappingBadges(committed.badges);

    act(() => {
      clickBtn('Export SVG');
    });
    expect(exportedBlobs).toHaveLength(1);
    const exportedXml = await exportedBlobs[0]!.text();
    const exportedBadges = parseRenderedBadges(exportedXml);
    expect(exportedBadges.map((b) => b.text).sort()).toEqual(['1', '2']);
    assertNoOverlappingBadges(exportedBadges);

    // 4. Click ↺ Reset layout -> blocks and S-elbow lines return to initial side-by-side layout and button disables.
    act(() => {
      clickBtn('↺ Reset layout');
    });
    const resetBtn = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === '↺ Reset layout')[0]!;
    expect(resetBtn.disabled).toBe(true);
    const afterReset = readLiveCanvasLinesAndBadges();
    expect(afterReset.polylines.map((p) => p.pts[1]![0]).sort((a, b) => a - b)).toEqual([358.5, 367.5]);
    assertNoOverlappingBadges(afterReset.badges);
  });
});
