# Architecture

> Application layers, directory layout, state stores, UI shell, performance model, and build/test pipeline · Level: app · UI: `shell.topbar.*`, `designer.canvas.zoom`, `designer.canvas.maximize` (see [`spec/app/ui-map.md`](ui-map.md))

## Concepts

DC Lab is a client-side single-page application built with **Vite 8**, **React 19**, **TypeScript** (`strict: true`), and **Zustand 5**, tested with **Vitest 5** and linted with **ESLint 10**.

The codebase follows a strict downward dependency boundary:

- **`src/domain/`** is pure TypeScript with zero React or DOM imports. All data models, validation rules, migrations, BOM computation, geometry, topology parsing, and layout synthesis live here and are unit-tested directly under Node.
- **`src/catalog/`** holds the read-only per-item JSON hardware catalog sources (`optics/`, `cables/`, `racks/`) merged into `catalog/*.json` by `scripts/builtin-catalog.mjs` and loaded at runtime by `src/catalog/loader.ts`.
- **`src/state/`** holds Zustand stores managing the active `Project`, undo/redo history, UI selection, preferences, maximize state, session traces, and streaming export state.
- **`src/theme/`** defines color tokens, CSS custom property generation, and WCAG contrast helpers.
- **`src/io/`** wraps browser file/folder access (File System Access API + read-only fallback), IndexedDB recent handles, SVG export, and chunked CSV downloads.
- **`src/ui/`** and **`src/drawing/`** provide shared shell components (`ModuleLayout`, `CanvasFrame`, `Sidebar`, `ItemSource`, `ItemIdField`, `EscapeLayer`) and shared rack SVG primitives.
- **`src/features/`** contains one folder per module (`devices`, `optics`, `racks`, `designer`, `layout`, `topo`) plus shared feature editors (`items`, `properties`).
- **`src/app/`** wires the top bar, module registry (`MODULES`, `MODULE_GROUPS`), project menu, and theme picker.

Directory layout:

```text
src/
├── main.tsx                # React root mount
├── app/                    # App shell, TopBar, BrandLogo, MODULES, ProjectMenu, ThemePicker
├── catalog/                # Built-in JSON catalog (devices/, optics/, cables/, racks/) + index.ts
├── domain/                 # Pure TypeScript domain model & logic (no React)
│   ├── bom/                # BOM builder, columns, CSV, rack BOM & tree
│   ├── design/             # RackDesign types, placement, metrics, cabling, cross-rack, memo
│   ├── device/             # DeviceDefinition, categories/traits, ports, breakout, validate
│   ├── items/              # ItemVariant types, VariantIndex, spec overrides
│   ├── layout/             # DcLayout/Colo types, floor plan, metrics, cross-cables, topo-trace, from-topo
│   ├── library/            # Library & ItemCollection (built-in + project overlay)
│   ├── optics/             # OpticDefinition, CableMedia, connectors, fiber-map, grouping
│   ├── ports/              # Form factors, legs, optic matching
│   ├── project/            # Project types, folder/glob, serializer, migrate, rename, reserved-ids
│   ├── properties/         # Custom PropertyDef types, coercion, formatting
│   ├── rack/               # RackTemplate, SideElement, footprint tiles
│   ├── topo/               # Topology YAML DSL, virtual parser, partitions, diagram, BOM, connections
│   ├── yaml/               # General YAML 1.2 data reader and writer
│   ├── catalog-item.ts     # Shared CatalogItem / Sourced<T>
│   ├── ids.ts              # slugify, uniqueId, uniqueIdAllocator, uniqueName
│   └── units.ts            # RU/OU conversion and display formatters
├── drawing/                # Shared rack-frame & side-element SVG drawings
├── features/               # Feature modules: devices, optics, racks, designer, layout, topo, items, properties
├── io/                     # FileGateway (FS Access + fallback), IndexedDB recent-files, exportSvg, CSV streaming
├── scenarios/              # Cross-module scenario & repo-hygiene Vitest suites
├── state/                  # Zustand stores & hooks (store, project-slice, ui-slice, file-slice, preferences, maximize, traces, topo-export)
├── styles/                 # Global stylesheet (app.css) using theme CSS variables
├── test/                   # Shared test kit (dom, ui, stream, examples) and domain builders
└── theme/                  # Theme types, presets/, dark-theme-factory, css-vars, paint, color, registry
```

