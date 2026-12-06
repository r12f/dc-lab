# DC Layout
> Whole-data-center floor plan (`DC › colo › row › rack`), power and cooling checks, cross-rack cabling, topo tracing, and DC BOM · Level: L12 · UI: `layout.*` (see [`spec/app/ui-map.md`](../app/ui-map.md))

## Concepts

A **DC layout** models an entire data center in top view (`x` grows east/right, `y` grows south/down, units in millimetres):

- **Data center (`DcLayout`)**: top-level container holding one or more **colos**, all **rack assignments**, **cross-rack cables**, display **view rotation**, and **DC BOM** picks. Stored as one per-design file per layout under `layouts/<id>.json` by default (see [`spec/project/project-folder.md`](../project/project-folder.md)).
- **Colo (`Colo`)**: one room / data hall placed on the DC plan at `(x, y)` (north-west corner, mm), with its own `room` dimensions, `whitespace` (rack area), `rows`, `aisles`, `sequence`, overhead `trays`, floor `facilities`, wall `doors`, and optional `powerBudgetKw`.
- **Rack area (`whitespace`)**: rectangle inside a colo's room where rows and aisles pack automatically. Rows and aisles have no stored `(x, y)` coordinates — their geometry is derived from `sequence`.
- **Row block**: a horizontal band of vertical (north–south) rows and lengthwise aisles packed west-to-east inside `whitespace`. A **cross aisle** (`cross: true`) runs east–west across `whitespace` to end one row block and start the next south of it.
- **Row & Tile**: a row runs north–south and holds `tileCount` tiles (0-based from the north end), each `tileWidthMm` along the row and `tileDepthMm` across it, with `frontFacing` (`east` or `west`, facing the cold aisle) and `powerBudgetKw`.
- **Aisle**: a `cold` or `hot` band in `sequence`, either lengthwise between rows (`widthMm` east–west) or a cross aisle (`cross: true`, `widthMm` north–south).
- **Cable tray (`CableTray`)**: overhead `data` or `power` tray drawn above the floor — either an **aisle tray** running along an aisle/cross aisle (`overId`, optional `offsetMm`), or a **floating tray** (`floating: true`) running east–west over rack tops from band `fromId` to band `toId` at north edge `y`.
- **Facility (`Facility`)**: floor-mounted support equipment (`pdu`, `cooling`, or `other`) placed freely inside a colo's room, optionally backed by a catalog device (`deviceId`) and linked to fed rows (`rowIds`) or cooled hot aisles (`aisleIds`).
- **Door (`Door`)**: wall opening on a colo's `north`, `south`, `east`, or `west` wall with `kind` (`entry` or `exit`) and opening style (`swing`).
- **Rack assignment (`RackAssignment`)**: one instance of an L11 [`RackDesign`](../l11/rack-designer.md) placed in a row at `startTile` (which may be fractional for 1.5-tile templates) with a DC-unique `label`. Power and CDU racks may also carry explicit `serves[]` IT rack IDs.
- **Cross-rack cable (`CrossRackCable`)**: a trunk connecting marked cross-rack connectors (`design.crossRack`) between two distinct racks, either within the same colo or across colos.
- **Topo trace (`TopoTrace`)**: a session-only (unsaved) connectivity graph walked from an A side (optionally shortest paths to a B side) across in-rack cables, cross-rack cables, pass-through panels, and data-forwarding devices.

Example (minimal 1-colo layout):

```yaml
schema: dc-lab/layout@2
name: Campus DC 1
colos:
  - id: colo-1
    name: C01
    x: 0
    y: 0
    powerBudgetKw: 1200
    room: { widthMm: 20000, depthMm: 16000 }
    whitespace: { x: 3000, y: 2000, widthMm: 14000, depthMm: 12000 }
    rows:
      - { id: row-1, name: Row 1, tileCount: 20, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 400, frontFacing: east }
      - { id: row-2, name: Row 2, tileCount: 20, tileWidthMm: 600, tileDepthMm: 1200, powerBudgetKw: 400, frontFacing: west }
    aisles:
      - { id: aisle-1, kind: cold, widthMm: 1200 }
    sequence: [row-1, aisle-1, row-2]
    trays:
      - { id: tray-1, kind: data, overId: aisle-1, widthMm: 600 }
    facilities: []
    doors:
      - { id: door-1, name: Entry, wall: south, offsetMm: 9400, widthMm: 1200, kind: entry }
assignments:
  - { id: r, rowId: row-1, startTile: 0, designId: gpu-rack, label: C01-Row1-01 }
```

## Data model

- **Schema ID**: `dc-lab/layout@2` (`LAYOUT_SCHEMA`). Legacy `dc-lab/layout@1` (`LEGACY_LAYOUT_SCHEMA`) single-room layouts migrate automatically on load into a single colo (`id: "colo-1"`, `name: "C01"`, `x: 0`, `y: 0`, no `powerBudgetKw`), converting legacy horizontal rows, `aisleId` → `overId`, and `feeds[]` → PDU `rowIds` while preserving all IDs, existing unprefixed rack labels, cross-rack cables, and BOM picks; saving always writes `dc-lab/layout@2` (see [`spec/project/schemas.md`](../project/schemas.md)).
- In `dc-lab/project@2` folders, each layout lives in its own JSON file (`layouts/<id>.json` by default; existing `.yaml`/`.yml` files stay supported) with `schema` at the top and `id` derived from the file stem.

### `DcLayout`

| field | type | required | default | meaning |
|---|---|---|---|---|
| `schema` | `'dc-lab/layout@2'` | no (set on save) | `'dc-lab/layout@2'` | Schema identifier |
| `id` | `string` | yes | file stem / slug | Unique lowercase kebab-case layout ID across `project.layouts` |
| `name` | `string` | yes | `'New DC layout'` | Display name of the data center |
| `colos` | `Colo[]` | yes | `[newColo()]` | Ordered list of colos on the DC plan |
| `assignments` | `RackAssignment[]` | yes | `[]` | All rack assignments across all colos |
| `viewRotation` | `0 \| 90 \| 180 \| 270` | no | `0` | Clockwise display rotation (degrees); plan data stays north-up |
| `crossCables` | `CrossRackCable[]` | no | `undefined` | Cross-rack cables within or across colos |
| `bomItems` | `Record<string, string>` | no | `undefined` | DC BOM vendor item picks: pick key (`<mediaId>@<lengthM>` or facility `deviceId`) → item variant ID |
| `bomSiAdjustable` | `Record<string, boolean>` | no | `undefined` | DC BOM "SI may adjust" flags: `siKey` → `true` |

