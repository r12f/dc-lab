# Rack Designer

> Populate a rack frame with device placements, per-instance optics/breakouts, in-rack cable runs, cross-rack port marks, live metrics, and hierarchical rack BOM · Level: L11 · UI: `designer.*` (see [`spec/app/ui-map.md`](../app/ui-map.md))

## Concepts

- **Rack design (`RackDesign`)** — A concrete populated rack referencing one [`RackTemplate`](rack-frames.md) (`templateId`), identified by a unique kebab-case `id` and a 1–4 character uppercase `abbr` (e.g. `GPU`, `T0`, `CDU`) shown on DC Layout tiles.
- **Placement (`Placement`)** — One mounted (or displaced/unmounted) instance of a [`DeviceDefinition`](../l10/devices.md) item type on the rack rails (`mount.kind === 'rack'`) or in a side-element slot (`mount.kind === 'side'`). A rack-mounted repeatable device may stack `repeat` copies (`n × height`), drawn as one block (`×n`) on Elevation and expanded (`expandPlacements`) into `n` physical instances (`p.id`, `p.id@2`, …, `p.id@n`, e.g. `SRV1..SRVn`) for Cabling, Cross-rack, Topo tracing, and BOM/metrics.
- **Cable run (`CableRun`)** — An in-rack cable assembly connecting connector legs (`from[]` A ends to `to[]` B ends) along the `left` or `right` rack channel, with `quantity` and either auto-estimated or manual `lengthM`. Endpoints with empty `portRef` (`Port: any`) are resolved onto compatible non-cross-rack ports by `compatibleCableAssemblies`.
- **Cross-rack port (`crossRack[]`)** — A connector leg marked as leaving the rack (`⇄`). It cannot carry an in-rack cable and becomes an available endpoint for DC Layout cross-rack cabling.
- **Rack metrics & BOM (`computeRackMetrics`, `buildRackBomTree`, `buildRackBom`)** — Live derived power (split by DC busbar vs AC cord medium), cooling, weight, unit utilization, warnings, and a procurement BOM tree where each line selects a vendor [`ItemVariant`](../l10/items.md) and optional `SI may adjust` flag.

Example (`dc-lab/rack-design@1`, per-design file `racks/t0-switch.json`):

```json
{
  "schema": "dc-lab/rack-design@1",
  "name": "T0 Switch Rack",
  "abbr": "T0",
  "templateId": "network-48ru-600",
  "placements": [
    {
      "id": "p1",
      "deviceId": "switch-64x800g-osfp",
      "label": "SW1",
      "mount": { "kind": "rack", "position": 24, "face": "front" },
      "portSettings": {},
      "groupSettings": {}
    },
    {
      "id": "p2",
      "deviceId": "pdu-vertical-3ph",
      "label": "PDU1",
      "mount": { "kind": "side", "elementId": "pdu-bay-l", "slot": 1 },
      "portSettings": {},
      "groupSettings": {}
    }
  ],
  "cables": [
    {
      "id": "c1",
      "from": [{ "placementId": "p2", "portRef": "bank-a/1" }],
      "to": [{ "placementId": "p1", "portRef": "psu/1" }],
      "route": "left",
      "mediaId": "power-c19-c20",
      "quantity": 1
    }
  ]
}
```

## Data model

Schema ID: `dc-lab/rack-design@1` (accepts legacy `dc-lab/design@1`; stored per-design in `racks/<id>.json` by default where the file stem supplies `id`; see [`spec/project/project-folder.md`](../project/project-folder.md) and [`spec/project/schemas.md`](../project/schemas.md)).

### `RackDesign` (`dc-lab/rack-design@1`)

