import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG } from '../catalog';
import { formatPortRef } from '../domain/device/ports';
import { assignTiles } from '../domain/layout/assign';
import { newLayout } from '../domain/layout/factory';
import { addRowAfter } from '../domain/layout/insert';
import type { DesignLookup } from '../domain/layout/tiles';
import {
  defaultCollapsed,
  estimateTraceTextWidth,
  layoutTraceHeader,
  rackPortLayout,
  TRACE_GEOM,
  traceDisplayName,
  traceDrawing,
  traceTopology,
  type TopoTrace,
} from '../domain/layout/topo-trace';
import type { DcLayout } from '../domain/layout/types';
import { Library } from '../domain/library/library';
import { TraceView } from '../features/layout/trace-view';
import { loadExampleProject } from '../test/examples';

function assertHeaderInsideViewBox(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
  trace: TopoTrace,
  collapsed?: Set<string>,
) {
  const activeCollapsed = collapsed ?? defaultCollapsed(lib, designs, layout, trace);
  const d = traceDrawing(lib, designs, layout, trace, activeCollapsed);
  const header = layoutTraceHeader(lib, d, traceDisplayName(lib, designs, layout, trace));
  const svg = renderToStaticMarkup(
    <TraceView lib={lib} designs={designs} layout={layout} trace={trace} initialCollapsed={activeCollapsed} />,
  );
  const widthAttr = Number(/<svg\b[^>]*\bwidth="(\d+(?:\.\d+)?)"/.exec(svg)?.[1] ?? NaN);
  const vbMatch = /viewBox="(-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?) (\d+(?:\.\d+)?) (\d+(?:\.\d+)?)"/.exec(svg);
  expect(vbMatch).toBeTruthy();
  const [, x, y, w, h] = vbMatch!.map(Number);

  expect(widthAttr).toBe(header.svgWidth);
  expect(x).toBe(0);
  expect(y).toBe(-header.titleHeight);
  expect(w).toBe(header.svgWidth);
  expect(h).toBe(header.svgHeight);
  expect(svg).toContain(header.summaryText);
  expect(TRACE_GEOM.margin + estimateTraceTextWidth(header.summaryText, 14, true) + TRACE_GEOM.margin).toBeLessThanOrEqual(w!);

  const decodeXml = (s: string) =>
    s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#x27;/g, "'");
  const boxGroups = [
    ...svg.matchAll(
      /<g\b[^>]*>(?:<title>[^<]*<\/title>)?<rect\b([^>]*?)(?:\/>|><\/rect>)((?:<text\b[\s\S]*?<\/text>)+)<\/g>/g,
    ),
  ];
  expect(boxGroups.length).toBeGreaterThan(0);
  for (const m of boxGroups) {
    const rectAttrs = m[1]!;
    const rectX = Number(/\bx="(-?\d+(?:\.\d+)?)"/.exec(rectAttrs)?.[1] ?? NaN);
    const rectW = Number(/\bwidth="(\d+(?:\.\d+)?)"/.exec(rectAttrs)?.[1] ?? NaN);
    const rectH = Number(/\bheight="(\d+(?:\.\d+)?)"/.exec(rectAttrs)?.[1] ?? NaN);
    if (rectH < TRACE_GEOM.rackHead) continue;
    for (const tm of m[2]!.matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/g)) {
      const textAttrs = tm[1]!;
      const textX = Number(/\bx="(-?\d+(?:\.\d+)?)"/.exec(textAttrs)?.[1] ?? NaN);
      const bold = Number(/\bfont-weight="(\d+)"/.exec(textAttrs)?.[1] ?? '400') >= 600;
      const visible = decodeXml(tm[2]!.replace(/<title>[\s\S]*?<\/title>/g, '').replace(/<[^>]+>/g, ''));
      expect(textX + estimateTraceTextWidth(visible, 12, bold), `Label "${visible}" overflows rectW=${rectW}`).toBeLessThanOrEqual(
        rectX + rectW,
      );
    }
  }
}

describe('Topo trace on shipped example multi-device racks', () => {
  it('preserves collapsed and expanded cable/port counts and unclipped SVG bounds on example racks', async () => {
    const project = await loadExampleProject();
    const lib = new Library(
      BUILTIN_CATALOG,
      project,
      project.hiddenBuiltins,
      project.builtinProperties,
      project.builtinProfiles,
    );
    const map = new Map(project.rackDesigns.map((d) => [d.id, d]));
    const designs: DesignLookup = (id) => map.get(id);

    const row1 = addRowAfter(newLayout('l-shipped', 'Hall'));
    const row2 = addRowAfter(row1.layout, row1.id);
    let layout = assignTiles(lib, designs, row2.layout, [{ rowId: row1.id, tile: 0 }], 'nvl72-800g-compute-rack').layout;
    layout = assignTiles(lib, designs, layout, [{ rowId: row2.id, tile: 0 }], 't0-leaf-rack-8x64x800g').layout;
    const [gpuRack, t0Rack] = layout.assignments;

    const gpuRes = traceTopology(lib, designs, layout, { assignmentId: gpuRack!.id });
    expect(gpuRes.links).toHaveLength(90);
    const gpuTrace: TopoTrace = {
      id: 't-gpu',
      name: `${gpuRack!.label} → all`,
      layoutId: layout.id,
      a: { assignmentId: gpuRack!.id },
      ...gpuRes,
    };
    expect(renderToStaticMarkup(<TraceView lib={lib} designs={designs} layout={layout} trace={gpuTrace} />)).toContain(
      `${gpuRack!.label} → all · 33 devices · 90 cables · 90 ports`,
    );
    assertHeaderInsideViewBox(lib, designs, layout, { ...gpuTrace });
    assertHeaderInsideViewBox(lib, designs, layout, { ...gpuTrace }, new Set());

    const t0Design = designs(t0Rack!.designId)!;
    const allT0Ports = rackPortLayout(lib, t0Design).flatMap((dev) =>
      dev.faces.flatMap((f) =>
        f.groups.flatMap((g) =>
          Array.from({ length: g.count }, (_, i) => ({
            placementId: dev.placement.id,
            portRef: formatPortRef({ groupId: g.id, index: i + 1 }),
          })),
        ),
      ),
    );
    const t0Res = traceTopology(lib, designs, layout, { assignmentId: t0Rack!.id, ports: allT0Ports });
    expect(t0Res.links).toHaveLength(41);
    const t0Trace: TopoTrace = {
      id: 't-t0',
      name: `${t0Rack!.label} → all`,
      layoutId: layout.id,
      a: { assignmentId: t0Rack!.id },
      ...t0Res,
    };
    expect(renderToStaticMarkup(<TraceView lib={lib} designs={designs} layout={layout} trace={t0Trace} />)).toContain(
      `${t0Rack!.label} → all · 12 devices · 41 cables · 41 ports`,
    );
    assertHeaderInsideViewBox(lib, designs, layout, t0Trace);
    assertHeaderInsideViewBox(lib, designs, layout, t0Trace, new Set());
  });
});
