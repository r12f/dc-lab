# Project folder

> Folder layout, entry manifest, glob loading, minimal save planning, browser persistence, and legacy imports · Level: project · UI: `shell.topbar.project`, `shell.topbar.open-menu`, `shell.topbar.conflict-dialog`, `devices.right.source` (see [`spec/app/ui-map.md`](../app/ui-map.md))

## Concepts

A DC Lab project on disk is a **project folder** (`dc-lab/project@2`) rooted at an entry manifest — `main.dclab.json` by default, or `main.dclab.yaml`. The manifest stores project-wide metadata (`name`, `propertyDefs`, `builtinProperties`) and up to eight **sections**, each listing `{ schema, path }` glob entries that select data files inside the folder.

Sections split into two layouts:

- **Multi-item sections** (`devices`, `optics`, `cables`, `rack_frames`, `items`): each data file holds `{ schema, items: [...] }` where entries inside `items` carry no per-item `schema`.
- **Per-design sections** (`racks`, `layouts`, `topologies`): one design per file named `<id>.json` for `racks` and `layouts` (existing `.yaml`/`.yml` files stay supported) and `<id>.yaml` for `topologies`. The file stem is the design's `id` and is omitted from the file body. Topology files are raw topology YAML DSL text.

Example project folder:

```text
my-cluster/
├── main.dclab.json
├── devices/
│   └── default.json              # { schema: dc-lab/device@1, items: [...] }
├── racks/
│   ├── compute-rack.json         # schema: dc-lab/rack-design@1  (id = "compute-rack")
│   └── leaf-rack.json            # schema: dc-lab/rack-design@1  (id = "leaf-rack")
├── layouts/
│   └── dc1.json                  # schema: dc-lab/layout@2       (id = "dc1")
└── topologies/
    └── fabric-32plane.yaml       # complete topology YAML DSL  (id = "fabric-32plane")
```

Example `main.dclab.json`:

```json
{
  "schema": "dc-lab/project@2",
  "name": "My cluster",
  "propertyDefs": [],
  "builtinProperties": {},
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
    { "schema": "dc-lab/rack-design@1", "path": "racks/*.json" }
  ],
  "items": [
    { "schema": "dc-lab/item@1", "path": "items/default.json" },
    { "schema": "dc-lab/item@1", "path": "items/*.json" }
  ],
  "layouts": [
    { "schema": "dc-lab/layout@2", "path": "layouts/*.json" }
  ],
  "topologies": [
    { "schema": "dc-lab/topology@1", "path": "topologies/*.yaml" }
  ]
}
```

## Data model

### Entry manifest (`dc-lab/project@2`)

Schema ID: `dc-lab/project@2` (`PROJECT_FOLDER_SCHEMA` in `src/domain/project/types.ts`).

| Field | Type | Required | Default | Meaning |
|---|---|---|---|---|
| `schema` | `'dc-lab/project@2'` | yes | — | Manifest schema identifier. |
| `name` | `string` | no | `'Untitled project'` | Display name of the project. |
| `propertyDefs` | `PropertyDef[]` | no | `[]` | Project-wide custom property definitions. |
| `builtinProperties` | `Record<string, Record<string, PropertyValue>>` | no | `{}` | Custom property values for built-in racks, optics, cables, and their Generic items, keyed by item ID (or `<id>--generic`). Legacy device entries migrate into matching project devices' Generic items on load or report `unknown-device` if absent. |
| `builtinProfiles` | `Record<string, BuiltinProfiles>` | no | `{}` | Legacy-only field accepted on load: entries matching a device in `project.devices` fold into that device's `breakoutProfiles`/`defaultProfileId`; absent devices are dropped with an `unknown-device` problem. Omitted when empty on save. |
| `devices` | `FolderSectionEntry[]` | no | `[]` | Multi-item section selecting `dc-lab/device@1` files (`Project.devices`). |
| `optics` | `FolderSectionEntry[]` | no | `[]` | Multi-item section selecting `dc-lab/optic@1` files (`Project.optics`). |
| `cables` | `FolderSectionEntry[]` | no | `[]` | Multi-item section selecting `dc-lab/cable@1` files (`Project.cableMedia`). |
| `rack_frames` | `FolderSectionEntry[]` | no | `[]` | Multi-item section selecting `dc-lab/rack@1` files (`Project.racks`). |
| `racks` | `FolderSectionEntry[]` | no | `[]` | Per-design section selecting `dc-lab/rack-design@1` files (`Project.rackDesigns`). |
| `items` | `FolderSectionEntry[]` | no | `[]` | Multi-item section selecting `dc-lab/item@1` files (`Project.variants`). |
| `layouts` | `FolderSectionEntry[]` | no | `[]` | Per-design section selecting `dc-lab/layout@2` files (`Project.layouts`). |
| `topologies` | `FolderSectionEntry[]` | no | `[]` | Per-design section selecting `dc-lab/topology@1` files (`Project.topologies`). |

