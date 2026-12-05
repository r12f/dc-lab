import { describe, expect, it } from 'vitest';
import { MODULES } from '../../app/modules';

const rawRepoFiles = import.meta.glob(
  ['../../../README.md', '../../../spec/**/*.md', '../../../docs/agents/*.md', '../../**/*.{ts,tsx}', '../../../src/styles/*.css'],
  { query: '?raw', import: 'default', eager: true },
) as Record<string, string>;

/** Normalize Vite glob keys (`../../../spec/app/ui-map.md` or `../../app/top-bar.tsx`) to repo-relative paths (`spec/app/ui-map.md`, `src/app/top-bar.tsx`). */
const REPO_FILES = new Map<string, string>(
  Object.entries(rawRepoFiles).map(([k, content]) => {
    if (k.startsWith('../../../')) return [k.slice('../../../'.length), content];
    if (k.startsWith('../../')) return [`src/${k.slice('../../'.length)}`, content];
    return [k, content];
  }),
);

export const CANONICAL_PATH_RE = /^(shell|devices|optics|racks|designer|layout|topo)\.[a-z0-9-]+(\.[a-z0-9-]+)?$/;

const ALLOWED_ZONES: Record<string, readonly string[]> = {
  shell: ['topbar'],
  devices: ['left', 'canvas', 'right'],
  optics: ['left', 'canvas', 'right'],
  racks: ['left', 'canvas', 'right'],
  designer: ['left', 'canvas', 'right'],
  layout: ['left', 'canvas', 'right'],
  topo: ['left-top', 'left-bottom', 'canvas', 'bottom', 'right'],
};

const MODULE_ALIASES: Readonly<Record<string, string>> = {
  devices: 'devices',
  device: 'devices',
  设备: 'devices',
  l10: 'devices',
  optics: 'optics',
  optic: 'optics',
  cables: 'optics',
  cable: 'optics',
  光模块: 'optics',
  线缆: 'optics',
  光模块与线缆: 'optics',
  racks: 'racks',
  rack: 'racks',
  机柜模板: 'racks',
  机柜: 'racks',
  designer: 'designer',
  'rack-designer': 'designer',
  配柜: 'designer',
  机柜设计: 'designer',
  l11: 'designer',
  layout: 'layout',
  'dc-layout': 'layout',
  机房: 'layout',
  机房布局: 'layout',
  l12: 'layout',
  topo: 'topo',
  topology: 'topo',
  拓扑: 'topo',
  拓扑构建: 'topo',
};

function expectedTwoSegmentDefault(shorthand: string): string | undefined {
  const parts = shorthand.trim().toLowerCase().split('.');
  if (parts.length !== 2) return undefined;
  const mod = MODULE_ALIASES[parts[0]];
  if (!mod) return undefined;
  const zone = parts[1];
  if (['左栏', '左侧栏', 'sidebar', 'left'].includes(zone) && mod !== 'topo') {
    return `${mod}.left.tree`;
  }
  if (['左上', 'left-top'].includes(zone) && mod === 'topo') {
    return 'topo.left-top.list';
  }
  if (['画布', '主画布', '中间', 'canvas'].includes(zone)) {
    return `${mod}.canvas.viewport`;
  }
  if (['画布栏', '工具栏', 'toolbar'].includes(zone)) {
    return `${mod}.canvas.toolbar`;
  }
  if (['代码栏', '源码栏', 'code', 'yaml'].includes(zone) && mod === 'topo') {
    return 'topo.right.yaml';
  }
  if (['折叠条', 'rail'].includes(zone) && mod === 'topo') {
    return 'topo.right.rail';
  }
  return undefined;
}

export interface UiMapRow {
  lineNumber: number;
  canonicalPath: string;
  shorthands: string[];
  primaryComponentFile: string;
  componentFiles: string[];
  domAnchorRaw: string;
  hookSnippets: string[];
  description: string;
}

export interface CheatSheetRow {
  lineNumber: number;
  shorthands: string[];
  canonicalPath: string;
  targetDescription: string;
}

