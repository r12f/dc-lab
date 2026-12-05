import type { DeviceDefinition } from '../device/types';
import { isRepeatable, traitsOf } from '../device/categories';
import type { Library } from '../library/library';
import type { RackTemplate } from '../rack/types';
import { withItemSpecs } from '../items/variants';
import { bomItem } from './bom-items';
import type { Mount, Placement, RackDesign } from './types';
import type { UnitSystem } from '../units';

/**
 * Copies stacked in a placement: its `repeat` when the device is repeatable and not mounted in a side-element slot,
 * else 1 (side-element slots hold a single physical device).
 */
export function repeatCount(
  device: {
    category: DeviceDefinition['category'];
    repeatable?: boolean;
    height?: { units: number; system?: UnitSystem };
  },
  repeat?: number,
  mount?: Mount,
): number {
  if (mount && mount.kind !== 'rack') return 1;
  return isRepeatable(device) ? Math.max(1, Math.round(repeat ?? 1)) : 1;
}

/**
 * A repeatable device placed n times over (one placement, n copies stacked): n x the height, power and weight,
 * same name (the BOM counts n of the item). Side-element placements never stack copies (`n = 1`). Fillers also take
 * the rack's unit system (one 1-unit blanking panel item serves RU and OU racks). Other devices are returned unchanged.
 */
export function sizedDevice(
  device: DeviceDefinition,
  rack: RackTemplate | undefined,
  repeat?: number,
  mount?: Mount,
): DeviceDefinition {
  if (!isRepeatable(device)) return device;
  const n = repeatCount(device, repeat, mount);
  const system = traitsOf(device.category).filler ? rack?.unitSystem ?? device.height.system : device.height.system;
  const base = Math.max(1, device.height.units);
  if (n === 1 && system === device.height.system) return device;
  return {
    ...device,
    height: { units: base * n, system },
    weightKg: device.weightKg * n,
    power: { ...device.power, typicalW: device.power.typicalW * n, maxW: device.power.maxW * n,
      ...(device.power.capacityW !== undefined ? { capacityW: device.power.capacityW * n } : {}) },
    ...(device.cooling ? { cooling: { capacityKw: device.cooling.capacityKw * n, pumpW: device.cooling.pumpW * n } } : {}),
  };
}

/** The device of a placement as placed: its BOM item's power / weight, a rack-mounted repeatable device with its copies (x n). */
export function placedDevice(lib: Library, design: RackDesign, p: Placement): DeviceDefinition | undefined {
  const d = lib.devices.get(p.deviceId);
  return d && sizedDevice(withItemSpecs(d, bomItem(lib, design, d.id)), lib.racks.get(design.templateId), p.repeat, p.mount);
}