### `FolderSectionEntry`

| Field | Type | Required | Default | Meaning |
|---|---|---|---|---|
| `schema` | `string` | yes | — | Expected schema ID for files matched by `path` (must be allowed for the section; see [`schemas.md`](schemas.md)). |
| `path` | `string` | yes | — | Relative POSIX glob pattern from the project folder root. |

### Section-to-project mapping

| Manifest section | File layout | `Project` list key | Default entries (`newProjectFolder` / `projectToFolder`) |
|---|---|---|---|
| `devices` | Multi-item | `devices` | `devices/default.json`, `devices/*.json` |
| `optics` | Multi-item | `optics` | `optics/default.json`, `optics/*.json` |
| `cables` | Multi-item | `cableMedia` | `cables/default.json`, `cables/*.json` |
| `rack_frames` | Multi-item | `racks` | `rack_frames/default.json`, `rack_frames/*.json` |
| `racks` | Per-design | `rackDesigns` | `racks/*.json` |
| `items` | Multi-item | `variants` | `items/default.json`, `items/*.json` |
| `layouts` | Per-design | `layouts` | `layouts/*.json` |
| `topologies` | Per-design (raw DSL) | `topologies` | `topologies/*.yaml` |

### `PropertyDef` (inline in manifest)

| Field | Type | Required | Default | Meaning |
|---|---|---|---|---|
| `id` | `string` | yes | — | Unique kebab-case property identifier. |
| `name` | `string` | yes | — | Display name (e.g. `"Lead time"`). |
| `appliesTo` | `PropertyTarget[]` | yes | `[]` | Subset of `['device', 'rack', 'optic', 'cable']`. |
| `type` | `'text' \| 'number' \| 'boolean' \| 'select'` | yes | `'text'` | Value type. |
| `options` | `string[]` | no | — | Allowed choices when `type === 'select'` (stripped for other types). |
| `unit` | `string` | no | — | Optional unit suffix when `type === 'number'` (stripped for other types). |
| `defaultValue` | `string \| number \| boolean` | no | — | Fallback value when an item has no explicit value (dropped if invalid for `type`/`options`). |
| `showInBom` | `boolean` | yes | `false` | When `true`, renders as a BOM column in Rack Designer, DC Layout, Topo Builder, and CSV exports. |

### `BuiltinProfiles` (legacy manifest field)

| Field | Type | Required | Default | Meaning |
|---|---|---|---|---|
| `breakoutProfiles` | `BreakoutProfile[]` | yes | — | Breakout profiles folded into a matching project device on load. |
| `defaultProfileId` | `string` | no | — | Active default profile ID folded into a matching project device on load. |

### `ProjectFolder` (in-memory runtime index)

Returned by `loadProjectFolder(dir)`, `newProjectFolder()`, and `projectToFolder(project)`:

| Field | Type | Required | Default | Meaning |
|---|---|---|---|---|
| `entryPath` | `string` | yes | `'main.dclab.json'` | Manifest path on disk (`main.dclab.json` or `main.dclab.yaml`). |
| `manifest` | `FolderManifest` | yes | — | Parsed manifest metadata and section entries. |
| `manifestText` | `string` | no | — | Exact text of the entry file as loaded or last written. |
| `files` | `FolderMatchedFile[]` | yes | `[]` | Every matched data file with `path`, `section`, `entryIndex`, `text`, `lastModified`, `format` (`'yaml' \| 'json'`), `form` (`'items' \| 'design' \| 'topology' \| 'single' \| 'array'`), and `itemIds[]`. |
| `unreadableFiles` | `FolderUnreadableFile[]` | no | — | Matched data files on disk that failed to load (with `path`, `section`, `entryIndex`, and optional `lastModified`), so new multi-item entries avoid overwriting them and Save warns accurately if a write must target them. |
| `itemFiles` | `Record<FolderSection, Record<string, string>>` | yes | empty maps | Per-section `itemId -> filePath` index backing minimal saves and the inspector `Source:` line. |

### Legacy single-file project (`dc-lab/project@1`)

Schema ID: `dc-lab/project@1` (`PROJECT_SCHEMA` in `src/domain/project/types.ts`). Loaded via `Open ▾` -> `Open file…` (`parseOpenedFile`); converted to a JSON project folder (with YAML topologies) by `projectToFolder(project)` on `Save` or `Save As`.

| Field | Type | Required | Default | Meaning |
|---|---|---|---|---|
| `schema` | `'dc-lab/project@1'` | yes | — | Legacy single-file project schema ID. |
| `name` | `string` | no | `'Untitled project'` | Project name. |
| `devices`, `racks`, `optics`, `cableMedia`, `variants`, `rackDesigns`, `layouts`, `topologies` | arrays | no | `[]` | All project entities in one JSON document. |
| `hiddenBuiltins` | `string[]` | no | `[]` | Legacy field kept for compatibility; always normalized to `[]`. |
| `propertyDefs` | `PropertyDef[]` | no | `[]` | Custom property definitions. |
| `builtinProperties` | `Record<string, Record<string, PropertyValue>>` | no | `{}` | Custom property values on built-in racks, optics, and cables (legacy device keys migrate on load). |
| `builtinProfiles` | `Record<string, BuiltinProfiles>` | no | `{}` | Legacy breakout profile overrides on devices (folded into matching project devices or dropped with a problem on load). |

## Rules

### Entry manifest validation (`loadProjectFolder`)

1. **Single entry file**: A folder must contain exactly one of `main.dclab.json` or `main.dclab.yaml`.
   - Both present (`duplicate-manifest`): `Both main.dclab.yaml and main.dclab.json are present; keep only one entry file`
   - Neither present (`missing-manifest`): `main.dclab.json: entry file not found` (browser open surfaces: `No main.dclab.json or main.dclab.yaml found in "<folderName>".`)
   - Unreadable entry (`missing-manifest`): `<entryPath>: failed to read entry file (<err>)`
2. **Manifest syntax and shape**: The entry file is parsed by extension (`.yaml` -> `parseYamlData`, `.json` -> `JSON.parse`) and must be a plain object with `schema === "dc-lab/project@2"`.
   - Syntax error (`invalid-yaml` / `invalid-json`): `<entryPath>: invalid YAML (<err>)` / `<entryPath>: invalid JSON (<err>)`
   - Non-object (`invalid-manifest`): `<entryPath>: expected an object`
   - Wrong schema (`schema-mismatch`): `<entryPath>: expected schema "dc-lab/project@2", got "<val>"`
3. **Manifest metadata types**:
   - `name` non-string (`invalid-manifest`): `<entryPath>: "name" must be a string`
   - `propertyDefs` non-array (`invalid-manifest`): `<entryPath>: "propertyDefs" must be an array`; bad item: `<entryPath>: invalid entry in "propertyDefs"`
   - `builtinProperties` non-object (`invalid-manifest`): `<entryPath>: "builtinProperties" must be an object`; bad entry: `<entryPath>: "builtinProperties.<itemId>" must be an object`
   - `builtinProfiles` non-object (`invalid-manifest`): `<entryPath>: "builtinProfiles" must be an object`; bad entry: `<entryPath>: "builtinProfiles.<itemId>" must be a valid profile object`
