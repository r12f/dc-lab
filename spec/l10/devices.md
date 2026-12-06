# Devices

> Single-device technical definitions: physical chassis, power/cooling, port groups, and breakout profiles · Level: L10 · UI: `devices.*` (see [`spec/app/ui-map.md`](../app/ui-map.md))

## Concepts

- **Device (`DeviceDefinition`)** — An L10 **item type** describing the technical hardware of one piece of equipment (switch, server, PDU, patch panel / fiber housing, OCS, power shelf, storage, tester, console server, CDU, chiller, filler, or room-level facility PDU). Purchasable vendor SKUs (`vendor`, `model`, custom properties, and optional power/weight overrides) live on child **Items** (see [`items.md`](items.md)).
- **Category & traits (`DeviceCategory`, `CategoryTraits`)** — Every device belongs to one of 18 categories. Traits drive app-wide behavior (`suppliesPower`, `allowsZeroU`, `filler`, `folder`, `repeatable`, `facility`, `sideOnly`, `passive`) so features never hardcode category IDs.
- **Port group (`PortGroup`)** — A homogeneous bank of ports on the `front` or `rear` face with one `role`, `formFactor`, `count`, native `speedGbps`, `lanes`, and grid layout (`rows`, `fill`, `bottomUp`, `rightToLeft`, `faceRow`, `holes`, `subPorts`, `firstNumber`, `portNumbers`). Ports are addressed 1-based as `<groupId>/<index>` (e.g. `osfp/17`).
- **Pass-through group (`passThrough`)** — A front-stored adapter group (fiber housing, patch panel, RJ45 coupler) whose ports continue straight through to the opposite face. `Library` derives the opposite-face twin at load time (`withPassThrough`, tagged `passThroughOf`, mirrored left-to-right); the derived twin is never stored.
- **Derived PSU inlets (`psu/1..n`)** — When `psus` specifies cordable inlets (i.e. `count > 0` and `inlet` does not match `/busbar/i`), `powerInletGroup` synthesizes a rear `inlet` port group with id `psu` so power cords connect in Rack Designer like any other cable.
- **Breakout profile (`BreakoutProfile`)** — A named set of `groupDefaults` and per-port `overrides` choosing **Speed / breakout**, **Module Type (reach)**, and optional pinned **Module** (`opticId`) for cages, CPO/NPO fiber engines, and ELSFP laser cages. Every device has a `defaultProfileId` (default `'default'`).

Example (`dc-lab/device@1` item):

```yaml
id: switch-32x800g-osfp
name: 32x800G OSFP Switch
category: switch
height: { units: 1, system: RU }
depthMm: 600
weightKg: 12
power: { typicalW: 850, maxW: 1200 }
psus: { count: 2, inlet: C14, ratedW: 1600 }
ports:
  - id: osfp
    label: OSFP
    role: data
    formFactor: OSFP
    count: 32
    speedGbps: 800
    lanes: 8
    face: front
    rows: 2
    heatSink: IHS
    breakoutModes: [2x400G, 4x200G, 8x100G]
breakoutProfiles:
  - id: default
    name: Default (max speed, no module)
    groupDefaults: {}
    overrides: {}
defaultProfileId: default
```

## Data model

Schema ID: `dc-lab/device@1` (stored in project section `devices`; see [`spec/project/schemas.md`](../project/schemas.md) and [`spec/project/project-folder.md`](../project/project-folder.md)).

### `DeviceDefinition`

