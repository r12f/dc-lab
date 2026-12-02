import { useMemo, useRef, useState } from 'react';
import type { Library } from '../../domain/library/library';
import { buildRowMaps, type Colo, type DcLayout, type RackAssignment, type Row } from '../../domain/layout/types';
import type { LayoutDerived } from '../../domain/layout/derived';
import { displayRackLabel, displayRowName } from '../../domain/layout/assign';
import { assignmentAt, formatTiles, tileWidthOf, type DesignLookup } from '../../domain/layout/tiles';
import { computeRackMetrics, type RackMetrics } from '../../domain/design/metrics';
import type { RackRole } from '../../domain/rack/types';
import { formatPower } from '../../domain/units';
import { Button } from '../../ui/button';
import { Segmented } from '../../ui/segmented';
import { ValidatedTextField } from './batch-fields';
import type { LayoutEditor } from './use-layout-editor';
import type { LayoutSelection, TileSelection } from './selection';
import { crossCablePowerByAssignment } from '../../domain/layout/cross-cables';
import {
  assignmentRole,
  buildAssignmentIndex,
  infraGroups,
  servedRacks,
  type InfraGroup,
  type InfraRole,
  type ReadonlyAssignmentIndex,
} from '../../domain/layout/infra';

/** Multi-row IT rack counts above this threshold default `Serves` to the sidecar's row (+ cross-row served racks) with a 1-click `All rows` switch. */
export const SERVES_LOCAL_SCOPE_THRESHOLD = 16;
/** Checklist row height (px) inside `.serves-list` when window virtualization is active. */
export const SERVES_ROW_HEIGHT_PX = 24;
/** Max viewport height (px) of `.serves-list`. */
export const SERVES_LIST_MAX_HEIGHT_PX = 192;
/** Filtered item counts above this threshold window-virtualize DOM rows inside `.serves-list`. */
export const SERVES_VIRTUAL_THRESHOLD = 32;
/** Extra rows rendered above and below the visible scroll window. */
export const SERVES_OVERSCAN = 6;
/** Maximum `<label>` checkbox rows mounted at once when virtualized. */
export const SERVES_WINDOW_SIZE =
  Math.ceil(SERVES_LIST_MAX_HEIGHT_PX / SERVES_ROW_HEIGHT_PX) + SERVES_OVERSCAN * 2;

const EMPTY_POWER_MAP: ReadonlyMap<string, number> = new Map();

interface ItRackOption {
  readonly id: string;
  readonly rowId: string;
  readonly coloId: string | undefined;
  readonly text: string;
  readonly search: string;
}

interface RackPanelIndex {
  readonly index: ReadonlyAssignmentIndex;
  readonly rowById: ReadonlyMap<string, Row>;
  readonly coloByRowId: ReadonlyMap<string, Colo>;
  readonly roleOf: (a: RackAssignment) => RackRole;
  readonly crossPower: ReadonlyMap<string, number>;
  readonly labelCounts: ReadonlyMap<string, number>;
}

function buildFallbackRackPanelIndex(lib: Library, designs: DesignLookup, layout: DcLayout): RackPanelIndex {
  const index = buildAssignmentIndex(layout);
  const { rowById, coloByRowId } = buildRowMaps(layout);
  const roleByDesign = new Map<string, RackRole>();
  const roleOf = (a: RackAssignment): RackRole => {
    let r = roleByDesign.get(a.designId);
    if (!r) {
      r = assignmentRole(lib, designs, a);
      roleByDesign.set(a.designId, r);
    }
    return r;
  };
  const crossPower = layout.crossCables?.length
    ? crossCablePowerByAssignment(lib, designs, layout)
    : EMPTY_POWER_MAP;
  const labelCounts = new Map<string, number>();
  for (const a of layout.assignments) {
    const trimmed = a.label.trim();
    if (trimmed) labelCounts.set(trimmed, (labelCounts.get(trimmed) ?? 0) + 1);
  }
  return { index, rowById, coloByRowId, roleOf, crossPower, labelCounts };
}

function validateRackLabelFast(
  labelCounts: ReadonlyMap<string, number>,
  currentLabel: string,
  candidateLabel: string,
): string | undefined {
  const next = candidateLabel.trim();
  if (!next) return 'Rack label cannot be empty';
  const count = labelCounts.get(next) ?? 0;
  const collides = currentLabel.trim() === next ? count > 1 : count > 0;
  if (collides) return `Rack label "${next}" is already used`;
  return undefined;
}

