import { monitorEventLoopDelay } from 'node:perf_hooks';

export interface LedgerOpCounter {
  snapshots: number;
  snapshotMs: number;
  transactions: number;
  transactionMs: number;
  applyMs: number;
}

export interface Stats {
  n: number;
  p50: number;
  p95: number;
  max: number;
  mean: number;
}

export interface OpStats {
  ms: Stats;
  snapshots: number;
  snapshotMs: number;
  transactions: number;
  transactionMs: number;
  applyMs: number;
  loopMaxMs: number | null;
}

export interface EventLoopHistogram {
  enable(): void;
  reset(): void;
  disable(): void;
  readonly count: number;
  readonly max: number;
}

export interface MeasureOptions {
  counter?: LedgerOpCounter;
  createLoop?: () => EventLoopHistogram;
  settleMs?: number;
}

export const round = (value: number): number => Math.round(value * 100) / 100;

export function stats(values: number[]): Stats {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]!;
  return {
    n: values.length,
    p50: at(0.5),
    p95: at(0.95),
    max: sorted[sorted.length - 1]!,
    mean: values.reduce((a, b) => a + b, 0) / values.length,
  };
}

export function loopMaxMsOf(loop: Pick<EventLoopHistogram, 'count' | 'max'>): number | null {
  return loop.count === 0 ? null : round(loop.max / 1e6);
}

export function meetsEventLoopStopCondition(loopMaxMs: number | null, thresholdMs = 100): boolean {
  return loopMaxMs !== null && loopMaxMs < thresholdMs;
}

const waitMs = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const nextImmediate = () => new Promise<void>(resolve => setImmediate(resolve));

/** Times `op` `n` times after `warmup` runs; `counter` values are averaged per run and unsampled windows return `loopMaxMs: null`. */
export async function measure(
  n: number,
  op: (i: number) => Promise<unknown> | unknown,
  warmup = 3,
  options: MeasureOptions = {},
): Promise<OpStats> {
  for (let i = 0; i < warmup; i++) await op(-1 - i);
  const ms: number[] = [];
  const counter = options.counter ?? { snapshots: 0, snapshotMs: 0, transactions: 0, transactionMs: 0, applyMs: 0 };
  Object.assign(counter, { snapshots: 0, snapshotMs: 0, transactions: 0, transactionMs: 0, applyMs: 0 });
  const loop = (options.createLoop ?? (() => monitorEventLoopDelay({ resolution: 1 })))();
  const settleMs = options.settleMs ?? 5;
  loop.enable();
  try {
    // Let the 1 ms probe timer arm across real loop turns before clearing pre-op ticks.
    await waitMs(settleMs);
    loop.reset();
    // Node 24 drops a sync stall run in the same turn as reset(); yield to check phase while count stays 0.
    await nextImmediate();
    for (let i = 0; i < n; i++) {
      const started = performance.now();
      await op(i);
      ms.push(performance.now() - started);
    }
    // Yield past the timers phase so a delayed probe tick from the final op lands before disable().
    await waitMs(settleMs);
  } finally {
    loop.disable();
  }
  const per = (value: number) => round(value / n);
  return {
    ms: stats(ms),
    snapshots: per(counter.snapshots),
    snapshotMs: per(counter.snapshotMs),
    transactions: per(counter.transactions),
    transactionMs: per(counter.transactionMs),
    applyMs: per(counter.applyMs),
    loopMaxMs: loopMaxMsOf(loop),
  };
}
