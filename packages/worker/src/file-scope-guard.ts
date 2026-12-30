import { homedir } from 'node:os';
import path from 'node:path';
import type { ToolFileAccess } from '@byok-sdk/runtime';
import type {
  FileScopeGrant,
  FileScopeIdentity,
  FileScopeRootGrant,
} from '@byok-sdk/runtime';
import type {
  FileScopeAttempt,
  FileScopeAudit,
  FileScopeGuardCode,
  FileScopeGuardReason,
} from '@byok-sdk/runtime/internal';
import { FileScopeGuardError } from '@byok-sdk/platform';
import {
  type FileScopeIo,
  type FileScopeOpenFile,
  type FileScopeStat,
  type ResolveFileScopeGrantInput,
  assertSupportedFileScopePlatform,
  isFsErrno,
  nodeFileScopeIo,
  resolveFileScopeGrant,
  verifyRegularFileNoFollow,
  win32FileScopePath,
} from '@byok-sdk/platform/internal';

export {
  type FileScopeGrant,
  type FileScopeIdentity,
  type FileScopeRootGrant,
} from '@byok-sdk/runtime';
export {
  FILE_SCOPE_GUARD_CODES,
  FILE_SCOPE_GUARD_REASONS,
  type FileScopeAttempt,
  type FileScopeAudit,
  type FileScopeGuardCode,
  type FileScopeGuardReason,
} from '@byok-sdk/runtime/internal';
export { FileScopeGuardError } from '@byok-sdk/platform';
export {
  type FileScopeIo,
  type FileScopeOpenFile,
  type FileScopeStat,
  nodeFileScopeIo,
  resolveFileScopeGrant,
  type ResolveFileScopeGrantInput,
} from '@byok-sdk/platform/internal';

/**
 * Worker-side target scope enforcement of the explicit file-scope policy
 * (#1061 slice 2, D14) on darwin, linux and win32. Low-level no-follow opens,
 * `lstat`/`realpath.native`/`fstat` checks, and root pinning live in
 * `./platform/safe-file.ts` (`platform`); this module enforces workspace
 * containment, `.byok` internal-path barriers, read-only rules, and memory-lane
 * scope for the worker's scoped file tools.
 */

// Both sides are normalized absolute paths, so containment is a byte prefix
// test. `path.relative` would case-fold on win32, where the canonical paths
// already carry the on-disk case.
function relativeInside(root: string, candidate: string): string | undefined {
  if (candidate === root) return '';
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return candidate.startsWith(prefix) ? candidate.slice(prefix.length) : undefined;
}

function isWithin(root: string, candidate: string): boolean {
  return relativeInside(root, candidate) !== undefined;
}

/**
 * What a checked target may be:
 * - `file` (default): one regular file, the read/write/edit contract;
 * - `directory`: one real directory, used before readdir;
 * - `entry`: an existing name of either kind, used while discovering paths.
 *   It still rejects symlinks, hard-linked files and outside paths but does not
 *   open or read file content, so it makes no content claim.
 */
export type FileScopeTargetKind = 'file' | 'directory' | 'entry';

/** One checked target: canonical path, matched root and whether it already exists. */
export interface FileScopeTargetGrant {
  readonly path: string;
  readonly root: FileScopeRootGrant;
  readonly access: ToolFileAccess;
  readonly exists: boolean;
  /** Present only when the target exists. */
  readonly kind?: 'file' | 'directory';
  readonly identity?: FileScopeIdentity;
}

export interface ResolveFileScopeTargetInput {
  readonly grant: FileScopeGrant;
  /** The model/runtime-supplied path; the caller must never trust it. */
  readonly path: string;
  readonly access: ToolFileAccess;
  /** The runtime's current working directory; a relative path resolves against it. */
  readonly cwd: string;
  /** Default `file`; `directory`/`entry` are for discovery tools only. */
  readonly kind?: FileScopeTargetKind;
  readonly platform?: NodeJS.Platform;
  readonly io?: FileScopeIo;
  /** Overrides `os.homedir()` for a leading `~`; tests use a fixture home. */
  readonly osHome?: string;
}

function expandHome(value: string, osHome: string): string {
  if (value === '~') return osHome;
  if (value.startsWith('~/')) return path.join(osHome, value.slice(2));
  return value;
}

