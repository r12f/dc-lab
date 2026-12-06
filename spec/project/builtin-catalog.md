# Built-in catalog

> Read-only L10/L11 optics, cables, and rack frames shipped as merged `catalog/*.json` files and loaded at runtime · Level: project · UI: `optics.left.tree`, `racks.left.tree`, `devices.right.source` (see [`spec/app/ui-map.md`](../app/ui-map.md))

## Concepts

DC Lab ships a **built-in catalog** of generic optics, cables, and rack frames so projects can wire and rack equipment without defining common physical interconnect and enclosure standards by hand. Devices are not part of the built-in catalog (`BUILTIN_CATALOG.devices = []`); every device comes from the open project's `devices/*` files (created from templates in `src/domain/device/templates.ts` or imported).

- **Source layout (one JSON file per item)**: `src/catalog/optics/*.json`, `src/catalog/cables/*.json`, and `src/catalog/racks/*.json` keep one JSON file per item in the source tree.
- **Merged runtime files**: The Vite plugin in `scripts/builtin-catalog.mjs` merges each source directory into one project-format catalog file next to `index.html`: `catalog/optics.json` (`dc-lab/optic@1`), `catalog/cables.json` (`dc-lab/cable@1`), and `catalog/rack_frames.json` (`dc-lab/rack@1`). Each merged file has `{ "schema": "...", "items": [...] }` with `items` sorted by `id` and per-item `schema` omitted. `npm run build` emits these files under `dist/catalog/`, and `npm run dev` serves the same URLs directly from the live source tree.
- **Runtime load**: Before rendering `<App />`, `src/main.tsx` shows a minimal `Loading catalog…` screen and calls `loadBuiltinCatalog()` (`src/catalog/loader.ts`), which fetches `./catalog/optics.json`, `./catalog/cables.json`, and `./catalog/rack_frames.json` in parallel with `cache: 'no-cache'`. Once loaded, `BUILTIN_CATALOG` is populated in place so all downstream consumers keep synchronous access without bundling catalog JSON into `dist/assets/*.js`.
- **Server-side replacement**: Because the app loads `./catalog/*.json` relative to the page at runtime, anyone hosting GitHub Pages or the release zip on an HTTP server can replace those files to customize the built-in catalog without rebuilding the app.
- **Test setup**: Vitest initializes `BUILTIN_CATALOG` directly from `src/catalog/{optics,cables,racks}/*.json` in `src/test-setup.ts`, so unit tests run synchronously against the source tree.
- **Generic capability names**: Built-in items represent technical capability classes (e.g. `800G OSFP 2xDR4+ RHS`, `Network Rack 48RU`), never vendor brand names or vendor SKUs. Concrete vendor products belong in project `items` (`ItemVariant`, `dc-lab/item@1`).
- **Read-only with shadowing**: Built-in definitions cannot be edited or deleted directly. Duplicating a built-in copies it into the project with a new ID; saving a project item with the same `id` shadows the built-in in `Library`.
- **Project-side overlays**: Custom property values on built-in racks, optics, cables, and their synthesized `Generic` items are stored inside the project manifest (`main.dclab.json`, or `main.dclab.yaml`) under `builtinProperties` without copying the item definition.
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

Schema IDs in `src/catalog/`: `dc-lab/optic@1`, `dc-lab/cable@1`, `dc-lab/rack@1`.

| Type / Field | Type | Required | Default | Meaning |
|---|---|---|---|---|
| `CatalogSet.devices` | `DeviceDefinition[]` | yes | `[]` | Always `[]` in `BUILTIN_CATALOG`; holds project device types in `Project` (or test fixtures in unit tests). |
| `CatalogSet.racks` | `RackTemplate[]` | yes | `[]` | Built-in or project rack frame templates. |
| `CatalogSet.optics` | `OpticDefinition[]` | yes | `[]` | Built-in or project optic transceivers. |
| `CatalogSet.cableMedia` | `CableMedia[]` | yes | `[]` | Built-in or project cable media types. |
| `CatalogSet.variants` | `ItemVariant[]` | no | `[]` | Project-only vendor items (`dc-lab/item@1`). |
| `Sourced<T>.item` | `T` | yes | — | Resolved catalog definition. |
| `Sourced<T>.source` | `'builtin' \| 'project'` | yes | — | Origin of the resolved item (`'project'` when shadowing a built-in). |
| `Library.devices` | `ItemCollection<DeviceDefinition>` | yes | — | Project devices run through `withPassThrough` (empty built-in layer in production). |
| `Library.racks` | `ItemCollection<RackTemplate>` | yes | — | Built-in rack frames overlaid with `builtinProperties`, then shadowed by `project.racks`. |
| `Library.optics` | `ItemCollection<OpticDefinition>` | yes | — | Built-in optics shadowed by `project.optics`. |
| `Library.cableMedia` | `ItemCollection<CableMedia>` | yes | — | Built-in cables shadowed by `project.cableMedia`. |
| `Library.variants` | `VariantIndex` | yes | — | Synthesized `<id>--generic` item plus project `variants` per item type, with `builtinProperties` merged on untouched built-in generics. |