### `Colo`

| field | type | required | default | meaning |
|---|---|---|---|---|
| `id` | `string` | yes | `'colo-1'` (`colo-N`) | Unique colo ID within the layout |
| `name` | `string` | yes | `'C01'` (`C0N`) | Display name, unique within the layout |
| `x` | `number` | yes | `0` | North-west corner X on the DC plan (mm) |
| `y` | `number` | yes | `0` | North-west corner Y on the DC plan (mm) |
| `powerBudgetKw` | `number` | no | `undefined` | Optional IT power limit (kW); unset = no limit |
| `room` | `{ widthMm: number; depthMm: number }` | yes | `{ widthMm: 20000, depthMm: 16000 }` | Hall dimensions (mm) |
| `whitespace` | `Rect` (`{ x, y, widthMm, depthMm }`) | yes | `{ x: 3000, y: 2000, widthMm: 14000, depthMm: 12000 }` | Rack area rectangle inside `room` (mm) |
| `rows` | `Row[]` | yes | `[]` | Vertical rack rows in this colo |
| `aisles` | `Aisle[]` | yes | `[]` | Lengthwise and cross aisles in this colo |
| `sequence` | `string[]` | yes | `[]` | Row and aisle IDs packed west-to-east; a cross aisle splits into the next row block south |
| `trays` | `CableTray[]` | yes | `[]` | Overhead aisle and floating cable trays |
| `facilities` | `Facility[]` | yes | `[]` | Floor support equipment (PDUs, cooling units, other) |
| `doors` | `Door[]` | yes | `[]` | Doors on the room perimeter walls |

### `Row`, `Aisle`, `CableTray`

| type.field | type | required | default | meaning |
|---|---|---|---|---|
| `Row.id` | `string` | yes | `row` / `row-N` | DC-unique band ID |
| `Row.name` | `string` | yes | `'Row N'` | Non-empty row name, unique within its colo |
| `Row.tileCount` | `number` | yes | `20` | Number of tiles along the row (north–south) |
| `Row.tileWidthMm` | `number` | yes | `600` | Tile pitch along the row (north–south, mm) |
| `Row.tileDepthMm` | `number` | yes | `1200` | Row width across the row (east–west, mm) |
| `Row.powerBudgetKw` | `number` | yes | `400` | Typical-power budget for the row (kW) |
| `Row.frontFacing` | `'east' \| 'west'` | yes | `'west'` | Side of the row facing the cold aisle |
| `Aisle.id` | `string` | yes | `aisle` / `aisle-N` | DC-unique band ID |
| `Aisle.kind` | `'hot' \| 'cold'` | yes | `'cold'` | Thermal aisle kind |
| `Aisle.widthMm` | `number` | yes | `1200` (`1800` for cross) | East–west width (lengthwise) or north–south width (cross aisle), mm |
| `Aisle.cross` | `boolean` | no | `undefined` (`true` for cross) | Runs east–west across `whitespace` between row blocks |
| `CableTray.id` | `string` | yes | `tray` / `tray-N` | DC-unique tray ID |
| `CableTray.kind` | `'data' \| 'power'` | yes | `'data'` | Only `data` trays route cross-rack cable traces |
| `CableTray.widthMm` | `number` | yes | `600` (`300` for floating) | Tray width across its travel axis (mm) |
| `CableTray.overId` | `string` | no | — | Aisle tray: aisle or cross aisle ID it runs along |
| `CableTray.offsetMm` | `number` | no | `0` | Aisle tray: transverse shift from aisle centre (+ = east / south, mm) |
| `CableTray.floating` | `boolean` | no | `undefined` | `true` for a floating tray running east–west across rows |
| `CableTray.fromId` | `string` | no | — | Floating tray: west boundary band ID (included) |
| `CableTray.toId` | `string` | no | — | Floating tray: east boundary band ID (included) |
| `CableTray.y` | `number` | no | block midpoint | Floating tray: north edge inside the colo room (mm) |

### `Facility` & `Door`

| type.field | type | required | default | meaning |
|---|---|---|---|---|
| `Facility.id` | `string` | yes | `<kind>` / `<kind>-N` | DC-unique facility ID |
| `Facility.kind` | `'pdu' \| 'cooling' \| 'other'` | yes | — | Equipment role; determines valid `deviceId` categories (`pdu`: `dc-pdu`; `cooling`: `chiller`/`cdu`; `other`: none) |
| `Facility.name` | `string` | yes | `'PDU N'` / `'CRAH N'` / `'Facility N'` | Display label |
| `Facility.x`, `y`, `widthMm`, `depthMm` | `number` | yes | `pdu`: `1200×800`, `cooling`: `2400×900`, `other`: `1200×1200` | Footprint rectangle inside the colo room (mm) |
| `Facility.deviceId` | `string` | no | `undefined` | Catalog device ID supplying default max power and BOM item |
| `Facility.capacityKw` | `number` | no | item capacity | Explicit max power / cooling capacity override (kW) |
| `Facility.rowIds` | `string[]` | no | `undefined` | PDU only: IDs of rows this PDU feeds |
| `Facility.aisleIds` | `string[]` | no | `undefined` | Cooling only: IDs of hot aisles this unit serves |
| `Door.id` | `string` | yes | `door` / `door-N` | DC-unique door ID |
| `Door.name` | `string` | yes | `'Entry'` (first) / `'Door N'` | Display label |
| `Door.wall` | `'north' \| 'south' \| 'east' \| 'west'` | yes | `'south'` | Perimeter wall hosting the door |
| `Door.offsetMm` | `number` | yes | centred | Offset from west end (`north`/`south`) or north end (`east`/`west`), mm |
| `Door.widthMm` | `number` | yes | `1200` | Door leaf / opening width (mm) |
| `Door.kind` | `'entry' \| 'exit'` | yes | `'entry'` (first) / `'exit'` | Main entrance (drawn bold with `ENTRY`) vs other doors |
| `Door.swing` | `'in' \| 'out' \| 'slide-left' \| 'slide-right'` | no | `'in'` | Opening direction (left/right as seen from inside facing the door) |