/** Which IT racks a power / CDU rack serves (default: adjacent), and its group's capacity vs load. */
function ServesEditor({
  lib,
  designs,
  layout,
  editor,
  infra,
  role,
  rackData,
  group,
}: {
  lib: Library;
  designs: DesignLookup;
  layout: DcLayout;
  editor: LayoutEditor;
  infra: RackAssignment;
  role: InfraRole;
  rackData: RackPanelIndex;
  group?: InfraGroup;
}) {
  const served = useMemo(
    () => new Set(servedRacks(lib, designs, layout, infra, rackData.index).map((a) => a.id)),
    [lib, designs, layout, infra, rackData.index],
  );
  const infraRow = rackData.rowById.get(infra.rowId);
  const infraColo = rackData.coloByRowId.get(infra.rowId);
  const infraRowName = displayRowName(infraRow, infra.rowId);
  const coloItRacks = useMemo((): readonly ItRackOption[] => {
    const out: ItRackOption[] = [];
    for (const a of layout.assignments) {
      if (rackData.roleOf(a) !== 'it') continue;
      const colo = rackData.coloByRowId.get(a.rowId);
      if (infraColo && colo?.id !== infraColo.id && !served.has(a.id)) continue;
      const row = rackData.rowById.get(a.rowId);
      const text = `${displayRackLabel(a, row, colo)} · ${displayRowName(row)}`;
      out.push({
        id: a.id,
        rowId: a.rowId,
        coloId: colo?.id,
        text,
        search: text.toLowerCase(),
      });
    }
    return out;
  }, [layout.assignments, rackData, infraColo, served]);
  const hasOtherRowRacks = useMemo(
    () => coloItRacks.some((r) => r.rowId !== infra.rowId),
    [coloItRacks, infra.rowId],
  );
  const hasMultiRowScope = coloItRacks.length > SERVES_LOCAL_SCOPE_THRESHOLD && hasOtherRowRacks;

  const [scopeOverride, setScopeOverride] = useState<'row' | 'all'>();
  const scope: 'row' | 'all' = hasMultiRowScope ? (scopeOverride ?? 'row') : 'all';
  const [pinnedCrossRowIds, setPinnedCrossRowIds] = useState<ReadonlySet<string>>(() => new Set());
  const [query, setQuery] = useState('');
  const [scrollTop, setScrollTop] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  const resetScroll = () => {
    setScrollTop(0);
    if (listRef.current) listRef.current.scrollTop = 0;
  };

  const localItRacks = useMemo(
    () =>
      coloItRacks.filter(
        (r) => r.rowId === infra.rowId || served.has(r.id) || pinnedCrossRowIds.has(r.id),
      ),
    [coloItRacks, infra.rowId, served, pinnedCrossRowIds],
  );

  const q = query.trim().toLowerCase();
  const baseList = scope === 'row' ? localItRacks : coloItRacks;
  const filtered = useMemo(
    () => (q ? baseList.filter((r) => r.search.includes(q)) : baseList),
    [baseList, q],
  );
  const allMatchesCount = useMemo(
    () =>
      scope === 'row' && q && filtered.length === 0
        ? coloItRacks.reduce((n, r) => n + (r.search.includes(q) ? 1 : 0), 0)
        : 0,
    [scope, q, filtered.length, coloItRacks],
  );

  const virtualized = filtered.length > SERVES_VIRTUAL_THRESHOLD;
  const maxStart = Math.max(0, filtered.length - SERVES_WINDOW_SIZE);
  const startIdx = virtualized
    ? Math.min(maxStart, Math.max(0, Math.floor(scrollTop / SERVES_ROW_HEIGHT_PX) - SERVES_OVERSCAN))
    : 0;
  const endIdx = virtualized ? Math.min(filtered.length, startIdx + SERVES_WINDOW_SIZE) : filtered.length;
  const topPad = startIdx * SERVES_ROW_HEIGHT_PX;
  const bottomPad = (filtered.length - endIdx) * SERVES_ROW_HEIGHT_PX;
  const visibleItems = virtualized ? filtered.slice(startIdx, endIdx) : filtered;

  const toggle = (item: ItRackOption) => {
    if (item.rowId !== infra.rowId && !pinnedCrossRowIds.has(item.id)) {
      const nextPinned = new Set(pinnedCrossRowIds);
      nextPinned.add(item.id);
      setPinnedCrossRowIds(nextPinned);
    }
    const next = new Set(served);
    if (next.has(item.id)) next.delete(item.id);
    else next.add(item.id);
    editor.setServes(infra.id, [...next]);
  };

  const showFilter = coloItRacks.length > 8;

  return (
    <div className="card">
      <div className="serves-head">
        <strong>{`Serves (${role === 'power' ? 'power' : 'cooling'})`}</strong>
        <span className="badge">{`${served.size} IT rack${served.size === 1 ? '' : 's'}`}</span>
      </div>
      <div className="serves-status">
        <p className="muted">{infra.serves ? 'Picked by hand.' : 'Default: the adjacent IT racks in this row.'}</p>
        {infra.serves && (
          <Button
            onClick={() => {
              setPinnedCrossRowIds(new Set());
              editor.setServes(infra.id, undefined);
            }}
          >
            Use adjacent racks
          </Button>
        )}
      </div>
      {group && (
        <p className={group.ok ? 'muted' : 'error'}>
          {`Group ${group.infraIds.length > 1 ? `(${group.infraIds.length} racks) ` : ''}${role === 'power' ? 'supply' : 'cooling'} ${group.capacityKw.toFixed(1)} kW vs IT max ${group.loadKw.toFixed(1)} kW`}
        </p>
      )}
      {(hasMultiRowScope || showFilter) && (
        <div className="serves-controls">
          {hasMultiRowScope && (
            <Segmented
              label="IT rack scope"
              value={scope}
              onChange={(next) => {
                setScopeOverride(next);
                resetScroll();
              }}
              options={[
                {
                  value: 'row',
                  label: `${infraRowName} (${localItRacks.length})`,
                  title: `Show IT racks in ${infraRowName} plus any cross-row IT racks this sidecar serves`,
                },
                {
                  value: 'all',
                  label: `All rows (${coloItRacks.length})`,
                  title: 'Show all IT racks across every row in this colo',
                },
              ]}
            />
          )}
          {showFilter && (
            <input
              type="search"
              value={query}
              placeholder="Filter IT racks…"
              aria-label="Filter IT racks"
              onChange={(e) => {
                setQuery(e.target.value);
                resetScroll();
              }}
            />
          )}
        </div>
      )}
      {coloItRacks.length === 0 ? (
        <p className="muted">No IT racks placed yet.</p>
      ) : (
        <div
          ref={listRef}
          className="serves-list"
          role="group"
          aria-label={`IT racks served by ${displayRackLabel(infra, infraRow, infraColo)}`}
          onScroll={virtualized ? (e) => setScrollTop(e.currentTarget.scrollTop ?? 0) : undefined}
        >
          {filtered.length === 0 ? (
            <p className="muted pad">
              {allMatchesCount > 0 ? (
                <>
                  {`No matches in ${infraRowName}. `}
                  <button
                    type="button"
                    className="link"
                    onClick={() => {
                      setScopeOverride('all');
                      resetScroll();
                    }}
                  >
                    {`Show ${allMatchesCount} in all rows`}
                  </button>
                </>
              ) : (
                'No matching IT racks.'
              )}
            </p>
          ) : (
            <>
              {topPad > 0 && <div style={{ height: topPad, flex: 'none' }} aria-hidden="true" />}
              {visibleItems.map((item) => (
                <label key={item.id} className="checkbox serves-item">
                  <input type="checkbox" checked={served.has(item.id)} onChange={() => toggle(item)} />
                  {` ${item.text}`}
                </label>
              ))}
              {bottomPad > 0 && <div style={{ height: bottomPad, flex: 'none' }} aria-hidden="true" />}
            </>
          )}
        </div>
      )}
    </div>
  );
}

