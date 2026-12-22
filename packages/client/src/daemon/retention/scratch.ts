import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { acquirePathMutationGate } from '../../util/path-mutation-gate.js';
import { promises as fs, realpathSync } from 'node:fs';
import path from 'node:path';
import { HELD_LOGIN_RESOLUTION, heldLogin } from '../../adapters/grok/held-login.js';
import { RuntimeDisposalFailure } from '../../runtime-failure.js';
import { atomicWriteFile } from '../../util/atomic-write.js';
import { ensureOwnedPrivateDirectory } from '../../util/private-unix-socket.js';
import { createPrivateTempDir, ensureSecureDir, SecureDirModeError } from '../../util/secure-dir.js';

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

/** Path rules of `platform`, so a layout for another platform computes the same bytes on any host. */
function platformPath(platform: NodeJS.Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix;
}

/** sockaddr_un.sun_path size, including the terminating NUL. Windows has no limit. */
const SOCKET_PATH_MAXIMUM: Partial<Record<NodeJS.Platform, number>> = { darwin: 104, linux: 108 };
// A runtime binds under exec/<token>/runtime; reserve 16 bytes for its socket name and one NUL.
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
 * The root used when the Host configures none. `<storeDir>/tmp` keeps scratch
 * beside the store it serves. An application-data storeDir is often too long
 * for runtime sockets, so that case moves to a fixed short root keyed by a
 * canonical storeDir hash, as `storeMutexEndpoint` does. Not `os.tmpdir()`: it varies
 * with the environment, and on macOS it resolves through a symlink to a path
 * past the budget. The macOS literal is `/private/tmp` because `/tmp` is a
 * symlink there and {@link privateDirectory} rejects symbolic-link ancestors.
 */
export function defaultScratchRoot(storeDir: string, platform: NodeJS.Platform = process.platform): string {
  const natural = path.join(path.resolve(storeDir), 'tmp');
  if (SOCKET_PATH_MAXIMUM[platform] === undefined) return natural;
  // All aliases of a long store must select its fixed root. A long alias of a
  // short store must fail validation instead of selecting a second root.
  // Keep the natural path lexical so retention uses the configured namespace.
  return shortScratchRoot(canonicalStore(storeDir), platform) ?? validateScratchRoot(natural, platform);
}

/**
 * The #493 placement rule, without filesystem access: the fixed short root
 * for a store whose `<store>/tmp` exceeds the runtime socket budget, or
 * `undefined` when `<store>/tmp` fits or the platform has no limit.
 * {@link defaultScratchRoot} passes the canonical store; `resolveHostLayout`
 * passes the lexical recommended store.
 */
export function shortScratchRoot(store: string, platform: NodeJS.Platform): string | undefined {
  const maximum = SOCKET_PATH_MAXIMUM[platform];
  if (maximum === undefined) return undefined;
  const rules = platformPath(platform);
  if (Buffer.byteLength(rules.join(store, 'tmp')) + SOCKET_SUFFIX_BYTES <= maximum) return undefined;
  const identity = createHash('sha256').update(store).digest('hex').slice(0, 16);
  return rules.join(platform === 'darwin' ? '/private/tmp' : '/tmp', `byok-scratch-${identity}`);
}

/**
 * The store identity `ScratchRoot.open()` and the owner lease use, so every
 * alias of a long store selects one fixed root. A store that does not exist yet
 * resolves through its deepest existing ancestor.
 */
