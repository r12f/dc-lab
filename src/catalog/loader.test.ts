import { afterEach, describe, expect, it } from 'vitest';
import { CABLE_SCHEMA, OPTIC_SCHEMA } from '../domain/optics/types';
import { RACK_SCHEMA } from '../domain/rack/types';
import { BUILTIN_CATALOG, BUILTIN_CATALOG_SPECS, setBuiltinCatalog, setBuiltinCatalogErrors } from './index';
import { loadBuiltinCatalog, parseBuiltinCatalogJson, type CatalogFetch } from './loader';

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

describe('runtime built-in catalog loader', () => {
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

  it('empties failed catalog kinds and reports file and reason while keeping valid kinds', async () => {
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
    expect(result.errors[0]).toMatchObject({ kind: 'optics', file: 'catalog/optics.json' });
    expect(result.errors[0]!.reason).toContain('404');
    expect(result.errors[1]).toMatchObject({ kind: 'cableMedia', file: 'catalog/cables.json' });
    expect(result.errors[1]!.reason).toContain('Invalid JSON');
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
