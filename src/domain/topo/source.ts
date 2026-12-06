import { parseYamlData, stringifyYamlData } from '../yaml';
import { bracketDepth, mappingColon, parseInlineYaml, withoutComment } from './yaml';

export const TOPOLOGY_SCHEMA = 'dc-lab/topology@1';

/** A topology file kept in the project: its id and complete YAML source (spec/l12/topology-dsl.md). */
export interface Topology {
  id: string;
  source: string;
}

export const VIEW_KEYS = ['offsets', 'collapsed'] as const;
export const BOM_KEYS = ['items'] as const;

const VIEW_KEY_SET: ReadonlySet<string> = new Set(VIEW_KEYS);
const BOM_KEY_SET: ReadonlySet<string> = new Set(BOM_KEYS);

/** Per-topology view state, saved in the topology YAML (`view:`): moved and collapsed group boxes. */
export interface DiagramView {
  /** Group name -> offset from its laid-out position. */
  offsets?: Record<string, { dx: number; dy: number }>;
  /** Groups drawn as their header only. */
  collapsed?: string[];
}

/**
 * Procurement picks of a topology's estimated BOM, saved in the topology YAML (`bom:`). The hardware itself
 * (device types, pool optics and link cables) is in `device_set_groups:` and `topo:`.
 */
export interface TopoBomSettings {
  /**
   * Procurement SKU picks:
   * - `<itemTypeId>` -> `ItemVariant.id` for devices and optics in `Device BOM` (and legacy fallback for cables);
   * - `link:<linkName>` -> `ItemVariant.id` for per-link cable picks in `Link BOM`.
   * Absent = Generic item.
   */
  items?: Record<string, string>;
}

function isValidOffset(v: unknown): v is { dx: number; dy: number } {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const { dx, dy } = v as { dx?: unknown; dy?: unknown };
  return (
    typeof dx === 'number' &&
    typeof dy === 'number' &&
    Number.isFinite(dx) &&
    Number.isFinite(dy) &&
    (dx !== 0 || dy !== 0)
  );
}

/**
 * Normalizes a `DiagramView` (filtering to `allowedGroups` when provided, dropping zero offsets and duplicate
 * `collapsed` entries, and returning `undefined` when nothing remains moved or collapsed).
 * Preserves the input `view` reference when effective contents are unchanged.
 */
export function pruneDiagramView(
  view: DiagramView | undefined,
  allowedGroups?: ReadonlySet<string>,
): DiagramView | undefined {
  if (!view || typeof view !== 'object' || Array.isArray(view)) return undefined;

  const rawOffsets =
    view.offsets && typeof view.offsets === 'object' && !Array.isArray(view.offsets) ? view.offsets : undefined;
  let offsetsChanged = view.offsets !== undefined && rawOffsets === undefined;
  const nextOffsets: Record<string, { dx: number; dy: number }> = {};
  let offsetCount = 0;
  if (rawOffsets) {
    for (const [k, off] of Object.entries(rawOffsets)) {
      if ((allowedGroups && !allowedGroups.has(k)) || !isValidOffset(off)) {
        offsetsChanged = true;
        continue;
      }
      nextOffsets[k] = off;
      offsetCount += 1;
    }
    if (offsetCount === 0) offsetsChanged = true;
  }

  const rawCollapsed = Array.isArray(view.collapsed) ? view.collapsed : undefined;
  let collapsedChanged = view.collapsed !== undefined && rawCollapsed === undefined;
  const nextCollapsed: string[] = [];
  if (rawCollapsed) {
    const seen = new Set<string>();
    for (const k of rawCollapsed) {
      if (typeof k !== 'string' || seen.has(k) || (allowedGroups && !allowedGroups.has(k))) {
        collapsedChanged = true;
        continue;
      }
      seen.add(k);
      nextCollapsed.push(k);
    }
    if (nextCollapsed.length === 0) collapsedChanged = true;
  }

  if (offsetCount === 0 && nextCollapsed.length === 0) {
    return undefined;
  }

  const extraViewKeys = Object.keys(view).some((k) => !VIEW_KEY_SET.has(k));
  if (!offsetsChanged && !collapsedChanged && !extraViewKeys) {
    return view;
  }

  return {
    ...(offsetCount > 0 ? { offsets: offsetsChanged ? nextOffsets : rawOffsets! } : {}),
    ...(nextCollapsed.length > 0 ? { collapsed: collapsedChanged ? nextCollapsed : rawCollapsed! } : {}),
  };
}

