import { isCoolingCategory } from '../device/categories';
import type { DeviceCategory } from '../device/types';
import { isActiveCable } from '../optics/cable-types';
import type { CableType } from '../optics/types';
import type { PropertyValue } from '../properties/types';
import type { ItemTarget, ItemVariant } from './types';
import { GENERIC_SUFFIX, genericVariantId, isGenericVariant } from './types';

export interface VariantSource {
  variant: ItemVariant;
  /** True for a library-generated generic item that the project has not saved. */
  synthesized: boolean;
}

/**
 * Items per item type: the generic item (synthesized unless the project saved one with that id),
 * then project items. The generic item is what a BOM line uses until it picks another.
 */
export class VariantIndex {
  private readonly byItem = new Map<string, VariantSource[]>();
  private readonly byId = new Map<string, VariantSource>();

  constructor(
    itemTypes: { target: ItemTarget; id: string; name: string; properties?: Record<string, PropertyValue> }[],
    projectVariants: readonly ItemVariant[],
    hidden: ReadonlySet<string>,
    builtinProperties: Readonly<Record<string, Record<string, PropertyValue>>>,
  ) {
    const saved = new Map(projectVariants.map((v) => [v.id, v]));
    for (const t of itemTypes) {
      const gid = genericVariantId(t.id);
      const own = saved.get(gid);
      const list: VariantSource[] = [];
      if (own) {
        const mergedProps = t.properties ? { ...t.properties, ...own.properties } : own.properties;
        const defaultGeneric = !own.vendor || own.vendor === 'Generic';
        const vendor = defaultGeneric ? 'Generic' : own.vendor;
        const model = defaultGeneric ? t.name : own.model;
        const name = defaultGeneric ? `Generic ${t.name}` : own.name;
        const needsClone =
          mergedProps !== own.properties ||
          vendor !== own.vendor ||
          model !== own.model ||
          name !== own.name;
        list.push({
          variant: needsClone ? { ...own, vendor, model, name, properties: mergedProps } : own,
          synthesized: false,
        });
      } else if (!hidden.has(gid)) {
        // Older projects keyed values of built-in items by the item type id.
        const properties = { ...t.properties, ...builtinProperties[t.id], ...builtinProperties[gid] };
        list.push({ variant: { id: gid, name: t.name, target: t.target, itemId: t.id, vendor: 'Generic', model: t.name, properties }, synthesized: true });
      }
      this.byItem.set(t.id, list);
    }
    for (const v of projectVariants) {
      if (v.id.endsWith(GENERIC_SUFFIX) && this.byItem.has(v.itemId) && v.id === genericVariantId(v.itemId)) continue;
      this.byItem.get(v.itemId)?.push({ variant: v, synthesized: false });
    }
    for (const list of this.byItem.values()) for (const s of list) this.byId.set(s.variant.id, s);
  }

  of(itemId: string): ItemVariant[] {
    return (this.byItem.get(itemId) ?? []).map((s) => s.variant);
  }

  get(id: string | undefined): ItemVariant | undefined {
    return id ? this.byId.get(id)?.variant : undefined;
  }

  isSynthesized(id: string): boolean {
    return !!this.byId.get(id)?.synthesized;
  }

  defaultOf(itemId: string): ItemVariant | undefined {
    const list = this.of(itemId);
    return list.find((v) => v.id === genericVariantId(itemId)) ?? list[0];
  }

  /** The chosen item if it belongs to the item type, else its default. */
  resolve(itemId: string, variantId?: string): ItemVariant | undefined {
    const v = this.get(variantId);
    return v && v.itemId === itemId ? v : this.defaultOf(itemId);
  }

  ids(): string[] {
    return [...this.byId.keys()];
  }
}

function effectivePumpW(device: { category?: DeviceCategory; cooling?: { pumpW: number } }): number {
  if (device.category && !isCoolingCategory(device.category)) return 0;
  return device.cooling?.pumpW ?? 0;
}

/** Effective 1x typical power (W) of a device: `item.specs.typicalW` when set, else `device.power.typicalW + pumpW`. */
export function deviceTypicalW(
  device: { category?: DeviceCategory; power: { typicalW: number }; cooling?: { pumpW: number } },
  item?: ItemVariant,
): number {
  return item?.specs?.typicalW ?? (device.power.typicalW + effectivePumpW(device));
}

/** Authored 1x max power (W) of a device: `item.specs.maxW` when set, else `device.power.maxW + pumpW` (unclamped). */
export function configuredDeviceMaxW(
  device: { category?: DeviceCategory; power: { maxW: number }; cooling?: { pumpW: number } },
  item?: ItemVariant,
): number {
  return item?.specs?.maxW ?? (device.power.maxW + effectivePumpW(device));
}

/** Effective 1x max power (W) of a device: `item.specs.maxW` when set, else `device.power.maxW + pumpW`, never below typical power. */
export function deviceMaxW(
  device: { category?: DeviceCategory; power: { typicalW?: number; maxW: number }; cooling?: { pumpW: number } },
  item?: ItemVariant,
): number {
  const rawMax = configuredDeviceMaxW(device, item);
  const typ = item?.specs?.typicalW ?? ((device.power.typicalW ?? 0) + effectivePumpW(device));
  return Math.max(typ, rawMax);
}

