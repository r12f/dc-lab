# Topology compiler — DSL

Status: syntax spec. The Topo Builder module edits topology files and draws their virtual part; compiling onto a
layout (wire / check) is not implemented yet.

A topology file describes a network once and maps it onto the physical devices. From it a compiler generates every
link (device + port on both ends) — to wire a layout, or to diff against the wiring that exists.

A file has three parts, written in this order:

| Part | Sections | Holds |
|---|---|---|
| 1. Virtual | `device_set_groups`, `topo` | which device sets exist (role, size, partitions, port pools) and how they connect. No physical location. |
| 2. Physical | `device_labels` | facts about each device, derived only from its own data |
| 3. Mapping | `mapping` | which physical devices fill each group, their partition key values, the group's member order |

Design the virtual topology first, then describe the physical facts, then map one onto the other.

```yaml
schema: dc-lab/topology@1
name: <display name>
dc: { id: <dc id>, colo_rows?, colo_columns?, colo_power_kw?, row_blocks?, rows_per_block?, tiles_per_row?, row_power_kw? } # optional
scope: { ... }                 # optional
device_set_groups: { ... }
topo: [ ... ]
device_labels: [ ... ]
mapping: [ ... ]
view: { offsets?: { <group>: { dx, dy } }, collapsed?: [<group>] }  # optional, tool-managed
bom:  { items?: { <key>: <item variant id> } }                      # optional, tool-managed
```

### Header (`schema`, `name`)