function canonicalizeDiagramView(view: DiagramView | undefined): DiagramView | undefined {
  const pruned = pruneDiagramView(view);
  if (!pruned) return undefined;
  const offsets = pruned.offsets
    ? Object.fromEntries(
        Object.entries(pruned.offsets).map(([k, off]) => [
          k,
          { dx: Object.is(off.dx, -0) ? 0 : off.dx, dy: Object.is(off.dy, -0) ? 0 : off.dy },
        ]),
      )
    : undefined;
  return {
    ...(offsets ? { offsets } : {}),
    ...(pruned.collapsed ? { collapsed: [...pruned.collapsed] } : {}),
  };
}

/** Structural equality for normalized `DiagramView` values. */
export function diagramViewsEqual(a: DiagramView | undefined, b: DiagramView | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const aCol = a.collapsed ?? [];
  const bCol = b.collapsed ?? [];
  if (aCol.length !== bCol.length) return false;
  for (let i = 0; i < aCol.length; i++) {
    if (aCol[i] !== bCol[i]) return false;
  }
  const aOff = a.offsets;
  const bOff = b.offsets;
  if (aOff === bOff) return true;
  const aKeys = aOff ? Object.keys(aOff) : [];
  const bKeys = bOff ? Object.keys(bOff) : [];
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (!bOff || !Object.hasOwn(bOff, k)) return false;
    const va = aOff![k];
    const vb = bOff[k];
    if (va.dx !== vb.dx || va.dy !== vb.dy) return false;
  }
  return true;
}

/** Normalizes `TopoBomSettings`, returning `undefined` when no non-empty item picks remain. */
export function pruneTopoBom(bom: TopoBomSettings | undefined): TopoBomSettings | undefined {
  if (!bom || typeof bom !== 'object' || Array.isArray(bom)) return undefined;
  const rawItems =
    bom.items && typeof bom.items === 'object' && !Array.isArray(bom.items) ? bom.items : undefined;
  if (!rawItems) return undefined;

  let changed = Object.keys(bom).some((k) => !BOM_KEY_SET.has(k));
  const nextItems: Record<string, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(rawItems)) {
    if (typeof k !== 'string' || k.length === 0 || typeof v !== 'string' || v.length === 0) {
      changed = true;
      continue;
    }
    nextItems[k] = v;
    count += 1;
  }
  if (count === 0) return undefined;
  return changed ? { items: nextItems } : bom;
}

/** Structural equality for normalized `TopoBomSettings` values. */
export function topoBomsEqual(a: TopoBomSettings | undefined, b: TopoBomSettings | undefined): boolean {
  const pa = pruneTopoBom(a);
  const pb = pruneTopoBom(b);
  if (pa === pb) return true;
  if (!pa || !pb) return false;
  const ia = pa.items!;
  const ib = pb.items!;
  const aKeys = Object.keys(ia);
  const bKeys = Object.keys(ib);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (!Object.hasOwn(ib, k) || ia[k] !== ib[k]) return false;
  }
  return true;
}

// --- Lossless top-level YAML block scanner & writer ----------------------------------------------------------------

interface RawLine {
  readonly index: number;
  readonly start: number;
  readonly end: number;
  readonly nextStart: number;
  readonly text: string;
}

export interface TopLevelEntry {
  readonly key: string;
  readonly firstLine: number;
  readonly lastLine: number;
  readonly blockStart: number;
  readonly blockEnd: number;
  readonly nextLineStart: number;
  readonly blockSlice: string;
  /** Trailing whitespace + `# comment` when the entry sits on a single line (`firstLine === lastLine`). */
  readonly trailingComment: string;
}