4. **Known sections only**: Every top-level key other than `schema`, `name`, `propertyDefs`, `builtinProperties`, `builtinProfiles` must be one of the eight section names (`devices`, `optics`, `cables`, `rack_frames`, `racks`, `items`, `layouts`, `topologies`). Note that `hiddenBuiltins` is not a manifest key in `project@2` and triggers `unknown-section`.
   - Unknown key (`unknown-section`): `<entryPath>: unknown section "<key>"`
   - Section not an array (`invalid-manifest`): `<entryPath>: section "<key>" must be an array of { schema, path } entries`
   - Entry missing string `schema` or `path` (`invalid-manifest`): `<entryPath>: invalid entry in section "<key>" (expected { schema, path })`
   - Disallowed entry schema (`schema-mismatch`): `<entryPath>: entry schema "<schema>" does not match section "<key>"`
5. **Manifest problems abort open/reload**: `hasManifestProblem(problems)` returns `true` when any fatal manifest problem (`missing-manifest`, `duplicate-manifest`, `invalid-json`, `invalid-yaml`, `invalid-manifest`, `unknown-section`, `invalid-glob`, `schema-mismatch`) targets `main.dclab.yaml` or `main.dclab.json`. In the browser, fatal manifest problems keep the currently open project and bound folder baseline untouched and open `FolderProblemsDialog` with: `"<folderName>" could not be loaded because <manifestFile> is invalid. The current project was kept unchanged.` Non-fatal `unknown-device` migration problems (dropped legacy `builtinProfiles` or device `builtinProperties`) still open the project and surface in `FolderProblemsDialog`.

### Glob matching (`src/domain/project/glob.ts`)

6. **Valid relative POSIX globs**: `validateFolderGlob(pattern)` rejects invalid patterns and reports `<entryPath>: invalid glob "<pattern>" in section "<key>" (<reason>)` (`invalid-glob`) with exact reasons:
   - `empty path`
   - `backslashes are not allowed`
   - `absolute paths are not allowed` (leading `/` or Windows drive prefix `[A-Za-z]:`)
   - `empty path segment` (e.g. `devices//default.json` or trailing `/`)
   - `parent directory ".." is not allowed`
   - `dot segment "." is not allowed`
7. **Wildcard semantics**: `*` matches zero or more characters within one segment; `?` matches one Unicode code point within one segment; `**` matches zero or more directory segments (trailing `**` requires at least one file segment).
8. **Deterministic ordering and ownership**: Matched files per entry are sorted in Unicode code-point order (`compareFolderPaths`), independent of OS or locale. A file matched by multiple entries (e.g. `devices/default.json` and `devices/*.json`) is read once and belongs to the first matching entry. Entry files (`main.dclab.json`, `main.dclab.yaml`) never match data globs, and `.git` directories are skipped during directory walks.

### Data file loading (`loadProjectFolder`)

9. **Supported extensions**: Data files must end with `.yaml`, `.yml`, or `.json` (case-insensitive). Otherwise (`invalid-data-file`): `<filePath>: unsupported file format (expected .yaml, .yml, or .json)`.
10. **Multi-item sections** (`devices`, `optics`, `cables`, `rack_frames`, `items`):
    - Canonical form (`form: 'items'`): `{ schema, items: [...] }` where file-level `schema` matches the entry and items omit `schema` (an item-level `schema`, if present, must also match). Non-array `items` reports `<filePath>: "items" must be an array`.
    - Legacy forms still load: a bare item object (`form: 'single'`) or a JSON/YAML array of item objects (`form: 'array'`), each carrying `schema`.
    - Non-object/non-array root (`invalid-data-file`): `<filePath>: expected { schema, items }, an item object, or an array of items`.
    - Each item must be a plain object (`<filePath>: item must be an object`) with a non-empty string `id` (`missing-id`: `<filePath>: item is missing a non-empty string "id"`).
11. **Per-design sections (`racks`, `layouts`)**:
    - Canonical form (`form: 'design'`): single design object with top-level `schema`; `id` is derived from the file name stem without extension and omitted on save.
    - Empty stem (`missing-id`): `<filePath>: file name stem is empty`.
    - Conflicting explicit `id` (`id-mismatch`): `<filePath>: item id "<id>" does not match file name "<stem>"`.
    - Legacy multi-design files (bare array or `{ schema, items: [...] }`) load with `form: 'array'` and split into `<dir>/<id>.json` on save.
    - Bad root (`invalid-data-file`): `<filePath>: expected a design object or array of designs`.
