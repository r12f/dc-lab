import { readdirSync, readFileSync } from 'node:fs';
import { join, posix, resolve, sep } from 'node:path';

export const BUILTIN_CATALOG_SPECS = [
  {
    key: 'optics',
    sourceDir: 'optics',
    outputPath: 'catalog/optics.json',
    schema: 'dc-lab/optic@1',
  },
  {
    key: 'cableMedia',
    sourceDir: 'cables',
    outputPath: 'catalog/cables.json',
    schema: 'dc-lab/cable@1',
  },
  {
    key: 'racks',
    sourceDir: 'racks',
    outputPath: 'catalog/rack_frames.json',
    schema: 'dc-lab/rack@1',
  },
];

const SPEC_BY_OUTPUT_PATH = new Map(BUILTIN_CATALOG_SPECS.map((spec) => [spec.outputPath, spec]));

function compareCodePoints(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Merges one kind's per-item JSON source files into the canonical `{ schema, items }`
 * project catalog format with items sorted by `id` and per-item `schema` omitted.
 */
export function mergeCatalogDirectory(spec, dirPath, displayPrefix) {
  let entries;
  try {
    entries = readdirSync(dirPath, { withFileTypes: true });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to read catalog directory ${displayPrefix}: ${reason}`, { cause: err });
  }

  const fileNames = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => entry.name)
    .sort(compareCodePoints);

  const items = [];
  const seenIds = new Map();

  for (const fileName of fileNames) {
    const fullPath = join(dirPath, fileName);
    const sourceFile = posix.join(displayPrefix, fileName);
    let rawText;
    try {
      rawText = readFileSync(fullPath, 'utf8');
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to read ${sourceFile}: ${reason}`, { cause: err });
    }

    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`Invalid JSON in ${sourceFile}: ${reason}`, { cause: err });
    }

    if (!isPlainObject(parsed)) {
      throw new Error(`Invalid catalog item in ${sourceFile}: expected a JSON object`);
    }

    if (typeof parsed.id !== 'string' || parsed.id.trim().length === 0) {
      throw new Error(`Missing or invalid "id" in ${sourceFile}: expected a non-empty string`);
    }

    if (parsed.schema !== undefined && parsed.schema !== spec.schema) {
      throw new Error(
        `Unexpected schema "${String(parsed.schema)}" in ${sourceFile} (expected "${spec.schema}")`,
      );
    }

    const prevFile = seenIds.get(parsed.id);
    if (prevFile !== undefined) {
      throw new Error(`Duplicate id "${parsed.id}" in ${sourceFile} (already defined in ${prevFile})`);
    }
    seenIds.set(parsed.id, sourceFile);

    const rest = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (key !== 'schema') rest[key] = value;
    }
    items.push(rest);
  }

  items.sort((a, b) => compareCodePoints(a.id, b.id));

  const document = {
    schema: spec.schema,
    items,
  };

  return {
    spec,
    schema: spec.schema,
    items,
    json: `${JSON.stringify(document, null, 2)}\n`,
  };
}

/** Builds all merged built-in catalog payloads from `catalogRoot` (defaults to `<cwd>/src/catalog`). */
export function buildMergedCatalogs(catalogRoot, displayRoot = 'src/catalog') {
  return BUILTIN_CATALOG_SPECS.map((spec) =>
    mergeCatalogDirectory(spec, join(catalogRoot, spec.sourceDir), posix.join(displayRoot, spec.sourceDir)),
  );
}

function resolveCatalogRequestPath(url, base) {
  if (typeof url !== 'string') return null;
  const pathname = url.split(/[?#]/, 1)[0];
  let normalized = pathname;
  if (typeof base === 'string' && base.startsWith('/') && base.length > 1) {
    const prefix = base.endsWith('/') ? base : `${base}/`;
    if (normalized.startsWith(prefix)) {
      normalized = normalized.slice(prefix.length);
    }
  }
  normalized = normalized.replace(/^\/+/, '');
  return SPEC_BY_OUTPUT_PATH.get(normalized) ?? null;
}

/** Vite plugin that merges `src/catalog/{optics,cables,racks}/*.json` in dev and emits `dist/catalog/*.json` on build. */
export function builtinCatalogPlugin(options = {}) {
  let rootDir = resolve(options.rootDir ?? '.');
  let base = './';
  const catalogRel = options.catalogRel ?? 'src/catalog';

  function catalogRoot() {
    return resolve(rootDir, catalogRel);
  }

  return {
    name: 'dc-lab-builtin-catalog',
    configResolved(config) {
      rootDir = config.root;
      base = config.base;
    },
    configureServer(server) {
      const root = catalogRoot();

      server.middlewares.use((req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          next();
          return;
        }
        const spec = resolveCatalogRequestPath(req.url, base);
        if (!spec) {
          next();
          return;
        }
        try {
          const merged = mergeCatalogDirectory(
            spec,
            join(root, spec.sourceDir),
            posix.join(catalogRel, spec.sourceDir),
          );
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.setHeader('Cache-Control', 'no-cache');
          res.end(req.method === 'HEAD' ? undefined : merged.json);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const stack = err instanceof Error && err.stack ? err.stack : '';
          server.config.logger.error(`[builtin-catalog] ${message}`);
          server.ws.send({
            type: 'error',
            err: {
              message,
              stack,
            },
          });
          res.statusCode = 500;
          res.setHeader('Content-Type', 'text/plain; charset=utf-8');
          res.setHeader('Cache-Control', 'no-cache');
          res.end(req.method === 'HEAD' ? undefined : message);
        }
      });

      const normalizedRoot = `${resolve(root)}${resolve(root).endsWith(sep) ? '' : sep}`;
      server.watcher.on('all', (_event, changedPath) => {
        if (
          typeof changedPath === 'string' &&
          changedPath.endsWith('.json') &&
          resolve(changedPath).startsWith(normalizedRoot)
        ) {
          server.ws.send({ type: 'full-reload' });
        }
      });
    },
    generateBundle() {
      const catalogs = buildMergedCatalogs(catalogRoot(), catalogRel);
      for (const catalog of catalogs) {
        this.emitFile({
          type: 'asset',
          fileName: catalog.spec.outputPath,
          source: catalog.json,
        });
      }
    },
  };
}