| Field | Meaning |
|---|---|
| `schema` | `dc-lab/topology@1` (checked by the parser when present) |
| `name` | human-readable display name of the topology (edited via `Topology name` in the sidebar or directly in YAML; distinct from the topology's stable `id`) |

Legacy `topology:` / `version: 1` headers and legacy `Topology` JSON fields (`name`, `view`, `bom`) are migrated into `schema:`, `name:`, `view:`, and `bom:` inside `source` on project load; `topology` and `version` are not valid keys in new files.

### `dc`

Optional top-level data center and per-colo specification, written in key order `id, colo_rows, colo_columns, colo_power_kw, row_blocks, rows_per_block, tiles_per_row, row_power_kw`. The DC is a fixed grid of `colo_rows × colo_columns` colos (without `colo_rows` and `colo_columns`, one `1 × 1` colo), and every colo in the DC has the same size (`row_blocks`, `rows_per_block`, `tiles_per_row`, and `row_power_kw` describe **one** colo).

| Field | Meaning |
|---|---|
| `id` | optional: DC identifier (used by `{dc.id}` in `id_format`; defaults to the topology `id`) |
| `colo_rows` | optional (set together with `colo_columns`): north-to-south rows of colos in the DC grid (positive integer `>= 1`). Without `colo_rows` / `colo_columns`, the DC is one colo (`1 × 1`). |
| `colo_columns` | optional (set together with `colo_rows`): west-to-east columns of colos in the DC grid (positive integer `>= 1`). |
| `colo_power_kw` | optional: power limit per colo in kW (positive number `> 0`). Without `colo_power_kw`, a colo has no colo-level power limit. |
| `row_blocks` | optional: row blocks per colo (positive integer `>= 1`) |
| `rows_per_block` | optional: rows per row block in one colo (positive integer `>= 1`) |
| `tiles_per_row` | optional: rack tiles per row in one colo (positive integer `>= 1`) |
| `row_power_kw` | optional: row power budget in kW per row in one colo (positive number `> 0`) |

```yaml
dc:
  id: dc1
  colo_rows: 4
  colo_columns: 8
  colo_power_kw: 30000
  row_blocks: 4
  rows_per_block: 10
  tiles_per_row: 40
  row_power_kw: 750
```

## Notation

### Port pools

A port pool is a string or a list. Each `{..}` expands left to right (left-most outermost); a list is its entries
one after another; lists may nest (one sub-list per peer slot).

| Form | Expands to |
|---|---|
| `etp{1-2}{a-c}` | etp1a etp1b etp1c etp2a etp2b etp2c |
| `Ethernet5/{1,7}/1` | Ethernet5/1/1 Ethernet5/7/1 |
| `p{01-03}` | p01 p02 p03 (zero padding kept) |
| `[etp{1-4}{a,c}, etp5a]` | etp1a etp1c … etp4c etp5a |

A pool that cannot be written as one entry is split into several list entries — no regex.

### Match patterns

Used in label `match` values, mapping `select`, `scope`.

| Form | Matches |
|---|---|
| `*` / `?` | any text / one character |
| `{3-12}`, `{001-092}` | one of those numbers (padding kept) |
| `{x:3}` | 3 digits, captured as `x` |
| `{x:AA}` | 2 capital letters, captured as `x` |
| `{x:#}` | a number, captured as `x` without leading zeros |
| `{x:A\|B}` | one of the alternatives, captured as `x` |
| `{x}` | letters/digits, captured as `x` |
| `[p1, p2]` | any of the patterns |

### Variables

Variables are written `"${name}"`; a bare word is a literal string. Where they may appear:

| Where | Variable | Means |
|---|---|---|
| label `value` | `${x}` | a part captured by the matching pattern, a device field, or an earlier label |
| mapping `set_keys` | `${label.X}` | this device's physical label X |
| mapping `set_keys` | `${set.K.index}` | this device's position (1..size) in its K set, in member order |
| mapping `order` `dir` | `${label.X}` | per-device direction taken from label X |
| topo `key` | `${K}` | the device's value of partition key K |

All keys and map values are strings (`"5"`, not `5`).

## 1. Virtual

### `device_set_groups`

One entry per tier, keyed by group name.

| Field | Meaning |
|---|---|
| `role` | device role of every member |
| `count` | number of devices (positive integer `>= 1`) |
| `id_format` | optional: device ID template (`"{dc.id}-{group.role}-{device.index:3}"`) |
| `partitions` | forest of partitions over the group's members: each entry is `{ key, count, per? }` (`count >= 1`) or `{ key, sizes: { "<value-or-range>": n, … }, per? }`. `per` is optional and names a single parent partition key of the same group written above it (`per: su`; a legacy one-item list `per: [su]` is read as `per: su`, and any editor write emits the scalar form; a two-or-more-item list is a problem). Without `per`, a partition splits the whole group by member order into consecutive sets summing to `group.count` (`count` equal sets of `group.count / count` members, or `sizes` sets in key order). With `per: P`, a partition splits each set of `P` into `count` equal sub-sets (or `sizes` sub-sets summing to each set of `P`), inheriting scope along the full ancestor chain (`rack per pod`, `pod per region` ⇒ each `(region, pod)` holds `rack` sets). Range/comma keys in `sizes` (`"1-511": 252, "512": 126` or `"1-3,7": 54`) expand to consecutive `"1"`, `"2"`, … keys; overlapping keys, reversed ranges, list form, non-positive sizes, and non-divisible `count`s are reported as problems |
| `device_type` | optional: the device type of every member — an item type id of the Devices module (`switch-64x800g-osfp`) |
| `rack_design` | optional: Rack Designer design id binding members to a physical rack template; multiple groups may share one co-located multi-tier rack design |
| `row_position` | optional: intra-row rack placement preference (`center` \| `ends`; default `center` — middle of row, downlink shortest; `ends` — symmetric row ends, uplink / aisle shortest) |
| `ports` | named port pools, each in the order its ports are used; a pool is its ports, or `{ ports, optic }` (below) |

Each partition key is a logical property of the member. Its value comes from the mapping, never from the physical
location. Built in per partition: `<key>.index` = a member's 1-based position inside its set (within `(ancestors..., key)` for a chained `per` partition, or within that flat set of `group.count` for a root partition without `per`). Multiple partitions without `per` are independent flat splits of the same `1..count` member order (e.g. `count: 129024` with `su: 512` of 252 and `rack: 7168` of 18 places racks 1–14 inside `su 1`).

```yaml
device_set_groups:
  # Chained partitions: 4 SUs of 8 TORs, each SU split into 8 planes of 1 TOR
  t0:
    role: tor
    count: 32
    partitions:
      - { key: su,    count: 4 }
      - { key: plane, count: 8, per: su }
    ports:
      down: etp{1-8}{a,b}
      up:   etp{9-10}{a-d}

  # Flat splits + range-keyed sizes: independent splits over the same member order
  server:
    role: server
    count: 128898
    partitions:
      - { key: su,   sizes: { "1-511": 252, "512": 126 } }
      - { key: rack, count: 7161 }
    ports:
      nic: p{1-8}
```

A port pool may be split per peer slot when the ports a device gives a peer depend on where the peer sits
(e.g. one sub-list per server rack of the unit; comment `# slot N`). The slot order is the peer group's member
order.

#### Device type, optics and cables

`device_type` names the members' hardware in the Devices module. A pool port names its device port by number —
`<port group id><n>` is port n of that port group (`fe1` = `fe/1`); any other prefix counts the device's data ports
in order, port groups in order (`etp12` = the 12th data port) — and its lane letter is the sub-port of the cage's
breakout (`etp12b` = lane b of cage 12). No mapping is written: the cages a pool needs follow from its ports and the
breakout (`etp{3,4}{a,b}` at 2x400G = 2 cages).

A pool written as a map also sets what its ports take:

| Field | Meaning |
|---|---|
| `ports` | the pool's ports, as above |
| `optic` | optional: the optic in its cages — an optic type id of Optics & Cables (`osfp-800g-2xdr4-ihs`) |

```yaml
  t0:
    role: tor
    count: 512
    device_type: switch-64x800g-osfp
    ports:
      down:
        ports: etp{33-64}{a,b}
        optic: osfp-800g-2xdr4-ihs
      up: { ports: "etp{1-32}{a,b}", optic: osfp-800g-2xdr4-ihs }
```

The topology sets no breakout or mode. Each group runs the breakout profile of its device type (Devices module)
that gives what its pools need, each cage resolved as a Rack Designer placement with that profile resolves it:

- every pool port exists — a cage the profile breaks out n ways gives sub-ports `<port>a`, `<port>b`, …
  (`etp3a` … `etp3h` at 8x100G), an unsplit cage the plain name, and a passive multi-connector port (`connectorsPerPort > 1`)
  accepts either the plain name (connector 1) or connector sub-ports `<port>a`, `<port>b`, … up to `connectorsPerPort`
  (exported as `<cage>.1`, `<cage>.2`, … in Connections CSV);
- a pool's optic carries its cages' mode (an 800G module runs 2x400G or 8x100G; a 400G module 1x400G or 1x200G);
- both ends of every link run one speed (the sub-port speed of their pools) — linked groups are matched together.

Among the profiles that fit, the one leaving the fewest used cages at native defaults (no setting for the cage or
its port group) wins, then the one fitting the fewest modules in cages the group does not use, then the device's
profile order. In the example the shipped "All 2x400G, 2xDR4" fits. No profile fits: a problem lists, per profile,
the first need it misses. The profile's own optics are not used: optics come from the pools and cables from the links.

Also checked: every pool port has a number and names a port the device has; active ports and 1-lane receptacles are
not duplicated inside a pool or shared across pools of a group (only distinct breakout sub-ports on a shared cage or
multi-fiber passive housing receptacles within one pool may share a cage); a pool's optic fits its cages (form
factor, heat sink, no faster than the cage); a link's `cable` fits both ends of the link (a fiber or breakout cable
mates both ends' optics or native fiber ports in either A→B or B→A orientation, a copper patch cable mates native
copper ports, and a DAC / AEC / AOC plugs into both cages at matching speed with no optic on either pool). A key a
group, partition, pool or link does not take is a problem
(`group a takes role, count, id_format, partitions, device_type, rack_design, row_position, ports, not port_map`).

