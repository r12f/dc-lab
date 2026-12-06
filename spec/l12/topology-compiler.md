# Topology Compiler
> Virtual topology expansion, hardware matching, slice diagramming, estimated BOM, streaming connection export, and physical DC Layout synthesis (`Generate Layout`) · Level: L12 · UI: `topo.*` (see [`spec/app/ui-map.md`](../app/ui-map.md))

## Concepts

The **topology compiler** turns a [`dc-lab/topology@1`](./topology-dsl.md) YAML file into five live outputs without mutating physical layouts until the user confirms **Generate Layout**:

- **Partition forest & device IDs (`partitions.ts`, `devices.ts`)**: models each group's `1..count` members as equal-stride or explicit-interval sets (`GroupPartitionModel`) and expands `id_format` per member in `O(|partitions|)` time.
- **Virtual link expansion & hardware resolution (`expand.ts`, `hardware.ts`, `connections.ts`)**: pairs filtered source and destination instances by `map`, equal key, or whole-group broadcast, allocates ports in `topo:` order, matches a breakout profile per `device_type`, validates optics, cables, and physical receptacle fanout, and streams point-to-point connections with globally unique physical `Cable ID`s.
- **Virtual topology diagram (`slice.ts`, `ports.ts`, `rule.ts`, `diagram.ts`)**: draws a compact bottom-up tiered SVG slice (`MAX_SHOWN = 3` per level) showing set boxes, representative devices, per-device port grids, device-to-device link lines, and two-line link rules.
- **Estimated BOM (`bom.ts`)**: derives device, optic, ELSFP laser, and receptacle-bounded cable quantities and typical wattage from the virtual topology and catalog items, reconciled across YAML edits.
- **DC Layout synthesis (`from-topo.ts`, `GenerateLayoutDialog`)**: maps groups to L11 [`RackDesign`](../l11/rack-designer.md) templates, builds repeating canonical pod **stamps** with `row_position` and capacity-ratio infrastructure sidecars, packs stamps and upper-tier switch chunks across a fixed `colo_rows × colo_columns` grid minimizing tier-by-tier routed cable length, and writes `dc:`, `device_labels:`, and `mapping:` back into the topology YAML alongside the generated [`DcLayout`](./dc-layout.md).

Compilation pipeline overview:

```text
YAML source (dc-lab/topology@1)
  │
  ├─► parseVirtual + analyzeGroupPartitions ──► VirtualTopo (groups, links, sizing, problems)
  │       │
  │       ├─► deviceIdProblems ────────────────► ID syntax & uniqueness checks
  │       ├─► topoHardware + hardwareProblems ─► breakout profiles, optics, cables, fanout
  │       ├─► sliceTopo + layoutDiagram ───────► interactive slice SVG (topo.canvas.viewport)
  │       ├─► estimateTopoBom ─────────────────► Hardware / Device BOM / Link BOM + BOM CSV
  │       └─► streamTopoConnectionsCsv ────────► ~4 MiB streamed point-to-point CSV + Cable IDs
  │
  └─► synthesizeDcLayoutFromTopo (Generate Layout)
          ├─► RackDesign matching + cohort partitioning + RackGraph
          ├─► PodStamp row templates + row_position + CDU/power sidecars
          ├─► fixed colo_rows × colo_columns placement + tier-by-tier L1 cable minimization
          └─► DcLayout (dc-lab/layout@2) + lossless dc: / device_labels: / mapping: write-back
```

## Data model

### Virtual topology & expansion (`virtual.ts`, `partitions.ts`, `devices.ts`, `expand.ts`, `connections.ts`)

| type.field | type | required | default | meaning |
|---|---|---|---|---|
| `VirtualTopo` | `{ id, name, dc?, groups, links, problems }` | yes | — | Parsed virtual topology with derived link counts and validation problems |
| `VGroup` | `{ name, role, count, idFormat?, partitions, deviceType?, rackDesign?, rowPosition?, poolOptics, pools, poolSlots, poolNames }` | yes | — | Parsed group with expanded port pool names and per-slot counts |
| `VLink` | `{ index, name, from, to, pattern, perPair, map, cable?, links?, pairs?, fromSize?, toSize?, fanIn?, fromPorts?, toPorts?, fromPortsExact?, toPortsExact? }` | yes | — | Parsed link spec with evaluated instance counts and per-device port demands (`*PortsExact === false` marks an upper bound `≤`) |
| `GroupPartitionModel` | `{ total, partitions, byKey, allEqual, leafLayout, setCount, maxSetDeviceIndex, ... }` | when valid | — | Memoized `WeakMap` model supporting O(1) coordinate lookup on equal-stride chains and binary-search intervals on uneven `sizes` |
| `RawPortPair` | `{ fromMemberIdx, fromPoolPort, toMemberIdx, toPoolPort }` | yes | — | One expanded member-to-member port pair |
| `LinkInstanceSlice` | `{ fromDevs: Int32Array, toDevs: Int32Array, sameInstance: boolean }` | yes | — | Compact typed-array paired instance slice used by streaming export and sizing |
| `PortConnection` | 21-field connection record (`CONNECTION_CSV_HEADERS`) | yes | — | Concrete connection row (`Index`, `Link`, `From/To Device`, `Group`, `Role`, `Pool`, `Pool Port`, `Device Port`, `Mode`, `Optic`, `Speed`, `Cable ID`, `Cable`) |

### Hardware & receptacle planning (`hardware.ts`)

