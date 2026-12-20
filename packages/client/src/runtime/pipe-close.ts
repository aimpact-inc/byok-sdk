// Derived from OAR v0.155.2 shared/executable/pipe-close.ts (Apache-2.0), modified for BYOK.
import type { ChildProcess } from 'node:child_process';
import type { Readable } from 'node:stream';
import type { ProcessEntry, ProcessTable } from './process-table.js';

/** After the root exits, how long a process it left may keep its output pipes open before the SDK closes its end. */
export const PIPE_CLOSE_MS = 2_000;
/** How often a pipe left to its reader (unread data) is looked at again once the limit has passed. */
const UNREAD_RECHECK_MS = 100;
/** How long past the limit a pipe is left to a reader that does not take its data. */
const UNREAD_LIMIT_MS = 60_000;

const isClosed = (pipe: Readable): boolean => pipe.destroyed || pipe.closed;
/** Closing now would lose this data. `readableFlowing` alone is also false for a `for await` reader, which reads normally. */
const unread = (pipe: Readable): boolean => pipe.readableFlowing === false && pipe.readableLength > 0;

/**
 * POSIX, once `child` has exited. A process it started can keep its output
 * pipes open, and Node emits the child's `close` only when every pipe is at
 * EOF. Wait a bounded time, then close the SDK's end of each pipe still held,
 * so `close` follows. A pipe with unread data stays with its reader until the
 * data is taken, or for {@link UNREAD_LIMIT_MS}.
 *
 * `retainHolders` receives the processes then in the root's group, by pid and
 * start: after the close, the root's pid and group id can be reused. It is
 * not called when `readTable` throws, and the pipes are still closed.
 */
export async function closePipesAfterExit(
  child: ChildProcess,
  readTable: () => ProcessTable,
  retainHolders: (holders: readonly ProcessEntry[]) => void,
): Promise<void> {
  const root = child.pid;
  const open = [child.stdout, child.stderr].filter((pipe): pipe is Readable => pipe !== null && !isClosed(pipe));
  if (root === undefined || open.length === 0) return;

  let limit: NodeJS.Timeout | undefined;
  const expired = new Promise<true>(resolve => { limit = setTimeout(() => { resolve(true); }, PIPE_CLOSE_MS); });
  const closed = Promise.all(open.map(pipe => new Promise<void>(resolve => { pipe.once('close', () => { resolve(); }); }))).then(() => false);
  const held = await Promise.race([closed, expired]);
  clearTimeout(limit);
  if (!held) return;

  const retainGroup = (): void => {
    let table: ProcessTable;
    try { table = readTable(); } catch { return; }
    retainHolders([...table.values()].filter(entry => entry.pgid === root && entry.pid !== process.pid));
  };
  const close = (pipes: readonly Readable[]): void => {
    if (pipes.length === 0) return;
    retainGroup();
    for (const pipe of pipes) pipe.destroy();
  };

  let waiting = open.filter(pipe => !isClosed(pipe) && unread(pipe));
  close(open.filter(pipe => !isClosed(pipe) && !unread(pipe)));
  if (waiting.length === 0) return;

  // A reader takes its data with no event to listen for without changing how the stream flows, so look again on
  // a timer. Both timers are unref'd: the open pipes are what keeps the process up.
  const stop = (): void => { clearInterval(recheck); clearTimeout(giveUp); };
  const recheck = setInterval(() => {
    const taken = waiting.filter(pipe => !isClosed(pipe) && !unread(pipe));
    waiting = waiting.filter(pipe => !isClosed(pipe) && unread(pipe));
    if (waiting.length === 0) stop();
    close(taken);
  }, UNREAD_RECHECK_MS);
  const giveUp = setTimeout(() => {
    stop();
    if (waiting.some(pipe => !isClosed(pipe))) retainGroup();
  }, UNREAD_LIMIT_MS);
  recheck.unref();
  giveUp.unref();
}
