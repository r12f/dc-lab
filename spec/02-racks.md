# Racks

Rack templates. One template = one JSON file (`schema: "dc-lab/rack@1"`).

| Field | Meaning |
|---|---|
| `id`, `name`, `kind` | `kind`: `network`, `server`, `mgx`, `orv3`, `orw`, `custom` |
| `units`, `unitSystem` | Usable mounting units (`≥ 1`) and RU/OU |
| `widthMm`, `depthMm`, `heightMm` | External dimensions of the rack body (`≥ 1` mm) |
| (footprint) | **Computed, not stored**: floor tiles the rack occupies in a row. wide = overall width (body + side elements outside it; PDU bays are inside and add nothing) / 600 mm, rounded up to half a tile; deep = depth / 600 mm, rounded up. E.g. 600 + 2×300 mm sidepods = 2 tiles; a 750 mm body = 1.5. A stored `footprintTiles` from older files is dropped. |
| `emptyWeightKg`, `maxLoadKg` | Static weight and rated payload (`≥ 0`; `0` = unrated / sidecar enclosure) |
| `maxPowerW` | Rated rack power (`≥ 0`; `0` = unrated) |
| `sideElements` | Boxes attached to the left/right of the rack body (see below) |
| `notes` | Free text |
| `properties` | Values of project-wide custom properties (see [05-project-file.md](05-project-file.md#custom-properties)) |

## Side elements

A rack can have any number of spaces on either side. Each is one **side element** — all the same kind of thing: a
box of some width that may hold some devices. There is no element "kind"; what tells a PDU bay from a sidepod or a
cable manager is only its fields:

| Field | Meaning |
|---|---|
| `id`, `name` | Identity, e.g. `"Sidepod L"` |
| `accepts` | Device categories that mount in it; missing = any device, `[]` = nothing (space only: cable manager, side panel, manifold) |
| `faces` | `both`, `front` or `rear`: the rack faces it is open to. It and its devices show only on those faces (PDU bay, manifold, power busbar: rear; cable manager, patch panel holder: front); a cable end in a one-face space is on that face |
| `inside` | Sits inside the rack enclosure (between rails and side panel): adds no width |
| `side` | `left` or `right` |
| `widthMm`, `depthMm` | Physical size; width is drawn to scale next to the rack |
| `slots` | Vertical mounting positions inside the box (0 = nothing mounts) |
| `weightKg` | Empty weight, added to the rack weight |

Elements on one side are ordered from the rack body outward (first = adjacent to the rack). The rack's overall width
(and so its footprint) is the body plus every element not `inside`. Default placement of a 0U device tries the most
specific space first (fewest accepted categories: a PDU bay before a sidepod taking anything).

"+ Left / + Right" start from a **preset** (starting values only, all editable):

| Preset | Width | Accepts | Faces | Inside |
|---|---|---|---|---|
| Sidepod | 300 | any | both | no |
| PDU bay | 100 | PDU | rear | yes |
| Cable manager | 150 | nothing | front | no |
| Patch panel holder | 150 | Patch / Fiber Housing | front | no |
| Side panel | 20 | nothing | both | no |
| Manifold | 100 | nothing | rear | yes |
| Power busbar | 80 | nothing | rear | yes |

Older files: `kind` loads as these fields (`pdu-bay` → PDUs, rear, inside; `cable-manager` → nothing, front;
`sidepod` → any, both; `other` → zero-U capable categories, both).

Defaults by rack kind (built-in templates follow these):

| Rack kind | Side elements |
|---|---|
| `network` | each side: PDU bay (100 mm, 1 slot, inside the enclosure); the **(w/ Sidepods)** templates add a sidepod (300 mm, 1 slot, outside) each side |
| `server`, `mgx`, `orv3`, `orw` | none |
| `power`, `cdu`, `chiller` | none |

**Power and CDU racks** (`kind: power` / `cdu`) are infrastructure racks: they serve neighbouring IT racks in
DC Layout instead of drawing an IT load. Each has its own size, footprint and frame weight. A sidecar whose
enclosure *is* the device (in-row CDU) sets frame weight, load limit and power rating to **0** — "not rated";
the full-height device carries weight and power. Built-ins: **Power Rack 48RU** (`power-rack-48ru`, MGX frame;
holds power shelves) and **CDU Sidecar Rack** (`cdu-rack-sidecar`, 48RU, 1 tile; holds one
full-height CDU).

**In-row chiller racks** (`kind: chiller`, built-in **In-Row Chiller Rack 48RU** `chiller-rack-in-row`, 1 tile,
frame weight 0) hold one full-height In-Row Chiller. In DC Layout the chiller takes its cooling capacity out of
the hot aisle its row exhausts into, and its power counts in the row's demand.
| `mgx` variant **MGX Rack 48RU (PDU+SidePods)** | same side elements as `network` (PDU bay + sidepod each side, 600 + 2×300 mm = 2 tiles wide); listed under MGX |

Network racks are 600 mm wide. **PDU bays sit inside the rack enclosure** (between the rails and the side
panel), so they add no width: the footprint is the body plus the side elements outside it (sidepods, cable
managers, other). Built-in network racks: **Network Rack 42RU / 48RU** (PDU bays only, 600 mm, 1 tile) and **Network Rack 42RU /
48RU (w/ Sidepods)** (`…-sidepods`; 600 + 2×300 mm sidepods = 1200 mm = 2 × 600 mm tiles). Designs on a plain network
rack that mount devices in a sidepod move to the (w/ Sidepods) template on load; the
footprint view draws PDU bays over the body edges. In-rack cable length counts no distance through a PDU bay
for a sidepod outside it. The former built-in `network-48ru-800` is now `network-48ru-600`; projects are migrated.

Drawing: a space taking any device has a dashed outline, one holding nothing is hatched, others solid.

Empty slots are drawn as dashed boxes inside the element; slots exist only where the user defines them.

## UI

- Sidebar: templates grouped by kind, with a text filter (name, kind, size, side element names);
  New, Duplicate, Delete.
- Canvas: front elevation with side elements drawn to scale (units numbered bottom-up), and a
  top-down footprint showing the rack body and side elements over floor tiles.
- Inspector: all fields; custom properties (editable on built-ins too; manage definitions inline); side elements section with "+ Left" / "+ Right" (pick kind), per-element
  editor, move toward/away from the rack, remove.
- Export SVG.

**Built-in templates cannot be deleted**: ✕ is disabled for them (tooltip "Built-in items cannot be deleted");
only project templates are deleted. Duplicate a built-in to change it. Deleting a custom rack template preserves the last known floor-tile footprint on dependent rack designs, surfaces missing-template warnings in Rack Designer and DC Layout until re-targeted via the Rack Designer `Rack template` selector, and avoids reusing referenced template IDs on subsequent `+ New` creations.
