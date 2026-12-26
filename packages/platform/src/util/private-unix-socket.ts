import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import path from 'node:path';

export const PRIVATE_SOCKET_FALLBACK_ROOT = '/tmp';
export const UNIX_SOCKET_PATH_SOFT_LIMIT = 100;
export const PRIVATE_SOCKET_FALLBACK_PREFIXES = { control: 'byok', storeMutex: 'byok-store-mutex' } as const;
// The effective uid keeps users on one host out of each other's fallback directories; only this user's are
// recognized for reclaim. It is the uid that owns what this process creates, as the ownership checks below compare.
const FALLBACK_UID = String(process.geteuid?.() ?? 'unknown');
const FALLBACK_LEAF = new RegExp(`^(${Object.values(PRIVATE_SOCKET_FALLBACK_PREFIXES).join('|')})-${FALLBACK_UID}-[0-9a-f]{16}$`);

export type PrivateDirectoryRefusalCode = 'private_dir_symlink' | 'private_dir_not_directory' | 'private_dir_foreign_owner' | 'private_dir_mode';

export class PrivateDirectoryRefusedError extends Error {
  constructor(
    public readonly code: PrivateDirectoryRefusalCode,
    public readonly path: string,
    public readonly processUid: number | undefined,
    public readonly ownerUid?: number,
    cause?: unknown,
  ) {
    const reason = code === 'private_dir_symlink' ? 'path is a symlink'
      : code === 'private_dir_not_directory' ? 'path is not a directory'
      : code === 'private_dir_mode' ? 'mode could not be set to 0700'
      : `directory is owned by uid ${ownerUid}, not process uid ${processUid}`;
    const advice = code === 'private_dir_mode'
      ? `the filesystem or a sandbox/MAC policy refused setting the mode; allow chmod on ${path}`
      : `remove ${path} if no byok process uses it, or shorten storeDir`;
    super(`refusing private directory "${path}": ${reason}; ${advice}`, cause === undefined ? undefined : { cause });
    this.name = 'PrivateDirectoryRefusedError';
  }
}

export class PrivateSocketPathError extends Error {
  readonly code = 'socket_path_not_socket';
  constructor(public readonly path: string) {
    super(`socket path "${path}" is not a socket; remove ${path} if no byok process uses it`);
    this.name = 'PrivateSocketPathError';
  }
}

export class PrivateSocketInUseError extends Error {
  readonly code = 'socket_in_use';
  constructor(public readonly path: string) {
    super(`socket is in use at "${path}"`);
    this.name = 'PrivateSocketInUseError';
  }
}

export class PrivateSocketModeError extends Error {
  readonly code = 'socket_mode';
  constructor(public readonly path: string, cause?: unknown) {
    super(`refusing socket "${path}": mode could not be set to 0600; the filesystem or a security policy denied chmod`, cause === undefined ? undefined : { cause });
    this.name = 'PrivateSocketModeError';
  }
}

export function privateSocketEndpoint(
  kind: keyof typeof PRIVATE_SOCKET_FALLBACK_PREFIXES,
  natural: string,
  identity16: string,
): string {
  if (!/^[0-9a-f]{16}$/.test(identity16)) throw new TypeError('private socket identity must be 16 lowercase hexadecimal digits');
  if (Buffer.byteLength(natural, 'utf8') <= UNIX_SOCKET_PATH_SOFT_LIMIT) return natural;
  return path.join(PRIVATE_SOCKET_FALLBACK_ROOT, `${PRIVATE_SOCKET_FALLBACK_PREFIXES[kind]}-${FALLBACK_UID}-${identity16}`, 'sock');
}

/** `refuse` lets a caller that owns its own error contract type the refusal; the checks are the same for every caller. */
export async function ensureOwnedPrivateDirectory(
  dir: string,
  refuse: (code: PrivateDirectoryRefusalCode, ownerUid?: number, cause?: unknown) => Error =
    (code, ownerUid, cause) => new PrivateDirectoryRefusedError(code, dir, process.geteuid?.(), ownerUid, cause),
): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    // Inspect existing non-directories below so they receive a typed refusal.
    if (error.code !== 'EEXIST' && error.code !== 'ENOTDIR') throw error;
  });
  const stat = await fs.lstat(dir);
  const uid = process.geteuid?.();
  if (stat.isSymbolicLink()) throw refuse('private_dir_symlink');
  if (!stat.isDirectory()) throw refuse('private_dir_not_directory');
  if (uid !== undefined && stat.uid !== uid) throw refuse('private_dir_foreign_owner', stat.uid);
  // Windows has no uid and no POSIX mode bits; the mode contract is POSIX only.
  if (uid === undefined) return;
  // An already-private directory needs no chmod, so a sandbox that denies chmod does not refuse it.
  if ((stat.mode & 0o777) === 0o700) return;
  await fs.chmod(dir, 0o700).catch((error: unknown) => {
    throw refuse('private_dir_mode', undefined, error);
  });
  const after = await fs.lstat(dir);
  if (after.isSymbolicLink()) throw refuse('private_dir_symlink');
  if ((after.mode & 0o777) !== 0o700) throw refuse('private_dir_mode');
}

