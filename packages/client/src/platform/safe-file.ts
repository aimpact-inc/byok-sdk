import { createHash } from 'node:crypto';
import { constants as fsConstants, promises as fs, realpath as realpathCallback } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

/**
 * Pure OS file-safety primitives (`platform`): opening files without following
 * symlinks, checking post-open identity/hard-link invariants, pinning real
 * directory roots, and creating directories without crossing symlinks.
 *
 * Uses only Node built-ins (`lstat`, `realpath.native`, `stat` dev+ino,
 * `open` with `O_NOFOLLOW`). Rules for links and hard links are unchanged.
 */

export type SafeFileAccess = 'read' | 'write';

export type SafeFileGuardCode = 'file_scope_denied' | 'file_scope_unavailable' | 'file_scope_unsupported';

export type SafeFileGuardReason =
  | 'outside_scope'
  | 'read_only'
  | 'symlink'
  | 'hardlink'
  | 'not_regular_file'
  | 'cross_device'
  | 'path_syntax'
  | 'cwd_outside_scope'
  | 'internal_path'
  | 'root_identity_changed'
  | 'unsupported_platform'
  | 'root_missing'
  | 'not_directory'
  | 'io_error';

/** A filesystem identity captured once and rechecked before use. */
export interface FileScopeIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

/** The platform-neutral stat view this guard reasons about. */
export interface FileScopeStat {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly nlink: bigint;
  readonly kind: 'file' | 'directory' | 'symlink' | 'other';
}

/** The one opened-file view the O_NOFOLLOW check needs. */
export interface FileScopeOpenFile {
  stat(): Promise<FileScopeStat>;
  close(): Promise<void>;
}

/**
 * IO seam. Production always uses {@link nodeFileScopeIo}; tests inject a
 * wrapper only to simulate an unreachable mount (cross-device) that cannot be
 * mounted unprivileged in a unit test.
 */
export interface FileScopeIo {
  lstat(filePath: string): Promise<FileScopeStat>;
  stat(filePath: string): Promise<FileScopeStat>;
  realpath(filePath: string): Promise<string>;
  open(filePath: string, flags: number): Promise<FileScopeOpenFile>;
}

/** One validated root: `path` is canonical, `lexicalPath` is what the Host configured. */
export interface FileScopeRootGrant {
  readonly id: string;
  readonly path: string;
  readonly lexicalPath: string;
  readonly identity: FileScopeIdentity;
  readonly access: SafeFileAccess;
}

/** The immutable grant an admitted offer hands to the scoped tools. */
export interface FileScopeGrant {
  readonly mode: 'home' | 'workspaces' | 'memory';
  readonly home: FileScopeRootGrant;
  readonly run?: FileScopeRootGrant;
  readonly skills?: FileScopeRootGrant;
  readonly roots: readonly FileScopeRootGrant[];
  readonly digest: string;
}

/**
 * A typed file-scope failure. Root problems are `file_scope_unavailable`
 * (authority could not be established), target violations are
 * `file_scope_denied`, and unknown platforms are `file_scope_unsupported`.
 * Messages name the root id, never a raw path.
 */
export class FileScopeGuardError extends Error {
  readonly code: SafeFileGuardCode;
  readonly reason: SafeFileGuardReason;
  readonly rootId?: string;
  readonly access?: SafeFileAccess;

  constructor(
    code: SafeFileGuardCode,
    reason: SafeFileGuardReason,
    options: { readonly rootId?: string; readonly access?: SafeFileAccess; readonly cause?: unknown } = {},
  ) {
    super(`file scope ${reason}${options.rootId === undefined ? '' : ` for root ${JSON.stringify(options.rootId)}`}`, { cause: options.cause });
    this.name = 'FileScopeGuardError';
    this.code = code;
    this.reason = reason;
    if (options.rootId !== undefined) this.rootId = options.rootId;
    if (options.access !== undefined) this.access = options.access;
    Object.freeze(this);
  }
}

export function isFsErrno(error: unknown, ...codes: readonly string[]): boolean {
  return typeof error === 'object' && error !== null
    && codes.includes((error as NodeJS.ErrnoException).code ?? '');
}