| field | type | required | default | meaning |
|---|---|---|---|---|
| `schema` | `'dc-lab/rack-design@1'` | no | `'dc-lab/rack-design@1'` | Schema identifier (written at top of per-design file) |
| `id` | `string` | yes | slugified `name` | Unique lowercase kebab-case id across `rackDesigns` (omitted in per-design file body; derived from filename stem) |
| `name` | `string` | yes | `'New rack design'` | Display name (sidebar falls back to `id` when blank) |
| `abbr` | `string` | yes | `abbrFromName(name)` | 1–4 uppercase `[A-Z0-9]` code shown on DC Layout tiles and sidebar badges |
| `templateId` | `string` | yes | `defaultRackTemplateId` | Referenced `RackTemplate.id` |
| `fallbackTileWidth` | `number` | no | `undefined` | Preserved floor-tile width if a custom `templateId` is deleted |
| `placements` | `Placement[]` | yes | `[]` | Devices placed in the rack |
| `cables` | `CableRun[]` | yes | `[]` | In-rack cable runs |
| `crossRack` | `CableEndpoint[]` | no | `undefined` | Connector legs leaving the rack for DC Layout cabling |
| `bomItems` | `Record<string, string>` | no | `undefined` | BOM vendor SKU picks (`<itemTypeId>` or `<cableId>@<lengthM>` → `ItemVariant.id`) |
| `bomSiAdjustable` | `Record<string, boolean>` | no | `undefined` | BOM `SI may adjust` flags (`BomLine.siKey` → `true`) |
| `notes` | `string` | no | `undefined` | Optional free-text notes |

### `Placement`

| field | type | required | default | meaning |
|---|---|---|---|---|
| `id` | `string` | yes | `'p'`, `'p-2'`, … | Unique placement id within the design |
| `deviceId` | `string` | yes | — | Referenced `DeviceDefinition.id` |
| `label` | `string` | yes | `<labelPrefix><N>` | Instance label (e.g. `SW1`, `SRV1`, `PDU1`) |
| `mount` | `{ kind: 'rack', position: number, face: 'front' \| 'rear' } \| { kind: 'side', elementId: string, slot: number }` | yes | — | Rack rail mount (1-based bottom unit) or side element 1-based slot index |
| `repeat` | `number` | no | `1` (omitted) | Rack-mounted repeatable devices only: stacked copy count (`> 1`); cleared/ignored on side mounts |
| `breakoutProfileId` | `string` | no | device's `defaultProfileId` | Optional selected `BreakoutProfile.id` |
| `groupSettings` | `Record<string, PortSetting>` | yes | `{}` | Instance overrides per `groupId` (`mode`, `reach`, `opticId`, `cableId`) |
| `portSettings` | `Record<string, PortSetting>` | yes | `{}` | Instance overrides per `portRef` (`<groupId>/<index>`) |

### `CableRun` & `CableEndpoint`

| field | type | required | default | meaning |
|---|---|---|---|---|
| `id` | `string` | yes | `'c'`, `'c-2'`, … | Unique run id within the design |
| `from` | `CableEndpoint[]` | yes | — | A-end connectors (or B-end connectors when an asymmetric cable fits in reverse) |
| `to` | `CableEndpoint[]` | yes | — | Opposite-end connectors |
| `route` | `'left' \| 'right'` | yes | `'left'` | Side cable channel used for length estimation and routing |
| `mediaId` | `string` | yes | — | Referenced `CableMedia.id` |
| `lengthM` | `number` | no | `undefined` (auto) | Manual cable length in metres (`> 0`); omitted = estimated from geometry |
| `quantity` | `number` | yes | `1` | Number of identical cables (`1` when any endpoint binds a specific `portRef`) |
| `itemId` | `string` | no | `undefined` | Optional fixed vendor SKU (`ItemVariant.id`) overriding the BOM pick for this run |

`CableEndpoint`: `{ placementId: string, portRef: string, connector?: number }` (`placementId` may carry `@<copyNum>` for stacked copy `>= 2`; `portRef: ''` = `Port: any`; `connector` = 1-based leg index).

## Rules

### Identity & renaming
1. **Design `id` validation** (`validateProjectItemId`):
   - Empty: `"Id cannot be empty"`.
   - Non-kebab-case (`/^[a-z0-9]+(?:-[a-z0-9]+)*$/`): `"Id must be lowercase kebab-case (a-z, 0-9, hyphens)"`.
   - Duplicate across `rackDesigns`: `"Id \"<newId>\" is already in use"`.
   - Renaming (`renameProjectItem`) cascades to all `layouts[].assignments[].designId`, rewrites `rack_design` / `device_labels` / `mapping` references in every topology YAML source, updates folder bindings, and records a single undo step.
2. **Abbreviation validation** (`abbrProblem`):
   - Empty: `"Abbreviation is required"`; `> 4` chars: `"At most 4 characters"`; invalid chars: `"Use letters and digits only"`.