function canonicalStore(storeDir: string): string {
  const missing: string[] = [];
  let current = path.resolve(storeDir);
  for (;;) {
    try { return path.join(realpathSync.native(current), ...missing); }
    catch (error) {
      const parent = path.dirname(current);
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === current) throw error;
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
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

const STORE_SCRATCH_CLAIM_FILENAME = 'scratch-owner.json';
const EXECUTION_TOKEN = /^[a-f0-9]{12}$/u;

interface StoreScratchClaim {
  readonly version: 1;
  readonly store: string;
  readonly root: string;
}

async function readStoreScratchClaim(store: string, scratchRoot: string): Promise<StoreScratchClaim | undefined> {
  const file = path.join(store, STORE_SCRATCH_CLAIM_FILENAME);
  const stat = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (stat === undefined) return undefined;
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) {
    throw new ScratchRootPathError(`(${scratchRoot}) has invalid store ownership record at ${file}`);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(await fs.readFile(file, 'utf8')); }
  catch { throw new ScratchRootPathError(`(${scratchRoot}) has malformed store ownership record at ${file}`); }
  if (parsed === null || typeof parsed !== 'object') {
    throw new ScratchRootPathError(`(${scratchRoot}) has invalid store ownership record at ${file}`);
  }
  const record = parsed as { version?: unknown; store?: unknown; root?: unknown };
  if (record.version !== 1 || typeof record.store !== 'string' || typeof record.root !== 'string') {
    throw new ScratchRootPathError(`(${scratchRoot}) has invalid store ownership record at ${file}`);
  }
  return { version: 1, store: record.store, root: record.root };
}

async function writeStoreScratchClaim(store: string, root: string): Promise<void> {
  await atomicWriteFile(
    path.join(store, STORE_SCRATCH_CLAIM_FILENAME),
    JSON.stringify({ version: 1, store, root }),
    { mode: 0o600, fsync: true },
  );
}

async function assertRecoverableExecDirectory(root: string): Promise<void> {
  const execDir = path.join(root, 'exec');
  const execStat = await fs.lstat(execDir);
  if (!execStat.isDirectory() || execStat.isSymbolicLink()) {
    throw new ScratchRootPathError(`(${root}) contains a non-directory or symbolic link`);
  }
  const uid = process.geteuid?.();
  if (uid !== undefined && execStat.uid !== uid) {
    throw new ScratchRootPathError(`(${root}) is owned by another user`);
  }
  const directory = await fs.opendir(execDir);
  try {
    for (let entry = await directory.read(); entry !== null; entry = await directory.read()) {
      const childStat = await fs.lstat(path.join(execDir, entry.name));
      if (childStat.isSymbolicLink()) {
        throw new ScratchRootPathError(`(${root}) contains a non-directory or symbolic link`);
      }
      if (uid !== undefined && childStat.uid !== uid) {
        throw new ScratchRootPathError(`(${root}) is owned by another user`);
      }
      if (!childStat.isDirectory() || !EXECUTION_TOKEN.test(entry.name)) {
        throw new ScratchRootPathError(`(${root}) contains unowned artifacts`);
      }
    }
  } finally {
    await directory.close();
  }
}

/** Internal lifecycle owner; the daemon protects it with its store lease. */
const standaloneOwner = randomUUID();
export class ScratchRoot {
  readonly root: string;
  private readonly live = new Set<string>();
  private store?: string;
  readonly clock: () => Date;
  constructor(root: string, clock: () => Date = () => new Date()) {
    this.root = validateScratchRoot(root);
    this.clock = clock;
  }
  isLive(token: string): boolean { return this.live.has(token); }
  async open(storeDir: string): Promise<void> {
    const store = await fs.realpath(storeDir);
    await this.claim({ kind: 'store', identity: store });
    this.store = store;
  }
  private async claim(owner: { kind: 'store' | 'standalone'; identity: string }): Promise<void> {
    await privateDirectory(this.root, { ownedLeaf: true });
    const gate = await acquirePathMutationGate({ scope: 'store', targetPath: this.root }, { waitMs: 1_000 });
    try {
      const file = path.join(this.root, 'owner.json');
      const stat = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return undefined; throw error; });
      const realRoot = owner.kind === 'store' ? await fs.realpath(this.root) : undefined;
      const isShortRoot = realRoot !== undefined && shortScratchRoot(owner.identity, process.platform) === realRoot;
      if (stat !== undefined) {
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) {
          throw new ScratchRootPathError(`(${this.root}) has invalid ownership metadata`);
        }
        let existing: { version?: unknown; kind?: unknown; identity?: unknown };
        try { existing = JSON.parse(await fs.readFile(file, 'utf8')); }
        catch { throw new ScratchRootPathError(`(${this.root}) has malformed ownership metadata`); }
        if (existing === null || typeof existing !== 'object') {
          throw new ScratchRootPathError(`(${this.root}) has invalid ownership metadata`);
        }
        if (existing.version !== 1 || existing.kind !== owner.kind || existing.identity !== owner.identity) {
          throw new ScratchRootPathError(`(${this.root}) belongs to another owner`);
        }
        if (isShortRoot) {
          const claim = await readStoreScratchClaim(owner.identity, this.root);
          if (claim?.store !== owner.identity || claim?.root !== realRoot) {
            await writeStoreScratchClaim(owner.identity, realRoot);
          }
        }
      } else {
        // The store lease already proves ownership of its own tmp namespace.
        // An external root without provenance must be empty before it can be claimed,
        // unless this store recorded a claim to its canonical short root and only
        // owned SDK execution directories remain after OS temp cleanup reaped owner.json.
        const relativeToStore = realRoot === undefined ? undefined : path.relative(owner.identity, realRoot);
        const externalToStore = relativeToStore !== undefined && (relativeToStore === '' || relativeToStore === '..'
          || relativeToStore.startsWith(`..${path.sep}`) || path.isAbsolute(relativeToStore));
        const storeClaim = isShortRoot ? await readStoreScratchClaim(owner.identity, this.root) : undefined;
        let recoverExec = false;
        if (externalToStore) {
          const directory = await fs.opendir(this.root);
          let firstName: string | undefined;
          let hasSecond = false;
          try {
            const first = await directory.read();
            if (first !== null) {
              firstName = first.name;
              hasSecond = await directory.read() !== null;
            }
          } finally {
            await directory.close();
          }
          if (firstName !== undefined) {
            if (!isShortRoot || storeClaim?.store !== owner.identity || storeClaim?.root !== realRoot || hasSecond || firstName !== 'exec') {
              throw new ScratchRootPathError(`(${this.root}) contains unowned artifacts`);
            }
            await assertRecoverableExecDirectory(this.root);
            recoverExec = true;
          }
        }
        if (recoverExec) await privateDirectory(path.join(this.root, 'exec'), { ownedLeaf: true });
        await atomicWriteFile(file, JSON.stringify({ version: 1, ...owner }), { mode: 0o600, fsync: true });
        if (isShortRoot && (storeClaim?.store !== owner.identity || storeClaim?.root !== realRoot)) {
          await writeStoreScratchClaim(owner.identity, realRoot);
        }
      }
    } finally { await gate.release(); }
  }
  abandon(token: string): void { this.live.delete(token); }
  async create(): Promise<ExecutionScratch> {
    await this.claim(this.store === undefined ? { kind: 'standalone', identity: standaloneOwner } : { kind: 'store', identity: this.store });
    await privateDirectory(path.join(this.root, 'exec'), { ownedLeaf: true });
    const token = randomBytes(6).toString('hex');
    const directory = path.join(this.root, 'exec', token);
    await fs.mkdir(directory, { mode: 0o700 });
    this.live.add(token);
    const sdkDir = path.join(directory, 'sdk');
    const runtimeDir = path.join(directory, 'runtime');
    try {
      await fs.mkdir(sdkDir, { mode: 0o700 });
      await fs.mkdir(runtimeDir, { mode: 0o700 });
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
          await atomicWriteFile(path.join(directory, 'released'), this.clock().toISOString(), { mode: 0o600, fsync: true });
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