| type.field | type | required | default | meaning |
|---|---|---|---|---|
| `DevicePort` | `{ cage, group, mode, speedGbps, fanout, lane, optic? }` | yes | — | Resolved physical device port and breakout mode for one pool port name |
| `GroupHardware` | `{ device?, profile?, ports: Map<string, DevicePort>, problems }` | yes | — | Resolved device type, winning breakout profile, and per-port mapping for one group |
| `LinkReceptacleGraph` | `{ components, usedFromReceptacles, usedToReceptacles, runPlan? }` | yes | — | Bipartite connected components of physical receptacles for fanout validation and assembly packing |
| `PlannedLinkCables` | `{ fromEnd, toEnd, perCable, qty, receptacleBound? }` | when valid | — | Oriented cable ends, links per cable, and exact physical assembly count (`qty`) |

### Diagram & estimated BOM (`diagram.ts`, `bom.ts`)

| type.field | type | required | default | meaning |
|---|---|---|---|---|
| `DiagramOptions` | `{ partition: Record<string, string>, ports: boolean }` | yes | `{ partition: {}, ports: true }` | Session-only per-group split overrides (`"outer>inner"` or `""`) and port-grid visibility |
| `TopoDiagram` | `{ width, height, boxes: GroupBox[], lines: LinkLine[], rules: RuleAnchor[] }` | yes | — | Laid-out SVG geometry (`M`: `pad: 24`, `gapX: 40`, `gapY: 120`, `head: 44`, `minW: 720`, `BOX_MIN_XY: 4`) |
| `GroupBox` | `{ group, tier, x, y, w, h, baseX?, baseY?, nesting, caption, device?, head, collapsed, grids, body }` | yes | — | One rendered group box with port grids and nested `SetBox` / `DevBox` hierarchy |
| `TopoBom` | `{ groups: GroupEstimate[], cables: CableEstimate[], cableBom: CableBomRow[], lines: BomLine[], links: number }` | yes | — | Complete estimated BOM (`lines` = `Device BOM`, `cableBom` = `Link BOM`) |
| `CableBomRow` | `{ linkIndex, link, from*, to*, links?, cableId?, pickKey?, itemId?, vendorModel, properties?, perCable?, qty, derivation, unitW, totalW }` | yes | — | One per-link row in `Link BOM` |

### DC Layout synthesis (`src/domain/layout/from-topo.ts`)

| type.field | type | required | default | meaning |
|---|---|---|---|---|
| `SynthesizeDcLayoutOptions` | `{ topo, rackDesigns, lib, layoutId?, layoutName?, dcSpec?, groupRackDesignOverrides? }` | yes | — | Inputs to `synthesizeDcLayoutFromTopo` |
| `SynthesizedDcLayoutResult` | `{ layout, effectiveDcSpec, coloSummaries, groupPlans, deviceLabels, mapping, cableStats, averageCableLengthM, problems, warnings }` | yes | — | Synthesized `dc-lab/layout@2` layout, effective floorplan spec, per-colo and per-group plans, routed cable stats, synthesized physical YAML sections, blocking `problems[]`, and non-blocking `warnings[]` |
| `EffectiveDcFloorplanSpec` | `{ id?, coloRows?, coloColumns?, coloPowerKw?, rowBlocks, rowsPerBlock, tilesPerRow, rowPowerKw }` | yes | — | Resolved per-colo and grid dimensions after auto-deriving any omitted row/tile/power fields |
| `SynthesizedColoSummary` | `{ coloId, name, stampCount, rackCount, typicalW, rackPowerKw, powerBudgetKw?, sparePowerKw?, tilesUsed, totalTiles, populatedRows, totalRows, emptyRows }` | yes | — | Per-colo preview row across all `colo_rows × colo_columns` rooms (including empty rooms) |
| `GroupRackPlan` | `{ group, role, deviceType?, deviceCount, designId?, designName?, sharedDesign, coLocatedGroups, slotsPerRack, rackCount, totalSlots, spareSlots, tileWidth }` | yes | — | Per-group rack design resolution and rack count |
| `CableLengthStats` | `{ crossRackCables, inRackCables, totalCrossRackLengthM, averageCrossRackLengthM, minCrossRackLengthM, maxCrossRackLengthM }` | yes | — | Exact tray-routed (same-colo) and DC-plan Manhattan (cross-colo) cable length statistics |

## Rules

### 1. Expansion and connection semantics (`partitions.ts`, `devices.ts`, `virtual.ts`, `expand.ts`, `connections.ts`)

1. **Partition forest coordinates (`analyzeGroupPartitions`)**:
   - Each valid group has a memoized `GroupPartitionModel` classifying every partition as `equal` (constant `stride` within `period`) or `intervals` (`Int32Array` sorted `[starts, ends)`).
   - Leaf sets across all leaf partitions are classified as `uniform` (divisible equal strides), `periodic` (LCM period `<= 262,144` with precomputed cuts), or `explicit` (K-way merged cut arrays). This yields O(1) `valueAt`, `indexAt`, and `leafPositionAt` on equal-stride chains and O(log N) binary search on uneven `sizes`.
2. **Device ID expansion & uniqueness (`devices.ts`)**:
   - `createGroupDeviceIdFormatter` compiles an O(`|partitions|`) per-member formatter without materializing `TopoDevice[]` for equal-stride uniform groups; invalid or empty renderings fall back to `<group>-<deviceIndex>`.
   - `deviceIdProblems` checks intra-group uniqueness algebraically first (`isGroupTemplateProvablyUnique`: adjacent variable tokens separated by fixed widths or non-digit literals, plus a uniquely identifying token combination such as `device.index`, `set.index` + `set.device.index`, all partition keys + `set.device.index`, or `<p>.index` with all scope keys of `p`), materializing members only when uniqueness cannot be proved algebraically. Cross-group collision checks run only between group pairs whose constant prefix, suffix, and non-digit skeleton can overlap (`canTemplatesCollide`).