### Mounting, overlaps & unmounted placements
3. **Rack placement rules** (`placementProblem`, `isUnmountedPlacement`):
   - Missing template: `"Unknown rack template"` (metrics warning: `"Unknown rack template \"<id>\""`).
   - Room-level facility device (`traits.facility`): `"<Category> is room-level facility equipment, not rack-mounted"`.
   - Invalid 0U device (`!traits.allowsZeroU`): `"<Category> height must be at least 1 <RU|OU>"`.
   - Full-depth check: `isFullDepth` when `device.depthMm > rack.depthMm / 2` (blocks both `front` and `rear` faces).
   - Rack body bounds: spans `[position, position + units - 1]`. Out of bounds → `"Does not fit (units <bottom>-<top> of <rack.units>)"`.
   - Overlap on same face (ignoring unmounted placements): `"Overlaps <other.label>"`.
   - Unit system mismatch (`unitSystemProblem`; fillers, `0U`, and `sideOnly` fit RU and OU alike): `"<deviceSystem> device does not fit a <rackSystem> rack"`.
   - `0U` on rack body: `"0U device mounts in a side element (PDU bay / sidepod), not in the rack body"`.
   - `sideOnly` category on rack body: `"<Category> mounts only in a side element slot (sidepod), not on the rack body"`.
   - Side mount checks: missing element → `"Unknown side element"`; category rejected → `"<el.name> does not accept <Category> (takes <acceptsLabel>)"`; missing slot → `"<el.name> has no slot <n>"`; invalid/overlapping slot → `sideSlotProblem`; too tall (`unitsIn > slot.units`) → `"Too tall for <el.name> slot <n> (<slot.units><RU|OU>)"`; slot occupied → `"Side slot occupied"`.
   - **Unmounted placements**: any placement failing physical mounting (missing template, facility/invalid 0U, removed/incompatible side element or slot, out-of-bounds slot or rack span, too tall for slot, side-only on rack body, or RU/OU mismatch) is excluded from the rack frame, Cabling view, metrics, and BOM, listed under `Device → Unmounted devices`, and drawn as selectable red callouts below the Elevation.
4. **Repeatable placements** (`repeatCount`, `sizedDevice`, `expandPlacements`):
   - Side mounts always clear and ignore `repeat` (`repeatCount === 1`).
   - Growing `repeat` copies any `crossRack` marks that were set uniformly across all previous copies onto the newly added copies.
   - The `Repeat` input in `designer.right.device` holds typed drafts until commit (`blur`, `Enter`, `Ctrl/Cmd+S`, or step `change`, with `Escape` reverting) so partial digits while typing a larger count never prune cables or cross-rack marks on higher copies.
   - `duplicatePlacement` places a copy directly above the source, else at the closest free unit on the same face (or first free side slot); if none fits, reports `"No free space in rack for a copy"`.

### Port-attached cables, in-rack cable runs & cross-rack marks
5. **Port-attached `cableId` validation** (`placementPortCableProblems`, `pruneIncompatiblePlacementCables`):
   - Editing `Speed / breakout`, `Module Type`, `Module`, or `Breakout profile` in `designer.right.device` automatically clears invalidated `cableId` overrides.
   - Stale overrides from catalog edits or loaded files surface in `PlacementPanel`, `RackSummaryPanel`, and DC Layout warnings without billing them or their active wattage:
     - `"<group.label|portRef>: unknown cable \"<cableId>\""`
     - `"<group.label|portRef>: cable \"<media.name>\" is incompatible with <target>"`
6. **Auto-estimated cable length** (`estimateLengthM`, `effectiveLengthM`):
   - `mm = max over all (a, b) endpoint pairs of (a.toChannelMm[route] + b.toChannelMm[route] + |a.heightMm - b.heightMm|)`.
   - Rack device horizontal distance to either channel = `rack.widthMm / 2`; side device = distance through non-internal nearer side elements + `el.widthMm / 2` (plus `rack.widthMm` when routed to the opposite side). Internal elements (`inside: true`) add no horizontal pass-through distance.
   - Endpoint height = unit span midpoint for rack devices and RU-high side devices (at top of slot), individual outlet vertical position down the strip for 0U vertical PDUs, or slot midpoint for other 0U devices.
   - Rounded up: `ceil((mm / 1000 + 0.2) / 0.5) * 0.5` (0.2 m bend-radius slack, 0.5 m step). Positive manual `lengthM` overrides the estimate; runs touching an unmounted placement have effective length `0`.
