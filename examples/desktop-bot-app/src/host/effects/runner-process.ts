/**
 * One `byok-effects-runner` child (ADR-058 D3): the Host executable re-entered under the runner's argv command, in a
 * process group of its own, speaking the JSON-lines wire of `src/effects/protocol.ts`. This file frames and checks the
 * lines and ends the group; the session (`sessions.ts`) owns what each message means.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import type { OwnedTreeJob } from '@byok-sdk/platform';
import { resolveSystemTool } from '@byok-sdk/platform';
import { runnerToHostSchema, RUNNER_LINE_MAX_BYTES, type HostToRunner, type RunnerToHost } from '../../effects/protocol.ts';

/** How the Host starts the runner: its own executable (and entry, in dev), then the runner's argv command. */
export interface RunnerCommand {
  readonly command: string;
  readonly args: readonly string[];
}

/**
 * The only variables a runner inherits. The runner holds no key (ADR-058 D5, D7), so this is an allowlist, not the Host's
 * `FOREIGN_RUNTIME_VARIABLES` denylist: a provider key or token in the Host environment never reaches it. What is left
 * is what a process needs to find system libraries, a display and a temp dir; the runner points the backend's own HOME
 * and TMPDIR at the session's `stateDir`.
 */
export const RUNNER_ENVIRONMENT = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TMPDIR',
  'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR',
  'SystemRoot', 'windir', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'PATHEXT', 'ComSpec',
] as const;

/** The runner's environment: the allowlisted variables of `source`. Windows names match case-insensitively. */
export function runnerEnvironment(source: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const allowed = new Set<string>(platform === 'win32' ? RUNNER_ENVIRONMENT.map(name => name.toUpperCase()) : RUNNER_ENVIRONMENT);
  return Object.fromEntries(Object.entries(source).filter(([name, value]) =>
    value !== undefined && allowed.has(platform === 'win32' ? name.toUpperCase() : name)));
}

export interface RunnerProcessOptions {
  /** One checked message from the runner. */
  onMessage(message: RunnerToHost): void;
  /** A line that is not JSON, not a runner message, or longer than `lineMaxBytes`. The session ends the runner. */
  onMalformed(reason: string): void;
  /** The runner process exited (its group may still hold backend processes until {@link RunnerProcess.kill}). */
  onExit(reason: string): void;
  /** Defaults to RUNNER_LINE_MAX_BYTES; the tests lower it. */
  readonly lineMaxBytes?: number;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  /** Windows: SDK native asset root holding koffi.node (`resolveSdkHosting().daemon.nativeAssetRoot`). */
  readonly nativeAssetRoot?: string;
  /** Windows DI seam for the kill-on-close Job Object; defaults to `@byok-sdk/client/adapters`'s `assignOwnedProcessToJob`. */
  readonly jobObject?: { assign(pid: number): Promise<OwnedTreeJob> };
  /** POSIX DI seam for group signalling in tests; defaults to `process.kill`. */
  readonly posixKill?: (pid: number, signal: NodeJS.Signals) => void;
  /** POSIX DI seam for checking whether a group still holds a live non-zombie member after `EPERM`; defaults to {@link readPosixGroupLive}. */
  readonly posixGroupLive?: (pgid: number) => boolean;
}

/**
 * Reads POSIX `(pid, pgid, stat)` rows via `/bin/ps` and reports whether `pgid` still holds any live (non-zombie)
 * member. Throws if the snapshot is unavailable or malformed so callers fail closed.
 */
export function readPosixGroupLive(pgid: number): boolean {
  const output = execFileSync('/bin/ps', ['-eo', 'pid=,pgid=,stat='], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C' },
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 2_000,
    killSignal: 'SIGKILL',
    maxBuffer: 16 * 1024 * 1024,
  });
  const rows = output.trim().split('\n').filter(Boolean).map(line => line.trim().split(/\s+/u));
  if (!rows.some(([pid]) => Number(pid) === process.pid)
    || rows.some(row => row.length !== 3 || row.slice(0, 2).some(value => !Number.isSafeInteger(Number(value)) || Number(value) < 0) || !row[2])) {
    throw new Error('invalid process group snapshot');
  }
  return rows.some(row => Number(row[1]) === pgid && !row[2]!.startsWith('Z'));
}

