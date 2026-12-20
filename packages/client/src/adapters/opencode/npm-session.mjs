import { stat } from 'node:fs/promises';
import { userInfo } from 'node:os';
import path from 'node:path';
import { resolveExistingAncestor } from '../../util/existing-ancestor.ts';
import { indexOpenCodeRecords, openCodeRecord } from './npm-records.mjs';

const queueTimeoutMs = 60_000;

/** The last start of each data store, and how many starts wait for an earlier one. */
const lastStart = new Map();
let waiting = 0;
export const waitingOpenCodeStarts = () => waiting;

/** Runs `work` after every earlier start of `key` has ended. A start that still waits leaves with the reason of `signal`. */
async function inTurn(key, signal, work) {
  const earlier = lastStart.get(key);
  const turn = Promise.withResolvers();
  const ended = Promise.all([earlier, turn.promise]).then(() => { if (lastStart.get(key) === ended) lastStart.delete(key); });
  lastStart.set(key, ended);
  const left = Promise.withResolvers();
  const leave = () => left.reject(signal.reason);
  try {
    if (earlier) {
      waiting += 1;
      signal.addEventListener('abort', leave, { once: true });
      try { await Promise.race([earlier, left.promise]); }
      finally { waiting -= 1; signal.removeEventListener('abort', leave); }
    }
    await work();
  } finally {
    turn.resolve();
  }
}

/** Use the same wire-order rule for opening replay and live records. */
export function observeOpenCodeRecords(session, receive) {
  return session.rawEvents(record => receive(openCodeRecord(record, session)), { sessionId: session.id, afterSeq: -1 });
}

// Match OpenCode's data store even when its final directories have not been created yet.
async function startupKey(cwd, env = {}) {
  const value = name => {
    // A null overlay explicitly removes the inherited variable.
    const key = process.platform === 'win32'
      ? Object.keys(env).findLast(entry => entry.toUpperCase() === name)
      : name;
    return key !== undefined && Object.hasOwn(env, key) ? env[key] : process.env[name];
  };
  try {
    const root = value('XDG_DATA_HOME') || path.join(
      value(process.platform === 'win32' ? 'USERPROFILE' : 'HOME') ?? userInfo().homedir, '.local', 'share',
    );
    const existing = await resolveExistingAncestor(path.resolve(cwd, root, 'opencode'));
    if (!existing || !(await stat(existing.canonical)).isDirectory()) throw new Error();
    const directory = path.resolve(existing.canonical, ...existing.tail);
    return 'byok:opencode:' + (process.platform === 'win32' ? directory.toLowerCase() : directory);
  } catch {
    throw Object.assign(new Error('OpenCode could not resolve its startup data directory'), { kind: 'startup_directory' });
  }
}

/** npm OAR cannot withdraw a queued open. Admit the start before calling its public session API. */
export async function openOpenCodeSession(runtime, installation, options, signal) {
  signal?.throwIfAborted();
  const key = await startupKey(options.cwd, options.env);
  signal?.throwIfAborted();
  const timeout = new AbortController();
  const pending = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
  const timer = setTimeout(() => timeout.abort(Object.assign(new Error('OpenCode startup queue timed out'), {
    kind: 'timeout', method: 'startup queue', timeoutMs: queueTimeoutMs,
  })), queueTimeoutMs);
  let opening;
  try {
    await inTurn(key, pending, async () => {
      clearTimeout(timer);
      pending.throwIfAborted();
      const initialized = Promise.withResolvers();
      opening = runtime.session(installation, {
        ...options,
        telemetry: {
          ...options.telemetry,
          onOpenStep(step) {
            if (step.method === 'initialize' && step.outcome === 'success') initialized.resolve();
            return options.telemetry?.onOpenStep?.(step);
          },
        },
      });
      // Serialize initialization only. Failed opens must release the next waiter too.
      await Promise.race([initialized.promise, opening]);
    });
  } finally {
    clearTimeout(timer);
  }
  const session = await opening;
  if (signal?.aborted) {
    await session.dispose();
    signal.throwIfAborted();
  }
  if (options.retainedBytes !== undefined) indexOpenCodeRecords(session);
  return session;
}