### `topo`

A list of link specs. One spec describes one link pattern between two groups; a pattern that does not fit one
spec is written as several specs.

| Field | Meaning |
|---|---|
| `name` | unique link spec name |
| `from` / `to` | `{ group, key?, ports, filters? }` |
| `key` | one string template (`"${su}"`, `"${su}.${plane}"`): members with the same key value form one instance. No key = the whole group is one instance. |
| `filters` | only the members whose key values match: `{ plane: "2" }`, ranges allowed (`{ plane.index: 1-15 }`) |
| `ports` | the pool both ends take their ports from |
| `map` | optional: `[ { from: ["1", "5"], to: "1" } ]` — which `from` key values link to which `to` key value (requires `key` on both `from` and `to`). Without it, instances with equal key values link. |
| `pattern` | `{ type, per_pair }` |
| `cable` | optional: the cable joining both ends of the link — an item type id of Optics & Cables (`mpo12-smf`, `dac-800g`, `cat6a`) |

Pattern types:

- `mesh` — every `from` device with every `to` device of the paired instances, `per_pair` links each.
- `round-robin` — each `from` device with ONE `to` device: from #1 → to #1, #2 → #2, …, wrapping after the last.

Port fill (fixed): each device takes its peers in the peer group's member order and gives each peer the next
`per_pair` free ports of its pool.

```yaml
topo:
  - name: server-t0                # in each su, every server to every T0
    from: { group: server, key: "${su}", ports: nic }
    to:   { group: t0,     key: "${su}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
```

## 2. Physical

### `device_labels`

A list of labels, evaluated for every device in order, so a later label may use earlier ones.

| Field | Meaning |
|---|---|
| `name` | label name |
| `values` | list of `{ value, match }`; the first value whose `match` holds is the device's label value. No match = the device has no such label. |
| `match` | `{ field or label: pattern }`, all must hold; `match` may itself be a list = any of them |

Matchable fields are facts known before a device is named: `role`, `location` (its rack), `u` (rack unit),
`mount` (rail face `front` / `rear` or side slot `<elementId>/<slot>`), `dc_code`, and earlier labels. Never the device name — names are assigned last.

Sorting by a label (mapping `order`) sorts in the order its values are listed, then by which entry of the value's
`match` list matched. So a unit spanning several racks is ONE value line whose `match` lists its racks in slot
order.

