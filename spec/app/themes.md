# Themes

> Color tokens, CSS variable generation, WCAG contrast rules, alert-color reservation, built-in presets, and standalone SVG export · Level: app · UI: `shell.topbar.theme`, `shell.topbar.brand` (see [`spec/app/ui-map.md`](ui-map.md))

## Concepts

All UI chrome and theme-aware canvas colors come from a single `Theme` object (`src/theme/types.ts`). When the active theme changes, `applyTheme` (`src/theme/css-vars.ts`) flattens the `Theme` into `--<section>-<key>` CSS custom properties on `document.documentElement`, sets `style.colorScheme` (`light` or `dark`) and `data-theme="<id>"`, and also emits two scheme-keyed drawing palettes (`--rk-*` for rack frames and device categories, and `--lay-*` for DC Layout racks and traces).

Three distinct color layers keep visual hierarchy readable across all themes:

1. **Theme tokens (`Theme`)**: UI surfaces, borders, tabs, dialogs, canvas paper/ink/grid/frame/selection, status colors (`danger`, `warn`, `ok`), and `highlightPalette`.
2. **Scheme-keyed drawing palettes (`src/theme/paint.ts`)**: Light and dark pastel sets for device categories (`--rk-<category>-fill/stroke/text`), rack frame rails and sidepods (`--rk-frame-*`), and DC Layout IT/infrastructure racks and cable traces (`--lay-rack-*`, `--lay-trace0..5`).
3. **Fixed semantic colors**: Physical/data encodings that stay constant across themes — cold/hot aisle fills (`#3B82F6` blue / `#A855F7` violet), overhead trays (`#0EA5E9` data / `#64748B` power), facilities (`#475569` PDU / `#06B6D4` cooling / `#64748B` other), neutral device faceplate outline (`#64748B`), port cages, PDU phase colors, and the `BrandLogo` blue gradient tile.

Example dark preset (`src/theme/presets/dark.ts` using `darkTheme`):

```ts
export const dark = darkTheme({
  id: 'dark',
  name: 'Dark',
  description: 'Dark: GitHub-style near-black with light blue accent',
  base: '#0D1117',
  raised: '#1B2838',
  selected: '#2A3F55',
  border: '#3B4252',
  separator: '#3B4252',
  text: '#D4D4D4',
  textDim: '#A0A0A0',
  muted: '#6B7B8D',
  accent: '#4FC3F7',
  focused: { fg: '#1B2838', bg: '#4FC3F7' },
  danger: '#FF6B6B',
  warn: '#FFD93D',
  ok: '#6BCB77',
  selection: '#38BDF8',
  palette: ['#FF6B6B', '#6BCB77', '#4FC3F7', '#FFD93D', '#CE93D8', '#4DD0E1'],
});
```

## Data model

### `Theme` (`src/theme/types.ts`)

| Field | Type | Required | Default | Meaning |
|---|---|---|---|---|
| `id` | `string` | yes | — | Unique theme identifier (`data-theme` attribute and stored preference). |
| `name` | `string` | yes | — | Display name in `ThemePicker`. |
| `description` | `string` | yes | — | One-line style summary shown as the `<option>` tooltip. |
| `scheme` | `'light' \| 'dark'` | yes | — | Browser `color-scheme` and selector for `--rk-*` / `--lay-*` palettes. |
| `general` | `{ accent, onAccent, text, muted, subtle, border }` | yes | — | Primary accent, readable text on accent, primary/muted/subtle text, borders. |
| `surface` | `{ app, panel, panelAlt, selected, hover, input, inputBorder }` | yes | — | Page, panel, alternating row, selection, hover, and form input backgrounds/borders. |
| `tab` | `{ focused: FgBg, unfocused: FgBg, barBg }` | yes | — | Top bar background (`barBg`), module tabs, and inspector sub-tabs. |
| `header` | `{ fg, bg }` | yes | — | Table header foreground and background (BOM, row metrics). |
| `status` | `{ danger, warn, ok }` | yes | — | Validation errors, warnings, and healthy states. |
| `dialog` | `{ border, title, text, muted, selected: FgBg }` | yes | — | Menus, popovers, cards, and modal dialogs. |
| `canvas` | `{ paper, ink, inkMuted, grid, frame, frameText, slot, selection }` | yes | — | SVG drawing paper, text, grid, frame/cage (`frame`, `frameText`), empty slot fill, and selection outline. |
| `highlightPalette` | `string[]` | yes | — | At least 6 `#RRGGBB` colors emitted as `--palette-0`, `--palette-1`, … |

### CSS variable mapping (`src/theme/css-vars.ts`, `src/styles/app.css`)