| field | type | required | default | meaning |
|---|---|---|---|---|
| `schema` | `'dc-lab/device@1'` | no | `'dc-lab/device@1'` | Schema identifier (file-level in multi-item project files; present on standalone exports) |
| `id` | `string` | yes | — | Unique lowercase kebab-case identifier across project devices |
| `name` | `string` | yes | `'New device'` | Display name of the item type |
| `category` | `DeviceCategory` | yes | `'switch'` | One of 18 categories (see Category traits below) |
| `height` | `{ units: number, system: 'RU' \| 'OU' }` | yes | `{ units: 1, system: 'RU' }` | Chassis height (`RU` = 44.45 mm, `OU` = 48 mm); `0` = zero-U (only when `allowsZeroU` or `facility`) |
| `depthMm` | `number` | yes | `600` | Physical depth in millimetres |
| `weightKg` | `number` | yes | `10` | Base unit weight in kilograms (overridable per vendor item) |
| `power` | `{ typicalW: number, maxW: number, capacityW?: number }` | yes | `{ typicalW: 300, maxW: 500 }` | Typical and max power draw (W); `capacityW` is kept only when `suppliesPower` is true |
| `psus` | `{ count: number, layout?: 'split' \| 'row', inlet: string, ratedW: number }` | no | `undefined` | Rear hot-swap PSUs (`layout` defaults to `'split'` half left/right; `'row'` draws side by side) |
| `pdu` | `{ phases: 1 \| 3, voltageV: number, inputCurrentA: number, inputPlug: string }` | no | `undefined` | PDU input feed (kept only for `category === 'pdu'`) |
| `ports` | `PortGroup[]` | yes | `[]` | Stored port groups (derived `passThroughOf` twins are stripped on save) |
| `breakoutProfiles` | `BreakoutProfile[]` | yes | `[Default]` | Named port configuration profiles |
| `defaultProfileId` | `string` | no | `'default'` | Profile used by the Devices canvas and placements without an explicit profile |
| `cooling` | `{ capacityKw: number, pumpW: number }` | no | `undefined` | Cooling capacity (kW) and pump draw (W, added to device power); kept only for `cdu` and `chiller` |
| `repeatable` | `boolean` | no | `traits.repeatable ?? false` | Whether one rack-rail placement can stack `n` copies (`repeat`). Disallowed on `sideOnly`, `facility`, or `0U` devices |
| `notes` | `string` | no | `undefined` | Optional free-text notes |

### `PortGroup`