### `RackAssignment`, `CrossRackCable`, and Session `TopoTrace`

| type.field | type | required | default | meaning |
|---|---|---|---|---|
| `RackAssignment.id` | `string` | yes | `'r'` / `'r-N'` | Unique assignment ID within the layout |
| `RackAssignment.rowId` | `string` | yes | — | Row ID hosting the rack |
| `RackAssignment.startTile` | `number` | yes | — | 0-based start position from the row's north end (may be fractional) |
| `RackAssignment.designId` | `string` | yes | — | Referenced `RackDesign.id` |
| `RackAssignment.label` | `string` | yes | `C01-Row1-01` | Non-empty DC-unique rack display label |
| `RackAssignment.serves` | `string[]` | no | `undefined` | Power/CDU racks only: explicit list of IT `RackAssignment.id`s served (unset = adjacent IT racks in row) |
| `CrossRackCable.id` | `string` | yes | `'xc'` / `'xc-N'` | Unique cross-rack cable ID |
| `CrossRackCable.mediaId` | `string` | yes | — | Catalog `CableMedia.id` |
| `CrossRackCable.from`, `to` | `CrossRackEnd[]` | yes | — | Ordered connector ends on rack A and rack B (`{ assignmentId, placementId, portRef, connector? }`) |
| `TopoTrace` *(session only)* | `{ id, name, customName?, layoutId, a, b?, start, links }` | — | — | Kept in `useTraces` (not persisted); `a`/`b` are `{ assignmentId, ports?: TracePortPick[] }`, `links` are `{ a, b, kind: 'cable'\|'cross'\|'pass', mediaId?, cable? }` |

## Rules

### Identity, naming & cascading updates

1. **Element ID uniqueness**: row, aisle, tray, facility, and door IDs are unique across the entire `DcLayout`. Layout IDs are lowercase kebab-case and unique across `project.layouts`; renaming a layout ID updates folder bindings, selection state, session `TopoTrace.layoutId`, and `layoutEpochs` in one undo step.
2. **Colo name uniqueness**: colo names must be non-empty and unique within a layout.
   - `Colo name cannot be empty`
   - `Colo name "<name>" is already used`
3. **Row name uniqueness (per colo)**: row names must be non-empty and unique within each colo (different colos may both have `R01`).
   - Inspector validation: `Row name cannot be empty` · `Row name "<name>" is already used`
   - `DC totals` / row warnings (prefixed `<coloName>: ` when the DC has multiple colos): `Unnamed row: row name cannot be empty` · `Duplicate row name "<name>"`
4. **Rack label uniqueness (DC-wide)**: rack labels must be non-empty and unique across all colos. New racks receive a colo-prefixed automatic label (`rackLabel(coloName, rowName, startTile)` → `<colo>-<row>-<01-based tile>`, spaces stripped); migrated `layout@1` racks preserve unprefixed `<row>-<tile>` labels. Moving racks, renaming a row, or renaming a colo updates automatic labels in place (avoiding collisions via sequential ` 2`, ` 3` suffixes) while leaving custom labels untouched.
   - Inspector validation: `Rack label cannot be empty` · `Rack label "<label>" is already used`
   - `DC totals` warnings: `<rowLabel> tile <tile>: rack label cannot be empty` · `Duplicate rack label "<label>"`

### Floor-plan arrangement & geometry

5. **Derived packing (`computeFloorPlan`)**: each colo computes its floor plan independently inside `whitespace`. Cross aisles split `sequence` into row blocks stacked north-to-south from `whitespace.y`. Within each block, rows (`widthMm = tileDepthMm`, `depthMm = tileCount × tileWidthMm`) and lengthwise aisles (`widthMm = aisle.widthMm`, `depthMm = blockDepth`) pack edge-to-edge from `whitespace.x`. Each block's depth equals its longest row, except the last block extends at least to `whitespace.y + whitespace.depthMm - y`. Cross aisles span `whitespace.widthMm` east–west with `depthMm = aisle.widthMm`. Row headers (`1040 mm` tall) draw north of the row over whatever sits above it and consume no floor space.
6. **DC plan coordinates & colo overlap**: a rack's DC-plan position is `(colo.x + inRoomX, colo.y + inRoomY)`. New colos are placed `COLO_GAP_MM` (`3000 mm`) east of the rightmost colo with the last colo's room size; dragging snaps to `SNAP_MM` (`100 mm`). Overlapping colos warn in `DC totals` and highlight in alert colour:
   - `<colo A> overlaps <colo B>`
7. **Colo arrangement warnings (`floorWarnings`)** (each prefixed `<coloName>: ` when `layout.colos.length > 1`):
   - `Rack area extends outside the room (<W> × <D> mm)`
   - `Rows and aisles need <usedWidthMm> mm; rack area is <ws.widthMm> mm wide`
   - `Row blocks and cross aisles need <usedDepthMm> mm; rack area is <ws.depthMm> mm deep` (when `blocks.length > 1`)
   - `<row.name> is <rowLength> mm long; rack area is <ws.depthMm> mm deep` (when `blocks.length <= 1`)
   - `<f.name> extends outside the room (<W> × <D> mm)`
   - `<f.name> overlaps the rack area`
   - `Door <d.name> extends outside the <d.wall> wall (<wallLen> mm)`
   - `Tray <t.id> runs over nothing`
   - `Floating tray <t.id> extends outside the room`
