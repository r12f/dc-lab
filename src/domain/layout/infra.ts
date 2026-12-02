import type { Library } from '../library/library';
import { computeRackMetrics, type RackMetrics } from '../design/metrics';
import { rackRole, type RackRole } from '../rack/types';
import { formatPower } from '../units';
import { buildRowMaps, type DcLayout, type RackAssignment } from './types';
import { displayRackLabel } from './assign';
import { crossCablePowerSplitByAssignment } from './cross-cables';
import { spanOf, type DesignLookup } from './tiles';

const EPS = 1e-9;

/** Racks that serve adjacent IT racks (chillers serve the hot aisle instead). */
export type InfraRole = Exclude<RackRole, 'it' | 'chiller'>;

/** Role of an assigned rack: from its design's rack template kind. */
export function assignmentRole(lib: Library, designs: DesignLookup, a: RackAssignment): RackRole {
  const d = designs(a.designId);
  const t = d && lib.racks.get(d.templateId);
  return t ? rackRole(t.kind) : 'it';
}

export interface ReadonlyAssignmentIndex {
  readonly byId: ReadonlyMap<string, RackAssignment>;
  readonly byRow: ReadonlyMap<string, readonly RackAssignment[]>;
}

export interface AssignmentIndex {
  byId: Map<string, RackAssignment>;
  byRow: Map<string, RackAssignment[]>;
}

export function buildAssignmentIndex(layout: DcLayout): AssignmentIndex {
  const byId = new Map<string, RackAssignment>();
  const byRow = new Map<string, RackAssignment[]>();
  for (const a of layout.assignments) {
    byId.set(a.id, a);
    let list = byRow.get(a.rowId);
    if (!list) {
      list = [];
      byRow.set(a.rowId, list);
    }
    list.push(a);
  }
  for (const list of byRow.values()) {
    list.sort((a, b) => a.startTile - b.startTile);
  }
  return { byId, byRow };
}

/**
 * IT racks a power / CDU rack serves. Explicit `serves` wins (unknown or non-IT ids dropped); otherwise the
 * adjacent IT racks in its row: walking outward both ways over touching racks, skipping infra racks of the
 * other role, stopping at a gap or at another rack of the same role.
 */
export function memoizeDesigns(designs: DesignLookup): DesignLookup {
  const cache = new Map<string, ReturnType<DesignLookup>>();
  return (id: string) => {
    if (cache.has(id)) return cache.get(id);
    const d = designs(id);
    cache.set(id, d);
    return d;
  };
}

function servedRacksWithRole(
  lib: Library,
  designs: DesignLookup,
  roleOf: (a: RackAssignment) => RackRole,
  layout: DcLayout,
  infra: RackAssignment,
  index?: ReadonlyAssignmentIndex,
): RackAssignment[] {
  const role = roleOf(infra);
  if (role === 'it' || role === 'chiller') return [];
  if (infra.serves) {
    const out: RackAssignment[] = [];
    for (let k = 0; k < infra.serves.length; k++) {
      const id = infra.serves[k];
      const a = index ? index.byId.get(id) : layout.assignments.find((x) => x.id === id);
      if (a && roleOf(a) === 'it') out.push(a);
    }
    return out;
  }
  const row = index
    ? (index.byRow.get(infra.rowId) ?? [])
    : layout.assignments.filter((a) => a.rowId === infra.rowId).sort((a, b) => a.startTile - b.startTile);
  const i = row.findIndex((a) => a.id === infra.id);
  const out: RackAssignment[] = [];
  for (const dir of [-1, 1]) {
    let prev = infra;
    for (let j = i + dir; j >= 0 && j < row.length; j += dir) {
      const a = row[j];
      const [p, q] = dir > 0 ? [spanOf(lib, designs, prev), spanOf(lib, designs, a)] : [spanOf(lib, designs, a), spanOf(lib, designs, prev)];
      if (Math.abs(p.end - q.start) > EPS) break;
      const r = roleOf(a);
      if (r === role) break;
      if (r === 'it') out.push(a);
      prev = a;
    }
  }
  return out.sort((a, b) => a.startTile - b.startTile);
}

export function servedRacks(
  lib: Library,
  rawDesigns: DesignLookup,
  layout: DcLayout,
  infra: RackAssignment,
  index?: ReadonlyAssignmentIndex,
): RackAssignment[] {
  const designs = memoizeDesigns(rawDesigns);
  const roleByDesign = new Map<string, RackRole>();
  const roleOf = (a: RackAssignment): RackRole => {
    let r = roleByDesign.get(a.designId);
    if (!r) {
      r = assignmentRole(lib, designs, a);
      roleByDesign.set(a.designId, r);
    }
    return r;
  };
  return servedRacksWithRole(lib, designs, roleOf, layout, infra, index);
}

export interface InfraGroup {
  role: InfraRole;
  /** Power / CDU racks pooled because they serve overlapping IT racks. */
  infraIds: string[];
  itIds: string[];
  /** Supply (power shelves) or cooling (CDUs) capacity, kW. */
  capacityKw: number;
  /** Max power of the served IT racks, kW (heat to remove = power drawn). */
  loadKw: number;
  ok: boolean;
}

