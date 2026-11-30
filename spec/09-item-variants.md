# Item types and items

Devices, optics and cables are organised in three levels:

| Level | Example | Holds |
|---|---|---|
| **Type** | Switch, OCS, Patch Panel, PDU (devices); OSFP, QSFP, SFP (optics); Single-mode fiber, DAC (cables) | grouping only — device category, optic family, cable type |
| **Item type** | 32x400G QSFP-DD Switch · 800G OSFP 2xDR4 · MPO-12 SMF trunk | the technical definition: ports, size, power, PSUs (devices); form factor, speed, reach, connector (optics); ends, mapping (cables) |
| **Item** | Acme SW-6400 · Acme OSFP-800G-2DR4 | a concrete purchasable product of the item type: `vendor`, `model` (model / vendor PN), custom property values |

## Model

`ItemVariant` (`schema: "dc-lab/item@1"`): `id`, `target` (`device` | `rack` | `optic` | `cable`), `itemId` (the
item type), `vendor`, `model`, `properties`, `specs?` (own power / weight). Stored in the project's `variants[]`.
An item type may have any number of items; there is no default item.

- Every item type has a generic item `<itemId>--generic` (vendor `Generic`, model = item type name),
  synthesized by the library unless saved in `variants[]`. Its `vendor`, `model`, and spec overrides are
  read-only (and non-duplicable / non-deletable) across both built-in and project item types; custom
  property values remain editable (stored in `builtinProperties[<itemId>--generic]` for built-ins, or on
  `<itemId>--generic` in `variants[]` for project item types).
- Users add items to any item type, built-in or not, without duplicating the item type.
- Custom properties with targets `device` / `optic` / `cable` apply to **items**; `rack` stays on racks.

## Use: design fixes item types, the BOM fixes items

- A rack design places **item types** only (devices from the palette, optics / cables by port settings and
  cable runs). Placements carry no item.
- In the Rack Designer **BOM**, each line's `Vendor / Model (PN)` is a picker of the item type's items
  (Generic + project items). The pick is stored per design in `RackDesign.bomItems` (pick key -> item id);
  **Generic** = no pick. Keys: the item type id for devices, optics, port-attached cables and the rack frame
  (one pick covers every line of that type in the design); `<cable id>@<length m>` for in-rack cables, so each
  length can be a different PN (falls back to the cable type's pick, then Generic).
- Everything else on the line is derived from the picked item, never edited in the BOM: vendor / PN, custom
  properties (SKU, Asset Tag…), and power / weight (`specs`) — also used by rack metrics (power, weight).
- DC Layout BOM sums the rack BOMs, so it uses each design's picks.
- **Item fixed on a cable run**: a cable run may fix its item in the cable editor (`CableRun.itemId`, e.g. a
  power cord colour matching a PDU bank). It overrides the BOM pick for that run; such runs form their own BOM
  line (shown "(run)", not pickable). Changing the run's cable type clears it.
- **SI may adjust**: a BOM column with a per-line checkbox, stored per design in `bomSiAdjustable` (line key ->
  true): the system integrator may optimise / adjust the line (e.g. a computed 2.5 m cable made 3 m for bend
  radius). Exported in CSV as `Yes` / empty.

## UI (Devices, Optics & Cables)

- Sidebar tree: **Type → Item type → Item**. Item types are selectable rows that expand to their items;
  the badge shows the item count.
- Selecting an item type shows its drawing and the technical editor. Selecting an item shows the same
  drawing, the item editor (vendor, model, custom properties) on top and the read-only/edited item type
  below.
- Actions: **+ New** creates an item type (template picker); **+ Item** adds an item to the selected item
  type; Duplicate / Delete act on the selection.

## Migration

Older projects stored `vendor`, `model` and `properties` on devices, optics and cables. On load each such
project item type gets its generic item `<id>--generic` saved with those values. Property values that
older projects stored under a built-in item type id are read as values of its generic item.
Placement `variantId` and item `isDefault` (earlier models) become the design's `bomItems` picks on load
(placement picks win, most used per type).

**Item power**: items carry their own power (`specs.typicalW`: module W for optics, W per active end for AEC /
AOC cables; devices also max W and weight; empty = the item type's). The BOM-picked item's values are used.

**Rack template items**: rack templates have items too (Racks module: Item type | Items tabs, items under each
template in the sidebar); the BOM's rack frame line picks one.