3. **Link instance slicing & pairing (`expand.ts`, `virtual.ts`)**:
   - Filters drop members whose `<key>` or `<key>.index` does not match every filter entry (comma-separated values and numeric ranges `a-b`).
   - With `key`, matching members group by their rendered `${...}` string in member order; without `key`, all filtered members form a single `""` instance.
   - Pairing rules between `from` and `to` instances:
     - **Explicit `map`** (requires `${...}` in both `from.key` and `to.key`): pairs every `(fromKey, toKey)` listed in `map` order when both instances are non-empty.
     - **Both ends keyed, no `map`**: pairs instances with equal rendered key strings.
     - **Keyed `from`, unkeyed `to`**: pairs each `from` instance with the single `to` instance.
     - **Unkeyed `from`, keyed `to`**: for `mesh`, merges all `to` instances sorted by `memberIdx` into one pair; for `round-robin`, pairs `from` against each `to` instance in turn.
     - **Both ends unkeyed**: pairs the two single instances.
4. **Connection patterns & sequential port fill (`expand.ts`)**:
   - **`mesh`**: pairs every `from` device with every `to` device `per_pair` times. When `from` and `to` are the exact same group and instance (`sameInstance`), emits undirected pairs only (`toMemberIdx > fromMemberIdx`, so `n × (n - 1) / 2 × per_pair` links); when `from` and `to` are distinct slices of the same group, skips self-loops (`toMemberIdx === fromMemberIdx`).
   - **`round-robin`**: for `sameInstance` (`n > 1`), emits a ring `from[i] → to[(i + 1) % n]` `per_pair` times. Otherwise maintains a per-`toDevs` cursor across all paired slices of the link spec (`rrCursor`), advancing `toDevs[rrAt % toDevs.length]` for each `from` member (stepping by `+1` on same-group self-collision when `toDevs.length > 1`).
   - **Port cursor order**: links expand in `topo:` list order; each `(group, memberIdx, pool)` maintains a sequential cursor consuming the next `per_pair` ports of `poolNames[pool]`.
   - **Per-device port demand (`evaluateLinkSizing`, `maxPoolNeed`)**: computed O(1) on uniform equal-sized chains and via exact per-member scan (`<= 262,144` devices) or filter-domain search on uneven/filtered/intra-group links. `fromPortsExact` / `toPortsExact` is `true` iff `links === group.count × ports` (or `2 × links === group.count × ports` on single-pool intra-group links).
5. **Hardware resolution & breakout profile selection (`topoHardware`, `chooseFits`)**:
   - Every group with a valid topology-eligible `device_type` and at least one pool resolves each pool port against every breakout profile of `device_type` (falling back to a synthetic `Default` profile if none exists).
   - A profile fits iff every pool port exists on the profile and every cage-fitting pool optic's `speedGbps >= modeTotalGbps(port.mode)`.
   - Fitting profiles rank by: (1) fewest used cages left at native defaults (`unset`: no port override and no port-group default), (2) fewest unused cages fitted with a module (`spare`), (3) profile declaration order on the device.
   - Across groups, `chooseFits` runs depth-first backtracking (budget `100,000` steps) in group order so every link's `from` and `to` pools run one matching speed; if no joint assignment agrees, each group takes its top-ranked fit and `linkSpeedProblem` reports the mismatch.
   - **Active/passive overlaps & shared cages**: active ports and 1-lane receptacles cannot be duplicated inside a pool or shared across pools of a group; distinct breakout sub-ports on one cage and multi-fiber passive housing receptacles within one pool may share a cage. A pool sharing a cage with an earlier pool that specifies a valid optic inherits that effective optic; specifying a different optic on the same cage is reported as a conflict.
6. **Cable orientation, receptacle fanout, and physical `Cable ID` packing (`hardware.ts`, `connections.ts`)**:
   - `orientLinkCable` tests `A → B` and `B → A` orientations for fiber, breakout, copper patch, and direct-attach (`DAC`/`AEC`/`AOC`) cables, checking form factor, connector mating, gender, fiber type, speed, and physical receptacle fanout.
   - `buildLinkReceptacleGraph` builds connected components over used physical receptacles (cages for direct-attach, optic connectors or passive housing connectors otherwise) and verifies each component fits within `cablePlugComponent(cable)` (`aComp × bComp`) and per-pair fiber/lane capacity (`floor(lanesPerReceptacle / fanoutDivisor)`).
   - `planLinkCables` computes `qty = perCable < 1 ? links × round(1 / perCable) : max(ceil(links / perCable), packedQty)` where `packedQty` accounts for physical receptacle packing across slices (`receptacleBound` records when receptacle counts exceed `ceil(links / perCable)`).
   - **Streaming Connections CSV (`streamTopoConnectionsCsv`)**:
     - Emits 21 RFC-4180 CSV columns (`CONNECTION_CSV_HEADERS`), formatting physical device ports as `<cage> (lane a)` for breakouts (`fanout > 1`), `<cage>.<n>` for passive multi-connector ports (`connectorsPerPort > 1`), or `<cage>`.
     - Streams `~4 MiB` (`DEFAULT_STREAM_CSV_CHUNK_BYTES`) UTF-8 `Uint8Array` chunks slice-by-slice without materializing `PortConnection[]` (`MAX_SINGLE_CSV_STRING_CHARS = 500,000,000` guards single-string helpers).
     - Browser download (`saveCsvStream`) writes directly to disk via `showSaveFilePicker` when `links >= 100,000` and supported, else falls back to a chunked `Blob` download (`60 s` URL revoke timeout), with a session-level single-flight export lock (`useTopoExport`) and live percentage progress.
     - Physical `Cable ID`s use `<linkPrefix>-<paddedSeq>` (unique prefix per link spec, appending `-2`, `-3` on duplicate link names; `; `-joined when `perCable < 1`), co-bundling connections sharing a shuffle/breakout/trunk/multi-lane assembly so distinct `Cable ID` count strictly equals `Link BOM` `Qty`.

