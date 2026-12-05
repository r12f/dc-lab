import { traitsOf } from '../device/categories';
import type { Library } from '../library/library';
import type { Placement, RackDesign } from '../design/types';
import {
  emptyPortCableSidePlugs,
  hasPortCableUsage,
  isSharedPortCable,
  mergePortCableSidePlugs,
  portCableQuantityAndPower,
  portItemCounts,
  type PortCableSidePlugs,
} from '../design/optics';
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
 * A node of the rack BOM tree. Group nodes (rack frame, side elements, port-attached cables, in-rack cables) structure
 * the tree; nodes with a `line` are purchasable items with a quantity.
 */
export interface BomNode {
  key: string;
  label: string;
  line?: BomLine;
  children: BomNode[];
}

interface DeviceGroupAcc {
  line: BomLine;
  parts: BomBuilder;
  partUsage: Map<string, PortCableSidePlugs>;
}

/**
 * Rack BOM as a tree:
 *   Rack (the designed rack as a whole: the design name)
 *   ├─ Rack frame — <template> (the rack itself as an item, qty 1) — devices in rack units, each with its optics and unshared port-attached cables
 *   ├─ <side element> (Sidepod L, PDU bay R…) — devices mounted in it
 *   ├─ Port-attached cables — asymmetric / multi-plug breakout port-attached cables shared across multiple device lines
 *   └─ In-rack cables
 * Devices with the same item in the same container merge into one line (qty, labels in notes).
 * Empty (Reserved) space is not hardware and is left out.
 */
/** Cached per (library, design) snapshot. */
export const buildRackBomTree = memoByDesign(computeBuildRackBomTree);

