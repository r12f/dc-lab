# DC Lab Specification

> Browser-based data center hardware prototyping across L10, L11, and L12 · Frontend UI Map (`标准 Path` + 中文聊天速记): [`spec/app/ui-map.md`](app/ui-map.md)

DC Lab lets engineers model data center hardware from single devices and transceivers up to full multi-colo floor plans and virtual cluster topologies. Everything runs locally in the browser against JSON project folders (`dc-lab/project@2`, with YAML topology files) and a bundled read-only catalog.

## Integration hierarchy (L10 -> L11 -> L12)

DC Lab is organized into three integration levels and six modules that feed into each other:

```mermaid
flowchart LR
  subgraph L10["L10 — Device & interconnect catalog"]
    DEV["Devices\n(spec/l10/devices.md)"]
    OPT["Optics & Cables\n(spec/l10/optics-cables.md)"]
    ITM["Items / Variants\n(spec/l10/items.md)"]
    DEV --> ITM
    OPT --> ITM
  end

  subgraph L11["L11 — Rack frames & rack integration"]
    FRM["Racks (Frames)\n(spec/l11/rack-frames.md)"]
    DES["Rack Designer\n(spec/l11/rack-designer.md)"]
    FRM --> DES
  end

  subgraph L12["L12 — Data center layout & topology"]
    LAY["DC Layout\n(spec/l12/dc-layout.md)"]
    TDSL["Topo Builder (DSL)\n(spec/l12/topology-dsl.md)"]
    TCMP["Topology Compiler\n(spec/l12/topology-compiler.md)"]
    TDSL --> TCMP
    TCMP -->|"Generate Layout"| LAY
  end

  DEV --> DES
  OPT --> DES
  ITM --> DES
  FRM --> ITM
  DES --> LAY
  DEV --> TDSL
  OPT --> TDSL
  DES --> TDSL
```

```text
L10 (Catalog)                L11 (Rack)                   L12 (Data Center)
┌──────────────────────┐     ┌──────────────────────┐     ┌──────────────────────────┐
│ Devices              │────>│ Racks (Frames)       │     │ DC Layout                │
│ Optics & Cables      │────>│ Rack Designer        │────>│   DC -> Colo -> Row      │
│ Items / Variants     │     │   Placements, Cables │     │   -> Tile -> Assignment  │
└──────────────────────┘     │   Rack BOM & Metrics │     │   Cross-rack & Tracing   │
         │                   └──────────────────────┘     └──────────────────────────┘
         │                              │                              ^
         └──────────────────────────────┴──────────────>  Topo Builder │ (Generate Layout)
                                                            Virtual DSL + Compiler
```

## Specification map

### Project & catalog

| Area | Level | Purpose | Spec |
|---|---|---|---|
| Project folder | project | Entry manifest (`main.dclab.json`), sections, globs, data files, minimal save rules, browser I/O, legacy formats | [project/project-folder.md](project/project-folder.md) |
| Schemas | project | Registry of every `dc-lab/*` schema ID, file form, migration, and validation rule | [project/schemas.md](project/schemas.md) |
| Built-in catalog | project | Read-only bundled devices, optics, cables, and rack frames; shadowing and overrides | [project/builtin-catalog.md](project/builtin-catalog.md) |

### L10 — Device & interconnect catalog

| Module / Topic | Level | Purpose | Spec |
|---|---|---|---|
| Devices | L10 | Single devices: categories, dimensions, power, PSUs, PDU inputs, port groups, breakout profiles | [l10/devices.md](l10/devices.md) |
| Optics & Cables | L10 | Pluggable and pigtail optics, fiber and direct-attach cable media, connector gender and polarity | [l10/optics-cables.md](l10/optics-cables.md) |
| Items (Variants) | L10 | Three-level catalog model (Kind -> Item type -> Item), Generic items, vendor SKU overrides, BOM picks | [l10/items.md](l10/items.md) |

### L11 — Rack frames & rack-level integration

| Module | Level | Purpose | Spec |
|---|---|---|---|
| Racks | L11 | Rack frame templates: RU/OU units, physical dimensions, floor tile footprint, limits, side elements and slots | [l11/rack-frames.md](l11/rack-frames.md) |
| Rack Designer | L11 | Populate a rack frame with device placements, per-port optics, in-rack cables, cross-rack marks, rack BOM & metrics | [l11/rack-designer.md](l11/rack-designer.md) |

