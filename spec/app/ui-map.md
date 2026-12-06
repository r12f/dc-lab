# Frontend UI Map / 前端界面定位字典 (`ui-map`)

This document defines the **two-layer UI addressing system** for `dc-lab`:

1. **Layer 1 — Canonical UI Path (`标准 Path`)**: a strict, uniform, **1-to-1** identifier (`2` or `3` `lowercase-kebab` ASCII segments joined by `.`) used in specs, issues, pull requests, code reviews, and test descriptions. Every canonical path has **one style, one unique expression, and one unique UI target**.
2. **Layer 2 — Human Chat Shorthand (`聊天速记`)**: fast, forgiving `.`-separated hints in Chinese or English (e.g. `topo.左下.port pools`, `optics.左栏`, `顶栏.文件栏`) that deterministically resolve to a single Canonical UI Path.

> **Rule for specs, issues, PRs & agents / 规范约定**：聊天输入允许中英混写与方位速记；落入文档、Issue、PR 描述与测试命名时，统一写成本文档定义的唯一 **Canonical Path（标准路径）**，禁止自造同义路径或超过 3 段深度的表单字段路径。

---

## 1. Layer 1 — Canonical UI Path Grammar / 标准路径语法

Every canonical path matches:

```text
/^(shell|devices|optics|racks|designer|layout|topo)\.[a-z0-9-]+(\.[a-z0-9-]+)?$/
```

- **Depth cap (`≤ 3` segments)**: `<scope>.<zone>` or `<scope>.<zone>.<target>`. Individual form inputs (`Name`, `Width mm`, etc.) are addressed by mentioning their field label alongside the 3-segment section path (never as a 4th path segment).
- **Closed Level-1 `<scope>` set (`7` scopes)**:
  - `shell` — Global application chrome (`TopBar`)
  - `devices` — Devices (`L10`) module (`DevicesModule`)
  - `optics` — Optics & Cables (`L10`) module (`OpticsModule`)
  - `racks` — Racks (`L11`) template module (`RacksModule`)
  - `designer` — Rack Designer (`L11`) module (`DesignerModule`)
  - `layout` — DC Layout (`L12`) module (`LayoutModule`)
  - `topo` — Topo Builder (`L12`) module (`TopoModule`)
- **Closed Level-2 `<zone>` set per scope**:
  - `shell`: `topbar`
  - 3-pane modules (`devices`, `optics`, `racks`, `designer`, `layout`): `left` | `canvas` | `right`
  - `topo` (multi-zone layout): `left-top` | `left-bottom` | `canvas` | `bottom` | `right`
- **Bijection invariant (`1-to-1`)**:
  - Every canonical path appears **once** in the Master Canonical Path Table below (no canonical aliases or synonyms).
  - Every row maps to **one unique `(componentFile, domAnchor)` pair** backed by an existing `src/...` component and an unambiguous DOM / CSS / `aria-label` / `<Section title>` hook verified in CI by `src/scenarios/ui-map-sync.test.ts`.

---

## 2. Spatial Wireframes / 界面空间结构图

### 2.1 Global Shell + Standard 3-Pane Module (`devices` / `optics` / `racks` / `designer` / `layout`)

```text
+--------------------------------------------------------------------------------------------------+
| shell.topbar (顶栏)                                                                              |
| [brand 品牌]  [tabs 板块栏: L10[Devices|Optics & Cables] L11[Racks|Rack Designer] L12[Layout|Topo]]|
|                                                      [project 文件栏: New/Open/Save] [theme 主题] |
+----------------------+----------------------------------------------------+----------------------+
| <mod>.left (左栏)    | <mod>.canvas (画布)                                | <mod>.right (右栏)   |
|                      | +------------------------------------------------+ |                      |
| [header 标题/+New]   | | <mod>.canvas.toolbar (画布栏 / 工具栏)         | | [tabs: Item type /   |
| [filter 搜索过滤]    | | [actions 操作] [Export SVG] [view] [zoom] [⤢]  | |        Items | BOM]  |
| [tree 目录树]        | +------------------------------------------------+ |                      |
|                      | |                                                | | [general 通用]       |
| - - - (split) - - -  | | <mod>.canvas.viewport (主画布 SVG)             | | [sections 分区面板]  |
| [device-palette /    | |                                                | | [items / bom-metrics |
|  rack-palette /      | |                                                | |  / cabling-panel /   |
|  trace-list 下半栏]  | |                                                | |  trace-panel]        |
|           [rail «/»] | +------------------------------------------------+ | [rail »/« 折叠条]    |
+----------------------+----------------------------------------------------+----------------------+
```

### 2.2 `topo` Multi-Zone Module (`Topo Builder / 拓扑构建器`)

Note: in `TopoModule` (`div.topo-split`), the collapsible YAML Code & Problems pane (`.topo-editor`) sits between the left sidebar and the right diagram/BOM stack; in the canonical schema its zone is `topo.right.*` (shorthands `topo.代码栏`, `topo.code`, `topo.yaml`, and `topo.右栏` all resolve to `topo.right.*`).

```text
+-------------------------+------------------------+-----------------------------------------------+
| topo.left-top (左上)    | topo.right             | topo.canvas (画布)                            |
| [header Topologies/+New]| (代码栏 / 右栏)        | +-------------------------------------------+ |
| [meta 拓扑名]           |                        | | topo.canvas.toolbar [+ New ▾ | Generate Layout]| |
| [list 拓扑列表]         | [yaml 源码编辑区       | | topo.canvas.slice-bar [Groups ▾ 分片菜单] | |
+-------------------------+  textarea (YAML)]      | +-------------------------------------------+ |
| topo.left-bottom (左下) |                        | | topo.canvas.viewport                      | |
| [dc-spec 机房规格]      |------------------------| | (虚拟拓扑切片图 TopoDiagramView SVG)      | |
| [group-general 组属性]  | [problems 校验错误栏]  | +-------------------------------------------+ |
| [partitions 分区键]     |                        | topo.bottom (底栏)                            |
| [port-pools 端口池]     | [rail «/» 折叠条]      | [header BOM + 连接 CSV 导出] [hardware 组硬件]|
| [link-editor 链路编辑]  |                        | [device-bom 设备BOM] [link-bom 链路BOM]       |
+-------------------------+------------------------+-----------------------------------------------+
```

---

## 3. Layer 2 — Human Chat Shorthand Rules / 聊天速记映射规则