function extractBackticks(cell: string): string[] {
  return [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
}

function parseSingleBacktickCell(cell: string, columnLabel: string, lineNumber: number): string {
  const match = /^`([^`]+)`$/.exec(cell.trim());
  if (!match) {
    throw new Error(
      `Malformed ${columnLabel} cell at line ${lineNumber}: expected a single backticked token, got "${cell}"`,
    );
  }
  return match[1];
}

function isSeparatorRow(cells: readonly string[]): boolean {
  return cells.length > 0 && cells.every((c) => /^:?-+:?$/.test(c));
}

function splitMarkdownRow(line: string): string[] {
  const trimmed = line.trim();
  const inner = trimmed.startsWith('|') ? trimmed.slice(1) : trimmed;
  const withoutTrailing = inner.endsWith('|') ? inner.slice(0, -1) : inner;
  return withoutTrailing.split('|').map((c) => c.trim());
}

/** Parse Section 4 ("Master Canonical Path Table") rows from `spec/app/ui-map.md`. */
export function parseMasterCanonicalTable(markdown: string): UiMapRow[] {
  const lines = markdown.split(/\r?\n/);
  const headingIdx = lines.findIndex((l) => /^##\s+4\.\s+Master Canonical Path Table\b/.test(l));
  if (headingIdx < 0) {
    throw new Error('Missing "## 4. Master Canonical Path Table" heading in spec/app/ui-map.md');
  }

  const rows: UiMapRow[] = [];
  let inTable = false;

  for (let i = headingIdx + 1; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const line = lines[i].trim();
    if (line.startsWith('## ')) break;
    if (!line.startsWith('|')) {
      if (inTable) break;
      continue;
    }
    const cells = splitMarkdownRow(line);
    if (cells.length !== 5) {
      throw new Error(`Malformed Master Canonical Path Table row at line ${lineNo}: expected 5 columns, got ${cells.length}`);
    }
    if (!inTable && cells[0] === 'Canonical Path') {
      inTable = true;
      continue;
    }
    if (inTable && rows.length === 0 && isSeparatorRow(cells)) {
      continue;
    }
    inTable = true;

    const canonicalPath = parseSingleBacktickCell(cells[0], 'Canonical Path', lineNo);
    const shorthands = extractBackticks(cells[1]);
    const componentFiles = extractBackticks(cells[2]);
    const primaryComponentFile = componentFiles[0] ?? '';
    const domAnchorRaw = cells[3];
    const hookSnippets = extractBackticks(cells[3]);

    rows.push({
      lineNumber: lineNo,
      canonicalPath,
      shorthands,
      primaryComponentFile,
      componentFiles,
      domAnchorRaw,
      hookSnippets,
      description: cells[4],
    });
  }

  return rows;
}

/** Parse Section 3.3 ("Quick Translation Cheat-Sheet") rows from `spec/app/ui-map.md`. */
export function parseCheatSheetTable(markdown: string): CheatSheetRow[] {
  const lines = markdown.split(/\r?\n/);
  const headingIdx = lines.findIndex((l) => /^###\s+3\.3\s+Quick Translation Cheat-Sheet\b/.test(l));
  if (headingIdx < 0) {
    throw new Error('Missing "### 3.3 Quick Translation Cheat-Sheet" heading in spec/app/ui-map.md');
  }

  const rows: CheatSheetRow[] = [];
  let inTable = false;
  for (let i = headingIdx + 1; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const line = lines[i].trim();
    if (line.startsWith('## ') || line.startsWith('### ')) break;
    if (!line.startsWith('|')) {
      if (inTable) break;
      continue;
    }
    const cells = splitMarkdownRow(line);
    if (cells.length !== 3) {
      throw new Error(`Malformed Quick Translation Cheat-Sheet row at line ${lineNo}: expected 3 columns, got ${cells.length}`);
    }
    if (!inTable && cells[0].startsWith('Chat Shorthand')) {
      inTable = true;
      continue;
    }
    if (inTable && rows.length === 0 && isSeparatorRow(cells)) {
      continue;
    }
    inTable = true;

    const shorthands = extractBackticks(cells[0]);
    if (shorthands.length === 0) {
      throw new Error(`Malformed Quick Translation Cheat-Sheet row at line ${lineNo}: missing backticked shorthand(s)`);
    }
    const canonicalPath = parseSingleBacktickCell(cells[1], 'Canonical Path', lineNo);
    rows.push({
      lineNumber: lineNo,
      shorthands,
      canonicalPath,
      targetDescription: cells[2],
    });
  }
  return rows;
}

/** Parse Section 3.3 ("Quick Translation Cheat-Sheet") target canonical paths. */
export function parseCheatSheetCanonicalPaths(markdown: string): string[] {
  return parseCheatSheetTable(markdown).map((r) => r.canonicalPath);
}

export function validateCheatSheetRows(
  cheatRows: readonly CheatSheetRow[],
  masterRows: readonly UiMapRow[],
): string[] {
  const errors: string[] = [];
  const masterSet = new Set(masterRows.map((r) => r.canonicalPath));
  const shorthandOwners = new Map<string, string>();

  for (const row of masterRows) {
    for (const sh of row.shorthands) {
      shorthandOwners.set(sh.toLowerCase(), row.canonicalPath);
    }
  }

  for (const row of cheatRows) {
    const loc = `cheat-sheet line ${row.lineNumber} (${row.canonicalPath})`;
    if (!masterSet.has(row.canonicalPath)) {
      errors.push(`${loc}: canonical path "${row.canonicalPath}" does not exist in Master Canonical Path Table`);
    }
    for (const sh of row.shorthands) {
      const key = sh.toLowerCase();
      const expectedDefault = expectedTwoSegmentDefault(sh);
      if (expectedDefault && expectedDefault !== row.canonicalPath) {
        errors.push(`${loc}: 2-segment shorthand "${sh}" must resolve to default "${expectedDefault}", not "${row.canonicalPath}"`);
      }
      const existing = shorthandOwners.get(key);
      if (existing && existing !== row.canonicalPath) {
        errors.push(`${loc}: shorthand "${sh}" maps to "${row.canonicalPath}", colliding with "${existing}"`);
      } else {
        shorthandOwners.set(key, row.canonicalPath);
      }
    }
  }

  return errors;
}

export function validateUiMapRows(
  rows: readonly UiMapRow[],
  options: {
    moduleIds?: readonly string[];
    fileExists?: (relPath: string) => boolean;
    readSource?: (relPath: string) => string;
  } = {},
): string[] {
  const moduleIds = options.moduleIds ?? MODULES.map((m) => m.id);
  const fileExists = options.fileExists ?? ((rel: string) => REPO_FILES.has(rel));
  const readSource = options.readSource ?? ((rel: string) => REPO_FILES.get(rel) ?? '');

  const errors: string[] = [];
  if (rows.length === 0) {
    errors.push('Master canonical path table has 0 rows');
    return errors;
  }

  const seenPaths = new Map<string, number>();
  const seenTargets = new Map<string, string>();
  const seenShorthands = new Map<string, string>();
  const coveredScopes = new Set<string>();

  for (const row of rows) {
    const loc = `line ${row.lineNumber} (${row.canonicalPath})`;

    // 1. Uniform canonical path style & <= 3 segments
    if (!CANONICAL_PATH_RE.test(row.canonicalPath)) {
      errors.push(`${loc}: canonical path "${row.canonicalPath}" does not match ${CANONICAL_PATH_RE}`);
    } else {
      const [scope, zone] = row.canonicalPath.split('.');
      coveredScopes.add(scope);
      const allowedZones = ALLOWED_ZONES[scope] ?? [];
      if (!allowedZones.includes(zone)) {
        errors.push(`${loc}: zone "${zone}" is not allowed for scope "${scope}" (allowed: ${allowedZones.join(', ')})`);
      }
    }

    // 2. Unique canonical path expression
    const prevLine = seenPaths.get(row.canonicalPath);
    if (prevLine !== undefined) {
      errors.push(`${loc}: duplicate canonical path "${row.canonicalPath}" (first seen at line ${prevLine})`);
    } else {
      seenPaths.set(row.canonicalPath, row.lineNumber);
    }

    // 3. Disjoint chat shorthands across rows & 2-segment default consistency
    if (row.shorthands.length === 0) {
      errors.push(`${loc}: missing backticked chat shorthand example(s)`);
    }
    for (const sh of row.shorthands) {
      const expectedDefault = expectedTwoSegmentDefault(sh);
      if (expectedDefault && expectedDefault !== row.canonicalPath) {
        errors.push(`${loc}: 2-segment shorthand "${sh}" must resolve to default "${expectedDefault}", not "${row.canonicalPath}"`);
      }
      const owner = seenShorthands.get(sh.toLowerCase());
      if (owner && owner !== row.canonicalPath) {
        errors.push(`${loc}: chat shorthand "${sh}" collides with "${owner}"`);
      } else {
        seenShorthands.set(sh.toLowerCase(), row.canonicalPath);
      }
    }

    // 4. Valid src/... component files + unique (primaryComponentFile, normalized hookSnippets) target pair
    if (!row.primaryComponentFile || row.componentFiles.length === 0) {
      errors.push(`${loc}: missing src/... component file`);
      continue;
    }
    for (const rel of row.componentFiles) {
      if (!rel.startsWith('src/')) {
        errors.push(`${loc}: component path "${rel}" must start with "src/"`);
      } else if (!fileExists(rel)) {
        errors.push(`${loc}: referenced component file "${rel}" does not exist on disk`);
      }
    }

    if (row.hookSnippets.length === 0) {
      errors.push(`${loc}: missing backticked DOM / Section hook snippet`);
      continue;
    }

    const normalizedHooks = [...new Set(row.hookSnippets)].sort().join(' + ');
    const targetKey = `${row.primaryComponentFile}::${normalizedHooks}`;
    const existingOwner = seenTargets.get(targetKey);
    if (existingOwner !== undefined) {
      errors.push(
        `${loc}: duplicate (componentFile, hookSnippets) target (${row.primaryComponentFile}, [${normalizedHooks}]) already mapped by "${existingOwner}"`,
      );
    } else {
      seenTargets.set(targetKey, row.canonicalPath);
    }

    // 5. Zero drift: every backticked hook snippet must exist verbatim in at least one referenced src/... file of the row
    const existingFiles = row.componentFiles.filter((rel) => rel.startsWith('src/') && fileExists(rel));
    if (existingFiles.length > 0) {
      const contents = existingFiles.map((rel) => readSource(rel));
      for (const snippet of row.hookSnippets) {
        if (!contents.some((srcContent) => srcContent.includes(snippet))) {
          errors.push(
            `${loc}: hook snippet \`${snippet}\` not found in [${existingFiles.join(', ')}]`,
          );
        }
      }
    }

    // 6. Bilingual description check (contains both ASCII letters and CJK characters)
    if (!/[A-Za-z]/.test(row.description) || !/[\u4e00-\u9fff]/.test(row.description)) {
      errors.push(`${loc}: UI Element description must be bilingual (English + 中文)`);
    }
  }

  // 7. Every module registered in src/app/modules.ts must be covered
  for (const modId of moduleIds) {
    if (!coveredScopes.has(modId)) {
      errors.push(`Module "${modId}" from src/app/modules.ts has no canonical paths in spec/app/ui-map.md`);
    }
  }
  if (!coveredScopes.has('shell')) {
    errors.push('Global "shell" scope has no canonical paths in spec/app/ui-map.md');
  }

  return errors;
}

