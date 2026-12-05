# Project folder, project file, and catalog

## Project folder (`dc-lab/project@2`)

A project folder is rooted at an entry file — `main.dclab.yaml` (default) or `main.dclab.json` (having both present is reported as a problem) — whose sections select YAML (`.yaml`, `.yml`) or JSON (`.json`) data files by glob:

```yaml
schema: dc-lab/project@2
name: My project
propertyDefs: []
builtinProperties: {}
builtinProfiles: {}
devices:
  - { schema: dc-lab/device@1, path: devices/default.yaml }
  - { schema: dc-lab/device@1, path: devices/*.yaml }
optics:
  - { schema: dc-lab/optic@1, path: optics/default.yaml }
  - { schema: dc-lab/optic@1, path: optics/*.yaml }
cables:
  - { schema: dc-lab/cable@1, path: cables/default.yaml }
  - { schema: dc-lab/cable@1, path: cables/*.yaml }
rack_frames:
  - { schema: dc-lab/rack@1, path: rack_frames/default.yaml }
  - { schema: dc-lab/rack@1, path: rack_frames/*.yaml }
racks:
  - { schema: dc-lab/rack-design@1, path: racks/*.yaml }
items:
  - { schema: dc-lab/item@1, path: items/default.yaml }
  - { schema: dc-lab/item@1, path: items/*.yaml }
layouts:
  - { schema: dc-lab/layout@2, path: layouts/*.yaml }
topologies:
  - { schema: dc-lab/topology@1, path: topologies/*.yaml }
```

### Entry file and sections

`main.dclab.yaml` (or legacy `main.dclab.json`) holds `schema` (`"dc-lab/project@2"`), `name`, inline project-wide settings (`propertyDefs`, `builtinProperties`, `builtinProfiles`), and up to eight section arrays of `{ schema, path }` entries:

| Manifest section | Layout | `Project` list | Schema | Accepted legacy schemas |
|---|---|---|---|---|
| `devices` | Multi-item | `devices` | `dc-lab/device@1` | — |
| `optics` | Multi-item | `optics` | `dc-lab/optic@1` | — |
| `cables` | Multi-item | `cableMedia` | `dc-lab/cable@1` | — |
| `rack_frames` | Multi-item | `racks` | `dc-lab/rack@1` | — |
| `items` | Multi-item | `variants` | `dc-lab/item@1` | — |
| `racks` | Per-design | `rackDesigns` | `dc-lab/rack-design@1` | `dc-lab/design@1` |
| `layouts` | Per-design | `layouts` | `dc-lab/layout@2` | `dc-lab/layout@1` |
| `topologies` | Per-design (raw DSL) | `topologies` | `dc-lab/topology@1` | — |

Data files and the entry file are read by extension (`.yaml`, `.yml`, `.json`). Existing files keep their format when rewritten; newly created files are `.yaml` (written with `stringifyYamlData`, or raw topology DSL text for `topologies`).

New project folders (`newProjectFolder`) and converted projects (`projectToFolder`) emit `main.dclab.yaml` with:
- multi-item sections (`devices`, `optics`, `cables`, `rack_frames`, `items`): `<section>/default.yaml` followed by `<section>/*.yaml`, writing each non-empty section's items to `<section>/default.yaml`;
- per-design sections (`racks`, `layouts`, `topologies`): one entry `<section>/*.yaml`, writing each design to `<section>/<id>.yaml`.

### Globs

