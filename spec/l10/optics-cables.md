# Optics & Cables

> Pluggable/pigtail optical transceivers, laser sources, and cable media definitions with connector mating and fiber mapping · Level: L10 · UI: `optics.*` (see [`spec/app/ui-map.md`](../app/ui-map.md))

## Concepts

- **Optic (`OpticDefinition`)** — An L10 item type for a pluggable module (`packaging: 'module'`, e.g. `800G OSFP 2xDR4+ RHS` or `ELSFP` external laser source) or a pigtail optic (`packaging: 'pigtail'`, permanently attached fiber legs ending in connectors). Direct-attach copper/active cables (`DAC`, `AEC`, `AOC`) are **cables**, never optics.
- **Cable media (`CableMedia`)** — An L10 item type describing a cable assembly by its `type` (`fiber-sm`, `fiber-mm`, `copper-dac`, `aec`, `aoc`, `power`, `other`), two ends (`ends.a`, `ends.b`, each a count of identical connectors), fiber `mapping` (`straight` or `shuffle`), optional `polarity` (`A`, `B`, `C`), and optional `maxLengthM`. Actual run lengths are per cable run in Rack Designer or DC Layout, not on the cable media.
- **Connector mating & gender (`connectors.ts`)** — Physically compatible connectors share a family (`MPO-8` / `MPO-12` / `MTP-8` / `MTP-12` → `MPO-12`; `MMC` / `MMC-16` → `MMC-16`; `LC` / `LC duplex` → `LC`), while IEC 60320 power connectors mate only with their counterpart (`C13`↔`C14`, `C19`↔`C20`, `C15`↔`C16`, and combo `C13/C19`↔`C14`/`C20`). Multi-fiber connectors (`MPO*`, `MTP*`, `MMC*`) carry pin gender (`M` = male/pinned, `F` = female/unpinned); transceiver module faces are pinned (`male`), so they take female cable ends.
- **Fiber map (`fiberMap`, `cableConnectorSpans`)** — Derives exact `(A connector, fiber) → (B connector, fiber)` paths, unused fibers on asymmetric cables, and connected `(A, B)` connector pairs used consistently by the Optics & Cables drawing, Rack Designer Cabling view, and Topo tracing.

Example (`dc-lab/optic@1` and `dc-lab/cable@1` items):

```yaml
# dc-lab/optic@1
id: osfp-800g-2xdr4
name: 800G OSFP 2xDR4+ RHS
packaging: module
formFactor: OSFP
heatSink: RHS
speedGbps: 800
reach: 2xDR4+
fiberConnector: 2x MPO-12
reachM: 2000
powerW: 16
```

```yaml
# dc-lab/cable@1
id: mmc16-2xmpo8-y-smf
name: MMC-16F to 2x MPO-8F SMF Y-cable (16F, Type B)
type: fiber-sm
ends:
  a: { count: 1, connector: MMC-16, fibers: 16, gender: female }
  b: { count: 2, connector: MPO-8, fibers: 8, gender: female }
fiberCount: 16
mapping: straight
polarity: B
color: '#facc15'
```

## Data model

Schema IDs: `dc-lab/optic@1` (project section `optics`) and `dc-lab/cable@1` (project section `cables`, in-memory `project.cableMedia`). See [`spec/project/schemas.md`](../project/schemas.md) and [`spec/project/builtin-catalog.md`](../project/builtin-catalog.md). Vendor SKUs (`vendor`, `model`, custom properties, and power overrides) live on child [`ItemVariant`](items.md) records.

### `OpticDefinition` (`dc-lab/optic@1`)

