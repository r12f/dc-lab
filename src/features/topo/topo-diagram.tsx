import { memo, useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type Ref } from 'react';
import { paint, LAYOUT_PAINT } from '../../theme/paint';
import { M, type DiagramView, type GroupBox, type LinkLine, type PortGrid, type SetBox, type TopoDiagram } from '../../domain/topo/diagram';
import { ruleDetail, ruleText } from '../../domain/topo/rule';
import type { VirtualTopo } from '../../domain/topo/virtual';
import type { TopoSelection } from './topo-inspector';

interface Props {
  topo: VirtualTopo;
  diagram: TopoDiagram;
  /** Saved view the diagram was laid out with (moved and collapsed boxes). */
  view: DiagramView;
  /** A box was moved (on release) or folded. */
  onView(view: DiagramView): void;
  /** The block or link shown in the sidebar panel. */
  selection?: TopoSelection;
  /**
   * A box or a link (its lines or rule) was clicked; a click on the selected one again, on the empty drawing or
   * Escape clears the selection.
   */
  onSelect(sel: TopoSelection | undefined): void;
  ref?: Ref<SVGSVGElement>;
}

/** Distance (px) from the pane edge at which a drag scrolls the pane. */
const EDGE = 32;
/** Viewport pointer movement threshold (px) before a header press becomes a box drag, so small click jitter only selects. */
export const DRAG_START_PX = 4;

const linkColor = (i: number) => LAYOUT_PAINT.traces[i % LAYOUT_PAINT.traces.length];
const lineSegment = (p: LinkLine) =>
  p.arcY !== undefined
    ? `M ${p.from[0]} ${p.from[1]} C ${p.from[0]} ${p.arcY} ${p.to[0]} ${p.arcY} ${p.to[0]} ${p.to[1]}`
    : `M ${p.from[0]} ${p.from[1]} L ${p.to[0]} ${p.to[1]}`;

