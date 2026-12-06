import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from '../../app/app';
import { CatalogErrorBanner } from '../../app/catalog-error-banner';
import {
  BUILTIN_CATALOG,
  BUILTIN_CATALOG_SPECS,
  getBuiltinCatalogErrors,
  setBuiltinCatalog,
  setBuiltinCatalogErrors,
} from '../../catalog';
import { loadBuiltinCatalog, parseBuiltinCatalogJson, type CatalogFetch } from '../../catalog/loader';
import { CABLE_SCHEMA, OPTIC_SCHEMA } from '../optics/types';
import { RACK_SCHEMA } from '../rack/types';

interface MergedCatalogOutput {
  spec: { key: string; sourceDir: string; outputPath: string; schema: string };
  schema: string;
  items: { id: string; [key: string]: unknown }[];
  json: string;
}

interface BuiltinCatalogPluginModule {
  buildMergedCatalogs(catalogRoot: string, displayRoot?: string): MergedCatalogOutput[];
  builtinCatalogPlugin(options?: { rootDir?: string; catalogRel?: string }): {
    name: string;
    configResolved(config: { root: string; base: string }): void;
    configureServer(server: {
      config: { logger: { error(msg: string): void } };
      ws: { send(payload: unknown): void };
      watcher: { on(event: string, cb: (...args: unknown[]) => void): void };
      middlewares: {
        use(
          fn: (
            req: { method?: string; url?: string },
            res: {
              statusCode: number;
              setHeader(k: string, v: string): void;
              end(body?: string): void;
            },
            next: () => void,
          ) => void,
        ): void;
      };
    }): void;
    generateBundle(this: {
      emitFile(asset: { type: 'asset'; fileName: string; source: string }): void;
    }): void;
  };
}

interface FsPromises {
  mkdtemp(prefix: string): Promise<string>;
  mkdir(path: string, opts?: { recursive?: boolean }): Promise<void>;
  rm(path: string, opts?: { recursive?: boolean; force?: boolean }): Promise<void>;
  writeFile(path: string, data: string, encoding: 'utf8'): Promise<void>;
}

interface OsMod {
  tmpdir(): string;
}

interface PathMod {
  join(...parts: string[]): string;
}

interface UrlMod {
  fileURLToPath(url: URL): string;
}

async function loadPluginModule(): Promise<BuiltinCatalogPluginModule> {
  const url = new URL('../../../scripts/builtin-catalog.mjs', import.meta.url).href;
  return (await import(/* @vite-ignore */ url)) as BuiltinCatalogPluginModule;
}

async function loadNodeHelpers() {
  const [fsMod, osMod, pathMod, urlMod] = (await Promise.all([
    import(/* @vite-ignore */ `${'node:'}fs/promises`),
    import(/* @vite-ignore */ `${'node:'}os`),
    import(/* @vite-ignore */ `${'node:'}path`),
    import(/* @vite-ignore */ `${'node:'}url`),
  ])) as [FsPromises, OsMod, PathMod, UrlMod];
  const repoRoot = urlMod.fileURLToPath(new URL('../../..', import.meta.url));
  const catalogRoot = urlMod.fileURLToPath(new URL('../../catalog', import.meta.url));
  return { fsMod, osMod, pathMod, repoRoot, catalogRoot };
}

function makeResponse(
  body: string,
  init: { status?: number; statusText?: string; contentType?: string } = {},
): Response {
  const status = init.status ?? 200;
  const statusText = init.statusText ?? (status === 200 ? 'OK' : 'Error');
  const headers = new Headers();
  if (init.contentType) headers.set('content-type', init.contentType);
  return new Response(body, { status, statusText, headers });
}

const initialCatalogSnapshot = {
  optics: [...BUILTIN_CATALOG.optics],
  cableMedia: [...BUILTIN_CATALOG.cableMedia],
  racks: [...BUILTIN_CATALOG.racks],
};

afterEach(() => {
  setBuiltinCatalog(initialCatalogSnapshot);
  setBuiltinCatalogErrors([]);
});