const NEWLINE = 0x0a;

/** Splits stdout into lines without holding more than `max` bytes of one line. */
function lineReader(max: number, line: (text: string) => void, overflow: () => void): (chunk: Buffer) => void {
  let pending: Buffer[] = [];
  let size = 0;
  let broken = false;
  return chunk => {
    if (broken) return;
    let start = 0;
    for (let index = chunk.indexOf(NEWLINE); index !== -1; index = chunk.indexOf(NEWLINE, start)) {
      const piece = chunk.subarray(start, index);
      if (size + piece.length > max) { broken = true; overflow(); return; }
      const text = (pending.length ? Buffer.concat([...pending, piece]) : piece).toString('utf8');
      pending = [];
      size = 0;
      start = index + 1;
      line(text);
      if (broken) return;
    }
    const rest = chunk.subarray(start);
    if (size + rest.length > max) { broken = true; overflow(); return; }
    if (rest.length) { pending.push(Buffer.from(rest)); size += rest.length; }
  };
}

/**
 * A spawned runner. On POSIX it leads its own process group (`detached`), so {@link kill} ends the runner and every
 * backend process still in that group (ADR-058 D5). On Windows {@link adopt} places the runner in its own
 * `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` Job Object (`@byok-sdk/client/adapters`'s `assignOwnedProcessToJob`) before `open` is
 * sent, so every backend process it starts (detached daemons and Chrome included) joins the job and dies when
 * {@link kill} closes the job handle or when the Host itself exits.
 */
export class RunnerProcess {
  readonly #child: ChildProcess;
  readonly #platform: NodeJS.Platform;
  readonly #nativeAssetRoot: string | undefined;
  readonly #jobObject: { assign(pid: number): Promise<OwnedTreeJob> } | undefined;
  readonly #posixKill: ((pid: number, signal: NodeJS.Signals) => void) | undefined;
  readonly #posixGroupLive: ((pgid: number) => boolean) | undefined;
  readonly exited: Promise<void>;
  #alive = true;
  #killed = false;
  #job: OwnedTreeJob | undefined;
  #jobReleased = false;
  #adopting: Promise<void> | undefined;