| field | type | required | default | meaning |
|---|---|---|---|---|
| `id` | `string` | yes | — | Unique group identifier within the device (must not be `'psu'`) |
| `label` | `string` | yes | — | Group title shown on faceplates and editors |
| `role` | `PortRole` | yes | `'data'` | `'data' \| 'service' \| 'mgmt' \| 'console' \| 'laser' \| 'outlet' \| 'inlet'` (`data` and `service` are `pluggable`) |
| `formFactor` | `string` | yes | `'QSFP28'` | Physical port type from `FORM_FACTORS` (`cage`, `fiber`, `copper`, or `power`) |
| `count` | `number` | yes | `32` | Number of ports in the group (`1..count`) |
| `speedGbps` | `number` | yes | `100` | Native per-port speed in Gbps (`0` for unrated passive fiber, console, laser, or power ports) |
| `lanes` | `number` | yes | `4` | Electrical/optical lane count per port |
| `face` | `'front' \| 'rear'` | yes | `'front'` | Device face hosting the group |
| `rows` | `number` | yes | `2` | Grid row count on the faceplate (`>= 1`) |
| `breakoutModes` | `string[]` | yes | `[]` | Allowed breakout strings (`<fanout>x<speed>G`, e.g. `'4x200G'`); native `1x<speed>G` is implicit. Kept only when `supportsBreakoutModes` |
| `holes` | `number[]` | no | `undefined` | 0-based grid cell indices left empty so ports skip them |
| `fill` | `'column-major' \| 'row-major'` | no | `'column-major'` | Grid fill order |
| `bottomUp` | `boolean` | no | `false` | When true, row 0 sits at the bottom of the grid |
| `rightToLeft` | `boolean` | no | `false` | Columns count from the right (left-right mirrored; automatic on derived pass-through twins) |
| `faceRow` | `number` | no | `0` | Face band index (`0` = top); groups in the same row flow left to right, rows stack top to bottom |
| `subPorts` | `number` | no | `1` | Two-level display naming: groups of `subPorts` ports share a number and take letters (`1A`, `1B`, …) |
| `firstNumber` | `number` | no | `1` | Starting display port number (port refs stay `<groupId>/<index>`) |
| `portNumbers` | `number[]` | no | `undefined` | Explicit printed port numbers in fill order (offset by `firstNumber - 1`); display only |
| `connectorsPerPort` | `number` | no | `1` | Fiber port groups only: number of cable connectors (legs `1..n`) per physical port |
| `connectorLayout` | `'side-by-side' \| 'stacked' \| 'stacked-top-down'` | no | `'side-by-side'` | Fiber port groups only: arrangement of multi-connector legs (`stacked` = 1 at bottom, `stacked-top-down` = 1 at top) |
| `heatSink` | `'IHS' \| 'RHS'` | no | `'RHS'` | Pluggable / laser cages only: required module heat sink (IHS and RHS never mix) |
| `cableGender` | `'male' \| 'female'` | no | `undefined` | Multi-fiber (`MPO*`, `MTP*`, `MMC*`) fiber ports only: gender of the **cable end** the port takes (`MPO-8F` = plug a female end in) |
| `opticalEngine` | `'cpo' \| 'npo'` | no | `undefined` | Fiber ports only: co-packaged or near-packaged optical engine (no pluggable transceiver) |
| `reaches` | `string[]` | no | `undefined` | Optical reach classes supported by a CPO/NPO engine (e.g. `['DR8', '2xDR4']`) |
| `passThrough` | `{ rearId: string, rearLabel?: string, rearCableGender?: 'male' \| 'female' }` | no | `undefined` | Straight-through adapter definition; `rearCableGender` is kept only on multi-fiber connectors |
| `passThroughOf` | `string` | no | `undefined` | Runtime-only id of the parent group on derived twins (`withPassThrough`); never persisted |
| `bank` | `string` | no | `undefined` | Outlet groups only (`role === 'outlet'`): breaker bank identifier (e.g. `'A'`) |
| `phase` | `'L1' \| 'L2' \| 'L3' \| 'L1-L2' \| 'L2-L3' \| 'L3-L1'` | no | `undefined` | Outlet groups only: electrical phase or phase pair |
| `breakerA` | `number` | no | `undefined` | Outlet groups only: bank breaker rating in amps |

### `BreakoutProfile` & `PortSetting`

| field | type | required | default | meaning |
|---|---|---|---|---|
| `id` | `string` | yes | — | Unique profile id within the device |
| `name` | `string` | yes | — | Display name |
| `groupDefaults` | `Record<string, PortSetting>` | yes | `{}` | Default `{ mode?, reach?, opticId? }` per `groupId` (profiles omit `cableId`) |
| `overrides` | `Record<string, PortSetting>` | yes | `{}` | Per-port `{ mode?, reach?, opticId? }` keyed by `<groupId>/<index>` |

`PortSetting` also defines `cableId?: string`, which is used only on Rack Designer placement overrides (`groupSettings` / `portSettings`) and stripped from breakout profiles on load.

### Category traits (`CATEGORY_TRAITS`)

| category | label | prefix | folder | traits |
|---|---|---|---|---|
| `switch` | Switch | `SW` | Switch | — |
| `server` | Server | `SRV` | Server | — |
| `pdu` | PDU | `PDU` | PDU | `suppliesPower`, `allowsZeroU` |
| `patch-panel` | Patch / Fiber Housing | `PP` | Patch / Fiber Housing | `allowsZeroU`, `passive` |
| `ocs` | OCS | `OCS` | OCS | — |
| `power-shelf` | Power Shelf | `PS` | Power Shelf | `suppliesPower` |
| `storage` | Storage | `STG` | Storage | — |
| `tester` | Tester | `TG` | Tester | — |
| `console-server` | Console Server | `CS` | Console Server | — |
| `cdu` | CDU | `CDU` | CDU | cooling (`isCoolingCategory`) |
| `other` | Other | `DEV` | Other | `allowsZeroU` |
| `blanking-panel` | Blanking Panel | `BP` | Misc | `filler: 'blanking'`, `repeatable` |
| `stiffener` | Stiffener | `STF` | Misc | `filler: 'stiffener'`, `repeatable` |
| `chiller` | Chiller | `CH` | Chiller | cooling (`isCoolingCategory`) |
| `dc-pdu` | PDU (picker: `PDU (room-level)`) | `DPDU` | PDU | `suppliesPower`, `facility` |
| `brush-panel` | Brush Panel | `BR` | Misc | `filler: 'brush'`, `repeatable` |
| `reserved` | Empty (Reserved) | `RSV` | Misc | `filler: 'reserved'`, `repeatable` |
| `sidepod-patch-panel` | Sidepod Patch Panel | `SPP` | Sidepod Patch Panel | `sideOnly`, `passive` |

