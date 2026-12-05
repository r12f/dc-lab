# Project folder, project file, and catalog

## Project folder (`dc-lab/project@2`)

A project folder is rooted at an entry file `main.dclab.json` whose sections select JSON data files by glob:

```json
{
  "schema": "dc-lab/project@2",
  "name": "My project",
  "propertyDefs": [],
  "builtinProperties": {},
  "builtinProfiles": {},
  "devices": [
    { "schema": "dc-lab/device@1", "path": "devices/default.json" },
    { "schema": "dc-lab/device@1", "path": "devices/*.json" }
  ],
  "optics": [
    { "schema": "dc-lab/optic@1", "path": "optics/default.json" },
    { "schema": "dc-lab/optic@1", "path": "optics/*.json" }
  ],
  "cables": [
    { "schema": "dc-lab/cable@1", "path": "cables/default.json" },
    { "schema": "dc-lab/cable@1", "path": "cables/*.json" }
  ],
  "rack_frames": [
    { "schema": "dc-lab/rack@1", "path": "rack_frames/default.json" },
    { "schema": "dc-lab/rack@1", "path": "rack_frames/*.json" }
  ],
  "racks": [
    { "schema": "dc-lab/rack-design@1", "path": "racks/default.json" },
    { "schema": "dc-lab/rack-design@1", "path": "racks/*.json" }
  ],
  "items": [
    { "schema": "dc-lab/item@1", "path": "items/default.json" },
    { "schema": "dc-lab/item@1", "path": "items/*.json" }
  ],
  "layouts": [
    { "schema": "dc-lab/layout@2", "path": "layouts/default.json" },
    { "schema": "dc-lab/layout@2", "path": "layouts/*.json" }
  ],
  "topologies": [
    { "schema": "dc-lab/topology@1", "path": "topologies/default.json" },
    { "schema": "dc-lab/topology@1", "path": "topologies/*.json" }
  ]
}
```

### Entry file and sections

`main.dclab.json` holds `schema` (`"dc-lab/project@2"`), `name`, inline project-wide settings (`propertyDefs`,
`builtinProperties`, `builtinProfiles`), and up to eight section arrays of `{ "schema": "...", "path": "<glob>" }`
entries:

| Manifest section | `Project` list | Item schema | Accepted legacy item schemas |
|---|---|---|---|
| `devices` | `devices` | `dc-lab/device@1` | — |
| `optics` | `optics` | `dc-lab/optic@1` | — |
| `cables` | `cableMedia` | `dc-lab/cable@1` | — |
| `rack_frames` | `racks` | `dc-lab/rack@1` | — |
| `racks` | `rackDesigns` | `dc-lab/rack-design@1` | `dc-lab/design@1` |
| `items` | `variants` | `dc-lab/item@1` | — |
| `layouts` | `layouts` | `dc-lab/layout@2` | `dc-lab/layout@1` |
| `topologies` | `topologies` | `dc-lab/topology@1` | — |

New project folders (`newProjectFolder`) and converted projects (`projectToFolder`) emit two entries per section —
`<section>/default.json` followed by `<section>/*.json` — and write each non-empty section's items to
`<section>/default.json`.

### Globs

