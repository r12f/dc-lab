import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { STREAM_BLOB_REVOKE_DELAY_MS, saveCsvStream } from '../../io/download';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { estimateTopoBom } from '../topo/bom';
import * as connMod from '../topo/connections';
import {
  CONNECTION_CSV_HEADERS,
  connectionsToCsv,
  connectionsToCsvChunks,
  expandTopoConnections,
  streamTopoConnectionsCsv,
} from '../topo/connections';
import { topoHardware } from '../topo/hardware';
import { parseVirtual } from '../topo/virtual';
import {
  TopoBomActions,
  TopoBomPane,
  connectionsExportDisabledReason,
} from '../../features/topo/topo-bom';

const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());

const RAIL_SCALE_3_6M_YAML = `schema: dc-lab/topology@1
name: rail-scale
dc:
  id: dc1
device_set_groups:
  t0:
    role: tor
    count: 60000
    id_format: "{dc.id}-su{su:4}-t0-{set.device.index:3}"
    partitions:
      - { key: su, count: 1000 }
    device_type: switch-64x800g-osfp
    ports:
      up: { ports: "osfp{1-60}", optic: osfp-800g-dr8-ihs }
  t1:
    role: leaf
    count: 60000
    id_format: "{dc.id}-su{su:4}-t1-{set.device.index:3}"
    partitions:
      - { key: su, count: 1000 }
    device_type: switch-64x800g-osfp
    ports:
      down: { ports: "osfp{1-60}", optic: osfp-800g-dr8-ihs }
topo:
  - name: t0-t1
    from: { group: t0, key: "\${su}", ports: up }
    to: { group: t1, key: "\${su}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo16-smf
`;

function findButtonByText(
  node: unknown,
  label: string,
): { disabled?: boolean; title?: string; onClick?: () => void } | undefined {
  if (!node || typeof node !== 'object') return undefined;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findButtonByText(child, label);
      if (found) return found;
    }
    return undefined;
  }
  const el = node as { type?: unknown; props?: Record<string, unknown> };
  if (typeof el.type === 'function') {
    return findButtonByText((el.type as (p: Record<string, unknown>) => unknown)(el.props ?? {}), label);
  }
  if (el.type === 'button' && el.props?.children === label) {
    return el.props as { disabled?: boolean; title?: string; onClick?: () => void };
  }
  return findButtonByText(el.props?.children, label);
}

