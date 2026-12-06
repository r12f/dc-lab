# Schemas

> Registry of every `dc-lab/*` schema identifier, file form, migration path, and validation rule · Level: project · UI: `shell.topbar.project`, `shell.topbar.conflict-dialog`, `topo.right.yaml`, `topo.right.problems` (see [`spec/app/ui-map.md`](../app/ui-map.md))

## Concepts

Every persisted DC Lab document declares a versioned `schema` string of the form `dc-lab/<kind>@<version>`. Schema IDs serve three purposes:

1. **Section routing and validation** inside a `dc-lab/project@2` folder: each manifest entry pairs a `schema` with a glob `path`, and every matched file is verified against that schema (or an explicitly accepted legacy schema for the section).
2. **Single-file dispatch** when opening a legacy project or standalone catalog export via `Open ▾` -> `Open file…` (`parseOpenedFile`).
3. **Automatic migration** on load: legacy schema versions (`dc-lab/design@1`, `dc-lab/layout@1`, `dc-lab/project@1`) and older field shapes are upgraded to the current in-memory model by `migrateProjectJson`, and saving always emits the canonical current schema.

Example multi-item catalog file (`devices/default.json`):

```json
{
  "schema": "dc-lab/device@1",
  "items": [
    {
      "id": "switch-64x800g-custom",
      "name": "64x800G OSFP Custom Switch",
      "category": "switch",
      "height": { "units": 2, "system": "RU" },
      "depthMm": 600,
      "weightKg": 14,
      "power": { "typicalW": 1600, "maxW": 2800 },
      "ports": [],
      "breakoutProfiles": [
        { "id": "default", "name": "Default", "groupDefaults": {}, "overrides": {} }
      ],
      "defaultProfileId": "default"
    }
  ]
}
```

Example per-design file (`racks/leaf-rack.json`, where `id` is the file stem `"leaf-rack"`):

```json
{
  "schema": "dc-lab/rack-design@1",
  "name": "Leaf Switch Rack",
  "abbr": "T0",
  "templateId": "network-48ru-600",
  "placements": [],
  "cables": []
}
```

## Data model

### Complete schema registry

All 12 schema identifiers recognized by the codebase (10 current, 2 legacy):

| Schema ID | Constant & source | Status | Folder section | `Project` list | Canonical file form | Spec |
|---|---|---|---|---|---|---|
| `dc-lab/project@2` | `PROJECT_FOLDER_SCHEMA` (`src/domain/project/types.ts`) | Current | Entry manifest | — | `main.dclab.json` (or `main.dclab.yaml`) | [project-folder.md](project-folder.md) |
| `dc-lab/project@1` | `PROJECT_SCHEMA` (`src/domain/project/types.ts`) | Legacy (single-file JSON) | — | whole `Project` | `*.dclab.json` | [project-folder.md](project-folder.md) |
| `dc-lab/device@1` | `DEVICE_SCHEMA` (`src/domain/device/types.ts`) | Current | `devices` | `devices` | Multi-item `{ schema, items }` | [../l10/devices.md](../l10/devices.md) |
| `dc-lab/optic@1` | `OPTIC_SCHEMA` (`src/domain/optics/types.ts`) | Current | `optics` | `optics` | Multi-item `{ schema, items }` | [../l10/optics-cables.md](../l10/optics-cables.md) |
| `dc-lab/cable@1` | `CABLE_SCHEMA` (`src/domain/optics/types.ts`) | Current | `cables` | `cableMedia` | Multi-item `{ schema, items }` | [../l10/optics-cables.md](../l10/optics-cables.md) |
| `dc-lab/rack@1` | `RACK_SCHEMA` (`src/domain/rack/types.ts`) | Current | `rack_frames` | `racks` | Multi-item `{ schema, items }` | [../l11/rack-frames.md](../l11/rack-frames.md) |
| `dc-lab/item@1` | `ITEM_SCHEMA` (`src/domain/items/types.ts`) | Current | `items` | `variants` | Multi-item `{ schema, items }` | [../l10/items.md](../l10/items.md) |
| `dc-lab/rack-design@1` | `DESIGN_SCHEMA` (`src/domain/design/types.ts`) | Current | `racks` | `rackDesigns` | Per-design `<id>.json` (no `id` field) | [../l11/rack-designer.md](../l11/rack-designer.md) |
| `dc-lab/design@1` | `LEGACY_DESIGN_SCHEMA` (`src/domain/design/types.ts`) | Legacy -> `dc-lab/rack-design@1` | `racks` | `rackDesigns` | Migrated on load to `dc-lab/rack-design@1` | [../l11/rack-designer.md](../l11/rack-designer.md) |
| `dc-lab/layout@2` | `LAYOUT_SCHEMA` (`src/domain/layout/types.ts`) | Current | `layouts` | `layouts` | Per-design `<id>.json` (no `id` field) | [../l12/dc-layout.md](../l12/dc-layout.md) |
| `dc-lab/layout@1` | `LEGACY_LAYOUT_SCHEMA` (`src/domain/layout/types.ts`) | Legacy -> `dc-lab/layout@2` | `layouts` | `layouts` | Migrated on load (single room wrapped into `colos: [colo-1]`) | [../l12/dc-layout.md](../l12/dc-layout.md) |
| `dc-lab/topology@1` | `TOPOLOGY_SCHEMA` (`src/domain/topo/source.ts`) | Current | `topologies` | `topologies` | Per-design `<id>.yaml` raw YAML DSL | [../l12/topology-dsl.md](../l12/topology-dsl.md) |

