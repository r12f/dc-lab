import { useEffect, useMemo, useRef, useState } from 'react';
import type { Library } from '../../domain/library/library';
import { buildRowMaps, type Colo, type DcLayout, type RackAssignment, type Row } from '../../domain/layout/types';
import { displayRackLabel } from '../../domain/layout/assign';
import type { DesignLookup } from '../../domain/layout/tiles';
import { faceRows, formatPortRef, groupCols, isStackedLayout, portCell, portName, stackedConnectorRow } from '../../domain/device/ports';
import {
  defaultTraceName,
  normalizeTracePicks,
  portConnectorCount,
  rackPortLayout,
  reconcileLayoutTraces,
  sidePorts,
  traceTopology,
  type TopoTrace,
  type TracePortPick,
  type TraceSide,
} from '../../domain/layout/topo-trace';
import { uniqueId } from '../../domain/ids';
import { useAppStore } from '../../state/store';
import { useTraces } from '../../state/traces';
import { useDesignLookup } from '../../state/use-designs';
import { useLibrary } from '../../state/use-library';
import { Button } from '../../ui/button';
import { Section } from '../../ui/fields';

export interface TraceSides { a?: TraceSide; b?: TraceSide }

const pickKey = (p: TracePortPick) => `${p.placementId}#${p.portRef}${p.connector ? `~${p.connector}` : ''}`;

interface Props {
  lib: Library;
  designs: DesignLookup;
  layout: DcLayout;
  /** Rack selected on the plan (one), offered as A / B side. */
  selectedRackId?: string;
  sides: TraceSides;
  onSides(s: TraceSides): void;
}

/**
 * Topo tracing side bar, shaped like the cross-rack cabling one: A and B columns, each listing EVERY port of its
 * rack laid out like the cabling view. Pick ports (press and sweep), or click a device name for all its ports; none
 * picked = the whole rack. Trace puts the result in the Traces pane.
 */
export function TracePanel({ lib, designs, layout, selectedRackId, sides, onSides }: Props) {
  const add = useTraces((s) => s.add);
  const traces = useTraces((s) => s.traces);
  const [msg, setMsg] = useState<string>();
  const { assignmentById, rowById, coloByRowId } = useMemo(() => {
    const byId = new Map<string, RackAssignment>();
    for (let i = 0; i < layout.assignments.length; i++) byId.set(layout.assignments[i].id, layout.assignments[i]);
    const maps = buildRowMaps(layout);
    return { assignmentById: byId, rowById: maps.rowById, coloByRowId: maps.coloByRowId };
  }, [layout]);
  const selected = selectedRackId ? assignmentById.get(selectedRackId) : undefined;
  const selectedLabel = selected ? displayRackLabel(selected, rowById.get(selected.rowId), coloByRowId.get(selected.rowId)) : undefined;
  const validSide = (s: TraceSide | undefined): TraceSide | undefined =>
    s && assignmentById.has(s.assignmentId) ? s : undefined;
  const sideA = validSide(sides.a);
  const sideB = validSide(sides.b);
  const effectiveSides: TraceSides = { a: sideA, b: sideB };
  const set = (k: 'a' | 'b', v: TraceSide | undefined) => { onSides({ ...effectiveSides, [k]: v }); setMsg(undefined); };
  const visibleMsg = sideA ? msg : undefined;
  const run = () => {
    if (!sideA) return;
    const r = traceTopology(lib, designs, layout, sideA, sideB);
    if (!r.links.length) { setMsg(sideB ? 'No path from A to B.' : 'Nothing is connected to A.'); return; }
    const id = uniqueId('trace', traces.map((t) => t.id));
    add({ id, name: defaultTraceName(lib, designs, layout, sideA, sideB), layoutId: layout.id, a: sideA, b: sideB, ...r });
    setMsg(`${r.links.length} links traced.`);
  };
  return (
    <div className="inspector-inner">
      <Section title="Topo tracing" actions={
        <Button variant="primary" disabled={!sideA} title={sideA ? 'Trace from A (to B if set)' : 'Set an A side first'} onClick={run}>⌖ Trace</Button>
      }>
        <p className="muted">Select a rack on the plan and set it as A or B side. Pick ports below (press and sweep, or click a device name for all its ports); nothing picked = the whole rack. Without B, everything connected to A is traced.</p>
        <div className="row3 cross-set">
          <Button disabled={!selected} title={selectedLabel ? `Set ${selectedLabel} as A side` : 'Select a rack on the plan'}
            onClick={() => selected && set('a', { assignmentId: selected.id })}>{`Set A${selectedLabel ? ` = ${selectedLabel}` : ''}`}</Button>
          <Button disabled={!sideA && !sideB} title="Swap A and B sides (picked ports swap with them)" onClick={() => onSides({ a: sideB, b: sideA })}>⇄</Button>
          <Button disabled={!selected} title={selectedLabel ? `Set ${selectedLabel} as B side` : 'Select a rack on the plan'}
            onClick={() => selected && set('b', { assignmentId: selected.id })}>{`Set B${selectedLabel ? ` = ${selectedLabel}` : ''}`}</Button>
        </div>
        {/* Result line always laid out, so the side columns below never move. */}
        <p className="muted" style={{ visibility: visibleMsg ? 'visible' : 'hidden', margin: 0 }}>{visibleMsg ?? '-'}</p>
      </Section>
      <div className="cross-sides">
        {(['a', 'b'] as const).map((k) => (
          <SideColumn key={k} lib={lib} designs={designs} layout={layout} assignmentById={assignmentById} rowById={rowById} coloByRowId={coloByRowId}
            name={k.toUpperCase()} side={effectiveSides[k]} onChange={(v) => set(k, v)} />
        ))}
      </div>
    </div>
  );
}