### Form factor registry (`FORM_FACTORS`)

- **`cage`**: `SFP` (1G), `SFP+` (10G, accepts `SFP`), `SFP28` (25G, accepts `SFP+`, `SFP`), `SFP56` (50G, accepts `SFP28`, `SFP+`), `SFP112` (100G, accepts `SFP56`, `SFP28`, `SFP+`), `QSFP+` (40G), `QSFP28` (100G, accepts `QSFP+`), `QSFP56` (200G, accepts `QSFP28`, `QSFP+`), `QSFP112` (400G, accepts `QSFP56`, `QSFP28`, `QSFP+`), `QSFP-DD` (400G, accepts `QSFP56`, `QSFP28`, `QSFP+`), `OSFP` (800G), `OSFP-XD` (1600G), `ELSFP` (laser source, unrated). Unknown form factors default to `cage` accepting only themselves unless prefixed `MPO`/`MTP`/`MMC` (treated as `fiber`).
- **`fiber`**: `LC`, `LC duplex`, `MDC`, `SC`, `FC`, `ST`, `CS`, `SN`, `MPO`, `MPO-8`, `MPO-12`, `MPO-16`, `MPO-24`, `MTP`, `MTP-8`, `MTP-12`, `MTP-16`, `MTP-24`, `MMC`, `MMC-16`.
- **`copper`**: `RJ45`.
- **`power`**: `C13`, `C19`, `C13/C19` (combination outlet accepting C14 or C20), `C14`, `C20`.

## Rules

1. **Identity and dimensions** (`validateDevice`):
   - Missing `id`: `"Missing id"`.
   - Negative height: `"Height must be >= 0"`.
   - Zero height on categories where `!canHaveZeroHeight(category)` (neither `allowsZeroU` nor `facility`): `"<Category> height must be at least 1 <RU|OU>"`.
2. **Power bounds** (`validateDevice`):
   - `power.typicalW < 0`: `"Typical power must be >= 0"`.
   - `power.maxW < 0`: `"Max power must be >= 0"`.
   - `power.maxW < power.typicalW`: `"Max power is below typical power"`.
   - For `category === 'pdu'` with `pdu`: `voltageV < 0` → `"PDU voltage must be >= 0"`, `inputCurrentA < 0` → `"PDU input current must be >= 0"`.
3. **Port group IDs and pass-through collisions** (`validateDevice`):
   - Duplicate non-derived group id: `"Duplicate port group id \"<id>\""`.
   - Pass-through group with blank `rearId`: `"<label>: other-face group id is required"`.
   - Pass-through `rearId` equal to `'psu'`, an existing own group id, or another group's `rearId`: `"<label>: other-face id \"<twin>\" is already used"`.
   - At runtime, `withPassThrough` disambiguates any colliding derived twin id via `uniqueId` and never saves `passThroughOf` twins.
4. **Multi-fiber cable gender** (`validateDevice` + `normalizePortGroup`):
   - Every multi-fiber port group (`MPO*`, `MTP*`, `MMC*`) must specify `cableGender`: `"<label>: set which <formFactor> cable gender it takes (male / female)"`.
   - Genderless simplex/duplex connectors (`LC`, `LC duplex`, `MDC`, `SC`, `FC`, `ST`, `CS`, `SN`) strip `cableGender` and `passThrough.rearCableGender`.
   - Display connectors carry the gender suffix (`MPO-8F`, `MMC-16M`) via `groupConnector`.
