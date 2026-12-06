import { describe, expect, it } from 'vitest';
import * as topoSource from '../domain/topo/source';
import { BOM_KEYS, VIEW_KEYS } from '../domain/topo/source';
import * as topoVirtual from '../domain/topo/virtual';
import {
  DC_KEYS,
  END_KEYS,
  GROUP_KEYS,
  LINK_KEYS,
  MAP_KEYS,
  PARTITION_KEYS,
  PATTERN_KEYS,
  POOL_KEYS,
  TOP_KEYS,
} from '../domain/topo/virtual';

const rawDocFiles = import.meta.glob(['../../README.md', '../../AGENT.md', '../../spec/**/*.md'], {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

const domainModules = import.meta.glob(['../domain/**/*.ts', '!../domain/__tests__/**', '!../domain/**/*.test.ts'], {
  eager: true,
}) as Record<string, Record<string, unknown>>;

const DOC_FILES = new Map<string, string>(
  Object.entries(rawDocFiles)
    .map(([key, content]): [string, string] => [key.startsWith('../../') ? key.slice('../../'.length) : key, content])
    .sort(([a], [b]) => a.localeCompare(b)),
);

const REPO_ROOT = new URL('../../', import.meta.url);

async function loadFs() {
  return (await import(/* @vite-ignore */ `${'node:'}fs/promises`)) as {
    stat(path: URL): Promise<{ isFile(): boolean; isDirectory(): boolean }>;
    readFile(path: URL, encoding: 'utf8'): Promise<string>;
  };
}

export interface ExtractedLink {
  readonly line: number;
  readonly rawTarget: string;
}

export interface ExportedSchemaEntry {
  readonly constantName: string;
  readonly schemaId: string;
  readonly modulePath: string;
}

export interface DslTableKeySpec {
  readonly kind: 'table';
  readonly name: string;
  readonly headingMatch: RegExp;
  readonly tableIndex: number;
  readonly keys: readonly string[];
  readonly prefix?: string;
}

export interface DslRowSubkeySpec {
  readonly kind: 'row-subkeys';
  readonly name: string;
  readonly headingMatch: RegExp;
  readonly tableIndex: number;
  readonly rowKey: string;
  readonly keys: readonly string[];
}

export type DslKeySpec = DslTableKeySpec | DslRowSubkeySpec;

const EXTERNAL_SCHEME_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

function isFenceLine(line: string): { char: string; length: number } | undefined {
  const m = /^\s*(`{3,}|~{3,})/.exec(line);
  if (!m) return undefined;
  return { char: m[1][0], length: m[1].length };
}

function isClosingFence(line: string, fence: { char: string; length: number }): boolean {
  const m = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
  return Boolean(m && m[1][0] === fence.char && m[1].length >= fence.length);
}

function forEachNonFenceLine(markdown: string, visit: (line: string, lineNumber: number) => void): void {
  const lines = markdown.split(/\r?\n/);
  let fence: { char: string; length: number } | undefined;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (fence) {
      if (isClosingFence(line, fence)) fence = undefined;
      continue;
    }
    const opened = isFenceLine(line);
    if (opened) {
      fence = opened;
      continue;
    }
    visit(line, i + 1);
  }
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function stripInlineMarkdownPreservingCode(heading: string): string {
  const codeTokens: string[] = [];
  let i = 0;
  let masked = '';

  while (i < heading.length) {
    if (heading[i] === '`') {
      let ticks = 0;
      while (i + ticks < heading.length && heading[i + ticks] === '`') ticks += 1;
      const delim = '`'.repeat(ticks);
      const closeIdx = heading.indexOf(delim, i + ticks);
      if (closeIdx >= 0) {
        let code = heading.slice(i + ticks, closeIdx);
        if (code.length >= 2 && code.startsWith(' ') && code.endsWith(' ') && /[^ ]/.test(code)) {
          code = code.slice(1, -1);
        }
        const placeholder = `\uE000${codeTokens.length}\uE001`;
        codeTokens.push(code);
        masked += placeholder;
        i = closeIdx + ticks;
        continue;
      }
    }
    masked += heading[i];
    i += 1;
  }

  let cleaned = masked
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/\\([\\`*_{}[\]()#+\-.!>~|])/g, '$1')
    .replace(/(\*\*|__|~~)(.*?)\1/g, '$2')
    .replace(/(^|[^\w])\*([^*]+)\*(?=[^\w]|$)/g, '$1$2')
    .replace(/(^|[^\w])_([^_]+)_(?=[^\w]|$)/g, '$1$2');

  cleaned = decodeHtmlEntities(cleaned);

  return cleaned.replace(/\uE000(\d+)\uE001/g, (_m, idx: string) => codeTokens[Number(idx)] ?? '');
}

export function githubHeadingSlug(headingText: string): string {
  const plain = stripInlineMarkdownPreservingCode(headingText).trim().toLowerCase();
  return plain.replace(/[^\p{L}\p{M}\p{N} _-]/gu, '').replace(/ /g, '-');
}

export function extractGithubHeadingSlugs(markdown: string): Set<string> {
  const used = new Set<string>();
  const counts = new Map<string, number>();

  forEachNonFenceLine(markdown, (line) => {
    for (const m of line.matchAll(/<[a-z][a-z0-9-]*\b[^>]*\b(?:id|name)\s*=\s*(?:"([^"]+)"|'([^']+)')/gi)) {
      const id = (m[1] ?? m[2] ?? '').trim().toLowerCase();
      if (id) used.add(id);
    }

    const headingMatch = /^\s{0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/.exec(line);
    if (!headingMatch) return;

    const base = githubHeadingSlug(headingMatch[1]);
    let slug = base;
    if (used.has(slug)) {
      let n = (counts.get(base) ?? 0) + 1;
      while (used.has(`${base}-${n}`)) n += 1;
      counts.set(base, n);
      slug = `${base}-${n}`;
    } else {
      counts.set(base, 0);
    }
    used.add(slug);
  });

  return used;
}

function skipInlineCodeSpan(line: string, start: number): number {
  let ticks = 0;
  while (start + ticks < line.length && line[start + ticks] === '`') ticks += 1;
  const delim = '`'.repeat(ticks);
  const closeIdx = line.indexOf(delim, start + ticks);
  return closeIdx >= 0 ? closeIdx + ticks : start + ticks;
}

function readLinkDestination(line: string, openParenIdx: number): { target: string; nextIndex: number } | undefined {
  let i = openParenIdx + 1;
  while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1;
  if (i >= line.length) return undefined;

  if (line[i] === '<') {
    const closeAngle = line.indexOf('>', i + 1);
    if (closeAngle < 0) return undefined;
    const closeParen = line.indexOf(')', closeAngle + 1);
    if (closeParen < 0) return undefined;
    return { target: line.slice(i + 1, closeAngle).trim(), nextIndex: closeParen + 1 };
  }

  let depth = 0;
  const start = i;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '\\' && i + 1 < line.length) {
      i += 2;
      continue;
    }
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      if (depth === 0) {
        return { target: line.slice(start, i).trim(), nextIndex: i + 1 };
      }
      depth -= 1;
    } else if ((ch === ' ' || ch === '\t') && depth === 0) {
      const target = line.slice(start, i).trim();
      const closeParen = line.indexOf(')', i);
      return closeParen >= 0 ? { target, nextIndex: closeParen + 1 } : undefined;
    }
    i += 1;
  }
  return undefined;
}