### 2. Virtual topology diagram (`slice.ts`, `ports.ts`, `rule.ts`, `diagram.ts`)

7. **Bottom-up tiering**: every group starts at tier `0`; for every inter-group link `from → to`, `tier(to) = max(tier(to), tier(from) + 1)` (iterated up to `groups.length` passes). Tiers draw top-down (highest tier at top), each tier row centred horizontally on the widest row.
8. **Nesting selection (`shownNesting`, `canNestInDiagram`)**:
   - A group splits by at most two partition keys (`outer › inner`). Two keys may nest iff they lie on a single `per` chain or share the same parent scope and every outer cut aligns with an inner cut (`flatNestsInside`, e.g. `su › rack`).
   - When the user has not chosen a split in **Groups ▾**, `shownNesting` picks up to two keys in priority order: (1) keys used by mapped inter-group links, (2) keys reached by inter-group links from below (`to`), (3) keys reaching up via inter-group links (`from`), (4) keys used by intra-group links, (5) the first partition key; if one key is chosen and a finer flat partition nests inside it, that finer key nests as the inner level.
9. **Slicing (`sliceTopo`, `MAX_SHOWN = 3`)**:
   - Every shown level draws at most 3 values — first, second, and last — with `…` marking skipped ranges.
   - A mapped link slices the first, second, and last `to` values, and for each of those the first, second, and last `from` values mapping onto it in `map` order.
   - Keyed links without a `map` propagate matching slices across chains of linked groups (including flat-nested inner partitions and `.index` bounds) so drawn links always have both endpoints drawn, while preserving each group's full partition domain so omitted unmatched sets render a trailing `…`.
10. **Set-box rule and caption format**:
    - Every shown partition key draws set boxes `<key> <value> · <n> dev`, including one-device sets; each innermost set draws at most three devices (`1`, `2`, `…`, `<n>`, or `1` for a one-device set).
    - The header caption reads `by <captionText>`: per shown key `<key> <drawn sets> x <devices per drawn set>`, joined by ` › ` (for example, `t0` with `su: 4` and `plane: 32, per: su` across 128 devices split by `su › plane` has caption `su 4 x 32 › plane 32 x 1` and draws `su 1 · 32 dev` › `plane 1 · 1 dev`, `plane 2 · 1 dev`, `…`, `plane 32 · 1 dev` › device `1`; split by `plane` alone, the caption reads `plane 32 x 4` with `4` devices per set). An uneven `sizes` key or an inner key whose set sizes vary across an uneven outer key shows its key name only (for example, `pod › plane`). No split shows `devices`.
11. **Port grids (`portLayout`, `portUse`)**:
    - Pools linking to a higher tier (or the `from` end on equal-tier links) draw above the sets (`▲`); all other pools draw below (`▼`). Both grids share the same column × row layout so port numbers align top to bottom.
    - When every pool port has a lane suffix, columns span `min..max` port numbers per prefix (keeping gaps) and rows are sorted lanes; otherwise ports lay out in rows of `64` (`FALLBACK_COLS`).
    - Each pool fills in order across `topo:` links: ports of this edge's pools are outlined and filled with the consuming link's trace colour (free ports unfilled); ports used by the opposite edge's pools fill muted grey (`0.55` opacity); unused/unlisted ports stay empty. Summary shows `<pool> <used>/<total> used[ · <slots> slots]`.
12. **Lines, rules, dragging, and collapsing**:
    - Inter-group links draw straight lines between drawn devices matching by `map` or equal key (`mesh` to all matching peers; `round-robin` cycling per target); intra-group links draw cubic bottom arcs (`arcY`). When either endpoint group is collapsed (`▸`), one thick bundle line (`strokeWidth = 3`, `5` when selected) connects box edges.
    - Two-line rule labels (`ruleText`) sit right-aligned in the tier gap (`<name> · <N> links` and `<pairing> · <pattern> · <ports>`); hover shows `ruleDetail`.
    - Dragging a group header (`DRAG_START_PX = 4` jitter threshold) clamps live and committed coordinates inside `x >= 4, y >= 4` (`BOX_MIN_XY`), grows canvas bounds dynamically, and commits one `view:` update on pointer release.

### 3. Estimated BOM (`bom.ts`)

13. **Totals & `Hardware per group`**:
    - Totals report `Devices` (sum of `group.count`), `Links` (sum of known `link.links`), `Optics` (sum of `Device BOM` optic quantities including lasers), `Cables` (sum of `Link BOM` `qty`), and `Typical power` (`Device BOM` total W + `Link BOM` total W).
    - Per group and pool, `estimateGroup` counts used ports from `portUse`, excludes overlapping/colliding port slots, and assigns each shared cage to the first pool that has a valid effective transceiver (else the first using pool) so shared cages are never double-counted and never dropped. Devices with `role: 'laser'` port groups (e.g. ELSFP) also add laser rows from the matched breakout profile (or `defaultProfileId` when the group has no pools).
    - `≤` marks upper bounds whenever `used !== maxPoolNeed` or `sum(link.links) !== group.count × used` (uneven sets or filtered ends).