| field | type | required | default | meaning |
|---|---|---|---|---|
| `schema` | `'dc-lab/optic@1'` | no | `'dc-lab/optic@1'` | Schema identifier |
| `id` | `string` | yes | — | Unique lowercase kebab-case identifier |
| `name` | `string` | yes | `'New optic module'` / `'New pigtail optic'` | Display name |
| `packaging` | `'module' \| 'pigtail'` | yes | `'module'` | Pluggable module (connector on faceplate) or pigtail (permanently attached fiber legs) |
| `formFactor` | `string` | yes | `'OSFP'` | Host-side cage/port form factor (e.g. `'OSFP'`, `'QSFP-DD'`, `'QSFP28'`, `'ELSFP'`) |
| `heatSink` | `'IHS' \| 'RHS'` | no | `'RHS'` | Module heat sink; must match the host cage's `heatSink` |
| `speedGbps` | `number` | yes | `800` | Total module speed in Gbps (`0` for `ELSFP` laser sources) |
| `reach` | `string` | yes | `'DR8'` | Reach class (e.g. `'2xDR4+'`, `'FR4'`, `'SR8'`, `'ELS'`); never `'DAC'`, `'AEC'`, `'AOC'` |
| `fiberConnector` | `string` | yes | `'MPO-16'` | Connector a cable mates with (`'LC'`, `'2x MPO-12'`, `''` for `ELSFP`). Derived from `pigtail` when `packaging === 'pigtail'` |
| `pigtail` | `Pigtail` | no | `undefined` | Pigtail-only object: `{ count, connector, fiberType: 'fiber-sm' \| 'fiber-mm', lengthM, gender?: 'male' \| 'female' }` |
| `reachM` | `number` | yes | `500` | Maximum optical reach in metres (`0` = unrated / laser source) |
| `powerW` | `number` | yes | `15` | Typical/rated module power in watts (overridable per vendor item via `specs.typicalW`) |
| `weightKg` | `number` | no | `undefined` | Optional module weight in kilograms |

### `CableMedia` (`dc-lab/cable@1`)

| field | type | required | default | meaning |
|---|---|---|---|---|
| `schema` | `'dc-lab/cable@1'` | no | `'dc-lab/cable@1'` | Schema identifier |
| `id` | `string` | yes | — | Unique lowercase kebab-case identifier |
| `name` | `string` | yes | `'New cable'` | Display name |
| `type` | `CableType` | yes | `'fiber-sm'` | `'fiber-sm' \| 'fiber-mm' \| 'copper-dac' \| 'aec' \| 'aoc' \| 'power' \| 'other'` |
| `ends` | `{ a: CableEnd, b: CableEnd }` | yes | `1x LC (2F)` each | Physical A and B ends |
| `ends.{a,b}.count` | `number` | yes | `1` | Number of identical connectors on that end (`>= 1`) |
| `ends.{a,b}.connector` | `string` | yes | `'LC'` | Connector or module plug type (`'LC'`, `'MPO-8'`, `'MMC-16'`, `'OSFP'`, `'C13'`, …) |
| `ends.{a,b}.fibers` | `number` | no | `defaultFibers(connector)` | Fiber cables only: fibers used per connector (stripped on non-fiber cables) |
| `ends.{a,b}.gender` | `'male' \| 'female'` | no | `undefined` | Fiber multi-fiber connectors (`MPO*`, `MTP*`, `MMC*`) only (stripped otherwise) |
| `fiberCount` | `number` | no | `undefined` | Fiber cables only: total fibers in cable jacket (e.g. `160` for a 160F trunk) |
| `mapping` | `'straight' \| 'shuffle'` | yes | `'straight'` | Fiber routing; forced to `'straight'` on non-fiber cables |
| `polarity` | `'A' \| 'B' \| 'C'` | no | `undefined` | Fiber multi-fiber cables only: `A` straight, `B` reversed per connector, `C` adjacent pair flip |
| `maxLengthM` | `number` | no | `undefined` | Optional longest supported cable length in metres |
| `color` | `string` | yes | `'#60a5fa'` | Hex drawing color (must satisfy the no-alert-colors rule in built-in catalog) |
| `speedGbps` | `number` | no | `undefined` | Direct-attach (`copper-dac`, `aec`, `aoc`) only: total link speed (per-plug speed = `speedGbps / end.count`) |
| `powerWPerEnd` | `number` | no | `undefined` | Active direct-attach (`aec`, `aoc`) only: power draw per active plug (W); assembly power = `powerWPerEnd × (a.count + b.count)` |