5. **Breakout mode feasibility & profiles** (`validateDevice`, `validateProfile`):
   - Declared breakout mode whose `fanout * speedGbps > group.speedGbps` or invalid syntax: `"<label>: <mode> exceeds <speedGbps>G"`.
   - Profile referencing unknown group: `"Profile <name>: Unknown port group \"<groupId>\""`.
   - Profile referencing unknown/out-of-range port: `"Profile <name>: Unknown port \"<portRef>\""`.
   - Profile setting disallowed mode: `"Profile <name>: <mode> not allowed on <label|portRef>"`.
   - Allowed modes (`modesOf`) are `[nativeMode, ...breakoutModes, ...compatModes]` where `compatModes` adds `1x<nativeGbps>G` for each backward-compatible accepted module form factor below `group.speedGbps`.
6. **Category & port-group normalization** (`normalizeDeviceForCategory`, `normalizePortGroup`):
   - Switching `category` drops `cooling` unless `cdu`/`chiller`, drops `power.capacityW` unless `suppliesPower`, drops `pdu` unless `pdu`, clamps `height.units >= 1` unless `canHaveZeroHeight`, and drops `repeatable` unless `canBeRepeatable` (non-`sideOnly`, non-`facility`, `height.units > 0`).
   - Editing a port group strips fields inapplicable to its `role` / `formFactor` / `opticalEngine` (`opticalEngine`, `reaches`, `heatSink`, `breakoutModes`, `cableGender`, `connectorsPerPort`, `connectorLayout`, `rearCableGender`, `bank`, `phase`, `breakerA`) and prunes orphaned or now-invalid entries from `breakoutProfiles` (`pruneDeviceProfileSettings`).
7. **Port setting resolution** (`resolvePort`):
   - Priority per field: instance port override > instance group override > profile port override > profile group default > native mode / no reach / no optic / no cable. Empty string `""` means explicitly none.
   - Cage optics must pass `opticFitsCage`: `moduleFits(group.formFactor, optic.formFactor)` **and** `heatSinkOf(group) === heatSinkOf(optic)` (unset defaults to `RHS`).
   - **Module Type** (`moduleType`) folds reach variants (`2xDR4+`, `2xDR4 LPO` → `2xDR4`; `DR4-2` → `DR4`; `PSM4` ↔ `DR4`, displayed as `PSM4` on `<= 100G` ports and `DR4` above). Auto-pick (`pickOptic`) chooses a module of that type at the mode's total speed (preferring plain pluggable module over pigtail/LPO and exact reach match), falling back to the fastest compatible module of that type `<= group.speedGbps`.
   - When a reach is chosen with no matching catalog optic (`missingModule`), the port setting editor prints `"No <reach> module for <formFactor> at <mode> in the catalog."` or `"No module in the catalog fits <formFactor> at <mode>."`.
8. **Project-owned devices and default profiles**:
   - All devices are project-owned (`BUILTIN_CATALOG.devices = []`) and directly editable and deletable in the Devices module. Child `Generic` items remain locked against duplication and deletion.
   - Every device always has a default profile (`withDefaultProfile`); the default profile cannot be deleted until another profile is made default.
9. **Legacy migrations** (`migrateDevice`, `normalizeProjectWithReport`):
   - `resizable` → `repeatable` (stripped for `sidepod-patch-panel`, `dc-pdu`, and `0U`).
   - Legacy `connector` → `formFactor`, `gender` → `cableGender`, `QSFP-DD800` → `QSFP-DD`, `DR` → `DR1`, `2xDR4-2` → `2xDR4+`, DAC optics → `reach: 'DAC'` + cable.
   - Matching front/rear `patch-panel` port groups auto-merge into single `passThrough` groups (`mergePassThroughGroups`), and persisted `passThroughOf` twins are stripped.
   - Profile `cableId` fields are dropped on load.
   - Legacy `builtinProfiles` and device-keyed `builtinProperties` fold into matching project devices (and their `Generic` items) on load, and drop with an `unknown-device` problem when the device is absent.