14. **`Device BOM` & `Link BOM`**:
    - `Device BOM` merges identical device types and optic types across groups/pools (with derivation strings such as `t0 512 + t1 256` and `t1 down 256 × 64`); groups without a valid `device_type` emit `<role> (no device type)`.
    - `Link BOM` lists one row per `topo:` link spec in YAML order with inline `Cable` picker (rewriting `topo[].cable`) and per-link `Vendor / Model (PN)` picker keyed by `link:<name>` (`link:<name>#<n>` on duplicates, falling back to legacy `items[<cableId>]`, then Generic).
    - `reconcileTopoBomItems` uses maximum-weight bipartite matching (Hungarian algorithm) with crossing elimination to preserve `link:*` SKU picks across link edits, renames, reorderings, insertions, and deletions, keeping picks untouched while YAML is temporarily invalid mid-edit.
15. **Unified BOM CSV (`unifiedTopoBomToCsv`)**:
    - Combines `Device BOM` and `Link BOM` into `<filename>-bom.csv` using `topoBomColumns` (omitting `SI may adjust`, adding `Derivation` and `Power/pcs`), merging valid cabled links sharing `(cableId, resolvedItemId)`, keeping distinct vendor SKUs of the same cable on separate lines, emitting `<link> (no cable)` placeholder rows for uncabled links with `links > 0`, and omitting incompatible cable rows (`qty === 0`).
    - Cable lengths, fiber housings, trunks, racks, and power distribution depend on the DC layout and are not estimated.

### 4. Generate Layout (`src/domain/layout/from-topo.ts`)

16. **Group-to-`RackDesign` resolution & shared rack cohorts**:
    - Mounted physical slots come from `mountedSlotsInDesign` (rack rails and side-element slots; unmounted placements are excluded; repeatable placements expand to `repeatCount` slots), sorted by `u` descending, rack before side, front before rear.
    - Explicit `group.rack_design` binds directly (validating IT template, RU/OU compatibility, and `> 0` mounted slots for `device_type`).
    - Otherwise `scoreCandidateDesign` scores compatible IT `RackDesign`s by exact abbreviation match (`+1000`), group-name token match (`+500`), other-group-name penalty (`-400`), role abbreviation/synonym match (`+120` / `+50`), other-role penalty (`-100`), and matching breakout profile (`+25`), then solves 1-to-1 assignment via `solveMaxWeightAssignment` (Hungarian algorithm), allowing unmatched groups to share already-claimed compatible designs when needed.
    - When multiple groups share one multi-device `RackDesign`, `partitionDesignCohorts` pairs linked companion groups per cohort (ordered high-to-low tier) and splits excess groups into dedicated racks with an overflow warning when slots for a `device_type` are fewer than the sharing groups.
17. **Pod membership, stamps, `row_position`, and capacity-ratio sidecars**:
    - Groups are tiered bottom-up (`computeGroupTiers`). Lower-tier groups linked into a common outer partition (pod / SU) form isomorphic repeating **stamps** (`PodStamp`), while upper-tier groups (`t1`, `t2`, …) form upper-tier chunks placed to minimize cross-rack cable length to their connected lower-tier peers.
    - `buildRowTemplateFromStamps` orders each row's IT racks into three zones — `north`, `interior`, `south`:
      - Groups with `row_position: 'ends'` split symmetrically across row ends (`ceil(m / 2)` at the north end, remainder at the south end, highest tier outermost).
      - Default (`row_position: 'center'` or omitted) groups sit in the interior, placing higher-tier co-row blocks at the midpoint of base-tier racks (`mid = floor(baseRacks.length / 2)`).
    - `resolveInfraSidecars` selects the single highest-capacity `cdu` rack design (`coolingCapacityKw`) and highest-capacity `power` rack design (`busbarSupplyCapacityW`) from project rack designs.
    - Required sidecar counts per row: `cduCount = ceil((liquidMaxW - 1e-9) / cduCapW)` for liquid-cooled racks (`designNeedsLiquidCdu`) and `powerCount = ceil((powerMaxW - 1e-9) / powerCapW)` for external busbar demand (`externalBusbarDemandW = max(0, busbarMaxW - inRackBusbarSupplyW)`).
    - When `1 <= count <= 2` and served IT racks `>= 2 × count`, sidecars are **row-scale** and placed at the outer ends of the served rack run (north first, then south for `count === 2`); otherwise **local** sidecars interleave evenly strictly across served IT rack runs (never inside non-served blocks).
18. **Floorplan auto-derivation & fixed colo grid**:
    - Unset `tiles_per_row` starts from an estimated total-tile bucket (`8..16` for `<= 24` tiles, `24` for `<= 400`, `32` for `<= 2400`, `48` above) and snaps to the exact tile width of `k` repeating uniform pod stamps (balancing `ceil(P / R)` stamps per row to eliminate wasted tiles).
    - Unset `row_power_kw` defaults to `max(400, ceil(max(maxSingleUnitKw, snappedRowKw, maxKwPerEffTile × tilesPerRow) × 1.1 / 50) × 50)`.
    - Unset `row_blocks` / `rows_per_block` default to `1 × minRows` for `<= 20` rows, else aspect-ratio balanced `round(sqrt(minRows / aspectRatio))` blocks.
    - All `colo_rows × colo_columns` colos (default `1 × 1`) are materialized row-major (`C01`, `C02`, …) with identical room dimensions (`ROOM_PAD_X_MM = 3000`, `ROOM_PAD_Y_MM = 2000`, `AISLE_WIDTH_MM = 1200`, `CROSS_AISLE_WIDTH_MM = 1800`, `AISLE_TRAY_WIDTH_MM = 600`, `FLOATING_TRAY_WIDTH_MM = 300`, `DOOR_WIDTH_MM = 1200`) separated by `COLO_CORRIDOR_MM = 3000 mm`. Unused colos are created as empty rooms with full rows and zero racks.