12. **Per-design topologies (`topologies`)**:
    - Canonical form (`form: 'topology'`): `.yaml`/`.yml` file containing the complete topology YAML DSL (`schema: dc-lab/topology@1`, `name`, `device_set_groups`, `topo`, `view`, `bom`). Loading sets `id = <file stem>` and `source = <file text>`.
    - Stem mismatch (`id-mismatch`): `<filePath>: item id "<id>" does not match file name "<stem>"`.
    - Legacy YAML-wrapped `{ schema, id, source }` objects (`form: 'single'`), YAML arrays (`form: 'array'`), and legacy `.json` topology files still load and migrate to per-design `.yaml` DSL files on save.
13. **Duplicate IDs**: Within any section, duplicate IDs or duplicate stems (e.g. `foo.yaml` and `foo.json`) keep the first definition and report `duplicate-id`:
    - Same file: `Duplicate id "<id>" within <filePath>`
    - Across files: `Duplicate id "<id>" in <filePath> (already defined in <firstFile>)`
14. **Embedded standalone catalog bundles**: If a standalone catalog export (`dc-lab/device@1`, `dc-lab/rack@1`, `dc-lab/optic@1`, `dc-lab/cable@1`) carrying `variants`, `properties`, `propertyDefs`, `vendor`, or `model` is placed in a catalog section folder, loading extracts child items into `project.variants` and reconciles `propertyDefs` into the project. Saving rewrites clean catalog records alongside `items/` and the entry manifest.
15. **Non-fatal data problems**: When the entry manifest is valid, valid items still load and data-file problems open `FolderProblemsDialog` with: `"<folderName>" opened with <N> problem(s). Valid items were loaded; problematic entries were skipped.`

### Minimal save planning (`planFolderSave`) and renames

16. **Multi-item save rules**:
    - Existing items stay in their indexed file in original order; new items targeting that file are appended.
    - New items go to the first valid file matched by the section's manifest entries in order. If no valid file matches, the target path is derived from the first valid entry via `defaultPathForGlob(pattern)` (strip `**/`, replace trailing `/**` with `/default.json`, replace `*` and `?` with `default`; e.g. `devices/*.json` -> `devices/default.json`). When that derived path is occupied by an unreadable file from `unreadableFiles`, DC Lab avoids overwriting it by selecting the next unused path matched by a manifest entry (such as `default-2.json`, `default-3.json`, or a later entry) before falling back to the first entry's path if no alternative matches.
    - Deleted items are removed from their file; an emptied multi-item file is rewritten as `{ schema, items: [] }` and never deleted.
    - Rewritten multi-item files always use `{ schema, items }` without per-item `schema`, preserving the file's format (`.json` -> 2-space JSON with trailing newline, `.yaml`/`.yml` -> YAML via `stringifyYamlData`).
17. **Per-design save rules**:
    - Existing native per-design files stay at their path (omitting `id`; preserving `.json`/`.yaml` format; topologies written byte-for-byte from `normalizeTopology(t).source`).
    - New designs write to `<directoryForGlob(firstEntry)>/<id>.json` for `racks` and `layouts`, or `<directoryForGlob(firstEntry)>/<id>.yaml` for `topologies` (appending `<dir>/*.json` or `<dir>/*.yaml` to the manifest section if no existing glob matches it).
    - Deleted designs add their file path to `deletes`.
    - Renamed designs write `<dir>/<newId>.json` (or `<dir>/<newId>.yaml` for `topologies`) and add the old file to `deletes`.
    - Legacy multi-design or JSON-wrapped per-design files split live designs into individual `<dir>/<id>.json` files (or `<dir>/<id>.yaml` for `topologies`) and add the legacy file to `deletes`.
