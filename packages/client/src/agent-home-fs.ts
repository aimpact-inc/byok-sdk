import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { AgentHomeError, AgentHomeResolution, AgentHomeResolutionError } from './agent-home.js';
import { type ExistingAncestor, resolveExistingAncestor } from './util/existing-ancestor.js';

export type AgentHomeErrorCtor = new (message: string) => AgentHomeError;
export type AgentHomeResolutionErrorCtor = new (message: string) => AgentHomeResolutionError;

export function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

export function assertAbsolutePath(
  value: unknown,
  label: string,
  ResolutionError: AgentHomeResolutionErrorCtor,
): asserts value is string {
  if (typeof value !== 'string' || value.length === 0 || !path.isAbsolute(value)) {
    throw new ResolutionError(`${label} must be an absolute path`);
  }
  if (/[\u0000\r\n]/u.test(value)) {
    throw new ResolutionError(`${label} must not contain NUL or line breaks`);
  }
}

export async function requireExistingAncestor(
  inputPath: string,
  ResolutionError: AgentHomeResolutionErrorCtor,
): Promise<ExistingAncestor> {
  const ancestor = await resolveExistingAncestor(inputPath);
  if (!ancestor) throw new ResolutionError(`no existing ancestor for ${inputPath}`);
  return ancestor;
}

export async function canonicalPath(
  inputPath: string,
  ResolutionError: AgentHomeResolutionErrorCtor,
): Promise<string> {
  const { canonical, tail } = await requireExistingAncestor(inputPath, ResolutionError);
  return path.resolve(canonical, ...tail);
}

/**
 * Non-mutating counterpart to the per-component check in
 * {@link ensureDirectoryNoSymlinkWith}: a component that does not exist yet is
 * fine, but one that exists must already be a real directory.
 */
export async function assertRealDirectoryIfPresent(
  target: string,
  ResolutionError: AgentHomeResolutionErrorCtor,
): Promise<void> {
  let stat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    stat = await fs.lstat(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return;
    throw error;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new ResolutionError(`Agent home path component is not a real directory: ${target}`);
  }
}

/** The identity of `directory`, which must be a real directory reached through no symlink. */
export async function realDirectoryIdentity(
  directory: string,
  ResolutionError: AgentHomeResolutionErrorCtor,
): Promise<Readonly<{ dev: bigint; ino: bigint }>> {
  const stat = await fs.lstat(directory, { bigint: true });
  if (!stat.isDirectory() || await fs.realpath(directory) !== directory) {
    throw new ResolutionError(`Agent home ${directory} is not a real directory`);
  }
  return Object.freeze({ dev: stat.dev, ino: stat.ino });
}

/**
 * A filesystem that cannot hold the lease, because it has no hard links.
 * On Windows, libuv maps ERROR_ACCESS_DENIED to EPERM, which also covers a
 * delete-pending marker and an ACL refusal, so there EPERM is thrown as is.
 */
function linkUnsupported(code: string | undefined): boolean {
  if (code === 'EPERM') return process.platform !== 'win32';
  return code === 'ENOTSUP' || code === 'EOPNOTSUPP' || code === 'ENOSYS';
}

/** False when `target` exists. A filesystem without hard links fails closed. */
export async function linkExclusive(
  source: string,
  target: string,
  HomeError: AgentHomeErrorCtor,
): Promise<boolean> {
  try {
    await fs.link(source, target);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') return false;
    if (linkUnsupported(code)) {
      throw new HomeError(`Agent home lease needs a hard link in ${path.dirname(target)}, which its filesystem refused (${code})`);
    }
    throw error;
  }
}

