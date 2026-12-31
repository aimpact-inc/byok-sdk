import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import nodePath from 'node:path';
import { FileScopeGuardError, resolveFileScopeGrant, resolveFileScopeTarget, type FileScopeGrant } from '../../file-scope-guard.js';
import { isWithinPath } from '@byok-sdk/platform/internal';
import type { ToolAuthorizationGate, ToolAuthorizationVerdict } from '@byok-sdk/runtime';
import type { ToolAuthorizationCall } from '@byok-sdk/runtime/internal';
import { normalizeDurableToolPath } from '../pi-durable/guard.js';

const COMMAND_REFUSED = 'The user of this device does not let agents run commands without asking. To see what is in a folder, read the folder.';
/** Only a file check waits, and only on the disk. */
const TIMEOUT_MS = 30_000;
/** The names of `.git` and `.agents` in upper case, with their short names, and with the dots and spaces that a volume drops. */
const RUNS_LATER = /^(?:\.GIT|\.AGENTS|GIT~\d+|AGENTS~\d+)[. ]*$/u;
/** macOS writes a character that exFAT does not allow as one of these, and reads some of them as a dot or as nothing. */
const MAPPED_ON_EXFAT = /[\uf000-\uf0ff]/u;
/** HFS+ takes a name with these characters for the name without them. */
const IGNORED_BY_HFS = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/gu;

/**
 * The rule for a Pi task that nobody can answer, while the user of this device
 * does not let agents run without asking: no command, and file changes only in
 * the working folder and the folders shared for writing, and not in `.git` or
 * `.agents` there. Reads, web pages, MCP tools and the tools of the user's own
 * extensions stay open.
 *
 * Pi has no permission mode of its own, so this is a gate like the one of an
 * `auto` task: the same hook of the host asks it before each tool call, and a
 * call that cannot reach it is refused.
 */
export async function createPiUnattendedGate(input: {
  readonly cwd: string;
  readonly sharedFolders: readonly string[];
  /** The child runtime environment, so `~` expands identically to Pi's own `os.homedir()`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}): Promise<ToolAuthorizationGate> {
  const { dev, ino } = await fs.lstat(input.cwd, { bigint: true });
  const grant = await resolveFileScopeGrant({
    fileScope: { mode: 'workspaces', roots: input.sharedFolders.map((path, index) => ({ id: `shared-${index}`, path, access: 'write' as const })) },
    home: { path: input.cwd, identity: { dev, ino } },
    attempt: { homeAccess: 'writer' },
  });
  const osHome = (process.platform === 'win32' ? input.env?.USERPROFILE : input.env?.HOME) || homedir();
  return Object.freeze({
    timeoutMs: TIMEOUT_MS,
    authorize: async (call: ToolAuthorizationCall): Promise<ToolAuthorizationVerdict> => {
      const refused = call.toolName === 'bash' || call.toolName === 'powershell' ? COMMAND_REFUSED
        : call.toolName === 'write' || call.toolName === 'edit' ? await writeRefusal(grant, call, osHome)
          : undefined;
      return refused === undefined ? { decision: 'allow' } : { decision: 'deny', code: 'tool_authorization_denied', reason: refused };
    },
  });
}

/**
 * What is in these folders takes effect later, when the user runs `git` there or Codex looks for skills, and nobody is
 * asked then. The volume decides which spellings lead to the same folder, not the system: a FAT volume on Linux has
 * short names and drops a dot at the end, as Windows does. The real path does not show it for a folder that does not
 * exist yet, and on Linux never.
 */
function runsLater(name: string): boolean {
  // Upper case, because APFS takes the long s for an s, and only the upper case of both is the same.
  return MAPPED_ON_EXFAT.test(name) || RUNS_LATER.test(name.replace(IGNORED_BY_HFS, '').toUpperCase());
}

async function writeRefusal(grant: FileScopeGrant, call: ToolAuthorizationCall, osHome: string): Promise<string | undefined> {
  const shared = grant.roots.length > 0;
  const rule = `The user of this device does not let agents write outside the working folder${shared ? ' and the folders shared for writing' : ''} without asking`;
  const outside = `${rule}. ${shared ? 'Use a path in one of them.' : 'Use a path relative to that folder.'}`;
  const given = call.input.path;
  // Pi changes a path before it uses it, so the check gets the changed path.
  const path = typeof given === 'string' ? normalizeDurableToolPath(given) : '';
  // Pi also opens file URLs, which the check would take for a name in the folder.
  if (/^file:/iu.test(path)) return outside;
  try {
    const target = await resolveFileScopeTarget({ grant, path, access: 'write', cwd: call.cwd, osHome });
    // Each folder that holds the file counts: a shared folder can lie in the `.agents` of the working folder.
    const names = [grant.home, ...grant.roots].filter(root => isWithinPath(root.path, target.path))
      .flatMap(root => nodePath.relative(root.path, target.path).split(nodePath.sep));
    return names.some(runsLater)
      ? `The user of this device does not let agents write in .git or .agents without asking, so ${given} was not changed.`
      : undefined;
  } catch (error) {
    if (!(error instanceof FileScopeGuardError)) throw error;
    if (error.code === 'file_scope_unavailable') return `${given} could not be checked, so it was not changed.`;
    switch (error.reason) {
      case 'symlink': return `${rule}, and a link in ${given} can lead there.`;
      case 'hardlink': return `${rule}, and ${given} can have a second name there.`;
      case 'internal_path': return 'The .byok folder belongs to the software that runs the agent, so agents do not write there.';
      case 'not_regular_file': return `${given} is not a regular file.`;
      default: return outside;
    }
  }
}
