# DC Layout (L12)

A layout (`schema: "dc-lab/layout@2"`) models a whole data center (`DC › colo › row › rack`) made of **colos** (rooms) placed on one DC plan, top view. x grows east (right), y grows south (down), units are millimetres. Legacy `dc-lab/layout@1` single-room files migrate automatically on load into a single-colo layout (`id: "colo-1"`, `name: "C01"`, `x: 0`, `y: 0`, no power budget) with every id, rack label, cross-rack cable and BOM pick preserved; saving writes `dc-lab/layout@2`.

## Model

### DC-level (`DcLayout`)

- `id`, `name`: lowercase kebab-case identity (unique across `layouts`; renaming `id` via `renameProjectItem` / `renameItem` updates folder bindings, selection state, session `TopoTrace.layoutId` traces, and `layoutEpochs` in one undo step) and display name of the data center.
- `colos[]`: ordered list of **colos** (`Colo`) in the data center.
- `viewRotation`: `0 | 90 | 180 | 270` — display rotation, clockwise (optional, default 0).
- `assignments[]`: `rowId`, `startTile` (0-based, from the north end), `designId`, `label`; power / CDU racks
  optionally `serves[]` — ids of the IT racks they serve.
- `crossCables[]?`, `bomItems?`, `bomSiAdjustable?`: DC-wide cross-rack cables (within or across colos) and DC BOM vendor picks / SI-may-adjust flags.

### Colo-level (`Colo`)

- `id`, `name`: identity and display name of the colo (e.g. `C01`, `C02`).
- `x`, `y`: coordinates (mm) placing the colo's room north-west corner on the DC plan. A rack's position on the DC plan equals `(colo.x + inRoomX, colo.y + inRoomY)`.
- `powerBudgetKw?`: optional IT power limit (kW) for the colo; unset = no limit.
- `room`: `{ widthMm, depthMm }` — the colo's hall dimensions.
- `whitespace`: rectangle `x, y, widthMm, depthMm` inside the colo's room — the **rack area**. Rows and aisles
  are laid out only inside it.
- `facilities[]`: support equipment around the rack area — `kind` (`pdu` | `cooling` | `other`), `name`,
  rectangle `x, y, widthMm, depthMm`, optional `capacityKw`. Placed freely in the room (typically along
  the walls, outside the rack area).
- `doors[]`: `{ id, name, wall (north|south|east|west), offsetMm, widthMm, kind (entry|exit) }` — doors in the
  colo's room walls; offset from the west end (north/south walls) or north end (east/west walls).
