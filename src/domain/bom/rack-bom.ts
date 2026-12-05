import { traitsOf } from '../device/categories';
import type { Library } from '../library/library';
import type { RackDesign } from '../design/types';
import { emptyPortCableSidePlugs, mergePortCableSidePlugs, portCableQuantityAndPower, portItemCounts, type PortCableSidePlugs } from '../design/optics';
import { RACK_KINDS } from '../rack/types';
import { effectiveLengthM, isCompatibleCableRun } from '../design/cabling';
import { cableAssemblyPowerW, cablePowerWPerEnd, opticPowerW, variantLabel } from '../items/variants';
import { BomBuilder } from './bom-builder';
import type { BomLine } from './types';
import { memoByDesign } from '../design/memo';
import { isUnmountedPlacement } from '../design/placement';
import { placedDevice, repeatCount } from '../design/sizing';
import { bomItem, cableLengthPickKey, cableRunItem } from '../design/bom-items';

/**
 * Rack BOM. Device lines are keyed by item (vendor product); optic and cable lines use their item
 * type's default item. Vendor / model and custom property values come from the item.
 */
/** Cached per (library, design) snapshot. */
export const buildRackBomWithPortCables = memoByDesign(computeBuildRackBom);

export function buildRackBom(lib: Library, design: RackDesign): BomLine[] {
  return buildRackBomWithPortCables(lib, design).lines;
}

function computeBuildRackBom(
  lib: Library,
  design: RackDesign,
): { lines: BomLine[]; portCableUsage: Map<string, PortCableSidePlugs> } {
  const bom = new BomBuilder();
  const item = (itemTypeId: string, pickKey?: string) => bomItem(lib, design, itemTypeId, pickKey);
  const pick = (itemTypeId: string, v: { id: string } | undefined, pickKey = itemTypeId, siKey = pickKey) =>
    ({ itemTypeId, pickKey, itemId: v?.id, siKey, siAdjustable: !!design.bomSiAdjustable?.[siKey] });
  const rack = lib.racks.get(design.templateId);
  if (rack) {
    // The rack frame as bought: the item picked in the BOM (else Generic) (vendor / PN, its own property values).
    const rv = item(rack.id);
    bom.add({ key: `rack:${rack.id}`, kind: 'rack', item: rack.name, category: RACK_KINDS[rack.kind],
      ...pick(rack.id, rv), vendorModel: variantLabel(rv), qty: 1, unitW: 0, notes: [], properties: { ...rack.properties, ...rv?.properties } });
  }
  const portCableUsage = new Map<string, PortCableSidePlugs>();
  for (const p of design.placements) {
    if (isUnmountedPlacement(lib, design, p)) continue;
    const d = placedDevice(lib, design, p);
    if (!d) continue;
    // Reserved space holds units but is not hardware: nothing to buy.
    if (traitsOf(d.category).filler === 'reserved') continue;
    const v = item(d.id);
    // A repeatable placement is n of the item.
    const n = repeatCount(d, p.repeat, p.mount);
    bom.add({ key: `device:${d.id}`, kind: 'device', item: d.name, category: traitsOf(d.category).label, ...pick(d.id, v),
      vendorModel: variantLabel(v), qty: n, unitW: d.power.typicalW / n, notes: [n > 1 ? `${p.label} x${n}` : p.label], properties: v?.properties });
    const counts = portItemCounts(lib, d, p, design);
    for (const [cableId, u] of counts.cableUsage) {
      let cur = portCableUsage.get(cableId);
      if (!cur) {
        cur = emptyPortCableSidePlugs();
        portCableUsage.set(cableId, cur);
      }
      mergePortCableSidePlugs(cur, u);
    }
    for (const [opticId, n] of counts.optics) {
      const o = lib.optics.get(opticId);
      if (!o) continue;
      const ov = item(o.id);
      bom.add({ key: `optic:${o.id}`, kind: 'optic', item: o.name, category: 'Optic', ...pick(o.id, ov),
        vendorModel: variantLabel(ov), qty: n, unitW: opticPowerW(ov, o),
        notes: o.packaging === 'pigtail' && o.pigtail ? [`pigtail ${o.pigtail.count}x ${o.pigtail.connector} ${o.pigtail.lengthM} m`] : [],
        properties: ov?.properties });
    }
  }
  for (const [cableId, usage] of portCableUsage) {
    const media = lib.cableMedia.get(cableId);
    const cv = item(cableId);
    const { qty, unitW, totalW } = portCableQuantityAndPower(media, usage, cablePowerWPerEnd(cv, media));
    if (qty <= 0) continue;
    bom.add({ key: `portcable:${cableId}`, kind: 'cable', item: media?.name ?? cableId, category: 'Cable', ...pick(cableId, cv),
      vendorModel: variantLabel(cv), qty, unitW, ...(totalW !== undefined ? { totalW } : {}), notes: ['port-attached'], properties: cv?.properties });
  }
  for (const c of design.cables) {
    if (!isCompatibleCableRun(lib, design, c)) continue;
    const len = effectiveLengthM(lib, design, c);
    if (len <= 0) continue;
    const media = lib.cableMedia.get(c.mediaId);
    const { item: cv, fixed } = cableRunItem(lib, design, c, len);
    const lenKey = cableLengthPickKey(c.mediaId, len);
    // Runs with an item fixed in the cabling view are their own line (no BOM pick).
    const lineKey = fixed ? `${lenKey}#${cv?.id}` : lenKey;
    bom.add({ key: `cable:${lineKey}`, kind: 'cable', item: `${media?.name ?? c.mediaId} ${len} m`,
      category: 'Cable', ...pick(c.mediaId, cv, fixed ? undefined : lenKey, lineKey), itemFixed: fixed || undefined, ...(fixed ? { pickKey: undefined } : {}), vendorModel: variantLabel(cv), qty: c.quantity, unitW: cableAssemblyPowerW(cv, media),
      lengthM: len * c.quantity, notes: [], properties: cv?.properties });
  }
  return { lines: bom.build(), portCableUsage };
}