18. **Zero-diff idempotence**: An unmodified folder in the current layout yields `0` writes and `0` deletes. A data file is emitted only when its serialized baseline changed and its formatted text differs from the loaded text. The entry manifest is emitted only when `name`, `propertyDefs`, `builtinProperties`, `builtinProfiles`, or section entries changed (or was not yet on disk).
19. **Item ID validation and cascading renames** (`src/domain/project/rename.ts`):
    - Design IDs (`rackDesigns`, `layouts`, `topologies`) must match `/^[a-z0-9]+(?:-[a-z0-9]+)*$/`.
    - Exact validation errors from `validateProjectItemId`:
      - `Id cannot be empty`
      - `Id must be lowercase kebab-case (a-z, 0-9, hyphens)`
      - `Id "<newId>" is already in use`
    - Renaming a `RackDesign` cascades to `layouts[].assignments[].designId` and lossless `topologies[].source` `rack_design` references. Renaming multi-item entries keeps them in their original file and slot (`renameItemInFolder`); `Undo`/`Redo` restores both the project and the folder index.
20. **Reserved IDs** (`src/domain/project/reserved-ids.ts`): `+ New` and `Duplicate` never reuse IDs still referenced anywhere in the project (including `topologies[].source` `device_type`, `rack_design`, `optic`, `cable` even while YAML is mid-edit, `rackDesigns[].templateId`, placements, cables, and layout assignments).

### Browser open, save, reload, conflict, and overwrite rules

21. **New project**: Prompts `Discard unsaved changes to the current project?` only when `dirty` (`project !== savedProject`). Creates an empty `newProjectFolder()` in memory with no bound folder.
22. **Open folder (`Ctrl+O`) and Reload (`Ctrl+R`)**: When the entry manifest is valid and `dirty` (`project !== savedProject`) is `true`, prompt `Discard unsaved changes to the current project?` before replacing the active project. Declining keeps the current project, dirty state, and undo history untouched. When clean (or after choosing **Reload** in `SaveConflictDialog`), replace immediately. `Reload` re-walks the directory handle so external edits, additions, or deletions appear. It stays disabled until a Chromium directory handle is bound (`Open a project folder first`). `Ctrl+Shift+R` still reloads the browser page.
23. **Open file (`Open ▾` -> `Open file…`)**: Opens a legacy `dc-lab/project@1` JSON file or standalone catalog/design JSON file without binding a folder. When `dirty` is `true`, prompts `Discard unsaved changes to the current project?` after parsing succeeds and before replacing the active project. Selecting a `main.dclab.yaml` or `main.dclab.json` manifest throws: `<fileName> is a project folder entry file — use Open to open its folder.` Standalone YAML item files are not supported by `Open file…` (`parseOpenedFile` parses JSON). Opening a standalone item navigates to its module tab and selects the opened entity.
24. **Recent list**: IndexedDB (`dc-lab` / `recent-files`) keeps up to `MAX_RECENT = 10` handles (`FileSystemDirectoryHandle` and `dc-lab/project@1` `FileSystemFileHandle`), newest first. Opening a valid recent folder or file prompts `Discard unsaved changes to the current project?` when `dirty` is `true` before replacing the active project. Selecting a missing entry alerts `<name> no longer exists; removed from the recent list.` and drops it without a discard prompt. Standalone item JSON files are not kept in Recent.
25. **Save (`Ctrl+S`) and conflict detection**: With no bound folder, `Save` delegates to `Save As`. Otherwise, before writing or deleting, DC Lab checks on-disk `lastModified` for every path in `writes` and `deletes` (deleting a file already missing on disk is not a conflict). Any file modified outside DC Lab since load, or any planned write targeting a still-present file from `unreadableFiles` (when no alternative manifest path exists or a per-design ID collides with an unreadable file), opens `SaveConflictDialog` (`Files changed on disk`, `Unreadable files on disk`, or `Files changed or unreadable on disk`) with **Cancel**, **Reload**, and **Overwrite**. Unreadable files that did not change since load are reported as unreadable rather than externally modified, warning that **Overwrite** discards any unread content on disk. Writes flush first (creating missing subdirectories), then `deletes` remove files and prune emptied subdirectories.
26. **Save As (`Ctrl+Shift+S`) and overwrite pruning**: Picks a target folder via `showDirectoryPicker({ mode: 'readwrite' })`. If the current folder already has manifest sections, `Save As` preserves its manifest format and active file layout (stripping disk baselines so all active files are emitted); otherwise it converts via `projectToFolder(project)`. If the target contains `main.dclab.yaml` or `main.dclab.json`, DC Lab prompts: `"<name>" already contains <entryPath>. Overwrite existing project files?` If no entry exists but matched data files exist, it prompts: `"<name>" already contains project data files. Overwrite existing project files?` On confirmation, `planFolderOverwrite` removes stale matched data files and any superseded entry file (e.g. switching between `main.dclab.json` and `main.dclab.yaml`).
27. **Browser capability fallback**: Chrome and Edge use `fsAccessGateway` (`canWriteBack: true`). Firefox and Safari use `fallbackGateway` (`<input type="file" webkitdirectory>` and `<input type="file">`, `canWriteBack: false`), disabling **Save** and **Save As** with tooltip `Saving a project folder needs Chrome or Edge`.
28. **No browser project storage**: Page reload starts with a clean empty project (`savedProject === project`, `dirty === false`). While `dirty` is `true`, a `beforeunload` handler prompts before leaving or reloading.