19. **Tier-by-tier cable minimization (`assignTemplatesAcrossColoGrid`, `assignTemplatesTo2DFloorplan`)**:
    - Lower-tier stamps keep uniform row templates per colo (whole stamps packed contiguously from the west end, empty rows at the east end) subject to `colo_power_kw`, `rowBlocks × rowsPerBlock`, `tiles_per_row`, and `row_power_kw`.
    - For uniform symmetric pod fabrics, an exact-L1 alternating and multi-step coordinate descent places upper-tier chunks in the most-central active colos and optimal whole-stamp row boundaries.
    - For general multi-tier hierarchies (`t1 → t2`, zone-localized couplings, uneven stamps), tier-by-tier alternating L1 median placement resolves each upper tier in ascending tier order against its lower-tier peers, refills lower stamps by regret order (`secondBest - best`), and refines with 1-move and 2-swap local search (evaluating both row-major and center-out seeds, with Best-Fit Decreasing feasibility fallback).
    - `computeCableLengthStatsFromGraph` scores exact routed cable length across the `RackGraph`: same-colo pairs use aisle + cross/floating data tray Manhattan paths; cross-colo pairs use DC-plan Manhattan distance `(|\Delta x| + |\Delta y|)`; both add both rack heights plus `1 m` slack (`CROSS_SLACK_M`) rounded up to `0.5 m` (`CROSS_ROUND_M`).
20. **Blocking capacity problems (`SynthesizedDcLayoutResult.problems`)**:
    When any problem is returned, **Generate Layout** produces no layout (`assignments: []`) and disables confirmation:
    - `dc.colo_rows and dc.colo_columns go together`
    - `rack design "<name>" requires <tiles> tiles, exceeding tiles_per_row (<tilesPerRow>)`
    - `row requires <tiles> tiles (including support sidecars), exceeding tiles_per_row (<tilesPerRow>)`
    - `rack design "<name>" draws <kw> kW typical, exceeding row_power_kw (<rowPowerKw> kW)`
    - `row draws <kw> kW typical (including support sidecars), exceeding row_power_kw (<rowPowerKw> kW)`
    - `stamp requires <rows> rows, exceeding <plannedRowsPerColo> rows per colo (<rowBlocks> × <rowsPerBlock>)`
    - `stamp/row draws <kw> kW typical, exceeding colo_power_kw (<coloPowerKw> kW)`
    - `needs <minNeededColos> colos, the DC has <coloCount> (<gridRows> × <gridCols>)`
21. **Non-blocking synthesis warnings (`SynthesizedDcLayoutResult.warnings`)**:
    - `Group "<g>": rack_design "<id>" was not found in project rack designs.`
    - `Group "<g>": rack design "<name>" (<id>) references unknown rack template "<tplId>".`
    - `Group "<g>": rack design "<name>" (<id>) uses an infrastructure (<kind>) rack template instead of an IT rack template.`
    - `Group "<g>" (<role>, <count> devices) has no device_type; cannot resolve placements in "<name>".`
    - `Group "<g>": rack design "<name>" (<id>) uses a <tplSys> rack template, which does not fit <devSys> device "<deviceType>".`
    - `Group "<g>": rack design "<name>" (<id>) has 0 rack-mounted "<deviceType>" placements.`
    - `Group "<g>" (<role>, <count> devices) has no device_type; skipped from layout synthesis.`
    - `Group "<g>" (<count> × <deviceType>): rack design "<name>" uses a <tplSys> rack template, which does not fit <devSys> device "<deviceType>".`
    - `Group "<g>" (<count> × <deviceType>): rack design "<name>" uses an infrastructure (<kind>) rack template; select an IT rack template for "<deviceType>".`
    - `Group "<g>" (<count> × <deviceType>): no Rack Design contains rack-mounted "<deviceType>" placements.`
    - `Rack design "<name>" has only <totalSlots> "<deviceType>" slot(s) for <activeCount> co-located groups (<groups>); placing excess groups in dedicated racks of "<name>".`
    - `Group "<g>": <racks> × "<name>" places <totalSlots> "<deviceType>" devices for <count> required (<spare> unused spare device[s]).`
22. **Physical `device_labels` & `mapping` synthesis, verification, and write-back**:
    - `synthesizeLabelsAndMapping` emits `row_dir` (when any row walks descending), per-group compressed rack-location / `u`-range / `mount` label definitions, and `mapping` entries using `${label.<X>}` and `${set.<parent>.index}`.
    - `evaluatePhysicalTopoMapping` verifies synthesized `device_labels` and `mapping` against all mounted physical devices in `layout.assignments`, reporting exact errors:
      - `mapping references unknown group "<group>"`
      - `Physical device <loc> U<u> claimed by both "<priorGroup>" and "<group>"`
      - `Group "<g>": expected <count> devices, mapped <actual>`
      - `Group "<g>": missing partition key "<key>" on <loc> U<u>`
      - `Group "<g>" partition "<key>"[<val>]: expected <expected>, got <actual>`
      - `Group "<g>" partition "<key>": expected <count> sets, got <actual>`
      - `Group "<g>" partition "<key>"[<val>] in <scope>: expected <expected>, got <actual>`
      - `Group "<g>" partition "<key>" in <scope>: expected <count> sets, got <actual>`
    - Confirming **Generate Layout** commits the upserted `DcLayout` and the lossless YAML write-back (`dc:` removing cleared fields, `device_labels:`, `mapping:`, preserving comments and trailing `view:` / `bom:`) as **one atomic undo step** (`store.commitGeneratedLayout`), clears stale layout traces if replacing an existing layout, and switches to the `DC Layout` tab.