### Merged file mapping

| Kind | Source files | Runtime URL | File `schema` | `CatalogSet` key |
|---|---|---|---|---|
| Optics | `src/catalog/optics/*.json` | `./catalog/optics.json` | `dc-lab/optic@1` | `optics` |
| Cables | `src/catalog/cables/*.json` | `./catalog/cables.json` | `dc-lab/cable@1` | `cableMedia` |
| Rack frames | `src/catalog/racks/*.json` | `./catalog/rack_frames.json` | `dc-lab/rack@1` | `racks` |

### Shipped inventory (`131` items total)

Counts verified directly from `src/catalog/*/*.json`. No built-in devices ship in the app (`BUILTIN_CATALOG.devices = []`); example projects define the devices they use under `devices/`, and unit test fixtures live under `src/domain/__tests__/fixtures/catalog-devices/`.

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
   - Built-in optics, cables, and rack frames show `ReadOnlyNotice` in their inspector; users click **Duplicate** (creating an editable project item together with cloned child vendor items in one undo step).
   - Built-in racks and synthesized `Generic` items of built-in racks, optics, and cables allow editing custom property values (`project.builtinProperties[itemId]`).
   - Legacy project files carrying `builtinProfiles` or device keys in `builtinProperties` are migrated on load: entries matching a device in `project.devices` fold into that device (or its `Generic` item), while entries for absent devices are dropped and reported as `unknown-device` load problems.
4. **Generic item identity and lock**: Every built-in and project item type has a `Generic` item (`<itemId>--generic`). It cannot be duplicated (disabled with tooltip `Generic items cannot be duplicated`), cannot be deleted, and its `Source:` resolves to its parent item type (`Source: Built-in` when untouched on a built-in type).
5. **Deterministic alphabetical sorting**: `ItemCollection.all()` sorts items by `item.name.localeCompare(b.item.name)`.
6. **Pass-through twin derivation**: `Library` applies `withPassThrough` to every device on construction so pass-through fiber housings expose both front and rear port groups in views and cabling checks without storing the rear twin on disk.
7. **Alert-color compliance**: No cable JSON under `src/catalog/cables/*.json` may use saturated red, orange, or yellow hex colors (enforced by `src/domain/__tests__/no-alert-colors.test.ts`).
8. **Illustrative placeholder data**: Built-in catalog power, weight, and dimension numbers are generic placeholders (all 82 built-in optics and 6 built-in active cables ship with `0 W`). Designs intended for procurement or facility engineering must override values via project copies or vendor `Items`.
9. **Merge validation at build and in dev**: `scripts/builtin-catalog.mjs` rejects unparsable JSON, non-object files, missing or empty `id`, mismatched `schema`, or duplicate `id` values. Each error names the offending source file, fails `npm run build`, and returns HTTP `500` (with Vite error logging and overlay) in `npm run dev`.
10. **Graceful runtime failure**: If a runtime `./catalog/*.json` fetch fails (missing file, HTTP error, network error) or returns invalid JSON, a mismatched `schema`, a non-array `items` field, an item missing `id` or `name`, or a duplicate `id`, the app still opens. That kind's built-in list stays empty (`[]`), the other kinds still load normally, and `CatalogErrorBanner` renders an app-level `role="alert"` message naming each failed file and its reason.

## UI