### Data file wrapper forms (`FolderFileForm`)

| Form | Sections using it | Structure on disk | Behavior on Save |
|---|---|---|---|
| `items` | `devices`, `optics`, `cables`, `rack_frames`, `items` | `{ schema: "<section schema>", items: [ { id, ... }, ... ] }` (no `schema` on entries) | Canonical output for all multi-item sections; defaults to `.json` and keeps existing `.json`/`.yaml`/`.yml` format. |
| `design` | `racks`, `layouts` | `{ schema: "<section schema>", ...fields }` (`id` omitted; equals file stem) | Canonical output for `racks` and `layouts`; defaults to `.json` and keeps existing `.json`/`.yaml`/`.yml` format. |
| `topology` | `topologies` | Raw topology YAML DSL starting with `schema: dc-lab/topology@1` (`id` = file stem) | Written byte-for-byte from `normalizeTopology(t).source`. |
| `single` | Legacy multi-item or legacy JSON/YAML-wrapped topology | Bare item `{ schema, id, ... }` (or `{ schema, id, source }`) | Rewritten as `{ schema, items }` for multi-item sections; migrated to `<dir>/<id>.yaml` and deleted for `topologies`. |
| `array` | Legacy multi-item or legacy multi-design files | `[ { schema, id, ... }, ... ]` or `{ schema, items: [...] }` in per-design sections | Rewritten as `{ schema, items }` for multi-item sections; split into `<dir>/<id>.json` (`racks`, `layouts`) or `<dir>/<id>.yaml` (`topologies`) files and deleted for per-design sections. |

### Standalone catalog JSON export envelope (`serializeCatalogItem`)

Exporting a single device, rack frame, optic, or cable from its inspector emits one JSON object carrying the item's canonical schema plus optional bundled fields:

| Field | Type | Required | Default | Meaning |
|---|---|---|---|---|
| `schema` | `'dc-lab/device@1' \| 'dc-lab/rack@1' \| 'dc-lab/optic@1' \| 'dc-lab/cable@1'` | yes | — | Catalog item schema ID. |
| `...itemFields` | object | yes | — | Item definition fields (devices omit runtime-derived `passThroughOf` twin groups). |
| `properties` | `Record<string, PropertyValue>` | no | — | Effective custom property values (cleaned against valid `propertyDefs` for the target). |
| `variants` | `Omit<ItemVariant, 'schema'>[]` | no | — | Child vendor items (and the Generic item only when it carries `specs`). |
| `propertyDefs` | `PropertyDef[]` | no | — | Subset of `project.propertyDefs` referenced by `properties` or `variants[].properties` for this target. |

## Rules

### Schema matching and error texts

1. **Manifest schema check**: `main.dclab.yaml` / `main.dclab.json` must declare `schema: dc-lab/project@2`. Otherwise (`schema-mismatch`): `<entryPath>: expected schema "dc-lab/project@2", got "<actual>"`.
2. **Section allow-list**: Each manifest section entry's `schema` must belong to `SECTION_ALLOWED_SCHEMAS[section]` (`racks` allows `dc-lab/rack-design@1` and `dc-lab/design@1`; `layouts` allows `dc-lab/layout@2` and `dc-lab/layout@1`; all other sections allow only their canonical schema). Otherwise (`schema-mismatch`): `<entryPath>: entry schema "<entrySchema>" does not match section "<section>"`.
3. **File and item schema check** (`itemMatchesEntrySchema`):
   - An entry with a legacy schema (e.g. `dc-lab/layout@1`) accepts only that exact schema.
   - An entry with the section's canonical schema accepts both the canonical schema and any allowed legacy schema for that section.
   - Mismatched file schema (`schema-mismatch`): `<filePath>: file schema "<actual>" does not match entry schema "<entrySchema>"`.
   - Mismatched item schema (`schema-mismatch`): `<filePath>: item schema "<actual>" does not match entry schema "<entrySchema>"`.
