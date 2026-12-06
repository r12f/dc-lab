export const PROJECT_FOLDER_ENTRY_YAML = 'main.dclab.yaml';
export const PROJECT_FOLDER_ENTRY_JSON = 'main.dclab.json';
export const PROJECT_FOLDER_ENTRY = PROJECT_FOLDER_ENTRY_JSON;
export const PROJECT_FOLDER_ENTRIES = [
  PROJECT_FOLDER_ENTRY_JSON,
  PROJECT_FOLDER_ENTRY_YAML,
] as const;

const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;

/** True when `path` is one of the project-folder entry files (`main.dclab.yaml` or `main.dclab.json`). */
export function isProjectFolderEntry(path: string): boolean {
  return path === PROJECT_FOLDER_ENTRY_YAML || path === PROJECT_FOLDER_ENTRY_JSON;
}

/**
 * Validates a relative POSIX glob pattern from the project-folder root.
 * Returns a human-readable problem reason when invalid, or `undefined` when valid.
 */
export function validateFolderGlob(pattern: string): string | undefined {
  if (pattern.length === 0) return 'empty path';
  if (pattern.includes('\\')) return 'backslashes are not allowed';
  if (pattern.startsWith('/') || WINDOWS_DRIVE_RE.test(pattern)) {
    return 'absolute paths are not allowed';
  }
  const segments = pattern.split('/');
  for (const seg of segments) {
    if (seg === '') return 'empty path segment';
    if (seg === '..') return 'parent directory ".." is not allowed';
    if (seg === '.') return 'dot segment "." is not allowed';
  }
  return undefined;
}

/** True when `path` is a valid relative POSIX candidate data-file path (never an entry manifest). */
export function isValidFolderDataPath(path: string): boolean {
  if (isProjectFolderEntry(path)) return false;
  return validateFolderGlob(path) === undefined;
}

/** Deterministic Unicode code-point comparison, independent of OS or locale. */
export function compareFolderPaths(a: string, b: string): number {
  let ia = 0;
  let ib = 0;
  while (ia < a.length && ib < b.length) {
    const ca = a.codePointAt(ia)!;
    const cb = b.codePointAt(ib)!;
    if (ca !== cb) return ca - cb;
    ia += ca > 0xffff ? 2 : 1;
    ib += cb > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}

/** Matches a single path segment (no `/`) where `*` matches 0+ chars and `?` matches 1 code point. */
function matchSegment(pat: string, seg: string): boolean {
  const p = Array.from(pat);
  const s = Array.from(seg);
  let pi = 0;
  let si = 0;
  let starPi = -1;
  let starSi = 0;
  while (si < s.length) {
    if (pi < p.length && (p[pi] === '?' || p[pi] === s[si])) {
      pi += 1;
      si += 1;
    } else if (pi < p.length && p[pi] === '*') {
      starPi = pi;
      starSi = si;
      pi += 1;
    } else if (starPi !== -1) {
      pi = starPi + 1;
      starSi += 1;
      si = starSi;
    } else {
      return false;
    }
  }
  while (pi < p.length && p[pi] === '*') pi += 1;
  return pi === p.length;
}

function collapseGlobstars(segments: readonly string[]): string[] {
  const out: string[] = [];
  for (const seg of segments) {
    if (seg === '**' && out[out.length - 1] === '**') continue;
    out.push(seg);
  }
  return out;
}

/**
 * Matches a relative POSIX `path` against a folder `pattern`:
 * - `*` and `?` match within a single path segment;
 * - `**` matches zero or more directories;
 * - entry manifests (`main.dclab.yaml`, `main.dclab.json`) and invalid paths never match.
 */
export function matchFolderGlob(pattern: string, path: string): boolean {
  if (validateFolderGlob(pattern) !== undefined) return false;
  if (!isValidFolderDataPath(path)) return false;

  const patSegs = collapseGlobstars(pattern.split('/'));
  const pathSegs = path.split('/');
  const m = patSegs.length;
  const n = pathSegs.length;

  let nextRow = new Array<boolean>(n + 1).fill(false);
  nextRow[n] = true;

  for (let pi = m - 1; pi >= 0; pi -= 1) {
    const pat = patSegs[pi];
    const curRow = new Array<boolean>(n + 1).fill(false);
    if (pat === '**') {
      if (pi === m - 1) {
        // Trailing `**` (`dir/**` or `**`) requires at least one remaining segment (`path` is a file).
        for (let si = n - 1; si >= 0; si -= 1) curRow[si] = true;
      } else {
        curRow[n] = nextRow[n];
        for (let si = n - 1; si >= 0; si -= 1) {
          curRow[si] = nextRow[si] || curRow[si + 1];
        }
      }
    } else {
      for (let si = n - 1; si >= 0; si -= 1) {
        curRow[si] = matchSegment(pat, pathSegs[si]) && nextRow[si + 1];
      }
    }
    nextRow = curRow;
  }

  return nextRow[0];
}

/** Returns all candidate paths matched by `pattern`, sorted in Unicode code-point order. */
export function matchGlobPaths(pattern: string, candidates: readonly string[]): string[] {
  if (validateFolderGlob(pattern) !== undefined) return [];
  return candidates.filter((p) => matchFolderGlob(pattern, p)).sort(compareFolderPaths);
}

/**
 * Derives the fallback target file path for a glob pattern when no existing file matches:
 * removes each `** /` segment and replaces `*` with `token` (default `'default'`, e.g. `devices/*.json` -> `devices/default.json`).
 */
export function defaultPathForGlob(
  pattern: string,
  defaultExt: 'json' | 'yaml' = 'json',
  token = 'default',
): string {
  const withoutGlobstar = pattern
    .replace(/\*\*\//g, '')
    .replace(/\/\*\*$/g, `/${token}.${defaultExt}`)
    .replace(/^\*\*$/g, `${token}.${defaultExt}`);
  return withoutGlobstar.replace(/\*/g, token).replace(/\?/g, token);
}

/**
 * Derives the target directory for a section's glob entry (empty string for root):
 * `racks/*.json` -> `racks`, `racks/default.yaml` -> `racks`, `custom/racks/** / *.json` -> `custom/racks`, `*.json` -> `""`.
 */
export function directoryForGlob(pattern: string): string {
  const concrete = defaultPathForGlob(pattern);
  const slash = concrete.lastIndexOf('/');
  return slash >= 0 ? concrete.slice(0, slash) : '';
}