function escapeXml(s: string): string {
  return s.indexOf('&') === -1 && s.indexOf('<') === -1 && s.indexOf('>') === -1 && s.indexOf('"') === -1
    ? s
    : s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function buildGridCellsMarkup(q: PortGrid, left: number, cy: number, cell: number, stroke: string): string {
  const parts = new Array<string>(q.cells.length);
  const sz = cell - 1;
  const escStroke = escapeXml(stroke);
  for (let i = 0; i < q.cells.length; i++) {
    const c = q.cells[i];
    const fill = escapeXml(c.link !== undefined ? linkColor(c.link) : c.otherUsed ? paint.inkMuted : paint.paper);
    const hasStroke = Boolean(c.pool || c.other);
    const detail = c.pool
      ? `${c.pool}${c.link === undefined ? ' · free' : ''}`
      : c.other
        ? `${c.other} (other edge${c.otherUsed ? '' : ', free'})`
        : 'not in a pool';
    const title = escapeXml(`${c.port} · ${detail}`);
    parts[i] =
      `<rect x="${left + c.col * cell}" y="${cy + c.row * cell}" width="${sz}" height="${sz}" fill="${fill}"` +
      (c.otherUsed ? ' fill-opacity="0.55"' : '') +
      (hasStroke ? ` stroke="${escStroke}" stroke-width="0.5"` : '') +
      (c.other && !c.pool ? ' stroke-opacity="0.35"' : '') +
      `><title>${title}</title></rect>`;
  }
  return parts.join('');
}

/**
 * Virtual topology diagram as a slice: group boxes split by partition with their port grids, device-to-device
 * lines per link spec, and each spec's rule beside its tier gap.
 */
export function TopoDiagramView({ topo, diagram, view, onView, selection, onSelect, ref }: Props) {
  const svgEl = useRef<SVGSVGElement | null>(null);
  // The box being dragged and how far (drawing units); committed to the view on release.
  const [drag, setDrag] = useState<{ group: string; dx: number; dy: number }>();
  // A drag ends with a click on the box: that click neither selects nor clears.
  const dragged = useRef(false);
  const dragCleanup = useRef<(() => void) | undefined>(undefined);
  const clearDraggedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const latestRef = useRef({ diagram, view, onView, selection, onSelect });
  latestRef.current = { diagram, view, onView, selection, onSelect };

  useEffect(
    () => () => {
      dragCleanup.current?.();
      if (clearDraggedTimer.current !== undefined) {
        clearTimeout(clearDraggedTimer.current);
        clearDraggedTimer.current = undefined;
      }
    },
    [],
  );

  useEffect(() => {
    if (!selection) return;
    const key = (e: KeyboardEvent) => {
      const typing = (e.target as Element | null)?.closest?.('input, textarea, select');
      if (e.key === 'Escape' && !typing) onSelect(undefined);
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [selection, onSelect]);

  const setRef = (el: SVGSVGElement | null) => {
    svgEl.current = el;
    if (typeof ref === 'function') ref(el);
    else if (ref) (ref as { current: SVGSVGElement | null }).current = el;
  };

  /** Drawing coordinates of a pointer (CSS zoom-safe via the screen CTM). */
  const toSvg = useCallback((e: { clientX: number; clientY: number }) => {
    const m = svgEl.current?.getScreenCTM();
    if (!m) return { x: e.clientX, y: e.clientY };
    if (typeof DOMPoint === 'function') {
      const pt = new DOMPoint(e.clientX, e.clientY).matrixTransform(m.inverse());
      return { x: pt.x, y: pt.y };
    }
    const inv = m.inverse();
    return {
      x: e.clientX * inv.a + e.clientY * inv.c + inv.e,
      y: e.clientX * inv.b + e.clientY * inv.d + inv.f,
    };
  }, []);

  const handleToggle = useCallback((group: string) => {
    const { view: curView, onView: emitView } = latestRef.current;
    const c = new Set(curView.collapsed ?? []);
    if (c.has(group)) c.delete(group); else c.add(group);
    emitView({ ...curView, collapsed: [...c] });
  }, []);

  /** Press on a box header: dragging moves the box; a click without a drag selects it (the ▾ button folds). */
  const handleHeaderDown = useCallback((groupName: string, ev: ReactPointerEvent<SVGRectElement>) => {
    if (ev.button !== 0) return;
    ev.preventDefault();
    dragCleanup.current?.();
    if (clearDraggedTimer.current !== undefined) {
      clearTimeout(clearDraggedTimer.current);
      clearDraggedTimer.current = undefined;
    }
    dragged.current = false;
    const headerEl = ev.currentTarget;
    const pointerId = ev.pointerId;
    try {
      headerEl.setPointerCapture?.(pointerId);
    } catch {
      // Synthetic pointer events in tests may not have an active pointerId.
    }
    const clientX0 = ev.clientX;
    const clientY0 = ev.clientY;
    const start = toSvg(ev);
    const { diagram: curDiagram, view: curView } = latestRef.current;
    const box = curDiagram.boxes.find((b) => b.group.name === groupName);
    const from =
      curView.offsets && Object.hasOwn(curView.offsets, groupName) ? curView.offsets[groupName] : { dx: 0, dy: 0 };
    const clampDelta = (rawDx: number, rawDy: number) => ({
      dx: box ? Math.max(4 - box.x, rawDx) : rawDx,
      dy: box ? Math.max(4 - box.y, rawDy) : rawDy,
    });
    let moved = false;
    let last = { dx: 0, dy: 0 };
    const pane = svgEl.current?.closest('.canvas-scroll');
    const releaseCapture = () => {
      try {
        if (headerEl.hasPointerCapture?.(pointerId)) {
          headerEl.releasePointerCapture(pointerId);
        }
      } catch {
        // Synthetic pointer events in tests may not have an active pointerId.
      }
    };
    const detach = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      if (dragCleanup.current === abortDrag) dragCleanup.current = undefined;
    };
    const abortDrag = () => {
      detach();
      releaseCapture();
    };
    const move = (e: PointerEvent) => {
      if (!moved) {
        if (Math.hypot(e.clientX - clientX0, e.clientY - clientY0) <= DRAG_START_PX) return;
        moved = true;
      }
      // Near the pane's bottom / right edge, scroll it along so the box stays in view.
      if (pane) {
        const r = pane.getBoundingClientRect();
        if (e.clientY > r.bottom - EDGE) pane.scrollTop += EDGE / 2;
        if (e.clientX > r.right - EDGE) pane.scrollLeft += EDGE / 2;
      }
      const p = toSvg(e);
      last = clampDelta(p.x - start.x, p.y - start.y);
      setDrag({ group: groupName, ...last });
    };
    const cancel = () => {
      abortDrag();
      dragged.current = false;
      if (moved) setDrag(undefined);
    };
    const up = () => {
      detach();
      if (!moved) return;
      setDrag(undefined);
      dragged.current = true;
      // Suppress the synthetic click dispatched immediately after pointerup on the dragged box.
      clearDraggedTimer.current = setTimeout(() => {
        dragged.current = false;
        clearDraggedTimer.current = undefined;
      }, 0);
      const nextDx = Math.round(from.dx + last.dx);
      const nextDy = Math.round(from.dy + last.dy);
      if (nextDx === from.dx && nextDy === from.dy) return;
      const { view: vNow, onView: emitView } = latestRef.current;
      const nextOffsets = { ...vNow.offsets };
      if (nextDx === 0 && nextDy === 0) {
        delete nextOffsets[groupName];
      } else {
        nextOffsets[groupName] = { dx: nextDx, dy: nextDy };
      }
      const { offsets: _prevOffsets, ...restView } = vNow;
      void _prevOffsets;
      emitView(Object.keys(nextOffsets).length > 0 ? { ...restView, offsets: nextOffsets } : restView);
    };
    dragCleanup.current = abortDrag;
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
  }, [toSvg]);

  const handlePickGroup = useCallback((name: string) => {
    if (dragged.current) {
      dragged.current = false;
      return;
    }
    const { selection: curSel, onSelect: emitSelect } = latestRef.current;
    emitSelect(curSel?.kind === 'group' && curSel.name === name ? undefined : { kind: 'group', name });
  }, []);

  // While dragging, the drawing grows with the box (right / down), so it is never clipped mid-drag.
  const moving = drag && diagram.boxes.find((b) => b.group.name === drag.group);
  const width = Math.max(diagram.width, moving ? moving.x + drag.dx + moving.w + M.pad : 0);
  const height = Math.max(diagram.height, moving ? moving.y + drag.dy + moving.h + M.pad : 0);
  // The selected link spec (by its place in the file): its lines stand out, the others go faint and neutral.
  const selLink = selection?.kind === 'link' ? selection.index : undefined;
  const isSel = (link: number) => selLink !== undefined && topo.links[link]?.index === selLink;
  const pickLink = (link: number) => (e: { stopPropagation(): void }) => {
    e.stopPropagation();
    const l = topo.links[link];
    if (l) onSelect(isSel(link) ? undefined : { kind: 'link', index: l.index });
  };

  // Batch segments per link (for hit targets) and per (link, bundle) (for visible strokes) to avoid hundreds of VDOM nodes.
  const hitPaths = new Map<number, string[]>();
  const strokePaths = new Map<number, { normal: string[]; bundle: string[] }>();
  for (const p of diagram.lines) {
    const seg = lineSegment(p);
    let hp = hitPaths.get(p.link);
    if (!hp) { hp = []; hitPaths.set(p.link, hp); }
    hp.push(seg);
    let sp = strokePaths.get(p.link);
    if (!sp) { sp = { normal: [], bundle: [] }; strokePaths.set(p.link, sp); }
    if (p.bundle) sp.bundle.push(seg);
    else sp.normal.push(seg);
  }

  return (
    <svg
      ref={setRef}
      viewBox={`0 0 ${width} ${height}`}
      width={width}
      className="drawing"
      fontSize={12}
      onPointerDownCapture={() => {
        dragged.current = false;
      }}
    >
      <rect
        x={0}
        y={0}
        width={width}
        height={height}
        fill={paint.paper}
        onClick={() => {
          if (dragged.current) {
            dragged.current = false;
            return;
          }
          onSelect(undefined);
        }}
      />
      {/* Click targets of the lines (a wider invisible stroke) sit under the boxes: inside a box, the box gets the click. */}
      <g style={{ cursor: 'pointer' }}>
        {[...hitPaths.entries()].map(([link, segs]) => (
          <path key={link} d={segs.join(' ')} fill="none" stroke="transparent" strokeWidth={8} onClick={pickLink(link)} />
        ))}
      </g>
      {diagram.boxes.map((b, i) => (
        <Group
          key={b.group.name}
          b={b}
          i={i}
          shift={drag?.group === b.group.name ? drag : undefined}
          selected={selection?.kind === 'group' && selection.name === b.group.name}
          onHeaderDown={handleHeaderDown}
          onToggle={handleToggle}
          onSelect={handlePickGroup}
        />
      ))}
      <g pointerEvents="none">
        {[...strokePaths.entries()].flatMap(([link, { normal, bundle }]) => {
          const sel = isSel(link);
          const stroke = selLink !== undefined && !sel ? paint.inkMuted : linkColor(link);
          const out = [];
          if (normal.length) {
            out.push(
              <path
                key={`${link}:n`}
                d={normal.join(' ')}
                fill="none"
                stroke={stroke}
                strokeWidth={sel ? 2.4 : 0.9}
                opacity={drag ? 0.25 : sel ? 1 : selLink !== undefined ? 0.12 : 0.7}
              />,
            );
          }
          if (bundle.length) {
            out.push(
              <path
                key={`${link}:b`}
                d={bundle.join(' ')}
                fill="none"
                stroke={stroke}
                strokeWidth={sel ? 5 : 3}
                opacity={drag ? 0.25 : sel ? 1 : selLink !== undefined ? 0.12 : 0.85}
              />,
            );
          }
          return out;
        })}
      </g>
      {diagram.rules.map((p) => {
        const l = topo.links[p.link];
        const sel = isSel(p.link);
        return (
          <g key={p.link} style={{ cursor: 'pointer' }} onClick={pickLink(p.link)}>
            {ruleText(l).map((r, k) => (
              <text key={k} x={p.x} y={p.y - 4 + k * 16} textAnchor="end" fontWeight={k === 0 || sel ? 700 : 400} fill={linkColor(p.link)}
                textDecoration={sel && k === 0 ? 'underline' : undefined} stroke={paint.paper} strokeWidth={4} paintOrder="stroke">{r}</text>
            ))}
            <title>{ruleDetail(l)}</title>
          </g>
        );
      })}
    </svg>
  );
}

interface GroupProps {
  b: GroupBox;
  i: number;
  /** Live drag offset (the box's lines follow on release). */
  shift?: { dx: number; dy: number };
  /** Shown in the sidebar panel: outlined. */
  selected: boolean;
  onHeaderDown(groupName: string, e: ReactPointerEvent<SVGRectElement>): void;
  onToggle(groupName: string): void;
  onSelect(groupName: string): void;
}

/**
 * A group box: header (drag to move, ▾ / ▸ to collapse or expand; title, device type, split), port grids and sets.
 * A click anywhere on it selects it.
 */
const Group = memo(function Group({ b, i, shift, selected, onHeaderDown, onToggle, onSelect }: GroupProps) {
  const s = LAYOUT_PAINT.itRack(i);
  const g = b.group;
  return (
    <g transform={`translate(${b.x + (shift?.dx ?? 0)},${b.y + (shift?.dy ?? 0)})`} opacity={shift ? 0.85 : 1}
      onClick={(e) => { e.stopPropagation(); onSelect(g.name); }}>
      <rect width={b.w} height={b.h} rx={8} fill={s.fill} stroke={s.stroke} strokeWidth={1.5} />
      <rect width={b.w} height={b.head} rx={8} fill="transparent" style={{ cursor: shift ? 'grabbing' : 'grab' }} onPointerDown={(e) => onHeaderDown(g.name, e)}>
        <title>Drag to move</title>
      </rect>
      <g style={{ cursor: 'pointer' }} onClick={(e) => { e.stopPropagation(); onToggle(g.name); }} onPointerDown={(e) => e.stopPropagation()}>
        <rect x={6} y={6} width={18} height={18} rx={3} fill="transparent" />
        <text x={15} y={20} textAnchor="middle" fontSize={12} fill={s.text} pointerEvents="none">{b.collapsed ? '▸' : '▾'}</text>
        <title>{b.collapsed ? 'Expand' : 'Collapse'}</title>
      </g>
      <text x={28} y={20} fontSize={14} fontWeight={700} fill={s.text} pointerEvents="none">{`${g.name} · ${g.count.toLocaleString('en-US')} ${g.role}`}</text>
      {b.device && (
        <text x={28} y={36} fontWeight={600} fill={s.text} pointerEvents="none">{b.device}</text>
      )}
      <text x={28} y={b.device ? 36 + M.headLine : 36} fill={s.text} opacity={0.85} pointerEvents="none">{`by ${b.caption}`}</text>
      {b.grids.map((q) => <Grid key={q.side} q={q} stroke={s.stroke} text={s.text} />)}
      {!b.collapsed && <Level s={b.body} stroke={s.stroke} text={s.text} />}
      {selected && <rect x={-3} y={-3} width={b.w + 6} height={b.h + 6} rx={10} fill="none" stroke={paint.selection} strokeWidth={3} pointerEvents="none" />}
    </g>
  );
});

/**
 * Port grid of one device: every port a cell (column = port number, row = lane). Ports of this edge's pools are
 * outlined, and filled in the color of the link spec using them; ports the other edge's pools use are grey.
 */
const Grid = memo(function Grid({ q, stroke, text }: { q: PortGrid; stroke: string; text: string }) {
  const { cell, head, left } = M.grid;
  const top = q.side === 'top';
  const summary = q.pools.map((p) => `${p.name} ${p.used}/${p.ports} used${p.slots > 1 ? ` · ${p.slots} slots` : ''}`).join('   ');
  // Top: summary, column numbers, cells. Bottom: cells, column numbers, summary.
  const cy = top ? head : 0;
  const numY = top ? head - 3 : q.rows.length * cell + 8;
  const sumY = top ? 9 : q.rows.length * cell + 20;
  const ticks = q.cols.map((c, i) => ({ c, i })).filter(({ i }) => i === 0 || (i + 1) % 8 === 0 || i === q.cols.length - 1);
  return (
    <g transform={`translate(${q.x},${q.y})`}>
      <text x={q.w / 2} y={sumY} textAnchor="middle" fontSize={11} fill={text}>{`${top ? '▲' : '▼'} ${summary}`}</text>
      {ticks.map(({ c, i }) => (
        <text key={c} x={left + i * cell + cell / 2} y={numY} textAnchor="middle" fontSize={7} fill={text} opacity={0.75}>{c.replace(/^\D+/, '')}</text>
      ))}
      {q.rows.length > 1 && q.rows.map((r, i) => (
        <text key={r} x={left - 3} y={cy + i * cell + cell - 1} textAnchor="end" fontSize={7} fill={text} opacity={0.75}>{r}</text>
      ))}
      <rect x={left} y={cy} width={q.cols.length * cell - 1} height={q.rows.length * cell - 1} fill={paint.paper} />
      <g dangerouslySetInnerHTML={{ __html: buildGridCellsMarkup(q, left, cy, cell, stroke) }} />
    </g>
  );
});

function buildLevelInnerMarkup(s: SetBox, escStroke: string, escText: string, escPaper: string): string {
  const parts: string[] = [];
  if (s.label) {
    parts.push(`<rect width="${s.w}" height="${s.h}" rx="5" fill="${escPaper}" fill-opacity="0.55" stroke="${escStroke}"></rect>`);
    parts.push(`<text x="6" y="13" font-size="11" font-weight="600" fill="${escText}">${escapeXml(s.label)}</text>`);
  }
  for (let k = 0; k < s.sets.length; k++) {
    const c = s.sets[k];
    parts.push(`<g transform="translate(${c.x},${c.y})">${buildLevelInnerMarkup(c, escStroke, escText, escPaper)}</g>`);
  }
  for (let k = 0; k < s.devices.length; k++) {
    const d = s.devices[k];
    parts.push(
      `<g transform="translate(${d.x},${d.y})"><rect width="${d.w}" height="${d.h}" rx="3" fill="${escPaper}" stroke="${escStroke}"></rect>` +
        `<text x="${d.w / 2}" y="14" text-anchor="middle" font-size="11" fill="${escText}">${escapeXml(d.label)}</text>` +
        `<title>${escapeXml(d.title)}</title></g>`,
    );
  }
  for (let k = 0; k < s.ellipses.length; k++) {
    const e = s.ellipses[k];
    parts.push(`<text x="${e.x}" y="${e.y}" text-anchor="middle" font-size="14" fill="${escText}">…</text>`);
  }
  return parts.join('');
}

const Level = memo(function Level({ s, stroke, text }: { s: SetBox; stroke: string; text: string }) {
  const inner = buildLevelInnerMarkup(s, escapeXml(stroke), escapeXml(text), escapeXml(paint.paper));
  return <g transform={`translate(${s.x},${s.y})`} dangerouslySetInnerHTML={{ __html: inner }} />;
});