## UI

Canonical UI paths follow [`spec/app/ui-map.md`](../app/ui-map.md) (`topo.*`):

- **`topo.left-top.header` / `topo.left-top.meta` / `topo.left-top.list`**: Topologies sidebar list with filter (matching `name`, `id`, and first 400 characters of `source`), `+ New` (starts from `SAMPLE_TOPOLOGY`), Duplicate (normalizes `view:` and carries session partition split overrides), Delete (with confirmation), and live `Topology name` input.
- **`topo.left-bottom.dc-spec`**: Displayed under the draggable sidebar splitter whenever no group or link is selected; shows shared `Source:` line, editable `Id` (`ItemIdField`), and `DC spec` inputs plus derived per-colo / DC summary.
- **`topo.left-bottom.group-general` / `topo.left-bottom.partitions` / `topo.left-bottom.port-pools`**: Selected group inspector (click any group box on the diagram); commits text fields on Enter or blur (Esc restores), provides clickable `id_format` variable chips and O(1) preview, category-filtered `device_type` + matched breakout profile readout, compatible `rack_design` dropdown, `row_position` selector, partition parent (`per`) and `Equal (count)` ↔ `Uneven (sizes)` editors, port pool and optic pickers, **Delete** (cascades links and mapping), and **✕** (returns to `DC spec`).
- **`topo.left-bottom.link-editor`**: Selected link inspector (click any link's lines or two-line rule); edits `name`, `From`/`To` group, pool, `key` (with variable chips), `filters`, `Pattern`, `Map` (`+ Add mapping` enabled only when both ends set a `${...}` key), `Cable`, **Delete**, and **✕**.
- **`topo.right.yaml` / `topo.right.problems` / `topo.right.rail`**: Collapsible YAML code editor and live problems list (`CODE_WIDTH_DEFAULT = 560 px`, clamped `240..1600 px`, double-click resets; `«` collapses to `» Code[ · N problem(s)]` rail, remembered in app preferences; stays mounted while hidden to preserve scroll and caret; parses off the typing path via `useDeferredValue`).
- **`topo.canvas.toolbar`**: **+ New ▾** (`Device set group` or `Link`; disabled while YAML has syntax errors), **Generate Layout** (disabled while YAML has `parseVirtual` problems or 0 groups; opens the `Generate DC Layout` modal), **Export SVG**, zoom (`25%–400%`), and maximize.
- **`topo.canvas.slice-bar`**: **Groups ▾** menu toggling **Port grids**, choosing per-group partition split (`outer › inner` or `none`), and showing **Reset box positions** whenever any group is moved or collapsed.
- **`topo.canvas.viewport`**: Interactive virtual topology SVG (`TopoDiagramView`): click group box or link lines/rule to select (click again, click background, or press Esc to deselect), drag group header to move (`view.offsets`), click `▾`/`▸` to collapse/expand (`view.collapsed`), with auto-scroll near viewport edges while dragging.
- **`topo.bottom.header` / `topo.bottom.hardware` / `topo.bottom.device-bom` / `topo.bottom.link-bom`**: Resizable bottom pane (`BOM_HEIGHT_DEFAULT = 300 px`, clamped `60..1200 px`, double-click resets) displaying **Export BOM CSV** and **Export Connections CSV** (with live `%` progress and error alert), summary `StatGrid`, **Hardware per group** table (with `≤` upper-bound note), **Device BOM** table (`BomTable`), and **Link BOM** table with inline `Cable` and per-link `Vendor / Model (PN)` selectors plus cable custom property columns.
- **`Generate DC Layout` modal (`GenerateLayoutDialog`)**: edits `Layout name` (requires explicit overwrite checkbox if matching an existing layout name) and `dc:` floorplan fields (omitted YAML fields stay blank so auto-sizing applies), previews `Total racks`, `Hall size`, `Avg cable length`, `Cross-rack cables`, per-colo summary table with totals, per-group `Rack design` matches (badging `Shared (...)` co-located designs), blocking problems + warnings, and the `Write back dc:, device_labels:, and mapping: to topology YAML` toggle (on by default). Confirming is enabled only when inputs are valid, `problems.length === 0`, and `Total racks > 0`.

## Decisions

- **Fixed colo grid with tier-by-tier L1 cable minimization and repeating pod stamps** ([r12f/dc-lab#103](https://github.com/r12f/dc-lab/pull/103), [r12f/dc-lab#138](https://github.com/r12f/dc-lab/pull/138), [r12f/dc-lab#154](https://github.com/r12f/dc-lab/pull/154)): keeping identical lower-tier row templates per colo and optimizing stamp counts plus upper-tier placement tier-by-tier produces realistic, buildable halls while minimizing routed cable length and strictly rejecting infeasible capacity.
- **Atomic undo commit and lossless YAML write-back for Generate Layout** ([r12f/dc-lab#65](https://github.com/r12f/dc-lab/pull/65), [r12f/dc-lab#142](https://github.com/r12f/dc-lab/pull/142), [r12f/dc-lab#146](https://github.com/r12f/dc-lab/pull/146), [r12f/dc-lab#147](https://github.com/r12f/dc-lab/pull/147)): committing layout upsert and YAML write-back together keeps Ctrl+Z consistent, while omitting unset auto-sized `dc:` fields preserves auto-sizing on subsequent runs.
- **Co-located multi-tier rack cohorts and mounted side-element slots** ([r12f/dc-lab#187](https://github.com/r12f/dc-lab/pull/187), [r12f/dc-lab#198](https://github.com/r12f/dc-lab/pull/198)): pairing linked companion groups inside shared rack designs and scanning both rail and side-element slots lets rack-integrated switches and sidepod patch panels compile accurately.
- **Receptacle-graph validation and strict 1:1 Cable ID conservation** ([r12f/dc-lab#25](https://github.com/r12f/dc-lab/pull/25), [r12f/dc-lab#32](https://github.com/r12f/dc-lab/pull/32), [r12f/dc-lab#157](https://github.com/r12f/dc-lab/pull/157), [r12f/dc-lab#189](https://github.com/r12f/dc-lab/pull/189)): checking connected components of physical receptacles enforces shuffle/breakout fanout and per-pair fiber limits and guarantees exported `Cable ID` counts equal `Link BOM` `Qty`.
- **Streaming 4 MiB Connections CSV export and O(1) partition/ID evaluation** ([r12f/dc-lab#29](https://github.com/r12f/dc-lab/pull/29), [r12f/dc-lab#56](https://github.com/r12f/dc-lab/pull/56), [r12f/dc-lab#58](https://github.com/r12f/dc-lab/pull/58), [r12f/dc-lab#59](https://github.com/r12f/dc-lab/pull/59)): avoiding full-topology array materialization keeps interactive canvas edits under 10 ms and exports 8M+ connections within bounded heap memory.
- **Set boxes for 1-device partitions and honest captions across uneven parents** ([r12f/dc-lab#126](https://github.com/r12f/dc-lab/pull/126), [r12f/dc-lab#131](https://github.com/r12f/dc-lab/pull/131)): drawing every shown partition level as a set box (including 1-device sets) and omitting uniform `N x M` counts when sizes vary keeps captions faithful to the drawn structure.
- **Hungarian Link BOM pick reconciliation & unified BOM CSV** ([r12f/dc-lab#22](https://github.com/r12f/dc-lab/pull/22), [r12f/dc-lab#32](https://github.com/r12f/dc-lab/pull/32), [r12f/dc-lab#123](https://github.com/r12f/dc-lab/pull/123)): matching link identities across edits preserves per-link cable SKU picks even for unnamed or duplicate-named links while unifying Device + Link BOM exports into one CSV.

## Code & tests

### Source files

- **Virtual compiler & expansion**: `src/domain/topo/virtual.ts`, `partitions.ts`, `devices.ts`, `expand.ts`, `hardware.ts`, `connections.ts`, `bom.ts`
- **Diagram**: `src/domain/topo/slice.ts`, `ports.ts`, `rule.ts`, `diagram.ts`
- **Source & lossless editing**: `src/domain/topo/yaml.ts`, `yaml-edit.ts`, `source.ts`, `edit.ts`, `sample.ts`
- **DC Layout synthesis & physical evaluator**: `src/domain/layout/from-topo.ts`
- **State & export**: `src/state/topo-export.ts`, `src/state/project-slice.ts` (`commitGeneratedLayout`), `src/io/download.ts` (`saveCsvStream`)
- **UI**: `src/features/topo/topo-module.tsx`, `topo-editor.tsx`, `topo-inspector.tsx`, `link-panel-editors.tsx`, `topo-new-menu.tsx`, `diagram-menu.tsx`, `topo-diagram.tsx`, `topo-bom.tsx`, `topo-connections.tsx`, `generate-layout-dialog.tsx`

### Test suites

- **Expansion, hardware & streaming connections**: `src/domain/__tests__/topo-builder.test.ts`, `topo-partitions.test.ts`, `topo-devices.test.ts`, `topo-connections-stream.test.ts`, `topo-connections-export-scale.test.tsx`, `topo-intra-group-and-shared-pool.test.tsx`, `topo-overlapping-active-ports.test.tsx`, `topo-shared-cage-pool-optics.test.tsx`, `topo-multiconnector-passive-housing.test.tsx`, `topo-ocs-and-native-fiber.test.tsx`, `cpo-npo-templates-and-topo.test.tsx`, `topo-scale-perf.test.tsx`
- **Diagram & UI**: `src/domain/__tests__/topo-single-device-sets-and-captions.test.tsx`, `topo-diagram-index-filters-and-keys.test.tsx`, `topo-multivar-diagram.test.tsx`, `topo-group-drag-bounds.test.tsx`, `topo-group-header-click-jitter-and-noop-drag.test.tsx`, `topo-deleted-group-view-cleanup.test.tsx`, `topo-link-editor.test.tsx`, `topo-group-panel-perf.test.tsx`, `topo-ui.test.tsx`
- **BOM**: `src/domain/__tests__/topo-bom-props-and-sync.test.tsx`, `topo-incompatible-pool-optics-bom.test.tsx`, `topo-unnamed-duplicate-link-bom.test.tsx`
- **Generate Layout**: `src/domain/__tests__/layout-from-topo.test.ts`, `topo-generate-layout.test.tsx`, `from-topo-builtin-busbar-power-sidecars.test.tsx`, `unmounted-placements-metrics-bom-topo.test.tsx`