7. **In-rack cable run validation** (`cableIssues`, `isCompatibleCableRun`, `unboundCableRunDiagnostics`):
   - Asymmetric cables automatically evaluate forward (`A → B`) and reverse (`B → A`) orientation (`cableRunEndOrientation`).
   - Exact problem messages:
     - Missing media: `"Unknown cable <mediaId>"`.
     - Non-positive quantity: `"<media.name>: cable quantity must be at least 1"`.
     - Missing/unmounted endpoint: `"<A|B>: unknown device placement \"<id>\""`, `"<label>: unknown device \"<id>\""`, `"<label>: <src> is in unknown side element \"<id>\""`, `"<label>: <el> has no slot <n>"`, `"<label>: <placementProblem>"`.
     - Missing port / connector leg: `"<label>: port does not exist on <device>"`, `"<label>: port has <n> connector(s)"`.
     - Connector / direct-attach speed / gender / fiber mismatch: `"<label> is <legConn>, cable end is <endConn>"`, `"<label> runs at <legSpeed>, cable end is <plugSpeed>"`, `"<label>: <endGender> cable end, port takes <legGender> <legConn>"`, `"<label> (<reach>) takes <MMF|SMF>, cable is <SMF|MMF>"`, `"<label> pigtail takes <MMF|SMF>, cable is <SMF|MMF>"`.
     - `Port: any` compatibility & capacity: `"<A|B> <dev> has no compatible ports for <media> (<endDesc>)"`, `"<A|B|A/B> <dev> needs <n> compatible in-rack <port(s)|connector(s)> for <media>, only <avail> available[ (<reasons>)]"`. Pass-through allocation prioritizes ports whose opposite-face peer is already active (`cross-rack` or wired).
     - Excess endpoints: `"<n> <A|B> ends but cable has <max> <A|B> connector(s)"`.
     - Length & reach: `"<media.name>: cable length must be greater than 0 m"`, `"<media.name>: cannot estimate cable length"`, `"<media.name> length <len> m exceeds max <maxLengthM> m"`, `"<media.name> length <len> m exceeds <opticName> max reach <reachM> m"` (optical/copper cables check both plugged optic `reachM` and CPO/NPO `engineReachM`).
     - Collisions: `"<endpoint> is already connected"`, `"<endpoint> is a cross-rack port"`.
   - Runs failing `isCompatibleCableRun` or with `effectiveLengthM <= 0` remain flagged in warnings and are excluded from BOM and rack power metrics (over-length runs still count in BOM/power while surfacing length warnings).
8. **Cabling view assignment & cross-rack guards** (`planCable`, `toggleCrossRack`):
   - `planCable` checks both orientations and returns errors: `"Select connectors on both ends"`, `"Pick a cable"`, `"<label> is unmounted"`, `"<port> is already connected"`, `"<port> is a cross-rack port"`, `"<n> <A|B> connectors is not a multiple of <m> (cable <A|B> end)"`, `"<a> cable(s) on A but <b> on B"`, or `"<media.name> does not fit the selected connectors"`.
   - `toggleCrossRack` errors: `"Select connectors first"`, `"<label> is unmounted"`, `"<port> has an in-rack cable"`.
   - `reconcileDesignPorts` runs after design edits to prune deleted profile/port settings, drop cable endpoints on removed ports, trim excess unbound ends on media switch, and reconcile `crossRack` leg counts and in-rack exclusions.

### Rack metrics & BOM
9. **Power medium split & rack-wide warnings** (`computeRackMetrics`, `rackPowerWarnings`):
   - Devices are classified as DC busbar-fed (`isBusbarFedDevice`: active non-supplier, non-cooling, non-filler, non-passive device with no cordable PSU inlets) or AC cord-fed. Power suppliers split into busbar (`power-shelf` or `Busbar` inlet) vs AC cord (`pdu`). Invalid placements do not contribute to supply capacity or cooling capacity.
   - `typicalW` and `maxW` sum mounted device power (incl. CDU/chiller `pumpW` and vendor item overrides), mounted optics (`opticPowerW`), unwired port-attached active cables (`activeCableW`), and compatible in-rack active cable runs (`cableAssemblyPowerW × quantity`, split between busbar and cord by endpoint share).
   - `0` rack rating / `0` max load / `0` supply capacity means unrated / external supply (no warning).
   - Exact rack warnings:
     - `"Max power <maxW> exceeds rack rating <rackMaxPowerW>"`
     - `"Max [busbar |AC ]power <draw> exceeds supply capacity <cap>"` (`busbar` / `AC` qualifier shown when the rack has mixed busbar + cord loads/supplies)
     - `"Payload <deviceWeightKg> kg exceeds rated load <maxLoadKg> kg"`