8. **Room resize clamping (`resizeColoRoom`)**: resizing a colo's room re-clamps wall-mounted doors (`0 <= offsetMm <= wallLen - widthMm`), floor facilities (`0 .. room - size`), and floating trays (`0 <= y <= room.depthMm - widthMm`) inside the room. Editing a floating tray's `Width mm` also re-clamps `y`.
9. **Deletion cleanup**: deleting rows removes their rack assignments, trims `sequence`, drops trays referencing those rows, prunes facility `rowIds`, strips removed racks from remaining sidecars' `serves` (reverting to `undefined` if all explicit entries vanish), and drops incident `crossCables`. Deleting colos performs the same cleanup across all rows of the removed colos.

### Tile assignment, rack bounds & moves

10. **Fractional tile occupancy**: an assignment occupies `[startTile, startTile + tileWidthOf(design))` tiles, where `tileWidthOf` uses the template's [`footprintTiles`](../l11/rack-frames.md) width (or `design.fallbackTileWidth` if the template was deleted, else `1`). Placing on a tile partly occupied by a prior fractional rack starts at the prior rack's end (`startInTile`). Racks must stay inside `[0, row.tileCount]` and must not overlap.
    - `Unknown rack design` (in `DC totals`: `<rackLabel>: unknown rack design`)
    - `Needs <n> tiles; outside <row.name> (tile <t> of <tileCount>)` / `Needs <n> tiles; outside <row.name> (tiles <t1>–<t2> of <tileCount>)`
    - `Needs <n> tiles; row has <remaining> from here`
    - `Overlaps <otherLabel>`
11. **Batch assign, duplicate & all-or-none move**:
    - `assignTiles` processes tiles in colo/row order then tile order, skipping occupied or non-fitting tiles (`<rowName> tile <n>: taken by <label>` or `<rowName> tile <n>: <problem>`).
    - `duplicateRacks` places each copy at the first free start after its original in the same row (dropping `serves`), skipping racks with no room (`<label>: no free tiles after it in <rowName>`).
    - `moveAssignments` moves selected racks together by `(dRow, dTile)` in `rowOrder(colo)` (across row blocks). The move is all-or-none; if any rack fails, nothing moves and the canvas displays `Cannot move here — <label>: no row there` or `Cannot move here — <label>: <problem>`.
12. **Propagated rack-design warnings**: every assignment also surfaces warnings from `assignmentDesignWarnings` (missing rack template, unmounted placements, power/weight/busbar/cord limits including cross-rack active plug power split, and in-rack cable issues) as `<rackLabel>: <warning>` in `DC totals`, the rack tooltip, and the rack's `!` alert badge.

### Power budgets, facility loads & sidecar racks

13. **Row & colo power budgets**:
    - Row typical power = sum of assigned racks' `typicalW` plus cross-rack active plug power deltas. Warns when `typicalW > row.powerBudgetKw * 1000`: `<rowLabel>: <typicalKw> kW exceeds <powerBudgetKw> kW budget`.
    - Colo IT power = sum of typical power across the colo's rows; `spareW = budgetW - typicalW` when `powerBudgetKw` is set. Warns when `typicalW > budgetW`: `<coloName>: <typicalKw> kW exceeds <powerBudgetKw> kW budget`.
    - DC totals (`typicalW`, `maxW`, `weightKg`) sum all colos' rack totals plus floor facility device items (using each facility's DC BOM item specs).
14. **Computed facility loads (`computeFacilityLoads`)**: per-link kW is never entered; all loads are derived:
    - **Row PDU demand** = sum of `(maxW + crossW) / 1000` across racks in the row excluding `power` racks (they pass power on) and including `chiller` racks. A row fed by `n` PDUs draws `1/n` of its demand from each.
    - **Hot aisle heat** = sum of row PDU demands of adjacent rows whose rear (exhaust, opposite `frontFacing`) faces that lengthwise non-cross hot aisle, minus the summed `coolingCapacityKw` of `chiller` racks in those rows, clamped to `>= 0`. Cross aisles are never treated as rear hot aisles. A hot aisle served by `n` cooling facilities puts `1/n` of its heat on each.
    - **Facility capacity** = `facility.capacityKw` if set, else its valid `deviceId` item's capacity (`power.capacityW / 1000` for `pdu`, `cooling.capacityKw` for `cooling`). Changing `facility.kind` clears incompatible `deviceId` (or any `deviceId` on `other`) and inapplicable `rowIds` / `aisleIds`; a `pdu` or `cooling` facility referencing a `deviceId` not present in the project's Devices module keeps its `deviceId` across load, unrelated edits, and save, displays `<deviceId> (not in Devices)` in the item selector, and warns `<prefix>: unknown device "<deviceId>"` in `DC totals` and the facility inspector.
    - Overload warning (`loadKw > capacityKw + 1e-9`; prefixed `<coloName> · ` in multi-colo layouts): `<prefix>: feeds <loadKw> kW but max is <capacityKw> kW` (PDU) or `<prefix>: cools <loadKw> kW but max is <capacityKw> kW` (cooling).
15. **Power & CDU sidecar groups (`infraGroups`)**:
    - Each `power` or `cdu` rack serves either its explicit `serves[]` IT racks or, by default, the adjacent IT racks in its row — walking both directions over touching racks (`|prev.end - next.start| <= 1e-9`), skipping infra racks of the other role, and stopping at a gap or another rack of the same role.
    - Sidecars of the same role serving any common IT rack are pooled by union-find into one `InfraGroup`.
    - Group check (`capacityKw + 1e-9 >= loadKw`):
      - `power`: summed `busbarSupplyCapacityW` vs summed unserved busbar demand `max(0, busbarMaxW + crossBusbarW - inRackBusbarSupplyW)` of served IT racks.
      - `cdu`: summed `coolingCapacityKw` vs summed `(maxW + crossTotalW) / 1000` of served IT racks.
    - Warnings: `<names>: serves no IT rack` · `<names>: <supply|cooling> <capacity> < <load> max of <itNames>`.

### Cross-rack cabling, routing & cable length

