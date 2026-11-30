import type { Library } from '../../domain/library/library';
import type { DcLayout, RackAssignment } from '../../domain/layout/types';
import { displayRackLabel, rackLabelProblem } from '../../domain/layout/assign';
import { crossCablePowerByAssignment } from '../../domain/layout/cross-cables';
import { assignmentProblem, formatTiles, tileWidthOf, type DesignLookup } from '../../domain/layout/tiles';
import { computeRackMetrics, rackPowerWarnings } from '../../domain/design/metrics';
import { isUnmountedPlacement } from '../../domain/design/placement';
import { traitsOf } from '../../domain/device/categories';
import { formatPower, formatWeight } from '../../domain/units';
import { placedDevice, repeatCount } from '../../domain/design/sizing';

/** Multi-line summary of an assigned rack, shown as a hover tooltip. */
export function rackSummary(lib: Library, designs: DesignLookup, a: RackAssignment, layout?: DcLayout): string[] {
  const row = layout?.rows.find((x) => x.id === a.rowId);
  const shownLabel = displayRackLabel(a, row);
  const design = designs(a.designId);
  if (!design) return [shownLabel, `Unknown design ${a.designId}`];
  const rack = lib.racks.get(design.templateId);
  const m = computeRackMetrics(lib, design);
  const crossW = layout ? (crossCablePowerByAssignment(lib, designs, layout).get(a.id) ?? 0) : 0;
  const totalMaxW = m.maxW + crossW;
  const baseWarnings = crossW === 0
    ? m.warnings
    : [
        ...m.warnings.filter((w) => !w.startsWith('Max power ') && !w.startsWith('Payload ')),
        ...rackPowerWarnings(totalMaxW, m.rackMaxPowerW, m.supplyCapacityW),
        ...m.warnings.filter((w) => w.startsWith('Payload ')),
      ];
  const locProblem = layout && row ? assignmentProblem(lib, designs, layout, row, a.startTile, a.designId, a.id) : undefined;
  const nameProblem = layout ? rackLabelProblem(layout, a.id, a.label) : (!a.label.trim() ? 'Rack label cannot be empty' : undefined);
  const warnings = [
    ...(locProblem ? [locProblem] : []),
    ...(nameProblem ? [nameProblem] : []),
    ...baseWarnings,
  ];
  const tiles = tileWidthOf(lib, design);
  const counts = new Map<string, number>();
  for (const p of design.placements) {
    if (rack && isUnmountedPlacement(lib, design, p)) continue;
    const d = placedDevice(lib, design, p);
    if (d && traitsOf(d.category).filler === 'reserved') continue;
    const name = d?.name ?? p.deviceId;
    const n = d ? repeatCount(d, p.repeat) : 1;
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