- Entry `path` values are relative POSIX paths from the folder root.
- `*` and `?` match within a single path segment; `**` matches zero or more directories.
- Absolute paths (`/…`, drive letters), `..` segments, `.` / empty segments, and backslashes (`\`) are reported as
  problems on the entry file.
- Files matched by an entry are sorted in Unicode code-point order so match order and "first matched file" are
  identical across operating systems.
- A file matched by multiple entries (such as `devices/default.yaml` and `devices/*.yaml`) is read and loaded once
  and belongs to the first entry that matches it.
- Entry files (`main.dclab.yaml` and `main.dclab.json`) are never treated as data files.

### Data files and item → file index

- **Multi-item data files** (`devices`, `optics`, `cables`, `rack_frames`, `items`) store a file-level object `{ schema: <section schema>, items: [ ... ] }`, where individual entries in `items` carry no `schema`. Legacy forms — a bare item object or an array of item objects each carrying `schema` — still load and are rewritten in the `{ schema, items }` form (keeping the file's `.yaml` / `.yml` / `.json` format) when that file is saved.
- **Per-design data files** (`racks`, `layouts`, `topologies`) store one design per file named `<id>.yaml` (or `.yml` / `.json`):
  - The design's `id` is the file name without extension; the `id` field is not written. On load, a file carrying an `id` differing from its file stem is reported as a problem, and two files with the same stem in one section are reported as a duplicate-id problem naming both files.
  - `racks` and `layouts` files carry `schema` once at the top of the file.
  - `topologies` files contain exactly the topology YAML DSL source (with `schema`, `name`, `view`, `bom` inline): loading sets `id = <file stem>` and `source = <file text>`, and saving writes `source` byte-for-byte.
  - Legacy multi-design files (such as `racks/default.json`) and legacy JSON-wrapped topology files still load; on Save each design is written to its own `<dir>/<id>.yaml` file and the legacy file is deleted once empty.
- Every file's `schema` is checked against its entry's schema (accepting legacy schemas that the section migrates); mismatches are reported as problems naming the file. Loaded items are normalized with the same migrations, topology view reconciliation, and property cleanup as `normalizeProject`.
  Standalone catalog exports (`dc-lab/device@1`, `dc-lab/rack@1`, `dc-lab/optic@1`, `dc-lab/cable@1`) placed into a
  section folder may include bundled `variants`, `properties`, and `propertyDefs`; loading extracts their child items
  into `variants` and merges their `propertyDefs` into the project, and saving writes clean catalog records alongside
  `items/` and the entry manifest.
- Load problems name the offending file: missing or conflicting entry files (`main.dclab.yaml` and `main.dclab.json` both present), invalid YAML/JSON, unknown manifest section keys, invalid globs, file or item schema not matching its entry, per-design `id` mismatch with file name, and duplicate item IDs / stems within a file or across files (naming both files).
- Loading (`loadProjectFolder`) returns `{ project, folder, problems }`, where `folder` records the entry path, manifest, every matched file (`text`, `lastModified`, `format`, `form`, and item ID order), and a per-section `itemId → filePath` index.
- Renaming an item ID (`renameItemInFolder(folder, section, oldId, newId)`) keeps multi-item entries in place in their original file and slot; for per-design sections (`racks`, `layouts`, `topologies`), the file name is the id so saving writes `<dir>/<newId>.yaml` and deletes the old file (while Undo restores the original file binding).
- Every item inspector (`devices.right.source`) shows a read-only `Source:` line backed by this index and the new-item
  rule: `Source: <path>` for an item loaded from or saved to the bound folder, `Source: <target> (new)` for an unsaved
  item in a bound folder, `Source: Built-in` for built-in catalog items, and `Source: Not saved yet` when the project
  is not bound to a folder (new project before first save or opened legacy / standalone JSON file). An untouched
  `Generic` item synthesized from a catalog item type (with no `dc-lab/item@1` entry in `variants`) inherits its item
  type's `Source:`.

### New-item placement and save rules

`planFolderSave(folder, project)` returns `{ writes, deletes }` — the minimal file writes (`{ path, text }[]`) and file deletions (`string[]`) needed to save `project` into `folder`, applying the same per-item save transforms as `serializeProject` (stripping derived `passThroughOf` port twins on devices and normalizing `Topology` `view:` blocks):

- **Multi-item sections** (`devices`, `optics`, `cables`, `rack_frames`, `items`):
  - **Existing items** stay in their file; item order within each file is preserved and new items landing in that file are appended.
  - **New items** go to the first file matched by their section's entries in order. When no existing file matches any entry of that section, the target path is derived from the section's first entry by removing each `**/` and replacing `*` with `default` (`devices/*.yaml` → `devices/default.yaml`).
  - **Deleted items** are removed from their file; a file left with zero items is rewritten as `{ schema, items: [] }` (never deleted).
  - **File form & format:** any rewritten multi-item file uses `{ schema, items }` with no per-item `schema`, preserving the file's existing format (`.yaml`/`.yml` → YAML, `.json` → JSON).
- **Per-design sections** (`racks`, `layouts`, `topologies`):
  - **Existing designs** stay in their per-design file (preserving format on rewrite, omitting `id`; topology YAML files are written byte-for-byte from `source`).
  - **New designs** are written to `<directory of the section's first entry>/<id>.yaml`.
  - **Deleted designs** add their file to `deletes`.
  - **Renamed designs** write `<directory of the section's first entry>/<newId>.yaml` and add the old file to `deletes`.
  - **Legacy multi-design / JSON-wrapped files** split their live designs into individual `<dir>/<id>.yaml` files on Save (updating section globs on the manifest if needed to match `*.yaml`) and add the legacy file to `deletes`.
- **Minimal writes & deletes:** a folder already in this layout produces 0 writes and 0 deletes when nothing changed; a data file is written only when its items changed and its formatted text differs from what was loaded; the entry manifest (`main.dclab.yaml` or `main.dclab.json`) is written in its existing format only when `name`, inline settings, or section entries changed.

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

`projectToFolder(project)` converts a `dc-lab/project@1` project into a YAML `dc-lab/project@2` folder (`main.dclab.yaml`, `<section>/default.yaml` for non-empty multi-item sections, and `<section>/<id>.yaml` for every rack design, layout, and topology).

## Opening, saving, reloading, and browser support

- **New** starts an empty `dc-lab/project@2` folder in memory (`newProjectFolder`); the first **Save** asks for a folder.
- **Open** (`Ctrl+O`, or **Open ▾ › Open folder…**) picks a project folder, replaces the current project (clean start, no
  prompt), binds the folder, and remembers its directory handle in IndexedDB. A folder without `main.dclab.yaml` or
  `main.dclab.json` shows an error message without replacing the open project; if the entry manifest cannot be parsed or
  fails `dc-lab/project@2` manifest validation, DC Lab shows the manifest load problems without replacing the open
  project or binding the folder. When the entry manifest is valid, any data-file load problems (`file` + `message`) are
  shown together in one dialog while the project opens with the items that loaded.
- **Open ▾ › Open file…** opens a legacy `dc-lab/project@1` file or standalone item JSON (`dc-lab/device@1`,
  `dc-lab/rack@1`, `dc-lab/optic@1`, `dc-lab/cable@1`, etc.) without binding a folder. **Save** on an opened
  `dc-lab/project@1` or standalone item file behaves like **Save As** (folder picker + `projectToFolder`), converting
  and binding the project to the chosen folder.
- **Open ▾ › Recent** keeps up to 10 recently used project folders (`FileSystemDirectoryHandle`) and legacy
  `dc-lab/project@1` files (`FileSystemFileHandle`) in IndexedDB, newest first.
- **Save** (`Ctrl+S`) applies `planFolderSave(folder, project)` — writing changed and newly created files first
  (creating missing subdirectories as needed), then removing files in `deletes` (pruning emptied subdirectories) — and
  updates `folder` metadata to reflect the new file set, texts, and `lastModified` timestamps. Before writing or
  deleting, every file about to be written or deleted whose on-disk `lastModified` differs from the loaded one is listed
  in the conflict dialog (**Reload** to re-open the folder, **Overwrite**, **Cancel**). With no bound folder yet,
  **Save** behaves like **Save As**.
- **Save As** (`Ctrl+Shift+S`) picks a folder and writes the whole project (`projectToFolder` or the current manifest,
  without applying source-folder deletes). If the destination folder already contains `main.dclab.yaml`,
  `main.dclab.json`, or matched project data files, DC Lab asks for confirmation before overwriting, writes the new
  project files, removes any prior matched project data files not part of the newly saved project, and binds to the new
  folder.
- **⟳ Reload** (next to `Open ▾`, `Ctrl+R`, while `Ctrl+Shift+R` still reloads the page): re-reads the bound project
  folder from disk (re-evaluating all globs so files added, edited, or removed outside the app appear) and replaces the
  project with it (no prompt) when the entry manifest (`main.dclab.yaml` or `main.dclab.json`) is valid, or surfaces
  the error without replacing the open project or updating the bound folder baseline when the entry manifest is missing,
  unreadable, or invalid; disabled until a writable folder is open. The bound folder name is shown in the top bar.
- **Browser support:** Chrome and Edge use the File System Access API (`showDirectoryPicker({ mode: 'readwrite' })` and
  `showOpenFilePicker`). Firefox and Safari open folders read-only via `<input type="file" webkitdirectory>` (and single
  JSON files via `<input type="file">`); **Save** and **Save As** are disabled with the tooltip
  `Saving a project folder needs Chrome or Edge`.
- The project is never stored in the browser (no `localStorage` autosave): a page reload starts with an empty
  project and the folder or file is opened again (`Open` / `Open ▾`). Only the open module tab survives a reload.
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