## Data model

### Module registry (`src/app/modules.ts`)

| `id` (`ModuleTab`) | `label` | `level` | Component | Layout style |
|---|---|---|---|---|
| `devices` | `Devices` | `L10` | `DevicesModule` | 3-pane (`ModuleLayout`) |
| `optics` | `Optics & Cables` | `L10` | `OpticsModule` | 3-pane (`ModuleLayout`) |
| `racks` | `Racks` | `L11` | `RacksModule` | 3-pane (`ModuleLayout`) |
| `designer` | `Rack Designer` | `L11` | `DesignerModule` | 3-pane (`ModuleLayout`, inspector default `640 px`) |
| `layout` | `DC Layout` | `L12` | `LayoutModule` | 3-pane (`ModuleLayout`, inspector default `640 px`) |
| `topo` | `Topo Builder` | `L12` | `TopoModule` | Multi-zone (`left-top`, `left-bottom`, collapsible `right` YAML/problems, `canvas`, `bottom`) |

### Zustand stores and persistence (`src/state/`)

| Store | Slice / Scope | Persistence | Storage key & what survives reload |
|---|---|---|---|
| `useAppStore` | `ProjectSlice` (`project`, `past`, `future`, `projectEpoch`, `layoutEpochs`), `UiSlice` (`tab`, `selected`), `FileSlice` (`file`, `folder`, `manifestLastModified`, `savedProject`) | `localStorage` (`persist`, version `3`, `mergePersisted`) | `dc-lab:autosave` — stores **only `tab`**. Project data and file handles are never persisted; reload starts with an empty clean project. |
| `usePreferences` | `themeId`, `panes`, `inspectorWidths`, `sidebarListHeight`, `collapsed` (`sidebar`, `inspector`, `topoCode`) | `localStorage` (`persist`) | `dc-lab:prefs` — theme choice, pane widths/heights, and collapsed rails. |
| `useMaximize` | `maximized` boolean | Session only | Not persisted; hides `TopBar` and side panes while keeping them mounted. |
| `useTraces` | `traces`, `openId`, `offsets`, `hidePass` | Session only | Not persisted; cleared on `setProject`, reconciled live after project mutations. |
| `useTopoExport` | `progress`, `filename`, `error` + module-level `AbortController` | Session only | Single-flight lock for streaming `Export Connections CSV`; survives tab switches and cancels on `setProject`. |

### UI shell constants (`src/state/preferences.ts`, `src/ui/canvas-frame.tsx`, `src/ui/escape-layer.ts`)

| Constant / Type | Value | Meaning |
|---|---|---|
| `DEFAULT_PANES` | `{ sidebar: 260, inspector: 360 }` | Default pane widths (`px`). |
| `DEFAULT_INSPECTOR_WIDTHS` | `{ designer: 640, layout: 640 }` | Per-module inspector overrides so Rack Designer and DC Layout BOMs fit. |
| `PANE_LIMITS` | `{ min: 180, max: 1600 }` | Draggable splitter bounds (`px`); canvas always keeps `minmax(240px, 1fr)`. |
| `DEFAULT_SIDEBAR_LIST_HEIGHT` | `180` (`min: 60, max: 1200`) | Upper list height (`px`) in split sidebars (above `Device palette` / `Rack palette` / `Traces`). |
| `RAIL` | `28` (`px`) | Width of a collapsed sidebar or inspector rail. |
| `ZOOM_STEPS` | `[0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4]` | Canvas zoom stops (`25 %` to `400 %`). |
| `MAX_UNDO_HISTORY` | `50` | Maximum snapshots retained in `past` (`ProjectSlice`). |
| `FS_STREAM_SAVE_MIN_LINKS` | `100_000` | Link threshold above which `saveCsvStream` uses `showSaveFilePicker` streaming directly to disk (`STREAM_BLOB_REVOKE_DELAY_MS = 60_000`). |

### Escape layer precedence (`src/ui/escape-layer.ts`)

