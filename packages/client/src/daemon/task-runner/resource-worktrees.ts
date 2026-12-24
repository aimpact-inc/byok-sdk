import type { AgentHomeManager } from '../../agent-home.js';
import type { AgentSessionHandoffStore } from '../agent-session-handoff-store.js';
import type { DaemonOfferOptions } from '../create-daemon.js';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const RESOURCE_WORKTREES = '.byok-resource-worktrees';

type ResourceFolder = NonNullable<DaemonOfferOptions['resourceFolders']>[number];

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function within(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function git(repository: string, ...args: string[]): Promise<string> {
  // Worktree creation must not invoke checkout hooks configured by the source repository.
  const { stdout } = await exec('git', ['-C', repository, '-c',
    `core.hooksPath=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`, ...args], { timeout: 30_000 });
  return stdout;
}

function worktreeKey(source: string): string {
  return createHash('sha256').update(source).digest('hex');
}

async function inspectRoot(runDir: string): Promise<string | undefined> {
  const root = path.join(runDir, RESOURCE_WORKTREES);
  const stat = await fs.lstat(root).catch(error => { if (!missing(error)) throw error; });
  if (stat === undefined) return undefined;
  if (!stat.isDirectory() || await fs.realpath(root) !== root) throw new Error('reader resource worktree directory has changed');
  return root;
}

async function registeredWorktree(source: string, target: string): Promise<boolean> {
  const listing = await git(source, 'worktree', 'list', '--porcelain', '-z');
  return listing.split('\0').includes(`worktree ${target.split(path.sep).join('/')}`);
}

/**
 * Runs under the reader lease, including on resume, so a session uses one worktree per source.
 * A Git write folder becomes a worktree inside `runDir`; every other folder stays a canonical
 * directory that is neither inside the Agent home nor an ancestor of it.
 */
export async function projectReaderResourceFolders(
  runDir: string, home: string, folders: readonly ResourceFolder[],
): Promise<readonly ResourceFolder[]> {
  const sources = await Promise.all(folders.map(async ({ path: folder, access }) => {
    const source = await fs.realpath(folder);
    if (!(await fs.stat(source)).isDirectory() || within(source, home) || within(home, source)) {
      throw new Error('reader resource folders must be directories outside the Agent home');
    }
    const gitEntry = access === 'write'
      ? await fs.lstat(path.join(source, '.git')).catch(error => { if (!missing(error)) throw error; })
      : undefined;
    return { source, access, isGit: gitEntry !== undefined };
  }));
  const unique = new Map<string, typeof sources[number]>();
  for (const folder of sources) {
    const previous = unique.get(folder.source);
    if (previous !== undefined && previous.access !== folder.access) throw new Error('conflicting resource folder access');
    unique.set(folder.source, folder);
  }
  const projected: ResourceFolder[] = [];
  let root: string | undefined;
  for (const { source, access, isGit } of unique.values()) {
    if (!isGit || access === 'read') {
      projected.push(Object.freeze({ path: source, access }));
      continue;
    }
    if (root === undefined) {
      root = await inspectRoot(runDir) ?? path.join(runDir, RESOURCE_WORKTREES);
      await fs.mkdir(root, { recursive: true, mode: 0o700 });
    }
    const key = worktreeKey(source);
    const record = path.join(root, `${key}.json`);
    const target = path.join(root, key);
    const existing = await fs.lstat(record).catch(error => { if (!missing(error)) throw error; });
    if (existing === undefined) {
      await fs.writeFile(record, JSON.stringify(source), { flag: 'wx', mode: 0o600 });
    } else if (!existing.isFile() || JSON.parse(await fs.readFile(record, 'utf8')) !== source) {
      throw new Error('reader resource worktree record has changed');
    }
    if (!await registeredWorktree(source, target)) {
      await git(source, 'worktree', 'add', '--detach', '--', target, 'HEAD');
    }
    if (await fs.realpath(target) !== target) throw new Error('reader resource worktree path has changed');
    projected.push(Object.freeze({ path: target, access }));
  }
  return Object.freeze(projected);
}

/** Unregister linked worktrees before the reader-run sweeper removes their files. */
export async function removeReaderResourceWorktrees(runDir: string): Promise<void> {
  const root = await inspectRoot(runDir);
  if (root === undefined) return;
  for (const record of await fs.readdir(root, { withFileTypes: true })) {
    if (!/^[0-9a-f]{64}\.json$/u.test(record.name)) continue;
    const recordPath = path.join(root, record.name);
    if (!record.isFile()) throw new Error('invalid reader resource worktree record');
    const source: unknown = JSON.parse(await fs.readFile(recordPath, 'utf8'));
    if (typeof source !== 'string' || !path.isAbsolute(source) || record.name !== `${worktreeKey(source)}.json`) {
      throw new Error('invalid reader resource worktree source');
    }
    const target = path.join(root, worktreeKey(source));
    if (await registeredWorktree(source, target)) await git(source, 'worktree', 'remove', '--force', '--', target);
    await fs.unlink(recordPath);
  }
}

/** The home lease keeps removal out of every live or starting reader run. */
export async function reclaimReleasedReaderWorktrees(
  homes: AgentHomeManager, handoffs: AgentSessionHandoffStore, agentId: string,
): Promise<void> {
  if (!handoffs.hasReleasedReaderPins(agentId)) return;
  await homes.withIdleHomeLease(agentId, async home => {
    const released = new Map<string, () => void>();
    const references = await handoffs.readerRunReferences(home, () => true, released);
    for (const [dir, forget] of released) {
      if (references?.get(dir) === Infinity) continue;
      await removeReaderResourceWorktrees(dir);
      forget();
    }
  }).catch(() => {
    // The retention pass retries removals whose Git or filesystem operation failed.
    console.warn('[byok/client] unpinned reader worktree cleanup did not complete');
  });
}