## Rules

1. **Direct-attach cables are not optics** (`OpticInspector`, `moveDirectOptics`):
   - Entering a direct-attach reach (`DAC`, `AEC`, `AOC`) on an optic shows the error: `"DAC / AEC / AOC are cables, not optics — create a Cable instead."`.
   - On load, any legacy project optic with reach `DAC`, `AEC`, or `AOC` is migrated into `cableMedia` (retaining its `id`, speed, and active `powerWPerEnd`, and retargeting its `ItemVariant`s to `target: 'cable'`).
2. **Reach implies connector, leg count, and fiber type** (`connectorForReach`, `legsForReach`, `fiberTypeFor`, `withOpticReach`):
   - `DR8`, `SR8`, `VR8` → `MPO-16`; `DR4`, `PSM4`, `SR4`, `VR4` → `MPO-12` (mates with `MPO-8`); `DR`/`DR1`, `FR*`, `LR*`, `ER*`, `ZR`, `SR`, `LH` → `LC`. A leading `<n>x` prefix sets the leg count (`2xDR4+` → 2 legs).
   - `SR*`/`VR*` require `fiber-mm` (MMF); all other optical reaches require `fiber-sm` (SMF).
   - Editing `Reach` in `OpticInspector` auto-updates `fiberConnector` (and for pigtails, `count`, `connector`, `fiberType`, and `gender: 'female'` for multi-fiber connectors).
   - Contradicting the reach surfaces inline errors (`connectorMismatch`, `pigtailFiberMismatch`):
     - Wrong connector: `"<reach> uses <expected>, not <fiberConnector>."`
     - Wrong leg count: `"<reach> uses <n> leg(s) (<expected>), not <actual> (<fiberConnector>)."`
     - Wrong pigtail fiber: `"<reach> uses <Multimode (MMF)|Single-mode (SMF)> fiber, not <actual>."`
3. **ELSFP laser source reset** (`withOpticFormFactor`):
   - Switching a newly created pluggable module (`800G`, `DR8`, `MPO-16`, `500 m`) to `formFactor: 'ELSFP'` resets it to `speedGbps: 0`, `reach: 'ELS'`, `fiberConnector: ''`, `reachM: 0`.
4. **Heat sink matching** (`heatSinkOf`, `opticFitsCage`):
   - Unset `heatSink` defaults to `'RHS'`. A cage only accepts modules with identical `heatSink` (`IHS` and `RHS` never mix).
5. **Cable type normalization** (`normalizeCableForType`, `migrateCable`):
   - Changing a cable's `type` strips inapplicable fields: `powerWPerEnd` unless `aec`/`aoc`; `speedGbps` unless `copper-dac`/`aec`/`aoc`; `fiberCount`, `polarity`, `ends.*.fibers`, and `ends.*.gender` unless `fiber-sm`/`fiber-mm` (and forces `mapping: 'straight'`).
   - Non-multi-fiber connectors always strip `gender` on both cable ends and pigtails.
6. **Fiber mapping and connector pairing** (`fiberMap`, `cableConnectorSpans`, `cableConnectorPairs`):
   - Default fibers per connector when `fibers` is omitted (`defaultFibers`): `MPO/MTP-N` → `N`, `MMC` → `16`, `MPO`/`MTP` → `12`, `LC`/`LC duplex`/`MDC`/`SN`/`CS`/`SC`/`FC`/`ST` → `2`.
   - `straight`: maps `min(aTotal, bTotal)` fibers sequentially across connectors; excess fibers on the larger end are reported as `unusedA` / `unusedB`.
   - `shuffle` (fiber only): divides fibers into `group = min(floor(fa / b.count), floor(fb / a.count))` per `(A, B)` connector pair, mapping A connector `i` group `j` to B connector `j` group `i`.
   - Polarity applies to the B connector's fiber positions: `A` = identity, `B` = `n + 1 - pos`, `C` = odd/even pair swap.
   - Non-fiber cables draw 1:1 straight lines or even breakout splits (`conductorPairs`) and use proportional interval overlap (`cablePairs`) in cabling/tracing.