| Layer (`EscapeLayer`) | Priority | Consumers |
|---|---|---|
| `dialog` | `50` | Modal dialogs (`Generate DC Layout`, `Files changed on disk`, `Project load problems`) |
| `menu` | `40` | Dropdown and floating menus (`CheckMenu`, `DiagramMenu`, `TopoNewMenu`, `AddMenu`, `RecentFilesMenu`, `FloatingMenu`) |
| `tooltip` | `30` | Transient `InfoTip` tooltips |
| `maximize` | `20` | Maximized canvas restore (`App`) |
| `selection` | `10` | Active canvas/inspector selection (`Topo Builder` group/link, `Rack Designer` Cabling ports/run) |

## Rules

1. **Pure domain layer**: Code under `src/domain/` never imports React or browser DOM APIs; all domain tests run in Vitest's `node` environment (`vite.config.ts`).
2. **Naming convention**: Every source file and directory uses **kebab-case** (`rack-elevation.tsx`, `use-library.ts`, `bom-builder.ts`); exported TypeScript symbols keep standard casing (`RackElevation`, `useLibrary`, `BomBuilder`).
3. **Standalone SVG drawings**: SVG drawings use presentation attributes and theme CSS variables (`var(--...)`) rather than stylesheet classes so exported `.svg` files render identically outside the app. `exportSvg` (`src/io/export-svg.ts`) clones the `<svg>`, strips `[data-export="skip"]` overlays, sizes width/height to 100 % zoom, attaches the computed `font-family`, and replaces every `var(--name)` via `getComputedStyle`. When a canvas uses low-zoom level-of-detail (such as DC Layout), `CanvasFrame.renderExportSvg` renders a detached 100 %-zoom `<svg>` via `createPortal` + `flushSync` before exporting.
4. **Undo/redo integrity**: Every project mutation pushes a snapshot onto `past` (capped at `50`) and clears `future`. Consecutive keystrokes inside a focused text, number, or textarea edit session coalesce into one undo step through `beginUndoGroup` and `endUndoGroup` on `ProjectSlice`, driven by the shared focus and input registry in `src/ui/undo-redo-shortcuts.ts`. The group ends on blur, `Enter` in single-line inputs, focus changes, or structural actions, and drops net-zero edits whose final state matches the baseline. Compound workflows (`commitCatalogDuplicate`, `commitGeneratedLayout`, `renameItem`) commit as one atomic undo step and keep `folder`, `selected`, `layoutEpochs`, and `useTraces` synchronized on `undo()`/`redo()`. `setProject` (`New`, `Open`, `Reload`) clears `past`, `future`, session traces, and in-flight CSV exports, and increments `projectEpoch`. Global `Ctrl/Cmd+Z` (undo) and `Ctrl/Cmd+Shift+Z` / `Ctrl/Cmd+Y` (redo) shortcuts run through the shared registry in `src/ui/undo-redo-shortcuts.ts` (mounted by `App`, ignored in text-editable controls and while modal dialogs or DC Layout trace views are open), and `UndoButton` (`src/ui/undo-button.tsx`) provides a visible Undo control across all six editing modules and `EmptyCanvas`.
5. **Single-layer `Escape` dismissal**: Pressing unmodified `Escape` invokes only the single highest-priority active handler (most recently mounted on ties) unless the handler explicitly returns `false` (for example when focus is inside an editable `<input>`/`<textarea>`/`<select>` or hidden ancestor).
6. **Persistent shell mounts while hidden or maximized**: `TopBar` stays mounted with `hidden={maximized}` so project shortcuts (`Ctrl/Cmd+O`, `Ctrl/Cmd+S`, `Ctrl/Cmd+Shift+S`, `Ctrl/Cmd+R`) and the `beforeunload` dirty guard remain active while maximized. Collapsed or maximized `ModuleLayout` side panes also stay mounted inside keyed `hidden` wrappers so local UI state survives toggling (`Ctrl+[` / `Ctrl+]`).
7. **Canvas zoom and fit**: `CanvasFrame` applies CSS `zoom` so scrollbars scale and SVG pointer math (`getScreenCTM`) remains accurate. `Ctrl/Cmd+wheel` uses a non-passive native listener so it zooms the canvas rather than the browser page. Changing `fitKey` fits the drawing width to the viewport up to `100 %`.
8. **Performance invariants**:
   - `memoByDesign` (`src/domain/design/memo.ts`) caches derived Rack Designer computations (metrics, issues, BOM lines/tree, cabling layout) in a nested `WeakMap<Library, WeakMap<RackDesign, T>>`.
   - Bulk allocation uses `O(1)` amortized `uniqueIdAllocator` / `uniqueNameAllocator` (`src/domain/ids.ts`).
   - Elevation cable runs emit minimal `<path>` elements; Cabling view memoizes base drawings with delegated events and a lightweight selection overlay; the Cables tab expands only the active run editor.
   - Multi-million-link `Export Connections CSV` streams `Uint8Array` chunks while yielding every `16 ms` (`MessageChannel`) so the UI stays responsive.