- Every nested color key flattens to kebab-case: e.g. `surface.panelAlt` -> `--surface-panel-alt`, `tab.focused.bg` -> `--tab-focused-bg`, `canvas.frameText` -> `--canvas-frame-text`.
- `src/styles/app.css` defines short `:root` aliases: `--bg` (`--surface-app`), `--panel` (`--surface-panel`), `--border` (`--general-border`), `--text` (`--general-text`), `--muted` (`--general-muted`), `--accent` (`--general-accent`), `--danger` (`--status-danger`).
- `src/theme/paint.ts` exports `paint` (`var(--canvas-*)`, `var(--general-*)`, `var(--status-*)`), `categoryStyle(cat)` (`var(--rk-<cat>-fill/stroke/text)`), `RACK_FRAME` (`var(--rk-frame-*)`), and `LAYOUT_PAINT` (`var(--lay-rack-*)`, `var(--lay-trace0..5)`).

### Area mapping

| Token / Palette | Used by |
|---|---|
| `tab.*` | Top bar (`barBg`), active/inactive module tabs, inspector sub-tabs. |
| `header` | Table header rows (BOM tables, row/colo metrics). |
| `surface.selected` | Selected sidebar items and active table rows. |
| `canvas.paper`, `canvas.ink`, `canvas.inkMuted` | Drawing backgrounds and primary/secondary labels. |
| `canvas.frame`, `canvas.frameText`, `canvas.slot` | Rack/cage frames, unit numbers, empty slot fills, optic cage block, DC Layout row headers. Dark presets invert Light by setting `frame = textDim` and `frameText = base`. |
| `canvas.selection` | Selection outlines on every canvas; always a blue across all presets so selections never resemble errors or warnings. |
| `--rk-<category>-*`, `--rk-frame-*` | Rack elevation device blocks, device palette swatches, warm rails, and beige/taupe sidepods (light and dark sets selected by `theme.scheme`). |
| `--lay-rack-*`, `--lay-trace0..5` | DC Layout floor-plan racks (6 distinct candy colors `rackIt0`..`rackIt5` per IT rack design plus `power`, `cdu`, `chiller`) and cross-rack trace lines, in both `light` and `dark` schemes. |

### Built-in themes (`src/theme/presets/`)

Ordered in `THEMES` (`src/theme/registry.ts`):

| `id` | `name` | `scheme` | `canvas.selection` | `description` (from preset source) |
|---|---|---|---|---|
| `light` | `Light` | `light` | `#2563EB` | Light: white panels, slate text, blue accent |
| `dark` | `Dark` | `dark` | `#38BDF8` | Dark: GitHub-style near-black with light blue accent |
| `mizuiro` | `Mizuiro` | `dark` | `#7BC8F6` | Clear aqua: deep navy base with water blue and sky blue (default) *(note: System is the actual runtime default)* |
| `landmine` | `Landmine` | `dark` | `#7FB3FF` | Jirai Kei: black base with pink and red accents |
| `amai` | `Amai` | `dark` | `#4F8FE8` | Sweet Lolita: dark rose base with candy pink and lavender |
| `maid` | `Maid` | `dark` | `#3B82F6` | Classic maid: black and white high contrast with wine red |
| `gyaru` | `Gyaru` | `dark` | `#4DA6FF` | Shibuya bold: dark bronze base with gold and hot pink |
| `dopamine` | `Dopamine` | `dark` | `#4DA6FF` | Rainbow maximalist: warm black base with neon pink, sunflower yellow, electric blue |

## Rules

1. **Hex format and variable parity** (`src/theme/__tests__/themes.test.ts`):
   - Every CSS variable produced by `themeToCssVars(theme)` must match `/^#[0-9A-Fa-f]{6}$/`.
   - Every theme must define a non-empty `description` and at least `6` `highlightPalette` entries.
   - All themes must expose the exact same set of CSS variable keys (excluding `--palette-*`).
2. **WCAG contrast minimums** (`src/theme/color.ts`, `src/theme/__tests__/themes.test.ts`):
   - `general.onAccent` on `general.accent`: `>= 4.5:1`. (`darkTheme` computes `onAccent` automatically via `readableOn(accent, focused.fg, text, base)`.)
   - `general.text` on `surface.panel`: `>= 4.5:1`.
   - `tab.focused.fg` on `tab.focused.bg`: `>= 4.5:1`.
   - `canvas.frame` vs `canvas.paper`: `>= 3:1`.
   - `canvas.frameText` on `canvas.frame`: `>= 4.5:1`.
3. **Alert-color reservation** (`src/domain/__tests__/no-alert-colors.test.ts`):
   - Drawing sources (`src/features/devices/drawing/*.{ts,tsx}`, `src/features/layout/*.{ts,tsx}`, `src/features/designer/*.{ts,tsx}`, `src/features/optics/optic-drawing.tsx`, `src/domain/optics/factory.ts`, `src/theme/paint.ts`) and built-in cable files (`src/catalog/cables/*.json`) must contain zero saturated alert-hue hex literals (`max - min >= 0.12` and hue `< 70°` or `> 330°` — red, orange, yellow, and red-adjacent pink).
   - Hot aisles use violet (`#A855F7`), cold aisles use blue (`#3B82F6`), power trays and facilities use slate (`#64748B` / `#475569`), and `FACEPLATE_BORDER` is neutral slate (`#64748B`).
