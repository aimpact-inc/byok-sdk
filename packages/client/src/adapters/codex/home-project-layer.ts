import { promises as fs } from 'node:fs';
import path from 'node:path';

/**
 * The folders of an Agent home, from `cwd` up, if one of them holds a
 * `.codex/`. Codex loads that folder's config.toml, hooks and rules once the
 * folder is trusted, and it writes that trust itself at the first start that
 * may write there. Another agent can have written them.
 */
async function foldersWithProjectConfig(cwd: string, home: string): Promise<string[]> {
  const folders = [cwd];
  for (let dir = cwd; dir !== home && path.dirname(dir) !== dir;) folders.push(dir = path.dirname(dir));
  const found = await Promise.all(folders.map(dir => fs.stat(path.join(dir, '.codex')).then(stat => stat.isDirectory(), () => false)));
  return found.includes(true) ? [...new Set([cwd, home])] : [];
}

/**
 * Codex arguments that leave out what an agent wrote into `.codex/` of the
 * Agent home, or none. A folder marked untrusted also loses its AGENTS.md, so
 * the caller hands the persona over itself. The inline table keeps a `.` in a
 * path out of the key, which Codex splits. Codex looks up a Windows path in
 * lower case, and an exact key wins.
 */
export async function untrustedHomeArgs(cwd: string, home: string, platform: NodeJS.Platform = process.platform): Promise<string[]> {
  const folders = await foldersWithProjectConfig(cwd, home);
  if (folders.length === 0) return [];
  const key = (dir: string) => JSON.stringify(platform === 'win32' ? dir.replace(/[A-Z]/g, letter => letter.toLowerCase()) : dir);
  return ['-c', `projects={${folders.map(dir => `${key(dir)}={trust_level="untrusted"}`).join(',')}}`];
}
