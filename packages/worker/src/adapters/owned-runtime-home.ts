import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DirectoryNoSymlinkError } from '@byok-sdk/platform';
import { ensureDirectoryNoSymlink } from '@byok-sdk/platform/internal';
import { RuntimeExecutionFailure } from '@byok-sdk/runtime/internal';
import { AGENT_USER_CONTEXT_WINDOWS_REMEDY } from '@byok-sdk/runtime/internal';

/** One runtime's SDK-owned home for an Agent task: which user entries it links and where the Agent's own store lives. */
export interface OwnedRuntimeHomeSpec {
  /** Prefix of every refusal reason, e.g. `codex Agent user context exclusion refused`. */
  readonly refusalPrefix: string;
  /** The directory created in the scratch directory, e.g. `codex-home`. */
  readonly name: string;
  /** The user's runtime home as the runtime resolves it; called after the Agent home check. */
  readonly userHome: () => string;
  /** The user's runtime home in refusal reasons, e.g. `CODEX_HOME`. */
  readonly userHomeLabel: string;
  /** User entries linked when present; absent ones are skipped. */
  readonly linked: readonly string[];
  /** User entries that must exist, with the refusal reason when one does not. */
  readonly required: readonly { readonly entry: string; readonly reason: string }[];
  /** The Agent's own store: each entry links to `<agentHome>/<root>/<entry>`. `label` names it in refusal reasons. */
  readonly agentStore: { readonly agentHome: string | undefined; readonly root: string; readonly entries: readonly string[]; readonly label: string };
}

async function symlinkOwnedEntry(
  target: string,
  linkPath: string,
  type: 'dir' | 'file',
  platform: NodeJS.Platform,
  refuse: (reason: string, cause?: unknown) => Error,
): Promise<void> {
  try {
    await fs.symlink(target, linkPath, type);
  } catch (error) {
    if (platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') {
      throw refuse(AGENT_USER_CONTEXT_WINDOWS_REMEDY, error);
    }
    throw error;
  }
}

async function linkAgentStoreEntry(input: {
  readonly agentHome: string | undefined;
  readonly root: string;
  readonly entry: string;
  readonly label: string;
  readonly targetDir: string;
  readonly refuse: (reason: string, cause?: unknown) => Error;
  readonly platform?: NodeJS.Platform;
}): Promise<string> {
  const { agentHome, root, entry, label, targetDir, refuse, platform = process.platform } = input;
  if (agentHome === undefined || agentHome === '') throw refuse(`the task has no sealed Agent home for its ${label}`);
  const target = await ensureDirectoryNoSymlink(agentHome, path.join(agentHome, root, entry)).catch((error: unknown) => {
    if (error instanceof DirectoryNoSymlinkError) throw refuse(`the Agent home ${label} is not a real directory inside the Agent home`, error);
    throw error;
  });
  await symlinkOwnedEntry(target, path.join(targetDir, entry), 'dir', platform, refuse);
  return target;
}

async function linkAgentStoreEntries(input: {
  readonly agentHome: string | undefined;
  readonly root: string;
  readonly entries: readonly string[];
  readonly label: string;
  readonly targetDir: string;
  readonly refuse: (reason: string, cause?: unknown) => Error;
  readonly platform?: NodeJS.Platform;
}): Promise<readonly string[]> {
  const { entries, ...rest } = input;
  const targets: string[] = [];
  for (const entry of entries) targets.push(await linkAgentStoreEntry({ ...rest, entry }));
  return targets;
}

/**
 * Builds a runtime's SDK-owned home in `dir` and returns it. Each entry is a
 * symbolic link, never a copy or a hard link, so a runtime that rewrites a
 * linked file (a login refresh) reaches the user's file. The Agent can write
 * in its home, so every component down to its store must be a real directory
 * inside it. Every refusal is a non-retryable start failure.
 */
export async function createOwnedRuntimeHome(spec: OwnedRuntimeHomeSpec, dir: string, platform: NodeJS.Platform = process.platform): Promise<string> {
  const refuse = (reason: string, cause?: unknown) =>
    new RuntimeExecutionFailure({ phase: 'start', retry: 'non-retryable', reason: `${spec.refusalPrefix}: ${reason}` }, cause === undefined ? undefined : { cause });
  const { agentHome } = spec.agentStore;
  if (agentHome === undefined || agentHome === '') throw refuse(`the task has no sealed Agent home for its ${spec.agentStore.label}`);
  let user: string;
  try {
    user = await fs.realpath(spec.userHome());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw refuse(`the user ${spec.userHomeLabel} does not exist`);
    throw error;
  }
  for (const { entry, reason } of spec.required) {
    if (!await fs.stat(path.join(user, entry)).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    })) throw refuse(reason);
  }
  const home = path.join(dir, spec.name);
  await fs.mkdir(home, { mode: 0o700 });
  for (const name of spec.linked) {
    const target = path.join(user, name);
    const stat = await fs.stat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (stat !== undefined) await symlinkOwnedEntry(target, path.join(home, name), stat.isDirectory() ? 'dir' : 'file', platform, refuse);
  }
  await linkAgentStoreEntries({
    agentHome,
    root: spec.agentStore.root,
    entries: spec.agentStore.entries,
    label: spec.agentStore.label,
    targetDir: home,
    refuse,
    platform,
  });
  return home;
}

let windowsFileLinks: Promise<boolean> | undefined;

/**
 * Whether this process may create the links of an owned runtime home, asked
 * at detection so a Host learns it before the offer (#2241). Only win32 can
 * refuse: without Developer Mode, a non-administrator gets `EPERM`. A
 * directory junction would need no privilege, but `auth.json`, `config.toml`
 * and `hooks.json` are files, and a hard link or a copy splits the login a
 * refresh rotates. The win32 answer is cached for the process; an unexpected
 * error is not, and rejects. The start-time `EPERM` refusal stays for a
 * privilege change after the probe.
 */
export function ownedRuntimeHomeLinksAvailable(platform: NodeJS.Platform = process.platform): Promise<boolean> {
  if (platform !== 'win32') return Promise.resolve(true);
  windowsFileLinks ??= probeFileLink().catch((error: unknown) => {
    windowsFileLinks = undefined;
    throw error;
  });
  return windowsFileLinks;
}

async function probeFileLink(): Promise<boolean> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-link-probe-'));
  try {
    const target = path.join(dir, 'target');
    await fs.writeFile(target, '');
    try {
      await fs.symlink(target, path.join(dir, 'link'), 'file');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPERM') return false;
      throw error;
    }
    return true;
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
