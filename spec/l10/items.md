# Items & Variants

> Three-level catalog hierarchy (Type → Item type → Item / Vendor SKU), Generic items, spec overrides, and BOM item selection · Level: L10 (shared with L11 rack frames) · UI: `devices.right.tabs`, `devices.right.items`, `optics.right.tabs`, `optics.right.items`, `racks.right.tabs`, `racks.right.items` (see [`spec/app/ui-map.md`](../app/ui-map.md))

## Concepts

DC Lab separates **engineering definitions** from **purchasable vendor SKUs** across four catalog targets (`device`, `rack`, `optic`, `cable`):

| Level | Examples | What it holds |
|---|---|---|
| **Type** | Switch, Server, PDU (`device`); Network rack (`rack`); OSFP, QSFP (`optic`); SMF, DAC (`cable`) | Sidebar/palette grouping only |
| **Item type** | `32x800G OSFP Switch`, `800G OSFP 2xDR4+ RHS`, `Network Rack 48RU` | Technical specification (ports, height, power, dimensions, ends) |
| **Item (`ItemVariant`)** | `Acme SW-8000`, `Acme TR-800G-2DR4` | Concrete purchasable product: `vendor`, `model` (Vendor PN), custom property values, and optional power/weight `specs` overrides |

- **Generic item (`<itemId>--generic`)** — Every item type automatically has a `Generic` item (`vendor: 'Generic'`, `model: <item type name>`), synthesized in memory by `VariantIndex` unless saved in `project.variants`. Users can add vendor items under any built-in or project item type without duplicating the item type.
- **Design fixes item types; BOM fixes items** — Rack placements reference item type IDs only. Concrete vendor SKUs are chosen per line in the BOM (`RackDesign.bomItems`), except an in-rack `CableRun` may pin its own `itemId` (e.g. a color-coded power cord per PDU bank).

Example (`dc-lab/item@1` item):

```yaml
id: switch-32x800g-osfp-item
name: Acme SW-8000
target: device
itemId: switch-32x800g-osfp
vendor: Acme
model: SW-8000
specs:
  typicalW: 780
  maxW: 1100
  weightKg: 11.5
properties:
  sku: ACME-8000-32O
```

## Data model

Schema ID: `dc-lab/item@1` (stored in project section `items`, in-memory `project.variants`; see [`spec/project/schemas.md`](../project/schemas.md) and [`spec/project/project-folder.md`](../project/project-folder.md)).

### `ItemVariant` (`dc-lab/item@1`)

| field | type | required | default | meaning |
|---|---|---|---|---|
| `schema` | `'dc-lab/item@1'` | no | `'dc-lab/item@1'` | Schema identifier |
| `id` | `string` | yes | — | Unique lowercase kebab-case identifier (`<itemId>--generic` for the Generic item; `<itemId>-item[-N]` for added items) |
| `name` | `string` | yes | `"[vendor] [model]"` or `id` | Display name; recomputed on save as `Generic <typeName>` (generic) or `<vendor> <model>` (vendor item) |
| `target` | `'device' \| 'rack' \| 'optic' \| 'cable'` | yes | — | Catalog kind of the parent item type |
| `itemId` | `string` | yes | — | Parent item type `id` |
| `vendor` | `string` | yes | `''` (`'Generic'` for generic) | Vendor / manufacturer name |
| `model` | `string` | yes | `''` (item type `name` for generic) | Model name or vendor part number (PN) |
| `specs` | `{ typicalW?: number, maxW?: number, weightKg?: number }` | no | `undefined` | Optional product overrides (empty = inherit item type): devices use `typicalW`, `maxW`, `weightKg`; optics use `typicalW` (module W); active cables (`aec`/`aoc`) use `typicalW` (W per active end) |
| `properties` | `Record<string, string \| number \| boolean>` | no | `{}` | Values of project-wide `propertyDefs` targeting `target` |

### Related `RackDesign` fields

| field | type | required | default | meaning |
|---|---|---|---|---|
| `bomItems` | `Record<string, string>` | no | `undefined` | Pick map: `<itemTypeId>` (devices, optics, port-attached cables, rack frame) or `<cableId>@<lengthM>` (in-rack cables) → `ItemVariant.id`. Missing pick = Generic item |
| `bomSiAdjustable` | `Record<string, boolean>` | no | `undefined` | Per-BOM-line flag (`BomLine.siKey` → `true`) indicating the system integrator may adjust the line; exported as `'Yes'` / `''` in CSV |
| `cables[].itemId` | `string` | no | `undefined` | Optional vendor SKU pinned on a specific in-rack `CableRun`, overriding the BOM pick and creating a separate `(run)` BOM line |

