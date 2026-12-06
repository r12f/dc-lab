export interface ThreadCpuSnapshot {
  readonly user: number;
  readonly system: number;
}

export interface TimingClock {
  readonly nowMs: () => number;
  readonly threadCpuUsage?: (prev?: ThreadCpuSnapshot) => ThreadCpuSnapshot;
}

export interface TimedSample<T> {
  readonly result: T;
  readonly cpuMs: number;
  readonly wallMs: number;
}

export interface MedianTimingResult<T> {
  readonly result: T;
  readonly medianCpuMs: number;
  readonly medianWallMs: number;
  readonly cpuSamplesMs: readonly number[];
  readonly wallSamplesMs: readonly number[];
}

function defaultClock(): TimingClock {
  const proc = (globalThis as { process?: { threadCpuUsage?: (prev?: ThreadCpuSnapshot) => ThreadCpuSnapshot } })
    .process;
  return {
    nowMs: () => performance.now(),
    threadCpuUsage: typeof proc?.threadCpuUsage === 'function' ? (prev) => proc.threadCpuUsage!(prev) : undefined,
  };
}

export function medianNumber(values: readonly number[]): number {
  if (values.length === 0) {
    throw new RangeError('medianNumber requires at least one value');
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function measureThreadCpuMs<T>(fn: () => T, clock: TimingClock = defaultClock()): TimedSample<T> {
  const c0 = clock.threadCpuUsage?.();
  const w0 = clock.nowMs();
  const result = fn();
  const cDiff = c0 && clock.threadCpuUsage ? clock.threadCpuUsage(c0) : undefined;
  const wallMs = clock.nowMs() - w0;
  const cpuMs = cDiff ? (cDiff.user + cDiff.system) / 1_000 : wallMs;
  return { result, cpuMs, wallMs };
}

export function measureMedianThreadCpuMs<T>(
  fn: () => T,
  runs = 5,
  clock: TimingClock = defaultClock(),
): MedianTimingResult<T> {
  if (!Number.isInteger(runs) || runs < 1) {
    throw new RangeError(`measureMedianThreadCpuMs requires a positive integer run count, got ${runs}`);
  }
  const cpuSamplesMs: number[] = [];
  const wallSamplesMs: number[] = [];
  let lastResult!: T;
  for (let i = 0; i < runs; i += 1) {
    const sample = measureThreadCpuMs(fn, clock);
    lastResult = sample.result;
    cpuSamplesMs.push(sample.cpuMs);
    wallSamplesMs.push(sample.wallMs);
  }
  return {
    result: lastResult,
    medianCpuMs: medianNumber(cpuSamplesMs),
    medianWallMs: medianNumber(wallSamplesMs),
    cpuSamplesMs,
    wallSamplesMs,
  };
}
