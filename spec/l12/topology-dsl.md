# Topology DSL
> Complete YAML format (`dc-lab/topology@1`) for describing virtual cluster networks, hardware bindings, physical labels, and device mappings · Level: L12 · UI: `topo.right.*`, `topo.left-top.*`, `topo.left-bottom.*` (see [`spec/app/ui-map.md`](../app/ui-map.md))

## Concepts

A **topology file** describes a cluster network once as a standalone YAML file (`topologies/<id>.yaml` in a [`dc-lab/project@2`](../project/project-folder.md) folder). A user can write the virtual network first without any physical floor plan, inspect its slice diagram and estimated BOM, and later synthesize or write the physical mapping sections.

A topology file is organized into five parts in canonical top-level key order:

- **Header (`schema`, `name`)**: identifies the `dc-lab/topology@1` schema and the human-readable topology display name. The stable topology `id` is the file stem (lowercase kebab-case, unique across `project.topologies`).
- **DC floorplan spec (`dc`)**: optional data center identifier (`dc.id`, used by `{dc.id}` in `id_format`), colo grid dimensions (`colo_rows`, `colo_columns`), per-colo power limit (`colo_power_kw`), and per-colo row geometry and power budget (`row_blocks`, `rows_per_block`, `tiles_per_row`, `row_power_kw`).
- **Virtual topology (`device_set_groups`, `topo`)**: declares each logical device tier (`role`, `count`, `partitions`, `ports`, optional `id_format`, `device_type`, `rack_design`, `row_position`) and the link specs connecting port pools between groups (`mesh` or `round-robin`, optional `key`, `filters`, `map`, `cable`). Contains no physical rack locations.
- **Physical mapping (`device_labels`, `mapping`)**: derives physical labels from mounted rack-design devices (`location`, `u`, `mount`, `role`, `dc_code`, earlier labels) and maps labeled physical devices onto each virtual group with partition key assignments and member ordering. Optional `scope` is accepted as a top-level key but not currently read by the parser or compiler.
- **Tool-managed UI state (`view`, `bom`)**: stores diagram box offsets / collapsed state (`view`) and BOM procurement item picks (`bom`). Both sit at the end of the file, are omitted when empty, and are ignored by the compiler.

Minimal virtual topology example:

```yaml
schema: dc-lab/topology@1
name: Small 2-tier fabric

device_set_groups:
  server:
    role: server
    count: 16
    partitions:
      - { key: su, count: 2 }
    ports:
      nic: p{1-4}

  t0:
    role: tor
    count: 8
    partitions:
      - { key: su, count: 2 }
      - { key: plane, count: 4, per: su }
    ports:
      down: etp{1-8}

topo:
  - name: server-t0
    from: { group: server, key: "${su}", ports: nic }
    to:   { group: t0,     key: "${su}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
```

## Data model

- **Schema ID**: `dc-lab/topology@1` (`TOPOLOGY_SCHEMA` in `src/domain/topo/source.ts`).
- **Project representation**: `{ id: string, source: string }` (`Topology`). On disk in `dc-lab/project@2`, `source` is stored verbatim as `topologies/<id>.yaml`. See [`spec/project/schemas.md`](../project/schemas.md) and [`spec/project/project-folder.md`](../project/project-folder.md).
- **Legacy migration**: on project load (`migrateLegacyTopologyHeaderAndFields`), legacy `topology: <name>` becomes `name: <name>`, legacy `version: 1` becomes `schema: dc-lab/topology@1`, and legacy JSON wrapper fields (`name`, `view`, `bom`) merge losslessly into `source`. Neither `topology` nor `version` is a valid top-level key in new files.

### Top-level keys (`TOP_KEYS`)

Keys are written in this canonical order:

| field | type | required | default | meaning |
|---|---|---|---|---|
| `schema` | `'dc-lab/topology@1'` | yes (for folder load; checked when present in editor) | `'dc-lab/topology@1'` | Schema identifier for topology files |
| `name` | `string` | no | `''` (sidebar falls back to `id`) | Human-readable display name; scalar coerced to string |
| `dc` | `DcSpec` map | no | `undefined` | Optional DC identifier, colo grid, and per-colo floorplan parameters |
| `scope` | map | no | `undefined` | Reserved top-level key; accepted by `TOP_KEYS` without error, ignored by current parser and compiler |
| `device_set_groups` | `Record<string, GroupSpec>` | yes | — | Map of device set groups keyed by group name |
| `topo` | `LinkSpec[]` | no | `[]` | Ordered list of virtual link specifications |
| `device_labels` | `DeviceLabel[]` | no | `undefined` | Ordered list of physical device label definitions (written by Generate Layout) |
| `mapping` | `GroupMapping[]` | no | `undefined` | List of physical-to-virtual group mappings (written by Generate Layout) |
| `view` | `DiagramView` map | no | omitted when empty | Tool-managed diagram layout overrides (`offsets`, `collapsed`); ignored by compiler |
| `bom` | `TopoBomSettings` map | no | omitted when all picks are Generic | Tool-managed BOM procurement item picks (`items`); ignored by compiler |

### `dc` (`DC_KEYS`)

Every colo in the DC shares the same room size and row geometry (`row_blocks`, `rows_per_block`, `tiles_per_row`, `row_power_kw` describe **one** colo). Key order: `id`, `colo_rows`, `colo_columns`, `colo_power_kw`, `row_blocks`, `rows_per_block`, `tiles_per_row`, `row_power_kw`.