function isFallbackDirectory(dir: string): boolean {
  return path.dirname(dir) === PRIVATE_SOCKET_FALLBACK_ROOT && FALLBACK_LEAF.test(path.basename(dir));
}

/** Observe a Unix socket or Windows named pipe without binding or reclaiming it. */
export function probeSocketListener(endpoint: string): Promise<'listening' | 'absent' | 'unknown'> {
  return new Promise((resolve) => {
    const socket = net.createConnection(endpoint);
    const finish = (state: 'listening' | 'absent' | 'unknown'): void => {
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.destroy();
      resolve(state);
    };
    const timer = setTimeout(() => finish('unknown'), 1000);
    socket.once('connect', () => finish('listening'));
    socket.once('error', (error: NodeJS.ErrnoException) => finish(error.code === 'ECONNREFUSED' || error.code === 'ENOENT' ? 'absent' : 'unknown'));
  });
}

async function bindOnce(server: net.Server, endpoint: string, fallbackDir: string | undefined): Promise<void> {
  if (fallbackDir) await ensureOwnedPrivateDirectory(fallbackDir);
  const stat = await fs.lstat(endpoint).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (stat) {
    if (!stat.isSocket()) throw new PrivateSocketPathError(endpoint);
    if (await probeSocketListener(endpoint) !== 'absent') throw new PrivateSocketInUseError(endpoint);
    await fs.unlink(endpoint);
  }
  await new Promise<void>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException): void => {
      server.removeListener('listening', onListening);
      reject(error.code === 'EADDRINUSE' ? new PrivateSocketInUseError(endpoint) : error);
    };
    const onListening = (): void => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(endpoint);
  });
}

/** POSIX only. Owns fallback directory checks, stale recovery, binding and socket permissions. */
export async function listenPrivateUnixSocket(server: net.Server, endpoint: string): Promise<void> {
  const dir = path.dirname(endpoint);
  const fallbackDir = path.basename(endpoint) === 'sock' && isFallbackDirectory(dir) ? dir : undefined;
  try {
    await bindOnce(server, endpoint, fallbackDir);
  } catch (error) {
    // A closing holder may reclaim its directory between mkdir and listen.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    await bindOnce(server, endpoint, fallbackDir);
  }
  if (fallbackDir) {
    try {
      await ensureOwnedPrivateDirectory(fallbackDir);
    } catch (error) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      throw error;
    }
  } else {
    // A fallback socket sits in a verified 0700 directory; a natural one sits in the store directory, so its own mode is set.
    try {
      await ensureSocketMode(endpoint);
    } catch (error) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      throw error;
    }
  }
}

async function ensureSocketMode(endpoint: string): Promise<void> {
  if (process.geteuid === undefined) return;
  const stat = await fs.lstat(endpoint);
  // chmod follows symlinks, so it must never run on anything but the socket itself.
  if (!stat.isSocket()) throw new PrivateSocketPathError(endpoint);
  if ((stat.mode & 0o777) === 0o600) return;
  await fs.chmod(endpoint, 0o600).catch((error: unknown) => {
    throw new PrivateSocketModeError(endpoint, error);
  });
  const after = await fs.lstat(endpoint);
  if (!after.isSocket() || (after.mode & 0o777) !== 0o600) throw new PrivateSocketModeError(endpoint);
}

/** A single local peer, with no caller-supplied address or TCP binding. The caller authenticates the peer. */
export async function openPrivatePipe(accept: (peer: net.Socket) => void) {
  // Keep the fresh endpoint under the Unix socket path limit even for a long task scratch path.
  let directory = process.platform === 'win32' ? undefined : await fs.mkdtemp(path.join(PRIVATE_SOCKET_FALLBACK_ROOT, 'byok-ipc-'));
  const pipe = directory ? path.join(directory, 'stdio') : '\\\\.\\pipe\\byok-ipc-' + randomUUID();
  const server = net.createServer();
  let socket: net.Socket | undefined;
  server.maxConnections = 1;
  server.once('connection', peer => {
    socket = peer;
    server.close();
    accept(peer);
  });
  async function dispose() {
    socket?.destroy();
    if (server.listening) server.close();
    if (directory) {
      // Two owners may dispose at once.
      await fs.rmdir(directory).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
      directory = undefined;
    }
  }
  try {
    if (directory) await listenPrivateUnixSocket(server, pipe);
    else {
      server.listen(pipe);
      await once(server, 'listening');
    }
    return { pipe, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

/** Non-recursive: leave directories containing a successor's socket or any other file alone. */
export async function reclaimPrivateSocketFallbackDirectory(endpoint: string): Promise<void> {
  if (process.platform === 'win32') return;
  const dir = path.dirname(endpoint);
  if (!isFallbackDirectory(dir)) return;
  await fs.rmdir(dir).catch(() => undefined);
}
