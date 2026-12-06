import { describe, expect, it } from 'vitest';
import {
  measureMedianThreadCpuMs,
  measureThreadCpuMs,
  medianNumber,
  type ThreadCpuSnapshot,
  type TimingClock,
} from './timing';

function makeClock(samples: readonly { wallMs: number; cpuMs?: number }[], includeThreadCpu = true): TimingClock {
  let now = 1_000;
  let cpuUs = 500_000;
  let wallStep = 0;
  let wallPhase: 'before' | 'after' = 'before';
  let cpuStep = 0;

  return {
    nowMs() {
      if (wallPhase === 'before') {
        wallPhase = 'after';
        return now;
      }
      const sample = samples[Math.min(wallStep, samples.length - 1)]!;
      now += sample.wallMs;
      wallPhase = 'before';
      wallStep += 1;
      return now;
    },
    threadCpuUsage: includeThreadCpu
      ? (prev?: ThreadCpuSnapshot) => {
          if (!prev) {
            return { user: cpuUs, system: 0 };
          }
          const sample = samples[Math.min(cpuStep, samples.length - 1)]!;
          const deltaUs = Math.round((sample.cpuMs ?? sample.wallMs) * 1_000);
          cpuUs += deltaUs;
          cpuStep += 1;
          return { user: deltaUs, system: 0 };
        }
      : undefined,
  };
}

describe('timing helpers', () => {
  it('measures per-thread CPU time separately from wall-clock stalls and falls back to wall time when threadCpuUsage is unavailable', () => {
    const stalledClock = makeClock([{ wallMs: 350, cpuMs: 45 }]);
    const stalled = measureThreadCpuMs(() => 'ok', stalledClock);
    expect(stalled.result).toBe('ok');
    expect(stalled.wallMs).toBe(350);
    expect(stalled.cpuMs).toBe(45);

    const fallbackClock = makeClock([{ wallMs: 120 }], false);
    const fallback = measureThreadCpuMs(() => 42, fallbackClock);
    expect(fallback.result).toBe(42);
    expect(fallback.wallMs).toBe(120);
    expect(fallback.cpuMs).toBe(120);
  });

  it('uses median per-thread CPU time to reject single-sample outliers while catching sustained regressions', () => {
    const spikeClock = makeClock([
      { wallMs: 340, cpuMs: 45 },
      { wallMs: 260, cpuMs: 48 },
      { wallMs: 620, cpuMs: 380 },
      { wallMs: 210, cpuMs: 44 },
      { wallMs: 230, cpuMs: 46 },
    ]);
    let calls = 0;
    const withSpike = measureMedianThreadCpuMs(() => ++calls, 5, spikeClock);
    expect(calls).toBe(5);
    expect(withSpike.result).toBe(5);
    expect(withSpike.medianCpuMs).toBe(46);
    expect(withSpike.medianWallMs).toBe(260);
    expect(withSpike.cpuSamplesMs).toEqual([45, 48, 380, 44, 46]);

    const regressedClock = makeClock([
      { wallMs: 320, cpuMs: 310 },
      { wallMs: 335, cpuMs: 320 },
      { wallMs: 330, cpuMs: 315 },
      { wallMs: 315, cpuMs: 305 },
      { wallMs: 345, cpuMs: 330 },
    ]);
    const regressed = measureMedianThreadCpuMs(() => 'slow', 5, regressedClock);
    expect(regressed.medianCpuMs).toBe(315);

    expect(medianNumber([10, 30])).toBe(20);
    expect(() => medianNumber([])).toThrow(RangeError);
    expect(() => measureMedianThreadCpuMs(() => 1, 0, spikeClock)).toThrow(RangeError);
  });

  it('excludes off-CPU thread sleep from real Node threadCpuUsage while recording active CPU work', () => {
    const hasThreadCpu =
      typeof (globalThis as { process?: { threadCpuUsage?: unknown } }).process?.threadCpuUsage === 'function';
    expect(hasThreadCpu).toBe(true);

    const sab = new Int32Array(new SharedArrayBuffer(4));
    const slept = measureThreadCpuMs(() => {
      Atomics.wait(sab, 0, 0, 60);
      return 'awake';
    });
    expect(slept.result).toBe('awake');
    expect(slept.wallMs).toBeGreaterThanOrEqual(50);
    expect(slept.cpuMs).toBeLessThan(25);

    const worked = measureThreadCpuMs(() => {
      let acc = 1;
      for (let i = 0; i < 2_000_000; i += 1) {
        acc = (Math.imul(acc, 1664525) + 1013904223) | 0;
      }
      return acc;
    });
    expect(typeof worked.result).toBe('number');
    expect(worked.cpuMs).toBeGreaterThan(0);
  });
});