interface Props {
  lib: Library;
  designs: DesignLookup;
  layout: DcLayout;
  derived?: LayoutDerived;
  editor: LayoutEditor;
  selection: Extract<LayoutSelection, { kind: 'tile' | 'assignment' }>;
  onSelect(sel: LayoutSelection | undefined): void;
}

/** Assign a rack design to the selected tile(s), or edit the selected assignment. */
export function TilePanel({ lib, designs, layout, derived, editor, selection }: Props) {
  const rackData = useMemo<RackPanelIndex>(() => {
    if (derived) {
      return {
        index: derived.index,
        rowById: derived.rowById,
        coloByRowId: derived.coloByRowId,
        roleOf: (a) => derived.roleByDesign.get(a.designId) ?? assignmentRole(lib, designs, a),
        crossPower: derived.crossPowerMap,
        labelCounts: derived.labelCounts,
      };
    }
    return buildFallbackRackPanelIndex(lib, designs, layout);
  }, [derived, lib, designs, layout]);

  const groupCacheRef = useRef<{
    lib: Library;
    designs: DesignLookup;
    layout: DcLayout;
    byRole: Partial<Record<InfraRole, ReadonlyMap<string, InfraGroup>>>;
  }>(undefined);

  // One tile covered by a rack: edit that rack.
  const single = selection.kind === 'tile' && selection.tiles.length === 1 ? selection.tiles[0] : undefined;
  const assignment = selection.kind === 'assignment'
    ? selection.ids.length === 1
      ? rackData.index.byId.get(selection.ids[0]!)
      : undefined
    : single &&
      assignmentAt(
        lib,
        designs,
        layout,
        single.rowId,
        single.tile,
        rackData.index.byRow.get(single.rowId),
      );

  const infraRole: InfraRole | undefined = (() => {
    if (!assignment) return undefined;
    const r = rackData.roleOf(assignment);
    return r === 'power' || r === 'cdu' ? r : undefined;
  })();

  const getInfraGroup = (role: InfraRole, infraId: string): InfraGroup | undefined => {
    if (derived) {
      return role === 'power' ? derived.powerGroupByInfraId.get(infraId) : derived.cduGroupByInfraId.get(infraId);
    }
    let cache = groupCacheRef.current;
    if (!cache || cache.lib !== lib || cache.designs !== designs || cache.layout !== layout) {
      cache = { lib, designs, layout, byRole: {} };
      groupCacheRef.current = cache;
    }
    let map = cache.byRole[role];
    if (!map) {
      const next = new Map<string, InfraGroup>();
      for (const g of infraGroups(lib, designs, layout, role)) {
        for (const id of g.infraIds) next.set(id, g);
      }
      map = next;
      cache.byRole[role] = map;
    }
    return map.get(infraId);
  };

  if (selection.kind === 'assignment' && selection.ids.length > 1) {
    return <RacksPanel lib={lib} designs={designs} rackData={rackData} derived={derived} ids={selection.ids} />;
  }

  if (assignment) {
    const d = designs(assignment.designId);
    const m = d && (derived?.designMetrics.get(assignment.designId) ?? computeRackMetrics(lib, d));
    const crossW = m ? (rackData.crossPower.get(assignment.id) ?? 0) : 0;
    const width = derived?.designWidths.get(assignment.designId) ?? tileWidthOf(lib, d);
    return (
      <div className="card">
        <ValidatedTextField
          key={`label:${assignment.id}`}
          label="Rack label"
          value={assignment.label}
          validate={(v) => validateRackLabelFast(rackData.labelCounts, assignment.label, v)}
          onChange={(v) => editor.relabel(assignment.id, v)}
        />
        <p className="muted">{`${d ? `${d.abbr} · ${d.name}` : assignment.designId} · tiles ${formatTiles(assignment.startTile + 1)}–${formatTiles(assignment.startTile + width)} · ${m ? formatPower(m.typicalW + crossW) : ''}`}</p>
        {infraRole && (
          <ServesEditor
            key={`serves:${assignment.id}`}
            lib={lib}
            designs={designs}
            layout={layout}
            editor={editor}
            infra={assignment}
            role={infraRole}
            rackData={rackData}
            group={getInfraGroup(infraRole, assignment.id)}
          />
        )}
      </div>
    );
  }
  if (selection.kind !== 'tile') return null;
  const sel: TileSelection = selection;
  const free = sel.tiles.filter(
    (t) => !assignmentAt(lib, designs, layout, t.rowId, t.tile, rackData.index.byRow.get(t.rowId)),
  );
  const rowName = (id: string) => displayRowName(rackData.rowById.get(id), id);
  const title = sel.tiles.length === 1
    ? `${rowName(sel.tiles[0]!.rowId)} · tile ${sel.tiles[0]!.tile + 1}`
    : `${sel.tiles.length} tiles selected · ${free.length} free`;
  return (
    <div className="card">
      <strong>{title}</strong>
      <p className="muted">Ctrl-click tiles to add or remove them; Shift-click selects the run from the last tile in that row.</p>
    </div>
  );
}

