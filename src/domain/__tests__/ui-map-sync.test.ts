import { describe, expect, it } from 'vitest';
import { MODULES } from '../../app/modules';

const rawRepoFiles = import.meta.glob(
  ['../../../README.md', '../../../spec/*.md', '../../../docs/agents/*.md', '../../**/*.{ts,tsx}', '../../../src/styles/*.css'],
  { query: '?raw', import: 'default', eager: true },
) as Record<string, string>;

/** Normalize Vite glob keys (`../../../spec/ui-map.md` or `../../app/top-bar.tsx`) to repo-relative paths (`spec/ui-map.md`, `src/app/top-bar.tsx`). */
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

function extractBackticks(cell: string): string[] {
  return [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
}

function splitMarkdownRow(line: string): string[] {
  const trimmed = line.trim();
  const inner = trimmed.startsWith('|') ? trimmed.slice(1) : trimmed;
  const withoutTrailing = inner.endsWith('|') ? inner.slice(0, -1) : inner;
  return withoutTrailing.split('|').map((c) => c.trim());
}

/** Parse Section 4 ("Master Canonical Path Table") rows from `spec/ui-map.md`. */
export function parseMasterCanonicalTable(markdown: string): UiMapRow[] {
  const lines = markdown.split(/\r?\n/);
  const headingIdx = lines.findIndex((l) => /^##\s+4\.\s+Master Canonical Path Table\b/.test(l));
  if (headingIdx < 0) {
    throw new Error('Missing "## 4. Master Canonical Path Table" heading in spec/ui-map.md');
  }

  const rows: UiMapRow[] = [];
  let inTable = false;

  for (let i = headingIdx + 1; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (line.startsWith('## ')) break;
    if (!line.startsWith('|')) {
      if (inTable) break;
      continue;
    }
    const cells = splitMarkdownRow(line);
    if (cells.length < 5) continue;
    if (cells[0] === 'Canonical Path' || /^:?-+:?$/.test(cells[0])) {
      inTable = true;
      continue;
    }
    inTable = true;

    const canonicalTokens = extractBackticks(cells[0]);
    const canonicalPath = canonicalTokens[0] ?? cells[0];
    const shorthands = extractBackticks(cells[1]);
    const componentFiles = extractBackticks(cells[2]);
    const primaryComponentFile = componentFiles[0] ?? '';
    const domAnchorRaw = cells[3];
    const hookSnippets = extractBackticks(cells[3]);

    rows.push({
      lineNumber: i + 1,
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

/** Parse Section 3.3 ("Quick Translation Cheat-Sheet") target canonical paths. */
export function parseCheatSheetCanonicalPaths(markdown: string): string[] {
  const lines = markdown.split(/\r?\n/);
  const headingIdx = lines.findIndex((l) => /^###\s+3\.3\s+Quick Translation Cheat-Sheet\b/.test(l));
  if (headingIdx < 0) {
    throw new Error('Missing "### 3.3 Quick Translation Cheat-Sheet" heading in spec/ui-map.md');
  }

  const paths: string[] = [];
  let inTable = false;
  for (let i = headingIdx + 1; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (line.startsWith('## ') || line.startsWith('### ')) break;
    if (!line.startsWith('|')) {
      if (inTable) break;
      continue;
    }
    const cells = splitMarkdownRow(line);
    if (cells.length < 3) continue;
    if (cells[0].startsWith('Chat Shorthand') || /^:?-+:?$/.test(cells[0])) {
      inTable = true;
      continue;
    }
    inTable = true;
    const tokens = extractBackticks(cells[1]);
    if (tokens[0]) paths.push(tokens[0]);
  }
  return paths;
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

    // 3. Disjoint chat shorthands across rows
    if (row.shorthands.length === 0) {
      errors.push(`${loc}: missing backticked chat shorthand example(s)`);
    }
    for (const sh of row.shorthands) {
      const owner = seenShorthands.get(sh.toLowerCase());
      if (owner && owner !== row.canonicalPath) {
        errors.push(`${loc}: chat shorthand "${sh}" collides with "${owner}"`);
      } else {
        seenShorthands.set(sh.toLowerCase(), row.canonicalPath);
      }
    }

    // 4. Valid src/... component files + unique (primaryComponentFile, domAnchor) target pair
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

    const targetKey = `${row.primaryComponentFile}::${row.domAnchorRaw}`;
    const existingOwner = seenTargets.get(targetKey);
    if (existingOwner !== undefined) {
      errors.push(
        `${loc}: duplicate (componentFile, domAnchor) target (${row.primaryComponentFile}, ${row.domAnchorRaw}) already mapped by "${existingOwner}"`,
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
      errors.push(`Module "${modId}" from src/app/modules.ts has no canonical paths in spec/ui-map.md`);
    }
  }
  if (!coveredScopes.has('shell')) {
    errors.push('Global "shell" scope has no canonical paths in spec/ui-map.md');
  }

  return errors;
}

describe('spec/ui-map.md canonical path bijection, module coverage, and source sync', () => {
  const markdown = REPO_FILES.get('spec/ui-map.md') ?? '';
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
      'designer.left.device-palette',
      'designer.right.bom-metrics',
      'layout.left.rack-palette',
      'layout.left.trace-list',
      'layout.right.inspector',
      'layout.right.cabling-panel',
      'layout.right.trace-panel',
      'topo.left-top.meta',
      'topo.left-bottom.partitions',
      'topo.left-bottom.port-pools',
      'topo.canvas.slice-bar',
      'topo.bottom.estimated-bom',
      'topo.bottom.port-connections',
      'topo.right.yaml',
      'topo.right.problems',
      'topo.right.rail',
    ]) {
      expect(paths.has(expected), `expected canonical path "${expected}" in spec/ui-map.md`).toBe(true);
    }
  });

  it('keeps the Quick Translation Cheat-Sheet (10+ examples) in sync with the Master Canonical Path Table and includes bilingual wireframes', () => {
    const cheatPaths = parseCheatSheetCanonicalPaths(markdown);
    expect(cheatPaths.length).toBeGreaterThanOrEqual(10);
    const masterSet = new Set(rows.map((r) => r.canonicalPath));
    for (const cp of cheatPaths) {
      expect(masterSet.has(cp), `cheat-sheet path "${cp}" must exist in Master Canonical Path Table`).toBe(true);
    }

    // Both wireframes (shell.topbar + 3-pane and topo multi-zone) appear with Chinese + canonical labels
    expect(markdown).toContain('shell.topbar (顶栏)');
    expect(markdown).toContain('<mod>.left (左栏)');
    expect(markdown).toContain('<mod>.canvas (画布)');
    expect(markdown).toContain('<mod>.right (右栏)');
    expect(markdown).toContain('topo.left-top (左上)');
    expect(markdown).toContain('topo.left-bottom (左下)');
    expect(markdown).toContain('topo.bottom (底栏)');
  });

  it('features spec/ui-map.md prominently near the top of README.md, spec/00-overview.md, and docs/agents/domain.md', () => {
    for (const rel of ['README.md', 'spec/00-overview.md', 'docs/agents/domain.md']) {
      const content = REPO_FILES.get(rel) ?? '';
      expect(content.length, `missing ${rel}`).toBeGreaterThan(0);
      const topLines = content.split(/\r?\n/).slice(0, 15).join('\n');
      expect(topLines, `${rel} should feature ui-map.md near the top`).toContain('ui-map.md');
    }
  });

  it('catches malformed paths, >3 segments, invalid zones, duplicates, missing files, drifted hooks, and missing modules', () => {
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

    // Duplicate (componentFile, domAnchor) pair
    expect(
      validateUiMapRows(
        [
          validRow,
          {
            ...validRow,
            lineNumber: 999,
            canonicalPath: 'shell.topbar.extra',
            shorthands: ['顶栏.额外'],
          },
        ],
        { moduleIds: [] },
      ).some((e) => e.includes('duplicate (componentFile, domAnchor) target')),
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