## Rules

1. **Generic item lock & synthesis** (`VariantIndex`, `useItemVariants`):
   - Every item type has a Generic item (`<itemId>--generic`), listed first in `VariantIndex.of(itemId)` and returned by `defaultOf(itemId)`.
   - Across both built-in and project item types, a Generic item's `vendor`, `model`, and `specs` are read-only, non-duplicable (`canDuplicate === false`), and non-deletable (`canDelete === false`, tooltip `"Built-in items cannot be deleted"`).
   - Custom property values on a Generic item remain editable: for a synthesized Generic item of a built-in item type they persist under `project.builtinProperties[<itemId>--generic]`; otherwise the Generic record is saved in `project.variants` (with `specs` stripped and `vendor`/`model` pinned to `'Generic'` / item type name).
   - An untouched synthesized Generic item resolves its `Source:` line to its parent item type's source (`Built-in` or parent file path).
2. **Item spec override resolution** (`variants.ts`):
   - **Device**: `deviceTypicalW` = `specs.typicalW ?? (device.power.typicalW + pumpW)`; `configuredDeviceMaxW` = `specs.maxW ?? (device.power.maxW + pumpW)`; `deviceMaxW` = `Math.max(typicalW, rawMax)` so effective max demand never falls below typical draw; `weightKg` = `specs.weightKg ?? device.weightKg`.
   - **Optic**: `opticPowerW` = `specs.typicalW ?? optic.powerW`.
   - **Cable**: `cablePowerWPerEnd` = `0` for non-active cables (`!isActiveCable(type)`), else `specs.typicalW ?? cable.powerWPerEnd ?? 0`; `cableAssemblyPowerW` = `perEndW × (ends.a.count + ends.b.count)`.
3. **Variant validation** (`validateItemVariant`):
   - Skipped for Generic items.
   - `specs.typicalW < 0`: `"Typical power must be >= 0"`.
   - `specs.maxW < 0`: `"Max power must be >= 0"`.
   - `specs.weightKg < 0`: `"Weight must be >= 0"`.
   - For `target === 'device'` when `configuredDeviceMaxW(device, variant) < deviceTypicalW(device, variant)`: `"Max power is below typical power"`.
4. **BOM item resolution** (`bomItem`, `cableRunItem`):
   - For an in-rack `CableRun`: if `run.itemId` resolves to a live variant of `run.mediaId`, it wins (`fixed: true`, shown as `<vendorModel> (run)` in `BomTreeTable`, not pickable). Changing a run's cable type clears `run.itemId`.
   - Otherwise `bomItem` checks `bomItems[pickKey]` (e.g. `<cableId>@<lengthM>`), falls back to `bomItems[itemTypeId]`, and finally falls back to `defaultOf(itemTypeId)` (Generic). Picks pointing to another item type or deleted items are ignored.
   - All BOM columns derived from the SKU (Vendor / Model, `showInBom` custom properties, Unit W, Total W) and Rack Designer / DC Layout power & weight metrics automatically follow the picked SKU.
5. **Cascade cleanup & atomic duplication** (`project-slice.ts`, `use-catalog-editor.ts`):
   - Deleting a vendor item removes it from `project.variants` and scrubs dangling references from `RackDesign.bomItems`, `CableRun.itemId`, `DcLayout.bomItems`, and topology BOM item picks.
   - Deleting a project catalog item type cascades removal of its child `variants`.
   - Duplicating a catalog item type clones its project vendor items under the new item type id in one atomic undo step.
6. **Standalone JSON export & project folder import**:
   - Exporting a standalone device, rack, optic, or cable JSON bundles its child `variants`, effective custom property values (`effectiveCatalogProperties`), and referenced `propertyDefs` for that target. Opening that JSON or placing it in a `dc-lab/project@2` folder extracts the child items into `variants` and merges `propertyDefs`.
7. **Legacy migrations** (`migrateVariants`, `migrateBomItems`):
   - Legacy `vendor`, `model`, and `properties` stored directly on device / rack / optic / cable objects migrate onto `<id>--generic` in `variants[]` (and legacy `builtinProperties[itemTypeId]` merges into the synthesized Generic item).
   - Legacy `placement.variantId` and `variant.isDefault` migrate into `RackDesign.bomItems` (placement picks win by majority vote per device type).

## UI