/**
 * Groups for one role: power/CDU racks that serve a common IT rack are pooled (union-find), and each group's
 * capacity is checked against the max power of the IT racks it serves.
 */
export function infraGroups(
  lib: Library,
  rawDesigns: DesignLookup,
  layout: DcLayout,
  role: InfraRole,
  index = buildAssignmentIndex(layout),
): InfraGroup[] {
  const designs = memoizeDesigns(rawDesigns);
  const metrics = new Map<string, RackMetrics>();
  const roleByDesign = new Map<string, RackRole>();
  const roleOf = (a: RackAssignment): RackRole => {
    let r = roleByDesign.get(a.designId);
    if (!r) {
      r = assignmentRole(lib, designs, a);
      roleByDesign.set(a.designId, r);
    }
    return r;
  };
  const m = (a: RackAssignment) => {
    if (!metrics.has(a.designId)) { const d = designs(a.designId); if (d) metrics.set(a.designId, computeRackMetrics(lib, d)); }
    return metrics.get(a.designId);
  };
  const infra = layout.assignments.filter((a) => roleOf(a) === role);
  if (infra.length === 0) return [];
  const parent = new Map(infra.map((a) => [a.id, a.id]));
  const find = (x: string): string => {
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r)!;
    let cur = x;
    while (parent.get(cur) !== r) {
      const next = parent.get(cur)!;
      parent.set(cur, r);
      cur = next;
    }
    return r;
  };
  const served = new Map(infra.map((a) => [a.id, servedRacksWithRole(lib, designs, roleOf, layout, a, index)]));
  const owner = new Map<string, string>();
  for (const a of infra) {
    for (const it of served.get(a.id)!) {
      const o = owner.get(it.id);
      if (o) parent.set(find(a.id), find(o));
      else owner.set(it.id, a.id);
    }
  }
  const groups = new Map<string, { group: InfraGroup; itSet: Set<string>; capacityW: number }>();
  for (const a of infra) {
    const root = find(a.id);
    let entry = groups.get(root);
    if (!entry) {
      entry = { group: { role, infraIds: [], itIds: [], capacityKw: 0, loadKw: 0, ok: true }, itSet: new Set(), capacityW: 0 };
      groups.set(root, entry);
    }
    const { group: g, itSet } = entry;
    g.infraIds.push(a.id);
    const rm = m(a);
    entry.capacityW += role === 'power' ? (rm?.busbarSupplyCapacityW ?? 0) : (rm?.coolingCapacityKw ?? 0) * 1000;
    for (const it of served.get(a.id)!) {
      if (!itSet.has(it.id)) {
        itSet.add(it.id);
        g.itIds.push(it.id);
      }
    }
  }
  const crossPower = crossCablePowerSplitByAssignment(lib, designs, layout);
  const out: InfraGroup[] = [];
  for (const { group: g, capacityW } of groups.values()) {
    g.capacityKw = capacityW / 1000;
    const loadW = g.itIds.reduce((n, id) => {
      const a = index.byId.get(id);
      if (!a) return n;
      const rm = m(a);
      const cross = crossPower.get(a.id);
      if (role === 'power') {
        const busbarDemandW = (rm?.busbarMaxW ?? 0) + (cross?.busbarW ?? 0);
        const inRackBusbarSupplyW = rm?.busbarSupplyCapacityW ?? 0;
        return n + Math.max(0, busbarDemandW - inRackBusbarSupplyW);
      }
      return n + (rm?.maxW ?? 0) + (cross?.totalW ?? 0);
    }, 0);
    g.loadKw = loadW / 1000;
    g.ok = g.capacityKw + EPS >= g.loadKw;
    out.push(g);
  }
  return out;
}

/** Warnings for under-sized power / cooling groups and sidecars serving nothing. */
export function infraWarnings(
  lib: Library,
  designs: DesignLookup,
  layout: DcLayout,
  index = buildAssignmentIndex(layout),
): string[] {
  const { rowById, coloByRowId } = buildRowMaps(layout);
  const label = (id: string) => {
    const a = index.byId.get(id);
    return a ? displayRackLabel(a, rowById.get(a.rowId), coloByRowId.get(a.rowId)) : id;
  };
  const out: string[] = [];
  for (const role of ['power', 'cdu'] as const) {
    const what = role === 'power' ? 'supply' : 'cooling';
    for (const g of infraGroups(lib, designs, layout, role, index)) {
      const names = g.infraIds.map(label).join(' + ');
      if (g.itIds.length === 0) out.push(`${names}: serves no IT rack`);
      else if (!g.ok) {
        out.push(`${names}: ${what} ${formatPower(g.capacityKw * 1000)} < ${formatPower(g.loadKw * 1000)} max of ${g.itIds.map(label).join(', ')}`);
      }
    }
  }
  return out;
}
