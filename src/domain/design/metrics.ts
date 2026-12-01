import { cableAssemblyPowerW, cablePowerWPerEnd, opticPowerW } from '../items/variants';
import { isCoolingCategory, traitsOf } from '../device/categories';
import { powerInletGroup } from '../device/ports';
import type { DeviceDefinition } from '../device/types';
import type { Library } from '../library/library';
import { formatPower, unitsIn } from '../units';
import type { CableEndpoint, RackDesign } from './types';
import { cableRunEndOrientation, effectiveLengthM, isCompatibleCableRun } from './cabling';
import { activeCableW, opticCounts, placementPortCableProblems } from './optics';
import { basePlacementId, isUnmountedPlacement, placementProblem } from './placement';
import { placedDevice, repeatCount } from './sizing';
import { memoByDesign } from './memo';
import { bomItem, cableRunItem } from './bom-items';

const POWER_EPS = 1e-9;

/**
 * True when `device` is an active IT consumer powered from a rack busbar rather than cordable AC PSU inlets:
 * excludes power suppliers (`pdu`, `power-shelf`, `dc-pdu`), cooling units (`cdu`, `chiller`), passive fillers,
 * and passive patch panels / fiber housings, and requires `powerInletGroup(device) === undefined` (`psus` omitted,
 * `psus.count === 0`, or `psus.inlet` naming a busbar).
 */
export function isBusbarFedDevice(device: DeviceDefinition): boolean {
  const traits = traitsOf(device.category);
  if (
    traits.suppliesPower ||
    traits.filler ||
    isCoolingCategory(device.category) ||
    device.category === 'patch-panel'
  ) {
    return false;
  }
  return !powerInletGroup(device);
}

/** True when `device` supplies DC busbar power (`power-shelf` or a supplier with a `Busbar` inlet). */
export function suppliesBusbarPower(device: DeviceDefinition): boolean {
  if (!traitsOf(device.category).suppliesPower) return false;
  return device.category === 'power-shelf' || Boolean(device.psus && /busbar/i.test(device.psus.inlet));
}

export interface RackPowerSplit {
  busbarMaxW: number;
  cordMaxW: number;
  busbarSupplyCapacityW: number;
  cordSupplyCapacityW: number;
}