## UI

| Canonical path | Behavior |
|---|---|
| `shell.topbar.project` | Editable project `name` input, bound folder name (or `unsaved`) with `•` dirty indicator, **New**, **Open** (`Ctrl+O`), **⟳ Reload** (`Ctrl+R`), **Save** (`Ctrl+S`), and **Save As** (`Ctrl+Shift+S`). All shortcuts and the `beforeunload` guard remain active while the canvas is maximized. |
| `shell.topbar.open-menu` | `Open ▾` dropdown with **Open folder…**, **Open file…** (`.json`), and the **Recent** list (up to 10 folders/files with timestamps and **Clear list**, or `"Recent projects need Chrome or Edge."` when File System Access is unavailable). Dismisses on `Escape` (`menu` layer) or outside click. |
| `shell.topbar.conflict-dialog` | Modal dialogs (`dialog` Escape layer): **Project load problems** (`#folder-problems-title`, table of `File` + `Problem`) and **Files changed on disk** (`#save-conflict-title`, changed file list with **Cancel**, **Reload**, **Overwrite**). |
| `devices.right.source` | Read-only `Source: …` line rendered in every module inspector (`ItemSource` backed by `selectItemSource`): `Source: <path>` for indexed files, `Source: <target> (new)` for unsaved items in a bound folder, `Source: Built-in` for built-in catalog items (and untouched synthesized `Generic` items of built-in types), and `Source: Not saved yet` when no folder is bound. |
| `racks.right.custom-properties` | Custom property values and the project-wide `propertyDefs` manager (`+ Property`, `Manage`). Editing `appliesTo` or deleting a definition prunes excluded values across `variants`, `racks`, and `builtinProperties`. |
| `designer.right.tabs`, `layout.right.inspector`, `topo.left-bottom.dc-spec` | Host `ItemIdField` for editing `id` on rack designs, layouts, and topologies with inline validation, `Enter`/blur commit, `Escape` draft revert, and single-step undo. |

## Decisions