/** Establish each directory entry before a child or ledger can depend on it. */
export async function syncDirectoryParent(directory: string): Promise<void> {
  // Node has no Windows directory flush.
  // Darwin also runs the helper's strict full-sync chain before each open.
  if (process.platform === 'win32') return;
  const parent = await fs.open(path.dirname(directory), 'r');
  try {
    await parent.sync();
  } finally {
    await parent.close();
  }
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

// A concurrent first creator may win the mkdir: accept EEXIST only for a real directory.
async function mkdirOrAcceptRacedDirectory(
  directory: string,
  ResolutionError: AgentHomeResolutionErrorCtor,
): Promise<void> {
  try {
    await fs.mkdir(directory, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const stat = await fs.lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new ResolutionError(`Agent home path component is not a real directory: ${directory}`);
    }
  }
}

export async function materializeDirectory(
  inputPath: string,
  ResolutionError: AgentHomeResolutionErrorCtor,
): Promise<string> {
  const { canonical, tail } = await requireExistingAncestor(inputPath, ResolutionError);
  await syncExistingDirectoryChain(canonical);
  let cursor = canonical;
  for (const component of tail) {
    cursor = path.join(cursor, component);
    try {
      const stat = await fs.lstat(cursor);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new ResolutionError(`Agent home path component is not a real directory: ${cursor}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await mkdirOrAcceptRacedDirectory(cursor, ResolutionError);
    }
    // Repeat the barrier for an existing entry. A prior attempt may have
    // created it and then failed to sync its parent.
    await syncDirectoryParent(cursor);
  }
  const realized = await fs.realpath(inputPath);
  if (realized !== cursor) {
    throw new ResolutionError(`Agent home path changed through a symlink while being created: ${inputPath}`);
  }
  return realized;
}

/**
 * The namespace half of {@link ensureDirectoryNoSymlinkWith}: creates and
 * checks every component, and returns the entries whose parent barrier is
 * still owed.
 */
export async function createDirectoryNoSymlink(
  root: string,
  target: string,
  ResolutionError: AgentHomeResolutionErrorCtor,
): Promise<{ path: string; unsynced: string[] }> {
  if (!isWithin(root, target)) throw new ResolutionError('Agent home is outside hostStorageRoot');
  const relative = path.relative(root, target);
  const components = relative === '' ? [] : relative.split(path.sep);
  const unsynced: string[] = [];
  let cursor = root;
  for (const component of components) {
    cursor = path.join(cursor, component);
    try {
      const stat = await fs.lstat(cursor);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new ResolutionError(`Agent home path component is not a real directory: ${cursor}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await mkdirOrAcceptRacedDirectory(cursor, ResolutionError);
    }
    // An existing entry owes the barrier too. A prior attempt may have
    // created it and then failed to sync its parent.
    unsynced.push(cursor);
  }
  const realized = await fs.realpath(target);
  if (!isWithin(root, realized) || realized !== target) {
    throw new ResolutionError('Agent home changed through a symlink while it was being prepared');
  }
  return { path: realized, unsynced };
}

/** Parent barriers in creation order, outermost first. */
export async function syncDirectoryParents(entries: readonly string[]): Promise<void> {
  for (const entry of entries) await syncDirectoryParent(entry);
}

export async function ensureDirectoryNoSymlinkWith(
  root: string,
  target: string,
  ResolutionError: AgentHomeResolutionErrorCtor,
): Promise<string> {
  const created = await createDirectoryNoSymlink(root, target, ResolutionError);
  await syncDirectoryParents(created.unsynced);
  return created.path;
}

export async function ensurePreservedFile(
  filePath: string,
  ResolutionError: AgentHomeResolutionErrorCtor,
): Promise<void> {
  try {
    const handle = await fs.open(filePath, 'wx', 0o600);
    await handle.close();
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const stat = await fs.lstat(filePath);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new ResolutionError(`Agent home preserved file is not a regular file: ${filePath}`);
  }
}

export async function initializeAgentHome(
  resolution: AgentHomeResolution,
  ResolutionError: AgentHomeResolutionErrorCtor,
): Promise<void> {
  await ensureDirectoryNoSymlinkWith(
    resolution.canonicalHome,
    path.join(resolution.canonicalHome, 'notes'),
    ResolutionError,
  );
  await ensurePreservedFile(path.join(resolution.canonicalHome, 'MEMORY.md'), ResolutionError);
}

export async function preflightAgentHomeRoot(
  resolveRoot: () => Promise<string>,
  agentHomeDirectory: string,
  ResolutionError: AgentHomeResolutionErrorCtor,
): Promise<void> {
  let probePath: string | undefined;
  let handle: fs.FileHandle | undefined;
  let created = false;
  try {
    const hostStorageRoot = await resolveRoot();
    const agentsRoot = await ensureDirectoryNoSymlinkWith(
      hostStorageRoot,
      path.join(hostStorageRoot, agentHomeDirectory),
      ResolutionError,
    );
    probePath = path.join(agentsRoot, `.byok-agent-home-preflight-${randomUUID()}`);
    handle = await fs.open(probePath, 'wx', 0o600);
    created = true;
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fs.rm(probePath);
    created = false;
  } catch (error) {
    await handle?.close().catch(() => {});
    if (created && probePath !== undefined) await fs.rm(probePath, { force: true }).catch(() => {});
    throw new ResolutionError(
      `agentHome.hostStorageRoot preflight failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