/**
 * Win32 steps 4 and 5: lstat every existing segment from the drive root until
 * the first ENOENT, refusing any symlink (junctions and AppExecLinks report as
 * one), then canonicalize the deepest existing prefix with `realpath.native`
 * and append the missing segments. `resolved` already passed
 * {@link win32FileScopePath}. A failure goes to `refuse` with the deepest
 * prefix the walk verified.
 */
async function win32CanonicalPath(
  resolved: string,
  io: FileScopeIo,
  refuse: (reason: FileScopeGuardReason, verified: string, cause?: unknown) => Promise<FileScopeGuardError>,
): Promise<string> {
  const segments = resolved.slice(3).split('\\').filter((segment) => segment !== '');
  let existing = resolved.slice(0, 3);
  let existingCount = 0;
  for (const segment of segments) {
    const next = path.win32.join(existing, segment);
    let value: FileScopeStat;
    try {
      value = await io.lstat(next);
    } catch (error) {
      if (isFsErrno(error, 'ENOENT')) break;
      throw await refuse(isFsErrno(error, 'ENOTDIR') ? 'not_regular_file' : 'io_error', existing, error);
    }
    if (value.kind === 'symlink') throw await refuse('symlink', existing);
    existing = next;
    existingCount += 1;
  }
  let canonical: string;
  try {
    canonical = await io.realpath(existing);
  } catch (error) {
    throw await refuse('io_error', existing, error);
  }
  return path.win32.join(canonical, ...segments.slice(existingCount));
}

function matchRoot(roots: readonly FileScopeRootGrant[], absolute: string): { root: FileScopeRootGrant; path: string } | undefined {
  let best: { root: FileScopeRootGrant; path: string } | undefined;
  for (const root of roots) {
    const direct = relativeInside(root.path, absolute);
    const lexical = direct === undefined ? relativeInside(root.lexicalPath, absolute) : undefined;
    const mapped = direct !== undefined ? path.join(root.path, direct)
      : lexical === undefined ? undefined : path.join(root.path, lexical);
    if (mapped === undefined) continue;
    // A workspace grant cannot widen access to the SDK's projected skills.
    if (root.id === 'skills') return { root, path: mapped };
    if (best === undefined || root.path.length > best.root.path.length) best = { root, path: mapped };
  }
  return best;
}

// ASCII-only case folding on every platform: a case-insensitive volume (the
// macOS APFS default) opens `.BYOK` as `.byok`, and no platform branch decides it.
const INTERNAL_SEGMENT = /^\.[bB][yY][oO][kK]$/u;

function insideRoot(root: FileScopeRootGrant, absolute: string): boolean {
  return relativeInside(root.path, absolute) !== undefined || relativeInside(root.lexicalPath, absolute) !== undefined;
}

/**
 * `.byok` under any root is internal. The one exception is a path inside a
 * memory reader's `run` root: `run` then owns it, and only `run`'s own `.byok`
 * child is internal. Callers pass `run` only where `run` is the root that will
 * handle the path, so an alias that reaches the run directory through another
 * root stays internal. A path inside an explicitly granted root (`grant.roots`,
 * such as a reader's resource worktree under the run directory) is owned by the
 * deepest such root, so only that root's own `.byok` child is internal there.
 */
function internalPath(roots: readonly FileScopeRootGrant[], absolute: string, run: FileScopeRootGrant | undefined,
  granted: readonly FileScopeRootGrant[]): boolean {
  const depth = (root: FileScopeRootGrant) => Math.max(...[root.path, root.lexicalPath]
    .map(base => relativeInside(base, absolute) === undefined ? -1 : base.length));
  const owner = [...granted, ...(run === undefined ? [] : [run])].filter(root => depth(root) >= 0)
    .sort((a, b) => depth(b) - depth(a))[0];
  const owners = owner !== undefined ? [owner] : roots;
  for (const root of owners) {
    for (const base of [root.path, root.lexicalPath]) {
      const relative = relativeInside(base, absolute);
      if (relative !== undefined && INTERNAL_SEGMENT.test(relative.split(path.sep)[0] ?? '')) return true;
    }
  }
  return false;
}

/**
 * Check one target against a resolved grant. The scoped file tools call this
 * primitive immediately before every fs operation; discovery tools pass
 * `kind: 'directory'` before readdir and `kind: 'entry'` per discovered name.
 *
 * The check is canonical check-then-open for regular files: every existing
 * segment is lstat'ed for symlinks, the nearest existing ancestor is
 * canonicalized and contained, dev+ino and nlink are checked, and an existing
 * regular file is opened with O_NOFOLLOW and rechecked with fstat via
 * {@link verifyRegularFileNoFollow}.
 */