/** Several racks selected: list them. */
function RacksPanel({
  lib,
  designs,
  rackData,
  derived,
  ids,
}: {
  lib: Library;
  designs: DesignLookup;
  rackData: RackPanelIndex;
  derived?: LayoutDerived;
  ids: string[];
}) {
  const idSet = new Set(ids);
  const metricsByDesign = new Map<string, RackMetrics>();
  const racks: RackAssignment[] = [];
  let kw = 0;
  for (const id of idSet) {
    const a = rackData.index.byId.get(id);
    if (!a) continue;
    racks.push(a);
    let rm = derived?.designMetrics.get(a.designId) ?? metricsByDesign.get(a.designId);
    if (!rm) {
      const d = designs(a.designId);
      if (d) {
        rm = computeRackMetrics(lib, d);
        metricsByDesign.set(a.designId, rm);
      }
    }
    if (rm) kw += rm.typicalW + (rackData.crossPower.get(a.id) ?? 0);
  }
  return (
    <div className="card">
      <strong>{`${racks.length} racks selected · ${formatPower(kw)}`}</strong>
      <p className="muted">{racks.map((a) => displayRackLabel(a, rackData.rowById.get(a.rowId), rackData.coloByRowId.get(a.rowId))).join(', ')}</p>
      <p className="muted">Ctrl/Shift-click racks to add or remove them.</p>
    </div>
  );
}