9. **Quality gates and deployment**:
   - `npm run check` runs `npm run lint` (`eslint . --max-warnings 0` with `@eslint/js`, `typescript-eslint`, and `eslint-plugin-react-hooks`), `npm run typecheck` (`tsc -b`), and `npm test` (`vitest run`).
   - `.githooks/pre-commit` (configured automatically via `package.json` `prepare`) runs `npm run check` before commits.
   - `.github/workflows/ci.yml` runs `actionlint`, `lint`, `typecheck`, `test`, and `build` on pull requests and pushes to `main` (Node 22).
   - `.github/workflows/pages.yml` checks out full tag history (`fetch-depth: 0`), runs `test` and `npm run build` (`vite build` with `base: './'` emitting `dist/`), and deploys `dist/` to GitHub Pages on pushes to `main`.
   - `.github/workflows/release.yml` cuts tagged GitHub Releases with packaged site zips (`dc-lab-vX.Y.Z.zip`) on `workflow_dispatch` (see [`release.md`](release.md)).
   - Local dev server binds `host: true`, `port: 5199`, `strictPort: true` (`vite.config.ts`).

## UI

| Canonical path | Behavior |
|---|---|
| `shell.topbar.brand` | `BrandLogo` (three-bar rack mark + `dclab` wordmark, build version tooltip on `title`, `aria-label="DC Lab"`). |
| `shell.topbar.tabs` | Six module tabs grouped into `L10`, `L11`, and `L12` (`MODULE_GROUPS`). |
| `shell.topbar.project`, `shell.topbar.open-menu`, `shell.topbar.conflict-dialog` | Project folder actions, recent menu, and load/conflict modal dialogs (see [`project-folder.md`](../project/project-folder.md)). |
| `shell.topbar.theme` | Theme selector (`ThemePicker`, see [`themes.md`](themes.md)). |
| `<mod>.left.rail`, `<mod>.right.rail` | Vertical collapse/expand rails (`«`/`»`, `Ctrl+[` / `Ctrl+]`, width `28 px`); draggable splitters double-click to reset widths. |
| `designer.canvas.zoom` | Shared `CanvasFrame` zoom controls (`−`, clickable `%` reset to `100 %`, `+`, plus `Ctrl+wheel`). |
| `designer.canvas.maximize` | Shared `CanvasFrame` maximize/restore button (`⤢` / `⤡`, `Esc` restores); `EmptyCanvas` also renders `⤡` so users are never stranded. |

## Decisions