4. **Scheme-aware rack and layout palettes** (`src/domain/__tests__/rack-colors.test.ts`):
   - Every `RACK_FRAME` and `categoryStyle` variable is defined for both `light` and `dark`, with distinct scheme colors.
   - Both `light` and `dark` schemes define 6 distinct IT rack design colors (`--lay-rack-it0`..`--lay-rack-it5`) and 6 trace colors (`--lay-trace0`..`--lay-trace5`).
5. **Default = System and preference persistence** (`src/theme/registry.ts`, `src/theme/system-scheme.ts`, `src/state/preferences.ts`):
   - Default `themeId` is `undefined`, which resolves via `window.matchMedia('(prefers-color-scheme: dark)')` to `dark` or `light` and updates live via `useSyncExternalStore` when OS color scheme changes.
   - Choosing a theme stores `themeId` in `localStorage` under `dc-lab:prefs` (unaffected by project New/Open). Choosing **System** clears `themeId` to `undefined`. Unknown or removed stored IDs fall back to System (`resolveTheme`).
6. **Brand logo theming** (`src/app/brand-logo.tsx`, `src/styles/app.css`):
   - The three-bar mark tile keeps its fixed brand blue gradient (`#3B82F6` -> `#1E40AF`) across all themes.
   - The `dc` wordmark paths use `currentColor` (`--tab-focused-fg` `#FFFFFF` on Light's dark top bar via `:root[data-theme="light"] .brand`, and `--general-text` on dark themes); the `lab` paths use `var(--accent, #2563EB)`.
7. **Standalone SVG export** (`src/io/export-svg.ts`):
   - `resolveCssVars` replaces every `var(--name)` in serialized SVG markup with the live computed value from `document.documentElement`, so exported `.svg` files match the active theme and render standalone without stylesheets.

## UI

| Canonical path | Behavior |
|---|---|
| `shell.topbar.theme` | `<select class="theme-picker">` ordered: **Light**, **Dark**, **System (`<active>` / `auto`)**, disabled separator `──────────`, then the six dark style presets (`Mizuiro`, `Landmine`, `Amai`, `Maid`, `Gyaru`, `Dopamine`). Each option carries its `description` as a tooltip. |
| `shell.topbar.brand` | `BrandLogo` tile + `dclab` wordmark adapting `dc` and `lab` colors to the active theme. |

## Decisions

- **Single `Theme` token object + `darkTheme` factory**: Defining dark style presets from a small `DarkPresetColors` palette and auto-deriving `onAccent` via `readableOn` keeps all 8 presets consistent and guarantees WCAG contrast ratios in CI.
- **Strict non-alert drawing palette** (enforced by `no-alert-colors.test.ts`): Reserving red, orange, and yellow exclusively for validation errors and warnings ensures warnings stand out immediately on dense rack elevations and DC floor plans (e.g. violet hot aisles instead of red).
- **Scheme-keyed `--rk-*` and `--lay-*` palettes** (`src/theme/paint.ts`): Decoupling hardware category and floor-plan rack hues from the style theme's UI chrome ensures rack elevations and DC layouts remain clear and readable across expressive dark themes like `gyaru` or `dopamine`.
- **Brand logo adaptation on Light's dark top bar** (PR #217): Keeping the mark tile brand blue while switching `dc` to `var(--tab-focused-fg)` in Light theme preserves contrast against the dark `#0F172A` top bar.

## Code & tests

**Source**
- `src/theme/types.ts` — `Theme`, `FgBg`
- `src/theme/registry.ts` — `THEMES`, `SYSTEM_THEMES`, `findTheme`, `resolveTheme`
- `src/theme/css-vars.ts` — `themeToCssVars`, `applyTheme`
- `src/theme/dark-theme-factory.ts` — `DarkPresetColors`, `darkTheme`
- `src/theme/color.ts` — `luminance`, `contrastRatio`, `readableOn`
- `src/theme/paint.ts` — `paint`, `categoryStyle`, `RACK_FRAME`, `LAYOUT_PAINT`, `rackColorVars`, `layoutColorVars`, `FACEPLATE_BORDER`
- `src/theme/system-scheme.ts`, `src/theme/use-theme.ts`
- `src/theme/presets/{light,dark,mizuiro,landmine,amai,maid,gyaru,dopamine}.ts`
- `src/features/layout/layout-colors.ts` — `AISLE_COLORS`, `TRAY_COLORS`, `FACILITY_COLORS`
- `src/app/theme-picker.tsx`, `src/app/brand-logo.tsx`, `src/styles/app.css`, `src/io/export-svg.ts`

**Tests**
- `src/theme/__tests__/themes.test.ts`
- `src/domain/__tests__/no-alert-colors.test.ts`
- `src/domain/__tests__/rack-colors.test.ts`
- `src/domain/__tests__/brand-assets.test.ts`