Human chat inputs follow the forgiving `.`-separated pattern:

```text
<板块 / module>.<方位 / zone>[.<屏上标题 / heading>]
```

- **Case & punctuation normalization**: case-insensitive; spaces, `/`, `&`, and `_` inside English screen headings normalize to `-` (`Port pools` → `port-pools`, `BOM & metrics` → `bom-metrics`, `Link BOM` → `link-bom`).
- **2-segment defaults**:
  - `<mod>.左栏` (or `<mod>.left`) → `<mod>.left.tree` (for `topo.左上` → `topo.left-top.list`)
  - `<mod>.画布` (or `<mod>.canvas`) → `<mod>.canvas.viewport`
  - `<mod>.画布栏` / `<mod>.工具栏` / `<mod>.toolbar` → `<mod>.canvas.toolbar`

### 3.1 Scope (Module) Aliases / 板块别名表

| Chat Token (中文 / EN) | Canonical Prefix (`标准前缀`) | UI Tab Label |
|---|---|---|
| `顶栏`, `全局顶栏`, `topbar`, `header` | `shell.topbar` | `DC Lab` top header |
| `devices`, `device`, `设备`, `l10` | `devices` | `L10` › `Devices` |
| `optics`, `optic`, `cables`, `cable`, `光模块`, `线缆`, `光模块与线缆` | `optics` | `L10` › `Optics & Cables` |
| `racks`, `rack`, `机柜模板`, `机柜` | `racks` | `L11` › `Racks` |
| `designer`, `rack-designer`, `配柜`, `机柜设计`, `l11` | `designer` | `L11` › `Rack Designer` |
| `layout`, `dc-layout`, `机房`, `机房布局`, `l12` | `layout` | `L12` › `DC Layout` |
| `topo`, `topology`, `拓扑`, `拓扑构建` | `topo` | `L12` › `Topo Builder` |

- **`optics` sub-kind disambiguation (`光模块` vs `线缆`)**: `optics`, `optic`, and `光模块` default shared inspector headings (`general`) to `optics.right.optic-*` (`optics.right.optic-general`), whereas `线缆`, `cables`, and `cable` select `optics.right.cable-*` (`optics.right.cable-general`) whenever a heading exists on both `optic-*` and `cable-*` inspectors.

### 3.2 Spatial Zone Aliases / 方位别名表

| Chat Zone Token (中文 / EN) | Canonical Zone (`标准方位`) | Notes / 备注 |
|---|---|---|
| `左栏`, `左侧栏`, `sidebar`, `left` | `left` | 3-pane left sidebar (`topo` splits into `left-top` / `left-bottom`) |
| `左上`, `left-top` | `left-top` | `topo` upper sidebar (Topologies list & Topology name) |
| `左下`, `left-bottom` | `left-bottom` | `topo` lower sidebar (`TopoInspector`: `DC spec`, group & link editors) |
| `画布`, `主画布`, `中间`, `canvas` | `canvas` | Bare `<mod>.画布` resolves to `<mod>.canvas.viewport` |
| `画布栏`, `工具栏`, `toolbar` | `canvas.toolbar` | Canvas header bar (`Export SVG`, mode switches, zoom) |
| `底栏`, `底部`, `下栏`, `bottom` | `bottom` | `topo` bottom pane (`Hardware per group` / `Device BOM` / `Link BOM`) |
| `右栏`, `右侧栏`, `检查器`, `属性栏`, `inspector`, `right` | `right` | Right inspector pane (in `topo`, maps to `topo.right` code/problems pane) |
| `代码栏`, `源码栏`, `code`, `yaml` | `right` (in `topo`) | `topo.代码栏` → `topo.right.yaml`; `topo.代码栏.报错` → `topo.right.problems` |
| `折叠条`, `rail` | `<zone>.rail` | `左栏.折叠条` → `.left.rail`; `右栏.折叠条` → `.right.rail`; `topo.折叠条` → `topo.right.rail` |

### 3.3 Quick Translation Cheat-Sheet / 常用速记速查表

| Chat Shorthand (`聊天速记`) | Canonical Path (`标准 Path`) | Target UI Element |
|---|---|---|
| `顶栏.品牌` / `topbar.brand` | `shell.topbar.brand` | Brand logo (`BrandLogo`: tile + `dclab` wordmark) |
| `顶栏.板块栏` / `topbar.tabs` | `shell.topbar.tabs` | Global module switcher buttons |
| `顶栏.文件栏` / `顶栏.保存` | `shell.topbar.project` | Project name, folder status & `New / Open / Reload / Save / Save As` |
| `顶栏.打开菜单` / `topbar.open-menu` | `shell.topbar.open-menu` | `Open ▾` menu (`Open folder…`, `Open file…`, recent folders & files) |
| `顶栏.冲突弹窗` / `topbar.conflict-dialog` | `shell.topbar.conflict-dialog` | Save conflict (`Reload` / `Overwrite` / `Cancel`) & folder load-problems dialogs |
| `顶栏.主题` / `topbar.theme` | `shell.topbar.theme` | Light / Dark / System & style theme `<select>` |
| `devices.左栏` / `设备.左栏` | `devices.left.tree` | Devices category & item tree |
| `devices.右栏.source` / `设备.右栏.来源` | `devices.right.source` | Shared inspector `Source:` file line (`devices/default.json`, `(new)`, `Built-in`, `Not saved yet`) |
| `devices.右栏.general` / `设备.右栏.通用` | `devices.right.general` | Device `General` form (`Repeatable`, dimensions, power) |
| `devices.右栏.port groups` | `devices.right.port-groups` | Device `Port groups` editor |
| `devices.右栏.breakout profiles` | `devices.right.breakout-profiles` | Device `Breakout profiles` editor |
| `optics.左栏` / `光模块.左栏` | `optics.left.tree` | Optics & cable media tree |
| `optics.右栏.media` / `线缆.右栏.media` | `optics.right.cable-media` | Cable `Media` section (`Type`, `Power per end W`) |
| `racks.右栏.side elements` | `racks.right.side-elements` | Rack template `Side elements` editor |
| `racks.右栏.custom properties` / `机柜模板.右栏.自定义属性` | `racks.right.custom-properties` | Rack template `Custom properties` & global definitions manager |
| `designer.左栏.组件库` / `配柜.左栏.device palette` | `designer.left.device-palette` | Rack Designer lower `Device palette` |
| `designer.画布栏.操作` / `配柜.工具栏.模式` | `designer.canvas.actions` | `Elevation` / `Cabling` toggle & Duplicate/Delete device |
| `designer.右栏.bom` / `配柜.右栏.bom & metrics` | `designer.right.bom-metrics` | Rack `BOM & metrics` summary & `BomTreeTable` |
| `layout.左栏.机柜库` / `机房.左栏.rack palette` | `layout.left.rack-palette` | DC Layout lower `Rack palette` (`Assign rack`) |
| `layout.右栏.跨柜布线` / `layout.右栏.cabling` | `layout.right.cabling-panel` | `Cross-rack cabling` A/B side panel |
| `layout.右栏.链路追踪` / `layout.右栏.tracing` | `layout.right.trace-panel` | `Topo tracing` A/B sweep panel |
| `topo.左上.meta` / `拓扑.左上.名称` | `topo.left-top.meta` | `Topology name` input |
| `topo.左下.dc spec` / `拓扑.左下.机房规格` | `topo.left-bottom.dc-spec` | `DC spec` editor (`DC id`, `Colo rows`, `Colo columns`, `Colo power (kW)`, `Row blocks`, `Rows / block`, `Tiles / row`, `Row power (kW)`) |
| `topo.左下.port pools` / `拓扑.左下.端口池` | `topo.left-bottom.port-pools` | Group `Port pools` & pool optic selector |
| `topo.左下.partitions` / `拓扑.左下.分区` | `topo.left-bottom.partitions` | Group `Partitions` key, parent (`per`), equal/uneven split & sizes editor |
| `topo.画布.分片` / `topo.画布栏.groups` | `topo.canvas.slice-bar` | `Groups ▾` partition split & port-grid menu |
| `topo.底栏.device bom` / `拓扑.底栏.设备bom` | `topo.bottom.device-bom` | `Device BOM` table (devices & optics) |
| `topo.底栏.link bom` / `拓扑.底栏.链路bom` | `topo.bottom.link-bom` | Per-link-spec `Link BOM` & inline `Cable` / PN pickers |
| `topo.代码栏` / `topo.右栏.yaml` | `topo.right.yaml` | YAML source `<textarea>` with line gutter |
| `topo.代码栏.报错` / `topo.右栏.problems` | `topo.right.problems` | Validation & hardware/ID problems list |