```yaml
device_labels:
  - name: su                        # scale unit: its server racks in slot order, then its T0 rack
    values:
      - { value: "su1", match: { location: ["R01-01", "R01-02", "R01-03"] } }
      - { value: "su2", match: { location: ["R02-01", "R02-02", "R02-03"] } }

  - name: row_dir                   # direction racks are walked along a row
    values:
      - { value: asc,  match: { location: "R{r:01|03}-*" } }
      - { value: desc, match: { location: "R{r:02|04}-*" } }
```

A cut inside a rack is a `u` range: `match: { location: "R10-05", u: "{22-44}" }`. Keep only labels the mapping
uses.

## 3. Mapping

### `mapping`

A list with ONE item per group.

| Field | Meaning |
|---|---|
| `group` | the device set group |
| `members` | list of `{ select, set_keys }` batches |
| `select` | `{ label: pattern }` — devices of the group's role whose labels match all; `"*"` = has the label. Only labels (no `role`: it comes from the group). |
| `set_keys` | `{ partition key: value }` per device — fills the group's partition keys. Values: `"${label.X}"`, `"${set.K.index}"`, or a literal. A group without partitions takes no `set_keys`. |
| `order` | member order, a list of `{ by, dir? }` compared in turn. Default: location, then u descending. |

`order` `by` = a label, `X.entry` (which entry of label X's value `match` list matched), `u` or `location`.
`dir` = `asc` (default) / `desc` / `"${label.X}"`. Member order decides `${set.K.index}` and port fill.

```yaml
mapping:
  - group: t0
    members:
      - { select: { su: "*" }, set_keys: { su: "${label.su}", plane: "${set.su.index}" } }
    order: [ { by: su }, { by: location, dir: "${label.row_dir}" }, { by: u, dir: desc } ]
```

## `scope`

Optional; devices excluded here are ignored, with their links.

| Field | Meaning |
|---|---|
| `exclude_roles` | roles to ignore |
| `exclude_locations` | location patterns to ignore |
| `exclude_racks` | `{ with_roles: [A, B], reason }` — racks holding all those roles |

## Validation

A compiler / checker on a file asserts:

- every in-scope device lands in exactly one group; `select` uses only defined labels; `set_keys` given iff the
  group has partitions, each key given once per device;
- every group meets its `count` and each partition's `count` (equal sets) or `sizes`;
- every topo instance finds its peer instance; no device needs more ports than its pool holds;
- with a `device_type`: every pool port names a port of the device type, a breakout profile of the device type
  gives every pool port and carries each pool's optic, pool optics and cables fit (including physical receptacle
  fanout, shuffle ratios, and per-pair fiber/lane capacity across the expanded link connections), and both ends of a link run at the same speed;
- against existing wiring: per link spec, expected vs actual vs matched / missing / extra links (both ends'
  ports); every existing link is generated by exactly one spec; no group is unused.

Realize (wire) and check are actions in the app, not part of the file.

## Topo Builder module

Topology files are kept in the project (`topologies[]`: `{ id, source }`; `source` is the complete topology YAML text — holding `schema: dc-lab/topology@1`, `name`, virtual/physical/mapping sections, and tool-managed `view` and `bom` sections — saved as typed).