function computeBuildRackBomTree(lib: Library, design: RackDesign): BomNode | undefined {
  const rack = lib.racks.get(design.templateId);
  if (!rack) return { key: `design:${design.id}`, label: design.name, children: [] };
  const item = (itemTypeId: string, pickKey?: string) => bomItem(lib, design, itemTypeId, pickKey);
  const pick = (itemTypeId: string, v: { id: string } | undefined, pickKey = itemTypeId, siKey = pickKey) =>
    ({ itemTypeId, pickKey, itemId: v?.id, siKey, siAdjustable: !!design.bomSiAdjustable?.[siKey] });

  const rackPortCables = new Map<string, { usage: PortCableSidePlugs; groupCount: number }>();

  const collectDevices = (placements: Placement[], scope: string): DeviceGroupAcc[] => {
    const groups = new Map<string, DeviceGroupAcc>();
    for (const p of placements) {
      const d = placedDevice(lib, design, p);
      if (!d || traitsOf(d.category).filler === 'reserved') continue;
      const v = item(d.id);
      const key = `${scope}:device:${d.id}`;
      const n = repeatCount(d, p.repeat, p.mount);
      let g = groups.get(key);
      if (!g) {
        g = {
          line: { key, kind: 'device', item: d.name, category: traitsOf(d.category).label, ...pick(d.id, v), vendorModel: variantLabel(v),
            qty: 0, unitW: d.power.typicalW / n, notes: [], properties: v?.properties },
          parts: new BomBuilder(),
          partUsage: new Map(),
        };
        groups.set(key, g);
      }
      g.line.qty += n;
      g.line.notes.push(n > 1 ? `${p.label} x${n}` : p.label);
      const counts = portItemCounts(lib, d, p, design);
      for (const [opticId, opticCount] of counts.optics) {
        const o = lib.optics.get(opticId);
        if (!o) continue;
        const ov = item(o.id);
        g.parts.add({ key: `${key}:optic:${o.id}`, kind: 'optic', item: o.name, category: 'Optic', ...pick(o.id, ov), vendorModel: variantLabel(ov),
          qty: opticCount, unitW: opticPowerW(ov, o), notes: [], properties: ov?.properties });
      }
      for (const [cableId, u] of counts.cableUsage) {
        if (!hasPortCableUsage(u)) continue;
        let cur = g.partUsage.get(cableId);
        if (!cur) {
          cur = emptyPortCableSidePlugs();
          g.partUsage.set(cableId, cur);
        }
        mergePortCableSidePlugs(cur, u);
      }
    }
    const sorted = [...groups.values()].sort((a, b) => a.line.item.localeCompare(b.line.item));
    for (const g of sorted) {
      for (const [cableId, u] of g.partUsage) {
        let rackEntry = rackPortCables.get(cableId);
        if (!rackEntry) {
          rackEntry = { usage: emptyPortCableSidePlugs(), groupCount: 0 };
          rackPortCables.set(cableId, rackEntry);
        }
        mergePortCableSidePlugs(rackEntry.usage, u);
        rackEntry.groupCount += 1;
      }
    }
    return sorted;
  };

  const mounted = design.placements.filter((p) => !isUnmountedPlacement(lib, design, p));
  const frameGroups = collectDevices(mounted.filter((p) => p.mount.kind === 'rack'), 'frame');
  const sideGroups = rack.sideElements.map((e) => ({
    element: e,
    groups: collectDevices(
      mounted.filter((p) => p.mount.kind === 'side' && p.mount.elementId === e.id),
      `side:${e.id}`,
    ),
  }));

  const sharedPortCableIds = new Set<string>();
  const sharedPortCables = new BomBuilder();
  for (const [cableId, { usage, groupCount }] of rackPortCables) {
    const media = lib.cableMedia.get(cableId);
    if (!isSharedPortCable(media, usage, groupCount)) continue;
    sharedPortCableIds.add(cableId);
    const cv = item(cableId);
    const { qty, unitW, totalW } = portCableQuantityAndPower(media, usage, cablePowerWPerEnd(cv, media));
    if (qty <= 0) continue;
    sharedPortCables.add({
      key: `portcable:${cableId}`,
      kind: 'cable',
      item: media?.name ?? cableId,
      category: 'Cable',
      ...pick(cableId, cv),
      vendorModel: variantLabel(cv),
      qty,
      unitW,
      ...(totalW !== undefined ? { totalW } : {}),
      notes: ['port-attached'],
      properties: cv?.properties,
    });
  }

  const finalizeGroups = (groups: DeviceGroupAcc[]): BomNode[] =>
    groups.map(({ line, parts, partUsage }) => {
      for (const [cableId, usage] of partUsage) {
        if (sharedPortCableIds.has(cableId)) continue;
        const media = lib.cableMedia.get(cableId);
        const cv = item(cableId);
        const { qty, unitW, totalW } = portCableQuantityAndPower(media, usage, cablePowerWPerEnd(cv, media));
        if (qty <= 0) continue;
        parts.add({
          key: `${line.key}:cable:${cableId}`,
          kind: 'cable',
          item: media?.name ?? cableId,
          category: 'Cable',
          ...pick(cableId, cv),
          vendorModel: variantLabel(cv),
          qty,
          unitW,
          ...(totalW !== undefined ? { totalW } : {}),
          notes: ['port-attached'],
          properties: cv?.properties,
        });
      }
      return {
        key: line.key,
        label: line.item,
        line,
        children: parts.build().map((l) => ({ key: l.key, label: l.item, line: l, children: [] })),
      };
    });

  // The rack frame as bought: the item picked in the BOM (else Generic) (vendor / PN, its own property values).
  const rackItem = item(rack.id);
  const children: BomNode[] = [
    {
      key: 'frame', label: `Rack frame — ${rack.name}`,
      line: { key: `rack:${rack.id}`, kind: 'rack', item: rack.name, category: RACK_KINDS[rack.kind],
        ...pick(rack.id, rackItem), vendorModel: variantLabel(rackItem), qty: 1, unitW: 0, notes: [], properties: { ...rack.properties, ...rackItem?.properties } },
      children: finalizeGroups(frameGroups),
    },
    ...sideGroups.map(({ element, groups }) => ({
      key: `side:${element.id}`,
      label: element.name,
      children: finalizeGroups(groups),
    })),
  ];

  const sharedPortCableLines = sharedPortCables.build();
  if (sharedPortCableLines.length) {
    children.push({
      key: 'port-cables',
      label: 'Port-attached cables',
      children: sharedPortCableLines.map((l) => ({ key: l.key, label: l.item, line: l, children: [] })),
    });
  }

  const cables = new BomBuilder();
  for (const c of design.cables) {
    if (!isCompatibleCableRun(lib, design, c)) continue;
    const len = effectiveLengthM(lib, design, c);
    if (len <= 0) continue;
    const media = lib.cableMedia.get(c.mediaId);
    const { item: cv, fixed } = cableRunItem(lib, design, c, len);
    const lenKey = cableLengthPickKey(c.mediaId, len);
    // Runs with an item fixed in the cabling view are their own line (no BOM pick).
    const lineKey = fixed ? `${lenKey}#${cv?.id}` : lenKey;
    cables.add({ key: `cable:${lineKey}`, kind: 'cable', item: `${media?.name ?? c.mediaId} ${len} m`,
      category: 'Cable', ...pick(c.mediaId, cv, fixed ? undefined : lenKey, lineKey), itemFixed: fixed || undefined, ...(fixed ? { pickKey: undefined } : {}), vendorModel: variantLabel(cv), qty: c.quantity, unitW: cableAssemblyPowerW(cv, media),
      lengthM: len * c.quantity, notes: [], properties: cv?.properties });
  }
  const cableLines = cables.build();
  if (cableLines.length) {
    children.push({ key: 'cables', label: 'In-rack cables', children: cableLines.map((l) => ({ key: l.key, label: l.item, line: l, children: [] })) });
  }

  // The rack as a whole: a group named after the design; the template is the rack frame line below it.
  return { key: `design:${design.id}`, label: design.name, children };
}

/** Every line in the tree (for totals and checks). */
export function treeLines(node: BomNode | undefined): BomLine[] {
  if (!node) return [];
  return [...(node.line ? [node.line] : []), ...node.children.flatMap(treeLines)];
}