10. **Rack BOM tree & port-attached cable deduction** (`buildRackBomTree`, `buildRackBom`, `portCableQuantityAndPower`):
    - Tree structure: Level 0 = design root → Level 1 = `Rack frame — <template>` (qty 1, with rack-mounted devices at Level 2 and their optics + unshared port-attached cables at Level 3), one node per side element (with its devices at Level 2), optional `Port-attached cables` (asymmetric or multi-connector port-attached cables shared across `>= 2` device lines, paired across A/B ends before `Math.ceil` rounding), and optional `In-rack cables` (compatible runs grouped by `<cableId>@<lengthM>` or `<cableId>@<lengthM>#<fixedItemId>`).
    - `reserved` placements are omitted from device count and BOM.
    - Port-attached cables deduct connector legs already wired by compatible bound or `Port: any` in-rack cable runs (`compatibleWiredLegsByPort`), divide unwired legs by the matched cable end's connector count, and pair asymmetric A/B sides (`max(aPlugs/aCount, bPlugs/bCount) + symPlugs/symCount + passiveCables`) so `buildRackBomTree`, `buildRackBom`, and DC BOM agree on quantities and wattage.
    - CSV export (`bomTreeToCsv`) emits rows in tree order with leading `Level` (`0..3`), `Item`, `Category`, `Vendor / Model (PN)`, all `showInBom` custom properties, `Qty`, `SI may adjust` (`Yes` / `''`), `Unit W`, `Total W`, and `Notes`.

## UI

- `designer.left.header` — Title `"Rack designs"`, **+ New** (`NewDesignForm`: Name, auto-derived Abbreviation `≤ 4`, Rack template defaulting to an RU IT rack with IT templates listed before infra templates), Duplicate (`⧉`, reserving topology/layout FK ids), and Delete (`✕`).
- `designer.left.filter` — Filter input matching design name, id, template name, and placed device labels/names, plus Expand all / Collapse all.
- `designer.left.tree` — Rack designs grouped by rack template name (or `<templateId> (missing)`), badge `<abbr> · <typicalW>`.
- `designer.left.device-palette` — Lower draggable-split `Device palette`: category tree (`Type → Item type`) filtered to devices compatible with the rack's unit system (hiding `facility` devices and noting how many other-unit-system devices are hidden). Shows `"Create a device in Devices first."` when the project has no rack-mountable devices and `"No matches."` when the filter hides all compatible devices. Drag onto Elevation or double-click to mount at `defaultMount`.
- `designer.left.rail` / `designer.right.rail` — Collapsible pane rails (inspector defaults to 640 px so the BOM table fits).
- `designer.canvas.toolbar` — Design title, transient error/status message, `⚠ N problem(s)` badge, actions, view menus, `Export SVG`, zoom, and maximize.
- `designer.canvas.actions` — `Elevation` | `Cabling` view switcher, Duplicate device (`⧉`, `Ctrl+D`), Delete device (`✕`, `Del`/`Backspace`), and `Undo` (`Ctrl+Z`; redo `Ctrl+Shift+Z` / `Ctrl+Y`). Duplicate/Delete buttons apply only to an Elevation device selection; `Del`/`Backspace` removes a selected cable run in either view (ignored while typing in inputs).
- `designer.canvas.view` — `Views` menu (`Front`, `Rear` — at least one stays checked — plus `Rack info` toggle in Elevation), `Devices n/m` filter (hiding non-filler devices and links touching them; drawing-only), and `Cables n/m` filter (by cable media grouped by cable type; drawing-only).
- `designer.canvas.zoom` / `designer.canvas.maximize` — Shared `CanvasFrame` zoom (`25%–400%`, `Ctrl+wheel`) and maximize (`⤢` / `⤡` / `Esc`) controls.
- `designer.canvas.viewport`:
  - **Elevation (`RackElevation`)**: front and rear panels side by side (filtered by `Views`). Full-depth devices and devices with opposite-face ports draw faded/dashed on the other face; side elements show only on their configured `faces`. Supports HTML drag-and-drop from the palette (centering multi-U/repeated preview on pointer, clamping inside rack) and pointer drag to move placed devices (4 px jitter threshold, no-op moves skipped). Cable links merge runs sharing the same device set and side channel into non-crossing nested gutter lanes (with riser gaps and top/bottom bypass bands around intervening bays/rails). Problems highlight devices red (`!`), cable runs with red casing, rack-wide warnings with red frame + footer text, and unmounted devices as red selectable callouts below the rack.
  - **Cabling (`CablingView`)**: front and rear blocks side by side with 0U side strips flanking their configured face(s) and RU-high side devices aligned in rows with overlapping rack devices; portless devices are omitted. Press-and-drag across connectors to select/deselect (auto-splits into `[A]` and `[B]` via `splitSelection`); toolbar offers `Cable (n fit)` (or `"No cable fits the selection"` when none physically matches, keeping compatible cables selectable when blocked by count/occupancy so `.warn` explains why), `Route` (`auto (shorter)` / `Left side` / `Right side`), `Assign`, `Mark cross-rack` / `Unmark cross-rack`, `Clear`, warnings, and hover status. Renders assigned cables (including expanded `Port: any` and `quantity > 1` assemblies) as colored polylines routed through per-face left/right channels with focus highlighting and `Esc` clearing.
