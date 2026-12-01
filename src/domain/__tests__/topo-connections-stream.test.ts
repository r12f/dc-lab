import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { Library } from '../library/library';
import { parseOpenedFile } from '../project/serializer';
import { emptyProject } from '../project/types';
import { estimateTopoBom } from '../topo/bom';
import {
  CONNECTION_CSV_HEADERS,
  connectionsToCsv,
  expandTopoConnections,
  streamTopoConnectionsCsv,
} from '../topo/connections';
import { topoDeviceIdMap } from '../topo/devices';
import { topoHardware } from '../topo/hardware';
import { parseVirtual } from '../topo/virtual';

import RAIL_EXAMPLE_RAW from '../../../examples/rail-32plane-512su-8x100g.dclab.json?raw';

interface NodeProcessLike {
  memoryUsage(): { heapUsed: number };
}

function getHeapUsedBytes(): number {
  const proc = (globalThis as unknown as { process?: NodeProcessLike }).process;
  return proc ? proc.memoryUsage().heapUsed : 0;
}

function decodeStreamToString(chunks: Iterable<{ chunk: Uint8Array }>): string {
  const decoder = new TextDecoder();
  const parts: string[] = [];
  for (const { chunk } of chunks) {
    parts.push(decoder.decode(chunk, { stream: true }));
  }
  const tail = decoder.decode();
  if (tail) parts.push(tail);
  return parts.join('');
}