4. **Single-file open (`parseOpenedFile`)**:
   - Non-object JSON throws: `Not a JSON object`.
   - Unknown `schema` throws: `Unrecognised file schema "<actual>"`.
   - Recognized schemas: `dc-lab/project@1` (`kind: 'project'`) and all 10 item/design schemas (`kind: 'item'`, wrapping the item into an empty `Project`, extracting embedded `variants` and `propertyDefs`, and returning `openedEntity` to navigate and select it).
5. **Topology YAML schema validation**:
   - In a project folder (`loadProjectFolder`), a topology YAML file must declare `schema: dc-lab/topology@1`; omitting or mismatching it reports `schema-mismatch` and skips the file.
   - In the live Topo Builder editor (`parseVirtual`), `schema` is checked when present (`schema: expected "dc-lab/topology@1", got "<actual>"`), and `normalizeTopology` reconciles `view:` and preserves comments.

### On-load migrations (`src/domain/project/migrate.ts`)

6. **Schema upgrades**:
   - `dc-lab/design@1` -> `dc-lab/rack-design@1`.
   - `dc-lab/layout@1` -> `dc-lab/layout@2`: horizontal rows (`north`/`south`) rotate 90° to north-south (`west`/`east`); free-positioned rows/aisles/trays become `whitespace` + `sequence`; `feeds` merge into `facility.rowIds`; `aisleId` becomes `overId`; the single room wraps into `colos: [{ id: 'colo-1', name: 'C01', x: 0, y: 0, ... }]`.
   - Legacy topology headers `topology: X` -> `name: X` and `version: 1` -> `schema: dc-lab/topology@1`; legacy wrapper fields (`name`, `view`, `bom`) and pool-level `cable` entries migrate losslessly into the YAML `source`.
7. **Entity and catalog migrations**:
   - Form factor `QSFP-DD800` -> `QSFP-DD`.
   - Renamed built-in IDs: `switch-32x800g-qsfpdd800` -> `switch-32x800g-qsfpdd`, `network-48ru-800` -> `network-48ru-600`, `osfp-800g-2xdr4-2km` -> `osfp-800g-2xdr4`, `gpu-tray-1ru-lc` -> `gpu-tray-1ru-lc-4x1600g`.
   - Renamed reach classes: 100G `DR` -> `DR1`, `2xDR4-2` -> `2xDR4+`. Removed pigtail optics `osfp-800g-2xdr4-pigtail(-ihs)` -> `osfp-800g-2xdr4(-ihs)`.
   - Fixed-size fillers (`blanking-panel-1ru`, `reserved-4ru`, etc.) migrate to repeatable generic fillers (`blanking-panel`, `brush-panel`, `reserved`, `stiffener`) with `repeat` count.
   - Direct-attach "optics" (DAC/AEC/AOC) move to `cableMedia` and port settings rewrite `opticId` -> `reach` + `cableId`.
   - Item-type `vendor`, `model`, and `properties` fields strip into `<id>--generic` `ItemVariant`s; placement `variantId` and variant `isDefault` migrate into `RackDesign.bomItems`.
   - Device `resizable` -> `repeatable` (cleared on `sidepod-patch-panel`, `dc-pdu`, and `0U` devices); matching front/rear patch-panel groups merge into single `passThrough` groups; `gender` -> `cableGender` (multi-fiber only); every device gets a `"default"` breakout profile if missing.
   - Rack `footprintTiles` is dropped (now computed); `sidePods` counts and numeric `slots: n` migrate to explicit `sideElements[]` with `slots: SideSlot[]`; network designs using sidepods upgrade to `-sidepods` templates.
   - Cable `{ connector, breakout }` migrates to `{ ends: { a, b }, mapping }`; non-fiber cables drop `fiberCount`, `polarity`, `fibers`, and `gender`.
   - `hiddenBuiltins` always normalizes to `[]`.

### On-save transforms and YAML 1.2 rules

8. **Per-item save transforms** (`serializeFolderItem` / `serializeProject`):
   - `devices`: strips runtime-derived `passThroughOf` twin groups (`withoutPassThroughTwins`).
   - `topologies`: normalizes `view:` via `normalizeTopology`.
   - Catalog sections (`devices`, `optics`, `cables`, `rack_frames`): strips standalone export bundle keys (`variants`, `propertyDefs`, `properties`, `vendor`, `model`) so catalog files stay pure item-type definitions.
   - Multi-item entries strip per-item `schema`; per-design `racks`/`layouts` strip `id`.
