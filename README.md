# DC Lab

Data center prototyping in the browser across three integration levels — **L10** (Devices, Optics & Cables), **L11** (Racks, Rack Designer), and **L12** (DC Layout, Topo Builder).

- **Frontend UI Map (`标准 Path` + 中文聊天速记)**: [spec/ui-map.md](spec/ui-map.md) — canonical 1-to-1 UI paths (e.g. `topo.left-bottom.port-pools`) and bilingual chat shorthands (e.g. `topo.左下.port pools`).
- **System Overview & Module Specs**: [spec/00-overview.md](spec/00-overview.md)

```sh
npm install
npm run dev      # local browser
npm test         # domain tests
npm run build    # dist/ for GitHub Pages
```