### L12 — Data center layout & cluster topology

| Module / Topic | Level | Purpose | Spec |
|---|---|---|---|
| DC Layout | L12 | Multi-colo DC plan, floor-plan rooms, row blocks, aisles, overhead trays, facilities, doors, rack assignments, cross-colo cabling, topo tracing, DC BOM | [l12/dc-layout.md](l12/dc-layout.md) |
| Topology DSL | L12 | Complete YAML topology format (`dc-lab/topology@1`), DC spec, device set groups, partitions, port pools, link specs, virtual BOM | [l12/topology-dsl.md](l12/topology-dsl.md) |
| Topology Compiler | L12 | Stamp-based synthesis from virtual topology to physical multi-colo DC Layout, capacity-ratio sidecars, `device_labels` and `mapping` write-back | [l12/topology-compiler.md](l12/topology-compiler.md) |

### Application & UI

| Topic | Level | Purpose | Spec |
|---|---|---|---|
| Architecture | app | Directory layout, pure domain vs UI, Zustand stores, Escape layers, SVG export, performance, CI and build pipeline | [app/architecture.md](app/architecture.md) |
| Release | app | One-click release workflow, semver tag bumping, packaged site zip, and build version stamping | [app/release.md](app/release.md) |
| Themes | app | Theme token model, CSS variables, WCAG contrast rules, alert-color reservation, built-in presets, standalone SVG export | [app/themes.md](app/themes.md) |
| Frontend UI Map | app | Canonical 1-to-1 UI paths (`shell.*`, `<mod>.*`) and bilingual chat shorthands checked in CI | [app/ui-map.md](app/ui-map.md) |

## Cross-cutting conventions

- **Units**: `RU` = `44.45 mm` (EIA-310) and `OU` = `48 mm` (Open Rack). Devices declare height in either unit system; placing a device in a rack of the other system occupies `ceil(deviceMm / rackUnitMm - 1e-6)` rack units (`unitsIn` in `src/domain/units.ts`). Power is in watts (`W`, displayed as `kW` from `1000 W` up), weight in kilograms (`kg`), dimensions in millimetres (`mm`), and link speeds in `Gbps` (displayed as `T` from `1000 G` up).
- **Built-in vs. project items**: Built-in items ship under `src/catalog/` and are read-only. Duplicating one creates an editable copy in the project. A project item with the same `id` shadows the built-in.
- **Sample data**: Built-in catalog values are illustrative placeholders for generic hardware, not vendor datasheets. Verify every specification against the vendor datasheet before relying on a design.
- **Color rule**: Red, orange, and yellow hues are reserved for errors and warnings. Drawing elements (ports, categories, cables, aisles, trays, facilities, infrastructure racks, selections) never use alert hues; hot aisles are violet and power elements are slate. Enforced by `src/domain/__tests__/no-alert-colors.test.ts`.
- **Browser persistence**: Projects are never autosaved to `localStorage`. Only the active module tab (`dc-lab:autosave`), app preferences (`dc-lab:prefs`), and Chromium File System Access recent handles (IndexedDB `dc-lab` / `recent-files`) survive a page reload.

## Glossary