function statOf(value: import('node:fs').BigIntStats): FileScopeStat {
  return Object.freeze({
    dev: value.dev,
    ino: value.ino,
    nlink: value.nlink,
    kind: value.isSymbolicLink() ? 'symlink'
      : value.isDirectory() ? 'directory'
        : value.isFile() ? 'file' : 'other',
  });
}

const realpathNative = promisify(realpathCallback.native) as (filePath: string) => Promise<string>;

/** The one production {@link FileScopeIo}. */
export const nodeFileScopeIo: FileScopeIo = Object.freeze({
  lstat: async (filePath: string) => statOf(await fs.lstat(filePath, { bigint: true })),
  stat: async (filePath: string) => statOf(await fs.stat(filePath, { bigint: true })),
  realpath: (filePath: string) => realpathNative(filePath),
  open: async (filePath: string, flags: number) => {
    const handle = await fs.open(filePath, flags);
    return Object.freeze({
      stat: async () => statOf(await handle.stat({ bigint: true })),
      close: () => handle.close(),
    });
  },
});

// Win32 device names, including the superscript-digit COM/LPT variants Win32
// also maps, with or without an extension.
const WIN32_RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|COM[0-9\u00b9\u00b2\u00b3]|LPT[0-9\u00b9\u00b2\u00b3]|CONIN\$|CONOUT\$)(?: *\..*)?$/iu;

/**
 * The pure win32 path syntax of a file scope (#1423, steps 1-3), shared by
 * root grant resolution and target checks. `/` becomes `\`; a path that starts
 * with `\` (`\\?\`, `\\.\`, UNC, root-relative) or is drive-relative (`C:foo`)
 * is refused; the rest resolves against `cwd` with `path.win32` and must be
 * `X:\…`. Each segment is then refused when it holds `:` (an alternate data
 * stream), ends in `.` or a space, or is a reserved device name: Node creates
 * those names literally while Win32 programs read them as a device or strip the
 * trailing characters, and a stream "create" writes into an existing file.
 * Returns the resolved path, or undefined when the syntax is refused.
 */
export function win32FileScopePath(value: string, cwd?: string): string | undefined {
  const raw = value.replaceAll('/', '\\');
  if (raw.startsWith('\\') || /^[A-Za-z]:(?!\\)/u.test(raw)) return undefined;
  if (cwd === undefined && !/^[A-Za-z]:\\/u.test(raw)) return undefined;
  const resolved = cwd === undefined ? path.win32.resolve(raw) : path.win32.resolve(cwd, raw);
  if (!/^[A-Za-z]:\\/u.test(resolved)) return undefined;
  for (const segment of resolved.slice(3).split('\\')) {
    if (segment === '') continue;
    if (segment.includes(':') || segment.endsWith('.') || segment.endsWith(' ') || WIN32_RESERVED_NAME.test(segment)) return undefined;
  }
  return resolved;
}

export function assertSupportedFileScopePlatform(platform: NodeJS.Platform): void {
  if (platform !== 'darwin' && platform !== 'linux' && platform !== 'win32') {
    throw new FileScopeGuardError('file_scope_unsupported', 'unsupported_platform');
  }
}

function assertPathSyntax(value: unknown, code: SafeFileGuardCode, platform: NodeJS.Platform, rootId?: string): string {
  const refuse = () => new FileScopeGuardError(code, 'path_syntax', { ...(rootId === undefined ? {} : { rootId }) });
  if (typeof value !== 'string' || value.length === 0 || value.length > 4_096 || /[\u0000\r\n]/u.test(value)) throw refuse();
  if (value.split(/[\\/]/u).some((segment) => segment === '.' || segment === '..')) throw refuse();
  if (platform === 'win32') {
    const resolved = win32FileScopePath(value);
    if (resolved === undefined) throw refuse();
    return resolved;
  }
  if (!path.isAbsolute(value)) throw refuse();
  return path.resolve(value);
}