## UI

- `devices.left.header` — Title `"Devices"`, **+ New** template picker (`NewDeviceMenu`: 15 templates — Switch, CPO switch, NPO switch, Server, Vertical PDU (0U), Horizontal PDU (1U), Patch / Fiber Housing, Optical circuit switch, Power shelf, Storage, Blanking panel, Stiffener, Brush panel, Empty (Reserved), Blank), Duplicate (`⧉`), and Delete (`✕`, disabled on `Generic` items).
- `devices.left.filter` — Filter input matching name, id, category keywords, and nested vendor item vendor/model, plus Expand all / Collapse all icon buttons.
- `devices.left.tree` — Tree **Category folder → Item type → Item** (fillers share the `Misc` folder; `dc-pdu` shares `PDU`). Switches sort by `dataBandwidthGbps` descending (ties by name); other categories sort alphabetically. Height badge shows `1RU`, `0U`, etc.
- `devices.left.rail` / `devices.right.rail` — Collapsible pane rails (`«` / `»`).
- `devices.canvas.toolbar` — Device title, hint `"Click a port; Ctrl/Shift-click to multi-select"`, `Export SVG`, zoom (`−`, `%`, `+`), and maximize (`⤢`).
- `devices.canvas.viewport` — Interactive SVG drawing chosen by `drawingStrategyFor`: filler panels (`FillerDrawing`), 0U vertical PDUs (`PduDrawing` with phase-colored banks), or front/rear faceplates (`RackDeviceDrawing`). Clicking ports toggles selection; Ctrl/Cmd/Shift-click multi-selects. Selecting a vendor item previews its `specs` overrides on the drawing (`withItemSpecs`).
- `devices.right.tabs` — `Item type` | `Items (n)` tabs (`ItemTabs`); opening an item switches to `Items (n)` and leaving returns to the item type.
- `devices.right.source` — Shared read-only `Source:` file indicator (project file path, `(new)`, or `Not saved yet`).
- `devices.right.items` — Vendor SKU list (`ItemsSection`) or selected SKU editor (`ItemVariantEditor` with Vendor, Model / Vendor PN, Power & weight overrides, and Custom properties). See [`items.md`](items.md).
- `devices.right.general` — `General` section: read-only `Id`, `Name`, `Category`, `Height` + `Unit`, `Repeatable` checkbox with `InfoTip` (shown only when `canBeRepeatable`), `Depth (mm)`, `Weight (kg)`, `Typical W`, `Max W`, conditional `Cooling capacity kW` + `Pump power W` (`cdu`/`chiller`), and conditional `Supply capacity W` (`suppliesPower`). Validation warnings render at the top of the inspector (`WarningList`).
- `devices.right.power-input` — `Power input` section: `+ PSUs` / `Remove PSUs` (`PSUs` committing typed drafts on blur/Enter/step so clearing or retyping preserves `psu/*` cords, `Inlet`, `Rated W`, `Arrangement`: `Split left / right` or `One row`), plus `+ PDU input` / `Remove PDU input` (`Phases`, `Voltage V`, `Input A`, `Input plug`) when `category === 'pdu'`.
- `devices.right.port-groups` — `Port groups` section (`+ Group`): collapsible card per non-derived group editing Label, Role, Form factor, Count (commits typed drafts on blur, Enter, Ctrl/Cmd+S, or step change so partial digits never prune cables or profile overrides), Speed G (commits on blur/Enter/Ctrl+S/step), Face, Rows, Lanes, Empty cells (`holes`), Port order (`fill` + `bottomUp`), Ports per number (`subPorts`), First number, Face row, Pass-through (`rearId` committing on blur/Enter/Ctrl+S, `rearLabel`, `rearCableGender`), Mirrored left to right (`rightToLeft`), Port numbers in fill order (`portNumbers`), conditional Heat sink (cages), Breakout modes (commits on blur/Enter/Ctrl+S so partial edits never prune breakout profile modes), Takes cable connector (`cableGender`, multi-fiber), Connectors per port (commits on blur/Enter/step) + Connector layout (fiber), Optical engine + Supported reaches (commits on blur/Enter/Ctrl+S, fiber), and Bank / Phase / Breaker A (`outlet`).
- `devices.right.breakout-profiles` — `Breakout profiles` section (`+ Profile`): profile picker, `Make default`, `Profile name`, selected-ports editor (`PortSettingFields` with `profile={true}` — no cable or DAC/AEC/AOC reach; `Select whole group` and `Clear overrides`; missing-port orphan cleanup), `Group defaults` accordion, `ProfileOverridesList`, and `Delete profile` (blocked on the default profile). Bottom includes `Export device JSON` (bundling child variants, effective custom properties, and referenced `propertyDefs`, without derived `passThroughOf` twins).

