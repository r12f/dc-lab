import { traitsOf } from '../device/categories';
import type { Library } from '../library/library';
import type { Placement, RackDesign } from '../design/types';
import { portItemCounts } from '../design/optics';
import { RACK_KINDS } from '../rack/types';
import { effectiveLengthM } from '../design/cabling';
import { cableAssemblyPowerW, cablePowerWPerEnd, opticPowerW, variantLabel } from '../items/variants';
import { BomBuilder } from './bom-builder';
import type { BomLine } from './types';
import { memoByDesign } from '../design/memo';
import { placedDevice, repeatCount } from '../design/sizing';
import { bomItem, cableLengthPickKey, cableRunItem } from '../design/bom-items';

/**
 * A node of the rack BOM tree. Group nodes (rack frame, side elements, in-rack cables) structure
 * the tree; nodes with a `line` are purchasable items with a quantity.
 */
export interface BomNode {
  key: string;
  label: string;
  line?: BomLine;
  children: BomNode[];
}

/**
 * Rack BOM as a tree:
 *   Rack (the designed rack as a whole: the design name)
 *   ├─ Rack frame — <template> (the rack itself as an item, qty 1) — devices in rack units, each with its optics and port-attached cables
 *   ├─ <side element> (Sidepod L, PDU bay R…) — devices mounted in it
 *   └─ In-rack cables
 * Devices with the same item in the same container merge into one line (qty, labels in notes).
 * Empty (Reserved) space is not hardware and is left out.
 */
/** Cached per (library, design) snapshot. */
export const buildRackBomTree = memoByDesign(computeBuildRackBomTree);

function computeBuildRackBomTree(lib: Library, design: RackDesign): BomNode | undefined {
  const rack = lib.racks.get(design.templateId);
  if (!rack) return undefined;
  const item = (itemTypeId: string, pickKey?: string) => bomItem(lib, design, itemTypeId, pickKey);
  const pick = (itemTypeId: string, v: { id: string } | undefined, pickKey = itemTypeId, siKey = pickKey) =>
    ({ itemTypeId, pickKey, itemId: v?.id, siKey, siAdjustable: !!design.bomSiAdjustable?.[siKey] });

  const devicesIn = (placements: Placement[], scope: string): BomNode[] => {
    const groups = new Map<string, { line: BomLine; parts: BomBuilder; partPlugs: Map<string, number> }>();
    for (const p of placements) {
      const d = placedDevice(lib, design, p);
      if (!d || traitsOf(d.category).filler === 'reserved') continue;
      const v = item(d.id);
      const key = `${scope}:device:${d.id}`;
      const n = repeatCount(d, p.repeat);
      let g = groups.get(key);
      if (!g) {
        g = {
          line: { key, kind: 'device', item: d.name, category: traitsOf(d.category).label, ...pick(d.id, v), vendorModel: variantLabel(v),
            qty: 0, unitW: d.power.typicalW / n, notes: [], properties: v?.properties },
          parts: new BomBuilder(),
          partPlugs: new Map(),
        };
        groups.set(key, g);
      }
      g.line.qty += n;
      g.line.notes.push(n > 1 ? `${p.label} x${n}` : p.label);
      const counts = portItemCounts(lib, d, p, design);
      for (const [opticId, n] of counts.optics) {
        const o = lib.optics.get(opticId);
        if (!o) continue;
        const ov = item(o.id);
        g.parts.add({ key: `${key}:optic:${o.id}`, kind: 'optic', item: o.name, category: 'Optic', ...pick(o.id, ov), vendorModel: variantLabel(ov),
          qty: n, unitW: opticPowerW(ov, o), notes: [], properties: ov?.properties });
      }
      for (const [cableId, n] of counts.cables) {
        const media = lib.cableMedia.get(cableId);
        const cv = item(cableId);
        g.partPlugs.set(cableId, (g.partPlugs.get(cableId) ?? 0) + (counts.cablePlugs.get(cableId) ?? n));
        g.parts.add({ key: `${key}:cable:${cableId}`, kind: 'cable', item: media?.name ?? cableId, category: 'Cable', ...pick(cableId, cv),
          vendorModel: variantLabel(cv), qty: n, unitW: cablePowerWPerEnd(cv, media), notes: ['port-attached'], properties: cv?.properties });
      }
    }
    return [...groups.values()]
      .sort((a, b) => a.line.item.localeCompare(b.line.item))
      .map(({ line, parts, partPlugs }) => ({
        key: line.key, label: line.item, line,
        children: parts.build().map((l) => {
          if (!l.notes.includes('port-attached')) return { key: l.key, label: l.item, line: l, children: [] };
          const qty = Math.ceil(l.qty - 1e-9);
          const plugs = l.itemTypeId ? (partPlugs.get(l.itemTypeId) ?? qty) : qty;
          const unitW = l.unitW && qty > 0 ? (plugs * l.unitW) / qty : l.unitW;
          return { key: l.key, label: l.item, line: { ...l, qty, unitW }, children: [] };
        }),
      }));
  };

  const inRack = design.placements.filter((p) => p.mount.kind === 'rack');
  const knownSideIds = new Set(rack.sideElements.map((e) => e.id));
  const missingSideElementIds = [
    ...new Set(
      design.placements.flatMap((p) => (p.mount.kind === 'side' && !knownSideIds.has(p.mount.elementId) ? [p.mount.elementId] : [])),
    ),
  ];
  // The rack frame as bought: the item picked in the BOM (else Generic) (vendor / PN, its own property values).
  const rackItem = item(rack.id);
  const children: BomNode[] = [
    {
      key: 'frame', label: `Rack frame — ${rack.name}`,
      line: { key: `rack:${rack.id}`, kind: 'rack', item: rack.name, category: RACK_KINDS[rack.kind],
        ...pick(rack.id, rackItem), vendorModel: variantLabel(rackItem), qty: 1, unitW: 0, notes: [], properties: { ...rack.properties, ...rackItem?.properties } },
      children: devicesIn(inRack, 'frame'),
    },
    ...rack.sideElements.map((e) => ({
      key: `side:${e.id}`,
      label: e.name,
      children: devicesIn(design.placements.filter((p) => p.mount.kind === 'side' && p.mount.elementId === e.id), `side:${e.id}`),
    })),
    ...missingSideElementIds.map((elementId) => ({
      key: `side:${elementId}`,
      label: `${elementId} (missing side element)`,
      children: devicesIn(
        design.placements.filter((p) => p.mount.kind === 'side' && p.mount.elementId === elementId),
        `side:${elementId}`,
      ),
    })),
  ];

  const cables = new BomBuilder();
  for (const c of design.cables) {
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
