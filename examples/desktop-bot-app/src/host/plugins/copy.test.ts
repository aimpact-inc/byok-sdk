import { execFileSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SKILL_PACK_FILE_MAX_BYTES, SKILL_PACK_MAX_FILES } from '@byok-sdk/core';
import { describe, expect, it, onTestFinished } from 'vitest';
import { copyPluginPackage, PluginCopyError } from './copy.ts';

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe('copyPluginPackage', () => {
  it('copies into a brand-new directory on every call and dereferences in-package symlinks into regular files', async () => {
    const root = await tempDir('plugin-copy-');
    const src = path.join(root, 'src');
    const copyRoot = path.join(root, 'copies');
    await mkdir(path.join(src, 'skills', 'alpha'), { recursive: true });
    await writeFile(path.join(src, 'plugin.json'), '{"name":"demo"}');
    await writeFile(path.join(src, 'shared.txt'), 'hello');
    await symlink(path.join(src, 'shared.txt'), path.join(src, 'skills', 'alpha', 'linked.txt'));

    const first = await copyPluginPackage(src, copyRoot, 'demo');
    const second = await copyPluginPackage(src, copyRoot, 'demo');
    expect(first).not.toBe(second);

    const linkedCopy = path.join(first, 'skills', 'alpha', 'linked.txt');
    const stat = await lstat(linkedCopy);
    expect(stat.isFile()).toBe(true);
    expect(stat.isSymbolicLink()).toBe(false);
    expect(stat.nlink).toBe(1);
    expect(await readFile(linkedCopy, 'utf8')).toBe('hello');
  });

  it('refuses a symlink leading outside the package root and leaves no staged directory behind', async () => {
    const root = await tempDir('plugin-copy-escape-');
    const outside = path.join(root, 'secret.txt');
    const src = path.join(root, 'src');
    const copyRoot = path.join(root, 'copies');
    await writeFile(outside, 'top-secret');
    await mkdir(path.join(src, 'skills', 'alpha'), { recursive: true });
    await writeFile(path.join(src, 'plugin.json'), '{"name":"demo"}');
    await symlink(outside, path.join(src, 'skills', 'alpha', 'leak.txt'));

    await expect(copyPluginPackage(src, copyRoot, 'demo')).rejects.toMatchObject({
      name: 'PluginCopyError',
      code: 'path_escape',
    });
    const entries = await readdir(path.join(copyRoot, 'demo')).catch(() => []);
    expect(entries).toEqual([]);
  });

  it('refuses symlink cycles and non-regular files', async () => {
    const root = await tempDir('plugin-copy-kind-');
    const copyRoot = path.join(root, 'copies');

    const cyclic = path.join(root, 'cyclic');
    await mkdir(path.join(cyclic, 'sub'), { recursive: true });
    await symlink(cyclic, path.join(cyclic, 'sub', 'loop'));
    await expect(copyPluginPackage(cyclic, copyRoot, 'cyclic')).rejects.toMatchObject({
      code: 'symlink_cycle',
    });

    if (process.platform !== 'win32') {
      const fifoPkg = path.join(root, 'fifo');
      await mkdir(fifoPkg, { recursive: true });
      execFileSync('mkfifo', [path.join(fifoPkg, 'pipe')]);
      await expect(copyPluginPackage(fifoPkg, copyRoot, 'fifo')).rejects.toMatchObject({
        code: 'wrong_file_kind',
      });
    }
  });

  it('enforces the Skill library per-file byte limit and file-count limit', async () => {
    const root = await tempDir('plugin-copy-limits-');
    const copyRoot = path.join(root, 'copies');

    const tooBig = path.join(root, 'too-big');
    await mkdir(tooBig, { recursive: true });
    await writeFile(path.join(tooBig, 'big.bin'), Buffer.alloc(SKILL_PACK_FILE_MAX_BYTES + 1));
    await expect(copyPluginPackage(tooBig, copyRoot, 'too-big')).rejects.toBeInstanceOf(PluginCopyError);
    await expect(copyPluginPackage(tooBig, copyRoot, 'too-big')).rejects.toMatchObject({
      code: 'size_limit_exceeded',
    });

    const tooMany = path.join(root, 'too-many');
    await mkdir(tooMany, { recursive: true });
    for (let i = 0; i <= SKILL_PACK_MAX_FILES; i += 1) {
      await writeFile(path.join(tooMany, `f${i}.txt`), 'x');
    }
    await expect(copyPluginPackage(tooMany, copyRoot, 'too-many')).rejects.toMatchObject({
      code: 'file_limit_exceeded',
    });
  });
});
