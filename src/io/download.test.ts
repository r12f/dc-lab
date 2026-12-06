import { describe, expect, it } from 'vitest';
import { estimateTopoBom } from '../domain/topo/bom';
import { CONNECTION_CSV_HEADERS, streamTopoConnectionsCsv } from '../domain/topo/connections';
import { topoHardware } from '../domain/topo/hardware';
import { parseVirtual } from '../domain/topo/virtual';
import { device, library, portGroup } from '../test/builders';
import { formatExportError, saveCsvStream, STREAM_BLOB_REVOKE_DELAY_MS } from './download';

describe('saveCsvStream and export error formatting', () => {
  it('streams >= 100k links via showSaveFilePicker + createWritable, handles AbortError cleanly, and falls back to 60s Blob download', async () => {
    const sw = device({
      id: 'sw-osfp',
      name: '64x800G Switch',
      category: 'switch',
      ports: [
        portGroup({
          id: 'osfp',
          label: 'OSFP',
          formFactor: 'OSFP',
          heatSink: 'IHS',
          count: 64,
          speedGbps: 800,
          lanes: 8,
        }),
      ],
    });
    const lib = library({ devices: [sw] });
    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;

    try {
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
    partitions: [ { key: su, count: 100 } ]
    device_type: sw-osfp
    ports: { up: { ports: "osfp{1-20}", optic: osfp-800g-dr8-ihs } }
  t1:
    role: leaf
    count: 2000
    id_format: "{dc.id}-su{su:3}-t1-{set.device.index:2}"
    partitions: [ { key: su, count: 100 } ]
    device_type: sw-osfp
    ports: { down: { ports: "osfp{1-20}", optic: osfp-800g-dr8-ihs } }
topo:
  - { name: t0-t1, from: { group: t0, key: "\${su}", ports: up }, to: { group: t1, key: "\${su}", ports: down }, pattern: { type: mesh, per_pair: 1 }, cable: mpo16-smf }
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

        const lines = (await createdBlob!.text()).split('\n');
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

      expect(formatExportError(new DOMException('', 'QuotaExceededError'))).toBe('QuotaExceededError');
    } finally {
      if (prevWindow === undefined) delete g.window;
      else g.window = prevWindow;
    }
  });
});