- Facilities also carry `deviceId?` (DC PDU / cooling item), `capacityKw?` (max power; empty = the item's),
  `rowIds?` (PDU: rows it feeds) and `aisleIds?` (cooling: hot aisles it serves). Old `feeds[]` load as the
  PDU's `rowIds` (their kW is dropped: loads are computed).
- `rows[]`: `name`, `tileCount`, `tileWidthMm` (pitch along the row), `tileDepthMm` (across the row),
  `powerBudgetKw`, `frontFacing` (`east`/`west` — the side facing the cold aisle). Rows run
  **vertically** (north–south). They have no stored position.
- `aisles[]`: `kind` (hot/cold), `widthMm`, `cross?`. No stored position. A lengthwise aisle spans its row
  block's depth. A **cross aisle** (`cross: true`) runs east–west across the whole rack area between two **row
  blocks** (rows of rows); its `widthMm` is north–south.
- `sequence`: ids of rows and aisles from west to east inside the colo; a cross aisle in it ends one row block and starts the next
  (south of it).
- `trays[]`: overhead cable trays, `kind` (data/power), `widthMm`, drawn on top of everything; two sorts:
  - **aisle tray** — `overId`, `offsetMm?`: runs along an aisle or cross aisle, its full length (north–south along a lengthwise pod aisle regardless of aisle width vs row depth; east–west along a cross aisle), centred on it and
    shifted `offsetMm` across it (+ = east / south). Old `aisleId` loads as `overId`.
  - **floating tray** — `floating: true`, `fromId`, `toId`, `y`: runs **across the rows** (east–west, perpendicular
    to them, over the rack tops) from band `fromId` to band `toId` (rows / aisles, both included; may span row blocks)
    with its north edge at `y` mm; `widthMm` is its north–south width.

## Arrangement (derived, never stored)

- Each colo computes its own floor plan independently inside its `room` and `whitespace`; a rack's coordinates on the overall DC plan are `colo.x + roomRect.x`, `colo.y + roomRect.y`.
- Cross aisles split a colo's sequence into **row blocks**, stacked from the rack area's north edge southwards. Inside
  a block, rows and aisles are packed edge to edge from the west edge in `sequence` order; a row's band is
  `tileDepthMm` wide, an aisle's `widthMm`. A row is `tileCount × tileWidthMm` long; a block is as deep as its
  longest row (the last block reaches down to the rack area's south edge, or its longest row) and its aisles span
  that depth. A cross aisle spans the rack area's width; the next block starts right below it. Row labels take no
  floor space: a block's row headers are drawn over the cross aisle north of it.
- A cross aisle is never a row's rear (hot) aisle for cooling loads; the hot-aisle lists leave cross aisles out.
- New rows and aisles are appended at the east end of the active colo's sequence, so adding row, aisle, row… builds a
  hot/cold aisle sequence. A new tray goes over the selected aisle, else the first aisle in that colo.
- Warnings (evaluated per colo; prefixed with `<colo name>:` when a DC has multiple colos): overlapping colos on the DC plan (`<colo A> overlaps <colo B>`); the rack area extending outside the room; a row block wider than the rack area; a row longer than the rack
  area (one block) or blocks and cross aisles deeper than it; a facility overlapping the rack area or extending outside
  the room; a door extending outside its wall; a tray over nothing or a floating tray extending outside the room.
  Resizing a colo's room re-clamps wall-mounted doors, floor facilities, and floating trays to that room's bounds.

## Rules

- Row, aisle, tray, facility, and door `id`s are unique across the entire DC.
- Row names are non-empty and unique **within each colo** (two colos may both have a `R01`), while rack labels are non-empty and unique **across the entire DC**.
- New racks receive a colo-prefixed automatic label (`rackLabel(coloName, rowName, startTile)`, e.g. `C01-R001-17`); migrated `layout@1` layouts keep their existing unprefixed labels (`R001-17`). Automatic rack label generation (`assign`, `assignTiles`, `duplicateRacks`, `moveAssignments`, row-rename propagation in `updateRows`, and colo-rename propagation in `renameColo`) avoids colliding with existing DC floor labels, inspector edits reject blank or duplicate per-colo `Row name` / DC-wide `Rack label` values, and imported layouts with blank or duplicate row names / rack labels surface floorplan and `DC totals` warnings while falling back to non-empty display labels.
- An assignment occupies its template's computed footprint width in tiles (see Racks) starting at `startTile`. Widths can be fractional
  (e.g. a 1.5-tile template), so `startTile` can be fractional too: assigning on a tile partly filled by a previous rack
  starts the new rack where that one ends (two 1.5-tile racks fill 3 tiles exactly). Racks may not overlap.
  "Tiles used" sums the widths (e.g. `4.5/12 tiles`).
- It must stay inside the row and must not overlap another assignment.
- Row power = sum of assigned designs' typical power; warn when above `powerBudgetKw`.
- Colo IT power = sum of typical power across the colo's rows (racks + cross-cable plug deltas; room-level floor facilities are included in DC-wide totals); warn when above `colo.powerBudgetKw` (if set).
- **Power / CDU racks** (designs on a `power` or `cdu` rack template) take tiles like any rack. Each serves IT
  racks: by default the **adjacent IT racks in its row** — walking out both ways over touching racks, past
  infrastructure racks of the other kind, stopping at a gap or at another rack of the same kind; or an explicit
  `serves` list picked in the inspector. Power/CDU racks that serve a common IT rack are pooled into one group.
  **Check per group**: supply (power shelves' DC busbar capacity vs the unserved max busbar demand of the IT racks served) and cooling (CDUs' capacity vs the summed
  **max** power of the IT racks served; heat removed = power drawn). Under-sized groups and sidecars that serve
  nothing are warnings.
- Canvas: power racks amber, CDU racks cyan (labelled POWER / CDU); selecting one marks the IT racks it serves
  with a dashed ring. Inspector: "Serves" checklist (scoped to the sidecar's row + any served cross-row IT racks by default with an `All rows` switch, filter input, and viewport virtualization) + group capacity vs IT max; DC totals list every group in bounded scrollable tables.

## Derived data

- Per rack: label and typical power drawn on the canvas; full summary in a hover tooltip, shown after ~0.6 s of hovering, placed beside the rack (right when there is room, else left, else below / above), never over it and never taking clicks, so the rack and its neighbours stay clickable.
- Per row: tiles used, power vs. budget — drawn on the canvas above each row and in the inspector.
- Per colo: racks, tiles used / total, empty rows, IT power used vs. `powerBudgetKw` and spare kW (when `powerBudgetKw` is set; warns when exceeded).
- DC totals: racks, typical/max power, weight summed across all colos; DC BOM = sum of rack BOMs, floor facility items, and cross-rack cables across all colos.

## UI

- Sidebar (`layout.left.tree`): tree of DC layouts (each showing its `name`, or `id` when `name` is empty) with each DC's colos nested underneath (`DC › C01, C02…`, each showing its rack count) and a text filter (DC `name` and `id`, colo names, row names, rack labels); New, Duplicate, Delete act on DC layouts. Selecting a DC node from any view mode opens the **DC overview** plan (`Layout` mode, highlighting only that DC node in the sidebar); selecting a colo (or double-clicking a colo on the DC plan, or switching from the DC overview plan to `Cabling` / `Tracing` with a colo selected) opens the floor-plan view on that colo; Cabling and Tracing A/B picks persist across colo and view-mode switches inside the same DC so cables and traces can join racks in different colos.
- **DC view** (`DcCanvas` in `layout.canvas.viewport`, `DcInspector` in `layout.right.inspector`, `DcSummaryPanel` in `layout.right.bom-metrics`):
  - **DC plan**: draws every colo as its room rectangle at `(x, y)` with its rows lightly inside (populated rows shaded) and an upright label card showing `name`, IT power used / `powerBudgetKw` (kW), rack count, and `used/total tiles`. A colo over `powerBudgetKw` or overlapping another colo is drawn in alert colour. Supports zoom, pan, 90° view rotation, and **Export SVG** like the floor plan. Single-click selects a colo (Ctrl/Shift-click multi-selects); double-click opens that colo's floor plan.
  - **Edit colos** (`layout.canvas.actions` & keyboard shortcuts): drag selected colo(s) on the DC plan to move `(x, y)` (snapped to 100 mm; overlapping colos emit a warning in **DC totals** and highlight in alert colour). Toolbar **+ Colo** adds a new empty colo with the last colo's room size placed east of the rightmost colo; **Duplicate** (Ctrl+D) copies the selected colo(s) — cloning rows, aisles, trays, facilities (with row/aisle links remapped), doors, and racks with DC-unique IDs and relabelled racks, remapping `serves` and `crossCables` inside the copy while dropping cables leaving it; **Delete** (Del) removes the selected colo(s), their racks, and every cross-rack cable or `serves` link touching them. **Undo** (`Ctrl+Z`, redo `Ctrl+Shift+Z` / `Ctrl+Y`) works across all edits.
  - **Cross-colo cables on the DC plan**: cross-rack cables spanning two colos are drawn on the DC plan as one aggregated line per colo pair (routing orthogonally through inter-colo or outer corridors when another colo blocks the direct line) with a cable-count badge (hover: cable count, fiber count, and length), using the layout trace palette (alert colour when exceeding `maxLengthM` or optical `reachM`; hidden with the **View** menu's **Cables** checkbox).
  - **Inspector & per-colo summary**: the right panel at DC level (and when a colo is open) shows **Layout** (`Id` — lowercase kebab-case, committed on Enter or blur with an inline error when invalid or taken — and `Name`), **Colo** inspector (`Colo name`, `Colo power budget kW`, `X mm`, `Y mm`, room dimensions, `Open floor plan` / `Duplicate` / `Delete`), **DC totals** with a per-colo summary table (`Colo`, `Racks`, `IT kW`, `Budget kW`, `Spare kW`, `Tiles`, `Empty rows`), row/PDU/sidecar rollups and warnings, and **DC BOM**.
- Floor-plan canvas (when a colo is open):
  - room, rack area (dashed outline), facilities (PDU amber, cooling cyan, other grey), aisles (blue
    cold / red hot), vertical rows of tiles with a front-side marker, assigned racks, trays on top
    (semi-transparent, so the aisle stays visible under them).
  - Title bar: edit actions — **+ Add ▾** (one menu: Row, Aisle, Cross aisle, Tray, Floating tray, PDU, Cooling,
    Door), **Duplicate** (Ctrl+D), **Delete** (Del), **Undo** (Ctrl+Z) — for selected elements and racks, then **Export SVG** — a separator — view controls: **⟲ / ⟳ 90°**
    rotation, zoom, maximize.
  - **Add after the selection**: + Row / + Aisle insert right after the selected row or aisle (the
    easternmost when several; a selected tile/rack counts as its row, a tray as its aisle), else at the
    east end. **+ Cross aisle** inserts there too: rows and aisles after it form the next row block. + Tray goes
    over the selected aisle / cross aisle, the next aisle east of a selected row / tile / rack / tray, else the first
    aisle without a tray (disabled when the layout has no aisles). **+ Floating tray** spans the selected rows
    (or the rows of the selected tiles / racks; at the selected tile), else every band of the first row block at its
    middle; with a floating tray selected the next one goes 1.2 m south with the same span. + PDU / + Cooling go right of the selected facility. The new element becomes
    the selection, so repeated clicks build row / aisle / row… in place.
  - **Selection**: click a row header, aisle, tray or facility; Ctrl/Shift-click adds or removes elements
    of the same kind. The inspector also offers group selections (all rows, cold aisles, hot aisles, all
    trays, facilities). With several selected, the inspector edits them together: a changed field is
    applied to all; fields that differ show "mixed".
  - **Hit testing**: trays are overhead, drawn over their aisle; only a tray's outline and label take clicks,
    so clicking inside an aisle selects the aisle even where a tray runs over it.
  - **Duplicate racks**: each copy goes to the first free tile after its original in the same row (racks
    with no room are listed and skipped); copies become the selection. The Selection panel has no move /
    design-swap / remove controls for racks — drag racks to move them, use the title bar to copy or delete.
  - **Duplicate**: row copies (with their racks: automatic labels updated to the new row, hand-set labels sequentially suffixed so floor labels stay unique, and intra-selection Power/CDU `serves` + `crossCables` remapped to the copied racks while dropping references outside the duplicated rows) and aisle copies are appended at the **east end**
    of the sequence, in the originals' west-to-east order, so duplicating a row + aisle pattern repeats it;
    a tray copy goes over the next aisle east that has no tray of that kind; a facility copy is
    offset 200 mm; a door copy preserves its kind, opening direction, wall, and width beside the original on the same wall with a unique sequential name in its colo.
  - **Drag** a row (by its header) or an aisle sideways to **reorder** it in the sequence, or down / up into
    another row block; the plan re-packs live while dragging (cross aisles are not dragged). **Drag** a tray onto
    another aisle or cross aisle to move it there (the inspector also sets its offset). **Drag an aisle's east edge** (a cross
    aisle's south edge; the cursor turns into a resize arrow and the edge highlights) to change its width — snapped
    to 100 mm, at least 300 mm; rows east / blocks south move along live. Aisles are labelled with their width. **Drag** a floating tray to
    slide it north–south (snapped to 100 mm, kept in the room); the inspector sets its From / To bands, Y and width. **Drag** a
    facility to move it freely (snapped to 100 mm, kept inside the room). A click without movement
    just selects.
  - **View rotation**: ⟲ / ⟳ 90° (view controls, before zoom) turn the drawing by 90° (saved with the layout), e.g.
    to show rows running east–west. Only the view turns — rows, aisles, sequence, doors and walls keep their
    north-up data, and dragging and 1-axis resize/slide cursors (aisle width handles and floating trays) follow the rotated view. A north arrow shows where north is. Labels stay
    readable: row headers and rack tiles stay upright, aisle / tray / door labels keep following their
    element but never read upside down. SVG export uses the current view.
  - **Doors**: **+ Door** adds the entry (1.2 m, centred on the south wall), or with a door selected a
    door next to it on the same wall. Drawn as an architectural door: gap in the wall, open leaf, swing arc,
    an inward arrow and the name outside the wall (the entry is bold and reads ENTRY; labels on east/west
    walls run along the wall). Drag a door to slide it along the walls (it snaps to the nearest wall); the
    inspector edits name, kind, how it opens (swing in / swing out / slide left / slide right — left/right as
    seen from inside facing the door), wall, offset and width. Older layouts load with no doors.
  - **PDU and cooling capacity (computed loads)**: a PDU sets its **max power** (or takes it from its
    **DC PDU** item) and ticks the **rows it feeds**; a cooling facility sets its max and ticks the **hot
    aisles it serves**. No kW is entered per link:
    - row demand = max power of its racks, power racks excluded (they pass power on), chillers included;
      a row fed by n PDUs takes 1/n of its demand from each;
    - hot aisle heat = demand of the rows whose rear (exhaust) faces it, minus the cooling capacity of the
      **in-row chiller** racks in those rows; an aisle served by n units puts 1/n on each;
    - a PDU / cooling unit whose summed share exceeds its max power is a warning.
    Links are drawn as dashed lines from each facility to the facing end of its target row (the north row header when Row labels are shown, else the visible row boundary) or hot aisle, labelled with upright non-overlapping computed kW pills;
    a selected row / hot aisle shows its demand / heat and who serves it. Deleting rows / aisles drops links.
  - **In-row chiller racks** (rack kind `chiller`, full-height In-Row Chiller device): draw air from the hot
    aisle and blow it cooled into the cold aisle; drawn teal "CHILLER" in the row.
  - Each rack tile shows the design **abbreviation** (large), the rack label and its typical power.
  - Each row header shows `name`, `power/budget kW` (e.g. `0/400kW`, red when over budget) and `used/total tiles`
    (`0/24 tiles`), each line sized to fit the header.
  - **Hover** a rack: tooltip with label, design, rack template, tiles, units used, devices, typical and
    max power, weight, warnings.
  - Click a tile to select it, click a rack to select it. **Ctrl-click** adds / removes tiles,
    **Shift-click** adds the run from the last selected tile in that row.
  - **Rack palette** (left sidebar, below the layout list, like the Rack Designer's device palette): every rack
    design, grouped by rack template, filterable, each with its tile width and typical power. Click a rack to pick
    it: an **Assign** button appears above the list (its line is always reserved, so the list never moves) and
    assigns the picked design to the selected tiles in row / tile order, each rack starting where its tile is free;
    tiles already taken (including by a wide rack just placed) or too short are skipped and listed. **Drag** a rack
    from the palette onto a row tile to assign it there. The new racks become the selection.
  - **Several racks**: Ctrl- or Shift-click racks to add / remove them (any rows). **Drag** a selected rack and
    the whole selection moves with it by whole rows (in row order, across row blocks) and tiles. A move is **all or none**: when any rack would leave its
    row or overlap a rack that stays, nothing moves and the reason is shown (red on the canvas while dragging).
    Labels still in the automatic form (`Row1-03`) follow the new row / tile; hand-set labels stay. Renaming a row likewise updates automatic rack labels in that row (`Row1-03` → `R01-03`) while leaving hand-set labels untouched, and out-of-bounds, overlapping, missing-template, or design-error racks (e.g. after reducing a row's **Tiles** count, deleting a custom rack template in **Racks**, or invalidating placements / power ratings / in-rack cables on the rack design) are flagged in **DC totals** warnings, the row header, the rack tooltip, and on the floor plan while preserving the deleted rack template's last known tile width until re-targeted. **Duplicate** /
    **Delete** in the title bar (Ctrl+D / Del) copy or remove the selected racks.
  - Drawing scale is fixed (100 % = 0.1 px/mm); when the layout is opened, rotated or the room size changes,
    the canvas zoom fits the room width to the pane (≤ 100 %), so the zoom level always matches the drawing.
- Inspector: room and rack-area fields, layout warnings, group selections, selected element(s) editor,
  tile assignment, DC BOM.
- Export SVG: always exports the full 100 %-zoom floor plan regardless of canvas zoom / low-zoom LOD (tooltip and drag previews are not exported).

## Cross-rack cabling

Cables between racks (trunks) attach to the racks' **cross-rack connectors** (marked in the Rack Designer cabling
view, `design.crossRack`). They are stored on the layout: `layout.crossCables[]` = `{ id, mediaId, from, to }`, each
end `{ assignmentId, placementId, portRef, connector }` (the rack in this layout + the connector in its design).

**Cabling mode** (view switch `Layout | Cabling | Tracing`, a sliding segmented control in the view controls): the right side bar becomes two columns, **A side** and **B side**.
Select a rack on the plan and press *Set A* / *Set B* (*Swap A ↔ B* exchanges the two racks and their picked connectors; setting a side to the rack already on the other side moves/swaps it so A and B never point to the same rack); that side lists the rack's cross-rack connectors laid out like
its cabling view: devices top to bottom (devices without a cross-rack connector left out), each device's port groups grouped under the physical rack face (`FRONT` or `REAR`) where they sit (flipped for a rear-mounted rail device; a device mounted in a single-face `Front only` or `Rear only` side element exposes all of its port groups on that face and none on the absent face),
in drawing order (mirrored faces right to left), the groups of a face side by side left to right as on the faceplate (all groups of a face with a cross-rack connector, empty ones as placeholders), each group drawn on its faceplate grid (same cells as the faceplate and cabling view: fill order, holes, bottom-up, mirroring; stacked connectors A at the bottom), ports that are not cross-rack shown as faint dashed placeholders so every position stays recognisable; connectors labelled by printed port name, + A/B only on multi-connector ports (a one-connector port marked on its leg 1 — fiber port, module cage — is the plain port and pickable). Click toggles a connector; press and sweep over connectors to select (or, starting on a selected one, deselect) them all, in sweep order. Pick connectors on
both sides; the cable list shows only cables whose physical ends fit the selected connectors — or, before connectors are picked on a set rack side, the cross-rack connectors available on that rack (connector, gender, fiber type, direct-attach speed; one side set or picked = cables
with an end that fits it), keeping compatible cables selectable and surfacing the specific `.warn` message while keeping **Assign** disabled when counts do not pair up / divide or a selected connector already has a cable, and previewing over-length / optical-reach warnings once a valid two-sided selection is active (`No cable fits` is shown only when no cable physically matches). **Assign** repeats the cable over the selection in order (A ends taken the cable's A
count at a time, B its B count; tried reversed when the cable runs the other way). When a multi-connector straight trunk has no more selected connectors on either side than one cable's ends and the A/B counts match the trunk's end-connector ratio — or fill the aggregated trunk end on an asymmetric trunk while leaving spare breakout legs (16 ports per side on a 20x20 trunk, or 10 MMC-16 housing ports and 16 MPO-8 switch ports on a 10x20 trunk) — it is one cable and its other legs stay spare; unequal or non-proportional counts (and partial shuffle or breakout counts) keep **Assign** disabled with a count-mismatch warning. Cabled connectors are shaded; the far end of each selected connector's cable is outlined (dashed accent) on the other side;
**Remove cables** drops the cables on the selected connectors. A connector takes one cross-rack cable.

**Traces**: drawn in every mode, one thin line per rack pair (all its cables aggregated), from the midpoint of one rack's edge (the edge facing its route) to the other's — never through the rack, so rack labels stay readable. Each pair has its own colour from the layout palette (light themes: candy macaron mint / lavender / pistachio / rose-pink / aqua / periwinkle; dark: saturated greens and magentas; never an alert hue), ~2.6 px at any zoom over a paper casing. Traces sharing a tray are drawn on top of each other; every shared run (≥ 1 m, so not the short legs into racks) shows a badge with the number of traces on it (hover: pairs, cables, fibers). Path: from the rack centre to the
nearest point of the nearest aisle data tray — the tray beside the rack's row, even when a floating tray runs over the rack; a floating tray only when there is no aisle tray (power trays carry none), along trays — an aisle tray ending at a cross aisle runs on to the cross aisle's centre line, so it meets a tray along that cross aisle; switching tray only where two trays
cross — to the tray point nearest the other rack, then to it (shortest such path); a straight line between rack edges (drawn dashed in alert colour with a warning in `layout.right.bom-metrics` and `layout.right.cabling-panel` when crossing rows) when there is
no connected data tray route. Hover shows the pair, cable count and fiber count (cable `fiberCount`, else connected fiber count across A and B ends). In
cabling mode the A / B racks get an ink outline and an ink badge with the letter in paper colour (readable on the accent rack fill), and their pair's trace drawn strong. Removing a rack, deleting its rack design, changing its rack design, deleting a placed device, unmarking a cross-rack connector, or editing an optic / cable so a cross-rack cable's endpoints no longer fit its connectors or `A` / `B` connector counts in either orientation drops invalidated rack assignments and cross-rack cables so surviving peer connectors become free again and neither floor-plan traces, DC BOM, nor topo tracing reference deleted or over-capacity endpoints; reverse-oriented asymmetric cross-rack cables apply each matched cable end's active plug power to its respective rack side. The trace hover target covers only the tray part (not the legs into the racks), and cabling mode shows no rack tooltip, so racks stay clickable.

**BOM**: the DC BOM is a tree in two groups: **In-rack items** — everything the racks hold, summed over all colos in the layout, items as picked per rack design in the Rack Designer (read-only here; port-attached `portcable:*` lines aggregate raw unwired plug counts across racks for all cable media types — dividing by the matched cable end's connector count and pairing `A`-side and `B`-side ends on asymmetric cables — and deduct cross-rack-wired ports on their matched side before `Math.ceil` rounding so `DC BOM` quantities and `Total W` match `DC totals` and row power) — and **DC items**, whose items are picked here: **Facility Items** (every facility with an item across all colos — floor PDU, cooling unit…; one line per item type, key = item type id, notes list the facilities) and **Cross-rack cables**. It adds every cross-rack cable (`cross-rack` note), one line per cable type and length:
- **Same-colo rack pair**: length = up out of each rack into the trays (rack height at both ends) + the trace's tray route on the colo's floor plan + 1 m slack, rounded up to 0.5 m.
- **Cross-colo rack pair** (racks in different colos): length = rack height at both ends + Manhattan distance (`|Δx| + |Δy|`) between the two racks' centres on the DC plan (`colo.x + inRoomCenterX`, `colo.y + inRoomCenterY`) + 1 m slack, rounded up to 0.5 m (cross-colo cables do not require tray routing and are drawn on the DC plan as one aggregated line + count badge per colo pair rather than on an individual colo's floor plan).
- **Length / reach checks**: both same-colo and cross-colo cables exceeding a cable's `maxLengthM` or an endpoint transceiver / pigtail / CPO / NPO engine's `reachM` surface a warning in **DC totals** and **Cross-rack cabling** (and draw same-colo and DC-plan traces in alert colour).
Each line's Vendor / Model (PN) is a picker like the Rack Designer BOM: the item picked per cable type and length (`layout.bomItems`, key `<cable id>@<length m>`), else Generic; each DC item line (`Facility Items` and `Cross-rack cables`) also has an **SI may adjust** checkbox persisted in `layout.bomSiAdjustable`.

**View menu** (toolbar, before rotation): checkboxes for Trays, Floating trays, Row labels and Cables. Drawing only:
a hidden tray still routes cable traces (they keep following it), hidden row labels drop the row headers (and their
drag handle), hidden cables drop the cross-rack traces. Not saved in the layout.

**Colours**: racks and traces use a layout palette (`--lay-…` variables) with one light and one dark set; every theme
takes the set of its scheme. IT racks get one candy colour per rack design (blue, pink, mint, lavender, aqua, lilac, by
design id order; light = pastel fill, deeper outline, dark text; dark = deep fill, bright outline, light text); infra
racks power lavender, CDU mint, chiller sky; traces a candy colour per rack pair. Red / orange / yellow stay reserved
for problems.

## Topo tracing

- **Tracing** (third segment of the `Layout | Cabling | Tracing` view switch) traces what is connected over compatible in-rack
  cables (both port-bound and `Port: any` runs), cross-rack cables, pass-through port groups (from the device model: port i continues as port i on the other face only, preserving per-leg fiber/lane slices without U-turning across sibling breakout legs on the same face) and
  through devices on their DATA ports across any colos in the DC: a switch or server reached on a data port continues on all its other data
  ports. Mgmt, console and power ports are endpoints (a switch's mgmt port does not forward to its data ports, so the
  management network and PDUs never join otherwise separate paths).
- Right panel, shaped like the cross-rack cabling one: select a rack on the plan, **Set A** / **Set B** (⇄ swaps
  with the picks). Each side column lists EVERY cable port of every device of its rack (not only cross-rack ones),
  laid out like the cabling view (devices top to bottom, physical rack faces `FRONT` / `REAR` — flipped for rear-mounted rail devices and honoring single-face side-element `Faces` — with groups on the faceplate grid). Pick ports by press and
  sweep, or click a device name (☐ / ☑) for all its ports; any mix of devices and ports. Nothing picked = the whole
  rack: every data / mgmt / console port of every device (power inlets / outlets only when picked). Each column head has
  `clear N` (drop the picks, keep the rack) and ✕ (unset the side).
- **⌖ Trace** (primary button in the Topo tracing section header) walks breadth first from the A ports: a port
  already reached is not walked again, a new one joins the set; every link walked is kept. Without B: everything
  connected to A. With B: the shortest paths from A to B only — hop distances from both sides, a link is kept when
  hops(A → one end) + 1 + hops(other end → B) equals the A-to-B distance; longer detours are not drawn. Links inside a side (both ends
  among its ports) are kept as well, so a rack side shows its servers behind its fiber housing, not just the housing
  the path reaches. Cable
  connectors follow the cable's fiber map / straight lane pairing (`1:1`, `1:k` fan-out such as `10x MMC-16` to `20x MPO-8`, ordered conversion trunks such as `4x MPO-12F` to `6x MPO-8F`, leaving any spare trunk legs unpaired, and
  all-to-all on shuffles).
- Left sidebar in tracing mode: a **Traces** pane (instead of the rack palette) lists the session's traces of the
  layout (not saved in the project); click one to show it on the canvas, again to go back to the plan, ✕ deletes.
- Trace drawing: one box per device with a traced port, in columns by hops from A (devices with pass-through groups add no level: a link to
  or from one inside its own rack costs 0, so a fiber housing sits in the column of the device it serves and
  SW → FH → trunk → FH → server is one hop) (A and B devices outlined in the
  accent, labelled `A ·` / `B ·`), devices of one rack inside a rack box
  (titled `<design name> · <rack label>`, e.g. `GPU Compute Rack · Row1-09`; inside a design group just the rack label); one line per cable TYPE per box pair, each
  type in its own colour (legend under the title; the drawing widens and wraps extra legend rows to fit both the summary heading and every cable-type legend item) and on its own offset so types never share a line; the badge is
  the number of cables, hover shows `N × <cable type> · M ports`. Cross-rack links are solid, in-rack dashed; links within one
  column (including same-device loopback / hairpin runs, or links between blocks dragged into vertical or horizontal overlap) bracket out to the left on dedicated non-overlapping lanes (shortest innermost; columns and left-edge drag bounds reserve room to fit them, so no line or badge leaves the drawing) with non-overlapping cable-count badges. Rack blocks collapse: click the block header (▾ / ▸) to fold it
  into one summary box (`N devices`, `7x Console Server, 5x Switch…`); its links attach to the box (summed), links
  inside it are dropped from the drawn lines while the trace summary heading and cable-type legend retain the full trace's device, cable and port totals. Blocks with more than 8 devices start collapsed. Racks of one design in a column sit in a design
  group block one level up (`16x GPU Rack`); folded it shows one summary (`16 racks · 192 devices`), unfolded the
  rack blocks inside it. Groups start folded. **Drag** a top-level block (anywhere on it) to
  move it with everything inside; lines re-route to follow and the drawing grows to fit. Moves are kept per trace
  for the session; **↺ Reset layout** (canvas toolbar, view controls; enabled once a block was moved) puts every block back. **Hide pass-through** (latch in the canvas toolbar while a trace is shown, kept for the session) leaves
  out devices with pass-through groups (fiber housings, patch panels): each chain through them becomes ONE direct link
  between the ports at its ends (e.g. switch ↔ switch), typed `via <cables of the chain>`, solid when any part is
  cross-rack. Only ends on opposite sides of a panel are linked: the two servers on the legs of one Y cable into the
  same housing port are not linked to each other. **Export SVG** exports the shown trace. While a trace drawing is open on the canvas (hiding the floor plan), floor-plan edit actions and shortcuts (**+ Colo** / **+ Add ▾**, **Duplicate** / Ctrl+D, **Delete** / Del, **Undo** / Ctrl+Z) and floor-plan layer / 90° rotation controls (**View**, **⟲ / ⟳ 90°**) are hidden and inactive until returning to the plan.

## Generating a DC Layout from Topo Builder

- Clicking **Generate Layout** in the **Topo Builder** canvas toolbar opens a preview dialog (`Layout name`, `Row blocks`, `Rows / block`, `Tiles / row`, `Row power (kW)`), matches each `device_set_group` to its `RackDesign` (supporting shared multi-tier ToR racks and automatic in-row CDU / power sidecar insertion), places pods and spines across alternating hot/cold row blocks with overhead and cross-row cable trays to minimize cross-rack cable length, writes `dc:`, `device_labels:`, and `mapping:` back into the topology YAML, and opens the new floor plan in **DC Layout**.
