<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/logo/dclab-logo-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/images/logo/dclab-logo-light.svg" />
    <img alt="DC Lab" src="docs/images/logo/dclab-logo-light.svg" height="64" />
  </picture>
</h1>

DC Lab is a browser-based prototyping tool for data center architects, network engineers, and infrastructure teams. Design hardware catalogs, rack elevations, multi-plane network topologies, and colocation floor plans from plain JSON project folders and YAML topology files with no backend server.

- **Live demo**: [https://r12f.com/dc-lab/](https://r12f.com/dc-lab/)
- **Documentation**: [spec/README.md](spec/README.md) (module specs), [spec/app/ui-map.md](spec/app/ui-map.md) (UI path map), and [AGENT.md](AGENT.md) (coding agent guide)

## Workflow

DC Lab organizes physical infrastructure across three integration levels. Every level feeds into the next and shares the same project catalog and bill of materials. The screenshots below come from the live demo with the bundled 512-SU example project ([examples/rail-32plane-512su-8x100g/](examples/rail-32plane-512su-8x100g/)).

### L10 devices, optics, and cables

Define device chassis dimensions, power, weight, port groups, and front and rear faceplates in your project folder, and pair them with built-in or custom transceivers and cables.

![L10 Devices module showing a 1RU liquid-cooled compute tray faceplate and properties](docs/images/l10-devices.png)

### L11 rack designer

Place L10 devices into L11 rack frames, route intra-rack cables, inspect front and rear elevations, and track rack power, weight, RU utilization, and per-rack BOMs.

![L11 Rack Designer showing front and rear elevations, cabling, and BOM for a 48RU compute rack](docs/images/l11-rack-designer.png)

### L12 topo builder

Describe large-scale fabrics in a YAML topology DSL, compile port pools and rail connectivity, inspect sliced multi-plane views, and generate a virtual BOM across hundreds of scalable units.

![L12 Topo Builder showing the 32-plane 512-SU YAML DSL, fabric diagram, and virtual BOM](docs/images/l12-topo-builder.png)

### L12 DC layout

Generate a colocation floor plan from a compiled topology or edit rows directly. Inspect rack placement, hot and cold aisles, rack-to-rack cabling, power and weight totals, and the site BOM.

![L12 DC Layout showing the generated 512-SU colo floor plan with rows, aisles, and colo summary](docs/images/l12-dc-layout.png)

## Quick start

1. Clone this repository if you want to open the bundled example project locally.
2. Open the live demo at [https://r12f.com/dc-lab/](https://r12f.com/dc-lab/).
3. Click **Open** in the top bar and select `examples/rail-32plane-512su-8x100g/`.
4. Switch across **Devices**, **Rack Designer**, **Topo Builder**, and **DC Layout** in the top bar to inspect the 512-SU project. In **Topo Builder**, click **Generate Layout** to build the 20,992-rack floor plan in **DC Layout**.

Saving a project folder needs Chrome or Edge (File System Access API). Other browsers such as Firefox and Safari can still open project folders read-only and edit designs in memory.

## Project folder format

Projects use the `dc-lab/project@2` folder layout with JSON project files and YAML topology files so designs stay readable and diffable in Git (existing YAML project files remain supported):

```text
my-project/
├── main.dclab.json          # project metadata and entry manifest
├── devices/                 # L10 device definitions (JSON)
├── optics/                  # custom L10 transceiver definitions (JSON)
├── cables/                  # custom L10 cable definitions (JSON)
├── rack_frames/             # custom L11 rack frame definitions (JSON)
├── items/                   # custom catalog item variants (JSON)
├── racks/                   # L11 rack designs (one JSON file per rack)
├── layouts/                 # L12 DC floor plan layouts (one JSON file per layout)
└── topologies/              # L12 topology DSL files (YAML)
```

Projects live only in the folder you save to with **Save** or **Save As**. DC Lab never autosaves projects to the browser. If you reload or close the tab with unsaved changes, the browser prompts before you leave and discards those changes when you confirm. Every page reload starts with an empty project.

Read [spec/project/project-folder.md](spec/project/project-folder.md) for the folder contract, minimal save planning, conflict detection, and browser persistence rules. Read [spec/project/schemas.md](spec/project/schemas.md) for file schemas.

## Local development

Prerequisites: Node.js 22 or newer and npm.

```sh
npm install      # install dependencies and enable .githooks/pre-commit
npm run dev      # start the local dev server at http://localhost:5199
npm run check    # run test layout check, lint, typecheck, and the full Vitest suite
npm run build    # typecheck and build dist/ for static hosting
```

## Releases

Cut a release from the GitHub Actions **Release** workflow (`.github/workflows/release.yml`) on `main`, or trigger it with the GitHub CLI:

```sh
gh workflow run release.yml -f bump=patch
gh workflow run release.yml -f bump=patch -f dry_run=true
```

Choose `patch`, `minor`, or `major` for `bump` (default `patch`). The workflow checks that `main` HEAD has a green `CI` run and no existing `v*` tag, computes the next version from the highest `vMAJOR.MINOR.PATCH` tag (or `package.json` on the first release), runs `npm run check` and `npm run build`, and attaches `dc-lab-vX.Y.Z.zip` to a tagged GitHub Release (`DC Lab vX.Y.Z`). Setting `dry_run=true` prints the version and generated release notes and uploads the zip only as a workflow artifact without creating a tag or release. The version is never committed back to `main`.

Each `dc-lab-vX.Y.Z.zip` archive contains the built static app (`index.html`, icons, `catalog/*.json`, and hashed `assets/`) at the zip root together with the bundled `examples/` folder. Extract it and serve the directory from any static HTTP server at the root or under a sub-path:

```sh
unzip dc-lab-v0.1.0.zip -d dc-lab
python3 -m http.server 8080 --directory dc-lab
```

Open `http://localhost:8080/` (or `http://localhost:8080/dc-lab/` when serving a parent directory). Opening `index.html` directly over `file://` is not supported. To customize the built-in catalog without rebuilding, replace `catalog/optics.json`, `catalog/cables.json`, or `catalog/rack_frames.json` on the server. Those files use the same `{ "schema": "...", "items": [...] }` format as project catalog files (see [spec/project/builtin-catalog.md](spec/project/builtin-catalog.md)). Hover over the top-bar logo to inspect the built version and short commit. Read [spec/app/release.md](spec/app/release.md) for the release contract and version stamping rules.

## Documentation

- [spec/README.md](spec/README.md): system overview and index of all L10, L11, L12, project, and app specs.
- [spec/app/ui-map.md](spec/app/ui-map.md): canonical UI paths and bilingual chat shorthands.
- [AGENT.md](AGENT.md): repository map, spec-first rules, performance requirements, and test conventions for coding agents.