function makeRichTestLib(): Library {
  return new Library(
    BUILTIN_CATALOG_FOR_TESTS,
    emptyProject(),
    [],
    {},
    {
      'switch-64x800g-osfp': {
        defaultProfileId: 'default',
        breakoutProfiles: [
          ...BUILTIN_CATALOG_FOR_TESTS.devices.find((d) => d.id === 'switch-64x800g-osfp')!.breakoutProfiles,
          { id: 'all-8x100g', name: 'All 8x100G, 2xDR4+', groupDefaults: { osfp: { mode: '8x100G', reach: '2xDR4+' } }, overrides: {} },
        ],
      },
      'gpu-tray-1ru-lc-4x400g': {
        defaultProfileId: 'default',
        breakoutProfiles: [
          { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
          { id: 'fe-4x100g', name: 'Frontend 4x100G', groupDefaults: { fe: { mode: '4x100G', reach: 'DR4' } }, overrides: {} },
          { id: 'fe-2x200g', name: 'Frontend 2x200G', groupDefaults: { fe: { mode: '2x200G', reach: 'FR4' } }, overrides: {} },
        ],
      },
    },
  );
}

function assertExactByteParity(
  lib: Library,
  yamlSource: string,
  cablePnByLink?: ReadonlyMap<number, string>,
  targetChunkBytes = 4096,
): string {
  const v = parseVirtual(yamlSource);
  const hw = topoHardware(lib, v);
  const expected = connectionsToCsv(
    expandTopoConnections(lib, v, hw, topoDeviceIdMap(v)),
    cablePnByLink,
  );
  const streamed = decodeStreamToString(
    streamTopoConnectionsCsv(lib, v, {
      hardware: hw,
      cablePnByLink,
      targetChunkBytes,
    }),
  );
  expect(streamed).toBe(expected);
  return streamed;
}

describe('streamTopoConnectionsCsv byte-for-byte parity & 8.39M-link constant-memory streaming', () => {
  const lib = makeRichTestLib();

  it('matches connectionsToCsv(expandTopoConnections(...)) byte-for-byte across 4x4/4x2/2x2 shuffles, 1x4 breakouts, 1x1 MPO patches, perCable < 1 (; -joined), and multi-slice trunk carry-over', () => {
    // 1. 4x4 shuffle, 4x2 shuffle, 2x2 shuffle, 1x4 LC breakout, 1x1 multi-lane MPO patch, and multi-slice trunk carry-over:
    const opticsAndShufflesYaml = `topology: shuffles-and-trunks
version: 1
dc:
  id: dc7
device_set_groups:
  srv400:
    role: server
    count: 12
    device_type: gpu-tray-1ru-lc-4x400g
    id_format: "{dc.id}-pod{pod:2}-s{set.device.index:2}"
    partitions:
      - { key: pod, count: 3 }
    ports:
      p4x4: { ports: "fe1{a-d}", optic: qsfp112-400g-dr4 }
      p2x2: { ports: "fe2{a-d}", optic: qsfp112-400g-dr4 }
  sw800:
    role: tor
    count: 12
    device_type: switch-64x800g-osfp
    id_format: "{dc.id}-pod{pod:2}-pl{plane}-t0-{device.index:2}"
    partitions:
      - { key: pod, count: 3 }
      - { key: plane, count: 4, per: pod }
    ports:
      d4x4: { ports: "osfp1{a-d}", optic: osfp-800g-2xdr4-ihs }
      d2x2: { ports: "osfp1{e-h}", optic: osfp-800g-2xdr4-ihs }
      up_brk: { ports: "osfp2{a-d}", optic: osfp-800g-2xdr4-ihs }
      up_patch: { ports: "osfp{3-5}{a-d}", optic: osfp-800g-2xdr4-ihs }
  leaf100:
    role: leaf
    count: 12
    device_type: switch-48x25g-8x100g
    partitions:
      - { key: pod, count: 3 }
    ports:
      lc100: { ports: "qsfp28{1-4}", optic: qsfp28-100g-fr1 }
  spine800:
    role: spine
    count: 3
    device_type: switch-64x800g-osfp
    partitions:
      - { key: pod, count: 3 }
    ports:
      down_patch: { ports: "osfp{1-12}{a-d}", optic: osfp-800g-2xdr4-ihs }
topo:
  - name: l-4x4
    from: { group: srv400, key: "\${pod}", ports: p4x4 }
    to:   { group: sw800, key: "\${pod}", ports: d4x4 }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo8-4x4-shuffle-smf

  - name: l-4x2
    from: { group: srv400, key: "\${pod}", filters: { "pod.index": "1-2" }, ports: p2x2 }
    to:   { group: sw800, key: "\${pod}", ports: d2x2 }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo8-4x2-shuffle-smf

  - name: l-brk
    from: { group: sw800, key: "\${pod}", ports: up_brk }
    to:   { group: leaf100, key: "\${pod}", ports: lc100 }
    pattern: { type: round-robin, per_pair: 4 }
    cable: mpo12-4xlc-smf-breakout

  - name: "trunk, \\"carry\\""
    from: { group: sw800, key: "\${pod}", filters: { plane: "1-3" }, ports: up_patch }
    to:   { group: spine800, key: "\${pod}", ports: down_patch }
    pattern: { type: mesh, per_pair: 4 }
    cable: trunk-4xmpo12-smf
`;
    const pnMap = new Map<number, string>([
      [0, 'Acme SHF-4X4'],
      [1, 'Acme SHF-4X2'],
      [2, 'Acme BRK-4XLC'],
      [3, 'Acme "TRUNK",\n4XMPO12'],
    ]);
    assertExactByteParity(lib, opticsAndShufflesYaml, pnMap, 512);

    // 2. 2x2 shuffle + `perCable < 1` (`1x800G` over `2xDR4` -> 2 MPO-12 cables per 800G port, `; `-joined Cable IDs):
    const subOneAnd2x2Yaml = `topology: sub-one-and-2x2
version: 1
device_set_groups:
  a800:
    role: tor
    count: 4
    device_type: switch-64x800g-osfp
    partitions:
      - { key: su, count: 2 }
    ports:
      full: { ports: "osfp{1-2}", optic: osfp-800g-2xdr4-ihs }
  b800:
    role: leaf
    count: 4
    device_type: switch-64x800g-osfp
    partitions:
      - { key: su, count: 2 }
    ports:
      full: { ports: "osfp{1-2}", optic: osfp-800g-2xdr4-ihs }
  s2x2:
    role: server
    count: 4
    device_type: gpu-tray-1ru-lc-4x400g
    partitions:
      - { key: su, count: 2 }
    ports:
      nic: { ports: "fe1{a-b}", optic: qsfp112-400g-dr4 }
  t2x2:
    role: tor
    count: 4
    device_type: switch-64x800g-osfp
    partitions:
      - { key: su, count: 2 }
    ports:
      down: { ports: "osfp1{a-b}", optic: osfp-800g-2xdr4-ihs }
topo:
  - name: "dual, \\"mpo\\""
    from: { group: a800, key: "\${su}", ports: full }
    to:   { group: b800, key: "\${su}", ports: full }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo12-smf

  - name: shuf-2x2
    from: { group: s2x2, key: "\${su}", ports: nic }
    to:   { group: t2x2, key: "\${su}", ports: down }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo8-2x2-shuffle-smf
`;
    const subOneCsv = assertExactByteParity(lib, subOneAnd2x2Yaml, new Map([[0, 'Acme MPO12']]), 256);
    expect(subOneCsv).toContain('"dual, ""mpo""-01; dual, ""mpo""-02"');
  });

  it('matches connectionsToCsv(expandTopoConnections(...)) byte-for-byte across map fan-in/fan-out, uneven sizes, intra-group mesh/round-robin, OCS/unrated, and unset/incompatible cables', () => {
    const complexYaml = `topology: map-uneven-intra-ocs
version: 1
dc:
  id: lab1
device_set_groups:
  uneven_srv:
    role: server
    count: 7
    id_format: "{dc.id}-{topology.id}-{group.id}-{group.role}-z{zone}-i{zone.index:2}-s{set.index}-d{set.device.index}"
    partitions:
      - key: zone
        sizes: { alpha: 4, beta: 3 }
    ports:
      p: { ports: "eth{1-6}" }
  agg:
    role: leaf
    count: 3
    partitions:
      - { key: pod, count: 3 }
    ports:
      down: { ports: "eth{1-10}" }
      ring: { ports: "eth{11-16}" }
  ocs:
    role: ocs
    count: 2
    device_type: ocs-64x64
    ports:
      west: { ports: "lc{1-8}" }
  tor_opt:
    role: tor
    count: 4
    device_type: switch-64x800g-osfp
    partitions:
      - { key: pod, count: 2 }
    ports:
      up: { ports: "osfp{1-4}", optic: osfp-800g-dr8-ihs }
      bad: { ports: "osfp{5-6}", optic: osfp-800g-2xdr4-ihs }
topo:
  - name: map-fan
    from: { group: uneven_srv, key: "\${zone}", ports: p }
    to:   { group: agg, key: "\${pod}", ports: down }
    map:
      - { from: [alpha, beta], to: "1" }
      - { from: [beta], to: "2" }
    pattern: { type: round-robin, per_pair: 1 }

  - name: intra-mesh
    from: { group: tor_opt, key: "\${pod}", ports: up }
    to:   { group: tor_opt, key: "\${pod}", ports: up }
    pattern: { type: mesh, per_pair: 1 }
    cable: mpo16-smf

  - name: intra-rr
    from: { group: agg, ports: ring }
    to:   { group: agg, ports: ring }
    pattern: { type: round-robin, per_pair: 1 }

  - name: ocs-link
    from: { group: tor_opt, ports: bad }
    to:   { group: ocs, ports: west }
    pattern: { type: round-robin, per_pair: 1 }
    cable: lc-smf
`;
    assertExactByteParity(lib, complexYaml, new Map([[1, 'Acme MPO16'], [3, 'Acme LC']]), 384);
  });

  it(
    'streams all 8,388,608 connections of examples/rail-32plane-512su-8x100g.dclab.json with exact boundary rows and < 256 MB heap delta',
    () => {
      const { project } = parseOpenedFile(RAIL_EXAMPLE_RAW);
      const railLib = new Library(
        BUILTIN_CATALOG_FOR_TESTS,
        project,
        project.hiddenBuiltins,
        project.builtinProperties,
        project.builtinProfiles,
      );
      const topo = project.topologies[0];
      const v = parseVirtual(topo.source);
      const hw = topoHardware(railLib, v);
      const bom = estimateTopoBom(railLib, v, topo.bom ?? {}, hw);
      expect(bom.links).toBe(8_388_608);

      const cablePnByLink = new Map(
        bom.cableBom.map((row) => [row.linkIndex, row.perCable !== undefined ? row.vendorModel : '']),
      );

      const baselineHeap = getHeapUsedBytes();
      let peakHeapDelta = 0;
      let totalBytes = 0;
      let chunkCount = 0;
      let newlineCount = 0;
      let lastReportedWritten = 0;
      let reportedTotal = 0;

      // Capture exact lines 0 (header), 1, 4194304, 4194305, and 8388608 while streaming and discarding chunks:
      const targetLines = new Set<number>([0, 1, 4_194_304, 4_194_305, 8_388_608]);
      const capturedLines = new Map<number, string>();
      const decoder = new TextDecoder();
      let currentLineNo = 0;
      let captureBuf: number[] | null = [];

      for (const { chunk, writtenRows, totalRows } of streamTopoConnectionsCsv(railLib, v, {
        hardware: hw,
        cablePnByLink,
      })) {
        chunkCount += 1;
        totalBytes += chunk.byteLength;
        lastReportedWritten = writtenRows;
        reportedTotal = totalRows;

        const heapDelta = getHeapUsedBytes() - baselineHeap;
        if (heapDelta > peakHeapDelta) peakHeapDelta = heapDelta;

        let cursor = 0;
        while (cursor < chunk.length) {
          const nl = chunk.indexOf(10, cursor);
          if (nl === -1) {
            if (captureBuf !== null) {
              for (let i = cursor; i < chunk.length; i++) captureBuf.push(chunk[i]);
            }
            break;
          }
          if (captureBuf !== null) {
            for (let i = cursor; i < nl; i++) captureBuf.push(chunk[i]);
            capturedLines.set(currentLineNo, decoder.decode(Uint8Array.from(captureBuf)));
          }
          newlineCount += 1;
          currentLineNo += 1;
          captureBuf = targetLines.has(currentLineNo) ? [] : null;
          cursor = nl + 1;
        }
      }
      if (captureBuf !== null) {
        capturedLines.set(currentLineNo, decoder.decode(Uint8Array.from(captureBuf)));
      }

      // Header + 8,388,608 connection rows = 8,388,609 lines (`8,388,608` '\n' separators):
      expect(reportedTotal).toBe(8_388_608);
      expect(lastReportedWritten).toBe(8_388_608);
      expect(newlineCount).toBe(8_388_608);
      expect(currentLineNo + 1).toBe(8_388_609);
      expect(chunkCount).toBeGreaterThan(200);
      expect(totalBytes).toBeGreaterThan(1_500_000_000);

      // Verify exact header and first/boundary/last rows:
      expect(capturedLines.get(0)).toBe(`${CONNECTION_CSV_HEADERS.join(',')},Cable PN`);
      expect(capturedLines.get(1)).toBe(
        '1,server-t0,dc1-su001-srv001,server,server,nic,be1a,be/1 (lane a),8x100G,800G OSFP 2xDR4+ RHS,dc1-su001-pl01-t0,t0,tor,down,osfp1a,osfp/1 (lane a),8x100G,800G OSFP 2xDR4+ IHS,100G,server-t0-000001,"4x MPO-8F to 4x MPO-8F SMF shuffle (32F, Type B)","Generic 4x MPO-8F to 4x MPO-8F SMF shuffle (32F, Type B)"',
      );
      expect(capturedLines.get(4_194_304)).toBe(
        '4194304,server-t0,dc1-su512-srv256,server,server,nic,be4h,be/4 (lane h),8x100G,800G OSFP 2xDR4+ RHS,dc1-su512-pl32-t0,t0,tor,down,osfp32h,osfp/32 (lane h),8x100G,800G OSFP 2xDR4+ IHS,100G,server-t0-262144,"4x MPO-8F to 4x MPO-8F SMF shuffle (32F, Type B)","Generic 4x MPO-8F to 4x MPO-8F SMF shuffle (32F, Type B)"',
      );
      expect(capturedLines.get(4_194_305)).toBe(
        '4194305,t0-t1,dc1-su001-pl01-t0,t0,tor,up,osfp33a,osfp/33 (lane a),8x100G,800G OSFP 2xDR4+ IHS,dc1-pl01-t1-001,t1,leaf,down,osfp1a,osfp/1 (lane a),8x100G,800G OSFP 2xDR4+ IHS,100G,t0-t1-000001,"4x MPO-8F to 4x MPO-8F SMF shuffle (32F, Type B)","Generic 4x MPO-8F to 4x MPO-8F SMF shuffle (32F, Type B)"',
      );
      expect(capturedLines.get(8_388_608)).toBe(
        '8388608,t0-t1,dc1-su512-pl32-t0,t0,tor,up,osfp64h,osfp/64 (lane h),8x100G,800G OSFP 2xDR4+ IHS,dc1-pl32-t1-256,t1,leaf,down,osfp64h,osfp/64 (lane h),8x100G,800G OSFP 2xDR4+ IHS,100G,t0-t1-262144,"4x MPO-8F to 4x MPO-8F SMF shuffle (32F, Type B)","Generic 4x MPO-8F to 4x MPO-8F SMF shuffle (32F, Type B)"',
      );

      // Peak V8 heap delta stays strictly below 256 MB throughout the entire 8.39M-row (~1.8 GB) stream:
      expect(peakHeapDelta).toBeLessThan(256 * 1024 * 1024);
    },
    30_000,
  );
});