7. **Direct-attach per-plug speed** (`directAttachPlugGbps`, `directAttachEndFits`):
   - Each end's per-plug speed is `speedGbps / end.count` (e.g. a `400G` `1x QSFP-DD → 2x QSFP56` breakout DAC has `400G` on end A and `200G` on end B) and fits any cage that physically accepts `end.connector` (`moduleFits`) at matching port speed.
8. **Built-in items are read-only**:
   - Built-in optics and cables cannot be edited or deleted (`"Built-in items cannot be deleted"`); use Duplicate to create an editable project copy.

## UI

- `optics.left.header` — Title `"Optics & Cables"`, **+ New** menu (`NewOpticsMenu`: *Optic module*, *Pigtail optic*, *Cable*), Duplicate (`⧉`), and Delete (`✕`).
- `optics.left.filter` — Filter input matching name, id, keywords (`reach`, `packaging`, `fiberConnector` for optics; end connectors, `type`, `mapping` for cables), and child vendor items, plus Expand all / Collapse all buttons.
- `optics.left.tree` — Filterable tree starting **collapsed** (`defaultCollapsed`):
  - `Optic Module / <family> / <speed>` — Families ordered `OSFP`, `QSFP-DD`, `QSFP`, `SFP`, then others; speeds high to low (`>= 1000G` formatted as `T`); items sorted by `reachOrder` (`VR`, `SR`, `DR`, `FR`, `LR`, `ER`, `ZR`, `ELS`, then lane count with split variants before single-port). Badge shows `<formFactor>[ pigtail][ *]`.
  - Cable folders ordered `DAC`, `AEC`, `AOC`, `Power`, `Single-mode fiber (SMF)`, `Multimode fiber (MMF)`, `Other` → interface: direct-attach cables (`DAC`, `AEC`, `AOC`) use `opticFamily()` per end prefixed with `Nx` when `count > 1` (`<A>` or `<A><->B>`, e.g. `QSFP-DD<->2xQSFP`, `QSFP`, `SFP`) ordered by A-end family, then group by speed high to low (`Other` last); fiber, power, and other cables use gendered end connectors (`<A>` or `<A><->B>`), with fiber cables sorted fewest connectors first. Badge shows `*` only for project cables.
- `optics.left.rail` / `optics.right.rail` — Collapsible pane rails.
- `optics.canvas.toolbar` — Item name, `Export SVG`, zoom, maximize.
- `optics.canvas.viewport` — SVG schematic (`OpticDrawing` or `CableDrawing`), reflecting vendor item power/weight overrides when an item is selected (`withOpticSpecs` / `withCableSpecs`).
  - `OpticDrawing`: host edge connector, module body (`formFactor speed`, `reach`), and either pinned module face (`2x MPO-12M`) or curved pigtail legs with `ConnectorGlyph`s.
  - `CableDrawing`: A connectors on the left, B connectors on the right, curved lines per connected A–B pair (with fiber counts when non-uniform, or `"<n>F per A→B pair"` summary + unused fiber counts). Ends with `> 8` connectors elide the middle via `connectorSlots` (first 4, `⋮ <n> more`, last 3).