- **WeakMap memoization over immutable snapshots** (initial architecture; verified by `src/domain/design/memo.test.ts`): Because Zustand replaces `Project` / `RackDesign` references on edit, keying derived data by `(Library, RackDesign)` gives automatic invalidation and garbage collection with zero manual cache eviction.
- **L10 / L11 / L12 grouped top-bar tabs** (PR #18): Grouping the six modules by integration level communicates the bottom-up data flow directly in the navigation chrome.
- **Keep `TopBar` mounted when maximized** (PR #209): Unmounting `TopBar` during maximize previously dropped `Ctrl+S` / `Ctrl+O` shortcuts and the unsaved-changes `beforeunload` warning; rendering `<header hidden={isHidden}>` keeps hooks active while hiding the bar visually.
- **Priority-ordered `Escape` layer registry** (PR #210): Centralizing `Escape` handling (`dialog` > `menu` > `tooltip` > `maximize` > `selection`) prevents one keystroke from simultaneously closing a modal, restoring maximize, and clearing canvas selection.
- **Chunked streaming CSV export with single-flight store** (PR #54, #56, #59): Topologies with millions of links exceed single V8 string limits; streaming `Uint8Array` chunks to `showSaveFilePicker` keeps peak memory flat and preserves progress across tab switches.
- **Full-resolution detached SVG export at low zoom** (PR #159): Exporting a zoomed-out floor plan re-renders at 100 % detail via a temporary portal so exported SVGs never lose labels or rack detail.
- **ESLint + `npm run check` + pre-commit hook + PR CI** (PR #2, #213): Enforcing zero lint warnings, strict TypeScript (`noUnusedLocals`, `noUnusedParameters`), full Vitest runs, and production builds catches regressions before merge.
- **Bilingual UI map with CI drift check** (PR #14): `src/scenarios/ui-map-sync.test.ts` ensures every canonical UI path in [`ui-map.md`](ui-map.md) maps 1-to-1 to live source files and DOM hooks.

## Code & tests

**Source & config**
- `src/main.tsx`, `src/app/app.tsx`, `src/app/modules.ts`, `src/app/top-bar.tsx`, `src/app/brand-logo.tsx`, `src/app/build-info.ts`
- `src/state/store.ts`, `src/state/project-slice.ts`, `src/state/ui-slice.ts`, `src/state/file-slice.ts`, `src/state/preferences.ts`, `src/state/maximize.ts`, `src/state/merge-persisted.ts`, `src/state/traces.ts`, `src/state/topo-export.ts`, `src/state/use-library.ts`
- `src/ui/module-layout.tsx`, `src/ui/canvas-frame.tsx`, `src/ui/escape-layer.ts`, `src/ui/undo-button.tsx`, `src/ui/undo-redo-shortcuts.ts`, `src/ui/sidebar.tsx`, `src/ui/sidebar-tree.ts`, `src/ui/splitter.tsx`
- `src/domain/design/memo.ts`, `src/domain/ids.ts`, `src/domain/units.ts`
- `src/io/export-svg.ts`, `src/io/download.ts`, `src/io/svg-point.ts`
- `package.json`, `vite.config.ts`, `tsconfig.json`, `eslint.config.js`, `scripts/check-test-layout.mjs`, `scripts/release-version.mjs`, `.githooks/pre-commit`, `.github/workflows/ci.yml`, `.github/workflows/pages.yml`, `.github/workflows/release.yml`

**Tests**
- `src/scenarios/ui-map-sync.test.ts`, `src/scenarios/docs-check.test.ts`, `src/scenarios/test-layout-check.test.ts`
- `src/app/top-bar.test.tsx`, `src/app/brand-logo.test.tsx`, `src/app/modules.test.ts`, `src/scenarios/brand-assets.test.ts`
- `src/scenarios/escape-layer-precedence.test.tsx`, `src/ui/escape-layer.test.tsx`, `src/scenarios/global-undo-redo.test.tsx`, `src/scenarios/undo-typed-edits.test.tsx`
- `src/state/maximize.test.ts`, `src/scenarios/maximize-project-shortcuts.test.tsx`
- `src/state/preferences.test.ts`, `src/ui/canvas-frame.test.ts`, `src/ui/canvas-frame.test.tsx`
- `src/domain/design/memo.test.ts`, `src/state/merge-persisted.test.ts`
- `src/io/export-svg.test.ts`, `src/io/download.test.ts`
- `src/scenarios/topo-connections-stream.test.ts`, `src/features/topo/topo-module.test.tsx`
- `src/scenarios/lint-and-hooks.test.ts`, `src/scenarios/ci-workflow.test.ts`, `src/scenarios/release-version.test.ts`
- `src/ui/sidebar.test.tsx`, `src/ui/sidebar-tree.test.ts`, `src/scenarios/sidebar-filter-nested-items.test.tsx`