- `designer.right.tabs` — `Source:` line, editable `Id` (`ItemIdField` committing on Enter/blur with cascading rename), `Name`, `Abbreviation (≤ 4)`, `Rack template` selector (enabling recovery of deleted custom templates), and tabs `BOM & metrics` | `Device` | `Cables (n)`.
- `designer.right.bom-metrics` — `StatGrid` (Units, Devices, Typical power, Max power, Supply capacity, optional Cooling capacity, Rack rating, Total weight, Payload / limit), combined `WarningList` (metrics + cable warnings), and `BomTreeTable` with vendor SKU pickers, `SI may adjust` checkboxes, and `Export CSV`.
- `designer.right.device` — `PlacementPanel` (`Instance`: Label, summary, warnings, `Move to free unit` / `Move to free side slot` recovery button, `Repeat` for rail-mounted repeatable devices, `Bottom unit` + `Face` or `Side slot` picker, `Breakout profile`; `Port groups (this instance)` accordion; `Ports` mini-faceplate + `PortConfigEditor`; `Remove device`), or `Unmounted devices` picker when unselected.
- `designer.right.cables` — `CablesPanel` (`+ Cable`, disabled with no mounted devices) and collapsible `CableEditor` (Cable picker with summary/fiber usage, `Item (vendor / PN)` override, A/B `EndpointEditor` lists with `+ A/B connector` up to matched end count, `Route`, `Quantity` locked to `1` when any port is bound, `Length` auto/manual, inline warnings, and `Remove`).

## Decisions