| field | type | required | default | meaning |
|---|---|---|---|---|
| `id` | `string` | no | topology `id` | Data center identifier used by `{dc.id}` in `id_format` and `dc_code` in physical mapping evaluation |
| `colo_rows` | integer `>= 1` | no (paired with `colo_columns`) | `1` (when both omitted) | North-to-south rows of colos in the fixed DC grid |
| `colo_columns` | integer `>= 1` | no (paired with `colo_rows`) | `1` (when both omitted) | West-to-east columns of colos in the fixed DC grid |
| `colo_power_kw` | number `> 0` | no | `undefined` (no colo power cap) | IT typical-power limit per colo in kW |
| `row_blocks` | integer `>= 1` | no | auto-derived in Generate Layout | Row blocks per colo |
| `rows_per_block` | integer `>= 1` | no | auto-derived in Generate Layout | Rows per row block in one colo |
| `tiles_per_row` | integer `>= 1` | no | auto-derived in Generate Layout | Rack tiles per row in one colo |
| `row_power_kw` | number `> 0` | no | auto-derived in Generate Layout | Typical-power budget per row in kW |

Legacy key `dc.colos` is explicitly rejected (`dc.colos was replaced by colo_rows × colo_columns`).

### `device_set_groups.<group>` (`GROUP_KEYS`)

Each entry under `device_set_groups` is keyed by its group name (UI accepts `/^[A-Za-z_][\w-]*$/` when creating or renaming). Key order: `role`, `count`, `id_format`, `partitions`, `device_type`, `rack_design`, `row_position`, `ports`.

| field | type | required | default | meaning |
|---|---|---|---|---|
| `role` | `string` | yes | — | Logical role of every member (e.g. `server`, `tor`, `leaf`, `spine`, `patch`) |
| `count` | integer `>= 1` | yes | — | Total number of logical devices in the group |
| `id_format` | `string` | no | `'{group.id}-{device.index}'` | Device ID template expanded per member (see `id_format` variables below) |
| `partitions` | `PartitionSpec[]` | no | `[]` | Partition forest over the group's `1..count` member order |
| `device_type` | `string` | no | `undefined` | Catalog [`DeviceDefinition.id`](../l10/devices.md) for all members (must be a topology-eligible IT, network, patch, or console device; excludes PDUs, power shelves, cooling, facility, and fillers) |
| `rack_design` | `string` | no | auto-matched in Generate Layout | Project [`RackDesign.id`](../l11/rack-designer.md) binding the group to a physical IT rack design; multiple groups may share one multi-tier rack design |
| `row_position` | `'center' \| 'ends'` | no | `'center'` | Intra-row placement preference in Generate Layout (`center` keeps higher-tier racks in the middle of the row; `ends` splits racks symmetrically to row ends) |
| `ports` | `Record<string, PoolSpec>` | no | `{}` | Named port pools in port-allocation order |

### `partitions[]` (`PARTITION_KEYS`)

A group's `partitions` list defines a forest of partitions over member order `1..group.count`. Key order: `key`, `count`, `sizes`, `per`.

| field | type | required | default | meaning |
|---|---|---|---|---|
| `key` | `string` | yes | — | Unique partition key name within the group (cannot be empty or duplicate) |
| `count` | integer `>= 1` | one of `count` or `sizes` | — | Splits the group (or each set of `per`) into `count` equal consecutive sets labeled `"1"` .. `"<count>"` |
| `sizes` | `Record<string, number>` | one of `count` or `sizes` | — | Map of value or range/comma key (`"1-511": 252`, `"1-3,7": 54`, `east: 54`) to positive integer (`>= 1`) device count, in key order |
| `per` | `string` | no | `undefined` (flat whole-group split) | Single parent partition key declared earlier in the same group's `partitions` list. Legacy one-item list `[su]` is read as scalar `su` and rewritten to scalar form on UI edits; two-or-more-item lists are invalid |

Partition semantics:

- Without `per`, a partition splits `1..group.count` into consecutive sets whose sizes sum to `group.count`. Multiple root partitions without `per` are independent flat splits of the same `1..group.count` order (for example, `count: 129024` with `su: 512` of 252 and `rack: 7168` of 18 puts racks 1–14 inside `su 1`).
- With `per: P`, a partition splits each set of `P` into `count` equal subsets (or `sizes` subsets summing to every set size of `P`), inheriting scope along the full ancestor chain (`rack per pod`, `pod per region` means each `(region, pod)` holds `rack` sets).
- Every partition defines two per-device values: `<key>` (the set's string value) and `<key>.index` (the device's 1-based position inside that set, scoped by ancestors when `per` is set).
- In `sizes`, comma-separated tokens support numeric ranges `lo-hi` (`lo <= hi`); leading zeros on `lo` preserve pad width (`"01-03"` expands to `"01"`, `"02"`, `"03"`). Maximum expanded key count across one `sizes` map is `1,000,000`.

### `ports.<pool>` (`POOL_KEYS`) and port pool notation

Each entry under `ports:` is either a direct port specification (`string` or nested `string[]`) or a map with `POOL_KEYS` (`ports`, `optic`):

| field | type | required | default | meaning |
|---|---|---|---|---|
| `ports` | `string \| (string \| string[])[]` | yes (in map form) | — | Port pattern(s) expanded left-to-right into ordered port names; a top-level list of `> 1` entries records per-slot counts (`poolSlots`, e.g. one sub-list per peer rack slot) |
| `optic` | `string` | no | `undefined` | Catalog [`OpticDefinition.id`](../l10/optics-cables.md) transceiver fitted in this pool's cages (laser source modules such as ELSFP are rejected) |

Brace expansion (`expandPorts`):

- Each `{...}` expands left to right (leftmost brace is outermost), splitting on `,`.
- Numeric range `a-b` (`a <= b`) expands inclusively; leading zero on `a` preserves zero-padding (`p{01-03}` produces `p01`, `p02`, `p03`).
- Single-character range `a-c` expands inclusively by character code (`etp{1-2}{a-c}` produces `etp1a`, `etp1b`, `etp1c`, `etp2a`, `etp2b`, `etp2c`).
- Comma alternatives expand in written order (`Ethernet5/{1,7}/1` produces `Ethernet5/1/1`, `Ethernet5/7/1`).
- Nested lists concatenate their expanded entries in order (`[etp{1-4}{a,c}, etp5a]`). Reversed numeric or character ranges expand to an empty list.