function ioFailure(reason: SafeFileGuardReason, error: unknown, rootId?: string, access?: SafeFileAccess): FileScopeGuardError {
  return new FileScopeGuardError('file_scope_unavailable', reason, {
    ...(rootId === undefined ? {} : { rootId }),
    ...(access === undefined ? {} : { access }),
    cause: error,
  });
}

async function resolveRoot(
  root: { readonly id: string; readonly path: string; readonly access: SafeFileAccess },
  io: FileScopeIo,
  platform: NodeJS.Platform,
  expected?: FileScopeIdentity,
): Promise<FileScopeRootGrant> {
  const lexicalPath = assertPathSyntax(root.path, 'file_scope_unavailable', platform, root.id);
  const fail = (reason: SafeFileGuardReason, cause?: unknown) =>
    new FileScopeGuardError('file_scope_unavailable', reason, { rootId: root.id, access: root.access, ...(cause === undefined ? {} : { cause }) });
  let lexical;
  try {
    lexical = await io.lstat(lexicalPath);
  } catch (error) {
    if (isFsErrno(error, 'ENOENT', 'ENOTDIR')) throw fail('root_missing', error);
    throw ioFailure('io_error', error, root.id, root.access);
  }
  if (lexical.kind === 'symlink') throw fail('symlink');
  if (lexical.kind !== 'directory') throw fail('not_directory');
  let canonical: string;
  let canonicalParent: string;
  try {
    canonical = await io.realpath(lexicalPath);
    canonicalParent = await io.realpath(path.dirname(lexicalPath));
  } catch (error) {
    throw ioFailure('io_error', error, root.id, root.access);
  }
  // A root that canonicalizes onto a network share (a mapped drive) is refused
  // like a `\\` root at step 1: file identity over SMB is not established.
  if (platform === 'win32' && canonical.startsWith('\\\\')) throw fail('path_syntax');
  const childOfParent = platform !== 'win32'
    ? canonical === path.join(canonicalParent, path.basename(lexicalPath))
    : path.win32.dirname(lexicalPath) === lexicalPath
      ? path.win32.dirname(canonical) === canonical
      : path.win32.dirname(canonical) === canonicalParent && canonical !== canonicalParent;
  if (!childOfParent) throw fail('root_identity_changed');
  let canonicalStat;
  try {
    canonicalStat = await io.stat(canonical);
  } catch (error) {
    throw ioFailure('io_error', error, root.id, root.access);
  }
  if (canonicalStat.kind !== 'directory') throw fail('not_directory');
  if (canonicalStat.dev !== lexical.dev || canonicalStat.ino !== lexical.ino) throw fail('root_identity_changed');
  if (expected !== undefined && (canonicalStat.dev !== expected.dev || canonicalStat.ino !== expected.ino)) {
    throw fail('root_identity_changed');
  }
  return Object.freeze({
    id: root.id,
    path: canonical,
    lexicalPath,
    identity: Object.freeze({ dev: canonicalStat.dev, ino: canonicalStat.ino }),
    access: root.access,
  });
}

/**
 * The home access of this attempt. A writer owns the home read+write. A
 * memory reader reads the home and writes only its run directory: the cwd of
 * its reader lease, which on resume is the run directory the session handoff
 * recorded, so it is never derived from the task id.
 */
export type FileScopeAttempt =
  | { readonly homeAccess: 'writer' }
  | { readonly homeAccess: 'memory-reader'; readonly cwd: string };

export interface ResolveFileScopeGrantInput {
  readonly fileScope:
    | { readonly mode: 'home' | 'workspaces'; readonly roots?: readonly { readonly id: string; readonly path: string; readonly access: SafeFileAccess }[] }
    | { readonly mode: 'memory'; readonly roots?: never };
  /** The canonical Agent home and the lease identity captured for this offer. */
  readonly home: { readonly path: string; readonly identity: FileScopeIdentity };
  readonly attempt: FileScopeAttempt;
  readonly skillsRoot?: string;
  readonly platform?: NodeJS.Platform;
  readonly io?: FileScopeIo;
}