function splitRawLines(source: string): RawLine[] {
  const lines: RawLine[] = [];
  let pos = 0;
  let index = 0;
  const len = source.length;
  while (pos < len) {
    const nl = source.indexOf('\n', pos);
    if (nl < 0) {
      lines.push({
        index,
        start: pos,
        end: len,
        nextStart: len,
        text: source.slice(pos),
      });
      break;
    }
    const end = nl > pos && source.charCodeAt(nl - 1) === 0x0d ? nl - 1 : nl;
    lines.push({
      index,
      start: pos,
      end,
      nextStart: nl + 1,
      text: source.slice(pos, end),
    });
    pos = nl + 1;
    index += 1;
  }
  return lines;
}

function parseTopKeyToken(rawKey: string): string | undefined {
  const s = rawKey.trim();
  if (!s) return undefined;
  try {
    const parsed = parseYamlData(`${s}: null`);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const keys = Object.keys(parsed);
      if (keys.length === 1) return keys[0];
      if (Object.getOwnPropertyDescriptor(parsed, '__proto__')) return '__proto__';
    }
  } catch {
    // Fall back to the topology inline scalar reader below.
  }
  try {
    const v = parseInlineYaml(s, 1);
    if (v !== null && typeof v !== 'object') return String(v);
  } catch {
    return undefined;
  }
  return undefined;
}

const BLOCK_SCALAR_HEADER_RE = /^[|>](?:[1-9][+-]?|[+-]?[1-9]?)?$/;

export function scanTopLevelEntries(
  source: string,
): { readonly lines: readonly RawLine[]; readonly entries: readonly TopLevelEntry[]; readonly eol: string } {
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const lines = splitRawLines(source);
  const entries: TopLevelEntry[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const ln = lines[i]!;
    const code = withoutComment(ln.text);
    const trimmed = code.trim();
    if (!trimmed || trimmed === '---' || trimmed === '...') continue;
    if (ln.text.charCodeAt(0) === 0x20 || ln.text.charCodeAt(0) === 0x09) continue;
    if (trimmed === '-' || trimmed.startsWith('- ')) continue;

    const colonCol = mappingColon(trimmed);
    if (colonCol < 0) continue;

    const key = parseTopKeyToken(ln.text.slice(0, colonCol));
    if (key === undefined) continue;

    const afterTrimmed = code.slice(colonCol + 1).trim();
    let lastLine = i;

    if (BLOCK_SCALAR_HEADER_RE.test(afterTrimmed)) {
      const keepTrailingBlanks = afterTrimmed.includes('+');
      let j = i + 1;
      while (j < lines.length) {
        const nextText = lines[j]!.text;
        if (nextText.length === 0 || /^ +$/.test(nextText)) {
          if (keepTrailingBlanks) lastLine = j;
          j += 1;
          continue;
        }
        if (nextText.charCodeAt(0) === 0x20) {
          lastLine = j;
          j += 1;
          continue;
        }
        break;
      }
    } else if (afterTrimmed !== '') {
      let depth = bracketDepth(code);
      let j = i;
      while (depth > 0 && j + 1 < lines.length) {
        const nextLn = lines[j + 1]!;
        const nextCode = withoutComment(nextLn.text);
        const nextTrim = nextCode.trim();
        if (
          nextTrim !== '' &&
          nextLn.text.charCodeAt(0) !== 0x20 &&
          nextLn.text.charCodeAt(0) !== 0x09 &&
          !nextTrim.startsWith('}') &&
          !nextTrim.startsWith(']') &&
          mappingColon(nextTrim) > 0
        ) {
          break;
        }
        j += 1;
        depth += bracketDepth(nextCode);
        lastLine = j;
      }
      let k = j + 1;
      while (k < lines.length) {
        const kc = withoutComment(lines[k]!.text);
        const kt = kc.trim();
        if (!kt) {
          k += 1;
          continue;
        }
        if (kt === '---' || kt === '...') break;
        if (lines[k]!.text.charCodeAt(0) === 0x20 || lines[k]!.text.charCodeAt(0) === 0x09) {
          lastLine = k;
          k += 1;
          continue;
        }
        break;
      }
    } else {
      let k = i + 1;
      while (k < lines.length) {
        const nextLn = lines[k]!;
        const kc = withoutComment(nextLn.text);
        const kt = kc.trim();
        if (!kt) {
          k += 1;
          continue;
        }
        if (kt === '---' || kt === '...') break;
        const isIndented = nextLn.text.charCodeAt(0) === 0x20 || nextLn.text.charCodeAt(0) === 0x09;
        const isIndentlessSeq = !isIndented && (kt === '-' || kt.startsWith('- '));
        if (isIndented || isIndentlessSeq) {
          lastLine = k;
          k += 1;
          continue;
        }
        break;
      }
    }

    const blockStart = ln.start;
    const blockEnd = lines[lastLine]!.end;
    const nextLineStart = lines[lastLine]!.nextStart;
    const codeEnd = code.trimEnd().length;
    const trailingComment = firstAndLastSame(i, lastLine) ? ln.text.slice(codeEnd) : '';

    entries.push({
      key,
      firstLine: i,
      lastLine,
      blockStart,
      blockEnd,
      nextLineStart,
      blockSlice: source.slice(blockStart, blockEnd),
      trailingComment,
    });
    i = lastLine;
  }

  return { lines, entries, eol };
}