9. **YAML 1.2 data reader and writer** (`src/domain/yaml/yaml.ts`):
   - Writer (`stringifyYamlData`): 2-space indentation, preserves insertion key order, formats short scalar collections and flat records in single-line flow syntax (`[...]` up to 120 chars, `{ ... }` up to 120 chars or 260 chars with flow sequences), uses `|` block literals for printable multi-line strings, and ends with a single `\n`.
   - Reader (`parseYamlData`): accepts JSON-compatible YAML 1.2 documents (block/flow mappings & sequences, quoted/plain/block scalars, `#` comments, single `---`/`...` markers). Throws `YamlDataError` (`line <n>: <message>`) on tabs for indentation, duplicate mapping keys, multiple YAML documents, unsupported indicators (`&`, `*`, `!`, `%`, `@`, `` ` ``), or malformed syntax.

## UI

| Canonical path | Behavior |
|---|---|
| `shell.topbar.project` | `Open` loads `dc-lab/project@2` folders and validates every manifest and section schema; `Save` writes canonical current schemas. |
| `shell.topbar.open-menu` | `Open file…` dispatches `dc-lab/project@1` and standalone item JSON exports by `schema` ID. |
| `shell.topbar.conflict-dialog` | Displays `schema-mismatch`, `invalid-yaml`, `invalid-json`, `invalid-manifest`, `unknown-section`, and `invalid-data-file` problems per file. |
| `topo.right.yaml`, `topo.right.problems` | Edits raw `dc-lab/topology@1` YAML source directly and reports `schema: expected "dc-lab/topology@1", got "..."` live. |

## Decisions

- **File-level `schema` + `items` wrapper** (PR #215): Moving `schema` from every entry in a catalog array to once at the top of the file removes repetitive boilerplate in project catalog files while keeping every data file self-describing.
- **Separate `racks` (`rack-design@1`) vs `rack_frames` (`rack@1`) sections** (PR #199, #215): Rack templates are L11 catalog items (multi-item), whereas rack designs are project artifacts (per-design `<id>.json`). Distinct section names and schema IDs keep both clear on disk.
- **Multi-colo `dc-lab/layout@2` with seamless `@1` upgrade** (PR #135): Wrapping legacy single-room `layout@1` files into `colos: [{ id: 'colo-1', name: 'C01', ... }]` preserves backward compatibility without maintaining two layout code paths.
- **Complete topology file in `source`** (PR #214): Moving `schema`, `name`, `view`, and `bom` directly into the topology YAML document eliminates the old JSON wrapper around YAML strings so a `.yaml` file in `topologies/` is edited and saved byte-for-byte.
- **Custom YAML 1.2 data parser/writer** (PR #211): A small in-repo YAML 1.2 codec avoids external runtime dependencies and produces deterministic single-line flow records suited to git diffs.

## Code & tests

**Source**
- `src/domain/project/types.ts` — `PROJECT_SCHEMA`, `PROJECT_FOLDER_SCHEMA`
- `src/domain/project/folder.ts` — `SECTION_SCHEMAS`, `SECTION_ALLOWED_SCHEMAS`, `serializeFolderItem`, `loadProjectFolder`
- `src/domain/project/serializer.ts` — `ITEM_SCHEMAS`, `parseOpenedFile`, `serializeProject`, `serializeCatalogItem`, `normalizeProject`
- `src/domain/project/migrate.ts` — `migrateProjectJson` and all entity/schema migrations
- `src/domain/device/types.ts` (`DEVICE_SCHEMA`), `src/domain/optics/types.ts` (`OPTIC_SCHEMA`, `CABLE_SCHEMA`), `src/domain/items/types.ts` (`ITEM_SCHEMA`), `src/domain/rack/types.ts` (`RACK_SCHEMA`), `src/domain/design/types.ts` (`DESIGN_SCHEMA`, `LEGACY_DESIGN_SCHEMA`), `src/domain/layout/types.ts` (`LAYOUT_SCHEMA`, `LEGACY_LAYOUT_SCHEMA`), `src/domain/topo/source.ts` (`TOPOLOGY_SCHEMA`)
- `src/domain/yaml/yaml.ts`, `src/domain/yaml/index.ts`

**Tests**
- `src/domain/__tests__/project-folder.test.ts`
- `src/domain/__tests__/migrate.test.ts`
- `src/domain/__tests__/yaml.test.ts`
- `src/domain/__tests__/topo-complete-source.test.tsx`
- `src/domain/__tests__/standalone-json-open-and-export.test.tsx`
- `src/domain/__tests__/examples.test.ts`