  constructor(command: RunnerCommand, options: RunnerProcessOptions) {
    this.#platform = options.platform ?? process.platform;
    this.#nativeAssetRoot = options.nativeAssetRoot;
    this.#jobObject = options.jobObject;
    this.#posixKill = options.posixKill;
    this.#posixGroupLive = options.posixGroupLive;
    const child = spawn(command.command, [...command.args], {
      stdio: ['pipe', 'pipe', 'inherit'], detached: this.#platform !== 'win32', windowsHide: true,
      env: options.env ?? runnerEnvironment(process.env, this.#platform),
    });
    this.#child = child;
    let failed = false;
    const malformed = (reason: string) => {
      if (failed) return;
      failed = true;
      options.onMalformed(reason);
    };
    child.stdout!.on('data', lineReader(options.lineMaxBytes ?? RUNNER_LINE_MAX_BYTES, text => {
      if (failed) return;
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        malformed('The runner wrote a line that is not JSON');
        return;
      }
      const parsed = runnerToHostSchema.safeParse(value);
      if (!parsed.success) {
        malformed(`The runner wrote an unknown message: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
        return;
      }
      options.onMessage(parsed.data as RunnerToHost);
    }, () => malformed('The runner wrote a line over the byte limit')));
    // A write to a runner that already exited fails here; the exit reports it.
    child.stdin!.on('error', () => {});
    this.exited = new Promise(resolve => {
      const done = (reason: string) => {
        if (!this.#alive) return;
        this.#alive = false;
        options.onExit(reason);
        resolve();
      };
      child.once('error', error => done(`The runner did not start: ${error.message}`));
      child.once('exit', (code, signal) => done(signal ? `The runner ended on ${signal}` : `The runner exited with code ${code}`));
    });
  }

  get alive(): boolean { return this.#alive; }
  get pid(): number | undefined { return this.#child.pid; }

  /**
   * Windows: assigns the runner to its own kill-on-close Job Object before `open` is sent, so every backend process it
   * spawns joins the job. Fails closed if assignment fails. POSIX uses its own process group (`detached`) and never
   * touches native bindings.
   */
  async adopt(): Promise<void> {
    if (this.#platform !== 'win32') return;
    if (this.#job !== undefined || this.#jobReleased) return;
    if (this.#adopting !== undefined) return this.#adopting;
    const pid = this.#child.pid;
    if (pid === undefined || this.#killed || !this.#alive) return;
    const assign = this.#jobObject
      ? this.#jobObject.assign(pid)
      : import('@byok-sdk/platform').then(({ assignOwnedProcessToJob }) =>
          assignOwnedProcessToJob(pid, this.#nativeAssetRoot === undefined ? undefined : { nativeAssetRoot: this.#nativeAssetRoot }));
    const pending = assign.then(job => {
      if (this.#killed) {
        this.#jobReleased = true;
        job.release();
        return;
      }
      this.#job = job;
    });
    this.#adopting = pending;
    try {
      await pending;
    } finally {
      if (this.#adopting === pending) this.#adopting = undefined;
    }
  }

  send(message: HostToRunner): void {
    if (this.#alive && this.#child.stdin!.writable) this.#child.stdin!.write(`${JSON.stringify(message)}\n`);
  }

  /**
   * Ends the runner and its whole group or Job Object. Safe to call after the runner exited: a POSIX group or Windows
   * Job Object may still hold backend processes after the runner itself left.
   */
  async kill(): Promise<void> {
    this.#killed = true;
    const pid = this.#child.pid;
    if (pid === undefined) {
      await this.exited;
      return;
    }
    if (this.#platform === 'win32') {
      await this.#adopting?.catch(() => undefined);
      if (this.#job !== undefined) {
        const job = this.#job;
        this.#job = undefined;
        this.#jobReleased = true;
        job.release();
      } else if (!this.#jobReleased && this.#alive) {
        await this.#killWin32Unassigned(pid);
      }
    } else {
      try {
        (this.#posixKill ?? process.kill)(-pid, 'SIGKILL');
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ESRCH') {
          // Process group is already gone.
        } else if (code === 'EPERM') {
          // On macOS (XNU), kill(-pgid, SIGKILL) can return EPERM when only zombie/exiting entries remain in pgid.
          // Verify quiescence via a validated ps snapshot; fail closed if any live member remains or the snapshot fails.
          let live: boolean;
          try {
            live = (this.#posixGroupLive ?? readPosixGroupLive)(pid);
          } catch {
            throw error;
          }
          if (live) throw error;
        } else {
          throw error;
        }
      }
    }
    await this.exited;
  }

  /** Fallback only when `kill` runs without a Job Object (e.g. `adopt` failed before `open` was sent). */
  async #killWin32Unassigned(pid: number): Promise<void> {
    if (process.platform !== 'win32') {
      try { this.#child.kill('SIGKILL'); } catch {}
      return;
    }
    let taskkill: string;
    try {
      taskkill = resolveSystemTool('taskkill');
    } catch {
      try { this.#child.kill('SIGKILL'); } catch {}
      return;
    }
    await new Promise<void>(resolve => {
      const killer = spawn(taskkill, ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true });
      killer.once('error', () => {
        try { this.#child.kill('SIGKILL'); } catch {}
        resolve();
      });
      killer.once('exit', () => resolve());
    });
  }
}