describe('Topo Builder Export Connections CSV streaming save & UI behavior', () => {
  it('keeps Export Connections CSV enabled with no link cap on 3.6M-link topologies and renders TopoBomPane without eager expansion', () => {
    const expandSpy = vi.spyOn(connMod, 'expandTopoConnections');
    const streamSpy = vi.spyOn(connMod, 'streamTopoConnectionsCsv');
    try {
      const t0 = performance.now();
      const v = parseVirtual(RAIL_SCALE_3_6M_YAML);
      const hw = topoHardware(lib, v);
      const bom = estimateTopoBom(lib, v, {}, hw);

      expect(v.problems).toEqual([]);
      expect(bom.links).toBe(3_600_000);
      expect(connectionsExportDisabledReason(0)).toBe('Define at least one link in topo to export connections.');
      expect(connectionsExportDisabledReason(bom.links)).toBeUndefined();

      const html = renderToStaticMarkup(
        <TopoBomPane
          lib={lib}
          topo={v}
          hardware={hw}
          source={RAIL_SCALE_3_6M_YAML}
          settings={{}}
          filename="rail-scale"
          onChange={() => {}}
        />,
      );
      const renderMs = performance.now() - t0;
      expect(renderMs).toBeLessThan(200);

      expect(expandSpy).not.toHaveBeenCalled();
      expect(streamSpy).not.toHaveBeenCalled();
      expect(html).toMatch(/<button[^>]*>Export BOM CSV<\/button>/);
      expect(html).toMatch(/<button[^>]*>Export Connections CSV<\/button>/);
      expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>Export Connections CSV<\/button>/);
      expect(html).not.toContain('links max');

      // Synchronous duplicate-click lock (`isExportLocked`) prevents re-entrant clicks before React commits state:
      let locked = false;
      let startedCount = 0;
      const lockedDownloads: string[] = [];
      const actionsTree = TopoBomActions({
        lib,
        topo: parseVirtual('schema: dc-lab/topology@1\nname: tiny\ndevice_set_groups:\n  a: { role: tor, count: 1, ports: { p: e1 } }\n  b: { role: leaf, count: 1, ports: { p: e1 } }\ntopo:\n  - { name: l1, from: { group: a, ports: p }, to: { group: b, ports: p }, pattern: { type: mesh, per_pair: 1 } }\n'),
        bom: { lines: [], cableBom: [], links: 1 },
        filename: 'tiny',
        isExportLocked: () => locked,
        download: (fn) => {
          startedCount += 1;
          locked = true;
          lockedDownloads.push(fn);
        },
      });
      const btn = findButtonByText(actionsTree, 'Export Connections CSV')!;
      expect(btn.disabled).toBe(false);
      btn.onClick!();
      btn.onClick!();
      expect(startedCount).toBe(1);
      expect(lockedDownloads).toEqual(['tiny-connections.csv']);
    } finally {
      expandSpy.mockRestore();
      streamSpy.mockRestore();
    }
  });

  it('streams >= 100k links via showSaveFilePicker + createWritable when supported, handles AbortError cleanly, and falls back to 60s Blob download', async () => {
    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;

    try {
      // 1. File System Access API path (`totalLinks >= 100_000` and `supportsFsAccess()`):
      const writtenByteSizes: number[] = [];
      let closed = false;
      let pickerSuggestedName = '';
      g.window = {
        showOpenFilePicker: async () => [],
        showSaveFilePicker: async (opts: { suggestedName?: string }) => {
          pickerSuggestedName = opts.suggestedName ?? '';
          return {
            createWritable: async () => ({
              write: async (chunk: Uint8Array) => {
                writtenByteSizes.push(chunk.byteLength);
              },
              close: async () => {
                closed = true;
              },
            }),
          };
        },
      };

      const progressReports: [number, number][] = [];
      await saveCsvStream(
        'cluster-connections.csv',
        100_000,
        function* () {
          yield { chunk: new Uint8Array([65, 66, 10]), writtenRows: 50_000, totalRows: 100_000 };
          yield { chunk: new Uint8Array([67, 68]), writtenRows: 100_000, totalRows: 100_000 };
        },
        (w, t) => progressReports.push([w, t]),
      );

      expect(pickerSuggestedName).toBe('cluster-connections.csv');
      expect(writtenByteSizes).toEqual([3, 2]);
      expect(closed).toBe(true);
      expect(progressReports).toEqual([
        [50_000, 100_000],
        [100_000, 100_000],
      ]);

      // 2. User cancels `showSaveFilePicker` (`AbortError`) -> clean no-op without throwing:
      let streamStartedOnAbort = false;
      g.window = {
        showOpenFilePicker: async () => [],
        showSaveFilePicker: async () => {
          const err = new Error('The user aborted a request.');
          err.name = 'AbortError';
          throw err;
        },
      };
      await expect(
        saveCsvStream('cancelled.csv', 250_000, function* () {
          streamStartedOnAbort = true;
          yield { chunk: new Uint8Array([1]), writtenRows: 1, totalRows: 1 };
        }),
      ).resolves.toBeUndefined();
      expect(streamStartedOnAbort).toBe(false);

      // 3. `< 100,000` links (or non-FS-Access browser) -> collects Uint8Array[] into Blob via `downloadChunks` with 60_000ms revoke delay:
      delete g.window;
      const boundaryYaml = `schema: dc-lab/topology@1
name: pod-40k
dc:
  id: dc1
device_set_groups:
  t0:
    role: tor
    count: 2000
    id_format: "{dc.id}-su{su:3}-t0-{set.device.index:2}"
    partitions:
      - { key: su, count: 100 }
    device_type: switch-64x800g-osfp
    ports:
      up: { ports: "osfp{1-20}", optic: osfp-800g-dr8-ihs }
  t1:
    role: leaf
    count: 2000
    id_format: "{dc.id}-su{su:3}-t1-{set.device.index:2}"
    partitions:
      - { key: su, count: 100 }
    device_type: switch-64x800g-osfp
    ports:
      down: { ports: "osfp{1-20}", optic: osfp-800g-dr8-ihs }
topo:
  - name: t0-t1
    from: { group: t0, key: "\${su}", ports: up }
    to: { group: t1, key: "\${su}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo16-smf
`;
      const v = parseVirtual(boundaryYaml);
      const hw = topoHardware(lib, v);
      const bom = estimateTopoBom(lib, v, {}, hw);
      expect(bom.links).toBe(40_000);

      let clickedHref = '';
      let clickedDownload = '';
      let createdBlob: Blob | undefined;
      let revokedUrl = '';
      let capturedRevokeDelay = 0;

      const origCreateObjectURL = URL.createObjectURL;
      const origRevokeObjectURL = URL.revokeObjectURL;
      const origSetTimeout = globalThis.setTimeout;

      URL.createObjectURL = ((blob: Blob) => {
        createdBlob = blob;
        return 'blob:test-pod-40k';
      }) as typeof URL.createObjectURL;
      URL.revokeObjectURL = ((url: string) => {
        revokedUrl = url;
      }) as typeof URL.revokeObjectURL;
      g.document = {
        createElement: (tag: string) => {
          expect(tag).toBe('a');
          return {
            href: '',
            download: '',
            click() {
              clickedHref = this.href;
              clickedDownload = this.download;
            },
          };
        },
      };
      globalThis.setTimeout = ((fn: () => void, ms?: number) => {
        if (ms === STREAM_BLOB_REVOKE_DELAY_MS) {
          capturedRevokeDelay = ms;
          fn();
          return 0 as unknown as ReturnType<typeof setTimeout>;
        }
        return origSetTimeout(fn, ms);
      }) as typeof setTimeout;

      try {
        await saveCsvStream('pod-40k-connections.csv', bom.links, () =>
          streamTopoConnectionsCsv(lib, v, {
            hardware: hw,
            cablePnByLink: new Map([[0, 'Generic MPO-16F to MPO-16F SMF patch (16F, Type B)']]),
            targetChunkBytes: 2 * 1024 * 1024,
          }),
        );
        expect(clickedHref).toBe('blob:test-pod-40k');
        expect(clickedDownload).toBe('pod-40k-connections.csv');
        expect(capturedRevokeDelay).toBe(STREAM_BLOB_REVOKE_DELAY_MS);
        expect(revokedUrl).toBe('blob:test-pod-40k');
        expect(createdBlob).toBeDefined();
        expect(createdBlob!.type).toBe('text/csv;charset=utf-8');

        const blobText = await createdBlob!.text();
        const lines = blobText.split('\n');
        expect(lines).toHaveLength(40_001);
        expect(lines[0]).toBe(`${CONNECTION_CSV_HEADERS.join(',')},Cable PN`);
        expect(lines[1]).toContain('1,t0-t1,dc1-su001-t0-01,t0,tor,up,osfp1,osfp/1,1x800G,800G OSFP DR8');
        expect(lines[40_000]).toContain('40000,t0-t1,dc1-su100-t0-20,t0,tor,up,osfp20,osfp/20,1x800G,800G OSFP DR8');
      } finally {
        URL.createObjectURL = origCreateObjectURL;
        URL.revokeObjectURL = origRevokeObjectURL;
        globalThis.setTimeout = origSetTimeout;
        delete g.document;
      }
    } finally {
      if (prevWindow === undefined) delete g.window;
      else g.window = prevWindow;
    }
  });

  it('preserves byte-for-byte parity between connectionsToCsvChunks and connectionsToCsv and guards single-string overflow cleanly', () => {
    const sample = parseVirtual(`schema: dc-lab/topology@1
name: mini
device_set_groups:
  a: { role: tor, count: 2, device_type: switch-64x800g-osfp, ports: { p: { ports: "osfp{1-3}", optic: osfp-800g-dr8-ihs } } }
  b: { role: leaf, count: 2, device_type: switch-64x800g-osfp, ports: { p: { ports: "osfp{1-3}", optic: osfp-800g-dr8-ihs } } }
topo:
  - { name: "tier, \\"a\\"", from: { group: a, ports: p }, to: { group: b, ports: p }, pattern: { type: one-to-one, per_pair: 3 }, cable: mpo16-smf }
`);
    const rows = expandTopoConnections(lib, sample);
    expect(rows.length).toBe(12);
    const pnMap = new Map([[0, 'Acme "MPO16",\n5M']]);
    const chunks = connectionsToCsvChunks(rows, pnMap, 2);
    expect(chunks.length).toBe(7);
    expect(chunks.join('')).toBe(connectionsToCsv(rows, pnMap));

    expect(() => connectionsToCsv(rows, pnMap, 100)).toThrow(RangeError);
    expect(() => connectionsToCsv(rows, pnMap, 100)).toThrow(/streamTopoConnectionsCsv/);
  });
});
