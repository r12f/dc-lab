# Release Pipeline

> One-click GitHub Actions release workflow, semver computation, packaged static site zip, and build version stamping · Level: app · UI: `shell.topbar.brand` (see [`spec/app/ui-map.md`](ui-map.md))

## Release workflow

`.github/workflows/release.yml` runs on `workflow_dispatch` only with two inputs:

| Input | Type | Default | Values | Purpose |
|---|---|---|---|---|
| `bump` | `choice` | `patch` | `patch`, `minor`, `major` | Semver increment applied to the highest existing release tag |
| `dry_run` | `boolean` | `false` | `true`, `false` | Build, verify, and upload the zip as a workflow artifact without creating a tag or release |

The workflow uses `concurrency: { group: release, cancel-in-progress: false }` and requests `contents: write` and `actions: read`.

Before installing dependencies or building, the job enforces three preconditions and exits non-zero if any fails:

1. **Branch guard**: `GITHUB_REF` must equal `refs/heads/main`.
2. **Untagged HEAD**: `git tag --points-at HEAD --list 'v*'` must be empty so a commit is never released twice.
3. **Green CI on `main` HEAD**: the latest completed run of `.github/workflows/ci.yml` for the `main` HEAD commit SHA must have `conclusion == "success"`.

## Version computation

`scripts/release-version.mjs` is a dependency-free Node ESM script that computes the next version from git tags and `package.json`:

- Only tags matching `^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$` are considered release tags. Pre-release tags (such as `v1.0.0-rc.1`), build metadata tags, and non-semver tags are ignored.
- Release tags are compared numerically by `(major, minor, patch)`. The highest semantic version wins even if a lower version tag was created more recently.
- When no release tags exist, the script returns the current `package.json` `version` unchanged (for the initial release, `0.1.0` -> `v0.1.0`) regardless of `bump`.
- Otherwise, `bump` increments the highest tag: `patch` -> `X.Y.(Z+1)`, `minor` -> `X.(Y+1).0`, `major` -> `(X+1).0.0`.

The release job never commits the version back to Git. It runs `npm ci`, updates only the runner's working `package.json` via `npm version <version> --no-git-tag-version --allow-same-version`, runs `npm run check`, and builds the bundle with `APP_VERSION=<version>`.

## Packaging and publishing

After `npm run build`, the workflow packages `dc-lab-vX.Y.Z.zip` with the compiled static site at the zip root alongside the bundled example project:

```text
dc-lab-vX.Y.Z.zip
├── index.html
├── favicon.ico / favicon.svg / apple-touch-icon.png / icon-192.png / icon-512.png
├── catalog/
│   ├── optics.json
│   ├── cables.json
│   └── rack_frames.json
├── assets/
│   ├── index-<hash>.js
│   └── index-<hash>.css
└── examples/
    └── rail-32plane-512su-8x100g/
```

Because `vite.config.ts` sets `base: './'`, the extracted zip can be served over HTTP or HTTPS from either the server root or any sub-path (for example `/dc-lab/`). Opening `index.html` directly over `file://` is not supported.

Release notes are generated via `POST /repos/{owner}/{repo}/releases/generate-notes` for `tag_name: vX.Y.Z` and `target_commitish: <HEAD_SHA>`, passing `previous_tag_name` when an earlier release tag exists:

- When `dry_run` is `true`, the job prints the computed version and generated notes to logs and `$GITHUB_STEP_SUMMARY`, uploads `dc-lab-vX.Y.Z.zip` via `actions/upload-artifact@v4`, and creates no tag or release.
- When `dry_run` is `false`, the job runs `gh release create vX.Y.Z dc-lab-vX.Y.Z.zip --target <HEAD_SHA> --title "DC Lab vX.Y.Z" --notes-file release-notes.md`, creating tag `vX.Y.Z` on `main` HEAD and publishing the GitHub Release with the zip attached.

## Build version stamping

`vite.config.ts` injects two compile-time string constants via Vite `define` (typed in `src/vite-env.d.ts` and read in `src/app/build-info.ts`):

| Constant | Release build (`APP_VERSION` set) | Pages / local build | Without git |
|---|---|---|---|
| `__APP_VERSION__` | `X.Y.Z` | `git describe --tags --always` (for example `v0.1.0-3-g665ee43`) | `dev` |
| `__APP_COMMIT__` | `git rev-parse --short HEAD` (or `APP_COMMIT`) | `git rev-parse --short HEAD` | `""` |

`.github/workflows/pages.yml` checks out the repository with `fetch-depth: 0` so full commit and tag history is available to `git describe --tags --always`.

`BrandLogo` (`src/app/brand-logo.tsx`, canonical path `shell.topbar.brand`) renders the formatted build tooltip on its `title` attribute via `formatBuildTooltip` (for example `DC Lab v0.1.1 · 665ee43` or `DC Lab v0.1.0-3-g665ee43 · 665ee43`). Its `aria-label` remains `DC Lab`.

## CI workflow linting

`.github/workflows/ci.yml` runs on `pull_request` to `main`, `push` to `main`, and `workflow_dispatch`. In addition to `npm run lint`, `npm run typecheck`, `npm test`, and `npm run build`, it lints every workflow file under `.github/workflows/` with `actionlint`.

## Code & tests

**Source & workflows**
- `scripts/release-version.mjs`
- `vite.config.ts`, `src/vite-env.d.ts`, `src/app/build-info.ts`, `src/app/brand-logo.tsx`
- `.github/workflows/release.yml`, `.github/workflows/ci.yml`, `.github/workflows/pages.yml`

**Tests**
- `src/domain/__tests__/release-version.test.ts`
- `src/domain/__tests__/top-bar.test.tsx`
- `src/domain/__tests__/ci-workflow.test.ts`
