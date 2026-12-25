import { promises as fs } from 'node:fs';
import path from 'node:path';
import { HELD_LOGIN_RESOLUTION, heldLogin } from './scratch-held-login.js';
import { RuntimeDisposalFailure } from './disposal-failure.js';
import { ensureOwnedPrivateDirectory } from '../util/private-unix-socket.js';
import { createPrivateTempDir, ensureSecureDir, SecureDirModeError } from '../util/secure-dir.js';

export class ScratchRootPathError extends Error {
  constructor(reason: string) {
    super(`DaemonConfig.storage.scratchRoot ${reason}`);
    this.name = 'ScratchRootPathError';
  }
}

/** Resources owned by one execution. release() is part of its disposal receipt. */
export interface ExecutionScratch {
  readonly token: string;
  readonly sdkDir: string;
  readonly runtimeDir: string;
  readonly env: Readonly<{ TMPDIR: string; TEMP: string; TMP: string }>;
  release(): Promise<void>;
}

/** Sequential numeric execution directory names under `<scratchRoot>/exec/<n>`. */
export const EXECUTION_SCRATCH_TOKEN = /^[1-9][0-9]*$/u;

/** Path rules of `platform`, so a layout for another platform computes the same bytes on any host. */
function platformPath(platform: NodeJS.Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix;
}

/** sockaddr_un.sun_path size, including the terminating NUL. Windows has no limit. */
const SOCKET_PATH_MAXIMUM: Partial<Record<NodeJS.Platform, number>> = { darwin: 104, linux: 108 };
// A runtime binds under exec/<n>/runtime; reserve 12 bytes for the numeric slot, 16 for the socket name, and one NUL.
const SOCKET_SUFFIX_BYTES = Buffer.byteLength(path.join('/', 'exec', '0'.repeat(12), 'runtime')) + 17;

/**
 * The runtime Unix socket budget of a scratch root (#493): its byte length
 * and, where the platform bounds `sun_path`, the longest root that still fits.
 */
export function scratchRootSocketBudget(root: string, platform: NodeJS.Platform = process.platform): { readonly bytes: number; readonly maximumBytes?: number } {
  const maximum = SOCKET_PATH_MAXIMUM[platform];
  const bytes = Buffer.byteLength(platformPath(platform).resolve(root));
  return maximum === undefined ? { bytes } : { bytes, maximumBytes: maximum - SOCKET_SUFFIX_BYTES };
}

export function validateScratchRoot(root: string, platform: NodeJS.Platform = process.platform): string {
  if (typeof root !== 'string' || !path.isAbsolute(root) || /[\0\r\n]/u.test(root)) throw new ScratchRootPathError('must be an absolute, single-line path');
  const resolved = path.resolve(root);
  const { bytes, maximumBytes } = scratchRootSocketBudget(resolved, platform);
  if (maximumBytes !== undefined && bytes > maximumBytes) {
    throw new ScratchRootPathError(`(${resolved}) is too long for runtime Unix sockets: ${bytes} bytes, ${platform} allows at most ${maximumBytes}; configure a shorter private root with no symbolic-link ancestors`);
  }
  return resolved;
}

/**
 * The root used when the Host configures none: `<storeDir>/tmp` under the
 * device store lock. Fails closed when `<storeDir>/tmp` exceeds the platform's
 * runtime Unix socket path budget instead of inventing a second root.
 */
export function defaultScratchRoot(storeDir: string, platform: NodeJS.Platform = process.platform): string {
  return validateScratchRoot(path.join(path.resolve(storeDir), 'tmp'), platform);
}

/**
 * Reject aliases before changing permissions or deleting anything. With
 * `ownedLeaf`, a leaf another user created first (a root in a shared directory
 * such as /tmp) is refused before any permission change.
 */
export async function privateDirectory(directory: string, options: { ownedLeaf?: boolean } = {}): Promise<void> {
  const absolute = path.resolve(directory);
  let ancestor = path.parse(absolute).root;
  for (const component of absolute.slice(ancestor.length).split(path.sep).filter(Boolean)) {
    ancestor = path.join(ancestor, component);
    const stat = await fs.lstat(ancestor).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (stat !== undefined && (!stat.isDirectory() || stat.isSymbolicLink())) {
      throw new ScratchRootPathError(`(${absolute}) contains a non-directory or symbolic link`);
    }
  }
  if (options.ownedLeaf && process.geteuid !== undefined) {
    await ensureOwnedPrivateDirectory(absolute, (code, _ownerUid, cause) => code === 'private_dir_mode' ? new SecureDirModeError(absolute, cause)
      : new ScratchRootPathError(code === 'private_dir_foreign_owner' ? `(${absolute}) is owned by another user` : `(${absolute}) contains a non-directory or symbolic link`));
  }
  await ensureSecureDir(absolute);
}