- **Sidebar**: the project's topologies (showing each topology's `name`, or `id` when `name` is empty, with a filter matching `name`, `id`, and YAML source; + New starts from the full example below, ⧉ duplicate, ✕ delete), and the
  selected one's `Topology name` (`topo.left-top.meta`, backed by top-level `name:` in `source`). Under the list (divider draggable), the **inspector** (`topo.left-bottom`) starts with the topology's **Id** field (lowercase kebab-case, unique across `topologies`, committed on Enter or blur with an inline error when invalid or taken; renaming updates folder bindings and selection in one undo step):
  - when nothing is selected in the diagram, **DC spec** (`topo.left-bottom.dc-spec`): edits top-level `dc:` in place
    (`DC id`, `Colo rows`, `Colo columns`, `Colo power (kW)`, `Row blocks`, `Rows / block`, `Tiles / row`, `Row power (kW)`) and shows a
    derived per-colo + DC total summary (e.g. `4 × 8 = 32 colos × 40 rows × 40 tiles · 30,000 kW per colo · 960,000 kW DC`) when
    configured;
  - a device set group: name, role, count, `id_format`, category (switch, server, …: the current device type's, else every
    category), device type (the Devices module's types of that category with a port that is not power; the
    category only narrows the list, the file keeps `device_type: <id>`; the matched breakout profile under it), `rack_design`
    (`Auto (match from Rack Designer)` or compatible `RackDesign`), `row_position` (`Middle of row — downlink shortest (default)` or
    `Row ends — uplink / aisle shortest`), partitions (per row: key, parent dropdown `— (whole group)` or any partition key
    written above it writing scalar `per: <key>` / clearing `per` with invalid `per` values shown as `(invalid — …)`,
    `Equal (count)` ↔ `Uneven (sizes)` toggle prefilling `sizes` with the current equal split as one range such as
    `"1-512": 252` or setting `count` to the expanded value count, `count` or range-keyed `sizes` as `1-511: 252, 512: 126`,
    and derived `Size` per parent set or `—` when uneven) and port pools — ports, port count, and
    under each the optic (those its cages take);
    a pool given an optic is written `{ ports, optic }`, back to its ports when cleared;
    + adds a row, ✕ removes it; **Delete** removes the group with the link specs and mapping entries naming it, and **✕**
    deselects back to **DC spec**;
  - a link spec: name and its link count, per end the group, port pool, key (with clickable `${<key>}` and
    `${<key>.index}` variable chips for that end's group) and filters (`<key>` or `<key>.index` with value/range,
    `+ Add filter`, written as a flow map), the pattern (mesh / round-robin, per pair), `map` (`from` values → `to`
    value rows as YAML strings, `+ Add mapping` enabled when both ends set a `Key`), and the cable. **Delete** removes it, and **✕**
    deselects back to **DC spec**.

  A text field commits on Enter or leaving it (Esc restores). Each edit rewrites only the lines (or, in a flow
  `{ }` / `[ ]`, only the value) it changes, so comments and alignment stay; a new key goes where the file's key
  order puts it. Renaming a group renames the link ends and mapping entries naming it and carries its moved /
  collapsed state; renaming a partition key updates sibling `per` references, the group's `id_format`, link ends (`key`
  and `filters`), and `mapping` `set_keys`; renaming a pool renames the link ends using it; renaming a rack design's `id` in Rack Designer losslessly rewrites matching `rack_design` / `device_labels` / `mapping` entries across every topology's YAML source. The panel needs the file to parse.
- **Left pane — code**: the YAML source, monospace, line numbers, Tab inserts two spaces. Under it the problems found
  in the file (YAML syntax with its line; keys a group, partition or pool does not take; undefined groups, pools or
  partition keys; `per` naming an unknown, forward, cyclic or multi-key parent; a partition `count` that does not split the group or each parent set into whole equal sets; `sizes` with invalid/overlapping range keys or sums not matching `group.count` / each parent set's size; `map` without `from.key` and `to.key`, or map values that are not strings; a pool too small for a link spec; device types, pool ports,
  optics, cables and link speeds checked against the Devices and Optics & Cables modules). The divider to the diagram is draggable
  (double-click resets); « hides the pane to a rail (» Code, with the problem count) and » shows it again,
  remembered across sessions.
