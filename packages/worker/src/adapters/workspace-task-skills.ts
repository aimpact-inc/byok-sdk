import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { ensureDirectoryNoSymlink } from '@byok-sdk/platform/internal';
import type { RuntimeOperationStartInput } from '@byok-sdk/runtime';

/** Stage the verified offer projection for runtimes that discover workspace skills. */
export function workspaceTaskSkills(input: RuntimeOperationStartInput, workspace = input.manifest.workspace.workspaceDir) {
  const { scratch, skills } = input;
  const staged: string[] = [];
  let root: string | undefined;
  return {
    async stage() {
      if (!skills?.length) return;
      const sdkDir = await fs.realpath(scratch.sdkDir);
      const cwd = await fs.realpath(workspace);
      root = await ensureDirectoryNoSymlink(cwd, path.join(cwd, '.agents', 'skills'));
      const projectionId = randomUUID();
      for (const skill of skills) {
        const canonical = await fs.realpath(skill.dir);
        const relative = path.relative(sdkDir, canonical);
        if (canonical !== skill.dir || relative === '' || relative === '..'
          || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
          throw new Error('Host skill must be projected inside this execution’s scratch');
        }
        const dest = path.join(root, `byok-${projectionId}-${path.basename(canonical)}`);
        await fs.mkdir(dest, { mode: 0o700 });
        staged.push(dest);
        // dest is this projection's fresh directory (mkdir above refuses an existing one), so cp only fills it.
        await fs.cp(canonical, dest, { recursive: true, force: false });
      }
    },
    scratch: Object.freeze({ ...scratch, release: async () => {
      if (root !== undefined && await fs.realpath(root).catch(() => undefined) === root) {
        for (const dir of staged) await fs.rm(dir, { recursive: true, force: true });
      }
      await scratch.release();
    } }),
  };
}