function maskInlineCode(line: string): string {
  let out = '';
  let i = 0;
  while (i < line.length) {
    if (line[i] === '`') {
      const next = skipInlineCodeSpan(line, i);
      out += ' '.repeat(next - i);
      i = next;
      continue;
    }
    out += line[i];
    i += 1;
  }
  return out;
}

function isRelativeTarget(target: string): boolean {
  return target.length > 0 && !EXTERNAL_SCHEME_RE.test(target);
}

export function extractRelativeLinks(markdown: string): ExtractedLink[] {
  const links: ExtractedLink[] = [];

  forEachNonFenceLine(markdown, (line, lineNumber) => {
    const refDef = /^\s*\[[^\]]+\]:\s*(?:<([^>]+)>|(\S+))/.exec(line);
    if (refDef) {
      const target = (refDef[1] ?? refDef[2] ?? '').trim();
      if (isRelativeTarget(target)) {
        links.push({ line: lineNumber, rawTarget: target });
      }
      return;
    }

    let i = 0;
    while (i < line.length) {
      if (line[i] === '`') {
        i = skipInlineCodeSpan(line, i);
        continue;
      }
      if (line[i] === '[' && (i === 0 || line[i - 1] !== '\\')) {
        let j = i + 1;
        let bracketDepth = 1;
        while (j < line.length && bracketDepth > 0) {
          if (line[j] === '`') {
            j = skipInlineCodeSpan(line, j);
            continue;
          }
          if (line[j] === '\\' && j + 1 < line.length) {
            j += 2;
            continue;
          }
          if (line[j] === '[') bracketDepth += 1;
          else if (line[j] === ']') bracketDepth -= 1;
          j += 1;
        }
        if (bracketDepth === 0 && line[j] === '(') {
          const parsed = readLinkDestination(line, j);
          if (parsed) {
            if (isRelativeTarget(parsed.target)) {
              links.push({ line: lineNumber, rawTarget: parsed.target });
            }
            i = parsed.nextIndex;
            continue;
          }
        }
      }
      i += 1;
    }

    const noCode = maskInlineCode(line);
    for (const m of noCode.matchAll(/<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
      const target = (m[1] ?? m[2] ?? '').trim();
      if (isRelativeTarget(target)) links.push({ line: lineNumber, rawTarget: target });
    }
    for (const m of noCode.matchAll(/<img\b[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
      const target = (m[1] ?? m[2] ?? '').trim();
      if (isRelativeTarget(target)) links.push({ line: lineNumber, rawTarget: target });
    }
    for (const m of noCode.matchAll(/<source\b[^>]*\bsrcset\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
      const srcset = m[1] ?? m[2] ?? '';
      for (const entry of srcset.split(',')) {
        const target = entry.trim().split(/\s+/)[0] ?? '';
        if (isRelativeTarget(target)) links.push({ line: lineNumber, rawTarget: target });
      }
    }
  });

  return links;
}

function resolveRepoRelativePath(fromFile: string, relativeTarget: string): string | undefined {
  const cleanTarget = relativeTarget.replace(/\\/g, '/');
  if (cleanTarget.startsWith('/')) {
    return cleanTarget.slice(1).replace(/\/+$/, '');
  }
  const baseParts = fromFile.split('/').slice(0, -1);
  const targetParts = cleanTarget.split('/');
  const combined = [...baseParts];
  for (const part of targetParts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (combined.length === 0) return undefined;
      combined.pop();
    } else {
      combined.push(part);
    }
  }
  return combined.join('/');
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export async function validateRelativeLinks(
  docs: ReadonlyMap<string, string>,
  options: {
    pathExists: (repoRelPath: string) => Promise<boolean> | boolean;
    readMarkdown?: (repoRelPath: string) => Promise<string | undefined> | string | undefined;
  },
): Promise<string[]> {
  const errors: string[] = [];
  const slugCache = new Map<string, Set<string>>();

  const getSlugs = async (relPath: string): Promise<Set<string> | undefined> => {
    const cached = slugCache.get(relPath);
    if (cached) return cached;
    const content = docs.get(relPath) ?? (options.readMarkdown ? await options.readMarkdown(relPath) : undefined);
    if (content === undefined) return undefined;
    const slugs = extractGithubHeadingSlugs(content);
    slugCache.set(relPath, slugs);
    return slugs;
  };

  for (const [docPath, markdown] of docs) {
    for (const { line, rawTarget } of extractRelativeLinks(markdown)) {
      const hashIdx = rawTarget.indexOf('#');
      const pathAndQuery = hashIdx >= 0 ? rawTarget.slice(0, hashIdx) : rawTarget;
      const rawAnchor = hashIdx >= 0 ? rawTarget.slice(hashIdx + 1) : undefined;
      const queryIdx = pathAndQuery.indexOf('?');
      const rawPath = queryIdx >= 0 ? pathAndQuery.slice(0, queryIdx) : pathAndQuery;
      const decodedPath = safeDecode(rawPath);

      const resolvedPath = decodedPath.length === 0 ? docPath : resolveRepoRelativePath(docPath, decodedPath);
      if (resolvedPath === undefined || resolvedPath.length === 0) {
        errors.push(`${docPath}:${line}: relative link "${rawTarget}" resolves outside the repository`);
        continue;
      }

      const exists = docs.has(resolvedPath) || (await options.pathExists(resolvedPath));
      if (!exists) {
        errors.push(`${docPath}:${line}: broken relative link "${rawTarget}" (resolved "${resolvedPath}" not found)`);
        continue;
      }

      if (rawAnchor !== undefined) {
        const anchor = safeDecode(rawAnchor).toLowerCase();
        if (!anchor) {
          errors.push(`${docPath}:${line}: empty anchor in link "${rawTarget}"`);
          continue;
        }
        if (!resolvedPath.endsWith('.md')) {
          errors.push(`${docPath}:${line}: anchor "#${rawAnchor}" targets non-markdown file "${resolvedPath}"`);
          continue;
        }
        const slugs = await getSlugs(resolvedPath);
        if (!slugs || !slugs.has(anchor)) {
          errors.push(
            `${docPath}:${line}: broken anchor "#${rawAnchor}" in "${resolvedPath}" (no matching GitHub heading slug)`,
          );
        }
      }
    }
  }

  return errors;
}

export function collectExportedSchemaIds(
  modules: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
): ExportedSchemaEntry[] {
  const seen = new Map<string, ExportedSchemaEntry>();
  for (const [modulePath, mod] of Object.entries(modules)) {
    for (const [exportName, value] of Object.entries(mod)) {
      if (!/^[A-Z0-9_]+_SCHEMA$/.test(exportName)) continue;
      if (typeof value !== 'string') continue;
      const key = `${exportName}=${value}`;
      if (!seen.has(key)) {
        seen.set(key, { constantName: exportName, schemaId: value, modulePath });
      }
    }
  }
  return [...seen.values()].sort((a, b) => a.schemaId.localeCompare(b.schemaId));
}

function splitMarkdownRow(line: string): string[] {
  const trimmed = line.trim();
  const inner = trimmed.startsWith('|') ? trimmed.slice(1) : trimmed;
  const withoutTrailing = inner.endsWith('|') ? inner.slice(0, -1) : inner;
  return withoutTrailing.split(/(?<!\\)\|/).map((c) => c.trim());
}

function isSeparatorRow(cells: readonly string[]): boolean {
  return cells.length > 0 && cells.every((c) => /^:?-+:?$/.test(c));
}

interface MarkdownTable {
  readonly headers: readonly string[];
  readonly rows: readonly (readonly string[])[];
}

function extractSectionTables(markdown: string, headingMatch: RegExp): MarkdownTable[] | undefined {
  const lines = markdown.split(/\r?\n/);
  let headingIdx = -1;
  let headingLevel = 0;
  let fence: { char: string; length: number } | undefined;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (fence) {
      if (isClosingFence(line, fence)) fence = undefined;
      continue;
    }
    const opened = isFenceLine(line);
    if (opened) {
      fence = opened;
      continue;
    }
    const hm = /^(#{1,6})\s+(.+)$/.exec(line.trim());
    if (hm && headingMatch.test(line.trim())) {
      headingIdx = i;
      headingLevel = hm[1].length;
      break;
    }
  }

  if (headingIdx < 0) return undefined;

  const tables: MarkdownTable[] = [];
  let currentHeaders: string[] | undefined;
  let currentRows: string[][] = [];
  let sawSeparator = false;
  fence = undefined;

  const flushTable = () => {
    if (currentHeaders && sawSeparator) {
      tables.push({ headers: currentHeaders, rows: currentRows });
    }
    currentHeaders = undefined;
    currentRows = [];
    sawSeparator = false;
  };

  for (let i = headingIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (fence) {
      if (isClosingFence(line, fence)) fence = undefined;
      continue;
    }
    const opened = isFenceLine(line);
    if (opened) {
      flushTable();
      fence = opened;
      continue;
    }
    const trimmed = line.trim();
    const hm = /^(#{1,6})\s+/.exec(trimmed);
    if (hm && hm[1].length <= headingLevel) {
      break;
    }
    if (!trimmed.startsWith('|')) {
      flushTable();
      continue;
    }
    const cells = splitMarkdownRow(trimmed);
    if (!currentHeaders) {
      currentHeaders = cells;
    } else if (!sawSeparator && isSeparatorRow(cells)) {
      sawSeparator = true;
    } else if (sawSeparator) {
      currentRows.push(cells);
    }
  }
  flushTable();

  return tables;
}

function firstBacktickToken(cell: string): string | undefined {
  return /^`([^`]+)`$/.exec(cell.trim())?.[1];
}

function codeSpanIdentifiers(row: readonly string[]): Set<string> {
  const ids = new Set<string>();
  for (const cell of row) {
    for (const m of cell.matchAll(/`([^`]+)`/g)) {
      for (const id of m[1].matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) {
        ids.add(id[0]);
      }
    }
  }
  return ids;
}

export function validateSchemasInSpec(
  schemas: readonly ExportedSchemaEntry[],
  schemasMarkdown: string,
): string[] {
  const errors: string[] = [];
  const tables = extractSectionTables(schemasMarkdown, /^###\s+Complete schema registry\b/);
  if (!tables || tables.length === 0) {
    return ['spec/project/schemas.md: missing "### Complete schema registry" table'];
  }
  const documentedIds = new Set<string>();
  for (const row of tables[0].rows) {
    const id = firstBacktickToken(row[0] ?? '');
    if (id) documentedIds.add(id);
  }

  for (const entry of schemas) {
    if (!documentedIds.has(entry.schemaId)) {
      errors.push(
        `spec/project/schemas.md: exported schema ${entry.constantName} ("${entry.schemaId}") is missing from Complete schema registry`,
      );
    }
  }
  return errors;
}

export const TOPOLOGY_DSL_KEY_SPECS: readonly DslKeySpec[] = [
  {
    kind: 'table',
    name: 'TOP_KEYS',
    headingMatch: /^###\s+Top-level keys\b/,
    tableIndex: 0,
    keys: TOP_KEYS,
  },
  {
    kind: 'table',
    name: 'DC_KEYS',
    headingMatch: /^###\s+`dc`(?:\s|$)/,
    tableIndex: 0,
    keys: DC_KEYS,
  },
  {
    kind: 'table',
    name: 'GROUP_KEYS',
    headingMatch: /^###\s+`device_set_groups\.<group>`(?:\s|$)/,
    tableIndex: 0,
    keys: GROUP_KEYS,
  },
  {
    kind: 'table',
    name: 'PARTITION_KEYS',
    headingMatch: /^###\s+`partitions\[\]`(?:\s|$)/,
    tableIndex: 0,
    keys: PARTITION_KEYS,
  },
  {
    kind: 'table',
    name: 'POOL_KEYS',
    headingMatch: /^###\s+`ports\.<pool>`(?:\s|$)/,
    tableIndex: 0,
    keys: POOL_KEYS,
  },
  {
    kind: 'table',
    name: 'LINK_KEYS',
    headingMatch: /^###\s+`topo\[\]`(?:\s|$)/,
    tableIndex: 0,
    keys: LINK_KEYS,
  },
  {
    kind: 'table',
    name: 'END_KEYS',
    headingMatch: /^###\s+`topo\[\]`(?:\s|$)/,
    tableIndex: 1,
    keys: END_KEYS,
  },
  {
    kind: 'row-subkeys',
    name: 'PATTERN_KEYS',
    headingMatch: /^###\s+`topo\[\]`(?:\s|$)/,
    tableIndex: 0,
    rowKey: 'pattern',
    keys: PATTERN_KEYS,
  },
  {
    kind: 'row-subkeys',
    name: 'MAP_KEYS',
    headingMatch: /^###\s+`topo\[\]`(?:\s|$)/,
    tableIndex: 0,
    rowKey: 'map',
    keys: MAP_KEYS,
  },
  {
    kind: 'table',
    name: 'VIEW_KEYS',
    headingMatch: /^###\s+`view` and `bom`(?:\s|$)/,
    tableIndex: 0,
    keys: VIEW_KEYS,
    prefix: 'view.',
  },
  {
    kind: 'table',
    name: 'BOM_KEYS',
    headingMatch: /^###\s+`view` and `bom`(?:\s|$)/,
    tableIndex: 0,
    keys: BOM_KEYS,
    prefix: 'bom.',
  },
];

export function validateDslKeysInSpec(
  dslMarkdown: string,
  specs: readonly DslKeySpec[] = TOPOLOGY_DSL_KEY_SPECS,
): string[] {
  const errors: string[] = [];

  for (const spec of specs) {
    const tables = extractSectionTables(dslMarkdown, spec.headingMatch);
    if (!tables || !tables[spec.tableIndex]) {
      errors.push(`spec/l12/topology-dsl.md: missing section table for ${spec.name}`);
      continue;
    }
    const table = tables[spec.tableIndex];

    if (spec.kind === 'table') {
      const documentedKeys = new Set<string>();
      for (const row of table.rows) {
        const field = firstBacktickToken(row[0] ?? '');
        if (field) documentedKeys.add(field);
      }
      for (const key of spec.keys) {
        const expected = spec.prefix ? `${spec.prefix}${key}` : key;
        if (!documentedKeys.has(expected)) {
          errors.push(`spec/l12/topology-dsl.md: ${spec.name} key "${expected}" is not documented in its table`);
        }
      }
      continue;
    }

    const targetRow = table.rows.find((row) => firstBacktickToken(row[0] ?? '') === spec.rowKey);
    if (!targetRow) {
      errors.push(`spec/l12/topology-dsl.md: missing "${spec.rowKey}" row for ${spec.name}`);
      continue;
    }
    const tokens = codeSpanIdentifiers(targetRow.slice(1));
    for (const key of spec.keys) {
      if (!tokens.has(key)) {
        errors.push(
          `spec/l12/topology-dsl.md: ${spec.name} sub-key "${key}" is not documented in the "${spec.rowKey}" row`,
        );
      }
    }
  }

  return errors;
}

function stripInlineCodeSpans(line: string): string {
  let out = '';
  let i = 0;
  while (i < line.length) {
    if (line[i] === '`') {
      i = skipInlineCodeSpan(line, i);
      continue;
    }
    out += line[i];
    i += 1;
  }
  return out;
}

const AUTOSAVE_MENTION_RE = /\bauto[-\s]?sav(?:e|es|ed|ing)\b/i;
const NEGATED_AUTOSAVE_RE =
  /\b(?:never|not|no|nothing|don't|doesn't|does not|do not|without)\b[^.?!;]*\bauto[-\s]?sav(?:e|es|ed|ing)\b/i;

export function validateNoProjectAutosaveClaims(docs: ReadonlyMap<string, string>): string[] {
  const errors: string[] = [];

  for (const [file, markdown] of docs) {
    forEachNonFenceLine(markdown, (line, lineNumber) => {
      const prose = stripInlineCodeSpans(line);
      if (!AUTOSAVE_MENTION_RE.test(prose)) return;

      for (const sentence of prose.split(/(?<=[.?!;])\s+/)) {
        if (AUTOSAVE_MENTION_RE.test(sentence) && !NEGATED_AUTOSAVE_RE.test(sentence)) {
          errors.push(`${file}:${lineNumber}: prose claims project autosave (${sentence.trim()})`);
        }
      }
    });
  }

  return errors;
}

function exportedKeyConstantNames(mod: Readonly<Record<string, unknown>>): string[] {
  return Object.entries(mod)
    .filter(([name, value]) => /^[A-Z0-9_]+_KEYS$/.test(name) && Array.isArray(value))
    .map(([name]) => name)
    .sort();
}

describe('docs sync: relative links, schema IDs, and topology DSL keys', () => {
  it('resolves every relative link and #anchor in README.md, AGENT.md, and spec/**/*.md', async () => {
    expect(DOC_FILES.has('README.md')).toBe(true);
    expect(DOC_FILES.has('AGENT.md')).toBe(true);
    expect([...DOC_FILES.keys()].filter((p) => p.startsWith('spec/')).length).toBeGreaterThanOrEqual(10);

    const fs = await loadFs();
    const errors = await validateRelativeLinks(DOC_FILES, {
      pathExists: async (relPath) => {
        try {
          const st = await fs.stat(new URL(relPath, REPO_ROOT));
          return st.isFile() || st.isDirectory();
        } catch {
          return false;
        }
      },
      readMarkdown: async (relPath) => {
        try {
          return await fs.readFile(new URL(relPath, REPO_ROOT), 'utf8');
        } catch {
          return undefined;
        }
      },
    });

    expect(errors).toEqual([]);
  });

  it('documents every exported *_SCHEMA id under src/domain in spec/project/schemas.md', () => {
    const schemas = collectExportedSchemaIds(domainModules);
    expect(schemas.length).toBeGreaterThanOrEqual(12);

    const schemasMarkdown = DOC_FILES.get('spec/project/schemas.md') ?? '';
    expect(schemasMarkdown.length).toBeGreaterThan(0);
    expect(validateSchemasInSpec(schemas, schemasMarkdown)).toEqual([]);
  });

  it('documents every topology DSL parser key constant in spec/l12/topology-dsl.md', () => {
    const dslMarkdown = DOC_FILES.get('spec/l12/topology-dsl.md') ?? '';
    expect(dslMarkdown.length).toBeGreaterThan(0);

    const registered = new Set(TOPOLOGY_DSL_KEY_SPECS.map((s) => s.name));
    for (const exported of [...exportedKeyConstantNames(topoVirtual), ...exportedKeyConstantNames(topoSource)]) {
      expect(registered.has(exported), `exported key list "${exported}" must be checked by docs-check`).toBe(true);
    }

    expect(validateDslKeysInSpec(dslMarkdown)).toEqual([]);
  });

  it('matches GitHub heading slug rules and catches broken links and anchors', async () => {
    expect(githubHeadingSlug('L10 — Device & interconnect catalog')).toBe('l10--device--interconnect-catalog');
    expect(githubHeadingSlug('`device_set_groups.<group>` (`GROUP_KEYS`)')).toBe(
      'device_set_groupsgroup-group_keys',
    );
    expect(githubHeadingSlug('4. Master Canonical Path Table')).toBe('4-master-canonical-path-table');
    expect(githubHeadingSlug('中文标题 — Section 1')).toBe('中文标题--section-1');

    const targetDoc = [
      '# Doc Title',
      '## Overview',
      '### `topo[]` (`LINK_KEYS`, `END_KEYS`)',
      '## Overview',
      '```md',
      '## Not A Heading',
      '[ignored](missing.md)',
      '```',
      'Inline code `[ignored](also-missing.md)` stays ignored.',
    ].join('\n');

    const slugs = extractGithubHeadingSlugs(targetDoc);
    expect(slugs.has('doc-title')).toBe(true);
    expect(slugs.has('overview')).toBe(true);
    expect(slugs.has('overview-1')).toBe(true);
    expect(slugs.has('topo-link_keys-end_keys')).toBe(true);
    expect(slugs.has('not-a-heading')).toBe(false);

    const docs = new Map<string, string>([
      [
        'spec/a.md',
        [
          '[ok same](#overview)',
          '[ok dup](#overview-1)',
          '[ok cross](b.md#doc-title)',
          '[ok dir](examples/demo/)',
          '[ok ext](https://example.com/nope#bad)',
          '[bad file](missing.md)',
          '[bad anchor](b.md#nonexistent)',
          '[bad dup](#overview-2)',
          '[bad non-md](docs/pic.png#heading)',
          '## Overview',
          '## Overview',
        ].join('\n'),
      ],
      ['spec/b.md', targetDoc],
    ]);

    const existing = new Set(['spec/examples/demo', 'spec/docs/pic.png']);
    const errors = await validateRelativeLinks(docs, {
      pathExists: (p) => existing.has(p),
    });

    expect(errors).toHaveLength(4);
    expect(errors.some((e) => e.includes('missing.md'))).toBe(true);
    expect(errors.some((e) => e.includes('#nonexistent'))).toBe(true);
    expect(errors.some((e) => e.includes('#overview-2'))).toBe(true);
    expect(errors.some((e) => e.includes('non-markdown file'))).toBe(true);
  });

  it('fails when a schema id is undocumented or a DSL key is removed from the spec or added to the parser', () => {
    const schemasMarkdown = DOC_FILES.get('spec/project/schemas.md') ?? '';
    const schemas = collectExportedSchemaIds(domainModules);

    const removedSchemaSpec = schemasMarkdown.replace(/^\| `dc-lab\/topology@1`.*$/m, '');
    expect(validateSchemasInSpec(schemas, removedSchemaSpec).some((e) => e.includes('dc-lab/topology@1'))).toBe(true);

    const addedSchemaErrors = validateSchemasInSpec(
      [...schemas, { constantName: 'FUTURE_SCHEMA', schemaId: 'dc-lab/future@1', modulePath: '../future/types.ts' }],
      schemasMarkdown,
    );
    expect(addedSchemaErrors.some((e) => e.includes('dc-lab/future@1'))).toBe(true);

    const dslMarkdown = DOC_FILES.get('spec/l12/topology-dsl.md') ?? '';

    const removedGroupPorts = dslMarkdown.replace(/^\| `ports` \| `Record<string, PoolSpec>`.*$/m, '');
    expect(validateDslKeysInSpec(removedGroupPorts).some((e) => e.includes('GROUP_KEYS key "ports"'))).toBe(true);

    const addedParserKey = TOPOLOGY_DSL_KEY_SPECS.map((spec) =>
      spec.name === 'DC_KEYS' ? { ...spec, keys: [...spec.keys, 'undocumented_dc_key'] } : spec,
    );
    expect(validateDslKeysInSpec(dslMarkdown, addedParserKey).some((e) => e.includes('undocumented_dc_key'))).toBe(
      true,
    );

    const addedPatternSubkey = TOPOLOGY_DSL_KEY_SPECS.map((spec) =>
      spec.name === 'PATTERN_KEYS' ? { ...spec, keys: [...spec.keys, 'stride'] } : spec,
    );
    expect(validateDslKeysInSpec(dslMarkdown, addedPatternSubkey).some((e) => e.includes('PATTERN_KEYS sub-key "stride"'))).toBe(
      true,
    );
  });

  it('never claims project autosave in docs prose and states in README.md that unsaved edits are discarded on reload', () => {
    expect(validateNoProjectAutosaveClaims(DOC_FILES)).toEqual([]);

    const readme = DOC_FILES.get('README.md') ?? '';
    expect(readme).toMatch(/\b(?:never|not|no|nothing)\b[^.?!\n]*\bauto[-\s]?sav/i);
    expect(readme).toMatch(/\breload/i);
    expect(readme).toMatch(/\bunsaved\b/i);

    const synthetic = new Map<string, string>([
      [
        'README.md',
        [
          'Projects are never autosaved to `localStorage`. Only the active tab (`dc-lab:autosave`) survives.',
          'Read [spec/project/project-folder.md](spec/project/project-folder.md) for autosave merge behavior.',
        ].join('\n'),
      ],
    ]);
    const errors = validateNoProjectAutosaveClaims(synthetic);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('README.md:2:');
  });
});
