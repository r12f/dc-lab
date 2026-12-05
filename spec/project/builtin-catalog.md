# Built-in catalog

> Bundled read-only L10/L11 devices, optics, cables, and rack frames loaded at build time · Level: project · UI: `devices.left.tree`, `optics.left.tree`, `racks.left.tree`, `devices.right.source` (see [`spec/app/ui-map.md`](../app/ui-map.md))

## Concepts

DC Lab ships with a **built-in catalog** of generic data center hardware so a brand-new project can immediately design racks, floor plans, and cluster topologies without importing external files.

- **One JSON file per item**: `src/catalog/<kind>/<id>.json` (`devices`, `optics`, `cables`, `racks`), loaded eagerly at build time via Vite's `import.meta.glob('./<kind>/*.json', { eager: true })` in `src/catalog/index.ts`.
- **Generic capability names**: Built-in items represent technical capability classes (e.g. `64x800G OSFP Switch (2PSU)`, `800G OSFP 2xDR4+ RHS`, `Network Rack 48RU`), never vendor brand names or vendor SKUs. Concrete vendor products belong in project `items` (`ItemVariant`, `dc-lab/item@1`).
- **Read-only with shadowing**: Built-in definitions cannot be edited or deleted directly. Duplicating a built-in copies it into the project with a new ID; saving a project item with the same `id` shadows the built-in in `Library`.
- **Project-side overlays**: Two narrow edits on built-ins are stored inside the project manifest (`main.dclab.yaml`) without copying the item definition: custom property values (`builtinProperties`) and breakout profile edits on built-in devices (`builtinProfiles`).
- **Synthesized Generic items**: Every built-in and project item type automatically exposes a `Generic` item (`<itemId>--generic`) in `VariantIndex` so BOMs have a default line item until a vendor SKU is picked.

Example built-in catalog file (`src/catalog/racks/network-48ru-600.json` shape):

```json
{
  "schema": "dc-lab/rack@1",
  "id": "network-48ru-600",
  "name": "Network Rack 48RU",
  "kind": "network",
  "units": 48,
  "unitSystem": "RU",
  "widthMm": 600,
  "depthMm": 1200,
  "heightMm": 2260,
  "emptyWeightKg": 160,
  "maxLoadKg": 1500,
  "maxPowerW": 34600,
  "sideElements": [
    { "id": "pdu-bay-l", "name": "PDU bay L", "side": "left", "widthMm": 100, "depthMm": 1200, "slots": [{ "position": 1, "units": 48 }], "weightKg": 5, "faces": "rear", "inside": true, "accepts": ["pdu"] },
    { "id": "pdu-bay-r", "name": "PDU bay R", "side": "right", "widthMm": 100, "depthMm": 1200, "slots": [{ "position": 1, "units": 48 }], "weightKg": 5, "faces": "rear", "inside": true, "accepts": ["pdu"] }
  ]
}
```

## Data model

### Runtime resolution (`CatalogSet`, `ItemCollection<T>`, `Library`)

Schema IDs in `src/catalog/`: `dc-lab/device@1`, `dc-lab/optic@1`, `dc-lab/cable@1`, `dc-lab/rack@1`.

| Type / Field | Type | Required | Default | Meaning |
|---|---|---|---|---|
| `CatalogSet.devices` | `DeviceDefinition[]` | yes | `[]` | Built-in or project device types. |
| `CatalogSet.racks` | `RackTemplate[]` | yes | `[]` | Built-in or project rack frame templates. |
| `CatalogSet.optics` | `OpticDefinition[]` | yes | `[]` | Built-in or project optic transceivers. |
| `CatalogSet.cableMedia` | `CableMedia[]` | yes | `[]` | Built-in or project cable media types. |
| `CatalogSet.variants` | `ItemVariant[]` | no | `[]` | Project-only vendor items (`dc-lab/item@1`). |
| `Sourced<T>.item` | `T` | yes | — | Resolved catalog definition. |
| `Sourced<T>.source` | `'builtin' \| 'project'` | yes | — | Origin of the resolved item (`'project'` when shadowing a built-in). |
| `Library.devices` | `ItemCollection<DeviceDefinition>` | yes | — | Built-in devices overlaid with `builtinProfiles`, run through `withPassThrough`, then shadowed by `project.devices`. |
| `Library.racks` | `ItemCollection<RackTemplate>` | yes | — | Built-in rack frames overlaid with `builtinProperties`, then shadowed by `project.racks`. |
| `Library.optics` | `ItemCollection<OpticDefinition>` | yes | — | Built-in optics shadowed by `project.optics`. |
| `Library.cableMedia` | `ItemCollection<CableMedia>` | yes | — | Built-in cables shadowed by `project.cableMedia`. |
| `Library.variants` | `VariantIndex` | yes | — | Synthesized `<id>--generic` item plus project `variants` per item type, with `builtinProperties` merged on untouched built-in generics. |

### Bundled inventory (`177` items total)

Counts verified directly from `src/catalog/*/*.json`:

#### Devices (`46` files in `src/catalog/devices/`)

| Category | Count | Examples (`id`) |
|---|---|---|
| `switch` | 15 | `switch-64x800g-osfp`, `switch-64x800g-osfp-4psu`, `switch-64x1600g-osfp`, `switch-72x1600g-osfp`, `switch-72x1600g-osfp-lc`, `switch-32x800g-osfp`, `switch-32x400g-qsfpdd`, `switch-28x400g-qsfpdd-smart`, `switch-64x100g-qsfp28`, `switch-32x100g-qsfp28`, `switch-48x25g-8x100g`, `switch-48x1g-mgmt`, `switch-48x1g-4x100g-mgmt`, `switch-48x1g-4x100g-mgmt-dc`, `scaleup-switch-tray-1ru-lc` |
| `server` | 5 | `gpu-tray-1ru-lc-4x1600g`, `gpu-tray-1ru-lc-4x800g`, `gpu-tray-1ru-lc-4x400g`, `gpu-server-8ru-4x800g`, `server-2u-2s` |
| `patch-panel` | 4 | `fiber-housing-80xmmc16`, `fiber-housing-2ru-96xmpo8`, `fiber-housing-2ru-144xmpo8`, `fiber-housing-2ru-288xmmc16` |
| `power-shelf` | 4 | `power-shelf-15kw-3u`, `power-shelf-24kw-3u`, `power-shelf-mgx-33kw`, `power-shelf-mgx-110kw` |
| `pdu` | 3 | `pdu-horizontal-2ru-3ph`, `pdu-vertical-1ph-9kw`, `pdu-vertical-3ph` |
| `other` | 3 | `console-router-24async`, `fiber-housing-support-1ru`, `leak-tray` |
| `cdu` | 2 | `cdu-in-rack-7kw`, `cdu-in-row-sidecar-110kw` |
| `tester` | 2 | `tester-4x1600g-osfp`, `tester-8x800g-osfp` |
| `blanking-panel`, `brush-panel`, `stiffener`, `reserved` | 4 (1 each) | `blanking-panel`, `brush-panel`, `stiffener`, `reserved` (1RU repeatable fillers) |
| `chiller`, `console-server`, `dc-pdu`, `ocs` | 4 (1 each) | `chiller-in-row`, `console-server-48`, `dc-pdu-floor`, `ocs-64x64` |

Device categories `storage` and `sidepod-patch-panel` currently have `0` built-in definitions (users create them in projects).

#### Optics (`82` files in `src/catalog/optics/`)

All 82 built-in optics use `packaging: "module"` and carry placeholder `powerW: 0`.

| Form factor | Count | Speeds / Reaches covered |
|---|---|---|
| `OSFP` | 38 | `400G` (SR4, DR4, FR4, LR4 — RHS), `800G` (DR4+, DR8, FR4, 2xSR4, 2xDR4+, 2xDR4 LPO, 2xFR4, 2xLR4, 2xLR4-6, ZR — RHS & IHS pairs), `1.6T` (SR8, DR8, 2xSR4, 2xDR4+, 2xFR4, 2xLR4, ZR — RHS & IHS pairs) |
| `QSFP-DD` | 15 | `400G` (SR8, DR4, FR4, LR4, ZR — RHS), `800G` (SR8, DR8, 2xFR4, 2xLR4, ZR — RHS & IHS pairs) |
| `QSFP28` | 7 | `100G` (SR4, PSM4, DR1, FR, LR4, ER4, ZR) |
| `QSFP112` | 5 | `400G` (SR4, DR4, DR4-2, FR4, LR4) |
| `QSFP56` | 4 | `200G` (SR4, DR4, FR4, LR4) |
| `SFP+` | 4 | `10G` (SR, LR, ER, ZR) |
| `QSFP+` | 3 | `40G` (SR4, LR4, ER4) |
| `SFP28` | 3 | `25G` (SR, LR, ER) |
| `SFP` | 2 | `1G` (LH, 1000BASE-T) |
| `ELSFP` | 1 | `elsfp-laser` (external laser source for CPO switches) |

#### Cables (`37` files in `src/catalog/cables/`)

| Cable type | Count | Examples (`id`) |
|---|---|---|
| `fiber-sm` | 17 | Patches (`lc-smf`, `mpo8-smf`, `mpo12-smf`, `mpo16-smf`, `mmc-smf`), breakouts/harnesses (`mpo12-4xlc-smf-breakout`, `mmc16-2xmpo8-y-smf`, `mmc16-to-mpo8-smf`), shuffles (`mpo8-2x2-shuffle-smf`, `mpo8-4x2-shuffle-smf`, `mpo8-4x4-shuffle-smf`, `mmc16-2x-to-mpo8-4x-shuffle-smf`), trunks (`mpo8-160f-trunk-smf`, `mmc16-mpo8-160f-trunk-smf`, `mmc16-144f-trunk-smf`, `mmc16-288f-trunk-smf`, `mpo24-288f-trunk-smf`) |
| `copper-dac` | 7 | `dac-25g-sfp28`, `dac-100g`, `dac-400g-qsfpdd`, `dac-400g-qsfpdd-2x200g`, `dac-800g-qsfpdd`, `dac-800g`, `dac-1600g` |
| `fiber-mm` | 3 | `lc-om4`, `mpo12-mmf`, `mpo16-mmf` |
| `aec` | 3 | `aec-400g-qsfpdd`, `aec-800g`, `aec-1600g` (placeholder `powerWPerEnd: 0`) |
| `aoc` | 3 | `aoc-100g`, `aoc-400g-qsfpdd`, `aoc-800g` (placeholder `powerWPerEnd: 0`) |
| `power` | 2 | `power-c13-c14`, `power-c19-c20` |
| `other` | 2 | `cat6a`, `async-octal-68pin-8xrj45` |

#### Rack frames (`12` files in `src/catalog/racks/`)

| Kind | Count | Items (`id`, height, dimensions, limits, side elements) |
|---|---|---|
| `network` | 4 | `network-42ru-600` (42RU, 600×1200, 17.3 kW, 2 PDU bays), `network-42ru-600-sidepods` (+2 sidepods), `network-48ru-600` (48RU, 600×1200, 34.6 kW, 2 PDU bays), `network-48ru-600-sidepods` (+2 sidepods) |
| `mgx` | 2 | `mgx-48ru` (48RU, 600×1200, 240 kW, 2500 kg), `mgx-48ru-pdu-sidepods` (+2 PDU bays, +2 sidepods) |
| `server` | 1 | `server-48ru-800` (48RU, 800×1200, 50 kW, 2 PDU bays) |
| `orv3` | 1 | `orv3-44ou` (44OU, 600×1068, 33 kW, 1400 kg) |
| `orw` | 1 | `orw-48ou` (48OU, 1200×1200, 140 kW, 3000 kg) |
| `power` | 1 | `power-rack-48ru` (48RU, 600×1200, 40 kW, 1500 kg) |
| `cdu` | 1 | `cdu-rack-sidecar` (48RU, 600×1200, unrated `0 W` / `0 kg`) |
| `chiller` | 1 | `chiller-rack-in-row` (48RU, 600×1200, unrated `0 W` / `0 kg`) |

## Rules

1. **Built-ins cannot be deleted**: Delete is disabled on built-in catalog items with tooltip `Built-in items cannot be deleted`. `normalizeProject` and `mergeProjects` always reset `hiddenBuiltins` to `[]` so built-ins hidden by older project files reappear.
2. **Project shadowing and restoration**: Adding a project item with the same `id` as a built-in shadows the built-in (`sourceOf(id) === 'project'`). Deleting that shadowing project item removes only the project copy, restores the built-in, and reconciles dependent rack designs, layouts, breakout profile settings, and passive cable variant power overrides (`cascadeCatalogRemoval` in `src/state/project-slice.ts`).
3. **Read-only definitions with project-side overlays**:
   - Built-in definitions show `ReadOnlyNotice` in their inspector; users click **Duplicate** (creating an editable project item together with cloned child vendor items in one undo step).
   - Built-in devices allow editing **Breakout profiles** (`project.builtinProfiles[deviceId]`), which replace the built-in profile list when `Library` constructs `devices`.
   - Built-in racks and synthesized `Generic` items allow editing custom property values (`project.builtinProperties[itemId]`).
4. **Generic item identity and lock**: Every built-in and project item type has a `Generic` item (`<itemId>--generic`). It cannot be duplicated (disabled with tooltip `Generic items cannot be duplicated`), cannot be deleted, and its `Source:` resolves to its parent item type (`Source: Built-in` when untouched on a built-in type).
5. **Deterministic alphabetical sorting**: `ItemCollection.all()` sorts items by `item.name.localeCompare(b.item.name)`.
6. **Pass-through twin derivation**: `Library` applies `withPassThrough` to every built-in and project device on construction so pass-through fiber housings expose both front and rear port groups in views and cabling checks without storing the rear twin on disk.
7. **Alert-color compliance**: No cable JSON under `src/catalog/cables/*.json` may use saturated red, orange, or yellow hex colors (enforced by `src/domain/__tests__/no-alert-colors.test.ts`).
8. **Illustrative placeholder data**: Built-in catalog power, weight, and dimension numbers are generic placeholders (all 82 built-in optics and 6 built-in active cables ship with `0 W`, and 34 of 46 built-in devices ship with `0 W` typical/max). Designs intended for procurement or facility engineering must override values via project copies or vendor `Items`.

## UI

| Canonical path | Behavior |
|---|---|
| `devices.left.tree`, `optics.left.tree`, `racks.left.tree` | List built-in and project items together in collapsible category/kind folders (`Sidebar`), showing child vendor items and the `Generic` item under each item type. |
| `devices.left.header`, `optics.left.header`, `racks.left.header` | **Duplicate** (`⧉`) clones a built-in item type into the project (disabled on `Generic` items); **Delete** (`✕`) is disabled on built-in items with tooltip `Built-in items cannot be deleted`. |
| `devices.right.source` | Displays `Source: Built-in` for built-in catalog items and for untouched synthesized `Generic` items whose parent is built-in. |
| `devices.right.breakout-profiles` | Remains editable even on built-in devices, writing overrides to `project.builtinProfiles[deviceId]`. |
| `racks.right.custom-properties` | Allows setting custom property values on built-in racks (stored in `project.builtinProperties`). |

## Decisions

- **Static JSON files bundled via Vite `import.meta.glob`** (initial architecture, expanded in PR #3, #4): Keeps built-in hardware inspectable as plain JSON matching the exact project schema with zero runtime fetch latency and full static hosting compatibility on GitHub Pages.
- **Generic capability naming without vendor brands**: Keeps the public catalog vendor-neutral while letting users layer private vendor SKUs, pricing, lead times, and datasheet power/weight overrides via `dc-lab/item@1` variants in their own project folders.
- **Undeletable built-ins with shadowing reconciliation** (PR #53): Preventing built-in deletion avoids broken references across shared example projects and topologies, while allowing project shadowing gives full override power with safe rollback on delete.
- **Atomic catalog duplication with cloned variants** (PR #164): Duplicating a catalog item copies its vendor items in a single undoable store transaction so `Ctrl+Z` reverts cleanly.
- **Synthesized Generic item `Source:` resolution** (PR #203, #208): Resolving untouched `<id>--generic` items to their parent item type avoids showing misleading `items/default.yaml (new)` paths for built-ins the user never modified.

## Code & tests

**Source**
- `src/catalog/index.ts` — `BUILTIN_CATALOG` Vite glob loader
- `src/catalog/devices/*.json` (`46` files), `src/catalog/optics/*.json` (`82` files), `src/catalog/cables/*.json` (`37` files), `src/catalog/racks/*.json` (`12` files)
- `src/domain/library/library.ts` — `ItemCollection`, `CatalogSet`, `Library`
- `src/domain/items/variants.ts` — `VariantIndex`, `Generic` synthesis, spec override helpers
- `src/state/use-library.ts` — memoized `useLibrary()` hook
- `src/state/file-slice.ts` — `selectItemSource` (`Built-in` & synthesized Generic resolution)

**Tests**
- `src/domain/__tests__/builtin-delete.test.ts`
- `src/domain/__tests__/builtin-profiles.test.ts`
- `src/domain/__tests__/shadowed-builtin-delete-reconcile.test.ts`
- `src/domain/__tests__/catalog-duplicate-atomic-undo.test.tsx`
- `src/domain/__tests__/catalog-export-vendor-items-and-generic-lock.test.tsx`
- `src/domain/__tests__/device-catalog-fixes.test.ts`
- `src/domain/__tests__/gpu-catalog-generations.test.ts`
- `src/domain/__tests__/gpu-reference-architectures.test.ts`
- `src/domain/__tests__/server-catalog.test.ts`
- `src/domain/__tests__/optics-catalog.test.ts`
- `src/domain/__tests__/trunk-catalog.test.ts`
- `src/domain/__tests__/network-rack-width.test.ts`
- `src/domain/__tests__/no-alert-colors.test.ts`
- `src/domain/__tests__/inspector-item-source.test.tsx`