- **Right pane — virtual topology**: a canvas (zoom, Export SVG, maximize) drawing the VIRTUAL part only as a
  slice, updated as the source changes:
  - one box per device set group (name, count, role; the device type as the Devices module names it, when set; the caption `by …` — per shown key `<key> <drawn sets> x <devices per drawn set>`, joined by ` › ` (`su 4 x 32 › plane 32 x 1`), an uneven `sizes` key or a key whose drawn set sizes vary across an uneven outer key showing its name only (`pod › plane`), and no nesting showing `devices`; with **Port grids** on, the device's port grid: every port of the device, a
    column per port number (gaps kept) and a row per lane (`etp12c` = column 12, lane c; ports without a lane: rows
    of 64 in pool order). The pools linking up are drawn above the sets, the others below, both grids the same
    layout and centred, so a column lines up top to bottom. On each edge the ports of its pools are outlined and,
    where a link spec uses them, filled in that spec's line color (each device fills a pool in order, specs in
    topo order); ports the other edge's pools use are grey (on both edges), free ports and ports in no pool are empty. Summary
    `▲ up 256/256 used` / `▼ down 252/252 used · 14 slots`, column numbers every 8, lane letters at the left;
    hover names the port, its pool and whether it is free), tiers bottom-up by link direction (a group sits one tier above the highest group linking
    into it);
  - the box is split by at most two partition keys (outer › inner): by default the key a mapped link uses on the
    group, then the key it is reached by from below, then the key it reaches up with. Chained partitions (`per`) nest along their chain, and a flat finer partition nests inside a coarser flat partition when its set boundaries align (`su: 512` › `rack: 7168` shows racks `1, 2, …, 14` inside `su 1`); otherwise only the chosen split is drawn;
  - every shown key draws set boxes `<key> <value> · <n> dev`, including one-device sets, with at most three values per
    level — first, second and last, with `…` between — and each innermost set holds at most three devices the same way,
    labelled by their number in the set (`1` when the set holds one device). For example, `t0` (`su: 4`,
    `plane: 32, per: su`, 128 devices) with `su › plane` has caption `su 4 x 32 › plane 32 x 1` and draws
    `su 1 · 32 dev` › `plane 1 · 1 dev`, `plane 2 · 1 dev`, `…`, `plane 32 · 1 dev` › device `1`; split by `plane`
    alone, the caption reads `plane 32 x 4` and each drawn `plane` set holds `4` devices (`1, 2, …, 4`);
  - the slice follows the links: a mapped link shows the first, second and last of its to values, and for each of
    them the first, second and last from values mapping onto it, in map order (e.g. T1 planes 1, 2, …, 4; T0
    planes 1, 5 → 1; 2, 6 → 2; …; 4, 8 → 4); a keyed link without a map shows the same values on both ends;
  - lines run device to device: a from device pairs with the drawn to devices whose key value it maps to (`map`,
    else the same value; filters drop devices, `key.index` by the device's number in its set): all of them for
    mesh, the next in turn for round-robin;
  - beside each tier gap, the spec's rule: name and total links; how instances pair (`2 t0 planes → 1 t1 plane
    (map)`, `server su k → t0 su k`, `each t1 plane → all t2 ...`); the pattern with devices per pair (`mesh 4 x 4
    per pair`, `round-robin 4 over 6 x2`); ports each device uses on each side. Hover adds both ends and the map;
  - a group box moves by dragging its header (kept inside the drawing's top-left corner; the drawing grows to hold
    it; lines follow on release) and collapses / expands with ▾ / ▸ in its header: a collapsed box is its header
    only, and each link spec touching it draws one thick line between box edges instead of device lines. Moves
    (committed once on drop) and folds are saved in top-level `view:` at the end of `source` (`view: { offsets: { <group>: { dx, dy } }, collapsed: [<group>] }`),
    rewriting only `view:`'s block without disturbing comments or formatting elsewhere, omitted when empty, and ignored by the compiler;
  - a click on a box selects the group (outlined; a drag of its header only moves it), a click on a spec's lines
    (between boxes) or rule selects the spec (its lines stand out, the others turn faint grey); a click on the
    empty drawing or on the selected item again, or Escape, clears it;
  - toolbar **+ New ▾** (before Export SVG, set off by `|`): **Device set group** adds `group` (role `device`,
    count 1, pool `p: p{1-4}`) after the other groups; **Link** adds `link` (mesh, 1 per pair) from the selected
    group (else the first) to another one, first pool on each end, after the other specs. The new item is selected;
  - toolbar **Groups ▾**: Port grids on/off, per group the split (any key, any ordered pair of keys, or none),
    and **Reset box positions** (shown when a box is moved or collapsed).
- **Under the diagram — Estimated BOM From Virtual Topo** (the divider above it is draggable, double-click resets):
  what building the virtual topology takes, from each group's `device_type` at the breakout profile matched to its
  ports, each pool's optic, and each link's cable. Procurement item picks are saved in top-level `bom:` at the end of `source`:
  `bom: { items: { <item type>: <item>, "link:<link name>": <item> } }`, rewriting only `bom:`'s block without disturbing comments or formatting elsewhere, omitted when all picks are Generic, and ignored by the compiler.
  - header actions: **Export BOM CSV** (`<filename>-bom.csv`, unified `Device BOM` + `Link BOM` lines using
    `topoBomColumns`, merging same-SKU cables across links, keeping distinct vendor SKUs separate, and listing
    unconfigured links as `<link> (no cable)`) and **Export Connections CSV** (`<filename>-connections.csv`, disabled
    when total links = 0, streaming `~4 MiB` UTF-8 CSV chunks slice-by-slice via `streamTopoConnectionsCsv` — writing
    straight to disk via `showSaveFilePicker` when `links >= 100,000` where supported or a `60s` chunked `Blob` fallback,
    with live button progress feedback — assigning globally unique physical `Cable ID`s
    `<linkPrefix>-<paddedSeq>` shared across co-bundled shuffle/breakout/trunk/multi-lane connections and `; `-joined
    IDs when a single logical link spans multiple cables, with strict 1:1 count conservation against `Link BOM` `Qty`);
  - totals: devices, links, optics, cables (sum of the `Link BOM` quantities), typical power (`Device BOM` power +
    `Link BOM` power);
  - **Hardware per group**, a row per pool: the group's device type and matched breakout profile, the pool's speed, the
    ports one device uses (the port grid's fill), the device ports (cages) they sit in (a cage shared with an earlier
    pool of the group counts there), the pool's optic and the optics over the group (devices x cages). `≤`
    marks an upper bound: when devices of uneven sets or filtered link ends use fewer ports, every device is counted
    at the largest set's need;
  - **Device BOM**: a line per device type and optic type, quantities summed over the groups / pools; a group without a
    device type is its own line (`<role> (no device type)`). Columns: Item, Category, Vendor / Model (PN) (the item
    picked per line, Generic by default), custom properties, Qty, Derivation (`t0 512 + t1 256`, `t1 down 256 × 64`),
    Power/pcs, Total W (Qty x Power/pcs);
  - **Link BOM**: one row per `topo:` link spec in `topo` order (`Link`, `From`, `From Mode`, `From Optic`, `To`,
    `To Mode`, `To Optic`, `Links`, `Cable`, `Vendor / Model (PN)`, custom properties, `Qty`, `Power/pcs`, `Total W`). `Cable` is picked
    inline (`no cable` plus compatible cables from Optics & Cables, rewriting `topo[].cable` in YAML; disabled while
    the YAML does not parse), and `Vendor / Model (PN)` is picked per link spec (`link:<link name>` or `link:<link name>#<n>` for duplicate occurrences, reconciled across link edits, renames, insertions, deletions, and reorderings; falling back to
    `items[<cableId>]`). Qty = links / the links one cable carries at its oriented end (bounded below by physical
    receptacle packing): on active ports, its connectors there x the lanes each optic connector holds (fanout /
    connectors per cage: 2x400G on 2xDR4 = 1, 8x100G = 4; a 1 MPO to 4 LC breakout = 4), capped by any passive peer's
    per-receptacle duplex fiber capacity (`fibers / 2`); on passive-to-passive links, the cable's connected `(ends.a, ends.b)`
    connector pairs capped by both ends' passive duplex fiber capacity;
  - cable lengths, fiber housings, trunks, racks and power distribution depend on the DC layout and are not estimated.

