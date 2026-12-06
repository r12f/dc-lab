import { useMemo, useState } from 'react';
import type { Library } from '../../domain/library/library';
import type { RackDesign } from '../../domain/design/types';
import { computeRackMetrics } from '../../domain/design/metrics';
import { formatTiles, tileWidthOf } from '../../domain/layout/tiles';
import { formatPower } from '../../domain/units';
import { buildTree, matchesFilter, type SidebarItem, type TreeNode } from '../../ui/sidebar-tree';
import { Button } from '../../ui/button';

/** Drag payload: the rack design id, dropped on a row tile. */
export const RACK_DRAG_TYPE = 'application/x-dclab-rack';

interface Props {
  lib: Library;
  designs: RackDesign[];
  /** Palette rack picked by click (offered for Assign). */
  picked?: string;
  onPick(id: string | undefined): void;
  /** Free tiles currently selected on the plan. */
  freeTiles: number;
  /** Racks of the picked design that will fit into the selected tiles. */
  assignableRacks: number;
  onAssign(designId: string): { error: boolean; lines: string[] };
}

interface PaletteTreeProps {
  node: TreeNode;
  depth: number;
  q: string;
  closed: ReadonlySet<string>;
  designById: ReadonlyMap<string, RackDesign>;
  picked?: string;
  onToggle(key: string): void;
  onPickItem(id: string | undefined): void;
}

function PaletteTree({ node, depth, q, closed, designById, picked, onToggle, onPickItem }: PaletteTreeProps) {
  return (
    <>
      {node.folders.map((f) => {
        const open = !!q || !closed.has(f.key);
        return (
          <div key={f.key}>
            <div className="tree-folder" style={{ paddingLeft: 12 + depth * 12 }} onClick={() => onToggle(f.key)}>
              <span className="caret">{open ? '▾' : '▸'}</span>
              <span className="sidebar-item-name">{f.label}</span>
              <span className="badge">{f.items.length}</span>
            </div>
            {open && (
              <PaletteTree
                node={f}
                depth={depth + 1}
                q={q}
                closed={closed}
                designById={designById}
                picked={picked}
                onToggle={onToggle}
                onPickItem={onPickItem}
              />
            )}
          </div>
        );
      })}
      {node.items.map((i) => {
        const d = designById.get(i.id);
        if (!d) return null;
        const on = d.id === picked;
        return (
          <div key={d.id} className={`palette-item${on ? ' active' : ''}`} style={{ paddingLeft: 12 + depth * 12 }} draggable
            onDragStart={(e) => { e.dataTransfer.setData(RACK_DRAG_TYPE, d.id); e.dataTransfer.effectAllowed = 'copy'; }}
            onClick={() => onPickItem(on ? undefined : d.id)}
            title="Drag onto a row tile, or select tiles on the plan, click here and Assign">
            <span className="caret" />
            <span className="sidebar-item-name">{`${d.abbr} · ${d.name.trim() || d.id}`}</span>
            <span className="badge">{i.badge}</span>
          </div>
        );
      })}
    </>
  );
}

/**
 * Rack palette (like the Rack Designer's device palette): every rack design, grouped by rack template. Drag a rack
 * onto a row tile, or select tiles on the plan, click a rack here and press Assign.
 */
export function RackPalette({ lib, designs, picked, onPick, freeTiles, assignableRacks, onAssign }: Props) {
  const [q, setQ] = useState('');
  const [closed, setClosed] = useState<Set<string>>(new Set());
  const [msg, setMsg] = useState<{ error: boolean; lines: string[] }>();
  const designById = useMemo(() => new Map(designs.map((d) => [d.id, d])), [designs]);
  const baseItems: SidebarItem[] = useMemo(
    () =>
      designs.map((d) => ({
        id: d.id,
        name: d.name.trim() || d.id,
        path: [
          lib.racks.get(d.templateId)?.name ??
            (d.templateId ? `${d.templateId} (missing)` : 'Missing rack template'),
        ],
        keywords: `${d.abbr} ${d.id}`,
        badge: `${formatTiles(tileWidthOf(lib, d))}T · ${formatPower(computeRackMetrics(lib, d).typicalW)}`,
      })),
    [lib, designs],
  );
  const tree = useMemo(
    () => buildTree(q ? baseItems.filter((i) => matchesFilter(i, q)) : baseItems),
    [baseItems, q],
  );
  const toggle = (key: string) => setClosed((s) => { const n = new Set(s); if (n.has(key)) n.delete(key); else n.add(key); return n; });
  const pickedDesign = picked ? designById.get(picked) : undefined;
  const handlePickItem = (nextId: string | undefined) => {
    onPick(nextId);
    setMsg(undefined);
  };

  return (
    <div className="palette">
      <div className="sidebar-group-title">Rack palette</div>
      <input placeholder="Filter racks…" value={q} onChange={(e) => setQ(e.target.value)} />
      {/* Assign line is always laid out so the list never moves when it appears. */}
      <div className="palette-action" style={{ visibility: pickedDesign ? 'visible' : 'hidden' }}>
        <Button variant="primary" disabled={!pickedDesign || assignableRacks === 0}
          title={
            assignableRacks
              ? `Assign ${pickedDesign?.name ?? ''} to the selected tiles`
              : freeTiles
                ? `No room for ${pickedDesign?.name ?? 'this rack'} in the selected tiles`
                : 'Select free tiles on the plan'
          }
          onClick={() => pickedDesign && setMsg(onAssign(pickedDesign.id))}>
          {assignableRacks > 1 ? `Assign ${assignableRacks} racks` : 'Assign rack'}
        </Button>
        <span className="muted">
          {assignableRacks
            ? `${freeTiles} free tile${freeTiles === 1 ? '' : 's'} selected`
            : freeTiles
              ? 'no room in selected tiles'
              : 'select tiles on the plan'}
        </span>
      </div>
      {msg && msg.lines.map((l, i) => <p key={i} className={`pad ${msg.error ? 'error' : 'muted'}`}>{l}</p>)}
      <div className="palette-list">
        {designs.length === 0 ? (
          <p className="muted pad">Create a rack design in Rack Designer first.</p>
        ) : (
          <PaletteTree
            node={tree}
            depth={0}
            q={q}
            closed={closed}
            designById={designById}
            picked={picked}
            onToggle={toggle}
            onPickItem={handlePickItem}
          />
        )}
      </div>
    </div>
  );
}
