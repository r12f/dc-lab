import { useEffect, useMemo, useRef, useState } from 'react';
import type { Library } from '../../domain/library/library';
import { buildRowMaps, type Colo, type CrossRackCable, type CrossRackEnd, type DcLayout, type Row } from '../../domain/layout/types';
import { displayRackLabel } from '../../domain/layout/assign';
import type { DesignLookup } from '../../domain/layout/tiles';
import { applicableCrossCables, crossCableWarnings, crossEndKey, crossEndsReachLimit, crossRackLayout, estimateRackPairLengthM, hasRackPairTrayRoute, planCrossCables, pruneCrossCables, usedCrossEnds } from '../../domain/layout/cross-cables';
import { isDirectAttach } from '../../domain/optics/cable-types';
import type { CableMedia } from '../../domain/optics/types';
import { endpointKey, pickDefaultCable } from '../../domain/design/cable-assign';
import { canonicalEndpoint, crossRackKeys } from '../../domain/design/cross-rack';
import { expandPlacements, isUnmountedPlacementInstance } from '../../domain/design/placement';
import { faceRows, formatPortRef, groupCols, isStackedLayout, portCell, portName, stackedConnectorRow } from '../../domain/device/ports';
import { uniqueIdAllocator } from '../../domain/ids';
import { Button } from '../../ui/button';
import { Section, SelectField } from '../../ui/fields';
import { WarningList } from '../../ui/stat-grid';

export interface CrossSides { a?: string; b?: string }

interface Props {
  lib: Library;
  designs: DesignLookup;
  layout: DcLayout;
  /** Rack selected on the canvas (one), offered as A / B side. */
  selectedRackId?: string;
  sides: CrossSides;
  onSides(s: CrossSides): void;
  onChange(crossCables: CrossRackCable[]): void;
}

/**
 * Cross-rack cabling side bar: two columns, A side and B side, each listing a rack's cross-rack connectors laid out
 * like its cabling view (device by device, port groups in drawing order). Pick connectors on both sides, then a
 * cable that fits them, and Assign.
 */