- `devices.left.tree` / `optics.left.tree` / `racks.left.tree` — Each item type row expands to its child items (`variantChildren`): Generic first (badge `generic`), then vendor items alphabetically by `variantLabel`. Typing a filter matching a vendor/model narrows directly to the matching sub-items.
- `devices.right.tabs` / `optics.right.tabs` / `racks.right.tabs` — Shared `ItemTabs` switching between `Item type` and `Items (n)`. Clicking a child item in the sidebar or item list opens `Items (n)` with a `← All items` back link (leaving a sidebar-selected item stays on the `Items (n)` list) and displays `Source:` (`devices.right.source`) for that item.
- `devices.right.items` / `optics.right.items` / `racks.right.items`:
  - **List view (`ItemsSection`)**: `+ Item` button, aggregated variant warnings (`WarningList`), rows showing `variantLabel` (or `'(no vendor / model)'`), spec override summary badge, `⚠` badge on invalid items, `generic` badge, and `✕` delete button (with confirmation prompt; disabled on Generic items).
  - **Item editor (`ItemVariantEditor`)**: `WarningList`, `Item` section (`Vendor`, `Model / Vendor PN`; locked notice on Generic items: `"Generic item: vendor, model, and overrides are fixed to the item type. Add your own item with “+ Item”."`), conditional `Power & weight` section (`Typical W`, `Max W`, `Weight kg` for `device`) or `Power` section (`Power W` for `optic`, `Power per end W` for active `aec`/`aoc` cables; empty placeholder shows `<inherited> (item type)`), `CustomPropertiesSection` for `target` (including `rack` items), and `✕ Delete item` button.
- `designer.right.bom-metrics` — `BomTreeTable` renders a `<select>` picker in the `Vendor / Model (PN)` column for every non-fixed line (choosing `Generic` clears the pick in `bomItems`), displays `<vendorModel> (run)` for run-pinned cables, and provides per-line `SI may adjust` checkboxes.

## Decisions

- **Design fixes item types; BOM fixes vendor SKUs** — Allows swapping vendor part numbers, power ratings, and procurement properties per rack design without mutating placements or port cabling ([`#20`](https://github.com/r12f/dc-lab/pull/20), [`#81`](https://github.com/r12f/dc-lab/pull/81)).
- **Separate `Item type` and `Items (n)` inspector tabs** — Keeps technical hardware forms clean while letting users add and edit vendor SKUs under built-in item types without duplicating the hardware definition ([`#79`](https://github.com/r12f/dc-lab/pull/79), [`#173`](https://github.com/r12f/dc-lab/pull/173)).
- **Immutable Generic identity with editable custom properties** — Guarantees every item type always has a stable fallback SKU while still allowing SKU/lead-time metadata on built-ins ([`#76`](https://github.com/r12f/dc-lab/pull/76), [`#79`](https://github.com/r12f/dc-lab/pull/79), [`#208`](https://github.com/r12f/dc-lab/pull/208)).
- **Validate vendor item max power and clamp effective demand** — Flags `Max W < Typical W` on vendor SKUs and prevents effective max power from dropping below typical draw ([`#85`](https://github.com/r12f/dc-lab/pull/85)).
- **Cascade delete and atomic clone of variants** — Prevents dangling `bomItems`/`itemId` references on SKU delete and keeps catalog item duplication undoable in a single step ([`#31`](https://github.com/r12f/dc-lab/pull/31), [`#63`](https://github.com/r12f/dc-lab/pull/63), [`#164`](https://github.com/r12f/dc-lab/pull/164)).

## Code & tests

- **Domain**: `src/domain/items/{types,variants}.ts`, `src/domain/library/library.ts`, `src/domain/design/bom-items.ts`, `src/domain/properties/{types,properties}.ts`, `src/domain/project/{migrate,property-cleanup,serializer}.ts`
- **Features & UI**: `src/features/items/{item-tabs,items-section,item-variant-editor,use-item-variants,variant-children,item-key}.ts*`, `src/features/properties/custom-properties-section.tsx`, `src/ui/bom-tree-table.tsx`
- **Tests**: `src/domain/__tests__/{bom-run-item-si,catalog-duplicate-atomic-undo,catalog-export-vendor-items-and-generic-lock,custom-properties-editing-and-cleanup,custom-properties-target-uncheck,custom-properties-unique-names-and-bom-keys,dc-bom-multi-design-variants,delete-custom-catalog-cleanup,delete-vendor-item-cleanup,inspector-item-source,item-power-override,item-variants,rack-items,vendor-item-max-power-and-pdu-input,vendor-item-spec-overrides-ui}.test.ts*`, `src/features/items/__tests__/item-tabs-sidebar-navigation.test.tsx`, `src/ui/__tests__/sidebar-filter-nested-items.test.tsx`