/** Validation warnings for a vendor SKU (`ItemVariant`), e.g. when effective `Max W` is below `Typical W`. */
export function validateItemVariant(
  lib: { devices: { get(id: string): { category?: DeviceCategory; power: { typicalW: number; maxW: number }; cooling?: { pumpW: number } } | undefined } },
  variant: ItemVariant,
): string[] {
  if (isGenericVariant(variant)) return [];
  const errors: string[] = [];
  const s = variant.specs;
  if (s?.typicalW !== undefined && s.typicalW < 0) errors.push('Typical power must be >= 0');
  if (s?.maxW !== undefined && s.maxW < 0) errors.push('Max power must be >= 0');
  if (s?.weightKg !== undefined && s.weightKg < 0) errors.push('Weight must be >= 0');
  if (variant.target === 'device') {
    const d = lib.devices.get(variant.itemId);
    if (d && configuredDeviceMaxW(d, variant) < deviceTypicalW(d, variant)) {
      errors.push('Max power is below typical power');
    }
  }
  return errors;
}

/** The device as this item: the item's power / weight where set, else the item type's (including any CDU/chiller pump draw). */
export function withItemSpecs<
  T extends { category?: DeviceCategory; power: { typicalW: number; maxW: number }; weightKg: number; cooling?: { capacityKw: number; pumpW: number } },
>(device: T, item: ItemVariant | undefined): T {
  const s = item?.specs;
  const pumpW = effectivePumpW(device);
  if (!s && !pumpW && device.power.maxW >= device.power.typicalW) return device;
  return {
    ...device,
    power: {
      ...device.power,
      typicalW: deviceTypicalW(device, item),
      maxW: deviceMaxW(device, item),
    },
    weightKg: s?.weightKg ?? device.weightKg,
    ...(device.cooling ? { cooling: { ...device.cooling, pumpW: 0 } } : {}),
  };
}

/** Power of one optic module: the item's override when set, else the item type's. */
export function opticPowerW(item: ItemVariant | undefined, o: { powerW: number }): number {
  return item?.specs?.typicalW ?? o.powerW;
}

/** The optic module as this item: the item's power / weight where set, else the item type's. */
export function withOpticSpecs<T extends { powerW: number; weightKg?: number }>(
  optic: T,
  item: ItemVariant | undefined,
): T {
  const s = item?.specs;
  if (!s) return optic;
  const powerW = opticPowerW(item, optic);
  const weightKg = s.weightKg ?? optic.weightKg;
  if (powerW === optic.powerW && weightKg === optic.weightKg) return optic;
  return {
    ...optic,
    powerW,
    ...(weightKg !== undefined ? { weightKg } : {}),
  };
}

/** Power per active end of a cable (AEC / AOC): the item's override when set, else the item type's; 0 on passive cables. */
export function cablePowerWPerEnd(
  item: ItemVariant | undefined,
  c: { type?: CableType; powerWPerEnd?: number } | undefined,
): number {
  if (!c || (c.type !== undefined && !isActiveCable(c.type))) return 0;
  return item?.specs?.typicalW ?? c.powerWPerEnd ?? 0;
}

/** The cable assembly as this item: the item's per-end power override on active cables (AEC / AOC), else the item type's. */
export function withCableSpecs<T extends { type: CableType; powerWPerEnd?: number }>(
  cable: T,
  item: ItemVariant | undefined,
): T {
  if (!isActiveCable(cable.type) || item?.specs?.typicalW === undefined) return cable;
  const perEndW = cablePowerWPerEnd(item, cable);
  const nextPowerWPerEnd = perEndW > 0 ? perEndW : undefined;
  if (nextPowerWPerEnd === cable.powerWPerEnd) return cable;
  return { ...cable, powerWPerEnd: nextPowerWPerEnd };
}

/** Power (W) of one complete cable assembly: power per active end × total ends (`ends.a.count + ends.b.count`). */
export function cableAssemblyPowerW(
  item: ItemVariant | undefined,
  c: { type?: CableType; powerWPerEnd?: number; ends: { a: { count: number }; b: { count: number } } } | undefined,
): number {
  if (!c) return 0;
  return cablePowerWPerEnd(item, c) * (c.ends.a.count + c.ends.b.count);
}

/** "Acme SW-6400", or just the model when the vendor is generic. */
export function variantLabel(v: ItemVariant | undefined): string {
  if (!v) return '';
  return [v.vendor, v.model].filter(Boolean).join(' ');
}

/** Effective custom property values of an item type for standalone JSON export (`own` merged with its `Generic` item). */
export function effectiveCatalogProperties(
  variants: Pick<VariantIndex, 'get' | 'defaultOf'>,
  itemId: string,
  own?: Record<string, PropertyValue>,
): Record<string, PropertyValue> | undefined {
  const generic = variants.get(genericVariantId(itemId)) ?? variants.defaultOf(itemId);
  const merged = { ...own, ...generic?.properties };
  return Object.keys(merged).length > 0 ? merged : undefined;
}