export function CrossCablingPanel({ lib, designs, layout, selectedRackId, sides, onSides, onChange }: Props) {
  const [sel, setSel] = useState<{ a: CrossRackEnd[]; b: CrossRackEnd[] }>({ a: [], b: [] });
  const [mediaId, setMediaId] = useState('');
  const selected = layout.assignments.find((a) => a.id === selectedRackId);
  const prunedLayout = useMemo(() => pruneCrossCables(designs, layout, lib), [designs, layout, lib]);
  const { rowById, coloByRowId } = useMemo(() => buildRowMaps(prunedLayout), [prunedLayout]);
  const selectedRow = selected ? rowById.get(selected.rowId) : undefined;
  const selectedColo = selected ? coloByRowId.get(selected.rowId) : undefined;
  const selectedLabel = selected ? displayRackLabel(selected, selectedRow, selectedColo) : undefined;
  const used = useMemo(() => usedCrossEnds(prunedLayout), [prunedLayout]);
  const validRackIds = useMemo(() => new Set(prunedLayout.assignments.map((a) => a.id)), [prunedLayout]);
  const sideA = sides.a && validRackIds.has(sides.a) ? sides.a : undefined;
  const sideB = sides.b && validRackIds.has(sides.b) ? sides.b : undefined;
  const effectiveSides: CrossSides = { a: sideA, b: sideB };

  const filterValidEnds = (rackId: string | undefined, ends: CrossRackEnd[]): CrossRackEnd[] => {
    if (!rackId || !ends.length) return [];
    const rack = prunedLayout.assignments.find((a) => a.id === rackId);
    const design = rack && designs(rack.designId);
    if (!rack || !design) return [];
    const hasRack = Boolean(lib.racks.get(design.templateId));
    const validPlacements = new Set(
      expandPlacements(lib, design)
        .filter((p) => lib.devices.get(p.deviceId) && (!hasRack || !isUnmountedPlacementInstance(lib, design, p.id)))
        .map((p) => p.id),
    );
    const validMarks = crossRackKeys(design, lib);
    const out: CrossRackEnd[] = [];
    const seen = new Set<string>();
    for (const raw of ends) {
      const canon = canonicalEndpoint(lib, design, raw);
      const e: CrossRackEnd =
        canon.connector === raw.connector
          ? raw
          : canon.connector === undefined
            ? { assignmentId: raw.assignmentId, placementId: raw.placementId, portRef: raw.portRef }
            : { assignmentId: raw.assignmentId, placementId: raw.placementId, portRef: raw.portRef, connector: canon.connector };
      if (e.assignmentId !== rack.id || !validPlacements.has(e.placementId) || !validMarks.has(endpointKey(e))) continue;
      const k = crossEndKey(e);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(e);
    }
    return out;
  };

  const selA = filterValidEnds(sideA, sel.a);
  const selB = filterValidEnds(sideB, sel.b);
  const sameRack = Boolean(sideA && sideA === sideB);
  const pairLengthM = useMemo(
    () => (sideA && sideB && !sameRack ? estimateRackPairLengthM(lib, designs, prunedLayout, sideA, sideB) : undefined),
    [lib, designs, prunedLayout, sideA, sideB, sameRack],
  );
  const pairHasTrayRoute = useMemo(
    () => (sideA && sideB && !sameRack ? hasRackPairTrayRoute(lib, designs, prunedLayout, sideA, sideB) : true),
    [lib, designs, prunedLayout, sideA, sideB, sameRack],
  );
  const layoutWarnings = useMemo(() => crossCableWarnings(lib, designs, prunedLayout), [lib, designs, prunedLayout]);
  const bothSidesSelected = selA.length > 0 && selB.length > 0;
  const cables = sameRack ? [] : applicableCrossCables(lib, designs, prunedLayout, selA, selB, effectiveSides);
  const selReachLimit = useMemo(
    () => crossEndsReachLimit(lib, designs, prunedLayout, [...selA, ...selB]),
    [lib, designs, prunedLayout, selA, selB],
  );
  const mediaOverLength = (m: CableMedia): string | undefined =>
    m.maxLengthM && pairLengthM !== undefined && pairLengthM > m.maxLengthM
      ? `${m.name} length ${pairLengthM} m exceeds max ${m.maxLengthM} m`
      : !isDirectAttach(m.type) && m.type !== 'power' && selReachLimit && pairLengthM !== undefined && pairLengthM > selReachLimit.reachM
        ? `${m.name} length ${pairLengthM} m exceeds ${selReachLimit.opticName} max reach ${selReachLimit.reachM} m`
        : undefined;
  const selectedMedia = pickDefaultCable(
    cables,
    mediaId,
    bothSidesSelected,
    (m) => planCrossCables(lib, designs, prunedLayout, selA, selB, m.id),
    (m) => !mediaOverLength(m),
  );
  const media = selectedMedia?.id ?? '';
  const plan = bothSidesSelected
    ? (sameRack
        ? { cables: [], error: 'Cross-rack cables must connect two different racks' }
        : media
          ? planCrossCables(lib, designs, prunedLayout, selA, selB, media)
          : undefined)
    : (sameRack ? { cables: [], error: 'Cross-rack cables must connect two different racks' } : undefined);
  const overLengthPreview = plan && !plan.error && selectedMedia ? mediaOverLength(selectedMedia) : undefined;
  const setSide = (side: 'a' | 'b') => {
    if (!selected) return;
    const other = side === 'a' ? 'b' : 'a';
    if (effectiveSides[other] === selected.id) {
      onSides({ [side]: selected.id, [other]: effectiveSides[side] });
      setSel({ [side]: [], [other]: side === 'a' ? selA : selB } as { a: CrossRackEnd[]; b: CrossRackEnd[] });
      return;
    }
    onSides({ ...effectiveSides, [side]: selected.id });
    setSel({ a: side === 'a' ? [] : selA, b: side === 'b' ? [] : selB });
  };
  /** Selects (on) or deselects a connector; selection order is kept (it pairs A and B ends in order). */
  const mark = (side: 'a' | 'b', e: CrossRackEnd, on: boolean) => setSel((cur) => {
    const base = { a: filterValidEnds(sideA, cur.a), b: filterValidEnds(sideB, cur.b) };
    const k = crossEndKey(e);
    const has = base[side].some((x) => crossEndKey(x) === k);
    if (has === on) return base;
    return { ...base, [side]: on ? [...base[side], e] : base[side].filter((x) => crossEndKey(x) !== k) };
  });
  const assign = () => {
    if (!plan || plan.error) return;
    const existing = prunedLayout.crossCables ?? [];
    const allocCableId = uniqueIdAllocator(existing.map((c) => c.id));
    const added = plan.cables.map((c) => ({ id: allocCableId('xc'), ...c }));
    onChange([...existing, ...added]);
    setSel({ a: [], b: [] });
  };
  const remove = (ends: CrossRackEnd[]) => {
    const ids = new Set(ends.map((e) => used.get(crossEndKey(e))).filter(Boolean));
    onChange((prunedLayout.crossCables ?? []).filter((c) => !ids.has(c.id)));
    setSel({ a: [], b: [] });
  };
  const usedSel = [...selA, ...selB].filter((e) => used.has(crossEndKey(e)));
  // Far ends of the cables on the selected connectors: highlighted on the other side.
  const peers = useMemo(() => {
    const ids = new Set([...selA, ...selB].map((e) => used.get(crossEndKey(e))).filter(Boolean));
    const picked = new Set([...selA, ...selB].map(crossEndKey));
    const out = new Set<string>();
    for (const c of prunedLayout.crossCables ?? []) {
      if (!ids.has(c.id)) continue;
      for (const e of [...c.from, ...c.to]) if (!picked.has(crossEndKey(e))) out.add(crossEndKey(e));
    }
    return out;
  }, [selA, selB, used, prunedLayout]);
  return (
    <div className="inspector-inner">
      <Section title="Cross-rack cabling">
        <p className="muted">Select a rack on the plan and set it as A or B side; its cross-rack connectors are listed below. Pick connectors on both sides, then a cable.</p>
        <div className="row3 cross-set">
          <Button disabled={!selected} title={selectedLabel ? `Set ${selectedLabel} as A side` : 'Select a rack on the plan'} onClick={() => setSide('a')}>
            {`Set A${selectedLabel ? ` = ${selectedLabel}` : ''}`}
          </Button>
          <Button disabled={!sideA && !sideB} title="Swap A and B sides (selected connectors swap with them)"
            onClick={() => { onSides({ a: sideB, b: sideA }); setSel({ a: selB, b: selA }); }}>⇄</Button>
          <Button disabled={!selected} title={selectedLabel ? `Set ${selectedLabel} as B side` : 'Select a rack on the plan'} onClick={() => setSide('b')}>
            {`Set B${selectedLabel ? ` = ${selectedLabel}` : ''}`}
          </Button>
        </div>
        <SelectField<string> label={!sideA && !sideB ? 'Cable' : `Cable (${cables.length} fit${pairLengthM !== undefined ? ` · ${pairLengthM} m ${pairHasTrayRoute ? 'route' : 'direct fallback'}` : ''})`} value={media}
          options={cables.length
            ? cables.map((m) => ({
                value: m.id,
                label: m.maxLengthM && pairLengthM !== undefined && pairLengthM > m.maxLengthM
                  ? `${m.name} (max ${m.maxLengthM} m < ${pairLengthM} m)`
                  : !isDirectAttach(m.type) && m.type !== 'power' && selReachLimit && pairLengthM !== undefined && pairLengthM > selReachLimit.reachM
                    ? `${m.name} (reach ${selReachLimit.reachM} m < ${pairLengthM} m)`
                    : m.name,
              }))
            : [{ value: '', label: !sideA && !sideB ? 'Select A and B sides' : 'No cable fits' }]}
          disabled={!cables.length}
          onChange={setMediaId} />
        {plan?.error && <p className="warn">{plan.error}</p>}
        {!plan?.error && !pairHasTrayRoute && pairLengthM !== undefined && (
          <p className="warn">{`No connected data tray route (${pairLengthM} m direct fallback)`}</p>
        )}
        {!plan?.error && overLengthPreview && <p className="warn">{overLengthPreview}</p>}
        <div className="row2">
          <Button variant="primary" disabled={!plan || !!plan.error} onClick={assign}>
            {`Assign${plan && !plan.error ? ` ${plan.cables.length} cable${plan.cables.length === 1 ? '' : 's'}` : ''}`}
          </Button>
          <Button variant="danger" disabled={!usedSel.length} title="Remove the cables on the selected connectors" onClick={() => remove(usedSel)}>
            Remove cables
          </Button>
        </div>
        <WarningList warnings={layoutWarnings} />
      </Section>
      <div className="cross-sides">
        {(['a', 'b'] as const).map((side) => (
          <SideColumn key={side} lib={lib} designs={designs} layout={prunedLayout} rowById={rowById} coloByRowId={coloByRowId}
            side={side} rackId={effectiveSides[side]}
            selected={side === 'a' ? selA : selB} used={used} peers={peers} onMark={(e, on) => mark(side, e, on)}
            onClear={() => setSel({ a: side === 'a' ? [] : selA, b: side === 'b' ? [] : selB })} />
        ))}
      </div>
    </div>
  );
}

