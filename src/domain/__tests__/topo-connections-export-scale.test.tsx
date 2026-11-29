import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { BUILTIN_CATALOG } from '../../catalog';
import * as downloadMod from '../../io/download';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { estimateTopoBom } from '../topo/bom';
import * as connMod from '../topo/connections';
import {
  CONNECTION_CSV_HEADERS,
  MAX_EXPORT_CONNECTIONS_LINKS,
  connectionsToCsv,
  connectionsToCsvChunks,
  expandTopoConnections,
} from '../topo/connections';
import { topoHardware } from '../topo/hardware';
import { parseVirtual } from '../topo/virtual';
import {
  TopoBomActions,
  TopoBomPane,
  connectionsExportDisabledReason,
} from '../../features/topo/topo-bom';

const lib = new Library(BUILTIN_CATALOG, emptyProject());

const RAIL_SCALE_3_6M_YAML = `topology: rail-scale
version: 1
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

describe('Topo Builder Export Connections CSV scale & chunked serialization', () => {
  it('disables Export Connections CSV with a clear explanation above MAX_EXPORT_CONNECTIONS_LINKS while keeping Export BOM CSV fast on 3.6M links', () => {
    const expandSpy = vi.spyOn(connMod, 'expandTopoConnections');
    try {
      const t0 = performance.now();
      const v = parseVirtual(RAIL_SCALE_3_6M_YAML);
      const hw = topoHardware(lib, v);
      const bom = estimateTopoBom(lib, v, {}, hw);

      expect(v.problems).toEqual([]);
      expect(bom.links).toBe(3_600_000);
      expect(bom.links).toBeGreaterThan(MAX_EXPORT_CONNECTIONS_LINKS);

      const expectedReason =
        'Per-port Connections CSV is capped at 100,000 links (current topology has 3,600,000); use Export BOM CSV for full-scale totals.';
      expect(connectionsExportDisabledReason(bom.links)).toBe(expectedReason);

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

      // Export BOM CSV remains enabled; Export Connections CSV is disabled with explanation and visible cap badge.
      expect(html).toMatch(/<button[^>]*>Export BOM CSV<\/button>/);
      expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>Export BOM CSV<\/button>/);
      expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Export Connections CSV<\/button>/);
      expect(html).toContain('≤ 100,000 links max');
      expect(html).toContain(expectedReason);

      const downloads: { filename: string; text: string; mime?: string }[] = [];
      const actionsTree = TopoBomActions({
        lib,
        topo: v,
        hardware: hw,
        bom,
        filename: 'rail-scale',
        download: (fn, text, mime) => downloads.push({ filename: fn, text, mime }),
      });

      // Even if a caller invokes onClick programmatically on the disabled button, it returns immediately without expanding 3.6M links.
      const connBtn = findButtonByText(actionsTree, 'Export Connections CSV')!;
      expect(connBtn.disabled).toBe(true);
      expect(connBtn.title).toBe(expectedReason);
      connBtn.onClick!();
      expect(expandSpy).not.toHaveBeenCalled();
      expect(downloads).toEqual([]);

      // Export BOM CSV exports full 3.6M-cable / 7.2M-optic / 120k-switch BOM immediately.
      findButtonByText(actionsTree, 'Export BOM CSV')!.onClick!();
      expect(downloads).toHaveLength(1);
      expect(downloads[0].filename).toBe('rail-scale-bom.csv');
      expect(downloads[0].text).toContain('64x800G OSFP Switch (2PSU),Switch,Generic 64x800G OSFP Switch (2PSU),120000,"t0 60,000 + t1 60,000"');
      expect(downloads[0].text).toContain('800G OSFP DR8 IHS,Optic,Generic 800G OSFP DR8 IHS,7200000');
      expect(downloads[0].text).toContain('"MPO-16F to MPO-16F SMF patch (16F, Type B)",Cable,"Generic MPO-16F to MPO-16F SMF patch (16F, Type B)",3600000,"t0-t1 3,600,000"');
    } finally {
      expandSpy.mockRestore();
    }
  });

  it('exports chunked BlobPart[] up to MAX_EXPORT_CONNECTIONS_LINKS without concatenating a single monolithic V8 string', async () => {
    // Exact boundary check: 100,000 links is enabled, 100,001 links is disabled.
    expect(connectionsExportDisabledReason(MAX_EXPORT_CONNECTIONS_LINKS)).toBeUndefined();
    expect(connectionsExportDisabledReason(MAX_EXPORT_CONNECTIONS_LINKS + 1)).toContain('capped at 100,000 links');

    // 40,000-link multi-SU topology exercises multi-chunk Blob export (`1 + ceil(40,000 / 16,384) = 4` chunks).
    const boundaryYaml = `topology: pod-40k
