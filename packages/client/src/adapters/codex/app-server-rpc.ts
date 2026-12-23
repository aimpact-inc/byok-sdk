import type { spawn as nodeSpawn } from 'node:child_process';
import { sessionCredentialRedactor } from '../../runtime/credential-redactor.js';
import { asRecord, type JsonRecord } from '../../runtime/json-record.js';
import { createOwnedLineProcessSpawn } from '../../runtime/owned-line-process.js';
import type { RuntimeInvocation } from '../runtime-invocation.js';
import { redactTokenShapes } from './redaction.js';

/**
 * Minimal fail-closed JSON-RPC client over an owned `codex app-server` child,
 * used for short-lived pre-session account probes (`initialize` -> `account/read`).
 */
export async function probeCodexAppServerAccount(options: {
  readonly invocation: RuntimeInvocation;
  readonly env: Readonly<Record<string, string>>;
  readonly cwd?: string;
  readonly launchArgs: readonly string[];
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly nativeAssetRoot?: string;
  readonly spawnFn?: typeof nodeSpawn;
}): Promise<JsonRecord> {
  const timeout = AbortSignal.timeout(options.timeoutMs);
  const deadline = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
  deadline.throwIfAborted();

  const redactor = sessionCredentialRedactor({ env: options.env });
  const safeRedact = (text: string): string => redactTokenShapes(redactor.redact(text));
  const spawnOwned = createOwnedLineProcessSpawn({
    nativeAssetRoot: options.nativeAssetRoot,
    spawnFn: options.spawnFn,
    label: 'codex account read',
    stderrRedactor: redactor,
  });

  const child = spawnOwned(
    options.invocation.command,
    [...options.invocation.args, 'app-server', ...options.launchArgs, '--listen', 'stdio://'],
    { ...(options.cwd === undefined ? {} : { cwd: options.cwd }), env: options.env },
  );

  let nextId = 1;
  let terminalError: Error | undefined;
  const pending = new Map<number, { resolve(value: JsonRecord): void; reject(error: Error): void }>();
  const terminate = (error: Error): void => {
    if (terminalError !== undefined) return;
    terminalError = error;
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  };

  child.onLine(line => {
    if (terminalError !== undefined) return;
    let parsed: unknown;
    try { parsed = JSON.parse(line); } catch { return; }
    const message = asRecord(parsed);
    if (message === null || typeof message.id !== 'number') return;
    const waiter = pending.get(message.id);
    if (waiter === undefined) return;
    pending.delete(message.id);
    const error = asRecord(message.error);
    if (error !== null) {
      const reason = typeof error.message === 'string' ? safeRedact(error.message) : 'app-server error';
      waiter.reject(new Error(reason));
    } else {
      waiter.resolve(asRecord(message.result) ?? {});
    }
  });
  child.onExit(() => {
    const exitError = child.exitError();
    terminate(new Error(safeRedact(exitError.message)));
  });

  const request = (method: string, params: JsonRecord): Promise<JsonRecord> => {
    if (terminalError !== undefined) return Promise.reject(terminalError);
    const id = nextId++;
    return new Promise<JsonRecord>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      try {
        child.write(`${JSON.stringify({ id, method, params })}\n`);
      } catch (error) {
        pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  };

  const stop = (): void => {
    terminate(new Error('codex account read aborted'));
    child.kill();
  };
  deadline.addEventListener('abort', stop, { once: true });
  try {
    deadline.throwIfAborted();
    await child.spawned;
    deadline.throwIfAborted();
    await request('initialize', { clientInfo: { name: 'byok-sdk', version: '0.0.0' } });
    deadline.throwIfAborted();
    child.write(`${JSON.stringify({ method: 'initialized', params: {} })}\n`);
    return await request('account/read', {});
  } finally {
    deadline.removeEventListener('abort', stop);
    await child.dispose();
  }
}