| Term | Level | Definition |
|---|---|---|
| **Aisle** | L12 | A hot or cold corridor inside a colo's rack area (`Aisle`). A **lengthwise aisle** runs north-south between rows in a row block. A **cross aisle** (`cross: true`) runs east-west across the full rack area and splits the colo `sequence` into separate row blocks. |
| **Assignment** | L12 | A `RackAssignment` placing one `RackDesign` onto a contiguous span of tiles starting at `startTile` in a `Row`, with a unique rack `label` and optional `serves` list for infrastructure racks (`power` or `cdu`). |
| **Breakout profile** | L10 | A named `BreakoutProfile` on a device defining `groupDefaults` and per-port `overrides` (`PortSetting`: breakout `mode`, `reach`, `opticId`). Every device has a `defaultProfileId` (default `"default"`). |
| **Cable media** | L10 | A `CableMedia` (`dc-lab/cable@1`) catalog type describing a physical cable assembly: media `type` (`fiber-sm`, `fiber-mm`, `copper-dac`, `aec`, `aoc`, `power`, `other`), A/B `ends` (`count`, `connector`, `fibers`, `gender`), `mapping` (`straight` or `shuffle`), `polarity`, `maxLengthM`, `speedGbps`, and `powerWPerEnd`. |
| **Cable run** | L11 | A `CableRun` inside a `RackDesign` joining A-end (`from[]`) and B-end (`to[]`) `CableEndpoint` connectors using a `CableMedia` type, a side `route` (`left` or `right`), optional manual `lengthM`, `quantity`, and optional fixed vendor `itemId`. |
| **Colo** | L12 | A `Colo` (colocation room / data hall) placed at `(x, y)` on a `DcLayout` plan with its own `room` dimensions, `whitespace` rack area, optional `powerBudgetKw`, `rows`, `aisles`, `sequence`, `trays`, `facilities`, and `doors`. |
| **Cross-rack cable** | L12 | A `CrossRackCable` in a `DcLayout` connecting `CrossRackEnd` cross-rack connectors between two different rack assignments (same colo or across colos). |
| **Cross-rack connector** | L11 | A `CableEndpoint` listed in `RackDesign.crossRack[]` marking a port connector that leaves the rack rather than terminating on an in-rack cable, exposing it to DC Layout cross-rack cabling. |
| **Custom property** | project | A project-wide `PropertyDef` (`text`, `number`, `boolean`, or `select`) applying to a subset of `["device", "rack", "optic", "cable"]` targets, optionally shown as a BOM column (`showInBom`). |
| **DC** | L12 | Top-level `DcLayout` (`dc-lab/layout@2`) containing one or more `Colo` rooms, all rack `assignments`, `crossCables`, `viewRotation`, and DC BOM picks (`bomItems`, `bomSiAdjustable`). |
| **DC spec** | L12 | Optional top-level `dc:` block (`DcSpec`) in a topology YAML file specifying `id`, `colo_rows`, `colo_columns`, `colo_power_kw`, `row_blocks`, `rows_per_block`, `tiles_per_row`, and `row_power_kw` for device ID formatting and layout synthesis. |
| **Device** | L10 | A `DeviceDefinition` (`dc-lab/device@1`) catalog type defining a single piece of hardware: `category`, `height` (`RU`/`OU`), `depthMm`, `weightKg`, `power`, optional `psus`, `pdu`, `cooling`, `repeatable`, `ports[]`, and `breakoutProfiles[]`. |
| **Device set group** | L12 | A named entry under `device_set_groups:` (`VGroup`) in a topology file representing `count` identical logical devices with a `role`, optional `id_format`, `partitions`, `device_type`, `rack_design`, `row_position`, and named port pools (`ports:`). |
| **Door** | L12 | A `Door` (`entry` or `exit`) placed along a `Colo` room wall (`north`, `south`, `east`, `west`) at `offsetMm` with `widthMm` and optional `swing` (`in`, `out`, `slide-left`, `slide-right`). |
| **Facility** | L12 | Room-level support equipment (`Facility`: `pdu`, `cooling`, or `other`) placed as a rectangle inside a `Colo` room outside the rack sequence, optionally referencing a catalog `deviceId`, `capacityKw`, and fed `rowIds` or served `aisleIds`. |
| **Footprint tile** | L11 | Raised-floor grid unit (`FLOOR_TILE_MM = 600 mm`). A rack frame's tile footprint is computed from its overall width (rounded up to `0.5` tiles) and depth (rounded up to whole tiles). |
| **Item / Variant** | L10 | A purchasable product (`ItemVariant`, `dc-lab/item@1`) under a catalog item type (`device`, `rack`, `optic`, or `cable`), carrying `vendor`, `model`, optional `specs` (`typicalW`, `maxW`, `weightKg`), and custom `properties`. Every item type automatically has a default **Generic item** (`<itemId>--generic`), synthesized in memory unless customized and saved. |
| **Link (Link spec)** | L12 | An entry in a topology file's `topo:` list (`VLink`) connecting a `from` end (`group`, `ports`, optional `key` and `filters`) to a `to` end using a `pattern` (`mesh` or `round-robin`, with `per_pair`), optional explicit `map`, and optional `cable`. |
| **Optic** | L10 | An `OpticDefinition` (`dc-lab/optic@1`) catalog type defining a pluggable transceiver (`packaging: "module"`) or permanently fibered `pigtail` optic: `formFactor`, `heatSink` (`IHS` or `RHS`), `speedGbps`, `reach`, `fiberConnector`, `reachM`, and `powerW`. |
| **Partition** | L12 | A `Partition` on a topology device set group dividing the group (or each set of a single parent partition `per`) into either `count` equal subsets or explicit uneven `sizes`, giving each device a partition value used in link keys, filters, and diagram slicing. |
| **Placement** | L11 | A `Placement` mounting one `DeviceDefinition` inside a `RackDesign`, either on the rack rails (`mount.kind = "rack"`, `position`, `face`) or in a side-element slot (`mount.kind = "side"`, `elementId`, `slot`), with optional `repeat` count, `breakoutProfileId`, `groupSettings`, and `portSettings`. |
| **Port group** | L10 | A `PortGroup` on a `DeviceDefinition`: a contiguous grid of identical physical ports on the `front` or `rear` face with a `role`, `formFactor`, `count`, `rows`, `speedGbps`, `lanes`, `breakoutModes`, optional `heatSink`, `cableGender`, `opticalEngine`, and optional `passThrough` mirror definition. |
| **Port pool** | L12 | A named list or `{ ports, optic }` map under a device set group's `ports:` in a topology file, expanding brace patterns (such as `etp{1-32}`) into ordered device port names used by link specs and BOM estimation. |
| **Rack design** | L11 | A `RackDesign` (`dc-lab/rack-design@1`) combining a `RackTemplate` (`templateId`), short `abbr`, `placements[]`, in-rack `cables[]`, `crossRack[]` endpoints, and rack BOM picks (`bomItems`, `bomSiAdjustable`). |
| **Rack frame (Rack template)** | L11 | A `RackTemplate` (`dc-lab/rack@1`) catalog type defining an empty cabinet: `kind` (`network`, `server`, `mgx`, `orv3`, `orw`, `power`, `cdu`, `chiller`, `custom`), `units`, `unitSystem` (`RU`/`OU`), exterior dimensions, weight/load/power limits, and `sideElements[]`. |
| **Row** | L12 | A vertical (north-south) band of `tileCount` rack tiles inside a `Colo` (`Row`), with `tileWidthMm` (pitch), `tileDepthMm`, `powerBudgetKw`, and `frontFacing` (`east` or `west`). |
| **Row block** | L12 | A contiguous slice of north-south rows and lengthwise aisles inside a `Colo.sequence`, separated from adjacent row blocks by a `cross: true` aisle. |
| **Side element / Side slot** | L11 | A `SideElement` box attached to the `left` or `right` of a rack frame (such as a `PDU bay`, `Sidepod`, `Cable manager`, `Manifold`, or `Power busbar`), either external or `inside` the enclosure, containing 1-based `SideSlot` mounting ranges (`position`, `units`). |
| **Stamp** | L12 | A canonical repeating physical rack-group template (`PodStamp`) constructed by the Topology Compiler (`from-topo.ts`) from isomorphic pods of device set groups, packed into row templates with `row_position` (`center` or `ends`) and capacity-ratio infrastructure sidecars. |
| **Tile** | L12 | One 1-based floor position along a `Row` (`tileWidthMm` x `tileDepthMm`, default `600 mm` x `1200 mm`). Multi-tile racks occupy consecutive tiles (supporting `0.5`-tile widths such as `900 mm` racks). |
| **Topo trace** | L12 | A session-only `TopoTrace` computed in DC Layout `Tracing` mode by sweeping paths through in-rack cables, pass-through panels, and cross-rack cables between selected A and B rack ports. |
| **Topology** | L12 | A `Topology` (`dc-lab/topology@1`) stored in a project as `{ id, source }`, where `source` is the complete YAML DSL file containing `schema`, `name`, optional `dc`, `device_set_groups`, `topo`, optional physical write-back sections (`device_labels`, `mapping`), `view`, and `bom`. |
| **Tray** | L12 | An overhead `CableTray` (`data` or `power`) inside a `Colo`. An **aisle tray** runs along an aisle or cross aisle (`overId`, `offsetMm`). A **floating tray** (`floating: true`) spans east-west across rack tops from band `fromId` to `toId` at north edge `y`. |