version: 1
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

    let capturedFilename = '';
    let capturedChunks: readonly BlobPart[] = [];
    let capturedMime = '';
    const chunksSpy = vi.spyOn(downloadMod, 'downloadChunks').mockImplementation((fn, chunks, mime) => {
      capturedFilename = fn;
      capturedChunks = chunks;
      capturedMime = mime ?? '';
    });

    try {
      const actionsTree = TopoBomActions({
        lib,
        topo: v,
        hardware: hw,
        bom,
        filename: 'pod-40k',
      });
      const connBtn = findButtonByText(actionsTree, 'Export Connections CSV')!;
      expect(connBtn.disabled).toBe(false);
      connBtn.onClick!();

      expect(chunksSpy).toHaveBeenCalledTimes(1);
      expect(capturedFilename).toBe('pod-40k-connections.csv');
      expect(capturedMime).toBe('text/csv');
      // Header chunk + 3 batches of <= 16,384 rows.
      expect(capturedChunks.length).toBe(4);
      expect(capturedChunks[0]).toBe(`${CONNECTION_CSV_HEADERS.join(',')},Cable PN`);

      const blobText = await new Blob(capturedChunks as BlobPart[], { type: 'text/csv' }).text();
      const lines = blobText.split('\n');
      expect(lines).toHaveLength(40_001);
      expect(lines[1]).toContain('1,t0-t1,dc1-su001-t0-01,t0,tor,up,osfp1,osfp/1,1x800G,800G OSFP DR8');
      expect(lines[40_000]).toContain('40000,t0-t1,dc1-su100-t0-20,t0,tor,up,osfp20,osfp/20,1x800G,800G OSFP DR8');
    } finally {
      chunksSpy.mockRestore();
    }
  });

  it('preserves byte-for-byte parity between connectionsToCsvChunks and connectionsToCsv and guards single-string overflow cleanly', () => {
    const sample = parseVirtual(`topology: mini
device_set_groups:
  a: { role: tor, count: 2, device_type: switch-64x800g-osfp, ports: { p: { ports: "osfp{1-3}", optic: osfp-800g-dr8-ihs } } }
  b: { role: leaf, count: 2, device_type: switch-64x800g-osfp, ports: { p: { ports: "osfp{1-3}", optic: osfp-800g-dr8-ihs } } }
topo:
  - { name: "tier, \\"a\\"", from: { group: a, ports: p }, to: { group: b, ports: p }, pattern: { type: one-to-one, per_pair: 3 }, cable: mpo16-smf }
`);
    const rows = expandTopoConnections(lib, sample);
    expect(rows.length).toBe(12);
    const pnMap = new Map([[0, 'VendorA "MPO16",\n5M']]);
    const chunks = connectionsToCsvChunks(rows, pnMap, 2);
    expect(chunks.length).toBe(7); // header + 6 chunks of 2 rows each
    expect(chunks.join('')).toBe(connectionsToCsv(rows, pnMap));

    // Exceeding single-string char ceiling throws a clear, descriptive RangeError pointing to connectionsToCsvChunks.
    expect(() => connectionsToCsv(rows, pnMap, 100)).toThrow(RangeError);
    expect(() => connectionsToCsv(rows, pnMap, 100)).toThrow(/connectionsToCsvChunks/);
  });
});