function digestGrant(
  mode: FileScopeGrant['mode'],
  home: FileScopeRootGrant,
  run: FileScopeRootGrant | undefined,
  skills: FileScopeRootGrant | undefined,
  roots: readonly FileScopeRootGrant[],
): string {
  const rootJson = (root: FileScopeRootGrant) => ({
    id: root.id,
    path: root.path,
    lexicalPath: root.lexicalPath,
    access: root.access,
    dev: root.identity.dev.toString(),
    ino: root.identity.ino.toString(),
  });
  return createHash('sha256').update(JSON.stringify({
    version: 1,
    mode,
    home: rootJson(home),
    ...(run === undefined ? {} : { run: rootJson(run) }),
    ...(skills === undefined ? {} : { skills: rootJson(skills) }),
    roots: roots.map(rootJson),
  })).digest('hex');
}

/** Resolve and pin real directory roots for an explicit file scope. */
export async function resolveFileScopeGrant(input: ResolveFileScopeGrantInput): Promise<FileScopeGrant> {
  const platform = input.platform ?? process.platform;
  assertSupportedFileScopePlatform(platform);
  const io = input.io ?? nodeFileScopeIo;
  const { attempt } = input;
  if (input.fileScope.mode === 'memory' && (platform === 'win32' || attempt.homeAccess !== 'writer')) {
    throw new FileScopeGuardError('file_scope_unsupported', 'unsupported_platform');
  }
  const home = await resolveRoot(
    { id: 'home', path: input.home.path, access: attempt.homeAccess === 'memory-reader' ? 'read' : 'write' },
    io,
    platform,
    input.home.identity,
  );
  const run = attempt.homeAccess === 'memory-reader'
    ? await resolveRoot({ id: 'run', path: attempt.cwd, access: 'write' }, io, platform)
    : undefined;
  if (input.fileScope.mode === 'memory' && input.skillsRoot !== undefined) {
    throw new FileScopeGuardError('file_scope_unavailable', 'path_syntax', { rootId: 'skills' });
  }
  const skills = input.skillsRoot === undefined ? undefined
    : await resolveRoot({ id: 'skills', path: input.skillsRoot, access: 'read' }, io, platform);
  const roots: FileScopeRootGrant[] = [];
  for (const root of input.fileScope.roots ?? []) {
    roots.push(await resolveRoot(root, io, platform));
  }
  const frozenRoots = Object.freeze(roots);
  return Object.freeze({
    mode: input.fileScope.mode,
    home,
    ...(run === undefined ? {} : { run }),
    ...(skills === undefined ? {} : { skills }),
    roots: frozenRoots,
    digest: digestGrant(input.fileScope.mode, home, run, skills, frozenRoots),
  });
}

/**
 * Open an existing regular file with `O_NOFOLLOW` and re-verify via `fstat`
 * that its identity (`dev`/`ino`), file type, hard-link count (`nlink === 1`),
 * and root device still match. Refuses symlinks (`ELOOP`) and hard links.
 */
