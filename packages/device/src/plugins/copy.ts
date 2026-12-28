import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import {
  SKILL_PACK_FILE_MAX_BYTES,
  SKILL_PACK_MAX_BYTES,
  SKILL_PACK_MAX_FILES,
} from '../local-skill.js';

export type PluginCopyErrorCode =
  | 'path_escape' | 'symlink_cycle' | 'wrong_file_kind' | 'size_limit_exceeded' | 'file_limit_exceeded' | 'unreadable';

export class PluginCopyError extends Error {
  constructor(readonly code: PluginCopyErrorCode, message: string, cause?: unknown) {
    super(message, cause ? { cause } : undefined);
    this.name = 'PluginCopyError';
  }
}

const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const fsCode = (error: unknown): string =>
  typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code : 'EIO';
export const withinRoot = (root: string, candidate: string): boolean =>
  candidate === root || candidate.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);

export interface CopiedFileDigest { readonly path: string; readonly sha256: string }

async function copyTree(
  packageRealRoot: string,
  srcDir: string,
  dstDir: string,
  relPrefix: string,
  ancestors: ReadonlySet<string>,
  counters: { files: number; bytes: number },
  copied?: CopiedFileDigest[],
): Promise<void> {
  const entries = (await fsp.readdir(srcDir, { withFileTypes: true }).catch(e => {
    throw new PluginCopyError('unreadable', `${relPrefix || '.'} cannot be read (${fsCode(e)})`, e);
  })).sort((a, b) => byCodeUnit(a.name, b.name));

  for (const entry of entries) {
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const dstPath = path.join(dstDir, entry.name);
    const realPath = await fsp.realpath(path.join(srcDir, entry.name)).catch(e => {
      throw new PluginCopyError('unreadable', `${rel} cannot be resolved (${fsCode(e)})`, e);
    });
    if (!withinRoot(packageRealRoot, realPath)) throw new PluginCopyError('path_escape', `${rel} resolves outside the plugin root`);
    const stats = await fsp.stat(realPath).catch(e => {
      throw new PluginCopyError('unreadable', `${rel} cannot be inspected (${fsCode(e)})`, e);
    });
    if (stats.isDirectory()) {
      if (ancestors.has(realPath)) throw new PluginCopyError('symlink_cycle', `${rel} creates a symlink cycle`);
      if ((counters.files += 1) > SKILL_PACK_MAX_FILES) throw new PluginCopyError('file_limit_exceeded', `skill exceeds ${SKILL_PACK_MAX_FILES} entries`);
      await fsp.mkdir(dstPath, { mode: 0o700 });
      await copyTree(packageRealRoot, realPath, dstPath, rel, new Set([...ancestors, realPath]), counters, copied);
      continue;
    }
    if (!stats.isFile()) throw new PluginCopyError('wrong_file_kind', `${rel} must be a regular file or directory`);
    if ((counters.files += 1) > SKILL_PACK_MAX_FILES) throw new PluginCopyError('file_limit_exceeded', `skill exceeds ${SKILL_PACK_MAX_FILES} entries`);
    if (stats.size > SKILL_PACK_FILE_MAX_BYTES) throw new PluginCopyError('size_limit_exceeded', `${rel} exceeds ${SKILL_PACK_FILE_MAX_BYTES} bytes`);
    const bytes = await fsp.readFile(realPath).catch(e => {
      throw new PluginCopyError('unreadable', `${rel} cannot be read (${fsCode(e)})`, e);
    });
    if ((counters.bytes += bytes.byteLength) > SKILL_PACK_MAX_BYTES) {
      throw new PluginCopyError('size_limit_exceeded', `skill exceeds ${SKILL_PACK_MAX_BYTES} total bytes`);
    }
    // Fresh regular file (nlink === 1) so SkillRegistry sees no symlinks or hard links.
    await fsp.writeFile(dstPath, bytes, { mode: 0o600, flag: 'wx' });
    copied?.push({ path: rel, sha256: createHash('sha256').update(bytes).digest('hex') });
  }
}

/** Copies one Skill folder into `dstDir` under one Skill's limits, refusing outside-package links, cycles, and non-regular files. */
export async function copySkillFolder(
  packageRealRoot: string, skillSrcDir: string, dstDir: string, copiedFiles?: CopiedFileDigest[],
): Promise<string> {
  const realRoot = await fsp.realpath(packageRealRoot);
  const realSkill = await fsp.realpath(skillSrcDir).catch(e => {
    throw new PluginCopyError('unreadable', `skill folder cannot be resolved (${fsCode(e)})`, e);
  });
  if (!withinRoot(realRoot, realSkill)) throw new PluginCopyError('path_escape', 'skill folder resolves outside the plugin root');
  await fsp.mkdir(dstDir, { recursive: true, mode: 0o700 });
  try {
    await copyTree(realRoot, realSkill, dstDir, '', new Set([realSkill]), { files: 0, bytes: 0 }, copiedFiles);
    return await fsp.realpath(dstDir);
  } catch (error) {
    await fsp.rm(dstDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

/** Deletes every directory under `<copyRoot>/<pluginName>` except `keepDir` (or removes the plugin dir when omitted). */
export async function prunePluginCopies(copyRoot: string, pluginName: string, keepDir?: string): Promise<void> {
  const base = path.join(copyRoot, pluginName);
  if (keepDir === undefined) { await fsp.rm(base, { recursive: true, force: true }).catch(() => {}); return; }
  const keepReal = await fsp.realpath(keepDir).catch(() => path.resolve(keepDir));
  for (const name of await fsp.readdir(base).catch(() => [])) {
    const entry = path.join(base, name);
    if ((await fsp.realpath(entry).catch(() => path.resolve(entry))) !== keepReal) {
      await fsp.rm(entry, { recursive: true, force: true }).catch(() => {});
    }
  }
}
