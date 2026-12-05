import type { Library } from '../../domain/library/library';
import { buildRowMaps, type DcLayout, type RackAssignment } from '../../domain/layout/types';
import type { LayoutDerived } from '../../domain/layout/derived';
import { displayRackLabel, rackLabelProblem } from '../../domain/layout/assign';
import { crossCablePowerSplitByAssignment } from '../../domain/layout/cross-cables';
import { assignmentProblem, formatTiles, tileWidthOf, type DesignLookup } from '../../domain/layout/tiles';
import { assignmentDesignWarnings, rackDesignCableWarnings } from '../../domain/design/issues';
import { computeRackMetrics } from '../../domain/design/metrics';
import { isUnmountedPlacement } from '../../domain/design/placement';
import { traitsOf } from '../../domain/device/categories';
import { formatPower, formatWeight } from '../../domain/units';
import { placedDevice, repeatCount } from '../../domain/design/sizing';

/** Multi-line summary of an assigned rack, shown as a hover tooltip. */
export function rackSummary(
  lib: Library,
  designs: DesignLookup,
  a: RackAssignment,
  layout?: DcLayout,
  derived?: LayoutDerived,
): string[] {
  const maps = !derived && layout ? buildRowMaps(layout) : undefined;
  const row = derived ? derived.rowById.get(a.rowId) : maps?.rowById.get(a.rowId);
  const colo = derived ? derived.coloByRowId.get(a.rowId) : maps?.coloByRowId.get(a.rowId);
  const shownLabel = displayRackLabel(a, row, colo);
  const design = designs(a.designId);
  if (!design) return [shownLabel, `Unknown design ${a.designId}`];
  const rack = lib.racks.get(design.templateId);
  const m = derived?.designMetrics.get(a.designId) ?? computeRackMetrics(lib, design);
  const crossDelta = derived
    ? derived.crossPowerSplitMap.get(a.id)
    : layout
      ? crossCablePowerSplitByAssignment(lib, designs, layout).get(a.id)
      : undefined;
  const crossW = crossDelta?.totalW ?? 0;
  const totalMaxW = m.maxW + crossW;
  const cableWarns = derived?.designCableWarnings.get(a.designId) ?? rackDesignCableWarnings(lib, design);
  const baseWarnings = assignmentDesignWarnings(m, cableWarns, crossDelta ?? 0);
  const rowAssignments = derived ? derived.index.byRow.get(a.rowId) : undefined;
  const locProblem =
    (layout || rowAssignments) && row
      ? assignmentProblem(lib, designs, layout, row, a.startTile, a.designId, a.id, rowAssignments)
      : undefined;
  const trimmed = a.label.trim();
  const nameProblem = !trimmed
    ? 'Rack label cannot be empty'
    : derived
      ? (derived.labelCounts.get(trimmed) ?? 0) > 1
        ? `Rack label "${trimmed}" is already used`
        : undefined
      : layout
        ? rackLabelProblem(layout, a.id, a.label)
        : undefined;
  const warnings = [
    ...(locProblem ? [locProblem] : []),
    ...(nameProblem ? [nameProblem] : []),
    ...baseWarnings,
  ];
  const tiles = derived?.designWidths.get(a.designId) ?? tileWidthOf(lib, design);
  const counts = new Map<string, number>();
  for (const p of design.placements) {
    if (isUnmountedPlacement(lib, design, p)) continue;
    const d = placedDevice(lib, design, p);
    if (d && traitsOf(d.category).filler === 'reserved') continue;
    const name = d?.name ?? p.deviceId;
    const n = d ? repeatCount(d, p.repeat, p.mount) : 1;
    counts.set(name, (counts.get(name) ?? 0) + n);
  }
  return [
    `${shownLabel} — ${design.abbr} · ${design.name}`,
    `${rack?.name ?? design.templateId} · ${formatTiles(tiles)} tile(s) from #${formatTiles(a.startTile + 1)}`,
    `Units ${m.usedUnits}/${m.totalUnits} · ${m.deviceCount} device(s)`,
    `Power ${formatPower(m.typicalW + crossW)} typ / ${formatPower(totalMaxW)} max`,
    `Weight ${formatWeight(m.totalWeightKg)}`,
    ...[...counts].map(([n, c]) => `  ${c}× ${n}`),
    ...warnings.map((w) => `⚠ ${w}`),
  ];
}
