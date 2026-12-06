import type { CatalogSet } from '../domain/library/library';
import type { CableMedia, OpticDefinition } from '../domain/optics/types';
import type { RackTemplate } from '../domain/rack/types';
import {
  BUILTIN_CATALOG,
  BUILTIN_CATALOG_SPECS,
  setBuiltinCatalog,
  setBuiltinCatalogErrors,
  type BuiltinCatalogFileSpec,
  type CatalogLoadError,
} from './index';

export type CatalogFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface BuiltinCatalogLoadResult {
  readonly catalog: CatalogSet;
  readonly errors: readonly CatalogLoadError[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Parses and validates one merged built-in catalog JSON payload (`{ schema, items }`).
 * Returns normalized items carrying the file's `schema`, or an error reason.
 */
export function parseBuiltinCatalogJson<T>(
  rawText: string,
  spec: BuiltinCatalogFileSpec,
): { readonly ok: true; readonly items: T[] } | { readonly ok: false; readonly reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    return { ok: false, reason: `Invalid JSON (${errorMessage(err)})` };
  }

  if (!isPlainObject(parsed)) {
    return { ok: false, reason: 'Expected a JSON object with "schema" and "items"' };
  }

  if (parsed.schema !== spec.schema) {
    const got = parsed.schema === undefined ? 'none' : `"${String(parsed.schema)}"`;
    return { ok: false, reason: `Expected schema "${spec.schema}", got ${got}` };
  }

  if (!Array.isArray(parsed.items)) {
    return { ok: false, reason: 'Expected "items" to be an array' };
  }

  const items: T[] = [];
  const seenIds = new Set<string>();

  for (let i = 0; i < parsed.items.length; i += 1) {
    const rawItem = parsed.items[i];
    if (!isPlainObject(rawItem)) {
      return { ok: false, reason: `Item at index ${i} must be an object` };
    }
    if (typeof rawItem.id !== 'string' || rawItem.id.trim().length === 0) {
      return { ok: false, reason: `Item at index ${i} is missing a non-empty string "id"` };
    }
    if (typeof rawItem.name !== 'string' || rawItem.name.trim().length === 0) {
      return { ok: false, reason: `Item "${rawItem.id}" is missing a non-empty string "name"` };
    }
    if (rawItem.schema !== undefined && rawItem.schema !== spec.schema) {
      return {
        ok: false,
        reason: `Item "${rawItem.id}" has schema "${String(rawItem.schema)}" (expected "${spec.schema}")`,
      };
    }
    if (seenIds.has(rawItem.id)) {
      return { ok: false, reason: `Duplicate item id "${rawItem.id}"` };
    }
    seenIds.add(rawItem.id);
    items.push({ ...rawItem, schema: spec.schema } as T);
  }

  return { ok: true, items };
}

async function readFailureReason(res: Response): Promise<string> {
  const statusSummary = `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`;
  const contentType = res.headers?.get('content-type') ?? '';
  if (res.status >= 500 && contentType.toLowerCase().includes('text/plain')) {
    try {
      const detail = (await res.text()).trim();
      if (detail.length > 0 && !detail.startsWith('<')) {
        return `${statusSummary}: ${detail}`;
      }
    } catch {
      return statusSummary;
    }
  }
  return statusSummary;
}

async function fetchOneCatalog<T>(
  spec: BuiltinCatalogFileSpec,
  fetchFn: CatalogFetch,
): Promise<{ readonly items: T[]; readonly error?: CatalogLoadError }> {
  let res: Response;
  try {
    res = await fetchFn(`./${spec.file}`, { cache: 'no-cache' });
  } catch (err) {
    return {
      items: [],
      error: { kind: spec.key, file: spec.file, reason: errorMessage(err) },
    };
  }

  if (!res.ok) {
    return {
      items: [],
      error: { kind: spec.key, file: spec.file, reason: await readFailureReason(res) },
    };
  }

  let rawText: string;
  try {
    rawText = await res.text();
  } catch (err) {
    return {
      items: [],
      error: { kind: spec.key, file: spec.file, reason: errorMessage(err) },
    };
  }

  const parsed = parseBuiltinCatalogJson<T>(rawText, spec);
  if (!parsed.ok) {
    return {
      items: [],
      error: { kind: spec.key, file: spec.file, reason: parsed.reason },
    };
  }

  return { items: parsed.items };
}

/**
 * Fetches all three merged built-in catalog files in parallel from `./catalog/…`
 * with `cache: 'no-cache'`, populates `BUILTIN_CATALOG`, and records any load errors.
 */
export async function loadBuiltinCatalog(
  fetchFn: CatalogFetch = (input, init) => globalThis.fetch(input, init),
): Promise<BuiltinCatalogLoadResult> {
  const results = await Promise.all(
    BUILTIN_CATALOG_SPECS.map((spec) => fetchOneCatalog(spec, fetchFn)),
  );

  const optics: OpticDefinition[] = [];
  const cableMedia: CableMedia[] = [];
  const racks: RackTemplate[] = [];
  const errors: CatalogLoadError[] = [];

  for (let i = 0; i < BUILTIN_CATALOG_SPECS.length; i += 1) {
    const spec = BUILTIN_CATALOG_SPECS[i];
    const outcome = results[i];
    if (outcome.error) errors.push(outcome.error);
    if (spec.key === 'optics') optics.push(...(outcome.items as OpticDefinition[]));
    else if (spec.key === 'cableMedia') cableMedia.push(...(outcome.items as CableMedia[]));
    else racks.push(...(outcome.items as RackTemplate[]));
  }

  setBuiltinCatalog({ optics, cableMedia, racks });
  setBuiltinCatalogErrors(errors);

  return { catalog: BUILTIN_CATALOG, errors };
}
