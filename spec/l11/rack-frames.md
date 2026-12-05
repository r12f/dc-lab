# Rack Frames

> Rack template definitions: mounting units, physical dimensions, computed floor-tile footprints, load/power limits, and side elements with explicit slots · Level: L11 · UI: `racks.*` (see [`spec/app/ui-map.md`](../app/ui-map.md))

## Concepts

- **Rack frame / template (`RackTemplate`)** — An L11 catalog item type describing an empty rack enclosure: its `kind` (IT or infrastructure role), usable mounting `units` (`RU` or `OU`), external dimensions (`widthMm × depthMm × heightMm`), empty weight, rated payload (`maxLoadKg`) and power (`maxPowerW`), and optional `sideElements`. Purchasable vendor SKUs live on child [`ItemVariant`](../l10/items.md) records (`target: 'rack'`).
- **Rack role (`rackRole`)** — Derived from `kind`: `'power'`, `'cdu'`, and `'chiller'` are **infrastructure racks** that serve neighboring IT racks in DC Layout rather than drawing IT load; all other kinds (`network`, `server`, `mgx`, `orv3`, `orw`, `custom`) have role `'it'`.
- **Side element (`SideElement`)** — A uniform box attached to the `left` or `right` of the rack body (ordered from the rack body outward). There is no element "kind" stored on the model — behavior comes strictly from `accepts` (allowed device categories), `faces` (`both` / `front` / `rear`), `inside` (whether it sits inside the enclosure and adds no width), and `slots`.
- **Side slot (`SideSlot`)** — An explicit mounting span `{ position, units }` inside a side element (`position` = 1-based bottom unit in the rack's unit system). Placements reference slots by 1-based index in stored order, so the slot list is never auto-reordered.
- **Computed footprint (`footprintTiles`)** — Never stored; derived from overall width (`body + non-inside side elements`) and depth over standard `600 mm` floor tiles (`wide` rounded up to `0.5` tiles, `deep` rounded up to whole tiles).

Example (`dc-lab/rack@1` item):

```yaml
id: network-48ru-600-sidepods
name: Network Rack 48RU (w/ Sidepods)
kind: network
units: 48
unitSystem: RU
widthMm: 600
depthMm: 1200
heightMm: 2250
emptyWeightKg: 140
maxLoadKg: 1200
maxPowerW: 20000
sideElements:
  - id: pdu-bay-l
    name: PDU bay L
    side: left
    widthMm: 100
    depthMm: 1200
    weightKg: 5
    faces: rear
    inside: true
    accepts: [pdu]
    slots: [{ position: 1, units: 48 }]
  - id: sidepod-l
    name: Sidepod L
    side: left
    widthMm: 300
    depthMm: 1200
    weightKg: 40
    faces: both
    slots: [{ position: 1, units: 48 }]
```

## Data model

Schema ID: `dc-lab/rack@1` (stored in project section `rack_frames`, in-memory `project.racks`; see [`spec/project/schemas.md`](../project/schemas.md) and [`spec/project/builtin-catalog.md`](../project/builtin-catalog.md)).

### `RackTemplate` (`dc-lab/rack@1`)

| field | type | required | default | meaning |
|---|---|---|---|---|
| `schema` | `'dc-lab/rack@1'` | no | `'dc-lab/rack@1'` | Schema identifier |
| `id` | `string` | yes | — | Unique lowercase kebab-case identifier |
| `name` | `string` | yes | `'New rack'` | Display name |
| `kind` | `RackKind` | yes | `'custom'` | `'network' \| 'server' \| 'mgx' \| 'orv3' \| 'orw' \| 'power' \| 'cdu' \| 'chiller' \| 'custom'` |
| `units` | `number` | yes | `42` | Usable mounting units (`>= 1`, whole number) |
| `unitSystem` | `'RU' \| 'OU'` | yes | `'RU'` | Mounting rail unit system (`RU` = 44.45 mm, `OU` = 48 mm) |
| `widthMm` | `number` | yes | `600` | External width of the rack body in mm (`>= 1`) |
| `depthMm` | `number` | yes | `1200` | External depth of the rack body in mm (`>= 1`) |
| `heightMm` | `number` | yes | `2000` | External height in mm (`>= 1`) |
| `emptyWeightKg` | `number` | yes | `150` | Frame empty weight in kg (`>= 0`; `0` for sidecar enclosures whose device carries the weight) |
| `maxLoadKg` | `number` | yes | `1000` | Rated payload in kg (`>= 0`; `0` = unrated) |
| `maxPowerW` | `number` | yes | `15000` | Rated rack power in watts (`>= 0`; `0` = unrated) |
| `sideElements` | `SideElement[]` | yes | `[]` | Side boxes attached left/right of the body, ordered from the rack body outward per side |
| `notes` | `string` | no | `undefined` | Optional free-text notes |
| `properties` | `Record<string, PropertyValue>` | no | `undefined` | Legacy/merged custom properties (new edits save on the rack's `<id>--generic` item and clear `rack.properties`) |

### `SideElement` & `SideSlot`

| field | type | required | default | meaning |
|---|---|---|---|---|
| `id` | `string` | yes | — | Unique element id within the rack |
| `name` | `string` | yes | `'<Preset> L\|R'` | Display name (deduplicated on add via `uniqueName`) |
| `side` | `'left' \| 'right'` | yes | — | Side of the rack body |
| `widthMm` | `number` | yes | preset | Width in mm (`>= 1`; drawn to scale at `0.5 px/mm`, min 12 px) |
| `depthMm` | `number` | yes | `rack.depthMm` | Depth in mm (`>= 1` in `normalizeSideElement`; `min={10}` in `SideElementsEditor`) |
| `weightKg` | `number` | yes | preset | Empty element weight in kg (`>= 0`), added to rack total weight |
| `faces` | `'both' \| 'front' \| 'rear'` | yes | `'both'` | Rack face(s) open to this space (`Front + rear`, `Front only`, `Rear only`) |
| `accepts` | `DeviceCategory[]` | no | `undefined` | `undefined` = any non-facility device; `[]` = nothing (space only); non-empty = only listed categories |
| `inside` | `boolean` | no | `false` | When true, sits inside the rack enclosure and adds `0 mm` to overall width / footprint |
| `slots` | `{ position: number, units: number }[]` | yes | `[]` | Explicit mounting slots (`position >= 1`, `units >= 1`, whole numbers) in stored 1-based index order |

### Side element presets (`SIDE_PRESETS`)

Presets supply starting values only; every field stays editable:

| preset | widthMm | weightKg | accepts | faces | inside | initial slots |
|---|---|---|---|---|---|---|
| `Sidepod` (`sidepod`) | 300 | 40 | any (`undefined`) | `both` | no | 1 full-height (`{1, rack.units}`) |
| `PDU bay` (`pdu-bay`) | 100 | 5 | `['pdu']` | `rear` | yes | 1 full-height |
| `Cable manager` (`cable-manager`) | 150 | 15 | `[]` (nothing) | `front` | no | `[]` |
| `Patch panel holder` (`patch-panel-holder`) | 150 | 10 | `['patch-panel']` | `front` | no | 1 full-height |
| `Side panel` (`side-panel`) | 20 | 15 | `[]` (nothing) | `both` | no | `[]` |
| `Manifold` (`manifold`) | 100 | 20 | `[]` (nothing) | `rear` | yes | `[]` |
| `Power busbar` (`power-busbar`) | 80 | 15 | `[]` (nothing) | `rear` | yes | `[]` |

## Rules

1. **Numeric normalization** (`normalizeRack`, `normalizeSideElement`, `normalizeSideSlots`):
   - `units` rounds to an integer `>= 1`; `widthMm`, `depthMm`, `heightMm` clamp to `>= 1`; `emptyWeightKg`, `maxLoadKg`, `maxPowerW`, and `sideElement.weightKg` clamp to `>= 0`. Non-finite values fall back to their floor (`1` or `0`).
   - Slot `position` and `units` round to whole numbers `>= 1`. Slots are **never** auto-clamped to `rack.units`, reordered, or dropped so existing placement slot indices do not silently shift.
2. **Computed footprint** (`overallWidthMm`, `footprintTiles`):
   - `overallWidthMm = widthMm + sum(e.widthMm for e where !e.inside)`.
   - `wide = max(0.5, ceil((overallWidthMm / 600) * 2 - 1e-9) / 2)` (half-tile pitch so e.g. two 900 mm racks share 3 tiles; 600 mm + 2×300 mm sidepods = 2 tiles).
   - `deep = max(1, ceil(depthMm / 600 - 1e-9))` (whole 600 mm tiles).
3. **Side slot validation** (`sideSlotProblem`):
   - Slot extending outside `1..rack.units` (`position < 1 || position + units - 1 > rack.units`):
     `"<el.name> slot <n> (<range>) is outside the rack (<1..units>)"`.
   - Slot overlapping another slot of the same element:
     `"<el.name> slot <n> (<range>) overlaps slot <other> (<otherRange>)"`.
   - Problems mark the slot row red with `⚠` and tooltip in `racks.right.side-elements`, append `⚠` to the element summary, outline the slot red in `racks.canvas.viewport`, and block/warn placements in Rack Designer.
4. **Side element acceptance and placement geometry** (`sideAccepts`, `sidePriority`, `sideMountSpan`):
   - Room-level facility categories (`traits.facility`, e.g. `dc-pdu`) are never accepted by any side element even when `accepts` is `undefined`.
   - Default placement prefers the most specific accepting element first (`sidePriority = accepts?.length ?? DEVICE_CATEGORIES.length`, so PDU bays beat general sidepods).
   - A `0U` device fills its slot; a device with height `> 0` must have `unitsIn(height, rack.unitSystem) <= slot.units` and sits at the **top** of the slot (`sideMountSpan`).
5. **Default side elements on `Kind` change** (`withKind`, `defaultSideElements`):
   - Only `kind === 'network'` has default side elements (a rear internal `PDU bay L` and `PDU bay R`). Switching `Kind` swaps to the new kind's defaults **only** if `sideElements` still match the previous kind's defaults.
6. **Built-in protection & custom template deletion**:
   - Built-in rack templates cannot be edited or deleted (`"Built-in items cannot be deleted"`).
   - Deleting a custom rack template preserves `fallbackTileWidth` on dependent `RackDesign`s so DC Layout tiles do not shrink before the user re-targets `Rack template`, surfaces missing-template warnings in Rack Designer and DC Layout, and avoids reusing referenced template IDs on subsequent `+ New` creations.
7. **Legacy migrations** (`migrateRack`):
   - Stored `footprintTiles` is dropped (always computed).
   - Legacy `sidePods: { left, right }` converts to `sidepod-left` / `sidepod-right` side elements with equal divisions.
   - Legacy side element `kind` (`pdu-bay`, `cable-manager`, `sidepod`, `other`) expands into `{ faces, inside, accepts }` (`migrateSideKind`).
   - Legacy numeric `slots: n` expands into `n` equal divisions of `rack.units`, slot 1 at the top (`equalSideSlots`).
   - Legacy `network-48ru-800` renames to `network-48ru-600`, and designs mounting devices in a sidepod on a plain network rack migrate to the corresponding `-sidepods` template.

## UI

- `racks.left.header` — Title `"Rack templates"`, **+ New** (creates a `custom` 42RU 600×1200×2000 mm rack), Duplicate (`⧉`), and Delete (`✕`).
- `racks.left.filter` — Filter input matching name, id, kind, unit height, width, side element names, and nested vendor items, plus Expand all / Collapse all buttons.
- `racks.left.tree` — Tree **Kind (`RACK_KINDS`) → Rack template → Item** (`variantChildren`), showing unit badge (`48RU`, `44OU`, with `*` for project templates).
- `racks.left.rail` / `racks.right.rail` — Collapsible pane rails.
- `racks.canvas.toolbar` — Template title, `Export SVG`, zoom, maximize.
- `racks.canvas.viewport` — Front elevation (`RackFrame`) with side elements drawn to scale (dashed border = accepts any, hatched = accepts nothing, solid = specific categories; empty slots drawn dashed, numbered when > 1, red on slot problems; clicking a side element selects/opens it in the inspector) beside the top-down `FootprintDrawing` over 600 mm floor tiles (with dashed row-pitch line on half-tile widths and internal elements overlaid inside the body edges).
- `racks.right.tabs` — `Item type` | `Items (n)` tabs (`ItemTabs`); `Source:` line appears at top (`devices.right.source`).
- `racks.right.items` — Vendor SKU list (`ItemsSection`) or SKU editor (`ItemVariantEditor` with Vendor, Model / Vendor PN, and Custom properties). See [`items.md`](../l10/items.md).
- `racks.right.general` — `General` section: `Id` (disabled), `Name`, `Kind`, `Units`, `Unit` (`RU` / `OU`).
- `racks.right.dimensions` — `Dimensions` section: `Width mm`, `Depth mm`, `Height mm`, and live computed footprint summary (`"Footprint <wide> x <deep> tiles — computed: <overall> mm wide (body + side elements outside it) x <depth> mm deep, over 600 mm tiles."`).
- `racks.right.limits` — `Limits` section: `Empty kg`, `Max load kg`, `Max power W`, and `Notes`.
- `racks.right.side-elements` — `Side elements` section: preset picker + `+ Left` / `+ Right`, overall width note, and collapsible element cards (`L1`/`R1`… outward) with `Name`, `Width mm`, `Depth mm`, `Weight kg`, `Faces`, `Accepts` (`Any device` / `Nothing (space only)` / `Only these categories…` checkbox grid), `Inside the rack enclosure (adds no width)`, compact `Slots (n)` grid (`#`, `Units` range with red `⚠` + tooltip on problem, bottom `RU`/`OU`, `Height`, `✕` remove, and `+ Slot` adding a 1-unit slot at the highest uncovered unit — disabled when every unit is covered with tooltip `"Every unit already has a slot"`), plus `Inward`, `Outward`, and `Remove`.
- `racks.right.custom-properties` — `Custom properties` section (`target="rack"`, editable on built-ins too, saving to the rack's `<id>--generic` item and clearing legacy `rack.properties`), followed by `Export rack JSON`.

## Decisions

- **Unified `SideElement` model with presets instead of element kinds** — Eliminates special-case logic for PDU bays, sidepods, cable managers, manifolds, and busbars; all layout, elevation, and cabling behavior derives from `accepts`, `faces`, `inside`, and `slots` ([`#64`](https://github.com/r12f/dc-lab/pull/64), [`#193`](https://github.com/r12f/dc-lab/pull/193)).
- **Explicit slot list in stored order, never auto-clamped** — Keeps placement slot numbers stable across edits and reports out-of-bounds or overlapping slots visibly instead of silently relocating mounted devices ([`#80`](https://github.com/r12f/dc-lab/pull/80)).
- **Always-computed half-tile footprint** — Guarantees footprint width stays synchronized with body width and external side elements (`overallWidthMm`) while keeping internal PDU bays width-neutral.
- **Unify rack custom properties onto the rack's `Generic` item** — Keeps `racks.right.custom-properties` consistent with `Items` and standalone JSON export ([`#71`](https://github.com/r12f/dc-lab/pull/71)).
- **Preserve fallback footprint on custom template deletion** — Prevents DC Layout tiles from silently shrinking when a referenced rack template is removed ([`#91`](https://github.com/r12f/dc-lab/pull/91)).

## Code & tests

- **Domain**: `src/domain/rack/{types,side-elements}.ts`, `src/domain/project/migrate.ts`
- **Drawing**: `src/drawing/{rack-frame,rack-geometry,side-element-drawing}.ts*`
- **Features & UI**: `src/features/racks/{racks-module,rack-inspector,side-elements-editor,rack-template-drawing,footprint-drawing}.tsx`
- **Tests**: `src/domain/__tests__/{deleted-rack-template-recovery-and-no-hijack,footprint-tiles,fractional-tiles,infra-racks,internal-side-elements,network-rack-width,network-sidepods,rack-items,racks-properties-export-and-duplicate,shrunk-rack-unmounted-and-bounds,side-elements,side-elements-editor-and-supply-capacity,side-slots-and-sidepod-panels,zero-u-mount}.test.ts*`