The YAML reader covers block maps / lists, flow `{}` / `[]` (may span lines), quoted and plain scalars and `#`
comments; anchors, tags and block scalars are not supported.

Code (`src/domain/topo/`): `yaml.ts` reader; `yaml-edit.ts` in-place edits of the YAML text; `source.ts` memoized `name` / `view` / `bom` metadata readers, lossless top-level writers, and legacy header migration; `edit.ts` the panel's
topology edits (fields, add / rename / delete groups, pools and link specs); `partitions.ts` single-parent partition forest, flat splits and range-keyed `sizes`; `virtual.ts` parses groups and link specs (link and port counts,
problems); `hardware.ts` puts pool ports on device ports, matches breakout profiles on the Devices module and checks pool optics and cables; `slice.ts` picks the
drawn values; `ports.ts` lays out a device's ports and their use; `rule.ts` the rule text; `diagram.ts` the layout;
`bom.ts` the estimated BOM. `src/features/topo/` renders them.

## Full example

```yaml
schema: dc-lab/topology@1
name: Example backend

device_set_groups:
  server:
    role: server
    count: 64
    partitions:
      - { key: su, count: 4 }
    ports:
      nic: p{1-8}

  t0:
    role: tor
    count: 32
    partitions:
      - { key: su,    count: 4 }
      - { key: plane, count: 8, per: su }
    ports:
      down:                       # 8 ports per server rack of the su, racks in member order
        - etp{1-4}{a,b}           # slot 1
        - etp{5-8}{a,b}           # slot 2
      up: etp{9-10}{a-d}

  t1:
    role: leaf
    count: 16
    partitions:
      - { key: plane, count: 4 }
    ports:
      down: etp{1-8}
      up:   etp{9-10}

  t2:
    role: spine
    count: 8
    partitions:
      - { key: plane, count: 2 }
    ports:
      down: etp{1-16}

topo:
  - name: server-t0               # in each su, every server to every T0
    from: { group: server, key: "${su}", ports: nic }
    to:   { group: t0,     key: "${su}", ports: down }
    pattern: { type: mesh, per_pair: 1 }

  - name: t0-t1                   # two T0 planes mesh with one T1 plane
    from: { group: t0, key: "${plane}", ports: up }
    to:   { group: t1, key: "${plane}", ports: down }
    map:
      - { from: ["1", "5"], to: "1" }
      - { from: ["2", "6"], to: "2" }
      - { from: ["3", "7"], to: "3" }
      - { from: ["4", "8"], to: "4" }
    pattern: { type: mesh, per_pair: 1 }

  - name: t1-t2                   # each T1 plane round-robins over T2 1-3 of each T2 plane
    from: { group: t1, key: "${plane}", ports: up }
    to:   { group: t2, filters: { plane.index: 1-3 }, ports: down }
    pattern: { type: round-robin, per_pair: 2 }

device_labels:
  - name: su                      # 2 server racks in slot order, then the T0 rack
    values:
      - { value: "su1", match: { location: ["R01-01", "R01-02", "R01-03"] } }
      - { value: "su2", match: { location: ["R02-01", "R02-02", "R02-03"] } }
      - { value: "su3", match: { location: ["R03-01", "R03-02", "R03-03"] } }
      - { value: "su4", match: { location: ["R04-01", "R04-02", "R04-03"] } }

  - name: row_dir
    values:
      - { value: asc,  match: { location: "R{r:01|03}-*" } }
      - { value: desc, match: { location: "R{r:02|04}-*" } }

  - name: t1_plane
    values:
      - { value: "1", match: { location: "R10-{01-02}" } }
      - { value: "2", match: { location: "R10-{03-04}" } }
      - { value: "3", match: { location: "R11-{01-02}" } }
      - { value: "4", match: { location: "R11-{03-04}" } }

  - name: t2_plane
    values:
      - { value: "1", match: { location: "R20-01" } }
      - { value: "2", match: { location: "R20-02" } }

mapping:
  - group: server                 # one su set per su label
    members:
      - { select: { su: "*" }, set_keys: { su: "${label.su}" } }
    order: [ { by: su }, { by: su.entry }, { by: u, dir: desc } ]

  - group: t0                     # plane = position in its su
    members:
      - { select: { su: "*" }, set_keys: { su: "${label.su}", plane: "${set.su.index}" } }
    order: [ { by: su }, { by: location, dir: "${label.row_dir}" }, { by: u, dir: desc } ]

  - group: t1
    members:
      - { select: { t1_plane: "*" }, set_keys: { plane: "${label.t1_plane}" } }
    order: [ { by: t1_plane }, { by: location }, { by: u, dir: desc } ]

  - group: t2
    members:
      - { select: { t2_plane: "*" }, set_keys: { plane: "${label.t2_plane}" } }
    order: [ { by: t2_plane }, { by: u, dir: desc } ]
```