Device port mapping (`matchPoolPort`, `portNumber`, and `cageOf`):

- On a group with `device_type`, a pool port name is matched against the device's port group `id`s first, in two forms:
  - **Delimited**: `<group><sep><n>[<lane>]` where `<sep>` is `/`, `.`, `_`, or `-` (`qsfp28/{1-16}`, `fc2/{1-8}`, `rc1/{1-8}`).
  - **Undelimited**: `<group><n>[<lane>]`, including port group `id`s that end in a digit (`be1` targets `be/1`, `osfp32` targets `osfp/32`, `qsfp28{1-16}` targets `qsfp28/1`–`qsfp28/16`, `fc2{1-8}` targets `fc2/1`–`fc2/8`).
- If an undelimited name matches more than one port group on `device_type` with positive port numbers (for example `fc121` on a custom device defining both `fc1` and `fc12`), Topo Builder reports an ambiguity problem instead of guessing; use `/` (`fc1/21` or `fc12/1`) to disambiguate.
- Any name that does not match a port group parses via `portNumber` (`/^(.*?)(\d+)([a-z])?$/`: `prefix`, 1-based integer port number `n`, optional lowercase lane letter `a..z`, index `0..25`) and indexes the device's `data` port groups sequentially in `device.ports` order (`etp12` targets the 12th data port).
- Lane letter `a`, `b`, … addresses breakout sub-ports on a split cage (`8x100G` provides `a..h`), or connector sub-ports `1..connectorsPerPort` on a passive multi-connector port (plain name without a letter also addresses connector `1`).

### `id_format` variables

`id_format` uses `{name}` or `{name:width}` placeholders (`width` is an integer in `1..256` that left-pads the resolved string with `'0'`). Default when omitted or blank: `"{group.id}-{device.index}"`.

| variable | meaning | example |
|---|---|---|
| `{dc.id}` | `dc.id` when non-blank, otherwise the topology `id` | `dc1` |
| `{topology.id}` | Topology `id` | `rail-32plane-512su-8x100g` |
| `{group.id}` | Group name in `device_set_groups` | `server` |
| `{group.role}` | Group `role` | `server` |
| `{device.index}` | 1-based device ordinal in the group (`1..count`) | `1` .. `131072` |
| `{set.index}` | 1-based leaf partition set index across the group | `1` .. `512` |
| `{set.device.index}` | 1-based device ordinal within its leaf partition set | `1` .. `256` |
| `{<key>}` | Member's value for partition `<key>` | `1` .. `512` |
| `{<key>.index}` | Member's 1-based ordinal inside its `<key>` set | `1` .. `256` |

### `topo[]` (`LINK_KEYS`, `END_KEYS`)

Each entry in `topo:` defines one link pattern between two groups (or within one group). Key order: `name`, `from`, `to`, `pattern`, `map`, `cable`.

| field | type | required | default | meaning |
|---|---|---|---|---|
| `name` | `string` | no | `'link <index + 1>'` | Unique link spec name (explicit blank string is an error) |
| `from` | `EndSpec` map | yes | — | Source endpoint (`group`, `key?`, `ports`, `filters?`) |
| `to` | `EndSpec` map | yes | — | Destination endpoint (`group`, `key?`, `ports`, `filters?`) |
| `pattern` | `{ type, per_pair? }` | yes | `{ per_pair: 1 }` | Connection pattern between paired instances (`type`: `'mesh'` or `'round-robin'`; `per_pair`: integer `>= 1`, default `1`) |
| `map` | `{ from: string \| string[], to: string }[]` | no | `[]` (equal-key pairing) | Explicit instance-key mapping; requires both `from.key` and `to.key` and string values (`"1"`, not `1`) |
| `cable` | `string` | no | `undefined` | Catalog [`CableMedia.id`](../l10/optics-cables.md) joining both ends (must be a data cable) |

Endpoint map (`from` / `to`, `END_KEYS` order: `group`, `key`, `ports`, `filters`):

| field | type | required | default | meaning |
|---|---|---|---|---|
| `group` | `string` | yes | — | Name of a group defined in `device_set_groups` |
| `key` | `string` | no | `undefined` (whole group is one instance) | String template with one or more `${<partition>}` or `${<partition>.index}` tokens (e.g. `"${su}"`, `"${su}.${plane}"`) |
| `ports` | `string` | yes | — | Name of a port pool defined on `group` |
| `filters` | `Record<string, string>` | no | `{}` | Map of `<partition>` or `<partition>.index` to comma-separated exact values or numeric ranges (`"2"`, `"1-15"`, `"1-3,7"`); all filter entries must match |

### `device_labels[]` and `mapping[]` (Physical sections)

These sections are optional in hand-authored topologies and written automatically by **Generate Layout** (see [`spec/l12/topology-compiler.md`](./topology-compiler.md)). They are evaluated against mounted physical rack-design devices by `evaluatePhysicalTopoMapping` in `src/domain/layout/from-topo.ts`.

`device_labels[]` (evaluated in list order so later labels can reference earlier labels):

| field | type | required | default | meaning |
|---|---|---|---|---|
| `name` | `string` | yes | — | Label name |
| `values` | `{ value: string, match: Clause \| Clause[] }[]` | yes | — | First matching entry sets the device's label value; no match leaves the label unset |
| `values[].value` | `string` | yes | — | Literal string or `${name}` template resolved from pattern captures, device fields, or earlier labels |
| `values[].match` | `Record<string, string \| string[]>` or list of clauses | yes | — | All fields inside one clause must match; a list of clauses or a list of patterns on one field matches if any entry matches |

