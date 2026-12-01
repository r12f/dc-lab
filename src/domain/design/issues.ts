import type { Library } from '../library/library';
import type { RackDesign } from './types';
import { isUnmountedPlacement, placementProblem } from './placement';
import { placementPortCableProblems } from './optics';
import { cableIssues, endpointLabel } from './connectors';
import { computeRackMetrics, isRackPowerWarning, rackPowerWarnings, type RackMetrics } from './metrics';
import { memoByDesign } from './memo';

const EMPTY_WARNINGS: readonly string[] = [];

/** Every problem of a design, attached to what it is about so the elevation can mark it. */
export interface DesignIssues {
  /** placementId -> problems (overlap, does not fit, wrong unit system, side slot…). */
  placements: Map<string, string[]>;
  /** cable run id -> problems (connector mismatch, too many ends, pinned-to-pinned…). */
  cables: Map<string, string[]>;
  /** Rack-wide problems (power over rating / supply, payload over load). */
  rack: string[];
  count: number;
}

/** Every problem of the design; cached per (library, design) snapshot. */
export const designIssues = memoByDesign(computeDesignIssues);

/** Human-readable in-rack cable warnings (`"<from> → <to>: <msg>"`) for a design; cached per (library, design) snapshot. */
export const rackDesignCableWarnings = memoByDesign((lib: Library, design: RackDesign): readonly string[] => {
  if (design.cables.length === 0) return EMPTY_WARNINGS;
  const out: string[] = [];
  for (const run of design.cables) {
    const list = cableIssues(lib, design, run);
    if (list.length === 0) continue;
    const from = run.from.map((e) => endpointLabel(design, e)).join(', ') || '?';
    const to = run.to.map((e) => endpointLabel(design, e)).join(', ') || '?';
    for (const msg of list) out.push(`${from} → ${to}: ${msg}`);
  }
  return out.length > 0 ? out : EMPTY_WARNINGS;
});

export type CrossPowerInput =
  | number
  | {
      readonly totalW: number;
      readonly busbarW: number;
      readonly cordW: number;
    };

/**
 * Active rack-design warnings for a placed rack assignment (placement errors, missing template, rack power/supply/load
 * overloads including optional cross-rack active plug power `cross`, and in-rack cable issues).
 */
export function assignmentDesignWarnings(
  rm: RackMetrics,
  cableWarnings: readonly string[],
  cross: CrossPowerInput = 0,
): readonly string[] {
  const isZero =
    typeof cross === 'number'
      ? cross === 0
      : cross.totalW === 0 && cross.busbarW === 0 && cross.cordW === 0;
  if (isZero) {
    if (rm.warnings.length === 0 && cableWarnings.length === 0) return EMPTY_WARNINGS;
    if (cableWarnings.length === 0) return rm.warnings;
    if (rm.warnings.length === 0) return cableWarnings;
    return [...rm.warnings, ...cableWarnings];
  }
  const totalCrossW = typeof cross === 'number' ? cross : cross.totalW;
  const busbarCrossW =
    typeof cross === 'number'
      ? rm.cordMaxW === 0 && rm.busbarMaxW > 0
        ? cross
        : rm.busbarMaxW === 0
          ? 0
          : (cross * rm.busbarMaxW) / (rm.busbarMaxW + rm.cordMaxW)
      : cross.busbarW;
  const cordCrossW = typeof cross === 'number' ? totalCrossW - busbarCrossW : cross.cordW;
  const powerWarns = rackPowerWarnings(rm.maxW + totalCrossW, rm.rackMaxPowerW, rm.supplyCapacityW, {
    busbarMaxW: rm.busbarMaxW + busbarCrossW,
    cordMaxW: rm.cordMaxW + cordCrossW,
    busbarSupplyCapacityW: rm.busbarSupplyCapacityW,
    cordSupplyCapacityW: rm.cordSupplyCapacityW,
  });
  if (rm.warnings.length === 0) {
    if (powerWarns.length === 0 && cableWarnings.length === 0) return EMPTY_WARNINGS;
    if (cableWarnings.length === 0) return powerWarns;
    if (powerWarns.length === 0) return cableWarnings;
    return [...powerWarns, ...cableWarnings];
  }
  return [
    ...rm.warnings.filter((w) => !isRackPowerWarning(w) && !w.startsWith('Payload ')),
    ...powerWarns,
    ...rm.warnings.filter((w) => w.startsWith('Payload ')),
    ...cableWarnings,
  ];
}

function computeDesignIssues(lib: Library, design: RackDesign): DesignIssues {
  const placements = new Map<string, string[]>();
  const hasRack = Boolean(lib.racks.get(design.templateId));
  for (const p of design.placements) {
    const d = lib.devices.get(p.deviceId);
    const problem = !d
      ? `Unknown device "${p.deviceId}"`
      : hasRack
        ? placementProblem(lib, design, d, p.mount, p.id)
        : undefined;
    const portProblems =
      d && (!hasRack || !isUnmountedPlacement(lib, design, p))
        ? placementPortCableProblems(lib, d, p)
        : [];
    const allProblems = [...(problem ? [problem] : []), ...portProblems];
    if (allProblems.length > 0) placements.set(p.id, allProblems);
  }
  const cables = new Map<string, string[]>();
  for (const c of design.cables) {
    const list = cableIssues(lib, design, c);
    if (list.length) cables.set(c.id, list);
  }
  // Rack-wide: metrics warnings that are not about a single placement.
  const labels = design.placements.map((p) => `${p.label}:`);
  const rack = computeRackMetrics(lib, design).warnings.filter((w) => !labels.some((l) => w.startsWith(l)));
  const count = [...placements.values(), ...cables.values()].reduce((n, l) => n + l.length, 0) + rack.length;
  return { placements, cables, rack, count };
}