function firstAndLastSame(a: number, b: number): boolean {
  return a === b;
}

/** Exact raw slice of top-level `key:` block in `source`, or `undefined` when absent. */
export function topLevelBlockText(source: string, key: string): string | undefined {
  const { entries } = scanTopLevelEntries(source);
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i]!.key === key) return entries[i]!.blockSlice;
  }
  return undefined;
}

function parseEntryValue(entry: TopLevelEntry): unknown {
  try {
    const parsed = parseYamlData(entry.blockSlice);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (entry.key === '__proto__') {
        return Object.getOwnPropertyDescriptor(parsed, '__proto__')?.value;
      }
      if (Object.hasOwn(parsed, entry.key)) {
        return (parsed as Record<string, unknown>)[entry.key];
      }
    }
  } catch {
    // Fall back to single-line inline reader when possible.
  }
  if (entry.firstLine === entry.lastLine) {
    const code = withoutComment(entry.blockSlice);
    const c = mappingColon(code);
    if (c >= 0) {
      try {
        return parseInlineYaml(code.slice(c + 1), 1);
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

// --- Memoized metadata readers (`name`, `view`, `bom` per source string) ------------------------------------------

interface ParsedTopologyMeta {
  readonly name: string;
  readonly view: DiagramView | undefined;
  readonly bom: TopoBomSettings | undefined;
}

const META_CACHE_LIMIT = 256;
const metaCache = new Map<string, ParsedTopologyMeta>();

function readTopologyMeta(source: string): ParsedTopologyMeta {
  const hit = metaCache.get(source);
  if (hit !== undefined) return hit;

  const { entries } = scanTopLevelEntries(source);
  let nameEntry: TopLevelEntry | undefined;
  let viewEntry: TopLevelEntry | undefined;
  let bomEntry: TopLevelEntry | undefined;
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i]!;
    if (e.key === 'name') nameEntry = e;
    else if (e.key === 'view') viewEntry = e;
    else if (e.key === 'bom') bomEntry = e;
  }

  let name = '';
  if (nameEntry) {
    const rawName = parseEntryValue(nameEntry);
    if (rawName !== undefined && rawName !== null && typeof rawName !== 'object') {
      name = String(rawName);
    }
  }

  let view: DiagramView | undefined;
  if (viewEntry) {
    const rawView = parseEntryValue(viewEntry);
    if (rawView && typeof rawView === 'object' && !Array.isArray(rawView)) {
      view = pruneDiagramView(rawView as DiagramView);
    }
  }

  let bom: TopoBomSettings | undefined;
  if (bomEntry) {
    const rawBom = parseEntryValue(bomEntry);
    if (rawBom && typeof rawBom === 'object' && !Array.isArray(rawBom)) {
      bom = pruneTopoBom(rawBom as TopoBomSettings);
    }
  }

  const meta: ParsedTopologyMeta = { name, view, bom };
  if (metaCache.size >= META_CACHE_LIMIT) {
    const oldest = metaCache.keys().next().value;
    if (oldest !== undefined) metaCache.delete(oldest);
  }
  metaCache.set(source, meta);
  return meta;
}

/** Display name (`name:`) of a topology YAML source (memoized per `source` string). */
export function topologyName(source: string): string {
  return readTopologyMeta(source).name;
}

/** Normalized `DiagramView` (`view:`) of a topology YAML source, or `undefined` when absent/empty (memoized per `source` string). */
export function topologyView(source: string): DiagramView | undefined {
  return readTopologyMeta(source).view;
}

/** Normalized `TopoBomSettings` (`bom:`) of a topology YAML source, or `undefined` when absent/empty (memoized per `source` string). */
export function topologyBom(source: string): TopoBomSettings | undefined {
  return readTopologyMeta(source).bom;
}

// --- Lossless top-level key writers --------------------------------------------------------------------------------

function formatDataBlock(key: string, value: unknown, eol: string): string {
  const yaml = stringifyYamlData({ [key]: value }).slice(0, -1);
  return eol === '\n' ? yaml : yaml.replace(/\n/g, eol);
}

function formatSingleLineStringEntry(key: string, value: string): string {
  if (!value.includes('\n') && !value.includes('\r')) {
    return `${key}: ${stringifyYamlData(value).slice(0, -1)}`;
  }
  // Keep single-line double-quoted form so `src/domain/topo/yaml.ts` (`parseYaml`) also reads it without `|` block scalars.
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t');
  return `${key}: "${escaped}"`;
}

function removeTopLevelEntry(
  source: string,
  lines: readonly RawLine[],
  entry: TopLevelEntry,
): string {
  const hadTrailingNewline = source.endsWith('\n');
  let removeStart = entry.blockStart;
  const removeEnd = entry.nextLineStart;

  // Collapse double blank lines when removing an entry that was set off by blank lines on both sides.
  if (
    entry.firstLine > 0 &&
    lines[entry.firstLine - 1]!.text.trim() === '' &&
    entry.lastLine + 1 < lines.length &&
    lines[entry.lastLine + 1]!.text.trim() === ''
  ) {
    removeStart = lines[entry.firstLine - 1]!.start;
  }

  if (!hadTrailingNewline && removeEnd === source.length && entry.firstLine > 0) {
    const prevLine = lines[entry.firstLine - 1]!;
    if (removeStart === entry.blockStart) {
      removeStart = prevLine.end;
    }
  }

  return source.slice(0, removeStart) + source.slice(removeEnd);
}

function headerInsertOffset(lines: readonly RawLine[], entries: readonly TopLevelEntry[]): number {
  if (entries.length > 0) return entries[0]!.blockStart;
  // After any leading `#` comment lines, before trailing blank lines.
  let idx = 0;
  while (idx < lines.length && lines[idx]!.text.trimStart().startsWith('#')) {
    idx += 1;
  }
  return idx < lines.length ? lines[idx]!.start : lines.length > 0 ? lines[lines.length - 1]!.nextStart : 0;
}

/** Ensures `schema: dc-lab/topology@1` at the start of `source` via a lossless edit. */
export function setTopologySchema(source: string, schema: string = TOPOLOGY_SCHEMA): string {
  const { lines, entries, eol } = scanTopLevelEntries(source);
  const formatted = formatSingleLineStringEntry('schema', schema);
  const existing = entries.find((e) => e.key === 'schema');
  if (existing) {
    const replacement = `${formatted}${existing.trailingComment}`;
    if (existing.blockSlice === replacement) return source;
    return source.slice(0, existing.blockStart) + replacement + source.slice(existing.blockEnd);
  }
  const at = headerInsertOffset(lines, entries);
  if (source.length === 0) return `${formatted}${eol}`;
  if (at === source.length && !source.endsWith('\n')) {
    return `${source}${eol}${formatted}${eol}`;
  }
  return `${source.slice(0, at)}${formatted}${eol}${source.slice(at)}`;
}

/** Sets `name: <name>` in `source` via a lossless edit (inserting right after `schema:` when absent). */
export function setTopologyName(source: string, name: string): string {
  const { lines, entries, eol } = scanTopLevelEntries(source);
  const formatted = formatSingleLineStringEntry('name', name);
  const existing = entries.find((e) => e.key === 'name');
  if (existing) {
    const replacement = `${formatted}${existing.trailingComment}`;
    if (existing.blockSlice === replacement) return source;
    return source.slice(0, existing.blockStart) + replacement + source.slice(existing.blockEnd);
  }
  const schemaEntry = entries.find((e) => e.key === 'schema');
  if (schemaEntry) {
    if (schemaEntry.nextLineStart === source.length && !source.endsWith('\n')) {
      return `${source}${eol}${formatted}`;
    }
    return `${source.slice(0, schemaEntry.nextLineStart)}${formatted}${eol}${source.slice(schemaEntry.nextLineStart)}`;
  }
  const at = headerInsertOffset(lines, entries);
  if (source.length === 0) return `${formatted}${eol}`;
  if (at === source.length && !source.endsWith('\n')) {
    return `${source}${eol}${formatted}${eol}`;
  }
  return `${source.slice(0, at)}${formatted}${eol}${source.slice(at)}`;
}

/**
 * Losslessly writes (or removes when empty/`undefined`) top-level `view:` at the end of `source` (before `bom:` when
 * `bom:` is present), replacing only `view:`'s block and leaving every other byte of `source` unchanged.
 */
export function setTopologyView(source: string, view: DiagramView | undefined): string {
  const canonical = canonicalizeDiagramView(view);
  const { lines, entries, eol } = scanTopLevelEntries(source);
  const existing = entries.find((e) => e.key === 'view');

  if (!canonical) {
    if (!existing) return source;
    return removeTopLevelEntry(source, lines, existing);
  }

  const formatted = formatDataBlock('view', canonical, eol);
  if (existing) {
    if (existing.blockSlice === formatted) return source;
    return source.slice(0, existing.blockStart) + formatted + source.slice(existing.blockEnd);
  }

  const bomEntry = entries.find((e) => e.key === 'bom');
  if (bomEntry) {
    return `${source.slice(0, bomEntry.blockStart)}${formatted}${eol}${source.slice(bomEntry.blockStart)}`;
  }

  if (source.length === 0) return `${formatted}${eol}`;
  return source.endsWith('\n') ? `${source}${formatted}${eol}` : `${source}${eol}${formatted}${eol}`;
}

/**
 * Losslessly writes (or removes when empty/`undefined`) top-level `bom:` at the end of `source`,
 * replacing only `bom:`'s block and leaving every other byte of `source` unchanged.
 */
export function setTopologyBom(source: string, bom: TopoBomSettings | undefined): string {
  const canonical = pruneTopoBom(bom);
  const { lines, entries, eol } = scanTopLevelEntries(source);
  const existing = entries.find((e) => e.key === 'bom');

  if (!canonical) {
    if (!existing) return source;
    return removeTopLevelEntry(source, lines, existing);
  }

  const formatted = formatDataBlock('bom', canonical, eol);
  if (existing) {
    if (existing.blockSlice === formatted) return source;
    return source.slice(0, existing.blockStart) + formatted + source.slice(existing.blockEnd);
  }

  if (source.length === 0) return `${formatted}${eol}`;
  return source.endsWith('\n') ? `${source}${formatted}${eol}` : `${source}${eol}${formatted}${eol}`;
}

/**
 * Migrates legacy topology YAML header keys (`topology: X` -> `name: X`, `version: 1` -> `schema: dc-lab/topology@1`)
 * and merges legacy `Topology` object fields (`name` winning over the source header, `view`, `bom`) into `source`
 * via lossless text edits that keep comments and all other lines intact.
 */
export function migrateLegacyTopologyHeaderAndFields(
  source: string,
  legacyFields: {
    hasLegacyEnvelope?: boolean;
    name?: string;
    view?: DiagramView;
    bom?: TopoBomSettings;
  },
): string {
  let out = source;
  const initialScan = scanTopLevelEntries(out);
  const hadTopoKey = initialScan.entries.some((e) => e.key === 'topology');
  const hadVerKey = initialScan.entries.some((e) => e.key === 'version');

  // 1. Migrate `topology:` -> `name:` and `version:` -> `schema: dc-lab/topology@1`.
  if (hadTopoKey || hadVerKey) {
    // Re-scan before each edit so character offsets stay exact.
    const verScan = scanTopLevelEntries(out);
    const verEntry = verScan.entries.find((e) => e.key === 'version');
    const hasSchemaAlready = verScan.entries.some((e) => e.key === 'schema');
    if (verEntry) {
      if (hasSchemaAlready) {
        out = removeTopLevelEntry(out, verScan.lines, verEntry);
      } else {
        const schemaLine = `${formatSingleLineStringEntry('schema', TOPOLOGY_SCHEMA)}${verEntry.trailingComment}`;
        out = out.slice(0, verEntry.blockStart) + schemaLine + out.slice(verEntry.blockEnd);
      }
    }

    const topoScan = scanTopLevelEntries(out);
    const topoEntry = topoScan.entries.find((e) => e.key === 'topology');
    const hasNameAlready = topoScan.entries.some((e) => e.key === 'name');
    if (topoEntry) {
      const rawHeaderVal = parseEntryValue(topoEntry);
      const headerName =
        rawHeaderVal !== undefined && rawHeaderVal !== null && typeof rawHeaderVal !== 'object'
          ? String(rawHeaderVal)
          : '';
      const effectiveName =
        legacyFields.name !== undefined && legacyFields.name.length > 0 ? legacyFields.name : headerName;
      if (hasNameAlready) {
        out = removeTopLevelEntry(out, topoScan.lines, topoEntry);
        if (legacyFields.name !== undefined && legacyFields.name.length > 0) {
          out = setTopologyName(out, legacyFields.name);
        }
      } else {
        const nameLine = `${formatSingleLineStringEntry('name', effectiveName)}${topoEntry.trailingComment}`;
        out = out.slice(0, topoEntry.blockStart) + nameLine + out.slice(topoEntry.blockEnd);
      }
    }

    // Ensure `schema: dc-lab/topology@1` sits before `name:` at the start of the header.
    const orderScan = scanTopLevelEntries(out);
    const schemaAfter = orderScan.entries.find((e) => e.key === 'schema');
    const nameAfter = orderScan.entries.find((e) => e.key === 'name');
    if (schemaAfter && nameAfter && schemaAfter.firstLine > nameAfter.firstLine) {
      const schemaRawWithComments = schemaAfter.blockSlice;
      const withoutSchema = removeTopLevelEntry(out, orderScan.lines, schemaAfter);
      const rescan = scanTopLevelEntries(withoutSchema);
      const nameTarget = rescan.entries.find((e) => e.key === 'name');
      if (nameTarget) {
        out =
          withoutSchema.slice(0, nameTarget.blockStart) +
          schemaRawWithComments +
          rescan.eol +
          withoutSchema.slice(nameTarget.blockStart);
      }
    }
  }

  // 2. If migrating a legacy object envelope (or header had `topology:` without `version:`), ensure `schema:` and `name:`.
  const postHeaderScan = scanTopLevelEntries(out);
  const needsHeaderEnvelope =
    Boolean(legacyFields.hasLegacyEnvelope) || hadTopoKey || hadVerKey;
  if (needsHeaderEnvelope && !postHeaderScan.entries.some((e) => e.key === 'schema')) {
    out = setTopologySchema(out, TOPOLOGY_SCHEMA);
  }
  if (legacyFields.name !== undefined && legacyFields.name.length > 0) {
    out = setTopologyName(out, legacyFields.name);
  }

  // 3. Write legacy `view` and `bom` object fields into the source when provided.
  if (legacyFields.view !== undefined) {
    out = setTopologyView(out, legacyFields.view);
  }
  if (legacyFields.bom !== undefined) {
    out = setTopologyBom(out, legacyFields.bom);
  }

  return out;
}