Matchable physical device fields: `role` (device category), `location` (rack assignment `label`), `u` (1-based unit number as string), `mount` (`front`, `rear`, or `<elementId>/<slot>`), `dc_code` (`dc.id` or topology `id`), and any previously evaluated label name.

Match pattern grammar (`compileSpecPattern` in `src/domain/layout/from-topo.ts`):

| form | matches |
|---|---|
| `*` / `?` | Any sequence of characters / any single character |
| `{lo-hi}` | Integer from `lo` to `hi` inclusive; leading zero on `lo` enforces exact digit width (`{001-092}`) |
| `{x:N}` | Exactly `N` digits, captured as `x` |
| `{x:AA}` | Exactly 2 uppercase ASCII letters (`[A-Z]{2}`), captured as `x` |
| `{x:#}` | Unpadded non-negative integer (`[1-9]\d*\|0`), captured as `x` |
| `{x:A\|B}` | One of the `\|`-separated literal alternatives, captured as `x` |
| `{x}` | Alphanumeric token (`[A-Za-z0-9]+`), captured as `x` |

`mapping[]` (one entry per mapped group):

| field | type | required | default | meaning |
|---|---|---|---|---|
| `group` | `string` | yes | — | Target group name in `device_set_groups` |
| `members` | `{ select: Record<string, string>, set_keys?: Record<string, string> }[]` | yes | — | Ordered selection batches; a device is claimed at most once per group |
| `members[].select` | `Record<string, string>` | yes | — | Label-to-pattern map (`"*"` requires the label to exist); devices are also filtered by `group.device_type` when set, else by `group.role` category match |
| `members[].set_keys` | `Record<string, string>` | when group has partitions | `undefined` | Partition key assignments using literals, `${label.<X>}`, or `${set.<K>.index}` (1-based position within the member's `K` set in member order) |
| `order` | `{ by: string, dir?: string }[]` | no | `[{ by: 'location' }, { by: 'u', dir: 'desc' }]` | Sort keys defining member order (`by`: `location`, `u`, `<label>`, or `<label>.entry`; `dir`: `'asc'` default, `'desc'`, or `'${label.<X>}'`) |

### `view` and `bom` (Tool-managed sections)

Written losslessly at the end of `source` (`view:` before `bom:`) by `setTopologyView` and `setTopologyBom` in `src/domain/topo/source.ts`. Both are omitted when empty and ignored by the compiler.

| field | type | required | default | meaning |
|---|---|---|---|---|
| `view.offsets` | `Record<string, { dx: number, dy: number }>` | no | omitted | Per-group SVG coordinate offset from its auto-laid-out position; zero `{ dx: 0, dy: 0 }` offsets and unknown groups are pruned |
| `view.collapsed` | `string[]` | no | omitted | Deduplicated list of collapsed group names; unknown groups are pruned |
| `bom.items` | `Record<string, string>` | no | omitted | Procurement SKU picks (`ItemVariant.id`) keyed by `<itemTypeId>` (devices, optics, legacy cable fallback) or `link:<linkName>` (`link:<linkName>#<n>` for duplicate link names) |

### Complete worked example

The shipped example (`examples/rail-32plane-512su-8x100g/topologies/rail-32plane-512su-8x100g.yaml`) models a 131,072-server, 512-SU, 32-plane 8x100G rail-optimized fabric (8,388,608 logical links) and compiles with zero problems against the shipped example project:

```yaml
schema: dc-lab/topology@1
name: rail-32plane-512su-8x100g
dc:
  id: dc1

device_set_groups:
  server:
    role: server
    count: 131072
    device_type: gpu-tray-1ru-lc-4x800g
    id_format: "{dc.id}-su{su:3}-srv{set.device.index:3}"
    partitions:
      - { key: su, count: 512 }
    ports:
      nic: { ports: "be{1-4}{a-h}", optic: osfp-800g-2xdr4 }

  t0:
    role: tor
    count: 16384
    device_type: switch-64x800g-osfp
    id_format: "{dc.id}-su{su:3}-pl{plane:2}-t0"
    partitions:
      - { key: su, count: 512 }
      - { key: plane, count: 32, per: su }
    ports:
      down: { ports: "osfp{1-32}{a-h}", optic: osfp-800g-2xdr4-ihs }
      up:   { ports: "osfp{33-64}{a-h}", optic: osfp-800g-2xdr4-ihs }

  t1:
    role: leaf
    count: 8192
    device_type: switch-64x800g-osfp
    id_format: "{dc.id}-pl{plane:2}-t1-{set.device.index:3}"
    partitions:
      - { key: plane, count: 32 }
    ports:
      down: { ports: "osfp{1-64}{a-h}", optic: osfp-800g-2xdr4-ihs }

topo:
  - name: server-t0
    from: { group: server, key: "${su}", ports: nic }
    to:   { group: t0, key: "${su}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo8-4x4-shuffle-smf

  - name: t0-t1
    from: { group: t0, key: "${plane}", ports: up }
    to:   { group: t1, key: "${plane}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo8-4x4-shuffle-smf
```

## Rules

Problems shown in `topo.right.problems` are the concatenation of `parseVirtual` (`src/domain/topo/virtual.ts`, `partitions.ts`, `yaml.ts`), `deviceIdProblems` (`src/domain/topo/devices.ts`), and `hardwareProblems` (`src/domain/topo/hardware.ts`). Every validation rule and its exact message text is listed below.

### YAML reader subset (`src/domain/topo/yaml.ts`)

1. **Supported syntax**: block maps, block lists, flow `{}` and `[]` (which may span multiple lines), single- and double-quoted strings, plain scalars (`null`/`~`, `true`/`false`, numbers, strings), `#` comments, and `---` / `...` document markers. Anchors, aliases, tags, multi-documents, and block scalars (`|`, `>`) are not supported.
2. **YAML syntax errors** (`YamlError`, prefixed with `line <n>: `):
   - `line <n>: tabs are not allowed for indentation`
   - `line <n>: unbalanced brackets`
   - `line <n>: unterminated string`
   - `line <n>: bad key`
   - `line <n>: expected ':' after "<k>"`
   - `line <n>: expected ',' or '}'`
   - `line <n>: expected ',' or ']'`
   - `line <n>: unexpected "<slice>"`
   - `line <n>: expected "key: value", got "<text>"`
   - `line <n>: duplicate key "<k>"`
   - `line <n>: bad indentation`

### Top-level, header, and `dc` rules (`src/domain/topo/virtual.ts`)

3. **Document shape and unknown keys**:
   - Non-map document: `The file must be a map (schema, name, device_set_groups, topo, ...).`
   - Unknown key in any checked map (`file`, `dc`, `group <name>`, `group <name>: partition <key>`, `group <name>: pool <pool>`, `<link>`): `<where> takes <allowed keys>, not <extra keys>`
4. **Header checks**:
   - `schema` present and not `'dc-lab/topology@1'`: `schema: expected "dc-lab/topology@1", got "<got>"`
   - `name` is a map or list: `name: must be a string`
5. **`dc` checks**:
   - Non-map `dc`: `dc: must be a map`
   - Legacy `dc.colos`: `dc.colos was replaced by colo_rows × colo_columns`
   - Invalid integer (`colo_rows`, `colo_columns`, `row_blocks`, `rows_per_block`, `tiles_per_row`): `dc.<key>: must be a positive integer (>= 1)`
   - Invalid number (`colo_power_kw`, `row_power_kw`): `dc.<key>: must be a positive number (> 0)`
   - Only one of `colo_rows` / `colo_columns` set: `dc.colo_rows and dc.colo_columns go together`

### Group, partition, and port pool rules (`virtual.ts`, `partitions.ts`)

6. **`device_set_groups` and group fields**:
   - Missing or non-map `device_set_groups`: `device_set_groups: missing or not a map`
   - Non-map group entry: `group <name>: not a map`
   - Missing `count`: `group <name>: count missing`
   - Invalid `count`: `group <name>: count must be a positive integer (>= 1)`
   - Missing `role`: `group <name>: role missing`
   - Non-list `partitions`: `group <name>: partitions must be a list`
   - Empty or null `rack_design`: `group <name>: rack_design must not be empty`
   - Non-string `rack_design`: `group <name>: rack_design must be a string`
   - Invalid `row_position`: `group <name>: row_position must be "center" or "ends"`
   - Map-form pool missing `ports`: `group <name>: pool <pool> has no ports`
7. **Partition syntax, `per`, `count`, and `sizes`**:
   - Missing or empty `key`: `group <name>: partition needs a key`
   - Duplicate `key`: `group <name>: duplicate partition key "<key>"`
   - `per` list with `>= 2` items: `group <name>: partition <key>: per takes one parent key; nest partitions as a chain instead`
   - `per` empty list or invalid item: `group <name>: partition <key>: per must name a parent partition key`
   - `per` map object: `group <name>: partition <key>: per must be a parent partition key`
   - `per` blank string: `group <name>: partition <key>: per must not be empty`
   - `per` unknown key: `group <name>: partition <key>: per "<per>" is not a partition key of <name>`
   - `per` cycle (self or ancestor cycle): `group <name>: partition <key>: per "<per>" forms a cycle`
   - `per` forward reference: `group <name>: partition <key>: per "<per>" must name a partition written above it`
   - Both `count` and `sizes` set: `group <name>: partition <key>: give count or sizes, not both`
   - Neither `count` nor `sizes` set: `group <name>: partition <key> needs a count (or sizes)`
   - Non-positive integer `count`: `group <name>: partition <key> count must be a positive integer (>= 1)`
   - `sizes` is a list: `group <name>: partition <key>: sizes must be a map, not a list`
   - `sizes` is a non-map scalar: `group <name>: partition <key>: sizes must be a map`
   - Empty `sizes` map: `group <name>: partition <key>: sizes must not be empty`
   - Invalid `sizes` count: `group <name>: partition <key>: sizes "<rawKey>" must be a positive integer (>= 1)`
   - Empty `sizes` key: `group <name>: partition <key>: sizes has an empty key`
   - Empty comma token in `sizes` key: `group <name>: partition <key>: sizes key "<rawKey>" has an empty entry`
   - Unsafe integer in `sizes` range: `group <name>: partition <key>: sizes range "<tok>" is out of range`
   - Reversed `sizes` range: `group <name>: partition <key>: sizes range "<tok>" is reversed`
   - Too many expanded keys (`> 1,000,000`): `group <name>: partition <key>: sizes range "<tok>" exceeds 1,000,000 values`
   - Half-open range (`1-` or `-5`): `group <name>: partition <key>: sizes range "<tok>" is malformed`
   - Duplicate value inside one `sizes` key: `group <name>: partition <key>: sizes key "<rawKey>" repeats value "<val>"`
   - Overlapping value across two `sizes` keys: `group <name>: partition <key>: sizes value "<val>" overlaps across "<prevOrigin>" and "<rawKey>"`
   - Root `sizes` sum mismatch: `group <name>: partition <key> sizes add up to <sum>, count is <groupCount>`
   - Chained `sizes` sum mismatch: `group <name>: partition <key> sizes add up to <sum>, each <per> set has <mismatch> devices`
   - Non-divisible `count`: `group <name>: partition <key>: <badSize> devices[ per <per> set] do not split into <count> equal sets (give sizes)`

### `id_format` rules (`src/domain/topo/devices.ts`)

8. **Template syntax and uniqueness**:
   - Unmatched `}`: `group <name>: id_format "<fmt>" has unmatched "}"`
   - Unclosed `{`: `group <name>: id_format "<fmt>" has unclosed "{"`
   - Empty `{}`: `group <name>: id_format "<fmt>" has empty "{}" placeholder`
   - Malformed placeholder: `group <name>: id_format "<fmt>" has malformed placeholder "<raw>"`
   - Invalid `:width` (not an integer in `1..256`): `group <name>: id_format "<fmt>" has invalid :width specifier ":<spec>" in "<raw>" (expected a positive integer)`
   - Unknown variable: `group <name>: id_format "<fmt>" uses unknown variable "{<var>}"`
   - Duplicate ID inside one group: `group <name>: duplicate device id "<id>"[ (and <n> more)]`
   - Duplicate ID across groups: `duplicate device id "<id>" across groups <g1>, <g2>[ (and <n> more)]`

### `topo` link rules (`src/domain/topo/virtual.ts`)

9. **Link structure, endpoints, pattern, `map`, and pool capacity**:
   - Non-list `topo`: `topo: must be a list`
   - Explicit blank `name`: `link <n>: name must not be empty`
   - Duplicate effective link name: `topo: duplicate link name "<name>"`
   - Missing `from` or `to`: `<link>: <side> missing`
   - Undefined endpoint group: `<link>: <side> group "<group>" is not defined`
   - Undefined endpoint port pool: `<link>: <side> group <group> has no port pool "<ports>"`
   - Endpoint `key` without `${...}`: `<link>: <side> key "<key>" has no ${variable}`
   - Endpoint `key` using unknown partition: `<link>: <side> key uses ${<var>}, not a partition key of <group>`
   - Endpoint `filters` using unknown partition: `<link>: <side> filter <k>: <base> is not a partition key of <group>`
   - Invalid `pattern.type`: `<link>: pattern type must be mesh or round-robin`
   - Invalid `pattern.per_pair`: `<link>: pattern per_pair must be a positive integer (>= 1)`
   - Non-list `map`: `<link>: map must be a list`
   - Non-map `map[]` entry: `<link>: map entries must be maps ({ from, to })`
   - Non-string `map` value: `<link>: map values must be strings ("1", not 1)`
   - `map` missing endpoint keys: `<link>: map requires from.key and to.key` (or suffixed with `(from.key is not set)` / `(to.key is not set)`)
   - Unmatched keyed-link instances (both `from.key` and `to.key` set, no `map`, excluding devices deliberately filtered out by `filters`): `<link>: <group> has no matching <peerGroup> instance for <keyLabel> <values>` (where `<keyLabel>` is `<var>` for a single `${<var>}` template or `key "<template>"` otherwise, listing up to 4 values verbatim or `<v1>, <v2>, <v3>, …, <last> (<N> values)` when more than 4)
   - Single-link pool overflow: `<link>: each <group> device needs <ports> ports, pool <pool> has <have>`
   - Cumulative multi-link pool overflow: `group <group>: pool <pool> needs <need> ports per device across <link1>, <link2>, pool <pool> has <have>`

### Hardware, breakout profile, optic, cable, and `rack_design` rules (`src/domain/topo/hardware.ts`)

10. **Device type and pool port numbering**:
    - Unknown `device_type`: `group <name>: device type "<id>" is not in the Devices module`
    - Disallowed category (power, cooling, facility, filler): `group <name>: device type "<devName>" (<id>) is <Category> hardware, not a topology device`
    - Pool port without number: `group <name>: pool <pool> port <port> has no port number`
    - Ambiguous pool port across port groups: `group <name>: pool <pool> port <port> is ambiguous (matches <ref1> or <ref2>; use "/" such as <ref1>)`
    - Pool port out of device range: `group <name>: pool <pool> names <port>, <devName> has no such port (<n> data ports)`
11. **Pool optics and breakout profile matching**:
    - Unknown pool optic: `group <name>: pool <pool> optic "<id>" is not in Optics & Cables`
    - Laser source in data pool: `group <name>: pool <pool>: <opticName> is a laser source module, not a transceiver`
    - Pigtail fiber mismatch: `group <name>: pool <pool>: <opticName>: <pigtailErr>`
    - Pool resolves no cages: `group <name>: pool <pool>: <opticName> cannot be used because pool <pool> resolves no cages on <devName>`
    - Non-pluggable port group: `group <name>: pool <pool>: <opticName> does not fit the <formFactor> ports (not pluggable cages)`
    - Form factor mismatch: `group <name>: pool <pool>: <opticName> does not fit the <formFactor> cages`
    - Heat sink mismatch: `group <name>: pool <pool>: <opticName> is <opticHS>, the <formFactor> cages <cageHS>`
    - Optic faster than cage: `group <name>: pool <pool>: <opticName> is <opticSpeed>, the <formFactor> cages <cageSpeed>`
    - No breakout profile fits: `group <name>: no breakout profile of <devName> gives its ports (<profileName>: <firstMiss>; …)` where `<firstMiss>` is `no port <p>` or `<pool> has <speed> optics, <cage> runs <mode>`
    - Optic cannot run breakout fanout: `group <name>: pool <pool>: <opticName> does not support <mode> breakout`
    - Duplicate or overlapping active / 1-lane ports:
      - `group <name>: pool <pool>: duplicate port <port>[ (<phys>)][ (and <n> more)]`
      - `group <name>: pool <pool>: port <port> overlaps <firstPort>[ (<phys>)][ (and <n> more)]`
      - `group <name>: pool <pool>: port <port> overlaps pool <firstPool>[ (<phys>)][ (and <n> more)]`
      - `group <name>: pool <pool>: port <port> overlaps <firstPort> in pool <firstPool>[ (<phys>)][ (and <n> more)]`
    - Conflicting optics on a shared cage across pools: `group <name>: pool <pool>: <opticName> conflicts with <earlierName> in pool <earlierPool> on cage <cage>`
12. **`rack_design` validation (`rackDesignProblems`)**:
    - Unknown `rack_design`: `group <name>: rack_design "<id>" is not in Rack Designer`
    - Unknown rack template: `group <name>: rack_design "<designName>" (<id>) references unknown rack template "<tplId>"`
    - Non-IT template: `group <name>: rack_design "<designName>" (<id>) uses an infrastructure (<kind>) rack template instead of an IT rack template`
    - RU / OU mismatch: `group <name>: rack_design "<designName>" (<id>) uses a <tplSys> rack template, which does not fit <devSys> device <devName> (<devId>)`
    - No matching mounted placement (when `device_type` set): `group <name>: rack_design "<designName>" (<id>) has no rack-mounted placement of <devName> (<devId>)`
    - No mounted IT placement (when `device_type` unset): `group <name>: rack_design "<designName>" (<id>) has no rack-mounted IT device placements`
13. **Link speed and cable validation (`linkSpeedProblem`, `mediaProblems`, `orientLinkCable`)**:
    - Link end speed mismatch: `<link>: <fromGroup> <fromPool> runs <speedA>, <toGroup> <toPool> <speedB>`
    - Unknown cable: `<link>: cable "<id>" is not in Optics & Cables`
    - Non-data cable (e.g. power cord): `<link>: <cableName> is not a data cable`
    - Direct-attach cable with pool optic: `<link>: <cableName> plugs into the cage itself, so <group> <pool> takes no optic` (or `on cage <cage>` for a sibling pool sharing the cage)
    - Direct-attach cage form factor or speed mismatch: `<link>: <cableName> does not plug into the <formFactor> cages of <group> <pool>` · `<link>: <cableName> runs <speed> per plug, <group> <pool> runs <mode>` · `<link>: <cableName> runs <speed> per plug, <group> <pool> cages are <speed>`
    - Optical / copper cable mismatch: `<link>: <cableName> does not fit <opticName> on <group> <pool>` · `<link>: <cableName> does not fit <group> <pool>` · `<link>: <cableName> needs an optic in <group> <pool>`
    - Endpoint pool unresolved / overlapping / incompatible optic: `<link>: <group> <pool> has overlapping or duplicate ports` · `<link>: <optic> is incompatible with <group> <pool>` · `<link>: <group> <pool> ports do not resolve[ on <devName>]`
    - Physical receptacle fanout / shuffle / per-pair fiber capacity exceeded:
      - `<link>: <cableName> connects <aComp>×<bComp> receptacles per assembly, <fromGroup> <fromPool> → <toGroup> <toPool> fans out <uSize>×<vSize>`
      - `<link>: <cableName> carries at most <N> lane[s] per receptacle pair, <fromGroup> <fromPool> → <toGroup> <toPool> runs <M parallel links|1 link> per pair`

## UI

The DSL is edited directly as raw YAML or through structured sidebar forms that rewrite only the touched lines in place (`src/domain/topo/yaml-edit.ts`, `edit.ts`). Canonical paths follow [`spec/app/ui-map.md`](../app/ui-map.md):

| Canonical path | Behavior |
|---|---|
| `topo.left-top.meta` | Edits top-level `name:` in `source` live without touching other lines. |
| `topo.left-bottom.dc-spec` | Edits the topology `id` (`ItemIdField`) and all `dc:` keys (`DC id`, `Colo rows`, `Colo columns`, `Colo power (kW)`, `Row blocks`, `Rows / block`, `Tiles / row`, `Row power (kW)`), showing a derived per-colo / DC summary when configured; clearing all keys removes `dc:`. |
| `topo.left-bottom.group-general` | Edits a selected group's name (cascading renames to `topo:` and `mapping:`), `role`, `count`, `id_format` (with clickable variable chips and O(1) first/last preview), `device_type` (category filter + matched breakout profile readout), `rack_design`, and `row_position`. |
| `topo.left-bottom.partitions` | Adds, renames (cascading to sibling `per`, `id_format`, link `key` / `filters`, and `mapping` `set_keys`), and deletes partitions; switches `per` parent (writing scalar `per: <key>`) and toggles `Equal (count)` ↔ `Uneven (sizes)` with range-keyed input (`1-511: 252, 512: 126`). |
| `topo.left-bottom.port-pools` | Adds, renames (cascading to `topo:` ends), edits, and removes port pools; picking an optic expands a pool to `{ ports, optic }`, and clearing it collapses back to the bare port pattern. |
| `topo.left-bottom.link-editor` | Edits a selected `topo:` entry: `name`, `from`/`to` group, port pool, `key` (with clickable `${<key>}` / `${<key>.index}` chips), `filters` (written as flow maps), `pattern` (`mesh` / `round-robin`, `per_pair`), `map` (enabled when both ends set a valid `key`, always emitted as YAML strings), and `cable`. |
| `topo.right.yaml` | Monospace YAML `<textarea>` with synchronized line-number gutter (`Tab` inserts two spaces; error lines highlighted). |
| `topo.right.problems` | Live list of all `parseVirtual`, `deviceIdProblems`, and `hardwareProblems` messages, or `No problems.`. |

## Decisions

- **Single self-contained topology YAML file (`source` holds everything)** ([r12f/dc-lab#214](https://github.com/r12f/dc-lab/pull/214)): moving `schema`, `name`, `view`, and `bom` into the YAML source removes the old JSON envelope so `topologies/<id>.yaml` is edited and saved byte-for-byte while lossless writers keep comments and formatting intact.
- **Single-parent partition forest with flat splits and range-keyed `sizes`** ([r12f/dc-lab#111](https://github.com/r12f/dc-lab/pull/111), [r12f/dc-lab#114](https://github.com/r12f/dc-lab/pull/114)): replacing multi-key `per` lists with a single-parent tree plus independent whole-group flat splits makes partition coordinates unambiguous, O(1) indexable at 131k+ device scale, and compact to express via `"1-511": 252`.
- **Fixed `colo_rows × colo_columns` DC grid** ([r12f/dc-lab#151](https://github.com/r12f/dc-lab/pull/151), [r12f/dc-lab#134](https://github.com/r12f/dc-lab/pull/134)): replacing scalar `dc.colos` with explicit `colo_rows` and `colo_columns` specifies the exact 2D physical campus grid needed for cross-colo Manhattan cable minimization.
- **Per-group `rack_design` and `row_position` hints in YAML** ([r12f/dc-lab#61](https://github.com/r12f/dc-lab/pull/61), [r12f/dc-lab#102](https://github.com/r12f/dc-lab/pull/102)): keeping rack-template pinning and `center` / `ends` intra-row placement in the topology file makes layout synthesis repeatable across edits and regenerations.
- **Strict string `map` values and required `from.key` / `to.key`** ([r12f/dc-lab#125](https://github.com/r12f/dc-lab/pull/125)): requiring string keys and explicit endpoint keys prevents silent YAML integer-vs-string mismatches and accidental unkeyed fan-out.
- **Dedicated small YAML reader and in-place lossless editor** (`yaml.ts`, `yaml-edit.ts`, `source.ts`): a zero-dependency line-aware parser and span-based editor lets sidebar forms, diagram box drags, and BOM picks edit topology files without reformatting comments, alignment, or hand-written flow maps.

## Code & tests

### Source files

- `src/domain/topo/yaml.ts` — topology YAML subset parser (`parseYaml`, `parseInlineYaml`, `YamlError`)
- `src/domain/topo/yaml-edit.ts` — lossless span-based YAML editor (`setYamlIn`, `renameYamlKey`, `flowYaml`)
- `src/domain/topo/source.ts` — `TOPOLOGY_SCHEMA`, `VIEW_KEYS`, `BOM_KEYS`, `Topology`, `DiagramView`, `TopoBomSettings`, memoized metadata readers, lossless top-level writers, and legacy header migration
- `src/domain/topo/virtual.ts` — `TOP_KEYS`, `DC_KEYS`, `GROUP_KEYS`, `PARTITION_KEYS`, `POOL_KEYS`, `LINK_KEYS`, `END_KEYS`, `PATTERN_KEYS`, `MAP_KEYS`, `expandPorts`, `portNumber`, `matchPoolPort`, `parseVirtual`
- `src/domain/topo/partitions.ts` — `expandSizesMap`, `validateGroupPartitions`, `analyzeGroupPartitions`
- `src/domain/topo/devices.ts` — `DEFAULT_ID_FORMAT`, `formatDeviceId`, `supportedIdVariables`, `deviceIdProblems`
- `src/domain/topo/hardware.ts` — `topoHardware`, `rackDesignProblems`, `hardwareProblems`
- `src/domain/topo/edit.ts` — structured panel edits, cascading renames, `setPhysicalTopoSections`, `renameRackDesignInTopo`
- `src/domain/topo/sample.ts` — `SAMPLE_TOPOLOGY` starter document for `+ New`
- `src/domain/layout/from-topo.ts` — `compileSpecPattern`, `evaluatePhysicalTopoMapping` (physical `device_labels` and `mapping` evaluation)

### Test suites

- `src/domain/__tests__/topo-spec-example.test.ts` — parses and validates the worked example fenced YAML block from this spec
- `src/domain/__tests__/topo-builder.test.ts` — YAML reader, `parseVirtual`, pools, links, hardware matching
- `src/domain/__tests__/topo-complete-source.test.tsx` — `schema`, `name`, `view`, `bom` lossless round-trip and legacy migration
- `src/domain/__tests__/topo-partitions.test.ts` — single-parent `per`, flat splits, range-keyed `sizes`
- `src/domain/__tests__/topo-devices.test.ts` — `id_format` parsing, formatting, previews, uniqueness checks
- `src/domain/__tests__/topo-dc-and-rack-spec.test.tsx` — `dc:` grid/floorplan keys, `rack_design`, `row_position`
- `src/domain/__tests__/topo-edit.test.ts` — lossless in-place YAML edits and cascading renames
- `src/domain/__tests__/topo-partition-rename.test.tsx` — partition key rename propagation
- `src/domain/__tests__/topo-map-end-keys.test.tsx` — `map` key requirements and validation
- `src/domain/__tests__/topo-keyed-link-unmatched-keys.test.tsx` — keyed-link unmatched partition key validation, `filters` exclusions, and trailing diagram ellipses
- `src/domain/__tests__/topo-overlapping-active-ports.test.tsx` — duplicate/overlapping pool port checks
- `src/domain/__tests__/topo-shared-cage-pool-optics.test.tsx` — shared-cage optic inheritance and conflicts
- `src/domain/__tests__/topo-multiconnector-passive-housing.test.tsx` — passive multi-connector port pools and lane capacity
- `src/domain/__tests__/topo-ocs-and-native-fiber.test.tsx` — native fiber / engine / copper port validation
- `src/domain/__tests__/topo-digit-port-group-names.test.ts` — digit-ending port group ids, delimited notation, breakout port grids, and ambiguity reporting
- `src/domain/__tests__/examples.test.ts` — shipped `examples/rail-32plane-512su-8x100g` validation