- **Side-by-side Front & Rear in both Elevation and Cabling** — Enables front-to-rear cabling and PSU-to-PDU power wiring directly in one view, with `Views` menu for focusing a single face ([`#23`](https://github.com/r12f/dc-lab/pull/23), [`#193`](https://github.com/r12f/dc-lab/pull/193)).
- **Expand repeatable placements into physical instances for cabling and metrics** — Keeps the rack elevation clean (`×n`) while allowing every stacked copy to be cabled, traced, and counted accurately ([`#17`](https://github.com/r12f/dc-lab/pull/17), [`#90`](https://github.com/r12f/dc-lab/pull/90), [`#182`](https://github.com/r12f/dc-lab/pull/182)).
- **Exclude unmounted placements and incompatible runs from BOM & metrics** — Surfaces errors prominently (red callouts, warnings) without distorting power, weight, or procurement counts ([`#87`](https://github.com/r12f/dc-lab/pull/87), [`#92`](https://github.com/r12f/dc-lab/pull/92), [`#101`](https://github.com/r12f/dc-lab/pull/101)).
- **Separate busbar vs AC cord power accounting** — Prevents false supply overload warnings on hybrid racks with both DC busbar power shelves and AC PDUs ([`#109`](https://github.com/r12f/dc-lab/pull/109)).
- **Pair and pool shared breakout port-attached cables in the BOM tree** — Ensures `buildRackBomTree`, `buildRackBom`, and DC BOM match on quantities and active wattage while deducting wired in-rack runs ([`#94`](https://github.com/r12f/dc-lab/pull/94), [`#115`](https://github.com/r12f/dc-lab/pull/115), [`#116`](https://github.com/r12f/dc-lab/pull/116), [`#136`](https://github.com/r12f/dc-lab/pull/136)).
- **Resolve `Port: any` runs onto concrete assemblies with pass-through peer priority** — Enables full validation, Cabling view rendering, occupancy blocking, and Topo tracing on device-level cable runs ([`#120`](https://github.com/r12f/dc-lab/pull/120), [`#181`](https://github.com/r12f/dc-lab/pull/181), [`#183`](https://github.com/r12f/dc-lab/pull/183), [`#188`](https://github.com/r12f/dc-lab/pull/188)).
- **Bypass routing around intervening side bays and rear cards** — Keeps Elevation and Cabling lines unobstructed across complex multi-bay sidepod racks ([`#191`](https://github.com/r12f/dc-lab/pull/191), [`#192`](https://github.com/r12f/dc-lab/pull/192)).
- **Editable cascading rack design `id`** — Aligns per-design file names (`racks/<id>.json`) with layout assignments and topology YAML references in a single undo step ([`#212`](https://github.com/r12f/dc-lab/pull/212)).

## Code & tests

- **Domain**: `src/domain/design/{types,factory,abbr,sizing,placement,metrics,issues,cabling,connectors,cable-assign,cross-rack,optics,bom-items,device-filter,memo}.ts`, `src/domain/bom/{types,bom-builder,columns,csv,rack-bom,rack-bom-tree}.ts`, `src/domain/project/{rename,migrate}.ts`
- **Features & UI**: `src/features/designer/{designer-module,design-inspector,new-design-form,device-palette,device-filter-menu,rack-elevation,placed-device,mount-at,cable-routes,cable-routes-drawing,cabling-view,cabling-lines,rack-summary-panel,placement-panel,group-optics-editor,port-config-editor,cables-panel,cable-editor,endpoint-editor,use-design-editor}.ts*`, `src/ui/{bom-tree-table,bom-table,item-id-field,port-setting-fields}.tsx`
- **Tests**: `src/domain/__tests__/{active-cable-bom-power,bom-run-item-si,bom-tree-csv,breakout-portcable-dc-bom-qty-and-watts,breakout-profile-cleanup-and-unrated-rack-stats,cable-assign,cable-editor-quantity-and-zero-length,cable-gutter,cable-max-length,cabling,cabling-panels-mismatch-and-port-warnings,cabling-sideways,cabling-trunks-and-multi-device-split,cabling-view-filter-occupancy,cabling-view-pdu-detour,cabling-view-port-any,cabling-view-routes,cabling-view-single-face-sides,cross-rack,design,design-abbr,design-issues,design-memo,designer-cable-switch-and-port-selection,designer-cabling-and-cable-selection-shortcuts,designer-cross-rack-and-cable-issues,designer-new-default-and-zero-rack-guard,device-filter,device-palette,duplicate-placement,elevation-faces,elevation-port-any-faces,elevation-repeated-and-same-device-cables,elevation-side-cable-routing,elevation-sidepod-cable-faces,elevation-unmounted-and-single-face-bounds,hybrid-busbar-ac-pdu-racks,incompatible-inrack-cables-bom-and-tracing,pass-through-port-any-allocation,pdu-outlet-length,port-any-compatibility-and-capacity,port-any-inrack-cable-deduction,port-cable-invalidation-and-double-billing,power-cable-editor,project-item-rename,rack-bom-tree-breakout-portcables,rack-colors,rack-designer-fixes,rack-elevation-click-jitter-and-noop-drag,rack-elevation-multi-u-and-repeat-drag-preview,rack-palette,repeatable-placements-metrics-topo-trace,repeatable-port-items,reverse-asymmetric-inrack-cables,side-slot-repeatable-reset,unit-system-side-accepts-and-dc-rack-warnings,unmounted-placements-metrics-bom-topo}.test.ts*`
