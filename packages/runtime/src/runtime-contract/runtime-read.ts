import path from 'node:path';
import type { Runtime } from '../runtime.js';

/** Default deadline for runtime model-catalog and account-usage reads. */
export const RUNTIME_READ_TIMEOUT_MS = 30_000;

/** Node clamps a longer timer to 1 ms. */
const MAX_TIMER_MS = 2_147_483_647;

/** A private child whose kill method stops its process tree and whose exit joins cleanup. */
interface QueryProcess {
  kill(): void;
  readonly exited: Promise<unknown>;
}

export type OwnQueryProcess = <P extends QueryProcess>(process: P) => P;

export function assertQueryTimeout(timeoutMs: number): void {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMER_MS) {
    throw new RangeError("timeoutMs must be positive and fit a timer");
  }
}

/**
 * Bound a read from startup through cleanup. Register freshly launched children
 * with own(), even when startup resumes after the deadline. On timeout the
 * caller gets its answer immediately while the process trees finish stopping.
 */
export async function withQueryDeadline<T>(
  name: string,
  timeoutMs: number,
  query: (signal: AbortSignal, own: OwnQueryProcess) => Promise<T>,
  timeoutResult?: T,
  signal?: AbortSignal,
  cleanup: "joined" | "background" = "joined",
): Promise<T> {
  assertQueryTimeout(timeoutMs);
  const controller = new AbortController();
  const deadline = Promise.withResolvers<T>();
  const children = new Set<QueryProcess>();
  let closed = false;
  let settledRead: Promise<T> | undefined = undefined;
  const own: OwnQueryProcess = child => {
    if (closed || controller.signal.aborted) { child.kill(); }
    else { children.add(child); }
    return child;
  };
  const stop = (): void => {
    const error = new DOMException(`${name} timed out`, "TimeoutError");
    if (settledRead !== undefined) { deadline.resolve(settledRead); }
    else if (timeoutResult === undefined) { deadline.reject(error); }
    else { deadline.resolve(timeoutResult); }
    controller.abort(error);
  };
  const timer = setTimeout(stop, timeoutMs);
  const release = (): void => { clearTimeout(timer); signal?.removeEventListener("abort", stop); };
  const releaseAfter = async (stopping: Promise<unknown>): Promise<void> => {
    try { await stopping; } finally { release(); }
  };
  const background: { stopping?: Promise<unknown> } = {};
  const work = async (): Promise<T> => {
    let answered = false;
    try {
      if (signal?.aborted === true) { stop(); return await deadline.promise; }
      signal?.addEventListener("abort", stop, { once: true });
      const reading = query(controller.signal, own);
      try {
        const answer = await Promise.race([reading, deadline.promise]);
        answered = !controller.signal.aborted;
        return answer;
      } finally {
        if (!controller.signal.aborted) { settledRead = reading; }
      }
    } finally {
      closed = true;
      const exits: Promise<unknown>[] = [];
      for (const child of children) {
        child.kill();
        exits.push(child.exited);
      }
      if (answered && cleanup === "background") { background.stopping = Promise.allSettled(exits); }
      else { await Promise.all(exits); }
    }
  };
  try { return await Promise.race([work(), deadline.promise]); }
  finally {
    if (background.stopping === undefined) { release(); }
    else { void releaseAfter(background.stopping); }
  }
}

/** Bounds the whole query, including environment resolution and native startup. */
export async function boundRuntimeRead<T>(caller: AbortSignal | undefined, query: (
  signal: AbortSignal, stopped: Promise<never>, own: OwnQueryProcess,
) => Promise<T>): Promise<T> {
  caller?.throwIfAborted();
  try {
    return await withQueryDeadline('runtime read', RUNTIME_READ_TIMEOUT_MS, async (signal, own) => {
      const stopped = Promise.withResolvers<never>();
      void stopped.promise.catch(() => {});
      const abort = () => stopped.reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      try {
        return await query(signal, stopped.promise, own);
      } finally {
        signal.removeEventListener('abort', abort);
      }
    }, undefined, caller);
  } catch (error) {
    if (caller?.aborted) throw new Error('runtime read cancelled');
    if (error instanceof DOMException && error.name === 'TimeoutError') throw new Error('runtime read timed out');
    throw error;
  }
}

/**
 * The runtime environment for one account's configuration directory (ADR-066).
 * Refuses a directory for a runtime that declares no account variable, and a
 * relative one: the runtime would resolve it against its working directory.
 */
export function accountEnvironment(runtime: Pick<Runtime, 'descriptor'>, env: Record<string, string>, configDir: string | undefined): Record<string, string> {
  if (configDir === undefined) return env;
  const descriptor = runtime.descriptor();
  const variable = descriptor.accounts?.configDirEnv;
  if (variable === undefined) throw new TypeError(`runtime "${descriptor.id}" does not run several accounts`);
  if (!path.isAbsolute(configDir)) throw new TypeError('account configuration directory must be an absolute path');
  return { ...env, [variable]: configDir };
}