/**
 * Per-device execution scratch directory owner under `<scratchRoot>/exec/<n>`.
 * Protected by the daemon's store owner lease; `open()` clears stale execution
 * directories left by earlier runs (preserving any held Grok login).
 */
export class ScratchRoot {
  readonly root: string;
  private readonly live = new Set<string>();
  private nextId = 0;
  readonly clock: () => Date;

  constructor(root: string, clock: () => Date = () => new Date()) {
    this.root = validateScratchRoot(root);
    this.clock = clock;
  }

  isLive(token: string): boolean { return this.live.has(token); }

  /**
   * Validates the scratch root under the device lock and clears leftover
   * execution directories from prior runs (preserving any held Grok login).
   */
  async open(): Promise<void> {
    await privateDirectory(this.root, { ownedLeaf: true });
    const execDir = path.join(this.root, 'exec');
    const stat = await fs.lstat(execDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (stat === undefined) return;
    await privateDirectory(execDir, { ownedLeaf: true });
    for (const entry of await fs.readdir(execDir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) {
        throw new ScratchRootPathError(`(${this.root}) contains a non-directory or symbolic link`);
      }
      if (!entry.isDirectory() || !EXECUTION_SCRATCH_TOKEN.test(entry.name)) continue;
      if (this.live.has(entry.name)) continue;
      const entryPath = path.join(execDir, entry.name);
      if (await heldLogin(entryPath) !== undefined) continue;
      await fs.rm(entryPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  }

  abandon(token: string): void { this.live.delete(token); }

  async create(): Promise<ExecutionScratch> {
    await privateDirectory(this.root, { ownedLeaf: true });
    const execDir = path.join(this.root, 'exec');
    await privateDirectory(execDir, { ownedLeaf: true });
    let token: string;
    let directory: string;
    for (;;) {
      token = String(++this.nextId);
      directory = path.join(execDir, token);
      try {
        await fs.mkdir(directory, { mode: 0o700 });
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw error;
      }
    }
    this.live.add(token);
    const sdkDir = path.join(directory, 'sdk');
    const runtimeDir = path.join(directory, 'runtime');
    try {
      await fs.mkdir(sdkDir, { mode: 0o700 });
      await fs.mkdir(runtimeDir, { mode: 0o700 });
      const createdAt = this.clock();
      await fs.utimes(directory, createdAt, createdAt);
    } catch (error) {
      this.live.delete(token);
      throw error;
    }
    let released = false;
    let inFlight: Promise<void> | undefined;
    const release = (): Promise<void> => {
      if (released) return Promise.resolve();
      return inFlight ??= (async () => {
        try {
          await privateDirectory(directory);
          // Kept for retention: its sweeps report the held login on every pass and reclaim the execution once it is gone.
          const held = await heldLogin(directory);
          if (held !== undefined) {
            this.live.delete(token);
            throw new RuntimeDisposalFailure({ stage: 'cleanup', reason: `grok wrote a login over the linked auth.json; the SDK kept the execution scratch and holds the login at ${held}; ${HELD_LOGIN_RESOLUTION}` });
          }
          await fs.rm(sdkDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
          await fs.rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
          released = true;
          this.live.delete(token);
        } catch (cause) {
          if (cause instanceof RuntimeDisposalFailure) throw cause;
          throw new RuntimeDisposalFailure({ stage: 'cleanup', reason: 'execution scratch disposal did not complete' }, { cause });
        }
      })().finally(() => { inFlight = undefined; });
    };
    return Object.freeze({ token, sdkDir, runtimeDir, env: Object.freeze({ TMPDIR: runtimeDir, TEMP: runtimeDir, TMP: runtimeDir }), release });
  }
}

/** Standalone adapter Hosts own this root exclusively and await release(). */
export function createExecutionScratch(options: { root: string; clock?: () => Date }): Promise<ExecutionScratch> {
  return new ScratchRoot(options.root, options.clock).create();
}

export async function createDaemonScratch(storeDir: string, kind: 'diag' | 'credential' | 'prepare'): Promise<string> {
  const root = path.join(storeDir, 'tmp', 'daemon');
  await privateDirectory(root);
  return createPrivateTempDir(root, `${kind}-`);
}