describe('Built-in catalog merge plugin', () => {
  it('merges src/catalog/*/*.json into canonical { schema, items } files sorted by id with counts 82 / 37 / 12', async () => {
    const [{ buildMergedCatalogs, builtinCatalogPlugin }, { catalogRoot, repoRoot }] = await Promise.all([
      loadPluginModule(),
      loadNodeHelpers(),
    ]);

    const merged = buildMergedCatalogs(catalogRoot);
    expect(merged.map((m) => m.spec.outputPath)).toEqual([
      'catalog/optics.json',
      'catalog/cables.json',
      'catalog/rack_frames.json',
    ]);

    const expected: Record<string, { schema: string; count: number }> = {
      'catalog/optics.json': { schema: OPTIC_SCHEMA, count: 82 },
      'catalog/cables.json': { schema: CABLE_SCHEMA, count: 37 },
      'catalog/rack_frames.json': { schema: RACK_SCHEMA, count: 12 },
    };

    for (const entry of merged) {
      const parsed = JSON.parse(entry.json) as { schema: string; items: { id: string; schema?: string }[] };
      const spec = expected[entry.spec.outputPath]!;
      expect(parsed.schema).toBe(spec.schema);
      expect(parsed.items).toHaveLength(spec.count);
      const ids = parsed.items.map((item) => item.id);
      const sortedIds = [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      expect(ids).toEqual(sortedIds);
      expect(parsed.items.every((item) => item.schema === undefined)).toBe(true);
    }

    const emitted: { fileName: string; source: string }[] = [];
    const plugin = builtinCatalogPlugin();
    plugin.configResolved({ root: repoRoot, base: './' });
    plugin.generateBundle.call({
      emitFile(asset) {
        emitted.push({ fileName: asset.fileName, source: asset.source });
      },
    });
    expect(emitted.map((e) => e.fileName)).toEqual([
      'catalog/optics.json',
      'catalog/cables.json',
      'catalog/rack_frames.json',
    ]);
  });

  it('fails with the offending source file name on duplicate id, unparsable JSON, missing id, or wrong schema', async () => {
    const [{ buildMergedCatalogs }, { fsMod, osMod, pathMod }] = await Promise.all([
      loadPluginModule(),
      loadNodeHelpers(),
    ]);

    async function withTempCatalog(
      files: Partial<Record<'optics' | 'cables' | 'racks', Record<string, string>>>,
      run: (root: string) => void,
    ) {
      const tmp = await fsMod.mkdtemp(pathMod.join(osMod.tmpdir(), 'dc-lab-catalog-merge-'));
      try {
        for (const dir of ['optics', 'cables', 'racks'] as const) {
          const dirPath = pathMod.join(tmp, dir);
          await fsMod.mkdir(dirPath, { recursive: true });
          for (const [name, content] of Object.entries(files[dir] ?? {})) {
            await fsMod.writeFile(pathMod.join(dirPath, name), content, 'utf8');
          }
        }
        run(tmp);
      } finally {
        await fsMod.rm(tmp, { recursive: true, force: true });
      }
    }

    await withTempCatalog(
      {
        optics: {
          'a.json': JSON.stringify({ schema: OPTIC_SCHEMA, id: 'dup-optic', name: 'Optic A' }),
          'b.json': JSON.stringify({ schema: OPTIC_SCHEMA, id: 'dup-optic', name: 'Optic B' }),
        },
      },
      (root) => {
        expect(() => buildMergedCatalogs(root)).toThrow(/src\/catalog\/optics\/b\.json/);
        expect(() => buildMergedCatalogs(root)).toThrow(/src\/catalog\/optics\/a\.json/);
        expect(() => buildMergedCatalogs(root)).toThrow(/dup-optic/);
      },
    );

    await withTempCatalog(
      {
        cables: {
          'broken.json': '{ not valid json',
        },
      },
      (root) => {
        expect(() => buildMergedCatalogs(root)).toThrow(/src\/catalog\/cables\/broken\.json/);
      },
    );

    await withTempCatalog(
      {
        racks: {
          'no-id.json': JSON.stringify({ schema: RACK_SCHEMA, name: 'Nameless Rack' }),
        },
      },
      (root) => {
        expect(() => buildMergedCatalogs(root)).toThrow(/src\/catalog\/racks\/no-id\.json/);
        expect(() => buildMergedCatalogs(root)).toThrow(/"id"/);
      },
    );

    await withTempCatalog(
      {
        optics: {
          'wrong-schema.json': JSON.stringify({ schema: CABLE_SCHEMA, id: 'c1', name: 'Wrong' }),
        },
      },
      (root) => {
        expect(() => buildMergedCatalogs(root)).toThrow(/src\/catalog\/optics\/wrong-schema\.json/);
      },
    );
  });

  it('serves merged catalog JSON in dev middleware and returns 500 naming the bad file on error', async () => {
    const [{ builtinCatalogPlugin }, { fsMod, osMod, pathMod }] = await Promise.all([
      loadPluginModule(),
      loadNodeHelpers(),
    ]);
    const tmp = await fsMod.mkdtemp(pathMod.join(osMod.tmpdir(), 'dc-lab-catalog-dev-'));
    try {
      for (const dir of ['optics', 'cables', 'racks']) {
        await fsMod.mkdir(pathMod.join(tmp, 'src', 'catalog', dir), { recursive: true });
      }
      await fsMod.writeFile(
        pathMod.join(tmp, 'src', 'catalog', 'cables', 'c1.json'),
        JSON.stringify({ schema: CABLE_SCHEMA, id: 'c1', name: 'Cable 1' }),
        'utf8',
      );
      await fsMod.writeFile(
        pathMod.join(tmp, 'src', 'catalog', 'optics', 'bad.json'),
        '{ broken',
        'utf8',
      );

      let middleware:
        | ((
            req: { method?: string; url?: string },
            res: { statusCode: number; setHeader(k: string, v: string): void; end(body?: string): void },
            next: () => void,
          ) => void)
        | undefined;
      const loggedErrors: string[] = [];
      const wsEvents: unknown[] = [];

      const plugin = builtinCatalogPlugin();
      plugin.configResolved({ root: tmp, base: '/dc-lab/' });
      plugin.configureServer({
        config: { logger: { error: (m) => loggedErrors.push(m) } },
        ws: { send: (payload) => wsEvents.push(payload) },
        watcher: { on: () => {} },
        middlewares: { use: (fn) => { middleware = fn; } },
      });

      expect(middleware).toBeDefined();

      const okHeaders: Record<string, string> = {};
      let okStatus = 0;
      let okBody = '';
      let okNextCalled = false;
      middleware!(
        { method: 'GET', url: '/dc-lab/catalog/cables.json?t=1' },
        {
          get statusCode() { return okStatus; },
          set statusCode(v: number) { okStatus = v; },
          setHeader(k, v) { okHeaders[k.toLowerCase()] = v; },
          end(body) { okBody = body ?? ''; },
        },
        () => { okNextCalled = true; },
      );
      expect(okNextCalled).toBe(false);
      expect(okStatus).toBe(200);
      expect(okHeaders['content-type']).toContain('application/json');
      expect(okHeaders['cache-control']).toBe('no-cache');
      expect(JSON.parse(okBody)).toEqual({
        schema: CABLE_SCHEMA,
        items: [{ id: 'c1', name: 'Cable 1' }],
      });

      const errHeaders: Record<string, string> = {};
      let errStatus = 0;
      let errBody = '';
      middleware!(
        { method: 'GET', url: '/catalog/optics.json' },
        {
          get statusCode() { return errStatus; },
          set statusCode(v: number) { errStatus = v; },
          setHeader(k, v) { errHeaders[k.toLowerCase()] = v; },
          end(body) { errBody = body ?? ''; },
        },
        () => {},
      );
      expect(errStatus).toBe(500);
      expect(errHeaders['content-type']).toContain('text/plain');
      expect(errBody).toContain('src/catalog/optics/bad.json');
      expect(loggedErrors.some((m) => m.includes('src/catalog/optics/bad.json'))).toBe(true);
      expect(wsEvents.length).toBeGreaterThan(0);
    } finally {
      await fsMod.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe('Runtime built-in catalog loader and Vitest setup', () => {
  it('initializes BUILTIN_CATALOG from per-item source files in Vitest setup', () => {
    expect(BUILTIN_CATALOG.devices).toEqual([]);
    expect(BUILTIN_CATALOG.optics).toHaveLength(82);
    expect(BUILTIN_CATALOG.cableMedia).toHaveLength(37);
    expect(BUILTIN_CATALOG.racks).toHaveLength(12);
    expect(getBuiltinCatalogErrors()).toEqual([]);
  });

  it('fetches all three merged files in parallel with cache: no-cache and populates BUILTIN_CATALOG', async () => {
    const sampleOptic = initialCatalogSnapshot.optics[0]!;
    const sampleCable = initialCatalogSnapshot.cableMedia[0]!;
    const sampleRack = initialCatalogSnapshot.racks[0]!;

    const calls: { url: string; cache: RequestCache | undefined }[] = [];
    const fetchMock: CatalogFetch = async (input, init) => {
      calls.push({ url: input, cache: init?.cache });
      if (input === './catalog/optics.json') {
        const { schema: _s, ...rest } = sampleOptic;
        void _s;
        return makeResponse(JSON.stringify({ schema: OPTIC_SCHEMA, items: [rest] }));
      }
      if (input === './catalog/cables.json') {
        const { schema: _s, ...rest } = sampleCable;
        void _s;
        return makeResponse(JSON.stringify({ schema: CABLE_SCHEMA, items: [rest] }));
      }
      if (input === './catalog/rack_frames.json') {
        const { schema: _s, ...rest } = sampleRack;
        void _s;
        return makeResponse(JSON.stringify({ schema: RACK_SCHEMA, items: [rest] }));
      }
      return makeResponse('Not Found', { status: 404, statusText: 'Not Found' });
    };

    const result = await loadBuiltinCatalog(fetchMock);
    expect(calls).toEqual([
      { url: './catalog/optics.json', cache: 'no-cache' },
      { url: './catalog/cables.json', cache: 'no-cache' },
      { url: './catalog/rack_frames.json', cache: 'no-cache' },
    ]);
    expect(result.errors).toEqual([]);
    expect(BUILTIN_CATALOG.devices).toEqual([]);
    expect(BUILTIN_CATALOG.optics.map((o) => o.id)).toEqual([sampleOptic.id]);
    expect(BUILTIN_CATALOG.optics[0]?.schema).toBe(OPTIC_SCHEMA);
    expect(BUILTIN_CATALOG.cableMedia.map((c) => c.id)).toEqual([sampleCable.id]);
    expect(BUILTIN_CATALOG.cableMedia[0]?.schema).toBe(CABLE_SCHEMA);
    expect(BUILTIN_CATALOG.racks.map((r) => r.id)).toEqual([sampleRack.id]);
    expect(BUILTIN_CATALOG.racks[0]?.schema).toBe(RACK_SCHEMA);
  });

  it('keeps working when a file is missing or invalid: empties that kind and reports file + reason', async () => {
    const sampleRack = initialCatalogSnapshot.racks[0]!;

    const fetchMock: CatalogFetch = async (input) => {
      if (input === './catalog/optics.json') {
        return makeResponse('<html>404</html>', { status: 404, statusText: 'Not Found', contentType: 'text/html' });
      }
      if (input === './catalog/cables.json') {
        return makeResponse('{ bad json', { status: 200, contentType: 'application/json' });
      }
      return makeResponse(JSON.stringify({ schema: RACK_SCHEMA, items: [sampleRack] }));
    };

    const result = await loadBuiltinCatalog(fetchMock);
    expect(BUILTIN_CATALOG.optics).toEqual([]);
    expect(BUILTIN_CATALOG.cableMedia).toEqual([]);
    expect(BUILTIN_CATALOG.racks.map((r) => r.id)).toEqual([sampleRack.id]);
    expect(result.errors).toHaveLength(2);
    expect(result.errors[0]).toMatchObject({
      kind: 'optics',
      file: 'catalog/optics.json',
    });
    expect(result.errors[0]!.reason).toContain('404');
    expect(result.errors[1]).toMatchObject({
      kind: 'cableMedia',
      file: 'catalog/cables.json',
    });
    expect(result.errors[1]!.reason).toContain('Invalid JSON');

    const appHtml = renderToStaticMarkup(<App catalogErrors={result.errors} />);
    expect(appHtml).toContain('role="alert"');
    expect(appHtml).toContain('catalog/optics.json');
    expect(appHtml).toContain('404');
    expect(appHtml).toContain('catalog/cables.json');
    expect(appHtml).toContain('Invalid JSON');

    expect(renderToStaticMarkup(<CatalogErrorBanner errors={[]} />)).toBe('');
  });

  it('rejects malformed catalog payloads at the boundary and surfaces dev server 500 text details', async () => {
    const spec = BUILTIN_CATALOG_SPECS[0]!;
    expect(parseBuiltinCatalogJson('[]', spec)).toMatchObject({ ok: false });
    expect(parseBuiltinCatalogJson(JSON.stringify({ schema: CABLE_SCHEMA, items: [] }), spec)).toMatchObject({
      ok: false,
    });
    expect(parseBuiltinCatalogJson(JSON.stringify({ schema: OPTIC_SCHEMA, items: 'nope' }), spec)).toMatchObject({
      ok: false,
    });
    expect(
      parseBuiltinCatalogJson(JSON.stringify({ schema: OPTIC_SCHEMA, items: [{ name: 'No ID' }] }), spec),
    ).toMatchObject({ ok: false });
    expect(
      parseBuiltinCatalogJson(
        JSON.stringify({
          schema: OPTIC_SCHEMA,
          items: [
            { id: 'x', name: 'One' },
            { id: 'x', name: 'Two' },
          ],
        }),
        spec,
      ),
    ).toMatchObject({ ok: false });

    const dev500Fetch: CatalogFetch = async (input) => {
      if (input === './catalog/optics.json') {
        return makeResponse('Invalid JSON in src/catalog/optics/bad.json: unexpected token', {
          status: 500,
          statusText: 'Internal Server Error',
          contentType: 'text/plain; charset=utf-8',
        });
      }
      if (input === './catalog/cables.json') {
        return makeResponse(JSON.stringify({ schema: CABLE_SCHEMA, items: [] }));
      }
      return makeResponse(JSON.stringify({ schema: RACK_SCHEMA, items: [] }));
    };

    const res = await loadBuiltinCatalog(dev500Fetch);
    expect(res.errors).toEqual([
      {
        kind: 'optics',
        file: 'catalog/optics.json',
        reason: 'HTTP 500 Internal Server Error: Invalid JSON in src/catalog/optics/bad.json: unexpected token',
      },
    ]);
  });
});
