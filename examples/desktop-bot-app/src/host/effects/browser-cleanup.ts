/**
 * On POSIX agent-browser's daemon calls setsid(), so killing the runner cannot reach it. Route close through
 * agent-browser's CLI with the shared session's private socket directory. Remove that runtime only once its
 * socket has disappeared. On Windows the runner's kill-on-close Job Object owns the whole process tree.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { rm, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { SHARED_BROWSER_SESSION, browserRuntimePaths } from '../../effects/private-dir.ts';
import { backendEnvironment } from '../../effects/runner/environment.ts';

/** Default bounded wait for `agent-browser close` and socket removal before leaving the daemon running. */
export const BROWSER_CLEANUP_GRACE_MS = 2_000;
const POLL_MS = 25;

export interface CleanupBrowserSessionOptions {
  readonly session: string;
  readonly runtimeDir: string;
  /** Absolute path of the registered `agent-browser` executable. When omitted, live sockets are left alone. */
  readonly executable?: string;
  /** The shared browser's `stateDir`, when known; defaults to `runtimeDir` so `HOME` never points at the user's home. */
  readonly stateDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  /** Bounded wait for `agent-browser close` and socket removal; tests shorten this. */
  readonly graceMs?: number;
}

export interface BrowserSessionCleanupResult {
  readonly closeSent: boolean;
  readonly removed: boolean;
}

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function privateDirState(dir: string, uid: number): 'missing' | 'ok' | 'unsafe' {
  let stat;
  try {
    stat = lstatSync(dir);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unsafe';
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return 'unsafe';
  if (stat.uid !== uid || (stat.mode & 0o077) !== 0) return 'unsafe';
  return 'ok';
}

function subpathChainState(base: string, segments: readonly string[], uid: number): 'missing' | 'ok' | 'unsafe' {
  let current = base;
  for (const segment of segments) {
    current = path.join(current, segment);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unsafe';
    }
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== uid) return 'unsafe';
  }
  return 'ok';
}

function socketState(file: string, uid: number): 'missing' | 'ok' | 'unsafe' {
  let stat;
  try {
    stat = lstatSync(file);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unsafe';
  }
  return !stat.isSymbolicLink() && stat.isSocket() && stat.uid === uid ? 'ok' : 'unsafe';
}

/**
 * Invokes `agent-browser`'s own CLI `close` command with the session's allowlisted environment, bounded by `timeoutMs`.
 * Never parses tool output in the Host (`stdio: 'ignore'`).
 */
function invokeAgentBrowserClose(options: {
  readonly executable: string;
  readonly session: string;
  readonly runtimeDir: string;
  readonly stateDir?: string;
  readonly platform: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
}): Promise<'exited' | 'timeout' | 'spawn_error'> {
  const { socketDir, tmpDir } = browserRuntimePaths(options.runtimeDir, options.session);
  const env = backendEnvironment({
    stateDir: options.stateDir ?? options.runtimeDir,
    platform: options.platform,
    ...(options.env === undefined ? {} : { source: options.env }),
    set: {
      AGENT_BROWSER_SOCKET_DIR: socketDir,
      AGENT_BROWSER_SESSION: options.session,
      AGENT_BROWSER_NAMESPACE: options.session,
      ...(options.platform === 'win32' ? {} : { TMPDIR: tmpDir }),
    },
  });
  return new Promise(resolve => {
    let settled = false;
    let child: ChildProcess;
    const done = (outcome: 'exited' | 'timeout' | 'spawn_error') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    try {
      child = spawn(options.executable, ['--session', options.session, '--namespace', options.session, 'close'], {
        cwd: options.runtimeDir,
        env,
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch {
      resolve('spawn_error');
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      done('timeout');
    }, Math.max(1, options.timeoutMs));
    timer.unref();
    child.once('error', () => done('spawn_error'));
    child.once('exit', () => done('exited'));
  });
}

/** Removes `dir` only when it is a verified private directory owned by this user and already empty. */
export async function removeEmptyPrivateRuntimeRoot(runtimeRoot: string | undefined, platform: NodeJS.Platform = process.platform): Promise<void> {
  if (platform === 'win32' || runtimeRoot === undefined) return;
  const uid = process.getuid?.();
  if (uid === undefined || privateDirState(runtimeRoot, uid) !== 'ok') return;
  await rmdir(runtimeRoot).catch(() => undefined);
}

export function browserRuntimeExists(dir: string): boolean {
  try { lstatSync(dir); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Asks `agent-browser` to close one owned POSIX session under this Host's verified `0700` `runtimeRoot`, waits briefly
 * for its socket to disappear, and removes `runtimeDir` only once the socket is gone. Leaves unsafe/foreign directories
 * untouched, including the runtime of a daemon that does not answer.
 */
export async function cleanupBrowserSession(options: CleanupBrowserSessionOptions): Promise<BrowserSessionCleanupResult> {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32') return { closeSent: false, removed: false };
  if (options.session !== SHARED_BROWSER_SESSION) return { closeSent: false, removed: false };
  const uid = process.getuid?.();
  if (uid === undefined) return { closeSent: false, removed: false };

  const parentDir = path.dirname(options.runtimeDir);
  if (privateDirState(parentDir, uid) !== 'ok' || privateDirState(options.runtimeDir, uid) !== 'ok') {
    return { closeSent: false, removed: false };
  }

  const paths = browserRuntimePaths(options.runtimeDir, options.session);
  const runState = subpathChainState(options.runtimeDir, ['s', 'namespaces', options.session, 'run'], uid);
  if (runState === 'unsafe') return { closeSent: false, removed: false };

  let closeSent = false;
  if (runState === 'ok') {
    const sock = socketState(paths.socketPath, uid);
    if (sock === 'unsafe') return { closeSent: false, removed: false };
    if (sock === 'ok') {
      if (!options.executable) return { closeSent: false, removed: false };
      const graceMs = options.graceMs ?? BROWSER_CLEANUP_GRACE_MS;
      const deadline = Date.now() + graceMs;
      const outcome = await invokeAgentBrowserClose({
        executable: options.executable,
        session: options.session,
        runtimeDir: options.runtimeDir,
        ...(options.stateDir === undefined ? {} : { stateDir: options.stateDir }),
        platform,
        ...(options.env === undefined ? {} : { env: options.env }),
        timeoutMs: graceMs,
      });
      if (outcome === 'spawn_error') return { closeSent: false, removed: false };
      closeSent = true;
      while (socketState(paths.socketPath, uid) === 'ok' && Date.now() < deadline) {
        await delay(Math.min(POLL_MS, Math.max(1, deadline - Date.now())));
      }
      if (socketState(paths.socketPath, uid) !== 'missing') {
        return { closeSent, removed: false };
      }
    }
  }

  if (privateDirState(parentDir, uid) === 'ok' && privateDirState(options.runtimeDir, uid) === 'ok') {
    await rm(options.runtimeDir, { recursive: true, force: true });
    return { closeSent, removed: true };
  }
  return { closeSent, removed: false };
}
