import { execFileSync } from 'node:child_process';
import { access, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SKILL_PACK_FILE_MAX_BYTES, SKILL_PACK_MAX_FILES } from '../local-skill.js';
import { describe, expect, it, onTestFinished } from 'vitest';
import { copySkillFolder, PluginCopyError, prunePluginCopies } from './copy.ts';

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe('copySkillFolder & prunePluginCopies', () => {
  it('copies one Skill folder dereferencing in-package symlinks into regular files and prunes older copies', async () => {
    const root = await tempDir('plugin-copy-');
    const pkg = path.join(root, 'pkg');
    const copyRoot = path.join(root, 'copies');
    await mkdir(path.join(pkg, 'skills', 'alpha'), { recursive: true });
    await writeFile(path.join(pkg, 'shared.txt'), 'hello');
    await symlink(path.join(pkg, 'shared.txt'), path.join(pkg, 'skills', 'alpha', 'linked.txt'));

    const v1 = path.join(copyRoot, 'demo', 'v1');
    const v2 = path.join(copyRoot, 'demo', 'v2');
    await copySkillFolder(pkg, path.join(pkg, 'skills', 'alpha'), path.join(v1, 'alpha'));
    const copied = await copySkillFolder(pkg, path.join(pkg, 'skills', 'alpha'), path.join(v2, 'alpha'));

    const stat = await lstat(path.join(copied, 'linked.txt'));
    expect(stat.isFile()).toBe(true);
    expect(stat.isSymbolicLink()).toBe(false);
    expect(stat.nlink).toBe(1);
    expect(await readFile(path.join(copied, 'linked.txt'), 'utf8')).toBe('hello');

    await prunePluginCopies(copyRoot, 'demo', v2);
    await expect(access(v1)).rejects.toThrow();
    await expect(access(v2)).resolves.toBeUndefined();
  });

  it('refuses outside-package symlinks, symlink cycles, non-regular files, and per-Skill limits', async () => {
    const root = await tempDir('plugin-copy-bad-');
    const copyRoot = path.join(root, 'copies');
    const outside = path.join(root, 'secret.txt');
    await writeFile(outside, 'secret');

    const escPkg = path.join(root, 'esc');
    await mkdir(path.join(escPkg, 'skills', 's1'), { recursive: true });
    await symlink(outside, path.join(escPkg, 'skills', 's1', 'leak.txt'));
    const escDst = path.join(copyRoot, 'esc', 'v1', 's1');
    await expect(copySkillFolder(escPkg, path.join(escPkg, 'skills', 's1'), escDst)).rejects.toMatchObject({ code: 'path_escape' });
    await expect(access(escDst)).rejects.toThrow();

    const cycPkg = path.join(root, 'cyc');
    await mkdir(path.join(cycPkg, 'skills', 's1', 'sub'), { recursive: true });
    await symlink(path.join(cycPkg, 'skills', 's1'), path.join(cycPkg, 'skills', 's1', 'sub', 'loop'));
    await expect(copySkillFolder(cycPkg, path.join(cycPkg, 'skills', 's1'), path.join(copyRoot, 'cyc', 'v1', 's1')))
      .rejects.toMatchObject({ code: 'symlink_cycle' });

    if (process.platform !== 'win32') {
      const fifoPkg = path.join(root, 'fifo');
      await mkdir(path.join(fifoPkg, 'skills', 's1'), { recursive: true });
      execFileSync('mkfifo', [path.join(fifoPkg, 'skills', 's1', 'pipe')]);
      await expect(copySkillFolder(fifoPkg, path.join(fifoPkg, 'skills', 's1'), path.join(copyRoot, 'fifo', 'v1', 's1')))
        .rejects.toMatchObject({ code: 'wrong_file_kind' });
    }

    const bigPkg = path.join(root, 'big');
    await mkdir(path.join(bigPkg, 'skills', 's1'), { recursive: true });
    await writeFile(path.join(bigPkg, 'skills', 's1', 'big.bin'), Buffer.alloc(SKILL_PACK_FILE_MAX_BYTES + 1));
    await expect(copySkillFolder(bigPkg, path.join(bigPkg, 'skills', 's1'), path.join(copyRoot, 'big', 'v1', 's1')))
      .rejects.toBeInstanceOf(PluginCopyError);

    const manyPkg = path.join(root, 'many');
    await mkdir(path.join(manyPkg, 'skills', 's1'), { recursive: true });
    for (let i = 0; i <= SKILL_PACK_MAX_FILES; i += 1) await writeFile(path.join(manyPkg, 'skills', 's1', `f${i}.txt`), 'x');
    await expect(copySkillFolder(manyPkg, path.join(manyPkg, 'skills', 's1'), path.join(copyRoot, 'many', 'v1', 's1')))
      .rejects.toMatchObject({ code: 'file_limit_exceeded' });
  });

  it('counts directories in SKILL_PACK_MAX_FILES to stop symlink-DAG directory explosions', async () => {
    const root = await tempDir('plugin-copy-dag-');
    const pkg = path.join(root, 'pkg');
    const copyRoot = path.join(root, 'copies');
    await mkdir(path.join(pkg, 'skills', 'dag'), { recursive: true });
    for (let i = 0; i <= 8; i += 1) await mkdir(path.join(pkg, 'dag-nodes', `d${i}`), { recursive: true });
    for (let i = 0; i < 8; i += 1) {
      await symlink(path.join(pkg, 'dag-nodes', `d${i + 1}`), path.join(pkg, 'dag-nodes', `d${i}`, 'a'));
      await symlink(path.join(pkg, 'dag-nodes', `d${i + 1}`), path.join(pkg, 'dag-nodes', `d${i}`, 'b'));
    }
    await symlink(path.join(pkg, 'dag-nodes', 'd0'), path.join(pkg, 'skills', 'dag', 'tree'));

    const dst = path.join(copyRoot, 'dag', 'v1', 'dag');
    await expect(copySkillFolder(pkg, path.join(pkg, 'skills', 'dag'), dst))
      .rejects.toMatchObject({ code: 'file_limit_exceeded' });
    await expect(access(dst)).rejects.toThrow();
  });
});