export interface RackMetrics extends RackPowerSplit {
  totalUnits: number;
  usedUnits: number;
  typicalW: number;
  maxW: number;
  busbarTypicalW: number;
  cordTypicalW: number;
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

export function hasSupplyCapacityOverload(split: RackPowerSplit): boolean {
  const busbarOver =
    split.busbarSupplyCapacityW > 0 && split.busbarMaxW > split.busbarSupplyCapacityW + POWER_EPS;
  const cordOver =
    split.cordSupplyCapacityW > 0 && split.cordMaxW > split.cordSupplyCapacityW + POWER_EPS;
  return busbarOver || cordOver;
}

export function isRackPowerWarning(warning: string): boolean {
  return (
    warning.startsWith('Max power ') ||
    warning.startsWith('Max AC power ') ||
    warning.startsWith('Max busbar power ')
  );
}

/** Rack max-power and medium-specific supply-capacity warnings (0 rating / capacity = unrated / external). */
export function rackPowerWarnings(
  maxW: number,
  rackMaxPowerW: number,
  supplyCapacityW: number,
  split?: RackPowerSplit,
): string[] {
  const out: string[] = [];
  if (rackMaxPowerW > 0 && maxW > rackMaxPowerW + POWER_EPS) {
    out.push(`Max power ${formatPower(maxW)} exceeds rack rating ${formatPower(rackMaxPowerW)}`);
  }
  if (!split) {
    if (supplyCapacityW > 0 && maxW > supplyCapacityW + POWER_EPS) {
      out.push(`Max power ${formatPower(maxW)} exceeds supply capacity ${formatPower(supplyCapacityW)}`);
    }
    return out;
  }
  const hasBusbar = split.busbarMaxW > POWER_EPS || split.busbarSupplyCapacityW > 0;
  const hasCord = split.cordMaxW > POWER_EPS || split.cordSupplyCapacityW > 0;
  const mixed = hasBusbar && hasCord;
  if (split.busbarSupplyCapacityW > 0 && split.busbarMaxW > split.busbarSupplyCapacityW + POWER_EPS) {
    out.push(
      `${mixed ? 'Max busbar power' : 'Max power'} ${formatPower(split.busbarMaxW)} exceeds supply capacity ${formatPower(split.busbarSupplyCapacityW)}`,
    );
  }
  if (split.cordSupplyCapacityW > 0 && split.cordMaxW > split.cordSupplyCapacityW + POWER_EPS) {
    out.push(
      `${mixed ? 'Max AC power' : 'Max power'} ${formatPower(split.cordMaxW)} exceeds supply capacity ${formatPower(split.cordSupplyCapacityW)}`,
    );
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
    busbarTypicalW: 0,
    busbarMaxW: 0,
    cordTypicalW: 0,
    cordMaxW: 0,
    supplyCapacityW: 0,
    busbarSupplyCapacityW: 0,
    cordSupplyCapacityW: 0,
    rackMaxPowerW: rack?.maxPowerW ?? 0,
    deviceWeightKg: 0,
    totalWeightKg: (rack?.emptyWeightKg ?? 0) + (rack?.sideElements.reduce((n, e) => n + e.weightKg, 0) ?? 0),
    maxLoadKg: rack?.maxLoadKg ?? 0,
    deviceCount: 0,
    coolingCapacityKw: 0,
    warnings: [],
  };
  if (!rack) m.warnings.push(`Unknown rack template "${design.templateId}"`);

  const busbarPlacementIds = new Set<string>();
  const addConsumerPower = (busbar: boolean, typW: number, maxW: number) => {
    m.typicalW += typW;
    m.maxW += maxW;
    if (busbar) {
      m.busbarTypicalW += typW;
      m.busbarMaxW += maxW;
    } else {
      m.cordTypicalW += typW;
      m.cordMaxW += maxW;
    }
  };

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
    const busbarConsumer = isBusbarFedDevice(device);
    if (busbarConsumer) busbarPlacementIds.add(p.id);
    const cooling = isCoolingCategory(device.category) ? device.cooling : undefined;
    const pumpW = cooling?.pumpW ?? 0;
    const devTypicalW = device.power.typicalW + pumpW;
    const devMaxW = Math.max(devTypicalW, device.power.maxW + pumpW);
    addConsumerPower(busbarConsumer, devTypicalW, devMaxW);
    if (!problem) {
      m.coolingCapacityKw += cooling?.capacityKw ?? 0;
      if (traitsOf(device.category).suppliesPower) {
        const capW = device.power.capacityW ?? 0;
        m.supplyCapacityW += capW;
        if (suppliesBusbarPower(device)) m.busbarSupplyCapacityW += capW;
        else m.cordSupplyCapacityW += capW;
      }
    }
    m.deviceWeightKg += device.weightKg;
    for (const [opticId, n] of opticCounts(lib, device, p)) {
      const optic = lib.optics.get(opticId);
      if (!optic) continue;
      const w = opticPowerW(bomItem(lib, design, optic.id), optic);
      const opticW = w * n;
      addConsumerPower(busbarConsumer, opticW, opticW);
      m.deviceWeightKg += (optic.weightKg ?? 0) * n;
    }
    const cableW = activeCableW(lib, design, device, p);
    addConsumerPower(busbarConsumer, cableW, cableW);
  }
  const busbarSideShareW = (ends: readonly CableEndpoint[], sideW: number): number => {
    if (!ends.length || sideW === 0) return 0;
    let busbarEnds = 0;
    for (const e of ends) {
      if (busbarPlacementIds.has(basePlacementId(e.placementId))) busbarEnds += 1;
    }
    return (busbarEnds * sideW) / ends.length;
  };
  for (const c of design.cables) {
    if (!isCompatibleCableRun(lib, design, c)) continue;
    const media = lib.cableMedia.get(c.mediaId);
    if (!media) continue;
    const len = effectiveLengthM(lib, design, c);
    if (len <= 0) continue;
    const { item: cv } = cableRunItem(lib, design, c, len);
    const runW = cableAssemblyPowerW(cv, media) * c.quantity;
    if (runW === 0) continue;
    const perEndW = cablePowerWPerEnd(cv, media) * c.quantity;
    const { fromSide, toSide } = cableRunEndOrientation(lib, design, c);
    const busbarRunW =
      busbarPlacementIds.size > 0
        ? busbarSideShareW(c.from, perEndW * media.ends[fromSide].count) +
          busbarSideShareW(c.to, perEndW * media.ends[toSide].count)
        : 0;
    const cordRunW = runW - busbarRunW;
    m.typicalW += runW;
    m.maxW += runW;
    m.busbarTypicalW += busbarRunW;
    m.busbarMaxW += busbarRunW;
    m.cordTypicalW += cordRunW;
    m.cordMaxW += cordRunW;
  }
  m.totalWeightKg += m.deviceWeightKg;

  // A 0 rating / load limit means "not rated" (e.g. a sidecar frame whose device carries everything).
  m.warnings.push(...rackPowerWarnings(m.maxW, m.rackMaxPowerW, m.supplyCapacityW, m));
  if (rack && rack.maxLoadKg > 0 && m.deviceWeightKg > rack.maxLoadKg)
    m.warnings.push(`Payload ${m.deviceWeightKg.toFixed(0)} kg exceeds rated load ${rack.maxLoadKg} kg`);
  return m;
}