export async function resolveFileScopeTarget(input: ResolveFileScopeTargetInput): Promise<FileScopeTargetGrant> {
  const platform = input.platform ?? process.platform;
  assertSupportedFileScopePlatform(platform);
  const io = input.io ?? nodeFileScopeIo;
  const osHome = input.osHome ?? homedir();
  const fail = (reason: FileScopeGuardReason, rootId?: string, access?: ToolFileAccess) =>
    new FileScopeGuardError('file_scope_denied', reason, {
      ...(rootId === undefined ? {} : { rootId }),
      ...(access === undefined ? {} : { access }),
    });

  if (typeof input.path !== 'string' || input.path.length === 0 || input.path.length > 4_096 || /[\u0000\r\n]/u.test(input.path)) {
    throw fail('path_syntax');
  }
  if (input.cwd.length === 0 || /[\u0000\r\n]/u.test(input.cwd)) throw fail('path_syntax');
  const { run, skills } = input.grant;
  const allRoots = Object.freeze([input.grant.home, ...(run === undefined ? [] : [run]), ...(skills === undefined ? [] : [skills]), ...input.grant.roots]);
  let absolute: string;
  let lexical: string | undefined;
  let runOwnsCanonical = true;
  let relativeCwd: string | undefined;
  if (platform === 'win32') {
    const cwd = win32FileScopePath(input.cwd);
    if (cwd === undefined) throw fail('path_syntax');
    const raw = input.path.replaceAll('/', '\\');
    const expanded = raw === '~' ? osHome : raw.startsWith('~\\') ? path.win32.join(osHome, raw.slice(2)) : raw;
    const resolved = win32FileScopePath(expanded, cwd);
    if (resolved === undefined) throw fail('path_syntax');
    const refuseUnconfirmed = (lexicalOwner: FileScopeRootGrant | undefined, outside: FileScopeGuardReason) =>
      async (reason: FileScopeGuardReason, verified: string, cause?: unknown): Promise<FileScopeGuardError> => {
        let confirmed = lexicalOwner;
        if (confirmed === undefined) {
          try {
            confirmed = matchRoot(allRoots, await io.realpath(verified))?.root;
          } catch {
            // An uncanonicalizable prefix is not confirmed inside any root.
          }
        }
        if (confirmed === undefined) return fail(outside);
        return reason === 'io_error'
          ? new FileScopeGuardError('file_scope_unavailable', 'io_error', { rootId: confirmed.id, access: confirmed.access, cause })
          : fail(reason, confirmed.id, input.access);
      };
    if (!/^[A-Za-z]:\\/u.test(expanded)) {
      relativeCwd = await win32CanonicalPath(cwd, io, refuseUnconfirmed(matchRoot(allRoots, cwd)?.root, 'cwd_outside_scope'));
      if (matchRoot(allRoots, relativeCwd) === undefined) throw fail('cwd_outside_scope');
    }
    const owner = matchRoot(allRoots, resolved)?.root;
    absolute = await win32CanonicalPath(resolved, io, refuseUnconfirmed(owner, 'outside_scope'));
    lexical = resolved;
    runOwnsCanonical = owner === run;
  } else {
    if (!path.isAbsolute(input.cwd)) throw fail('path_syntax');
    const expanded = expandHome(input.path, osHome);
    absolute = path.resolve(input.cwd, expanded);
    if (!path.isAbsolute(expanded)) relativeCwd = path.resolve(input.cwd);
  }
  if (internalPath(allRoots, absolute, runOwnsCanonical ? run : undefined, input.grant.roots)
    || (lexical !== undefined && internalPath(allRoots, lexical, run, input.grant.roots))) {
    throw fail('internal_path');
  }

  if (relativeCwd !== undefined && matchRoot(allRoots, relativeCwd) === undefined) throw fail('cwd_outside_scope');
  const matched = matchRoot(allRoots, absolute);
  if (matched === undefined) throw fail('outside_scope');
  const { root } = matched;
  const assertMemoryTarget = (target: string): void => {
    if (input.grant.mode !== 'memory') return;
    const rel = relativeInside(input.grant.home.path, target);
    if (rel?.split(path.sep).some(segment => INTERNAL_SEGMENT.test(segment))) throw fail('internal_path');
    const notesDirectory = rel === 'notes' && (input.kind === 'directory' || input.kind === 'entry');
    if (rel !== 'MEMORY.md' && !notesDirectory && !rel?.startsWith('notes' + path.sep)) throw fail('outside_scope');
  };
  assertMemoryTarget(matched.path);
  if (input.access === 'write' && root.access !== 'write') throw fail('read_only', root.id, input.access);

  let rootStat;
  try {
    rootStat = await io.stat(root.path);
  } catch (error) {
    throw new FileScopeGuardError('file_scope_unavailable', 'io_error', { rootId: root.id, access: root.access, cause: error });
  }
  if (rootStat.dev !== root.identity.dev || rootStat.ino !== root.identity.ino) {
    throw new FileScopeGuardError('file_scope_unavailable', 'root_identity_changed', { rootId: root.id, access: root.access });
  }

  const kind = input.kind ?? 'file';
  const relative = path.relative(root.path, matched.path);
  const segments = relative === '' ? [] : relative.split(path.sep);
  let current = root.path;
  let existingCount = 0;
  let lastStat: FileScopeStat | undefined = rootStat;
  let targetStat: FileScopeStat | undefined = segments.length === 0 ? rootStat : undefined;
  for (const segment of segments) {
    current = path.join(current, segment);
    let currentStat: FileScopeStat;
    try {
      currentStat = await io.lstat(current);
    } catch (error) {
      if (isFsErrno(error, 'ENOENT')) break;
      if (isFsErrno(error, 'ENOTDIR')) throw fail('not_regular_file', root.id, input.access);
      throw new FileScopeGuardError('file_scope_unavailable', 'io_error', { rootId: root.id, access: root.access, cause: error });
    }
    if (currentStat.kind === 'symlink') throw fail('symlink', root.id, input.access);
    existingCount += 1;
    lastStat = currentStat;
    if (existingCount === segments.length) targetStat = currentStat;
  }

  const existingPath = existingCount === 0 ? root.path : path.join(root.path, ...segments.slice(0, existingCount));
  let canonicalExisting: string;
  try {
    canonicalExisting = await io.realpath(existingPath);
  } catch (error) {
    throw new FileScopeGuardError('file_scope_unavailable', 'io_error', { rootId: root.id, access: root.access, cause: error });
  }
  if (!isWithin(root.path, canonicalExisting)) {
    throw new FileScopeGuardError('file_scope_unavailable', 'root_identity_changed', { rootId: root.id, access: root.access });
  }
  const canonicalTarget = path.join(canonicalExisting, ...segments.slice(existingCount));
  assertMemoryTarget(canonicalTarget);
  if (internalPath(allRoots, canonicalTarget, root === run ? run : undefined, input.grant.roots)) throw fail('internal_path');
  if (input.access === 'write' && skills !== undefined && insideRoot(skills, canonicalTarget)) {
    throw fail('read_only', skills.id, input.access);
  }
  const existingStat = targetStat ?? lastStat;
  if (existingStat !== undefined && existingStat.dev !== root.identity.dev) throw fail('cross_device', root.id, input.access);
  if (targetStat !== undefined) {
    if (kind === 'file' && targetStat.kind !== 'file') throw fail('not_regular_file', root.id, input.access);
    if (kind === 'directory' && targetStat.kind !== 'directory') throw fail('not_regular_file', root.id, input.access);
    if (kind === 'entry') {
      if (targetStat.kind !== 'file' && targetStat.kind !== 'directory') throw fail('not_regular_file', root.id, input.access);
      if (targetStat.kind === 'file' && targetStat.nlink > 1n) throw fail('hardlink', root.id, input.access);
    }
    if (kind === 'file') {
      if (targetStat.nlink > 1n) throw fail('hardlink', root.id, input.access);
      await verifyRegularFileNoFollow({
        filePath: canonicalTarget,
        expected: { dev: targetStat.dev, ino: targetStat.ino },
        rootDev: root.identity.dev,
        rootId: root.id,
        rootAccess: root.access,
        requestedAccess: input.access,
        io,
      });
    }
  }

  return Object.freeze({
    path: canonicalTarget,
    root,
    access: input.access,
    exists: targetStat !== undefined,
    ...(targetStat === undefined ? {} : {
      kind: targetStat.kind === 'directory' ? 'directory' as const : 'file' as const,
      identity: Object.freeze({ dev: targetStat.dev, ino: targetStat.ino }),
    }),
  });
}