16. **Endpoint validity & pruning (`pruneCrossCables`)**: each connector accepts at most one cross-rack cable. Both ends must belong to two distinct existing racks, reference mounted existing devices with connectors still marked in `design.crossRack` and not occupied by in-rack cables, have no duplicate endpoints, and physically fit the cable's `A` / `B` ends and end connector counts in either orientation (`A → B` or `B → A`). Invalidated cables are pruned automatically so surviving connectors become free again.
17. **Planning & count rules (`planCrossCables`)**: connectors pair in selection order (`A` taken `na` at a time, `B` taken `nb` at a time; reverse orientation tried automatically). For non-shuffle multi-connector straight trunks (`na > 1 && nb > 1`), one cable may leave spare legs when `|A| <= na && |B| <= nb` and either counts match the `na:nb` ratio (`|A| × nb === |B| × na`) or the smaller/aggregated end of an asymmetric-connector trunk is completely filled. Exact rejection messages:
    - `Select connectors on both sides`
    - `Each side must belong to a single rack`
    - `Cross-rack cables must connect two different racks`
    - `Duplicate connector in selection`
    - `Pick a cable`
    - `<portRef>[.<connector>] already has a cable`
    - `<aLen> connector(s) on A but <bLen> on B` / `<aLen> connector(s) on A but <bLen> on B (<aRatio>:<bRatio> cable)`
    - `<n> <A|B> connectors is not a multiple of <count> (cable A end)` / `(cable B end)`
    - `<aCables> cable(s) on A but <bCables> on B`
    - `<media.name> does not fit the selected connectors`
18. **Tray routing & cross-colo corridors**:
    - **Same colo**: Dijkstra over `data` tray centre lines (`power` trays carry none). Each rack enters the nearest aisle/cross-aisle tray belonging to its row block (or adjacent cross aisle), falling back to a floating tray only if no such aisle tray exists. Lengthwise aisle trays meeting a cross aisle extend to the cross aisle's centre line. Routes switch trays only at orthogonal crossings and clip at each rack's facing edge. If racks in different rows of the same colo share no connected data tray route, the trace draws as a straight dashed alert-coloured fallback and warns.
    - **Different colos**: aggregated into one `ColoPairTrace` per colo pair on the DC plan. Draws a direct clipped line between colo walls if unobstructed by other colos; otherwise routes orthogonally via corridor Dijkstra around obstacle colos with multi-lane separation.
19. **Cross-rack cable length rule & reach checks**:
    - **Same-colo rack pair**: `lengthM = ceil(((rackHeightA + rackHeightB + trayRouteMm) / 1000 + 1) / 0.5) × 0.5` (both rack heights + Manhattan length of the clipped floor-plan route + `1 m` slack, rounded up to `0.5 m`).
    - **Cross-colo rack pair**: `lengthM = ceil(((rackHeightA + rackHeightB + |Δx| + |Δy|) / 1000 + 1) / 0.5) × 0.5` (both rack heights + Manhattan distance between DC-plan rack centres + `1 m` slack, rounded up to `0.5 m`; no tray routing required).
    - **Warnings (`crossCableWarnings`)**:
      - `<aLabel> ↔ <bLabel>: no connected data tray route (<n> cable[s], <lengthM> m direct fallback)`
      - `<aLabel> ↔ <bLabel>: [<count>× ]<mediaName> length <len> m exceeds max <maxLengthM> m`
      - `<aLabel> ↔ <bLabel>: [<count>× ]<mediaName> length <len> m exceeds <opticName> max reach <reachM> m` (optical/non-DAC/non-power media)
20. **Active plug power & port-attached deduction**: active cross-rack cables (`AEC`/`AOC`) contribute `cablePowerWPerEnd` per matched end (respecting reverse orientation on asymmetric cables and split between busbar-fed and cord-fed endpoints), while deducting any port-level `portcable:*` plugs already counted on those ports so power and DC BOM never double-count.

### Topo tracing rules

21. **Graph traversal (`traceTopology`)**: walks compatible in-rack cables (including `Port: any` runs), pruned cross-rack cables, and active pass-through twins (`front ↔ rear` per connector leg). Traffic transits devices across `data` ports only (unless a subset of ports on that device was explicitly picked, which pins only those picked legs); `mgmt`, `console`, and `power` ports are endpoints. Nothing picked on a side defaults to every `data` / `mgmt` / `console` port of the rack (power inlets/outlets only when picked). Pass-through ports partition into elementary fiber/lane intervals (`partitionPassThroughChannels`) and enforce face alternation so breakouts never hairpin across sibling legs on the same face.
22. **Shortest paths & live reconciliation**: without B, BFS returns all reachable links from A. With B, 0-1 BFS minimizes intermediate active devices crossed (pass-through panels and A/B side entities cost `0`) and keeps every link on any shortest path plus intra-side links. Session traces reconcile live (`reconcileTrace`) as cabling, designs, or labels change, dropping traces whose side racks vanished or that have 0 remaining live links.
23. **DC BOM aggregation (`buildDcBomGroups`)**:
    - **In-rack items** (read-only): sums rack BOMs across all colos using each design's picks. Port-attached `portcable:*` lines aggregate raw unwired plug counts by `(cableId, variant, siAdjustable)`, deduct cross-rack-wired plugs on their matched side, then round up via `portCableQuantityAndPower` so BOM quantities and `Total W` match `DC totals`.
    - **DC items** (pickable here with `bomItems` and `bomSiAdjustable`): **Facility Items** (one line per facility `deviceId` across all colos, notes list facilities) and **Cross-rack cables** (one line per `(mediaId, lengthM)` with pick key `<mediaId>@<lengthM>`, falling back to `<mediaId>`, else Generic).

### Interaction-performance rules

