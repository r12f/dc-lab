import { describe, expect, it } from 'vitest';
import { estimateTopoBom, topologyBom } from '../domain/topo/bom';
import { CONNECTION_CSV_HEADERS, streamTopoConnectionsCsv } from '../domain/topo/connections';
import { topoHardware } from '../domain/topo/hardware';
import { parseVirtual } from '../domain/topo/virtual';
import { library } from '../test/builders';
import { loadExampleProject } from '../test/examples';

interface NodeProcessLike {
  memoryUsage(): { heapUsed: number };
}

function getHeapUsedBytes(): number {
  const proc = (globalThis as unknown as { process?: NodeProcessLike }).process;
  return proc ? proc.memoryUsage().heapUsed : 0;
}

describe('streamTopoConnectionsCsv 8.39M-link constant-memory streaming scenario', () => {
  it(
    'streams all 8,388,608 connections of examples/rail-32plane-512su-8x100g with exact boundary rows and < 256 MB heap delta',
    async () => {
      const project = await loadExampleProject();
      const railLib = library(project);
      const topo = project.topologies[0];
      const v = parseVirtual(topo.source, topo.id);
      const hw = topoHardware(railLib, v);
      const bom = estimateTopoBom(railLib, v, topologyBom(topo.source) ?? {}, hw);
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

      expect(reportedTotal).toBe(8_388_608);
      expect(lastReportedWritten).toBe(8_388_608);
      expect(newlineCount).toBe(8_388_608);
      expect(currentLineNo + 1).toBe(8_388_609);
      expect(chunkCount).toBeGreaterThan(200);
      expect(totalBytes).toBeGreaterThan(1_500_000_000);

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

      expect(peakHeapDelta).toBeLessThan(256 * 1024 * 1024);
    },
    30_000,
  );
});