---

## 4. Master Canonical Path Table / 标准路径总表

Every row below is machine-checked by `src/scenarios/ui-map-sync.test.ts` for path grammar, 1-to-1 uniqueness of both `Canonical Path` and `(Source Component, DOM / Section Hook)`, file existence, coverage of all 6 modules in `src/app/modules.ts`, and literal presence of the hook tokens in the source files.

| Canonical Path | Chat Shorthands | Source Component | DOM / Section Hook | UI Element (EN / 中文) |
|---|---|---|---|---|
| `shell.topbar.brand` | `顶栏.品牌`, `topbar.brand` | `src/app/brand-logo.tsx` (`src/app/top-bar.tsx`) | `className="brand"` (`aria-label="DC Lab"`) | Brand logo (three-bar tile + `dclab` wordmark) / 左上品牌标识 |
| `shell.topbar.tabs` | `顶栏.板块栏`, `topbar.tabs` | `src/app/top-bar.tsx` (`src/app/modules.ts`) | `className="tabs"` (`MODULES`) | Module switcher tabs / 六大板块切换栏 |
| `shell.topbar.project` | `顶栏.文件栏`, `topbar.project` | `src/app/project-menu.tsx` (`src/app/use-project-file.ts`) | `className="project-menu"` (`aria-label="Reload"`) | Project name, folder state & New/Open folder/Reload/Save/Save As / 项目名称、目录状态与新建/打开项目目录/重载/保存操作栏 |
| `shell.topbar.open-menu` | `顶栏.打开菜单`, `topbar.open-menu` | `src/app/recent-files-menu.tsx` | `Open folder…` + `Open file…` | `Open ▾` dropdown (`Open folder…`, `Open file…` & recent folders/files) / 打开下拉菜单（打开项目目录、单文件与最近记录） |
| `shell.topbar.conflict-dialog` | `顶栏.冲突弹窗`, `topbar.conflict-dialog` | `src/app/project-folder-dialogs.tsx` | `id="save-conflict-title"` + `id="folder-problems-title"` | Save conflict dialog (Reload / Overwrite / Cancel) & folder load-problems dialog / 保存文件冲突弹窗与目录加载报错弹窗 |
| `shell.topbar.theme` | `顶栏.主题`, `topbar.theme` | `src/app/theme-picker.tsx` | `className="theme-picker"` | Theme selector (Light/Dark/System & palettes) / 主题选择器 |
| `devices.left.header` | `devices.左栏.标题`, `设备.左栏.新建` | `src/features/devices/devices-module.tsx` (`src/features/devices/new-device-menu.tsx`, `src/ui/sidebar.tsx`) | `title="Devices"` + `className="sidebar-head"` | Devices sidebar header, `+ New` menu, Duplicate & Delete / 设备左栏头部与新建菜单 |
| `devices.left.filter` | `devices.左栏.搜索`, `设备.左栏.过滤` | `src/features/devices/devices-module.tsx` (`src/ui/sidebar.tsx`) | `title="Devices"` + `className="sidebar-filter"` | Devices filter box & Expand/Collapse all / 设备目录过滤栏 |
| `devices.left.tree` | `devices.左栏`, `设备.左栏` | `src/features/devices/devices-module.tsx` (`src/ui/sidebar.tsx`) | `title="Devices"` + `className="sidebar-list"` | Category → device type → vendor item tree / 设备分类与型号树 |
| `devices.left.rail` | `devices.左栏.折叠条`, `设备.左栏.折叠条` | `src/features/devices/devices-module.tsx` (`src/ui/module-layout.tsx`) | `DevicesModule` + `aria-label="Expand sidebar"` | Devices left sidebar collapse toggle & rail / 设备左栏折叠条 |
| `devices.canvas.toolbar` | `devices.画布栏`, `设备.工具栏` | `src/features/devices/devices-module.tsx` (`src/ui/canvas-frame.tsx`, `src/ui/undo-button.tsx`) | `Click a port; Ctrl/Shift-click to multi-select` + `className="canvas-toolbar"` | Faceplate toolbar, `Undo`, `Export SVG`, zoom & maximize / 设备面板工具栏与撤销按钮 |
| `devices.canvas.viewport` | `devices.画布`, `设备.画布` | `src/features/devices/drawing/device-drawing.tsx` (`src/features/devices/devices-module.tsx`) | `DeviceDrawing` + `Select or create a device.` | Interactive front/rear device faceplate SVG / 设备前后视图主画布 |
| `devices.right.rail` | `devices.右栏.折叠条`, `设备.右栏.折叠条` | `src/features/devices/devices-module.tsx` (`src/ui/module-layout.tsx`) | `DevicesModule` + `aria-label="Expand inspector"` | Devices right inspector collapse toggle & rail / 设备右栏折叠条 |
| `devices.right.tabs` | `devices.右栏.标签`, `设备.右栏.tabs` | `src/features/devices/device-inspector.tsx` (`src/features/items/item-tabs.tsx`) | `DeviceInspector` + `label: 'Item type'` | `Item type` / `Items (n)` inspector tabs / 设备类型与厂商条目切换栏 |
| `devices.right.source` | `devices.右栏.source`, `设备.右栏.来源` | `src/ui/item-source.tsx` (`src/features/devices/device-inspector.tsx`, `src/features/racks/rack-inspector.tsx`, `src/features/optics/optic-inspector.tsx`, `src/features/optics/cable-inspector.tsx`, `src/features/designer/design-inspector.tsx`, `src/features/layout/layout-inspector.tsx`, `src/features/topo/topo-inspector.tsx`, `src/features/items/item-tabs.tsx`) | `className="muted item-source"` + `Source: ` | Read-only item source file line (`Source: <path>`, `(new)`, `Built-in`, `Not saved yet`, shared by all inspectors) / 条目所属项目文件只读来源行（全检查器共用） |
| `devices.right.items` | `devices.右栏.items`, `设备.右栏.厂商型号` | `src/features/devices/devices-module.tsx` (`src/features/items/items-section.tsx`, `src/features/items/item-variant-editor.tsx`) | `target="device"` + `Section title="Item"` | Device vendor items list & SKU power/weight overrides / 设备厂商PN与规格覆盖面板 |
| `devices.right.general` | `devices.右栏.general`, `设备.右栏.通用` | `src/features/devices/device-general-form.tsx` | `<Section title="General">` | Device `General` form (category, RU/OU, power, `Repeatable`) / 设备基础属性表单 |
| `devices.right.power-input` | `devices.右栏.power input`, `设备.右栏.电源输入` | `src/features/devices/power-input-form.tsx` | `<Section title="Power input">` | Device `Power input` form (PSUs & PDU feed) / 设备电源模块与输入表单 |
| `devices.right.port-groups` | `devices.右栏.port groups`, `设备.右栏.端口组` | `src/features/devices/port-groups-editor.tsx` | `<Section title="Port groups"` | Device `Port groups` editor (`+ Group`) / 设备端口组编辑器 |
| `devices.right.breakout-profiles` | `devices.右栏.breakout profiles`, `设备.右栏.拆分配置` | `src/features/devices/breakout-profiles-editor.tsx` | `<Section title="Breakout profiles"` | Device `Breakout profiles` & port overrides editor / 端口拆分Profile编辑器 |
| `optics.left.header` | `optics.左栏.标题`, `光模块.左栏.新建` | `src/features/optics/optics-module.tsx` (`src/features/optics/new-optics-menu.tsx`, `src/ui/sidebar.tsx`) | `title="Optics & Cables"` + `className="sidebar-head"` | Optics & Cables sidebar header & `+ New` menu / 光模块与线缆左栏头部 |
| `optics.left.filter` | `optics.左栏.搜索`, `光模块.左栏.过滤` | `src/features/optics/optics-module.tsx` (`src/ui/sidebar.tsx`) | `title="Optics & Cables"` + `className="sidebar-filter"` | Optics & Cables filter input & Expand/Collapse all / 光模块与线缆过滤栏 |
| `optics.left.tree` | `optics.左栏`, `光模块.左栏` | `src/features/optics/optics-module.tsx` (`src/ui/sidebar.tsx`) | `title="Optics & Cables"` + `className="sidebar-list"` | Optics & cable media folder tree / 光模块与线缆目录树 |
| `optics.left.rail` | `optics.左栏.折叠条`, `光模块.左栏.折叠条` | `src/features/optics/optics-module.tsx` (`src/ui/module-layout.tsx`) | `OpticsModule` + `aria-label="Expand sidebar"` | Optics left sidebar collapse toggle & rail / 光模块左栏折叠条 |
| `optics.canvas.toolbar` | `optics.画布栏`, `光模块.工具栏` | `src/features/optics/optics-module.tsx` (`src/ui/canvas-frame.tsx`, `src/ui/undo-button.tsx`) | `OpticsModule` + `className="canvas-toolbar"` | Optic/cable canvas toolbar (`Undo`, `Export SVG`, zoom, maximize) / 光模块与线缆画布工具栏 |
| `optics.canvas.viewport` | `optics.画布`, `光模块.画布` | `src/features/optics/optic-drawing.tsx` (`src/features/optics/cable-drawing.tsx`, `src/features/optics/optics-module.tsx`) | `OpticDrawing` + `CableDrawing` + `Select or create an optic or cable.` | Optic transceiver or cable assembly schematic SVG / 光模块或线缆示意图画布 |
| `optics.right.rail` | `optics.右栏.折叠条`, `光模块.右栏.折叠条` | `src/features/optics/optics-module.tsx` (`src/ui/module-layout.tsx`) | `OpticsModule` + `aria-label="Expand inspector"` | Optics right inspector collapse toggle & rail / 光模块右栏折叠条 |
| `optics.right.tabs` | `optics.右栏.标签`, `光模块.右栏.tabs` | `src/features/optics/optics-module.tsx` (`src/features/items/item-tabs.tsx`) | `OpticsModule` + `label: 'Item type'` | `Item type` / `Items (n)` inspector tabs / 光模块或线缆条目切换栏 |
| `optics.right.items` | `optics.右栏.items`, `光模块.右栏.厂商型号` | `src/features/optics/optics-module.tsx` (`src/features/items/items-section.tsx`, `src/features/items/item-variant-editor.tsx`) | `OpticsModule` + `<Section title="Power">` | Optic/cable vendor SKUs & power override (`Power W` / `Power per end W`) / 光模块与线缆厂商PN面板 |
| `optics.right.optic-general` | `optics.右栏.general`, `光模块.右栏.通用` | `src/features/optics/optic-inspector.tsx` | `<Section title="General">` | Optic `General` section (Id, Name, Packaging) / 光模块基础信息 |
| `optics.right.optic-interface` | `optics.右栏.interface`, `光模块.右栏.接口` | `src/features/optics/optic-inspector.tsx` | `<Section title="Interface">` | Optic `Interface` section (Form factor, Speed, Heat sink, Reach) / 光模块接口规格 |
| `optics.right.optic-pigtail` | `optics.右栏.pigtail`, `光模块.右栏.尾纤` | `src/features/optics/optic-inspector.tsx` | `<Section title="Pigtail">` | Pigtail optic `Pigtail` section (legs, length, connector, gender) / 尾纤光模块参数 |
| `optics.right.optic-power` | `optics.右栏.power`, `光模块.右栏.功耗` | `src/features/optics/optic-inspector.tsx` | `<Section title="Power & weight">` | Optic `Power & weight` section / 光模块功耗与重量 |
| `optics.right.cable-general` | `线缆.右栏.general`, `optics.右栏.cable general` | `src/features/optics/cable-inspector.tsx` | `<Section title="General">` | Cable `General` section (Id, Name) / 线缆基础信息 |
| `optics.right.cable-media` | `optics.右栏.media`, `线缆.右栏.介质` | `src/features/optics/cable-inspector.tsx` | `<Section title="Media">` | Cable `Media` section (Type, fibers, color, max length, `Power per end W`) / 线缆介质与有源功耗 |
| `optics.right.cable-ends` | `optics.右栏.ends`, `线缆.右栏.两端接头` | `src/features/optics/cable-end-fields.tsx` (`src/features/optics/cable-inspector.tsx`) | `title="A end"` + `title="B end"` | Cable `A end` & `B end` connector editors / 线缆A/B两端连接器配置 |
| `optics.right.cable-mapping` | `optics.右栏.mapping`, `线缆.右栏.极性映射` | `src/features/optics/cable-inspector.tsx` | `<Section title="Mapping">` | Cable `Mapping` & polarity section / 光纤映射与极性配置 |
| `racks.left.header` | `racks.左栏.标题`, `机柜模板.左栏.新建` | `src/features/racks/racks-module.tsx` (`src/ui/sidebar.tsx`) | `title="Rack templates"` + `className="sidebar-head"` | Rack templates sidebar header & `+ New` / Duplicate / Delete / 机柜模板左栏头部 |
| `racks.left.filter` | `racks.左栏.搜索`, `机柜模板.左栏.过滤` | `src/features/racks/racks-module.tsx` (`src/ui/sidebar.tsx`) | `title="Rack templates"` + `className="sidebar-filter"` | Rack templates filter input & Expand/Collapse all / 机柜模板过滤栏 |
| `racks.left.tree` | `racks.左栏`, `机柜模板.左栏` | `src/features/racks/racks-module.tsx` (`src/ui/sidebar.tsx`) | `title="Rack templates"` + `className="sidebar-list"` | Rack template kind → template → vendor item tree / 机柜模板目录树 |
| `racks.left.rail` | `racks.左栏.折叠条`, `机柜模板.左栏.折叠条` | `src/features/racks/racks-module.tsx` (`src/ui/module-layout.tsx`) | `RacksModule` + `aria-label="Expand sidebar"` | Racks left sidebar collapse toggle & rail / 机柜模板左栏折叠条 |
| `racks.canvas.toolbar` | `racks.画布栏`, `机柜模板.工具栏` | `src/features/racks/racks-module.tsx` (`src/ui/canvas-frame.tsx`, `src/ui/undo-button.tsx`) | `RacksModule` + `className="canvas-toolbar"` | Rack template canvas toolbar (`Undo`, `Export SVG`, zoom, maximize) / 机柜模板画布工具栏 |
| `racks.canvas.viewport` | `racks.画布`, `机柜模板.画布` | `src/features/racks/rack-template-drawing.tsx` (`src/features/racks/footprint-drawing.tsx`, `src/features/racks/racks-module.tsx`) | `RackTemplateDrawing` + `Select or create a rack template.` | Rack frame & tile footprint SVG drawing / 机柜结构与占地主画布 |
| `racks.right.rail` | `racks.右栏.折叠条`, `机柜模板.右栏.折叠条` | `src/features/racks/racks-module.tsx` (`src/ui/module-layout.tsx`) | `RacksModule` + `aria-label="Expand inspector"` | Racks right inspector collapse toggle & rail / 机柜模板右栏折叠条 |
| `racks.right.tabs` | `racks.右栏.标签`, `机柜模板.右栏.tabs` | `src/features/racks/racks-module.tsx` (`src/features/items/item-tabs.tsx`) | `RacksModule` + `label: 'Item type'` | `Item type` / `Items (n)` inspector tabs / 机柜模板与厂商条目切换栏 |
| `racks.right.items` | `racks.右栏.items`, `机柜模板.右栏.厂商型号` | `src/features/racks/racks-module.tsx` (`src/features/items/items-section.tsx`) | `target="rack"` + `Items (` | Rack vendor items list & SKU editor / 机柜厂商PN条目面板 |
| `racks.right.general` | `racks.右栏.general`, `机柜模板.右栏.通用` | `src/features/racks/rack-inspector.tsx` | `<Section title="General">` | Rack `General` section (Kind, Units, RU/OU) / 机柜基础参数 |
| `racks.right.dimensions` | `racks.右栏.dimensions`, `机柜模板.右栏.尺寸` | `src/features/racks/rack-inspector.tsx` | `<Section title="Dimensions">` | Rack `Dimensions` & tile footprint summary / 机柜宽高深与地砖占地 |
| `racks.right.limits` | `racks.右栏.limits`, `机柜模板.右栏.负载限制` | `src/features/racks/rack-inspector.tsx` | `<Section title="Limits">` | Rack `Limits` section (weight & max power W) / 机柜承重与功率上限 |
| `racks.right.side-elements` | `racks.右栏.side elements`, `机柜模板.右栏.侧边空间` | `src/features/racks/side-elements-editor.tsx` | `<Section title="Side elements">` | Rack `Side elements` editor (`+ Left` / `+ Right` PDU bays & sidepods; per-element slot list: unit range, bottom `RU`/`OU`, `Height`, ✕, `+ Slot`) / 机柜两侧扩展位编辑器（含槽位列表） |
| `racks.right.custom-properties` | `racks.右栏.custom properties`, `机柜模板.右栏.自定义属性` | `src/features/properties/custom-properties-section.tsx` (`src/features/racks/rack-inspector.tsx`) | `target="rack"` + `<Section title="Custom properties"` | Rack `Custom properties` values & global definitions manager (`+ Property`, `Manage`) / 机柜自定义属性与全局字段管理 |
| `designer.left.header` | `designer.左栏.标题`, `配柜.左栏.新建` | `src/features/designer/designer-module.tsx` (`src/features/designer/new-design-form.tsx`, `src/ui/sidebar.tsx`) | `title="Rack designs"` + `className="sidebar-head"` | Rack designs header, `+ New` form, Duplicate & Delete / 配柜方案左栏头部 |
| `designer.left.filter` | `designer.左栏.搜索`, `配柜.左栏.过滤` | `src/features/designer/designer-module.tsx` (`src/ui/sidebar.tsx`) | `title="Rack designs"` + `className="sidebar-filter"` | Rack designs filter input & Expand/Collapse all / 配柜方案过滤栏 |
| `designer.left.tree` | `designer.左栏`, `配柜.左栏` | `src/features/designer/designer-module.tsx` (`src/ui/sidebar.tsx`) | `title="Rack designs"` + `className="sidebar-split-top"` | Rack designs tree grouped by rack template / 配柜方案列表树 |
| `designer.left.device-palette` | `designer.左栏.device palette`, `配柜.左栏.组件库` | `src/features/designer/device-palette.tsx` | `Device palette` + `className="palette-list"` | Lower draggable/double-click `Device palette` / 可拖拽上架设备组件库 |
| `designer.left.rail` | `designer.左栏.折叠条`, `配柜.左栏.折叠条` | `src/features/designer/designer-module.tsx` (`src/ui/module-layout.tsx`) | `module="designer"` + `aria-label="Expand sidebar"` | Designer left sidebar collapse toggle & rail / 配柜左栏折叠条 |
| `designer.canvas.toolbar` | `designer.画布栏`, `配柜.画布栏` | `src/features/designer/designer-module.tsx` (`src/ui/canvas-frame.tsx`) | `DesignerModule` + `className="canvas-toolbar"` | Rack design canvas toolbar container / 配柜画布顶栏 |
| `designer.canvas.actions` | `designer.画布栏.操作`, `配柜.工具栏.模式` | `src/features/designer/designer-module.tsx` (`src/ui/undo-button.tsx`) | `Elevation` + `Cabling` + `aria-label="Duplicate device"` | `Elevation` / `Cabling` switch, Duplicate/Delete placement & `Undo` buttons / 立面与布线切换、设备操作及撤销按钮 |
| `designer.canvas.view` | `designer.画布栏.视图`, `配柜.工具栏.过滤` | `src/features/designer/device-filter-menu.tsx` (`src/features/designer/designer-module.tsx`) | `FaceMenu` + `DeviceFilterMenu` + `CableTypeMenu` | Front/Rear face, device & cable-type visibility menus / 前后立面与设备线缆显示菜单 |
| `designer.canvas.zoom` | `designer.画布栏.缩放`, `配柜.工具栏.zoom` | `src/ui/canvas-frame.tsx` | `aria-label="Zoom out"` + `className="zoom-level"` + `aria-label="Zoom in"` | Canvas zoom controls (`−`, `%`, `+`, shared by all `CanvasFrame` modules) / 画布缩放控制组 |
| `designer.canvas.maximize` | `designer.画布栏.最大化`, `配柜.工具栏.全屏` | `src/ui/canvas-frame.tsx` | `'Maximize'` + `aria-label="Restore panels"` | Canvas maximize / restore panels toggle (`⤢` / `⤡`, shared by `CanvasFrame`) / 画布最大化按钮 |
| `designer.canvas.viewport` | `designer.画布`, `配柜.画布` | `src/features/designer/rack-elevation.tsx` (`src/features/designer/cabling-view.tsx`, `src/features/designer/designer-module.tsx`) | `RackElevation` + `CablingView` + `Select or create a rack design.` | Interactive rack elevation or port-to-port cabling SVG / 机柜立面与柜内布线主画布 |
| `designer.right.rail` | `designer.右栏.折叠条`, `配柜.右栏.折叠条` | `src/features/designer/designer-module.tsx` (`src/ui/module-layout.tsx`) | `module="designer"` + `aria-label="Expand inspector"` | Designer right inspector collapse toggle & rail (default 640 px) / 配柜右栏折叠条 |
| `designer.right.tabs` | `designer.右栏.标签`, `配柜.右栏.tabs` | `src/features/designer/design-inspector.tsx` (`src/ui/item-id-field.tsx`) | `itemKey="rackDesigns"` + `label="Name"` + `label: 'BOM & metrics'` | Design `Id` / `Name` / `Abbreviation` fields & `BOM & metrics` / `Device` / `Cables` tabs / 配柜右栏顶部（Id、名称、简称）与三标签切换 |
| `designer.right.bom-metrics` | `designer.右栏.bom`, `配柜.右栏.bom & metrics` | `src/features/designer/rack-summary-panel.tsx` | `RackSummaryPanel` + `<Section title="BOM">` | Rack power/weight metrics, warnings & `BomTreeTable` / 单柜功耗承重指标与BOM树表 |
| `designer.right.device` | `designer.右栏.device`, `配柜.右栏.设备实例` | `src/features/designer/placement-panel.tsx` (`src/features/designer/group-optics-editor.tsx`) | `<Section title="Instance">` + `<Section title="Port groups (this instance)">` | Placed device `Instance`, per-group optics & `Ports` mini-faceplate / 已上架设备实例与端口模块配置 |
| `designer.right.cables` | `designer.右栏.cables`, `配柜.右栏.柜内线缆` | `src/features/designer/cables-panel.tsx` (`src/features/designer/cable-editor.tsx`) | `<Section title="In-rack cables"` | `In-rack cables` list (`+ Cable`) & A/B endpoint run editor / 柜内线缆列表与连线编辑器 |
| `layout.left.header` | `layout.左栏.标题`, `机房.左栏.新建` | `src/features/layout/layout-module.tsx` (`src/ui/sidebar.tsx`) | `title="DC layouts"` + `className="sidebar-head"` | DC layouts sidebar header & `+ New` / Duplicate / Delete / 机房布局左栏头部 |
| `layout.left.filter` | `layout.左栏.搜索`, `机房.左栏.过滤` | `src/features/layout/layout-module.tsx` (`src/ui/sidebar.tsx`) | `title="DC layouts"` + `className="sidebar-filter"` | DC layouts filter input & Expand/Collapse all / 机房布局过滤栏 |
| `layout.left.tree` | `layout.左栏`, `机房.左栏` | `src/features/layout/layout-module.tsx` (`src/ui/sidebar.tsx`) | `title="DC layouts"` + `defaultExpandItems` + `sidebar-subitem` + `className="sidebar-split-top"` | DC layouts → colo (`C01`, `C02`…) tree (upper sidebar split) / 机房布局与机房模块（Colo）树 |
| `layout.left.rack-palette` | `layout.左栏.rack palette`, `机房.左栏.机柜库` | `src/features/layout/rack-palette.tsx` | `Rack palette` + `Assign rack` | Lower `Rack palette` (`Layout` & `Cabling` modes) / 机柜方案摆放面板 |
| `layout.left.trace-list` | `layout.左栏.traces`, `机房.左栏.追踪列表` | `src/features/layout/trace-panel.tsx` | `Traces` + `aria-label="Delete trace"` | Lower `Traces` session list (`Tracing` mode) / 拓扑追踪记录列表 |
| `layout.left.rail` | `layout.左栏.折叠条`, `机房.左栏.折叠条` | `src/features/layout/layout-module.tsx` (`src/ui/module-layout.tsx`) | `LayoutModule` + `aria-label="Expand sidebar"` | Layout left sidebar collapse toggle & rail / 机房左栏折叠条 |
| `layout.canvas.toolbar` | `layout.画布栏`, `机房.画布栏` | `src/features/layout/layout-module.tsx` (`src/ui/canvas-frame.tsx`) | `LayoutModule` + `className="canvas-toolbar"` | Floor-plan canvas toolbar bar / 机房画布顶栏 |
| `layout.canvas.actions` | `layout.画布栏.操作`, `机房.工具栏.添加` | `src/features/layout/layout-toolbar.tsx` (`src/ui/undo-button.tsx`) | `+ Colo` + `+ Add ▾` + `title="Undo (Ctrl+Z)"` + `className="toolbar-group"` | `+ Colo` (DC overview) / `+ Add ▾` (Row/Aisle/Tray/PDU/Cooling/Door), Duplicate, Delete & Undo / 机房与Colo添加、复制、删除及撤销栏 |
| `layout.canvas.view` | `layout.画布栏.视图`, `机房.工具栏.模式` | `src/features/layout/layout-module.tsx` (`src/features/layout/layout-toolbar.tsx`) | `label="View mode"` + `Rotate view 90° clockwise` | `Layout / Cabling / Tracing` switch, `View` layer menu & 90° rotation / 机房模式切换与旋转控制 |
| `layout.canvas.viewport` | `layout.画布`, `机房.画布` | `src/features/layout/layout-canvas.tsx` (`src/features/layout/dc-canvas.tsx`, `src/features/layout/trace-view.tsx`, `src/features/layout/layout-module.tsx`) | `DcCanvas` + `data-dc-plan` + `LayoutCanvas` + `TraceView` + `Select or create a DC layout.` | Interactive DC overview plan, colo floor plan, or traced topology diagram SVG / 整机房（DC）总览图、Colo平面图与链路追踪主画布 |
| `layout.right.rail` | `layout.右栏.折叠条`, `机房.右栏.折叠条` | `src/features/layout/layout-module.tsx` (`src/ui/module-layout.tsx`) | `module="layout"` + `aria-label="Expand inspector"` | Layout right inspector collapse toggle & rail (default 640 px) / 机房右栏折叠条 |
| `layout.right.inspector` | `layout.右栏.inspector`, `机房.右栏.属性` | `src/features/layout/layout-inspector.tsx` (`src/features/layout/tile-panel.tsx`, `src/features/layout/element-panel.tsx`, `src/ui/item-id-field.tsx`) | `DcInspector` + `<Section title="Layout">` + `itemKey="layouts"` + `label="Name"` + `<Section title="Colo">` + `label="X mm"` + `<Section title="Rack area">` + `<Section title="Selection">` | DC / colo inspector (layout `Id`/`Name`, colo name, power budget kW, X/Y position), rack area & selected element editor / 机房与Colo属性（布局Id与名称、Colo名称、功耗预算、位置）、机柜区与选中元素编辑面板 |
| `layout.right.bom-metrics` | `layout.右栏.bom`, `机房.右栏.汇总与bom` | `src/features/layout/dc-summary-panel.tsx` | `<Section title="DC totals">` + `data-per-colo-table` + `Spare kW` + `Empty rows` + `<Section title="DC BOM">` | `DC totals`, per-colo summary table (racks, IT/budget/spare kW, tiles, empty rows), row/PDU/sidecar tables & `DC BOM` / 机房总功耗指标、分Colo汇总表（机柜、IT/预算/余量kW、地砖、空列）与整机房BOM |
| `layout.right.cabling-panel` | `layout.右栏.cabling`, `机房.右栏.跨柜布线` | `src/features/layout/cross-cabling-panel.tsx` | `<Section title="Cross-rack cabling">` | Cabling-mode `Cross-rack cabling` A/B rack connector & cable picker / 跨机柜A/B端配线面板 |
| `layout.right.trace-panel` | `layout.右栏.tracing`, `机房.右栏.链路追踪` | `src/features/layout/trace-panel.tsx` | `<Section title="Topo tracing"` | Tracing-mode `Topo tracing` A/B port sweep & `Trace` runner / 跨柜拓扑追踪配置面板 |
| `topo.left-top.header` | `topo.左上.标题`, `拓扑.左上.新建` | `src/features/topo/topo-module.tsx` (`src/ui/sidebar.tsx`) | `title="Topologies"` + `className="sidebar-head"` | Topologies header & `+ New` / Duplicate / Delete / 拓扑列表头部与新建按钮 |
| `topo.left-top.meta` | `topo.左上.meta`, `拓扑.左上.名称` | `src/features/topo/topo-module.tsx` | `className="pad topo-name"` + `aria-label="Topology name"` | `Topology name` input / 拓扑名称输入栏 |
| `topo.left-top.list` | `topo.左上`, `拓扑.左上.列表` | `src/features/topo/topo-module.tsx` (`src/ui/sidebar.tsx`) | `title="Topologies"` + `className="sidebar-split-top"` | Filterable topologies list (upper sidebar pane) / 拓扑文件列表 |
| `topo.left-bottom.dc-spec` | `topo.左下.dc spec`, `拓扑.左下.机房规格` | `src/features/topo/topo-inspector.tsx` (`src/ui/item-id-field.tsx`) | `itemKey="topologies"` + `<h3>DC spec</h3>` + `label="DC id"` + `label="Colo rows"` + `label="Colo columns"` + `label="Colo power (kW)"` + `label="Row blocks"` | Topology `Id` field & idle `DC spec` editor (`DC id`, `Colo rows`, `Colo columns`, `Colo power (kW)`, `Row blocks`, `Rows / block`, `Tiles / row`, `Row power (kW)` & derived per-colo / DC summary) / 拓扑Id与未选中时的机房及Colo网格规格编辑面板 |
| `topo.left-bottom.group-general` | `topo.左下.group`, `拓扑.左下.组属性` | `src/features/topo/topo-inspector.tsx` | `title="Device set group"` + `aria-label="Device ID format"` + `aria-label="Row position"` | Selected `Device set group` general fields, `id_format` chips/preview, `Device type`, `Rack design` & `Row position` / 设备集合组基础属性、ID模板、配柜模板与行内位置选择 |
| `topo.left-bottom.partitions` | `topo.左下.partitions`, `拓扑.左下.分区` | `src/features/topo/topo-inspector.tsx` | `<Section title="Partitions"` + `aria-label="Add partition"` + `— (whole group)` + `Equal (count)` + `Uneven (sizes)` | Group `Partitions` key, parent (`per`), equal/uneven split & sizes editor / 设备组分区树（父分区 `per` 与均分/非均分 `sizes`）编辑区 |
| `topo.left-bottom.port-pools` | `topo.左下.port pools`, `拓扑.左下.端口池` | `src/features/topo/topo-inspector.tsx` | `<Section title="Port pools"` + `aria-label="Add port pool"` | Group `Port pools` patterns & per-pool optic selector / 端口池与光模块选择器 |
| `topo.left-bottom.link-editor` | `topo.左下.link`, `拓扑.左下.链路` | `src/features/topo/topo-inspector.tsx` (`src/features/topo/link-panel-editors.tsx`) | `title="Link"` + `From filters` + `<Section title="Pattern">` + `<Section title="Map"` + `+ Add mapping` + `aria-label="Link cable"` | Selected `Link` spec editor (`From`/`To` key chips & filters, `Pattern`, `Map`, `Cable`) / 拓扑链路规则、键值变量芯片、过滤条件、映射与线缆编辑器 |
| `topo.canvas.toolbar` | `topo.画布栏`, `拓扑.工具栏` | `src/features/topo/topo-new-menu.tsx` (`src/features/topo/topo-module.tsx`, `src/features/topo/generate-layout-dialog.tsx`, `src/ui/canvas-frame.tsx`, `src/ui/undo-button.tsx`) | `TopoNewMenu` + `Generate Layout` + `className="canvas-toolbar"` | Virtual topology toolbar (`+ New ▾` group/link, `Generate Layout`, `Undo`, `Export SVG`, zoom, maximize) / 拓扑图工具栏（新建、生成机房布局、撤销、导出SVG与缩放） |
| `topo.canvas.slice-bar` | `topo.画布.分片`, `拓扑.画布栏.groups` | `src/features/topo/diagram-menu.tsx` | `Groups ▾` + `Split by partition (outer › inner)` | `Groups ▾` dropdown (partition split nesting, `Port grids`, `Reset box positions`) / 分区嵌套切片与端口网格菜单 |
| `topo.canvas.viewport` | `topo.画布`, `拓扑.画布` | `src/features/topo/topo-diagram.tsx` (`src/features/topo/topo-module.tsx`) | `TopoDiagramView` + `No device set groups to draw.` | Interactive virtual topology slice SVG diagram / 虚拟拓扑切片主画布 |
| `topo.bottom.header` | `topo.底栏.标题`, `拓扑.底栏.导出` | `src/features/topo/topo-bom.tsx` | `className="topo-bom-head"` + `Export BOM CSV` + `Export Connections CSV` | `Estimated BOM From Virtual Topo` header & unified CSV exports / 拓扑BOM顶栏与统一CSV导出按钮 |
| `topo.bottom.hardware` | `topo.底栏.hardware`, `拓扑.底栏.组硬件` | `src/features/topo/topo-bom.tsx` | `Estimated BOM From Virtual Topo` + `<Section title="Hardware per group">` | Summary stats & `Hardware per group` table / 拓扑统计指标与设备组硬件表 |
| `topo.bottom.device-bom` | `topo.底栏.device bom`, `拓扑.底栏.设备bom` | `src/features/topo/topo-bom.tsx` | `<Section title="Device BOM">` + `showExport={false}` | `Device BOM` procurement table (devices & optics) / 拓扑设备与光模块BOM表 |
| `topo.bottom.link-bom` | `topo.底栏.link bom`, `拓扑.底栏.链路bom` | `src/features/topo/topo-connections.tsx` | `<Section title="Link BOM">` + `className="table topo-bom-hw topo-cable-bom"` | Per-link-spec `Link BOM` table & inline `Cable` / PN pickers / 拓扑按链路规格线缆BOM面板 |
| `topo.right.yaml` | `topo.代码栏`, `topo.右栏.yaml`, `拓扑.代码栏` | `src/features/topo/topo-editor.tsx` | `className="topo-code"` + `aria-label="Topology source (YAML)"` | Line-numbered YAML source `<textarea>` / 拓扑YAML源码编辑区 |
| `topo.right.problems` | `topo.代码栏.报错`, `topo.右栏.problems` | `src/features/topo/topo-editor.tsx` | `topo-problems` + `No problems.` | Live parse, schema, device-ID & hardware problems list / 拓扑实时校验问题栏 |
| `topo.right.rail` | `topo.折叠条`, `topo.代码栏.折叠条`, `topo.右栏.rail` | `src/features/topo/topo-module.tsx` | `aria-label="Hide the code"` + `aria-label="Show the code"` | YAML code pane collapse button (`«`) & collapsed rail (`» Code`) / 拓扑代码栏折叠开关与折叠条 |