- `optics.right.tabs` — `Item type` | `Items (n)` tabs (`ItemTabs`); `Source:` line appears at top of each view (`devices.right.source` shared component).
- `optics.right.items` — Vendor SKU list (`ItemsSection`) or SKU editor (`ItemVariantEditor`: Vendor, Model / Vendor PN, `Power` override for optics and active cables `aec`/`aoc`, and Custom properties). See [`items.md`](items.md).
- `optics.right.optic-general` — `General` section: `Id` (disabled), `Name`, `Packaging` (`Pluggable module` / `Pigtail (fiber attached)`).
- `optics.right.optic-interface` — `Interface` section: `Form factor`, `Speed Gbps`, `Heat sink (must match the cage)`, `Reach` (with DAC/AEC/AOC error), `Max reach m`, `Fiber connector` (disabled when pigtail, with `connectorMismatch` error).
- `optics.right.optic-pigtail` — `Pigtail` section (pigtail optics only): `Fiber legs`, `Leg length m`, `End connector`, `Fiber` (`Single-mode` / `Multimode`, with `pigtailFiberMismatch` error), and conditional `End connector gender` (multi-fiber only).
- `optics.right.optic-power` — `Power & weight` section: `Power W`, `Weight kg`, followed by `Export optic JSON`.
- `optics.right.cable-general` — `General` section: `Id` (disabled), `Name`.
- `optics.right.cable-media` — `Media` section: `Type` (with description), `Cable fibers` (fiber only), `Color`, `Max length m`, and for direct-attach cables `Link speed Gbps` + `Power per end W` (`aec`/`aoc` only).
- `optics.right.cable-ends` — `A end` and `B end` sections (`CableEndFields`): `Connectors`, `Connector`, plus `Fibers used / connector` and conditional `Gender` (fiber multi-fiber only). Changing `Connector` clears `fibers` if it matched the old connector's default.
- `optics.right.cable-mapping` — `Mapping` section: `Fiber mapping` (`Straight` / `Shuffle`, fiber only), `Polarity` (multi-fiber only), live fiber connection / unused summary, and `Export cable JSON`.

## Decisions

- **DAC / AEC / AOC modeled as cables, not optics** — Eliminates pseudo-transceivers with fake fiber connectors, supports asymmetric breakout DACs (`400G → 2x 200G`), and lets active plug power (`powerWPerEnd`) flow cleanly into rack metrics and BOMs ([`#12`](https://github.com/r12f/dc-lab/pull/12), [`#21`](https://github.com/r12f/dc-lab/pull/21), [`#43`](https://github.com/r12f/dc-lab/pull/43)).
- **Reach-driven optic connector & pigtail derivation** — Auto-syncs `fiberConnector`, leg count, gender, and SMF/MMF fiber type from `reach` while flagging manual contradictions so catalog and project optics stay physically consistent ([`#38`](https://github.com/r12f/dc-lab/pull/38)).
- **Unified `fiberMap` / `cableConnectorSpans` topology** — Drives Optics & Cables drawings, Rack Designer Cabling view, and DC Layout Topo tracing from one cached connector-pair and fiber-slice model ([`#139`](https://github.com/r12f/dc-lab/pull/139), [`#190`](https://github.com/r12f/dc-lab/pull/190)).
- **Strip inapplicable cable fields on `Type` switch** — Prevents stale fiber counts, polarity, gender, or active wattage from leaking into passive or non-fiber cables ([`#43`](https://github.com/r12f/dc-lab/pull/43), [`#70`](https://github.com/r12f/dc-lab/pull/70)).
- **Sidebar collapsed by default with sticky open folders** — Keeps the large built-in optics and cable catalog navigable without collapsing folders when selecting items ([`#11`](https://github.com/r12f/dc-lab/pull/11)).

## Code & tests

- **Domain**: `src/domain/optics/{types,cable-types,connectors,connector-slots,fiber-map,grouping,factory}.ts`, `src/domain/ports/{form-factors,legs,optic-match}.ts`, `src/domain/project/migrate.ts`
- **Features & UI**: `src/features/optics/{optics-module,optic-inspector,cable-inspector,cable-end-fields,new-optics-menu,optic-drawing,cable-drawing,connector-glyph,export-json-button}.tsx`, `src/features/optics/{catalog-ref,use-optics-catalog}.ts`
- **Tests**: `src/domain/__tests__/{active-cable-bom-power,breakout-and-compat-dac,cable-drawing-lines,cable-model,cable-type-switch-and-passive-items,connector-gender,connector-slots,connectors,direct-attach,fiber-cable-names,heat-sink,optics-catalog,optics-grouping,optics-mapping-gender-and-connectors,reach-connector,trunk-catalog}.test.ts*`, `src/features/optics/__tests__/optics-sidebar.test.tsx`
