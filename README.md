<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/logo/dclab-logo-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/images/logo/dclab-logo-light.svg" />
    <img alt="DC Lab" src="docs/images/logo/dclab-logo-light.svg" height="64" />
  </picture>
</h1>

Data center prototyping in the browser across three integration levels — **L10** (Devices, Optics & Cables), **L11** (Racks, Rack Designer), and **L12** (DC Layout, Topo Builder).

- **Frontend UI Map (`标准 Path` + 中文聊天速记)**: [spec/ui-map.md](spec/ui-map.md) — canonical 1-to-1 UI paths (e.g. `topo.left-bottom.port-pools`) and bilingual chat shorthands (e.g. `topo.左下.port pools`).
- **System Overview & Module Specs**: [spec/00-overview.md](spec/00-overview.md)
- **Example Projects**: [examples/](examples/) — `dc-lab/project@2` YAML project folders (`main.dclab.yaml`, per-section catalog YAML files, and per-design YAML files for racks, layouts, and topologies), including the NVL72 `800G` 32-plane, 512-SU `8x100G` rail-optimized cluster with L11 compute, `T0`/`T1` switch, and `CDU` rack designs alongside the L12 topology ([examples/rail-32plane-512su-8x100g/](examples/rail-32plane-512su-8x100g/)).

```sh
npm install
npm run dev      # local browser
npm test         # domain tests
npm run build    # dist/ for GitHub Pages
```
