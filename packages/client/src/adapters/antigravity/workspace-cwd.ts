import { isInside } from './permissions.js';

/**
 * agy's session cwd. agy resumes a session only in the cwd it saved, so the
 * adapter's start and the daemon's pre-claim resume check both use this rule.
 * A Git write folder is projected to a worktree inside the run directory; the
 * first one is the primary workspace. A non-Git folder is never the cwd,
 * because skills are staged there. Without a Git write folder it is the run
 * directory.
 */
export function agyWorkspaceCwd(runCwd: string, writeFolders: readonly string[]): string {
  return writeFolders.find(folder => isInside(runCwd, folder)) ?? runCwd;
}