- Entry `path` values are relative POSIX paths from the folder root.
- `*` and `?` match within a single path segment; `**` matches zero or more directories.
- Absolute paths (`/…`, drive letters), `..` segments, `.` / empty segments, and backslashes (`\`) are reported as
  problems on `main.dclab.json`.
- Files matched by an entry are sorted in Unicode code-point order so match order and "first matched file" are
  identical across operating systems.
- A file matched by multiple entries (such as `devices/default.json` and `devices/*.json`) is read and loaded once
  and belongs to the first entry that matches it.
- `main.dclab.json` itself is never treated as a data file.

### Data files and item → file index

- Each matched data file holds either a single item JSON object (`form: "single"`) or a JSON array of item objects
  (`form: "array"`).
- Every item is checked against its entry's schema (accepting legacy schemas that the section migrates) and
  normalized with the same migrations, topology view reconciliation, and property cleanup as `normalizeProject`.
- Load problems name the offending file: invalid JSON, unknown manifest section keys, invalid globs, item schema
  not matching its entry, and duplicate item IDs within a file or across files (naming both files).
- Loading (`loadProjectFolder`) returns `{ project, folder, problems }`, where `folder` records the manifest, every
  matched file (`text`, `lastModified`, `form`, and item ID order), and a per-section `itemId → filePath` index.
- Renaming an item ID (`renameItemInFolder(folder, section, oldId, newId)`) updates the section index and the file's
  recorded item order so the renamed item stays in place in its original file.

### New-item placement and save rules

`planFolderSave(folder, project)` plans minimal `{ path, text }[]` writes formatted as
`JSON.stringify(value, null, 2) + "\n"` with the same per-item save transforms as `serializeProject` (stripping
derived `passThroughOf` port twins on devices and normalizing `Topology.view`):

- **Existing items** stay in their file; item order within each file is preserved and new items landing in that file
  are appended.
- **New items** go to the first file matched by their section's entries in order. When no existing file matches any
  entry of that section, the target path is derived from the section's first entry by removing each `**/` and
  replacing `*` with `default` (`devices/*.json` → `devices/default.json`).
- **Deleted items** are removed from their file; a file left with zero items is written as `[]` (never deleted).
- **Single-object form** is preserved while a `"single"` file holds one item; if a second item is appended to it,
  the file becomes a JSON array.
- **Minimal writes:** a data file is written only when its items changed and its formatted text differs from what
  was loaded; `main.dclab.json` is written only when `name`, inline settings, or section entries changed.

## Legacy single-file project (`dc-lab/project@1`)

Single-file JSON projects (`*.dclab.json`) use schema `dc-lab/project@1`:

```json
{
  "schema": "dc-lab/project@1",
  "name": "My project",
  "devices": [], "racks": [], "optics": [], "cableMedia": [],
  "variants": [], "rackDesigns": [], "layouts": [], "topologies": [],
  "hiddenBuiltins": [],
  "propertyDefs": [],
  "builtinProperties": {},
  "builtinProfiles": {}
}
```

`projectToFolder(project)` converts a `dc-lab/project@1` project into a `dc-lab/project@2` folder (`main.dclab.json`
plus `<section>/default.json` for every non-empty section).

- **Open** replaces the current project and remembers the chosen file.
- **Save** writes back to the remembered file. With no file yet (new project) Save behaves like Save As.
- **Save As** asks for a file location and name, writes there, and remembers it.
- **⟳ Reload** (next to Open ▾, Ctrl+R): re-reads the open file from disk after editing it outside the app and
  replaces the project with it (no prompt); disabled until a file is open.
- Ctrl+S = Save, Ctrl+Shift+S = Save As, Ctrl+O = Open, Ctrl+R = Reload (Ctrl+Shift+R still reloads the page). The current file name is shown in the top bar.
- File access uses the browser File System Access API (Chrome / Edge). Browsers without it
  (Firefox, Safari) fall back to opening with an upload dialog and saving as a download.
- **Open** is a clean start: the current project (and its unsaved changes) is replaced by the file, with no
  prompt; Save then writes to that file. There is no Import (merge) action.
- The project is never stored in the browser (no `localStorage` autosave): a page reload starts with an empty
  project and the file is opened again (Open / Open ▾ recent). Only the open module tab survives a reload.
  While there are unsaved changes, leaving or reloading the page asks for confirmation.

`hiddenBuiltins` is kept for file compatibility and always loads empty: built-in items cannot be deleted, and
ones hidden by older versions come back.

Older shapes migrate on load (project folders, single-file projects, and standalone item files alike); saving writes
the current shape. E.g. a rack's side element `slots` count becomes the explicit slot list `[{ position, units }]`
computed from the rack's `units` (see [02-racks.md](02-racks.md#slots)); placements keep their slot numbers.

## Custom properties

`propertyDefs[]` defines project-wide custom properties. A definition applies to every device and/or
every rack template as soon as it exists:

| Field | Meaning |
|---|---|
| `id`, `name` | Identity and display name, e.g. `"Lead time"` |
| `appliesTo` | Subset of `["device", "rack", "optic", "cable"]` |
| `type` | `text`, `number`, `boolean`, `select` |
| `options` | Choices for `select` |
| `unit` | Optional unit suffix for `number`, e.g. `"weeks"` |
| `defaultValue` | Value used when an item has none |
| `showInBom` | When true, the property is a BOM column (rack and DC BOM, CSV export) |

Values live on the item: `device.properties[propertyId]` / `rack.properties[propertyId]`. Built-in items
are read-only, so their values are stored in the project under `builtinProperties[itemId]` and merged in
when the item is resolved. Deleting a definition or removing a target from `appliesTo` clears stored
values on items of excluded targets. Exported standalone catalog JSON
(device, rack, optic, cable) includes child vendor `variants` (`Items`), effective custom property values, and
their referenced `propertyDefs` for that item's target; opening a standalone JSON file restores any child `variants`, reconstructs any
missing `propertyDefs` without re-enabling targets excluded by embedded definitions, navigates to the corresponding module, and selects the opened entity.

## Built-in catalog

`src/catalog/<kind>/<id>.json`, one item per file, loaded at build time. Kinds: `devices`, `racks`,
`optics`, `cables` (see [08-optics-cables.md](08-optics-cables.md)).

## Item ids

Ids are lowercase kebab-case. Project items with a built-in id shadow the built-in.
