import { normalizePortGroup } from './ports';
import type { DeviceCategory, DeviceDefinition } from './types';
import type { UnitSystem } from '../units';

/** Behaviour and presentation traits per device category (registry pattern). */
export interface CategoryTraits {
  label: string;
  /** Prefix for placement labels in Rack Designer (SW1, SRV2, BP1…). */
  labelPrefix: string;
  suppliesPower: boolean;
  allowsZeroU: boolean;
  /**
   * Units with no ports or power: blanking panels and stiffeners (hardware), or `reserved` —
   * space deliberately left empty: it holds the units but is not hardware, so it has no BOM line.
   */
  filler?: 'blanking' | 'stiffener' | 'reserved' | 'brush';
  /** Sidebar / palette folder; defaults to the label. Fillers share "Misc". */
  folder?: string;
  /** Repeatable by default (one placement stacks n copies). */
  repeatable?: boolean;
  /** Room-level equipment (DC Layout facility), not rack-mounted: hidden from the Device Palette. */
  facility?: boolean;
  /** Mounts only in side-element slots (e.g. a sidepod), never on the rack body rails. */
  sideOnly?: boolean;
  /** Passive cabling hardware (patch panels, fiber housings): draws no power, never a busbar consumer. */
  passive?: boolean;
}

const MISC = 'Misc';

export const CATEGORY_TRAITS: Record<DeviceCategory, CategoryTraits> = {
  switch: { label: 'Switch', labelPrefix: 'SW', suppliesPower: false, allowsZeroU: false },
  server: { label: 'Server', labelPrefix: 'SRV', suppliesPower: false, allowsZeroU: false },
  pdu: { label: 'PDU', labelPrefix: 'PDU', suppliesPower: true, allowsZeroU: true },
  'patch-panel': { label: 'Patch / Fiber Housing', labelPrefix: 'PP', suppliesPower: false, allowsZeroU: true, passive: true },
  ocs: { label: 'OCS', labelPrefix: 'OCS', suppliesPower: false, allowsZeroU: false },
  'power-shelf': { label: 'Power Shelf', labelPrefix: 'PS', suppliesPower: true, allowsZeroU: false },
  storage: { label: 'Storage', labelPrefix: 'STG', suppliesPower: false, allowsZeroU: false },
  tester: { label: 'Tester', labelPrefix: 'TG', suppliesPower: false, allowsZeroU: false },
  'console-server': { label: 'Console Server', labelPrefix: 'CS', suppliesPower: false, allowsZeroU: false },
  cdu: { label: 'CDU', labelPrefix: 'CDU', suppliesPower: false, allowsZeroU: false },
  other: { label: 'Other', labelPrefix: 'DEV', suppliesPower: false, allowsZeroU: true },
  // Appended after 'other' so existing categories keep their palette colors.
  'blanking-panel': { label: 'Blanking Panel', labelPrefix: 'BP', suppliesPower: false, allowsZeroU: false, filler: 'blanking', folder: MISC, repeatable: true },
  stiffener: { label: 'Stiffener', labelPrefix: 'STF', suppliesPower: false, allowsZeroU: false, filler: 'stiffener', folder: MISC, repeatable: true },
  chiller: { label: 'Chiller', labelPrefix: 'CH', suppliesPower: false, allowsZeroU: false },
  // Room-level equipment picked in DC Layout facilities, not placed in racks.
  'dc-pdu': { label: 'PDU', labelPrefix: 'DPDU', suppliesPower: true, allowsZeroU: false, facility: true },
  'brush-panel': { label: 'Brush Panel', labelPrefix: 'BR', suppliesPower: false, allowsZeroU: false, filler: 'brush', folder: MISC, repeatable: true },
  reserved: { label: 'Empty (Reserved)', labelPrefix: 'RSV', suppliesPower: false, allowsZeroU: false, filler: 'reserved', folder: MISC, repeatable: true },
  // Patch panels that mount in a sidepod slot beside the rack body (never on its rails).
  'sidepod-patch-panel': { label: 'Sidepod Patch Panel', labelPrefix: 'SPP', suppliesPower: false, allowsZeroU: false, sideOnly: true, passive: true },
};

export const DEVICE_CATEGORIES = Object.keys(CATEGORY_TRAITS) as DeviceCategory[];