24. **Incremental derived state — only touched rows re-render**: `buildLayoutDerived` (held across renders by `useLayoutDerived`) diffs `layout.assignments` via prefix/suffix scanning and recomputes `RowDerived` and `ColoDerived` only for dirty rows/colos, reusing untouched row and colo derived objects by reference (`===`). Canvas layers (`MemoRowDrawing`, `MemoFeedLines`, `MemoCrossTraces`, `DoorsLayer`, `FacilitiesLayer`, `AislesLayer`, `TraysLayer`) and summary tables (`MemoDcSummaryPanel`, `MemoRowSummaryRow`, `MemoColoSummaryRow`, `MemoInfraRow`) are memoized so editing or dropping racks re-renders only touched rows. Rack drag previews also deduplicate state updates by discrete `(dRow, dTile)` steps.
25. **DOM scales with rows, not tiles**: each `RowDrawing` renders a single full-row hit `<rect data-row-hit>` and one compound `<path>` for tile grid dividers — zero per-tile drop `<rect>` elements — computing tile indices mathematically from pointer coordinates (`resolvePlanPoint`, `resolveTileFromPlanY`).
26. **Level of detail (`LOD_ZOOM_THRESHOLD = 0.35`)**: when `zoom <= 0.35` (and not exporting), `RowDrawing` batches ordinary racks into compound `<path>` elements bucketed by `(fill, stroke)`, omits rack inner labels and non-selected tile grid lines, and simplifies healthy row headers to the row name only; selected, problematic, and served-by-selected racks still render individually, and pointer/drop/hover hit-testing resolves through the row hit rect. `Export SVG` bypasses low-zoom LOD (`forExport`, `zoom={1}`) so exported SVGs always contain full 100%-zoom detail with `[data-export="skip"]` handles stripped.
27. **Scalable inspectors, BOM & tracing**:
    - When `layout.crossCables` is empty, `DcSummaryPanel` builds the DC BOM in `O(designs)` from cached per-design BOMs scaled by `derived.designCounts`.
    - `ServesEditor` defaults to row-local scope (`SERVES_LOCAL_SCOPE_THRESHOLD = 16` across multiple rows) with a one-click `All rows` switch, shows a search filter above 8 IT racks, and window-virtualizes checklist rows above `SERVES_VIRTUAL_THRESHOLD = 32` (`24 px` rows, `192 px` max height, overscan `6`). DC summary tables sit inside bounded `.inspector-table-scroll` containers.
    - Bulk assignment/duplication uses `O(1)` amortized pigeonhole ID allocation (`createRackIdAllocator`) and per-stem cursor label allocation (`sequentialLabelAllocator`); sidebar search keywords compute lazily via property getters.
    - Topo tracing caches `DesignTraceInfo`, `LayoutIndex`, `CrossIndex`, `reconcileTraceCache`, and `preparedDrawingCache` in WeakMaps and scopes subgraph construction to racks reachable from side A via cross-rack cables.

## UI

Canonical UI paths follow [`spec/app/ui-map.md`](../app/ui-map.md) (`layout.*`):

- **`layout.left.header` / `layout.left.filter` / `layout.left.tree`**: DC layout list with `+ New`, Duplicate, and Delete (acting on DC layouts; disabled on colo sub-items). Each DC expands to its colos (`C01`, `C02`…) showing per-DC and per-colo rack counts; the text filter matches DC name/ID, colo names, row names, and rack labels. Clicking a DC node opens the **DC overview** in `Layout` mode; clicking a colo opens its floor plan. Switching from DC overview to `Cabling` or `Tracing` opens the selected (or remembered) colo floor plan while preserving A/B picks across colo switches inside the same DC.
- **`layout.left.rack-palette`** (`Layout` & `Cabling` modes): filterable tree of rack designs grouped by rack template, showing tile width and typical power (`<n>T · <power>`). Drag a design onto a row tile to assign it, or select tiles on the plan, click a design, and click **Assign rack** / **Assign N racks** (the action row stays reserved so the list never jumps).
- **`layout.left.trace-list`** (`Tracing` mode): lists reconciled session traces for the active layout with link-count badge; click toggles showing the trace on the canvas, `✕` deletes it.
- **`layout.canvas.toolbar` / `layout.canvas.actions`**:
  - **DC overview**: **+ Colo**, **Duplicate**, **Delete**, **Undo** (`Ctrl+Z`; redo `Ctrl+Shift+Z` / `Ctrl+Y`). Stays active even on 0-colo layouts.
  - **Colo floor plan**: **+ Add ▾** (Row, Aisle, Cross aisle, Tray, Floating tray, PDU, Cooling, Door — inserted after the current selection via `insertAnchor`, becoming the new selection so repeated adds chain; Tray disabled when the colo has no aisles, Floating tray disabled when the colo has no non-cross bands), **Duplicate** (`Ctrl+D`), **Delete** (`Del`), **Undo** (`Ctrl+Z`).
  - **Trace open**: edit actions, **View** menu, and 90° rotation controls are hidden and floor-plan shortcuts disabled until returning to the plan.
- **`layout.canvas.view`**:
  - `Layout | Cabling | Tracing` segmented switch (`View mode`).
  - **View** menu (drawing only, unsaved): **Trays**, **Floating trays**, **Row labels**, **Cables** (hidden trays still route traces; hidden row labels drop row headers and anchor north PDU feed lines to the row boundary).
  - **⟲ / ⟳ 90°** clockwise/counter-clockwise rotation (saved in `viewRotation`; `NorthCompass` rotates clockwise in lockstep; labels stay upright or readable along their element; 1-axis resize/slide cursors rotate to match).
  - When a trace is open: **Hide pass-through** latch (session-wide) and **↺ Reset layout** (enabled once any block has been dragged).
  - Standard `CanvasFrame` **Export SVG**, zoom (`25%`–`400%`, fit-to-width `<= 100%` on open/rotate/room resize, fixed floor-plan scale `0.1 px/mm` at `100%`), and maximize.