function SideColumn({ lib, designs, layout, rowById, coloByRowId, side, rackId, selected, used, peers, onMark, onClear }: {
  lib: Library; designs: DesignLookup; layout: DcLayout;
  rowById: ReadonlyMap<string, Row>; coloByRowId: ReadonlyMap<string, Colo>;
  side: 'a' | 'b'; rackId?: string;
  selected: CrossRackEnd[]; used: Map<string, string>; peers: Set<string>; onMark(e: CrossRackEnd, on: boolean): void; onClear(): void;
}) {
  // Press on a connector and sweep over others: they all take the pressed connector's new state (select / deselect).
  // Ignore pointerenter at the initial press coordinates so vertical layout shifts (e.g. a warning banner appearing
  // above the columns on pointerdown) cannot sweep a neighbouring row under a stationary click.
  const sweep = useRef<{ on: boolean; x: number; y: number } | undefined>(undefined);
  useEffect(() => {
    const up = () => { sweep.current = undefined; };
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    return () => { window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', up); };
  }, []);
  const rack = layout.assignments.find((a) => a.id === rackId);
  const rackRow = rack ? rowById.get(rack.rowId) : undefined;
  const rackColo = rack ? coloByRowId.get(rack.rowId) : undefined;
  const design = rack && designs(rack.designId);
  const devices = useMemo(() => (design ? crossRackLayout(lib, design) : []), [lib, design]);
  const sel = new Set(selected.map(crossEndKey));
  return (
    <div className="cross-side">
      <div className="cross-side-head">
        {/* Title and clear share one line; clear is always laid out (hidden when nothing is picked) so the
            connectors below never move when it appears. */}
        <div className="cross-side-title">
          <strong>{`${side.toUpperCase()} side`}</strong>
          <button type="button" className="link" style={{ visibility: selected.length ? 'visible' : 'hidden' }}
            disabled={!selected.length} onClick={onClear}>{`clear ${selected.length}`}</button>
        </div>
        <span className="muted">{rack ? `${displayRackLabel(rack, rackRow, rackColo)} · ${design?.name ?? '?'}` : 'not set'}</span>
      </div>
      {rack && !devices.length && <p className="muted">No cross-rack connectors in this rack (mark them in the Rack Designer cabling view).</p>}
      {rack && devices.map((d) => (
        <div key={d.placement.id} className="cross-device">
          <div className="cross-device-name">{d.placement.label}</div>
          {d.faces.map(({ face, groups }) => (
          <div key={face} className="cross-face">
          {d.faces.length > 1 && <div className="muted cross-face-name">{face}</div>}
          {faceRows(groups.map((x) => x.group)).map((line) => groups.filter((x) => line.includes(x.group))).map((line) => (
          <div key={line[0].group.id} className="cross-face-groups">
          {line.map(({ group, ports, portLegs: groupPortLegs }) => {
            // Same grid as the faceplate / cabling view (portCell: fill order, holes, bottom-up, mirrored);
            // ports without a cross-rack connector are blank cells so positions stay recognisable.
            const rows = Math.max(1, group.rows);
            const cols = groupCols(group, rows);
            return (
              <div key={group.id} className="cross-group">
                <div className="muted">{group.label}</div>
                <div className="cross-grid" style={{ gridTemplateColumns: `repeat(${cols}, auto)`, gridTemplateRows: `repeat(${rows}, auto)` }}>
                  {Array.from({ length: group.count }, (_, i) => {
                    const index = i + 1;
                    const { col, row } = portCell(group, i, rows);
                    const marked = ports.get(index);
                    const name = portName(group, index);
                    // Each port uses its own physical connector layout: single-connector ports keep their leg
                    // (`1` for optics / fiber ports, `undefined` for empty cages / DAC / AEC / RJ45), while only
                    // multi-connector ports split into `A` / `B` sub-slots.
                    const legs = groupPortLegs[i]?.length ? groupPortLegs[i] : [marked?.[0]];
                    const multi = legs.length > 1;
                    const stacked = isStackedLayout(group) && multi;
                    const portRef = formatPortRef({ groupId: group.id, index });
                    return (
                      <div key={index} className="cross-cell" style={{ gridColumn: col + 1, gridRow: row + 1 }}>
                        {legs.map((c) => {
                          const label = `${name}${c && multi ? String.fromCharCode(64 + c) : ''}`;
                          // Stacked connectors sit as on the faceplate (A at the bottom, or at the top when top-down).
                          const order = stacked ? { order: stackedConnectorRow(group, c ?? 1, legs.length) } : undefined;
                          if (!marked?.includes(c)) return <span key={c ?? 0} className="cross-port blank" style={order} title={`${label} — not cross-rack`}>{label}</span>;
                          const e: CrossRackEnd = c !== undefined
                            ? { assignmentId: rack.id, placementId: d.placement.id, portRef, connector: c }
                            : { assignmentId: rack.id, placementId: d.placement.id, portRef };
                          const k = crossEndKey(e);
                          return (
                            <button key={k} type="button" style={order} title={`${d.placement.label} ${label}${used.has(k) ? ' — cabled' : ''}`}
                              className={`cross-port${sel.has(k) ? ' selected' : ''}${peers.has(k) ? ' peer' : ''}${used.has(k) ? ' used' : ''}`}
                              onPointerDown={(ev) => {
                                if (ev.button !== 0) return;
                                ev.preventDefault();
                                // Release implicit (touch / pen) capture so pointerenter fires on the connectors swept over.
                                (ev.currentTarget as Element).releasePointerCapture?.(ev.pointerId);
                                const on = !sel.has(k);
                                sweep.current = { on, x: ev.clientX, y: ev.clientY };
                                onMark(e, on);
                              }}
                              onPointerEnter={(ev) => {
                                if (!sweep.current) return;
                                if (ev.clientX === sweep.current.x && ev.clientY === sweep.current.y) return;
                                onMark(e, sweep.current.on);
                              }}>{label}</button>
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
      ))}
    </div>
  );
}