/** A category's name in a picker: categories sharing a label (rack PDU / room-level PDU) are told apart by the room-level flag. */
export function categoryPickerLabel(category: DeviceCategory): string {
  const t = traitsOf(category);
  return t.facility && DEVICE_CATEGORIES.some((o) => o !== category && traitsOf(o).label === t.label) ? `${t.label} (room-level)` : t.label;
}

export function traitsOf(category: DeviceCategory): CategoryTraits {
  return CATEGORY_TRAITS[category] ?? CATEGORY_TRAITS.other;
}

/** Folder a device category is listed under (fillers share "Misc"). */
export function categoryFolder(category: DeviceCategory): string {
  const t = traitsOf(category);
  return t.folder ?? t.label;
}

/**
 * True when `device` can stack multiple copies on rack rails: excludes side-only categories (`sidepod-patch-panel`),
 * room-level facility equipment (`dc-pdu`), and `0U` side-mounted devices (`height.units <= 0`).
 */
export function canBeRepeatable(device: {
  category: DeviceCategory;
  height?: { units: number; system?: UnitSystem };
}): boolean {
  const traits = traitsOf(device.category);
  if (traits.sideOnly || traits.facility) return false;
  if (device.height !== undefined && device.height.units <= 0) return false;
  return true;
}

/** Repeatable device: eligible to stack on rack rails, and enabled on the device or by its category default (fillers). */
export const isRepeatable = (device: {
  category: DeviceCategory;
  repeatable?: boolean;
  height?: { units: number; system?: UnitSystem };
}): boolean => canBeRepeatable(device) && (device.repeatable ?? !!traitsOf(device.category).repeatable);

/** True when `category` carries cooling capacity and pump power (`cdu`, `chiller`). */
export function isCoolingCategory(category: DeviceCategory): boolean {
  return category === 'cdu' || category === 'chiller';
}

/** True when `height.units === 0` is valid (`0U` side-mounted categories and room-level facility equipment). */
export function canHaveZeroHeight(category: DeviceCategory): boolean {
  const t = traitsOf(category);
  return t.allowsZeroU || !!t.facility;
}

/**
 * Strips category-exclusive fields (`cooling`, `power.capacityW`, `pdu`), enforces `height.units >= 1` when `0U` is
 * disallowed, and clears `repeatable` when the device cannot stack copies (`sideOnly`, `facility`, or `0U`).
 */
export function normalizeDeviceForCategory(d: DeviceDefinition): DeviceDefinition {
  const traits = traitsOf(d.category);
  const keepCooling = isCoolingCategory(d.category);
  const keepCapacityW = traits.suppliesPower;
  const keepPdu = d.category === 'pdu';
  const minUnits = canHaveZeroHeight(d.category) ? 0 : 1;

  const nextUnits = Math.max(minUnits, d.height.units);
  const keepRepeatable = canBeRepeatable({ category: d.category, height: { units: nextUnits } });
  const dropCooling = !keepCooling && 'cooling' in d;
  const dropPdu = !keepPdu && 'pdu' in d;
  const dropCapacity = !keepCapacityW && 'capacityW' in d.power;
  const dropRepeatable = !keepRepeatable && 'repeatable' in d;
  const fixHeight = nextUnits !== d.height.units;
  const normalizedPorts = d.ports.map(normalizePortGroup);
  const fixPorts = normalizedPorts.some((p, i) => p !== d.ports[i]);

  if (!dropCooling && !dropPdu && !dropCapacity && !dropRepeatable && !fixHeight && !fixPorts) return d;

  const { cooling: _cooling, pdu: _pdu, repeatable: _repeatable, ...rest } = d;
  void _cooling;
  void _pdu;
  void _repeatable;
  const { capacityW: _capacityW, ...restPower } = d.power;
  void _capacityW;

  return {
    ...rest,
    ...(fixPorts ? { ports: normalizedPorts } : {}),
    height: fixHeight ? { ...d.height, units: nextUnits } : d.height,
    power: dropCapacity ? restPower : d.power,
    ...(keepRepeatable && d.repeatable !== undefined ? { repeatable: d.repeatable } : {}),
    ...(keepCooling && d.cooling !== undefined ? { cooling: d.cooling } : {}),
    ...(keepPdu && d.pdu !== undefined ? { pdu: d.pdu } : {}),
  };
}