function SideColumn({ lib, designs, layout, assignmentById, rowById, coloByRowId, name, side, onChange }: {
  lib: Library;
  designs: DesignLookup;
  layout: DcLayout;
  assignmentById: ReadonlyMap<string, RackAssignment>;
  rowById: ReadonlyMap<string, Row>;
  coloByRowId: ReadonlyMap<string, Colo>;
  name: string;
  side?: TraceSide;
  onChange(s: TraceSide | undefined): void;
}) {
  // Press on a port and sweep over others: they all take the pressed port's new state (pick / unpick).
  const sweep = useRef<boolean | undefined>(undefined);
  useEffect(() => {
    const up = () => { sweep.current = undefined; };
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    return () => { window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', up); };
  }, []);
  const rack = side ? assignmentById.get(side.assignmentId) : undefined;
  const rackRow = rack ? rowById.get(rack.rowId) : undefined;
  const rackColo = rack ? coloByRowId.get(rack.rowId) : undefined;
  const design = rack && designs(rack.designId);
  const devices = useMemo(() => (design ? rackPortLayout(lib, design) : []), [lib, design]);
  const picked = useMemo(() => normalizeTracePicks(lib, design, side?.ports), [lib, design, side?.ports]);
  const sel = useMemo(() => new Set(picked.map(pickKey)), [picked]);
  const total = useMemo(() => (side ? sidePorts(lib, designs, layout, side).length : 0), [lib, designs, layout, side]);
  // Functional update via the latest side: sweeping fires many marks before a re-render.
  const latest = useRef(side);
  latest.current = side;
  const mark = (ps: TracePortPick[], on: boolean) => {
    const s = latest.current;
    if (!s) return;
    const cur = normalizeTracePicks(lib, design, s.ports);
    const have = new Set(cur.map(pickKey));
    const removeKeys = on ? undefined : new Set(ps.map(pickKey));
    const next = on
      ? [...cur, ...ps.filter((x) => !have.has(pickKey(x)))]
      : cur.filter((x) => !removeKeys!.has(pickKey(x)));
    const ns = { ...s, ports: next.length ? next : undefined };
    latest.current = ns;
    onChange(ns);
  };
  const portPicksFor = (placementId: string, portRef: string): TracePortPick[] => {
    const n = design ? portConnectorCount(lib, design, placementId, portRef) : 1;
    return n > 1
      ? Array.from({ length: n }, (_, k) => ({ placementId, portRef, connector: k + 1 }))
      : [{ placementId, portRef }];
  };
  return (
    <div className="cross-side">
      <div className="cross-side-head">
        <div className="cross-side-title">
          <strong>{`${name} side`}</strong>
          <span>
            <button type="button" className="link" style={{ visibility: picked.length ? 'visible' : 'hidden' }}
              disabled={!picked.length} onClick={() => side && onChange({ assignmentId: side.assignmentId })}>{`clear ${picked.length}`}</button>
            {' '}
            <Button className="btn-icon" variant="danger" style={{ visibility: side ? 'visible' : 'hidden' }} disabled={!side}
              title={`Unset the ${name} side`} aria-label={`Unset ${name} side`} onClick={() => onChange(undefined)}>✕</Button>
          </span>
        </div>
        <span className="muted">{rack ? `${displayRackLabel(rack, rackRow, rackColo)} · ${design?.name ?? '?'} · ${picked.length ? `${total} picked` : `whole rack (${total})`}` : 'not set'}</span>
      </div>
      {rack && devices.map((d) => {
        const all = d.faces.flatMap((f) =>
          f.groups.flatMap((g) =>
            Array.from({ length: g.count }, (_, i) => portPicksFor(d.placement.id, formatPortRef({ groupId: g.id, index: i + 1 }))).flat(),
          ),
        );
        const allOn = all.length > 0 && all.every((x) => sel.has(pickKey(x)));
        return (
          <div key={d.placement.id} className="cross-device">
            <button type="button" className={`link cross-device-name${allOn ? ' selected' : ''}`}
              title={allOn ? 'Unpick every port of this device' : 'Pick every port of this device'}
              onClick={() => mark(all, !allOn)}>{`${allOn ? '☑' : '☐'} ${d.placement.label}`}</button>
            {d.faces.map(({ face, groups }) => (
              <div key={face} className="cross-face">
                {d.faces.length > 1 && <div className="muted cross-face-name">{face}</div>}
                {faceRows(groups).map((line) => (
                  <div key={line[0].id} className="cross-face-groups">
                    {line.map((group) => {
                      const rows = Math.max(1, group.rows);
                      const cols = groupCols(group, rows);
                      return (
                        <div key={group.id} className="cross-group">
                          <div className="muted">{group.label}</div>
                          <div className="cross-grid" style={{ gridTemplateColumns: `repeat(${cols}, auto)`, gridTemplateRows: `repeat(${rows}, auto)` }}>
                            {Array.from({ length: group.count }, (_, i) => {
                              const index = i + 1;
                              const { col, row } = portCell(group, i, rows);
                              const portRef = formatPortRef({ groupId: group.id, index });
                              const pks = portPicksFor(d.placement.id, portRef);
                              const baseName = portName(group, index);
                              const stacked = isStackedLayout(group) && pks.length > 1;
                              return (
                                <div key={portRef} className="cross-cell" style={{ gridColumn: col + 1, gridRow: row + 1 }}>
                                  {pks.map((pk) => {
                                    const k = pickKey(pk);
                                    const legLabel = pk.connector && pks.length > 1 ? `${baseName}${String.fromCharCode(64 + pk.connector)}` : baseName;
                                    // Stacked connectors sit as on the faceplate (A at the bottom, or at the top when top-down).
                                    const order = stacked ? { order: stackedConnectorRow(group, pk.connector ?? 1, pks.length) } : undefined;
                                    return (
                                      <button key={k} type="button" style={order} title={`${d.placement.label} ${group.label} ${legLabel}`}
                                        className={`cross-port${sel.has(k) ? ' selected' : ''}`}
                                        onPointerDown={(ev) => {
                                          if (ev.button !== 0) return;
                                          ev.preventDefault();
                                          (ev.currentTarget as Element).releasePointerCapture?.(ev.pointerId);
                                          sweep.current = !sel.has(k);
                                          mark([pk], sweep.current);
                                        }}
                                        onPointerEnter={() => { if (sweep.current !== undefined) mark([pk], sweep.current); }}>{legLabel}</button>
                                    );
                                  })}
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ))}
              </div>
            ))}
          </div>
        );
      })}
    </div>
  );
}

/** Traces pane (left sidebar in tracing mode): the session's traces of this layout; click one to view it. */
export function TraceList({ layoutId, traces: resolved }: { layoutId: string; traces?: readonly TopoTrace[] }) {
  const lib = useLibrary();
  const designs = useDesignLookup();
  const layout = useAppStore((s) => s.project.layouts.find((l) => l.id === layoutId));
  const rawTraces = useTraces((s) => s.traces);
  const traces = useMemo(
    () => resolved ?? (layout ? reconcileLayoutTraces(lib, designs, layout, rawTraces) : rawTraces.filter((t) => t.layoutId === layoutId)),
    [resolved, lib, designs, layout, rawTraces, layoutId],
  );
  const openId = useTraces((s) => s.openId);
  const open = useTraces((s) => s.open);
  const remove = useTraces((s) => s.remove);
  return (
    <div className="palette">
      <div className="sidebar-group-title">Traces</div>
      <div className="palette-list">
        {!traces.length && <p className="muted pad">No traces yet: set A (and B) in the right panel and press Trace. Traces are kept for this session only.</p>}
        {traces.map((t) => (
          <div key={t.id} className={`palette-item${t.id === openId ? ' active' : ''}`} style={{ cursor: 'pointer' }}
            title="Show this trace (click again for the plan)" onClick={() => open(t.id === openId ? undefined : t.id)}>
            <span className="sidebar-item-name">{t.name}</span>
            <span className="badge">{`${t.links.length}`}</span>
            <Button className="btn-icon" variant="danger" aria-label="Delete trace" title="Delete trace"
              onClick={(e) => { e.stopPropagation(); remove(t.id); }}>✕</Button>
          </div>
        ))}
      </div>
    </div>
  );
}