| Canonical path | Behavior |
|---|---|
| `optics.left.tree`, `racks.left.tree` | List built-in and project items together in collapsible category/kind folders (`Sidebar`), showing child vendor items and the `Generic` item under each item type. |
| `optics.left.header`, `racks.left.header` | **Duplicate** (`⧉`) clones a built-in item type into the project (disabled on `Generic` items); **Delete** (`✕`) is disabled on built-in items with tooltip `Built-in items cannot be deleted`. |
| `devices.right.source` | Displays `Source: Built-in` for built-in optics, cables, and rack frames (and for untouched synthesized `Generic` items whose parent is built-in). |
| `racks.right.custom-properties` | Allows setting custom property values on built-in racks (stored in `project.builtinProperties`). |

## Decisions

- **Per-item source JSON merged into runtime `catalog/*.json` files**: Keeps source diffs small and reviewable (one file per item) while letting static hosts (GitHub Pages or the release zip) replace `catalog/optics.json`, `catalog/cables.json`, or `catalog/rack_frames.json` without rebuilding, using the same `{ schema, items }` format as project catalog files. Fetching in parallel before mounting `<App />` keeps all downstream `BUILTIN_CATALOG` consumers synchronous.
- **No built-in devices**: Equipment definitions vary by deployment and belong in each project's `devices/` folder rather than in the app bundle, while standards-based optics, cables, and rack frames stay built-in.
- **Generic capability naming without vendor brands**: Keeps the public catalog vendor-neutral while letting users layer private vendor SKUs, pricing, lead times, and datasheet power/weight overrides via `dc-lab/item@1` variants in their own project folders.
- **Undeletable built-ins with shadowing reconciliation** (PR #53): Preventing built-in deletion avoids broken references across shared example projects and topologies, while allowing project shadowing gives full override power with safe rollback on delete.
- **Atomic catalog duplication with cloned variants** (PR #164): Duplicating a catalog item copies its vendor items in a single undoable store transaction so `Ctrl+Z` reverts cleanly.
- **Synthesized Generic item `Source:` resolution** (PR #203, #208): Resolving untouched `<id>--generic` items to their parent item type avoids showing misleading `items/default.json (new)` paths for built-ins the user never modified.

## Code & tests

**Source**
- `scripts/builtin-catalog.mjs` — Vite plugin and catalog merge helper emitting `catalog/{optics,cables,rack_frames}.json`
- `src/catalog/index.ts` — mutable runtime `BUILTIN_CATALOG` container (`devices: []`), file specs, and load error state
- `src/catalog/loader.ts` — parallel `./catalog/*.json` fetcher and boundary validator (`loadBuiltinCatalog`, `parseBuiltinCatalogJson`)
- `src/test-setup.ts` — Vitest setup file populating `BUILTIN_CATALOG` from source files
- `src/app/catalog-error-banner.tsx` — app-level error banner for failed runtime catalog loads
- `src/catalog/optics/*.json` (`82` files), `src/catalog/cables/*.json` (`37` files), `src/catalog/racks/*.json` (`12` files)
- `src/domain/library/library.ts` — `ItemCollection`, `CatalogSet`, `Library`
- `src/domain/items/variants.ts` — `VariantIndex`, `Generic` synthesis, spec override helpers
- `src/state/use-library.ts` — memoized `useLibrary()` hook
- `src/state/file-slice.ts` — `selectItemSource` (`Built-in` & synthesized Generic resolution)

**Tests**
- `src/domain/__tests__/builtin-catalog-runtime.test.tsx`
- `src/domain/__tests__/no-builtin-devices.test.tsx`
- `src/domain/__tests__/builtin-delete.test.ts`
- `src/domain/__tests__/builtin-profiles.test.ts`
- `src/domain/__tests__/shadowed-builtin-delete-reconcile.test.ts`
- `src/domain/__tests__/catalog-duplicate-atomic-undo.test.tsx`
- `src/domain/__tests__/catalog-export-vendor-items-and-generic-lock.test.tsx`
- `src/domain/__tests__/optics-catalog.test.ts`
- `src/domain/__tests__/trunk-catalog.test.ts`
- `src/domain/__tests__/network-rack-width.test.ts`
- `src/domain/__tests__/no-alert-colors.test.ts`
- `src/domain/__tests__/inspector-item-source.test.tsx`