- **`layout.canvas.viewport`**:
  - **DC overview (`DcCanvas`)**: draws each colo room at `(x, y)` with faint dashed rack area, shaded populated rows vs empty rows, and an upright card (`name`, used / budget kW, rack count & tiles used/total). Alert colour highlights colos over `powerBudgetKw` or overlapping another colo. Click selects (Ctrl/Shift multi-selects), drag moves selected colos (snapped to `100 mm`, `4 px` threshold), double-click opens that colo's floor plan. Cross-colo cables render as one aggregated line per colo pair with a cable-count badge (alert colour on over-length/reach; hover shows cable count, fiber count, and length range).
  - **Colo floor plan (`LayoutCanvas`)**: draw order (bottom to top) — room, dashed rack area, doors (architectural swing arc or sliding leaf + inward arrow + `ENTRY` label), facilities, aisles (cold blue `#3B82F6` / hot violet `#A855F7`, with east/south edge width resize handle snapped to `100 mm`, min `300 mm`), rows (front-side accent bar, upright header, rack tiles in theme `--lay-*` palette: 6 IT candy colours by design order, power lavender, CDU mint, chiller sky; `!` badge on problems; dashed ring on IT racks served by a selected power/CDU rack), dashed facility feed lines with upright non-overlapping computed kW pills, semi-transparent overhead trays (hit-tested only on outline and label so clicks inside reach the aisle below), cross-rack traces (`2.6 px` paper-cased lines with shared-run badges for runs `>= 1000 mm`, dashed alert colour when unrouted, alert colour when over length/reach), and ink A/B badges in Cabling/Tracing mode. Hovering a rack in `Layout` mode shows a portaled `RackTooltip` after `600 ms` beside the rack (never over it, never taking clicks).
  - **Trace diagram (`TraceView`)**: devices arranged in columns by hops from A (pass-through devices co-located with the rack device they serve), grouped inside collapsible rack blocks (`> 8` devices auto-collapsed) and design-group blocks (multi-rack designs in a column, auto-collapsed). One coloured line per cable type per box pair (solid cross-rack, dashed in-rack) with cable-count badges and non-overlapping left bracket lanes for same-column / overlapping / loopback edges. Top-level blocks drag freely (clamped to `x >= 4, y >= 4` including bracket trunks and badges) and grow canvas bounds to fit; header and multi-row wrapping legend fit inside the exported `viewBox`.
