import { randomUUID } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { SKILL_PACK_FILE_MAX_BYTES, SKILL_PACK_MAX_BYTES, SKILL_PACK_MAX_FILES } from '@byok-sdk/core';

export type PluginCopyErrorCode =
  | 'invalid_plugin_name'
  | 'path_escape'
  | 'symlink_cycle'
  | 'wrong_file_kind'
  | 'size_limit_exceeded'
  | 'file_limit_exceeded'
  | 'unreadable';

export class PluginCopyError extends Error {
  constructor(readonly code: PluginCopyErrorCode, message: string, cause?: unknown) {
    super(message, cause ? { cause } : undefined);
    this.name = 'PluginCopyError';
  }
}

const SAFE_PLUGIN_DIR = /^[a-z0-9](?:[a-z0-9.-]{0,62}[a-z0-9])?$/u;
const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const fsCode = (error: unknown): string =>
  typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code : 'EIO';
const withinRoot = (root: string, candidate: string): boolean =>
  candidate === root || candidate.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);

interface CopyCounters {
  files: number;
  bytes: number;
}

async function copyTree(
  realRoot: string,
  srcDir: string,
  dstDir: string,
  relPrefix: string,
  ancestors: ReadonlySet<string>,
  counters: CopyCounters,
): Promise<void> {
  let entries;
  try {
    entries = await fsp.readdir(srcDir, { withFileTypes: true });
  } catch (error) {
    throw new PluginCopyError('unreadable', `${relPrefix || '.'} cannot be read (${fsCode(error)})`, error);
  }
  entries.sort((a, b) => byCodeUnit(a.name, b.name));

  for (const entry of entries) {
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    let realPath: string;
    let stats;
    try {
      await fsp.lstat(srcPath);
      realPath = await fsp.realpath(srcPath);
      if (!withinRoot(realRoot, realPath)) {
        throw new PluginCopyError('path_escape', `${rel} resolves outside the plugin root`);
      }
      stats = await fsp.stat(realPath);
    } catch (error) {
      if (error instanceof PluginCopyError) throw error;
      throw new PluginCopyError('unreadable', `${rel} cannot be resolved (${fsCode(error)})`, error);
    }

    if (stats.isDirectory()) {
      if (ancestors.has(realPath)) {
        throw new PluginCopyError('symlink_cycle', `${rel} creates a symlink cycle`);
      }
      await fsp.mkdir(dstPath, { mode: 0o700 });
      const nextAncestors = new Set(ancestors);
      nextAncestors.add(realPath);
      await copyTree(realRoot, realPath, dstPath, rel, nextAncestors, counters);
      continue;
    }

    if (!stats.isFile()) {
      throw new PluginCopyError('wrong_file_kind', `${rel} must be a regular file or directory`);
    }

    counters.files += 1;
    if (counters.files > SKILL_PACK_MAX_FILES) {
      throw new PluginCopyError('file_limit_exceeded', `plugin exceeds ${SKILL_PACK_MAX_FILES} files`);
    }
    if (stats.size > SKILL_PACK_FILE_MAX_BYTES) {
      throw new PluginCopyError('size_limit_exceeded', `${rel} exceeds ${SKILL_PACK_FILE_MAX_BYTES} bytes`);
    }

    let bytes: Buffer;
    const handle = await fsp.open(realPath, 'r').catch(error => {
      throw new PluginCopyError('unreadable', `${rel} cannot be opened (${fsCode(error)})`, error);
    });
    try {
      const fdStats = await handle.stat();
      if (!fdStats.isFile()) {
        throw new PluginCopyError('wrong_file_kind', `${rel} must be a regular file`);
      }
      if (fdStats.size > SKILL_PACK_FILE_MAX_BYTES) {
        throw new PluginCopyError('size_limit_exceeded', `${rel} exceeds ${SKILL_PACK_FILE_MAX_BYTES} bytes`);
      }
      bytes = await handle.readFile();
    } catch (error) {
      if (error instanceof PluginCopyError) throw error;
      throw new PluginCopyError('unreadable', `${rel} cannot be read (${fsCode(error)})`, error);
    } finally {
      await handle.close();
    }

    if (bytes.byteLength > SKILL_PACK_FILE_MAX_BYTES) {
      throw new PluginCopyError('size_limit_exceeded', `${rel} exceeds ${SKILL_PACK_FILE_MAX_BYTES} bytes`);
    }
    counters.bytes += bytes.byteLength;
    if (counters.bytes > SKILL_PACK_MAX_BYTES) {
      throw new PluginCopyError('size_limit_exceeded', `plugin exceeds ${SKILL_PACK_MAX_BYTES} total bytes`);
    }

    // Write a fresh regular file (nlink === 1) so SkillRegistry never sees symlinks or hard links.
    await fsp.writeFile(dstPath, bytes, { mode: 0o600, flag: 'wx' });
  }
}

/**
 * Copies a plugin folder into a brand-new directory under `<copyRoot>/<pluginName>/<uuid>`, verifying that every
 * entry resolves inside the source root, refusing symlink cycles and non-regular files, and enforcing the Skill
 * library's per-file, total-byte, and file-count limits. Never overwrites an existing copy.
 */
export async function copyPluginPackage(sourceRoot: string, copyRoot: string, pluginName: string): Promise<string> {
  if (!SAFE_PLUGIN_DIR.test(pluginName) || pluginName.includes('..')) {
    throw new PluginCopyError('invalid_plugin_name', `invalid plugin name ${JSON.stringify(pluginName)}`);
  }
  let realRoot: string;
  try {
    realRoot = await fsp.realpath(sourceRoot);
    if (!(await fsp.stat(realRoot)).isDirectory()) {
      throw new PluginCopyError('wrong_file_kind', 'plugin root must be a directory');
    }
  } catch (error) {
    if (error instanceof PluginCopyError) throw error;
    throw new PluginCopyError('unreadable', `plugin root cannot be opened (${fsCode(error)})`, error);
  }

  const pluginBase = path.join(copyRoot, pluginName);
  await fsp.mkdir(pluginBase, { recursive: true, mode: 0o700 });
  const staging = path.join(pluginBase, `.staging-${randomUUID()}`);
  await fsp.mkdir(staging, { mode: 0o700 });
  try {
    const counters: CopyCounters = { files: 0, bytes: 0 };
    await copyTree(realRoot, realRoot, staging, '', new Set([realRoot]), counters);
    const target = path.join(pluginBase, randomUUID());
    await fsp.rename(staging, target);
    return await fsp.realpath(target);
  } catch (error) {
    await fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
