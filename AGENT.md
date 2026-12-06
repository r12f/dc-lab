# Agent guide

Instructions for coding agents working in this repository. Start by reading [spec/README.md](spec/README.md) and [spec/app/ui-map.md](spec/app/ui-map.md).

## Repository map

- `src/domain/`: pure TypeScript domain logic (data models, topology compiler, rack and layout geometry, cabling, BOM aggregation, and JSON/YAML I/O). No React or DOM imports.
- `src/features/`: feature UI modules (`devices`, `optics`, `items`, `racks`, `designer`, `layout`, `topo`, and `properties`).
- `src/state/`: Zustand store slices (`project-slice.ts`, `file-slice.ts`, `ui-slice.ts`), undo/redo history, preferences, and store hooks.
- `src/io/`: project folder gateways (`fs-access-gateway.ts` for Chrome/Edge File System Access API and `fallback-gateway.ts`), file downloads, SVG export, and recent-file tracking.
- `src/catalog/`: built-in hardware catalog for optics, cables, and rack frames (devices live in each project's `devices/` folder).
- `src/app/`, `src/ui/`, `src/drawing/`, `src/theme/`: application shell, shared UI primitives, SVG rack drawing helpers, and theme presets.
- `src/test/`, `src/scenarios/`: shared test kit, domain builders, legacy allowlist (`src/test/legacy-tests.txt`), and cross-module scenario tests.
- `examples/`: sample `dc-lab/project@2` folders (JSON project files with YAML topologies), including the 512-SU scale benchmark at `examples/rail-32plane-512su-8x100g/`.
- `spec/`: authoritative system and module specifications indexed by [spec/README.md](spec/README.md).

## UI addressing

Read [spec/app/ui-map.md](spec/app/ui-map.md) whenever a task, bug report, or user message mentions any part of the frontend UI, including Chinese or mixed-language chat shorthands such as `topo.左下.port pools`, `optics.左栏`, or `顶栏.文件栏`.

- Translate informal chat hints into the single canonical UI path defined in [spec/app/ui-map.md](spec/app/ui-map.md) (for example `topo.left-bottom.port-pools`, `optics.left.tree`, or `shell.topbar.project`) when writing specs, issues, pull request descriptions, review comments, and UI test descriptions.
- Never invent ad-hoc path synonyms or 4-segment paths.
- Update [spec/app/ui-map.md](spec/app/ui-map.md) whenever you add, remove, or rename a mapped UI zone or DOM hook. `src/domain/__tests__/ui-map-sync.test.ts` fails if the map drifts from source files.

## Spec-first workflow

1. Read [spec/README.md](spec/README.md) and the module spec under `spec/` for the area you are changing before exploring or editing source files.
2. If `GLOSSARY.md` or `docs/adr/` exist, read any entries that apply and follow their vocabulary. If they do not exist, proceed without creating them.
3. Update the relevant module spec under `spec/` in the same pull request whenever behavior changes.
4. Update [spec/app/ui-map.md](spec/app/ui-map.md) in the same pull request whenever UI structure or DOM hooks change.

## Code rules

- **Strict TypeScript**: keep `tsc -b` clean with `strict: true`, `noUnusedLocals`, and `noUnusedParameters`. Avoid `any` casts where concrete types fit.
- **Pure domain layer**: keep `src/domain/` free of React, browser globals, and imports from `src/features/` or `src/state/`. Domain functions must run directly in Node tests.
- **Minimal runtime dependencies**: runtime dependencies are limited to `react`, `react-dom`, and `zustand`. Do not add a new runtime dependency without stating why existing code cannot cover the need.
- **Large-scale performance**: treat `examples/rail-32plane-512su-8x100g/` (512 SUs, 20,992 racks) as the scale benchmark. Memoize per row and per item, avoid whole-DC recomputation on every edit, and verify render counts on interactive paths.
- **Public-repo hygiene**: this repository is public. Describe hardware by generic capability matching the built-in catalog. Never include private repository names, internal nomenclature, or confidential local project data in code, tests, comments, commit messages, or pull requests.

## Checks

Run these commands from the repository root before pushing:

```sh
npm run check:test-layout  # verify test file locations, kit usage, and allowlist
npm run lint               # eslint . --max-warnings 0 (TypeScript ESLint + react-hooks)
npm run typecheck          # tsc -b
npm test                   # vitest run
npm run check              # layout check, lint, typecheck, and tests combined
npm run build              # tsc -b && vite build
```

- **Pre-commit hook**: `.githooks/pre-commit` runs `npm run check` on every commit. `npm install` configures `core.hooksPath` to `.githooks` through the `prepare` script.
- **CI**: `.github/workflows/ci.yml` runs `actionlint`, `npm ci`, `npm run lint`, `npm run typecheck`, `npm run check:test-layout`, `npm test`, and `npm run build` on Node 22 for pull requests and pushes targeting `main`.

## Testing

- **Colocated unit tests**: place every unit test next to its source file as `<unit>.test.ts` or `<unit>.test.tsx`. For example, test `src/domain/layout/from-topo.ts` in `src/domain/layout/from-topo.test.ts`.
- **Cross-module scenarios**: place end-to-end flows that span multiple modules in `src/scenarios/<scenario>.test.ts` or `src/scenarios/<scenario>.test.tsx`.
- **Behavior-based grouping and naming**: group and name tests after the behavior they verify. Do not name files or suites after issue numbers, pull requests, or fix batches.
- **Test features, not catalog data**: assert observable outputs, compiled structures, BOM totals, rendered UI state, and state transitions rather than private helpers or static catalog contents. Test each feature branch once with one representative input. Do not add a second device or loop that only changes parameters such as speed, port count, PSU count, or power capacity.
- **Build test data with the kit**: construct devices, port groups, rack frames, rack designs, projects, and libraries with `src/test/builders.ts` (`device`, `portGroup`, `rackFrame`, `rackDesign`, `project`, `library`). Do not import `src/domain/__tests__/catalog-fixture.ts` or shared fixture JSON devices in new or migrated tests.
- **Reuse shared test helpers**: use `src/test/dom.ts` (`installFakeDom`), `src/test/ui.tsx` (`render`, `renderModule`, `click`, `clickButton`, `setInputValue`, `typeText`, `setSelectValue`, `setCheckbox`, `findByLabel`, `findByText`, `findButtonByText`, `selectOptionsOf`, `findElements`), `src/test/stream.ts` (`decodeStream`), and `src/test/examples.ts` (`loadExampleProject`) instead of re-declaring DOM or UI helpers.
- **Automated layout check**: `npm run check:test-layout` (`scripts/check-test-layout.mjs`) runs inside `npm run check` and CI. It enforces colocated or `src/scenarios/` locations, blocks re-declared kit helpers outside `src/test/`, blocks `catalog-fixture` imports outside the allowlist, and checks that every entry in `src/test/legacy-tests.txt` still exists. Never add new entries to `src/test/legacy-tests.txt`; remove each entry as its file is migrated.
- **Node environment**: Vitest runs with `environment: 'node'` (`vite.config.ts`). Use `render` or `renderModule` from `src/test/ui.tsx` for interactive component tests, or `renderToStaticMarkup` from `react-dom/server` for static markup checks.
- **Regression, scale, and doc-sync tests**: every bug fix needs a test that fails without the fix. Scale-sensitive changes use `loadExampleProject()` (`examples/rail-32plane-512su-8x100g/`) or large synthetic inputs. Keep `ui-map-sync.test.ts` and `brand-assets.test.ts` green when editing docs, UI hooks, or assets.