---

## 9. Generating a DC Layout from a Virtual Topology

A virtual topology can also synthesize an optimized `DC Layout` and populate its own `device_labels` and `mapping` sections automatically:

1. **Floorplan & rack-design hints in YAML**:
   - Optional top-level `dc:` keys (`id`, `colo_rows`, `colo_columns`, `colo_power_kw`, `row_blocks`, `rows_per_block`, `tiles_per_row`, `row_power_kw`) describe the DC's fixed `colo_rows × colo_columns` colo grid (one `1 × 1` colo when omitted), per-colo power limit, and per-colo row geometry / row power budgets (every colo has the same size; without `colo_power_kw` a colo has no power limit, and unset row fields are auto-derived from the rack count and peak rack power).
   - Optional per-group `rack_design: <design-id>` pins a `device_set_group` to a specific `RackDesign` in the project (multiple groups may share a single multi-tier `RackDesign`); when omitted, the best matching `RackDesign` for the group's `device_type` is selected automatically.
2. **Fixed-grid placement & capacity check**:
   - Synthesis generates all `colo_rows × colo_columns` colos row-major (`C01, C02, …`, `3,000 mm` inter-colo corridor; unused colos are empty rooms with full rows and no racks). Lower-tier stamps keep identical row templates per colo (whole stamps, contiguous populated rows from the west end, empty rows at the east end), and stamp counts plus upper-tier (`t1`, `t2`, …) colo/row placement are optimized tier by tier to minimize cross-rack cable length under `colo_power_kw`, row count, tile count, and `row_power_kw`.
   - Capacity is strictly enforced without overflowing rows, tiles, or colos: if the configured grid or row/tile/power limits cannot hold the topology (e.g. `needs N colos, the DC has M (R × C)`), synthesis returns a blocking problem and produces no layout.
3. **`Generate Layout` dialog (`Topo Builder` canvas toolbar)**:
   - Edits `Colo rows`, `Colo columns`, `Colo power (kW)`, `Row blocks`, `Rows / block`, `Tiles / row`, and `Row power (kW)`, previews total racks, hall dimensions, cross-rack cable stats, per-colo summary rows across all grid colos (including empty rooms) with totals, per-group `RackDesign` matches, and blocking problems / warnings.
   - Confirming (enabled when there are no blocking capacity problems and `Total racks > 0`) upserts the synthesized `DcLayout` into the project, losslessly writes `dc:` (`id, colo_rows, colo_columns, colo_power_kw, row_blocks, rows_per_block, tiles_per_row, row_power_kw`, omitting unset grid/row keys), `device_labels:`, and `mapping:` back into the topology YAML, and opens the generated floor plan in `DC Layout`.
