/**
 * Codex arguments that leave out `.codex/` (config.toml, hooks, rules) of an
 * Agent home: only agents write there, and the next one would run what they
 * left, outside of every sandbox. Codex trusts a folder in the user's
 * config.toml at the first start that may write there, and loads that layer
 * then, so `config/read` does not show it beforehand; an explicit `untrusted`
 * stops both. A folder marked untrusted also loses its AGENTS.md, so the caller
 * hands the persona over itself. The inline table keeps a `.` in a path out of
 * the key, which Codex splits. Codex looks up a Windows path in lower case, and
 * an exact key wins.
 */
export function untrustedHomeArgs(cwd: string, home: string, platform: NodeJS.Platform = process.platform): string[] {
  const key = (dir: string) => JSON.stringify(platform === 'win32' ? dir.replace(/[A-Z]/g, letter => letter.toLowerCase()) : dir);
  return ['-c', `projects={${[...new Set([cwd, home])].map(dir => `${key(dir)}={trust_level="untrusted"}`).join(',')}}`];
}
