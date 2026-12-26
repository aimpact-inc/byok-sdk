import { spawn, type SpawnOptions, type ChildProcess } from 'node:child_process';
import {
  assertNoNulSpawnInput,
  resolveSystemTool,
  spawnStartError,
  systemExecutable,
} from '../system-tool.js';
import { disposeOwnedProcessTree, withOwnedProcessTree } from '../adapters/process-tree.js';
import { COMMAND_TIMEOUT_MS, PlatformCommandTimeoutError, stopRoot } from '../util/command-timeouts.js';
import type { RunResult, Runner } from '../util/exec-runner.js';
import { cmdQuote } from './service-unit.js';

/**
 * Runs `executable` directly (never a shell) as the root of an owned process
 * tree and resolves with its exit code and output, whatever the code. It
 * rejects when the executable cannot start, ends on a signal or prints more
 * than 1 MiB. NUL input (including cwd) is refused before spawn. Start failures
 * retain only a trusted string code and fixed message; no original cause or input.
 * After `timeoutMs` it stops the tree with
 * `disposeOwnedProcessTree` (SIGTERM, then SIGKILL; `taskkill /T /F` on
 * Windows) and rejects with {@link PlatformCommandTimeoutError}, whose
 * `exitConfirmed` is true only when that cleanup proved the tree gone within
 * the `disposal` bound. A cleanup that fails (taskkill cannot start, the
 * process table cannot be read, a process outlives SIGKILL) or does not
 * settle in time is unconfirmed, with any cleanup failure as `cause`.
 * On POSIX the cleanup reads the process table with synchronous `ps` runs,
 * which block the event loop. Each is SIGKILLed after 2 s and a disposal
 * makes at most 3 (6 s; `PROCESS_COMMAND_TIMEOUT_MS` in process-tree, #2105),
 * within the `disposal` bound, so a run settles at most `timeoutMs` plus
 * the `disposal` bound plus one `ps` limit (a read that straddles that
 * bound) after it starts. Residual: a `ps` stuck in uninterruptible kernel
 * sleep outlives SIGKILL, and `spawnSync` still waits for it. `platform`
 * and `spawnFn` are the cleanup's test seams.
 */
export function runBounded(
  executable: string,
  args: readonly string[],
  timeoutMs: number,
  { cwd, platform, spawnFn }: { cwd?: string; platform?: NodeJS.Platform; spawnFn?: typeof spawn } = {},
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    assertNoNulSpawnInput(executable, args, process.env, cwd);
    let child: ChildProcess;
    try { child = spawn(executable, args, withOwnedProcessTree({ cwd, stdio: ['ignore', 'pipe', 'pipe'] as const, windowsHide: true })); }
    catch (error) { reject(spawnStartError(error)); return; }
    const output: [Buffer[], Buffer[]] = [[], []];
    let bytes = 0;
    let closed = false;
    let failure: Error | undefined;
    const closing = new Promise<void>((done) => child.once('close', () => done()));
    const fail = (error: Error): void => {
      failure ??= error;
      clearTimeout(timer);
    };
    const stop = (error?: Error): void => {
      if (failure !== undefined || closed) return;
      fail(error ?? new Error());
      let cause: unknown;
      let bound: NodeJS.Timeout | undefined;
      void Promise.race([
        disposeOwnedProcessTree({ child, label: executable, isClosed: () => closed, waitClosed: () => closing, platform, spawnFn }).then(
          () => true,
          (disposal: unknown) => ((cause = disposal), false),
        ),
        new Promise<false>((settle) => (bound = setTimeout(() => settle(false), COMMAND_TIMEOUT_MS.disposal))),
      ]).then((exitConfirmed) => {
        clearTimeout(bound);
        reject(error ?? new PlatformCommandTimeoutError(`${executable} timed out`, exitConfirmed, { cause }));
      });
    };
    const collect = (index: 0 | 1) => (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 1024 * 1024) stop(new Error(`${executable} printed more than 1 MiB`));
      else output[index].push(chunk);
    };
    child.stdout?.on('data', collect(0));
    child.stderr?.on('data', collect(1));
    const timer = setTimeout(() => stop(), timeoutMs);
    child.once('error', (error) => {
      if (failure !== undefined) return;
      const sanitized = spawnStartError(error);
      fail(sanitized);
      reject(sanitized);
    });
    void closing.then(() => {
      closed = true;
      if (failure !== undefined) return;
      clearTimeout(timer);
      if (child.exitCode === null) reject(new Error(`${executable} ended on a signal`));
      else resolve({ code: child.exitCode, stdout: Buffer.concat(output[0]).toString('utf8'), stderr: Buffer.concat(output[1]).toString('utf8') });
    });
  });
}

/**
 * The real {@link Runner}: {@link runBounded} at the `platform` bound. A bare
 * `command` is a system tool and starts from its trusted location, never
 * from `PATH`; one that has none rejects with `SystemToolUnavailableError`
 * (`@byok-sdk/core/system-tool`, #1304). Every command it runs is a native
 * executable, never a `.cmd`/`.bat` script, which Windows cannot start
 * without a shell.
 */
export const defaultRunner: Runner = async (command, args) => runBounded(systemExecutable(command), args, COMMAND_TIMEOUT_MS.platform);

/**
 * Runs the unit the way Explorer does; the launcher it starts outlives this
 * process. After the `launch` bound only the unit's own
 * `cmd` is terminated, never its tree: the launcher `start` made is that
 * `cmd`'s child and is the service itself. The rejection then means the
 * launcher may or may not be running; `start()` and `status()` ask the
 * launcher query again. A `cmd` whose exit is not confirmed may still start
 * one (`exitConfirmed: false`). `spawnCmd` is a test seam.
 *
 * @internal
 */
export function launchUnit(unitPath: string, spawnCmd = (args: string[], options: SpawnOptions) => spawn(resolveSystemTool('cmd'), args, options)): Promise<void> {
  return new Promise((resolve, reject) => {
    // cmd /c strips the outer pair of quotes, leaving the quoted path.
    const child = spawnCmd(['/d', '/c', `"${cmdQuote(unitPath)}"`], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void stopRoot(child, unitPath).then(reject);
    }, COMMAND_TIMEOUT_MS.launch);
    child.on('error', (error) => {
      // After the bound, a kill() failure is stopRoot's unconfirmed exit, not this launch's error.
      if (timedOut) return;
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code) => {
      if (timedOut) return;
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`Startup unit ${unitPath} exited ${code}`));
    });
  });
}