## Decisions

- **Category traits registry instead of hardcoded category checks** — Keeps rack mounting, power supply, busbar exclusion, cooling, and filler logic decoupled from specific category IDs ([`#57`](https://github.com/r12f/dc-lab/pull/57), [`#194`](https://github.com/r12f/dc-lab/pull/194)).
- **Derived pass-through twins (`withPassThrough`)** — Only the front port group is persisted; the rear mirrored group is synthesized in `Library` and stripped on export/save so front/rear grids cannot drift while preserving stable rear port refs ([`#41`](https://github.com/r12f/dc-lab/pull/41), [`#67`](https://github.com/r12f/dc-lab/pull/67)).
- **Multi-fiber-only `cableGender`** — Gender expresses what cable plug the port *accepts* and is gated strictly to MPO/MTP/MMC connectors so simplex/duplex fiber ports stay genderless ([`#197`](https://github.com/r12f/dc-lab/pull/197)).
- **Project-owned devices with automatic profile pruning** — All devices live in the project's `devices/` files and store their own `breakoutProfiles`; orphaned profile/port overrides prune automatically on port-group edits ([`#50`](https://github.com/r12f/dc-lab/pull/50), [`#73`](https://github.com/r12f/dc-lab/pull/73), [`#89`](https://github.com/r12f/dc-lab/pull/89)).
- **Repeatable restricted to rail-mounted devices** — `canBeRepeatable` excludes `sideOnly`, `facility`, and `0U` devices, preventing invalid copy stacking in side slots ([`#90`](https://github.com/r12f/dc-lab/pull/90), [`#194`](https://github.com/r12f/dc-lab/pull/194)).
- **InfoTip for Repeatable** — Replaced verbose inline prose with a hover/focus tooltip to keep the `General` form compact ([`#9`](https://github.com/r12f/dc-lab/pull/9)).

## Code & tests

- **Domain**: `src/domain/device/{types,categories,roles,ports,breakout,port-label,port-settings,validate,factory,templates}.ts`, `src/domain/ports/{form-factors,legs,optic-match}.ts`, `src/domain/units.ts`, `src/domain/project/migrate.ts`
- **Features & UI**: `src/features/devices/{devices-module,device-inspector,device-general-form,power-input-form,port-groups-editor,breakout-profiles-editor,profile-overrides-list,new-device-menu}.tsx`, `src/features/devices/use-port-selection.ts`, `src/features/devices/drawing/*`, `src/ui/port-setting-fields.tsx`
- **Tests**: `src/domain/__tests__/{breakout,breakout-and-compat-dac,builtin-profiles,c13c19-combo,connector-gender,connector-legs,device-catalog-fixes,device-category-switch-and-placement,device-fixes-2,device-order,device-port-edits-and-missing-side-element,devices-passive-patch-overrides-pdu-input,face-rows,filler,heat-sink,module-type,pass-through,port-connectors-per-port,port-holes,port-model,port-names,port-numbers,profile-cage-connector,qsfp28-breakout,rear-mirror,units}.test.ts*`, `src/features/devices/__tests__/{device-general-form,port-groups-editor}.test.tsx`
