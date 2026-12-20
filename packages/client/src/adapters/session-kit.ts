import { RuntimeExecutionFailure } from '../runtime-failure.js';
import type { RawAcpSession } from '../runtime/acp-session-runtime.js';

function failure(reason: string): RuntimeExecutionFailure {
  return new RuntimeExecutionFailure({ phase: 'run', retry: 'non-retryable', reason });
}

export function haltGate<T extends { onLine(handler: (line: string) => void): void }>(child: T, halted: () => boolean): T {
  return { ...child, onLine: (handler: (line: string) => void) => child.onLine((line) => {
    if (!halted()) handler(line);
  }) };
}

export class SettleWaiters {
  private readonly waiters = new Set<() => void>();
  wait(): { readonly settled: Promise<void>; release(): void } {
    let resolve!: () => void;
    const settled = new Promise<void>((done) => { resolve = done; });
    this.waiters.add(resolve);
    return { settled, release: () => { this.waiters.delete(resolve); } };
  }
  settleAll(): void { for (const resolve of this.waiters) resolve(); }
}

export async function raceDeadline<T>(work: Promise<T>, ms: number, onTimeout: () => unknown): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(onTimeout()), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

export async function oarCancelAccepted(abort: ReturnType<RawAcpSession['abort']>, runtime: string): Promise<boolean> {
  const { response: { body } } = await abort;
  // A turn that already ended is a normal race. Any other refusal sent no cancel.
  if (body.kind === 'rejected' && body.code !== 'no_active_turn') throw failure(`${runtime} interrupt refused: ${body.reason}`);
  return body.kind === 'accepted';
}

export async function oarCancelSettled(abort: ReturnType<RawAcpSession['abort']>, settled: Promise<void>, runtime: string): Promise<void> {
  // session/cancel is a notification. The prompt answer carries final usage and outcome.
  if (await oarCancelAccepted(abort, runtime)) await settled;
}

export class RetryableOnce {
  private attempt?: Promise<void>;
  run(work: () => Promise<void>): Promise<void> {
    if (!this.attempt) {
      this.attempt = Promise.resolve().then(work).catch((error: unknown) => {
        this.attempt = undefined;
        throw error;
      });
    }
    return this.attempt;
  }
}