- **JSON project folders with YAML topologies and file-level schema** (PR #199, #200, #215, #216): Splitting a single monolithic project file into `main.dclab.json`, `{ schema, items }` JSON catalog files, `<id>.json` per-design rack and layout files, and `<id>.yaml` topology DSL files matches the built-in JSON catalog format, keeps git diffs small and readable, and leaves existing YAML projects readable and writable in their own format.
- **File stem as design ID** (PR #212, #215, #216): Making `<id>.json` (and `<id>.yaml` for topologies) the single source of truth for rack designs, layouts, and topologies eliminates drift between filename and internal `id`, while `ItemIdField` + `renameProjectItem` cascade renames cleanly across layout assignments, topology YAML, and disk deletes.
- **Browser File System Access with explicit conflict dialog** (PR #201, #204, #205, #207): Editing files simultaneously in DC Lab and an external text editor or git checkout is a first-class workflow. Checking `lastModified` on every target write/delete prevents silent overwrites, and rejecting invalid manifests without replacing the open project prevents data loss.
- **Zero-dependency YAML 1.2 data serializer** (PR #211): `src/domain/yaml` keeps the app dependency-light while formatting compact records on single flow lines (e.g. one line per rack assignment or section entry) and preserving human-readable diffs.
- **Standalone catalog bundle import and clean re-save** (PR #41, #71, #76, #79, #206): Users can drop an exported single-item JSON (carrying child vendor `variants` and `propertyDefs`) into a folder or open it directly; DC Lab extracts variants and merges compatible property definitions automatically.
- **Inspector `Source:` line including synthesized Generic items** (PR #203, #208): Surfacing the exact target file (including `(new)` before first save) makes glob routing transparent to the user.
- **Reserved foreign-key IDs on New / Duplicate** (PR #149): Prevents creating a new item whose auto-generated slug accidentally collides with an orphaned reference in an existing topology, rack design, or layout.

## Code & tests

**Source**
- `src/domain/project/types.ts` — `Project`, `PROJECT_SCHEMA`, `PROJECT_FOLDER_SCHEMA`, `emptyProject`
- `src/domain/project/folder.ts` — `loadProjectFolder`, `planFolderSave`, `applyFolderWrites`, `planFolderOverwrite`, `projectToFolder`, `newProjectFolder`, `renameItemInFolder`, `resolveFolderItemFile`
- `src/domain/project/glob.ts` — `validateFolderGlob`, `matchFolderGlob`, `matchGlobPaths`, `compareFolderPaths`, `defaultPathForGlob`, `directoryForGlob`
- `src/domain/project/serializer.ts` — `serializeProject`, `serializeCatalogItem`, `parseOpenedFile`, `normalizeProject`, `mergeProjects`
- `src/domain/project/migrate.ts` — `migrateProjectJson` and per-entity migrations
- `src/domain/project/property-cleanup.ts` — `pruneProjectPropertyValues`, `pruneStoredPropertyValues`
- `src/domain/project/rename.ts` — `validateProjectItemId`, `renameProjectItem`, `cascadeRackDesignRename`
- `src/domain/project/reserved-ids.ts` — `reservedCatalogIds`, `reservedRackDesignIds`
- `src/domain/properties/types.ts`, `src/domain/properties/properties.ts` — `PropertyDef` normalization, coercion, and formatting
- `src/domain/yaml/yaml.ts`, `src/domain/yaml/index.ts` — YAML 1.2 data parser and writer
- `src/app/use-project-file.ts`, `src/app/project-menu.tsx`, `src/app/recent-files-menu.tsx`, `src/app/project-folder-dialogs.tsx`
- `src/io/file-gateway.ts`, `src/io/fs-access-gateway.ts`, `src/io/fallback-gateway.ts`, `src/io/gateway.ts`, `src/io/recent-files.ts`, `src/io/download.ts`
- `src/state/file-slice.ts`, `src/ui/item-source.tsx`, `src/ui/item-id-field.tsx`

**Tests**
- `src/domain/project/folder.test.ts`, `src/domain/project/glob.test.ts`, `src/domain/project/rename.test.ts`, `src/domain/project/reserved-ids.test.ts`, `src/domain/project/serializer.test.ts`, `src/domain/project/migrate.test.ts`
- `src/scenarios/project-folder-browser.test.tsx`, `src/scenarios/project-item-rename.test.tsx`, `src/scenarios/standalone-json-open-and-export.test.tsx`, `src/scenarios/fresh-load-clean-state.test.tsx`, `src/scenarios/inspector-item-source.test.tsx`, `src/scenarios/examples.test.ts`
- `src/io/recent-files.test.ts`, `src/state/file-slice.test.ts`
- `src/domain/yaml/yaml.test.ts`
- `src/domain/properties/properties.test.ts`, `src/features/properties/property-def-editor.test.tsx`, `src/features/properties/property-value-field.test.tsx`, `src/scenarios/custom-properties-target-uncheck.test.tsx`, `src/scenarios/custom-properties-bom-keys.test.tsx`