describe('spec/app/ui-map.md canonical path bijection, module coverage, and source sync', () => {
  const markdown = REPO_FILES.get('spec/app/ui-map.md') ?? '';
  const rows = parseMasterCanonicalTable(markdown);

  it('validates all canonical paths, zones, 1-to-1 targets, module coverage, and DOM hooks with zero drift', () => {
    expect(markdown.length).toBeGreaterThan(0);
    expect(validateUiMapRows(rows)).toEqual([]);
    expect(rows.length).toBeGreaterThanOrEqual(60);

    // Spot-check key canonical paths across shell and all 6 modules
    const paths = new Set(rows.map((r) => r.canonicalPath));
    for (const expected of [
      'shell.topbar.brand',
      'shell.topbar.tabs',
      'shell.topbar.project',
      'shell.topbar.theme',
      'devices.left.tree',
      'devices.right.general',
      'devices.right.port-groups',
      'devices.right.breakout-profiles',
      'optics.left.tree',
      'optics.right.cable-media',
      'racks.right.side-elements',
      'racks.right.custom-properties',
      'designer.left.device-palette',
      'designer.right.bom-metrics',
      'layout.left.rack-palette',
      'layout.left.trace-list',
      'layout.right.inspector',
      'layout.right.cabling-panel',
      'layout.right.trace-panel',
      'topo.left-top.meta',
      'topo.left-bottom.dc-spec',
      'topo.left-bottom.group-general',
      'topo.left-bottom.partitions',
      'topo.left-bottom.port-pools',
      'topo.canvas.slice-bar',
      'topo.bottom.hardware',
      'topo.bottom.device-bom',
      'topo.bottom.link-bom',
      'topo.right.yaml',
      'topo.right.problems',
      'topo.right.rail',
    ]) {
      expect(paths.has(expected), `expected canonical path "${expected}" in spec/app/ui-map.md`).toBe(true);
    }
  });

  it('keeps the Quick Translation Cheat-Sheet (10+ examples) deterministic and in sync with Section 4 and 2-segment defaults', () => {
    const cheatRows = parseCheatSheetTable(markdown);
    expect(cheatRows.length).toBeGreaterThanOrEqual(10);
    expect(validateCheatSheetRows(cheatRows, rows)).toEqual([]);

    // Both wireframes (shell.topbar + 3-pane and topo multi-zone) appear with Chinese + canonical labels
    expect(markdown).toContain('shell.topbar (顶栏)');
    expect(markdown).toContain('<mod>.left (左栏)');
    expect(markdown).toContain('<mod>.canvas (画布)');
    expect(markdown).toContain('<mod>.right (右栏)');
    expect(markdown).toContain('topo.left-top (左上)');
    expect(markdown).toContain('topo.left-bottom (左下)');
    expect(markdown).toContain('topo.bottom (底栏)');
  });

  it('features spec/app/ui-map.md prominently near the top of README.md, spec/README.md, and docs/agents/domain.md', () => {
    for (const rel of ['README.md', 'spec/README.md', 'docs/agents/domain.md']) {
      const content = REPO_FILES.get(rel) ?? '';
      expect(content.length, `missing ${rel}`).toBeGreaterThan(0);
      const topLines = content.split(/\r?\n/).slice(0, 15).join('\n');
      expect(topLines, `${rel} should feature ui-map.md near the top`).toContain('ui-map.md');
    }
  });

  it('rejects malformed table rows, multi-token canonical cells, duplicate hook sets, and ambiguous 2-segment shorthands', () => {
    // 1. Short/malformed rows in Section 4 and Section 3.3 tables must throw instead of being silently skipped
    expect(() =>
      parseMasterCanonicalTable([
        '## 4. Master Canonical Path Table',
        '| Canonical Path | Chat Shorthands | Source Component | DOM / Section Hook | UI Element |',
        '|---|---|---|---|---|',
        '| `shell.topbar.brand` | only-three-columns | `src/app/top-bar.tsx` |',
      ].join('\n')),
    ).toThrow(/expected 5 columns/);

    expect(() =>
      parseCheatSheetTable([
        '### 3.3 Quick Translation Cheat-Sheet',
        '| Chat Shorthand | Canonical Path | Target UI Element |',
        '|---|---|---|',
        '| `topbar.tabs` | missing-third-column |',
      ].join('\n')),
    ).toThrow(/expected 3 columns/);

    // 2. Multi-token canonical cell or unbackticked canonical cell must throw
    expect(() =>
      parseMasterCanonicalTable([
        '## 4. Master Canonical Path Table',
        '| Canonical Path | Chat Shorthands | Source Component | DOM / Section Hook | UI Element |',
        '|---|---|---|---|---|',
        '| `topo.right.yaml` / `topo.code.yaml` | `topo.代码栏` | `src/features/topo/topo-editor.tsx` | `topo-code` | YAML / 源码 |',
      ].join('\n')),
    ).toThrow(/single backticked token/);

    expect(() =>
      parseCheatSheetTable([
        '### 3.3 Quick Translation Cheat-Sheet',
        '| Chat Shorthand | Canonical Path | Target UI Element |',
        '|---|---|---|',
        '| `topo.代码栏` | `topo.right.yaml` / `topo.code.yaml` | YAML editor |',
      ].join('\n')),
    ).toThrow(/single backticked token/);

    // 3. Ambiguous 2-segment shorthand violating `<mod>.工具栏 -> <mod>.canvas.toolbar` default
    expect(
      validateCheatSheetRows(
        [{ lineNumber: 140, shorthands: ['配柜.工具栏'], canonicalPath: 'designer.canvas.actions', targetDescription: 'Actions' }],
        rows,
      ).some((e) => e.includes('must resolve to default "designer.canvas.toolbar"')),
    ).toBe(true);
  });

  it('catches malformed paths, >3 segments, invalid zones, duplicate hookSnippets with different prose, missing files, drifted hooks, and missing modules', () => {
    const validRow: UiMapRow = rows[0];

    // 4-segment path and underscore slug
    expect(
      validateUiMapRows([{ ...validRow, canonicalPath: 'devices.right.general.name' }], { moduleIds: ['shell'] })[0],
    ).toContain('does not match');
    expect(
      validateUiMapRows([{ ...validRow, canonicalPath: 'devices.right.port_groups' }], { moduleIds: ['shell'] })[0],
    ).toContain('does not match');

    // Disallowed Level-2 zone for a 3-pane module
    expect(
      validateUiMapRows([{ ...validRow, canonicalPath: 'devices.bottom.tabs' }], { moduleIds: ['devices'] })[0],
    ).toContain('zone "bottom" is not allowed for scope "devices"');

    // Duplicate canonical path
    expect(
      validateUiMapRows(
        [
          validRow,
          { ...rows[1], canonicalPath: validRow.canonicalPath },
        ],
        { moduleIds: [] },
      ).some((e) => e.includes('duplicate canonical path')),
    ).toBe(true);

    // Duplicate (primaryComponentFile, hookSnippets) pair with different parenthetical prose notes
    expect(
      validateUiMapRows(
        [
          {
            ...validRow,
            domAnchorRaw: '`className="brand"` (first note)',
            hookSnippets: ['className="brand"', 'DC Lab'],
          },
          {
            ...validRow,
            lineNumber: 999,
            canonicalPath: 'shell.topbar.extra',
            shorthands: ['顶栏.额外'],
            domAnchorRaw: '`DC Lab` + `className="brand"` (different note & order)',
            hookSnippets: ['DC Lab', 'className="brand"'],
          },
        ],
        { moduleIds: [] },
      ).some((e) => e.includes('duplicate (componentFile, hookSnippets) target')),
    ).toBe(true);

    // Missing component file on disk
    expect(
      validateUiMapRows(
        [
          {
            ...validRow,
            primaryComponentFile: 'src/app/does-not-exist.tsx',
            componentFiles: ['src/app/does-not-exist.tsx'],
          },
        ],
        { moduleIds: [] },
      ).some((e) => e.includes('does not exist on disk')),
    ).toBe(true);

    // Drifted DOM hook snippet not found in target file
    expect(
      validateUiMapRows(
        [
          {
            ...validRow,
            domAnchorRaw: '`className="renamed-nonexistent-hook"`',
            hookSnippets: ['className="renamed-nonexistent-hook"'],
          },
        ],
        { moduleIds: [] },
      ).some((e) => e.includes('not found in')),
    ).toBe(true);

    // Uncovered module in MODULES
    expect(
      validateUiMapRows([validRow], { moduleIds: ['new-future-module'] }).some((e) =>
        e.includes('Module "new-future-module"'),
      ),
    ).toBe(true);
  });
});
