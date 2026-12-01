import { cableAssemblyPowerW, opticPowerW } from '../items/variants';
import { isCoolingCategory, traitsOf } from '../device/categories';
import type { Library } from '../library/library';
import { formatPower, unitsIn } from '../units';
import type { RackDesign } from './types';
import { effectiveLengthM, isCompatibleCableRun } from './cabling';
import { activeCableW, opticCounts, placementPortCableProblems } from './optics';
import { isUnmountedPlacement, placementProblem } from './placement';
import { placedDevice, repeatCount } from './sizing';
import { memoByDesign } from './memo';
import { bomItem, cableRunItem } from './bom-items';

export interface RackMetrics {
  totalUnits: number;
  usedUnits: number;
  typicalW: number;
  maxW: number;
  supplyCapacityW: number;
  rackMaxPowerW: number;
  deviceWeightKg: number;
  totalWeightKg: number;
  maxLoadKg: number;
  deviceCount: number;
  /** Sum of CDU cooling capacity (kW). */
  coolingCapacityKw: number;
  warnings: string[];
}

/** Rack max-power capacity warnings (0 rating / capacity = unrated). */
export function rackPowerWarnings(maxW: number, rackMaxPowerW: number, supplyCapacityW: number): string[] {
  const out: string[] = [];
  if (rackMaxPowerW > 0 && maxW > rackMaxPowerW) {
    out.push(`Max power ${formatPower(maxW)} exceeds rack rating ${formatPower(rackMaxPowerW)}`);
  }
  if (supplyCapacityW > 0 && maxW > supplyCapacityW) {
    out.push(`Max power ${formatPower(maxW)} exceeds supply capacity ${formatPower(supplyCapacityW)}`);
  }
  return out;
}
export const computeRackMetrics = memoByDesign(rackMetrics);

function rackMetrics(lib: Library, design: RackDesign): RackMetrics {
  const rack = lib.racks.get(design.templateId);
  const m: RackMetrics = {
    totalUnits: rack?.units ?? 0,
    usedUnits: 0,
    typicalW: 0,
    maxW: 0,
    supplyCapacityW: 0,
    rackMaxPowerW: rack?.maxPowerW ?? 0,
    deviceWeightKg: 0,
    totalWeightKg: (rack?.emptyWeightKg ?? 0) + (rack?.sideElements.reduce((n, e) => n + e.weightKg, 0) ?? 0),
    maxLoadKg: rack?.maxLoadKg ?? 0,
    deviceCount: 0,
    coolingCapacityKw: 0,
    warnings: [],
  };
  if (!rack) m.warnings.push(`Unknown rack template "${design.templateId}"`);

  for (const p of design.placements) {
    const device = placedDevice(lib, design, p);
    if (!device) {
      m.warnings.push(`${p.label}: unknown device "${p.deviceId}"`);
      continue;
    }
    const problem = rack ? placementProblem(lib, design, device, p.mount, p.id) : 'Unknown rack template';
    if (rack && problem) m.warnings.push(`${p.label}: ${problem}`);
    if (isUnmountedPlacement(lib, design, p)) continue;
    for (const portProb of placementPortCableProblems(lib, device, p)) {
      m.warnings.push(`${p.label}: ${portProb}`);
    }
    if (traitsOf(device.category).filler !== 'reserved') {
      m.deviceCount += repeatCount(device, p.repeat);
    }
    if (rack && p.mount.kind === 'rack') m.usedUnits += Math.max(1, unitsIn(device.height, rack.unitSystem));
    const cooling = isCoolingCategory(device.category) ? device.cooling : undefined;
    const pumpW = cooling?.pumpW ?? 0;
    const devTypicalW = device.power.typicalW + pumpW;
    const devMaxW = Math.max(devTypicalW, device.power.maxW + pumpW);
    m.typicalW += devTypicalW;
    m.maxW += devMaxW;
    if (!problem) {
      m.coolingCapacityKw += cooling?.capacityKw ?? 0;
      if (traitsOf(device.category).suppliesPower) m.supplyCapacityW += device.power.capacityW ?? 0;
    }
    m.deviceWeightKg += device.weightKg;
    for (const [opticId, n] of opticCounts(lib, device, p)) {
      const optic = lib.optics.get(opticId);
      if (!optic) continue;
      const w = opticPowerW(bomItem(lib, design, optic.id), optic);
      m.typicalW += w * n;
      m.maxW += w * n;
      m.deviceWeightKg += (optic.weightKg ?? 0) * n;
    }
    const cableW = activeCableW(lib, design, device, p);
    m.typicalW += cableW;
    m.maxW += cableW;
  }
  for (const c of design.cables) {
    if (!isCompatibleCableRun(lib, design, c)) continue;
    const media = lib.cableMedia.get(c.mediaId);
    if (!media) continue;
    const len = effectiveLengthM(lib, design, c);
    if (len <= 0) continue;
    const { item: cv } = cableRunItem(lib, design, c, len);
    const runW = cableAssemblyPowerW(cv, media) * c.quantity;
    m.typicalW += runW;
    m.maxW += runW;
  }
  m.totalWeightKg += m.deviceWeightKg;

  // A 0 rating / load limit means "not rated" (e.g. a sidecar frame whose device carries everything).
  m.warnings.push(...rackPowerWarnings(m.maxW, m.rackMaxPowerW, m.supplyCapacityW));
  if (rack && rack.maxLoadKg > 0 && m.deviceWeightKg > rack.maxLoadKg)
    m.warnings.push(`Payload ${m.deviceWeightKg.toFixed(0)} kg exceeds rated load ${rack.maxLoadKg} kg`);
  return m;
}