export async function verifyRegularFileNoFollow(input: {
  readonly filePath: string;
  readonly expected: FileScopeIdentity;
  readonly rootDev: bigint;
  readonly rootId: string;
  readonly rootAccess: SafeFileAccess;
  readonly requestedAccess: SafeFileAccess;
  readonly io?: FileScopeIo;
}): Promise<void> {
  const io = input.io ?? nodeFileScopeIo;
  const fail = (reason: SafeFileGuardReason) =>
    new FileScopeGuardError('file_scope_denied', reason, { rootId: input.rootId, access: input.requestedAccess });
  let opened: FileScopeOpenFile | undefined;
  try {
    opened = await io.open(input.filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const openedStat = await opened.stat();
    if (openedStat.dev !== input.expected.dev || openedStat.ino !== input.expected.ino) {
      throw new FileScopeGuardError('file_scope_unavailable', 'root_identity_changed', { rootId: input.rootId, access: input.rootAccess });
    }
    if (openedStat.kind !== 'file') throw fail('not_regular_file');
    if (openedStat.nlink > 1n) throw fail('hardlink');
    if (openedStat.dev !== input.rootDev) throw fail('cross_device');
  } catch (error) {
    if (error instanceof FileScopeGuardError) throw error;
    if (isFsErrno(error, 'ELOOP')) throw fail('symlink');
    throw new FileScopeGuardError('file_scope_unavailable', 'io_error', { rootId: input.rootId, access: input.rootAccess, cause: error });
  } finally {
    await opened?.close().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Directory creation without symlinks (shared by device and worker)
// ---------------------------------------------------------------------------

/** Thrown when a directory creation/check crosses a symlink, non-directory, or leaves its root. */
export class DirectoryNoSymlinkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DirectoryNoSymlinkError';
  }
}

export function isWithinPath(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** Establish each directory entry before a child or ledger can depend on it. */
export async function syncDirectoryParent(directory: string): Promise<void> {
  if (process.platform === 'win32') return;
  const parent = await fs.open(path.dirname(directory), 'r');
  try {
    await parent.sync();
  } finally {
    await parent.close();
  }
}

/** Parent barriers in creation order, outermost first. */
export async function syncDirectoryParents(entries: readonly string[]): Promise<void> {
  for (const entry of entries) await syncDirectoryParent(entry);
}

/** Retry barriers for ancestors that may be visible after a failed creation. */
export async function syncExistingDirectoryChain(directory: string): Promise<void> {
  if (process.platform === 'win32') return;
  const device = (await fs.stat(directory, { bigint: true })).dev;
  const chain: string[] = [];
  for (let cursor = directory; ; cursor = path.dirname(cursor)) {
    const parent = path.dirname(cursor);
    if ((await fs.stat(parent, { bigint: true })).dev !== device) break;
    chain.unshift(cursor);
    if (parent === cursor) break;
  }
  for (const entry of chain) await syncDirectoryParent(entry);
}

async function mkdirOrAcceptRacedDirectory<E extends Error>(
  directory: string,
  ErrorCtor: new (message: string) => E,
): Promise<void> {
  try {
    await fs.mkdir(directory, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const entry = await fs.lstat(directory);
    if (!entry.isDirectory() || entry.isSymbolicLink()) {
      throw new ErrorCtor(`Agent home path component is not a real directory: ${directory}`);
    }
  }
}

/**
 * The namespace half of {@link ensureDirectoryNoSymlinkWith}: creates and
 * checks every component, and returns the entries whose parent barrier is
 * still owed.
 */
export async function createDirectoryNoSymlinkWith<E extends Error>(
  root: string,
  target: string,
  ErrorCtor: new (message: string) => E,
): Promise<{ path: string; unsynced: string[] }> {
  if (!isWithinPath(root, target)) throw new ErrorCtor('Agent home is outside hostStorageRoot');
  const relative = path.relative(root, target);
  const components = relative === '' ? [] : relative.split(path.sep);
  const unsynced: string[] = [];
  let cursor = root;
  for (const component of components) {
    cursor = path.join(cursor, component);
    try {
      const entry = await fs.lstat(cursor);
      if (!entry.isDirectory() || entry.isSymbolicLink()) {
        throw new ErrorCtor(`Agent home path component is not a real directory: ${cursor}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await mkdirOrAcceptRacedDirectory(cursor, ErrorCtor);
    }
    unsynced.push(cursor);
  }
  const realized = await fs.realpath(target);
  if (!isWithinPath(root, realized) || realized !== target) {
    throw new ErrorCtor('Agent home changed through a symlink while it was being prepared');
  }
  return { path: realized, unsynced };
}

export async function ensureDirectoryNoSymlinkWith<E extends Error>(
  root: string,
  target: string,
  ErrorCtor: new (message: string) => E,
): Promise<string> {
  const created = await createDirectoryNoSymlinkWith(root, target, ErrorCtor);
  await syncDirectoryParents(created.unsynced);
  return created.path;
}

/** Create and verify every directory component from `root` to `target` without crossing symlinks. */
export async function ensureDirectoryNoSymlink(root: string, target: string): Promise<string> {
  return ensureDirectoryNoSymlinkWith(root, target, DirectoryNoSymlinkError);
}
