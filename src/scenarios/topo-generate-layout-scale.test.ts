import { describe, expect, it } from 'vitest';
import { floorWarnings } from '../domain/layout/floor-plan';
import { buildDcBom, computeDcMetrics } from '../domain/layout/metrics';
import type { DesignLookup } from '../domain/layout/tiles';
import { parseVirtual, topologyName } from '../domain/topo/virtual';
import { buildGeneratedLayoutCommit } from '../features/topo/generate-layout-dialog';
import { library } from '../test/builders';
import { loadExampleProject } from '../test/examples';

describe('Generate Layout 512-SU scale benchmark', () => {
  it('generates layout, writes YAML, and computes DC metrics + BOM on examples/rail-32plane-512su-8x100g without hang', async () => {
    const project = await loadExampleProject();
    const lib = library(project);
    const topo = project.topologies[0]!;
    const virtual = parseVirtual(topo.source);
    const designs: DesignLookup = (id) => project.rackDesigns.find((d) => d.id === id);

    type CpuSnap = { user: number; system: number };
    const threadCpu = (globalThis as { process?: { threadCpuUsage?: (prev?: CpuSnap) => CpuSnap } }).process
      ?.threadCpuUsage;
    const cpuNowMs = (fn: () => void): { cpuMs: number; wallMs: number } => {
      const c0 = typeof threadCpu === 'function' ? threadCpu() : undefined;
      const w0 = performance.now();
      fn();
      const wallMs = performance.now() - w0;
      const cDiff = c0 && typeof threadCpu === 'function' ? threadCpu(c0) : undefined;
      return { cpuMs: cDiff ? (cDiff.user + cDiff.system) / 1000 : wallMs, wallMs };
    };

    const refBuf = new Int32Array(524_288);
    for (let i = 0; i < refBuf.length; i++) refBuf[i] = (i * 2654435761) | 0;
    const measureRefCpuMs = (): number =>
      cpuNowMs(() => {
        let acc = 1;
        for (let i = 0; i < 1_000_000; i++) {
          acc = (Math.imul(acc, 1664525) + refBuf[(acc ^ (i * 17)) & 524_287] + 1013904223) | 0;
        }
        if (acc === 42) expect(acc).toBe(42);
      }).cpuMs;
    const fullRb = measureRefCpuMs();

    let commit!: ReturnType<typeof buildGeneratedLayoutCommit>;
    let reParsed!: ReturnType<typeof parseVirtual>;
    let metrics!: ReturnType<typeof computeDcMetrics>;
    let bom!: ReturnType<typeof buildDcBom>;
    const fullTimed = cpuNowMs(() => {
      commit = buildGeneratedLayoutCommit({
        topo,
        virtual,
        lib,
        rackDesigns: project.rackDesigns,
        existingLayouts: project.layouts,
        layoutName: topologyName(topo.source) || topo.id,
      });
      reParsed = parseVirtual(commit.nextSource);
      metrics = computeDcMetrics(lib, designs, commit.layout);
      bom = buildDcBom(lib, designs, commit.layout);
    });
    const fullRa = measureRefCpuMs();
    const fullThrottle = Math.max(1, ((fullRb + fullRa) * 0.5) / 8.0);

    expect(reParsed.problems).toEqual([]);
    expect(floorWarnings(commit.layout)).toEqual([]);
    expect(metrics.warnings).toEqual([]);
    expect(metrics.rackCount).toBeGreaterThan(10_000);
    expect(bom.length).toBeGreaterThan(0);
    expect(fullTimed.cpuMs / fullThrottle).toBeLessThan(1500);
    expect(fullTimed.wallMs).toBeLessThan(3000);

    const warmNormSamplesMs: number[] = [];
    const warmRawSamplesMs: number[] = [];
    let warmCommit!: ReturnType<typeof buildGeneratedLayoutCommit>;
    for (let i = 0; i < 3; i++) {
      const spec =
        i % 2 === 0
          ? { id: 'dc1', rowBlocks: 9, rowsPerBlock: 64, tilesPerRow: 48, rowPowerKw: 2750 }
          : { id: 'dc1', rowBlocks: 8, rowsPerBlock: 72, tilesPerRow: 48, rowPowerKw: 2750 };
      const rb = measureRefCpuMs();
      const timed = cpuNowMs(() => {
        warmCommit = buildGeneratedLayoutCommit({
          topo,
          virtual,
          lib,
          rackDesigns: project.rackDesigns,
          existingLayouts: project.layouts,
          layoutName: `${topologyName(topo.source) || topo.id} 9x64`,
          dcSpec: spec,
          writeBackDeviceLabels: false,
        });
      });
      const ra = measureRefCpuMs();
      const throttle = Math.max(1, ((rb + ra) * 0.5) / 8.0);
      warmRawSamplesMs.push(timed.wallMs);
      warmNormSamplesMs.push(timed.cpuMs / throttle);
    }
    const sortedWarmNorm = [...warmNormSamplesMs].sort((a, b) => a - b);
    const sortedWarmRaw = [...warmRawSamplesMs].sort((a, b) => a - b);
    expect(sortedWarmNorm[Math.floor(sortedWarmNorm.length / 2)]).toBeLessThan(150);
    expect(sortedWarmRaw[Math.floor(sortedWarmRaw.length / 2)]).toBeLessThan(750);
    expect(warmCommit.layout.colos[0]!.rows).toHaveLength(576);
  }, 15_000);
});