- **`layout.right.inspector`**:
  - Shared `Source:` line, **Layout** (`Id` validated/renamed with cascading updates, `Name`), **Colo** (`Colo name`, `Colo power budget kW`, plus `X mm`/`Y mm` & `Open floor plan`/`Duplicate`/`Delete` in DC overview, and `Room width/depth mm`).
  - Floor plan adds **Rack area** (`X/Y/Width/Depth mm`), colo arrangement warnings, and **Selection**: group-select shortcuts (`All rows`, `Cold aisles`, `Hot aisles`, `Cross aisles`, `All trays`, `Facilities`, `Doors`), batch multi-select editors (`RowForm`, `AisleForm`, `TrayForm`, `FacilityForm` + `FacilityLinksForm`, `DoorForm`, `RowFeedsSummary`, `AisleHeatSummary` — conflicting values display `"mixed"`; when a project has no devices matching a PDU or cooling facility's `DC PDU item` / `Cooling item` selector, `FacilityForm` shows a muted hint pointing to `Devices` with `Category` set to `PDU (room-level)` or `Chiller or CDU`), or `TilePanel` (rack label, design/tile/power summary, sidecar `ServesEditor`, or multi-tile / multi-rack summary).
- **`layout.right.bom-metrics`**: **DC totals** (Racks, Typical power, Max power, Weight; per-colo summary table clickable to select / double-click to open; per-row summary table; Power/CDU sidecar table; `WarningList`) and **DC BOM** (`BomTreeTable` with vendor SKU picker and **SI may adjust** checkboxes on `DC items`).
- **`layout.right.cabling-panel`**: A/B side columns (`Set A`, `⇄`, `Set B`), physical rack-face connector grids (`FRONT` / `REAR`, press-and-sweep selection, cabled shading, dashed peer outlines), compatible cable picker with route length & reach preview, **Assign**, **Remove cables**, and live `crossCableWarnings`.
- **`layout.right.trace-panel`**: **⌖ Trace** primary button, A/B side columns (`Set A`, `⇄`, `Set B`, `clear N`, `✕`), per-device all-ports toggle (`☐` / `☑`) and press-and-sweep port/connector-leg picking across physical rack faces, plus status line (`N links traced.` / `No path from A to B.` / `Nothing is connected to A.`).

## Decisions

- **Derived floor-plan packing instead of stored row/aisle coordinates**: rows and aisles live in `sequence` and pack automatically inside `whitespace` so reordering, resizing aisles, or inserting cross aisles never leaves overlapping geometry or manual coordinate drift.
- **Multi-colo `dc-lab/layout@2` hierarchy with seamless `@1` migration** ([r12f/dc-lab#135](https://github.com/r12f/dc-lab/pull/135), [r12f/dc-lab#137](https://github.com/r12f/dc-lab/pull/137), [r12f/dc-lab#143](https://github.com/r12f/dc-lab/pull/143)): modeling colos as positioned rooms on one DC plan scales from single halls to multi-hall campuses while keeping per-colo floor plans independent, routing blocked cross-colo DC-plan lines through obstacle-free corridors, and preserving legacy `@1` files untouched until saved.
- **Computed facility loads and sidecar pooling** ([r12f/dc-lab#109](https://github.com/r12f/dc-lab/pull/109), [r12f/dc-lab#185](https://github.com/r12f/dc-lab/pull/185)): computing PDU row shares, hot-aisle heat after in-row chillers, and union-find power/CDU sidecar groups directly from rack metrics (with busbar vs AC cord split) eliminates stale hand-entered kW numbers.
- **Incremental structural sharing, row-level DOM, and low-zoom LOD** ([r12f/dc-lab#153](https://github.com/r12f/dc-lab/pull/153), [r12f/dc-lab#159](https://github.com/r12f/dc-lab/pull/159), [r12f/dc-lab#110](https://github.com/r12f/dc-lab/pull/110), [r12f/dc-lab#145](https://github.com/r12f/dc-lab/pull/145)): scaling to 20,000+ rack layouts requires `O(dirty rows)` derived updates, zero per-tile drop rects, compound `<path>` LOD below `35%` zoom (bypassed on SVG export), virtualized `Serves` checklists, and `O(1)` amortized ID/label allocators.
- **Separate tray-routed vs DC-plan Manhattan length rules & strict cross-rack validation** ([r12f/dc-lab#95](https://github.com/r12f/dc-lab/pull/95), [r12f/dc-lab#133](https://github.com/r12f/dc-lab/pull/133), [r12f/dc-lab#136](https://github.com/r12f/dc-lab/pull/136), [r12f/dc-lab#140](https://github.com/r12f/dc-lab/pull/140), [r12f/dc-lab#196](https://github.com/r12f/dc-lab/pull/196)): same-colo trunks follow overhead data trays (warning on unrouted cross-row fallbacks), cross-colo trunks use DC-plan Manhattan distance without requiring inter-hall trays, and port-attached cables deduct cross-wired plugs before rounding so BOM and wattage always agree.
- **Channel-partitioned, WeakMap-cached Topo tracing** ([r12f/dc-lab#84](https://github.com/r12f/dc-lab/pull/84), [r12f/dc-lab#121](https://github.com/r12f/dc-lab/pull/121), [r12f/dc-lab#128](https://github.com/r12f/dc-lab/pull/128), [r12f/dc-lab#177](https://github.com/r12f/dc-lab/pull/177), [r12f/dc-lab#178](https://github.com/r12f/dc-lab/pull/178), [r12f/dc-lab#179](https://github.com/r12f/dc-lab/pull/179)): splitting pass-through ports into fiber/lane intervals prevents false breakout hairpins, WeakMap memoization keeps tracing responsive on large fabrics, and session traces reconcile live against edits without polluting project files.
- **No alert colours on non-error drawing elements**: red, orange, and yellow stay strictly reserved for errors and warnings — hot aisles use violet, PDUs use slate, and racks/traces use theme-scheme candy palettes (`--lay-*`).
- **Topology-to-layout synthesis (`Generate Layout`)**: documented separately in [`spec/l12/topology-compiler.md`](./topology-compiler.md).

## Code & tests

### Source files

- **Domain model & algorithms**: `src/domain/layout/types.ts`, `factory.ts`, `colos.ts`, `floor-plan.ts`, `geometry.ts`, `doors.ts`, `tiles.ts`, `assign.ts`, `insert.ts`, `move.ts`, `duplicate.ts`, `remove.ts`, `facility-load.ts`, `infra.ts`, `cross-cables.ts`, `metrics.ts`, `derived.ts`, `view-rotation.ts`, `topo-trace.ts`
- **Migration & serialization**: `src/domain/project/migrate.ts` (`migrateLayout`), `src/domain/project/folder.ts`, `src/domain/project/rename.ts`, `src/domain/project/serializer.ts`
- **State**: `src/state/traces.ts`, `src/state/project-slice.ts` (`layoutEpochs`, `renameItem`)
- **Theme & colors**: `src/theme/paint.ts` (`LAYOUT_PAINT`, `layoutColorVars`), `src/features/layout/layout-colors.ts`
- **UI components & hooks**: `src/features/layout/layout-module.tsx`, `dc-canvas.tsx`, `layout-canvas.tsx`, `row-drawing.tsx`, `area-drawing.tsx`, `door-drawing.tsx`, `feed-lines.tsx`, `cross-traces.tsx`, `north-compass.tsx`, `rack-tooltip.tsx`, `rack-summary.ts`, `layout-toolbar.tsx`, `layout-view.ts`, `layout-inspector.tsx`, `dc-summary-panel.tsx`, `element-panel.tsx`, `tile-panel.tsx`, `row-form.tsx`, `area-forms.tsx`, `door-form.tsx`, `feeds-form.tsx`, `batch-fields.tsx`, `rack-palette.tsx`, `cross-cabling-panel.tsx`, `trace-panel.tsx`, `trace-view.tsx`, `selection.ts`, `plan-point.ts`, `view-context.ts`, `use-layout-editor.ts`, `use-layout-derived.ts`, `use-drag-move.ts`, `use-layout-shortcuts.ts`

### Test suites

- **Floor plan, colos & edits**: `src/domain/__tests__/layout.test.ts`, `layout-blocks.test.ts`, `layout-insert.test.ts`, `layout-duplicate.test.ts`, `layout-duplicate-racks.test.ts`, `layout-multi-assign.test.ts`, `layout-view.test.ts`, `layout-unique-row-and-rack-labels.test.tsx`, `layout-row-rename-bounds-bom.test.tsx`, `layout-room-resize-bounds-and-warnings.test.tsx`, `layout-batch-number-and-add-tray.test.tsx`, `layout-rack-design-delete-and-rotated-cursors.test.tsx`, `layout-multiselect-plain-click-narrow.test.tsx`, `facility-item-empty-hint.test.tsx`, `dc-colos.test.tsx`, `dc-overview-colos.test.tsx`, `dc-overview-colo-double-click.test.tsx`, `colo-duplicate-scale.test.ts`
- **Performance, LOD & export**: `src/domain/__tests__/layout-drop-perf.test.tsx`, `layout-serves-virtualized-inspector.test.tsx`, `layout-export-svg-low-zoom.test.tsx`, `no-alert-colors.test.ts`
- **Cross-rack cabling**: `src/domain/__tests__/cross-cables.test.ts`, `cross-cabling-panel.test.tsx`, `cross-cable-counts-and-swapped-ends.test.tsx`, `cross-trunk-partial.test.ts`, `pod-aisle-tray-orientation-and-unrouted-cross-cables.test.tsx`, `layout-cabling-trace-rack-faces.test.tsx`
- **Topo tracing**: `src/domain/__tests__/topo-trace.test.tsx`, `topo-trace-breakout-passthrough.test.tsx`, `topo-trace-port-any.test.tsx`, `topo-trace-same-device-cables.test.tsx`, `topo-trace-scale-memo.test.tsx`, `topo-trace-drag-bracket-lanes.test.tsx`, `topo-trace-left-drag-bounds.test.tsx`, `topo-trace-header-click-jitter.test.tsx`, `topo-trace-collapsed-counts-and-bounds.test.tsx`, `layout-traces-lifecycle.test.tsx`
